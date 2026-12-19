"""IM 执行层与线程路由接线回归测试。"""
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
from modules import subagent_questions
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
    source = {'instance_id': 'inst-1', 'channel': 'telegram', 'peer': 'telegram:42'}
    thread = db.create_thread(workspace_dir=str(workspace), preferred_engine='agy', im_source=source)
    router = LocalExitProxyRouter(port=0)
    router.before_turn = AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'})
    runner = cli.ThreadRunManager(db, router)
    app = hr.build_api_app(db, router, runner)
    headers = {'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://localhost',
                                headers=headers, timeout=5) as client:
        try:
            yield SimpleNamespace(db=db, runner=runner, app=app, client=client,
                                  tid=thread['id'], workspace=workspace, source=source,
                                  url=f'/api/threads/{thread["id"]}')
        finally:
            await asyncio.wait_for(runner.stop_and_wait(thread['id']), 5)
            await runner.close()
            db.close()


def _live_payload(control):
    return iq.normalize_codex_user_input({
        'title': '确认实施范围',
        'message': '请选择本次实施范围',
        'questions': [{
            'id': 'scope', 'header': '范围', 'question': '要修改哪些模块？',
            'options': [{'label': '全部模块 (Recommended)', 'value': 'all'},
                        {'label': '仅后端', 'value': 'backend'}],
            'multiSelect': False,
        }],
    }, turn_id=control.id, message_id=control.id)[0]


async def _begin_live(hub, monkeypatch, *, push_hub=None, **start_options):
    opened = asyncio.Queue()

    async def execute(**kwargs):
        control = hub.runner._controls[hub.tid]
        future = control.open_question(_live_payload(control))
        opened.put_nowait(future)
        await future
        kwargs['acc'].content = '已收到并处理回答'
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    hub.runner.push_hub = push_hub
    await hub.runner.start_turn(hub.tid, '开始实时提问', 'agy', **start_options)
    future = await asyncio.wait_for(opened.get(), 3)
    return future, hub.runner._active_tasks[hub.tid]


@pytest.mark.anyio
async def test_question_opened_callback_runs_when_push_suppressed(hub, monkeypatch):
    callback = AsyncMock()
    future, task = await _begin_live(hub, monkeypatch, suppress_push=True,
                                     on_question_opened=callback)
    try:
        await asyncio.sleep(0)
        # 回调由事件循环任务调度，等待其实际完成。
        for _ in range(30):
            if callback.await_count:
                break
            await asyncio.sleep(0.01)
        payload = callback.call_args.args[0]
        assert payload['id'] == payload['question_id']
        assert payload['thread_id'] == hub.tid
        assert payload['thread_title']
        assert payload['title'] == '确认实施范围'
        assert payload['message'] == '请选择本次实施范围'
        assert payload['questions'][0]['id'] == 'scope'
        assert payload['input_kind'] == 'choice'
        assert payload['multi_select'] is False
        future.set_result({'answers': {'scope': 'all'}, 'action': 'submit', 'note': ''})
        await asyncio.wait_for(task, 3)
    finally:
        if not future.done():
            future.cancel()


@pytest.mark.anyio
async def test_needs_confirm_push_contains_complete_question_payload(hub, monkeypatch):
    push = Mock()
    future, task = await _begin_live(hub, monkeypatch, push_hub=push)
    try:
        for _ in range(30):
            if push.notify_task_event.called:
                break
            await asyncio.sleep(0.01)
        kwargs = push.notify_task_event.call_args.kwargs
        qid = hub.runner._controls[hub.tid].pending_question['id']
        assert kwargs['event_type'] == 'needs_confirm'
        assert kwargs['question_id'] == qid
        assert kwargs['questions'][0]['id'] == 'scope'
        assert kwargs['input_kind'] == 'choice'
        assert kwargs['multi_select'] is False
        assert kwargs['thread_title']
        future.set_result({'answers': {'scope': 'all'}, 'action': 'submit', 'note': ''})
        await asyncio.wait_for(task, 3)
    finally:
        if not future.done():
            future.cancel()


@pytest.mark.anyio
async def test_enqueue_immediate_start_forwards_callbacks_and_marks_result(hub, monkeypatch):
    finished = AsyncMock()
    opened = AsyncMock()
    started = {'thread': {'id': hub.tid}, 'user_message': {'id': 1},
               'assistant_message': {'id': 2}, 'effective_exit': 'auto', 'handoff_from': ''}
    start = AsyncMock(return_value=started)
    monkeypatch.setattr(hub.runner, 'start_turn', start)
    result = await hub.runner.enqueue_turn(
        hub.tid, 'hello', 'agy', on_turn_finished=finished, on_question_opened=opened,
        suppress_push=True, preserve_thread_prefs=True)
    assert result['queued'] is False
    assert result['started_immediately'] is True
    assert start.await_args.kwargs['on_turn_finished'] is finished
    assert start.await_args.kwargs['on_question_opened'] is opened
    assert start.await_args.kwargs['suppress_push'] is True
    assert start.await_args.kwargs['preserve_thread_prefs'] is True


@pytest.mark.anyio
async def test_queue_callbacks_survive_dequeue_and_queue_helpers(hub, monkeypatch):
    monkeypatch.setattr(hub.runner, 'is_running', lambda _tid: True)
    finished, opened = AsyncMock(), AsyncMock()
    result = await hub.runner.enqueue_turn(
        hub.tid, 'queued', 'agy', on_turn_finished=finished, on_question_opened=opened,
        suppress_push=True, preserve_thread_prefs=True)
    assert result['queued'] is True and result['position'] == result['queue_size'] == 1
    qid = result['queued_item']['id']
    assert hub.runner.get_queue_items(hub.tid)[0]['id'] == qid
    assert 'on_turn_finished' not in hub.runner.get_queue_items(hub.tid)[0]
    assert hub.runner._queued_turn_callbacks[qid]['on_turn_finished'] is finished

    monkeypatch.setattr(hub.runner, 'is_running', lambda _tid: False)
    start = AsyncMock(return_value={'thread': {'id': hub.tid}, 'user_message': {'id': 3},
                                    'assistant_message': {'id': 4}, 'effective_exit': 'auto',
                                    'handoff_from': ''})
    monkeypatch.setattr(hub.runner, 'start_turn', start)
    assert await hub.runner.resume_queue(hub.tid) is True
    assert start.await_args.kwargs['on_turn_finished'] is finished
    assert start.await_args.kwargs['on_question_opened'] is opened
    assert start.await_args.kwargs['suppress_push'] is True
    assert start.await_args.kwargs['preserve_thread_prefs'] is True
    assert hub.runner.get_queue_items(hub.tid) == []
    assert qid not in hub.runner._queued_turn_callbacks

    monkeypatch.setattr(hub.runner, 'is_running', lambda _tid: True)
    await hub.runner.enqueue_turn(hub.tid, 'clear me', 'agy', on_turn_finished=finished)
    assert hub.runner.clear_queue(hub.tid) == 1
    assert hub.runner.get_queue_items(hub.tid) == []
    assert hub.runner._queued_turn_callbacks == {}


@pytest.mark.anyio
async def test_preserve_thread_prefs_keeps_web_choices(hub, monkeypatch):
    hub.db.update_thread(
        hub.tid, workspace_dir=str(hub.workspace), preferred_engine='agy',
        preferred_model='web-model', preferred_effort='high', preferred_exit='auto',
        permission_mode='full', preferred_account_mode='auto', preferred_account='',
        subagent_override={'harness': 'codex', 'model': 'child-model', 'effort': 'medium',
                           'account': '', 'account_locked': False})
    before = hub.db.get_thread(hub.tid)
    captured = {}

    async def execute(**kwargs):
        captured.update(kwargs)
        kwargs['acc'].content = 'done'
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    await hub.runner.start_turn(
        hub.tid, 'use web prefs', 'agy', model='im-model', effort='low',
        permission_mode='auto', workspace_dir='/tmp/im-default', default_subagent='claude',
        default_subagent_model='im-child', account_mode='fixed', account='im-account',
        preserve_thread_prefs=True)
    await asyncio.wait_for(hub.runner._active_tasks[hub.tid], 3)
    after = hub.db.get_thread(hub.tid)
    for key in ('preferred_engine', 'preferred_model', 'preferred_effort', 'preferred_exit',
                'permission_mode', 'workspace_dir', 'preferred_account_mode',
                'preferred_account', 'subagent_override'):
        assert after[key] == before[key]
    assert captured['model'] == 'web-model'
    assert captured['effort'] == 'high'
    assert captured['permission_mode'] == 'full'
    assert captured['workspace_dir'] == str(hub.workspace)
    assert captured['default_subagent'] == 'codex'
    assert captured['default_subagent_model'] == 'child-model'


def _saq_record(qid, run_id):
    return {'id': qid, 'parent_thread_id': 'thread', 'run_id': run_id, 'run_label': run_id,
            'engine': 'codex', 'status': 'pending', 'questions': [
                {'id': 'answer', 'header': '补充', 'question': '请补充信息'}]}


@pytest.mark.anyio
async def test_pending_question_and_map_keep_all_subagent_questions(hub, monkeypatch):
    records = [_saq_record('saq_one', 'run-one'), _saq_record('saq_two', 'run-two')]
    monkeypatch.setattr(cli, '_list_pending_subagent_questions_cached', lambda _tid: deepcopy(records))
    monkeypatch.setattr(hub.runner, 'active_thread_ids', lambda: {hub.tid})
    first = hub.runner.get_pending_question(hub.tid)
    assert first['id'] == 'saq_one'
    assert first['subagent_run_id'] == 'run-one'
    mapping = hub.runner.get_pending_questions_map()
    assert [item['id'] for item in mapping[hub.tid]['subagent_questions']] == ['saq_one', 'saq_two']


def _add_followup(hub):
    detail = {'questions': [{'id': 'database', 'header': '数据库', 'question': '选择数据库',
                            'options': [{'label': 'PostgreSQL', 'value': 'postgres'}]}]}
    tool = {'id': 'tool-ask', 'title': 'Tool: ask_question', 'status': 'done',
            'detail': json.dumps(detail), 'output': '交互式提问不可用，等待用户回答'}
    hub.db.add_message(hub.tid, 'user', '请确认配置', status='done')
    assistant = hub.db.add_message(hub.tid, 'assistant', '需要确认配置。', engine='agy', status='done')
    hub.db.update_message(assistant['id'], tool_events=[tool])
    hub.db.set_thread_run_state(hub.tid, last_status='done')
    return assistant


@pytest.mark.anyio
async def test_respond_question_unified_closes_followup(hub, monkeypatch):
    assistant = _add_followup(hub)
    pending = hub.runner.get_pending_question(hub.tid)
    assert pending['id'] == f'followup_{hub.tid}_{assistant["id"]}'
    start = AsyncMock(return_value={'thread': {'id': hub.tid}})
    monkeypatch.setattr(hub.runner, 'start_turn', start)
    result = await hub.runner.respond_question_unified(
        hub.tid, question_id=pending['id'], answers={'database': 'postgres'})
    assert result['mode'] == 'followup' and result['started'] is True
    assert start.await_args.kwargs['user_text']
    assert hub.runner.get_pending_question(hub.tid) is None
    trace = hub.db.message_trace(hub.tid, assistant['id'])
    assert trace['tool_events'][0]['question_resolution']['action'] == 'submit'
    assert hub.runner.get_dismissed_followup_questions()[hub.tid] == str(assistant['id'])


@pytest.mark.anyio
async def test_subagent_opened_callback_is_delivered(hub, monkeypatch):
    callback = AsyncMock()
    record_holder = {}

    async def execute(**kwargs):
        record_holder['record'] = subagent_questions.create_subagent_question(
            hub.tid, 'run-42', [{'id': 'detail', 'header': '详情', 'question': '补充详情'}],
            run_label='调研', engine='codex')
        await asyncio.sleep(0.6)
        kwargs['acc'].content = 'done'
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    await hub.runner.start_turn(hub.tid, 'subagent question', 'agy', suppress_push=True,
                                on_question_opened=callback)
    await asyncio.wait_for(hub.runner._active_tasks[hub.tid], 3)
    for _ in range(30):
        if callback.await_count:
            break
        await asyncio.sleep(0.01)
    payload = callback.call_args.args[0]
    assert payload['id'] == record_holder['record']['id']
    assert payload['subagent_run_id'] == 'run-42'
    assert payload['source'] == 'subagent'


@pytest.mark.anyio
async def test_im_direct_finish_suppresses_reminder_duplicate(hub, monkeypatch):
    reminder = Mock()

    async def execute(**kwargs):
        kwargs['acc'].content = 'IM 正文回复'
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    hub.runner.reminder_service = SimpleNamespace(on_turn_finished=reminder)
    finished = AsyncMock()
    await hub.runner.start_turn(hub.tid, 'finish', 'agy', suppress_push=True,
                                on_turn_finished=finished)
    await asyncio.wait_for(hub.runner._active_tasks[hub.tid], 3)
    assert reminder.call_args.kwargs['already_notified_im'] is True
    assert finished.await_count == 1


@pytest.mark.anyio
async def test_im_source_and_binding_routes(hub):
    listed = await hub.client.get('/api/threads')
    assert listed.status_code == 200
    assert listed.json()['threads'][0]['im_source'] == hub.source
    detail = await hub.client.get(hub.url)
    assert detail.status_code == 200
    assert detail.json()['thread']['im_source'] == hub.source

    unbind = Mock()
    hub.app.state.im_channels = SimpleNamespace(
        _state={'active_threads': {'telegram:42': hub.tid, 'telegram:99': 'other'}},
        unbind_thread=unbind)
    binding = await hub.client.get(hub.url + '/im-binding')
    assert binding.status_code == 200
    body = binding.json()
    assert body['im_source'] == hub.source
    assert body['binding']['channel'] == 'telegram'
    assert body['binding']['target_id'] == '42'

    deleted = await hub.client.delete(hub.url + '/im-binding')
    assert deleted.status_code == 200
    assert deleted.json() == {'ok': True, 'thread_id': hub.tid}
    unbind.assert_called_once_with(hub.tid)
    assert hub.db.get_thread(hub.tid)['im_source'] is None


@pytest.mark.anyio
async def test_thread_runtime_overrides_include_account_and_subagent(hub):
    hub.db.update_thread(hub.tid, preferred_account_mode='fixed', preferred_account='acct',
                         subagent_override={'harness': 'codex', 'model': 'child', 'effort': '',
                                            'account': '', 'account_locked': False})
    values = hr.get_thread_runtime_overrides(hub.db, hub.tid)
    assert values['account_mode'] == values['preferred_account_mode'] == 'fixed'
    assert values['account'] == values['preferred_account'] == 'acct'
    assert values['subagent_override']['harness'] == 'codex'
