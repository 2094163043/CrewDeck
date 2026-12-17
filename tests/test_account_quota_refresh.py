import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import engine_accounts as ea, gateway_bridge as gb, usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    """本组路由测试按内网免登模式运行，避免宿主环境密码模式干扰。"""
    monkeypatch.setenv("HUB_ACCESS_MODE", "private")


def test_agy_accounts_live_and_snapshot(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    db = HubDatabase(tmp_path / "db")
    offline = ea.change(db, "agy", name="未登录")["items"][-1]["id"]
    failed = ea.change(db, "agy", name="探测超时")["items"][-1]["id"]
    q = usage_core.QuotaInspector(None, db)
    caught = []
    monkeypatch.setattr(usage_core, "has_local_auth", lambda home, engine: home.name != offline)

    async def live():
        account = ea.active(db, "agy")
        caught.append(account)
        await asyncio.sleep(0)
        if account == failed:
            raise TimeoutError
        return {"quota": dict(engine="agy", logged_in=True, updated_at=123, windows=[])}

    monkeypatch.setattr(q, "_query_agy_quota_bound", live)
    asyncio.run(q.inspect_engine_accounts("agy", force=True))
    assert not caught
    cards = asyncio.run(q.inspect_engine_accounts("agy", force=True, live_agy=True))
    assert set(caught) == {"default", failed}
    assert cards[0]["is_active"] and cards[0]["updated_at"] == 123
    assert not cards[1]["logged_in"]
    assert cards[2]["stale"] and "超时" in cards[2]["error"]
    db.close()


def test_account_force_wins_over_old_request_and_reopen(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    db = HubDatabase(tmp_path / "db")
    ea.change(db, "agy", name="备用")
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, ThreadRunManager(db, router))
    calls = []

    async def run():
        started, release = asyncio.Event(), asyncio.Event()

        async def inspect(self, engine, force=False, *, live_agy=False):
            calls.append((force, live_agy))
            if not force and not started.is_set():
                started.set()
                await release.wait()
            return [dict(engine=engine, is_active=True, updated_at=2 if live_agy else 1,
                         logged_in=True, windows=[])]

        monkeypatch.setattr(usage_core.QuotaInspector, "inspect_engine_accounts", inspect)
        monkeypatch.setattr(usage_core.QuotaInspector, "get_all_quotas", AsyncMock(return_value=[dict(engine="agy", windows=[])]))
        monkeypatch.setattr(router, "list_exits_with_status", AsyncMock(return_value=[]))
        monkeypatch.setattr(gb, "usage_gateways_snapshot", AsyncMock(return_value={}))
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50001))
        async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
            path = "/api/engine-accounts/agy/quotas"
            old = asyncio.create_task(client.get(path))
            await asyncio.wait_for(started.wait(), 2)
            live = (await client.get(path + "?force=1")).raise_for_status().json()
            release.set()
            assert (await old).json()["accounts"] == live["accounts"]
            summary = (await client.get("/api/usage/summary")).raise_for_status().json()
            assert summary["quotas"][0]["accounts_quotas"] == live["accounts"]
            assert summary["quotas"][0]["updated_at"] == 2
            assert calls == [(False, False), (True, True)]
            await client.get("/api/usage/summary?force_quota=true")
            assert calls[-1] == (True, False)

    asyncio.run(run())
    db.close()


def test_workbuddy_detail_uses_remaining_cycle_and_first_valid_expiry(monkeypatch):
    monkeypatch.setattr(usage_core.time, "time", lambda: 1796083200)
    groups = [dict(Name="奖励", Kind="benefit", Total=100, Remain=25)]
    item = dict(PackageName="签到", GroupName="奖励", CycleCapacityRemainPrecise="12.5",
                CycleEndTime="2026-12-31 23:59:59", DeductionEndTime=2056619527000)
    rows = [item, dict(item, CycleEndTime="2026-12-22 08:00:00"),
            dict(item, CycleCapacityRemainPrecise=0, CapacityRemainPrecise=500),
            dict(item, CycleEndTime="2020-01-01"), dict(item, CycleEndTime="", ResetTime="2040-01-01")]
    detail = {"data": {"Response": {"Data": {"Accounts": rows}}}}
    q = usage_core.parse_workbuddy_resource_summary({"CreditGroups": groups}, detail)
    assert q["nearest_expire_at_iso"] == q["windows"][0]["expires_at_iso"] == "2026-12-22T00:00:00Z"
    assert [x["remain"] for x in q["credit_expiries"]] == [12.5, 12.5]
    assert q["credit_expiries"][1]["expires_at_iso"] == "2026-12-31T15:59:59Z"
    assert not q["windows"][0]["reset_at_iso"]


@pytest.fixture
def agy_app(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    db = HubDatabase(tmp_path / "db")
    other = ea.change(db, "agy", name="活跃的第二号")["items"][-1]["id"]
    ea.change(db, "agy", activate=other)
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    app = build_api_app(db, router, runner)
    monkeypatch.setattr(router, "list_exits_with_status", AsyncMock(return_value=[]))
    monkeypatch.setattr(gb, "usage_gateways_snapshot", AsyncMock(return_value={}))
    monkeypatch.setattr(usage_core.QuotaInspector, "query_agy_quota_now", AsyncMock(return_value={"ok": True}))
    cards = [dict(engine="agy", account_id=account, is_active=account == other,
                  updated_at=10, logged_in=True, windows=[]) for account in ("default", other)]
    yield app, runner, cards
    db.close()


@pytest.mark.parametrize("cached", [False, True])
def test_summary_invalidation_retains_only_actual_multi_results(agy_app, monkeypatch, cached):
    app, _, cards = agy_app

    async def run():
        waiting, release, inspected = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def all_cards(*args, **kwargs):
            waiting.set()
            await release.wait()
            return [dict(engine="agy", updated_at=10, windows=[])]

        async def accounts(*args, **kwargs):
            inspected.set()
            return cards

        monkeypatch.setattr(usage_core.QuotaInspector, "get_all_quotas", all_cards)
        monkeypatch.setattr(usage_core.QuotaInspector, "inspect_engine_accounts", accounts)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            if cached:
                (await client.get("/api/engine-accounts/agy/quotas")).raise_for_status()
            response = asyncio.create_task(client.get("/api/usage/summary"))
            await asyncio.wait_for(asyncio.gather(waiting.wait(), inspected.wait()), 2)
            (await client.post("/api/usage/agy-query")).raise_for_status()
            release.set()
            q = (await response).raise_for_status().json()["quotas"][0]
            assert q["account_count"] == 2
            assert q["active_account_id"] == cards[1]["account_id"]
            assert q["accounts_quotas"] == ([] if cached else [
                dict(card, token_usage=None, cooldowns=[], rate_limited=False) for card in cards
            ])

    asyncio.run(run())


def test_agy_prefetch_invalidates_accounts_and_newer_main_card_wins(agy_app, monkeypatch):
    app, runner, cards = agy_app
    inspect = AsyncMock(return_value=cards)
    monkeypatch.setattr(usage_core.QuotaInspector, "inspect_engine_accounts", inspect)
    monkeypatch.setattr(usage_core.QuotaInspector, "get_all_quotas", AsyncMock(return_value=[
        dict(engine="agy", updated_at=20, windows=[{"window":"5h","used_pct":3}])]))
    monkeypatch.setattr(usage_core.QuotaInspector, "agy_refresh_due", lambda *args, **kwargs: True)

    async def run():
        done = asyncio.Event()
        monkeypatch.setattr(runner, "broadcast_global", lambda message: done.set())
        runner.on_turn_done_hook = app.state.schedule_quota_prefetch
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            (await client.get("/api/engine-accounts/agy/quotas")).raise_for_status()
            q = (await client.get("/api/usage/summary")).raise_for_status().json()["quotas"][0]
            assert inspect.await_count == 1
            assert q["updated_at"] == q["accounts_quotas"][1]["updated_at"] == 20
            assert q["windows"] == q["accounts_quotas"][1]["windows"]
            assert q["accounts_quotas"][0]["updated_at"] == 10
            runner.on_turn_done_hook("agy", None)
            await asyncio.wait_for(done.wait(), 2)
            (await client.get("/api/usage/summary")).raise_for_status()
            assert inspect.await_count == 2
        await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_agy_refresh_due_uses_account_level_thirty_second_failure_cooldown(monkeypatch, tmp_path):
    """失败后 30 秒内不自动预刷，冷却按账号隔离且到期后恢复。"""
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    db = HubDatabase(tmp_path / "db")
    q = usage_core.QuotaInspector(None, db)
    default_account = ea.active(db, "agy")
    q._agy_query_failed_at[default_account] = usage_core.time.monotonic()

    assert q.agy_refresh_due(max_age=0) is False
    # 另一个账号的失败冷却不能误伤当前账号。
    other = ea.change(db, "agy", name="另一账号")["items"][-1]["id"]
    ea.change(db, "agy", activate=other)
    assert q.agy_refresh_due(max_age=0) is True
    # 切回失败账号并推进超过冷却时间后，自动预刷恢复。
    ea.change(db, "agy", activate=default_account)
    q._agy_query_failed_at[default_account] = usage_core.time.monotonic() - 31
    assert q.agy_refresh_due(max_age=0) is True
    db.close()
