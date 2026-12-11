"""常驻任务轮末热缓存提前压缩（proactive_dots）单测：触发边界、开关守卫与后台调度。"""

from __future__ import annotations

import asyncio
import time
from typing import Any
from unittest.mock import AsyncMock

import pytest

from modules import slash_commands
from modules.proactive_dots import ProactiveDotsManager, should_warm_cache_compact


# ============================================================================
# 三、proactive_dots：轮末热缓存窗口提前压缩
# ============================================================================


class _StubDB:
    """轻量数据库桩：仅提供 _maybe_warm_cache_compact 所需接口。"""

    def __init__(self, settings=None, thread=None, messages=None, checkpoint=None) -> None:
        self.settings = dict(settings or {})
        self.thread = thread
        self.messages = messages or []
        self.checkpoint = checkpoint or {}

    def get_setting(self, key: str, default: Any = None) -> Any:
        return self.settings.get(key, default)

    def get_thread(self, thread_id: str) -> dict | None:
        return self.thread

    def list_messages(self, thread_id: str, *, slim: bool = False) -> list[dict]:
        return self.messages

    def compact_checkpoint(self, thread_id: str) -> dict:
        return self.checkpoint


class _StubRunner:
    """轻量运行器桩：线程空闲状态与广播收集。"""

    def __init__(self) -> None:
        self._compacting: set[str] = set()
        self.running_ids: set[str] = set()
        self.broadcasts: list[dict] = []

    def is_running(self, thread_id: str) -> bool:
        return thread_id in self.running_ids

    def broadcast_global(self, payload: dict) -> None:
        self.broadcasts.append(payload)


def _make_task(**overrides: Any) -> dict:
    """构造一条周期性常驻任务配置。"""
    task = {
        "id": "task-1",
        "title": "巡检",
        "engine": "claude",
        "schedule_kind": "interval",
        "schedule_expr": "60m",
    }
    task.update(overrides)
    return task


def _make_thread(engine: str = "claude") -> dict:
    """构造一条会话线程记录。"""
    return {"id": "thread-1", "preferred_engine": engine, "last_engine": engine}


def test_should_warm_cache_compact_boundaries() -> None:
    """覆盖 once / 短间隔 / 低占用短对话 / 满足条件各边界。"""
    now = 1000.0
    info_ok = {"context_pct": 0.5, "uncompressed_rounds": 6}

    # 1) once 单次任务不触发
    ok, reason = should_warm_cache_compact(
        _make_task(schedule_kind="once"), _make_thread(), now, now + 3600.0, info_ok,
    )
    assert ok is False and "once" in reason

    # 2) 无下次运行时间（已停用）不触发
    ok, _ = should_warm_cache_compact(_make_task(), _make_thread(), now, 0.0, info_ok)
    assert ok is False

    # 3) 下次间隔短于缓存 TTL 的 85%（claude TTL=300，阈值 255s）不触发
    ok, reason = should_warm_cache_compact(
        _make_task(), _make_thread(), now, now + 250.0, info_ok,
    )
    assert ok is False and "缓存" in reason

    # 3b) 长窗口引擎 agy：TTL=3600，间隔 3000 < 3060 同样不触发
    ok, _ = should_warm_cache_compact(
        _make_task(engine="agy"), _make_thread("agy"), now, now + 3000.0, info_ok,
    )
    assert ok is False

    # 4) 低占用且短对话不触发
    ok, reason = should_warm_cache_compact(
        _make_task(), _make_thread(), now, now + 3600.0,
        {"context_pct": 0.1, "uncompressed_rounds": 2},
    )
    assert ok is False and "30%" in reason

    # 5) 上下文占用占比达到 30% 触发
    ok, _ = should_warm_cache_compact(
        _make_task(), _make_thread(), now, now + 3600.0,
        {"context_pct": 0.30, "uncompressed_rounds": 0},
    )
    assert ok is True

    # 6) 无精确占比但未压缩轮次 >= 4 触发
    ok, _ = should_warm_cache_compact(
        _make_task(), _make_thread(), now, now + 3600.0,
        {"context_pct": None, "uncompressed_rounds": 4},
    )
    assert ok is True

    # 7) 长窗口引擎满足全部条件触发
    ok, _ = should_warm_cache_compact(
        _make_task(engine="muse"), _make_thread("muse"), now, now + 7200.0, info_ok,
    )
    assert ok is True


def test_read_thread_context_info_with_checkpoint() -> None:
    """上下文信息读取：占比取最近带窗口的助手消息，轮次按检查点 cutoff 统计。"""
    messages = [
        {"id": 5, "role": "assistant", "context_window": 100000, "input_tokens": 20000, "cached_tokens": 10000},
        {"id": 9, "role": "assistant", "context_window": 0, "input_tokens": 0, "cached_tokens": 0},
    ]
    db = _StubDB(messages=messages, checkpoint={"cutoff": 8})
    mgr = ProactiveDotsManager(db, _StubRunner())
    info = mgr._read_thread_context_info("thread-1")
    assert info["context_pct"] == pytest.approx(0.30)  # 30000 / 100000
    assert info["uncompressed_rounds"] == 1  # 仅 id=9 在 cutoff=8 之后


def test_warm_cache_compact_triggers_and_calls_compact(monkeypatch: pytest.MonkeyPatch) -> None:
    """满足条件时异步调用 slash_commands.compact 并广播留痕。"""
    compact_mock = AsyncMock(return_value={"mode": "native", "compacted": True})
    monkeypatch.setattr(slash_commands, "compact", compact_mock)
    messages = [
        {"id": 1, "role": "assistant", "context_window": 200000, "input_tokens": 40000, "cached_tokens": 30000},
    ]
    db = _StubDB(thread=_make_thread(), messages=messages)
    runner = _StubRunner()
    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    # 占比 0.35 >= 0.30，间隔 3600 > claude TTL 300*0.85 → 触发
    asyncio.run(mgr._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_awaited_once()
    args, _ = compact_mock.await_args
    assert args[0] is db and args[1] is runner and args[2] == "thread-1"
    assert args[3] == {"reason": "warm_cache_precompact"}
    # 广播留痕
    assert any(b.get("type") == "dots_warm_compact" and b.get("reason") == "warm_cache_precompact"
               for b in runner.broadcasts)
    assert "thread-1" not in mgr._warm_compact_inflight


def test_warm_cache_compact_disabled_by_setting(monkeypatch: pytest.MonkeyPatch) -> None:
    """settings 开关 dots_warm_compact_enabled=False 时不压缩（默认开启）。"""
    compact_mock = AsyncMock()
    monkeypatch.setattr(slash_commands, "compact", compact_mock)
    db = _StubDB(settings={"dots_warm_compact_enabled": False}, thread=_make_thread(), messages=[])
    runner = _StubRunner()
    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    asyncio.run(mgr._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_not_awaited()


def test_warm_cache_compact_guards_busy_and_error_outcome(monkeypatch: pytest.MonkeyPatch) -> None:
    """线程忙碌 / 压缩中 / 防重入 / error 结局时不触发压缩。"""
    compact_mock = AsyncMock()
    monkeypatch.setattr(slash_commands, "compact", compact_mock)
    now = time.time()

    # 线程仍在运行
    db = _StubDB(thread=_make_thread(), messages=[])
    runner = _StubRunner()
    runner.running_ids.add("thread-1")
    mgr = ProactiveDotsManager(db, runner)
    asyncio.run(mgr._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_not_awaited()

    # 线程正在压缩中
    db2 = _StubDB(thread=_make_thread(), messages=[])
    runner2 = _StubRunner()
    runner2._compacting.add("thread-1")
    mgr2 = ProactiveDotsManager(db2, runner2)
    asyncio.run(mgr2._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_not_awaited()

    # 防重入：同线程已有进行中的提前压缩
    mgr2._warm_compact_inflight.add("thread-1")
    runner2._compacting.clear()
    asyncio.run(mgr2._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_not_awaited()
    mgr2._warm_compact_inflight.clear()

    # outcome=error / aborted 时即使其余条件满足也不触发
    messages = [
        {"id": 1, "role": "assistant", "context_window": 100000, "input_tokens": 50000, "cached_tokens": 0},
    ]
    db3 = _StubDB(thread=_make_thread(), messages=messages)
    runner3 = _StubRunner()
    mgr3 = ProactiveDotsManager(db3, runner3)
    asyncio.run(mgr3._maybe_warm_cache_compact(_make_task(), "thread-1", "error", now + 3600.0, now))
    asyncio.run(mgr3._maybe_warm_cache_compact(_make_task(), "thread-1", "aborted", now + 3600.0, now))
    compact_mock.assert_not_awaited()


def test_warm_cache_compact_swallows_compact_exception(monkeypatch: pytest.MonkeyPatch) -> None:
    """compact 抛异常时被完全吞掉：不向调用方传播，防重入集合正确清理。"""
    compact_mock = AsyncMock(side_effect=RuntimeError("压缩服务不可用"))
    monkeypatch.setattr(slash_commands, "compact", compact_mock)
    messages = [
        {"id": 1, "role": "assistant", "context_window": 100000, "input_tokens": 60000, "cached_tokens": 0},
    ]
    db = _StubDB(thread=_make_thread(), messages=messages)
    runner = _StubRunner()
    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    # 异常不外抛
    asyncio.run(mgr._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_awaited_once()
    assert "thread-1" not in mgr._warm_compact_inflight
    # 即使 compact 触发全链路异常（含广播），也不炸主流程
    assert not any(b.get("type") == "dots_warm_compact" for b in runner.broadcasts)


def test_warm_cache_compact_scheduled_as_background_task(monkeypatch: pytest.MonkeyPatch) -> None:
    """_schedule_warm_cache_compact 以 asyncio 后台任务运行并完成 compact 调用。"""
    compact_mock = AsyncMock(return_value={})
    monkeypatch.setattr(slash_commands, "compact", compact_mock)
    messages = [
        {"id": 1, "role": "assistant", "context_window": 100000, "input_tokens": 60000, "cached_tokens": 0},
    ]
    db = _StubDB(thread=_make_thread(), messages=messages)
    runner = _StubRunner()
    mgr = ProactiveDotsManager(db, runner)

    async def _scenario() -> None:
        task = _make_task(next_run_at=time.time() + 3600.0)
        mgr._schedule_warm_cache_compact(task, "thread-1", "notified", time.time())
        # 等待后台任务真正执行完成
        pending = list(mgr._warm_compact_tasks)
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    asyncio.run(_scenario())
    compact_mock.assert_awaited_once()
    assert mgr._warm_compact_tasks == set()  # done_callback 已清理强引用
