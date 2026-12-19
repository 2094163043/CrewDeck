"""账号额度耗尽自动切换：冷却记录、额度评估、备用账号选择与续跑提示拼接。

本模块只做只读评估与少量 settings 读写；所有网络探测都由调用方注入的
quota_inspector 完成，默认路径不发起任何请求。
"""
from __future__ import annotations

import asyncio
import datetime as _dt
import math
import re
import time
from pathlib import Path
from typing import Any

from . import custom_providers as cp
from . import engine_accounts as ea
from . import gateway_bridge as gb
from . import quota_forecast as qf
from . import usage_core
from . import workbuddy_models
from .config import ENGINE_SPECS, HOME_DIR, is_workbuddy_engine, workbuddy_engine_site

AUTO_SWITCH_PREF_KEY = 'auto_switch_account'
# 手动锁定账号偏好：主审与子代理分域存储，结构均为 engine -> account_id。
ACCOUNT_LOCKS_PREF_KEY = 'account_locks'
SUBAGENT_ACCOUNT_LOCKS_PREF_KEY = 'subagent_account_locks'
EXHAUSTED_SETTING_KEY = 'account_exhausted_v1'
# 单向身份基线：engine -> account_id -> 'kind:sha256'，仅用于识别槽位换号。
IDENTITY_FP_SETTING_KEY = 'account_identity_fp_v1'
_COOLDOWN_429_RE = re.compile(
    r'(?<!\d)429(?!\d)|too\s+many\s+requests|rate[\s_-]*limit|频率限制',
    re.I,
)
DEFAULT_COOLDOWN_SEC = 300.0
MAX_COOLDOWN_SEC = 7 * 86400.0
# 瞬时频率/并发限流的短冷却窗口：默认 45 秒，解析出的重置时间夹取在 15~120 秒。
DEFAULT_RATE_LIMIT_COOLDOWN_SEC = 45.0
MIN_RATE_LIMIT_COOLDOWN_SEC = 15.0
MAX_RATE_LIMIT_COOLDOWN_SEC = 120.0
# 原生模型发现缓存的最大信任时长：超过 7 天且带时间戳时视为过期，按 fail-open 放行。
_NATIVE_MODEL_CACHE_MAX_AGE_SEC = 7 * 86400.0
# 可信模型计费目录扩展点：仅由服务端代码注册，绝不读取用户可编辑的模型列表/设置。
# resolver(db=..., engine=..., account_id=..., model=...) 返回目录结构或模型元数据行。
MODEL_BILLING_CATALOG_SOURCES: dict[str, Any] = {}

# 硬性额度耗尽特征：配额/积分/余额/周限/5 小时额度等长期或周期性耗尽。
HARD_EXHAUSTION_RE = re.compile(
    r'insufficient[_\s-]*quota'
    r'|quota\s+(?:exceeded|reached|exhausted|depleted)'
    r'|exceeded\s+your\s+current\s+quota'
    r'|individual\s+quota'
    r'|RESOURCE_EXHAUSTED'
    r'|credits?\s+(?:are\s+)?(?:exhausted|depleted|insufficient)'
    r'|out\s+of\s+credits?'
    r'|no\s+credits?\s+remaining'
    r'|credit\s+balance\s+is\s+too\s+low'
    r'|insufficient\s+(?:credit|credits|balance)'
    r'|usage[_\s-]*limit[_\s-]*reached'
    r'|usage\s+limit\s+(?:reached|exceeded)'
    r'|hit\s+your\s+(?:usage\s+)?limit'
    r'|weekly\s+limit'
    r'|5\s*[- ]?\s*hours?\s+limit'
    r'|daily\s+limit'
    r'|account\s+limit'
    r'|billing\s+hard\s+limit'
    r'|upgrade\s+to\s+pro'
    r'|积分(?:已)?(?:用尽|用完|不足)'
    r'|余额不足'
    r'|额度(?:已)?(?:用尽|用完|耗尽|不足|超限)'
    r'|配额(?:已)?(?:用尽|用完|耗尽|不足|超限)'
    r'|次数(?:已)?(?:用尽|用完)'
    r'|达到.*?(?:上限|限额)'
    r'|超出.*?(?:限额|额度)',
    re.I,
)
# 瞬时频率/并发限流特征：429、速率限制、并发超限等可换号重试的错误。
RATE_LIMIT_TRANSIENT_RE = re.compile(
    r'(?<!\d)429(?!\d)'
    r'|too\s+many\s+requests'
    r'|rate[\s_-]*limit(?:ed|_exceeded|\s+exceeded)?'
    r'|rate_limit_exceeded'
    r'|too\s+many\s+concurrent'
    r'|concurrent(?:cy)?\s+(?:limit|exceeded|overflow)'
    r'|concurrent\s+requests?'
    r'|\bconcurrent\b'
    r'|requests?\s+per\s+minute'
    r'|\brpm\b'
    r'|\btpm\b'
    r'|频率限制'
    r'|请求过于频繁'
    r'|并发超限'
    r'|并发限制'
    r'|超出频率限制',
    re.I,
)
# 正文中高置信度的瞬时频控短语，用于短文本上下文判定。
_RATE_LIMIT_NATIVE_RE = re.compile(
    r'too\s+many\s+requests'
    r'|rate[\s_-]*limit(?:ed|_exceeded|\s+exceeded)?'
    r'|rate_limit_exceeded'
    r'|too\s+many\s+concurrent'
    r'|requests?\s+per\s+minute'
    r'|\brpm\b|\btpm\b'
    r'|频率限制'
    r'|请求过于频繁'
    r'|并发超限'
    r'|并发限制'
    r'|超出频率限制',
    re.I,
)
# 只读 db 或内存快路径：key 为 f'{engine}:{account_id}:{bucket}'。
_MEM_EXHAUSTED: dict[str, dict[str, Any]] = {}

# 积分制渠道通用偏好：优先消耗即将到期积分，默认开启，只有显式 False 才关闭。
PREFER_EXPIRING_CREDITS_PREF_KEY = 'prefer_expiring_credits'
# 积分与到期快照的持久化键：engine -> account_id -> 精简快照。
CREDIT_SNAPSHOT_SETTING_KEY = 'credit_quota_snapshots_v1'
# 快照默认有效期 7 天，过期即视为不可信，交由调用方重新探测。
DEFAULT_CREDIT_SNAPSHOT_MAX_AGE_SEC = 7 * 86400.0
# 切换阈值：候选到期时间需早于当前账号 60 秒以上才值得切号。
EXPIRY_SWITCH_MARGIN_SEC = 60.0
# 只读 db 场景下的内存快照表：key 为 f'{db_scope}:{engine}:{account_id}'。
# 按数据库隔离后，不同测试库、蓝绿槽与子代理进程之间不会互相污染。
_MEM_CREDIT_SNAPSHOTS: dict[str, dict[str, Any]] = {}

# AGY 上游 Google 账号二次核验：既可能出现在错误文本，也可能伪装成正文尾行。
_AGY_VERIFICATION_MARK_RE = re.compile(r"(?:^|\n)⚠ Verification Required[ \t]*(?::[^\n]*)?\s*\Z")
_AGY_VERIFICATION_ERR_RE = re.compile(
    r"Verification\s+Required|Verify\s+your\s+account\s+to\s+continue|VALIDATION_REQUIRED",
    re.I,
)
# 只认正文末尾无变体符的 1～4 行告警，代码围栏中的示例不参与剥离。
_AGY_TERMINAL_ERROR_RE = re.compile(r'(?:^|\n)⚠ ([^\n]+(?:\n[^\n]+){0,3})\s*\Z')
_AGY_GENERIC_ERROR_RE = re.compile(
    r'\b(?:INVALID_ARGUMENT|FAILED_PRECONDITION|OUT_OF_RANGE|UNAUTHENTICATED|PERMISSION_DENIED|'
    r'NOT_FOUND|ALREADY_EXISTS|RESOURCE_EXHAUSTED|CANCELLED|ABORTED|UNIMPLEMENTED|INTERNAL|'
    r'UNAVAILABLE|DATA_LOSS|DEADLINE_EXCEEDED)\b'
    r'|\(code\s+[45]\d{2}\)'
    r'|\bHTTP\s*[45]\d{2}\b'
    r'|^(?:Error\b|Settings Error\b|Statusline error:|Credential needed:|Environment secret needed:|'
    r'The .+ plugin needs (?:you to sign in|credentials)|needs (?:sign-in|setup)\b|[^\n]{1,80}\bfailed\b)'
    r'|\b(?:quota\s+(?:exceeded|reached)|rate\s+limit|model\s+capacity\s+exhausted|'
    r'exhausted\s+your\s+capacity|overloaded|unauthorized|forbidden|authentication\s+required|'
    r'verify\s+your\s+account|billing\s+hard\s+limit)\b',
    re.I | re.M,
)
_SOFT_CLI_ERROR_RE = re.compile(
    r'^(?:error|错误|fatal|exception|⚠)\s*[:：]?\s*'
    r'(?:HTTP\s*[45]\d{2}|[45]\d{2}\s+(?:Unauthorized|Forbidden|Not\s+Found|Too\s+Many\s+Requests|'
    r'Internal\s+Server\s+Error|Bad\s+Gateway|Service\s+Unavailable)|PERMISSION_DENIED|NOT_FOUND|'
    r'UNAUTHENTICATED|RESOURCE_EXHAUSTED|INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED|INVALID_ARGUMENT|'
    r'invalid_api_key|authentication_error|agent\s+executor\s+error)\b',
    re.I,
)
_SOFT_JSON_ERROR_RE = re.compile(r'^\{\s*"error"\s*:\s*(?:\{[\s\S]+\}|"[^"]+")[\s\S]*\}\s*$')

# 额度、积分、频控耗尽的统一识别规则，中文与英文混排也能命中。
_EXHAUSTED_PATTERNS = tuple(re.compile(p, re.I) for p in (
    r'HTTP\s*429',
    r'\b429\b',
    r'RESOURCE_EXHAUSTED',
    r'quota\s+reached',
    r'individual\s+quota',
    r'quota\s+exceeded',
    r'insufficient_quota',
    r'exceeded\s+your\s+current\s+quota',
    r'usage_limit_reached',
    r'usage\s+limit',
    r'rate_limit',
    r'rate\s+limit',
    r'too\s+many\s+requests',
    r'credit\s+balance\s+is\s+too\s+low',
    r'out\s+of\s+credits',
    r'insufficient\s+balance',
    r'insufficient\s+credit',
    r'no\s+credits?\s+remaining',
    r'upgrade\s+to\s+pro',
    r'credits?.*(?:exhausted|depleted|insufficient)',
    r'billing\s+hard\s+limit',
    r'hit\s+your\s+limit',
    r'model\s+capacity\s+exhausted',
    r'exhausted\s+your\s+capacity',
    r'额度(?:已)?(?:用尽|用完|不足|超限)',
    r'配额(?:已)?(?:用尽|用完|不足|超限)',
    r'积分(?:已)?(?:用尽|用完|不足)',
    r'余额不足',
    r'次数(?:已)?(?:用尽|用完)',
    r'达到.*?(?:上限|限额)',
    r'超出.*?(?:限额|额度)',
    # 中文频控提示，部分平台只在正文里给出这类文案。
    r'超出频率限制',
    r'使用量.*?(?:超出|达到).*?(?:限制|上限)',
    r'频率限制',
))

# 软性额度失败：CLI 以退出码 0 返回，但最终正文只是简短报错。
# 先用长度、行数和代码块做闸门，再匹配高置信度特征，避免误判正常问答。
_SOFT_QUOTA_MAX_CHARS = 420
_SOFT_QUOTA_MAX_LINES = 4
# 以 429 开头还不够，正文必须同时出现额度/频控语义词。
_SOFT_429_PREFIX_RE = re.compile(r'^(?:HTTP\s*)?429\b', re.I)
_SOFT_429_HINT_RE = re.compile(
    r'限制|limit|quota|too\s+many|频率|额度|配额|请求|exhausted|capacity',
    re.I,
)
# 带错误前缀的结构化报错，前缀本身已是高置信度信号。
_SOFT_ERROR_PREFIX_RE = re.compile(
    r'^(?:error|错误|⚠)\s*[:：]?\s*'
    r'(?:HTTP\s*429|RESOURCE_EXHAUSTED|insufficient_quota|usage_limit_reached|rate_limit_exceeded)\b',
    re.I,
)
# 平台原生整句，命中任一条即可判定。
_SOFT_NATIVE_PHRASE_RE = re.compile(
    r'您的使用量已超出频率限制'
    r'|您也可以切换其他模型继续使用'
    r'|You\s+have\s+exhausted\s+your\s+capacity'
    r"|You've\s+hit\s+your\s+(?:usage\s+)?limit"
    r'|credit\s+balance\s+is\s+too\s+low'
    # WorkBuddy 国际站英文积分耗尽提示，要求完整语义，避免误伤普通鉴权或网络错误。
    r'|\binsufficient\s+credits?\b'
    r'|\bupgrade\s+to\s+pro\b'
    r'|\bno\s+credits?\s+remaining\b'
    r'|\bcredits?\s+(?:are\s+)?depleted\b'
    r'|您的(?:额度|配额|积分)(?:已)?(?:用尽|用完|不足)'
    # WorkBuddy 全账号套餐耗尽：句首直接给出“额度已用尽”，或正文引导购买加量包。
    r'|^额度(?:已)?(?:用尽|用完)'
    r'|购买加量包',
    re.I,
)

# WorkBuddy 的积分或全账号套餐（额度）耗尽会同步影响全部模型，需要记成全账号桶。
# 单模型频控文案（如“使用量已超出频率限制”）不含这些特征，仍按模型分桶。
_WORKBUDDY_ALL_CREDITS_RE = re.compile(
    r'积分(?:已)?(?:用尽|用完|不足)'
    r'|额度(?:已)?(?:用尽|用完)'
    r'|购买加量包'
    r'|out\s+of\s+credits|credits?.*exhausted'
    r'|\binsufficient\s+credits?\b'
    r'|\bupgrade\s+to\s+pro\b'
    r'|\bno\s+credits?\s+remaining\b'
    r'|\bcredits?\s+(?:are\s+)?depleted\b'
    # 国际站英文限额提示统一按全账号桶冷却，避免只冷却单模型。
    r'|\busage\s+limit\b|\bquota\s+(?:exceeded|reached|exhausted|depleted)\b'
    r'|\bindividual\s+quota\b|\blimit\s+(?:reached|exceeded|exhausted)\b'
    r'|\b(?:hit|reached|exceeded)\s+(?:your\s+)?(?:usage\s+)?limit\b'
    r'|\bout\s+of\s+quota\b|\bno\s+quota\s+remaining\b|\bfree\s+quota\b'
    r'|\baccount\s+limit\b|\bdaily\s+limit\b',
    re.I,
)

# 纯鉴权失败不代表额度耗尽，必须在没有耗尽特征时才按未耗尽处理。
_AUTH_ONLY_RE = re.compile(
    r'401|unauthorized|invalid_api_key|not\s+logged\s+in|authentication\s+required',
    re.I,
)

_RELATIVE_RESET_RE = re.compile(
    r'(?:resets?\s+in|try\s+again\s+in|retry\s+(?:after|in))\s+'
    r'((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)',
    re.I,
)
_UNIT_CHUNK_RE = re.compile(r'(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)', re.I)
_ISO_RE = re.compile(r'\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?')
# 判断时间串本身是否已带时区，避免重复拼接后缀。
_HAS_TZ_RE = re.compile(r'(?:Z|[+-]\d{2}:?\d{2})$', re.I)
# 匹配紧跟在时间串后的 UTC+8 / UTC-5 / UTC+08:00 / GMT+8 / +0800 等写法。
_TZ_SUFFIX_RE = re.compile(
    r'\s*(?:(?:UTC|GMT)\s*)?([+-])\s*(\d{1,2})(?::?(\d{2}))?(?!\d)',
    re.I,
)

_UNIT_SECONDS = {
    'h': 3600.0, 'hr': 3600.0, 'hrs': 3600.0, 'hour': 3600.0, 'hours': 3600.0,
    'm': 60.0, 'min': 60.0, 'mins': 60.0, 'minute': 60.0, 'minutes': 60.0,
    's': 1.0, 'sec': 1.0, 'secs': 1.0, 'second': 1.0, 'seconds': 1.0,
}


def _safe_float(value: Any) -> float | None:
    """把数字或带千分位、百分号的文本转成有限浮点数。"""
    if value is None or value == '' or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        num = float(value)
        return num if math.isfinite(num) else None
    text = str(value).strip().replace(',', '').replace('%', '')
    if not text:
        return None
    try:
        num = float(text)
    except ValueError:
        return None
    return num if math.isfinite(num) else None


def is_auto_switch_enabled(db) -> bool:
    """读取 UI 偏好中的自动切换开关，只有显式 False 才关闭。"""
    if db is None:
        return True
    try:
        prefs = db.get_setting('ui_prefs')
    except Exception:
        return True
    if not isinstance(prefs, dict):
        return True
    return prefs.get(AUTO_SWITCH_PREF_KEY) is not False


def _valid_locked_account(db, engine: str, account_id: Any) -> str:
    """校验锁定账号是否仍存在：仅内置引擎且账号在当前索引内才返回原 id。"""
    if engine not in ENGINE_SPECS or not isinstance(account_id, str):
        return ''
    candidate = account_id.strip()
    if not candidate:
        return ''
    try:
        items = ea.accounts(db, engine)['items']
    except Exception:
        # 数据库不可读或索引异常时保守视为无锁，避免错误地阻断自动切号。
        return ''
    for row in items:
        if isinstance(row, dict) and str(row.get('id') or '') == candidate:
            return candidate
    return ''


def get_locked_account(db, engine: str) -> str:
    """读取主审手动锁定的账号；未锁定、已删除或引擎无效时返回空串。"""
    if db is None:
        return ''
    try:
        prefs = db.get_setting('ui_prefs')
    except Exception:
        return ''
    engine_key = str(engine or '').strip()
    locks = prefs.get(ACCOUNT_LOCKS_PREF_KEY) if isinstance(prefs, dict) else None
    raw = locks.get(engine_key) if isinstance(locks, dict) else ''
    return _valid_locked_account(db, engine, raw)


def get_subagent_locked_account(db, engine: str) -> str:
    """读取子代理在该引擎的锁定账号；无有效子代理锁时回退到主审锁。"""
    engine_key = str(engine or '').strip()
    if db is not None:
        try:
            prefs = db.get_setting('ui_prefs')
        except Exception:
            prefs = None
        locks = prefs.get(SUBAGENT_ACCOUNT_LOCKS_PREF_KEY) if isinstance(prefs, dict) else None
        raw = locks.get(engine_key) if isinstance(locks, dict) else ''
        valid = _valid_locked_account(db, engine, raw)
        if valid:
            return valid
    return get_locked_account(db, engine)


def is_account_locked(db, engine: str, *, scope: str = 'main') -> bool:
    """判断指定作用域是否锁定了账号；子代理域回退到主审锁。"""
    if scope == 'subagent':
        return bool(get_subagent_locked_account(db, engine))
    return bool(get_locked_account(db, engine))


def is_prefer_expiring_credits_enabled(db) -> bool:
    """读取“优先消耗即将到期积分”偏好，默认开启，只有显式 False 才关闭。"""
    if db is None:
        return True
    try:
        prefs = db.get_setting('ui_prefs')
    except Exception:
        return True
    if not isinstance(prefs, dict):
        return True
    return prefs.get(PREFER_EXPIRING_CREDITS_PREF_KEY) is not False


# 各类 CLI 可能使用的可用积分字段，按可信度从高到低排列。
_CREDIT_AMOUNT_KEYS = (
    'credits_remaining',
    'credits_available',
    'credits_balance',
    'credits_left',
    'credits_total',
)
# 早于 2000-01-01 的到期时间视为占位值，直接丢弃。
_MIN_CREDIT_EXPIRY_TS = 946684800.0


def is_credit_card(card: Any) -> bool:
    """判断卡片是否为积分制：显式积分模式、存在积分字段或非空到期批次。"""
    if not isinstance(card, dict):
        return False
    if str(card.get('display_mode') or '') == 'credits':
        return True
    for key in _CREDIT_AMOUNT_KEYS:
        if card.get(key) not in (None, ''):
            return True
    expiries = card.get('credit_expiries')
    return isinstance(expiries, (list, tuple)) and len(expiries) > 0


def _iso_from_ts(ts: float | None) -> str | None:
    """把时间戳格式化为带 Z 的 UTC ISO 字符串，便于前端直接展示。"""
    if ts is None or not math.isfinite(float(ts)):
        return None
    try:
        return _dt.datetime.fromtimestamp(float(ts), tz=_dt.timezone.utc).isoformat().replace('+00:00', 'Z')
    except (ValueError, OverflowError, OSError):
        return None


def parse_credit_expiry_ts(value: Any) -> float | None:
    """解析积分到期时间：兼容秒/毫秒时间戳与 ISO 字符串，无时区按 UTC。"""
    if value is None or value == '' or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        ts = float(value)
    else:
        text = str(value).strip()
        if not text:
            return None
        try:
            ts = float(text.replace(',', ''))
        except ValueError:
            candidate = text.replace('Z', '+00:00').replace('z', '+00:00')
            try:
                parsed = _dt.datetime.fromisoformat(candidate)
            except ValueError:
                return None
            if parsed.tzinfo is None:
                # 无时区信息一律按 UTC 解释，避免本地时区造成小时级偏差。
                parsed = parsed.replace(tzinfo=_dt.timezone.utc)
            ts = parsed.timestamp()
    if not math.isfinite(ts):
        return None
    # 毫秒时间戳（约 1e12）按阈值折算成秒，秒级时间戳保持原样。
    if abs(ts) >= 1e11:
        ts /= 1000.0
    if ts < _MIN_CREDIT_EXPIRY_TS:
        return None
    return ts


def extract_nearest_credit_expiry(
    card: Any,
    *,
    now: float | None = None,
) -> tuple[float | None, str | None, float | None]:
    """取最近的未来到期批次：返回 (时间戳, ISO 字符串, 该批次合计剩余积分)。"""
    base = float(now) if now is not None else time.time()
    if not isinstance(card, dict):
        return None, None, None
    best_ts: float | None = None
    best_iso: str | None = None
    best_remain: float | None = None
    batches = card.get('credit_expiries')
    if isinstance(batches, (list, tuple)):
        for row in batches:
            if not isinstance(row, dict):
                continue
            remain = _safe_float(row.get('remain'))
            if remain is None:
                remain = _safe_float(row.get('credits_remaining'))
            if remain is None or remain <= 0:
                continue
            iso = str(row.get('expires_at_iso') or '')
            ts = parse_credit_expiry_ts(row.get('expires_at'))
            if ts is None:
                ts = parse_credit_expiry_ts(iso)
            if ts is None or ts <= base:
                continue
            if best_ts is None or ts < best_ts:
                best_ts = ts
                best_iso = iso or _iso_from_ts(ts)
                best_remain = remain
            elif ts == best_ts:
                # 同一到期时间的多个批次合并统计剩余积分。
                best_remain = float(best_remain or 0.0) + remain
    if best_ts is not None:
        return best_ts, best_iso, best_remain
    # 无有效批次时回退到卡片级字段，仍要求严格晚于当前时间。
    for key in ('nearest_expire_at', 'nearest_expire_at_iso'):
        ts = parse_credit_expiry_ts(card.get(key))
        if ts is None or ts <= base:
            continue
        iso = str(card.get('nearest_expire_at_iso') or '')
        iso_ts = parse_credit_expiry_ts(iso) if iso else None
        # 卡片级 ISO 与时间戳不一致时以时间戳为准重新格式化，避免展示错位。
        if iso_ts is None or abs(iso_ts - ts) > 0.001:
            iso = _iso_from_ts(ts) or iso
        return ts, iso, None
    # 再回退到积分分组与窗口上的到期字符串。
    fallback_ts: float | None = None
    for group_key in ('credit_groups', 'windows'):
        rows = card.get(group_key)
        if not isinstance(rows, (list, tuple)):
            continue
        for row in rows:
            if not isinstance(row, dict):
                continue
            ts = parse_credit_expiry_ts(row.get('expires_at_iso'))
            if ts is None or ts <= base:
                continue
            if fallback_ts is None or ts < fallback_ts:
                fallback_ts = ts
    if fallback_ts is not None:
        return fallback_ts, _iso_from_ts(fallback_ts), None
    return None, None, None


def _db_scope(db) -> str:
    """把数据库实例映射成内存快照隔离域：优先真实库路径，无路径时退回对象 id。"""
    if db is None:
        return 'none'
    return str(getattr(db, 'db_path', '') or id(db))


def _credit_snapshot_key(db, engine: str, account_id: str) -> str:
    """内存快照表键：按数据库隔离域、引擎与账号三段拼接，避免跨库串读。"""
    return f'{_db_scope(db)}:{engine}:{account_id}'


def _load_credit_snapshots(db) -> dict[str, dict[str, dict[str, Any]]]:
    """读取持久化积分快照表，读取失败当作空表。"""
    if db is None:
        return {}
    try:
        raw = db.get_setting(CREDIT_SNAPSHOT_SETTING_KEY)
    except Exception:
        return {}
    if not isinstance(raw, dict):
        return {}
    table: dict[str, dict[str, dict[str, Any]]] = {}
    for engine, rows in raw.items():
        if not isinstance(rows, dict):
            continue
        table[str(engine)] = {
            str(account): dict(entry) for account, entry in rows.items() if isinstance(entry, dict)
        }
    return table


def _persist_credit_snapshots(db, table: dict[str, dict[str, dict[str, Any]]]) -> None:
    """尽力写回积分快照表；只读库或异常都静默降级。"""
    if db is None or getattr(db, 'read_only', False):
        return
    try:
        db.set_setting(CREDIT_SNAPSHOT_SETTING_KEY, table)
    except Exception:
        return


def _build_credit_snapshot(engine: str, card: Any, base: float) -> dict[str, Any] | None:
    """把积分卡片裁剪成精简快照；非积分卡、未登录或报错卡返回 None。"""
    if not isinstance(card, dict):
        return None
    if card.get('logged_in') is False or card.get('error'):
        return None
    # 网关绑定卡只有显式积分模式才落快照，状态卡不参与积分排序与切号。
    if card.get('is_gateway_binding') and str(card.get('display_mode') or '') != 'credits':
        return None
    available: float | None = None
    for key in _CREDIT_AMOUNT_KEYS:
        available = _safe_float(card.get(key))
        if available is not None:
            break
    if available is None:
        return None
    nearest_ts, nearest_iso, _ = extract_nearest_credit_expiry(card, now=base)
    batches: list[dict[str, Any]] = []
    raw_batches = card.get('credit_expiries')
    if isinstance(raw_batches, (list, tuple)):
        candidates: list[tuple[float, dict[str, Any]]] = []
        for row in raw_batches:
            if not isinstance(row, dict):
                continue
            row_iso = str(row.get('expires_at_iso') or '')
            row_ts = parse_credit_expiry_ts(row.get('expires_at'))
            if row_ts is None:
                row_ts = parse_credit_expiry_ts(row_iso)
            remain = _safe_float(row.get('remain'))
            # 无效、已过期或已用尽的批次直接丢弃，再按到期时间升序截断。
            if row_ts is None or row_ts <= base or remain is None or remain <= 0:
                continue
            candidates.append((row_ts, {
                'expires_at': row_ts,
                'expires_at_iso': row_iso or (_iso_from_ts(row_ts) or ''),
                'remain': remain,
                'group': str(row.get('group') or '')[:64],
                'package': str(row.get('package') or '')[:64],
            }))
        candidates.sort(key=lambda item: item[0])
        batches = [entry for _, entry in candidates[:16]]
    return {
        'display_mode': 'credits',
        'credits_remaining': available,
        'credits_capacity': _safe_float(card.get('credits_capacity')),
        'nearest_expire_at': nearest_ts,
        'nearest_expire_at_iso': nearest_iso,
        'credit_expiries': batches,
        'site': str(card.get('site') or ''),
        'observed_at': base,
    }


def record_credit_quota_snapshot(
    db,
    engine: str,
    account_id: str,
    card: Any,
    *,
    now: float | None = None,
) -> dict[str, Any] | None:
    """记录单个账号的积分/到期快照；写盘异常与只读库都静默降级。"""
    account_id = str(account_id or '')
    if not account_id or not isinstance(card, dict):
        return None
    base = float(now) if now is not None else time.time()
    entry = _build_credit_snapshot(engine, card, base)
    if entry is None:
        return None
    # 复用批量入口，单条写入同样只读表一次、只写盘一次。
    record_credit_quota_snapshots(
        db, engine, [{**card, 'account_id': account_id}], now=base,
    )
    return dict(entry)


def _prune_credit_snapshots(db, engine: str, keep_ids: set[str]) -> None:
    """清理该引擎下已删除账号的快照键（持久化与内存同时处理）。"""
    changed = False
    table = _load_credit_snapshots(db)
    rows = table.get(str(engine))
    if isinstance(rows, dict):
        for key in list(rows):
            if key not in keep_ids:
                rows.pop(key, None)
                changed = True
        if not rows:
            table.pop(str(engine), None)
    if changed:
        _persist_credit_snapshots(db, table)
    prefix = f'{_db_scope(db)}:{engine}:'
    for key in list(_MEM_CREDIT_SNAPSHOTS):
        if key.startswith(prefix) and key[len(prefix):] not in keep_ids:
            _MEM_CREDIT_SNAPSHOTS.pop(key, None)


def record_credit_quota_snapshots(
    db,
    engine: str,
    cards: Any,
    *,
    now: float | None = None,
    prune: bool = False,
) -> int:
    """批量记录积分快照并返回写入条数；整批只读表一次、只写盘一次。"""
    base = float(now) if now is not None else time.time()
    rows = cards if isinstance(cards, (list, tuple)) else []
    # 先在内存中汇总全部有效条目，避免逐账号重复读表与写盘。
    fresh: dict[str, dict[str, Any]] = {}
    for card in rows:
        if not isinstance(card, dict):
            continue
        account_id = str(card.get('account_id') or '')
        if not account_id:
            continue
        entry = _build_credit_snapshot(engine, card, base)
        if entry is not None:
            fresh[account_id] = entry
    keep_ids: set[str] | None = None
    # 仅内置引擎有账号索引可对照；自定义渠道无法枚举账号时不做 prune。
    if prune and engine in ENGINE_SPECS:
        keep_ids = set(fresh)
        if db is not None:
            try:
                # 以账号索引为准清理，避免接口只返回部分卡片时误删仍然存在的账号。
                keep_ids = {str(row.get('id') or '') for row in ea.accounts(db, engine).get('items') or []}
            except Exception:
                keep_ids = set(fresh)
        keep_ids.discard('')
    if not fresh and keep_ids is None:
        return 0

    # 内存快照先落位，保证同进程后续读取立即命中最新观测。
    prefix = f'{_db_scope(db)}:{engine}:'
    for account_id, entry in fresh.items():
        _MEM_CREDIT_SNAPSHOTS[f'{prefix}{account_id}'] = entry
    if db is None or getattr(db, 'read_only', False):
        if keep_ids is not None:
            _prune_credit_snapshots(db, engine, keep_ids)
        return len(fresh)

    table = _load_credit_snapshots(db)
    changed = False
    engine_rows = table.setdefault(str(engine), {})
    for account_id, entry in fresh.items():
        engine_rows[account_id] = entry
        changed = True
    if keep_ids is not None:
        for account_id in list(engine_rows):
            if account_id not in keep_ids:
                engine_rows.pop(account_id, None)
                changed = True
        if not engine_rows:
            table.pop(str(engine), None)
        # 内存同步清理当前库下已删除的账号快照。
        for key in list(_MEM_CREDIT_SNAPSHOTS):
            if key.startswith(prefix) and key[len(prefix):] not in keep_ids:
                _MEM_CREDIT_SNAPSHOTS.pop(key, None)
    if changed:
        _persist_credit_snapshots(db, table)
    return len(fresh)


def get_credit_quota_snapshot(
    db,
    engine: str,
    account_id: str,
    *,
    now: float | None = None,
    max_age: float = DEFAULT_CREDIT_SNAPSHOT_MAX_AGE_SEC,
) -> dict[str, Any] | None:
    """读取并合并持久化/内存快照，取观测时间更新的一条，超过有效期视为不可用。"""
    base = float(now) if now is not None else time.time()
    account_id = str(account_id or '')
    if not account_id:
        return None
    mem_entry = _MEM_CREDIT_SNAPSHOTS.get(_credit_snapshot_key(db, engine, account_id))
    db_entry = _load_credit_snapshots(db).get(str(engine), {}).get(account_id)
    candidates = [entry for entry in (mem_entry, db_entry) if isinstance(entry, dict)]
    if not candidates:
        return None
    # 跨进程、蓝绿槽与子代理写入的持久化快照可能比本进程内存更新，按观测时间取新。
    entry = max(candidates, key=lambda row: _safe_float(row.get('observed_at')) or 0.0)
    observed = _safe_float(entry.get('observed_at'))
    if observed is None or base - observed > float(max_age):
        return None
    return dict(entry)


def clear_credit_quota_snapshots(db=None, engine: str | None = None) -> None:
    """清除积分快照；db 为 None 时清全量内存，否则只清当前库隔离域。"""
    if db is None:
        prefix = ''
    elif engine is None:
        prefix = f'{_db_scope(db)}:'
    else:
        prefix = f'{_db_scope(db)}:{engine}:'
    for key in list(_MEM_CREDIT_SNAPSHOTS):
        if not prefix or key.startswith(prefix):
            _MEM_CREDIT_SNAPSHOTS.pop(key, None)
    if db is None or getattr(db, 'read_only', False):
        return
    table = _load_credit_snapshots(db)
    if engine is None:
        if table:
            _persist_credit_snapshots(db, {})
        return
    if table.pop(str(engine), None) is not None:
        _persist_credit_snapshots(db, table)


def account_isolation_scope(db, engine: str, account_id: str, *, card: Any = None) -> str:
    """返回账号的隔离域：WorkBuddy 严格按站点隔离，其他积分制渠道按卡片 site。"""
    if is_workbuddy_engine(engine):
        site = _workbuddy_native_site(db, account_id)
        if not site and isinstance(card, dict) and card.get('site') in ('China', 'International'):
            site = str(card.get('site'))
        return site or workbuddy_engine_site(engine)
    try:
        bound = gb.bindings(db).get(engine, {}).get(account_id) if db else None
    except Exception:
        bound = None
    # 绑定网关的账号由渠道统一计量，不做站点隔离。
    if bound:
        return ''
    site = str((card or {}).get('site') or '') if isinstance(card, dict) else ''
    if not site:
        snapshot = get_credit_quota_snapshot(db, engine, account_id)
        site = str((snapshot or {}).get('site') or '')
    return site.strip()


def credit_candidate_rank(
    verdict: dict[str, Any],
    idx: int,
    *,
    prefer_expiring: bool = True,
) -> tuple[Any, ...]:
    """通用候选排序键：可用优先，其次按最近到期、剩余额度与原始顺序。"""
    status_key = verdict.get('status') != 'available'
    if verdict.get('billing_mode') == 'free':
        # 0x 限免模型不消耗积分，不看积分余量或到期时间，退化为状态键加原始顺序，交由并发均衡器分流。
        return (status_key, idx)
    score = _safe_float(verdict.get('score'))
    score_key = -score if score is not None else 1.0
    remaining = _safe_float(verdict.get('credits_remaining'))
    remaining_key = -remaining if remaining is not None else 1.0
    if prefer_expiring and verdict.get('billing_mode') == 'credits':
        nearest = _safe_float(verdict.get('nearest_expire_at'))
        # 有未来到期批次的账号排前面；全部无到期时自动退化为分数/积分排序。
        return (
            status_key,
            0 if nearest is not None else 1,
            nearest if nearest is not None else 0.0,
            score_key,
            remaining_key,
            idx,
        )
    return (status_key, score_key, remaining_key, idx)


def account_label(db, engine: str, account_id: str) -> str:
    """按账号 id 取备注名，取不到时回退到默认账号名或 id。"""
    target = str(account_id or '')
    # 外部发现引擎没有内置多账号表，直接使用安全的默认标签。
    if engine not in ENGINE_SPECS:
        return '默认账号' if target == ea.DEFAULT else target
    try:
        items = ea.accounts(db, engine).get('items') or []
    except Exception:
        items = []
    for row in items:
        if str(row.get('id') or '') == target:
            return str(row.get('name') or target)
    return '默认账号' if target == ea.DEFAULT else target


def _normalize_claude_model(model: str) -> str:
    """规范化 Claude 模型名，便于识别 opus / sonnet 模型族。"""
    low = str(model or '').strip().lower()
    if '/' in low:
        low = low.rsplit('/', 1)[-1]
    return low


def _bucket_for_agy(model: str) -> str:
    """AGY 按 Gemini 与 Claude/GPT 两大模型组划分冷却桶。"""
    low = str(model or '').strip().lower()
    if any(tag in low for tag in ('claude', 'gpt', 'o1', 'o3', 'o4')):
        return 'claude_gpt'
    if 'gemini' in low or not low:
        return 'gemini'
    return 'all'


def _bucket_for_claude(model: str) -> str:
    """Claude 区分 opus / sonnet 模型族，其余模型归入通用桶。"""
    low = _normalize_claude_model(model)
    if 'opus' in low:
        return 'opus'
    if 'sonnet' in low:
        return 'sonnet'
    return 'all'


def _bucket_for_workbuddy(model: str) -> str:
    """WorkBuddy 频率限制按完整模型名分桶，空模型名才视为全模型桶。"""
    name = str(model or '').strip().lower()
    return name or 'all'


def _bucket_for_all(_model: str) -> str:
    """无明确模型分组证据的引擎统一归入全模型桶。"""
    return 'all'


# 引擎冷却策略：模型桶、默认窗口与上游重置时间的信任边界均在此声明。
# bucket_mode: model_group=AGY 双组，model_family=Claude 族，model=完整模型，account=全账号。
_DEFAULT_ENGINE_COOLDOWN_POLICY: dict[str, Any] = {
    'bucket_mode': 'account',
    'default_cooldown_seconds': DEFAULT_COOLDOWN_SEC,
    'default_rate_limit_cooldown_seconds': DEFAULT_RATE_LIMIT_COOLDOWN_SEC,
    'min_rate_limit_cooldown_seconds': MIN_RATE_LIMIT_COOLDOWN_SEC,
    'max_rate_limit_cooldown_seconds': MAX_RATE_LIMIT_COOLDOWN_SEC,
    'max_cooldown_seconds': MAX_COOLDOWN_SEC,
    'trust_upstream_reset': True,
    'account_wide_bucket': 'all',
    'account_wide_sites': (),
    'account_wide_error_re': None,
    'parse_account_wide_reset': False,
}
ENGINE_COOLDOWN_POLICIES: dict[str, dict[str, Any]] = {
    'agy': {
        **_DEFAULT_ENGINE_COOLDOWN_POLICY,
        'bucket_mode': 'model_group',
        # Google 账号二次核验影响该账号下全部模型。
        'account_wide_error_re': _AGY_VERIFICATION_ERR_RE,
    },
    'claude': {
        **_DEFAULT_ENGINE_COOLDOWN_POLICY,
        'bucket_mode': 'model_family',
    },
    'workbuddy': {
        **_DEFAULT_ENGINE_COOLDOWN_POLICY,
        'bucket_mode': 'model',
        # 国际站与积分/额度耗尽按全账号桶冷却，并沿用限额重置时间。
        'account_wide_sites': ('International',),
        'account_wide_error_re': _WORKBUDDY_ALL_CREDITS_RE,
        'parse_account_wide_reset': True,
    },
    'workbuddy_intl': {
        **_DEFAULT_ENGINE_COOLDOWN_POLICY,
        'bucket_mode': 'model',
        'account_wide_sites': ('International',),
        'account_wide_error_re': _WORKBUDDY_ALL_CREDITS_RE,
        'parse_account_wide_reset': True,
    },
}


def get_engine_cooldown_policy(engine: str) -> dict[str, Any]:
    """返回引擎冷却策略；未登记引擎使用保守的全账号默认策略。"""
    return ENGINE_COOLDOWN_POLICIES.get(
        str(engine or '').strip().lower(), _DEFAULT_ENGINE_COOLDOWN_POLICY,
    )


def model_bucket(engine: str, model: str = '') -> str:
    """把模型名归入配额窗口分组，用于匹配模型组窗口。"""
    policy = get_engine_cooldown_policy(engine)
    bucket_mode = policy.get('bucket_mode')
    if bucket_mode == 'model_group':
        bucket = _bucket_for_agy(model)
    elif bucket_mode == 'model_family':
        bucket = _bucket_for_claude(model)
    elif bucket_mode == 'model':
        bucket = _bucket_for_workbuddy(model)
    else:
        bucket = policy.get('account_wide_bucket') or 'all'
    # 冷却键以 ':' 分段，分组名不得包含冒号，避免解析歧义。
    return str(bucket or 'all').replace(':', '_') or 'all'


def _cooldown_bucket_candidates(engine: str, model: str = '') -> tuple[str, ...]:
    """返回查询命中顺序：精确模型桶优先，其次是策略声明的全账号桶。"""
    bucket = model_bucket(engine, model)
    account_wide = str(get_engine_cooldown_policy(engine).get('account_wide_bucket') or 'all')
    account_wide = account_wide.replace(':', '_') or 'all'
    return tuple(dict.fromkeys((bucket, account_wide)))


def strip_agy_verification_marker(content: str) -> tuple[str, bool]:
    """剥离 AGY 正文尾部的二次核验标记，并返回是否命中。"""
    text = str(content or "")
    match = _AGY_VERIFICATION_MARK_RE.search(text)
    if match:
        return text[:match.start()].rstrip(), True
    return text, False


def strip_agy_terminal_error(content: str) -> tuple[str, str, str]:
    """剥离 AGY 尾部致命告警，返回干净正文、错误类别与详情。"""
    text = str(content or '')
    match = _AGY_TERMINAL_ERROR_RE.search(text)
    if not match or '```' in match.group(0):
        return text, '', ''
    block = match.group(1).strip()
    lines = block.splitlines()
    first_line = lines[0]
    extra_lines = lines[1:]
    # 原生错误续行均为 ASCII；出现中文续行说明告警只是正文中间的引用。
    if extra_lines and not all(ln.isascii() for ln in extra_lines):
        return text, '', ''
    if not extra_lines and re.fullmatch(r'^Verification Required[ \t]*(?::[^\n]*)?$', first_line):
        return text[:match.start()].rstrip(), 'verification', block
    if re.match(r'^agent executor error:', first_line):
        detail = block[len('agent executor error:'):].strip()
        return text[:match.start()].rstrip(), 'provider_stop', detail
    if _AGY_GENERIC_ERROR_RE.search(first_line):
        return text[:match.start()].rstrip(), 'generic_error', block
    return text, '', ''


def is_soft_cli_error_content(content: str) -> bool:
    """识别全引擎退出码为零、但正文仅为简短致命报错的软失败。"""
    text = str(content or '').strip()
    if is_soft_quota_exhausted_content(text):
        return True
    if not text or len(text) > 420 or len(text.splitlines()) > 6 or '```' in text:
        return False
    return bool(
        strip_agy_terminal_error(text)[1]
        or _SOFT_CLI_ERROR_RE.match(text)
        or _SOFT_JSON_ERROR_RE.match(text)
    )


def is_agy_verification_error(
    error_text: str = "",
    content: str = "",
    *,
    verification_flag: bool = False,
) -> bool:
    """统一识别 AGY 的 Google 账号二次核验拦截。"""
    return bool(
        verification_flag
        or _AGY_VERIFICATION_ERR_RE.search(str(error_text or ""))
        or strip_agy_verification_marker(content)[1]
    )


def is_quota_exhausted_error(
    error_text: str,
    content: str = '',
    *,
    provider_budget_stopped: bool = False,
) -> bool:
    """判断错误文本是否属于额度、积分或频控耗尽。"""
    if provider_budget_stopped:
        return True
    combined = str(error_text or '')
    # 正文只在较短时参与匹配，避免长回复里的普通字眼误判。
    text_content = str(content or '')
    if text_content and len(text_content) <= 600:
        combined = f'{combined}\n{text_content}'
    if not combined.strip():
        return False
    for pattern in _EXHAUSTED_PATTERNS:
        if pattern.search(combined):
            return True
    # 仅命中鉴权错误而没有耗尽特征时，明确判为未耗尽。
    if _AUTH_ONLY_RE.search(combined):
        return False
    return False


def is_soft_quota_exhausted_content(content: str) -> bool:
    """识别“退出码 0 但正文其实是简短额度/频控报错”的软失败。

    只对足够短、行数很少且不含代码块的正文启用，再要求命中高置信度特征，
    避免把正常问答里的 429 讨论误判成额度耗尽。
    """
    text = str(content or '').strip()
    if not text:
        return False
    if len(text) > _SOFT_QUOTA_MAX_CHARS:
        return False
    if len(text.splitlines()) > _SOFT_QUOTA_MAX_LINES:
        return False
    if '```' in text:
        return False
    # 平台原生整句优先级最高，命中即判定。
    if _SOFT_NATIVE_PHRASE_RE.search(text):
        return True
    # 429 开头必须同时带额度/频控语义词，避免“讨论 429”被误判。
    if _SOFT_429_PREFIX_RE.match(text):
        return bool(_SOFT_429_HINT_RE.search(text))
    # 带 error/错误/⚠ 前缀的结构化报错，前缀本身已足够可信。
    if _SOFT_ERROR_PREFIX_RE.match(text):
        return True
    return False


def _content_has_rate_limit_context(content: str) -> bool:
    """判断正文是否具备瞬时频控的错误上下文，避免误判普通 429 讨论。"""
    text = str(content or '').strip()
    if not text:
        return False
    # 与软失败相同的闸门：长文、多行或代码块中的示例不参与判定。
    if len(text) > _SOFT_QUOTA_MAX_CHARS:
        return False
    if len(text.splitlines()) > _SOFT_QUOTA_MAX_LINES:
        return False
    if '```' in text:
        return False
    if _SOFT_ERROR_PREFIX_RE.match(text) or _SOFT_CLI_ERROR_RE.match(text):
        return True
    if _SOFT_NATIVE_PHRASE_RE.search(text):
        return True
    if _SOFT_429_PREFIX_RE.match(text) and _SOFT_429_HINT_RE.search(text):
        return True
    return bool(_RATE_LIMIT_NATIVE_RE.search(text))


def classify_account_error(error_text: str = "", content: str = "", *, now: float | None = None) -> str:
    """把账号错误分类为 exhausted / rate_limit / none。

    优先级：硬性额度耗尽 -> 带长周期 reset_at 的限流 -> 瞬时 429/频率/并发限流 -> 原有耗尽规则 -> 无。
    """
    base = float(now) if now is not None else time.time()
    err = str(error_text or '')
    text = str(content or '')
    combined_hard = err
    if text and len(text) <= 600:
        combined_hard = f'{err}\n{text}'
    if combined_hard.strip() and HARD_EXHAUSTION_RE.search(combined_hard):
        return 'exhausted'
    rate_limit_text = ''
    if err and RATE_LIMIT_TRANSIENT_RE.search(err):
        rate_limit_text = err
    elif text and RATE_LIMIT_TRANSIENT_RE.search(text) and _content_has_rate_limit_context(text):
        rate_limit_text = text
    if rate_limit_text:
        reset_ts = parse_reset_timestamp(rate_limit_text, now=base)
        if reset_ts is not None and reset_ts - base > MAX_RATE_LIMIT_COOLDOWN_SEC:
            # 命中明确的长周期重置时间：按硬性/周期配额耗尽处理，交给长冷却与正常故障转移。
            return 'exhausted'
        if reset_ts is None and _ISO_RE.search(rate_limit_text):
            # 明确 ISO 重置时间落在短冷却窗口之外（如历史或超长周期）同样属于周期性配额限流文案。
            return 'exhausted'
        return 'rate_limit'
    if is_soft_quota_exhausted_content(text):
        return 'exhausted'
    if err and is_quota_exhausted_error(err, text):
        return 'exhausted'
    if not err and text and len(text) <= 600:
        # 正文单独出现裸 429 不足以判为耗尽，必须命中其它额度/积分/余额特征。
        for pattern in _EXHAUSTED_PATTERNS:
            if pattern.pattern in (r'HTTP\s*429', r'\b429\b'):
                continue
            if pattern.search(text):
                return 'exhausted'
    return 'none'


def is_rate_limit_429_error(error_text: str = "", content: str = "") -> bool:
    """判断错误是否属于可换号重试的瞬时 429/频率/并发限流。"""
    return classify_account_error(error_text, content) == 'rate_limit'


def parse_reset_timestamp(text: str, *, now: float | None = None) -> float | None:
    """解析额度重置时间，结果限制在 30 秒到最长冷却窗口之间。"""
    base = float(now) if now is not None else time.time()
    raw = str(text or '')
    if not raw.strip():
        return None

    def _clamp(ts: float | None) -> float | None:
        if ts is None or not math.isfinite(ts):
            return None
        if ts < base + 30.0 or ts > base + MAX_COOLDOWN_SEC:
            return None
        return float(ts)

    match = _RELATIVE_RESET_RE.search(raw)
    if match:
        seconds = 0.0
        hit = False
        for amount, unit in _UNIT_CHUNK_RE.findall(match.group(1)):
            factor = _UNIT_SECONDS.get(unit.lower())
            if factor is None:
                continue
            seconds += float(amount) * factor
            hit = True
        if hit:
            return _clamp(base + seconds)

    def _tz_suffix_after(pos: int) -> str | None:
        """读取时间串之后的时区后缀，并规范化为 ±HH:MM。"""
        match = _TZ_SUFFIX_RE.match(raw, pos)
        if match is None:
            return None
        hours = int(match.group(2))
        minutes = int(match.group(3) or 0)
        if hours > 23 or minutes > 59:
            return None
        sign = '+' if match.group(1) == '+' else '-'
        return f'{sign}{hours:02d}:{minutes:02d}'

    for iso_match in _ISO_RE.finditer(raw):
        token = iso_match.group(0)
        candidate = token.strip().replace('T', ' ').replace('Z', '+00:00')
        # 时间串本身没带时区时，尝试读取紧随其后的 UTC+8 / GMT+8 / +0800 等后缀，
        # 规范化成 ±HH:MM 后再交给 fromisoformat。
        if not _HAS_TZ_RE.search(candidate):
            suffix = _tz_suffix_after(iso_match.end())
            if suffix is not None:
                candidate = f'{candidate}{suffix}'
        try:
            parsed = _dt.datetime.fromisoformat(candidate)
        except ValueError:
            continue
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=_dt.timezone.utc)
        return _clamp(parsed.timestamp())
    return None


def _prune_entries(entries: dict[str, dict[str, Any]], now: float) -> dict[str, dict[str, Any]]:
    """丢掉已经到期的冷却项。"""
    cleaned: dict[str, dict[str, Any]] = {}
    for key, entry in entries.items():
        if not isinstance(entry, dict):
            continue
        until = _safe_float(entry.get('until'))
        if until is None or until <= now:
            continue
        cleaned[str(key)] = dict(entry)
    return cleaned


def _load_persisted(db) -> dict[str, dict[str, Any]]:
    """读取持久化冷却表；有 db 时 SQLite settings 是唯一真相源。"""
    if db is None:
        return {}
    try:
        raw = db.get_setting(EXHAUSTED_SETTING_KEY)
    except Exception:
        return {}
    if not isinstance(raw, dict):
        return {}
    return {str(key): dict(val) for key, val in raw.items() if isinstance(val, dict)}


def _mutate_settings(db, keys, mutator):
    """原子更新 settings JSON；兼容测试中的简易 db 替身。"""
    if db is None or getattr(db, 'read_only', False):
        return None
    atomic = getattr(db, 'mutate_settings_json', None)
    if callable(atomic):
        try:
            return atomic(keys, mutator)
        except Exception:
            return None
    # 简化 db 替身没有原子辅助方法时，至少在同一进程锁内完成读改写。
    try:
        lock = getattr(db, '_lock', None)
        if lock is None:
            return None
        from contextlib import nullcontext
        with (lock if hasattr(lock, '__enter__') else nullcontext()):
            values = {key: db.get_setting(key) for key in keys}
            result = mutator(values)
            for key in keys:
                db.set_setting(key, values[key])
            return result
    except Exception:
        return None


def _current_identity_fp(db, engine: str, account_id: str) -> str:
    canonical = 'workbuddy' if is_workbuddy_engine(engine) else str(engine or '')
    try:
        kind, digest = ea.account_identity(db, canonical, account_id)
    except Exception:
        return ''
    return f'{kind}:{digest}' if kind and digest else ''


def _baseline_set(values, engine: str, account_id: str, fp: str) -> None:
    canonical = 'workbuddy' if is_workbuddy_engine(engine) else engine
    baselines = values.get(IDENTITY_FP_SETTING_KEY)
    if not isinstance(baselines, dict):
        baselines = {}
        values[IDENTITY_FP_SETTING_KEY] = baselines
    group = baselines.get(canonical)
    if not isinstance(group, dict):
        group = {}
        baselines[canonical] = group
    if fp:
        group[str(account_id)] = fp
    else:
        group.pop(str(account_id), None)
    if not group:
        baselines.pop(canonical, None)


def _baseline_get(values, engine: str, account_id: str) -> str:
    canonical = 'workbuddy' if is_workbuddy_engine(engine) else engine
    raw = values.get(IDENTITY_FP_SETTING_KEY)
    group = raw.get(canonical) if isinstance(raw, dict) else None
    value = group.get(str(account_id)) if isinstance(group, dict) else None
    return str(value) if isinstance(value, str) else ''


def _entry_slot(key: str, entry: dict) -> tuple[str, str]:
    engine = str(entry.get('engine') or '')
    account = str(entry.get('account_id') or '')
    if (not engine or not account) and isinstance(key, str):
        parts = key.split(':', 2)
        if len(parts) == 3:
            engine = engine or parts[0]
            account = account or parts[1]
    return engine, account


def _alias_engines(engine: str) -> tuple[str, ...]:
    return ('workbuddy', 'workbuddy_intl') if is_workbuddy_engine(engine) else (engine,)


def _remove_entries(values: dict, engine: str, account_id: str,
                    model: str | None = None) -> int:
    entries = values.get(EXHAUSTED_SETTING_KEY)
    if not isinstance(entries, dict):
        return 0
    aliases = _alias_engines(engine)
    target = f'{model_bucket(engine, model or '')}' if model is not None else None
    removed = 0
    for key, entry in list(entries.items()):
        if not isinstance(entry, dict):
            continue
        slot_engine, slot_account = _entry_slot(str(key), entry)
        if slot_engine not in aliases or slot_account != str(account_id):
            continue
        bucket = str(entry.get('bucket') or model_bucket(slot_engine, str(entry.get('model') or '')))
        if target is not None and bucket != target:
            continue
        entries.pop(key, None)
        removed += 1
    return removed


def _clear_memory(engine: str, account_id: str, model: str | None = None) -> None:
    aliases = _alias_engines(engine)
    target = model_bucket(engine, model or '') if model is not None else None
    for key in list(_MEM_EXHAUSTED):
        parts = str(key).split(':', 2)
        if len(parts) != 3 or parts[0] not in aliases or parts[1] != str(account_id):
            continue
        if target is not None and parts[2] != target:
            continue
        _MEM_EXHAUSTED.pop(key, None)


def _merged_entries(db, now: float) -> dict[str, dict[str, Any]]:
    """有 db 时只读 SQLite；无 db 时才使用进程内表。"""
    source = _load_persisted(db) if db is not None else dict(_MEM_EXHAUSTED)
    return _prune_entries(source, now)


def mark_account_exhausted(
    db,
    engine: str,
    account_id: str,
    model: str = '',
    *,
    reset_at: float | None = None,
    reason: str = '',
    now: float | None = None,
    kind: str = 'exhausted',
    cooldown_sec: float | None = None,
) -> dict[str, Any]:
    """按引擎策略记录模型桶冷却；rate_limit 使用短冷却并夹取安全窗口。"""
    base = float(now) if now is not None else time.time()
    kind_value = 'rate_limit' if str(kind or '') == 'rate_limit' else 'exhausted'
    policy = get_engine_cooldown_policy(engine)
    reason_text = str(reason or '')
    bucket = model_bucket(engine, model)

    # 站点级或错误特征级的全账号桶由策略声明，避免各引擎在写入路径分叉。
    wb_site = ''
    if is_workbuddy_engine(engine):
        try:
            wb_site = _workbuddy_native_site(db, account_id) or workbuddy_engine_site(engine)
        except Exception:
            wb_site = workbuddy_engine_site(engine)
    account_wide_sites = policy.get('account_wide_sites') or ()
    account_wide_error_re = policy.get('account_wide_error_re')
    account_wide = bool(
        (account_wide_sites and wb_site in account_wide_sites)
        or (account_wide_error_re is not None and account_wide_error_re.search(reason_text))
    )
    if account_wide:
        bucket = str(policy.get('account_wide_bucket') or 'all').replace(':', '_') or 'all'
        if (reset_at is None and policy.get('parse_account_wide_reset')
                and policy.get('trust_upstream_reset', True)):
            reset_at = parse_reset_timestamp(reason_text, now=base)

    trust_upstream_reset = bool(policy.get('trust_upstream_reset', True))
    until = _safe_float(reset_at) if trust_upstream_reset else None
    if kind_value == 'rate_limit':
        default_sec = _safe_float(policy.get('default_rate_limit_cooldown_seconds'))
        if default_sec is None:
            default_sec = DEFAULT_RATE_LIMIT_COOLDOWN_SEC
        min_sec = _safe_float(policy.get('min_rate_limit_cooldown_seconds'))
        if min_sec is None:
            min_sec = MIN_RATE_LIMIT_COOLDOWN_SEC
        max_sec = _safe_float(policy.get('max_rate_limit_cooldown_seconds'))
        if max_sec is None:
            max_sec = MAX_RATE_LIMIT_COOLDOWN_SEC
        if until is None and cooldown_sec is None and trust_upstream_reset:
            until = parse_reset_timestamp(reason_text, now=base)
        if cooldown_sec is not None:
            secs = _safe_float(cooldown_sec)
            if secs is not None:
                until = base + max(min_sec, min(max_sec, secs))
        if until is None or until <= base:
            until = base + default_sec
        else:
            until = max(base + min_sec, min(base + max_sec, until))
    else:
        default_sec = _safe_float(policy.get('default_cooldown_seconds'))
        if default_sec is None:
            default_sec = DEFAULT_COOLDOWN_SEC
        max_sec = _safe_float(policy.get('max_cooldown_seconds'))
        if max_sec is None:
            max_sec = MAX_COOLDOWN_SEC
        if until is None or until <= base:
            if cooldown_sec is not None:
                secs = _safe_float(cooldown_sec)
                if secs is not None and secs > 0:
                    until = base + secs
        if until is None or until <= base:
            until = base + default_sec
        until = min(until, base + max_sec)

    key = f'{engine}:{account_id}:{bucket}'
    identity = _current_identity_fp(db, engine, account_id)
    entry = {
        'engine': engine,
        'account_id': account_id,
        'model': str(model or ''),
        'bucket': bucket,
        'until': until,
        'marked_at': base,
        'reason': reason_text[:300],
        'kind': kind_value,
        'identity_fp': identity,
    }
    if db is None:
        _MEM_EXHAUSTED[key] = entry
    else:
        def _write(values):
            entries = values.get(EXHAUSTED_SETTING_KEY)
            if not isinstance(entries, dict):
                entries = {}
                values[EXHAUSTED_SETTING_KEY] = entries
            entries[key] = entry
            if identity:
                _baseline_set(values, engine, account_id, identity)
        _mutate_settings(db, (EXHAUSTED_SETTING_KEY, IDENTITY_FP_SETTING_KEY), _write)
        # db 模式顺手清除本进程历史内存残留，绝不写回或覆盖 DB。
        _MEM_EXHAUSTED.pop(key, None)
    return dict(entry)


def record_cooldown_and_notify(
    db,
    engine: str,
    account: str,
    model: str = '',
    *,
    reset_at: float | None = None,
    reason: str = '',
    broadcaster=None,
    now: float | None = None,
    kind: str = 'exhausted',
    cooldown_sec: float | None = None,
    notify: bool = True,
) -> dict[str, Any]:
    """统一冷却落库入口；可选广播 usage_updated，广播失败绝不阻塞主流程。"""
    entry = mark_account_exhausted(
        db,
        engine,
        account,
        model,
        reset_at=reset_at,
        reason=reason,
        now=now,
        kind=kind,
        cooldown_sec=cooldown_sec,
    )
    if notify and callable(broadcaster):
        payload = {
            'type': 'usage_updated',
            'engine': str(engine or ''),
            'account': str(account or ''),
            'model': str(model or ''),
            'cooldowns_changed': True,
        }
        try:
            broadcaster(payload)
        except Exception:
            pass
    return entry


def mark_account_rate_limited(
    db,
    engine: str,
    account_id: str,
    model: str = '',
    *,
    reason: str = '',
    retry_after_sec: float | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """记录瞬时 429/频率/并发限流的短冷却（默认 45 秒，夹取 15~120 秒）。"""
    return mark_account_exhausted(
        db,
        engine,
        account_id,
        model,
        reason=reason,
        now=now,
        kind='rate_limit',
        cooldown_sec=retry_after_sec,
    )


def get_account_cooldown(
    db,
    engine: str,
    account_id: str,
    model: str = '',
    *,
    now: float | None = None,
) -> dict[str, Any] | None:
    """取该账号当前仍生效的冷却项，精确桶优先于通用桶。"""
    base = float(now) if now is not None else time.time()
    if db is not None:
        # 仅当前账号有活跃桶时才做轻量存在性/身份核对，避免普通查询产生额外读。
        bucket_names = _cooldown_bucket_candidates(engine, model)
        if any(_entry_slot(key, entry) == (engine, account_id) and
               (_safe_float(entry.get('until')) or 0.0) > base and
               str(entry.get('bucket') or '') in bucket_names
               for key, entry in _load_persisted(db).items() if isinstance(entry, dict)):
            reconcile_account_cooldowns(db, engine=engine, account_id=account_id, active_only=True)
    entries = _merged_entries(db, base)
    candidates: list[dict[str, Any]] = []
    for name in _cooldown_bucket_candidates(engine, model):
        entry = entries.get(f'{engine}:{account_id}:{name}')
        if entry is None:
            continue
        if _safe_float(entry.get('until')) is None or float(entry['until']) <= base:
            continue
        candidates.append(entry)
    if not candidates:
        return None
    chosen = max(candidates, key=lambda row: (
        _safe_float(row.get('marked_at')) or 0.0,
        _safe_float(row.get('until')) or 0.0,
    ))
    result = dict(chosen)
    # 兼容历史冷却条目：未记录 kind 时默认视为额度耗尽。
    if not result.get('kind'):
        result['kind'] = 'exhausted'
    return result


def list_active_cooldowns(
    db,
    *,
    engine: str | None = None,
    account_id: str | None = None,
) -> list[dict[str, Any]]:
    """只读列出未过期的账号冷却项，并透出 UTC+8 时间与 429 判定。"""
    now = time.time()
    if db is not None:
        reconcile_account_cooldowns(db, engine=engine, account_id=account_id, active_only=True)
    tz8 = _dt.timezone(_dt.timedelta(hours=8))
    engine_filter = str(engine).strip() if engine is not None else None
    account_filter = str(account_id) if account_id is not None else None
    entries = _merged_entries(db, now)
    name_cache: dict[tuple[str, str], str] = {}

    def _account_name(eng: str, aid: str) -> str:
        cache_key = (eng, aid)
        if cache_key in name_cache:
            return name_cache[cache_key]
        label = ''
        if db is not None:
            try:
                for row in ea.accounts(db, eng).get('items') or []:
                    if isinstance(row, dict) and str(row.get('id') or '') == aid:
                        label = str(row.get('name') or aid)
                        break
            except Exception:
                label = ''
            if not label and is_workbuddy_engine(eng):
                try:
                    for row in ea.all_workbuddy_accounts(db).get('items') or []:
                        if isinstance(row, dict) and str(row.get('id') or '') == aid:
                            label = str(row.get('name') or aid)
                            break
                except Exception:
                    label = ''
        if not label:
            label = '默认账号' if aid == ea.DEFAULT else aid
        name_cache[cache_key] = label
        return label

    def _cn_time(ts: float) -> str:
        try:
            return _dt.datetime.fromtimestamp(ts, tz8).strftime('%Y-%m-%d %H:%M:%S')
        except (ValueError, OverflowError, OSError):
            return ''

    out: list[dict[str, Any]] = []
    for key, entry in entries.items():
        if not isinstance(entry, dict):
            continue
        until = _safe_float(entry.get('until'))
        if until is None or until <= now:
            continue
        raw_engine = str(entry.get('engine') or '')
        raw_account = str(entry.get('account_id') or '')
        if (not raw_engine or not raw_account) and isinstance(key, str):
            parts = key.split(':', 2)
            if len(parts) == 3:
                raw_engine = raw_engine or parts[0]
                raw_account = raw_account or parts[1]
        mapped_engine = raw_engine
        if is_workbuddy_engine(raw_engine):
            site = ''
            try:
                site = _workbuddy_native_site(db, raw_account)
            except Exception:
                site = ''
            if site not in ('China', 'International'):
                site = workbuddy_engine_site(raw_engine) or 'China'
            mapped_engine = 'workbuddy_intl' if site == 'International' else 'workbuddy'
        if engine_filter is not None and mapped_engine != engine_filter:
            continue
        if account_filter is not None and raw_account != account_filter:
            continue
        model = str(entry.get('model') or '')
        bucket = str(entry.get('bucket') or model_bucket(mapped_engine, model))
        marked_at = _safe_float(entry.get('marked_at'))
        if marked_at is None:
            marked_at = 0.0
        reason = str(entry.get('reason') or '')
        try:
            until_iso = _dt.datetime.fromtimestamp(until, _dt.timezone.utc).isoformat().replace('+00:00', 'Z')
        except (ValueError, OverflowError, OSError):
            until_iso = ''
        out.append({
            'engine': mapped_engine,
            'account_id': raw_account,
            'account_name': _account_name(mapped_engine, raw_account),
            'model': model,
            'bucket': bucket,
            'until': until,
            'until_iso': until_iso,
            'until_cn': _cn_time(until),
            'remaining_sec': int(math.ceil(max(0.0, until - now))),
            'marked_at': marked_at,
            'marked_at_cn': _cn_time(marked_at),
            'reason': reason,
            'kind': str(entry.get('kind') or 'exhausted'),
            'is_429': bool(_COOLDOWN_429_RE.search(reason)),
        })
    out.sort(key=lambda item: (item['engine'], item['account_id'], item['bucket'], item['model']))
    return out


def clear_account_cooldown(db, engine: str, account_id: str, model: str | None = None,
                         *, clear_identity_baseline: bool = False) -> None:
    """清除该账号全部模型桶；WorkBuddy 双引擎别名同时清理。"""
    if db is None:
        _clear_memory(engine, account_id, model)
        return
    def _clear(values):
        _remove_entries(values, engine, account_id, model)
        if clear_identity_baseline and model is None:
            _baseline_set(values, engine, account_id, '')
    _mutate_settings(db, (EXHAUSTED_SETTING_KEY, IDENTITY_FP_SETTING_KEY), _clear)
    _clear_memory(engine, account_id, model)


def _cooldown_account_state(db, engine: str, account_id: str) -> tuple[bool, bool, str, bool]:
    """返回 (索引是否已知, 账号是否存在, 当前身份摘要)。

    没有索引且账号列表为空的临时 DB / mock 场景保持未知，不能把直接 mock 的
    account_id 当孤儿清除；真实索引中存在该引擎时，空列表才表示已删除。
    """
    canonical = 'workbuddy' if is_workbuddy_engine(engine) else engine
    raw = db.get_setting(ea.INDEX) if db is not None else None
    raw_engines = raw if isinstance(raw, dict) else {}
    known = canonical in raw_engines
    exists = False
    try:
        group = (ea.all_workbuddy_accounts(db) if is_workbuddy_engine(canonical)
                 else ea.accounts(db, canonical))
        rows = group.get('items') or []
        exists = any(isinstance(row, dict) and str(row.get('id') or '') == account_id for row in rows)
        known = known or bool(rows)
    except Exception:
        pass
    if not exists:
        return known, False, '', False
    fp = _current_identity_fp(db, engine, account_id)
    ready = bool(fp)
    if not ready:
        try:
            ready = is_account_ready(db, canonical, account_id)
        except Exception:
            ready = False
    return known, True, fp, ready


def reconcile_account_cooldowns(db, engine: str | None = None, account_id: str | None = None,
                                active_only: bool = False) -> dict:
    """核对槽位身份与存在性，清理换号/退出/删除留下的旧冷却。

    全局模式只遍历冷却槽位；显式单账号核对即使没有冷却记录也建立身份基线。
    active_only 不扫描无冷却账号；身份变化更新基线，同号刷新凭据保留真实长周期
    exhausted 记录。
    """
    empty = {'cleared': 0, 'affected_accounts': [], 'baselines_updated': 0}
    if db is None:
        return empty
    now = time.time()
    engine_filter = str(engine).strip() if engine is not None else None
    account_filter = str(account_id) if account_id is not None else None
    slots: dict[tuple[str, str], list[tuple[str, str, float]]] = {}
    for key, entry in _load_persisted(db).items():
        if not isinstance(entry, dict):
            continue
        until = _safe_float(entry.get('until')) or 0.0
        if active_only and until <= now:
            continue
        slot_engine, slot_account = _entry_slot(key, entry)
        if engine_filter and slot_engine not in _alias_engines(engine_filter):
            continue
        if account_filter is not None and slot_account != account_filter:
            continue
        fp = str(entry.get('identity_fp') or '')
        slots.setdefault((slot_engine, slot_account), []).append((str(key), fp, until))
    # 终端登录退出等显式单账号核对需要在零冷却历史时也建立基线，避免第一次
    # 换号因没有可比对指纹而漏清；全局/active_only 轻量查询仍只遍历冷却槽位。
    if engine_filter and account_filter is not None and not active_only:
        slots.setdefault((engine_filter, account_filter), [])
    affected: set[tuple[str, str]] = set()
    decisions: list[dict] = []
    baseline_updates = 0
    # 同一 WorkBuddy 账号两个别名只检查一次，避免重复读凭据。
    checked: dict[tuple[str, str], tuple[bool, bool, str, bool]] = {}
    for (slot_engine, slot_account), rows in slots.items():
        state_key = (('workbuddy' if is_workbuddy_engine(slot_engine) else slot_engine), slot_account)
        if state_key not in checked:
            checked[state_key] = _cooldown_account_state(db, state_key[0], slot_account)
        known, exists, current_fp, ready = checked[state_key]
        # 未知索引（纯内存/mock 测试）不做破坏性自愈。
        if not known:
            continue
        baselines = db.get_setting(IDENTITY_FP_SETTING_KEY)
        prev_fp = _baseline_get({IDENTITY_FP_SETTING_KEY: baselines}, slot_engine, slot_account)
        entry_fps = {fp for _key, fp, _until in rows if fp}
        orphan = not exists
        no_credentials = exists and not ready
        changed = bool(current_fp and ((prev_fp and prev_fp != current_fp) or
                                      (entry_fps and entry_fps != {current_fp})))
        if orphan or no_credentials or changed:
            decisions.append({'engine': slot_engine, 'account_id': slot_account,
                              'reason': 'orphan' if orphan else ('no_credentials' if no_credentials else 'identity_changed'),
                              'expected_baseline': prev_fp})
            affected.add(state_key)
        elif current_fp and not prev_fp:
            decisions.append({'engine': slot_engine, 'account_id': slot_account,
                              'reason': 'baseline', 'expected_baseline': prev_fp})
            baseline_updates += 1
    if not decisions:
        return empty
    def _apply(values):
        cleared = 0
        updated = 0
        touched: set[tuple[str, str]] = set()
        for decision in decisions:
            slot_engine = decision['engine']
            slot_account = decision['account_id']
            # 若另一槽已修改基线，则不覆盖其更新；已清理的空槽自然幂等。
            if _baseline_get(values, slot_engine, slot_account) != decision['expected_baseline']:
                continue
            if decision['reason'] == 'baseline':
                fp = _current_identity_fp(db, slot_engine, slot_account)
                if fp:
                    _baseline_set(values, slot_engine, slot_account, fp)
                    updated += 1
                continue
            count = _remove_entries(values, slot_engine, slot_account)
            cleared += count
            touched.add(('workbuddy' if is_workbuddy_engine(slot_engine) else slot_engine, slot_account))
            if decision['reason'] == 'identity_changed':
                fp = _current_identity_fp(db, slot_engine, slot_account)
                if fp:
                    _baseline_set(values, slot_engine, slot_account, fp)
                    updated += 1
            else:
                _baseline_set(values, slot_engine, slot_account, '')
        for eng, aid in touched:
            _clear_memory(eng, aid)
        return {'cleared': cleared, 'affected_accounts': [f'{e}:{a}' for e, a in sorted(touched)],
                'baselines_updated': updated}
    result = _mutate_settings(db, (EXHAUSTED_SETTING_KEY, IDENTITY_FP_SETTING_KEY), _apply)
    if result is None:
        return empty
    if result['cleared']:
        result['affected_accounts'] = sorted(set(result['affected_accounts']) | {f'{e}:{a}' for e, a in affected})
    return result


def is_account_ready(db, engine: str, account_id: str) -> bool:
    """判断账号是否具备可用凭据：渠道绑定或对应引擎的本地登录态。"""
    if engine not in ENGINE_SPECS:
        return False
    engine_bindings = gb.bindings(db).get(engine, {}) if db else {}
    if engine_bindings.get(account_id):
        return True
    if engine == 'glm':
        with ea.bound(db, 'glm', account_id):
            if cp.get_glm_config(db, include_secret=False).get('has_key'):
                return True
    try:
        target_home = ea.home(engine, account_id, HOME_DIR)
    except Exception:
        return False
    if engine == 'kimi':
        with ea.bound(db, 'kimi', account_id):
            return bool(usage_core.inspect_kimi_local_auth(target_home, db).get('logged_in'))
    if is_workbuddy_engine(engine):
        return bool(usage_core.inspect_workbuddy_local_auth(target_home).get('logged_in'))
    if engine == 'muse':
        return bool(usage_core.inspect_muse_local_auth(target_home).get('logged_in'))
    if engine == 'deepseek':
        # DeepSeek 独立槽位凭据位于 <home>/.dsh，由 usage_core 委托 dsh 状态模块判断。
        return bool(usage_core.has_local_auth(target_home, engine))
    return bool(usage_core.has_local_auth(target_home, engine))


def _fallback_raw_model(model: str) -> str:
    """去掉常见的网关模型前缀，作为解析失败时的兜底。"""
    return str(model or '').removeprefix('tailai_gateway/').removeprefix('tailai-gateway/')


def _workbuddy_native_models(target_home: Path, binary: str, site: str) -> set[str]:
    """读取 WorkBuddy 原生模型目录，优先本地缓存，其次按站点读取 CLI 包目录。"""
    cached = workbuddy_models.catalog(target_home, binary)
    models = {str(row.get('id') or '').strip() for row in cached if isinstance(row, dict)}
    models.discard('')
    if models:
        return models
    package_dir = Path(binary).resolve().parent.parent
    # 中国站优先使用内部目录，缺失时回退到公共目录；国际站只使用公共目录。
    names = ('product.internal.json', 'product.json') if site == 'China' else ('product.json',)
    for name in names:
        payload = workbuddy_models.read_json(package_dir / name)
        rows = payload.get('models') if isinstance(payload, dict) else None
        models = {str(row.get('id') or '').strip() for row in rows if isinstance(row, dict)} if isinstance(rows, list) else set()
        models.discard('')
        if models:
            return models
    return set()


def _workbuddy_bound(db, account_id: str) -> bool:
    """判断 WorkBuddy 账号是否存在网关渠道绑定。"""
    try:
        return bool((gb.bindings(db) or {}).get('workbuddy', {}).get(account_id))
    except Exception:
        return False


def _billing_field_map(row: dict[str, Any]) -> dict[str, Any]:
    """把元数据字段名归一为大小写/下划线无关的紧凑键。"""
    return {
        re.sub(r'[^a-z0-9]+', '', str(key or '').lower()): value
        for key, value in row.items()
    }


def _billing_flag(value: Any) -> bool:
    if value is True:
        return True
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value == 1
    if isinstance(value, str):
        return value.strip().lower() in ('1', 'true', 'yes', '是')
    return False


def _catalog_row_matches_model(row: dict[str, Any], model: str) -> bool:
    fields = _billing_field_map(row)
    target = _model_id_variants(model)
    for key in ('id', 'model', 'modelid', 'name'):
        value = fields.get(key)
        if value is not None and target & _model_id_variants(value):
            return True
    return False


def _find_catalog_model_row(catalog: Any, engine: str, model: str) -> dict[str, Any] | None:
    """从可信目录的常见容器结构中查找模型元数据行。"""
    if isinstance(catalog, list):
        return next((row for row in catalog if isinstance(row, dict)
                     and _catalog_row_matches_model(row, model)), None)
    if not isinstance(catalog, dict) or not catalog:
        return None

    fields = _billing_field_map(catalog)
    has_identity = any(key in fields for key in ('id', 'model', 'modelid', 'name'))
    has_billing = any(key in fields for key in (
        'billingmode', 'zerorate', 'rate', 'multiplier', 'credits', 'credit',
        'creditsperrequest', 'creditperrequest', 'creditrate', 'discount', 'free',
    ))
    # resolver 可直接返回单行元数据；有 id 时必须与目标模型匹配。
    if (has_billing and (not has_identity or _catalog_row_matches_model(catalog, model))
            and not any(isinstance(value, (dict, list)) for value in catalog.values())):
        return catalog

    models = catalog.get('models')
    if isinstance(models, dict):
        engine_rows = models.get(engine)
        if isinstance(engine_rows, (dict, list)):
            return _find_catalog_model_row(engine_rows, engine, model)
    if models is not None:
        return _find_catalog_model_row(models, engine, model)

    engine_rows = catalog.get(engine)
    if isinstance(engine_rows, (dict, list)):
        return _find_catalog_model_row(engine_rows, engine, model)

    target = _model_id_variants(model)
    for key, row in catalog.items():
        if isinstance(row, dict) and target & _model_id_variants(key):
            return row
    return None


def _billing_policy_from_row(
    engine: str,
    model: str,
    row: dict[str, Any] | None,
    *,
    source: str,
) -> dict[str, Any]:
    """把可信模型元数据规范为统一计费策略；缺失信息一律按未知处理。"""
    policy: dict[str, Any] = {
        'engine': engine,
        'model': model,
        'billing_mode': 'unknown',
        'zero_rate': False,
        'rate': None,
        'source': source,
    }
    if not isinstance(row, dict):
        return policy
    fields = _billing_field_map(row)
    mode = str(fields.get('billingmode') or '').strip().lower().replace('-', '_').replace(' ', '_')
    if mode in ('free', 'zero_rate') or _billing_flag(fields.get('zerorate')):
        return {**policy, 'billing_mode': 'free', 'zero_rate': True, 'rate': 0.0}

    # 复用 WorkBuddy 目录的倍率解析规则，统一支持 x0、0 credits、数值与 free 标记。
    rate = workbuddy_models._rate_from_row(row)
    if rate is not None:
        zero_rate = abs(float(rate)) < 1e-9
        return {
            **policy,
            'billing_mode': 'free' if zero_rate else 'credits',
            'zero_rate': zero_rate,
            'rate': float(rate),
        }
    return policy


def _billing_policy_from_catalog(
    engine: str,
    model: str,
    catalog: Any,
    *,
    source: str,
) -> dict[str, Any]:
    row = _find_catalog_model_row(catalog, engine, model)
    return _billing_policy_from_row(engine, model, row, source=source)


def register_model_billing_catalog_source(engine: str, resolver) -> None:
    """注册服务端可信模型目录解析器；普通用户输入/设置不能进入该注册表。"""
    if not callable(resolver):
        raise TypeError('model billing catalog resolver must be callable')
    MODEL_BILLING_CATALOG_SOURCES[str(engine or '').strip().lower()] = resolver


def get_model_billing_policy(
    engine: str,
    model: str,
    *,
    db=None,
    account_id: str = '',
    catalog: Any = None,
) -> dict[str, Any]:
    """解析可信模型目录中的计费策略，默认接入 WorkBuddy 原生 0x 目录。

    catalog 参数与注册表 resolver 都只能由服务端可信代码提供；本函数不会读取用户
    可编辑的发现模型列表或设置。目录缺失、字段缺失或解析异常均返回 unknown/False。
    """
    engine_key = str(engine or '').strip().lower()
    model_name = str(model or '').strip()
    unknown = _billing_policy_from_row(engine_key, model_name, None, source='none')
    if not model_name:
        return unknown

    if catalog is not None:
        try:
            return _billing_policy_from_catalog(
                engine_key, model_name, catalog, source='provided',
            )
        except Exception:
            return unknown

    resolver = MODEL_BILLING_CATALOG_SOURCES.get(engine_key)
    if callable(resolver):
        try:
            trusted_catalog = resolver(
                db=db, engine=engine_key, account_id=str(account_id or ''), model=model_name,
            )
            return _billing_policy_from_catalog(
                engine_key, model_name, trusted_catalog, source=f'registry:{engine_key}',
            )
        except Exception:
            return unknown

    if not is_workbuddy_engine(engine_key):
        return unknown
    account = str(account_id or '')
    if not account or _workbuddy_bound(db, account):
        return unknown
    try:
        target_home = Path(ea.home(engine_key, account, HOME_DIR))
        binary = str(ENGINE_SPECS[engine_key]['binary'] or '')
        site = _workbuddy_native_site(db, account) or workbuddy_engine_site(engine_key)
        rate = workbuddy_models.model_rate(target_home, binary, model_name, site=site)
        if rate is None:
            return unknown
        zero_rate = abs(float(rate)) < 1e-9
        return {
            **unknown,
            'billing_mode': 'free' if zero_rate else 'credits',
            'zero_rate': zero_rate,
            'rate': float(rate),
            'source': 'workbuddy-native',
        }
    except Exception:
        return unknown


def is_catalog_zero_rate_model(
    engine: str,
    model: str,
    catalog: Any = None,
    *,
    db=None,
    account_id: str = '',
) -> bool:
    """判断可信目录是否把模型显式标为 zero_rate/free 或 0 倍率。"""
    if catalog is None:
        return bool(get_model_billing_policy(
            engine, model, db=db, account_id=account_id,
        ).get('zero_rate'))
    try:
        return bool(_billing_policy_from_catalog(
            str(engine or '').strip().lower(), str(model or '').strip(), catalog,
            source='provided',
        ).get('zero_rate'))
    except Exception:
        return False


def is_zero_rate_model(db, engine: str, account_id: str, model: str = '', *, catalog: Any = None) -> bool:
    """判断指定账号下的模型是否为可信目录中的 0x 限免模型。"""
    try:
        if is_workbuddy_engine(engine) and _workbuddy_bound(db, account_id):
            return False
        return is_catalog_zero_rate_model(
            engine, model, catalog, db=db, account_id=account_id,
        )
    except Exception:
        return False


def _workbuddy_legacy_unknown_group(db, items: list[dict[str, Any]]) -> bool:
    """判断是否为无站点元数据的历史单站 WorkBuddy 账号组（含默认槽位且全未知、无网关绑定）。"""
    try:
        has_default = any(str((row or {}).get('id') or '') == ea.DEFAULT for row in items)
        if not has_default:
            return False
        for row in items:
            account_id = str((row or {}).get('id') or '')
            if not account_id:
                continue
            if _workbuddy_bound(db, account_id):
                return False
            if _workbuddy_native_site(db, account_id) in ('China', 'International'):
                return False
        return True
    except Exception:
        return False


def _workbuddy_native_site(db, account_id: str) -> str:
    """返回 WorkBuddy 账号原生站点：优先槽位显式记录，其次本地授权识别。"""
    try:
        raw = ea.raw_registry(db).get('workbuddy') if db is not None else None
        if isinstance(raw, dict):
            for row in raw.get('items') or []:
                if isinstance(row, dict) and str(row.get('id') or '') == str(account_id):
                    row_site = row.get('site')
                    if row_site in ('China', 'International'):
                        return str(row_site)
                    break
    except Exception:
        pass
    # 网关绑定账号没有原生站点时保持未知，避免误用残留本地授权。
    if _workbuddy_bound(db, account_id):
        return ''
    try:
        site = ea.account_site(db, 'workbuddy', account_id)
        if site in ('China', 'International'):
            return site
    except Exception:
        pass
    try:
        target_home = ea.home('workbuddy', account_id, HOME_DIR)
        auth = usage_core.inspect_workbuddy_local_auth(target_home)
    except Exception:
        return ''
    return str(auth.get('site') or '') if auth.get('logged_in') is True else ''


def _native_models_from_raw(raw: Any, *, filter_placeholder: bool = False, now: float | None = None) -> set[str] | None:
    """解析已发现模型缓存，兼容列表与带时间戳的对象形态，空或过期返回 None。"""
    if raw is None:
        return None
    items: Any = raw
    if isinstance(raw, dict):
        base = float(now) if now is not None else time.time()
        # 缓存若自带时间戳，明显过期时视为不可信，交由调用方 fail-open。
        ts = None
        for key in ('updated_at', 'observed_at', 'queried_at', 'discovered_at', 'fetched_at', 'timestamp', 'ts'):
            value = raw.get(key)
            if value is None:
                continue
            ts = _safe_float(value)
            if ts is None and isinstance(value, str) and value.strip():
                try:
                    parsed = _dt.datetime.fromisoformat(value.strip().replace('Z', '+00:00'))
                    if parsed.tzinfo is None:
                        parsed = parsed.replace(tzinfo=_dt.timezone.utc)
                    ts = parsed.timestamp()
                except ValueError:
                    ts = None
            if ts is not None:
                break
        if ts is not None and base - ts > _NATIVE_MODEL_CACHE_MAX_AGE_SEC:
            return None
        items = None
        for key in ('models', 'items', 'data', 'ids'):
            if isinstance(raw.get(key), (list, tuple)):
                items = raw.get(key)
                break
        if items is None:
            return None
    if not isinstance(items, (list, tuple)):
        return None
    models: set[str] = set()
    for item in items:
        raw_id = item.get('id') if isinstance(item, dict) else item
        if not isinstance(raw_id, str):
            continue
        model_id = raw_id.strip()
        if not model_id:
            continue
        if filter_placeholder and model_id.lower().startswith('model_placeholder_'):
            continue
        models.add(model_id)
    return models or None


def _read_discovered_cache(db, key: str) -> Any:
    """安全读取模型发现缓存，读取失败或键缺失返回 None。"""
    if db is None:
        return None
    try:
        return db.get_setting(key)
    except Exception:
        return None


def _native_account_models(db, engine: str, account_id: str) -> set[str] | None:
    """读取候选账号的原生模型目录；缺失或异常返回 None 供上层 fail-open。"""
    eng = str(engine or '').strip().lower()
    try:
        if is_workbuddy_engine(eng):
            target_home = ea.home(eng, account_id, HOME_DIR)
            auth = usage_core.inspect_workbuddy_local_auth(target_home)
            if auth.get('logged_in') is not True:
                return None
            site = str(auth.get('site') or workbuddy_engine_site(eng))
            models = _workbuddy_native_models(target_home, ENGINE_SPECS[eng]['binary'], site)
            return models or None
        if eng == 'agy':
            # 优先读取候选账号自身作用域缓存，缺失或过期时再回退全局缓存。
            keys: list[str] = []
            for key in (ea.scoped('agy_last_discovered_models', account_id), 'agy_last_discovered_models'):
                if key not in keys:
                    keys.append(key)
            for key in keys:
                models = _native_models_from_raw(
                    _read_discovered_cache(db, key), filter_placeholder=True,
                )
                if models:
                    return models
            return None
        if eng == 'codex':
            key = ea.scoped('codex_last_discovered_models', account_id)
            return _native_models_from_raw(_read_discovered_cache(db, key))
        if eng == 'droid':
            return _native_models_from_raw(_read_discovered_cache(db, 'droid_last_discovered_models'))
        if eng in ('pi', 'openclaw'):
            key = ea.scoped(f'{eng}_last_discovered_models', account_id)
            return _native_models_from_raw(_read_discovered_cache(db, key))
    except Exception:
        return None
    return None


def _normalize_model_id(value: Any) -> str:
    """规范化模型 ID：去空白、转小写并剥离常见网关前缀。"""
    text = str(value or '').strip().lower()
    for prefix in ('tailai_gateway/', 'tailai-gateway/'):
        if text.startswith(prefix):
            text = text[len(prefix):]
    return text


def _model_id_variants(value: Any) -> set[str]:
    """生成模型 ID 匹配变体，兼容带渠道前缀与大小写差异。"""
    norm = _normalize_model_id(value)
    if not norm:
        return set()
    variants = {norm}
    if '/' in norm:
        tail = norm.rsplit('/', 1)[-1].strip()
        if tail:
            variants.add(tail)
    return variants


def _models_support_target(catalog: set[str], model: str) -> bool:
    """按规范化模型 ID 判断目录是否包含目标模型。"""
    target = _model_id_variants(model)
    if not target:
        return True
    known: set[str] = set()
    for item in catalog:
        known.update(_model_id_variants(item))
    return bool(target & known)


def account_supports_model(db, engine: str, account_id: str, model: str = '') -> bool:
    """判断账号绑定的渠道或原生模型目录是否支持指定模型。"""
    if not is_account_ready(db, engine, account_id):
        return False
    model = str(model or '').strip()
    if not model:
        return True
    target_binding = gb.bindings(db).get(engine, {}).get(account_id) if db else None
    if isinstance(target_binding, dict) and target_binding:
        with ea.bound(db, engine, account_id):
            try:
                raw_model = gb.resolve_raw_model(db, engine, model)
            except Exception:
                raw_model = _fallback_raw_model(model)
            provider = gb.provider_for_engine(db, engine) or gb.local_provider_for_default(db, engine)
        models = target_binding.get('models') or (provider.get('models') if provider else None) or []
        if models:
            return raw_model in models or model in models
        bound_model = str(target_binding.get('model') or '')
        if bound_model:
            return raw_model == bound_model or model == bound_model
        return True
    # 无渠道绑定时按原生引擎处理；pi 的网关前缀模型不能走原生账号。
    if engine == 'pi' and model.startswith(('tailai_gateway/', 'tailai-gateway/')):
        return False
    # 默认模型别名不参与原生目录过滤，避免误伤 CLI 默认模型。
    if model.lower() in ('default', 'default-model'):
        return True
    try:
        catalog = _native_account_models(db, engine, account_id)
    except Exception:
        return True
    # 目录缺失、为空或异常时严格 fail-open，保持既有兼容行为。
    if not catalog:
        return True
    return _models_support_target(catalog, model)


def _card_observed_at(card: dict[str, Any] | None) -> float | None:
    """读取卡片自带的时间戳，缺失时返回 None 供冷却恢复判断使用。"""
    if not isinstance(card, dict):
        return None
    for key in ('observed_at', 'updated_at', 'queried_at'):
        value = _safe_float(card.get(key))
        if value is not None:
            return value
    return None


def _windows_from_samples(samples: Any, engine: str, account_id: str, now: float) -> list[dict[str, Any]]:
    """把本地配额采样转成等效窗口列表，供无卡片时评估。"""
    if not isinstance(samples, dict):
        return []
    prefix = f'{engine}:{account_id}:'
    windows: list[dict[str, Any]] = []
    for key, points in samples.items():
        if not str(key).startswith(prefix) or not isinstance(points, list) or not points:
            continue
        last = points[-1]
        if not isinstance(last, dict):
            continue
        used = _safe_float(last.get('pct'))
        ts = _safe_float(last.get('ts'))
        if used is None or not ts:
            continue
        reset_bucket = int(_safe_float(last.get('reset_bucket')) or 0)
        # 重置时间已过的采样不再代表当前周期。
        if reset_bucket > 0 and reset_bucket <= now:
            continue
        # 没有重置信息的旧采样只在一天内有效，避免误用过时数据。
        if reset_bucket <= 0 and now - ts > 86400.0:
            continue
        parts = str(key).split(':')
        group = parts[2] if len(parts) >= 4 else 'all'
        kind = parts[3] if len(parts) >= 4 else ''
        label = f'{group} {kind}'.strip()
        windows.append({
            'label': label,
            'used_pct': used,
            'reset_at': reset_bucket or None,
            'observed_at': ts,
        })
    return windows


def _window_matches_bucket(label: str, bucket: str) -> bool:
    """AGY 模型组窗口与请求桶的匹配关系。"""
    low = str(label or '').lower()
    if bucket == 'gemini':
        return 'gemini' in low
    if bucket == 'claude_gpt':
        return 'claude' in low or 'gpt' in low
    return True


def _window_explicit_group(win: dict[str, Any]) -> str:
    """读取窗口显式声明的 model_group 字段，空值返回空串。"""
    value = str(win.get('model_group') or '').strip().lower()
    return '' if value in ('', 'all') else value


def _claude_window_group(win: dict[str, Any]) -> str:
    """识别 Claude 窗口归属：opus / sonnet / 空串（基础通用窗口）。"""
    explicit = _window_explicit_group(win)
    if explicit:
        if 'opus' in explicit:
            return 'opus'
        if 'sonnet' in explicit:
            return 'sonnet'
        return explicit
    low = str(win.get('label') or '').lower()
    if 'opus' in low:
        return 'opus'
    if 'sonnet' in low:
        return 'sonnet'
    return ''


def _workbuddy_window_model(win: dict[str, Any]) -> str:
    """读取 WorkBuddy 窗口明确对应的模型名；无法识别具体模型时返回空串。"""
    for key in ('model', 'model_id', 'model_name'):
        value = str(win.get(key) or '').strip().lower()
        if value and value != 'all':
            return value
    label = str(win.get('label') or '').strip().lower()
    if not label:
        return ''
    first = label.split()[0]
    # 标签首段形如模型 ID（含连字符或点号）时视为模型专属窗口，排除 5h/7d 等时间标签。
    if (re.fullmatch(r'[a-z0-9][a-z0-9._-]{2,}', first)
            and ('-' in first or '.' in first)
            and not re.fullmatch(r'\d+[hdwm]', first)):
        return first
    return ''


def select_model_windows(engine: str, model: str, windows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """按引擎与模型分组筛选参与评估的额度窗口，区分基础窗口与模型组专属窗口。"""
    selected = [win for win in windows if isinstance(win, dict)]
    if not selected:
        return []
    eng = str(engine or '').strip().lower()
    if eng == 'claude':
        bucket = model_bucket('claude', model)
        picked: list[dict[str, Any]] = []
        for win in selected:
            group = _claude_window_group(win)
            if bucket == 'opus':
                # Opus 只评估基础窗口与 Opus 专属窗口。
                if group in ('', 'opus'):
                    picked.append(win)
            elif bucket == 'sonnet':
                # Sonnet 只评估基础窗口与 Sonnet 专属窗口。
                if group in ('', 'sonnet'):
                    picked.append(win)
            else:
                # 其他模型只评估基础窗口，排除 Opus/Sonnet 专属窗口。
                if group == '':
                    picked.append(win)
        return picked
    if eng == 'agy':
        bucket = model_bucket('agy', model)
        if bucket in ('gemini', 'claude_gpt'):
            matched = [win for win in selected if _window_matches_bucket(win.get('label'), bucket)]
            # 全部窗口都没有组关键字时 fail-open 回退全量窗口。
            if matched:
                return matched
        return selected
    if is_workbuddy_engine(eng):
        current = _normalize_model_id(model)
        if not current:
            return selected
        explicit_any = any(_workbuddy_window_model(win) for win in selected)
        if not explicit_any:
            return selected
        picked = []
        for win in selected:
            win_model = _workbuddy_window_model(win)
            if not win_model:
                # 通用基础窗口始终参与评估。
                picked.append(win)
            elif _models_support_target({win_model}, current) or _models_support_target({current}, win_model):
                picked.append(win)
        return picked
    # 其他引擎：仅当未来窗口显式携带 model_group 字段时按组过滤，否则取全部。
    if not any(_window_explicit_group(win) for win in selected):
        return selected
    bucket = model_bucket(eng, model)
    picked = []
    for win in selected:
        group = _window_explicit_group(win)
        if not group or group == bucket:
            picked.append(win)
    return picked


def _evaluate_windows(windows: list[dict[str, Any]], engine: str, model: str, now: float) -> dict[str, Any] | None:
    """按模型组过滤窗口并计算最差剩余额度；无有效窗口时返回 None。"""
    selected = select_model_windows(engine, model, windows)
    used_values: list[float] = []
    for win in selected:
        reset_ts = qf._parse_reset_ts(win)
        if reset_ts is not None and reset_ts <= now:
            continue
        used = _safe_float(win.get('used_pct'))
        if used is None:
            remaining = _safe_float(win.get('remaining_pct'))
            used = 100.0 - remaining if remaining is not None else None
        if used is None:
            continue
        used_values.append(min(100.0, max(0.0, used)))
    if not used_values:
        return None
    if any(used >= 99.9 for used in used_values):
        return {'status': 'exhausted', 'score': 0.0, 'reason': '额度窗口已接近用尽'}
    return {'status': 'available', 'score': round(min(100.0 - used for used in used_values), 2)}


def _evaluate_credits(card: dict[str, Any], *, now: float | None = None) -> dict[str, Any] | None:
    """积分卡：按剩余积分判断是否耗尽，并附带最近到期信息供排序使用。"""
    base = float(now) if now is not None else time.time()
    if not is_credit_card(card):
        return None
    available = None
    for key in _CREDIT_AMOUNT_KEYS:
        available = _safe_float(card.get(key))
        if available is not None:
            break
    if available is None:
        return None
    nearest_ts, nearest_iso, expiring_remain = extract_nearest_credit_expiry(card, now=base)
    extra = {
        'billing_mode': 'credits',
        'credits_remaining': available,
        'nearest_expire_at': nearest_ts,
        'nearest_expire_at_iso': nearest_iso,
        'expiring_remain': expiring_remain,
    }
    if available <= 0:
        return {'status': 'exhausted', 'score': 0.0, 'reason': '账号积分已用尽', **extra}
    capacity = _safe_float(card.get('credits_capacity'))
    if capacity is not None and capacity > 0:
        score = min(100.0, round(available / capacity * 100.0, 2))
    else:
        score = min(100.0, round(available, 2))
    return {'status': 'available', 'score': score, 'reason': f'剩余积分 {available:g}', **extra}


def evaluate_account_quota(
    db,
    engine: str,
    account_id: str,
    model: str = '',
    *,
    card: dict[str, Any] | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """综合渠道预算、卡片积分/窗口与冷却状态评估账号是否可用。"""
    base = float(now) if now is not None else time.time()
    unknown = {'status': 'unknown', 'score': None, 'reason': '未获取到可用的额度信息', 'observed_at': None}

    # 步骤 A：网关渠道预算硬限额，命中即视为耗尽。
    if db is not None:
        with ea.bound(db, engine, account_id):
            gateway = gb.provider_for_engine(db, engine)
            local_p = None if gateway else gb.local_provider_for_default(db, engine)
            billing = gateway or local_p
            if billing:
                raw_model = str(model or '')
                try:
                    raw_model = gb.resolve_raw_model(db, engine, model) or raw_model
                except Exception:
                    raw_model = _fallback_raw_model(raw_model)
                try:
                    budget_error = cp.provider_budget_error(db, billing.get('id'), model=raw_model)
                except Exception:
                    budget_error = ''
                if budget_error:
                    return {
                        'status': 'exhausted',
                        'score': None,
                        'reason': str(budget_error),
                        'observed_at': base,
                    }

    # 步骤 B：优先使用传入卡片，否则读取本地快照或采样。
    card_data: dict[str, Any] | None = card if isinstance(card, dict) else None
    observed_at = _card_observed_at(card_data)
    if card_data is None and db is not None:
        if engine == 'agy':
            try:
                snapshot = db.get_setting(ea.scoped(usage_core.AGY_QUOTA_SETTING_KEY, account_id))
            except Exception:
                snapshot = None
            if isinstance(snapshot, dict):
                card_data = snapshot
                observed_at = _card_observed_at(snapshot)
        else:
            # 未绑定网关的账号优先复用本地积分快照，避免预检阶段发起网络请求。
            snapshot = None
            try:
                has_gateway = bool(gb.bindings(db).get(engine, {}).get(account_id))
            except Exception:
                has_gateway = False
            if not has_gateway:
                snapshot = get_credit_quota_snapshot(db, engine, account_id, now=base)
            if snapshot is not None:
                card_data = snapshot
                observed_at = _card_observed_at(snapshot)
            else:
                try:
                    samples = db.get_setting(qf.SAMPLE_SETTING_KEY, {})
                except Exception:
                    samples = {}
                windows = _windows_from_samples(samples, engine, account_id, base)
                if windows:
                    card_data = {'display_mode': 'windows', 'windows': windows}
                    observed_at = max((_safe_float(win.get('observed_at')) or 0.0) for win in windows) or None

    result = dict(unknown)

    # 步骤 C 前置：可信目录中的 0x/zero_rate 模型免积分，跳过积分/窗口耗尽判定。
    if is_zero_rate_model(db, engine, account_id, model):
        result = {
            'status': 'available',
            'score': 100.0,
            'billing_mode': 'free',
            'reason': '0x 限免模型免积分',
            'observed_at': None,
        }
    # 步骤 C：积分、远端余额、额度窗口三条路径依次尝试。
    elif card_data is not None:
        credits = _evaluate_credits(card_data, now=base)
        if credits is not None:
            result = {**credits, 'observed_at': observed_at}
        else:
            remote = card_data.get('remote_quota')
            remaining = None
            # provider_remote_quota 返回的是 {'ok': True, ...}，旧代码只看 status 会让远端余额永远失效。
            # 同时兼容历史快照里可能出现的 {'status': 'ok', ...}。
            remote_ok = isinstance(remote, dict) and (
                remote.get('ok') is True or remote.get('status') == 'ok')
            remote_handled = False
            if remote_ok:
                if remote.get('unlimited') is True:
                    # 上游明确表示不限额度时直接判为可用，不落空回退到旧快照或窗口。
                    result = {
                        'status': 'available',
                        'score': 100.0,
                        'reason': '渠道不限额度',
                        'observed_at': observed_at,
                    }
                    remote_handled = True
                else:
                    remaining = _safe_float(remote.get('remaining'))
                    if remaining is not None:
                        remote_handled = True
                        if remaining <= 0:
                            result = {'status': 'exhausted', 'score': 0.0, 'reason': '渠道余额已用尽', 'observed_at': observed_at}
                        else:
                            used_pct = _safe_float(remote.get('used_pct'))
                            result = {
                                'status': 'available',
                                'score': round(100.0 - used_pct, 2) if used_pct is not None else None,
                                'reason': f'渠道剩余余额 {remaining:g}',
                                'observed_at': observed_at,
                            }
            if not remote_handled:
                windows = card_data.get('windows')
                if isinstance(windows, list) and windows:
                    verdict = _evaluate_windows(windows, engine, model, base)
                    if verdict is not None:
                        mode = str(card_data.get('display_mode') or '')
                        if mode == 'free_quota':
                            verdict = {**verdict, 'billing_mode': 'free_quota'}
                        result = {**verdict, 'observed_at': observed_at}

    # 步骤 D：冷却态合并；仅当更晚的可用观测出现才视为恢复。
    cooldown = get_account_cooldown(db, engine, account_id, model, now=base)
    if cooldown:
        marked_at = _safe_float(cooldown.get('marked_at')) or 0.0
        recovered = (
            result['status'] == 'available'
            and card_data is not None
            and result['observed_at'] is not None
            and float(result['observed_at']) > marked_at
        )
        if not recovered:
            return {
                'status': 'exhausted',
                'score': result.get('score'),
                'reason': str(cooldown.get('reason') or '该账号刚触发限额，处于冷却期'),
                'observed_at': result.get('observed_at') or observed_at,
            }
    return result


async def select_failover_account(
    db,
    engine: str,
    current_account: str,
    model: str = '',
    *,
    exclude_accounts: set[str] | None = None,
    quota_inspector=None,
    allow_live_probe: bool = False,
    probe_timeout: float = 6.0,
) -> dict[str, Any] | None:
    """选择同引擎下最优备用账号；候选全耗尽时返回 None。"""
    try:
        items = ea.accounts(db, engine).get('items') or []
    except Exception:
        return None
    excluded = set(exclude_accounts or ())
    current = str(current_account or '')
    # 原生 WorkBuddy 双站账号的模型与币种体系不同，自动切号不得跨站；站点未知直接 fail-closed。
    legacy_wb = False
    if is_workbuddy_engine(engine):
        current_scope = _workbuddy_native_site(db, current)
        if engine == 'workbuddy' and current_scope == 'International':
            items = ea.accounts(db, 'workbuddy_intl').get('items') or []
        legacy_wb = _workbuddy_legacy_unknown_group(db, items)
        if current_scope not in ('China', 'International') and legacy_wb and not _workbuddy_bound(db, current):
            # 仅兼容无站点元数据且含默认槽位的历史单站账号组，按默认中国站处理。
            current_scope = 'China'
        if current_scope not in ('China', 'International') or _workbuddy_bound(db, current):
            return None
    else:
        current_scope = account_isolation_scope(db, engine, current)
    candidates: list[tuple[int, str, str]] = []
    for idx, row in enumerate(items):
        account_id = str(row.get('id') or '')
        if not account_id or account_id == current or account_id in excluded:
            continue
        if not is_account_ready(db, engine, account_id):
            continue
        if is_workbuddy_engine(engine):
            cand_scope = _workbuddy_native_site(db, account_id)
            if cand_scope not in ('China', 'International') and legacy_wb:
                cand_scope = 'China'
            if cand_scope not in ('China', 'International') or cand_scope != current_scope:
                continue
            if _workbuddy_bound(db, account_id):
                continue
        elif current_scope:
            cand_scope = account_isolation_scope(db, engine, account_id)
            if cand_scope not in ('', current_scope):
                continue
        if not account_supports_model(db, engine, account_id, model):
            continue
        candidates.append((idx, account_id, str(row.get('name') or account_id)))
    if not candidates:
        return None

    cards_by_id: dict[str, dict[str, Any]] = {}
    if quota_inspector is not None:
        try:
            payload = await asyncio.wait_for(
                quota_inspector.inspect_engine_accounts(engine, force=allow_live_probe, live_agy=False),
                timeout=probe_timeout,
            )
            if isinstance(payload, dict):
                if isinstance(payload.get('cards'), list):
                    payload = payload['cards']
                else:
                    cards_by_id = {str(key): val for key, val in payload.items() if isinstance(val, dict)}
                    payload = None
            if isinstance(payload, list):
                for card in payload:
                    if isinstance(card, dict) and card.get('account_id') is not None:
                        cards_by_id[str(card['account_id'])] = card
        except Exception:
            # 探测失败一律按无卡片降级，不影响本地评估。
            cards_by_id = {}

    # 首次探测前拿不到当前账号站点时，用探测卡片补全隔离域，
    # 让其他带 site 字段的积分制渠道也能在首轮正确隔离站点；WorkBuddy 已 fail-closed 不回填。
    if not current_scope and not is_workbuddy_engine(engine):
        current_scope = account_isolation_scope(db, engine, current, card=cards_by_id.get(current))

    # 探测结果里含积分卡时顺手落盘快照，供下一轮发前预切零网络复用。
    if any(is_credit_card(card) for card in cards_by_id.values()):
        try:
            record_credit_quota_snapshots(db, engine, list(cards_by_id.values()))
        except Exception:
            pass

    prefer_expiring = is_prefer_expiring_credits_enabled(db)
    evaluated: list[tuple[tuple[Any, ...], dict[str, Any], str, str]] = []
    for idx, account_id, label in candidates:
        card = cards_by_id.get(account_id)
        # 卡片带回的 site 与当前隔离域不一致时同样跳过，防止跨站切号。
        if engine == 'workbuddy':
            cand_scope = _workbuddy_native_site(db, account_id)
            if cand_scope not in ('China', 'International') and legacy_wb:
                cand_scope = 'China'
            if cand_scope not in ('China', 'International') or cand_scope != current_scope:
                continue
            if _workbuddy_bound(db, account_id):
                continue
            card_site = str((card or {}).get('site') or '') if isinstance(card, dict) else ''
            if card_site and card_site != current_scope:
                continue
        elif current_scope:
            cand_scope = account_isolation_scope(db, engine, account_id, card=card)
            if cand_scope not in ('', current_scope):
                continue
        verdict = evaluate_account_quota(db, engine, account_id, model, card=card)
        if verdict['status'] == 'exhausted':
            continue
        rank = credit_candidate_rank(verdict, idx, prefer_expiring=prefer_expiring)
        evaluated.append((rank, verdict, account_id, label))
    if not evaluated:
        return None
    evaluated.sort(key=lambda row: row[0])
    rank, verdict, account_id, label = evaluated[0]
    return {
        'account_id': account_id,
        'account_label': label,
        'status': verdict['status'],
        'score': verdict.get('score'),
        'reason': verdict.get('reason') or '',
        'billing_mode': verdict.get('billing_mode'),
        'nearest_expire_at': verdict.get('nearest_expire_at'),
        'nearest_expire_at_iso': verdict.get('nearest_expire_at_iso'),
    }


def list_eligible_accounts(
    db,
    engine: str,
    current_account: str = '',
    model: str = '',
    *,
    exclude_accounts: set[str] | None = None,
    include_current: bool = True,
    now: float | None = None,
) -> list[dict[str, Any]]:
    """纯只读列出该引擎当前可用的候选账号，零网络请求、绝不切号。

    严格复用现有过滤规则：就绪态、WorkBuddy 双站隔离与网关绑定保护、
    非 WorkBuddy 的隔离域、模型支持、额度/冷却评估，并按积分排序规则排序。
    """
    base = float(now) if now is not None else time.time()
    try:
        items = ea.accounts(db, engine).get('items') or []
    except Exception:
        return []
    current = str(current_account or '')
    excluded = {str(aid) for aid in (exclude_accounts or ())}
    legacy_wb = False
    restrict_to_current = False
    if is_workbuddy_engine(engine):
        current_scope = _workbuddy_native_site(db, current)
        if engine == 'workbuddy' and current_scope == 'International':
            try:
                items = ea.accounts(db, 'workbuddy_intl').get('items') or []
            except Exception:
                return []
        legacy_wb = _workbuddy_legacy_unknown_group(db, items)
        if (current_scope not in ('China', 'International') and legacy_wb
                and not _workbuddy_bound(db, current)):
            # 仅兼容无站点元数据且含默认槽位的历史单站账号组，按默认中国站处理。
            current_scope = 'China'
        if current_scope not in ('China', 'International') or _workbuddy_bound(db, current):
            # 站点未知或当前账号为网关绑定时，只允许返回当前账号自身或空。
            restrict_to_current = True
    else:
        current_scope = account_isolation_scope(db, engine, current)
    prefer_expiring = is_prefer_expiring_credits_enabled(db)
    evaluated: list[tuple[tuple[Any, ...], dict[str, Any]]] = []
    for idx, row in enumerate(items):
        if not isinstance(row, dict):
            continue
        account_id = str(row.get('id') or '')
        if not account_id or account_id in excluded:
            continue
        is_current = bool(current) and account_id == current
        if is_current and not include_current:
            continue
        if restrict_to_current and not is_current:
            continue
        if not is_account_ready(db, engine, account_id):
            continue
        if is_workbuddy_engine(engine):
            if not restrict_to_current:
                cand_scope = _workbuddy_native_site(db, account_id)
                if cand_scope not in ('China', 'International') and legacy_wb:
                    cand_scope = 'China'
                if cand_scope not in ('China', 'International') or cand_scope != current_scope:
                    continue
                if _workbuddy_bound(db, account_id):
                    continue
                snapshot = get_credit_quota_snapshot(db, engine, account_id, now=base)
                card_site = str((snapshot or {}).get('site') or '') if isinstance(snapshot, dict) else ''
                if card_site and card_site != current_scope:
                    continue
        elif current_scope:
            cand_scope = account_isolation_scope(db, engine, account_id)
            if cand_scope not in ('', current_scope):
                continue
        if not account_supports_model(db, engine, account_id, model):
            continue
        verdict = evaluate_account_quota(db, engine, account_id, model, now=base)
        if verdict.get('status') == 'exhausted':
            continue
        rank = credit_candidate_rank(verdict, idx, prefer_expiring=prefer_expiring)
        evaluated.append((rank, {
            'account_id': account_id,
            'account_label': str(row.get('name') or account_id),
            'status': verdict.get('status'),
            'score': verdict.get('score'),
            'billing_mode': verdict.get('billing_mode'),
            'nearest_expire_at': verdict.get('nearest_expire_at'),
            'is_current': is_current,
        }))
    evaluated.sort(key=lambda item: item[0])
    return [row for _, row in evaluated]


def activate_failover_account(db, engine: str, target_account: str) -> dict[str, Any]:
    """把指定账号设为引擎当前激活账号，并反向同步子代理账号偏好。"""
    # 切号前安全读取原激活账号，供同引擎判断是否需要保留刻意分号。
    try:
        before_active = ea.accounts(db, engine)['active']
    except Exception:
        before_active = ''
    if is_workbuddy_engine(engine):
        before_site = _workbuddy_native_site(db, before_active)
        target_site = _workbuddy_native_site(db, target_account)
        bound_before = _workbuddy_bound(db, before_active)
        bound_target = _workbuddy_bound(db, target_account)
        known_sites: set[str] = set()
        try:
            for row in ea.accounts(db, engine).get('items') or []:
                row_id = str((row or {}).get('id') or '')
                row_site = _workbuddy_native_site(db, row_id)
                if row_site in ('China', 'International'):
                    known_sites.add(row_site)
        except Exception:
            pass
        strict_context = bool(
            before_site in ('China', 'International')
            or target_site in ('China', 'International')
            or bound_before or bound_target or known_sites
        )
        if strict_context:
            if bound_target or bound_before:
                raise ValueError('WorkBuddy 网关绑定账号不允许自动切号')
            if (before_site not in ('China', 'International')
                    or target_site not in ('China', 'International')
                    or before_site != target_site):
                raise ValueError('WorkBuddy 故障转移仅允许同站点账号切换')
        else:
            # 兼容仅存历史账号偏好、无站点元数据的旧数据建号流程；新库站点未知直接拒绝。
            legacy_prefs = False
            try:
                legacy_prefs = isinstance(db.get_setting('ui_prefs'), dict)
            except Exception:
                legacy_prefs = True
            try:
                wb_items = ea.accounts(db, engine).get('items') or []
            except Exception:
                wb_items = []
            legacy_group = _workbuddy_legacy_unknown_group(db, wb_items)
            if not legacy_prefs and not legacy_group:
                raise ValueError('WorkBuddy 账号站点未知，拒绝自动切换')
    group = ea.change(db, engine, activate=target_account)
    changed, updated_prefs = False, None
    try:
        changed, updated_prefs = ea.sync_subagent_prefs_on_account_change(
            db, engine, target_account, previous_account=before_active,
        )
    except Exception:
        # 轻量 mock db 或特殊环境下同步失败不应影响切号主流程。
        changed, updated_prefs = False, None
    return {
        'group': group,
        'account_id': target_account,
        'account_label': account_label(db, engine, target_account),
        'ui_prefs_changed': changed,
        'ui_prefs': updated_prefs if changed else None,
    }


async def maybe_pre_switch_account(
    db,
    engine: str,
    current_account: str,
    model: str = '',
    *,
    quota_inspector=None,
    now: float | None = None,
    respect_lock: bool = True,
    lock_scope: str = 'main',
) -> dict[str, Any] | None:
    """请求前零网络预检：耗尽时切到备用号，或优先消耗即将到期积分。

    当 respect_lock 为 True 且对应作用域存在有效手动锁时直接跳过，
    耗尽预切与到期优先两条自动路径都不得越过用户锁定。
    """
    if not is_auto_switch_enabled(db) or engine not in ENGINE_SPECS:
        return None
    if respect_lock and is_account_locked(db, engine, scope=lock_scope):
        return None
    try:
        items = ea.accounts(db, engine).get('items') or []
    except Exception:
        return None
    if len(items) < 2:
        return None
    base = float(now) if now is not None else time.time()
    current_eval = evaluate_account_quota(db, engine, current_account, model, now=base)
    if current_eval['status'] == 'exhausted':
        candidate = await select_failover_account(
            db,
            engine,
            current_account,
            model,
            quota_inspector=quota_inspector,
            allow_live_probe=False,
        )
        if not candidate:
            return None
        activated = activate_failover_account(db, engine, candidate['account_id'])
        payload = {
            'from_account': current_account,
            'from_label': account_label(db, engine, current_account),
            'to_account': candidate['account_id'],
            'to_label': activated['account_label'],
            'group': activated['group'],
            'trigger': 'precheck',
            'reason': current_eval.get('reason') or '当前账号额度已耗尽',
        }
        # 若切号同步了子代理偏好，透传给调用方用于前端广播。
        if activated.get('ui_prefs'):
            payload['ui_prefs'] = activated['ui_prefs']
        return payload

    # 0x 限免模型免积分，绝不触发按到期积分的预切号；429 冷却等耗尽场景仍走上方故障转移。
    if current_eval.get('billing_mode') == 'free' or is_zero_rate_model(db, engine, current_account, model):
        return None

    # 方案 A：当前账号未耗尽时，若开启了优先消耗即将到期积分，则只读本地快照比较到期时间。
    # 该路径不发任何网络请求，避免阻塞发消息。
    if not is_prefer_expiring_credits_enabled(db):
        return None
    if current_eval.get('billing_mode') != 'credits':
        return None
    cur_exp = _safe_float(current_eval.get('nearest_expire_at'))
    legacy_wb = False
    if is_workbuddy_engine(engine):
        current_scope = _workbuddy_native_site(db, current_account)
        legacy_wb = _workbuddy_legacy_unknown_group(db, items)
        if current_scope not in ('China', 'International') and legacy_wb and not _workbuddy_bound(db, current_account):
            current_scope = 'China'
        if current_scope not in ('China', 'International') or _workbuddy_bound(db, current_account):
            return None
    else:
        current_scope = account_isolation_scope(db, engine, current_account)
    current = str(current_account or '')
    best: tuple[tuple[Any, ...], dict[str, Any], str] | None = None
    for idx, row in enumerate(items):
        account_id = str(row.get('id') or '')
        if not account_id or account_id == current:
            continue
        if not is_account_ready(db, engine, account_id):
            continue
        if is_workbuddy_engine(engine):
            cand_scope = _workbuddy_native_site(db, account_id)
            if cand_scope not in ('China', 'International') and legacy_wb:
                cand_scope = 'China'
            if cand_scope not in ('China', 'International') or cand_scope != current_scope:
                continue
            if _workbuddy_bound(db, account_id):
                continue
        elif current_scope:
            cand_scope = account_isolation_scope(db, engine, account_id)
            if cand_scope not in ('', current_scope):
                continue
        if not account_supports_model(db, engine, account_id, model):
            continue
        verdict = evaluate_account_quota(db, engine, account_id, model, now=base)
        if verdict['status'] != 'available' or verdict.get('billing_mode') != 'credits':
            continue
        nearest = _safe_float(verdict.get('nearest_expire_at'))
        if nearest is None or nearest <= base:
            continue
        rank = credit_candidate_rank(verdict, idx, prefer_expiring=True)
        if best is None or rank < best[0]:
            best = (rank, verdict, account_id)
    if best is None:
        return None
    best_exp = _safe_float(best[1].get('nearest_expire_at'))
    # 当前账号已有更早到期批次时无需切换；只有候选明显更早（超过阈值）才切。
    if cur_exp is not None and not (best_exp is not None and best_exp < cur_exp - EXPIRY_SWITCH_MARGIN_SEC):
        return None
    activated = activate_failover_account(db, engine, best[2])
    payload = {
        'from_account': current_account,
        'from_label': account_label(db, engine, current_account),
        'to_account': best[2],
        'to_label': activated['account_label'],
        'group': activated['group'],
        'trigger': 'expiring_credits',
        'reason': '优先消耗即将到期积分：切换到积分更早到期的账号',
        'nearest_expire_at_iso': best[1].get('nearest_expire_at_iso'),
    }
    if activated.get('ui_prefs'):
        payload['ui_prefs'] = activated['ui_prefs']
    return payload


def build_midturn_continuation_prompt(
    prior_prompt: str,
    partial_content: str = '',
    tool_events: list[dict[str, Any]] | None = None,
    *,
    from_label: str = '',
    to_label: str = '',
) -> str:
    """把已完成步骤与已输出正文封装成续跑提示，附加在原提示之后。"""
    lines = [
        '<account_failover_continuation>',
        f'上一账号（{from_label or "原账号"}）额度已耗尽，任务已自动切换到（{to_label or "新账号"}）。',
        '新账号请沿用原模型直接继续完成剩余任务，不要重复已完成或已输出的步骤。',
    ]
    events = [row for row in (tool_events or []) if isinstance(row, dict)][:12]
    if events:
        lines.append('已完成的工具步骤（不要重复执行）：')
        for index, event in enumerate(events, 1):
            title = event.get('title') or event.get('name') or event.get('tool') or '未命名步骤'
            status = event.get('status') or '已完成'
            lines.append(f'{index}. {title}（{status}）')
    if partial_content:
        text = str(partial_content)
        if len(text) > 4000:
            # 首尾各保留一段，中间省略，控制提示体积。
            text = f'{text[:2600]}\n……（中间内容已省略）……\n{text[-1300:]}'
        lines.append('已输出正文片段（承接其后继续写，不要重写）：')
        lines.append(text)
    lines.append('</account_failover_continuation>')
    head = str(prior_prompt or '').rstrip()
    block = '\n'.join(lines)
    return f'{head}\n\n{block}' if head else block
