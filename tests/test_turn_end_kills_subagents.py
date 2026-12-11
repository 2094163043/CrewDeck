"""主回合终态、手动停止与消息删改的级联终止回归测试。"""
import asyncio
from functools import wraps
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from modules import cli_runners, turn_control
from modules.cli_runners import ThreadRunManager
from modules.context_bridge import TurnContextPlan
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.turn_control import TurnControl


DONE_REAP_TEXT = '所属对话轮次已结束，未正常收口的子任务已标记为中断'
ERROR_REAP_TEXT = '父轮次异常结束或已取消，后台子任务已中断'
STOP_REAP_TEXT = '用户已手动停止对话，后台子任务已终止'
REPLAY_REAP_TEXT = '原回复已重新生成或编辑截断，后台子任务已终止'
DELETE_REAP_TEXT = '所属会话已删除，后台子任务已终止'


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
    db = HubDatabase(tmp_path / 'turn_end_kills.db')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    ws = tmp_path / 'work'
    ws.mkdir()
    tid = db.create_thread(workspace_dir=str(ws), preferred_engine='codex')['id']
    monkeypatch.setattr(cli_runners.gb, 'local_gateway', lambda *args, **kwargs: False)
    monkeypatch.setattr(cli_runners, 'schedule_auto_title', lambda *args, **kwargs: None)
    monkeypatch.setattr(db, 'reap_dead_subagent_runs', lambda *args, **kwargs: 0, raising=False)

    async def before_turn(_):
        return {'ok': True, 'ip': '127.0.0.1'}

    monkeypatch.setattr(router, 'before_turn', before_turn)
    yield db, runner, ws, tid
    db.close()


@pytest.fixture
def http_hub(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'http_turn_end_kills.db')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    ws = tmp_path / 'work'
    ws.mkdir()
    tid = db.create_thread(workspace_dir=str(ws), preferred_engine='droid')['id']
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    app = build_api_app(db, router, runner)
    with TestClient(
        app,
        client=('127.0.0.1', 50000),
        headers={'X-Real-IP': "100." + "125.125.108", 'X-TailAI-Admin-Node': '1'},
    ) as client:
        yield SimpleNamespace(db=db, runner=runner, tid=tid, client=client)
    db.close()


async def _run_turn(runner, db, tid, ws, monkeypatch, execute, *, prepare=None, subscribe=False):
    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    mid = db.add_message(tid, 'assistant', '', engine='codex', status='streaming')['id']
    runner._controls[tid] = TurnControl(mid, 'codex', lambda _: None)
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


@async_test
@pytest.mark.parametrize(('status', 'returncode', 'reason'), [
    ('done', 0, DONE_REAP_TEXT),
    ('error', 1, ERROR_REAP_TEXT),
])
@pytest.mark.parametrize('preferred_lookup', [True, False], ids=['new-db-api', 'fallback'])
async def test_turn_terminal_state_lists_before_interrupt_and_terminates(
        hub, monkeypatch, status, returncode, reason, preferred_lookup):
    db, runner, ws, tid = hub
    created = {}
    calls = []
    terminated = []
    original_list = db.list_subagent_runs_for_message
    original_interrupt = db.interrupt_message_subagent_runs
    original_broadcast = runner._broadcast

    def prepare(mid):
        created['running'] = db.create_subagent_run(
            'running', thread_id=tid, message_id=mid, task='未收口任务')
        created['done'] = db.create_subagent_run(
            'done', thread_id=tid, message_id=mid, task='已完成任务')
        db.update_subagent_run(created['done']['id'], status='done', finished_at=123.0)

    def running_rows(thread_id, message_id):
        return [run for run in original_list(thread_id, message_id) if run.get('status') == 'running']

    def list_running(thread_id, message_id):
        calls.append('list')
        return running_rows(thread_id, message_id)

    def list_all(thread_id, message_id):
        if 'list' not in calls:
            calls.append('list')
        return original_list(thread_id, message_id)

    def interrupt(thread_id, message_id, *, error_text=''):
        calls.append('interrupt')
        return original_interrupt(thread_id, message_id, error_text=error_text)

    def broadcast(thread_id, payload):
        original_broadcast(thread_id, payload)
        if (payload.get('type') == 'turn_update' and 'subagent_runs' in payload
                and any(run.get('status') == 'interrupted' for run in payload['subagent_runs'])):
            calls.append('broadcast')

    async def terminate(runs, *, reason='', grace_seconds=2.0):
        calls.append('terminate')
        terminated.append(([run['id'] for run in runs], reason, grace_seconds))
        return len(runs)

    if preferred_lookup:
        monkeypatch.setattr(db, 'list_running_subagent_runs_for_message', list_running, raising=False)
    else:
        monkeypatch.setattr(db, 'list_running_subagent_runs_for_message', None, raising=False)
        monkeypatch.setattr(db, 'list_subagent_runs_for_message', list_all)
    monkeypatch.setattr(db, 'interrupt_message_subagent_runs', interrupt)
    monkeypatch.setattr(runner, '_broadcast', broadcast)
    monkeypatch.setattr(turn_control, 'terminate_subagent_runs_async', terminate, raising=False)

    async def execute(**kwargs):
        if status == 'done':
            kwargs['acc'].content = '主回合完成'
        return kwargs['acc'], returncode, '' if status == 'done' else '执行失败'

    mid, queue = await _run_turn(
        runner, db, tid, ws, monkeypatch, execute, prepare=prepare, subscribe=True)

    assert calls == ['list', 'interrupt', 'broadcast', 'terminate']
    assert terminated == [([created['running']['id']], reason, 2.0)]
    running = db.get_subagent_run(created['running']['id'])
    done = db.get_subagent_run(created['done']['id'])
    assert running['status'] == 'interrupted' and running['error_text'] == reason
    assert done['status'] == 'done' and done['finished_at'] == 123.0
    message = next(item for item in db.list_messages(tid) if item['id'] == mid)
    assert message['status'] == status
    events = _drain(queue)
    update_index = next(index for index, event in enumerate(events)
                        if event.get('type') == 'turn_update' and 'subagent_runs' in event)
    done_index = next(index for index, event in enumerate(events) if event.get('type') == 'turn_done')
    assert update_index < done_index


@async_test
@pytest.mark.parametrize('preferred_lookup', [True, False], ids=['new-db-api', 'fallback'])
async def test_stop_turn_kills_orphan_subagents_and_broadcasts(hub, monkeypatch, preferred_lookup):
    db, runner, ws, tid = hub
    assert tid not in runner._active_procs
    assert tid not in runner._active_tasks
    mid = db.add_message(tid, 'assistant', '', engine='codex', status='streaming')['id']
    run = db.create_subagent_run('running', thread_id=tid, message_id=mid, task='孤儿子代理')
    calls = []
    terminated = []
    original_interrupt = db.interrupt_message_subagent_runs
    original_list_messages = db.list_messages

    def list_running(thread_id):
        calls.append('list')
        return [db.get_subagent_run(run['id'])]

    def list_messages(thread_id, *args, **kwargs):
        calls.append('list')
        return original_list_messages(thread_id, *args, **kwargs)

    def interrupt(thread_id, message_id, *, error_text=''):
        calls.append('interrupt')
        return original_interrupt(thread_id, message_id, error_text=error_text)

    async def terminate(runs, *, reason='', grace_seconds=2.0):
        calls.append('terminate')
        terminated.append(([item['id'] for item in runs], reason, grace_seconds))
        return len(runs)

    if preferred_lookup:
        monkeypatch.setattr(db, 'list_running_subagent_runs_for_thread', list_running, raising=False)
    else:
        monkeypatch.setattr(db, 'list_running_subagent_runs_for_thread', None, raising=False)
        monkeypatch.setattr(db, 'list_subagent_runs_for_thread', None, raising=False)
        monkeypatch.setattr(db, 'list_messages', list_messages)
    monkeypatch.setattr(db, 'interrupt_message_subagent_runs', interrupt)
    monkeypatch.setattr(turn_control, 'terminate_subagent_runs_async', terminate, raising=False)
    queue = runner.subscribe(tid)
    try:
        assert await runner.stop_turn(tid) is True
    finally:
        runner.unsubscribe(tid, queue)

    assert calls == ['list', 'terminate', 'interrupt']
    assert terminated == [([run['id']], STOP_REAP_TEXT, 2.0)]
    running = db.get_subagent_run(run['id'])
    assert running['status'] == 'interrupted' and running['error_text'] == STOP_REAP_TEXT
    updates = [event for event in _drain(queue)
               if event.get('type') == 'turn_update' and 'subagent_runs' in event]
    assert updates and updates[-1]['message_id'] == mid
    assert updates[-1]['subagent_runs'][0]['status'] == 'interrupted'


@async_test
async def test_stop_turn_cleanup_failure_preserves_stop_result(hub, monkeypatch):
    db, runner, ws, tid = hub
    mid = db.add_message(tid, 'assistant', '', engine='codex', status='streaming')['id']
    run = db.create_subagent_run('running', thread_id=tid, message_id=mid, task='清理失败')
    monkeypatch.setattr(db, 'list_running_subagent_runs_for_thread', lambda _: [run], raising=False)
    monkeypatch.setattr(cli_runners, '_terminate_running_subagents', AsyncMock(side_effect=RuntimeError('终止失败')))
    monkeypatch.setattr(db, 'interrupt_message_subagent_runs', Mock(side_effect=RuntimeError('落库失败')))

    assert await runner.stop_turn(tid) is True


def _make_replay_history(db, tid):
    old_user = db.add_message(tid, 'user', '旧问题', engine='droid')
    old_assistant = db.add_message(tid, 'assistant', '旧回复', engine='droid')
    old_run = db.create_subagent_run(
        'old-running', thread_id=tid, message_id=old_assistant['id'], task='不受影响任务')
    user = db.add_message(tid, 'user', '新问题', engine='droid')
    assistant = db.add_message(tid, 'assistant', '新回复', engine='droid')
    affected = db.create_subagent_run(
        'affected-running', thread_id=tid, message_id=assistant['id'], task='受影响任务')
    done = db.create_subagent_run(
        'done', thread_id=tid, message_id=assistant['id'], task='已完成任务')
    done = db.update_subagent_run(done['id'], status='done', finished_at=123.0)
    return old_user, old_assistant, old_run, user, assistant, affected, done


@pytest.mark.parametrize('action', ['regenerate', 'edit'])
@pytest.mark.parametrize('preferred_lookup', [True, False], ids=['new-db-api', 'fallback'])
def test_replay_terminates_affected_runs_before_truncate(http_hub, monkeypatch, action, preferred_lookup):
    db, runner, tid, client = http_hub.db, http_hub.runner, http_hub.tid, http_hub.client
    _, _, old_run, user, assistant, affected, done = _make_replay_history(db, tid)
    assert not runner.is_running(tid)
    target_id = user['id'] if action == 'edit' else assistant['id']
    cutoff_id = user['id'] if action == 'edit' else user['id'] + 1
    calls = []
    terminated = []
    original_truncate = db.truncate_messages
    original_list_messages = db.list_messages

    def list_running(thread_id, cutoff):
        calls.append(('list', thread_id, cutoff))
        return [run for run in (old_run, affected, done)
                if run['message_id'] >= cutoff and run.get('status') == 'running']

    def list_messages(thread_id, *args, **kwargs):
        if not any(call[0] == 'list' for call in calls):
            calls.append(('list', thread_id, cutoff_id))
        return original_list_messages(thread_id, *args, **kwargs)

    def truncate(thread_id, cutoff):
        calls.append(('truncate', thread_id, cutoff))
        return original_truncate(thread_id, cutoff)

    async def terminate(runs, *, reason='', grace_seconds=2.0):
        calls.append(('terminate', [run['id'] for run in runs]))
        terminated.append(([run['id'] for run in runs], reason, grace_seconds))
        return len(runs)

    async def start_turn(thread_id, text, engine, **kwargs):
        calls.append(('start', thread_id))
        return {'ok': True, 'thread': db.get_thread(thread_id), 'user_message': user,
                'assistant_message': assistant}

    if preferred_lookup:
        monkeypatch.setattr(db, 'list_running_subagent_runs_from_message', list_running, raising=False)
    else:
        monkeypatch.setattr(db, 'list_running_subagent_runs_from_message', None, raising=False)
        monkeypatch.setattr(db, 'list_subagent_runs_for_thread', None, raising=False)
        monkeypatch.setattr(db, 'list_messages', list_messages)
    monkeypatch.setattr(db, 'truncate_messages', truncate)
    monkeypatch.setattr(turn_control, 'terminate_subagent_runs_async', terminate, raising=False)
    monkeypatch.setattr(runner, 'start_turn', start_turn)

    response = client.post(
        f'/api/threads/{tid}/messages/{target_id}/{action}',
        json={'content': '编辑后的问题'} if action == 'edit' else {},
    )

    assert response.status_code == 200, response.text
    assert [call[0] for call in calls] == ['list', 'terminate', 'truncate', 'start']
    assert calls[0] == ('list', tid, cutoff_id)
    assert calls[2] == ('truncate', tid, cutoff_id)
    assert terminated == [([affected['id']], REPLAY_REAP_TEXT, 2.0)]
    assert db.get_subagent_run(old_run['id'])['status'] == 'running'
    assert db.get_subagent_run(affected['id']) is None
    assert db.get_subagent_run(done['id']) is None


@pytest.mark.parametrize('running', [False, True], ids=['orphan', 'main-running'])
@pytest.mark.parametrize('preferred_lookup', [True, False], ids=['new-db-api', 'fallback'])
def test_delete_thread_terminates_runs_before_delete(http_hub, monkeypatch, running, preferred_lookup):
    db, runner, tid, client = http_hub.db, http_hub.runner, http_hub.tid, http_hub.client
    mid = db.add_message(tid, 'assistant', '', engine='droid', status='streaming')['id']
    run = db.create_subagent_run('running', thread_id=tid, message_id=mid, task='待终止任务')
    calls = []
    terminated = []
    original_delete = db.delete_thread
    original_list_messages = db.list_messages

    def list_running(thread_id):
        calls.append(('list', thread_id))
        return [db.get_subagent_run(run['id'])]

    def list_messages(thread_id, *args, **kwargs):
        calls.append(('list', thread_id))
        return original_list_messages(thread_id, *args, **kwargs)

    async def stop_and_wait(thread_id, *, timeout=None):
        calls.append(('stop_and_wait', thread_id, timeout))

    async def terminate(runs, *, reason='', grace_seconds=2.0):
        calls.append(('terminate', [item['id'] for item in runs]))
        terminated.append(([item['id'] for item in runs], reason, grace_seconds))
        return len(runs)

    def delete(thread_id):
        calls.append(('delete', thread_id))
        return original_delete(thread_id)

    if running:
        monkeypatch.setattr(runner, 'is_running', lambda _: True)
        monkeypatch.setattr(runner, 'stop_and_wait', stop_and_wait)
    if preferred_lookup:
        monkeypatch.setattr(db, 'list_running_subagent_runs_for_thread', list_running, raising=False)
    else:
        monkeypatch.setattr(db, 'list_running_subagent_runs_for_thread', None, raising=False)
        monkeypatch.setattr(db, 'list_subagent_runs_for_thread', None, raising=False)
        monkeypatch.setattr(db, 'list_messages', list_messages)
    monkeypatch.setattr(turn_control, 'terminate_subagent_runs_async', terminate, raising=False)
    monkeypatch.setattr(db, 'delete_thread', delete)

    response = client.delete(f'/api/threads/{tid}')

    assert response.status_code == 200, response.text
    assert response.json() == {'ok': True}
    expected = ['list', 'terminate', 'delete']
    if running:
        expected.insert(0, 'stop_and_wait')
        assert calls[0] == ('stop_and_wait', tid, 3.0)
    assert [call[0] for call in calls] == expected
    assert terminated == [([run['id']], DELETE_REAP_TEXT, 2.0)]
    assert db.get_thread(tid) is None


def test_delete_thread_falls_back_to_stop_turn(http_hub, monkeypatch):
    db, runner, tid, client = http_hub.db, http_hub.runner, http_hub.tid, http_hub.client
    stop_turn = AsyncMock(return_value=True)
    monkeypatch.setattr(runner, 'is_running', lambda _: True)
    monkeypatch.setattr(runner, 'stop_and_wait', None)
    monkeypatch.setattr(runner, 'stop_turn', stop_turn)
    monkeypatch.setattr(db, 'list_running_subagent_runs_for_thread', lambda _: [], raising=False)

    response = client.delete(f'/api/threads/{tid}')

    assert response.status_code == 200, response.text
    stop_turn.assert_awaited_once_with(tid)
    assert db.get_thread(tid) is None
