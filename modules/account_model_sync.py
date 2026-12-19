"""账号维度动态模型拉取与每日首次使用自动同步。

支持范围：
- 网关/API 渠道挂载账号（OpenAI 官方 API、Sub2API/Magpie/本机网关、自定义 URL+Key 渠道）
- 支持动态模型探测的原生 CLI 账号（AGY、Codex、Pi、OpenClaw、Droid、WorkBuddy 中国/国际站）

设计要点：
- 按应用配置时区的自然日记录每个 (engine, account_id) 的最近一次成功拉取日期；
- 每日首次使用（切号或发起对话）时后台异步拉取，绝不阻塞主对话；
- 同账号并发拉取单飞合并，失败后短暂退避避免刷屏上游，手动拉取始终强制执行。
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, tzinfo
import logging
import os
from pathlib import Path
import re
import signal
import threading
import time
from typing import Any, Callable, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from . import cli_platform
from . import config
from . import custom_providers as cp
from . import embedded_engines
from . import engine_accounts as ea
from . import gateway_bridge as gb
from . import workbuddy_models as wb
from .codex_server import discover_codex_models
from .config import (
    ENGINE_SPECS,
    is_workbuddy_engine,
    workbuddy_engine_site,
)
from .turn_control import close_cli_pools
from .usage_core import has_local_auth, inspect_workbuddy_local_auth

logger = logging.getLogger(__name__)

# 数据库 settings 键：记录各账号最近一次成功拉取模型的状态
DAILY_SYNC_SETTING = 'account_model_daily_sync_v1'
# ui_prefs 总开关（缺省为开启）
UI_PREF_KEY = 'auto_refresh_models_daily'
# 失败退避窗口（秒）：上游暂时不可达时避免短时间内每次发消息重复探测
FAIL_BACKOFF_SECONDS = 600.0


ModelParser = Callable[[str], list[dict[str, Any]]]
ModelAuthCheck = Callable[[Path, str], bool]
ModelEnricher = Callable[[list[dict[str, Any]]], list[dict[str, Any]]]


def _local_auth_check(home: Path, engine: str) -> bool:
    return bool(has_local_auth(home, engine))


def _embedded_auth_check(home: Path, engine: str) -> bool:
    state = embedded_engines.status(engine, home)
    return bool(state.get('installed') and state.get('logged_in'))


def _workbuddy_cn_auth_check(home: Path, engine: str) -> bool:
    auth = inspect_workbuddy_local_auth(home)
    return bool(auth.get('logged_in') and str(auth.get('site') or '') != 'International')


def _workbuddy_intl_auth_check(home: Path, engine: str) -> bool:
    auth = inspect_workbuddy_local_auth(home)
    return bool(auth.get('logged_in') and str(auth.get('site') or '') == 'International')


def _parse_agy_models(output: str) -> list[dict[str, Any]]:
    discovered: list[dict[str, Any]] = []
    for line in output.splitlines():
        model_id, sep, label = line.strip().partition('\t')
        if re.fullmatch(r'[a-z0-9][a-z0-9._-]*', model_id) and (sep or '-' in model_id):
            discovered.append({'id': model_id, 'label': label.strip() or model_id})
    return discovered


def _parse_droid_models(output: str) -> list[dict[str, Any]]:
    from .cli_runners import parse_droid_models

    return parse_droid_models(output)


def _enrich_pi_probe_models(models: list[dict[str, Any]]) -> list[dict[str, Any]]:
    from .cli_runners import _enrich_pi_models

    return _enrich_pi_models(models)


@dataclass(frozen=True)
class ModelProbeSpec:
    """一个原生引擎的声明式模型探测策略。"""

    command: tuple[str, ...]
    timeout: float
    parser: ModelParser | None
    cache_key: str
    stderr_policy: Literal['capture', 'merge'] = 'merge'
    auth_check: ModelAuthCheck = _local_auth_check
    merge_strategy: Literal['preset_defaults', 'preset_merge', 'replace'] = 'preset_merge'
    probe_strategy: Literal['cli', 'codex', 'workbuddy_catalog'] = 'cli'
    cache_write_policy: Literal['on_change', 'when_nonempty'] = 'on_change'
    legacy_cache_key: str | None = None
    enrich: ModelEnricher | None = None
    require_models: bool = True
    failure_message: str = '拉取模型失败'
    empty_message: str = '未返回可用模型列表'

    def cache_key_for(self, account_id: str) -> str:
        return ea.scoped(self.cache_key, account_id)


NATIVE_MODEL_PROBE_SPECS: dict[str, ModelProbeSpec] = {
    'agy': ModelProbeSpec(
        command=('models',),
        timeout=20.0,
        parser=_parse_agy_models,
        cache_key='agy_last_discovered_models',
        stderr_policy='capture',
        merge_strategy='preset_defaults',
        failure_message='AGY 拉取模型失败',
        empty_message='AGY 未返回可用模型列表，请检查登录状态',
    ),
    'codex': ModelProbeSpec(
        command=('app-server', '--listen', 'stdio://'),
        timeout=8.0,
        parser=None,
        cache_key='codex_last_discovered_models',
        stderr_policy='capture',
        probe_strategy='codex',
        failure_message='Codex 拉取模型失败',
        empty_message='Codex 未返回可用模型列表，请检查登录状态或出口网络',
    ),
    'pi': ModelProbeSpec(
        command=('--list-models',),
        timeout=10.0,
        parser=embedded_engines.parse_pi_models,
        cache_key='pi_last_discovered_models',
        stderr_policy='capture',
        auth_check=_embedded_auth_check,
        enrich=_enrich_pi_probe_models,
        failure_message='pi 拉取模型失败',
        empty_message='pi 未返回可用模型列表',
    ),
    'openclaw': ModelProbeSpec(
        command=('models', 'list', '--json'),
        timeout=12.0,
        parser=embedded_engines.parse_openclaw_models,
        cache_key='openclaw_last_discovered_models',
        stderr_policy='capture',
        auth_check=_embedded_auth_check,
        failure_message='openclaw 拉取模型失败',
        empty_message='openclaw 未返回可用模型列表',
    ),
    'droid': ModelProbeSpec(
        command=('exec', '--help'),
        timeout=10.0,
        parser=_parse_droid_models,
        cache_key='droid_last_discovered_models',
        merge_strategy='replace',
        legacy_cache_key='droid_last_discovered_models',
        failure_message='Factory Droid 拉取模型失败',
        empty_message='Factory Droid 未返回可用模型列表',
    ),
    'workbuddy': ModelProbeSpec(
        command=('--help',),
        timeout=10.0,
        parser=None,
        cache_key='workbuddy_last_discovered_models',
        auth_check=_workbuddy_cn_auth_check,
        merge_strategy='replace',
        probe_strategy='workbuddy_catalog',
        cache_write_policy='when_nonempty',
        require_models=False,
        failure_message='WorkBuddy 拉取模型失败',
    ),
    'workbuddy_intl': ModelProbeSpec(
        command=('--help',),
        timeout=10.0,
        parser=None,
        cache_key='workbuddy_intl_last_discovered_models',
        auth_check=_workbuddy_intl_auth_check,
        merge_strategy='replace',
        probe_strategy='workbuddy_catalog',
        cache_write_policy='when_nonempty',
        require_models=False,
        failure_message='WorkBuddy 拉取模型失败',
    ),
}

# 支持原生动态探测模型的内置引擎集合，由探测注册表单一派生。
NATIVE_SYNC_ENGINES = frozenset(NATIVE_MODEL_PROBE_SPECS)

_SETTINGS_LOCK = threading.Lock()
_INFLIGHT: dict[str, asyncio.Task[dict[str, Any]]] = {}
_BACKGROUND_TASKS: set[asyncio.Task[Any]] = set()
_FAIL_BACKOFF: dict[str, float] = {}


def _configured_timezone() -> tzinfo:
    """读取统一应用时区；旧版 config 缺接口或时区数据异常时安全回退。"""
    getter = getattr(config, 'get_timezone', None)
    if callable(getter):
        try:
            return getter()
        except (ZoneInfoNotFoundError, ValueError, TypeError):
            pass
    try:
        return ZoneInfo(config.get_timezone_name())
    except (ZoneInfoNotFoundError, ValueError, TypeError):
        return ZoneInfo(config.DEFAULT_TIMEZONE_NAME)


def today_shanghai_str(now: float | None = None) -> str:
    """返回应用配置时区的自然日字符串 YYYY-MM-DD（保留历史函数名兼容调用方）。"""
    ts = time.time() if now is None else float(now)
    return datetime.fromtimestamp(ts, tz=_configured_timezone()).strftime('%Y-%m-%d')


def is_daily_auto_sync_enabled(db) -> bool:
    """判断「账号每日首次使用自动拉取新模型」总开关是否开启（默认开启）。"""
    if db is None:
        return True
    prefs = db.get_setting('ui_prefs')
    if isinstance(prefs, dict) and prefs.get(UI_PREF_KEY) is False:
        return False
    return True


def _sync_key(engine: str, account_id: str) -> str:
    return f'{engine}:{account_id}'


def get_sync_state_map(db) -> dict[str, dict[str, Any]]:
    """读取所有账号的模型拉取记录。"""
    if db is None:
        return {}
    raw = db.get_setting(DAILY_SYNC_SETTING)
    if not isinstance(raw, dict):
        return {}
    return {
        str(k): dict(v)
        for k, v in raw.items()
        if isinstance(k, str) and isinstance(v, dict)
    }


def get_account_sync_record(db, engine: str, account_id: str) -> dict[str, Any] | None:
    """读取单个 (engine, account_id) 的最近一次成功拉取记录。"""
    if db is None or not engine or not account_id:
        return None
    raw = get_sync_state_map(db).get(_sync_key(engine, account_id))
    return dict(raw) if isinstance(raw, dict) else None


def _save_sync_records(db, updates: dict[str, dict[str, Any]]) -> None:
    """并发安全地合并写入账号模型拉取记录。"""
    if db is None or not updates:
        return
    with _SETTINGS_LOCK:
        current = get_sync_state_map(db)
        current.update(updates)
        db.set_setting(DAILY_SYNC_SETTING, current)


def mark_provider_synced(
    db,
    provider_id: str,
    models: list[str] | tuple[str, ...],
    *,
    source: str = 'custom_provider',
    trigger: str = 'manual',
    now: float | None = None,
) -> None:
    """外部入口手动拉取某渠道模型后，同步标记所有挂载该渠道的账号今日已拉取。"""
    if db is None or not provider_id:
        return
    bindings_list = gb.find_bindings_for_provider(db, provider_id)
    if not bindings_list:
        return
    now_ts = time.time() if now is None else float(now)
    record = {
        'date': today_shanghai_str(now_ts),
        'synced_at': now_ts,
        'count': len(_extract_model_ids(models)),
        'source': source,
        'trigger': trigger,
        'changed': True,
        'added_count': 0,
        'removed_count': 0,
    }
    updates = {_sync_key(be, ba): dict(record) for be, ba, _ in bindings_list}
    _save_sync_records(db, updates)


def clear_runtime_state() -> None:
    """清理内存态单飞表与失败退避（主要供测试隔离使用）。"""
    _FAIL_BACKOFF.clear()
    _INFLIGHT.clear()


def _resolve_binding(db, engine: str, account_id: str) -> dict[str, Any] | None:
    """查找指定账号的网关/API 渠道绑定记录（不依赖是否为当前激活账号）。"""
    if db is None or not engine or not account_id:
        return None
    engine_bindings = gb.bindings(db).get(engine)
    if not isinstance(engine_bindings, dict):
        return None
    row = engine_bindings.get(account_id)
    return dict(row) if isinstance(row, dict) else None


def _account_home(engine: str, account_id: str, base_home: str = '') -> Path:
    default_home = ea._default_home(engine) if (engine == 'droid' or not base_home) else Path(base_home)
    return ea.home(engine, account_id, default_home)


def _is_native_account_ready(db, engine: str, account_id: str) -> bool:
    """判断原生引擎账号是否已具备本地登录凭据（用于自动首用触发前过滤未登录槽位）。"""
    probe_spec = NATIVE_MODEL_PROBE_SPECS[engine]
    spec = ENGINE_SPECS[engine]
    if not spec or not Path(spec['binary']).is_file():
        return False
    try:
        home = _account_home(engine, account_id)
    except ValueError:
        return False
    return probe_spec.auth_check(home, engine)


def account_supports_model_sync(
    db,
    engine: str,
    account_id: str,
    *,
    require_logged_in: bool = False,
) -> tuple[bool, str]:
    """判定指定 (engine, account_id) 是否支持动态拉取模型，并返回策略标识。"""
    if engine not in ENGINE_SPECS:
        return False, 'static'
    acct = str(account_id or '').strip() or ea.active(db, engine)
    binding = _resolve_binding(db, engine, acct)
    if binding:
        provider_id = str(binding.get('provider_id') or '').strip()
        provider = cp.get_custom_provider(db, provider_id, include_secret=True) if provider_id else None
        if not provider:
            return False, 'static'
        if provider_id == cp.OFFICIAL_ID:
            return (bool(provider.get('api_key')) if require_logged_in else True), 'openai_official'
        if provider.get('source') in ('magpie', 'sub2api', 'local_gateway'):
            return True, 'gateway_sync'
        has_creds = bool(provider.get('base_url') and provider.get('api_key'))
        return (has_creds if require_logged_in else True), 'custom_provider'
    if engine in NATIVE_SYNC_ENGINES:
        spec = ENGINE_SPECS[engine]
        if not Path(spec['binary']).is_file():
            return False, 'not_installed'
        if require_logged_in and not _is_native_account_ready(db, engine, acct):
            return False, 'unauthenticated'
        return True, engine
    return False, 'static'


def describe_account_model_sync(db, engine: str, account_id: str, *, now: float | None = None) -> dict[str, Any]:
    """生成附着在账号列表项上的模型拉取能力与状态摘要。"""
    supported, mode = account_supports_model_sync(db, engine, account_id, require_logged_in=False)
    rec = get_account_sync_record(db, engine, account_id) or {}
    today = today_shanghai_str(now)
    last_date = str(rec.get('date') or '')
    return {
        'supported': bool(supported),
        'mode': mode,
        'last_sync_date': last_date,
        'last_synced_at': rec.get('synced_at'),
        'synced_today': bool(last_date and last_date == today),
        'model_count': rec.get('count'),
    }


def _extract_model_ids(items: Any) -> list[str]:
    """从模型字典列表或字符串列表中提取去重后的非空模型 ID。"""
    seen: set[str] = set()
    out: list[str] = []
    if not isinstance(items, (list, tuple)):
        return out
    for item in items:
        if isinstance(item, dict):
            mid = str(item.get('id') or '').strip()
        elif isinstance(item, str):
            mid = item.strip()
        else:
            continue
        if mid and mid not in seen:
            seen.add(mid)
            out.append(mid)
    return out


def _probe_exit_id_for_account(db, engine: str, account_id: str) -> str:
    """解析原生引擎指定账号探测时应走的固定出口。"""
    acct_exit = ea.account_exit_id(db, engine, account_id)
    return acct_exit or ENGINE_SPECS[engine]['default_exit']


async def _run_cli_probe(
    db,
    exit_router,
    engine: str,
    account_id: str,
    cmd: list[str],
    *,
    timeout: float = 12.0,
) -> tuple[int, str]:
    """在指定账号隔离 HOME 与固定出口环境下执行只读探测命令。"""
    from .cli_runners import get_runner_user_env, strip_ansi

    if not Path(cmd[0]).is_file():
        return 127, '本机未安装对应 CLI'
    base_env, preexec = get_runner_user_env()
    home = _account_home(engine, account_id, base_env.get('HOME', ''))
    probe_env = ea.environment(dict(base_env), engine, account_id)
    probe_env['HOME'] = str(home)
    env = exit_router.build_cli_env(probe_env, _probe_exit_id_for_account(db, engine, account_id), pty_mode=False)
    probe_spec = NATIVE_MODEL_PROBE_SPECS.get(engine)
    capture_stderr = bool(probe_spec and probe_spec.stderr_policy == 'capture')
    try:
        proc = await asyncio.create_subprocess_exec(
            *cli_platform.prepare_subprocess_command(cmd, env=env),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE if capture_stderr else asyncio.subprocess.STDOUT,
            env=env,
            **({} if cli_platform.is_windows_platform() else {'preexec_fn': preexec}),
            **cli_platform.subprocess_kwargs(),
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except AttributeError:
                proc.kill()
            await proc.wait()
            raise
        if err and proc.returncode:
            out += b'\n' + err
        return int(proc.returncode or 0), strip_ansi(out.decode('utf-8', errors='replace')).strip()
    except asyncio.TimeoutError:
        return 1, f'探测超时（{timeout:g} 秒）'
    except Exception as exc:
        return 1, str(exc)


async def _sync_openai_official(db, exit_router) -> tuple[list[str], list[str], str]:
    """拉取 OpenAI 官方 API 最新模型列表并同步已挂载的 CLI 账号。"""
    prev = cp.official_provider(db, include_secret=True) or {}
    key = str(prev.get('api_key') or '').strip()
    if not key:
        raise ValueError('尚未配置 OpenAI 官方 API Key')
    exit_id = str(prev.get('default_exit') or cp.OFFICIAL_DEFAULT_EXIT).strip() or cp.OFFICIAL_DEFAULT_EXIT
    prev_models = _extract_model_ids(prev.get('models'))
    models = await cp.fetch_remote_models(cp.OFFICIAL_BASE, key, exit_router, exit_id)
    models = sorted({m.strip() for m in models if isinstance(m, str) and m.strip()})
    if not models:
        raise RuntimeError('未从 OpenAI 官方接口获取到可用模型列表')
    latest = db.get_setting(cp.OFFICIAL_SETTING) or {}
    default_model = latest.get('default_model')
    if default_model not in models:
        default_model = next((m for m in ('gpt-4.1-mini', 'gpt-4o-mini') if m in models), models[0])
    record = dict(latest)
    record.update(
        api_key=key,
        default_exit=exit_id,
        models=models,
        default_model=default_model,
        updated_at=time.time(),
    )
    db.set_setting(cp.OFFICIAL_SETTING, record)
    updated_provider = cp.get_custom_provider(db, cp.OFFICIAL_ID, include_secret=False)
    if updated_provider:
        gb.sync_accounts(db, updated_provider)
    return prev_models, models, cp.OFFICIAL_ID


async def _sync_gateway_bound_provider(db, exit_router, provider_id: str) -> tuple[list[str], list[str], str]:
    """拉取 Sub2API / Magpie / 本机网关渠道的最新模型列表并同步绑定账号。"""
    prev = cp.get_custom_provider(db, provider_id, include_secret=False) or {}
    prev_models = _extract_model_ids(prev.get('models'))
    res = await gb.sync_gateway_provider(db, exit_router, provider_id)
    saved = res.get('provider') if isinstance(res, dict) else None
    next_models = _extract_model_ids((saved or {}).get('models'))
    if not next_models:
        raise RuntimeError('网关未返回可用模型列表')
    return prev_models, next_models, provider_id


async def _sync_custom_provider(db, exit_router, provider_id: str) -> tuple[list[str], list[str], str]:
    """拉取自定义 URL+Key 渠道的最新模型列表及元数据并同步绑定账号。"""
    existing = cp.get_custom_provider(db, provider_id, include_secret=True)
    if not existing:
        raise ValueError('找不到绑定的自定义渠道')
    base_url = str(existing.get('base_url') or '').strip()
    api_key = str(existing.get('api_key') or '').strip()
    exit_id = str(existing.get('default_exit') or 'direct').strip() or 'direct'
    prev_models = _extract_model_ids(existing.get('models'))
    cp.check_gateway_destination(db, provider_id, base_url)
    try:
        models, model_metadata = await cp.fetch_remote_models_with_meta(
            base_url=base_url,
            api_key=api_key,
            exit_router=exit_router,
            exit_id=exit_id,
        )
    except Exception:
        models = await cp.fetch_remote_models(
            base_url=base_url,
            api_key=api_key,
            exit_router=exit_router,
            exit_id=exit_id,
        )
        model_metadata = {}
    models = _extract_model_ids(models)
    if not models:
        raise RuntimeError('上游未返回可用模型列表')
    saved = cp.upsert_custom_provider(
        db=db,
        provider_id=provider_id,
        name=existing['name'],
        base_url=base_url,
        api_key=api_key,
        protocol=existing['protocol'],
        default_exit=exit_id,
        models=models,
        default_model=existing.get('default_model') if existing.get('default_model') in models else models[0],
        **({'model_metadata': model_metadata} if model_metadata else {}),
    )
    gb.sync_accounts(db, saved)
    return prev_models, models, provider_id


_MISSING_MODEL_CACHE = object()


def _read_probe_cache(db, probe_spec: ModelProbeSpec, account_id: str) -> list[dict[str, Any]]:
    """先读账号隔离缓存；仅在键缺失时兼容迁移前的全局缓存。"""
    cached = db.get_setting(probe_spec.cache_key_for(account_id), _MISSING_MODEL_CACHE)
    if cached is _MISSING_MODEL_CACHE and probe_spec.legacy_cache_key:
        cached = db.get_setting(probe_spec.legacy_cache_key, _MISSING_MODEL_CACHE)
    return [] if cached is _MISSING_MODEL_CACHE or cached is None else cached


async def _probe_native_models(
    db,
    exit_router,
    engine: str,
    account_id: str,
    probe_spec: ModelProbeSpec,
) -> tuple[list[dict[str, Any]] | None, list[dict[str, Any]]]:
    """按注册策略执行探测；返回独立目录时使用它作为比较基线。"""
    binary = ENGINE_SPECS[engine]['binary']
    if probe_spec.probe_strategy == 'codex':
        from .cli_runners import get_runner_user_env

        base_env, preexec = get_runner_user_env()
        home = _account_home(engine, account_id, base_env.get('HOME', ''))
        probe_env = ea.environment(dict(base_env), engine, account_id)
        probe_env['HOME'] = str(home)
        env = exit_router.build_cli_env(
            probe_env, _probe_exit_id_for_account(db, engine, account_id), pty_mode=False,
        )
        discovered = await discover_codex_models(
            binary, env, preexec, str(home), timeout=probe_spec.timeout,
        )
        if not discovered:
            raise RuntimeError(probe_spec.empty_message)
        return None, discovered

    if probe_spec.probe_strategy == 'workbuddy_catalog':
        wb_site = workbuddy_engine_site(engine) or 'China'
        home = _account_home(engine, account_id)
        # 清理本地 JSON 文件缓存，确保读到 WorkBuddy 最新落盘目录。
        wb._JSON_CACHE.pop(str(home / wb.CACHE), None)
        prev_catalog = wb.catalog(home, binary, '', site=wb_site)
        rc, help_out = await _run_cli_probe(
            db, exit_router, engine, account_id, [binary, *probe_spec.command], timeout=probe_spec.timeout,
        )
        if rc != 0:
            raise RuntimeError(help_out.splitlines()[0][:140] if help_out else probe_spec.failure_message)
        wb._JSON_CACHE.pop(str(home / wb.CACHE), None)
        next_catalog = wb.catalog(home, binary, help_out, site=wb_site)
        return prev_catalog, next_catalog

    rc, out = await _run_cli_probe(
        db, exit_router, engine, account_id, [binary, *probe_spec.command], timeout=probe_spec.timeout,
    )
    if rc != 0:
        raise RuntimeError(out.splitlines()[0][:140] if out else probe_spec.failure_message)
    discovered = (probe_spec.parser(out) if probe_spec.parser else []) or []
    if probe_spec.require_models and not discovered:
        raise RuntimeError(probe_spec.empty_message)
    return None, discovered


def _merge_probe_models(engine: str, probe_spec: ModelProbeSpec, discovered: list[dict[str, Any]]) -> list[dict[str, Any]]:
    presets = list(ENGINE_SPECS[engine]['preset_models'])
    if probe_spec.merge_strategy == 'preset_defaults':
        merged = [m for m in presets if not m.get('id')]
        seen = {m['id'] for m in merged}
        for model in discovered:
            if model['id'] not in seen:
                merged.append(model)
                seen.add(model['id'])
    elif probe_spec.merge_strategy == 'preset_merge':
        merged = gb.merge_discovered_models(presets, discovered)
    else:
        merged = list(discovered)
    return probe_spec.enrich(merged) if probe_spec.enrich else merged


async def _sync_native_engine_account(
    db,
    exit_router,
    engine: str,
    account_id: str,
) -> tuple[list[str], list[str], list[dict[str, Any]]]:
    """拉取原生 CLI 账号的最新动态模型目录并写入对应账号缓存。"""
    probe_spec = NATIVE_MODEL_PROBE_SPECS.get(engine)
    if probe_spec is None:
        raise ValueError('当前账号使用内置静态模型列表，无需远程拉取')
    if not Path(ENGINE_SPECS[engine]['binary']).is_file():
        raise ValueError('本机未安装对应 CLI')

    prev_catalog, discovered = await _probe_native_models(db, exit_router, engine, account_id, probe_spec)
    prev_list = _read_probe_cache(db, probe_spec, account_id) if prev_catalog is None else prev_catalog
    should_write = (
        (probe_spec.cache_write_policy == 'when_nonempty' and bool(discovered))
        or (probe_spec.cache_write_policy == 'on_change' and discovered != prev_list)
    )
    if should_write:
        db.set_setting(probe_spec.cache_key_for(account_id), discovered)
    merged = _merge_probe_models(engine, probe_spec, discovered)
    return _extract_model_ids(prev_list), _extract_model_ids(discovered), merged


async def _apply_engine_snapshot_update(
    db,
    runner,
    engine: str,
    account_id: str,
    *,
    native_models: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """原子更新引擎快照中的模型目录，避免单账号拉取拖慢全量 12 引擎探测。"""
    if runner is None:
        return []
    is_active = ea.active(db, engine) == account_id
    if is_active:
        snap = ea.snapshot(runner, 'snapshot', 'engines', 15)
        try:
            current = await snap.peek()
        except Exception:
            current = None
        if isinstance(current, list) and current:
            bound_status = gb.engine_status(db, engine)

            def _mutate(rows):
                if not isinstance(rows, list):
                    return rows
                updated: list[dict[str, Any]] = []
                for item in rows:
                    if not isinstance(item, dict) or item.get('id') != engine:
                        updated.append(item)
                        continue
                    patched = dict(item)
                    if bound_status:
                        patched.update(bound_status)
                    elif native_models is not None:
                        patched['preset_models'] = native_models
                        if is_workbuddy_engine(engine):
                            wb_site = workbuddy_engine_site(engine) or 'China'
                            site_map = dict(patched.get('site_models') or {})
                            site_map[wb_site] = native_models
                            patched['site_models'] = site_map
                    updated.append(patched)
                return updated

            try:
                rows = await snap.update_value(_mutate)
                return [dict(spec, **gb.engine_status(db, spec['id'])) for spec in rows]
            except Exception:
                logger.debug('原位更新引擎快照失败，回退失效刷新', exc_info=True)
        runner.invalidate_auth_cache()
    try:
        return await runner.inspect_engines_status(force=False)
    except Exception:
        return []


def _account_label(db, engine: str, account_id: str) -> str:
    try:
        group = ea.accounts(db, engine)
        for item in group.get('items') or []:
            if isinstance(item, dict) and item.get('id') == account_id:
                return str(item.get('name') or account_id)
    except Exception:
        pass
    return account_id


async def _execute_sync(
    db,
    runner,
    exit_router,
    engine: str,
    account_id: str,
    mode: str,
    *,
    trigger: str,
    usage_gateways=None,
    quota_inspector=None,
) -> dict[str, Any]:
    key = _sync_key(engine, account_id)
    native_models: list[dict[str, Any]] | None = None
    synced_provider_id = ''
    try:
        if mode == 'openai_official':
            prev_ids, next_ids, synced_provider_id = await _sync_openai_official(db, exit_router)
        elif mode == 'gateway_sync':
            binding = _resolve_binding(db, engine, account_id) or {}
            prev_ids, next_ids, synced_provider_id = await _sync_gateway_bound_provider(
                db, exit_router, str(binding.get('provider_id') or ''),
            )
        elif mode == 'custom_provider':
            binding = _resolve_binding(db, engine, account_id) or {}
            prev_ids, next_ids, synced_provider_id = await _sync_custom_provider(
                db, exit_router, str(binding.get('provider_id') or ''),
            )
        else:
            prev_ids, next_ids, native_models = await _sync_native_engine_account(
                db, exit_router, engine, account_id,
            )
    except Exception:
        _FAIL_BACKOFF[key] = time.time() + FAIL_BACKOFF_SECONDS
        raise

    _FAIL_BACKOFF.pop(key, None)
    prev_set = set(prev_ids)
    next_set = set(next_ids)
    added = [m for m in next_ids if m not in prev_set]
    removed = [m for m in prev_ids if m not in next_set]
    changed = prev_ids != next_ids

    now_ts = time.time()
    today_str = today_shanghai_str(now_ts)
    record = {
        'date': today_str,
        'synced_at': now_ts,
        'count': len(next_ids),
        'source': mode,
        'trigger': trigger,
        'changed': changed,
        'added_count': len(added),
        'removed_count': len(removed),
    }
    updates = {key: record}
    # 同一渠道挂载到多个 CLI 账号时，拉取一次即可同步标记同渠道全部绑定槽位，避免重复打上游。
    if synced_provider_id:
        for bound_engine, bound_account, _ in gb.find_bindings_for_provider(db, synced_provider_id):
            updates[_sync_key(bound_engine, bound_account)] = dict(record)
    _save_sync_records(db, updates)

    if synced_provider_id and changed:
        try:
            await close_cli_pools()
        except Exception:
            logger.debug('同步渠道模型后关闭空闲连接池失败', exc_info=True)
        if usage_gateways is not None:
            try:
                usage_gateways.invalidate()
            except Exception:
                pass
        if quota_inspector is not None:
            try:
                quota_inspector.invalidate_cache()
            except Exception:
                pass

    engines = await _apply_engine_snapshot_update(
        db, runner, engine, account_id, native_models=native_models,
    )
    custom_providers = cp.list_custom_providers(db, include_secret=False)
    gateway_bindings = gb.bindings(db)
    gateway_model_efforts = gb.public_model_efforts(db)
    default_account_meta = gb.default_account_meta(db)
    label = _account_label(db, engine, account_id)

    payload = {
        'ok': True,
        'skipped': False,
        'engine': engine,
        'account_id': account_id,
        'account_label': label,
        'mode': mode,
        'trigger': trigger,
        'models': next_ids,
        'count': len(next_ids),
        'changed': changed,
        'added_models': added,
        'removed_models': removed,
        'added_count': len(added),
        'removed_count': len(removed),
        'synced_date': today_str,
        'synced_at': now_ts,
        'model_sync': describe_account_model_sync(db, engine, account_id, now=now_ts),
        'engines': engines,
        'custom_providers': custom_providers,
        'gateway_bindings': gateway_bindings,
        'gateway_model_efforts': gateway_model_efforts,
        'default_account_meta': default_account_meta,
    }

    if runner is not None and hasattr(runner, 'broadcast_global'):
        try:
            runner.broadcast_global({
                'type': 'engine_models_updated',
                'engine': engine,
                'account_id': account_id,
                'account_label': label,
                'trigger': trigger,
                'changed': changed,
                'count': len(next_ids),
                'added_count': len(added),
                'added_models': added[:5],
                'synced_date': today_str,
                'synced_at': now_ts,
                'engines': engines,
                'custom_providers': custom_providers,
                'gateway_bindings': gateway_bindings,
                'gateway_model_efforts': gateway_model_efforts,
                'default_account_meta': default_account_meta,
            })
        except Exception:
            logger.debug('广播 engine_models_updated 事件失败', exc_info=True)
    return payload


async def sync_account_models(
    db,
    runner,
    exit_router,
    engine: str,
    account: str = '',
    *,
    force: bool = True,
    trigger: str = 'manual',
    usage_gateways=None,
    quota_inspector=None,
) -> dict[str, Any]:
    """拉取指定账号的最新模型列表。

    force=True：忽略今日已拉取标记与退避，始终执行一次拉取（用于设置页手动拉取）。
    force=False：先校验总开关、今日配置时区日期与退避窗口，满足条件才执行（用于每日首用）。
    """
    if engine not in ENGINE_SPECS:
        raise ValueError(f'不支持的引擎：{engine}')
    account_id = str(account or '').strip() or ea.active(db, engine)
    supported, mode = account_supports_model_sync(
        db, engine, account_id, require_logged_in=not force,
    )
    if not supported:
        if force:
            if mode == 'not_installed':
                raise ValueError('本机未安装对应 CLI，无法拉取模型')
            raise ValueError('当前账号使用内置静态模型列表，无需远程拉取')
        return {
            'ok': True,
            'skipped': True,
            'reason': mode,
            'engine': engine,
            'account_id': account_id,
        }

    key = _sync_key(engine, account_id)
    if not force:
        if not is_daily_auto_sync_enabled(db):
            return {'ok': True, 'skipped': True, 'reason': 'disabled', 'engine': engine, 'account_id': account_id}
        rec = get_account_sync_record(db, engine, account_id)
        if rec and rec.get('date') == today_shanghai_str():
            return {
                'ok': True,
                'skipped': True,
                'reason': 'already_synced_today',
                'engine': engine,
                'account_id': account_id,
                'last_sync': rec,
            }
        backoff_until = _FAIL_BACKOFF.get(key, 0.0)
        if time.time() < backoff_until:
            return {'ok': True, 'skipped': True, 'reason': 'backoff', 'engine': engine, 'account_id': account_id}

    existing_task = _INFLIGHT.get(key)
    if existing_task is not None and not existing_task.done():
        return await asyncio.shield(existing_task)

    task = asyncio.create_task(
        _execute_sync(
            db,
            runner,
            exit_router,
            engine,
            account_id,
            mode,
            trigger=trigger,
            usage_gateways=usage_gateways,
            quota_inspector=quota_inspector,
        )
    )
    _INFLIGHT[key] = task
    try:
        return await asyncio.shield(task)
    finally:
        if _INFLIGHT.get(key) is task:
            _INFLIGHT.pop(key, None)


def maybe_schedule_daily_model_sync(
    db,
    runner,
    exit_router,
    engine: str,
    account: str = '',
    *,
    trigger: str = 'daily_first_use',
    usage_gateways=None,
    quota_inspector=None,
) -> asyncio.Task[dict[str, Any]] | None:
    """非阻塞检查并调度账号每日首次使用的后台模型拉取。

    热路径仅做内存与轻量 settings 检查，绝不阻塞消息发送或切号响应。
    """
    if db is None or exit_router is None or engine not in ENGINE_SPECS:
        return None
    if not is_daily_auto_sync_enabled(db):
        return None
    account_id = str(account or '').strip() or ea.active(db, engine)
    if not account_id:
        return None
    key = _sync_key(engine, account_id)
    existing = _INFLIGHT.get(key)
    if existing is not None and not existing.done():
        return None
    if time.time() < _FAIL_BACKOFF.get(key, 0.0):
        return None
    rec = get_account_sync_record(db, engine, account_id)
    if rec and rec.get('date') == today_shanghai_str():
        return None
    supported, _ = account_supports_model_sync(db, engine, account_id, require_logged_in=True)
    if not supported:
        return None
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return None

    async def _runner() -> dict[str, Any]:
        try:
            return await sync_account_models(
                db,
                runner,
                exit_router,
                engine,
                account_id,
                force=False,
                trigger=trigger,
                usage_gateways=usage_gateways,
                quota_inspector=quota_inspector,
            )
        except Exception as exc:
            logger.warning('账号每日首次自动拉取模型失败 (%s:%s): %s', engine, account_id, exc)
            return {'ok': False, 'engine': engine, 'account_id': account_id, 'error': str(exc)}

    task = loop.create_task(_runner())
    _BACKGROUND_TASKS.add(task)

    def _cleanup(done: asyncio.Task[Any]) -> None:
        _BACKGROUND_TASKS.discard(done)
        if not done.cancelled():
            done.exception()

    task.add_done_callback(_cleanup)
    return task
