"""CrewDeck 常驻主动任务（Proactive Dots）纯标准库调度解析器与后台生命周期管理器。"""

from __future__ import annotations

import asyncio
import datetime
import inspect
import json
import os
import logging
import math
import re
import time
from pathlib import Path
from typing import Any

from . import account_failover as af, cli_runners, engine_accounts as ea, inbox_core, quota_forecast as qf, usage_core
from .config import (
    DEFAULT_WORKSPACES,
    ENGINE_SPECS,
    HUB_INSTANCE_ID,
    HUB_RUNTIME_DIR,
    HUB_SLOT,
    is_workbuddy_engine,
)
from .db import HubDatabase

# 后台轮询间隔（秒）与分布式实例抢占租约时长（秒）
POLL_INTERVAL_SECONDS = 5.0
DEFAULT_LEASE_SECONDS = 900.0

# Cron 向前扫描的最大分钟数（366 天 = 527040 分钟）
CRON_MAX_SCAN_MINUTES = 366 * 24 * 60

# 静默巡检正常回复前缀标记
SILENT_OK_PREFIX = "[静默巡检正常]"

# 支持的枚举集合
VALID_SCHEDULE_KINDS = ("interval", "daily", "cron", "once")
VALID_PERMISSION_MODES = ("delegate", "plan", "auto")
VALID_NOTIFY_POLICIES = ("important", "always")
VALID_THREAD_MODES = ("reuse", "new_each")

# 引擎提示词缓存窗口 TTL（秒）：短窗口引擎 5 分钟，其余长窗口 1 小时。
# 用于「下次唤醒时缓存大概率已过期」的热缓存提前压缩判定。
WARM_CACHE_TTL_BY_ENGINE: dict[str, float] = {
    "claude": 300.0,
    "workbuddy": 300.0,
    "workbuddy_intl": 300.0,
    "glm": 300.0,
    "kimi": 300.0,
    "agy": 3600.0,
    "codex": 3600.0,
    "openai": 3600.0,
    "pi": 3600.0,
    "droid": 3600.0,
    "muse": 3600.0,
    "deepseek": 3600.0,
}
# 未知引擎回退长窗口默认 TTL
DEFAULT_WARM_CACHE_TTL = 3600.0

# 热缓存提前压缩的 settings 开关 key（默认开启）与上下文压力门槛
WARM_COMPACT_ENABLED_SETTING = "dots_warm_compact_enabled"
WARM_COMPACT_MIN_CONTEXT_PCT = 0.30          # 最近上下文占用占比门槛
WARM_COMPACT_MIN_UNCOMPRESSED_ROUNDS = 4     # 未压缩轮次门槛（估算兜底）

# Dots 定时任务额度保护默认阈值（百分比）与持久化设置键。
# 任务表本身不含独立列，复用 settings JSON 按 task_id 做向后兼容存储，旧任务缺省按 90 生效。
DEFAULT_QUOTA_GUARD_PCT = 90
DOTS_QUOTA_GUARD_SETTING_KEY = "dots_quota_guard_pct_v1"
SKIPPED_NEAR_LIMIT_STATUS = "skipped_near_limit"


def normalize_quota_guard_pct(
    value: Any,
    *,
    default: int | float = DEFAULT_QUOTA_GUARD_PCT,
) -> int | float | None:
    """规范化 Dots 额度保护阈值；None/''/0/False 表示关闭，合法范围 1~100。"""
    if value is None or value is False:
        return None
    if isinstance(value, str):
        text = value.strip()
        if text == "":
            return None
        try:
            value = float(text)
        except ValueError as exc:
            raise ValueError("quota_guard_pct 必须为 1~100 的数字，或设为 null/0 关闭") from exc
    if isinstance(value, bool):
        raise ValueError("quota_guard_pct 必须为 1~100 的数字，或设为 null/0 关闭")
    if isinstance(value, (int, float)):
        num = float(value)
        if not math.isfinite(num):
            raise ValueError("quota_guard_pct 必须为有限数字")
        if num == 0:
            return None
        if num < 1 or num > 100:
            raise ValueError("quota_guard_pct 必须在 1~100 之间（设为 null/0 关闭）")
        return int(num) if num.is_integer() else num
    raise ValueError("quota_guard_pct 必须为 1~100 的数字，或设为 null/0 关闭")


def _read_dots_quota_guard_map(db: Any) -> dict[str, Any]:
    """读取按任务 ID 存储的 quota_guard_pct 映射，读取失败按空表处理。"""
    if db is None:
        return {}
    try:
        raw = db.get_setting(DOTS_QUOTA_GUARD_SETTING_KEY, {})
    except Exception:
        return {}
    return dict(raw) if isinstance(raw, dict) else {}


def _store_dots_quota_guard_pct(db: Any, task_id: str, value: Any) -> None:
    """持久化单个任务的 quota_guard_pct（不修改任务表结构，兼容旧数据）。"""
    if db is None:
        return
    key = str(task_id or "")
    if not key:
        return
    stored = normalize_quota_guard_pct(value)

    def _mutate(values: dict[str, Any]) -> dict[str, Any]:
        table = values.get(DOTS_QUOTA_GUARD_SETTING_KEY)
        if not isinstance(table, dict):
            table = {}
            values[DOTS_QUOTA_GUARD_SETTING_KEY] = table
        table[key] = stored
        return values

    mutate = getattr(db, "mutate_settings_json", None)
    if callable(mutate):
        try:
            mutate((DOTS_QUOTA_GUARD_SETTING_KEY,), _mutate)
            return
        except Exception:
            pass
    try:
        table = _read_dots_quota_guard_map(db)
        table[key] = stored
        db.set_setting(DOTS_QUOTA_GUARD_SETTING_KEY, table)
    except Exception:
        pass


def _overlay_dots_task_quota_guard(task: dict[str, Any], guard_map: dict[str, Any]) -> dict[str, Any]:
    """为任务字典补齐/覆盖 quota_guard_pct，旧任务未设置时默认 90。"""
    if not isinstance(task, dict):
        return task
    out = dict(task)
    task_id = str(out.get("id") or "")
    if task_id and task_id in guard_map:
        raw = guard_map[task_id]
    elif "quota_guard_pct" in out:
        raw = out.get("quota_guard_pct")
    else:
        raw = DEFAULT_QUOTA_GUARD_PCT
    try:
        out["quota_guard_pct"] = normalize_quota_guard_pct(raw)
    except ValueError:
        out["quota_guard_pct"] = DEFAULT_QUOTA_GUARD_PCT
    return out


def _safe_num(value: Any) -> float | None:
    """把数字或数字文本转为有限浮点数，布尔与无效值返回 None。"""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        num = float(value)
        return num if math.isfinite(num) else None
    if isinstance(value, str):
        text = value.strip().replace(",", "").replace("%", "")
        if not text:
            return None
        try:
            num = float(text)
        except ValueError:
            return None
        return num if math.isfinite(num) else None
    return None


def _parse_quota_ts(value: Any) -> float | None:
    """解析重置时间字段（秒/毫秒时间戳或 ISO 字符串）为 Unix 秒。"""
    num = _safe_num(value)
    if num is not None:
        if num <= 0:
            return None
        return num / 1000.0 if abs(num) >= 1e11 else num
    text = str(value or "").strip()
    if not text:
        return None
    try:
        parsed = datetime.datetime.fromisoformat(text.replace("Z", "+00:00").replace("z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=datetime.timezone.utc)
    return parsed.timestamp()


def _quota_window_expired(win: dict[str, Any], now: float) -> bool:
    """若窗口重置时间已过，视为旧窗口数据不再代表当前周期。"""
    for key in (
        "reset_at", "reset_at_iso", "resets_at", "resetAt", "resetTime",
        "reset_time", "reset_bucket",
    ):
        if key not in win:
            continue
        ts = _parse_quota_ts(win.get(key))
        if ts is not None and ts <= now:
            return True
    return False


def _quota_window_used_pct(win: Any, now: float) -> float | None:
    """从本地窗口字典提取已用百分比，优先 used_pct，其次剩余比例/用量字段。"""
    if not isinstance(win, dict) or _quota_window_expired(win, now):
        return None
    for key in (
        "used_pct", "used_percent", "usedPercent", "percent_used",
        "utilization", "usage_pct", "pct",
    ):
        value = _safe_num(win.get(key))
        if value is not None:
            return min(100.0, max(0.0, value))
    remaining = _safe_num(win.get("remaining_pct"))
    if remaining is not None:
        return min(100.0, max(0.0, 100.0 - remaining))
    used = _safe_num(win.get("used"))
    total = _safe_num(win.get("total"))
    if used is not None and total is not None and total > 0:
        return min(100.0, max(0.0, used * 100.0 / total))
    limit = _safe_num(win.get("limit"))
    remain = _safe_num(win.get("remaining"))
    if limit is not None and limit > 0 and remain is not None:
        return min(100.0, max(0.0, (limit - remain) * 100.0 / limit))
    return None


def _quota_card_credits_used_pct(card: dict[str, Any]) -> float | None:
    """从积分制本地快照提取已用百分比。"""
    explicit = _safe_num(card.get("credits_used_pct"))
    remaining = None
    for key in (
        "credits_remaining", "credits_available", "credits_balance",
        "credits_left", "credits_total",
    ):
        remaining = _safe_num(card.get(key))
        if remaining is not None:
            break
    capacity = _safe_num(card.get("credits_capacity"))
    if capacity is not None and capacity > 0 and remaining is not None:
        return min(100.0, max(0.0, (capacity - remaining) * 100.0 / capacity))
    if explicit is not None:
        return min(100.0, max(0.0, explicit))
    used = _safe_num(card.get("credits_used"))
    total = _safe_num(card.get("credits_total"))
    if used is not None and total is not None and total > 0 and used <= total:
        return min(100.0, max(0.0, used * 100.0 / total))
    return None


def _quota_card_max_used_pct(
    card: Any,
    engine: str,
    model: str,
    now: float,
) -> float | None:
    """提取单张本地额度卡片核心窗口/积分的最大已用百分比，无有效数据返回 None。"""
    if not isinstance(card, dict):
        return None
    values: list[float] = []
    windows = card.get("windows")
    if isinstance(windows, list) and windows:
        selected = windows
        try:
            picked = af.select_model_windows(engine, model, windows)
            if isinstance(picked, list) and picked:
                selected = picked
        except Exception:
            selected = windows
        for win in selected:
            pct = _quota_window_used_pct(win, now)
            if pct is not None:
                values.append(pct)
    for key in (
        "five_hour", "weekly", "teams_quota", "limits",
        "quota_windows", "window_5h", "window_weekly",
    ):
        obj = card.get(key)
        if isinstance(obj, dict):
            pct = _quota_window_used_pct(obj, now)
            if pct is not None:
                values.append(pct)
        elif isinstance(obj, list):
            for win in obj:
                pct = _quota_window_used_pct(win, now)
                if pct is not None:
                    values.append(pct)
    for key in ("used_pct", "credits_used_pct", "limit_used_pct"):
        pct = _safe_num(card.get(key))
        if pct is not None:
            values.append(min(100.0, max(0.0, pct)))
    credit_pct = _quota_card_credits_used_pct(card)
    if credit_pct is not None:
        values.append(credit_pct)
    remote = card.get("remote_quota")
    if isinstance(remote, dict):
        for key in ("used_pct", "used_percent"):
            pct = _safe_num(remote.get(key))
            if pct is not None:
                values.append(min(100.0, max(0.0, pct)))
    return max(values) if values else None


def _iter_swr_quota_setting_keys(db: Any) -> list[str]:
    """列出本地持久化的 SWR 额度快照键（含按账号隔离域摘要后缀的键）。"""
    keys = ["swr_quotas"]
    reader = getattr(db, "_reader", None) if db is not None else None
    if callable(reader):
        try:
            with reader() as conn:
                rows = conn.execute(
                    "SELECT key FROM settings WHERE key LIKE 'swr_quotas%'"
                ).fetchall()
            for row in rows:
                try:
                    key = str(row["key"])
                except Exception:
                    key = str(row[0]) if row else ""
                if key and key not in keys:
                    keys.append(key)
        except Exception:
            pass
    return keys


def _load_local_quota_cards(
    db: Any,
    engine: str,
    account_id: str,
    now: float,
) -> list[tuple[dict[str, Any], str]]:
    """只读加载指定账号的本地额度快照卡片，绝不触发任何网络探测。"""
    cards: list[tuple[dict[str, Any], str]] = []
    if db is None:
        return cards
    account_id = str(account_id or "")
    engine = str(engine or "")

    # 1) AGY 单账号本地快照
    try:
        snap = db.get_setting(ea.scoped(usage_core.AGY_QUOTA_SETTING_KEY, account_id))
        if isinstance(snap, dict):
            cards.append((snap, "agy_snapshot"))
    except Exception:
        pass

    # 2) account_failover 积分额度快照（含内存与持久化）
    try:
        snap = af.get_credit_quota_snapshot(db, engine, account_id, now=now)
        if isinstance(snap, dict):
            cards.append((snap, "credit_snapshot"))
        else:
            raw = db.get_setting(af.CREDIT_SNAPSHOT_SETTING_KEY, {})
            if isinstance(raw, dict):
                entry = (raw.get(engine) or {}).get(account_id)
                if isinstance(entry, dict):
                    cards.append((entry, "credit_snapshot_raw"))
    except Exception:
        pass

    # 3) 多账号配额脱敏持久化快照
    try:
        raw_multi = db.get_setting("multi_account_quotas_snapshot", {})
        entries = raw_multi.get("entries") if isinstance(raw_multi, dict) else None
        if isinstance(entries, list):
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                entry_engine = str(entry.get("engine") or "")
                same_engine = entry_engine == engine or (
                    is_workbuddy_engine(engine) and is_workbuddy_engine(entry_engine)
                )
                if not same_engine:
                    continue
                entry_active = str(entry.get("active") or "")
                for card in entry.get("cards") or []:
                    if not isinstance(card, dict):
                        continue
                    card_account = str(card.get("account_id") or "")
                    if card_account == account_id or (
                        not card_account and entry_active == account_id
                    ):
                        cards.append((card, "multi_account_snapshot"))
    except Exception:
        pass

    # 4) usage_core SWR 额度快照（主快照与账号隔离域快照）
    try:
        active_id = ea.active(db, engine) if engine in ENGINE_SPECS else ""
    except Exception:
        active_id = ""
    for key in _iter_swr_quota_setting_keys(db):
        try:
            record = db.get_setting(key)
        except Exception:
            continue
        value = record.get("value") if isinstance(record, dict) and "value" in record else record
        if not isinstance(value, list):
            continue
        for card in value:
            if not isinstance(card, dict):
                continue
            card_engine = str(card.get("engine") or "")
            if card_engine and card_engine != engine:
                continue
            card_account = str(card.get("account_id") or "")
            if card_account == account_id or (
                not card_account and active_id and account_id == active_id
            ):
                cards.append((card, "swr_quota_snapshot"))

    # 5) 本地额度采样（quota_forecast_samples_v1）
    try:
        samples = db.get_setting(qf.SAMPLE_SETTING_KEY, {})
        if isinstance(samples, dict):
            from_samples = getattr(af, "_windows_from_samples", None)
            if callable(from_samples):
                windows = from_samples(samples, engine, account_id, now)
                if windows:
                    cards.append(({"windows": windows}, "forecast_samples"))
    except Exception:
        pass

    return cards


def _account_local_quota_state(
    db: Any,
    engine: str,
    account_id: str,
    model: str,
    now: float,
) -> tuple[float | None, str]:
    """汇总账号所有本地快照来源的最大已用比例与来源标识。"""
    best: float | None = None
    source = ""
    for card, card_source in _load_local_quota_cards(db, engine, account_id, now):
        pct = _quota_card_max_used_pct(card, engine, model, now)
        if pct is not None and (best is None or pct > best):
            best = pct
            source = card_source
    return best, source


def _persisted_active_cooldowns(
    db: Any,
    engine: str,
    model: str,
    now: float,
) -> dict[str, dict[str, Any]]:
    """只读快照本地持久化冷却表中当前账号的活跃项，避免后续读取触发自愈清理。"""
    result: dict[str, dict[str, Any]] = {}
    if db is None:
        return result
    try:
        raw = db.get_setting(af.EXHAUSTED_SETTING_KEY, {})
    except Exception:
        return result
    if not isinstance(raw, dict):
        return result
    try:
        bucket = af.model_bucket(engine, model)
        wide = str(
            af.get_engine_cooldown_policy(engine).get("account_wide_bucket") or "all"
        ).replace(":", "_") or "all"
        bucket_names = {bucket, wide}
    except Exception:
        bucket_names = set()
    aliases = ("workbuddy", "workbuddy_intl") if is_workbuddy_engine(engine) else (engine,)
    for key, entry in raw.items():
        if not isinstance(entry, dict):
            continue
        slot_engine = str(entry.get("engine") or "")
        slot_account = str(entry.get("account_id") or "")
        if (not slot_engine or not slot_account) and isinstance(key, str):
            parts = key.split(":", 2)
            if len(parts) == 3:
                slot_engine = slot_engine or parts[0]
                slot_account = slot_account or parts[1]
        if not slot_account or slot_engine not in aliases:
            continue
        until = _safe_num(entry.get("until"))
        if until is None or until <= now:
            continue
        entry_bucket = str(entry.get("bucket") or "")
        if bucket_names and entry_bucket and entry_bucket not in bucket_names:
            continue
        result[slot_account] = dict(entry)
    return result


def _active_account_cooldown(
    db: Any,
    engine: str,
    account_id: str,
    model: str,
    now: float,
    *,
    fallback: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """只读查询账号当前活跃冷却项，异常按无冷却处理。"""
    raw_entry: dict[str, Any] | None = dict(fallback) if isinstance(fallback, dict) else None
    if db is not None and raw_entry is None:
        try:
            raw_entry = _persisted_active_cooldowns(db, engine, model, now).get(str(account_id))
        except Exception:
            raw_entry = None
    try:
        cooldown = af.get_account_cooldown(db, engine, account_id, model, now=now)
    except Exception:
        cooldown = None
    if isinstance(cooldown, dict):
        return cooldown
    return raw_entry


def _dots_guard_candidate_ids(
    db: Any,
    engine: str,
    account_id: str,
    model: str,
    now: float,
    cooldown_snapshot: dict[str, dict[str, Any]] | None = None,
) -> tuple[list[str], str]:
    """确定额度预检候选账号池：锁定/单号/关闭自动切号仅查目标号，否则查同域候选池。"""
    target = str(account_id or "").strip()
    item_ids: list[str] = []
    try:
        group = ea.accounts(db, engine)
        for row in group.get("items") or []:
            if isinstance(row, dict) and row.get("id"):
                item_ids.append(str(row["id"]))
        if not target:
            target = str(group.get("active") or ea.DEFAULT)
    except Exception:
        item_ids = []
    if not target:
        target = ea.DEFAULT
    try:
        locked = str(af.get_locked_account(db, engine) or "").strip()
    except Exception:
        locked = ""
    if locked:
        return [locked], "locked"
    if len(item_ids) <= 1:
        return [target], "single"
    try:
        auto_switch = bool(af.is_auto_switch_enabled(db))
    except Exception:
        auto_switch = True
    if not auto_switch:
        return [target], "no_auto_switch"

    try:
        target_scope = str(af.account_isolation_scope(db, engine, target) or "")
    except Exception:
        target_scope = ""
    domain_ids: list[str] = []
    for aid in item_ids:
        if aid == target:
            domain_ids.append(aid)
            continue
        try:
            cand_scope = str(af.account_isolation_scope(db, engine, aid) or "")
        except Exception:
            cand_scope = ""
        if is_workbuddy_engine(engine):
            if target_scope and cand_scope == target_scope:
                domain_ids.append(aid)
        elif not target_scope or cand_scope in ("", target_scope):
            domain_ids.append(aid)

    eligible_ids: list[str] = []
    try:
        rows = af.list_eligible_accounts(
            db, engine, target, model, include_current=True, now=now,
        )
        for row in rows or []:
            if isinstance(row, dict) and row.get("account_id"):
                eligible_ids.append(str(row["account_id"]))
    except Exception:
        eligible_ids = []

    ordered: list[str] = []

    def _add(aid: str) -> None:
        if aid and aid not in ordered:
            ordered.append(aid)

    _add(target)
    for aid in eligible_ids:
        _add(aid)
    # 同域非目标账号只有在通过 list_eligible_accounts 的就绪态、模型支持与
    # 网关绑定等可用性过滤后才可纳入候选；未就绪账号即使存在本地旧快照也
    # 绝不能作为可用候选触发立即放行。
    eligible_set = set(eligible_ids)
    for aid in domain_ids:
        if aid in ordered or aid not in eligible_set:
            continue
        _add(aid)
    return ordered, "domain"


def check_dots_quota_guard(
    db: Any,
    engine: str,
    account_id: str,
    model: str,
    threshold_pct: Any,
    *,
    now: float | None = None,
) -> tuple[bool, str, dict[str, Any]]:
    """Dots 派发前零网络本地额度预检。

    返回 (是否允许执行, 可读原因, 详情)。仅当同隔离域全部候选账号核心窗口
    已用比例均达到阈值，或全部处于活跃冷却中时返回 False 暂缓执行；无本地
    快照的候选账号按未知保守放行，绝不发起网络探测。
    """
    base = float(now) if now is not None else time.time()
    engine_key = str(engine or "").strip()
    target = str(account_id or "").strip()
    model_name = str(model or "").strip()
    if threshold_pct is None or threshold_pct is False:
        return True, "额度保护已关闭", {
            "engine": engine_key,
            "account_id": target,
            "model": model_name,
            "threshold_pct": None,
            "candidates": [],
            "reason": "额度保护已关闭",
            "checked_at": base,
        }
    threshold = normalize_quota_guard_pct(threshold_pct)
    if threshold is None or float(threshold) <= 0:
        return True, "额度保护已关闭", {
            "engine": engine_key,
            "account_id": target,
            "model": model_name,
            "threshold_pct": None,
            "candidates": [],
            "reason": "额度保护已关闭",
            "checked_at": base,
        }

    cooldown_snapshot = _persisted_active_cooldowns(db, engine_key, model_name, base)
    candidate_ids, mode = _dots_guard_candidate_ids(
        db, engine_key, target, model_name, base, cooldown_snapshot,
    )
    if not candidate_ids:
        candidate_ids = [target or ea.DEFAULT]
    threshold_num = float(threshold)
    pct_text = str(int(threshold_num)) if threshold_num.is_integer() else f"{threshold_num:g}"
    states: list[dict[str, Any]] = []
    for aid in candidate_ids:
        cooldown = _active_account_cooldown(
            db, engine_key, aid, model_name, base,
            fallback=cooldown_snapshot.get(aid),
        )
        if cooldown is not None:
            states.append({
                "account_id": aid,
                "state": "cooling",
                "used_pct": None,
                "source": "cooldown",
                "cooldown": {
                    "bucket": cooldown.get("bucket"),
                    "until": cooldown.get("until"),
                    "reason": cooldown.get("reason"),
                    "kind": cooldown.get("kind"),
                },
            })
            continue
        used_pct, source = _account_local_quota_state(
            db, engine_key, aid, model_name, base,
        )
        if used_pct is not None:
            if used_pct >= threshold_num:
                states.append({
                    "account_id": aid,
                    "state": "near_limit",
                    "used_pct": round(used_pct, 2),
                    "source": source,
                })
            else:
                states.append({
                    "account_id": aid,
                    "state": "available",
                    "used_pct": round(used_pct, 2),
                    "source": source,
                })
            continue
        # 无本地快照时用本地只读评估兜底识别已耗尽账号；未知则保守放行。
        verdict: dict[str, Any] = {}
        try:
            verdict = af.evaluate_account_quota(
                db, engine_key, aid, model_name, now=base,
            ) or {}
        except Exception:
            verdict = {}
        if str(verdict.get("status") or "") == "exhausted":
            states.append({
                "account_id": aid,
                "state": "near_limit",
                "used_pct": None,
                "source": "evaluate_account_quota",
                "detail": str(verdict.get("reason") or ""),
            })
        else:
            states.append({
                "account_id": aid,
                "state": "available",
                "used_pct": None,
                "source": "unknown",
                "unknown": True,
            })

    blocked_states = ("near_limit", "cooling")
    all_blocked = bool(states) and all(item["state"] in blocked_states for item in states)
    all_cooling = bool(states) and all(item["state"] == "cooling" for item in states)
    detail: dict[str, Any] = {
        "engine": engine_key,
        "account_id": target,
        "model": model_name,
        "threshold_pct": threshold,
        "candidate_mode": mode,
        "candidates": states,
        "checked_at": base,
    }
    if all_blocked:
        if all_cooling:
            reason = "候选账号均处于 429 冷却中，已自动暂缓"
        else:
            reason = f"候选账号额度均 ≥{pct_text}%，已自动暂缓"
        detail["reason"] = reason
        return False, reason, detail
    reason = "额度水位正常，允许执行"
    detail["reason"] = reason
    return True, reason, detail


def _parse_cron_field(
    raw_field: str,
    min_val: int,
    max_val: int,
    field_label: str,
    *,
    is_weekday: bool = False,
) -> tuple[set[int], bool]:
    """解析单个 Cron 字段，返回匹配整数集合以及该字段是否为通配符 '*'。"""
    token = raw_field.strip()
    if not token:
        raise ValueError(f"Cron 表达式的「{field_label}」字段不能为空")
    if token == "*":
        if is_weekday:
            return set(range(0, 7)), True
        return set(range(min_val, max_val + 1)), True

    values: set[int] = set()
    for part in token.split(","):
        item = part.strip()
        if not item:
            raise ValueError(f"Cron 表达式的「{field_label}」字段存在空列表项：{raw_field}")

        step = 1
        if "/" in item:
            slash_parts = item.split("/")
            if len(slash_parts) != 2 or not re.fullmatch(r"\d+", slash_parts[1].strip()):
                raise ValueError(f"Cron 表达式的「{field_label}」步长格式无效：{item}")
            step = int(slash_parts[1].strip())
            if step <= 0:
                raise ValueError(f"Cron 表达式的「{field_label}」步长必须为正整数：{item}")
            range_part = slash_parts[0].strip()
        else:
            range_part = item

        if range_part == "*":
            # 星期字段的 */step 在标准 0~6 周期上展开
            upper = 6 if is_weekday else max_val
            for v in range(min_val, upper + 1, step):
                values.add(v % 7 if is_weekday else v)
        elif "-" in range_part:
            bounds = range_part.split("-")
            if len(bounds) != 2 or not (
                re.fullmatch(r"\d+", bounds[0].strip()) and re.fullmatch(r"\d+", bounds[1].strip())
            ):
                raise ValueError(f"Cron 表达式的「{field_label}」范围格式无效：{item}")
            start_v = int(bounds[0].strip())
            end_v = int(bounds[1].strip())
            if start_v < min_val or end_v > max_val or start_v > end_v:
                raise ValueError(
                    f"Cron 表达式的「{field_label}」范围越界或起止倒置（允许 {min_val}~{max_val}）：{item}"
                )
            for v in range(start_v, end_v + 1, step):
                values.add(0 if (is_weekday and v == 7) else v)
        else:
            if "/" in item or not re.fullmatch(r"\d+", range_part):
                raise ValueError(f"Cron 表达式的「{field_label}」取值格式无效：{item}")
            val = int(range_part)
            if val < min_val or val > max_val:
                raise ValueError(
                    f"Cron 表达式的「{field_label}」数值超出范围（允许 {min_val}~{max_val}）：{item}"
                )
            values.add(0 if (is_weekday and val == 7) else val)

    if not values:
        raise ValueError(f"Cron 表达式的「{field_label}」未解析出有效匹配值：{raw_field}")
    return values, False


def validate_and_compute_next_run(
    schedule_kind: str,
    schedule_expr: str,
    base_ts: float | None = None,
) -> float:
    """校验调度配置并基于基准时间计算下一次运行的 Unix 秒级时间戳。"""
    base = float(base_ts) if base_ts is not None else time.time()
    if not math.isfinite(base):
        raise ValueError("基准时间戳无效")

    kind = str(schedule_kind or "").strip().lower()
    expr = str(schedule_expr or "").strip()
    if kind not in VALID_SCHEDULE_KINDS:
        raise ValueError(f"不支持的调度类型：{schedule_kind}（仅支持 interval、daily、cron、once）")
    if not expr:
        raise ValueError("调度表达式不能为空")

    if kind == "interval":
        match = re.fullmatch(r"([+-]?\d+)[mM]?", expr)
        if not match:
            raise ValueError("间隔调度格式无效，请填写 5~10080 的整数分钟（如 60 或 60m）")
        mins = int(match.group(1))
        if not (5 <= mins <= 10080):
            raise ValueError("间隔调度分钟数必须在 5~10080 之间（5 分钟至 7 天）")
        return float(base + mins * 60)

    if kind == "daily":
        match = re.fullmatch(r"(\d{1,2}):(\d{2})", expr)
        if not match:
            raise ValueError("每日定时格式无效，请使用 24 小时制 HH:MM（如 09:00）")
        hour = int(match.group(1))
        minute = int(match.group(2))
        if not (0 <= hour <= 23 and 0 <= minute <= 59):
            raise ValueError("每日定时时间超出范围，小时须为 00~23，分钟须为 00~59")
        base_dt = datetime.datetime.fromtimestamp(base)
        target_time = datetime.time(hour=hour, minute=minute, second=0)
        candidate_dt = datetime.datetime.combine(base_dt.date(), target_time)
        candidate_ts = candidate_dt.timestamp()
        if candidate_ts <= base:
            tomorrow_date = base_dt.date() + datetime.timedelta(days=1)
            candidate_ts = datetime.datetime.combine(tomorrow_date, target_time).timestamp()
        return float(candidate_ts)

    if kind == "cron":
        parts = expr.split()
        if len(parts) != 5:
            raise ValueError("Cron 表达式必须为标准 5 段格式：分 时 日 月 周")
        min_set, _ = _parse_cron_field(parts[0], 0, 59, "分钟")
        hour_set, _ = _parse_cron_field(parts[1], 0, 23, "小时")
        dom_set, dom_is_star = _parse_cron_field(parts[2], 1, 31, "日期")
        month_set, _ = _parse_cron_field(parts[3], 1, 12, "月份")
        dow_set, dow_is_star = _parse_cron_field(parts[4], 0, 7, "星期", is_weekday=True)
        both_restricted = (not dom_is_star) and (not dow_is_star)

        # 从 base_ts 的下一整分钟开始向前扫描，最多扫描 366 天（527040 分钟）
        start_ts = (math.floor(base / 60.0) + 1) * 60
        max_ts = start_ts + (CRON_MAX_SCAN_MINUTES - 1) * 60
        cur_ts = int(start_ts)

        while cur_ts <= max_ts:
            dt = datetime.datetime.fromtimestamp(cur_ts)

            if dt.month not in month_set:
                # 跳至下个月 1 日 00:00（并保证时间戳严格递增）
                if dt.month == 12:
                    next_month_dt = datetime.datetime(dt.year + 1, 1, 1, 0, 0, 0)
                else:
                    next_month_dt = datetime.datetime(dt.year, dt.month + 1, 1, 0, 0, 0)
                next_ts = int(math.floor(next_month_dt.timestamp() / 60.0)) * 60
                cur_ts = max(cur_ts + 60, next_ts)
                continue

            # Python weekday() 周一为 0、周日为 6，换算为标准 Cron 周日为 0、周一至周六为 1~6
            cron_dow = (dt.weekday() + 1) % 7
            if both_restricted:
                day_matched = (dt.day in dom_set) or (cron_dow in dow_set)
            else:
                day_matched = (dt.day in dom_set) and (cron_dow in dow_set)

            if not day_matched:
                # 跳至次日 00:00
                next_day_dt = datetime.datetime.combine(
                    dt.date() + datetime.timedelta(days=1),
                    datetime.time(0, 0, 0),
                )
                next_ts = int(math.floor(next_day_dt.timestamp() / 60.0)) * 60
                cur_ts = max(cur_ts + 60, next_ts)
                continue

            if dt.hour not in hour_set:
                # 跳至下一整点
                cur_ts += (60 - dt.minute) * 60
                continue

            if dt.minute not in min_set:
                cur_ts += 60
                continue

            if cur_ts > base:
                return float(cur_ts)
            cur_ts += 60

        raise ValueError("Cron 表达式在未来 366 天内无匹配执行时刻，请检查日期与月份组合是否有效")

    # kind == "once"
    if expr.startswith("+") or expr.lower().endswith("m"):
        rel_match = re.fullmatch(r"\+([+-]?\d+)[mM]", expr)
        if not rel_match:
            raise ValueError("单次相对延迟格式无效，请使用 +Nm（如 +30m，支持 1~10080 分钟）")
        mins = int(rel_match.group(1))
        if not (1 <= mins <= 10080):
            raise ValueError("单次相对延迟分钟数必须在 1~10080 之间")
        return float(base + mins * 60)

    if not re.fullmatch(r"-?\d+(?:\.\d+)?", expr):
        raise ValueError("单次调度格式无效，请填写 +Nm（1~10080 分钟）或未来的 Unix 秒级时间戳")
    target_ts = float(expr)
    if not math.isfinite(target_ts):
        raise ValueError("单次调度时间戳数值无效")
    if target_ts <= base:
        raise ValueError("单次调度的 Unix 时间戳必须大于当前基准时间")
    return float(target_ts)


def _coerce_bool(value: Any, default: bool = True) -> bool:
    """将输入值规范化转换为布尔值。"""
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("1", "true", "yes", "on"):
            return True
        if lowered in ("0", "false", "no", "off", ""):
            return False
    return bool(value)


def _extract_clean_summary(
    content: str,
    *,
    outcome: str,
    error_text: str = "",
    fallback_excerpt: str = "",
) -> str:
    """清洗掉静默巡检前缀并提取不超过 140 字的单行结果摘要。"""
    if outcome == "error":
        err_line = " ".join((error_text or content or "").split()).strip()
        return (err_line or "常驻任务本轮执行异常")[:140]

    cleaned = str(content or "").lstrip()
    if cleaned.startswith(SILENT_OK_PREFIX):
        cleaned = cleaned[len(SILENT_OK_PREFIX) :]
        cleaned = re.sub(r"^[\s:：\-—]+", "", cleaned)

    single_line = " ".join(cleaned.split()).strip()
    if not single_line:
        if outcome == "silent":
            single_line = "静默巡检正常"
        elif outcome == "needs_confirm" and fallback_excerpt:
            single_line = " ".join(fallback_excerpt.split()).strip()
        else:
            single_line = "已完成本轮常驻主动任务"
    return single_line[:140]


def _engine_warm_cache_ttl(engine: str) -> float:
    """查询指定引擎的提示词缓存窗口 TTL（秒），未知引擎回退长窗口默认值。"""
    return float(WARM_CACHE_TTL_BY_ENGINE.get(str(engine or "").strip().lower(), DEFAULT_WARM_CACHE_TTL))


def should_warm_cache_compact(
    task: dict[str, Any],
    thread: dict[str, Any],
    now: float,
    next_run_at: float,
    context_info: dict[str, Any],
) -> tuple[bool, str]:
    """判定任务轮末是否应触发热缓存窗口提前压缩，返回 (是否触发, 原因说明)。

    触发条件（全部满足）：
    1. 非 once 单次任务（任务成功结束的判定由调用方在触发前完成）；
    2. 存在下次运行时间，且剩余间隔超过缓存 TTL 的 85%（下次唤醒时缓存大概率已过期）；
    3. 上下文压力达门槛：最近上下文占用占比 >= 30%，或未压缩轮次 >= 4 轮。
    """
    task = task if isinstance(task, dict) else {}
    thread = thread if isinstance(thread, dict) else {}
    info = context_info if isinstance(context_info, dict) else {}

    # 条件 1：once 单次任务没有下次预热的意义
    if str(task.get("schedule_kind") or "").strip().lower() == "once":
        return False, "once 单次任务无需热缓存提前压缩"

    # 条件 2：下次唤醒间隔需大概率超过引擎缓存 TTL（剩余 <= 85% TTL 时缓存仍热）
    engine = str(
        thread.get("last_engine") or thread.get("preferred_engine") or task.get("engine") or ""
    ).strip().lower()
    cache_ttl = _engine_warm_cache_ttl(engine)
    next_run = float(next_run_at or 0.0)
    now_val = float(now or 0.0)
    if next_run <= 0.0:
        return False, "任务已停用或无下次运行时间，跳过提前压缩"
    remaining = next_run - now_val
    if remaining <= cache_ttl * 0.85:
        return False, (
            f"距下次唤醒 {remaining:.0f}s 未超过 {engine or 'default'} 缓存 TTL 的 85%"
            f"（{cache_ttl * 0.85:.0f}s），缓存大概率仍热"
        )

    # 条件 3：上下文压力门槛，避免空对话或极短会话无谓压缩
    pct = info.get("context_pct")
    rounds = int(info.get("uncompressed_rounds") or 0)
    pct_ok = isinstance(pct, (int, float)) and math.isfinite(float(pct)) and float(pct) >= WARM_COMPACT_MIN_CONTEXT_PCT
    rounds_ok = rounds >= WARM_COMPACT_MIN_UNCOMPRESSED_ROUNDS
    if not (pct_ok or rounds_ok):
        return False, (
            "上下文占用未达 30% 且未压缩轮次不足 4 轮，跳过提前压缩"
        )
    pressure = f"上下文占用 {float(pct):.0%}" if pct_ok else f"未压缩轮次 {rounds} 轮"
    return True, f"{pressure}，距下次唤醒 {remaining:.0f}s 超过 {engine or 'default'} 缓存 TTL 窗口"


class ProactiveDotsManager:
    """常驻主动任务（Proactive Dots）后台调度、执行编排与风险门禁管理器。"""

    def __init__(self, db: HubDatabase, runner: Any) -> None:
        """初始化常驻主动任务管理器。"""
        self.db = db
        self.runner = runner
        # 统一推送底座由 app.py 注入，缺省时保持既有常驻任务行为。
        self.push_hub: Any = None
        self._stopped = False
        self._leases: set[tuple[str, str]] = set()
        self._stop_event: asyncio.Event | None = None
        self._poll_task: asyncio.Task[None] | None = None
        # 热缓存提前压缩：线程级防重入集合与后台任务强引用（防止被 GC 提前回收）
        self._warm_compact_inflight: set[str] = set()
        self._warm_compact_tasks: set[asyncio.Task[None]] = set()

    def start(self) -> None:
        """启动后台每 5 秒一次的常驻任务到期检查协程。"""
        if self._poll_task is not None and not self._poll_task.done():
            return
        self._stopped = False
        self._stop_event = asyncio.Event()
        self._poll_task = asyncio.create_task(self._poll_loop(), name="proactive-dots-loop")

    async def stop(self) -> None:
        """设置停止标志并退出轮询协程，不强制中断已在 runner 中运行的云端会话。"""
        self._stopped = True
        if self._stop_event is not None:
            self._stop_event.set()
        task = self._poll_task
        self._poll_task = None
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)
        # 取消仍在等待的热缓存提前压缩后台任务，避免排空期间悬挂
        for warm_task in tuple(self._warm_compact_tasks):
            warm_task.cancel()

    async def _poll_loop(self) -> None:
        """后台定时轮询循环：每 5 秒调用一次 tick() 检查并触发到期任务。"""
        stop_event = self._stop_event
        while not self._stopped:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:
                logging.exception("常驻主动任务轮询 tick 执行异常")

            if self._stopped:
                break
            try:
                if stop_event is not None:
                    await asyncio.wait_for(stop_event.wait(), timeout=POLL_INTERVAL_SECONDS)
                    break
                await asyncio.sleep(POLL_INTERVAL_SECONDS)
            except asyncio.TimeoutError:
                continue
            except asyncio.CancelledError:
                raise

    def public_summary(self) -> dict[str, Any]:
        """汇总常驻任务整体状态与本地今日零点以来的通知/静默统计。"""
        tasks = self.db.list_dots_tasks()
        today_start_ts = datetime.datetime.combine(
            datetime.date.today(),
            datetime.time.min,
        ).timestamp()
        counts = self.db.count_dots_runs_since(today_start_ts)
        return {
            "total": len(tasks),
            "enabled": sum(1 for t in tasks if t.get("enabled")),
            "running": sum(1 for t in tasks if t.get("last_status") == "running"),
            "needs_confirm": sum(1 for t in tasks if t.get("last_status") == "needs_confirm"),
            "notified_today": int(counts.get("notified", 0)),
            "silent_today": int(counts.get("silent", 0)),
        }

    def list_tasks(self) -> list[dict[str, Any]]:
        """返回全部常驻主动任务列表（含向后兼容的 quota_guard_pct）。"""
        guard_map = _read_dots_quota_guard_map(self.db)
        return [
            _overlay_dots_task_quota_guard(task, guard_map)
            for task in self.db.list_dots_tasks()
        ]

    def get_task(self, task_id: str) -> dict[str, Any] | None:
        """查询指定 ID 的常驻主动任务（含向后兼容的 quota_guard_pct）。"""
        task = self.db.get_dots_task(task_id)
        if not task:
            return None
        return _overlay_dots_task_quota_guard(task, _read_dots_quota_guard_map(self.db))

    def _resolve_task_quota_guard_pct(self, task: dict[str, Any]) -> int | float | None:
        """解析任务生效的 quota_guard_pct；持久化映射优先，旧任务缺省 90。"""
        task_id = str((task or {}).get("id") or "")
        guard_map = _read_dots_quota_guard_map(self.db)
        if task_id and task_id in guard_map:
            raw = guard_map[task_id]
        elif isinstance(task, dict) and "quota_guard_pct" in task:
            raw = task.get("quota_guard_pct")
        else:
            raw = DEFAULT_QUOTA_GUARD_PCT
        try:
            return normalize_quota_guard_pct(raw)
        except ValueError:
            return DEFAULT_QUOTA_GUARD_PCT

    def _validate_engine_account(self, engine: str, raw_account: Any) -> str:
        if engine.startswith("custom_"):
            raise ValueError("常驻任务须使用原生 CLI 引擎。请先在「设置 → 模型与账号」中将该渠道挂载到具体 CLI，再选择该 CLI 和对应账号。")
        if engine not in ENGINE_SPECS:
            raise ValueError(f"无效或不存在的引擎：{engine}")
        group = ea.accounts(self.db, engine)
        requested = str(raw_account or "").strip() or group.get("active") or ea.DEFAULT
        return ea.choose(self.db, engine, requested, allow_initial_default=True)

    def _validate_common_fields(self, merged: dict[str, Any]) -> dict[str, Any]:
        """统一校验常驻任务的核心业务字段并返回规范化字典。"""
        title = str(merged.get("title") or "").strip()
        if not (1 <= len(title) <= 80):
            raise ValueError("任务标题不能为空，且长度须在 1~80 字之间")

        goal_prompt = str(merged.get("goal_prompt") or "").strip()
        if not goal_prompt:
            raise ValueError("任务目标指令（goal_prompt）不能为空")

        raw_ws = merged.get("workspace_dir")
        workspace_dir = str(raw_ws if raw_ws is not None else DEFAULT_WORKSPACES[0]["path"]).strip()
        if not workspace_dir:
            workspace_dir = str(DEFAULT_WORKSPACES[0]["path"]).strip()
        ws_path = Path(workspace_dir)
        if ws_path.exists() and not ws_path.is_dir():
            raise ValueError(f"工作区路径不是有效目录：{workspace_dir}")
        try:
            cli_runners.ensure_workspace(ws_path)
        except OSError as exc:
            raise ValueError(f"工作区目录不可用：{exc}") from exc

        engine = str(merged.get("engine") or "agy").strip()
        account_id = self._validate_engine_account(engine, merged.get("account_id"))

        permission_mode = str(merged.get("permission_mode") or "delegate").strip()
        if permission_mode not in VALID_PERMISSION_MODES:
            raise ValueError("权限模式无效，仅支持 delegate、plan 或 auto")

        notify_policy = str(merged.get("notify_policy") or "important").strip()
        if notify_policy not in VALID_NOTIFY_POLICIES:
            raise ValueError("通知策略无效，仅支持 important 或 always")

        thread_mode = str(merged.get("thread_mode") or "reuse").strip()
        if thread_mode not in VALID_THREAD_MODES:
            raise ValueError("会话复用模式无效，仅支持 reuse 或 new_each")

        schedule_kind = str(merged.get("schedule_kind") or "interval").strip().lower()
        schedule_expr = str(merged.get("schedule_expr") or "").strip()

        if "quota_guard_pct" in merged:
            quota_guard_pct = normalize_quota_guard_pct(merged.get("quota_guard_pct"))
        else:
            quota_guard_pct = DEFAULT_QUOTA_GUARD_PCT

        return {
            "title": title,
            "goal_prompt": goal_prompt,
            "workspace_dir": workspace_dir,
            "schedule_kind": schedule_kind,
            "schedule_expr": schedule_expr,
            "engine": engine,
            "account_id": account_id,
            "model": str(merged.get("model") or "").strip(),
            "effort": str(merged.get("effort") or "").strip(),
            "exit_id": str(merged.get("exit_id") or "auto").strip() or "auto",
            "permission_mode": permission_mode,
            "default_subagent": str(merged.get("default_subagent") or "").strip(),
            "thread_mode": thread_mode,
            "bound_thread_id": str(merged.get("bound_thread_id") or "").strip(),
            "notify_policy": notify_policy,
            "quota_guard_pct": quota_guard_pct,
        }

    def create_task(self, payload: dict[str, Any]) -> dict[str, Any]:
        """校验参数并新建一条常驻主动任务。"""
        if not isinstance(payload, dict):
            raise ValueError("常驻任务参数必须为字典对象")

        normalized = self._validate_common_fields(payload)
        enabled = _coerce_bool(payload.get("enabled"), default=True)
        computed_next = validate_and_compute_next_run(
            normalized["schedule_kind"],
            normalized["schedule_expr"],
        )
        next_run_at = computed_next if enabled else 0.0

        create_fields: dict[str, Any] = {
            **normalized,
            "enabled": enabled,
            "next_run_at": next_run_at,
        }
        if payload.get("id"):
            create_fields["id"] = str(payload["id"]).strip()
        task = self.db.create_dots_task(**create_fields)
        _store_dots_quota_guard_pct(self.db, str(task.get("id") or ""), normalized["quota_guard_pct"])
        return _overlay_dots_task_quota_guard(task, _read_dots_quota_guard_map(self.db))

    def update_task(self, task_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        """合并更新指定常驻主动任务配置并按需重算下次触发时间。"""
        if not isinstance(payload, dict):
            raise ValueError("常驻任务更新参数必须为字典对象")

        existing = self.db.get_dots_task(task_id)
        if not existing:
            raise KeyError("常驻任务不存在")

        merged: dict[str, Any] = dict(existing)
        # 未显式传入 quota_guard_pct 时必须沿用已落盘配置（含 None/自定义阈值），
        # 避免局部更新把既有值静默重置为默认 90。
        merged["quota_guard_pct"] = self._resolve_task_quota_guard_pct(existing)
        editable_keys = (
            "title",
            "goal_prompt",
            "workspace_dir",
            "schedule_kind",
            "schedule_expr",
            "engine",
            "account_id",
            "model",
            "effort",
            "exit_id",
            "permission_mode",
            "default_subagent",
            "thread_mode",
            "bound_thread_id",
            "notify_policy",
        )
        for key in editable_keys:
            if key in payload and payload[key] is not None:
                merged[key] = payload[key]
        # quota_guard_pct 显式传 null/0/'' 表示关闭保护，必须允许 None 覆盖旧值
        if "quota_guard_pct" in payload:
            merged["quota_guard_pct"] = payload.get("quota_guard_pct")

        # 若切换了引擎且调用方未显式指定 account_id，回退为 default 避免旧引擎专属账号越界
        if (
            "engine" in payload
            and payload.get("engine") is not None
            and str(payload["engine"]).strip() != existing.get("engine")
            and "account_id" not in payload
        ):
            merged["account_id"] = "default"

        normalized = self._validate_common_fields(merged)
        old_enabled = bool(existing.get("enabled"))
        enabled = _coerce_bool(payload.get("enabled"), default=old_enabled)

        schedule_changed = (
            normalized["schedule_kind"] != str(existing.get("schedule_kind") or "").strip().lower()
            or normalized["schedule_expr"] != str(existing.get("schedule_expr") or "").strip()
        )
        reenabled = (not old_enabled) and enabled

        if enabled:
            old_next = float(existing.get("next_run_at") or 0.0)
            if schedule_changed or reenabled or old_next <= 0.0:
                next_run_at = validate_and_compute_next_run(
                    normalized["schedule_kind"],
                    normalized["schedule_expr"],
                )
            else:
                next_run_at = old_next
        else:
            if schedule_changed:
                validate_and_compute_next_run(
                    normalized["schedule_kind"],
                    normalized["schedule_expr"],
                )
            next_run_at = 0.0

        updated = self.db.update_dots_task(
            task_id,
            **normalized,
            enabled=enabled,
            next_run_at=next_run_at,
        )
        if not updated:
            raise KeyError("常驻任务不存在")
        _store_dots_quota_guard_pct(self.db, task_id, normalized["quota_guard_pct"])
        return _overlay_dots_task_quota_guard(updated, _read_dots_quota_guard_map(self.db))

    def delete_task(self, task_id: str) -> bool:
        """删除指定常驻主动任务及其历史运行记录。"""
        return self.db.delete_dots_task(task_id)

    def list_runs(self, task_id: str, limit: int = 20) -> list[dict[str, Any]]:
        """查询指定常驻任务最近的历史运行记录。"""
        return self.db.list_dots_runs(task_id, limit=limit)

    @staticmethod
    def _next_schedule_for_claim(task: dict[str, Any], now_ts: float) -> tuple[float, int]:
        """在原子抢占到期任务时计算下一轮触发时间戳与启用状态。"""
        kind = str(task.get("schedule_kind") or "").strip().lower()
        if kind == "once":
            return 0.0, 0
        try:
            next_ts = validate_and_compute_next_run(
                kind,
                str(task.get("schedule_expr") or ""),
                base_ts=now_ts,
            )
            return float(next_ts), 1
        except ValueError:
            logging.exception("常驻任务下次运行时间计算失败，已自动停用 (task_id=%s)", task.get("id"))
            return 0.0, 0

    @staticmethod
    def _build_dots_prompt(task: dict[str, Any], trigger_kind: str) -> str:
        """构造附带权限模式引导、高风险操作门禁与静默汇报协议的常驻任务提示词。"""
        title = str(task.get("title") or "").strip()
        goal = str(task.get("goal_prompt") or "").strip()
        perm = str(task.get("permission_mode") or "delegate").strip()
        notify_policy = str(task.get("notify_policy") or "important").strip()
        trigger_label = "手动立即触发" if trigger_kind == "manual" else "后台定时调度"

        lines = [
            f"【CrewDeck 常驻主动任务（类 OpenAI Dots / Meta Muse 后台调度模式）· {trigger_label}】",
            f"任务标题：{title}",
            f"当前权限模式：{perm}（请严格按照 {perm} 模式进行巡检、规划或转发委派给合适的子代理执行）。",
            "",
            "【任务目标指令】",
            goal,
            "",
            "【高风险门禁硬性约束】",
            "严禁自动执行改数据库表结构、改防火墙/路由/Caddy、停启线上服务、删除数据或对外发信等高风险操作！",
            "若巡检或分析发现需要执行高风险动作，或存在需要人工拍板决策的事项，请停止自动变更，并必须在回复末尾以明确的确认问句（如 `请确认是否执行……？`）收尾，以便系统自动归入全局「待办（待确认）」等待人工确认。",
        ]
        if notify_policy == "important":
            lines.extend(
                [
                    "",
                    "【零打扰通知约定（important 模式）】",
                    f"若本次巡检一切正常、无异常风险且无需打扰用户，你的回复正文第一行必须严格以 `{SILENT_OK_PREFIX}` 开头，并仅附 1~2 句简短摘要；若存在异常、重要发现或需人工确认，请勿携带该前缀。",
                ]
            )
        else:
            lines.extend(
                [
                    "",
                    "【每次通知约定（always 模式）】",
                    "请在完成后清晰简明地汇报本次检查或执行的重点结论摘要。",
                ]
            )
            return "\n".join(lines)

    def _read_thread_context_info(self, thread_id: str) -> dict[str, Any]:
        """读取线程最近一轮上下文占用占比与压缩检查点之后的未压缩轮次估算。

        上下文占用占比 = (input_tokens + cached_tokens) / context_window，
        取最近一条带 context_window 的助手消息；无法读取时占比为 None。
        未压缩轮次 = 压缩检查点 cutoff 之后的助手消息条数。
        """
        info: dict[str, Any] = {"context_pct": None, "uncompressed_rounds": 0}
        try:
            messages = self.db.list_messages(thread_id, slim=True)
        except Exception:
            messages = []
        assistant_rows = [m for m in messages if isinstance(m, dict) and m.get("role") == "assistant"]
        for row in reversed(assistant_rows):
            window = float(row.get("context_window") or 0)
            if window > 0:
                used = float(row.get("input_tokens") or 0) + float(row.get("cached_tokens") or 0)
                info["context_pct"] = max(0.0, min(1.0, used / window))
                break
        try:
            cutoff = int((self.db.compact_checkpoint(thread_id) or {}).get("cutoff") or 0)
        except Exception:
            cutoff = 0
        info["uncompressed_rounds"] = sum(
            1 for row in assistant_rows if int(row.get("id") or 0) > cutoff
        )
        return info

    def _schedule_warm_cache_compact(
        self,
        task: dict[str, Any],
        thread_id: str,
        outcome: str,
        now: float,
    ) -> None:
        """以独立后台任务调度热缓存提前压缩；当前线程无运行中事件循环时静默跳过。"""
        next_run_at = float(task.get("next_run_at") or 0.0)
        try:
            warm_task = asyncio.create_task(
                self._maybe_warm_cache_compact(task, thread_id, outcome, next_run_at, now)
            )
        except RuntimeError:
            # 回调可能来自没有运行中事件循环的线程，安全跳过即可
            return
        self._warm_compact_tasks.add(warm_task)
        warm_task.add_done_callback(self._warm_compact_tasks.discard)

    async def _maybe_warm_cache_compact(
        self,
        task: dict[str, Any],
        thread_id: str,
        outcome: str,
        next_run_at: float,
        now: float | None = None,
    ) -> None:
        """热缓存窗口提前压缩执行器：全部条件满足时调用 compact，任何异常仅记日志。

        绝不阻塞主流程，也绝不改变原有任务结果与通知链路。
        """
        try:
            # settings 开关：默认开启，可通过 'dots_warm_compact_enabled' 一键关闭
            enabled = self.db.get_setting(WARM_COMPACT_ENABLED_SETTING, True)
            if not _coerce_bool(enabled, default=True):
                return
            # 仅任务成功结束（非 error / 非 aborted）时触发
            if str(outcome or "").strip().lower() in ("error", "aborted"):
                return
            thread = self.db.get_thread(thread_id)
            if thread is None:
                return
            # 线程必须已空闲且未在压缩中，且同线程无进行中的提前压缩
            is_busy = (
                bool(self.runner.is_running(thread_id))
                if hasattr(self.runner, "is_running")
                else False
            )
            if (
                is_busy
                or thread_id in getattr(self.runner, "_compacting", set())
                or thread_id in self._warm_compact_inflight
            ):
                return
            now_val = float(now) if now is not None else time.time()
            context_info = self._read_thread_context_info(thread_id)
            should, reason = should_warm_cache_compact(task, thread, now_val, next_run_at, context_info)
            if not should:
                logging.info("常驻任务跳过热缓存提前压缩 (thread_id=%s)：%s", thread_id, reason)
                return
            self._warm_compact_inflight.add(thread_id)
            try:
                # 局部导入避免模块加载期循环依赖
                from . import slash_commands

                result = await slash_commands.compact(
                    self.db, self.runner, thread_id, {"reason": "warm_cache_precompact"}
                )
                logging.info(
                    "常驻任务热缓存提前压缩完成 (thread_id=%s, task_id=%s, result=%s)",
                    thread_id, task.get("id"), result,
                )
                # 广播留痕，便于前端与排障追踪
                if hasattr(self.runner, "broadcast_global"):
                    self.runner.broadcast_global({
                        "type": "dots_warm_compact",
                        "thread_id": thread_id,
                        "task_id": str(task.get("id") or ""),
                        "reason": "warm_cache_precompact",
                        "result": result if isinstance(result, dict) else {},
                    })
            except Exception:
                logging.exception(
                    "常驻任务热缓存提前压缩失败（不影响任务主流程）(thread_id=%s)", thread_id
                )
            finally:
                self._warm_compact_inflight.discard(thread_id)
        except Exception:
            logging.exception("常驻任务热缓存提前压缩调度异常 (thread_id=%s)", thread_id)

    def can_claim(self) -> bool:
        if self._stopped:
            return False
        if HUB_SLOT == "single":
            return True
        path = Path(os.environ.get("HUB_ROUTER_STATE_PATH", HUB_RUNTIME_DIR / "router_state.json"))
        try:
            state = json.loads(path.read_text())
            return HUB_SLOT in ("blue", "green") and state["active_slot"] == HUB_SLOT
        except (OSError, ValueError, KeyError, TypeError):
            return False

    def renew_leases(self):
        # 心跳独立于领取循环：旧槽排空期间也要保护仍在执行的轮次。
        self.db.renew_dots_leases(self._leases, time.time() + DEFAULT_LEASE_SECONDS)

    async def tick(self, now_ts: float | None = None) -> int:
        """逐个领取，避免切流后旧槽还持有整批未启动的任务。"""
        now = float(now_ts) if now_ts is not None else time.time()
        launched_count = 0
        while self.can_claim():
            claimed = self.db.claim_due_dots_tasks(
                now, HUB_INSTANCE_ID, self._next_schedule_for_claim,
                lease_sec=DEFAULT_LEASE_SECONDS, limit=1,
            )
            if not claimed:
                break
            task = claimed[0]
            try:
                res = await self._launch_claimed_task(task, trigger_kind="schedule", manual=False)
                if res is not None:
                    launched_count += 1
            except Exception:
                logging.exception("启动到期常驻任务失败 (task_id=%s)", task.get("id"))
            await asyncio.sleep(0)
        return launched_count

    async def trigger_task_now(self, task_id: str, trigger_kind: str = "manual") -> dict[str, Any]:
        """立即触发指定常驻任务执行一轮并返回运行与关联会话信息。"""
        task = self.get_task(task_id)
        if not task:
            raise KeyError("常驻任务不存在")
        if not self.can_claim():
            raise RuntimeError("当前实例不是主槽或正在排空，请稍后再试")
        task = self.db.claim_manual_dots_task(task_id, HUB_INSTANCE_ID, time.time(), DEFAULT_LEASE_SECONDS)
        if not task:
            raise RuntimeError("常驻任务已在运行中，请稍后再试")
        launched = await self._launch_claimed_task(task, trigger_kind=trigger_kind, manual=True)
        assert launched is not None
        run_id, thread_id = launched
        return {
            "ok": True,
            "task": self.get_task(task_id),
            "run_id": run_id,
            "thread_id": thread_id,
        }

    async def _launch_claimed_task(
        self,
        task: dict[str, Any],
        trigger_kind: str = "schedule",
        manual: bool = False,
    ) -> tuple[int, str] | None:
        """为已抢占或手动触发的常驻任务准备会话、写入运行记录并发起模型轮次。"""
        task_id = str(task["id"])
        key = (task_id, task["lease_instance_id"])
        self._leases.add(key)
        try:
            result = await self._start_owned_turn(task, trigger_kind, manual)
        except BaseException:
            self._leases.discard(key)
            self.db.release_dots_claim(*key, "error")
            raise
        if result is None:
            self._leases.discard(key)
            self.db.release_dots_claim(*key, "idle")
        return result

    def _record_quota_guard_skip(
        self,
        task: dict[str, Any],
        trigger_kind: str,
        token: str,
        reason: str,
    ) -> tuple[int, str]:
        """写入 skipped_near_limit 运行记录并释放租约，不触发错误/重试/告警。"""
        task_id = str(task["id"])
        thread_id = ""
        if str(task.get("thread_mode") or "reuse").strip() == "reuse":
            thread_id = str(task.get("bound_thread_id") or "").strip()
        run_id = self.db.create_dots_run(
            task_id,
            thread_id,
            trigger_kind=trigger_kind,
            token=token,
        )
        self.db.finish_dots_run(
            run_id,
            task_id,
            token=token,
            status=SKIPPED_NEAR_LIMIT_STATUS,
            outcome=SKIPPED_NEAR_LIMIT_STATUS,
            summary=str(reason or "额度接近上限，已自动暂缓"),
            thread_id=thread_id,
        )
        logging.info(
            "常驻任务命中额度保护已暂缓 (task_id=%s, trigger=%s)：%s",
            task_id, trigger_kind, reason,
        )
        self._leases.discard((task_id, token))
        return run_id, thread_id

    async def _start_owned_turn(self, task, trigger_kind, manual):
        task_id = task["id"]
        token = task["lease_instance_id"]
        engine = str(task.get("engine") or "agy")
        account = self._validate_engine_account(engine, task.get("account_id"))

        # 实际派发前的零网络本地额度预检：命中熔断直接记录跳过并保持正常调度节奏。
        guard_pct = self._resolve_task_quota_guard_pct(task)
        allowed, guard_reason, guard_detail = check_dots_quota_guard(
            self.db,
            engine,
            account,
            str(task.get("model") or ""),
            guard_pct,
            now=time.time(),
        )
        if not allowed:
            logging.info(
                "常驻任务额度预检暂缓 (task_id=%s, detail=%s)",
                task_id, guard_detail,
            )
            return self._record_quota_guard_skip(task, trigger_kind, token, guard_reason)

        thread_mode = str(task.get("thread_mode") or "reuse").strip()
        bound_tid = str(task.get("bound_thread_id") or "").strip()

        existing_thread = (
            self.db.get_thread(bound_tid)
            if (thread_mode == "reuse" and bound_tid)
            else None
        )
        if existing_thread is not None:
            is_busy = (
                bool(self.runner.is_running(bound_tid))
                if hasattr(self.runner, "is_running")
                else False
            )
            if is_busy:
                if manual:
                    raise RuntimeError("关联常驻会话正在运行中，请稍后再试")
                # 定时触发遇到上一轮仍在运行时归还租约并静默跳过
                return None
            thread_id = bound_tid
        else:
            cli_runners.ensure_workspace(Path(str(task["workspace_dir"])))
            created_thread = self.db.create_thread(
                title=f"[常驻] {task['title']}"[:80],
                workspace_dir=str(task["workspace_dir"]),
                preferred_engine=engine,
                preferred_model=str(task.get("model") or ""),
                preferred_effort=str(task.get("effort") or ""),
                preferred_exit=str(task.get("exit_id") or "auto"),
                permission_mode=str(task.get("permission_mode") or "delegate"),
            )
            thread_id = str(created_thread["id"])

        run_id = self.db.create_dots_run(task_id, thread_id, trigger_kind=trigger_kind, token=token)
        prompt = self._build_dots_prompt(task, trigger_kind)

        def _on_done(result: dict[str, Any]) -> None:
            """模型轮次完成后的结果归类、静默消红点、记录落库与全局广播回调。"""
            self._leases.discard((task_id, token))
            res_dict = result or {}
            latest_task = self.get_task(task_id) or task
            notify_policy = str(latest_task.get("notify_policy") or "important").strip()

            thread_row = self.db.get_thread(thread_id) or {
                "id": thread_id,
                "title": f"[常驻] {latest_task.get('title', '')}"[:80],
                "workspace_dir": str(latest_task.get("workspace_dir") or ""),
                "updated_at": time.time(),
                "unread_done": 1 if res_dict.get("status") == "done" else 2,
            }
            # 回调触发时本轮已结束，确保运行态标记为 False 以供收件箱分类器判定
            thread_row = dict(thread_row, running=False)

            last_msg = self.db.list_threads_last_messages([thread_id]).get(thread_id)
            raw_content = res_dict.get("content")
            if raw_content is None:
                msgs = self.db.list_messages(thread_id)
                raw_content = str(msgs[-1].get("content") or "") if msgs else ""
            content = str(raw_content or "")
            error_text = str(
                res_dict.get("error_text")
                or (last_msg.get("error_text") if last_msg else "")
                or ""
            ).strip()
            res_status = str(
                res_dict.get("status")
                or (last_msg.get("status") if last_msg else "")
                or ""
            ).strip()
            msg_id = int(
                res_dict.get("message_id")
                or (last_msg.get("id") if last_msg and int(last_msg.get("id") or 0) > 0 else 0)
                or 0
            )

            # 兼容未向 messages 表写入本轮助手消息的轻量测试桩，确保收件箱分类器拿到本轮最新回复
            if (content or error_text or msg_id) and (
                not last_msg
                or last_msg.get("role") != "assistant"
                or (
                    res_dict.get("message_id")
                    and int(last_msg.get("id") or 0) != int(res_dict["message_id"])
                )
            ):
                last_msg = {
                    "id": msg_id or -1,
                    "thread_id": thread_id,
                    "role": "assistant",
                    "status": res_status or "done",
                    "error_text": error_text,
                    "content_head": content[:200],
                    "content_tail": content[-500:],
                }

            inbox_item = inbox_core.classify_inbox_item(
                thread_row,
                last_msg,
                inbox_core.read_acks(self.db),
            )

            if res_status != "done" or bool(error_text):
                outcome = "error"
                task_status = "error"
            elif inbox_item and inbox_item.get("kind") == "needs_confirm":
                outcome = "needs_confirm"
                task_status = "needs_confirm"
            elif notify_policy == "important" and content.lstrip().startswith(SILENT_OK_PREFIX):
                outcome = "silent"
                task_status = "ok_silent"
            else:
                outcome = "notified"
                task_status = "notified"

            summary = _extract_clean_summary(
                content,
                outcome=outcome,
                error_text=error_text,
                fallback_excerpt=str((inbox_item or {}).get("excerpt") or ""),
            )
            owned = self.db.finish_dots_run(
                run_id,
                task_id, token=token,
                status=task_status,
                outcome=outcome,
                summary=summary,
                message_id=msg_id,
                thread_id=thread_id,
            )
            if not owned:
                return
            if outcome == "silent":
                read_thread = self.db.mark_thread_read(thread_id)
                if hasattr(self.runner, "broadcast_global"):
                    self.runner.broadcast_global({"type": "thread_read", "thread_id": thread_id})
                    if read_thread:
                        if hasattr(self.runner, "enrich_thread_state"):
                            self.runner.enrich_thread_state(read_thread)
                        inbox_core.decorate(self.db, [read_thread])
                        self.runner.broadcast_global({"type": "thread_state", "thread": read_thread})
            if owned and outcome != "silent" and self.push_hub is not None:
                try:
                    event_type = (
                        "error" if outcome == "error"
                        else "needs_confirm" if outcome == "needs_confirm"
                        else "dots"
                    )
                    self.push_hub.notify_task_event(
                        event_type=event_type,
                        scope="cloud",
                        target_id=thread_id,
                        title=f"[常驻] {latest_task.get('title', '')}"[:80],
                        body=summary[:160],
                        status=task_status,
                        dedup_token=f"dots:{run_id}:{outcome}",
                    )
                except Exception:
                    # 推送失败只记录日志，不得影响常驻任务归属收尾与后续调度。
                    logging.exception("常驻任务推送异常 (run_id=%s, thread_id=%s)", run_id, thread_id)
            if hasattr(self.runner, "broadcast_global"):
                self.runner.broadcast_global(
                    {
                        "type": "dots_updated",
                        "summary": self.public_summary(),
                        "task_id": task_id,
                        "outcome": outcome,
                        "thread_id": thread_id,
                    }
                )

            # ---- 轮末热缓存窗口提前压缩：仅成功收尾（非 error / 非 aborted）后异步触发 ----
            # 内部自带开关、空闲检查、防重入与全量异常兜底，绝不影响本轮任务结果与通知链路。
            if outcome not in ("error", "aborted"):
                self._schedule_warm_cache_compact(latest_task, thread_id, outcome, time.time())

        full_kwargs: dict[str, Any] = {
            "thread_id": thread_id,
            "user_text": prompt,
            "engine": engine,
            "model": str(task.get("model") or ""),
            "effort": str(task.get("effort") or ""),
            "exit_choice": str(task.get("exit_id") or "auto"),
            "permission_mode": str(task.get("permission_mode") or "delegate"),
            "workspace_dir": str(task.get("workspace_dir") or ""),
            "account": account,
            "default_subagent": str(task.get("default_subagent") or ""),
            "on_turn_finished": _on_done,
        }

        sig_params = inspect.signature(self.runner.start_turn).parameters
        accepts_var_kw = any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig_params.values()
        )
        call_kwargs = (
            full_kwargs
            if accepts_var_kw
            else {k: v for k, v in full_kwargs.items() if k in sig_params}
        )

        if accepts_var_kw or "suppress_push" in sig_params:
            # 常驻轮次由 Dots 回调统一推送，避免普通会话收尾重复误推。
            call_kwargs["suppress_push"] = True

        try:
            turn_call = self.runner.start_turn(**call_kwargs)
            if inspect.isawaitable(turn_call):
                await turn_call
        except Exception as exc:
            err_summary = _extract_clean_summary("", outcome="error", error_text=str(exc))
            self.db.finish_dots_run(
                run_id,
                task_id, token=token,
                status="error",
                outcome="error",
                summary=err_summary,
                thread_id=thread_id,
            )
            raise

        return run_id, thread_id
