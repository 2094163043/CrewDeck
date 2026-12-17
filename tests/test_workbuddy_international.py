from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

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


def test_workbuddy_quota_international_fallback_with_checkin(tmp_path):
    checkin = SimpleNamespace(
        query_remote_status=AsyncMock(return_value={"auto_enabled": True}),
        public_summary=lambda: {},
    )
    inspector, calls = _quota_inspector(tmp_path, "www.codebuddy.ai", "Pro", checkin)

    card = asyncio.run(inspector._inspect_workbuddy_quota(tmp_path, force=True))

    assert card["site"] == "International"
    assert card["plan"] == "国际站 · Pro"
    assert card["checkin"] == {"auto_enabled": True}
    checkin.query_remote_status.assert_awaited_once_with(force=True, engine="workbuddy_intl")
    summary_urls = [url for url in calls if "get-user-resource-summary" in url]
    assert summary_urls[:2] == [
        "https://www.workbuddy.ai/billing/meter/get-user-resource-summary",
        "https://www.codebuddy.ai/billing/meter/get-user-resource-summary",
    ]


def test_workbuddy_quota_international_credits_groups_and_expiries(tmp_path):
    checkin = SimpleNamespace(
        query_remote_status=AsyncMock(return_value={"auto_enabled": True}),
        public_summary=lambda: {},
    )
    _write_auth(tmp_path, "www.codebuddy.ai")
    inspector = QuotaInspector(None, wb_checkin=checkin)
    summary_payload = {
        "code": 0,
        "msg": "OK",
        "data": {
            "SubscriptionPackageName": "Pro",
            "TotalCredits": 350,
            "CreditGroups": [
                {
                    "Kind": "plan_base",
                    "Name": "Plan Base Credits",
                    "CycleTotalCapacity": 100,
                    "CycleRemainCapacity": 100,
                    "CycleUsedCapacity": 0,
                    "TotalCount": 1,
                },
                {
                    "Kind": "benefit",
                    "Name": "Platform Reward Credits",
                    "CycleTotalCapacity": 250,
                    "CycleRemainCapacity": 250,
                    "CycleUsedCapacity": 0,
                    "TotalCount": 1,
                },
            ],
        },
    }
    detail_payload = {
        "data": {
            "Response": {
                "Data": {
                    "Accounts": [
                        {
                            "PackageName": "Bonus Pack",
                            "Kind": "benefit",
                            "CycleCapacityRemainPrecise": 250,
                            "CycleEndTime": "2026-12-30 16:10:48",
                        },
                        {
                            "PackageName": "Free Plan Subscription",
                            "Kind": "plan_base",
                            "CycleCapacityRemainPrecise": 100,
                            "CycleEndTime": "2026-12-31 23:59:59",
                        },
                    ],
                },
            },
        },
    }
    calls: list[str] = []

    async def quota_request(exit_id, method, url, **kwargs):
        calls.append(url)
        if url.endswith("/billing/meter/get-user-resource-summary"):
            return httpx.Response(200, json=summary_payload)
        if url.endswith("/billing/meter/get-user-resource"):
            return httpx.Response(200, json=detail_payload)
        return httpx.Response(404, json={})

    inspector._quota_request = AsyncMock(side_effect=quota_request)
    card = asyncio.run(
        inspector._inspect_workbuddy_quota(tmp_path, force=True, engine="workbuddy_intl")
    )

    assert card["site"] == "International"
    assert card["plan"] == "国际站 · Pro"
    assert card["display_mode"] == "credits"
    assert card["billing_mode"] == "credits"
    assert card["quota_known"] is True
    assert card["credits_total"] == 350.0
    assert [g["name"] for g in card["credit_groups"]] == ["套餐基础积分", "平台奖励积分"]
    assert card["nearest_expire_at_iso"] == "2026-12-30T08:10:48Z"
    assert len(card["credit_expiries"]) == 2
    assert [item["expires_at_iso"] for item in card["credit_expiries"]] == [
        "2026-12-30T08:10:48Z",
        "2026-12-31T15:59:59Z",
    ]
    assert [item["package"] for item in card["credit_expiries"]] == ["奖励积分包", "免费套餐订阅"]
    assert [item["group"] for item in card["credit_expiries"]] == ["平台奖励积分", "套餐基础积分"]
    assert [item["remain"] for item in card["credit_expiries"]] == [250.0, 100.0]
    assert card["checkin"] == {"auto_enabled": True}
    checkin.query_remote_status.assert_awaited_once_with(force=True, engine="workbuddy_intl")
    assert any(url.endswith("/billing/meter/get-user-resource-summary") for url in calls)
    assert any(url.endswith("/billing/meter/get-user-resource") for url in calls)
    assert all(url.startswith("https://www.workbuddy.ai/") for url in calls)
    assert not any("checkin" in url or "sign" in url for url in calls)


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
    checkin.query_remote_status.assert_awaited_once_with(force=True, engine="workbuddy")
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


def _closure_value(fn, name: str):
    """按自由变量名取出闭包单元的值，用于观察缓存。"""
    pairs = zip(fn.__code__.co_freevars, fn.__closure__ or ())
    for var_name, cell in pairs:
        if var_name == name:
            return cell.cell_contents
    raise AssertionError(f'未找到闭包变量：{name}')


def _forbid_http(monkeypatch):
    def fail(*args, **kwargs):
        raise AssertionError("国际站不得发起签到请求")

    monkeypatch.setattr("modules.workbuddy_checkin.httpx.AsyncClient", fail)


def test_international_query_remote_status_parses_contract(tmp_path, monkeypatch):
    db, manager, account_id = _international_manager(tmp_path, monkeypatch)

    async def fake_post(url, *, headers, timeout, account_id=None):
        assert url == "https://www.codebuddy.ai/v2/billing/meter/checkin-activity-status"
        return httpx.Response(200, json={"code": 0, "data": {
            "active": True, "today_checked_in": False, "daily_credit": 25,
            "today_credit": 0, "total_credits": 100, "cumulative_days": 3,
            "streak_days": 3, "bonus_credit": 50, "tomorrow_credit": 25,
            "milestones": [{"days": 3, "type": "cumulative", "credit": 50, "claimed": False}],
        }})

    monkeypatch.setattr(manager, "_post_checkin", fake_post)
    result = asyncio.run(manager.query_remote_status(force=True, account_id=account_id))

    assert result["daily_credit"] == 0
    assert result["cumulative_days"] == 3 and result["total_credits"] == 100
    assert result["bonus_credit"] == 50 and result["tomorrow_credit"] == 25
    assert result["milestones"][0]["claimed"] is False
    assert result["site"] == "International"
    assert db.get_setting(f"{SETTING_KEY}:intl:{account_id}")["cumulative_days"] == 3
    db.close()


def test_international_claim_daily_credit_returns_25_and_milestones(tmp_path, monkeypatch):
    db, manager, account_id = _international_manager(tmp_path, monkeypatch)
    calls = []

    async def fake_post(url, *, headers, timeout, account_id=None):
        calls.append(url)
        if "checkin-activity-status" in url:
            return httpx.Response(200, json={"code": 0, "data": {
                "active": True, "today_checked_in": False, "today_credit": 25,
                "cumulative_days": 2,
                "milestones": [{"days": 3, "type": "cumulative", "credit": 50, "claimed": False}],
            }})
        return httpx.Response(200, json={"code": 0, "data": {
            "credit": 25, "daily_credit": 25, "bonus_credit": 0,
            "streak_days": 1, "cumulative_days": 3, "tomorrow_credit": 25,
        }})

    monkeypatch.setattr(manager, "_post_checkin", fake_post)
    result = asyncio.run(manager.claim_daily_credit(account_id=account_id))

    assert result["ok"] is True and result["credit"] == 25
    assert len(calls) == 2 and all("codebuddy.ai" in url for url in calls)
    assert result["checkin"]["cumulative_days"] == 3
    assert result["checkin"]["milestones"][0]["claimed"] is True
    assert "25" in result["message"] and "月累计 3 天" in result["message"]
    db.close()


def test_international_set_auto_enabled_writes_isolated_schedule(tmp_path, monkeypatch):
    db, manager, account_id = _international_manager(tmp_path, monkeypatch)

    result = manager.set_auto_enabled(True, account_id=account_id)

    assert result is not None and result["auto_enabled"] is True
    stored = db.get_setting(f"{SETTING_KEY}:intl:{account_id}")
    assert stored["site"] == "International"
    assert stored["next_run_ts"] > 0
    assert db.get_setting(ea.scoped(SETTING_KEY, account_id)) is None
    db.close()


def _route_closure_value(app, path: str, name: str):
    """读取路由闭包内的装配函数，用于观察真实缓存失效行为。"""
    endpoint = next(route.endpoint for route in app.routes if getattr(route, 'path', None) == path)
    pairs = zip(endpoint.__code__.co_freevars, endpoint.__closure__ or ())
    for var_name, cell in pairs:
        if var_name == name:
            return cell.cell_contents
    raise AssertionError(f'未找到路由闭包变量：{name}')


@pytest.mark.parametrize('action', ['claim', 'toggle'])
@pytest.mark.parametrize('explicit_engine', [False, True], ids=['inferred_site', 'explicit_engine'])
def test_international_checkin_routes_support_engine_and_invalidate_cache(tmp_path, monkeypatch, action, explicit_engine):
    """国际站领取与开关均支持显式引擎/账号推导，并定向失效对应缓存。"""
    db, manager, account_id = _international_manager(tmp_path, monkeypatch)
    calls = []

    async def fake_post(url, *, headers, timeout, account_id=None):
        calls.append(url)
        if 'checkin-activity-status' in url:
            return httpx.Response(200, json={'code': 0, 'data': {
                'active': True, 'today_checked_in': False, 'daily_credit': 25,
                'cumulative_days': 2,
                'milestones': [{'days': 3, 'type': 'cumulative', 'credit': 50, 'claimed': False}],
            }})
        return httpx.Response(200, json={'code': 0, 'data': {
            'credit': 25, 'daily_credit': 25, 'bonus_credit': 0,
            'streak_days': 1, 'cumulative_days': 3, 'tomorrow_credit': 25,
            'milestones': [{'days': 3, 'type': 'cumulative', 'credit': 50, 'claimed': True}],
        }})

    monkeypatch.setattr(manager, '_post_checkin', fake_post)
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    app = build_api_app(db, router, runner, wb_checkin=manager)
    client = TestClient(app, client=('127.0.0.1', 50000))
    if action == 'claim':
        original_claim = manager.claim_daily_credit
        claim = AsyncMock(wraps=original_claim)
        monkeypatch.setattr(manager, 'claim_daily_credit', claim)
    else:
        original_toggle = manager.set_auto_enabled
        toggle = Mock(wraps=original_toggle)
        monkeypatch.setattr(manager, 'set_auto_enabled', toggle)
    inspector_invalidate = Mock()
    monkeypatch.setattr(runner.quota_inspector, 'invalidate_cache', inspector_invalidate)
    path = f'/api/workbuddy/checkin/{action}'
    invalidate_cache_fn = _route_closure_value(app, path, 'invalidate_account_quota_cache')
    quota_cache = _closure_value(invalidate_cache_fn, 'multi_account_quotas_cache')
    quota_cache[('workbuddy', (), 'default')] = (0.0, [])
    quota_cache[('workbuddy_intl', (), 'default')] = (0.0, [])
    quota_cache[('agy', (), 'default')] = (0.0, [])
    body = {'account': account_id}
    if action == 'toggle':
        body['enabled'] = True
    if explicit_engine:
        body['engine'] = 'workbuddy_intl'

    response = client.post(path, json=body, headers={'X-Real-IP': '100.64.0.0'})

    assert response.status_code == 200
    payload = response.json()
    assert payload['ok'] is True
    assert payload['checkin']['site'] == 'International'
    assert payload['checkin']['daily_credit'] == 25
    if action == 'claim':
        assert payload['credit'] == 25
        assert payload['checkin']['cumulative_days'] == 3
        assert payload['checkin']['milestones'][0]['claimed'] is True
        claim.assert_awaited_once_with(trigger='manual', account_id=account_id, engine='workbuddy_intl')
    else:
        assert payload['checkin']['auto_enabled'] is True
        toggle.assert_called_once_with(True, account_id=account_id, engine='workbuddy_intl')
    if action == 'claim':
        # 领取成功同时经过签到回调与路由收口，两处都应失效配额探测缓存。
        assert inspector_invalidate.call_count == 2
    else:
        inspector_invalidate.assert_called_once_with()
    assert ('workbuddy_intl', (), 'default') not in quota_cache
    assert ('workbuddy', (), 'default') in quota_cache
    assert ('agy', (), 'default') in quota_cache
    stored = db.get_setting(f'{SETTING_KEY}:intl:{account_id}')
    assert stored['site'] == 'International'
    client.close()
    db.close()


def test_international_free_quota_parse_and_unknown_degrade():
    from modules.usage_core import parse_workbuddy_international_quota

    payload = {
        "data": {
            "SubscriptionPackageName": "Free Plan",
            "Quota": {
                "TotalLimit": 1000,
                "UsedQuota": 250,
                "RemainLimit": 750,
                "ResetTime": "2026-12-16T00:00:00Z",
            },
        },
    }
    parsed = parse_workbuddy_international_quota(payload)

    assert parsed["quota_known"] is True
    assert parsed["plan"] == "Free Plan"
    assert parsed["limit_total"] == "1,000"
    assert parsed["limit_used"] == "250"
    assert parsed["limit_remaining"] == "750"
    assert parsed["limit_used_pct"] == 25.0
    assert parsed["limit_reset_at_iso"] == "2026-12-16T00:00:00Z"
    assert parsed["reset_at_iso"] == "2026-12-16T00:00:00Z"
    assert parsed["free_quota"]["total"] == 1000.0
    assert parsed["free_quota"]["used"] == 250.0
    assert parsed["free_quota"]["remaining"] == 750.0
    window = parsed["windows"][0]
    assert window["kind"] == "free_quota"
    assert window["label"] == "周期额度"
    assert window["used_pct"] == 25.0
    assert "已用 250" in window["value_text"] and "总量 1,000" in window["value_text"]
    assert "积分" not in window["value_text"] and "加量包" not in window["value_text"]

    unknown = parse_workbuddy_international_quota({"data": {"SubscriptionPackageName": "Free"}})
    assert unknown["quota_known"] is False
    assert unknown["windows"] == []
    assert unknown["limit_total"] is None and unknown["limit_remaining"] is None


def test_inspect_workbuddy_international_free_quota_and_unknown(tmp_path):
    checkin = SimpleNamespace(
        query_remote_status=AsyncMock(return_value={"auto_enabled": True}),
        public_summary=lambda: {},
    )
    _write_auth(tmp_path, "www.codebuddy.ai")
    inspector = QuotaInspector(None, wb_checkin=checkin)
    payload = {
        "data": {
            "SubscriptionPackageName": "Free",
            "Usage": {"TotalLimit": 200, "Used": 50, "Remaining": 150,
                      "ResetTime": "2026-12-20T08:00:00Z"},
        },
    }
    calls = []

    async def quota_request(exit_id, method, url, **kwargs):
        calls.append(url)
        return httpx.Response(200, json=payload)

    inspector._quota_request = AsyncMock(side_effect=quota_request)
    card = asyncio.run(inspector._inspect_workbuddy_quota(tmp_path, force=True))
    assert card["site"] == "International"
    assert card["display_mode"] == "free_quota"
    assert card["billing_mode"] == "free_quota"
    assert card["quota_known"] is True
    assert card["limit_total"] == "200" and card["limit_used"] == "50"
    assert card["limit_remaining"] == "150" and card["limit_reset_at_iso"] == "2026-12-20T08:00:00Z"
    assert card["credits_total"] is None and card["credits_used"] is None
    assert card["credit_groups"] == [] and card.get("credit_expiries") is None
    assert card["checkin"] == {"auto_enabled": True}
    checkin.query_remote_status.assert_awaited_once_with(force=True, engine="workbuddy_intl")
    assert all("workbuddy.ai" in url for url in calls) and "codebuddy.ai" not in calls[0]
    assert all("get-user-resource" in url for url in calls)
    assert any(url.endswith("/billing/meter/get-user-resource-summary") for url in calls)
    assert any(url.endswith("/billing/meter/get-user-resource") for url in calls)

    inspector._quota_request = AsyncMock(return_value=httpx.Response(500, json={}))
    degraded = asyncio.run(inspector._inspect_workbuddy_quota(tmp_path, force=True))
    # 上游完全无响应时保持国际站默认积分模式，仅标记限额未知，不伪造周期额度。
    assert degraded["display_mode"] == "credits"
    assert degraded["billing_mode"] == "credits"
    assert degraded["quota_known"] is False
    assert degraded["credits_total"] is None
    assert "限额未知" in degraded["note"] and "待刷新" in degraded["note"]
    assert "积分" not in degraded["note"]
    assert degraded["checkin"] == {"auto_enabled": True}
    assert checkin.query_remote_status.await_count == 2
    checkin.query_remote_status.assert_awaited_with(force=True, engine="workbuddy_intl")


def test_workbuddy_account_slots_record_site_and_separate_pools(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    try:
        intl = ea.change(db, "workbuddy_intl", name="国际站")["items"][-1]["id"]
        china = ea.change(db, "workbuddy", name="中国站")["items"][-1]["id"]
        assert ea.change(db, "workbuddy", name="自动识别")["items"][-2]["id"] == china
        ea.change(db, "workbuddy", activate=china)
        group_intl = ea.change(db, "workbuddy_intl", activate=intl)
        assert group_intl["active"] == intl
        assert group_intl["site_active"]["China"] == china
        assert group_intl["site_active"]["International"] == intl
        assert {row["id"]: row["site"] for row in ea.accounts(db, "workbuddy")["items"]}[china] == "China"
        assert {row["id"]: row["site"] for row in ea.accounts(db, "workbuddy_intl")["items"]}[intl] == "International"
        with pytest.raises(ValueError):
            ea.change(db, "workbuddy", name="坏站点", site="Mars")

        auto = ea.change(db, "workbuddy", name="登录后识别")["items"][-1]["id"]
        _write_auth(ea.home("workbuddy", auto, tmp_path), "www.workbuddy.ai")
        synced = ea.sync_workbuddy_account_sites(db)
        assert {row["id"]: row.get("site") for row in synced["items"]}[auto] == "International"
        stored = db.get_setting(ea.INDEX)["workbuddy"]["items"]
        assert {row["id"]: row.get("site") for row in stored}[auto] == "International"
        assert any(row["id"] == auto for row in ea.accounts(db, "workbuddy_intl")["items"])
    finally:
        db.close()


def test_international_failover_stays_in_site_and_uses_reset_cooldown(tmp_path, monkeypatch):
    from modules import account_failover as af

    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "HOME_DIR", tmp_path)
    monkeypatch.setattr(af, "HOME_DIR", tmp_path)
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    db = HubDatabase(tmp_path / "hub.db")
    try:
        def add(name, site):
            eng = "workbuddy_intl" if site == "International" else "workbuddy"
            acct = ea.change(db, eng, name=name)["items"][-1]["id"]
            home = ea.home(eng, acct, tmp_path)
            _write_auth(home, "www.workbuddy.ai" if site == "International" else "copilot.tencent.com")
            return acct

        cn1, cn2 = add("中国站一", "China"), add("中国站二", "China")
        intl1, intl2 = add("国际站一", "International"), add("国际站二", "International")
        ea.change(db, "workbuddy_intl", activate=intl1)

        class Inspector:
            async def inspect_engine_accounts(self, engine, *, force=False, live_agy=False):
                return [
                    {"account_id": cn1, "display_mode": "credits", "credits_total": 999, "site": "China"},
                    {"account_id": cn2, "display_mode": "credits", "credits_total": 100, "site": "China"},
                    {"account_id": intl1, "display_mode": "free_quota", "site": "International",
                     "windows": [{"label": "周期额度", "used_pct": 100.0}]},
                    {"account_id": intl2, "display_mode": "free_quota", "site": "International",
                     "windows": [{"label": "周期额度", "used_pct": 10.0}]},
                ]

        picked = asyncio.run(af.select_failover_account(
            db, "workbuddy", intl1, quota_inspector=Inspector()))
        assert picked and picked["account_id"] == intl2

        base = 1_800_000_000.0
        message = "You've hit your usage limit. Resets in 2h 15m"
        assert af.is_quota_exhausted_error(message) is True
        assert af.is_soft_quota_exhausted_content(message) is True
        entry = af.mark_account_exhausted(
            db, "workbuddy", intl1, "deepseek-v4.1-flash", reason=message, now=base)
        assert entry["bucket"] == "all"
        assert entry["until"] == pytest.approx(base + 8100, abs=2)
        hit = af.get_account_cooldown(db, "workbuddy", intl1, "glm-5.3-flash", now=base + 10)
        assert hit and hit["bucket"] == "all"

        message_iso = "Quota exceeded. Your limit will reset at 2026-12-16T08:00:00Z"
        entry2 = af.mark_account_exhausted(
            db, "workbuddy", intl2, "glm-5.3-flash", reason=message_iso, now=base)
        assert entry2["bucket"] == "all" and entry2["until"] > base + 30
    finally:
        db.close()
        af._MEM_EXHAUSTED.clear()
        af._MEM_CREDIT_SNAPSHOTS.clear()


def test_pty_workbuddy_international_auth_url_rewrite():
    from modules.pty_manager import InteractivePtySession

    query = "client_id=wb-test&redirect_uri=https%3A%2F%2Fwww.codebuddy.ai%2Fcb&state=a%2Bb&scope=x%20y"
    original = f"https://www.codebuddy.ai/oauth/authorize?{query}#section"
    expected = f"https://www.workbuddy.ai/oauth/authorize?{query}#section"
    session = InteractivePtySession(None, engine="workbuddy")
    assert session.extract_auth_hints(original + "\r\n") == {"url": expected}

    bare = "https://codebuddy.ai/login?next=%2Fapi%3Fx%3D1"
    session2 = InteractivePtySession(None, engine="workbuddy")
    assert session2.extract_auth_hints(bare + "\r\n") == {
        "url": "https://www.workbuddy.ai/login?next=%2Fapi%3Fx%3D1"
    }

    china = "https://www.codebuddy.cn/oauth/authorize?client_id=cn&state=1"
    session3 = InteractivePtySession(None, engine="workbuddy")
    assert session3.extract_auth_hints(china + "\r\n") == {"url": china}

    session4 = InteractivePtySession(None, engine="kimi")
    assert session4.extract_auth_hints(original + "\r\n") == {"url": original}

    session5 = InteractivePtySession(None, engine="workbuddy")
    assert session5.extract_auth_hints("https://www.codebuddy.ai.evil.example/auth?x=1\r\n") is None

    session6 = InteractivePtySession(None, engine="workbuddy")
    osc = f"\x1b]8;;{original}\x07授权\x1b]8;;\x07"
    assert session6.extract_auth_hints(osc) == {"url": expected}


def test_workbuddy_login_hints_split_by_site():
    from modules.config import ENGINE_SPECS

    wb = ENGINE_SPECS["workbuddy"]
    wb_intl = ENGINE_SPECS["workbuddy_intl"]
    hints = wb["login_hints"]
    assert "Chinese Site" in hints["China"] and "积分" in hints["China"]
    assert "到期" in hints["China"] and "签到" in hints["China"]
    intl = hints["International"]
    assert "International Site" in intl
    assert "www.workbuddy.ai" in intl
    assert "积分" in intl and "到期" in intl
    assert intl.count('（') == intl.count('）')
    assert "每日自动签到领 25 积分" in intl and "阶梯加赠" in intl and "0×" in intl
    assert "无每日签到" not in intl
    assert "\u7528\u91cf\u514d\u8d39" not in intl and "\u514d\u8d39\u9650\u989d" not in intl
    assert "周期额度" not in intl
    # 国内/国际入口与站点提示复用同一份精简文案，避免重复维护或拼接不一致。
    assert wb["login_hint"] == hints["China"]
    assert wb_intl["login_hint"] == intl
    assert wb_intl["login_hints"]["International"] == intl
    assert wb["login_hint"] != wb_intl["login_hint"]


_FRONTEND_SRC_FILES = [
    "00_state_markdown.js",
    "10_shell_threads.js",
    "20_messages_modes.js",
    "30_usage_analytics.js",
    "40_settings_history.js",
    "50_live_sessions.js",
    "60_composer_commands.js",
    "70_pty_bootstrap.js",
    "80_cowork_preview_board.js",
    "81_cowork_mcp_cli_cron.js",
    "82_native_client_bridge.js",
    "83_im_channels.js",
    "84_ux_palette_undo.js",
    "85_diff_annotations.js",
    "86_multi_chat_board.js",
    "90_events_init.js",
]


def _run_frontend_node(body: str) -> None:
    """直接拼接 static/src 源文件在 Node VM 中执行断言，不依赖未重建的 static/app.js。"""
    import json
    import subprocess

    root = Path(__file__).resolve().parent.parent
    script = r"""
'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = process.cwd();
const SRC_FILES = __SRC_FILES__;
const SOURCE = "(() => {\n  'use strict';\n" + SRC_FILES.map(name =>
  fs.readFileSync(path.join(ROOT, 'static', 'src', name), 'utf8')).join('') + '})();\n';
function makeNode(id) {
  const attrs = {};
  return {
    id, hidden: false, disabled: false, open: false, value: '', innerHTML: '', outerHTML: '', textContent: '',
    dataset: {}, style: {setProperty() {}, removeProperty() {}},
    classList: {add() {}, remove() {}, toggle() {}, contains: () => false},
    setAttribute(name, value) { attrs[name] = String(value); },
    getAttribute(name) { return attrs[name]; },
    removeAttribute(name) { delete attrs[name]; },
    hasAttribute(name) { return Object.hasOwn(attrs, name); },
    matches() { return false; }, addEventListener() {}, removeEventListener() {},
    focus() {}, blur() {}, click() {}, scrollIntoView() {},
    querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
    contains() { return false; }, appendChild() {}, replaceChildren() {}, remove() {},
    getBoundingClientRect() { return {top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0}; },
  };
}
function fixture() {
  const nodes = new Map();
  const store = new Map();
  const node = id => { if (!nodes.has(id)) nodes.set(id, makeNode(id)); return nodes.get(id); };
  let now = Date.now();
  const document = {
    hidden: false, visibilityState: 'visible', getElementById: node,
    createElement: id => makeNode(id || 'created'), querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {},
    documentElement: Object.assign(makeNode('html'), {dataset: {}}),
  };
  document.body = makeNode('body');
  const ctx = {
    console, innerWidth: 1280, innerHeight: 800, navigator: {},
    window: {
      addEventListener() {}, innerWidth: 1280, innerHeight: 800,
      matchMedia: () => ({matches: false, addEventListener() {}, addListener() {}, removeEventListener() {}}),
      requestIdleCallback() { return 0; }, cancelIdleCallback() {},
    },
    document, location: {protocol: 'http:', host: 'test.invalid', hash: ''},
    localStorage: {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k)},
    setTimeout() { return 0; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    queueMicrotask: callback => Promise.resolve().then(callback),
    WebSocket: class {}, XMLSerializer: class {serializeToString() { return ''; }},
    MutationObserver: class {observe() {} disconnect() {} takeRecords() { return []; }},
    ResizeObserver: class {observe() {} disconnect() {} unobserve() {}},
    Date: class extends Date { static now() { return now; } },
    sheet: (title, html) => { node('sheetBody').innerHTML = html; node('sheetTitle').textContent = title; },
    request: () => Promise.resolve({}),
  };
  const epilogue = `
    apiFetch = request; openSheet = sheet; overviewBound = true; overviewProgress = () => '';
    state.uiPrefs.drawer_open = false;
    Object.assign(globalThis, {state, renderQuotaCard, renderAccountRows, renderCompactAccountMetrics,
      renderCreditExpiries, renderCreditGroupsHtml, authContent, renderAuthServices});
  `;
  vm.runInNewContext(SOURCE.replace('  init();', epilogue), ctx);
  return {ctx, nodes, store, node};
}
__BODY__
"""
    script = script.replace("__SRC_FILES__", json.dumps(_FRONTEND_SRC_FILES)).replace("__BODY__", body)
    result = subprocess.run(["node", "-e", script], cwd=root, capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr


def test_frontend_workbuddy_settings_cards_use_concise_auth_detail():
    _run_frontend_node(r"""
const f = fixture();
const longChina = '点击打开终端启动 workbuddy，选择 Chinese Site（中国站）扫码授权；支持实时积分与到期明细展示，以及每日自动签到领 100 积分。';
const longIntl = '点击打开终端启动 workbuddy，选择 International Site（国际站）扫码授权，登录链接已自动改用 www.workbuddy.ai；支持实时积分与到期明细、每日自动签到领 25 积分及月累计阶梯加赠（0× 模型限时免费）。登录第 2 个及以上国际账号时，请复制终端登录链接到浏览器无痕窗口打开，避免复用 Cookie 绑回原账号。';
f.ctx.state.engines = [
  { id: 'workbuddy', name: 'WorkBuddy 国内', installed: true, logged_in: true,
    auth_detail: 'WorkBuddy 中国站已就绪 (acct-cn)', login_hint: longChina,
    login_hints: {China: longChina, International: longIntl} },
  { id: 'workbuddy_intl', name: 'WorkBuddy 国际', installed: true, logged_in: true,
    auth_detail: 'WorkBuddy 国际站已就绪 (acct-intl)', login_hint: longIntl,
    login_hints: {International: longIntl} },
];
f.ctx.state.engineAccounts = {
  workbuddy: {active: 'cn1', items: [{id: 'cn1', name: '中国号', site: 'China'}]},
  workbuddy_intl: {active: 'intl1', items: [{id: 'intl1', name: '国际号', site: 'International'}]},
};
f.ctx.state.workbuddyLoginTarget = null;
const html = f.ctx.renderAuthServices();
assert.match(html, /<div class="opt-sub">WorkBuddy 中国站已就绪 \(acct-cn\)<\/div>/);
assert.match(html, /<div class="opt-sub">WorkBuddy 国际站已就绪 \(acct-intl\)<\/div>/);
assert.doesNotMatch(html, /扫码授权/);
assert.doesNotMatch(html, /无痕窗口/);
assert.doesNotMatch(html, /复制终端登录链接/);
""")


def test_frontend_international_credits_and_free_quota_rendering():
    _run_frontend_node(r"""
const f = fixture();
const nowMs = Date.now();
const exp1 = new Date(nowMs + 10 * 86400000).toISOString();
const exp2 = new Date(nowMs + 20 * 86400000).toISOString();
const intlCredits = {
  engine: 'workbuddy_intl', name: 'WorkBuddy 国际', logged_in: true, site: 'International',
  display_mode: 'credits', billing_mode: 'credits', plan: '国际站 · Pro', account: 'intl@x',
  credits_total: 350, credits_capacity: '350', credits_used: '0', credits_used_pct: 0,
  credit_groups: [
    {name: '套餐基础积分', label: '套餐基础积分', remain: '100', total: '100', used: '0', used_pct: 0},
    {name: '平台奖励积分', label: '平台奖励积分', remain: '250', total: '250', used: '0', used_pct: 0},
  ],
  windows: [
    {label: '总可用积分 (Credits)', used_pct: 0, value_text: '剩余 350 / 350 (已用 0, 0%)', is_primary: true},
    {label: '套餐基础积分', used_pct: 0, value_text: '剩余 100 / 100 (已用 0, 0%)'},
    {label: '平台奖励积分', used_pct: 0, value_text: '剩余 250 / 250 (已用 0, 0%)'},
  ],
  credit_expiries: [
    {expires_at_iso: exp1, group: '平台奖励积分', package: '奖励积分包', remain: 250},
    {expires_at_iso: exp2, group: '套餐基础积分', package: '免费套餐订阅', remain: 100},
  ],
  nearest_expire_at_iso: exp1, checkin: null,
  account_id: 'intl1', account_label: '国际号', is_active: true,
};
f.ctx.state.engines = [];
f.ctx.state.exits = [];
f.ctx.state.gatewayBindings = {};
f.ctx.state.usageExpandedAccts = {};
f.ctx.state.usageShowAllAccts = {};
f.ctx.state.engineAccounts = {
  workbuddy_intl: {active: 'intl1', items: [{id: 'intl1', name: '国际号', site: 'International'}]},
};
f.ctx.state.accountQuotas = {workbuddy_intl: {accounts: [intlCredits]}};

const card = f.ctx.renderQuotaCard({...intlCredits, accounts_quotas: [intlCredits], account_count: 1});
assert.match(card, /剩余可用积分/);
assert.match(card, />350</);
assert.match(card, /套餐基础积分/);
assert.match(card, /平台奖励积分/);
assert.match(card, /最近到期/);
assert.match(card, /最近到期 · 250 积分/);
assert.match(card, /奖励积分包/);
assert.match(card, /其余 1 笔到期明细（共 100 积分）/);
assert.match(card, /免费套餐订阅/);
assert.doesNotMatch(card, /签到/);

const compactCredits = f.ctx.renderCompactAccountMetrics('workbuddy_intl', intlCredits);
assert.match(compactCredits, />350</);
assert.match(compactCredits, /积分/);
assert.match(compactCredits, /最近到期/);
assert.doesNotMatch(compactCredits, /签到/);

const rows = f.ctx.renderAccountRows('workbuddy_intl', f.ctx.state.engineAccounts.workbuddy_intl, 'official');
assert.match(rows, /总可用积分 350/);
assert.match(rows, /可用积分 350 \/ 总额 350/);
assert.match(rows, /套餐基础积分/);
assert.match(rows, /平台奖励积分/);
assert.match(rows, /最近到期 · 250 积分/);
assert.match(rows, /其余 1 笔到期明细/);
assert.match(rows, /免费套餐订阅/);
assert.doesNotMatch(rows, /签到/);

const intlSecond = {
  ...intlCredits, account_id: 'intl2', account_label: '国际号2', is_active: false,
  credits_total: 150, credits_capacity: '150', credit_expiries: [
    {expires_at_iso: exp2, group: '套餐基础积分', package: '免费套餐订阅', remain: 150},
  ], nearest_expire_at_iso: exp2,
  windows: [{label: '套餐基础积分', used_pct: 0, value_text: '剩余 150 / 150 (已用 0, 0%)', is_primary: true}],
  credit_groups: [{name: '套餐基础积分', label: '套餐基础积分', remain: '150', total: '150', used: '0', used_pct: 0}],
};
f.ctx.state.engineAccounts.workbuddy_intl = {active: 'intl1', items: [
  {id: 'intl1', name: '国际号', site: 'International'},
  {id: 'intl2', name: '国际号2', site: 'International'},
]};
f.ctx.state.accountQuotas.workbuddy_intl = {accounts: [intlCredits, intlSecond]};
const multi = f.ctx.renderQuotaCard({...intlCredits, accounts_quotas: [intlCredits, intlSecond], account_count: 2});
assert.match(multi, /2 号合计可用/);
assert.match(multi, /500/);
assert.match(multi, /套餐基础积分/);
assert.match(multi, /最近到期 · 250 积分/);
assert.doesNotMatch(multi, /签到/);
assert.doesNotMatch(multi, /国际站账号周期额度/);

// free_quota 降级展示兼容断言保留。
f.ctx.state.engineAccounts = {
  workbuddy: {active: 'a', items: [{id: 'a', name: '中国号', site: 'China'}, {id: 'b', name: '国际号', site: 'International'}]},
};
f.ctx.state.accountQuotas = {workbuddy: {accounts: []}};
const base = {engine: 'workbuddy', logged_in: true, site: 'International', display_mode: 'free_quota',
  billing_mode: 'free_quota', plan: '国际站 · Free', account: 'intl@x'};
const known = f.ctx.renderQuotaCard({...base, quota_known: true, limit_total: '1,000', limit_used: '250',
  limit_remaining: '750', limit_used_pct: 25,
  windows: [{label: '周期额度', kind: 'free_quota', used_pct: 25, value_text: '已用 250 / 总量 1,000 / 剩余 750',
    reset_at_iso: '2026-12-16T00:00:00Z', is_primary: true}], checkin: null});
assert.match(known, /周期额度/);
assert.match(known, /750/);
assert.doesNotMatch(known, /积分/);
assert.doesNotMatch(known, /加量包/);
assert.doesNotMatch(known, /签到/);
const unknown = f.ctx.renderQuotaCard({...base, quota_known: false, windows: [], note: '限额未知 / 待刷新', checkin: null});
assert.match(unknown, /限额未知 \/ 待刷新/);
assert.doesNotMatch(unknown, /积分/);
assert.doesNotMatch(unknown, /费用估算/);
const compact = f.ctx.renderCompactAccountMetrics('workbuddy', {...base, quota_known: true,
  limit_total: '1000', limit_used: '250', limit_remaining: '750', limit_used_pct: 25});
assert.match(compact, /周期额度/);
assert.match(compact, /750/);
assert.doesNotMatch(compact, /积分/);
const compactUnknown = f.ctx.renderCompactAccountMetrics('workbuddy', {...base, quota_known: false, windows: []});
assert.match(compactUnknown, /限额未知 \/ 待刷新/);
assert.doesNotMatch(compactUnknown, /积分/);
const rowsCn = f.ctx.renderAccountRows('workbuddy', {active: 'a', items: [{id: 'a', name: '中国号', site: 'China', exit_id: 'cloud_sg'}]}, 'official');
const rowsIntl = f.ctx.renderAccountRows('workbuddy_intl', {active: 'b', items: [{id: 'b', name: '国际号', site: 'International', exit_id: 'cloud_us'}]}, 'official');
assert.match(rowsCn, /data-account-row-site="China"/);
assert.match(rowsIntl, /data-account-row-site="International"/);
""")



def test_workbuddy_domain_exact_suffix_and_no_credential_mutation(tmp_path):
    from modules.usage_core import workbuddy_site_from_domain

    assert workbuddy_site_from_domain("www.codebuddy.ai") == "International"
    assert workbuddy_site_from_domain("https://API.WorkBuddy.AI.:443/login") == "International"
    assert workbuddy_site_from_domain("www.codebuddy.ai.evil.example") == ""
    assert workbuddy_site_from_domain("evilworkbuddy.ai") == ""
    assert workbuddy_site_from_domain("www.codebuddy.cn") == "China"
    assert workbuddy_site_from_domain("copilot.tencent.com") == "China"

    _write_auth(tmp_path, "www.codebuddy.ai.evil.example")
    auth_file = tmp_path / ".codebuddy" / "auth.json"
    before = auth_file.read_bytes()
    auth = inspect_workbuddy_local_auth(tmp_path)
    assert auth["logged_in"] is True
    assert auth["site"] == "China"
    assert auth_file.read_bytes() == before


def test_active_for_site_independent_fallback_and_site_edit(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    try:
        cn = ea.change(db, "workbuddy", name="中国站")["items"][-1]["id"]
        intl1 = ea.change(db, "workbuddy_intl", name="国际站一")["items"][-1]["id"]
        intl2 = ea.change(db, "workbuddy_intl", name="国际站二")["items"][-1]["id"]
        ea.change(db, "workbuddy", activate=cn)
        assert ea.active_for_site(db, "workbuddy", "China") == cn
        assert ea.active_for_site(db, "workbuddy", "International") in (intl1, intl2)
        ea.change(db, "workbuddy_intl", activate=intl2)
        group = ea.accounts(db, "workbuddy")
        assert group["site_active"]["China"] == cn
        assert group["site_active"]["International"] == intl2

        ea.change(db, "workbuddy", action="set_site", account_id=intl1, site="China")
        rows_cn = {row["id"]: row for row in ea.accounts(db, "workbuddy")["items"]}
        assert rows_cn[intl1]["site"] == "China"
        assert ea.active_for_site(db, "workbuddy", "China") == cn
        ea.change(db, "workbuddy", action="edit", account_id=intl1,
                  rename=(intl1, "改名中国站"), site="International")
        rows_intl = {row["id"]: row for row in ea.accounts(db, "workbuddy_intl")["items"]}
        assert rows_intl[intl1]["name"] == "改名中国站" and rows_intl[intl1]["site"] == "International"

        _write_auth(ea.home("workbuddy", intl1, tmp_path), "www.workbuddy.ai")
        ea.change(db, "workbuddy_intl", action="set_site", account_id=intl1, site="China")
        rows_intl = {row["id"]: row for row in ea.accounts(db, "workbuddy_intl")["items"]}
        assert rows_intl[intl1]["site"] == "International"
        assert ea.accounts(db, "workbuddy_intl")["site_active"]["International"] in (intl1, intl2)
    finally:
        db.close()


def test_http_account_list_exposes_site_metadata_and_set_site(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    router = LocalExitProxyRouter(port=0)
    client = TestClient(build_api_app(db, router, ThreadRunManager(db, router)),
                        client=("127.0.0.1", 50001))
    try:
        headers = {"X-Real-IP": "100.64.0.0"}
        first = client.post("/api/engine-accounts/workbuddy/add",
                            json={"name": "中国站"}, headers=headers).json()
        cn = first["items"][-1]["id"]
        second = client.post("/api/engine-accounts/workbuddy_intl/add",
                             json={"name": "国际站"}, headers=headers).json()
        intl = second["items"][-1]["id"]
        listed_cn = client.get("/api/engine-accounts/workbuddy", headers=headers).json()
        listed_intl = client.get("/api/engine-accounts/workbuddy_intl", headers=headers).json()
        assert listed_cn["active"] == cn
        assert listed_cn["active_site"] == "China"
        assert listed_intl["active"] == intl
        assert listed_intl["active_site"] == "International"
        assert listed_cn["site_active_ids"]["China"] == cn
        assert listed_cn["site_active_ids"]["International"] == intl
        assert listed_cn["items"][0]["active"] is True and listed_cn["items"][0]["site_active"] is True
        assert listed_intl["items"][0]["active"] is True and listed_intl["items"][0]["site_active"] is True

        changed = client.post("/api/engine-accounts/workbuddy/set_site",
                              json={"account_id": intl, "site": "China"}, headers=headers).json()
        rows = {row["id"]: row for row in changed["items"]}
        assert rows[intl]["site"] == "China"
        client.post("/api/engine-accounts/workbuddy/rename",
                    json={"account": intl, "name": "国际站改名", "site": "International"},
                    headers=headers)
        rows_intl = {row["id"]: row for row in client.get("/api/engine-accounts/workbuddy_intl", headers=headers).json()["items"]}
        assert rows_intl[intl]["name"] == "国际站改名" and rows_intl[intl]["site"] == "International"
    finally:
        client.close()
        db.close()


def test_international_endpoint_partial_plan_continues_fallback(tmp_path):
    checkin = SimpleNamespace(query_remote_status=AsyncMock(), public_summary=lambda: {})
    _write_auth(tmp_path, "www.codebuddy.ai")
    inspector = QuotaInspector(None, wb_checkin=checkin)
    calls: list[str] = []

    async def quota_request(exit_id, method, url, **kwargs):
        calls.append(url)
        if "www.workbuddy.ai" in url:
            # 仅返回套餐名但限额未知，必须继续尝试下一端点。
            return httpx.Response(200, json={"data": {"SubscriptionPackageName": "Free"}})
        return httpx.Response(200, json={
            "data": {"SubscriptionPackageName": "Free", "TotalLimit": 1000, "UsedQuota": 250},
        })

    inspector._quota_request = AsyncMock(side_effect=quota_request)
    card = asyncio.run(inspector._inspect_workbuddy_quota(tmp_path, force=True))
    assert card["site"] == "International"
    assert card["display_mode"] == "free_quota"
    assert card["billing_mode"] == "free_quota"
    assert card["quota_known"] is True
    assert card["limit_total"] == "1,000" and card["limit_used"] == "250"
    assert card["limit_used_pct"] == 25.0
    summary_urls = [url for url in calls if "get-user-resource-summary" in url]
    assert "www.workbuddy.ai" in summary_urls[0]
    assert "www.codebuddy.ai" in summary_urls[1]

    # 全部端点只有套餐名时回退 best_partial，保持限额未知与待刷新提示。
    calls.clear()

    async def partial_request(exit_id, method, url, **kwargs):
        calls.append(url)
        return httpx.Response(200, json={"data": {"SubscriptionPackageName": "Free"}})

    inspector._quota_request = AsyncMock(side_effect=partial_request)
    partial = asyncio.run(inspector._inspect_workbuddy_quota(tmp_path, force=True))
    assert partial["display_mode"] == "credits"
    assert partial["billing_mode"] == "credits"
    assert partial["quota_known"] is False
    assert partial["plan"] == "国际站 · Free"
    assert partial["limit_total"] is None and partial["limit_used_pct"] is None
    assert partial["credits_total"] is None and partial["credit_groups"] == []
    assert "限额未知" in partial["note"] and "待刷新" in partial["note"]
    assert len([url for url in calls if "get-user-resource-summary" in url]) >= 2


def test_international_quota_used_only_unknown_and_nested_no_double_count():
    from modules.usage_core import parse_workbuddy_international_quota

    used_only = parse_workbuddy_international_quota({
        "data": {"SubscriptionPackageName": "Free", "Usage": {"Used": 50}},
    })
    assert used_only["quota_known"] is False
    assert used_only["limit_total"] is None
    assert used_only["limit_remaining"] is None
    assert used_only["limit_used_pct"] is None
    assert used_only["windows"] == []
    assert used_only["free_quota"]["total"] is None
    assert used_only["free_quota"]["remaining"] is None
    assert used_only["free_quota"]["used_pct"] is None

    nested = parse_workbuddy_international_quota({
        "data": {
            "SubscriptionPackageName": "Free",
            "Summary": {
                "CycleTotalCapacity": 1000,
                "CycleUsedCapacity": 250,
                "Windows": [
                    {"GroupName": "Free", "CycleTotalCapacity": 1000, "CycleUsedCapacity": 250},
                ],
            },
        },
    })
    assert nested["quota_known"] is True
    assert nested["limit_total"] == "1,000"
    assert nested["limit_used"] == "250"
    assert nested["limit_remaining"] == "750"
    assert nested["limit_used_pct"] == 25.0
    assert nested["windows"][0]["label"] == "周期额度"


def test_workbuddy_free_quota_forecast_and_unknown_degrade(tmp_path):
    from modules.quota_forecast import attach_quota_forecasts

    db = HubDatabase(tmp_path / "forecast.db")
    try:
        known = {
            "engine": "workbuddy", "name": "WorkBuddy", "logged_in": True,
            "account_id": "a" * 32, "account": "国际号",
            "site": "International", "display_mode": "free_quota", "quota_known": True,
            "limit_used_pct": 25.0, "reset_at_iso": "2026-12-20T00:00:00Z",
            "windows": [{"label": "周期额度", "kind": "free_quota", "used_pct": 25.0,
                         "reset_at_iso": "2026-12-20T00:00:00Z"}],
        }
        unknown = {
            "engine": "workbuddy", "name": "WorkBuddy", "logged_in": True,
            "account_id": "b" * 32, "account": "未知号",
            "site": "International", "display_mode": "free_quota", "quota_known": False,
            "windows": [],
        }
        china = {
            "engine": "workbuddy", "name": "WorkBuddy", "logged_in": True,
            "account_id": "c" * 32, "site": "China", "display_mode": "credits",
            "windows": [{"label": "套餐积分", "used_pct": 20.0}],
        }
        enriched, summary = attach_quota_forecasts(db, [known, unknown, china], now_ts=1_797_000_000.0)
        assert enriched[2]["forecasts"] == []
        known_rows = enriched[0]["forecasts"]
        assert len(known_rows) == 1
        row = known_rows[0]
        assert row["site"] == "International" and row["display_mode"] == "free_quota"
        assert row["quota_known"] is True and row["used_pct"] == 25.0
        assert row["label"] == "周期额度"
        assert row["reset_at_iso"] == "2026-12-20T00:00:00Z"
        assert row["status"] == "available"
        unknown_rows = enriched[1]["forecasts"]
        assert len(unknown_rows) == 1
        urow = unknown_rows[0]
        assert urow["site"] == "International" and urow["display_mode"] == "free_quota"
        assert urow["quota_known"] is False and urow["used_pct"] is None
        assert urow["status"] == "unknown" and urow["note"] == "限额未知 / 待刷新"
        for item in (row, urow):
            assert not any(token in key.lower() for key in item for token in ("credit", "cost", "usd"))
            assert "积分" not in str(item.get("label", "")) and "费用" not in str(item.get("note", ""))
        assert all(item.get("site") == "International" for item in summary if item.get("engine") == "workbuddy")
    finally:
        db.close()


def test_failover_fail_closed_unknown_gateway_and_activate_guard(tmp_path, monkeypatch):
    from modules import account_failover as af
    from modules import gateway_bridge as gb

    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "HOME_DIR", tmp_path)
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    monkeypatch.setattr(af, "HOME_DIR", tmp_path)
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    db = HubDatabase(tmp_path / "hub.db")
    try:
        def add(name, site):
            eng = "workbuddy_intl" if site == "International" else "workbuddy"
            row = ea.change(db, eng, name=name)["items"][-1]
            _write_auth(ea.home(eng, row["id"], tmp_path),
                        "www.workbuddy.ai" if site == "International" else "copilot.tencent.com")
            return row["id"]

        cn1, cn2 = add("中国一", "China"), add("中国二", "China")
        intl1 = add("国际一", "International")
        unknown = ea.change(db, "workbuddy", name="未知站点")["items"][-1]["id"]
        raw_reg = db.get_setting(ea.INDEX)
        for item in raw_reg["workbuddy"]["items"]:
            if item["id"] == unknown:
                item.pop("site", None)
        db.set_setting(ea.INDEX, raw_reg)
        ea.change(db, "workbuddy", activate=cn1)

        class Inspector:
            async def inspect_engine_accounts(self, engine, *, force=False, live_agy=False):
                return [
                    {"account_id": cn1, "display_mode": "credits", "credits_total": 10, "site": "China"},
                    {"account_id": cn2, "display_mode": "credits", "credits_total": 20, "site": "China"},
                    {"account_id": intl1, "display_mode": "free_quota", "site": "International",
                     "windows": [{"label": "周期额度", "used_pct": 10.0}]},
                ]

        # 当前账号站点未知：拒绝自动切号，不因隔离域为空而放行候选。
        assert asyncio.run(af.select_failover_account(
            db, "workbuddy", unknown, quota_inspector=Inspector())) is None

        # 网关绑定账号无原生站点：同样拒绝。
        db.set_setting(gb.BINDINGS, {"workbuddy": {cn1: {"provider_id": "gw_test"}}})
        assert asyncio.run(af.select_failover_account(
            db, "workbuddy", cn1, quota_inspector=Inspector())) is None
        db.set_setting(gb.BINDINGS, {})

        # 跨站激活拒绝，同站激活通过并维护 site_active。
        with pytest.raises(ValueError):
            af.activate_failover_account(db, "workbuddy", intl1)
        result = af.activate_failover_account(db, "workbuddy", cn2)
        assert result["group"]["active"] == cn2
        assert result["group"]["site_active"]["China"] == cn2
        assert result["group"]["site_active"]["International"] == intl1
        with pytest.raises(ValueError):
            af.activate_failover_account(db, "workbuddy", unknown)
    finally:
        db.close()
        af._MEM_EXHAUSTED.clear()
        af._MEM_CREDIT_SNAPSHOTS.clear()


def test_rewrite_workbuddy_auth_url_gating_and_full_preservation():
    from modules.pty_manager import InteractivePtySession, rewrite_workbuddy_auth_url

    url = "https://www.codebuddy.ai:8443/oauth/authorize?client_id=wb&x=a%2Bb#section"
    expected = "https://www.workbuddy.ai:8443/oauth/authorize?client_id=wb&x=a%2Bb#section"
    assert rewrite_workbuddy_auth_url(url, "workbuddy") == expected
    assert rewrite_workbuddy_auth_url(url, "wb") == expected
    assert rewrite_workbuddy_auth_url(url, "WorkBuddy") == expected
    assert rewrite_workbuddy_auth_url(url, "") == url
    assert rewrite_workbuddy_auth_url(url, "kimi") == url

    # 空引擎 PTY 会话不得改写，即使链接属于 codebuddy.ai。
    session = InteractivePtySession(None, engine="")
    assert session.extract_auth_hints(url + "\r\n") == {"url": url}


def test_subagent_and_title_default_model_align_by_site(tmp_path, monkeypatch):
    from modules import subagent_harness as sh
    from modules import thread_titles as titles

    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "HOME_DIR", tmp_path / "home")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    pkg = tmp_path / "pkg"
    (pkg / "bin").mkdir(parents=True)
    binary = pkg / "bin" / "workbuddy"
    binary.write_text("", encoding="utf-8")
    (pkg / "product.json").write_text(json.dumps({"models": [{"id": "intl-only"}]}), encoding="utf-8")
    (pkg / "product.internal.json").write_text(json.dumps({"models": [{"id": "cn-only"}]}), encoding="utf-8")
    monkeypatch.setitem(titles.ENGINE_SPECS["workbuddy"], "binary", str(binary))
    monkeypatch.setitem(sh.ENGINE_SPECS["workbuddy"], "binary", str(binary))

    db = HubDatabase(tmp_path / "hub.db")
    try:
        cn = ea.change(db, "workbuddy", name="中国站")["items"][-1]["id"]
        intl = ea.change(db, "workbuddy_intl", name="国际站")["items"][-1]["id"]
        ea.change(db, "workbuddy", activate=cn)

        assert titles.resolve_title_targets(db, engine="workbuddy", account=cn)[0]["model"] == "cn-only"
        assert titles.resolve_title_targets(db, engine="workbuddy_intl", account=intl)[0]["model"] == "intl-only"

        cfg = sh.resolve_default_subagent_config(db, harness="workbuddy_intl", model="intl-only")
        assert cfg["account"] == intl
        cfg_cn = sh.resolve_default_subagent_config(db, harness="workbuddy", model="cn-only")
        assert cfg_cn["account"] == cn
        with pytest.raises(ValueError):
            sh.resolve_default_subagent_config(db, harness="workbuddy_intl", model="cn-only", account=intl)
    finally:
        db.close()


def test_main_turn_workbuddy_site_resolves_same_site_account(tmp_path, monkeypatch):
    from modules import account_failover as af
    from modules import cli_runners as cli

    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "HOME_DIR", home)
    monkeypatch.setattr(cli, "HOME_DIR", home)
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    monkeypatch.setattr(cli, "schedule_auto_title", lambda *a, **k: None)
    monkeypatch.setattr(af, "maybe_pre_switch_account", AsyncMock(return_value=None))
    db = HubDatabase(tmp_path / "hub.db")
    ws = tmp_path / "ws"
    ws.mkdir()
    router = LocalExitProxyRouter(port=0)

    async def fake_before_turn(_exit):
        return {"ok": True, "ip": "1.2.3.4"}

    monkeypatch.setattr(router, "before_turn", fake_before_turn)
    try:
        cn = ea.change(db, "workbuddy", name="中国站")["items"][-1]["id"]
        intl = ea.change(db, "workbuddy_intl", name="国际站")["items"][-1]["id"]
        ea.change(db, "workbuddy", activate=cn)
        runner = ThreadRunManager(db, router)
        calls = []

        async def fake_exec(*, acc, engine, **kwargs):
            calls.append(ea.active(db, engine))
            acc.content = "ok"
            return acc, 0, ""

        monkeypatch.setattr(runner, "_execute_cli_once", fake_exec)
        tid = db.create_thread(workspace_dir=str(ws), preferred_engine="workbuddy",
                               preferred_model="glm-5.3")["id"]

        async def run():
            await runner.start_turn(tid, "你好", "workbuddy", model="glm-5.3",
                                    workbuddy_site="International",
                                    exit_choice="cloud_sg", workspace_dir=str(ws))
            await runner._active_tasks[tid]

        asyncio.run(run())
        assert calls == [intl]
        # 全局激活账号不应被单轮站点选择污染。
        assert ea.accounts(db, "workbuddy")["active"] == cn
    finally:
        db.close()


def test_title_cli_binds_resolved_account_and_restores_thread_context(tmp_path, monkeypatch):
    from modules import cli_runners as cli_mod
    from modules import thread_titles as titles

    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "HOME_DIR", home)
    monkeypatch.setattr(cli_mod, "HOME_DIR", home)
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "title.db")
    try:
        cn = ea.change(db, "workbuddy", name="中国站")["items"][-1]["id"]
        intl = ea.change(db, "workbuddy_intl", name="国际站")["items"][-1]["id"]
        ea.change(db, "workbuddy", activate=cn)
        binary = tmp_path / "bin" / "workbuddy"
        binary.parent.mkdir()
        binary.write_text("", encoding="utf-8")
        monkeypatch.setitem(titles.ENGINE_SPECS["workbuddy"], "binary", str(binary))
        monkeypatch.setattr(cli_mod, "get_runner_user_env",
                            lambda: ({"HOME": str(home)}, None))

        captured_home = {}

        class FakeProc:
            returncode = 0
            pid = 999999

            async def communicate(self, _data):
                return "标题".encode("utf-8"), b""

            async def wait(self):
                return 0

        async def fake_exec(*cmd, env=None, **kwargs):
            captured_home["HOME"] = env.get("HOME")
            return FakeProc()

        monkeypatch.setattr(titles.asyncio, "create_subprocess_exec", fake_exec)
        targets = titles.resolve_title_targets(db, engine="workbuddy", account=intl)
        assert targets[0]["account"] == intl
        asyncio.run(titles._cli_title(db, LocalExitProxyRouter(port=0), targets[0], "摘录"))
        assert captured_home["HOME"] == str(ea.home("workbuddy", intl, home))

        # 重生成时按站点选出的账号需持久化，下一次无参重生成继续命中同一国际站账号。
        tid = db.create_thread(workspace_dir=str(tmp_path), title="旧标题", title_source="heuristic")["id"]
        db.add_message(tid, "user", "生成标题")
        db.add_message(tid, "assistant", "完成")
        used_accounts = []

        async def fake_cli_title(_db, _router, target, _excerpt):
            used_accounts.append(target.get("account"))
            return "新标题"

        monkeypatch.setattr(titles, "_cli_title", fake_cli_title)
        router = LocalExitProxyRouter(port=0)
        runner = ThreadRunManager(db, router)
        asyncio.run(titles._regenerate(
            db, router, runner, tid, engine="workbuddy", scope="all", site="International"))
        assert used_accounts[-1] == intl
        asyncio.run(titles._regenerate(db, router, runner, tid, engine="workbuddy", scope="all"))
        assert used_accounts[-1] == intl
    finally:
        db.close()


def test_international_quota_nested_used_only_and_total_only_pct_none():
    from modules.usage_core import parse_workbuddy_international_quota

    nested_used = parse_workbuddy_international_quota({
        "data": {
            "CycleUsedCapacity": 250,
            "Windows": [{"CycleTotalCapacity": 1000, "CycleUsedCapacity": 250}],
        },
    })
    assert nested_used["limit_used"] == "250"
    assert nested_used["limit_used_pct"] is None
    assert nested_used["quota_known"] is False

    total_only = parse_workbuddy_international_quota({
        "data": {"SubscriptionPackageName": "Free", "CycleTotalCapacity": 1000},
    })
    assert total_only["quota_known"] is True
    assert total_only["limit_total"] == "1,000"
    assert total_only["limit_used"] is None
    assert total_only["limit_remaining"] is None
    assert total_only["limit_used_pct"] is None
    assert total_only["free_quota"]["used_pct"] is None
    assert total_only["windows"][0]["used_pct"] is None
    assert "占比" not in total_only["windows"][0]["value_text"]


def test_international_quota_ignores_illegal_configured_endpoint(tmp_path):
    checkin = SimpleNamespace(query_remote_status=AsyncMock(), public_summary=lambda: {})
    # 凭证携带异常路径的国际站域名，应被忽略且不得请求该地址。
    _write_auth(tmp_path, "www.workbuddy.ai/evil")
    inspector = QuotaInspector(None, wb_checkin=checkin)
    calls: list[str] = []

    async def quota_request(exit_id, method, url, **kwargs):
        calls.append(url)
        return httpx.Response(503, json={})

    inspector._quota_request = AsyncMock(side_effect=quota_request)
    card = asyncio.run(inspector._inspect_workbuddy_quota(tmp_path, force=True))
    assert card["site"] == "International"
    assert card["quota_known"] is False
    summary_urls = [url for url in calls if "get-user-resource-summary" in url]
    assert all("evil" not in url for url in summary_urls)
    assert summary_urls == [
        "https://www.workbuddy.ai/billing/meter/get-user-resource-summary",
        "https://www.codebuddy.ai/billing/meter/get-user-resource-summary",
    ]
    assert "凭证 endpoint" in card["note"] or "endpoint" in str(card.get("error", ""))


def test_active_for_site_preserves_recorded_site_active_on_read(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    a, b = "1" * 32, "2" * 32
    db = HubDatabase(tmp_path / "site.db")
    try:
        db.set_setting(ea.INDEX, {"workbuddy": {
            "active": a,
            "site_active": {"China": b},
            "items": [
                {"id": a, "name": "A", "site": "China"},
                {"id": b, "name": "B", "site": "China"},
            ],
        }})
        # 读取规范化不得用全局 active=A 覆盖已记录的 site_active[China]=B。
        assert ea.active_for_site(db, "workbuddy", "China") == b
        group = ea.accounts(db, "workbuddy")
        assert group["site_active"]["China"] == b
        assert group["site_active_ids"]["China"] == b
        # 只有显式 activate 才更新对应站点的 site_active。
        group = ea.change(db, "workbuddy", activate=a)
        assert group["site_active"]["China"] == a
        assert ea.active_for_site(db, "workbuddy", "China") == a
    finally:
        db.close()


def _write_whitelisted_auth(home: Path, *, uid: str, domain: str, token: str) -> Path:
    """在 WorkBuddy 授权白名单目录写入测试凭据文件。"""
    auth_dir = home / ".local" / "share" / "CodeBuddyExtension" / "Data" / "Public" / "auth"
    auth_dir.mkdir(parents=True, exist_ok=True)
    path = auth_dir / "Tencent-Cloud.coding-copilot.info"
    path.write_text(
        json.dumps({
            "auth": {"accessToken": token, "domain": domain},
            "account": {"uid": uid, "nickname": "测试槽位"},
        }),
        encoding="utf-8",
    )
    return path


def test_archive_workbuddy_account_auth_whitelist_idempotent_and_preserves_metadata(tmp_path, monkeypatch):
    import stat

    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    try:
        acct = ea.change(db, "workbuddy_intl", name="国际槽位")["items"][-1]["id"]
        home = ea.home("workbuddy_intl", acct, tmp_path / "legacy")
        auth_file = _write_whitelisted_auth(
            home, uid="u-archive-1", domain="www.codebuddy.ai", token="wb_test_token_123456")
        local_storage = home / ".codebuddy" / "local_storage"
        local_storage.mkdir(parents=True)
        token_cache = local_storage / "entry_auth.info"
        token_cache.write_text(
            json.dumps({"accessToken": "wb_test_token_654321", "scope": "test"}),
            encoding="utf-8",
        )
        model_cache = local_storage / "entry_models.info"
        model_cache.write_text(
            json.dumps({"models": ["gpt-test"], "updatedAt": 1}),
            encoding="utf-8",
        )
        settings = home / ".codebuddy" / "settings.json"
        settings.write_text(json.dumps({"theme": "light"}), encoding="utf-8")

        assert inspect_workbuddy_local_auth(home)["logged_in"] is True

        result = ea.archive_workbuddy_account_auth(db, acct)

        assert result["archived"] is True
        trash_dir = Path(result["trash_dir"])
        assert trash_dir.parent == ea._trash_root()
        assert trash_dir.name.startswith(f"workbuddy-auth-{acct}-")
        assert stat.S_IMODE(trash_dir.stat().st_mode) == 0o700
        expected_rel = {
            auth_file.relative_to(home).as_posix(),
            token_cache.relative_to(home).as_posix(),
        }
        assert set(result["files"]) == expected_rel
        for rel in expected_rel:
            archived = trash_dir / rel
            assert archived.is_file()
            assert stat.S_IMODE(archived.stat().st_mode) == 0o600
            assert not (home / rel).exists()

        assert home.is_dir()
        assert inspect_workbuddy_local_auth(home)["logged_in"] is False
        rows = {row["id"]: row for row in ea.accounts(db, "workbuddy_intl")["items"]}
        assert rows[acct]["name"] == "国际槽位"
        assert rows[acct]["site"] == "International"
        assert settings.is_file()
        assert json.loads(settings.read_text(encoding="utf-8")) == {"theme": "light"}
        assert model_cache.is_file()
        assert not (trash_dir / model_cache.relative_to(home)).exists()

        again = ea.archive_workbuddy_account_auth(db, acct)
        assert again == {"archived": False, "files": []}
        assert list(ea._trash_root().glob(f"workbuddy-auth-{acct}-*")) == [trash_dir]
    finally:
        db.close()


def test_archive_workbuddy_account_auth_rejects_default_slot(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: True)
    db = HubDatabase(tmp_path / "hub.db")
    try:
        assert any(row["id"] == ea.DEFAULT for row in ea.accounts(db, "workbuddy")["items"])
        with pytest.raises(ValueError, match="默认账号槽位"):
            ea.archive_workbuddy_account_auth(db, ea.DEFAULT)
        assert not ea._trash_root().exists()
    finally:
        db.close()


def test_http_workbuddy_duplicate_binding_and_rebind(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    router = LocalExitProxyRouter(port=0)
    client = TestClient(build_api_app(db, router, ThreadRunManager(db, router)),
                        client=("127.0.0.1", 50002))
    headers = {"X-Real-IP": "100.64.0.0"}
    try:
        first = client.post("/api/engine-accounts/workbuddy_intl/add",
                            json={"name": "国际槽位一"},
                            headers=headers).json()
        slot_a = first["items"][-1]["id"]
        second = client.post("/api/engine-accounts/workbuddy_intl/add",
                             json={"name": "国际槽位二"},
                             headers=headers).json()
        slot_b = second["items"][-1]["id"]
        for slot in (slot_a, slot_b):
            home = ea.home("workbuddy_intl", slot, tmp_path / "legacy")
            _write_whitelisted_auth(
                home, uid="u-dup-1", domain="www.codebuddy.ai", token="wb_test_token_123456")

        raw_before = db.get_setting(ea.INDEX)
        listed = client.get("/api/engine-accounts/workbuddy_intl", headers=headers)
        assert listed.status_code == 200
        body = listed.json()
        rows = {row["id"]: row for row in body["items"]}
        for slot, peer in ((slot_a, slot_b), (slot_b, slot_a)):
            assert rows[slot]["logged_in"] is True
            assert rows[slot]["duplicate_binding"] is True
            assert rows[slot]["duplicate_peers"] == [rows[peer]["name"]]
            assert "access_token" not in rows[slot]
        assert "wb_test_token_123456" not in listed.text
        assert db.get_setting(ea.INDEX) == raw_before
        persisted = json.dumps(db.get_setting(ea.INDEX), ensure_ascii=False)
        assert "duplicate_binding" not in persisted and "access_token" not in persisted

        rebound = client.post("/api/engine-accounts/workbuddy_intl/rebind",
                              json={"account": slot_a}, headers=headers)
        assert rebound.status_code == 200
        payload = rebound.json()
        assert payload.get("rebind_archived") is True
        rows = {row["id"]: row for row in payload["items"]}
        assert rows[slot_a]["logged_in"] is False
        assert rows[slot_a]["duplicate_binding"] is False
        assert rows[slot_a]["duplicate_peers"] == []
        assert rows[slot_b]["logged_in"] is True
        assert rows[slot_b]["duplicate_binding"] is False
        assert rows[slot_b]["duplicate_peers"] == []
        assert rows[slot_a]["site"] == "International"
        assert "wb_test_token_123456" not in rebound.text
        assert list(ea._trash_root().glob(f"workbuddy-auth-{slot_a}-*"))
    finally:
        client.close()
        db.close()
