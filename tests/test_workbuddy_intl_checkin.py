"""WorkBuddy 国际站签到与双站隔离系统测试。"""

from __future__ import annotations

import asyncio
import datetime
import json
from types import SimpleNamespace

import httpx
import pytest

from modules import engine_accounts as ea
from modules import workbuddy_checkin as wb
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.workbuddy_checkin import (
    EXIT_THROTTLE_SETTING_KEY,
    SETTING_KEY,
    USAGE_SETTING_KEY,
    WorkBuddyCheckinManager,
)

DAY = datetime.date(2026, 12, 16)


def _ts(hour: int = 10) -> float:
    return datetime.datetime(DAY.year, DAY.month, DAY.day, hour, tzinfo=wb.TZ_CN).timestamp()


def _write_auth(home, domain: str) -> None:
    auth_dir = home / ".codebuddy"
    auth_dir.mkdir(parents=True, exist_ok=True)
    (auth_dir / "auth.json").write_text(json.dumps({
        "auth": {"accessToken": "wb_test_token_123456", "domain": domain},
        "account": {"uid": "u-test", "nickname": "测试账号"},
    }), encoding="utf-8")


@pytest.fixture
def sandbox(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(ea, "HOME_DIR", home)
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(wb, "_get_tailai_home", lambda: home)
    monkeypatch.setattr(wb.time, "time", lambda: _ts())
    db = HubDatabase(tmp_path / "hub.db")
    try:
        yield SimpleNamespace(db=db, home=home, tmp=tmp_path)
    finally:
        db.close()


def _manager(sandbox):
    return WorkBuddyCheckinManager(sandbox.db, LocalExitProxyRouter(port=0))


def _milestones():
    return [
        {"days": 3, "type": "cumulative", "credit": 50, "claimed": False},
        {"days": 7, "type": "cumulative", "credit": 50, "claimed": False},
        {"days": 14, "type": "cumulative", "credit": 100, "claimed": False},
    ]


def test_default_account_state_usage_and_cache_are_isolated(sandbox, monkeypatch):
    """双站 default 状态、使用信号与缓存零撞键，国内历史键保持原样。"""
    db = sandbox.db
    mgr = _manager(sandbox)
    cn = mgr.get_state("default", engine="workbuddy")
    cn["last_message"] = "国内旧状态"
    mgr.save_state(cn, "default", engine="workbuddy")
    intl = mgr.get_state("default", engine="workbuddy_intl")
    intl["last_message"] = "国际独立状态"
    mgr.save_state(intl, "default", engine="workbuddy_intl")

    assert db.get_setting(SETTING_KEY)["last_message"] == "国内旧状态"
    assert db.get_setting(f"{SETTING_KEY}:intl:default")["last_message"] == "国际独立状态"
    assert mgr.get_state("default", engine="workbuddy")["daily_credit"] == 100
    assert mgr.get_state("default", engine="workbuddy_intl")["daily_credit"] == 25

    site = {"value": "China"}

    def fake_auth(_home):
        return {"logged_in": True, "access_token": "token_123456", "site": site["value"],
                "endpoint": "https://www.workbuddy.ai" if site["value"] == "International" else "https://www.codebuddy.cn"}

    monkeypatch.setattr(wb, "inspect_workbuddy_local_auth", fake_auth)
    assert wb.record_workbuddy_account_usage(db, "default", engine="workbuddy", now_ts=_ts()) is True
    site["value"] = "International"
    assert wb.record_workbuddy_account_usage(db, "default", engine="workbuddy_intl", now_ts=_ts()) is True
    assert db.get_setting(USAGE_SETTING_KEY) is not None
    assert db.get_setting(f"{USAGE_SETTING_KEY}:intl:default") is not None

    async def fake_post(url, *, headers, timeout, account_id=None):
        credit = 25 if "workbuddy.ai" in url else 100
        return httpx.Response(200, json={"code": 0, "data": {
            "active": True, "today_checked_in": False, "today_credit": credit,
        }})

    monkeypatch.setattr(mgr, "_post_checkin", fake_post)
    site["value"] = "China"
    asyncio.run(mgr.query_remote_status(force=True, account_id="default", engine="workbuddy"))
    site["value"] = "International"
    asyncio.run(mgr.query_remote_status(force=True, account_id="default", engine="workbuddy_intl"))
    assert ("workbuddy", "default") in mgr._status_cache
    assert ("workbuddy_intl", "default") in mgr._status_cache
    assert mgr._status_cache[("workbuddy", "default")]["data"]["daily_credit"] == 100
    assert mgr._status_cache[("workbuddy_intl", "default")]["data"]["daily_credit"] == 25


def test_shared_default_slot_belongs_only_to_real_auth_site(sandbox, monkeypatch):
    """共享 default 物理槽位只枚举一次，并归属凭据真实站点。"""
    mgr = _manager(sandbox)
    monkeypatch.setattr(ea, "accounts", lambda _db, _engine: {"items": [{"id": "default"}]})
    monkeypatch.setattr(wb, "inspect_workbuddy_local_auth", lambda _home: {
        "logged_in": True, "access_token": "token_123456", "site": "International",
    })
    assert mgr._registered_accounts() == [("workbuddy_intl", "default")]


def test_remote_contract_preserves_zero_and_inactive(sandbox, monkeypatch):
    """国际站完整解析新契约，合法 0 不被默认 25 覆盖，活动关闭被记录。"""
    mgr = _manager(sandbox)
    monkeypatch.setattr(wb, "inspect_workbuddy_local_auth", lambda _home: {
        "logged_in": True, "access_token": "token_123456", "site": "International",
        "endpoint": "",
    })

    async def fake_post(url, *, headers, timeout, account_id=None):
        assert url.startswith("https://www.workbuddy.ai/")
        return httpx.Response(200, json={"code": 0, "data": {
            "active": False, "today_checked_in": False, "daily_credit": 25,
            "today_credit": 0, "cumulative_days": 3, "total_credits": 75,
            "bonus_credit": 50, "tomorrow_credit": 0, "streak_days": 0,
            "milestones": _milestones(),
        }})

    monkeypatch.setattr(mgr, "_post_checkin", fake_post)
    result = asyncio.run(mgr.query_remote_status(force=True, account_id="default", engine="workbuddy_intl"))
    assert result["active"] is False
    assert result["daily_credit"] == 0 and result["tomorrow_credit"] == 0
    assert result["cumulative_days"] == 3 and result["total_credits"] == 75
    assert result["bonus_credit"] == 50
    assert [m["days"] for m in result["milestones"]] == [3, 7, 14]
    assert mgr.get_state("default", engine="workbuddy_intl")["active"] is False


def test_claim_uses_authoritative_zero_bonus_and_milestones(sandbox, monkeypatch):
    """领取响应优先采用权威积分与累计天数，并推进 3/7/14 天里程碑。"""
    mgr = _manager(sandbox)
    monkeypatch.setattr(wb, "inspect_workbuddy_local_auth", lambda _home: {
        "logged_in": True, "access_token": "token_123456", "site": "International",
        "endpoint": "https://www.workbuddy.ai",
    })

    async def fake_post(url, *, headers, timeout, account_id=None):
        if "checkin-activity-status" in url:
            return httpx.Response(200, json={"code": 0, "data": {
                "active": True, "today_checked_in": False, "today_credit": 0,
                "cumulative_days": 6, "milestones": _milestones(),
            }})
        return httpx.Response(200, json={"code": 0, "data": {
            "credit": 0, "daily_credit": 0, "bonus_credit": 50,
            "streak_days": 1, "cumulative_days": 7, "total_credits": 175,
            "tomorrow_credit": 25,
        }})

    monkeypatch.setattr(mgr, "_post_checkin", fake_post)
    result = asyncio.run(mgr.claim_daily_credit(account_id="default", engine="workbuddy_intl"))
    assert result["ok"] is True and result["credit"] == 0
    checkin = result["checkin"]
    assert checkin["daily_credit"] == 0
    assert checkin["bonus_credit"] == 50 and checkin["total_credits"] == 175
    assert checkin["cumulative_days"] == 7
    assert [m["claimed"] for m in checkin["milestones"]] == [True, True, False]
    assert "基础 +0 积分" in result["message"] and "加赠 +50 积分" in result["message"]


def test_exit_throttle_is_shared_across_managers_and_isolated_per_exit(sandbox, monkeypatch):
    """同出口跨管理器共享间隔，不同出口独立放行，数据库异常降级为进程内节流。"""
    mgr = _manager(sandbox)
    peer_db = HubDatabase(sandbox.tmp / "hub.db")
    other = WorkBuddyCheckinManager(peer_db, LocalExitProxyRouter(port=0))
    exit_id = {"value": "exit-a"}
    monkeypatch.setattr(mgr, "_checkin_exit_id", lambda _acct, _engine=None: exit_id["value"])
    monkeypatch.setattr(other, "_checkin_exit_id", lambda _acct, _engine=None: exit_id["value"])

    assert mgr._reserve_auto_attempt("default", _ts(), engine="workbuddy") == 0
    assert other._reserve_auto_attempt("default", _ts() + 10, engine="workbuddy_intl") > 80
    assert mgr._last_auto_attempt_ts == _ts()
    assert 90 <= mgr._auto_gap_sec <= 210
    assert sandbox.db.get_setting(EXIT_THROTTLE_SETTING_KEY)["exit-a"]["last_ts"] == _ts()
    peer_db.close()

    exit_id["value"] = "exit-b"
    assert mgr._reserve_auto_attempt("default", _ts() + 10, engine="workbuddy_intl") == 0

    class BrokenDB:
        read_only = True

        def get_setting(self, _key):
            raise RuntimeError("只读降级")

        def set_setting(self, _key, _value):
            raise RuntimeError("只读降级")

    degraded = WorkBuddyCheckinManager(BrokenDB(), LocalExitProxyRouter(port=0))
    monkeypatch.setattr(degraded, "_checkin_exit_id", lambda _acct, _engine=None: "exit-a")
    assert degraded._reserve_auto_attempt("default", _ts() + 20) == 0
    assert degraded._reserve_auto_attempt("default", _ts() + 30) > 80


def test_mixed_background_scan_covers_both_sites(sandbox):
    """双站混合后台巡检均可发现使用中到期账号，并使用各自使用键。"""
    db = sandbox.db
    cn = ea.change(db, "workbuddy", name="中国站")["items"][-1]["id"]
    intl = ea.change(db, "workbuddy_intl", name="国际站")["items"][-1]["id"]
    _write_auth(ea.home("workbuddy", cn, sandbox.home), "www.codebuddy.cn")
    _write_auth(ea.home("workbuddy_intl", intl, sandbox.home), "www.workbuddy.ai")
    mgr = _manager(sandbox)
    today = wb._today_cn_str(_ts())
    for eng, acct in (("workbuddy", cn), ("workbuddy_intl", intl)):
        st = mgr.get_state(acct, engine=eng)
        st.update(auto_enabled=True, user_toggled=True, last_claim_date="",
                  next_run_ts=_ts() + 3600, next_run_date=today)
        mgr.save_state(st, acct, engine=eng)
    db.set_setting(f"{USAGE_SETTING_KEY}:intl:{intl}", {
        "date": today, "used_at": _ts() - 20, "target_ts": _ts() - 10,
    })

    due_in_use, due_random, _ = mgr._scan_due_accounts(_ts())
    assert due_in_use == (intl, _ts() - 20)
    assert due_random is None
    assert mgr._has_new_usage_signal(_ts()) is True
