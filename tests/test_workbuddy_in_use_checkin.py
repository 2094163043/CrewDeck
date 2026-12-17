"""WorkBuddy「当天使用中签到 + 未用随机签到」专项单元测试。

全部用例运行在临时 SQLite 库与本地假凭据上，签到 HTTP 请求统一替换为内存响应，
不发起任何真实外网请求。
"""

from __future__ import annotations

import asyncio
import datetime
import json
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from modules import engine_accounts as ea
from modules import workbuddy_checkin as wbmod
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.workbuddy_checkin import (
    SETTING_KEY,
    USAGE_SETTING_KEY,
    WorkBuddyCheckinManager,
)

TZ_CN = wbmod.TZ_CN
# 固定一个自然日内的参考时间，避免测试受真实时钟影响。
DAY = datetime.date(2026, 12, 9)


def _cn_ts(hour: int, minute: int) -> float:
    """构造指定 UTC+8 时刻的时间戳。"""
    dt = datetime.datetime(DAY.year, DAY.month, DAY.day, hour, minute, tzinfo=TZ_CN)
    return dt.timestamp()


def _write_auth(home, domain: str = "www.codebuddy.cn") -> None:
    """在账号目录写入本地登录凭据，供真实鉴权解析使用。"""
    auth_dir = home / ".codebuddy"
    auth_dir.mkdir(parents=True, exist_ok=True)
    (auth_dir / "auth.json").write_text(
        json.dumps({
            "auth": {"accessToken": "wb_test_token_123456", "domain": domain},
            "account": {"uid": "u-wb-1", "nickname": "签到测试账号"},
        }),
        encoding="utf-8",
    )


@pytest.fixture
def sandbox(tmp_path, monkeypatch):
    """隔离账号根目录、HOME 与数据库，保证不触碰真实环境。"""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(ea, "HOME_DIR", home)
    monkeypatch.setattr(ea, "ROOT", home / ".engine-accounts")
    monkeypatch.setattr(wbmod, "_get_tailai_home", lambda: home)
    _write_auth(home)
    db_path = tmp_path / "data" / "hub.db"
    db = HubDatabase(db_path)
    try:
        yield SimpleNamespace(db=db, home=home, tmp=tmp_path, path=db_path)
    finally:
        db.close()


class _Clock:
    """可推进的假时钟，供 _loop 与签到逻辑共用。"""

    def __init__(self, ts: float) -> None:
        self.now = float(ts)

    def time(self) -> float:
        return self.now


def _install_clock(monkeypatch, ts: float) -> _Clock:
    """把签到模块的 time.time 替换为假时钟。"""
    clock = _Clock(ts)
    monkeypatch.setattr(wbmod.time, "time", clock.time)
    return clock


def _seed(manager: WorkBuddyCheckinManager, acct: str, **fields) -> dict:
    """基于默认状态写入指定字段，作为用例初始数据库状态。"""
    st = manager.get_state(acct)
    st.update(fields)
    manager.save_state(st, acct)
    return st


def _add_account(db: HubDatabase, home, name: str, domain: str = "www.codebuddy.cn") -> str:
    """新增扩展账号并写入指定站点凭据。"""
    group = ea.change(db, "workbuddy", name=name)
    acct = group["items"][-1]["id"]
    _write_auth(ea.home("workbuddy", acct, home), domain)
    return acct


def _fake_post(*, credit: int = 100, streak: int = 0):
    """构造签到两步请求的假响应：状态查询未签，领取成功。"""

    async def post(url, *, headers, timeout, account_id=None):
        if "checkin-activity-status" in url:
            return httpx.Response(200, json={
                "code": 0,
                "data": {
                    "active": True,
                    "today_checked_in": False,
                    "today_credit": credit,
                    "streak_days": streak,
                },
            })
        return httpx.Response(200, json={"code": 0, "data": {"credit": credit}})

    return post


def _drive_loop(manager, clock, monkeypatch, stop, *, step: float = 20.0, iterations: int = 240) -> None:
    """以假时钟推进 _loop，直到 stop() 成立后取消任务。"""
    real_sleep = asyncio.sleep

    async def fake_sleep(_delay):
        clock.now += step
        await real_sleep(0)

    monkeypatch.setattr(wbmod.asyncio, "sleep", fake_sleep)

    async def scenario():
        task = asyncio.create_task(manager._loop())
        try:
            for _ in range(iterations):
                await real_sleep(0)
                if stop():
                    break
        finally:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    asyncio.run(scenario())


def test_in_use_checkin_triggers_during_usage(sandbox, monkeypatch):
    """登记使用信号后，_loop 在 3~12 秒到点以 in_use 触发并滚动到明日排期。"""
    clock = _install_clock(monkeypatch, _cn_ts(10, 0))
    today = wbmod._today_cn_str(clock.now)
    mgr = WorkBuddyCheckinManager(sandbox.db, LocalExitProxyRouter(port=0))
    monkeypatch.setattr(mgr, "_post_checkin", _fake_post())
    _seed(mgr, "default", auto_enabled=True, user_toggled=True,
          last_claim_date="", paused_reason="", next_run_ts=0, next_run_date="")
    mgr.ensure_schedule(clock.now)

    assert wbmod.record_workbuddy_account_usage(sandbox.db, "default", now_ts=clock.now) is True
    usage = sandbox.db.get_setting(USAGE_SETTING_KEY)
    assert 3 <= usage["target_ts"] - clock.now <= 12
    assert usage["date"] == today

    _drive_loop(mgr, clock, monkeypatch,
                lambda: mgr.get_state("default").get("last_trigger") == "in_use")

    st = mgr.get_state("default")
    assert st["last_trigger"] == "in_use"
    assert "使用中自动签到" in st["last_message"]
    assert st["last_claim_date"] == today
    assert st["streak_days"] == 1
    # 领取后排期必须滚到明日，且时间戳晚于本次领取时刻。
    tomorrow = (datetime.datetime.fromtimestamp(st["last_claim_ts"], TZ_CN)
                + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    assert st["next_run_date"] == tomorrow
    assert float(st["next_run_ts"]) > float(st["last_claim_ts"])


def test_unused_account_falls_back_to_random_schedule(sandbox, monkeypatch):
    """未产生使用信号的账号保持 09:20~21:35 随机排期，到点以 auto 触发。"""
    clock = _install_clock(monkeypatch, _cn_ts(10, 0))
    today = wbmod._today_cn_str(clock.now)
    mgr = WorkBuddyCheckinManager(sandbox.db, LocalExitProxyRouter(port=0))
    monkeypatch.setattr(mgr, "_post_checkin", _fake_post())
    scheduled = mgr.ensure_schedule(clock.now, account_id="default")

    local = datetime.datetime.fromtimestamp(scheduled["next_run_ts"], TZ_CN)
    assert local.strftime("%Y-%m-%d") == today
    seconds = local.hour * 3600 + local.minute * 60 + local.second
    assert wbmod.WINDOW_START_SEC <= seconds <= wbmod.WINDOW_END_SEC

    _seed(mgr, "default", next_run_ts=clock.now - 1, next_run_date=today)
    _drive_loop(mgr, clock, monkeypatch,
                lambda: mgr.get_state("default").get("last_trigger") == "auto")

    st = mgr.get_state("default")
    assert st["last_trigger"] == "auto"
    assert "自动随机签到" in st["last_message"]
    assert st["last_claim_date"] == today
    # 未使用账号不应留下任何使用信号键。
    assert sandbox.db.get_setting(USAGE_SETTING_KEY) is None


def test_cross_process_usage_signal_isolated_from_state(sandbox, monkeypatch):
    """使用信号只写独立键，另一实例通过 peer_data_version 感知并触发 in_use。"""
    clock = _install_clock(monkeypatch, _cn_ts(11, 0))
    today = wbmod._today_cn_str(clock.now)
    mgr_a = WorkBuddyCheckinManager(sandbox.db, LocalExitProxyRouter(port=0))
    _seed(mgr_a, "default", auto_enabled=True, user_toggled=True, last_claim_date="",
          streak_days=7, next_run_ts=clock.now + 3600, next_run_date=today,
          last_message="历史状态")
    state_before = sandbox.db.get_setting(SETTING_KEY)

    db_b = HubDatabase(sandbox.path)
    mgr_b = WorkBuddyCheckinManager(db_b, LocalExitProxyRouter(port=0))
    try:
        version_before = db_b.peer_data_version()
        assert wbmod.record_workbuddy_account_usage(sandbox.db, "default", now_ts=clock.now) is True

        # 主状态一字节未变，信号只落在 wb_checkin_usage。
        assert sandbox.db.get_setting(SETTING_KEY) == state_before
        usage = sandbox.db.get_setting(USAGE_SETTING_KEY)
        assert usage["target_ts"] > clock.now

        # 另一实例观察到跨进程写入并识别出新使用信号。
        assert db_b.peer_data_version() != version_before
        assert mgr_b._has_new_usage_signal(clock.now) is True
        assert mgr_b.get_state("default")["streak_days"] == 7

        monkeypatch.setattr(mgr_b, "_post_checkin", _fake_post(streak=7))
        _drive_loop(mgr_b, clock, monkeypatch,
                    lambda: mgr_b.get_state("default").get("last_trigger") == "in_use")

        st = mgr_b.get_state("default")
        assert st["last_trigger"] == "in_use"
        assert st["streak_days"] == 8
        assert st["last_claim_date"] == today
    finally:
        db_b.close()


def test_already_claimed_or_pending_does_not_rewrite_db(sandbox, monkeypatch):
    """当日已签或已有待执行信号时重复调用返回 False 且零写库。"""
    clock = _install_clock(monkeypatch, _cn_ts(12, 0))
    today = wbmod._today_cn_str(clock.now)
    mgr = WorkBuddyCheckinManager(sandbox.db, LocalExitProxyRouter(port=0))
    _seed(mgr, "default", auto_enabled=True, user_toggled=True, last_claim_date=today)

    revision = sandbox.db.revision()
    assert wbmod.record_workbuddy_account_usage(sandbox.db, "default", now_ts=clock.now) is False
    assert sandbox.db.get_setting(USAGE_SETTING_KEY) is None
    assert sandbox.db.revision() == revision

    # 已存在未尝试过的有效信号：不得覆盖其 target_ts。
    _seed(mgr, "default", last_claim_date="", last_in_use_attempt_ts=0)
    original = {"date": today, "used_at": clock.now - 10, "target_ts": clock.now + 60}
    sandbox.db.set_setting(USAGE_SETTING_KEY, original)
    revision = sandbox.db.revision()
    assert wbmod.record_workbuddy_account_usage(sandbox.db, "default", now_ts=clock.now) is False
    assert sandbox.db.get_setting(USAGE_SETTING_KEY) == original
    assert sandbox.db.revision() == revision


def test_disabled_paused_and_international_supported(sandbox, monkeypatch):
    """停用与风控熔断仍阻断；国际站登记独立使用信号并触发使用中签到。"""
    clock = _install_clock(monkeypatch, _cn_ts(13, 0))
    mgr = WorkBuddyCheckinManager(sandbox.db, LocalExitProxyRouter(port=0))
    wake = Mock()
    monkeypatch.setattr(mgr, "_signal_wake", wake)

    # 用户手动关闭自动签到。
    _seed(mgr, "default", auto_enabled=False, user_toggled=True, last_claim_date="")
    assert wbmod.record_workbuddy_account_usage(sandbox.db, "default", now_ts=clock.now) is False
    assert mgr.notify_account_used("default", now_ts=clock.now) is False
    assert sandbox.db.get_setting(USAGE_SETTING_KEY) is None
    wake.assert_not_called()

    # 11140 风控熔断。
    _seed(mgr, "default", auto_enabled=True, user_toggled=True,
          paused_reason="接口返回风控限制 (11140)，已自动熔断暂停")
    assert wbmod.record_workbuddy_account_usage(sandbox.db, "default", now_ts=clock.now) is False
    assert mgr.notify_account_used("default", now_ts=clock.now) is False
    assert sandbox.db.get_setting(USAGE_SETTING_KEY) is None
    wake.assert_not_called()

    # 国际站账号使用独立 settings/usage 键，可正常登记并唤醒巡检。
    intl = _add_account(sandbox.db, sandbox.home, "国际站账号", domain="www.codebuddy.ai")
    _seed(mgr, intl, auto_enabled=True, user_toggled=True, last_claim_date="")
    intl_usage_key = f"{USAGE_SETTING_KEY}:intl:{intl}"
    assert wbmod.record_workbuddy_account_usage(sandbox.db, intl, now_ts=clock.now) is True
    assert mgr.notify_account_used(intl, now_ts=clock.now) is False  # 已有有效信号，不重复写库
    assert sandbox.db.get_setting(ea.scoped(USAGE_SETTING_KEY, intl)) is None
    assert sandbox.db.get_setting(intl_usage_key)["target_ts"] > clock.now
    wake.assert_called_once()

    monkeypatch.setattr(mgr, "_post_checkin", _fake_post(credit=25))
    _drive_loop(mgr, clock, monkeypatch,
                lambda: mgr.get_state(intl).get("last_trigger") == "in_use")
    st = mgr.get_state(intl)
    assert st["last_trigger"] == "in_use"
    assert st["daily_credit"] == 25 and st["last_credit"] == 25
    assert st["site"] == "International"
    assert sandbox.db.get_setting(ea.scoped(SETTING_KEY, intl)) is None


def test_late_night_usage_after_window_still_claims_today(sandbox, monkeypatch):
    """21:35 后的当日使用仍可完成签到，且明日排期保持稳定不反复重写。"""
    clock = _install_clock(monkeypatch, _cn_ts(22, 30))
    today = wbmod._today_cn_str(clock.now)
    tomorrow = (datetime.datetime.fromtimestamp(clock.now, TZ_CN)
                + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    mgr = WorkBuddyCheckinManager(sandbox.db, LocalExitProxyRouter(port=0))
    monkeypatch.setattr(mgr, "_post_checkin", _fake_post())

    first = mgr.ensure_schedule(clock.now, account_id="default")
    assert first["next_run_date"] == tomorrow
    revision = sandbox.db.revision()
    second = mgr.ensure_schedule(clock.now, account_id="default")
    # 已排到次日窗口的计划必须稳定，重复巡检不得重写。
    assert second["next_run_ts"] == first["next_run_ts"]
    assert second["next_run_date"] == first["next_run_date"]
    assert sandbox.db.revision() == revision

    assert wbmod.record_workbuddy_account_usage(sandbox.db, "default", now_ts=clock.now) is True
    usage = sandbox.db.get_setting(USAGE_SETTING_KEY)
    assert usage["date"] == today

    _drive_loop(mgr, clock, monkeypatch,
                lambda: mgr.get_state("default").get("last_trigger") == "in_use")

    st = mgr.get_state("default")
    assert st["last_trigger"] == "in_use"
    assert st["last_claim_date"] == today
    assert mgr.public_summary(None, "default")["today_checked_in"] is True
    assert st["next_run_date"] == tomorrow


def test_transient_failure_backoff_prevents_retry_storm(sandbox, monkeypatch):
    """瞬时失败写入 25~55 分钟退避，退避期内拒绝重登、扫描与唤醒。"""
    clock = _install_clock(monkeypatch, _cn_ts(10, 0))
    today = wbmod._today_cn_str(clock.now)
    mgr = WorkBuddyCheckinManager(sandbox.db, LocalExitProxyRouter(port=0))

    async def broken_post(url, *, headers, timeout):
        raise httpx.ConnectError("模拟瞬时网络中断")

    monkeypatch.setattr(mgr, "_post_checkin", broken_post)
    _seed(mgr, "default", auto_enabled=True, user_toggled=True, last_claim_date="")
    assert wbmod.record_workbuddy_account_usage(sandbox.db, "default", now_ts=clock.now) is True
    usage = sandbox.db.get_setting(USAGE_SETTING_KEY)

    _drive_loop(mgr, clock, monkeypatch,
                lambda: mgr.get_state("default").get("retry_after_ts", 0) > 0)

    st = mgr.get_state("default")
    backoff = float(st["retry_after_ts"]) - float(st["last_in_use_attempt_ts"])
    assert 1500 <= backoff <= 3300
    assert st["last_claim_date"] == ""

    mid = float(st["retry_after_ts"]) - 60
    # 退避期内重复使用同一账号不得重写使用键。
    assert wbmod.record_workbuddy_account_usage(sandbox.db, "default", now_ts=mid) is False
    assert sandbox.db.get_setting(USAGE_SETTING_KEY) == usage
    # 全量巡检与轻量核对都必须跳过退避账号。
    due_in_use, due_random, _ = mgr._scan_due_accounts(mid)
    assert due_in_use is None and due_random is None
    assert mgr._has_new_usage_signal(mid) is False
    assert mid < float(st["retry_after_ts"])


def test_in_use_priority_and_cross_account_throttle(sandbox, monkeypatch):
    """使用中优先于随机到期，多信号按最早目标挑选，跨账号遵守 90~210 秒节流。"""
    clock = _install_clock(monkeypatch, _cn_ts(14, 0))
    today = wbmod._today_cn_str(clock.now)
    first = _add_account(sandbox.db, sandbox.home, "账号一")
    second = _add_account(sandbox.db, sandbox.home, "账号二")
    mgr = WorkBuddyCheckinManager(sandbox.db, LocalExitProxyRouter(port=0))

    # 账号一：随机到期；账号二/三：使用中到期，且账号二目标时间更早。
    _seed(mgr, "default", auto_enabled=True, user_toggled=True, last_claim_date="",
          next_run_ts=clock.now - 5, next_run_date=today)
    _seed(mgr, first, auto_enabled=True, user_toggled=True, last_claim_date="",
          next_run_ts=clock.now + 3600, next_run_date=today, last_in_use_attempt_ts=0)
    _seed(mgr, second, auto_enabled=True, user_toggled=True, last_claim_date="",
          next_run_ts=clock.now + 3600, next_run_date=today, last_in_use_attempt_ts=0)
    sandbox.db.set_setting(ea.scoped(USAGE_SETTING_KEY, first),
                           {"date": today, "used_at": clock.now - 60, "target_ts": clock.now - 30})
    sandbox.db.set_setting(ea.scoped(USAGE_SETTING_KEY, second),
                           {"date": today, "used_at": clock.now - 50, "target_ts": clock.now - 10})

    due_in_use, due_random, _ = mgr._scan_due_accounts(clock.now)
    assert due_in_use is not None and due_in_use[0] == first
    assert due_random is not None and due_random[0] == "default"

    # 连续触发两个使用中账号时，同出口节流窗口必须落在 90~210 秒。
    marks: list[tuple[float, str, str]] = []

    async def fake_claim(self, trigger="manual", account_id=None):
        acct = self._account_id(account_id)
        marks.append((clock.now, acct, trigger))
        st = self.get_state(acct)
        st["last_claim_date"] = wbmod._today_cn_str(clock.now)
        st["today_checked_in"] = True
        self.save_state(st, acct)
        return {"ok": True, "message": "假签到", "checkin": None}

    monkeypatch.setattr(WorkBuddyCheckinManager, "claim_daily_credit", fake_claim)
    _seed(mgr, "default", next_run_ts=clock.now + 7200)

    _drive_loop(mgr, clock, monkeypatch, lambda: len(marks) >= 2)

    assert [item[1] for item in marks] == [first, second]
    assert all(item[2] == "in_use" for item in marks)
    gap = marks[1][0] - marks[0][0]
    assert gap >= 90
    assert 90 <= mgr._auto_gap_sec <= 210


def test_public_summary_midnight_rollover_and_in_use_pending(sandbox, monkeypatch):
    """跨零点陈旧 today_checked_in 归零，in_use_pending 随签到成功翻转并触发回调。"""
    clock = _install_clock(monkeypatch, _cn_ts(12, 0))
    today = wbmod._today_cn_str(clock.now)
    yesterday = (datetime.datetime.fromtimestamp(clock.now, TZ_CN)
                 - datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    mgr = WorkBuddyCheckinManager(sandbox.db, LocalExitProxyRouter(port=0))
    monkeypatch.setattr(mgr, "_post_checkin", _fake_post())
    callback = Mock()
    mgr.on_checkin_claimed = callback

    # 昨日已签但残留 today_checked_in=True，跨零点后必须判定为未签。
    stale = mgr.get_state("default")
    stale.update(last_claim_date=yesterday, today_checked_in=True,
                 auto_enabled=True, paused_reason="")
    summary = mgr.public_summary(stale, "default")
    assert summary["today_checked_in"] is False

    # 存在有效使用信号时展示待执行状态。
    pending_state = mgr.get_state("default")
    pending_state.update(last_claim_date="", today_checked_in=False, auto_enabled=True,
                         paused_reason="", retry_after_ts=0, last_in_use_attempt_ts=0)
    sandbox.db.set_setting(USAGE_SETTING_KEY,
                           {"date": today, "used_at": clock.now - 5, "target_ts": clock.now + 40})
    assert mgr.public_summary(pending_state, "default")["in_use_pending"] is True

    # 签到成功后待执行状态消失，并回调一次账号 ID。
    result = asyncio.run(mgr.claim_daily_credit(trigger="in_use", account_id="default"))
    assert result["ok"] is True
    after = mgr.public_summary(None, "default")
    assert after["today_checked_in"] is True
    assert after["in_use_pending"] is False
    callback.assert_called_once_with("default")
