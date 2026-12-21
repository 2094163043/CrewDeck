from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import datetime
import json
from pathlib import Path
import threading
import time
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import (
    config as hub_config,
    engine_accounts as ea,
    http_routes,
    proactive_dots,
    usage_core,
)
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.drain_control import DrainControl, DrainOptions
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager
from modules.proactive_dots import ProactiveDotsManager, validate_and_compute_next_run
from modules.workbuddy_checkin import WorkBuddyCheckinManager


TAILNET_HEADERS = {"X-Real-IP": "100.127.255.255"}


@pytest.fixture
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """构造完全隔离于生产环境的临时 SQLite、HOME_DIR、ea.ROOT 与工作区。"""
    monkeypatch.delenv("TAILAI_ENGINE_ACCOUNTS", raising=False)
    monkeypatch.delenv("HUB_ACCESS_MODE", raising=False)
    monkeypatch.setattr(proactive_dots, "HUB_SLOT", "single")

    home_dir = tmp_path / "home"
    home_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
    accounts_root = home_dir / ".engine-accounts"
    accounts_root.mkdir(parents=True, mode=0o700, exist_ok=True)

    ws_root = tmp_path / "workspaces"
    default_ws = ws_root / "default"
    default_ws.mkdir(parents=True, exist_ok=True)
    isolated_workspaces = [
        {
            "id": "default",
            "name": "隔离测试工作区",
            "path": str(default_ws),
            "description": "单测专用隔离目录",
        }
    ]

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

    db_path = tmp_path / "data" / "hub.db"
    db = HubDatabase(db_path)
    exit_router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, exit_router)
    monkeypatch.setattr(runner, "inspect_engines_status", AsyncMock(return_value=[]))
    monkeypatch.setattr(exit_router, "before_turn", AsyncMock(return_value={"ok": True, "ip": "127.0.0.1"}))
    monkeypatch.setattr(exit_router, "list_exits_with_status", AsyncMock(return_value=[]))

    try:
        yield {
            "tmp_path": tmp_path,
            "db_path": db_path,
            "db": db,
            "home_dir": home_dir,
            "accounts_root": accounts_root,
            "workspace_dir": default_ws,
            "exit_router": exit_router,
            "runner": runner,
        }
    finally:
        db.close()


# ============================================================================
# 测试 4：ProactiveDotsManager 与 /api/dots 全链路验证
# ============================================================================


def test_dots_schedule_calculations_and_once_auto_disable(
    isolated_env: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证 interval / daily / cron（含周日 0 与 7）/ once (+15m) 四种调度计算，以及 once 单次触发后自动停用。"""
    db: HubDatabase = isolated_env["db"]
    runner: ThreadRunManager = isolated_env["runner"]
    ws_dir = str(isolated_env["workspace_dir"])

    # 基准时间：2026-12-05 22:10:00（周六），次日 2026-12-06 为周日
    base_dt = datetime.datetime(2026, 12, 5, 22, 10, 0)
    base_ts = base_dt.timestamp()

    # 1) interval
    assert validate_and_compute_next_run("interval", "30m", base_ts=base_ts) == base_ts + 1800.0
    assert validate_and_compute_next_run("interval", "60", base_ts=base_ts) == base_ts + 3600.0

    # 2) daily（当天未过点 vs 当天已过点顺延次日）
    assert validate_and_compute_next_run("daily", "23:05", base_ts=base_ts) == datetime.datetime(
        2026, 12, 5, 23, 5, 0
    ).timestamp()
    assert validate_and_compute_next_run("daily", "09:30", base_ts=base_ts) == datetime.datetime(
        2026, 12, 6, 9, 30, 0
    ).timestamp()

    # 3) cron（含周日 0 与 7 等价映射）
    expected_sunday_ts = datetime.datetime(2026, 12, 6, 8, 15, 0).timestamp()
    assert validate_and_compute_next_run("cron", "15 8 * * 0", base_ts=base_ts) == expected_sunday_ts
    assert validate_and_compute_next_run("cron", "15 8 * * 7", base_ts=base_ts) == expected_sunday_ts
    assert validate_and_compute_next_run("cron", "15 8 * * 0,7", base_ts=base_ts) == expected_sunday_ts

    # 4) once (+15m) 计算与到期抢占后自动停用闭环
    assert validate_and_compute_next_run("once", "+15m", base_ts=base_ts) == base_ts + 900.0

    async def _fake_exec(**kw: Any):
        acc = kw["acc"]
        acc.content = "[静默巡检正常] 单次延迟任务已完成。"
        return acc, 0, ""

    monkeypatch.setattr(runner, "_execute_cli_once", _fake_exec)
    dots_mgr = ProactiveDotsManager(db, runner)
    app = build_api_app(db, runner.exit_router, runner, dots=dots_mgr)

    async def _once_lifecycle() -> None:
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50001))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers=TAILNET_HEADERS,
        ) as client:
            before = time.time()
            r_create = await client.post(
                "/api/dots",
                json={
                    "title": "15 分钟后单次复查",
                    "goal_prompt": "检查临时构建产物是否清理完成",
                    "workspace_dir": ws_dir,
                    "schedule_kind": "once",
                    "schedule_expr": "+15m",
                    "engine": "codex",
                },
            )
            assert r_create.status_code == 200, r_create.text
            created = r_create.json()["task"]
            assert created["enabled"] is True
            assert before + 895.0 <= created["next_run_at"] <= time.time() + 905.0

            # 推进时钟触发一次到期调度
            launched = await dots_mgr.tick(now_ts=created["next_run_at"] + 1.0)
            assert launched == 1
            if runner._active_tasks:
                await asyncio.gather(*list(runner._active_tasks.values()))

            after_task = dots_mgr.get_task(created["id"])
            assert after_task is not None
            assert after_task["enabled"] is False
            assert after_task["next_run_at"] == 0.0
            assert after_task["run_count"] == 1

            # 再次 tick 绝不会重复触发
            launched_again = await dots_mgr.tick(now_ts=created["next_run_at"] + 3600.0)
            assert launched_again == 0

    asyncio.run(_once_lifecycle())


def test_dots_dual_instance_atomic_claim_and_drain_stop(isolated_env: dict[str, Any]) -> None:
    """验证蓝绿双实例并发调用 claim_due_dots_tasks 仅唯一实例抢占成功，以及 DrainControl.begin 停止旧槽抢占。"""
    db_path: Path = isolated_env["db_path"]
    db_blue: HubDatabase = isolated_env["db"]
    runner: ThreadRunManager = isolated_env["runner"]
    ws_dir = str(isolated_env["workspace_dir"])

    now_ts = time.time()
    due_task = db_blue.create_dots_task(
        title="双槽防重并发巡检",
        goal_prompt="检查核心服务存活状态",
        workspace_dir=ws_dir,
        schedule_kind="interval",
        schedule_expr="30m",
        engine="codex",
        enabled=True,
        next_run_at=now_ts - 5.0,
    )

    with closing(HubDatabase(db_path)) as db_green:
        barrier = threading.Barrier(2)

        def _claim_worker(db_inst: HubDatabase, inst_id: str) -> list[dict[str, Any]]:
            barrier.wait(timeout=5.0)
            return db_inst.claim_due_dots_tasks(
                now_ts,
                inst_id,
                ProactiveDotsManager._next_schedule_for_claim,
                lease_sec=900.0,
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            fut_blue = pool.submit(_claim_worker, db_blue, "hub-blue-slot")
            fut_green = pool.submit(_claim_worker, db_green, "hub-green-slot")
            claimed_blue = fut_blue.result(timeout=5.0)
            claimed_green = fut_green.result(timeout=5.0)

        total_claimed = len(claimed_blue) + len(claimed_green)
        assert total_claimed == 1, f"双实例并发抢占只能成功 1 个，实际 blue={len(claimed_blue)}, green={len(claimed_green)}"
        winner_id = "hub-blue-slot" if claimed_blue else "hub-green-slot"
        persisted = db_blue.get_dots_task(due_task["id"])
        assert persisted is not None
        assert persisted["lease_instance_id"].startswith(winner_id + ":")
        assert persisted["last_status"] == "running"
        assert persisted["next_run_at"] == pytest.approx(now_ts + 1800.0)

    # 验证 DrainControl.begin() 立即调用 dots.stop() 停止旧槽后台轮询抢占
    async def _drain_stops_dots() -> None:
        dots_mgr = ProactiveDotsManager(db_blue, runner)
        checkin_mgr = WorkBuddyCheckinManager(db=db_blue, exit_router=runner.exit_router)
        bridge_mgr = PCBridgeManager(db=db_blue, runner=runner)
        control = DrainControl(runner, bridge_mgr, checkin_mgr, dots=dots_mgr)

        dots_mgr.start()
        assert dots_mgr._stopped is False
        assert dots_mgr._poll_task is not None and not dots_mgr._poll_task.done()

        try:
            st = await control.begin(DrainOptions(grace_sec=0.05, max_wait_sec=0.2))
            assert st["draining"] is True
            assert dots_mgr._stopped is True
            assert dots_mgr._poll_task is None
        finally:
            await dots_mgr.stop()
            await control.close(db_blue)

    asyncio.run(_drain_stops_dots())


def test_dots_three_outcomes_and_non_default_account_isolation(
    isolated_env: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证三态结果闭环（silent 消红点、notified 保未读、needs_confirm 入待办收件箱）及绑定非默认账号不污染全局活跃账号。"""
    db: HubDatabase = isolated_env["db"]
    runner: ThreadRunManager = isolated_env["runner"]
    ws_dir = str(isolated_env["workspace_dir"])

    # 先让 codex 默认账号处于已登录状态，再添加非默认账号，验证不会覆盖全局活跃账号 'default'
    codex_auth_dir = isolated_env["home_dir"] / ".codex"
    codex_auth_dir.mkdir(parents=True, exist_ok=True)
    (codex_auth_dir / "auth.json").write_text(
        '{"access_token":"test-default-token"}\n',
        encoding="utf-8",
    )
    alt_acct = ea.change(db, "codex", name="常驻后台巡检专用号")["items"][-1]["id"]
    assert ea.active(db, "codex") == "default"

    scripted_reply = ""
    observed_turn_accounts: list[tuple[str, str]] = []

    async def _scripted_execute(**kw: Any):
        eng = kw["engine"]
        observed_turn_accounts.append((eng, ea.active(db, eng)))
        acc = kw["acc"]
        acc.content = scripted_reply
        return acc, 0, ""

    monkeypatch.setattr(runner, "_execute_cli_once", _scripted_execute)
    dots_mgr = ProactiveDotsManager(db, runner)
    app = build_api_app(db, runner.exit_router, runner, dots=dots_mgr)

    async def _scenario() -> None:
        nonlocal scripted_reply
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50001))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers=TAILNET_HEADERS,
        ) as client:
            # 创建绑定非默认 Codex 账号 alt_acct 的常驻任务
            r_create = await client.post(
                "/api/dots",
                json={
                    "title": "网关与磁盘巡检任务",
                    "goal_prompt": "检查磁盘余量、反向隧道与后台队列健康状态",
                    "workspace_dir": ws_dir,
                    "schedule_kind": "interval",
                    "schedule_expr": "60m",
                    "engine": "codex",
                    "account_id": alt_acct,
                    "permission_mode": "delegate",
                    "notify_policy": "important",
                    "thread_mode": "new_each",
                },
            )
            assert r_create.status_code == 200, r_create.text
            task_id = r_create.json()["task"]["id"]
            assert ea.active(db, "codex") == "default"

            # --- 状态 1：[静默巡检正常] -> 自动 mark_thread_read (unread_done == 0)，outcome == 'silent' ---
            scripted_reply = "[静默巡检正常] 所有磁盘分区使用率低于 55%，隧道延迟稳定。"
            r_run1 = await client.post(f"/api/dots/{task_id}/run-now")
            assert r_run1.status_code == 200, r_run1.text
            tid_silent = r_run1.json()["thread_id"]
            await asyncio.gather(*list(runner._active_tasks.values()))

            t_silent = db.get_thread(tid_silent)
            assert t_silent is not None
            assert t_silent["unread_done"] == 0
            runs_1 = (await client.get(f"/api/dots/{task_id}/runs")).json()["runs"]
            assert runs_1[0]["outcome"] == "silent"
            assert runs_1[0]["status"] == "ok_silent"
            inbox_1 = (await client.get("/api/inbox")).json()
            assert all(it["thread_id"] != tid_silent for it in inbox_1["items"])

            # --- 状态 2：普通重要发现 -> 保留 unread_done == 1，outcome == 'notified' ---
            scripted_reply = "巡检发现：/var/log 在过去 1 小时新增 1.8GB 归档日志，当前空间充足但建议关注。"
            r_run2 = await client.post(f"/api/dots/{task_id}/run-now")
            assert r_run2.status_code == 200, r_run2.text
            tid_notified = r_run2.json()["thread_id"]
            await asyncio.gather(*list(runner._active_tasks.values()))

            t_notified = db.get_thread(tid_notified)
            assert t_notified is not None
            assert t_notified["unread_done"] == 1
            runs_2 = (await client.get(f"/api/dots/{task_id}/runs")).json()["runs"]
            assert runs_2[0]["outcome"] == "notified"
            assert runs_2[0]["status"] == "notified"

            # --- 状态 3：末尾带确认问句 -> 自动归类 outcome == 'needs_confirm' 并进入 GET /api/inbox ---
            scripted_reply = (
                "巡检发现备用隧道出现连续握手超时，恢复需重拉转发守护进程。\n"
                "请确认是否执行重启备用隧道守护进程？"
            )
            r_run3 = await client.post(f"/api/dots/{task_id}/run-now")
            assert r_run3.status_code == 200, r_run3.text
            tid_confirm = r_run3.json()["thread_id"]
            await asyncio.gather(*list(runner._active_tasks.values()))

            t_confirm = db.get_thread(tid_confirm)
            assert t_confirm is not None
            runs_3 = (await client.get(f"/api/dots/{task_id}/runs")).json()["runs"]
            assert runs_3[0]["outcome"] == "needs_confirm"
            assert runs_3[0]["status"] == "needs_confirm"

            dots_list = (await client.get("/api/dots")).json()
            assert dots_list["summary"]["needs_confirm"] == 1
            assert dots_list["summary"]["notified_today"] >= 1
            assert dots_list["summary"]["silent_today"] >= 1

            inbox_3 = (await client.get("/api/inbox")).json()
            confirm_items = [it for it in inbox_3["items"] if it["thread_id"] == tid_confirm]
            assert len(confirm_items) == 1
            assert confirm_items[0]["kind"] == "needs_confirm"
            assert "请确认是否执行" in confirm_items[0]["excerpt"]
            assert inbox_3["counts"]["needs_confirm"] >= 1

            # --- 验证非默认 account_id 隔离性：三轮执行内部均为 alt_acct，而全局默认账号始终保持 'default' ---
            assert observed_turn_accounts == [
                ("codex", alt_acct),
                ("codex", alt_acct),
                ("codex", alt_acct),
            ]
            assert ea.active(db, "codex") == "default"
            r_accts = await client.get("/api/engine-accounts/codex")
            assert r_accts.status_code == 200
            assert r_accts.json()["active"] == "default"

    asyncio.run(_scenario())


def test_dots_late_callback_and_draining_heartbeat(isolated_env, monkeypatch):
    db, runner = isolated_env['db'], isolated_env['runner']
    task = db.create_dots_task(workspace_dir=str(isolated_env['workspace_dir']), thread_mode='new_each',
                               enabled=True, next_run_at=1, schedule_expr='1m')
    tid = task['id']
    callbacks = []
    async def start_turn(**kwargs):
        callbacks.append(kwargs['on_turn_finished'])
    monkeypatch.setattr(runner, 'start_turn', start_turn)
    async def scenario():
        mgr = ProactiveDotsManager(db, runner)
        old = await mgr.trigger_task_now(tid)
        with pytest.raises(RuntimeError, match='运行中'):
            await mgr.trigger_task_now(tid)
        token = db.get_dots_task(tid)['lease_instance_id']
        await mgr.stop()
        db.update_dots_task(tid, lease_until=time.time()+1)
        mgr.renew_leases()
        assert db.get_dots_task(tid)['lease_until'] > time.time()+850
        peer = ProactiveDotsManager(db, runner)
        assert await peer.tick(now_ts=time.time()+100) == 0
        # 模拟心跳丢失后重新领取；两轮即便归属同一实例也须分开。
        db.update_dots_task(tid, lease_until=1)
        assert await peer.tick() == 1
        newer = db.get_dots_task(tid)
        assert newer['lease_instance_id'] != token
        mgr.renew_leases()
        assert db.get_dots_task(tid)['lease_until'] == newer['lease_until']
        for _ in range(2):
            callbacks[0]({'status':'done', 'content':'旧轮完成'})
        row = db.get_dots_task(tid)
        assert (row['lease_instance_id'], row['last_status'], row['run_count']) == (newer['lease_instance_id'], 'running', 1)
        runs = {r['id']: r for r in db.list_dots_runs(tid)}
        assert runs[old['run_id']]['status'] == 'notified'
        assert sum(r['status'] == 'running' for r in runs.values()) == 1
        callbacks[1]({'status':'done', 'content':'新轮完成'})
        row = db.get_dots_task(tid)
        assert (row['lease_instance_id'], row['last_status'], row['run_count']) == ('', 'notified', 2)
    asyncio.run(scenario())


def test_dots_only_active_slot_claims(isolated_env, monkeypatch, tmp_path):
    db, runner = isolated_env['db'], isolated_env['runner']
    mgr = ProactiveDotsManager(db, runner)
    task = db.create_dots_task(enabled=True, next_run_at=1, schedule_expr='5m',
                               workspace_dir=str(isolated_env['workspace_dir']))
    path = tmp_path / 'router.json'
    monkeypatch.setattr(proactive_dots, 'HUB_SLOT', 'blue')
    monkeypatch.setenv('HUB_ROUTER_STATE_PATH', str(path))
    start = AsyncMock()
    monkeypatch.setattr(runner, 'start_turn', start)
    async def scenario():
        for state in (None, 'broken', '[]', '{"active_slot":"green"}'):
            if state is not None:
                path.write_text(state)
            assert await mgr.tick() == 0
            with pytest.raises(RuntimeError, match='不是主槽'):
                await mgr.trigger_task_now(task['id'])
            assert db.get_dots_task(task['id'])['next_run_at'] == 1
        path.write_text('{"active_slot":"blue"}')
        assert await mgr.tick() == 1
        start.assert_awaited_once()
    asyncio.run(scenario())
