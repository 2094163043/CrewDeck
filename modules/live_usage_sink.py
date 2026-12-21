"""共享实时用量落库与 429 冷却辅助。

本模块集中提供两件事：
1. ``ThrottledLiveUsageSink``：把流式/多轮工具循环中不断变化的 token 与费用
   按固定间隔（默认 1 秒）节流落库，并在落库成功后广播 ``usage_updated``。
   同时支持主会话消息（message）与子代理运行（subagent_run）两种落库回调。
2. ``record_rate_limit_cooldown`` / ``record_provider_or_engine_429``：统一的
   429/限流冷却落库入口，容错调用账号冷却模块并在成功后广播冷却变更。
"""
from __future__ import annotations

import copy
import math
import threading
import time
from typing import Any, Callable

# 统一计费字段顺序：签名与落库都以此为准，避免调用方传入顺序不同导致误判变化。
USAGE_FIELDS = ("input_tokens", "cached_tokens", "output_tokens", "reasoning_tokens", "cost_usd")
_TOKEN_FIELDS = ("input_tokens", "cached_tokens", "output_tokens", "reasoning_tokens")


def _normalize_usage(usage: Any) -> dict[str, Any] | None:
    """把用量字典归一化为固定数值字段，并保留调用方附加的元数据。"""
    if not isinstance(usage, dict):
        return None
    normalized: dict[str, Any] = {}
    for field in _TOKEN_FIELDS:
        try:
            value = int(usage.get(field) or 0)
        except (TypeError, ValueError, OverflowError):
            value = 0
        normalized[field] = max(0, value)
    try:
        cost = float(usage.get("cost_usd") or 0.0)
    except (TypeError, ValueError, OverflowError):
        cost = 0.0
    if not math.isfinite(cost) or cost < 0:
        cost = 0.0
    normalized["cost_usd"] = round(cost, 6)
    # 保留 model / stage_metrics / context_window 等可选字段，供落库回调按需使用。
    for key, value in usage.items():
        if key not in normalized:
            normalized[key] = copy.deepcopy(value)
    return normalized


def _usage_signature(usage: dict[str, Any]) -> tuple[Any, ...]:
    """生成用量签名；任一 token/cost 字段变化都会得到新签名。"""
    return tuple(usage.get(field) for field in USAGE_FIELDS)


def _has_positive_usage(usage: dict[str, Any]) -> bool:
    """至少存在一个大于 0 的 token 或费用字段才视为有效用量。"""
    return any((usage.get(field) or 0) > 0 for field in USAGE_FIELDS)


def _safe_broadcast(broadcast_fn: Callable[[dict[str, Any]], Any] | None, payload: dict[str, Any]) -> None:
    """广播失败绝不影响主流程。"""
    if not callable(broadcast_fn):
        return
    try:
        broadcast_fn(payload)
    except Exception:
        pass


def resolve_usage_broadcaster(*callbacks: Any) -> Callable[[dict[str, Any]], Any] | None:
    """从进度回调或闭包中容错解析全局广播函数（如 runner.broadcast_global）。

    兼容直接传入绑定方法、自定义闭包以及多层包装的进度回调；解析不到时返回 None。
    """
    pending = list(callbacks)
    seen: set[int] = set()
    while pending and len(seen) < 32:
        current = pending.pop(0)
        if current is None or id(current) in seen:
            continue
        seen.add(id(current))
        try:
            for candidate in (current, getattr(current, "__self__", None)):
                broadcaster = getattr(candidate, "broadcast_global", None)
                if callable(broadcaster):
                    return broadcaster
            closure = getattr(current, "__closure__", None) or ()
            for cell in closure:
                try:
                    pending.append(cell.cell_contents)
                except (ValueError, AttributeError):
                    continue
        except Exception:
            continue
    return None


class ThrottledLiveUsageSink:
    """按时间间隔节流的实时用量落库与广播封装。

    - 仅当 token/cost 任一字段大于 0 且签名相对上次已落库值发生变化时才触发写入；
    - 首次有效用量立即落库，后续变化在 ``interval_sec`` 窗口内合并为待写；
    - ``force_flush`` 供轮次终态、异常退出或收尾阶段强制补写最后一次待写用量。
    """

    def __init__(
        self,
        flush_fn: Callable[[dict[str, Any]], Any],
        broadcast_fn: Callable[[dict[str, Any]], Any] | None = None,
        interval_sec: float = 1.0,
        *,
        clock: Callable[[], float] | None = None,
    ) -> None:
        if not callable(flush_fn):
            raise TypeError("flush_fn 必须是可调用对象")
        self._flush_fn = flush_fn
        self._broadcast_fn = broadcast_fn
        try:
            interval = float(interval_sec)
        except (TypeError, ValueError, OverflowError):
            interval = 1.0
        self._interval_sec = max(0.0, interval)
        self._clock = clock or time.monotonic
        self._lock = threading.RLock()
        self._last_signature: tuple[Any, ...] | None = None
        self._last_flush_at: float | None = None
        self._pending_usage: dict[str, Any] | None = None
        self._pending_signature: tuple[Any, ...] | None = None
        self.flush_count = 0
        self.last_error: Exception | None = None

    @property
    def interval_sec(self) -> float:
        return self._interval_sec

    @property
    def last_signature(self) -> tuple[Any, ...] | None:
        with self._lock:
            return self._last_signature

    @property
    def last_flush_at(self) -> float | None:
        with self._lock:
            return self._last_flush_at

    @property
    def has_pending(self) -> bool:
        with self._lock:
            return self._pending_usage is not None and self._pending_signature != self._last_signature

    def update(self, usage: Any, *, force: bool = False) -> bool:
        """提交一份累计用量快照；返回本次是否真正触发落库。"""
        normalized = _normalize_usage(usage)
        if normalized is None or not _has_positive_usage(normalized):
            return False
        signature = _usage_signature(normalized)
        with self._lock:
            # 与上次落库签名一致时直接去重，避免重复写库与重复广播。
            if signature == self._last_signature and not force:
                return False
            self._pending_usage = normalized
            self._pending_signature = signature
            if not force and self._last_flush_at is not None:
                elapsed = self._clock() - self._last_flush_at
                if elapsed < self._interval_sec:
                    return False
            return self._flush_locked(force=force)

    # 兼容不同调用方的语义化命名。
    record = update

    def _flush_locked(self, *, force: bool = False) -> bool:
        usage = self._pending_usage
        signature = self._pending_signature
        if usage is None or signature is None:
            return False
        if signature == self._last_signature:
            self._pending_usage = None
            self._pending_signature = None
            return False
        if not force and self._last_flush_at is not None:
            elapsed = self._clock() - self._last_flush_at
            if elapsed < self._interval_sec:
                return False
        try:
            self._flush_fn(copy.deepcopy(usage))
        except Exception as exc:
            # 落库失败保留待写快照，等待下一次更新或 force_flush 重试。
            self.last_error = exc
            return False
        self.last_error = None
        self._last_signature = signature
        self._last_flush_at = self._clock()
        self._pending_usage = None
        self._pending_signature = None
        self.flush_count += 1
        _safe_broadcast(self._broadcast_fn, {"type": "usage_updated"})
        return True

    def force_flush(self, usage: Any = None) -> bool:
        """忽略节流间隔强制补写；若传入新用量快照则先合并再写。"""
        with self._lock:
            if usage is not None:
                normalized = _normalize_usage(usage)
                if normalized is not None and _has_positive_usage(normalized):
                    signature = _usage_signature(normalized)
                    if signature != self._last_signature:
                        self._pending_usage = normalized
                        self._pending_signature = signature
            return self._flush_locked(force=True)

    @classmethod
    def for_message(
        cls,
        db: Any,
        message_id: int | None,
        *,
        thread_id: str | None = None,
        broadcast_fn: Callable[[dict[str, Any]], Any] | None = None,
        interval_sec: float = 1.0,
        on_after_flush: Callable[[dict[str, Any]], Any] | None = None,
        clock: Callable[[], float] | None = None,
    ) -> "ThrottledLiveUsageSink":
        """构造主会话消息落库回调：通过 update_message_progress 写 messages 表。"""
        if db is None or message_id is None:
            raise ValueError("主会话实时用量需要 db 与 message_id")
        msg_id = int(message_id)

        def flush_fn(usage: dict[str, Any]) -> None:
            fields: dict[str, Any] = {field: usage.get(field, 0) for field in USAGE_FIELDS}
            if usage.get("model"):
                fields["model"] = str(usage["model"])
            if isinstance(usage.get("stage_metrics"), dict):
                fields["stage_metrics"] = usage["stage_metrics"]
            if isinstance(usage.get("context_window"), int) and usage["context_window"] > 0:
                fields["context_window"] = usage["context_window"]
            db.update_message_progress(msg_id, thread_id=thread_id, **fields)
            if callable(on_after_flush):
                on_after_flush(usage)

        return cls(flush_fn, broadcast_fn=broadcast_fn, interval_sec=interval_sec, clock=clock)

    @classmethod
    def for_subagent_run(
        cls,
        db: Any,
        run_id: str | None,
        *,
        broadcast_fn: Callable[[dict[str, Any]], Any] | None = None,
        interval_sec: float = 1.0,
        on_after_flush: Callable[[dict[str, Any]], Any] | None = None,
        clock: Callable[[], float] | None = None,
    ) -> "ThrottledLiveUsageSink":
        """构造子代理运行落库回调：通过 update_subagent_run 写 subagent_runs 表。"""
        if db is None or not run_id:
            raise ValueError("子代理实时用量需要 db 与 run_id")
        target_run_id = str(run_id)

        def flush_fn(usage: dict[str, Any]) -> None:
            fields: dict[str, Any] = {field: usage.get(field, 0) for field in USAGE_FIELDS}
            if usage.get("model"):
                fields["model"] = str(usage["model"])
            if isinstance(usage.get("stage_metrics"), dict):
                fields["stage_metrics"] = usage["stage_metrics"]
            db.update_subagent_run(target_run_id, **fields)
            if callable(on_after_flush):
                on_after_flush(usage)

        return cls(flush_fn, broadcast_fn=broadcast_fn, interval_sec=interval_sec, clock=clock)


class AsyncSinkGuard:
    """包装异步上下文管理器，在正常退出、提前 return 或异常时强制补写实时用量。"""

    def __init__(self, context_manager: Any, sink: ThrottledLiveUsageSink | None) -> None:
        self._context_manager = context_manager
        self._sink = sink

    async def __aenter__(self):
        return await self._context_manager.__aenter__()

    async def __aexit__(self, exc_type, exc, tb):
        try:
            return await self._context_manager.__aexit__(exc_type, exc, tb)
        finally:
            if self._sink is not None:
                try:
                    self._sink.force_flush()
                except Exception:
                    pass


def record_rate_limit_cooldown(
    db: Any,
    engine: str,
    account_id: str,
    model: str,
    err_text: str,
    *,
    broadcast_fn: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any] | None:
    """统一 429/限流冷却落库辅助。

    容错调用 ``account_failover.mark_account_exhausted``（rate_limit 类型会自动解析
    上游 reset 时间并夹取安全冷却窗口）；仅在落库成功后安全广播冷却变更。
    任何异常都被吞掉并返回 None，绝不改变调用方原有错误返回。
    """
    if db is None:
        return None
    reason_text = str(err_text or "")
    engine_name = str(engine or "")
    account = str(account_id or "default")
    model_name = str(model or "")
    try:
        from . import account_failover as af
    except Exception:
        return None
    try:
        entry = af.mark_account_exhausted(
            db,
            engine_name,
            account,
            model_name,
            reason=reason_text,
            kind="rate_limit",
        )
    except Exception:
        return None
    _safe_broadcast(
        broadcast_fn,
        {"type": "usage_updated", "engine": engine_name, "cooldowns_changed": True},
    )
    return entry


def record_provider_or_engine_429(
    db: Any,
    engine: str,
    account_id: str = "default",
    model: str = "",
    err_text: str = "",
    *,
    broadcast_fn: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any] | None:
    """统一 429 冷却落库入口别名，兼容渠道（custom:*）与引擎账号两种标识。"""
    return record_rate_limit_cooldown(
        db,
        engine,
        account_id,
        model,
        err_text,
        broadcast_fn=broadcast_fn,
    )
