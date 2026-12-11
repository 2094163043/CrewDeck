"""主回合子代理收口与运行期死进程回收的回归测试。"""
import asyncio
from functools import wraps

import pytest

from modules import cli_runners
from modules.cli_runners import ThreadRunManager
from modules.context_bridge import TurnContextPlan
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.turn_control import TurnControl


DONE_REAP_TEXT = '所属对话轮次已结束，未正常收口的子任务已标记为中断'
ERROR_REAP_TEXT = '父轮次异常结束或已取消，后台子任务已中断'


def async_test(test):
    @wraps(test)
    def run(*args, **kwargs):
        async def scenario():
            async with asyncio.timeout(10):
                await test(*args, **kwargs)
        asyncio.run(scenario())
    return run


@pytest.fixture
def hub(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'subagent_reap.db')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    ws = tmp_path / 'work'
    ws.mkdir()
    tid = db.create_thread(workspace_dir=str(ws), preferred_engine='codex')['id']
    monkeypatch.setattr(cli_runners.gb, 'local_gateway', lambda *args, **kwargs: False)
    monkeypatch.setattr(cli_runners, 'schedule_auto_title', lambda *args, **kwargs: None)

    async def before_turn(_):
        return {'ok': True, 'ip': '127.0.0.1'}

    monkeypatch.setattr(router, 'before_turn', before_turn)
    # 隔离并发开发中的真实回收实现，心跳测试再按场景注入替身。
    monkeypatch.setattr(db, 'reap_dead_subagent_runs', lambda *args, **kwargs: 0, raising=False)
    yield db, runner, ws, tid
    db.close()


async def _run_turn(runner, db, tid, ws, monkeypatch, execute, *, prepare=None,
                    cancelled=False, subscribe=False):
    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    mid = db.add_message(tid, 'assistant', '', engine='codex', status='streaming')['id']
    runner._controls[tid] = TurnControl(mid, 'codex', lambda _: None)
    if cancelled:
        runner._cancelled_threads.add(tid)
    if prepare is not None:
        prepare(mid)
    queue = runner.subscribe(tid) if subscribe else None
    plan = TurnContextPlan(resume_session_id='', final_prompt='继续', handoff_from='', synced_msg_count=0)
    await runner._run_turn_task(
        thread_id=tid, assistant_msg_id=mid, user_text='继续', prior_messages=[], plan=plan,
        engine='codex', model='gpt-test', effort='', effective_exit='auto', permission_mode='auto',
        workspace_dir=str(ws), suppress_push=True)
    return mid, queue


def _drain(queue):
    items = []
    while not queue.empty():
        items.append(queue.get_nowait())
    return items


def _subagent_updates(events):
    return [(index, event) for index, event in enumerate(events)
            if event.get('type') == 'turn_update' and 'subagent_runs' in event]


@async_test
async def test_done_turn_reaps_running_subagent_and_broadcasts_before_turn_done(
        hub, monkeypatch):
    db, runner, ws, tid = hub
    created = {}
    interrupt_calls = []
    original_interrupt = db.interrupt_message_subagent_runs

    def interrupt(thread_id, message_id, *, error_text=''):
        changed = original_interrupt(thread_id, message_id, error_text=error_text)
        interrupt_calls.append((thread_id, message_id, error_text, changed))
        return changed

    monkeypatch.setattr(db, 'interrupt_message_subagent_runs', interrupt)

    def prepare(mid):
        created['running'] = db.create_subagent_run(
            'running', thread_id=tid, message_id=mid, task='未收口任务')
        created['done'] = db.create_subagent_run(
            'done', thread_id=tid, message_id=mid, task='已完成任务')
        db.update_subagent_run(created['done']['id'], status='done', finished_at=123.0)

    async def execute(**kwargs):
        kwargs['acc'].content = '主回合完成'
        return kwargs['acc'], 0, ''

    mid, queue = await _run_turn(
        runner, db, tid, ws, monkeypatch, execute, prepare=prepare, subscribe=True)

    running = db.get_subagent_run(created['running']['id'])
    done = db.get_subagent_run(created['done']['id'])
    assert interrupt_calls == [(tid, mid, DONE_REAP_TEXT, 1)]
    assert running['status'] == 'interrupted' and running['finished_at'] > 0
    assert running['error_text'] == DONE_REAP_TEXT
    assert done['status'] == 'done' and done['finished_at'] == 123.0
    assert done['error_text'] == ''

    message = next(item for item in db.list_messages(tid) if item['id'] == mid)
    assert message['status'] == 'done'
    events = _drain(queue)
    done_index = next(index for index, event in enumerate(events)
                      if event.get('type') == 'turn_done')
    updates = [(index, event) for index, event in _subagent_updates(events) if index < done_index]
    assert updates
    update_index, update = updates[-1]
    assert update_index < done_index
    assert update['message_id'] == mid
    assert update['subagent_runs'] == db.list_subagent_runs_for_message(tid, mid)
    assert {item['id']: item['status'] for item in update['subagent_runs']} == {
        created['running']['id']: 'interrupted',
        created['done']['id']: 'done',
    }


@async_test
@pytest.mark.parametrize(('cancelled', 'expected_status'), [
    (False, 'error'),
    (True, 'cancelled'),
])
async def test_error_or_cancelled_turn_reaps_running_subagent(
        hub, monkeypatch, cancelled, expected_status):
    db, runner, ws, tid = hub
    created = {}

    def prepare(mid):
        created['running'] = db.create_subagent_run(
            'running', thread_id=tid, message_id=mid, task='未收口任务')

    async def execute(**kwargs):
        return kwargs['acc'], 1, '执行失败'

    mid, _ = await _run_turn(
        runner, db, tid, ws, monkeypatch, execute, prepare=prepare, cancelled=cancelled)

    running = db.get_subagent_run(created['running']['id'])
    message = next(item for item in db.list_messages(tid) if item['id'] == mid)
    assert message['status'] == expected_status
    assert running['status'] == 'interrupted' and running['finished_at'] > 0
    assert running['error_text'] == ERROR_REAP_TEXT


@async_test
async def test_heartbeat_reaps_dead_subagent_periodically_without_subscribers(
        hub, monkeypatch):
    db, runner, ws, tid = hub
    created = {}
    calls = []
    changed_counts = []
    first_call = asyncio.Event()
    second_call = asyncio.Event()
    original_interrupt = db.interrupt_message_subagent_runs

    def reap_dead(thread_id, message_id):
        calls.append((thread_id, message_id))
        changed = original_interrupt(thread_id, message_id)
        changed_counts.append(changed)
        if len(calls) == 1:
            first_call.set()
        else:
            second_call.set()
        return changed

    monkeypatch.setattr(db, 'reap_dead_subagent_runs', reap_dead, raising=False)

    def prepare(mid):
        created['running'] = db.create_subagent_run(
            'dead', thread_id=tid, message_id=mid, task='进程已死亡')

    async def execute(**kwargs):
        await asyncio.wait_for(second_call.wait(), timeout=3)
        kwargs['acc'].content = '主回合完成'
        return kwargs['acc'], 0, ''

    mid, _ = await _run_turn(runner, db, tid, ws, monkeypatch, execute, prepare=prepare)

    assert first_call.is_set()
    assert calls == [(tid, mid), (tid, mid)]
    assert changed_counts == [1, 0]
    assert db.get_subagent_run(created['running']['id'])['status'] == 'interrupted'


@async_test
async def test_heartbeat_reap_broadcasts_updated_runs_to_subscriber(hub, monkeypatch):
    db, runner, ws, tid = hub
    created = {}
    calls = []
    updated = asyncio.Event()
    original_interrupt = db.interrupt_message_subagent_runs
    original_broadcast = runner._broadcast

    def reap_dead(thread_id, message_id):
        calls.append((thread_id, message_id))
        return original_interrupt(thread_id, message_id)

    def broadcast(thread_id, payload):
        original_broadcast(thread_id, payload)
        if (payload.get('type') == 'turn_update' and 'subagent_runs' in payload
                and any(item['status'] == 'interrupted' for item in payload['subagent_runs'])):
            updated.set()

    monkeypatch.setattr(db, 'reap_dead_subagent_runs', reap_dead, raising=False)
    monkeypatch.setattr(runner, '_broadcast', broadcast)

    def prepare(mid):
        created['running'] = db.create_subagent_run(
            'dead', thread_id=tid, message_id=mid, task='进程已死亡')

    async def execute(**kwargs):
        await asyncio.wait_for(updated.wait(), timeout=3)
        kwargs['acc'].content = '主回合完成'
        return kwargs['acc'], 0, ''

    mid, queue = await _run_turn(
        runner, db, tid, ws, monkeypatch, execute, prepare=prepare, subscribe=True)

    assert calls == [(tid, mid)]
    events = _drain(queue)
    updates = _subagent_updates(events)
    assert updates
    _, update = updates[-1]
    assert update['message_id'] == mid
    assert {item['id']: item['status'] for item in update['subagent_runs']} == {
        created['running']['id']: 'interrupted',
    }
    done_index = next(index for index, event in enumerate(events)
                      if event.get('type') == 'turn_done')
    assert updates[-1][0] < done_index


@async_test
async def test_heartbeat_survives_reap_dead_exception(hub, monkeypatch):
    db, runner, ws, tid = hub
    created = {}
    calls = []
    continued = asyncio.Event()
    original_broadcast = runner._broadcast

    def reap_dead(thread_id, message_id):
        calls.append((thread_id, message_id))
        raise RuntimeError('回收失败')

    def broadcast(thread_id, payload):
        original_broadcast(thread_id, payload)
        if payload.get('type') == 'turn_update' and 'subagent_runs' in payload:
            continued.set()

    monkeypatch.setattr(db, 'reap_dead_subagent_runs', reap_dead, raising=False)
    monkeypatch.setattr(runner, '_broadcast', broadcast)

    def prepare(mid):
        created['running'] = db.create_subagent_run(
            'running', thread_id=tid, message_id=mid, task='仍在运行')

    async def execute(**kwargs):
        await asyncio.wait_for(continued.wait(), timeout=3)
        kwargs['acc'].content = '主回合完成'
        return kwargs['acc'], 0, ''

    mid, queue = await _run_turn(
        runner, db, tid, ws, monkeypatch, execute, prepare=prepare, subscribe=True)

    assert calls == [(tid, mid)]
    updates = _subagent_updates(_drain(queue))
    assert updates
    # 回收抛异常后，心跳仍应拉到列表并广播；主回合结束时再补发最终中断状态。
    assert any(update['subagent_runs'][0]['status'] == 'running' for _, update in updates)
    assert updates[-1][1]['subagent_runs'][0]['status'] == 'interrupted'
    message = next(item for item in db.list_messages(tid) if item['id'] == mid)
    assert message['status'] == 'done'
    assert db.get_subagent_run(created['running']['id'])['status'] == 'interrupted'
