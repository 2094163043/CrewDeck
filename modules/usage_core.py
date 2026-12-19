from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import math
import os
import re
try:
    import pwd
except ImportError:
    pwd = None
import subprocess
import time
import tomllib
from contextlib import closing
from datetime import datetime, timedelta, timezone
from http.cookiejar import CookieJar, DefaultCookiePolicy
from pathlib import Path
from threading import Lock
from typing import Any
from urllib.parse import urlsplit

import httpx

from .agy_quota_probe import (
    cancel_agy_quota_probes, classify_agy_account_tier, has_agy_five_hour,
    probe_agy_quota_interactive, valid_agy_model,
)
from . import engine_accounts as ea
from . import gateway_bridge as gb
from . import cli_platform
from . import config as hub_config
from .config import ENGINE_SPECS, HOME_DIR, is_workbuddy_engine, workbuddy_engine_site, MODEL_CONTEXT_WINDOWS
from .custom_providers import CUSTOM_PROVIDERS_KEY, get_glm_config, get_kimi_config, list_custom_providers
from .db import HubDatabase
from .exit_proxy import LocalExitProxyRouter
from .provider_remote_quota import ProviderRemoteQuotaStore, supports_remote_quota, to_quota_card_fields
from .quota_forecast import attach_quota_forecasts
from .workbuddy_models import catalog_windows

from .telemetry_core import (MODEL_PRICING_PER_1M, estimate_text_tokens,
                             estimate_turn_cost_usd, resolve_model_rates)

AGY_DEFAULT_AUTO_COMPACT_TOKENS = 512_000
AGY_MIN_AUTO_COMPACT_TOKENS = 64_000
AGY_THEORETICAL_MAX_TOKENS = 1_048_576
# 单账号 AGY 实时查额的整体超时与失败后的自动预刷冷却时间。
AGY_QUOTA_QUERY_TIMEOUT_SECONDS = 20.0
AGY_QUERY_FAILURE_COOLDOWN_SECONDS = 30.0
_AGY_ULTRA_LABEL_RE = re.compile(r"\bultra\b", re.I)


def _agy_metadata(payload: dict[str, Any]) -> dict[str, Any]:
    """统一 AGY 账号 tier/plan 展示与倍率字段，屏蔽 workspace/enterprise 的个人 Ultra 假定。"""
    payload = payload if isinstance(payload, dict) else {}
    raw_tier = str(payload.get("tier") or "").strip().lower()
    raw_plan = str(payload.get("plan_name") or "").strip()
    data = {
        "tier": raw_tier,
        "plan": payload.get("plan") or raw_plan,
        "plan_name": raw_plan,
        "teams_quota": payload.get("teams_quota"),
        "ai_credits": payload.get("ai_credits"),
        "bucketless": payload.get("bucketless"),
        "windows": payload.get("windows"),
    }
    info = classify_agy_account_tier(raw_plan or payload.get("plan"), data, "")
    tier = info.get("tier") or "personal"
    if raw_tier in ("workspace", "enterprise"):
        tier = raw_tier
    plan_name = str(info.get("plan_name") or "").strip()
    if raw_plan and tier in ("workspace", "enterprise"):
        plan_name = raw_plan
    if tier == "workspace" and not plan_name:
        plan_name = "Google Workspace"
    elif tier == "enterprise" and not plan_name:
        plan_name = "Enterprise"
    if tier in ("workspace", "enterprise"):
        if _AGY_ULTRA_LABEL_RE.search(plan_name):
            plan_name = "Google Workspace" if tier == "workspace" else "Enterprise"
        multiplier = None
        quota_multiplier: Any = 1.0
        personal_ultra_assumption = False
    else:
        multiplier = payload.get("multiplier")
        quota_multiplier = payload.get("quota_multiplier")
        personal_ultra_assumption = bool(payload.get("personal_ultra_assumption"))
    return {
        "tier": tier,
        "plan_name": plan_name,
        "multiplier": multiplier,
        "quota_multiplier": quota_multiplier,
        "personal_ultra_assumption": personal_ultra_assumption,
    }


def _agy_normalized_windows(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """规范化 AGY 窗口并补齐 workspace/enterprise 的 Teams Quota / AI Credits 行。"""
    payload = payload if isinstance(payload, dict) else {}
    windows: list[dict[str, Any]] = []
    for row in payload.get("windows") or []:
        if isinstance(row, dict):
            windows.append(dict(row))
    tier = str(payload.get("tier") or "").strip().lower()
    if tier not in ("workspace", "enterprise"):
        return windows
    for item in windows:
        if type(item.get("used_pct")) in (int, float) and item.get("remaining_pct") is None:
            item["remaining_pct"] = round(max(0.0, 100.0 - float(item["used_pct"])), 1)

    def _has(kind: str) -> bool:
        return any(str(row.get("window") or "") == kind for row in windows)

    for field, kind, default_label in (
        ("teams_quota", "teams_quota", "Teams Quota"),
        ("ai_credits", "ai_credits", "Workspace AI Credits"),
    ):
        info = payload.get(field)
        if not isinstance(info, dict) or _has(kind):
            continue
        used_pct = info.get("used_pct")
        if type(used_pct) not in (int, float):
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
        if type(used_pct) not in (int, float):
            used_pct = 0.0
        used_pct = min(100.0, max(0.0, round(float(used_pct), 1)))
        row_out: dict[str, Any] = {
            "label": str(info.get("label") or default_label),
            "window": kind,
            "used_pct": used_pct,
            "remaining_pct": round(max(0.0, 100.0 - used_pct), 1),
        }
        for key in ("used", "remaining", "total", "value_text", "reset_at", "reset_at_iso", "reset_text"):
            if info.get(key) is not None:
                row_out[key] = info[key]
        windows.append(row_out)
    return windows


def _apply_agy_metadata(card: dict[str, Any]) -> dict[str, Any]:
    """把 tier/plan/倍率与 Teams Quota/AI Credits 字段落到 AGY 配额卡片。"""
    if not isinstance(card, dict):
        return card
    meta = _agy_metadata(card)
    card["tier"] = meta["tier"]
    card["plan_name"] = meta["plan_name"]
    card["multiplier"] = meta["multiplier"]
    card["quota_multiplier"] = meta["quota_multiplier"]
    card["personal_ultra_assumption"] = meta["personal_ultra_assumption"]
    if meta["plan_name"]:
        card["plan"] = meta["plan_name"]
    card["windows"] = _agy_normalized_windows(card)
    return card
# 单引擎额度刷新同键冷却：15 秒内直接返回最近一次缓存，避免重复请求上游。
ENGINE_REFRESH_COOLDOWN_SECONDS = 15.0

DEFAULT_CONTEXT_WINDOWS: dict[str, int] = {
    'pi': 200_000,
    'openclaw': 200_000,
    "agy": AGY_DEFAULT_AUTO_COMPACT_TOKENS,
    "codex": 272_000,
    "claude": 200_000,
    "kimi": 256_000,
    "glm": 200_000,
    "muse": 256_000,
    "workbuddy": 200_000,
    "workbuddy_intl": 200_000,
    # DeepSeek 官方模型统一 128K 上下文窗口。
    "deepseek": 128_000,
}

# 具备官方实时查额接口的引擎集合：仅这些引擎允许单账号按需即时探测。
LIVE_QUOTA_ENGINES = frozenset({
    "agy", "codex", "claude", "kimi", "glm", "droid",
    "workbuddy", "workbuddy_intl", "muse",
})


def supports_live_quota_query(engine: Any) -> bool:
    """判断引擎是否具备官方查额接口，支持单账号按需实时探测。"""
    return str(engine or "").strip().lower() in LIVE_QUOTA_ENGINES


def _mark_live_query_support(card: dict[str, Any], engine: str) -> dict[str, Any]:
    """统一补充 live_query_supported 能力标记，不改变既有 can_query_live 字段。"""
    if isinstance(card, dict):
        # 绑定渠道的远端余额本身即可按需查询，不能被非官方引擎的静态集合覆盖。
        card["live_query_supported"] = bool(card.get("can_query_live")) or supports_live_quota_query(engine)
    return card


# WebSocket 广播额度卡片的字段白名单：仅允许展示所需字段，严禁带出任何凭据。
QUOTA_BROADCAST_CARD_FIELDS = frozenset({
    "engine", "name", "installed", "logged_in", "windows", "credits", "credits_total",
    "credits_used", "credits_remaining", "credits_capacity", "credit_expiries",
    "nearest_expire_at_iso", "plan", "plan_name", "account", "note", "source",
    "display_mode", "can_query_live", "live_query_supported", "provider_id",
    "is_gateway_binding", "updated_at", "last_used_at", "stale", "stale_reason", "error",
    "error_code", "account_id", "account_label", "is_active", "gateway_binding", "site",
    "exit_id", "queried_model", "forecasts", "token_usage", "billing_mode", "quota_known",
    "free_quota", "model", "status", "cooldowns", "rate_limited", "auth_mode",
    "subscription", "tier", "live_query_error", "five_hour", "weekly", "limits",
    "remaining", "used", "total", "reset_at", "reset_at_iso", "expires_at_iso",
    "expiry", "detail", "label", "value_text", "used_pct", "remaining_pct", "level",
    "reset_text", "is_primary", "kind", "metadata", "extra", "pool_remaining_pct",
    "pool_summary", "account_count", "active_account_id", "active_account_label",
    "accounts_quotas", "percentages", "updated", "ts", "ok", "window", "window_label",
    "remaining_text", "credits_remaining_text", "is_credits", "balance_only",
    "used_text", "total_text", "currency", "remote_quota", "budget",
    "period_key", "period_label", "unlimited", "provider_kind",
    "low_balance_threshold", "low_balance_pct", "teams_quota", "ai_credits",
    "bucketless", "multiplier", "quota_multiplier", "personal_ultra_assumption",
})

# 用量统计类字段虽含 token 字样但属于安全展示字段，不按凭据处理。
_SAFE_TOKEN_QUOTA_FIELDS = frozenset({
    "token_usage", "tokens", "input_tokens", "output_tokens", "cached_tokens",
    "reasoning_tokens", "total_tokens",
})
_SENSITIVE_QUOTA_KEY_PARTS = (
    "api_key", "apikey", "cookie", "endpoint", "secret", "password",
    "authorization", "credential", "session",
)


def _is_sensitive_quota_key(key: Any) -> bool:
    lowered = str(key or "").strip().lower()
    if not lowered:
        return False
    if lowered in _SAFE_TOKEN_QUOTA_FIELDS:
        return False
    if lowered == "uid" or lowered.endswith("_uid") or lowered.startswith("uid_"):
        return True
    if "token" in lowered:
        return True
    return any(part in lowered for part in _SENSITIVE_QUOTA_KEY_PARTS)


def _sanitize_quota_broadcast_value(value: Any, depth: int = 0) -> Any:
    if depth > 8:
        return None
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for raw_key, raw_value in value.items():
            key = str(raw_key)
            if _is_sensitive_quota_key(key):
                continue
            cleaned[key] = _sanitize_quota_broadcast_value(raw_value, depth + 1)
        return cleaned
    if isinstance(value, (list, tuple)):
        return [_sanitize_quota_broadcast_value(item, depth + 1) for item in value]
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def sanitize_quota_card_for_broadcast(card: Any) -> dict[str, Any]:
    """按安全字段白名单过滤额度卡片，递归剥离 token/uid/api_key/cookie/endpoint 等敏感键。"""
    if not isinstance(card, dict):
        return {}
    cleaned: dict[str, Any] = {}
    for raw_key, raw_value in card.items():
        key = str(raw_key)
        if _is_sensitive_quota_key(key) or key not in QUOTA_BROADCAST_CARD_FIELDS:
            continue
        cleaned[key] = _sanitize_quota_broadcast_value(raw_value)
    return cleaned


def _clamp_agy_auto_compact_tokens(value: float | int) -> int:
    """把合法 AGY 压缩窗口夹紧到最小档位与理论上限之间。"""
    return int(max(AGY_MIN_AUTO_COMPACT_TOKENS, min(AGY_THEORETICAL_MAX_TOKENS, round(value))))


def parse_agy_auto_compact_tokens(value: Any) -> int | None:
    """解析 AGY 自动压缩档位，兼容默认值、千单位与兆单位写法。"""
    if isinstance(value, (bool, dict, list)):
        return None
    if value in (None, '', 0, '0', 'default'):
        return AGY_DEFAULT_AUTO_COMPACT_TOKENS
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            return None
        if value <= 0:
            return None
        return _clamp_agy_auto_compact_tokens(value * 1000 if 64 <= value <= 1049 else value)
    if not isinstance(value, str):
        return None
    s = value.strip().lower()
    if not s or s in ('default', '0'):
        return AGY_DEFAULT_AUTO_COMPACT_TOKENS
    try:
        if s.endswith('k') or s.endswith('m'):
            num = float(s[:-1])
            if not math.isfinite(num) or num <= 0:
                return None
            if s.endswith('m'):
                if abs(num - 1.05) < 1e-6 or round(num * 1_000_000) >= AGY_THEORETICAL_MAX_TOKENS:
                    return AGY_THEORETICAL_MAX_TOKENS
                return _clamp_agy_auto_compact_tokens(num * 1_000_000)
            return _clamp_agy_auto_compact_tokens(num * 1000)
        num = float(s)
        if not math.isfinite(num) or num <= 0:
            return None
        return _clamp_agy_auto_compact_tokens(num * 1000 if 64 <= num <= 1049 else num)
    except (TypeError, ValueError, OverflowError):
        return None


def get_agy_auto_compact_tokens(db: HubDatabase | None) -> int:
    """读取界面偏好中的 AGY 自动压缩窗口，缺失或非法时使用原生默认值。"""
    if db is None:
        return AGY_DEFAULT_AUTO_COMPACT_TOKENS
    prefs = db.get_setting('ui_prefs')
    if isinstance(prefs, dict) and 'agy_auto_compact_tokens' in prefs:
        parsed = parse_agy_auto_compact_tokens(prefs['agy_auto_compact_tokens'])
        if parsed is not None:
            return parsed
    return AGY_DEFAULT_AUTO_COMPACT_TOKENS


def effective_agy_window(raw_tokens: int, compact_limit: int = AGY_DEFAULT_AUTO_COMPACT_TOKENS) -> int:
    """AGY 生效窗口不得超过自动压缩档位，同时尊重模型自身的较小窗口。"""
    limit = parse_agy_auto_compact_tokens(compact_limit) or AGY_DEFAULT_AUTO_COMPACT_TOKENS
    return min(limit, raw_tokens) if type(raw_tokens) is int and raw_tokens > 0 else limit


def build_agy_auto_compact_override_env(db: HubDatabase | None, model: str = '') -> str | None:
    """构建非默认 AGY 压缩档位的子代理环境变量，并按已知模型窗口夹紧。"""
    limit = get_agy_auto_compact_tokens(db)
    if limit == AGY_DEFAULT_AUTO_COMPACT_TOKENS:
        return None
    if db is not None and model:
        rows = [window_tokens(tokens) for engine, name, tokens in db.reported_windows()
                if engine == 'agy' and _agy_model_matches(name, model)]
        if rows and (reported := max(rows)) > 0:
            limit = min(limit, reported)
    return str(limit)


def _agy_model_matches(known: str, model: str) -> bool:
    """匹配 AGY 模型名，兼容大小写与思考档位后缀。"""
    import re
    known, model = str(known or ''), str(model)
    if known == model or known.casefold() == model.casefold():
        return True
    suffix = re.compile(r'-(?:minimal|low|medium|high|xhigh|max|ultra)$', re.I)
    return bool(suffix.sub('', model)) and suffix.sub('', known).casefold() == suffix.sub('', model).casefold()


def window_tokens(value):
    if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 16:
        value = int(value)
    return value if type(value) is int and 0 < value <= 2**53-1 else 0


def _metadata_window(metadata: Any) -> int:
    """读取模型元数据中的 context_window，兼容下划线与驼峰命名。"""
    if not isinstance(metadata, dict):
        return 0
    return window_tokens(metadata.get('context_window', metadata.get('contextWindow')))


def _merge_model_metadata(models: dict, engine: str, table: Any, source: str) -> None:
    """把模型元数据表（字典或行列表）中有效的 context_window 并入引擎目录。"""
    if isinstance(table, dict):
        rows = table.items()
    elif isinstance(table, list):
        rows = ((row.get('id') or row.get('model'), row) for row in table if isinstance(row, dict))
    else:
        return
    for model, metadata in rows:
        model = str(model or '').strip()
        if model and (size := _metadata_window(metadata)):
            models.setdefault(engine, {})[model] = dict(tokens=size, source=source)


def _merge_metadata_overrides(models: dict, raw: Any) -> None:
    """融合 DB setting model_metadata_overrides，优先于内置表与目录。

    兼容 {engine: {model: 元数据}} 与 {model: 元数据} 两种结构；扁平条目未标 engine 时
    覆盖所有已收录该模型的引擎。
    """
    if not isinstance(raw, dict):
        return
    for key, value in raw.items():
        if not isinstance(value, dict):
            continue
        if value.get('context_window') is not None or value.get('contextWindow') is not None:
            if not (size := _metadata_window(value)):
                continue
            engine = str(value.get('engine') or '').strip()
            targets = [engine] if engine else [eid for eid, entries in models.items() if key in entries]
            for eid in targets:
                models.setdefault(eid, {})[str(key)] = dict(tokens=size, source='override')
            continue
        _merge_model_metadata(models, str(key), value, 'override')


def _merge_custom_provider_windows(models: dict, db: HubDatabase) -> None:
    """按渠道 ID 归组已保存 custom_providers 中模型元数据的 context_window。"""
    for provider in db.get_setting(CUSTOM_PROVIDERS_KEY) or []:
        if isinstance(provider, dict) and (provider_id := str(provider.get('id') or '').strip()):
            _merge_model_metadata(models, provider_id, provider.get('model_metadata'), 'catalog')


def context_catalog(db: HubDatabase):
    """合并上下文窗口目录，AGY 在上报理论值之上应用生效压缩窗口。"""
    models = {}
    agy_limit = get_agy_auto_compact_tokens(db)
    # 1. 先铺静态兜底表，后续真实目录、用户覆盖与上游实报逐层覆盖。
    for engine, entries in MODEL_CONTEXT_WINDOWS.items():
        for model, size in entries.items():
            if model and (tokens := window_tokens(size)):
                models.setdefault(engine, {})[model] = dict(tokens=tokens, source='configured')
    # 2. 原生磁盘目录（WorkBuddy 国内/国际产品清单与 Pi 网关目录）覆盖静态值。
    for wb_eid in ('workbuddy', 'workbuddy_intl'):
        wb_acct = ea.active(db, wb_eid) if db is not None else ea.DEFAULT
        wb_home = ea.home(wb_eid, wb_acct, HOME_DIR)
        for model, size in catalog_windows(wb_home, ENGINE_SPECS[wb_eid]['binary']).items():
            models.setdefault(wb_eid, {})[model] = dict(tokens=size, source='catalog')
    for model, size in gb.pi_catalog_windows(db).items():
        models.setdefault('pi', {})[model] = dict(tokens=size, source='catalog')
    # 3. 自定义渠道探测到的模型元数据。
    _merge_custom_provider_windows(models, db)
    # 4. 用户显式覆盖优先于目录与内置表。
    _merge_metadata_overrides(models, db.get_setting('model_metadata_overrides'))
    # 5. 上游实报保留理论容量；AGY 目录值取实际生效的自动压缩窗口。
    for engine, model, tokens in db.reported_windows():
        if model and (size := window_tokens(tokens)):
            if engine == 'agy':
                prev = models.get('agy', {}).get(model)
                if isinstance(prev, dict) and prev.get('source') == 'override':
                    models['agy'][model] = dict(tokens=prev['tokens'], theoretical_tokens=size, source='override')
                else:
                    models.setdefault('agy', {})[model] = dict(
                        tokens=effective_agy_window(size, agy_limit), theoretical_tokens=size, source='reported')
            else:
                models.setdefault(engine, {})[model] = dict(tokens=size, source='reported')
    return dict(models=models, defaults=dict(DEFAULT_CONTEXT_WINDOWS, agy=agy_limit), fallback=200_000,
                agy_auto_compact_tokens=agy_limit, agy_theoretical_tokens=AGY_THEORETICAL_MAX_TOKENS)


AGY_QUOTA_SETTING_KEY = "agy_quota_snapshot"


_TAILAI_HOME_CACHE: dict[tuple[Any, ...], Path] = {}
_TAILAI_HOME_LOCK = Lock()


def _tailai_home_env_key() -> tuple[Any, ...]:
    """采集影响桌面/服务器主目录解析的环境因子，环境变化时自动失效缓存。"""
    return (
        bool(getattr(hub_config, 'IS_FROZEN', False)),
        os.environ.get('HUB_USER_DATA_DIR') or '',
        os.environ.get('HUB_CLI_HOME_DIR') or '',
        os.environ.get('USERPROFILE') or '',
        os.environ.get('HOME') or '',
        pwd is None,
    )


def _get_tailai_home() -> Path:
    key = _tailai_home_env_key()
    cached = _TAILAI_HOME_CACHE.get(key)
    if cached is not None:
        return cached
    with _TAILAI_HOME_LOCK:
        cached = _TAILAI_HOME_CACHE.get(key)
        if cached is not None:
            return cached
        if hub_config.is_desktop_local_mode() or pwd is None:
            resolved = hub_config.get_default_cli_home()
        else:
            try:
                resolved = Path(pwd.getpwnam("crewdeck").pw_dir)
            except KeyError:
                resolved = HOME_DIR
        _TAILAI_HOME_CACHE[key] = resolved
        return resolved


def _decode_jwt_payload(jwt_str: str) -> dict[str, Any]:
    if not jwt_str or "." not in jwt_str:
        return {}
    parts = jwt_str.split(".")
    if len(parts) < 2:
        return {}
    b64 = parts[1] + "=" * (-len(parts[1]) % 4)
    try:
        return json.loads(base64.urlsafe_b64decode(b64).decode("utf-8", errors="replace"))
    except Exception:
        return {}


def _safe_float(val: Any) -> float:
    if val is None or val == "":
        return 0.0
    try:
        v = float(val)
        return v if math.isfinite(v) else 0.0
    except Exception:
        return 0.0


def _fmt_credit_num(val: float) -> str:
    if abs(val - round(val)) < 1e-6:
        return f"{int(round(val)):,}"
    if abs(val * 10 - round(val * 10)) < 1e-6:
        return f"{val:,.1f}"
    return f"{val:,.2f}"


def _fmt_pct(pct: float) -> str:
    if abs(pct - round(pct)) < 1e-6:
        return f"{int(round(pct))}%"
    return f"{pct:.1f}%"


def _window_label_from_seconds(seconds: Any, default: str = "") -> str:
    """按上游窗口秒数动态生成展示名，无法识别时回退默认名。"""
    try:
        secs = int(float(seconds))
    except (TypeError, ValueError, OverflowError):
        return default
    if secs <= 0:
        return default
    if secs % 86400 == 0:
        days = secs // 86400
        return "7 天周限额" if days == 7 else f"{days} 天窗口"
    if secs % 3600 == 0:
        hours = secs // 3600
        return "5 小时窗口" if hours == 5 else f"{hours} 小时窗口"
    if secs % 60 == 0:
        return f"{secs // 60} 分钟窗口"
    return default


def _codex_additional_windows(extra: Any) -> list[dict[str, Any]]:
    """解析 Codex 上游 additional_rate_limits，兼容列表与字典两种结构。"""
    if isinstance(extra, list):
        items = [("", item) for item in extra]
    elif isinstance(extra, dict):
        items = [(str(key), value) for key, value in extra.items()]
    else:
        return []
    rows = []
    for key, item in items:
        if not isinstance(item, dict):
            continue
        pct = item.get("used_percent")
        if type(pct) not in (int, float) or not 0 <= pct <= 100:
            continue
        label = str(item.get("name") or item.get("label") or key or "").strip()
        if not label:
            label = _window_label_from_seconds(item.get("limit_window_seconds"), "附加限额")
        rows.append({
            "label": label,
            "used_pct": round(float(pct), 1),
            "reset_at": int(item.get("reset_at") or 0),
        })
    return rows


def _credit_expiry(item: dict[str, Any], now: float) -> str:
    # 国内官方明细的无时区时间为北京时间；抵扣截止可能是多年后的占位值。
    for key in ("CycleEndTime", "PackageEndTime", "ExpiredTime", "ExpireTime", "EndTime"):
        value = item.get(key)
        if not value:
            continue
        try:
            if str(value).isdigit():
                stamp = int(value)
                dt = datetime.fromtimestamp(stamp / 1000 if stamp >= 10**11 else stamp, timezone.utc)
            else:
                dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone(timedelta(hours=8)))
            return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if dt.timestamp() > now else ""
        except (ValueError, OverflowError, OSError):
            continue
    return ""


# WorkBuddy 国际站英文积分分组 Kind 对应的友好中文名称；国内中文 Name 保持原样。
_WORKBUDDY_GROUP_KIND_LABELS = {
    "plan_base": "套餐基础积分",
    "plan_bonus": "套餐赠送积分",
    "addon": "加量包积分",
    "benefit": "平台奖励积分",
    "model_exclusive": "模型专属积分",
}

# WorkBuddy 国际站英文积分包名称的友好展示名；未收录的保留原包名。
_WORKBUDDY_PACKAGE_LABELS = {
    "Bonus Pack": "奖励积分包",
    "Free Plan Subscription": "免费套餐订阅",
    "Plan Base Credits": "套餐基础积分",
    "Platform Reward Credits": "平台奖励积分",
}


def _friendly_workbuddy_package_name(name: str) -> str:
    return _WORKBUDDY_PACKAGE_LABELS.get(name, name)


def merge_workbuddy_expiries(summary, rows, *, now=None):
    now = time.time() if now is None else now
    groups = summary["credit_groups"]
    group_names = {g["kind"]: g["name"] for g in groups if g["kind"]}
    names = {g["name"] for g in groups}
    by_code = {g["package_code"]: g["name"] for g in groups if g["package_code"]}
    batches = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        remain = next((_safe_float(row[k]) for k in (
            "CycleCapacityRemainPrecise", "CycleRemainCapacity", "CycleCapacityRemain",
            "CapacityRemainPrecise", "CapacityRemain", "Remain", "remain", "RemainCredits"
        ) if row.get(k) not in (None, "")), 0)
        expiry = _credit_expiry(row, now)
        if remain <= 0 or not expiry:
            continue
        package = str(row.get("PackageName") or row.get("Name") or row.get("GroupName") or "")
        package = _friendly_workbuddy_package_name(package)
        kind = row.get("Kind")
        # 国内站实测的奖励包与基础包；未知产品保留原包名。
        if not kind:
            if package in ("CodeBuddy个人版国内运营裂变包", "CodeBuddy个人版拉新权益包"):
                kind = "benefit"
            elif package == "CodeBuddy个人体验版":
                kind = "plan_base"
        group = str(row.get("GroupName") or by_code.get(row.get("PackageCode")) or group_names.get(kind)
                    or (package if package in names else ""))
        key = (expiry, group, package or group)
        batches[key] = batches.get(key, 0) + remain
    items = [dict(expires_at_iso=t, group=g, package=p, remain=round(v, 8))
             for (t, g, p), v in sorted(batches.items(), key=lambda pair: datetime.fromisoformat(
                 pair[0][0].replace("Z", "+00:00")))]
    summary["credit_expiries"] = items
    summary["nearest_expire_at_iso"] = items[0]["expires_at_iso"] if items else None
    for g in groups:
        matches = [it for it in items if it["group"] == g["name"]]
        g["expires_at_iso"] = matches[0]["expires_at_iso"] if matches else ""
        for w in summary["windows"]:
            if w["label"] == g["label"]:
                w["expires_at_iso"] = g["expires_at_iso"]
    return summary


def _workbuddy_package_rows(detail):
    detail_body = detail.get("data") if isinstance(detail, dict) else None
    response = detail_body.get("Response") if isinstance(detail_body, dict) else None
    data = response.get("Data") if isinstance(response, dict) else None
    rows = data.get("Accounts") if isinstance(data, dict) else None
    return rows if isinstance(rows, list) else None


def _intl_pick_number(obj: dict[str, Any], keys: tuple[str, ...]) -> float | None:
    """从字典中按候选键顺序读取首个有效数字，兼容带逗号字符串。"""
    for key in keys:
        if key not in obj:
            continue
        value = obj.get(key)
        if value is None or value == '' or isinstance(value, bool):
            continue
        if isinstance(value, (int, float)):
            num = float(value)
        else:
            text = str(value).strip().replace(',', '')
            try:
                num = float(text)
            except ValueError:
                continue
        if math.isfinite(num):
            return num
    return None


def _intl_reset_iso(obj: dict[str, Any]) -> tuple[str, int | None]:
    """解析上游重置时间字段为 ISO 字符串与秒级时间戳。"""
    for key in (
        'ResetTime', 'ResetAt', 'NextResetTime', 'ResetTimestamp', 'CycleResetTime',
        'reset_at', 'resetAt', 'reset_time', 'resets_at', 'resetsAt', 'Reset',
        'CycleEndTime', 'period_end',
    ):
        value = obj.get(key)
        if value is None or value == '' or isinstance(value, bool):
            continue
        if isinstance(value, (int, float)):
            stamp = float(value)
            if abs(stamp) >= 1e11:
                stamp /= 1000.0
            if stamp > 0:
                try:
                    dt = datetime.fromtimestamp(stamp, timezone.utc)
                    return dt.isoformat().replace('+00:00', 'Z'), int(stamp)
                except (ValueError, OverflowError, OSError):
                    continue
        text = str(value).strip()
        if not text:
            continue
        numeric = text.replace('.', '', 1)
        if numeric.isdigit() and len(numeric) >= 9:
            stamp = float(text)
            if abs(stamp) >= 1e11:
                stamp /= 1000.0
            try:
                dt = datetime.fromtimestamp(stamp, timezone.utc)
                return dt.isoformat().replace('+00:00', 'Z'), int(stamp)
            except (ValueError, OverflowError, OSError):
                continue
        try:
            dt = datetime.fromisoformat(text.replace('Z', '+00:00').replace('z', '+00:00'))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            dt = dt.astimezone(timezone.utc)
            return dt.isoformat().replace('+00:00', 'Z'), int(dt.timestamp())
        except ValueError:
            return text, None
    return '', None


def parse_workbuddy_international_quota(payload: Any) -> dict[str, Any]:
    """解析 WorkBuddy 国际站周期额度：已用/总量/剩余/重置时间，无积分与费用语义。"""
    out: dict[str, Any] = {
        'plan': '',
        'quota_known': False,
        'limit_total': None,
        'limit_used': None,
        'limit_remaining': None,
        'limit_used_pct': None,
        'limit_reset_at_iso': '',
        'reset_at_iso': '',
        'reset_at': None,
        'free_quota': None,
        'windows': [],
        'note': '限额未知 / 待刷新',
    }
    if not isinstance(payload, dict):
        return out
    body = payload.get('data') if isinstance(payload.get('data'), dict) else (
        payload.get('Data') if isinstance(payload.get('Data'), dict) else payload)
    if not isinstance(body, dict):
        return out
    total_keys = ('CycleTotalCapacity', 'TotalQuota', 'QuotaTotal', 'TotalLimit', 'Limit',
                  'limit', 'TotalCredits', 'TotalAmount', 'Total', 'total', 'Capacity', 'capacity', 'Max', 'max')
    used_keys = ('CycleUsedCapacity', 'UsedQuota', 'UsedLimit', 'UsedCredits', 'UsedAmount',
                 'Used', 'used', 'Usage', 'usage')
    remain_keys = ('CycleRemainCapacity', 'RemainQuota', 'RemainLimit', 'Remaining',
                   'RemainCredits', 'RemainAmount', 'Remain', 'remain', 'remaining')
    frozen_keys = ('CycleFrozenCapacity', 'Frozen', 'frozen')

    def _total_only(obj: Any) -> bool:
        if not isinstance(obj, dict):
            return False
        return (_intl_pick_number(obj, total_keys) is not None
                and _intl_pick_number(obj, used_keys) is None
                and _intl_pick_number(obj, remain_keys) is None)

    # 顶层只有 TotalCredits 汇总占位、没有已用/剩余时，优先按 Packages 明细汇总；
    # 没有 Packages 才退回 CreditGroups，绝不把两个列表同时累加导致翻倍。
    selected_rows: Any = None
    if _total_only(body) or (payload is not body and _total_only(payload)):
        for key_names in (('Packages', 'packages'), ('CreditGroups', 'creditGroups')):
            for key_name in key_names:
                candidate = body.get(key_name)
                if isinstance(candidate, dict):
                    candidate = [candidate]
                if isinstance(candidate, (list, tuple)) and any(isinstance(item, dict) for item in candidate):
                    selected_rows = list(candidate)
                    break
            if selected_rows is not None:
                break
    for obj in (payload, body):
        if not isinstance(obj, dict):
            continue
        plan = ''
        for key in ('SubscriptionPackageName', 'subscriptionPackageName', 'SubscriptionPackageCode',
                    'PlanName', 'planName', 'plan', 'PackageName', 'packageName', 'packageCode', 'plan_code'):
            value = obj.get(key)
            if isinstance(value, str) and value.strip():
                plan = value.strip()
                break
        if plan:
            out['plan'] = plan
            break

    # 记录每个候选字典的祖先链，父级汇总对象已提取到周期容量时跳过其子明细，避免重复累加。
    nodes: list[tuple[dict[str, Any], tuple[int, ...]]] = []
    seen: set[int] = set()

    def collect(obj: Any, ancestors: tuple[int, ...] = (), depth: int = 0) -> None:
        if depth > 4:
            return
        if isinstance(obj, dict):
            if id(obj) in seen:
                return
            seen.add(id(obj))
            nodes.append((obj, ancestors))
            next_ancestors = ancestors + (id(obj),)
            for value in obj.values():
                if isinstance(value, dict):
                    collect(value, next_ancestors, depth + 1)
                elif isinstance(value, list):
                    for item in value[:32]:
                        if isinstance(item, dict):
                            collect(item, next_ancestors, depth + 1)
        elif isinstance(obj, list):
            for item in obj[:32]:
                if isinstance(item, dict):
                    collect(item, ancestors, depth + 1)

    collect(selected_rows if selected_rows is not None else body)

    rows: list[dict[str, Any]] = []
    aggregate_ids: set[int] = set()
    for obj, ancestors in nodes:
        # 祖先已提供聚合周期容量字段时，子明细仅作为展示参考，不参与总计叠加。
        if any(ancestor in aggregate_ids for ancestor in ancestors):
            continue
        total = _intl_pick_number(obj, total_keys)
        used = _intl_pick_number(obj, used_keys)
        remain = _intl_pick_number(obj, remain_keys)
        frozen = _intl_pick_number(obj, frozen_keys)
        if total is None and used is None and remain is None:
            continue
        # 排除与限额无关的 0 值占位对象。
        if not any(value is not None and value > 0 for value in (total, used, remain)):
            continue
        if frozen and frozen > 0:
            used = (used or 0.0) + frozen
        if remain is not None and used is None and total is not None and total >= remain:
            used = max(0.0, total - remain)
        if used is not None and remain is None and total is not None and total >= used:
            remain = max(0.0, total - used)
        if total is None and used is not None and remain is not None:
            total = used + remain
        if remain is None and total is not None and used is not None:
            remain = max(0.0, total - used)
        if used is None and total is not None and remain is not None:
            used = max(0.0, total - remain)
        reset_iso, reset_ts = _intl_reset_iso(obj)
        label = ''
        for key in ('GroupName', 'Name', 'Label', 'label', 'Type', 'type', 'PackageName', 'packageName'):
            value = obj.get(key)
            if isinstance(value, str) and value.strip():
                label = value.strip()
                break
        # 不沿用加量包/积分包及免费类命名，统一表达周期额度。
        lowered_label = label.lower()
        if (
            not label
            or '积分' in label
            or '加量' in label
            or '免费' in label
            or 'package' in lowered_label
            or lowered_label in ('free', 'free plan', 'free_quota', 'free quota')
        ):
            label = '周期额度'
        rows.append({
            'label': label[:48],
            'total': total,
            'used': used,
            'remaining': remain,
            'reset_at_iso': reset_iso,
            'reset_at': reset_ts,
        })
        # 父级汇总对象提取到任意有效周期容量或用量字段后，其子明细不得再参与总计累加。
        aggregate_ids.add(id(obj))

    if not rows:
        return out
    has_total = any(r['total'] is not None for r in rows)
    has_remain = any(r['remaining'] is not None for r in rows)
    total_sum = sum(r['total'] for r in rows if r['total'] is not None) if has_total else None
    used_sum = sum(r['used'] for r in rows if r['used'] is not None) if any(r['used'] is not None for r in rows) else None
    remain_sum = sum(r['remaining'] for r in rows if r['remaining'] is not None) if has_remain else None
    reset_pairs = [(r['reset_at_iso'], r['reset_at']) for r in rows if r['reset_at_iso']]
    reset_pairs.sort(key=lambda item: (item[1] is None, item[1] or 0))
    reset_iso, reset_ts = reset_pairs[0] if reset_pairs else ('', None)
    # 仅在能确认总额度时判定 quota_known；只有已用量、缺少总量与剩余量时必须保持未知。
    if total_sum is None or total_sum <= 0:
        out.update({
            'quota_known': False,
            'limit_total': None,
            'limit_used': _fmt_credit_num(used_sum) if used_sum is not None else None,
            'limit_remaining': None,
            'limit_used_pct': None,
            'limit_reset_at_iso': reset_iso,
            'reset_at_iso': reset_iso,
            'reset_at': reset_ts,
            'free_quota': {
                'total': None,
                'used': used_sum,
                'remaining': None,
                'used_pct': None,
                'reset_at_iso': reset_iso,
                'reset_at': reset_ts,
            },
            'windows': [],
        })
        return out

    if used_sum is not None:
        used_pct = min(100.0, max(0.0, round(used_sum * 100.0 / total_sum, 1)))
    elif remain_sum is not None:
        used_pct = min(100.0, max(0.0, round((total_sum - remain_sum) * 100.0 / total_sum, 1)))
    else:
        # 仅总数、缺少已用量与剩余量时无法确认占比，保持 None 绝不伪造 0%。
        used_pct = None
    label = rows[0]['label'] if len({r['label'] for r in rows}) == 1 else '周期额度'
    total_txt = _fmt_credit_num(total_sum) if total_sum is not None else None
    used_txt = _fmt_credit_num(used_sum) if used_sum is not None else None
    remain_txt = _fmt_credit_num(remain_sum) if remain_sum is not None else None
    value_parts = []
    if used_txt is not None:
        value_parts.append(f'已用 {used_txt}')
    if total_txt is not None:
        value_parts.append(f'总量 {total_txt}')
    if remain_txt is not None:
        value_parts.append(f'剩余 {remain_txt}')
    if total_sum is not None and total_sum > 0 and used_pct is not None:
        value_parts.append(f'已用占比 {_fmt_pct(used_pct)}')
    value_text = ' / '.join(value_parts) if value_parts else '限额未知 / 待刷新'
    out.update({
        'quota_known': True,
        'limit_total': total_txt,
        'limit_used': used_txt,
        'limit_remaining': remain_txt,
        'limit_used_pct': used_pct,
        'limit_reset_at_iso': reset_iso,
        'reset_at_iso': reset_iso,
        'reset_at': reset_ts,
        'note': '',
        'free_quota': {
            'total': total_sum,
            'used': used_sum,
            'remaining': remain_sum,
            'used_pct': used_pct,
            'reset_at_iso': reset_iso,
            'reset_at': reset_ts,
        },
        'windows': [{
            'label': label,
            'kind': 'free_quota',
            'used_pct': used_pct,
            'remaining_pct': round(max(0.0, 100.0 - used_pct), 1) if used_pct is not None else None,
            'value_text': value_text,
            'reset_at_iso': reset_iso,
            'reset_at': reset_ts or 0,
            'total': total_txt,
            'used': used_txt,
            'remaining': remain_txt,
            'is_primary': True,
        }],
    })
    return out


def parse_workbuddy_resource_summary(payload: Any, detail: Any = None) -> dict[str, Any]:
    """Parse WorkBuddy /billing/meter/get-user-resource-summary into structured credits & quota windows."""
    out: dict[str, Any] = {
        "plan": "",
        "credits_total": None,
        "credits_capacity": None,
        "credits_used": None,
        "credits_used_pct": 0.0,
        "credit_groups": [],
        "nearest_expire_at_iso": None,
        "credit_expiries": [],
        "windows": [],
    }
    if not isinstance(payload, dict):
        return out
    body = payload.get("data") or payload.get("Data") or payload
    if not isinstance(body, dict):
        return out

    sub_name = (
        body.get("SubscriptionPackageName")
        or body.get("subscriptionPackageName")
        or body.get("SubscriptionPackageCode")
        or ""
    )
    if sub_name:
        out["plan"] = str(sub_name).strip()

    def _extract_cap_item(item: dict[str, Any], default_label: str) -> dict[str, Any] | None:
        total_c = _safe_float(
            item.get("CycleTotalCapacity")
            if item.get("CycleTotalCapacity") is not None
            else (
                item.get("Total")
                if item.get("Total") is not None
                else (item.get("total") if item.get("total") is not None else item.get("TotalCredits"))
            )
        )
        remain_c = _safe_float(
            item.get("CycleRemainCapacity")
            if item.get("CycleRemainCapacity") is not None
            else (
                item.get("Remain")
                if item.get("Remain") is not None
                else (item.get("remain") if item.get("remain") is not None else item.get("RemainCredits"))
            )
        )
        used_raw = (
            item.get("CycleUsedCapacity")
            if item.get("CycleUsedCapacity") is not None
            else (item.get("Used") if item.get("Used") is not None else item.get("used"))
        )
        frozen_c = _safe_float(item.get("CycleFrozenCapacity") or item.get("Frozen") or 0)
        if used_raw is not None:
            used_c = max(0.0, _safe_float(used_raw) + frozen_c)
            if total_c > 0:
                used_c = max(used_c, max(0.0, total_c - remain_c))
        else:
            used_c = max(0.0, total_c - remain_c) if total_c > 0 else 0.0

        if total_c <= 0 and remain_c <= 0 and used_c <= 0:
            return None
        if total_c <= 0 and (remain_c > 0 or used_c > 0):
            total_c = remain_c + used_c

        pack_cnt = int(_safe_float(item.get("TotalCount") or 0))
        kind = str(item.get("Kind") or "").strip()
        raw_name = str(
            item.get("GroupName")
            or item.get("Name")
            or item.get("PackageName")
            or item.get("PackageCode")
            or default_label
        ).strip()
        # 国际站分组常为英文 Name，按 Kind 映射为友好中文名；国内已有中文 Name 则保留。
        has_cjk = any("\u4e00" <= ch <= "\u9fff" for ch in raw_name)
        gname = _WORKBUDDY_GROUP_KIND_LABELS.get(kind, raw_name) if kind and not has_cjk else raw_name
        label = f"{gname} ({pack_cnt}包)" if pack_cnt > 1 and "包" not in gname else gname
        used_pct = min(100.0, max(0.0, round(used_c * 100.0 / total_c, 1))) if total_c > 0 else 0.0
        reset_iso = str(item.get("ResetTime") or "")
        return {
            "name": gname,
            "kind": kind,
            "package_code": str(item.get("PackageCode") or ""),
            "label": label,
            "packs": pack_cnt,
            "remain": _fmt_credit_num(remain_c),
            "total": _fmt_credit_num(total_c),
            "used": _fmt_credit_num(used_c),
            "used_pct": used_pct,
            "value_text": f"剩余 {_fmt_credit_num(remain_c)} / {_fmt_credit_num(total_c)} (已用 {_fmt_credit_num(used_c)}, {_fmt_pct(used_pct)})",
            "reset_at_iso": reset_iso,
            "_total": total_c,
            "_remain": remain_c,
            "_used": used_c,
        }

    group_items: list[dict[str, Any]] = []
    raw_groups = body.get("CreditGroups") or body.get("creditGroups") or []
    if isinstance(raw_groups, list):
        for grp in raw_groups:
            if isinstance(grp, dict):
                parsed_item = _extract_cap_item(grp, "套餐积分")
                if parsed_item is not None:
                    group_items.append(parsed_item)

    if not group_items:
        raw_pkgs = body.get("Packages") or body.get("packages") or []
        if isinstance(raw_pkgs, list):
            for idx, pkg in enumerate(raw_pkgs, start=1):
                if isinstance(pkg, dict):
                    parsed_item = _extract_cap_item(pkg, f"资源包 #{idx}")
                    if parsed_item is not None:
                        group_items.append(parsed_item)

    sum_total = sum(x["_total"] for x in group_items)
    sum_remain = sum(x["_remain"] for x in group_items)
    sum_used = sum(x["_used"] for x in group_items)

    top_rem_raw = (
        body.get("TotalCredits")
        if body.get("TotalCredits") is not None
        else (body.get("RemainCredits") if body.get("RemainCredits") is not None else body.get("remainCredits"))
    )
    eff_remain = _safe_float(top_rem_raw) if top_rem_raw is not None else sum_remain
    eff_total = max(sum_total, eff_remain + sum_used if sum_total <= 0 else sum_total, eff_remain)
    eff_used = max(sum_used, max(0.0, eff_total - eff_remain)) if eff_total > 0 else 0.0
    ov_pct = min(100.0, max(0.0, round(eff_used * 100.0 / eff_total, 1))) if eff_total > 0 else 0.0

    if eff_total > 0 or top_rem_raw is not None:
        # credits_total 保留数值类型，便于上游与校验直接按数值读取。
        out["credits_total"] = eff_remain
        out["credits_capacity"] = _fmt_credit_num(eff_total)
        out["credits_used"] = _fmt_credit_num(eff_used)
        out["credits_used_pct"] = ov_pct

    out["credit_groups"] = [
        {
            "name": gi["name"],
            "kind": gi["kind"],
            "package_code": gi["package_code"],
            "label": gi["label"],
            "remain": gi["remain"],
            "total": gi["total"],
            "used": gi["used"],
            "used_pct": gi["used_pct"],
            "packs": gi["packs"],
        }
        for gi in group_items
    ]

    windows: list[dict[str, Any]] = []
    if len(group_items) >= 2 and eff_total > 0:
        windows.append(
            {
                "label": "总可用积分 (Credits)",
                "used_pct": ov_pct,
                "value_text": f"剩余 {_fmt_credit_num(eff_remain)} / {_fmt_credit_num(eff_total)} (已用 {_fmt_credit_num(eff_used)}, {_fmt_pct(ov_pct)})",
                "reset_at_iso": "",
                "is_primary": True,
            }
        )
        for gi in group_items:
            windows.append(
                {
                    "label": gi["label"],
                    "used_pct": gi["used_pct"],
                    "value_text": gi["value_text"],
                    "reset_at_iso": gi["reset_at_iso"],
                    "expires_at_iso": "",
                }
            )
    elif len(group_items) == 1:
        gi = group_items[0]
        windows.append(
            {
                "label": gi["label"],
                "used_pct": gi["used_pct"],
                "value_text": gi["value_text"],
                "reset_at_iso": gi["reset_at_iso"],
                "expires_at_iso": "",
                "is_primary": True,
            }
        )
    elif out["credits_total"] is not None:
        windows.append(
            {
                "label": "可用积分 (Credits)",
                "used_pct": 0.0,
                "value_text": f"剩余 {out['credits_total']} Credits",
                "reset_at_iso": "",
                "is_primary": True,
            }
        )

    out["windows"] = windows
    rows = _workbuddy_package_rows(detail)
    if rows is None:
        rows = raw_groups or body.get("Packages") or body.get("packages") or []
    return merge_workbuddy_expiries(out, rows)


# WorkBuddy 双站主机名白名单：仅精确匹配或点号后缀匹配，避免伪造后缀域名误判。
_WORKBUDDY_INTL_HOSTS = ("workbuddy.ai", "codebuddy.ai")
_WORKBUDDY_CHINA_HOSTS = ("codebuddy.cn", "workbuddy.cn", "copilot.tencent.com")


def workbuddy_site_from_domain(value: Any) -> str:
    """从域名或 URL 中精确识别 WorkBuddy 站点；无法识别时返回空串。"""
    text = str(value or "").strip()
    if not text:
        return ""
    try:
        parsed = urlsplit(text if "://" in text else "//" + text)
        host = (parsed.hostname or "").lower().rstrip(".")
    except ValueError:
        return ""
    if not host:
        return ""

    def _matches(domains: tuple[str, ...]) -> bool:
        return any(host == domain or host.endswith("." + domain) for domain in domains)

    if _matches(_WORKBUDDY_INTL_HOSTS):
        return "International"
    if _matches(_WORKBUDDY_CHINA_HOSTS):
        return "China"
    return ""


def inspect_workbuddy_local_auth(home: Path) -> dict[str, Any]:
    """Locate WorkBuddy / CodeBuddy CLI credentials under ~/.local/share/CodeBuddyExtension or ~/.codebuddy."""
    result: dict[str, Any] = {
        "logged_in": False,
        "access_token": "",
        "uid": "",
        "account": "",
        "domain": "",
        "site": "China",
        "endpoint": "https://copilot.tencent.com",
        "detail": "尚未登录 WorkBuddy CLI",
    }

    candidate_files: list[Path] = []
    ext_auth_dir = home / ".local" / "share" / "CodeBuddyExtension" / "Data" / "Public" / "auth"
    if ext_auth_dir.exists():
        candidate_files.extend(sorted(ext_auth_dir.glob("*"), key=lambda p: p.stat().st_mtime, reverse=True))

    for dname in (".codebuddy", ".workbuddy"):
        cdir = home / dname
        if cdir.exists():
            for pat in ("*auth*", "*cred*", "*.info", "local_storage/*.info", "settings.json", "settings.local.json"):
                candidate_files.extend(cdir.glob(pat))

    cb_root_json = home / ".codebuddy.json"
    if cb_root_json.exists():
        candidate_files.append(cb_root_json)

    def _extract_tokens(obj: Any) -> None:
        if not isinstance(obj, dict) or result["logged_in"]:
            return
        auth_sub = obj.get("auth") if isinstance(obj.get("auth"), dict) else obj
        acct_sub = obj.get("account") if isinstance(obj.get("account"), dict) else obj
        env_sub = obj.get("env") if isinstance(obj.get("env"), dict) else {}

        tok = (
            auth_sub.get("accessToken")
            or auth_sub.get("access_token")
            or obj.get("accessToken")
            or obj.get("access_token")
            or obj.get("apiKey")
            or env_sub.get("CODEBUDDY_API_KEY")
            or ""
        )
        if isinstance(tok, str) and len(tok.strip()) >= 8:
            result["logged_in"] = True
            result["access_token"] = tok.strip()
            dom = str(auth_sub.get("domain") or auth_sub.get("endpoint") or acct_sub.get("domain") or "").strip()
            result["domain"] = dom
            detected_site = workbuddy_site_from_domain(dom)
            if detected_site == "International":
                result["site"] = "International"
                # 国际站保留凭证中的实际域名，仅在其未带协议时补充 HTTPS。
                if dom.startswith(("https://", "http://")):
                    result["endpoint"] = dom.rstrip("/")
                else:
                    result["endpoint"] = f"https://{dom.rstrip('/')}"
            elif detected_site == "China":
                result["site"] = "China"
                if dom.startswith(("https://", "http://")):
                    result["endpoint"] = dom.rstrip("/")
                elif dom and "tencent.sso." not in dom:
                    result["endpoint"] = f"https://{dom.rstrip('/')}"
            elif dom.startswith(("https://", "http://")):
                result["endpoint"] = dom.rstrip("/")
            elif dom and "tencent.sso." not in dom:
                result["endpoint"] = f"https://{dom.rstrip('/')}"

            uid_val = str(acct_sub.get("uid") or acct_sub.get("userId") or "")
            result["uid"] = uid_val
            user_label = (
                acct_sub.get("nickname")
                or acct_sub.get("userName")
                or acct_sub.get("email")
                or ""
            )
            result["account"] = str(user_label) if str(user_label) != uid_val else ""
            site_cn = "中国站" if result["site"] == "China" else "国际站"
            result["detail"] = f"WorkBuddy {site_cn}已就绪" + (f" ({user_label})" if user_label else "")
            return

        for v in obj.values():
            if isinstance(v, dict):
                _extract_tokens(v)
            elif isinstance(v, list):
                for item in v[:8]:
                    if isinstance(item, dict):
                        _extract_tokens(item)

    for fp in candidate_files:
        if not fp.is_file():
            continue
        try:
            raw = fp.read_text(encoding="utf-8", errors="replace").strip()
            if not raw:
                continue
            parsed = json.loads(raw)
            _extract_tokens(parsed)
            if result["logged_in"]:
                break
        except Exception:
            continue

    return result


def build_workbuddy_headers(auth: dict[str, Any]) -> dict[str, str]:
    headers = {
        "Authorization": f"Bearer {auth.get('access_token', '')}",
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "CodeBuddyCLI/2.188.0",
    }
    uid = str(auth.get("uid") or "").strip()
    if uid:
        headers["X-User-Id"] = uid
    dom = str(auth.get("domain") or "").strip()
    if not dom and auth.get("endpoint"):
        dom = urlsplit(str(auth["endpoint"])).hostname or ""
    if dom:
        headers["X-Domain"] = dom
    return headers


def inspect_kimi_local_auth(home: Path, db: HubDatabase | None = None) -> dict[str, Any]:
    """Inspect Kimi Code CLI 2.10.0 credentials, with legacy CLI compatibility."""
    home = Path(home)
    result: dict[str, Any] = {
        "logged_in": False,
        "mode": "",
        "token": "",
        "account": "",
        "detail": "尚未登录 Kimi Code（支持终端扫码或填入 sk-kimi- 密钥）",
    }
    cn_base_url = "https://api.kimi.com/coding/v1"
    global_base_url = "https://api.kimi.ai/coding/v1"

    if db is not None:
        kcfg = get_kimi_config(db, include_secret=True)
        k_key = str(kcfg.get("api_key") or "").strip()
        if k_key:
            masked = str(kcfg.get("masked_key") or "")
            result.update(logged_in=True, mode="api_key", token=k_key, account=masked,
                          region="mainland-cn", base_url=cn_base_url,
                          detail=f"Kimi API Key 已就绪 ({masked})")
            return result

    def _mtime(path: Path) -> float:
        try:
            return path.stat().st_mtime
        except OSError:
            return 0.0

    def _credential_candidates(folder: Path, preferred: str = "", *, include_root: bool = True) -> list[Path]:
        candidates: list[Path] = []
        credentials = folder / "credentials"
        if credentials.is_dir():
            candidates.extend(credentials.glob("*.json"))
        if include_root and folder.is_dir():
            candidates.extend(folder.glob("*.json"))
        return sorted(
            (path for path in candidates if path.is_file()),
            key=lambda path: (0 if preferred and path.name == preferred else 1, -_mtime(path), path.name),
        )

    def _inspect_credentials(candidates: list[Path], *, region: str = "", base_url: str = "") -> dict[str, Any] | None:
        for path in candidates:
            try:
                data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(data, dict) or str(data.get("revoked_reason_code") or "").strip():
                continue
            token = str(data.get("access_token") or data.get("accessToken") or
                        data.get("api_key") or data.get("token") or "").strip()
            if len(token) < 8:
                continue
            account = str(data.get("email") or data.get("user_id") or data.get("name") or "")
            user = data.get("user")
            if not account and isinstance(user, dict):
                account = str(user.get("email") or user.get("id") or user.get("name") or "")
            found = dict(result)
            found.update(
                logged_in=True,
                mode="oauth",
                token=token,
                account=account,
                detail="Kimi Code OAuth 已授权" + (f" ({account})" if account else ""),
            )
            found_region = region or str(data.get("region") or "").strip()
            found_base_url = base_url or str(data.get("base_url") or "").strip()
            if found_region:
                found["region"] = found_region
            if found_base_url:
                found["base_url"] = found_base_url
            return found
        return None

    # 2.10.0 将凭据迁至 .kimi-code；region 文件决定默认站点与凭据优先级。
    code_home = home / ".kimi-code"
    region = "mainland-cn"
    try:
        raw_region = (code_home / "region").read_text(encoding="utf-8", errors="replace").strip().strip("'\"").lower()
        if raw_region == "global":
            region = "global"
    except OSError:
        pass
    if region == "global":
        preferred, base_url = "kimi-code-env-", global_base_url
    else:
        preferred, base_url = "kimi-code.json", cn_base_url
    # global 环境凭据是带后缀的文件名，mainland 则优先精确文件名。
    if region == "global":
        new_candidates = _credential_candidates(code_home, include_root=False)
        new_candidates.sort(key=lambda path: (0 if path.name.startswith(preferred) else 1, -_mtime(path), path.name))
    else:
        new_candidates = _credential_candidates(code_home, preferred, include_root=False)
    found = _inspect_credentials(new_candidates, region=region, base_url=base_url)
    if found:
        return found

    # 部分 2.10.0 配置直接使用 config.toml 中的 API Key。
    config_file = code_home / "config.toml"
    if config_file.is_file():
        try:
            with config_file.open("rb") as handle:
                config_data = tomllib.load(handle)

            def _find_api_key(value: Any) -> str:
                if isinstance(value, dict):
                    direct = str(value.get("api_key") or "").strip()
                    if direct:
                        return direct
                    for child in value.values():
                        nested = _find_api_key(child)
                        if nested:
                            return nested
                elif isinstance(value, list):
                    for child in value:
                        nested = _find_api_key(child)
                        if nested:
                            return nested
                return ""

            config_key = _find_api_key(config_data)
            if config_key:
                result.update(logged_in=True, mode="api_key", token=config_key,
                              region=region, base_url=base_url,
                              detail="Kimi Code API Key 已配置")
                return result
        except (OSError, ValueError, tomllib.TOMLDecodeError):
            pass

    # 向后兼容旧版 ~/.kimi/credentials/*.json 与 ~/.kimi/*.json。
    found = _inspect_credentials(_credential_candidates(home / ".kimi"))
    return found or result


def _scrub_muse_subs_usage(val: Any) -> Any:
    """递归剔除订阅用量快照中可能夹带的敏感凭据字段，确保绝不外泄明文 token/key。"""
    if isinstance(val, dict):
        cleaned: dict[str, Any] = {}
        for k, v in val.items():
            k_low = str(k).lower()
            if any(sec in k_low for sec in ("token", "api_key", "apikey", "secret", "password", "authorization")):
                continue
            if k_low == "key" and isinstance(v, str):
                continue
            cleaned[str(k)] = _scrub_muse_subs_usage(v)
        return cleaned
    if isinstance(val, list):
        return [_scrub_muse_subs_usage(item) for item in val[:16]]
    return val


def inspect_muse_local_auth(home: Path) -> dict[str, Any]:
    """检查本地 Muse CLI 授权文件，仅返回脱敏状态与套餐信息，严禁包含任何明文 token/key。"""
    base = Path(home)
    result: dict[str, Any] = {
        "logged_in": False,
        "auth_mode": "",
        "account": "",
        "plan": "",
        "subs_usage": None,
    }
    candidates = (
        base / ".config" / "muse" / "auth.json",
        base / ".muse" / "auth.json",
        base / ".local" / "share" / "muse" / "auth.json",
    )

    for fp in candidates:
        if not fp.is_file():
            continue
        try:
            raw = fp.read_text(encoding="utf-8", errors="replace").strip()
            if not raw:
                continue
            data = json.loads(raw)
        except Exception:
            continue
        if not isinstance(data, dict):
            continue

        providers = data.get("providers") if isinstance(data.get("providers"), dict) else {}
        meta_prov = providers.get("meta") if isinstance(providers.get("meta"), dict) else {}
        minted = (
            meta_prov.get("minted_key")
            if isinstance(meta_prov.get("minted_key"), dict)
            else (
                meta_prov.get("MintedKey")
                if isinstance(meta_prov.get("MintedKey"), dict)
                else (
                    data.get("minted_key")
                    if isinstance(data.get("minted_key"), dict)
                    else (data.get("MintedKey") if isinstance(data.get("MintedKey"), dict) else {})
                )
            )
        )
        sources = [s for s in (meta_prov, minted, data) if isinstance(s, dict) and s]

        mechanism = str(meta_prov.get("mechanism") or data.get("mechanism") or "").strip().lower()
        has_oauth_tok = any(
            isinstance(src.get(k), str) and bool(src.get(k).strip())
            for src in (meta_prov, data)
            for k in ("access_token", "accessToken", "refresh_token", "refreshToken")
        )
        has_api_key = any(
            isinstance(src.get(k), str) and bool(src.get(k).strip())
            for src in sources
            for k in ("api_key", "apiKey")
        ) or (isinstance(minted.get("key"), str) and bool(minted.get("key").strip()))

        logged_in = False
        auth_mode = ""
        if mechanism == "api_key":
            if has_api_key or has_oauth_tok:
                logged_in = True
                auth_mode = "api_key"
        elif mechanism == "oauth":
            if has_oauth_tok or has_api_key:
                logged_in = True
                auth_mode = "oauth"
        elif has_oauth_tok:
            logged_in = True
            auth_mode = "oauth"
        elif has_api_key:
            logged_in = True
            auth_mode = "api_key"

        if not logged_in:
            continue

        acct = ""
        for src in sources:
            for k in ("user_email", "userEmail", "email", "user_full_name", "userFullName", "account"):
                val = src.get(k)
                if isinstance(val, str) and val.strip():
                    acct = val.strip()
                    break
            if acct:
                break

        plan = ""
        for src in sources:
            for k in ("subs_tier_name", "subsTierName", "subs_tier_id", "subsTierId", "plan", "tier"):
                val = src.get(k)
                if isinstance(val, str) and val.strip():
                    plan = val.strip()
                    break
            if plan:
                break

        subs_usage: dict[str, Any] | None = None
        for src in sources:
            su = src.get("subs_usage") if isinstance(src.get("subs_usage"), dict) else src.get("subsUsage")
            if isinstance(su, dict):
                subs_usage = _scrub_muse_subs_usage(su)
                break

        return {
            "logged_in": True,
            "auth_mode": auth_mode,
            "account": acct,
            "plan": plan,
            "subs_usage": subs_usage,
        }

    return result


def _apply_muse_reset(win: dict[str, Any], target: dict[str, Any]) -> None:
    """统一提取 Muse 窗口的毫秒/秒级时间戳或 ISO 重置时间。"""
    raw_reset = win.get("resetsAtMs")
    if raw_reset is None:
        raw_reset = win.get("resets_at")
    if raw_reset is None:
        raw_reset = win.get("resetsAt") if win.get("resetsAt") is not None else win.get("reset_at")
    if isinstance(raw_reset, (int, float)) and not isinstance(raw_reset, bool):
        v = float(raw_reset)
        if math.isfinite(v):
            if v > 1e11:
                target["reset_at"] = int(v / 1000)
            elif v > 1e9:
                target["reset_at"] = int(v)
    elif isinstance(raw_reset, str) and raw_reset.strip():
        target["reset_at_iso"] = raw_reset.strip()


def parse_muse_usage_payload(
    ud: Any,
    auth_meta: dict[str, Any] | None = None,
    raw_txt: str = "",
    *,
    returncode: int | None = None,
) -> dict[str, Any]:
    """解析 muse-bin 1.4.25 SubscriptionUsageSnapshot 及旧版窗口结构。"""
    meta = auth_meta if isinstance(auth_meta, dict) else {}
    if isinstance(ud, str):
        if not raw_txt:
            raw_txt = ud
        try:
            ud = json.loads(ud)
        except Exception:
            ud = None
    ud_dict = ud if isinstance(ud, dict) else {}

    combined_low = " ".join(
        part
        for part in (
            raw_txt or "",
            json.dumps(ud_dict, ensure_ascii=False) if ud_dict else "",
            str(meta.get("auth_mode") or ""),
        )
        if part
    ).lower()

    not_logged = "not logged in" in combined_low or "unauthenticated" in combined_low
    no_usage_markers = ("the server sent no usage data", "server_sent_no_usage", "no_allowance")
    has_no_usage_hint = any(m in combined_low for m in no_usage_markers)
    is_api_key = meta.get("auth_mode") == "api_key" or "api_key" in combined_low

    if meta.get("logged_in"):
        logged_in = True
    elif returncode is not None:
        logged_in = returncode == 0 and not not_logged
    else:
        logged_in = not not_logged and bool(ud_dict or has_no_usage_hint or is_api_key)

    from_cached_auth = False
    if isinstance(ud_dict.get("allowance"), dict):
        snap = ud_dict["allowance"]
    elif isinstance(ud_dict.get("subs_usage"), dict):
        snap = ud_dict["subs_usage"]
    elif isinstance(ud_dict.get("subsUsage"), dict):
        snap = ud_dict["subsUsage"]
    elif isinstance(meta.get("subs_usage"), dict):
        snap = meta["subs_usage"]
        from_cached_auth = True
    else:
        snap = ud_dict
    if isinstance(snap, dict) and isinstance(snap.get("allowance"), dict):
        snap = snap["allowance"]
    if not isinstance(snap, dict):
        snap = {}

    plan = ""
    for src in (ud_dict, snap, meta):
        if not isinstance(src, dict):
            continue
        for k in ("plan", "subs_tier_name", "subsTierName", "tier", "subscription", "subs_tier_id", "subsTierId"):
            val = src.get(k)
            if isinstance(val, str) and val.strip():
                plan = val.strip()
                break
        if plan:
            break

    account = ""
    for src in (ud_dict, snap, meta):
        if not isinstance(src, dict):
            continue
        for k in ("user_email", "userEmail", "email", "account", "user", "user_full_name", "userFullName"):
            val = src.get(k)
            if isinstance(val, str) and val.strip():
                account = val.strip()
                break
        if account:
            break

    windows: list[dict[str, Any]] = []
    win = snap.get("window")
    if isinstance(win, dict):
        pct_raw = win.get("usedPercent") if win.get("usedPercent") is not None else win.get("used_percent")
        if pct_raw is None:
            pct_raw = win.get("utilization") if win.get("utilization") is not None else win.get("percent_used")
        if pct_raw is not None:
            raw_dur = (win.get("windowDurationMins") or win.get("windowDurationMinutes")
                       or win.get("window_duration_mins"))
            dur_mins = int(_safe_float(raw_dur)) if raw_dur is not None else 0
            # 上游缺失窗口时长时不再伪造 300 分钟，优先使用上游名称或通用标签。
            if dur_mins <= 0:
                lbl = str(win.get("name") or win.get("label") or win.get("title") or "订阅配额窗口")
                w_kind = str(win.get("window") or "")
            elif dur_mins == 300:
                lbl = "5 小时窗口"
                w_kind = "5h"
            elif dur_mins % 1440 == 0:
                lbl = f"{dur_mins // 1440} 天窗口"
                w_kind = f"{dur_mins // 1440}d"
            elif dur_mins % 60 == 0:
                lbl = f"{dur_mins // 60} 小时窗口"
                w_kind = f"{dur_mins // 60}h"
            else:
                lbl = f"{dur_mins} 分钟窗口"
                w_kind = f"{dur_mins}m"
            w_item: dict[str, Any] = {
                "label": lbl,
                "used_pct": min(100.0, max(0.0, round(_safe_float(pct_raw), 1))),
            }
            if w_kind:
                w_item["window"] = w_kind
            _apply_muse_reset(win, w_item)
            windows.append(w_item)

    wk = snap.get("weekly")
    if isinstance(wk, dict):
        pct_raw = wk.get("usedPercent") if wk.get("usedPercent") is not None else wk.get("used_percent")
        if pct_raw is None:
            pct_raw = wk.get("utilization") if wk.get("utilization") is not None else wk.get("percent_used")
        if pct_raw is not None:
            wk_item: dict[str, Any] = {
                "label": str(wk.get("name") or wk.get("label") or wk.get("title") or "7 天周限额"),
                "window": "weekly",
                "used_pct": min(100.0, max(0.0, round(_safe_float(pct_raw), 1))),
            }
            _apply_muse_reset(wk, wk_item)
            windows.append(wk_item)

    if not windows:
        raw_wins = (
            ud_dict.get("windows")
            or ud_dict.get("allowances")
            or ud_dict.get("limits")
            or snap.get("windows")
            or snap.get("allowances")
            or snap.get("limits")
            or []
        )
        if isinstance(raw_wins, list):
            for w in raw_wins:
                if isinstance(w, dict):
                    pct = (
                        w.get("usedPercent")
                        if w.get("usedPercent") is not None
                        else (
                            w.get("used_percent")
                            if w.get("used_percent") is not None
                            else (w.get("utilization") if w.get("utilization") is not None else w.get("percent_used"))
                        )
                    )
                    if pct is not None:
                        w_entry: dict[str, Any] = {
                            "label": str(w.get("label") or w.get("name") or w.get("title") or "订阅配额窗口"),
                            "used_pct": min(100.0, max(0.0, round(_safe_float(pct), 1))),
                        }
                        if w.get("window"):
                            w_entry["window"] = str(w["window"])
                        _apply_muse_reset(w, w_entry)
                        if "reset_at" not in w_entry and "reset_at_iso" not in w_entry:
                            w_entry["reset_at_iso"] = ""
                        windows.append(w_entry)
        elif ud_dict.get("used_percent") is not None or ud_dict.get("usedPercent") is not None:
            pct = ud_dict.get("used_percent") if ud_dict.get("used_percent") is not None else ud_dict.get("usedPercent")
            w_entry = {
                "label": "订阅配额窗口",
                "used_pct": min(100.0, max(0.0, round(_safe_float(pct), 1))),
            }
            _apply_muse_reset(ud_dict, w_entry)
            if "reset_at" not in w_entry and "reset_at_iso" not in w_entry:
                w_entry["reset_at_iso"] = ""
            windows.append(w_entry)

    if windows:
        logged_in = True

    if not logged_in:
        return {
            "logged_in": False,
            "plan": "",
            "account": "",
            "windows": [],
            "source": "",
            "note": "尚未登录 Meta Muse CLI",
        }

    if not plan:
        plan = "API Key" if is_api_key else "Meta Muse"

    if windows:
        source = "本地凭据快照" if from_cached_auth else "官方 muse usage"
        note = ""
    elif is_api_key:
        source = "API Key"
        note = "API Key 模式已就绪（无订阅限额窗口）"
    elif has_no_usage_hint:
        source = "CLI 已授权"
        note = "已授权就绪，当前周期尚未产生订阅消耗记录"
    else:
        source = "CLI 已授权"
        note = ""

    return {
        "logged_in": True,
        "plan": plan,
        "account": account,
        "windows": windows,
        "source": source,
        "note": note,
    }


def has_local_auth(home, engine):
    home = Path(home)
    if engine in ('pi', 'openclaw'):
        from . import embedded_engines
        return embedded_engines.has_local_auth(engine, home)
    if engine == 'deepseek':
        # 优先委托 dsh_acp_server；模块缺失时按默认凭据文件位置兜底。
        try:
            from . import dsh_acp_server
            state = dsh_acp_server.has_dsh_auth(home)
            # 兼容返回 (bool, note) 或纯布尔的两种实现。
            return bool(state[0] if isinstance(state, tuple) else state)
        except Exception:
            credential = home / '.dsh' / '.credentials.yaml'
            try:
                return credential.is_file() and credential.stat().st_size > 0
            except OSError:
                return False
    if engine == 'kimi':
        return bool(inspect_kimi_local_auth(home).get('logged_in'))
    if is_workbuddy_engine(engine):
        auth = inspect_workbuddy_local_auth(home)
        if not auth.get('logged_in'):
            return False
        if engine == 'workbuddy_intl':
            return str(auth.get('site') or '') == 'International'
        return str(auth.get('site') or 'China') != 'International'
    if engine == 'muse':
        return bool(inspect_muse_local_auth(home).get('logged_in'))
    if engine == 'droid' and all((home / '.factory' / name).is_file() for name in ('auth.v2.file', 'auth.v2.key')):
        return True
    candidates = {
        # AGY 1.5.30 起统一 Google 登录改写 antigravity-oauth-token-unified，旧账号仍是原文件名。
        'agy': ['.gemini/antigravity-cli/antigravity-oauth-token', '.gemini/antigravity-cli/antigravity-oauth-token-unified',
                '.gemini/oauth_creds.json'],
        'droid': ['.factory/auth.json', '.factory/auth.encrypted', '.factory/credentials.json'],
        'codex': ['.codex/auth.json'],
        'claude': ['.claude/.credentials.json'],
    }
    if any(path.is_file() and path.stat().st_size for path in (home / name for name in candidates.get(engine, []))):
        return True
    if engine == 'claude':
        try:
            value = json.loads((home / '.claude.json').read_text(encoding='utf-8'))
            return isinstance(value, dict) and bool(value.get('oauthAccount'))
        except (OSError, ValueError, TypeError):
            return False
    return False


_droid_auth_cache = {}
_droid_cache_lock = Lock()


async def _probe_output(proc, timeout):
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
        return out
    except (TimeoutError, asyncio.CancelledError):
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        await proc.wait()
        raise


def _stat_signature(path):
    try:
        st = path.stat()
        return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns
    except OSError:
        return None


def _droid_auth_info(home: Path) -> tuple[str, bool, float | None]:
    """读取 Droid 本地 keyfile-v2 授权（仅返回 access_token、是否含 refresh_token 与 JWT 过期时间）。"""
    folder = home / '.factory'
    key_bytes = (folder / 'auth.v2.key').read_bytes()
    file_bytes = (folder / 'auth.v2.file').read_bytes()
    digest = hashlib.sha256(key_bytes + b'\0' + file_bytes).digest()
    with _droid_cache_lock:
        if digest in _droid_auth_cache:
            return _droid_auth_cache[digest]
    # 用同一份只读字节解密，避免摘要计算后文件被原生客户端替换。
    script = '''
        const fs = require('node:fs'), crypto = require('node:crypto');
        const [rawKey, file] = JSON.parse(fs.readFileSync(0, 'utf8'));
        const parts = file.trim().split(':');
        if (parts.length !== 3) process.exit(1);
        const [iv, tag, cipher] = parts.map(part => Buffer.from(part, 'base64'));
        let key = Buffer.from(rawKey, 'base64');
        if (key.length !== 32) {
            const text = key.toString('utf8').trim();
            key = Buffer.from(text, 'base64');
            if (key.length !== 32 || key.toString('base64') !== text) process.exit(1);
        }
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {authTagLength: 16});
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(cipher), decipher.final()]).toString().trim();
        const data = /^[{"]/.test(plain) ? JSON.parse(plain) : plain;
        const auth = data.tokens ?? data.auth ?? data;
        const token = typeof data === 'string' ? data : auth.access_token ?? auth.accessToken ?? auth.token;
        if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) process.exit(1);
        const hasRefresh = typeof data === 'object' && data !== null && Boolean(auth.refresh_token || auth.refreshToken);
        process.stdout.write(JSON.stringify({token, has_refresh: hasRefresh}));
    '''
    payload = json.dumps([base64.b64encode(key_bytes).decode('ascii'), file_bytes.decode('ascii')]).encode()
    env = cli_platform.ensure_runner_env({'HOME': str(folder.parent)}, default_home=folder.parent)
    result = subprocess.run(cli_platform.prepare_subprocess_command(['node', '-e', script], env=env),
                            input=payload, check=True, timeout=3, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            **cli_platform.subprocess_kwargs())
    parsed = json.loads(result.stdout.decode('ascii'))
    token = str(parsed['token'])
    claims = _decode_jwt_payload(token)
    exp = _safe_float(claims.get('exp')) if claims.get('exp') is not None else None
    info = token, bool(parsed.get('has_refresh')), exp if exp and exp > 1e9 else None
    with _droid_cache_lock:
        if digest not in _droid_auth_cache and len(_droid_auth_cache) >= 16:
            del _droid_auth_cache[next(iter(_droid_auth_cache))]
        _droid_auth_cache[digest] = info
    return info


def _droid_period_label(key: str) -> str:
    """把 Droid 上游周期键映射为友好名称，未知键直接保留原键名。"""
    mapping = {
        'fivehour': '5 小时窗口', 'five_hour': '5 小时窗口',
        'weekly': '7 天周限额', 'monthly': '月度限额', 'daily': '每日限额',
    }
    return mapping.get(str(key).replace('-', '').lower(), str(key))


def _droid_windows(payload):
    limits = payload.get('limits', payload)
    if not isinstance(limits, dict):
        return []
    prefixes = {'standard': 'Standard · ', 'core': 'Core · '}

    def _is_period(entry: Any) -> bool:
        return isinstance(entry, dict) and (entry.get('usedPercent') is not None
                                            or entry.get('used_percent') is not None)

    def _rows(group: dict, prefix: str) -> list[dict[str, Any]]:
        rows = []
        for key, entry in group.items():
            if not _is_period(entry):
                continue
            percent = entry.get('usedPercent') if entry.get('usedPercent') is not None else entry.get('used_percent')
            if type(percent) not in (int, float) or not 0 <= percent <= 100:
                continue
            label = str(entry.get('name') or entry.get('label') or _droid_period_label(key))
            rows.append(dict(label=prefix + label, used_pct=percent,
                             reset_at_iso=entry.get('windowEnd') or entry.get('window_end') or ''))
        return rows

    # 分组键名未知也照常遍历；值内部仍含周期字典即按分组展开，不再写死 standard/core。
    groups = [(prefixes.get(key, f'{key} · '), value) for key, value in limits.items()
              if isinstance(value, dict) and any(_is_period(item) for item in value.values())]
    rows = [row for prefix, group in groups for row in _rows(group, prefix)]
    # 兼容无分组的扁平结构；与分组结构并存时也保留顶层周期项。
    rows.extend(_rows(limits, ''))
    return rows


class QuotaInspector:
    """Queries official plan & rate-limit/credits windows across all 7 built-in engines."""

    # 引擎配额适配器注册表：适配器方法名、账号查询是否透传 force、主刷新是否透传 force。
    # 顺序以 ENGINE_SPECS 为准；Muse 主刷新沿用历史行为不强刷。
    _ENGINE_QUOTA_ADAPTERS: dict[str, tuple[str, bool, bool]] = {
        'openclaw': ('_local_card', False, False),
        'pi': ('_inspect_gateway_card', True, True),
        'droid': ('_inspect_droid_quota', True, True),
        'agy': ('_inspect_agy_quota', False, False),
        'codex': ('_inspect_codex_quota', True, True),
        'claude': ('_inspect_claude_quota', True, True),
        'kimi': ('_inspect_kimi_quota', False, False),
        'glm': ('_inspect_glm_quota', False, False),
        'workbuddy': ('_inspect_workbuddy_quota', True, True),
        'workbuddy_intl': ('_inspect_workbuddy_intl_quota', True, True),
        'muse': ('_inspect_muse_quota', True, False),
        # DeepSeek 官方凭据无订阅窗口，状态卡只展示安装态与凭据配置态。
        'deepseek': ('_local_card', False, False),
    }

    def __init__(
        self,
        exit_router: LocalExitProxyRouter,
        db: HubDatabase | None = None,
        wb_checkin: Any = None,
        extensions: Any = None,
    ) -> None:
        self.exit_router = exit_router
        self.db = db
        from .swr import Snapshot
        self.snapshot = Snapshot('quotas', 60, db)
        # 未显式注入签到管理器时，复用扩展注册表中登记的同一实例
        if wb_checkin is None and extensions is not None:
            wb_checkin = extensions.get('workbuddy_checkin')
        self.wb_checkin = wb_checkin
        self.extensions = extensions
        self.remote_quota_store = ProviderRemoteQuotaStore()
        self._remote_quota_force_lock = asyncio.Lock()
        self._remote_quota_force_generations: dict[str, int] = {}
        self._agy_live_cache = {}
        self._agy_query_errors = {}
        # 账号级最近一次失败时间；仅用于抑制后台自动预刷，不拦截手动查额。
        self._agy_query_failed_at: dict[str, float] = {}
        self._droid_refresh_at: dict[str, float] = {}
        # 远端单卡探测在途任务表：同一循环/引擎/绑定账号/强刷标志并发时复用在途结果，避免重复请求远端。
        self._inflight_cards: dict[tuple[Any, ...], asyncio.Task[dict[str, Any]]] = {}
        # 单账号按需实时探测的单飞表：同一循环/引擎/账号/归一化模型并发时共享同一笔探测。
        self._inflight_live_queries: dict[tuple[Any, ...], asyncio.Task[dict[str, Any]]] = {}
        # 单引擎额度刷新单飞表：按 (事件循环, 引擎, 账号, 模型) 合并并发请求。
        self._engine_refresh_tasks: dict[tuple[Any, ...], asyncio.Task[dict[str, Any]]] = {}
        # 每键最近一次刷新完成时间与卡片，用于 15 秒内直接返回缓存。
        self._engine_refresh_recent: dict[tuple[Any, ...], tuple[float, dict[str, Any]]] = {}
        # 全局额度刷新并发信号量（每个事件循环独立持有，上限恒为 2）。
        self._quota_refresh_semaphores: dict[int, asyncio.Semaphore] = {}

        self._clients = {}
        self._pool_keepers = {}
        self._claude_status = {}
        self._muse_signed_out = {}

    def _probe_exit_id(self, engine: str, account: str | None = None) -> str:
        """渠道出口优先；AGY 未绑定渠道时固定默认出口，其他引擎可复用账号出口。"""
        if self.db is not None:
            try:
                if gb.binding(self.db, engine):
                    return gb.effective_exit(self.db, engine) or ENGINE_SPECS[engine]['default_exit']
            except Exception:
                pass
            # AGY 额度是账号级轻量查询，未绑定渠道时不能误走账号级慢出口。
            if engine != 'agy':
                try:
                    # 显式传入账号时按该账号取固定出口，避免并发多账号探测取错出口。
                    target = account if account not in (None, "") else ea.active(self.db, engine)
                    acct_exit = ea.account_exit_id(self.db, engine, target)
                    # 非 WorkBuddy 忽略无效出口占位，只有当前出口表中的具体出口才生效。
                    if acct_exit and (is_workbuddy_engine(engine)
                                     or gb.resolve_effective_exit_id(acct_exit, engine) == acct_exit):
                        return acct_exit
                except Exception:
                    pass
        return ENGINE_SPECS[engine]['default_exit']

    def _quota_client(self, exit_id):
        loop = asyncio.get_running_loop()
        factory = httpx.AsyncClient
        proxy = self.exit_router.proxy_url_for(exit_id)
        key = loop, factory, proxy
        # 已关闭的事件循环及替换过的构造器不能复用旧传输层。
        for old in list(self._clients):
            if old[0].is_closed():
                self._clients.pop(old, None)
                self._pool_keepers.pop(old[0], None)
        client = self._clients.get(key)
        if client is None or client.is_closed:
            # 身份头只随请求发送，禁止共享连接池保存上游身份 Cookie。
            client = factory(proxy=proxy, trust_env=False,
                             cookies=CookieJar(policy=DefaultCookiePolicy(allowed_domains=())),
                             limits=httpx.Limits(keepalive_expiry=180, max_keepalive_connections=12))
            self._clients[key] = client
        if loop not in self._pool_keepers:
            self._pool_keepers[loop] = loop.create_task(self._pool_lifetime(loop))
        return client

    async def _quota_request(self, exit_id: str, method: str, url: str, **kwargs) -> httpx.Response:
        client = self._quota_client(exit_id)
        try:
            return await client.request(method, url, **kwargs)
        except (httpx.RemoteProtocolError, httpx.ReadError):
            # 并发请求可能已换池；只移除并关闭自己遇到的失效客户端。
            for key, pooled in self._clients.items():
                if pooled is client:
                    self._clients.pop(key)
                    try:
                        await client.aclose()
                    except Exception:
                        pass
                    break
            return await self._quota_client(exit_id).request(method, url, **kwargs)

    async def _pool_lifetime(self, loop):
        # 服务退出或 asyncio.run 结束时在所属循环内释放连接，不能跨循环关闭传输层。
        try:
            await loop.create_future()
        finally:
            clients = [self._clients.pop(k) for k in list(self._clients) if k[0] is loop]
            await asyncio.gather(*(c.aclose() for c in clients), return_exceptions=True)
            self._pool_keepers.pop(loop, None)

    def invalidate_cache(self) -> None:
        ea.invalidate_snapshots(self, 'snapshot')
        self.remote_quota_store.invalidate()
        self._engine_refresh_recent.clear()

    async def cancel_pending_refreshes(self) -> None:
        # 强刷及 AGY 探测有单飞保护，退出时也须显式取消内部任务。
        snapshots = getattr(self, '_account_snapshots', {}).get('snapshot')
        tasks = [snap.task for snap in (snapshots.values() if snapshots else (self.snapshot,))
                 if snap.task is not None and not snap.task.done()]
        # 单卡在途探测同样登记在这里，退出时一并取消并等待，避免跨事件循环遗留任务。
        inflight = [task for task in self._inflight_cards.values() if not task.done()]
        live_inflight = [task for task in self._inflight_live_queries.values() if not task.done()]
        engine_refresh = [task for task in self._engine_refresh_tasks.values() if not task.done()]
        for task in (*tasks, *inflight, *live_inflight, *engine_refresh):
            task.cancel()
        await asyncio.gather(*tasks, *inflight, *live_inflight, *engine_refresh,
                             cancel_agy_quota_probes(self.exit_router), return_exceptions=True)
        self._inflight_cards.clear()
        self._inflight_live_queries.clear()
        self._engine_refresh_tasks.clear()

    def agy_refresh_due(self, *, max_age: float) -> bool:
        account = ea.active(self.db, 'agy')
        failed_at = self._agy_query_failed_at.get(account)
        if isinstance(failed_at, (int, float)) and time.monotonic() - failed_at < AGY_QUERY_FAILURE_COOLDOWN_SECONDS:
            return False
        snap = (self.db.get_setting(ea.scoped(AGY_QUOTA_SETTING_KEY, account)) if self.db is not None
                else self._agy_live_cache.get(account))
        updated = snap.get('updated_at') if isinstance(snap, dict) else None
        return not isinstance(updated, (int, float)) or time.time() - updated >= max_age

    def _home(self, engine):
        return ea.home(engine, ea.active(self.db, engine), ea._default_home(engine))

    def _last_used_at_by_engine(self) -> dict[str, float]:
        """按引擎查询最近一次助手消息时间，SQL 精确命中 idx_messages_billing。"""
        if self.db is None:
            return {}
        try:
            with closing(self.db._reader()) as conn:
                rows = conn.execute(
                    "SELECT engine, MAX(created_at) AS last_used_at FROM messages "
                    "WHERE inherited=0 AND role='assistant' AND exit_id!='pc_imported' "
                    "GROUP BY engine"
                ).fetchall()
        except Exception:
            return {}
        result: dict[str, float] = {}
        for row in rows:
            try:
                engine = str(row['engine'] or '').strip()
                stamp = row['last_used_at']
            except Exception:
                engine = str(row[0] or '').strip()
                stamp = row[1] if len(row) > 1 else None
            if engine and isinstance(stamp, (int, float)) and not isinstance(stamp, bool):
                result[engine] = float(stamp)
        return result

    def _attach_quota_timestamps(self, cards: Any, *, now: float | None = None,
                                 last_used_map: dict[str, float] | None = None) -> list[dict[str, Any]]:
        """为每张额度卡片补齐 updated_at（Unix 秒）与按引擎的 last_used_at。"""
        stamp = time.time() if now is None else float(now)
        usage = self._last_used_at_by_engine() if last_used_map is None else last_used_map
        out: list[dict[str, Any]] = []
        for raw in cards if isinstance(cards, (list, tuple)) else ():
            if not isinstance(raw, dict):
                out.append(raw)
                continue
            card = dict(raw)
            updated = card.get('updated_at')
            if isinstance(updated, (int, float)) and not isinstance(updated, bool) and updated > 0:
                card['updated_at'] = float(updated)
            else:
                card['updated_at'] = stamp
            engine = str(card.get('engine') or '').strip()
            card['last_used_at'] = usage.get(engine)
            out.append(card)
        return out

    def _merge_engine_card(self, current: Any, engine: str, card: dict[str, Any]) -> list[dict[str, Any]]:
        """将单引擎最新卡片原位合并进配额快照列表。"""
        if isinstance(current, list):
            merged = [dict(item) if isinstance(item, dict) else item for item in current]
        else:
            merged = [self._local_card(key) for key in ENGINE_SPECS]
        for index, item in enumerate(merged):
            if isinstance(item, dict) and item.get('engine') == engine:
                merged[index] = dict(card)
                return merged
        merged.append(dict(card))
        return merged

    def _resolve_agy_query_model(self, model: str | None, account: str) -> str | None:
        """按显式模型、线程偏好、账号偏好和默认模型依次解析本次查额模型。"""
        model = valid_agy_model(model)
        if not model and self.db:
            row = self.db._connect().execute("SELECT preferred_model FROM threads WHERE preferred_engine='agy' ORDER BY updated_at DESC, id DESC LIMIT 1").fetchone()
            model = valid_agy_model(row[0] if row else None) or valid_agy_model(self.db.get_setting(ea.scoped('agy_default_model', account)))
        return model or valid_agy_model(ENGINE_SPECS['agy'].get('default_model'))

    def _record_agy_query_failure(self, account: str, error: str) -> None:
        """记录账号级失败时间，供后台自动预刷执行短冷却退避。"""
        self._agy_query_errors[account] = error
        self._agy_query_failed_at[account] = time.monotonic()

    async def _agy_query_timeout_result(self, model: str | None, home: Path | None = None) -> dict[str, Any]:
        """构造统一超时结果，同时保留历史成功快照并记录失败冷却。"""
        account = ea.active(self.db, 'agy')
        error = "Antigravity 配额查询超时"
        self._record_agy_query_failure(account, error)
        q_card = await self._inspect_agy_quota(home or self._home('agy'))
        q_card.update(stale=True, error=error, note=f"本次刷新未取到有效额度（{error}）")
        return {"ok": False, "error": error, "queried_model": model, "quota": q_card}

    async def _query_agy_quota_bound_once(self, model: str | None, account: str, home: Path) -> dict[str, Any]:
        """执行一次真实 AGY 探测并落盘对应账号快照。"""
        try:
            probed = await probe_agy_quota_interactive(
                self.exit_router, home, model=model, db=self.db, exit_id=self._probe_exit_id('agy'))
        except TimeoutError:
            probed = {"error": "Antigravity 配额查询超时"}
        except Exception as exc:
            probed = {"error": f"Antigravity 配额查询异常（{type(exc).__name__}）"}
        windows = probed.get("windows") or []
        error = probed.get("error")
        if probed.get("auth_required"):
            error = error or "Antigravity 尚未登录"
        elif not probed.get("ok") or not (
            windows or probed.get("credits") or probed.get("teams_quota")
            or probed.get("ai_credits") or probed.get("bucketless")
        ):
            # 上游只返回非 5h 新桶、Teams Quota/AI Credits 或仅返回点数时同样视为有效结果。
            error = error or ("未解析到任何有效额度窗口或点数" if not windows else "未解析到有效额度窗口")
        if not error:
            meta = _agy_metadata(probed)
            snap_payload = {
                **probed,
                "windows": windows,
                "tier": meta["tier"],
                "plan_name": meta["plan_name"],
                "multiplier": meta["multiplier"],
                "quota_multiplier": meta["quota_multiplier"],
                "personal_ultra_assumption": meta["personal_ultra_assumption"],
            }
            snap = {
                "queried_model": model,
                "windows": _agy_normalized_windows(snap_payload),
                "credits": probed.get("credits"),
                "tier": meta["tier"],
                "plan_name": meta["plan_name"],
                "teams_quota": probed.get("teams_quota"),
                "ai_credits": probed.get("ai_credits"),
                "bucketless": bool(probed.get("bucketless")),
                "multiplier": meta["multiplier"],
                "quota_multiplier": meta["quota_multiplier"],
                "personal_ultra_assumption": meta["personal_ultra_assumption"],
                "updated_at": time.time(),
                "stale": False,
                "error": None,
            }
            if self.db is not None:
                self.db.set_setting(ea.scoped(AGY_QUOTA_SETTING_KEY, account), snap)
            self._agy_live_cache[account] = snap
            self._agy_query_failed_at.pop(account, None)
        else:
            self._record_agy_query_failure(account, error)
        self._agy_query_errors[account] = error
        # 汇总读取时单独替换 AGY 卡，无须让刚预刷的其他引擎快照失效。
        q_card = await self._inspect_agy_quota(home)
        if not error:
            q_card["note"] = "本次查询已取得实时额度"
        return {"ok": not error, "error": error, "queried_model": model, "quota": q_card}

    async def _query_agy_quota_bound(self, model: str | None = None) -> dict[str, Any]:
        """在当前已绑定的 AGY 账号上下文中执行配额探测并落盘对应账号快照。"""
        account = ea.active(self.db, 'agy')
        model = self._resolve_agy_query_model(model, account)
        home = self._home('agy')
        try:
            return await asyncio.wait_for(
                self._query_agy_quota_bound_once(model, account, home),
                timeout=AGY_QUOTA_QUERY_TIMEOUT_SECONDS,
            )
        except TimeoutError:
            return await self._agy_query_timeout_result(model, home)

    @ea.pinned
    async def query_agy_quota_now(self, model: str | None = None, account: str | None = None) -> dict[str, Any]:
        async def _guarded_query() -> dict[str, Any]:
            try:
                # 外层再兜底整体耗时，直接替换 _query_agy_quota_bound 的实现也不能绕过超时保护。
                return await asyncio.wait_for(
                    self._query_agy_quota_bound(model=model),
                    timeout=AGY_QUOTA_QUERY_TIMEOUT_SECONDS,
                )
            except TimeoutError:
                return await self._agy_query_timeout_result(model)

        if account not in (None, ""):
            chosen = ea.choose(self.db, "agy", str(account).strip())
            with ea.bound(self.db, "agy", chosen):
                return await _guarded_query()
        return await _guarded_query()

    def _invalidate_active_quota_snapshot(self) -> None:
        """目标账号为当前活跃账号时定向失效额度短快照，避免继续读取过期的 60 秒缓存。"""
        try:
            ea.invalidate_snapshots(self, 'snapshot')
        except Exception:
            pass
        snap = getattr(self, 'snapshot', None)
        if snap is not None:
            snap.invalidate()

    async def _inspect_engine_account_card(self, engine: str, *, force: bool, model: str | None) -> dict[str, Any]:
        """在当前已绑定账号上下文中分发一次单引擎实时额度探测。"""
        adapter, account_force, _ = self._ENGINE_QUOTA_ADAPTERS.get(engine, ('_local_card', False, False))
        method = getattr(self, adapter, None)
        if method is None:
            raise ValueError(f"{engine} 缺少配额探测适配器")
        home = self._home(engine)
        if adapter == '_inspect_glm_quota':
            return await method()
        if account_force:
            return await method(home, force=force)
        return await method(home)

    @ea.pinned
    async def inspect_engine_account(
        self,
        engine: str,
        account: str | None = None,
        *,
        force: bool = True,
        model: str | None = None,
    ) -> dict[str, Any]:
        """单账号按需实时探测官方额度，带账号上下文隔离与并发单飞保护。"""
        if engine not in LIVE_QUOTA_ENGINES:
            return {"ok": False, "error": "该引擎不支持按需额度探测", "engine": engine}
        raw_account = str(account).strip() if account not in (None, "") else ""
        try:
            if raw_account:
                if self.db is not None:
                    target_account = ea.choose(self.db, engine, raw_account)
                else:
                    target_account = raw_account
            else:
                target_account = ea.active(self.db, engine) if self.db is not None else ea.DEFAULT
        except ValueError as exc:
            return {"ok": False, "engine": engine, "account": raw_account, "error": str(exc)}
        active_id = ea.active(self.db, engine) if self.db is not None else ea.DEFAULT

        # AGY 复用既有 query_agy_quota_now 的单飞与落盘缓存，不重复搭建第二套探测。
        if engine == "agy":
            with ea.bound(self.db, engine, target_account):
                try:
                    data = await self.query_agy_quota_now(model=model, account=target_account)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    return {
                        "ok": False, "engine": engine, "account": target_account, "card": {},
                        "error": f"Antigravity 配额查询异常（{type(exc).__name__}）",
                    }
                raw_card = data.get("quota") if isinstance(data, dict) else None
                card = dict(raw_card) if isinstance(raw_card, dict) else {}
            _mark_live_query_support(card, engine)
            if card:
                card.setdefault('engine', engine)
                card = self._attach_quota_timestamps([card])[0]
            ok = bool(data.get("ok")) if isinstance(data, dict) else False
            error = data.get("error") if isinstance(data, dict) else "Antigravity 配额查询失败"
            if not ok and not error:
                error = "Antigravity 配额查询失败"
            if target_account == active_id:
                self._invalidate_active_quota_snapshot()
            return {
                "ok": ok, "engine": engine, "account": target_account,
                "card": card, "error": error,
            }

        loop = asyncio.get_running_loop()
        norm_model = str(model or "").strip().lower()
        key = (id(loop), engine, target_account, norm_model)

        async def _probe_once() -> dict[str, Any]:
            with ea.bound(self.db, engine, target_account):
                try:
                    raw_card = await self._inspect_engine_account_card(engine, force=force, model=model)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    return {
                        "ok": False, "engine": engine, "account": target_account, "card": {},
                        "error": f"配额探测异常（{type(exc).__name__}）",
                    }
            card = dict(raw_card) if isinstance(raw_card, dict) else {}
            _mark_live_query_support(card, engine)
            if card:
                card.setdefault('engine', engine)
                card = self._attach_quota_timestamps([card])[0]
            error = str(card.get("error") or "").strip()
            if not error and card.get("logged_in") is False:
                error = str(card.get("note") or "未登录或未配置凭据").strip()
            ok = not error
            if target_account == active_id:
                self._invalidate_active_quota_snapshot()
            return {
                "ok": ok, "engine": engine, "account": target_account,
                "card": card, "error": error or None,
            }

        def _clone_result(result: dict[str, Any]) -> dict[str, Any]:
            cloned = dict(result)
            if isinstance(cloned.get("card"), dict):
                cloned["card"] = dict(cloned["card"])
            return cloned

        existing = self._inflight_live_queries.get(key)
        if existing is not None and not existing.done():
            # 同一账号并发探测复用同一笔在途任务，避免重复触发上游查额接口。
            return _clone_result(await asyncio.shield(existing))
        task = loop.create_task(_probe_once())
        self._inflight_live_queries[key] = task

        def _cleanup(done: asyncio.Task[dict[str, Any]]) -> None:
            if self._inflight_live_queries.get(key) is done:
                self._inflight_live_queries.pop(key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(_cleanup)
        return _clone_result(await asyncio.shield(task))

    @staticmethod
    def _engine_installed(engine: str) -> bool:
        """检查核心引擎对应可执行文件是否存在于本机。"""
        binary = str((ENGINE_SPECS.get(engine) or {}).get('binary') or '').strip()
        return bool(binary and (Path(binary).is_file() or cli_platform.resolve_engine_binary(engine)))

    def _persist_credit_cards(self, engine: str, cards: list[dict[str, Any]], *,
                              prune: bool = False) -> None:
        """尽力把积分卡快照落盘，供发前预检零网络复用；失败绝不影响配额查询主流程。"""
        if self.db is None or not cards:
            return
        try:
            # 延迟导入，避免 account_failover 与 usage_core 在模块加载阶段互相依赖。
            from . import account_failover as af
            if any(af.is_credit_card(card) for card in cards):
                af.record_credit_quota_snapshots(self.db, engine, cards, prune=prune)
        except Exception:
            return

    async def _engine_quota_card(self, engine: str, force: bool = False, *,
                                 live_agy: bool = False, main_refresh: bool = False) -> dict[str, Any]:
        """按适配器注册表分发单个内置引擎的配额卡片，未安装且无网关绑定时直接跳过探测。"""
        installed = self._engine_installed(engine)
        if not installed and not gb.binding(self.db, engine):
            return self._local_card(engine)
        adapter, account_force, refresh_force = self._ENGINE_QUOTA_ADAPTERS.get(
            engine, ('_local_card', False, False))
        method = getattr(self, adapter, None)

        async def _probe() -> dict[str, Any]:
            # 实际探测逻辑保持原样，仅抽成协程以便在途任务单飞复用。
            if adapter == '_local_card' or method is None:
                card = self._local_card(engine)
            elif adapter == '_inspect_gateway_card':
                card = await self._inspect_gateway_card(engine, force=force)
            else:
                home = self._home(engine)
                if adapter == '_inspect_agy_quota':
                    if live_agy and has_local_auth(home, 'agy'):
                        try:
                            card = (await asyncio.wait_for(self._query_agy_quota_bound(), timeout=AGY_QUOTA_QUERY_TIMEOUT_SECONDS))['quota']
                        except Exception as exc:
                            reason = "Antigravity 配额查询超时" if isinstance(exc, TimeoutError) else "Antigravity 配额查询失败"
                            self._record_agy_query_failure(ea.active(self.db, 'agy'), reason)
                            card = dict(await self._inspect_agy_quota(home), stale=True, error=reason)
                    else:
                        card = await self._inspect_agy_quota(home)
                elif adapter == '_inspect_glm_quota':
                    card = await method()
                else:
                    card = await method(home, force=force) if (refresh_force if main_refresh else account_force) else await method(home)
            if isinstance(card, dict):
                card.setdefault('installed', installed)
                # 成功拿到积分卡时立即落一份当前账号快照，供下一轮发前预检零网络复用。
                if (self.db is not None
                        and card.get('logged_in') is not False
                        and (str(card.get('display_mode') or '') == 'credits'
                             or card.get('credits_total') is not None)):
                    try:
                        snap_card = dict(card)
                        snap_card['account_id'] = ea.active(self.db, engine)
                        self._persist_credit_cards(engine, [snap_card], prune=False)
                    except Exception:
                        # 账号解析或快照写入失败都不得影响配额卡片返回。
                        pass
                _mark_live_query_support(card, engine)
            return card

        # 本地卡片不涉及远端探测，直接返回以保持零额外开销，不进入单飞表。
        if adapter == '_local_card' or method is None:
            return await _probe()
        # live_agy=True 的 AGY 实时探测语义独立，不能与普通快照请求合并复用。
        if live_agy:
            return await _probe()

        loop = asyncio.get_running_loop()
        acct_id = ea.active(self.db, engine) if self.db is not None else ea.DEFAULT
        # 按实际生效的强刷标志建键：网关卡片只看 force，其余适配器按 main_refresh
        # 选择 refresh_force 或 account_force，避免实际请求强度不同的探测被误合并。
        if adapter == '_inspect_gateway_card':
            effective_force = bool(force)
        else:
            effective_force = bool(force) and (refresh_force if main_refresh else account_force)
        key = (loop, engine, acct_id, effective_force)
        existing = self._inflight_cards.get(key)
        if existing is not None and not existing.done():
            # 复用同一笔在途探测结果，返回浅拷贝避免调用方原地修改互相污染。
            return dict(await asyncio.shield(existing))
        task = loop.create_task(_probe())
        self._inflight_cards[key] = task

        def _cleanup(done: asyncio.Task[dict[str, Any]]) -> None:
            # 仅清理仍指向本任务的登记，避免误删后来者创建的同键新任务。
            if self._inflight_cards.get(key) is done:
                self._inflight_cards.pop(key, None)
            # 无人等待时也要消费非取消异常，避免“Task exception was never retrieved”。
            if not done.cancelled():
                done.exception()

        task.add_done_callback(_cleanup)
        # 首调用方同样使用 shield 等待：其被取消时不会误杀共享任务，后续等待者仍可复用结果。
        return dict(await asyncio.shield(task))

    @ea.pinned
    async def inspect_engine_accounts(self, engine: str, force: bool = False, *, live_agy: bool = False) -> list[dict[str, Any]]:
        """并发查询指定内置引擎下所有已登记账号的配额卡片与独立容量预测。"""
        group = ea.accounts(self.db, engine)
        eng_bindings = gb.bindings(self.db).get(engine, {})
        active_id = group.get("active", ea.DEFAULT)

        async def _inspect_single_account(item: dict[str, Any]) -> dict[str, Any]:
            acct_id = str(item["id"])
            with ea.bound(self.db, engine, acct_id):
                raw_card = await self._engine_quota_card(engine, force=force, live_agy=live_agy)
            card = dict(raw_card)
            card["account_id"] = acct_id
            card["account_label"] = str(item.get("name") or acct_id)
            card["is_active"] = acct_id == active_id
            card["gateway_binding"] = eng_bindings.get(acct_id)
            if is_workbuddy_engine(engine):
                if not card.get("site") and item.get("site"):
                    card["site"] = str(item.get("site") or "")
                if item.get("exit_id"):
                    card["exit_id"] = str(item.get("exit_id") or "")
            return card

        items = list(group.get("items") or [])
        results = await asyncio.gather(*(_inspect_single_account(it) for it in items), return_exceptions=True)
        cards = []
        for item, result in zip(items, results):
            if isinstance(result, asyncio.CancelledError):
                raise result
            if isinstance(result, Exception):
                acct_id = str(item["id"])
                binding = eng_bindings.get(acct_id)
                result = dict(engine=engine, name=ENGINE_SPECS[engine]["name"], account_id=acct_id,
                              account_label=str(item.get("name") or acct_id), is_active=acct_id == active_id,
                              gateway_binding=binding, windows=[], stale=True,
                              error="该账号配额查询失败")
                if isinstance(binding, dict):
                    result.update(
                        provider_id=str(binding.get("provider_id") or ""),
                        is_gateway_binding=True,
                        source="网关通道",
                    )
            cards.append(result)
        # 容量预测需读取历史样本，放到线程池执行，避免同步阻塞事件循环。
        enriched, _ = await asyncio.to_thread(attach_quota_forecasts, self.db, cards)
        for item_card in enriched:
            if isinstance(item_card, dict):
                item_card.setdefault("forecasts", [])
        enriched = self._attach_quota_timestamps(enriched)
        # 整轮探测结束后批量落盘积分快照，并按账号索引清理已删除账号。
        self._persist_credit_cards(engine, cards, prune=True)
        return enriched

    async def _fetch_remote_provider_quota(self, provider: dict, *, force: bool) -> dict | None:
        """查询单个渠道，并合并同一轮并发强刷，避免重复请求上游。"""
        if not force:
            return await self.remote_quota_store.fetch_provider(provider, self.exit_router, force=False)
        provider_id = str(provider.get('id') or '')
        generation = self._remote_quota_force_generations.get(provider_id, 0)
        async with self._remote_quota_force_lock:
            effective_force = self._remote_quota_force_generations.get(provider_id, 0) == generation
            result = await self.remote_quota_store.fetch_provider(
                provider, self.exit_router, force=effective_force,
            )
            if effective_force:
                self._remote_quota_force_generations[provider_id] = generation + 1
            return result

    async def fetch_custom_provider_remote_quotas(self, *, force: bool = False) -> dict[str, dict]:
        """拉取所有支持远端额度的自定义渠道，并复用引擎卡片使用的同一份缓存。"""
        if self.db is None:
            return {}
        providers = list_custom_providers(self.db, include_secret=True)
        if not force:
            return await self.remote_quota_store.fetch_all(providers, self.exit_router, force=False)
        generations = {
            str(provider.get('id') or ''): self._remote_quota_force_generations.get(
                str(provider.get('id') or ''), 0,
            )
            for provider in providers
        }
        async with self._remote_quota_force_lock:
            fresh, pending = [], []
            for provider in providers:
                provider_id = str(provider.get('id') or '')
                target = fresh if self._remote_quota_force_generations.get(provider_id, 0) != generations[provider_id] else pending
                target.append(provider)
            results = {}
            if fresh:
                results.update(await self.remote_quota_store.fetch_all(fresh, self.exit_router, force=False))
            if pending:
                results.update(await self.remote_quota_store.fetch_all(pending, self.exit_router, force=True))
                for provider in pending:
                    provider_id = str(provider.get('id') or '')
                    self._remote_quota_force_generations[provider_id] = generations[provider_id] + 1
            return results

    @ea.pinned
    async def get_all_quotas(self, force: bool = False, *, warm_after: float | None = None,
                             auto_refresh: bool | None = None) -> list[dict[str, Any]]:
        snap = ea.snapshot(self, 'snapshot', 'quotas', 60)
        initial = lambda: [self._local_card(key) for key in ENGINE_SPECS]
        if auto_refresh is None:
            # 默认读取路径只读缓存，不再自动触发后台全量刷新；显式 force=True 才强刷。
            auto_refresh = bool(force)
        cards = await snap.get(
            initial,
            lambda: self._refresh_quotas(bool(force)),
            bool(force),
            warm_after=None if force else warm_after,
            auto_refresh=bool(auto_refresh),
        )
        if not isinstance(cards, list):
            cards = initial()
        # 不再在每次读取时无条件重跑 _inspect_agy_quota；仅强刷或单引擎刷新时更新。
        return self._attach_quota_timestamps(cards)

    async def get_cached_quotas(self) -> list[dict[str, Any]]:
        """只读配额缓存；已有内存/持久化快照时直接返回，绝不触发后台刷新。"""
        return await self.get_all_quotas(force=False, auto_refresh=False)

    def _quota_refresh_semaphore(self) -> asyncio.Semaphore:
        """按事件循环取全局并发信号量，限制所有单引擎额度刷新并发不超过 2。"""
        loop = asyncio.get_running_loop()
        key = id(loop)
        semaphore = self._quota_refresh_semaphores.get(key)
        if semaphore is None:
            semaphore = asyncio.Semaphore(2)
            self._quota_refresh_semaphores[key] = semaphore
        return semaphore

    async def refresh_engine_quota(self, engine: str, *, model: str | None = None,
                                   account: str | None = None) -> dict[str, Any]:
        """单引擎单飞刷新并合并进当前 SWR 快照；多账号引擎传 account 时只刷该账号。"""
        engine = str(engine or '').strip()
        if engine not in ENGINE_SPECS:
            raise ValueError('不支持的引擎')
        raw_account = str(account).strip() if account not in (None, '') else ''
        if self.db is not None:
            target = (ea.choose(self.db, engine, raw_account, allow_initial_default=True)
                      if raw_account else ea.active(self.db, engine))
        else:
            target = raw_account or ea.DEFAULT
        norm_model = str(model or '').strip().lower()
        loop = asyncio.get_running_loop()
        key = (id(loop), engine, target, norm_model)
        recent = self._engine_refresh_recent.get(key)
        if recent is not None and time.monotonic() - recent[0] < ENGINE_REFRESH_COOLDOWN_SECONDS:
            return dict(recent[1])
        existing = self._engine_refresh_tasks.get(key)
        if existing is not None and not existing.done():
            return dict(await asyncio.shield(existing))

        semaphore = self._quota_refresh_semaphore()

        async def _do() -> dict[str, Any]:
            async with semaphore:
                if engine in LIVE_QUOTA_ENGINES:
                    with ea.bound(self.db, engine, target):
                        result = await self.inspect_engine_account(
                            engine, account=target, force=True, model=model,
                        )
                    raw_card = result.get('card') if isinstance(result, dict) else None
                    card = dict(raw_card) if isinstance(raw_card, dict) else {}
                    if not card:
                        card = self._local_card(engine)
                else:
                    with ea.bound(self.db, engine, target):
                        raw_card = await self._engine_quota_card(
                            engine, force=True, main_refresh=True,
                        )
                    card = dict(raw_card) if isinstance(raw_card, dict) else self._local_card(engine)
            card.setdefault('engine', engine)
            card.setdefault('installed', self._engine_installed(engine))
            card['account_id'] = target
            if not card.get('account_label'):
                label = target
                if self.db is not None:
                    try:
                        group = ea.accounts(self.db, engine)
                        for item in group.get('items') or []:
                            if str(item.get('id') or '') == target:
                                label = str(item.get('name') or target)
                                break
                    except Exception:
                        pass
                card['account_label'] = label
            active_id = ea.active(self.db, engine) if self.db is not None else ea.DEFAULT
            card['is_active'] = target == active_id
            _mark_live_query_support(card, engine)
            card = self._attach_quota_timestamps([card])[0]
            if engine != 'agy':
                card['updated_at'] = time.time()
            if self.db is not None:
                with ea.bound(self.db, fresh=True):
                    snap = ea.snapshot(self, 'snapshot', 'quotas', 60)
                    await snap.update_value(
                        lambda current: self._merge_engine_card(current, engine, card),
                    )
            else:
                snap = self.snapshot
                await snap.update_value(
                    lambda current: self._merge_engine_card(current, engine, card),
                )
            self._engine_refresh_recent[key] = (time.monotonic(), dict(card))
            return card

        task = loop.create_task(_do())
        self._engine_refresh_tasks[key] = task

        def _cleanup(done: asyncio.Task[dict[str, Any]]) -> None:
            if self._engine_refresh_tasks.get(key) is done:
                self._engine_refresh_tasks.pop(key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(_cleanup)
        return dict(await asyncio.shield(task))

    async def _inspect_gateway_card(self, key: str, *, force: bool = False) -> dict[str, Any]:
        """在本地网关卡片上合并绑定渠道的远端额度。"""
        card = self._local_card(key)
        if self.db is not None and (row := gb.binding(self.db, key)):
            provider = gb.provider_for_engine(self.db, key, include_secret=True)
            if supports_remote_quota(provider):
                rq = await self._fetch_remote_provider_quota(provider, force=force)
                card.update(to_quota_card_fields(
                    rq, provider_name=row.get('provider_name', ''), base_note=card.get('note', ''),
                ))
                # 远端余额查询与该引擎是否具备官方查额接口无关。
                card['can_query_live'] = True
                card['live_query_supported'] = True
        return card

    def _local_card(self, key):
        installed = self._engine_installed(key)
        live_supported = supports_live_quota_query(key)
        if row := gb.binding(self.db, key):
            # 网关通道卡片带上渠道标识，便于前端与汇总接口按渠道合并远端额度
            return dict(engine=key, name=ENGINE_SPECS[key]['name'], installed=installed, logged_in=True, windows=[],
                        can_query_live=False, live_query_supported=live_supported,
                        display_mode='status', source='网关通道',
                        provider_id=str(row.get('provider_id') or ''), is_gateway_binding=True,
                        plan=row['provider_name'], account=row['name'], note=gb.account_note(row))
        if not installed:
            return dict(engine=key, name=ENGINE_SPECS[key]['name'], installed=False, logged_in=False,
                        windows=[], can_query_live=False, live_query_supported=live_supported,
                        display_mode='status', note='本机未安装')
        if key in ('pi', 'openclaw'):
            from .embedded_engines import status
            return dict(status(key, self._home(key)), installed=installed,
                        live_query_supported=live_supported)
        if key == 'deepseek':
            # 委托 dsh_acp_server 返回安装态与凭据配置态，异常时退回文件探测。
            home = self._home(key)
            try:
                from . import dsh_acp_server
                state = dsh_acp_server.dsh_status(home, binary=ENGINE_SPECS['deepseek']['binary'])
                logged = bool(state.get('logged_in'))
                note = str(state.get('detail') or state.get('note') or '').strip()
            except Exception:
                logged = has_local_auth(home, key)
                note = ''
            return dict(engine=key, name=ENGINE_SPECS[key]['name'], installed=installed, logged_in=logged,
                        windows=[], can_query_live=False, live_query_supported=live_supported,
                        display_mode='status',
                        note=note or ('DeepSeek API Key 已配置' if logged else '尚未配置 DeepSeek API Key'))
        return dict(engine=key, name=ENGINE_SPECS[key]['name'], installed=True, logged_in=has_local_auth(self._home(key), key),
                    windows=[], can_query_live=False, live_query_supported=live_supported,
                    display_mode='status', note='本地凭据状态')

    async def _refresh_quotas(self, force):
        # 按 ENGINE_SPECS 顺序并发刷新，适配器注册表统一分发
        cards = await asyncio.gather(*(
            self._engine_quota_card(engine, force=force, main_refresh=True) for engine in ENGINE_SPECS
        ))
        return self._attach_quota_timestamps(list(cards))

    async def _refresh_droid_auth(self, home: Path) -> bool:
        """调用原生 droid doctor --checks auth 触发 WorkOS refresh_token 自动续期。"""
        key = str(home)
        now = time.monotonic()
        if now - self._droid_refresh_at.get(key, 0.0) < 60.0:
            return False
        binary = Path(str(ENGINE_SPECS['droid'].get('binary') or (home / '.local' / 'bin' / 'droid')))
        if not binary.is_file():
            return False
        self._droid_refresh_at[key] = now
        base_env = cli_platform.ensure_runner_env({'HOME': str(home), 'NO_COLOR': '1'}, default_home=home)
        droid_exit = self._probe_exit_id('droid')
        if hasattr(self.exit_router, 'build_cli_env'):
            env = self.exit_router.build_cli_env(base_env, droid_exit, pty_mode=False)
        else:
            env = base_env
            proxy = self.exit_router.proxy_url_for(droid_exit)
            if proxy:
                env['HTTPS_PROXY'] = env['HTTP_PROXY'] = proxy
        try:
            proc = await asyncio.create_subprocess_exec(
                *cli_platform.prepare_subprocess_command([str(binary), 'doctor', '--checks', 'auth', '--json'], env=env),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                env=env,
                **cli_platform.subprocess_kwargs(),
            )
            await _probe_output(proc, 12.0)
            return proc.returncode == 0
        except Exception:
            return False

    async def _inspect_droid_quota(self, home: Path, force: bool = False) -> dict[str, Any]:
        if gb.binding(self.db, 'droid'):
            return await self._inspect_gateway_card('droid', force=force)
        card = dict(engine='droid', name=ENGINE_SPECS['droid']['name'], logged_in=has_local_auth(home, 'droid'),
                    windows=[], can_query_live=False, live_query_supported=True,
                    display_mode='status', note='未检测到 Factory 凭据')
        if not card['logged_in']:
            return card
        try:
            token, has_refresh, exp = await asyncio.to_thread(_droid_auth_info, home)
        except (OSError, subprocess.SubprocessError, UnicodeError, ValueError, KeyError):
            card['note'] = '本地凭据存在，但无法读取 keyfile-v2 授权'
            return card
        refreshed = False
        if has_refresh and exp is not None and exp <= time.time() + 120:
            if await self._refresh_droid_auth(home):
                refreshed = True
                try:
                    token, has_refresh, _ = await asyncio.to_thread(_droid_auth_info, home)
                except (OSError, subprocess.SubprocessError, UnicodeError, ValueError, KeyError):
                    pass

        async def _fetch_limits(bearer: str) -> httpx.Response:
            return await self._quota_request(
                self._probe_exit_id('droid'), 'GET', 'https://api.factory.ai/api/billing/limits',
                timeout=httpx.Timeout(5.0, connect=3.0),
                headers={'Authorization': f'Bearer {bearer}', 'User-Agent': 'droid-cli/1.0', 'Accept': 'application/json'},
            )

        try:
            response = await _fetch_limits(token)
            if response.status_code == 401 and has_refresh and not refreshed:
                if await self._refresh_droid_auth(home):
                    try:
                        new_token, _, _ = await asyncio.to_thread(_droid_auth_info, home)
                        if new_token and new_token != token:
                            token = new_token
                            response = await _fetch_limits(token)
                    except (OSError, subprocess.SubprocessError, UnicodeError, ValueError, KeyError):
                        pass
            response.raise_for_status()
            payload = response.json()
            windows = _droid_windows(payload) if isinstance(payload, dict) else []
            if not windows:
                raise ValueError('无有效窗口')
            card.update(plan=payload.get('plan') or '', windows=windows, can_query_live=True,
                        display_mode='windows', source='官方实时配额', note='')
        except httpx.HTTPStatusError as exc:
            card['note'] = f'本地凭据存在，配额接口返回 HTTP {exc.response.status_code}'
        except httpx.RequestError:
            card['note'] = '本地凭据存在，配额请求超时或网络不可达'
        except ValueError:
            card['note'] = '本地凭据存在，配额响应格式异常'
        return card

    async def _inspect_codex_quota(self, home: Path, force: bool = False) -> dict[str, Any]:
        if gb.binding(self.db, 'codex'):
            return await self._inspect_gateway_card('codex', force=force)
        spec = ENGINE_SPECS["codex"]
        base_info: dict[str, Any] = {
            "engine": "codex",
            "name": spec["name"],
            "display_mode": "windows",
            "live_query_supported": True,
            "logged_in": False,
            "plan": "",
            "account": "",
            "windows": [],
            "credits": None,
            "source": "",
            "tui_cmd": "codex",
            "note": "尚未登录 Codex CLI",
        }

        auth_file = home / ".codex" / "auth.json"
        if not auth_file.exists():
            return base_info

        try:
            auth_data = json.loads(auth_file.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            return base_info

        tokens = auth_data.get("tokens") or {}
        access_token = str(tokens.get("access_token") or "")
        id_token = str(tokens.get("id_token") or "")
        account_id = str(tokens.get("account_id") or "")
        api_key = str(auth_data.get("OPENAI_API_KEY") or "")

        if not access_token and not api_key:
            return base_info

        base_info["logged_in"] = True
        claims = _decode_jwt_payload(id_token)
        oai_auth = claims.get("https://api.openai.com/auth") or {}
        base_info["account"] = str(claims.get("email") or "")
        base_info["plan"] = str(oai_auth.get("chatgpt_plan_type") or ("api_key" if api_key else "chatgpt")).upper()
        if not account_id:
            account_id = str(oai_auth.get("chatgpt_account_id") or "")

        failure = ""
        if access_token:
            try:
                headers = {
                    "Authorization": f"Bearer {access_token}",
                    "Accept": "application/json",
                    "User-Agent": "codex-cli/0.128.0",
                }
                if account_id:
                    headers["ChatGPT-Account-Id"] = account_id
                resp = await self._quota_request(
                    self._probe_exit_id("codex"), "GET", "https://chatgpt.com/backend-api/wham/usage", headers=headers,
                    timeout=httpx.Timeout(6.0, connect=4.0),
                )
                if resp.status_code != 200:
                    failure = f"配额接口返回 HTTP {resp.status_code}"
                else:
                    ud = resp.json()
                    if ud.get("plan_type"):
                        base_info["plan"] = str(ud["plan_type"]).upper()
                    rl = ud.get("rate_limit") or {}
                    windows = []
                    pri = rl.get("primary_window")
                    if isinstance(pri, dict) and pri.get("used_percent") is not None:
                        windows.append({
                            "label": _window_label_from_seconds(pri.get("limit_window_seconds"), "5 小时窗口"),
                            "used_pct": round(float(pri.get("used_percent") or 0), 1),
                            "reset_at": int(pri.get("reset_at") or 0),
                        })
                    sec = rl.get("secondary_window")
                    if isinstance(sec, dict) and sec.get("used_percent") is not None:
                        windows.append({
                            "label": _window_label_from_seconds(sec.get("limit_window_seconds"), "7 天周限额"),
                            "used_pct": round(float(sec.get("used_percent") or 0), 1),
                            "reset_at": int(sec.get("reset_at") or 0),
                        })
                    # 上游新增的附加限额（列表或字典）一并透传展示。
                    windows.extend(_codex_additional_windows(ud.get("additional_rate_limits")))
                    credits = ud.get("credits")
                    if isinstance(credits, dict) and credits.get("balance") is not None:
                        base_info["credits"] = str(credits.get("balance"))
                    if windows:
                        base_info["windows"] = windows
                        base_info["source"] = "官方实时配额"
                        base_info["note"] = ""
                        return base_info
                    failure = failure or "上游未返回额度窗口"
            except httpx.TimeoutException:
                failure = "配额请求超时"
            except Exception as exc:
                failure = f"配额请求异常（{type(exc).__name__}）"

        rollouts = sorted(home.glob(".codex/sessions/**/*.jsonl"))
        for rf in reversed(rollouts[-5:]):
            try:
                for line in reversed(rf.read_text(encoding="utf-8", errors="replace").splitlines()):
                    if "rate_limits" not in line:
                        continue
                    ev = json.loads(line)
                    rl = (ev.get("payload") or {}).get("rate_limits") or ev.get("rate_limits")
                    if isinstance(rl, dict):
                        windows = []
                        pri = rl.get("primary")
                        if isinstance(pri, dict) and pri.get("used_percent") is not None:
                            windows.append({
                                "label": _window_label_from_seconds(pri.get("limit_window_seconds"), "5 小时窗口"),
                                "used_pct": round(float(pri["used_percent"]), 1),
                                "reset_at": int(pri.get("resets_at") or 0),
                            })
                        sec = rl.get("secondary")
                        if isinstance(sec, dict) and sec.get("used_percent") is not None:
                            windows.append({
                                "label": _window_label_from_seconds(sec.get("limit_window_seconds"), "7 天周限额"),
                                "used_pct": round(float(sec["used_percent"]), 1),
                                "reset_at": int(sec.get("resets_at") or 0),
                            })
                        if windows:
                            base_info["windows"] = windows
                            base_info["source"] = "最近会话快照"
                            if failure:
                                base_info["stale"] = True
                                base_info["error"] = failure
                                base_info["note"] = f"实时配额查询失败（{failure}），以下为最近会话快照"
                            else:
                                base_info["note"] = ""
                            return base_info
            except Exception:
                continue

        base_info["source"] = "API Key" if api_key and not access_token else "已登录"
        if failure:
            base_info["stale"] = True
            base_info["error"] = failure
            base_info["note"] = failure
        else:
            base_info["note"] = ""
        return base_info

    async def _inspect_claude_quota(self, home: Path, force: bool = False) -> dict[str, Any]:
        if gb.binding(self.db, 'claude'):
            return await self._inspect_gateway_card('claude', force=force)
        spec = ENGINE_SPECS["claude"]
        base_info: dict[str, Any] = {
            "engine": "claude",
            "name": spec["name"],
            "display_mode": "windows",
            "live_query_supported": True,
            "logged_in": False,
            "plan": "",
            "account": "",
            "windows": [],
            "credits": None,
            "source": "",
            "tui_cmd": "claude",
            "note": "尚未登录 Claude Code",
        }

        cred_file = home / ".claude" / ".credentials.json"
        claude_cfg = home / ".claude.json"
        access_token = ""
        if cred_file.exists():
            try:
                cd = json.loads(cred_file.read_text(encoding="utf-8", errors="replace"))
                oauth = cd.get("claudeAiOauth") or {}
                access_token = str(oauth.get("accessToken") or "")
                sub_type = str(oauth.get("subscriptionType") or "")
                if sub_type:
                    base_info["plan"] = sub_type.upper()
                if access_token:
                    base_info["logged_in"] = True
            except Exception:
                pass

        # 本地完全没有 Claude 凭据与配置文件时跳过子进程探活，避免每次强刷平白耗费数百毫秒。
        if not cred_file.exists() and not claude_cfg.exists():
            return base_info

        signature = (_stat_signature(cred_file), _stat_signature(claude_cfg))
        cached = self._claude_status.get(str(home))
        if cached is None or cached[0] != signature:
            try:
                proc = await asyncio.create_subprocess_exec(
                    *cli_platform.prepare_subprocess_command([ENGINE_SPECS['claude']['binary'], 'auth', 'status']),
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                    env=cli_platform.ensure_runner_env({'HOME': str(home)}, default_home=home),
                    **cli_platform.subprocess_kwargs(),
                )
                out = await _probe_output(proc, 3.5)
                st = json.loads(out)
                # 只缓存展示所需字段，既不缓存授权输出原文，也不缓存瞬时执行失败。
                if isinstance(st, dict) and isinstance(st.get('loggedIn'), bool):
                    cached = signature, st['loggedIn'], str(st.get('email') or ''), str(st.get('subscriptionType') or '')
                    self._claude_status[str(home)] = cached
                else:
                    cached = None
            except Exception:
                cached = None
        if cached and cached[1]:
            base_info['logged_in'] = True
            base_info['account'] = cached[2]
            if cached[3]:
                base_info['plan'] = cached[3].upper()

        if not base_info["logged_in"]:
            return base_info

        failure = ""
        if access_token:
            try:
                headers = {
                    "Authorization": f"Bearer {access_token}",
                    "anthropic-beta": "oauth-2025-04-20",
                    "Accept": "application/json",
                    "User-Agent": "claude-code/2.1.333",
                }
                resp = await self._quota_request(
                    self._probe_exit_id("claude"), "GET", "https://api.anthropic.com/api/oauth/usage", headers=headers,
                    timeout=httpx.Timeout(6.0, connect=4.0),
                )
                if resp.status_code != 200:
                    failure = f"配额接口返回 HTTP {resp.status_code}"
                else:
                    ud = resp.json()
                    known_labels = {
                        "five_hour": "5 小时窗口",
                        "seven_day": "7 天周限额",
                        "seven_day_opus": "Opus 周限额",
                        "seven_day_sonnet": "Sonnet 周限额",
                    }
                    windows = []
                    # 动态遍历上游全部窗口；未知新键直接保留上游键名，避免新增限额被漏掉。
                    for key, entry in (ud.items() if isinstance(ud, dict) else ()):
                        if not isinstance(entry, dict):
                            continue
                        pct = entry.get("utilization")
                        if type(pct) not in (int, float):
                            continue
                        windows.append({
                            "label": known_labels.get(key, str(key)),
                            "used_pct": round(float(pct), 1),
                            "reset_at_iso": str(entry.get("resets_at") or ""),
                        })
                    if windows:
                        base_info["windows"] = windows
                        base_info["source"] = "官方实时配额"
                        base_info["note"] = ""
                        return base_info
                    failure = "上游未返回额度窗口"
            except httpx.TimeoutException:
                failure = "配额请求超时"
            except Exception as exc:
                failure = f"配额请求异常（{type(exc).__name__}）"

        base_info["source"] = "已登录"
        if failure:
            base_info["stale"] = True
            base_info["error"] = failure
            base_info["note"] = failure
        else:
            base_info["note"] = ""
        return base_info

    async def _inspect_agy_quota(self, home: Path) -> dict[str, Any]:
        account = ea.active(self.db, 'agy')
        query_error = self._agy_query_errors.get(account)
        spec = ENGINE_SPECS["agy"]
        base_info: dict[str, Any] = {
            "engine": "agy",
            "name": spec["name"],
            "display_mode": "windows",
            "can_query_live": True,
            "live_query_supported": True,
            "logged_in": False,
            "plan": "",
            "plan_name": "",
            "tier": "personal",
            "account": "",
            "windows": [],
            "credits": None,
            "teams_quota": None,
            "ai_credits": None,
            "bucketless": False,
            "multiplier": None,
            "quota_multiplier": None,
            "personal_ultra_assumption": False,
            "source": "",
            "tui_cmd": "agy",
            "stale": True,
            "updated_at": None,
            "error": query_error,
            "note": "尚未登录 Antigravity CLI",
        }

        base_info['logged_in'] = has_local_auth(home, 'agy')
        base_info['models'] = self.db.get_setting(ea.scoped('agy_last_discovered_models', account), []) if self.db else []
        if base_info['logged_in']:
            base_info['plan'] = 'Antigravity'

        snap = self._agy_live_cache.get(account)
        if not snap and self.db is not None:
            saved = self.db.get_setting(ea.scoped(AGY_QUOTA_SETTING_KEY, account))
            if isinstance(saved, dict):
                snap = saved
                self._agy_live_cache[account] = saved

        if isinstance(snap, dict):
            meta = _agy_metadata(snap)
            base_info["tier"] = meta["tier"]
            base_info["plan_name"] = meta["plan_name"]
            base_info["multiplier"] = meta["multiplier"]
            base_info["quota_multiplier"] = meta["quota_multiplier"]
            base_info["personal_ultra_assumption"] = meta["personal_ultra_assumption"]
            if meta["plan_name"]:
                base_info["plan"] = meta["plan_name"]
            elif base_info["logged_in"] and not base_info["plan"]:
                base_info["plan"] = "Antigravity"
            base_info["teams_quota"] = snap.get("teams_quota")
            base_info["ai_credits"] = snap.get("ai_credits")
            base_info["bucketless"] = bool(snap.get("bucketless"))
            snap_payload = {**snap, **meta, "teams_quota": snap.get("teams_quota"), "ai_credits": snap.get("ai_credits")}
            snap_windows = _agy_normalized_windows(snap_payload)
            if snap_windows or snap.get("teams_quota") or snap.get("ai_credits") or snap.get("bucketless"):
                base_info["windows"] = snap_windows
                base_info['queried_model'] = snap.get('queried_model')
                base_info["credits"] = snap.get("credits")
                base_info["source"] = "上次成功查询快照"
                updated = snap.get("updated_at")
                base_info["updated_at"] = float(updated) if isinstance(updated, (float, int)) else None
                error = query_error or snap.get("error")
                base_info["error"] = error
                base_info["stale"] = bool(error or snap.get("stale"))
                stamp = time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime(updated)) if updated else "时间未知"
                prefix = f"本次刷新未取到有效额度（{error}），以下为" if error else "显示"
                base_info["note"] = f"{prefix}上次成功结果（{stamp}）"
                return _apply_agy_metadata(base_info)

        if query_error:
            base_info["note"] = f"本次刷新未取到有效额度（{query_error}），暂无历史成功结果"
            return base_info
        if not base_info['logged_in']:
            return base_info
        base_info["source"] = "CLI 已授权"
        base_info["note"] = "可点击右上角「查询配额」一键拉取各模型组实时窗口与点数"
        return base_info

    async def _inspect_kimi_quota(self, home: Path) -> dict[str, Any]:
        spec = ENGINE_SPECS.get("kimi", {"name": "Kimi Code"})
        k_auth = inspect_kimi_local_auth(home, self.db)
        base_info: dict[str, Any] = {
            "engine": "kimi",
            "name": spec["name"],
            "display_mode": "windows",
            "live_query_supported": True,
            "logged_in": bool(k_auth["logged_in"]),
            "plan": "API Key" if k_auth["mode"] == "api_key" else ("Kimi Code" if k_auth["logged_in"] else ""),
            "account": str(k_auth.get("account") or ""),
            "windows": [],
            "credits": None,
            "source": "",
            "auth_mode": "kimi_hybrid",
            "tui_cmd": "kimi",
            "note": "尚未登录 Kimi Code（支持终端扫码或填入 sk-kimi- 密钥）",
        }
        if not k_auth["logged_in"] or not k_auth.get("token"):
            return base_info

        failure = ""
        try:
            base_url = str(k_auth.get("base_url") or "https://api.kimi.com/coding/v1").rstrip("/")
            quota_url = f"{base_url}/usages"
            headers = {
                "Authorization": f"Bearer {k_auth['token']}",
                "Accept": "application/json",
                "User-Agent": "kimi-code-cli/2.10.0",
            }
            resp = await self._quota_request(
                self._probe_exit_id("kimi"), "GET", quota_url, headers=headers,
                timeout=httpx.Timeout(6.0, connect=3.5),
            )
            if resp.status_code != 200:
                failure = f"配额接口返回 HTTP {resp.status_code}"
            else:
                payload = resp.json()
                windows: list[dict[str, Any]] = []

                def _parse_row(d: dict[str, Any], default_lbl: str) -> dict[str, Any] | None:
                    lim = _safe_float(d.get("limit"))
                    used_v = d.get("used")
                    rem_v = d.get("remaining")
                    if used_v is not None:
                        used_f = _safe_float(used_v)
                    elif rem_v is not None and lim > 0:
                        used_f = max(0.0, lim - _safe_float(rem_v))
                    else:
                        pct_direct = d.get("used_percent") or d.get("percentage")
                        if pct_direct is not None:
                            return {
                                "label": str(d.get("name") or d.get("title") or d.get("label") or default_lbl),
                                "used_pct": round(_safe_float(pct_direct), 1),
                                "reset_at_iso": str(d.get("reset_at") or d.get("resetAt") or d.get("resetTime") or ""),
                            }
                        return None
                    if lim <= 0:
                        return None
                    rem_f = max(0.0, lim - used_f)
                    pct = min(100.0, max(0.0, round(used_f * 100.0 / lim, 1)))
                    rst_iso = str(d.get("reset_at") or d.get("resetAt") or d.get("resetTime") or "")
                    rst_ts = 0
                    rst_in = _safe_float(d.get("reset_in") or d.get("resetIn") or d.get("ttl") or 0)
                    if rst_in > 0 and not rst_iso:
                        rst_ts = int(time.time() + rst_in)
                    row_out: dict[str, Any] = {
                        "label": str(d.get("name") or d.get("title") or d.get("label") or default_lbl),
                        "used_pct": pct,
                        "value_text": f"剩余 {_fmt_credit_num(rem_f)} / {_fmt_credit_num(lim)} (已用 {_fmt_pct(pct)})",
                    }
                    if rst_iso:
                        row_out["reset_at_iso"] = rst_iso
                    if rst_ts:
                        row_out["reset_at"] = rst_ts
                    return row_out

                raw_usages = payload.get("usages")
                if isinstance(raw_usages, dict):
                    ratio_windows = (
                        ("limit_5h", "5 小时窗口"),
                        ("limit_7d", "7 天周限额"),
                        ("limit_month_total", "月度总限额"),
                        ("limit_month_code", "月度代码限额"),
                    )
                    for key, default_label in ratio_windows:
                        detail = raw_usages.get(key)
                        if not isinstance(detail, dict):
                            continue
                        ratio = detail.get("used_ratio")
                        if ratio is None:
                            row = _parse_row(detail, default_label)
                            if row:
                                windows.append(row)
                            continue
                        pct = _safe_float(ratio)
                        if pct <= 1.0:
                            pct *= 100.0
                        pct = min(100.0, max(0.0, round(pct, 1)))
                        row_out = {
                            "label": str(detail.get("name") or detail.get("title") or detail.get("label") or default_label),
                            "used_pct": pct,
                        }
                        reset_iso = str(detail.get("reset_time") or detail.get("reset_at") or
                                        detail.get("resetAt") or detail.get("resetTime") or "")
                        if reset_iso:
                            row_out["reset_at_iso"] = reset_iso
                        windows.append(row_out)

                raw_limits = payload.get("limits")
                if isinstance(raw_limits, list):
                    for idx, item in enumerate(raw_limits):
                        if not isinstance(item, dict):
                            continue
                        detail = item.get("detail") if isinstance(item.get("detail"), dict) else item
                        win_meta = item.get("window") if isinstance(item.get("window"), dict) else {}
                        dur = int(_safe_float(win_meta.get("duration") or item.get("duration") or 0))
                        tunit = str(win_meta.get("timeUnit") or item.get("timeUnit") or "").upper()
                        lbl = str(item.get("name") or item.get("title") or item.get("label") or detail.get("name") or "")
                        if not lbl and dur > 0:
                            if "MINUTE" in tunit:
                                lbl = f"{dur // 60} 小时窗口" if dur >= 60 and dur % 60 == 0 else f"{dur} 分钟窗口"
                            elif "HOUR" in tunit:
                                lbl = f"{dur} 小时窗口"
                            elif "DAY" in tunit:
                                lbl = f"{dur} 天窗口"
                        row = _parse_row(detail, lbl or f"配额窗口 #{idx + 1}")
                        if row:
                            windows.append(row)

                usage_top = payload.get("usage")
                if isinstance(usage_top, dict):
                    # 顶层汇总对象无周期元数据，优先用上游名称，缺失时才用通用标签。
                    top_row = _parse_row(usage_top, "套餐总用量")
                    if top_row:
                        windows.append(top_row)

                if windows:
                    base_info["windows"] = windows
                    base_info["source"] = "官方实时配额"
                    base_info["note"] = ""
                    return base_info
                failure = "上游未返回额度窗口"
        except httpx.TimeoutException:
            failure = "配额请求超时"
        except Exception as exc:
            failure = f"配额请求异常（{type(exc).__name__}）"

        base_info["source"] = "已就绪"
        if failure:
            base_info["stale"] = True
            base_info["error"] = failure
            base_info["note"] = failure
        else:
            base_info["note"] = ""
        return base_info

    async def _inspect_glm_quota(self) -> dict[str, Any]:
        spec = ENGINE_SPECS.get("glm", {"name": "GLM Coding"})
        gcfg = get_glm_config(self.db, include_secret=True) if self.db is not None else {"has_key": False, "site": "cn"}
        has_key = bool(gcfg.get("has_key") and gcfg.get("api_key"))
        site_label = "Z.ai 国际站" if gcfg.get("site") == "intl" else "智谱国内站"
        base_info: dict[str, Any] = {
            "engine": "glm",
            "name": spec["name"],
            "display_mode": "windows",
            "live_query_supported": True,
            "logged_in": has_key,
            "plan": site_label if has_key else "",
            "account": str(gcfg.get("masked_key") or "") if has_key else "",
            "windows": [],
            "credits": None,
            "source": "",
            "auth_mode": "glm_key",
            "tui_cmd": "",
            "note": "" if has_key else "尚未配置智谱 GLM Coding Plan API Key",
        }
        if not has_key:
            return base_info

        quota_url = str(gcfg.get("quota_url") or "https://open.bigmodel.cn/api/monitor/usage/quota/limit")
        api_key = str(gcfg.get("api_key") or "")
        failure = ""
        try:
            headers = {
                "Authorization": f"Bearer {api_key}",
                "Accept": "application/json",
                "Content-Type": "application/json",
            }
            resp = await self._quota_request(
                self._probe_exit_id("glm"), "GET", quota_url, headers=headers,
                timeout=httpx.Timeout(6.0, connect=3.5),
            )
            if resp.status_code != 200:
                failure = f"配额接口返回 HTTP {resp.status_code}"
            else:
                payload = resp.json()
                data = payload.get("data") if isinstance(payload, dict) else None
                limits = (data or {}).get("limits") if isinstance(data, dict) else None
                if isinstance(limits, list):
                    windows: list[dict[str, Any]] = []
                    for lim in limits:
                        if not isinstance(lim, dict):
                            continue
                        ltype = str(lim.get("type") or "")
                        pct = lim.get("percentage")
                        if pct is None:
                            tot_v = _safe_float(lim.get("usage") or lim.get("limit"))
                            cur_v = _safe_float(lim.get("currentValue") or lim.get("used"))
                            if tot_v > 0:
                                pct = round(cur_v * 100.0 / tot_v, 1)
                        if pct is None:
                            continue
                        unit = lim.get("unit")
                        num = int(_safe_float(lim.get("number") or 0))
                        # 上游名称优先；缺失时才按类型与 unit/number 换算展示名。
                        lbl = str(lim.get("name") or lim.get("title") or lim.get("label") or "").strip()
                        if not lbl:
                            if "TIME" in ltype:
                                lbl = "MCP / 工具月配额"
                            elif unit == 3 or num == 5:
                                lbl = "5 小时窗口"
                            elif unit == 6 or num == 7:
                                lbl = "7 天周限额"
                            else:
                                lbl = "套餐限额"
                        nxt_ms = _safe_float(lim.get("nextResetTime") or 0)
                        w_entry: dict[str, Any] = {
                            "label": lbl,
                            "used_pct": min(100.0, max(0.0, round(_safe_float(pct), 1))),
                        }
                        if nxt_ms > 1e11:
                            w_entry["reset_at"] = int(nxt_ms / 1000)
                        elif nxt_ms > 1e9:
                            w_entry["reset_at"] = int(nxt_ms)
                        windows.append(w_entry)
                    if data.get("level"):
                        base_info["plan"] = f"{site_label} {str(data['level']).upper()}"
                    if windows:
                        base_info["windows"] = windows
                        base_info["source"] = "官方实时配额"
                        base_info["note"] = ""
                        return base_info
                    failure = "上游未返回额度窗口"
        except httpx.TimeoutException:
            failure = "配额请求超时"
        except Exception as exc:
            failure = f"配额请求异常（{type(exc).__name__}）"

        base_info["source"] = "Key 已配置"
        if failure:
            base_info["stale"] = True
            base_info["error"] = failure
            base_info["note"] = failure
        else:
            base_info["note"] = ""
        return base_info

    async def _inspect_workbuddy_intl_quota(self, home: Path, force: bool = False) -> dict[str, Any]:
        return await self._inspect_workbuddy_quota(home, force=force, engine="workbuddy_intl")

    async def _inspect_workbuddy_quota(self, home: Path, force: bool = False, *, engine: str = "workbuddy") -> dict[str, Any]:
        eng = "workbuddy_intl" if engine == "workbuddy_intl" else "workbuddy"
        spec = ENGINE_SPECS[eng]
        auth = inspect_workbuddy_local_auth(home)
        default_site = workbuddy_engine_site(eng) or "China"
        site = str(auth["site"] or default_site) if auth["logged_in"] else (default_site if eng == "workbuddy_intl" else "")
        is_intl = bool(eng == "workbuddy_intl" or (auth["logged_in"] and site == "International"))
        if is_intl:
            # 凭据实际站点决定签到逻辑引擎，避免国内入口误查国际账号。
            eng = "workbuddy_intl"
        logged_in = bool(auth["logged_in"])
        if logged_in and eng == "workbuddy_intl" and auth.get("site") not in ("International", ""):
            logged_in = False
        elif logged_in and eng == "workbuddy" and auth.get("site") == "International" and self.db is not None:
            # 显式查询国内卡时，若落盘凭据为国际站且在真实多引擎库下，保持卡片语义一致。
            pass
        base_info: dict[str, Any] = {
            "engine": eng,
            "name": spec["name"],
            "live_query_supported": True,
            # 国际站默认按积分模式展示，仅当摘要无积分字段并降级为周期额度时再切换。
            "display_mode": "credits",
            "billing_mode": "credits",
            "logged_in": logged_in,
            "site": site,
            "plan": "中国站" if logged_in and not is_intl else ("国际站" if logged_in else ""),
            "account": str(auth["account"] or "") if logged_in else "",
            "windows": [],
            "credits": None,
            "credits_total": None,
            "credits_capacity": None,
            "credits_used": None,
            "credits_used_pct": 0.0,
            "credit_groups": [],
            "checkin": None,
            "source": "",
            "tui_cmd": "workbuddy",
            "note": f"尚未登录 {spec['name']}",
        }
        if is_intl:
            base_info.update({
                "quota_known": False,
                "limit_total": None,
                "limit_used": None,
                "limit_remaining": None,
                "limit_used_pct": None,
                "limit_reset_at_iso": "",
                "reset_at_iso": "",
                "free_quota": None,
                "note": "限额未知 / 待刷新" if logged_in else f"尚未登录 {spec['name']}",
            })
        if not logged_in:
            return base_info

        access_token = str(auth["access_token"] or "")
        configured_ep = str(auth["endpoint"] or "https://copilot.tencent.com").rstrip("/")
        ignored_endpoint_error = ""
        endpoints: list[str] = []
        if is_intl:
            # 国际站优先 www.workbuddy.ai，再回退 www.codebuddy.ai；凭证 endpoint 仅接受合法国际站 HTTPS 根地址。
            for endpoint in ("https://www.workbuddy.ai", "https://www.codebuddy.ai"):
                if endpoint not in endpoints:
                    endpoints.append(endpoint)
            if configured_ep and configured_ep not in endpoints:
                valid_intl_endpoint = False
                try:
                    parsed_ep = urlsplit(configured_ep)
                    ep_host = (parsed_ep.hostname or "").lower().rstrip(".")
                    valid_intl_endpoint = bool(
                        parsed_ep.scheme.lower() == "https"
                        and not parsed_ep.username
                        and not parsed_ep.password
                        and not parsed_ep.query
                        and not parsed_ep.fragment
                        and parsed_ep.path in ("", "/")
                        and ep_host
                        and workbuddy_site_from_domain(ep_host) == "International"
                    )
                except ValueError:
                    valid_intl_endpoint = False
                if valid_intl_endpoint:
                    endpoints.append(configured_ep)
                else:
                    ignored_endpoint_error = "凭证 endpoint 非法或非国际站域名，已忽略"
        else:
            if configured_ep:
                endpoints.append(configured_ep)
            if "https://copilot.tencent.com" not in endpoints:
                endpoints.append("https://copilot.tencent.com")

        async def _fetch_checkin() -> Any:
            # 双站官方账号均附带签到卡片；下游仍保留国际站积分组与到期明细。
            if self.wb_checkin is None:
                return None
            try:
                return await self.wb_checkin.query_remote_status(force=force, engine=eng)
            except Exception:
                try:
                    return self.wb_checkin.public_summary(engine=eng)
                except Exception:
                    return self.wb_checkin.public_summary()

        fetch_errors: dict[str, str] = {}
        if ignored_endpoint_error:
            fetch_errors["endpoint"] = ignored_endpoint_error

        async def _fetch_resource(path: str) -> dict[str, Any] | None:
            if not access_token:
                fetch_errors[path] = "未取得访问令牌"
                return None
            headers = build_workbuddy_headers(auth)
            # 国际站仅返回套餐名但限额未知时暂存为 best_partial，继续尝试后续回退端点。
            best_partial: dict[str, Any] | None = None
            probe_exit = self._probe_exit_id(eng)
            for ep in endpoints:
                try:
                    resp = await self._quota_request(
                        probe_exit, "POST", f"{ep}/billing/meter/{path}",
                        json={},
                        headers=headers,
                        timeout=httpx.Timeout(5.0, connect=3.0),
                    )
                    if resp.status_code != 200:
                        fetch_errors[path] = f"HTTP {resp.status_code}"
                        continue
                    payload = resp.json()
                    if path == "get-user-resource-summary":
                        if is_intl:
                            # 国际站优先按积分摘要解析（TotalCredits/Packages/CreditGroups）。
                            parsed_credits = parse_workbuddy_resource_summary(payload)
                            if parsed_credits["credits_total"] is not None:
                                return parsed_credits
                            # 无积分字段时再回退解析周期额度。
                            parsed = parse_workbuddy_international_quota(payload)
                            if parsed["quota_known"]:
                                return parsed
                            if parsed["plan"]:
                                # 记录部分结果，但不早停，继续尝试下一个回退端点。
                                if best_partial is None:
                                    best_partial = parsed
                                fetch_errors[path] = "上游仅返回套餐名"
                                continue
                            fetch_errors[path] = "上游未返回积分或周期额度明细"
                        else:
                            parsed = parse_workbuddy_resource_summary(payload)
                            if parsed["credits_total"] is not None:
                                return parsed
                            fetch_errors[path] = "上游未返回积分明细"
                    elif isinstance(payload, dict) and isinstance(payload.get("data"), dict):
                        return payload
                    else:
                        fetch_errors[path] = "上游响应结构异常"
                except httpx.TimeoutException:
                    fetch_errors[path] = "请求超时"
                    continue
                except Exception as exc:
                    fetch_errors[path] = f"请求异常（{type(exc).__name__}）"
                    continue
            return best_partial if is_intl and best_partial is not None else None

        if is_intl:
            # 国际站并行请求签到、积分摘要与积分包明细，额度展示逻辑保持不变。
            checkin_info, summary, detail = await asyncio.gather(
                _fetch_checkin(), _fetch_resource("get-user-resource-summary"), _fetch_resource("get-user-resource")
            )
            if checkin_info is not None:
                base_info["checkin"] = checkin_info
            if summary and summary.get("credits_total") is not None:
                rows = _workbuddy_package_rows(detail)
                if rows is not None:
                    merge_workbuddy_expiries(summary, rows)
                if summary.get("plan"):
                    plan = str(summary["plan"])
                    base_info["plan"] = plan if "国际站" in plan else f"国际站 · {plan}"
                base_info["display_mode"] = "credits"
                base_info["billing_mode"] = "credits"
                base_info["quota_known"] = True
                base_info["credits_total"] = summary["credits_total"]
                base_info["credits_capacity"] = summary["credits_capacity"]
                base_info["credits_used"] = summary["credits_used"]
                base_info["credits_used_pct"] = summary["credits_used_pct"]
                base_info["credit_groups"] = summary["credit_groups"]
                base_info["windows"] = summary["windows"]
                base_info["credit_expiries"] = summary["credit_expiries"]
                base_info["nearest_expire_at_iso"] = summary["nearest_expire_at_iso"]
                base_info["source"] = "官方实时积分"
                base_info["note"] = ""
                return base_info
            if summary and (
                summary.get("quota_known")
                or summary.get("limit_total") is not None
                or summary.get("limit_remaining") is not None
                or summary.get("windows")
            ):
                # 仅当摘要确实含周期限额（非仅套餐名）时才降级为国际站周期额度模式。
                if summary.get("plan"):
                    plan = str(summary["plan"])
                    base_info["plan"] = plan if "国际站" in plan else f"国际站 · {plan}"
                base_info["display_mode"] = "free_quota"
                base_info["billing_mode"] = "free_quota"
                base_info["quota_known"] = bool(summary["quota_known"])
                base_info["limit_total"] = summary["limit_total"]
                base_info["limit_used"] = summary["limit_used"]
                base_info["limit_remaining"] = summary["limit_remaining"]
                base_info["limit_used_pct"] = summary["limit_used_pct"]
                base_info["limit_reset_at_iso"] = summary["limit_reset_at_iso"]
                base_info["reset_at_iso"] = summary["reset_at_iso"]
                base_info["free_quota"] = summary["free_quota"]
                base_info["windows"] = summary["windows"]
                base_info["source"] = "官方实时周期额度" if summary["quota_known"] else "已登录"
                base_info["note"] = "" if summary["quota_known"] else "限额未知 / 待刷新"
                if fetch_errors and not summary["quota_known"]:
                    reason = "；".join(dict.fromkeys(fetch_errors.values()))
                    base_info["stale"] = True
                    base_info["error"] = reason
                    base_info["note"] = f"限额未知 / 待刷新（{reason}）"
                return base_info
            if summary and summary.get("plan"):
                # 仅拿到套餐名时保持默认积分模式，不降级 free_quota。
                plan = str(summary["plan"])
                base_info["plan"] = plan if "国际站" in plan else f"国际站 · {plan}"
            base_info["source"] = "已登录"
            base_info["quota_known"] = False
            if fetch_errors:
                reason = "；".join(dict.fromkeys(fetch_errors.values()))
                base_info["stale"] = True
                base_info["error"] = reason
                base_info["note"] = f"限额未知 / 待刷新（{reason}）"
            else:
                base_info["note"] = "限额未知 / 待刷新"
            return base_info

        checkin_info, summary, detail = await asyncio.gather(
            _fetch_checkin(), _fetch_resource("get-user-resource-summary"), _fetch_resource("get-user-resource")
        )
        parsed = summary
        rows = _workbuddy_package_rows(detail)
        if parsed and rows is not None:
            merge_workbuddy_expiries(parsed, rows)
        if checkin_info is not None:
            base_info["checkin"] = checkin_info
        if parsed:
            if parsed["plan"]:
                site_label = "中国站" if auth["site"] == "China" else "国际站"
                plan = str(parsed["plan"])
                base_info["plan"] = plan if site_label in plan else f"{site_label} · {plan}"
            base_info["credits_total"] = parsed["credits_total"]
            base_info["credits_capacity"] = parsed["credits_capacity"]
            base_info["credits_used"] = parsed["credits_used"]
            base_info["credits_used_pct"] = parsed["credits_used_pct"]
            base_info["credit_groups"] = parsed["credit_groups"]
            base_info["windows"] = parsed["windows"]
            base_info["credit_expiries"] = parsed["credit_expiries"]
            base_info["nearest_expire_at_iso"] = parsed["nearest_expire_at_iso"]
            base_info["source"] = "官方实时积分"
            base_info["note"] = ""
            return base_info

        base_info["source"] = "已登录"
        if fetch_errors:
            reason = "；".join(dict.fromkeys(fetch_errors.values()))
            base_info["stale"] = True
            base_info["error"] = reason
            base_info["note"] = f"官方积分接口暂未返回明细（{reason}）"
        else:
            base_info["note"] = "官方积分接口暂未返回明细，可点击右上角刷新重试"
        return base_info

    async def _inspect_muse_quota(self, home: Path, *, force: bool = False) -> dict[str, Any]:
        print("MUSE_DEBUG enter", home, force, self._muse_signed_out.get(str(home)))
        if gb.binding(self.db, "muse"):
            # 绑定自定义渠道时统一走网关卡片，复用 provider_remote_quota 合并远端额度
            return await self._inspect_gateway_card("muse", force=force)
        spec = ENGINE_SPECS["muse"]
        base_info: dict[str, Any] = {
            "engine": "muse",
            "name": spec["name"],
            "display_mode": "windows",
            "live_query_supported": True,
            "logged_in": False,
            "plan": "",
            "account": "",
            "windows": [],
            "credits": None,
            "source": "",
            "tui_cmd": "muse usage",
            "note": "尚未登录 Meta Muse CLI",
        }

        locations = ('.muse', '.config/muse', '.local/share/muse')
        signature = tuple(_stat_signature(home / name / part) for name in locations for part in ('', 'auth.json'))
        cached = self._muse_signed_out.get(str(home))
        if not force and cached and cached[0] == signature and time.monotonic() < cached[1]:
            return base_info
        if not any(signature):
            self._muse_signed_out[str(home)] = signature, time.monotonic() + 60
            return base_info

        auth_meta = inspect_muse_local_auth(home)
        if auth_meta.get("auth_mode"):
            base_info["auth_mode"] = auth_meta["auth_mode"]

        env = self.exit_router.build_cli_env(
            cli_platform.ensure_runner_env({
                "HOME": str(home), "NO_COLOR": "1", "MUSE_NO_AUTO_UPDATE": "1",
            }, default_home=home),
            self._probe_exit_id("muse"),
            pty_mode=False,
        )
        try:
            proc = await asyncio.create_subprocess_exec(
                *cli_platform.prepare_subprocess_command([ENGINE_SPECS['muse']['binary'], 'usage', '--json'], env=env),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                env=env,
                **cli_platform.subprocess_kwargs(),
            )
            out = await _probe_output(proc, 5.0)
            raw_txt = out.decode("utf-8", errors="replace").strip()
            if "not logged in" in raw_txt.lower() and not auth_meta.get("logged_in"):
                self._muse_signed_out[str(home)] = signature, time.monotonic() + 60
                return base_info

            ud: Any = None
            if raw_txt:
                try:
                    ud = json.loads(raw_txt)
                except Exception:
                    for line in reversed(raw_txt.splitlines()):
                        s_line = line.strip()
                        if s_line.startswith("{") and s_line.endswith("}"):
                            try:
                                ud = json.loads(s_line)
                                break
                            except Exception:
                                continue

            parsed = parse_muse_usage_payload(ud, auth_meta, raw_txt, returncode=proc.returncode)
            print("MUSE_DEBUG parsed", proc.returncode, auth_meta, raw_txt[:80], parsed)
            if not parsed["logged_in"]:
                self._muse_signed_out[str(home)] = signature, time.monotonic() + 60
                return base_info

            self._muse_signed_out.pop(str(home), None)
            base_info.update(
                logged_in=True,
                plan=parsed["plan"],
                account=parsed["account"],
                windows=parsed["windows"],
                source=parsed["source"],
                note=parsed["note"],
            )
            if parsed.get("source") == "本地凭据快照":
                # 实时查询未产出可用数据，退回 auth.json 缓存时须明确标注 stale 与真实原因。
                reason = (f"实时查询退出码 {proc.returncode}" if proc.returncode not in (0, None)
                          else ("实时查询输出无法解析" if ud is None else "实时查询未返回有效数据"))
                base_info["stale"] = True
                base_info["error"] = reason
                base_info["note"] = f"{reason}，以下为本地缓存凭据快照"
            return base_info
        except Exception as exc:
            if auth_meta.get("logged_in"):
                parsed = parse_muse_usage_payload(None, auth_meta, "")
                base_info.update(
                    logged_in=True,
                    plan=parsed["plan"],
                    account=parsed["account"],
                    windows=parsed["windows"],
                    source=parsed["source"] or "本地凭据已授权",
                    note=parsed["note"],
                )
                if parsed.get("source") == "本地凭据快照":
                    reason = f"实时查询失败（{type(exc).__name__}）"
                    base_info["stale"] = True
                    base_info["error"] = reason
                    base_info["note"] = f"{reason}，以下为本地缓存凭据快照"
                return base_info

        return base_info
