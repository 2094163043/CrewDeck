from __future__ import annotations

import argparse
import asyncio
import inspect
import logging
import os
import sys
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any, AsyncIterator

import uvicorn
from fastapi import FastAPI
from fastapi.middleware.gzip import GZipMiddleware

from modules.auth_core import AuthManager, format_initial_password_banner
from modules.cli_runners import ThreadRunManager
from modules.config import (
    DATA_DIR,
    DB_PATH,
    EXIT_PROXY_HOST,
    EXIT_PROXY_PORT,
    HOME_DIR,
    HTTP_HOST,
    HTTP_PORT,
    LOG_DIR,
    merge_workspaces,
)
from modules.db import HubDatabase
from modules.engine_extensions import EngineExtensionRegistry
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager
from modules.workbuddy_checkin import WorkBuddyCheckinManager

# 兼容导入常驻主动任务管理器（若并发合入前模块尚未落盘则回退为空，合入后自动激活）
try:
    from modules.proactive_dots import ProactiveDotsManager
except ModuleNotFoundError as _dots_err:
    if _dots_err.name != "modules.proactive_dots":
        raise
    ProactiveDotsManager = None

# 兼容导入统一推送管理器（若并发合入前模块尚未落盘则回退为空，合入后自动激活）
try:
    from modules.push_hub import PushHubManager
except ModuleNotFoundError as _push_err:
    if _push_err.name != "modules.push_hub":
        raise
    PushHubManager = None

# 兼容导入 IM 通道管理器（若并发合入前模块尚未落盘则回退为空，合入后自动激活）
try:
    from modules.im_channels import IMChannelManager
except ModuleNotFoundError as _im_err:
    if _im_err.name != "modules.im_channels":
        raise
    IMChannelManager = None

# 兼容导入长任务精细提醒引擎（若并发合入前模块尚未落盘则回退为空，合入后自动激活）
try:
    from modules.reminder_engine import LongTaskReminderService
except ModuleNotFoundError as _reminder_err:
    if _reminder_err.name != "modules.reminder_engine":
        raise
    LongTaskReminderService = None

# 兼容导入跨会话零耗接力引擎（若并发合入前模块尚未落盘则回退为空，合入后自动激活）
try:
    from modules.relay_engine import ThreadRelayService
except ModuleNotFoundError as _relay_err:
    if _relay_err.name != "modules.relay_engine":
        raise
    ThreadRelayService = None


# 后台 WAL PASSIVE 检查点默认间隔（秒）；环境变量 <=0 时关闭该循环。
WAL_CHECKPOINT_DEFAULT_INTERVAL_SEC = 180.0


def _wal_checkpoint_interval_sec() -> float:
    """读取 WAL 检查点间隔配置，非法值回退默认间隔。"""
    raw = os.environ.get("HUB_WAL_CHECKPOINT_INTERVAL_SEC", "").strip()
    if not raw:
        return WAL_CHECKPOINT_DEFAULT_INTERVAL_SEC
    try:
        return float(raw)
    except ValueError:
        logging.warning(
            "HUB_WAL_CHECKPOINT_INTERVAL_SEC=%r 非法，回退默认 %.0f 秒",
            raw,
            WAL_CHECKPOINT_DEFAULT_INTERVAL_SEC,
        )
        return WAL_CHECKPOINT_DEFAULT_INTERVAL_SEC


async def _wal_checkpoint_loop(db: HubDatabase, interval_sec: float) -> None:
    """低频触发非阻塞 WAL PASSIVE 检查点，避免 WAL 无界增长。"""
    while True:
        await asyncio.sleep(interval_sec)
        try:
            result = await asyncio.to_thread(db.wal_checkpoint_passive)
        except asyncio.CancelledError:
            raise
        except Exception:
            # 检查点失败不得影响主服务，记录后等待下一轮。
            logging.exception("WAL PASSIVE 检查点执行异常")
            continue
        if not result.get("skipped"):
            logging.info("WAL PASSIVE 检查点完成：%s", result)


def create_app() -> FastAPI:
    for d in (DATA_DIR, HOME_DIR, LOG_DIR):
        Path(d).mkdir(parents=True, exist_ok=True)
    for ws in merge_workspaces():
        Path(ws["path"]).mkdir(parents=True, exist_ok=True)

    db = HubDatabase(DB_PATH)
    exit_router = LocalExitProxyRouter(host=EXIT_PROXY_HOST, port=EXIT_PROXY_PORT)
    runner = ThreadRunManager(db=db, exit_router=exit_router)
    wb_checkin = WorkBuddyCheckinManager(db=db, exit_router=exit_router)
    # 将 WorkBuddy 使用事件接入签到管理器，实现使用中即时唤醒签到。
    if callable(getattr(wb_checkin, 'on_engine_used', None)):
        runner.on_engine_used_hook = wb_checkin.on_engine_used
    pc_bridge = PCBridgeManager(db=db, runner=runner)
    push_hub_cls: Any = PushHubManager
    if push_hub_cls is None:
        try:
            from modules.push_hub import PushHubManager as push_hub_cls
        except ModuleNotFoundError as exc:
            if exc.name != "modules.push_hub":
                raise
    push_hub = push_hub_cls(db=db) if push_hub_cls is not None else None
    im_hub_cls: Any = IMChannelManager
    if im_hub_cls is None:
        try:
            from modules.im_channels import IMChannelManager as im_hub_cls
        except ModuleNotFoundError as exc:
            if exc.name != "modules.im_channels":
                raise
    im_hub = im_hub_cls(db=db, runner=runner) if im_hub_cls is not None else None
    if push_hub is not None and im_hub is not None:
        push_hub.im_hub = im_hub
    runner.push_hub = push_hub
    pc_bridge.push_hub = push_hub
    dots_cls: Any = ProactiveDotsManager
    if dots_cls is None:
        try:
            from modules.proactive_dots import ProactiveDotsManager as dots_cls
        except ModuleNotFoundError as exc:
            if exc.name != "modules.proactive_dots":
                raise
    dots = dots_cls(db=db, runner=runner) if dots_cls is not None else None
    if dots is not None:
        dots.push_hub = push_hub
    # 长任务精细提醒与跨会话接力服务：复用同一 db/runner/push_hub 装配；
    # 模块未落盘时置空，路由挂载与注入自动降级，不影响主服务启动。
    reminder_service = (LongTaskReminderService(db, runner, push_hub)
                        if LongTaskReminderService is not None else None)
    relay_service = (ThreadRelayService(db, runner, push_hub=push_hub,
                                        reminder_service=reminder_service)
                     if ThreadRelayService is not None else None)
    # W-Wire-1 契约：runner 侧轮次终态回调（跑完推我）与上游结束事件经这两个属性联动。
    runner.reminder_service = reminder_service
    runner.relay_service = relay_service
    # 统一登记需要随服务启停的引擎扩展，签到管理由注册表驱动。
    extensions = EngineExtensionRegistry()
    extensions.register('workbuddy_checkin', wb_checkin)
    if im_hub is not None:
        extensions.register('im_channels', im_hub)

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        await exit_router.start()
        db.recover_interrupted_runs()
        extensions.start_all()
        # 启动常驻主动任务 Dots 调度循环
        if dots is not None:
            dots.start()
        # 启动长任务提醒巡检与接力兜底巡检：start 兼容同步/异步两种实现，
        # 单个服务启动失败只记录日志，不阻断蓝绿主流程。
        for service in (reminder_service, relay_service):
            try:
                starter = getattr(service, 'start', None)
                if callable(starter):
                    start_result = starter()
                    if inspect.isawaitable(start_result):
                        await start_result
            except Exception:
                logging.exception("提醒/接力服务启动异常")
        # 启动事件触发器后台轮询：start 兼容同步/异步两种实现，
        # 启动失败只记录日志，不阻断蓝绿主流程（webhook 等路由仍可用）。
        event_mgr = getattr(_app.state, 'event_mgr', None)
        if event_mgr is not None:
            try:
                start_result = event_mgr.start()
                if inspect.isawaitable(start_result):
                    await start_result
            except Exception:
                logging.exception("事件触发器服务启动异常")
        _app.state.drain.start(db, _app.state.threads_snapshot,
                               getattr(_app.state, 'ui_prefs_snapshot', None))
        runner.on_turn_done_hook = _app.state.schedule_quota_prefetch
        # 低频后台 WAL PASSIVE 检查点：PASSIVE 模式不阻塞并发读写。
        wal_task: asyncio.Task[None] | None = None
        wal_interval = _wal_checkpoint_interval_sec()
        if wal_interval > 0:
            wal_task = asyncio.create_task(
                _wal_checkpoint_loop(db, wal_interval), name="wal-checkpoint-passive"
            )
        try:
            yield
        finally:
            if wal_task is not None:
                wal_task.cancel()
                with suppress(asyncio.CancelledError):
                    await wal_task
            await _app.state.stop_quota_prefetch()
            await _app.state.drain.close(db)
            # drain 负责在跑轮次收口；再由运行器统一关闭 Kimi ACP 常驻进程，避免蓝绿槽残留。
            await runner.close()
            # 停止常驻主动任务 Dots 调度循环
            if dots is not None:
                await dots.stop()
            # 容错停止接力与提醒巡检（先于推送底座收尾，遵循蓝绿排空优雅停机规范）。
            for service in (relay_service, reminder_service):
                stopper = getattr(service, 'stop', None) if service is not None else None
                if callable(stopper):
                    try:
                        stop_result = stopper()
                        if inspect.isawaitable(stop_result):
                            await stop_result
                    except Exception:
                        # 单个服务停止失败不得阻断其余服务收尾。
                        logging.exception("提醒/接力服务停止异常")
            # 容错停止事件触发器轮询：stop 兼容同步/异步实现，
            # 先于推送底座收尾，确保排空/停机期间不再发起新一轮触发检查。
            event_mgr = getattr(_app.state, 'event_mgr', None)
            if event_mgr is not None:
                try:
                    stop_result = event_mgr.stop()
                    if inspect.isawaitable(stop_result):
                        await stop_result
                except Exception:
                    logging.exception("事件触发器服务停止异常")
            if push_hub is not None:
                try:
                    await push_hub.stop()
                except Exception:
                    # 推送底座停止失败不得阻断其余服务收尾。
                    logging.exception("统一推送底座停止异常")
            await extensions.stop_all()
            await exit_router.stop()

    build_kwargs: dict[str, Any] = dict(
        db=db,
        exit_router=exit_router,
        runner=runner,
        wb_checkin=wb_checkin,
        pc_bridge=pc_bridge,
        extensions=extensions,
    )
    sig_params = inspect.signature(build_api_app).parameters
    if "push_hub" in sig_params or any(
        p.kind == inspect.Parameter.VAR_KEYWORD for p in sig_params.values()
    ):
        build_kwargs["push_hub"] = push_hub
    if "im_hub" in sig_params or any(
        p.kind == inspect.Parameter.VAR_KEYWORD for p in sig_params.values()
    ):
        build_kwargs["im_hub"] = im_hub
    if "dots" in sig_params or any(
        p.kind == inspect.Parameter.VAR_KEYWORD for p in sig_params.values()
    ):
        build_kwargs["dots"] = dots
    if "reminder_service" in sig_params or any(
        p.kind == inspect.Parameter.VAR_KEYWORD for p in sig_params.values()
    ):
        build_kwargs["reminder_service"] = reminder_service
    if "relay_service" in sig_params or any(
        p.kind == inspect.Parameter.VAR_KEYWORD for p in sig_params.values()
    ):
        build_kwargs["relay_service"] = relay_service
    api_app = build_api_app(**build_kwargs)
    api_app.router.lifespan_context = lifespan
    api_app.add_middleware(GZipMiddleware, minimum_size=500, compresslevel=1)
    api_app.state.db = db
    api_app.state.exit_router = exit_router
    api_app.state.runner = runner
    api_app.state.wb_checkin = wb_checkin
    api_app.state.extensions = extensions
    api_app.state.pc_bridge = pc_bridge
    api_app.state.push_hub = push_hub
    api_app.state.im_hub = im_hub
    api_app.state.dots = dots
    api_app.state.reminder_service = reminder_service
    api_app.state.relay_service = relay_service
    api_app.state.drain.dots = dots
    # 注入排空态探测回调：蓝绿旧槽排空时，AGY 静默看门狗据此缩短自动收尾阈值。
    runner.drain_probe = lambda: bool(getattr(api_app.state.drain, 'draining', False))
    return api_app


def _run_reset_password_cli(argv: list[str]) -> int:
    """命令行重置管理员密码并作废全部旧会话（不启动 Web 服务）。"""
    parser = argparse.ArgumentParser(prog="app.py", description="TailAI Hub 管理员密码重置工具")
    parser.add_argument("--reset-password", nargs="?", const="", metavar="USERNAME",
                        help="重置管理员密码（可选直接跟用户名，默认沿用当前用户名）")
    parser.add_argument("--username", default="", help="显式指定新的管理员用户名")
    parser.add_argument("--password", default="", help="显式指定新密码（留空则自动生成 12 位随机密码）")
    args = parser.parse_args(argv)
    Path(DATA_DIR).mkdir(parents=True, exist_ok=True)
    db = HubDatabase(DB_PATH)
    mgr = AuthManager(db)
    target_user = (args.username or args.reset_password or "").strip() or None
    raw_pass = (args.password or "").strip() or None
    try:
        username, new_password = mgr.reset_password(username=target_user, password=raw_pass)
    except ValueError as exc:
        sys.stderr.write(f"[TailAI Hub] 重置密码失败：{exc}\n")
        return 2
    sys.stdout.write(
        format_initial_password_banner(
            username,
            new_password,
            reason="管理员密码已重置，所有历史登录会话已自动失效（仅本次显示，请及时保存）：",
        )
    )
    sys.stdout.flush()
    return 0


if __name__ == "__main__" and "--reset-password" in sys.argv[1:]:
    raise SystemExit(_run_reset_password_cli(sys.argv[1:]))


app = create_app()


if __name__ == "__main__":
    server = uvicorn.Server(uvicorn.Config(app, host=HTTP_HOST, port=HTTP_PORT, log_level="info",
                                           proxy_headers=True, forwarded_allow_ips="127.0.0.1,::1"))
    app.state.drain.request_exit = lambda: setattr(server, "should_exit", True)
    server.run()
