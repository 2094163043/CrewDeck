"""验证跨端界面偏好的实时同步、字典型偏好浅合并与蓝绿跨槽推送。"""
import asyncio

import pytest
from fastapi.testclient import TestClient

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """构建共享同一数据库的应用，模拟多个浏览器端连接同一个 Hub 槽。"""
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
    db_path = tmp_path / 'ui-prefs-multisync.db'
    db = HubDatabase(db_path)
    router = LocalExitProxyRouter(host='127.0.0.1', port=0)
    runner = ThreadRunManager(db, router)

    async def empty(*args, **kwargs):
        return []

    monkeypatch.setattr(runner, 'inspect_engines_status', empty)
    monkeypatch.setattr(router, 'list_exits_with_status', empty)
    app = build_api_app(db, router, runner)
    with TestClient(app, client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': '100.127.255.255'}) as client:
        yield dict(client=client, db=db, runner=runner, app=app, db_path=db_path)
    db.close()


def test_two_clients_receive_full_prefs(hub):
    """一端写入偏好后，所有订阅 /ws/events 的客户端都收到完整且一致的快照。"""
    client = hub['client']
    with client.websocket_connect('/ws/events') as first, \
            client.websocket_connect('/ws/events') as second:
        assert first.receive_json()['type'] == 'events_snapshot'
        assert second.receive_json()['type'] == 'events_snapshot'
        patch = {
            'default_subagent': 'workbuddy',
            'default_subagent_model': 'gpt-5.4',
            'default_subagent_effort': 'high',
            'default_subagent_account': '主账号',
        }
        response = client.post('/api/ui-prefs', json=patch)
        assert response.status_code == 200, response.text
        expected = response.json()['ui_prefs']
        assert expected['default_subagent'] == 'workbuddy'
        assert expected['default_subagent_model'] == 'gpt-5.4'
        assert expected['default_subagent_effort'] == 'high'
        assert expected['default_subagent_account'] == '主账号'
        for socket in (first, second):
            event = socket.receive_json()
            assert event['type'] == 'ui_prefs_updated'
            # 广播载荷必须与写入结果完全一致，避免另一端口径不同步。
            assert event['ui_prefs'] == expected


def test_duplicate_submission_not_broadcast(hub):
    """重复提交完全相同的偏好值不会产生冗余广播。"""
    client, runner = hub['client'], hub['runner']
    with client.websocket_connect('/ws/events') as socket:
        assert socket.receive_json()['type'] == 'events_snapshot'
        payload = {'default_subagent': 'codex', 'default_subagent_model': 'gpt-5.4'}
        assert client.post('/api/ui-prefs', json=payload).status_code == 200
        assert socket.receive_json()['type'] == 'ui_prefs_updated'
        # 第二次提交相同值：不应再广播。
        assert client.post('/api/ui-prefs', json=payload).status_code == 200
        # 注入哨兵事件；若重复提交产生广播，哨兵之前会先收到多余事件。
        client.portal.call(runner.broadcast_global, {'type': 'test_marker'})
        assert socket.receive_json() == {'type': 'test_marker'}


def test_incremental_patch_keeps_existing_fields(hub):
    """增量提交无关字段不会覆盖已有默认子代理与引擎偏好。"""
    client, db = hub['client'], hub['db']
    base = {
        'default_subagent': 'workbuddy',
        'subagent_models': {'workbuddy': {'model': 'wb-1', 'effort': 'high'}},
    }
    assert client.post('/api/ui-prefs', json=base).json()['ui_prefs']['default_subagent'] == 'workbuddy'
    saved = client.post('/api/ui-prefs', json={'last_engine': 'codex', 'hide_thinking': True}).json()['ui_prefs']
    assert saved['default_subagent'] == 'workbuddy'
    assert saved['subagent_models'] == {'workbuddy': {'model': 'wb-1', 'effort': 'high'}}
    assert saved['last_engine'] == 'codex'
    assert saved['hide_thinking'] is True
    assert db.get_setting('ui_prefs') == saved


def test_shallow_merge_preserves_engine_entries(hub):
    """两端分别提交不同引擎时，后端按键浅合并保留全部历史条目。"""
    client, db = hub['client'], hub['db']
    first = client.post('/api/ui-prefs', json={
        'subagent_models': {'workbuddy': {'model': 'wb-1', 'effort': 'high'}},
        'engine_models': {'workbuddy': {'model': 'wb-main', 'effort': 'low'}},
    }).json()['ui_prefs']
    assert set(first['subagent_models']) == {'workbuddy'}
    assert set(first['engine_models']) == {'workbuddy'}

    second = client.post('/api/ui-prefs', json={
        'subagent_models': {'codex': {'model': 'gpt-5.4', 'effort': 'xhigh'}},
        'engine_models': {'codex': {'model': 'gpt-5.4', 'effort': 'medium'}},
    }).json()['ui_prefs']
    # 两个引擎条目同时存在，未被后一次提交覆盖。
    assert set(second['subagent_models']) == {'workbuddy', 'codex'}
    assert second['subagent_models']['workbuddy'] == {'model': 'wb-1', 'effort': 'high'}
    assert second['subagent_models']['codex'] == {'model': 'gpt-5.4', 'effort': 'xhigh'}
    assert set(second['engine_models']) == {'workbuddy', 'codex'}
    assert second['engine_models']['workbuddy'] == {'model': 'wb-main', 'effort': 'low'}
    assert second['engine_models']['codex'] == {'model': 'gpt-5.4', 'effort': 'medium'}
    assert db.get_setting('ui_prefs') == second


def test_drain_broadcasts_peer_ui_prefs_change(hub):
    """跨进程/跨槽写入偏好后，排空轮询检测版本变化并原样保留 events_snapshot 结构。"""
    client, db, runner, app, db_path = (hub['client'], hub['db'], hub['runner'],
                                        hub['app'], hub['db_path'])
    with client.websocket_connect('/ws/events') as socket:
        assert socket.receive_json()['type'] == 'events_snapshot'
        # 手动启动维护轮询，模拟蓝绿槽运行时的常驻任务。
        client.portal.call(lambda: app.state.drain.start(
            db, app.state.threads_snapshot, app.state.ui_prefs_snapshot))
        # 另一个独立 SQLite 连接写入，等价于另一槽或另一进程更新偏好。
        peer = HubDatabase(db_path)
        try:
            peer.set_setting('ui_prefs', {'default_subagent': 'workbuddy', 'last_engine': 'codex'})
        finally:
            peer.close()
        # 维护循环每秒轮询一次，等待其完成检测与广播。
        client.portal.call(asyncio.sleep, 2.5)
        snapshot_event = socket.receive_json()
        assert snapshot_event['type'] == 'events_snapshot'
        # 原有事件快照载荷结构保持不变。
        assert set(snapshot_event) == {'type', 'threads', 'context_windows', 'version'}
        prefs_event = socket.receive_json()
        assert prefs_event == {
            'type': 'ui_prefs_updated',
            'ui_prefs': {'default_subagent': 'workbuddy', 'last_engine': 'codex'},
        }
        # 停止维护任务，避免测试收尾阶段残留轮询。
        client.portal.call(app.state.drain.maintenance.cancel)


def test_events_handshake_known_version_is_unchanged(hub):
    """命中 unchanged=True 时握手仍只返回三个固定字段。"""
    client = hub['client']
    version = client.get('/api/bootstrap').json()['threads_version']
    with client.websocket_connect('/ws/events?known_version=' + version) as socket:
        assert socket.receive_json() == {'type': 'events_snapshot', 'unchanged': True, 'version': version}
