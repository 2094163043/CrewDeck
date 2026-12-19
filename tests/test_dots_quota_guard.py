from __future__ import annotations

import asyncio
import os
import time
from pathlib import Path
from typing import Any

# 验收进程可能继承线上 HUB_ACCESS_MODE=password；本组路由/调度测试使用隔离临时库且不登录。
os.environ["HUB_ACCESS_MODE"] = "private"

import httpx
import pytest

from modules import (
    account_failover as af,
    config as hub_config,
    engine_accounts as ea,
    http_routes,
    proactive_dots,
    usage_core,
)
from modules.db import HubDatabase
from modules.proactive_dots import (
    DEFAULT_QUOTA_GUARD_PCT,
    SKIPPED_NEAR_LIMIT_STATUS,
    ProactiveDotsManager,
    check_dots_quota_guard,
    normalize_quota_guard_pct,
)


class _FakeRunner:
    """最小化执行桩：记录真实派发调用，不触碰任何 CLI 或网络。"""

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.broadcasts: list[dict[str, Any]] = []

    def is_running(self, thread_id: str) -> bool:
        return False

    def broadcast_global(self, payload: dict[str, Any]) -> None:
        self.broadcasts.append(payload)

    async def start_turn(self, **kwargs: Any) -> dict[str, Any]:
        self.calls.append(dict(kwargs))
        callback = kwargs.get("on_turn_finished")
        if callable(callback):
            callback({"status": "done", "content": "巡检完成：各项指标正常。"})
        return {"ok": True}


@pytest.fixture
def guard_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    monkeypatch.delenv("TAILAI_ENGINE_ACCOUNTS", raising=False)
    monkeypatch.setattr(proactive_dots, "HUB_SLOT", "single")

    home_dir = tmp_path / "home"
    home_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
    accounts_root = home_dir / ".engine-accounts"
    accounts_root.mkdir(parents=True, mode=0o700, exist_ok=True)

    ws_root = tmp_path / "workspaces"
    default_ws = ws_root / "default"
    default_ws.mkdir(parents=True, exist_ok=True)
    isolated_workspaces = [{
        "id": "default",
        "name": "额度保护测试工作区",
        "path": str(default_ws),
        "description": "隔离测试目录",
    }]

    monkeypatch.setattr(hub_config, "HOME_DIR", home_dir)
    monkeypatch.setattr(hub_config, "WORKSPACES_ROOT", ws_root)
    monkeypatch.setattr(hub_config, "DEFAULT_WORKSPACES", isolated_workspaces)
    monkeypatch.setattr(ea, "HOME_DIR", home_dir)
    monkeypatch.setattr(ea, "ROOT", accounts_root)
    monkeypatch.setattr(usage_core, "HOME_DIR", home_dir)
    monkeypatch.setattr(usage_core, "_get_tailai_home", lambda: home_dir)
    monkeypatch.setattr(http_routes, "HOME_DIR", home_dir)
    monkeypatch.setattr(http_routes, "DEFAULT_WORKSPACES", isolated_workspaces)
    monkeypatch.setattr(proactive_dots, "DEFAULT_WORKSPACES", isolated_workspaces)

    probe_calls: list[Any] = []

    def _forbid_probe(*args: Any, **kwargs: Any) -> Any:
        probe_calls.append((args, kwargs))
        raise AssertionError("额度预检热路径严禁发起网络探测")

    for attr in (
        "inspect_engine_accounts",
        "inspect_engine_account",
        "refresh_engine_quota",
        "get_all_quotas",
        "query_agy_quota_now",
    ):
        monkeypatch.setattr(usage_core.QuotaInspector, attr, _forbid_probe)
    monkeypatch.setattr(usage_core, "probe_agy_quota_interactive", _forbid_probe, raising=False)
    monkeypatch.setattr(af, "select_failover_account", _forbid_probe, raising=False)
    monkeypatch.setattr(httpx.AsyncClient, "request", _forbid_probe)

    db = HubDatabase(tmp_path / "data" / "hub.db")
    runner = _FakeRunner()
    try:
        yield {
            "db": db,
            "runner": runner,
            "workspace_dir": default_ws,
            "probe_calls": probe_calls,
        }
    finally:
        db.close()


def _set_muse_account_ready(account_id: str, ready: bool = True) -> None:
    auth_path = Path(ea.home("muse", account_id, hub_config.HOME_DIR)) / ".config" / "muse" / "auth.json"
    if ready:
        auth_path.parent.mkdir(parents=True, exist_ok=True)
        auth_path.write_text(
            '{"providers": {"meta": {"access_token": "test-token"}}}',
            encoding="utf-8",
        )
    elif auth_path.exists():
        auth_path.unlink()


def _setup_accounts(db: HubDatabase) -> tuple[str, str]:
    first = ea.change(db, "muse", name="主巡检号")
    acct_a = str(first["items"][-1]["id"])
    second = ea.change(db, "muse", name="备用巡检号")
    acct_b = str([row["id"] for row in second["items"] if row["id"] != acct_a][-1])
    ea.change(db, "muse", activate=acct_a)
    _set_muse_account_ready(acct_a, True)
    _set_muse_account_ready(acct_b, True)
    return acct_a, acct_b


def _set_local_window_pct(
    db: HubDatabase,
    engine: str,
    account_id: str,
    used_pct: float,
    *,
    reset_at: float | None = None,
) -> None:
    raw = db.get_setting("swr_quotas") or {}
    cards = (raw.get("value") if isinstance(raw, dict) else None) or []
    cards = [dict(card) for card in cards if isinstance(card, dict)]
    window: dict[str, Any] = {"label": "5 小时窗口", "used_pct": used_pct}
    if reset_at is not None:
        window["reset_at"] = reset_at
    card = {
        "engine": engine,
        "account_id": account_id,
        "windows": [window],
        "updated_at": time.time(),
    }
    cards = [
        item for item in cards
        if not (item.get("engine") == engine and item.get("account_id") == account_id)
    ]
    cards.append(card)
    db.set_setting("swr_quotas", {"ts": time.time(), "value": cards})


def _create_due_task(
    mgr: ProactiveDotsManager,
    *,
    workspace_dir: str,
    engine: str,
    account_id: str,
    quota_guard_pct: Any = "omit",
    now: float | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "title": "额度保护巡检",
        "goal_prompt": "检查服务状态",
        "workspace_dir": workspace_dir,
        "schedule_kind": "interval",
        "schedule_expr": "30m",
        "engine": engine,
        "account_id": account_id,
        "thread_mode": "new_each",
    }
    if quota_guard_pct != "omit":
        payload["quota_guard_pct"] = quota_guard_pct
    task = mgr.create_task(payload)
    due = float(now if now is not None else time.time()) - 1.0
    mgr.db.update_dots_task(task["id"], enabled=True, next_run_at=due)
    return mgr.get_task(task["id"]) or task


def test_normalize_quota_guard_pct_contract() -> None:
    assert normalize_quota_guard_pct(None) is None
    assert normalize_quota_guard_pct("") is None
    assert normalize_quota_guard_pct(0) is None
    assert normalize_quota_guard_pct(False) is None
    assert normalize_quota_guard_pct(90) == 90
    assert normalize_quota_guard_pct("85") == 85
    with pytest.raises(ValueError):
        normalize_quota_guard_pct(101)
    with pytest.raises(ValueError):
        normalize_quota_guard_pct(-1)
    with pytest.raises(ValueError):
        normalize_quota_guard_pct("bad")


def test_scenario1_all_candidates_near_limit_skips_without_error_or_retry(
    guard_env: dict[str, Any],
) -> None:
    db: HubDatabase = guard_env["db"]
    runner: _FakeRunner = guard_env["runner"]
    ws_dir = str(guard_env["workspace_dir"])
    acct_a, acct_b = _setup_accounts(db)
    _set_local_window_pct(db, "muse", acct_a, 95)
    _set_local_window_pct(db, "muse", acct_b, 92)

    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    task = _create_due_task(
        mgr, workspace_dir=ws_dir, engine="muse", account_id=acct_a, now=now,
    )
    assert task["quota_guard_pct"] == DEFAULT_QUOTA_GUARD_PCT

    async def _scenario() -> None:
        launched = await mgr.tick(now_ts=now)
        assert launched == 1
        await asyncio.sleep(0.01)
        # 同一周期再次 tick 不会重试风暴
        assert await mgr.tick(now_ts=now) == 0

    asyncio.run(_scenario())

    assert runner.calls == []
    runs = mgr.list_runs(task["id"])
    assert len(runs) == 1
    assert runs[0]["status"] == SKIPPED_NEAR_LIMIT_STATUS
    assert runs[0]["outcome"] == SKIPPED_NEAR_LIMIT_STATUS
    assert "≥90%" in runs[0]["summary"] and "暂缓" in runs[0]["summary"]
    after = mgr.get_task(task["id"])
    assert after is not None
    assert after["last_status"] == SKIPPED_NEAR_LIMIT_STATUS
    assert after["next_run_at"] > now + 60
    assert guard_env["probe_calls"] == []


def test_scenario2_other_same_domain_account_below_threshold_allows(
    guard_env: dict[str, Any],
) -> None:
    db: HubDatabase = guard_env["db"]
    runner: _FakeRunner = guard_env["runner"]
    ws_dir = str(guard_env["workspace_dir"])
    acct_a, acct_b = _setup_accounts(db)
    _set_local_window_pct(db, "muse", acct_a, 95)
    _set_local_window_pct(db, "muse", acct_b, 40)

    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    task = _create_due_task(
        mgr, workspace_dir=ws_dir, engine="muse", account_id=acct_a, now=now,
    )
    allowed, reason, detail = check_dots_quota_guard(
        db, "muse", acct_a, "", DEFAULT_QUOTA_GUARD_PCT, now=now,
    )
    assert allowed is True
    assert "允许" in reason
    assert any(item["account_id"] == acct_b and item["state"] == "available" for item in detail["candidates"])

    async def _scenario() -> None:
        assert await mgr.tick(now_ts=now) == 1
        await asyncio.sleep(0.01)

    asyncio.run(_scenario())

    assert len(runner.calls) == 1
    runs = mgr.list_runs(task["id"])
    assert runs and runs[0]["status"] != SKIPPED_NEAR_LIMIT_STATUS
    assert guard_env["probe_calls"] == []


def test_scenario3_all_candidates_in_429_cooldown_skips(
    guard_env: dict[str, Any],
) -> None:
    db: HubDatabase = guard_env["db"]
    runner: _FakeRunner = guard_env["runner"]
    ws_dir = str(guard_env["workspace_dir"])
    acct_a, acct_b = _setup_accounts(db)
    now = time.time()
    af.mark_account_rate_limited(db, "muse", acct_a, "", reason="HTTP 429 Too Many Requests", now=now)
    af.mark_account_rate_limited(db, "muse", acct_b, "", reason="HTTP 429 Too Many Requests", now=now)

    mgr = ProactiveDotsManager(db, runner)
    task = _create_due_task(
        mgr, workspace_dir=ws_dir, engine="muse", account_id=acct_a, now=now,
    )

    async def _scenario() -> None:
        assert await mgr.tick(now_ts=now) == 1
        await asyncio.sleep(0.01)

    asyncio.run(_scenario())

    assert runner.calls == []
    runs = mgr.list_runs(task["id"])
    assert len(runs) == 1
    assert runs[0]["status"] == SKIPPED_NEAR_LIMIT_STATUS
    assert "429" in runs[0]["summary"] and "冷却" in runs[0]["summary"]
    assert guard_env["probe_calls"] == []


def test_scenario4_disabled_threshold_null_or_zero_allows_even_over_limit(
    guard_env: dict[str, Any],
) -> None:
    db: HubDatabase = guard_env["db"]
    runner: _FakeRunner = guard_env["runner"]
    ws_dir = str(guard_env["workspace_dir"])
    acct_a, acct_b = _setup_accounts(db)
    _set_local_window_pct(db, "muse", acct_a, 98)
    _set_local_window_pct(db, "muse", acct_b, 97)

    now = time.time()
    for value in (None, 0):
        allowed, _reason, _detail = check_dots_quota_guard(
            db, "muse", acct_a, "", value, now=now,
        )
        assert allowed is True
        assert normalize_quota_guard_pct(value) is None

    mgr = ProactiveDotsManager(db, runner)
    task_null = _create_due_task(
        mgr, workspace_dir=ws_dir, engine="muse", account_id=acct_a,
        quota_guard_pct=None, now=now,
    )
    assert task_null["quota_guard_pct"] is None
    task_zero = _create_due_task(
        mgr, workspace_dir=ws_dir, engine="muse", account_id=acct_a,
        quota_guard_pct=0, now=now,
    )
    assert task_zero["quota_guard_pct"] is None

    async def _scenario() -> None:
        assert await mgr.tick(now_ts=now) == 2
        await asyncio.sleep(0.01)

    asyncio.run(_scenario())

    assert len(runner.calls) == 2
    for task_id in (task_null["id"], task_zero["id"]):
        runs = mgr.list_runs(task_id)
        assert runs and all(run["status"] != SKIPPED_NEAR_LIMIT_STATUS for run in runs)
    assert guard_env["probe_calls"] == []


def test_scenario5_window_reset_recovers_next_schedule(
    guard_env: dict[str, Any],
) -> None:
    db: HubDatabase = guard_env["db"]
    runner: _FakeRunner = guard_env["runner"]
    ws_dir = str(guard_env["workspace_dir"])
    acct_a, acct_b = _setup_accounts(db)
    _set_local_window_pct(db, "muse", acct_a, 96)
    _set_local_window_pct(db, "muse", acct_b, 94)

    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    task = _create_due_task(
        mgr, workspace_dir=ws_dir, engine="muse", account_id=acct_a, now=now,
    )

    async def _scenario() -> None:
        assert await mgr.tick(now_ts=now) == 1
        await asyncio.sleep(0.01)
        first = mgr.get_task(task["id"])
        assert first is not None
        assert first["last_status"] == SKIPPED_NEAR_LIMIT_STATUS
        assert runner.calls == []

        # 窗口重置/水位回落至阈值以下
        _set_local_window_pct(db, "muse", acct_a, 35)
        _set_local_window_pct(db, "muse", acct_b, 30)
        next_ts = float(first["next_run_at"]) + 1.0
        assert await mgr.tick(now_ts=next_ts) == 1
        await asyncio.sleep(0.01)

    asyncio.run(_scenario())

    assert len(runner.calls) == 1
    runs = mgr.list_runs(task["id"])
    assert runs[0]["status"] != SKIPPED_NEAR_LIMIT_STATUS
    assert any(run["status"] == SKIPPED_NEAR_LIMIT_STATUS for run in runs[1:])
    assert guard_env["probe_calls"] == []


def test_update_task_partial_preserves_quota_guard_pct(
    guard_env: dict[str, Any],
) -> None:
    db: HubDatabase = guard_env["db"]
    runner: _FakeRunner = guard_env["runner"]
    ws_dir = str(guard_env["workspace_dir"])
    acct_a, _acct_b = _setup_accounts(db)
    mgr = ProactiveDotsManager(db, runner)
    now = time.time()

    for guard_value in (None, 85):
        task = _create_due_task(
            mgr, workspace_dir=ws_dir, engine="muse", account_id=acct_a,
            quota_guard_pct=guard_value, now=now,
        )
        assert task["quota_guard_pct"] == guard_value

        updated = mgr.update_task(task["id"], {"title": "仅更新标题"})
        assert updated["quota_guard_pct"] == guard_value
        reloaded = mgr.get_task(task["id"])
        assert reloaded is not None
        assert reloaded["quota_guard_pct"] == guard_value


def test_unready_same_domain_account_low_snapshot_still_skips(
    guard_env: dict[str, Any],
) -> None:
    db: HubDatabase = guard_env["db"]
    runner: _FakeRunner = guard_env["runner"]
    ws_dir = str(guard_env["workspace_dir"])
    acct_a, acct_b = _setup_accounts(db)
    _set_muse_account_ready(acct_b, False)
    _set_local_window_pct(db, "muse", acct_a, 95)
    _set_local_window_pct(db, "muse", acct_b, 40)

    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    task = _create_due_task(
        mgr, workspace_dir=ws_dir, engine="muse", account_id=acct_a, now=now,
    )

    allowed, reason, detail = check_dots_quota_guard(
        db, "muse", acct_a, "", DEFAULT_QUOTA_GUARD_PCT, now=now,
    )
    assert allowed is False
    assert "暂缓" in reason
    assert all(item["account_id"] != acct_b for item in detail["candidates"])

    async def _scenario() -> None:
        assert await mgr.tick(now_ts=now) == 1
        await asyncio.sleep(0.01)

    asyncio.run(_scenario())

    assert runner.calls == []
    runs = mgr.list_runs(task["id"])
    assert len(runs) == 1
    assert runs[0]["status"] == SKIPPED_NEAR_LIMIT_STATUS
    assert guard_env["probe_calls"] == []


def test_quota_guard_skip_discards_lease(
    guard_env: dict[str, Any],
) -> None:
    db: HubDatabase = guard_env["db"]
    runner: _FakeRunner = guard_env["runner"]
    ws_dir = str(guard_env["workspace_dir"])
    acct_a, acct_b = _setup_accounts(db)
    _set_local_window_pct(db, "muse", acct_a, 95)
    _set_local_window_pct(db, "muse", acct_b, 92)

    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    task = _create_due_task(
        mgr, workspace_dir=ws_dir, engine="muse", account_id=acct_a, now=now,
    )
    assert mgr._leases == set()

    async def _scenario() -> None:
        assert await mgr.tick(now_ts=now) == 1
        await asyncio.sleep(0.01)

    asyncio.run(_scenario())

    assert mgr._leases == set()
    assert runner.calls == []
    runs = mgr.list_runs(task["id"])
    assert len(runs) == 1
    assert runs[0]["status"] == SKIPPED_NEAR_LIMIT_STATUS
