"""第 2 波运行器与子代理联调回归：负载提示注入、引擎轨迹/变更文件记录与冒泡提问中继闭环。

所有数据库、HOME、运行目录、工作区与提问落盘目录均位于 tmp_path；
不导入 app.py，使用真实 HubDatabase 与 ThreadRunManager，避免触碰生产数据。
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from modules import cli_runners as cli
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import host_metrics
from modules import subagent_harness as harness
from modules import subagent_questions as saq
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture
def paths(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setenv('HOME', str(home))
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path / 'runtime'))
    monkeypatch.setenv('XDG_CONFIG_HOME', str(home / '.config'))
    monkeypatch.setenv('XDG_CACHE_HOME', str(home / '.cache'))
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(home), 'PATH': os.defpath}, os.setsid))
    monkeypatch.setattr(gb, 'local_gateway', lambda *_: True)
    return home


@pytest.fixture
async def hub(tmp_path, paths, monkeypatch):
    # 提问记录落盘目录指向临时目录，避免读写生产 runtime 数据。
    saq_root = tmp_path / 'saq'
    monkeypatch.setattr(saq, 'default_base_dir', lambda: saq_root)
    db = HubDatabase(tmp_path / 'data' / 'hub.db')
    db.set_setting('ui_prefs', {'auto_title_enabled': False})
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    # preferred_engine 留空，engine_history 初始为空列表，便于断言轮次启动真实写入了轨迹。
    thread = db.create_thread(workspace_dir=str(workspace), preferred_engine='')
    router = LocalExitProxyRouter(port=0)
    router.before_turn = AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'})
    runner = cli.ThreadRunManager(db, router)
    try:
        yield SimpleNamespace(db=db, runner=runner, tid=thread['id'], workspace=workspace, saq_root=saq_root)
    finally:
        await asyncio.wait_for(runner.stop_and_wait(thread['id']), 5)
        db.close()


def _warn_metrics() -> dict:
    return {'status': 'warn', 'cpu_count': 4, 'load_ratio': 2.0, 'mem_used_pct': 88.0,
            'mem_avail_mb': 1024.0, 'disk_used_pct': 90.0, 'disk_free_gb': 3.0}


async def _run_captured_turn(hub, monkeypatch, *, user_text='执行任务'):
    """跑一轮完整轮次并捕获发送给引擎的提示词，返回捕获字典。"""
    captured = {}

    async def execute(**kwargs):
        captured['prompt'] = kwargs['prompt_to_send']
        kwargs['acc'].content = '完成'
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    await hub.runner.start_turn(hub.tid, user_text, 'agy')
    task = hub.runner._active_tasks[hub.tid]
    await asyncio.wait_for(task, 5)
    return captured


def test_host_load_notice_ok_is_empty_and_warn_is_single_line():
    # 正常态零开销：返回空串，不产生任何注入文本。
    assert host_metrics.build_agent_load_notice({'status': 'ok'}) == ''
    warn = host_metrics.build_agent_load_notice(_warn_metrics())
    assert warn.startswith('[宿主机资源提示]')
    # 必须是单行提示，避免污染上下文结构。
    assert '\n' not in warn
    assert '内存已用 88%' in warn
    assert '负载比 2.00' in warn


@pytest.mark.anyio
async def test_host_load_notice_injected_only_when_warn(hub, monkeypatch):
    monkeypatch.setattr(host_metrics, 'get_host_metrics', _warn_metrics)
    warn_turn = await _run_captured_turn(hub, monkeypatch)
    assert warn_turn['prompt'].startswith('[宿主机资源提示]')
    assert '执行任务' in warn_turn['prompt']

    # 正常态零注入：用户原文原样进入本轮上下文。
    monkeypatch.setattr(host_metrics, 'get_host_metrics', lambda: {'status': 'ok'})
    ok_turn = await _run_captured_turn(hub, monkeypatch, user_text='第二轮任务')
    assert '[宿主机资源提示]' not in ok_turn['prompt']
    assert '第二轮任务' in ok_turn['prompt']


@pytest.mark.anyio
async def test_subagent_question_bubbles_and_answer_wakes_waiter(hub):
    record = saq.create_subagent_question(
        hub.tid, 'sa_run_1',
        [{'id': 'choice', 'header': '方案', 'question': '采用哪个方案？',
          'options': [{'value': 'a', 'label': '方案 A'}, {'value': 'b', 'label': '方案 B'}]}],
        run_label='验收子代理', timeout_sec=60)
    waiter = asyncio.create_task(saq.async_wait_for_subagent_answer(record['id'], timeout_sec=10))
    await asyncio.sleep(0.05)

    # 未决子代理提问冒泡到会话状态：awaiting_input 置位且带子代理溯源标记。
    enriched = hub.runner.enrich_thread_state(hub.db.get_thread(hub.tid))
    assert enriched['awaiting_input'] is True
    assert enriched['pending_question']['id'] == record['id']
    assert enriched['pending_question']['source'] == 'subagent'
    assert enriched['pending_question']['mode'] == 'live'
    assert enriched['pending_question_count'] == 1

    result = hub.runner.respond_pending_question(
        hub.tid, record['id'], 'submit', answers={'choice': {'selected': ['a']}}, note='主审已裁决')
    assert result['ok'] is True
    assert result['question_id'] == record['id']
    assert result['run_id'] == 'sa_run_1'

    # 等待中的子代理协程被回答唤醒，拿到与落盘一致的结构化结果。
    answer = await asyncio.wait_for(waiter, 5)
    assert answer['action'] == 'submit'
    assert answer['answers']['choice']['selected'] == ['a']
    assert answer['note'] == '主审已裁决'

    # 回答后冒泡立即解除。
    after = hub.runner.enrich_thread_state(hub.db.get_thread(hub.tid))
    assert after['awaiting_input'] is False
    assert after['pending_question'] is None


@pytest.mark.anyio
async def test_respond_saq_rejects_unknown_and_double_answer(hub):
    record = saq.create_subagent_question(
        hub.tid, 'sa_run_2', [{'id': 'q1', 'question': '补充信息？'}], timeout_sec=60)
    with pytest.raises(LookupError):
        hub.runner.respond_pending_question(hub.tid, 'saq_missing', 'submit',
                                            answers={'q1': {'selected': ['x']}})
    ok = hub.runner.respond_pending_question(hub.tid, record['id'], 'skip')
    assert ok['ok'] is True
    with pytest.raises(ValueError):
        hub.runner.respond_pending_question(hub.tid, record['id'], 'skip')


@pytest.mark.anyio
async def test_enrich_thread_state_exposes_snooze_engine_and_changed_files(hub):
    hub.db.save_thread_turn_changed_files(hub.tid, ['a.py', 'b.py'])
    hub.db.set_thread_snooze(hub.tid, time.time() + 3600)
    enriched = hub.runner.enrich_thread_state(hub.db.get_thread(hub.tid))
    assert enriched['last_turn_changed_files'] == ['a.py', 'b.py']
    assert enriched['is_snoozed'] is True
    assert enriched['snooze_until'] > 0
    assert isinstance(enriched['engine_history'], list)

    # 内存态残缺字典也必须安全透出缺省字段，不抛 KeyError。
    bare = hub.runner.enrich_thread_state({'id': hub.tid})
    assert bare['snooze_until'] == 0.0
    assert bare['is_snoozed'] is False
    assert bare['engine_history'] == []
    assert bare['last_turn_changed_files'] == []


@pytest.mark.anyio
async def test_turn_records_changed_files_and_engine_history(hub, monkeypatch):
    async def execute(**kwargs):
        # 模拟本轮真实落盘一个文件：轮末基线比对应把它捕获进变更清单。
        (hub.workspace / 'made_by_turn.py').write_text('print("hi")\n', encoding='utf-8')
        kwargs['acc'].content = '完成'
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    await hub.runner.start_turn(hub.tid, '生成文件', 'agy')
    await asyncio.wait_for(hub.runner._active_tasks[hub.tid], 5)
    thread = hub.db.get_thread(hub.tid)
    # preferred_engine 为空，engine_history 只可能来自轮始的 record_thread_engine。
    assert thread['engine_history'] == ['agy']
    assert 'made_by_turn.py' in (thread['last_turn_changed_files'] or [])


@pytest.mark.anyio
async def test_start_turn_survives_empty_user_text(hub, monkeypatch):
    async def execute(**kwargs):
        kwargs['acc'].content = '附件已处理'
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    # user_text=None：不再触发 NoneType.lstrip，整个轮次可正常收尾。
    await hub.runner.start_turn(hub.tid, None, 'agy')
    await asyncio.wait_for(hub.runner._active_tasks[hub.tid], 5)
    thread = hub.db.get_thread(hub.tid)
    assert thread['last_status'] == 'done'
    assert thread['engine_history'] == ['agy']


@pytest.mark.anyio
async def test_ask_question_cli_roundtrip(hub, capsys, monkeypatch):
    monkeypatch.setenv('TAILAI_PARENT_THREAD_ID', hub.tid)
    monkeypatch.setenv('TAILAI_SUBAGENT_RUN_ID', 'sa_cli_run')
    args = SimpleNamespace(ask_question='请选择部署区域', parent_thread='', run_id='', timeout=30)
    worker = asyncio.create_task(asyncio.to_thread(harness._handle_ask_question_cli, args))
    qid = ''
    for _ in range(100):
        pending = saq.list_pending_subagent_questions(hub.tid)
        if pending:
            qid = pending[0]['id']
            break
        await asyncio.sleep(0.05)
    assert qid.startswith('saq_')
    # 冒泡提问经 enrich_thread_state 透出到父会话。
    enriched = hub.runner.enrich_thread_state(hub.db.get_thread(hub.tid))
    assert enriched['awaiting_input'] is True
    saq.answer_subagent_question(qid, 'submit', {'q1': {'selected': ['华东区']}}, note='用户已选择')
    rc = await asyncio.wait_for(worker, 10)
    assert rc == 0
    payload = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert payload['question_id'] == qid
    assert payload['parent_thread_id'] == hub.tid
    assert payload['run_id'] == 'sa_cli_run'
    assert payload['action'] == 'submit'
    assert payload['answers']['q1']['selected'] == ['华东区']


@pytest.mark.anyio
async def test_cancel_pending_questions_for_run_and_stale_sweep(hub):
    left = saq.create_subagent_question(
        hub.tid, 'sa_left', [{'id': 'q1', 'question': '需要哪个参数？'}], timeout_sec=60)
    other = saq.create_subagent_question(
        hub.tid, 'sa_other', [{'id': 'q1', 'question': '其他运行提问'}], timeout_sec=60)
    ghost = saq.create_subagent_question(
        hub.tid, 'sa_ghost', [{'id': 'q1', 'question': '无运行记录提问'}], timeout_sec=60)

    assert harness.cancel_pending_subagent_questions_for_run('sa_left') == 1
    assert saq.get_subagent_question(left['id'])['status'] == saq.STATUS_CANCELLED
    assert saq.get_subagent_question(other['id'])['status'] == saq.STATUS_PENDING
    # 幂等：重复清理不产生副作用。
    assert harness.cancel_pending_subagent_questions_for_run('sa_left') == 0

    # 主对话轮次收尾的兜底清理：仅取消归属运行已终态的提问。
    hub.db.create_subagent_run('sa_dead', thread_id=hub.tid)
    hub.db.update_subagent_run('sa_dead', status='done')
    hub.db.create_subagent_run('sa_alive', thread_id=hub.tid)
    saq.create_subagent_question(
        hub.tid, 'sa_dead', [{'id': 'q1', 'question': '遗留提问'}], timeout_sec=60)
    saq.create_subagent_question(
        hub.tid, 'sa_alive', [{'id': 'q1', 'question': '运行中提问'}], timeout_sec=60)
    assert harness.cancel_stale_subagent_questions(hub.tid, hub.db) == 1
    dead_records = [r for r in saq.list_pending_subagent_questions(hub.tid) if r['run_id'] == 'sa_dead']
    assert dead_records == []
    alive = saq.get_subagent_question(other['id'])
    assert alive['status'] == saq.STATUS_PENDING
    assert saq.get_subagent_question(ghost['id'])['status'] == saq.STATUS_PENDING


@pytest.mark.anyio
async def test_run_harness_wrapper_cancels_leftover_questions(hub, monkeypatch):
    record = saq.create_subagent_question(
        hub.tid, 'sa_wrap', [{'id': 'q1', 'question': '会遗留吗？'}], timeout_sec=60)

    async def fake_gate(*args, **kwargs):
        return {'ok': True, 'run_id': 'sa_wrap', 'formatted_report': '完成'}

    monkeypatch.setattr(harness, '_run_harness_subagent_gated', fake_gate)
    result = await harness.run_harness_subagent('codex', '任务', str(hub.workspace), 'auto')
    assert result['ok'] is True
    # 子代理正常结束即自动取消该 run_id 下遗留的未决提问。
    assert saq.get_subagent_question(record['id'])['status'] == saq.STATUS_CANCELLED


@pytest.mark.anyio
async def test_ask_question_payload_parser():
    text_payload = harness._parse_ask_question_payload('请确认部署窗口')
    assert text_payload['questions'][0]['question'] == '请确认部署窗口'
    json_payload = harness._parse_ask_question_payload(json.dumps(
        {'title': '方案确认', 'questions': [{'id': 'q1', 'question': '选哪个？'}]}, ensure_ascii=False))
    assert json_payload['title'] == '方案确认'
    assert json_payload['questions'][0]['id'] == 'q1'
    list_payload = harness._parse_ask_question_payload('[{"id": "q1", "question": "列表形式"}]')
    assert list_payload['questions'][0]['id'] == 'q1'
    with pytest.raises(ValueError):
        harness._parse_ask_question_payload('')
    with pytest.raises(ValueError):
        harness._parse_ask_question_payload('{"title": "缺 questions"}')
    with pytest.raises(ValueError):
        harness._parse_ask_question_payload('{not-json')
