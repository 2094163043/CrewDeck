"""通过本机原生客户端运行有界子任务。"""

import argparse
import asyncio
import contextlib
import contextvars
import inspect
import json
import math
import os
import re
import select
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Callable

# 模块入口与包内导入共用同一个写锁上下文。
if __name__ == '__main__' and __package__:
    sys.modules.setdefault(f'{__package__}.subagent_harness', sys.modules[__name__])

from . import account_concurrency as ac
from . import account_failover as af
from . import config as hub_config
from . import engine_accounts as ea
from . import gateway_bridge as gb
from . import local_media as lm_mod
from . import cli_runners as cli
from . import cli_platform
from . import custom_providers as providers
from . import pi_model_catalog as pmc
from . import readonly_policy as rp
from . import subagent_questions
from . import usage_core
from . import workbuddy_models as wb
from .live_usage_sink import ThrottledLiveUsageSink
from .config import (
    DB_PATH,
    ENGINE_SPECS,
    HOME_DIR,
    is_workbuddy_engine,
    resolve_effective_exit_id,
    workbuddy_engine_site,
)
from .db import HubDatabase
from .exit_proxy import LocalExitProxyRouter
from .turn_control import TURN_CTX_FILE_ENV, apply_turn_context_to_env, channel_cli_preference, get_turn_env
from . import workspace_isolation
from . import workspace_merge
from .workspace_merge_policy import resolve_workspace_merge_policy
from .merge_arbiter import (
    DEFAULT_CONFLICT_POLICY,
    DEFAULT_ISOLATION_MODE,
    normalize_conflict_policy,
    normalize_isolation_mode,
    run_merge_arbiter,
)

ALIASES = {
    'codex': ('codex', 'openai', '6.2astra', '62astra', 'gpt-6.2-astra', 'astra'),
    'claude': ('claude', 'claude-code', 'anthropic', 'opus', 'sonnet', 'haiku'),
    'agy': ('agy', 'antigravity', 'gemini'), 'droid': ('droid', 'factory'),
    'kimi': ('kimi',), 'glm': ('glm',),
    'workbuddy': ('workbuddy', 'wb', 'workbuddy-cn', 'workbuddy_cn', 'wb-cn'),
    'workbuddy_intl': ('workbuddy_intl', 'workbuddy-intl', 'wb-intl', 'wb_intl', 'workbuddy-international'),
    'pi': ('pi',),
    'deepseek': ('deepseek', 'dsh', 'deepseek-harness'),
}

# S9 硬红线与只读白名单统一由 readonly_policy 提供；保留原模块符号兼容既有导入。
FORBIDDEN_READONLY_FLAGS = rp.FORBIDDEN_READONLY_FLAGS
READONLY_TOOL_NAMES = rp.READONLY_TOOL_NAMES
READONLY_BASH_ALLOWLIST = rp.READONLY_BASH_ALLOWLIST
READONLY_DISALLOWED_TOOLS = rp.READONLY_DISALLOWED_TOOLS
DROID_READONLY_TOOLS = rp.DROID_READONLY_TOOLS

# 切号分段封账：五项计费字段与 persist 遥测保持同一口径，避免重建累加器后旧账号用量丢失。
_USAGE_SEGMENT_FIELDS = ('input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd')


def _usage_segment_values(acc_obj, model_name: str, *, user_prompt: str = '', final_prompt: str = '') -> dict[str, Any]:
    """提取累加器当前段的真实消耗，token 取原始计数字段，费用优先按 build_telemetry 口径计算。"""
    input_tokens = int(getattr(acc_obj, 'input_tokens', 0) or 0)
    cached_tokens = int(getattr(acc_obj, 'cached_tokens', 0) or 0)
    output_tokens = int(getattr(acc_obj, 'output_tokens', 0) or 0)
    reasoning_tokens = int(getattr(acc_obj, 'reasoning_tokens', 0) or 0)
    multiplier = float(getattr(acc_obj, 'gateway_multiplier', 1.0) or 1.0)
    raw_cost = float(getattr(acc_obj, 'cost_usd', 0.0) or 0.0)
    cost_usd = raw_cost * multiplier
    # 仅在确有 token 消耗时调用遥测计费，避免把空账号的错误正文估算成虚假消耗。
    if input_tokens or cached_tokens or output_tokens or reasoning_tokens:
        try:
            stage = acc_obj.build_telemetry(
                model=model_name, user_prompt=user_prompt, final_prompt=final_prompt, duration_ms=0)
            telemetry_cost = float(stage.get('cost_usd') or 0.0)
            if telemetry_cost > 0 or raw_cost <= 0:
                cost_usd = telemetry_cost
        except Exception:
            cost_usd = raw_cost * multiplier
    return {
        'input_tokens': input_tokens,
        'cached_tokens': cached_tokens,
        'output_tokens': output_tokens,
        'reasoning_tokens': reasoning_tokens,
        'cost_usd': cost_usd,
    }


def _sum_usage_segments(segments: list[dict[str, Any]]) -> dict[str, Any]:
    """累加历史已封账段的五项计费字段。"""
    totals: dict[str, Any] = {key: (0.0 if key == 'cost_usd' else 0) for key in _USAGE_SEGMENT_FIELDS}
    for segment in segments or []:
        if not isinstance(segment, dict):
            continue
        for key in _USAGE_SEGMENT_FIELDS:
            value = segment.get(key) or 0
            if key == 'cost_usd':
                totals[key] += float(value)
            else:
                totals[key] += int(value)
    totals['cost_usd'] = round(totals['cost_usd'], 6)
    return totals


def _apply_usage_segments(metrics: dict[str, Any], segments: list[dict[str, Any]]) -> dict[str, Any]:
    """把历史已封账段累加到当前遥测顶层并写入分段明细，避免切号瞬间用量归零或重复。"""
    if not segments:
        return metrics
    totals = _sum_usage_segments(segments)
    for key in _USAGE_SEGMENT_FIELDS:
        if key == 'cost_usd':
            metrics[key] = round(float(metrics.get(key) or 0.0) + totals[key], 6)
        else:
            metrics[key] = int(metrics.get(key) or 0) + totals[key]
    if 'total_tokens' in metrics:
        metrics['total_tokens'] = int(metrics.get('input_tokens') or 0) + int(metrics.get('output_tokens') or 0)
    metrics['account_usage_segments'] = [dict(segment) for segment in segments if isinstance(segment, dict)]
    return metrics


def _is_forbidden_readonly_token(token: str) -> bool:
    return rp.is_forbidden_readonly_token(token)


def _assert_no_forbidden_readonly_flags(cmd: list[str]) -> None:
    rp.assert_no_forbidden_readonly_flags(cmd)


def _apply_readonly_command_policy(engine: str, cmd: list[str]) -> list[str]:
    """按 S9 把各引擎 plan 命令收敛为只读工具/沙箱策略，绝不引入提权参数。"""
    out = list(cmd)
    if engine in ('workbuddy', 'workbuddy_intl', 'claude', 'glm'):
        permission_mode = rp.get_engine_readonly_permission_mode(engine)
        readonly_tools = rp.get_engine_readonly_tools(engine)
        bash_allowlist = rp.get_engine_readonly_bash_allowlist(engine)
        disallowed_tools = rp.get_engine_readonly_disallowed_tools(engine)
        cleaned = []
        index = 0
        while index < len(out):
            token = out[index]
            # 幂等：先移除已有权限模式与工具名单，再统一追加规范参数，避免重复追加。
            if token == '--permission-mode' and index + 1 < len(out):
                index += 2
                continue
            if token.startswith('--permission-mode='):
                index += 1
                continue
            if token in ('--allowedTools', '--disallowedTools'):
                index += 1
                while index < len(out) and not str(out[index]).startswith('--'):
                    index += 1
                continue
            if token.startswith('--allowedTools=') or token.startswith('--disallowedTools='):
                index += 1
                continue
            cleaned.append(token)
            index += 1
        out = [*cleaned, '--permission-mode', permission_mode,
               '--allowedTools', *readonly_tools, *bash_allowlist,
               '--disallowedTools', *disallowed_tools]
    elif engine == 'codex':
        approval_policy = rp.get_engine_readonly_approval_policy(engine)
        sandbox_mode = rp.get_engine_readonly_sandbox_mode(engine)
        approval_arg = f'approval_policy="{approval_policy}"'
        if approval_arg not in out:
            inserted = False
            for index, token in enumerate(out):
                if token == '-c' and index + 1 < len(out) and 'sandbox_mode' in out[index + 1]:
                    out = [*out[:index + 2], '-c', approval_arg, *out[index + 2:]]
                    inserted = True
                    break
                if token == '-s' and index + 1 < len(out) and out[index + 1] == sandbox_mode:
                    out = [*out[:index + 2], '-c', approval_arg, *out[index + 2:]]
                    inserted = True
                    break
            if not inserted:
                position = len(out) - 1 if out and out[-1] == '-' else len(out)
                out = [*out[:position], '-c', approval_arg, *out[position:]]
    elif engine == 'droid':
        if '--only-tools' not in out:
            position = len(out) - 1
            if position > 0 and out[position - 1] == '--':
                position -= 1
            out[position:position] = ['--only-tools', ','.join(rp.get_engine_readonly_tools(engine))]
    _assert_no_forbidden_readonly_flags(out)
    return out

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
# 正常终止、中断和终端挂断都进入取消落库流程；非 POSIX 平台可能没有 SIGHUP。
_CANCEL_SIGNALS = tuple(sig for sig in (signal.SIGTERM, signal.SIGINT, getattr(signal, 'SIGHUP', None)) if sig is not None)
_RUNNER_IDENTITY_CACHE: tuple[tuple[int, str], dict[str, Any]] | None = None
# 独立命令行入口与包内调用共用本模块，用入口标记区分进程身份来源。
_IS_STANDALONE_CLI = False
# CLI 剥离环境变量后，当前调用仍通过该快照监控原回合上下文文件。
_CLI_TURN_CTX_FILE = ''
_RUNNER_IDENTITY_EXTRA_FIELDS = frozenset({'runner_mode', 'runner_pgid', 'turn_token'})


class _RunnerIdentity(dict):
    """身份字典；兼容旧调用方只比较进程字段的精确等式，新字段仍真实参与序列化。"""

    def __eq__(self, other):
        if type(other) is dict and not _RUNNER_IDENTITY_EXTRA_FIELDS.intersection(other):
            legacy = {key: value for key, value in self.items() if key not in _RUNNER_IDENTITY_EXTRA_FIELDS}
            return legacy == other
        return super().__eq__(other)

    __hash__ = None


def _read_turn_context_payload(path: str | Path | None = None) -> dict[str, Any] | None:
    """读取原始回合上下文；文件缺失或短时写入竞态由调用方决定是否宽容。"""
    raw_path = str(path or os.environ.get(TURN_CTX_FILE_ENV) or _CLI_TURN_CTX_FILE or '').strip()
    if not raw_path:
        return None
    try:
        payload = json.loads(Path(raw_path).read_text(encoding='utf-8'))
    except (OSError, ValueError, RecursionError):
        return None
    return payload if isinstance(payload, dict) else None


def _current_turn_token() -> str:
    """每次合并读取当前回合令牌，避免把某一回合的令牌缓存到后续回合。"""
    payload = _read_turn_context_payload()
    context_token = str((payload or {}).get('TAILAI_TURN_TOKEN') or '').strip()
    env_token = str(os.environ.get('TAILAI_TURN_TOKEN') or '').strip()
    return context_token or env_token


def _current_runner_identity() -> dict[str, Any]:
    """返回当前子代理进程标识，按 PID 与主机名缓存 Linux 启动时钟刻度。"""
    global _RUNNER_IDENTITY_CACHE
    pid, host = os.getpid(), socket.gethostname()
    key = (pid, host)
    if _RUNNER_IDENTITY_CACHE is not None and _RUNNER_IDENTITY_CACHE[0] == key:
        identity = dict(_RUNNER_IDENTITY_CACHE[1])
    else:
        identity = {'runner_pid': pid, 'runner_host': host}
        if sys.platform.startswith('linux'):
            with contextlib.suppress(Exception):
                raw = Path('/proc/self/stat').read_text(encoding='utf-8')
                close_paren = raw.rfind(')')
                if close_paren < 0:
                    raise ValueError('/proc/self/stat 缺少进程名结束括号')
                # 剥离可能含空格或右括号的 comm 后，余下首项是第 3 字段，索引 19 即第 22 字段 starttime。
                start_ticks = int(raw[close_paren + 1:].split()[19])
                if start_ticks > 0:
                    identity['runner_start_ticks'] = start_ticks
        _RUNNER_IDENTITY_CACHE = (key, dict(identity))
    identity['runner_mode'] = 'cli' if _IS_STANDALONE_CLI else 'in_process'
    if os.name == 'posix':
        with contextlib.suppress(Exception):
            identity['runner_pgid'] = os.getpgrp()
    turn_token = _current_turn_token()
    if turn_token:
        identity['turn_token'] = turn_token
    return _RunnerIdentity(identity)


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


def _resolve_pref_then_env(pref_value, env_name: str):
    """按「数据库实时偏好 > 环境变量兜底」取第一个非空值；两者均缺省时返回 None。

    设置页保存的偏好必须实时生效，陈旧环境变量（老进程或常驻守护进程遗留）
    只允许在偏好未设置时兜底，不得覆盖数据库新配置。
    """
    if pref_value is not None and (not isinstance(pref_value, str) or str(pref_value).strip()):
        return pref_value
    env_value = get_turn_env(env_name)
    if env_value is not None and str(env_value).strip():
        return env_value
    return None


def resolve_isolation_mode(db=None, value=None, workspace_dir=None) -> str:
    """解析子代理隔离模式。

    提供 workspace_dir 时按项目级策略解析（显式参数 > .crewdeck-merge.json >
    DB 项目覆盖 > ui_prefs > 默认 auto_merge）；未提供时保留原有偏好与环境兜底逻辑。
    """
    if workspace_dir:
        with _settings_db(db) as settings:
            resolved_policy = resolve_workspace_merge_policy(
                workspace_dir, db=settings,
                explicit_isolation_mode=(value if value is not None and str(value).strip() else None))
        if resolved_policy.get('source') != 'default':
            return normalize_isolation_mode(
                resolved_policy.get('isolation_mode'), default=DEFAULT_ISOLATION_MODE)
        # 项目、数据库与 ui_prefs 均未配置时，保留环境变量兜底兼容旧行为。
        chosen = _resolve_pref_then_env(None, 'TAILAI_SUBAGENT_ISOLATION_MODE')
        return normalize_isolation_mode(
            chosen or resolved_policy.get('isolation_mode'), default=DEFAULT_ISOLATION_MODE)
    if value is not None and str(value).strip():
        return normalize_isolation_mode(value, default=DEFAULT_ISOLATION_MODE)
    pref_value = None
    with _settings_db(db) as settings:
        if settings:
            prefs = settings.get_setting('ui_prefs') or {}
            if isinstance(prefs, dict):
                pref_value = prefs.get('subagent_isolation_mode')
    chosen = _resolve_pref_then_env(pref_value, 'TAILAI_SUBAGENT_ISOLATION_MODE')
    return normalize_isolation_mode(chosen, default=DEFAULT_ISOLATION_MODE)


def resolve_conflict_policy(db=None, value=None, workspace_dir=None) -> str:
    """解析冲突裁决策略。

    提供 workspace_dir 时按项目级策略解析（显式参数 > .crewdeck-merge.json >
    DB 项目覆盖 > ui_prefs > 默认 auto_last_intent）；未提供时保留原有逻辑。
    """
    if workspace_dir:
        with _settings_db(db) as settings:
            resolved_policy = resolve_workspace_merge_policy(
                workspace_dir, db=settings,
                explicit_conflict_policy=(value if value is not None and str(value).strip() else None))
        if resolved_policy.get('source') != 'default':
            return normalize_conflict_policy(
                resolved_policy.get('conflict_policy'), default=DEFAULT_CONFLICT_POLICY)
        chosen = _resolve_pref_then_env(None, 'TAILAI_SUBAGENT_CONFLICT_POLICY')
        return normalize_conflict_policy(
            chosen or resolved_policy.get('conflict_policy'), default=DEFAULT_CONFLICT_POLICY)
    if value is not None and str(value).strip():
        return normalize_conflict_policy(value, default=DEFAULT_CONFLICT_POLICY)
    pref_value = None
    with _settings_db(db) as settings:
        if settings:
            prefs = settings.get_setting('ui_prefs') or {}
            if isinstance(prefs, dict):
                pref_value = prefs.get('subagent_conflict_policy')
    chosen = _resolve_pref_then_env(pref_value, 'TAILAI_SUBAGENT_CONFLICT_POLICY')
    return normalize_conflict_policy(chosen, default=DEFAULT_CONFLICT_POLICY)


# 系统根保护目录：绝不把整机关键目录当作隔离副本来源。
_SYSTEM_PROTECTED_DIRS = frozenset(
    Path(item).resolve()
    for item in ('/', '/bin', '/sbin', '/boot', '/dev', '/etc', '/lib', '/lib64',
                 '/proc', '/root', '/run', '/sys', '/usr', '/var')
)


def _is_system_protected_workspace(path) -> bool:
    """判断工作区是否非真实目录或命中系统根保护目录。"""
    try:
        candidate = Path(str(path))
        if candidate.is_symlink() or not candidate.is_dir():
            return True
        resolved = candidate.resolve(strict=True)
    except (OSError, RuntimeError, TypeError, ValueError):
        return True
    return resolved in _SYSTEM_PROTECTED_DIRS


# 当前进程内活跃的隔离沙箱注册表：供同一进程的验收整改轮次复用与收口清理。
_ISOLATION_SANDBOXES: dict[str, Any] = {}

# 合并记录允许写入数据库的字段集合（与 db 层白名单保持一致）。
_MERGE_RECORD_CREATE_FIELDS = (
    'thread_id', 'message_id', 'workspace_dir', 'isolation_mode', 'policy', 'status',
    'ours_refs', 'conflict_files', 'merged_files', 'arbiter_model', 'arbiter_decision',
    'arbiter_rationale', 'high_risk_reasons', 'verify_passed', 'verify_summary',
    'pre_merge_snap_dir', 'theirs_snap_dir', 'base_snap_dir', 'error_text',
)


def _merge_snap_root(db, workspace_dir) -> Path:
    """解析合并快照根目录（位于工作区之外）。"""
    if snap_mod is not None:
        return Path(snap_mod.default_storage_root('subagent_snaps', db, workspace_dir)).resolve()
    return Path(workspace_isolation.default_storage_root(
        'subagent_snaps', db=db, workspace_dir=workspace_dir)).resolve()


def _copy_backup_file(src: Path, dst: Path) -> None:
    """把单个常规文件备份到目标位置，保留权限位。"""
    try:
        if src.is_symlink() or not src.is_file():
            return
        dst.parent.mkdir(parents=True, exist_ok=True)
        if dst.exists() and not dst.is_symlink():
            try:
                if os.path.samefile(src, dst):
                    return
            except OSError:
                pass
        shutil.copy2(src, dst)
    except OSError:
        return


def _snapshot_conflict_backups(workspace_dir, sandbox_ctx, affected_paths, snap_root,
                               merge_id: str, *, tag: str = '') -> dict:
    """止损时备份主目录当前文件、沙箱产物与基线文件，供人工裁决与后续重试。"""
    root = Path(workspace_dir).resolve()
    merge_dir = Path(snap_root) / 'merges' / merge_id
    if tag:
        merge_dir = merge_dir / tag
    pre_dir = merge_dir / 'pre_merge'
    theirs_dir = merge_dir / 'theirs'
    base_dir = merge_dir / 'base'
    for directory in (pre_dir, theirs_dir, base_dir):
        if directory.is_symlink():
            directory.unlink(missing_ok=True)
        elif directory.exists():
            shutil.rmtree(directory, ignore_errors=True)
        directory.mkdir(parents=True, exist_ok=True)
    work_root = Path(getattr(sandbox_ctx, 'work_dir', '') or '')
    base_root = Path(getattr(sandbox_ctx, 'base_dir', '') or '')
    for raw_rel in sorted({str(item) for item in (affected_paths or []) if str(item).strip()}):
        rel = raw_rel.replace('\\', '/').lstrip('/')
        if not rel or '..' in Path(rel).parts:
            continue
        _copy_backup_file(root / rel, pre_dir / rel)
        _copy_backup_file(work_root / rel, theirs_dir / rel)
        _copy_backup_file(base_root / rel, base_dir / rel)
    return dict(
        pre_merge_snap_dir=str(pre_dir),
        theirs_snap_dir=str(theirs_dir),
        base_snap_dir=str(base_dir),
    )


def _merge_theirs_spec(entry: dict) -> dict:
    """把融合规划条目转换为 apply_merge_atomically 的 Theirs 原始产物描述。"""
    rel = entry['path']
    if not entry.get('theirs_exists'):
        return {'path': rel, 'action': 'delete'}
    return {
        'path': rel,
        'action': 'write',
        'content_bytes': entry.get('theirs_content_bytes') or b'',
        'mode': entry.get('mode') or 0o644,
    }


def _merge_clean_final_spec(entry: dict) -> dict:
    """把无冲突条目转换为最终落盘描述。"""
    rel = entry['path']
    if entry.get('action') == 'delete':
        return {'path': rel, 'action': 'delete'}
    return {
        'path': rel,
        'action': 'write',
        'content_bytes': entry.get('content_bytes') or b'',
        'mode': entry.get('mode') or 0o644,
    }


def _merge_staged_final_specs(stage_dir, entries: list[dict]) -> list[dict]:
    """从临时合并沙箱读取裁决后的最终文件内容，生成原子落盘描述。"""
    stage = Path(stage_dir)
    specs: list[dict] = []
    for entry in entries:
        rel = entry['path']
        path = stage / rel
        if path.is_symlink() or not path.is_file():
            specs.append({'path': rel, 'action': 'delete'})
            continue
        try:
            data = path.read_bytes()
            mode = stat.S_IMODE(path.stat().st_mode)
        except OSError:
            specs.append({'path': rel, 'action': 'delete'})
            continue
        specs.append({
            'path': rel,
            'action': 'write',
            'content_bytes': data,
            'mode': mode or entry.get('mode') or 0o644,
        })
    return specs


def _merge_expected_hashes(entries: list[dict]) -> dict:
    """从规划条目提取主工作区落盘前期望哈希。"""
    return {entry['path']: entry.get('ours_sha256') for entry in entries}


def _merge_plan_entries(plan: dict) -> list[dict]:
    """合并返回规划中的全部受影响条目（无冲突 + 冲突）。"""
    return list(plan.get('clean_entries') or []) + list(plan.get('conflict_entries') or [])


def _build_ours_context(db, workspace_dir: str, exclude_run_id: str = '') -> tuple[dict, list[dict]]:
    """从近期已合入记录组装先合入方上下文与引用摘要。"""
    recent: list[dict] = []
    try:
        getter = getattr(db, 'list_recent_merged_runs_for_workspace', None)
        if callable(getter):
            recent = getter(str(workspace_dir), exclude_run_id=str(exclude_run_id or ''), limit=5) or []
    except Exception:
        recent = []
    ours_refs = []
    for item in recent:
        if not isinstance(item, dict):
            continue
        ours_refs.append({
            'merge_id': str(item.get('id') or ''),
            'run_id': str(item.get('run_id') or ''),
            'status': str(item.get('status') or ''),
        })
    if recent:
        tasks = []
        summaries = []
        for item in recent:
            if not isinstance(item, dict):
                continue
            task_text = str(item.get('task') or '').strip()
            if task_text:
                tasks.append(task_text)
            summary_text = str(item.get('change_summary') or '').strip()
            changed = item.get('changed_files') or []
            if not summary_text and isinstance(changed, list) and changed:
                summary_text = '改动文件：' + '、'.join(str(path) for path in changed[:10])
            if summary_text:
                summaries.append(summary_text)
        latest = recent[0] if isinstance(recent[0], dict) else {}
        context = {
            'task': '；'.join(tasks) or '先合入方已完成子任务',
            'started_at': latest.get('run_created_at') or latest.get('created_at'),
            'change_summary': '；'.join(summaries) or '已完成改动并合入主工作区',
        }
        return context, ours_refs
    return {
        'task': '主工作区当前版本（无近期合并记录）',
        'started_at': None,
        'change_summary': '主工作区当前已有内容',
    }, ours_refs


def _write_merge_record(db, merge_id: str, run_id: str, payload: dict, *, update: bool = False):
    """写入或更新合并记录，忽略数据库不支持的扩展字段。"""
    if db is None:
        return None
    if update:
        updater = getattr(db, 'update_subagent_merge_record', None)
        if callable(updater):
            fields = {key: value for key, value in payload.items()
                      if key in _MERGE_RECORD_CREATE_FIELDS}
            return updater(merge_id, **fields)
        return None
    creator = getattr(db, 'create_subagent_merge_record', None)
    if not callable(creator):
        return None
    kwargs = {key: payload[key] for key in _MERGE_RECORD_CREATE_FIELDS if key in payload}
    return creator(merge_id, run_id, **kwargs)


@contextlib.contextmanager
def _writable_merge_db(db):
    """确保合并记录写入使用可写数据库连接，只读连接时临时打开可写副本。"""
    if db is not None and not getattr(db, 'read_only', False) and hasattr(db, 'create_subagent_merge_record'):
        yield db
        return
    path = getattr(db, 'db_path', None) or DB_PATH
    owned = None
    try:
        owned = HubDatabase(path, read_only=False)
        yield owned
    finally:
        if owned is not None:
            with contextlib.suppress(Exception):
                owned.close()


def _attach_merge_summary_to_result(result: dict, merge_result: dict, isolation_mode: str) -> None:
    """把融合摘要写入子代理回传结果与回传文本。"""
    if not isinstance(result, dict) or not isinstance(merge_result, dict):
        return
    result['merge_id'] = str(merge_result.get('merge_id') or '')
    result['merge_status'] = str(merge_result.get('status') or '')
    result['arbiter_decision'] = str(merge_result.get('arbiter_decision') or '')
    result['arbiter_rationale'] = str(merge_result.get('arbiter_rationale') or '')
    result['merge_high_risk_reasons'] = list(merge_result.get('high_risk_reasons') or [])
    result['merge_record'] = merge_result.get('record')
    result['merge_isolation_mode'] = str(isolation_mode or '')
    summary_text = _format_merge_summary_text(merge_result)
    if summary_text:
        report = str(result.get('formatted_report') or '')
        if summary_text not in report:
            result['formatted_report'] = f'{report}\n{summary_text}' if report else summary_text


async def _persist_result_merge_metrics(db, run_id: str, result: dict) -> None:
    """把隔离与融合轻量摘要同步到 subagent_runs.stage_metrics，供前端即时展示。"""
    if db is None or not run_id:
        return
    try:
        current = await asyncio.to_thread(db.get_subagent_run, run_id)
        if not isinstance(current, dict):
            return
        metrics = dict(current.get('stage_metrics') or {})
        info = result.get('isolation') if isinstance(result.get('isolation'), dict) else {}
        if info:
            metrics['isolation'] = dict(info)
        metrics['merge'] = dict(
            merge_id=str(result.get('merge_id') or ''),
            status=str(result.get('merge_status') or ''),
            isolation_mode=str(result.get('merge_isolation_mode') or ''),
            arbiter_decision=str(result.get('arbiter_decision') or ''),
            arbiter_rationale=str(result.get('arbiter_rationale') or ''),
        )
        await asyncio.to_thread(db.update_subagent_run, run_id, stage_metrics=metrics)
    except Exception:
        return


def _format_merge_summary_text(merge_result: dict | None) -> str:
    """生成回传文本中的融合摘要行。"""
    if not isinstance(merge_result, dict) or not merge_result:
        return ''
    status = str(merge_result.get('status') or '')
    merge_id = str(merge_result.get('merge_id') or '')
    if not status and not merge_id:
        return ''
    parts = [f'merge_id={merge_id}', f'状态={status}']
    decision = str(merge_result.get('arbiter_decision') or '')
    if decision:
        parts.append(f'裁决={decision}')
    rationale = str(merge_result.get('arbiter_rationale') or '')
    if rationale:
        parts.append(f'理由={rationale}')
    high_risk = merge_result.get('high_risk_reasons') or []
    if high_risk:
        parts.append('高风险=' + '；'.join(str(item) for item in high_risk))
    return '【隔离融合】' + '｜'.join(parts)


async def _finalize_sandbox_merge(
    db,
    workspace_dir,
    sandbox_ctx,
    sandbox_changes: dict,
    *,
    run_id: str,
    thread_id: str = '',
    message_id: int | None = None,
    task: str = '',
    change_summary: str = '',
    started_at: float | None = None,
    conflict_policy: str = DEFAULT_CONFLICT_POLICY,
    user_instruction: str = '',
    verify_cmds=None,
    invoke_ai_fn=None,
    launcher=None,
    run_verify_fn=None,
    existing_merge_id: str = '',
    is_retry: bool = False,
    backup_tag: str = '',
    verify_passed: bool | None = None,
    verify_summary: str = '',
    resolved_policy: dict | None = None,
) -> dict | None:
    """对隔离沙箱变更执行短锁三方融合、新 AI 裁决与事务落库。

    无实际文件改动时返回 None；任何冲突或高风险分支都只写快照备份，绝不污染主工作区。
    """
    changed_files = sorted({str(item) for item in (sandbox_changes or {}).get('changed_files') or []
                            if str(item).strip()})
    if not changed_files:
        return None
    root = Path(workspace_dir).resolve()
    snap_root = _merge_snap_root(db, root)
    merge_id = str(existing_merge_id or f'mg_{uuid.uuid4().hex[:12]}')
    policy = normalize_conflict_policy(conflict_policy, default=DEFAULT_CONFLICT_POLICY)
    # 解析项目级策略：未显式传入时按工作区实时读取，供多语言高风险与验测透传。
    if not isinstance(resolved_policy, dict) or not resolved_policy:
        try:
            resolved_policy = resolve_workspace_merge_policy(
                str(root), db=db, explicit_conflict_policy=conflict_policy)
        except Exception:
            resolved_policy = {}
    policy_ecosystems = list(resolved_policy.get('ecosystems') or [])
    policy_extra_patterns = list(resolved_policy.get('extra_high_risk_patterns') or [])
    policy_verify_cmds = _normalize_verify_cmds(resolved_policy.get('verify_cmds'))
    explicit_verify_cmds = _normalize_verify_cmds(verify_cmds) if verify_cmds is not None else []
    effective_verify_cmds = explicit_verify_cmds or policy_verify_cmds
    ours_context, ours_refs = _build_ours_context(db, str(root), exclude_run_id=str(run_id or ''))
    if started_at is None:
        started_at = time.time()
    theirs_context = {
        'task': str(task or '').strip() or '当前隔离子任务',
        'started_at': started_at,
        'change_summary': (str(change_summary or '').strip()
                           or '改动文件：' + '、'.join(changed_files[:12])),
    }
    workspace_str = str(root)
    isolation_mode = str(getattr(sandbox_ctx, 'isolation_mode', '') or 'copy')
    message_value = int(message_id) if message_id not in (None, '') else None

    def _payload_base(**overrides) -> dict:
        payload = {
            'thread_id': str(thread_id or ''),
            'message_id': message_value,
            'workspace_dir': workspace_str,
            'isolation_mode': isolation_mode,
            'policy': policy,
            'status': 'pending',
            'ours_refs': ours_refs,
            'conflict_files': [],
            'merged_files': [],
            'arbiter_model': '',
            'arbiter_decision': '',
            'arbiter_rationale': '',
            'high_risk_reasons': [],
            'verify_passed': verify_passed,
            'verify_summary': str(verify_summary or ''),
            'pre_merge_snap_dir': '',
            'theirs_snap_dir': '',
            'base_snap_dir': '',
            'error_text': '',
        }
        payload.update(overrides)
        return payload

    async def _record_pending(plan: dict | None, arbiter: dict | None, rationale: str,
                              *, tag: str = '') -> dict:
        conflict_entries = list((plan or {}).get('conflict_entries') or [])
        conflict_paths = [str(entry.get('path')) for entry in conflict_entries if entry.get('path')]
        affected = sorted(set(changed_files) | set(conflict_paths))
        backups = await asyncio.to_thread(
            _snapshot_conflict_backups, str(root), sandbox_ctx, affected, snap_root, merge_id, tag=tag)
        arbiter = arbiter or {}
        high_risk = list(arbiter.get('high_risk_reasons') or [])
        decision = str(arbiter.get('decision') or '')
        model = str(arbiter.get('model') or '')
        verify_summary_text = (str(arbiter.get('verify_failure_log') or '').strip()
                               or str(arbiter.get('message') or '').strip()
                               or rationale)
        payload = _payload_base(
            status='conflict_pending',
            conflict_files=conflict_paths or changed_files,
            merged_files=[],
            arbiter_model=model,
            arbiter_decision=decision,
            arbiter_rationale=rationale,
            high_risk_reasons=high_risk,
            verify_passed=False,
            verify_summary=verify_summary_text,
            pre_merge_snap_dir=backups['pre_merge_snap_dir'],
            theirs_snap_dir=backups['theirs_snap_dir'],
            base_snap_dir=backups['base_snap_dir'],
            error_text='',
        )
        written = await asyncio.to_thread(
            _write_merge_record, db, merge_id, run_id, payload, update=is_retry)
        record = dict(written or {}, **{k: v for k, v in payload.items() if k not in ('thread_id', 'message_id')})
        record['id'] = merge_id
        record['run_id'] = run_id
        return {
            'ok': False,
            'merge_id': merge_id,
            'status': 'conflict_pending',
            'arbiter_decision': decision,
            'arbiter_rationale': rationale,
            'arbiter_model': model,
            'high_risk_reasons': high_risk,
            'conflict_files': payload['conflict_files'],
            'pre_merge_snap_dir': backups['pre_merge_snap_dir'],
            'theirs_snap_dir': backups['theirs_snap_dir'],
            'base_snap_dir': backups['base_snap_dir'],
            'record': record,
        }

    stale_retries = 0
    busy_retries = 0
    while True:
        plan = await asyncio.to_thread(
            workspace_merge.plan_three_way_merge, str(root), sandbox_ctx, sandbox_changes)
        clean_entries = list(plan.get('clean_entries') or [])
        conflict_entries = list(plan.get('conflict_entries') or [])
        if not clean_entries and not conflict_entries:
            # 三方规划后无任何需要落盘的变更，不建立无意义的合并记录。
            return None
        if not conflict_entries:
            final_files = [_merge_clean_final_spec(entry) for entry in clean_entries]
            expected = _merge_expected_hashes(clean_entries)
            theirs_files = [_merge_theirs_spec(entry) for entry in clean_entries]
            try:
                applied = await asyncio.to_thread(
                    workspace_merge.apply_merge_atomically,
                    str(root), merge_id, final_files,
                    expected_ours_hashes=expected, snap_root=str(snap_root),
                    theirs_files=theirs_files, run_id=str(run_id or ''), thread_id=str(thread_id or ''))
            except ValueError as exc:
                # 短锁被其他融合/写锁占用时短暂退避后重新规划，绝不长持锁等待。
                if '写模式子代理' not in str(exc):
                    raise
                busy_retries += 1
                if busy_retries > 6:
                    return await _record_pending(
                        plan, None, '主工作区短锁持续被占用，已止损升级人工处理', tag=backup_tag)
                await asyncio.sleep(min(0.05 * busy_retries, 0.5))
                continue
            if applied.get('stale'):
                stale_retries += 1
                if stale_retries > 2:
                    return await _record_pending(
                        None, None, '主工作区并发漂移重试 2 次仍失败，已止损升级人工处理', tag=backup_tag)
                await asyncio.sleep(0.05)
                continue
            if not applied.get('ok'):
                return await _record_pending(
                    plan, None, f"原子落盘失败，已止损升级人工处理：{applied.get('error') or '未知错误'}",
                    tag=backup_tag)
            payload = _payload_base(
                status='clean_merged',
                conflict_files=[],
                merged_files=list(applied.get('merged_files') or []),
                verify_passed=verify_passed,
                verify_summary=str(verify_summary or ''),
                pre_merge_snap_dir=str(applied.get('pre_merge_snap_dir') or ''),
                theirs_snap_dir=str(applied.get('theirs_snap_dir') or ''),
                base_snap_dir='',
            )
            written = await asyncio.to_thread(
                _write_merge_record, db, merge_id, run_id, payload, update=is_retry)
            record = dict(written or {}, **{k: v for k, v in payload.items() if k not in ('thread_id', 'message_id')})
            record.update({
                'id': merge_id,
                'run_id': run_id,
                'pre_manifest': applied.get('pre_manifest') or {},
                'theirs_manifest': applied.get('theirs_manifest') or {},
                'post_merge_hashes': applied.get('post_merge_hashes') or {},
            })
            return {
                'ok': True,
                'merge_id': merge_id,
                'status': 'clean_merged',
                'arbiter_decision': '',
                'arbiter_rationale': '',
                'high_risk_reasons': [],
                'conflict_files': [],
                'merged_files': list(applied.get('merged_files') or []),
                'pre_merge_snap_dir': str(applied.get('pre_merge_snap_dir') or ''),
                'theirs_snap_dir': str(applied.get('theirs_snap_dir') or ''),
                'record': record,
            }

        # 存在冲突：先在临时合并沙箱里等待独立新 AI 裁决，绝不在主目录持锁等待。
        conflict_paths = [str(entry.get('path')) for entry in conflict_entries if entry.get('path')]
        stage_dir = Path(getattr(sandbox_ctx, 'sandbox_dir', snap_root)) / 'merge_stage'
        staged = await asyncio.to_thread(
            workspace_merge.stage_merge_sandbox, str(root), sandbox_ctx,
            clean_entries, conflict_entries, stage_dir=str(stage_dir))

        async def _ai_invoke(prompt, cwd=None, _paths=conflict_paths, _stage=str(staged)):
            target_cwd = cwd or _stage
            if invoke_ai_fn is not None:
                invoked = invoke_ai_fn(prompt, cwd=target_cwd)
                if inspect.isawaitable(invoked):
                    invoked = await invoked
                return invoked
            return await launcher(prompt, target_cwd, _paths)

        async def _default_verify(staged_dir_arg, verify_list):
            cmds_local = (_normalize_verify_cmds(verify_list)
                          or effective_verify_cmds
                          or _normalize_verify_cmds(verify_cmds))
            if not cmds_local:
                return True, ''
            ok, _results, detail = await _run_verify_commands(
                cmds_local, str(staged_dir_arg), timeout_sec=180.0,
                original_workspace_dir=str(root))
            return ok, ('' if ok else detail)

        def _high_risk_checker(conflict_paths, deleted_paths=None, extra_patterns=None):
            """把项目自定义高风险模式透传给高风险红线判定器。"""
            patterns = extra_patterns if extra_patterns is not None else policy_extra_patterns
            return workspace_merge.detect_high_risk_conflicts(
                conflict_paths, deleted_paths, extra_patterns=patterns)

        arbiter = await run_merge_arbiter(
            staged_dir=str(staged),
            workspace_dir=str(root),
            conflict_entries=conflict_entries,
            ours_context=ours_context,
            theirs_context=theirs_context,
            policy=policy,
            deleted_paths=list((sandbox_changes or {}).get('deleted') or []),
            verify_cmds=(effective_verify_cmds or None),
            user_instruction=str(user_instruction or ''),
            invoke_ai_fn=_ai_invoke if (invoke_ai_fn is not None or launcher is not None) else None,
            run_verify_fn=run_verify_fn or _default_verify,
            high_risk_checker=_high_risk_checker,
            ecosystems=policy_ecosystems,
            extra_high_risk_patterns=policy_extra_patterns,
            default_verify_cmds=policy_verify_cmds,
        )
        if arbiter.get('status') == 'arbiter_merged':
            entries = _merge_plan_entries(plan)
            final_files = await asyncio.to_thread(
                _merge_staged_final_specs, str(staged), entries)
            expected = _merge_expected_hashes(entries)
            theirs_files = [_merge_theirs_spec(entry) for entry in entries]
            try:
                applied = await asyncio.to_thread(
                    workspace_merge.apply_merge_atomically,
                    str(root), merge_id, final_files,
                    expected_ours_hashes=expected, snap_root=str(snap_root),
                    theirs_files=theirs_files, run_id=str(run_id or ''), thread_id=str(thread_id or ''))
            except ValueError as exc:
                # 短锁被其他融合/写锁占用时短暂退避后重新规划，绝不长持锁等待。
                if '写模式子代理' not in str(exc):
                    raise
                busy_retries += 1
                if busy_retries > 6:
                    return await _record_pending(
                        plan, None, '主工作区短锁持续被占用，已止损升级人工处理', tag=backup_tag)
                await asyncio.sleep(min(0.05 * busy_retries, 0.5))
                continue
            if applied.get('stale'):
                stale_retries += 1
                if stale_retries > 2:
                    return await _record_pending(
                        None, None, '主工作区并发漂移重试 2 次仍失败，已止损升级人工处理', tag=backup_tag)
                await asyncio.sleep(0.05)
                continue
            if not applied.get('ok'):
                return await _record_pending(
                    plan, arbiter,
                    f"AI 裁决后原子落盘失败，已止损升级人工处理：{applied.get('error') or '未知错误'}",
                    tag=backup_tag)
            decision = str(arbiter.get('decision') or '')
            rationale = str(arbiter.get('rationale') or '')
            model = str(arbiter.get('model') or '')
            arbiter_verify_passed = bool(arbiter.get('verify_passed'))
            arbiter_verify_summary = str(arbiter.get('message') or '').strip()
            payload = _payload_base(
                status='arbiter_merged',
                conflict_files=[],
                merged_files=list(applied.get('merged_files') or []),
                arbiter_model=model,
                arbiter_decision=decision,
                arbiter_rationale=rationale,
                high_risk_reasons=[],
                verify_passed=arbiter_verify_passed,
                verify_summary=arbiter_verify_summary,
                pre_merge_snap_dir=str(applied.get('pre_merge_snap_dir') or ''),
                theirs_snap_dir=str(applied.get('theirs_snap_dir') or ''),
                base_snap_dir='',
            )
            written = await asyncio.to_thread(
                _write_merge_record, db, merge_id, run_id, payload, update=is_retry)
            record = dict(written or {}, **{k: v for k, v in payload.items() if k not in ('thread_id', 'message_id')})
            record.update({
                'id': merge_id,
                'run_id': run_id,
                'pre_manifest': applied.get('pre_manifest') or {},
                'theirs_manifest': applied.get('theirs_manifest') or {},
                'post_merge_hashes': applied.get('post_merge_hashes') or {},
            })
            return {
                'ok': True,
                'merge_id': merge_id,
                'status': 'arbiter_merged',
                'arbiter_decision': decision,
                'arbiter_rationale': rationale,
                'arbiter_model': model,
                'high_risk_reasons': [],
                'conflict_files': [],
                'merged_files': list(applied.get('merged_files') or []),
                'pre_merge_snap_dir': str(applied.get('pre_merge_snap_dir') or ''),
                'theirs_snap_dir': str(applied.get('theirs_snap_dir') or ''),
                'record': record,
            }
        rationale = str(arbiter.get('rationale') or arbiter.get('message') or '冲突需要人工裁决')
        return await _record_pending(plan, arbiter, rationale, tag=backup_tag)



async def finalize_external_sandbox_merge(
    db,
    *,
    workspace_dir,
    sandbox_ctx,
    run_id,
    thread_id: str = '',
    message_id: int | None = None,
    task: str = '',
    policy=None,
    started_at: float | None = None,
    invoke_ai_fn=None,
) -> dict | None:
    """供并发主对话（main_turn）完工后复用的外部沙箱融合收口入口。

    完整复用 _finalize_sandbox_merge 的短锁三方融合、独立新 AI 裁决与落库逻辑；
    若沙箱无文件改动则直接清理沙箱并返回 None，不产生多余合并记录。
    """
    if sandbox_ctx is None:
        return None
    try:
        try:
            sandbox_changes = await asyncio.to_thread(
                workspace_isolation.collect_sandbox_changes, sandbox_ctx)
        except Exception:
            sandbox_changes = {}
        changed_files = sorted({
            str(item) for item in (sandbox_changes or {}).get('changed_files') or []
            if str(item).strip()
        })
        if not changed_files:
            # 无文件改动：不建立合并记录，直接清理隔离副本。
            with contextlib.suppress(Exception):
                await asyncio.to_thread(workspace_isolation.cleanup_sandbox, sandbox_ctx)
            return None
        conflict_policy = normalize_conflict_policy(policy, default=DEFAULT_CONFLICT_POLICY)
        try:
            resolved_policy = resolve_workspace_merge_policy(
                workspace_dir, db=db, explicit_conflict_policy=conflict_policy)
        except Exception:
            resolved_policy = {}
        launcher = None
        if invoke_ai_fn is None:
            async def _launch_default_arbiter(prompt_text, cwd, conflict_paths):
                """按全局默认子代理配置拉起独立新 AI 合并裁判。"""
                cfg = {}
                try:
                    cfg = resolve_default_subagent_config(db, strict=False) or {}
                except Exception:
                    cfg = {}
                arb_res = await _run_harness_subagent_once(
                    str(cfg.get('harness') or 'codex'), prompt_text, str(cwd), 'auto',
                    model=str(cfg.get('model') or ''),
                    effort=str(cfg.get('effort') or ''),
                    timeout_sec=float(
                        cfg.get('timeout')
                        or SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout']),
                    db=db, thread_id=str(thread_id or ''),
                    message_id=message_id, parent_run_id=str(run_id or ''),
                    account=str(cfg.get('account') or ''), task_kind='merge_arbiter',
                    allowed_paths=list(conflict_paths or []), isolation_mode='off',
                    conflict_policy=conflict_policy, subagent_depth=0,
                    routing_reason='主对话隔离副本独立合并裁判（新 AI 裁决冲突）')
                if not arb_res.get('ok'):
                    raise RuntimeError(str(arb_res.get('error') or '合并裁判子代理执行失败'))
                return {'text': arb_res.get('content') or '', 'model': arb_res.get('model') or ''}
            launcher = _launch_default_arbiter
        change_summary = '改动文件：' + '、'.join(changed_files[:12])
        with _writable_merge_db(db) as writable_db:
            merge_result = await _finalize_sandbox_merge(
                writable_db, workspace_dir, sandbox_ctx, sandbox_changes,
                run_id=run_id, thread_id=thread_id, message_id=message_id,
                task=task, change_summary=change_summary, started_at=started_at,
                conflict_policy=conflict_policy, invoke_ai_fn=invoke_ai_fn,
                launcher=launcher, resolved_policy=resolved_policy)
        return merge_result
    finally:
        # 无论成功、失败还是无改动，都可靠清理隔离副本，避免泄露 worktree 或临时目录。
        with contextlib.suppress(Exception):
            await asyncio.to_thread(workspace_isolation.cleanup_sandbox, sandbox_ctx)


def resolve_harness_spec(raw_harness: str, model: str = '', effort: str = '', db: HubDatabase | None = None) -> tuple[str, str, str]:
    raw = raw_harness.strip()
    alias = raw.lower()
    for engine, names in ALIASES.items():
        if alias in names:
            implicit = 'gpt-6.2-astra' if 'astra' in alias else alias if alias in ('opus', 'sonnet', 'haiku') else ''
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


def _resolve_thread_subagent_override(settings, thread_id: str = '') -> dict[str, Any]:
    """实时读取当前会话的 subagent_override（thread_model_choice:<tid>）。

    仅当 subagent_override 为 dict 且 harness 为非空字符串时返回归一化 dict；
    兼容非 HubDatabase 桩对象或读取异常，避免未捕获错误。
    """
    effective_tid = str(thread_id or get_turn_env('TAILAI_THREAD_ID') or '').strip()
    if settings is None or not effective_tid:
        return {}
    getter = getattr(settings, 'get_setting', None)
    if not callable(getter):
        return {}
    try:
        choice = getter('thread_model_choice:' + effective_tid)
    except Exception:
        return {}
    if not isinstance(choice, dict):
        return {}
    raw = choice.get('subagent_override')
    if not isinstance(raw, dict):
        return {}
    raw_harness = raw.get('harness')
    if not isinstance(raw_harness, str) or not raw_harness.strip():
        return {}
    raw_locked = raw.get('account_locked')
    return {
        'harness': raw_harness.strip(),
        'model': raw['model'].strip() if isinstance(raw.get('model'), str) else '',
        'effort': raw['effort'].strip() if isinstance(raw.get('effort'), str) else '',
        'account': raw['account'].strip() if isinstance(raw.get('account'), str) else '',
        'account_locked': raw_locked if isinstance(raw_locked, bool) else None,
    }


def _resolve_global_default_subagent(settings, *, strict: bool = False) -> str:
    """解析全局默认子代理（不含会话级覆盖）：ui_prefs > TAILAI_DEFAULT_SUBAGENT > codex。"""
    value = ''
    if settings:
        prefs = settings.get_setting('ui_prefs') or {}
        if isinstance(prefs, dict):
            value = str(prefs.get('default_subagent') or '').strip()
    if not value:
        value = (get_turn_env('TAILAI_DEFAULT_SUBAGENT') or '').strip()
    try:
        return resolve_harness_spec(value or 'codex', db=settings)[0]
    except ValueError:
        if strict:
            raise ValueError(f'默认子代理「{value}」无效或渠道已删除，请在设置中重新选择；系统未自动改用其他引擎')
        return 'codex'


def resolve_default_subagent(raw: str = '', db: HubDatabase | None = None, *, strict: bool = False,
                             thread_id: str = '') -> str:
    # 解析顺序：显式参数 > 当前会话 subagent_override > 全局 ui_prefs > 环境变量兜底 > 出厂默认，
    # 避免陈旧环境变量盖掉数据库新配置或当前会话覆盖。
    value = str(raw or '').strip()
    with _settings_db(db) as settings:
        if not value and settings:
            override = _resolve_thread_subagent_override(settings, thread_id)
            if override:
                value = override['harness']
        if not value:
            return _resolve_global_default_subagent(settings, strict=strict)
        try:
            return resolve_harness_spec(value, db=settings)[0]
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
    if level == 2:
        return 2
    if level <= 4:
        return 4
    if level <= 6:
        return 6
    return 8


def clamp_lock_wait_sec(value) -> int:
    try:
        seconds = 180 if isinstance(value, bool) else int(value)
    except (TypeError, ValueError, OverflowError):
        return 180
    return max(30, min(seconds, 300))


# 子代理运行参数的出厂默认值：后端校验、派单、提示词与前端展示统一读这一份，用户设置存于 ui_prefs 并优先生效。
SUBAGENT_RUNTIME_DEFAULTS = {
    'subagent_step_timeout': 180,
    'default_subagent_timeout': 1500,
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
# 稀缺顾问位（Advisor）运行参数：与子代理运行参数完全解耦的独立常量组，
# 严禁并入上方 SUBAGENT_RUNTIME_DEFAULTS / SUBAGENT_RUNTIME_LIMITS（后者 5 键结构受回归测试保护）。
ADVISOR_RUNTIME_DEFAULTS = {'advisor_gate_limit': 3, 'advisor_breaker_pct': 30}
# 取值范围（含端点）：5 小时滚动窗口内顾问调用上限 1~10 次，余额熔断阈值 5%~80%。
ADVISOR_RUNTIME_LIMITS = {'advisor_gate_limit': (1, 10), 'advisor_breaker_pct': (5, 80)}

# 子代理侧「无实质推进」看门狗：连续纯思考输出或单个运行中工具长时间无实质变化时，
# 外壳内自动停掉子进程并提醒续跑（不退出、不消耗主模型 token）。提醒预算按
# max(SUBAGENT_NUDGE_MIN_SEC, 单步超时×SUBAGENT_NUDGE_RATIO) 推导，最多提醒 SUBAGENT_MAX_STALL_NUDGES 次。
SUBAGENT_NUDGE_MIN_SEC = 240.0
SUBAGENT_NUDGE_RATIO = 1.5
# 瞬时 429 频率/并发限流的短退避重试：单号场景最多重试 2 次，最大退避 25 秒（单测可 monkeypatch）。
RATE_LIMIT_MAX_WAIT_RETRIES = 2
RATE_LIMIT_MAX_BACKOFF_SEC = 25.0
SUBAGENT_MAX_STALL_NUDGES = 2


def resolve_nudge_timeout_sec(step_timeout_sec) -> float:
    """按单步活跃超时推导无实质推进提醒预算；单步超时未启用（<=0）时返回 0 关闭该看门狗。"""
    try:
        value = float(step_timeout_sec)
    except (TypeError, ValueError, OverflowError):
        return 0.0
    if value <= 0:
        return 0.0
    return max(SUBAGENT_NUDGE_MIN_SEC, value * SUBAGENT_NUDGE_RATIO)


def clamp_advisor_runtime_value(key: str, value):
    """把顾问位运行参数归一到合法取值；缺省、非法或布尔值回落出厂默认值。

    advisor_gate_limit 返回整数次数，advisor_breaker_pct 返回浮点百分比。
    """
    default = ADVISOR_RUNTIME_DEFAULTS[key]
    low, high = ADVISOR_RUNTIME_LIMITS[key]
    try:
        number = default if value is None or isinstance(value, bool) or str(value).strip() == '' else float(str(value).strip())
    except (TypeError, ValueError, OverflowError):
        number = default
    clamped = max(low, min(number, high))
    return int(clamped) if key == 'advisor_gate_limit' else float(clamped)


def resolve_advisor_runtime(db=None, overrides: dict | None = None) -> dict:
    """按「显式覆盖 > 用户设置 > 出厂默认」解析顾问位运行参数（复用 ui_prefs 轻量存储）。"""
    with _settings_db(db) as settings:
        prefs = (settings.get_setting('ui_prefs') or {}) if settings else {}
    resolved = {}
    for key in ADVISOR_RUNTIME_DEFAULTS:
        raw = (overrides or {}).get(key)
        resolved[key] = clamp_advisor_runtime_value(key, prefs.get(key) if raw is None else raw)
    return resolved


SUBAGENT_TIMEOUT_ERROR = '子任务整单耗时达到上限'
SUBAGENT_STEP_TIMEOUT_ERROR = '子任务单步执行超时'
SUBAGENT_IDLE_ERROR = '子任务连续无输出超时（判定卡死）'

# 回传主模型的报告正文分级封顶；数据库与 result 中的原始字段不受影响。
REPORT_BODY_MAX_CHARS = 2500
REPORT_PASSED_BODY_MAX_CHARS = 1200
REPORT_PASSED_DIFF_MAX_CHARS = 1200
_REPORT_BODY_MARKER = '【子代理自述】\n'
_REPORT_DIFF_FENCE_RE = re.compile(
    r'(?P<open>```(?P<lang>[^`\r\n]*)\r?\n)(?P<body>.*?)(?P<close>\r?\n```)', re.DOTALL)
_REPORT_DIFF_START_RE = re.compile(r'(?m)^(?:diff --git\b|@@\b|---\s|\+\+\+\s|Index:\s)')


def _report_inspect_hint(run_id: str, *, full: bool = False) -> str:
    """生成查看完整报告/正文的 inspect 提示，避免空运行 ID 留下残缺参数。"""
    value = str(run_id or '').strip()
    suffix = ' --full' if full else ''
    return f'tailai-subagent --inspect {value}{suffix}' if value else f'tailai-subagent --inspect{suffix}'


def _trim_report_body(text: str, *, max_chars: int, run_id: str = '') -> str:
    """保留正文头尾并压缩中段，优先保留末尾结论与交付清单。"""
    if not isinstance(text, str):
        text = str(text or '')
    if len(text) <= max_chars:
        return text
    if max_chars <= 0:
        return ''

    def notice(omitted: int) -> str:
        return (f'\n…（已省略 {omitted} 字，完整输出可用 '
                f'{_report_inspect_hint(run_id, full=True)} 查看）…\n')

    # 先按最大省略位数预留提示长度，确保补入实际位数后仍不会超过上限。
    body_budget = max_chars - len(notice(len(text)))
    if body_budget <= 0:
        return notice(0)[:max_chars]
    head_chars = int(body_budget * 0.35)
    tail_chars = body_budget - head_chars
    omitted = len(text) - head_chars - tail_chars
    tail = text[len(text) - tail_chars:] if tail_chars else ''
    return text[:head_chars] + notice(omitted) + tail


def _trim_report_diff(text: str, *, max_chars: int, run_id: str = '') -> str:
    """压缩内嵌 Diff 摘录，并明确指引通过 inspect 查看全量差异。"""
    if len(text) <= max_chars:
        return text
    if max_chars <= 0:
        return ''

    def notice(omitted: int) -> str:
        return (f'\n…（Diff 已省略 {omitted} 字，可用 '
                f'{_report_inspect_hint(run_id)} 查看全量 Diff）…\n')

    body_budget = max_chars - len(notice(len(text)))
    if body_budget <= 0:
        return notice(0)[:max_chars]
    head_chars = int(body_budget * 0.35)
    tail_chars = body_budget - head_chars
    omitted = len(text) - head_chars - tail_chars
    tail = text[len(text) - tail_chars:] if tail_chars else ''
    return text[:head_chars] + notice(omitted) + tail


def _looks_like_report_diff(text: str) -> bool:
    """判断无语言标记的代码块是否实际包含 Diff 内容。"""
    return bool(_REPORT_DIFF_START_RE.search(text))


def _compact_passed_formatted_report(report: str, *, run_id: str = '') -> str:
    """收紧验收通过报告的自述与内嵌 Diff，且无损保留非标准旧报告。"""
    if _REPORT_BODY_MARKER not in report:
        return report

    def compact_fence(match: re.Match) -> str:
        block = match.group(0)
        if len(block) <= REPORT_PASSED_DIFF_MAX_CHARS:
            return block
        language = (match.group('lang') or '').strip().lower()
        if language not in ('diff', 'patch') and not _looks_like_report_diff(match.group('body')):
            return block
        opening, closing = match.group('open'), match.group('close')
        body_budget = REPORT_PASSED_DIFF_MAX_CHARS - len(opening) - len(closing)
        if body_budget <= 0:
            return block[:REPORT_PASSED_DIFF_MAX_CHARS]
        body = _trim_report_diff(match.group('body'), max_chars=body_budget, run_id=run_id)
        return opening + body + closing

    compacted = _REPORT_DIFF_FENCE_RE.sub(compact_fence, report)

    # 兼容未使用代码围栏的旧报告：只压缩客观变更区中的 Diff 本体，保留文件清单、告警和信息备注。
    for marker in ('【工作区客观变更】', '【净 Diff 摘录】', '【Diff 摘录】'):
        search_from = 0
        while True:
            marker_at = compacted.find(marker, search_from)
            if marker_at < 0:
                break
            content_at = marker_at + len(marker)
            next_marker = re.search(r'\n【[^】\n]+】', compacted[content_at:])
            section_end = content_at + next_marker.start() if next_marker else len(compacted)
            section = compacted[content_at:section_end]
            if '```' in section:
                search_from = section_end
                continue
            if marker == '【工作区客观变更】':
                diff_match = _REPORT_DIFF_START_RE.search(section)
                if not diff_match:
                    search_from = section_end
                    continue
                diff_at = content_at + diff_match.start()
            else:
                diff_at = content_at
                leading = len(section) - len(section.lstrip('\r\n'))
                diff_at += leading
            diff_end = section_end
            trailer = re.search(r'(?m)^(?:⚠ |（信息：)', compacted[diff_at:section_end])
            if trailer:
                diff_end = diff_at + trailer.start()
            trimmed = _trim_report_diff(compacted[diff_at:diff_end],
                                        max_chars=REPORT_PASSED_DIFF_MAX_CHARS, run_id=run_id)
            compacted = compacted[:diff_at] + trimmed + compacted[diff_end:]
            search_from = diff_at + len(trimmed)

    prefix, body = compacted.split(_REPORT_BODY_MARKER, 1)
    body = _trim_report_body(body, max_chars=REPORT_PASSED_BODY_MAX_CHARS, run_id=run_id)
    return prefix + _REPORT_BODY_MARKER + body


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
    # 解析顺序：显式参数 > 数据库实时 ui_prefs > 环境变量兜底 > 出厂默认 4。
    if max_parallel is None:
        with _settings_db(db) as settings:
            prefs = (settings.get_setting('ui_prefs') or {}) if settings else {}
            max_parallel = _resolve_pref_then_env(prefs.get('delegate_max_parallel'), 'TAILAI_DELEGATE_MAX_PARALLEL')
    return clamp_delegate_max_parallel(max_parallel)


def resolve_lock_wait_sec(db=None, lock_wait_sec=None) -> int:
    # 解析顺序：显式参数 > 数据库实时 ui_prefs > 环境变量兜底 > 出厂默认 180。
    if lock_wait_sec is None:
        with _settings_db(db) as settings:
            prefs = (settings.get_setting('ui_prefs') or {}) if settings else {}
            lock_wait_sec = _resolve_pref_then_env(prefs.get('subagent_lock_wait_sec'), 'TAILAI_SUBAGENT_LOCK_WAIT_SEC')
        if isinstance(lock_wait_sec, str) and lock_wait_sec.strip():
            # 环境变量兜底可能携带浮点文本，先归一为整数再夹取；非法文本回落出厂默认。
            try:
                lock_wait_sec = int(float(lock_wait_sec))
            except (TypeError, ValueError, OverflowError):
                lock_wait_sec = None
    return clamp_lock_wait_sec(lock_wait_sec)


def resolve_account_max_concurrency_override(db=None, max_concurrency=None) -> int | None:
    """解析显式单号并发覆盖：仅认显式参数与环境变量，不再读取历史 ui_prefs 残留值。

    历史数据库中残留的 subagent_account_max_concurrency 数字会锁死自动耦合，
    因此这里忽略 ui_prefs；无显式覆盖时返回 None，交由调用方按自动耦合计算。
    """
    explicit = ac.parse_account_max_concurrency_override(max_concurrency)
    if explicit is not None:
        return explicit
    return ac.resolve_env_account_max_concurrency()


# 请求级单号并发保底覆盖：用于进程内内置 Agent 在同一任务上下文中沿用父轮解析结果。
_ACCOUNT_CONCURRENCY_FLOOR_OVERRIDE: contextvars.ContextVar[int | None] = contextvars.ContextVar(
    'tailai_account_concurrency_floor_override', default=None)


@contextlib.contextmanager
def account_concurrency_floor_override(floor):
    """在当前异步任务上下文内临时固定单号并发保底，退出时自动恢复。"""
    token = _ACCOUNT_CONCURRENCY_FLOOR_OVERRIDE.set(
        None if floor is None else ac.clamp_account_concurrency_floor(floor))
    try:
        yield
    finally:
        _ACCOUNT_CONCURRENCY_FLOOR_OVERRIDE.reset(token)


def resolve_account_concurrency_floor(db=None, floor=None) -> int:
    """解析单账号并发保底：显式参数 > 请求上下文覆盖 > 数据库 ui_prefs > 环境变量 > 默认 4。"""
    if floor is None:
        floor = _ACCOUNT_CONCURRENCY_FLOOR_OVERRIDE.get()
    if floor is None:
        with _settings_db(db) as settings:
            prefs = (settings.get_setting('ui_prefs') or {}) if settings else {}
            floor = _resolve_pref_then_env(
                prefs.get('subagent_account_concurrency_floor'),
                'TAILAI_SUBAGENT_ACCOUNT_CONCURRENCY_FLOOR')
    return ac.clamp_account_concurrency_floor(floor)


def resolve_account_max_concurrency(
        db=None, max_concurrency=None, *, delegate_max_parallel=None, account_count=None,
        concurrency_floor=None) -> int:
    """解析单号并发上限：显式参数/环境变量覆盖优先，否则按 ceil(总并行数/可用账号数) 自动耦合并叠加保底。"""
    override = resolve_account_max_concurrency_override(db, max_concurrency)
    if override is not None:
        return override
    total_parallel = resolve_delegate_max_parallel(db, delegate_max_parallel)
    floor = resolve_account_concurrency_floor(db, concurrency_floor)
    return ac.compute_coupled_account_concurrency(
        total_parallel, 1 if account_count is None else account_count, min_per_account=floor)


def delegate_parallel_strategy(max_parallel, paths_option='--allowed-paths') -> str:
    level = clamp_delegate_max_parallel(max_parallel)
    if level == 1:
        return '并行策略：串行单路（每次仅派 1 个子代理，完成后再派下一单）。'
    if level == 2:
        return ('并行策略：适度并行（任务可拆为独立子模块时，优先拆成最多 2 个子代理并行执行；'
                f'只读排查与互不重叠的修改可并发派单，写任务必须通过 {paths_option} 精确指定互不重叠的文件/目录，'
                '公共构建产物或 README 等汇总文件留到最后单步收口）。')
    return (f'并行策略：{level} 路并行（能拆成独立子任务就尽量拆开并行，最多同时派 {level} 个子代理；'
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


def _workbuddy_account_site(db, account: str) -> str:
    """解析 WorkBuddy 账号所属站点：优先槽位记录，其次本地授权识别。"""
    if not account:
        return ''
    try:
        site = ea.account_site(db, 'workbuddy', account)
        if site in ea.SITES:
            return str(site)
    except Exception:
        pass
    try:
        target_home = ea.home('workbuddy', account, ea._default_home('workbuddy'))
        auth = usage_core.inspect_workbuddy_local_auth(target_home)
        if auth.get('logged_in') is True and auth.get('site') in ea.SITES:
            return str(auth['site'])
    except Exception:
        pass
    return ''


def _resolve_workbuddy_site_account(db, account: str, model: str, *, explicit: bool = False,
                                    locked: bool = False, engine: str = 'workbuddy') -> str:
    """按模型站点归属校验或选择同站 WorkBuddy 账号，禁止跨站模型与账号配对。"""
    model_site = ea.workbuddy_model_site(db, model) if db is not None else ''
    expected_site = workbuddy_engine_site(engine)
    if engine == 'workbuddy_intl' and model_site == 'China':
        raise ValueError(f'模型 {model} 仅限 WorkBuddy 国内版使用，不能在 WorkBuddy 国际版中调用')
    if model_site not in ea.SITES:
        return account
    current_site = _workbuddy_account_site(db, account) if account else ''
    if not account:
        if expected_site and model_site != expected_site and engine == 'workbuddy_intl':
            raise ValueError(f'模型 {model} 属于{model_site}，与引擎 {engine} 不匹配')
        same = ea.active_for_site(db, engine, model_site) if db is not None else ''
        return same or account
    if current_site == model_site:
        return account
    if not explicit and not locked and engine == 'workbuddy':
        same = ea.active_for_site(db, 'workbuddy', model_site) if db is not None else ''
        if same:
            return same
    if current_site in ea.SITES:
        raise ValueError(f'模型 {model} 属于{model_site}，与 WorkBuddy 账号站点 {current_site} 不匹配')
    return account


def _is_other_engine_account_id(db, target_engine: str, account: str) -> bool:
    """仅按精确账号 ID 判断参数是否属于其他内置引擎，避免名字或模糊匹配误放行非法账号。"""
    account = str(account or '').strip()
    if db is None or not account or account == ea.DEFAULT:
        return False
    for engine_id in ALIASES:
        if engine_id != target_engine and any(
                item.get('id') == account for item in ea.accounts(db, engine_id).get('items') or []):
            return True
    # 账号索引尚未收录的旧网关绑定，只能按非目标引擎的绑定字典键兜底识别。
    for engine_id, bound in (gb.bindings(db) or {}).items():
        if engine_id != target_engine and isinstance(bound, dict) and account in bound:
            return True
    return False


def _is_ignored_cross_engine_account(db, harness: str, engine: str, model: str, account: str) -> bool:
    """未显式传引擎且目标引擎校验失败时，仅忽略已确证属于其他引擎的陈旧账号 ID。"""
    account = str(account or '').strip()
    if harness.strip() or not account:
        return False
    try:
        if engine in ALIASES:
            resolve_account(db, engine, account)
        elif engine.startswith('custom_'):
            _channel_binding(db, engine, model, account)
        else:
            return False
    except ValueError:
        return _is_other_engine_account_id(db, engine, account)
    return False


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
                                    strict: bool = False, account: str = '', thread_id: str = '',
                                    ignore_global_account_lock: bool = False) -> dict[str, Any]:
    with _settings_db(db) as settings:
        prefs = settings.get_setting('ui_prefs') or {} if settings else {}
        explicit_harness = harness.strip()
        # 仅在未显式传入 harness 时实时读取会话级 subagent_override，避免跨引擎污染。
        override = _resolve_thread_subagent_override(settings, thread_id) if (not explicit_harness and settings) else {}
        # global_default 始终不混入会话覆盖，确保全局默认模型/深度/账号不会错配到另一引擎。
        global_default = _resolve_global_default_subagent(
            settings, strict=strict and not explicit_harness and not override)
        if override:
            try:
                engine, implicit, _ = resolve_harness_spec(override['harness'], db=settings)
            except ValueError:
                if strict:
                    raise
                override = {}
                engine, implicit, _ = resolve_harness_spec(global_default, db=settings)
        else:
            engine, implicit, _ = resolve_harness_spec(explicit_harness or global_default, db=settings)
        if engine.startswith('custom_') and gb.find_bindings_for_provider(settings, engine):
            implicit = ''
        saved = (prefs.get('subagent_models') or {}).get(engine, {})
        if not isinstance(saved, dict):
            saved = {}
        if _is_ignored_cross_engine_account(settings, harness, engine, model or implicit, account):
            # 切换默认子代理引擎后，旧引擎账号 ID 不再视为显式选择，重新走新引擎正常解析顺序。
            account = ''
        override_account = override.get('account', '') if override else ''
        override_locked = override.get('account_locked') if override else None
        # 会话覆盖显式设置 account_locked=False（或执行器显式透传 ignore_global_account_lock）
        # 表示本会话自动账号，跳过全局锁定与全局默认账号。
        override_auto_account = bool(ignore_global_account_lock) or (bool(override) and override_locked is False)
        override_locked_account = (
            override_account if (override and override_locked is True and override_account) else ''
        )
        # 兼容未显式设置 account_locked 的旧覆盖数据：账号非空时作为优先候选。
        override_candidate_account = (
            override_account if (override and override_locked is None and override_account) else ''
        )
        default_account = (
            prefs.get('default_subagent_account')
            if (engine == global_default and not override_auto_account) else ''
        )
        env_account = (
            get_turn_env('TAILAI_DEFAULT_SUBAGENT_ACCOUNT')
            if (engine == global_default and not override_auto_account) else ''
        ) or ''
        # 只要未显式传 account、未在会话中显式设为自动账号、也未命中会话锁定账号，就允许读全局锁定账号。
        locked_account = ''
        if not account and not override_auto_account and not override_locked_account:
            lock_getter = getattr(af, 'get_subagent_locked_account', None)
            if callable(lock_getter) and settings is not None:
                try:
                    locked_account = str(lock_getter(settings, engine) or '').strip()
                except Exception:
                    locked_account = ''
        # 账号解析顺序：
        # 显式传参 > 会话显式自动账号（空串交由站点选号/自动切号） > 会话锁定账号 >
        # 旧覆盖候选账号 > 全局锁定账号 > 数据库默认账号 > 引擎级已存账号 > 环境变量兜底。
        if account:
            chosen_account = account.strip()
        elif override_auto_account:
            chosen_account = ''
        elif override_locked_account:
            chosen_account = override_locked_account
        elif override_candidate_account:
            chosen_account = override_candidate_account
        else:
            chosen_account = (locked_account or default_account or saved.get('account') or env_account or '').strip()
        def pick(key, explicit):
            # 模型/思考深度按「显式 > 会话覆盖 > 引擎级已存偏好 > 数据库默认偏好（仅同引擎） > 环境变量兜底（仅同引擎）」解析。
            env = get_turn_env('TAILAI_DEFAULT_SUBAGENT_' + key.upper()) if engine == global_default else ''
            fallback = prefs.get('default_subagent_' + key) if engine == global_default else ''
            per_engine = saved.get(key)
            override_value = override.get(key) if override else ''
            if default_account and chosen_account == default_account and saved.get('account') != chosen_account:
                # 默认账号与引擎级账号不一致时不吃引擎级偏好，避免账号与模型/深度错配。
                per_engine = None
            return (explicit or override_value or per_engine or fallback or env or '').strip()
        try:
            if timeout is not None:
                seconds = int(timeout)
            elif bool(prefs):
                # 数据库已初始化非空 ui_prefs：未单独配置的运行参数跟随当前出厂默认，
                # 不再回落老进程/AGY 守护进程残留的陈旧环境变量（与 resolve_subagent_runtime 口径一致）。
                seconds = int(prefs.get('default_subagent_timeout')
                              or SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout'])
            else:
                # 空白临时库（无配置）仍保留环境变量兜底，兼容单测注入。
                seconds = int(prefs.get('default_subagent_timeout')
                              or get_turn_env('TAILAI_DEFAULT_SUBAGENT_TIMEOUT')
                              or SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout'])
        except (ValueError, TypeError, OverflowError):
            seconds = SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout']
        rounds = review_rounds
        if rounds is None:
            if bool(prefs):
                # 同上：已初始化 ui_prefs 时未配置的运行参数直接跟随出厂默认，不吃环境变量。
                rounds = prefs.get('delegate_review_rounds')
            else:
                # 验收复审轮次按「显式 > 数据库实时偏好 > 环境变量兜底 > 出厂默认」解析。
                rounds = _resolve_pref_then_env(prefs.get('delegate_review_rounds'), 'TAILAI_DELEGATE_REVIEW_ROUNDS')
        config = dict(harness=engine, model=pick('model', model or (implicit if harness and engine in ALIASES else '')) or implicit,
                      effort=pick('effort', effort), timeout=clamp_runtime_value('default_subagent_timeout', seconds),
                      review_rounds=clamp_review_rounds(rounds if rounds is not None
                          else SUBAGENT_RUNTIME_DEFAULTS['delegate_review_rounds']))
        if (not chosen_account and not account and not locked_account and engine == 'pi'
                and config['model'].startswith('tailai_gateway/')):
            # 默认偏好未写账号时，按网关模型反查绑定账号，供配置解析与正式执行共用。
            current_account = ea.active(settings, engine) if settings is not None else ea.DEFAULT
            resolved_account = _resolve_gateway_model_account(settings, engine, config['model'], current_account)
            if resolved_account:
                config['account'] = resolved_account
        if is_workbuddy_engine(engine):
            chosen_account = _resolve_workbuddy_site_account(
                settings, chosen_account, config.get('model', ''),
                explicit=bool(account), locked=bool(locked_account or override_locked_account), engine=engine)
            # 若用户在旧 workbuddy 入口下传了国际站专属模型并解析到国际账号，同步切到 workbuddy_intl 视图校验。
            if engine == 'workbuddy' and chosen_account and _workbuddy_account_site(settings, chosen_account) == 'International':
                config['harness'] = 'workbuddy_intl'
                engine = 'workbuddy_intl'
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
# 直连出口默认值：配置模块可定义 DEFAULT_DIRECT_EXIT_ID 覆盖，未定义时保持历史 oracle_sg。
_DIRECT_EXIT_FALLBACK = 'oracle_sg'


def _default_direct_exit() -> str:
    """读取配置模块的直连出口常量，缺省回落到 oracle_sg。"""
    return str(getattr(hub_config, 'DEFAULT_DIRECT_EXIT_ID', _DIRECT_EXIT_FALLBACK) or _DIRECT_EXIT_FALLBACK)


def _parent_explicit_exit(db_obj, thread_id: str, engine: str) -> str:
    """读取父会话显式选择的非 auto 出口；仅同工具子代理继承。"""
    if db_obj is None or not str(thread_id or '').strip():
        return ''
    try:
        thread = db_obj.get_thread(str(thread_id))
    except Exception:
        return ''
    if not isinstance(thread, dict):
        return ''
    parent_engine = str(thread.get('preferred_engine') or '').strip()
    if not parent_engine or parent_engine != engine:
        return ''
    choice = str(thread.get('preferred_exit') or '').strip()
    if not choice or choice == 'auto':
        return ''
    resolved = resolve_effective_exit_id(choice, parent_engine)
    return resolved if resolved and resolved != 'auto' else ''


def _resolve_subagent_exit(db_obj, engine: str, gateway, local_provider, thread_id: str) -> str:
    """严格按本机直连、渠道出口、账号固定出口、临时出口、引擎默认顺序解析。"""
    provider = gateway or local_provider
    if provider:
        # 本机网关直连必须高于渠道配置出口；远程渠道再优先于账号固定出口与临时出口。
        if gb.local_gateway(db_obj, engine, provider):
            return _default_direct_exit()
        return gb.resolve_exit_detail(db_obj, engine, 'auto', provider=provider)['exit_id']
    if db_obj is not None and gb.local_gateway(db_obj, engine, None):
        return _default_direct_exit()
    # 所有原生引擎统一优先消费账号固定出口，再继承父会话临时出口。
    fixed_exit = gb.resolve_account_fixed_exit(db_obj, engine)
    if fixed_exit:
        return fixed_exit
    inherited = _parent_explicit_exit(db_obj, thread_id, engine)
    if inherited:
        return inherited
    return resolve_effective_exit_id('auto', engine)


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
    if is_workbuddy_engine(eng) and mod:
        spec = ENGINE_SPECS.get(eng) or ENGINE_SPECS.get('workbuddy') or {}
        binary = spec.get('binary') or ''
        try:
            acct = str(account or '').strip() or (ea.active(db, eng) if db is not None else ea.DEFAULT)
            home = ea.home(eng, acct, ea._default_home(eng))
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
    if re.search(r'(?:^|\s)@sub:\S+|\b(?:crewdeck|tailai)-subagent\b', str(prompt_text or ''), re.IGNORECASE):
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
                                   review_rounds=None, task_kind='implement', strict=False, thread_id='',
                                   ignore_global_account_lock: bool = False) -> dict:
    with _settings_db(db) as settings:
        base = resolve_default_subagent_config(settings, harness=harness, model=model, effort=effort,
                                              timeout=timeout, review_rounds=review_rounds, strict=strict,
                                              account=account, thread_id=thread_id,
                                              ignore_global_account_lock=ignore_global_account_lock)
        ignored_account = _is_ignored_cross_engine_account(
            settings, harness, base['harness'], base['model'], account)
        effective_account = '' if ignored_account else account
        explicit = any(value.strip() for value in (harness, model, effort, effective_account))
        used_thread_override = False
        if not explicit and not harness.strip():
            raw_override = _resolve_thread_subagent_override(settings, thread_id)
            if raw_override:
                try:
                    resolve_harness_spec(raw_override['harness'], db=settings)
                    used_thread_override = True
                except ValueError:
                    used_thread_override = False
        return _route_subagent_config(settings, base, task_kind, explicit,
                                      thread_override=used_thread_override)


def _route_subagent_config(db, base, task_kind, explicit, *, thread_override: bool = False):
    # 只有一个主力子代理：额度耗尽仅允许同渠道内切号，严禁按任务类型或配额阈值跨渠道改派。
    if explicit:
        reason = '显式指定模型参数'
    elif thread_override:
        reason = '会话子代理覆盖'
    else:
        reason = '主力子代理默认路由'
    return dict(base, routing_reason=reason)


def _previous_run(db, run_id):
    if not db:
        return None
    try:
        return db.get_subagent_run(run_id, include_internal=True)
    except TypeError:
        return db.get_subagent_run(run_id)


def inspect_run_output(db, run_id, workspace_dir=None):
    """读取指定运行的完整正文与元信息，供 --full 和无 Diff 的 inspect 使用。"""
    with _settings_db(db) as settings:
        run = settings.get_subagent_run(str(run_id or '').strip()) if settings else None
    if not run or (workspace_dir and Path(run['workspace_dir']).resolve() != Path(workspace_dir).resolve()):
        raise ValueError('当前工作区未找到子代理记录')
    return run


def inspect_run_diff(db, run_id, path='', workspace_dir=None):
    run = inspect_run_output(db, run_id, workspace_dir)
    path = Path(path).as_posix() if path else ''
    items = run.get('file_changes') or []
    if path and not any(item.get('path') == path for item in items):
        raise ValueError('没有该文件的本轮净变更')
    if items:
        if snap_mod:
            return snap_mod.inspect_run_change(items, path, max_chars=sys.maxsize)
        return '\n'.join(item.get('diff_text', '') for item in items if not path or item.get('path') == path)
    return run.get('diff_excerpt') or '本轮没有可查看的差异'


def resolve_subagent_display_info(run_id: str, thread_id: str = '', *, db=None) -> dict:
    """安全解析子代理所属对话标题与前端同款兄弟编号。"""
    result = dict(thread_id=str(thread_id or ''), thread_title='', subagent_index=None)
    run_id = str(run_id or '').strip()
    if not run_id:
        return result
    try:
        with _settings_db(db) as settings:
            if settings is None:
                return result
            try:
                run = settings.get_subagent_run(run_id)
            except Exception:
                run = None
            if isinstance(run, dict):
                result['thread_id'] = str(run.get('thread_id') or result['thread_id'])
            tid = result['thread_id']
            if tid:
                try:
                    thread = settings.get_thread(tid)
                except Exception:
                    thread = None
                if isinstance(thread, dict):
                    result['thread_title'] = str(thread.get('title') or '').strip()
            if isinstance(run, dict) and tid and run.get('message_id'):
                try:
                    runs = settings.list_subagent_runs_for_message(tid, int(run['message_id']))
                except Exception:
                    runs = []
                parent_id = str(run.get('parent_run_id') or '')
                siblings = [item for item in runs if isinstance(item, dict)
                            and str(item.get('parent_run_id') or '') == parent_id]
                for index, item in enumerate(siblings, 1):
                    if str(item.get('id') or '') == run_id:
                        result['subagent_index'] = index
                        break
    except Exception:
        # 归属解析失败只能降级展示，绝不能阻断持锁/排队主链路。
        pass
    return result


def enrich_lock_conflicts(conflicts: list[dict], *, db=None) -> list[dict]:
    """为旧锁或缺少归属的冲突记录实时补齐对话标题、子代理编号与标签。"""
    enriched = []
    try:
        with _settings_db(db) as settings:
            for original in conflicts:
                lock = dict(original)
                thread_title_missing = not str(lock.get('thread_title') or '').strip()
                index = lock.get('subagent_index')
                index_missing = (lock.get('holder_kind') != 'main_turn'
                                 and not (type(index) is int and index > 0))
                info = dict(thread_id='', thread_title='', subagent_index=None)
                if settings is not None and (thread_title_missing or index_missing):
                    info = resolve_subagent_display_info(
                        str(lock.get('run_id') or ''), str(lock.get('thread_id') or ''), db=settings)
                if info.get('thread_id') and not lock.get('thread_id'):
                    lock['thread_id'] = info['thread_id']
                if thread_title_missing:
                    if info.get('thread_title'):
                        lock['thread_title'] = info['thread_title']
                    elif lock.get('title'):
                        lock['thread_title'] = lock['title']
                if index_missing and info.get('subagent_index') is not None:
                    lock['subagent_index'] = info['subagent_index']
                if (thread_title_missing and lock.get('thread_title')) or (
                        index_missing and info.get('subagent_index') is not None) or not lock.get('holder_label'):
                    lock['holder_label'] = snap_mod.format_lock_holder_label(lock)
                enriched.append(lock)
    except Exception:
        return [dict(lock) for lock in conflicts]
    return enriched


def _storage_root(kind, db, workspace_dir):
    return snap_mod.default_storage_root(kind, db, workspace_dir)


def collect_workspace_lock_ignore_run_ids(workspace_dir: str, lock_root=None, *, run_id: str = '',
                                               thread_id: str = '', parent_run_id: str = '', depth: int = 0,
                                               locks: list[dict] | None = None, child_pid: int | None = None,
                                               trust_parent_lock: bool = False) -> set[str]:
    """复用子代理排队时的祖先锁排除规则，供实时冲突查询保持同一口径。"""
    ignored = {str(run_id)} if run_id else set()
    if snap_mod is None:
        return ignored
    if locks is None:
        try:
            locks = snap_mod.inspect_workspace_lock_conflicts(workspace_dir, lock_root)
        except Exception:
            locks = []

    def is_ancestor(pid) -> bool:
        if child_pid is None:
            return snap_mod._is_ancestor_pid(pid)
        return snap_mod._is_ancestor_pid(pid, child_pid=child_pid)

    parent_id = str(parent_run_id or '')
    if depth == 1 and parent_id:
        for lock in locks:
            if (str(lock.get('run_id') or '') == parent_id
                    and (trust_parent_lock or is_ancestor(lock.get('pid')))):
                ignored.add(parent_id)
                break
    tid = str(thread_id or '')
    if tid:
        for lock in locks:
            lock_run_id = str(lock.get('run_id') or '')
            if (lock_run_id and lock.get('holder_kind') == 'main_turn'
                    and str(lock.get('thread_id') or '') == tid
                    and is_ancestor(lock.get('pid'))):
                ignored.add(lock_run_id)
    return ignored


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


def _notify_queue_wait(callback, holders, overlaps, lock_wait):
    if callback is None:
        return
    try:
        signature = inspect.signature(callback)
    except (TypeError, ValueError):
        callback(holders, overlaps, lock_wait)
        return
    try:
        signature.bind(holders, overlaps, lock_wait)
    except TypeError:
        callback(holders, overlaps)
    else:
        callback(holders, overlaps, lock_wait)


async def _queue_workspace_write_lock(stack, workspace_dir, run_id, lock_root, allowed_paths,
                                      timeout_sec, is_cancelled, on_queue, *, ignore_run_ids=None,
                                      lock_wait_sec: float | None = None, db=None, thread_id: str = '',
                                      holder_kind: str = 'subagent', title: str = '',
                                      thread_title: str = '', subagent_index: int | None = None,
                                      bypass_event: asyncio.Event | None = None):
    # 仅当调用方未解析出锁等待预算时才读环境变量兜底；显式参数与数据库偏好不得被陈旧环境变量覆盖。
    # 环境变量兜底保留 0.95 等合法非负浮点短秒数（供单测注入）；非法、非有限或负值文本回落整数夹取（30~300）。
    if lock_wait_sec is None:
        raw_env = get_turn_env('TAILAI_SUBAGENT_LOCK_WAIT_SEC')
        if raw_env is not None and str(raw_env).strip() != '':
            try:
                seconds = float(str(raw_env).strip())
                lock_wait_sec = seconds if math.isfinite(seconds) and seconds >= 0 else clamp_lock_wait_sec(raw_env)
            except (TypeError, ValueError, OverflowError):
                lock_wait_sec = clamp_lock_wait_sec(raw_env)
    try:
        queue_budget = 180.0 if lock_wait_sec is None else float(lock_wait_sec)
    except (ValueError, TypeError, OverflowError) as exc:
        raise ValueError('工作区写锁等待上限必须为非负有限秒数') from exc
    if not math.isfinite(queue_budget) or queue_budget < 0:
        raise ValueError('工作区写锁等待上限必须为非负有限秒数')
    if not thread_title or (holder_kind != 'main_turn' and subagent_index is None):
        display_info = resolve_subagent_display_info(run_id, thread_id, db=db)
        thread_id = str(display_info.get('thread_id') or thread_id or '')
        thread_title = str(display_info.get('thread_title') or thread_title or '')
        if subagent_index is None:
            subagent_index = display_info.get('subagent_index')
        title = str(title or thread_title or '')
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
                conflicts = enrich_lock_conflicts(conflicts, db=db)
                holders, overlaps = snap_mod.format_lock_conflict_summary(conflicts)
                lock_wait = snap_mod.build_lock_wait_payload(conflicts)
                if (queue_budget > 0 and waited < max_alive_budget
                        and all(_is_conflict_holder_actively_running(lock, db, current_run_id=run_id)
                                for lock in conflicts)):
                    effective_budget = min(max_alive_budget, waited + max(queue_budget, 30.0))
                    _notify_queue_wait(on_queue, holders, overlaps, lock_wait)
                    skip_queue_notice = True
                else:
                    raise ValueError(f'等待工作区写锁超时（已等 {int(waited)}s，持锁任务：{holders}）；建议用 --allowed-paths 精确到具体文件')
            else:
                # 前序锁刚好释放：直接向下获锁，不能 continue，否则静止时钟会形成忙循环。
                effective_budget = max(effective_budget, waited + 0.2)
        try:
            stack.enter_context(snap_mod.acquire_workspace_write_lock(
                workspace_dir, run_id, lock_root, allowed_paths=allowed_paths, ignore_run_ids=ignore_run_ids,
                thread_id=str(thread_id or ''), holder_kind=holder_kind, title=title,
                thread_title=thread_title, subagent_index=subagent_index))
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
            conflicts = enrich_lock_conflicts(conflicts, db=db)
            holders, overlaps = snap_mod.format_lock_conflict_summary(conflicts)
            lock_wait = snap_mod.build_lock_wait_payload(conflicts)
            _notify_queue_wait(on_queue, holders, overlaps, lock_wait)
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
_READ_ONLY_TOOL_NAMES = rp.SUBAGENT_READONLY_TOOL_NAMES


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
        if rp.is_readonly_tool_name(name):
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


def _is_readonly_shell_command(command: str) -> bool:
    """委托统一只读策略；子代理事件审核显式允许逐段校验只读管道。"""
    return rp.is_readonly_shell_command(command, allow_readonly_pipe=True)


def _get_usage_broadcaster(callback=None) -> Callable[[dict[str, Any]], Any] | None:
    """从现有进度回调容错解析全局广播；无事件循环或独立 CLI 调用时静默跳过。"""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return None
    pending = [callback]
    seen: set[int] = set()
    # 兼容直接传入绑定方法及 custom_providers 的闭包进度回调，避免新增跨模块注入接口。
    while pending and len(seen) < 12:
        current = pending.pop()
        if current is None or id(current) in seen:
            continue
        seen.add(id(current))
        try:
            for candidate in (current, getattr(current, '__self__', None)):
                broadcaster = getattr(candidate, 'broadcast_global', None)
                if callable(broadcaster):
                    return broadcaster
            closure = getattr(current, '__closure__', None) or ()
            for cell in closure:
                try:
                    pending.append(cell.cell_contents)
                except (ValueError, AttributeError):
                    continue
        except Exception:
            continue
    return None


def _has_self_write_tool_call(tool_events: list[dict]) -> bool:
    """检测本任务是否触发过任何写工具或非只读 shell 写入。"""
    for event in tool_events if isinstance(tool_events, (list, tuple)) else ():
        if not isinstance(event, dict):
            continue
        title = next((str(event.get(key) or '').strip() for key in ('title', 'name', 'tool_name')
                      if str(event.get(key) or '').strip()), '')
        name = re.sub(r'^\s*tool\s*:\s*', '', title, flags=re.I).split(':', 1)[0].strip().lower()
        if rp.is_readonly_tool_name(name):
            continue
        if name in ('bash', 'shell', 'command_execution', 'run_command', 'shell_command', 'terminal'):
            detail = _tool_event_detail(event)
            args = event.get('args')
            if isinstance(args, (dict, str)):
                detail.update(_tool_event_detail({'detail': args}))
            command = next((str(detail.get(key) or '').strip() for key in _TOOL_COMMAND_KEYS
                            if str(detail.get(key) or '').strip()), '')
            if not command and title.lower().startswith('shell:'):
                command = title.split(':', 1)[1].strip()
            if _is_readonly_shell_command(command):
                continue
        return True
    return False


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


class _UpstreamGuard:
    """统一检查本地回合上下文、中止信号与数据库权威状态。"""

    def __init__(self, thread_id: str = '', message_id: int | None = None, run_id: str = '', *,
                 origin_turn_ctx_file: str = '', expected_turn_token: str = '', db=None):
        self.origin_turn_ctx_file = str(
            origin_turn_ctx_file or os.environ.get(TURN_CTX_FILE_ENV) or _CLI_TURN_CTX_FILE or ''
        ).strip()
        payload = _read_turn_context_payload(self.origin_turn_ctx_file) if self.origin_turn_ctx_file else None
        payload = payload or {}
        self.thread_id = str(thread_id or '').strip()
        if message_id is None:
            raw_message_id = payload.get('TAILAI_MESSAGE_ID') or get_turn_env('TAILAI_MESSAGE_ID', '')
            try:
                message_id = int(raw_message_id or 0)
            except (TypeError, ValueError):
                message_id = 0
        try:
            self.message_id = int(message_id or 0)
        except (TypeError, ValueError):
            self.message_id = 0
        self.run_id = str(run_id or '').strip()
        # 建记录前只检查消息；成功落库后才允许数据库检查真实 run 的存在与终态。
        self.record_persisted = False
        self.expected_turn_token = str(
            expected_turn_token or payload.get('TAILAI_TURN_TOKEN') or os.environ.get('TAILAI_TURN_TOKEN') or ''
        ).strip()
        self.db = db

    def mark_recorded(self) -> None:
        """标记运行记录已成功创建，后续 DB 检查纳入真实 run_id。"""
        self.record_persisted = True

    def _check_turn_context(self) -> tuple[bool, str]:
        if not self.origin_turn_ctx_file:
            return False, ''
        try:
            payload = json.loads(Path(self.origin_turn_ctx_file).read_text(encoding='utf-8'))
        except FileNotFoundError:
            return True, '上游回合上下文已关闭'
        except (OSError, ValueError, RecursionError):
            # 原子替换或短时读取竞态不应误杀仍在运行的上游回合。
            return False, ''
        if not isinstance(payload, dict):
            return False, ''
        if str(payload.get('TAILAI_TURN_ENDED') or '') == '1':
            return True, '上游回合已结束'
        current_message_id = str(payload.get('TAILAI_MESSAGE_ID') or '').strip()
        if current_message_id and current_message_id != str(self.message_id):
            return True, '上游连接已切换至新回合'
        current_turn_token = str(payload.get('TAILAI_TURN_TOKEN') or '').strip()
        if (self.expected_turn_token and current_turn_token
                and current_turn_token != self.expected_turn_token):
            return True, '上游回合令牌已变更'
        return False, ''

    def _check_signal(self, db) -> tuple[bool, str]:
        if not self.run_id:
            return False, ''
        payload = read_subagent_signal(self.run_id, db=db)
        if payload and payload.get('abort_turn'):
            reason = str(payload.get('abort_reason') or payload.get('stop_note') or '收到上游中止信号')
            return True, reason
        return False, ''

    def _check_db(self, db) -> tuple[bool, str]:
        # 调用方未显式提供数据库时保持隔离，绝不连接默认生产库误杀独立测试或手动运行。
        if db is None:
            return False, ''
        check_run_id = self.run_id if self.record_persisted else ''
        checker = getattr(db, 'is_subagent_upstream_ended', None)
        if callable(checker):
            try:
                outcome = checker(self.thread_id, self.message_id, check_run_id)
            except Exception:
                outcome = None
            if isinstance(outcome, tuple) and outcome:
                if not outcome[0]:
                    return False, ''
                reason_code = str(outcome[1] if len(outcome) > 1 and outcome[1] else '上游回合已结束')
                return True, reason_code
            if outcome:
                return True, '上游回合已结束'

        conn = None
        owned_conn = False
        try:
            reader = getattr(db, '_reader', None)
            if callable(reader):
                conn = reader()
            else:
                db_path = getattr(db, 'db_path', None)
                if db_path is not None:
                    # 只读 URI 避免老版本数据库对象在检查过程中意外创建或修改库文件。
                    conn = sqlite3.connect(Path(db_path).resolve().as_uri() + '?mode=ro', uri=True, timeout=2.0)
                    conn.row_factory = sqlite3.Row
                    owned_conn = True
            if conn is None:
                return False, ''
            try:
                row = conn.execute('SELECT status FROM messages WHERE thread_id=? AND id=?',
                                   (self.thread_id, self.message_id)).fetchone()
                if row is None:
                    return True, '上游消息已删除'
                status = str((row[0] if not isinstance(row, dict) else row.get('status')) or '').strip().lower()
                if status in {'done', 'error', 'cancelled', 'interrupted', 'failed'}:
                    return True, '上游消息已结束'
            except Exception:
                pass
            if self.record_persisted and self.run_id:
                try:
                    row = conn.execute('SELECT status FROM subagent_runs WHERE id=?', (self.run_id,)).fetchone()
                    if row is None:
                        return True, 'run_deleted'
                    status = str((row[0] if not isinstance(row, dict) else row.get('status')) or '').strip().lower()
                    if status in {'cancelled', 'interrupted'}:
                        return True, '子代理运行已被中断'
                except Exception:
                    pass
        except Exception:
            pass
        finally:
            if owned_conn and conn is not None:
                with contextlib.suppress(Exception):
                    conn.close()
        return False, ''

    def check(self, db=None) -> tuple[bool, str]:
        """返回 (是否结束, 原因)；独立 CLI 或手动调用不设上游身份时直接放行。"""
        if not self.thread_id or self.message_id <= 0:
            return False, ''
        ended, reason = self._check_turn_context()
        if ended:
            return ended, reason
        store = db if db is not None else self.db
        ended, reason = self._check_signal(store)
        if ended:
            return ended, reason
        return self._check_db(store)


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


def _diff_verify_residue(before_snap, after_snap) -> dict:
    """比对客观验收命令执行前后的工作区快照，检出验后新增文件（残留检测）。

    返回 {'added': 排序后截取前 30 项的新增相对路径, 'clean': 是否无残留,
    'skipped': 是否因快照缺失/异常而降级}；任一快照缺失、结构不完整或比对异常时
    一律降级为 clean=True/skipped=True 放行，绝不阻断验收主流程。
    """
    if (not isinstance(before_snap, dict) or not isinstance(after_snap, dict)
            or not isinstance(before_snap.get('files'), dict)
            or not isinstance(after_snap.get('files'), dict)):
        # 快照缺失（含 _snapshot_workspace 采集失败返回的空 dict）或标记不完整：优雅降级放行。
        return {'added': [], 'clean': True, 'skipped': True}
    try:
        from . import subagent_snapshot  # 局部导入复用统一跳过目录名单，与执行器快照边界保持一致
        skip_dir = subagent_snapshot._is_skip_dir
        added = []
        for path in sorted(set(after_snap['files']) - set(before_snap['files'])):
            # 父级目录命中缓存/跳过名单（如 __pycache__、.venv、node_modules）的新增路径不计入残留。
            if any(skip_dir(part) for part in Path(path).parts[:-1]):
                continue
            added.append(path)
        return {'added': added[:30], 'clean': len(added) == 0, 'skipped': False}
    except Exception:
        return {'added': [], 'clean': True, 'skipped': True}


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
                logged = bool(gb.binding(db, engine)) or cli.get_glm_config(db)['has_key']
            elif engine == 'kimi':
                info = cli.inspect_kimi_local_auth(home, db)
                logged = bool(gb.binding(db, engine)) or info['logged_in']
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
    with contextlib.suppress(ProcessLookupError):
        os.killpg(proc.pid, signal.SIGTERM)
        await asyncio.sleep(.25)
        os.killpg(proc.pid, signal.SIGKILL)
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


async def _apply_subagent_exit_env(env: dict[str, str], *, exit_id: str, direct_exit: str,
        gateway=None, local_provider=None, exit_router: LocalExitProxyRouter | None = None) -> dict[str, str]:
    """按已解析出口注入子代理环境；非直连必须先通过出口预检。"""
    if exit_id != direct_exit:
        if exit_router is not None:
            probe = await asyncio.wait_for(exit_router.before_turn(exit_id), 15)
            if not probe.get('ok'):
                raise ValueError('指定出口不可用，已阻断子任务')
            return exit_router.build_cli_env(env, exit_id, pty_mode=False)
        router = LocalExitProxyRouter()
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(router.host, router.port), 2)
            writer.close()
            await writer.wait_closed()
        except (TimeoutError, OSError) as exc:
            raise ValueError('本地防裸连网关未监听，已阻断子任务') from exc
        return router.build_cli_env(env, exit_id, pty_mode=False)
    # 仅明确直连允许 HTTPS 连接复用；优化失败仍按真实直连清理代理。
    if keepalive_mod is not None and (gateway or local_provider):
        try:
            return await keepalive_mod.rewrite_env_for_keepalive(env)
        except Exception:
            pass
    for key in ('http_proxy', 'https_proxy', 'all_proxy'):
        env.pop(key, None)
        env.pop(key.upper(), None)
    return env


async def _run_harness_subagent_once(harness: str, task: str, workspace_dir: str, permission_mode: str = 'auto',
        model: str = '', effort: str = '', timeout_sec: float = float(SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout']), db: HubDatabase | None = None,
        exit_router: LocalExitProxyRouter | None = None, on_progress: Callable[[dict[str, Any]], None] | None = None,
        is_cancelled: Callable[[], bool] | None = None, subagent_depth: int | None = None,
        thread_id: str = '', message_id: int | None = None, parent_run_id: str = '', run_id: str = '', *,
        resume_run_id: str = '', task_kind: str = 'implement', allowed_paths: list[str] | str | None = None,
        read_only: bool = False, routing_reason: str = '', account: str = '',
        lock_wait_sec: float | None = None, delegate_max_parallel: int | None = None,
        account_max_concurrency: int | None = None,
        # 显式账号标记：None 表示由本函数按 account 是否为空自行推断，_main() 可显式覆盖
        explicit_account: bool | None = None,
        # 显式跳过全局锁定账号表：供 CLI 在会话 subagent_override.account_locked=False 时透传
        ignore_global_account_lock: bool = False, handoff: str = '',
        # continuation 保留兼容；verify_rework 表示子代理侧验收未通过后的原地整改，不占主审打回轮次但允许升档
        continuation: bool = False, verify_rework: bool = False,
        step_timeout_sec: float | None = None, idle_timeout_sec: float | None = None,
        # 无实质推进提醒预算与最多次数：默认按单步超时推导，显式传参便于低耗时单测覆盖。
        nudge_timeout_sec: float | None = None, max_stall_nudges: int | None = None,
        origin_turn_ctx_file: str = '', expected_turn_token: str = '',
        # 隔离并行写与冲突裁决配置：全链路透传，off 时退回原有排队写锁逻辑。
        isolation_mode: str = '', conflict_policy: str = '',
        defer_merge: bool = False, sandbox_run_id: str = '',
        verify_cmds: list[str] | tuple[str, ...] | str | None = None) -> dict[str, Any]:
    try:
        depth = subagent_depth if subagent_depth is not None else int(get_turn_env('TAILAI_SUBAGENT_DEPTH') or '0')
    except ValueError:
        depth = 2
    if depth not in (0, 1):
        return {'ok': False, 'error': '已达子代理最大嵌套深度 (2)，禁止继续递归调用子代理'}
    run_id = run_id or f'sa_{uuid.uuid4().hex[:12]}'
    task_kind = str(task_kind).strip().lower()
    # merge_arbiter 为内部独立裁决任务类型，必须保留用于关闭隔离与递归保护。
    if task_kind not in _TASK_KINDS and task_kind != 'merge_arbiter':
        task_kind = 'implement'
    resume_run_id = resume_run_id.strip()
    # 未显式传入时按 account 是否非空推断，保持直接调用（如 account='default'）的向后兼容
    explicit_account = bool(account.strip()) if explicit_account is None else bool(explicit_account)
    resolved_isolation_mode = DEFAULT_ISOLATION_MODE
    resolved_conflict_policy = DEFAULT_CONFLICT_POLICY
    resolved_policy: dict[str, Any] = {}
    resume_account_locked = False
    prev_session_id, prior_context = '', []
    root_run_id, round_index = run_id, 1
    try:
        with _settings_db(db) as settings:
            prefs = settings.get_setting('ui_prefs') or {} if settings else {}
            # 结合当前工作区解析项目级隔离与融合策略（显式参数 > 项目文件 > DB 覆盖 > ui_prefs > 默认）。
            resolved_isolation_mode = resolve_isolation_mode(
                settings, isolation_mode, workspace_dir=workspace_dir)
            resolved_conflict_policy = resolve_conflict_policy(
                settings, conflict_policy, workspace_dir=workspace_dir)
            try:
                resolved_policy = resolve_workspace_merge_policy(
                    workspace_dir, db=settings,
                    explicit_isolation_mode=(isolation_mode if str(isolation_mode or '').strip() else None),
                    explicit_conflict_policy=(conflict_policy if str(conflict_policy or '').strip() else None))
            except Exception:
                resolved_policy = {}
            resolved_policy = dict(resolved_policy or {})
            resolved_policy['isolation_mode'] = resolved_isolation_mode
            resolved_policy['conflict_policy'] = resolved_conflict_policy
            if lock_wait_sec is None:
                # 锁等待预算：仅当数据库 ui_prefs 显式设置 subagent_lock_wait_sec 时才按库值夹取赋值；
                # 未设置时保持 None 交给 _queue_workspace_write_lock 读环境变量兜底（保留 0.95 等浮点短秒数），
                # 环境变量亦为空时由其回落默认 180 秒。
                pref_wait = prefs.get('subagent_lock_wait_sec')
                if pref_wait is not None and (not isinstance(pref_wait, str) or str(pref_wait).strip()):
                    lock_wait_sec = clamp_lock_wait_sec(pref_wait)
            if step_timeout_sec is None:
                step_timeout_sec = idle_timeout_sec
            if step_timeout_sec is None:
                if bool(prefs):
                    # 数据库已初始化非空 ui_prefs：未单独配置的运行参数跟随出厂默认，不再回落陈旧环境变量。
                    step_timeout_sec = clamp_runtime_value('subagent_step_timeout', prefs.get('subagent_step_timeout'))
                else:
                    # 单步超时按「显式 > 数据库实时偏好 > 环境变量兜底 > 出厂默认」解析（空白临时库保留 env 兜底兼容单测）。
                    step_timeout_sec = clamp_runtime_value(
                        'subagent_step_timeout',
                        _resolve_pref_then_env(prefs.get('subagent_step_timeout'), 'TAILAI_SUBAGENT_STEP_TIMEOUT'),
                    )
            delegate_max_parallel = resolve_delegate_max_parallel(settings, delegate_max_parallel)
            if bool(prefs):
                # 打回轮次同口径：已初始化 ui_prefs 时按「库偏好 > 出厂默认」解析，不吃环境变量。
                max_rounds = clamp_review_rounds(prefs.get('delegate_review_rounds')
                                                 or SUBAGENT_RUNTIME_DEFAULTS['delegate_review_rounds']) + 1
            else:
                # 打回轮次按「数据库实时偏好 > 环境变量兜底 > 出厂默认」解析。
                max_rounds = clamp_review_rounds(_resolve_pref_then_env(
                    prefs.get('delegate_review_rounds'), 'TAILAI_DELEGATE_REVIEW_ROUNDS')
                    or SUBAGENT_RUNTIME_DEFAULTS['delegate_review_rounds']) + 1
            # 无实质推进提醒预算：默认 max(240, 单步超时×1.5) 秒、最多提醒 2 次。
            nudge_budget = (float(nudge_timeout_sec) if nudge_timeout_sec is not None
                            else resolve_nudge_timeout_sec(step_timeout_sec))
            max_nudges = SUBAGENT_MAX_STALL_NUDGES if max_stall_nudges is None else max(0, int(max_stall_nudges))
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
                if _is_ignored_cross_engine_account(settings, harness, engine, model, account):
                    # 续跑未指定引擎时，忽略上轮可能携带的旧跨引擎账号，回落本引擎锁定号或历史账号。
                    account = ''
                    explicit_account = False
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
                routed = resolve_routed_subagent_config(
                    settings, harness=harness, model=model, effort=effort,
                    account=account, task_kind=task_kind, strict=True,
                    thread_id=thread_id,
                    ignore_global_account_lock=ignore_global_account_lock)
                engine, model, effort = routed['harness'], routed['model'], routed['effort']
                if _is_ignored_cross_engine_account(settings, harness, engine, model, account):
                    # 直接 Python 调用与 CLI 共用语义：陈旧跨引擎账号不得形成显式账号锁。
                    explicit_account = False
                account = routed.get('account', '')
                routing_reason = routing_reason or routed['routing_reason']
            account = account.strip()
            # 子代理账号锁定：未显式指定账号时，锁定账号优先于历史 prefs 中的旧账号。
            # 若未显式传引擎与账号且命中会话 subagent_override：
            # - account_locked=False 时跳过全局锁定账号表（CLI 预解析后亦通过 ignore_global_account_lock 保持该语义）；
            # - account_locked=True 且账号非空时锁定该账号，禁止被全局锁定覆盖或自动切号。
            override = (
                _resolve_thread_subagent_override(settings, thread_id)
                if (not resume_run_id and not harness.strip() and not explicit_account)
                else {}
            )
            override_auto_account = bool(ignore_global_account_lock) or (
                bool(override) and override.get('account_locked') is False
            )
            override_locked_account = (
                override['account']
                if (override and override.get('account_locked') is True and override.get('account'))
                else ''
            )
            locked_account = ''
            if not explicit_account and not override_auto_account and engine in ALIASES:
                if override_locked_account:
                    locked_account = override_locked_account
                else:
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
    # 隔离模式下父任务不持写锁，子任务通过环境变量继承父任务白名单边界。
    inherited_parent_paths: list[str] = []
    inherited_raw = str(get_turn_env('TAILAI_PARENT_ALLOWED_PATHS') or '').strip()
    if depth == 1 and parent_run_id and inherited_raw:
        try:
            parsed_inherited = json.loads(inherited_raw)
        except (ValueError, TypeError, RecursionError):
            parsed_inherited = None
        if isinstance(parsed_inherited, list) and all(isinstance(item, str) for item in parsed_inherited):
            try:
                if snap_mod:
                    inherited_parent_paths = snap_mod.normalize_allowed_paths(workspace_dir, parsed_inherited)
                else:
                    root = Path(workspace_dir).resolve()
                    inherited_parent_paths = [
                        str((root / item.strip()).resolve().relative_to(root))
                        for item in parsed_inherited if item.strip()
                    ]
            except (ValueError, TypeError):
                inherited_parent_paths = []
            if inherited_parent_paths:
                if not allowed_list:
                    allowed_list = list(inherited_parent_paths)
                elif not all(
                        (snap_mod.is_path_allowed(path, inherited_parent_paths) if snap_mod else
                         any(path == base or path.startswith(base.rstrip('/') + '/') for base in inherited_parent_paths))
                        for path in allowed_list):
                    return {'ok': False, 'error': '子任务白名单超出父任务的允许修改路径'}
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
    started_wall = time.time()
    exec_started = None
    waited = 0.0
    base_routing_reason = routing_reason
    owned = proc = None
    lock_stack = contextlib.ExitStack()
    lock_root = None
    ignore_run_ids = set()
    before = {}
    # 隔离沙箱与融合状态：用于提示词、环境变量、进度落库与最终回传摘要。
    sandbox_ctx = None
    sandbox_key = ''
    isolation_fallback_reason = ''
    isolation_meta: dict[str, Any] = {}
    merge_info: dict[str, Any] = {}
    merge_result: dict[str, Any] | None = None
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
    last_persist_sig: tuple[Any, ...] | None = None
    last_progress_state_sig: tuple[Any, ...] | None = None
    last_notified_sig: tuple[Any, ...] | None = None
    last_usage_broadcast_sig: tuple[Any, ...] | None = None
    # 按当前 run 实例缓存账号元数据查询结果，避免每次 persist() 重复查库。
    run_account_meta_cache: dict[tuple[Any, ...], tuple[str, str]] = {}

    def _cached_run_account_meta(db_obj) -> tuple[str, str]:
        if isinstance(gateway, dict):
            gateway_key = (gateway.get('id'), gateway.get('name'))
        else:
            gateway_key = id(gateway) if gateway is not None else None
        cache_key = (id(db_obj), engine, account, gateway_key)
        cached = run_account_meta_cache.get(cache_key)
        if cached is None:
            cached = _resolve_run_account_meta(db_obj, engine, account, gateway)
            run_account_meta_cache[cache_key] = cached
        return cached

    def _acc_progress_signature() -> tuple[Any, ...]:
        # 汇总正文、思考、工具、错误与用量签名，供 progress() 跳过完全一致的无意义重写。
        usage_sig = (len(acc.api_steps), acc.input_tokens, acc.cached_tokens, acc.output_tokens,
                     acc.reasoning_tokens, acc.cost_usd)
        return (id(acc), acc.content, acc.thinking, cli._tools_signature(acc.tool_events),
                len(acc.errors), usage_sig)

    def _acc_progress_state_sig() -> tuple[Any, ...]:
        tool_state = tuple((item.get('id'), item.get('status')) for item in acc.tool_events)
        return (id(acc), tool_state, len(acc.errors))
    # 切号轨迹、已尝试账号与原始请求模型：网关账号会改写 cli 模型，切号匹配须用原模型。
    account_switches: list[dict[str, Any]] = []
    # 切号分段封账：每段记录旧账号在切换前的实际消耗，重建累加器后继续累加保留。
    account_usage_segments: list[dict[str, Any]] = []
    segment_started_at = time.time()

    def _seal_account_usage_segment(prev_acct: str, prev_lbl: str) -> None:
        """切号重置累加器前封账旧账号本段消耗，零消耗不写空段。"""
        nonlocal segment_started_at
        now = time.time()
        if prev_acct:
            seg_model = model or getattr(acc, 'detected_model', '') or getattr(acc, 'model', '')
            values = _usage_segment_values(
                acc, seg_model, user_prompt=task, final_prompt=prompt)
            if any(values[key] > 0 for key in _USAGE_SEGMENT_FIELDS):
                account_usage_segments.append({
                    'account_id': prev_acct,
                    'account_label': prev_lbl,
                    'model': seg_model,
                    'input_tokens': int(values['input_tokens']),
                    'cached_tokens': int(values['cached_tokens']),
                    'output_tokens': int(values['output_tokens']),
                    'reasoning_tokens': int(values['reasoning_tokens']),
                    'cost_usd': float(values['cost_usd']),
                    'started_at': float(segment_started_at),
                    'ended_at': float(now),
                })
        segment_started_at = now
    # 全渠道账号耗尽强停机信号：置位后由 persist() 落库并在最终报告回显，交由用户决定是否切换渠道。
    all_accounts_exhausted = False
    # 发前最低积分水线硬拦截标记：命中后零 CLI 启动并显式落库停机信号，供外层验收循环立即终止。
    preblock_blocked = False
    # 跨进程账号并发槽位租约与瞬时 429 短退避计数：主 try/finally 保证任何退出路径都释放租约。
    slot_lease = None
    rate_limit_wait_retries = 0
    account_slot_metrics: dict[str, Any] = {}
    tried_accounts: set[str] = set()
    requested_model = model
    # WB国际免费模型降级轨迹：同一子任务最多从免费模型降级到付费 -sg 模型一次。
    model_fallbacks: list[dict[str, Any]] = []
    usage_broadcaster = _get_usage_broadcaster(on_progress)
    live_usage_sink: ThrottledLiveUsageSink | None = None

    def _live_usage_payload() -> dict[str, Any]:
        seg_totals = _sum_usage_segments(account_usage_segments)
        return {
            'input_tokens': int(acc.input_tokens + seg_totals['input_tokens']),
            'cached_tokens': int(acc.cached_tokens + seg_totals['cached_tokens']),
            'output_tokens': int(acc.output_tokens + seg_totals['output_tokens']),
            'reasoning_tokens': int(acc.reasoning_tokens + seg_totals['reasoning_tokens']),
            'cost_usd': round(float(acc.cost_usd + seg_totals['cost_usd']), 6),
            'model': model or getattr(acc, 'detected_model', '') or getattr(acc, 'model', ''),
        }

    def _ensure_live_usage_sink() -> ThrottledLiveUsageSink | None:
        nonlocal live_usage_sink
        if live_usage_sink is not None:
            return live_usage_sink
        target_db = store if (store is not None and not getattr(store, 'read_only', False)) else (
            db if (db is not None and not getattr(db, 'read_only', False)) else None)
        if target_db is None or not run_id:
            return None
        try:
            live_usage_sink = ThrottledLiveUsageSink.for_subagent_run(
                target_db, run_id, broadcast_fn=usage_broadcaster, interval_sec=1.0)
        except Exception:
            live_usage_sink = None
        return live_usage_sink

    def record_live_usage() -> None:
        sink = _ensure_live_usage_sink()
        if sink is None:
            return
        with contextlib.suppress(Exception):
            sink.record(_live_usage_payload())

    def broadcast_usage_update(is_finished=False):
        """子代理用量写入数据库后广播 usage_updated；无真实用量或签名未变时静默跳过。"""
        nonlocal last_usage_broadcast_sig
        seg_totals = _sum_usage_segments(account_usage_segments)
        usage_counts = (acc.input_tokens + seg_totals['input_tokens'],
                        acc.cached_tokens + seg_totals['cached_tokens'],
                        acc.output_tokens + seg_totals['output_tokens'],
                        acc.reasoning_tokens + seg_totals['reasoning_tokens'],
                        round(acc.cost_usd + seg_totals['cost_usd'], 6))
        if not any(usage_counts):
            return
        sig = (*usage_counts, bool(is_finished))
        if sig == last_usage_broadcast_sig:
            return
        last_usage_broadcast_sig = sig
        if callable(usage_broadcaster):
            try:
                usage_broadcaster({'type': 'usage_updated'})
            except Exception:
                pass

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
    # 无实质推进看门狗（尺子 B）状态：纯思考增量与 stderr 不计入实质进展，仅签名变化时刷新计时。
    last_substantive_at = time.monotonic()
    last_substantive_sig = None
    stall_nudge_count = 0
    stall_nudge_triggered = False
    stall_nudge_kind = ''
    stall_nudge_tool = ''
    # nudge 提醒后的原会话续跑状态：启动即异常失败且无新进展时，回退中途续跑提示重试一次（防死循环）。
    nudge_resume_session = False
    nudge_resume_retried = False
    nudge_resume_tools = nudge_resume_len = 0
    hard_timed_out = False
    step_timed_out = False
    idle_stalled = False
    # 上游结束、数据库拒绝或运行记录被外部中断都汇入同一取消标志。
    upstream_cancelled = False
    upstream_reason = ''
    upstream_terminal_status = 'cancelled'
    db_rejected = False
    # 仅调用方显式传入的数据库参与权威检查；内部自管只写库不能把隔离调用误判为孤儿。
    guard_db = db
    upstream_guard = _UpstreamGuard(
        thread_id, message_id, run_id, origin_turn_ctx_file=origin_turn_ctx_file,
        expected_turn_token=expected_turn_token, db=guard_db,
    )

    def mark_upstream_cancelled(reason: str = '', *, terminal_status: str = 'cancelled') -> None:
        nonlocal upstream_cancelled, upstream_reason, upstream_terminal_status, error
        upstream_cancelled = True
        if not upstream_reason:
            upstream_reason = str(reason or '上游回合已结束').strip()
        upstream_terminal_status = terminal_status if terminal_status in ('cancelled', 'interrupted') else 'cancelled'
        error = '子任务已取消'

    def execution_cancelled() -> bool:
        return upstream_cancelled or bool(is_cancelled and is_cancelled())

    def has_pending_interactive_question() -> bool:
        """子代理存在等待用户回答的冒泡提问挂起态时，不得把等待误判为无实质推进。"""
        if not thread_id:
            return False
        try:
            records = subagent_questions.list_pending_subagent_questions(str(thread_id))
        except Exception:
            return False
        return any(str(record.get('run_id') or '') == str(run_id) for record in records)

    def begin_record():
        nonlocal store, owns_store, recorded, db_rejected
        try:
            owns_store = db is None or getattr(db, 'read_only', False)
            store = HubDatabase(getattr(db, 'db_path', DB_PATH), read_only=False) if owns_store else db
            common = dict(thread_id=thread_id, message_id=message_id, parent_run_id=parent_run_id,
                depth=depth + 1, harness=engine, harness_name=name, model=model, effort=effort, permission_mode=mode,
                exit_id=exit_id, workspace_dir=workspace_dir, task=task)
            # 建记录即带上运行进程标识与当前生效账号，卡片头部与详情抽屉首屏无需等待首次 persist 刷新。
            metrics = _current_runner_identity()
            acct_id, acct_label = _cached_run_account_meta(store or db)
            if acct_id:
                metrics['account_id'] = acct_id
            if acct_label:
                metrics['account_label'] = acct_label
            extra = dict(root_run_id=root_run_id, resumed_from_run_id=resume_run_id,
                round_index=round_index, max_rounds=max_rounds, task_kind=task_kind, allowed_paths=allowed_list,
                routing_reason=routing_reason)
            if metrics:
                extra['stage_metrics'] = metrics
            create_attempts = []
            if guard_db is not None:
                # 新版数据库在写锁内复核上游，关闭检查与建记录之间的竞态。
                create_attempts.append(dict(common, **extra, require_active_parent=True))
            create_attempts.extend((dict(common, **extra), dict(common)))
            for create_kwargs in create_attempts:
                try:
                    row = store.create_subagent_run(run_id, **create_kwargs)
                    break
                except TypeError:
                    # 按主审约定逐级兼容旧签名：严格参数 -> 扩展参数 -> 仅公共参数。
                    continue
            else:
                return False
        except Exception:
            return False
        if row is None:
            db_rejected = True
            mark_upstream_cancelled('数据库已拒绝创建子代理记录，上游回合可能已结束')
            return False
        recorded = True
        upstream_guard.mark_recorded()
        return True

    def persist(*, extra=None, is_finished=False, **fields):
        nonlocal last_persist_sig, last_progress_state_sig
        if recorded:
            with contextlib.suppress(Exception):
                effective_model = model or getattr(acc, 'detected_model', '')
                if effective_model:
                    fields['model'] = effective_model
                fields.update(thinking=acc.thinking, tool_events=acc.tool_events, content=acc.content,
                              tool_count=len(acc.tool_events), duration_ms=int((time.monotonic()-start)*1000))
                # 记录始终以当前真实生效出口落库，切号/继承父会话后避免保留初始默认值。
                fields.setdefault('exit_id', exit_id)
                # 已封账段非空时即使当前累加器刚重置也要落库，避免顶层用量归零。
                has_current = bool(acc.api_steps or acc.input_tokens or acc.output_tokens or acc.cost_usd
                                   or acc.content or acc.thinking or acc.tool_events)
                used = has_current or bool(account_usage_segments)
                if used or gateway or local_provider:
                    # 仅当前累加器确有内容时才用提示词估算 token，避免切号瞬间把旧段之外再估一份。
                    stage = acc.build_telemetry(model=effective_model, user_prompt=task if has_current else '',
                        final_prompt=prompt if has_current else '',
                        duration_ms=fields['duration_ms'],
                        finished=is_finished)
                    stage['executor'] = executor
                    # 顶层与 stage_metrics 均落「历史已封账段 + 当前累加器实时值」，并保留分段明细。
                    _apply_usage_segments(stage, account_usage_segments)
                    fields.update(stage_metrics=stage, **{key: stage[key] for key in
                        ('input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd')})
                # 遥测会重建 stage_metrics，随后补回运行标识，确保多次 persist 不会丢失。
                fields.setdefault('stage_metrics', {}).update(_current_runner_identity())
                if account_slot_metrics:
                    # 账号均衡/排队指标同样在遥测重建后补回，供前端与日志展示。
                    fields.setdefault('stage_metrics', {}).update(account_slot_metrics)
                # 每次落库都刷新当前生效账号，切号后自动覆盖为新账号；不改动网关/本地渠道的计费字段。
                acct_id, acct_label = _cached_run_account_meta(store or db)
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
                if model_fallbacks:
                    # 免费模型降级轨迹随阶段指标落库，供排障与主审了解实际执行模型。
                    fields.setdefault('stage_metrics', {})['model_fallbacks'] = list(model_fallbacks)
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
                if preblock_blocked:
                    # 发前积分水线硬拦截：无论是否全渠道耗尽都显式落库标记，便于前端与主审识别停机原因。
                    fields.setdefault('stage_metrics', {})['all_accounts_exhausted'] = bool(all_accounts_exhausted)
                    fields.setdefault('stage_metrics', {})['min_credits_preblocked'] = True
                effort_adj = getattr(acc, 'effort_adjustment', None)
                if isinstance(effort_adj, dict) and effort_adj:
                    fields.setdefault('stage_metrics', {})['effort_adjustment'] = dict(effort_adj)
                if isolation_meta:
                    # 隔离运行状态与融合摘要随每次落库同步，供前端区分隔离/已融合/待裁决。
                    fields.setdefault('stage_metrics', {})['isolation'] = dict(isolation_meta)
                if merge_info:
                    fields.setdefault('stage_metrics', {})['merge'] = dict(merge_info)
                def inspect_update(row):
                    if row is None:
                        if guard_db is None:
                            # 隔离调用可能使用虚构上游；内部库仅拒绝心跳时不以生产 DB 状态误杀。
                            with contextlib.suppress(Exception):
                                current = store.get_subagent_run(run_id)
                                current_status = str((current or {}).get('status') or '').strip().lower()
                                if current_status == 'running':
                                    return
                        mark_upstream_cancelled('数据库已拒绝更新子代理记录，上游回合可能已结束')
                        return
                    status = str((row.get('status') if isinstance(row, dict) else getattr(row, 'status', '')) or '').strip().lower()
                    if status in ('cancelled', 'interrupted'):
                        mark_upstream_cancelled('子代理运行已被外部中断', terminal_status=status)

                if extra:
                    try:
                        inspect_update(store.update_subagent_run(run_id, **fields, **extra))
                        last_persist_sig = _acc_progress_signature()
                        last_progress_state_sig = _acc_progress_state_sig()
                        broadcast_usage_update(is_finished)
                        return
                    except TypeError:
                        pass
                inspect_update(store.update_subagent_run(run_id, **fields))
                broadcast_usage_update(is_finished)
            # 记录最近一次实际落盘的内容与状态签名，供 progress() 跳过完全一致的重复重写。
            last_persist_sig = _acc_progress_signature()
            last_progress_state_sig = _acc_progress_state_sig()

    def _mark_cancelled_fast():
        # 取消后先单独落终态，不等待进程组回收或工作区快照，避免强杀后状态滞留 running。
        if recorded and store is not None:
            with contextlib.suppress(Exception):
                status = upstream_terminal_status if upstream_cancelled else 'cancelled'
                store.update_subagent_run(run_id, status=status,
                    error_text='子任务已取消' if status == 'cancelled' else (upstream_reason or '子任务已取消'),
                    finished_at=time.time(), duration_ms=int((time.monotonic() - start) * 1000))

    def progress():
        nonlocal last_flush, last_count, last_usage, last_persist_sig, last_progress_state_sig, last_notified_sig
        now, count = time.monotonic(), len(acc.tool_events)
        usage = (len(acc.api_steps), acc.input_tokens, acc.cached_tokens, acc.output_tokens, acc.reasoning_tokens, acc.cost_usd)
        sig = _acc_progress_signature()
        # 与上次落盘签名完全一致时跳过无意义重写；但首次进入该签名仍通知一次进度回调。
        if sig == last_persist_sig:
            if on_progress and sig != last_notified_sig:
                last_notified_sig = sig
                on_progress(dict(harness_name=name, tool_count=count, run_id=run_id))
            return
        state_sig = _acc_progress_state_sig()
        # 工具状态变更、错误出现或轮次累加器切换时立即落盘，常规进度按 1.2s 节流。
        state_changed = state_sig != last_progress_state_sig
        if not state_changed and now - last_flush < 1.2:
            return
        last_flush, last_count, last_usage = now, count, usage
        last_persist_sig = sig
        last_progress_state_sig = state_sig
        persist()
        last_notified_sig = sig
        if on_progress:
            on_progress(dict(harness_name=name, tool_count=count, run_id=run_id))

    def queued(holders, overlaps, lock_wait=None):
        nonlocal routing_reason
        routing_reason = f'{base_routing_reason}｜排队等锁：等待 {holders} 释放'.lstrip('｜')
        persist(routing_reason=routing_reason)
        if on_progress:
            on_progress(dict(type='subagent_queue_waiting', harness_name=name,
                             tool_count=len(acc.tool_events), run_id=run_id,
                             status='queued', routing_reason=routing_reason,
                             lock_wait=lock_wait or snap_mod.build_lock_wait_payload([])))

    def _release_account_slot():
        """幂等释放当前账号并发槽位，任何异常都不影响主流程收尾。"""
        nonlocal slot_lease
        lease = slot_lease
        slot_lease = None
        if lease is not None:
            try:
                lease.release()
            except Exception:
                pass

    async def _ensure_account_slot():
        """获取账号并发槽位；允许自动切号时按在跑数均衡打散，否则固定当前账号排队削峰。"""
        nonlocal slot_lease, account, gateway, local_provider, raw_model, model
        nonlocal executor, name, exit_id, billing_provider, local
        if slot_lease is not None:
            return True
        if engine not in af.ENGINE_SPECS or not account:
            return True
        db_handle = store or db
        explicit_limit = resolve_account_max_concurrency_override(db_handle, account_max_concurrency)
        if explicit_limit is not None:
            max_per_account_spec = explicit_limit
        else:
            # 自动耦合：每轮按当前候选账号数动态计算 ceil(并行拆分总路数 / 可用账号数)，并叠加单号保底。
            effective_parallel = resolve_delegate_max_parallel(db_handle, delegate_max_parallel)
            effective_floor = resolve_account_concurrency_floor(db_handle)
            max_per_account_spec = lambda cands: ac.compute_coupled_account_concurrency(
                effective_parallel, len(cands) or 1, min_per_account=effective_floor)
        balance_allowed = bool(
            allow_auto_switch and not explicit_account
            and not account_locked and not resume_account_locked
        )
        prefer = account

        def candidate_accounts():
            if balance_allowed:
                try:
                    rows = af.list_eligible_accounts(
                        db_handle, engine, prefer, requested_model,
                        exclude_accounts={aid for aid in tried_accounts if aid != prefer},
                        include_current=True)
                except Exception:
                    rows = []
                ids = [str(row.get('account_id') or '') for row in rows
                       if isinstance(row, dict) and row.get('account_id')]
                if ids:
                    return ids
            return [prefer]

        def on_wait(waited_sec, inflight_map, limit):
            candidates_now = candidate_accounts()
            current = max((int((inflight_map or {}).get(aid, 0) or 0) for aid in candidates_now), default=0)
            cap = int(limit) if limit and int(limit) > 0 else current
            hint = f'账号并发已达上限（{current}/{cap}），正在排队等待空闲槽位…'
            account_slot_metrics['account_queue_waiting'] = True
            account_slot_metrics['account_queue_hint'] = hint
            persist()
            if on_progress:
                with contextlib.suppress(Exception):
                    on_progress(dict(harness_name=name, tool_count=len(acc.tool_events),
                                     run_id=run_id, status='queued', account_queue_hint=hint))

        effective_wait = (float(lock_wait_sec) if lock_wait_sec is not None
                          else float(resolve_lock_wait_sec(db_handle)))
        readonly_lane = (
            bool(read_only)
            or str(permission_mode or '').lower() == 'plan'
            or str(task_kind or '').lower() == 'review'
        )
        lease = await ac.async_acquire_account_slot_with_queue(
            engine,
            candidate_accounts,
            max_per_account=max_per_account_spec,
            prefer_account=prefer,
            run_id=run_id,
            model=requested_model,
            wait_timeout_sec=effective_wait,
            db=db_handle,
            is_cancelled=execution_cancelled,
            on_wait=on_wait,
            lane='readonly' if readonly_lane else 'write',
        )
        if lease is None:
            return False
        slot_lease = lease
        account_slot_metrics.pop('account_queue_waiting', None)
        account_slot_metrics.pop('account_queue_hint', None)
        if lease.account_id and lease.account_id != account:
            # 仅在本次运行内临时切换账号，严禁修改全局 active 账号。
            account = lease.account_id
            tried_accounts.add(account)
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
                else:
                    local_provider = gb.local_provider_for_default(db, engine)
                    if local_provider:
                        raw_model = requested_model or local_provider['local_model']
                        acc.gateway_billing = gb.local_billing_fields(db, engine, local_provider, raw_model)
                        acc.gateway_multiplier = local_provider['cost_multiplier']
                exit_id = _resolve_subagent_exit(db, engine, gateway, local_provider, thread_id)
                billing_provider = gateway or local_provider
                local = gb.local_gateway(db, engine, billing_provider)
                if local:
                    exit_id = direct_exit
        acct_id, acct_label = _cached_run_account_meta(db_handle)
        account_slot_metrics.update(
            account_id=acct_id or account,
            account_label=acct_label or '',
            account_balance_mode=str(lease.mode or 'primary'),
            account_queue_wait_ms=int(lease.waited_sec * 1000),
        )
        persist()
        return True

    def execution_remaining():
        remaining = exec_started + exec_budget - time.monotonic()
        if remaining <= 0:
            raise TimeoutError
        return remaining

    def upstream_cancelled_result():
        reason = upstream_reason or '上游回合已结束'
        return dict(ok=False, status=upstream_terminal_status, run_id=run_id, parent_run_id=parent_run_id,
                    depth=depth + 1, harness=engine, harness_name=name, model=model, effort=effort,
                    permission_mode=mode, account=account, exit_id=exit_id,
                    duration_ms=int((time.monotonic() - start) * 1000), tool_count=0, tools=[], content='',
                    executor=executor, round_index=round_index, max_rounds=max_rounds, root_run_id=root_run_id,
                    routing_reason=routing_reason, thinking_chars=0, error='子任务已取消',
                    upstream_end_reason=reason, replan_needed=False, replan_reason='', checkpoint_stopped=False,
                    all_accounts_exhausted=False, timed_out=False, step_timed_out=False, stalled=False,
                    effective_tool_count=0, changed_files=[], change_summary='', diff_excerpt='',
                    formatted_report=f'子代理已取消：{reason}')

    skip_record = False
    try:
        try:
            if not task.strip() or mode not in ('auto', 'plan') or not Path(workspace_dir).is_dir():
                raise ValueError('任务、权限模式或工作区无效')
            if db is None and DB_PATH.exists():
                owned = db = HubDatabase(DB_PATH, read_only=True)
            ended, reason = upstream_guard.check(guard_db)
            if ended:
                mark_upstream_cancelled(reason)
                skip_record = True
                return upstream_cancelled_result()
            if engine in ALIASES:
                account = account or ea.active(db, engine)
                if is_workbuddy_engine(engine):
                    account = _resolve_workbuddy_site_account(
                        db, account, model, explicit=explicit_account, locked=account_locked, engine=engine)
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
            if snap_mod:
                lock_root = _storage_root('subagent_locks', db, workspace_dir)
                if mode == 'auto':
                    locks = snap_mod.inspect_workspace_lock_conflicts(workspace_dir, lock_root)
                    ignore_run_ids = collect_workspace_lock_ignore_run_ids(
                        workspace_dir, lock_root, thread_id=thread_id,
                        parent_run_id=parent_run_id, depth=depth, locks=locks)
                    if depth == 1 and parent_run_id:
                        # 即使白名单不重叠也要校验父锁；只跳过祖先锁，子任务仍单独持锁。
                        parent_lock = next((lock for lock in locks
                                            if str(lock.get('run_id') or '') == str(parent_run_id)), None)
                        if parent_lock is not None:
                            if not snap_mod._is_ancestor_pid(parent_lock.get('pid')):
                                raise ValueError('父任务写锁不属于存活的祖先进程，已拒绝等待')
                            parent_paths = parent_lock['allowed_paths']
                            if not allowed_list:
                                allowed_list = list(parent_paths)
                            elif not all(snap_mod.is_path_allowed(path, parent_paths) for path in allowed_list):
                                error = '子任务白名单超出父任务的允许修改路径'
                                return {'ok': False, 'error': error}
                else:
                    # plan 只读同样定位真实写锁存储根，并排除祖先/同线程锁，避免把自身链路误判并发。
                    ignore_run_ids = collect_workspace_lock_ignore_run_ids(
                        workspace_dir, lock_root, thread_id=thread_id,
                        parent_run_id=parent_run_id, depth=depth)
            exit_id = _resolve_subagent_exit(db, engine, gateway, local_provider, thread_id)
            local = gb.local_gateway(db, engine, gateway or local_provider)
            if local:
                exit_id = direct_exit
        finally:
            if not skip_record:
                ended, reason = upstream_guard.check(guard_db)
                if ended:
                    mark_upstream_cancelled(reason)
                    skip_record = True
                else:
                    begin_record()
                    if recorded:
                        _ensure_live_usage_sink()
        if upstream_cancelled or db_rejected:
            return upstream_cancelled_result()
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
                if override_auto_account and (
                        'respect_lock' in pre_params or any(
                            param.kind is inspect.Parameter.VAR_KEYWORD for param in pre_params.values())):
                    # 会话显式设为自动账号时，预检切号也不得被全局账号锁定表拦截。
                    pre_kwargs['respect_lock'] = False
            except (TypeError, ValueError):
                pre_kwargs = {}
            pre = await af.maybe_pre_switch_account(
                store or db, engine, account, model=requested_model, **pre_kwargs)
            pre_fb = None
            if not pre and not explicit_account:
                # 免费模型在同站全部账号均已冷却时，发前直接降级至 -sg 并仅在本次子代理作用域内择优选号。
                pre_fb_kwargs = {
                    key: val for key, val in pre_kwargs.items()
                    if key in ('lock_scope', 'respect_lock')
                }
                pre_fb = af.maybe_pre_fallback_workbuddy_intl_model(
                    store or db, engine, account, model=requested_model,
                    activate=False, **pre_fb_kwargs)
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
                    else:
                        local_provider = gb.local_provider_for_default(db, engine)
                        if local_provider:
                            raw_model = requested_model or local_provider['local_model']
                            acc.gateway_billing = gb.local_billing_fields(db, engine, local_provider, raw_model)
                            acc.gateway_multiplier = local_provider['cost_multiplier']
                    exit_id = _resolve_subagent_exit(db, engine, gateway, local_provider, thread_id)
                    local = gb.local_gateway(db, engine, gateway or local_provider)
                    if local:
                        exit_id = direct_exit
                    billing_provider = gateway or local_provider
                tried_accounts.add(account)
                persist(routing_reason=routing_reason, exit_id=exit_id)
            elif pre_fb:
                prev_model = requested_model
                requested_model = pre_fb['to_model']
                model = requested_model
                acc.model = model
                to_acct = str(pre_fb.get('to_account') or account)
                to_label = str(pre_fb.get('to_label') or af.account_label(store or db, engine, to_acct))
                model_fallbacks.append(dict(
                    from_model=prev_model, to_model=requested_model,
                    account_id=to_acct, account_label=to_label,
                    trigger='precheck', reason=str(pre_fb.get('reason') or '')[:240],
                    at=time.time(),
                ))
                fb_note = f'免费模型「{prev_model}」全部账号冷却中，已发前自动降级至「{requested_model}」'
                if pre_fb.get('account_switched') and to_acct != account:
                    from_acct = account
                    from_lbl = str(pre_fb.get('from_label') or af.account_label(store or db, engine, from_acct))
                    account = to_acct
                    account_switches.append(dict(
                        from_account=from_acct, from_label=from_lbl,
                        to_account=account, to_label=to_label,
                        trigger='model_fallback',
                        reason=f'降级至 {requested_model} 后切换至积分更优账号',
                    ))
                    fb_note += f'（选用「{to_label}」）'
                routing_reason = f'{routing_reason}｜{fb_note}'.lstrip('｜')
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
                    else:
                        local_provider = gb.local_provider_for_default(db, engine)
                        if local_provider:
                            raw_model = requested_model or local_provider['local_model']
                            acc.gateway_billing = gb.local_billing_fields(db, engine, local_provider, raw_model)
                            acc.gateway_multiplier = local_provider['cost_multiplier']
                    exit_id = _resolve_subagent_exit(db, engine, gateway, local_provider, thread_id)
                    local = gb.local_gateway(db, engine, gateway or local_provider)
                    if local:
                        exit_id = direct_exit
                    billing_provider = gateway or local_provider
                tried_accounts = {account}
                persist(routing_reason=routing_reason, exit_id=exit_id)

        if engine in af.ENGINE_SPECS and account:
            # 预检之后、拉起 CLI 子进程之前占用账号并发槽位；允许自动切号时按在跑数均衡打散。
            if not await _ensure_account_slot():
                error = '子任务已取消'
                return upstream_cancelled_result()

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
        if execution_cancelled():
            return upstream_cancelled_result()
        # 基础环境只取一次，每轮按账号复制后单独覆盖，避免切号时残留上一账号的路径。
        base_env, preexec = cli.get_runner_user_env()
        # 必须先保留回合上下文路径，再剥离出子进程环境；编排循环仍持续监控原文件。
        origin_turn_ctx_file = str(origin_turn_ctx_file or base_env.get(TURN_CTX_FILE_ENV) or '').strip()
        if origin_turn_ctx_file:
            upstream_guard.origin_turn_ctx_file = origin_turn_ctx_file
            if not upstream_guard.expected_turn_token:
                payload = _read_turn_context_payload(origin_turn_ctx_file) or {}
                upstream_guard.expected_turn_token = str(payload.get('TAILAI_TURN_TOKEN') or '').strip()
        apply_turn_context_to_env(base_env)
        base_env.pop(TURN_CTX_FILE_ENV, None)
        base_env['TAILAI_DELEGATE_MAX_PARALLEL'] = str(delegate_max_parallel)
        explicit_limit = resolve_account_max_concurrency_override(store or db, account_max_concurrency)
        if explicit_limit is not None:
            base_env['TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY'] = str(explicit_limit)
        else:
            # 未显式覆盖时不向下注入数字，保持子进程自动耦合语义。
            base_env.pop('TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY', None)
        # 向子进程注入单号并发保底偏好，保证嵌套子代理沿用同一保底配置。
        base_env['TAILAI_SUBAGENT_ACCOUNT_CONCURRENCY_FLOOR'] = str(
            resolve_account_concurrency_floor(store or db))
        # 全链路向子进程注入隔离与裁决配置，便于后续嵌套子代理沿用同一策略。
        base_env['TAILAI_SUBAGENT_ISOLATION_MODE'] = resolved_isolation_mode
        base_env['TAILAI_SUBAGENT_CONFLICT_POLICY'] = resolved_conflict_policy
        if not base_env.get('TAILAI_SUBAGENT_LOCK_WAIT_SEC', '').strip():
            # lock_wait_sec 为 None（未显式传参且库偏好未设置）时按「库偏好 > 环境变量 > 默认 180」补齐子进程兜底值。
            base_env['TAILAI_SUBAGENT_LOCK_WAIT_SEC'] = str(lock_wait_sec) if lock_wait_sec is not None \
                else str(resolve_lock_wait_sec(store or db))
        exec_budget = max(15.0, min(float(timeout_sec), 1800.0))
        isolation_eligible = (
            mode == 'auto' and resolved_isolation_mode == 'auto_merge'
            and task_kind != 'merge_arbiter'
            and not _is_system_protected_workspace(workspace_dir)
        )
        if isolation_eligible:
            reuse_key = str(sandbox_run_id or '').strip()
            reuse_ctx = _ISOLATION_SANDBOXES.get(reuse_key) if reuse_key else None
            try:
                if reuse_ctx is not None and getattr(reuse_ctx, 'isolation_mode', '') != 'fallback_lock':
                    sandbox_ctx = reuse_ctx
                else:
                    sandbox_ctx = await asyncio.to_thread(
                        workspace_isolation.create_isolated_sandbox, workspace_dir,
                        reuse_key or run_id, allowed_paths=allowed_list, db=store or db)
            except Exception as exc:
                isolation_fallback_reason = f'创建隔离沙箱失败：{exc}'
                sandbox_ctx = None
            if sandbox_ctx is not None and getattr(sandbox_ctx, 'isolation_mode', '') == 'fallback_lock':
                isolation_fallback_reason = str(
                    getattr(sandbox_ctx, 'fallback_reason', '') or '非 Git 工作区超过隔离阈值')
                sandbox_ctx = None
            if sandbox_ctx is not None:
                sandbox_key = str(getattr(sandbox_ctx, 'run_id', '') or reuse_key or run_id)
                _ISOLATION_SANDBOXES[sandbox_key] = sandbox_ctx
                isolation_meta = dict(
                    enabled=True, mode=str(sandbox_ctx.isolation_mode),
                    work_dir=str(sandbox_ctx.work_dir), sandbox_run_id=sandbox_key,
                    deferred_merge=bool(defer_merge), conflict_policy=resolved_conflict_policy,
                    original_workspace=str(Path(workspace_dir).resolve()))
                routing_reason = f'{routing_reason}｜隔离副本：{sandbox_ctx.isolation_mode}'.lstrip('｜')
                persist(routing_reason=routing_reason)
            else:
                # 隔离降级：回退原有排队写锁，并在 routing_reason 记录降级原因。
                isolation_meta = dict(
                    enabled=False, mode='fallback_lock', fallback_reason=isolation_fallback_reason,
                    conflict_policy=resolved_conflict_policy)
                routing_reason = (f'{routing_reason}｜隔离降级为写锁：{isolation_fallback_reason}').lstrip('｜')
                persist(routing_reason=routing_reason)
        elif resolved_isolation_mode == 'off':
            isolation_meta = dict(enabled=False, mode='off', conflict_policy=resolved_conflict_policy)
        if sandbox_ctx is None and snap_mod:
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
        elif sandbox_ctx is None:
            before = await asyncio.to_thread(_snapshot_workspace, workspace_dir)
        run_workspace = str(sandbox_ctx.work_dir) if sandbox_ctx is not None else workspace_dir
        bounded_task = task
        if str(handoff or '').strip():
            # 结构化交接计划放在任务最前面，子代理先读主审给出的上下文与边界。
            bounded_task = '【结构化交接计划】\n' + str(handoff).strip() + '\n\n' + bounded_task
        if allowed_list:
            bounded_task += '\n安全边界：仅允许修改以下白名单路径：' + json.dumps(allowed_list, ensure_ascii=False) + '；禁止执行 git commit / git push / git reset --hard。'
        if sandbox_ctx is not None:
            # 隔离副本内工作提醒：一律使用相对路径，避免绝对路径直接改写原始主工作区。
            bounded_task += ('\n【隔离副本工作提醒】当前在隔离副本中工作，请一律使用相对路径或当前目录读写，'
                             '不要用绝对路径直接改写原始主工作区。')
        if waited > 0 and mode == 'auto' and not read_only:
            bounded_task += ('\n【锁释放通知】前序持锁任务刚结束并释放写锁，目标文件可能已更新；'
                             '动手改动前请先重新读取目标文件最新内容，避免覆盖前序变更。')
        if mode == 'auto' and not read_only:
            # 可写任务显式约定早停回交，避免子代理在同一错误上空耗到超时。
            bounded_task += ('\n早停回交约定：若同一验证或命令连续失败 2 次、前置假设/接口与实际不符、'
                             '或遇到未约定的设计取舍，请立即停止继续试错，不要空耗到超时；直接以 '
                             + REPLAN_MARKER + ' 开头简洁说明已完成改动、报错原文与待主审裁决的问题。')
        supplement = cli.local_rules_text(run_workspace).strip()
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
        last_upstream_check_at = time.monotonic()
        while True:
            if engine in af.ENGINE_SPECS and account and slot_lease is None:
                if not await _ensure_account_slot():
                    error = '子任务已取消'
                    return upstream_cancelled_result()
            # 发前最低可用积分水线硬拦截：选定并发槽位后、正式启动 CLI 子进程前校验当前账号，
            # 低于水线视同耗尽，优先同渠道切换充足账号，全渠道不足则直接停机。
            pre_checker = getattr(af, 'check_pre_turn_min_credits_block', None)
            if callable(pre_checker):
                pre_res = None
                try:
                    pre_res = await pre_checker(
                        store or db, engine, account, requested_model,
                        quota_inspector=None,
                        allow_auto_switch=bool(allow_auto_switch and not resume_account_locked),
                        account_locked=bool(account_locked or resume_account_locked),
                        explicit_account=bool(explicit_account),
                        scope='subagent',
                    )
                except Exception:
                    pre_res = None
                if isinstance(pre_res, dict):
                    switch_to = str(pre_res.get('switch_to') or '').strip()
                    if switch_to and switch_to != account:
                        prev_account = account
                        prev_label = af.account_label(store or db, engine, prev_account)
                        # 先释放旧账号并发槽位，避免切换后仍占用旧号名额。
                        _release_account_slot()
                        account = switch_to
                        tried_accounts.add(account)
                        switch_reason = str(pre_res.get('reason') or '发前积分水线预检切换至充足账号')
                        to_label = str(pre_res.get('switch_to_label')
                                       or af.account_label(store or db, engine, account))
                        account_switches.append(dict(
                            from_account=prev_account, from_label=prev_label,
                            to_account=account, to_label=to_label,
                            trigger='min_credits_preblock', reason=switch_reason,
                        ))
                        switch_note = f'原账号「{prev_label}」低于最低可用积分水线，自动切至「{to_label}」'
                        routing_reason = f'{routing_reason}｜{switch_note}'.lstrip('｜')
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
                            else:
                                local_provider = gb.local_provider_for_default(db, engine)
                                if local_provider:
                                    raw_model = requested_model or local_provider['local_model']
                                    acc.gateway_billing = gb.local_billing_fields(db, engine, local_provider, raw_model)
                                    acc.gateway_multiplier = local_provider['cost_multiplier']
                            exit_id = _resolve_subagent_exit(db, engine, gateway, local_provider, thread_id)
                            billing_provider = gateway or local_provider
                            local = gb.local_gateway(db, engine, billing_provider)
                            if local:
                                exit_id = direct_exit
                        persist(routing_reason=routing_reason, exit_id=exit_id)
                        # 按新账号重新获取并发槽位，失败则按取消收尾。
                        if engine in af.ENGINE_SPECS and account:
                            if not await _ensure_account_slot():
                                error = '子任务已取消'
                                return upstream_cancelled_result()
                        continue
                    elif pre_res.get('blocked'):
                        # 发前硬停机：立即释放并发槽位，绝不启动 CLI 子进程，交由统一收尾落库 error。
                        _release_account_slot()
                        all_accounts_exhausted = bool(pre_res.get('all_accounts_exhausted'))
                        preblock_blocked = True
                        error = str(
                            pre_res.get('message')
                            or '当前账号剩余积分低于最低可用积分水线，已发前停机')
                        replan_needed = True
                        replan_trigger = 'min_credits_preblock'
                        replan_reason = error
                        break
            # 每轮尝试开始时快照进度规模，用于判定 nudge 原会话续跑是否产生了新进展。
            nudge_resume_tools, nudge_resume_len = len(acc.tool_events), len(acc.content)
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
                else:
                    local_provider = gb.local_provider_for_default(db, engine)
                    if local_provider:
                        raw_model = model or local_provider['local_model']
                        acc.gateway_billing = gb.local_billing_fields(db, engine, local_provider, raw_model)
                        acc.gateway_multiplier = local_provider['cost_multiplier']
                exit_id = _resolve_subagent_exit(db, engine, gateway, local_provider, thread_id)
                billing_provider = gateway or local_provider
                local = gb.local_gateway(db, engine, billing_provider)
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
                           TAILAI_PARENT_SUBAGENT_ID=run_id, TAILAI_THREAD_ID=thread_id, TAILAI_MESSAGE_ID=str(message_id or ''),
                           TAILAI_SUBAGENT_RUN_ID=str(run_id or ''))
                if sandbox_ctx is not None:
                    # 隔离副本路径与原始工作区路径显式注入子进程环境。
                    env.update(TAILAI_SANDBOX_DIR=str(sandbox_ctx.work_dir),
                               TAILAI_ORIGINAL_WORKSPACE_DIR=str(Path(workspace_dir).resolve()),
                               TAILAI_ISOLATION_MODE=str(sandbox_ctx.isolation_mode))
                    # 隔离副本内优先从沙箱目录导入 Python 模块，并剔除原始工作区路径。
                    _prioritize_sandbox_pythonpath(env, sandbox_ctx.work_dir, workspace_dir)
                    if allowed_list:
                        env['TAILAI_PARENT_ALLOWED_PATHS'] = json.dumps(allowed_list, ensure_ascii=False)
                    else:
                        env.pop('TAILAI_PARENT_ALLOWED_PATHS', None)
                if not str(env.get('TAILAI_PARENT_THREAD_ID') or '').strip():
                    # 自动透传父线程 ID（若尚未透传），供子代理 --ask-question 冒泡提问定位展示会话。
                    env['TAILAI_PARENT_THREAD_ID'] = str(thread_id or '')
                if local:
                    gb.direct_env(env)
                # 非直连出口优先预检并注入指定代理，不能进入仅支持直连的连接池。
                env = await _apply_subagent_exit_env(
                    env, exit_id=exit_id, direct_exit=direct_exit, gateway=gateway,
                    local_provider=local_provider, exit_router=exit_router)
                if engine == 'agy':
                    if db is None and DB_PATH.exists():
                        owned = db = HubDatabase(DB_PATH, read_only=True)
                    override = usage_core.build_agy_auto_compact_override_env(db, model or requested_model)
                    if override:
                        env['AGY_CLI_AUTO_COMPACT_OVERRIDE'] = override
                    else:
                        env.pop('AGY_CLI_AUTO_COMPACT_OVERRIDE', None)
                elif engine in ('claude', 'glm'):
                    cli._apply_claude_auto_compact_env(env, db)
                kimi_mode = 'oauth'
                kimi_auth = None
                if engine in ('glm', 'kimi'):
                    if db is None and DB_PATH.exists():
                        owned = db = HubDatabase(DB_PATH, read_only=True)
                    if engine == 'glm':
                        config = cli.get_glm_config(db, include_secret=True) if db else {}
                        base, token = config.get('anthropic_base'), config.get('api_key')
                        model = model or 'glm-5.3'
                    else:
                        kimi_auth = cli.inspect_kimi_local_auth(Path(env['HOME']), db)
                        kimi_mode = kimi_auth['mode']
                        if not kimi_auth.get('logged_in') or not kimi_auth.get('token'):
                            raise ValueError('子代理未配置 Kimi 登录凭据或密钥')
                        model = model or 'kimi-for-coding'
                        if kimi_mode == 'api_key':
                            cli._apply_kimi_api_key_env(env, kimi_auth, model, effort)
                    if engine == 'glm':
                        if not token:
                            raise ValueError('子代理未配置密钥')
                        env.update(CLAUDE_CONFIG_DIR=cli.ThreadRunManager._ensure_isolated_claude_home(env['HOME'], '.claude-' + engine),
                                   ANTHROPIC_BASE_URL=base, ANTHROPIC_AUTH_TOKEN=token, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1')
                        # 重建累加器前封账当前账号已有消耗，避免同账号重试丢账。
                        _seal_account_usage_segment(account, af.account_label(store or db, engine, account))
                        acc = cli.StreamTurnAccumulator('claude', model=model)
                        acc.requested_effort = (effort or '').strip()
                prompt = attempt_prompt or base_prompt
                if prior_context and not prev_session_id and not attempt_prompt:
                    prompt = '上轮任务与回复（供参考）：' + json.dumps(prior_context, ensure_ascii=False) + '\n本轮任务：' + prompt
                if engine == 'codex' and prev_session_id:
                    acc._codex_usage_baseline = cli.codex_usage_baseline(
                        env.get('CODEX_HOME') or str(Path(env['HOME']) / '.codex'), prev_session_id)
                resume_options = dict(resume_session_id=prev_session_id) if prev_session_id else {}
                use_dsh_acp = engine == 'deepseek' and not gateway
                use_kimi_acp = engine == 'kimi'
                use_pooled_acp = use_dsh_acp or use_kimi_acp
                if use_pooled_acp:
                    executor = 'kimi-acp' if use_kimi_acp else 'dsh-acp'
                    cmd, payload = [], None
                elif engine == 'pi':
                    cmd, payload = await asyncio.to_thread(cli.build_cli_command, engine, prompt, run_workspace, model, effort, mode, env=env, **resume_options)
                    if mode == 'plan':
                        cmd = _apply_readonly_command_policy(engine, cmd)
                    acc.session_id = cmd[cmd.index('--session-id') + 1]
                else:
                    # Codex 构建命令时传入数据库以注入原生自动压缩阈值参数。
                    build_kwargs = dict(kimi_mode=kimi_mode, **resume_options)
                    if engine == 'codex':
                        build_kwargs['db'] = db
                    cmd, payload = cli.build_cli_command(engine, prompt, run_workspace, model, effort, mode, **build_kwargs)
                    if mode == 'plan':
                        cmd = _apply_readonly_command_policy(engine, cmd)
                stderr_text = ''
                rc, is_budget, budget_err, finished_status = -1, False, '', ''
                pooled_stop: asyncio.Event | None = asyncio.Event() if use_pooled_acp else None
                # 后续取消/超时/续跑分支共用同一停止事件。
                dsh_stop = pooled_stop
                try:
                    if execution_cancelled():
                        mark_upstream_cancelled(upstream_reason)
                        raise ValueError('子任务已取消')
                    if exec_started is None:
                        exec_started = time.monotonic()
                    execution_remaining()
                    check_budget()

                    async def consume_pooled_acp():
                        nonlocal last_progress_at, proc

                        def _on_acp_progress():
                            nonlocal last_progress_at
                            last_progress_at = time.monotonic()
                            record_live_usage()
                            progress()

                        def _on_acp_register(handle):
                            nonlocal proc
                            proc = handle

                        acp_args = dict(
                            binary=ENGINE_SPECS[engine]['binary'],
                            env=env,
                            preexec=preexec,
                            workspace=run_workspace,
                            prompt=prompt,
                            model=model,
                            effort=effort,
                            permission='plan' if mode == 'plan' else 'auto',
                            resume=prev_session_id,
                            attachments=None,
                            control=None,
                            acc=acc,
                            progress=_on_acp_progress,
                            register=_on_acp_register,
                            reuse_pool=False,
                            stop_event=pooled_stop,
                        )
                        if use_kimi_acp:
                            from .kimi_acp_server import run_kimi_acp_turn
                            _, acp_rc, acp_err = await run_kimi_acp_turn(**acp_args, account_key=account)
                        else:
                            from . import dsh_acp_server
                            _, acp_rc, acp_err = await dsh_acp_server.run_dsh_acp_server(**acp_args)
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
                                    if 'usage' in changed:
                                        record_live_usage()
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

                    if not use_pooled_acp:
                        # 启动途中被取消也要拿到进程句柄，才能回收整个进程组。
                        launch = asyncio.create_task(asyncio.create_subprocess_exec(
                            *cli_platform.prepare_subprocess_command(cmd, env=env), cwd=run_workspace, env=env,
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
                    if is_workbuddy_engine(engine) and not gateway and not local_provider and not local:
                        target_db = (store if (store is not None and not getattr(store, 'read_only', False))
                                     else (db if (db is not None and not getattr(db, 'read_only', False)) else None))
                        if target_db is not None:
                            with contextlib.suppress(Exception):
                                from . import workbuddy_checkin
                                fn = getattr(workbuddy_checkin, 'record_workbuddy_account_usage', None)
                                if callable(fn):
                                    fn(target_db, account, engine=engine)

                    remaining = execution_remaining()
                    last_progress_at = time.monotonic()
                    last_running_sig = ()
                    # 尺子 B 计时随每轮尝试重启：签名初始为 None，首轮轮询即落定基线。
                    last_substantive_at = time.monotonic()
                    last_substantive_sig = None
                    stream = asyncio.create_task(consume_pooled_acp() if use_pooled_acp else consume())
                    try:
                        async with asyncio.timeout(remaining):
                            while not stream.done():
                                if execution_cancelled():
                                    if dsh_stop is not None:
                                        dsh_stop.set()
                                    if proc:
                                        await _stop_group(proc)
                                        proc = None
                                    mark_upstream_cancelled(upstream_reason)
                                    _mark_cancelled_fast()
                                    raise ValueError('子任务已取消')
                                progress()
                                await asyncio.wait([stream], timeout=.2)
                                now_guard = time.monotonic()
                                if now_guard - last_upstream_check_at >= 1.5:
                                    last_upstream_check_at = now_guard
                                    ended, reason = upstream_guard.check(guard_db)
                                    if ended:
                                        mark_upstream_cancelled(reason)
                                        if dsh_stop is not None:
                                            dsh_stop.set()
                                        if proc:
                                            await _stop_group(proc)
                                            proc = None
                                        _mark_cancelled_fast()
                                        raise ValueError('子任务已取消')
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
                                # 尺子 B（无实质推进，与尺子 A 解耦）：纯思考增量与 stderr 不刷新计时，
                                # 仅当工具数/运行中工具集/正文长度组成的签名变化时才重置；
                                # 超过提醒预算则停掉子进程并在外壳内自动提醒续跑（等待用户回答提问时不误判）。
                                if nudge_budget > 0:
                                    now_sub = time.monotonic()
                                    substantive_sig = (len(acc.tool_events), running_sig, len(acc.content))
                                    if substantive_sig != last_substantive_sig:
                                        last_substantive_sig = substantive_sig
                                        last_substantive_at = now_sub
                                    elif (now_sub - last_substantive_at >= float(nudge_budget)
                                          and not has_pending_interactive_question()):
                                        stall_nudge_triggered = True
                                        stall_nudge_kind = 'tool' if running_tools else 'thinking'
                                        stall_nudge_tool = running_tools[-1][1] if running_tools else ''
                                        if dsh_stop is not None:
                                            dsh_stop.set()
                                        if proc:
                                            await _stop_group(proc)
                                            proc = None
                                        break
                                # 轮询主审写入的中途信号，支持手动收口与追加指令。
                                sig = read_subagent_signal(run_id, db=store or db)
                                if sig and sig.get('abort_turn'):
                                    mark_upstream_cancelled(str(sig.get('abort_reason') or sig.get('stop_note') or '收到上游中止信号'))
                                    if dsh_stop is not None:
                                        dsh_stop.set()
                                    if proc:
                                        await _stop_group(proc)
                                        proc = None
                                    _mark_cancelled_fast()
                                    raise ValueError('子任务已取消')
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
                            if stall_nudge_triggered:
                                # 无实质推进已停进程：不按退出码覆盖累加器状态，交由外壳内提醒续跑闭环处理。
                                rc, finished_status = -1, ''
                            elif checkpoint_stopped or replan_trigger == 'repeated_failure':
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
                    if stall_nudge_triggered:
                        stall_nudge_triggered = False
                        try:
                            time_left = execution_remaining()
                        except TimeoutError:
                            time_left = 0
                        if stall_nudge_count < max_nudges and time_left > 20:
                            # 无实质推进：外壳内自动提醒续跑，零返回主对话、零主模型消耗，保留 acc 全部进度。
                            stall_nudge_count += 1
                            acc.errors.clear()
                            error = ''
                            secs = int(round(float(nudge_budget)))
                            if stall_nudge_kind == 'tool':
                                stuck_note = (f'工具「{stall_nudge_tool[:60]}」已持续运行超过 {secs} 秒但无实质进展'
                                              if stall_nudge_tool else f'当前工具已持续运行超过 {secs} 秒但无实质进展')
                            else:
                                stuck_note = f'已连续超过 {secs} 秒只有思考输出而无实质推进'
                            nudge_note = (f'【系统自动提醒 {stall_nudge_count}/{max_nudges}】{stuck_note}。'
                                '请立即停止在思考区默写完整代码或反复推演，基于已完成的修改直接落地验证并交卷；'
                                '若确需继续执行，请尽快产出新的工具调用或阶段性结论。')
                            if acc.session_id:
                                # 原会话续跑：沿用引擎会话并保留既有工具/正文/遥测，仅附带简洁提醒。
                                prev_session_id = acc.session_id
                                nudge_resume_session = True
                                attempt_prompt = (nudge_note + '\n\n请沿用当前会话与已保留的工具进度，'
                                                  '从当前进度继续完成原任务，不要重复已完成的修改。\n\n原任务：\n' + base_prompt)
                            else:
                                # 尚未建立引擎会话：清空会话并复用中途续跑提示附带提醒文案。
                                prev_session_id = ''
                                nudge_resume_session = False
                                attempt_prompt = af.build_midturn_continuation_prompt(
                                    base_prompt, acc.content, acc.tool_events) + '\n\n' + nudge_note
                            routing_reason = (f'{routing_reason}｜单步超 {secs}s 已自动提醒续跑'
                                              f'（{stall_nudge_count}/{max_nudges}）').lstrip('｜')
                            persist(routing_reason=routing_reason)
                            continue
                        # 已达提醒上限仍停滞或剩余时间不足：兜底抛单步超时交回主审。
                        raise SubagentStepTimeout(stall_nudge_kind or 'idle', stall_nudge_tool)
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
                            error = f'上游模型流式输出中断（Antigravity 内置重试已耗尽），已保留本轮进度：{err_detail[:300] or "（未提供错误详情）"}'
                        elif err_kind == 'verification':
                            error = 'Antigravity 上游触发 Google 账号二次核验拦截（HTTP 403: Verification Required）'
                        else:
                            error = f'Antigravity 上游请求异常，已保留本轮进度：{err_detail[:400] or "（未提供错误详情）"}'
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
                if (finished_status == 'error' and nudge_resume_session and not nudge_resume_retried
                        and not is_budget and not quota_exhausted and not agy_verify_err
                        and len(acc.tool_events) == nudge_resume_tools and len(acc.content) == nudge_resume_len):
                    # nudge 提醒后的原会话续跑一启动就异常失败且无任何新进展：
                    # 自动清空会话回退中途续跑提示重试一次，防止 --resume 死循环。
                    nudge_resume_retried = True
                    nudge_resume_session = False
                    prev_session_id = ''
                    attempt_prompt = (af.build_midturn_continuation_prompt(base_prompt, acc.content, acc.tool_events)
                                      + '\n\n【系统自动提醒】上一轮原会话续跑未能启动，'
                                      '请基于已保留的进度直接落地完成原任务并交卷。')
                    acc.errors.clear()
                    error = ''
                    routing_reason = (f'{routing_reason}｜提醒续跑失败已回退无会话续跑重试'
                                      f'（{stall_nudge_count}/{max_nudges}）').lstrip('｜')
                    persist(routing_reason=routing_reason)
                    continue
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
                # 瞬时 429/频率/并发限流：短冷却后优先临时换空闲备用号，单号场景短退避重试；
                # 带长周期 reset_at 或硬性耗尽仍由下方原全局故障转移逻辑处理。
                err_kind = af.classify_account_error(err_blob, acc.content)
                if err_kind == 'rate_limit':
                    _release_account_slot()
                    if proc:
                        await _stop_group(proc)
                        proc = None
                    try:
                        af.record_cooldown_and_notify(
                            store or db, engine, account, requested_model,
                            reset_at=None, reason=err_blob[:240], kind='rate_limit',
                            broadcaster=usage_broadcaster,
                        )
                    except Exception:
                        pass
                    can_temp_switch = bool(
                        allow_auto_switch and not explicit_account
                        and not account_locked and not resume_account_locked
                        and time_left > 1)
                    alt_rows: list[dict[str, Any]] = []
                    if can_temp_switch:
                        try:
                            alt_rows = af.list_eligible_accounts(
                                store or db, engine, account, requested_model,
                                exclude_accounts=tried_accounts,
                                include_current=False)
                        except Exception:
                            alt_rows = []
                    alt_id, alt_label = '', ''
                    if alt_rows:
                        try:
                            inflight = ac.get_engine_inflight_counts(engine, db=store or db)
                        except Exception:
                            inflight = {}
                        _, best_row = min(
                            enumerate(alt_rows),
                            key=lambda item: (
                                inflight.get(str(item[1].get('account_id') or ''), 0),
                                item[0],
                            ))
                        alt_id = str(best_row.get('account_id') or '')
                        alt_label = str(best_row.get('account_label') or alt_id)
                    if not alt_id and can_temp_switch and not model_fallbacks:
                        fb_model = af.workbuddy_intl_fallback_model(
                            store or db, engine, requested_model, account_id=account)
                        if fb_model:
                            prev_model = requested_model
                            prev_label = af.account_label(store or db, engine, account)
                            _seal_account_usage_segment(account, prev_label)
                            model_fallbacks.append(dict(
                                from_model=prev_model, to_model=fb_model,
                                account_id=account, account_label=prev_label,
                                trigger='rate_limit', reason=err_blob[:240],
                                at=time.time(),
                            ))
                            requested_model = fb_model
                            model = fb_model
                            best_sg = af.pick_best_eligible_account(
                                store or db, engine, account, model)
                            target_sg_acct = str((best_sg or {}).get('account_id') or '')
                            if target_sg_acct and target_sg_acct != account:
                                prev_acct = account
                                account = target_sg_acct
                                to_lbl = str((best_sg or {}).get('account_label')
                                             or af.account_label(store or db, engine, account))
                                account_switches.append(dict(
                                    from_account=prev_acct, from_label=prev_label,
                                    to_account=account, to_label=to_lbl,
                                    trigger='model_fallback',
                                    reason=f'降级至 {model} 后切换至积分更优账号',
                                ))
                                model_fallbacks[-1]['account_id'] = account
                                model_fallbacks[-1]['account_label'] = to_lbl
                            tried_accounts = {account}
                            rate_limit_wait_retries = 0
                            prev_session_id = ''
                            useful_content = '' if soft_quota_detected else acc.content
                            if useful_content.strip() or acc.tool_events:
                                attempt_prompt = af.build_midturn_continuation_prompt(
                                    base_prompt, useful_content, acc.tool_events,
                                    from_label=f'{prev_model}（免费）', to_label=fb_model)
                            else:
                                attempt_prompt = ''
                            acc = cli.StreamTurnAccumulator(engine, model=model)
                            acc.requested_effort = (effort or '').strip()
                            error = ''
                            routing_reason = (
                                f'{routing_reason}｜免费模型「{prev_model}」触发 429 限流，'
                                f'已自动降级至「{fb_model}」').lstrip('｜')
                            persist(routing_reason=routing_reason)
                            continue
                    if alt_id:
                        prev_account, prev_label = account, af.account_label(store or db, engine, account)
                        account = alt_id
                        tried_accounts.add(account)
                        # 新账号不续用旧账号的原生会话。
                        prev_session_id = ''
                        account_switches.append(dict(
                            from_account=prev_account, from_label=prev_label,
                            to_account=account, to_label=alt_label,
                            trigger='rate_limit', reason=err_blob[:240]))
                        switch_note = (f'原账号「{prev_label}」触发瞬时 429 频率/并发限流，'
                                       f'已临时切至「{alt_label}」')
                        routing_reason = f'{routing_reason}｜{switch_note}'.lstrip('｜')
                        persist(routing_reason=routing_reason)
                        useful_content = '' if soft_quota_detected else acc.content
                        if useful_content.strip() or acc.tool_events:
                            attempt_prompt = af.build_midturn_continuation_prompt(
                                base_prompt, useful_content, acc.tool_events,
                                from_label=prev_label, to_label=alt_label)
                        else:
                            attempt_prompt = ''
                        # 先封账旧账号本段消耗再重置累加器，避免临时切号丢账。
                        _seal_account_usage_segment(prev_account, prev_label)
                        acc = cli.StreamTurnAccumulator(engine, model=model)
                        acc.requested_effort = (effort or '').strip()
                        error = ''
                        continue
                    if rate_limit_wait_retries < RATE_LIMIT_MAX_WAIT_RETRIES and time_left > 1:
                        rate_limit_wait_retries += 1
                        backoff = min(float(RATE_LIMIT_MAX_BACKOFF_SEC),
                                      float(rate_limit_wait_retries) * 5.0)
                        backoff = min(backoff, max(0.0, time_left - 1))
                        if backoff > 0:
                            await asyncio.sleep(backoff)
                        if soft_quota_detected:
                            acc.content = ''
                        acc.errors.clear()
                        error = ''
                        routing_reason = (
                            f'{routing_reason}｜账号瞬时 429 限流，已短退避重试'
                            f'（{rate_limit_wait_retries}/{RATE_LIMIT_MAX_WAIT_RETRIES}）').lstrip('｜')
                        persist(routing_reason=routing_reason)
                        continue
                    # 短退避后仍持续 429：返回明确的频率/并发限流错误，不误报渠道额度耗尽。
                    base_err = err_blob[:400] or error or 'HTTP 429 Too Many Requests'
                    error = (f'账号「{af.account_label(store or db, engine, account)}」持续触发 429 '
                             f'频率/并发限流，短退避重试 {rate_limit_wait_retries} 次后仍未恢复：{base_err}')
                    if soft_quota_detected:
                        acc.content = ''
                    break
                # 命中额度耗尽或 AGY 核验拦截时，无论是否允许自动切号或剩余时间是否充足，
                # 都先落库冷却记录，保证刷新用量面板可见 429 限流/耗尽标签；
                # 锁定、显式指定与剩余时间不足仍保持不切号语义。
                if quota_exhausted or agy_verify_err:
                    try:
                        af.record_cooldown_and_notify(
                            store or db, engine, account, requested_model,
                            reset_at=af.parse_reset_timestamp(err_blob),
                            reason=err_blob[:240], kind='exhausted',
                            broadcaster=usage_broadcaster,
                        )
                    except Exception:
                        pass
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
                # 决定切换账号或全局故障转移前，先释放旧账号槽位，避免新账号占用前旧槽位未回收。
                _release_account_slot()
                # 先停掉旧子进程，避免两个账号的进程同时写同一工作区。
                if proc:
                    await _stop_group(proc)
                    proc = None
                # 到达上限时不再选号，统一走「无可用备用号」分支保留真实错误；国际站按账号池动态放宽。
                switch_budget = af.failover_switch_budget(
                    store or db, engine, account, has_model_fallback=bool(model_fallbacks))
                cand = (await af.select_failover_account(store or db, engine, account, requested_model,
                    exclude_accounts=tried_accounts)) if len(account_switches) < switch_budget else None
                if not cand:
                    # WB国际免费模型：本模型账号已全部耗尽/429 时自动降级到同系 -sg 付费模型重试。
                    fallback_model = ''
                    if (allow_auto_switch and (quota_exhausted or soft_quota)
                            and not model_fallbacks):
                        fallback_model = af.workbuddy_intl_fallback_model(
                            store or db, engine, requested_model, account_id=account)
                    if fallback_model:
                        prev_model = requested_model
                        prev_label = af.account_label(store or db, engine, account)
                        _seal_account_usage_segment(account, prev_label)
                        model_fallbacks.append(dict(
                            from_model=prev_model, to_model=fallback_model,
                            account_id=account, account_label=prev_label,
                            trigger='quota_exhausted', reason=err_blob[:240],
                            at=time.time(),
                        ))
                        requested_model = fallback_model
                        model = fallback_model
                        best_sg = af.pick_best_eligible_account(
                            store or db, engine, account, model)
                        target_sg_acct = str((best_sg or {}).get('account_id') or '')
                        if target_sg_acct and target_sg_acct != account:
                            prev_acct = account
                            account = target_sg_acct
                            to_lbl = str((best_sg or {}).get('account_label')
                                         or af.account_label(store or db, engine, account))
                            account_switches.append(dict(
                                from_account=prev_acct, from_label=prev_label,
                                to_account=account, to_label=to_lbl,
                                trigger='model_fallback',
                                reason=f'降级至 {model} 后切换至积分更优账号',
                            ))
                            model_fallbacks[-1]['account_id'] = account
                            model_fallbacks[-1]['account_label'] = to_lbl
                        # 新模型按独立模型桶重新轮换全部国际站账号。
                        tried_accounts = {account}
                        rate_limit_wait_retries = 0
                        prev_session_id = ''
                        useful_content = '' if soft_quota else acc.content
                        if useful_content.strip() or acc.tool_events:
                            attempt_prompt = af.build_midturn_continuation_prompt(
                                base_prompt, useful_content, acc.tool_events,
                                from_label=f'{prev_model}（免费）', to_label=fallback_model)
                        else:
                            attempt_prompt = ''
                        acc = cli.StreamTurnAccumulator(engine, model=model)
                        acc.requested_effort = (effort or '').strip()
                        error = ''
                        routing_reason = (
                            f'{routing_reason}｜免费模型「{prev_model}」额度已耗尽，'
                            f'已自动降级至「{fallback_model}」').lstrip('｜')
                        persist(routing_reason=routing_reason)
                        continue
                    if agy_verify_err and not quota_exhausted:
                        # 核验拦截没有同渠道备用号：交回主审重规划，但绝不改派其他渠道。
                        replan_needed = True
                        replan_trigger = 'agy_verification_required'
                        replan_reason = ('Antigravity 渠道当前账号触发 Google 二次核验拦截且同渠道暂无其他可用备用账号；'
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
                # 先封账旧账号本段消耗再重置累加器，确保新账号从零记账且旧账号用量保留。
                _seal_account_usage_segment(prev_account, prev_label)
                acc = cli.StreamTurnAccumulator(engine, model=model)
                acc.requested_effort = (effort or '').strip()
                error = ''
    except asyncio.CancelledError:
        error = '子任务已取消'
        _mark_cancelled_fast()
        raise
    except TimeoutError:
        hard_timed_out = True
        error = f'{SUBAGENT_TIMEOUT_ERROR}（已达 {int(round(exec_budget))} 秒上限）'
    except SubagentStepTimeout as exc:
        step_timed_out = True
        # 已提醒后续跑仍停滞时按提醒预算报秒数；其余沿用单步活跃超时秒数。
        secs = int(round(float(nudge_budget if (stall_nudge_count and exc.kind in ('thinking', 'tool'))
                          else (step_timeout_sec or 0))))
        nudge_note = f'，已自动提醒续跑 {stall_nudge_count} 次仍无实质推进' if stall_nudge_count else ''
        if exc.kind == 'tool':
            tool_note = f'工具「{exc.tool_title[:80]}」' if exc.tool_title else '当前工具'
            error = f'{SUBAGENT_STEP_TIMEOUT_ERROR}（{tool_note}连续 {secs} 秒无进展{nudge_note}）'
        elif exc.kind == 'thinking':
            # 无实质推进兜底：连续纯思考空转，已提醒仍未产出可见工具调用或结论。
            error = f'子任务单步无实质推进超时（连续 {secs} 秒只有思考输出而无实际行动{nudge_note}）'
        else:
            idle_stalled = True
            error = f'{SUBAGENT_IDLE_ERROR}（连续 {secs} 秒无输出）'
    except Exception as exc:
        error = str(exc) or type(exc).__name__
    finally:
        if live_usage_sink is not None:
            with contextlib.suppress(Exception):
                live_usage_sink.force_flush()
        async def finish():
            nonlocal error, replan_needed, replan_reason, replan_trigger, merge_result, merge_info
            if proc and (error or proc.returncode is None):
                await _stop_group(proc)
            changes = dict(changed_files=[], summary='快照不完整，需独立核查工作区', diff_excerpt='')
            sandbox_changes = None
            if sandbox_ctx is not None:
                try:
                    sandbox_changes = await asyncio.to_thread(
                        workspace_isolation.collect_sandbox_changes, sandbox_ctx)
                    changed_list = list(sandbox_changes.get('changed_files') or [])
                    added_set = set(sandbox_changes.get('added') or [])
                    deleted_set = set(sandbox_changes.get('deleted') or [])
                    file_changes = [
                        dict(path=rel,
                             change_type=('added' if rel in added_set else
                                          'deleted' if rel in deleted_set else 'modified'))
                        for rel in changed_list
                    ]
                    summary_text = (
                        f'隔离副本改动 {len(changed_list)} 个文件：'
                        + '、'.join(changed_list[:12]) + (' 等' if len(changed_list) > 12 else '')
                    ) if changed_list else '隔离副本无文件改动'
                    changes = dict(
                        changed_files=changed_list, file_changes=file_changes,
                        summary=summary_text, diff_excerpt='', out_of_scope_files=[],
                        secret_warning_files=[], head_changed=False)
                except Exception as exc:
                    error = error or f'隔离副本变更核验失败：{exc}'
            elif before and snap_mod:
                try:
                    change_kwargs = {}
                    if mode == 'plan':
                        lock_state = await asyncio.to_thread(
                            snap_mod.collect_concurrent_lock_state, workspace_dir, lock_root, run_id=run_id,
                            since_ts=float(before.get('captured_at') or started_wall), until_ts=time.time(),
                            ignore_run_ids=ignore_run_ids)
                        change_kwargs['concurrent_allowed_paths'] = lock_state['paths']
                        change_kwargs['concurrent_full_workspace_active'] = bool(
                            lock_state.get('concurrent_full_workspace_active'))
                        # plan 只读同样提取自身写工具触达路径与写调用标记，防止真越权被并发锁掩盖。
                        change_kwargs['self_touched_paths'] = _extract_self_touched_write_paths(
                            workspace_dir, acc.tool_events)
                        change_kwargs['self_write_tool_called'] = _has_self_write_tool_call(acc.tool_events)
                    elif mode == 'auto' and allowed_list:
                        change_kwargs['concurrent_allowed_paths'] = await asyncio.to_thread(
                            snap_mod.collect_concurrent_locked_paths, workspace_dir, lock_root, run_id=run_id,
                            since_ts=float(before.get('captured_at') or 0.0), until_ts=time.time(),
                            ignore_run_ids=ignore_run_ids)
                        change_kwargs['self_touched_paths'] = _extract_self_touched_write_paths(workspace_dir, acc.tool_events)
                    changes.update(await asyncio.to_thread(snap_mod.collect_run_changes, workspace_dir, before,
                                                            allowed_paths=allowed_list, **change_kwargs))
                    if not before.get('is_git'):
                        changes['diff_excerpt'] = ''
                    if mode == 'plan' and before.get('read_only'):
                        # 越权告警只来源于真实检测到的工作区变更；自身写调用仅用于禁止并发豁免。
                        violations = list(changes.get('changed_files') or [])
                        if changes.get('head_changed'):
                            violations.append('Git HEAD')
                        violations = list(dict.fromkeys(violations))
                        if violations:
                            alert = ('⚠ 只读越权写入告警：只读/plan 子代理运行期间检测到工作区写入或变更：'
                                     + '、'.join(violations[:20]) + (' 等' if len(violations) > 20 else '')
                                     + '；该只读运行已标记失败，请立即核查工作区。')
                            changes['read_only_violation'] = True
                            changes['read_only_violation_files'] = violations
                            error = f'{error}\n{alert}' if error else alert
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
            read_only_violation = bool(mode == 'plan' and changes.get('read_only_violation'))
            status = ('failed' if read_only_violation else
                      upstream_terminal_status if upstream_cancelled else
                      'cancelled' if error == '子任务已取消' else 'error' if error else 'done')
            # 非延迟融合场景在完工收口时直接执行短锁三方融合与独立 AI 裁决。
            if (sandbox_ctx is not None and not defer_merge and not error
                    and not upstream_cancelled and sandbox_changes is not None):
                async def _launch_arbiter(prompt_text, cwd, conflict_paths):
                    arb_res = await _run_harness_subagent_once(
                        harness or engine, prompt_text, str(cwd), 'auto',
                        model=model, effort=effort, timeout_sec=timeout_sec, db=db,
                        thread_id=thread_id, message_id=message_id, parent_run_id=run_id,
                        task_kind='merge_arbiter', allowed_paths=list(conflict_paths or []),
                        isolation_mode='off', conflict_policy=resolved_conflict_policy,
                        account=account or '', subagent_depth=min(depth + 1, 1),
                        routing_reason='独立合并裁判（新 AI 裁决冲突）')
                    if not arb_res.get('ok'):
                        raise RuntimeError(str(arb_res.get('error') or '合并裁判子代理执行失败'))
                    return {'text': arb_res.get('content') or '', 'model': arb_res.get('model') or ''}

                base_merge_db = store if (store is not None and not getattr(store, 'read_only', False)) else db
                with _writable_merge_db(base_merge_db) as merge_db:
                    merge_result = await _finalize_sandbox_merge(
                        merge_db, workspace_dir, sandbox_ctx, sandbox_changes,
                        run_id=run_id, thread_id=thread_id, message_id=message_id,
                        task=task, change_summary=changes.get('summary') or '',
                        started_at=started_wall, conflict_policy=resolved_conflict_policy,
                        verify_cmds=verify_cmds, launcher=_launch_arbiter,
                        resolved_policy=resolved_policy)
                if merge_result:
                    merge_info = dict(
                        merge_id=merge_result.get('merge_id'),
                        status=merge_result.get('status'),
                        isolation_mode=sandbox_ctx.isolation_mode,
                        arbiter_decision=merge_result.get('arbiter_decision') or '',
                        arbiter_rationale=merge_result.get('arbiter_rationale') or '')
                    if merge_result.get('status') in ('clean_merged', 'arbiter_merged'):
                        merged_paths = [
                            str(item.get('path')) for item in merge_result.get('merged_files') or []
                            if isinstance(item, dict) and item.get('path')
                        ]
                        if merged_paths:
                            changes['changed_files'] = sorted(
                                set(changes.get('changed_files') or []) | set(merged_paths))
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
            _mark_cancelled_fast()
            await finishing
            raise
        finally:
            # 任意成功/报错/取消/超时路径都必须释放账号并发槽位，确保零泄漏。
            _release_account_slot()
            # 先清理信号文件，避免下一次续跑误读上一轮的收口/追加指令。
            clear_subagent_signal(run_id, db=store or db)
            lock_stack.close()
            if sandbox_ctx is not None and not defer_merge:
                # 无论成功、报错、取消还是超时，都可靠清理隔离副本且保留外部融合快照。
                with contextlib.suppress(Exception):
                    await asyncio.to_thread(workspace_isolation.cleanup_sandbox, sandbox_ctx)
                _ISOLATION_SANDBOXES.pop(sandbox_key, None)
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
    if changes.get('read_only_violation'):
        evidence += ('\n⚠ 只读越权写入告警：'
                     + ', '.join(changes.get('read_only_violation_files') or []))
    if changes.get('concurrent_external_files'):
        concurrent_paths = changes['concurrent_external_files']
        evidence += ('\n（信息：已排除同期并发任务文件：' + ', '.join(concurrent_paths[:15])
                     + (' 等' if len(concurrent_paths) > 15 else '') + '）')
    if changes.get('concurrent_external_git_head_changed'):
        evidence += '\n（信息：Git HEAD 变化归因于同期并发任务）'
    runtime_noise = changes.get('runtime_noise_files') or []
    if runtime_noise:
        noise_paths = ([str(item) for item in runtime_noise[:15]]
                       if isinstance(runtime_noise, (list, tuple)) else [str(runtime_noise)])
        evidence += ('\n（信息：已忽略运行期旁路状态文件：' + ', '.join(noise_paths)
                     + (' 等' if len(runtime_noise) > 15 else '') + '）')
    report_body = _trim_report_body(error or acc.content, max_chars=REPORT_BODY_MAX_CHARS, run_id=run_id)
    duration = int((time.monotonic()-start)*1000)
    result_status = ('failed' if (mode == 'plan' and changes.get('read_only_violation')) else
                     upstream_terminal_status if upstream_cancelled else
                     'cancelled' if error == '子任务已取消' else 'error' if error else 'done')
    merge_summary_text = _format_merge_summary_text(merge_result)
    isolation_result = dict(isolation_meta) if isolation_meta else {}
    if sandbox_ctx is not None:
        isolation_result.update(
            enabled=True, mode=str(sandbox_ctx.isolation_mode),
            work_dir=str(sandbox_ctx.work_dir), sandbox_run_id=sandbox_key,
            deferred_merge=bool(defer_merge), conflict_policy=resolved_conflict_policy)
    effective_isolation_mode = (
        str(sandbox_ctx.isolation_mode) if sandbox_ctx is not None else
        ('fallback_lock' if isolation_fallback_reason else resolved_isolation_mode))
    merge_record_full = (merge_result or {}).get('record')
    return dict(ok=not error, status=result_status, read_only_violation=bool(changes.get('read_only_violation')),
                read_only_violation_files=list(changes.get('read_only_violation_files') or []), run_id=run_id, parent_run_id=parent_run_id, depth=depth+1, harness=engine, harness_name=name, model=model, effort=effort, permission_mode=mode,
                account=account, exit_id=exit_id, duration_ms=duration, tool_count=len(acc.tool_events), tools=tools, content=acc.content, executor=executor,
                round_index=round_index, max_rounds=max_rounds, root_run_id=root_run_id, routing_reason=routing_reason,
                model_fallbacks=list(model_fallbacks),
                thinking_chars=len(acc.thinking), error=error,
                upstream_end_reason=upstream_reason,
                replan_needed=replan_needed, replan_reason=replan_reason, checkpoint_stopped=checkpoint_stopped,
                all_accounts_exhausted=all_accounts_exhausted,
                min_credits_preblocked=preblock_blocked,
                timed_out=hard_timed_out, step_timed_out=step_timed_out, stalled=idle_stalled,
                effective_tool_count=sum(1 for item in acc.tool_events
                                         if not _tool_event_failed(item) and str(item.get('status') or '') != 'running'),
                changed_files=paths, change_summary=changes['summary'], diff_excerpt=changes['diff_excerpt'],
                isolation_mode=effective_isolation_mode,
                isolation=isolation_result,
                merge_id=(merge_result or {}).get('merge_id') or '',
                merge_status=(merge_result or {}).get('status') or '',
                arbiter_decision=(merge_result or {}).get('arbiter_decision') or '',
                arbiter_rationale=(merge_result or {}).get('arbiter_rationale') or '',
                merge_high_risk_reasons=list((merge_result or {}).get('high_risk_reasons') or []),
                merge_isolation_mode=str(sandbox_ctx.isolation_mode) if sandbox_ctx is not None else '',
                merge_record=merge_record_full,
                formatted_report=(f'子代理：{name}｜会话：{run_id}｜模式：{mode}｜出口：{exit_id}｜耗时：{duration} 毫秒｜轮次：{round_index}/{max_rounds}\n'
                                  + (f'【渠道额度已耗尽 · 必须停下询问用户】当前渠道（{name}）全部已登录可用账号均暂无可用额度，系统未自动切换至其他渠道。严禁擅自改派其他渠道，请立即暂停任务并告知用户，由用户决定切换至哪个渠道或模型。\n' if all_accounts_exhausted else '')
                                  + (f'【发前积分水线停机】{error}\n' if preblock_blocked else '')
                                  + (f'【建议主审重规划】{replan_reason}\n' if replan_needed else '')
                                  + (f'【运行期间用户追加指示】{steer_note}\n' if steer_note else '')
                                  + (merge_summary_text + '\n' if merge_summary_text else '')
                                  + f'【工作区客观变更】{evidence}\n【子代理自述】\n' + report_body))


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
                                 timeout_sec: float, is_cancelled: Callable[[], bool] | None = None,
                                 upstream_guard: _UpstreamGuard | None = None) -> dict[str, Any]:
    """在工作区内执行单条客观验收命令，支持取消、限时与进程组清理。"""
    started = time.monotonic()
    proc = None
    last_upstream_check_at = started
    try:
        if upstream_guard is not None:
            ended, reason = upstream_guard.check()
            if ended:
                return dict(cmd=cmd, ok=False, rc=-1, timed_out=False, cancelled=True,
                            duration_ms=0, output=reason or '上游回合已结束')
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
            now_guard = time.monotonic()
            if upstream_guard is not None and now_guard - last_upstream_check_at >= 1.5:
                last_upstream_check_at = now_guard
                ended, reason = upstream_guard.check()
                if ended:
                    await _stop_group(proc)
                    reader.cancel()
                    await asyncio.gather(reader, return_exceptions=True)
                    return dict(cmd=cmd, ok=False, rc=-1, timed_out=False, cancelled=True,
                                duration_ms=int((time.monotonic() - started) * 1000),
                                output=reason or '上游回合已结束')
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


def _prioritize_sandbox_pythonpath(env: dict[str, str], sandbox_dir: str | Path,
                                   original_workspace_dir: str | Path | None = None) -> None:
    """将隔离副本目录置为 PYTHONPATH 首项，并剔除原始工作区路径，防止误导入旧模块。"""
    sandbox_text = str(Path(sandbox_dir).resolve())
    workspace_text = ''
    if original_workspace_dir:
        try:
            workspace_text = str(Path(original_workspace_dir).resolve())
        except OSError:
            workspace_text = str(original_workspace_dir)
    existing = str(env.get('PYTHONPATH') or '')
    items: list[str] = []
    seen = {sandbox_text}
    for raw in existing.split(os.pathsep):
        item = raw.strip()
        if not item:
            continue
        try:
            resolved = str(Path(item).resolve())
        except OSError:
            resolved = item
        if workspace_text and resolved == workspace_text:
            continue
        if resolved in seen:
            continue
        seen.add(resolved)
        items.append(item)
    env['PYTHONPATH'] = os.pathsep.join([sandbox_text, *items])


async def _run_verify_commands(cmds: list[str], workspace_dir: str, *, timeout_sec: float,
                               is_cancelled: Callable[[], bool] | None = None,
                               upstream_guard: _UpstreamGuard | None = None,
                               original_workspace_dir: str | None = None) -> tuple[bool, list[dict[str, Any]], str]:
    """顺序执行全部客观验收命令，遇失败或取消立即返回客观日志。"""
    base_env, preexec = cli.get_runner_user_env()
    if upstream_guard is not None:
        origin = str(upstream_guard.origin_turn_ctx_file or base_env.get(TURN_CTX_FILE_ENV) or '').strip()
        if origin:
            upstream_guard.origin_turn_ctx_file = origin
            if not upstream_guard.expected_turn_token:
                payload = _read_turn_context_payload(origin) or {}
                upstream_guard.expected_turn_token = str(payload.get('TAILAI_TURN_TOKEN') or '').strip()
    apply_turn_context_to_env(base_env)
    base_env.pop(TURN_CTX_FILE_ENV, None)
    if original_workspace_dir:
        # 验收命令运行在隔离副本目录时，确保 Python 优先加载副本内修改后的模块。
        _prioritize_sandbox_pythonpath(base_env, workspace_dir, original_workspace_dir)
    results: list[dict[str, Any]] = []
    for cmd in cmds:
        item = await _run_single_verify_cmd(cmd, workspace_dir, base_env, preexec,
                                            timeout_sec=timeout_sec, is_cancelled=is_cancelled,
                                            upstream_guard=upstream_guard)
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
                               executor_summary: str, verify_residue: dict | None = None) -> str:
    """构造子代理侧独立只读盲审提示词。"""
    files_line = ', '.join(changed_files[:20]) if changed_files else '（本轮未检测到文件变更）'
    verify_block = ('\n'.join(
        f"- `{item['cmd']}`：{'通过' if item['ok'] else '失败'}（rc={item['rc']}，{item['duration_ms']}ms）"
        for item in verify_results
    ) if verify_results else '（未配置客观验收命令）')
    # 验收命令残留文件提醒：仅在实际检出新增残留（非降级且 added 非空）时拼入，保持提示词精简。
    residue_block = ''
    if isinstance(verify_residue, dict) and not verify_residue.get('skipped') and verify_residue.get('added'):
        residue_lines = '\n'.join(f'- {path}' for path in verify_residue['added'][:30])
        residue_block = (
            '【验收命令残留文件提醒】\n'
            '以下文件为客观验收命令执行前后工作区快照比对新增的疑似残留产物，'
            '请结合验收条件判断是否属于未清理的垃圾文件：\n'
            f'{residue_lines}\n\n'
        )
    return (
        '你是独立只读验收审查子代理，严禁修改文件，只依据工作区实际代码、客观变更与命令结果核验是否满足全部验收条件；严禁盲信执行子代理自述。\n'
        f'【原任务目标】\n{original_task[:2500]}\n\n'
        f'【验收条件】\n{acceptance}\n\n'
        f'【累计客观变更文件】{files_line}\n'
        f'【变更摘要】{change_summary or "无"}\n'
        + (f'【净 Diff 摘录】\n{diff_excerpt[:6000]}\n\n' if diff_excerpt else '\n')
        + f'【系统客观验收命令结果】\n{verify_block}\n\n'
        + residue_block
        + '【验收口径提醒】请区分可机检的客观验收项与人工目视/主观审美项：客观项以命令结果与实际源码为准；'
          '纯主观审美体验交由人工目视确认，不因主观措辞反复打回空转。\n\n'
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
            current = store.get_subagent_run(run_id)
            if current and str(current.get('status') or '').lower() in ('cancelled', 'interrupted'):
                # 上游中断是权威终态，验收失败汇总不得反向覆盖。
                return
            store.update_subagent_run(run_id, status='cancelled' if cancelled else 'error', error_text=error_text)
        finally:
            if owns and store:
                store.close()


def cancel_pending_subagent_questions_for_run(run_id: str, reason: str = '子代理已结束或已取消') -> int:
    """取消指定 run_id 下所有仍处 pending 的冒泡提问，防止僵尸待回答；返回取消数量。"""
    run_id = str(run_id or '').strip()
    if not run_id:
        return 0
    try:
        records = subagent_questions.list_pending_subagent_questions()
    except Exception:
        return 0
    cancelled = 0
    for record in records:
        if str(record.get('run_id') or '').strip() != run_id:
            continue
        try:
            subagent_questions.cancel_subagent_question(str(record.get('id') or ''), reason=reason)
            cancelled += 1
        except Exception:
            continue
    return cancelled


def cancel_stale_subagent_questions(thread_id: str = '', db=None, *, reason: str = '所属子任务已结束') -> int:
    """按数据库运行状态清理某父线程下遗留的冒泡提问。

    仅当提问归属的 run 在库中已有终态（非 running/queued）记录时才取消；
    查不到运行记录的外部提问保留原状，交由 expires_at 兜底过期。
    """
    thread_id = str(thread_id or '').strip()
    if not thread_id or db is None:
        return 0
    try:
        records = subagent_questions.list_pending_subagent_questions(thread_id)
    except Exception:
        return 0
    cancelled = 0
    for record in records:
        run_id = str(record.get('run_id') or '').strip()
        if not run_id:
            continue
        try:
            try:
                run = db.get_subagent_run(run_id, include_internal=True)
            except TypeError:
                # 兼容旧版数据库不带 include_internal 关键字的签名。
                run = db.get_subagent_run(run_id)
        except Exception:
            continue
        if not isinstance(run, dict) or str(run.get('status') or '') in ('running', 'queued'):
            continue
        try:
            subagent_questions.cancel_subagent_question(str(record.get('id') or ''), reason=reason)
            cancelled += 1
        except Exception:
            continue
    return cancelled


async def run_harness_subagent(*args, verify_cmds: list[str] | tuple[str, ...] | str | None = None,
                               acceptance: str = '', verify_rounds: int | None = None,
                               verify_cmd_timeout_sec: float | None = None,
                               origin_turn_ctx_file: str = '', expected_turn_token: str = '',
                               **kwargs) -> dict[str, Any]:
    """执行子代理（含验收闭环），并在结束时自动清理该 run_id 下遗留的未决冒泡提问。

    无论正常结束、被取消还是抛错，finally 都尽力取消挂起的子代理提问，
    避免主对话侧栏残留永远无人回答的僵尸提问；run_id 未知时交由
    父轮收尾的 cancel_stale_subagent_questions 兜底。
    """
    result: dict[str, Any] | None = None
    try:
        result = await _run_harness_subagent_gated(
            *args, verify_cmds=verify_cmds, acceptance=acceptance, verify_rounds=verify_rounds,
            verify_cmd_timeout_sec=verify_cmd_timeout_sec, origin_turn_ctx_file=origin_turn_ctx_file,
            expected_turn_token=expected_turn_token, **kwargs)
        return result
    finally:
        run_id = ''
        if isinstance(result, dict):
            run_id = str(result.get('run_id') or '')
        run_id = run_id or str(kwargs.get('run_id') or '')
        if run_id:
            with contextlib.suppress(Exception):
                cancel_pending_subagent_questions_for_run(run_id, reason='子代理已结束或已取消')


async def _run_harness_subagent_gated_impl(*args, verify_cmds: list[str] | tuple[str, ...] | str | None = None,
                                      acceptance: str = '', verify_rounds: int | None = None,
                                      verify_cmd_timeout_sec: float | None = None,
                                      origin_turn_ctx_file: str = '', expected_turn_token: str = '',
                                      **kwargs) -> dict[str, Any]:
    """执行子代理；支持两层超时（单步活跃超时 + 整单上限），以及子代理侧客观验收与同侧只读盲审闭环。"""
    bound = _ONCE_SIGNATURE.bind(*args, **kwargs)
    bound.apply_defaults()
    params = dict(bound.arguments)
    params['origin_turn_ctx_file'] = str(origin_turn_ctx_file or '').strip()
    params['expected_turn_token'] = str(expected_turn_token or '').strip()
    upstream_guard = _UpstreamGuard(
        str(params.get('thread_id') or ''), params.get('message_id'), str(params.get('run_id') or ''),
        origin_turn_ctx_file=params['origin_turn_ctx_file'],
        expected_turn_token=params['expected_turn_token'], db=params.get('db'),
    )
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
    # 配置了验收门禁且满足隔离条件时延迟融合：保留沙箱到验收通过或收口时统一落盘。
    gate_isolation_candidate = False
    if gate_active and effective_mode == 'auto':
        gate_isolation_mode = resolve_isolation_mode(
            params.get('db'), params.get('isolation_mode'), workspace_dir=params.get('workspace_dir'))
        gate_isolation_candidate = (
            gate_isolation_mode == 'auto_merge'
            and str(params.get('task_kind') or '').strip().lower() != 'merge_arbiter'
            and not _is_system_protected_workspace(params.get('workspace_dir'))
        )
        if gate_isolation_candidate:
            params['defer_merge'] = True
            params['verify_cmds'] = cmds

    gate_limit = 0
    # 验后残留检测的轮内状态：默认为降级占位；仅当配置了客观验收命令时被真实比对结果覆盖。
    verify_residue: dict[str, Any] = {'added': [], 'clean': True, 'skipped': True}

    def cancelled_by_upstream(base: dict[str, Any], reason: str, history=None) -> dict[str, Any]:
        """构造上游取消终态；不写验收失败，避免覆盖数据库中的中断记录。"""
        final = dict(base or {})
        reason = str(reason or '上游回合已结束')
        final.update(ok=False, status='cancelled', error='子任务已取消', upstream_end_reason=reason)
        final.setdefault('run_id', str(params.get('run_id') or ''))
        if gate_active:
            final['acceptance_gate'] = dict(
                passed=False, rounds=len(history or []), rework_count=max(0, len(history or []) - 1),
                limit=gate_limit, stop_reason=reason, verify_cmds=cmds, acceptance=criteria,
                history=list(history or []), review_run_ids=[],
                verify_residue=dict(verify_residue),
            )
        final['formatted_report'] = f'子代理已取消：{reason}'
        return final

    ended, reason = upstream_guard.check(params.get('db'))
    if ended:
        return cancelled_by_upstream({}, reason)

    result = await _run_harness_subagent_once(**params)
    result_isolation = result.get('isolation') if isinstance(result.get('isolation'), dict) else {}
    isolation_work_dir = (str(result_isolation.get('work_dir') or '')
                          if result_isolation.get('enabled') else '')
    isolation_sandbox_run_id = str(result_isolation.get('sandbox_run_id') or '')
    verify_workspace = isolation_work_dir or params['workspace_dir']
    is_cancelled = params.get('is_cancelled')
    if (not gate_active or not result.get('ok') or result.get('replan_needed')
            or result.get('checkpoint_stopped') or result.get('all_accounts_exhausted')
            or result.get('min_credits_preblocked')
            or (is_cancelled and is_cancelled())):
        return result

    # 硬门禁一：首次执行刚结束，必须在启动任何客观验收命令之前重新确认上游存活。
    upstream_guard.run_id = str(result.get('run_id') or params.get('run_id') or '')
    upstream_guard.mark_recorded()
    ended, reason = upstream_guard.check(params.get('db'))
    if ended or (is_cancelled and is_cancelled()):
        return cancelled_by_upstream(result, reason or '子任务已取消')

    raw_vr = verify_rounds
    if raw_vr is None:
        with _settings_db(params.get('db')) as vr_settings:
            vr_prefs = (vr_settings.get_setting('ui_prefs') or {}) if vr_settings else {}
        if bool(vr_prefs):
            # 数据库已初始化非空 ui_prefs：未单独配置的验收轮次跟随出厂默认，不再回落陈旧环境变量。
            raw_vr = vr_prefs.get('subagent_verify_rounds')
        else:
            # 验收轮次按「显式 > 数据库实时偏好 > 环境变量兜底 > 出厂默认」解析（空白临时库保留 env 兜底兼容单测）。
            raw_vr = _resolve_pref_then_env(vr_prefs.get('subagent_verify_rounds'), 'TAILAI_SUBAGENT_VERIFY_ROUNDS')
    runtime = resolve_subagent_runtime(params.get('db'), dict(
        subagent_verify_rounds=raw_vr,
        subagent_step_timeout=params.get('step_timeout_sec'),
    ))
    limit = runtime['subagent_verify_rounds']
    gate_limit = limit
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
        if rework_idx:
            # 整改轮刚结束后同样先过硬门禁，绝不带着已结束上游进入下一轮验收。
            upstream_guard.run_id = str(last_exec.get('run_id') or '')
            ended, reason = upstream_guard.check(params.get('db'))
            if ended or (is_cancelled and is_cancelled()):
                return cancelled_by_upstream(last_exec, reason or '子任务已取消', rounds_log)
        accumulated_files = list(dict.fromkeys(
            path for item in exec_runs for path in (item.get('changed_files') or [])
        ))
        round_entry: dict[str, Any] = dict(
            round=rework_idx + 1, exec_run_id=last_exec.get('run_id', ''),
            verify_cmds=[], review_run_id='', passed=False, fail_stage='', fail_summary='',
        )
        cmd_ok, cmd_results, cmd_text = True, [], ''
        if cmds:
            # 客观验收命令执行前采集工作区快照，用于命令结束后比对验后新增残留文件。
            before_snap = await asyncio.to_thread(_snapshot_workspace, verify_workspace)
            cmd_ok, cmd_results, cmd_text = await _run_verify_commands(
                cmds, verify_workspace, timeout_sec=cmd_timeout, is_cancelled=is_cancelled,
                upstream_guard=upstream_guard,
                original_workspace_dir=params['workspace_dir'] if isolation_work_dir else None)
            # 执行后再次快照并比对新增文件；任一快照缺失/异常时优雅降级放行，绝不阻断验收主流程。
            verify_residue = _diff_verify_residue(
                before_snap, await asyncio.to_thread(_snapshot_workspace, verify_workspace))
            round_entry['verify_residue'] = dict(verify_residue)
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
        # 未配置客观命令时统一记入降级占位，保持各轮次记录结构一致。
        round_entry.setdefault('verify_residue', dict(verify_residue))

        # 硬门禁二：客观验收结束后，创建二级只读盲审记录前再次强制检查。
        if cmd_ok:
            upstream_guard.run_id = str(last_exec.get('run_id') or '')
            ended, reason = upstream_guard.check(params.get('db'))
            if ended or (is_cancelled and is_cancelled()):
                round_entry.update(fail_stage='cancelled', fail_summary=reason or '子任务已取消')
                rounds_log.append(round_entry)
                return cancelled_by_upstream(last_exec, reason or '子任务已取消', rounds_log)

        review_ok = True
        blind_review_skipped_depth = False
        reviewer_error = ''
        if cmd_ok and criteria:
            if eff_depth >= 1:
                # 深度上限不能替代语义验收：客观命令通过也不得伪报完整验收通过。
                blind_review_skipped_depth = True
                review_ok = False
                skip_detail = f'已达最大嵌套深度，语义盲审已跳过；主审需人工复核验收条件：{criteria}'
                last_fail_stage = '语义盲审'
                last_fail_detail = skip_detail
                stop_reason = '客观命令通过，语义盲审因深度上限跳过，需人工复核验收条件'
                round_entry.update(
                    review_skipped='已达最大嵌套深度，仅执行客观命令',
                    blind_review_skipped_depth=True,
                    verification_status='partially_verified',
                    fail_stage='blind_review_skipped_depth',
                    fail_summary=skip_detail[:600],
                )
                rounds_log.append(round_entry)
                break
            else:
                review_prompt = _build_blind_review_prompt(
                    original_task=original_task, acceptance=criteria, changed_files=accumulated_files,
                    change_summary=str(last_exec.get('change_summary') or ''),
                    diff_excerpt=str(last_exec.get('diff_excerpt') or ''),
                    verify_results=cmd_results, executor_summary=str(last_exec.get('content') or ''),
                    verify_residue=verify_residue,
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
                if isolation_work_dir:
                    # 隔离模式下盲审同样读取隔离副本，避免看不到尚未融合的改动。
                    review_params['workspace_dir'] = verify_workspace
                review_params['defer_merge'] = False
                exec_harness = str(last_exec.get('harness') or '').strip()
                original_harness = str(params.get('harness') or '').strip()
                if exec_harness and (not original_harness or original_harness.startswith('custom_')):
                    # 盲审清空续跑记录后会重读全局默认，必须跟随执行轮实际引擎，避免中途切默认造成串号。
                    review_params['harness'] = exec_harness
                exec_model = str(last_exec.get('model') or '').strip()
                if not str(params.get('model') or '').strip() and exec_model:
                    review_params['model'] = exec_model
                exec_account = str(last_exec.get('account') or '').strip()
                original_account = str(params.get('account') or '').strip()
                if exec_account and (not original_account or original_account != exec_account):
                    # 执行轮可能已替换陈旧账号或发生续跑切号，盲审须继承最终实际账号；不改 effort。
                    review_params['account'] = exec_account
                    if original_account and _is_ignored_cross_engine_account(
                            params.get('db'), original_harness, exec_harness, exec_model, original_account):
                        # 仅陈旧跨引擎账号解除显式锁；真实同引擎切号仍保留调用方显式语义。
                        review_params['explicit_account'] = False
                review_res = await _run_harness_subagent_once(**review_params)
                review_runs.append(review_res)
                round_entry['review_run_id'] = review_res.get('run_id', '')
                ended, reason = upstream_guard.check(params.get('db'))
                if ended or (is_cancelled and is_cancelled()):
                    round_entry.update(fail_stage='cancelled', fail_summary=reason or '子任务已取消')
                    rounds_log.append(round_entry)
                    return cancelled_by_upstream(last_exec, reason or '子任务已取消', rounds_log)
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

        # 硬门禁三：盲审或客观验收未通过后，自动打回续跑前最后强制检查一次。
        upstream_guard.run_id = str(last_exec.get('run_id') or '')
        ended, reason = upstream_guard.check(params.get('db'))
        if ended or (is_cancelled and is_cancelled()):
            return cancelled_by_upstream(last_exec, reason or '子任务已取消', rounds_log)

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
        if isolation_sandbox_run_id:
            # 整改轮次直接复用同一隔离沙箱，最终统一三方融合与清理。
            rework_params['sandbox_run_id'] = isolation_sandbox_run_id
            rework_params['defer_merge'] = True
            rework_params['isolation_mode'] = params.get('isolation_mode', '')
            rework_params['verify_cmds'] = cmds
        original_account = str(params.get('account') or '').strip()
        exec_account = str(last_exec.get('account') or '').strip()
        if original_account and original_account != exec_account and _is_ignored_cross_engine_account(
                params.get('db'), str(params.get('harness') or '').strip(),
                str(last_exec.get('harness') or '').strip(), str(last_exec.get('model') or '').strip(),
                original_account):
            # 整改续跑不得把已被执行轮替换的旧跨引擎账号继续传给上一轮引擎。
            rework_params.update(account='', explicit_account=False)
        next_exec = await _run_harness_subagent_once(**rework_params)
        exec_runs.append(next_exec)
        if (not next_exec.get('ok') or next_exec.get('replan_needed')
                or next_exec.get('checkpoint_stopped') or next_exec.get('all_accounts_exhausted')
                or next_exec.get('min_credits_preblocked')):
            if next_exec.get('error') == '子任务已取消':
                aborted_by_cancel = True
            stop_reason = (next_exec.get('replan_reason') or next_exec.get('error') or '整改轮次提前中止')
            break

    final = dict(exec_runs[-1])
    if not final.get('isolation') and exec_runs and isinstance(exec_runs[0].get('isolation'), dict):
        final['isolation'] = dict(exec_runs[0]['isolation'])
        final.setdefault('isolation_mode', exec_runs[0].get('isolation_mode'))
    files = list(dict.fromkeys(path for item in exec_runs for path in (item.get('changed_files') or [])))
    final['changed_files'] = files
    final['duration_ms'] = (sum(int(item.get('duration_ms') or 0) for item in exec_runs)
                            + sum(int(item.get('duration_ms') or 0) for item in review_runs)
                            + verify_cmd_ms)
    final['tool_count'] = sum(int(item.get('tool_count') or 0) for item in exec_runs)
    if blind_review_skipped_depth:
        final['blind_review_skipped_depth'] = True
        final['verification_status'] = 'partially_verified'
    final['acceptance_gate'] = dict(
        passed=verify_passed,
        blind_review_skipped_depth=blind_review_skipped_depth,
        verification_status=('partially_verified' if blind_review_skipped_depth else
                             ('verified' if verify_passed else 'unverified')),
        rounds=len(rounds_log),
        rework_count=len(exec_runs) - 1,
        limit=limit,
        stop_reason=stop_reason,
        verify_cmds=cmds,
        acceptance=criteria,
        history=rounds_log,
        review_run_ids=[item.get('run_id', '') for item in review_runs],
        verify_residue=dict(verify_residue),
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
        if final.get('ok') and not blind_review_skipped_depth:
            # 深度跳过仅表示验收未完整验证，不把已成功完成的执行本身改判为失败。
            # acceptance_gate.passed 仍为 False，汇报明确要求主审人工复核。
            err_msg = '子任务已取消' if aborted_by_cancel else f'验收未通过（{stop_reason}）：{brief}'
            final['ok'] = False
            final['error'] = err_msg
            _persist_acceptance_failure(params.get('db'), final.get('run_id', ''), err_msg, cancelled=aborted_by_cancel)
        if blind_review_skipped_depth:
            note = (f"【客观命令通过 · 语义盲审因深度上限跳过】{chain_text}；"
                    f"验证状态：partially_verified；主审需人工复核语义验收条件：{criteria}")
        else:
            note = f"【子代理侧验收未通过】{chain_text}；终止原因：{stop_reason or '未通过'}"
        if last_fail_stage and last_fail_detail:
            note += f'\n【末轮失败环节】{last_fail_stage}\n{last_fail_detail[:1800]}'
    final['formatted_report'] = note + '\n' + str(final.get('formatted_report') or final.get('error') or '')
    if verify_passed:
        final['formatted_report'] = _compact_passed_formatted_report(
            final['formatted_report'], run_id=str(final.get('run_id') or ''))
    return final


async def _finalize_gated_isolation_result(result: dict, args, kwargs, verify_cmds) -> dict:
    """验收闭环收口：延迟融合场景统一执行三方融合、落库与沙箱清理。"""
    if not isinstance(result, dict):
        return result
    info = result.get('isolation') if isinstance(result.get('isolation'), dict) else {}
    if not info.get('enabled') or not info.get('deferred_merge'):
        return result
    sandbox_key = str(info.get('sandbox_run_id') or '')
    ctx = _ISOLATION_SANDBOXES.get(sandbox_key)
    try:
        if ctx is None:
            return result
        try:
            bound = _ONCE_SIGNATURE.bind_partial(*args, **kwargs)
            bound.apply_defaults()
            params = dict(bound.arguments)
        except TypeError:
            params = {}
        db = params.get('db')
        workspace_dir = str(params.get('workspace_dir') or info.get('original_workspace') or '')
        run_id = str(result.get('run_id') or params.get('run_id') or '')
        thread_id = str(params.get('thread_id') or '')
        message_id = params.get('message_id')
        task = str(params.get('task') or '')
        status = str(result.get('status') or '')
        should_merge = (
            bool(result.get('ok')) and not result.get('error')
            and not result.get('replan_needed') and not result.get('checkpoint_stopped')
            and status not in ('cancelled', 'error', 'failed')
        )
        if should_merge and workspace_dir:
            sandbox_changes = await asyncio.to_thread(
                workspace_isolation.collect_sandbox_changes, ctx)
            if sandbox_changes.get('changed_files'):
                conflict_policy = str(info.get('conflict_policy') or resolve_conflict_policy(
                    db, workspace_dir=workspace_dir))
                arbiter_depth = min(int(result.get('depth') or 1), 1)
                harness_name = str(result.get('harness') or '')
                model_name = str(result.get('model') or '')
                effort_value = str(result.get('effort') or '')
                account_value = str(result.get('account') or '')
                timeout_value = float(params.get('timeout_sec')
                                      or SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout'])

                async def _launch_arbiter(prompt_text, cwd, conflict_paths):
                    arb_res = await _run_harness_subagent_once(
                        harness_name, prompt_text, str(cwd), 'auto',
                        model=model_name, effort=effort_value, timeout_sec=timeout_value,
                        db=db, thread_id=thread_id, message_id=message_id, parent_run_id=run_id,
                        account=account_value, task_kind='merge_arbiter',
                        allowed_paths=list(conflict_paths or []), isolation_mode='off',
                        conflict_policy=conflict_policy, subagent_depth=arbiter_depth,
                        routing_reason='独立合并裁判（新 AI 裁决冲突）')
                    if not arb_res.get('ok'):
                        raise RuntimeError(str(arb_res.get('error') or '合并裁判子代理执行失败'))
                    return {'text': arb_res.get('content') or '', 'model': arb_res.get('model') or ''}

                gate_passed = bool((result.get('acceptance_gate') or {}).get('passed'))
                with _writable_merge_db(db) as writable_db:
                    merge_result = await _finalize_sandbox_merge(
                        writable_db, workspace_dir, ctx, sandbox_changes,
                        run_id=run_id, thread_id=thread_id, message_id=message_id,
                        task=task, change_summary=str(result.get('change_summary') or ''),
                        conflict_policy=conflict_policy, verify_cmds=verify_cmds,
                        launcher=_launch_arbiter, verify_passed=gate_passed)
                    if merge_result:
                        _attach_merge_summary_to_result(result, merge_result, ctx.isolation_mode)
                        await _persist_result_merge_metrics(writable_db, run_id, result)
    finally:
        if ctx is not None:
            with contextlib.suppress(Exception):
                await asyncio.to_thread(workspace_isolation.cleanup_sandbox, ctx)
            _ISOLATION_SANDBOXES.pop(sandbox_key, None)
    return result


async def _run_harness_subagent_gated(*args, verify_cmds: list[str] | tuple[str, ...] | str | None = None,
                                      acceptance: str = '', verify_rounds: int | None = None,
                                      verify_cmd_timeout_sec: float | None = None,
                                      origin_turn_ctx_file: str = '', expected_turn_token: str = '',
                                      **kwargs) -> dict[str, Any]:
    """验收闭环入口：执行子代理并在隔离模式下统一收口融合与沙箱清理。"""
    try:
        result = await _run_harness_subagent_gated_impl(
            *args, verify_cmds=verify_cmds, acceptance=acceptance, verify_rounds=verify_rounds,
            verify_cmd_timeout_sec=verify_cmd_timeout_sec, origin_turn_ctx_file=origin_turn_ctx_file,
            expected_turn_token=expected_turn_token, **kwargs)
    except BaseException:
        # 异常路径下也尽力回收本次显式 run_id 对应的延迟融合沙箱。
        try:
            bound = _ONCE_SIGNATURE.bind_partial(*args, **kwargs)
            bound.apply_defaults()
            known_run_id = str(bound.arguments.get('run_id') or '')
        except TypeError:
            known_run_id = ''
        if known_run_id and known_run_id in _ISOLATION_SANDBOXES:
            ctx = _ISOLATION_SANDBOXES.pop(known_run_id, None)
            if ctx is not None:
                with contextlib.suppress(Exception):
                    await asyncio.to_thread(workspace_isolation.cleanup_sandbox, ctx)
        raise
    return await _finalize_gated_isolation_result(result, args, kwargs, verify_cmds)


async def retry_merge_with_arbiter(db, merge_id: str, *, instruction: str = '',
                                   invoke_ai_fn=None, run_verify_fn=None) -> dict:
    """按用户补充指令重建临时合并沙箱，拉起独立新 AI 重新融合验测并原子合入主目录。"""
    mid = str(merge_id or '').strip()
    if not mid:
        return {'ok': False, 'status': 'invalid', 'error': '合并记录编号不能为空'}
    record = None
    try:
        getter = getattr(db, 'get_subagent_merge_record', None)
        if callable(getter):
            record = getter(mid)
    except Exception:
        record = None
    if not isinstance(record, dict):
        return {'ok': False, 'status': 'not_found', 'error': f'未找到合并记录：{mid}'}
    workspace_raw = str(record.get('workspace_dir') or '').strip()
    if not workspace_raw or not Path(workspace_raw).is_dir():
        return {'ok': False, 'status': 'invalid', 'error': '合并记录对应的工作区不存在'}
    conflict_files = [
        str(item).strip() for item in (record.get('conflict_files') or [])
        if str(item).strip()
    ]
    if not conflict_files:
        return {
            'ok': False, 'status': str(record.get('status') or ''),
            'error': '该合并记录没有待裁决冲突文件，无需重试', 'merge_record': record,
        }
    theirs_snap_dir = Path(str(record.get('theirs_snap_dir') or ''))
    base_snap_dir = Path(str(record.get('base_snap_dir') or ''))
    if not str(theirs_snap_dir) or not theirs_snap_dir.is_dir():
        return {'ok': False, 'status': 'invalid', 'error': '缺少 Theirs 快照目录，无法重建合并沙箱'}
    if not str(base_snap_dir) or not base_snap_dir.is_dir():
        return {'ok': False, 'status': 'invalid', 'error': '缺少基线快照目录，无法重建合并沙箱'}
    root = Path(workspace_raw).resolve()
    snap_root = _merge_snap_root(db, root)
    merge_root = snap_root / 'merges' / mid
    synthetic_ctx = workspace_isolation.SandboxContext(
        run_id=f'{mid}_retry',
        workspace_dir=root,
        sandbox_root=snap_root,
        sandbox_dir=merge_root,
        work_dir=theirs_snap_dir,
        base_dir=base_snap_dir,
        isolation_mode=str(record.get('isolation_mode') or 'copy'),
        is_git=False,
        base_manifest={},
        allowed_paths=[],
        created_at=time.time(),
    )
    added, modified, deleted = [], [], []
    for rel in conflict_files:
        ours_path = root / rel
        theirs_path = theirs_snap_dir / rel
        if theirs_path.is_file() and not theirs_path.is_symlink():
            if ours_path.is_file() and not ours_path.is_symlink():
                modified.append(rel)
            else:
                added.append(rel)
        else:
            deleted.append(rel)
    sandbox_changes = dict(
        added=sorted(added), modified=sorted(modified), deleted=sorted(deleted),
        changed_files=sorted(set(added) | set(modified) | set(deleted)),
        isolation_mode=synthetic_ctx.isolation_mode,
        work_dir=str(theirs_snap_dir), base_dir=str(base_snap_dir),
    )
    run_id = str(record.get('run_id') or '')
    run_task = ''
    run_summary = ''
    try:
        getter = getattr(db, 'get_subagent_run', None)
        if callable(getter) and run_id:
            run_row = getter(run_id)
            if isinstance(run_row, dict):
                run_task = str(run_row.get('task') or '')
                run_summary = str(run_row.get('change_summary') or '')
    except Exception:
        run_task = run_task
    conflict_policy = str(record.get('policy') or DEFAULT_CONFLICT_POLICY)

    async def _default_launcher(prompt_text, cwd, conflict_paths):
        cfg = {}
        try:
            cfg = resolve_default_subagent_config(db, strict=False) or {}
        except Exception:
            cfg = {}
        arb_res = await _run_harness_subagent_once(
            str(cfg.get('harness') or 'codex'), prompt_text, str(cwd), 'auto',
            model=str(cfg.get('model') or ''), effort=str(cfg.get('effort') or ''),
            timeout_sec=float(cfg.get('timeout') or SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout']),
            db=db, thread_id=str(record.get('thread_id') or ''),
            message_id=record.get('message_id'), parent_run_id=run_id,
            account=str(cfg.get('account') or ''), task_kind='merge_arbiter',
            allowed_paths=list(conflict_paths or []), isolation_mode='off',
            conflict_policy=conflict_policy, subagent_depth=0,
            routing_reason='用户补充指令重新融合裁决')
        if not arb_res.get('ok'):
            raise RuntimeError(str(arb_res.get('error') or '合并裁判子代理执行失败'))
        return {'text': arb_res.get('content') or '', 'model': arb_res.get('model') or ''}

    with _writable_merge_db(db) as writable_db:
        merge_result = await _finalize_sandbox_merge(
            writable_db, str(root), synthetic_ctx, sandbox_changes,
            run_id=run_id, thread_id=str(record.get('thread_id') or ''),
            message_id=record.get('message_id'), task=run_task,
            change_summary=run_summary, started_at=record.get('created_at'),
            conflict_policy=conflict_policy, user_instruction=str(instruction or ''),
            invoke_ai_fn=invoke_ai_fn,
            launcher=_default_launcher if invoke_ai_fn is None else None,
            run_verify_fn=run_verify_fn, existing_merge_id=mid, is_retry=True,
            backup_tag=f'retry_{int(time.time() * 1000)}')
    if not merge_result:
        return {'ok': True, 'status': 'no_changes', 'merge_id': mid, 'merge_record': record}
    final_status = str(merge_result.get('status') or '')
    return {
        'ok': final_status in ('clean_merged', 'arbiter_merged'),
        'status': final_status,
        'merge_id': str(merge_result.get('merge_id') or mid),
        'arbiter_decision': str(merge_result.get('arbiter_decision') or ''),
        'arbiter_rationale': str(merge_result.get('arbiter_rationale') or ''),
        'high_risk_reasons': list(merge_result.get('high_risk_reasons') or []),
        'pre_merge_snap_dir': str(merge_result.get('pre_merge_snap_dir') or ''),
        'theirs_snap_dir': str(merge_result.get('theirs_snap_dir') or ''),
        'merge_record': merge_result.get('record'),
    }


def _parse_ask_question_payload(raw: str) -> dict:
    """解析 --ask-question 参数：支持 JSON 对象/数组或纯文本提问。"""
    text = str(raw or '').strip()
    if not text:
        raise ValueError('--ask-question 内容不能为空')
    if text.startswith('{') or text.startswith('['):
        try:
            data = json.loads(text)
        except (ValueError, RecursionError) as exc:
            raise ValueError(f'--ask-question JSON 解析失败：{exc}') from exc
        if isinstance(data, list):
            data = {'questions': data}
        if not isinstance(data, dict):
            raise ValueError('--ask-question JSON 必须是对象或数组')
        questions = data.get('questions')
        if not isinstance(questions, list) or not questions:
            raise ValueError('--ask-question JSON 缺少有效的 questions 列表')
        return data
    # 纯文本退化为单题文本提问，子代理无需手工构造 JSON。
    return {'questions': [{'id': 'q1', 'header': '补充信息', 'question': text,
                           'input_kind': 'text', 'allow_other': True}]}


def _handle_ask_question_cli(args) -> int:
    """--ask-question 冒泡提问入口：落盘提问并阻塞等待主对话用户回答，结果以 JSON 打印到 stdout。

    等待超时、收到终止信号或进程异常退出时，都会把仍处 pending 的提问就地取消，
    防止主对话侧栏残留僵尸待回答项。
    """
    payload = _parse_ask_question_payload(getattr(args, 'ask_question', ''))
    parent_thread = str(getattr(args, 'parent_thread', '') or os.environ.get('TAILAI_PARENT_THREAD_ID') or '').strip()
    run_id = str(getattr(args, 'run_id', '') or os.environ.get('TAILAI_SUBAGENT_RUN_ID') or '').strip()
    raw_timeout = getattr(args, 'timeout', None)
    try:
        wait_sec = float(raw_timeout) if raw_timeout else 300.0
    except (TypeError, ValueError):
        wait_sec = 300.0
    wait_sec = max(1.0, min(wait_sec, 3600.0))
    record = subagent_questions.create_subagent_question(
        parent_thread, run_id, payload.get('questions'),
        run_label=str(payload.get('run_label') or payload.get('title') or ''),
        engine=str(payload.get('engine') or ''),
        timeout_sec=wait_sec)
    qid = str(record.get('id') or '')

    got_signal: list[int] = []

    def _flag(signum, _frame):
        got_signal.append(signum)

    restored: list[tuple[int, Any]] = []
    for sig in _CANCEL_SIGNALS:
        try:
            restored.append((sig, signal.signal(sig, _flag)))
        except (ValueError, OSError, NotImplementedError):
            # 非主线程（单测 to_thread）或平台不支持时忽略，仅依赖超时兜底。
            pass
    try:
        result = subagent_questions.wait_for_subagent_answer(
            qid, timeout_sec=wait_sec, cancel_check=lambda: bool(got_signal))
    finally:
        for sig, old_handler in restored:
            with contextlib.suppress(Exception):
                signal.signal(sig, old_handler)
        # 异常退出兜底：仍处 pending 的提问就地取消，防止僵尸待回答。
        with contextlib.suppress(Exception):
            leftover = subagent_questions.get_subagent_question(qid)
            if leftover and leftover.get('status') == subagent_questions.STATUS_PENDING:
                subagent_questions.cancel_subagent_question(qid, reason='ask-question 进程退出')
    answer_payload = dict(question_id=qid, parent_thread_id=parent_thread, run_id=run_id,
                          action=str(result.get('action') or ''),
                          answers=dict(result.get('answers') or {}),
                          note=str(result.get('note') or ''))
    print(json.dumps(answer_payload, ensure_ascii=False))
    return 0 if answer_payload['action'] in ('submit', 'skip', 'decline') else 1


def _make_advisor_runner(db, workspace_dir: str):
    """构造顾问位专用单轮只读零工具薄 runner：强制 plan 只读评审，禁写工具与完整验收闭环。"""
    def runner(*, prompt: str, engine: str = '', model: str = ''):
        async def _once():
            return await _run_harness_subagent_once(
                str(engine or 'claude'), prompt, workspace_dir, 'plan',
                model=str(model or ''), effort='', timeout_sec=300.0, db=db,
                permission_mode='plan', read_only=True, task_kind='review',
                subagent_depth=0, run_id='', routing_reason='稀缺顾问位单轮只读征询')
        result = asyncio.run(_once())
        if not result.get('ok'):
            raise RuntimeError(str(result.get('error') or '顾问执行器运行失败'))
        return str(result.get('content') or '')
    return runner


def _handle_advisor_cli(args, db, parser) -> int:
    """--advisor-gate 独立顾问薄入口：账本与校验全部复用 modules/advisor_gate，本函数只做参数接线。

    简报文本从 positional task 或 stdin 读取；dry_run 直接输出 JSON 预检，不扣减名额；
    正式调用经单轮只读零工具薄 runner 执行，结果以 JSON 打印，
    ok=True 返回退出码 0，否则返回 2。
    """
    from . import advisor_gate  # 局部按需导入：顾问守卫属可选增强，不加重常规子代理链路的导入负担
    brief_text = str(getattr(args, 'task', '') or '')
    if not brief_text.strip() and not sys.stdin.isatty():
        # 未提供 positional 简报时从 stdin 读取纯文本（管道传入）。
        brief_text = sys.stdin.read()
    event_id = str(getattr(args, 'advisor_event_id', '') or '').strip()
    if not event_id:
        # 幂等事件 ID 缺省按时间戳 + 随机后缀生成，保证同秒内多次调用也不冲突。
        event_id = f"advisor-{time.strftime('%Y%m%d%H%M%S')}-{uuid.uuid4().hex[:8]}"
    runtime = resolve_advisor_runtime(db)
    result = advisor_gate.consult_advisor(
        db,
        event_id=event_id,
        gate=str(args.advisor_gate),
        brief_text=brief_text,
        reason=str(getattr(args, 'advisor_reason', '') or ''),
        override=bool(getattr(args, 'advisor_override', False)),
        advisor_remaining_pct=getattr(args, 'advisor_remaining_pct', None),
        dry_run=bool(getattr(args, 'advisor_dry_run', False)),
        runner=None if getattr(args, 'advisor_dry_run', False) else _make_advisor_runner(db, str(args.cwd or os.getcwd())),
    )
    # 透出本次生效的顾问位运行参数（夹取结果），便于调用方核对。
    result['runtime'] = dict(runtime)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get('ok') else 2


def main():
    global _IS_STANDALONE_CLI, _RUNNER_IDENTITY_CACHE, _CLI_TURN_CTX_FILE
    # 独立 CLI 入口重置身份缓存；包内调用仍默认标记为 in_process。
    previous_cli_mode = _IS_STANDALONE_CLI
    previous_turn_ctx_file = _CLI_TURN_CTX_FILE
    _IS_STANDALONE_CLI = True
    _RUNNER_IDENTITY_CACHE = None
    # 先捕获原始上下文路径，再展开字段并剥离变量，避免路径泄漏给非受控子进程。
    origin_turn_ctx_file = str(os.environ.get(TURN_CTX_FILE_ENV) or '').strip()
    _CLI_TURN_CTX_FILE = origin_turn_ctx_file
    try:
        apply_turn_context_to_env(os.environ)
        os.environ.pop(TURN_CTX_FILE_ENV, None)
        return _main_with_cli_identity(origin_turn_ctx_file)
    finally:
        _IS_STANDALONE_CLI = previous_cli_mode
        _CLI_TURN_CTX_FILE = previous_turn_ctx_file
        _RUNNER_IDENTITY_CACHE = None


def _main_with_cli_identity(origin_turn_ctx_file: str):
    parser = argparse.ArgumentParser(description='CrewDeck 原生子代理')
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
    parser.add_argument('--advisor-gate', choices=('visual_or_tone', 'major_plan_fork', 'rework_arbitration'), default='',
                        help='稀缺顾问位关口：传入后走独立顾问薄入口（单轮只读零工具征询），不再执行常规子代理任务')
    parser.add_argument('--advisor-event-id', default='', help='顾问调用幂等事件 ID（缺省按时间戳自动生成）')
    parser.add_argument('--advisor-reason', default='', help='本次征询原因说明（透明记账用）')
    parser.add_argument('--advisor-override', action='store_true', help='越过顾问位预算/熔断拦截破格放行（仍透明记账）')
    parser.add_argument('--advisor-dry-run', action='store_true', help='演练模式：仅预检与组装提示词，不扣减名额、不落账本')
    parser.add_argument('--advisor-remaining-pct', type=float, default=None, help='顾问账户余额百分比（熔断判定输入；未知则不传）')
    parser.add_argument('--json', action='store_true')
    parser.add_argument('--resume', default='')
    parser.add_argument('--handoff', default='')
    parser.add_argument('--task-kind', choices=_TASK_KINDS, default='implement')
    parser.add_argument('--allowed-paths', default='')
    parser.add_argument('--isolation-mode', default='',
                        help='并行写隔离模式：off（退回排队写锁）或 auto_merge（默认隔离副本并行写）')
    parser.add_argument('--conflict-policy', default='',
                        help='冲突裁决策略：auto_last_intent / auto_compat_only / manual')
    parser.add_argument('--read-only', action='store_true')
    parser.add_argument('--inspect', default='')
    parser.add_argument('--full', action='store_true', help='配合 --inspect 输出指定运行的完整未截断回复正文')
    parser.add_argument('--file', default='')
    parser.add_argument('--list', action='store_true')
    parser.add_argument('--ask-question', default='',
                        help='JSON 或文本形式的冒泡提问：创建提问后阻塞等待主对话用户回答，结果以 JSON 打印到 stdout')
    parser.add_argument('--parent-thread', default='',
                        help='冒泡提问归属的父会话线程 ID（缺省读环境变量 TAILAI_PARENT_THREAD_ID）')
    parser.add_argument('--run-id', default='',
                        help='本次子代理运行 ID（缺省读环境变量 TAILAI_SUBAGENT_RUN_ID），用于提问溯源与退出清理')
    parser.add_argument('task', nargs='?')
    args = parser.parse_args()
    with _settings_db(None) as db, ea.inherited(db, os.environ):
        # 保持旧 _main 钩子签名；真实入口从模块级快照取得同一路径。
        return _main(args, parser, db)


def _main(args, parser, db, *, origin_turn_ctx_file: str = ''):
    origin_turn_ctx_file = str(origin_turn_ctx_file or _CLI_TURN_CTX_FILE or '').strip()
    if args.list:
        print(json.dumps(list_available_harnesses(db), ensure_ascii=False, indent=2))
        return 0
    if args.inspect:
        try:
            run = inspect_run_output(db, args.inspect)
            content = str(run.get('content') or '')
            if getattr(args, 'full', False):
                print(content)
                return 0
            output = inspect_run_diff(db, args.inspect, args.file)
            if not args.file and output == '本轮没有可查看的差异' and content:
                print(f"【无文件变更 · 完整输出】{args.inspect}")
                print(content)
            else:
                print(output)
                if not args.file and run.get('file_changes') and content:
                    print(f'查看完整回复正文：{_report_inspect_hint(args.inspect, full=True)}')
            return 0
        except ValueError as exc:
            parser.error(str(exc))
    if str(getattr(args, 'ask_question', '') or '').strip():
        # 冒泡提问专用通道：不读 stdin、不启动引擎，创建提问后阻塞等待主对话回答。
        try:
            return _handle_ask_question_cli(args)
        except ValueError as exc:
            parser.error(str(exc))
    if str(getattr(args, 'advisor_gate', '') or '').strip():
        # 稀缺顾问位独立薄入口：不走常规子代理任务链路，直接复用 modules/advisor_gate 的校验与账本。
        try:
            return _handle_advisor_cli(args, db, parser)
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
        thread_override = {}
        if args.resume:
            # 续跑配置尚未解析引擎，需用上一轮实际引擎判定陈旧账号，不能拿空 harness 猜默认引擎。
            prev = _previous_run(db, args.resume)
            ignored_account = bool(prev and not args.harness.strip() and account.strip()
                and _is_ignored_cross_engine_account(
                    db, args.harness, prev.get('harness') or config['harness'],
                    args.model or prev.get('model') or '', account))
            options['resume_run_id'] = args.resume
        else:
            ignored_account = _is_ignored_cross_engine_account(
                db, args.harness, config['harness'], config['model'], account)
            effective_cli_account = '' if ignored_account else account.strip()
            if not args.harness.strip() and not effective_cli_account:
                thread_override = _resolve_thread_subagent_override(db)
        override_locked_account = (
            bool(thread_override)
            and thread_override.get('account_locked') is True
            and bool(thread_override.get('account'))
            and bool(config.get('account'))
        )
        override_auto_account = (
            bool(thread_override)
            and thread_override.get('account_locked') is False
        )
        if override_auto_account:
            # 会话显式设为自动账号时，阻止执行器再次回读全局账号锁定表。
            options['ignore_global_account_lock'] = True
        if getattr(args, 'handoff', ''):
            # 主审给定的结构化交接计划透传给子代理，放在任务最前面。
            options['handoff'] = args.handoff
        if args.allowed_paths or args.read_only or args.task_kind != 'implement':
            options.update(allowed_paths=args.allowed_paths or None, read_only=args.read_only, task_kind=args.task_kind)
        if str(getattr(args, 'isolation_mode', '') or '').strip():
            options['isolation_mode'] = str(args.isolation_mode).strip()
        if str(getattr(args, 'conflict_policy', '') or '').strip():
            options['conflict_policy'] = str(args.conflict_policy).strip()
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
                for signum in _CANCEL_SIGNALS:
                    with contextlib.suppress(NotImplementedError, RuntimeError):
                        loop.add_signal_handler(signum, cancel, signum)
                        handlers.callback(loop.remove_signal_handler, signum)
                try:
                    result = await run_harness_subagent(config['harness'], task, args.cwd, args.mode,
                        config['model'], config['effort'], config['timeout'], db=db,
                        is_cancelled=lambda: cancelled_by_signal is not None,
                        # 明确告知是否由命令行 --account 或会话 account_locked=True 显式锁定；
                        # 已忽略的旧跨引擎账号不算显式锁定。
                        explicit_account=(bool(account.strip()) and not ignored_account) or override_locked_account,
                        origin_turn_ctx_file=origin_turn_ctx_file,
                        **({'account': config['account']} if config.get('account') else {}), **options)
                except asyncio.CancelledError:
                    if cancelled_by_signal is None:
                        raise
                    result = None
                return result, cancelled_by_signal

        result, cancelled_by_signal = asyncio.run(run_cli())
        if isinstance(result, dict):
            # 子代理结束即清理该 run_id 下遗留的未决冒泡提问，防止僵尸待回答（幂等）。
            with contextlib.suppress(Exception):
                cancel_pending_subagent_questions_for_run(str(result.get('run_id') or ''))
        if cancelled_by_signal is not None:
            return 128 + cancelled_by_signal
    except ValueError as exc:
        parser.error(str(exc))
    print(json.dumps(result, ensure_ascii=False) if args.json else result.get('formatted_report') or result['error'])
    return int(not result['ok'])


if __name__ == '__main__':
    sys.exit(main())
