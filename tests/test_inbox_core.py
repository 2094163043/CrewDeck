import time

import pytest
from fastapi.testclient import TestClient

from modules import inbox_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import _threads_snapshot_version, build_api_app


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
    ({}, 'done', 'assistant', '另有一项等你确认执行，而不是等重启：example.invalid 旧域名停用提醒...该预案尚未执行。', None),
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
        'X-Real-IP': "100." + "125.125.108", 'X-TailAI-Admin-Node': '1',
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
        'X-Real-IP': "100." + "125.125.108", 'X-TailAI-Admin-Node': '1',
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
        'X-Real-IP': "100." + "125.125.108", 'X-TailAI-Admin-Node': '1',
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
        'X-Real-IP': "100." + "125.125.108", 'X-TailAI-Admin-Node': '1',
    }) as client:
        body = {'text': '继续处理', 'engine': 'agy', 'mode': mode}
        if mode == 'steer':
            body.update(turn_id='turn-1', request_id='request-1')
        response = client.post(f'/api/threads/{owner}/send', json=body)
        assert response.status_code == 200
    assert owner not in db.get_manual_confirms()
    assert any(event.get('type') == 'inbox_updated' for event in events)
