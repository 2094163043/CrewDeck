"""账号级 API Key 统一生命周期适配层。

本模块只负责按引擎注册表统一描述、写入、清除账号级 API Key，
不直接修改路由层与前端；所有对外返回值均只包含脱敏后的密钥信息。
"""
from __future__ import annotations

import copy
from typing import Any, Protocol, runtime_checkable

from . import engine_accounts as ea
from . import usage_core
from .custom_providers import (
    get_glm_config,
    get_kimi_config,
    mask_secret,
    set_glm_config,
    set_kimi_config,
)
from .usage_core import inspect_kimi_local_auth

# 旧路由沿用的清除哨兵；新接口禁止接收该哨兵，必须走显式 clear_account_key。
_KEY_SENTINEL = "__CLEAR__"

# GLM 站点下拉表单描述，供前端无硬编码渲染。
_GLM_OPTION_SCHEMA: list[dict[str, Any]] = [
    {
        "key": "site",
        "label": "站点",
        "type": "select",
        "options": [
            {"value": "cn", "label": "国内站"},
            {"value": "intl", "label": "国际站"},
        ],
    }
]

_GLM_HINT = "智谱 GLM 使用专属 API Key 认证"
_KIMI_HINT = "同时配置 API Key 与本地 OAuth 时，优先使用 API Key"


def _normalized_state(
    *,
    supported: bool,
    engine: str,
    account: str,
    has_key: bool,
    masked_key: str,
    logged_in: bool,
    auth_mode: str,
    supports_oauth: bool,
    options: dict[str, Any] | None = None,
    option_schema: list[dict[str, Any]] | None = None,
    hint: str = "",
) -> dict[str, Any]:
    """构造统一状态结构，绝不包含明文 api_key 字段。"""
    return {
        "supported": bool(supported),
        "engine": engine,
        "account": account,
        "has_key": bool(has_key),
        "masked_key": masked_key or "",
        "logged_in": bool(logged_in),
        "auth_mode": auth_mode or "none",
        "can_clear": bool(has_key),
        "supports_oauth": bool(supports_oauth),
        "options": copy.deepcopy(options or {}),
        "option_schema": copy.deepcopy(option_schema or []),
        "hint": hint or "",
    }


def _unsupported_state(engine: str, account: str | None) -> dict[str, Any]:
    """为不支持的引擎返回统一的只读占位状态。"""
    return _normalized_state(
        supported=False,
        engine=engine,
        account=str(account or ""),
        has_key=False,
        masked_key="",
        logged_in=False,
        auth_mode="none",
        supports_oauth=False,
        options={},
        option_schema=[],
        hint="",
    )


def _resolve_account(db, engine: str, account: str | None) -> str:
    """解析并校验目标账号槽位，默认槽位始终允许作为独立槽位使用。"""
    target = str(account or "").strip()
    if not target:
        try:
            target = str(ea.active(db, engine) or ea.DEFAULT)
        except Exception:
            target = ea.DEFAULT
    if target == ea.DEFAULT:
        return ea.DEFAULT
    return ea.choose(db, engine, target)


def _check_control_chars(raw: str, label: str) -> None:
    """拒绝任何换行、制表符、空字节等控制字符。"""
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw):
        raise ValueError(f"{label} API Key 格式无效：严禁包含换行或控制字符")


def _parse_key_input(
    api_key: Any,
    *,
    label: str,
    legacy_compat: bool,
    allow_empty_preserve: bool = False,
) -> tuple[str, str]:
    """解析 Key 输入并返回 (动作, 清洗后的 Key)。

    动作包括 set（写入）、clear（清除）、preserve（旧语义下空值保留原 Key）。
    """
    if api_key is None:
        raw = ""
    elif not isinstance(api_key, str):
        raise ValueError(f"{label} API Key 格式无效")
    else:
        raw = api_key
    _check_control_chars(raw, label)
    stripped = raw.strip()
    if stripped == _KEY_SENTINEL:
        if not legacy_compat:
            raise ValueError("API Key 更新接口不接受 __CLEAR__ 哨兵，请使用清除接口")
        return "clear", ""
    if not stripped:
        if legacy_compat:
            if allow_empty_preserve:
                return "preserve", ""
            return "clear", ""
        raise ValueError(f"{label} API Key 不能为空")
    return "set", stripped


def _glm_site_from_options(
    options: Any,
    *,
    current_site: str,
    legacy_compat: bool,
) -> str:
    """校验并提取 GLM 站点选项，旧语义下非法值回退到国内站。"""
    if options is None:
        return "cn" if legacy_compat else current_site
    if not isinstance(options, dict):
        raise ValueError("GLM 选项格式无效")
    raw_site = options.get("site")
    if raw_site is None or str(raw_site).strip() == "":
        return "cn" if legacy_compat else current_site
    site = str(raw_site).strip()
    if site not in ("cn", "intl"):
        if legacy_compat:
            return "cn"
        raise ValueError("GLM 站点无效，仅支持 cn 或 intl")
    return site


def _extract_legacy_api_key(payload: Any, api_key: Any) -> Any:
    """从旧路由请求体或显式参数中提取待写入的 Key 值。"""
    if api_key is not None:
        return api_key
    if isinstance(payload, dict):
        return payload.get("api_key")
    if isinstance(payload, str):
        return payload
    return None


def _extract_legacy_site(payload: Any, site: Any) -> Any:
    """从旧路由请求体或显式参数中提取 GLM 站点。"""
    if site is not None:
        return site
    if isinstance(payload, dict):
        return payload.get("site")
    return None


@runtime_checkable
class AccountKeyAdapter(Protocol):
    """账号级 API Key 适配器协议。"""

    engine: str
    supports_oauth: bool

    def describe(self, db, account: str | None = None) -> dict[str, Any]:
        """返回统一归一化后的账号 Key 状态。"""
        ...

    def set_key(
        self,
        db,
        account: str | None,
        api_key: Any,
        options: dict[str, Any] | None = None,
        *,
        legacy_compat: bool = False,
    ) -> dict[str, Any]:
        """写入账号级 Key 并返回最新状态。"""
        ...

    def clear_key(self, db, account: str | None) -> dict[str, Any]:
        """清除账号级 Key 并返回最新状态。"""
        ...

    def has_stored_key(self, db, account: str | None) -> bool:
        """判断账号槽位是否存有 Key。"""
        ...

    def legacy_key_config(self, db, account: str | None = None) -> dict[str, Any]:
        """返回旧路由 key-config 接口的兼容结构。"""
        ...

    def legacy_save_payload(
        self,
        db,
        account: str | None = None,
        payload: Any = None,
        *,
        api_key: Any = None,
        site: Any = None,
    ) -> dict[str, Any]:
        """按旧路由语义保存 Key 并返回旧格式响应片段。"""
        ...


class _GlmKeyAdapter:
    """智谱 GLM 纯 API Key 适配器。"""

    engine = "glm"
    supports_oauth = False

    def describe(self, db, account: str | None = None) -> dict[str, Any]:
        resolved = _resolve_account(db, self.engine, account)
        with ea.bound(db, self.engine, resolved):
            cfg = get_glm_config(db, include_secret=True)
        key = str(cfg.get("api_key") or "").strip()
        has_key = bool(key)
        return _normalized_state(
            supported=True,
            engine=self.engine,
            account=resolved,
            has_key=has_key,
            masked_key=mask_secret(key),
            logged_in=has_key,
            auth_mode="api_key" if has_key else "none",
            supports_oauth=self.supports_oauth,
            options={"site": str(cfg.get("site") or "cn")},
            option_schema=_GLM_OPTION_SCHEMA,
            hint=_GLM_HINT,
        )

    def set_key(
        self,
        db,
        account: str | None,
        api_key: Any,
        options: dict[str, Any] | None = None,
        *,
        legacy_compat: bool = False,
    ) -> dict[str, Any]:
        resolved = _resolve_account(db, self.engine, account)
        action, clean_key = _parse_key_input(
            api_key,
            label="GLM",
            legacy_compat=legacy_compat,
            allow_empty_preserve=True,
        )
        with ea.bound(db, self.engine, resolved):
            current_site = str(get_glm_config(db).get("site") or "cn")
            site = _glm_site_from_options(
                options, current_site=current_site, legacy_compat=legacy_compat
            )
            if action == "set":
                set_glm_config(db, api_key=clean_key, site=site)
            elif action == "preserve":
                set_glm_config(db, api_key="", site=site)
            else:
                set_glm_config(db, api_key=_KEY_SENTINEL, site=site)
        return self.describe(db, resolved)

    def clear_key(self, db, account: str | None) -> dict[str, Any]:
        resolved = _resolve_account(db, self.engine, account)
        with ea.bound(db, self.engine, resolved):
            current_site = str(get_glm_config(db).get("site") or "cn")
            set_glm_config(db, api_key=_KEY_SENTINEL, site=current_site)
        return self.describe(db, resolved)

    def has_stored_key(self, db, account: str | None) -> bool:
        resolved = _resolve_account(db, self.engine, account)
        with ea.bound(db, self.engine, resolved):
            cfg = get_glm_config(db, include_secret=True)
        return bool(str(cfg.get("api_key") or "").strip())

    def legacy_key_config(self, db, account: str | None = None) -> dict[str, Any]:
        resolved = _resolve_account(db, self.engine, account)
        with ea.bound(db, self.engine, resolved):
            return get_glm_config(db, include_secret=False)

    def legacy_save_payload(
        self,
        db,
        account: str | None = None,
        payload: Any = None,
        *,
        api_key: Any = None,
        site: Any = None,
    ) -> dict[str, Any]:
        resolved = _resolve_account(db, self.engine, account)
        key_val = _extract_legacy_api_key(payload, api_key)
        site_val = _extract_legacy_site(payload, site)
        options = {"site": str(site_val).strip() if site_val is not None and str(site_val).strip() else "cn"}
        self.set_key(db, resolved, key_val, options=options, legacy_compat=True)
        cfg = self.legacy_key_config(db, resolved)
        return {"ok": True, "glm_config": {**cfg, "account": resolved}}


class _KimiKeyAdapter:
    """Kimi Key 与 OAuth 双模适配器。"""

    engine = "kimi"
    supports_oauth = True

    def describe(self, db, account: str | None = None) -> dict[str, Any]:
        resolved = _resolve_account(db, self.engine, account)
        home = ea.home(self.engine, resolved, ea._default_home(self.engine))
        with ea.bound(db, self.engine, resolved):
            cfg = get_kimi_config(db, include_secret=True)
            auth = inspect_kimi_local_auth(home, db)
        key = str(cfg.get("api_key") or "").strip()
        has_key = bool(key)
        mode = str(auth.get("mode") or "").strip()
        if has_key:
            auth_mode = "api_key"
        elif mode in ("api_key", "oauth"):
            auth_mode = mode
        else:
            auth_mode = "none"
        return _normalized_state(
            supported=True,
            engine=self.engine,
            account=resolved,
            has_key=has_key,
            masked_key=mask_secret(key),
            logged_in=bool(auth.get("logged_in")) or has_key,
            auth_mode=auth_mode,
            supports_oauth=self.supports_oauth,
            options={},
            option_schema=[],
            hint=_KIMI_HINT,
        )

    def set_key(
        self,
        db,
        account: str | None,
        api_key: Any,
        options: dict[str, Any] | None = None,
        *,
        legacy_compat: bool = False,
    ) -> dict[str, Any]:
        resolved = _resolve_account(db, self.engine, account)
        action, clean_key = _parse_key_input(
            api_key,
            label="Kimi",
            legacy_compat=legacy_compat,
            allow_empty_preserve=False,
        )
        with ea.bound(db, self.engine, resolved):
            if action == "set":
                set_kimi_config(db, api_key=clean_key)
            else:
                set_kimi_config(db, api_key=_KEY_SENTINEL)
        return self.describe(db, resolved)

    def clear_key(self, db, account: str | None) -> dict[str, Any]:
        resolved = _resolve_account(db, self.engine, account)
        with ea.bound(db, self.engine, resolved):
            set_kimi_config(db, api_key=_KEY_SENTINEL)
        return self.describe(db, resolved)

    def has_stored_key(self, db, account: str | None) -> bool:
        resolved = _resolve_account(db, self.engine, account)
        with ea.bound(db, self.engine, resolved):
            cfg = get_kimi_config(db, include_secret=True)
        return bool(str(cfg.get("api_key") or "").strip())

    def legacy_key_config(self, db, account: str | None = None) -> dict[str, Any]:
        resolved = _resolve_account(db, self.engine, account)
        with ea.bound(db, self.engine, resolved):
            return get_kimi_config(db, include_secret=False)

    def legacy_save_payload(
        self,
        db,
        account: str | None = None,
        payload: Any = None,
        *,
        api_key: Any = None,
        site: Any = None,
    ) -> dict[str, Any]:
        resolved = _resolve_account(db, self.engine, account)
        key_val = _extract_legacy_api_key(payload, api_key)
        self.set_key(db, resolved, key_val, options=None, legacy_compat=True)
        cfg = self.legacy_key_config(db, resolved)
        return {"ok": True, "kimi_config": {**cfg, "account": resolved}}


# 账号级 Key 适配器注册表：后续新增 Key 型或双模 CLI 只需登记适配器。
ACCOUNT_KEY_ADAPTERS: dict[str, AccountKeyAdapter] = {
    "glm": _GlmKeyAdapter(),
    "kimi": _KimiKeyAdapter(),
}


def list_supported_key_engines() -> list[str]:
    """返回当前支持账号级 API Key 生命周期的引擎列表。"""
    return list(ACCOUNT_KEY_ADAPTERS.keys())


def is_key_engine_supported(engine: str | None) -> bool:
    """判断指定引擎是否已注册账号级 Key 适配器。"""
    return str(engine or "").strip() in ACCOUNT_KEY_ADAPTERS


def describe_account_key(db, engine: str, account: str | None = None) -> dict[str, Any]:
    """读取并返回指定账号的统一 Key 状态；不支持引擎返回 supported=False。"""
    eng = str(engine or "").strip()
    adapter = ACCOUNT_KEY_ADAPTERS.get(eng)
    if adapter is None:
        return _unsupported_state(eng, account)
    return adapter.describe(db, account)


def set_account_key(
    db,
    engine: str,
    account: str | None,
    api_key: Any,
    options: dict[str, Any] | None = None,
    *,
    legacy_compat: bool = False,
) -> dict[str, Any]:
    """写入指定账号的 API Key 并返回统一状态；新接口拒绝空值与清除哨兵。"""
    eng = str(engine or "").strip()
    adapter = ACCOUNT_KEY_ADAPTERS.get(eng)
    if adapter is None:
        raise ValueError(f"引擎 {eng or '未知'} 不支持账号级 API Key 配置")
    return adapter.set_key(db, account, api_key, options, legacy_compat=legacy_compat)


def clear_account_key(db, engine: str, account: str | None = None) -> dict[str, Any]:
    """清除指定账号的 API Key 并返回统一状态。"""
    eng = str(engine or "").strip()
    adapter = ACCOUNT_KEY_ADAPTERS.get(eng)
    if adapter is None:
        raise ValueError(f"引擎 {eng or '未知'} 不支持账号级 API Key 配置")
    return adapter.clear_key(db, account)


def account_has_stored_key(db, engine: str, account: str | None = None) -> bool:
    """统一判断指定账号槽位是否存有 Key。"""
    eng = str(engine or "").strip()
    adapter = ACCOUNT_KEY_ADAPTERS.get(eng)
    if adapter is None:
        return False
    try:
        resolved = _resolve_account(db, eng, account)
    except ValueError:
        return False
    return bool(adapter.has_stored_key(db, resolved))


def legacy_key_config(db, engine: str, account: str | None = None) -> dict[str, Any]:
    """按旧 key-config 接口结构返回账号配置，严禁包含明文密钥。"""
    eng = str(engine or "").strip()
    adapter = ACCOUNT_KEY_ADAPTERS.get(eng)
    if adapter is None:
        raise ValueError("该引擎不使用内置 Key 配置")
    return adapter.legacy_key_config(db, account)


def legacy_save_payload(
    db,
    engine: str,
    account: str | None = None,
    payload: Any = None,
    api_key: Any = None,
    site: Any = None,
) -> dict[str, Any]:
    """按旧路由兼容语义保存 Key 并返回旧格式响应片段。"""
    eng = str(engine or "").strip()
    adapter = ACCOUNT_KEY_ADAPTERS.get(eng)
    if adapter is None:
        raise ValueError("该引擎不使用内置 Key 配置")
    target = account
    if target is None and isinstance(payload, dict) and payload.get("account") is not None:
        target = payload.get("account")
    return adapter.legacy_save_payload(
        db, target, payload, api_key=api_key, site=site
    )


__all__ = [
    "ACCOUNT_KEY_ADAPTERS",
    "AccountKeyAdapter",
    "account_has_stored_key",
    "clear_account_key",
    "describe_account_key",
    "is_key_engine_supported",
    "legacy_key_config",
    "legacy_save_payload",
    "list_supported_key_engines",
    "set_account_key",
]
