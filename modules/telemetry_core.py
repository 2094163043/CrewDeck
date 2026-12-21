from __future__ import annotations

import functools
import math
import re
import threading
from typing import Any

MODEL_PRICING_PER_1M: dict[str, tuple[float, float, float]] = {
    "gpt-5.4": (2.50, 0.25, 15.00),
    "gpt-5.4-codex": (2.50, 0.25, 15.00),
    "gpt-5.3-codex": (2.00, 0.20, 8.00),
    "gpt-5.1-codex": (2.00, 0.20, 8.00),
    "gpt-5": (1.25, 0.125, 10.00),
    "gpt-5.4-mini": (0.40, 0.04, 1.60),
    "gpt-4.1": (2.00, 0.50, 8.00),
    "gpt-4.1-mini": (0.40, 0.10, 1.60),
    "gpt-4.1-nano": (0.10, 0.025, 0.40),
    "gpt-4o": (2.50, 1.25, 10.00),
    "gpt-4o-mini": (0.15, 0.075, 0.60),
    "o1": (15.00, 7.50, 60.00),
    "o3": (2.00, 0.50, 8.00),
    "o3-mini": (1.10, 0.55, 4.40),
    "o4-mini": (1.10, 0.275, 4.40),
    "claude-fable-5.2": (8.00, 0.20, 40.00),
    "claude-fable-5-2": (8.00, 0.20, 40.00),
    "claude-fable-5.1": (10.00, 0.25, 50.00),
    "claude-fable-5": (10.00, 1.00, 50.00),
    "claude-opus-5": (5.00, 0.50, 25.00),
    "claude-opus-4-8": (5.00, 0.50, 25.00),
    "claude-opus-4-7": (5.00, 0.50, 25.00),
    "claude-opus-4-6": (5.00, 0.50, 25.00),
    "claude-opus-4-5": (5.00, 0.50, 25.00),
    "claude-opus-4-1": (15.00, 1.50, 75.00),
    "opus": (5.00, 0.50, 25.00),
    "claude-sonnet-5": (2.00, 0.10, 10.00),
    "claude-sonnet-4-6": (3.00, 0.30, 15.00),
    "claude-sonnet-4-5": (3.00, 0.30, 15.00),
    "claude-sonnet-4": (3.00, 0.30, 15.00),
    "sonnet": (3.00, 0.30, 15.00),
    "claude-haiku-5-5": (0.10, 0.01, 0.50),
    "claude-haiku-4-5": (1.00, 0.10, 5.00),
    "haiku": (1.00, 0.10, 5.00),
    "gemini-2.5-pro": (1.25, 0.31, 10.00),
    "gemini-2.5-flash": (0.30, 0.075, 2.50),
    "kimi-for-coding": (0.60, 0.10, 2.50),
    "kimi-k2.5": (0.60, 0.10, 2.40),
    "muse-spark-1.3": (1.25, 0.15, 4.25),
    "muse-spark-1.2": (1.25, 0.15, 4.25),
    "muse-wonder": (3.50, 0.40, 14.00),
    "deepseek-v4.1-flash": (0.14, 0.02, 0.28),
    "deepseek-v4.1": (0.14, 0.02, 0.28),
    # DeepSeek 官方模型参考单价（输入 / 缓存命中 / 输出，每百万 token）。
    "deepseek-v4-pro": (0.55, 0.055, 2.20),
    "deepseek-v4-flash": (0.14, 0.014, 0.28),
    "deepseek-chat": (0.28, 0.028, 0.42),
    "deepseek-reasoner": (0.28, 0.028, 0.42),
    "hy4-preview": (0.80, 0.16, 2.00),
    "hy3": (0.40, 0.08, 1.00),
    "kimi-k3": (3.00, 0.30, 15.00),
    "kimi-k2.8-preview": (0.60, 0.12, 2.00),
    "kimi-k2.6": (0.55, 0.10, 1.80),
    "glm-5.3": (1.40, 0.14, 4.40),
    "glm-5.3-flash": (0.10, 0.02, 0.30),
    "glm-5.2": (0.50, 0.10, 1.50),
    "glm-5.1": (0.50, 0.10, 1.50),
    "glm-4.7": (0.35, 0.07, 1.00),
    "gpt-6.2-astra": (8, 0.4, 40),
    "gpt-6.2-sol": (2, 0.1, 10),
    "gpt-6-astra": (10, 0.5, 50),
    "gpt-6.1-terra": (1, 0.05, 5),
    "gpt-6.1-sol": (2, 0.1, 10),
    "gpt-6-sol": (2, 0.1, 10),
    "gpt-6-luna": (0.1, 0.01, 0.5),
    "gpt-6": (2, 0.1, 10),
    "gpt-5.6-terra": (1.6, 0.16, 8),
    "gpt-5.6-sol": (4, 0.4, 20),
    "gpt-5.6-luna": (0.2, 0.02, 1),
    "gpt-5.6": (4, 0.4, 20),
    "gpt-5.3-codex-spark": (2, 0.2, 8),
    "codex-auto-review": (2, 0.2, 8),
    "gpt-5.2": (1.75, 0.175, 7),
    "gemini-4-carbon-high": (4.0, 0.20, 20.0),
    "gemini-4-carbon": (4.0, 0.20, 20.0),
    "gemini-4-argon": (4.0, 0.20, 20.0),
    # 原生 Orchestrator 别名分别对齐 Carbon / Neon / Argon 的 Gemini 4 费率。
    "gemini-pro-orchestrator": (4.0, 0.20, 20.0),
    "gemini-pro-orchestrator-neon": (3.0, 0.15, 15.0),
    "gemini-pro-orchestrator-argon": (4.0, 0.20, 20.0),
    "hy4flash-free": (0.0, 0.0, 0.0),  # 免费模型，已知零费率。
    "gemini-4-neon": (3, 0.15, 15),
    "gemini-4-hydrogen": (1.50, 0.075, 7.50),
    "kimi-k3.1-pro": (2, 0.2, 10),
    "gemini-4-pro": (3, 0.15, 15),
    "gemini-4-flash": (1.50, 0.075, 7.50),
    "gemini-3.1-pro": (1.5, 0.15, 10),
    "gemini-3-pro": (1.5, 0.15, 10),
    "claude-opus-5-5": (4, 0.20, 20),
    "claude-sonnet-5-5": (2, 0.10, 10),
    "kimi-k2-thinking": (0.6, 0.1, 2.5),
    "step-5": (1.00, 0.10, 2.70),
    "step-5-preview": (1.00, 0.10, 2.70),
    "step-3.7-flash": (0.20, 0.04, 1.15),
    "step-3.5-flash": (0.10, 0.02, 0.30),
    # 数据库已产生实际用量但此前缺失的模型（输入 / 缓存命中 / 输出，每百万 token）。
    "gpt-6.3-astra": (8.00, 0.40, 40.00),
    "minimax-m4": (0.80, 0.05, 3.10),
    "minimax-m3": (0.30, 0.06, 1.20),
    "minimax-m2.7": (0.30, 0.06, 1.20),
    "deepseek-v4.1-flash-sg": (0.14, 0.02, 0.28),
    "deepseek-v4-flash-0731": (0.14, 0.014, 0.28),
    # Google Gemini 缺失模型（gemini-helium 自动覆盖思考档位后缀，flash-lite 自动覆盖 provider 前缀）。
    "gemini-helium": (1.50, 0.075, 7.50),
    "gemini-3.8-flash": (0.75, 0.075, 3.75),
    "gemini-3.7-flash": (0.75, 0.075, 3.75),
    "gemini-3.6-flash": (0.75, 0.075, 3.75),
    "gemini-3.5-flash": (1.50, 0.15, 9.00),
    "gemini-3.5-flash-lite": (0.30, 0.03, 2.50),
    "gemini-3-flash-preview": (0.50, 0.05, 3.00),
    "gemini-3.1-pro-preview": (1.50, 0.15, 10.00),
    # xAI Grok 系列（标准上下文 <200K）。
    "grok-4.7": (2.00, 0.50, 6.00),
    "grok-4.6": (2.00, 0.50, 6.00),
    "grok-4.5": (2.00, 0.30, 6.00),
    # OpenAI GPT-5.5 及 Fast / Ultrafast 变体（Fast 为标准价 2x，Ultrafast 为 6x）。
    "gpt-5.5": (5.00, 0.50, 30.00),
    "gpt-5.5-pro": (30.00, 3.00, 180.00),
    "gpt-5.5-fast": (10.00, 1.00, 60.00),
    "gpt-6.1-sol-ultrafast": (12.00, 0.60, 60.00),
    "gpt-6-sol-fast": (4.00, 0.20, 20.00),
    "gpt-6-luna-fast": (0.20, 0.02, 1.00),
    "gpt-5.6-sol-fast": (8.00, 0.80, 40.00),
    "gpt-5.4-fast": (5.00, 0.50, 30.00),
    "gpt-5.4-mini-fast": (0.80, 0.08, 3.20),
    "gpt-5.3-codex-fast": (4.00, 0.40, 16.00),
    # Anthropic Claude Opus Fast 变体（Fast 为标准价 2x）。
    "claude-opus-5-5-fast": (8.00, 0.40, 40.00),
    "claude-opus-5-fast": (10.00, 1.00, 50.00),
    "claude-opus-4-8-fast": (10.00, 1.00, 50.00),
    # 阿里 Qwen / Mistral / NVIDIA。
    "qwen3.8-max": (2.00, 0.25, 6.00),
    "mistral-medium-3.5": (1.50, 0.15, 7.50),
    "nemotron-3-ultra": (0.30, 0.03, 1.20),
}

# 运行时单价覆盖表，键为清洗后的小写模型 ID，值为 (输入, 缓存, 输出) 每百万 token 单价。
_PRICING_OVERRIDE_LOCK = threading.RLock()
_MODEL_PRICING_OVERRIDES: dict[str, tuple[float, float, float]] = {}
# 只读快照避免高频费率解析复制覆盖表，写入口必须在锁内同步刷新。
_OVERRIDES_SNAPSHOT: dict[str, tuple[float, float, float]] = {}

# 元数据校验上限与允许的思考档位。
_MAX_MODEL_ID_LEN = 128
_MODEL_ID_CONTROL_RE = re.compile(r'[\x00-\x1f\x7f]')
_MAX_CONTEXT_WINDOW = 2 ** 31
_MAX_METADATA_PRICE = 100_000.0
_MAX_THINKING_LABEL_LEN = 64
_THINKING_LEVELS = ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')
_PRICING_FIELDS = ('in_per_1m', 'cache_per_1m', 'out_per_1m')


def _clean_model_id(value: Any) -> str:
    """清洗模型 ID：去首尾空白并转小写，剔除空值、超长与控制字符。"""
    if not isinstance(value, str):
        return ''
    key = value.strip().lower()
    if not key or len(key) > _MAX_MODEL_ID_LEN:
        return ''
    if _MODEL_ID_CONTROL_RE.search(key):
        return ''
    return key


def _metadata_positive_int(value: Any, upper: int = _MAX_CONTEXT_WINDOW) -> int | None:
    """仅接受真正的正整数（排除 bool），且不超过给定上限。"""
    if type(value) is not int:
        return None
    return value if 0 < value <= upper else None


def _metadata_price(value: Any) -> float | None:
    """校验单价：拒绝 bool、NaN、Inf、负数与超过上限的值。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(number) or number < 0 or number > _MAX_METADATA_PRICE:
        return None
    return number


def _metadata_input(value: Any) -> list[str] | None:
    """仅保留 text / image 两种输入模态，按固定顺序去重。"""
    if not isinstance(value, list):
        return None
    allowed = {item.lower() for item in value if isinstance(item, str)}
    kinds = [kind for kind in ('text', 'image') if kind in allowed]
    return kinds or None


def _metadata_thinking_map(value: Any) -> dict[str, str | None] | None:
    """过滤思考档位映射，仅保留约定的 7 个档位键。"""
    if not isinstance(value, dict):
        return None
    result: dict[str, str | None] = {}
    for level in _THINKING_LEVELS:
        if level not in value:
            continue
        mapped = value[level]
        if mapped is None:
            result[level] = None
        elif isinstance(mapped, str):
            label = mapped.strip()
            if 0 < len(label) <= _MAX_THINKING_LABEL_LEN and not _MODEL_ID_CONTROL_RE.search(label):
                result[level] = label
    return result or None


def normalize_model_metadata_overrides(raw: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    """标准化模型元数据覆盖表，严格校验并清洗模型 ID 与各字段。"""
    if not isinstance(raw, dict):
        return {}
    result: dict[str, dict[str, Any]] = {}
    for model_id, metadata in raw.items():
        key = _clean_model_id(model_id)
        if not key or not isinstance(metadata, dict):
            continue
        cleaned: dict[str, Any] = {}
        window = _metadata_positive_int(metadata.get('context_window'))
        if window is not None:
            cleaned['context_window'] = window
        max_tokens = _metadata_positive_int(metadata.get('max_tokens'))
        # max_tokens 不得超过 context_window，超限视为非法值丢弃。
        if max_tokens is not None and (window is None or max_tokens <= window):
            cleaned['max_tokens'] = max_tokens
        reasoning = metadata.get('reasoning')
        if type(reasoning) is bool:
            cleaned['reasoning'] = reasoning
        input_kinds = _metadata_input(metadata.get('input'))
        if input_kinds is not None:
            cleaned['input'] = input_kinds
        thinking_map = _metadata_thinking_map(metadata.get('thinking_level_map'))
        if thinking_map is not None:
            cleaned['thinking_level_map'] = thinking_map
        for field in _PRICING_FIELDS:
            price = _metadata_price(metadata.get(field))
            if price is not None:
                cleaned[field] = price
        # 无任何有效字段的条目直接忽略。
        if cleaned:
            result[key] = cleaned
    return result


def _extract_pricing_rates(value: Any) -> tuple[float, float, float] | None:
    """从单价字典或三元组中提取费率，缺省项按 0.0 填充。"""
    if isinstance(value, dict):
        if not any(field in value for field in _PRICING_FIELDS):
            return None
        numbers: list[float] = []
        for field in _PRICING_FIELDS:
            if field not in value:
                numbers.append(0.0)
                continue
            price = _metadata_price(value[field])
            # 任一显式单价非法则整条忽略，避免半可信的费率进入计费。
            if price is None:
                return None
            numbers.append(price)
        return tuple(numbers)  # type: ignore[return-value]
    if isinstance(value, (tuple, list)) and len(value) >= 3:
        numbers = [_metadata_price(item) for item in value[:3]]
        if any(item is None for item in numbers):
            return None
        return tuple(numbers)  # type: ignore[return-value]
    return None


def set_model_pricing_overrides(overrides: dict[str, Any] | None) -> dict[str, tuple[float, float, float]]:
    """整体替换运行时单价覆盖表，兼容接收已标准化的元数据表。"""
    table: dict[str, tuple[float, float, float]] = {}
    if isinstance(overrides, dict):
        for model_id, value in overrides.items():
            key = _clean_model_id(model_id)
            if not key:
                continue
            rates = _extract_pricing_rates(value)
            if rates is not None:
                table[key] = rates
    with _PRICING_OVERRIDE_LOCK:
        global _OVERRIDES_SNAPSHOT
        _MODEL_PRICING_OVERRIDES.clear()
        _MODEL_PRICING_OVERRIDES.update(table)
        _OVERRIDES_SNAPSHOT = dict(_MODEL_PRICING_OVERRIDES)
        return dict(_MODEL_PRICING_OVERRIDES)


def get_model_pricing_overrides() -> dict[str, tuple[float, float, float]]:
    """返回运行时单价覆盖表的副本。"""
    with _PRICING_OVERRIDE_LOCK:
        return dict(_MODEL_PRICING_OVERRIDES)


def effective_model_pricing(db: Any = None) -> dict[str, list[float]]:
    """返回后端统一的有效模型费率表，供前端直接展示与预估使用。

    合并顺序由低到高：内置单价 < 自定义渠道上报的上游单价 < 用户模型元数据覆盖。
    所有值都会再次校验为合法非负有限浮点数，避免脏数据进入前端计费。
    """
    table: dict[str, list[float]] = {}
    for model_id, rates in MODEL_PRICING_PER_1M.items():
        key = _clean_model_id(model_id)
        if key and len(rates) >= 3:
            table[key] = [float(rates[0]), float(rates[1]), float(rates[2])]
    # 自定义渠道（含官方入口）拉取到的上游单价作为中间层。
    if db is not None:
        try:
            from . import custom_providers as cp
            providers = cp.list_custom_providers(db, include_secret=False)
        except Exception:
            providers = []
        for provider in providers or []:
            if not isinstance(provider, dict):
                continue
            metadata = provider.get('model_metadata')
            if not isinstance(metadata, dict):
                continue
            for model_id, info in metadata.items():
                key = _clean_model_id(model_id)
                rates = _extract_pricing_rates(info)
                if key and rates is not None:
                    table[key] = [float(rates[0]), float(rates[1]), float(rates[2])]
    # 用户覆盖层：有 db 时只读数据库落库值，避免进程全局旧覆盖污染当前库；
    # 无 db 时才回退到运行时热生效值。
    override_layers: list[dict[str, Any]] = []
    if db is not None:
        raw = db.get_setting('model_metadata_overrides')
        if isinstance(raw, dict):
            override_layers.append(raw)
    else:
        override_layers.append(get_model_pricing_overrides())
    for layer in override_layers:
        for model_id, value in layer.items():
            key = _clean_model_id(model_id)
            rates = _extract_pricing_rates(value)
            if key and rates is not None:
                table[key] = [float(rates[0]), float(rates[1]), float(rates[2])]
    # 最终统一校验：丢弃任何非法值，确保前端拿到的费率始终可直接参与计算。
    result: dict[str, list[float]] = {}
    for key, rates in table.items():
        values = [_metadata_price(item) for item in rates[:3]]
        if len(values) == 3 and all(item is not None for item in values):
            result[key] = [float(item) for item in values if item is not None]
    return result


def estimate_text_tokens(text: str) -> int:
    if not text:
        return 0
    # 批量编码在 C 层完成 ASCII 计数，与逐字符 ord 判断对所有 Unicode 完全等价。
    if text.isascii():
        ascii_chars = len(text)
        non_ascii = 0
    else:
        ascii_chars = len(text.encode("ascii", "ignore"))
        non_ascii = len(text) - ascii_chars
    return max(1, int(math.ceil(ascii_chars / 3.8 + non_ascii / 1.6)))


_DATE_SUFFIX_RE = re.compile(r"-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$")
_EFFORT_SUFFIX_RE = re.compile(r"-(?:minimal|low|medium|high|xhigh|max|ultra)$")


@functools.lru_cache(maxsize=1024)
def _model_lookup_keys_cached(raw: str) -> tuple[str, ...]:
    """缓存已归一化模型 ID 的候选键，避免重复剥离日期与思考档位后缀。"""
    if not raw:
        return ()
    candidates = [raw]
    tail = raw.rsplit('/', 1)[-1]
    if tail != raw:
        candidates.append(tail)
    keys: list[str] = []
    for cand in candidates:
        current = cand
        # 原实现最多剥离 3 轮日期 / 思考档位后缀，这里保持一致。
        for _ in range(4):
            if current and current not in keys:
                keys.append(current)
            nxt = _EFFORT_SUFFIX_RE.sub('', _DATE_SUFFIX_RE.sub('', current))
            if nxt == current:
                break
            current = nxt
    return tuple(keys)


def _model_lookup_keys(model: str) -> list[str]:
    """生成模型 ID 的查找候选：完整 ID、去 provider 前缀、去日期与档位后缀。"""
    return list(_model_lookup_keys_cached((model or '').strip().lower()))


def resolve_model_rates(engine: str, model: str, multiplier: float = 1.0) -> dict[str, Any]:
    keys = _model_lookup_keys_cached((model or '').strip().lower())
    overrides = _OVERRIDES_SNAPSHOT
    # 兼容测试或旧调用方直接改写覆盖表，长度不一致时重新取得同步快照。
    if len(overrides) != len(_MODEL_PRICING_OVERRIDES):
        overrides = get_model_pricing_overrides()
    rates: tuple[float, float, float] | None = None
    matched = ''
    source = 'builtin'
    # 运行时覆盖优先于内置表，两者共用同一套 ID 归一化规则。
    for key in keys:
        if key in overrides:
            rates, matched, source = overrides[key], key, 'override'
            break
    if rates is None:
        for key in keys:
            if key in MODEL_PRICING_PER_1M:
                rates, matched = MODEL_PRICING_PER_1M[key], key
                break
    known = rates is not None
    if rates is None:
        rates = (0., 0., 0.)
    return dict(matched_model=matched if known else '', pricing_known=known,
                source=source if known else 'none', multiplier=multiplier, usd_to_cny=7.25,
                in_per_1m=rates[0]*multiplier, cache_per_1m=rates[1]*multiplier,
                out_per_1m=rates[2]*multiplier)


def estimate_turn_cost_usd(engine: str, model: str, input_tokens: int, cached_tokens: int,
                           output_tokens: int, multiplier: float = 1.0) -> float:
    rates = resolve_model_rates(engine, model, multiplier)
    cached = min(input_tokens, max(0, cached_tokens))
    return round(((input_tokens-cached)*rates['in_per_1m'] + cached*rates['cache_per_1m']
                  + output_tokens*rates['out_per_1m']) / 1_000_000, 6)


def estimate_model_usage_cost_usd(
    engine: str,
    model_usage: dict[str, Any] | None,
    multiplier: float = 1.0,
) -> tuple[float, bool, list[dict[str, Any]]]:
    """按 modelUsage 中每个具体模型各自的单价分别计算费用并汇总。"""
    if not isinstance(model_usage, dict) or not model_usage:
        return 0.0, False, []
    total_cost = 0.0
    all_known = True
    breakdown: list[dict[str, Any]] = []
    for mname, stat in model_usage.items():
        if not isinstance(mname, str) or not isinstance(stat, dict):
            continue
        inp = int(stat.get('inputTokens') or stat.get('input_tokens') or stat.get('promptTokens') or 0)
        cache = int(stat.get('cacheReadInputTokens') or stat.get('cachedInputTokens') or stat.get('cached_tokens') or 0)
        create_cache = int(stat.get('cacheCreationInputTokens') or stat.get('cache_creation_input_tokens') or 0)
        # 若上报字段含独立缓存项，补齐到总输入口径以便按非缓存输入/缓存命中区分计费。
        if engine not in ('workbuddy', 'workbuddy_intl') and ('cacheReadInputTokens' in stat or 'cacheCreationInputTokens' in stat):
            inp += cache + create_cache
        out = int(stat.get('outputTokens') or stat.get('output_tokens') or stat.get('completionTokens') or 0)
        if inp <= 0 and out <= 0 and cache <= 0:
            continue
        rates = resolve_model_rates(engine, mname, multiplier)
        known = bool(rates['pricing_known'])
        cost = estimate_turn_cost_usd(engine, mname, inp, cache, out, multiplier) if known else 0.0
        if known:
            total_cost += cost
        else:
            # 任一 SKU 缺少单价时不得把漏算后的合计谎报为已知成本，交由调用方回退主模型费率或标记未知。
            all_known = False
        breakdown.append({
            'model': mname.strip(),
            'input_tokens': inp,
            'cached_tokens': min(inp, max(0, cache)),
            'output_tokens': out,
            'tokens': inp + out,
            'cost_usd': cost,
            'cost_known': known,
            'pricing': rates,
        })
    return round(total_cost, 6), bool(breakdown) and all_known, breakdown


def _split(total, weights):
    """按累计权重取整，最后一项吸收舍入尾差。"""
    if not weights:
        return []
    if not sum(weights):
        return [0] * (len(weights)-1) + [total]
    result, used, cumulative = [], 0, 0
    denominator = sum(weights)
    for weight in weights:
        cumulative += weight
        end = round(total * cumulative / denominator)
        result.append(end - used)
        used = end
    return result


def build_stage_metrics(engine, model, user_prompt='', final_prompt='', content='', thinking='',
                        tool_events=None, input_tokens=0, cached_tokens=0, output_tokens=0,
                        reasoning_tokens=0, cost_usd=0.0, exact_usage=False, duration_ms=0,
                        thinking_duration_ms=0, api_steps=None, current_phase='done', multiplier=1.0,
                        model_usage=None) -> dict[str, Any]:
    user, prompt, answer = map(estimate_text_tokens, (user_prompt, final_prompt, content))
    think = reasoning_tokens if reasoning_tokens > 0 else estimate_text_tokens(thinking)
    steps = [dict(index=index, id=item.get('id', ''), title=item.get('title', ''),
                  status=item.get('status', ''), arg_tokens=estimate_text_tokens(item.get('detail') or ''),
                  output_tokens=estimate_text_tokens(item.get('output') or ''),
                  duration_ms=int(item.get('duration_ms') or 0))
             for index, item in enumerate(tool_events or [], 1)]
    calls, results, tools_ms = (sum(item[key] for item in steps)
                                for key in ('arg_tokens', 'output_tokens', 'duration_ms'))
    inputs = max(0, input_tokens) if exact_usage or input_tokens > 0 else max(prompt, user)+results
    cache = min(inputs, max(cached_tokens, 0))
    outputs = max(0, output_tokens) if exact_usage or output_tokens > 0 else think+calls+answer
    if reasoning_tokens > 0:
        think = min(outputs, reasoning_tokens)
        calls, answer = _split(outputs-think, [calls, answer])
    else:
        think, calls, answer = _split(outputs, [think, calls, answer])
    feed = min(inputs//2 if prompt else inputs, results) if exact_usage or input_tokens > 0 else results
    base = inputs-feed
    rates = resolve_model_rates(engine, model, multiplier)
    ir, cr, outr = (rates[key] for key in ('in_per_1m','cache_per_1m','out_per_1m'))
    ctx_cache = min(cache, base)
    feed_cost = (feed-cache+ctx_cache)*ir + (cache-ctx_cache)*cr
    weights = [(base-ctx_cache)*ir + ctx_cache*cr, think*outr, calls*outr + feed_cost, answer*outr]
    # 优先按多模型 modelUsage 各自单价逐项算费；否则按当前模型对应单价算费。
    mu_cost, mu_known, mu_breakdown = estimate_model_usage_cost_usd(engine, model_usage, multiplier)
    if mu_breakdown and mu_known and (len(mu_breakdown) > 1 or not rates['pricing_known']):
        cost = mu_cost
        cost_known = True
    elif mu_breakdown and not mu_known:
        # 多模型用量中存在无法匹配单价的 SKU：回退主模型费率估算，但不谎报为精确已知成本。
        cost = estimate_turn_cost_usd(engine, model, inputs, cache, outputs, multiplier)
        cost_known = False
    else:
        cost = estimate_turn_cost_usd(engine, model, inputs, cache, outputs, multiplier)
        cost_known = bool(rates['pricing_known'])
    amounts = _split(round(cost*1_000_000), weights)
    ctx_cost, think_cost, tools_cost, answer_cost = [value/1_000_000 for value in amounts]
    step_weights = [(calls*outr*item['arg_tokens']/max(1,sum_args) if sum_args else 0)
                    + feed_cost*item['output_tokens']/max(1,results) for sum_args in [sum(x['arg_tokens'] for x in steps)] for item in steps]
    for item, value in zip(steps, _split(amounts[2], step_weights)):
        item['cost_usd'] = value/1_000_000
    phases = dict(
        context_input=dict(label='输入与上下文', tokens=base, cached_tokens=ctx_cache, prompt_tokens=min(base,user),
                           history_tokens=max(0,base-user), duration_ms=0, cost_usd=ctx_cost, estimated=True),
        thinking=dict(label='深度思考', tokens=think, chars=len(thinking or ''), duration_ms=int(thinking_duration_ms or 0),
                      cost_usd=think_cost, estimated=True),
        tools=dict(label='工具调用与回传', step_count=len(steps), call_tokens=calls, result_tokens=results,
                   feed_input_tokens=feed, cached_tokens=cache-ctx_cache, tokens=calls+feed, duration_ms=tools_ms, cost_usd=tools_cost, estimated=True, steps=steps),
        answer=dict(label='最终正文', tokens=answer, chars=len(content or ''), duration_ms=max(0,int(duration_ms or 0)-int(thinking_duration_ms or 0)-tools_ms),
                    cost_usd=answer_cost, estimated=True))
    usage_source = 'reported' if exact_usage else 'mixed' if any(step.get('exact_usage') for step in api_steps or []) else 'estimated'
    result = dict(exact_usage=bool(exact_usage), usage_source=usage_source, cost_known=cost_known,
                  current_phase=current_phase, total_tokens=inputs+outputs, input_tokens=inputs,
                  cached_tokens=cache, output_tokens=outputs, reasoning_tokens=think, cost_usd=cost, pricing=rates,
                  phases=phases, api_steps=list(api_steps or []))
    if mu_breakdown:
        result['model_breakdown'] = mu_breakdown
    return result
