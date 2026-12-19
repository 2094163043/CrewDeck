import asyncio
import os
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules import drain_control
from modules import http_routes
from modules import thread_titles
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.drain_control import DrainControl
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def db(tmp_path):
    store = HubDatabase(tmp_path / 'live-progress.db')
    yield store
    store.close()


def add_main_message(db, thread_id, **fields):
    message = db.add_message(thread_id, 'assistant', fields.pop('content', ''))
    if fields:
        db.update_message(message['id'], **fields)
    return db.list_messages(thread_id)[-1]


def test_live_progress_rolls_up_only_latest_main_message(db):
    thread_id = db.create_thread(title='合并进度')['id']
    old_main = add_main_message(db, thread_id, input_tokens=999, output_tokens=999, cost_usd=9.0)
    old_run = db.create_subagent_run(thread_id=thread_id, message_id=old_main['id'],
                                     harness='fixture', model='fixture')
    db.update_subagent_run(old_run['id'], input_tokens=1000, output_tokens=1000,
                           cost_usd=10.0, status='done', stage_metrics={'usage_source': 'reported'})
    latest = add_main_message(db, thread_id, input_tokens=100, output_tokens=20,
                              cost_usd=.03, thinking='主代理思考中')
    first = db.create_subagent_run(thread_id=thread_id, message_id=latest['id'],
                                   harness='fixture', model='fixture')
    second = db.create_subagent_run(thread_id=thread_id, message_id=latest['id'],
                                    harness='fixture', model='fixture')
    db.update_subagent_run(first['id'], input_tokens=30, output_tokens=5,
                           cost_usd=.01, stage_metrics={'usage_source': 'reported'})
    db.update_subagent_run(second['id'], input_tokens=20, output_tokens=10,
                           cost_usd=.02, status='done', stage_metrics={'usage_source': 'reported'})

    progress = db.get_live_thread_progress_snapshots([thread_id])[thread_id]
    assert progress['message_id'] == latest['id']
    assert progress['phase'] == 'tools'
    assert progress['main_tokens'] == 120
    assert progress['subagent_tokens'] == 65
    assert progress['subagent_count'] == 2
    assert progress['subagent_running'] == 1
    assert progress['tokens'] == 185
    assert progress['main_cost_usd'] == pytest.approx(.03)
    assert progress['subagent_cost_usd'] == pytest.approx(.03)
    assert progress['cost_usd'] == pytest.approx(.06)
    assert progress['started_at_ms'] == int(latest['created_at'] * 1000)
    assert progress['elapsed_ms'] >= 0
    # 展示聚合不得反写主消息计费字段。
    stored = db.list_messages(thread_id)[-1]
    assert (stored['input_tokens'], stored['output_tokens'], stored['cost_usd']) == (100, 20, pytest.approx(.03))
    assert db.get_live_thread_progress_snapshots([]) == {}


@pytest.mark.parametrize('case,expected', [
    ('subagent', 'tools'),
    ('tool', 'tools'),
    ('answer', 'answer'),
    ('thinking', 'thinking'),
    ('connecting', 'connecting'),
])
def test_live_progress_fallback_phase(db, case, expected):
    thread_id = db.create_thread(title=case)['id']
    fields = {}
    if case == 'answer':
        fields['content'] = '已有正文'
    elif case == 'thinking':
        fields['thinking'] = '正在思考'
    elif case == 'tool':
        fields['tool_events'] = [{'id': 'tool-1', 'status': 'running'}]
    message = add_main_message(db, thread_id, **fields)
    if case == 'subagent':
        run = db.create_subagent_run(thread_id=thread_id, message_id=message['id'],
                                     harness='fixture', model='fixture')
        db.update_subagent_run(run['id'], status='running')
    assert db.get_live_thread_progress_snapshots([thread_id])[thread_id]['phase'] == expected


def test_subagent_only_writes_advance_cross_process_list_watermark(db, tmp_path):
    thread_id = db.create_thread(title='水位')['id']
    message = add_main_message(db, thread_id, status='streaming')
    before = db.poll_peer_state()[0]
    peer = HubDatabase(db.db_path)
    try:
        run = peer.create_subagent_run(thread_id=thread_id, message_id=message['id'],
                                       harness='fixture', model='fixture')
        peer.update_subagent_run(run['id'], input_tokens=10, output_tokens=5,
                                 stage_metrics={'usage_source': 'reported'})
        assert db.poll_peer_state()[0] > before
    finally:
        peer.close()


@pytest.mark.anyio
async def test_runner_progress_and_runtime_status_include_subagents(db, monkeypatch):
    router = LocalExitProxyRouter(port=0)
    monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'}))
    runner = ThreadRunManager(db, router)
    finish = asyncio.Event()

    async def execute(self, **args):
        acc = args['acc']
        acc.input_tokens, acc.output_tokens, acc.cost_usd = 40, 5, .01
        run = self.db.create_subagent_run(thread_id=args['thread_id'], message_id=args['assistant_msg_id'],
                                          harness='agy', model='fixture', task='实时子代理')
        self.db.update_subagent_run(run['id'], input_tokens=60, output_tokens=10, cost_usd=.02,
                                    stage_metrics={'usage_source': 'reported'})
        await finish.wait()
        acc.content = '完成'
        return acc, 0, ''

    monkeypatch.setattr(ThreadRunManager, '_execute_cli_once', execute)
    thread_id = db.create_thread(title='运行器合并进度')['id']
    await runner.start_turn(thread_id, '测试', engine='agy')
    queue = runner.subscribe_global()
    try:
        async with asyncio.timeout(6):
            while True:
                progress = runner.get_live_progress_map().get(thread_id)
                if progress and progress.get('subagent_count') == 1:
                    break
                await asyncio.sleep(.05)
        assert progress['phase'] == 'tools'
        assert progress['main_tokens'] == 45
        assert progress['subagent_tokens'] == 70
        assert progress['tokens'] == 115
        assert progress['cost_usd'] == pytest.approx(progress['main_cost_usd'] + progress['subagent_cost_usd'])
        assert progress['subagent_cost_usd'] == pytest.approx(.02)
        assert DrainControl(runner, SimpleNamespace(active_session_ids=set)).status()['thread_progress'][thread_id]['tokens'] == 115
        async with asyncio.timeout(2):
            while True:
                event = await queue.get()
                if event.get('type') == 'thread_progress' and event.get('thread_id') == thread_id:
                    assert event['subagent_tokens'] == 70
                    break
    finally:
        finish.set()
        await asyncio.wait_for(runner._active_tasks[thread_id], timeout=8)
        runner.unsubscribe_global(queue)
    assert thread_id not in runner.get_live_progress_map()


@pytest.mark.anyio
async def test_cross_slot_progress_falls_back_to_sqlite_and_throttles(db, monkeypatch):
    thread_id = db.create_thread(title='旧槽会话')['id']
    message = add_main_message(db, thread_id, input_tokens=10, output_tokens=5, cost_usd=.01,
                               content='旧槽正文')
    run = db.create_subagent_run(thread_id=thread_id, message_id=message['id'],
                                 harness='fixture', model='fixture')
    db.update_subagent_run(run['id'], input_tokens=20, output_tokens=5, cost_usd=.02,
                           stage_metrics={'usage_source': 'reported'})
    db.upsert_run_lease(thread_id, instance_id='blue-fixture', pid=os.getpid(),
                        slot='blue', http_port=19001, updated_at=time.time())

    events = []

    class Runner:
        def broadcast_global(self, event):
            events.append(event)

        def active_thread_ids(self):
            return set()

        def queued_thread_ids(self):
            return set()

        def is_queue_paused(self, thread_id):
            return False

        def get_live_progress_map(self):
            return {'local': {'tokens': 1}}

    control = DrainControl(Runner(), SimpleNamespace(active_session_ids=set))
    fetch = AsyncMock(return_value=None)
    monkeypatch.setattr(control, '_fetch_peer_progress', fetch)
    await control._refresh_cross_slot_progress(db)
    progress = control.get_cross_slot_progress_map()[thread_id]
    assert progress['phase'] == 'tools'
    assert progress['tokens'] == 40
    assert progress['main_tokens'] == 15 and progress['subagent_tokens'] == 25
    assert progress['subagent_count'] == 1
    assert events[-1]['type'] == 'thread_progress' and events[-1]['tokens'] == 40
    assert control.status()['thread_progress'] == {'local': {'tokens': 1}}
    # 相同 phase/token/count 在 2 秒节流窗口内不重复推送。
    await control._refresh_cross_slot_progress(db)
    assert len(events) == 1
    # 对端新版本可用时优先采用其主代理拆分，不再被 SQLite 旧值覆盖。
    fetch.return_value = {thread_id: {'phase': 'answer', 'tokens': 999, 'main_tokens': 900,
                                      'subagent_tokens': 99, 'subagent_count': 3,
                                      'main_cost_usd': .9, 'subagent_cost_usd': .099, 'cost_usd': .999}}
    await control._refresh_cross_slot_progress(db)
    assert control.get_cross_slot_progress_map()[thread_id]['tokens'] == 999
    assert len(events) == 2


def test_runtime_status_includes_pending_question_scalars_and_payload(db, monkeypatch):
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    thread_id = db.create_thread(title='待回答运行态')['id']
    pending = {'id': 'live-question', 'mode': 'live', 'message_id': 91,
               'questions': [{'id': 'scope', 'question': '选择范围'}]}
    runner._live_progress[thread_id] = {'running': True, 'phase': 'answer', 'tokens': 3}
    runner._controls[thread_id] = SimpleNamespace(id='turn-1', pending_question=pending)
    status = drain_control.DrainControl(runner, SimpleNamespace(active_session_ids=set)).status()
    progress = status['thread_progress'][thread_id]
    assert progress['awaiting_input'] is True
    assert progress['pending_question_count'] == 1
    assert progress['pending_question_mode'] == 'live'
    assert status['pending_questions'] == {thread_id: pending}

    # 主线程无提问时仍冒泡未决子代理提问，与 enrich_thread_state 使用同一口径。
    runner._controls.pop(thread_id)
    record = {'id': 'saq_child', 'thread_id': thread_id}
    monkeypatch.setattr('modules.cli_runners._list_pending_subagent_questions_cached', lambda _: [record])
    monkeypatch.setattr('modules.cli_runners.subagent_questions.format_question_for_thread_ui',
                        lambda item: dict(pending, id=item['id'], mode='live'))
    status = drain_control.DrainControl(runner, SimpleNamespace(active_session_ids=set)).status()
    assert status['thread_progress'][thread_id]['awaiting_input'] is True
    assert status['pending_questions'][thread_id]['id'] == 'saq_child'


@pytest.mark.anyio
async def test_cross_slot_pending_question_fetch_refresh_broadcast_and_legacy(db, monkeypatch):
    thread_id = db.create_thread(title='跨槽待回答')['id']
    db.upsert_run_lease(thread_id, instance_id='blue-fixture', pid=os.getpid(),
                        slot='blue', http_port=19001, updated_at=time.time())
    pending = {'id': 'question-1', 'mode': 'live', 'message_id': 91,
               'questions': [{'id': 'scope', 'question': '选择范围'}]}
    payload = {'thread_progress': {thread_id: {'phase': 'answer', 'tokens': 10,
                                               'awaiting_input': True,
                                               'pending_question_count': 1,
                                               'pending_question_mode': 'live'}},
               'pending_questions': {thread_id: pending}}

    class Response:
        def raise_for_status(self):
            pass

        def json(self):
            return payload

    class Client:
        async def get(self, *args, **kwargs):
            return Response()

    monkeypatch.setattr(drain_control, 'ensure_control_token', lambda: 'token')
    fetched = await drain_control.DrainControl._fetch_peer_progress(
        Client(), {'http_port': 19001})
    assert fetched[thread_id]['awaiting_input'] is True
    assert fetched.pending_questions == {thread_id: pending}

    events = []

    class Runner:
        def broadcast_global(self, event):
            events.append(event)

        def active_thread_ids(self):
            return set()

        def queued_thread_ids(self):
            return set()

        def is_queue_paused(self, thread_id):
            return False

        def get_live_progress_map(self):
            return {}

    control = drain_control.DrainControl(Runner(), SimpleNamespace(active_session_ids=set))
    fetch = AsyncMock(return_value=fetched)
    monkeypatch.setattr(control, '_fetch_peer_progress', fetch)
    await control._refresh_cross_slot_progress(db)
    state = control.get_cross_slot_pending_state(thread_id)
    assert state['awaiting_input'] is True and state['pending_question'] == pending
    light = [event for event in events if event['type'] == 'thread_state']
    assert light and light[-1]['thread']['awaiting_input'] is True
    assert 'pending_question' not in light[-1]['thread']
    assert all('pending_question' not in event for event in events)

    # 数据库水位不变，仅提问编号变化也必须立即推送侧栏标量。
    events.clear()
    payload['pending_questions'][thread_id] = dict(pending, id='question-2')
    fetched = await drain_control.DrainControl._fetch_peer_progress(
        Client(), {'http_port': 19001})
    fetch.return_value = fetched
    await control._refresh_cross_slot_progress(db)
    assert control.get_cross_slot_pending_question(thread_id)['id'] == 'question-2'
    assert any(event['type'] == 'thread_state' for event in events)
    assert all('pending_question' not in event for event in events)

    # 旧版排空槽没有顶层载荷且进度条不含 awaiting_input，必须保留“未上报”语义。
    payload = {'thread_progress': {thread_id: {'phase': 'answer', 'tokens': 10}}}
    fetched = await drain_control.DrainControl._fetch_peer_progress(
        Client(), {'http_port': 19001})
    assert fetched.pending_reported is False
    fetch.return_value = fetched
    await control._refresh_cross_slot_progress(db)
    assert control.get_cross_slot_pending_state(thread_id) is None
    assert control.get_cross_slot_pending_questions_map() == {}


def test_cross_slot_pending_sidebar_detail_ws_and_legacy_compatibility(db, monkeypatch):
    class FakeQuotaInspector:
        def __init__(self, *args, **kwargs):
            pass

        async def get_all_quotas(self, **kwargs):
            return []

        async def fetch_custom_provider_remote_quotas(self, **kwargs):
            return {}

    monkeypatch.setattr(http_routes, 'QuotaInspector', FakeQuotaInspector)
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    thread_id = db.create_thread(title='跨槽提问详情')['id']
    assistant = db.add_message(thread_id, 'assistant', '请选择范围', status='streaming')
    tool = {'id': 'tool-question', 'title': 'Tool: ask_question', 'status': 'done',
            'detail': '{}', 'output': '交互式提问不可用，等待用户回答'}
    db.update_message(assistant['id'], tool_events=[tool],
                      stage_metrics={'trace_stream': [{'kind': 'question', 'question_id': 'question-1'}]})
    db.set_thread_run_state(thread_id, last_status='running')
    db.upsert_run_lease(thread_id, instance_id='blue-fixture', pid=os.getpid(),
                        slot='blue', http_port=19001, updated_at=time.time())
    pending = {'id': 'question-1', 'mode': 'live', 'message_id': assistant['id'],
               'questions': [{'id': 'scope', 'question': '选择范围'}]}
    app = http_routes.build_api_app(db, router, runner)
    control = app.state.drain
    control._cross_slot_progress[thread_id] = dict(
        running=True, phase='answer', tokens=10, awaiting_input=True,
        pending_question_count=1, pending_question_mode='live')
    control._cross_slot_pending_questions[thread_id] = pending
    control._cross_slot_pending_reported[thread_id] = True

    with TestClient(app, client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}) as client:
        response = client.get('/api/threads')
        assert response.status_code == 200, response.text
        sidebar = next(item for item in response.json()['threads'] if item['id'] == thread_id)
        assert sidebar['awaiting_input'] is True
        assert sidebar['pending_question_count'] == 1
        assert sidebar['pending_question_mode'] == 'live'
        assert 'pending_question' not in sidebar
        _, _, version_before = app.state.threads_snapshot()

        detail_response = client.get(f'/api/threads/{thread_id}?slim=1')
        detail = detail_response.json()
        live_stamp_before = detail_response.headers['X-TailAI-Live-Stamp']
        assert detail['thread']['awaiting_input'] is True
        assert detail['thread']['pending_question'] == pending
        assert detail['messages'][0]['tool_events'][0]['id'] == 'tool-question'
        assert detail['messages'][0]['stage_metrics']['trace_stream'][0]['question_id'] == 'question-1'
        with client.websocket_connect('/ws/events') as socket:
            event = socket.receive_json()
            ws_thread = next(item for item in event['threads'] if item['id'] == thread_id)
            assert ws_thread['awaiting_input'] is True and event['version'] == version_before
        with client.websocket_connect(f'/ws/threads/{thread_id}?page=1&slim=1') as socket:
            first = socket.receive_json()
            assert first['thread']['pending_question'] == pending

        # 相同标量但提问编号变化仍需推进侧栏与详情版本。
        control._cross_slot_pending_questions[thread_id] = dict(pending, id='question-2')
        snapshots, _, version_after = app.state.threads_snapshot()
        assert version_after != version_before
        changed_response = client.get(f'/api/threads/{thread_id}?slim=1')
        changed = changed_response.json()
        assert changed['thread']['pending_question']['id'] == 'question-2'
        assert changed_response.headers['X-TailAI-Live-Stamp'] != live_stamp_before
        renamed = client.patch(f'/api/threads/{thread_id}', json={'title': '跨槽改名'}).json()['thread']
        assert renamed['awaiting_input'] is True

        # 标题模块内部会直接 enrich 并广播，必须通过跨槽感知代理避免本槽空态覆盖旧槽。
        monkeypatch.setattr(thread_titles, 'generate_thread_title', AsyncMock(return_value={
            'title': '跨槽自动标题', 'provider': 'fixture', 'provider_name': '测试',
            'model': 'fixture', 'fallback_used': False,
        }))
        monkeypatch.setattr(runner, 'sync_title_to_native_async', lambda *_: None)
        title_broadcasts = runner.subscribe_global()
        titled = client.post(f'/api/threads/{thread_id}/regenerate-title', json={'force': True})
        assert titled.status_code == 200, titled.text
        assert titled.json()['thread']['awaiting_input'] is True
        title_event = title_broadcasts.get_nowait()
        assert title_event['type'] == 'thread_state' and title_event.get('title_updated')
        assert title_event['thread']['awaiting_input'] is True
        assert title_event['thread']['pending_question_count'] == 1
        assert 'pending_question' not in title_event['thread']

        # 旧版未上报字段时，侧栏、详情与辅助路由都不能泄露本槽伪造的 False。
        control._cross_slot_pending_questions.clear()
        control._cross_slot_pending_reported[thread_id] = False
        control._cross_slot_progress[thread_id].pop('awaiting_input', None)
        control._cross_slot_progress[thread_id].pop('pending_question_count', None)
        control._cross_slot_progress[thread_id].pop('pending_question_mode', None)
        legacy_sidebar = next(item for item in client.get('/api/threads').json()['threads']
                              if item['id'] == thread_id)
        assert 'awaiting_input' not in legacy_sidebar
        assert 'pending_question' not in legacy_sidebar
        legacy_detail = client.get(f'/api/threads/{thread_id}?slim=1').json()['thread']
        assert 'awaiting_input' not in legacy_detail and 'pending_question' not in legacy_detail
        legacy_renamed = client.patch(f'/api/threads/{thread_id}', json={'title': '旧槽兼容'}).json()['thread']
        assert 'awaiting_input' not in legacy_renamed and 'pending_question' not in legacy_renamed
        legacy_titled = client.post(f'/api/threads/{thread_id}/regenerate-title', json={'force': True})
        assert legacy_titled.status_code == 200, legacy_titled.text
        assert 'awaiting_input' not in legacy_titled.json()['thread']
        legacy_title_event = title_broadcasts.get_nowait()
        assert legacy_title_event['type'] == 'thread_state' and legacy_title_event.get('title_updated')
        assert 'awaiting_input' not in legacy_title_event['thread']
        assert 'pending_question' not in legacy_title_event['thread']
        runner.unsubscribe_global(title_broadcasts)


def test_threads_snapshot_live_progress_and_usage_has_no_double_count(db, monkeypatch):
    class FakeQuotaInspector:
        def __init__(self, *args, **kwargs):
            pass

        async def get_all_quotas(self, **kwargs):
            return []

        async def fetch_custom_provider_remote_quotas(self, **kwargs):
            return {}

    monkeypatch.setattr(http_routes, 'QuotaInspector', FakeQuotaInspector)
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))

    foreign_id = db.create_thread(title='跨槽运行')['id']
    message = add_main_message(db, foreign_id, input_tokens=100, output_tokens=20, cost_usd=.03)
    run = db.create_subagent_run(thread_id=foreign_id, message_id=message['id'],
                                 harness='fixture', model='fixture')
    db.update_subagent_run(run['id'], input_tokens=30, output_tokens=10, cost_usd=.02,
                           status='done', stage_metrics={'usage_source': 'reported'})
    db.set_thread_run_state(foreign_id, last_status='running')
    db.upsert_run_lease(foreign_id, instance_id='blue-fixture', pid=os.getpid(),
                        slot='blue', http_port=19001, updated_at=time.time())
    local_id = db.create_thread(title='本槽运行')['id']
    db.set_thread_run_state(local_id, last_status='running')
    db.upsert_run_lease(local_id)
    runner._live_progress[local_id] = dict(running=True, phase='thinking', tokens=7,
                                           main_tokens=7, subagent_tokens=0, subagent_count=0,
                                           main_cost_usd=.001, subagent_cost_usd=0, cost_usd=.001)
    idle_id = db.create_thread(title='已结束')['id']
    runner._live_progress[idle_id] = dict(running=True, phase='answer', tokens=999)

    app = http_routes.build_api_app(db, router, runner)
    control = app.state.drain
    control._cross_slot_progress[foreign_id] = dict(
        running=True, phase='tools', tokens=160, main_tokens=120, subagent_tokens=40,
        subagent_count=1, main_cost_usd=.03, subagent_cost_usd=.02, cost_usd=.05,
        message_id=message['id'], started_at_ms=int(message['created_at'] * 1000), elapsed_ms=0,
    )
    with TestClient(app, client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}) as client:
        response = client.get('/api/threads')
        assert response.status_code == 200, response.text
        threads = {thread['id']: thread for thread in response.json()['threads']}
        foreign = threads[foreign_id]
        assert foreign['running'] and foreign['live_progress']['tokens'] == 160
        assert {'active_turn_id', 'supports_steer', 'supports_interrupt', 'running_input_mode'}.isdisjoint(foreign)
        assert threads[local_id]['live_progress']['main_tokens'] == 7
        assert 'live_progress' not in threads[idle_id]
        with client.websocket_connect('/ws/events') as socket:
            snapshot = socket.receive_json()
            assert snapshot['type'] == 'events_snapshot'
            ws_threads = {thread['id']: thread for thread in snapshot['threads']}
            assert ws_threads[foreign_id]['live_progress']['subagent_tokens'] == 40
            assert 'live_progress' not in ws_threads[idle_id]
        usage = client.get('/api/usage/summary?days=0')
        assert usage.status_code == 200, usage.text
        totals = usage.json()['analytics']['totals']
        assert totals['total_tokens'] == 160
        assert totals['cost_usd'] == pytest.approx(.05)
    # 主消息仍然只保存主代理用量，子代理仅存在于独立计费表。
    stored = db.list_messages(foreign_id)[-1]
    assert (stored['input_tokens'], stored['output_tokens'], stored['cost_usd']) == (100, 20, pytest.approx(.03))
