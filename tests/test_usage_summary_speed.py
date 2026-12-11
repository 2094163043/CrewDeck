"""用量汇总与多账号配额缓存的并发优化回归测试。"""
from __future__ import annotations

import asyncio
import threading
import time as _real_time
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import engine_accounts as ea, gateway_bridge as gb, http_routes, usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


class _OffsetTime:
    """只替换 http_routes 模块内的 time 引用，给缓存时间戳加偏移而不影响事件循环计时。"""

    def __init__(self, offset: float = 0.0) -> None:
        self.offset = offset

    def monotonic(self) -> float:
        return _real_time.monotonic() + self.offset

    def __getattr__(self, name):
        return getattr(_real_time, name)


@pytest.fixture
def hub(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    db = HubDatabase(tmp_path / "db")
    other = ea.change(db, "agy", name="第二号")["items"][-1]["id"]
    ea.change(db, "agy", activate=other)
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    app = build_api_app(db, router, runner)
    monkeypatch.setattr(router, "list_exits_with_status", AsyncMock(return_value=[]))
    monkeypatch.setattr(gb, "usage_gateways_snapshot", AsyncMock(return_value={}))
    # 汇总接口的顶层额度卡固定为轻量返回值，避免真实探测干扰多账号缓存断言。
    monkeypatch.setattr(
        usage_core.QuotaInspector, "get_all_quotas",
        AsyncMock(return_value=[dict(engine="agy", updated_at=0, windows=[])]),
    )
    fake_time = _OffsetTime()
    monkeypatch.setattr(http_routes, "time", fake_time)
    yield app, db, fake_time
    db.close()


def _agy_cards(db: HubDatabase) -> list[dict]:
    group = ea.accounts(db, "agy")
    return [
        dict(engine="agy", account_id=str(item["id"]), account_label=str(item.get("name") or item["id"]),
             is_active=str(item["id"]) == group["active"], updated_at=1, logged_in=True, windows=[])
        for item in group["items"]
    ]


def test_summary_stale_cache_returns_without_blocking_and_single_flight(hub, monkeypatch):
    """缓存超过 60 秒后汇总请求立即返回旧快照，且只触发一次单飞后台刷新。"""
    app, db, fake_time = hub
    cards = _agy_cards(db)
    calls: list[dict] = []
    started, release = asyncio.Event(), asyncio.Event()
    state = {"block": False}

    async def inspect_accounts(*_args, **kwargs):
        calls.append(dict(kwargs))
        if state["block"]:
            started.set()
            await release.wait()
        return [dict(card) for card in cards]

    monkeypatch.setattr(usage_core.QuotaInspector, "inspect_engine_accounts", inspect_accounts)

    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
            warm = (await client.get("/api/engine-accounts/agy/quotas")).raise_for_status().json()
            assert len(calls) == 1

            # 把 http_routes 视角的单调时钟推后 61 秒，令缓存落入“过期但可用”的 SWR 区间。
            fake_time.offset = 61.0
            state["block"] = True
            first = await asyncio.wait_for(client.get("/api/usage/summary?force_quota=false"), 2)
            body = first.raise_for_status().json()["quotas"][0]
            # 后台刷新仍阻塞在远端探测时，汇总已返回旧快照。
            assert body["accounts_quotas"] == warm["accounts"]

            await asyncio.wait_for(started.wait(), 2)
            assert [call.get("force") for call in calls] == [False, False]

            # 第二次请求仍处于同一笔后台刷新窗口内，单飞防重不再新增探测。
            second = await asyncio.wait_for(client.get("/api/usage/summary?force_quota=false"), 2)
            assert second.raise_for_status().json()["quotas"][0]["accounts_quotas"] == warm["accounts"]
            assert len(calls) == 2

            release.set()
            await asyncio.sleep(0)
        await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_account_quotas_cache_hit_and_force_refetch(hub, monkeypatch):
    """非强刷命中多账号缓存不重复拉远端，force=true 仍强制探测。"""
    app, db, _fake_time = hub
    group = ea.accounts(db, "agy")
    calls: list[dict] = []

    async def inspect_accounts(*_args, **kwargs):
        calls.append(dict(kwargs))
        stamp = 2 if kwargs.get("force") else 1
        return [
            dict(engine="agy", account_id=str(item["id"]),
                 account_label=str(item.get("name") or item["id"]),
                 is_active=str(item["id"]) == group["active"], updated_at=stamp,
                 logged_in=True, windows=[])
            for item in group["items"]
        ]

    monkeypatch.setattr(usage_core.QuotaInspector, "inspect_engine_accounts", inspect_accounts)

    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
            first = (await client.get("/api/engine-accounts/agy/quotas")).raise_for_status().json()
            assert len(calls) == 1 and calls[0].get("force") is False

            second = (await client.get("/api/engine-accounts/agy/quotas")).raise_for_status().json()
            assert len(calls) == 1, "命中缓存时不应再次探测远端"
            assert second["accounts"] == first["accounts"]

            forced = (await client.get("/api/engine-accounts/agy/quotas?force=true")).raise_for_status().json()
            assert len(calls) == 2
            assert calls[1].get("force") is True and calls[1].get("live_agy") is True
            assert all(card["updated_at"] == 2 for card in forced["accounts"])
            assert forced["accounts"] != second["accounts"]
        await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_force_probe_dedup_for_active_workbuddy_account(monkeypatch, tmp_path):
    """并发强刷时，同一 WorkBuddy 活跃账号只发起一次真实远端探测。"""
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    db = HubDatabase(tmp_path / "db")
    ea.change(db, "workbuddy", name="拍档甲")
    second = ea.change(db, "workbuddy", name="拍档乙")["items"][-1]["id"]
    ea.change(db, "workbuddy", activate=second)
    active = ea.accounts(db, "workbuddy")["active"]
    active_home = str(ea.home("workbuddy", active, usage_core._get_tailai_home()))

    probe_calls: list[tuple[str, bool]] = []
    started, release = asyncio.Event(), asyncio.Event()

    async def probe(home, force: bool = False):
        probe_calls.append((str(home), bool(force)))
        if len(probe_calls) == 1:
            started.set()
            await release.wait()
        return dict(engine="workbuddy", logged_in=True, updated_at=1, windows=[])

    monkeypatch.setattr(
        usage_core.QuotaInspector, "_inspect_workbuddy_quota",
        staticmethod(probe),
    )
    # 只让 WorkBuddy 走远端适配器，其余引擎直接返回本地卡，避免无关探测。
    monkeypatch.setattr(
        usage_core.QuotaInspector, "_engine_installed",
        staticmethod(lambda engine: engine == "workbuddy"),
    )
    monkeypatch.setattr(
        usage_core.QuotaInspector, "_inspect_agy_quota",
        AsyncMock(return_value=dict(engine="agy", windows=[])),
    )
    inspector = usage_core.QuotaInspector(None, db)

    async def run():
        all_task = asyncio.create_task(inspector.get_all_quotas(force=True))
        await asyncio.wait_for(started.wait(), 2)
        accounts_task = asyncio.create_task(inspector.inspect_engine_accounts("workbuddy", force=True))
        await asyncio.sleep(0.05)
        release.set()
        return await asyncio.gather(all_task, accounts_task)

    _all_cards, account_cards = asyncio.run(run())
    expected_accounts = len(ea.accounts(db, "workbuddy")["items"])
    assert len(account_cards) == expected_accounts
    assert all(force for _home, force in probe_calls)
    # 活跃账号由 get_all_quotas 与 inspect_engine_accounts 共享同一笔在途任务，只探测 1 次。
    assert sum(1 for home, _force in probe_calls if home == active_home) == 1, probe_calls
    assert len(probe_calls) == expected_accounts, probe_calls
    db.close()


def test_inspect_engine_accounts_runs_forecast_off_loop(monkeypatch, tmp_path):
    """attach_quota_forecasts 在线程池执行，阻塞期间事件循环仍可调度其他任务。"""
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    db = HubDatabase(tmp_path / "db")
    inspector = usage_core.QuotaInspector(None, db)

    async def card_stub(engine, force: bool = False, **_kwargs):
        return dict(engine=engine, logged_in=True, updated_at=1, windows=[])

    monkeypatch.setattr(inspector, "_engine_quota_card", card_stub)

    main_thread = threading.get_ident()
    seen: dict[str, int] = {}
    entered, release = threading.Event(), threading.Event()
    # 无论被测逻辑是否阻塞，定时器都会兜底放行，避免测试挂死在事件循环里。
    threading.Timer(0.25, release.set).start()

    def fake_attach(_db, cards, **_kwargs):
        seen["thread"] = threading.get_ident()
        entered.set()
        release.wait(2)
        return [dict(card) for card in cards], []

    monkeypatch.setattr(usage_core, "attach_quota_forecasts", fake_attach)
    beats = {"count": 0}

    async def heartbeat():
        while not release.is_set():
            await asyncio.sleep(0.01)
            beats["count"] += 1

    async def run():
        beat_task = asyncio.create_task(heartbeat())
        try:
            return await asyncio.wait_for(inspector.inspect_engine_accounts("agy", force=False), 2)
        finally:
            beat_task.cancel()
            await asyncio.gather(beat_task, return_exceptions=True)

    asyncio.run(run())
    assert entered.is_set()
    assert seen["thread"] != main_thread
    # 线程池执行期间心跳持续推进；若同步阻塞事件循环则心跳为 0。
    assert beats["count"] >= 3
    db.close()
