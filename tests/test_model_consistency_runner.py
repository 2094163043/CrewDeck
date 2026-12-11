"""运行器启动占位、队列选项及失败清理回归。"""
import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from modules import cli_runners as cli, engine_accounts as ea
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture
def runtime(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'hub.db')
    runner = cli.ThreadRunManager(db, LocalExitProxyRouter(port=0))
    thread = db.create_thread(workspace_dir=str(tmp_path / 'workspace'), preferred_engine='codex')
    try:
        yield SimpleNamespace(db=db, runner=runner, tid=thread['id'])
    finally:
        db.close()


def hold_lease_write(runtime, monkeypatch):
    entered = threading.Event()
    resume = threading.Event()
    original = runtime.db.upsert_run_lease

    def claim(*args, **kwargs):
        value = original(*args, **kwargs)
        entered.set()
        assert resume.wait(5), '测试未释放准备阶段'
        return value

    monkeypatch.setattr(runtime.db, 'upsert_run_lease', claim)
    return entered, resume


@pytest.mark.anyio
async def test_same_thread_has_only_one_starting_owner(runtime, monkeypatch):
    runner, tid = runtime.runner, runtime.tid
    execute = AsyncMock()
    monkeypatch.setattr(runner, '_run_turn_task', execute)
    entered, resume = hold_lease_write(runtime, monkeypatch)
    first = asyncio.create_task(runner.start_turn(tid, '第一条', 'codex'))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        assert tid in runner.active_thread_ids()
        with pytest.raises(RuntimeError, match='正在运行'):
            await runner.start_turn(tid, '第二条', 'codex')
    finally:
        resume.set()
        await asyncio.wait_for(first, 4)
    assert execute.await_count == 1
    assert len(runtime.db.list_messages(tid)) == 2


@pytest.mark.anyio
@pytest.mark.parametrize('cancel_request', [False, True])
async def test_stop_and_cancel_during_preparation_release_lease(runtime, monkeypatch, cancel_request):
    runner, tid = runtime.runner, runtime.tid
    execute = AsyncMock()
    monkeypatch.setattr(runner, '_run_turn_task', execute)
    entered, resume = hold_lease_write(runtime, monkeypatch)
    start = asyncio.create_task(runner.start_turn(tid, '待停止', 'codex'))
    assert await asyncio.to_thread(entered.wait, 3)
    if cancel_request:
        start.cancel()
        stop = None
    else:
        stop = asyncio.create_task(runner.stop_and_wait(tid))
    await asyncio.sleep(0)
    assert runner.is_running(tid)
    resume.set()
    if stop:
        await asyncio.wait_for(stop, 4)
    with pytest.raises(asyncio.CancelledError if cancel_request else RuntimeError):
        await start
    assert not runner.is_running(tid)
    assert not runtime.db.list_live_leased_thread_ids()
    assert runtime.db.list_messages(tid) == []
    assert not execute.called
    await runner.start_turn(tid, '重新发送', 'codex')
    assert execute.await_count == 1


@pytest.mark.anyio
async def test_failed_preparation_can_retry_after_lease(runtime, monkeypatch):
    runner, tid = runtime.runner, runtime.tid
    original = runtime.db.update_thread

    def fail(*args, **kwargs):
        raise ValueError('模拟偏好保存失败')

    monkeypatch.setattr(runtime.db, 'update_thread', fail)
    with pytest.raises(ValueError, match='偏好保存失败'):
        await runner.start_turn(tid, '失败', 'codex')
    assert not runtime.db.list_live_leased_thread_ids() and not runner.is_running(tid)
    monkeypatch.setattr(runtime.db, 'update_thread', original)
    execute = AsyncMock()
    monkeypatch.setattr(runner, '_run_turn_task', execute)
    await runner.start_turn(tid, '重试', 'codex')
    assert execute.await_count == 1


@pytest.mark.anyio
async def test_queue_keeps_native_command_and_fixed_main_account(runtime, monkeypatch):
    runner, tid = runtime.runner, runtime.tid
    holder = asyncio.Event()
    calls = []

    async def execute(**kwargs):
        calls.append(kwargs)
        if len(calls) == 1:
            await holder.wait()

    monkeypatch.setattr(runner, '_run_turn_task', execute)
    await runner.start_turn(tid, '普通轮次', 'codex')
    current = runner._active_tasks[tid]
    queued = await runner.enqueue_turn(tid, '/status', 'codex', native_slash=True,
                                       account_mode='fixed', account=ea.DEFAULT, default_subagent='pi',
                                       default_subagent_model='tailai_gateway/step-5',
                                       default_subagent_account_locked=True, subagent_step_timeout=300)
    assert queued['queued']
    holder.set()
    await current
    await runner.promote_queued_turn(tid, queued['queued_item']['id'])
    last = calls[-1]
    assert last['native_slash'] and last['explicit_account'] and not last['allow_auto_switch']
    assert last['initial_account'] == ea.DEFAULT and last['default_subagent'] == 'pi'
    assert last['default_subagent_model'] == 'tailai_gateway/step-5'
    assert last['default_subagent_account_locked'] and last['subagent_step_timeout'] == 300


@pytest.mark.anyio
async def test_enqueue_while_starting_keeps_selected_policy_until_dispatch(runtime, monkeypatch):
    runner, tid = runtime.runner, runtime.tid
    entered, resume = hold_lease_write(runtime, monkeypatch)
    finish = asyncio.Event()
    attempts = []

    async def execute(**kwargs):
        attempts.append(kwargs)
        if len(attempts) == 1:
            await finish.wait()

    monkeypatch.setattr(runner, '_run_turn_task', execute)
    runtime.db.update_thread(tid, preferred_account_mode='fixed', preferred_account=ea.DEFAULT)
    first = asyncio.create_task(runner.start_turn(tid, '第一条', 'codex'))
    assert await asyncio.to_thread(entered.wait, 3)
    queued = asyncio.create_task(runner.enqueue_turn(tid, '准备期间排队', 'codex'))
    await asyncio.sleep(0)
    assert not queued.done()
    resume.set()
    await first
    receipt = await asyncio.wait_for(queued, 4)
    assert receipt['queued']
    assert receipt['queued_item']['account'] == ea.DEFAULT
    runtime.db.update_thread(tid, preferred_account_mode='auto', preferred_account='')
    running = runner._active_tasks[tid]
    finish.set()
    await running
    assert tid in runtime.db.list_live_leased_thread_ids()
    await runner._start_next_queued(tid)
    assert attempts[1]['explicit_account'] and attempts[1]['initial_account'] == ea.DEFAULT
    assert runtime.db.get_thread(tid)['preferred_account_mode'] == 'auto'


@pytest.mark.anyio
async def test_failed_queue_dispatch_preserves_lease_until_queue_resolved(runtime, monkeypatch):
    runner, tid = runtime.runner, runtime.tid
    hold = asyncio.Event()
    monkeypatch.setattr(runner, '_run_turn_task', lambda **_kwargs: hold.wait())
    await runner.start_turn(tid, '先运行', 'codex')
    current = runner._active_tasks[tid]
    queued = await runner.enqueue_turn(tid, '稍后运行', 'codex')
    hold.set()
    await current
    original = cli.ensure_workspace

    def fail(*args, **kwargs):
        raise RuntimeError('准备失败')

    monkeypatch.setattr(cli, 'ensure_workspace', fail)
    deleted = []
    original_delete = runtime.db.delete_run_lease

    def delete(key):
        deleted.append(key)
        original_delete(key)

    monkeypatch.setattr(runtime.db, 'delete_run_lease', delete)
    with pytest.raises(RuntimeError, match='准备失败'):
        await runner.promote_queued_turn(tid, queued['queued_item']['id'])
    assert runner.is_queue_paused(tid) and tid in runtime.db.list_live_leased_thread_ids()
    assert not deleted
    monkeypatch.setattr(cli, 'ensure_workspace', original)
    await runner.promote_queued_turn(tid, queued['queued_item']['id'])
    assert not runner.list_queued_turns(tid)
