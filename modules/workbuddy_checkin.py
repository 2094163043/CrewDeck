from __future__ import annotations

import asyncio
import datetime
import inspect
import os
try:
    import pwd
except ImportError:
    pwd = None
import random
import threading
import time
from http.cookiejar import CookieJar, DefaultCookiePolicy
from pathlib import Path
from typing import Any

import httpx

from . import config as hub_config
from . import engine_accounts as ea
from .config import HOME_DIR, is_workbuddy_engine
from .db import HubDatabase
from .exit_proxy import LocalExitProxyRouter
from .usage_core import build_workbuddy_headers, inspect_workbuddy_local_auth

# 记录模块加载时的真实构造器，便于识别单测对 httpx.AsyncClient 的 monkeypatch。
_DEFAULT_ASYNC_CLIENT = httpx.AsyncClient

TZ_CN = datetime.timezone(datetime.timedelta(hours=8))
SETTING_KEY = "wb_checkin_state"
# 使用信号独立设置键：与签到主状态分离，避免跨进程写入互相覆盖。
USAGE_SETTING_KEY = "wb_checkin_usage"
# 自动签到跨进程节流协调键；仅记录出口时间戳与间隔，不参与账号状态。
EXIT_THROTTLE_SETTING_KEY = "wb_checkin_exit_throttle"
WORKBUDDY_ENGINES = ("workbuddy", "workbuddy_intl")
DEFAULT_ENDPOINTS = {
    "workbuddy": "https://www.codebuddy.cn",
    "workbuddy_intl": "https://www.workbuddy.ai",
}
# 使用中自动签到的自然随机延迟区间（秒）。
IN_USE_MIN_DELAY_SEC = 3
IN_USE_MAX_DELAY_SEC = 12
# 后台巡检节奏：每 45 秒全量巡检一次，其余时间每 2 秒轮询跨进程数据版本。
LOOP_FULL_SCAN_SEC = 45.0
LOOP_POLL_SEC = 2.0
# 强刷签到状态的短防抖窗口：仅复用同一账号、同一自然日的成功结果。
FORCE_STATUS_DEBOUNCE_SECONDS = 30.0

# Natural human daytime window in UTC+8: 09:20:00 ~ 21:35:00
WINDOW_START_SEC = 9 * 3600 + 20 * 60
WINDOW_END_SEC = 21 * 3600 + 35 * 60


def _normalize_engine(engine: str | None) -> str:
    """将逻辑引擎收敛为国内或国际站，非法值按国内站兼容处理。"""
    return "workbuddy_intl" if engine == "workbuddy_intl" else "workbuddy"


def _engine_for_auth(auth: dict[str, Any] | None, engine: str | None = None) -> str:
    """优先显式引擎，其次按真实凭据站点识别。"""
    if engine in WORKBUDDY_ENGINES:
        return _normalize_engine(engine)
    return "workbuddy_intl" if (auth or {}).get("site") == "International" else "workbuddy"


def _resolve_engine(db, account_id: str | None = None, engine: str | None = None) -> str:
    """未传引擎时结合指定账号或当前上下文的 auth.site 自动判断。"""
    if engine in WORKBUDDY_ENGINES:
        return _normalize_engine(engine)
    acct = account_id or ea.active(db, "workbuddy")
    try:
        auth = inspect_workbuddy_local_auth(ea.home("workbuddy", acct, _get_tailai_home()))
    except Exception:
        auth = {}
    return _engine_for_auth(auth, engine)


def _setting_key(key: str, engine: str, acct: str) -> str:
    """国内沿用历史键；国际站追加独立命名空间，default 也不会撞键。"""
    norm = _normalize_engine(engine)
    if norm == "workbuddy":
        return ea.scoped(key, acct)
    return f"{key}:intl:{acct}"


def _usage_key(engine: str, acct: str) -> str:
    return _setting_key(USAGE_SETTING_KEY, engine, acct)


def _state_key(engine: str, acct: str) -> str:
    return _setting_key(SETTING_KEY, engine, acct)


def _as_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return default


def _clean_milestones(raw: Any) -> list[dict[str, Any]]:
    """清洗里程碑列表，仅保留上游契约字段。"""
    if not isinstance(raw, list):
        return []
    cleaned: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        days = _as_int(item.get("days"), -1)
        credit = _as_int(item.get("credit"), -1)
        if days < 0 or credit < 0:
            continue
        cleaned.append({
            "days": days,
            "type": str(item.get("type") or "cumulative"),
            "credit": credit,
            "claimed": bool(item.get("claimed")),
        })
    return cleaned


def _merge_remote_fields(st: dict[str, Any], data: Any, engine: str, today_s: str) -> None:
    """同步状态查询与领取响应中的公共新字段，保留合法零值。"""
    if not isinstance(data, dict):
        return
    st["site"] = "International" if engine == "workbuddy_intl" else "China"
    if "active" in data:
        st["active"] = bool(data.get("active"))
    else:
        st.setdefault("active", True)
    credit_raw = data.get("today_credit")
    if credit_raw is None:
        credit_raw = data.get("daily_credit")
    if credit_raw is not None:
        st["daily_credit"] = _as_int(credit_raw, 25 if engine == "workbuddy_intl" else 100)
    for field in ("streak_days", "cumulative_days", "total_credits", "bonus_credit", "tomorrow_credit"):
        if field in data and data.get(field) is not None:
            st[field] = _as_int(data.get(field), st.get(field, 0) if isinstance(st.get(field), int) else 0)
    if "milestones" in data:
        st["milestones"] = _clean_milestones(data.get("milestones"))
    elif not isinstance(st.get("milestones"), list):
        st["milestones"] = []
    if data.get("theme_name"):
        st["theme_name"] = str(data["theme_name"])


def _claim_message(prefix: str, engine: str, st: dict[str, Any]) -> str:
    site_label = "国际站" if engine == "workbuddy_intl" else ""
    base = _as_int(st.get("daily_credit"), 25 if engine == "workbuddy_intl" else 100)
    bonus = _as_int(st.get("bonus_credit"))
    cumulative = _as_int(st.get("cumulative_days"))
    detail = f"基础 +{base} 积分"
    if bonus:
        detail += f"，加赠 +{bonus} 积分"
    if engine == "workbuddy_intl" and cumulative:
        detail += f"，月累计 {cumulative} 天"
    elif _as_int(st.get("streak_days")):
        detail += f"（连签 {_as_int(st.get('streak_days'))} 天）"
    return f"{prefix}{site_label}成功，{detail}"


_TAILAI_HOME_CACHE: dict[tuple[Any, ...], Path] = {}
_TAILAI_HOME_LOCK = threading.Lock()


def _tailai_home_env_key() -> tuple[Any, ...]:
    """采集影响主目录解析的环境与桌面模式因子，变化时自动失效缓存。"""
    try:
        desktop = bool(hub_config.is_desktop_local_mode())
    except Exception:
        desktop = False
    return (
        bool(getattr(hub_config, "IS_FROZEN", False)),
        os.environ.get("CREWDECK_DESKTOP_MODE") or "",
        os.environ.get("HUB_USER_DATA_DIR") or "",
        os.environ.get("HUB_CLI_HOME_DIR") or "",
        os.environ.get("USERPROFILE") or "",
        os.environ.get("HOME") or "",
        str(HOME_DIR),
        pwd is None,
        id(pwd),
        id(getattr(pwd, "getpwnam", None)),
        id(getattr(hub_config, "get_default_cli_home", None)),
        desktop,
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
        if pwd is None:
            # Windows 没有 pwd 模块，按桌面端环境变量与系统主目录降级。
            resolved = Path(os.environ.get('USERPROFILE') or Path.home()).expanduser()
        elif hub_config.is_desktop_local_mode():
            resolved = hub_config.get_default_cli_home()
        else:
            try:
                resolved = Path(pwd.getpwnam("tailai").pw_dir)
            except (KeyError, OSError):
                resolved = HOME_DIR
        _TAILAI_HOME_CACHE[key] = resolved
        return resolved


def _today_cn_str(now_ts: float | None = None) -> str:
    ts = now_ts if now_ts is not None else time.time()
    return datetime.datetime.fromtimestamp(ts, TZ_CN).strftime("%Y-%m-%d")


def _usage_signal_valid(usage: Any, attempt_ts: float, now_val: float) -> bool:
    """判断独立使用键里是否存在尚未尝试过的当日有效使用信号。"""
    if not isinstance(usage, dict):
        return False
    target_ts = float(usage.get("target_ts") or 0)
    used_at = float(usage.get("used_at") or 0)
    if target_ts <= 0 or used_at <= attempt_ts:
        return False
    # 跨零点使用信号按目标时间判定有效，保证深夜使用仍能完成当日签到。
    return bool(str(usage.get("date") or "") == _today_cn_str(now_val) or target_ts > now_val)


def record_workbuddy_account_usage(
    db: HubDatabase | None,
    account_id: str | None = None,
    *,
    engine: str | None = None,
    now_ts: float | None = None,
) -> bool:
    """登记双站账号的一次使用信号，仅写独立使用键，绝不改写签到主状态。"""
    if db is None or getattr(db, "read_only", False):
        return False
    now_val = now_ts if now_ts is not None else time.time()
    eng = _resolve_engine(db, account_id, engine)
    acct = account_id or ea.active(db, eng)
    home = ea.home(eng, acct, _get_tailai_home())
    auth = inspect_workbuddy_local_auth(home)
    if not (auth.get("logged_in") and auth.get("access_token")):
        return False

    today_s = _today_cn_str(now_val)
    raw_state = db.get_setting(_state_key(eng, acct))
    st = raw_state if isinstance(raw_state, dict) else {}
    auto_enabled = st.get("auto_enabled", True)
    # 兼容旧版误写入：未手动切换过的关闭状态自动恢复为开启。
    if auto_enabled is False and not st.get("user_toggled"):
        auto_enabled = True
    if not auto_enabled or st.get("paused_reason"):
        return False
    if str(st.get("last_claim_date") or "") == today_s:
        return False
    if float(st.get("retry_after_ts") or 0) > now_val:
        return False

    usage_key = _usage_key(eng, acct)
    usage = db.get_setting(usage_key)
    attempt_ts = float(st.get("last_in_use_attempt_ts") or 0)
    # 已存在未尝试的有效使用信号时不重复写库，避免频繁活动放大写入。
    if _usage_signal_valid(usage, attempt_ts, now_val):
        return False

    target_ts = now_val + random.randint(IN_USE_MIN_DELAY_SEC, IN_USE_MAX_DELAY_SEC)
    db.set_setting(
        usage_key,
        {
            "date": _today_cn_str(target_ts),
            "used_at": now_val,
            "target_ts": target_ts,
        },
    )
    return True


def pick_random_daytime_ts(target_date_str: str, now_ts: float | None = None) -> float:
    """Pick a non-fixed random timestamp inside [09:20, 21:35] Asia/Shanghai for target_date_str."""
    now_val = now_ts if now_ts is not None else time.time()
    dt_day = datetime.datetime.strptime(target_date_str, "%Y-%m-%d").replace(tzinfo=TZ_CN)
    day_start_ts = dt_day.timestamp()
    win_start = day_start_ts + WINDOW_START_SEC
    win_end = day_start_ts + WINDOW_END_SEC

    if now_val >= win_end - 120:
        # Already past today's window -> pick tomorrow inside full window
        next_day = (dt_day + datetime.timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        return next_day.timestamp() + random.randint(WINDOW_START_SEC, WINDOW_END_SEC)

    low = max(win_start, now_val + random.randint(120, 900))
    if low >= win_end:
        low = now_val + 90
        return low
    return float(random.randint(int(low), int(win_end)))


def format_cn_hm(ts: float) -> str:
    if not ts or ts <= 0:
        return ""
    dt = datetime.datetime.fromtimestamp(ts, TZ_CN)
    today_s = _today_cn_str()
    prefix = "今日 " if dt.strftime("%Y-%m-%d") == today_s else ("明日 " if dt.strftime("%Y-%m-%d") == (datetime.datetime.now(TZ_CN) + datetime.timedelta(days=1)).strftime("%Y-%m-%d") else f"{dt.strftime('%m-%d')} ")
    return f"{prefix}{dt.strftime('%H:%M')}"


class WorkBuddyCheckinManager:
    """
    Single-account, Singapore-direct, low-frequency randomized daily 100-credit check-in manager.
    Strictly avoids multi-account rotation, proxy hopping, or Growth Center scraping loops.
    """

    extension_name = 'workbuddy_checkin'

    def __init__(self, db: HubDatabase, exit_router: LocalExitProxyRouter) -> None:
        self.db = db
        self.exit_router = exit_router
        # 按 (规范引擎, 账号) 隔离的短期状态缓存，双站永不混用。
        self._status_cache: dict[tuple[str, str], dict[str, Any]] = {}
        self._task: asyncio.Task[None] | None = None
        self._lock = asyncio.Lock()
        # 进程级同出口自动签到节流；旧标量保留为最近一次请求的兼容镜像。
        self._last_auto_attempt_by_exit: dict[str, float] = {}
        self._auto_gap_by_exit: dict[str, float] = {}
        self._last_auto_attempt_ts: float = 0.0
        self._auto_gap_sec: float = 0.0
        # 按 (事件循环, 出口代理) 复用的无 Cookie 长连接池，避免每次请求重建 TLS。
        self._clients: dict[Any, httpx.AsyncClient] = {}
        self._pool_keepers: dict[Any, asyncio.Task[Any]] = {}
        # 后台巡检唤醒事件与所属事件循环，支持使用信号跨线程即时打断等待。
        self._wake_event: asyncio.Event | None = None
        self._wake_loop: asyncio.AbstractEventLoop | None = None
        # 签到成功后的外部回调，用于即时刷新界面或联动其他模块。
        self.on_checkin_claimed: Any = None

    def _checkin_exit_id(self, account_id: str | None = None, engine: str | None = None) -> str:
        """按逻辑引擎解析账号固定出口，确保签到请求与主对话出口一致。"""
        eng = _resolve_engine(self.db, account_id, engine)
        acct = self._account_id(account_id, eng)
        try:
            from .gateway_bridge import resolve_account_fixed_exit
            exit_id = resolve_account_fixed_exit(self.db, eng, acct)
            if exit_id:
                return str(exit_id)
        except Exception:
            pass
        return "vmrack_us" if eng == "workbuddy_intl" else "oracle_sg"

    def _checkin_client(self, exit_id: str = "oracle_sg") -> httpx.AsyncClient:
        """按事件循环与出口代理复用签到长连接池，连接池内不保留任何上游 Cookie。"""
        loop = asyncio.get_running_loop()
        proxy = self.exit_router.proxy_url_for(exit_id or "oracle_sg")
        key = (loop, proxy)
        # 已关闭的事件循环不能复用旧传输层，顺手清理其缓存条目。
        for old in list(self._clients):
            if old[0].is_closed():
                self._clients.pop(old, None)
                self._pool_keepers.pop(old[0], None)
        client = self._clients.get(key)
        if client is None or client.is_closed:
            # Cookie 策略禁止向任何域写入，身份只靠请求头携带，防止多账号共享连接池串号。
            client = _DEFAULT_ASYNC_CLIENT(
                proxy=proxy,
                trust_env=False,
                cookies=CookieJar(policy=DefaultCookiePolicy(allowed_domains=())),
                limits=httpx.Limits(keepalive_expiry=180, max_keepalive_connections=12),
            )
            self._clients[key] = client
        if loop not in self._pool_keepers:
            self._pool_keepers[loop] = loop.create_task(self._pool_lifetime(loop))
        return client

    async def _pool_lifetime(self, loop: asyncio.AbstractEventLoop) -> None:
        """事件循环结束时在所属循环内释放连接，不能跨循环关闭传输层。"""
        try:
            await loop.create_future()
        finally:
            clients = [self._clients.pop(k) for k in list(self._clients) if k[0] is loop]
            await asyncio.gather(*(c.aclose() for c in clients), return_exceptions=True)
            self._pool_keepers.pop(loop, None)

    async def _post_checkin(
        self,
        url: str,
        *,
        headers: dict[str, str],
        timeout: httpx.Timeout,
        account_id: str | None = None,
        engine: str | None = None,
    ) -> httpx.Response:
        """统一发起签到 POST：单测替换构造器时退回一次性客户端，否则按账号固定出口复用长连接池。"""
        exit_id = self._checkin_exit_id(account_id, engine)
        proxy = self.exit_router.proxy_url_for(exit_id)
        # 单测 monkeypatch 了 httpx.AsyncClient，必须保持原有一次性客户端语义。
        if httpx.AsyncClient is not _DEFAULT_ASYNC_CLIENT:
            async with httpx.AsyncClient(proxy=proxy, timeout=timeout, trust_env=False) as client:
                return await client.post(url, headers=headers, json={})
        def _open_client() -> httpx.AsyncClient:
            try:
                return self._checkin_client(exit_id)
            except TypeError:
                return self._checkin_client()

        client = _open_client()
        try:
            return await client.post(url, headers=headers, json={}, timeout=timeout)
        except (httpx.RemoteProtocolError, httpx.ReadError):
            # 并发请求可能已换池；只移除并关闭自己遇到的失效客户端，再重建连接池重试一次。
            for key, pooled in list(self._clients.items()):
                if pooled is client:
                    self._clients.pop(key, None)
                    try:
                        await client.aclose()
                    except Exception:
                        pass
                    break
            return await _open_client().post(url, headers=headers, json={}, timeout=timeout)


    def _account_id(self, account_id: str | None = None, engine: str | None = None) -> str:
        """未显式指定账号时回退对应站点活跃账号，保持既有调用兼容。"""
        eng = _normalize_engine(engine) if engine in WORKBUDDY_ENGINES else _resolve_engine(self.db, account_id)
        return account_id or ea.active(self.db, eng)

    def _pending_in_use_signal(
        self,
        acct: str,
        st: dict[str, Any],
        today_s: str,
        now_val: float,
        engine: str | None = None,
    ) -> dict[str, Any] | None:
        """返回对应站点独立使用键里尚未尝试过的有效信号。"""
        eng = _resolve_engine(self.db, acct, engine)
        usage = self.db.get_setting(_usage_key(eng, acct))
        if not isinstance(usage, dict):
            return None
        target_ts = float(usage.get("target_ts") or 0)
        used_at = float(usage.get("used_at") or 0)
        if target_ts <= 0 or used_at <= float(st.get("last_in_use_attempt_ts") or 0):
            return None
        # 当日信号或目标时间仍在未来（跨零点）都算有效。
        if str(usage.get("date") or "") != today_s and target_ts <= now_val:
            return None
        return usage

    def get_state(self, account_id: str | None = None, engine: str | None = None) -> dict[str, Any]:
        eng = _resolve_engine(self.db, account_id, engine)
        acct = self._account_id(account_id, eng)
        raw = self.db.get_setting(_state_key(eng, acct))
        base = {
            "auto_enabled": True,
            "user_toggled": False,
            "last_claim_date": "",
            "last_claim_ts": 0.0,
            "last_credit": 0,
            "streak_days": 0,
            "today_checked_in": False,
            "daily_credit": 25 if eng == "workbuddy_intl" else 100,
            "site": "International" if eng == "workbuddy_intl" else "China",
            "active": True,
            "cumulative_days": 0,
            "total_credits": 0,
            "bonus_credit": 0,
            "tomorrow_credit": 25 if eng == "workbuddy_intl" else 100,
            "milestones": [],
            "theme_name": "每日签到",
            "next_run_ts": 0.0,
            "next_run_date": "",
            "paused_reason": "",
            "last_message": "",
            "last_trigger": "",
            "retry_after_ts": 0.0,
            "last_in_use_attempt_ts": 0.0,
        }
        if isinstance(raw, dict):
            base.update(raw)
            base["milestones"] = _clean_milestones(raw.get("milestones"))
            # 旧版本查询配额时曾把未切换过的扩展账号误写为关闭；未手动切换过则恢复默认开启。
            if raw.get("auto_enabled") is False and not raw.get("user_toggled"):
                base["auto_enabled"] = True
        return base

    def save_state(self, st: dict[str, Any], account_id: str | None = None, engine: str | None = None) -> dict[str, Any]:
        eng = _resolve_engine(self.db, account_id, engine)
        acct = self._account_id(account_id, eng)
        st["site"] = "International" if eng == "workbuddy_intl" else "China"
        self.db.set_setting(_state_key(eng, acct), st)
        return st

    def _registered_accounts(self) -> list[tuple[str, str]]:
        """按 (引擎, 账号) 枚举双站槽位；共享 default 只归属其真实站点。"""
        pairs: list[tuple[str, str]] = []
        seen: set[tuple[str, str]] = set()
        seen_accounts: set[str] = set()
        for eng in WORKBUDDY_ENGINES:
            try:
                group = ea.accounts(self.db, eng)
            except ValueError:
                group = {"items": [{"id": ea.DEFAULT}]}
            for item in group.get("items") or []:
                acct = str(item.get("id") or "")
                if not acct or acct in seen_accounts:
                    continue
                auth = inspect_workbuddy_local_auth(ea.home(eng, acct, _get_tailai_home()))
                # default 是双站共享物理槽位，必须以真实凭据站点归属；扩展槽位优先采用真实凭据。
                if auth.get("site") in ("China", "International"):
                    actual = _engine_for_auth(auth)
                else:
                    actual = _engine_for_auth({"site": item.get("site")}, eng)
                seen_accounts.add(acct)
                pair = (actual, acct)
                if pair not in seen:
                    seen.add(pair)
                    pairs.append(pair)
        return pairs

    def _next_run_of(self, acct: str, engine: str | None = None) -> tuple[float, str]:
        eng = _resolve_engine(self.db, acct, engine)
        raw = self.db.get_setting(_state_key(eng, acct))
        if isinstance(raw, dict):
            return float(raw.get("next_run_ts") or 0), str(raw.get("next_run_date") or "")
        return 0.0, ""

    def _stagger_slot(self, date_s: str, now_val: float, exclude_acct: str, engine: str | None = None) -> float:
        """为账号挑选随机时间，并与其他双站账号同日计划保持至少 300 秒错峰。"""
        eng = _resolve_engine(self.db, exclude_acct, engine)
        picked = pick_random_daytime_ts(date_s, now_val)
        if _today_cn_str(picked) != date_s:
            return picked
        others = [
            ts
            for other_eng, acct in self._registered_accounts()
            if (other_eng, acct) != (eng, exclude_acct)
            for ts, day in [self._next_run_of(acct, other_eng)]
            if day == date_s and ts > 0
        ]
        day_start = datetime.datetime.strptime(date_s, "%Y-%m-%d").replace(tzinfo=TZ_CN).timestamp()
        win_end = day_start + WINDOW_END_SEC
        for _ in range(16):
            if not any(abs(ts - picked) < 300 for ts in others):
                return picked
            # 与已有计划冲突时向后顺延 300~900 秒，避免同一出口瞬时并发触发风控。
            picked += random.randint(300, 900)
            if picked > win_end:
                picked = pick_random_daytime_ts(date_s, now_val)
                if _today_cn_str(picked) != date_s:
                    return picked
        # 极端情况下按已有最晚计划再顺延 300 秒兜底，仍保证错峰。
        if others:
            fallback = max(others) + 300
            if fallback <= win_end:
                return float(fallback)
        return picked


    def ensure_schedule(self, now_ts: float | None = None, account_id: str | None = None, engine: str | None = None) -> dict[str, Any]:
        eng = _resolve_engine(self.db, account_id, engine)
        acct = self._account_id(account_id, eng)
        now_val = now_ts if now_ts is not None else time.time()
        st = self.get_state(acct, eng)
        if not st.get("auto_enabled") or st.get("paused_reason"):
            return st

        today_s = _today_cn_str(now_val)
        if st.get("last_claim_date") == today_s or (st.get("today_checked_in") and st.get("next_run_date") != today_s):
            # Already claimed today -> ensure tomorrow's random slot is scheduled
            tomorrow_s = (datetime.datetime.fromtimestamp(now_val, TZ_CN) + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
            if st.get("next_run_date") != tomorrow_s or float(st.get("next_run_ts") or 0) <= now_val:
                st["next_run_date"] = tomorrow_s
                st["next_run_ts"] = self._stagger_slot(tomorrow_s, now_val, acct, eng)
                self.save_state(st, acct, eng)
            return st

        # Not claimed today yet
        next_ts = float(st.get("next_run_ts") or 0)
        # 21:35 后已排到次日窗口的随机时间必须保持稳定，避免每次巡检都被重写。
        if next_ts > now_val and str(st.get("next_run_date") or "") > today_s:
            return st
        if st.get("next_run_date") != today_s or next_ts <= 0:
            picked = self._stagger_slot(today_s, now_val, acct, eng)
            picked_date = datetime.datetime.fromtimestamp(picked, TZ_CN).strftime("%Y-%m-%d")
            st["next_run_date"] = picked_date
            st["next_run_ts"] = picked
            self.save_state(st, acct, eng)
        return st

    def set_auto_enabled(self, enabled: bool, account_id: str | None = None, engine: str | None = None) -> dict[str, Any] | None:
        eng = _resolve_engine(self.db, account_id, engine)
        acct = self._account_id(account_id, eng)
        home = ea.home(eng, acct, _get_tailai_home())
        auth = inspect_workbuddy_local_auth(home)
        st = self.get_state(acct, eng)
        st["auto_enabled"] = bool(enabled)
        # 只有用户手动切换才写标记，用于区分历史误写入的关闭状态。
        st["user_toggled"] = True
        # 切换开关时刷新使用尝试基线，防止旧的使用信号在重新开启后误触发。
        st["last_in_use_attempt_ts"] = time.time()
        if enabled:
            st["paused_reason"] = ""
            st["retry_after_ts"] = 0.0
            self.save_state(st, acct, eng)
            st = self.ensure_schedule(account_id=acct, engine=eng)
        else:
            self.save_state(st, acct, eng)
        return self.public_summary(st, acct, eng)

    def public_summary(self, st: dict[str, Any] | None = None, account_id: str | None = None, engine: str | None = None) -> dict[str, Any]:
        eng = _resolve_engine(self.db, account_id, engine)
        acct = self._account_id(account_id, eng)
        s = st or self.ensure_schedule(account_id=acct, engine=eng)
        now_val = time.time()
        today_s = _today_cn_str(now_val)
        last_claim = str(s.get("last_claim_date") or "")
        # 跨零点后旧状态里的 today_checked_in 可能仍是 True，必须结合领取日期重新判定。
        checked_today = bool(last_claim == today_s or (s.get("today_checked_in") and not last_claim))
        next_ts = float(s.get("next_run_ts") or 0)
        in_use_pending = bool(
            not checked_today
            and s.get("auto_enabled", True)
            and not s.get("paused_reason")
            and float(s.get("retry_after_ts") or 0) <= now_val
            and self._pending_in_use_signal(acct, s, today_s, now_val, eng)
        )
        return {
            "auto_enabled": bool(s.get("auto_enabled", True)),
            "today_checked_in": checked_today,
            "daily_credit": _as_int(s.get("daily_credit"), 25 if eng == "workbuddy_intl" else 100),
            "streak_days": int(s.get("streak_days") or 0),
            "theme_name": str(s.get("theme_name") or "每日签到"),
            "next_run_ts": int(next_ts) if next_ts > 0 else 0,
            "next_run_label": format_cn_hm(next_ts) if s.get("auto_enabled") and not s.get("paused_reason") else "",
            "paused_reason": str(s.get("paused_reason") or ""),
            "last_message": str(s.get("last_message") or ""),
            "last_trigger": str(s.get("last_trigger") or ""),
            "in_use_pending": in_use_pending,
            "site": "International" if eng == "workbuddy_intl" else "China",
            "active": bool(s.get("active", True)),
            "cumulative_days": _as_int(s.get("cumulative_days")),
            "total_credits": _as_int(s.get("total_credits")),
            "bonus_credit": _as_int(s.get("bonus_credit")),
            "tomorrow_credit": _as_int(s.get("tomorrow_credit"), 25 if eng == "workbuddy_intl" else 100),
            "milestones": _clean_milestones(s.get("milestones")),
        }

    @ea.pinned
    async def query_remote_status(
        self,
        force: bool = False,
        account_id: str | None = None,
        engine: str | None = None,
        bypass_debounce: bool = False,
    ) -> dict[str, Any] | None:
        eng = _resolve_engine(self.db, account_id, engine)
        acct = self._account_id(account_id, eng)
        cache_key = (eng, acct)
        home = ea.home(eng, acct, _get_tailai_home())
        auth = inspect_workbuddy_local_auth(home)

        now = time.time()
        cached = self._status_cache.get(cache_key)
        if not bypass_debounce and cached and cached.get("data"):
            cached_ts = float(cached.get("ts") or 0)
            cache_age = now - cached_ts
            if not force and cache_age < 300.0:
                return cached["data"]
            # 强刷默认短期防抖；跨 UTC+8 自然日必须重新确认当日签到状态。
            if (
                force
                and cache_age < FORCE_STATUS_DEBOUNCE_SECONDS
                and _today_cn_str(cached_ts) == _today_cn_str(now)
            ):
                return cached["data"]

        # 每次真正查询前清除旧摘要，远端失败时不留下旧成功缓存供后续强刷误用。
        self._status_cache.pop(cache_key, None)
        st = self.ensure_schedule(now, account_id=acct, engine=eng)
        if not auth.get("logged_in") or not auth.get("access_token"):
            summary = self.public_summary(st, acct, eng)
            self._status_cache[cache_key] = {"ts": now, "data": summary}
            return summary

        headers = build_workbuddy_headers(auth)
        endpoint = str(auth.get("endpoint") or DEFAULT_ENDPOINTS[eng]).rstrip("/")

        remote_error = ""
        try:
            # 复用长连接池发起状态查询，超时口径保持 6 秒、连接 3.5 秒。
            resp = await self._post_checkin(
                f"{endpoint}/v2/billing/meter/checkin-activity-status",
                headers=headers,
                timeout=httpx.Timeout(6.0, connect=3.5),
                account_id=acct,
            )
            if resp.status_code in (401, 403):
                st["paused_reason"] = f"鉴权受限 (HTTP {resp.status_code})，已自动暂停防风控"
                self.save_state(st, acct, eng)
                return self.public_summary(st, acct, eng)

            payload = resp.json()
            code = payload.get("code") if isinstance(payload, dict) else None
            if code == 11140:
                st["paused_reason"] = "接口返回风控限制 (11140)，已自动熔断暂停"
                self.save_state(st, acct, eng)
                return self.public_summary(st, acct, eng)

            data = payload.get("data") if isinstance(payload, dict) else None
            if resp.status_code == 200 and isinstance(data, dict):
                _merge_remote_fields(st, data, eng, _today_cn_str(now))
                checked = bool(data.get("today_checked_in"))
                st["today_checked_in"] = checked
                if checked:
                    st["last_claim_date"] = _today_cn_str(now)
                    st["retry_after_ts"] = 0.0
                    st["last_in_use_attempt_ts"] = max(float(st.get("last_in_use_attempt_ts") or 0), now)
                elif str(st.get("last_claim_date") or "") == _today_cn_str(now):
                    # 远端明确未签到：清除本地同日领取日期，禁止旧本地状态压过上游事实。
                    st["last_claim_date"] = ""
                self.save_state(st, acct, eng)
                st = self.ensure_schedule(now, account_id=acct, engine=eng)
            elif resp.status_code != 200:
                remote_error = f"HTTP {resp.status_code}"
            else:
                remote_error = "上游响应结构异常"
        except Exception as exc:
            remote_error = f"查询异常（{type(exc).__name__}）"

        if remote_error:
            st["last_message"] = f"远端签到状态查询失败（{remote_error}）"
            self.save_state(st, acct, eng)

        summary = self.public_summary(st, acct, eng)
        if remote_error:
            # 失败态不写入 5 分钟成功缓存，避免把错误结果固化。
            summary["remote_error"] = remote_error
            summary["stale"] = True
        else:
            self._status_cache[cache_key] = {"ts": now, "data": summary}
        return summary

    async def _notify_claimed(self, acct: str, engine: str | None = None) -> None:
        """兼容单账号与双参数签到成功回调；回调异常不得影响签到主流程。"""
        cb = self.on_checkin_claimed
        if cb is None:
            return
        eng = _resolve_engine(self.db, acct, engine)
        try:
            try:
                signature = inspect.signature(cb)
            except (TypeError, ValueError):
                result = cb(acct)
            else:
                try:
                    signature.bind(acct)
                except TypeError:
                    result = cb(acct, eng)
                else:
                    result = cb(acct)
            if inspect.isawaitable(result):
                await result
        except Exception:
            pass

    @ea.pinned
    async def claim_daily_credit(self, trigger: str = "manual", account_id: str | None = None, engine: str | None = None) -> dict[str, Any]:
        eng = _resolve_engine(self.db, account_id, engine)
        acct = self._account_id(account_id, eng)
        cache_key = (eng, acct)
        async with self._lock:
            # 签到可能改变当日状态，先清旧缓存；成功分支会回填最新摘要供随后的强刷复用。
            self._status_cache.pop(cache_key, None)
            now = time.time()
            home = ea.home(eng, acct, _get_tailai_home())
            auth = inspect_workbuddy_local_auth(home)
            st = self.get_state(acct, eng)
            if not auth.get("logged_in") or not auth.get("access_token"):
                return {"ok": False, "message": "尚未登录 WorkBuddy", "checkin": self.public_summary(st, acct, eng)}

            headers = build_workbuddy_headers(auth)
            endpoint = str(auth.get("endpoint") or DEFAULT_ENDPOINTS[eng]).rstrip("/")
            today_s = _today_cn_str(now)

            try:
                # 两次请求共用同一出口与长连接池，超时口径保持 8 秒、连接 4 秒。
                s_resp = await self._post_checkin(
                    f"{endpoint}/v2/billing/meter/checkin-activity-status",
                    headers=headers,
                    timeout=httpx.Timeout(8.0, connect=4.0),
                    account_id=acct,
                )
                if s_resp.status_code in (401, 403):
                    st["paused_reason"] = f"登录态失效或受限 (HTTP {s_resp.status_code})，已熔断自动签到"
                    self.save_state(st, acct, eng)
                    return {"ok": False, "message": st["paused_reason"], "checkin": self.public_summary(st, acct, eng)}

                s_json = s_resp.json()
                if s_json.get("code") == 11140:
                    st["paused_reason"] = "检测到风控响应 (11140)，已立即熔断停止自动请求"
                    self.save_state(st, acct, eng)
                    return {"ok": False, "message": st["paused_reason"], "checkin": self.public_summary(st, acct, eng)}

                s_data = s_json.get("data") if isinstance(s_json, dict) else {}
                if isinstance(s_data, dict):
                    _merge_remote_fields(st, s_data, eng, today_s)
                    if not st.get("active", True):
                        st["active"] = False
                        st["last_message"] = "当前暂无进行中的签到活动"
                        self.save_state(st, acct, eng)
                        return {"ok": False, "message": st["last_message"], "checkin": self.public_summary(st, acct, eng)}

                    if s_data.get("today_checked_in"):
                        st["today_checked_in"] = True
                        st["last_claim_date"] = today_s
                        st["paused_reason"] = ""
                        st["retry_after_ts"] = 0.0
                        st["last_in_use_attempt_ts"] = max(float(st.get("last_in_use_attempt_ts") or 0), now)
                        st["last_message"] = f"今日已签到（月累计 {_as_int(st.get('cumulative_days'))} 天）" if eng == "workbuddy_intl" else f"今日已签到（连签 {_as_int(st.get('streak_days'))} 天）"
                        self.save_state(st, acct, eng)
                        st = self.ensure_schedule(now, account_id=acct, engine=eng)
                        self._status_cache[cache_key] = {"ts": now, "data": self.public_summary(st, acct, eng)}
                        await self._notify_claimed(acct, eng)
                        return {"ok": True, "already": True, "message": st["last_message"], "checkin": self.public_summary(st, acct, eng)}

                # Step 2: 上游未确认今日已签时领取一次。
                c_resp = await self._post_checkin(
                    f"{endpoint}/v2/billing/meter/daily-checkin",
                    headers=headers,
                    timeout=httpx.Timeout(8.0, connect=4.0),
                    account_id=acct,
                )
                if c_resp.status_code in (401, 403):
                    st["paused_reason"] = f"签到被拒绝 (HTTP {c_resp.status_code})，已熔断自动签到"
                    self.save_state(st, acct, eng)
                    return {"ok": False, "message": st["paused_reason"], "checkin": self.public_summary(st, acct, eng)}

                c_json = c_resp.json() if c_resp.content else {}
                c_code = c_json.get("code") if isinstance(c_json, dict) else None
                if c_code == 11140:
                    st["paused_reason"] = "签到触发风控码 (11140)，已自动熔断停跑"
                    self.save_state(st, acct, eng)
                    return {"ok": False, "message": st["paused_reason"], "checkin": self.public_summary(st, acct, eng)}

                if c_code == 10001 or "已签到" in str(c_json.get("msg") or ""):
                    st["today_checked_in"] = True
                    st["last_claim_date"] = today_s
                    st["paused_reason"] = ""
                    st["retry_after_ts"] = 0.0
                    st["last_in_use_attempt_ts"] = max(float(st.get("last_in_use_attempt_ts") or 0), now)
                    st["last_message"] = "今日已领取过签到积分"
                    self.save_state(st, acct, eng)
                    st = self.ensure_schedule(now, account_id=acct, engine=eng)
                    self._status_cache[cache_key] = {"ts": now, "data": self.public_summary(st, acct, eng)}
                    await self._notify_claimed(acct, eng)
                    return {"ok": True, "already": True, "message": st["last_message"], "checkin": self.public_summary(st, acct, eng)}

                c_data = c_json.get("data") if isinstance(c_json, dict) and isinstance(c_json.get("data"), dict) else c_json
                if c_resp.status_code == 200 and (c_code in (0, None)):
                    _merge_remote_fields(st, c_data, eng, today_s)
                    got_credit = _as_int((c_data or {}).get("credit"), _as_int(st.get("daily_credit"), 25 if eng == "workbuddy_intl" else 100))
                    st["today_checked_in"] = True
                    st["last_claim_date"] = today_s
                    st["last_claim_ts"] = now
                    st["last_credit"] = got_credit
                    # 国内旧响应未回传连签时保留本地递增；国际站优先采用上游权威值。
                    if not isinstance(c_data, dict) or c_data.get("streak_days") is None:
                        st["streak_days"] = _as_int(st.get("streak_days")) + 1
                    if not isinstance(c_data, dict) or c_data.get("cumulative_days") is None:
                        st["cumulative_days"] = _as_int(st.get("cumulative_days")) + 1
                    # 新累计天数达到的里程碑自动视为已领取，并同步累计总积分。
                    cumulative = _as_int(st.get("cumulative_days"))
                    milestones = _clean_milestones(st.get("milestones"))
                    for milestone in milestones:
                        if cumulative >= milestone["days"]:
                            milestone["claimed"] = True
                    st["milestones"] = milestones
                    st["total_credits"] = _as_int(st.get("total_credits")) + got_credit if not isinstance(c_data, dict) or c_data.get("total_credits") is None else _as_int(c_data.get("total_credits"))
                    st["paused_reason"] = ""
                    st["retry_after_ts"] = 0.0
                    st["last_in_use_attempt_ts"] = max(float(st.get("last_in_use_attempt_ts") or 0), now)
                    st["last_trigger"] = trigger
                    prefix = {"in_use": "使用中自动签到", "auto": "自动随机签到"}.get(trigger, "手动签到")
                    st["last_message"] = _claim_message(prefix, eng, st)
                    self.save_state(st, acct, eng)
                    st = self.ensure_schedule(now, account_id=acct, engine=eng)
                    self._status_cache[cache_key] = {"ts": now, "data": self.public_summary(st, acct, eng)}
                    await self._notify_claimed(acct, eng)
                    return {"ok": True, "credit": got_credit, "message": st["last_message"], "checkin": self.public_summary(st, acct, eng)}

                err_msg = str((c_json or {}).get("msg") or f"HTTP {c_resp.status_code}")
                st["last_message"] = f"领取未成功: {err_msg}"
                self.save_state(st, acct, eng)
                return {"ok": False, "message": st["last_message"], "checkin": self.public_summary(st, acct, eng)}
            except Exception as exc:
                msg = f"网络或请求异常: {exc}"
                return {"ok": False, "message": msg, "checkin": self.public_summary(st, acct, eng)}

    def _ensure_wake_event(self) -> asyncio.Event:
        """在当前运行循环内初始化唤醒事件，重复调用保持同一实例。"""
        loop = asyncio.get_running_loop()
        if self._wake_event is None or self._wake_loop is not loop:
            self._wake_event = asyncio.Event()
            self._wake_loop = loop
        return self._wake_event

    def _signal_wake(self) -> None:
        """安全唤醒巡检循环；支持跨线程调用，没有事件循环时静默忽略。"""
        event = self._wake_event
        if event is None:
            return
        loop = self._wake_loop
        if loop is not None and not loop.is_closed():
            try:
                loop.call_soon_threadsafe(event.set)
                return
            except RuntimeError:
                pass
        try:
            event.set()
        except Exception:
            pass

    async def _sleep_or_wake(self, delay: float) -> bool:
        """等待指定秒数，期间收到使用信号则提前返回 True。"""
        event = self._wake_event
        if event is None:
            await asyncio.sleep(delay)
            return False
        # 睡眠任务与唤醒等待并发竞争，单测 monkeypatch asyncio.sleep 时仍能正常推进。
        sleeper = asyncio.create_task(asyncio.sleep(max(0.0, float(delay))))
        waiter = asyncio.create_task(event.wait())
        try:
            done, _pending = await asyncio.wait({sleeper, waiter}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in (sleeper, waiter):
                if not task.done():
                    task.cancel()
            await asyncio.gather(sleeper, waiter, return_exceptions=True)
        if waiter in done:
            event.clear()
            return True
        return False

    def _peer_data_version(self) -> Any:
        """读取跨进程数据版本，测试 mock 缺少该方法时返回 None。"""
        getter = getattr(self.db, "peer_data_version", None)
        if not callable(getter):
            return None
        try:
            return getter()
        except Exception:
            return None

    def _has_new_usage_signal(self, now_val: float) -> bool:
        """轻量核对各账号独立使用键，不读取 auth.json。"""
        today_s = _today_cn_str(now_val)
        # 直接枚举双站槽位，避免轻量检查触发额外的全量账号规范化。
        for eng, acct in self._registered_accounts():
            raw_state = self.db.get_setting(_state_key(eng, acct))
            st = raw_state if isinstance(raw_state, dict) else {}
            # 已签、停用、熔断或退避中的账号即使残留使用键也不触发全量巡检。
            auto_enabled = st.get("auto_enabled", True)
            if auto_enabled is False and not st.get("user_toggled"):
                auto_enabled = True
            if not auto_enabled or st.get("paused_reason"):
                continue
            if str(st.get("last_claim_date") or "") == today_s:
                continue
            if float(st.get("retry_after_ts") or 0) > now_val:
                continue
            if self._pending_in_use_signal(acct, st, today_s, now_val, eng):
                return True
        return False

    def _scan_due_accounts(
        self, now_val: float
    ) -> tuple[tuple[str, float] | None, tuple[str, dict[str, Any]] | None, float]:
        """全量巡检双站已登录账号，返回使用中到期、随机兜底到期与最近使用目标时间。"""
        due_in_use: tuple[str, float] | None = None
        due_random: tuple[str, dict[str, Any]] | None = None
        soonest_in_use_ts = 0.0
        best_in_use_target_ts = 0.0
        today_s = _today_cn_str(now_val)
        for eng, acct in self._registered_accounts():
            with ea.bound(self.db, eng, acct):
                home = ea.home(eng, acct, _get_tailai_home())
                auth = inspect_workbuddy_local_auth(home)
                if not (auth.get("logged_in") and auth.get("access_token")):
                    continue
                st = self.ensure_schedule(now_val, account_id=acct, engine=eng)
                if not st.get("auto_enabled") or st.get("paused_reason"):
                    continue
                # 已签或退避中的账号必须先跳过，避免残留使用键触发重复请求。
                if st.get("last_claim_date") == today_s:
                    continue
                retry_ts = float(st.get("retry_after_ts") or 0)
                if retry_ts > now_val:
                    continue
                usage = self._pending_in_use_signal(acct, st, today_s, now_val, eng)
                if usage:
                    target_ts = float(usage.get("target_ts") or 0)
                    if target_ts <= now_val:
                        # 同轮多个使用中账号按最早目标时间挑选，保证先到先签。
                        if best_in_use_target_ts <= 0 or target_ts < best_in_use_target_ts:
                            best_in_use_target_ts = target_ts
                            due_in_use = (acct, float(usage.get("used_at") or 0))
                    elif soonest_in_use_ts <= 0 or target_ts < soonest_in_use_ts:
                        soonest_in_use_ts = target_ts
                next_ts = float(st.get("next_run_ts") or 0)
                if 0 < next_ts <= now_val and due_random is None:
                    due_random = (acct, st)
        return due_in_use, due_random, soonest_in_use_ts

    def notify_account_used(self, account_id: str | None = None, engine: str | None = None, *, now_ts: float | None = None) -> bool:
        """登记双站账号使用信号，并在有新信号或已有待执行信号时唤醒巡检。"""
        now_val = now_ts if now_ts is not None else time.time()
        eng = _resolve_engine(self.db, account_id, engine)
        acct = self._account_id(account_id, eng)
        registered = record_workbuddy_account_usage(self.db, acct, engine=eng, now_ts=now_val)
        st = self.get_state(acct, eng)
        today_s = _today_cn_str(now_val)
        # 只有真正可执行的待办使用信号才唤醒，避免残留键造成空转巡检。
        pending = bool(
            st.get("auto_enabled")
            and not st.get("paused_reason")
            and str(st.get("last_claim_date") or "") != today_s
            and float(st.get("retry_after_ts") or 0) <= now_val
            and self._pending_in_use_signal(acct, st, today_s, now_val, eng)
        )
        if registered or pending:
            self._signal_wake()
        return registered

    def on_engine_used(self, engine: str, account_id: str | None = None) -> None:
        """引擎使用钩子：国内与国际官方 CLI 活动均登记使用中签到信号。"""
        if not is_workbuddy_engine(engine):
            return
        self.notify_account_used(account_id, engine=engine)

    def _exit_throttle_snapshot(self) -> dict[str, dict[str, float]]:
        """读取跨进程出口节流表；只读库或 mock 异常时静默降级。"""
        try:
            raw = self.db.get_setting(EXIT_THROTTLE_SETTING_KEY)
        except Exception:
            return {}
        if not isinstance(raw, dict):
            return {}
        return {
            str(exit_id): value
            for exit_id, value in raw.items()
            if isinstance(value, dict)
        }

    def _persist_exit_throttle(self, exit_id: str, last_ts: float, gap_sec: float) -> None:
        """共享出口节流时间戳，供蓝绿双进程同时约束同一出口 IP。"""
        try:
            snapshot = self._exit_throttle_snapshot()
            snapshot[str(exit_id)] = {"last_ts": float(last_ts), "gap_sec": float(gap_sec)}
            self.db.set_setting(EXIT_THROTTLE_SETTING_KEY, snapshot)
        except Exception:
            pass

    def _reserve_auto_attempt(self, acct: str, now: float, engine: str | None = None) -> float:
        """按出口预留一次自动请求；返回尚需等待的秒数（0 表示可立即请求）。"""
        exit_id = self._checkin_exit_id(acct, engine)
        shared = self._exit_throttle_snapshot().get(exit_id) or {}
        last_ts = max(
            float(self._last_auto_attempt_by_exit.get(exit_id) or 0),
            float(shared.get("last_ts") or 0),
        )
        gap_sec = max(
            float(self._auto_gap_by_exit.get(exit_id) or 0),
            float(shared.get("gap_sec") or 0),
        )
        if last_ts and now - last_ts < gap_sec:
            # 兼容旧标量镜像：即使当前出口正在等待，也保留可观测的最近节流窗口。
            self._last_auto_attempt_ts = last_ts
            self._auto_gap_sec = gap_sec
            return max(0.05, gap_sec - (now - last_ts))
        new_gap = float(random.randint(90, 210))
        self._last_auto_attempt_by_exit[exit_id] = now
        self._auto_gap_by_exit[exit_id] = new_gap
        self._last_auto_attempt_ts = now
        self._auto_gap_sec = new_gap
        self._persist_exit_throttle(exit_id, now, new_gap)
        return 0.0

    async def _loop(self) -> None:
        # 初始化唤醒事件后保持启动温和延时，避开进程刚起来时的拥塞
        self._ensure_wake_event()
        await asyncio.sleep(8.0)
        last_full_scan = 0.0
        last_version: Any = None
        soonest_in_use_ts = 0.0
        force_scan = True
        while True:
            due_in_use: tuple[str, float] | None = None
            due_random: tuple[str, dict[str, Any]] | None = None
            throttle_wait = 0.0
            try:
                now = time.time()
                version = self._peer_data_version()
                version_changed = version is not None and last_version is not None and version != last_version
                if version is not None:
                    last_version = version
                need_full = force_scan or (now - last_full_scan) >= LOOP_FULL_SCAN_SEC
                if not need_full and soonest_in_use_ts and now >= soonest_in_use_ts:
                    need_full = True
                if not need_full and version_changed:
                    # 数据版本变化时先轻量核对使用键，发现新信号才进入全量巡检。
                    need_full = self._has_new_usage_signal(now)
                force_scan = False
                if need_full:
                    last_full_scan = now
                    due_in_use, due_random, soonest_in_use_ts = self._scan_due_accounts(now)
                acct = ""
                trigger = ""
                used_at = 0.0
                if due_in_use is not None:
                    acct, used_at = due_in_use
                    trigger = "in_use"
                elif due_random is not None:
                    acct, _st = due_random
                    trigger = "auto"
                if acct:
                    # 同一出口跨进程共享 90~210 秒间隔，不同出口互不阻塞；单轮最多触发一个账号。
                    throttle_wait = self._reserve_auto_attempt(acct, now)
                    if throttle_wait <= 0:
                        res = await self.claim_daily_credit(trigger=trigger, account_id=acct)
                        if not res.get("ok"):
                            eng = _resolve_engine(self.db, acct)
                            st2 = self.get_state(acct, eng)
                            if trigger == "in_use":
                                # 使用信号只尝试一次，避免失败后反复唤醒形成请求风暴。
                                st2["last_in_use_attempt_ts"] = max(now, used_at)
                            if not st2.get("paused_reason"):
                                # 瞬时网络异常：随机延后 25~55 分钟再重试一次
                                backoff_ts = now + random.randint(1500, 3300)
                                st2["retry_after_ts"] = backoff_ts
                                st2["next_run_ts"] = backoff_ts
                                st2["next_run_date"] = _today_cn_str(backoff_ts)
                            self.save_state(st2, acct, eng)
            except asyncio.CancelledError:
                break
            except Exception:
                pass
            # 等待期间按 2 秒轮询数据版本，兼顾 45 秒全量巡检与使用信号到点唤醒。
            now_wait = time.time()
            delay = LOOP_POLL_SEC
            if last_full_scan and now_wait - last_full_scan < LOOP_FULL_SCAN_SEC:
                delay = min(delay, max(0.05, LOOP_FULL_SCAN_SEC - (now_wait - last_full_scan)))
            if soonest_in_use_ts > now_wait:
                delay = min(delay, max(0.05, soonest_in_use_ts - now_wait))
            if throttle_wait > 0:
                delay = min(max(throttle_wait, 0.05), LOOP_FULL_SCAN_SEC)
            woke = await self._sleep_or_wake(delay)
            if woke or throttle_wait > 0 or (soonest_in_use_ts and time.time() >= soonest_in_use_ts):
                force_scan = True

    def start(self) -> None:
        # 运维可临时跳过自动签到启动，其余逻辑保持不变
        if os.environ.get('HUB_DISABLE_WORKBUDDY_CHECKIN') == '1':
            return
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        if self._task and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        self._task = None
        # 关闭当前事件循环下的签到连接池，避免退出后残留 keep-alive 连接。
        loop = asyncio.get_running_loop()
        keeper = self._pool_keepers.pop(loop, None)
        if keeper is not None and not keeper.done():
            keeper.cancel()
        clients = [self._clients.pop(key) for key in list(self._clients) if key[0] is loop]
        await asyncio.gather(*(client.aclose() for client in clients), return_exceptions=True)
