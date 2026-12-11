from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import engine_accounts as ea
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.usage_core import QuotaInspector, inspect_workbuddy_local_auth
from modules.workbuddy_checkin import SETTING_KEY, WorkBuddyCheckinManager


def _write_auth(home: Path, domain: str) -> None:
    auth_dir = home / ".codebuddy"
    auth_dir.mkdir(parents=True, exist_ok=True)
    (auth_dir / "auth.json").write_text(
        json.dumps({
            "auth": {"accessToken": "wb_test_token_123456", "domain": domain},
            "account": {"uid": "u-intl-1", "nickname": "国际站用户"},
        }),
        encoding="utf-8",
    )


@pytest.mark.parametrize(
    ("domain", "site", "endpoint"),
    [
        ("www.codebuddy.ai", "International", "https://www.codebuddy.ai"),
        ("www.workbuddy.ai", "International", "https://www.workbuddy.ai"),
        ("https://www.codebuddy.ai", "International", "https://www.codebuddy.ai"),
        ("www.codebuddy.cn", "China", "https://www.codebuddy.cn"),
    ],
)
def test_inspect_workbuddy_auth_preserves_site_domain(tmp_path, domain, site, endpoint):
    _write_auth(tmp_path, domain)

    auth = inspect_workbuddy_local_auth(tmp_path)

    assert auth["logged_in"] is True
    assert auth["site"] == site
    assert auth["endpoint"] == endpoint


def test_inspect_workbuddy_auth_logged_out_detail_is_generic(tmp_path):
    auth = inspect_workbuddy_local_auth(tmp_path)

    assert auth["logged_in"] is False
    assert auth["detail"] == "尚未登录 WorkBuddy CLI"


def _quota_inspector(tmp_path: Path, domain: str, plan: str, checkin: SimpleNamespace):
    _write_auth(tmp_path, domain)
    inspector = QuotaInspector(None, wb_checkin=checkin)
    calls: list[str] = []

    async def quota_request(exit_id, method, url, **kwargs):
        calls.append(url)
        if "get-user-resource-summary" in url:
            # 首选端点首次失败，用于验证后续回退顺序。
            if not any("get-user-resource-summary" in item and item != url for item in calls):
                return httpx.Response(503, json={"message": "try fallback"})
            return httpx.Response(200, json={
                "data": {"SubscriptionPackageName": plan, "TotalCredits": 100},
            })
        return httpx.Response(200, json={"data": {}})

    inspector._quota_request = AsyncMock(side_effect=quota_request)
    return inspector, calls


def test_workbuddy_quota_international_fallback_and_no_checkin(tmp_path):
    checkin = SimpleNamespace(
        query_remote_status=AsyncMock(return_value={"auto_enabled": True}),
        public_summary=lambda: {},
    )
    inspector, calls = _quota_inspector(tmp_path, "www.codebuddy.ai", "Pro", checkin)

    card = asyncio.run(inspector._inspect_workbuddy_quota(tmp_path, force=True))

    assert card["site"] == "International"
    assert card["plan"] == "国际站 · Pro"
    assert card["checkin"] is None
    checkin.query_remote_status.assert_not_awaited()
    summary_urls = [url for url in calls if "get-user-resource-summary" in url]
    assert summary_urls[:2] == [
        "https://www.codebuddy.ai/billing/meter/get-user-resource-summary",
        "https://www.workbuddy.ai/billing/meter/get-user-resource-summary",
    ]


def test_workbuddy_quota_china_keeps_checkin_and_site_prefix(tmp_path):
    checkin = SimpleNamespace(
        query_remote_status=AsyncMock(return_value={"auto_enabled": True}),
        public_summary=lambda: {},
    )
    inspector, calls = _quota_inspector(tmp_path, "www.codebuddy.cn", "Pro", checkin)

    card = asyncio.run(inspector._inspect_workbuddy_quota(tmp_path, force=True))

    assert card["site"] == "China"
    assert card["plan"] == "中国站 · Pro"
    assert card["checkin"] == {"auto_enabled": True}
    checkin.query_remote_status.assert_awaited_once_with(force=True)
    summary_urls = [url for url in calls if "get-user-resource-summary" in url]
    assert summary_urls[:2] == [
        "https://www.codebuddy.cn/billing/meter/get-user-resource-summary",
        "https://copilot.tencent.com/billing/meter/get-user-resource-summary",
    ]


def _international_manager(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    db = HubDatabase(tmp_path / "hub.db")
    account_id = ea.change(db, "workbuddy", name="国际站账号")["items"][-1]["id"]
    ea.change(db, "workbuddy", activate=account_id)
    home = ea.home("workbuddy", account_id, tmp_path / "unused")
    _write_auth(home, "www.codebuddy.ai")
    manager = WorkBuddyCheckinManager(db, LocalExitProxyRouter(port=0))
    return db, manager, account_id


def _forbid_http(monkeypatch):
    def fail(*args, **kwargs):
        raise AssertionError("国际站不得发起签到请求")

    monkeypatch.setattr("modules.workbuddy_checkin.httpx.AsyncClient", fail)


def test_international_query_remote_status_does_not_request_or_write(tmp_path, monkeypatch):
    db, manager, account_id = _international_manager(tmp_path, monkeypatch)
    original = manager.get_state(account_id)
    original["paused_reason"] = "保持原状态"
    manager.save_state(original, account_id)
    _forbid_http(monkeypatch)

    result = asyncio.run(manager.query_remote_status(force=True, account_id=account_id))

    assert result is None
    assert db.get_setting(ea.scoped(SETTING_KEY, account_id)) == original
    db.close()


def test_international_claim_daily_credit_is_rejected_without_card(tmp_path, monkeypatch):
    db, manager, account_id = _international_manager(tmp_path, monkeypatch)
    _forbid_http(monkeypatch)

    result = asyncio.run(manager.claim_daily_credit(account_id=account_id))

    assert result == {"ok": False, "message": "仅中国站支持每日签到", "checkin": None}
    assert db.get_setting(ea.scoped(SETTING_KEY, account_id)) is None
    db.close()


def test_international_set_auto_enabled_does_not_write_or_schedule(tmp_path, monkeypatch):
    db, manager, account_id = _international_manager(tmp_path, monkeypatch)
    original = manager.get_state(account_id)
    original["auto_enabled"] = False
    manager.save_state(original, account_id)

    result = manager.set_auto_enabled(True, account_id=account_id)

    assert result is None
    assert db.get_setting(ea.scoped(SETTING_KEY, account_id)) == original
    assert original["next_run_ts"] == 0
    db.close()


def test_international_checkin_toggle_route_returns_rejection(tmp_path, monkeypatch):
    db, manager, _ = _international_manager(tmp_path, monkeypatch)
    _forbid_http(monkeypatch)
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    app = build_api_app(db, router, runner, wb_checkin=manager)
    client = TestClient(app, client=("127.0.0.1", 50000))

    response = client.post(
        "/api/workbuddy/checkin/toggle",
        json={"enabled": True},
        headers={"X-Real-IP": "100." + "125.125.108"},
    )

    assert response.status_code == 200
    assert response.json() == {
        "ok": False,
        "message": "仅中国站支持每日签到",
        "checkin": None,
    }
    client.close()
    db.close()
