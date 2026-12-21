"""并发主对话按需隔离、自动三方融合、AI 裁决回滚与项目级策略端到端测试。"""

from __future__ import annotations

import asyncio
import base64
import json
import os
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from modules import account_failover as af
from modules import cli_runners as cli
from modules import engine_accounts as ea
from modules import subagent_harness as harness
from modules import workspace_isolation
from modules import workspace_merge
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter

_VERDICT_TEMPLATE = (
    '已完成冲突融合。\n```json\n'
    '{"decision": "%s", "rationale": "%s", "confidence": "%s"}\n```'
)


def _verdict(decision: str, rationale: str, confidence: str = 'high') -> str:
    """生成独立新 AI 裁判的标准裁决 JSON 文本。"""
    return _VERDICT_TEMPLATE % (decision, rationale, confidence)


def _fake_proc(text: str) -> SimpleNamespace:
    """构造 codex JSON 事件流的伪造子进程句柄。"""
    stdout = asyncio.StreamReader()
    frames = [{'type': 'item.completed', 'item': {'type': 'agent_message', 'text': text}}]
    for frame in frames:
        stdout.feed_data((json.dumps(frame, ensure_ascii=False) + '\n').encode('utf-8'))
    stdout.feed_eof()
    stderr = asyncio.StreamReader()
    stderr.feed_eof()
    return SimpleNamespace(
        stdin=Mock(drain=AsyncMock()),
        stdout=stdout,
        stderr=stderr,
        wait=AsyncMock(return_value=0),
        returncode=None,
        pid=0,
    )


def _prompt_from_cmd(cmd) -> str:
    """从伪造命令行参数还原完整提示词，便于测试按任务路由。"""
    for arg in cmd:
        if isinstance(arg, str) and arg.startswith('--test-prompt='):
            token = arg.split('=', 1)[1]
            return base64.urlsafe_b64decode(token.encode('ascii')).decode('utf-8')
    return ''


@pytest.fixture
def manager(tmp_path, monkeypatch):
    """隔离主对话管理器、数据库与出口探活。"""
    monkeypatch.delenv('TAILAI_SUBAGENT_LOCK_WAIT_SEC', raising=False)
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
    with closing(HubDatabase(tmp_path / 'hub.db')) as db:
        router = LocalExitProxyRouter()
        runner = cli.ThreadRunManager(db, router)
        monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'}))
        monkeypatch.setattr(cli, '_discovered_main_engine', lambda *_: {})
        monkeypatch.setattr(cli, 'schedule_auto_title', lambda *_: None)
        yield runner, db, tmp_path


def _drain(queue):
    events = []
    while not queue.empty():
        events.append(queue.get_nowait())
    return events


async def _start(runner, tid, workspace, mode='auto', engine='codex'):
    started = await runner.start_turn(
        tid, f'测试 {tid}', engine, permission_mode=mode, workspace_dir=str(workspace),
        subagent_lock_wait_sec=60, suppress_push=True)
    return started, runner._active_tasks[tid]


def _assistant_message(db, thread_id):
    return [m for m in db.list_messages(thread_id) if m['role'] == 'assistant'][0]


def test_single_main_turn_exclusive_workspace_writes_directly_without_copy(manager, monkeypatch):
    """单主对话独占目录时零拷贝直写，不创建隔离副本、不产生融合记录。"""
    runner, db, root = manager
    workspace = root / 'solo_project'
    workspace.mkdir()
    (workspace / 'shared.txt').write_text('orig\n', encoding='utf-8')
    thread = db.create_thread(title='独占会话', workspace_dir=str(workspace))
    observed = {}

    def forbid_sandbox(*args, **kwargs):
        raise AssertionError('独占目录不得创建隔离副本')

    monkeypatch.setattr(workspace_isolation, 'create_isolated_sandbox', forbid_sandbox)

    async def execute(**kwargs):
        observed['workspace_dir'] = kwargs['workspace_dir']
        observed['prompt'] = kwargs['prompt_to_send']
        Path(kwargs['workspace_dir'], 'shared.txt').write_text('direct\n', encoding='utf-8')
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    events = runner.subscribe(thread['id'])

    async def scenario():
        _, task = await _start(runner, thread['id'], workspace)
        await asyncio.wait_for(task, 5)

    asyncio.run(scenario())
    assert observed['workspace_dir'] == str(workspace.resolve())
    assert '隔离副本工作提示' not in observed['prompt']
    assert (workspace / 'shared.txt').read_text(encoding='utf-8') == 'direct\n'
    assert not [e for e in _drain(events) if e.get('type') == 'turn_isolation_active']
    assert db.list_subagent_merge_records_for_thread(thread['id']) == []
    assistant = _assistant_message(db, thread['id'])
    assert 'lock_queue' not in (assistant.get('stage_metrics') or {})


def test_concurrent_main_turn_auto_isolates_and_clean_merges(manager, monkeypatch):
    """并发活跃写者存在时第二个主对话自动进入隔离副本，完工后无冲突三方融合并落库。"""
    runner, db, root = manager
    workspace = root / 'project_clean'
    workspace.mkdir()
    shared = workspace / 'shared.txt'
    shared.write_text('line1\nline2\nline3\nline4\nline5\n', encoding='utf-8')
    a = db.create_thread(title='会话 A', workspace_dir=str(workspace))
    b = db.create_thread(title='会话 B', workspace_dir=str(workspace))
    a_ready = asyncio.Event()
    release_a = asyncio.Event()
    calls: dict[str, list[dict]] = {a['id']: [], b['id']: []}

    async def execute(**kwargs):
        tid = kwargs['thread_id']
        entry = dict(workspace_dir=kwargs['workspace_dir'], prompt=kwargs['prompt_to_send'])
        calls[tid].append(entry)
        target = Path(kwargs['workspace_dir']) / 'shared.txt'
        if tid == a['id']:
            target.write_text(
                target.read_text(encoding='utf-8').replace('line1', 'line1-A'),
                encoding='utf-8')
            a_ready.set()
            await release_a.wait()
        else:
            target.write_text(
                target.read_text(encoding='utf-8').replace('line5', 'line5-B'),
                encoding='utf-8')
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    b_events = runner.subscribe(b['id'])

    async def scenario():
        try:
            _, task_a = await _start(runner, a['id'], workspace)
            await asyncio.wait_for(a_ready.wait(), 3)
            _, task_b = await _start(runner, b['id'], workspace)
            await asyncio.wait_for(task_b, 10)
            assert (workspace / 'shared.txt').read_text(encoding='utf-8').replace(
                'line1-A', 'line1').replace('line5-B', 'line5') == (
                'line1\nline2\nline3\nline4\nline5\n')
            release_a.set()
            await asyncio.wait_for(task_a, 5)
        finally:
            release_a.set()
            for tid in (a['id'], b['id']):
                task = runner._active_tasks.get(tid)
                if task and not task.done():
                    task.cancel()
            await asyncio.gather(*(t for t in (runner._active_tasks.get(a['id']),
                                               runner._active_tasks.get(b['id'])) if t),
                                 return_exceptions=True)

    asyncio.run(scenario())
    assert len(calls[a['id']]) == 1 and len(calls[b['id']]) == 1
    assert calls[a['id']][0]['workspace_dir'] == str(workspace.resolve())
    assert calls[b['id']][0]['workspace_dir'] != str(workspace.resolve())
    assert '隔离副本工作提示' in calls[b['id']][0]['prompt']
    assert '自动三方融合' in calls[b['id']][0]['prompt']
    merged_text = (workspace / 'shared.txt').read_text(encoding='utf-8')
    assert 'line1-A' in merged_text and 'line5-B' in merged_text

    events = _drain(b_events)
    isolation_events = [e for e in events if e.get('type') == 'turn_isolation_active']
    assert isolation_events
    assert isolation_events[0]['thread_id'] == b['id']
    assert isolation_events[0]['isolation_mode'] in ('copy', 'git')
    assert '会话「会话 A」' in isolation_events[0]['holders']
    assert isolation_events[0]['policy']['isolation_mode'] == 'auto_merge'
    assistant_b = _assistant_message(db, b['id'])
    assert (assistant_b.get('stage_metrics') or {}).get('lock_queue', {}).get('isolated') is True

    run_id = f"main_{b['id']}_{assistant_b['id']}"
    record = db.get_latest_merge_for_run(run_id)
    assert record and record['status'] == 'clean_merged'
    assert record['thread_id'] == b['id']
    assert record['message_id'] == assistant_b['id']
    assert record['merged_files'] and record['merged_files'][0]['path'] == 'shared.txt'
    merge_events = [e for e in events if e.get('type') == 'subagent_merge_updated']
    assert merge_events
    event = merge_events[0]
    assert event['holder_kind'] == 'main_turn'
    assert event['thread_id'] == b['id']
    assert event['message_id'] == assistant_b['id']
    assert event['run_id'] == run_id
    assert event['merge_record']['status'] == 'clean_merged'
    assert 'pre_merge_snap_dir' not in event['merge_record']
    assert 'theirs_snap_dir' not in event['merge_record']
    assert 'workspace_dir' not in event['merge_record']
    # 隔离执行不得篡改数据库中的会话工作目录，合并变更计入本轮 changed_files。
    assert db.get_thread(b['id'])['workspace_dir'] == str(workspace)
    assert 'shared.txt' in (db.get_thread(b['id']).get('last_turn_changed_files') or [])


def test_concurrent_main_turn_conflict_arbiter_merge_and_revert(manager, monkeypatch):
    """并发主对话同行冲突触发独立新 AI 裁决落盘，且可一键撤回。"""
    runner, db, root = manager
    workspace = root / 'project_conflict'
    workspace.mkdir()
    shared = workspace / 'shared.txt'
    shared.write_text('alpha\nbeta\ngamma\n', encoding='utf-8')
    a = db.create_thread(title='冲突甲', workspace_dir=str(workspace))
    b = db.create_thread(title='冲突乙', workspace_dir=str(workspace))
    a_started = asyncio.Event()
    b_started = asyncio.Event()
    a_wrote = asyncio.Event()
    release_a = asyncio.Event()
    arbiter_calls: list[str] = []

    original_once = harness._run_harness_subagent_once

    async def fake_once(*args, **kwargs):
        if str(kwargs.get('task_kind') or '') == 'merge_arbiter':
            prompt_text = args[1] if len(args) > 1 else kwargs.get('task', '')
            cwd = Path(str(args[2] if len(args) > 2 else kwargs.get('workspace_dir')))
            arbiter_calls.append(str(cwd))
            assert cwd.resolve() != workspace.resolve()
            target = cwd / 'shared.txt'
            content = target.read_text(encoding='utf-8')
            assert '<<<<<<<' in content and '>>>>>>>' in content
            target.write_text('alpha\nbeta-合并\ngamma\n', encoding='utf-8')
            return {
                'ok': True,
                'content': _verdict('merged_both', '双方改动同一行，按独立裁判结论融合为 beta-合并'),
                'model': 'mock-arbiter',
            }
        return await original_once(*args, **kwargs)

    monkeypatch.setattr(harness, '_run_harness_subagent_once', fake_once)

    async def execute(**kwargs):
        tid = kwargs['thread_id']
        target = Path(kwargs['workspace_dir']) / 'shared.txt'
        if tid == a['id']:
            a_started.set()
            await asyncio.wait_for(b_started.wait(), 5)
            # 等第二个会话的隔离副本建好后再改主目录，形成真实三方冲突。
            target.write_text('alpha\nbeta-甲\ngamma\n', encoding='utf-8')
            a_wrote.set()
            await release_a.wait()
        else:
            b_started.set()
            await asyncio.wait_for(a_wrote.wait(), 5)
            target.write_text('alpha\nbeta-乙\ngamma\n', encoding='utf-8')
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    b_events = runner.subscribe(b['id'])

    async def scenario():
        try:
            _, task_a = await _start(runner, a['id'], workspace)
            await asyncio.wait_for(a_started.wait(), 3)
            _, task_b = await _start(runner, b['id'], workspace)
            await asyncio.wait_for(task_b, 10)
            release_a.set()
            await asyncio.wait_for(task_a, 5)
        finally:
            release_a.set()
            for tid in (a['id'], b['id']):
                task = runner._active_tasks.get(tid)
                if task and not task.done():
                    task.cancel()
            await asyncio.gather(*(t for t in (runner._active_tasks.get(a['id']),
                                               runner._active_tasks.get(b['id'])) if t),
                                 return_exceptions=True)

    asyncio.run(scenario())
    assert len(arbiter_calls) == 1
    assert (workspace / 'shared.txt').read_text(encoding='utf-8') == 'alpha\nbeta-合并\ngamma\n'
    assistant_b = _assistant_message(db, b['id'])
    run_id = f"main_{b['id']}_{assistant_b['id']}"
    record = db.get_latest_merge_for_run(run_id)
    assert record and record['status'] == 'arbiter_merged'
    assert record['arbiter_decision'] == 'merged_both'
    assert '独立裁判结论' in record['arbiter_rationale']
    assert record['merged_files'][0]['path'] == 'shared.txt'
    merge_events = [e for e in _drain(b_events) if e.get('type') == 'subagent_merge_updated']
    assert merge_events and merge_events[0]['merge_record']['status'] == 'arbiter_merged'

    reverted = workspace_merge.revert_merge_transaction(str(workspace), record)
    assert reverted['ok'] is True and reverted['reverted'] is True
    assert (workspace / 'shared.txt').read_text(encoding='utf-8') == 'alpha\nbeta-甲\ngamma\n'


@pytest.mark.parametrize('policy_patch', [
    {'isolate_main_turns': False},
    {'isolation_mode': 'off'},
])
def test_project_policy_disables_main_turn_isolation_keeps_concurrent_notice(
        manager, monkeypatch, policy_patch):
    """项目级关闭主对话隔离时保留原并发提示行为，不创建隔离副本。"""
    runner, db, root = manager
    workspace = root / 'project_disabled'
    workspace.mkdir()
    (workspace / '.crewdeck-merge.json').write_text(
        json.dumps(policy_patch, ensure_ascii=False), encoding='utf-8')
    a = db.create_thread(title='会话 A', workspace_dir=str(workspace))
    b = db.create_thread(title='会话 B', workspace_dir=str(workspace))
    a_ready = asyncio.Event()
    release_a = asyncio.Event()
    b_call = {}

    def forbid_sandbox(*args, **kwargs):
        raise AssertionError('项目策略关闭隔离时不得创建隔离副本')

    monkeypatch.setattr(workspace_isolation, 'create_isolated_sandbox', forbid_sandbox)

    async def execute(**kwargs):
        tid = kwargs['thread_id']
        if tid == a['id']:
            a_ready.set()
            await release_a.wait()
        else:
            b_call['workspace_dir'] = kwargs['workspace_dir']
            b_call['prompt'] = kwargs['prompt_to_send']
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    b_events = runner.subscribe(b['id'])

    async def scenario():
        try:
            _, task_a = await _start(runner, a['id'], workspace)
            await asyncio.wait_for(a_ready.wait(), 3)
            _, task_b = await _start(runner, b['id'], workspace)
            await asyncio.wait_for(task_b, 5)
            release_a.set()
            await asyncio.wait_for(task_a, 5)
        finally:
            release_a.set()
            for tid in (a['id'], b['id']):
                task = runner._active_tasks.get(tid)
                if task and not task.done():
                    task.cancel()
            await asyncio.gather(*(t for t in (runner._active_tasks.get(a['id']),
                                               runner._active_tasks.get(b['id'])) if t),
                                 return_exceptions=True)

    asyncio.run(scenario())
    assert b_call['workspace_dir'] == str(workspace.resolve())
    assert '隔离副本工作提示' not in b_call['prompt']
    events = _drain(b_events)
    assert not [e for e in events if e.get('type') == 'turn_isolation_active']
    notices = [e for e in events if e.get('type') == 'turn_lock_concurrent']
    assert notices and notices[0]['holders'] == '会话「会话 A」'
    assistant_b = _assistant_message(db, b['id'])
    assert assistant_b['stage_metrics']['lock_queue'] == {
        'waiting': False,
        'concurrent': True,
        'holders': '会话「会话 A」',
        'overlaps': '全工作区',
    }
    assert db.list_subagent_merge_records_for_thread(b['id']) == []


@pytest.fixture
def subagent_hub(tmp_path, monkeypatch):
    """隔离子代理运行环境：真实隔离/融合模块与伪造 codex 子进程。"""
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_PARENT_', 'TAILAI_SUBAGENT_', 'TAILAI_DEFAULT_SUBAGENT',
                            'TAILAI_DELEGATE_')):
            monkeypatch.delenv(key, raising=False)
    monkeypatch.delenv('TAILAI_THREAD_ID', raising=False)
    monkeypatch.delenv('TAILAI_MESSAGE_ID', raising=False)
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
    ws = tmp_path / 'work'
    ws.mkdir()
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *args, **kwargs: True)
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
    monkeypatch.setattr(af, 'maybe_pre_switch_account', AsyncMock(return_value=None))
    monkeypatch.setattr(harness, 'keepalive_mod', None, raising=False)
    monkeypatch.setattr(harness, '_stop_group', AsyncMock())
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args, **kwargs: 'oracle_sg')
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    monkeypatch.setattr(harness.cli, 'local_rules_text', lambda *args, **kwargs: '')
    monkeypatch.setattr(harness.wb, 'turn_credits', lambda *args, **kwargs: None)
    original_build = cli.build_cli_command

    def wrapped_build(engine, prompt, workspace_dir, *args, **kwargs):
        cmd, payload = original_build(engine, prompt, workspace_dir, *args, **kwargs)
        token = base64.urlsafe_b64encode(prompt.encode('utf-8')).decode('ascii')
        return [*cmd, f'--test-prompt={token}'], payload

    monkeypatch.setattr(cli, 'build_cli_command', wrapped_build)
    with closing(HubDatabase(tmp_path / 'data' / 'hub.db')) as db:
        monkeypatch.setattr(harness, 'DB_PATH', db.db_path)
        yield SimpleNamespace(ws=ws, db=db, home=home, tmp=tmp_path)


def _install_spawner(monkeypatch, handler):
    """安装可路由提示词的伪造子进程启动器，并记录每次启动信息。"""
    calls: list[dict] = []

    async def spawn(*cmd, cwd=None, env=None, **_kwargs):
        prompt = _prompt_from_cmd(cmd)
        cwd_path = Path(str(cwd)).resolve()
        entry = dict(prompt=prompt, cwd=str(cwd_path), env=dict(env or {}))
        calls.append(entry)
        text = await handler(prompt, cwd_path, entry)
        return _fake_proc(text)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', spawn)
    return calls


def test_project_policy_extra_high_risk_patterns_in_subagent_merge(subagent_hub, monkeypatch):
    """项目级 .crewdeck-merge.json 自定义高风险模式在子代理隔离融合中触发止损。"""
    (subagent_hub.ws / 'payments').mkdir(exist_ok=True)
    ledger = subagent_hub.ws / 'payments' / 'ledger.txt'
    ledger.write_text('v1\n', encoding='utf-8')
    (subagent_hub.ws / '.crewdeck-merge.json').write_text(
        json.dumps({'extra_high_risk_patterns': ['payments/*']}, ensure_ascii=False),
        encoding='utf-8')
    barrier = asyncio.Event()
    arrived = []

    async def handler(prompt, cwd, entry):
        if '独立合并裁判' in prompt:
            raise AssertionError('命中项目自定义高风险模式不得拉起自动裁决 AI')
        if 'CUSTOM-A' in prompt:
            arrived.append('A')
            if len(arrived) >= 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), 3)
            (cwd / 'payments' / 'ledger.txt').write_text('v1-a\n', encoding='utf-8')
            return '甲完成'
        if 'CUSTOM-B' in prompt:
            arrived.append('B')
            if len(arrived) >= 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), 3)
            main_file = ledger
            for _ in range(600):
                if 'v1-a' in main_file.read_text(encoding='utf-8'):
                    break
                await asyncio.sleep(0.01)
            else:
                raise AssertionError('先完成方未及时合入主目录')
            (cwd / 'payments' / 'ledger.txt').write_text('v1-b\n', encoding='utf-8')
            return '乙完成'
        raise AssertionError(f'未预期的子进程提示词：{prompt[:120]}')

    calls = _install_spawner(monkeypatch, handler)

    async def run_both():
        return await asyncio.gather(
            harness.run_harness_subagent(
                'codex', 'CUSTOM-A 修改账本', str(subagent_hub.ws), permission_mode='auto',
                db=subagent_hub.db, subagent_depth=0, timeout_sec=20, run_id='sa_custom_a'),
            harness.run_harness_subagent(
                'codex', 'CUSTOM-B 修改账本', str(subagent_hub.ws), permission_mode='auto',
                db=subagent_hub.db, subagent_depth=0, timeout_sec=20, run_id='sa_custom_b'),
        )

    result_a, result_b = asyncio.run(run_both())
    pending = next(item for item in (result_a, result_b)
                   if item.get('merge_status') == 'conflict_pending')
    assert pending['merge_high_risk_reasons']
    assert any('payments/*' in reason for reason in pending['merge_high_risk_reasons'])
    record = subagent_hub.db.get_subagent_merge_record(pending['merge_id'])
    assert record and record['status'] == 'conflict_pending'
    assert record['conflict_files'] == ['payments/ledger.txt']
    assert any('payments/*' in reason for reason in record['high_risk_reasons'])
    assert ledger.read_text(encoding='utf-8') == 'v1-a\n'
    assert all('独立合并裁判' not in entry['prompt'] for entry in calls)


def test_project_policy_verify_cmds_in_subagent_merge(subagent_hub, monkeypatch):
    """项目级 .crewdeck-merge.json 自定义 verify_cmds 在子代理冲突裁决验测中生效。"""
    (subagent_hub.ws / 'shared.txt').write_text('alpha\nbeta\ngamma\n', encoding='utf-8')
    marker = subagent_hub.tmp / 'policy_verify_ran.txt'
    (subagent_hub.ws / '.crewdeck-merge.json').write_text(
        json.dumps({'verify_cmds': [f"printf ran > '{marker}'"]}, ensure_ascii=False),
        encoding='utf-8')
    barrier = asyncio.Event()
    arrived = []

    async def handler(prompt, cwd, entry):
        if '独立合并裁判' in prompt:
            assert cwd != subagent_hub.ws.resolve()
            target = cwd / 'shared.txt'
            content = target.read_text(encoding='utf-8')
            assert '<<<<<<<' in content and '>>>>>>>' in content
            target.write_text('alpha\nbeta-合并\ngamma\n', encoding='utf-8')
            return _verdict('merged_both', '同行冲突按独立裁判结论融合')
        if 'VERIFY-A' in prompt:
            arrived.append('A')
            if len(arrived) >= 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), 3)
            (cwd / 'shared.txt').write_text('alpha\nbeta-甲\ngamma\n', encoding='utf-8')
            return '甲完成'
        if 'VERIFY-B' in prompt:
            arrived.append('B')
            if len(arrived) >= 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), 3)
            main_file = subagent_hub.ws / 'shared.txt'
            for _ in range(600):
                if 'beta-甲' in main_file.read_text(encoding='utf-8'):
                    break
                await asyncio.sleep(0.01)
            else:
                raise AssertionError('先完成方未及时合入主目录')
            (cwd / 'shared.txt').write_text('alpha\nbeta-乙\ngamma\n', encoding='utf-8')
            return '乙完成'
        raise AssertionError(f'未预期的子进程提示词：{prompt[:120]}')

    _install_spawner(monkeypatch, handler)

    async def run_both():
        return await asyncio.gather(
            harness.run_harness_subagent(
                'codex', 'VERIFY-A 修改共享文件', str(subagent_hub.ws), permission_mode='auto',
                db=subagent_hub.db, subagent_depth=0, timeout_sec=20, run_id='sa_verify_policy_a'),
            harness.run_harness_subagent(
                'codex', 'VERIFY-B 修改共享文件', str(subagent_hub.ws), permission_mode='auto',
                db=subagent_hub.db, subagent_depth=0, timeout_sec=20, run_id='sa_verify_policy_b'),
        )

    result_a, result_b = asyncio.run(run_both())
    merged_result = next(item for item in (result_a, result_b)
                         if item.get('merge_status') == 'arbiter_merged')
    assert merged_result['arbiter_decision'] == 'merged_both'
    assert marker.is_file() and marker.read_text(encoding='utf-8') == 'ran'
    record = subagent_hub.db.get_subagent_merge_record(merged_result['merge_id'])
    assert record and record['status'] == 'arbiter_merged'
    assert record['verify_passed'] is True
    assert (subagent_hub.ws / 'shared.txt').read_text(encoding='utf-8') == 'alpha\nbeta-合并\ngamma\n'
