from unittest.mock import ANY, AsyncMock, Mock, create_autospec

import pytest
from fastapi.testclient import TestClient

from modules import thread_titles
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def routes(tmp_path, monkeypatch):
    # 运行器与标题模块可分别合入；路由测试不会启动首轮自动标题任务。
    if not hasattr(thread_titles, 'schedule_auto_title'):
        unused = Mock(side_effect=AssertionError('路由测试意外触发了自动标题任务'))
        monkeypatch.setattr(thread_titles, 'schedule_auto_title', unused, raising=False)
    from modules import http_routes
    from modules.cli_runners import ThreadRunManager

    db = HubDatabase(tmp_path / 'titles.db')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value={}))
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(http_routes, 'inspect_muse_account_config', lambda *_: {}, raising=False)
    app = http_routes.build_api_app(db, router, runner)
    try:
        with TestClient(app, client=('127.0.0.1', 50000), headers={'x-tailai-admin-node': '1'}) as client:
            yield client, db, router, runner
    finally:
        db.close()


@pytest.fixture
def generators(monkeypatch):
    # 固定调用契约，允许在生成模块的实现尚未合入时单独运行路由测试。
    async def single(db, exit_router, runner, thread_id, *, engine=None, model=None, force=True):
        return {'thread': {'id': thread_id, 'title': '生成的标题'}}

    async def batch(db, exit_router, runner, *, thread_ids=None, scope='non_manual', limit=20,
                    engine=None, model=None):
        return {'updated': 1}

    single_call = create_autospec(single, side_effect=single)
    batch_call = create_autospec(batch, side_effect=batch)
    monkeypatch.setattr(thread_titles, 'regenerate_thread_title', single_call, raising=False)
    monkeypatch.setattr(thread_titles, 'regenerate_titles_batch', batch_call, raising=False)
    return single_call, batch_call


def test_title_preferences_persist_and_bootstrap(routes):
    client, db, _, _ = routes

    def save(patch):
        response = client.post('/api/ui-prefs', json=patch)
        assert response.status_code == 200
        return response.json()['ui_prefs']

    assert 'auto_title_enabled' not in save({})
    model = '模' * 120
    expected = {'auto_title_enabled': True, 'auto_title_engine': 'workbuddy', 'auto_title_model': model}
    assert save({'auto_title_enabled': 1, 'auto_title_engine': ' workbuddy ',
                 'auto_title_model': ' \r模\n\t\x00\x7f\u0085\u2028' + model}) == expected
    for value, cleaned in [(' agy ', 'agy'), ('custom_A-b_1', 'custom_A-b_1'),
                           ('custom_' + 'a' * 60, 'custom_' + 'a' * 57),
                           ('custom_', ''), ('custom_a/b', ''), ('codex', ''), (None, '')]:
        expected['auto_title_engine'] = cleaned
        assert save({'auto_title_engine': value}) == expected
    expected = dict(expected, auto_title_enabled=False, auto_title_engine='agy', auto_title_model='')
    assert save({'auto_title_enabled': 0, 'auto_title_engine': 'agy', 'auto_title_model': 123}) == expected
    assert db.get_setting('ui_prefs') == expected
    assert client.get('/api/bootstrap').json()['ui_prefs'] == {**expected, 'lab_settings_v2': True}


@pytest.mark.parametrize('model', ['lfm25-q8_0', 'qwen35-q4_0'])
def test_local_title_preferences_and_regeneration(routes, generators, model):
    client, db, router, runner = routes
    single, _ = generators
    expected = {'auto_title_enabled': True, 'auto_title_engine': 'local', 'auto_title_model': model}
    response = client.post('/api/ui-prefs', json={'auto_title_enabled': True,
                                                 'auto_title_engine': ' local ', 'auto_title_model': model})
    assert response.status_code == 200 and response.json()['ui_prefs'] == expected
    assert db.get_setting('ui_prefs') == expected
    assert client.get('/api/bootstrap').json()['ui_prefs'] == {**expected, 'lab_settings_v2': True}
    response = client.post('/api/threads/a/regenerate-title', json={'engine': ' local ', 'model': model})
    assert response.status_code == 200
    single.assert_awaited_once_with(db, router, ANY, 'a', engine='local', model=model, force=True)
    assert db.get_setting('ui_prefs') == expected


def test_thread_list_sources(routes, monkeypatch):
    from modules.http_routes import _threads_snapshot_version

    client, db, _, _ = routes
    rows = [{'id': 'a', 'title_source': 'manual'}, {'id': 'b', 'title_source': 'heuristic'}, {'id': 'c'}]
    monkeypatch.setattr(db, 'list_threads', lambda limit: [dict(row) for row in rows])
    for path in ('/api/threads', '/api/bootstrap'):
        response = client.get(path)
        assert response.status_code == 200
        assert [row['title_source'] for row in response.json()['threads']] == ['manual', 'heuristic', None]
    assert _threads_snapshot_version(rows, {}) != _threads_snapshot_version(
        [dict(rows[0], title_source='ai'), *rows[1:]], {})


@pytest.mark.parametrize('title, expected_changes', [
    (' 新标题 ', {'title': '新标题', 'title_source': 'manual'}), ('', {}), (' \t ', {}),
])
def test_manual_rename(routes, monkeypatch, title, expected_changes):
    client, db, _, _ = routes
    original = {'id': 'a', 'title': '原标题', 'title_source': 'heuristic'}
    updated = dict(original, **expected_changes, pinned=True)
    update = Mock(return_value=updated.copy())
    monkeypatch.setattr(db, 'update_thread', update)
    response = client.patch('/api/threads/a', json={'title': title, 'pinned': 1})
    assert response.status_code == 200
    update.assert_called_once()
    assert update.call_args.args == ('a',)
    assert {k: v for k, v in update.call_args.kwargs.items() if v is not None} == dict(
        expected_changes, pinned=1, touch_updated_at=False)
    thread = response.json()['thread']
    assert {key: thread[key] for key in updated} == updated
    assert thread['running'] is False


def test_metadata_patch_keeps_updated_at_and_sidebar_order(routes):
    client, db, _, _ = routes
    old = db.create_thread(title='旧对话')
    new = db.create_thread(title='新对话')
    old_updated_at = 1_700_000_000.0
    new_updated_at = old_updated_at + 3600
    # 直接落库拉开两条对话的更新时间，模拟旧对话已沉寂一小时。
    with db._connect() as conn:
        conn.execute('UPDATE threads SET updated_at = ? WHERE id = ?', (old_updated_at, old['id']))
        conn.execute('UPDATE threads SET updated_at = ? WHERE id = ?', (new_updated_at, new['id']))

    # 置顶旧对话：pinned 生效但 updated_at 不动，侧栏排到最前。
    response = client.patch(f'/api/threads/{old["id"]}', json={'pinned': 1})
    assert response.status_code == 200
    thread = response.json()['thread']
    assert thread['pinned'] is True
    assert thread['updated_at'] == old_updated_at
    listed = client.get('/api/threads').json()['threads']
    assert [row['id'] for row in listed][:2] == [old['id'], new['id']]

    # 取消置顶：updated_at 仍保持原值，按时间排序重新回到新对话之后。
    response = client.patch(f'/api/threads/{old["id"]}', json={'pinned': 0})
    assert response.status_code == 200
    thread = response.json()['thread']
    assert thread['pinned'] is False
    assert thread['updated_at'] == old_updated_at
    listed = client.get('/api/threads').json()['threads']
    assert [row['id'] for row in listed][:2] == [new['id'], old['id']]

    # 其余元数据变更同样只落字段，不刷新 updated_at。
    for payload, field, expected in [
        ({'title': '改名后的旧对话'}, 'title', '改名后的旧对话'),
        ({'workspace_dir': '/tmp/tailai-ws-old'}, 'workspace_dir', '/tmp/tailai-ws-old'),
        ({'preferred_engine': 'agy'}, 'preferred_engine', 'agy'),
        ({'preferred_model': 'test-model'}, 'preferred_model', 'test-model'),
        ({'preferred_effort': 'high'}, 'preferred_effort', 'high'),
        ({'preferred_exit': 'exit-b'}, 'preferred_exit', 'exit-b'),
        ({'permission_mode': 'delegate'}, 'permission_mode', 'delegate'),
    ]:
        response = client.patch(f'/api/threads/{old["id"]}', json=payload)
        assert response.status_code == 200
        thread = response.json()['thread']
        assert thread[field] == expected
        assert thread['updated_at'] == old_updated_at


@pytest.mark.parametrize('body, engine, model, force', [
    (None, None, None, True),
    ({'engine': ' custom_X-1 ', 'model': ' 模\n型\x01 ', 'force': False}, 'custom_X-1', '模型', False),
    ({'engine': 'custom_invalid/name', 'model': '\n '}, None, None, True),
    ({'engine': 'local', 'model': 'lfm25-q8_0'}, 'local', 'lfm25-q8_0', True),
    ({'engine': 'local', 'model': 'qwen35-q4_0'}, 'local', 'qwen35-q4_0', True),
])
def test_regenerate_title(routes, generators, body, engine, model, force):
    client, db, router, runner = routes
    single, _ = generators
    response = client.post('/api/threads/a/regenerate-title', **({} if body is None else {'json': body}))
    assert response.status_code == 200
    assert response.json() == {'thread': {'id': 'a', 'title': '生成的标题'}}
    single.assert_awaited_once_with(db, router, ANY, 'a', engine=engine, model=model, force=force)


@pytest.mark.parametrize('is_batch, error, status, detail', [
    (False, ValueError('测试内部细节：会话不存在'), 404, '对话不存在'),
    (False, ValueError('测试内部细节：暂无正文'), 400, '该对话暂无可总结的消息内容'),
    (False, ValueError('测试内部细节：缺少正文'), 400, '无法按当前参数生成对话标题'),
    (False, thread_titles._TitleFailure('标题生成超时'), 502, '标题生成超时'),
    (False, RuntimeError('测试内部细节：上游故障'), 502, '标题生成服务暂时不可用'),
    (True, ValueError('测试内部细节：会话不存在'), 400, '无法按当前参数批量生成对话标题'),
    (True, thread_titles._TitleFailure('没有可用的标题生成渠道'), 502, '没有可用的标题生成渠道'),
    (True, RuntimeError('测试内部细节：上游故障'), 502, '标题生成服务暂时不可用'),
])
def test_generation_errors(routes, generators, is_batch, error, status, detail):
    client, *_ = routes
    single, batch = generators
    generator = batch if is_batch else single
    generator.side_effect = error
    path = '/api/threads/regenerate-titles-batch' if is_batch else '/api/threads/a/regenerate-title'
    response = client.post(path)
    assert response.status_code == status
    assert response.json()['detail'] == detail


@pytest.mark.parametrize('payload, expected', [
    (None, (None, 'non_manual', 20, None, None)),
    ({'scope': 'heuristic', 'limit': -3, 'thread_ids': [None, ' ', 'x' * 65]},
     ([], 'heuristic', 1, None, None)),
    ({'scope': 'all', 'limit': 90, 'engine': ' workbuddy ', 'model': ' m\n1 ',
      'thread_ids': [' 甲 ', '甲', None, {}, ' ', 'x' * 65, '乙' * 64] + [str(i) for i in range(60)]},
     (['甲', '乙' * 64] + [str(i) for i in range(48)], 'all', 50, 'workbuddy', 'm1')),
    ({'engine': 'local', 'model': 'qwen35-q4_0'}, (None, 'non_manual', 20, 'local', 'qwen35-q4_0')),
])
def test_batch_generation(routes, generators, payload, expected):
    client, db, router, runner = routes
    _, batch = generators
    response = client.post('/api/threads/regenerate-titles-batch', **({} if payload is None else {'json': payload}))
    assert response.status_code == 200
    assert response.json() == {'updated': 1}
    ids, scope, limit, engine, model = expected
    batch.assert_awaited_once_with(db, router, ANY, thread_ids=ids, scope=scope, limit=limit,
                                   engine=engine, model=model)


@pytest.mark.parametrize('payload', [
    {'scope': 'manual'}, {'scope': []}, {'limit': True}, {'limit': 1.5}, {'limit': '3'}, {'thread_ids': 'a'},
])
def test_invalid_batch_parameters(routes, generators, payload):
    client, *_ = routes
    _, batch = generators
    response = client.post('/api/threads/regenerate-titles-batch', json=payload)
    assert response.status_code == 400
    batch.assert_not_awaited()
