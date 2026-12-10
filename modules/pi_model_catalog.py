"""安全加载 Pi 内置模型目录，并为独立网关补齐通用模型能力元数据。"""
from __future__ import annotations

import json
import os
import threading
from functools import lru_cache
from pathlib import Path
from typing import Any, Iterator

from .config import APP_ROOT
from .telemetry_core import normalize_model_metadata_overrides

# 优先读取环境变量指定的目录，否则回落到 APP_ROOT 下的 Pi 内置目录。
PI_AI_MODELS_DIR = Path(
    os.environ.get('HUB_PI_MODELS_DIR', '').strip()
    or APP_ROOT / ('.node24-global/lib/node_modules/@earendil-works/pi-coding-agent/'
                   'node_modules/@earendil-works/pi-ai/dist/providers/data')
)

# Step 5 正式版支持 low/medium/high/xhigh/max 五档推理强度；Step 5 Preview 仅支持至 high。
_STEP_5_SPEC = {
    'reasoning': True,
    'contextWindow': 1_000_000,
    'maxTokens': 65_536,
    'input': ['text', 'image'],
    'thinkingLevelMap': {
        'off': None,
        'minimal': None,
        'low': 'low',
        'medium': 'medium',
        'high': 'high',
        'xhigh': 'xhigh',
        'max': 'max',
    },
}
_STEP_5_PREVIEW_SPEC = {
    'reasoning': True,
    'contextWindow': 1_000_000,
    'maxTokens': 65_536,
    'input': ['text', 'image'],
    'thinkingLevelMap': {
        'off': None,
        'minimal': None,
        'low': 'low',
        'medium': 'medium',
        'high': 'high',
        'xhigh': None,
        'max': None,
    },
}
FALLBACK_MODEL_SPECS = {
    'step-5': _STEP_5_SPEC,
    'step-5-preview': _STEP_5_PREVIEW_SPEC,
}

_DIRECT_PROVIDERS = {
    'openai', 'anthropic', 'google', 'deepseek', 'zai', 'zai-coding-cn',
    'moonshotai', 'moonshotai-cn', 'minimax', 'minimax-cn', 'xai', 'mistral',
    'xiaomi', 'meta', 'kimi-coding', 'qwen-token-plan', 'qwen-token-plan-cn',
}
_AGGREGATOR_PROVIDERS = {
    'opencode', 'opencode-go', 'openrouter', 'vercel-ai-gateway', 'huggingface',
    'together', 'fireworks', 'groq', 'baseten', 'cerebras',
}
_THINKING_LEVELS = ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')

# 运行时能力覆盖表：清洗后的模型 ID -> 驼峰字段能力元数据。
_CAPABILITY_OVERRIDE_LOCK = threading.RLock()
_MODEL_CAPABILITY_OVERRIDES: dict[str, dict[str, Any]] = {}
# 标准化元数据字段与 Pi 能力字段的映射。
_CAPABILITY_FIELD_MAP = {
    'context_window': 'contextWindow',
    'max_tokens': 'maxTokens',
    'reasoning': 'reasoning',
    'input': 'input',
    'thinking_level_map': 'thinkingLevelMap',
}


def _first_value(metadata: dict[str, Any], *names: str) -> Any:
    """按下划线 / 驼峰两种命名取第一个非 None 值。"""
    for name in names:
        if name in metadata and metadata[name] is not None:
            return metadata[name]
    return None


def _copy_capability_entry(entry: dict[str, Any]) -> dict[str, Any]:
    return {key: (list(value) if isinstance(value, list)
                  else dict(value) if isinstance(value, dict) else value)
            for key, value in entry.items()}


def _copy_capability_overrides(overrides: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {key: _copy_capability_entry(value) for key, value in overrides.items()}


def set_model_capability_overrides(overrides: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    """整体替换运行时能力覆盖表，兼容标准化的 model_metadata_overrides。"""
    normalized: dict[str, dict[str, Any]] = {}
    if isinstance(overrides, dict):
        metadata_table: dict[str, Any] = {}
        for model_id, metadata in overrides.items():
            if not isinstance(metadata, dict):
                continue
            # 统一转成下划线字段名，交给通用标准化函数做严格校验。
            metadata_table[model_id] = {
                'context_window': _first_value(metadata, 'context_window', 'contextWindow'),
                'max_tokens': _first_value(metadata, 'max_tokens', 'maxTokens'),
                'reasoning': _first_value(metadata, 'reasoning'),
                'input': _first_value(metadata, 'input'),
                'thinking_level_map': _first_value(metadata, 'thinking_level_map', 'thinkingLevelMap'),
            }
        for model_id, metadata in normalize_model_metadata_overrides(metadata_table).items():
            entry = {target: metadata[field]
                     for field, target in _CAPABILITY_FIELD_MAP.items() if field in metadata}
            if entry:
                normalized[model_id] = entry
    with _CAPABILITY_OVERRIDE_LOCK:
        _MODEL_CAPABILITY_OVERRIDES.clear()
        _MODEL_CAPABILITY_OVERRIDES.update(normalized)
        return _copy_capability_overrides(_MODEL_CAPABILITY_OVERRIDES)


def get_model_capability_overrides() -> dict[str, dict[str, Any]]:
    """返回运行时能力覆盖表的副本。"""
    with _CAPABILITY_OVERRIDE_LOCK:
        return _copy_capability_overrides(_MODEL_CAPABILITY_OVERRIDES)


def _capability_override(raw_model: str) -> dict[str, Any] | None:
    """按 full / tail / family 顺序查找命中的能力覆盖。"""
    overrides = get_model_capability_overrides()
    if not overrides:
        return None
    normalized = raw_model.strip().lower()
    for key in (normalized, _tail(normalized), _family(normalized)):
        if key in overrides:
            return _copy_capability_entry(overrides[key])
    return None



def _positive_int(value: Any) -> int | None:
    return value if type(value) is int and value > 0 else None


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ''


def _tail(value: str) -> str:
    return value.rsplit('/', 1)[-1]


def _family(value: str) -> str:
    tail = _tail(value)
    for suffix in ('-preview', '-latest'):
        if tail.endswith(suffix):
            return tail[:-len(suffix)]
    return tail


def _provider_text(value: Any, fallback: str) -> str:
    if isinstance(value, dict):
        value = value.get('name') or value.get('id')
    return (_text(value) or fallback).lower()


def _safe_input(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    allowed = {item.lower() for item in value if isinstance(item, str)}
    return [kind for kind in ('text', 'image') if kind in allowed]


def _safe_thinking_map(value: Any) -> dict[str, str | None]:
    if not isinstance(value, dict):
        return {}
    result = {}
    for level in _THINKING_LEVELS:
        if level not in value:
            continue
        mapped = value[level]
        if mapped is None or (isinstance(mapped, str) and mapped.strip()):
            result[level] = mapped.strip() if isinstance(mapped, str) else None
    return result


def _capabilities(model: dict[str, Any]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    reasoning = model.get('reasoning')
    if type(reasoning) is bool:
        result['reasoning'] = reasoning
    context_window = _positive_int(model.get('contextWindow'))
    if context_window is not None:
        result['contextWindow'] = context_window
        max_tokens = _positive_int(model.get('maxTokens'))
        if max_tokens is not None and max_tokens <= context_window:
            result['maxTokens'] = max_tokens
    input_kinds = _safe_input(model.get('input'))
    if input_kinds:
        result['input'] = input_kinds
    if result.get('reasoning') is True:
        thinking_map = _safe_thinking_map(model.get('thinkingLevelMap'))
        if thinking_map:
            result['thinkingLevelMap'] = thinking_map
    return result


def _iter_models(data: Any) -> Iterator[tuple[dict[str, Any], Any, Any]]:
    if isinstance(data, list):
        for item in data:
            if isinstance(item, dict):
                yield item, None, None
        return
    if not isinstance(data, dict):
        return
    provider = data.get('provider')
    api = data.get('api')
    models = data.get('models')
    if isinstance(models, list):
        for item in models:
            if isinstance(item, dict):
                yield item, provider, api
        return
    if isinstance(models, dict):
        for model_id, item in models.items():
            if isinstance(item, dict):
                model = dict(item)
                model.setdefault('id', model_id)
                yield model, provider, api
        return
    if isinstance(data.get('id'), str):
        yield data, provider, api
        return
    for group_name, group in data.items():
        if not isinstance(group, dict):
            continue
        if isinstance(group.get('id'), str):
            yield group, group.get('provider') or provider, group.get('api') or api
            continue
        group_provider = group.get('provider') or provider
        group_api = group.get('api') or (group_name if isinstance(group_name, str) else api)
        for model_id, item in group.items():
            if isinstance(item, dict) and any(key in item for key in ('id', 'name', 'contextWindow', 'reasoning')):
                model = dict(item)
                fallback_id = model_id.removeprefix('chat:') if isinstance(model_id, str) else model_id
                model.setdefault('id', fallback_id)
                yield model, group_provider, group_api


def _candidate(model: dict[str, Any], inherited_provider: Any, inherited_api: Any,
               source: str) -> dict[str, Any] | None:
    model_id = _text(model.get('id'))
    if not model_id:
        return None
    model_type = _text(model.get('type')).lower()
    if model_type and model_type != 'chat':
        return None
    compat = model.get('compat') if isinstance(model.get('compat'), dict) else {}
    provider = _provider_text(model.get('provider') or inherited_provider, Path(source).stem)
    api = _text(model.get('api') or inherited_api).lower()
    return {
        'id': model_id,
        'name': _text(model.get('name')),
        'provider': provider,
        'api': api,
        'reasoning': model.get('reasoning'),
        'contextWindow': model.get('contextWindow'),
        'maxTokens': model.get('maxTokens'),
        'input': model.get('input'),
        'thinkingLevelMap': model.get('thinkingLevelMap'),
        'supportsReasoningEffort': compat.get('supportsReasoningEffort', model.get('supportsReasoningEffort')),
        'source': source,
    }


@lru_cache(maxsize=None)
def _load_catalog(directory: Path) -> tuple[dict[str, Any], ...]:
    try:
        paths = sorted((path for path in directory.glob('*.json') if not path.name.startswith('.')),
                       key=lambda path: path.name)
    except OSError:
        return ()
    result = []
    for path in paths:
        try:
            data = json.loads(path.read_text(encoding='utf8'))
        except (OSError, UnicodeError, ValueError, RecursionError):
            continue
        for model, provider, api in _iter_models(data):
            item = _candidate(model, provider, api, path.name)
            if item is not None:
                result.append(item)
    return tuple(result)


@lru_cache(maxsize=None)
def _catalog_index(directory: Path) -> dict[str, dict[str, tuple[dict[str, Any], ...]]]:
    index: dict[str, dict[str, list[dict[str, Any]]]] = {
        'full': {}, 'tail': {}, 'family': {},
    }
    for item in _load_catalog(directory):
        model_id = item['id'].lower()
        tail = _tail(model_id)
        family = _family(model_id)
        index['full'].setdefault(model_id, []).append(item)
        index['tail'].setdefault(tail, []).append(item)
        index['family'].setdefault(family, []).append(item)
    return {kind: {key: tuple(value) for key, value in entries.items()}
            for kind, entries in index.items()}


def _provider_rank(provider: str) -> int:
    if provider in _DIRECT_PROVIDERS:
        return 0
    if provider in _AGGREGATOR_PROVIDERS:
        return 1
    return 2


def _select_catalog(raw_model: str, api: str) -> dict[str, Any] | None:
    directory = Path(PI_AI_MODELS_DIR)
    index = _catalog_index(directory)
    normalized = raw_model.lower()
    tail = _tail(normalized)
    family = _family(normalized)
    candidates = (index['full'].get(normalized) or index['tail'].get(tail)
                  or index['family'].get(family) or ())
    if not candidates:
        return None
    target_api = api.strip().lower()

    def sort_key(item: dict[str, Any]) -> tuple[int, int, int, str, str, str]:
        valid_thinking = bool(_safe_thinking_map(item['thinkingLevelMap']))
        supported = item['supportsReasoningEffort'] is not False
        return (
            0 if item['api'] == target_api else 1,
            _provider_rank(item['provider']),
            0 if supported and valid_thinking else 1,
            item['provider'],
            item['id'].lower(),
            item['source'],
        )

    return min(candidates, key=sort_key)


def _fallback_spec(raw_model: str) -> dict[str, Any] | None:
    normalized = raw_model.lower()
    tail = _tail(normalized)
    family = _family(normalized)
    spec = (FALLBACK_MODEL_SPECS.get(normalized) or FALLBACK_MODEL_SPECS.get(tail)
            or FALLBACK_MODEL_SPECS.get(family))
    if spec is None:
        return None
    return {
        'reasoning': spec['reasoning'],
        'contextWindow': spec['contextWindow'],
        'maxTokens': spec['maxTokens'],
        'input': list(spec['input']),
        'thinkingLevelMap': dict(spec['thinkingLevelMap']),
    }


def _configured_window(raw_model: str) -> int | None:
    from .config import MODEL_CONTEXT_WINDOWS

    if not isinstance(MODEL_CONTEXT_WINDOWS, dict):
        return None
    direct = _positive_int(MODEL_CONTEXT_WINDOWS.get(raw_model))
    if direct is not None:
        return direct
    for entries in MODEL_CONTEXT_WINDOWS.values():
        if isinstance(entries, dict):
            window = _positive_int(entries.get(raw_model))
            if window is not None:
                return window
    return None


def build_pi_model_entry(raw_model: str, api: str) -> dict:
    raw = str(raw_model)
    selected = _select_catalog(raw, api)
    fallback = _fallback_spec(raw)
    entry = {'id': raw, 'name': raw}
    if selected is not None:
        entry.update(_capabilities(selected))
        # 内置目录缺少 thinkingLevelMap（如聚合商条目里的 step-5）时，回补兜底规格的推理强度映射。
        if (entry.get('reasoning') is True and 'thinkingLevelMap' not in entry
                and fallback is not None and fallback.get('thinkingLevelMap')):
            entry['thinkingLevelMap'] = dict(fallback['thinkingLevelMap'])
    elif fallback is not None:
        entry.update(fallback)
    if 'contextWindow' not in entry:
        window = _configured_window(raw)
        if window is not None:
            entry['contextWindow'] = window
    # 最后叠加用户自定义能力覆盖，使新模型无需改代码即可获得完整元数据。
    override = _capability_override(raw)
    if override:
        entry.update(override)
        window = entry.get('contextWindow')
        max_tokens = entry.get('maxTokens')
        # 覆盖窗口后仍需保证输出上限不超过上下文窗口。
        if type(window) is int and type(max_tokens) is int and max_tokens > window:
            entry['maxTokens'] = window
    return entry


def thinking_levels_from_entry(entry: dict[str, Any] | None) -> list[str]:
    """按 pi-ai getSupportedThinkingLevels 规则反推前端可选深度列表（含默认空档）。"""
    if not isinstance(entry, dict) or entry.get('reasoning') is not True:
        return ['']
    thinking_map = _safe_thinking_map(entry.get('thinkingLevelMap'))
    levels: list[str] = []
    for level in _THINKING_LEVELS:
        if level in thinking_map and thinking_map[level] is None:
            continue
        if level in ('xhigh', 'max') and level not in thinking_map:
            continue
        levels.append(level)
    return ['', *levels]


def _select_provider_catalog(provider: str, model_id: str) -> dict[str, Any] | None:
    """按 provider + model_id 精确查找 pi-ai 内置目录条目。"""
    target_provider = provider.strip().lower()
    target_model = model_id.strip().lower()
    if not target_provider or not target_model:
        return None
    for item in _load_catalog(Path(PI_AI_MODELS_DIR)):
        if item['provider'] == target_provider and item['id'].lower() == target_model:
            return item
    return None


def pi_model_efforts(raw_model: str, api: str = '') -> list[str]:
    """返回指定 Pi 模型（支持 provider/model 与网关裸模型名）真实支持的思考深度列表。"""
    text = str(raw_model or '').strip()
    if not text:
        return ['']
    if text.startswith('tailai_gateway/'):
        text = text.removeprefix('tailai_gateway/')
    elif '/' in text:
        provider, _, model_id = text.partition('/')
        exact = _select_provider_catalog(provider, model_id)
        if exact is not None:
            entry: dict[str, Any] = {'id': model_id, 'name': model_id}
            entry.update(_capabilities(exact))
            fallback = _fallback_spec(model_id)
            if (entry.get('reasoning') is True and 'thinkingLevelMap' not in entry
                    and fallback is not None and fallback.get('thinkingLevelMap')):
                entry['thinkingLevelMap'] = dict(fallback['thinkingLevelMap'])
            override = _capability_override(text) or _capability_override(model_id)
            if override:
                entry.update(override)
            return thinking_levels_from_entry(entry)
    return thinking_levels_from_entry(build_pi_model_entry(text, api))
