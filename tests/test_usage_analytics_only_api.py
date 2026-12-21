"""轻量用量统计路由：只走 analytics 查询，不触发任何外部配额/余额探测。"""
from __future__ import annotations

import asyncio
import time
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from modules import account_failover as af
from modules import auth_core
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes
from modules import inbox_core
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setattr(auth_core.AuthManager, "is_cookie_valid", lambda self, token: True)
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    db = HubDatabase(tmp_path / "db")
    runner = ThreadRunManager(db, LocalExitProxyRouter())
    app = build_api_app(db, runner.exit_router, runner)
    yield db, app
    db.close()


def _request(app, method, path, *, headers=None, **kwargs):
    async def request():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.request(method, path, headers=headers, **kwargs)

    return asyncio.run(request())


def _get(app, path, *, headers=None):
    return _request(app, "GET", path, headers=headers)


def _post(app, path, *, json=None):
    return _request(app, "POST", path, json=json)


def _analytics(days):
    return {
        "days": days,
        "daily": [],
        "totals": {"total_tokens": days * 10, "turns": days},
        "by_account": [],
        "by_model": [],
    }


@pytest.mark.parametrize("requested,expected", [(7, 7), (30, 30), (14, 14), (0, 1), (120, 90)])
@pytest.mark.parametrize("flag", ["1", "true"])
def test_analytics_only_short_circuits_external_queries(api, monkeypatch, requested, expected, flag):
    db, app = api
    query = Mock(side_effect=lambda *, days: _analytics(days))
    monkeypatch.setattr(db, "query_usage_analytics", query)

    def unexpected(*args, **kwargs):
        raise AssertionError("analytics_only 请求触发了非统计路径")

    monkeypatch.setattr(ea, "accounts", unexpected)
    monkeypatch.setattr(http_routes, "list_custom_providers", unexpected)
    monkeypatch.setattr(http_routes, "with_provider_budgets", unexpected)
    monkeypatch.setattr(http_routes, "attach_quota_forecasts", unexpected)
    monkeypatch.setattr(usage_core.QuotaInspector, "get_all_quotas", AsyncMock(side_effect=AssertionError("配额查询")))
    monkeypatch.setattr(usage_core.QuotaInspector, "fetch_custom_provider_remote_quotas", AsyncMock(side_effect=AssertionError("渠道余额查询")))
    monkeypatch.setattr(LocalExitProxyRouter, "list_exits_with_status", AsyncMock(side_effect=AssertionError("出口查询")))
    gateways = AsyncMock(side_effect=AssertionError("网关查询"))
    monkeypatch.setattr(gb, "usage_gateways_snapshot", gateways)

    response = _get(app, f"/api/usage/summary?days={requested}&analytics_only={flag}")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert set(payload) == {"ok", "days", "analytics", "usage", "analytics_only"}
    assert payload["ok"] is True
    assert payload["analytics_only"] is True
    assert payload["days"] == expected
    assert payload["analytics"] == payload["usage"] == _analytics(expected)
    query.assert_called_once_with(days=expected)
    gateways.assert_not_awaited()


def test_default_summary_keeps_full_response_contract(api, monkeypatch):
    db, app = api
    query = Mock(return_value=_analytics(7))
    monkeypatch.setattr(db, "query_usage_analytics", query)
    monkeypatch.setattr(ea, "accounts", lambda db, engine: {"active": "default", "items": []})
    monkeypatch.setattr(http_routes, "list_custom_providers", lambda *args, **kwargs: [])
    monkeypatch.setattr(http_routes, "with_provider_budgets", lambda db, providers: providers)
    monkeypatch.setattr(http_routes, "attach_quota_forecasts", lambda db, quotas: (quotas, []))
    quotas = AsyncMock(return_value=[])
    remote_quotas = AsyncMock(return_value={})
    exits = AsyncMock(return_value=[{"id": "auto"}])
    gateways = AsyncMock(return_value=None)
    monkeypatch.setattr(usage_core.QuotaInspector, "get_all_quotas", quotas)
    monkeypatch.setattr(usage_core.QuotaInspector, "fetch_custom_provider_remote_quotas", remote_quotas)
    monkeypatch.setattr(LocalExitProxyRouter, "list_exits_with_status", exits)
    monkeypatch.setattr(gb, "usage_gateways_snapshot", gateways)

    response = _get(app, "/api/usage/summary?days=7")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert set(payload) == {
        "quotas", "quota_forecasts", "gateways", "custom_providers",
        "analytics", "usage", "active_cooldowns", "exit_traffic",
    }
    assert payload["analytics"] == payload["usage"]
    assert payload["quotas"] == []
    query.assert_called_once_with(days=7)
    quotas.assert_awaited_once()
    remote_quotas.assert_awaited_once()
    exits.assert_awaited_once()
    gateways.assert_not_awaited()


def test_low_balance_thresholds_ui_prefs_persist_and_bootstrap(api, monkeypatch):
    db, app = api
    monkeypatch.setattr(ThreadRunManager, "inspect_engines_status", AsyncMock(return_value=[]))
    monkeypatch.setattr(LocalExitProxyRouter, "list_exits_with_status", AsyncMock(return_value=[]))
    thresholds = {
        "cny": 50, "other": 10, "credits": 50, "pct": 5,
        "providers": {
            "custom_alpha": {"threshold": 12.5, "pct": 0},
            "ext:beta": {"pct": 100},
        },
    }

    saved = _post(app, "/api/ui-prefs", json={"low_balance_thresholds": thresholds})
    assert saved.status_code == 200, saved.text
    assert saved.json()["ui_prefs"]["low_balance_thresholds"] == thresholds
    assert db.get_setting("ui_prefs")["low_balance_thresholds"] == thresholds
    assert _get(app, "/api/ui-prefs").json()["ui_prefs"]["low_balance_thresholds"] == thresholds

    bootstrap = _get(
        app, "/api/bootstrap",
        headers={"X-Real-IP": "127.0.0.1", "X-TailAI-Admin-Node": "1"},
    )
    assert bootstrap.status_code == 200, bootstrap.text
    assert bootstrap.json()["ui_prefs"]["low_balance_thresholds"] == thresholds

    cleared = _post(app, "/api/ui-prefs", json={"remove_keys": ["low_balance_thresholds"]})
    assert cleared.status_code == 200, cleared.text
    assert "low_balance_thresholds" not in cleared.json()["ui_prefs"]
    assert "low_balance_thresholds" not in db.get_setting("ui_prefs")


def test_low_balance_thresholds_ui_prefs_reject_invalid_and_bound_providers(api):
    db, app = api
    # 非 JSON 可达的 NaN/Inf、超大整数与非法类型也必须在下发前清洗。
    db.set_setting("ui_prefs", {"low_balance_thresholds": {
        "cny": float("nan"), "other": float("inf"), "credits": 10 ** 400, "pct": -1,
        "api_key": "never-persist",
    }})
    cleaned = _get(app, "/api/ui-prefs").json()["ui_prefs"]
    assert "low_balance_thresholds" not in cleaned
    assert "api_key" not in cleaned

    invalid_providers = {
        "custom_ok": {"threshold": 7, "pct": 100, "api_key": "secret"},
        "custom_negative": {"threshold": -1},
        "custom_bool": {"threshold": True},
        "custom_text": {"pct": "5"},
        "bad key": {"threshold": 1},
        "x" * 161: {"threshold": 1},
    }
    invalid = _post(app, "/api/ui-prefs", json={"low_balance_thresholds": {
        "cny": -1, "other": True, "credits": "50", "pct": 101,
        "providers": invalid_providers, "unknown": 1,
    }})
    assert invalid.status_code == 200, invalid.text
    assert invalid.json()["ui_prefs"]["low_balance_thresholds"] == {
        "providers": {"custom_ok": {"threshold": 7, "pct": 100}},
    }
    assert "secret" not in invalid.text

    many_providers = {f"custom_{index}": {"threshold": index} for index in range(45)}
    response = _post(app, "/api/ui-prefs", json={"low_balance_thresholds": {
        "providers": many_providers,
    }})
    assert response.status_code == 200, response.text
    providers = response.json()["ui_prefs"]["low_balance_thresholds"]["providers"]
    assert len(providers) == 40
    assert providers["custom_0"] == {"threshold": 0}
    assert providers["custom_39"] == {"threshold": 39}
    assert not {"custom_ok", "custom_negative", "custom_bool", "custom_text", "bad key", "x" * 161} & providers.keys()
    assert set(response.json()["ui_prefs"]["low_balance_thresholds"]) == {"providers"}

    # 显式空对象用于清除按渠道覆盖；非字典偏好不会覆盖已保存值。
    reset = _post(app, "/api/ui-prefs", json={"low_balance_thresholds": {"providers": {}}})
    assert reset.json()["ui_prefs"]["low_balance_thresholds"] == {"providers": {}}
    ignored = _post(app, "/api/ui-prefs", json={"low_balance_thresholds": [1, 2]})
    assert ignored.json()["ui_prefs"]["low_balance_thresholds"] == {"providers": {}}


def test_turn_outcome_complete_in_threads_bootstrap_and_thread_state(api, monkeypatch):
    db, app = api
    monkeypatch.setattr(ThreadRunManager, "inspect_engines_status", AsyncMock(return_value=[]))
    monkeypatch.setattr(LocalExitProxyRouter, "list_exits_with_status", AsyncMock(return_value=[]))
    expected = {}
    for title, status, unread in (("已完成", "done", 1), ("已中断", "interrupted", 2)):
        thread = db.create_thread(title=title)
        db.add_message(thread["id"], "assistant", "完整交付正文", status=status)
        db.set_thread_run_state(thread["id"], last_status=status, unread_done=unread)
        row = db.get_thread(thread["id"])
        expected[thread["id"]] = inbox_core.decorate(db, [dict(row)])[0]["turn_outcome"]

    fields = {"outcome", "reason", "plan_tail_exempt", "rule_version", "inbox_kind", "is_effective_done"}
    assert all(set(outcome) == fields for outcome in expected.values())
    assert {outcome["outcome"] for outcome in expected.values()} == {"done", "interrupted"}

    listed = _get(app, "/api/threads")
    assert listed.status_code == 200, listed.text
    assert {row["id"]: row["turn_outcome"] for row in listed.json()["threads"]} == expected
    snapshot = app.state.threads_snapshot()[0]
    assert {row["id"]: row["turn_outcome"] for row in snapshot} == expected

    bootstrap = _get(
        app, "/api/bootstrap",
        headers={"X-Real-IP": "127.0.0.1", "X-TailAI-Admin-Node": "1"},
    )
    assert bootstrap.status_code == 200, bootstrap.text
    assert {row["id"]: row["turn_outcome"] for row in bootstrap.json()["threads"]} == expected

    events = []
    monkeypatch.setattr(ThreadRunManager, "broadcast_global", lambda self, event: events.append(event))
    changed = _post(app, f"/api/threads/{next(iter(expected))}/snooze", json={"mode": "1h"})
    assert changed.status_code == 200, changed.text
    state = next(event for event in events if event.get("type") == "thread_state")
    assert state["thread"]["turn_outcome"] == expected[state["thread"]["id"]]


def _decorated_analytics_fixture(days=7):
    analytics = _analytics(days)
    analytics["by_account"] = [{
        "engine": "codex",
        "account_id": "acct-a1",
        "account_name": "acct-a1",
        "historical_account_name": "",
        "input_tokens": 100,
        "cached_tokens": 10,
        "output_tokens": 20,
        "reasoning_tokens": 5,
        "total_tokens": 120,
        "calls": 1,
        "cost_usd": 0.01,
        "last_used_at": 1.0,
        "models": [],
    }]
    return analytics


@pytest.mark.parametrize("flag", ["0", "false"])
def test_analytics_only_include_cycles_zero_skips_cooldowns_and_window_usage(api, monkeypatch, flag):
    db, app = api
    analytics = _decorated_analytics_fixture(7)
    query = Mock(return_value=analytics)
    monkeypatch.setattr(db, "query_usage_analytics", query)
    monkeypatch.setattr(
        ea, "accounts",
        lambda _db, engine: (
            {"active": "acct-a1", "items": [{"id": "acct-a1", "name": "主账号"}]}
            if engine == "codex" else {"active": "", "items": []}
        ),
    )
    monkeypatch.setattr(ea, "all_workbuddy_accounts", lambda _db: {"items": []})
    cooldowns = Mock(side_effect=AssertionError("include_cycles=0 不应查询冷却"))
    monkeypatch.setattr(af, "list_active_cooldowns", cooldowns)
    window_usage = Mock(side_effect=AssertionError("include_cycles=0 不应重算周期"))
    monkeypatch.setattr(db, "query_account_window_usage", window_usage)

    response = _get(app, f"/api/usage/summary?days=7&analytics_only=1&include_cycles={flag}")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["ok"] is True
    assert payload["days"] == 7
    assert payload["analytics_only"] is True
    assert payload["include_cycles"] is False
    assert payload["analytics"] == payload["usage"]
    assert payload["analytics"]["by_account"][0]["account_name"] == "主账号"
    assert "account_cycles" not in payload
    query.assert_called_once_with(days=7)
    cooldowns.assert_not_called()
    window_usage.assert_not_called()


def test_analytics_only_default_include_cycles_keeps_cycles_and_single_group_scan(api, monkeypatch):
    db, app = api
    analytics = _decorated_analytics_fixture(7)
    monkeypatch.setattr(db, "query_usage_analytics", Mock(return_value=analytics))
    scanned_engines = []

    def fake_accounts(_db, engine):
        scanned_engines.append(engine)
        if engine == "codex":
            return {"active": "acct-a1", "items": [{"id": "acct-a1", "name": "主账号"}]}
        return {"active": "", "items": []}

    monkeypatch.setattr(ea, "accounts", fake_accounts)
    now = time.time()
    cooldown_rows = [{
        "engine": "codex",
        "account_id": "acct-a1",
        "account_name": "主账号",
        "until": now + 3600,
        "scope": "account",
        "bucket": "all",
        "model": "",
        "kind": "rate_limit",
        "is_429": True,
    }]
    cooldowns = Mock(return_value=cooldown_rows)
    monkeypatch.setattr(af, "list_active_cooldowns", cooldowns)
    window_usage = Mock(return_value={})
    monkeypatch.setattr(db, "query_account_window_usage", window_usage)

    response = _get(app, "/api/usage/summary?days=7&analytics_only=1")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["analytics_only"] is True
    assert "include_cycles" not in payload
    assert payload["analytics"]["by_account"][0]["account_name"] == "主账号"
    entries = payload.get("account_cycles")
    assert isinstance(entries, list) and entries
    entry = entries[0]
    assert entry["engine"] == "codex"
    assert entry["account_id"] == "acct-a1"
    assert entry["cooldowns"] and entry["cooldowns"][0]["cycle_usage"]["scope"] == "account"
    cooldowns.assert_called_once()
    window_usage.assert_called_once()
    # 同一请求内各引擎账号组只允许扫描一次。
    assert len(scanned_engines) == len(set(scanned_engines))
