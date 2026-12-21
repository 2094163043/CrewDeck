"""原生 CLI 标题与独立系统规则通道的协议级回归测试。"""
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from modules import agy_acp_server as agy, cli_runners, codex_server as codex
from modules import kimi_acp_server as kimi, pi_rpc_server as pi, thread_titles as titles
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture
def db(tmp_path):
    database = HubDatabase(tmp_path / 'native.db')
    try:
        yield database
    finally:
        database.close()


@pytest.fixture
def runner(db):
    return cli_runners.ThreadRunManager(db, LocalExitProxyRouter(port=0))


def compose(runner, **overrides):
    values = dict(engine='agy', resume_session_id=None, permission_mode='delegate',
                  prompt_to_send='用户原话', supplement='补充规则' * 100,
                  default_subagent='codex', default_subagent_model='', default_subagent_effort='',
                  default_subagent_timeout=600, delegate_review_rounds=2,
                  return_system_rules=True)
    values.update(overrides)
    return runner._compose_prompt_with_rules(**values)


def test_rule_split_and_resume_fingerprint(runner):
    prompt, fingerprint, rules = compose(runner)
    assert prompt == '用户原话'
    assert '补充规则' in rules and '主审子做四步硬契约' in rules
    assert fingerprint
    runner._session_rule_fingerprints[('agy', 'sid')] = fingerprint
    resumed, pending, reminder = compose(runner, resume_session_id='sid')
    assert resumed == '用户原话' and pending is None
    assert '补充规则' not in reminder and '【续聊提醒】' in reminder
    changed, pending, rules = compose(runner, resume_session_id='sid', supplement='新规则')
    assert changed == '用户原话' and pending and '新规则' in rules
    native, _, rules = compose(runner, native_orchestrator='orchestrator')
    assert native == '用户原话' and '原生 Orchestrator' in rules and '主审子做四步硬契约' not in rules


def test_claude_append_system_prompt_keeps_stdin_pure():
    cmd, stdin = cli_runners.build_cli_command('claude', '用户原话', '/tmp', system_rules='独立规则')
    assert cmd[cmd.index('--append-system-prompt') + 1] == '独立规则'
    assert stdin == '用户原话'.encode()


@pytest.mark.anyio
@pytest.mark.parametrize('method', ['session/new', 'session/resume', 'session/load'])
async def test_agy_native_append_capability(method):
    conn = agy._AgyConnection.__new__(agy._AgyConnection)
    conn.session_id = None
    conn.permission = 'auto'
    conn.capabilities = {'_meta': {'antigravity': {'systemPrompt': {'append': True}}}, 'loadSession': True}
    conn.slash_key = None
    conn.config_options = {}
    conn._applied_mode = conn._applied_model = conn._applied_effort = None
    conn.system_rules_native = False
    conn.applied_system_rules = ''
    conn._pending_system_rules = ''
    conn.call = AsyncMock(return_value={'sessionId': 'sid'})
    if method == 'session/load':
        async def load_after_resume_failures(call_method, **values):
            if call_method == 'session/resume':
                raise agy._ProtocolError('resume 失败', -32601)
            return {'sessionId': 'sid'}
        conn.call.side_effect = load_after_resume_failures
        resume = 'sid'
    else:
        resume = 'sid' if method == 'session/resume' else None
    await conn.bind('/tmp', resume, '', '', system_rules='独立规则')
    first = conn.call.await_args_list[2] if method == 'session/load' else conn.call.await_args_list[0]
    assert first.args[0] == method
    assert first.kwargs['_meta'] == {'antigravity': {'systemPrompt': {'append': '独立规则'}}}
    assert conn.system_rules_native is True


@pytest.mark.anyio
@pytest.mark.parametrize('capability,fail', [(False, False), (True, True)])
async def test_agy_rules_safe_fallback(capability, fail):
    conn = agy._AgyConnection.__new__(agy._AgyConnection)
    conn.session_id = None
    conn.permission = 'auto'
    conn.capabilities = {'_meta': {'antigravity': {'systemPrompt': {'append': capability}}}}
    conn.slash_key = None
    conn.config_options = {}
    conn._applied_mode = conn._applied_model = conn._applied_effort = None
    conn.system_rules_native = False
    conn.applied_system_rules = ''
    conn._pending_system_rules = '独立规则'
    conn.call = AsyncMock(side_effect=[agy._ProtocolError('不支持'), {'sessionId': 'sid'}, {}, {}] if fail
                          else [{'sessionId': 'sid'}, {}, {}])
    await conn.bind('/tmp', None, '', '', system_rules='独立规则')
    assert conn.system_rules_native is False
    if capability:
        assert '_meta' in conn.call.await_args_list[0].kwargs
        assert '_meta' not in conn.call.await_args_list[1].kwargs
    else:
        assert '_meta' not in conn.call.await_args_list[0].kwargs
    if fail:
        assert '_meta' in conn.call.await_args_list[0].kwargs
        assert '_meta' not in conn.call.await_args_list[1].kwargs


@pytest.mark.anyio
async def test_agy_session_info_update_callback_and_pollution():
    acc = cli_runners.StreamTurnAccumulator('agy')
    callback = Mock()
    assert agy._feed_update(acc, {'sessionUpdate': 'session_info_update', 'title': '原生标题'}, callback)
    assert acc.native_title == '原生标题' and acc.native_title_received
    callback.assert_called_once_with('原生标题')
    assert not agy._feed_update(acc, {'sessionUpdate': 'session_info_update', 'title': '当前工作区补充规则'}, callback)
    assert callback.call_count == 1
    assert not agy._feed_update(acc, {'sessionUpdate': 'session_info_update', 'title': ''}, callback)


@pytest.mark.anyio
async def test_kimi_session_info_update_callback():
    acc = cli_runners.StreamTurnAccumulator('kimi')
    callback = Mock()
    assert kimi._feed_update(acc, {'sessionUpdate': 'session_info_update', 'title': 'Kimi 标题'},
                             {'on_title': callback})
    assert acc.session_title == 'Kimi 标题' and acc.native_title == 'Kimi 标题'
    callback.assert_called_once_with('Kimi 标题')
    assert not kimi._feed_update(acc, {'sessionUpdate': 'session_info_update', 'title': ''},
                                 {'on_title': callback})


def codex_conn(events):
    conn = SimpleNamespace(reusable=True, alive=True, _closed=False, proc=None, aclose=AsyncMock(),
                           _title_requests=set(), _title_echo={}, thread_id='', allow_interactive_requests=False)
    conn.handshake = AsyncMock(side_effect=[{'thread': {'id': 'sid'}}, {'turn': {'id': 'turn'}}])
    conn.read = AsyncMock(side_effect=events)
    conn.write = Mock()
    return conn


def codex_control():
    return SimpleNamespace(send_native=None, flush_native=Mock(), close=Mock(),
                           cancel_pending_question=Mock(), on_question=None, items={})


@pytest.mark.anyio
@pytest.mark.parametrize('resume', [None, 'sid'])
async def test_codex_developer_instructions_and_name_notification(monkeypatch, resume):
    conn = codex_conn([
        {'method': 'thread/name/updated', 'params': {'threadId': 'sid', 'threadName': 'Codex 原生标题'}},
        {'method': 'turn/completed', 'params': {'threadId': 'sid', 'turnId': 'turn',
                                                'turn': {'status': 'completed'}}},
    ])
    monkeypatch.setattr(codex, '_open_fresh', AsyncMock(return_value=conn))
    acc = cli_runners.StreamTurnAccumulator('codex')
    callback = Mock()
    result = await codex.run_codex_server(binary='codex', env={}, preexec=None, workspace='/tmp',
        prompt='用户原话', model='', effort='', permission='auto', resume=resume, attachments=[],
        control=codex_control(), acc=acc, progress=lambda: None, register=lambda proc: None,
        system_rules='独立规则', on_title=callback)
    assert result[1] == 0
    opts = conn.handshake.await_args_list[0].args[1]
    assert opts['developerInstructions'] == '独立规则'
    turn_args = conn.handshake.await_args_list[1].args[1]
    assert turn_args['input'] == [{'type': 'text', 'text': '用户原话'}]
    callback.assert_called_once_with('Codex 原生标题')
    assert acc.native_title == 'Codex 原生标题'


@pytest.mark.anyio
async def test_codex_developer_instructions_fallback(monkeypatch):
    conn = codex_conn([{'method': 'turn/completed', 'params': {'threadId': 'sid', 'turnId': 'turn',
                                                               'turn': {'status': 'completed'}}}])
    snapshots = []
    replies = iter([RuntimeError('不支持字段'), {'thread': {'id': 'sid'}}, {'turn': {'id': 'turn'}}])
    async def record(method, params, *args):
        from copy import deepcopy
        snapshots.append(deepcopy(params))
        reply = next(replies)
        if isinstance(reply, Exception):
            raise reply
        return reply
    conn.handshake.side_effect = record
    monkeypatch.setattr(codex, '_open_fresh', AsyncMock(return_value=conn))
    await codex.run_codex_server(binary='codex', env={}, preexec=None, workspace='/tmp', prompt='用户原话',
        model='', effort='', permission='auto', resume=None, attachments=[], control=codex_control(),
        acc=cli_runners.StreamTurnAccumulator('codex'), progress=lambda: None, register=lambda proc: None,
        system_rules='独立规则')
    assert snapshots[0]['developerInstructions'] == '独立规则'
    assert 'developerInstructions' not in snapshots[1]
    text = conn.handshake.await_args_list[2].args[1]['input'][0]['text']
    assert text.startswith('<workspace-rules>\n独立规则\n</workspace-rules>\n\n用户原话')


@pytest.mark.anyio
async def test_codex_name_echo_is_ignored(monkeypatch):
    conn = codex_conn([
        {'method': 'thread/name/updated', 'params': {'threadId': 'sid', 'threadName': '手动标题'}},
        {'method': 'thread/name/updated', 'params': {'threadId': 'sid', 'threadName': '原生标题'}},
        {'method': 'turn/completed', 'params': {'threadId': 'sid', 'turnId': 'turn',
                                                'turn': {'status': 'completed'}}},
    ])
    conn._title_echo['sid'] = '手动标题'
    monkeypatch.setattr(codex, '_open_fresh', AsyncMock(return_value=conn))
    callback = Mock()
    await codex.run_codex_server(binary='codex', env={}, preexec=None, workspace='/tmp', prompt='原话',
        model='', effort='', permission='auto', resume=None, attachments=[], control=codex_control(),
        acc=cli_runners.StreamTurnAccumulator('codex'), progress=lambda: None, register=lambda proc: None,
        on_title=callback)
    callback.assert_called_once_with('原生标题')


@pytest.mark.anyio
async def test_codex_async_title_writeback_and_echo_cache(db, monkeypatch):
    tid = db.create_thread()['id']
    db.update_thread(tid, engine_sessions={'codex': {'session_id': 'sid'}})
    conn = SimpleNamespace(thread_id='sid', reusable=True, _title_echo={}, _title_requests=set(), request=Mock(return_value=9))
    monkeypatch.setattr(codex, '_ACTIVE_CONNECTIONS', [conn])
    assert await codex.sync_title_to_codex_async(db, tid, '新标题') is True
    conn.request.assert_called_once_with('thread/name/set', {'threadId': 'sid', 'name': '新标题'})
    assert conn._title_echo['sid'] == '新标题' and 9 in conn._title_requests
    assert await codex.sync_title_to_codex_async(db, tid, '新标题') is False
    conn.request.assert_called_once()
    assert await codex.sync_title_to_codex_async(db, tid, '当前工作区补充规则') is False


@pytest.mark.anyio
async def test_pi_session_name_at_bind_and_turn_end(monkeypatch):
    states = [{'sessionId': 'sid', 'sessionName': 'Pi 原生标题'},
              {'sessionId': 'sid', 'sessionName': ''},
              {'sessionId': 'sid', 'sessionName': 'Pi 更新标题'}]
    conn = SimpleNamespace(bind=AsyncMock(return_value=states[0]),
                           configure=AsyncMock(return_value=({}, '')), call=AsyncMock(return_value=states[2]))
    async def pooled(**kwargs):
        await kwargs['run'](conn, False)
        return kwargs['acc'], 0, ''
    monkeypatch.setattr(pi, '_run_pooled', pooled)
    monkeypatch.setattr(pi, '_run_prompt', AsyncMock(return_value=(0, '')))
    callback = Mock()
    acc = cli_runners.StreamTurnAccumulator('pi')
    result = await pi.run_pi_rpc_server(binary='pi', env={}, preexec=None, workspace='/tmp', prompt='原话',
        model='', effort='', permission='auto', resume=None, attachments=[], control=codex_control(),
        acc=acc, progress=lambda: None, register=lambda proc: None, on_title=callback)
    assert result[1] == 0
    assert [call.args[0] for call in callback.call_args_list] == ['Pi 原生标题', 'Pi 更新标题']
    assert acc.native_title == 'Pi 更新标题'


def test_title_prompts_forbid_fixed_project_prefix():
    for prompt in (titles._SYSTEM_PROMPT, titles._LOCAL_SYSTEM_PROMPT):
        assert '不要在标题开头添加' in prompt
        assert 'CrewDeck Hub' in prompt and '当前项目' in prompt


@pytest.mark.anyio
async def test_apply_native_cli_title_strips_redundant_prefix(db, runner):
    tid = db.create_thread()['id']
    db.update_thread(tid, title='旧标题', title_source='heuristic')
    assert titles.apply_native_cli_title(db, runner, tid, 'CrewDeck Hub：修复附件预览') == '修复附件预览'
    assert db.get_thread(tid)['title'] == '修复附件预览'
    manual = db.create_thread()['id']
    db.update_thread(manual, title='手动标题', title_source='manual')
    assert titles.apply_native_cli_title(db, runner, manual, 'CrewDeck Hub：修复附件预览') == ''
    assert db.get_thread(manual)['title'] == '手动标题'


@pytest.mark.anyio
async def test_native_title_callback_writes_cli_and_skips_auto(db, runner):
    tid = db.create_thread()['id']
    db.add_message(tid, 'user', '修复附件预览')
    db.update_thread(tid, title='首句标题', title_source='heuristic')
    events = runner.subscribe_global()
    with pytest.MonkeyPatch.context() as patch:
        generate = AsyncMock(side_effect=AssertionError('原生标题不应触发 AI'))
        patch.setattr(titles, '_regenerate', generate)
        acc = cli_runners.StreamTurnAccumulator('codex')
        # 直接复用生产入口的条件写与广播契约。
        assert titles.apply_native_cli_title(db, runner, tid, 'CLI 标题', engine='codex',
                                             user_prompt='修复附件预览') == 'CLI 标题'
        assert titles.schedule_auto_title(db, runner.exit_router, runner, tid) is None
        generate.assert_not_awaited()
    assert db.get_thread(tid)['title_source'] == 'cli'
    assert events.get_nowait()['title_updated'] is True
    assert acc.native_title == ''


def test_manual_rename_broadcast_and_codex_writeback(db, runner, monkeypatch):
    from modules import http_routes
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value={}))
    monkeypatch.setattr(runner.exit_router, 'list_exits_with_status', AsyncMock(return_value=[]))
    sync = Mock()
    monkeypatch.setattr(runner, 'sync_title_to_native_async', sync)
    app = http_routes.build_api_app(db, runner.exit_router, runner)
    events = runner.subscribe_global()
    tid = db.create_thread()['id']
    with TestClient(app, client=('127.0.0.1', 50000), headers={'x-tailai-admin-node': '1'}) as client:
        response = client.patch(f'/api/threads/{tid}', json={'title': '手动新标题'})
    assert response.status_code == 200
    assert db.get_thread(tid)['title_source'] == 'manual'
    sync.assert_called_once_with(tid, '手动新标题')
    event = events.get_nowait()
    assert event['type'] == 'thread_state' and event['title_updated'] is True
    assert event['thread']['title'] == '手动新标题'


@pytest.mark.anyio
async def test_ai_title_not_overwritten_by_native_cli(db, runner):
    tid = db.create_thread()['id']
    db.add_message(tid, 'user', '修复附件预览')
    db.update_thread(tid, title='中文 AI 标题', title_source='ai')
    assert titles.apply_native_cli_title(db, runner, tid, 'AI 摘要', engine='codex') == ''
    assert titles.apply_native_cli_title(db, runner, tid, 'New English Title', engine='agy') == ''
    thread = db.get_thread(tid)
    assert thread['title'] == '中文 AI 标题' and thread['title_source'] == 'ai'


@pytest.mark.anyio
async def test_agy_english_native_title_keeps_chinese_heuristic_title(db, runner):
    tid = db.create_thread()['id']
    db.add_message(tid, 'user', '排查接口 429 限流')
    db.update_thread(tid, title='排查接口限流原因', title_source='heuristic')
    assert titles.apply_native_cli_title(db, runner, tid, '429 Rate Limit', engine='agy',
                                         user_prompt='排查接口 429 限流') == ''
    thread = db.get_thread(tid)
    assert thread['title'] == '排查接口限流原因' and thread['title_source'] == 'heuristic'


@pytest.mark.anyio
async def test_agy_duplicate_native_title_keeps_chinese_heuristic_title(db, runner):
    other = db.create_thread()['id']
    db.update_thread(other, title='429 Rate Limit', title_source='cli')
    tid = db.create_thread()['id']
    db.add_message(tid, 'user', '排查接口限流')
    db.update_thread(tid, title='排查接口限流原因', title_source='heuristic')
    assert titles.apply_native_cli_title(db, runner, tid, '429 Rate Limit', engine='agy',
                                         user_prompt='排查接口限流') == ''
    thread = db.get_thread(tid)
    assert thread['title'] == '排查接口限流原因' and thread['title_source'] == 'heuristic'


@pytest.mark.anyio
async def test_auto_title_upgrades_agy_english_and_duplicate_cli_titles(db, runner, monkeypatch):
    calls = []

    async def fake_generate(db_, exit_router, messages, **kwargs):
        calls.append(kwargs)
        return dict(title='中文升级标题%d' % len(calls), provider='custom_main',
                    provider_name='内网渠道', model='gpt-6-luna', fallback_used=False)

    monkeypatch.setattr(titles, 'generate_thread_title', fake_generate)
    english = db.create_thread()['id']
    db.add_message(english, 'user', '修复 429 限流')
    db.add_message(english, 'assistant', '已完成')
    db.update_thread(english, title='429 Rate Limit', title_source='cli')
    assert titles._needs_agy_cli_upgrade(db, db.get_thread(english)) is True
    task = titles.schedule_auto_title(db, runner.exit_router, runner, english)
    assert task is not None
    await task
    thread = db.get_thread(english)
    assert thread['title_source'] == 'ai' and thread['title'].startswith('中文升级标题')

    duplicate = db.create_thread()['id']
    db.add_message(duplicate, 'user', '重复标题场景')
    db.add_message(duplicate, 'assistant', '已完成')
    db.update_thread(duplicate, title='通用标题', title_source='cli')
    other = db.create_thread()['id']
    db.update_thread(other, title='通用标题', title_source='cli')
    assert titles._needs_agy_cli_upgrade(db, db.get_thread(duplicate)) is True
    task = titles.schedule_auto_title(db, runner.exit_router, runner, duplicate)
    assert task is not None
    await task
    assert db.get_thread(duplicate)['title_source'] == 'ai'

    # 普通不重名的中文原生标题仍跳过自动重生成。
    codex = db.create_thread()['id']
    db.add_message(codex, 'user', '修复附件预览')
    db.update_thread(codex, title='CLI 标题', title_source='cli', preferred_engine='codex')
    assert titles._needs_agy_cli_upgrade(db, db.get_thread(codex)) is False
    assert titles.schedule_auto_title(db, runner.exit_router, runner, codex) is None


def test_relay_and_history_render_escape_without_mutating(db):
    from modules.relay_engine import build_handoff_context
    from modules.thread_history import attach_reference, _excerpt
    tid = db.create_thread()['id']
    raw = '修复 [A](B)\\\n下一行'
    db.update_thread(tid, title=raw)
    db.add_message(tid, 'user', '资料')
    db.set_thread_run_state(tid, last_status='done')
    relay = build_handoff_context(db, {'handoff_mode': 'links', 'watch_thread_ids': [tid], 'prompt': '继续'})
    assert r'\[A\]\(B\)\\' in relay and '\n下一行' not in relay
    message = db.list_messages(tid)[0]
    reference = _excerpt(message)
    text = attach_reference(db, '继续', {'thread_id': tid, 'messages': [{'id': message['id'], 'version': reference['version']}]})
    assert '修复 [A](B)\\ 下一行' in text
    assert db.get_thread(tid)['title'] == raw
