from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import math
try:
    import pwd
except ImportError:
    pwd = None
import subprocess
import time
import tomllib
from datetime import datetime, timedelta, timezone
from http.cookiejar import CookieJar, DefaultCookiePolicy
from pathlib import Path
from threading import Lock
from typing import Any
from urllib.parse import urlsplit

import httpx

from .agy_quota_probe import cancel_agy_quota_probes, has_agy_five_hour, probe_agy_quota_interactive, valid_agy_model
from . import engine_accounts as ea
from . import gateway_bridge as gb
from . import cli_platform
from . import config as hub_config
from .config import ENGINE_SPECS, HOME_DIR, MODEL_CONTEXT_WINDOWS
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
    # DeepSeek 官方模型统一 128K 上下文窗口。
    "deepseek": 128_000,
}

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
    # 2. 原生磁盘目录（WorkBuddy 产品清单与 Pi 网关目录）覆盖静态值。
    for model, size in catalog_windows(ea.home('workbuddy', ea.active(db, 'workbuddy'), HOME_DIR), ENGINE_SPECS['workbuddy']['binary']).items():
        models.setdefault('workbuddy', {})[model] = dict(tokens=size, source='catalog')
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


def _get_tailai_home() -> Path:
    if hub_config.is_desktop_local_mode() or pwd is None:
        return hub_config.get_default_cli_home()
    try:
        return Path(pwd.getpwnam("tailai").pw_dir)
    except KeyError:
        return HOME_DIR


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
        gname = str(
            item.get("GroupName")
            or item.get("Name")
            or item.get("PackageName")
            or item.get("PackageCode")
            or default_label
        ).strip()
        label = f"{gname} ({pack_cnt}包)" if pack_cnt > 1 and "包" not in gname else gname
        used_pct = min(100.0, max(0.0, round(used_c * 100.0 / total_c, 1))) if total_c > 0 else 0.0
        reset_iso = str(item.get("ResetTime") or "")
        return {
            "name": gname,
            "kind": str(item.get("Kind") or ""),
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
        out["credits_total"] = _fmt_credit_num(eff_remain)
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
            if "workbuddy.ai" in dom or "codebuddy.ai" in dom:
                result["site"] = "International"
                # 国际站保留凭证中的实际域名，仅在其未带协议时补充 HTTPS。
                if dom.startswith(("https://", "http://")):
                    result["endpoint"] = dom.rstrip("/")
                else:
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
    if engine == 'droid' and all((home / '.factory' / name).is_file() for name in ('auth.v2.file', 'auth.v2.key')):
        return True
    candidates = {
        'agy': ['.gemini/antigravity-cli/antigravity-oauth-token', '.gemini/oauth_creds.json'],
        'droid': ['.factory/auth.json', '.factory/auth.encrypted', '.factory/credentials.json'],
        'codex': ['.codex/auth.json'],
        'claude': ['.claude/.credentials.json'],
        'muse': ['.config/muse/auth.json', '.muse/auth.json', '.local/share/muse/auth.json'],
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
        self._droid_refresh_at: dict[str, float] = {}
        # 远端单卡探测在途任务表：同一循环/引擎/绑定账号/强刷标志并发时复用在途结果，避免重复请求远端。
        self._inflight_cards: dict[tuple[Any, ...], asyncio.Task[dict[str, Any]]] = {}

        self._clients = {}
        self._pool_keepers = {}
        self._claude_status = {}
        self._muse_signed_out = {}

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

    async def cancel_pending_refreshes(self) -> None:
        # 强刷及 AGY 探测有单飞保护，退出时也须显式取消内部任务。
        snapshots = getattr(self, '_account_snapshots', {}).get('snapshot')
        tasks = [snap.task for snap in (snapshots.values() if snapshots else (self.snapshot,))
                 if snap.task is not None and not snap.task.done()]
        # 单卡在途探测同样登记在这里，退出时一并取消并等待，避免跨事件循环遗留任务。
        inflight = [task for task in self._inflight_cards.values() if not task.done()]
        for task in (*tasks, *inflight):
            task.cancel()
        await asyncio.gather(*tasks, *inflight,
                             cancel_agy_quota_probes(self.exit_router), return_exceptions=True)
        self._inflight_cards.clear()

    def agy_refresh_due(self, *, max_age: float) -> bool:
        account = ea.active(self.db, 'agy')
        snap = (self.db.get_setting(ea.scoped(AGY_QUOTA_SETTING_KEY, account)) if self.db is not None
                else self._agy_live_cache.get(account))
        updated = snap.get('updated_at') if isinstance(snap, dict) else None
        return not isinstance(updated, (int, float)) or time.time() - updated >= max_age

    def _home(self, engine):
        return ea.home(engine, ea.active(self.db, engine), ea._default_home(engine))

    async def _query_agy_quota_bound(self, model: str | None = None) -> dict[str, Any]:
        """在当前已绑定的 AGY 账号上下文中执行配额探测并落盘对应账号快照。"""
        account = ea.active(self.db, 'agy')
        model = valid_agy_model(model)
        if not model and self.db:
            row = self.db._connect().execute("SELECT preferred_model FROM threads WHERE preferred_engine='agy' ORDER BY updated_at DESC, id DESC LIMIT 1").fetchone()
            model = valid_agy_model(row[0] if row else None) or valid_agy_model(self.db.get_setting(ea.scoped('agy_default_model', account)))
        model = model or valid_agy_model(ENGINE_SPECS['agy'].get('default_model'))
        home = self._home('agy')
        try:
            probed = await probe_agy_quota_interactive(self.exit_router, home, model=model)
        except TimeoutError:
            probed = {"error": "AGY 配额查询超时"}
        except Exception as exc:
            probed = {"error": f"AGY 配额查询异常（{type(exc).__name__}）"}
        windows = probed.get("windows") or []
        error = probed.get("error")
        if probed.get("auth_required"):
            error = error or "AGY 尚未登录"
        elif not probed.get("ok") or not (windows or probed.get("credits")):
            # 上游只返回非 5h 新桶或仅返回点数时同样视为有效结果。
            error = error or ("未解析到任何有效额度窗口或点数" if not windows else "未解析到有效额度窗口")
        if not error:
            snap = {"queried_model": model, "windows": windows, "credits": probed.get("credits"), "updated_at": time.time(),
                    "stale": False, "error": None}
            if self.db is not None:
                self.db.set_setting(ea.scoped(AGY_QUOTA_SETTING_KEY, account), snap)
            self._agy_live_cache[account] = snap
        self._agy_query_errors[account] = error
        # 汇总读取时单独替换 AGY 卡，无须让刚预刷的其他引擎快照失效。
        q_card = await self._inspect_agy_quota(home)
        if not error:
            q_card["note"] = "本次查询已取得实时额度"
        return {"ok": not error, "error": error, "queried_model": model, "quota": q_card}

    @ea.pinned
    async def query_agy_quota_now(self, model: str | None = None, account: str | None = None) -> dict[str, Any]:
        if account not in (None, ""):
            chosen = ea.choose(self.db, "agy", str(account).strip())
            with ea.bound(self.db, "agy", chosen):
                return await self._query_agy_quota_bound(model=model)
        return await self._query_agy_quota_bound(model=model)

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
                            card = (await asyncio.wait_for(self._query_agy_quota_bound(), timeout=25))['quota']
                        except Exception as exc:
                            reason = "AGY 配额查询超时" if isinstance(exc, TimeoutError) else "AGY 配额查询失败"
                            self._agy_query_errors[ea.active(self.db, 'agy')] = reason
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
            return card

        items = list(group.get("items") or [])
        results = await asyncio.gather(*(_inspect_single_account(it) for it in items), return_exceptions=True)
        cards = []
        for item, result in zip(items, results):
            if isinstance(result, asyncio.CancelledError):
                raise result
            if isinstance(result, Exception):
                acct_id = str(item["id"])
                result = dict(engine=engine, name=ENGINE_SPECS[engine]["name"], account_id=acct_id,
                              account_label=str(item.get("name") or acct_id), is_active=acct_id == active_id,
                              gateway_binding=eng_bindings.get(acct_id), windows=[], stale=True,
                              error="该账号配额查询失败")
            cards.append(result)
        # 容量预测需读取历史样本，放到线程池执行，避免同步阻塞事件循环。
        enriched, _ = await asyncio.to_thread(attach_quota_forecasts, self.db, cards)
        for item_card in enriched:
            if isinstance(item_card, dict):
                item_card.setdefault("forecasts", [])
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
    async def get_all_quotas(self, force: bool = False, *, warm_after: float | None = None) -> list[dict[str, Any]]:
        cards = await ea.snapshot(self, 'snapshot', 'quotas', 60).get(
            lambda: [self._local_card(key) for key in ENGINE_SPECS],
            lambda: self._refresh_quotas(force), force, warm_after=warm_after,
        )
        return [await self._inspect_agy_quota(self._home('agy')) if card['engine'] == 'agy' else card for card in cards]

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
        return card

    def _local_card(self, key):
        installed = self._engine_installed(key)
        if row := gb.binding(self.db, key):
            # 网关通道卡片带上渠道标识，便于前端与汇总接口按渠道合并远端额度
            return dict(engine=key, name=ENGINE_SPECS[key]['name'], installed=installed, logged_in=True, windows=[],
                        can_query_live=False, display_mode='status', source='网关通道',
                        provider_id=str(row.get('provider_id') or ''), is_gateway_binding=True,
                        plan=row['provider_name'], account=row['name'], note=gb.account_note(row))
        if not installed:
            return dict(engine=key, name=ENGINE_SPECS[key]['name'], installed=False, logged_in=False,
                        windows=[], can_query_live=False, display_mode='status', note='本机未安装')
        if key in ('pi', 'openclaw'):
            from .embedded_engines import status
            return dict(status(key, self._home(key)), installed=installed)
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
                        windows=[], can_query_live=False, display_mode='status',
                        note=note or ('DeepSeek API Key 已配置' if logged else '尚未配置 DeepSeek API Key'))
        return dict(engine=key, name=ENGINE_SPECS[key]['name'], installed=True, logged_in=has_local_auth(self._home(key), key),
                    windows=[], can_query_live=False, display_mode='status', note='本地凭据状态')

    async def _refresh_quotas(self, force):
        # 按 ENGINE_SPECS 顺序并发刷新，适配器注册表统一分发
        cards = await asyncio.gather(*(
            self._engine_quota_card(engine, force=force, main_refresh=True) for engine in ENGINE_SPECS
        ))
        return list(cards)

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
        if hasattr(self.exit_router, 'build_cli_env'):
            env = self.exit_router.build_cli_env(base_env, ENGINE_SPECS['droid']['default_exit'], pty_mode=False)
        else:
            env = base_env
            proxy = self.exit_router.proxy_url_for(ENGINE_SPECS['droid']['default_exit'])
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
                    windows=[], can_query_live=False, display_mode='status', note='未检测到 Factory 凭据')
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
                ENGINE_SPECS['droid']['default_exit'], 'GET', 'https://api.factory.ai/api/billing/limits',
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
                    ENGINE_SPECS["codex"]["default_exit"], "GET", "https://chatgpt.com/backend-api/wham/usage", headers=headers,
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
                    ENGINE_SPECS["claude"]["default_exit"], "GET", "https://api.anthropic.com/api/oauth/usage", headers=headers,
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
            "logged_in": False,
            "plan": "",
            "account": "",
            "windows": [],
            "credits": None,
            "source": "",
            "tui_cmd": "agy",
            "stale": True,
            "updated_at": None,
            "error": query_error,
            "note": "尚未登录 AGY CLI",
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

        if isinstance(snap, dict) and snap.get("windows"):
            base_info["windows"] = list(snap.get("windows") or [])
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
            return base_info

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
                "direct", "GET", quota_url, headers=headers,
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
                "direct", "GET", quota_url, headers=headers,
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

    async def _inspect_workbuddy_quota(self, home: Path, force: bool = False) -> dict[str, Any]:
        spec = ENGINE_SPECS["workbuddy"]
        auth = inspect_workbuddy_local_auth(home)
        base_info: dict[str, Any] = {
            "engine": "workbuddy",
            "name": spec["name"],
            "display_mode": "credits",
            "logged_in": bool(auth["logged_in"]),
            "site": auth["site"] if auth["logged_in"] else "",
            "plan": "中国站" if auth["logged_in"] and auth["site"] == "China" else ("国际站" if auth["logged_in"] else ""),
            "account": str(auth["account"] or ""),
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
            "note": "尚未登录 WorkBuddy CLI",
        }
        if not auth["logged_in"]:
            return base_info

        access_token = str(auth["access_token"] or "")
        configured_ep = str(auth["endpoint"] or "https://copilot.tencent.com").rstrip("/")
        endpoints: list[str] = []
        if configured_ep:
            endpoints.append(configured_ep)
        if auth["site"] == "China" and "https://copilot.tencent.com" not in endpoints:
            endpoints.append("https://copilot.tencent.com")
        elif auth["site"] == "International":
            # 两个国际域名互为回退，保留凭证首选端点并去重。
            for fallback in ("https://www.codebuddy.ai", "https://www.workbuddy.ai"):
                if fallback not in endpoints:
                    endpoints.append(fallback)

        async def _fetch_checkin() -> Any:
            # 仅中国站支持签到，国际站不得发起任何签到状态请求。
            if auth["site"] != "China" or self.wb_checkin is None:
                return None
            try:
                return await self.wb_checkin.query_remote_status(force=force)
            except Exception:
                return self.wb_checkin.public_summary()

        fetch_errors: dict[str, str] = {}

        async def _fetch_resource(path: str) -> dict[str, Any] | None:
            if not access_token:
                fetch_errors[path] = "未取得访问令牌"
                return None
            headers = build_workbuddy_headers(auth)
            for ep in endpoints:
                try:
                    resp = await self._quota_request(
                        "direct", "POST", f"{ep}/billing/meter/{path}",
                        json={},
                        headers=headers,
                        timeout=httpx.Timeout(5.0, connect=3.0),
                    )
                    if resp.status_code != 200:
                        fetch_errors[path] = f"HTTP {resp.status_code}"
                        continue
                    payload = resp.json()
                    if path == "get-user-resource-summary":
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
            return None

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
            ENGINE_SPECS["muse"]["default_exit"],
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
