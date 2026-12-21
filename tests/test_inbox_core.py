import asyncio
import json
import os
import time
from unittest.mock import Mock

# 验收进程可能继承线上 HUB_ACCESS_MODE=password；本组路由测试使用隔离临时库且不登录，
# 必须在任何 app 构造前固定为 private，避免环境变量把临时 TestClient 误判为 401。
os.environ['HUB_ACCESS_MODE'] = 'private'

import pytest
from fastapi.testclient import TestClient

from modules import gateway_bridge as gb, inbox_core
from modules.cli_runners import ThreadRunManager, prepare_turn_context
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import _threads_snapshot_version, build_api_app
from modules.turn_control import TurnControl


@pytest.fixture
def db(tmp_path):
    database = HubDatabase(tmp_path / 'inbox.db')
    try:
        yield database
    finally:
        database.close()


@pytest.mark.parametrize('state,status,role,text,expected', [
    ({'running': True}, 'error', 'assistant', '请确认', None),
    *[({}, status, 'assistant', '请确认', 'interrupted') for status in ('interrupted', 'error', 'failed')],
    ({'unread_done': 2}, 'cancelled', 'assistant', '请确认', None),
    ({'updated_at': 1}, 'error', 'assistant', '', None),
    ({'updated_at': 1}, 'done', 'assistant', '继续吗？', None),
    ({'updated_at': 1, 'unread_done': 1}, 'done', 'assistant', '继续吗？', 'unread_done'),
    ({'updated_at': 0}, 'done', 'assistant', '确认按这个方案改吗？', 'needs_confirm'),
    ({}, 'done', 'assistant', '请确认你想按哪种范围改...', 'needs_confirm'),
    ({}, 'done', 'assistant', '你已经明确指定了这个地址，我不该再问你要不要它。下一步应在隔离副本补上 GET /register...这些验证还没完成，目前不能说已上线。', None),
    ({}, 'done', 'assistant', '另有一项等你确认执行，而不是等重启：example.org 旧域名停用提醒...该预案尚未执行。', None),
    ({'unread_done': 2}, 'done', 'assistant', '请确认', 'interrupted'),
    ({'last_status': 'error'}, 'done', 'assistant', '', 'interrupted'),
    ({'unread_done': 0}, 'done', 'assistant', '请确认后继续。', 'needs_confirm'),
    ({'unread_done': 0}, 'done', 'assistant', '**继续吗？**', 'needs_confirm'),
    ({}, 'done', 'user', '继续吗？', None),
    ({}, 'done', 'assistant', '请确认。审查结论：通过。', None),
    ({}, 'done', 'assistant', '确认按这个方案改吗？改完会分别验证刷新后打开上次会话、打开其他会话这两种情况。', 'needs_confirm'),
    ({}, 'done', 'assistant', '继续吗？说明一。说明二。', None),
    ({}, 'done', 'assistant', '我不该再问你要不要它？现在已处理。', None),
    ({'unread_done': 1}, 'done', 'assistant', '处理完成。', 'unread_done'),
])
def test_classify(state, status, role, text, expected):
    message = dict(id=1, status=status, role=role, content_head=text, content_tail=text)
    result = inbox_core.classify_inbox_item(dict(id='会话', **state), message, {})
    assert (result and result['kind']) == expected


def test_excerpt():
    text = '**请确认' + '甲' * 130 + '__方案__`乙`？**'
    result = inbox_core.classify_inbox_item(dict(id='会话'), dict(
        id=1, role='assistant', status='done', content_tail=text), {})
    assert result['excerpt'] == ('甲' * 130 + '方案乙？')[-120:]


def seed(db, text):
    owner = db.create_thread()['id']
    mid = db.add_message(owner, 'assistant', text, status='done')['id']
    db.set_thread_run_state(owner, last_status='done', unread_done=1)
    return owner, mid


def test_latest_and_ack(db):
    assert db.list_threads_last_messages([]) == {}
    owner, old = seed(db, '继续吗？')
    other, second = seed(db, '已完成')
    db.set_setting('inbox_acks', [])
    db.ack_inbox({owner: old}, False)
    assert inbox_core.decorate(db, [db.get_thread(owner)])[0]['inbox_kind'] is None
    new = db.add_message(owner, 'assistant', '继续吗？', status='done')['id']
    assert new > old
    latest = db.list_threads_last_messages([owner, other])
    assert {key: msg['id'] for key, msg in latest.items()} == {owner: new, other: second}
    db.ack_inbox({owner: old}, True)
    row = inbox_core.decorate(db, [db.get_thread(owner)])[0]
    assert (row['inbox_kind'], row['unread_done']) == ('needs_confirm', 1)
    assert db.get_setting('inbox_acks') == {owner: old}
    db.set_setting('inbox_acks', {str(index): index for index in range(500)})
    db.ack_inbox({other: second}, True)
    acks = db.get_setting('inbox_acks')
    assert len(acks) == 500 and '0' not in acks and acks[other] == second
    assert db.get_thread(other)['unread_done'] == 0


def test_bad_settings_and_null_timestamp(db, monkeypatch):
    owner, mid = seed(db, '继续吗？')
    db.set_setting('inbox_acks', '坏数据')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    row = dict(db.get_thread(owner), updated_at=None)
    monkeypatch.setattr(db, 'list_inbox_threads', lambda: [row.copy()])
    summary = inbox_core.build_inbox_summary(db, runner)
    assert summary['acks'] == {} and summary['items'][0]['last_msg_id'] == mid
    assert inbox_core.decorate(db, [row])[0]['inbox_kind'] == 'needs_confirm'


def test_inbox_api(db):
    owner, first = seed(db, '请确认。')
    db.mark_thread_read(owner)
    other, second = seed(db, '已完成')
    third, last = seed(db, '也已完成')
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, ThreadRunManager(db, router))
    with TestClient(app, client=('127.0.0.1', 50000), headers={
        'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1',
    }) as client:
        summary = client.get('/api/inbox?limit=1').json()
        assert summary['items'][0]['thread_id'] == owner and len(summary['items']) == 1
        assert summary['counts'] == dict(all=3, needs_confirm=1, interrupted=0, unread_done=2)
        rows = client.get('/api/threads').json()['threads']
        row = next(item for item in rows if item['id'] == owner)
        assert (row['inbox_kind'], row['last_msg_id']) == ('needs_confirm', first)
        digest = _threads_snapshot_version([row], {})
        assert _threads_snapshot_version([dict(row, last_msg_id=first+1)], {}) != digest
        with client.websocket_connect('/ws/events') as socket:
            version = socket.receive_json()['version']
        ack = dict(thread_id=owner, message_id=first)
        for bad in ({}, {'items': {}}, dict(ack, message_id=True), dict(ack, mark_read=1), {'items': [ack, {}]}):
            assert client.post('/api/inbox/ack', json=bad).status_code == 422
        assert client.get('/api/inbox').json()['acks'] == {}
        revision = db.list_revision()
        result = client.post('/api/inbox/ack', json=ack).json()
        assert result == dict(ok=True, counts=dict(all=2, needs_confirm=0, interrupted=0, unread_done=2), acks={owner: first})
        assert db.list_revision() > revision
        after = next(item for item in client.get('/api/threads').json()['threads'] if item['id'] == owner)
        assert after['inbox_kind'] is None and _threads_snapshot_version([after], {}) != digest
        with client.websocket_connect('/ws/events?known_version='+version) as socket:
            snapshot = socket.receive_json()
            assert snapshot['version'] != version and 'threads' in snapshot
        items = [dict(thread_id=other, message_id=second), dict(thread_id=third, message_id=last)]
        result = client.post('/api/inbox/ack', json=dict(items=items, mark_read=True)).json()
        assert result == dict(ok=True, counts=dict(all=0, needs_confirm=0, interrupted=0, unread_done=0),
                              acks={owner: first, other: second, third: last})
        assert client.get('/api/inbox').json()['items'] == []


def test_manual_confirm_excerpt_cleanup():
    thread = dict(id='manual')
    manual = {'manual': 1.0}
    cases = [
        (dict(content_head='**请确认方案**\n第二行', content_tail='**尾部。**'), '请确认方案'),
        (dict(content_head='  \n  ', content_tail='__第一句。__\n第二句'), '第一句'),
        (dict(content_head='', content_tail=''), '手动标记为待确认，等待继续处理'),
        (dict(content_head='**' + '甲' * 130 + '**', content_tail=''), '甲' * 120),
        (dict(content_head='**' + '乙' * 600 + '**', content_tail=''), '乙' * 120),
    ]
    for message, expected in cases:
        item = inbox_core.classify_inbox_item(thread, dict(id=1, **message), {}, manual)
        assert item['kind'] == 'needs_confirm' and item['manual_confirm'] is True
        assert item['excerpt'] == expected
        assert '**' not in item['excerpt'] and '__' not in item['excerpt'] and '`' not in item['excerpt']
        assert '\n' not in item['excerpt']


def test_manual_confirm_classification_is_sticky(db):
    old_owner, old_mid = seed(db, '**请确认方案**\n第二行')
    with db._connect() as conn:
        conn.execute('UPDATE threads SET updated_at=? WHERE id=?', (time.time() - 25 * 3600, old_owner))
    db._after_write(thread_id=old_owner, affects_list=True)
    read_owner, read_mid = seed(db, '请确认。')
    db.mark_thread_read(read_owner)
    cancelled_owner, cancelled_mid = seed(db, '请确认。')
    db.set_thread_run_state(cancelled_owner, last_status='cancelled', unread_done=0)
    acked_owner, acked_mid = seed(db, '请确认。')
    db.set_setting('inbox_acks', {acked_owner: acked_mid})
    empty_owner = db.create_thread()['id']
    cases = [
        (old_owner, old_mid),
        (read_owner, read_mid),
        (cancelled_owner, cancelled_mid),
        (acked_owner, acked_mid),
        (empty_owner, None),
    ]
    for owner, mid in cases:
        assert db.set_manual_confirm(owner, True) is not None
        thread = db.get_thread(owner)
        message = db.list_threads_last_messages([owner]).get(owner)
        item = inbox_core.classify_inbox_item(
            thread, message, db.get_setting('inbox_acks', {}), db.get_manual_confirms(),
        )
        assert item['kind'] == 'needs_confirm' and item['manual_confirm'] is True
        assert item['last_msg_id'] == mid
        row = inbox_core.decorate(db, [thread])[0]
        assert row['inbox_kind'] == 'needs_confirm' and row['inbox_manual'] is True
        assert row['last_msg_id'] == mid
    old_row = inbox_core.decorate(db, [db.get_thread(old_owner)])[0]
    assert old_row['inbox_excerpt'] == '请确认方案'
    empty_row = inbox_core.decorate(db, [db.get_thread(empty_owner)])[0]
    assert empty_row['inbox_excerpt'] == '手动标记为待确认，等待继续处理'
    running = dict(db.get_thread(empty_owner), running=True)
    assert inbox_core.classify_inbox_item(running, None, {}, {empty_owner: 1.0}) is None
    running_row = inbox_core.decorate(db, [running])[0]
    assert running_row['inbox_kind'] is None and running_row['inbox_manual'] is True
    router = LocalExitProxyRouter()
    summary = inbox_core.build_inbox_summary(db, ThreadRunManager(db, router))
    assert set(summary['manual_confirms']) == {owner for owner, _ in cases}
    assert all(item['manual_confirm'] is True for item in summary['items'])


def test_manual_confirms_bad_data_and_lru(db, monkeypatch):
    db.set_setting('inbox_manual_confirms', '坏数据')
    assert db.get_manual_confirms() == {}
    assert inbox_core.read_manual_confirms(db) == {}
    db.set_setting('inbox_manual_confirms', {
        'valid': 123,
        'bool': True,
        'text': '123',
        'none': None,
        'nan': float('nan'),
        'inf': float('inf'),
        'huge': 10 ** 1000,
    })
    assert db.get_manual_confirms() == {'valid': 123.0}
    assert inbox_core.read_manual_confirms(db) == {'valid': 123.0}
    monkeypatch.setattr(db, 'get_setting', lambda key, default=None: {1: 2, 'ok': 3})
    assert db.get_manual_confirms() == {'ok': 3.0}
    monkeypatch.undo()
    owner = db.create_thread()['id']
    other = db.create_thread()['id']
    refresh = db.create_thread()['id']
    db.set_setting('inbox_manual_confirms', {
        other: 0.0,
        refresh: 1.0,
        **{f'old-{index}': float(index + 2) for index in range(498)},
    })
    db.set_manual_confirm(owner, True)
    confirms = db.get_manual_confirms()
    assert len(confirms) == 500 and other not in confirms and list(confirms)[-1] == owner
    db.set_manual_confirm(refresh, True)
    confirms = db.get_manual_confirms()
    assert len(confirms) == 500 and 'old-0' in confirms and list(confirms)[-1] == refresh
    new_owner = db.create_thread()['id']
    db.set_manual_confirm(new_owner, True)
    confirms = db.get_manual_confirms()
    assert len(confirms) == 500 and 'old-0' not in confirms and list(confirms)[-1] == new_owner


def test_manual_confirm_watermark_and_noop_clear(db, monkeypatch):
    owner = db.create_thread()['id']
    peer = HubDatabase(db.db_path)
    try:
        revision = db.list_revision()
        peer.set_manual_confirm(owner, True)
        assert db.list_revision() > revision
    finally:
        peer.close()
    monkeypatch.setattr(db, 'set_setting', lambda *args, **kwargs: pytest.fail('未标记会话不应写库'))
    assert db.clear_manual_confirm('not-marked') is False


def test_manual_confirm_api(db, monkeypatch):
    owner = db.create_thread()['id']
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    events = []
    broadcast = runner.broadcast_global

    def record(event):
        events.append(event)
        broadcast(event)

    monkeypatch.setattr(runner, 'broadcast_global', record)
    app = build_api_app(db, router, runner)
    with TestClient(app, client=('127.0.0.1', 50000), headers={
        'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1',
    }) as client:
        before = next(row for row in client.get('/api/threads').json()['threads'] if row['id'] == owner)
        digest = _threads_snapshot_version([before], {})
        with client.websocket_connect('/ws/events') as socket:
            version = socket.receive_json()['version']
        bad_bodies = [
            {},
            {'thread_id': owner},
            {'thread_id': '', 'enabled': True},
            {'thread_id': '   ', 'enabled': True},
            {'thread_id': 1, 'enabled': True},
            {'thread_id': owner, 'enabled': 1},
            {'thread_id': owner, 'enabled': 'true'},
            {'thread_id': owner, 'enabled': None},
        ]
        for body in bad_bodies:
            assert client.post('/api/inbox/manual-confirm', json=body).status_code == 422
        assert client.post('/api/inbox/manual-confirm', json={
            'thread_id': 'missing', 'enabled': True,
        }).status_code == 404
        events.clear()
        enabled = client.post('/api/inbox/manual-confirm', json={
            'thread_id': f'  {owner}  ', 'enabled': True,
        })
        assert enabled.status_code == 200
        payload = enabled.json()
        assert payload['ok'] is True and payload['manual_confirm'] is True
        assert payload['thread']['id'] == owner and payload['thread']['inbox_manual'] is True
        assert payload['thread']['inbox_kind'] == 'needs_confirm'
        assert payload['counts'] == dict(all=1, needs_confirm=1, interrupted=0, unread_done=0)
        assert owner in db.get_manual_confirms()
        assert [event['type'] for event in events[-2:]] == ['thread_state', 'inbox_updated']
        assert events[-2]['thread']['id'] == owner and events[-2]['thread']['inbox_manual'] is True
        assert _threads_snapshot_version([payload['thread']], {}) != digest
        with client.websocket_connect('/ws/events?known_version=' + version) as socket:
            snapshot = socket.receive_json()
        assert snapshot['version'] != version
        assert next(row for row in snapshot['threads'] if row['id'] == owner)['inbox_manual'] is True
        events.clear()
        disabled = client.post('/api/inbox/manual-confirm', json={
            'thread_id': owner, 'enabled': False,
        })
        assert disabled.status_code == 200
        payload = disabled.json()
        assert payload['ok'] is True and payload['manual_confirm'] is False
        assert payload['thread']['inbox_manual'] is False and payload['thread']['inbox_kind'] is None
        assert payload['counts'] == dict(all=0, needs_confirm=0, interrupted=0, unread_done=0)
        assert owner not in db.get_manual_confirms()
        assert [event['type'] for event in events[-2:]] == ['thread_state', 'inbox_updated']


def test_ack_clears_manual_confirms(db):
    owner, mid = seed(db, '请确认。')
    empty_owner = db.create_thread()['id']
    db.set_manual_confirm(owner, True)
    db.set_manual_confirm(empty_owner, True)
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, ThreadRunManager(db, router))
    with TestClient(app, client=('127.0.0.1', 50000), headers={
        'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1',
    }) as client:
        for bad in (
            {'thread_id': owner},
            {'thread_id': owner, 'message_id': True},
            {'thread_id': owner, 'message_id': str(mid)},
            {'items': [{'thread_id': owner}]},
        ):
            assert client.post('/api/inbox/ack', json=bad).status_code == 422
        response = client.post('/api/inbox/ack', json={'thread_id': owner, 'message_id': mid})
        assert response.status_code == 200
        assert owner not in db.get_manual_confirms()
        assert db.get_setting('inbox_acks')[owner] == mid
        response = client.post('/api/inbox/ack', json={'thread_id': empty_owner, 'message_id': None})
        assert response.status_code == 200
        assert empty_owner not in db.get_manual_confirms()
        assert empty_owner not in db.get_setting('inbox_acks')


def test_messages_and_delete_clear_manual_confirms(db):
    owner = db.create_thread()['id']
    db.set_manual_confirm(owner, True)
    db.add_message(owner, 'assistant', '请确认。', status='done')
    assert owner in db.get_manual_confirms()
    db.add_message(owner, 'user', '继续。')
    assert owner not in db.get_manual_confirms()
    deleted_owner = db.create_thread()['id']
    db.set_manual_confirm(deleted_owner, True)
    assert db.delete_thread(deleted_owner) is True
    assert deleted_owner not in db.get_manual_confirms()


@pytest.mark.parametrize('mode,method', [
    ('', 'start_turn'),
    ('queue', 'enqueue_turn'),
    ('steer', 'steer_turn'),
    ('interrupt', 'interrupt_and_continue'),
])
def test_send_modes_clear_manual_confirms(db, monkeypatch, mode, method):
    owner = db.create_thread()['id']
    db.set_manual_confirm(owner, True)
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    events = []
    monkeypatch.setattr(runner, 'broadcast_global', events.append)

    async def fake_async(*args, **kwargs):
        return {'thread': {'id': owner}, 'instruction': {'attachments': []}}

    def fake_sync(*args, **kwargs):
        return {'thread': {'id': owner}, 'instruction': {'attachments': []}}

    monkeypatch.setattr(runner, method, fake_sync if method == 'steer_turn' else fake_async)
    app = build_api_app(db, router, runner)
    with TestClient(app, client=('127.0.0.1', 50000), headers={
        'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1',
    }) as client:
        body = {'text': '继续处理', 'engine': 'agy', 'mode': mode}
        if mode == 'steer':
            body.update(turn_id='turn-1', request_id='request-1')
        response = client.post(f'/api/threads/{owner}/send', json=body)
        assert response.status_code == 200
    assert owner not in db.get_manual_confirms()
    assert any(event.get('type') == 'inbox_updated' for event in events)


def _plan_event(statuses, *, field='steps', encode_detail=False, in_output=False):
    payload = {field: [{'status': status, 'title': f'步骤 {index}'}
                       for index, status in enumerate(statuses, 1)]}
    event = {'id': 'plan', 'title': 'update_plan', 'status': 'done', 'detail': '', 'output': ''}
    if in_output:
        event['output'] = json.dumps(payload, ensure_ascii=False) if encode_detail else payload
    else:
        event['detail'] = json.dumps(payload, ensure_ascii=False) if encode_detail else payload
    return event


@pytest.mark.parametrize('thread,message,outcome,reason,inbox_kind', [
    ({'unread_done': 1},
     dict(status='done', role='assistant', content_tail='处理完成。',
          stored_plans=[_plan_event(['done', 'skipped'])],
          stage_metrics={'silence_watchdog': {'state': 'warning'}}),
     'completed', 'completed', 'unread_done'),
    ({'unread_done': 1},
     dict(status='done', role='assistant', content_tail='已保留的部分结论。',
          silence_watchdog_state='auto_ended'),
     'interrupted', 'watchdog_auto_ended', 'interrupted'),
    ({'unread_done': 1},
     dict(status='done', role='assistant', content_tail='部分结论。',
          stored_plans=[_plan_event(['done', 'failed'])]),
     'interrupted', 'plan_failed', 'interrupted'),
    ({'unread_done': 1},
     dict(status='done', role='assistant', content_tail='部分结论。',
          stored_plans=[_plan_event(['done', 'pending'])]),
     'interrupted', 'plan_unfinished', 'interrupted'),
    ({'unread_done': 1},
     dict(status='done', role='assistant', content_tail='请确认继续吗？',
          stored_plans=[_plan_event(['in_progress'])]),
     'interrupted', 'plan_unfinished', 'needs_confirm'),
    ({}, dict(status='error', role='assistant', error_text='执行异常'),
     'failed', 'status_failed', 'interrupted'),
    ({}, dict(status='failed', role='assistant'),
     'failed', 'status_failed', 'interrupted'),
    ({}, dict(status='interrupted', role='assistant'),
     'interrupted', 'status_interrupted', 'interrupted'),
    ({}, dict(status='stopped', role='assistant'),
     'interrupted', 'status_interrupted', 'interrupted'),
    ({}, dict(status='cancelled', role='assistant'),
     'interrupted', 'status_interrupted', 'interrupted'),
    ({}, dict(status='done', role='assistant', error_text='用户已手动停止生成'),
     'interrupted', 'interruption_error', 'interrupted'),
    ({'awaiting_input': True}, dict(status='done', role='assistant'),
     'awaiting_input', 'awaiting_input', 'needs_confirm'),
    ({'pending_question': {'id': 'q1', 'questions': [{'id': 'choice'}]}},
     dict(status='done', role='assistant'),
     'awaiting_input', 'awaiting_input', 'needs_confirm'),
    ({}, dict(status='awaiting_input', role='assistant'),
     'awaiting_input', 'awaiting_input', 'needs_confirm'),
    ({}, dict(status='done', role='assistant', content_tail='请确认继续吗？'),
     'awaiting_input', 'confirmation_question', 'needs_confirm'),
    ({'pending_question': {'id': 'q1', 'answered': True}},
     dict(status='done', role='assistant'),
     'completed', 'completed', 'unread_done'),
])
def test_effective_turn_outcome_contract(thread, message, outcome, reason, inbox_kind):
    result = inbox_core.effective_turn_outcome(
        dict(id='会话', updated_at=1000, **thread),
        dict(id=1, **message), now=1000,
    )
    assert result == {
        'outcome': outcome,
        'is_effective_done': outcome == 'completed',
        'reason': reason,
        'inbox_kind': inbox_kind,
    }


@pytest.mark.parametrize('thread,message,outcome,reason,inbox_kind', [
    ({'running': True}, dict(status='streaming', role='assistant'),
     'running', 'running', None),
    ({}, dict(status='queued', role='assistant'), 'running', 'running', None),
    ({}, {}, 'idle', 'not_terminal', None),
    ({'pending_question': {'id': 'q1'}}, dict(status='done', role='assistant'),
     'waiting', 'awaiting_input', 'needs_confirm'),
    ({}, dict(status='done', role='assistant', content_tail='请确认继续吗？'),
     'waiting', 'confirmation_question', 'needs_confirm'),
    ({}, dict(status='done', role='assistant', content_tail='处理完成。'),
     'done', 'completed', 'unread_done'),
    ({}, dict(status='interrupted', role='assistant'),
     'interrupted', 'status_interrupted', 'interrupted'),
    ({}, dict(status='error', role='assistant', error_text='执行异常'),
     'error', 'status_failed', 'interrupted'),
])
def test_compute_thread_turn_outcome_contract(thread, message, outcome, reason, inbox_kind):
    thread = dict(id='会话', updated_at=1000, **thread)
    message = dict(id=1, **message)
    result = inbox_core.compute_thread_turn_outcome(thread, message, now=1000)
    assert result == {
        'outcome': outcome,
        'reason': reason,
        'plan_tail_exempt': False,
        'rule_version': inbox_core.TURN_OUTCOME_RULE_VERSION,
        'inbox_kind': inbox_kind,
        'is_effective_done': outcome == 'done',
    }
    legacy = inbox_core.effective_turn_outcome(thread, message, now=1000)
    assert result['reason'] == legacy['reason']
    assert result['inbox_kind'] == legacy['inbox_kind']
    assert result['is_effective_done'] is legacy['is_effective_done']


def test_annotate_thread_turn_outcome_is_lightweight_and_reusable():
    thread = {'id': '会话', 'status': 'running'}
    result = inbox_core.annotate_thread_turn_outcome(thread, now=1000)
    assert result is thread
    assert result['turn_outcome'] == inbox_core.compute_thread_turn_outcome(thread, now=1000)
    assert result['turn_outcome']['outcome'] == 'running'
    with pytest.raises(TypeError, match='thread must be a dict'):
        inbox_core.annotate_thread_turn_outcome(None)


FULL_DELIVERY_BODY = (
    '已完整交付最终结论并附上验证结果，所有检查项均已通过，相关改动和测试结果已核对完成，可以直接交付使用。'
)


@pytest.mark.parametrize('statuses', [
    ['done', 'done', 'done', 'done', 'in_progress'],
    ['completed', 'skipped', 'done', 'in_progress'],
])
def test_plan_tail_in_progress_with_full_body_is_completed(statuses):
    raw = [_plan_event(statuses)]
    message = dict(id=1, role='assistant', status='done', content=FULL_DELIVERY_BODY,
                   stored_plans=raw)
    result = inbox_core.effective_turn_outcome(
        dict(id='会话', updated_at=1000, unread_done=1), message, now=1000,
    )
    assert result == {
        'outcome': 'completed',
        'is_effective_done': True,
        'reason': 'completed',
        'inbox_kind': 'unread_done',
    }
    turn_outcome = inbox_core.compute_thread_turn_outcome(
        dict(id='会话', updated_at=1000, unread_done=1), message, now=1000)
    assert turn_outcome == {
        'outcome': 'done',
        'reason': 'completed',
        'plan_tail_exempt': True,
        'rule_version': inbox_core.TURN_OUTCOME_RULE_VERSION,
        'inbox_kind': 'unread_done',
        'is_effective_done': True,
    }
    # stored_plan_state 底层语义保持不变，豁免只在有效终态判定中结合正文生效。
    assert inbox_core.stored_plan_state(raw) == 'unfinished'
    item = inbox_core.classify_inbox_item(
        dict(id='会话', unread_done=1),
        dict(message, content_head=FULL_DELIVERY_BODY, content_tail=FULL_DELIVERY_BODY), {})
    assert item and item['kind'] == 'unread_done'


def test_plan_tail_in_progress_uses_forty_character_boundary():
    raw = [_plan_event(['done', 'in_progress'])]
    thread = dict(id='会话', updated_at=1000, unread_done=1)
    for length, expected_outcome, expected_exempt in ((39, 'interrupted', False), (40, 'done', True)):
        message = dict(id=1, role='assistant', status='done', content='甲' * length, stored_plans=raw)
        result = inbox_core.compute_thread_turn_outcome(thread, message, now=1000)
        assert result['outcome'] == expected_outcome
        assert result['plan_tail_exempt'] is expected_exempt


@pytest.mark.parametrize('statuses,body,status,expected_reason', [
    (['done', 'done', 'done', 'done', 'in_progress'], '', 'done', 'plan_unfinished'),
    (['done', 'done', 'done', 'done', 'in_progress'], '这是一段只有十五字的简短文本', 'done', 'plan_unfinished'),
    (['done', 'failed', 'done', 'in_progress'], FULL_DELIVERY_BODY, 'done', 'plan_failed'),
    (['done', 'pending', 'done', 'in_progress'], FULL_DELIVERY_BODY, 'done', 'plan_unfinished'),
    (['done', 'in_progress', 'done', 'done', 'in_progress'], FULL_DELIVERY_BODY, 'done', 'plan_unfinished'),
    (['in_progress'], FULL_DELIVERY_BODY, 'done', 'plan_unfinished'),
])
def test_plan_tail_in_progress_true_interruptions_are_not_exempt(
        statuses, body, status, expected_reason):
    message = dict(id=1, role='assistant', status=status, content=body,
                   stored_plans=[_plan_event(statuses)])
    result = inbox_core.effective_turn_outcome(
        dict(id='会话', updated_at=1000, unread_done=1), message, now=1000,
    )
    assert result['outcome'] == 'interrupted'
    assert result['reason'] == expected_reason
    assert result['is_effective_done'] is False
    assert result['inbox_kind'] == 'interrupted'
    turn_outcome = inbox_core.compute_thread_turn_outcome(
        dict(id='会话', updated_at=1000, unread_done=1), message, now=1000)
    assert turn_outcome['outcome'] == 'interrupted'
    assert turn_outcome['plan_tail_exempt'] is False
    assert turn_outcome['rule_version'] == inbox_core.TURN_OUTCOME_RULE_VERSION


def test_plan_tail_exemption_still_blocked_by_watchdog_and_error():
    raw = [_plan_event(['done', 'done', 'done', 'done', 'in_progress'])]
    base = dict(id=1, role='assistant', status='done', content=FULL_DELIVERY_BODY, stored_plans=raw)
    thread = dict(id='会话', updated_at=1000, unread_done=1)
    watchdog = inbox_core.effective_turn_outcome(
        thread, dict(base, silence_watchdog_state='auto_ended'), now=1000)
    assert (watchdog['outcome'], watchdog['reason']) == ('interrupted', 'watchdog_auto_ended')
    errored = inbox_core.effective_turn_outcome(
        thread, dict(base, error_text='执行异常'), now=1000)
    assert errored['outcome'] == 'interrupted' and errored['reason'] == 'error_text'
    for message, expected_reason in (
        (dict(base, silence_watchdog_state='auto_ended'), 'watchdog_auto_ended'),
        (dict(base, error_text='执行异常'), 'error_text'),
    ):
        turn_outcome = inbox_core.compute_thread_turn_outcome(thread, message, now=1000)
        assert turn_outcome['outcome'] == 'interrupted'
        assert turn_outcome['reason'] == expected_reason
        assert turn_outcome['plan_tail_exempt'] is False


def test_decorate_attaches_standard_turn_outcome(db):
    owner, mid = seed(db, FULL_DELIVERY_BODY)
    raw = [_plan_event(['done', 'done', 'in_progress'])]
    db.update_message(mid, tool_events=raw)
    row = inbox_core.decorate(db, [db.get_thread(owner)])[0]
    expected = inbox_core.compute_thread_turn_outcome(row, db.list_threads_last_messages([owner])[owner])
    assert row['turn_outcome'] == expected
    assert row['turn_outcome']['outcome'] == 'done'
    assert row['turn_outcome']['plan_tail_exempt'] is True
    assert row['inbox_kind'] == expected['inbox_kind'] == 'unread_done'


def test_effective_turn_outcome_does_not_mutate_inputs(monkeypatch):
    thread = {'id': '会话', 'updated_at': 1000, 'unread_done': 1}
    message = dict(id=1, status='done', role='assistant', content_tail='处理完成。',
                   stored_plans=[_plan_event(['done'])])
    original_thread = dict(thread)
    original_message = dict(message)
    with monkeypatch.context() as guarded:
        guarded.setattr(inbox_core.time, 'time', lambda: pytest.fail('纯函数不应读取系统时钟'))
        assert inbox_core.effective_turn_outcome(thread, message)['outcome'] == 'completed'
    assert thread == original_thread
    assert message == original_message


@pytest.mark.parametrize('statuses,expected_state,expected_kind', [
    (['failed'], 'failed', 'interrupted'),
    (['done', 'failed'], 'failed', 'interrupted'),
    (['pending'], 'unfinished', 'interrupted'),
    (['in_progress'], 'unfinished', 'interrupted'),
    (['done', 'pending'], 'unfinished', 'interrupted'),
    (['done'], 'complete', 'unread_done'),
    (['completed'], 'complete', 'unread_done'),
    (['skipped'], 'complete', 'unread_done'),
    (['done', 'completed', 'skipped'], 'complete', 'unread_done'),
])
def test_stored_plan_terminal_states(statuses, expected_state, expected_kind):
    raw = [_plan_event(statuses)]
    assert inbox_core.stored_plan_state(raw) == expected_state
    message = dict(id=1, role='assistant', status='done', content_head='处理完成。',
                   content_tail='处理完成。', stored_plans=raw)
    item = inbox_core.classify_inbox_item(dict(id='会话', unread_done=1), message, {})
    assert item and item['kind'] == expected_kind


@pytest.mark.parametrize('raw', [
    None,
    '',
    '[]',
    '{}',
    'null',
    '{损坏 JSON',
    [{'name': 'update_plan', 'detail': '{损坏 JSON'}],
    [{'name': 'update_plan', 'detail': {'steps': []}}],
    [{'name': 'update_plan', 'detail': {'steps': 'not-a-list'}}],
])
def test_stored_plan_empty_or_damaged_does_not_downgrade(raw):
    message = dict(id=1, role='assistant', status='done', content_head='处理完成。',
                   content_tail='处理完成。', stored_plans=raw)
    item = inbox_core.classify_inbox_item(dict(id='会话', unread_done=1), message, {})
    assert item and item['kind'] == 'unread_done'


@pytest.mark.parametrize('event', [
    _plan_event(['failed'], encode_detail=True),
    _plan_event(['pending'], field='todos'),
    _plan_event(['in_progress'], in_output=True),
    _plan_event(['failed'], in_output=True, encode_detail=True),
])
def test_stored_plan_detail_and_output_variants(event):
    expected = 'interrupted'
    message = dict(id=1, role='assistant', status='done', content_head='部分结论。',
                   content_tail='部分结论。', stored_plans=json.dumps([event], ensure_ascii=False))
    item = inbox_core.classify_inbox_item(dict(id='会话', unread_done=0), message, {})
    assert item and item['kind'] == expected


def test_latest_plan_event_wins_over_old_unfinished_plan():
    raw = [_plan_event(['failed', 'pending']), _plan_event(['done', 'done', 'skipped'])]
    assert inbox_core.stored_plan_state(raw) == 'complete'
    message = dict(id=1, role='assistant', status='done', content_head='已收束。',
                   content_tail='已收束。', stored_plans=raw)
    item = inbox_core.classify_inbox_item(dict(id='会话', unread_done=1), message, {})
    assert item and item['kind'] == 'unread_done'


def test_user_message_ignores_stale_assistant_plan():
    message = dict(id=1, role='user', status='done', content_head='继续。',
                   content_tail='继续。', stored_plans=[_plan_event(['failed', 'pending'])])
    item = inbox_core.classify_inbox_item(dict(id='会话', unread_done=1), message, {})
    assert item and item['kind'] == 'unread_done'


@pytest.mark.parametrize('source', ['projection', 'stage_metrics'])
@pytest.mark.parametrize('state,expected', [('auto_ended', 'interrupted'), ('warning', 'unread_done')])
def test_silence_watchdog_only_auto_ended_downgrades(source, state, expected):
    message = dict(id=1, role='assistant', status='done', content_head='已保留的部分结论。',
                   content_tail='已保留的部分结论。')
    if source == 'projection':
        message['silence_watchdog_state'] = state
    else:
        message['stage_metrics'] = {'silence_watchdog': {'state': state}}
    item = inbox_core.classify_inbox_item(dict(id='会话', unread_done=1), message, {})
    assert item and item['kind'] == expected
    if state == 'auto_ended':
        assert item['excerpt'] == '已保留的部分结论'


def test_silence_watchdog_excerpt_fallback_and_ask_priority():
    empty = dict(id=1, role='assistant', status='done', content_head='', content_tail='',
                 silence_watchdog_state='auto_ended')
    item = inbox_core.classify_inbox_item(dict(id='会话', unread_done=0), empty, {})
    assert item and item['kind'] == 'interrupted'
    assert '看门狗' in item['excerpt']
    # 自动收尾优先于确认问句；有正文时保留有信息量的正文摘要。
    ask = dict(empty, content_tail='请确认继续吗？')
    item = inbox_core.classify_inbox_item(dict(id='会话', unread_done=0), ask, {})
    assert item and item['kind'] == 'interrupted'
    assert item['excerpt'] == '请确认继续吗？'


@pytest.mark.parametrize('statuses,text,expected', [
    (['failed'], '请确认继续吗？', 'interrupted'),
    (['pending'], '请确认继续吗？', 'needs_confirm'),
    (['in_progress'], '请确认继续吗？', 'needs_confirm'),
    (['done'], '请确认继续吗？', 'needs_confirm'),
])
def test_plan_failure_precedes_ask_but_unfinished_plan_keeps_confirm(statuses, text, expected):
    message = dict(id=1, role='assistant', status='done', content_head=text, content_tail=text,
                   stored_plans=[_plan_event(statuses)])
    item = inbox_core.classify_inbox_item(dict(id='会话', unread_done=0), message, {})
    assert item and item['kind'] == expected


def test_interrupted_plan_priority_guards():
    message = dict(id=1, role='assistant', status='done', content_head='部分结论。',
                   content_tail='部分结论。', stored_plans=[_plan_event(['failed'])])
    assert inbox_core.classify_inbox_item(dict(id='会话', running=True), message, {}) is None
    assert inbox_core.classify_inbox_item(dict(id='会话'), message, {}, {'会话': 1.0})['kind'] == 'needs_confirm'
    assert inbox_core.classify_inbox_item(dict(id='会话'), message, {'会话': 1}) is None
    assert inbox_core.classify_inbox_item(dict(id='会话', last_status='cancelled'), message, {}) is None
    assert inbox_core.classify_inbox_item(
        dict(id='会话', updated_at=time.time() - 25 * 3600), message, {}) is None
    assert inbox_core.classify_inbox_item(dict(id='会话'), None, {}) is None


def test_last_message_projection_keeps_latest_ack_watermark(db):
    owner, mid = seed(db, '部分结论。')
    db.update_message(mid, tool_events=[_plan_event(['failed'])],
                      stage_metrics={'silence_watchdog': {'state': 'auto_ended'}})
    latest = db.list_threads_last_messages([owner])[owner]
    assert latest['stored_plans'] and 'failed' in latest['stored_plans']
    assert latest['silence_watchdog_state'] == 'auto_ended'
    assert 'stage_metrics_json' not in latest
    rows, projected = db.list_threads_with_last_messages()
    row = next(item for item in rows if item['id'] == owner)
    assert projected[owner]['stored_plans'] == latest['stored_plans']
    assert projected[owner]['silence_watchdog_state'] == 'auto_ended'
    assert inbox_core.decorate(db, [row], last_messages=projected)[0]['inbox_kind'] == 'interrupted'
    db.ack_inbox({owner: mid}, False)
    assert db.get_setting('inbox_acks') == {owner: mid}
    newer = db.add_message(owner, 'user', '继续。', status='done')['id']
    assert db.list_threads_last_messages([owner])[owner]['id'] == newer
    assert db.get_setting('inbox_acks') == {owner: mid}


def test_inbox_threads_and_snapshot_share_classification_without_n_plus_one(db, monkeypatch):
    expected = {}
    for index, statuses in enumerate((['failed'], ['pending'], ['done', 'skipped'])):
        owner, mid = seed(db, f'结论 {index}。')
        db.update_message(mid, tool_events=[_plan_event(statuses)])
        expected[owner] = 'interrupted' if index < 2 else 'unread_done'

    rows, last_messages = db.list_threads_with_last_messages()
    with monkeypatch.context() as guarded:
        guarded.setattr(db, 'list_threads_last_messages',
                        lambda *args, **kwargs: pytest.fail('decorate 不应逐线程回表'))
        decorated = inbox_core.decorate(db, rows, last_messages=last_messages)
    assert {row['id']: row['inbox_kind'] for row in decorated} == expected

    original = db.list_threads_last_messages
    calls = []

    def counted(thread_ids):
        calls.append(list(thread_ids))
        return original(thread_ids)

    monkeypatch.setattr(db, 'list_threads_last_messages', counted)
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, ThreadRunManager(db, router))
    with TestClient(app, client=('127.0.0.1', 50000), headers={
        'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1',
    }) as client:
        summary = client.get('/api/inbox?limit=20').json()
        assert len(calls) == 1
        inbox_kinds = {item['thread_id']: item['kind'] for item in summary['items']}
        assert inbox_kinds == expected
        calls.clear()
        threads = client.get('/api/threads').json()['threads']
        assert calls == []
        assert {row['id']: row['inbox_kind'] for row in threads} == expected
        with client.websocket_connect('/ws/events') as socket:
            snapshot = socket.receive_json()
        assert snapshot['type'] == 'events_snapshot'
        assert {row['id']: row['inbox_kind'] for row in snapshot['threads']} == expected


@pytest.mark.parametrize('case,statuses,watchdog,text,expected_kind,expected_event', [
    ('failed', ['failed'], False, '部分结论。', 'interrupted', 'error'),
    ('pending', ['pending'], False, '部分结论。', 'interrupted', 'error'),
    ('watchdog', ['done'], True, '已保留的部分结论。', 'interrupted', 'error'),
    ('ask', ['pending'], False, '请确认继续吗？', 'needs_confirm', 'needs_confirm'),
    ('followup', ['done'], False, '处理完成。', 'unread_done', 'needs_confirm'),
    ('complete', ['done', 'skipped'], False, '处理完成。', 'unread_done', 'done'),
])
def test_turn_finished_push_and_thread_state_use_derived_kind(
        db, tmp_path, monkeypatch, case, statuses, watchdog, text, expected_kind, expected_event):
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    thread = db.create_thread(title='终态投影', workspace_dir=str(workspace), preferred_engine='codex')
    tid = thread['id']
    previous_done_at = time.time() - 3600
    db.set_thread_run_state(tid, last_done_at=previous_done_at)
    db.add_message(tid, 'user', '派单任务', status='done')
    assistant = db.add_message(tid, 'assistant', '', status='streaming')
    plan = prepare_turn_context(prior_messages=[], engine_sessions={}, target_engine='codex',
                                user_prompt='派单任务', workspace_dir=str(workspace))
    manager = ThreadRunManager(db, LocalExitProxyRouter())
    manager.push_hub = Mock()
    if case == 'followup':
        monkeypatch.setattr(manager, 'followup_question_for_thread', lambda *args, **kwargs: {
            'message_id': assistant['id'], 'questions': [{'id': 'q1', 'title': '是否继续？'}],
        })
    events = []
    monkeypatch.setattr(manager, 'broadcast_global', events.append)
    monkeypatch.setattr(manager, '_broadcast', lambda thread_id, payload: events.append(payload))
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: True)
    monkeypatch.setattr('modules.cli_runners.schedule_auto_title', lambda *args, **kwargs: None)

    async def fake_execute_cli_once(*, acc, **kwargs):
        acc.content = text
        acc.upsert_tool('plan', 'update_plan', detail=json.dumps(
            {'steps': [{'status': status} for status in statuses]}, ensure_ascii=False), status='done')
        if watchdog:
            acc.stage_metrics['silence_watchdog'] = {'state': 'auto_ended', 'draining': False}
        return acc, 0, ''

    manager._execute_cli_once = fake_execute_cli_once
    manager._controls[tid] = TurnControl('turn-inbox', 'app-server', lambda _: None)
    asyncio.run(manager._run_turn_task(
        thread_id=tid, assistant_msg_id=assistant['id'], user_text='派单任务',
        prior_messages=[], plan=plan, engine='codex', model='', effort='',
        effective_exit='oracle_sg', permission_mode='plan', workspace_dir=str(workspace),
        on_turn_finished=None))

    state = next(event for event in events
                 if event.get('type') == 'thread_state' and event.get('finished_status') == 'done')
    assert state['thread']['inbox_kind'] == expected_kind
    assert state['thread']['inbox_excerpt']
    turn_done = next(event for event in events if event.get('type') == 'turn_done')
    assert turn_done['thread']['inbox_kind'] == expected_kind
    assert manager.push_hub.notify_task_event.call_args.kwargs['event_type'] == expected_event
    # 派生分类与通知降级绝不回写持久化终态。
    persisted = db.get_thread(tid)
    assert persisted['last_status'] == 'done'
    assert persisted['unread_done'] == (2 if expected_event == 'error' else 1)
    if expected_event == 'done':
        assert persisted['last_done_at'] > previous_done_at
    else:
        assert persisted['last_done_at'] == previous_done_at
    assert next(msg for msg in db.list_messages(tid, slim=True)
                if msg['id'] == assistant['id'])['status'] == 'done'
