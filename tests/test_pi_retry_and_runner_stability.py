"""Pi 重试收敛与主运行器稳定性的回归测试。"""
import asyncio
import json
import sqlite3
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from modules import cli_runners as cli
from modules import engine_accounts as ea
from modules import subagent_snapshot
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.context_bridge import TurnContextPlan
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.pi_rpc_server import _run_prompt_loop
from modules.turn_control import TurnControl


pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture
async def runtime(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'stability.db')
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    thread = db.create_thread(
        workspace_dir=str(workspace), preferred_engine='codex', title='稳定性回归')
    runner = ThreadRunManager(db, LocalExitProxyRouter(port=0))
    try:
        yield SimpleNamespace(db=db, runner=runner, tid=thread['id'], workspace=workspace)
    finally:
        tasks = list(runner._active_tasks.values())
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        for control in list(runner._controls.values()):
            control.close()
        runner._controls.clear()
        runner._turn_accs.clear()
        db.close()


def _assistant_end(text='', *, stop_reason='stop', error=''):
    return dict(type='message_end', message=dict(
        role='assistant', content=[dict(type='text', text=text)] if text else [],
        stopReason=stop_reason, errorMessage=error))


def _retry_success_frames():
    return [
        dict(type='message_start'),
        _assistant_end(stop_reason='error', error='HTTP 503 Service Unavailable'),
        dict(type='auto_retry_start', attempt=1, maxAttempts=3),
        dict(type='auto_retry_end', success=True, attempt=1),
        dict(type='tool_execution_start', toolCallId='read-1', toolName='read', args={'path': 'a.py'}),
        dict(type='tool_execution_end', toolCallId='read-1', toolName='read', args={'path': 'a.py'},
             result='ok', isError=False),
        dict(type='message_start'),
        _assistant_end('重试成功'),
    ]


def _feed_jsonl(acc, frames):
    for frame in frames:
        acc.feed_line(json.dumps(frame, ensure_ascii=False))


class _FakePiConnection:
    def __init__(self, frames):
        self.frames = iter(frames)
        self.serial = 0
        self.reusable = True

    def prompt(self, command, text, workspace, attachments):
        self.serial += 1
        return str(self.serial)

    async def read(self):
        return next(self.frames)

    @staticmethod
    def result(frame):
        assert frame.get('success') is True, frame
        return frame.get('data') or {}

    async def call(self, command, **params):
        raise AssertionError(f'unexpected RPC call: {command}')


async def _run_rpc_frames(frames):
    acc = StreamTurnAccumulator('pi')
    control = TurnControl('turn', 'rpc', lambda _: None)
    wire = [
        dict(type='response', id='1', command='prompt', success=True,
             data={'disposition': 'started'}),
        dict(type='agent_start'),
        *frames,
        dict(type='agent_settled', aborted=False),
    ]
    rc, error = await _run_prompt_loop(
        _FakePiConnection(wire), '/workspace', 'task', [], control, acc,
        lambda: None, start_question=lambda _frame: None)
    return acc, rc, error


@pytest.mark.parametrize('with_retry_end', [True, False])
async def test_pi_jsonl_retry_success_is_done(with_retry_end):
    frames = _retry_success_frames()
    if not with_retry_end:
        frames = [frame for frame in frames if frame['type'] != 'auto_retry_end']
    acc = StreamTurnAccumulator('pi')
    _feed_jsonl(acc, frames)

    assert acc.errors == []
    assert acc._pi_pending_error == ''
    assert acc.content == '重试成功'
    assert acc.tool_events[0]['status'] == 'done'
    assert acc.finish(0) == 'done'


@pytest.mark.parametrize('failure_kind', ['retry_exhausted', 'unrecovered', 'aborted'])
async def test_pi_jsonl_final_failure_keeps_exact_error(failure_kind):
    if failure_kind == 'retry_exhausted':
        frames = [
            _assistant_end(stop_reason='error', error='HTTP 503 Service Unavailable'),
            dict(type='auto_retry_start', attempt=1, maxAttempts=3),
            dict(type='auto_retry_end', success=False, attempt=3,
                 finalError='HTTP 503 Service Unavailable: retries exhausted'),
        ]
        expected = 'HTTP 503 Service Unavailable: retries exhausted'
    elif failure_kind == 'unrecovered':
        frames = [_assistant_end(stop_reason='error', error='HTTP 503 Service Unavailable')]
        expected = 'HTTP 503 Service Unavailable'
    else:
        frames = [_assistant_end(stop_reason='aborted')]
        expected = 'Pi 请求已中止'

    acc = StreamTurnAccumulator('pi')
    _feed_jsonl(acc, frames)
    assert acc.errors == ([expected] if failure_kind == 'retry_exhausted' else [])
    assert acc.finish(0) == 'error'
    assert acc.errors == [expected]
    assert acc._pi_pending_error == ''


async def test_pi_rpc_and_subagent_paths_agree_on_retry_success():
    frames = _retry_success_frames()
    rpc_acc, rc, error = await _run_rpc_frames(frames)
    subagent_acc = StreamTurnAccumulator('pi')
    _feed_jsonl(subagent_acc, frames)

    assert (rc, error) == (0, '')
    assert rpc_acc.finish(rc) == subagent_acc.finish(0) == 'done'
    assert rpc_acc.errors == subagent_acc.errors == []
    assert rpc_acc.content == subagent_acc.content == '重试成功'
    assert rpc_acc.tool_events == subagent_acc.tool_events


@pytest.mark.parametrize('failure_kind', ['retry_exhausted', 'unrecovered'])
async def test_pi_rpc_and_subagent_paths_agree_on_final_failure(failure_kind):
    if failure_kind == 'retry_exhausted':
        frames = [
            _assistant_end(stop_reason='error', error='HTTP 503 Service Unavailable'),
            dict(type='auto_retry_end', success=False,
                 finalError='HTTP 503 Service Unavailable: retries exhausted'),
        ]
        expected = 'HTTP 503 Service Unavailable: retries exhausted'
    else:
        frames = [_assistant_end(stop_reason='error', error='HTTP 503 Service Unavailable')]
        expected = 'HTTP 503 Service Unavailable'

    rpc_acc, rc, error = await _run_rpc_frames(frames)
    subagent_acc = StreamTurnAccumulator('pi')
    _feed_jsonl(subagent_acc, frames)

    assert rc == 1 and error == expected
    assert rpc_acc.finish(rc) == subagent_acc.finish(0) == 'error'
    assert rpc_acc.errors == subagent_acc.errors == [expected]


async def test_start_turn_uses_atomic_message_creation(runtime, monkeypatch):
    db, runner, tid = runtime.db, runtime.runner, runtime.tid
    atomic_calls = []
    snapshot_calls = []
    original_atomic = db.create_turn_messages_atomic

    def atomic(**kwargs):
        atomic_calls.append(kwargs)
        return original_atomic(**kwargs)

    def capture(message_id, workspace_dir):
        snapshot_calls.append((message_id, workspace_dir))
        return True

    monkeypatch.setattr(db, 'create_turn_messages_atomic', atomic)
    monkeypatch.setattr(db, 'capture_workspace', capture)
    monkeypatch.setattr(runner, '_run_turn_task', AsyncMock())

    result = await runner.start_turn(
        tid, '原子创建', 'codex', model='model-x', effort='high', attachments=[])

    assert len(atomic_calls) == 1
    call = atomic_calls[0]
    assert call['thread_id'] == tid and call['user_text'] == '原子创建'
    assert call['reuse_user'] is None and call['attachments'] == []
    assert (call['engine'], call['model'], call['effort']) == ('codex', 'model-x', 'high')
    assert call['handoff_from'] == '' and isinstance(call['started_at'], float)
    assert snapshot_calls == [(result['user_message']['id'], str(runtime.workspace))]
    assert result['user_message']['can_restore_workspace'] is True
    assert [message['role'] for message in db.list_messages(tid)] == ['user', 'assistant']
    assert db.get_thread(tid)['last_status'] == 'running'


async def test_start_turn_snapshot_failure_does_not_rollback_atomic_turn(runtime, monkeypatch):
    db, runner, tid = runtime.db, runtime.runner, runtime.tid
    monkeypatch.setattr(runner, '_run_turn_task', AsyncMock())

    def fail_snapshot(*_args):
        raise OSError('snapshot unavailable')

    monkeypatch.setattr(db, 'capture_workspace', fail_snapshot)
    result = await runner.start_turn(tid, '快照失败仍启动', 'codex')

    assert [message['role'] for message in db.list_messages(tid)] == ['user', 'assistant']
    assert result['assistant_message']['status'] == 'streaming'
    assert db.get_thread(tid)['last_status'] == 'running'


async def test_start_turn_atomic_failure_leaves_no_messages_or_lease(runtime):
    db, runner, tid = runtime.db, runtime.runner, runtime.tid
    before_status = db.get_thread(tid)['last_status']
    with db._connect() as conn:
        conn.execute(
            "CREATE TRIGGER fail_stability_assistant BEFORE INSERT ON messages "
            "WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, 'forced assistant failure'); END")

    with pytest.raises(sqlite3.IntegrityError, match='forced assistant failure'):
        await runner.start_turn(tid, '事务回滚', 'codex')

    assert db.list_messages(tid) == []
    assert db.get_thread(tid)['last_status'] == before_status
    assert tid not in db.list_live_leased_thread_ids()
    assert not runner.is_running(tid)


async def test_resume_queue_returns_false_and_restores_paused_queue_on_failure(runtime, monkeypatch):
    runner, tid = runtime.runner, runtime.tid
    item = dict(id='q-failure', text='稍后', attachment_folders=[], created_at=1.0,
                engine='codex', workspace_dir=str(runtime.workspace))
    runner._queued_turns[tid] = [item]
    runner._queue_paused[tid] = True
    monkeypatch.setattr(runner, 'start_turn', AsyncMock(side_effect=RuntimeError('启动失败')))

    assert await runner.resume_queue(tid) is False
    assert runner.is_queue_paused(tid)
    assert runner._queued_turns[tid] == [item]
    assert not runner.is_running(tid)


async def test_resume_queue_returns_true_only_after_successful_start(runtime, monkeypatch):
    runner, tid = runtime.runner, runtime.tid
    item = dict(id='q-success', text='立即', attachment_folders=[], created_at=1.0,
                engine='codex', workspace_dir=str(runtime.workspace))
    runner._queued_turns[tid] = [item]
    runner._queue_paused[tid] = True
    start = AsyncMock(return_value={
        'thread': {'id': tid}, 'user_message': {'id': 1}, 'assistant_message': {'id': 2},
    })
    monkeypatch.setattr(runner, 'start_turn', start)

    assert await runner.resume_queue(tid) is True
    start.assert_awaited_once()
    assert not runner.is_queue_paused(tid)
    assert not runner._queued_turns.get(tid)


def _turn_plan():
    return TurnContextPlan(
        resume_session_id='', final_prompt='继续', handoff_from='', synced_msg_count=0)


async def _cancel_blocked_baseline(runtime, monkeypatch, *, install_new_state=False):
    db, runner, tid, workspace = runtime.db, runtime.runner, runtime.tid, runtime.workspace
    message_id = db.add_message(tid, 'assistant', '', engine='codex', status='streaming')['id']
    old_control = TurnControl(message_id, 'codex', lambda _: None)
    runner._controls[tid] = old_control
    entered = threading.Event()
    release = threading.Event()

    def block_baseline(*_args, **_kwargs):
        entered.set()
        assert release.wait(5), '测试未释放基线采集线程'
        return {}

    monkeypatch.setattr(subagent_snapshot, 'capture_run_baseline', block_baseline)
    task = asyncio.create_task(runner._run_turn_task(
        thread_id=tid, assistant_msg_id=message_id, user_text='继续', prior_messages=[],
        plan=_turn_plan(), engine='codex', model='gpt-test', effort='', effective_exit='auto',
        permission_mode='plan', workspace_dir=str(workspace), suppress_push=True))
    assert await asyncio.to_thread(entered.wait, 3)

    new_control = new_acc = None
    if install_new_state:
        new_control = TurnControl(message_id + 1, 'codex', lambda _: None)
        new_acc = StreamTurnAccumulator('codex')
        runner._controls[tid] = new_control
        runner._turn_accs[tid] = new_acc
        runner._live_progress[tid] = {'message_id': message_id + 1}
        runner._active_auto_turns[tid] = {'workspace': 'new-turn', 'title': '新轮次'}

    task.cancel()
    try:
        await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 3)
    finally:
        release.set()
    assert task.done()
    assert db.list_messages(tid)[0]['status'] == 'cancelled'
    return old_control, new_control, new_acc, message_id


async def test_run_turn_cancel_during_baseline_cleans_all_control_state(runtime, monkeypatch):
    old_control, _, _, _ = await _cancel_blocked_baseline(runtime, monkeypatch)
    runner, tid = runtime.runner, runtime.tid
    assert tid not in runner._controls
    assert tid not in runner._turn_accs
    assert tid not in runner._live_progress
    assert tid not in runner._active_auto_turns
    old_control.close()


async def test_run_turn_cancel_during_baseline_preserves_newer_turn_state(runtime, monkeypatch):
    old_control, new_control, new_acc, message_id = await _cancel_blocked_baseline(
        runtime, monkeypatch, install_new_state=True)
    runner, tid = runtime.runner, runtime.tid
    assert runner._controls[tid] is new_control
    assert runner._turn_accs[tid] is new_acc
    assert runner._live_progress[tid]['message_id'] == message_id + 1
    assert runner._active_auto_turns[tid]['title'] == '新轮次'
    old_control.close()
