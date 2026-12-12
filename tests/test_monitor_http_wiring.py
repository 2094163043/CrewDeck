"""副屏监工 HTTP 薄接线端到端回归（真实 build_api_app，tmp_path 隔离数据库）。

覆盖四条链路（不导入 app.py，绝不触碰生产 data/hub.db）：
1. GET /monitor 在 SPA catch-all 之前命中，返回真实 monitor.html；
2. GET /monitor?view=orbit 同样返回真实 monitor.html；
3. GET /api/monitor/snapshot 通过真实应用聚合，顶层契约键齐全；
4. tailnet_and_csrf_guard 中间件对副屏只读上下文（请求头 / Referer / Query /
   lock_device Cookie）的写操作返回 403 monitor_readonly，且主站正常写零误伤。
"""
from __future__ import annotations

import inspect
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli
from modules import http_routes, usage_core
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.monitor_routes import MONITOR_RO_COOKIE

# 与生产一致的回环地址与管理员节点头：绕过鉴权，专注验证业务接线。
HEADERS = {'X-Real-IP': "100." + "64.0.9", 'X-TailAI-Admin-Node': '1'}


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
    probe = next(t for t in data['active_threads'] if t.get('title') == '副屏快照探针')
    assert probe['is_live'] is False
    assert probe['last_started_at'] == 0
    assert probe['last_done_at'] == 0
    assert probe['last_duration_ms'] == 0
    assert probe['elapsed_sec'] == 0
    assert probe['updated_at'] > 0
    assert isinstance(data['recent_events'], list)
    assert data['orbit']['core']['state'] in ('active', 'alert', 'idle')
    # 动态星系与旧星盘契约并存；真实空库也不输出未登录占位主星。
    orbit = data['orbit']
    assert {'core', 'workers', 'relay_links', 'sentinels', 'planets', 'satellites', 'streams'} <= set(orbit)
    assert len(orbit['planets']) <= 6
    assert isinstance(orbit['satellites'], list) and isinstance(orbit['streams'], list)
    for planet in orbit['planets']:
        assert {'id', 'engine', 'label', 'short_label', 'state', 'active_threads',
                'running_subagents', 'recent_returns', 'alert_count', 'quota_pct',
                'quota_level', 'account_count', 'role_hint', 'models'} <= set(planet)
        assert planet['id'] == f"planet:{planet['engine']}"
        assert planet['quota_level'] in ('ok', 'warn', 'low', 'none')
    approval_sentinel = data['orbit']['sentinels'][2]
    assert approval_sentinel['count'] == data['summary']['pending_approvals'] + data['summary']['needs_confirm']
    assert approval_sentinel['alert'] == (approval_sentinel['count'] > 0)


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


# ===================== 多账号只读缓存薄接线 =====================

def _capture_monitor_wiring(monkeypatch, tmp_path):
    captured = {}
    real_register = http_routes.register_monitor_routes

    def capture(app, **kwargs):
        captured.update(kwargs)
        return real_register(app, **kwargs)

    monkeypatch.setattr(http_routes, 'register_monitor_routes', capture)
    db = HubDatabase(tmp_path / 'wiring.db')
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    app = http_routes.build_api_app(db, router, runner)
    db.close()
    return app, captured['multi_account_quotas_fn']


def test_real_app_passes_optional_multi_account_reader(monkeypatch, tmp_path):
    app, reader = _capture_monitor_wiring(monkeypatch, tmp_path)
    assert inspect.iscoroutinefunction(reader)
    assert any(route.path == '/api/monitor/snapshot' for route in app.routes)
    variables = inspect.getclosurevars(reader)
    for name in ('multi_account_quotas_cache', 'multi_account_bg_tasks',
                 'account_quota_key', '_schedule_bg_multi_refresh'):
        assert name in variables.nonlocals
    assert variables.globals['ea'] is http_routes.ea
    scheduler = variables.nonlocals['_schedule_bg_multi_refresh']
    assert 'fetch_account_quotas' in inspect.getclosurevars(scheduler).nonlocals


def test_monitor_reader_swr_and_cold_shield_are_readonly(monkeypatch, tmp_path):
    import asyncio
    import anyio

    _, reader = _capture_monitor_wiring(monkeypatch, tmp_path)
    cells = {name: cell for name, cell in zip(reader.__code__.co_freevars, reader.__closure__)}
    scheduler = inspect.getclosurevars(reader).nonlocals['_schedule_bg_multi_refresh']
    job_cells = {name: cell for name, cell in zip(scheduler.__code__.co_freevars, scheduler.__closure__)}
    calls = []
    group = {'active': 'a', 'items': [{'id': 'a', 'name': '主号'}, {'id': 'b', 'name': '备号'}]}
    monkeypatch.setattr(http_routes.ea, 'accounts', lambda db, engine: group)
    cells['control'].cell_contents = SimpleNamespace(draining=False)
    cache, tasks = {}, {}
    cells['multi_account_quotas_cache'].cell_contents = cache
    cells['multi_account_bg_tasks'].cell_contents = tasks
    job_cells['quota_prefetch_tasks'].cell_contents = set()
    key = ('workbuddy', (('a', '主号'), ('b', '备号')), 'a')

    async def run():
        started = asyncio.Event()
        release = asyncio.Event()

        async def fake_inspect(engine, force=False, *, live_agy=False):
            calls.append((engine, force, live_agy))
            started.set()
            await release.wait()
            return [{'account_label': '主号', 'logged_in': True}]

        # 保留真实 fetch_account_quotas，验证其优先级/版本守卫与缓存写入。
        fetch_fn = inspect.getclosurevars(scheduler).nonlocals['fetch_account_quotas']
        fetch_cells = {name: cell for name, cell in zip(fetch_fn.__code__.co_freevars, fetch_fn.__closure__)}
        fetch_cells['quota_inspector'].cell_contents = SimpleNamespace(
            inspect_engine_accounts=fake_inspect,
        )
        original_wait_for = asyncio.wait_for

        async def short_wait_for(awaitable, timeout):
            return await original_wait_for(awaitable, timeout=0.02)

        monkeypatch.setattr(http_routes.asyncio, 'wait_for', short_wait_for)
        assert await reader('workbuddy') == []  # 冷缓存超时
        await started.wait()
        assert key in tasks and not tasks[key].done()  # 后台任务未被取消
        release.set()
        await tasks[key]
        assert cache[key][1] == [{'account_label': '主号', 'logged_in': True}]
        monkeypatch.setattr(http_routes.asyncio, 'wait_for', original_wait_for)
        fresh = await reader('workbuddy')
        assert fresh == [{'account_label': '主号', 'logged_in': True}]
        assert fresh is not cache[key][1]
        assert len(calls) == 1

        # 陈旧缓存立即返回旧列表，并仅调度一次普通后台刷新。
        release.clear()
        started.clear()
        cache[key] = (time.monotonic() - 61, [{'account_label': '旧值'}])
        stale = await reader('workbuddy')
        assert stale == [{'account_label': '旧值'}]
        await started.wait()
        await reader('workbuddy')
        assert len(calls) == 2
        release.set()
        await tasks[key]
        assert calls == [('workbuddy', False, False), ('workbuddy', False, False)]

    anyio.run(run)


def test_real_monitor_snapshot_uses_pool_cache_without_live_refresh(hub, monkeypatch):
    group = {'active': 'a', 'items': [{'id': 'a', 'name': '主号'}, {'id': 'b', 'name': '备号'}]}
    real_accounts = http_routes.ea.accounts

    def accounts(db, engine):
        return group if engine == 'workbuddy' else real_accounts(db, engine)

    async def get_all_quotas(self, force=False, **kwargs):
        assert force is False
        return [{'engine': 'workbuddy', 'name': 'WorkBuddy', 'logged_in': True,
                 'account': 'main@example.com', 'windows': []}]

    fetch_calls = []

    async def inspect_accounts(self, engine, force=False, *, live_agy=False):
        fetch_calls.append((force, live_agy))
        return [
            {'engine': engine, 'account_label': '主号', 'is_active': True, 'logged_in': True,
             'credits_total': 60, 'credits_capacity': 1000, 'windows': []},
            {'engine': engine, 'account_label': '备号', 'is_active': False, 'logged_in': True,
             'credits_total': 1000, 'credits_capacity': 1000, 'windows': []},
        ]

    monkeypatch.setattr(http_routes.ea, 'accounts', accounts)
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', get_all_quotas)
    monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts', inspect_accounts)
    response = hub.client.get('/api/monitor/snapshot')
    assert response.status_code == 200, response.text
    card = response.json()['quotas'][0]
    assert card['account_count'] == 2
    assert card['pool_remaining_pct'] == 53
    assert card['pool_summary'] == '活跃 主号 · 共剩 1,060 积分'
    assert fetch_calls == [(False, False)]
    planet = next(p for p in response.json()['orbit']['planets'] if p['engine'] == 'workbuddy')
    assert planet['quota_pct'] == 53 and planet['quota_level'] == 'ok'
    assert planet['account_count'] == 2 and planet['models'] == []
