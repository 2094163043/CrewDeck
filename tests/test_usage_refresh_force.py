"""用量配额强刷不被后台刷新或旧缓存截流的回归测试。"""
from __future__ import annotations

import asyncio
import time as _real_time
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import engine_accounts as ea, gateway_bridge as gb, http_routes, usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.swr import Snapshot


@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    """本组路由测试按内网免登模式运行，避免宿主环境密码模式干扰。"""
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


def test_force_starts_independent_refresh_and_old_task_cannot_overwrite():
    async def run():
        snap = Snapshot('force', 60)
        snap.value, snap.updated = 'old', _real_time.time() - 20
        bg_started, bg_release = asyncio.Event(), asyncio.Event()
        force_started, force_release = asyncio.Event(), asyncio.Event()

        async def bg_refresh():
            bg_started.set()
            await bg_release.wait()
            return 'background'

        async def force_refresh():
            force_started.set()
            await force_release.wait()
            return 'forced'

        initial = lambda: 'old'
        # 显式 legacy SWR 预热触发一笔 defer 的非强刷任务并让其保持在途。
        assert await snap.get(initial, bg_refresh, warm_after=15, auto_refresh=True) == 'old'
        await asyncio.wait_for(bg_started.wait(), 1)
        # 强刷不得复用该非强刷任务，而是另起一笔真正强刷。
        forced = asyncio.create_task(snap.get(initial, force_refresh, force=True))
        await asyncio.wait_for(force_started.wait(), 1)
        force_release.set()
        assert await asyncio.wait_for(forced, 1) == 'forced'
        assert snap.value == 'forced'
        # 迟到的非强刷任务不得覆盖较新的强刷写回结果。
        bg_release.set()
        await asyncio.sleep(0.05)
        assert snap.value == 'forced'

    asyncio.run(run())


def test_concurrent_force_requests_share_single_flight():
    async def run():
        snap = Snapshot('single', 60)
        snap.value, snap.updated = 'old', _real_time.time()
        started, release = asyncio.Event(), asyncio.Event()
        calls: list[int] = []

        async def refresh():
            calls.append(1)
            started.set()
            await release.wait()
            return 'fresh'

        first = asyncio.create_task(snap.get(lambda: 'old', refresh, force=True))
        await asyncio.wait_for(started.wait(), 1)
        second = asyncio.create_task(snap.get(lambda: 'old', refresh, force=True))
        await asyncio.sleep(0)
        assert len(calls) == 1
        release.set()
        assert await asyncio.wait_for(first, 1) == 'fresh'
        assert await asyncio.wait_for(second, 1) == 'fresh'
        assert len(calls) == 1

    asyncio.run(run())


class _OffsetTime:
    """只替换 http_routes 模块内的 time 引用，用于令多账号缓存进入可后台刷新区间。"""

    def __init__(self, offset: float = 0.0) -> None:
        self.offset = offset

    def monotonic(self) -> float:
        return _real_time.monotonic() + self.offset

    def __getattr__(self, name):
        return getattr(_real_time, name)


@pytest.fixture
def hub(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'db')
    # 显式创建两个命名账号，避免测试依赖宿主机默认 AGY HOME 的登录态。
    ea.change(db, 'agy', name='第一号')
    other = ea.change(db, 'agy', name='第二号')['items'][-1]['id']
    ea.change(db, 'agy', activate=other)
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, ThreadRunManager(db, router))
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(gb, 'usage_gateways_snapshot', AsyncMock(return_value={}))
    fake_time = _OffsetTime()
    monkeypatch.setattr(http_routes, 'time', fake_time)
    yield app, db, fake_time
    db.close()


def _cards(db: HubDatabase, stamp: int) -> list[dict]:
    group = ea.accounts(db, 'agy')
    return [
        dict(engine='agy', account_id=str(item['id']), account_label=str(item.get('name') or item['id']),
             is_active=str(item['id']) == group['active'], updated_at=stamp, logged_in=True, windows=[],
             token_usage=None, cooldowns=[], rate_limited=False)
        for item in group['items']
    ]


def test_force_summary_not_cut_off_by_background_multi_refresh(hub, monkeypatch):
    app, db, fake_time = hub
    old_cards = _cards(db, 1)
    force_cards = _cards(db, 2)
    force_started, force_release = asyncio.Event(), asyncio.Event()
    calls: list[bool] = []

    async def inspect(self, engine, force=False, *, live_agy=False):
        calls.append(bool(force))
        if force:
            force_started.set()
            await force_release.wait()
            return [dict(card) for card in force_cards]
        return [dict(card) for card in old_cards]

    monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts', inspect)
    all_quotas = AsyncMock(return_value=[dict(engine='agy', updated_at=0, windows=[])])
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', all_quotas)

    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
            warm = (await client.get('/api/engine-accounts/agy/quotas')).raise_for_status().json()
            assert warm['accounts'] == old_cards
            assert calls == [False]
            # 缓存过期后非强刷汇总仍只读旧快照，不自动触发任何后台多账号刷新。
            fake_time.offset = 61.0
            stale = (await client.get('/api/usage/summary?force_quota=false')).raise_for_status().json()
            assert stale['quotas'][0]['accounts_quotas'] == old_cards
            assert calls == [False]
            # 手动强刷同步拉取最新结果并写回缓存。
            forced = asyncio.create_task(client.get('/api/usage/summary?force_quota=true'))
            await asyncio.wait_for(force_started.wait(), 2)
            force_release.set()
            body = (await asyncio.wait_for(forced, 2)).raise_for_status().json()
            assert body['quotas'][0]['accounts_quotas'] == force_cards
            cached = (await client.get('/api/engine-accounts/agy/quotas')).raise_for_status().json()
            assert cached['accounts'] == force_cards
            assert calls == [False, True]
            assert all_quotas.await_args.kwargs['force'] is True
        await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_force_summary_bypasses_background_warm_and_newer_force_wins(monkeypatch, tmp_path):
    """真实 get_all_quotas/Snapshot 链路：普通读取不自动预热，强刷仍绕过在途普通任务。"""
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    app = build_api_app(db, router, runner)
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(gb, 'usage_gateways_snapshot', AsyncMock(return_value={}))
    # 只把 AGY 探测替换为轻量返回值，避免真实远端请求。
    monkeypatch.setattr(usage_core.QuotaInspector, '_inspect_agy_quota',
                        AsyncMock(return_value=dict(engine='agy', updated_at=10, windows=[])))

    inspector = runner.quota_inspector
    snap = ea.snapshot(inspector, 'snapshot', 'quotas', 60)
    snap.value = [dict(engine='workbuddy', updated_at=1, windows=[])]
    snap.updated = _real_time.time() - 20
    snap._has_snapshot = True

    warm_started, warm_release = asyncio.Event(), asyncio.Event()
    calls: list[bool] = []

    async def refresh_quotas(self, force):
        calls.append(force)
        if not force:
            warm_started.set()
            await warm_release.wait()
            return [dict(engine='workbuddy', updated_at=1, windows=[])]
        return [dict(engine='workbuddy', updated_at=2, windows=[])]

    monkeypatch.setattr(usage_core.QuotaInspector, '_refresh_quotas', refresh_quotas)

    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
            # 非强刷汇总只读缓存，绝不自动触发后台预热。
            (await client.get('/api/usage/summary?force_quota=false')).raise_for_status()
            assert calls == []
            assert snap.task is None

            # 显式 legacy SWR 调用制造一笔在途普通预热任务，强刷必须绕过它。
            warm_task = asyncio.create_task(
                snap.get(lambda: snap.value, lambda: refresh_quotas(inspector, False),
                         warm_after=15, auto_refresh=True))
            await asyncio.wait_for(warm_started.wait(), 2)
            forced = asyncio.create_task(client.get('/api/usage/summary?force_quota=true'))
            body = (await asyncio.wait_for(forced, 2)).raise_for_status().json()
            assert calls == [False, True]
            new_card = next(card for card in body['quotas'] if card['engine'] == 'workbuddy')
            assert new_card['updated_at'] == 2
            # 后完成的非强刷预热不得回盖已写回的强刷结果。
            warm_release.set()
            await asyncio.wait_for(warm_task, 2)
            await asyncio.sleep(0.05)
            assert snap.value[0]['updated_at'] == 2
        await app.state.stop_quota_prefetch()

    asyncio.run(run())
    db.close()


def test_agy_force_live_refresh_ignores_failure_cooldown(monkeypatch, tmp_path):
    """账号处于失败冷却期时，手动强刷仍必须真实执行 AGY 实时探测。"""
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'db')
    inspector = usage_core.QuotaInspector(LocalExitProxyRouter(), db)
    account = ea.active(db, 'agy')
    inspector._agy_query_failed_at[account] = usage_core.time.monotonic()
    monkeypatch.setattr(inspector, '_engine_installed', lambda _engine: True)
    monkeypatch.setattr(usage_core, 'has_local_auth', lambda *_args: True)
    bound = AsyncMock(return_value={
        'ok': True,
        'quota': {'engine': 'agy', 'logged_in': True, 'updated_at': 123, 'windows': []},
    })
    monkeypatch.setattr(inspector, '_query_agy_quota_bound', bound)

    cards = asyncio.run(inspector.inspect_engine_accounts('agy', force=True, live_agy=True))

    bound.assert_awaited_once()
    assert cards[0]['account_id'] == account and cards[0]['updated_at'] == 123
    db.close()
