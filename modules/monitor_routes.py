"""副屏只读监工模块：完全独立可插拔，由 http_routes.py 薄接入。

组成：
- 只读防误触拦截：识别 5 类只读来源，统一拦截非安全写方法返回 403；
- 脱敏与截断辅助：邮箱/账户脱敏、文本压平截断；
- build_monitor_snapshot：纯只读聚合副屏看板全部数据（单项异常优雅降级）；
- register_monitor_routes：注册 GET /monitor 与 GET /api/monitor/snapshot。

严禁泄露明文邮箱、token、API Key、审批 payload 原文与子代理完整内容；
对外时间戳统一东八区（Asia/Shanghai）格式化。
"""

from __future__ import annotations

import asyncio
import copy
import inspect
import json
import os
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse

from . import inbox_core

# 只读 Cookie / 请求头常量
MONITOR_RO_COOKIE = 'tailai_monitor_ro'
MONITOR_RO_HEADER = 'x-tailai-monitor-readonly'
MONITOR_RO_ALT_HEADER = 'x-crewdeck-monitor-readonly'

# 配额拉取超时（秒），避免副屏聚合被慢配额源拖垮；测试可 monkeypatch。
MONITOR_QUOTA_TIMEOUT = 3.0

# 副屏快照短 TTL 响应缓存：2.5 秒内复用同一数据源结果，避免高频轮询重复聚合。
_MONITOR_SNAPSHOT_TTL = 2.5
_MONITOR_SNAPSHOT_CACHE: dict[tuple, tuple[tuple, float, dict]] = {}
_MONITOR_SNAPSHOT_CACHE_LOCK = threading.Lock()

# 多账号配额总超时：冷缓存由接线层限时等待，此处兜底任意注入的数据源。
MONITOR_MULTI_ACCOUNT_TIMEOUT = 3.2

# 东八区时区对象
_TZ_UTF8 = timezone(timedelta(hours=8))

# 活跃线程上限与排序分组
_MAX_ACTIVE_THREADS = 24
_MAX_SUBAGENTS_PER_THREAD = 12
# 接力记录保留窗口：waiting 恒保留，非 waiting 需在该秒数内更新过
_RELAY_FRESH_WINDOW_SEC = 2 * 3600
# 会话活动事件保留窗口与事件流上限
_THREAD_EVENT_FRESH_WINDOW_SEC = 24 * 3600
_MAX_RECENT_EVENTS = 20
# 副屏星系：主星、卫星、光流上限；终态回执仅保留最近一分钟。
_RECENT_TERMINAL_SUBAGENT_WINDOW_SEC = 60.0
_MAX_PLANETS = 6
_MAX_SATELLITES = 24
_MAX_ORBIT_STREAMS = 32

# 用户可见的服务名与状态文案（不暴露底层配置或运行错误原文）。
_SERVICE_NAMES = {
    'agy': 'Antigravity',
    'codex': 'Codex',
    'claude': 'Claude',
    'kimi': 'Kimi Code',
    'glm': 'GLM Coding',
    'workbuddy': 'WorkBuddy 国内',
    'workbuddy_intl': 'WorkBuddy 国际',
    'droid': 'Factory Droid',
    'pi': 'Pi Coding Agent',
    'muse': 'Meta Muse',
    'deepseek': 'DeepSeek',
    'openclaw': 'OpenClaw',
    'local': '本地服务',
    'hub': 'Hub 工作台',
}
_PLANET_ORDER = (
    'agy', 'pi', 'codex', 'claude', 'workbuddy', 'workbuddy_intl', 'kimi',
    'droid', 'glm', 'deepseek', 'openclaw', 'muse', 'local',
)
_PLANET_SHORT_LABELS = {
    'agy': 'Antigravity', 'pi': 'Pi', 'codex': 'Codex', 'claude': 'Claude',
    'workbuddy': 'WB国内', 'workbuddy_intl': 'WB国际', 'kimi': 'Kimi', 'droid': 'Droid', 'glm': 'GLM',
    'deepseek': 'DS', 'openclaw': 'OC', 'muse': 'Muse', 'local': '本地', 'hub': 'Hub',
}
_TERMINAL_SUBAGENT_STATUSES = frozenset({
    'done', 'completed', 'success', 'succeeded', 'failed', 'error',
    'cancelled', 'canceled', 'interrupted',
})
_RELAY_EVENT_LABELS = {
    'triggered': '接力已触发', 'failed': '接力失败', 'blocked': '接力已阻断',
}

# 只读拦截命中的安全方法
_SAFE_METHODS = frozenset({'GET', 'HEAD', 'OPTIONS'})
_TRUE_VALUES = frozenset({'1', 'true', 'yes'})
# 环境变量只读局域网模式的开关取值
_LAN_TRUE_VALUES = frozenset({'1', 'true'})


def _utc8_str(ts: float | None = None) -> str:
    """把时间戳格式化为东八区 'YYYY-MM-DD HH:MM:SS' 字符串。"""
    dt = datetime.fromtimestamp(ts if ts is not None else time.time(), _TZ_UTF8)
    return dt.strftime('%Y-%m-%d %H:%M:%S')


def _is_loopback_host(host: str | None) -> bool:
    """判定客户端地址是否为回环地址（127.x / ::1 / localhost）。"""
    if not host:
        return False
    host = str(host).strip().lower()
    if host in ('localhost', '::1'):
        return True
    # IPv4 回环网段与 IPv4-mapped IPv6 回环
    return host.startswith('127.') or host in ('::ffff:127.0.0.1', '::ffff:7f00:1')


# ---------------------------------------------------------------------------
# 只读防误触拦截
# ---------------------------------------------------------------------------

def is_monitor_readonly_request(request: Request) -> bool:
    """判断请求是否命中副屏只读监工模式。

    对安全方法（GET/HEAD/OPTIONS）恒返回 False；
    对非安全写方法，命中以下任一条件返回 True：
    1) 请求头 X-TailAI-Monitor-Readonly 为 1/true/yes（大小写不敏感）；
    2) Referer 路径为 /monitor 或以 /monitor/ 开头（只解析 path，不误伤主站 /）；
    3) Query 参数 readonly=1 或 monitor_readonly=1；
    4) Cookie tailai_monitor_ro == '1'；
    5) 环境变量 TAILAI_MONITOR_READONLY_LAN 为 1/true 且客户端 IP 非回环。
    """
    method = (request.method or 'GET').upper()
    if method in _SAFE_METHODS:
        return False

    # 1) 显式只读请求头
    header_value = str((request.headers.get(MONITOR_RO_ALT_HEADER) or request.headers.get(MONITOR_RO_HEADER)) or '').strip().lower()
    if header_value in _TRUE_VALUES:
        return True

    # 2) Referer 路径来自副屏 /monitor 页面（仅取 path，绝不误伤主站 / 标签页）
    referer = str(request.headers.get('referer') or '').strip()
    if referer:
        try:
            path = urlparse(referer).path or '/'
        except ValueError:
            path = '/'
        if path == '/monitor' or path.startswith('/monitor/'):
            return True

    # 3) Query 参数只读标记
    try:
        if str(request.query_params.get('readonly') or '') == '1':
            return True
        if str(request.query_params.get('monitor_readonly') or '') == '1':
            return True
    except Exception:
        pass

    # 4) 设备锁定 Cookie
    if str(request.cookies.get(MONITOR_RO_COOKIE) or '') == '1':
        return True

    # 5) 局域网强制只读环境变量 + 非回环客户端
    lan_flag = str(os.environ.get('CREWDECK_MONITOR_READONLY_LAN') or os.environ.get('TAILAI_MONITOR_READONLY_LAN') or '').strip().lower()
    if lan_flag in _LAN_TRUE_VALUES:
        client_host = request.client.host if request.client else None
        if not _is_loopback_host(client_host):
            return True

    return False


def monitor_readonly_guard_response(request: Request) -> JSONResponse | None:
    """只读守卫：命中拦截时返回 403 JSONResponse，否则返回 None 放行。"""
    if is_monitor_readonly_request(request):
        return JSONResponse(
            {
                'ok': False,
                'error': 'monitor_readonly',
                'detail': '副屏只读监工模式已拦截写操作',
            },
            status_code=403,
        )
    return None


# ---------------------------------------------------------------------------
# 脱敏与截断辅助
# ---------------------------------------------------------------------------

def mask_email_or_account(raw: str) -> str:
    """脱敏邮箱或账户名。

    - 邮箱：保留本地部分前缀 + '***@域名'；前缀较长保留 2 位，短前缀仅保留 1 位；
    - 非邮箱账户：保留前 2 后 2，中间以 *** 代替（过短时仅保留首 1 位）；
    - 空值返回 ''。
    """
    if not raw or not isinstance(raw, str):
        return ''
    text = raw.strip()
    if not text:
        return ''
    if '@' in text:
        local, _, domain = text.partition('@')
        if local and domain:
            prefix = local[:2] if len(local) > 2 else local[:1]
            return f'{prefix}***@{domain}'
        # 形如 '@domain' 或 'local@' 的畸形输入按账户规则兜底
    if len(text) <= 4:
        return text[:1] + '***'
    return text[:2] + '***' + text[-2:]


def truncate_text(text: str, limit: int) -> str:
    """压平空白并按 limit 截断，超长时以 '…' 结尾（结果长度不超过 limit）。"""
    if text is None:
        return ''
    flat = re.sub(r'\s+', ' ', str(text)).strip()
    if limit <= 0:
        return ''
    if len(flat) <= limit:
        return flat
    return flat[: max(1, limit - 1)] + '…'


# ---------------------------------------------------------------------------
# 内部数据适配小工具
# ---------------------------------------------------------------------------

def _as_int(value: Any, default: int = 0) -> int:
    """安全转 int，非法值回退默认。"""
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _as_float(value: Any, default: float = 0.0) -> float:
    """安全转 float，非法值回退默认。"""
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _as_bool(value: Any) -> bool:
    """宽松布尔化：兼容 int 与 str 布尔语义。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    return str(value).strip().lower() in _TRUE_VALUES


def _parse_json_list(raw: Any) -> list:
    """把 JSON 数组字符串安全解析为列表，非法内容回退空列表。"""
    if isinstance(raw, list):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            data = json.loads(raw)
        except (ValueError, TypeError):
            return []
        return data if isinstance(data, list) else []
    return []


def _threads_from_raw(raw: Any) -> list[dict]:
    """把线程快照数据源规整为 dict 列表，兼容 list / tuple / {'threads': [...]}。"""
    if raw is None:
        return []
    # 兼容 db.list_threads_with_last_messages 返回的 (threads, last_messages) 元组
    if isinstance(raw, tuple):
        raw = raw[0] if raw else None
    if isinstance(raw, dict):
        raw = raw.get('threads')
    if isinstance(raw, list):
        return [dict(item) for item in raw if isinstance(item, dict)]
    return []


def _event_title(title: Any) -> str:
    """事件标题只取会话标题，并统一用户可见措辞。"""
    return truncate_text(str(title or '').replace('引擎', '服务'), 80) or '(未命名会话)'


def _normalize_cli_key(raw: Any) -> str:
    """将历史 harness/engine 名称稳定归一到配额服务键，未知值回退 hub。"""
    key = str(raw or '').strip().lower().replace(' ', '-')
    if key in _SERVICE_NAMES:
        return key
    compact = re.sub(r'[^a-z0-9]+', '', key)
    aliases = (
        ('agy', ('agysdk', 'antigravity')),
        ('workbuddy', ('workbuddycli',)),
        ('openclaw', ('openclawcli',)),
        ('deepseek', ('deepseekcoder',)),
        ('claude', ('claudecode', 'anthropic')),
        ('codex', ('openai', 'codexcli', 'gpt')),
        ('pi', ('piagent', 'picodingagent', 'pie', 'pir',)),
        ('kimi', ('kimicode', 'moonshot')),
        ('droid', ('factorydroid', 'factory')),
        ('glm', ('zhipu', 'chatglm')),
        ('muse', ('metamuse',)),
    )
    for canonical, prefixes in aliases:
        if compact.startswith(prefixes):
            return canonical
    # 带版本/渠道后缀的名称（如 pi_agent、6.2astra）按已知品牌词归一。
    for token, canonical in (
        ('codex', 'codex'), ('claude', 'claude'), ('workbuddy', 'workbuddy'),
        ('openclaw', 'openclaw'), ('deepseek', 'deepseek'), ('factory', 'droid'),
        ('droid', 'droid'), ('moonshot', 'kimi'), ('kimi', 'kimi'),
        ('antigravity', 'agy'), ('picodingagent', 'pi'), ('piagent', 'pi'),
        ('metamuse', 'muse'), ('chatglm', 'glm'), ('zhipu', 'glm'),
    ):
        if token in compact:
            return canonical
    if compact in ('62astra', 'gpt52', 'gpt5', 'openai'):
        return 'codex'
    return 'hub'


_SECRET_TEXT_RE = re.compile(
    r'(?i)(?:bearer\s+)[a-z0-9._~+/=-]+|\bsk-[a-z0-9_-]{4,}|'
    r'\b(?:api[_-]?key|access[_-]?token|token|password|secret)\s*[:=]\s*[^\s,;]+|'
    r'[a-z0-9.!#$%&\'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+|'
    r'(?:^|\s)(?:~?/|[a-z]:\\|\\)[^\s]*'
)


def _sanitize_preview(raw: Any, limit: int = 120) -> str:
    """活动/摘要轻量脱敏：屏蔽凭据、邮箱与路径，再压平截断。"""
    text = _SECRET_TEXT_RE.sub('[已脱敏]', str(raw or ''))
    return truncate_text(text.replace('引擎', '服务'), limit)


def _service_name(raw: Any) -> str:
    """把内部服务标识转换为简洁的中文展示名。"""
    key = str(raw or '').strip().lower()
    if key in _SERVICE_NAMES:
        return _SERVICE_NAMES[key]
    if key.startswith('custom_'):
        return '自定义服务'
    return '当前服务'



def _duration_text(duration_ms: int) -> str:
    """整数毫秒转换为简洁中文耗时。"""
    seconds = max(0, _as_int(duration_ms)) // 1000
    if seconds >= 3600:
        return f'{seconds // 3600}h {(seconds % 3600) // 60}m'
    if seconds >= 60:
        return f'{seconds // 60}m {seconds % 60}s'
    return f'{seconds}s'


def _thread_engine(thread: dict) -> str:
    """推断线程引擎字段，兼容多种历史字段名。"""
    for key in ('engine', 'last_engine', 'preferred_engine'):
        value = str(thread.get(key) or '').strip()
        if value:
            return value
    return ''


def _thread_model(thread: dict) -> str:
    """推断线程模型字段，兼容多种历史字段名。"""
    for key in ('model', 'last_model', 'preferred_model'):
        value = str(thread.get(key) or '').strip()
        if value:
            return value
    return ''


def _thread_status(thread: dict) -> str:
    """推断线程状态：有效终态可覆盖持久化 done，其余按原优先级回退。"""
    effective = inbox_core.effective_turn_outcome(thread, thread, now=time.time())
    if effective['outcome'] == 'interrupted':
        for key in ('status', 'last_status'):
            value = str(thread.get(key) or '').strip().lower()
            if value in ('done', 'completed', 'success', 'succeeded'):
                return 'interrupted'
    for key in ('status', 'last_status'):
        value = str(thread.get(key) or '').strip()
        if value:
            return value
    if _as_bool(thread.get('running')):
        return 'running'
    return 'idle'


def _thread_needs_confirm(thread: dict) -> bool:
    """判断线程是否处于待确认状态（needs_confirm）。"""
    if _as_bool(thread.get('needs_confirm')):
        return True
    return str(thread.get('inbox_kind') or '') == 'needs_confirm' \
        or str(thread.get('last_status') or '') == 'needs_confirm'


def _thread_awaiting(thread: dict) -> bool:
    """判断线程是否等待人工输入。"""
    if _as_bool(thread.get('awaiting_input')):
        return True
    return str(thread.get('last_status') or '') == 'awaiting_input'


def _is_thread_active(thread: dict, now: float) -> bool:
    """活跃判定：运行中 / 待输入 / 待确认 / 最近 2 小时内有更新。"""
    if _as_bool(thread.get('running')):
        return True
    if _thread_awaiting(thread) or _thread_needs_confirm(thread):
        return True
    return now - _as_float(thread.get('updated_at')) <= _RELAY_FRESH_WINDOW_SEC


def _thread_sort_key(thread: dict, now: float) -> tuple:
    """排序键：running > awaiting_input/needs_confirm > 最近更新（组内按 updated_at 倒序）。"""
    if _as_bool(thread.get('running')):
        group = 0
    elif _thread_awaiting(thread) or _thread_needs_confirm(thread):
        group = 1
    else:
        group = 2
    return (group, -_as_float(thread.get('updated_at'), now))


async def _pull_quotas(quota_inspector: Any) -> list:
    """拉取配额缓存卡片：只读缓存不触发上游刷新，兼容同步/异步实现并带超时保护。"""
    timeout = MONITOR_QUOTA_TIMEOUT

    def _call():
        # 同步上下文里仅做调用分派；若为协程函数则返回协程对象交回事件循环。
        cached_getter = getattr(quota_inspector, 'get_cached_quotas', None)
        if callable(cached_getter):
            return cached_getter()
        getter = getattr(quota_inspector, 'get_all_quotas', None)
        if not callable(getter):
            return []
        try:
            params = inspect.signature(getter).parameters
            if 'auto_refresh' in params or any(
                    p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()):
                return getter(False, auto_refresh=False)
        except (TypeError, ValueError):
            pass
        return getter(False)

    raw = await asyncio.wait_for(asyncio.to_thread(_call), timeout=timeout)
    if inspect.isawaitable(raw):
        raw = await asyncio.wait_for(raw, timeout=timeout)
    return raw if isinstance(raw, list) else []


def _quota_window_level(used_pct: float) -> str:
    """按已用百分比推导窗口水位级别。"""
    if used_pct >= 90:
        return 'danger'
    if used_pct >= 70:
        return 'warn'
    return 'ok'


def _adapt_quota_card(card: dict) -> dict | None:
    """白名单提取配额卡片字段，account 强制脱敏，绝不透传 token/凭据/网关配置。"""
    if not isinstance(card, dict):
        return None
    windows_out: list[dict] = []
    remaining_list: list[int] = []
    credits_text = ''
    for win in card.get('windows') or []:
        if not isinstance(win, dict):
            continue
        # 没有实际用量/剩余量的占位窗口不算有效窗口，最低剩余必须保持 None。
        if win.get('used_pct') is None and win.get('remaining_pct') is None:
            continue
        used_pct = _as_float(win.get('used_pct'), 0.0)
        raw_remaining = win.get('remaining_pct')
        if raw_remaining is None:
            remaining = int(round(max(0.0, min(100.0, 100.0 - used_pct))))
        else:
            remaining = int(round(max(0.0, min(100.0, _as_float(raw_remaining, 0.0)))))
        remaining_list.append(remaining)
        level = str(win.get('level') or '') or _quota_window_level(used_pct)
        if level not in ('ok', 'warn', 'danger'):
            level = _quota_window_level(used_pct)
        windows_out.append({
            'label': str(win.get('label') or ''),
            'used_pct': used_pct,
            'remaining_pct': remaining,
            'reset_at': str(win.get('reset_at') or win.get('reset_at_iso') or ''),
            'level': level,
        })
        if not credits_text:
            credits_text = str(win.get('value_text') or '')
    lowest = min(remaining_list) if remaining_list else None
    return {
        'engine': str(card.get('engine') or ''),
        'name': str(card.get('name') or ''),
        'plan': str(card.get('plan') or card.get('plan_name') or ''),
        'account_masked': mask_email_or_account(str(card.get('account') or '')),
        'logged_in': _as_bool(card.get('logged_in')),
        'lowest_remaining_pct': lowest,
        'credits_text': str(card.get('credits_text') or credits_text or ''),
        'source': str(card.get('source') or ''),
        'windows': windows_out,
    }


_CREDIT_NUMBER = r'(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[kK])?'
_CREDIT_PAIR_RE = re.compile(
    rf'(?:剩余|剩|余额)?\s*([¥$]?\s*{_CREDIT_NUMBER})\s*/\s*([¥$]?\s*{_CREDIT_NUMBER})'
)
_CREDIT_SINGLE_RE = re.compile(
    rf'([¥$]\s*{_CREDIT_NUMBER}|{_CREDIT_NUMBER}\s*(?:积分|元|美元))'
)
_CREDIT_WINDOW_RE = re.compile(r'总可用积分|总积分|Credits|累计', re.IGNORECASE)


def _number(value: Any) -> float | None:
    """只接受有限数值，拒绝布尔值与 NaN/Infinity。"""
    if isinstance(value, bool) or value is None or value == '':
        return None
    try:
        number = float(str(value).replace(',', '').strip())
    except (TypeError, ValueError):
        return None
    return number if 0 <= number < float('inf') else None


def _text_number(raw: str) -> float | None:
    text = raw.replace('¥', '').replace('$', '').strip()
    value = _number(text[:-1] if text.lower().endswith('k') else text)
    return value * 1000 if value is not None and text.lower().endswith('k') else value


def _extract_credit_pair(raw_card: dict) -> tuple[float, float] | None:
    """提取剩余/总额；兼容数值字段和「剩余 X / Y」短文案。"""
    remaining = _number(raw_card.get('credits_remaining'))
    total = _number(raw_card.get('credits_total'))
    capacity = _number(raw_card.get('credits_capacity'))
    if remaining is not None:
        if total is not None:
            return remaining, total
        if capacity is not None:
            return remaining, capacity
    # WorkBuddy 原始卡的 credits_total 是剩余量，credits_capacity 才是总额。
    if remaining is None and total is not None and capacity is not None:
        return total, capacity
    texts = [str(raw_card.get('credits_text') or '')]
    for win in raw_card.get('windows') or []:
        if isinstance(win, dict):
            texts.append(str(win.get('value_text') or ''))
    for text in texts:
        match = _CREDIT_PAIR_RE.search(text)
        if match:
            rem, tot = (_text_number(part) for part in match.groups())
            if rem is not None and tot is not None:
                return rem, tot
    return None


def _account_primary_pct(raw_card: dict, adapted_windows: list[dict]) -> int | None:
    """单号主配额：积分/金额优先，其次总额窗口，最后最低窗口；绝不补零。"""
    pair = _extract_credit_pair(raw_card)
    if pair is not None and pair[1] > 0:
        return int(round(max(0.0, min(100.0, pair[0] / pair[1] * 100))))
    preferred = [
        win['remaining_pct'] for win in adapted_windows
        if _CREDIT_WINDOW_RE.search(str(win.get('label') or ''))
        and win.get('remaining_pct') is not None
    ]
    if preferred:
        return min(preferred)
    pcts = [win['remaining_pct'] for win in adapted_windows if win.get('remaining_pct') is not None]
    return min(pcts) if pcts else None


def _credit_remaining_text(raw_card: dict, pair: tuple[float, float] | None) -> str:
    """仅输出数值与固定单位，不回显原始积分文案。"""
    if pair is not None:
        remaining, total = pair
        if total >= 1000:
            compact_total = f'{total / 1000:.1f}'.rstrip('0').rstrip('.') + 'k'
            return f'{remaining:,.0f}/{compact_total}'
        if remaining < 1000:
            return f'{remaining:,.1f}'.rstrip('0').rstrip('.')
        return f'{remaining:,.0f}'
    for text in (str(raw_card.get('credits_text') or ''), *(
        str(win.get('value_text') or '') for win in raw_card.get('windows') or []
        if isinstance(win, dict)
    )):
        if '剩' in text and '/' not in text:
            value = _text_number(text.split('剩', 1)[1])
            if value is not None:
                return f'剩 {value:,.1f}'.rstrip('0').rstrip('.')
        match = _CREDIT_SINGLE_RE.search(text)
        if match:
            value = _text_number(match.group(1))
            if value is not None:
                if '¥' in match.group(1) or '元' in match.group(1):
                    return f'¥{value:,.2f}'.rstrip('0').rstrip('.')
                if '$' in match.group(1) or '美元' in match.group(1):
                    return f'${value:,.2f}'.rstrip('0').rstrip('.')
                return f'剩 {value:,.1f}'.rstrip('0').rstrip('.')
    return ''


def _account_source(raw_card: dict) -> str:
    if raw_card.get('is_gateway_binding') or raw_card.get('gateway_binding'):
        return '网关通道'
    source = truncate_text(str(raw_card.get('source') or '').replace('引擎', '服务'), 24)
    if source:
        return source
    if raw_card.get('display_mode') == 'credits' or _extract_credit_pair(raw_card):
        return '官方实时积分'
    if _as_bool(raw_card.get('logged_in')) and not raw_card.get('windows'):
        return '已就绪'
    return '实时配额'


def _adapt_multi_accounts(raw_accounts: list) -> tuple[list[dict], list[tuple[float, float]]]:
    """多账号白名单脱敏，仅保留已登录账号，不复制任何原始字段。"""
    accounts: list[dict] = []
    pairs: list[tuple[float, float]] = []
    for raw in raw_accounts:
        if not isinstance(raw, dict) or not _as_bool(raw.get('logged_in')):
            continue
        windows = _adapt_quota_card(raw)['windows'] or []
        pct = _account_primary_pct(raw, windows)
        pair = _extract_credit_pair(raw)
        if pair is not None:
            pairs.append(pair)
        label = truncate_text(str(
            raw.get('account_label') or raw.get('label') or raw.get('name') or raw.get('account') or ''
        ), 24)
        if '@' in label:
            label = truncate_text(mask_email_or_account(label), 24)
        else:
            label = label.replace('引擎', '服务')
        source = _account_source(raw)
        level = 'none' if pct is None else ('danger' if pct <= 10 else ('warn' if pct <= 30 else 'ok'))
        lowest = min((win['remaining_pct'] for win in windows), default=None)
        accounts.append({
            'label': label,
            'is_active': _as_bool(raw.get('is_active')),
            'logged_in': True,
            'plan': truncate_text(str(raw.get('plan') or raw.get('plan_name') or '').replace('引擎', '服务'), 24),
            'primary_remaining_pct': pct,
            'lowest_remaining_pct': lowest,
            'remaining_text': _credit_remaining_text(raw, pair),
            'source': source,
            'level': level,
        })
    accounts.sort(key=lambda item: (
        0 if item['is_active'] else 1,
        0 if item['primary_remaining_pct'] is not None else 1,
        -(item['primary_remaining_pct'] or 0),
        item['label'],
    ))
    return accounts, pairs


def _pool_summary(accounts: list[dict], pairs: list[tuple[float, float]]) -> str:
    if len(accounts) <= 1:
        return ''
    active = next((item['label'] for item in accounts if item['is_active']), '')
    prefix = f'活跃 {active}' if active else '当前账号池'
    valid_pairs = [(rem, total) for rem, total in pairs if total > 0]
    if valid_pairs:
        return f"{prefix} · 共剩 {sum(rem for rem, _ in valid_pairs):,.0f} 积分"
    pcts = [item['primary_remaining_pct'] for item in accounts if item['primary_remaining_pct'] is not None]
    if pcts:
        return f'{prefix} · {len(accounts)} 号池 · 均余 {int(round(sum(pcts) / len(pcts)))}%'
    available = sum(1 for item in accounts if item['primary_remaining_pct'] is None and item['source'] == '已就绪')
    return f'{prefix} · 可用 {available}/{len(accounts)}'


def _attach_multi_account_summary(
    adapted: dict, raw_card: dict, raw_accounts: list | None, *, injected: bool = False,
) -> None:
    """所有配额卡统一挂载全池字段；无多号数据时保持原单号展示。"""
    # 原卡显式注入空列表也代表多号结果；回调冷缓存/失败的空列表则回退单号。
    has_multi_data = injected or bool(raw_accounts)
    accounts, pairs = _adapt_multi_accounts(raw_accounts or []) if has_multi_data else ([], [])
    active = next((item for item in accounts if item['is_active']), None)
    if active:
        active_label = active['label']
    elif raw_accounts:
        # 活跃号未登录时仍可展示脱敏备注，但不计入已登录分号。
        active_label = next((truncate_text(str(item.get('account_label') or item.get('label') or item.get('name') or ''), 24)
                             for item in raw_accounts if isinstance(item, dict) and _as_bool(item.get('is_active'))), '')
    else:
        active_label = ''
    if '@' in active_label:
        active_label = truncate_text(mask_email_or_account(active_label), 24)
    single_pct = _account_primary_pct(raw_card, adapted['windows'])
    valid_pairs = [(rem, total) for rem, total in pairs if total > 0]
    pcts = [item['primary_remaining_pct'] for item in accounts if item['primary_remaining_pct'] is not None]
    if valid_pairs:
        pool_pct = int(round(max(0.0, min(100.0, sum(rem for rem, _ in valid_pairs)
                                        / sum(total for _, total in valid_pairs) * 100))))
    elif pcts:
        pool_pct = int(round(sum(pcts) / len(pcts)))
    else:
        # 未拿到分号列表时沿用主卡；显式分号结果全部未登录则必须保持 None。
        pool_pct = single_pct if not has_multi_data and adapted['logged_in'] else None
    if accounts:
        account_count = len(accounts)
        available = sum(1 for item in accounts if (
            (item['primary_remaining_pct'] is not None and item['primary_remaining_pct'] > 0)
            or (item['primary_remaining_pct'] is None and item['source'] == '已就绪')
        ))
    else:
        account_count = int(bool(adapted['logged_in'])) if not has_multi_data else 0
        available = int(account_count > 0 and (single_pct is None or single_pct > 0))
    adapted.update({
        'account_count': account_count,
        'active_account_label': active_label.replace('引擎', '服务'),
        'accounts': accounts,
        'pool_remaining_pct': pool_pct,
        'pool_available_count': available,
        'pool_summary': _pool_summary(accounts, pairs),
    })


async def _pull_multi_account_quotas(
    quota_cards: list, multi_account_quotas_fn: Callable[[str], Any] | None,
) -> dict[int, list]:
    """并发读取各服务分号配额，总超时与单项异常均不影响主快照。"""
    results: dict[int, list] = {}

    async def _fetch(index: int, engine: str) -> None:
        try:
            raw = multi_account_quotas_fn(engine)
            if inspect.isawaitable(raw):
                raw = await raw
            results[index] = raw if isinstance(raw, list) else []
        except Exception:
            results[index] = []

    pending = [
        _fetch(index, str(card.get('engine') or ''))
        for index, card in enumerate(quota_cards)
        if isinstance(card, dict) and not isinstance(card.get('accounts_quotas'), list)
    ]
    if not pending:
        return results
    try:
        await asyncio.wait_for(asyncio.gather(*pending), timeout=MONITOR_MULTI_ACCOUNT_TIMEOUT)
    except Exception:
        pass
    return results


def _safe_subagent_metadata(run: dict) -> dict:
    """子代理安全白名单；运行中与终态回执共用，不复制正文或路径。"""
    return {
        'parent_run_id': str(run.get('parent_run_id') or ''),
        'root_run_id': str(run.get('root_run_id') or ''),
        'resumed_from_run_id': str(run.get('resumed_from_run_id') or ''),
        'task_kind': str(run.get('task_kind') or ''),
        'created_at': _as_float(run.get('created_at')),
        'finished_at': _as_float(run.get('finished_at')),
        'changed_files_count': _as_int(run.get('changed_files_count'), len(_parse_json_list(run.get('changed_files_json')))),
        'activity_text': _sanitize_preview(run.get('activity_text') or run.get('last_tool_summary'), 120),
        'engine_key': _normalize_cli_key(run.get('harness') or run.get('harness_name') or run.get('engine')),
    }


def _recent_terminal_subagents(db: Any, active_threads: list[dict], now: float) -> list[dict]:
    """只读获取最近一分钟终态子代理；专用查询不可用时才回退逐线程会话树。"""
    since = now - _RECENT_TERMINAL_SUBAGENT_WINDOW_SEC
    candidates: list[Any] = []
    dedicated_ok = False
    query = getattr(db, 'list_recent_terminal_subagent_runs', None)
    if callable(query):
        try:
            result = query(since=since, limit=200)
            if result is not None:
                candidates = list(result)
                dedicated_ok = True
        except Exception:
            candidates = []
            dedicated_ok = False
    # 仅在专用查询不存在、抛错或返回不可用结果时降级逐线程会话树，避免命中后仍 N+1。
    if not dedicated_ok:
        tree_fn = getattr(db, 'list_thread_subagent_tree', None)
        if callable(tree_fn):
            for entry in active_threads:
                try:
                    nodes = (tree_fn(entry['id']) or {}).get('nodes', {}).values()
                    # 真实 db 谱系节点不含 thread_id；必须补当前会话归属供回执路由使用。
                    candidates.extend(
                        dict(node, thread_id=node.get('thread_id') or entry['id'])
                        for node in nodes if isinstance(node, dict)
                    )
                except Exception:
                    continue
    out: list[dict] = []
    seen: set[str] = set()
    for run in candidates:
        if not isinstance(run, dict):
            continue
        run_id = str(run.get('id') or '')
        status = str(run.get('status') or '').lower()
        finished_at = _as_float(run.get('finished_at'))
        if not run_id or run_id in seen or status not in _TERMINAL_SUBAGENT_STATUSES:
            continue
        if not since <= finished_at <= now:
            continue
        seen.add(run_id)
        safe = _safe_subagent_metadata(run)
        safe.update({
            'id': run_id, 'thread_id': str(run.get('thread_id') or ''),
            'harness': str(run.get('harness') or run.get('harness_name') or ''),
            'model': _sanitize_preview(run.get('model'), 80), 'status': status,
            'round_index': _as_int(run.get('round_index')), 'max_rounds': _as_int(run.get('max_rounds')),
            'task_preview': _sanitize_preview(run.get('task_preview') or run.get('task'), 90),
            'tool_count': _as_int(run.get('tool_count')), 'duration_ms': _as_int(run.get('duration_ms')),
            'updated_at': finished_at,
        })
        out.append(safe)
    out.sort(key=lambda item: (-item['finished_at'], item['id']))
    return out


def _quota_level(pct: int | None) -> str:
    return 'none' if pct is None else ('low' if pct <= 10 else ('warn' if pct <= 30 else 'ok'))


def _build_orbit_galaxy(
    active_threads: list[dict], recent_terminals: list[dict], quotas: list[dict],
    relays: list[dict], relay_links: list[dict], alerts: list[dict],
    thread_map: dict[str, dict], now: float,
) -> tuple[list[dict], list[dict], list[dict]]:
    """根据真实运行、终态回执、接力与提醒元数据构建多 CLI 星系。"""
    thread_sats: dict[str, dict] = {}
    satellites: list[dict] = []

    def add_sat(sat: dict) -> None:
        if len(satellites) < _MAX_SATELLITES:
            satellites.append(sat)
            if sat['kind'] == 'thread':
                thread_sats[sat['thread_id']] = sat

    def base_sat(sid: str, kind: str, label: str, engine: str, thread_id: str,
                 model: str, status: str, alert: bool, created: float, updated: float,
                 finished: float = 0.0, elapsed: int = 0, duration: int = 0) -> dict:
        return {
            'id': sid, 'kind': kind, 'planet_id': f'planet:{engine}', 'parent_planet_id': '',
            'parent_sat_id': '', 'thread_id': thread_id, 'run_id': '',
            'label': _sanitize_preview(label, 90), 'engine': engine,
            'model': _sanitize_preview(model, 80), 'status': status, 'task_kind': '',
            'round_index': 0, 'max_rounds': 0, 'is_rework': False,
            'is_recent_terminal': False, 'alert': alert, 'tool_count': 0,
            'changed_files_count': 0, 'elapsed_sec': elapsed, 'duration_ms': duration,
            'activity_text': '', 'created_at': created, 'updated_at': updated, 'finished_at': finished,
        }

    for entry in active_threads:
        tid = entry['id']
        engine = _normalize_cli_key(_thread_engine(thread_map.get(tid, {})) or entry['engine'])
        add_sat(base_sat(
            f'sat:thread:{tid}', 'thread', entry['title'] or '(未命名会话)', engine, tid,
            entry['model'], entry['status'], bool(entry['awaiting_input'] or entry['needs_confirm']),
            _as_float(entry.get('last_started_at')), _as_float(entry.get('updated_at')),
            elapsed=entry['elapsed_sec']))

    running_subs = [(entry, sub) for entry in active_threads for sub in entry['subagents']
                    if str(sub.get('status') or '').lower() == 'running']
    terminal_subs = [(entry, run) for run in recent_terminals for entry in active_threads
                     if entry['id'] == run.get('thread_id')]
    terminal_subs.extend(({}, run) for run in recent_terminals
                         if not any(run['id'] == sub['id'] for _, sub in terminal_subs))
    all_subs = [*running_subs, *terminal_subs]
    run_planets = {str(sub.get('id')): _normalize_cli_key(
        sub.get('engine_key') or sub.get('harness') or sub.get('harness_name')) for _, sub in all_subs}
    for entry, sub in all_subs:
        run_id = str(sub.get('id') or '')
        if not run_id:
            continue
        engine = _normalize_cli_key(sub.get('engine_key') or sub.get('harness') or sub.get('harness_name'))
        tid = str(sub.get('thread_id') or entry.get('id') or '')
        terminal = str(sub.get('status') or '').lower() != 'running'
        parent_thread = thread_sats.get(tid)
        parent_run = next((s for s in satellites if s['run_id'] == sub.get('parent_run_id')), None)
        parent_sat = parent_run or parent_thread
        parent_engine = parent_sat['engine'] if parent_sat else run_planets.get(
            str(sub.get('parent_run_id') or ''), _normalize_cli_key(_thread_engine(thread_map.get(tid, {}))))
        finished = _as_float(sub.get('finished_at'))
        duration = _as_int(sub.get('duration_ms'))
        sat = base_sat(
            f'sat:sub:{run_id}', 'review_subagent' if sub.get('task_kind') == 'review' and not terminal else 'subagent',
            sub.get('task_preview') or _service_name(engine), engine, tid, sub.get('model'),
            str(sub.get('status') or ''), False, _as_float(sub.get('created_at')),
            _as_float(sub.get('updated_at')), finished,
            duration // 1000 if terminal else _as_int(max(0.0, now - _as_float(sub.get('created_at'), now))), duration)
        sat.update({
            'parent_planet_id': f'planet:{parent_engine}',
            'parent_sat_id': parent_sat['id'] if parent_sat else '',
            'run_id': run_id, 'task_kind': str(sub.get('task_kind') or ''),
            'round_index': _as_int(sub.get('round_index')), 'max_rounds': _as_int(sub.get('max_rounds')),
            'is_rework': _as_int(sub.get('round_index')) > 1 or bool(sub.get('resumed_from_run_id')),
            'is_recent_terminal': terminal, 'tool_count': _as_int(sub.get('tool_count')),
            'changed_files_count': _as_int(sub.get('changed_files_count')),
            'activity_text': _sanitize_preview(sub.get('activity_text'), 120),
        })
        add_sat(sat)

    relay_engines: set[str] = set()
    for link in relay_links:
        for tid in (link.get('from_id'), link.get('to_id')):
            row = thread_map.get(str(tid), {})
            if row:
                relay_engines.add(_normalize_cli_key(_thread_engine(row)))
    quota_map = {_normalize_cli_key(q.get('engine')): q for q in quotas}
    candidates = {sat['engine'] for sat in satellites} | relay_engines
    # 终态回执的父会话可能已不活跃：父主星仍是真实光流端点，必须参与候选。
    candidates.update(sat['parent_planet_id'].removeprefix('planet:') for sat in satellites
                       if sat['parent_planet_id'])
    candidates.update(_normalize_cli_key(q.get('engine')) for q in quotas if q.get('logged_in'))
    if len(candidates) > 1:
        candidates.discard('hub')
    if not candidates:
        candidates.add('hub')

    planets: list[dict] = []
    for engine in candidates:
        entries = [t for t in active_threads if _normalize_cli_key(t['engine']) == engine]
        running = sum(1 for t in entries if t['running'])
        subs = [sub for _, sub in running_subs if _normalize_cli_key(sub.get('engine_key') or sub.get('harness')) == engine]
        returns = sum(1 for _, sub in terminal_subs if sub['engine_key'] == engine)
        entry_ids = {t['id'] for t in entries}
        alert_count = sum(1 for a in alerts if str(a.get('thread_id') or '') in entry_ids)
        has_relay = engine in relay_engines
        reviewing = any(sub.get('task_kind') == 'review' for sub in subs)
        quota = quota_map.get(engine, {})
        pct = quota.get('pool_remaining_pct')
        if pct is None:
            pct = quota.get('primary_remaining_pct')
        models: list[str] = []
        for raw in [*(t.get('model') for t in entries), *(s.get('model') for s in subs)]:
            model = _sanitize_preview(raw, 32)
            if model and model not in models:
                models.append(model)
            if len(models) == 2:
                break
        group = 0 if running or subs else (1 if returns or has_relay or alert_count else 2)
        state = 'alert' if alert_count else ('reviewing' if reviewing else ('busy' if running or subs else ('returning' if returns else 'idle')))
        role = ('主审中枢' if running else ('子代理执行' if subs else (
            '盲审验真' if reviewing else ('协同中' if has_relay else ('回执返回' if returns else ('待确认' if alert_count else '待命'))))))
        planets.append({
            'id': f'planet:{engine}', 'engine': engine, 'label': _SERVICE_NAMES[engine],
            'short_label': _PLANET_SHORT_LABELS[engine], 'state': state,
            'active_threads': len(entries), 'running_subagents': len(subs), 'recent_returns': returns,
            'alert_count': alert_count, 'quota_pct': pct, 'quota_level': _quota_level(pct),
            'account_count': _as_int(quota.get('account_count')), 'role_hint': role,
            'models': models, '_group': group,
        })
    order = {key: index for index, key in enumerate(_PLANET_ORDER)}
    planets.sort(key=lambda p: (p['_group'], order.get(p['engine'], 99), p['engine']))
    planets = planets[:_MAX_PLANETS]
    for planet in planets:
        planet.pop('_group', None)
    planet_ids = {p['id'] for p in planets}
    satellites = [sat for sat in satellites if sat['planet_id'] in planet_ids]
    sat_ids = {sat['id'] for sat in satellites}
    for sat in satellites:
        if sat['parent_sat_id'] not in sat_ids:
            sat['parent_sat_id'] = ''

    streams: list[dict] = []
    stream_ids: set[str] = set()

    def add_stream(sid: str, source: str, target: str, kind: str, label: str, active: bool,
                   ts: float, thread_id: str = '', run_id: str = '', via: str = '', round_index: int = 0) -> None:
        if (sid in stream_ids or source == target or len(streams) >= _MAX_ORBIT_STREAMS
                or source not in planet_ids | sat_ids or target not in planet_ids | sat_ids):
            return
        source_planet = source if source.startswith('planet:') else next(
            (s['planet_id'] for s in satellites if s['id'] == source), '')
        target_planet = target if target.startswith('planet:') else next(
            (s['planet_id'] for s in satellites if s['id'] == target), '')
        stream_ids.add(sid)
        streams.append({
            'id': sid, 'from_id': source, 'to_id': target, 'via_sat_id': via,
            'same_planet': bool(source_planet and source_planet == target_planet),
            'kind': kind, 'label': label, 'active': active, 'round_index': round_index,
            'ts': ts, 'thread_id': thread_id, 'run_id': run_id,
        })

    for sat in satellites:
        if not sat['run_id']:
            continue
        parent_planet = sat['parent_planet_id']
        same = sat['planet_id'] == parent_planet
        ts = sat['finished_at'] or sat['updated_at'] or sat['created_at'] or now
        if sat['is_recent_terminal']:
            kind = 'return' if sat['status'] in ('done', 'completed', 'success', 'succeeded') else 'failed'
            add_stream(f"stream:{kind}:{sat['run_id']}", sat['id'] if same else sat['planet_id'],
                       parent_planet, kind, '交卷回执' if kind == 'return' else '异常回执', False, ts,
                       sat['thread_id'], sat['run_id'], sat['id'], sat['round_index'])
        else:
            kind = 'review' if sat['task_kind'] == 'review' else ('rework' if sat['is_rework'] else 'dispatch')
            label = {'review': '只读盲审', 'rework': '打回重做', 'dispatch': '派单执行'}[kind]
            add_stream(f"stream:{kind}:{sat['run_id']}", parent_planet, sat['id'] if same else sat['planet_id'],
                       kind, label, True, ts, sat['thread_id'], sat['run_id'], sat['id'], sat['round_index'])

    for link in relay_links:
        source_sat, target_sat = f"sat:thread:{link['from_id']}", f"sat:thread:{link['to_id']}"
        source_thread, target_thread = thread_sats.get(link['from_id']), thread_sats.get(link['to_id'])
        same = bool(source_thread and target_thread and source_thread['engine'] == target_thread['engine']
                    and source_sat in sat_ids and target_sat in sat_ids)
        source = source_sat if same else f"planet:{_normalize_cli_key(_thread_engine(thread_map.get(link['from_id'], {})))}"
        target = target_sat if same else f"planet:{_normalize_cli_key(_thread_engine(thread_map.get(link['to_id'], {})))}"
        relay = next((r for r in relays if str(r.get('id')) == str(link.get('id'))), {})
        add_stream(f"stream:relay:{link.get('id')}:{link['from_id']}:{link['to_id']}", source, target,
                   'relay', '跨会话接力', str(relay.get('status') or '') != 'waiting',
                   _as_float(relay.get('updated_at')), str(link['to_id']))

    for alert in alerts:
        tid = str(alert.get('thread_id') or '')
        planet_id = f"planet:{_normalize_cli_key(_thread_engine(thread_map.get(tid, {})))}"
        source = f'sat:thread:{tid}'
        if planet_id not in planet_ids or source not in sat_ids:
            continue
        add_stream(f"stream:alert:{alert.get('id')}", source, planet_id, 'alert', '待确认提醒', True,
                   _as_float(alert.get('created_at')), tid)
    return planets, satellites, streams


# ---------------------------------------------------------------------------
# 快照聚合
# ---------------------------------------------------------------------------

async def build_monitor_snapshot(
    *,
    db: Any,
    threads_snapshot_fn: Callable[[], Any] | None = None,
    quota_inspector: Any = None,
    active_slot_fn: Callable[[], str] | None = None,
    request: Request | None = None,
    multi_account_quotas_fn: Callable[[str], Any] | None = None,
) -> dict:
    """聚合副屏只读看板快照，严格遵循前端 W2 消费的 JSON 契约。

    纯只读聚合；单个数据源异常优雅降级，绝不因单项失败拖垮整个接口。
    """
    now = time.time()

    # ---- 槽位 ----
    slot = 'single'
    if active_slot_fn is not None:
        try:
            slot = str(active_slot_fn() or 'single')
        except Exception:
            slot = 'single'

    # ---- 只读模式标记 ----
    device_locked = False
    if request is not None:
        try:
            device_locked = str(request.cookies.get(MONITOR_RO_COOKIE) or '') == '1'
        except Exception:
            device_locked = False
    lan_readonly = str(os.environ.get('CREWDECK_MONITOR_READONLY_LAN') or os.environ.get('TAILAI_MONITOR_READONLY_LAN') or '').strip().lower() \
        in _LAN_TRUE_VALUES

    # ---- 短 TTL 响应缓存键：包含请求只读标记、槽位与各数据源对象身份 ----
    cache_refs = (db, threads_snapshot_fn, quota_inspector, active_slot_fn, multi_account_quotas_fn)
    cache_key = (
        id(db), id(threads_snapshot_fn), id(quota_inspector), id(active_slot_fn),
        id(multi_account_quotas_fn), slot, device_locked, lan_readonly,
    )
    with _MONITOR_SNAPSHOT_CACHE_LOCK:
        cached = _MONITOR_SNAPSHOT_CACHE.get(cache_key)
        if (cached is not None
                and all(one is two for one, two in zip(cached[0], cache_refs))
                and time.monotonic() - cached[1] < _MONITOR_SNAPSHOT_TTL):
            return copy.deepcopy(cached[2])

    # ---- 同步 DB 聚合放入工作线程，避免阻塞事件循环 ----
    def _collect_db_state() -> dict:
        raw_threads_local: list[dict] = []
        if threads_snapshot_fn is not None:
            try:
                raw_threads_local = _threads_from_raw(threads_snapshot_fn())
            except Exception:
                raw_threads_local = []
        if not raw_threads_local and db is not None:
            try:
                snapshot = db.list_threads_with_last_messages(limit=40)
                raw_threads_local = _threads_from_raw(snapshot)
                # 直接回退 db 时也复用批量末条消息投影派生待办状态，避免副屏把
                # 持久化 done 的失败/未完成计划或看门狗自动收尾误显示为已完成。
                if raw_threads_local and hasattr(db, 'get_setting'):
                    last_messages = snapshot[1] if isinstance(snapshot, tuple) and len(snapshot) > 1 else None
                    try:
                        inbox_core.decorate(db, raw_threads_local, last_messages=last_messages)
                    except Exception:
                        # 派生失败仍保留原始线程元数据，避免副屏整块数据源被降级为空。
                        pass
            except Exception:
                raw_threads_local = []

        # 全量线程映射（id -> 行），供接力标题/状态映射与活跃过滤共用
        thread_map_local: dict[str, dict] = {str(t.get('id')): t for t in raw_threads_local if t.get('id')}
        active_rows_local = [t for t in raw_threads_local if _is_thread_active(t, now)]
        active_rows_local.sort(key=lambda t: _thread_sort_key(t, now))
        active_rows_local = active_rows_local[:_MAX_ACTIVE_THREADS]

        # ---- 活跃子代理（逐线程查询，单项异常降级为空） ----
        def _subagents_for(thread_id: str) -> list[dict]:
            try:
                runs = db.list_running_subagent_runs_for_thread(thread_id) or []
            except Exception:
                return []
            out: list[dict] = []
            for run in runs[:_MAX_SUBAGENTS_PER_THREAD]:
                if not isinstance(run, dict):
                    continue
                safe = _safe_subagent_metadata(run)
                out.append({
                    'id': str(run.get('id') or ''),
                    'harness': str(run.get('harness') or run.get('harness_name') or ''),
                    'model': _sanitize_preview(run.get('model'), 80),
                    'status': str(run.get('status') or ''),
                    'round_index': _as_int(run.get('round_index')),
                    'max_rounds': _as_int(run.get('max_rounds')),
                    'task_preview': _sanitize_preview(run.get('task') or run.get('task_preview'), 90),
                    'tool_count': _as_int(run.get('tool_count')),
                    'duration_ms': _as_int(run.get('duration_ms')),
                    'updated_at': _as_float(run.get('updated_at')),
                    **safe,
                })
            return out

        active_threads_local: list[dict] = []
        for row in active_rows_local:
            tid = str(row.get('id'))
            updated_at = _as_float(row.get('updated_at'))
            running = _as_bool(row.get('running'))
            awaiting = _thread_awaiting(row)
            needs_confirm = _thread_needs_confirm(row)
            subagents = _subagents_for(tid)
            active_threads_local.append({
                'id': tid,
                'title': str(row.get('title') or ''),
                'engine': _thread_engine(row),
                'model': _thread_model(row),
                'status': _thread_status(row),
                'running': running,
                'awaiting_input': awaiting,
                'needs_confirm': needs_confirm,
                'pending_question_title': truncate_text(row.get('pending_question_title') or '', 120),
                'queued_count': _as_int(row.get('queued_count')),
                'updated_at': updated_at,
                'is_live': bool(running or awaiting or needs_confirm),
                'last_started_at': _as_float(row.get('last_started_at')),
                'last_done_at': _as_float(row.get('last_done_at')),
                'last_duration_ms': _as_int(row.get('last_duration_ms')),
                'elapsed_sec': _as_int(max(0.0, now - updated_at)) if running else 0,
                'current_tool': truncate_text(row.get('current_tool') or '', 120),
                'subagents': subagents,
            })

        # ---- 最近 60 秒终态子代理（独立安全字段，不混入运行中列表） ----
        recent_terminal_local = _recent_terminal_subagents(db, active_threads_local, now)

        # ---- 接力规则 ----
        relay_rows_local: list[dict] = []
        waiting_summary_local: dict[str, dict] = {}
        try:
            list_relays = getattr(db, 'list_thread_relays', None)
            if callable(list_relays):
                relay_rows_local = [dict(r) for r in (list_relays(limit=30) or []) if isinstance(r, dict)]
        except Exception:
            relay_rows_local = []
        try:
            waiting_fn = getattr(db, 'list_waiting_relay_summary_map', None)
            if callable(waiting_fn):
                waiting_summary_local = dict(waiting_fn() or {})
        except Exception:
            waiting_summary_local = {}

        # ---- 审批（白名单提取，绝不透传 payload 原文） ----
        approval_rows_local: list[dict] = []
        try:
            list_approvals = getattr(db, 'list_action_approvals', None)
            if callable(list_approvals):
                approval_rows_local = [
                    dict(a) for a in (list_approvals(status='pending', limit=30) or [])
                    if isinstance(a, dict)
                ]
        except Exception:
            approval_rows_local = []
        return {
            'raw_threads': raw_threads_local,
            'thread_map': thread_map_local,
            'active_rows': active_rows_local,
            'active_threads': active_threads_local,
            'recent_terminal_subagents': recent_terminal_local,
            'relay_rows': relay_rows_local,
            'waiting_summary_map': waiting_summary_local,
            'approval_rows': approval_rows_local,
        }

    try:
        db_state = await asyncio.to_thread(_collect_db_state)
    except Exception:
        db_state = {
            'raw_threads': [], 'thread_map': {}, 'active_rows': [], 'active_threads': [],
            'recent_terminal_subagents': [], 'relay_rows': [], 'waiting_summary_map': {},
            'approval_rows': [],
        }
    raw_threads = db_state['raw_threads']
    thread_map = db_state['thread_map']
    active_rows = db_state['active_rows']
    active_threads = db_state['active_threads']
    recent_terminal_subagents = db_state['recent_terminal_subagents']
    relay_rows = db_state['relay_rows']
    waiting_summary_map = db_state['waiting_summary_map']
    approval_rows = db_state['approval_rows']

    waiting_relays_count = len(waiting_summary_map) or sum(
        1 for r in relay_rows if str(r.get('status') or '') == 'waiting'
    )

    def _thread_brief(tid: str) -> dict:
        """线程标题/状态简述，未知线程回退占位。"""
        row = thread_map.get(tid)
        if row is None:
            return {'id': tid, 'title': tid or '(未知会话)', 'status': ''}
        return {
            'id': tid,
            'title': str(row.get('title') or tid),
            'status': _thread_status(row),
        }

    relays_out: list[dict] = []
    relay_links: list[dict] = []
    for relay in relay_rows:
        status = str(relay.get('status') or '')
        updated_at = _as_float(relay.get('updated_at'))
        # 保留 waiting 与最近 2 小时内刚 triggered/failed/blocked 的记录
        if status != 'waiting':
            if status not in ('triggered', 'failed', 'blocked'):
                continue
            if now - updated_at > _RELAY_FRESH_WINDOW_SEC:
                continue
        rid = str(relay.get('id') or '')
        target_id = str(relay.get('target_thread_id') or '')
        completed = {str(x) for x in _parse_json_list(relay.get('completed_ids_json'))}
        upstream: list[dict] = []
        for wid in _parse_json_list(relay.get('watch_thread_ids_json')):
            wid = str(wid)
            if not wid:
                continue
            brief = _thread_brief(wid)
            row = thread_map.get(wid)
            # 上游完成判定：接力已标记完成，或线程不在运行/等待状态
            if wid in completed:
                done = True
            elif row is not None:
                done = not _as_bool(row.get('running')) and not _thread_awaiting(row)
            else:
                done = False
            upstream.append({'id': wid, 'title': brief['title'], 'status': brief['status'], 'done': done})
        downstream_brief = _thread_brief(target_id) if target_id else {'id': '', 'title': '', 'status': ''}
        relays_out.append({
            'id': rid,
            'status': status,
            'trigger_on': str(relay.get('trigger_on') or ''),
            'handoff_mode': str(relay.get('handoff_mode') or ''),
            'upstream': upstream,
            'downstream': {
                'id': downstream_brief['id'],
                'title': downstream_brief['title'],
                'status': downstream_brief['status'],
            },
            'prompt_preview': truncate_text(relay.get('prompt') or '', 80),
            'updated_at': updated_at,
        })
        # 星盘接力链路：每个上游指向目标会话
        for up in upstream:
            if not up['id'] or not target_id:
                continue
            relay_links.append({
                'id': rid,
                'from_id': up['id'],
                'from_label': up['title'],
                'to_id': target_id,
                'to_label': downstream_brief['title'],
                'status': status,
            })

    alerts: list[dict] = []
    recent_events: list[dict] = []
    for approval in approval_rows:
        risk_level = str(approval.get('risk_level') or '')
        title = str(approval.get('title') or '')
        summary = str(approval.get('summary') or '')
        created_at = _as_float(approval.get('created_at'))
        alerts.append({
            'id': str(approval.get('id') or ''),
            'kind': 'approval',
            'severity': 'high' if risk_level == 'high' else 'medium',
            'thread_id': str(approval.get('thread_id') or ''),
            'title': title,
            'summary': truncate_text(summary, 120),
            'short_code': str(approval.get('short_code') or ''),
            'risk_level': risk_level,
            'created_at': created_at,
        })
        recent_events.append({
            'id': f"approval:{approval.get('id')}",
            'kind': 'approval',
            'title': _event_title(title),
            'detail': truncate_text(str(summary or '').replace('引擎', '服务'), 160),
            'ts': created_at,
            'thread_id': str(approval.get('thread_id') or ''),
        })

    # 待输入 / 待确认线程并入 alerts
    for entry in active_threads:
        if entry['awaiting_input']:
            alerts.append({
                'id': f"awaiting:{entry['id']}",
                'kind': 'awaiting_input',
                'severity': 'medium',
                'thread_id': entry['id'],
                'title': entry['title'] or '(未命名会话)',
                'summary': entry['pending_question_title'] or '会话等待人工输入',
                'short_code': '',
                'risk_level': '',
                'created_at': entry['updated_at'],
            })
            recent_events.append({
                'id': f"awaiting:{entry['id']}",
                'kind': 'awaiting_input',
                'title': _event_title(entry['title']),
                'detail': truncate_text(
                    str(entry['pending_question_title'] or '会话等待人工输入').replace('引擎', '服务'), 160),
                'ts': entry['updated_at'],
                'thread_id': entry['id'],
            })
        elif entry['needs_confirm']:
            alerts.append({
                'id': f"confirm:{entry['id']}",
                'kind': 'needs_confirm',
                'severity': 'medium',
                'thread_id': entry['id'],
                'title': entry['title'] or '(未命名会话)',
                'summary': '会话产生待确认动作',
                'short_code': '',
                'risk_level': '',
                'created_at': entry['updated_at'],
            })
            recent_events.append({
                'id': f"confirm:{entry['id']}",
                'kind': 'needs_confirm',
                'title': _event_title(entry['title']),
                'detail': '会话产生待确认动作',
                'ts': entry['updated_at'],
                'thread_id': entry['id'],
            })

    # 刚触发/失败的接力只描述状态与目标，绝不拼接 prompt 原文。
    for relay_out in relays_out:
        status = relay_out['status']
        if status in _RELAY_EVENT_LABELS:
            target_title = _event_title(relay_out['downstream'].get('title'))
            recent_events.append({
                'id': f"relay:{relay_out['id']}",
                'kind': f"relay_{status}",
                'title': target_title,
                'detail': f"{_RELAY_EVENT_LABELS[status]} · 目标：{target_title}",
                'ts': relay_out['updated_at'],
                'thread_id': relay_out['downstream'].get('id') or '',
            })

    # ---- 近期会话活动：仅使用状态/时间/服务元数据，不读取消息或任务正文 ----
    active_ids = {entry['id'] for entry in active_threads}
    recent_rows = [row for row in raw_threads if str(row.get('id')) not in active_ids]
    event_rows = list(zip(active_rows, active_threads)) + [(row, None) for row in recent_rows]
    for row, entry in event_rows:
        tid = str(row.get('id') or '')
        if not tid:
            continue
        title = _event_title(row.get('title'))
        updated_at = _as_float(row.get('updated_at'))
        started_at = _as_float(row.get('last_started_at'))
        done_at = _as_float(row.get('last_done_at'))
        duration_ms = _as_int(row.get('last_duration_ms'))
        running = entry['running'] if entry is not None else _as_bool(row.get('running'))
        status = _thread_status(row).lower()

        if running:
            ts = started_at or updated_at
            if ts <= 0 or now - ts <= _THREAD_EVENT_FRESH_WINDOW_SEC:
                recent_events.append({
                    'id': f'thread_running:{tid}:{_as_int(ts)}',
                    'kind': 'thread_running',
                    'level': 'info',
                    'title': title,
                    'detail': f'{_service_name(_thread_engine(row))} · 正在运行',
                    'ts': ts,
                    'thread_id': tid,
                })
            continue

        terminal_ts = done_at or updated_at
        if terminal_ts <= 0 or now - terminal_ts > _THREAD_EVENT_FRESH_WINDOW_SEC:
            continue
        if status in ('error', 'failed'):
            kind, level, detail = 'thread_error', 'danger', f'{_service_name(_thread_engine(row))} · 运行异常'
        elif status in ('interrupted', 'cancelled', 'canceled'):
            kind, level, detail = 'thread_interrupted', 'warn', f'{_service_name(_thread_engine(row))} · 已中断'
        elif status in ('done', 'completed', 'success', 'succeeded'):
            kind, level = 'thread_done', 'ok'
            duration = f' · 耗时 {_duration_text(duration_ms)}' if duration_ms > 0 else ''
            detail = f'{_service_name(_thread_engine(row))} · 上一轮已完成{duration}'
        else:
            continue
        recent_events.append({
            'id': f'{kind}:{tid}:{_as_int(terminal_ts)}',
            'kind': kind,
            'level': level,
            'title': title,
            'detail': detail,
            'ts': terminal_ts,
            'thread_id': tid,
        })

    # 活跃子代理只携带运行元数据；标题不取 task_preview，不读取任务内容。
    for entry in active_threads:
        for sub in entry['subagents']:
            if str(sub.get('status') or '').lower() != 'running':
                continue
            ts = _as_float(sub.get('updated_at')) or _as_float(entry.get('updated_at'))
            if ts <= 0 or now - ts > _THREAD_EVENT_FRESH_WINDOW_SEC:
                continue
            service = _service_name(sub.get('harness'))
            duration_ms = _as_int(sub.get('duration_ms'))
            duration = f' · 已运行 {_duration_text(duration_ms)}' if duration_ms > 0 else ''
            recent_events.append({
                'id': f"subagent_running:{entry['id']}:{sub['id']}",
                'kind': 'subagent_running',
                'level': 'info',
                'title': f"{_event_title(entry['title'])} · 子代理",
                'detail': f'{service} · 正在运行{duration}',
                'ts': ts,
                'thread_id': entry['id'],
            })

    # 审批与等待类事件沿用既有字段，仅补充展示级别。
    for event in recent_events:
        event.setdefault('level', 'info')

    # 按事件键去重，避免快照函数与 db 数据重叠或重复子代理记录造成噪音。
    deduped_events: dict[str, dict] = {}
    for event in recent_events:
        deduped_events[str(event['id'])] = event
    recent_events = sorted(deduped_events.values(), key=lambda e: -_as_float(e.get('ts')))
    recent_events = recent_events[:_MAX_RECENT_EVENTS]
    alerts.sort(key=lambda a: -_as_float(a.get('created_at')))

    # ---- 配额（超时/异常优雅降级为空列表） ----
    quotas: list[dict] = []
    if quota_inspector is not None:
        try:
            quota_cards = await _pull_quotas(quota_inspector)
        except Exception:
            quota_cards = []
        multi_results = await _pull_multi_account_quotas(quota_cards, multi_account_quotas_fn) \
            if multi_account_quotas_fn is not None else {}
        for index, card in enumerate(quota_cards):
            adapted = _adapt_quota_card(card) if isinstance(card, dict) else None
            if adapted is not None:
                raw_accounts = card.get('accounts_quotas')
                injected = isinstance(raw_accounts, list)
                if not injected:
                    raw_accounts = multi_results.get(index)
                _attach_multi_account_summary(adapted, card, raw_accounts, injected=injected)
                quotas.append(adapted)

    # ---- 汇总 ----
    running_threads = sum(1 for t in active_threads if t['running'])
    running_subagents = sum(len(t['subagents']) for t in active_threads)
    awaiting_count = sum(1 for t in active_threads if t['awaiting_input'])
    confirm_count = sum(1 for t in active_threads if t['needs_confirm'])
    total_alerts = len(alerts)

    # ---- 星盘视图 ----
    workers: list[dict] = []
    for entry in active_threads:
        workers.append({
            'id': f"thread:{entry['id']}",
            'label': entry['title'] or '(未命名会话)',
            'sublabel': entry['model'] or entry['engine'],
            'engine': entry['engine'],
            'status': entry['status'],
            'kind': 'thread',
            'thread_id': entry['id'],
            'alert': bool(entry['awaiting_input'] or entry['needs_confirm']),
            'elapsed_sec': entry['elapsed_sec'],
        })
        for sub in entry['subagents']:
            workers.append({
                'id': f"subagent:{entry['id']}:{sub['id']}",
                'label': sub['task_preview'] or sub['harness'] or '子代理',
                'sublabel': sub['harness'],
                'engine': sub['harness'],
                'status': sub['status'],
                'kind': 'subagent',
                'thread_id': entry['id'],
                'alert': False,
                'elapsed_sec': sub['duration_ms'] // 1000,
            })

    approval_alert_count = sum(1 for a in alerts if a['kind'] == 'approval')
    approval_pending_count = approval_alert_count + confirm_count
    awaiting_alert_count = awaiting_count
    keeper_count = waiting_relays_count

    planets, satellites, streams = _build_orbit_galaxy(
        active_threads, recent_terminal_subagents, quotas, relays_out, relay_links,
        alerts, thread_map, now,
    )
    orbit = {
        'core': {
            'label': 'CrewDeck 主审',
            'active_count': running_threads,
            'alert_count': total_alerts,
            'state': 'alert' if total_alerts > 0 else ('active' if running_threads > 0 else 'idle'),
        },
        'workers': workers,
        'relay_links': relay_links,
        'sentinels': [
            {
                'id': 'sentinel-advisor',
                'role': 'advisor',
                'label': '顾问把关',
                'status': 'alert' if awaiting_alert_count > 0 else 'idle',
                'count': awaiting_alert_count,
                'alert': awaiting_alert_count > 0,
            },
            {
                'id': 'sentinel-keeper',
                'role': 'keeper',
                'label': '主动管家',
                'status': 'alert' if keeper_count > 0 else 'idle',
                'count': keeper_count,
                'alert': keeper_count > 0,
            },
            {
                'id': 'sentinel-approval',
                'role': 'approval',
                'label': '审批与待答',
                'status': 'alert' if approval_pending_count > 0 else 'idle',
                'count': approval_pending_count,
                'alert': approval_pending_count > 0,
            },
        ],
        'planets': planets,
        'satellites': satellites,
        'streams': streams,
    }

    result = {
        'ok': True,
        'server_ts': now,
        'server_time_utc8': _utc8_str(now),
        'slot': slot,
        'readonly_mode': {
            'enforced': True,
            'device_locked': device_locked,
            'lan_readonly': lan_readonly,
        },
        'summary': {
            'running_threads': running_threads,
            'running_subagents': running_subagents,
            'waiting_relays': waiting_relays_count,
            'awaiting_input': awaiting_count,
            'needs_confirm': confirm_count,
            'pending_approvals': len(approval_rows),
            'total_alerts': total_alerts,
        },
        'active_threads': active_threads,
        'relays': relays_out,
        'alerts': alerts,
        'quotas': quotas,
        'recent_events': recent_events,
        'orbit': orbit,
    }
    with _MONITOR_SNAPSHOT_CACHE_LOCK:
        if len(_MONITOR_SNAPSHOT_CACHE) >= 8 and cache_key not in _MONITOR_SNAPSHOT_CACHE:
            _MONITOR_SNAPSHOT_CACHE.pop(next(iter(_MONITOR_SNAPSHOT_CACHE)))
        _MONITOR_SNAPSHOT_CACHE[cache_key] = (cache_refs, time.monotonic(), copy.deepcopy(result))
    return result


# ---------------------------------------------------------------------------
# 路由注册器
# ---------------------------------------------------------------------------

def register_monitor_routes(
    app: FastAPI,
    *,
    db: Any,
    static_dir: str | Path,
    threads_snapshot_fn: Callable[[], Any] | None = None,
    quota_inspector: Any = None,
    active_slot_fn: Callable[[], str] | None = None,
    multi_account_quotas_fn: Callable[[str], Any] | None = None,
) -> None:
    """向主应用注册副屏只读监工路由（薄接入点，零耦合）。

    - GET /monitor：返回副屏监工页（可选 lock_device 参数锁定/解锁设备只读 Cookie）；
    - GET /api/monitor/snapshot：只读聚合快照，附 no-store 防缓存。
    """
    static_path = Path(static_dir)

    @app.get('/monitor')
    async def monitor_page(request: Request):
        # 设备锁定开关：lock_device=1 种下只读 Cookie，lock_device=0 清除
        lock_param = str(request.query_params.get('lock_device') or '')
        page = static_path / 'monitor.html'
        if not page.is_file():
            return JSONResponse({'ok': False, 'error': 'monitor_page_missing'}, status_code=404)
        headers = {'Cache-Control': 'no-cache'}
        if lock_param == '1':
            response = FileResponse(page, headers=headers)
            response.set_cookie(
                MONITOR_RO_COOKIE, '1',
                httponly=True, samesite='lax', path='/',
            )
            return response
        if lock_param == '0':
            response = FileResponse(page, headers=headers)
            response.delete_cookie(MONITOR_RO_COOKIE, path='/')
            return response
        return FileResponse(page, headers=headers)

    @app.get('/api/monitor/snapshot')
    async def monitor_snapshot(request: Request):
        snapshot = await build_monitor_snapshot(
            db=db,
            threads_snapshot_fn=threads_snapshot_fn,
            quota_inspector=quota_inspector,
            active_slot_fn=active_slot_fn,
            request=request,
            multi_account_quotas_fn=multi_account_quotas_fn,
        )
        return JSONResponse(snapshot, headers={'Cache-Control': 'no-store'})
