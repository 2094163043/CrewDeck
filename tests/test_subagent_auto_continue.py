"""子代理两层超时（单步活跃超时 + 整单兜底上限）、子代理侧客观验收与只读盲审闭环及小单直做回归测试。"""
import asyncio
import json
import os
import sys
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli, custom_providers as providers, engine_accounts as ea, gateway_bridge as gb
from modules import subagent_harness as harness, usage_core
from modules.cli_runners import StreamTurnAccumulator
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture
def work(tmp_path):
    path = tmp_path / 'workspace'
    path.mkdir()
    return path


@pytest.fixture
def db(tmp_path, monkeypatch):
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_DEFAULT_SUBAGENT', 'TAILAI_PARENT_', 'TAILAI_DELEGATE_', 'TAILAI_SUBAGENT_')):
            monkeypatch.delenv(key)
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'direct')
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: home)
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    with closing(HubDatabase(tmp_path / 'data/hub.db')) as database:
        monkeypatch.setattr(harness, 'DB_PATH', database.db_path)
        yield database


def _spawner(monkeypatch, lines, *, hang=False, paced_lines=None):
    """伪造原生子进程：支持一次性输出、挂死、或按时间间隔分段输出。"""
    async def spawn(*cmd, cwd, **options):
        stdout = asyncio.StreamReader()
        if paced_lines is not None:
            async def feeder():
                for delay, line in paced_lines:
                    if delay:
                        await asyncio.sleep(delay)
                    stdout.feed_data((json.dumps(line) + '\n').encode())
                if not hang:
                    stdout.feed_eof()
            asyncio.create_task(feeder())
        else:
            for line in lines:
                stdout.feed_data((json.dumps(line) + '\n').encode())
            if not hang:
                stdout.feed_eof()
        stderr = asyncio.StreamReader()
        stderr.feed_eof()
        return SimpleNamespace(stdin=Mock(drain=AsyncMock()), stdout=stdout, stderr=stderr,
                               wait=AsyncMock(return_value=0), returncode=None if hang else 0, pid=0)

    process = AsyncMock(side_effect=spawn)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', process)
    monkeypatch.setattr(harness, '_stop_group', AsyncMock())
    build = Mock(wraps=harness.cli.build_cli_command)
    monkeypatch.setattr(harness.cli, 'build_cli_command', build)
    return SimpleNamespace(process=process, build=build)


def test_runtime_defaults_and_clamp(db):
    defaults = harness.SUBAGENT_RUNTIME_DEFAULTS
    assert defaults == dict(subagent_step_timeout=180, default_subagent_timeout=900,
                            subagent_verify_rounds=2, delegate_review_rounds=2, delegate_direct_max_files=2)
    assert harness.resolve_subagent_runtime(db) == defaults
    clamp = harness.clamp_runtime_value
    assert clamp('subagent_step_timeout', 5) == 60 and clamp('subagent_step_timeout', 5000) == 600
    assert clamp('default_subagent_timeout', 5) == 180 and clamp('default_subagent_timeout', 5000) == 1800
    assert clamp('subagent_verify_rounds', -1) == 0 and clamp('subagent_verify_rounds', 9) == 3
    assert clamp('delegate_direct_max_files', 7) == 3 and clamp('delegate_review_rounds', 0) == 1
    for bad in (None, '', 'abc', True):
        assert clamp('subagent_step_timeout', bad) == 180
        assert clamp('default_subagent_timeout', bad) == 900
    db.set_setting('ui_prefs', dict(subagent_step_timeout=240, subagent_verify_rounds=9,
                                    subagent_auto_continue=2, subagent_idle_timeout=30))
    resolved = harness.resolve_subagent_runtime(db, dict(subagent_verify_rounds=0))
    assert resolved['subagent_step_timeout'] == 240 and resolved['subagent_verify_rounds'] == 0
    assert 'subagent_auto_continue' not in resolved


def test_ui_prefs_runtime_validation_and_reset(db, monkeypatch):
    from modules import http_routes
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value={}))
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(http_routes, 'inspect_muse_account_config', lambda *_: {})
    client = TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000),
                        headers={'x-tailai-admin-node': '1'})
    saved = client.post('/api/ui-prefs', json=dict(subagent_step_timeout=12, default_subagent_timeout=5000,
        subagent_verify_rounds=7, delegate_direct_max_files=-3, delegate_review_rounds=9,
        subagent_auto_continue=2, subagent_continue_timeout=120, subagent_idle_timeout=45)).json()['ui_prefs']
    assert {key: saved[key] for key in harness.SUBAGENT_RUNTIME_DEFAULTS} == dict(
        subagent_step_timeout=60, default_subagent_timeout=1800,
        subagent_verify_rounds=3, delegate_direct_max_files=0, delegate_review_rounds=3)
    for removed in ('subagent_auto_continue', 'subagent_continue_timeout', 'subagent_idle_timeout'):
        assert removed not in saved
    # null 表示恢复出厂默认：后端删除该键，解析时回落默认值。
    reset = client.post('/api/ui-prefs', json={key: None for key in harness.SUBAGENT_RUNTIME_DEFAULTS}).json()['ui_prefs']
    assert not any(key in reset for key in harness.SUBAGENT_RUNTIME_DEFAULTS)
    assert harness.resolve_subagent_runtime(db) == harness.SUBAGENT_RUNTIME_DEFAULTS
    bootstrap_keys = client.get('/api/bootstrap').json()
    assert bootstrap_keys['subagent_runtime_defaults'] == harness.SUBAGENT_RUNTIME_DEFAULTS
    assert bootstrap_keys['subagent_runtime_limits']['subagent_step_timeout'] == [60, 600]
    assert bootstrap_keys['subagent_runtime_limits']['default_subagent_timeout'] == [180, 1800]


def test_step_timeout_stops_silent_subagent(db, work, monkeypatch):
    _spawner(monkeypatch, [{'type': 'thread.started', 'thread_id': 'session-1'}], hang=True)
    result = asyncio.run(harness.run_harness_subagent('codex', '任务', str(work), db=db, subagent_depth=0,
                                                      step_timeout_sec=0.5, timeout_sec=60))
    assert result['ok'] is False and result['step_timed_out'] is True
    assert result['stalled'] is True and result['timed_out'] is False
    assert result['error'].startswith(harness.SUBAGENT_IDLE_ERROR)
    assert db.get_subagent_run(result['run_id'])['status'] == 'error'


def test_step_timeout_stops_hung_running_tool(db, work, monkeypatch):
    started = {'type': 'item.started', 'item': {'id': 'cmd1', 'type': 'command_execution',
                                                 'command': 'pytest -q', 'status': 'in_progress'}}
    _spawner(monkeypatch, [{'type': 'thread.started', 'thread_id': 'session-1'}, started], hang=True)
    result = asyncio.run(harness.run_harness_subagent('codex', '任务', str(work), db=db, subagent_depth=0,
                                                      step_timeout_sec=0.5, timeout_sec=60))
    # 单个运行中工具长时间无进展，也应触发单步超时而非一直卡到整单上限。
    assert result['ok'] is False and result['step_timed_out'] is True
    assert result['stalled'] is False and result['timed_out'] is False
    assert result['error'].startswith(harness.SUBAGENT_STEP_TIMEOUT_ERROR)
    assert 'pytest -q' in result['error']


def test_step_timeout_resets_on_progress_for_multi_step_task(db, work, monkeypatch):
    # 单步超时设为 0.45 秒，总耗时约 0.85 秒（超出单步阈值），但每 0.2 秒有新进展，整单应顺利完成。
    paced = [
        (0.0, {'type': 'thread.started', 'thread_id': 'session-1'}),
        (0.2, {'type': 'item.started', 'item': {'id': 'c1', 'type': 'command_execution', 'command': 'step1', 'status': 'in_progress'}}),
        (0.2, {'type': 'item.completed', 'item': {'id': 'c1', 'type': 'command_execution', 'command': 'step1', 'status': 'completed', 'exit_code': 0}}),
        (0.2, {'type': 'item.started', 'item': {'id': 'c2', 'type': 'command_execution', 'command': 'step2', 'status': 'in_progress'}}),
        (0.2, {'type': 'item.completed', 'item': {'id': 'c2', 'type': 'command_execution', 'command': 'step2', 'status': 'completed', 'exit_code': 0}}),
        (0.05, {'type': 'item.completed', 'item': {'id': 'm1', 'type': 'agent_message', 'text': '全部步骤已完成'}}),
    ]
    _spawner(monkeypatch, [], paced_lines=paced)
    result = asyncio.run(harness.run_harness_subagent('codex', '多步任务', str(work), db=db, subagent_depth=0,
                                                      step_timeout_sec=0.45, timeout_sec=60))
    assert result['ok'] is True and result['step_timed_out'] is False and result['timed_out'] is False
    assert result['duration_ms'] >= 700


def test_resume_after_timeout_keeps_effort_and_verify_rework_escalates(db, work, monkeypatch):
    _spawner(monkeypatch, [{'type': 'thread.started', 'thread_id': 'session-1'}])
    db.set_setting('ui_prefs', dict(delegate_review_rounds=1))
    first = asyncio.run(harness.run_harness_subagent('codex', '任务', str(work), db=db, subagent_depth=0, effort='medium'))
    assert first['ok'], first
    db.update_subagent_run(first['run_id'], error_text=f'{harness.SUBAGENT_STEP_TIMEOUT_ERROR}（单步超时）', status='error')
    resumed = asyncio.run(harness.run_harness_subagent('', '继续', str(work), db=db, subagent_depth=0,
                                                       resume_run_id=first['run_id']))
    assert resumed['ok'] and resumed['effort'] == 'medium' and resumed['round_index'] == 2
    assert '上轮超时' in resumed['routing_reason']
    # 子代理侧验收整改：即使主审打回上限已满（delegate_review_rounds=1 -> max_rounds=2），仍可按自身验收上限整改并升档。
    rework = asyncio.run(harness._run_harness_subagent_once('', '按验收失败项整改', str(work), db=db, subagent_depth=0,
                                                            resume_run_id=resumed['run_id'], verify_rework=True))
    assert rework['ok'] and rework['effort'] == 'high' and rework['round_index'] == 2
    assert rework['routing_reason'].startswith('验收未通过原地整改')


def _exec_res(run_id, *, ok=True, files=(), content='已完成', error='', **extra):
    return dict(ok=ok, run_id=run_id, harness='codex', effort='high', timed_out=False, step_timed_out=False,
                stalled=False, error=error, content=content, changed_files=list(files),
                change_summary='1 个文件变更' if files else '无变更', diff_excerpt='+ok' if files else '',
                effective_tool_count=2, tool_count=2, duration_ms=1000,
                formatted_report=f'报告 {run_id}', **extra)


def test_acceptance_verify_cmd_fail_then_rework_pass(db, work, monkeypatch):
    flag = work / 'ready.flag'
    calls = []

    async def fake_once(*args, **kwargs):
        calls.append((args, kwargs))
        if len(calls) == 1:
            return _exec_res('sa_exec_1', files=['a.py'])
        flag.write_text('ok', encoding='utf-8')
        return _exec_res('sa_exec_2', files=['b.py'])

    monkeypatch.setattr(harness, '_run_harness_subagent_once', AsyncMock(side_effect=fake_once))
    cmd = f"{sys.executable} -c \"import pathlib, sys; sys.exit(0 if pathlib.Path('ready.flag').exists() else 1)\""
    result = asyncio.run(harness.run_harness_subagent(
        'codex', '实现功能', str(work), db=db, subagent_depth=0, verify_cmds=[cmd], verify_rounds=2))
    assert result['ok'] is True and len(calls) == 2
    assert calls[1][1]['resume_run_id'] == 'sa_exec_1' and calls[1][1]['verify_rework'] is True
    assert '验收未通过' in calls[1][1]['task']
    assert result['changed_files'] == ['a.py', 'b.py']
    assert result['acceptance_gate']['passed'] is True and result['acceptance_gate']['rework_count'] == 1
    assert result['formatted_report'].startswith('【子代理侧验收通过】执行 sa_exec_1 → 整改1 sa_exec_2')


def test_acceptance_cmd_and_blind_review_fail_then_pass(db, work, monkeypatch):
    calls = []

    async def fake_once(*args, **kwargs):
        calls.append((args, kwargs))
        if len(calls) == 1:
            return _exec_res('sa_e1', files=['a.py'], content='初稿完成')
        if len(calls) == 2:
            assert kwargs['permission_mode'] == 'plan' and kwargs['read_only'] is True
            assert kwargs['task_kind'] == 'review' and kwargs['parent_run_id'] == 'sa_e1' and kwargs['subagent_depth'] == 1
            return _exec_res('sa_r1', content='核验发现缺少边界校验。\n验收结论：不通过\n整改清单：\n1. 补充空值判断')
        if len(calls) == 3:
            assert kwargs['resume_run_id'] == 'sa_e1' and kwargs['verify_rework'] is True
            assert '补充空值判断' in kwargs['task']
            return _exec_res('sa_e2', files=['a.py', 'test_a.py'], content='已补充空值判断')
        assert kwargs['permission_mode'] == 'plan' and kwargs['parent_run_id'] == 'sa_e2'
        return _exec_res('sa_r2', content='全部边界条件已核验。\n验收结论：通过')

    monkeypatch.setattr(harness, '_run_harness_subagent_once', AsyncMock(side_effect=fake_once))
    ok_cmd = f'{sys.executable} -c "print(\'pass\')"'
    result = asyncio.run(harness.run_harness_subagent(
        'codex', '实现校验', str(work), db=db, subagent_depth=0,
        verify_cmds=[ok_cmd], acceptance='必须覆盖空值边界并补充单测', verify_rounds=2))
    assert result['ok'] is True and len(calls) == 4
    gate = result['acceptance_gate']
    assert gate['passed'] is True and gate['rework_count'] == 1 and gate['review_run_ids'] == ['sa_r1', 'sa_r2']
    assert '只读盲审 sa_r2 通过' in result['formatted_report']


def test_acceptance_exhausts_rounds_marks_failed_and_persists(db, work, monkeypatch):
    db.create_subagent_run('sa_fail_2', thread_id='t1', message_id=1, parent_run_id='', depth=1,
                           harness='codex', harness_name='Codex', model='m', effort='high',
                           permission_mode='auto', exit_id='direct', workspace_dir=str(work), task='t')
    once = AsyncMock(side_effect=[_exec_res('sa_fail_1', files=['a.py']), _exec_res('sa_fail_2', files=['a.py'])])
    monkeypatch.setattr(harness, '_run_harness_subagent_once', once)
    bad_cmd = f'{sys.executable} -c "import sys; print(\'boom\'); sys.exit(2)"'
    result = asyncio.run(harness.run_harness_subagent(
        'codex', '实现功能', str(work), db=db, subagent_depth=0, verify_cmds=[bad_cmd], verify_rounds=1))
    assert result['ok'] is False and once.await_count == 2
    assert result['error'].startswith('验收未通过（已达子代理侧自动验收整改上限（1 轮））')
    assert result['formatted_report'].startswith('【子代理侧验收未通过】')
    saved = db.get_subagent_run('sa_fail_2')
    assert saved['status'] == 'error' and '验收未通过' in saved['error_text']


def test_acceptance_skipped_for_readonly_and_respects_depth_limit(db, work, monkeypatch):
    once = AsyncMock(return_value=_exec_res('sa_ro'))
    monkeypatch.setattr(harness, '_run_harness_subagent_once', once)
    ro = asyncio.run(harness.run_harness_subagent(
        'codex', '只读检查', str(work), permission_mode='plan', db=db, subagent_depth=0,
        verify_cmds=[f'{sys.executable} -c "import sys; sys.exit(1)"'], acceptance='必须通过'))
    assert ro['ok'] is True and 'acceptance_gate' not in ro and once.await_count == 1

    # 已在深度 1（记录为第 2 层）时：客观命令照常跑，但不再派生第 3 层盲审子代理。
    once2 = AsyncMock(return_value=_exec_res('sa_d2'))
    monkeypatch.setattr(harness, '_run_harness_subagent_once', once2)
    d2 = asyncio.run(harness.run_harness_subagent(
        'codex', '嵌套写任务', str(work), db=db, subagent_depth=1,
        verify_cmds=[f'{sys.executable} -c "print(1)"'], acceptance='语义检查'))
    assert d2['ok'] is True and once2.await_count == 1
    assert d2['acceptance_gate']['history'][0]['review_skipped']


def test_delegate_prompt_template_and_direct_exemption():
    prefix = cli.build_subagent_prompt_prefix('delegate', 'pi', '任务', default_subagent_model='gpt-5.4',
                                              default_subagent_effort='high', default_subagent_timeout=900,
                                              subagent_step_timeout=180, subagent_verify_rounds=2,
                                              delegate_direct_max_files=2)
    assert 'tailai-subagent --cwd "$PWD" --mode auto "<具体任务与验收标准>"' in prefix
    for flag in ('--harness', '--model', '--effort', '--timeout', 'mechanical'):
        assert flag not in prefix
    assert '单步超时：180 秒，整单上限：900 秒' in prefix
    assert '--verify-cmd' in prefix and '--acceptance' in prefix and '子代理侧原会话打回整改（最多 2 轮）' in prefix
    assert '子代理侧验收通过' in prefix
    assert '小单直做豁免：预计只改 1~2 个文件' in prefix and '改 3 个及以上文件' in prefix
    strict = cli.build_subagent_prompt_prefix('delegate', 'pi', '任务', delegate_direct_max_files=0)
    assert '小单直做' not in strict and '严禁自行修改项目文件' in strict
    locked = cli.build_subagent_prompt_prefix('delegate', 'pi', '任务', default_subagent_account='acc1',
                                              default_subagent_account_locked=True)
    assert '--mode auto --account acc1 "' in locked


def _delegate_turn(monkeypatch, work, db, calls):
    """驱动自定义渠道主审：按 calls 依次发起工具调用，最后返回结论。"""
    seen = []

    def handle(request):
        body = json.loads(request.content)
        seen.append(body)
        index = len(seen) - 1
        if index < len(calls):
            name, args = calls[index]
            msg = {'tool_calls': [{'id': f'c{index}', 'function': {'name': name, 'arguments': json.dumps(args)}}]}
        else:
            msg = {'content': '审查结论：通过'}
        return httpx.Response(200, json={'choices': [{'message': msg}]})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kwargs: client)
    acc = StreamTurnAccumulator('custom')
    result = asyncio.run(providers.run_openai_chat_agent_turn(dict(base_url='https://example.test', api_key=''),
        'model', '', '小改动', str(work), 'delegate', None, acc, lambda: None, lambda: False, db=db,
        default_subagent='codex', subagent_depth=0))
    return result, seen, acc


def test_custom_delegate_direct_write_limit(db, work, monkeypatch):
    calls = [('write_file', {'path': 'a.txt', 'content': '1'}), ('write_file', {'path': 'a.txt', 'content': '2'}),
             ('write_file', {'path': 'b.txt', 'content': '3'}), ('write_file', {'path': 'c.txt', 'content': '4'})]
    result, seen, acc = _delegate_turn(monkeypatch, work, db, calls)
    assert result[0] == 0 and acc.content == '审查结论：通过'
    assert '小单直做豁免' in seen[0]['messages'][0]['content']
    assert 'verify_cmds' in seen[0]['messages'][0]['content']
    assert {'write_file', 'edit_file', 'run_command'} <= {tool['function']['name'] for tool in seen[0]['tools']}
    assert (work / 'a.txt').read_text() == '2' and (work / 'b.txt').read_text() == '3'
    assert not (work / 'c.txt').exists()
    blocked = [event for event in acc.tool_events if event.get('status') == 'error']
    assert len(blocked) == 1 and '超出小单豁免范围' in blocked[0]['output']


def test_custom_delegate_direct_write_disabled(db, work, monkeypatch):
    db.set_setting('ui_prefs', dict(delegate_direct_max_files=0))
    result, seen, acc = _delegate_turn(monkeypatch, work, db, [])
    names = {tool['function']['name'] for tool in seen[0]['tools']}
    assert result[0] == 0 and not names & {'write_file', 'edit_file', 'run_command'}
    assert '不能直接改文件' in seen[0]['messages'][0]['content']


def test_custom_provider_forwards_verify_and_step_timeout(db, work, monkeypatch):
    (work / 'x.py').write_text('print(1)\n', encoding='utf-8')
    child = AsyncMock(return_value=_exec_res('sa_child', files=['x.py']))
    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    calls = [
        ('run_subagent', {'task': '改代码', 'verify_cmds': ['pytest -q'], 'acceptance': '全绿', 'step_timeout_sec': 120}),
        ('read_file', {'path': 'x.py'}),
    ]
    result, _, _ = _delegate_turn(monkeypatch, work, db, calls)
    assert result[0] == 0 and child.await_count == 1
    kw = child.await_args.kwargs
    assert kw['verify_cmds'] == ['pytest -q'] and kw['acceptance'] == '全绿' and kw['step_timeout_sec'] == 120.0


def test_http_send_and_queue_accept_subagent_step_timeout_and_verify_rounds(db, work, monkeypatch):
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    monkeypatch.setattr(cli.af, 'maybe_pre_switch_account', AsyncMock(return_value=None))
    captured: list[dict] = []
    hold_gate: dict[str, asyncio.Event] = {}

    async def fake_run_turn_task(**kwargs):
        captured.append(kwargs)
        ev = hold_gate.get(kwargs['thread_id'])
        if ev is not None:
            await ev.wait()

    monkeypatch.setattr(runner, '_run_turn_task', fake_run_turn_task)
    client = TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000),
                        headers={'x-tailai-admin-node': '1'})

    # 1) 新建会话发首条消息（附带前端 subagentOptions 全量运行参数）不应抛 TypeError HTTP 500
    res_new = client.post('/api/threads/new/send', json=dict(
        text='测试新会话发送',
        engine='codex',
        workspace_dir=str(work),
        permission_mode='delegate',
        default_subagent='codex',
        subagent_step_timeout=240,
        subagent_verify_rounds=1,
        default_subagent_timeout=900,
        delegate_review_rounds=2,
        delegate_max_parallel=4,
        subagent_lock_wait_sec=180,
    ))
    assert res_new.status_code == 200, res_new.text
    tid = res_new.json()['thread']['id']
    assert captured[-1]['subagent_step_timeout'] == 240
    assert captured[-1]['subagent_verify_rounds'] == 1

    # 2) 已有会话发消息 + 排队模式均正常透传单步超时与验收轮次
    res_existing = client.post(f'/api/threads/{tid}/send', json=dict(
        text='测试已有会话续发',
        engine='codex',
        workspace_dir=str(work),
        subagent_step_timeout=150,
        subagent_verify_rounds=3,
    ))
    assert res_existing.status_code == 200, res_existing.text
    assert captured[-1]['subagent_step_timeout'] == 150
    assert captured[-1]['subagent_verify_rounds'] == 3

    monkeypatch.setattr(runner, 'is_running', lambda thread_id: thread_id == tid)
    res_queue = client.post(f'/api/threads/{tid}/send', json=dict(
        text='测试排队消息',
        mode='queue',
        engine='codex',
        workspace_dir=str(work),
        subagent_step_timeout=210,
        subagent_verify_rounds=0,
    ))
    assert res_queue.status_code == 200 and res_queue.json()['queued'] is True
    queued_opts = runner._turn_options(runner._queued_turns[tid][0])
    assert queued_opts['subagent_step_timeout'] == 210
    assert queued_opts['subagent_verify_rounds'] == 0
