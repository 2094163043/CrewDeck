"""轻量用量统计路由：只走 analytics 查询，不触发任何外部配额/余额探测。"""
from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from modules import auth_core
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes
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


def _get(app, path):
    async def request():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.get(path)

    return asyncio.run(request())


def _analytics(days):
    return {
        "days": days,
        "daily": [],
        "totals": {"total_tokens": days * 10, "turns": days},
        "by_account": [],
        "by_model": [],
    }


@pytest.mark.parametrize("requested,expected", [(7, 7), (30, 30), (14, 7)])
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
