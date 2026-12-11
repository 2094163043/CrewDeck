"""副屏监工 HTTP 薄接线端到端回归（真实 build_api_app，tmp_path 隔离数据库）。

覆盖四条链路（不导入 app.py，绝不触碰生产 data/hub.db）：
1. GET /monitor 在 SPA catch-all 之前命中，返回真实 monitor.html；
2. GET /monitor?view=orbit 同样返回真实 monitor.html；
3. GET /api/monitor/snapshot 通过真实应用聚合，顶层契约键齐全；
4. tailnet_and_csrf_guard 中间件对副屏只读上下文（请求头 / Referer / Query /
   lock_device Cookie）的写操作返回 403 monitor_readonly，且主站正常写零误伤。
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.monitor_routes import MONITOR_RO_COOKIE

# 与生产一致的回环地址与管理员节点头：绕过鉴权，专注验证业务接线。
HEADERS = {'X-Real-IP': "100." + "125.125.108", 'X-TailAI-Admin-Node': '1'}


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """装配真实 db/runner 与 build_api_app；数据库落在 tmp_path。"""
    # 隔离局域网只读开关，防止宿主环境串扰用例。
    monkeypatch.delenv('TAILAI_MONITOR_READONLY_LAN', raising=False)
    db = HubDatabase(tmp_path / 'hub.db')
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    app = build_api_app(db, router, runner)
    with TestClient(app, client=('127.0.0.1', 50000), headers=HEADERS) as client:
        yield SimpleNamespace(db=db, app=app, client=client)
    db.close()


# ===================== /monitor 页面优先于 SPA catch-all =====================

def test_monitor_page_served_before_spa_catchall(hub):
    """GET /monitor 返回真实 monitor.html，而非被 SPA 兜底吞回 index.html。"""
    resp = hub.client.get('/monitor')
    assert resp.status_code == 200, resp.text
    assert 'text/html' in resp.headers['content-type']
    assert 'CrewDeck 副屏监工' in resp.text
    assert 'monitor.js?v=' in resp.text


def test_monitor_page_with_view_orbit(hub):
    """GET /monitor?view=orbit 同样返回真实 monitor.html。"""
    resp = hub.client.get('/monitor', params={'view': 'orbit'})
    assert resp.status_code == 200, resp.text
    assert 'CrewDeck 副屏监工' in resp.text
    assert 'monitor.js?v=' in resp.text


# ===================== 快照接口真实应用级聚合 =====================

def test_monitor_snapshot_contract(hub):
    """GET /api/monitor/snapshot 返回 200 / ok=True，顶层契约键齐全且透出真实线程。"""
    client, db = hub.client, hub.db
    db.create_thread(title='副屏快照探针')
    resp = client.get('/api/monitor/snapshot')
    assert resp.status_code == 200, resp.text
    assert resp.headers['cache-control'] == 'no-store'
    data = resp.json()
    assert data['ok'] is True
    for key in ('summary', 'active_threads', 'relays', 'alerts', 'quotas',
                'recent_events', 'orbit'):
        assert key in data, f'缺少顶层字段 {key}'
    # 真实线程经 threads_snapshot 薄接入出现在活跃列表（零 TypeError 即通过）。
    assert any(t.get('title') == '副屏快照探针' for t in data['active_threads'])


# ===================== 只读守卫经真实中间件拦截写操作 =====================

@pytest.mark.parametrize('extra_headers,query', [
    ({'X-TailAI-Monitor-Readonly': '1'}, ''),
    ({'Referer': 'http://127.0.0.1/monitor'}, ''),
    ({}, 'readonly=1'),
])
def test_monitor_readonly_marks_block_write(hub, extra_headers, query):
    """请求头 / Referer / Query 三类只读标记：POST /api/threads 返回 403 monitor_readonly。"""
    resp = hub.client.post(f'/api/threads?{query}' if query else '/api/threads',
                           json={'title': '只读探针'},
                           headers={**HEADERS, **extra_headers})
    assert resp.status_code == 403, resp.text
    payload = resp.json()
    assert payload['error'] == 'monitor_readonly'
    assert payload['ok'] is False


def test_monitor_readonly_cookie_via_lock_device_blocks_write(hub):
    """GET /monitor?lock_device=1 种下只读 Cookie 后，写请求被真实中间件拦截。"""
    client = hub.client
    page = client.get('/monitor', params={'lock_device': '1'})
    assert page.status_code == 200
    assert MONITOR_RO_COOKIE in page.headers.get('set-cookie', '')
    resp = client.post('/api/threads', json={'title': '锁定设备写探针'})
    assert resp.status_code == 403, resp.text
    assert resp.json()['error'] == 'monitor_readonly'


# ===================== 主站正常写零误伤 =====================

def test_main_site_write_not_blocked(hub):
    """去掉只读标记后（主站 Referer '/'），POST /api/threads 正常 200 建会话。"""
    resp = hub.client.post('/api/threads', json={'title': '主站写探针'},
                           headers={**HEADERS, 'Referer': 'http://127.0.0.1/'})
    assert resp.status_code == 200, resp.text
    assert resp.json()['thread']['id']
    # 落库确证：写操作真实生效，未被守卫以任何形式拦截。
    assert hub.db.get_thread(resp.json()['thread']['id'])['title'] == '主站写探针'


def test_plain_write_without_marks_not_blocked(hub):
    """无任何只读标记的普通 POST 同样不触发 monitor_readonly 403。"""
    resp = hub.client.post('/api/threads', json={'title': '普通写探针'})
    assert resp.status_code == 200, resp.text
    assert resp.json()['thread']['id']
