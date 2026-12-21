from __future__ import annotations

import asyncio
import json
import os
import re
import signal
import struct
import tempfile
import time
from pathlib import Path
from typing import Any

from . import engine_accounts as ea
from . import cli_platform
from .config import ENGINE_SPECS
from .exit_proxy import LocalExitProxyRouter

try:
    import fcntl
    import pty
    import pwd
    import termios
except ImportError:
    fcntl = pty = pwd = termios = None

ANSI_ESCAPE_RE = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
FIVE_HOUR_RE = re.compile(r"(?<!\d)(?:5[\s-]*(?:hours?|hrs?|h|小时)|five[\s-]*hours?)|rolling\s+window|滚动窗口", re.I)
WEEK_RE = re.compile(r"week|周|星期|7[\s-]*(?:days?|d|天)", re.I)
PERCENT_RE = re.compile(r"(?<![\d.\-])(\d+(?:\.\d+)?)\s*[%％]")
BAR_RE = re.compile(r"[█▓░▪▫●○■□▰▱]{2,}")

# AGY 原生 usage 子命令与旧版交互回退的超时、并发上限。
AGY_NATIVE_USAGE_COMMAND = ("usage", "--json")
AGY_HEADLESS_TIMEOUT_SECONDS = 18.0
AGY_MAX_CONCURRENT_PROBES = 2

_UNSUPPORTED_CLI_RE = re.compile(
    r"unknown\s+(?:command|flag)|unrecognized\s+(?:command|flag|option)|"
    r"flag\s+provided\s+but\s+not\s+defined|invalid\s+command|"
    r"unsupported\s+(?:command|flag|option)|not\s+a\s+valid\s+command",
    re.I,
)
_AGY_AUTH_ERROR_RE = re.compile(
    r"\bauth(?:entication|orization)?\b|unauthori[sz]ed|forbidden|not\s+logged\s+in|"
    r"sign\s*in|log\s*in|permission\s+denied|\b401\b",
    re.I,
)
_AGY_UPSTREAM_ERROR_RE = re.compile(
    r"rate[\s_-]*limit|too\s+many\s+requests|\b429\b|service\s+unavailable|"
    r"bad\s+gateway|gateway\s+timeout|internal\s+server|overloaded|upstream\s+error",
    re.I,
)


def _window_kind(label: str) -> str:
    if WEEK_RE.search(label):
        return "weekly"
    return "5h" if FIVE_HOUR_RE.search(label) else ""


def has_agy_five_hour(windows: list) -> bool:
    return any(isinstance(row, dict) and (row.get('window') or _window_kind(str(row.get('label')))) == '5h'
               and type(row.get('used_pct')) in (int, float) and 0 <= row['used_pct'] <= 100 for row in windows)


def _bucket_row(group_name: str, bucket: dict[str, Any]) -> dict[str, Any] | None:
    """把上游 bucket 转为展示行；未命中已知周期时保留原始标签与百分比。

    5h/weekly 命中时仍规范化为便于前端归类的 window 值；其他周期桶不再丢弃，
    直接透传上游 window/name/label、used_pct/remaining_pct 与重置信息。
    """
    raw_window = str(bucket.get("window") or bucket.get("name") or "").strip()
    label_raw = str(bucket.get("label") or "").strip()
    kind = _window_kind(raw_window) or _window_kind(label_raw)
    used = bucket.get("used_pct")
    if type(used) not in (int, float) or not 0 <= used <= 100:
        remain_pct = bucket.get("remaining_pct")
        if type(remain_pct) in (int, float) and 0 <= remain_pct <= 100:
            used = 100 - remain_pct
        else:
            fraction = bucket.get("remaining_fraction")
            used = (1 - fraction) * 100 if type(fraction) in (float, int) and 0 <= fraction <= 1 else None
    if used is None:
        return None
    used_pct = min(100.0, max(0.0, round(float(used), 1)))
    if kind:
        row: dict[str, Any] = {"label": f"{group_name} {kind}".strip(), "window": kind, "used_pct": used_pct}
    else:
        row = {
            "label": label_raw or str(bucket.get("name") or raw_window or f"{group_name} 配额").strip(),
            "used_pct": used_pct,
        }
        if raw_window:
            row["window"] = raw_window
        if bucket.get("name"):
            row["name"] = str(bucket["name"])
        if type(bucket.get("remaining_pct")) in (int, float):
            row["remaining_pct"] = bucket["remaining_pct"]
    reset = bucket.get("reset_at") or bucket.get("reset_time")
    # 满额时 CLI 可能返回 Unix 纪元占位值，不应显示为即将重置。
    if isinstance(reset, str) and reset and not reset.startswith("1970-01-01"):
        row["reset_at_iso"] = reset
        row["reset_at"] = reset
    elif type(reset) in (int, float) and reset > 0:
        row['reset_at'] = reset
    if bucket.get('reset_text'):
        row['reset_text'] = bucket['reset_text']
    return row


def _clean_tui_text(raw: str) -> str:
    txt = ANSI_ESCAPE_RE.sub(" ", re.sub(r"\x1b\[[\d;]*[HfE]", "\n", raw or ""))
    # Remove box drawing characters
    txt = re.sub(r"[─━│┃┌┍┎┏┐┑┒┓└┕┖┗┘┙┚┛├┝┞┟┠┣┤┥┦┧┨┫┬┭┮┯┰┱┲┳┴┵┶┷┸┹┺┻┼┽┾┿╀╁╂╃╄╅╆╇╈╉╊╋╭╮╯╰]", " ", txt)
    lines = []
    for ln in txt.splitlines():
        s = re.sub(r"\s+", " ", ln).strip()
        if s:
            lines.append(s)
    return "\n".join(lines)


WORKSPACE_TIER_RE = re.compile(
    r"google\s+workspace|workspace\s+ai|workspace\s+pool|"
    r"team\s*standard|team\s*premium|gemini\s+for\s+business|"
    r"teams?\s+quota|workspace\s+ai\s+credits?|business\s+(?:standard|premium)",
    re.I,
)
ENTERPRISE_TIER_RE = re.compile(
    r"enterprise|gemini\s+enterprise|organization|organisation|corporate",
    re.I,
)
TEAMS_QUOTA_RE = re.compile(r"teams?\s*quota|workspace\s*pool|团队配额|workspace\s+quota", re.I)
AI_CREDITS_RE = re.compile(
    r"workspace\s+ai\s+credits?|workspace\s+credits?|ai\s+credits?|ai\s+credit", re.I
)
_PLAN_KEYS = (
    "plan_name", "planName", "plan", "tier_name", "tierName", "tier",
    "subscription_name", "subscriptionName", "subscription", "product_name",
    "productName", "product", "package_name", "packageName", "license_type",
    "licenseType", "account_type", "accountType",
)


def _iter_text_values(value: Any, depth: int = 0) -> list[str]:
    """递归收集 dict/list 中的键名与字符串值，供 tier/plan 文本识别使用。"""
    if depth > 6 or value is None:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        out: list[str] = []
        for key, item in value.items():
            if item is not None and item != "" and item != [] and item != {} and item is not False:
                out.append(str(key).replace("_", " ").replace("-", " "))
            out.extend(_iter_text_values(item, depth + 1))
        return out
    if isinstance(value, (list, tuple)):
        out = []
        for item in value:
            out.extend(_iter_text_values(item, depth + 1))
        return out
    return []


def _clean_plan_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    text = ANSI_ESCAPE_RE.sub("", value)
    text = re.sub(r"[*_`#>|]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip(" -:：·•")
    return text[:120]


def _explicit_plan_from_data(data: Any) -> str:
    if isinstance(data, str):
        return _clean_plan_text(data)
    if not isinstance(data, dict):
        return ""
    for key in _PLAN_KEYS:
        val = data.get(key)
        if isinstance(val, str) and val.strip():
            return _clean_plan_text(val)
    for nested_key in ("command", "data", "usage", "summary", "account", "subscription"):
        nested = data.get(nested_key)
        if isinstance(nested, dict):
            found = _explicit_plan_from_data(nested)
            if found:
                return found
    return ""


def classify_agy_account_tier(raw_plan: Any = None, data: Any = None, text: Any = None) -> dict[str, str]:
    """识别 AGY 账号套餐层级：personal / workspace / enterprise。

    - Google Workspace Team Standard / Team Premium / Gemini for Business /
      Teams Quota / Workspace AI Credits → workspace；
    - Enterprise / Gemini Enterprise / Organization / Corporate → enterprise；
    - Personal / Pro / Ultra / AI Pro / AI Ultra / 默认无企业特征 → personal。
    """
    explicit = _clean_plan_text(raw_plan) if isinstance(raw_plan, str) else ""
    if not explicit and isinstance(raw_plan, dict):
        explicit = _explicit_plan_from_data(raw_plan)
    if not explicit and isinstance(data, dict):
        explicit = _explicit_plan_from_data(data)

    pieces = [explicit, str(text or "")]
    pieces.extend(_iter_text_values(data))
    blob = re.sub(r"[_\-]+", " ", " ".join(p for p in pieces if p))
    blob = re.sub(r"\s+", " ", blob)

    if ENTERPRISE_TIER_RE.search(blob):
        tier = "enterprise"
    elif WORKSPACE_TIER_RE.search(blob):
        tier = "workspace"
    else:
        tier = "personal"

    plan_name = ""
    if tier == "enterprise":
        if explicit and ENTERPRISE_TIER_RE.search(explicit):
            plan_name = explicit
        elif re.search(r"gemini\s+enterprise", blob, re.I):
            plan_name = "Gemini Enterprise"
        elif explicit:
            plan_name = explicit
        else:
            plan_name = "Enterprise"
    elif tier == "workspace":
        if explicit and re.search(
            r"workspace|team\s*(?:standard|premium)|gemini\s+for\s+business|business|teams?\s*quota",
            explicit, re.I,
        ):
            plan_name = explicit
        elif re.search(r"team\s*premium", blob, re.I):
            plan_name = "Google Workspace Team Premium"
        elif re.search(r"team\s*standard", blob, re.I):
            plan_name = "Google Workspace Team Standard"
        elif re.search(r"gemini\s+for\s+business", blob, re.I):
            plan_name = "Gemini for Business"
        elif explicit:
            plan_name = explicit
        else:
            plan_name = "Google Workspace"
    else:
        if explicit and not re.fullmatch(r"(?i)(?:personal|pro|ultra|ai)", explicit):
            plan_name = explicit
        elif re.search(r"google\s+ai\s+ultra|ai\s+ultra", blob, re.I):
            plan_name = "Google AI Ultra"
        elif re.search(r"google\s+ai\s+pro|ai\s+pro", blob, re.I):
            plan_name = "Google AI Pro"
        elif re.search(r"\bpersonal\b", blob, re.I):
            plan_name = "Personal"
        elif explicit:
            plan_name = explicit
        else:
            plan_name = ""

    return {"tier": tier, "plan_name": plan_name}


def _num_value(raw: Any) -> float | None:
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, (int, float)):
        return float(raw)
    if isinstance(raw, str):
        text = raw.strip().replace(",", "")
        m = re.search(r"-?\d+(?:\.\d+)?", text)
        if m:
            try:
                return float(m.group())
            except ValueError:
                return None
    return None


def _pct_value(raw: Any, key: str = "") -> float | None:
    val = _num_value(raw)
    if val is None:
        return None
    low_key = str(key or "").lower()
    if 0 < val <= 1 and any(tok in low_key for tok in ("fraction", "ratio", "rate")):
        val *= 100.0
    if isinstance(raw, str) and "%" not in raw and "％" not in raw and val <= 1 \
            and any(tok in low_key for tok in ("fraction", "ratio", "rate")):
        val *= 100.0
    return min(100.0, max(0.0, round(val, 1)))


def _fmt_num(value: float | None) -> str:
    if value is None:
        return ""
    if abs(value - round(value)) < 1e-9:
        return str(int(round(value)))
    return f"{value:.2f}".rstrip("0").rstrip(".")


def _first_item(data: dict[str, Any], keys: tuple[str, ...]) -> tuple[Any, str]:
    for key in keys:
        if key in data and data[key] is not None and data[key] != "":
            return data[key], key
    return None, ""


def _percent_roles_from_text(text: str) -> tuple[float | None, float | None]:
    """从文本百分比中区分 used / remaining 角色，兼容 "20% used (80% remaining)" 等写法。"""
    used = remaining = None
    consumed_spans: list[tuple[int, int]] = []

    def _assign(role: str, val: float) -> None:
        nonlocal used, remaining
        role_low = role.lower()
        if re.search(r"remain|left|available|剩余|可用", role_low):
            if remaining is None:
                remaining = val
        elif re.search(r"used|consumed|已用|消耗|使用", role_low):
            if used is None:
                used = val

    for m in re.finditer(
        r"(\d+(?:\.\d+)?)\s*[%％]\s*(used|consumed|已用|消耗|remaining|remain|left|available|剩余|可用)"
        r"(?![A-Za-z])(?!\s*[:：])",
        text, re.I,
    ):
        _assign(m.group(2), float(m.group(1)))
        consumed_spans.append(m.span())
    for m in re.finditer(
        r"(used|consumed|已用|消耗|remaining|remain|left|available|剩余|可用)(?![A-Za-z])\s*[:：]?\s*(\d+(?:\.\d+)?)\s*[%％]",
        text, re.I,
    ):
        if any(not (m.end() <= s or m.start() >= e) for s, e in consumed_spans):
            continue
        _assign(m.group(1), float(m.group(2)))
        consumed_spans.append(m.span())

    if used is None or remaining is None:
        unmatched: list[float] = []
        for m in PERCENT_RE.finditer(text):
            if any(not (m.end() <= s or m.start() >= e) for s, e in consumed_spans):
                continue
            unmatched.append(float(m.group(1)))
        for val in unmatched:
            if used is None and remaining is None:
                if re.search(r"remain|left|剩余|可用|available", text, re.I):
                    remaining = val
                else:
                    used = val
            elif used is None:
                used = val
            elif remaining is None:
                remaining = val

    if used is None and remaining is not None:
        used = 100.0 - remaining
    if remaining is None and used is not None:
        remaining = 100.0 - used
    if used is not None:
        used = min(100.0, max(0.0, round(used, 1)))
    if remaining is not None:
        remaining = min(100.0, max(0.0, round(remaining, 1)))
    return used, remaining


def _parse_text_quota_fields(text: str) -> dict[str, Any]:
    """解析单行文本中的百分比、进度条与 remaining/used/total 数值。"""
    low = text.lower()
    used_pct, remaining_pct = _percent_roles_from_text(text)
    if used_pct is None and remaining_pct is None:
        bar = BAR_RE.search(text)
        if bar:
            filled = sum(c in "█▓▪●■▰" for c in bar.group(0))
            ratio = round(100.0 * filled / max(1, len(bar.group(0))), 1)
            if re.search(r"remain|left|剩余|可用", low):
                remaining_pct = ratio
                used_pct = round(max(0.0, 100.0 - ratio), 1)
            else:
                used_pct = ratio
                remaining_pct = round(max(0.0, 100.0 - ratio), 1)

    used = remaining = total = None
    rem_m = re.search(r"(?:remaining|remain|left|剩余|余量)\s*[:：]?\s*([0-9][0-9,.]*)(?![0-9,.]|\s*[%％])", low)
    if rem_m:
        remaining = _num_value(rem_m.group(1))
    rem_after = re.search(r"([0-9][0-9,.]*)(?![0-9,.]|\s*[%％])\s*(?:credits?\s*)?(?:remaining|left|剩余)", low)
    if remaining is None and rem_after:
        remaining = _num_value(rem_after.group(1))
    used_m = re.search(r"(?:used|已用|已消耗)\s*[:：]?\s*([0-9][0-9,.]*)(?![0-9,.]|\s*[%％])", low)
    if used_m:
        used = _num_value(used_m.group(1))
    total_m = re.search(r"(?:total|limit|quota|总额|总量)\s*[:：]?\s*([0-9][0-9,.]*)(?![0-9,.]|\s*[%％])", low)
    if total_m:
        total = _num_value(total_m.group(1))
    of_m = re.search(
        r"([0-9][0-9,.]*)(?![0-9,.]|\s*[%％])\s*(?:[A-Za-z]+\s*)?(?:/|of)\s*(?:[A-Za-z]+\s*)?([0-9][0-9,.]*)(?![0-9,.]|\s*[%％])",
        low,
    )
    if of_m:
        if remaining is None:
            remaining = _num_value(of_m.group(1))
        if total is None:
            total = _num_value(of_m.group(2))
    total_after = re.search(r"([0-9][0-9,.]*)(?![0-9,.]|\s*[%％])\s*(?:credits?\s*)?total\b", low)
    if total is None and total_after:
        total = _num_value(total_after.group(1))
    used_after = re.search(r"([0-9][0-9,.]*)(?![0-9,.]|\s*[%％])\s*(?:credits?\s*)?used\b", low)
    if used is None and used_after:
        used = _num_value(used_after.group(1))
    if remaining is None and used is None and total is None:
        simple = re.search(r"[:：]\s*([0-9][0-9,.]*)(?![0-9,.A-Za-z]|\s*[%％])", text)
        if simple:
            remaining = _num_value(simple.group(1))

    if used_pct is None and remaining_pct is None:
        if total is not None and total > 0:
            if used is not None:
                used_pct = min(100.0, max(0.0, round(used * 100.0 / total, 1)))
            elif remaining is not None:
                used_pct = min(100.0, max(0.0, round((total - remaining) * 100.0 / total, 1)))
        elif used is not None and remaining is not None and used + remaining > 0:
            used_pct = min(100.0, max(0.0, round(used * 100.0 / (used + remaining), 1)))
        elif remaining is not None:
            used_pct = 0.0
        if used_pct is not None:
            remaining_pct = round(max(0.0, 100.0 - used_pct), 1)
    if used_pct is None:
        return {}
    if remaining_pct is None:
        remaining_pct = round(max(0.0, 100.0 - used_pct), 1)
    out: dict[str, Any] = {"used_pct": used_pct, "remaining_pct": remaining_pct}
    if used is not None:
        out["used"] = used
    if remaining is not None:
        out["remaining"] = remaining
    if total is not None:
        out["total"] = total
    if remaining is not None and total is not None:
        out["value_text"] = f"剩余 {_fmt_num(remaining)} / {_fmt_num(total)}"
    elif remaining is not None:
        out["value_text"] = f"剩余 {_fmt_num(remaining)}"
    elif used is not None and total is not None:
        out["value_text"] = f"已用 {_fmt_num(used)} / {_fmt_num(total)}"
    return out


def _normalize_quota_payload(value: Any, *, label: str, window: str) -> dict[str, Any] | None:
    """把 Teams Quota / AI Credits 等标量或对象统一为百分比与余量字段。"""
    if value is None:
        return None
    out: dict[str, Any] = {"label": label, "window": window}
    used = remaining = total = None
    used_pct = remaining_pct = None
    raw_label = label

    if isinstance(value, dict):
        raw_label = str(value.get("label") or value.get("name") or value.get("title") or label).strip() or label
        used_raw, _ = _first_item(value, (
            "used", "used_credits", "usedCredits", "used_amount", "usedAmount",
            "consumed", "spent", "usage", "current", "current_usage", "currentUsage",
        ))
        rem_raw, _ = _first_item(value, (
            "remaining", "remaining_credits", "remainingCredits", "remaining_amount",
            "remainingAmount", "remain", "left", "balance", "available",
        ))
        total_raw, _ = _first_item(value, (
            "total", "total_credits", "totalCredits", "limit", "quota", "allowance",
            "capacity", "max", "included", "allocated",
        ))
        used = _num_value(used_raw)
        remaining = _num_value(rem_raw)
        total = _num_value(total_raw)

        pct_raw, pct_key = _first_item(value, (
            "used_pct", "usedPct", "used_percent", "usedPercent", "percent_used",
            "percentUsed", "usage_pct", "usagePct", "utilization", "used_ratio", "usedRatio",
        ))
        if pct_raw is not None:
            used_pct = _pct_value(pct_raw, pct_key)
        rem_pct_raw, rem_pct_key = _first_item(value, (
            "remaining_pct", "remainingPct", "remaining_percent", "remainingPercent",
            "percent_remaining", "percentRemaining", "remaining_ratio", "remainingRatio",
        ))
        if rem_pct_raw is not None:
            remaining_pct = _pct_value(rem_pct_raw, rem_pct_key)
        for frac_key in ("used_fraction", "usedFraction", "usage_fraction"):
            if used_pct is None and value.get(frac_key) is not None:
                frac = _num_value(value.get(frac_key))
                if frac is not None:
                    used_pct = min(100.0, max(0.0, round(frac * 100.0, 1)))
        for frac_key in ("remaining_fraction", "remainingFraction", "remainingFraction"):
            if remaining_pct is None and value.get(frac_key) is not None:
                frac = _num_value(value.get(frac_key))
                if frac is not None:
                    remaining_pct = min(100.0, max(0.0, round(frac * 100.0, 1)))
    else:
        parsed_text = _parse_text_quota_fields(str(value))
        if not parsed_text:
            return None
        out.update(parsed_text)
        return out

    if used_pct is None and remaining_pct is not None:
        used_pct = round(max(0.0, 100.0 - remaining_pct), 1)
    if remaining_pct is None and used_pct is not None:
        remaining_pct = round(max(0.0, 100.0 - used_pct), 1)
    if used_pct is None and remaining_pct is None:
        if total is not None and total > 0:
            if used is not None:
                used_pct = min(100.0, max(0.0, round(used * 100.0 / total, 1)))
            elif remaining is not None:
                used_pct = min(100.0, max(0.0, round((total - remaining) * 100.0 / total, 1)))
        elif used is not None and remaining is not None and used + remaining > 0:
            used_pct = min(100.0, max(0.0, round(used * 100.0 / (used + remaining), 1)))
        elif remaining is not None and used is None:
            # 仅有余额没有总量时按全额余量展示，避免误判为已用 100%。
            used_pct = 0.0
        if used_pct is not None:
            remaining_pct = round(max(0.0, 100.0 - used_pct), 1)

    if used_pct is None:
        return None

    out["label"] = raw_label
    out["used_pct"] = used_pct
    out["remaining_pct"] = remaining_pct if remaining_pct is not None else round(max(0.0, 100.0 - used_pct), 1)
    if used is not None:
        out["used"] = used
    if remaining is not None:
        out["remaining"] = remaining
    if total is not None:
        out["total"] = total
    if remaining is not None and total is not None:
        out["value_text"] = f"剩余 {_fmt_num(remaining)} / {_fmt_num(total)}"
    elif remaining is not None:
        out["value_text"] = f"剩余 {_fmt_num(remaining)}"
    elif used is not None and total is not None:
        out["value_text"] = f"已用 {_fmt_num(used)} / {_fmt_num(total)}"
    if isinstance(value, dict):
        reset = value.get("reset_at") or value.get("reset_time") or value.get("resetAt") or value.get("resetTime")
        if isinstance(reset, str) and reset and not reset.startswith("1970-01-01"):
            out["reset_at_iso"] = reset
            out["reset_at"] = reset
        elif type(reset) in (int, float) and reset > 0:
            out["reset_at"] = reset
        if value.get("reset_text"):
            out["reset_text"] = str(value["reset_text"])
    return out


def _quota_window_row(quota: dict[str, Any], *, label: str | None = None, window: str | None = None) -> dict[str, Any]:
    row = {
        "label": label or str(quota.get("label") or "配额"),
        "window": window or str(quota.get("window") or "workspace_pool"),
        "used_pct": quota.get("used_pct", 0.0),
        "remaining_pct": quota.get("remaining_pct", 100.0 - float(quota.get("used_pct") or 0.0)),
    }
    for key in ("used", "remaining", "total", "value_text", "reset_at", "reset_at_iso", "reset_text"):
        if quota.get(key) is not None:
            row[key] = quota[key]
    return row


def _append_window(windows: list[dict[str, Any]], row: dict[str, Any] | None) -> None:
    if not isinstance(row, dict):
        return
    if type(row.get("used_pct")) not in (int, float):
        return
    if not 0 <= float(row["used_pct"]) <= 100:
        return
    key = (str(row.get("window") or ""), str(row.get("label") or ""))
    for existing in windows:
        if (str(existing.get("window") or ""), str(existing.get("label") or "")) == key:
            # 已有同窗口行时补齐缺失的余量/文本字段，不重复追加。
            for extra_key in ("remaining_pct", "value_text", "used", "remaining", "total", "reset_at", "reset_at_iso"):
                if existing.get(extra_key) is None and row.get(extra_key) is not None:
                    existing[extra_key] = row[extra_key]
            return
    if "remaining_pct" not in row:
        row["remaining_pct"] = round(max(0.0, 100.0 - float(row["used_pct"])), 1)
    windows.append(row)


def _extract_reset_from_dict(obj: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key in ("reset_at", "reset_time", "resetAt", "resetTime"):
        if obj.get(key):
            val = obj[key]
            if isinstance(val, str) and val.startswith("1970-01-01"):
                continue
            if isinstance(val, str):
                out["reset_at_iso"] = val
                out["reset_at"] = val
            elif type(val) in (int, float) and val > 0:
                out["reset_at"] = val
            break
    if obj.get("reset_text"):
        out["reset_text"] = str(obj["reset_text"])
    return out


def _markdown_table_rows(lines: list[str]) -> list[tuple[list[str], list[str]]]:
    """返回 (表头单元格, 数据单元格) 列表，兼容无表头表格。"""
    rows: list[tuple[list[str], list[str]]] = []
    header: list[str] = []
    for raw in lines:
        line = raw.strip()
        if not line.startswith("|") and line.count("|") < 2:
            continue
        cells = [re.sub(r"\s+", " ", c).strip() for c in line.strip("|").split("|")]
        if all(re.fullmatch(r":?-{2,}:?", c or "") for c in cells):
            continue
        if not header:
            header = cells
            continue
        rows.append((header, cells))
    return rows


def _parse_markdown_metric_line(line: str, label: str, window: str) -> dict[str, Any] | None:
    """解析单行 Markdown 中的百分比/进度条/数值指标。"""
    parsed = _parse_text_quota_fields(line)
    if not parsed:
        return None
    quota: dict[str, Any] = {"label": label, "window": window, **parsed}
    return quota


def parse_agy_acp_usage_markdown(markdown_text: str) -> dict[str, Any]:
    """解析新版 ACP 内 /usage 返回的 Markdown（表格/列表/标题/键值行）。"""
    raw = ANSI_ESCAPE_RE.sub("", str(markdown_text or ""))
    lines = raw.splitlines()
    tier_info = classify_agy_account_tier(None, None, raw)
    tier = tier_info["tier"]
    plan_name = tier_info["plan_name"]

    # 显式 Plan/Tier 行优先修正套餐名
    for line in lines:
        plain = _clean_plan_text(line)
        m = re.search(r"(?:^|\b)(?:plan|tier|subscription|套餐|订阅|方案)\s*[:：\-]\s*(.+)$", plain, re.I)
        if m:
            candidate = _clean_plan_text(m.group(1))
            if candidate:
                tier_info = classify_agy_account_tier(candidate, None, raw)
                tier, plan_name = tier_info["tier"], tier_info["plan_name"]
                break
        if line.lstrip().startswith("#"):
            heading = _clean_plan_text(line)
            if heading and re.search(r"workspace|enterprise|team\s*(?:standard|premium)|ultra|ai\s+pro|personal|gemini", heading, re.I):
                candidate_info = classify_agy_account_tier(heading, None, raw)
                if candidate_info["tier"] != "personal" or candidate_info["plan_name"]:
                    tier_info = candidate_info
                    tier, plan_name = tier_info["tier"], tier_info["plan_name"]

    windows: list[dict[str, Any]] = []
    summary_lines: list[str] = []
    teams_quota: dict[str, Any] | None = None
    ai_credits: dict[str, Any] | None = None
    credits_val: str | None = None
    pending_label = ""
    pending_window = ""

    def _consume_line(line: str, label_hint: str = "", window_hint: str = "") -> None:
        nonlocal teams_quota, ai_credits, credits_val, pending_label, pending_window
        text = line.strip()
        if not text:
            return
        plain = _clean_plan_text(text)
        low = plain.lower()
        is_teams = bool(TEAMS_QUOTA_RE.search(plain))
        is_ai = bool(AI_CREDITS_RE.search(plain))
        kind = _window_kind(plain)
        if is_teams:
            label = "Teams Quota"
            window = "teams_quota"
        elif is_ai:
            label = "Workspace AI Credits" if "workspace" in low else "AI Credits"
            window = "ai_credits"
        elif kind:
            label = label_hint or re.sub(r"[:：]?\s*\d.*$", "", plain).strip(" -:：|") or plain[:80]
            window = kind
        elif label_hint and (PERCENT_RE.search(plain) or BAR_RE.search(plain) or re.search(r"\d", plain)):
            label = label_hint
            window = window_hint or ""
        else:
            if _window_kind(plain):
                pending_label, pending_window = plain[:80], _window_kind(plain)
            return

        if is_ai:
            # 先尝试旧式 "AI Credits: 88"
            legacy = re.search(r"ai\s*credits?\s*[:：]\s*([0-9][0-9,.]*)", plain, re.I)
            if legacy and not PERCENT_RE.search(plain) and not re.search(r"remain|used|total|/|of", low):
                credits_val = credits_val or legacy.group(1)
            normalized = _normalize_quota_payload(plain, label=label, window=window)
            if normalized is None:
                normalized = _parse_markdown_metric_line(plain, label, window)
            if normalized:
                ai_credits = normalized
                if not credits_val:
                    rem = normalized.get("remaining")
                    credits_val = _fmt_num(rem) if rem is not None else str(normalized.get("used_pct"))
                _append_window(windows, _quota_window_row(normalized, label=normalized.get("label") or label, window="ai_credits"))
            elif not re.search(r"\d", plain):
                pending_label, pending_window = label, window
            return

        if is_teams:
            normalized = _normalize_quota_payload(plain, label=label, window=window)
            if normalized is None:
                normalized = _parse_markdown_metric_line(plain, label, window)
            if normalized:
                teams_quota = normalized
                _append_window(windows, _quota_window_row(normalized, label=normalized.get("label") or label, window="teams_quota"))
            elif not re.search(r"\d", plain):
                pending_label, pending_window = label, window
            return

        metric = PERCENT_RE.search(plain) or BAR_RE.search(plain)
        if not metric and not re.search(r"\d", plain):
            return
        if not window:
            return
        quota = _parse_markdown_metric_line(plain, label, window)
        if quota:
            _append_window(windows, _quota_window_row(quota, label=label, window=window))
            if window == "teams_quota" and teams_quota is None:
                teams_quota = {**quota, "label": "Teams Quota", "window": "teams_quota"}
            elif window == "ai_credits" and ai_credits is None:
                ai_credits = {**quota, "label": label, "window": "ai_credits"}
                if not credits_val:
                    rem = quota.get("remaining")
                    credits_val = _fmt_num(rem) if rem is not None else str(quota.get("used_pct"))

    # 表格行按表头列名拼接后交给统一指标解析
    table_lines = {id(line) for line in lines}
    header_cells: list[str] = []
    for raw_line in lines:
        stripped = raw_line.strip()
        if stripped.startswith("|") or stripped.count("|") >= 2:
            if all(re.fullmatch(r":?-{2,}:?", c.strip()) for c in stripped.strip("|").split("|")):
                table_lines.discard(id(raw_line))
                continue
            cells = [re.sub(r"\s+", " ", c).strip() for c in stripped.strip("|").split("|")]
            if not header_cells:
                header_cells = cells
                table_lines.discard(id(raw_line))
                continue
            parts: list[str] = []
            for idx, cell in enumerate(cells):
                if not cell:
                    continue
                head = header_cells[idx] if idx < len(header_cells) else ""
                parts.append(f"{head}: {cell}" if head and head.lower() != cell.lower() else cell)
            joined = " | ".join(parts)
            first = cells[0] if cells else ""
            label_hint = ""
            window_hint = ""
            low_join = joined.lower()
            if TEAMS_QUOTA_RE.search(joined):
                label_hint, window_hint = "Teams Quota", "teams_quota"
            elif AI_CREDITS_RE.search(joined):
                label_hint, window_hint = ("Workspace AI Credits" if "workspace" in low_join else "AI Credits"), "ai_credits"
            elif _window_kind(joined):
                window_hint = _window_kind(joined)
                label_hint = first or joined[:80]
            if label_hint:
                _consume_line(joined, label_hint, window_hint)
            table_lines.discard(id(raw_line))
        else:
            header_cells = []

    for raw_line in lines:
        if id(raw_line) not in table_lines:
            continue
        line = raw_line.strip()
        if not line:
            continue
        # 表格分隔行跳过
        if re.fullmatch(r"[\s|:\-]+", line):
            continue
        plain = _clean_plan_text(line)
        if not plain:
            continue
        # 重置行挂到最近窗口
        reset = re.search(r"(?:resets?|刷新|重置)\s*[:：]?\s*(.+)$", plain, re.I)
        if reset and windows and not (TEAMS_QUOTA_RE.search(plain) or AI_CREDITS_RE.search(plain) or _window_kind(plain)):
            windows[-1]["reset_text"] = reset.group(1).strip()
            continue
        before = len(windows)
        _consume_line(line, pending_label, pending_window)
        if len(windows) > before and pending_label:
            pending_label, pending_window = "", ""
        low = plain.lower()
        if any(k in low for k in (
            "gemini", "claude", "gpt", "quota", "limit", "reset", "credit",
            "weekly", "hour", "team", "workspace", "plan", "tier", "%",
        )):
            if len(plain) <= 140 and plain not in summary_lines:
                summary_lines.append(plain)

    has_time_window = any(str(w.get("window") or "") in ("5h", "weekly") for w in windows)
    bucketless = bool(
        not has_time_window and (
            teams_quota or (ai_credits and tier in ("workspace", "enterprise"))
        )
    )
    if not credits_val and ai_credits:
        rem = ai_credits.get("remaining")
        credits_val = _fmt_num(rem) if rem is not None else None

    return {
        "ok": bool(windows or credits_val or teams_quota or ai_credits),
        "windows": windows,
        "credits": credits_val,
        "summary": " / ".join(summary_lines[:3]) if summary_lines else "",
        "tier": tier,
        "plan_name": plan_name,
        "teams_quota": teams_quota,
        "ai_credits": ai_credits,
        "bucketless": bucketless,
    }


def parse_agy_usage_output(raw_text: str) -> dict[str, Any]:
    """Extract structured quota windows and readable summary lines from AGY /usage output.

    同时兼容 agy usage --json（1.5.22+，含无固定时间窗 bucketless summary）与
    新版 ACP /usage Markdown 文本；返回结构向后兼容 ok/windows/credits/summary，
    并补充 tier/plan_name/teams_quota/ai_credits/bucketless。
    """
    windows: list[dict[str, Any]] = []
    credits_val: str | None = None
    summary_lines: list[str] = []
    teams_quota: dict[str, Any] | None = None
    ai_credits: dict[str, Any] | None = None
    bucketless = False
    tier = "personal"
    plan_name = ""
    json_text_for_tier = ""
    response_text = ""

    # Try JSON envelope first (from agy -p /usage --output-format json or agy usage --json)
    stripped = (raw_text or "").strip()
    if stripped.startswith("{"):
        try:
            obj = json.loads(stripped)
            if isinstance(obj, dict):
                status = str(obj.get("status") or "").upper()
                if status == "ERROR" or obj.get("error"):
                    err = str(obj.get("error") or obj.get("message") or status)
                    if _AGY_AUTH_ERROR_RE.search(err):
                        return {"ok": False, "auth_required": True, "error": "Antigravity CLI 尚未完成登录授权"}
                    return {"ok": False, "error": "Antigravity CLI 返回查询错误"}
                command = obj.get("command") if isinstance(obj.get("command"), dict) else {}
                data = command.get("data") if isinstance(command.get("data"), dict) else {}
                if not data and isinstance(obj.get("data"), dict):
                    data = obj["data"]
                json_text_for_tier = json.dumps(obj, ensure_ascii=False)
                tier_info = classify_agy_account_tier(None, obj, json_text_for_tier)
                tier, plan_name = tier_info["tier"], tier_info["plan_name"]
                groups = data.get("groups") or obj.get("groups") or []
                has_time_bucket = False
                for group in groups if isinstance(groups, list) else []:
                    if not isinstance(group, dict):
                        continue
                    for bucket in group.get("buckets", []):
                        if isinstance(bucket, dict) and (row := _bucket_row(str(group.get("name", "")), bucket)):
                            row_key = str(row.get("label") or "") + " " + str(row.get("window") or "")
                            if TEAMS_QUOTA_RE.search(row_key):
                                row["window"] = "teams_quota"
                                row["label"] = "Teams Quota"
                                teams_quota = _normalize_quota_payload(bucket, label="Teams Quota", window="teams_quota")
                                if teams_quota:
                                    row["used_pct"] = teams_quota.get("used_pct", row.get("used_pct"))
                                    row["remaining_pct"] = teams_quota.get("remaining_pct", row.get("remaining_pct"))
                                    for extra_key in ("used", "remaining", "total", "value_text"):
                                        if teams_quota.get(extra_key) is not None:
                                            row[extra_key] = teams_quota[extra_key]
                            elif AI_CREDITS_RE.search(row_key):
                                row["window"] = "ai_credits"
                                row["label"] = "Workspace AI Credits" if "workspace" in row_key.lower() else "AI Credits"
                                ai_credits = _normalize_quota_payload(
                                    bucket, label=row["label"], window="ai_credits",
                                )
                                if ai_credits:
                                    row["used_pct"] = ai_credits.get("used_pct", row.get("used_pct"))
                                    row["remaining_pct"] = ai_credits.get("remaining_pct", row.get("remaining_pct"))
                                    for extra_key in ("used", "remaining", "total", "value_text"):
                                        if ai_credits.get(extra_key) is not None:
                                            row[extra_key] = ai_credits[extra_key]
                            if row.get("remaining_pct") is None and type(row.get("used_pct")) in (int, float):
                                row["remaining_pct"] = round(max(0.0, 100.0 - float(row["used_pct"])), 1)
                            _append_window(windows, row)
                            if row.get("window") in ("5h", "weekly"):
                                has_time_bucket = True

                # 兼容 1.5.22+ bucketless summary / Teams Quota / Workspace AI Credits 顶层字段
                scope_dicts = [data, obj]
                if isinstance(command, dict):
                    scope_dicts.append(command)
                for source in list(scope_dicts):
                    if not isinstance(source, dict):
                        continue
                    for nested_key in ("usage", "quota", "result", "workspace"):
                        nested = source.get(nested_key)
                        if isinstance(nested, dict) and nested not in scope_dicts:
                            scope_dicts.append(nested)
                for scope in scope_dicts:
                    if not isinstance(scope, dict):
                        continue
                    if teams_quota is None:
                        for key in ("teams_quota", "teamsQuota", "teams_quota_summary", "workspace_quota"):
                            if scope.get(key) is not None:
                                teams_quota = _normalize_quota_payload(scope[key], label="Teams Quota", window="teams_quota")
                                if teams_quota:
                                    break
                    if ai_credits is None:
                        for key in ("workspace_ai_credits", "workspaceAiCredits", "ai_credits", "aiCredits",
                                    "workspace_credits", "workspaceCredits", "credit_balance", "credits"):
                            if scope.get(key) is not None:
                                ai_credits = _normalize_quota_payload(
                                    scope[key], label="Workspace AI Credits", window="ai_credits",
                                )
                                if ai_credits:
                                    break
                    if not credits_val:
                        for key in ("credits", "credit_balance", "creditBalance"):
                            val = scope.get(key)
                            if isinstance(val, (str, int, float)) and not isinstance(val, bool):
                                num = _num_value(val)
                                if num is not None:
                                    credits_val = _fmt_num(num)
                                    break
                    if scope.get("bucketless") is True:
                        bucketless = True
                    summary_obj = scope.get("summary")
                    if summary_obj is not None and teams_quota is None and not has_time_bucket:
                        label = "Workspace Teams Quota" if tier in ("workspace", "enterprise") else "Quota Summary"
                        normalized = _normalize_quota_payload(summary_obj, label=label, window="workspace_pool")
                        if normalized:
                            _append_window(windows, _quota_window_row(
                                normalized, label=normalized.get("label") or label, window="workspace_pool",
                            ))
                    # 顶层 remaining/used/total 且没有任何固定时间窗桶 → bucketless summary
                    if not has_time_bucket and teams_quota is None:
                        top_remaining = scope.get("remaining")
                        top_used = scope.get("used")
                        top_total = scope.get("total") or scope.get("limit")
                        if top_remaining is not None or top_used is not None:
                            payload = {
                                "remaining": top_remaining, "used": top_used,
                                "total": top_total,
                                "used_pct": scope.get("used_pct") or scope.get("used_percent"),
                                "remaining_pct": scope.get("remaining_pct") or scope.get("remaining_percent"),
                            }
                            label = "Workspace Teams Quota" if tier in ("workspace", "enterprise") else "Quota Summary"
                            normalized = _normalize_quota_payload(payload, label=label, window="workspace_pool")
                            if normalized:
                                _append_window(windows, _quota_window_row(
                                    normalized, label=normalized.get("label") or label, window="workspace_pool",
                                ))

                if teams_quota:
                    _append_window(windows, _quota_window_row(teams_quota, label="Teams Quota", window="teams_quota"))
                if ai_credits:
                    _append_window(windows, _quota_window_row(
                        ai_credits, label=ai_credits.get("label") or "Workspace AI Credits", window="ai_credits",
                    ))
                    if not credits_val:
                        rem = ai_credits.get("remaining")
                        credits_val = _fmt_num(rem) if rem is not None else str(ai_credits.get("used_pct"))
                has_time_window = any(str(w.get("window") or "") in ("5h", "weekly") for w in windows)
                if not has_time_window and (
                    teams_quota or bucketless
                    or (ai_credits and tier in ("workspace", "enterprise"))
                    or any(str(w.get("window") or "") in ("workspace_pool", "teams_quota", "ai_credits") for w in windows)
                ):
                    bucketless = True
                response_text = str(obj.get("response") or "")
                raw_text = response_text
        except (ValueError, TypeError, AttributeError):
            if raw_text == stripped or raw_text.strip() == stripped:
                return {"ok": False, "error": "Antigravity CLI 输出不是有效的额度 JSON"}

    # 新版 ACP /usage Markdown 文本解析（与普通文本/TUI 回退无缝衔接）
    json_window_kinds = {str(w.get("window") or "") for w in windows}
    looks_markdown = bool(
        raw_text and (
            re.search(r"(?m)^\s*(?:#|\||[-*]\s|\d+\.\s)|\*\*|`", raw_text)
            or TEAMS_QUOTA_RE.search(raw_text)
            or AI_CREDITS_RE.search(raw_text)
            or re.search(r"(?i)\b(?:plan|tier|subscription)\s*[:：]", raw_text)
        )
    )
    if raw_text and looks_markdown:
        md_parsed = parse_agy_acp_usage_markdown(raw_text)
        for row in md_parsed.get("windows") or []:
            row_kind = str(row.get("window") or "")
            # JSON 已解析出同类固定时间窗时，不再用 response 摘要重复追加。
            if json_window_kinds and row_kind in json_window_kinds:
                continue
            _append_window(windows, row)
        if md_parsed.get("teams_quota") and teams_quota is None:
            teams_quota = md_parsed["teams_quota"]
        if md_parsed.get("ai_credits") and ai_credits is None:
            ai_credits = md_parsed["ai_credits"]
        if md_parsed.get("credits") and not credits_val:
            credits_val = str(md_parsed["credits"])
        if md_parsed.get("bucketless"):
            bucketless = True
        if md_parsed.get("summary"):
            summary_lines.extend(
                part.strip() for part in str(md_parsed["summary"]).split(" / ") if part.strip()
            )
        if md_parsed.get("tier") and md_parsed.get("tier") != "personal":
            tier = md_parsed["tier"]
        if md_parsed.get("plan_name") and not plan_name:
            plan_name = md_parsed["plan_name"]

    cleaned = _clean_tui_text(raw_text)
    low = cleaned.lower()
    if "authentication required" in low or "authentication failed" in low or "sign in with google" in low:
        return {"ok": False, "auth_required": True, "error": "Antigravity CLI 尚未登录，请先点击「一键登录」完成授权"}

    structured = bool(windows)
    pending_label = ""
    for ln in cleaned.splitlines():
        low_ln = ln.lower()
        # Extract credits if mentioned
        m_cred = re.search(r"(?:credits?|点数|余额)\s*[:：]?\s*([0-9][0-9,.]*)", ln, re.IGNORECASE)
        if m_cred and not credits_val:
            credits_val = m_cred.group(1)

        pct = PERCENT_RE.search(ln)
        bar = BAR_RE.search(ln)
        metric = bar or pct
        if not structured and metric:
            label = ln[:metric.start()].strip(" -|:：[/") or pending_label
            kind = _window_kind(label)
            remaining = bool(re.search(r"remain|left|剩余|可用", label + ' ' + ln, re.I))
            if not kind and remaining and re.fullmatch(r"[\w ./()+-]+", label) and not m_cred:
                kind = 'model'
            if label and kind:
                value = float(pct[1]) if pct else 100 * sum(c in '█▓▪●■▰' for c in bar[0]) / len(bar[0])
                if 0 <= value <= 100:
                    used = 100 - value if remaining or (bar and not pct and not re.search('used|已用', label + ln, re.I)) else value
                    row = {"label": label, "window": kind, "used_pct": round(used, 1)}
                    _append_window(windows, row)
        reset = re.search(r'(?:resets?|刷新|重置)\s*[:：]?\s*(.+)', ln, re.I)
        if not structured and windows and reset and (metric or reset.start() == 0):
            windows[-1]['reset_text'] = reset[1].strip()
        pending_label = ln if not metric and _window_kind(ln) else ""

        if any(k in low_ln for k in ("gemini", "claude", "gpt", "quota", "limit", "reset", "credit", "weekly", "hour", "%")):
            if len(ln) <= 120 and ln not in summary_lines:
                summary_lines.append(ln)

    if not tier or (tier == "personal" and not plan_name):
        tier_info = classify_agy_account_tier(plan_name or None, None, json_text_for_tier or raw_text)
        if tier_info["tier"] != "personal" or tier_info["plan_name"]:
            tier, plan_name = tier_info["tier"], tier_info["plan_name"]
        else:
            tier = tier_info["tier"]

    if not credits_val and ai_credits:
        rem = ai_credits.get("remaining")
        credits_val = _fmt_num(rem) if rem is not None else None

    return {
        "ok": bool(windows or credits_val or teams_quota or ai_credits),
        "windows": windows,
        "credits": credits_val,
        "summary": " / ".join(summary_lines[:3]) if summary_lines else "",
        "tier": tier,
        "plan_name": plan_name,
        "teams_quota": teams_quota,
        "ai_credits": ai_credits,
        "bucketless": bool(bucketless),
    }


def valid_agy_model(model):
    value = model.strip() if isinstance(model, str) else ''
    return value if re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', value) else None


# ---------------- AGY 模型校验与安全回退（relay_routes / relay_engine 共享） ----------------

# 内部占位模型 ID 前缀（大小写不敏感）：历史遗留的 MODEL_PLACEHOLDER_* 不是合法 AGY 模型。
_PLACEHOLDER_MODEL_PREFIX = 'model_placeholder_'

# AGY 模型自带思考档位后缀：gemini-4-neon-xhigh 这类模型名已内嵌思考深度，
# 再叠加 effort 档位属冗余配置，需要清空。
_THOUGHT_SUFFIX_RE = re.compile(r'-(?:minimal|low|medium|high|xhigh|max|ultra)$', re.IGNORECASE)


def is_placeholder_agy_model(model: str) -> bool:
    """识别内部占位模型 ID（MODEL_PLACEHOLDER_* 开头，大小写不敏感）。"""
    return str(model or '').strip().lower().startswith(_PLACEHOLDER_MODEL_PREFIX)


def agy_model_has_thought_suffix(model: str) -> bool:
    """判断 AGY 模型是否已自带思考档位（后缀命中或 orchestrator 融合模型）。"""
    value = str(model or '').strip()
    if not value:
        return False
    if 'orchestrator' in value.lower():
        # orchestrator 融合模型自身已内嵌路由与思考档位，不需要额外 effort。
        return True
    return bool(_THOUGHT_SUFFIX_RE.search(value))


def _agy_discovered_models(db: Any) -> list[str]:
    """读取激活账号作用域与全局的 agy_last_discovered_models 原始缓存（过滤占位符）。

    与 list_known_agy_models 的区别：不并入出厂预设，仅反映真实探测到的模型清单，
    供回退判定区分「从未探测过」与「清单里只有预设」两种场景。
    真实 hub.db 里该缓存可能是对象数组（[{"id": "gemini-4-neon-high", ...}]），
    也可能是纯字符串数组，两种形态都兼容。
    """
    found: list[str] = []
    seen: set[str] = set()
    get_setting = getattr(db, 'get_setting', None) if db is not None else None
    if not callable(get_setting):
        return found
    try:
        account = ea.active(db, 'agy')
    except Exception:
        account = ea.DEFAULT
    scoped_key = ea.scoped('agy_last_discovered_models', account)
    keys = [scoped_key] if scoped_key != 'agy_last_discovered_models' else []
    keys.append('agy_last_discovered_models')
    for key in keys:
        try:
            cached = get_setting(key, [])
        except TypeError:
            # 个别轻量 db 实现不支持 default 参数，退化为单参调用。
            try:
                cached = get_setting(key)
            except Exception:
                cached = []
        except Exception:
            cached = []
        if isinstance(cached, (list, tuple)):
            for item in cached:
                # 对象数组形态取 id 字段，字符串形态直接使用。
                raw_id = item.get('id') if isinstance(item, dict) else item
                mid = valid_agy_model(raw_id)
                if mid and not is_placeholder_agy_model(mid) and mid not in seen:
                    seen.add(mid)
                    found.append(mid)
    return found


def list_known_agy_models(db: Any) -> list[str]:
    """汇总当前可用的 AGY 模型清单：激活账号作用域与全局已发现缓存 + 出厂预设。

    - 读取 agy_last_discovered_models（先账号作用域键，再全局键，双缓存合并）；
    - 合并 ENGINE_SPECS['agy']['preset_models'] 中非空且格式合法的模型 ID；
    - 过滤占位符与非法 ID，去重保序返回；db 为 None 或缺 get_setting 时仅返回预设。
    """
    known: list[str] = []
    seen: set[str] = set()

    def _push(raw: Any) -> None:
        mid = valid_agy_model(raw)
        if mid and not is_placeholder_agy_model(mid) and mid not in seen:
            seen.add(mid)
            known.append(mid)

    for mid in _agy_discovered_models(db):
        _push(mid)
    for preset in (ENGINE_SPECS.get('agy') or {}).get('preset_models') or []:
        if isinstance(preset, dict):
            _push(preset.get('id'))
    return known


def resolve_safe_model_choice(db: Any, engine: str, model: str, effort: str = '') -> tuple[str, str, bool]:
    """清洗接力继承的 AGY 模型与思考档位，返回 (safe_model, safe_effort, changed)。

    - 非 agy 引擎原样放行；
    - agy 引擎：占位模型（MODEL_PLACEHOLDER_*）或已发现缓存非空时不在已知集合中的
      失效模型，按「ui_prefs.last_model > 已知列表首项 > 空串（CLI 默认）」回退；
    - 最终模型自带思考档位后缀（或发生占位符回退）时清空冗余 effort，避免出现
      MODEL_PLACEHOLDER_M26+xhigh 回退到 gemini-4-neon-xhigh 后仍残留多余档位。
    """
    clean_model = str(model or '').strip()
    clean_effort = str(effort or '').strip()
    if str(engine or '').strip().lower() != 'agy':
        return clean_model, clean_effort, False

    try:
        known = list_known_agy_models(db)
    except Exception:
        known = []
    try:
        discovered = _agy_discovered_models(db)
    except Exception:
        discovered = []
    # 已发现缓存为空说明从未探测过模型清单，此时只拦截占位符，
    # 避免误杀用户手工填写的自定义模型；缓存非空则模型必须在已知集合中。
    invalid = is_placeholder_agy_model(clean_model) or (
        bool(clean_model) and bool(discovered) and clean_model not in known)

    fallback = False
    if invalid:
        fallback = True
        chosen = ''
        # 回退①：ui_prefs.last_model（非空、非占位符、已知列表非空时须在列表内、
        # last_engine 存在时须为 agy）。
        prefs = {}
        try:
            get_setting = getattr(db, 'get_setting', None)
            if callable(get_setting):
                prefs = get_setting('ui_prefs') or {}
        except Exception:
            prefs = {}
        if isinstance(prefs, dict):
            last_engine = str(prefs.get('last_engine') or '').strip().lower()
            last_model = str(prefs.get('last_model') or '').strip()
            engine_ok = not last_engine or last_engine == 'agy'
            known_ok = not known or last_model in known
            if last_model and not is_placeholder_agy_model(last_model) and engine_ok and known_ok \
                    and valid_agy_model(last_model):
                chosen = last_model
        # 回退②：已知列表首个合法模型；回退③：仍无效则空串交由 AGY CLI 默认。
        if not chosen:
            chosen = known[0] if known else ''
        clean_model = chosen
    # 模型自带思考档位，或发生过占位符回退时，effort 属冗余/脏值，统一清空。
    if agy_model_has_thought_suffix(clean_model) or (fallback and is_placeholder_agy_model(str(model or '').strip())):
        clean_effort = ''
    changed = clean_model != str(model or '').strip() or clean_effort != str(effort or '').strip()
    return clean_model, clean_effort, changed


def _agy_binary() -> str:
    """统一解析 AGY 可执行文件，确保原生子命令与旧版回退使用同一二进制。"""
    return cli_platform.resolve_cli_binary(ENGINE_SPECS['agy']['binary']) or ENGINE_SPECS['agy']['binary']


def _agy_native_command() -> list[str]:
    """原生轻量查额命令：不创建会话，也不携带模型参数。"""
    return [_agy_binary(), *AGY_NATIVE_USAGE_COMMAND]


def _agy_legacy_command(model) -> list[str]:
    """旧版 CLI 不支持 usage 子命令时使用的非交互查额命令。"""
    flags = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '16s']
    return [_agy_binary(), *flags, *(['--model', model] if model else [])]


def _agy_command(model, *, headless):
    # 保留旧函数名供伪终端与历史调用方使用；实际 headless 优先走 _agy_native_command。
    flags = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '10s'] if headless else []
    return [_agy_binary(), *flags, *(['--model', model] if model else [])]


def _load_agy_json(raw_text: str) -> dict[str, Any] | None:
    """尽量从 CLI 输出中提取 JSON 信封；无法解析时返回 None。"""
    text = (raw_text or '').strip()
    if not text:
        return None
    decoder = json.JSONDecoder()
    for match in re.finditer(r'\{', text):
        try:
            value, _ = decoder.raw_decode(text[match.start():])
        except (ValueError, TypeError):
            continue
        if isinstance(value, dict):
            return value
    return None


def _agy_unsupported_output(raw_text: str) -> bool:
    return bool(_UNSUPPORTED_CLI_RE.search(raw_text or ''))


def _agy_explicit_error(raw_text: str, parsed: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """识别鉴权、限流和服务错误，避免失败后再次启动 PTY 进程。"""
    parsed = parsed or {}
    if parsed.get('auth_required'):
        return dict(parsed, ok=False)
    obj = _load_agy_json(raw_text)
    if isinstance(obj, dict):
        if str(obj.get('status') or '').upper() == 'ERROR' or obj.get('error'):
            err = str(obj.get('error') or obj.get('message') or obj.get('status') or '')
            if _AGY_AUTH_ERROR_RE.search(err):
                return {"ok": False, "auth_required": True, "error": "Antigravity CLI 尚未完成登录授权"}
            return {"ok": False, "error": "Antigravity CLI 返回查询错误"}
        # 合法 JSON 中的 response 可能描述额度或限流策略，不能把正文当错误。
        return None
    if _AGY_AUTH_ERROR_RE.search(raw_text or ''):
        return {"ok": False, "auth_required": True, "error": "Antigravity CLI 尚未完成登录授权"}
    if _AGY_UPSTREAM_ERROR_RE.search(raw_text or ''):
        return {"ok": False, "error": "Antigravity CLI 查询服务暂时不可用"}
    return None


def _should_fallback_to_pty(raw_text: str, parsed: dict[str, Any], json_obj: dict[str, Any] | None) -> bool:
    """仅命令退出后仍无可用 JSON 结果时允许回退伪终端。"""
    if json_obj is not None or parsed.get('auth_required'):
        return False
    # 明确的鉴权、限流或服务错误绝不二次起进程；仅格式损坏允许旧版 PTY 兼容。
    if parsed.get('error') and parsed.get('error') != 'Antigravity CLI 输出不是有效的额度 JSON':
        return False
    return not parsed.get('ok')


_inflight = {}
_agy_semaphores: dict[asyncio.AbstractEventLoop, asyncio.Semaphore] = {}


def _agy_probe_semaphore() -> asyncio.Semaphore:
    """每个事件循环独立维护最多两个 AGY 冷启动探测名额。"""
    loop = asyncio.get_running_loop()
    semaphore = _agy_semaphores.get(loop)
    if semaphore is None:
        semaphore = asyncio.Semaphore(AGY_MAX_CONCURRENT_PROBES)
        _agy_semaphores[loop] = semaphore
    return semaphore


def _probe_exit_id(db=None, exit_id: str = '') -> str:
    """绑定渠道时优先使用渠道有效出口，无绑定回退 AGY 默认出口。"""
    chosen = str(exit_id or '').strip()
    if not chosen and db is not None:
        try:
            from . import gateway_bridge as gb
            if gb.binding(db, 'agy'):
                chosen = gb.effective_exit(db, 'agy')
        except Exception:
            chosen = ''
    return chosen or ENGINE_SPECS['agy']['default_exit']


async def _probe_limited(exit_router, home, model, *, exit_id: str) -> dict[str, Any]:
    """在事件循环级信号量内执行探测，限制同时冷启动的 AGY 子进程数。"""
    async with _agy_probe_semaphore():
        try:
            coro = _probe(exit_router, home, model, exit_id=exit_id)
        except TypeError:
            # 兼容历史测试及第三方注入的旧签名探测器。
            coro = _probe(exit_router, home, model)
        return await coro


async def probe_agy_quota_interactive(exit_router: LocalExitProxyRouter, home: Path, model: str | None = None,
                                      *, db=None, exit_id: str = '') -> dict[str, Any]:
    resolved_exit = _probe_exit_id(db=db, exit_id=exit_id)
    # 额度属于账号而非模型；同账号不同模型查询必须复用同一笔在途探测。
    key = (asyncio.get_running_loop(), home, id(exit_router), resolved_exit)
    if key not in _inflight:
        task = asyncio.create_task(_probe_limited(exit_router, home, model, exit_id=resolved_exit))
        _inflight[key] = task

        def finished(done):
            _inflight.pop(key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(finished)
    return await asyncio.shield(_inflight[key])


async def cancel_agy_quota_probes(exit_router: LocalExitProxyRouter) -> None:
    loop = asyncio.get_running_loop()
    tasks = [task for (owner_loop, _, router_id, _), task in _inflight.items()
             if owner_loop is loop and router_id == id(exit_router) and not task.done()]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def _reap(proc):
    if proc.returncode is not None:
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            break
        except PermissionError:
            try:
                proc.terminate() if sig == signal.SIGTERM else proc.kill()
            except ProcessLookupError:
                break
        if sig == signal.SIGTERM:
            try:
                await asyncio.wait_for(proc.wait(), 0.35)
                return
            except asyncio.TimeoutError:
                pass
    try:
        await asyncio.wait_for(proc.wait(), 1.0)
    except asyncio.TimeoutError:
        pass


async def _reap_pty(pid):
    def signal_child(sig):
        try:
            os.killpg(pid, sig)
        except ProcessLookupError:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass

    try:
        signal_child(signal.SIGTERM)
        for _ in range(7):
            if os.waitpid(pid, os.WNOHANG)[0]:
                return
            await asyncio.sleep(0.05)
        signal_child(signal.SIGKILL)
        await asyncio.to_thread(os.waitpid, pid, 0)
    except ChildProcessError:
        pass


async def _probe(exit_router, home, model, exit_id: str = ''):
    # 使用仅探测进程可访问的临时空目录，避免扫描服务工作区与备份。
    uid = os.geteuid() if hasattr(os, 'geteuid') else 'desktop'
    with tempfile.TemporaryDirectory(prefix=f'tailai-agy-probe-{uid}-') as probe_cwd:
        return await _probe_in_directory(exit_router, home, model, probe_cwd, exit_id=exit_id)


async def _probe_in_directory(exit_router, home, model, probe_cwd, exit_id: str = ''):
    model = valid_agy_model(model)
    base_env = cli_platform.ensure_runner_env(os.environ.copy(), default_home=home)
    if home.parent == ea.ROOT / 'agy':
        ea.environment(base_env, 'agy', home.name)
    base_env["HOME"] = str(home)
    base_env["NO_COLOR"] = "1"
    probe_exit = str(exit_id or '').strip() or ENGINE_SPECS["agy"]["default_exit"]
    env = exit_router.build_cli_env(base_env, probe_exit, pty_mode=False)

    preexec = None
    target_uid = target_gid = None
    try:
        if pwd is None:
            raise KeyError
        pw = pwd.getpwnam("tailai")
        env["USER"] = pw.pw_name
        env["LOGNAME"] = pw.pw_name
        if hasattr(os, 'geteuid') and os.geteuid() == 0:
            target_uid, target_gid = pw.pw_uid, pw.pw_gid
            os.chown(probe_cwd, target_uid, target_gid)

            def _drop() -> None:
                os.setgid(pw.pw_gid)
                os.setuid(pw.pw_uid)

            preexec = _drop
    except KeyError:
        pass

    # 第一步：优先调用原生轻量 usage 子命令，旧版不支持时才回退 -p /usage。
    commands = [_agy_native_command()]
    parsed: dict[str, Any] = {}
    for index, headless_command in enumerate(commands):
        try:
            command = cli_platform.prepare_subprocess_command(headless_command, env=env)
            proc = await asyncio.create_subprocess_exec(
                *command,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                env=env,
                cwd=probe_cwd,
                **({} if cli_platform.is_windows_platform() else {'preexec_fn': preexec, 'start_new_session': True}),
                **cli_platform.subprocess_kwargs(),
            )
        except Exception:
            return {"ok": False, "queried_model": model, "error": "Antigravity CLI 启动失败"}
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=AGY_HEADLESS_TIMEOUT_SECONDS)
        except asyncio.TimeoutError:
            await _reap(proc)
            return {"ok": False, "queried_model": model, "error": "AGY 配额查询超时"}
        except BaseException:
            await _reap(proc)
            raise

        raw_out = out.decode("utf-8", errors="replace")
        json_obj = _load_agy_json(raw_out)
        parse_input = json.dumps(json_obj, ensure_ascii=False) if json_obj is not None else raw_out
        parsed = dict(parse_agy_usage_output(parse_input), queried_model=model)
        explicit_error = _agy_explicit_error(raw_out, parsed)
        if explicit_error:
            return dict(explicit_error, queried_model=model)
        # 上游返回码为 0 且解析出任意有效窗口或点数即采信，不再强制要求存在 5h 窗口。
        if proc.returncode == 0 and parsed.get("ok"):
            return parsed
        if index == 0 and proc.returncode != 0 and _agy_unsupported_output(raw_out):
            commands.append(_agy_legacy_command(model))
            continue
        break

    if cli_platform.is_windows_platform():
        return dict(parsed or parse_agy_usage_output(''), queried_model=model)

    json_obj = _load_agy_json(raw_out)
    if not _should_fallback_to_pty(raw_out, parsed, json_obj):
        if not parsed.get("ok"):
            parsed["ok"] = False
            parsed["error"] = parsed.get("error") or "未解析到任何有效额度窗口或点数"
        return dict(parsed, queried_model=model)

    # 第二步：仅非交互命令退出或输出无法解析为 JSON 时，退回伪终端捕获 /usage 面板。
    pty_env = exit_router.build_cli_env(base_env, probe_exit, pty_mode=False)
    pty_env["TERM"] = "xterm-256color"
    master_fd, slave_fd = pty.openpty()
    winsize = struct.pack("HHHH", 34, 110, 0, 0)
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, winsize)

    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            if master_fd > 2:
                os.close(master_fd)
            if target_gid is not None and target_uid is not None:
                os.setgid(target_gid)
                os.setuid(target_uid)
            os.chdir(probe_cwd)
            os.execvpe(_agy_command(model, headless=False)[0], _agy_command(model, headless=False), pty_env)
        except Exception:
            os._exit(1)

    os.close(slave_fd)
    fl = fcntl.fcntl(master_fd, fcntl.F_GETFL)
    fcntl.fcntl(master_fd, fcntl.F_SETFL, fl | getattr(os, 'O_NONBLOCK', 0))

    chunks: list[str] = []

    def _drain() -> None:
        while True:
            try:
                b = os.read(master_fd, 16384)
                if not b:
                    break
                chunks.append(b.decode("utf-8", errors="replace"))
            except BlockingIOError:
                break
            except OSError:
                break

    try:
        await asyncio.sleep(1.8)
        _drain()
        early = "".join(chunks).lower()
        if "sign in" in early or "accounts.google" in early or "authorization code" in early:
            return {"ok": False, "auth_required": True, "queried_model": model, "error": "Antigravity CLI 尚未完成登录，请先点击「一键登录」完成 Google 授权"}

        os.write(master_fd, b"/usage\r")
        await asyncio.sleep(2.4)
        _drain()
        os.write(master_fd, b"q\x1b/exit\r\x04\x04")
        await asyncio.sleep(0.4)
        _drain()
    finally:
        try:
            os.close(master_fd)
        except Exception:
            pass
        await _reap_pty(pid)

    full_txt = "".join(chunks)
    return dict(parse_agy_usage_output(full_txt), queried_model=model)
