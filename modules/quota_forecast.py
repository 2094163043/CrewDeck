"""5h、周与月限额容量预测：结合本机 Token/费用消耗与官方配额百分比推算 100% 上限。"""
from __future__ import annotations

import datetime
import hashlib
import json
import math
import re
import threading
import time
from typing import Any

from . import engine_accounts as ea
from .agy_quota_probe import classify_agy_account_tier

SAMPLE_SETTING_KEY = "quota_forecast_samples_v1"
# v2 样本只包含非失败状态记录。首次升级时丢弃旧版无版本样本，避免历史
# error/failed Token/费用污染预测；迁移标记保证该丢弃只发生一次。
SAMPLE_SCHEMA_VERSION = 2
SAMPLE_SCHEMA_SETTING_KEY = "quota_forecast_samples_schema_v2"
WINDOW_DURATIONS = {
    "5h": 5 * 3600,
    "weekly": 7 * 86400,
    "monthly": 30 * 86400,
}
WINDOW_ORDER = {"5h": 0, "weekly": 1, "monthly": 2, "teams_quota": 3, "ai_credits": 4}
FIVE_HOUR_RE = re.compile(r"(?:^|\b)5\s*(?:h|hr|hrs|hour|hours|小时)\b|5\s*小时|five_hour", re.I)
WEEKLY_RE = re.compile(r"\b(?:weekly|week|7\s*d)\b|7\s*天|周限额|周额度|周", re.I)
MONTHLY_RE = re.compile(r"月度|月配额|月额度|monthly|month", re.I)
WORKSPACE_TEAMS_RE = re.compile(r"teams?\s*quota|workspace\s*pool|workspace\s*quota|团队配额", re.I)
WORKSPACE_AI_CREDITS_RE = re.compile(
    r"(?:workspace\s+)?ai\s*credits?|workspace\s*credits?", re.I
)
WORKSPACE_KINDS = ("teams_quota", "workspace_pool", "ai_credits")
MIN_DELTA_PCT = 0.5
# 样本覆盖度门槛：本机记录跨度占窗口时长低于该比例时，外推上限不可信，不给出估算。
MIN_SAMPLE_COVERAGE = 0.25
RESET_BUCKET_SEC = 600.0
MAX_POINTS_PER_KEY = 24
MAX_SAMPLE_KEYS = 64

# 单卡预测缓存：键 -> (写入时刻 monotonic, 该卡片的预测条目列表)
_FORECAST_CACHE: dict[Any, tuple[float, list[dict[str, Any]]]] = {}
# 保护缓存的互斥锁，保证多线程读写时字典结构不被破坏
_FORECAST_CACHE_LOCK = threading.Lock()
# 缓存条目上限，超出后按插入顺序淘汰最早键
_FORECAST_CACHE_MAX = 512
# 缓存存活秒数，用 monotonic 计时避免系统时钟回拨导致误判
_FORECAST_CACHE_TTL = 20.0
# now_ts 未显式传入时，时间键按该秒数取整，避免每毫秒都生成新键
_CACHE_TIME_BUCKET_SEC = 15


def clear_forecast_cache() -> None:
    """清空进程内预测缓存，供测试或配置变更后主动失效。"""
    with _FORECAST_CACHE_LOCK:
        _FORECAST_CACHE.clear()


def _safe_float(val: Any) -> float | None:
    if val is None or val == "":
        return None
    try:
        num = float(val)
        return num if math.isfinite(num) else None
    except (TypeError, ValueError):
        return None


def _parse_reset_ts(win: dict[str, Any]) -> float | None:
    for key in ("reset_at", "reset_at_iso"):
        raw = win.get(key)
        if raw is None or raw == "":
            continue
        if isinstance(raw, (int, float)) and math.isfinite(raw):
            val = float(raw)
            if val > 1e11:
                return val / 1000.0
            if val > 1e9:
                return val
            continue
        text = str(raw).strip()
        if not text:
            continue
        if text.isdigit():
            val = float(text)
            if val > 1e11:
                return val / 1000.0
            if val > 1e9:
                return val
            continue
        try:
            iso = text[:-1] + "+00:00" if text.endswith("Z") else text
            dt = datetime.datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.timezone.utc)
            return dt.timestamp()
        except ValueError:
            continue
    return None


def classify_window(win: dict[str, Any]) -> str:
    """识别配额窗口类型，支持 5h、weekly、monthly 与 AGY Workspace 配额窗口。"""
    if not isinstance(win, dict):
        return ""
    explicit = str(win.get("window") or "").strip().lower()
    if explicit in WINDOW_DURATIONS:
        return explicit
    if explicit in ("teams_quota", "workspace_pool", "workspace_teams_quota"):
        return "teams_quota" if explicit != "workspace_pool" else "workspace_pool"
    if explicit in ("ai_credits", "workspace_ai_credits", "workspace_credits", "credits"):
        return "ai_credits"
    label = str(win.get("label") or "").strip()
    if not label:
        return ""
    if WORKSPACE_TEAMS_RE.search(label):
        return "teams_quota"
    if WORKSPACE_AI_CREDITS_RE.search(label):
        return "ai_credits"
    if MONTHLY_RE.search(label):
        return "monthly"
    if FIVE_HOUR_RE.search(label):
        return "5h"
    if WEEKLY_RE.search(label):
        return "weekly"
    return ""


def _window_title(kind: str) -> str:
    """窗口类型对应的展示名。"""
    return {
        "5h": "5 小时", "weekly": "周限额", "monthly": "月限额",
        "teams_quota": "Teams Quota", "workspace_pool": "Workspace Teams Quota",
        "ai_credits": "Workspace AI Credits",
    }.get(kind, "周限额")


def _window_span_text(kind: str) -> str:
    """未对齐窗口时用于说明的近似跨度。"""
    return {
        "5h": "5 小时", "weekly": "7 天", "monthly": "30 天",
        "teams_quota": "Teams Quota 周期", "workspace_pool": "Workspace 配额周期",
        "ai_credits": "Workspace AI Credits 周期",
    }.get(kind, "7 天")


def _agy_workspace_tier(quota: dict[str, Any]) -> str:
    """仅对 AGY 账号解析 workspace/enterprise tier；其他引擎返回空串保持原逻辑。"""
    if str(quota.get("engine") or "") != "agy":
        return ""
    raw_tier = str(quota.get("tier") or "").strip().lower()
    if raw_tier in ("workspace", "enterprise"):
        return raw_tier
    plan_name = str(quota.get("plan_name") or "").strip()
    info = classify_agy_account_tier(plan_name or quota.get("plan"), {
        "tier": raw_tier,
        "plan": quota.get("plan") or plan_name,
        "plan_name": plan_name,
        "teams_quota": quota.get("teams_quota"),
        "ai_credits": quota.get("ai_credits"),
        "bucketless": quota.get("bucketless"),
        "windows": quota.get("windows"),
    }, "")
    return info.get("tier") or "personal"


def _workspace_windows_from_quota(quota: dict[str, Any]) -> list[dict[str, Any]]:
    """为仅带 Teams Quota / AI Credits 字段的 workspace 卡片补出预测窗口。"""
    windows: list[dict[str, Any]] = []
    for field, kind, default_label in (
        ("teams_quota", "teams_quota", "Teams Quota"),
        ("ai_credits", "ai_credits", "Workspace AI Credits"),
    ):
        info = quota.get(field)
        if not isinstance(info, dict):
            continue
        used_pct = _safe_float(info.get("used_pct"))
        if used_pct is None:
            used = _safe_float(info.get("used"))
            remaining = _safe_float(info.get("remaining"))
            total = _safe_float(info.get("total"))
            if total is not None and total > 0:
                if used is not None:
                    used_pct = used * 100.0 / total
                elif remaining is not None:
                    used_pct = (total - remaining) * 100.0 / total
            elif used is not None and remaining is not None and used + remaining > 0:
                used_pct = used * 100.0 / (used + remaining)
            elif remaining is not None:
                used_pct = 0.0
        if used_pct is None:
            used_pct = 0.0
        used_pct = min(100.0, max(0.0, round(float(used_pct), 2)))
        row = {
            "label": str(info.get("label") or default_label),
            "window": kind,
            "used_pct": used_pct,
            "remaining_pct": round(max(0.0, 100.0 - used_pct), 2),
        }
        for key in ("used", "remaining", "total", "value_text", "reset_at", "reset_at_iso", "reset_text"):
            if info.get(key) is not None:
                row[key] = info[key]
        windows.append(row)
    return windows


def _model_group_for_window(engine: str, label: str) -> tuple[str, str]:
    """根据窗口标签提取模型组过滤标识与展示组名。"""
    low = (label or "").lower()
    clean_group = re.sub(
        r"(?:\s*[·•\-]\s*|\s+)(?:5h|5\s*小时(?:窗口)?|weekly|7\s*天周限额|周限额|周额度"
        r"|monthly|月度限额|月限额|月配额|月额度)$",
        "",
        str(label or "").strip(),
        flags=re.I,
    ).strip()
    if engine == "agy":
        if "gemini" in low:
            return "gemini", clean_group or "Gemini Models"
        if "claude" in low or "gpt" in low:
            return "claude_gpt", clean_group or "Claude / GPT"
    if engine == "claude" and "opus" in low:
        return "opus", "Opus"
    if clean_group and clean_group not in (
        "5 小时", "5 小时窗口", "7 天周限额", "周限额", "周额度", "月度限额", "月限额", "月配额", "月额度",
    ):
        return "", clean_group
    return "", ""


def _observed_timestamp(quota: dict[str, Any], now_ts: float) -> float:
    """AGY 使用实际查询快照时间戳，其余实时配额使用当前时刻。"""
    if quota.get("engine") == "agy":
        upd = _safe_float(quota.get("updated_at"))
        if upd is not None and 1e9 < upd <= now_ts + 60:
            return upd
    return now_ts


def _active_account_info(db: Any, engine: str, quota: dict[str, Any]) -> tuple[str, str]:
    # 优先读取配额卡片显式携带的 account_id 或当前 bound 上下文账号，支持多账号独立采样隔离
    acct_id = str(quota.get("account_id") or "").strip()
    acct_label = str(quota.get("account") or quota.get("account_label") or "").strip()
    if db is not None and hasattr(db, "get_setting"):
        try:
            if not acct_id:
                acct_id = str(ea.active(db, engine) or ea.DEFAULT)
            if not acct_label:
                group = ea.accounts(db, engine)
                for item in group.get("items") or []:
                    if item.get("id") == acct_id:
                        acct_label = str(item.get("name") or "")
                        break
        except Exception:
            pass
    return (acct_id or ea.DEFAULT), acct_label


def _load_sample_store(db: Any) -> tuple[dict[str, list[dict[str, Any]]], bool]:
    """读取 v2 样本；首次升级时清除旧版无版本样本并返回是否需要迁移写回。"""
    saved = db.get_setting(SAMPLE_SETTING_KEY, {}) if hasattr(db, "get_setting") else {}
    migrated = bool(db.get_setting(SAMPLE_SCHEMA_SETTING_KEY, False)) if hasattr(db, "get_setting") else False
    if not migrated:
        # 旧版样本可能含已排除的 error/failed 消耗，升级后整体作废重算。
        return {}, True
    if isinstance(saved, dict) and saved.get("version") == SAMPLE_SCHEMA_VERSION:
        rows = saved.get("samples")
        return (dict(rows) if isinstance(rows, dict) else {}), False
    if isinstance(saved, dict) and "version" not in saved:
        # 兼容迁移完成后由旧槽/测试夹具写入的无版本字典；新写入仍会升级为带版本信封。
        return dict(saved), False
    return {}, True


def _update_sample_store(
    samples: dict[str, list[dict[str, Any]]],
    sample_key: str,
    *,
    observed_at: float,
    used_pct: float,
    reset_bucket: int,
) -> tuple[list[dict[str, Any]], bool]:
    """维护同重置周期内的配额采样历史，仅在百分比变化或超时后追加新点。"""
    existing = samples.get(sample_key)
    pts = [p for p in (existing if isinstance(existing, list) else []) if isinstance(p, dict)]
    same_cycle = [p for p in pts if int(p.get("reset_bucket") or 0) == reset_bucket]
    changed = len(same_cycle) != len(pts)
    new_pt = {"ts": round(observed_at, 1), "pct": round(used_pct, 2), "reset_bucket": reset_bucket}
    if not same_cycle:
        same_cycle = [new_pt]
        changed = True
    else:
        last = same_cycle[-1]
        last_ts = float(last.get("ts") or 0.0)
        last_pct = float(last.get("pct") or 0.0)
        if observed_at > last_ts:
            if abs(used_pct - last_pct) >= 0.05 or (observed_at - last_ts) >= 300.0:
                same_cycle.append(new_pt)
                changed = True
        elif abs(observed_at - last_ts) < 1.0 and abs(used_pct - last_pct) >= 0.05:
            same_cycle[-1] = new_pt
            changed = True
    if len(same_cycle) > MAX_POINTS_PER_KEY:
        same_cycle = same_cycle[-MAX_POINTS_PER_KEY:]
        changed = True
    samples[sample_key] = same_cycle
    if len(samples) > MAX_SAMPLE_KEYS:
        # 淘汰最久未更新的窗口采样键，控制 settings 体积。
        oldest = sorted(
            samples.keys(),
            key=lambda k: float((samples[k][-1] if samples[k] else {}).get("ts") or 0.0),
        )[: len(samples) - MAX_SAMPLE_KEYS]
        for old_key in oldest:
            samples.pop(old_key, None)
        changed = True
    return same_cycle, changed


def _pick_delta_anchor(
    points: list[dict[str, Any]],
    *,
    observed_at: float,
    used_pct: float,
    earliest_usage_ts: float | None = None,
) -> dict[str, Any] | None:
    """在同周期采样中挑选跨度最大的上升锚点，排除跨端历史基数干扰。

    锚点必须晚于本窗口内最早一条本机消耗记录，否则整段历史消耗会被当成
    「锚点之后的增量」，把上限按倍数放大。
    """
    for pt in points:
        ts = _safe_float(pt.get("ts"))
        pct = _safe_float(pt.get("pct"))
        if ts is None or pct is None:
            continue
        if ts < observed_at - 1.0 and (used_pct - pct) >= MIN_DELTA_PCT:
            if earliest_usage_ts is not None and ts <= earliest_usage_ts:
                continue
            return {"ts": ts, "pct": pct}
    return None


def _sample_coverage(usage: dict[str, Any], window_start: float, observed_at: float) -> float:
    """本机记录实际跨度占窗口时长的比例，用于判断外推是否可信。"""
    first_ts = _safe_float(usage.get("first_ts"))
    last_ts = _safe_float(usage.get("last_ts"))
    if first_ts is None or last_ts is None:
        return 0.0
    span = max(0.0, min(last_ts, observed_at) - max(first_ts, window_start))
    total = max(1.0, observed_at - window_start)
    return min(1.0, span / total)


def _build_workspace_forecast(
    quota: dict[str, Any],
    win: dict[str, Any],
    *,
    kind: str,
    acct_id: str,
    acct_label: str,
    now_ts: float,
    tier: str,
) -> dict[str, Any]:
    """构建 AGY workspace/enterprise 的 Teams Quota / AI Credits 预测条目。"""
    raw_label = str(win.get("label") or "").strip()
    is_ai = kind == "ai_credits"
    default_label = "Workspace AI Credits" if is_ai else "Workspace Teams Quota"
    label = raw_label or default_label
    used_raw = _safe_float(win.get("used_pct"))
    used_pct = min(100.0, max(0.0, round(used_raw or 0.0, 2)))
    remaining_raw = _safe_float(win.get("remaining_pct"))
    remaining_pct = min(100.0, max(0.0, round(
        remaining_raw if remaining_raw is not None else 100.0 - used_pct, 2,
    )))
    observed_at = _observed_timestamp(quota, now_ts)
    plan_name = str(quota.get("plan_name") or quota.get("plan") or "").strip()
    if not plan_name or "ultra" in plan_name.lower() or "antigravity" in plan_name.lower():
        plan_name = "Google Workspace" if tier == "workspace" else "Enterprise"
    quota_kind_text = "Workspace AI Credits" if is_ai else "Workspace Teams Quota"
    note = (
        f"{plan_name} · {quota_kind_text}：当前剩余 {remaining_pct:g}%"
        f"（已用 {used_pct:g}%），直接读取官方余量，不套用 5h 窗口或消费级个人倍率假设"
    )
    entry: dict[str, Any] = {
        "engine": "agy",
        "engine_name": str(quota.get("name") or "agy"),
        "account_id": acct_id,
        "account": acct_label,
        "window": kind,
        "label": label,
        "raw_label": raw_label or label,
        "group": "",
        "model_group": "",
        "used_pct": used_pct,
        "remaining_pct": remaining_pct,
        "window_aligned": False,
        "window_start": round(observed_at, 1),
        "observed_at": round(observed_at, 1),
        "sample_coverage": 0.0,
        "min_sample_coverage": MIN_SAMPLE_COVERAGE,
        "reset_at": int(_parse_reset_ts(win) or 0),
        "reset_at_iso": str(win.get("reset_at_iso") or ""),
        "window_tokens": 0,
        "window_priced_tokens": 0,
        "window_unpriced_tokens": 0,
        "window_input_tokens": 0,
        "window_cached_tokens": 0,
        "window_output_tokens": 0,
        "window_cost_usd": 0.0,
        "window_turns": 0,
        "sample_tokens": 0,
        "sample_priced_tokens": 0,
        "sample_unpriced_tokens": 0,
        "sample_cost_usd": 0.0,
        "sample_turns": 0,
        "sample_pct": used_pct,
        "cost_known": False,
        "mixed_models": False,
        "model_breakdown": [],
        "est_limit_tokens": None,
        "est_remaining_tokens": None,
        "est_limit_cost_usd": None,
        "est_remaining_cost_usd": None,
        "method": "direct",
        "confidence": "high" if used_raw is not None else "none",
        "note": note,
        "tier": tier,
        "plan_name": plan_name,
        "multiplier": None,
        "quota_multiplier": 1.0,
        "personal_ultra_assumption": False,
    }
    if win.get("value_text") is not None:
        entry["value_text"] = str(win["value_text"])
    return entry


def _build_window_forecast(
    db: Any,
    quota: dict[str, Any],
    win: dict[str, Any],
    *,
    kind: str,
    acct_id: str,
    acct_label: str,
    now_ts: float,
    samples: dict[str, list[dict[str, Any]]],
) -> tuple[dict[str, Any], bool]:
    engine = str(quota.get("engine") or "")
    raw_label = str(win.get("label") or _window_title(kind))
    agy_tier = _agy_workspace_tier(quota) if engine == "agy" else ""
    if kind in WORKSPACE_KINDS:
        return _build_workspace_forecast(
            quota, win, kind=kind, acct_id=acct_id, acct_label=acct_label,
            now_ts=now_ts, tier=agy_tier if agy_tier in ("workspace", "enterprise") else "workspace",
        ), False
    model_group, group_label = _model_group_for_window(engine, raw_label)
    used_pct_raw = _safe_float(win.get("used_pct"))
    used_pct = min(100.0, max(0.0, round(used_pct_raw or 0.0, 2)))
    remaining_pct = round(max(0.0, 100.0 - used_pct), 2)

    observed_at = _observed_timestamp(quota, now_ts)
    duration = WINDOW_DURATIONS[kind]
    reset_ts = _parse_reset_ts(win)
    if reset_ts is not None and reset_ts > observed_at and (reset_ts - observed_at) <= duration + 3600:
        window_start = reset_ts - duration
        window_aligned = True
        reset_bucket = int(round(reset_ts / RESET_BUCKET_SEC) * RESET_BUCKET_SEC)
    else:
        window_start = observed_at - duration
        window_aligned = False
        reset_bucket = 0

    window_usage = db.query_window_usage(engine, window_start, observed_at, model_group=model_group)
    coverage = _sample_coverage(window_usage, window_start, observed_at)
    earliest_usage_ts = _safe_float(window_usage.get("first_ts"))

    dirty = False
    delta_anchor = None
    if reset_bucket > 0:
        sample_key = f"{engine}:{acct_id}:{model_group or 'all'}:{kind}"
        cycle_pts, dirty = _update_sample_store(
            samples,
            sample_key,
            observed_at=observed_at,
            used_pct=used_pct,
            reset_bucket=reset_bucket,
        )
        delta_anchor = _pick_delta_anchor(
            cycle_pts,
            observed_at=observed_at,
            used_pct=used_pct,
            earliest_usage_ts=earliest_usage_ts,
        )

    method = "insufficient"
    confidence = "none"
    sample_tokens = int(window_usage["tokens"])
    sample_priced_tokens = int(window_usage.get("priced_tokens") or 0)
    sample_unpriced_tokens = int(window_usage.get("unpriced_tokens") or 0)
    sample_cost_usd = float(window_usage["cost_usd"])
    sample_turns = int(window_usage["turns"])
    sample_cost_known = sample_cost_usd > 0 or int(window_usage["cost_known_turns"]) > 0
    sample_by_model = list(window_usage.get("by_model") or [])
    sample_pct = used_pct
    note = ""

    if delta_anchor is not None:
        delta_usage = db.query_window_usage(
            engine,
            delta_anchor["ts"],
            observed_at,
            model_group=model_group,
            strict_start=True,
        )
        delta_pct = round(used_pct - delta_anchor["pct"], 2)
        delta_coverage = _sample_coverage(delta_usage, delta_anchor["ts"], observed_at)
        if delta_usage["tokens"] > 0 and delta_pct >= MIN_DELTA_PCT and delta_coverage >= MIN_SAMPLE_COVERAGE:
            method = "delta"
            confidence = "high" if delta_pct >= 5.0 else "medium"
            sample_tokens = int(delta_usage["tokens"])
            sample_priced_tokens = int(delta_usage.get("priced_tokens") or 0)
            sample_unpriced_tokens = int(delta_usage.get("unpriced_tokens") or 0)
            sample_cost_usd = float(delta_usage["cost_usd"])
            sample_turns = int(delta_usage["turns"])
            sample_cost_known = sample_cost_usd > 0 or int(delta_usage["cost_known_turns"]) > 0
            sample_by_model = list(delta_usage.get("by_model") or [])
            sample_pct = delta_pct
            note = f"增量校准：本周期内额度 +{delta_pct:g}% 对应本机 {sample_turns} 轮消耗"

    if method == "insufficient" and used_pct > 0 and window_usage["tokens"] > 0 and coverage >= MIN_SAMPLE_COVERAGE:
        method = "window"
        confidence = "medium" if (window_aligned and used_pct >= 5.0) else "low"
        sample_tokens = int(window_usage["tokens"])
        sample_priced_tokens = int(window_usage.get("priced_tokens") or 0)
        sample_unpriced_tokens = int(window_usage.get("unpriced_tokens") or 0)
        sample_cost_usd = float(window_usage["cost_usd"])
        sample_turns = int(window_usage["turns"])
        sample_cost_known = sample_cost_usd > 0 or int(window_usage["cost_known_turns"]) > 0
        sample_by_model = list(window_usage.get("by_model") or [])
        sample_pct = used_pct
        win_txt = "当前对齐窗口" if window_aligned else f"近 {_window_span_text(kind)}"
        note = f"按{win_txt}本机 {sample_turns} 轮累计消耗推算（各模型按对应单价分别计费）"
    elif method == "insufficient":
        if used_pct <= 0:
            note = "当前窗口尚未消耗额度，产生消耗后将自动预测"
        elif window_usage["tokens"] <= 0:
            note = "当前窗口已有额度消耗，但本机暂无对应 Token 记录（可能来自其他客户端）"
        else:
            note = (
                f"本机记录仅覆盖该窗口 {coverage * 100:.0f}%，样本不足，暂不推算上限"
                f"（需覆盖 {_window_span_text(kind)} 窗口的 {MIN_SAMPLE_COVERAGE * 100:.0f}% 以上）"
            )

    est_limit_tokens: int | None = None
    est_remaining_tokens: int | None = None
    est_limit_cost_usd: float | None = None
    est_remaining_cost_usd: float | None = None
    if method in ("delta", "window") and sample_pct > 0 and sample_tokens > 0:
        scale = 100.0 / sample_pct
        est_limit_tokens = int(round(sample_tokens * scale))
        est_remaining_tokens = int(round(est_limit_tokens * remaining_pct / 100.0))
        if sample_cost_known and sample_cost_usd > 0:
            est_limit_cost_usd = round(sample_cost_usd * scale, 2)
            est_remaining_cost_usd = round(est_limit_cost_usd * remaining_pct / 100.0, 2)

    # 按模型输出本周期计费明细，并在总美元上限确定时折算单模型等效 Token 容量。
    model_breakdown: list[dict[str, Any]] = []
    priced_rate_sigs: set[tuple[float, float, float]] = set()
    for mb in window_usage.get("by_model") or []:
        m_tokens = int(mb.get("tokens") or 0)
        m_cost = round(float(mb.get("cost_usd") or 0.0), 4)
        m_known = bool(mb.get("cost_known"))
        pr = mb.get("pricing") or {}
        if m_known:
            priced_rate_sigs.add((float(pr.get("in_per_1m") or 0), float(pr.get("cache_per_1m") or 0), float(pr.get("out_per_1m") or 0)))
        eff_per_1m = round(m_cost / (m_tokens / 1_000_000.0), 4) if (m_known and m_cost > 0 and m_tokens > 0) else None
        m_est_limit_tok = (
            int(round(est_limit_cost_usd / (m_cost / m_tokens)))
            if (est_limit_cost_usd is not None and est_limit_cost_usd > 0 and m_known and m_cost > 0 and m_tokens > 0)
            else None
        )
        m_est_rem_tok = (
            int(round(est_remaining_cost_usd / (m_cost / m_tokens)))
            if (est_remaining_cost_usd is not None and est_remaining_cost_usd >= 0 and m_known and m_cost > 0 and m_tokens > 0)
            else None
        )
        model_breakdown.append({
            "model": str(mb.get("model") or ""),
            "turns": int(mb.get("turns") or 0),
            "input_tokens": int(mb.get("input_tokens") or 0),
            "cached_tokens": int(mb.get("cached_tokens") or 0),
            "output_tokens": int(mb.get("output_tokens") or 0),
            "tokens": m_tokens,
            "cost_usd": m_cost,
            "cost_known": m_known,
            "pricing": {
                "pricing_known": bool(pr.get("pricing_known")),
                "matched_model": str(pr.get("matched_model") or ""),
                "in_per_1m": float(pr.get("in_per_1m") or 0.0),
                "cache_per_1m": float(pr.get("cache_per_1m") or 0.0),
                "out_per_1m": float(pr.get("out_per_1m") or 0.0),
            },
            "effective_usd_per_1m": eff_per_1m,
            "est_limit_tokens": m_est_limit_tok,
            "est_remaining_tokens": m_est_rem_tok,
        })

    mixed_models = len(priced_rate_sigs) > 1
    if method in ("delta", "window"):
        extras: list[str] = []
        if mixed_models:
            extras.append("含多模型混用，按各自单价加总美元并分模型折算等效 Token")
        if sample_unpriced_tokens > 0:
            extras.append("部分记录未识别模型或未登记单价，未计入美元推算")
        if extras:
            note = f"{note}；{'，'.join(extras)}"

    title_kind = _window_title(kind)
    display_label = f"{group_label} · {title_kind}" if group_label else title_kind
    entry: dict[str, Any] = {
        "engine": engine,
        "engine_name": str(quota.get("name") or engine),
        "account_id": acct_id,
        "account": acct_label,
        "window": kind,
        "label": display_label,
        "raw_label": raw_label,
        "group": group_label,
        "model_group": model_group,
        "used_pct": used_pct,
        "remaining_pct": remaining_pct,
        "window_aligned": window_aligned,
        "window_start": round(window_start, 1),
        "observed_at": round(observed_at, 1),
        "sample_coverage": round(coverage, 4),
        "min_sample_coverage": MIN_SAMPLE_COVERAGE,
        "reset_at": int(reset_ts) if reset_ts else 0,
        "reset_at_iso": str(win.get("reset_at_iso") or ""),
        "window_tokens": int(window_usage["tokens"]),
        "window_priced_tokens": int(window_usage.get("priced_tokens") or 0),
        "window_unpriced_tokens": int(window_usage.get("unpriced_tokens") or 0),
        "window_input_tokens": int(window_usage["input_tokens"]),
        "window_cached_tokens": int(window_usage["cached_tokens"]),
        "window_output_tokens": int(window_usage["output_tokens"]),
        "window_cost_usd": round(float(window_usage["cost_usd"]), 4),
        "window_turns": int(window_usage["turns"]),
        "sample_tokens": sample_tokens,
        "sample_priced_tokens": sample_priced_tokens,
        "sample_unpriced_tokens": sample_unpriced_tokens,
        "sample_cost_usd": round(sample_cost_usd, 4),
        "sample_turns": sample_turns,
        "sample_pct": sample_pct,
        "cost_known": bool(sample_cost_known and sample_cost_usd > 0),
        "mixed_models": mixed_models,
        "model_breakdown": model_breakdown,
        "est_limit_tokens": est_limit_tokens,
        "est_remaining_tokens": est_remaining_tokens,
        "est_limit_cost_usd": est_limit_cost_usd,
        "est_remaining_cost_usd": est_remaining_cost_usd,
        "method": method,
        "confidence": confidence,
        "note": note,
    }
    if engine == "agy" and agy_tier in ("workspace", "enterprise"):
        plan_name = str(quota.get("plan_name") or quota.get("plan") or "").strip()
        if not plan_name or "ultra" in plan_name.lower() or "antigravity" in plan_name.lower():
            plan_name = "Google Workspace" if agy_tier == "workspace" else "Enterprise"
        entry.update(
            tier=agy_tier,
            plan_name=plan_name,
            multiplier=None,
            quota_multiplier=1.0,
            personal_ultra_assumption=False,
        )
    return entry, dirty


def _clone_forecast_row(row: dict[str, Any]) -> dict[str, Any]:
    """复制单条预测结果，隔离缓存与调用方，避免调用方原地修改污染缓存。"""
    clone = dict(row)
    breakdown = row.get("model_breakdown")
    if isinstance(breakdown, list):
        # model_breakdown 内含 pricing 子字典，需逐层复制，其余字段均为不可变值
        clone["model_breakdown"] = [
            {**item, "pricing": dict(item.get("pricing") or {})} if isinstance(item, dict) else item
            for item in breakdown
        ]
    return clone


def _forecast_cache_enabled(db: Any) -> bool:
    """仅对带使用版本号与设置读取能力的真实库启用缓存，裸 mock db 直接走实时计算。"""
    return (
        db is not None
        and callable(getattr(db, "usage_revision", None))
        and hasattr(db, "get_setting")
    )


def _sample_fingerprint(samples: dict[str, list[dict[str, Any]]], engine: str, acct_id: str) -> tuple:
    """生成指定引擎与账号下样本库的指纹：各键点数与最新一点的取值。"""
    prefix = f"{engine}:{acct_id}:"
    rows: list[tuple] = []
    for key, points in samples.items():
        if not isinstance(key, str) or not key.startswith(prefix):
            continue
        valid = [p for p in (points if isinstance(points, list) else []) if isinstance(p, dict)]
        last = valid[-1] if valid else {}
        rows.append((
            key,
            len(valid),
            _safe_float(last.get("ts")) or 0.0,
            _safe_float(last.get("pct")) or 0.0,
            int(last.get("reset_bucket") or 0),
        ))
    # 排序后作为键的一部分，保证与样本写入顺序无关
    rows.sort()
    return tuple(rows)


def _forecast_cache_key(
    db: Any,
    quota: dict[str, Any],
    windows: list[Any],
    *,
    engine: str,
    acct_id: str,
    acct_label: str,
    now: float,
    now_ts: float | None,
    samples: dict[str, list[dict[str, Any]]],
) -> tuple:
    """构建单卡预测的确定性缓存键，覆盖数据库、账号、时间桶、窗口与样本库状态。"""
    observed_at = _observed_timestamp(quota, now)
    if now_ts is not None:
        # 调用方显式给定时刻：键中包含精确 now_ts 与 observed_at，保证同一时刻复用
        time_part: tuple = ("explicit", float(now_ts), float(observed_at))
    elif observed_at != now:
        # 卡片自带有效时间戳（如 AGY 快照时间）：使用精确观测时刻
        time_part = ("observed", float(observed_at))
    else:
        # 无稳定时间戳：按固定秒数取整，防止毫秒级抖动导致缓存永不命中
        time_part = ("bucket", int(now // _CACHE_TIME_BUCKET_SEC))

    window_sig = tuple(
        (
            str(w.get("label") or ""),
            w.get("used_pct"),
            w.get("reset_at"),
            w.get("reset_at_iso"),
            w.get("window"),
            w.get("kind"),
        )
        for w in windows
        if isinstance(w, dict)
    )
    return (
        (id(db), str(getattr(db, "_resolved_path", "") or "")),
        db.usage_revision(),
        # acct_label 会原样写入 entry["account"]，故必须参与键：顶层卡由账号索引反查、多账号卡取自
        # account_label，两者指向同一活跃账号时取值一致可共享命中，标签不同则各自独立缓存以免串值
        (engine, acct_id, acct_label, str(quota.get("name") or "")),
        time_part,
        window_sig,
        _sample_fingerprint(samples, engine, acct_id),
    )


def _forecast_cache_lookup(key: Any) -> list[dict[str, Any]] | None:
    """读取缓存，过期条目就地清除并返回 None。"""
    now_mono = time.monotonic()
    with _FORECAST_CACHE_LOCK:
        hit = _FORECAST_CACHE.get(key)
        if hit is None:
            return None
        if now_mono - hit[0] > _FORECAST_CACHE_TTL:
            _FORECAST_CACHE.pop(key, None)
            return None
        # 返回内部列表引用，调用方必须逐条复制后再返回给业务
        return hit[1]


def _forecast_cache_store(key: Any, rows: list[dict[str, Any]]) -> None:
    """写入缓存，并在条目超过上限时淘汰最早插入的键。"""
    stamped = time.monotonic()
    with _FORECAST_CACHE_LOCK:
        _FORECAST_CACHE[key] = (stamped, rows)
        while len(_FORECAST_CACHE) > _FORECAST_CACHE_MAX:
            _FORECAST_CACHE.pop(next(iter(_FORECAST_CACHE)), None)


def _build_workbuddy_free_quota_forecast(
    quota: dict[str, Any],
    now_ts: float,
    acct_id: str,
    acct_label: str,
) -> list[dict[str, Any]]:
    """构建国际站周期额度预测条目；不含任何积分或美元费用字段。"""
    windows = quota.get("windows")
    free_win = None
    if isinstance(windows, list):
        for win in windows:
            if isinstance(win, dict) and (win.get("kind") == "free_quota" or "周期额度" in str(win.get("label") or "")):
                free_win = win
                break
        if free_win is None and windows and isinstance(windows[0], dict):
            free_win = windows[0]
    used_pct = _safe_float(quota.get("limit_used_pct"))
    if used_pct is None:
        used_pct = _safe_float(quota.get("used_pct"))
    if used_pct is None and free_win is not None:
        used_pct = _safe_float(free_win.get("used_pct"))
    reset_iso = str(quota.get("reset_at_iso") or quota.get("limit_reset_at_iso") or "")
    reset_at = quota.get("reset_at")
    if free_win is not None:
        if not reset_iso:
            reset_iso = str(free_win.get("reset_at_iso") or "")
        if reset_at in (None, "", 0):
            reset_at = free_win.get("reset_at")
    reset_ts = _parse_reset_ts({"reset_at": reset_at, "reset_at_iso": reset_iso})
    label = str((free_win or {}).get("label") or quota.get("label") or "周期额度")
    lowered_label = label.lower()
    if (
        any(token in label for token in ("积分", "费用", "$", "USD", "usd", "免费"))
        or lowered_label in ("free", "free plan", "free_quota", "free quota")
    ):
        label = "周期额度"
    base: dict[str, Any] = {
        "engine": str(quota.get("engine") or "workbuddy_intl"),
        "engine_name": str(quota.get("name") or "WorkBuddy 国际"),
        "account_id": acct_id,
        "account": acct_label,
        "site": "International",
        "display_mode": "free_quota",
        "window": "free_quota",
        "kind": "free_quota",
        "label": label,
        "raw_label": label,
        "group": "",
        "model_group": "",
        "observed_at": round(float(now_ts), 1),
        "reset_at": int(reset_ts) if reset_ts else 0,
        "reset_at_iso": reset_iso,
    }
    if quota.get("quota_known") is True and used_pct is not None:
        clamped = min(100.0, max(0.0, round(float(used_pct), 2)))
        return [{
            **base,
            "quota_known": True,
            "used_pct": clamped,
            "remaining_pct": round(max(0.0, 100.0 - clamped), 2),
            "status": "exhausted" if clamped >= 100.0 else "available",
            "method": "free_quota",
            "confidence": "high",
            "note": "国际站周期额度预测：按当前用量与重置时间跟踪周期耗尽与恢复",
        }]
    return [{
        **base,
        "quota_known": False,
        "used_pct": None,
        "remaining_pct": None,
        "status": "unknown",
        "method": "unknown",
        "confidence": "none",
        "note": "限额未知 / 待刷新",
    }]


def attach_quota_forecasts(
    db: Any,
    quotas: list[dict[str, Any]],
    *,
    now_ts: float | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """为配额列表计算 5h / 周限额预测；返回浅拷贝后的 quotas 及扁平汇总列表。"""
    if not isinstance(quotas, list):
        return [], []
    if db is None or not hasattr(db, "query_window_usage"):
        return [dict(q) if isinstance(q, dict) else q for q in quotas], []

    now = float(now_ts) if now_ts is not None else time.time()
    samples, store_dirty = _load_sample_store(db)
    migration_dirty = store_dirty
    # 仅真实库启用缓存；裸 mock db 无版本号接口时保持原有实时计算行为
    cache_on = _forecast_cache_enabled(db)

    enriched: list[dict[str, Any]] = []
    summary_rows: list[dict[str, Any]] = []

    for quota in quotas:
        if not isinstance(quota, dict):
            enriched.append(quota)
            continue
        q_copy = dict(quota)
        engine = str(q_copy.get("engine") or "")
        windows = q_copy.get("windows")
        display_mode = str(q_copy.get("display_mode") or "")
        site = str(q_copy.get("site") or "")
        if engine in ("workbuddy", "workbuddy_intl"):
            if q_copy.get("logged_in") is False:
                q_copy["forecasts"] = []
                enriched.append(q_copy)
                continue
            # 仅 display_mode 为周期额度时纳入预测；积分模式（含国际站）跳过。
            is_intl_free = display_mode == "free_quota"
            if site == "China" or not is_intl_free:
                q_copy["forecasts"] = []
                enriched.append(q_copy)
                continue
            acct_id, acct_label = _active_account_info(db, engine, q_copy)
            free_rows = _build_workbuddy_free_quota_forecast(q_copy, now, acct_id, acct_label)
            q_copy["forecasts"] = free_rows
            enriched.append(q_copy)
            summary_rows.extend(free_rows)
            continue
        if engine == "agy":
            agy_tier = _agy_workspace_tier(q_copy)
            if agy_tier in ("workspace", "enterprise"):
                # 屏蔽消费级个人 Ultra 的 5x/20x 倍率假定，并保留 workspace 套餐展示名。
                q_copy["tier"] = agy_tier
                q_copy["multiplier"] = None
                q_copy["quota_multiplier"] = 1.0
                q_copy["personal_ultra_assumption"] = False
                plan_name = str(q_copy.get("plan_name") or q_copy.get("plan") or "").strip()
                if not plan_name or "ultra" in plan_name.lower() or "antigravity" in plan_name.lower():
                    plan_name = "Google Workspace" if agy_tier == "workspace" else "Enterprise"
                q_copy["plan_name"] = plan_name
                q_copy["plan"] = plan_name
                if not isinstance(windows, list) or not windows:
                    synthesized = _workspace_windows_from_quota(q_copy)
                    if synthesized:
                        windows = synthesized
                        q_copy["windows"] = windows
        if (
            not q_copy.get("logged_in")
            or (display_mode == "credits" and not (
                engine == "agy" and _agy_workspace_tier(q_copy) in ("workspace", "enterprise")
            ))
            or not isinstance(windows, list)
            or not windows
        ):
            q_copy["forecasts"] = []
            enriched.append(q_copy)
            continue

        acct_id, acct_label = _active_account_info(db, engine, q_copy)
        # 尝试命中缓存：同一 db 与相同窗口在 TTL 内复用上次预测，避免重复扫库
        cache_key: Any = None
        cached_rows: list[dict[str, Any]] | None = None
        if cache_on:
            try:
                cache_key = _forecast_cache_key(
                    db,
                    q_copy,
                    windows,
                    engine=engine,
                    acct_id=acct_id,
                    acct_label=acct_label,
                    now=now,
                    now_ts=now_ts,
                    samples=samples,
                )
                cached_rows = _forecast_cache_lookup(cache_key)
            except Exception:
                # 键构建或查表失败（如自定义 db 返回不可哈希版本号）时安全降级为实时计算
                cache_key = None
                cached_rows = None
        if cached_rows is not None:
            # 命中缓存：逐条复制后返回，绝不与缓存或汇总行共享可变 dict 引用
            hit_rows = [_clone_forecast_row(r) for r in cached_rows]
            q_copy["forecasts"] = hit_rows
            enriched.append(q_copy)
            has_active = any((r.get("used_pct") or 0) > 0 or (r.get("window_tokens") or 0) > 0 for r in hit_rows)
            for row in hit_rows:
                if has_active and (row.get("used_pct") or 0) <= 0 and (row.get("window_tokens") or 0) <= 0:
                    continue
                summary_rows.append(row)
            continue

        eng_rows: list[dict[str, Any]] = []
        seen_keys: set[tuple[str, str]] = set()
        for win in windows:
            kind = classify_window(win)
            if not kind or win.get("used_pct") is None:
                continue
            if kind in WORKSPACE_KINDS and not (
                engine == "agy" and _agy_workspace_tier(q_copy) in ("workspace", "enterprise")
            ):
                continue
            model_group, group_label = _model_group_for_window(engine, str(win.get("label") or ""))
            dedupe = (group_label or model_group, kind)
            if dedupe in seen_keys:
                continue
            seen_keys.add(dedupe)
            entry, dirty = _build_window_forecast(
                db,
                q_copy,
                win,
                kind=kind,
                acct_id=acct_id,
                acct_label=acct_label,
                now_ts=now,
                samples=samples,
            )
            store_dirty = store_dirty or dirty
            eng_rows.append(entry)

        # 按模型组汇总排序：先 5h 再 weekly 再 monthly，活跃组优先。
        eng_rows.sort(
            key=lambda r: (
                0 if r["est_limit_tokens"] is not None else 1,
                r["group"],
                WINDOW_ORDER.get(r["window"], 9),
            )
        )
        q_copy["forecasts"] = eng_rows
        enriched.append(q_copy)

        if cache_key is not None:
            # 用本次计算后的最新样本指纹重建键：样本一旦新增即产生新键，旧键不会命中
            try:
                fresh_key = _forecast_cache_key(
                    db,
                    q_copy,
                    windows,
                    engine=engine,
                    acct_id=acct_id,
                    acct_label=acct_label,
                    now=now,
                    now_ts=now_ts,
                    samples=samples,
                )
            except Exception:
                fresh_key = None
            if fresh_key is not None:
                # 写入副本，避免调用方后续修改本次返回结果污染缓存
                _forecast_cache_store(fresh_key, [_clone_forecast_row(r) for r in eng_rows])

        has_active = any((r.get("used_pct") or 0) > 0 or (r.get("window_tokens") or 0) > 0 for r in eng_rows)
        for row in eng_rows:
            if has_active and (row.get("used_pct") or 0) <= 0 and (row.get("window_tokens") or 0) <= 0:
                continue
            summary_rows.append(row)

    if (store_dirty or migration_dirty) and hasattr(db, "set_setting") and not getattr(db, "read_only", False):
        try:
            # 先写版本化样本，再写迁移标记；即使中途失败，下次升级也会安全作废旧样本。
            db.set_setting(SAMPLE_SETTING_KEY, {
                "version": SAMPLE_SCHEMA_VERSION,
                "samples": samples,
            })
            if migration_dirty:
                db.set_setting(SAMPLE_SCHEMA_SETTING_KEY, True)
        except Exception:
            pass

    return enriched, summary_rows


