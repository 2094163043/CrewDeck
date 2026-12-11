import pytest
from fastapi.testclient import TestClient
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture
def hub(tmp_path):
    db = HubDatabase(tmp_path / 'refs.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    with TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': "100." + "125.125.108"}) as client:
        yield db, client, runner


def test_search_across_sidebar_limit_and_literal_terms(hub):
    db, client, _ = hub
    tid = db.create_thread(title='最早的专题')['id']
    db.add_message(tid, 'assistant', '<think>不可见的推理</think>公开的甲乙')
    mid = db.add_message(tid, 'user', '进度 50%_ 和中文甲乙')['id']
    db.add_message(tid, 'user', '<system-reminder>元数据不要搜到</system-reminder>问题')
    for _ in range(102):
        db.create_thread()
    def find(q):
        r = client.get('/api/history/search', params={'q': q})
        assert r.status_code == 200, r.text
        return r.json()['results']
    assert all(row['id'] != tid for row in db.list_threads())
    assert find(tid.upper())[0]['id'] == tid
    assert find('专题')[0]['message_id'] is None
    for term in ('中文', '甲乙', '%_'):
        hits = find(term)
        assert len(hits) == 1 and hits[0]['message_id'] == mid and term in hits[0]['snippet']
    assert not find('不可见的推理') and not find('元数据不要搜到')
    assert client.get('/api/history/search?q=').status_code == 400


def test_preview_and_verified_send(hub, monkeypatch):
    db, client, runner = hub
    source, target = [db.create_thread()['id'] for _ in range(2)]
    db.add_message(source, 'user', '没有选中这条')
    row = db.add_message(source, 'assistant', '<think>不要带入</think>所选历史' + '文'*2000)
    db.update_message(row['id'], thinking='独立推理字段')
    db.add_message(source, 'assistant', '生成中', status='streaming')
    items = client.get(f'/api/threads/{source}/reference').json()['items']
    assert len(items) == 2
    item = items[0]
    assert item['clipped'] and len(item['text']) == 1800 and item['text'].startswith('所选历史')
    calls = []
    async def capture(**kwargs):
        calls.append(kwargs)
        return {'ok': True}
    for method in ('start_turn', 'enqueue_turn'):
        monkeypatch.setattr(runner, method, capture)
    def capture_steer(tid, turn_id, request_id, text, attachments):
        calls.append(dict(user_text=text))
        return {'instruction': {'attachments': attachments}}
    monkeypatch.setattr(runner, 'steer_turn', capture_steer)
    ref = dict(thread_id=source, messages=[dict(id=item['id'], version=item['version'], text='伪造正文')])
    for mode in ('start', 'queue', 'steer'):
        res = client.post(f'/api/threads/{target}/send', json=dict(mode=mode, thread_reference=ref))
        assert res.status_code == 200, res.text
        text = calls[-1]['user_text']
        assert 'conversation://'+source in text and item['text'] in text
        assert all(word not in text for word in ('没有选中', '不要带入', '独立推理', '生成中', '伪造正文'))
    client.post(f'/api/threads/{target}/send', json={'text': source})
    assert calls[-1]['user_text'] == source
    for url in ('send', 'send-with-files'):
        bad = dict(thread_id=target, messages=ref['messages'])
        assert client.post(f'/api/threads/new/{url}', json={'thread_reference': bad}).status_code == 409
    assert len(db.list_threads()) == 2
    assert client.post(f'/api/threads/{target}/send', json={'thread_reference':dict(ref, messages=ref['messages']*5)}).status_code == 400
    db.update_message(row['id'], content='被修改了')
    assert client.post(f'/api/threads/{target}/send', json={'thread_reference':ref}).status_code == 409
    db.delete_thread(source)
    assert client.post(f'/api/threads/{target}/send', json={'thread_reference':ref}).status_code == 404


def test_reference_pagination_and_access_boundary(hub):
    db, client, _ = hub
    tid = db.create_thread()['id']
    for i in range(18):
        db.add_message(tid, 'user', str(i))
    url = f'/api/threads/{tid}/reference'
    page = client.get(url).json()
    older = client.get(url, params={'before': page['before']}).json()
    assert [i['text'] for i in page['items'] + older['items']] == list(map(str, reversed(range(18))))
    assert older['before'] is None
    db.set_setting('access_pass_hash', 'testing')
    assert client.get(url).status_code == 401
    assert client.get('/api/history/search?q=test').status_code == 401
    assert client.post('/api/threads/new/send', json={'thread_reference':{}}).status_code == 401


def test_history_endpoints_require_auth(hub):
    db, client, _ = hub
    db.set_setting('access_pass_hash', 'testing')
    assert client.post('/api/history/resolve', json={'ids': []}).status_code == 401


def test_resolve_aliases_limits_and_route(hub):
    from modules import thread_history
    db, client, _ = hub
    cloud = db.create_thread(title='云端专题')['id']
    native = 'ABCD1234-5678-4321-ACBD-0123456789AB'
    local = 'pc:Desktop:codex:AbCd'
    db.update_thread(cloud, engine_sessions={'codex': {'session_id': native}})
    with db._connect() as conn:
        conn.execute('ALTER TABLE pc_sessions RENAME TO pc_sessions_current')
        conn.execute('CREATE TABLE pc_sessions (id TEXT, native_session_id TEXT, imported_thread_id TEXT, title TEXT, engine TEXT, source_updated_at REAL, last_preview TEXT)')
        conn.execute('INSERT INTO pc_sessions VALUES (?,?,?,?,?,?,?)', (local, 'AbCd', '', '本机专题', 'codex', 1, None))
    url = '/api/history/resolve'
    keys = [cloud.upper(), native, native.lower(), local.upper(), 'abcd', 'deadbeef0000']
    response = client.post(url, json={'ids': keys})
    assert response.status_code == 200 and response.headers['cache-control'] == 'private, no-store'
    items = response.json()['items']
    assert set(items) == set(keys[:-1])
    assert all(items[key]['id'] == cloud for key in keys[:3])
    assert items['abcd'] == items[local.upper()] == dict(kind='pc', id=local, title='本机专题', engine='codex', updated_at=1, preview='')
    for role in ('assistant', 'user'):
        assert thread_history.visible_body(role, None) == ''
    for payload in ([], {}, {'ids': 'abc'}, {'ids': [None]}):
        assert client.post(url, json=payload).status_code == 400
    assert client.post(url, content='{').status_code == 400
    assert thread_history.resolve(db, [str(i) for i in range(49)] + [cloud, native])['items'].keys() == {cloud}
    db.set_setting('thread_history_enabled', False)
    assert client.post(url, json={'ids': [cloud]}).status_code == 404


def test_search_alias_prefix_rank_and_dedup(hub):
    from modules.thread_history import search
    db, _, _ = hub
    first = db.create_thread()['id']
    prefix = first[:8].upper()
    native = prefix+'-ABCD-4321-ACBD-0123456789AB'
    second = db.create_thread(title=prefix)['id']
    third = db.create_thread(title=prefix)['id']
    db.update_thread(second, engine_sessions={'codex': {'id': native}, 'agy': native})
    for _ in range(2):
        db.add_message(second, 'user', prefix)
    assert [r['id'] for r in search(db, prefix.lower())['results']] == [first, second, third]
    assert [r['id'] for r in search(db, native.lower())['results']] == [second]
