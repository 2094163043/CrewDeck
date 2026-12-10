"""通过本机原生客户端运行有界子任务。"""

import argparse
import asyncio
import contextlib
import inspect
import json
import math
import os
import re
import select
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Callable

# 模块入口与包内导入共用同一个写锁上下文。
if __name__ == '__main__' and __package__:
    sys.modules.setdefault(f'{__package__}.subagent_harness', sys.modules[__name__])

from . import account_failover as af
from . import config as hub_config
from . import engine_accounts as ea
from . import gateway_bridge as gb
from . import local_media as lm_mod
from . import cli_runners as cli
from . import cli_platform
from . import custom_providers as providers
from . import pi_model_catalog as pmc
from . import usage_core
from . import workbuddy_models as wb
from .config import DB_PATH, ENGINE_SPECS, HOME_DIR, resolve_effective_exit_id
from .db import HubDatabase
from .exit_proxy import LocalExitProxyRouter
from .turn_control import TURN_CTX_FILE_ENV, apply_turn_context_to_env, channel_cli_preference, get_turn_env

ALIASES = {
    'codex': ('codex', 'openai', 'gpt54', 'gpt-5.4', '6.2astra', '62astra', 'gpt-6.2-astra', 'astra'),
    'claude': ('claude', 'claude-code', 'anthropic', 'opus', 'sonnet', 'haiku'),
    'agy': ('agy', 'antigravity', 'gemini'), 'droid': ('droid', 'factory'),
    'kimi': ('kimi',), 'glm': ('glm',), 'workbuddy': ('workbuddy', 'wb'), 'muse': ('muse',),
    'pi': ('pi',), 'openclaw': ('openclaw', 'open-claw', 'claw'),
    'deepseek': ('deepseek', 'dsh', 'deepseek-harness'),
}

# 自定义子代理别名：运行时通过 set_custom_subagent_aliases() 覆盖，值为 (引擎, 模型) 二元组。
_CUSTOM_ALIASES_RUNTIME: dict[str, tuple[str, str]] = {}
_ALIAS_NAME_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z')
_ALIAS_ENGINE_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z')

# AGY 同账号主审子做可直通的原生 Orchestrator 模型映射。
_DEFAULT_NATIVE_ORCHESTRATOR_SPEC = {
    'engine': 'agy',
    'sub_models': ['gemini-4-hydrogen'],
    'models': {
        'gemini-4-neon': {'model': 'gemini-pro-orchestrator-neon', 'short': 'Neon', 'label': 'Orchestrator (Neon)'},
        'gemini-4-carbon': {'model': 'gemini-pro-orchestrator', 'short': 'Carbon', 'label': 'Orchestrator (Carbon)'},
        'gemini-4-argon': {'model': 'gemini-pro-orchestrator-argon', 'short': 'Argon', 'label': 'Orchestrator (Argon)'},
    },
}
# 兼容旧导入：保留原有的主模型 -> native_model 映射视图。
_AGY_NATIVE_ORCHESTRATOR_MODELS = {
    name: entry['model'] for name, entry in _DEFAULT_NATIVE_ORCHESTRATOR_SPEC['models'].items()
}


def get_native_orchestrator_spec(db=None) -> dict[str, Any]:
    """返回后端统一维护的原生编排规格；环境变量可覆写，非法配置静默回退默认值。"""
    default = {
        'engine': _DEFAULT_NATIVE_ORCHESTRATOR_SPEC['engine'],
        'sub_models': list(_DEFAULT_NATIVE_ORCHESTRATOR_SPEC['sub_models']),
        'models': {name: dict(entry) for name, entry in _DEFAULT_NATIVE_ORCHESTRATOR_SPEC['models'].items()},
    }
    raw = os.environ.get('HUB_NATIVE_ORCHESTRATOR_JSON', '').strip()
    if not raw:
        return default
    try:
        payload = json.loads(raw)
    except (ValueError, TypeError, RecursionError):
        return default
    if not isinstance(payload, dict):
        return default

    spec = default
    if 'engine' in payload:
        engine = payload['engine']
        if not isinstance(engine, str) or not engine.strip():
            return default
        spec['engine'] = engine.strip()
    if 'sub_models' in payload:
        sub_models = payload['sub_models']
        if not isinstance(sub_models, list) or any(not isinstance(item, str) or not item.strip() for item in sub_models):
            return default
        spec['sub_models'] = [item.strip() for item in sub_models]
    if 'models' in payload:
        models = payload['models']
        if not isinstance(models, dict):
            return default
        normalized = {}
        for name, entry in models.items():
            if not isinstance(name, str) or not name.strip() or not isinstance(entry, dict):
                return default
            if any(not isinstance(entry.get(field), str) or not entry[field].strip() for field in ('model', 'short', 'label')):
                return default
            normalized[name.strip()] = {field: entry[field].strip() for field in ('model', 'short', 'label')}
        spec['models'] = normalized
    return spec

# 早停回交标记：子代理在正文中输出该标记，主审据此重新规划而不是继续返工。
REPLAN_MARKER = '[NEED_REPLAN]'
# 连续同类工具失败的早停阈值：末尾连续失败达到该次数就回交主审。
_REPEATED_FAILURE_THRESHOLD = 3
# 运行中检查点的工具事件里程碑：每跨过 12 的倍数写一次进度快照。
_CHECKPOINT_TOOL_INTERVAL = 12
# 信号文件 run_id 白名单：只允许字母数字与 _-，从入口阻断路径穿越。
_SIGNAL_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
# Pi 混池路由 400 的默认退避时间；单测可临时置零以验证重试次数而不真实等待。
_PI_ROUTING_400_RETRY_DELAY = 1.5


def _normalize_alias_entry(name, value) -> tuple[str, tuple[str, str]] | None:
    """校验单条自定义别名，返回 (小写别名, (引擎, 模型))；非法返回 None。"""
    alias = str(name or '').strip().lower()
    if not _ALIAS_NAME_RE.fullmatch(alias):
        return None
    text = str(value or '').strip()
    engine, sep, model = text.partition(':')
    engine = engine.strip()
    model = model.strip() if sep else ''
    if not _ALIAS_ENGINE_RE.fullmatch(engine):
        return None
    return alias, (engine, model)


def _normalize_alias_mapping(data) -> dict[str, tuple[str, str]]:
    """批量校验别名映射，跳过非法条目。"""
    result = {}
    for name, value in (data.items() if isinstance(data, dict) else ()):
        entry = _normalize_alias_entry(name, value)
        if entry:
            result[entry[0]] = entry[1]
    return result


def _parse_custom_alias_json(raw) -> dict[str, tuple[str, str]]:
    """解析环境变量 HUB_SUBAGENT_ALIASES_JSON（{alias: 'engine' 或 'engine:model'}），跳过非法条目。"""
    text = str(raw or '').strip()
    if not text or not text.startswith('{'):
        return {}
    try:
        data = json.loads(text)
    except (ValueError, RecursionError):
        return {}
    return _normalize_alias_mapping(data)


def _custom_alias_table(db: HubDatabase | None = None) -> dict[str, tuple[str, str]]:
    """合并自定义别名：环境变量 < db 设置 workbench_customization.subagent_aliases < 运行时设置。"""
    merged = _parse_custom_alias_json(os.environ.get('HUB_SUBAGENT_ALIASES_JSON', ''))
    customization = db.get_setting('workbench_customization') if db is not None else None
    if isinstance(customization, dict) and isinstance(customization.get('subagent_aliases'), dict):
        merged.update(_normalize_alias_mapping(customization['subagent_aliases']))
    merged.update(_CUSTOM_ALIASES_RUNTIME)
    return merged


def _format_alias(entry: tuple[str, str]) -> str:
    engine, model = entry
    return f'{engine}:{model}' if model else engine


def set_custom_subagent_aliases(aliases) -> dict[str, str]:
    """覆盖运行时自定义子代理别名表；任何非法条目都会拒绝整个设置，不影响已有别名。"""
    if not isinstance(aliases, dict):
        raise ValueError('自定义子代理别名必须是 {别名: 引擎或引擎:模型} 对象')
    normalized = {}
    for name, value in aliases.items():
        entry = _normalize_alias_entry(name, value)
        if entry is None:
            raise ValueError(f'非法的子代理别名映射：{name!r}；仅允许字母数字与 ._-，值形如 engine 或 engine:model')
        normalized[entry[0]] = entry[1]
    _CUSTOM_ALIASES_RUNTIME.clear()
    _CUSTOM_ALIASES_RUNTIME.update(normalized)
    return get_custom_subagent_aliases()


def get_custom_subagent_aliases(db: HubDatabase | None = None) -> dict[str, str]:
    """返回当前生效的自定义子代理别名（别名 -> engine 或 engine:model）。"""
    return {name: _format_alias(entry) for name, entry in _custom_alias_table(db).items()}


@contextlib.contextmanager
def _settings_db(db):
    if db is None and DB_PATH.exists():
        with contextlib.closing(HubDatabase(DB_PATH, read_only=True)) as owned:
            yield owned
    else:
        yield db


def resolve_harness_spec(raw_harness: str, model: str = '', effort: str = '', db: HubDatabase | None = None) -> tuple[str, str, str]:
    raw = raw_harness.strip()
    alias = raw.lower()
    for engine, names in ALIASES.items():
        if alias in names:
            if 'astra' in alias:
                implicit = 'gpt-6.2-astra'
            elif alias in ('gpt54', 'gpt-5.4'):
                implicit = 'gpt-5.4'
            elif alias in ('opus', 'sonnet', 'haiku'):
                implicit = alias
            else:
                implicit = ''
            return engine, model.strip() or implicit, effort.strip()
    with _settings_db(db) as settings:
        # 自定义别名优先于渠道 id / 名称，便于把常用组合固化成一个短名。
        custom = _custom_alias_table(settings)
        if alias in custom:
            engine, implicit = custom[alias]
            return engine, model.strip() or implicit, effort.strip()
        catalog = list(providers.list_custom_providers(settings, include_secret=False)) if settings else []
        for provider in catalog:
            if raw == provider['id'] or alias == provider['name'].lower():
                chosen = model.strip() or provider.get('default_model', '')
                if chosen and provider.get('models') and chosen not in provider['models']:
                    raise ValueError(f'模型 {chosen} 不在渠道「{provider["name"]}」的模型列表中，未自动改用其他模型')
                return provider['id'], chosen, effort.strip()
        # 名称精确等于某个自定义渠道已配置的模型时，反查该模型所属渠道。
        if raw:
            for provider in catalog:
                models = [str(item) for item in provider.get('models') or []]
                if raw in models:
                    return provider['id'], model.strip() or raw, effort.strip()
                matched = next((item for item in models if item.lower() == alias), '')
                if matched:
                    return provider['id'], model.strip() or matched, effort.strip()
    raise ValueError('未知子代理引擎或渠道已删除')


def resolve_default_subagent(raw: str = '', db: HubDatabase | None = None, *, strict: bool = False) -> str:
    value = str(raw or '').strip() or (get_turn_env('TAILAI_DEFAULT_SUBAGENT') or '').strip()
    with _settings_db(db) as settings:
        if not value and settings:
            value = (settings.get_setting('ui_prefs') or {}).get('default_subagent')
        try:
            return resolve_harness_spec(str(value or 'codex'), db=settings)[0]
        except ValueError:
            if strict:
                raise ValueError(f'默认子代理「{value}」无效或渠道已删除，请在设置中重新选择；系统未自动改用其他引擎')
            return 'codex'


def clamp_review_rounds(value):
    try:
        return max(1, min(int(value), 3))
    except (ValueError, TypeError, OverflowError):
        return 2


def clamp_delegate_max_parallel(value) -> int:
    try:
        level = 4 if isinstance(value, bool) else int(value)
    except (TypeError, ValueError, OverflowError):
        return 4
    if level <= 1:
        return 1
    return 2 if level == 2 else 4


def clamp_lock_wait_sec(value) -> int:
    try:
        seconds = 180 if isinstance(value, bool) else int(value)
    except (TypeError, ValueError, OverflowError):
        return 180
    return max(30, min(seconds, 300))


# 子代理运行参数的出厂默认值：后端校验、派单、提示词与前端展示统一读这一份，用户设置存于 ui_prefs 并优先生效。
SUBAGENT_RUNTIME_DEFAULTS = {
    'subagent_step_timeout': 180,
    'default_subagent_timeout': 900,
    'subagent_verify_rounds': 2,
    'delegate_review_rounds': 2,
    'delegate_direct_max_files': 2,
}
# 取值范围（含端点）：单步活跃超时 1~10 分钟，整单上限 3~30 分钟，验收复审 0 为关闭。
SUBAGENT_RUNTIME_LIMITS = {
    'subagent_step_timeout': (60, 600),
    'default_subagent_timeout': (180, 1800),
    'subagent_verify_rounds': (0, 3),
    'delegate_review_rounds': (1, 3),
    'delegate_direct_max_files': (0, 3),
}
SUBAGENT_TIMEOUT_ERROR = '子任务整单耗时达到上限'
SUBAGENT_STEP_TIMEOUT_ERROR = '子任务单步执行超时'
SUBAGENT_IDLE_ERROR = '子任务连续无输出超时（判定卡死）'


class SubagentStepTimeout(Exception):
    """子代理单步活跃超时：连续无输出（卡死）或单个运行中工具长时间无进展。"""

    def __init__(self, kind: str = 'idle', tool_title: str = ''):
        super().__init__(tool_title or kind)
        self.kind = kind
        self.tool_title = tool_title


# 兼容旧引用别名
SubagentIdleStall = SubagentStepTimeout


def clamp_runtime_value(key: str, value) -> int:
    """把运行参数归一到合法整数；缺省、非法或布尔值回落出厂默认值。"""
    default = SUBAGENT_RUNTIME_DEFAULTS[key]
    low, high = SUBAGENT_RUNTIME_LIMITS[key]
    try:
        number = default if value is None or isinstance(value, bool) or str(value).strip() == '' else int(float(str(value).strip()))
    except (TypeError, ValueError, OverflowError):
        number = default
    return max(low, min(number, high))


def resolve_subagent_runtime(db=None, overrides: dict | None = None) -> dict[str, int]:
    """按「显式覆盖 > 用户设置 > 出厂默认」解析全部运行参数。"""
    with _settings_db(db) as settings:
        prefs = (settings.get_setting('ui_prefs') or {}) if settings else {}
    resolved = {}
    for key in SUBAGENT_RUNTIME_DEFAULTS:
        raw = (overrides or {}).get(key)
        resolved[key] = clamp_runtime_value(key, prefs.get(key) if raw is None else raw)
    return resolved


def resolve_delegate_max_parallel(db=None, max_parallel=None) -> int:
    if max_parallel is None:
        max_parallel = get_turn_env('TAILAI_DELEGATE_MAX_PARALLEL')
        if max_parallel is None or not str(max_parallel).strip():
            with _settings_db(db) as settings:
                prefs = (settings.get_setting('ui_prefs') or {}) if settings else {}
                max_parallel = prefs.get('delegate_max_parallel')
    return clamp_delegate_max_parallel(max_parallel)


def resolve_lock_wait_sec(db=None, lock_wait_sec=None) -> int:
    if lock_wait_sec is None:
        raw_env = get_turn_env('TAILAI_SUBAGENT_LOCK_WAIT_SEC')
        if raw_env is not None and str(raw_env).strip():
            try:
                return clamp_lock_wait_sec(int(float(raw_env)))
            except (TypeError, ValueError, OverflowError):
                pass
        with _settings_db(db) as settings:
            prefs = (settings.get_setting('ui_prefs') or {}) if settings else {}
            lock_wait_sec = prefs.get('subagent_lock_wait_sec')
    return clamp_lock_wait_sec(lock_wait_sec)


def delegate_parallel_strategy(max_parallel, paths_option='--allowed-paths') -> str:
    level = clamp_delegate_max_parallel(max_parallel)
    if level == 1:
        return '并行策略：串行单路（每次仅派 1 个子代理，完成后再派下一单）。'
    if level == 2:
        return ('并行策略：适度并行（任务可拆为独立子模块时，优先拆成最多 2 个子代理并行执行；'
                f'只读排查与互不重叠的修改可并发派单，写任务必须通过 {paths_option} 精确指定互不重叠的文件/目录，'
                '公共构建产物或 README 等汇总文件留到最后单步收口）。')
    return ('并行策略：积极并行（能拆成独立子任务就尽量拆开并行，最多同时派 4 个子代理；'
            f'只读排查与互不重叠的修改优先并发派单，每个写任务必须通过 {paths_option} 精确指定互不重叠的文件/目录，'
            '公共构建产物或 README 等汇总文件留到最后单步收口，避免撞锁）。')


def resolve_account(db, engine, account, *, allow_initial_default=False):
    items = ea.accounts(db, engine)['items']
    if any(item['id'] == account for item in items):
        return account
    if allow_initial_default and account == ea.DEFAULT and not items:
        return ea.DEFAULT
    matches = [item['id'] for item in items if item['name'] == account]
    if len(matches) == 1:
        return matches[0]
    if matches:
        raise ValueError('该引擎存在同名账号，请指定账号 ID')
    raise ValueError('该引擎下找不到指定的子代理账号')


def _channel_binding(db, provider_id, model, account):
    provider = providers.get_custom_provider(db, provider_id, include_secret=False)
    matches = [binding for binding in gb.find_bindings_for_provider(db, provider_id)
               if binding[0] in ENGINE_SPECS]
    if not matches:
        name = provider['name'] if provider else provider_id
        raise ValueError(f'渠道「{name}」尚未挂载到任何 CLI 引擎，请先将其挂载到 Codex / Claude Code / Factory Droid / Pi 后再使用')
    if account:
        by_id = [(engine, key) for engine, key, _ in matches if key == account]
        by_name = [(engine, key) for engine, key, row in matches if row['name'] == account]
        selected = by_id or by_name
        if len(selected) == 1:
            return selected[0]
        if selected:
            raise ValueError('该渠道存在同名账号，请指定账号 ID')
        raise ValueError('该渠道下找不到指定的子代理账号')
    preferred = channel_cli_preference(provider['protocol'], model or provider['default_model'])
    if model.startswith('custom:TailAI-Gateway-'):
        preferred = 'droid'
    elif model.startswith('tailai_gateway/'):
        preferred = 'pi'
    order = (preferred, 'pi', 'droid', 'codex', 'claude')
    matches.sort(key=lambda item: (order.index(item[0]) if item[0] in order else len(order),
                                   item[1] != ea.active(db, item[0])))
    return matches[0][:2]


def _resolve_gateway_model_account(db, engine: str, model: str, current_account: str) -> str:
    """按 Pi 网关模型反查仍绑定对应渠道的账号，避免默认原生账号误接网关模型。"""
    if db is None or engine != 'pi' or not str(model or '').startswith('tailai_gateway/'):
        return current_account
    raw_model = str(model or '').removeprefix('tailai_gateway/')
    bound = gb.bindings(db).get('pi', {})
    if not isinstance(bound, dict):
        return current_account

    def supports(row) -> bool:
        """绑定目录优先看 models，旧数据缺失时回退到单个 model。"""
        if not isinstance(row, dict):
            return False
        models = row.get('models') or [row.get('model')]
        if isinstance(models, str):
            models = [models]
        return isinstance(models, (list, tuple, set)) and raw_model in models

    # 当前账号已能提供该模型时保持原选择，避免无故改派。
    if supports(bound.get(current_account)):
        return current_account
    group = ea.accounts(db, 'pi')
    active_account = str(group.get('active') or '')
    first_match = ''
    # 严格按账号索引顺序检索；活跃匹配项优先，否则返回首个有效匹配项。
    for item in group.get('items') or []:
        account_id = str(item.get('id') or '') if isinstance(item, dict) else ''
        row = bound.get(account_id)
        if not account_id or not supports(row):
            continue
        provider_id = str(row.get('provider_id') or '')
        if not provider_id or not providers.get_custom_provider(db, provider_id, include_secret=False):
            # 渠道已删除的陈旧绑定不能作为可执行账号。
            continue
        if account_id == active_account:
            return account_id
        if not first_match:
            first_match = account_id
    return first_match or current_account


def resolve_default_subagent_config(db: HubDatabase | None = None, *, harness: str = '', model: str = '', effort: str = '',
                                    timeout: int | float | None = None, review_rounds: int | None = None,
                                    strict: bool = False, account: str = '') -> dict[str, Any]:
    with _settings_db(db) as settings:
        prefs = settings.get_setting('ui_prefs') or {} if settings else {}
        default = resolve_default_subagent(db=settings, strict=strict and not harness.strip())
        engine, implicit, _ = resolve_harness_spec(harness.strip() or default, db=settings)
        if engine.startswith('custom_') and gb.find_bindings_for_provider(settings, engine):
            implicit = ''
        saved = (prefs.get('subagent_models') or {}).get(engine, {})
        default_account = prefs.get('default_subagent_account') if engine == default else ''
        env_account = (get_turn_env('TAILAI_DEFAULT_SUBAGENT_ACCOUNT') if engine == default else '') or ''
        # 未显式指定账号且环境变量为空时，优先采用该引擎的子代理锁定账号；
        # 未锁定时完整保留原有 fallback 顺序，确保旧单测行为不变。
        locked_account = ''
        if not account and not env_account:
            lock_getter = getattr(af, 'get_subagent_locked_account', None)
            if callable(lock_getter) and settings is not None:
                try:
                    locked_account = str(lock_getter(settings, engine) or '').strip()
                except Exception:
                    locked_account = ''
        chosen_account = (account or locked_account or env_account or default_account
                          or saved.get('account') or '').strip()
        def pick(key, explicit):
            env = get_turn_env('TAILAI_DEFAULT_SUBAGENT_' + key.upper()) if engine == default else ''
            fallback = prefs.get('default_subagent_' + key) if engine == default else ''
            per_engine = saved.get(key)
            if default_account and chosen_account == default_account and saved.get('account') != chosen_account:
                per_engine = None
            return (explicit or env or per_engine or fallback or '').strip()
        try:
            seconds = int(timeout if timeout is not None else get_turn_env('TAILAI_DEFAULT_SUBAGENT_TIMEOUT')
                          or prefs.get('default_subagent_timeout') or SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout'])
        except (ValueError, TypeError, OverflowError):
            seconds = SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout']
        config = dict(harness=engine, model=pick('model', model or (implicit if harness and engine in ALIASES else '')) or implicit,
                      effort=pick('effort', effort), timeout=clamp_runtime_value('default_subagent_timeout', seconds),
                      review_rounds=clamp_review_rounds(review_rounds if review_rounds is not None else
                          get_turn_env('TAILAI_DELEGATE_REVIEW_ROUNDS') or prefs.get('delegate_review_rounds',
                              SUBAGENT_RUNTIME_DEFAULTS['delegate_review_rounds'])))
        if (not chosen_account and not account and not locked_account and engine == 'pi'
                and config['model'].startswith('tailai_gateway/')):
            # 默认偏好未写账号时，按网关模型反查绑定账号，供配置解析与正式执行共用。
            current_account = ea.active(settings, engine) if settings is not None else ea.DEFAULT
            resolved_account = _resolve_gateway_model_account(settings, engine, config['model'], current_account)
            if resolved_account:
                config['account'] = resolved_account
        if chosen_account:
            if not account and chosen_account == ea.DEFAULT:
                chosen_account = gb.canonical_account(settings, engine, chosen_account)
            config['account'] = (resolve_account(settings, engine, chosen_account) if engine in ALIASES else
                                 _channel_binding(settings, engine, config['model'], chosen_account)[1])
        return config


try:
    from . import subagent_snapshot as snap_mod
except ImportError:
    snap_mod = None

try:
    from . import upstream_keepalive_proxy as keepalive_mod
except ImportError:
    keepalive_mod = None

# 每 20 次正常收尾触发一次陈旧快照回收，避免阻塞子代理返回。
_SNAPSHOT_PRUNE_CALLS = 0


def _schedule_snapshot_prune(snap_root) -> None:
    """低概率回收历史快照；失败只记录，不改变子代理业务结果。"""
    global _SNAPSHOT_PRUNE_CALLS
    _SNAPSHOT_PRUNE_CALLS += 1
    if snap_mod is None or _SNAPSHOT_PRUNE_CALLS % 20:
        return
    try:
        snap_mod.prune_expired_snapshots(snap_root, force=True)
    except Exception as exc:
        print(f'历史快照回收失败：{exc}', file=sys.stderr)


_TASK_KINDS = ('implement', 'review', 'debug')
# 直连出口默认值：配置模块可定义 DEFAULT_DIRECT_EXIT_ID 覆盖，未定义时使用 direct。
_DIRECT_EXIT_FALLBACK = 'direct'


def _default_direct_exit() -> str:
    """读取配置模块的直连出口常量，缺省回落到 direct。"""
    return str(getattr(hub_config, 'DEFAULT_DIRECT_EXIT_ID', _DIRECT_EXIT_FALLBACK) or _DIRECT_EXIT_FALLBACK)


_ESCALATE_ORDER = ('minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')


def resolve_model_efforts(engine: str, model: str = '', *, db=None, account: str = '') -> list[str]:
    """解析目标引擎与模型真实支持的思考深度列表（含默认空档）。"""
    eng = str(engine or '').strip().lower()
    mod = str(model or '').strip()
    if not eng:
        return []
    if eng in gb.CONFIG and db is not None:
        bound_map = gb.bindings(db).get(eng, {}) if isinstance(gb.bindings(db), dict) else {}
        acct = str(account or '').strip()
        if not acct:
            try:
                acct = ea.active(db, eng)
            except Exception:
                acct = ''
        row = bound_map.get(acct) if acct and isinstance(bound_map, dict) else None
        if isinstance(row, dict):
            raw_mod = gb.raw_model_for_binding(eng, row, mod)
            return gb.gateway_model_efforts(eng, raw_mod, row.get('protocol') or 'openai')
    if eng == 'pi' and mod:
        return pmc.pi_model_efforts(mod)
    if eng == 'workbuddy' and mod:
        spec = ENGINE_SPECS.get('workbuddy') or {}
        binary = spec.get('binary') or ''
        try:
            acct = str(account or '').strip() or (ea.active(db, 'workbuddy') if db is not None else ea.DEFAULT)
            home = ea.home('workbuddy', acct, ea._default_home('workbuddy'))
            wb_efforts = wb.model_efforts(home, binary, mod)
            if wb_efforts is not None:
                return list(wb_efforts)
        except Exception:
            pass
    if eng in ('droid', 'codex') and mod and db is not None:
        cache_key = ('droid_last_discovered_models' if eng == 'droid'
                     else ea.scoped('codex_last_discovered_models', str(account or '').strip() or ea.active(db, 'codex')))
        cached = db.get_setting(cache_key) or []
        if isinstance(cached, list):
            for item in cached:
                if isinstance(item, dict) and item.get('id') == mod and isinstance(item.get('efforts'), list):
                    return list(item['efforts'])
    spec = ENGINE_SPECS.get(eng) or {}
    if mod:
        for preset in spec.get('preset_models') or ():
            if isinstance(preset, dict) and preset.get('id') == mod and isinstance(preset.get('efforts'), list):
                return list(preset['efforts'])
    return list(spec.get('efforts') or [])


def escalate_effort(effort: str, engine: str = '', *, model: str = '', efforts=None, db=None, account: str = '') -> str:
    """按目标模型真实支持的思考深度阶梯升档；无模型上下文时保持历史兼容行为。"""
    level = (effort or '').strip().lower()
    if efforts is None and engine and (model or db is not None):
        efforts = resolve_model_efforts(engine, model, db=db, account=account)
    if efforts is not None:
        raw_set = {str(item or '').strip().lower() for item in efforts}
        supported = [lvl for lvl in _ESCALATE_ORDER if lvl in raw_set]
        if not supported:
            return ''
        if level in ('', 'none', 'off'):
            return 'high' if 'high' in supported else supported[-1]
        if level in _ESCALATE_ORDER:
            cur_idx = _ESCALATE_ORDER.index(level)
            high_idx = _ESCALATE_ORDER.index('high')
            if cur_idx < high_idx and 'high' in supported:
                return 'high'
            for cand in supported:
                if _ESCALATE_ORDER.index(cand) > cur_idx:
                    return cand
            return supported[-1]
        return supported[-1]
    if level in ('', 'none', 'minimal', 'low', 'medium'):
        return 'high'
    if level == 'high':
        return 'max' if engine in ('claude', 'glm') else 'xhigh'
    return level


# agy 模型名以深度后缀结尾时，剥离后才能比较基模型是否相同。
_AGY_EFFORT_SUFFIX_RE = re.compile(r'-(minimal|low|medium|high|xhigh|max|ultra)$')


def _split_agy_model(model: str) -> tuple[str, str]:
    """剥离 agy 模型名末尾的深度后缀，返回 (基名, 隐含深度)。"""
    match = _AGY_EFFORT_SUFFIX_RE.search(model)
    if not match:
        return model, ''
    return model[:match.start()], match.group(1)


def resolve_agy_native_orchestrator_enabled(db=None, explicit=None) -> bool:
    """按显式开关、轮次环境变量、界面偏好的顺序解析原生编排开关。"""
    if isinstance(explicit, bool):
        return explicit
    raw = get_turn_env('TAILAI_AGY_NATIVE_ORCHESTRATOR')
    if raw is not None and str(raw).strip():
        value = str(raw).strip().lower()
        if value in ('0', 'false', 'off', 'no'):
            return False
        if value in ('1', 'true', 'on', 'yes'):
            return True
    with _settings_db(db) as settings:
        prefs = (settings.get_setting('ui_prefs') or {}) if settings else {}
        return prefs.get('agy_native_orchestrator', True) is not False


def resolve_agy_native_orchestrator(main_engine: str, main_model: str, sub_engine: str, sub_model: str, *,
                                   permission_mode: str = 'delegate', main_account: str = '', sub_account: str = '',
                                   enabled: bool = True, prompt_text: str = '', gateway_bound: bool = False) -> str:
    """仅在 AGY 同账号主审子做且未显式派单时返回原生 Orchestrator 模型。"""
    spec = get_native_orchestrator_spec()
    engine = spec['engine'].strip().lower()
    if (permission_mode != 'delegate' or enabled is not True or gateway_bound is not False
            or str(main_engine or '').strip().lower() != engine
            or str(sub_engine or '').strip().lower() != engine):
        return ''
    if re.search(r'(?:^|\s)@sub:\S+|\btailai-subagent\b', str(prompt_text or ''), re.IGNORECASE):
        return ''
    main_account = str(main_account or '').strip()
    sub_account = str(sub_account or '').strip()
    # 任一端未指定账号（default 配合空账号）时不阻断；明确不同的账号不直通。
    if ((not main_account or main_account == 'default') and not sub_account
            or (not sub_account or sub_account == 'default') and not main_account):
        pass
    elif main_account and sub_account and main_account != sub_account:
        return ''
    sub_base, _ = _split_agy_model(str(sub_model or '').strip().lower())
    allowed_sub_models = {_split_agy_model(str(model).strip().lower())[0] for model in spec['sub_models']}
    if sub_base not in allowed_sub_models:
        return ''
    main_base, _ = _split_agy_model(str(main_model or '').strip().lower())
    entries = list(spec['models'].items())
    for _, entry in entries:
        native_base, _ = _split_agy_model(entry['model'].strip().lower())
        if main_base == native_base:
            return entry['model']
    for name, entry in entries:
        model_base, _ = _split_agy_model(name.strip().lower())
        if main_base == model_base:
            return entry['model']
    return ''


def is_same_reviewer_executor(main_engine: str, main_model: str, main_effort: str,
                              sub_engine: str, sub_model: str, sub_effort: str, *,
                              main_account: str = '', sub_account: str = '') -> bool:
    """判断主审与子代理是否属于同一执行器；同模型同深度时无需重复审查。"""
    engine = str(main_engine or '').strip().lower()
    sub_engine_norm = str(sub_engine or '').strip().lower()
    if not engine or engine != sub_engine_norm:
        return False
    model = str(main_model or '').strip().lower()
    sub_model_norm = str(sub_model or '').strip().lower()
    implied, sub_implied = '', ''
    if engine == 'agy':
        model, implied = _split_agy_model(model)
        sub_model_norm, sub_implied = _split_agy_model(sub_model_norm)
    # 双方均未指定具体模型名时不误判为同模型。
    if not model or model != sub_model_norm:
        return False
    main_level = str(main_effort or '').strip().lower()
    sub_level = str(sub_effort or '').strip().lower()
    # 显式深度为空（或 default）时采用模型名隐含深度；空串与 default 视为同级。
    main_level = implied if main_level in ('', 'default') else main_level
    sub_level = sub_implied if sub_level in ('', 'default') else sub_level
    if main_level != sub_level:
        return False
    main_account = str(main_account or '').strip()
    sub_account = str(sub_account or '').strip()
    # 只有两端都明确指定账号且不一致才视为不同执行器。
    if main_account and sub_account and main_account != sub_account:
        return False
    return True


def recommended_initial_effort(efforts, *, escalate_enabled: bool = True) -> str:
    """根据可用深度推荐初始档位：仅当允许升级且存在更高档位时从 high 起步。"""
    if isinstance(efforts, str):
        efforts = [efforts]
    levels = []
    for item in efforts or ():
        level = str(item or '').strip().lower()
        if level and level not in levels:
            levels.append(level)
    if escalate_enabled and 'high' in levels and any(
            level in levels for level in ('xhigh', 'max', 'ultra')):
        return 'high'
    return ''


def _primary_quota_exhausted(db, engine: str, threshold: float = 90.0) -> bool:
    from . import quota_forecast as quota
    try:
        now = time.time()
        cache = db.get_setting('usage_snapshot_cache') or {}
        entries = cache.get('quotas', cache) if isinstance(cache, dict) else cache
        entry = (entries.get(engine, {}) if isinstance(entries, dict) else
                 next((row for row in entries if row.get('engine') == engine), {}))
        windows = entry.get('windows', entry) if isinstance(entry, dict) else entry
        if isinstance(windows, dict):
            windows = [dict(win, window=key) for key, win in windows.items() if isinstance(win, dict)]
        for win in windows:
            if not quota.classify_window(win):
                continue
            expiry = [quota._parse_reset_ts({'reset_at': node['expires_at']}) or 0
                      for node in (cache, entry, win) if isinstance(node, dict) and 'expires_at' in node]
            reset = quota._parse_reset_ts(win)
            if reset is not None:
                expiry.append(reset)
            if not expiry or min(expiry) <= now:
                continue
            used = win.get('used_pct', win.get('used_percent'))
            remaining = win.get('remaining_pct', win.get('remaining_percent', 100))
            if threshold <= float(used if used is not None else 100 - float(remaining)) <= 100:
                return True
        # 使用工作台已有的本地采样；重置时间桶有舍入误差，保守扣除半个桶。
        samples = db.get_setting(quota.SAMPLE_SETTING_KEY) or {}
        prefix = f'{engine}:{ea.active(db, engine)}:'
        for key, rows in samples.items():
            if key.startswith(prefix) and key.split(':')[-1] in ('5h', 'weekly') and rows:
                row = rows[-1]
                if row['reset_bucket'] - quota.RESET_BUCKET_SEC / 2 > now and float(row['pct']) >= threshold:
                    return True
    except Exception:
        pass
    return False


def resolve_routed_subagent_config(db=None, *, harness='', model='', effort='', timeout=None, account='',
                                   review_rounds=None, task_kind='implement', strict=False) -> dict:
    with _settings_db(db) as settings:
        base = resolve_default_subagent_config(settings, harness=harness, model=model, effort=effort,
                                              timeout=timeout, review_rounds=review_rounds, strict=strict, account=account)
        return _route_subagent_config(settings, base, task_kind, any(value.strip() for value in (harness, model, effort, account)))


def _route_subagent_config(db, base, task_kind, explicit):
    # 只有一个主力子代理：额度耗尽仅允许同渠道内切号，严禁按任务类型或配额阈值跨渠道改派。
    return dict(base, routing_reason='显式指定模型参数' if explicit else '主力子代理默认路由')


def _previous_run(db, run_id):
    if not db:
        return None
    try:
        return db.get_subagent_run(run_id, include_internal=True)
    except TypeError:
        return db.get_subagent_run(run_id)


def inspect_run_diff(db, run_id, path='', workspace_dir=None):
    with _settings_db(db) as settings:
        run = settings.get_subagent_run(run_id.strip()) if settings else None
    if not run or (workspace_dir and Path(run['workspace_dir']).resolve() != Path(workspace_dir).resolve()):
        raise ValueError('当前工作区未找到子代理记录')
    path = Path(path).as_posix() if path else ''
    items = run.get('file_changes') or []
    if path and not any(item.get('path') == path for item in items):
        raise ValueError('没有该文件的本轮净变更')
    if items:
        if snap_mod:
            return snap_mod.inspect_run_change(items, path, max_chars=sys.maxsize)
        return '\n'.join(item.get('diff_text', '') for item in items if not path or item.get('path') == path)
    return run.get('diff_excerpt') or '本轮没有可查看的差异'


def _storage_root(kind, db, workspace_dir):
    return snap_mod.default_storage_root(kind, db, workspace_dir)


def _is_conflict_holder_actively_running(lock: dict, db, *, current_run_id: str = '') -> bool:
    """判断冲突锁是否仍由数据库记录的活跃任务持有。"""
    lock_run_id = str(lock.get('run_id') or '')
    if lock_run_id and lock_run_id == current_run_id:
        return False
    if snap_mod is None or not snap_mod.is_pid_alive(lock.get('pid')) or db is None:
        return False
    if lock.get('holder_kind') == 'main_turn' and str(lock.get('thread_id') or '').strip():
        if str(lock['thread_id']).strip() in db.list_live_leased_thread_ids():
            return True
    if lock_run_id:
        try:
            run = db.get_subagent_run(lock_run_id, include_internal=True)
        except TypeError:
            run = db.get_subagent_run(lock_run_id)
        if isinstance(run, dict) and run.get('status') in ('running', 'queued'):
            return True
    return False


async def _queue_workspace_write_lock(stack, workspace_dir, run_id, lock_root, allowed_paths,
                                      timeout_sec, is_cancelled, on_queue, *, ignore_run_ids=None,
                                      lock_wait_sec: float | None = None, db=None, thread_id: str = '',
                                      holder_kind: str = 'subagent', title: str = '',
                                      bypass_event: asyncio.Event | None = None):
    raw_env = get_turn_env('TAILAI_SUBAGENT_LOCK_WAIT_SEC')
    if raw_env is not None and str(raw_env).strip() != '':
        lock_wait_sec = raw_env
    try:
        queue_budget = 180.0 if lock_wait_sec is None else float(lock_wait_sec)
    except (ValueError, TypeError, OverflowError) as exc:
        raise ValueError('工作区写锁等待上限必须为非负有限秒数') from exc
    if not math.isfinite(queue_budget) or queue_budget < 0:
        raise ValueError('工作区写锁等待上限必须为非负有限秒数')
    queued_at = None
    effective_budget = queue_budget
    # 活跃持锁者最多续等到 30 分钟，避免永久等待，也避免原预算到时炸醒主审。
    max_alive_budget = max(queue_budget, 1800.0)
    holders, overlaps = '未知任务', '待确认'
    skip_queue_notice = False
    while True:
        if bypass_event is not None and bypass_event.is_set():
            now = time.monotonic()
            return now, now - queued_at if queued_at is not None else 0.0
        if is_cancelled and is_cancelled():
            raise ValueError('子任务已取消')
        if queued_at is not None and (waited := time.monotonic() - queued_at) >= effective_budget:
            conflicts = snap_mod.inspect_workspace_lock_conflicts(workspace_dir, lock_root,
                target_paths=allowed_paths, ignore_run_ids=ignore_run_ids)
            if conflicts:
                holders, overlaps = snap_mod.format_lock_conflict_summary(conflicts)
                if (queue_budget > 0 and waited < max_alive_budget
                        and all(_is_conflict_holder_actively_running(lock, db, current_run_id=run_id)
                                for lock in conflicts)):
                    effective_budget = min(max_alive_budget, waited + max(queue_budget, 30.0))
                    on_queue(holders, overlaps)
                    skip_queue_notice = True
                else:
                    raise ValueError(f'等待工作区写锁超时（已等 {int(waited)}s，持锁任务：{holders}，重叠路径：{overlaps}）；建议用 --allowed-paths 精确到具体文件')
            else:
                # 前序锁刚好释放：直接向下获锁，不能 continue，否则静止时钟会形成忙循环。
                effective_budget = max(effective_budget, waited + 0.2)
        try:
            stack.enter_context(snap_mod.acquire_workspace_write_lock(
                workspace_dir, run_id, lock_root, allowed_paths=allowed_paths, ignore_run_ids=ignore_run_ids,
                thread_id=str(thread_id or ''), holder_kind=holder_kind, title=title))
        except ValueError as exc:
            if snap_mod._BUSY not in str(exc):
                raise
        else:
            acquired_at = time.monotonic()
            return acquired_at, acquired_at - queued_at if queued_at is not None else 0.0

        if queued_at is None:
            queued_at = time.monotonic()
        if not skip_queue_notice:
            conflicts = snap_mod.inspect_workspace_lock_conflicts(workspace_dir, lock_root,
                target_paths=allowed_paths, ignore_run_ids=ignore_run_ids)
            holders, overlaps = snap_mod.format_lock_conflict_summary(conflicts)
            on_queue(holders, overlaps)
        else:
            skip_queue_notice = False
        retry_at = min(queued_at + effective_budget, time.monotonic() + .5)
        while (delay := retry_at - time.monotonic()) > 0:
            await asyncio.sleep(min(.2, delay))
            if bypass_event is not None and bypass_event.is_set():
                now = time.monotonic()
                return now, now - queued_at if queued_at is not None else 0.0
            if is_cancelled and is_cancelled():
                raise ValueError('子任务已取消')


def build_handoff_summary(task: str, content: str, *, changes: dict | None = None,
                          replan_reason: str = '') -> dict:
    """生成精简结构化交接字典，供主审在不读全文的情况下快速接管。"""
    changes = changes if isinstance(changes, dict) else {}

    def pick_paths(key: str, limit: int) -> list[str]:
        values = changes.get(key) or []
        if not isinstance(values, (list, tuple)):
            return []
        result = []
        for item in values:
            path = str(item or '').strip()
            if path and path not in result:
                result.append(path)
            if len(result) >= limit:
                break
        return result

    return dict(
        goal=str(task or '').strip()[:300],
        changed_files=pick_paths('changed_files', 20),
        out_of_scope_files=pick_paths('out_of_scope_files', 10),
        replan_reason=str(replan_reason or '').strip()[:240],
        summary=str(content or '').strip()[:500],
    )


def _compact_context(task, content, *, changes=None, replan_reason=''):
    context = [dict(role='user', content=(task or '')[:3900]), dict(role='assistant', content=(content or '')[:7900])]
    notes = []
    changed = [str(item).strip() for item in (changes or {}).get('changed_files') or [] if str(item).strip()]
    if changed:
        notes.append('已变更文件：' + '、'.join(changed[:20]))
    if str(replan_reason or '').strip():
        notes.append('早停回交原因：' + str(replan_reason).strip()[:240])
    if notes:
        # 只追加在 assistant 正文末尾，保持 [user, assistant] 列表结构完全不变。
        context[1]['content'] = (context[1]['content'] + '\n\n' + '\n'.join(notes)).strip()
    while len(json.dumps(context, ensure_ascii=False)) > 12000:
        row = max(context, key=lambda item: len(item['content']))
        row['content'] = row['content'][:len(row['content']) * 3 // 4]
    return context


# 工具事件里可用于生成失败指纹的字段。
_TOOL_COMMAND_KEYS = ('command', 'CommandLine', 'cmd', 'shell_command')
_TOOL_PATH_KEYS = ('path', 'file_path', 'FilePath', 'TargetFile', 'AbsolutePath')
_WRITE_TOOL_PATH_KEYS = ('path', 'file_path', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath')
_READ_ONLY_TOOL_NAMES = {'read', 'read_file', 'readfile', 'grep', 'grep_search', 'find', 'find_by_name',
                         'ls', 'glob', 'list_dir', 'listdir', 'view', 'view_file', 'search', 'search_files',
                         'read_directory'}


def _tool_event_detail(event: dict) -> dict:
    """解析工具事件 detail；截断的 JSON 只做宽松键值提取。"""
    detail = event.get('detail', '')
    if isinstance(detail, dict):
        return detail
    text = str(detail or '').strip()
    if not text:
        return {}
    if text.startswith('{'):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                return parsed
        except (ValueError, RecursionError):
            pass
        result = {}
        for key in _TOOL_COMMAND_KEYS + _TOOL_PATH_KEYS:
            match = re.search(r'"' + re.escape(key) + r'"\s*:\s*"((?:\\.|[^"\\])*)', text)
            if match:
                result[key] = match.group(1)
        return result
    return {'command': text}


def _tool_event_failed(event: dict) -> bool:
    """判断单个工具事件是否失败：状态、is_error 或非零退出码。"""
    status = str(event.get('status') or '').strip().lower()
    if status in ('error', 'failed') or event.get('is_error'):
        return True
    code = event.get('exit_code')
    return isinstance(code, int) and not isinstance(code, bool) and code != 0


def _tool_fingerprint(event: dict) -> tuple[str, str] | None:
    """生成 (归一化工具名, 命令或目标路径前 80 字符) 指纹。"""
    title = next((str(event.get(key) or '').strip() for key in ('title', 'name', 'tool_name')
                  if str(event.get(key) or '').strip()), '')
    name = re.sub(r'^\s*tool\s*:\s*', '', title, flags=re.I).split(':', 1)[0].strip().lower()
    detail = _tool_event_detail(event)
    target = ''
    for key in _TOOL_COMMAND_KEYS + _TOOL_PATH_KEYS:
        value = detail.get(key)
        if isinstance(value, str) and value.strip():
            target = value
            break
    if not target and isinstance(event.get('detail'), str) and not event['detail'].strip().startswith('{'):
        target = event['detail']
    target = re.sub(r'\s+', ' ', target).strip()[:80]
    if not name and not target:
        return None
    return name or '未知工具', target


def _detect_repeated_tool_failure(tool_events, threshold: int = _REPEATED_FAILURE_THRESHOLD) -> str:
    """检测末尾连续同类工具失败；命中时返回简短中文原因，否则返回空串。"""
    try:
        threshold = max(2, int(threshold))
    except (TypeError, ValueError, OverflowError):
        threshold = _REPEATED_FAILURE_THRESHOLD
    if not isinstance(tool_events, (list, tuple)):
        return ''
    fingerprint, count = None, 0
    for event in reversed(tool_events):
        if not isinstance(event, dict) or not _tool_event_failed(event):
            break
        current = _tool_fingerprint(event)
        if current is None:
            break
        if fingerprint is None:
            fingerprint = current
        elif current != fingerprint:
            break
        count += 1
    if fingerprint is None or count < threshold:
        return ''
    name, target = fingerprint
    label = f'{name}：{target}' if target else name
    return f'连续 {count} 次同类工具失败（{label}）'[:240]


def _extract_self_touched_write_paths(workspace_dir: str, tool_events: list[dict]) -> set[str]:
    """提取本任务写工具触达过的相对路径，只读工具不能成为越界豁免依据。"""
    touched = set()
    for event in tool_events if isinstance(tool_events, (list, tuple)) else ():
        if not isinstance(event, dict):
            continue
        title = next((str(event.get(key) or '').strip() for key in ('title', 'name', 'tool_name')
                      if str(event.get(key) or '').strip()), '')
        name = re.sub(r'^\s*tool\s*:\s*', '', title, flags=re.I).split(':', 1)[0].strip().lower()
        if name in _READ_ONLY_TOOL_NAMES:
            continue
        detail = _tool_event_detail(event)
        args = event.get('args')
        if isinstance(args, (dict, str)):
            detail.update(_tool_event_detail({'detail': args}))
        for key in _WRITE_TOOL_PATH_KEYS:
            value = detail.get(key)
            if not isinstance(value, str) or not value.strip():
                continue
            try:
                rel, = snap_mod.normalize_allowed_paths(workspace_dir, [value])
            except (OSError, ValueError, TypeError):
                continue
            if rel:
                touched.add(rel)
    return touched


def _extract_replan_signal(content: str) -> str:
    """提取正文中早停标记后的首段非空原因，裁剪至 240 字符。"""
    text = str(content or '').strip()
    index = text.find(REPLAN_MARKER)
    if index < 0:
        return ''
    for line in text[index + len(REPLAN_MARKER):].splitlines():
        reason = line.strip().lstrip('：:—-').strip()
        if reason:
            return reason[:240]
    # 只有裸标记、后面没有解释文字时也要回交主审，避免漏判为未触发早停。
    return '子代理触发早停回交，待主审重规划'


def subagent_signal_dir(db=None) -> Path:
    """返回子代理信号目录；优先显式运行时目录，其次跟随数据库隔离，最后回落全局数据目录。"""
    runtime = os.getenv('HUB_RUNTIME_DIR', '').strip()
    if runtime:
        base = Path(runtime)
    elif getattr(db, 'db_path', None):
        # 测试临时库：信号落到库文件同级的 runtime，避免污染线上运行时目录。
        base = Path(db.db_path).parent / 'runtime'
    else:
        base = Path(hub_config.DATA_DIR) / 'runtime'
    return base / 'subagent_signals'


def _signal_path(run_id: str, db=None) -> Path:
    """校验 run_id 后返回信号文件路径；非法 id 直接拒绝。"""
    if not _SIGNAL_ID_RE.fullmatch(run_id):
        raise ValueError('非法 run_id，已拒绝访问子代理信号文件')
    return subagent_signal_dir(db) / f'{run_id}.json'


def write_subagent_signal(run_id: str, action: str, note: str = '', *, thread_id: str = '',
                          db=None) -> Path:
    """原子写入子代理信号文件，供运行中的子代理轮询响应。"""
    if action not in ('checkpoint_stop', 'steer_note'):
        raise ValueError('非法的子代理信号动作')
    path = _signal_path(str(run_id or '').strip(), db)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = dict(action=action, note=str(note or '')[:400], thread_id=str(thread_id or ''),
                   ts=time.time())
    temp = path.parent / f'.{path.stem}.{uuid.uuid4().hex}.tmp'
    try:
        temp.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
        os.replace(temp, path)
    finally:
        with contextlib.suppress(OSError):
            temp.unlink()
    return path


def read_subagent_signal(run_id: str, *, db=None) -> dict | None:
    """读取子代理信号；文件缺失或内容损坏时静默返回 None。"""
    run = str(run_id or '').strip()
    if not _SIGNAL_ID_RE.fullmatch(run):
        return None
    try:
        data = json.loads((subagent_signal_dir(db) / f'{run}.json').read_text(encoding='utf-8'))
    except (OSError, ValueError, RecursionError):
        return None
    return data if isinstance(data, dict) else None


def clear_subagent_signal(run_id: str, *, db=None) -> None:
    """清理子代理信号文件；不存在的文件直接忽略。"""
    run = str(run_id or '').strip()
    if not _SIGNAL_ID_RE.fullmatch(run):
        return
    with contextlib.suppress(OSError):
        (subagent_signal_dir(db) / f'{run}.json').unlink()


def _running_run_ids(settings, thread_id: str) -> list[str]:
    """只读查询指定会话下处于 running 的子代理 run_id，失败时返回空列表。"""
    sql = "SELECT id FROM subagent_runs WHERE thread_id=? AND status='running'"
    try:
        rows = settings._reader().execute(sql, (thread_id,)).fetchall()
    except Exception:
        try:
            with settings._connect() as conn:
                rows = conn.execute(sql, (thread_id,)).fetchall()
        except Exception:
            return []
    result = []
    for row in rows:
        run_id = str(row[0] if not isinstance(row, dict) else row.get('id') or '').strip()
        if run_id:
            result.append(run_id)
    return result


def write_thread_steer_signal(thread_id: str, note: str, *, db=None) -> list[str]:
    """向同一会话内所有运行中的子代理广播追加指令，返回已通知的 run_id 列表。"""
    tid = str(thread_id or '').strip()
    if not tid:
        return []
    notified: list[str] = []
    try:
        with _settings_db(db) as settings:
            if settings is None:
                return notified
            for run_id in _running_run_ids(settings, tid):
                try:
                    write_subagent_signal(run_id, 'steer_note', note=note, thread_id=tid, db=settings)
                except (OSError, ValueError):
                    continue
                notified.append(run_id)
    except Exception:
        # 信号属于增强能力，查询或写入失败都不能影响主流程。
        return notified
    return notified


_SKIP_DIRS = {'.git', 'node_modules', '.node24', '.node24-global', '__pycache__', 'backups', '.tailai_uploads'}


def _is_skip_dir(name: str) -> bool:
    """判断目录是否跳过扫描：命中基础名单，或目录名包含 venv（如 .venv、.doc-venv、my_venv）。"""
    return name in _SKIP_DIRS or 'venv' in str(name).lower()


def _remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError
    return min(2, seconds)


def _summarize_cli_error(acc_errors, stderr_text: str = '', budget_err: str = '', *, max_chars: int = 600) -> str:
    """汇总原生客户端失败原因：优先解析 acc_errors 的结构化错误，其次回退预算报错与 stderr。"""
    parts: list[str] = []
    for raw in acc_errors or []:
        text = str(raw or '').strip()
        if not text:
            continue
        # 尝试解析 JSON 错误对象：先整串，失败再从首个 { 起取子串解析。
        parsed = None
        try:
            parsed = json.loads(text)
        except (ValueError, TypeError):
            brace = text.find('{')
            if brace >= 0:
                try:
                    parsed = json.loads(text[brace:])
                except (ValueError, TypeError):
                    parsed = None
        # 命中 dict.error 结构时拼「code: msg」；无 code 则取 msg，无 msg 保留原文。
        if isinstance(parsed, dict) and isinstance(parsed.get('error'), dict):
            err_obj = parsed['error']
            code = err_obj.get('code')
            msg = str(err_obj.get('message') or err_obj.get('msg') or '').strip()
            text = f'{code}: {msg}' if (code and msg) else (msg or text)
        # 去重后保留有效文本。
        if text and text not in parts:
            parts.append(text)
    if not parts:
        # acc_errors 无有效文本时依次回退预算报错与 stderr：取非空行拼接，过长取尾部关键文本。
        for source in (budget_err, stderr_text):
            lines = [ln.strip() for ln in str(source or '').splitlines() if ln.strip()]
            if lines:
                text = '；'.join(lines)
                if len(text) > max_chars:
                    text = text[-max_chars:]
                parts.append(text)
                break
    # 连续空白压缩为单空格，整体截断至 max_chars。
    summary = re.sub(r'\s+', ' ', '；'.join(parts)).strip()
    return summary[:max_chars]


def _git_output(root, deadline, *args, optional=False, byte_limit=None):
    cmd = ['git', '--no-optional-locks', '--literal-pathspecs', '-C', root, *args]
    env = cli_platform.ensure_runner_env(os.environ.copy(), default_home=ea._default_home('codex'))
    cmd = cli_platform.prepare_subprocess_command(cmd, env=env)
    if byte_limit is not None:
        data = bytearray()
        if cli_platform.is_windows_platform():
            result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    timeout=_remaining(deadline), check=not optional, env=env,
                                    **cli_platform.subprocess_kwargs())
            return os.fsdecode(result.stdout[:byte_limit]) if not result.returncode else ''
        with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env) as proc:
            try:
                while len(data) < byte_limit:
                    if not select.select([proc.stdout], [], [], _remaining(deadline))[0]:
                        raise TimeoutError
                    block = os.read(proc.stdout.fileno(), byte_limit - len(data))
                    if not block:
                        break
                    data.extend(block)
            finally:
                if proc.poll() is None:
                    proc.kill()
        return data.decode(errors='replace')
    result = subprocess.run(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=_remaining(deadline), check=not optional, **cli_platform.subprocess_kwargs())
    return os.fsdecode(result.stdout) if not result.returncode else ''


def _collect_snapshot(root, deadline):
    def git(*args, **kwargs):
        return _git_output(root, deadline, *args, **kwargs)

    files = {}
    if git('rev-parse', '--is-inside-work-tree', optional=True).strip() == 'true':
        status = git('-c', 'status.relativePaths=true', 'status', '--porcelain', '--no-renames', '-uall', '-z', '--', '.')
        numstat = {parts[2]: parts[:2] for row in git('diff', '--no-renames', '--relative', '--numstat', '-z', '--', '.').split('\0')
                   if len(parts := row.split('\t', 2)) == 3}
        for row in filter(None, status.split('\0')):
            _remaining(deadline)
            path = row[3:]
            try:
                stat = (Path(root) / path).lstat()
                stamp = stat.st_mtime_ns, stat.st_size
            except FileNotFoundError:
                stamp = None
            files[path] = row[:2], numstat.get(path), stamp
        return dict(is_git=True, files=files, head=git('rev-parse', '--verify', 'HEAD', optional=True).strip())

    def walk(directory, depth):
        with os.scandir(directory) as entries:
            for entry in entries:
                _remaining(deadline)
                if len(files) >= 2000:
                    return
                if entry.is_dir(follow_symlinks=False):
                    if depth < 5 and not _is_skip_dir(entry.name):
                        walk(entry.path, depth + 1)
                else:
                    stat = entry.stat(follow_symlinks=False)
                    files[os.path.relpath(entry.path, root)] = stat.st_mtime_ns, stat.st_size
    walk(root, 1)
    return dict(is_git=False, files=files)


def _snapshot_workspace(workspace_dir: str) -> dict:
    try:
        return _collect_snapshot(workspace_dir, time.monotonic() + 2.4)
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}


def _summarize_workspace_changes(workspace_dir: str, before: dict) -> dict:
    result = dict(is_git=bool(before.get('is_git')), changed_files=[], summary='', diff_excerpt='')
    deadline = time.monotonic() + 2.4
    def git(*args, **kwargs):
        return _git_output(workspace_dir, deadline, *args, **kwargs)
    try:
        if not before:
            raise ValueError
        after = _collect_snapshot(workspace_dir, deadline)
        if after['is_git'] != before['is_git']:
            raise ValueError
        old, new = before['files'], after['files']
        paths = {path for path in old.keys() | new.keys() if old.get(path) != new.get(path)}
        revisions = [before['head']] if before.get('head') else []
        if after.get('head') and after['head'] != before['head']:
            names = (git('diff', '--relative', '--no-renames', '--name-only', '-z', *revisions, after['head'], '--', '.') if revisions else
                     git('ls-tree', '-r', '--name-only', '-z', after['head'], '--', '.'))
            paths.update(filter(None, names.split('\0')))
        selected = sorted(paths)[:30]
        result.update(changed_files=selected, summary=f'检测到 {len(paths)} 项变化，最多展示 30 项')
        if selected and after['is_git']:
            options = ['diff', '--relative', '--no-ext-diff', '--no-textconv', '--no-renames']
            chunks = []
            for rev in ([revisions] if revisions else [['--cached'], []]):
                for flag in ('--stat', '-U2'):
                    chunks.append(git(*options, flag, *rev, '--', *selected, byte_limit=14000)[:3500])
            chunks.extend(f'{path}：未跟踪，{new[path][2][1]} 字节' for path in selected
                          if path in new and new[path][0] == '??' and new[path][2])
            result['diff_excerpt'] = '\n'.join(filter(None, chunks))[:3500]
        elif selected:
            result['summary'] = '；'.join(f'{label} {sum(test(path) for path in paths)} 项' for label, test in
                [('新增', lambda path: path not in old), ('删除', lambda path: path not in new), ('修改', lambda path: path in old and path in new)])
    except (OSError, ValueError, subprocess.SubprocessError):
        result['summary'] = '快照不完整，需独立核查工作区'
    return result


def list_available_harnesses(db: HubDatabase | None = None) -> list[dict[str, Any]]:
    owned = HubDatabase(DB_PATH, read_only=True) if db is None and DB_PATH.exists() else None
    db = db or owned
    try:
        result = []
        for engine, spec in ENGINE_SPECS.items():
            aliases = ALIASES.get(engine, (engine,))
            home = ea.home(engine, ea.active(db, engine), ea._default_home(engine))
            logged = bool(gb.binding(db, engine)) or cli.has_local_auth(home, engine)
            if engine == 'codex' and not logged:
                config = home / '.codex/config.toml'
                try:
                    logged = config.is_file() and config.stat().st_size > 0
                except OSError:
                    logged = False
            binary = spec['binary']
            if engine == 'glm' and db:
                logged = cli.get_glm_config(db)['has_key']
            elif engine == 'kimi':
                info = cli.inspect_kimi_local_auth(home, db)
                logged = info['logged_in']
                if info['mode'] == 'api_key':
                    binary = ENGINE_SPECS['claude']['binary']
            elif engine == 'workbuddy':
                logged = cli.inspect_workbuddy_local_auth(home)['logged_in']
            elif engine == 'muse':
                logged = any((home / name).is_file() for name in ('.muse/auth.json', '.config/muse/auth.json'))
            group = ea.accounts(db, engine)
            bound = gb.bindings(db).get(engine, {})
            active = ea.active(db, engine)
            accounts = [dict(item, active=item['id'] == active,
                             **{f'gateway_{field}': bound.get(item['id'], {}).get(field, '')
                                for field in ('provider_id', 'provider_name', 'protocol')})
                        for item in group['items']]
            meta = gb.inspect_default_account(db, engine)
            if meta:
                for item in accounts:
                    if item['id'] == ea.DEFAULT:
                        item.update(local_provider_id=meta['provider_id'], local_provider_name=meta['provider_name'],
                                    native_logged_in=meta['native_logged_in'], duplicate_of=meta['duplicate_of'],
                                    display_label=meta['display_label'])
            installed = os.access(binary, os.X_OK)
            effective_logged = bool(logged) if (installed or gb.binding(db, engine)) else False
            result.append(dict(id=engine, name=spec['name'], aliases=list(aliases), installed=installed,
                               logged_in=effective_logged, is_custom=False, default_exit=gb.effective_exit(db, engine),
                               accounts=accounts, gateway_binding=gb.engine_status(db, engine).get('gateway_binding')))
        return result
    finally:
        if owned:
            owned.close()


async def _stop_group(proc):
    if os.name == 'posix' and hasattr(os, 'killpg'):
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGTERM)
            await asyncio.sleep(.25)
            os.killpg(proc.pid, getattr(signal, 'SIGKILL', signal.SIGTERM))
    else:
        with contextlib.suppress(ProcessLookupError):
            try:
                proc.terminate()
            except AttributeError:
                os.kill(proc.pid, signal.SIGTERM)
            await asyncio.sleep(.25)
            try:
                proc.kill()
            except AttributeError:
                os.kill(proc.pid, getattr(signal, 'SIGKILL', signal.SIGTERM))
    await proc.wait()


def _feed_deepseek_event(acc, raw_line: str) -> set[str]:
    """解析 dsh headless --json 的 NDJSON 事件流。

    覆盖 session / status / text / thinking / tool_call / tool_result / final
    七类事件：文本按提交块累加，final 携带的完整正文直接覆盖以免重复，
    turn_end 与 final 中的错误写入累加器供上层汇总。
    """
    changed: set[str] = set()
    line = (raw_line or '').strip()
    if not line:
        return changed
    try:
        event = json.loads(line)
    except (ValueError, RecursionError):
        # 非 JSON 行（如启动告警）沿用通用文本累加逻辑。
        return acc.feed_line(raw_line)
    if not isinstance(event, dict):
        return changed
    session_id = event.get('sessionId')
    if isinstance(session_id, str) and session_id and session_id != acc.session_id:
        acc.session_id = session_id
        changed.add('session')
    kind = str(event.get('type') or '')

    def _error_text(reason) -> str:
        """从 turn_end/final 的 reason 中提取可读错误文本。"""
        if not isinstance(reason, dict) or reason.get('kind') != 'error':
            return ''
        error = reason.get('error')
        if isinstance(error, dict):
            return str(error.get('message') or error.get('code') or 'DeepSeek 执行失败')[:2000]
        return str(error or 'DeepSeek 执行失败')[:2000]

    if kind == 'text':
        text = event.get('text')
        if isinstance(text, str) and text:
            acc.content += text
            changed.add('content')
    elif kind == 'thinking':
        text = event.get('text')
        if isinstance(text, str) and text:
            acc.append_thinking(text)
            changed.add('thinking')
    elif kind == 'status':
        usage = event.get('usage')
        if isinstance(usage, dict):
            def _count(key):
                value = usage.get(key)
                return value if type(value) is int and value >= 0 else 0
            inputs = _count('inputTokens') + _count('cacheReadTokens')
            outputs = _count('outputTokens')
            if inputs or outputs:
                acc.record_api_step(inputs, outputs, cached_tokens=_count('cacheReadTokens'),
                                    reasoning_tokens=_count('reasoningTokens'))
                changed.add('usage')
        if event.get('phase') == 'turn_end':
            message = _error_text(event.get('reason'))
            if message:
                acc.errors.append(message)
                changed.add('errors')
    elif kind == 'tool_call':
        detail = event.get('input')
        acc.upsert_tool(str(event.get('callId') or ''), str(event.get('tool') or '工具'),
                        json.dumps(detail, ensure_ascii=False) if detail is not None else '', 'running')
        changed.add('tools')
    elif kind == 'tool_result':
        error = event.get('error')
        output = str(event.get('result') or '')
        if isinstance(error, dict):
            output = output or str(error.get('message') or '')
        acc.upsert_tool(str(event.get('callId') or ''), '', '',
                        'error' if event.get('status') == 'error' else 'done', output)
        changed.add('tools')
    elif kind == 'final':
        text = event.get('text')
        if isinstance(text, str) and text.strip():
            # final.text 是完整无损正文，直接覆盖已流式累计的文本。
            acc.content = text
            changed.add('content')
        message = _error_text(event.get('reason'))
        if message:
            acc.errors.append(message)
            changed.add('errors')
    return changed


def _is_pi_reasoning_effort_max_error(err_blob: str, effort: str) -> bool:
    """识别 Pi 上游明确拒绝 max 思考深度的 400 错误。"""
    text = str(err_blob or '').lower()
    return (str(effort or '').strip().lower() == 'max'
            and 'reasoning_effort' in text
            and ('does not support' in text or 'unsupported value' in text))


def _is_pi_transient_routing_400(err_blob: str) -> bool:
    """识别 Pi 混池路由偶发的 function tools 与 reasoning_effort 冲突 400。"""
    text = str(err_blob or '').lower()
    return ('function tools with reasoning_effort are not supported' in text
            and '/v1/chat/completions' in text)


def _resolve_run_account_meta(db_obj, engine: str, account: str, gateway=None) -> tuple[str, str]:
    """解析本次子代理运行应落库的账号 id 与展示名，统一处理默认账号与网关绑定名。"""
    if engine in ALIASES:
        acct_id = str(account or ea.DEFAULT).strip()
        if gateway:
            # 直接按账号 id 读绑定，避免离开 ea.bound 作用域后 ea.active 仍指向旧账号而串号。
            label = (gb.bindings(db_obj).get(engine, {}).get(acct_id) or {}).get('name') \
                or af.account_label(db_obj, engine, acct_id)
        else:
            label = af.account_label(db_obj, engine, acct_id)
        return acct_id, str(label or '')
    if account:
        # 非别名引擎没有账号体系，直接以传入账号作为 id 与展示名。
        if engine in ENGINE_SPECS:
            return account, af.account_label(db_obj, engine, account)
        return account, account
    return '', ''


async def _run_harness_subagent_once(harness: str, task: str, workspace_dir: str, permission_mode: str = 'auto',
        model: str = '', effort: str = '', timeout_sec: float = float(SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout']), db: HubDatabase | None = None,
        exit_router: LocalExitProxyRouter | None = None, on_progress: Callable[[dict[str, Any]], None] | None = None,
        is_cancelled: Callable[[], bool] | None = None, subagent_depth: int | None = None,
        thread_id: str = '', message_id: int | None = None, parent_run_id: str = '', run_id: str = '', *,
        resume_run_id: str = '', task_kind: str = 'implement', allowed_paths: list[str] | str | None = None,
        read_only: bool = False, routing_reason: str = '', account: str = '',
        lock_wait_sec: float | None = None, delegate_max_parallel: int | None = None,
        # 显式账号标记：None 表示由本函数按 account 是否为空自行推断，_main() 可显式覆盖
        explicit_account: bool | None = None, handoff: str = '',
        # continuation 保留兼容；verify_rework 表示子代理侧验收未通过后的原地整改，不占主审打回轮次但允许升档
        continuation: bool = False, verify_rework: bool = False,
        step_timeout_sec: float | None = None, idle_timeout_sec: float | None = None) -> dict[str, Any]:
    try:
        depth = subagent_depth if subagent_depth is not None else int(get_turn_env('TAILAI_SUBAGENT_DEPTH') or '0')
    except ValueError:
        depth = 2
    if depth not in (0, 1):
        return {'ok': False, 'error': '已达子代理最大嵌套深度 (2)，禁止继续递归调用子代理'}
    run_id = run_id or f'sa_{uuid.uuid4().hex[:12]}'
    task_kind = str(task_kind).strip().lower()
    task_kind = task_kind if task_kind in _TASK_KINDS else 'implement'
    resume_run_id = resume_run_id.strip()
    # 未显式传入时按 account 是否非空推断，保持直接调用（如 account='default'）的向后兼容
    explicit_account = bool(account.strip()) if explicit_account is None else bool(explicit_account)
    resume_account_locked = False
    prev_session_id, prior_context = '', []
    root_run_id, round_index = run_id, 1
    try:
        with _settings_db(db) as settings:
            prefs = settings.get_setting('ui_prefs') or {} if settings else {}
            if lock_wait_sec is None:
                lock_wait_sec = clamp_lock_wait_sec(prefs.get('subagent_lock_wait_sec'))
            if step_timeout_sec is None:
                step_timeout_sec = idle_timeout_sec
            if step_timeout_sec is None:
                raw_step = get_turn_env('TAILAI_SUBAGENT_STEP_TIMEOUT')
                step_timeout_sec = clamp_runtime_value(
                    'subagent_step_timeout',
                    raw_step if raw_step is not None and str(raw_step).strip() else prefs.get('subagent_step_timeout'),
                )
            delegate_max_parallel = resolve_delegate_max_parallel(settings, delegate_max_parallel)
            max_rounds = clamp_review_rounds(get_turn_env('TAILAI_DELEGATE_REVIEW_ROUNDS') or prefs.get('delegate_review_rounds', 2)) + 1
            previous_account = ''
            if resume_run_id:
                prev = _previous_run(settings, resume_run_id)
                if not prev:
                    return {'ok': False, 'error': f'未找到可续跑的子代理记录: {resume_run_id}'}
                root_run_id = prev.get('root_run_id') or prev['id']
                round_index = int(prev.get('round_index') or 1) + (0 if (continuation or verify_rework) else 1)
                max_rounds = int(prev.get('max_rounds') or max_rounds)
                if not verify_rework and round_index > max_rounds:
                    return dict(ok=False, status='need_human', round_index=prev.get('round_index', 1), max_rounds=max_rounds,
                        error=f'已达自动打回上限（最多打回 {max_rounds - 1} 轮），禁止继续自动返工，请向用户如实列出遗留项',
                        account=account or previous_account)
                if prev.get('workspace_dir') and Path(prev['workspace_dir']).resolve() != Path(workspace_dir).resolve():
                    raise ValueError('禁止跨工作区续跑')
                engine, model, _ = resolve_harness_spec(harness or prev['harness'], model or prev.get('model') or '', db=settings)
                previous_account = (prev.get('stage_metrics') or {}).get('account_id', '')
                old = prev.get('effort') or ''
                prefs = settings.get_setting('ui_prefs') or {}
                levels = {'': 0, 'none': 0, 'off': 0, 'minimal': 1, 'low': 2, 'medium': 3, 'high': 4, 'xhigh': 5, 'max': 6, 'ultra': 7}
                # 超时只说明时间不够或单步卡住，不代表推理质量不足：超时后的续跑保持原深度。
                prev_err = str(prev.get('error_text') or '').strip()
                prev_timed_out = (
                    prev_err.startswith(SUBAGENT_TIMEOUT_ERROR)
                    or prev_err.startswith(SUBAGENT_STEP_TIMEOUT_ERROR)
                    or prev_err.startswith(SUBAGENT_IDLE_ERROR)
                    or prev_err == '子任务超时'
                )
                if (prefs.get('subagent_escalate_effort', True) and not continuation and not prev_timed_out
                        and (not effort or levels.get(effort, 0) >= levels.get(old, 0))):
                    upgraded = escalate_effort(
                        old or effort, engine, model=model, db=settings,
                        account=account or previous_account,
                    )
                    effort = max((upgraded, effort), key=lambda v: levels.get(v, 0))
                effort = effort or old
                if verify_rework:
                    routing_reason = f'验收未通过原地整改（承接 {resume_run_id}），思考深度：{old or "默认"} → {effort or "默认"}'
                elif continuation:
                    routing_reason = f'超时自动续跑（承接 {resume_run_id}），思考深度保持：{effort or "默认"}'
                elif prev_timed_out:
                    routing_reason = f'续跑 {resume_run_id}（上轮超时，思考深度保持：{effort or "默认"}）'
                else:
                    routing_reason = f'续跑 {resume_run_id}，思考深度：{old or "默认"} → {effort or "默认"}'
                if allowed_paths is None:
                    allowed_paths = prev.get('allowed_paths')
                prior_context = prev.get('resume_context') or _compact_context(prev.get('task'), prev.get('content'))
            else:
                routed = resolve_routed_subagent_config(settings, harness=harness, model=model, effort=effort,
                                                       account=account, task_kind=task_kind, strict=True)
                engine, model, effort = routed['harness'], routed['model'], routed['effort']
                account = routed.get('account', '')
                routing_reason = routing_reason or routed['routing_reason']
            account = account.strip()
            # 子代理账号锁定：未显式指定账号时，锁定账号优先于历史 prefs 中的旧账号。
            locked_account = ''
            if not explicit_account and engine in ALIASES:
                lock_getter = getattr(af, 'get_subagent_locked_account', None)
                if callable(lock_getter):
                    try:
                        locked_account = str(lock_getter(settings, engine) or '').strip()
                    except Exception:
                        locked_account = ''
            if locked_account:
                # 强制以锁定账号为准，即使历史偏好曾解析出其他账号。
                account = locked_account
            if engine.startswith('custom_'):
                if not account and previous_account and any(
                        bound_engine == prev['harness'] and key == previous_account
                        for bound_engine, key, _ in gb.find_bindings_for_provider(settings, engine)):
                    account = previous_account
                engine, account = _channel_binding(settings, engine, model, account)
            else:
                if not account and resume_run_id and engine == prev['harness']:
                    account = previous_account
                if account:
                    account = resolve_account(settings, engine, account,
                        allow_initial_default=not explicit_account and bool(resume_run_id))
            if resume_run_id and engine == prev['harness'] and (not account or account == previous_account):
                prev_session_id = prev.get('engine_session_id') or ''
                resume_account_locked = bool(previous_account or prev_session_id)
            # 仅未显式指定账号、未命中账号锁定、且总开关开启时，才允许同渠道自动切号。
            account_locked = bool(locked_account)
            allow_auto_switch = ((engine in ALIASES) and (not explicit_account)
                                 and (not account_locked) and af.is_auto_switch_enabled(settings))
        if not (allowed_paths is None or isinstance(allowed_paths, str) or
                isinstance(allowed_paths, list) and all(isinstance(p, str) for p in allowed_paths)):
            raise ValueError('允许修改路径必须是字符串或字符串列表')
        if snap_mod:
            allowed_list = snap_mod.normalize_allowed_paths(workspace_dir, allowed_paths)
        else:
            raw_paths = allowed_paths.split(',') if isinstance(allowed_paths, str) else allowed_paths or []
            root = Path(workspace_dir).resolve()
            allowed_list = [str((root / path.strip()).resolve().relative_to(root)) for path in raw_paths if path.strip()]
    except (ValueError, TypeError) as exc:
        return {'ok': False, 'error': str(exc)}
    thread_id = thread_id or get_turn_env('TAILAI_THREAD_ID', '')
    parent_run_id = parent_run_id or get_turn_env('TAILAI_PARENT_SUBAGENT_ID', '')
    if message_id is None:
        try:
            message_id = int(get_turn_env('TAILAI_MESSAGE_ID') or 0)
        except ValueError:
            message_id = 0
    parent_mode = (get_turn_env('TAILAI_PARENT_PERMISSION_MODE') or 'auto').strip().lower()
    mode = 'auto' if permission_mode == 'delegate' else permission_mode
    if parent_mode == 'plan' or read_only or task_kind == 'review':
        mode = 'plan'
    exit_id = resolve_effective_exit_id('auto', engine)
    direct_exit = _default_direct_exit()
    start = time.monotonic()
    exec_started = None
    waited = 0.0
    base_routing_reason = routing_reason
    owned = proc = None
    lock_stack = contextlib.ExitStack()
    lock_root = None
    ignore_run_ids = set()
    before = {}
    acc = cli.StreamTurnAccumulator(engine, model=model)
    acc.requested_effort = (effort or '').strip()
    prompt = task
    gateway = local_provider = None
    raw_model = ''
    executor = 'native-cli'
    error = ''
    name = ENGINE_SPECS.get(engine, {}).get('name', engine)
    store = None
    owns_store = recorded = False
    last_flush, last_count, last_usage = start, -1, None
    # 切号轨迹、已尝试账号与原始请求模型：网关账号会改写 cli 模型，切号匹配须用原模型。
    account_switches: list[dict[str, Any]] = []
    # 全渠道账号耗尽强停机信号：置位后由 persist() 落库并在最终报告回显，交由用户决定是否切换渠道。
    all_accounts_exhausted = False
    tried_accounts: set[str] = set()
    requested_model = model
    stderr_text = ''
    # 早停回交与运行中检查点状态：统一由 persist() 落库并在最终报告中回显。
    replan_needed, replan_reason, replan_trigger = False, '', ''
    checkpoint_stopped = False
    steer_note, last_steer_ts, steer_routing_added = '', 0.0, False
    checkpoint: dict[str, Any] = {}
    last_checkpoint_at, last_checkpoint_step = 0.0, 0
    # 单步活跃看门狗：任一 stdout/stderr 输出或工具状态切换都重置计时，覆盖运行中工具僵死与纯静默卡死。
    last_progress_at = time.monotonic()
    last_running_sig: tuple[str, ...] = ()
    hard_timed_out = False
    step_timed_out = False
    idle_stalled = False

    def begin_record():
        nonlocal store, owns_store, recorded
        with contextlib.suppress(Exception):
            owns_store = db is None or getattr(db, 'read_only', False)
            store = HubDatabase(getattr(db, 'db_path', DB_PATH), read_only=False) if owns_store else db
            common = dict(thread_id=thread_id, message_id=message_id, parent_run_id=parent_run_id,
                depth=depth + 1, harness=engine, harness_name=name, model=model, effort=effort, permission_mode=mode,
                exit_id=exit_id, workspace_dir=workspace_dir, task=task)
            # 建记录即带上当前生效账号，卡片头部与详情抽屉首屏无需等待首次 persist 刷新。
            metrics = {}
            acct_id, acct_label = _resolve_run_account_meta(store or db, engine, account, gateway)
            if acct_id:
                metrics['account_id'] = acct_id
            if acct_label:
                metrics['account_label'] = acct_label
            extra = dict(root_run_id=root_run_id, resumed_from_run_id=resume_run_id,
                round_index=round_index, max_rounds=max_rounds, task_kind=task_kind, allowed_paths=allowed_list,
                routing_reason=routing_reason)
            if metrics:
                extra['stage_metrics'] = metrics
            try:
                store.create_subagent_run(run_id, **common, **extra)
            except TypeError:
                store.create_subagent_run(run_id, **common)
            recorded = True

    def persist(*, extra=None, is_finished=False, **fields):
        if recorded:
            with contextlib.suppress(Exception):
                effective_model = model or getattr(acc, 'detected_model', '')
                if effective_model:
                    fields['model'] = effective_model
                fields.update(thinking=acc.thinking, tool_events=acc.tool_events, content=acc.content,
                              tool_count=len(acc.tool_events), duration_ms=int((time.monotonic()-start)*1000))
                used = bool(acc.api_steps or acc.input_tokens or acc.output_tokens or acc.cost_usd
                            or acc.content or acc.thinking or acc.tool_events)
                if used or gateway or local_provider:
                    stage = acc.build_telemetry(model=effective_model, user_prompt=task if used else '',
                        final_prompt=prompt if used else '',
                        duration_ms=fields['duration_ms'],
                        finished=is_finished)
                    stage['executor'] = executor
                    fields.update(stage_metrics=stage, **{key: stage[key] for key in
                        ('input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd')})
                # 每次落库都刷新当前生效账号，切号后自动覆盖为新账号；不改动网关/本地渠道的计费字段。
                acct_id, acct_label = _resolve_run_account_meta(store or db, engine, account, gateway)
                if acct_id or acct_label:
                    metrics = fields.setdefault('stage_metrics', {})
                    if acct_id:
                        metrics['account_id'] = acct_id
                    if acct_label:
                        metrics['account_label'] = acct_label
                if account_switches and account:
                    # 切号轨迹与当前生效账号一并落库，供前端展示与续跑沿用。
                    metrics = fields.setdefault('stage_metrics', {})
                    metrics['account_switches'] = list(account_switches)
                if replan_needed or checkpoint:
                    # 早停结论与检查点随每次落库同步，前端和主审都能看到最新状态。
                    metrics = fields.get('stage_metrics')
                    if not isinstance(metrics, dict):
                        metrics = {}
                        fields['stage_metrics'] = metrics
                    if replan_needed:
                        metrics['replan'] = dict(needed=True, reason=replan_reason, trigger=replan_trigger)
                    if checkpoint:
                        metrics['checkpoint'] = dict(checkpoint)
                if all_accounts_exhausted:
                    # 全渠道账号耗尽：随每次落库同步强停机信号，供前端与主审及时感知。
                    fields.setdefault('stage_metrics', {})['all_accounts_exhausted'] = True
                effort_adj = getattr(acc, 'effort_adjustment', None)
                if isinstance(effort_adj, dict) and effort_adj:
                    fields.setdefault('stage_metrics', {})['effort_adjustment'] = dict(effort_adj)
                if extra:
                    try:
                        store.update_subagent_run(run_id, **fields, **extra)
                        return
                    except TypeError:
                        pass
                store.update_subagent_run(run_id, **fields)

    def progress():
        nonlocal last_flush, last_count, last_usage
        now, count = time.monotonic(), len(acc.tool_events)
        usage = (len(acc.api_steps), acc.input_tokens, acc.cached_tokens, acc.output_tokens, acc.reasoning_tokens, acc.cost_usd)
        if now - last_flush >= .5 or count != last_count or usage != last_usage:
            last_flush, last_count, last_usage = now, count, usage
            persist()
            if on_progress:
                on_progress(dict(harness_name=name, tool_count=count, run_id=run_id))

    def queued(holders, overlaps):
        nonlocal routing_reason
        routing_reason = f'{base_routing_reason}｜排队等锁：等待 {holders} 释放（{overlaps}）'.lstrip('｜')
        persist(routing_reason=routing_reason)
        if on_progress:
            on_progress(dict(harness_name=name, tool_count=len(acc.tool_events), run_id=run_id,
                             status='queued', routing_reason=routing_reason))

    def execution_remaining():
        remaining = exec_started + exec_budget - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        return remaining

    try:
        try:
            if not task.strip() or mode not in ('auto', 'plan') or not Path(workspace_dir).is_dir():
                raise ValueError('任务、权限模式或工作区无效')
            if db is None and DB_PATH.exists():
                owned = db = HubDatabase(DB_PATH, read_only=True)
            if engine in ALIASES:
                account = account or ea.active(db, engine)
                if not explicit_account and not resume_account_locked and account == ea.DEFAULT:
                    account = gb.canonical_account(db, engine, account)
                if not explicit_account and not resume_account_locked and not account_locked:
                    # 未显式选号且未继承/锁定账号时，按网关模型自动反查对应绑定账号。
                    account = _resolve_gateway_model_account(db, engine, model, account)
                lock_stack.enter_context(ea.bound(db, engine, account))
                gateway = gb.provider_for_engine(db, engine)
                if gateway:
                    raw_model = gb.resolve_raw_model(db, engine, model)
                    if model and gateway['models'] and raw_model not in gateway['models']:
                        raise ValueError('所选模型不在此账号绑定的渠道目录中')
                    model = gb.cli_model(engine, gb.binding(db, engine), raw_model)
                    executor = f'{engine}-cli'
                    acc.gateway_billing = gb.billing_fields(db, engine, gateway, raw_model)
                    acc.gateway_multiplier = gateway['cost_multiplier']
                    name = f"{name}（{gb.binding(db, engine)['name']}）"
                else:
                    local_provider = gb.local_provider_for_default(db, engine)
                    if local_provider:
                        raw_model = model or local_provider['local_model']
                        acc.gateway_billing = gb.local_billing_fields(db, engine, local_provider, raw_model)
                        acc.gateway_multiplier = local_provider['cost_multiplier']
            if snap_mod and mode == 'auto':
                lock_root = _storage_root('subagent_locks', db, workspace_dir)
                ignore_run_ids = set()
                if depth == 1 and parent_run_id:
                    # 即使白名单不重叠也要校验父锁；只跳过祖先锁，子任务仍单独持锁。
                    for lock in snap_mod.inspect_workspace_lock_conflicts(workspace_dir, lock_root):
                        if lock['run_id'] != parent_run_id:
                            continue
                        if not snap_mod._is_ancestor_pid(lock['pid']):
                            raise ValueError('父任务写锁不属于存活的祖先进程，已拒绝等待')
                        parent_paths = lock['allowed_paths']
                        if not allowed_list:
                            allowed_list = list(parent_paths)
                        elif not all(snap_mod.is_path_allowed(path, parent_paths) for path in allowed_list):
                            error = '子任务白名单超出父任务的允许修改路径'
                            return {'ok': False, 'error': error}
                        ignore_run_ids = {parent_run_id}
                if str(thread_id or '').strip():
                    # 同会话父主对话锁属于当前子进程的祖先进程时，不阻塞其派生的子代理。
                    for lock in snap_mod.inspect_workspace_lock_conflicts(workspace_dir, lock_root):
                        if (lock.get('holder_kind') == 'main_turn'
                                and lock.get('thread_id') == str(thread_id)
                                and lock.get('run_id')
                                and snap_mod._is_ancestor_pid(lock.get('pid'))):
                            ignore_run_ids.add(lock['run_id'])
            if gateway:
                exit_id = gb.effective_exit(db, engine, provider=gateway)
            local = gb.local_gateway(db, engine, gateway)
            if local:
                exit_id = direct_exit
        finally:
            begin_record()
        billing_provider = gateway or local_provider
        tried_accounts.add(account)
        # 事前预检：可写记录已就绪、正式构造 env/cmd 之前，先切到未耗尽的同渠道账号。
        if allow_auto_switch and not resume_account_locked:
            # 兼容旧版签名：仅在 maybe_pre_switch_account 支持时传入子代理锁定范围。
            pre_kwargs: dict[str, Any] = {}
            try:
                pre_params = inspect.signature(af.maybe_pre_switch_account).parameters
                if 'lock_scope' in pre_params or any(
                        param.kind is inspect.Parameter.VAR_KEYWORD for param in pre_params.values()):
                    pre_kwargs['lock_scope'] = 'subagent'
            except (TypeError, ValueError):
                pre_kwargs = {}
            pre = await af.maybe_pre_switch_account(
                store or db, engine, account, model=requested_model, **pre_kwargs)
            if pre:
                # 区分“额度耗尽预检”与“优先消耗即将到期积分”，前端与记录需展示不同原因。
                switch_trigger = str(pre.get('trigger') or 'precheck')
                from_label = pre.get('from_label') or af.account_label(store or db, engine, account)
                to_label = pre.get('to_label') or pre['to_account']
                account = pre['to_account']
                account_switches.append(dict(from_account=pre.get('from_account') or '', from_label=from_label,
                                             to_account=account, to_label=to_label, trigger=switch_trigger,
                                             reason=pre.get('reason') or ''))
                if switch_trigger == 'expiring_credits':
                    switch_note = f'优先消耗即将到期积分，由「{from_label}」自动切至「{to_label}」'
                else:
                    switch_note = f'原账号「{from_label}」额度已耗尽，自动切至「{to_label}」'
                routing_reason = f'{routing_reason}｜{switch_note}'.lstrip('｜')
                # 同步基线原因，避免后续等锁文案覆盖事前切号记录。
                base_routing_reason = routing_reason
                with ea.bound(db, engine, account):
                    gateway = gb.provider_for_engine(db, engine)
                    local_provider = None
                    raw_model = ''
                    name = ENGINE_SPECS.get(engine, {}).get('name', engine)
                    executor = 'native-cli'
                    if gateway:
                        raw_model = gb.resolve_raw_model(db, engine, requested_model)
                        model = gb.cli_model(engine, gb.binding(db, engine), raw_model)
                        executor = f'{engine}-cli'
                        acc.gateway_billing = gb.billing_fields(db, engine, gateway, raw_model)
                        acc.gateway_multiplier = gateway['cost_multiplier']
                        name = f"{name}（{gb.binding(db, engine)['name']}）"
                        exit_id = gb.effective_exit(db, engine, provider=gateway)
                    else:
                        local_provider = gb.local_provider_for_default(db, engine)
                        if local_provider:
                            raw_model = requested_model or local_provider['local_model']
                            acc.gateway_billing = gb.local_billing_fields(db, engine, local_provider, raw_model)
                            acc.gateway_multiplier = local_provider['cost_multiplier']
                        exit_id = resolve_effective_exit_id('auto', engine)
                    local = gb.local_gateway(db, engine, gateway)
                    if local:
                        exit_id = direct_exit
                    billing_provider = gateway or local_provider
                tried_accounts.add(account)
                persist(routing_reason=routing_reason)

        def check_budget(*, live=False):
            if billing_provider:
                error = providers.provider_budget_error(store or db, billing_provider['id'],
                                                        model=raw_model, acc=acc if live else None,
                                                        exclude_run_id=run_id)
                if error:
                    if live:
                        persist()
                    raise providers.ProviderBudgetStopped(error)

        if not allow_auto_switch:
            # 开启自动切号时不在循环外抛错，交给循环内的预算检查走切号流程。
            check_budget()
        progress()
        # 基础环境只取一次，每轮按账号复制后单独覆盖，避免切号时残留上一账号的路径。
        base_env, preexec = cli.get_runner_user_env()
        apply_turn_context_to_env(base_env)
        base_env.pop(TURN_CTX_FILE_ENV, None)
        base_env['TAILAI_DELEGATE_MAX_PARALLEL'] = str(delegate_max_parallel)
        if not base_env.get('TAILAI_SUBAGENT_LOCK_WAIT_SEC', '').strip():
            base_env['TAILAI_SUBAGENT_LOCK_WAIT_SEC'] = str(lock_wait_sec)
        exec_budget = max(15.0, min(float(timeout_sec), 1800.0))
        if snap_mod:
            if mode == 'auto':
                # 获锁才开始计入执行预算；排队期间仍保留总耗时供前端展示。
                exec_started, waited = await _queue_workspace_write_lock(lock_stack, workspace_dir, run_id,
                    lock_root, allowed_list, timeout_sec, is_cancelled, queued, ignore_run_ids=ignore_run_ids,
                    lock_wait_sec=lock_wait_sec, db=store or db, thread_id=str(thread_id or ''))
                if waited >= .5:
                    routing_reason = f'{base_routing_reason}｜等锁 {int(round(waited))}s 后执行'.lstrip('｜')
                    persist(routing_reason=routing_reason)
                    if on_progress:
                        on_progress(dict(harness_name=name, tool_count=len(acc.tool_events), run_id=run_id,
                                         status='running', routing_reason=routing_reason,
                                         lock_acquired=True, waited_lock_sec=round(waited, 2)))
            before = await asyncio.to_thread(snap_mod.capture_run_baseline, workspace_dir, run_id, allowed_paths=allowed_list,
                read_only=(mode == 'plan'), snap_root=_storage_root('subagent_snaps', db, workspace_dir))
        else:
            before = await asyncio.to_thread(_snapshot_workspace, workspace_dir)
        bounded_task = task
        if str(handoff or '').strip():
            # 结构化交接计划放在任务最前面，子代理先读主审给出的上下文与边界。
            bounded_task = '【结构化交接计划】\n' + str(handoff).strip() + '\n\n' + bounded_task
        if allowed_list:
            bounded_task += '\n安全边界：仅允许修改以下白名单路径：' + json.dumps(allowed_list, ensure_ascii=False) + '；禁止执行 git commit / git push / git reset --hard。'
        if waited > 0 and mode == 'auto' and not read_only:
            bounded_task += ('\n【锁释放通知】前序持锁任务刚结束并释放写锁，目标文件可能已更新；'
                             '动手改动前请先重新读取目标文件最新内容，避免覆盖前序变更。')
        if mode == 'auto' and not read_only:
            # 可写任务显式约定早停回交，避免子代理在同一错误上空耗到超时。
            bounded_task += ('\n早停回交约定：若同一验证或命令连续失败 2 次、前置假设/接口与实际不符、'
                             '或遇到未约定的设计取舍，请立即停止继续试错，不要空耗到超时；直接以 '
                             + REPLAN_MARKER + ' 开头简洁说明已完成改动、报错原文与待主审裁决的问题。')
        supplement = cli.local_rules_text(workspace_dir).strip()
        base_prompt = f'当前工作区补充规则：\n{supplement[:128000]}\n\n{bounded_task}' if supplement else bounded_task
        attempt_prompt = ''
        # 两类 Pi 上游 400 均只允许本单自愈一次，避免失败时无限重跑。
        max_effort_downgraded = False
        routing_400_retried = False

        async def drain_stderr(handle) -> None:
            """并发排空 stderr，最多保留 16384 字节，避免阻塞管道与内存膨胀。"""
            nonlocal stderr_text, last_progress_at
            buf = bytearray()
            while True:
                try:
                    chunk = await handle.stderr.read(4096)
                except Exception:
                    break
                if not chunk:
                    break
                last_progress_at = time.monotonic()
                if len(buf) < 16384:
                    buf.extend(chunk[:16384 - len(buf)])
                    stderr_text = bytes(buf).decode(errors='replace')

        # 同渠道内最多切 8 次号，实际次数受候选账号数限制。
        while True:
            with ea.bound(db, engine, account):
                model = requested_model
                gateway = gb.provider_for_engine(db, engine)
                local_provider = None
                raw_model = ''
                name = ENGINE_SPECS.get(engine, {}).get('name', engine)
                executor = 'native-cli'
                if gateway:
                    raw_model = gb.resolve_raw_model(db, engine, model)
                    if model and gateway['models'] and raw_model not in gateway['models']:
                        raise ValueError('所选模型不在此账号绑定的渠道目录中')
                    model = gb.cli_model(engine, gb.binding(db, engine), raw_model)
                    executor = f'{engine}-cli'
                    acc.gateway_billing = gb.billing_fields(db, engine, gateway, raw_model)
                    acc.gateway_multiplier = gateway['cost_multiplier']
                    name = f"{name}（{gb.binding(db, engine)['name']}）"
                    exit_id = gb.effective_exit(db, engine, provider=gateway)
                else:
                    local_provider = gb.local_provider_for_default(db, engine)
                    if local_provider:
                        raw_model = model or local_provider['local_model']
                        acc.gateway_billing = gb.local_billing_fields(db, engine, local_provider, raw_model)
                        acc.gateway_multiplier = local_provider['cost_multiplier']
                    exit_id = resolve_effective_exit_id('auto', engine)
                billing_provider = gateway or local_provider
                local = gb.local_gateway(db, engine, gateway)
                if local:
                    exit_id = direct_exit
                env = dict(base_env)
                if engine == 'droid':
                    env['HOME'] = str(ea._default_home('droid'))
                ea.environment(env, engine, account)
                model = gb.configure_env(db, engine, env, model)
                with ea.bound(db):
                    ea.export_selection(env)
                env.update(TAILAI_SUBAGENT_DEPTH=str(depth + 1), TAILAI_PARENT_PERMISSION_MODE=mode,
                           TAILAI_PARENT_SUBAGENT_ID=run_id, TAILAI_THREAD_ID=thread_id, TAILAI_MESSAGE_ID=str(message_id or ''))
                if local:
                    gb.direct_env(env)
                # 仅网关 HTTPS 上游走本机连接池；普通单测和非 HTTPS 地址保持原样。
                if keepalive_mod is not None and (gateway or local_provider):
                    try:
                        env = await keepalive_mod.rewrite_env_for_keepalive(env)
                    except Exception:
                        pass
                elif exit_id != direct_exit and exit_router is not None:
                    probe = await asyncio.wait_for(exit_router.before_turn(exit_id), 15)
                    if not probe.get('ok'):
                        raise ValueError('指定出口不可用，已阻断子任务')
                    env = exit_router.build_cli_env(env, exit_id, pty_mode=False)
                elif exit_id != direct_exit:
                    router = LocalExitProxyRouter()
                    try:
                        _, writer = await asyncio.wait_for(asyncio.open_connection(router.host, router.port), 2)
                        writer.close()
                        await writer.wait_closed()
                    except (TimeoutError, OSError) as exc:
                        raise ValueError('本地防裸连网关未监听，已阻断子任务') from exc
                    env = router.build_cli_env(env, exit_id, pty_mode=False)
                else:
                    for key in ('http_proxy', 'https_proxy', 'all_proxy'):
                        env.pop(key, None)
                        env.pop(key.upper(), None)
                if engine == 'agy':
                    if db is None and DB_PATH.exists():
                        owned = db = HubDatabase(DB_PATH, read_only=True)
                    override = usage_core.build_agy_auto_compact_override_env(db, model or requested_model)
                    if override:
                        env['AGY_CLI_AUTO_COMPACT_OVERRIDE'] = override
                    else:
                        env.pop('AGY_CLI_AUTO_COMPACT_OVERRIDE', None)
                kimi_mode = 'oauth'
                if engine in ('glm', 'kimi'):
                    if db is None and DB_PATH.exists():
                        owned = db = HubDatabase(DB_PATH, read_only=True)
                    if engine == 'glm':
                        config = cli.get_glm_config(db, include_secret=True) if db else {}
                        base, token = config.get('anthropic_base'), config.get('api_key')
                        model = model or 'glm-5.3'
                    else:
                        auth = cli.inspect_kimi_local_auth(Path(env['HOME']), db)
                        kimi_mode = auth['mode']
                        base, token = 'https://api.kimi.com/coding', auth.get('token')
                    if engine == 'glm' or kimi_mode == 'api_key':
                        if not token:
                            raise ValueError('子代理未配置密钥')
                        env.update(CLAUDE_CONFIG_DIR=cli.ThreadRunManager._ensure_isolated_claude_home(env['HOME'], '.claude-' + engine),
                                   ANTHROPIC_BASE_URL=base, ANTHROPIC_AUTH_TOKEN=token, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1')
                        acc = cli.StreamTurnAccumulator('claude', model=model)
                        acc.requested_effort = (effort or '').strip()
                        if engine == 'kimi':
                            model = model or 'kimi-for-coding'
                prompt = attempt_prompt or base_prompt
                if prior_context and not prev_session_id and not attempt_prompt:
                    prompt = '上轮任务与回复（供参考）：' + json.dumps(prior_context, ensure_ascii=False) + '\n本轮任务：' + prompt
                if engine == 'codex' and prev_session_id:
                    acc._codex_usage_baseline = cli.codex_usage_baseline(
                        env.get('CODEX_HOME') or str(Path(env['HOME']) / '.codex'), prev_session_id)
                resume_options = dict(resume_session_id=prev_session_id) if prev_session_id else {}
                use_dsh_acp = engine == 'deepseek' and not gateway
                if use_dsh_acp:
                    executor = 'dsh-acp'
                    cmd, payload = [], None
                elif engine in ('pi', 'openclaw'):
                    cmd, payload = await asyncio.to_thread(cli.build_cli_command, engine, prompt, workspace_dir, model, effort, mode, env=env, **resume_options)
                    acc.session_id = cmd[cmd.index('--session-id') + 1]
                else:
                    cmd, payload = cli.build_cli_command(engine, prompt, workspace_dir, model, effort, mode, kimi_mode=kimi_mode, **resume_options)
                stderr_text = ''
                rc, is_budget, budget_err, finished_status = -1, False, '', ''
                dsh_stop: asyncio.Event | None = asyncio.Event() if use_dsh_acp else None
                try:
                    if is_cancelled and is_cancelled():
                        raise ValueError('子任务已取消')
                    if exec_started is None:
                        exec_started = time.monotonic()
                    execution_remaining()
                    check_budget()

                    async def consume_dsh_acp():
                        nonlocal last_progress_at, proc
                        from . import dsh_acp_server

                        def _on_acp_progress():
                            nonlocal last_progress_at
                            last_progress_at = time.monotonic()
                            progress()

                        def _on_acp_register(handle):
                            nonlocal proc
                            proc = handle

                        _, acp_rc, acp_err = await dsh_acp_server.run_dsh_acp_server(
                            binary=ENGINE_SPECS['deepseek']['binary'],
                            env=env,
                            preexec=preexec,
                            workspace=workspace_dir,
                            prompt=prompt,
                            model=model,
                            effort=effort,
                            permission=mode,
                            resume=prev_session_id,
                            attachments=None,
                            control=None,
                            acc=acc,
                            progress=_on_acp_progress,
                            register=_on_acp_register,
                            reuse_pool=False,
                            stop_event=dsh_stop,
                        )
                        if acp_err and acp_err not in acc.errors:
                            acc.errors.append(acp_err)
                        return int(acp_rc)

                    async def consume():
                        nonlocal last_progress_at
                        err_task = asyncio.create_task(drain_stderr(proc))
                        try:
                            if payload:
                                proc.stdin.write(payload)
                                await proc.stdin.drain()
                            proc.stdin.close()
                            async for line in proc.stdout:
                                last_progress_at = time.monotonic()
                                raw_line = line.decode(errors='replace')
                                # DeepSeek dsh 的 NDJSON 事件流使用专用解析器。
                                changed = (_feed_deepseek_event(acc, raw_line) if engine == 'deepseek'
                                           else acc.feed_line(raw_line))
                                if billing_provider and 'usage' in changed:
                                    check_budget(live=True)
                                if changed:
                                    progress()
                            rc = await proc.wait()
                            # 进程退出后 stderr 随即 EOF，等收尾让额度文本完整。
                            with contextlib.suppress(Exception):
                                await asyncio.wait_for(err_task, 3)
                            return rc
                        finally:
                            if not err_task.done():
                                err_task.cancel()
                                await asyncio.gather(err_task, return_exceptions=True)

                    if not use_dsh_acp:
                        # 启动途中被取消也要拿到进程句柄，才能回收整个进程组。
                        launch = asyncio.create_task(asyncio.create_subprocess_exec(
                            *cli_platform.prepare_subprocess_command(cmd, env=env), cwd=workspace_dir, env=env,
                            **({} if cli_platform.is_windows_platform() else {'preexec_fn': preexec, 'start_new_session': preexec is None}),
                            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                            stderr=asyncio.subprocess.PIPE, limit=4*1024*1024, **cli_platform.subprocess_kwargs()))
                        try:
                            proc = await asyncio.shield(launch)
                        except asyncio.CancelledError:
                            with contextlib.suppress(Exception):
                                proc = await launch
                            raise

                    # 官方 WorkBuddy 子代理实际拉起进程后，异步写入独立使用键，
                    # 交由主服务在使用过程中触发签到；此处覆盖事前预检与运行期自动切号后的实际执行账号。
                    if engine == 'workbuddy' and not gateway and not local_provider and not local:
                        target_db = (store if (store is not None and not getattr(store, 'read_only', False))
                                     else (db if (db is not None and not getattr(db, 'read_only', False)) else None))
                        if target_db is not None:
                            with contextlib.suppress(Exception):
                                from . import workbuddy_checkin
                                fn = getattr(workbuddy_checkin, 'record_workbuddy_account_usage', None)
                                if callable(fn):
                                    fn(target_db, account)

                    remaining = execution_remaining()
                    last_progress_at = time.monotonic()
                    last_running_sig = ()
                    stream = asyncio.create_task(consume_dsh_acp() if use_dsh_acp else consume())
                    try:
                        async with asyncio.timeout(remaining):
                            while not stream.done():
                                if is_cancelled and is_cancelled():
                                    if dsh_stop is not None:
                                        dsh_stop.set()
                                    raise ValueError('子任务已取消')
                                progress()
                                await asyncio.wait([stream], timeout=.2)
                                running_tools = [
                                    (str(item.get('id') or idx), str(item.get('title') or '').strip())
                                    for idx, item in enumerate(acc.tool_events)
                                    if str(item.get('status') or '') == 'running'
                                ]
                                running_sig = tuple(tid for tid, _ in running_tools)
                                if running_sig != last_running_sig:
                                    last_running_sig = running_sig
                                    last_progress_at = time.monotonic()
                                if step_timeout_sec and float(step_timeout_sec) > 0 and not stream.done():
                                    now_step = time.monotonic()
                                    if now_step - last_progress_at >= float(step_timeout_sec):
                                        if dsh_stop is not None:
                                            dsh_stop.set()
                                        if running_tools:
                                            raise SubagentStepTimeout('tool', running_tools[-1][1])
                                        raise SubagentStepTimeout('idle', '')
                                # 轮询主审写入的中途信号，支持手动收口与追加指令。
                                sig = read_subagent_signal(run_id, db=store or db)
                                if sig and sig.get('action') == 'checkpoint_stop':
                                    checkpoint_stopped = True
                                    replan_needed = True
                                    replan_reason = str(sig.get('note') or '').strip() or '用户手动触发中途收口交主审'
                                    replan_trigger = 'checkpoint_stop'
                                    elapsed = max(0.0, time.monotonic() - (exec_started or start))
                                    pct = min(100, int(elapsed * 100 / max(1.0, exec_budget)))
                                    checkpoint = dict(step_count=len(acc.tool_events), elapsed_sec=int(elapsed), budget_pct=pct,
                                                      stopped=True, stop_note=replan_reason, steer_note=steer_note, warning='')
                                    routing_reason = f'{routing_reason}｜中途收口交主审'.lstrip('｜')
                                    if dsh_stop is not None:
                                        dsh_stop.set()
                                    if proc:
                                        await _stop_group(proc)
                                        proc = None
                                    persist(routing_reason=routing_reason)
                                    break
                                if sig and sig.get('action') == 'steer_note' and float(sig.get('ts') or 0) > last_steer_ts:
                                    last_steer_ts = float(sig.get('ts') or time.time())
                                    steer_note = str(sig.get('note') or '').strip()[:400]
                                    elapsed = max(0.0, time.monotonic() - (exec_started or start))
                                    pct = min(100, int(elapsed * 100 / max(1.0, exec_budget)))
                                    checkpoint = dict(checkpoint, step_count=len(acc.tool_events), elapsed_sec=int(elapsed),
                                                      budget_pct=pct, steer_note=steer_note)
                                    if not steer_routing_added:
                                        routing_reason = f'{routing_reason}｜主对话收到用户追加指令'.lstrip('｜')
                                        steer_routing_added = True
                                    persist(routing_reason=routing_reason)
                                # 连续同类失败说明在当前路线空耗，立即早停回交主审。
                                repeated = _detect_repeated_tool_failure(acc.tool_events)
                                if repeated:
                                    replan_needed = True
                                    replan_reason = repeated
                                    replan_trigger = 'repeated_failure'
                                    routing_reason = f'{routing_reason}｜连续同类失败早停回交'.lstrip('｜')
                                    if dsh_stop is not None:
                                        dsh_stop.set()
                                    if proc:
                                        await _stop_group(proc)
                                        proc = None
                                    persist(routing_reason=routing_reason)
                                    break
                                # 里程碑检查点：按工具步数或 60% 预算周期落库，供前端与主审观察进度。
                                elapsed = max(0.0, time.monotonic() - (exec_started or start))
                                pct = min(100, int(elapsed * 100 / max(1.0, exec_budget)))
                                now_m = time.monotonic()
                                if (len(acc.tool_events) >= last_checkpoint_step + _CHECKPOINT_TOOL_INTERVAL
                                        or (pct >= 60 and now_m - last_checkpoint_at >= 10)):
                                    last_checkpoint_step = len(acc.tool_events)
                                    last_checkpoint_at = now_m
                                    checkpoint = dict(step_count=len(acc.tool_events), elapsed_sec=int(elapsed), budget_pct=pct,
                                                      stopped=False, stop_note='', steer_note=steer_note,
                                                      warning=f'已耗时超整单上限 60%（{int(elapsed)}/{int(exec_budget)} 秒），可按需中途收口' if pct >= 60 else '')
                                    persist()
                            if checkpoint_stopped or replan_trigger == 'repeated_failure':
                                # 早停回交时不解析正常结果，也不按非零退出码覆盖成功状态。
                                rc, finished_status = 0, 'done'
                            else:
                                rc = stream.result()
                                finished_status = acc.finish(rc)
                                if finished_status == 'error':
                                    error = f'原生客户端执行失败（退出码 {rc}）'
                    finally:
                        if dsh_stop is not None:
                            dsh_stop.set()
                        stream.cancel()
                        await asyncio.gather(stream, return_exceptions=True)
                    if checkpoint_stopped or replan_trigger == 'repeated_failure':
                        # 早停回交直接结束切号循环，不再尝试换号重跑。
                        break
                except providers.ProviderBudgetStopped as exc:
                    is_budget, budget_err = True, str(exc) or '渠道预算已用尽'
                    error = budget_err
                # 一次性 AGY 子代理也会把全部终端告警放在正文尾行，先剥离并转为真实失败。
                sub_verify = False
                if engine == 'agy' and finished_status != 'error' and not is_budget:
                    cleaned_body, err_kind, err_detail = af.strip_agy_terminal_error(acc.content)
                    if err_kind:
                        acc.content = cleaned_body
                        sub_verify = err_kind == 'verification'
                        if err_kind == 'provider_stop':
                            acc.agy_provider_stop = True
                            error = f'上游模型流式输出中断（AGY 内置重试已耗尽），已保留本轮进度：{err_detail[:300] or "（未提供错误详情）"}'
                        elif err_kind == 'verification':
                            error = 'AGY 上游触发 Google 账号二次核验拦截（HTTP 403: Verification Required）'
                        else:
                            error = f'AGY 上游请求异常，已保留本轮进度：{err_detail[:400] or "（未提供错误详情）"}'
                        rc = 1
                        finished_status = 'error'
                        acc.errors.append(error)
                # 软额度耗尽：退出码 0、正文却是软 429/额度报错，也要按额度耗尽处理，不能当成功返回。
                # 兼容尚未提供正文判定的账号模块版本，退回用错误文本正则匹配正文。
                soft_quota_check = (getattr(af, 'is_soft_quota_exhausted_content', None)
                                    or (lambda text: af.is_quota_exhausted_error('', text)))
                # 先识别软额度耗尽，再决定是否自动切号：锁定账号也必须如实报错而不是伪装成功。
                soft_quota_detected = (finished_status != 'error' and not is_budget
                                       and bool(soft_quota_check(acc.content)))
                soft_quota = soft_quota_detected and allow_auto_switch
                if (finished_status != 'error' and not is_budget and not soft_quota_detected
                        and not acc.tool_events and af.is_soft_cli_error_content(acc.content)):
                    rc = 1
                    finished_status = 'error'
                    error = acc.content.strip()[:500]
                    acc.content = ''
                if finished_status != 'error' and not is_budget and not soft_quota_detected:
                    break
                try:
                    time_left = execution_remaining()
                except TimeoutError:
                    time_left = 0
                # 软额度耗尽时正文本身就是报错原文，直接用它拼接诊断文本。
                err_blob = (acc.content.strip() if soft_quota_detected
                            else '\n'.join([*acc.errors, stderr_text, budget_err]).strip())
                quota_exhausted = bool(soft_quota_detected or af.is_quota_exhausted_error(
                    err_blob, acc.content, provider_budget_stopped=is_budget))
                agy_verify_err = (engine == 'agy' and af.is_agy_verification_error(
                    err_blob, acc.content, verification_flag=sub_verify))
                if (not is_budget and not quota_exhausted and time_left > 15
                        and engine == 'pi' and finished_status == 'error'):
                    if _is_pi_reasoning_effort_max_error(err_blob, effort) and not max_effort_downgraded:
                        # 保留累加器中的工具事件与遥测，只降档并沿当前会话续跑。
                        max_effort_downgraded = True
                        if proc:
                            await _stop_group(proc)
                            proc = None
                        effort = 'xhigh'
                        acc.requested_effort = effort
                        acc.errors.clear()
                        error = ''
                        if acc.session_id and (acc.tool_events or acc.content.strip()):
                            prev_session_id = acc.session_id
                            attempt_prompt = (
                                '上游不支持 reasoning_effort=max，已自动降档为 xhigh。'
                                '请沿用当前会话与已保留的工具进度，从当前进度继续完成原任务，不要重复已完成的修改。'
                                '\n\n原任务：\n' + base_prompt)
                        else:
                            # 尚未产生进展时丢弃失败会话，从头以 xhigh 重跑。
                            prev_session_id = ''
                            attempt_prompt = ''
                        routing_reason = f'{routing_reason}｜上游不支持 max 已自动降档为 xhigh 重试'.lstrip('｜')
                        persist(routing_reason=routing_reason)
                        continue
                    if _is_pi_transient_routing_400(err_blob) and not routing_400_retried:
                        # 混池偶发路由冲突先退避重试一次，同样优先沿用已有进度。
                        routing_400_retried = True
                        if proc:
                            await _stop_group(proc)
                            proc = None
                        await asyncio.sleep(_PI_ROUTING_400_RETRY_DELAY)
                        acc.errors.clear()
                        error = ''
                        if acc.session_id and (acc.tool_events or acc.content.strip()):
                            prev_session_id = acc.session_id
                            attempt_prompt = (
                                '上游路由异常已自动重试。请沿用当前会话与已保留的工具进度，'
                                '从当前进度继续完成原任务，不要重复已完成的修改。\n\n原任务：\n' + base_prompt)
                        else:
                            prev_session_id = ''
                            attempt_prompt = ''
                        routing_reason = f'{routing_reason}｜上游路由异常已自动重试'.lstrip('｜')
                        persist(routing_reason=routing_reason)
                        continue
                # 额度耗尽或 AGY 核验拦截且剩余时间足够时，只在同渠道内切换备用账号。
                if not (allow_auto_switch and (quota_exhausted or agy_verify_err) and time_left > 15):
                    # 剩余时间不足无法切号：软额度耗尽也不能把 429 伪装成成功返回。
                    if soft_quota_detected:
                        error = err_blob[:500]
                        acc.content = ''
                    elif finished_status == 'error':
                        # 非限额失败：汇总原生客户端的结构化错误与 stderr，保留可读的失败原因。
                        detail = _summarize_cli_error(acc.errors, stderr_text, budget_err)
                        if detail:
                            error = f'原生客户端执行失败（退出码 {rc}）：{detail}'
                    # 锁定或显式指定账号导致单账号耗尽：只给友好提示，绝不误标全渠道耗尽。
                    if (quota_exhausted or agy_verify_err) and not allow_auto_switch and (account_locked or explicit_account):
                        hint = ('当前账号已手动锁定，未自动切换备用账号；如需自动切号请取消锁定'
                                if account_locked else
                                '本轮已显式指定账号，未自动切换备用账号；如需自动切号请取消显式账号')
                        error = (error + '\n' + hint).strip()
                    break
                # 先停掉旧子进程，避免两个账号的进程同时写同一工作区。
                if proc:
                    await _stop_group(proc)
                    proc = None
                af.mark_account_exhausted(store or db, engine, account, requested_model,
                    reset_at=af.parse_reset_timestamp(err_blob), reason=err_blob[:240])
                # 到达 8 次上限时不再选号，统一走「无可用备用号」分支保留真实错误。
                cand = (await af.select_failover_account(store or db, engine, account, requested_model,
                    exclude_accounts=tried_accounts)) if len(account_switches) < 8 else None
                if not cand:
                    if agy_verify_err and not quota_exhausted:
                        # 核验拦截没有同渠道备用号：交回主审重规划，但绝不改派其他渠道。
                        replan_needed = True
                        replan_trigger = 'agy_verification_required'
                        replan_reason = ('AGY 渠道当前账号触发 Google 二次核验拦截且同渠道暂无其他可用备用账号；'
                                         '严禁擅自改派其他渠道')
                        suffix = '（同渠道暂无其他可用备用账号，未自动切换其他渠道）'
                        base_err = (_summarize_cli_error(acc.errors, stderr_text, budget_err, max_chars=400)
                                    or error or err_blob)
                        error = f'{base_err}{suffix}'
                        break
                    # 全渠道账号耗尽：置强停机与重规划信号，严禁自动改派其他渠道，必须停下交由用户选择。
                    all_accounts_exhausted = True
                    replan_needed = True
                    replan_trigger = 'channel_quota_exhausted'
                    replan_reason = (f'渠道「{name}」全部已登录可用账号均暂无可用额度；严禁擅自改派其他渠道，'
                                     '请立即停下并交由用户选择切换渠道或模型')
                    suffix = '（已尝试该渠道全部已登录可用账号，均暂无可用额度；未自动切换其他渠道，请停下来交由用户选择切换渠道）'
                    # 软额度耗尽时正文是报错原文，先清空正文再保留真实错误；否则汇总结构化错误详情。
                    if soft_quota:
                        acc.content = ''
                        base_err = err_blob[:400]
                    else:
                        base_err = _summarize_cli_error(acc.errors, stderr_text, budget_err, max_chars=400) or error
                    error = f'{base_err}{suffix}'
                    break
                prev_account, prev_label = account, af.account_label(store or db, engine, account)
                with contextlib.suppress(Exception):
                    # 只读库写入失败时仅本轮不切换激活号，不影响继续执行。
                    af.activate_failover_account(store or db, engine, cand['account_id'])
                account = cand['account_id']
                tried_accounts.add(account)
                # 新账号不续用旧账号的原生会话。
                prev_session_id = ''
                switch_trigger = ('agy_verification_required'
                                  if agy_verify_err and not quota_exhausted else 'quota_exhausted')
                account_switches.append(dict(from_account=prev_account, from_label=prev_label, to_account=account,
                                             to_label=cand['account_label'], trigger=switch_trigger, reason=err_blob[:240]))
                if switch_trigger == 'agy_verification_required':
                    switch_note = f'原账号「{prev_label}」触发 Google 二次核验拦截，自动切至「{cand["account_label"]}」'
                else:
                    switch_note = f'原账号「{prev_label}」额度已耗尽，自动切至「{cand["account_label"]}」'
                routing_reason = f'{routing_reason}｜{switch_note}'.lstrip('｜')
                persist(routing_reason=routing_reason)
                # 软额度耗尽时正文是 429 原文，绝不能当作“已输出正文片段”喂给新账号。
                useful_content = '' if soft_quota else acc.content
                if useful_content.strip() or acc.tool_events:
                    attempt_prompt = af.build_midturn_continuation_prompt(
                        base_prompt, useful_content, acc.tool_events, from_label=prev_label, to_label=cand['account_label'])
                else:
                    # 无有效正文和工具事件时直接以 base_prompt 重跑。
                    attempt_prompt = ''
                acc = cli.StreamTurnAccumulator(engine, model=model)
                acc.requested_effort = (effort or '').strip()
                error = ''
    except asyncio.CancelledError:
        error = '子任务已取消'
        raise
    except TimeoutError:
        hard_timed_out = True
        error = f'{SUBAGENT_TIMEOUT_ERROR}（已达 {int(round(exec_budget))} 秒上限）'
    except SubagentStepTimeout as exc:
        step_timed_out = True
        secs = int(round(float(step_timeout_sec or 0)))
        if exc.kind == 'tool':
            tool_note = f'工具「{exc.tool_title[:80]}」' if exc.tool_title else '当前工具'
            error = f'{SUBAGENT_STEP_TIMEOUT_ERROR}（{tool_note}连续 {secs} 秒无进展）'
        else:
            idle_stalled = True
            error = f'{SUBAGENT_IDLE_ERROR}（连续 {secs} 秒无输出）'
    except Exception as exc:
        error = str(exc) or type(exc).__name__
    finally:
        async def finish():
            nonlocal error, replan_needed, replan_reason, replan_trigger
            if proc and (error or proc.returncode is None):
                await _stop_group(proc)
            changes = dict(changed_files=[], summary='快照不完整，需独立核查工作区', diff_excerpt='')
            if before and snap_mod:
                try:
                    change_kwargs = {}
                    if mode == 'auto' and allowed_list:
                        change_kwargs['concurrent_allowed_paths'] = await asyncio.to_thread(
                            snap_mod.collect_concurrent_locked_paths, workspace_dir, lock_root, run_id=run_id,
                            since_ts=float(before.get('captured_at') or 0.0), until_ts=time.time(),
                            ignore_run_ids=ignore_run_ids)
                        change_kwargs['self_touched_paths'] = _extract_self_touched_write_paths(workspace_dir, acc.tool_events)
                    changes.update(await asyncio.to_thread(snap_mod.collect_run_changes, workspace_dir, before,
                                                            allowed_paths=allowed_list, **change_kwargs))
                    if not before.get('is_git'):
                        changes['diff_excerpt'] = ''
                except Exception as exc:
                    error = error or f'工作区核验失败：{exc}'
            elif before:
                changes = await asyncio.to_thread(_summarize_workspace_changes, workspace_dir, before)
            if is_cancelled and is_cancelled():
                error = '子任务已取消'
            # 正文自带早停标记时，即使没有外部信号也要回交主审重规划。
            if not replan_needed:
                self_reason = _extract_replan_signal(acc.content)
                if self_reason:
                    replan_needed = True
                    replan_reason = self_reason
                    replan_trigger = 'self_report'
            status = 'cancelled' if error == '子任务已取消' else 'error' if error else 'done'
            extra = dict(file_changes=changes.get('file_changes', []), allowed_paths=allowed_list, engine_session_id=acc.session_id or prev_session_id,
                         effort=effort, routing_reason=routing_reason,
                         resume_context=_compact_context(task, acc.content, changes=changes, replan_reason=replan_reason))
            # 子代理正文落库前固化截图等易失图片，失败不得阻断收尾
            if acc.content:
                with contextlib.suppress(Exception):
                    await asyncio.to_thread(lm_mod.snapshot_ephemeral_images, acc.content, thread_workspace=workspace_dir)
            persist(extra=extra, is_finished=True, status=status, error_text=error, changed_files=changes['changed_files'], change_summary=changes['summary'],
                    diff_excerpt=changes['diff_excerpt'], finished_at=time.time())
            if before and before.get('snap_dir') and not error:
                await asyncio.to_thread(_schedule_snapshot_prune, Path(before['snap_dir']).parent)
            return changes

        # 信号也可能在采集差异时到来，等收尾落库后再释放写锁。
        finishing = asyncio.create_task(finish())
        try:
            changes = await asyncio.shield(finishing)
        except asyncio.CancelledError:
            error = '子任务已取消'
            await finishing
            raise
        finally:
            # 先清理信号文件，避免下一次续跑误读上一轮的收口/追加指令。
            clear_subagent_signal(run_id, db=store or db)
            lock_stack.close()
            if owns_store and store:
                with contextlib.suppress(Exception):
                    store.close()
            if owned:
                owned.close()
    tools = [item['title'] for item in acc.tool_events[:12]]
    paths = changes['changed_files']
    evidence = (f"共 {len(paths)} 个文件：{', '.join(paths[:15])}" + (' 等' if len(paths) > 15 else '')
                if paths else '本次未检测到工作区文件变更')
    if paths or not before or '不完整' in changes['summary']:
        evidence = '\n'.join(filter(None, (evidence, changes['summary'], changes['diff_excerpt'])))
    for key, label in [('out_of_scope_files', '越界修改'), ('secret_warning_files', '敏感文件'), ('head_changed', 'Git HEAD 已改变')]:
        if changes.get(key):
            evidence += f'\n⚠ {label}：' + (', '.join(changes[key]) if isinstance(changes[key], list) else '请核验')
    if changes.get('concurrent_external_files'):
        concurrent_paths = changes['concurrent_external_files']
        evidence += ('\n（信息：已排除同期并发任务文件：' + ', '.join(concurrent_paths[:15])
                     + (' 等' if len(concurrent_paths) > 15 else '') + '）')
    duration = int((time.monotonic()-start)*1000)
    return dict(ok=not error, run_id=run_id, parent_run_id=parent_run_id, depth=depth+1, harness=engine, harness_name=name, model=model, effort=effort, permission_mode=mode,
                account=account, exit_id=exit_id, duration_ms=duration, tool_count=len(acc.tool_events), tools=tools, content=acc.content, executor=executor,
                round_index=round_index, max_rounds=max_rounds, root_run_id=root_run_id, routing_reason=routing_reason,
                thinking_chars=len(acc.thinking), error=error,
                replan_needed=replan_needed, replan_reason=replan_reason, checkpoint_stopped=checkpoint_stopped,
                all_accounts_exhausted=all_accounts_exhausted,
                timed_out=hard_timed_out, step_timed_out=step_timed_out, stalled=idle_stalled,
                effective_tool_count=sum(1 for item in acc.tool_events
                                         if not _tool_event_failed(item) and str(item.get('status') or '') != 'running'),
                changed_files=paths, change_summary=changes['summary'], diff_excerpt=changes['diff_excerpt'],
                formatted_report=(f'子代理：{name}｜会话：{run_id}｜模式：{mode}｜出口：{exit_id}｜耗时：{duration} 毫秒｜轮次：{round_index}/{max_rounds}\n'
                                  + (f'【渠道额度已耗尽 · 必须停下询问用户】当前渠道（{name}）全部已登录可用账号均暂无可用额度，系统未自动切换至其他渠道。严禁擅自改派其他渠道，请立即暂停任务并告知用户，由用户决定切换至哪个渠道或模型。\n' if all_accounts_exhausted else '')
                                  + (f'【建议主审重规划】{replan_reason}\n' if replan_needed else '')
                                  + (f'【运行期间用户追加指示】{steer_note}\n' if steer_note else '')
                                  + f'【工作区客观变更】{evidence}\n【子代理自述】\n' + (error or acc.content)))


_ONCE_SIGNATURE = inspect.signature(_run_harness_subagent_once)
_VERDICT_RE = re.compile(r'验收结论\s*[：:]\s*(不通过|未通过|通过)')


def _normalize_verify_cmds(raw: list[str] | tuple[str, ...] | str | None) -> list[str]:
    """把客观验收命令归一为去空字符串列表。"""
    if raw is None:
        return []
    items = [raw] if isinstance(raw, str) else list(raw)
    return [str(item).strip() for item in items if isinstance(item, str) and item.strip()]


def _parse_acceptance_verdict(text: str) -> tuple[bool, str]:
    """解析只读盲审子代理的最终结论行；未明确输出「通过」一律按未通过处理。"""
    body = str(text or '').strip()
    matches = list(_VERDICT_RE.finditer(body))
    if not matches:
        return False, ('只读盲审未输出明确的「验收结论：通过」，请对照验收条件核查补齐后重试。\n' + body[:2000]).strip()
    verdict = matches[-1].group(1)
    if verdict == '通过':
        return True, body[:2000]
    return False, body[:3000]


def _build_acceptance_task_note(verify_cmds: list[str], acceptance: str) -> str:
    """在首轮任务尾部附上系统自动验收标准，让执行子代理一开始就对齐交付口径。"""
    lines = ['\n【本单系统自动验收条件】交卷后系统将自动按以下标准客观核验；未通过将直接在原会话打回整改：']
    if verify_cmds:
        lines.append('1）客观验收命令（退出码均须为 0）：')
        for idx, cmd in enumerate(verify_cmds, 1):
            lines.append(f'   - 命令 {idx}：`{cmd}`')
    if acceptance:
        lines.append(f'{"2）" if verify_cmds else "1）"}验收条件（交卷后由独立只读盲审核验）：\n{acceptance}')
    return '\n'.join(lines)


async def _run_single_verify_cmd(cmd: str, workspace_dir: str, env: dict[str, str], preexec, *,
                                 timeout_sec: float, is_cancelled: Callable[[], bool] | None = None) -> dict[str, Any]:
    """在工作区内执行单条客观验收命令，支持取消、限时与进程组清理。"""
    started = time.monotonic()
    proc = None
    try:
        shell_kwargs = ({} if cli_platform.is_windows_platform()
                        else {'preexec_fn': preexec, 'start_new_session': preexec is None})
        proc = await asyncio.create_subprocess_shell(
            cmd, cwd=workspace_dir, env=env,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            **shell_kwargs, **cli_platform.subprocess_kwargs(),
        )
        reader = asyncio.create_task(proc.communicate())
        deadline = started + max(15.0, min(float(timeout_sec), 600.0))
        while not reader.done():
            if is_cancelled and is_cancelled():
                await _stop_group(proc)
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)
                return dict(cmd=cmd, ok=False, rc=-1, timed_out=False, cancelled=True,
                            duration_ms=int((time.monotonic() - started) * 1000), output='子任务已取消')
            left = deadline - time.monotonic()
            if left <= 0:
                await _stop_group(proc)
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)
                return dict(cmd=cmd, ok=False, rc=-1, timed_out=True, cancelled=False,
                            duration_ms=int((time.monotonic() - started) * 1000),
                            output=f'验收命令超过 {int(round(timeout_sec))} 秒未完成，已终止')
            await asyncio.wait([reader], timeout=min(0.2, left))
        raw_out, _ = reader.result()
        text = (raw_out or b'').decode(errors='replace').strip()
        if len(text) > 4000:
            text = '…（前文已截断）\n' + text[-4000:]
        rc = int(proc.returncode if proc.returncode is not None else -1)
        return dict(cmd=cmd, ok=(rc == 0), rc=rc, timed_out=False, cancelled=False,
                    duration_ms=int((time.monotonic() - started) * 1000), output=text)
    except Exception as exc:
        if proc and proc.returncode is None:
            await _stop_group(proc)
        return dict(cmd=cmd, ok=False, rc=-1, timed_out=False, cancelled=False,
                    duration_ms=int((time.monotonic() - started) * 1000), output=str(exc))


async def _run_verify_commands(cmds: list[str], workspace_dir: str, *, timeout_sec: float,
                               is_cancelled: Callable[[], bool] | None = None) -> tuple[bool, list[dict[str, Any]], str]:
    """顺序执行全部客观验收命令，遇失败或取消立即返回客观日志。"""
    base_env, preexec = cli.get_runner_user_env()
    apply_turn_context_to_env(base_env)
    base_env.pop(TURN_CTX_FILE_ENV, None)
    results: list[dict[str, Any]] = []
    for cmd in cmds:
        item = await _run_single_verify_cmd(cmd, workspace_dir, base_env, preexec,
                                            timeout_sec=timeout_sec, is_cancelled=is_cancelled)
        results.append(item)
        if not item['ok']:
            reason = ('已取消' if item['cancelled'] else
                      f'超时（{int(round(timeout_sec))}s）' if item['timed_out'] else
                      f'退出码 {item["rc"]}')
            detail = f"失败命令：`{cmd}`（{reason}）\n输出摘录：\n{item['output'] or '（无输出）'}"
            return False, results, detail
    summary = '\n'.join(f"- `{item['cmd']}`：通过（退出码 0，耗时 {item['duration_ms']}ms）" for item in results)
    return True, results, summary


def _build_blind_review_prompt(*, original_task: str, acceptance: str, changed_files: list[str],
                               change_summary: str, diff_excerpt: str, verify_results: list[dict[str, Any]],
                               executor_summary: str) -> str:
    """构造子代理侧独立只读盲审提示词。"""
    files_line = ', '.join(changed_files[:20]) if changed_files else '（本轮未检测到文件变更）'
    verify_block = ('\n'.join(
        f"- `{item['cmd']}`：{'通过' if item['ok'] else '失败'}（rc={item['rc']}，{item['duration_ms']}ms）"
        for item in verify_results
    ) if verify_results else '（未配置客观验收命令）')
    return (
        '你是独立只读验收审查子代理，严禁修改文件，只依据工作区实际代码、客观变更与命令结果核验是否满足全部验收条件；严禁盲信执行子代理自述。\n'
        f'【原任务目标】\n{original_task[:2500]}\n\n'
        f'【验收条件】\n{acceptance}\n\n'
        f'【累计客观变更文件】{files_line}\n'
        f'【变更摘要】{change_summary or "无"}\n'
        + (f'【净 Diff 摘录】\n{diff_excerpt[:6000]}\n\n' if diff_excerpt else '\n')
        + f'【系统客观验收命令结果】\n{verify_block}\n\n'
        + '上述【系统客观验收命令结果】已由宿主系统独立执行采集（并非执行子代理自述），可直接作为客观依据采信；'
          '只读盲审无需也不能运行 shell 命令复跑。请聚焦使用只读文件工具（如读取、检索、列目录）核对实际源码、变更边界与验收条件。\n\n'
        + f'【执行子代理自述（仅供参考，须自行核验）】\n{executor_summary[:1500]}\n\n'
        '请使用只读工具核对关键文件与边界条件，然后必须在回复末尾输出明确结论行：\n'
        '- 全部满足验收条件：写「验收结论：通过」并简要列出客观核验依据；\n'
        '- 存在未满足项或缺陷：写「验收结论：不通过」，随后按编号列出具体、可执行的「整改清单」。'
    )


def _build_verify_rework_prompt(*, rework_round: int, max_rework: int, fail_stage_label: str,
                                fail_detail: str, verify_cmds: list[str], acceptance: str) -> str:
    """构造验收未通过后的子代理侧原地整改指令。"""
    criteria_lines = []
    if verify_cmds:
        criteria_lines.append('客观验收命令：' + ' ; '.join(verify_cmds))
    if acceptance:
        criteria_lines.append('验收条件：' + acceptance)
    return (
        f'【验收未通过 · 子代理侧自动打回整改（第 {rework_round}/{max_rework} 轮）】\n'
        '请针对下方客观失败项直接排查并修复，修复后务必确认满足全部验收标准再汇报；'
        f'若发现前置假设或设计取舍必须由主审裁决，请立即以 {REPLAN_MARKER} 开头说明阻塞点并回交。\n'
        f'【失败环节】{fail_stage_label}\n'
        f'【失败详情与整改清单】\n{fail_detail[:3500]}\n'
        + (f'【原验收标准】\n' + '\n'.join(criteria_lines) if criteria_lines else '')
    )


def _persist_acceptance_failure(db: HubDatabase | None, run_id: str, error_text: str, *, cancelled: bool = False) -> None:
    """验收耗尽上限仍未通过时，同步回写末轮子代理状态，避免前端卡片误标已完成。"""
    if not run_id:
        return
    with contextlib.suppress(Exception):
        owns = db is None or getattr(db, 'read_only', False)
        store = HubDatabase(getattr(db, 'db_path', DB_PATH), read_only=False) if owns else db
        try:
            store.update_subagent_run(run_id, status='cancelled' if cancelled else 'error', error_text=error_text)
        finally:
            if owns and store:
                store.close()


async def run_harness_subagent(*args, verify_cmds: list[str] | tuple[str, ...] | str | None = None,
                               acceptance: str = '', verify_rounds: int | None = None,
                               verify_cmd_timeout_sec: float | None = None, **kwargs) -> dict[str, Any]:
    """执行子代理；支持两层超时（单步活跃超时 + 整单上限），以及子代理侧客观验收与同侧只读盲审闭环。"""
    bound = _ONCE_SIGNATURE.bind(*args, **kwargs)
    bound.apply_defaults()
    params = dict(bound.arguments)
    cmds = _normalize_verify_cmds(verify_cmds)
    criteria = str(acceptance or '').strip()
    effective_mode = 'auto' if params['permission_mode'] == 'delegate' else params['permission_mode']
    parent_mode = (get_turn_env('TAILAI_PARENT_PERMISSION_MODE') or 'auto').strip().lower()
    if parent_mode == 'plan' or params['read_only'] or str(params['task_kind'] or '').strip().lower() == 'review':
        effective_mode = 'plan'
    gate_active = bool(cmds or criteria) and effective_mode == 'auto'
    original_task = str(params.get('task') or '')
    if gate_active:
        params['task'] = original_task + _build_acceptance_task_note(cmds, criteria)

    result = await _run_harness_subagent_once(**params)
    is_cancelled = params.get('is_cancelled')
    if (not gate_active or not result.get('ok') or result.get('replan_needed')
            or result.get('checkpoint_stopped') or result.get('all_accounts_exhausted')
            or (is_cancelled and is_cancelled())):
        return result

    raw_vr = verify_rounds
    if raw_vr is None:
        env_vr = get_turn_env('TAILAI_SUBAGENT_VERIFY_ROUNDS')
        if env_vr is not None and str(env_vr).strip():
            raw_vr = env_vr
    runtime = resolve_subagent_runtime(params.get('db'), dict(
        subagent_verify_rounds=raw_vr,
        subagent_step_timeout=params.get('step_timeout_sec'),
    ))
    limit = runtime['subagent_verify_rounds']
    cmd_timeout = float(verify_cmd_timeout_sec if verify_cmd_timeout_sec is not None else runtime['subagent_step_timeout'])
    try:
        eff_depth = params['subagent_depth'] if params['subagent_depth'] is not None else int(get_turn_env('TAILAI_SUBAGENT_DEPTH') or '0')
    except ValueError:
        eff_depth = 2

    exec_runs = [result]
    review_runs: list[dict[str, Any]] = []
    rounds_log: list[dict[str, Any]] = []
    verify_cmd_ms = 0
    verify_passed = False
    stop_reason = ''
    last_fail_stage = ''
    last_fail_detail = ''
    aborted_by_cancel = False

    for rework_idx in range(limit + 1):
        last_exec = exec_runs[-1]
        accumulated_files = list(dict.fromkeys(
            path for item in exec_runs for path in (item.get('changed_files') or [])
        ))
        round_entry: dict[str, Any] = dict(
            round=rework_idx + 1, exec_run_id=last_exec.get('run_id', ''),
            verify_cmds=[], review_run_id='', passed=False, fail_stage='', fail_summary='',
        )
        cmd_ok, cmd_results, cmd_text = True, [], ''
        if cmds:
            cmd_ok, cmd_results, cmd_text = await _run_verify_commands(
                cmds, params['workspace_dir'], timeout_sec=cmd_timeout, is_cancelled=is_cancelled)
            verify_cmd_ms += sum(int(item.get('duration_ms') or 0) for item in cmd_results)
            round_entry['verify_cmds'] = [dict(cmd=item['cmd'], ok=item['ok'], rc=item['rc'],
                                               duration_ms=item['duration_ms']) for item in cmd_results]
            if any(item.get('cancelled') for item in cmd_results):
                aborted_by_cancel = True
                round_entry.update(fail_stage='cancelled', fail_summary='子任务已取消')
                rounds_log.append(round_entry)
                stop_reason = '子任务已取消'
                break
            if not cmd_ok:
                last_fail_stage = '客观验收命令'
                last_fail_detail = cmd_text
                round_entry.update(fail_stage='verify_cmd', fail_summary=cmd_text[:600])

        review_ok = True
        reviewer_error = ''
        if cmd_ok and criteria:
            if eff_depth >= 1:
                round_entry['review_skipped'] = '已达最大嵌套深度，仅执行客观命令'
            else:
                review_prompt = _build_blind_review_prompt(
                    original_task=original_task, acceptance=criteria, changed_files=accumulated_files,
                    change_summary=str(last_exec.get('change_summary') or ''),
                    diff_excerpt=str(last_exec.get('diff_excerpt') or ''),
                    verify_results=cmd_results, executor_summary=str(last_exec.get('content') or ''),
                )
                review_params = dict(
                    params,
                    task=review_prompt,
                    permission_mode='plan',
                    read_only=True,
                    task_kind='review',
                    allowed_paths=None,
                    resume_run_id='',
                    run_id='',
                    handoff='',
                    continuation=False,
                    verify_rework=False,
                    parent_run_id=last_exec.get('run_id', ''),
                    subagent_depth=eff_depth + 1,
                    timeout_sec=min(float(params['timeout_sec']), 600.0),
                    routing_reason=f"子代理侧只读盲审（验收 {last_exec.get('run_id', '')}）",
                )
                if not str(params.get('account') or '').strip() and str(last_exec.get('account') or '').strip():
                    # 盲审会清空 resume_run_id；显式继承执行轮的实际账号，避免重新掉回 default。
                    review_params['account'] = last_exec['account']
                review_res = await _run_harness_subagent_once(**review_params)
                review_runs.append(review_res)
                round_entry['review_run_id'] = review_res.get('run_id', '')
                if review_res.get('error') == '子任务已取消' or (is_cancelled and is_cancelled()):
                    aborted_by_cancel = True
                    round_entry.update(fail_stage='cancelled', fail_summary='子任务已取消')
                    rounds_log.append(round_entry)
                    stop_reason = '子任务已取消'
                    break
                if not review_res.get('ok'):
                    review_ok = False
                    reviewer_error = str(review_res.get('error') or '盲审执行失败')
                    last_fail_stage = '子代理侧只读盲审异常'
                    last_fail_detail = reviewer_error
                    round_entry.update(fail_stage='reviewer_error', fail_summary=reviewer_error[:600])
                else:
                    verdict_ok, feedback = _parse_acceptance_verdict(review_res.get('content') or '')
                    if not verdict_ok:
                        review_ok = False
                        last_fail_stage = '子代理侧只读盲审'
                        last_fail_detail = feedback
                        round_entry.update(fail_stage='blind_review', fail_summary=feedback[:600])
                    else:
                        round_entry['review_summary'] = feedback[:500]

        if cmd_ok and review_ok:
            round_entry['passed'] = True
            rounds_log.append(round_entry)
            verify_passed = True
            break

        rounds_log.append(round_entry)
        if reviewer_error:
            stop_reason = f'子代理侧只读盲审异常：{reviewer_error[:200]}'
            break
        if rework_idx >= limit:
            stop_reason = f'已达子代理侧自动验收整改上限（{limit} 轮）' if limit else '已关闭子代理侧自动验收整改'
            break
        if is_cancelled and is_cancelled():
            aborted_by_cancel = True
            stop_reason = '子任务已取消'
            break

        rework_prompt = _build_verify_rework_prompt(
            rework_round=rework_idx + 1, max_rework=limit,
            fail_stage_label=last_fail_stage, fail_detail=last_fail_detail,
            verify_cmds=cmds, acceptance=criteria,
        )
        rework_params = dict(
            params,
            task=rework_prompt,
            harness='',
            model='',
            effort='',
            resume_run_id=last_exec['run_id'],
            run_id='',
            handoff='',
            continuation=False,
            verify_rework=True,
        )
        next_exec = await _run_harness_subagent_once(**rework_params)
        exec_runs.append(next_exec)
        if (not next_exec.get('ok') or next_exec.get('replan_needed')
                or next_exec.get('checkpoint_stopped') or next_exec.get('all_accounts_exhausted')):
            if next_exec.get('error') == '子任务已取消':
                aborted_by_cancel = True
            stop_reason = (next_exec.get('replan_reason') or next_exec.get('error') or '整改轮次提前中止')
            break

    final = dict(exec_runs[-1])
    files = list(dict.fromkeys(path for item in exec_runs for path in (item.get('changed_files') or [])))
    final['changed_files'] = files
    final['duration_ms'] = (sum(int(item.get('duration_ms') or 0) for item in exec_runs)
                            + sum(int(item.get('duration_ms') or 0) for item in review_runs)
                            + verify_cmd_ms)
    final['tool_count'] = sum(int(item.get('tool_count') or 0) for item in exec_runs)
    final['acceptance_gate'] = dict(
        passed=verify_passed,
        rounds=len(rounds_log),
        rework_count=len(exec_runs) - 1,
        limit=limit,
        stop_reason=stop_reason,
        verify_cmds=cmds,
        acceptance=criteria,
        history=rounds_log,
        review_run_ids=[item.get('run_id', '') for item in review_runs],
    )
    chain_parts = []
    for idx, item in enumerate(exec_runs, 1):
        role = '执行' if idx == 1 else f'整改{idx - 1}'
        chain_parts.append(f"{role} {item.get('run_id', '')}")
    if review_runs:
        chain_parts.append(f"盲审 {review_runs[-1].get('run_id', '')}")
    chain_text = ' → '.join(chain_parts)
    if verify_passed:
        checks = []
        if cmds:
            checks.append(f'客观命令 {len(cmds)}/{len(cmds)} 通过')
        if review_runs:
            checks.append(f"只读盲审 {review_runs[-1].get('run_id', '')} 通过")
        note = f"【子代理侧验收通过】{chain_text}（{' · '.join(checks) or '已通过'}）"
        if files:
            note += f"；累计变更 {len(files)} 个文件：{', '.join(files[:15])}" + (' 等' if len(files) > 15 else '')
        note += '。主对话仅需轻量终验，无需重复执行上述已通过命令。'
    else:
        brief = last_fail_detail.splitlines()[0][:240] if last_fail_detail else stop_reason
        if final.get('ok'):
            err_msg = '子任务已取消' if aborted_by_cancel else f'验收未通过（{stop_reason}）：{brief}'
            final['ok'] = False
            final['error'] = err_msg
            _persist_acceptance_failure(params.get('db'), final.get('run_id', ''), err_msg, cancelled=aborted_by_cancel)
        note = f"【子代理侧验收未通过】{chain_text}；终止原因：{stop_reason or '未通过'}"
        if last_fail_stage and last_fail_detail:
            note += f'\n【末轮失败环节】{last_fail_stage}\n{last_fail_detail[:1800]}'
    final['formatted_report'] = note + '\n' + str(final.get('formatted_report') or final.get('error') or '')
    return final


def main():
    apply_turn_context_to_env(os.environ)
    os.environ.pop(TURN_CTX_FILE_ENV, None)
    parser = argparse.ArgumentParser(description='TailAI 原生子代理')
    parser.add_argument('--harness', '-H', default='', help='原生引擎：' + ', '.join(ALIASES))
    parser.add_argument('--cwd', '-C', default=os.getcwd())
    parser.add_argument('--mode', choices=('auto', 'plan', 'delegate'), default='plan' if (get_turn_env('TAILAI_PARENT_PERMISSION_MODE') or '').strip().lower() == 'plan' else 'auto')
    parser.add_argument('--model', '-m', default='')
    parser.add_argument('--effort', '-e', default='')
    parser.add_argument('--account', default='', help='引擎账号 ID 或备注名')
    parser.add_argument('--timeout', type=float, help='整单兜底上限秒数（180~1800）')
    parser.add_argument('--step-timeout', type=float, default=None, help='单步活跃超时秒数（60~600）')
    parser.add_argument('--verify-cmd', action='append', default=[], help='客观验收命令（可重复传入），未通过时在子代理侧自动整改')
    parser.add_argument('--acceptance', default='', help='自然语言验收条件，客观命令通过后自动派同侧只读盲审')
    parser.add_argument('--verify-rounds', type=int, default=None, help='验收未通过时的子代理侧自动整改上限（0~3）')
    parser.add_argument('--json', action='store_true')
    parser.add_argument('--resume', default='')
    parser.add_argument('--handoff', default='')
    parser.add_argument('--task-kind', choices=_TASK_KINDS, default='implement')
    parser.add_argument('--allowed-paths', default='')
    parser.add_argument('--read-only', action='store_true')
    parser.add_argument('--inspect', default='')
    parser.add_argument('--file', default='')
    parser.add_argument('--list', action='store_true')
    parser.add_argument('task', nargs='?')
    args = parser.parse_args()
    with _settings_db(None) as db, ea.inherited(db, os.environ):
        return _main(args, parser, db)


def _main(args, parser, db):
    if args.list:
        print(json.dumps(list_available_harnesses(db), ensure_ascii=False, indent=2))
        return 0
    if args.inspect:
        try:
            print(inspect_run_diff(db, args.inspect, args.file))
            return 0
        except ValueError as exc:
            parser.error(str(exc))
    task = args.task or (sys.stdin.read() if not sys.stdin.isatty() else '')
    try:
        account = getattr(args, 'account', '')
        config = (dict(harness=args.harness, model=args.model, effort=args.effort,
                       timeout=args.timeout or resolve_subagent_runtime(db)['default_subagent_timeout'],
                       account=account, routing_reason='') if args.resume else
                  resolve_routed_subagent_config(db, task_kind=args.task_kind, harness=args.harness, model=args.model,
                                                effort=args.effort, account=account, timeout=args.timeout, strict=True))
        options = dict(routing_reason=config['routing_reason'])
        if args.resume:
            options['resume_run_id'] = args.resume
        if getattr(args, 'handoff', ''):
            # 主审给定的结构化交接计划透传给子代理，放在任务最前面。
            options['handoff'] = args.handoff
        if args.allowed_paths or args.read_only or args.task_kind != 'implement':
            options.update(allowed_paths=args.allowed_paths or None, read_only=args.read_only, task_kind=args.task_kind)
        if getattr(args, 'step_timeout', None) is not None:
            options['step_timeout_sec'] = clamp_runtime_value('subagent_step_timeout', args.step_timeout)
        if getattr(args, 'verify_cmd', None):
            options['verify_cmds'] = list(args.verify_cmd)
        if getattr(args, 'acceptance', ''):
            options['acceptance'] = args.acceptance
        if getattr(args, 'verify_rounds', None) is not None:
            options['verify_rounds'] = args.verify_rounds

        async def run_cli():
            loop = asyncio.get_running_loop()
            main_task = asyncio.current_task()
            cancelled_by_signal = None

            def cancel(signum):
                nonlocal cancelled_by_signal
                # 重复信号不打断正在执行的回收与落库。
                if cancelled_by_signal is None:
                    cancelled_by_signal = signum
                    main_task.cancel()

            with contextlib.ExitStack() as handlers:
                for signum in (signal.SIGTERM, signal.SIGINT):
                    with contextlib.suppress(NotImplementedError, RuntimeError):
                        loop.add_signal_handler(signum, cancel, signum)
                        handlers.callback(loop.remove_signal_handler, signum)
                try:
                    result = await run_harness_subagent(config['harness'], task, args.cwd, args.mode,
                        config['model'], config['effort'], config['timeout'], db=db,
                        is_cancelled=lambda: cancelled_by_signal is not None,
                        # 明确告知是否由命令行 --account 显式锁定，不随环境变量默认账号变化
                        explicit_account=bool(account.strip()),
                        **({'account': config['account']} if config.get('account') else {}), **options)
                except asyncio.CancelledError:
                    if cancelled_by_signal is None:
                        raise
                    result = None
                return result, cancelled_by_signal

        result, cancelled_by_signal = asyncio.run(run_cli())
        if cancelled_by_signal is not None:
            return 128 + cancelled_by_signal
    except ValueError as exc:
        parser.error(str(exc))
    print(json.dumps(result, ensure_ascii=False) if args.json else result.get('formatted_report') or result['error'])
    return int(not result['ok'])


if __name__ == '__main__':
    sys.exit(main())
