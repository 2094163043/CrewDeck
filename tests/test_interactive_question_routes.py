"""交互式提问的接口与轮次生命周期集成测试。

所有数据库、HOME、运行目录和工作区均位于 tmp_path；不导入 app.py，
使用真实 HubDatabase、ThreadRunManager 与 build_api_app，避免触碰生产数据。
"""
from __future__ import annotations

import asyncio
import json
import os
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from modules import cli_runners as cli
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes as hr
from modules import interactive_questions as iq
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
async def hub(tmp_path, paths):
    db = HubDatabase(tmp_path / 'data' / 'hub.db')
    db.set_setting('ui_prefs', {'auto_title_enabled': False})
    workspace = tmp_path / 'workspace'
    thread = db.create_thread(workspace_dir=str(workspace), preferred_engine='agy')
    router = LocalExitProxyRouter(port=0)
    monkeypatch_router = AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'})
    router.before_turn = monkeypatch_router
    runner = cli.ThreadRunManager(db, router)
    app = hr.build_api_app(db, router, runner)
    headers = {'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://localhost',
                                headers=headers, timeout=5) as client:
        try:
            yield SimpleNamespace(db=db, runner=runner, app=app, client=client,
                                  tid=thread['id'], workspace=workspace, url=f'/api/threads/{thread["id"]}')
        finally:
            await asyncio.wait_for(runner.stop_and_wait(thread['id']), 5)
            db.close()


def _live_payload(control):
    return iq.normalize_codex_user_input({
        'title': '确认实施范围',
        'message': '请选择本次实施范围',
        'questions': [{
            'id': 'scope',
            'header': '范围',
            'question': '要修改哪些模块？',
            'options': [{'label': '全部模块 (Recommended)', 'value': 'all'},
                        {'label': '仅后端', 'value': 'backend'}],
            'multiSelect': False,
        }],
    }, turn_id=control.id, message_id=control.id)[0]


async def _begin_live(hub, monkeypatch, *, push_hub=None):
    opened = asyncio.Queue()
    responses = []

    async def execute(**kwargs):
        control = hub.runner._controls[hub.tid]
        future = control.open_question(_live_payload(control))
        opened.put_nowait(future)
        responses.append(await future)
        kwargs['acc'].content = '已收到并处理回答'
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    hub.runner.push_hub = push_hub
    session_queue = hub.runner.subscribe(hub.tid)
    global_queue = hub.runner.subscribe_global()
    started = await hub.runner.start_turn(hub.tid, '开始实时提问', 'agy')
    future = await asyncio.wait_for(opened.get(), 3)
    return SimpleNamespace(started=started, future=future, responses=responses,
                           task=hub.runner._active_tasks[hub.tid],
                           session_queue=session_queue, global_queue=global_queue)


def _close_subscriptions(hub, live):
    hub.runner.unsubscribe(hub.tid, live.session_queue)
    hub.runner.unsubscribe_global(live.global_queue)


async def _next_event(queue, event_type, *, timeout=3, matches=None):
    async def drain():
        while True:
            raw = await queue.get()
            event = json.loads(raw.text) if hasattr(raw, 'text') else raw
            if event.get('type') == event_type and (matches is None or matches(event)):
                return event

    return await asyncio.wait_for(drain(), timeout)


def _tool_event(tool_name, detail, *, output='交互式提问不可用，等待用户回答'):
    return {'id': f'tool-{tool_name}', 'title': f'Tool: {tool_name}', 'status': 'done',
            'detail': json.dumps(detail, ensure_ascii=False), 'output': output}


def _agy_detail():
    return {'questions': [{
        'id': 'database', 'header': '数据库', 'question': '选择要使用的数据库',
        'options': [{'label': 'PostgreSQL (Recommended)', 'value': 'postgres'},
                    {'label': 'SQLite', 'value': 'sqlite'}],
        'allow_other': True, 'multiSelect': False,
    }]}


def _claude_detail():
    return {'questions': [{
        'id': 'confirm', 'header': '确认', 'question': '是否继续？',
        'options': [{'label': '继续', 'description': '执行下一步'}, {'label': '停止', 'value': 'stop'}],
        'multiSelect': False,
    }]}


def _add_followup(hub, *, engine='agy'):
    tool_name = 'ask_question' if engine == 'agy' else 'AskUserQuestion'
    detail = _agy_detail() if engine == 'agy' else _claude_detail()
    hub.db.add_message(hub.tid, 'user', '请先确认配置', status='done')
    assistant = hub.db.add_message(hub.tid, 'assistant', '需要你先确认配置。',
                                   engine=engine, status='done')
    hub.db.update_message(assistant['id'], tool_events=[_tool_event(tool_name, detail)])
    hub.db.set_thread_run_state(hub.tid, last_status='done')
    hub.db.update_thread(hub.tid, preferred_engine=engine)
    return assistant


@pytest.mark.anyio
async def test_live_question_full_chain_state_snapshot_ws_and_response(hub, monkeypatch):
    push = Mock()
    live = await _begin_live(hub, monkeypatch, push_hub=push)
    try:
        before_open = hr._threads_snapshot_version(
            [{'id': hub.tid, 'running': True, 'awaiting_input': False,
              'pending_question_count': 0, 'pending_question_mode': None}], [])
        pending = hub.runner._controls[hub.tid].pending_question
        enriched = hub.runner.enrich_thread_state(hub.db.get_thread(hub.tid))
        assert enriched['awaiting_input'] is True
        assert enriched['pending_question'] == pending
        assert enriched['pending_question_count'] == 1
        assert enriched['pending_question_mode'] == 'live'
        after_open = hr._threads_snapshot_version([enriched], [])
        assert after_open != before_open

        slim = hr._slim_sidebar_thread(deepcopy(enriched))
        assert slim['awaiting_input'] is True
        assert slim['pending_question_count'] == 1
        assert slim['pending_question_mode'] == 'live'
        assert 'pending_question' not in slim
        opened = await _next_event(live.session_queue, 'turn_question')
        assert opened['awaiting_input'] is True and opened['event'] == 'opened'
        assert opened['pending_question']['id'] == pending['id']
        global_open = await _next_event(
            live.global_queue, 'thread_state', matches=lambda event: event['thread']['awaiting_input'] is True)
        assert global_open['thread']['awaiting_input'] is True
        assert global_open['thread']['pending_question_count'] == 1
        assert 'pending_question' not in global_open['thread']
        push.notify_task_event.assert_called_once()
        assert push.notify_task_event.call_args.kwargs['dedup_token'] == f"question:{pending['id']}"

        response = await hub.client.post(hub.url + '/question-response', json={
            'question_id': pending['id'],
            'answers': {'scope': {'selected': ['all'], 'other_text': '先保留回归测试'}},
            'note': '注意兼容蓝绿双槽',
        })
        assert response.status_code == 200, response.text
        assert response.json()['summary'] == '已提交 1 题回答'
        assert live.future.done()
        assert live.future.result()['answers']['scope']['other_text'] == '先保留回归测试'
        assert live.future.result()['note'] == '注意兼容蓝绿双槽'
        assert live.responses[0]['action'] == 'submit'
        restored = hub.runner.enrich_thread_state(hub.db.get_thread(hub.tid))
        assert restored['awaiting_input'] is False
        assert restored['pending_question'] is None
        assert restored['pending_question_count'] == 0
        assert restored['pending_question_mode'] is None
        assert hr._threads_snapshot_version([restored], []) != after_open
        closed = await _next_event(live.session_queue, 'turn_question')
        assert closed['awaiting_input'] is False and closed['pending_question'] is None
        assert closed['event'] == 'submit'
        global_closed = await _next_event(live.global_queue, 'thread_state')
        assert global_closed['thread']['awaiting_input'] is False
        assert 'pending_question' not in global_closed['thread']
        await asyncio.wait_for(live.task, 3)
        detail = (await hub.client.get(hub.url)).json()['thread']
        assert detail['awaiting_input'] is False
    finally:
        live.future.cancel()
        _close_subscriptions(hub, live)


@pytest.mark.anyio
async def test_live_question_validation_expiry_and_skip(hub, monkeypatch):
    live = await _begin_live(hub, monkeypatch)
    try:
        question_id = hub.runner._controls[hub.tid].pending_question['id']
        empty = await hub.client.post(hub.url + '/question-response', json={
            'question_id': question_id, 'action': 'submit', 'answers': {},
        })
        assert empty.status_code == 400
        assert not live.future.done()
        expired = await hub.client.post(hub.url + '/question-response', json={
            'question_id': 'expired-question', 'answers': {'scope': {'selected': ['all']}},
        })
        assert expired.status_code == 409
        assert not live.future.done()
        skipped = await hub.client.post(hub.url + '/question-response', json={
            'question_id': question_id, 'action': 'skip',
        })
        assert skipped.status_code == 200, skipped.text
        assert skipped.json()['action'] == 'skip'
        assert live.future.done() and live.future.result()['action'] == 'skip'
        control = hub.runner._controls.get(hub.tid)
        assert control is None or control.pending_question is None
        await asyncio.wait_for(live.task, 3)
        late = await hub.client.post(hub.url + '/question-response', json={
            'question_id': question_id, 'action': 'skip',
        })
        assert late.status_code == 409
    finally:
        _close_subscriptions(hub, live)


@pytest.mark.anyio
async def test_stop_turn_immediately_releases_live_question_without_deadlock(hub, monkeypatch):
    live = await _begin_live(hub, monkeypatch)
    try:
        await asyncio.wait_for(hub.runner.stop_turn(hub.tid), 1)
        assert live.future.done()
        assert live.future.result()['action'] == 'cancel'
        assert live.future.result()['reason'] == '用户停止了当前轮次'
        assert hub.runner._controls[hub.tid].pending_question is None
        assert hub.runner.enrich_thread_state(hub.db.get_thread(hub.tid))['awaiting_input'] is False
        await asyncio.wait_for(hub.runner.stop_and_wait(hub.tid), 3)
        assert not hub.runner.is_running(hub.tid)
    finally:
        _close_subscriptions(hub, live)


@pytest.mark.anyio
@pytest.mark.parametrize('engine', ['agy', 'claude'])
async def test_followup_question_full_and_slim_detail_submit(hub, monkeypatch, engine):
    assistant = _add_followup(hub, engine=engine)
    for suffix in ('', '?slim=1'):
        response = await hub.client.get(hub.url + suffix)
        assert response.status_code == 200, response.text
        thread = response.json()['thread']
        assert thread['awaiting_input'] is True
        assert thread['pending_question_mode'] == 'followup'
        assert thread['pending_question_count'] == 1
        assert thread['pending_question']['message_id'] == assistant['id']
        assert thread['pending_question']['engine'] == engine
        assert thread['pending_question']['tool_id'] == f'tool-{"ask_question" if engine == "agy" else "AskUserQuestion"}'
    assert hub.runner._followup_badges[hub.tid] == (assistant['id'], 1)
    snapshots, _, _ = hub.app.state.threads_snapshot()
    sidebar = next(thread for thread in snapshots if thread['id'] == hub.tid)
    assert sidebar['awaiting_input'] is True
    assert sidebar['pending_question_count'] == 1
    assert 'pending_question' not in sidebar

    question_id = thread['pending_question']['id']
    start = AsyncMock(return_value={'thread': {'id': hub.tid, 'running': True}})
    monkeypatch.setattr(hub.runner, 'start_turn', start)
    if engine == 'agy':
        answers = {'database': {'selected': ['postgres'], 'other_text': '使用托管集群'}}
    else:
        answers = {'confirm': {'selected': ['继续']}}
    response = await hub.client.post(hub.url + '/question-response', json={
        'question_id': question_id, 'answers': answers, 'note': '请保留迁移回滚方案',
    })
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload['mode'] == 'followup' and payload['started'] is True
    assert payload['summary'] == '已提交 1 题回答'
    start.assert_awaited_once()
    kwargs = start.call_args.kwargs
    expected_label = 'PostgreSQL' if engine == 'agy' else '继续'
    assert expected_label in kwargs['user_text']
    assert '请保留迁移回滚方案' in kwargs['user_text']
    if engine == 'agy':
        assert '使用托管集群' in kwargs['user_text']
        assert kwargs['engine'] == 'agy'
    else:
        assert kwargs['engine'] == 'claude'
    assert kwargs['workspace_dir'] == str(hub.workspace)
    assert hub.runner.get_dismissed_followup_questions()[hub.tid] == str(assistant['id'])
    assert hub.tid not in hub.runner._followup_badges
    trace = hub.db.message_trace(hub.tid, assistant['id'])
    resolved_event = trace['tool_events'][0]
    resolution = resolved_event['question_resolution']
    assert resolution['question_id'] == question_id
    assert resolution['action'] == 'submit'
    assert resolution['note'] == '请保留迁移回滚方案'
    assert resolution['title'] == '补充提问'



@pytest.mark.anyio
async def test_followup_skip_clears_badge_and_ignores_setting(hub, monkeypatch):
    assistant = _add_followup(hub)
    detail = (await hub.client.get(hub.url + '?slim=1')).json()['thread']
    assert detail['awaiting_input'] is True
    assert detail['pending_question']['tool_id'] == 'tool-ask_question'
    question_id = detail['pending_question']['id']
    start = AsyncMock()
    monkeypatch.setattr(hub.runner, 'start_turn', start)
    response = await hub.client.post(hub.url + '/question-response', json={
        'question_id': question_id, 'action': 'skip',
    })
    assert response.status_code == 200, response.text
    assert response.json()['summary'] == '已跳过提问'
    start.assert_not_awaited()
    assert hub.runner.get_dismissed_followup_questions() == {hub.tid: str(assistant['id'])}
    assert hub.tid not in hub.runner._followup_badges
    trace = hub.db.message_trace(hub.tid, assistant['id'])
    resolution = trace['tool_events'][0]['question_resolution']
    assert resolution['question_id'] == question_id
    assert resolution['action'] == 'skip'
    assert resolution['answers'] == {}
    after = (await hub.client.get(hub.url)).json()['thread']
    assert after['awaiting_input'] is False
    assert after['pending_question'] is None
    snapshots, _, _ = hub.app.state.threads_snapshot()
    sidebar = next(thread for thread in snapshots if thread['id'] == hub.tid)
    assert 'awaiting_input' not in sidebar
    late = await hub.client.post(hub.url + '/question-response', json={
        'question_id': question_id, 'action': 'skip',
    })
    assert late.status_code == 409


@pytest.mark.anyio
async def test_followup_empty_submit_and_foreign_slot_rejection(hub):
    assistant = _add_followup(hub)
    question_id = f'followup_{hub.tid}_{assistant["id"]}'
    empty = await hub.client.post(hub.url + '/question-response', json={
        'question_id': question_id, 'answers': {},
    })
    assert empty.status_code == 400
    hub.db.upsert_run_lease(hub.tid, instance_id='other-instance', pid=os.getpid(), slot='blue')
    try:
        draining = await hub.client.post(hub.url + '/question-response', json={
            'question_id': question_id, 'action': 'skip',
        })
        assert draining.status_code == 503, draining.text
        assert draining.headers['x-tailai-draining'] == '1'
    finally:
        hub.db.delete_run_lease(hub.tid, instance_id='other-instance')
    assert hub.runner.get_dismissed_followup_questions() == {}


@pytest.mark.anyio
async def test_turn_done_and_global_state_include_followup_badge(hub, monkeypatch):
    async def execute(**kwargs):
        kwargs['acc'].tool_events.append(_tool_event('ask_question', _agy_detail(), output=''))
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    session_queue = hub.runner.subscribe(hub.tid)
    global_queue = hub.runner.subscribe_global()
    try:
        await hub.runner.start_turn(hub.tid, '触发兜底提问', 'agy')
        task = hub.runner._active_tasks[hub.tid]
        await asyncio.wait_for(task, 5)
        done = await _next_event(session_queue, 'turn_done')
        assert done['status'] == 'done'
        assert done['thread']['awaiting_input'] is True
        assert done['thread']['pending_question_mode'] == 'followup'
        assert done['thread']['pending_question']['questions']
        state = await _next_event(
            global_queue, 'thread_state',
            matches=lambda event: event.get('finished_status') == 'done')
        assert state.get('finished_status') == 'done'
        assert state['thread']['awaiting_input'] is True
        assert state['thread']['pending_question_count'] == 1
        assert 'pending_question' not in state['thread']
        assert hub.runner._followup_badges[hub.tid] == (done['message_id'], 1)
    finally:
        hub.runner.unsubscribe(hub.tid, session_queue)
        hub.runner.unsubscribe_global(global_queue)


@pytest.mark.anyio
async def test_question_brief_archived_in_trace_and_final_content_only_conclusion(hub, monkeypatch):
    """确认后收口：终态正文只保留最终结论，提问前说明仅归档在思考轨迹中。"""
    opened = asyncio.Event()

    async def execute(**kwargs):
        acc = kwargs['acc']
        acc.content = '我先说明实施方案，需要确认实施范围。'
        acc.upsert_tool('q1', 'Tool: ask_question',
                        detail=json.dumps(_agy_detail(), ensure_ascii=False), status='running')
        control = hub.runner._controls[hub.tid]
        future = control.open_question(_live_payload(control))
        opened.set()
        await future
        acc.content = '已按确认范围完成实施。'
        return acc, 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    session_queue = hub.runner.subscribe(hub.tid)
    try:
        await hub.runner.start_turn(hub.tid, '确认后实施', 'agy')
        await asyncio.wait_for(opened.wait(), 3)
        pending = hub.runner._controls[hub.tid].pending_question
        assert pending is not None
        assert pending['tool_id'] == 'q1'
        assert pending['ts_ms'] is not None and type(pending['ts_ms']) is int
        assert pending['anchor_trace_id']
        response = await hub.client.post(hub.url + '/question-response', json={
            'question_id': pending['id'],
            'answers': {'scope': {'selected': ['all']}},
        })
        assert response.status_code == 200, response.text
        # 等待终态收口：turn_done 广播中的会话快照已带收口后的 last_preview
        done = await _next_event(session_queue, 'turn_done', timeout=5)
        assert done['status'] == 'done'
        expected = '已按确认范围完成实施。'
        # DB 落库正文仅保留最终结论，不再前置拼接提问前说明
        messages = hub.db.list_messages(hub.tid)
        assert messages[-1]['content'] == expected
        # 提问前说明原文仍完整保留在 trace_stream 并带 question_brief 标记
        trace = messages[-1]['stage_metrics']['trace_stream']
        briefs = [item for item in trace if item.get('question_brief')]
        assert len(briefs) == 1 and briefs[0]['text'] == '我先说明实施方案，需要确认实施范围。'
        assert briefs[0]['id'] == pending['anchor_trace_id']
        # 提问工具事件写回结构化决议快照
        tool_event = next(item for item in messages[-1]['tool_events'] if item.get('id') == 'q1')
        resolution = tool_event['question_resolution']
        assert resolution['question_id'] == pending['id']
        assert resolution['action'] == 'submit'
        assert resolution['answers'] == {'scope': {'selected': ['all'], 'other_text': ''}}
        # turn_done 广播携带的 last_preview 与落库正文 100% 一致
        assert done['thread']['last_preview'] == expected
        # turn_done 广播负载本身携带收口后的完整终态正文：
        # 后台标签页或待发队列连跑跳过 selectThread 重拉时也能立即拿到。
        assert done.get('content') == expected
    finally:
        hub.runner.unsubscribe(hub.tid, session_queue)


@pytest.mark.anyio
async def test_question_brief_prefix_stripped_from_final_content(hub, monkeypatch):
    """终态正文若仍以旧版拼接的提问前说明开头，收口时自动剥离前缀只留结论。"""
    opened = asyncio.Event()

    async def execute(**kwargs):
        acc = kwargs['acc']
        acc.content = '实施方案说明'
        acc.upsert_tool('q1', 'Tool: ask_question', status='running')
        control = hub.runner._controls[hub.tid]
        future = control.open_question(_live_payload(control))
        opened.set()
        await future
        acc.content = '实施方案说明：已全部完成'
        return acc, 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    session_queue = hub.runner.subscribe(hub.tid)
    try:
        await hub.runner.start_turn(hub.tid, '去重收口', 'agy')
        await asyncio.wait_for(opened.wait(), 3)
        pending = hub.runner._controls[hub.tid].pending_question
        response = await hub.client.post(hub.url + '/question-response', json={
            'question_id': pending['id'], 'answers': {'scope': {'selected': ['all']}},
        })
        assert response.status_code == 200, response.text
        await _next_event(session_queue, 'turn_done', timeout=5)
        messages = hub.db.list_messages(hub.tid)
        assert messages[-1]['content'] == '：已全部完成'
    finally:
        hub.runner.unsubscribe(hub.tid, session_queue)


@pytest.mark.anyio
async def test_live_question_without_tool_event_gets_question_trace_and_resolution(hub, monkeypatch):
    """纯原生提问无 tool_event 时补 kind='question' 轨迹锚点，回答后写回决议快照。"""
    opened = asyncio.Event()
    recorded = {}

    async def execute(**kwargs):
        acc = kwargs['acc']
        acc.content = '判断说明。'
        control = hub.runner._controls[hub.tid]
        future = control.open_question(_live_payload(control))
        recorded['acc'] = acc
        opened.set()
        await future
        acc.content = '最终结论。'
        return acc, 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    session_queue = hub.runner.subscribe(hub.tid)
    try:
        await hub.runner.start_turn(hub.tid, '原生提问', 'agy')
        await asyncio.wait_for(opened.wait(), 3)
        pending = hub.runner._controls[hub.tid].pending_question
        assert pending['tool_id'] is None
        assert type(pending['ts_ms']) is int and pending['ts_ms'] >= 0
        assert pending['trace_item_id'] == f"q_{pending['id']}"
        assert pending['anchor_trace_id']
        opened_event = await _next_event(
            session_queue, 'turn_question', matches=lambda event: event.get('event') == 'opened')
        assert opened_event['pending_question']['tool_id'] is None
        assert opened_event['pending_question']['trace_item_id'] == pending['trace_item_id']
        assert opened_event['pending_question']['anchor_trace_id'] == pending['anchor_trace_id']
        assert opened_event['pending_question']['ts_ms'] == pending['ts_ms']
        response = await hub.client.post(hub.url + '/question-response', json={
            'question_id': pending['id'],
            'answers': {'scope': {'selected': ['all']}},
        })
        assert response.status_code == 200, response.text
        done = await _next_event(session_queue, 'turn_done', timeout=5)
        assert done['content'] == '最终结论。'
        acc = recorded['acc']
        question_entry = next(item for item in acc.trace_stream
                              if item.get('kind') == 'question' and item.get('question_id') == pending['id'])
        assert question_entry['status'] == 'answered'
        resolution = question_entry['question_resolution']
        assert resolution['question_id'] == pending['id']
        assert resolution['action'] == 'submit'
        assert resolution['answers'] == {'scope': {'selected': ['all'], 'other_text': ''}}
        messages = hub.db.list_messages(hub.tid)
        stored_trace = messages[-1]['stage_metrics']['trace_stream']
        stored_entry = next(item for item in stored_trace if item.get('kind') == 'question')
        assert stored_entry['status'] == 'answered'
        assert stored_entry['question_resolution']['question_id'] == pending['id']
        brief = next(item for item in stored_trace if item.get('question_brief'))
        assert brief['text'] == '判断说明。'
    finally:
        hub.runner.unsubscribe(hub.tid, session_queue)


@pytest.mark.anyio
async def test_pending_followup_slim_first_screen_keeps_trace_and_question_tool(hub):
    """待回答会话 slim 首屏保留完整 trace_stream 与提问工具事件，无需二次请求 /trace。"""
    brief = '判断说明文本'
    tool = _tool_event('ask_question', _agy_detail(), output='等待用户回答')
    tool['id'] = 'tool-ask'
    trace = [
        {'kind': 'thinking', 'id': 'th_1', 'text': '思考内容', 'ts_ms': 0, 'duration_ms': 10},
        {'kind': 'commentary', 'id': 'c_2', 'text': brief, 'question_brief': True, 'ts_ms': 20},
        {'kind': 'tool', 'tool_id': 'tool-ask', 'ts_ms': 30},
    ]
    hub.db.add_message(hub.tid, 'user', '请先确认配置', status='done')
    assistant = hub.db.add_message(hub.tid, 'assistant', '需要你先确认配置。',
                                   engine='agy', status='done')
    hub.db.update_message(assistant['id'], tool_events=[tool],
                          stage_metrics={'trace_stream': trace, 'thinking_ms': 10})
    hub.db.set_thread_run_state(hub.tid, last_status='done')
    detail = (await hub.client.get(hub.url + '?slim=1')).json()
    thread = detail['thread']
    pending = thread['pending_question']
    assert pending['tool_id'] == 'tool-ask'
    assert pending['anchor_trace_id'] == 'c_2'
    assert pending['ts_ms'] == 30
    msg = next(item for item in detail['messages'] if item['id'] == assistant['id'])
    assert msg['trace_deferred'] is False
    assert msg['stage_metrics']['trace_stream'] == trace
    assert any(item.get('id') == 'tool-ask' for item in msg['tool_events'])


@pytest.mark.anyio
async def test_historical_composed_content_stripped_on_read_without_touching_trace(hub):
    """历史已落库消息读取时自动剥离旧版前置 question_brief，trace_stream 原文保持不变。"""
    brief1 = '旧版前置说明一。'
    brief2 = '旧版前置说明二。'
    final = '**审查结论：通过**\n\n已完成。'
    trace = [
        {'kind': 'commentary', 'id': 'c_1', 'text': brief1, 'question_brief': True, 'ts_ms': 10},
        {'kind': 'commentary', 'id': 'c_2', 'text': brief2, 'question_brief': True, 'ts_ms': 20},
    ]
    composed = f'{brief1}\n\n{brief2}\n\n{final}'
    assistant = hub.db.add_message(hub.tid, 'assistant', composed, engine='agy', status='done')
    hub.db.update_message(assistant['id'], stage_metrics={'trace_stream': trace})
    full_msgs = hub.db.message_page(hub.tid, slim=False)['messages']
    slim_msgs = hub.db.message_page(hub.tid, slim=True)['messages']
    full = next(item for item in full_msgs if item['id'] == assistant['id'])
    slim = next(item for item in slim_msgs if item['id'] == assistant['id'])
    assert full['content'] == final
    assert slim['content'] == final
    assert hr._slim_message(full)['content'] == final
    assert hr._slim_message(slim)['content'] == final
    stored_trace = hub.db.message_trace(hub.tid, assistant['id'])['stage_metrics']['trace_stream']
    assert [item['text'] for item in stored_trace] == [brief1, brief2]


@pytest.mark.anyio
async def test_dismissed_followup_settings_are_bounded_and_invalidate_state(hub):
    # 该测试直接使用真实管理器验证设置上限，不经过 HTTP 或生产设置。
    for message_id in range(205):
        hub.runner.dismiss_followup_question(hub.tid, message_id)
    dismissed = hub.runner.get_dismissed_followup_questions()
    assert len(dismissed) == 1
    assert dismissed[hub.tid] == '204'
    hub.db.set_setting('dismissed_followup_questions', {str(index): str(index) for index in range(205)})
    hub.runner.dismiss_followup_question(hub.tid, 999)
    assert len(hub.runner.get_dismissed_followup_questions()) == 200
    assert hub.runner.get_dismissed_followup_questions()[hub.tid] == '999'
    hub.db.set_setting('dismissed_followup_questions', ['旧版错误数据'])
    assert hub.runner.get_dismissed_followup_questions() == {}
