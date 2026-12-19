"""WorkBuddy 签到状态强刷防抖与缓存失效专项测试。"""

from __future__ import annotations

import asyncio
import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import engine_accounts as ea
from modules import workbuddy_checkin as wb
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.workbuddy_checkin import FORCE_STATUS_DEBOUNCE_SECONDS, WorkBuddyCheckinManager

ACCOUNT = "default"
ENGINE = "workbuddy"
CACHE_KEY = (ENGINE, ACCOUNT)


def _cn_ts(hour: int, minute: int, second: int = 0) -> float:
    """固定 UTC+8 自然日内的测试时间，避免受真实时钟影响。"""
    return datetime.datetime(2026, 12, 16, hour, minute, second, tzinfo=wb.TZ_CN).timestamp()


def _status_response(checked: bool) -> httpx.Response:
    return httpx.Response(200, json={
        "code": 0,
        "data": {
            "active": True,
            "today_checked_in": checked,
            "today_credit": 100,
            "streak_days": 3,
        },
    })


def _claim_response() -> httpx.Response:
    return httpx.Response(200, json={
        "code": 0,
        "data": {"credit": 100, "streak_days": 4, "cumulative_days": 4},
    })


@pytest.fixture
def sandbox(tmp_path, monkeypatch):
    """隔离数据库、账号解析、鉴权和假时钟，不访问真实账号或网络。"""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(wb, "_get_tailai_home", lambda: home)
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "accounts", lambda _db, _engine: {
        "items": [{"id": ACCOUNT, "site": "China"}],
    })
    monkeypatch.setattr(wb, "inspect_workbuddy_local_auth", lambda _home: {
        "logged_in": True,
        "access_token": "wb_test_token_123456",
        "site": "China",
        "endpoint": "https://www.codebuddy.cn",
    })
    clock = SimpleNamespace(now=_cn_ts(10, 0))
    monkeypatch.setattr(wb.time, "time", lambda: clock.now)

    db = HubDatabase(tmp_path / "hub.db")
    manager = WorkBuddyCheckinManager(db, LocalExitProxyRouter(port=0))
    post = AsyncMock(return_value=_status_response(False))
    monkeypatch.setattr(manager, "_post_checkin", post)
    try:
        yield SimpleNamespace(db=db, manager=manager, clock=clock, post=post)
    finally:
        db.close()


def _query(manager: WorkBuddyCheckinManager, **kwargs) -> dict:
    return asyncio.run(manager.query_remote_status(
        account_id=ACCOUNT, engine=ENGINE, **kwargs,
    ))


def test_force_status_reuses_success_cache_within_thirty_seconds(sandbox):
    """首次强刷穿透后，30 秒内重复强刷直接复用成功缓存。"""
    first = _query(sandbox.manager, force=True)
    sandbox.clock.now += 5.0
    second = _query(sandbox.manager, force=True)

    assert second is first
    assert sandbox.post.await_count == 1
    assert sandbox.manager._status_cache[CACHE_KEY]["ts"] == _cn_ts(10, 0)


def test_force_status_cache_expires_at_thirty_seconds(sandbox):
    """缓存达到 30 秒阈值后必须穿透并重新查询远端。"""
    assert FORCE_STATUS_DEBOUNCE_SECONDS == 30.0
    first = _query(sandbox.manager, force=True)
    sandbox.post.return_value = _status_response(True)
    sandbox.clock.now += FORCE_STATUS_DEBOUNCE_SECONDS
    second = _query(sandbox.manager, force=True)

    assert second is not first
    assert second["today_checked_in"] is True
    assert sandbox.post.await_count == 2
    assert sandbox.manager._status_cache[CACHE_KEY]["ts"] == sandbox.clock.now


def test_force_status_cache_does_not_cross_cn_midnight(sandbox):
    """即使距上次成功不足 30 秒，跨 UTC+8 零点也必须重新确认当日状态。"""
    sandbox.clock.now = _cn_ts(23, 59, 50)
    sandbox.post.return_value = _status_response(True)
    first = _query(sandbox.manager, force=True)
    sandbox.post.return_value = _status_response(False)
    sandbox.clock.now += 10.0
    second = _query(sandbox.manager, force=True)

    assert first["today_checked_in"] is True
    assert second["today_checked_in"] is False
    assert sandbox.post.await_count == 2
    assert wb._today_cn_str(sandbox.manager._status_cache[CACHE_KEY]["ts"]) == "2026-12-17"


@pytest.mark.parametrize("force", [False, True], ids=["normal", "force"])
def test_bypass_debounce_always_queries_remote(sandbox, force):
    """显式 bypass_debounce=True 时同时绕过普通缓存和强刷防抖。"""
    first = _query(sandbox.manager, force=force)
    sandbox.post.return_value = _status_response(True)
    sandbox.clock.now += 1.0
    second = _query(sandbox.manager, force=force, bypass_debounce=True)

    assert second is not first
    assert second["today_checked_in"] is True
    assert sandbox.post.await_count == 2


def test_failed_force_query_is_not_reused_as_success_cache(sandbox):
    """远端失败不得留下旧成功缓存，随后强刷仍须重新请求。"""
    first = _query(sandbox.manager, force=True)
    sandbox.post.side_effect = httpx.ConnectError("模拟远端失败")
    sandbox.clock.now += 1.0
    failed = _query(sandbox.manager, force=True, bypass_debounce=True)

    assert failed["remote_error"]
    assert failed["stale"] is True
    assert CACHE_KEY not in sandbox.manager._status_cache

    sandbox.post.side_effect = None
    sandbox.post.return_value = _status_response(True)
    sandbox.clock.now += 1.0
    recovered = _query(sandbox.manager, force=True)

    assert recovered is not first
    assert recovered["today_checked_in"] is True
    assert sandbox.post.await_count == 3


@pytest.mark.parametrize("already_claimed", [False, True], ids=["claim", "already_claimed"])
def test_manual_claim_refreshes_cache_for_immediate_force_query(sandbox, already_claimed):
    """手动签到的新领取与已签到分支都回填新缓存，随后的强刷无需再次请求。"""
    first = _query(sandbox.manager, force=True)
    assert first["today_checked_in"] is False

    responses = [_status_response(False), _status_response(already_claimed)]
    if not already_claimed:
        responses.append(_claim_response())
    sandbox.post.side_effect = responses
    claimed = asyncio.run(sandbox.manager.claim_daily_credit(
        trigger="manual", account_id=ACCOUNT, engine=ENGINE,
    ))

    assert claimed["ok"] is True
    assert claimed["checkin"]["today_checked_in"] is True
    calls_after_claim = sandbox.post.await_count
    after = _query(sandbox.manager, force=True)
    assert after["today_checked_in"] is True
    assert sandbox.post.await_count == calls_after_claim


def test_normal_status_cache_keeps_existing_five_minute_window(sandbox):
    """非强刷查询保留原有 5 分钟缓存契约，不受 30 秒强刷防抖影响。"""
    first = _query(sandbox.manager)
    sandbox.clock.now += 60.0
    second = _query(sandbox.manager)

    assert second is first
    assert sandbox.post.await_count == 1

    sandbox.post.return_value = _status_response(True)
    sandbox.clock.now += 240.0
    third = _query(sandbox.manager)
    assert third["today_checked_in"] is True
    assert sandbox.post.await_count == 2
