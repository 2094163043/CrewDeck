from __future__ import annotations

import asyncio
import contextlib
import hashlib
import inspect
import json
import logging
import math
import os
try:
    import pwd
except ImportError:
    pwd = None
import re
import shlex
import shutil
import signal
import time
import uuid
from collections.abc import Iterable
from copy import deepcopy
from functools import wraps
from pathlib import Path
from typing import Any, Callable
from weakref import WeakValueDictionary

from . import account_failover as af
from . import account_model_sync as ams
from . import embedded_engines, engine_accounts as ea
from . import cli_platform
from . import config as hub_config
from . import cli_discovery as cd, mcp_skills_hub as msh
from . import local_media
from . import gateway_bridge as gb
from . import workspace_isolation
from .workspace_merge_policy import resolve_workspace_merge_policy
from . import compaction_reader, host_metrics, inbox_core, interactive_questions, memory_core, slash_commands, subagent_questions
from .agy_acp_server import agy_upstream_efforts, run_agy_acp_server

# 保留原始引用，用于识别外部 monkeypatch cli_runners.run_agy_acp_server 的兼容路径。
_ORIGINAL_AGY_RUN_ACP_SERVER = run_agy_acp_server
from .config import ENGINE_SPECS, HOME_DIR, ensure_workspace, is_workbuddy_engine, workbuddy_engine_site
from .context_bridge import TurnContextPlan, prepare_turn_context, apply_checkpoint
from .attachments import acquire_upload_dirs, release_upload_dirs
from . import workbuddy_models as wb
from . import pi_model_catalog as pmc
from . import readonly_policy
from .turn_control import TURN_CTX_FILE_ENV, TurnControl, ensure_pool_adapters_registered
from .acp_runtime import (
    connection_for_pid, get_pool_adapter, is_pool_draining, iter_pool_adapters,
    resolve_live_callable, scan_turn_token_pids,
)
from .codex_server import compact_codex_thread, compact_text, discover_codex_models, run_codex_server

# 保留原始引用，用于识别外部 monkeypatch cli_runners.run_codex_server 的兼容路径。
_ORIGINAL_CODEX_RUN_SERVER = run_codex_server
from .config import DEFAULT_WORKSPACES
from .workbench_ops import local_rules_text, resolve_allowed_workspace
from .swr import Snapshot
from .spaces_core import SpacesManager
from .telemetry_core import build_stage_metrics
from .streaming_slim import compact_streaming_stage_metrics, compact_streaming_tools
from .subagent_activity import attach_subagent_lock_wait
from .usage_core import has_local_auth
from .custom_providers import (
    LiveBudgetGuard,
    ProviderBudgetStopped,
    get_custom_provider,
    get_glm_config,
    get_kimi_config,
    provider_budget_error,
    run_openai_chat_agent_turn,
)
from .db import HubDatabase
from .thread_titles import first_turn_title as _thread_first_turn_title, schedule_auto_title, remember_thread_workbuddy_context
from .exit_proxy import LocalExitProxyRouter
from .usage_core import (
    context_catalog, window_tokens,
    estimate_text_tokens,
    estimate_turn_cost_usd,
    inspect_kimi_local_auth,
    inspect_workbuddy_local_auth,
    build_agy_auto_compact_override_env,
    get_auto_compact_threshold_pct,
    resolve_model_window_tokens,
    compute_auto_compact_token_limit,
)

ANSI_RE = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")


def _strip_workspace_title_prefix(title: str, workspace_dir: str = '') -> str:
    """剥离首句标题开头与当前工作区同名的冗余前缀（如 demo-panel）。"""
    if not isinstance(title, str) or not title:
        return title
    ws = str(workspace_dir or '').strip().replace('\\', '/').rstrip('/')
    name = ws.rsplit('/', 1)[-1].strip() if ws else ''
    if not name or name in ('.', '..'):
        return title
    match = re.match(r'^\s*' + re.escape(name) + r'(?:\s*的\s*|[\s:：\-—–/·|]+|$)', title, re.I)
    if not match:
        return title
    rest = title[match.end():].strip()
    if not rest or sum(ch.isalnum() for ch in rest) < 2:
        return title
    return rest


def first_turn_title(text: str, attachments=None, workspace_dir: str = '') -> str:
    """兼容调用方传入工作区目录的首句标题提炼，剥离与工作区同名的冗余前缀。"""
    return _strip_workspace_title_prefix(_thread_first_turn_title(text, attachments), workspace_dir)
POST_EXIT_STREAM_DRAIN_SECONDS = 1.5
CANCEL_STREAM_DRAIN_SECONDS = 0.2
TURN_TOKEN_ENV = 'TAILAI_TURN_TOKEN'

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
# send 返回最多短暂等待工作区快照完成（保持快照就绪时的 can_restore_workspace 同步可见），
# 超时后快照继续在后台与 CLI 启动并行完成并正常落库。
_WORKSPACE_SNAPSHOT_RETURN_GRACE_SECONDS = 0.15


# 主聊天流心跳/停止广播的子代理摘要白名单：与 http_routes 的 slim 契约保持一致，
# 仅保留卡片展示所需轻量字段，避免全文 task、巨型 stage_metrics 及敏感键外泄。
_SUBAGENT_STREAM_SLIM_KEYS = (
    'id', 'thread_id', 'message_id', 'parent_run_id', 'root_run_id', 'resumed_from_run_id',
    'depth', 'harness', 'harness_name', 'model', 'effort', 'permission_mode', 'exit_id',
    'status', 'round_index', 'max_rounds', 'task_kind', 'routing_reason', 'lock_wait',
    'task_preview', 'error_text', 'duration_ms', 'tool_count', 'changed_files_count',
    'input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd',
    'child_count', 'activity_kind', 'activity_text', 'created_at', 'updated_at', 'finished_at',
)
_SUBAGENT_STREAM_TASK_MAX_CHARS = 240
_SUBAGENT_STREAM_METRICS_KEYS = ('cost_known', 'cost_usd', 'total_tokens', 'account_id', 'account_label')
_SUBAGENT_STREAM_SENSITIVE_KEYS = frozenset({
    'access_token', 'accesstoken', 'token', 'uid', 'api_key', 'apikey', 'cookie', 'endpoint',
})


def _scrub_subagent_stream_fields(value):
    """S6：递归剔除广播载荷中的敏感字段，且不原地修改入参。"""
    if isinstance(value, dict):
        return {
            key: _scrub_subagent_stream_fields(item)
            for key, item in value.items()
            if str(key).strip().lower().replace('-', '_') not in _SUBAGENT_STREAM_SENSITIVE_KEYS
        }
    if isinstance(value, list):
        return [_scrub_subagent_stream_fields(item) for item in value]
    return value


def _slim_subagent_run_for_stream(run, db=None):
    """裁剪心跳/广播子代理列表：不原地修改入参，剥离全文与巨型遥测并过滤敏感字段。"""
    if not isinstance(run, dict):
        return run
    run = attach_subagent_lock_wait(run, db)
    slim = {key: run[key] for key in _SUBAGENT_STREAM_SLIM_KEYS if key in run}
    if 'task' in run:
        task = run['task']
        if isinstance(task, str) and len(task) > _SUBAGENT_STREAM_TASK_MAX_CHARS:
            preview = run.get('task_preview')
            slim['task'] = (preview if isinstance(preview, str) and preview
                            else task[:_SUBAGENT_STREAM_TASK_MAX_CHARS])
        else:
            slim['task'] = task
    if 'stage_metrics' in run:
        metrics = run['stage_metrics']
        if isinstance(metrics, dict):
            slim_metrics = {key: metrics[key] for key in _SUBAGENT_STREAM_METRICS_KEYS if key in metrics}
            replan = metrics.get('replan')
            if isinstance(replan, dict):
                slim_replan = {key: replan[key] for key in ('needed', 'reason') if key in replan}
                if slim_replan:
                    slim_metrics['replan'] = slim_replan
            checkpoint = metrics.get('checkpoint')
            if isinstance(checkpoint, dict):
                slim_checkpoint = {key: checkpoint[key] for key in ('stopped', 'steer_note') if key in checkpoint}
                if slim_checkpoint:
                    slim_metrics['checkpoint'] = slim_checkpoint
            effort_adj = metrics.get('effort_adjustment')
            if isinstance(effort_adj, dict):
                slim_adj = {key: effort_adj[key] for key in ('requested', 'effective', 'source') if key in effort_adj}
                if slim_adj:
                    slim_metrics['effort_adjustment'] = slim_adj
            slim['stage_metrics'] = slim_metrics
        else:
            slim['stage_metrics'] = metrics
    return _scrub_subagent_stream_fields(slim)


def _record_startup_timing(acc, key: str, ms: float) -> None:
    """把发送启动阶段分段耗时写入累加器 stage_metrics，随遥测落盘可核查。"""
    try:
        value = max(0, int(ms))
        timings = acc.stage_metrics.get('startup_timings')
        if not isinstance(timings, dict):
            timings = {}
            acc.stage_metrics['startup_timings'] = timings
        timings[key] = value
        acc.stage_metrics[key] = value
    except Exception:
        pass


async def _terminate_running_subagents(runs, *, reason='', grace_seconds=2.0) -> int:
    """按运行记录终止子代理进程树，兼容回收模块尚未就绪的情况。"""
    if not runs:
        return 0
    try:
        from . import turn_control
        terminate = getattr(turn_control, 'terminate_subagent_runs_async', None)
        if not callable(terminate):
            return 0
        return int(await terminate(runs, reason=reason, grace_seconds=grace_seconds) or 0)
    except Exception:
        # 清理失败不得改变主回合原有的结束结果。
        return 0


def _is_shared_default_workspace(workspace_dir: str | Path | None) -> bool:
    """判断是否为公共默认远程 AI 空间（workspaces/default）；公共空间承载多任务对话，免除跨对话锁与并发提示。"""
    if not workspace_dir or not DEFAULT_WORKSPACES:
        return False
    try:
        return Path(workspace_dir).resolve() == Path(DEFAULT_WORKSPACES[0]['path']).resolve()
    except OSError:
        return False


_MERGE_RECORD_EVENT_HIDDEN_KEYS = frozenset({
    'pre_merge_snap_dir', 'theirs_snap_dir', 'base_snap_dir', 'workspace_dir',
})


def _sanitize_merge_record_for_event(value: Any) -> Any:
    """递归剔除合并记录中的本机快照与工作区绝对路径字段，供 WS 广播脱敏。"""
    if isinstance(value, dict):
        return {
            key: _sanitize_merge_record_for_event(item)
            for key, item in value.items()
            if str(key) not in _MERGE_RECORD_EVENT_HIDDEN_KEYS
        }
    if isinstance(value, list):
        return [_sanitize_merge_record_for_event(item) for item in value]
    return value


def _find_pids_by_turn_token(turn_token: str) -> list[int]:
    if not turn_token:
        return []
    marker = os.fsencode(f'{TURN_TOKEN_ENV}={turn_token}')
    protected = set()
    pid = os.getpid()
    while pid and pid not in protected:
        protected.add(pid)
        try:
            pid = int(Path(f'/proc/{pid}/stat').read_bytes().rsplit(b')', 1)[1].split()[1])
        except (OSError, IndexError, ValueError):
            return []
    uid = os.geteuid()
    matches = []
    for entry in Path('/proc').iterdir():
        if not entry.name.isdecimal() or int(entry.name) in protected:
            continue
        try:
            if entry.stat().st_uid == uid and marker in (entry / 'environ').read_bytes().split(b'\0'):
                matches.append(int(entry.name))
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
    return matches


def _close_proc_pipes(proc):
    if proc.stdin is not None and not proc.stdin.is_closing():
        proc.stdin.close()
    transport = getattr(proc, '_transport', None)
    if transport is not None:
        for fd in (1, 2):
            pipe = transport.get_pipe_transport(fd)
            if pipe is not None and not pipe.is_closing():
                pipe.close()


async def _terminate_pids_and_pgid(pgid: int | None, extra_pids: Iterable[int], *,
                                   grace_seconds: float = 1.5, turn_token: str = '', turn_tokens: Iterable[str] = (),
                                   first_signal=signal.SIGTERM):
    def send(target, sig):
        try:
            os.kill(target, sig)
            return True
        except (PermissionError, ProcessLookupError):
            return False

    group = {-pgid} if pgid and pgid > 1 and pgid != os.getpgrp() else set()
    targets = group | {pid for pid in extra_pids if pid > 1 and pid != os.getpid()}
    for target in targets:
        send(target, signal.SIGCONT)
    phases = [(signal.SIGTERM, grace_seconds)]
    if first_signal != signal.SIGTERM:
        phases.insert(0, (first_signal, 1.0))
    for sig, grace in phases:
        for target in targets:
            send(target, sig)
        deadline = time.monotonic() + grace
        while targets:
            targets = {target for target in targets if send(target, 0)}
            remaining = deadline - time.monotonic()
            if not targets or remaining <= 0:
                break
            await asyncio.sleep(min(0.05, remaining))
    all_tokens = {str(token) for token in ([turn_token] if turn_token else []) + list(turn_tokens or ()) if token}
    if all_tokens:
        targets.update(scan_turn_token_pids(all_tokens))
        for token in all_tokens:
            targets.update(_find_pids_by_turn_token(token))
    for target in targets:
        send(target, signal.SIGKILL)


def _cli_adapter(engine, *, native_slash=False, compact_only=False):
    spec = ENGINE_SPECS.get(engine, {})
    adapter = spec.get('turn_adapter', spec.get('runtime_adapter', 'one-shot'))
    # 原生斜杠与压缩只对声明不支持的一次性回退引擎生效。
    if spec.get('slash_fallback_one_shot', False) and (native_slash or compact_only):
        return 'one-shot'
    return adapter


def _pool_adapter_for_engine(engine, *, native_slash=False, compact_only=False):
    """按配置适配器解析注册表声明；旧版 adapter_id 别名按引擎/前缀兼容。"""
    adapter = _cli_adapter(engine, native_slash=native_slash, compact_only=compact_only)
    if adapter == 'one-shot':
        return None
    ensure_pool_adapters_registered()
    spec = get_pool_adapter(adapter)
    if spec is not None and spec.supports_pool:
        return spec
    for candidate in iter_pool_adapters():
        if not candidate.supports_pool:
            continue
        if engine in candidate.engines or adapter.startswith(candidate.adapter_id + '-'):
            return candidate
    return None


def _has_gateway_auth(env: dict[str, str]) -> bool:
    """configure_env 成功写入的网关密钥与本地登录凭据等效。"""
    return bool(str(env.get(gb.KEY_ENV) or '').strip())


def _pool_handshake_error(adapter_id: str):
    """返回可平滑回退 one-shot 的适配器握手异常类型。"""
    if adapter_id == 'droid':
        from .droid_acp_server import DroidAcpHandshakeError
        return DroidAcpHandshakeError
    if adapter_id == 'workbuddy':
        from .workbuddy_acp_server import WorkBuddyAcpHandshakeError
        return WorkBuddyAcpHandshakeError
    return None


def _apply_agy_auto_compact_env(env: dict[str, str], db: HubDatabase | None, model: str = '') -> None:
    """按界面偏好设置 AGY 自动压缩覆盖值，默认档位时清除残留环境变量。"""
    override = build_agy_auto_compact_override_env(db, model)
    if override:
        env['AGY_CLI_AUTO_COMPACT_OVERRIDE'] = override
    else:
        env.pop('AGY_CLI_AUTO_COMPACT_OVERRIDE', None)


def _apply_claude_auto_compact_env(env: dict[str, str], db: HubDatabase | None) -> None:
    """按通用百分比偏好注入 Claude 原生自动压缩阈值，关闭时清除残留变量。"""
    pct = get_auto_compact_threshold_pct(db)
    if pct > 0:
        env['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'] = str(pct)
    else:
        env.pop('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', None)


def _codex_auto_compact_cli_args(db: HubDatabase | None, model: str = '') -> list[str]:
    """构建 Codex 原生自动压缩阈值参数，关闭或未达阈值时返回空列表。"""
    pct = get_auto_compact_threshold_pct(db)
    if pct <= 0:
        return []
    window = resolve_model_window_tokens(db, 'codex', model)
    limit = max(32_000, int(round(window * pct / 100.0)))
    return ['-c', f'model_auto_compact_token_limit={limit}']


_CODEX_APP_SERVER_WRAPPERS: dict[tuple[str, str, str], str] = {}


def _codex_app_server_binary(db: HubDatabase | None, model: str = '',
                             binary: str | None = None) -> str:
    """为 Codex app-server 生成注入原生压缩阈值参数的启动包装脚本。

    codex_server._spawn 固定以 [binary, 'app-server', ...] 启动且不在白名单内，
    因此通过运行时包装脚本把 -c 参数前置到真实 CLI，确保主对话 app-server 路径同样生效。
    """
    source = str(binary or ENGINE_SPECS['codex']['binary'])
    args = _codex_auto_compact_cli_args(db, model)
    if not args:
        return source
    runtime = Path(os.environ.get('HUB_RUNTIME_DIR') or hub_config.HUB_RUNTIME_DIR)
    cache_key = (str(runtime), source, args[1])
    cached = _CODEX_APP_SERVER_WRAPPERS.get(cache_key)
    if cached and Path(cached).is_file():
        return cached
    try:
        wrapper_dir = runtime / 'codex-auto-compact'
        wrapper_dir.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256(f'{source}\0{args[1]}'.encode('utf-8')).hexdigest()[:16]
        if cli_platform.is_windows_platform():
            path = wrapper_dir / f'codex-{digest}.cmd'
            content = f'@echo off\r\n"{source}" {args[0]} "{args[1]}" %*\r\n'
        else:
            path = wrapper_dir / f'codex-{digest}.sh'
            content = '#!/bin/sh\n' + (
                f'exec {shlex.quote(source)} {shlex.quote(args[0])} '
                f'{shlex.quote(args[1])} "$@"\n')
        if not path.exists() or path.read_text(encoding='utf-8', errors='ignore') != content:
            path.write_text(content, encoding='utf-8')
            if not cli_platform.is_windows_platform():
                path.chmod(0o700)
        _CODEX_APP_SERVER_WRAPPERS[cache_key] = str(path)
        return str(path)
    except OSError:
        # 包装脚本写入失败时退回原二进制，不能阻断正常回合。
        return source


def _context_used_from_snapshot(snapshot) -> int:
    """从上下文快照中提取有效已用 token 数。"""
    if not isinstance(snapshot, dict):
        return 0
    used = snapshot.get('used')
    if type(used) is int and 0 < used < 2**53:
        return used
    return 0


def _last_step_tokens_from_metrics(metrics) -> int:
    """从阶段指标中提取最新 context_snapshot 或最后一个 API step 的上下文占用。"""
    if not isinstance(metrics, dict):
        return 0
    used = _context_used_from_snapshot(metrics.get('context_snapshot'))
    if used > 0:
        return used
    last = metrics.get('last_api_step')
    if isinstance(last, dict):
        value = last.get('input_tokens')
        if type(value) is int and value > 0:
            return value
    steps = metrics.get('api_steps')
    if isinstance(steps, list):
        for step in reversed(steps):
            if not isinstance(step, dict):
                continue
            value = step.get('input_tokens')
            if type(value) is int and value > 0:
                return value
    stats = metrics.get('ctx_stats')
    if isinstance(stats, list) and len(stats) >= 3:
        value = stats[2]
        if type(value) is int and value > 0:
            return value
    return 0


def _extract_turn_context_tokens(terminal_message=None, acc=None) -> int:
    """提取本轮末步真实活跃上下文 token 数，严禁把多步工具调用输入累计相加。"""
    if isinstance(terminal_message, dict):
        value = _last_step_tokens_from_metrics(terminal_message.get('stage_metrics'))
        if value > 0:
            return value
    if acc is not None:
        value = _last_step_tokens_from_metrics(getattr(acc, 'stage_metrics', None))
        if value > 0:
            return value
        snapshot_used = _context_used_from_snapshot(getattr(acc, 'agy_context_snapshot', None))
        if snapshot_used > 0:
            return snapshot_used
        steps = getattr(acc, 'api_steps', None)
        if isinstance(steps, list):
            for step in reversed(steps):
                if not isinstance(step, dict):
                    continue
                value = step.get('input_tokens')
                if type(value) is int and value > 0:
                    return value
    return 0


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text or "")


_DROID_EFFORT_ORDER = ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')
_DROID_DETAIL_RE = re.compile(
    r'^\s*-\s+(.+?):\s+supports reasoning:\s*(Yes|No);\s*supported:\s*\[([^\]]*)\]',
    re.IGNORECASE,
)


def parse_droid_models(help_text: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    seen = set()
    in_models = False
    in_details = False
    details: dict[str, list[str]] = {}
    for line in strip_ansi(help_text).splitlines():
        stripped = line.strip()
        if not in_models and not in_details:
            if stripped == 'Available Models:':
                in_models = True
            elif stripped == 'Model details:':
                in_details = True
            continue
        if in_models:
            if not stripped or not line[0].isspace():
                in_models = False
                if stripped == 'Model details:':
                    in_details = True
                continue
            match = re.fullmatch(r'\s+([\w:./-]+)\s+(.+?)\s*', line)
            if match and match[1] not in seen:
                rows.append({'id': match[1], 'label': match[2]})
                seen.add(match[1])
            continue
        if in_details:
            if not stripped:
                continue
            if not line[0].isspace():
                break
            m = _DROID_DETAIL_RE.match(line)
            if not m:
                continue
            name = m.group(1).strip()
            supports = m.group(2).strip().lower() == 'yes'
            raw_levels = {item.strip().lower() for item in m.group(3).split(',') if item.strip()}
            if not supports:
                details[name] = ['']
            else:
                levels = [lvl for lvl in _DROID_EFFORT_ORDER if lvl in raw_levels]
                details[name] = ['', *levels] if levels else ['']
    if details:
        for row in rows:
            label = str(row.get('label') or '').strip()
            clean_label = re.sub(r'\s+\(default\)$', '', label, flags=re.IGNORECASE).strip()
            efforts = details.get(label) or details.get(clean_label)
            if efforts is not None:
                row['efforts'] = list(efforts)
    return rows


def _enrich_pi_models(models: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """按 pi_model_catalog 为非默认 Pi 模型补齐真实单模型思考深度。"""
    enriched: list[dict[str, Any]] = []
    for item in models:
        row = dict(item)
        if row.get('id') and 'efforts' not in row:
            row['efforts'] = pmc.pi_model_efforts(str(row['id']))
        enriched.append(row)
    return enriched


def get_runner_user_env() -> tuple[dict[str, str], Callable[[], None] | None]:
    """Run CLIs under dedicated 'tailai' user when root, so claude --dangerously-skip-permissions never blocks."""
    env = os.environ.copy()
    env["LANG"] = "en_US.UTF-8"
    env["LC_ALL"] = "en_US.UTF-8"
    env["NO_COLOR"] = "1"
    env["TERM"] = "dumb"

    preexec: Callable[[], None] | None = None
    default_home = hub_config.get_default_cli_home() if hub_config.is_desktop_local_mode() else HOME_DIR
    if not cli_platform.is_windows_platform() and pwd is not None and not hub_config.is_desktop_local_mode():
        try:
            pw = pwd.getpwnam("tailai")
            default_home = Path(pw.pw_dir)
            env["USER"] = pw.pw_name
            env["LOGNAME"] = pw.pw_name
            if os.geteuid() == 0:
                uid, gid = pw.pw_uid, pw.pw_gid

                def _drop_privs() -> None:
                    os.setsid()
                    os.setgid(gid)
                    os.setuid(uid)

                preexec = _drop_privs
            else:
                preexec = os.setsid
        except KeyError:
            preexec = os.setsid
    env = cli_platform.ensure_runner_env(env, default_home=default_home)
    return env, preexec


def _resolve_default_subagent(db, explicit: str = '') -> str:
    from .subagent_harness import resolve_default_subagent
    value = str(explicit or '').strip() or (db.get_setting('ui_prefs') or {}).get('default_subagent')
    return resolve_default_subagent(str(value or '').strip() or 'codex', db)


def _resolve_default_subagent_config(db, harness='', model='', effort='', timeout=None, review_rounds=None, *, strict=False, account=''):
    from .subagent_harness import resolve_default_subagent_config
    return resolve_default_subagent_config(db, harness=harness, model=model, effort=effort, timeout=timeout, account=account,
                                           review_rounds=review_rounds, strict=strict)


def _ui_prefs_snapshot(db) -> dict[str, Any]:
    """安全读取数据库中的 ui_prefs，异常或空库时返回空字典。"""
    if db is None:
        return {}
    try:
        prefs = db.get_setting('ui_prefs') or {}
    except Exception:
        return {}
    return prefs if isinstance(prefs, dict) else {}


def resolve_subagent_isolation_mode(db=None, isolation_mode=None) -> str:
    """解析并行隔离模式：显式参数 > ui_prefs > 默认 auto_merge。"""
    from .merge_arbiter import normalize_isolation_mode
    value = isolation_mode
    if value is None or (isinstance(value, str) and not value.strip()):
        value = _ui_prefs_snapshot(db).get('subagent_isolation_mode')
    return normalize_isolation_mode(value)


def resolve_subagent_conflict_policy(db=None, conflict_policy=None) -> str:
    """解析冲突裁决策略：显式参数 > ui_prefs > 默认 auto_last_intent。"""
    from .merge_arbiter import normalize_conflict_policy
    value = conflict_policy
    if value is None or (isinstance(value, str) and not value.strip()):
        value = _ui_prefs_snapshot(db).get('subagent_conflict_policy')
    return normalize_conflict_policy(value)


def _subagent_display_label(engine_id: str, db=None) -> str:
    if not engine_id:
        return '（默认子代理无效，请在设置中重新选择）'
    labels = {'codex': 'Codex (codex)', 'claude': 'Claude Code (claude)', 'agy': 'AGY (agy)', 'droid': 'Factory Droid (droid)'}
    if engine_id.startswith('custom_'):
        provider = get_custom_provider(db, engine_id, include_secret=False) if db else None
        return f"{provider['name']} ({engine_id})" if provider else engine_id
    if engine_id in labels:
        return labels[engine_id]
    return ENGINE_SPECS[engine_id]['name'] if engine_id in ENGINE_SPECS else engine_id


def build_subagent_prompt_prefix(permission_mode: str, default_subagent: str, prompt_text: str, *, default_subagent_model='',
        default_subagent_effort='', default_subagent_timeout=None, subagent_label='', delegate_review_rounds=2,
        default_subagent_account='', delegate_max_parallel: int = 4, main_engine: str = '',
        main_model: str = '', main_effort: str = '', main_account: str = '',
        default_subagent_account_locked: bool | None = None, delegate_direct_max_files: int | None = None,
        subagent_step_timeout: int | None = None, subagent_verify_rounds: int | None = None,
        advisor_enabled: bool = False, advisor_harness: str = '',
        db=None, min_usable_credits: float | None = None) -> str:
    from .subagent_harness import clamp_runtime_value
    default_subagent_timeout = clamp_runtime_value('default_subagent_timeout', default_subagent_timeout)
    # 最低可用积分水线：显式传参优先；否则优先展示分渠道 + 倍率缩放摘要，缺失时回退单值读取。
    min_credits_txt = ''
    if min_usable_credits is not None:
        try:
            min_credits_txt = f'{float(min_usable_credits):g} 积分'
        except (TypeError, ValueError):
            min_credits_txt = '15 积分'
    else:
        formatter = getattr(af, 'format_min_usable_credits_summary', None)
        if callable(formatter):
            try:
                summary = str(formatter(db) or '').strip()
            except Exception:
                summary = ''
            if summary:
                min_credits_txt = summary
        if not min_credits_txt:
            min_credits = None
            getter = getattr(af, 'get_min_usable_credits', None)
            if callable(getter):
                try:
                    min_credits = getter(db)
                except Exception:
                    min_credits = None
            if min_credits is None:
                min_credits = getattr(af, 'DEFAULT_MIN_USABLE_CREDITS', 15.0)
            try:
                min_credits_txt = f'{float(min_credits):g} 积分'
            except (TypeError, ValueError):
                min_credits_txt = '15 积分'
    step_timeout = clamp_runtime_value('subagent_step_timeout', subagent_step_timeout)
    verify_rounds = clamp_runtime_value('subagent_verify_rounds', subagent_verify_rounds)
    direct_max = clamp_runtime_value('delegate_direct_max_files', delegate_direct_max_files)
    account = default_subagent_account.strip()
    label = subagent_label or _subagent_display_label(default_subagent)
    # 账号锁定状态决定命令行是否拼接 --account：
    # False 绝不拼接；True 即使 default 也显式锁定；None 维持历史行为。
    if default_subagent_account_locked is True:
        if not subagent_label:
            label += f' · {account}（已锁定）' if account else ''
        account_flag = account
    elif default_subagent_account_locked is False:
        account_flag = ''
    else:
        account_flag = '' if account == ea.DEFAULT else account
        if account and account != ea.DEFAULT and not subagent_label:
            label += f' · {account}'
    # 引擎、模型、深度与超时由主对话注入的 TAILAI_DEFAULT_SUBAGENT_* / TAILAI_SUBAGENT_* 环境变量带给子代理，模板不再手写；
    # 账号仍显式传入，因为是否显式指定账号决定子代理能否自动切号。
    options = f' --account {shlex.quote(account_flag)}' if account_flag else ''
    lock_note = '，账号已锁定' if default_subagent_account_locked is True and account else ''
    description = (f'（模型：{default_subagent_model or "默认"}，思考深度：{default_subagent_effort or "默认"}，'
                   f'单步超时：{step_timeout} 秒，整单上限：{default_subagent_timeout} 秒{lock_note}）')
    if permission_mode == 'delegate':
        from .subagent_harness import delegate_parallel_strategy
        # 交接与早停回交条款：要求结构化派单，子代理早停/收口时主审先裁决再派下一单。
        handoff_note = ('派单尽量按「目标与约束 / 改动步骤 / 验收命令 / 回交条件」组织（可传 --handoff 附交接上下文）；'
                        '若子代理返回 [NEED_REPLAN]、触发连续失败早停或中途收口，主审须先调整方案或裁决阻塞点后再派下一单。')
        cost_note = ('主审降耗硬约束：前置摸底外包：≤3~5 次只读可主审自查；'
                     '涉及 3 个及以上文件、跨模块或超此读取量，先派 1 个只读子代理（--mode plan --read-only）汇总文件路径、关键行号与结构摘要，再拆单派写任务。'
                     '严禁后台轮询：派发 crewdeck-subagent 后不得调用 manage_task / sleep / 定时轮询查进度，直接等待命令返回或系统异步唤醒。'
                     '收口外包：大任务的修单测、静态构建、全量回归与更新 README.txt 作为最后一步收口子单委派（附 --verify-cmd）；'
                     '收到【子代理侧验收通过】后只做极轻量抽查、蓝绿切槽与显式裁决，严禁亲自 edit_file/write_file 修业务或测试代码，也不重跑已通过的整套构建与测试。')
        same_hint = ''
        if main_engine:
            # 同模型同深度轻提示：仅在能力可用时追加，任何异常都不影响既有前缀。
            try:
                from . import subagent_harness as _sh
                checker = getattr(_sh, 'is_same_reviewer_executor', None)
                if callable(checker) and checker(
                        main_engine, main_model, main_effort, default_subagent, default_subagent_model,
                        default_subagent_effort, main_account=main_account, sub_account=default_subagent_account):
                    same_hint = '【提示】当前主审与默认执行子代理为同模型同深度，纯问答可直接回复，简单微调可换更轻子代理或改用读写执行模式避免重复套娃。'
            except Exception:
                same_hint = ''
        if direct_max:
            scope_note = (f'小单直做豁免：预计只改 1~{direct_max} 个文件、无需多路并行、不产生大量日志或测试输出、'
                          '也不涉及数据库结构、防火墙/网络/DNS、凭据、删除数据或线上重启等高风险操作时，主审可直接修改并自测；'
                          f'动手后发现超出该范围，立即停手转为派单。改 {direct_max + 1} 个及以上文件、多路并行、大量日志测试或高风险项一律派单。'
                          '其余编码、修改、排障修复与命令测试')
        else:
            scope_note = '严禁自行修改项目文件或替代子代理执行改动。所有编码、修改、排障修复与命令测试'
        verify_note = (
            f'派单尽量附带验收参数：--verify-cmd "<客观验收命令>"（可多次传入）与 --acceptance "<验收条件>"；'
            f'子代理交卷后由系统自动执行验收命令，命令通过且带验收条件时自动派同侧只读盲审，未通过则直接在子代理侧原会话打回整改（最多 {verify_rounds} 轮），不打扰主对话。'
            if verify_rounds else
            '派单可附带 --verify-cmd "<客观验收命令>" 与 --acceptance "<验收条件>"，交卷后由系统自动核验并将结果随报告返回。'
        )
        # 四段单轴派单提示：每张子单正文固定按「目标与约束 / 改动步骤 / 验收命令 / 回交条件」
        # 单轴四段组织；目标段保留用户原话并显式写 Non-goals 禁止范围，验收段拆分机检与目视。
        axis_note = ('单轴派单四段提示：每张子单按「目标与约束 / 改动步骤 / 验收命令 / 回交条件」四段单轴组织：'
                     '目标与约束段完整保留用户原话，并显式写明 Non-goals 禁止范围（逐条列出本轮禁止改动的文件、模块与行为）；'
                     '改动步骤段按单轴顺序列步骤；验收命令段拆分机检命令（--verify-cmd 客观命令，可自动执行）'
                     '与人工目视项（--acceptance 单列，需人工确认的视觉/交互/文案项）。')
        # 高门槛顾问位三关口提示：仅在显式启用顾问位时追加一行，避免普通会话误消耗稀缺顾问名额。
        advisor_note = ''
        if advisor_enabled:
            advisor_engine_txt = f'（顾问引擎：{advisor_harness.strip()}）' if str(advisor_harness or '').strip() else ''
            advisor_note = ('高门槛顾问位：仅 visual_or_tone / major_plan_fork / rework_arbitration 三关口可调用 '
                            f'crewdeck-subagent --advisor-gate{advisor_engine_txt}（简报限 <=3KB 纯文本），'
                            '其余决策一律不得打扰顾问位。')
        return ('主审子做四步硬契约：1）派单执行。主对话作为主审官，负责需求拆解、只读巡检、明确子任务和验收标准。'
                f'{scope_note}均委派给默认子代理 {label}{description}：'
                f'crewdeck-subagent --cwd "$PWD" --mode auto{options} "<具体任务与验收标准>"'
                '（引擎、模型、思考深度与超时由系统按设置自动带上，无需手写）。'
                f'{verify_note}'
                '若用户明确指定其他引擎（如 @sub:claude），以用户指定为准。'
                '2）客观核验。严禁盲信子代理自述，核对【工作区客观变更】；收到【子代理侧验收通过】报告后做轻量终验与关键 diff 抽查即可，无需重复执行已通过的验收命令。'
                f'3）显式裁决：给出「审查结论：通过」或「审查结论：不通过，打回重做」。不通过必须列整改清单，再派子代理返工，最多自动打回 {delegate_review_rounds} 轮，仍不通过如实列出遗留项。'
                '派单可加 --allowed-paths "路径1,路径2" 限定修改范围；用 --task-kind review 指定只读审查任务，或用 --read-only 盲审。'
                '用 crewdeck-subagent --inspect <会话ID> [--file <路径>] 查看完整本轮净 Diff；打回优先用 crewdeck-subagent --resume <会话ID> "<整改清单>" 原会话续跑并自动升档思考深度。'
                '4）验收通过后简洁汇报审查发现、返工项与最终结果。'
                f'{cost_note}'
                f'账号与渠道边界：积分制付费模型启用最低可用积分水线（{min_credits_txt}，不同渠道与模型倍率按各自积分价值独立计算水线，可在设置中调整，0× 限免模型豁免），'
                '剩余积分低于水线的账号一律视同耗尽并仅在当前渠道内自动切换充足备用账号；'
                '自动切号仅限在当前默认子代理渠道内切换同渠道备用账号并保持原模型；'
                '若当前渠道全部已登录可用账号均已耗尽或均低于最低可用积分水线（或子代理返回「渠道额度已耗尽」停机提示），'
                '严禁继续强跑残血账号、严禁自行查询或擅自改派其他渠道（如 Codex / AGY / Droid / Pi 等），'
                '必须立即停止后续派单并如实向用户汇报当前进度与耗尽状态，由用户决定切换至哪个渠道或模型。'
                f'{handoff_note}{same_hint}{axis_note}{advisor_note}{delegate_parallel_strategy(delegate_max_parallel)}\n')
    if re.search(r'子代理|subagent|harness|@sub:', prompt_text, re.I):
        account_note = f'（{label}）' if account and account != ea.DEFAULT else ''
        return f'子任务可使用 crewdeck-subagent --cwd "$PWD" --mode {permission_mode}{options} "<任务>"{account_note}（{f"默认引擎为 {label}，" if label else ""}也可用 --harness 换其他引擎）。\n'
    return ''


def codex_usage_baseline(codex_home: str, session_id: str) -> dict[str, int] | None:
    """读取续跑前 rollout 里最后一次 token_count 的会话累计用量，作为本轮计费基线。

    Codex 的 `turn.completed` 在续跑时给的是会话累计值，直接记账会把历史轮次重复计入。
    """
    sid = str(session_id or '').strip()
    if not sid or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,127}', sid):
        return None
    root = Path(codex_home or '') / 'sessions'
    if not root.is_dir():
        return None
    baseline = None
    for directory, dirs, files in os.walk(root, followlinks=False):
        dirs.sort(reverse=True)
        for name in sorted(files, reverse=True):
            if not (name.startswith('rollout-') and name.endswith(f'-{sid}.jsonl')):
                continue
            path = Path(directory) / name
            if path.is_symlink() or not path.is_file():
                continue
            try:
                with path.open('r', encoding='utf-8', errors='replace') as stream:
                    for line in stream:
                        try:
                            row = json.loads(line)
                        except ValueError:
                            continue
                        payload = row.get('payload') if isinstance(row, dict) else None
                        if not isinstance(payload, dict) or payload.get('type') != 'token_count':
                            continue
                        total = (payload.get('info') or {}).get('total_token_usage')
                        if isinstance(total, dict):
                            baseline = total
            except OSError:
                continue
    if not isinstance(baseline, dict):
        return None
    # 键名与累加器字段保持一致，便于按字段直接扣减。
    return dict(
        input_tokens=int(baseline.get('input_tokens') or 0),
        output_tokens=int(baseline.get('output_tokens') or 0),
        cached_tokens=int(baseline.get('cached_input_tokens') or 0),
        reasoning_tokens=int(baseline.get('reasoning_output_tokens') or 0),
    )


def _apply_kimi_api_key_env(env: dict[str, str], auth: dict[str, Any], model: str = '', effort: str = '') -> None:
    """将 Kimi API Key 与思考深度注入原生 2.10.0 CLI 环境。"""
    env['KIMI_MODEL_NAME'] = str(model or 'kimi-for-coding')
    env['KIMI_MODEL_API_KEY'] = str(auth.get('token') or '')
    env['KIMI_MODEL_PROVIDER_TYPE'] = 'kimi'
    env['KIMI_MODEL_BASE_URL'] = str(auth.get('base_url') or 'https://api.kimi.com/coding/v1')
    if effort in ('low', 'medium', 'high'):
        env['KIMI_MODEL_THINKING_EFFORT'] = effort
    else:
        env.pop('KIMI_MODEL_THINKING_EFFORT', None)
    # 清理旧版 Kimi -> Claude Code 耦合残留，避免原生 CLI 误读代理认证。
    for key in ('CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN',
                'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'):
        env.pop(key, None)


# WorkBuddy 一次性 -p 的只读白名单与禁提权参数统一由 readonly_policy 提供。


def build_cli_command(
    engine: str,
    prompt: str,
    workspace_dir: str,
    model: str = "",
    effort: str = "",
    permission_mode: str = "auto",
    resume_session_id: str | None = None,
    kimi_mode: str = "oauth",
    env: dict | None = None,
    system_rules: str = '',
    db: HubDatabase | None = None,
    native_slash: bool = False,
    compact_only: bool = False,
) -> tuple[list[str], bytes | None]:
    """Build native CLI command array and optional stdin payload."""
    model = (model or "").strip()
    effort = (effort or "").strip()
    perm = (permission_mode or "auto").strip()
    if engine == 'pi':
        from .embedded_engines import command
        return command(engine, prompt, workspace_dir, model, effort, perm, resume_session_id, os.environ if env is None else env)

    if engine == 'droid':
        cmd = [ENGINE_SPECS[engine]['binary'], 'exec', '-o', 'stream-json', '--cwd', workspace_dir,
               '--use-spec' if perm == 'plan' else '--skip-permissions-unsafe']
        for flag, value in (('-m', model), ('-r', effort), ('-s', resume_session_id)):
            if value:
                cmd.extend([flag, value])
        return [*cmd, *(['--'] if prompt.startswith('-') else []), prompt], None

    if engine == "codex":
        bin_path = ENGINE_SPECS["codex"]["binary"]
        # 仅常规回合注入原生压缩阈值，避免污染 compact_only 与原生斜杠直通调用。
        compact_args = ([] if (native_slash or compact_only)
                        else _codex_auto_compact_cli_args(db, model))
        if resume_session_id:
            cmd = [bin_path, "exec", "resume", "--json", "--skip-git-repo-check"]
            if perm == "plan":
                cmd.extend(["-c", 'sandbox_mode="read-only"'])
            else:
                cmd.append("--dangerously-bypass-approvals-and-sandbox")
            if model:
                cmd.extend(["-m", model])
            if effort:
                cmd.extend(["-c", f'model_reasoning_effort="{effort}"'])
            cmd.extend(compact_args)
            cmd.extend([resume_session_id, "-"])
            return cmd, prompt.encode("utf-8")

        cmd = [bin_path, "exec", "--json", "--skip-git-repo-check", "-C", workspace_dir]
        if perm == "plan":
            cmd.extend(["-s", "read-only"])
        else:
            cmd.append("--dangerously-bypass-approvals-and-sandbox")
        if model:
            cmd.extend(["-m", model])
        if effort:
            cmd.extend(["-c", f'model_reasoning_effort="{effort}"'])
        cmd.extend(compact_args)
        cmd.append("-")
        return cmd, prompt.encode("utf-8")

    if engine in ("claude", "glm"):
        bin_path = ENGINE_SPECS["claude"]["binary"]
        cmd = [
            bin_path,
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
        ]
        if perm == "plan":
            cmd.extend(["--permission-mode", "plan"])
        else:
            cmd.append("--dangerously-skip-permissions")
        if model:
            cmd.extend(["--model", model])
        if effort in ('low', 'medium', 'high', 'max') and engine in ('claude', 'glm'):
            cmd.extend(["--effort", effort])
        if system_rules:
            # Claude 独立系统通道，不把规则拼进 stdin 首句。
            cmd.extend(['--append-system-prompt', system_rules])
        if resume_session_id:
            cmd.extend(["--resume", resume_session_id])
        return cmd, prompt.encode("utf-8")

    if engine == "kimi":
        # 2.10.0 原生单次模式；plan/auto 与 thinking 由 ACP 通道负责。
        cmd = [ENGINE_SPECS["kimi"]["binary"], '-p', prompt, '--output-format', 'stream-json']
        if model:
            cmd.extend(['-m', model])
        if resume_session_id:
            cmd.extend(['-S', resume_session_id])
        return cmd, None

    if engine == "agy":
        bin_path = ENGINE_SPECS["agy"]["binary"]
        cmd = [bin_path, "--output-format", "stream-json"]
        if perm == "plan":
            cmd.extend(["--mode", "plan"])
        elif perm == "managed_auto":
            # 托管 Auto：底层保持 AGY default 权限模式，由权限回调统一审批。
            pass
        else:
            cmd.append("--dangerously-skip-permissions")
        if model:
            cmd.extend(["--model", model])
        if effort and not re.search(r"-(minimal|low|medium|high|xhigh|max|ultra)$|orchestrator", model, re.I):
            cmd.extend(["--effort", effort])
        if resume_session_id:
            cmd.extend(["--resume", resume_session_id])
        cmd.extend(["-p", prompt])
        return cmd, None

    if is_workbuddy_engine(engine):
        bin_path = ENGINE_SPECS[engine]["binary"]
        cmd = [
            bin_path,
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
        ]
        if perm == "plan":
            # 非交互 -p 下 --permission-mode plan 会拒绝只读工具，统一收敛为 dontAsk + 只读白名单。
            readonly_permission = readonly_policy.get_engine_readonly_permission_mode(engine)
            if not readonly_permission:
                raise ValueError(f'{engine} 未声明只读权限模式')
            cmd.extend([
                "--permission-mode", readonly_permission,
                "--allowedTools",
                *readonly_policy.get_engine_readonly_tools(engine),
                *readonly_policy.get_engine_readonly_bash_allowlist(engine),
                "--disallowedTools",
                *readonly_policy.get_engine_readonly_disallowed_tools(engine),
            ])
            readonly_policy.assert_no_forbidden_readonly_flags(cmd)
        else:
            cmd.append("--dangerously-skip-permissions")
        if model:
            cmd.extend(["--model", model])
        if effort:
            cmd.extend(["--effort", effort])
        if resume_session_id:
            cmd.extend(["--resume", resume_session_id])
        return cmd, prompt.encode("utf-8")

    if engine == "deepseek":
        # dsh 官方 headless 兜底通道：仅输出 NDJSON 事件流，正文与错误由调用方解析。
        bin_path = ENGINE_SPECS["deepseek"]["binary"]
        cmd = [bin_path, "--profile", "headless", "--json"]
        if perm == "plan":
            cmd.extend(["--permission-mode", "read-only"])
        else:
            # 自动模式免交互审批，写入范围仍受工作区沙箱约束。
            cmd.extend(["--approval-policy", "never"])
        if resume_session_id:
            cmd.extend(["--session-id", resume_session_id])
        cmd.append(prompt)
        return cmd, None

    raise ValueError(f"未知 CLI 引擎: {engine}")


def _reported_window(selected, model_usage):
    if not isinstance(model_usage, dict):
        return 0
    rows = [(name.strip().casefold(), size) for name, stat in model_usage.items()
            if isinstance(name, str) and isinstance(stat, dict) and (size := window_tokens(stat.get('contextWindow')))]
    def normalized(name):
        return re.sub(r'(?:-(?:20\d{6}|low|medium|high|xhigh))+$', '', name)
    selected = (selected or '').strip().casefold()
    if not selected:
        sizes = {size for _, size in rows}
        return sizes.pop() if len(sizes) == 1 else 0
    base = normalized(selected)
    def priority(row):
        name, size = row
        alias = next((part for part in ('opus', 'sonnet', 'haiku') if part in (base, normalized(name)) and part in base.split('-') and part in normalized(name).split('-')), None)
        return 3 if selected == name else 2 if base == normalized(name) else 1 if alias else 0
    best = max(map(priority, rows), default=0)
    hits = [size for name, size in rows if best and priority((name, size)) == best]
    return hits[0] if len(hits) == 1 else 0


_AGY_THOUGHT_SUFFIX_RE = re.compile(r'-(?:minimal|low|medium|high|xhigh|max|ultra)$', re.I)
_AGY_THOUGHT_LEVELS = frozenset({'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'})


def _agy_has_thought_suffix(model):
    """判断模型名是否带显式思考档位，编排器模型不参与剥离。"""
    return (isinstance(model, str) and 'orchestrator' not in model.casefold()
            and bool(_AGY_THOUGHT_SUFFIX_RE.search(model)))


def _agy_base_model(model):
    """提取 AGY 基础模型名，保留编排器模型和普通模型的原名。"""
    if not _agy_has_thought_suffix(model):
        return model
    return _AGY_THOUGHT_SUFFIX_RE.sub('', model)


def _agy_models_share_context(left, right):
    # 编排器必须严格同名；普通模型仅忽略思考档位与大小写差异。
    if not isinstance(left, str) or not isinstance(right, str):
        return False
    if 'orchestrator' in left.casefold() or 'orchestrator' in right.casefold():
        return left == right
    return bool(left and right and _agy_base_model(left).casefold() == _agy_base_model(right).casefold())


def _extract_thinking_headline(text: str) -> str:
    """优先取最后一个加粗标题，其次取标题行，最后取有意义的短行。"""
    if not isinstance(text, str) or not text.strip():
        return ''

    def clean(value):
        value = value.strip().strip('*').strip()
        return re.sub(r'^[\s\W_]+|[\s\W_]+$', '', value, flags=re.UNICODE).strip()

    for title in reversed(re.findall(r'\*\*([^\n]+?)\*\*', text)):
        headline = clean(title)
        if 2 <= len(headline) <= 80:
            return headline
    for line in reversed(text.splitlines()):
        match = re.match(r'^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$', line)
        if match:
            headline = clean(match.group(1))
            if 2 <= len(headline) <= 80:
                return headline
    for line in reversed(text.splitlines()):
        headline = clean(line)
        if headline and len(headline) <= 64 and not re.fullmatch(r'[-=~`|_*+#]+', headline):
            return headline
    return ''


def _is_plan_tool_title(title: str) -> bool:
    """判断工具标题是否属于规划类工具，避免切断当前思考段落。"""
    return bool(re.match(r'^(?:Tool:\s*)?(?:update_plan|update_steps|TodoWrite)$', str(title or ''), re.IGNORECASE))


# 交互式提问工具名识别正则：与 modules/interactive_questions.py 的 _QUESTION_TOOL_NAMES
# 及前端 static/app.js 的 isQuestionToolEvent 保持同一匹配口径（忽略大小写、兼容常见变体）。
_QUESTION_TOOL_NAME_RE = re.compile(
    r'ask_?question|askuserquestion|request_?user_?input|requestuserinput|elicitation',
    re.IGNORECASE,
)
# 规划类工具名识别正则：兼容模型把 update_steps/TodoWrite/update_focus 与 ask_question 并行调用的场景。
_PLAN_TOOL_NAME_RE = re.compile(r'update_steps|TodoWrite|update_focus', re.IGNORECASE)
# 规划类工具 detail 中的 steps/todos 数组特征（JSON 参数形如 "steps": [...]）。
_PLAN_DETAIL_ARRAY_RE = re.compile(r'["\'](?:steps|todos)["\']\s*:', re.IGNORECASE)


def _tool_event_name_text(tool: dict) -> str:
    """汇总工具事件中可能承载工具名的字段（与前端 name/tool/title/kind 口径一致）。"""
    if not isinstance(tool, dict):
        return ''
    return ' '.join(str(tool.get(field) or '') for field in ('name', 'tool', 'title', 'kind'))


def _is_question_tool_event(tool: dict) -> bool:
    """判断工具事件是否为交互式提问类工具（ask_question/AskUserQuestion/elicitation 等）。"""
    return bool(_QUESTION_TOOL_NAME_RE.search(_tool_event_name_text(tool)))


def _is_plan_tool_event(tool: dict) -> bool:
    """判断工具事件是否为规划类工具（工具名匹配，或 detail 携带 steps/todos 数组参数）。"""
    if not isinstance(tool, dict):
        return False
    if _PLAN_TOOL_NAME_RE.search(_tool_event_name_text(tool)):
        return True
    detail = tool.get('detail')
    return isinstance(detail, str) and bool(_PLAN_DETAIL_ARRAY_RE.search(detail))


def _consume_brief_prefix(text: str, pos: int, norm_brief: str) -> int | None:
    """从 text[pos:] 开头按归一化空白规则匹配 brief 前缀。

    匹配成功返回消费后的新偏移（还原到原文本位置，保证 tail 原文含换行结构不被破坏），
    失败返回 None。归一化空格要求原文对应位置至少存在一个空白字符；
    每条 brief 匹配起点允许跳过一段被归一化折叠的空白（如两条 brief 之间的空行）。
    """
    index = pos
    length = len(text)
    need_space = False
    for offset, ch in enumerate(norm_brief):
        if ch == ' ':
            need_space = True
            continue
        if need_space:
            # brief 内部的归一化空格要求原文必须出现空白
            if index >= length or not text[index].isspace():
                return None
            while index < length and text[index].isspace():
                index += 1
            need_space = False
        elif offset == 0 and index < length and text[index].isspace():
            # 每条 brief 匹配起点允许跳过一段空白（如两条 brief 之间的空行）
            while index < length and text[index].isspace():
                index += 1
        if index >= length or text[index] != ch:
            return None
        index += 1
    return index


def strip_prepended_question_briefs(content: str, trace_stream: list[dict] | None) -> str:
    """剥离正文头部被旧版终态收口前置拼接的提问前说明（question_brief）。

    按轨迹时间序提取全部已打标的 question_brief 文本并去重，使用空白归一化
    前缀匹配依次推进消费游标；仅返回余下的最终结论，若正文只有说明则返回空串。
    """
    text = content if isinstance(content, str) else ''
    if not text or not isinstance(trace_stream, list):
        return text
    briefs: list[str] = []
    seen_ids: set[str] = set()
    seen_texts: set[str] = set()
    for item in trace_stream:
        if not isinstance(item, dict):
            continue
        if item.get('kind') != 'commentary' or not item.get('question_brief'):
            continue
        brief = str(item.get('text') or '').strip()
        if not brief:
            continue
        entry_id = str(item.get('id') or '')
        if entry_id and entry_id in seen_ids:
            continue
        if brief in seen_texts:
            continue
        if entry_id:
            seen_ids.add(entry_id)
        seen_texts.add(brief)
        briefs.append(brief)
    if not briefs:
        return text
    cursor = 0
    for brief in briefs:
        norm_brief = re.sub(r'\s+', ' ', brief).strip()
        consumed = _consume_brief_prefix(text, cursor, norm_brief)
        if consumed is not None:
            cursor = consumed
    if cursor <= 0:
        return text
    remainder = text[cursor:].lstrip()
    return remainder if remainder.strip() else ''


# 正文连续流式分片的最大间隔；超过此间隔视为新一段正文（工具/子代理/思考/等待），
# 不把空白时间计入 estimated_body_tps 的吐字耗时分母。
BODY_TPS_MAX_CHUNK_GAP_SECONDS = 5.0


class StreamTurnAccumulator:
    """Unified state accumulator normalizing NDJSON events across all supported engines."""

    _extract_thinking_headline = staticmethod(_extract_thinking_headline)

    def __init__(self, engine: str, *, model: str = "", turn_start=None, scope_key=None, resumed: bool = False) -> None:
        self._resumed = resumed
        # 提示词已提交后单独透传，不改变既有阶段枚举。
        self.prompt_dispatched: bool = False
        self.scope_key = scope_key
        self._turn_start_mono = time.perf_counter()
        self.trace_stream: list[dict[str, Any]] = []
        self._trace_seq = 0
        self._active_think_entry = None
        self._active_think_start = None
        self.started_mono = time.perf_counter()
        self._turn_start = self.started_mono if turn_start is None else turn_start
        self._first_body_ms = None
        self._first_visible_ms = None
        self._last_body_at = None
        self._body_seconds = self._body_weight = 0.0
        self._think_start_mono: float | None = None
        self.thinking_duration_ms = 0
        self._tool_start_monos: dict[str, float] = {}
        self.workbuddy_credits = None
        self.workbuddy_site = ''
        self.workbuddy_model_rate = None
        self.workbuddy_rate_tag = ''
        self.saw_exact_usage = False
        self.api_steps: list[dict[str, Any]] = []
        self._cli_step_usage_seen: list[tuple[int, int]] = []
        self._cli_messages = {}
        self._agy_usage_steps = {}
        self._agy_usage_anon_seq = 0
        self._agy_cache_reported = False
        self._last_step = self.started_mono
        self.engine = engine
        self.session_id: str = ""
        self.content: str = ""
        self.compact_summary = ''
        self.compact_phase = ''
        # AGY 把上游重试耗尽的告警伪装成正文时，由 ACP 适配层置位，供收尾逻辑区分。
        self.agy_provider_stop = False
        # 一次性 CLI 路径也可能把账号二次核验告警放在正文尾行。
        self.agy_verification_required = False
        # 已剥离的 AGY 终端错误不再追加进程退出码前缀。
        self.agy_cli_error = False
        self.thinking: str = ""
        self._archived_parts = []
        self.tool_events: list[dict[str, Any]] = []
        self._tool_index: dict[str, int] = {}
        # 紧邻交互式提问之前的说明条目（question_brief=True），终态收口时按时间序前置合成。
        self._question_brief_entries: list[dict[str, Any]] = []
        self._claude_saw_partial_text: bool = False
        self._claude_saw_partial_thinking: bool = False
        self._embedded_seen = set()
        self._agy_steps = {}
        self._agy_done = set()
        self._codex_thoughts = []
        self._codex_thought_index = {}
        self._codex_body = {}
        self._codex_partial_answers = set()
        self._codex_seen_tools = set()
        self._codex_usage_baseline: dict[str, int] | None = None
        # 原生 CLI 标题实时状态；空值绝不清空已有标题。
        self.native_title = ''
        self.native_title_received = False
        self.errors: list[str] = []
        # Pi 提供方错误先暂存，重试成功或后续正常 assistant 终态会清除；finish 时仍未恢复才落为最终错误。
        self._pi_pending_error = ''
        self.input_tokens: int = 0
        self.cached_tokens: int = 0
        self.output_tokens: int = 0
        self.reasoning_tokens: int = 0
        self.cost_usd: float = 0.0
        self.model = model
        self.requested_effort: str = ""
        self.effective_effort: str = ""
        self.effort_adjustment: dict[str, str] | None = None
        self.detected_model: str = ""
        self.model_usage: dict[str, dict[str, Any]] = {}
        self.context_window = 0
        self.agy_usage_scope = None
        self.agy_context_snapshot = None
        self.agy_context_updated_at = None
        self.agy_prompt_usage = []
        self._agy_acp_model = ''
        self._agy_acp_home = None
        self._agy_checkpoint_checked = float('-inf')
        self._agy_checkpoint_cursor = None
        # 看门狗等扩展阶段指标：随 build_telemetry 透传到实时遥测与终态落盘。
        self.stage_metrics: dict[str, dict[str, Any]] = {}

    @property
    def thinking(self):
        return self._thinking

    @thinking.setter
    def thinking(self, value):
        if value and value != getattr(self, '_thinking', ''):
            self.mark_first_visible()
            if self._think_start_mono is None:
                self._think_start_mono = time.perf_counter()
                self._last_body_at = None
        self._thinking = value

    def _stop_thinking(self):
        if self._think_start_mono is not None:
            self.thinking_duration_ms += int((time.perf_counter()-self._think_start_mono)*1000)
            self._think_start_mono = None

    @property
    def content(self):
        return self._content

    @content.setter
    def content(self, value):
        previous = getattr(self, '_content', '')
        if value and value != previous:
            self._settle_active_thinking()
            self._stop_thinking()
            now = time.perf_counter()
            appended = value.startswith(previous)
            delta = value[len(previous):] if appended else value
            if delta.strip():
                if self._first_body_ms is None:
                    self._first_body_ms = int((now-self._turn_start)*1000)
                if self._first_visible_ms is None:
                    # 正文即首个可见输出时，ttft 与首字正文时间保持一致。
                    self._first_visible_ms = self._first_body_ms
            if self._first_body_ms is not None:
                # 仅计算连续正文分片之间新增的文本；首块和整段替换没有对应的生成时长。
                if appended and self._last_body_at is not None:
                    gap = now-self._last_body_at
                    # 长空白（工具/子代理/思考/审批等待/网络停顿）视为新一段正文首片，
                    # 只刷新起点，不把空白时间并入吐字分母。
                    if 0 < gap <= BODY_TPS_MAX_CHUNK_GAP_SECONDS:
                        ascii_count = sum(ch.isascii() for ch in delta)
                        self._body_weight += ascii_count/3.8 + (len(delta)-ascii_count)/1.6
                        self._body_seconds += gap
                self._last_body_at = now
        elif not value:
            self._last_body_at = None
        self._content = value

    def mark_prompt_dispatched(self) -> None:
        self.prompt_dispatched = True

    def mark_first_visible(self, ts_ms: int | None = None) -> None:
        """记录第一条可见模型输出（commentary/thinking/tool/正文）的时间，仅首次生效。"""
        if self._first_visible_ms is not None:
            return
        if ts_ms is None:
            self._first_visible_ms = self._trace_elapsed_ms()
            return
        try:
            self._first_visible_ms = max(0, int(ts_ms))
        except (TypeError, ValueError):
            self._first_visible_ms = self._trace_elapsed_ms()

    def begin_agy_acp(self, model, home):
        self.agy_usage_scope = 'prompt'
        self.set_agy_acp_model(model)
        self._agy_acp_home = Path(home).absolute() if home else None

    def _set_agy_context_snapshot(self, snapshot):
        # 同轮的空快照也参与排序，避免已清空的占用被迟到帧恢复。
        now = time.time()
        self.agy_context_snapshot = snapshot
        self.agy_context_updated_at = max(now, (self.agy_context_updated_at or 0) + 0.000001)

    def set_agy_acp_model(self, model, *, thought_level=''):
        if not isinstance(model, str) or not model:
            return False
        current = self._agy_acp_model
        current_has_suffix = _agy_has_thought_suffix(current)
        model_has_suffix = _agy_has_thought_suffix(model)
        is_orchestrator = 'orchestrator' in model.casefold()
        same_base = bool(current and _agy_base_model(current).casefold() == _agy_base_model(model).casefold())
        # ACP 常把显式档位模型回报成基础模型；同基础模型不得降级覆盖或清空上下文。
        if current and same_base and not model_has_suffix and not is_orchestrator:
            return False
        resolved_model = model
        # 真实切换基础模型时，若服务端同时给出合法档位，则补齐显式模型名。
        if (current and current_has_suffix and not same_base and not model_has_suffix
                and not is_orchestrator and isinstance(thought_level, str)
                and thought_level.casefold() in _AGY_THOUGHT_LEVELS):
            resolved_model = f'{model}-{thought_level.casefold()}'
        changed = resolved_model != current
        # 仅同基础模型显式档位变化时保留快照；首次初始化和真实换模型才清空状态。
        if not current or not same_base:
            self._set_agy_context_snapshot(None)
            self.context_window = 0
        self._agy_acp_model = resolved_model
        self.detected_model = resolved_model
        return changed

    def record_agy_context(self, used, size):
        if type(size) is not int or not 0 < size < 2**53:
            return False
        changed = self.context_window != size
        self.context_window = size
        if type(used) is not int or not 0 <= used < 2**53:
            if changed:
                self._set_agy_context_snapshot(None)
            return changed
        self._set_agy_context_snapshot(dict(source='agy_acp', used=used, size=size, model=self._agy_acp_model,
                                            session_id=self.session_id, observed_at=time.time()))
        self._enrich_agy_snapshot_from_native()
        return True

    def _enrich_agy_snapshot_from_native(self):
        snap = self.agy_context_snapshot
        if not (self.agy_usage_scope == 'prompt' and self._agy_acp_home and self.session_id and
                isinstance(snap, dict) and type(snap.get('used')) is int and snap['used'] > 0 and
                snap.get('source') != 'agy_native_step'):
            return False
        step = compaction_reader.read_agy_latest_step(self.session_id, self._agy_acp_home)
        if not (step and step['used'] == snap['used'] and
                _agy_models_share_context(snap.get('model') or self._agy_acp_model, step['model']) and
                not compaction_reader.agy_snapshot_before_checkpoint({'observed_at': step['observed_at']},
                                                                      step['checkpoint'])):
            return False
        # 精确对账通过后才挂接单步明细，时间戳仍单调递增以驱动流式推送。
        self._set_agy_context_snapshot(dict(
            source='agy_native_step', used=snap['used'], size=snap['size'], model=snap['model'],
            session_id=snap['session_id'], observed_at=max(snap.get('observed_at') or 0, step['observed_at']),
            input_tokens=step['input_tokens'], output_tokens=step['output_tokens'], cached_tokens=step['cached_tokens'],
            cache_reported=True, prev_input_tokens=step['prev_input_tokens']))
        return True

    async def refresh_agy_checkpoint(self, *, force=False):
        if not self._agy_acp_home or not self.agy_context_snapshot:
            return False
        now = time.monotonic()
        if force or now - self._agy_checkpoint_checked >= 1.5:
            self._agy_checkpoint_checked = now
            self._agy_checkpoint_cursor = await asyncio.to_thread(
                compaction_reader.read_agy_checkpoint, self.session_id, self._agy_acp_home, self._agy_checkpoint_cursor)
        if self._agy_checkpoint_cursor and compaction_reader.agy_snapshot_before_checkpoint(
                self.agy_context_snapshot, self._agy_checkpoint_cursor[2]):
            self._set_agy_context_snapshot(None)
            return True
        snap = self.agy_context_snapshot
        if (isinstance(snap, dict) and snap.get('source') == 'agy_acp' and
                type(snap.get('used')) is int and snap['used'] > 0):
            return await asyncio.to_thread(self._enrich_agy_snapshot_from_native)
        return False

    @staticmethod
    def _agy_usage_int(value):
        """把上游用量字段解析为非负整数；排除 bool、负数、非整数浮点与脏字符串。"""
        if isinstance(value, bool) or value is None:
            return None
        if isinstance(value, int):
            return value if value >= 0 else None
        if isinstance(value, float):
            if not math.isfinite(value) or not value.is_integer() or value < 0:
                return None
            return int(value)
        if isinstance(value, str):
            text = value.strip()
            if text.isdigit():
                return int(text)
        return None

    def _agy_usage(self, usage, index, summary=False):
        if not isinstance(usage, dict):
            return
        fields = ('input_tokens', 'output_tokens', 'cache_read_tokens', 'thinking_tokens', 'total_tokens')
        values = {}
        for key in fields:
            parsed = self._agy_usage_int(usage.get(key))
            if parsed is not None:
                values[key] = parsed
        # 仅回执 totalTokens 而缺少任何分项时无法拆分输入/输出，不能写入全 0 的伪精确步。
        if not any(key in values for key in
                   ('input_tokens', 'output_tokens', 'cache_read_tokens', 'thinking_tokens')):
            return
        # 无 step_index 的单步事件不能共用 None 键，避免不同步骤的 previous 快照互相污染放大。
        if index is None and not summary:
            index = ('agy-usage-anonymous', self._agy_usage_anon_seq)
            self._agy_usage_anon_seq += 1
        previous = self._agy_usage_steps.get(index)
        snapshot = {**(previous[0] if previous and not summary else {}), **values}
        cache = snapshot.get('cache_read_tokens', 0)
        raw_input = snapshot.get('input_tokens', 0)
        explicit_split = snapshot.get('total_tokens') == raw_input + cache + snapshot.get('output_tokens', 0)
        split = explicit_split or cache > raw_input
        counts = dict(input_tokens=raw_input + cache if split else raw_input, cached_tokens=cache,
                      output_tokens=snapshot.get('output_tokens', 0), reasoning_tokens=snapshot.get('thinking_tokens', 0))
        # 续聊的 result.usage 是会话累计值，不能混入本轮的分步计量。
        if summary and (self._resumed or (self.api_steps and counts['output_tokens'] > self.output_tokens)):
            return
        if summary and self.api_steps:
            for key, value in counts.items():
                setattr(self, key, max(getattr(self, key), value))
            if 'cache_read_tokens' in values and counts['input_tokens'] == self.input_tokens:
                self._agy_cache_reported = counts['cached_tokens'] == self.cached_tokens and 'input_tokens' in values
            return
        entries = self.agy_prompt_usage if self.agy_usage_scope == 'prompt' else self.api_steps
        if not previous:
            self.record_api_step(**counts, entries=entries)
            step = entries[-1]
        else:
            step = previous[1]
            for key, value in counts.items():
                setattr(self, key, getattr(self, key)+value-step[key])
            step.update(counts)
        step['cache_reported'] = 'cache_read_tokens' in snapshot and 'input_tokens' in snapshot
        self._agy_cache_reported = all(item['cache_reported'] for item in entries)
        self._agy_usage_steps[index] = snapshot, step

    def record_api_step(self, input_tokens, output_tokens, cached_tokens=0, reasoning_tokens=0,
                        duration_ms=None, exact_usage=True, entries=None):
        # API step 切换意味着上一段正文生成结束，断开吐字连续计时。
        self._last_body_at = None
        now = time.perf_counter()
        counts = dict(input_tokens=input_tokens, output_tokens=output_tokens,
                      cached_tokens=cached_tokens, reasoning_tokens=reasoning_tokens)
        for key, value in counts.items():
            setattr(self, key, getattr(self, key)+value)
        steps = self.api_steps if entries is None else entries
        steps.append(dict(index=len(steps)+1, **counts, exact_usage=exact_usage,
                          duration_ms=int((now-self._last_step)*1000) if duration_ms is None else duration_ms))
        self._last_step = now
        self.saw_exact_usage |= exact_usage

    def _trace_elapsed_ms(self) -> int:
        return max(0, int((time.perf_counter() - self._turn_start_mono) * 1000))

    def record_steer(self, item: dict) -> dict:
        """在当前时间点记录中途插话，并按指令标识保持幂等。"""
        instruction_id = str(item.get('id') or '')
        existing = next((entry for entry in self.trace_stream
                         if entry.get('kind') == 'steer' and entry.get('instruction_id') == instruction_id), None)
        if existing is not None:
            # 重复消费不得结算插话后的新思考段，也不得重复归档正文。
            return existing
        ts_ms = item.get('ts_ms')
        if type(ts_ms) is not int or ts_ms < 0:
            ts_ms = self._trace_elapsed_ms()
            item['ts_ms'] = ts_ms
        self._last_body_at = None
        self._settle_active_thinking()
        if self.content.strip():
            self.archive_content()
        self._trace_seq += 1
        entry = {'kind': 'steer', 'id': f"st_{instruction_id or self._trace_seq}",
                 'instruction_id': instruction_id, 'ts_ms': int(ts_ms)}
        self.trace_stream.append(entry)
        return entry

    def _settle_active_thinking(self) -> None:
        """结算当前思考段落，但不改变既有思考时长与原文状态。"""
        if self._active_think_entry is not None and self._active_think_start is not None:
            self._active_think_entry['duration_ms'] = max(
                0, int((time.perf_counter() - self._active_think_start) * 1000))
        self._active_think_entry = None
        self._active_think_start = None

    def _activate_thinking_entry(self, entry) -> None:
        """续写同一段落，或在文本适配器切换段落时先结算上一段。"""
        if self._active_think_entry is entry:
            if self._active_think_start is not None:
                entry['duration_ms'] = max(0, int((time.perf_counter() - self._active_think_start) * 1000))
            return
        self._settle_active_thinking()
        self._active_think_entry = entry
        self._active_think_start = time.perf_counter()

    def current_phase(self) -> str:
        if any(item['status'] == 'running' for item in self.tool_events):
            return 'tools'
        if self.content.strip():
            return 'answer'
        return 'thinking' if self._think_start_mono is not None or self.thinking else 'connecting'

    def build_trace_metrics(self) -> dict[str, Any]:
        """只构建轨迹及其摘要，供 250ms 全量遥测之间的流式帧增量刷新。"""
        metrics: dict[str, Any] = {}
        headline = _extract_thinking_headline(self.thinking)
        if headline:
            metrics['thinking_headline'] = headline
        if self.trace_stream:
            safe_trace = []
            # 超长轮次滑窗（保留最近 120 步）可能切掉已打标的提问前说明条目，
            # 将滑窗外的 question_brief 条目按原序前置保留，避免终态合成丢失原文。
            window = self.trace_stream[-120:]
            preserved_briefs = [item for item in self.trace_stream[:-120] if item.get('question_brief')]
            for item in [*preserved_briefs, *window]:
                safe_item = dict(item)
                if isinstance(safe_item.get('text'), str):
                    # 提问前说明条目保留完整原文（不参与 16000 字截断），
                    # 确保随遥测实时广播与终态落盘的文本可完整用于顶部合成。
                    if not safe_item.get('question_brief'):
                        safe_item['text'] = safe_item['text'][:16000]
                safe_trace.append(safe_item)
            metrics['trace_stream'] = safe_trace
            metrics['thinking_segments'] = sum(item.get('kind') == 'thinking' for item in self.trace_stream)
            metrics['commentary_count'] = sum(item.get('kind') == 'commentary' for item in self.trace_stream)
        return metrics

    def build_telemetry(self, *, model, user_prompt, final_prompt, duration_ms, multiplier=1.0, finished=False,
                        terminal_phase='done'):
        if finished:
            self._settle_active_thinking()
            self._stop_thinking()
        think_ms = self.thinking_duration_ms
        if self._think_start_mono is not None:
            think_ms += int((time.perf_counter()-self._think_start_mono)*1000)
        billing = getattr(self, 'gateway_billing', {})
        multiplier = getattr(self, 'gateway_multiplier', multiplier)
        eff_model = billing.get('billing_model') or model or self.detected_model or self.model
        metrics = build_stage_metrics(billing.get('billing_provider_id', self.engine), eff_model,
            user_prompt, final_prompt, self.content, self.thinking,
            self.tool_events, self.input_tokens, self.cached_tokens, self.output_tokens, self.reasoning_tokens,
            self.cost_usd*multiplier, self.saw_exact_usage and all(step['exact_usage'] for step in self.api_steps),
            duration_ms, think_ms, self.api_steps,
            (terminal_phase or 'done') if finished else self.current_phase(), multiplier,
            model_usage=self.model_usage or None)

        if (billing or self.engine.startswith('custom_')) and not metrics['cost_known'] and self.cost_usd > 0:
            metrics.update(cost_usd=round(self.cost_usd * multiplier, 6), cost_known=True)
        metrics.update(billing)
        metrics['thinking_ms'] = int(think_ms or 0)
        if self.prompt_dispatched:
            metrics['prompt_dispatched'] = True
        # 看门狗预警/自动收尾状态随遥测透传，实时广播与落盘共用同一字段。
        if self.stage_metrics:
            metrics.update(self.stage_metrics)
            startup = self.stage_metrics.get('startup_timings')
            if isinstance(startup, dict):
                # 启动分段耗时同时平铺到遥测顶层，便于验收直接读取 send_to_spawn_ms 等字段。
                for key, value in startup.items():
                    metrics.setdefault(key, value)
        metrics.update(self.build_trace_metrics())
        first_visible_ms = (self._first_visible_ms if self._first_visible_ms is not None
                            else self._first_body_ms)
        if first_visible_ms is not None:
            metrics['ttft_ms'] = first_visible_ms
        if self._first_body_ms is not None:
            metrics['first_body_ms'] = self._first_body_ms
        if self.engine == 'agy':
            metrics['cache_reported'] = self._agy_cache_reported
            if self.agy_usage_scope:
                metrics['agy_usage_scope'] = self.agy_usage_scope
            if self.agy_usage_scope == 'prompt':
                metrics['agy_prompt_usage'] = [dict(step) for step in self.agy_prompt_usage]
                metrics['agy_context_size'] = self.context_window
                metrics['agy_context_updated_at'] = self.agy_context_updated_at
                metrics['context_snapshot'] = self.agy_context_snapshot
        if self._body_seconds >= 0.05:
            metrics['estimated_body_tps'] = round(self._body_weight/self._body_seconds, 1)
        if is_workbuddy_engine(self.engine) and finished:
            effective_site = self.workbuddy_site or ('International' if self.engine == 'workbuddy_intl' else '')
            if effective_site:
                metrics['workbuddy_site'] = effective_site
            if self.workbuddy_model_rate is not None:
                metrics['workbuddy_model_rate'] = self.workbuddy_model_rate
                metrics['workbuddy_limited_free'] = bool(abs(float(self.workbuddy_model_rate)) < 1e-9)
                metrics['workbuddy_rate_tag'] = self.workbuddy_rate_tag or wb.format_rate_tag(self.workbuddy_model_rate)
            elif self.workbuddy_rate_tag:
                metrics['workbuddy_rate_tag'] = self.workbuddy_rate_tag
            if effective_site == 'International' or self.engine == 'workbuddy_intl':
                # 国际站按周期额度计费；保留真实 token 与成本估算，仅透传模型实际倍率与 0× 限免标记。
                metrics.pop('workbuddy_credits', None)
            elif self.workbuddy_credits is not None:
                metrics['workbuddy_credits'] = self.workbuddy_credits
        if self.effort_adjustment:
            metrics['effort_adjustment'] = dict(self.effort_adjustment)
        return metrics

    def record_effective_effort(self, effective: str, *, requested: str = '', source: str = '') -> bool:
        """记录底层引擎实际生效的思考深度；若与请求档位不一致则保存调整提示。"""
        req = (requested or self.requested_effort or '').strip().lower()
        eff = str(effective or '').strip().lower()
        if eff:
            self.effective_effort = eff
        if not req:
            return False
        prev = self.effort_adjustment
        if eff and eff != req:
            self.effort_adjustment = {
                'requested': req,
                'effective': eff,
                'source': (source or self.engine or '').strip(),
            }
        elif eff == req:
            self.effort_adjustment = None
        return self.effort_adjustment != prev

    def append_thinking(self, text):
        self._last_body_at = None
        if (self.thinking and not self.thinking.endswith('\n') and
                (text.startswith('**') or (self.thinking.endswith(('。', '！', '？', '.', '!', '?')) and
                                           re.match(r'[A-Z\u4e00-\u9fff]', text)))):
            self.thinking += '\n\n'
        self.thinking += text
        if not text:
            return
        self.mark_first_visible()
        now = time.perf_counter()
        if self._active_think_entry is None or not self.trace_stream or self.trace_stream[-1] is not self._active_think_entry:
            self._settle_active_thinking()
            self._trace_seq += 1
            entry = {'kind': 'thinking', 'id': f'th_{self._trace_seq}', 'text': '',
                     'ts_ms': max(0, int((now - self._turn_start_mono) * 1000)), 'duration_ms': 0}
            self.trace_stream.append(entry)
            self._active_think_entry = entry
            self._active_think_start = now
        self._active_think_entry['text'] += text
        self._active_think_entry['duration_ms'] = max(0, int((now - self._active_think_start) * 1000))

    def record_commentary(self, text, *, item_id=''):
        """记录阶段汇报；同一消息的后续更新复用原轨迹项。"""
        self._last_body_at = None
        self._settle_active_thinking()
        text = text.strip() if isinstance(text, str) else ''
        if not text:
            return
        self.mark_first_visible()
        entry = next((item for item in reversed(self.trace_stream)
                      if item.get('kind') == 'commentary' and item_id and item.get('item_id') == item_id), None)
        if entry is None:
            self._trace_seq += 1
            entry = {'kind': 'commentary', 'id': f'c_{self._trace_seq}', 'text': text,
                     'ts_ms': self._trace_elapsed_ms(), 'duration_ms': 0}
            if item_id:
                entry['item_id'] = item_id
            self.trace_stream.append(entry)
        else:
            entry['text'] = text

    def archive_content(self):
        if self.content.strip():
            self.record_commentary(self.content.strip())
            self._archived_parts.append(self.content.strip())
            self.thinking = '\n\n'.join(filter(None, (self.thinking.rstrip(), self.content.strip())))
            if self._codex_thoughts:
                for iid in self._codex_body:
                    self._codex_thought_index.pop(('agent_message', iid), None)
                self._codex_thoughts.append(self.content.strip())
        self.content = ''
        self._codex_body.clear()
        self._codex_partial_answers.clear()

    def mark_question_brief(self) -> dict[str, Any] | None:
        """幂等打标：把紧邻交互式提问之前的说明条目标记为 question_brief。

        触发时机包括提问类工具 upsert_tool 注册时、提问事件 opened 广播前；
        打标后的条目在遥测滑窗裁剪与流式瘦身中均保留原文，前端折叠区按轨迹
        展示提问前说明，终态正文不再主动拼接这些说明。
        """
        # 提问直接打开（elicitation / requestUserInput / extension_ui_request 未先
        # 触发 tool_use 归档）时，先把当前说明正文立即归档为 commentary，
        # 防止用户确认后模型调用普通工具时才被当作普通阶段汇报折叠而漏标。
        if self.content.strip():
            self.archive_content()
        # 从轨迹末尾逆序找最后一条有正文的 commentary 条目作为提问前说明。
        idx = next((index for index in range(len(self.trace_stream) - 1, -1, -1)
                    if self.trace_stream[index].get('kind') == 'commentary'
                    and str(self.trace_stream[index].get('text') or '').strip()), None)
        if idx is None:
            return None
        # 校验该说明与提问之间的轨迹：允许 thinking；出现 steer/subagent 视为被插话打断；
        # 出现普通工具（既非提问类也非规划类）说明该汇报已被后续阶段消费，不打标。
        for item in self.trace_stream[idx + 1:]:
            kind = item.get('kind')
            if kind == 'thinking':
                continue
            if kind in ('steer', 'subagent'):
                return None
            if kind == 'tool':
                pos = self._tool_index.get(item.get('tool_id'))
                tool = self.tool_events[pos] if pos is not None else None
                if tool is None or not (_is_question_tool_event(tool) or _is_plan_tool_event(tool)):
                    return None
        entry = self.trace_stream[idx]
        entry['question_brief'] = True
        # 按对象引用或 id 判重，保证多次触发（upsert_tool 与 on_question 双路径）幂等。
        if not any(existing is entry or (entry.get('id') and existing.get('id') == entry.get('id'))
                   for existing in self._question_brief_entries):
            self._question_brief_entries.append(entry)
        return entry

    def compose_final_content(self, tail_content: str = "") -> str:
        """终态收口：仅返回剥离历史前置 question_brief 后的最终结论。

        不再把 _question_brief_entries 或 trace_stream 中的 question_brief 前置
        拼入最终正文；若 tail_content 本身携带旧版拼接前缀，则按轨迹顺序剥离。
        """
        if not tail_content or not str(tail_content).strip():
            return ''
        return strip_prepended_question_briefs(tail_content, self.trace_stream)

    def enrich_pending_question(self, pending_payload: dict[str, Any]) -> dict[str, Any]:
        """为待回答问题注入稳定的轨迹定位锚点与关联提问工具标识。"""
        if not isinstance(pending_payload, dict):
            return pending_payload
        brief_entry = self.mark_question_brief()
        question_id = str(pending_payload.get('id') or '')
        raw_ts = pending_payload.get('ts_ms')
        ts_ms = int(raw_ts) if type(raw_ts) is int and raw_ts >= 0 else self._trace_elapsed_ms()
        pending_payload['ts_ms'] = ts_ms
        if isinstance(brief_entry, dict) and brief_entry.get('id'):
            pending_payload['anchor_trace_id'] = brief_entry.get('id')
        else:
            pending_payload.setdefault('anchor_trace_id', None)
        # 只关联仍活跃且尚未归属其他问题的提问工具；已结束或已有其他决议的旧工具不可复用。
        question_tools = [tool for tool in self.tool_events
                          if isinstance(tool, dict) and _is_question_tool_event(tool)]
        active_tool = next((tool for tool in reversed(question_tools)
                            if tool.get('status') not in ('done', 'error', 'cancelled')
                            and (not tool.get('question_resolution')
                                 or (isinstance(tool.get('question_resolution'), dict)
                                     and str(tool['question_resolution'].get('question_id') or '').strip() == question_id))
                            and (not str(tool.get('question_id') or '').strip()
                                 or str(tool.get('question_id') or '').strip() == question_id)), None)
        chosen_tool = active_tool
        tool_id = str(chosen_tool.get('id') or '').strip() if chosen_tool is not None else ''
        pending_payload['tool_id'] = tool_id or None
        if not tool_id and question_id:
            # 无关联提问工具事件（纯原生 elicitation 等）时追加 kind='question' 轨迹锚点。
            entry_id = f'q_{question_id}'
            entry = next((item for item in self.trace_stream
                          if isinstance(item, dict) and item.get('kind') == 'question'
                          and (item.get('id') == entry_id
                               or str(item.get('question_id') or '') == question_id)), None)
            if entry is None:
                entry = {
                    'kind': 'question', 'id': entry_id, 'question_id': question_id,
                    'ts_ms': ts_ms, 'title': str(pending_payload.get('title') or ''),
                    'message': str(pending_payload.get('message') or ''),
                    'questions': deepcopy(pending_payload.get('questions') or []),
                    'status': 'pending',
                    'anchor_trace_id': pending_payload.get('anchor_trace_id'),
                }
                self.trace_stream.append(entry)
            else:
                entry.update(question_id=question_id, ts_ms=ts_ms,
                             title=str(pending_payload.get('title') or ''),
                             message=str(pending_payload.get('message') or ''),
                             questions=deepcopy(pending_payload.get('questions') or []),
                             status='pending')
                if pending_payload.get('anchor_trace_id') is not None:
                    entry['anchor_trace_id'] = pending_payload.get('anchor_trace_id')
                entry.pop('question_resolution', None)
            pending_payload['trace_item_id'] = entry.get('id')
            if not pending_payload.get('anchor_trace_id'):
                pending_payload['anchor_trace_id'] = entry.get('id')
        else:
            pending_payload.setdefault('trace_item_id', None)
            if active_tool is not None and pending_payload.get('anchor_trace_id'):
                # 仅补充空锚点或更新本轮问题自己的锚点，避免后到的提问覆盖旧工具定位。
                if (not active_tool.get('anchor_trace_id')
                        or str(active_tool.get('question_id') or '').strip() == question_id):
                    active_tool['anchor_trace_id'] = pending_payload['anchor_trace_id']
            if active_tool is not None and question_id:
                active_tool['question_id'] = question_id
        return pending_payload

    def finalize_pi_errors(self) -> bool:
        """将尚未恢复的 Pi 暂态提供方错误收敛为最终错误，返回是否有新增错误。"""
        if self.engine != 'pi' or not self._pi_pending_error:
            return False
        self.errors.append(self._pi_pending_error)
        self._pi_pending_error = ''
        return True

    def finish(self, rc):
        self.finalize_pi_errors()
        if rc or self.errors:
            return 'error'
        if self.engine == 'agy':
            cleaned, err_kind, err_detail = af.strip_agy_terminal_error(self.content)
            if err_kind:
                self.content = cleaned
                self.agy_cli_error = True
                if err_kind == 'verification':
                    self.agy_verification_required = True
                elif err_kind == 'provider_stop':
                    self.agy_provider_stop = True
                self.errors.append(err_detail[:400] or 'AGY 上游请求异常（未提供错误详情）')
                return 'error'
        if not self.tool_events and af.is_soft_cli_error_content(self.content):
            self.errors.append(self.content.strip())
            self._content = ''
            return 'error'
        if not self.content.strip():
            titles = '、'.join(tool['title'] for tool in self.tool_events[:4])
            if titles:
                self._content = f'已执行 {len(self.tool_events)} 项操作（{titles}）。'
            elif self.thinking.strip():
                self._content = '本轮处理已结束，操作过程见上方记录。'
            else:
                self._content = '本轮已结束，模型未提供最终正文。'
        return 'done'

    def upsert_tool(
        self,
        tool_id: str,
        title: str,
        detail: str = "",
        status: str = "running",
        output: str = "",
    ) -> dict[str, Any]:
        self._last_body_at = None
        key = tool_id or f"tool_{len(self.tool_events)}"
        is_new = key not in self._tool_index
        if is_new and not _is_plan_tool_title(title):
            self._settle_active_thinking()
        now = time.perf_counter()
        if status == 'running':
            # 工具执行期间不得继续累计思考时长：与思考段落切分规则保持一致，
            # 规划类工具不打断思考（计时器照常运行），其余工具进入运行态时
            # 同步暂停思考计时器，防止工具执行耗时被计入 thinking_duration_ms。
            # 工具结束后模型再次输出思考流时，thinking.setter 会自动重启 _think_start_mono。
            if not _is_plan_tool_title(title):
                self._stop_thinking()
            self._tool_start_monos.setdefault(key, now)
        start = self._tool_start_monos.pop(key, None) if status in ('done', 'error', 'cancelled') else None
        if key in self._tool_index:
            idx = self._tool_index[key]
            item = self.tool_events[idx]
            if start is not None:
                item["duration_ms"] = int((now-start)*1000)
            if title:
                item["title"] = title
            if detail:
                item["detail"] = detail[:800]
            if status:
                item["status"] = status
            if output:
                item["output"] = output[:2400]
            # 提问类工具更新（如结果回填）时同样幂等触发打标，保证双路径不漏标。
            if _is_question_tool_event(item):
                brief_entry = self.mark_question_brief()
                # 结果回填只补空锚点，不能用更晚的说明覆盖提问工具原有的位置。
                if isinstance(brief_entry, dict) and brief_entry.get('id') and not item.get('anchor_trace_id'):
                    item['anchor_trace_id'] = brief_entry.get('id')
            return item
        item = {
            "id": key, "duration_ms": 0,
            "title": title or "工具调用",
            "detail": (detail or "")[:800],
            "status": status,
            "output": (output or "")[:2400],
        }
        self._tool_index[key] = len(self.tool_events)
        self.tool_events.append(item)
        if is_new and _is_question_tool_event(item):
            # elicitation 可能早于 tool_call 到达：只关联最近一个未配对问题，且不得跨过普通工具轨迹。
            unpaired_questions = []
            for entry in reversed(self.trace_stream):
                if not isinstance(entry, dict):
                    continue
                if entry.get('kind') == 'tool':
                    break
                if entry.get('kind') != 'question' or str(entry.get('tool_id') or '').strip():
                    continue
                entry_question_id = str(entry.get('question_id') or '').strip()
                entry_resolution = entry.get('question_resolution')
                if not entry_question_id and isinstance(entry_resolution, dict):
                    entry_question_id = str(entry_resolution.get('question_id') or '').strip()
                if entry_question_id:
                    bound_elsewhere = False
                    for tool in self.tool_events:
                        if not isinstance(tool, dict) or tool.get('id') == key:
                            continue
                        tool_question_id = str(tool.get('question_id') or '').strip()
                        tool_resolution = tool.get('question_resolution')
                        if not tool_question_id and isinstance(tool_resolution, dict):
                            tool_question_id = str(tool_resolution.get('question_id') or '').strip()
                        if tool_question_id == entry_question_id:
                            bound_elsewhere = True
                            break
                    if bound_elsewhere:
                        continue
                unpaired_questions.append(entry)
            linked_entry = next((entry for entry in unpaired_questions
                                 if entry.get('status') == 'pending'), None)
            if (linked_entry is None and unpaired_questions and self.trace_stream
                    and self.trace_stream[-1] is unpaired_questions[0]):
                linked_entry = unpaired_questions[0]
            if linked_entry is not None:
                linked_entry['tool_id'] = key
                linked_question_id = str(linked_entry.get('question_id') or '').strip()
                linked_resolution = linked_entry.get('question_resolution')
                if not linked_question_id and isinstance(linked_resolution, dict):
                    linked_question_id = str(linked_resolution.get('question_id') or '').strip()
                if linked_question_id:
                    item['question_id'] = linked_question_id
                    if not str(linked_entry.get('question_id') or '').strip():
                        linked_entry['question_id'] = linked_question_id
        if is_new:
            # 模型首次发起的工具调用同样是可见输出，计入首字（ttft）而非最终正文。
            self.mark_first_visible(max(0, int((now - self._turn_start_mono) * 1000)))
        if not _is_plan_tool_title(title) and not any(entry.get('kind') == 'tool' and entry.get('tool_id') == key
                                             for entry in self.trace_stream):
            self.trace_stream.append({'kind': 'tool', 'tool_id': key,
                                      'ts_ms': max(0, int((now - self._turn_start_mono) * 1000))})
        # 提问类工具注册时立即给紧邻其前的说明打标（含与规划工具并行调用的场景），
        # 防止用户确认后模型继续调用普通工具时该说明被当作普通阶段汇报归档折叠。
        if _is_question_tool_event(item):
            brief_entry = self.mark_question_brief()
            if isinstance(brief_entry, dict) and brief_entry.get('id'):
                item['anchor_trace_id'] = brief_entry.get('id')
        return item

    def feed_line(self, raw_line: str) -> set[str]:
        changed: set[str] = set()
        line = raw_line.strip()
        if not line:
            return changed

        try:
            ev = json.loads(line)
        except Exception:
            clean = strip_ansi(raw_line)
            if clean.strip():
                self.content += clean if clean.endswith("\n") else (clean + "\n")
                changed.add("content")
            return changed

        if not isinstance(ev, dict):
            return changed
        if self.engine == 'pi':
            from .embedded_engines import event
            return event(self, ev)

        if 'slash_commands' in ev or 'skills' in ev:
            slash_commands.record(self.scope_key, ev)
        message = ev.get('message') if isinstance(ev.get('message'), dict) else {}
        usage = message.get('usage') or ev.get('usage', ev.get('usageMetadata'))
        step_id = message.get('id') or ev.get('messageId') or ev.get('step_id')
        if ev.get('type') == 'stream_event' and (self.engine == 'claude' or self.engine.startswith('custom_')):
            # Claude 的增量用量和最终 assistant 事件共享消息 ID，只计累计差值。
            inner = ev.get('event') or {}
            if inner.get('type') == 'message_start':
                message = inner.get('message') or {}
                usage, step_id = message.get('usage'), message.get('id')
            elif inner.get('type') == 'message_delta':
                usage, step_id = inner.get('usage'), getattr(self, '_claude_msg_id', None)
        if is_workbuddy_engine(self.engine) and (ev.get('type') in ('result', 'summary', 'turn.completed') or not step_id):
            usage = None
        if isinstance(usage, dict):
            def count(*keys):
                return next((int(usage[key]) for key in keys if usage.get(key)), 0)
            cached = count('cached_input_tokens', 'cache_read_input_tokens', 'cachedContentTokenCount', 'cachedTokens')
            inputs = count('input_tokens', 'prompt_tokens', 'promptTokenCount', 'inputTokens')
            # WorkBuddy 的 input_tokens 已含缓存；Claude 等驱动则需合并分项。
            if not is_workbuddy_engine(self.engine) and ('cache_read_input_tokens' in usage or 'cache_creation_input_tokens' in usage):
                inputs += cached + count('cache_creation_input_tokens')
            outputs = count('output_tokens', 'completion_tokens', 'candidatesTokenCount', 'outputTokens')
            counts = (inputs, outputs, cached, count('reasoning_output_tokens', 'reasoning_tokens', 'thoughtsTokenCount'))
            fields = ('input_tokens', 'output_tokens', 'cached_tokens', 'reasoning_tokens')
            if self.engine == 'codex' and self._codex_usage_baseline is not None:
                # 续跑时 turn.completed 给的是会话累计值，先扣掉本轮之前的累计再记账。
                base = self._codex_usage_baseline
                counts = tuple(max(0, value - base.get(field, 0)) for value, field in zip(counts, fields))
                inputs, outputs = counts[0], counts[1]
                self._codex_usage_baseline = None
            per_step = (message.get('usage') is not None or step_id or ev.get('type') in ('turn.completed', 'assistant', 'message'))
            previous = self._cli_messages.get(step_id) if step_id else None
            if previous is not None:
                for field, value in zip(fields, counts):
                    diff = max(0, value-previous[field])
                    previous[field] += diff
                    setattr(self, field, getattr(self, field)+diff)
            else:
                delta = counts if per_step else tuple(max(0,v-getattr(self,k)) for k,v in zip(fields,counts))
                if any(delta) or not self.api_steps:
                    self.record_api_step(*delta)
                    self._cli_step_usage_seen.append((inputs, outputs))
                    if step_id:
                        self._cli_messages[step_id] = self.api_steps[-1]
            self.saw_exact_usage = True
            changed.add('usage')

        if ev.get("total_cost_usd") is not None:
            try:
                self.cost_usd = max(self.cost_usd, float(ev["total_cost_usd"]))
                changed.add("usage")
            except Exception:
                pass
        model_usage = ev.get("modelUsage")
        if isinstance(model_usage, dict) and model_usage:
            self.model_usage = model_usage
        if size := _reported_window(self.model, model_usage):
            self.context_window = size
        cand_model = (
            message.get("model")
            or ev.get("model")
            or ((ev.get("step_update") or {}).get("model") if isinstance(ev.get("step_update"), dict) else None)
        )
        if not cand_model and isinstance(model_usage, dict) and model_usage:
            scored = [
                (
                    int((stat or {}).get("inputTokens") or (stat or {}).get("input_tokens") or 0)
                    + int((stat or {}).get("outputTokens") or (stat or {}).get("output_tokens") or 0),
                    str(k).strip(),
                )
                for k, stat in model_usage.items()
                if isinstance(k, str) and k.strip() and isinstance(stat, dict)
            ]
            priced_scored = [item for item in scored if item[0] > 0]
            if priced_scored:
                cand_model = max(priced_scored, key=lambda item: item[0])[1]
            elif len(scored) == 1:
                cand_model = scored[0][1]
        if isinstance(cand_model, str) and cand_model.strip() and len(cand_model.strip()) <= 128:
            self.detected_model = cand_model.strip()

        for skey in ("thread_id", "session_id", "sessionId", "conversation_id", "conversationId"):
            sval = ev.get(skey)
            if isinstance(sval, str) and sval.strip():
                self.session_id = sval.strip()
                changed.add("session")

        stream_meta = ev.get("stream")
        if isinstance(stream_meta, dict) and stream_meta.get("kind") == "session" and stream_meta.get("id"):
            self.session_id = str(stream_meta["id"])
            changed.add("session")

        if self.engine == 'droid':
            return changed | self._feed_droid(ev)
        if self.engine == "codex":
            return changed | self._feed_codex(ev)
        if self.engine == "kimi":
            res = self._feed_kimi(ev)
            if not res:
                res = self._feed_claude(ev) or self._feed_agy(ev)
            return changed | res
        if is_workbuddy_engine(self.engine):
            return changed | self._feed_claude(ev)
        if self.engine in ("claude", "glm") or self.engine.startswith("custom_"):
            res = self._feed_claude(ev)
            if not res:
                res = self._feed_codex(ev) or self._feed_agy(ev)
            return changed | res
        return changed | self._feed_agy(ev)

    def _feed_kimi(self, ev: dict[str, Any]) -> set[str]:
        """Parse native Kimi Code 2.10.0 stream-json metadata and messages."""
        changed: set[str] = set()
        role = ev.get("role")
        etype = ev.get("type")
        if role == 'meta':
            if etype == 'session.resume_hint':
                session_id = str(ev.get('session_id') or '').strip()
                if session_id:
                    self.session_id = session_id
                    changed.add('session')
            elif etype == 'turn.step.retrying':
                error_name = str(ev.get('error_name') or 'Kimi 上游重试')
                error_message = str(ev.get('error_message') or ev.get('message') or '')
                attempt = str(ev.get('next_attempt') or '')
                maximum = str(ev.get('max_attempts') or '')
                suffix = f'（{attempt}/{maximum}）' if attempt and maximum else (f'（第 {attempt} 次）' if attempt else '')
                self.record_commentary(f'{error_name}{suffix}：{error_message}'.strip('：'))
                changed.add('content')
            # system.version 仅为启动元数据，不进入正文或错误。
            return changed
        if etype == 'error':
            code = str(ev.get('code') or '').strip()
            message = str(ev.get('message') or ev.get('error') or ev.get('details') or 'Kimi 返回错误')
            self.errors.append(f'{code}: {message}' if code else message)
            changed.add('content')
            return changed
        if etype == 'goal.summary':
            # tokensUsed 是目标累计 token 数，仅能补充上下文占用，不能冒充输入/输出分项。
            tokens = ev.get('tokensUsed')
            if isinstance(tokens, int) and not isinstance(tokens, bool) and tokens > 0:
                self.context_window = max(self.context_window, tokens)
                self.agy_context_snapshot = dict(used=tokens, size=self.context_window)
                self.agy_context_updated_at = time.time()
                changed.add('usage')
            return changed
        if role == "assistant":
            content = ev.get("content")
            if isinstance(content, str) and content:
                self.content += content
                changed.add("content")
            elif isinstance(content, list):
                for part in content:
                    if not isinstance(part, dict):
                        continue
                    ptype = part.get("type")
                    if ptype == "text" and part.get("text"):
                        self.content += str(part["text"])
                        changed.add("content")
                    elif ptype in ("think", "thinking") and (part.get("think") or part.get("thinking")):
                        self.append_thinking(str(part.get("think") or part.get("thinking")))
                        changed.add("thinking")
            for tc in ev.get("tool_calls") or []:
                if isinstance(tc, dict):
                    fn = tc.get("function") or {}
                    self.upsert_tool(
                        str(tc.get("id") or ""),
                        f"Tool: {fn.get('name', 'tool')}",
                        detail=str(fn.get("arguments") or "")[:400],
                        status="running",
                    )
                    changed.add("tools")
            return changed
        if role == "tool":
            tid = str(ev.get("tool_call_id") or "")
            out_c = ev.get("content")
            out_txt = out_c if isinstance(out_c, str) else json.dumps(out_c, ensure_ascii=False)
            self.upsert_tool(tid, "", status="done", output=str(out_txt or ""))
            changed.add("tools")
            return changed
        return changed

    def _feed_droid(self, ev):
        kind = ev.get('type')
        if kind == 'system' and 'reasoning_effort' in ev:
            if self.record_effective_effort(str(ev.get('reasoning_effort') or ''), source='droid'):
                return {'usage'}
            return set()
        if isinstance(ev.get('usage'), dict):
            usage = ev['usage']
            self.input_tokens = max(self.input_tokens, int(usage.get('input_tokens', usage.get('inputTokens')) or 0))
            self.output_tokens = max(self.output_tokens, int(usage.get('output_tokens', usage.get('outputTokens')) or 0))
        if kind in ('tool_call', 'tool_use', 'tool_result'):
            tool_id = str(ev.get('toolUseId') or ev.get('tool_use_id') or ev.get('id') or ev.get('call_id') or '')
            if kind == 'tool_result':
                self.upsert_tool(tool_id, '', status='error' if ev.get('isError') else 'done', output=str(ev.get('output') or ev.get('value') or ev.get('content') or ''))
            else:
                self.archive_content()
                self.upsert_tool(tool_id, 'Tool: ' + str(ev.get('toolName') or ev.get('name') or 'tool'),
                                 detail=str(ev.get('parameters') or ev.get('input') or ev.get('args') or ''))
            return {'content', 'thinking', 'tools'}
        if kind == 'message':
            if ev.get('role') == 'user':
                return set()
            text = ev.get('text') or ev.get('content') or ev.get('message')
            if isinstance(text, str):
                self.content = text
                return {'content'}
            if isinstance(text, (dict, list)):
                return self._feed_claude({'type': 'assistant', 'message': text if isinstance(text, dict) else {'content': text}})
        if kind in ('delta', 'message_delta', 'text_delta'):
            delta = ev.get('delta') or ev.get('text')
            if isinstance(delta, dict):
                delta = delta.get('text')
            if isinstance(delta, str):
                self.content += delta
                return {'content'}
        return self._feed_claude(ev) or self._feed_codex(ev) or self._feed_agy(ev)

    def record_compaction(self, data, done, *, failed=False, detail_hint=""):
        self.compact_summary = compact_text(data) or self.compact_summary
        self.compact_phase = '上下文压缩失败' if failed else '已压缩上下文' if done else '正在压缩上下文'
        self.upsert_tool('context-compaction', self.compact_phase, detail=detail_hint or self.compact_summary.partition('\n')[0][:120],
                         output=self.compact_summary, status='error' if failed else 'done' if done else 'running')
        return {'tools'}

    def _codex_thought_slot(self, key):
        # 暂定正文先占位，后续归档时仍按消息首次出现的顺序展示。
        if key not in self._codex_thought_index:
            if self.thinking and not self._codex_thoughts:
                self._codex_thoughts.append(self.thinking)
            self._codex_thought_index[key] = len(self._codex_thoughts)
            self._codex_thoughts.append(None)
        return self._codex_thought_index[key]

    def _refresh_codex_thinking(self):
        self.thinking = '\n\n'.join(filter(None, self._codex_thoughts))

    def _archive_codex_progress(self):
        pending = [iid for iid in self._codex_body if iid not in self._codex_partial_answers]
        if not pending:
            return set()
        for iid in pending:
            key = ('agent_message', iid)
            text = self._codex_body.pop(iid).strip()
            self._codex_thoughts[self._codex_thought_index[key]] = text
            if text:
                self._archived_parts.append(text)
            if not iid:
                del self._codex_thought_index[key]
        self.content = '\n\n'.join(self._codex_body.values())
        self._refresh_codex_thinking()
        return {'content', 'thinking'}

    def _feed_codex(self, ev: dict[str, Any]) -> set[str]:
        changed: set[str] = set()
        etype = ev.get("type", "")
        if etype in ('thread.compacted','context.compacted','context_compaction','contextCompaction','compaction'):
            return self.record_compaction(ev, True)
        if etype in ("item.started", "item.updated", "item.completed"):
            item = ev.get("item") or {}
            itype = item.get("type", "")
            iid = str(item.get("id") or "")
            key = (itype, iid)
            done = etype == "item.completed"
            if itype in ('context_compaction','contextCompaction','compaction'):
                return self.record_compaction(item, done)
            if itype not in ('agent_message', 'reasoning', 'user_message'):
                if key not in self._codex_seen_tools:
                    changed.update(self._archive_codex_progress())
                self._codex_seen_tools.add(key)
                if not iid and done:
                    self._codex_seen_tools.discard(key)

            if itype == "reasoning":
                slot = self._codex_thought_slot(key)
                txt = item.get("text") or ""
                if not txt and isinstance(item.get("summary"), list):
                    txt = "\n".join(str(x.get("text", "")) for x in item["summary"] if isinstance(x, dict))
                if txt and txt != self._codex_thoughts[slot]:
                    self._codex_thoughts[slot] = txt
                    self._refresh_codex_thinking()
                    changed.add("thinking")
            elif itype == "agent_message":
                slot = self._codex_thought_slot(key)
                phase = item.get('phase')
                txt = item.get("text") or ""
                thought = self._codex_thoughts[slot]
                if phase == 'commentary' or (not phase and thought is not None):
                    previous = self._codex_body.pop(iid, None)
                    if previous is not None:
                        self.content = '\n\n'.join(self._codex_body.values())
                        changed.add('content')
                    self._codex_partial_answers.discard(iid)
                    text = txt or previous or thought or ''
                    if text != thought:
                        self._codex_thoughts[slot] = text
                        self._refresh_codex_thinking()
                        changed.add('thinking')
                    if not iid and done:
                        del self._codex_thought_index[key]
                    return changed
                if iid and iid not in self._codex_body:
                    changed.update(self._archive_codex_progress())
                if phase == 'partial_answer':
                    self._codex_partial_answers.add(iid)
                if thought is not None:
                    self._codex_thoughts[slot] = None
                    self._refresh_codex_thinking()
                    changed.add('thinking')
                if txt:
                    self._codex_body[iid] = txt
                    self.content = '\n\n'.join(self._codex_body.values())
                    changed.add("content")
            elif itype == "command_execution":
                cmd_str = item.get("command") or ""
                out_str = item.get("aggregated_output") or ""
                exit_code = item.get("exit_code")
                st = "done" if done else "running"
                if done and exit_code not in (None, 0):
                    st = "error"
                self.upsert_tool(iid, f"Shell: {cmd_str[:90]}", detail=cmd_str, status=st, output=out_str)
                changed.add("tools")
            elif itype == "file_change":
                changes = item.get("changes") or []
                paths = ", ".join(str(c.get("path", "")) for c in changes[:4] if isinstance(c, dict))
                self.upsert_tool(iid, f"修改文件: {paths or 'workspace'}", status="done" if done else "running")
                changed.add("tools")
            elif itype in ("mcp_tool_call", "web_search"):
                tname = item.get("tool") or item.get("query") or itype
                self.upsert_tool(iid, f"{itype}: {tname}", status="done" if done else "running")
                changed.add("tools")
        elif etype == "error":
            msg = str(ev.get("message") or "")
            if msg:
                self.errors.append(msg)
                changed.add("error")
        elif etype == "turn.failed":
            err = ev.get("error") or {}
            msg = str(err.get("message") if isinstance(err, dict) else err)
            if msg:
                self.errors.append(msg)
                changed.add("error")
        return changed

    def _feed_claude(self, ev: dict[str, Any]) -> set[str]:
        changed: set[str] = set()
        etype = ev.get("type", "")
        if etype == 'system' and (ev.get('subtype') in ('compact_boundary','compaction') or ev.get('status') == 'compacting'):
            meta = ev.get('compact_metadata') if isinstance(ev.get('compact_metadata'), dict) else {}
            hints = []
            if meta.get('trigger'):
                hints.append(f"触发：{meta['trigger']}")
            if meta.get('pre_tokens') is not None:
                tokens = meta['pre_tokens']
                hints.append(f"压缩前 {format(tokens, ',') if isinstance(tokens, int) else tokens} Token")
            return self.record_compaction({**ev, **meta}, ev.get('status') != 'compacting', detail_hint=' · '.join(hints))
        if etype == "stream_event":
            inner = ev.get("event") or {}
            itype = inner.get("type", "")
            if itype == 'message_start':
                self._claude_saw_partial_text = self._claude_saw_partial_thinking = False
                self._claude_msg_id = (inner.get('message') or {}).get('id')
            if itype == "content_block_start":
                cb = inner.get("content_block") or {}
                if cb.get('type') == 'text' and self.content:
                    self.content += '\n\n'
                if cb.get("type") == "tool_use":
                    self.archive_content()
                    changed.update(('thinking', 'content'))
                    self.upsert_tool(
                        str(cb.get("id") or ""),
                        f"Tool: {cb.get('name', 'tool')}",
                        status="running",
                    )
                    changed.add("tools")
            elif itype == "content_block_delta":
                delta = inner.get("delta") or {}
                dtype = delta.get("type", "")
                if dtype == "text_delta" and delta.get("text"):
                    self._claude_saw_partial_text = True
                    self.content += str(delta["text"])
                    changed.add("content")
                elif dtype == "thinking_delta" and delta.get("thinking"):
                    self._claude_saw_partial_thinking = True
                    self.append_thinking(str(delta["thinking"]))
                    changed.add("thinking")
        elif etype == "assistant":
            msg = ev.get("message") or {}
            msg_id = msg.get('id')
            if msg_id and getattr(self, '_claude_msg_id', msg_id) not in (None, msg_id):
                self._claude_saw_partial_text = self._claude_saw_partial_thinking = False
            self._claude_msg_id = msg_id
            blocks = msg.get("content") or []
            if isinstance(blocks, list):
                for blk in blocks:
                    if not isinstance(blk, dict):
                        continue
                    btype = blk.get("type")
                    if btype == "text" and blk.get("text") and not self._claude_saw_partial_text:
                        self.content += ('\n\n' if self.content else '') + str(blk["text"])
                        changed.add("content")
                    elif btype == "thinking" and blk.get("thinking") and not self._claude_saw_partial_thinking:
                        self.append_thinking(str(blk["thinking"]))
                        changed.add("thinking")
                    elif btype == "tool_use":
                        if str(blk.get('id')) not in self._tool_index:
                            self.archive_content()
                            changed.update(('thinking', 'content'))
                        inp = blk.get("input")
                        detail = json.dumps(inp, ensure_ascii=False)[:400] if inp else ""
                        self.upsert_tool(
                            str(blk.get("id") or ""),
                            f"Tool: {blk.get('name', 'tool')}",
                            detail=detail,
                            status="running",
                        )
                        changed.add("tools")
        elif etype == "user":
            self._claude_saw_partial_text = self._claude_saw_partial_thinking = False
            msg = ev.get("message") or {}
            blocks = msg.get("content") or []
            if isinstance(blocks, list):
                for blk in blocks:
                    if isinstance(blk, dict) and blk.get("type") == "tool_result":
                        tid = str(blk.get("tool_use_id") or "")
                        is_err = bool(blk.get("is_error"))
                        raw_c = blk.get("content")
                        out_txt = raw_c if isinstance(raw_c, str) else json.dumps(raw_c, ensure_ascii=False)
                        self.upsert_tool(
                            tid,
                            "",
                            status="error" if is_err else "done",
                            output=str(out_txt or ""),
                        )
                        changed.add("tools")
        elif etype == "result":
            res_txt = ev.get("result")
            if isinstance(res_txt, str) and res_txt.strip() and not self.content.strip():
                self.content = res_txt
                changed.add("content")
            if ev.get("is_error") and isinstance(res_txt, str):
                self.errors.append(res_txt)
                changed.add("error")
        return changed

    def _agy_result_body(self, response: str) -> str:
        remaining = response.strip()
        current = self.content.strip()
        for matched, part in enumerate(self._archived_parts):
            if remaining.startswith(part):
                remaining = remaining[len(part):].lstrip()
                continue
            # 只在匹配归档时放宽空白；按原文偏移截取，不重排正文。
            pattern = r'\s+'.join(map(re.escape, part.split()))
            prefix = re.match(pattern, remaining)
            if prefix:
                remaining = remaining[prefix.end():].lstrip()
                continue
            if matched:
                return ''
            if current:
                return remaining if remaining.startswith(current) else ''
            normalized = ' '.join(remaining.split())
            return '' if any(' '.join(p.split()) in normalized for p in self._archived_parts) else remaining
        return remaining if len(remaining) >= len(current) else ''

    def _feed_agy(self, ev: dict[str, Any]) -> set[str]:
        self.agy_usage_scope = 'step'
        changed: set[str] = set()
        etype = str(ev.get("type") or ev.get("event") or "").lower()

        compact_types = ('checkpoint','compaction','context_compaction')
        if etype in compact_types:
            if isinstance(ev.get('usage'), dict):
                self._agy_usage(ev['usage'], ev.get('step_index'))
                changed.add('usage')
            st_state = str(ev.get('state','')).upper()
            return changed | self.record_compaction(ev, st_state not in ('RUNNING','STARTED','IN_PROGRESS','ACTIVE'),
                                                    failed=st_state in ('ERROR','FAILED','CANCELLED'))

        # AGY 1.5+ native stream-json (`init` / `step_update` / `result`)
        if etype == "init":
            if ev.get("conversation_id"):
                self.session_id = str(ev["conversation_id"])
                changed.add("session")
            return changed

        if etype == "step_update" and isinstance(ev.get("step_update"), dict):
            su = ev["step_update"]
            if su.get("conversation_id"):
                self.session_id = str(su["conversation_id"])
                changed.add("session")
            st_type = str(su.get("step_type") or "").lower()
            st_state = str(su.get("state") or "").upper()
            thought = next((su[key] for key in ('thought_delta','thinking_delta','thought','thinking','reasoning') if isinstance(su.get(key), str) and su[key]), '')
            if thought:
                self.append_thinking(thought)
                changed.add('thinking')
            u_su = su.get("usage")
            if isinstance(u_su, dict):
                self._agy_usage(u_su, su.get('step_index'))
                changed.add("usage")

            if st_type in compact_types:
                return changed | self.record_compaction(su, st_state not in ('RUNNING','STARTED','IN_PROGRESS','ACTIVE'),
                                                        failed=st_state in ('ERROR','FAILED','CANCELLED'))
            if st_type == "tool" or isinstance(su.get("tool_info"), dict) or su.get("tool_name"):
                tool_info = su.get("tool_info") if isinstance(su.get("tool_info"), dict) else {}
                tname = str(su.get("tool_name") or tool_info.get("name") or "tool")
                step_idx = su.get("step_index")
                tid = f"agy-step-{step_idx}" if step_idx is not None else f"agy-tool-{tname}-{len(self.tool_events)}"
                if tid not in self._tool_index:
                    self.archive_content()
                    changed.update(('thinking', 'content'))
                params = tool_info.get("parameters")
                if params is None:
                    params = tool_info.get("args") or tool_info.get("input") or ""
                if isinstance(params, dict):
                    summary = ""
                    for pkey in ("CommandLine", "command", "Path", "AbsolutePath", "TargetFile", "DirectoryPath", "Query", "query", "Url"):
                        if params.get(pkey):
                            summary = str(params[pkey])
                            break
                    detail = summary or json.dumps(params, ensure_ascii=False)
                else:
                    detail = str(params)
                out_raw = tool_info.get("output")
                if out_raw is None:
                    out_raw = tool_info.get("result") or tool_info.get("error") or ""
                out_s = out_raw if isinstance(out_raw, str) else json.dumps(out_raw, ensure_ascii=False)
                if st_state in ("DONE", "COMPLETED", "SUCCESS"):
                    t_status = "done"
                elif st_state in ("ERROR", "FAILED", "CANCELLED"):
                    t_status = "error"
                else:
                    t_status = "running"
                self.upsert_tool(tid, f"Tool: {tname}", detail=detail, status=t_status, output=out_s)
                changed.add("tools")
                return changed

            if st_type in ("thought", "thinking", "reasoning"):
                th = su.get("text_delta") or su.get("thought") or su.get("thinking") or su.get("text") or ""
                if isinstance(th, str) and th and th != thought:
                    self.append_thinking(th)
                    changed.add("thinking")
                return changed

            if st_type == "agent_response":
                index = su.get('step_index')
                delta = su.get('text_delta')
                if isinstance(delta, str) and delta and index not in self._agy_done:
                    previous = self._agy_steps.get(index, '')
                    if st_state == 'DONE' and delta == previous:
                        delta = ''
                    if delta:
                        if index is not None and not previous:
                            if not self.content.strip():
                                self.content = ''
                            elif delta.strip():
                                self.archive_content()
                                changed.update(('thinking', 'content'))
                            else:
                                # 新步骤尚无正文，不把空白记在上一段末尾。
                                return changed
                        elif index is None and not previous and self.content:
                            self.content += '\n\n'
                        self.content += delta
                        self._agy_steps[index] = previous + delta
                        changed.add('content')
                if st_state == 'DONE' and index is not None:
                    self._agy_done.add(index)
            return changed

        if etype == "result" and isinstance(ev.get("result"), dict):
            res_obj = ev["result"]
            if res_obj.get("conversation_id"):
                self.session_id = str(res_obj["conversation_id"])
                changed.add("session")
            u_res = res_obj.get("usage")
            if isinstance(u_res, dict):
                self._agy_usage(u_res, None, summary=True)
                changed.add("usage")
            response = res_obj.get('response')
            if isinstance(response, str) and response.strip():
                stripped_response = self._agy_result_body(response)
                if stripped_response:
                    self.content = stripped_response
                    changed.add("content")
            if res_obj.get("error") or res_obj.get('status') not in (None, '', 'SUCCESS'):
                self.errors.append(str(res_obj.get('error') or res_obj['status']))
                changed.add("error")
            return changed

        if etype in ("stream_event", "assistant", "user", "result") and (
            "message" in ev or "event" in ev or "result" in ev
        ):
            return self._feed_claude(ev)

        if "thought" in ev or "thinking" in ev or etype in ("thought", "thinking", "reasoning"):
            val = ev.get("thought") or ev.get("thinking") or ev.get("delta") or ev.get("text") or ""
            if isinstance(val, str) and val:
                self.append_thinking(val)
                changed.add("thinking")
                return changed

        if etype in ("tool_call", "tool_use", "tool_start", "tool"):
            tid = str(ev.get("id") or ev.get("call_id") or "")
            tname = str(ev.get("name") or ev.get("tool") or "tool")
            args = ev.get("args") or ev.get("input") or ""
            detail = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False)
            self.upsert_tool(tid, f"Tool: {tname}", detail=detail, status="running")
            changed.add("tools")
            return changed

        if etype in ("tool_result", "tool_end", "tool_output"):
            tid = str(ev.get("id") or ev.get("call_id") or "")
            out = ev.get("output") or ev.get("result") or ev.get("content") or ""
            out_s = out if isinstance(out, str) else json.dumps(out, ensure_ascii=False)
            self.upsert_tool(tid, "", status="done", output=out_s)
            changed.add("tools")
            return changed

        if etype in ("error", "fatal"):
            msg = str(ev.get("error") or ev.get("message") or ev)
            self.errors.append(msg)
            changed.add("error")
            return changed

        for tkey in ("delta", "text", "response", "content", "output"):
            val = ev.get(tkey)
            if isinstance(val, str) and val:
                if etype in ("final", "complete", "done", "response") and self.content:
                    break
                self.content += val
                changed.add("content")
                break
        return changed


MAX_QUEUED_TURNS_PER_THREAD = 10


class WireEvent(dict):
    def __init__(self, payload):
        super().__init__(payload)
        self.text = json.dumps(payload, ensure_ascii=False, separators=(',', ':'))


_DROPPABLE_WS_EVENTS = frozenset({'turn_update', 'thread_progress', 'turn_heartbeat'})


def enqueue_ws_event(q: asyncio.Queue, event: Any, *, droppable: bool | None = None) -> None:
    """将 WebSocket 事件安全入队：满队列时优先淘汰最旧可丢弃进度帧，绝不丢弃终态/关键事件。"""
    if droppable is None:
        etype = event.get('type') if isinstance(event, dict) else ''
        droppable = etype in _DROPPABLE_WS_EVENTS
    try:
        q.put_nowait(event)
        return
    except asyncio.QueueFull:
        pass
    items: list[Any] = []
    evicted = False
    while True:
        try:
            old = q.get_nowait()
        except asyncio.QueueEmpty:
            break
        old_type = old.get('type') if isinstance(old, dict) else ''
        if not evicted and old_type in _DROPPABLE_WS_EVENTS:
            evicted = True
            continue
        items.append(old)
    if droppable:
        for item in items:
            try:
                q.put_nowait(item)
            except asyncio.QueueFull:
                break
        if evicted:
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass
        return
    # 关键事件（turn_done / error / queue_updated / compact_done 等）必须确保入队。
    if not evicted and items:
        items.pop(0)
    for item in items:
        try:
            q.put_nowait(item)
        except asyncio.QueueFull:
            break
    try:
        q.put_nowait(event)
    except asyncio.QueueFull:
        pass


def _tools_signature(tools: list[dict[str, Any]]) -> tuple[Any, ...]:
    """为工具事件列表生成轻量结构签名，避免每次流式回调执行整表 deepcopy。"""
    sig = []
    for item in tools:
        detail = item.get('detail')
        output = item.get('output')
        d_str = detail if isinstance(detail, str) else ''
        o_str = output if isinstance(output, str) else ''
        sig.append((
            item.get('id'),
            item.get('title'),
            item.get('status'),
            item.get('duration_ms'),
            len(d_str),
            d_str[-64:] if len(d_str) > 64 else d_str,
            len(o_str),
            o_str[-64:] if len(o_str) > 64 else o_str,
        ))
    return tuple(sig)


def _stream_trace_signature(trace_stream: list[dict[str, Any]]) -> tuple[Any, ...]:
    """用条数与尾项身份生成 O(1) 签名，识别追加、前插及同长度文本替换。"""
    if not trace_stream:
        return (0,)
    tail = trace_stream[-1]
    if not isinstance(tail, dict):
        return (len(trace_stream), id(tail))
    text = tail.get('text')
    return (len(trace_stream), id(tail), tail.get('id'), tail.get('kind'),
            len(text) if isinstance(text, str) else None, id(text))


CUSTOM_MAIN_ENGINE_ERROR = ('独立 API 渠道不可直接作为主引擎运行，请先在「设置 → 模型与账号」中'
                            '将其挂载到具体 CLI（Codex / Claude Code / Factory Droid / Pi）后再选该 CLI 发起对话')


def _discovered_main_engine(db, engine):
    """返回已启用的扩展引擎规格，避免发现列表在主线程重复解析。"""
    if not engine.startswith('ext:'):
        return None
    spec = next((item for item in cd.get_enabled_discovered_engines(db)
                 if item.get('engine_id') == engine), None)
    if spec is None:
        raise ValueError('该扩展 CLI 未启用或未安装')
    return spec


def _builtin_agent_provider(db):
    """兼容无前缀登记与配置接口写入的 custom_ 前缀主键。"""
    return (get_custom_provider(db, cd.BUILTIN_AGENT_ID, include_secret=True)
            or get_custom_provider(db, 'custom_' + cd.BUILTIN_AGENT_ID, include_secret=True))


def _main_account(db, engine):
    """返回引擎当前活跃账号：内置与合法 ext:* 外部引擎统一走多账号表。"""
    if engine in ENGINE_SPECS or ea.is_discovered_engine(engine):
        return ea.active(db, engine)
    return ea.DEFAULT


def _workbuddy_account_site(db, engine, account):
    """解析 WorkBuddy 账号站点，供常驻池键与预热保持一致。"""
    if not is_workbuddy_engine(engine):
        return ''
    try:
        site = ea.account_site(db, engine, account) if db is not None else ''
    except Exception:
        site = ''
    if site not in getattr(ea, 'SITES', ('China', 'International')):
        site = workbuddy_engine_site(engine) or ''
    return site


def _main_slash_scope(db, engine, workspace):
    """扩展引擎复用默认作用域，避免查询不存在的内置账号组。"""
    return slash_commands.scope(db, engine if engine in ENGINE_SPECS else ea.DEFAULT, workspace)


def _reserve_thread_start(method):
    """启动窗口属于本槽；准备过程里的异步等待不能让第二轮同时进入。"""
    @wraps(method)
    async def run(self, thread_id, *args, **kwargs):
        if self.is_running(thread_id):
            raise RuntimeError("当前对话正在运行任务，请先等待完成或点击停止。")
        ready = asyncio.Event()
        self._starting[thread_id] = ready
        self._cancelled_threads.discard(thread_id)
        self._soft_cancelled_threads.discard(thread_id)

        async def launch():
            try:
                return await method(self, thread_id, *args, **kwargs)
            finally:
                self._starting.pop(thread_id, None)
                ready.set()
                self._release_idle_lease(thread_id)

        # 已提交给工作线程的 SQLite 写入无法取消；等其收尾后再让其他请求取得此会话。
        task = asyncio.create_task(launch())
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            if not task.done():
                self._cancelled_threads.add(thread_id)
                with contextlib.suppress(Exception):
                    await asyncio.shield(task)
            raise
    return run


# 子代理冒泡提问的短 TTL 缓存：enrich_thread_state 调用频繁，避免每次都扫描提问目录。
_SAQ_LIST_CACHE: dict[str, tuple[float, list]] = {}
_SAQ_LIST_TTL = 1.0


def _list_pending_subagent_questions_cached(thread_id: str) -> list:
    """带 1 秒 TTL 的未决子代理提问列表；查询失败一律按空列表兜底。"""
    thread_id = str(thread_id or '')
    now = time.monotonic()
    cached = _SAQ_LIST_CACHE.get(thread_id)
    if cached is not None and now - cached[0] < _SAQ_LIST_TTL:
        return cached[1]
    try:
        records = subagent_questions.list_pending_subagent_questions(thread_id)
    except Exception:
        records = []
    if len(_SAQ_LIST_CACHE) > 512:
        _SAQ_LIST_CACHE.clear()
    _SAQ_LIST_CACHE[thread_id] = (now, records)
    return records


def _invalidate_saq_list_cache(thread_id: str = '') -> None:
    """提问状态发生写入后立即失效缓存，保证广播出去的状态不含过期冒泡。"""
    if thread_id:
        _SAQ_LIST_CACHE.pop(str(thread_id), None)
    else:
        _SAQ_LIST_CACHE.clear()


def _attachment_folders_for_turn(
    attachments: list | None,
    workspace_dir: str | None,
    attachment_folders: list | None = None,
) -> list[str]:
    """从附件清单与工作区推导本轮需要保护的上传目录绝对路径。"""
    out: list[str] = []
    seen: set[str] = set()

    def add(path_value) -> None:
        if not path_value:
            return
        try:
            raw = str(path_value).strip()
            if not raw:
                return
            key = str(Path(raw).expanduser().resolve(strict=False))
        except OSError:
            key = str(path_value)
        if key not in seen:
            seen.add(key)
            out.append(key)

    for folder in attachment_folders or []:
        add(folder)
    root = None
    if workspace_dir:
        try:
            root = Path(workspace_dir).expanduser().resolve(strict=False) / '.tailai_uploads'
        except OSError:
            root = None
    for item in attachments or []:
        if not isinstance(item, dict):
            continue
        rel_path = item.get('rel_path')
        if not isinstance(rel_path, str) or not rel_path.strip():
            continue
        parts = rel_path.replace('\\', '/').split('/')
        if len(parts) < 2 or not parts[0].startswith('tailai-files-'):
            continue
        add((root / parts[0]) if root is not None else parts[0])
    return out


def _workbuddy_site_catalog(db, spec: dict[str, Any], site: str, help_text: str = '') -> list[dict[str, Any]]:
    """按站点读取 WorkBuddy 模型目录，双站缓存与目录严格隔离。"""
    legacy = ea._default_home('workbuddy')
    acct = ea.active_for_site(db, 'workbuddy', site)
    if not acct and site == 'International':
        cand = ea.active(db, 'workbuddy_intl')
        if cand and cand != ea.DEFAULT:
            acct = cand
    if acct:
        try:
            home = ea.home('workbuddy', acct, legacy)
        except ValueError:
            home = legacy
    else:
        home = legacy
    binary = str(spec.get('binary') or '')
    try:
        return list(wb.catalog(home, binary, help_text, site=site))
    except TypeError:
        return list(wb.catalog(home, binary, help_text))


def _workbuddy_site_models_map(
    db,
    spec: dict[str, Any],
    help_text: str = '',
    *,
    help_by_site: dict[str, str] | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """返回 WorkBuddy 中国站与国际站各自的可用模型目录。

    help_by_site 显式按站点提供帮助文本；各站点只消费自己的 help_text，
    绝不跨站复用。旧调用仅传 help_text 时仅用于 China 站。
    """
    if help_by_site is not None:
        per_site = {str(k): str(v or '') for k, v in help_by_site.items()}
    elif help_text:
        per_site = {'China': help_text}
    else:
        per_site = {}
    return {
        site: _workbuddy_site_catalog(db, spec, site, per_site.get(site, ''))
        for site in ea.SITES
    }


def _workbuddy_active_site(db, auth: dict[str, Any] | None = None) -> str:
    """解析当前 WorkBuddy 激活站点：优先槽位显式站点，其次本地授权站点。"""
    active_id = ea.active(db, 'workbuddy')
    try:
        site = ea.account_site(db, 'workbuddy', active_id)
    except Exception:
        site = ''
    if site in ea.SITES:
        return site
    if isinstance(auth, dict) and auth.get('logged_in') is True and auth.get('site') in ea.SITES:
        return str(auth['site'])
    return ''


class ThreadRunManager:
    """Manages active CLI runs, WebSocket pub/sub, cancellation, and auth status."""

    def __init__(self, db: HubDatabase, exit_router: LocalExitProxyRouter, *, drain_probe=None) -> None:
        self.db = db
        self.snapshot = Snapshot('engines', 90, db)
        exit_router.snapshot.db = db
        self.exit_router = exit_router
        # 排空态探测回调：由 app 层注入，AGY 静默看门狗据此缩短旧槽排空期的收尾阈值。
        self.drain_probe = drain_probe
        self._controls = {}
        # 当前轮活跃累加器；追加提交先于适配器启动时也能按原顺序补记锚点。
        self._turn_accs: dict[str, StreamTurnAccumulator] = {}
        self.state_revision = 0
        self._thread_state_revs: dict[str, int] = {}
        # 仅缓存已结束轮次的兜底提问角标，避免侧栏快照逐会话回表。
        self._followup_badges: dict[str, tuple[Any, int]] = {}
        self._starting: dict[str, asyncio.Event] = {}
        self._dequeueing: set[str] = set()
        self._compacting: set[str] = set()
        self._compacting_meta: dict[str, dict] = {}
        self._active_tasks: dict[str, asyncio.Task[None]] = {}
        self._auto_compact_tasks: dict[str, asyncio.Task[None]] = {}
        # 当前回合主+子代理合并进度；供本槽侧栏与 /internal/runtime-status 只读读取。
        self._live_progress: dict[str, dict[str, Any]] = {}
        self.agy_live_metrics: dict[str, tuple[int, dict[str, Any]]] = {}
        self._active_procs: dict[str, asyncio.subprocess.Process] = {}
        self._active_proc_meta: dict[str, dict[str, Any]] = {}
        self._probing: set[str] = set()
        # 外部发现 CLI 登录态探活缓存：键为 ext:<slug>，供 bootstrap / refresh 复用。
        self._discovered_auth_map: dict[str, dict[str, Any]] = {}
        self._discovered_auth_updated_at: float = 0.0
        # 保留等锁表兼容旧控制接口；记录当前实例活跃的可写主对话用于同专属目录非阻塞并发提示。
        self._waiting_lock_threads: dict[str, dict[str, Any]] = {}
        self._active_auto_turns: dict[str, dict[str, str]] = {}
        self._cancelled_threads: set[str] = set()
        self._soft_cancelled_threads: set[str] = set()
        self._interrupt_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
        self._queued_turns: dict[str, list[dict[str, Any]]] = {}
        # 回调不可序列化，也不进入公开队列快照；按队列项 id 生命周期单独保存。
        self._queued_turn_callbacks: dict[str, dict[str, Any]] = {}
        self._question_watchers: set[asyncio.Task[None]] = set()
        # 队列项持有上传目录引用计数，出队后转交运行轮次保护，避免附件被后台回收。
        self._queued_folder_refs: dict[str, list[str]] = {}
        self._queue_paused: dict[str, bool] = {}
        self._suppress_auto_dequeue: set[str] = set()
        self._global_subscribers: set[asyncio.Queue[dict[str, Any]]] = set()
        self._subscribers: dict[str, set[asyncio.Queue[dict[str, Any]]]] = {}
        # (engine, 原生 session_id) → 补充规则指纹；同会话续聊规则未变时跳过重复注入。
        self._session_rule_fingerprints: dict[tuple[str, str], str] = {}
        self.on_turn_done_hook = None
        # 官方 WorkBuddy CLI 启动后的使用中签到通知钩子，缺省时走本地延迟导入实现。
        self.on_engine_used_hook = None
        # 统一推送底座由 app.py 注入，缺省时保持完全本地收尾。
        self.push_hub: Any = None
        # 托管 Auto 审批闸门：由 app/http 装配层注入同一实例，缺省时按需基于 db 惰性构建。
        self.action_gate: Any = None
        # 可选注入：额度探测器与切号成功回调，缺省时自动切号仍可基于本地冷却记录工作。
        self.quota_inspector = None
        self.on_account_switched_hook: Callable[[str], Any] | None = None
        # 可选注入：跨会话零耗接力服务（relay_engine.ThreadRelayService）。缺省 None 时
        # on_question 不做自动采纳，轮次终态也不触发 handle_upstream_finished。
        self.relay_service: Any = None
        # 可选注入：长任务精细提醒服务（reminder_engine.LongTaskReminderService）。缺省 None 时
        # 轮次终态收口不发送完工提醒，提醒引擎仍可通过自身 5 秒巡检独立工作。
        self.reminder_service: Any = None

    def _resolve_action_gate(self):
        """返回托管 Auto 使用的审批闸门；未注入时基于当前 db 惰性构建并复用。"""
        gate = getattr(self, 'action_gate', None)
        if gate is not None:
            return gate
        try:
            from .action_gate import ActionGateManager
            gate = ActionGateManager(
                self.db,
                broadcast_fn=getattr(self, 'broadcast_global', None),
                push_hub=getattr(self, 'push_hub', None),
            )
        except Exception:
            gate = None
        self.action_gate = gate
        return gate

    def clear_thread_permissions(self, thread_id: str) -> None:
        """线程清理钩子：释放该会话在托管 Auto 下的进程内会话白名单。"""
        gate = getattr(self, 'action_gate', None)
        if gate is None:
            return
        clear = getattr(gate, 'clear_session_grants', None)
        if callable(clear):
            try:
                clear(str(thread_id or ''))
            except Exception:
                pass

    async def close(self) -> None:
        """关闭运行器持有的常驻引擎连接；当前显式回收 Kimi ACP 空闲进程。"""
        for task in list(self._question_watchers):
            task.cancel()
        if self._question_watchers:
            await asyncio.gather(*list(self._question_watchers), return_exceptions=True)
        self._question_watchers.clear()
        from .kimi_acp_server import close_kimi_pool
        await close_kimi_pool()

    def _build_agy_drain_probe(self):
        """构造排空态探测回调；探测缺失或异常一律按未排空处理，不影响主流程。"""
        probe = getattr(self, 'drain_probe', None)

        def is_draining() -> bool:
            try:
                return bool(probe()) if callable(probe) else False
            except Exception:
                return False
        return is_draining

    def _build_agy_subagent_probe(self, thread_id, assistant_msg_id):
        """构造子代理在跑探测回调：优先按消息实时轻查，缺消息 ID 时回退按会话查询。"""
        def has_active_subagents() -> bool:
            try:
                if assistant_msg_id is not None:
                    list_running = getattr(self.db, 'list_running_subagent_runs_for_message', None)
                    if callable(list_running):
                        return bool(list_running(thread_id, assistant_msg_id))
                    return False
                list_running = getattr(self.db, 'list_running_subagent_runs_for_thread', None)
                return bool(list_running(thread_id)) if callable(list_running) else False
            except Exception:
                return False
        return has_active_subagents

    def _notify_engine_used(self, engine: str, account_id: str) -> None:
        """通知一次引擎使用中签到；签到失败不得阻断主对话流程。"""
        try:
            if callable(self.on_engine_used_hook):
                self.on_engine_used_hook(engine, account_id)
                return
            if is_workbuddy_engine(engine):
                # 延迟导入避免模块循环依赖，仅在使用时才加载签到实现。
                from . import workbuddy_checkin
                fn = getattr(workbuddy_checkin, 'record_workbuddy_account_usage', None)
                if callable(fn):
                    fn(self.db, account_id, engine=engine)
        except Exception:
            # 签到仅为旁路统计：任何异常都静默忽略，绝不打断对话执行。
            pass

    def bump_thread_state(self, thread_id: str) -> None:
        if thread_id:
            self._thread_state_revs[thread_id] = self._thread_state_revs.get(thread_id, 0) + 1

    def thread_state_revision(self, thread_id: str) -> int:
        return self._thread_state_revs.get(thread_id, 0)

    def subscribe_global(self):
        queue = asyncio.Queue(maxsize=500)
        self._global_subscribers.add(queue)
        return queue

    def unsubscribe_global(self, queue):
        self._global_subscribers.discard(queue)

    def _broadcast_usage_updated(self):
        """非阻塞广播用量更新；前端或测试替身异常绝不影响主流程。"""
        try:
            self.broadcast_global({'type': 'usage_updated'})
        except Exception:
            pass

    def broadcast_global(self, event):
        etype = event.get('type')
        if etype == 'thread_state' and isinstance(event.get('thread'), dict) and 'pending_question' in event['thread']:
            # 全局线程状态只带待回答标量，完整选项统一由会话详情接口按需返回。
            event = dict(event)
            event['thread'] = dict(event['thread'])
            event['thread'].pop('pending_question', None)
        if etype != 'thread_progress':
            self.state_revision += 1
            tid = event.get('thread_id') or (event.get('thread') or {}).get('id')
            if tid:
                self.bump_thread_state(str(tid))
        if self._global_subscribers:
            wire = WireEvent(event)
            for queue in list(self._global_subscribers):
                enqueue_ws_event(queue, wire, droppable=(etype == 'thread_progress'))

    def get_live_progress_map(self) -> dict[str, dict]:
        """返回当前实例活跃回合的合并进度浅拷贝，并同步待回答标量。"""
        # 仅返回已产生实时遥测的回合；尚无进度的活跃回合交给侧栏走数据库快照兜底，
        # 避免只含待回答标量的占位字典经字段瘦身后变成空 live_progress 覆盖真实统计。
        progress_map = {thread_id: dict(progress) for thread_id, progress in self._live_progress.items()}
        for thread_id, progress in progress_map.items():
            pending = self._pending_question_for_thread(thread_id)
            progress.update(awaiting_input=bool(pending),
                            pending_question_count=len(pending.get('questions') or []) if pending else 0,
                            pending_question_mode=pending.get('mode') if pending else None)
        return progress_map

    def get_pending_questions_map(self) -> dict[str, dict]:
        """返回待回答载荷，并完整保留同线程的所有子代理冒泡提问。"""
        pending_map = {}
        for thread_id in set(self._live_progress) | self.active_thread_ids():
            pending = self.get_pending_question(thread_id)
            if not pending:
                continue
            item = deepcopy(pending)
            saq = _list_pending_subagent_questions_cached(thread_id)
            if saq:
                item['subagent_questions'] = [
                    subagent_questions.format_question_for_thread_ui(record) for record in saq]
            pending_map[thread_id] = item
        return pending_map

    def _pending_question_for_thread(self, thread_id: str) -> dict | None:
        """统一读取主线程实时提问与冒泡子代理提问，避免运行状态口径分叉。"""
        control = self._controls.get(thread_id)
        live_q = control.pending_question if control else None
        if live_q is None:
            pending_saq = _list_pending_subagent_questions_cached(thread_id)
            if pending_saq:
                try:
                    live_q = subagent_questions.format_question_for_thread_ui(pending_saq[0])
                except Exception:
                    live_q = None
        return live_q

    def _structured_question_payload(self, thread_id: str, pending: dict[str, Any]) -> dict[str, Any]:
        """补齐 IM 回调与推送需要的稳定字段，不修改引擎持有的原始载荷。"""
        payload = deepcopy(pending) if isinstance(pending, dict) else {}
        questions = payload.get('questions') if isinstance(payload.get('questions'), list) else []
        first = questions[0] if questions and isinstance(questions[0], dict) else {}
        thread = self.db.get_thread(thread_id) or {}
        payload.update(
            id=str(payload.get('id') or payload.get('question_id') or ''),
            question_id=str(payload.get('id') or payload.get('question_id') or ''),
            thread_id=str(thread_id),
            thread_title=str(payload.get('thread_title') or thread.get('title') or '云端会话'),
            input_kind=str(payload.get('input_kind') or first.get('input_kind') or
                           ('choice' if first.get('options') else 'text')),
            multi_select=bool(payload.get('multi_select', first.get('multi_select', False))),
            subagent_run_id=str(payload.get('subagent_run_id') or payload.get('source_run_id') or ''),
        )
        return payload

    async def _invoke_question_opened(self, callback: Callable[[dict[str, Any]], Any],
                                       thread_id: str, pending: dict[str, Any]) -> None:
        """异步调用提问打开回调；同步/协程回调均支持，异常只记旁路日志。"""
        try:
            result = callback(self._structured_question_payload(thread_id, pending))
            if inspect.isawaitable(result):
                await result
        except Exception:
            logging.exception('提问打开回调异常 (thread_id=%s)', thread_id)

    async def _watch_subagent_question_openings(self, thread_id: str, turn_task: asyncio.Task[None],
                                                callback: Callable[[dict[str, Any]], Any],
                                                seen_ids: set[str]) -> None:
        """轮次运行期间补捕子代理冒泡提问打开事件，避免只轮询详情时丢 IM 回调。"""
        while True:
            try:
                records = subagent_questions.list_pending_subagent_questions(thread_id)
            except Exception:
                records = []
            for record in records:
                qid = str(record.get('id') or '')
                if not qid or qid in seen_ids:
                    continue
                seen_ids.add(qid)
                _invalidate_saq_list_cache(thread_id)
                await self._invoke_question_opened(callback, thread_id,
                    subagent_questions.format_question_for_thread_ui(record))
            if turn_task.done():
                break
            await asyncio.sleep(0.25)

    def get_pending_question(self, thread_id: str) -> dict | None:
        """按主线程实时、子代理冒泡、历史 followup 的顺序返回完整待回答问题。"""
        pending = self._pending_question_for_thread(thread_id)
        if pending:
            return self._structured_question_payload(thread_id, pending)
        thread = self.db.get_thread(thread_id)
        if not thread:
            return None
        followup = self.followup_question_for_thread(thread)
        if followup:
            return self._structured_question_payload(thread_id, followup)
        return None

    def invalidate_auth_cache(self) -> None:
        ea.invalidate_snapshots(self, 'snapshot')

    def _notify_account_switched(self, engine: str, group: dict[str, Any], *, from_account: str,
                                 from_label: str, to_account: str, to_label: str, model: str,
                                 ui_prefs: dict[str, Any] | None = None,
                                 trigger: str = '', reason: str = '') -> None:
        """切号后统一清理认证缓存、触发回调并全局广播，钩子异常不得打断主流程。"""
        self.invalidate_auth_cache()
        if callable(self.on_account_switched_hook):
            try:
                self.on_account_switched_hook(engine)
            except Exception:
                logging.exception('账号切换回调异常 (engine=%s)', engine)
        payload = {
            'type': 'engine_account_changed',
            'engine': engine,
            'group': group,
            'auto_switched': True,
            'preserve_model': True,
            'from_account': from_account,
            'from_label': from_label,
            'to_account': to_account,
            'to_label': to_label,
            'model': model,
        }
        # 区分预检、运行中与积分到期三种切号原因，前端据此展示不同提示。
        if trigger:
            payload['trigger'] = trigger
        if reason:
            payload['reason'] = reason
        self.broadcast_global(payload)
        # 自动切号同步了子代理偏好时补充广播，前端据此刷新设置项。
        if ui_prefs:
            self.broadcast_global({'type': 'ui_prefs_updated', 'ui_prefs': ui_prefs})
        # 自动切号落到新账号时，若该账号今日尚未拉取过模型，后台异步拉取一次。
        if to_account:
            try:
                ams.maybe_schedule_daily_model_sync(
                    self.db, self, self.exit_router, engine, to_account,
                    trigger='daily_first_use',
                    quota_inspector=getattr(self, 'quota_inspector', None),
                )
            except Exception:
                logging.debug('切号后调度每日模型拉取失败 (%s:%s)', engine, to_account, exc_info=True)

    def is_running(self, thread_id: str) -> bool:
        task = self._active_tasks.get(thread_id)
        return thread_id in self._starting or thread_id in self._compacting or bool(task and not task.done())

    def active_thread_ids(self):
        tasks = {tid for tid, task in self._active_tasks.items() if not task.done()}
        procs = {tid for tid, proc in self._active_procs.items() if proc.returncode is None}
        return tasks | procs | self._compacting | self._starting.keys() | self._dequeueing

    def queued_thread_ids(self):
        return {tid for tid, items in self._queued_turns.items() if items}

    def active_count(self):
        return len(self.active_thread_ids() | self.queued_thread_ids())

    def _release_idle_lease(self, tid):
        if tid not in self.active_thread_ids() and not self._queued_turns.get(tid):
            self.db.delete_run_lease(tid)

    def is_queue_paused(self, thread_id: str) -> bool:
        return bool(self._queue_paused.get(thread_id) and self._queued_turns.get(thread_id))

    @staticmethod
    def _public_item(item):
        return deepcopy({key: value for key, value in item.items() if key != 'attachment_folders'})

    def list_queued_turns(self, thread_id: str) -> list[dict[str, Any]]:
        return [self._public_item(item) for item in self._queued_turns.get(thread_id, [])]

    def get_queue_items(self, thread_id: str) -> list[dict[str, Any]]:
        """公开队列查询别名；返回值与 list_queued_turns 一致且不含回调。"""
        return self.list_queued_turns(thread_id)

    def report_compact_progress(self, tid, phase):
        meta = self._compacting_meta.get(tid)
        if meta is not None and phase != meta['phase']:
            self._compacting_meta[tid] = dict(meta, phase=phase)
            self._broadcast(tid, dict(type='compact_progress', thread_id=tid, compacting_meta=self._compacting_meta[tid]))

    def enrich_thread_state(self, thread: dict[str, Any]) -> dict[str, Any]:
        tid = thread['id']
        wlock = self._waiting_lock_threads.get(tid)
        thread.update(waiting_lock=bool(wlock),
                      waiting_lock_info=({k: wlock[k] for k in ('holders', 'overlaps', 'message_id', 'started_at')}
                                         if wlock else None))
        thread.update(compacting=tid in self._compacting, compacting_meta=self._compacting_meta.get(tid))
        items = self.list_queued_turns(tid)
        control = self._controls.get(tid)
        thread.update(active_turn_id=control.id if control else None,
                      supports_steer=bool(control and control.supports_steer),
                      supports_interrupt=bool(control and control.supports_interrupt),
                      running_input_mode=control.running_input_mode if control else None)
        thread.update(running=self.is_running(tid), queued_turns=items, queued_count=len(items),
                      queue_paused=self.is_queue_paused(tid))
        live_q = self._pending_question_for_thread(tid)
        thread.update(awaiting_input=bool(live_q), pending_question=live_q,
                      pending_question_count=len(live_q.get('questions') or []) if live_q else 0,
                      pending_question_mode=live_q.get('mode') if live_q else None)
        # 暂搁、引擎轨迹与本轮变更文件始终透出；内存态残缺字典按缺省值兜底，兼容旧库。
        thread.update(snooze_until=thread.get('snooze_until') or 0.0,
                      is_snoozed=bool(thread.get('is_snoozed')),
                      engine_history=list(thread.get('engine_history') or []),
                      last_turn_changed_files=list(thread.get('last_turn_changed_files') or []))
        return thread

    def get_dismissed_followup_questions(self) -> dict:
        """读取跨轮次忽略的兜底提问记录，并兼容旧版非字典设置。"""
        dismissed = self.db.get_setting('dismissed_followup_questions', {})
        return dismissed if isinstance(dismissed, dict) else {}

    def dismiss_followup_question(self, thread_id: str, message_id: Any) -> None:
        """忽略一条历史提问，仅保留最近 200 条并刷新侧栏版本。"""
        dismissed = dict(self.get_dismissed_followup_questions())
        dismissed.pop(str(thread_id), None)
        dismissed[str(thread_id)] = str(message_id)
        dismissed = dict(list(dismissed.items())[-200:])
        self.db.set_setting('dismissed_followup_questions', dismissed)
        self._followup_badges.pop(thread_id, None)
        self.state_revision += 1
        self.bump_thread_state(thread_id)

    def followup_question_for_thread(self, thread: dict, last_message: dict | None = None) -> dict | None:
        """从非运行会话的完整末条消息中提取尚未回答的兜底提问。"""
        if self.is_running(thread['id']):
            return None
        control = self._controls.get(thread['id'])
        if control is not None and control.pending_question is not None:
            return None
        if last_message is None:
            # 只取末条完整消息，确保 slim 投影遗漏的工具详情不会造成误判。
            last_message = (self.db.message_page(thread['id'], slim=False)['messages'] or [None])[-1]
        dismissed = self.get_dismissed_followup_questions()
        # 设置表使用紧凑的线程到消息映射，提取器则兼容布尔值与嵌套字典。
        dismissed_message = dismissed.get(str(thread['id']))
        if dismissed_message is not None and str(dismissed_message) == str((last_message or {}).get('id')):
            return None
        return interactive_questions.extract_followup_question(
            thread, last_message, dismissed_map=dismissed)

    def respond_pending_question(self, thread_id: str, question_id: str, action: str,
                                 answers: dict | None = None, note: str = '') -> dict:
        """校验并回答实时提问，立即解除引擎任务的等待。

        question_id 以 saq_ 开头时优先走子代理冒泡提问中继：回答落盘后立即广播
        解除 awaiting_input，等待中的子代理进程轮询到结果后自行恢复。
        """
        if str(question_id or '').startswith(subagent_questions.QID_PREFIX):
            record = subagent_questions.get_subagent_question(question_id)
            if record is None:
                raise LookupError('该子代理提问已过期或已处理')
            try:
                formatted = subagent_questions.format_question_for_thread_ui(record)
            except Exception:
                formatted = {'questions': []}
            cleaned_answers, cleaned_note = interactive_questions.validate_question_submission(
                formatted, action, answers, note)
            subagent_questions.answer_subagent_question(
                question_id, action=action, answers=cleaned_answers, note=cleaned_note)
            _invalidate_saq_list_cache(thread_id)
            # 中继完成后立即刷新会话状态：解除 awaiting_input 并推送最新线程快照。
            try:
                self.state_revision += 1
                self.bump_thread_state(thread_id)
                self._broadcast(thread_id, dict(type='turn_question', thread_id=thread_id, message_id=None,
                                                awaiting_input=False, pending_question=None, event=action))
                current = self.enrich_thread_state(self.db.get_thread(thread_id) or {'id': thread_id})
                current.pop('pending_question', None)
                self.broadcast_global(dict(type='thread_state', thread_id=thread_id, thread=current))
            except Exception:
                # 广播旁路失败不影响中继结果，子代理侧轮询仍能读到落盘回答。
                logging.exception("子代理提问回答广播异常 (thread_id=%s)", thread_id)
            return dict(ok=True, mode='live', source='subagent', action=action, question_id=question_id,
                        run_id=str(record.get('run_id') or ''),
                        summary=interactive_questions.summarize_question_answers(
                            formatted, action, cleaned_answers, cleaned_note))
        control = self._controls.get(thread_id)
        pending = control.pending_question if control else None
        if not pending:
            raise KeyError('当前没有等待回答的提问')
        if str(pending.get('id')) != str(question_id):
            raise LookupError('该提问已过期或已处理')
        cleaned_answers, cleaned_note = interactive_questions.validate_question_submission(
            pending, action, answers, note)
        acc = self._turn_accs.get(thread_id)
        if acc is not None:
            # 回答或跳过前把结构化决议快照写回关联工具事件与提问轨迹条目。
            interactive_questions.apply_question_resolution(
                pending, action, cleaned_answers, cleaned_note,
                tool_events=acc.tool_events, trace_stream=acc.trace_stream)
        control.answer_question(question_id, action, cleaned_answers, cleaned_note)
        return dict(ok=True, mode='live', action=action, question_id=question_id,
                    summary=interactive_questions.summarize_question_answers(
                        pending, action, cleaned_answers, cleaned_note))

    @staticmethod
    def _normalize_question_answers(pending: dict[str, Any], answers: dict[str, Any]) -> dict[str, Any]:
        """兼容 IM 的标量/列表答案与网页的 selected 结构。"""
        questions = pending.get('questions') if isinstance(pending.get('questions'), list) else []
        by_id = {str(item.get('id')): item for item in questions if isinstance(item, dict)}
        normalized = {}
        for key, value in answers.items():
            question = by_id.get(str(key), {})
            if isinstance(value, dict):
                normalized[str(key)] = value
            elif isinstance(value, list):
                normalized[str(key)] = {'selected': value}
            elif question.get('input_kind') == 'text':
                normalized[str(key)] = {'other_text': str(value)}
            else:
                normalized[str(key)] = {'selected': [str(value)]}
        return normalized

    @staticmethod
    def _question_answers_from_raw(pending: dict[str, Any], answers: dict | None, raw_text: str) -> tuple[dict | None, str]:
        """将 IM 的纯文本回答兼容地转换为结构化 answers；多题时保留为备注。"""
        if isinstance(answers, dict):
            return ThreadRunManager._normalize_question_answers(pending, answers), str(raw_text or '')
        raw = str(raw_text or '').strip()
        if not raw:
            return None, ''
        if raw.startswith('{'):
            try:
                parsed = json.loads(raw)
            except (TypeError, ValueError):
                parsed = None
            if isinstance(parsed, dict):
                return ThreadRunManager._normalize_question_answers(pending, parsed), ''
        questions = pending.get('questions') if isinstance(pending.get('questions'), list) else []
        if len(questions) == 1 and isinstance(questions[0], dict):
            qid = str(questions[0].get('id') or 'q1')
            if questions[0].get('input_kind') == 'text':
                return {qid: {'other_text': raw}}, ''
            return {qid: {'selected': [raw]}}, ''
        return None, raw

    def _record_followup_question_resolution(self, thread_id: str, followup: dict,
                                             action: str, answers: dict | None = None, note: str = '') -> None:
        """同步历史提问的决议与 dismiss 状态，避免网页继续展示旧卡片。"""
        message_id = followup.get('message_id') if isinstance(followup, dict) else None
        if message_id is None:
            return
        try:
            trace = self.db.message_trace(thread_id, int(message_id))
        except (TypeError, ValueError):
            trace = None
        if isinstance(trace, dict):
            tool_events = trace.get('tool_events') if isinstance(trace.get('tool_events'), list) else []
            stage_metrics = trace.get('stage_metrics') if isinstance(trace.get('stage_metrics'), dict) else {}
            trace_stream = stage_metrics.get('trace_stream') if isinstance(stage_metrics.get('trace_stream'), list) else []
            interactive_questions.apply_question_resolution(
                followup, action, answers or {}, note,
                tool_events=tool_events, trace_stream=trace_stream)
            fields: dict[str, Any] = {'tool_events': tool_events}
            if trace_stream:
                fields['stage_metrics'] = dict(stage_metrics, trace_stream=trace_stream)
            self.db.update_message(int(message_id), **fields)
        self.dismiss_followup_question(thread_id, message_id)
        self._followup_badges.pop(thread_id, None)

    async def respond_question_unified(self, thread_id: str, answers: dict | None = None,
                                       raw_text: str = '', question_id: str = '', action: str = 'submit') -> dict[str, Any]:
        """统一回答 live 主线程、子代理冒泡与历史 followup 提问。"""
        action = str(action or 'submit').strip()
        pending = self.get_pending_question(thread_id)
        selected_id = str(question_id or (pending or {}).get('id') or '').strip()
        if not selected_id:
            raise KeyError('当前没有等待回答的提问')
        if selected_id.startswith(subagent_questions.QID_PREFIX):
            record = subagent_questions.get_subagent_question(selected_id)
            if record is None:
                raise LookupError('该子代理提问已过期或已处理')
            formatted = subagent_questions.format_question_for_thread_ui(record)
            parsed_answers, note = self._question_answers_from_raw(formatted, answers, raw_text)
            return self.respond_pending_question(thread_id, selected_id, action, parsed_answers, note)
        control = self._controls.get(thread_id)
        live = control.pending_question if control else None
        if live is not None:
            if str(live.get('id')) != selected_id:
                raise LookupError('该提问已过期或已处理')
            parsed_answers, note = self._question_answers_from_raw(live, answers, raw_text)
            return self.respond_pending_question(thread_id, selected_id, action, parsed_answers, note)
        thread = self.db.get_thread(thread_id)
        followup = self.followup_question_for_thread(thread) if thread else None
        if not followup or str(followup.get('id')) != selected_id:
            raise LookupError('该提问已过期或已处理')
        parsed_answers, note = self._question_answers_from_raw(followup, answers, raw_text)
        cleaned_answers, cleaned_note = interactive_questions.validate_question_submission(
            followup, action, parsed_answers, note)
        if action in ('skip', 'decline', 'cancel'):
            self._record_followup_question_resolution(
                thread_id, followup, action, cleaned_answers, cleaned_note)
            self.state_revision += 1
            self.bump_thread_state(thread_id)
            self._broadcast(thread_id, dict(type='turn_question', thread_id=thread_id,
                message_id=followup.get('message_id'), awaiting_input=False,
                pending_question=None, event=action))
            fresh = self.enrich_thread_state(self.db.get_thread(thread_id) or {'id': thread_id})
            fresh.pop('pending_question', None)
            self.broadcast_global(dict(type='thread_state', thread_id=thread_id, thread=fresh))
            return dict(ok=True, mode='followup', source='followup', action=action,
                        question_id=selected_id, summary='已跳过提问')
        answer_text = interactive_questions.format_followup_answer_text(
            followup, cleaned_answers, cleaned_note)
        override = thread.get('subagent_override') if isinstance(thread.get('subagent_override'), dict) else {}
        await self.start_turn(
            thread_id=thread_id, user_text=answer_text,
            engine=str(thread.get('preferred_engine') or 'agy'),
            model=str(thread.get('preferred_model') or ''),
            effort=str(thread.get('preferred_effort') or ''),
            exit_choice=str(thread.get('preferred_exit') or 'auto'),
            permission_mode=str(thread.get('permission_mode') or 'auto'),
            workspace_dir=thread.get('workspace_dir'),
            account_mode=str(thread.get('preferred_account_mode') or ''),
            account=str(thread.get('preferred_account') or ''),
            default_subagent=str(override.get('harness') or ''),
            default_subagent_model=str(override.get('model') or ''),
            default_subagent_effort=str(override.get('effort') or ''),
            default_subagent_account=str(override.get('account') or ''),
            default_subagent_account_locked=override.get('account_locked'),
            preserve_thread_prefs=True,
        )
        self._record_followup_question_resolution(
            thread_id, followup, action, cleaned_answers, cleaned_note)
        return dict(ok=True, mode='followup', source='followup', action='submit',
                    question_id=selected_id,
                    summary=interactive_questions.summarize_question_answers(
                        followup, 'submit', cleaned_answers, cleaned_note),
                    answer_text=answer_text, started=True)

    def _broadcast_queue(self, thread_id: str, *, release_lease: bool = True) -> None:
        if release_lease:
            self._release_idle_lease(thread_id)
        self._broadcast(thread_id, dict(type='queue_updated', thread_id=thread_id,
                                        queued_turns=self.list_queued_turns(thread_id),
                                        queue_paused=self.is_queue_paused(thread_id)))

    @staticmethod
    def _cleanup_attachment_folders(folders: list[str], workspace_dir: str | None) -> None:
        if not workspace_dir:
            return
        root = Path(workspace_dir).resolve() / '.tailai_uploads'
        if root.is_symlink():
            return
        for folder in folders:
            path = Path(folder)
            if not path.is_symlink() and path.resolve().parent == root and path.name not in ('.', '..'):
                shutil.rmtree(path, ignore_errors=True)

    async def enqueue_turn(self, thread_id: str, user_text: str, engine: str, model: str = '', effort: str = '',
                           exit_choice: str = 'auto', permission_mode: str = 'auto', workspace_dir: str | None = None,
                           attachments: list | None = None, attachment_folders: list[str] | None = None, default_subagent: str = '', default_subagent_model: str = '', default_subagent_effort: str = '', default_subagent_timeout: int | None = None, delegate_review_rounds: int | None = None,
                           default_subagent_account: str = '', delegate_max_parallel: int | None = None,
                           subagent_lock_wait_sec: int | None = None, agy_native_orchestrator: bool | None = None,
                           subagent_isolation_mode: str | None = None,
                           subagent_conflict_policy: str | None = None,
                           default_subagent_account_locked: bool | None = None,
                           subagent_step_timeout: int | None = None, subagent_verify_rounds: int | None = None,
                           subagent_account_max_concurrency: int | None = None,
                           subagent_account_concurrency_floor: int | None = None,
                           advisor_enabled: bool = False,
                           advisor_harness: str = '', advisor_gate_limit: int = 3, advisor_breaker_pct: float = 30,
                           on_turn_finished: Callable[[dict[str, Any]], Any] | None = None,
                           on_question_opened: Callable[[dict[str, Any]], Any] | None = None,
                           suppress_push: bool = False, preserve_thread_prefs: bool = False,
                           **run_options) -> dict[str, Any]:
        if engine.startswith('custom_'):
            raise ValueError(CUSTOM_MAIN_ENGINE_ERROR)
        starting = self._starting.get(thread_id)
        if starting:
            await starting.wait()
        thread = self.db.get_thread(thread_id)
        if not thread:
            raise ValueError('对话不存在')
        # 将加入队列时的会话账号策略固定下来；空自动策略仍允许执行时选择兼容账号。
        if not run_options.get('account_mode') and not run_options.get('account'):
            if thread.get('preferred_engine') == engine:
                run_options.update(account_mode=thread.get('preferred_account_mode') or '',
                                   account=thread.get('preferred_account') or '')
            if not run_options.get('account_mode'):
                # 无策略旧会话先按旧规则检查多账号歧义，再记住本队列项的自动策略。
                gb.resolve_main_account(self.db, engine, model, '', '')
                run_options['account_mode'] = 'auto'
        options = dict(**run_options, default_subagent=default_subagent, default_subagent_model=default_subagent_model, default_subagent_effort=default_subagent_effort, default_subagent_timeout=default_subagent_timeout, delegate_review_rounds=delegate_review_rounds, engine=engine, model=model, effort=effort, exit_choice=exit_choice, permission_mode=permission_mode,
                       default_subagent_account=default_subagent_account,
                       default_subagent_account_locked=default_subagent_account_locked,
                       delegate_max_parallel=delegate_max_parallel, subagent_lock_wait_sec=subagent_lock_wait_sec,
                       subagent_isolation_mode=subagent_isolation_mode,
                       subagent_conflict_policy=subagent_conflict_policy,
                       subagent_account_max_concurrency=subagent_account_max_concurrency,
                       subagent_account_concurrency_floor=subagent_account_concurrency_floor,
                       subagent_step_timeout=subagent_step_timeout, subagent_verify_rounds=subagent_verify_rounds,
                       agy_native_orchestrator=agy_native_orchestrator,
                       advisor_enabled=advisor_enabled,
                       advisor_harness=advisor_harness, advisor_gate_limit=advisor_gate_limit,
                       advisor_breaker_pct=advisor_breaker_pct,
                       workspace_dir=workspace_dir or thread['workspace_dir'], attachments=list(attachments or []),
                       suppress_push=suppress_push, preserve_thread_prefs=preserve_thread_prefs)
        callbacks = dict(on_turn_finished=on_turn_finished, on_question_opened=on_question_opened)
        protected_folders = _attachment_folders_for_turn(
            options.get('attachments'), options.get('workspace_dir'), attachment_folders)
        if not self.is_running(thread_id) and not self._queued_turns.get(thread_id):
            if protected_folders:
                acquire_upload_dirs(protected_folders)
            try:
                started = await self.start_turn(thread_id, user_text, on_turn_finished=on_turn_finished,
                                                 on_question_opened=on_question_opened, **options)
            finally:
                # start_turn 已为运行中的任务单独持有目录引用，这里释放入队临时保护。
                if protected_folders:
                    release_upload_dirs(protected_folders)
            self.enrich_thread_state(started['thread'])
            return dict(queued=False, steered=False, started_immediately=True, **started,
                        queued_turns=self.list_queued_turns(thread_id))
        items = self._queued_turns.setdefault(thread_id, [])
        if len(items) >= MAX_QUEUED_TURNS_PER_THREAD:
            raise ValueError('待发队列已满（最多 10 条）')
        item = dict(id=f'q_{uuid.uuid4().hex[:10]}', text=user_text.strip(), attachment_folders=list(attachment_folders or []),
                    created_at=time.time(), **options)
        if protected_folders:
            acquire_upload_dirs(protected_folders)
            self._queued_folder_refs[item['id']] = protected_folders
        items.append(item)
        self._queued_turn_callbacks[item['id']] = callbacks
        self._broadcast_queue(thread_id)
        return dict(queued=True, steered=False, position=len(items), queue_size=len(items),
                    queued_item=self._public_item(item), queued_turns=self.list_queued_turns(thread_id),
                    thread=self.enrich_thread_state(thread))

    def remove_queued_turn(self, thread_id: str, queue_id: str, cleanup_files: bool = True, *,
                           release_lease: bool = True) -> dict[str, Any] | None:
        items = self._queued_turns.get(thread_id, [])
        for index, item in enumerate(items):
            if item['id'] == queue_id:
                items.pop(index)
                if not items:
                    self._queued_turns.pop(thread_id, None)
                    self._queue_paused.pop(thread_id, None)
                if cleanup_files:
                    self._queued_turn_callbacks.pop(item['id'], None)
                    refs = self._queued_folder_refs.pop(item['id'], [])
                    if refs:
                        release_upload_dirs(refs)
                    self._cleanup_attachment_folders(item['attachment_folders'], item['workspace_dir'])
                self._broadcast_queue(thread_id, release_lease=release_lease)
                return self._public_item(item) if cleanup_files else item
        return None

    def clear_queued_turns(self, thread_id: str, cleanup_files: bool = True) -> int:
        items = self._queued_turns.pop(thread_id, [])
        self._queue_paused.pop(thread_id, None)
        for item in items:
            self._queued_turn_callbacks.pop(item['id'], None)
        if cleanup_files:
            for item in items:
                refs = self._queued_folder_refs.pop(item['id'], [])
                if refs:
                    release_upload_dirs(refs)
                self._cleanup_attachment_folders(item['attachment_folders'], item['workspace_dir'])
        self._broadcast_queue(thread_id)
        return len(items)

    def clear_queue(self, thread_id: str) -> int:
        """清空公开队列并释放其回调引用。"""
        return self.clear_queued_turns(thread_id)

    async def resume_queue(self, thread_id: str) -> bool:
        """解除暂停并启动队头；无队列、已有轮次运行或启动失败时返回 False。"""
        if self.is_running(thread_id) or not self._queued_turns.get(thread_id):
            return False
        self._queue_paused.pop(thread_id, None)
        return (await self._start_next_queued(thread_id)) is True

    def _release_queued_folder_refs(self, item_id: str) -> None:
        """轮次成功启动后释放队列项持有的上传目录保护。"""
        refs = self._queued_folder_refs.pop(item_id, [])
        if refs:
            release_upload_dirs(refs)

    def steer_turn(self, thread_id, expected_turn_id, request_id, user_text, attachments):
        control = self._controls.get(thread_id)
        if not control or control.id != expected_turn_id or thread_id in self._cancelled_threads:
            raise RuntimeError('目标轮次已结束或正在停止；消息未发送')
        if (getattr(control, 'awaiting_input', False) or getattr(control, 'awaiting_permission', False)
                or getattr(control, 'has_pending_requests', False) or self._pending_question_for_thread(thread_id)):
            raise RuntimeError('当前正在等待问题回答或权限审批，请先提交选项或按 Tab 排队发送')
        if not isinstance(request_id, str) or not (1 <= len(request_id) <= 100):
            raise ValueError('缺少有效的追加请求标识')
        item = control.submit(request_id, user_text, attachments)
        # 同步将用户同轮追加指令广播给当前会话仍在运行的子代理，失败不影响主对话追加。
        try:
            from . import subagent_harness as _sh
            writer = getattr(_sh, 'write_thread_steer_signal', None)
            if callable(writer):
                writer(thread_id, user_text, db=self.db)
        except Exception:
            pass
        return dict(turn_id=control.id, instruction=item)

    @staticmethod
    def _turn_options(item):
        # 队列项原样保存发送参数，取出时仅剥离队列自身的元数据。
        metadata = {'id', 'text', 'created_at', 'attachment_folders'}
        return {key: value for key, value in item.items() if key not in metadata}

    async def promote_queued_turn(self, thread_id: str, queue_id: str, mode: str = 'start') -> dict[str, Any]:
        if self.is_running(thread_id):
            raise RuntimeError('当前轮仍在运行；待发消息不会提前启动')
        item = self.remove_queued_turn(thread_id, queue_id, cleanup_files=False, release_lease=False)
        if item is None:
            raise KeyError('排队消息不存在或已开始执行')
        return await self._launch_queued_turn(thread_id, item)

    async def _launch_queued_turn(self, thread_id, item):
        # 启动失败必须先恢复队列项，再允许释放本实例持有的租约。
        self._dequeueing.add(thread_id)
        try:
            callbacks = self._queued_turn_callbacks.get(item['id'], {})
            started = await self.start_turn(
                thread_id, item['text'], _from_queue=True,
                on_turn_finished=callbacks.get('on_turn_finished'),
                on_question_opened=callbacks.get('on_question_opened'),
                **self._turn_options(item))
            self._queued_turn_callbacks.pop(item['id'], None)
            # 新轮次已持有自己的上传目录引用，再释放队列侧保护，避免中间空窗。
            self._release_queued_folder_refs(item['id'])
            return started
        except BaseException:
            self._queued_turns.setdefault(thread_id, []).insert(0, item)
            if not self.is_running(thread_id):
                self._queue_paused[thread_id] = True
            self._broadcast_queue(thread_id)
            raise
        finally:
            self._dequeueing.discard(thread_id)
            self._release_idle_lease(thread_id)

    def subscribe(self, thread_id: str) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=500)
        self._subscribers.setdefault(thread_id, set()).add(q)
        return q

    def unsubscribe(self, thread_id: str, q: asyncio.Queue[dict[str, Any]]) -> None:
        subs = self._subscribers.get(thread_id)
        if subs:
            subs.discard(q)
            if not subs:
                self._subscribers.pop(thread_id, None)

    def _broadcast(self, thread_id: str, payload: dict[str, Any]) -> None:
        etype = payload.get('type')
        if etype != 'turn_update':
            self.state_revision += 1
            self.bump_thread_state(thread_id)
        subs = self._subscribers.get(thread_id)
        if not subs:
            return
        wire = WireEvent(payload)
        droppable = etype in _DROPPABLE_WS_EVENTS
        for q in list(subs):
            enqueue_ws_event(q, wire, droppable=droppable)

    def _detect_concurrent_auto_writers(self, thread_id: str, workspace_dir: str) -> tuple[str, str] | None:
        """非阻塞检测同专属项目目录下正在并行运行的其他读写主对话或持锁子代理。"""
        try:
            resolved_ws = str(Path(workspace_dir).resolve())
        except OSError:
            return None
        holder_names: list[str] = []
        overlap_paths: list[str] = []

        def add_thread_holder(other_tid: str, raw_title: str) -> None:
            title = str(raw_title or '').strip()
            name = f'会话「{title[:24]}」' if title else f'会话 {other_tid[:8]}'
            if name not in holder_names:
                holder_names.append(name)
            if '全工作区' not in overlap_paths:
                overlap_paths.append('全工作区')

        for other_tid, info in list(self._active_auto_turns.items()):
            if other_tid != thread_id and info.get('workspace') == resolved_ws and self.is_running(other_tid):
                add_thread_holder(other_tid, info.get('title', ''))

        try:
            leased_ids = self.db.list_live_leased_thread_ids()
        except Exception:
            leased_ids = set()
        for other_tid in sorted(leased_ids):
            if other_tid == thread_id or other_tid in self._active_auto_turns:
                continue
            other_row = self.db.get_thread(other_tid) or {}
            if other_row.get('permission_mode') != 'auto':
                continue
            other_ws = other_row.get('workspace_dir') or ''
            try:
                same_ws = bool(other_ws) and str(Path(other_ws).resolve()) == resolved_ws
            except OSError:
                same_ws = False
            if same_ws:
                add_thread_holder(other_tid, str(other_row.get('title') or ''))

        from . import subagent_snapshot as _ss
        from . import subagent_harness as _sh
        lock_root = _ss.default_storage_root('subagent_locks', self.db, workspace_dir)
        other_locks = _sh.enrich_lock_conflicts(
            _ss.inspect_workspace_lock_conflicts(workspace_dir, lock_root), db=self.db)
        other_locks = [
            c for c in other_locks
            if c.get('thread_id') != str(thread_id)
            and (c.get('pid') is None or _ss.is_pid_alive(c.get('pid')))
        ]
        if other_locks:
            lock_holders, _ = _ss.format_lock_conflict_summary(other_locks)
            for part in lock_holders.split('、'):
                clean = part.removesuffix(' 等').strip()
                if clean and clean not in holder_names:
                    holder_names.append(clean)
            for lock in other_locks:
                for p in (lock.get('allowed_paths') or lock.get('overlap_paths') or ['全工作区']):
                    clean = str(p).strip()
                    if clean and clean not in overlap_paths:
                        overlap_paths.append(clean)

        if not holder_names:
            return None
        holders = '、'.join(holder_names[:4]) + (' 等' if len(holder_names) > 4 else '')
        overlaps = '、'.join(overlap_paths[:4]) or '全工作区'
        return holders, overlaps

    def bypass_turn_lock(self, thread_id: str) -> dict[str, Any]:
        wlock = self._waiting_lock_threads.get(thread_id)
        if wlock is not None:
            wlock['bypass_event'].set()
        thread = self.db.get_thread(thread_id) or {'id': thread_id}
        return dict(ok=True, bypassed=wlock is not None, thread=self.enrich_thread_state(thread))

    async def prewarm_thread(self, thread_id: str, *, workspace_dir: str, engine: str, model: str = '',
                             effort: str = '', exit_choice: str = 'auto', permission_mode: str = 'auto',
                             chosen_account: str = '') -> dict[str, Any]:
        """S3：复用发送链路同一套解析与池键预热当前对话引擎的常驻进程。"""
        if is_pool_draining():
            return {'ok': True, 'prewarmed': False, 'reason': 'draining'}
        if engine not in ENGINE_SPECS:
            return {'ok': True, 'prewarmed': False, 'reason': 'unsupported_engine'}
        pool_spec = _pool_adapter_for_engine(engine)
        if pool_spec is None or pool_spec.prewarm_fn is None:
            return {'ok': True, 'prewarmed': False, 'reason': 'unsupported_engine'}
        # 最近 24 小时内该引擎必须真实使用过，未用过的引擎不保留任何常驻进程。
        last_used = None
        try:
            reader = getattr(self.db, '_reader', None)
            if callable(reader):
                with contextlib.closing(reader()) as conn:
                    row = conn.execute('SELECT MAX(created_at) FROM messages WHERE engine=?', (engine,)).fetchone()
                    last_used = row[0] if row else None
        except Exception:
            last_used = None
        if last_used is None:
            return {'ok': True, 'prewarmed': False, 'reason': 'unused_24h'}
        try:
            if time.time() - float(last_used) > 86400.0:
                return {'ok': True, 'prewarmed': False, 'reason': 'unused_24h'}
        except (TypeError, ValueError, OverflowError):
            return {'ok': True, 'prewarmed': False, 'reason': 'unused_24h'}
        thread = self.db.get_thread(thread_id) or {}
        permission_mode = str(permission_mode or 'auto')
        mode = 'plan' if permission_mode == 'plan' else 'auto'
        base_env, preexec = get_runner_user_env()
        base_env.pop(TURN_CTX_FILE_ENV, None)
        # 与发送链路一致解析默认子代理配置，保证池键中的子代理账号等字段完全命中。
        override = thread.get('subagent_override') if isinstance(thread.get('subagent_override'), dict) else {}
        default_subagent = str(override.get('harness') or '')
        default_subagent_model = str(override.get('model') or '')
        default_subagent_effort = str(override.get('effort') or '')
        default_subagent_account = str(override.get('account') or '')
        default_subagent_account_locked = override.get('account_locked')
        if not default_subagent_account and default_subagent_account_locked is not False:
            lock_engine = default_subagent or _resolve_default_subagent(self.db, default_subagent)
            lock_getter = getattr(af, 'get_subagent_locked_account', None)
            if callable(lock_getter):
                try:
                    locked_account = str(lock_getter(self.db, lock_engine) or '').strip()
                except Exception:
                    locked_account = ''
                if locked_account:
                    default_subagent_account = locked_account
                    default_subagent_account_locked = True
        try:
            cfg = _resolve_default_subagent_config(
                self.db, default_subagent, default_subagent_model, default_subagent_effort,
                None, None, strict=True, account=default_subagent_account)
        except ValueError:
            if default_subagent or default_subagent_account:
                raise
            from .subagent_harness import SUBAGENT_RUNTIME_DEFAULTS
            cfg = dict(harness='', model='', effort='', account='',
                       timeout=SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout'],
                       review_rounds=2)
        default_subagent = cfg.get('harness', '')
        default_subagent_model = cfg.get('model', '')
        default_subagent_effort = cfg.get('effort', '')
        default_subagent_account = cfg.get('account', '')
        if default_subagent_account == ea.DEFAULT:
            default_subagent_account = gb.canonical_account(self.db, default_subagent, default_subagent_account)
        base_env.update(
            TAILAI_DEFAULT_SUBAGENT_MODEL=default_subagent_model,
            TAILAI_DEFAULT_SUBAGENT_EFFORT=default_subagent_effort,
            TAILAI_DEFAULT_SUBAGENT_ACCOUNT=default_subagent_account,
            TAILAI_DEFAULT_SUBAGENT_TIMEOUT=str(cfg.get('timeout', '')),
            TAILAI_DELEGATE_REVIEW_ROUNDS=str(cfg.get('review_rounds', 2)),
        )
        scoped_account = chosen_account or _main_account(self.db, engine)
        base_env['TAILAI_DEFAULT_SUBAGENT'] = default_subagent
        base_env.update(TAILAI_PARENT_PERMISSION_MODE=permission_mode, TAILAI_THREAD_ID=str(thread_id or ''),
                        TAILAI_MESSAGE_ID='', TAILAI_PARENT_SUBAGENT_ID='', TAILAI_SUBAGENT_DEPTH='0')
        base_env['TAILAI_PARENT_THREAD_ID'] = str(thread_id or '')
        try:
            with ea.bound(self.db, engine, scoped_account):
                ea.export_selection(base_env)
                if engine == 'droid':
                    base_env['HOME'] = str(ea._default_home('droid'))
                if engine in ENGINE_SPECS:
                    ea.environment(base_env, engine, _main_account(self.db, engine))
                    model = gb.configure_env(self.db, engine, base_env, model)
                local = gb.local_gateway(self.db, engine)
                main_account = gb.canonical_account(self.db, engine, _main_account(self.db, engine))
                effective_model, effective_effort = model, effort
                if engine == 'agy':
                    _apply_agy_auto_compact_env(base_env, self.db, effective_model)
                elif engine in ('claude', 'glm'):
                    _apply_claude_auto_compact_env(base_env, self.db)
                kimi_auth = None
                if engine == 'kimi':
                    kimi_auth = inspect_kimi_local_auth(Path(base_env['HOME']), self.db)
                    if not kimi_auth.get('logged_in'):
                        return {'ok': True, 'prewarmed': False, 'reason': 'not_logged_in'}
                    if kimi_auth.get('mode') == 'api_key':
                        _apply_kimi_api_key_env(base_env, kimi_auth, effective_model, effective_effort)
                if is_workbuddy_engine(engine):
                    if permission_mode != 'plan':
                        base_env['CODEBUDDY_IS_SANDBOX'] = '1'
                    else:
                        # plan 只读模式不得继承沙箱跳过权限标记。
                        base_env.pop('CODEBUDDY_IS_SANDBOX', None)
                effective_exit = gb.effective_exit(self.db, engine, exit_choice,
                    provider=_builtin_agent_provider(self.db) if engine == cd.BUILTIN_AGENT_ID else None)
                env = gb.direct_env(base_env) if local else self.exit_router.build_cli_env(
                    base_env, effective_exit, pty_mode=False)
                gateway_authenticated = _has_gateway_auth(env)
                home = Path(base_env.get('HOME') or '')
                if kimi_auth is None:
                    if engine == 'deepseek':
                        from .dsh_acp_server import has_dsh_auth
                        logged = bool(has_dsh_auth(home)[0])
                    else:
                        logged = bool(has_local_auth(home, engine))
                    if not logged and not gateway_authenticated:
                        return {'ok': True, 'prewarmed': False, 'reason': 'not_logged_in'}
                prewarm_kwargs = dict(
                    binary=str(ENGINE_SPECS[engine]['binary']), env=env, preexec=preexec,
                    workspace=workspace_dir,
                )
                adapter_id = pool_spec.adapter_id
                if adapter_id == 'app-server':
                    # 主对话 Codex 走 app-server，需用带原生压缩阈值的包装二进制对齐池键。
                    prewarm_kwargs['binary'] = _codex_app_server_binary(
                        self.db, effective_model, prewarm_kwargs['binary'])
                if adapter_id in ('kimi-acp', 'droid', 'workbuddy'):
                    prewarm_kwargs['permission'] = mode
                else:
                    prewarm_kwargs['permission'] = permission_mode
                if adapter_id == 'kimi-acp':
                    prewarm_kwargs['account_key'] = main_account
                elif adapter_id == 'droid':
                    prewarm_kwargs.update(account_key=main_account, thread_id=str(thread_id or ''))
                elif adapter_id == 'workbuddy':
                    prewarm_kwargs.update(
                        account_key=main_account,
                        site=_workbuddy_account_site(self.db, engine, main_account),
                        thread_id=str(thread_id or ''),
                    )
                return await resolve_live_callable(pool_spec.prewarm_fn)(**prewarm_kwargs)
        except Exception:
            logging.exception('CLI 预启动失败 thread_id=%s engine=%s', thread_id, engine)
            return {'ok': True, 'prewarmed': False, 'reason': 'prewarm_failed'}

    async def stop_turn(self, thread_id: str, *, soft: bool = False) -> bool:
        # 先同步解除提问等待，避免停止信号等待子进程退出时引擎仍被 Future 挂住。
        control = self._controls.get(thread_id)
        if control is not None:
            control.cancel_pending_question('用户停止了当前轮次')
        self._cancelled_threads.add(thread_id)
        if soft:
            self._soft_cancelled_threads.add(thread_id)
        meta = self._active_proc_meta.get(thread_id) or {}
        proc = self._active_procs.get(thread_id) or meta.get('proc')
        # 软停止期间让读流继续运行，避免读流的硬停止时限抢先杀掉子进程。
        if not soft and (event := meta.get('stop_event')):
            event.set()
        pgid = meta.get('pgid', proc.pid if proc else None)
        token = meta.get('turn_token', '')
        conn = meta.get('conn') or (connection_for_pid(pgid) if pgid else None)
        all_tokens = {str(item) for item in (getattr(conn, 'used_turn_tokens', ()) or ()) if item}
        if token:
            all_tokens.add(str(token))
        protocol_safe = False
        if not soft and conn is not None and callable(getattr(conn, 'cancel', None)):
            # S5：池化连接优先由 stop_event 触发协议内 cancel + /proc 校验闭环。
            task = self._active_tasks.get(thread_id)
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                if (task is not None and task.done()) or (proc is not None and getattr(proc, 'returncode', None) is not None):
                    break
                await asyncio.sleep(0.05)
            protocol_safe = bool(getattr(conn, '_stop_reusable', False)) and (
                task is None or task.done()) and getattr(conn, 'reusable', False)
            if protocol_safe:
                residual = scan_turn_token_pids(all_tokens)
                if residual:
                    protocol_safe = False
                    for pid in residual:
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except OSError:
                            pass
        try:
            if not protocol_safe and (pgid or token or all_tokens):
                await _terminate_pids_and_pgid(pgid, scan_turn_token_pids(all_tokens), turn_token=token,
                                               turn_tokens=all_tokens,
                                               first_signal=signal.SIGINT if soft else signal.SIGTERM)
            elif not protocol_safe and (thread_id in self._probing or thread_id in self._waiting_lock_threads):
                task = self._active_tasks.get(thread_id)
                if task and not task.done():
                    task.cancel()
        finally:
            if proc is not None and not soft and not protocol_safe:
                _close_proc_pipes(proc)
        # 即使本槽已无主进程，也要按会话收口跨槽或孤儿子代理。
        if self.db is not None:
            running_runs = []
            try:
                list_running = getattr(self.db, 'list_running_subagent_runs_for_thread', None)
                if callable(list_running):
                    running_runs = list_running(thread_id) or []
                else:
                    list_runs = getattr(self.db, 'list_subagent_runs_for_thread', None)
                    if callable(list_runs):
                        running_runs = [run for run in (list_runs(thread_id) or [])
                                        if run.get('status') == 'running']
                    else:
                        list_messages = getattr(self.db, 'list_messages', None)
                        if callable(list_messages):
                            running_runs = [
                                run for message in (list_messages(thread_id) or [])
                                for run in (message.get('subagent_runs') or [])
                                if run.get('status') == 'running'
                            ]
            except Exception:
                # 查询失败不能阻断原有的主进程停止流程。
                running_runs = []
            if running_runs:
                reason = '用户已手动停止对话，后台子任务已终止'
                try:
                    await _terminate_running_subagents(running_runs, reason=reason, grace_seconds=2.0)
                except Exception:
                    pass
                message_ids = []
                seen_message_ids = set()
                for run in running_runs:
                    try:
                        message_id = int(run.get('message_id') or 0)
                    except (TypeError, ValueError):
                        continue
                    if message_id > 0 and message_id not in seen_message_ids:
                        seen_message_ids.add(message_id)
                        message_ids.append(message_id)
                for message_id in message_ids:
                    try:
                        interrupt = getattr(self.db, 'interrupt_message_subagent_runs', None)
                        if callable(interrupt):
                            interrupt(thread_id, message_id, error_text=reason)
                    except Exception:
                        pass
                    if self._subscribers.get(thread_id):
                        try:
                            runs = self.db.list_subagent_runs_for_message(thread_id, message_id)
                            runs = [_slim_subagent_run_for_stream(run, self.db) for run in (runs or [])]
                            self._broadcast(thread_id, dict(type='turn_update', thread_id=thread_id,
                                            message_id=message_id, subagent_runs=runs))
                        except Exception:
                            pass
        return True

    async def stop_and_wait(self, thread_id, *, soft=False):
        starting = self._starting.get(thread_id)
        if starting:
            await self.stop_turn(thread_id, soft=soft)
            await starting.wait()
        task = self._active_tasks.get(thread_id)
        if not task or task.done():
            return
        await self.stop_turn(thread_id, soft=soft)
        if not soft:
            await asyncio.sleep(0)
            if thread_id not in self._active_procs and not task.done():
                task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    async def interrupt_and_continue(self, thread_id, expected_turn_id, user_text, **options):
        if options['engine'].startswith('custom_'):
            raise ValueError(CUSTOM_MAIN_ENGINE_ERROR)
        lock = self._interrupt_locks.get(thread_id)
        if lock is None:
            lock = self._interrupt_locks[thread_id] = asyncio.Lock()
        async with lock:
            if thread_id in self._suppress_auto_dequeue:
                raise RuntimeError('会话正在切换轮次')
            if not self.is_running(thread_id):
                started = await self.start_turn(thread_id, user_text, **options)
                return {**started, 'interrupted': False, 'interrupted_turn_id': None}
            control = self._controls.get(thread_id)
            if expected_turn_id is not None and (not control or control.id != expected_turn_id):
                raise RuntimeError('目标轮次已结束，消息未发送')
            if not control or not control.supports_interrupt:
                raise RuntimeError('当前轮次不支持软打断续聊')

            self._suppress_auto_dequeue.add(thread_id)
            try:
                await self.stop_and_wait(thread_id, soft=True)
                self._cancelled_threads.discard(thread_id)
                started = await self.start_turn(thread_id, user_text, **options)
                return {**started, 'interrupted': True, 'interrupted_turn_id': control.id}
            finally:
                self._soft_cancelled_threads.discard(thread_id)
                self._suppress_auto_dequeue.discard(thread_id)

    @_reserve_thread_start
    @ea.pinned(fresh=True)
    async def start_turn(
        self,
        thread_id: str,
        user_text: str,
        engine: str,
        model: str = "",
        effort: str = "",
        exit_choice: str = "auto",
        permission_mode: str = "auto",
        workspace_dir: str | None = None,
        attachments: list | None = None,
        reuse_user: dict | None = None,
        native_slash: bool = False,
        default_subagent: str = '', default_subagent_model: str = '', default_subagent_effort: str = '', default_subagent_timeout: int | None = None, delegate_review_rounds: int | None = None,
        account: str = "",
        workbuddy_site: str = "",
        on_turn_finished: Callable[[dict[str, Any]], Any] | None = None,
        default_subagent_account: str = '',
        default_subagent_account_locked: bool | None = None,
        delegate_max_parallel: int | None = None, subagent_lock_wait_sec: int | None = None,
        subagent_isolation_mode: str | None = None,
        subagent_conflict_policy: str | None = None,
        subagent_account_max_concurrency: int | None = None,
        subagent_account_concurrency_floor: int | None = None,
        subagent_step_timeout: int | None = None, subagent_verify_rounds: int | None = None,
        agy_native_orchestrator: bool | None = None,
        suppress_push: bool = False,
        preloaded_thread: dict[str, Any] | None = None,
        is_new_thread: bool = False,
        account_mode: str = "",
        _from_queue: bool = False,
        advisor_enabled: bool = False,
        advisor_harness: str = '', advisor_gate_limit: int = 3, advisor_breaker_pct: float = 30,
        on_question_opened: Callable[[dict[str, Any]], Any] | None = None,
        preserve_thread_prefs: bool = False,
        im_direct_callback: bool = False,
    ) -> dict[str, Any]:
        send_started_mono = time.perf_counter()
        startup_timings: dict[str, int] = {}
        if engine.startswith('custom_'):
            raise ValueError(CUSTOM_MAIN_ENGINE_ERROR)
        # IM 默认值只用于补齐空白；网页端已保存的主审、模型、工作区与子代理策略优先。
        if preserve_thread_prefs:
            preserved = dict(preloaded_thread) if preloaded_thread is not None else (self.db.get_thread(thread_id) or {})
            engine = str(preserved.get('preferred_engine') or engine)
            model = str(preserved.get('preferred_model') or model)
            effort = str(preserved.get('preferred_effort') or effort)
            exit_choice = str(preserved.get('preferred_exit') or exit_choice)
            permission_mode = str(preserved.get('permission_mode') or permission_mode)
            workspace_dir = str(preserved.get('workspace_dir') or workspace_dir or '')
            account_mode = str(preserved.get('preferred_account_mode') or account_mode)
            account = str(preserved.get('preferred_account') or account)
            override = preserved.get('subagent_override')
            if isinstance(override, dict) and override.get('harness'):
                default_subagent = str(override.get('harness') or default_subagent)
                default_subagent_model = str(override.get('model') or default_subagent_model)
                default_subagent_effort = str(override.get('effort') or default_subagent_effort)
                default_subagent_account = str(override.get('account') or default_subagent_account)
                if 'account_locked' in override:
                    default_subagent_account_locked = bool(override.get('account_locked'))
        im_callback_handled = bool(im_direct_callback or (on_turn_finished is not None and suppress_push))
        t_discover = time.perf_counter()
        discovered_spec = await asyncio.to_thread(_discovered_main_engine, self.db, engine)
        startup_timings['discover_engine_ms'] = max(0, int((time.perf_counter() - t_discover) * 1000))
        if not discovered_spec and engine != cd.BUILTIN_AGENT_ID and engine not in ENGINE_SPECS:
            raise ValueError(f'不支持的引擎: {engine}')
        self._followup_badges.pop(thread_id, None)

        def prepare_turn():
            t_prepare = time.perf_counter()
            # 新会话已由接口预加载，避免重复查库；浅拷贝可隔离后续内存字段更新。
            thread = dict(preloaded_thread) if preloaded_thread is not None else self.db.get_thread(thread_id)
            if not thread:
                raise ValueError("对话不存在")

            # 当指定内置引擎账号时提前校验合法性，确保仅作用于本轮且不污染全局默认账号。
            mode, requested = account_mode or ('fixed' if account else ''), account
            if not mode and thread.get('preferred_engine') == engine:
                mode = thread.get('preferred_account_mode') or ''
                requested = thread.get('preferred_account') or ''
            chosen_account = gb.resolve_main_account(self.db, engine, model, mode, requested)
            account_prefs = dict(preferred_account_mode=mode, preferred_account=requested if mode == 'fixed' else '')
            ws_dir = (workspace_dir or thread["workspace_dir"]).strip()
            ensure_workspace(Path(ws_dir))

            if is_new_thread and not reuse_user:
                prior_messages = []
            else:
                prior_messages = self.db.list_messages(thread_id)
                if reuse_user:
                    prior_messages = [m for m in prior_messages if m['id'] < reuse_user['id']]
            title_fields = {}
            if (not prior_messages and thread["title"] in ("新对话", "New Chat")
                    and thread.get('title_source') not in ('manual', 'ai')):
                title_fields = dict(title=first_turn_title(user_text or '', attachments, ws_dir), title_source='heuristic')

            # 检查点只在存在历史时读取，并与其余同步数据库操作共享一次线程池往返。
            checkpoint = self.db.compact_checkpoint(thread_id) if prior_messages else None
            self.db.upsert_run_lease(thread_id)
            # 轮次启动即记录引擎轨迹（保序去重写入 engine_history）；失败不影响启动。
            try:
                self.db.record_thread_engine(thread_id, engine)
            except Exception:
                pass
            # 待发项按入队快照执行；期间用户为后续轮次保存的模型、账号和工作区应保留。
            if not _from_queue and not preserve_thread_prefs:
                title_fields.update(account_prefs, workspace_dir=ws_dir, preferred_engine=engine,
                                    preferred_model=model, preferred_effort=effort,
                                    preferred_exit=exit_choice, permission_mode=permission_mode)
            if title_fields:
                self.db.update_thread(thread_id, **title_fields)

            # 普通文本不读取斜杠配置；只有显式原生命令或以斜杠开头的文本才进入检测。
            is_native_slash = bool(native_slash)
            if not native_slash and (user_text or '').lstrip().startswith('/'):
                is_native_slash = bool(slash_commands.passthrough(_main_slash_scope(self.db, engine, ws_dir), user_text))
            # 主账号被手动锁定时，本轮强制使用锁定账号并彻底关闭预切与中途自动切号。
            locked_main = ''
            if mode != 'fixed' and engine in ENGINE_SPECS:
                lock_getter = getattr(af, 'get_locked_account', None)
                if callable(lock_getter):
                    try:
                        configured_lock = str(lock_getter(self.db, engine) or '').strip()
                        if not chosen_account or chosen_account == configured_lock:
                            locked_main = configured_lock
                    except Exception:
                        locked_main = ''
            if (engine == 'workbuddy' and mode != 'fixed' and not chosen_account and not locked_main):
                # 未显式锁号时，按请求携带的站点或站点专属模型解析同站默认账号。
                target_site = ''
                if str(workbuddy_site or '').strip():
                    try:
                        target_site = ea.normalize_site(workbuddy_site)
                    except ValueError:
                        target_site = ''
                if not target_site:
                    target_site = ea.workbuddy_model_site(self.db, model)
                if target_site in ea.SITES:
                    active_id = ea.active(self.db, 'workbuddy')
                    active_site = ea.account_site(self.db, 'workbuddy', active_id)
                    if target_site != active_site:
                        same_site_account = ea.active_for_site(self.db, 'workbuddy', target_site)
                        if not same_site_account:
                            raise ValueError(f'没有可用的 WorkBuddy {target_site} 站点账号')
                        chosen_account = same_site_account
            allow_auto_switch = (mode != 'fixed') and (not is_native_slash) and (engine in ENGINE_SPECS) and af.is_auto_switch_enabled(self.db)
            if locked_main:
                allow_auto_switch = False
            # 薄接入显式记忆轻量捕获：本轮开始处理用户消息时提炼「记住：…」等长期偏好语句；
            # 任何异常都容错不阻断正常对话；命中条目经全局广播通知前端刷新记忆面板。
            captured_memories: list[dict] = []
            if user_text and not native_slash:
                try:
                    captured_memories = memory_core.capture_explicit_memories(
                        self.db, user_text, thread_id=thread_id,
                        space_id=self._session_memory_space_id(thread_id), workspace_dir=ws_dir)
                except Exception:
                    captured_memories = []
            startup_timings['prepare_turn_ms'] = max(0, int((time.perf_counter() - t_prepare) * 1000))
            return (thread, chosen_account, mode, ws_dir, prior_messages, checkpoint,
                    captured_memories, is_native_slash, locked_main, allow_auto_switch)

        # 查库、目录检查、运行偏好写入与记忆捕获统一卸载，主事件循环不同步等待数据库锁。
        (thread, chosen_account, mode, ws_dir, prior_messages, checkpoint,
         captured_memories, is_native_slash, locked_main, allow_auto_switch) = await asyncio.to_thread(prepare_turn)
        if thread_id in self._cancelled_threads:
            raise RuntimeError("轮次已在启动过程中停止")
        if captured_memories:
            try:
                self.broadcast_global({'type': 'memory_update', 'thread_id': thread_id,
                                       'count': len(captured_memories)})
            except Exception:
                pass
        protected_folders = _attachment_folders_for_turn(attachments, ws_dir)
        if protected_folders:
            acquire_upload_dirs(protected_folders)
        task_created = False
        try:
            turn_model = model
            initial_model_fallbacks: list[dict[str, Any]] = []
            pre_switch = None
            pre_fallback = None
            if allow_auto_switch:
                t_pre_switch = time.perf_counter()
                base_account = chosen_account or ea.active(self.db, engine)
                pre_switch = await af.maybe_pre_switch_account(
                    self.db, engine, base_account,
                    model=turn_model, quota_inspector=self.quota_inspector,
                )
                if not pre_switch:
                    # 免费模型在全部同站可用账号均已冷却时，发前零网络直接预降级到 -sg 并选最优积分号。
                    pre_fallback = af.maybe_pre_fallback_workbuddy_intl_model(
                        self.db, engine, base_account, model=turn_model,
                    )
                startup_timings['maybe_pre_switch_ms'] = max(0, int((time.perf_counter() - t_pre_switch) * 1000))
            else:
                startup_timings['maybe_pre_switch_ms'] = 0
            if pre_switch:
                # 发前预检已切号：本轮直接按新账号解析出口与会话，并记录切换轨迹
                scoped_account = pre_switch['to_account']
                initial_switches = [
                    {key: pre_switch[key] for key in ('from_account', 'from_label', 'to_account', 'to_label', 'trigger', 'reason')}
                    | {'model': turn_model, 'at': time.time()}
                ]
                self._notify_account_switched(
                    engine, pre_switch['group'],
                    from_account=pre_switch['from_account'], from_label=pre_switch['from_label'],
                    to_account=pre_switch['to_account'], to_label=pre_switch['to_label'],
                    model=turn_model, ui_prefs=pre_switch.get('ui_prefs'),
                    trigger=str(pre_switch.get('trigger') or 'precheck'),
                    reason=str(pre_switch.get('reason') or ''),
                )
            elif pre_fallback:
                turn_model = pre_fallback['to_model']
                scoped_account = pre_fallback['to_account']
                now_ts = time.time()
                initial_model_fallbacks = [dict(
                    from_model=pre_fallback['from_model'],
                    to_model=turn_model,
                    account_id=scoped_account,
                    account_label=pre_fallback['to_label'],
                    trigger='precheck',
                    reason=str(pre_fallback.get('reason') or '')[:160],
                    at=now_ts,
                )]
                if pre_fallback.get('account_switched'):
                    initial_switches = [dict(
                        from_account=pre_fallback['from_account'],
                        from_label=pre_fallback['from_label'],
                        to_account=scoped_account,
                        to_label=pre_fallback['to_label'],
                        model=turn_model,
                        trigger='model_fallback',
                        reason=f'免费模型全员冷却，降级至 {turn_model} 并切换至积分更优账号',
                        at=now_ts,
                    )]
                    if pre_fallback.get('group') is not None:
                        self._notify_account_switched(
                            engine, pre_fallback['group'],
                            from_account=pre_fallback['from_account'],
                            from_label=pre_fallback['from_label'],
                            to_account=scoped_account,
                            to_label=pre_fallback['to_label'],
                            model=turn_model,
                            ui_prefs=pre_fallback.get('ui_prefs'),
                            trigger='precheck',
                            reason=f'免费模型全员冷却，降级至 {turn_model} 并切换至积分更优账号',
                        )
                else:
                    initial_switches = []
            else:
                # 锁定账号优先于全局当前账号，确保本轮落到用户手动锁定的账号。
                scoped_account = chosen_account or locked_main or _main_account(self.db, engine)
                initial_switches = []

            # 账号每日首次发起对话时后台异步拉取最新模型列表，绝不阻塞主对话启动。
            if engine in ENGINE_SPECS and scoped_account:
                try:
                    ams.maybe_schedule_daily_model_sync(
                        self.db, self, self.exit_router, engine, scoped_account,
                        trigger='daily_first_use',
                        quota_inspector=getattr(self, 'quota_inspector', None),
                    )
                except Exception:
                    logging.debug('对话启动调度每日模型拉取失败 (%s:%s)', engine, scoped_account, exc_info=True)

            if is_workbuddy_engine(engine) and self.db is not None:
                # 持久化本轮站点解析出的实际账号，供标题重生成/续跑恢复并防止跨站配对。
                try:
                    ctx_site = ea.account_site(self.db, engine, scoped_account)
                    if ctx_site not in ea.SITES and str(workbuddy_site or '').strip():
                        try:
                            ctx_site = ea.normalize_site(workbuddy_site)
                        except ValueError:
                            ctx_site = ''
                    if ctx_site not in ea.SITES and engine == 'workbuddy_intl':
                        ctx_site = 'International'
                    if ctx_site not in ea.SITES:
                        ctx_site = ea.workbuddy_model_site(self.db, model)
                    remember_thread_workbuddy_context(
                        self.db, thread_id, account=scoped_account, site=ctx_site)
                except Exception:
                    pass

            # 在准备本轮上下文及创建后台任务时绑定预检后的账号
            t_context = time.perf_counter()
            with ea.bound(self.db, engine, scoped_account):
                effective_exit = gb.effective_exit(self.db, engine, exit_choice,
                    provider=_builtin_agent_provider(self.db) if engine == cd.BUILTIN_AGENT_ID else None)
                prompt = user_text or ''
                # 宿主机负载超载提示：正常态返回空串零开销；异常态把单行提示轻量附入本轮上下文。
                try:
                    load_notice = host_metrics.build_agent_load_notice()
                except Exception:
                    load_notice = ''
                if load_notice:
                    prompt = load_notice + '\n\n' + prompt
                missing_paths = []
                for item in attachments or []:
                    # 历史消息或异常请求可能携带损坏条目，仅拼接合法的非空路径。
                    rel_path = item.get('rel_path') if isinstance(item, dict) else ''
                    if not isinstance(rel_path, str) or not rel_path.strip():
                        continue
                    attachment_path = '.tailai_uploads/' + rel_path
                    if attachment_path not in prompt:
                        missing_paths.append(attachment_path)
                if missing_paths:
                    prompt += '\n\n本轮附件：\n' + '\n'.join(missing_paths)
                if prior_messages:
                    prior_messages = apply_checkpoint(prior_messages, checkpoint)
                sessions = thread.get('engine_sessions') or {}
                plan = prepare_turn_context(
                    prior_messages=prior_messages,
                    engine_sessions={engine: sessions.get(ea.scoped(engine, scoped_account)) or {}},
                    target_engine=engine,
                    user_prompt=prompt,
                    workspace_dir=ws_dir,
                    db=self.db,
                    thread_id=thread_id,
                )
                startup_timings['prepare_context_ms'] = max(0, int((time.perf_counter() - t_context) * 1000))

                def persist_turn_messages():
                    # 与 start_turn 使用同一账号作用域，但不跨线程触碰内存字典或 asyncio 原语。
                    with ea.bound(self.db, engine, scoped_account):
                        started_at = time.time()
                        atomic = getattr(self.db, 'create_turn_messages_atomic', None)
                        if callable(atomic):
                            u_msg, a_msg, fr = atomic(
                                thread_id=thread_id, user_text=user_text or '', attachments=attachments,
                                reuse_user=reuse_user, engine=engine, model=model, effort=effort,
                                exit_id=effective_exit,
                                handoff_from='' if is_native_slash else plan.handoff_from,
                                started_at=started_at,
                            )
                            if turn_model != model:
                                self.db.update_message(a_msg['id'], model=turn_model)
                                a_msg['model'] = turn_model
                            return u_msg, a_msg, fr
                        # 兼容旧版数据库或未实现原子接口的测试替身。
                        user_msg = reuse_user or self.db.add_message(
                            thread_id=thread_id,
                            role="user",
                            attachments=attachments,
                            content=user_text or '',
                            engine=engine,
                            model=model,
                            effort=effort,
                            exit_id=effective_exit,
                            status="done",
                        )
                        assistant_msg = self.db.add_message(
                            thread_id=thread_id,
                            role="assistant",
                            content="",
                            engine=engine,
                            model=turn_model,
                            effort=effort,
                            exit_id=effective_exit,
                            handoff_from='' if is_native_slash else plan.handoff_from,
                            status="streaming",
                        )
                        fresh = self.db.set_thread_run_state(
                            thread_id, last_status="running", last_started_at=started_at, unread_done=0)
                        return user_msg, assistant_msg, fresh

                if thread_id in self._cancelled_threads:
                    raise RuntimeError("轮次已在启动过程中停止")
                t_persist = time.perf_counter()
                user_msg, assistant_msg, fresh = await asyncio.to_thread(persist_turn_messages)
                startup_timings['persist_messages_ms'] = max(0, int((time.perf_counter() - t_persist) * 1000))
                workspace_snapshot_task = None
                if not reuse_user:
                    def capture_workspace():
                        t_capture = time.perf_counter()
                        try:
                            with ea.bound(self.db, engine, scoped_account):
                                return self.db.capture_workspace(user_msg['id'], ws_dir)
                        finally:
                            startup_timings['capture_workspace_ms'] = max(
                                0, int((time.perf_counter() - t_capture) * 1000))

                    async def run_capture_workspace():
                        try:
                            return await asyncio.to_thread(capture_workspace)
                        except Exception:
                            # 快照是恢复便利信息，失败不得回滚或阻断已原子落盘的轮次。
                            logging.exception("轮次工作区快照失败 (thread_id=%s, message_id=%s)",
                                              thread_id, user_msg['id'])
                            return None

                    # 工作区快照与后续 CLI 启动并发执行，不再串行阻塞 send 返回与进程拉起；
                    # 落库仍由 db.capture_workspace 完整完成，供编辑重放回滚使用。
                    workspace_snapshot_task = asyncio.create_task(run_capture_workspace())
                    capture_tasks = getattr(self, '_workspace_capture_tasks', None)
                    if capture_tasks is None:
                        capture_tasks = self._workspace_capture_tasks = set()
                    capture_tasks.add(workspace_snapshot_task)
                    workspace_snapshot_task.add_done_callback(capture_tasks.discard)
                if thread_id in self._cancelled_threads:
                    self.db.update_message(assistant_msg['id'], status='interrupted', error_text='启动过程中已停止')
                    self.db.set_thread_run_state(thread_id, last_status='interrupted')
                    raise RuntimeError("轮次已在启动过程中停止")
                # 上游续聊立即回退旧完成/失败标记，避免接力误用上一轮结果。
                started_hook = getattr(self.relay_service, 'handle_upstream_started', None)
                if callable(started_hook):
                    try:
                        started_hook(thread_id)
                    except Exception:
                        logging.exception("接力上游开始回调异常 (thread_id=%s)", thread_id)

                def publish(instructions):
                    fields = dict(instructions=instructions)
                    acc = self._turn_accs.get(thread_id)
                    if acc is not None:
                        # 插话锚点先于本回调写入，因此指令回执可顺带刷新实时时序。
                        fields['stage_metrics'] = acc.build_telemetry(
                            model=turn_model, user_prompt=user_text, final_prompt=prompt,
                            duration_ms=acc._trace_elapsed_ms())
                    self.db.update_message(assistant_msg['id'], **fields)
                    self._broadcast(thread_id, dict(type='turn_instructions', message_id=assistant_msg['id'], **fields))

                adapter = _cli_adapter(engine, native_slash=is_native_slash)

                def on_steer(item):
                    acc = self._turn_accs.get(thread_id)
                    if acc is not None:
                        acc.record_steer(item)

                pending_state: dict[str, Any] = {'payload': None}

                async def notify_question_opened(payload_to_send):
                    if on_question_opened is not None:
                        await self._invoke_question_opened(on_question_opened, thread_id, payload_to_send)

                def on_question(pending_payload, event_kind):
                    # 提问刚打开且确有挂起题目时，先幂等打标紧邻其前的说明正文，
                    # 防止用户确认后模型调用普通工具时把说明当作普通阶段汇报折叠丢失。
                    acc = self._turn_accs.get(thread_id)
                    if event_kind == 'opened' and pending_payload:
                        if acc is not None:
                            acc.enrich_pending_question(pending_payload)
                            control_obj = self._controls.get(thread_id)
                            raw_pending = getattr(control_obj, '_pending_question', None) if control_obj else None
                            if isinstance(raw_pending, dict) and raw_pending is not pending_payload:
                                # 同步定位字段到 TurnControl 内部待回答载荷，保证详情与广播一致。
                                for key in ('tool_id', 'anchor_trace_id', 'ts_ms', 'trace_item_id'):
                                    raw_pending[key] = pending_payload.get(key)
                        pending_state['payload'] = deepcopy(pending_payload)
                        # IM 直接回调与 push 抑制相互独立：suppress_push 只关闭推送，不关闭提问回传。
                        asyncio.create_task(notify_question_opened(pending_payload))
                    elif event_kind in ('answer', 'answered', 'submit', 'skip', 'skipped',
                                        'decline', 'cancel', 'resolved'):
                        last_pending = pending_state.get('payload')
                        if isinstance(last_pending, dict):
                            if acc is not None:
                                interactive_questions.apply_question_resolution(
                                    last_pending, event_kind, {}, '',
                                    tool_events=acc.tool_events, trace_stream=acc.trace_stream)
                            pending_state['payload'] = None
                    self.state_revision += 1
                    self.bump_thread_state(thread_id)
                    self._broadcast(thread_id, dict(
                        type='turn_question', thread_id=thread_id, message_id=assistant_msg['id'],
                        awaiting_input=bool(pending_payload), pending_question=pending_payload,
                        event=event_kind))
                    current = self.enrich_thread_state(self.db.get_thread(thread_id) or {'id': thread_id})
                    # 全局列表只带轻量状态，选项全文仅走当前会话与详情。
                    current.pop('pending_question', None)
                    self.broadcast_global(dict(type='thread_state', thread_id=thread_id, thread=current))
                    # 跨会话接力自动采纳：提问刚打开且目标会话正被接力盯守时，先尝试代答
                    # 全部带唯一明确推荐项的题目；采纳成功即放行轮次，无需再推打扰通知。
                    auto_accepted = False
                    if event_kind == 'opened' and self.relay_service is not None and pending_payload:
                        try:
                            auto_accepted = bool(self.relay_service.maybe_auto_accept_question(thread_id, pending_payload))
                        except Exception:
                            # 自动采纳仅为旁路优化：任何异常都不影响提问链路与主轮次。
                            logging.exception("接力自动采纳提问异常 (thread_id=%s)", thread_id)
                    if (event_kind == 'opened' and self.push_hub is not None and not suppress_push
                            and not auto_accepted):
                        try:
                            # 与提醒引擎保持一致的提问键格式，便于后续巡检识别同一提问。
                            q_key = str(pending_payload.get('id') or pending_payload.get('question_id')
                                        or f"{thread_id}:{pending_payload.get('message_id') or ''}")
                            pushed = self.push_hub.notify_task_event(
                                event_type='needs_confirm', scope='cloud', target_id=thread_id,
                                title=str(pending_payload.get('title') or '等待你的回答'),
                                body=str(pending_payload.get('message') or pending_payload.get('title') or '请回答当前提问'),
                                status='awaiting_input', duration_ms=0,
                                questions=deepcopy(pending_payload.get('questions') or []),
                                question_id=str(pending_payload.get('id') or pending_payload.get('question_id') or ''),
                                input_kind=str(pending_payload.get('input_kind') or
                                    ((pending_payload.get('questions') or [{}])[0] or {}).get('input_kind') or
                                    ('choice' if ((pending_payload.get('questions') or [{}])[0] or {}).get('options') else 'text')),
                                multi_select=bool(pending_payload.get('multi_select') or
                                    ((pending_payload.get('questions') or [{}])[0] or {}).get('multi_select') or False),
                                thread_id=thread_id,
                                thread_title=str((self.db.get_thread(thread_id) or {}).get('title') or '云端会话'),
                                subagent_run_id=str(pending_payload.get('source_run_id') or pending_payload.get('subagent_run_id') or ''),
                                dedup_token=f"question:{pending_payload['id']}")
                            # 推送已入队即写入首次已通知水位，避免 4 秒后提醒引擎巡检重复催办同一提问。
                            if pushed:
                                try:
                                    self.db.mark_thread_reminder_notified(
                                        thread_id,
                                        question_key=json.dumps({
                                            'question_id': q_key,
                                            'count': 1,
                                            'notified_at': time.time(),
                                            'viewed': False,
                                        }, ensure_ascii=False, sort_keys=True))
                                except Exception:
                                    # 水位写入失败只记日志，不影响提问主流程。
                                    logging.exception("记录实时提问通知水位异常 (thread_id=%s)", thread_id)
                        except Exception:
                            # 推送旁路失败只记日志，不得影响提问与主轮次。
                            logging.exception("实时提问推送异常 (thread_id=%s)", thread_id)

                initial_saq_ids = set()
                if on_question_opened is not None:
                    try:
                        initial_saq_ids = {str(record.get('id') or '') for record in
                            subagent_questions.list_pending_subagent_questions(thread_id)}
                    except Exception:
                        pass
                self._controls[thread_id] = TurnControl(
                    assistant_msg['id'], adapter, publish, on_steer=on_steer, on_question=on_question)
                self._queue_paused.pop(thread_id, None)
                task = asyncio.create_task(
                    self._run_turn_task(
                        thread_id=thread_id,
                        assistant_msg_id=int(assistant_msg["id"]),
                        user_msg_id=int(user_msg['id']) if (user_msg and not reuse_user) else None,
                        user_text=prompt, native_slash=is_native_slash,
                        default_subagent=default_subagent, default_subagent_model=default_subagent_model, default_subagent_effort=default_subagent_effort, default_subagent_timeout=default_subagent_timeout, delegate_review_rounds=delegate_review_rounds,
                        default_subagent_account=default_subagent_account,
                        default_subagent_account_locked=default_subagent_account_locked,
                        delegate_max_parallel=delegate_max_parallel, subagent_lock_wait_sec=subagent_lock_wait_sec,
                        subagent_isolation_mode=subagent_isolation_mode,
                        subagent_conflict_policy=subagent_conflict_policy,
                        subagent_account_max_concurrency=subagent_account_max_concurrency,
                        subagent_account_concurrency_floor=subagent_account_concurrency_floor,
                        subagent_step_timeout=subagent_step_timeout, subagent_verify_rounds=subagent_verify_rounds,
                        agy_native_orchestrator=agy_native_orchestrator,
                        suppress_push=suppress_push,
                        prior_messages=prior_messages,
                        plan=plan,
                        engine=engine,
                        model=turn_model,
                        effort=effort,
                        effective_exit=effective_exit,
                        permission_mode=permission_mode,
                        workspace_dir=ws_dir,
                        attachments=attachments,
                        on_turn_finished=on_turn_finished,
                        allow_auto_switch=allow_auto_switch,
                        initial_account=scoped_account,
                        initial_switches=initial_switches,
                        initial_model_fallbacks=initial_model_fallbacks,
                        exit_choice=exit_choice,
                        account_locked=bool(locked_main),
                        explicit_account=mode == 'fixed',
                        advisor_enabled=advisor_enabled,
                        advisor_harness=advisor_harness,
                        advisor_gate_limit=advisor_gate_limit,
                        advisor_breaker_pct=advisor_breaker_pct,
                        im_direct_callback=im_callback_handled,
                        send_started_mono=send_started_mono,
                        startup_timings=startup_timings,
                    )
                )
                self._active_tasks[thread_id] = task
                if on_question_opened is not None:
                    watcher = asyncio.create_task(self._watch_subagent_question_openings(
                        thread_id, task, on_question_opened, initial_saq_ids),
                        name=f'im-subagent-questions:{thread_id}')
                    self._question_watchers.add(watcher)
                    watcher.add_done_callback(self._question_watchers.discard)
                task_created = True
                if workspace_snapshot_task is not None:
                    done, _ = await asyncio.wait(
                        {workspace_snapshot_task}, timeout=_WORKSPACE_SNAPSHOT_RETURN_GRACE_SECONDS)
                    if workspace_snapshot_task in done:
                        try:
                            snapshot_ok = workspace_snapshot_task.result()
                        except Exception:
                            snapshot_ok = None
                        if snapshot_ok:
                            user_msg['can_restore_workspace'] = snapshot_ok
                    else:
                        def _apply_snapshot_result(done_task, msg=user_msg):
                            if done_task.cancelled():
                                return
                            try:
                                ok = done_task.result()
                            except Exception:
                                return
                            if ok:
                                msg['can_restore_workspace'] = ok
                        workspace_snapshot_task.add_done_callback(_apply_snapshot_result)
        except BaseException:
            if protected_folders and not task_created:
                release_upload_dirs(protected_folders)
            self._release_idle_lease(thread_id)
            raise

        def _release_turn_folder_protection(_task=None) -> None:
            if protected_folders:
                release_upload_dirs(protected_folders)

        task.add_done_callback(_release_turn_folder_protection)
        self.bump_thread_state(thread_id)
        self.enrich_thread_state(fresh)
        self.broadcast_global({"type": "thread_state", "thread": fresh})
        return {
            "thread": fresh,
            "user_message": user_msg,
            "assistant_message": assistant_msg,
            "effective_exit": effective_exit,
            "handoff_from": plan.handoff_from,
        }

    @staticmethod
    def _ensure_isolated_claude_home(home_dir: str, subdir_name: str) -> str:
        cdir = Path(home_dir) / subdir_name
        cdir.mkdir(parents=True, exist_ok=True)
        cfg_json = cdir / "settings.json"
        if not cfg_json.exists():
            cfg_json.write_text(json.dumps({"hasCompletedOnboarding": True}), encoding="utf-8")
        # 同步全局统一规则到隔离 Claude 目录（GLM / Kimi API Key / 自定义 Anthropic）
        shared_rules = Path(home_dir) / ".agents" / "AGENTS.md"
        claude_md = cdir / "CLAUDE.md"
        if shared_rules.exists():
            try:
                if claude_md.is_symlink() or claude_md.exists():
                    if not (claude_md.is_symlink() and os.readlink(claude_md) == str(shared_rules)):
                        claude_md.unlink()
                        os.symlink(str(shared_rules), str(claude_md))
                else:
                    os.symlink(str(shared_rules), str(claude_md))
            except Exception:
                pass
        try:
            pw = pwd.getpwnam("tailai")
            if os.geteuid() == 0:
                os.chown(cdir, pw.pw_uid, pw.pw_gid)
                os.chown(cfg_json, pw.pw_uid, pw.pw_gid)
                if claude_md.is_symlink():
                    os.lchown(claude_md, pw.pw_uid, pw.pw_gid)
        except Exception:
            pass
        return str(cdir)

    @ea.pinned
    async def native_compact(self, thread: dict, engine: str, session_id: str, instructions: str = '') -> tuple[str, str]:
        workspace = resolve_allowed_workspace(thread['workspace_dir'],
            [*DEFAULT_WORKSPACES, *(self.db.get_setting('custom_workspaces') or [])])
        if not workspace.is_dir() or not session_id or engine not in ENGINE_SPECS:
            raise RuntimeError('工作区或待压缩会话无效')
        exit_id = gb.effective_exit(self.db, engine, thread.get('preferred_exit'))
        self.report_compact_progress(thread['id'], '正在检查工具出口')
        probe = ({'ok': True, 'ip': '127.0.0.1'} if gb.local_gateway(self.db, engine)
                 else await self.exit_router.before_turn(exit_id))
        if not probe.get('ok') or thread['id'] in self._cancelled_threads:
            raise RuntimeError('出口不可用或压缩已取消')
        prompt = '/compact' + (' ' + instructions.strip() if instructions.strip() else '')
        acc = StreamTurnAccumulator(engine)
        self.report_compact_progress(thread['id'], '正在等待原生工具确认')
        acc, rc, _ = await self._execute_cli_once(thread_id=thread['id'], assistant_msg_id=None, engine=engine,
            prompt_to_send=prompt, workspace_dir=str(workspace), model='', effort='', permission_mode='plan',
            effective_exit=exit_id, resume_session_id=session_id, exit_ip=probe.get('ip', ''),
            acc=acc, progress=lambda: self.report_compact_progress(thread['id'], acc.compact_phase or '原生工具处理中'), native_slash=True, compact_only=True)
        if rc or acc.errors:
            raise RuntimeError('原生工具未确认压缩成功')
        return acc.session_id or session_id, acc.content or acc.compact_summary

    _RESUME_RULE_REMINDER = ('【续聊提醒】继续遵守主审子做四步硬契约（小单直做豁免外的改动与测试委派 crewdeck-subagent 并尽量附带 --verify-cmd / --acceptance 验收条件；'
                             '前置摸底外包：≤3~5 次只读可自查，涉及 3 个及以上文件、跨模块或超此读取量先派只读子代理（--mode plan --read-only）汇总路径、关键行号与结构摘要再拆单；'
                             '严禁后台轮询：派发后不得调用 manage_task / sleep / 定时轮询，直接等命令返回或系统异步唤醒；'
                             '收口外包：大任务修单测、静态构建、全量回归、更新 README.txt 走最后收口子单（附 --verify-cmd），收到【子代理侧验收通过】后只轻量抽查、蓝绿切槽与显式裁决，不亲自 edit_file/write_file 修业务或测试，不重跑已通过的全套构建与测试；'
                             '验收未通过由子代理侧自动复审整改，主对话做轻量终验并给出显式审查结论；'
                             '遇到同渠道账号全部耗尽或低于最低积分水线报「渠道额度已耗尽」时立即停手汇报，严禁强跑残血号、严禁擅自改派其他渠道，须立即停下询问用户）。\n')

    def _session_rule_fingerprint(self, supplement: str, permission_mode: str, default_subagent: str,
                                  default_subagent_model: str, default_subagent_effort: str,
                                  delegate_review_rounds: int, default_subagent_account: str = '',
                                  delegate_max_parallel: int | None = None, subagent_lock_wait_sec: int | None = None,
                                  *, main_model: str = '', main_effort: str = '', main_account: str = '',
                                  native_orchestrator: str = '', default_subagent_account_locked: bool | None = None,
                                  delegate_direct_max_files: int | None = None,
                                  subagent_verify_rounds: int | None = None,
                                  advisor_enabled: bool = False,
                                  advisor_harness: str = '', memory_fp: str = '') -> str:
        """生成补充规则与协作模式的稳定短指纹，用于判断续聊时是否可跳过重复注入。"""
        from .subagent_harness import clamp_delegate_max_parallel
        payload = [supplement, permission_mode, default_subagent, default_subagent_model,
                   default_subagent_effort, delegate_review_rounds, default_subagent_account,
                   clamp_delegate_max_parallel(delegate_max_parallel)]
        # 主审身份仅在显式传入时纳入指纹，保证旧调用方不传时指纹完全兼容。
        if main_model or main_effort or main_account:
            payload.append((main_model, main_effort, main_account))
        # 原生直通模型仅在命中时纳入指纹，未命中时与历史指纹保持完全一致。
        if native_orchestrator:
            payload.append(native_orchestrator)
        # 顾问位开关与引擎仅在显式启用时纳入指纹，缺省关闭保持旧指纹完全兼容。
        if advisor_enabled:
            payload.append(('advisor_gate', advisor_harness or 'on'))
        # 锁定标记仅在显式布尔时纳入指纹，缺省 None 保持旧指纹完全兼容。
        if default_subagent_account_locked is not None:
            payload.append(('account_locked', default_subagent_account_locked))
        if delegate_direct_max_files is not None:
            payload.append(('direct_max_files', delegate_direct_max_files))
        if subagent_verify_rounds is not None:
            payload.append(('verify_rounds', subagent_verify_rounds))
        # 跨会话长期记忆指纹仅在非空时纳入：无记忆时与改动前的指纹逐字节一致，零影响。
        if memory_fp:
            payload.append(('memory_fp', memory_fp))
        return hashlib.sha256(json.dumps(payload, ensure_ascii=False).encode()).hexdigest()[:16]

    def _compose_prompt_with_rules(self, *, engine: str, resume_session_id: str | None, permission_mode: str,
                                   prompt_to_send: str, supplement: str, default_subagent: str,
                                   default_subagent_model: str, default_subagent_effort: str,
                                   default_subagent_timeout: int, delegate_review_rounds: int,
                                   default_subagent_account: str = '', delegate_max_parallel: int | None = None,
                                   subagent_lock_wait_sec: int | None = None,
                                   main_model: str = '', main_effort: str = '', main_account: str = '',
                                   native_orchestrator: str = '',
                                   default_subagent_account_locked: bool | None = None,
                                   subagent_step_timeout: int | None = None,
                                   subagent_verify_rounds: int | None = None,
                                   advisor_enabled: bool = False,
                                   advisor_harness: str = '', advisor_gate_limit: int = 3,
                                   advisor_breaker_pct: float = 30,
                                   memory_fp: str = '', memory_block: str = '',
                                   return_system_rules: bool = False):
        """按原生会话指纹决定是否注入完整规则；缺省返回 (最终提示词, 指纹)。

        memory_fp / memory_block 为跨会话长期记忆的独立指纹位与上下文块：
        记忆变化会改变指纹，从而在续聊时重新注入完整规则与最新记忆块；
        记忆未变化时走既有跳过路径，不重复注入记忆内容。
        return_system_rules=True 时返回 (纯净用户消息, 指纹, 独立系统规则)。
        """
        from .subagent_harness import resolve_subagent_runtime
        runtime = resolve_subagent_runtime(
            self.db,
            dict(subagent_step_timeout=subagent_step_timeout, subagent_verify_rounds=subagent_verify_rounds),
        )
        direct_max = runtime['delegate_direct_max_files']
        step_timeout = runtime['subagent_step_timeout']
        verify_rounds = runtime['subagent_verify_rounds']
        fingerprint = self._session_rule_fingerprint(
            supplement, permission_mode, default_subagent, default_subagent_model,
            default_subagent_effort, delegate_review_rounds, default_subagent_account,
            delegate_max_parallel=delegate_max_parallel, subagent_lock_wait_sec=subagent_lock_wait_sec,
            main_model=main_model, main_effort=main_effort, main_account=main_account,
            native_orchestrator=native_orchestrator,
            default_subagent_account_locked=default_subagent_account_locked,
            delegate_direct_max_files=direct_max,
            subagent_verify_rounds=verify_rounds,
            advisor_enabled=advisor_enabled, advisor_harness=advisor_harness,
            memory_fp=memory_fp,
        )
        def split_result(user_prompt, pending, rules='', reminder=''):
            if not return_system_rules:
                wrapped = f'<workspace-rules>\n{rules}\n</workspace-rules>\n\n' if rules else ''
                return (wrapped + reminder + user_prompt), pending
            return user_prompt, pending, rules + reminder

        if resume_session_id and self._session_rule_fingerprints.get((engine, resume_session_id)) == fingerprint:
            # 同一原生会话续聊且补充规则与模式未变：不再重复拼接数千字契约。
            if permission_mode == 'delegate' and native_orchestrator:
                return split_result(prompt_to_send, None)
            if permission_mode == 'delegate':
                return split_result(prompt_to_send, None, reminder=self._RESUME_RULE_REMINDER)
            return split_result(prompt_to_send, None)
        label = _subagent_display_label(default_subagent, self.db)
        if default_subagent_account == ea.DEFAULT:
            meta = gb.inspect_default_account(self.db, default_subagent)
            if meta and meta['display_label']:
                label += f" · {meta['display_label']}"
        elif default_subagent_account:
            if default_subagent in ENGINE_SPECS:
                names = {item['id']: item['name'] for item in ea.accounts(self.db, default_subagent)['items']}
            else:
                names = {key: row['name'] for _, key, row in gb.find_bindings_for_provider(self.db, default_subagent)}
            name = names.get(default_subagent_account, default_subagent_account)
            label += f' · {name}'
        hint = build_subagent_prompt_prefix(
            permission_mode, default_subagent, prompt_to_send,
            default_subagent_model=default_subagent_model, default_subagent_effort=default_subagent_effort,
            default_subagent_timeout=default_subagent_timeout, delegate_review_rounds=delegate_review_rounds,
            subagent_label=label, default_subagent_account=default_subagent_account,
            delegate_max_parallel=4 if delegate_max_parallel is None else delegate_max_parallel,
            main_engine=engine, main_model=main_model, main_effort=main_effort, main_account=main_account,
            default_subagent_account_locked=default_subagent_account_locked,
            delegate_direct_max_files=direct_max,
            subagent_step_timeout=step_timeout,
            subagent_verify_rounds=verify_rounds,
            advisor_enabled=advisor_enabled, advisor_harness=advisor_harness,
            db=self.db,
        )
        prefix = f'当前工作区补充规则：\n{supplement[:128000]}\n\n' if supplement else ''
        # 跨会话长期记忆块：仅在非空时并入本轮上下文前缀，记忆为空零注入零开销。
        if memory_block:
            prefix = memory_block + '\n\n' + prefix if prefix else memory_block + '\n\n'
        if permission_mode == 'delegate' and native_orchestrator:
            # 原生规划器与执行器共用上下文，不再注入要求外部 crewdeck-subagent 的四步硬契约。
            native_hint = (f'当前会话已直通 AGY 原生 Orchestrator（{native_orchestrator}），'
                           '由原生规划器与执行器在同上下文内完成规划、改动与复核，无需调用 crewdeck-subagent。\n')
            return split_result(prompt_to_send, fingerprint, prefix + native_hint)
        return split_result(prompt_to_send, fingerprint, prefix + hint)

    def _session_memory_space_id(self, thread_id: str) -> str:
        """安全获取会话归属的 space_id（取首个绑定空间）；任何异常返回空串。"""
        try:
            thread_space_ids = self.db.list_thread_space_ids(thread_id)
            return str(thread_space_ids[0]) if thread_space_ids else ''
        except Exception:
            return ''

    def _session_memory_context(self, thread_id: str, prompt: str, workspace_dir: str) -> tuple[str, str]:
        """安全获取跨会话长期记忆块与指纹位；任何异常返回 ('', '')，绝不阻断主对话。

        会话归属空间经 list_thread_space_ids 取首个（容错）；记忆块按
        space / workspace / global 作用域过滤，touch=True 更新命中统计。
        """
        space_id = self._session_memory_space_id(thread_id)
        try:
            return memory_core.build_memory_context_block(
                self.db, prompt, space_id=space_id, workspace_dir=workspace_dir, touch=True)
        except Exception:
            return ('', '')

    def _session_space_prefix(self, thread_id: str) -> str:
        """安全获取会话归属空间的上下文前缀；任何异常返回空串，绝不阻断主对话。"""
        try:
            return SpacesManager(self.db).build_space_context_prefix(thread_id)
        except Exception:
            return ''

    def sync_title_to_native_async(self, thread_id: str, title: str) -> None:
        """手动/AI 改名后异步对齐 Codex，不阻塞 HTTP 或标题主流程。"""
        from .codex_server import sync_title_to_codex_async
        try:
            task = asyncio.create_task(sync_title_to_codex_async(self.db, thread_id, title))
        except RuntimeError:
            return

        def finished(done):
            if not done.cancelled() and done.exception() is not None:
                logging.getLogger(__name__).warning('Codex 标题异步回写异常 thread_id=%s', thread_id)
        task.add_done_callback(finished)

    def _remember_rule_fingerprint(self, acc: StreamTurnAccumulator, engine: str) -> None:
        """本轮拿到有效原生 session_id 后登记指纹，供下一轮续聊判断。"""
        fingerprint = getattr(acc, 'rule_fingerprint_pending', None)
        if fingerprint and acc.session_id:
            self._session_rule_fingerprints[(engine, acc.session_id)] = fingerprint
            acc.rule_fingerprint_pending = None

    async def _execute_cli_once(
        self,
        thread_id: str,
        assistant_msg_id: int | None,
        engine: str,
        prompt_to_send: str,
        workspace_dir: str,
        model: str,
        effort: str,
        permission_mode: str,
        effective_exit: str,
        resume_session_id: str | None,
        exit_ip: str,
        attachments: list | None = None,
        acc: StreamTurnAccumulator = None,
        progress=None,
        native_slash: bool = False, compact_only: bool = False,
        default_subagent: str = '', default_subagent_model: str = '', default_subagent_effort: str = '', default_subagent_timeout: int | None = None, delegate_review_rounds: int | None = None,
        default_subagent_account: str = '',
        default_subagent_account_locked: bool | None = None,
        delegate_max_parallel: int | None = None, subagent_lock_wait_sec: int | None = None,
        subagent_isolation_mode: str | None = None,
        subagent_conflict_policy: str | None = None,
        subagent_account_max_concurrency: int | None = None,
        subagent_account_concurrency_floor: int | None = None,
        subagent_step_timeout: int | None = None, subagent_verify_rounds: int | None = None,
        prior_messages: list[dict[str, Any]] | None = None,
        agy_native_orchestrator: bool | None = None,
        account_switches: list[dict[str, Any]] | None = None,
        account_usage_segments: list[dict[str, Any]] | None = None,
        advisor_enabled: bool = False,
        advisor_harness: str = '', advisor_gate_limit: int = 3, advisor_breaker_pct: float = 30,
    ) -> tuple[StreamTurnAccumulator, int, str]:
        t_execute_start = time.perf_counter()
        acc = acc or StreamTurnAccumulator(engine, model=model)
        usage_segments = account_usage_segments if account_usage_segments is not None else []
        send_origin = getattr(acc, '_send_started_mono', None) or t_execute_start
        control = self._controls.get(thread_id)
        if control is not None:
            self._turn_accs[thread_id] = acc
            # 适配器握手前到达的插话尚无累加器，绑定后按提交顺序补齐时序节点。
            for item in control.items.values():
                acc.record_steer(item)
        gateway = gb.provider_for_engine(self.db, engine)
        local_provider = None if gateway else gb.local_provider_for_default(self.db, engine)
        billing_provider = gateway or local_provider
        raw_model = gb.resolve_raw_model(self.db, engine, model) if gateway else model
        if gateway:
            acc.gateway_billing = gb.billing_fields(self.db, engine, gateway, raw_model)
        elif local_provider:
            raw_model = model or local_provider['local_model']
            acc.gateway_billing = gb.local_billing_fields(self.db, engine, local_provider, raw_model)
        budget_guard: LiveBudgetGuard | None = None
        if billing_provider:
            acc.gateway_multiplier = billing_provider['cost_multiplier']
            stopped = provider_budget_error(self.db, billing_provider['id'], model=raw_model, exclude_message_id=assistant_msg_id)
            if stopped:
                acc.provider_budget_stopped = True
                return acc, 1, stopped
            budget_guard = LiveBudgetGuard(self.db, billing_provider['id'], exclude_message_id=assistant_msg_id)
        billed = None
        last_live_usage_flush = 0.0
        live_usage_flush_interval = 1.0

        def persist_live_usage():
            nonlocal billed, last_live_usage_flush
            effective_model = raw_model or model or acc.detected_model
            counts = (acc.input_tokens, acc.cached_tokens, acc.output_tokens, acc.reasoning_tokens, acc.cost_usd)
            # 已封账段非空时即使当前累加器刚重置也要落库，避免顶层用量归零。
            signature = (*counts, effective_model, len(usage_segments))
            if (not any(counts) and not usage_segments) or signature == billed:
                return
            now_m = time.monotonic()
            # 首次立即落库，后续按节流间隔合并；订阅制渠道同样实时更新消息表用量。
            if billed is not None and now_m - last_live_usage_flush < live_usage_flush_interval:
                return
            # 预算检查仍只作用于有计费渠道的轮次，订阅制渠道不做网关扣减。
            stopped = budget_guard.check(acc=acc, model=effective_model) if budget_guard is not None else ''
            if assistant_msg_id is not None:
                multiplier = (billing_provider['cost_multiplier'] if billing_provider
                              else getattr(acc, 'gateway_multiplier', 1.0))
                stage = acc.build_telemetry(model=effective_model, user_prompt='', final_prompt='', duration_ms=0,
                                            multiplier=multiplier)
                # 实时落库同样按「历史已封账段 + 当前累加器」汇总并保留分段明细。
                _apply_usage_segments(stage, usage_segments)
                fields = {key: stage[key] for key in ('input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd')}
                fields['stage_metrics'] = stage
                if acc.context_window:
                    fields['context_window'] = acc.context_window
                self.db.update_message_progress(assistant_msg_id, thread_id=thread_id,
                                                model=model or effective_model, **fields)
                if budget_guard is not None:
                    budget_guard.mark_own_write()
                self._broadcast_usage_updated()
            billed = signature
            last_live_usage_flush = now_m
            if stopped:
                acc.provider_budget_stopped = True
                raise ProviderBudgetStopped(stopped)

        acc._resumed = bool(resume_session_id)
        acc.scope_key = _main_slash_scope(self.db, engine, workspace_dir)
        base_env, preexec = get_runner_user_env()
        from .account_concurrency import (
            parse_account_max_concurrency_override,
            resolve_env_account_max_concurrency,
        )
        from .subagent_harness import (
            account_concurrency_floor_override,
            resolve_account_concurrency_floor,
            resolve_delegate_max_parallel,
            resolve_lock_wait_sec,
            resolve_subagent_runtime,
        )
        delegate_max_parallel = resolve_delegate_max_parallel(self.db, delegate_max_parallel)
        subagent_lock_wait_sec = resolve_lock_wait_sec(self.db, subagent_lock_wait_sec)
        subagent_isolation_mode = resolve_subagent_isolation_mode(self.db, subagent_isolation_mode)
        subagent_conflict_policy = resolve_subagent_conflict_policy(self.db, subagent_conflict_policy)
        # 单号并发仅认显式参数或环境变量覆盖；未覆盖时不注入数字，保持子进程自动耦合。
        explicit_account_max = parse_account_max_concurrency_override(subagent_account_max_concurrency)
        if explicit_account_max is None:
            explicit_account_max = resolve_env_account_max_concurrency(base_env)
        subagent_runtime = resolve_subagent_runtime(
            self.db,
            dict(subagent_step_timeout=subagent_step_timeout, subagent_verify_rounds=subagent_verify_rounds),
        )
        # 解析本轮单号并发保底：显式参数 > 数据库偏好 > 环境变量 > 默认 4，用于子进程与内置 Agent 同口径生效。
        effective_account_floor = resolve_account_concurrency_floor(self.db, subagent_account_concurrency_floor)
        # 原生进程使用本轮快照；常驻池会为自己的连接设置上下文文件。
        base_env.pop(TURN_CTX_FILE_ENV, None)
        # 子代理账号锁定：调用方未显式传入账号时，优先采用锁定表中的账号并保持锁定语义。
        if not default_subagent_account and default_subagent_account_locked is not False:
            lock_engine = default_subagent or _resolve_default_subagent(self.db, default_subagent)
            lock_getter = getattr(af, 'get_subagent_locked_account', None)
            if callable(lock_getter):
                try:
                    locked_account = str(lock_getter(self.db, lock_engine) or '').strip()
                except Exception:
                    locked_account = ''
                if locked_account:
                    default_subagent_account = locked_account
                    default_subagent_account_locked = True
        try:
            config = _resolve_default_subagent_config(self.db, default_subagent, default_subagent_model, default_subagent_effort,
                                                     default_subagent_timeout, delegate_review_rounds,
                                                     strict=True, account=default_subagent_account)
        except ValueError:
            if default_subagent or default_subagent_account:
                raise
            # 已保存的默认子代理失效时不替换成其他引擎，派单时由子代理入口显式报错。
            from .subagent_harness import SUBAGENT_RUNTIME_DEFAULTS
            config = dict(harness='', model='', effort='', account='',
                          timeout=default_subagent_timeout or SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout'],
                          review_rounds=delegate_review_rounds or 2)
        default_subagent, default_subagent_model = config['harness'], config['model']
        default_subagent_account = config.get('account', '')
        if default_subagent_account == ea.DEFAULT:
            default_subagent_account = gb.canonical_account(self.db, default_subagent, default_subagent_account)
        delegate_review_rounds = config['review_rounds']
        default_subagent_effort, default_subagent_timeout = config['effort'], config['timeout']
        base_env.update(TAILAI_DEFAULT_SUBAGENT_MODEL=default_subagent_model, TAILAI_DEFAULT_SUBAGENT_EFFORT=default_subagent_effort,
                        TAILAI_DEFAULT_SUBAGENT_ACCOUNT=default_subagent_account,
                        TAILAI_DELEGATE_MAX_PARALLEL=str(delegate_max_parallel),
                        TAILAI_SUBAGENT_LOCK_WAIT_SEC=str(subagent_lock_wait_sec),
                        TAILAI_SUBAGENT_ISOLATION_MODE=subagent_isolation_mode,
                        TAILAI_SUBAGENT_CONFLICT_POLICY=subagent_conflict_policy,
                        TAILAI_SUBAGENT_STEP_TIMEOUT=str(subagent_runtime['subagent_step_timeout']),
                        TAILAI_SUBAGENT_VERIFY_ROUNDS=str(subagent_runtime['subagent_verify_rounds']),
                        TAILAI_DEFAULT_SUBAGENT_TIMEOUT=str(default_subagent_timeout), TAILAI_DELEGATE_REVIEW_ROUNDS=str(delegate_review_rounds))
        if explicit_account_max is not None:
            base_env['TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY'] = str(explicit_account_max)
        else:
            base_env.pop('TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY', None)
        # 注入单号并发保底偏好，供子进程按与主进程一致的保底口径自动耦合。
        base_env['TAILAI_SUBAGENT_ACCOUNT_CONCURRENCY_FLOOR'] = str(effective_account_floor)
        ea.export_selection(base_env)
        base_env['TAILAI_DEFAULT_SUBAGENT'] = default_subagent
        base_env.update(TAILAI_PARENT_PERMISSION_MODE=permission_mode, TAILAI_THREAD_ID=str(thread_id or ''),
                        TAILAI_MESSAGE_ID=str(assistant_msg_id or ''), TAILAI_PARENT_SUBAGENT_ID='', TAILAI_SUBAGENT_DEPTH='0')
        if not str(base_env.get('TAILAI_PARENT_THREAD_ID') or '').strip():
            # 主对话自动透传父线程 ID（若尚未透传），供子代理 --ask-question 冒泡提问定位展示会话。
            base_env['TAILAI_PARENT_THREAD_ID'] = str(thread_id or '')
        if engine == 'droid':
            base_env['HOME'] = str(ea._default_home('droid'))
        if engine in ENGINE_SPECS:
            ea.environment(base_env, engine, _main_account(self.db, engine))
            model = gb.configure_env(self.db, engine, base_env, model)
        if is_workbuddy_engine(engine):
            if permission_mode != 'plan':
                base_env['CODEBUDDY_IS_SANDBOX'] = '1'
            else:
                # plan 只读模式不得继承沙箱跳过权限标记。
                base_env.pop('CODEBUDDY_IS_SANDBOX', None)
        local = gb.local_gateway(self.db, engine)
        main_account = gb.canonical_account(self.db, engine, _main_account(self.db, engine))
        workbuddy_site_name = _workbuddy_account_site(self.db, engine, main_account)
        sub_account = gb.canonical_account(self.db, default_subagent, default_subagent_account)
        from .subagent_harness import resolve_agy_native_orchestrator, resolve_agy_native_orchestrator_enabled
        native_orchestrator = resolve_agy_native_orchestrator(
            engine, model, default_subagent, default_subagent_model,
            permission_mode=permission_mode, main_account=main_account, sub_account=sub_account,
            enabled=resolve_agy_native_orchestrator_enabled(self.db, agy_native_orchestrator),
            prompt_text=prompt_to_send, gateway_bound=bool(gateway or local_provider or local),
        )
        effective_model, effective_effort = model, effort
        if native_orchestrator:
            # 命中同账号原生编排后，模型与思考深度交由 Orchestrator 自身管理。
            effective_model, effective_effort = native_orchestrator, ''
            model = effective_model
            effort = effective_effort
            base_env['TAILAI_AGY_NATIVE_ORCHESTRATOR'] = native_orchestrator
        # 无论是否命中直通，都同步 configure_env 后的最终模型，保证用量归因准确。
        acc.model = effective_model
        acc.requested_effort = (effective_effort or '').strip()
        if engine == 'agy':
            _apply_agy_auto_compact_env(base_env, self.db, effective_model)
        elif engine in ('claude', 'glm'):
            _apply_claude_auto_compact_env(base_env, self.db)
        home_path = Path(base_env["HOME"])

        last_stage_db_flush = 0.0

        def _streaming_db_stage_metrics(now_m: float):
            nonlocal last_stage_db_flush
            # 阶段指标独立节流，避免每次内容落盘都重复构建完整遥测。
            if not acc.trace_stream or now_m - last_stage_db_flush < 1.2:
                return None
            last_stage_db_flush = now_m
            multiplier = (billing_provider['cost_multiplier'] if billing_provider
                          else getattr(acc, 'gateway_multiplier', 1.0))
            stage = acc.build_telemetry(
                model=model, user_prompt='', final_prompt='', duration_ms=0,
                multiplier=multiplier,
            )
            metrics = compact_streaming_stage_metrics(_apply_usage_segments(stage, usage_segments))
            # 瘦身后仍保留自动切号轨迹，防止刷新历史消息时丢失切换提示。
            if account_switches and isinstance(metrics, dict):
                metrics = {**metrics, 'account_switches': list(account_switches)}
            return metrics

        # 常规文本增长落盘节流间隔（秒）：适度放宽以减少全量序列化与 WAL 写放大。
        stream_flush_interval = 1.0
        last_db_flush = time.monotonic()
        last_db_content: str | None = None
        last_db_thinking: str | None = None
        last_db_tools_sig: tuple[Any, ...] | None = None
        last_db_state_sig: tuple[Any, ...] | None = None
        last_db_errors = -1

        def _flush_stream_progress(now_m: float, *, force: bool = False) -> None:
            nonlocal last_db_flush, last_db_content, last_db_thinking
            nonlocal last_db_tools_sig, last_db_state_sig, last_db_errors
            if assistant_msg_id is None:
                return
            tools_sig = _tools_signature(acc.tool_events)
            state_sig = (
                acc.current_phase(),
                tuple((item.get('id'), item.get('status')) for item in acc.tool_events),
                len(acc.errors),
            )
            error_count = len(acc.errors)
            # 内容、思考、工具、错误与阶段签名完全一致时跳过无意义的全量序列化与重复落盘。
            if (acc.content == last_db_content and acc.thinking == last_db_thinking
                    and tools_sig == last_db_tools_sig and error_count == last_db_errors
                    and state_sig == last_db_state_sig):
                return
            # 工具状态变化、关键阶段切换、收到错误或终态强制立即落盘，常规文本增长按节流间隔落盘。
            state_changed = state_sig != last_db_state_sig
            if not force and not state_changed and now_m - last_db_flush < stream_flush_interval:
                return
            last_db_flush = now_m
            last_db_content = acc.content
            last_db_thinking = acc.thinking
            last_db_tools_sig = tools_sig
            last_db_state_sig = state_sig
            last_db_errors = error_count
            stage_metrics = _streaming_db_stage_metrics(now_m)
            self.db.update_message_progress(
                assistant_msg_id,
                thread_id=thread_id,
                content=acc.content,
                thinking=acc.thinking,
                tool_events=acc.tool_events,
                exit_ip=exit_ip,
                **({'stage_metrics': stage_metrics} if stage_metrics is not None else {}),
            )
            if budget_guard is not None:
                budget_guard.mark_own_write()

        def _on_progress() -> None:
            persist_live_usage()
            progress()
            _flush_stream_progress(time.monotonic())

        # 显式挂载全局广播函数，供 custom_providers 解析 usage_updated / 429 冷却广播。
        _on_progress.broadcast_global = getattr(self, 'broadcast_global', None)

        system_rules = ''

        def apply_native_title(raw_title):
            from .thread_titles import apply_native_cli_title
            messages = self.db.list_messages(thread_id)
            user_prompt = next((str(m.get('content') or '') for m in messages if m.get('role') == 'user'), '')
            title = apply_native_cli_title(self.db, self, thread_id, raw_title,
                                           engine=engine, user_prompt=user_prompt)
            if title:
                acc.native_title = title
                acc.native_title_received = True
            return title

        if not native_slash:
            supplement = local_rules_text(workspace_dir).strip()
            # 薄接入跨会话长期记忆：安全获取记忆块与独立指纹位（异常零阻断）。
            memory_block, memory_fp = self._session_memory_context(thread_id, prompt_to_send, workspace_dir)
            prompt_to_send, pending_fingerprint, system_rules = self._compose_prompt_with_rules(
                engine=engine, resume_session_id=resume_session_id, permission_mode=permission_mode,
                prompt_to_send=prompt_to_send, supplement=supplement, default_subagent=default_subagent,
                default_subagent_model=default_subagent_model, default_subagent_effort=default_subagent_effort,
                default_subagent_timeout=default_subagent_timeout, delegate_review_rounds=delegate_review_rounds,
                default_subagent_account=default_subagent_account,
                delegate_max_parallel=delegate_max_parallel, subagent_lock_wait_sec=subagent_lock_wait_sec,
                main_model=effective_model, main_effort=effective_effort, main_account=main_account,
                native_orchestrator=native_orchestrator,
                default_subagent_account_locked=default_subagent_account_locked,
                subagent_step_timeout=subagent_runtime['subagent_step_timeout'],
                subagent_verify_rounds=subagent_runtime['subagent_verify_rounds'],
                advisor_enabled=advisor_enabled, advisor_harness=advisor_harness,
                advisor_gate_limit=advisor_gate_limit, advisor_breaker_pct=advisor_breaker_pct,
                memory_fp=memory_fp, memory_block=memory_block, return_system_rules=True,
            )
            cowork_prefix = msh.build_cowork_context_prefix(self.db, thread_id, workspace_dir=workspace_dir)
            # 薄接入空间上下文前缀：会话归属空间时附加到本轮上下文前缀（不改写用户原消息）。
            space_prefix = self._session_space_prefix(thread_id)
            context_prefix = '\n\n'.join(part for part in (space_prefix, cowork_prefix) if part)
            if context_prefix:
                # 协作/空间上下文只进入本轮提示词，不改写数据库中的用户原消息。
                prompt_to_send = context_prefix + '\n\n' + prompt_to_send
            if pending_fingerprint:
                # 等本轮真正拿到原生 session_id 后再登记，避免失败轮次污染指纹表。
                acc.rule_fingerprint_pending = pending_fingerprint

        turn_token = f'{thread_id}:{uuid.uuid4().hex}'
        base_env[TURN_TOKEN_ENV] = turn_token
        stop_event = asyncio.Event()
        meta = dict(turn_token=turn_token, stop_event=stop_event)
        late_stop = None

        def register(proc):
            nonlocal late_stop
            meta.update(proc=proc, pgid=proc.pid)
            conn_obj = connection_for_pid(proc.pid)
            if conn_obj is not None:
                meta['conn'] = conn_obj
            self._active_proc_meta[thread_id] = meta
            self._active_procs[thread_id] = proc
            _record_startup_timing(acc, 'send_to_spawn_ms', (time.perf_counter() - send_origin) * 1000)
            if thread_id in self._cancelled_threads:
                soft = thread_id in self._soft_cancelled_threads
                late_stop = asyncio.create_task(self.stop_turn(thread_id, soft=soft))

        async def unregister():
            try:
                if late_stop is not None:
                    await late_stop
            finally:
                if self._active_proc_meta.get(thread_id) is meta:
                    self._active_proc_meta.pop(thread_id)
                    self._active_procs.pop(thread_id, None)

        kimi_auth = None
        if engine == 'kimi':
            kimi_auth = inspect_kimi_local_auth(home_path, self.db)
            if not kimi_auth['logged_in']:
                return acc, 1, "Kimi Code 尚未授权，请打开内置终端执行 kimi login 扫码或配置 sk-kimi- 密钥。"
            if kimi_auth['mode'] == 'api_key':
                _apply_kimi_api_key_env(base_env, kimi_auth, effective_model, effective_effort)

        adapter = _cli_adapter(engine, native_slash=native_slash, compact_only=compact_only)
        pool_spec = _pool_adapter_for_engine(
            engine, native_slash=native_slash, compact_only=compact_only)
        has_native_system_channel = (
            engine == cd.BUILTIN_AGENT_ID
            or adapter in ('app-server', 'agy-acp')
            or (adapter == 'one-shot' and engine in ('claude', 'glm'))
        )
        if system_rules and not has_native_system_channel:
            # 无独立系统通道的引擎在构造命令或启动适配器前拼入独立规则段。
            prompt_to_send = f'<workspace-rules>\n{system_rules}\n</workspace-rules>\n\n' + prompt_to_send
        _record_startup_timing(acc, 'env_rules_memory_ms', (time.perf_counter() - t_execute_start) * 1000)
        if engine.startswith('ext:') or engine == cd.BUILTIN_AGENT_ID:
            # 无原生进程时也登记停止事件，确保停止按钮能传到扩展进程或工具循环。
            self._active_proc_meta[thread_id] = meta
            try:
                env = self.exit_router.build_cli_env(base_env, effective_exit, pty_mode=False)
                _record_startup_timing(acc, 'send_to_spawn_ms', (time.perf_counter() - send_origin) * 1000)
                if engine.startswith('ext:'):
                    spec = _discovered_main_engine(self.db, engine)
                    # 按当前活跃账号注入隔离 HOME 与 XDG_*，避免外部 CLI 多账号串号。
                    env = ea.environment(env, engine, main_account)
                    rc = 0
                    err = ''
                    async for event in cd.run_discovered_cli_turn(
                        spec, prompt_to_send, workspace_dir, exit_proxy_env=env, cancel_event=stop_event,
                        permission_mode=permission_mode, resume_session_id=resume_session_id,
                        base_env=env,
                    ):
                        event_type = event.get('type')
                        if event_type == 'session' and event.get('session_id'):
                            acc.session_id = str(event['session_id'])
                        elif event_type == 'text':
                            acc.content += str(event.get('text') or '')
                        elif event_type == 'thinking':
                            acc.append_thinking(str(event.get('text') or ''))
                        elif event_type == 'tool':
                            # ACP 同一 call_id 会连续推送开始/状态/结果，统一走时间线 upsert。
                            call_id = str(event.get('call_id') or '') or f"acp_tool_{len(acc.tool_events)}"
                            status = str(event.get('status') or 'pending')
                            if status in ('completed', 'success'):
                                status = 'done'
                            elif status == 'failed':
                                status = 'error'
                            elif status in ('pending', 'in_progress', 'permission'):
                                status = 'running'
                            detail = json.dumps(event.get('input'), ensure_ascii=False) if event.get('input') is not None else ''
                            output = event.get('output')
                            if not isinstance(output, str):
                                output = json.dumps(output, ensure_ascii=False) if output is not None else ''
                            acc.upsert_tool(call_id, str(event.get('name') or '工具调用'),
                                            detail=detail, status=status, output=output)
                        elif event_type == 'usage' and isinstance(event.get('usage'), dict):
                            # 复用既有解析器合并 input/output/cached/reasoning，并处理累计值差值。
                            changed = acc.feed_line(json.dumps({'usage': event['usage']}, ensure_ascii=False))
                            if 'usage' in changed:
                                persist_live_usage()
                        elif event_type == 'error':
                            err = str(event.get('text') or event.get('error') or '扩展 CLI 执行失败')
                        elif event_type == 'done':
                            rc = int(event.get('returncode') or 0)
                            if not acc.session_id and event.get('session_id'):
                                acc.session_id = str(event['session_id'])
                        _on_progress()
                    # 扩展引擎流结束前强制落盘，确保终态内容不因节流丢失。
                    _flush_stream_progress(time.monotonic(), force=True)
                    return acc, rc, err

                provider = _builtin_agent_provider(self.db)
                if not provider or not provider.get('api_key'):
                    return acc, 1, '内置默认 Agent 尚未配置 API Key，请前往「设置 → 扩展与自动化」配置密钥'
                # 内置 Agent 在进程内派发子代理，通过任务上下文透传本轮解析出的并发保底。
                with account_concurrency_floor_override(effective_account_floor):
                    rc, err = await run_openai_chat_agent_turn(
                        provider, model, effort, prompt_to_send, workspace_dir, permission_mode,
                        proxy_url=env.get('HTTPS_PROXY') or env.get('https_proxy'), acc=acc,
                        on_progress=_on_progress,
                        is_cancelled=lambda: stop_event.is_set() or thread_id in self._cancelled_threads,
                        attachments=attachments, turn_control=self._controls.get(thread_id),
                        db=self.db, exit_router=self.exit_router, default_subagent=default_subagent,
                        default_subagent_model=default_subagent_model, default_subagent_effort=default_subagent_effort,
                        default_subagent_timeout=default_subagent_timeout, delegate_review_rounds=delegate_review_rounds,
                        thread_id=thread_id, message_id=assistant_msg_id,
                        default_subagent_account=default_subagent_account,
                        delegate_max_parallel=delegate_max_parallel, subagent_lock_wait_sec=subagent_lock_wait_sec,
                        subagent_isolation_mode=subagent_isolation_mode,
                        subagent_conflict_policy=subagent_conflict_policy,
                        subagent_account_max_concurrency=subagent_account_max_concurrency,
                        subagent_step_timeout=subagent_runtime['subagent_step_timeout'],
                        subagent_verify_rounds=subagent_runtime['subagent_verify_rounds'],
                        advisor_enabled=advisor_enabled, advisor_harness=advisor_harness,
                        advisor_gate_limit=advisor_gate_limit, advisor_breaker_pct=advisor_breaker_pct,
                        prior_context=prior_messages,
                        action_gate=(self._resolve_action_gate() if permission_mode == 'managed_auto' else None),
                        workspace_root=str(workspace_dir or ''),
                    )
                # 内置 Agent 回合结束前强制落盘，确保终态内容完整。
                _flush_stream_progress(time.monotonic(), force=True)
                return acc, rc, err
            finally:
                await unregister()

        if pool_spec is not None:
            env = gb.direct_env(base_env) if local else self.exit_router.build_cli_env(base_env, effective_exit, pty_mode=False)
            _record_startup_timing(acc, 'send_to_spawn_ms', (time.perf_counter() - send_origin) * 1000)
            try:
                if compact_only:
                    acc.session_id, acc.content = await compact_codex_thread(binary=ENGINE_SPECS['codex']['binary'],
                        env=env, preexec=preexec, workspace=workspace_dir, session_id=resume_session_id, register=register,
                        on_status=lambda phase: self.report_compact_progress(thread_id, phase))
                    _flush_stream_progress(time.monotonic(), force=True)
                    return acc, 0, ''
                def register_native(proc):
                    register(proc)
                    # Codex/Pi 进程成功拉起后即记录提交状态；AGY 仍等 bind 完成后精确置位。
                    if adapter in ('app-server', 'pi-rpc'):
                        acc.mark_prompt_dispatched()

                adapter_id = pool_spec.adapter_id
                binary = str(ENGINE_SPECS[engine]['binary'])
                if adapter_id == 'app-server':
                    # 主对话 Codex app-server 通过包装脚本注入原生自动压缩阈值参数。
                    binary = _codex_app_server_binary(self.db, effective_model, binary)
                args = dict(binary=binary, env=env, preexec=preexec, workspace=workspace_dir,
                    prompt=prompt_to_send, model=effective_model, effort=effective_effort, permission=permission_mode, resume=resume_session_id,
                    attachments=attachments, control=self._controls[thread_id], acc=acc, progress=_on_progress,
                    register=register_native, reuse_pool=True)
                acp_args = dict(args, stop_event=stop_event)
                run_fn = resolve_live_callable(pool_spec.run_fn)
                if adapter_id == 'agy-acp' and run_agy_acp_server is not _ORIGINAL_AGY_RUN_ACP_SERVER:
                    # 兼容测试或旧调用方 monkeypatch cli_runners.run_agy_acp_server 的入口。
                    run_fn = run_agy_acp_server
                if adapter_id == 'app-server' and run_codex_server is not _ORIGINAL_CODEX_RUN_SERVER:
                    # 兼容测试或旧调用方 monkeypatch cli_runners.run_codex_server 的入口。
                    run_fn = run_codex_server
                # 注册表提供统一运行入口；分派表只适配各适配器特有的参数。
                pool_dispatch = {
                    'app-server': lambda: run_fn(
                        **args, stop_event=stop_event, system_rules=system_rules,
                        on_title=apply_native_title,
                        native_slash=native_slash and prompt_to_send.split(None, 1)[:1] == ['/review']),
                    'agy-acp': lambda: run_fn(
                        **acp_args, system_rules=system_rules, on_title=apply_native_title,
                        is_draining=self._build_agy_drain_probe(),
                        has_active_subagents=self._build_agy_subagent_probe(thread_id, assistant_msg_id),
                        action_gate=(self._resolve_action_gate()
                                     if permission_mode == 'managed_auto' else None),
                        thread_id=str(thread_id or ''), workspace_root=str(workspace_dir or '')),
                    'dsh-acp': lambda: run_fn(**acp_args),
                    'kimi-acp': lambda: run_fn(
                        **{**acp_args, 'permission': 'plan' if permission_mode == 'plan' else 'auto'},
                        account_key=main_account, on_title=apply_native_title),
                    'droid': lambda: run_fn(
                        **acp_args, account_key=main_account, thread_id=str(thread_id or '')),
                    'workbuddy': lambda: run_fn(
                        **acp_args, account_key=main_account, site=workbuddy_site_name,
                        thread_id=str(thread_id or '')),
                    'pi-rpc': lambda: run_fn(
                        **acp_args, on_title=apply_native_title,
                        action_gate=(self._resolve_action_gate()
                                     if permission_mode == 'managed_auto' else None),
                        thread_id=str(thread_id or ''), workspace_root=str(workspace_dir or '')),
                }
                handshake_error = _pool_handshake_error(adapter_id)
                try:
                    result = await pool_dispatch[adapter_id]()
                    # 常驻池回合结束前强制落盘，确保终态内容完整。
                    _flush_stream_progress(time.monotonic(), force=True)
                    return result
                except Exception as exc:
                    if handshake_error is None or not isinstance(exc, handshake_error):
                        raise
                    # ACP 握手失败时平滑回退到一次性链路，权限映射保持原逻辑。
                    adapter = 'one-shot'
                    closed_control = self._controls.get(thread_id)
                    if closed_control is not None and getattr(closed_control, 'closed', False):
                        self._controls[thread_id] = TurnControl(
                            closed_control.id, 'one-shot', closed_control.publish,
                            on_steer=closed_control.on_steer,
                            on_question=closed_control.on_question)
            except ProviderBudgetStopped as exc:
                _flush_stream_progress(time.monotonic(), force=True)
                return acc, 1, str(exc)
            finally:
                await unregister()

        if engine == "glm":
            gcfg = get_glm_config(self.db, include_secret=True)
            if not gcfg.get("api_key"):
                return acc, 1, "GLM Coding Plan 尚未配置 API Key，请点击「配置 Key」填入智谱编程套餐专属密钥。"
            iso_dir = self._ensure_isolated_claude_home(base_env["HOME"], ".claude-glm")
            base_env["CLAUDE_CONFIG_DIR"] = iso_dir
            base_env["ANTHROPIC_BASE_URL"] = str(gcfg["anthropic_base"])
            base_env["ANTHROPIC_AUTH_TOKEN"] = str(gcfg["api_key"])
            base_env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
            cmd, stdin_bytes = build_cli_command(
                engine="glm",
                prompt=prompt_to_send,
                workspace_dir=workspace_dir,
                model=effective_model or "glm-5.3",
                effort=effective_effort,
                permission_mode=permission_mode,
                resume_session_id=resume_session_id,
                system_rules=system_rules,
            )
        elif engine == "kimi":
            # 原生斜杠等不支持 ACP 的少量场景回退到 2.10.0 单次命令。
            cmd, stdin_bytes = build_cli_command(
                engine="kimi",
                prompt=prompt_to_send,
                workspace_dir=workspace_dir,
                model=effective_model,
                effort=effective_effort,
                permission_mode=permission_mode,
                resume_session_id=resume_session_id,
            )
        elif engine == 'pi':
            cmd, stdin_bytes = await asyncio.to_thread(build_cli_command, engine, prompt_to_send, workspace_dir,
                effective_model, effective_effort, permission_mode, resume_session_id, env=base_env)
            acc.session_id = cmd[cmd.index('--session-id') + 1]
        else:
            cmd, stdin_bytes = build_cli_command(
                engine=engine,
                prompt=prompt_to_send,
                workspace_dir=workspace_dir,
                model=effective_model,
                effort=effective_effort,
                permission_mode=permission_mode,
                resume_session_id=resume_session_id,
                system_rules=system_rules,
                db=self.db,
                native_slash=native_slash,
                compact_only=compact_only,
            )
            if engine == "codex" and resume_session_id:
                acc._codex_usage_baseline = codex_usage_baseline(
                    base_env.get("CODEX_HOME") or str(Path(base_env["HOME"]) / ".codex"), resume_session_id)
            if is_workbuddy_engine(engine) and permission_mode != "plan":
                base_env["CODEBUDDY_IS_SANDBOX"] = "1"

        env = gb.direct_env(base_env) if local else self.exit_router.build_cli_env(base_env, effective_exit, pty_mode=False)
        stderr_chunks: list[str] = []

        if is_workbuddy_engine(engine):
            wb_start = time.time_ns() // 1_000_000
            wb_mark = wb.checkpoint(wb.transcript(home_path, workspace_dir, resume_session_id))
        t_spawn = time.perf_counter()
        proc = await asyncio.create_subprocess_exec(
            *cli_platform.prepare_subprocess_command(cmd, env=env),
            stdin=asyncio.subprocess.PIPE if stdin_bytes is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=workspace_dir,
            env=env,
            **({} if cli_platform.is_windows_platform() else {'preexec_fn': preexec}),
            limit=4 * 1024 * 1024,
            **cli_platform.subprocess_kwargs(),
        )
        _record_startup_timing(acc, 'cli_spawn_ms', (time.perf_counter() - t_spawn) * 1000)
        register(proc)
        # 一次性 CLI 子进程成功拉起后，后续首个进度事件即可携带提交状态。
        acc.mark_prompt_dispatched()
        # 官方 CLI 进程已拉起：非网关/本地直连场景记录一次账号使用签到。
        if is_workbuddy_engine(engine) and not (gateway or local_provider or local):
            self._notify_engine_used(engine, _main_account(self.db, engine))

        async def write_stdin():
            if stdin_bytes is None or proc.stdin is None:
                return
            try:
                proc.stdin.write(stdin_bytes)
                await proc.stdin.drain()
            except Exception:
                pass
            finally:
                proc.stdin.close()

        async def read_stdout() -> None:
            assert proc.stdout is not None
            while True:
                raw = await proc.stdout.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace")
                changed = acc.feed_line(line)
                if changed:
                    if 'usage' in changed:
                        persist_live_usage()
                    progress()
                    _flush_stream_progress(time.monotonic())

        async def read_stderr() -> None:
            assert proc.stderr is not None
            while True:
                raw = await proc.stderr.readline()
                if not raw:
                    break
                txt = strip_ansi(raw.decode("utf-8", errors="replace"))
                if txt.strip():
                    stderr_chunks.append(txt)

        readers = {asyncio.create_task(read_stdout()), asyncio.create_task(read_stderr())}
        wait_task = asyncio.create_task(proc.wait())
        stop_task = asyncio.create_task(stop_event.wait())
        tasks = readers | {wait_task, stop_task, asyncio.create_task(write_stdin())}
        pending = readers.copy()

        async def terminate_proc_tree(*, grace_seconds=1.5):
            # 预算中止与异常退出共用同一进程树清理入口，保留原有宽限与令牌补扫。
            await _terminate_pids_and_pgid(proc.pid, _find_pids_by_turn_token(turn_token),
                grace_seconds=grace_seconds, turn_token=turn_token)

        try:
            # 已注册的 wait() 可能在收割主进程后仍等管道关闭，另查 returncode。
            while proc.returncode is None and not stop_event.is_set():
                done, _ = await asyncio.wait(pending | {wait_task, stop_task},
                    timeout=0.05 if pending else None, return_when=asyncio.FIRST_COMPLETED)
                for reader in done & pending:
                    reader.result()
                    pending.remove(reader)
            if stop_event.is_set() and proc.returncode is None:
                await asyncio.wait({wait_task}, timeout=0.5)
                if proc.returncode is None:
                    await _terminate_pids_and_pgid(proc.pid, (), grace_seconds=0)
            deadline = time.monotonic() + POST_EXIT_STREAM_DRAIN_SECONDS
            while pending:
                stopping = stop_event.is_set() or thread_id in self._cancelled_threads
                if stopping and (stop_event.is_set() or thread_id not in self._soft_cancelled_threads):
                    deadline = min(deadline, time.monotonic() + CANCEL_STREAM_DRAIN_SECONDS)
                done, _ = await asyncio.wait(pending if stopping else pending | {stop_task},
                    timeout=max(0, deadline - time.monotonic()), return_when=asyncio.FIRST_COMPLETED)
                for reader in done & pending:
                    reader.result()
                    pending.remove(reader)
                if not done:
                    break
            rc = proc.returncode if proc.returncode is not None else -9
        except ProviderBudgetStopped as exc:
            await terminate_proc_tree(grace_seconds=0)
            rc, stderr_chunks = 1, [str(exc)]
        except BaseException:
            await terminate_proc_tree()
            raise
        finally:
            _close_proc_pipes(proc)
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await unregister()
        if is_workbuddy_engine(engine):
            # 仅信任已登录授权文件中的站点，同时结合本轮绑定账号与模型站点；国际引擎或任一为国际站则强制按国际站处理。
            account_site = ''
            try:
                bound_account = ea.active(self.db, engine) if self.db is not None else ''
                if bound_account:
                    account_site = ea.account_site(self.db, engine, bound_account)
            except Exception:
                account_site = ''
            auth_site = ''
            try:
                auth_state = inspect_workbuddy_local_auth(home_path)
                if (isinstance(auth_state, dict) and auth_state.get('logged_in') is True
                        and auth_state.get('site') in ('China', 'International')):
                    auth_site = str(auth_state['site'])
            except Exception:
                auth_site = ''
            model_site = ''
            try:
                model_site = ea.workbuddy_model_site(self.db, model)
            except Exception:
                model_site = ''
            site_signals = (account_site, auth_site, model_site, 'International' if engine == 'workbuddy_intl' else '')
            if 'International' in site_signals:
                acc.workbuddy_site = 'International'
            elif 'China' in site_signals:
                acc.workbuddy_site = 'China'
            else:
                acc.workbuddy_site = ''
        if is_workbuddy_engine(engine):
            # 透传模型实际倍率，0× 模型由遥测标记限时免费，避免把国际站整站误标为免费。
            try:
                wb_binary = str(ENGINE_SPECS.get(engine, {}).get('binary') or '')
                rate = wb.model_rate(home_path, wb_binary, effective_model or model, site=acc.workbuddy_site or None)
                acc.workbuddy_model_rate = rate
                acc.workbuddy_rate_tag = wb.format_rate_tag(rate) if rate is not None else ''
            except Exception:
                pass
        # 仅明确为中国站时统计单轮积分；国际站与未知站点均不解析积分消耗。
        if engine == 'workbuddy' and rc == 0 and acc.workbuddy_site == 'China':
            path = wb.transcript(home_path, workspace_dir, acc.session_id)
            acc.workbuddy_credits = await asyncio.to_thread(wb.turn_credits, path,
                wb_mark if acc.session_id == resume_session_id else None, wb_start)
        # 单次 CLI 回合结束前强制落盘，确保终态内容不因节流丢失。
        _flush_stream_progress(time.monotonic(), force=True)
        return acc, int(rc or 0), "".join(stderr_chunks).strip()

    async def _run_turn_task(
        self,
        thread_id: str,
        assistant_msg_id: int,
        user_text: str,
        prior_messages: list[dict[str, Any]],
        plan: TurnContextPlan,
        engine: str,
        model: str,
        effort: str,
        effective_exit: str,
        permission_mode: str,
        workspace_dir: str,
        attachments: list | None = None,
        native_slash: bool = False,
        default_subagent: str = '', default_subagent_model: str = '', default_subagent_effort: str = '', default_subagent_timeout: int | None = None, delegate_review_rounds: int | None = None,
        on_turn_finished: Callable[[dict[str, Any]], Any] | None = None,
        default_subagent_account: str = '',
        default_subagent_account_locked: bool | None = None,
        delegate_max_parallel: int | None = None, subagent_lock_wait_sec: int | None = None,
        subagent_isolation_mode: str | None = None,
        subagent_conflict_policy: str | None = None,
        subagent_account_max_concurrency: int | None = None,
        subagent_account_concurrency_floor: int | None = None,
        subagent_step_timeout: int | None = None, subagent_verify_rounds: int | None = None,
        allow_auto_switch: bool = False,
        initial_account: str = '',
        initial_switches: list[dict[str, Any]] | None = None,
        initial_model_fallbacks: list[dict[str, Any]] | None = None,
        exit_choice: str = 'auto',
        agy_native_orchestrator: bool | None = None,
        suppress_push: bool = False,
        account_locked: bool = False,
        explicit_account: bool = False,
        user_msg_id: int | None = None,
        advisor_enabled: bool = False,
        advisor_harness: str = '', advisor_gate_limit: int = 3, advisor_breaker_pct: float = 30,
        im_direct_callback: bool = False,
        send_started_mono: float | None = None,
        startup_timings: dict[str, int] | None = None,
    ) -> None:
        t0 = time.perf_counter()
        turn_started_at = time.time()
        acc = StreamTurnAccumulator(engine, model=model, turn_start=t0)
        send_origin = send_started_mono if send_started_mono is not None else t0
        startup_timings = startup_timings if startup_timings is not None else {}
        acc._send_started_mono = send_origin
        acc.stage_metrics['startup_timings'] = startup_timings
        # 轮次累加器在任务启动时即登记，保证提问打开回调即使前置于适配器握手也能拿到轨迹锚点。
        self._turn_accs[thread_id] = acc
        status, combined_err, exit_ip = 'error', '', ''
        if native_slash:
            plan.final_prompt, plan.handoff_from = user_text, ''
        final_prompt = plan.final_prompt
        # 并发主对话按需隔离状态：仅本轮执行使用隔离副本，绝不篡改数据库中的 thread.workspace_dir。
        main_sandbox = None
        main_workspace_dir = workspace_dir
        main_isolation_policy: dict[str, Any] = {}
        main_isolation_hint = ''
        main_merge_result: dict[str, Any] | None = None
        main_merged_files: list[str] = []
        last_metrics = last_global = float('-inf')
        live = {}
        subagent_progress = dict(subagent_tokens=0, subagent_cost_usd=0.0,
                                 subagent_count=0, subagent_running=0)

        # 自动切号状态：仅在额度耗尽时换号，已试过的账号不重复尝试。
        current_account = initial_account or _main_account(self.db, engine)
        tried_accounts = {current_account}
        account_switches: list[dict[str, Any]] = list(initial_switches or [])
        # WB国际免费模型降级轨迹：同一轮最多从免费模型降级到付费 -sg 模型一次（含发前预降级）。
        model_fallbacks: list[dict[str, Any]] = list(initial_model_fallbacks or [])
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
                    acc, seg_model, user_prompt=user_text, final_prompt=final_prompt)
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

        current_exit = effective_exit
        current_plan = plan
        resume_fallback_used = False
        all_accounts_exhausted = False
        # 锁定账号耗尽时的友好提示：仅在未自动切号且确实因锁定/显式指定导致时使用。
        quota_lock_hint = ''
        # 核验拦截没有备用账号时只说明未跨渠道，不伪装成额度耗尽。
        verify_no_backup_hint = ''
        verify_blocked = False

        sent_initial = False
        last_content: str | None = None
        last_thinking: str | None = None
        last_tools_sig: tuple[Any, ...] | None = None
        last_exit_ip: str | None = None
        # 纯用量变化也要推送，保证工具执行/长思考期间上下文与阶段实时跳动。
        last_usage_sig: tuple[Any, ...] | None = None
        last_trace_sig: tuple[Any, ...] | None = None
        last_hb_sent = float('-inf')

        def progress(heartbeat_only=False):
            nonlocal live, last_metrics, last_global, sent_initial, last_content, last_thinking, last_tools_sig, last_exit_ip, last_usage_sig, last_trace_sig, last_hb_sent
            now = time.perf_counter()
            elapsed = int((now-t0)*1000)
            cur_usage_sig = (acc.input_tokens, acc.cached_tokens, acc.output_tokens, acc.reasoning_tokens,
                             len(acc.api_steps), len(acc.agy_prompt_usage), acc.current_phase(), acc.agy_usage_scope,
                             acc.context_window, acc.agy_context_updated_at)
            usage_changed = cur_usage_sig != last_usage_sig
            rebuilt_live = False
            # 先判定用量是否变化，再决定是否重建 live；否则 0.25s 内到达的
            # 纯 usage 事件会广播旧 telemetry，并提前覆盖 last_usage_sig。
            if usage_changed or now-last_metrics >= .25:
                last_metrics = now
                has_current = bool(acc.input_tokens or acc.cached_tokens or acc.output_tokens
                                   or acc.reasoning_tokens or acc.cost_usd or acc.content
                                   or acc.thinking or acc.tool_events or acc.api_steps)
                # 切号刚重置且新账号尚无任何产出时不再用提示词估算，确保顶层恰好等于历史封账段之和。
                prompt_used = has_current or not account_usage_segments
                stage = acc.build_telemetry(model=model, user_prompt=user_text if prompt_used else '',
                                            final_prompt=final_prompt if prompt_used else '',
                                            duration_ms=elapsed)
                # 实时遥测同样保留历史已封账段与当前累加器之和，切号瞬间不归零。
                _apply_usage_segments(stage, account_usage_segments)
                live = {key: value for key, value in stage.items() if key not in ('phases', 'api_steps', 'pricing')}
                # 未触发瘦身的短会话不会携带 ctx_stats 快照，这里从原始 api_steps 提取
                # 最近有效步与上一有效步的输入量，供前端实时展示 +Δ 与缓存命中。
                _steps = stage.get('api_steps') if isinstance(stage.get('api_steps'), list) else []
                _valid = [step for step in _steps if isinstance(step, dict) and (step.get('input_tokens') or 0) > 0]
                if _valid:
                    live['last_api_step'] = _valid[-1]
                    live['prev_api_step_input'] = _valid[-2].get('input_tokens') if len(_valid) >= 2 else None
                live.update(elapsed_ms=elapsed, stage_metrics=compact_streaming_stage_metrics(stage))
                # 锁排队状态不属于普通阶段指标，流式瘦身后仍需原样保留。
                if getattr(acc, 'lock_queue', None):
                    live['lock_queue'] = dict(acc.lock_queue)
                    live['stage_metrics']['lock_queue'] = dict(acc.lock_queue)
                # 瘦身可能裁掉自定义字段，顶层与裁剪后的阶段指标均需保留提交状态。
                if acc.prompt_dispatched:
                    live['prompt_dispatched'] = True
                    if isinstance(live.get('stage_metrics'), dict):
                        live['stage_metrics']['prompt_dispatched'] = True
                # 切号记录随每次遥测重发，避免流式心跳刷新冲掉前端切号横条。
                if account_switches and isinstance(live.get('stage_metrics'), dict):
                    live['stage_metrics'] = {
                        **live['stage_metrics'],
                        'account_switches': list(account_switches),
                        'account_id': current_account,
                        'account_label': af.account_label(self.db, engine, current_account),
                    }
                if acc.agy_usage_scope == 'prompt':
                    self.agy_live_metrics[thread_id] = assistant_msg_id, live['stage_metrics']
                last_trace_sig = _stream_trace_signature(acc.trace_stream)
                rebuilt_live = True
            if not heartbeat_only or not sent_initial:
                delta: dict[str, Any] = {}
                cur_content = acc.content
                cur_thinking = acc.thinking
                cur_tools_sig = _tools_signature(acc.tool_events)
                if not sent_initial or cur_content != last_content:
                    delta['content'] = cur_content
                    last_content = cur_content
                thinking_changed = not sent_initial or cur_thinking != last_thinking
                if thinking_changed:
                    delta['thinking'] = cur_thinking
                    last_thinking = cur_thinking
                if not sent_initial or cur_tools_sig != last_tools_sig:
                    delta['tool_events'] = compact_streaming_tools(acc.tool_events)
                    last_tools_sig = cur_tools_sig
                exit_changed = exit_ip != last_exit_ip
                if not sent_initial or delta or exit_changed or usage_changed:
                    cur_trace_sig = _stream_trace_signature(acc.trace_stream)
                    if not rebuilt_live and (thinking_changed or cur_trace_sig != last_trace_sig):
                        # thinking/轨迹已更新但尚未到 250ms 全量重建窗口：只替换轨迹字段，
                        # 复制字典保留历史帧与锁队列、切号、AGY 实时指标等全部既有字段。
                        trace_metrics = acc.build_trace_metrics()
                        live = dict(live)
                        stage_metrics = dict(live.get('stage_metrics') or {})
                        for key in ('trace_stream', 'thinking_segments', 'commentary_count', 'thinking_headline'):
                            live.pop(key, None)
                            stage_metrics.pop(key, None)
                        live.update(trace_metrics)
                        stage_metrics.update(trace_metrics)
                        live['stage_metrics'] = compact_streaming_stage_metrics(stage_metrics)
                        if acc.agy_usage_scope == 'prompt':
                            self.agy_live_metrics[thread_id] = assistant_msg_id, live['stage_metrics']
                    last_trace_sig = cur_trace_sig
                    sent_initial = True
                    last_exit_ip = exit_ip
                    last_usage_sig = cur_usage_sig
                    self._broadcast(thread_id, dict(type='turn_update', thread_id=thread_id, message_id=assistant_msg_id,
                                    **delta, exit_ip=exit_ip, telemetry=live))
            # 长思考和工具执行期间即使内容未变，也每秒推送一次最新耗时与阶段遥测。
            if heartbeat_only and sent_initial and self._subscribers.get(thread_id) and now - last_hb_sent >= 1.0:
                last_hb_sent = now
                self._broadcast(thread_id, dict(type='turn_heartbeat', thread_id=thread_id,
                                message_id=assistant_msg_id, exit_ip=exit_ip, telemetry=live))
            if now-last_global >= .8:
                last_global = now
                main_tokens = int(live.get('total_tokens') or 0)
                main_cost_usd = round(float(live.get('cost_usd') or 0.0), 6)
                subagent_tokens = int(subagent_progress.get('subagent_tokens') or 0)
                subagent_cost_usd = round(float(subagent_progress.get('subagent_cost_usd') or 0.0), 6)
                subagent_count = int(subagent_progress.get('subagent_count') or 0)
                subagent_running = int(subagent_progress.get('subagent_running') or 0)
                payload = dict(
                    type='thread_progress', thread_id=thread_id, running=True,
                    message_id=assistant_msg_id, elapsed_ms=elapsed,
                    phase='tools' if subagent_running else acc.current_phase(),
                    tokens=main_tokens + subagent_tokens,
                    cost_usd=round(main_cost_usd + subagent_cost_usd, 6),
                    main_tokens=main_tokens, subagent_tokens=subagent_tokens,
                    subagent_count=subagent_count, subagent_running=subagent_running,
                    main_cost_usd=main_cost_usd,
                    subagent_cost_usd=subagent_cost_usd,
                    started_at_ms=int(turn_started_at * 1000),
                )
                self._live_progress[thread_id] = {key: value for key, value in payload.items() if key != 'type'}
                self.broadcast_global(payload)

        async def heartbeat():
            nonlocal subagent_progress
            last_runs, checked = [], float('-inf')

            def load_subagent_runs():
                # 与 WS 心跳共用锁等待序列化，并在线程池中完成文件锁检查，避免阻塞事件循环。
                return [_slim_subagent_run_for_stream(run, self.db)
                        for run in self.db.list_subagent_runs_for_message(thread_id, assistant_msg_id)]

            while True:
                checkpoint_changed = await acc.refresh_agy_checkpoint()
                now = time.monotonic()
                if now - checked >= 1.5:
                    checked = now
                    # 无论前端是否订阅，都及时回收已经死亡但尚未落终态的子代理进程。
                    reap_dead = getattr(self.db, 'reap_dead_subagent_runs', None)
                    if callable(reap_dead):
                        try:
                            await asyncio.to_thread(reap_dead, thread_id, assistant_msg_id)
                        except Exception:
                            # 旧版数据库没有该方法或回收失败时，不得打断主回合心跳。
                            pass
                    # 复用 1.5 秒子代理刷新节流，且只读轻量聚合；实时统计不依赖前端是否订阅。
                    summary_fn = getattr(self.db, 'get_subagent_progress_summary', None)
                    if callable(summary_fn):
                        try:
                            subagent_progress = await asyncio.to_thread(summary_fn, thread_id, assistant_msg_id)
                        except Exception:
                            # 瞬时读库失败保留上一次汇总，绝不打断主代理执行。
                            pass
                    if self._subscribers.get(thread_id):
                        try:
                            runs = await asyncio.to_thread(load_subagent_runs)
                        except Exception:
                            runs = last_runs
                        if runs != last_runs:
                            self._broadcast(thread_id, dict(type='turn_update', thread_id=thread_id,
                                            message_id=assistant_msg_id, subagent_runs=runs))
                            last_runs = runs
                progress(heartbeat_only=not checkpoint_changed)
                await asyncio.sleep(.25)

        # 轮始轻量采集工作区文件基线（仅当工作区是合法目录；失败不阻塞轮次）。
        turn_baseline: dict[str, Any] | None = None
        baseline_task: asyncio.Task | None = None
        ticker = None
        turn_acc = acc
        turn_control = self._controls.get(thread_id)
        active_auto_turn = None
        try:
            # 基线采集也必须位于主 try 内，确保启动窗口取消时 finally 能清理控制态。
            # 与 CLI 进程启动并发执行，不再在 spawn 前阻塞全盘扫描与备份。
            if workspace_dir and Path(workspace_dir).is_dir():
                async def capture_turn_baseline():
                    nonlocal turn_baseline
                    t_baseline = time.perf_counter()
                    try:
                        from . import subagent_snapshot as _ss
                        # run_id 附带随机后缀：快照根目录可能被同进程多会话共享，避免历史目录残留导致 mkdir 冲突。
                        result = await asyncio.to_thread(
                            _ss.capture_run_baseline, workspace_dir,
                            f'main-turn-{assistant_msg_id}-{uuid.uuid4().hex[:8]}')
                    except Exception:
                        result = None
                    finally:
                        startup_timings['capture_baseline_ms'] = max(
                            0, int((time.perf_counter() - t_baseline) * 1000))
                    turn_baseline = result
                    return result

                baseline_task = asyncio.create_task(capture_turn_baseline())

            # 主对话默认不加锁阻塞；公共默认空间静默放行，专属项目目录在存在并行可写任务时仅发非阻塞轻提示。
            if (permission_mode in ('auto', 'managed_auto') and not native_slash and workspace_dir
                    and Path(workspace_dir).is_dir() and not _is_shared_default_workspace(workspace_dir)):
                thread_row = self.db.get_thread(thread_id) or {}
                thread_title = str(thread_row.get('title') or '').strip()
                concurrent_notice = self._detect_concurrent_auto_writers(thread_id, workspace_dir)
                self._active_auto_turns[thread_id] = active_auto_turn = {
                    'workspace': str(Path(workspace_dir).resolve()),
                    'title': thread_title,
                }
                if concurrent_notice is not None:
                    holders, overlaps = concurrent_notice
                    resolved_policy = None
                    try:
                        resolved_policy = resolve_workspace_merge_policy(
                            workspace_dir, db=self.db,
                            explicit_isolation_mode=subagent_isolation_mode,
                            explicit_conflict_policy=subagent_conflict_policy)
                    except Exception:
                        logging.getLogger(__name__).warning(
                            '并发主对话解析项目级合并策略失败，回退原并发提示行为', exc_info=True)
                        resolved_policy = None
                    isolate_main_turn = bool(
                        isinstance(resolved_policy, dict)
                        and resolved_policy.get('isolation_mode') == 'auto_merge'
                        and resolved_policy.get('isolate_main_turns') is True)
                    if isolate_main_turn:
                        try:
                            main_sandbox = await asyncio.to_thread(
                                workspace_isolation.create_isolated_sandbox,
                                workspace_dir, f'main-{thread_id}-{assistant_msg_id}', db=self.db)
                        except Exception:
                            logging.getLogger(__name__).warning(
                                '并发主对话创建隔离副本失败，回退原并发提示行为', exc_info=True)
                            main_sandbox = None
                        if (main_sandbox is not None
                                and str(getattr(main_sandbox, 'isolation_mode', '') or '') == 'fallback_lock'):
                            # 隔离降级为排他写锁时不接管本轮工作目录，清理后保留原并发提示行为。
                            with contextlib.suppress(Exception):
                                await asyncio.to_thread(workspace_isolation.cleanup_sandbox, main_sandbox)
                            main_sandbox = None
                    if main_sandbox is not None:
                        main_workspace_dir = str(main_sandbox.work_dir)
                        main_isolation_policy = dict(resolved_policy or {})
                        main_isolation_hint = (
                            '\n【隔离副本工作提示】当前检测到同目录并发任务，已自动分配隔离副本，'
                            '请使用相对路径或当前目录读写，完工后将自动三方融合。')
                        acc.lock_queue = dict(
                            waiting=False, concurrent=True, isolated=True,
                            isolation_mode=str(main_sandbox.isolation_mode),
                            holders=holders, overlaps=overlaps,
                            policy=main_isolation_policy)
                        self.db.update_message_progress(
                            assistant_msg_id, thread_id=thread_id, content='', thinking='', tool_events=[],
                            stage_metrics={'lock_queue': dict(acc.lock_queue)})
                        self._broadcast(thread_id, dict(
                            type='turn_isolation_active', thread_id=thread_id,
                            message_id=assistant_msg_id,
                            isolation_mode=str(main_sandbox.isolation_mode),
                            holders=holders, policy=main_isolation_policy))
                    else:
                        acc.lock_queue = dict(waiting=False, concurrent=True, holders=holders, overlaps=overlaps)
                        self.db.update_message_progress(
                            assistant_msg_id, thread_id=thread_id, content='', thinking='', tool_events=[],
                            stage_metrics={'lock_queue': dict(acc.lock_queue)})
                        self._broadcast(thread_id, dict(
                            type='turn_lock_concurrent', thread_id=thread_id, message_id=assistant_msg_id,
                            holders=holders, overlaps=overlaps))

            self._probing.add(thread_id)
            t_probe = time.perf_counter()
            try:
                # 本机网关判定必须按当前账号作用域读取，兼容外部单测直接指定 initial_account。
                with ea.bound(self.db, engine, current_account):
                    probe = ({'ok': True, 'ip': '127.0.0.1'} if gb.local_gateway(self.db, engine)
                             else await self.exit_router.before_turn(effective_exit))
            finally:
                self._probing.discard(thread_id)
                _record_startup_timing(acc, 'exit_router_ms', (time.perf_counter() - t_probe) * 1000)
            if thread_id in self._cancelled_threads:
                raise asyncio.CancelledError
            if not probe.get("ok"):
                err_msg = (
                    f"所选 AI 出口 [{effective_exit}] 当前不可达，防裸连保护已自动拦截本次请求（未泄露宿主机源站 IP）。\n"
                    f"详情：{probe.get('error', '隧道离线')}"
                )
                combined_err = err_msg
                return

            exit_ip = str(probe.get("ip") or "")
            # 单槽启动事件随附最新控制态，避免订阅端只能读到会话标识而拿不到本轮输入能力。
            started_thread = self.enrich_thread_state(
                await asyncio.to_thread(self.db.get_thread, thread_id) or {'id': thread_id})
            self._broadcast(
                thread_id,
                {
                    "type": "turn_started",
                    "thread": started_thread,
                    "thread_id": thread_id,
                    "message_id": assistant_msg_id,
                    "engine": engine,
                    "model": model,
                    "exit_id": effective_exit,
                    "exit_ip": exit_ip,
                    "handoff_from": plan.handoff_from,
                },
            )
            if account_switches:
                # 发前预检已切号：turn_started 之后立即补发，确保前端拿到完整切换轨迹。
                initial_sw = dict(account_switches[-1])
                initial_sw.pop('model', None)
                self._broadcast(thread_id, dict(
                    type='turn_account_switched', thread_id=thread_id,
                    message_id=assistant_msg_id, engine=engine, model=model,
                    account_switches=list(account_switches), **initial_sw,
                ))
            # 发前最低可用积分水线硬拦截：非斜杠命令在首轮 CLI 启动前校验当前账号，
            # 低于水线视同耗尽，优先同渠道切换充足账号，全渠道不足则直接停机。
            if not native_slash:
                pre_checker = getattr(af, 'check_pre_turn_min_credits_block', None)
                if callable(pre_checker):
                    pre_res = None
                    try:
                        pre_res = await pre_checker(
                            self.db, engine, current_account, model,
                            quota_inspector=getattr(self, 'quota_inspector', None),
                            allow_auto_switch=allow_auto_switch,
                            account_locked=account_locked,
                            explicit_account=explicit_account,
                            scope='main',
                        )
                    except Exception:
                        pre_res = None
                    if isinstance(pre_res, dict):
                        switch_to = str(pre_res.get('switch_to') or '').strip()
                        if switch_to and switch_to != current_account:
                            prev_account = current_account
                            prev_label = af.account_label(self.db, engine, prev_account)
                            activated = af.activate_failover_account(self.db, engine, switch_to) or {}
                            current_account = switch_to
                            tried_accounts.add(current_account)
                            pre_reason = str(pre_res.get('reason') or '发前积分水线预检切换至充足账号')
                            to_label = str(activated.get('account_label')
                                           or af.account_label(self.db, engine, current_account))
                            self._notify_account_switched(
                                engine, activated.get('group'),
                                from_account=prev_account, from_label=prev_label,
                                to_account=current_account, to_label=to_label,
                                model=model, ui_prefs=activated.get('ui_prefs'),
                                trigger='runtime', reason=pre_reason,
                            )
                            sw_item = dict(
                                from_account=prev_account, from_label=prev_label,
                                to_account=current_account, to_label=to_label,
                                model=model, trigger='min_credits_preblock',
                                reason=pre_reason, at=time.time(),
                            )
                            account_switches.append(sw_item)
                            sw_wire = {key: value for key, value in sw_item.items() if key != 'model'}
                            self._broadcast(thread_id, dict(
                                type='turn_account_switched', thread_id=thread_id,
                                message_id=assistant_msg_id, engine=engine, model=model,
                                account_switches=list(account_switches), **sw_wire,
                            ))
                            # 切号后按新账号作用域重绑出口并做防裸连校验。
                            with ea.bound(self.db, engine, current_account):
                                next_exit = gb.effective_exit(self.db, engine, exit_choice)
                                is_local_gw = gb.local_gateway(self.db, engine)
                            if next_exit != current_exit:
                                self._probing.add(thread_id)
                                try:
                                    next_probe = ({'ok': True, 'ip': '127.0.0.1'} if is_local_gw
                                                  else await self.exit_router.before_turn(next_exit))
                                finally:
                                    self._probing.discard(thread_id)
                                if not next_probe.get('ok'):
                                    combined_err = (
                                        f"切换账号后所选 AI 出口 [{next_exit}] 当前不可达，防裸连保护已自动拦截本次请求（未泄露宿主机源站 IP）。\n"
                                        f"详情：{next_probe.get('error', '隧道离线')}"
                                    )
                                    return
                                current_exit = next_exit
                                exit_ip = str(next_probe.get('ip') or '')
                            elif is_local_gw:
                                exit_ip = '127.0.0.1'
                        elif pre_res.get('blocked'):
                            all_accounts_exhausted = bool(pre_res.get('all_accounts_exhausted'))
                            combined_err = str(
                                pre_res.get('message')
                                or '当前账号剩余积分低于最低可用积分水线，已发前停机')
                            return
            ticker = asyncio.create_task(heartbeat())

            while True:
                # 每轮先清空核验状态，避免切号成功后残留上一账号的判定。
                verify_blocked = False
                # 每轮都按当前账号重新绑定，确保原生会话目录与出口解析落到实际执行账号。
                with ea.bound(self.db, engine, current_account):
                    acc, rc, stderr_txt = await self._execute_cli_once(
                        acc=acc, progress=progress,
                        thread_id=thread_id,
                        assistant_msg_id=assistant_msg_id,
                        engine=engine,
                        prompt_to_send=(str(current_plan.final_prompt or '') + main_isolation_hint),
                        native_slash=native_slash,
                        workspace_dir=main_workspace_dir,
                        model=model,
                        effort=effort,
                        permission_mode=permission_mode,
                        effective_exit=current_exit,
                        default_subagent=default_subagent, default_subagent_model=default_subagent_model, default_subagent_effort=default_subagent_effort, default_subagent_timeout=default_subagent_timeout, delegate_review_rounds=delegate_review_rounds,
                        default_subagent_account=default_subagent_account,
                        default_subagent_account_locked=default_subagent_account_locked,
                        delegate_max_parallel=delegate_max_parallel, subagent_lock_wait_sec=subagent_lock_wait_sec,
                        subagent_isolation_mode=subagent_isolation_mode,
                        subagent_conflict_policy=subagent_conflict_policy,
                        subagent_account_max_concurrency=subagent_account_max_concurrency,
                        subagent_account_concurrency_floor=subagent_account_concurrency_floor,
                        subagent_step_timeout=subagent_step_timeout, subagent_verify_rounds=subagent_verify_rounds,
                        agy_native_orchestrator=agy_native_orchestrator,
                        account_switches=account_switches,
                        account_usage_segments=account_usage_segments,
                        advisor_enabled=advisor_enabled, advisor_harness=advisor_harness,
                        advisor_gate_limit=advisor_gate_limit, advisor_breaker_pct=advisor_breaker_pct,
                        resume_session_id=current_plan.resume_session_id,
                        exit_ip=exit_ip,
                        attachments=attachments,
                        **({'prior_messages': prior_messages} if engine == cd.BUILTIN_AGENT_ID else {}),
                    )
                self._remember_rule_fingerprint(acc, engine)

                # 用户已中止的本轮不做任何切号或续跑。
                if thread_id in self._cancelled_threads:
                    break
                # 非 ACP 一次性 AGY 路径会把全部终端告警伪装成正常正文，先剥离并转为真实失败。
                if engine == 'agy' and rc == 0 and not native_slash:
                    cleaned_body, err_kind, err_detail = af.strip_agy_terminal_error(acc.content)
                    if err_kind:
                        acc.content = cleaned_body
                        acc.agy_cli_error = True
                        rc = 1
                        if err_kind == 'verification':
                            acc.agy_verification_required = True
                            acc.errors.append('AGY 上游触发 Google 账号二次核验拦截（HTTP 403: Verification Required），已保留本轮进度。')
                        elif err_kind == 'provider_stop':
                            acc.agy_provider_stop = True
                            acc.errors.append(f'上游模型流式输出中断（AGY 内置重试已耗尽），已保留本轮进度：{err_detail[:300] or "（未提供错误详情）"}')
                        else:
                            acc.errors.append(f'AGY 上游请求异常，已保留本轮进度：{err_detail[:400] or "（未提供错误详情）"}')
                # 退出码 0 不代表成功：部分 CLI 会把软 429/额度报错当成普通正文吐出，
                # 这里先识别这种“假成功”，命中后仍按额度耗尽处理；锁定账号不自动切号但要报错。
                soft_quota_checker = getattr(af, 'is_soft_quota_exhausted_content', None)
                soft_quota_detected = bool(
                    rc == 0 and not native_slash
                    and soft_quota_checker is not None and soft_quota_checker(acc.content)
                )
                soft_quota = soft_quota_detected and allow_auto_switch
                if (rc == 0 and not native_slash and not soft_quota_detected and not acc.tool_events
                        and af.is_soft_cli_error_content(acc.content)):
                    rc = 1
                    acc.errors.append(acc.content.strip())
                    acc.content = ''
                if rc == 0 and not soft_quota_detected:
                    break

                # 拼接本轮失败诊断：软额度耗尽时正文本身就是报错，否则取错误栈与 stderr。
                err_blob = (acc.content.strip() if soft_quota_detected
                            else '\n'.join([*acc.errors, stderr_txt]).strip())
                verify_blocked = (engine == 'agy' and af.is_agy_verification_error(
                    err_blob, acc.content,
                    verification_flag=getattr(acc, 'agy_verification_required', False)))
                quota_exhausted = bool(soft_quota_detected or af.is_quota_exhausted_error(
                    err_blob, acc.content, provider_budget_stopped=getattr(acc, 'provider_budget_stopped', False)))
                # 无论是否允许自动切号（手动锁定/显式指定/开关关闭等），
                # 只要命中软 429、额度耗尽或 AGY 核验拦截就先落库冷却，
                # 保证刷新用量面板能看到 429 限流/耗尽标签；是否切号仍由下方分支决定。
                if not native_slash and (soft_quota_detected or quota_exhausted or verify_blocked):
                    try:
                        broadcast_global = getattr(self, 'broadcast_global', None)
                        af.record_cooldown_and_notify(
                            self.db, engine, current_account, model,
                            reset_at=af.parse_reset_timestamp(err_blob),
                            reason=err_blob[:240],
                            broadcaster=broadcast_global if callable(broadcast_global) else None,
                        )
                    except Exception:
                        pass
                # 账号已被手动锁定或本轮显式指定：识别到额度耗尽也不得自动切号，
                # 必须把软 429 正文转成真实失败，并附上可操作的解锁提示。
                if soft_quota_detected and not allow_auto_switch:
                    rc = 1
                    acc.errors.append(err_blob)
                    acc.content = ''
                    if account_locked:
                        quota_lock_hint = '当前账号已手动锁定，未自动切换备用账号；如需自动切号请取消锁定'
                    elif explicit_account:
                        quota_lock_hint = '本轮已显式指定账号，未自动切换备用账号；如需自动切号请取消显式账号'
                    break
                # 软额度耗尽、常规额度耗尽与 AGY 核验拦截走同一条同渠道切号路径。
                if allow_auto_switch and not native_slash and (
                    soft_quota or quota_exhausted or verify_blocked
                ):
                    cand = None
                    switch_budget = af.failover_switch_budget(
                        self.db, engine, current_account, has_model_fallback=bool(model_fallbacks),
                    )
                    if len(account_switches) < switch_budget:
                        cand = await af.select_failover_account(
                            self.db, engine, current_account, model,
                            exclude_accounts=tried_accounts,
                            quota_inspector=self.quota_inspector,
                            allow_live_probe=False,
                        )
                    if not cand:
                        # 核验拦截不是额度耗尽：没有同渠道备用号时保留真实原因，禁止跨渠道。
                        if verify_blocked and not quota_exhausted:
                            verify_no_backup_hint = '（同渠道暂无其他可用备用账号，系统未自动切换其他渠道）'
                            if rc == 0:
                                rc = 1
                            break
                        # WB国际免费模型：本模型账号已全部耗尽/429 时自动降级到同系 -sg 付费模型重试。
                        fallback_model = ''
                        if (allow_auto_switch and not native_slash
                                and (quota_exhausted or soft_quota)
                                and not model_fallbacks):
                            fallback_model = af.workbuddy_intl_fallback_model(
                                self.db, engine, model, account_id=current_account)
                        if fallback_model:
                            prev_model = model
                            prev_label = af.account_label(self.db, engine, current_account)
                            _seal_account_usage_segment(current_account, prev_label)
                            model_fallbacks.append(dict(
                                from_model=prev_model, to_model=fallback_model,
                                account_id=current_account, account_label=prev_label,
                                trigger='quota_exhausted', reason=err_blob[:160],
                                at=time.time(),
                            ))
                            model = fallback_model
                            # 降级到付费 -sg 模型时重新择优可用账号，避免停在免费轮换末尾的低积分/零积分号。
                            best_sg = af.pick_best_eligible_account(
                                self.db, engine, current_account, model,
                            )
                            target_sg_acct = str((best_sg or {}).get('account_id') or '')
                            if target_sg_acct and target_sg_acct != current_account:
                                prev_sg_acct = current_account
                                activated_sg = af.activate_failover_account(
                                    self.db, engine, target_sg_acct,
                                )
                                current_account = target_sg_acct
                                sg_reason = f'降级至 {model} 后切换至积分更优账号'
                                self._notify_account_switched(
                                    engine, activated_sg['group'],
                                    from_account=prev_sg_acct, from_label=prev_label,
                                    to_account=current_account,
                                    to_label=activated_sg['account_label'],
                                    model=model, ui_prefs=activated_sg.get('ui_prefs'),
                                    trigger='runtime', reason=sg_reason,
                                )
                                sg_sw = dict(
                                    from_account=prev_sg_acct, from_label=prev_label,
                                    to_account=current_account,
                                    to_label=activated_sg['account_label'],
                                    model=model, trigger='model_fallback',
                                    reason=sg_reason, at=time.time(),
                                )
                                account_switches.append(sg_sw)
                                sg_wire = {key: value for key, value in sg_sw.items() if key != 'model'}
                                self._broadcast(thread_id, dict(
                                    type='turn_account_switched', thread_id=thread_id,
                                    message_id=assistant_msg_id, engine=engine, model=model,
                                    account_switches=list(account_switches), **sg_wire,
                                ))
                                model_fallbacks[-1]['account_id'] = current_account
                                model_fallbacks[-1]['account_label'] = activated_sg['account_label']
                                with ea.bound(self.db, engine, current_account):
                                    next_exit = gb.effective_exit(self.db, engine, exit_choice)
                                    is_local_gw = gb.local_gateway(self.db, engine)
                                if next_exit != current_exit:
                                    self._probing.add(thread_id)
                                    try:
                                        next_probe = (
                                            {'ok': True, 'ip': '127.0.0.1'} if is_local_gw
                                            else await self.exit_router.before_turn(next_exit)
                                        )
                                    finally:
                                        self._probing.discard(thread_id)
                                    if not next_probe.get('ok'):
                                        combined_err = (
                                            f"切换账号后所选 AI 出口 [{next_exit}] 当前不可达，防裸连保护已自动拦截本次请求（未泄露宿主机源站 IP）。\n"
                                            f"详情：{next_probe.get('error', '隧道离线')}"
                                        )
                                        return
                                    current_exit = next_exit
                                    exit_ip = str(next_probe.get('ip') or '')
                            # 新模型按独立模型桶重新轮换全部国际站账号。
                            tried_accounts = {current_account}
                            useful_content = '' if soft_quota else acc.content
                            if useful_content.strip() or acc.tool_events:
                                base_plan = prepare_turn_context(
                                    prior_messages=prior_messages,
                                    engine_sessions={},
                                    target_engine=engine,
                                    user_prompt=user_text,
                                    workspace_dir=workspace_dir,
                                    force_full_handoff=True,
                                    db=self.db,
                                    thread_id=thread_id,
                                )
                                base_plan.final_prompt = af.build_midturn_continuation_prompt(
                                    base_plan.final_prompt, useful_content, list(acc.tool_events),
                                    from_label=f'{prev_model}（免费）', to_label=fallback_model,
                                )
                                base_plan.resume_session_id = None
                                current_plan = base_plan
                            else:
                                current_plan = prepare_turn_context(
                                    prior_messages=prior_messages,
                                    engine_sessions={},
                                    target_engine=engine,
                                    user_prompt=user_text,
                                    workspace_dir=workspace_dir,
                                    db=self.db,
                                    thread_id=thread_id,
                                )
                            final_prompt = current_plan.final_prompt
                            acc = StreamTurnAccumulator(engine, model=model, turn_start=t0)
                            acc._send_started_mono = send_origin
                            acc.stage_metrics['startup_timings'] = startup_timings
                            try:
                                self.db.update_message(assistant_msg_id, model=model)
                            except Exception:
                                pass
                            self._broadcast(thread_id, dict(
                                type='turn_model_switched', thread_id=thread_id,
                                message_id=assistant_msg_id, engine=engine,
                                from_model=prev_model, to_model=model, model=model,
                                account=current_account, reason=err_blob[:160],
                            ))
                            progress()
                            continue
                        # 进入此分支说明开启自动切号且当前账号耗尽、同渠道已无任何可用备用号，
                        # 包括其余账号早已冷却的情况，因此直接判定全部账号额度耗尽。
                        all_accounts_exhausted = True
                        if soft_quota:
                            # 软额度耗尽没有非零退出码兜底，必须显式改成失败，
                            # 否则这段 429 正文会被当成正常回复，状态伪装成 done。
                            rc = 1
                            acc.errors.append(err_blob)
                            acc.content = ''
                        break
                    prev_account = current_account
                    prev_label = af.account_label(self.db, engine, prev_account)
                    activated = af.activate_failover_account(self.db, engine, cand['account_id'])
                    current_account = cand['account_id']
                    tried_accounts.add(current_account)
                    self._notify_account_switched(
                        engine, activated['group'],
                        from_account=prev_account, from_label=prev_label,
                        to_account=current_account, to_label=activated['account_label'],
                        model=model, ui_prefs=activated.get('ui_prefs'),
                        trigger='runtime', reason=err_blob[:160],
                    )
                    switch_trigger = ('agy_verification_required'
                                      if verify_blocked and not quota_exhausted else 'runtime')
                    sw_item = dict(
                        from_account=prev_account, from_label=prev_label,
                        to_account=current_account, to_label=activated['account_label'],
                        model=model, trigger=switch_trigger, reason=err_blob[:160], at=time.time(),
                    )
                    account_switches.append(sw_item)
                    sw_wire = {key: value for key, value in sw_item.items() if key != 'model'}
                    self._broadcast(thread_id, dict(
                        type='turn_account_switched', thread_id=thread_id,
                        message_id=assistant_msg_id, engine=engine, model=model,
                        account_switches=list(account_switches), **sw_wire,
                    ))
                    with ea.bound(self.db, engine, current_account):
                        next_exit = gb.effective_exit(self.db, engine, exit_choice)
                        # 本机网关判定必须在切换后的账号作用域内完成，避免读到旧账号绑定。
                        is_local_gw = gb.local_gateway(self.db, engine)
                    if next_exit != current_exit:
                        # 新账号沿用的出口若发生变化，必须重新探活，绝不放行裸连。
                        self._probing.add(thread_id)
                        try:
                            next_probe = ({'ok': True, 'ip': '127.0.0.1'} if is_local_gw
                                          else await self.exit_router.before_turn(next_exit))
                        finally:
                            self._probing.discard(thread_id)
                        if not next_probe.get('ok'):
                            combined_err = (
                                f"切换账号后所选 AI 出口 [{next_exit}] 当前不可达，防裸连保护已自动拦截本次请求（未泄露宿主机源站 IP）。\n"
                                f"详情：{next_probe.get('error', '隧道离线')}"
                            )
                            return
                        current_exit = next_exit
                        exit_ip = str(next_probe.get('ip') or '')
                    # 严格保持原模型与原思考深度：旧账号已有进展时携带产出续跑，否则直接复用新账号会话。
                    fresh_thread = self.db.get_thread(thread_id) or {}
                    new_sess = (fresh_thread.get('engine_sessions') or {}).get(ea.scoped(engine, current_account)) or {}
                    # 软额度耗尽时正文就是 429 报错，不能当作已输出正文喂给新账号。
                    useful_content = '' if soft_quota else acc.content
                    if useful_content.strip() or acc.tool_events:
                        base_plan = prepare_turn_context(
                            prior_messages=prior_messages,
                            engine_sessions={},
                            target_engine=engine,
                            user_prompt=user_text,
                            workspace_dir=workspace_dir,
                            force_full_handoff=True,
                            db=self.db,
                            thread_id=thread_id,
                        )
                        base_plan.final_prompt = af.build_midturn_continuation_prompt(
                            base_plan.final_prompt, useful_content, list(acc.tool_events),
                            from_label=prev_label, to_label=activated['account_label'],
                        )
                        base_plan.resume_session_id = None
                        current_plan = base_plan
                    else:
                        # 没有有效产出（或只有软报错正文）时走全新上下文，避免污染新账号。
                        current_plan = prepare_turn_context(
                            prior_messages=prior_messages,
                            engine_sessions={engine: new_sess},
                            target_engine=engine,
                            user_prompt=user_text,
                            workspace_dir=workspace_dir,
                            db=self.db,
                            thread_id=thread_id,
                        )
                    final_prompt = current_plan.final_prompt
                    # 先封账旧账号本段消耗再重置累加器，确保新账号从零记账且旧账号用量保留。
                    _seal_account_usage_segment(prev_account, prev_label)
                    acc = StreamTurnAccumulator(engine, model=model, turn_start=t0)
                    acc._send_started_mono = send_origin
                    acc.stage_metrics['startup_timings'] = startup_timings
                    progress()
                    continue

                # 非额度耗尽错误：保留同账号续跑回退，最多执行一次。
                if (
                    not resume_fallback_used
                    and not getattr(acc, 'agy_verification_required', False)
                    and not getattr(acc, 'provider_budget_stopped', False)
                    and not (getattr(acc, 'gateway_billing', None)
                             and (acc.api_steps or acc.input_tokens or acc.output_tokens or acc.cost_usd))
                    and not native_slash and not self._controls[thread_id].items
                    and current_plan.resume_session_id
                    and not acc.content.strip()
                    and not acc.tool_events
                    and thread_id not in self._cancelled_threads
                ):
                    resume_fallback_used = True
                    fallback_plan = prepare_turn_context(
                        prior_messages=prior_messages,
                        engine_sessions={},
                        target_engine=engine,
                        user_prompt=user_text,
                        workspace_dir=workspace_dir,
                        force_full_handoff=True,
                        db=self.db,
                        thread_id=thread_id,
                    )
                    final_prompt = fallback_plan.final_prompt
                    # 同账号续跑回退重建累加器前同样封账，避免已产生 token 丢失。
                    _seal_account_usage_segment(
                        current_account, af.account_label(self.db, engine, current_account))
                    acc = StreamTurnAccumulator(engine, model=model, turn_start=t0)
                    acc._send_started_mono = send_origin
                    acc.stage_metrics['startup_timings'] = startup_timings
                    with ea.bound(self.db, engine, current_account):
                        acc, rc, stderr_txt = await self._execute_cli_once(
                            acc=acc, progress=progress,
                            thread_id=thread_id,
                            assistant_msg_id=assistant_msg_id,
                            engine=engine,
                            prompt_to_send=(str(fallback_plan.final_prompt or '') + main_isolation_hint),
                            workspace_dir=main_workspace_dir,
                            model=model,
                            effort=effort,
                            permission_mode=permission_mode,
                            effective_exit=current_exit,
                            default_subagent=default_subagent, default_subagent_model=default_subagent_model, default_subagent_effort=default_subagent_effort, default_subagent_timeout=default_subagent_timeout, delegate_review_rounds=delegate_review_rounds,
                            default_subagent_account=default_subagent_account,
                            default_subagent_account_locked=default_subagent_account_locked,
                            delegate_max_parallel=delegate_max_parallel, subagent_lock_wait_sec=subagent_lock_wait_sec,
                            subagent_isolation_mode=subagent_isolation_mode,
                            subagent_conflict_policy=subagent_conflict_policy,
                            subagent_account_max_concurrency=subagent_account_max_concurrency,
                            subagent_account_concurrency_floor=subagent_account_concurrency_floor,
                            subagent_step_timeout=subagent_step_timeout, subagent_verify_rounds=subagent_verify_rounds,
                            agy_native_orchestrator=agy_native_orchestrator,
                            account_switches=account_switches,
                            account_usage_segments=account_usage_segments,
                            advisor_enabled=advisor_enabled, advisor_harness=advisor_harness,
                            advisor_gate_limit=advisor_gate_limit, advisor_breaker_pct=advisor_breaker_pct,
                            resume_session_id=None,
                            exit_ip=exit_ip,
                            attachments=attachments,
                        )
                    self._remember_rule_fingerprint(acc, engine)
                break

            if thread_id in self._cancelled_threads:
                status = 'cancelled'
                return

            combined_err = "\n".join(acc.errors).strip()
            if stderr_txt and (rc != 0 or not acc.content.strip()):
                combined_err = (combined_err + "\n" + stderr_txt).strip()

            low_err = (combined_err + " " + acc.content).lower()
            if (rc != 0
                    and not getattr(acc, 'agy_verification_required', False)
                    and not verify_blocked
                    and any(
                        kw in low_err
                        for kw in ("login", "authenticate", "not logged in", "unauthorized", "api key", "sign in", "auth")
                    )):
                spec = ENGINE_SPECS.get(engine, {})
                combined_err = (
                    f"{spec.get('name', engine)} 尚未完成授权。\n"
                    f"请点击侧栏「CLI 账号授权」或「用量与配额」完成登录/配置密钥。\n"
                    f"原始提示：{combined_err[:500]}"
                )

            if all_accounts_exhausted and combined_err:
                combined_err = (combined_err + '\n（已尝试该渠道全部已登录可用账号，均暂无可用额度；系统未自动切换其他渠道，请手动选择切换其他渠道或模型）').strip()

            # 单账号锁定/显式指定导致的耗尽或核验拦截不是全渠道耗尽，仅追加解锁提示。
            if not quota_lock_hint and not allow_auto_switch and combined_err and (account_locked or explicit_account):
                try:
                    quota_exhausted = af.is_quota_exhausted_error(
                        combined_err, acc.content, provider_budget_stopped=getattr(acc, 'provider_budget_stopped', False))
                except Exception:
                    quota_exhausted = False
                if quota_exhausted or verify_blocked:
                    quota_lock_hint = ('当前账号已手动锁定，未自动切换备用账号；如需自动切号请取消锁定'
                                       if account_locked else
                                       '本轮已显式指定账号，未自动切换备用账号；如需自动切号请取消显式账号')
            if quota_lock_hint:
                combined_err = (combined_err + '\n' + quota_lock_hint).strip()
            if verify_no_backup_hint and verify_no_backup_hint not in combined_err:
                combined_err = (combined_err + '\n' + verify_no_backup_hint).strip()

            status = acc.finish(rc)
            if status == 'error':
                combined_err = "\n".join(acc.errors).strip() or combined_err
            # 错误态会用 acc.errors 覆盖 combined_err，需补回锁定/显式账号的解锁提示。
            if quota_lock_hint and quota_lock_hint not in combined_err:
                combined_err = (combined_err + '\n' + quota_lock_hint).strip()
            if (rc and not getattr(acc, 'agy_cli_error', False)
                    and not getattr(acc, 'agy_provider_stop', False)
                    and not getattr(acc, 'agy_verification_required', False)
                    and not verify_blocked):
                # 上游中断的中文说明本身就是最终错误文案，不再叠加退出码前缀。
                combined_err = f'进程退出码 {rc}：{combined_err}'.rstrip('：')
            if status == "done" and acc.session_id:
                fresh_thread = self.db.get_thread(thread_id)
                if fresh_thread:
                    eng_sessions = dict(fresh_thread.get("engine_sessions") or {})
                    # 原生会话必须绑定到实际执行成功的账号，切号后不能写回旧账号槽位。
                    eng_sessions[ea.scoped(engine, current_account)] = {
                        "session_id": acc.session_id,
                        "synced_msg_id": assistant_msg_id,
                    }
                    self.db.update_thread(thread_id, engine_sessions=eng_sessions)

        except asyncio.CancelledError:
            status = 'cancelled'
        except Exception as exc:
            status, combined_err = 'error', f'执行异常: {exc}'
        finally:
            # 并发主对话隔离副本完工收口：先短锁三方融合与新 AI 裁决，再可靠清理沙箱。
            if main_sandbox is not None:
                try:
                    # 等待基线采集完成，避免融合落盘与基线扫描互相干扰。
                    if baseline_task is not None and not baseline_task.done():
                        try:
                            await asyncio.wait_for(asyncio.shield(baseline_task), timeout=2.0)
                        except Exception:
                            pass
                    main_merge_run_id = f'main_{thread_id}_{assistant_msg_id}'
                    try:
                        from . import subagent_harness as _sh
                        main_merge_result = await _sh.finalize_external_sandbox_merge(
                            self.db,
                            workspace_dir=workspace_dir,
                            sandbox_ctx=main_sandbox,
                            run_id=main_merge_run_id,
                            thread_id=thread_id,
                            message_id=assistant_msg_id,
                            task=str(user_text or ''),
                            policy=main_isolation_policy.get('conflict_policy'),
                            started_at=turn_started_at,
                        )
                    except Exception:
                        logging.getLogger(__name__).exception(
                            '并发主对话隔离副本融合收口失败 thread_id=%s message_id=%s',
                            thread_id, assistant_msg_id)
                        main_merge_result = None
                    if isinstance(main_merge_result, dict):
                        merge_record = main_merge_result.get('record')
                        if isinstance(merge_record, dict) and merge_record:
                            safe_record = _sanitize_merge_record_for_event(merge_record)
                            self._broadcast(thread_id, dict(
                                type='subagent_merge_updated',
                                merge_record=safe_record,
                                merge=safe_record,
                                thread_id=thread_id,
                                message_id=assistant_msg_id,
                                run_id=main_merge_run_id,
                                holder_kind='main_turn'))
                        if main_merge_result.get('status') in ('clean_merged', 'arbiter_merged'):
                            for item in main_merge_result.get('merged_files') or []:
                                path = (str(item.get('path') or '').strip()
                                        if isinstance(item, dict) else str(item or '').strip())
                                if path and path not in main_merged_files:
                                    main_merged_files.append(path)
                finally:
                    # 无论融合成功、失败还是异常，都确保隔离副本被可靠清理。
                    with contextlib.suppress(Exception):
                        await asyncio.to_thread(workspace_isolation.cleanup_sandbox, main_sandbox)
                    main_sandbox = None
            if active_auto_turn is not None and self._active_auto_turns.get(thread_id) is active_auto_turn:
                self._active_auto_turns.pop(thread_id, None)
            self._waiting_lock_threads.pop(thread_id, None)
            if self._controls.get(thread_id) is turn_control:
                self._controls.pop(thread_id, None)
                if turn_control is not None:
                    turn_control.close()
            if self._turn_accs.get(thread_id) is turn_acc:
                self._turn_accs.pop(thread_id, None)
            live_state = self._live_progress.get(thread_id)
            if isinstance(live_state, dict) and live_state.get('message_id') == assistant_msg_id:
                self._live_progress.pop(thread_id, None)
            if ticker is not None:
                ticker.cancel()
            await acc.refresh_agy_checkpoint(force=True)
            if engine == 'agy' and acc.session_id and not acc.native_title_received:
                try:
                    from .thread_titles import read_agy_native_title_from_db
                    account_home = ea.home(engine, current_account, HOME_DIR)
                    raw_title = await asyncio.to_thread(read_agy_native_title_from_db,
                                                        current_account, acc.session_id, account_home)
                    if raw_title:
                        from .thread_titles import apply_native_cli_title
                        apply_native_cli_title(self.db, self, thread_id, raw_title,
                                               engine=engine, user_prompt=user_text)
                except Exception as exc:
                    logging.getLogger(__name__).warning('AGY 原生标题兜底读取失败 thread_id=%s reason=%s',
                                                       thread_id, type(exc).__name__)
            # 子代理遗留提问兜底清理：父轮收尾后，归属运行已终态的未决冒泡提问一并取消。
            try:
                from .subagent_harness import cancel_stale_subagent_questions
                cancel_stale_subagent_questions(thread_id, self.db)
            except Exception:
                pass
            # 线程已不存在时清理托管 Auto 会话白名单，避免已删除会话残留授权。
            try:
                if self.db.get_thread(thread_id) is None:
                    self.clear_thread_permissions(thread_id)
            except Exception:
                pass
            # 终态遥测构建前等待并发基线完成（取消路径不等待），使启动分段耗时完整落入 stage_metrics。
            if baseline_task is not None:
                if status == 'cancelled' or thread_id in self._cancelled_threads:
                    if not baseline_task.done():
                        baseline_task.cancel()
                elif not baseline_task.done():
                    # 基线已与 CLI 启动并发执行；收尾时有限等待其完成，超时不阻塞终态落库。
                    try:
                        await asyncio.wait_for(asyncio.shield(baseline_task), timeout=2.0)
                    except Exception:
                        baseline_task.cancel()
                if turn_baseline is None and baseline_task.done() and not baseline_task.cancelled():
                    try:
                        turn_baseline = baseline_task.result()
                    except Exception:
                        turn_baseline = None
            duration_ms = int((time.perf_counter()-t0)*1000)
            if thread_id in self._cancelled_threads:
                status = 'cancelled'
            current_charge = (status == 'done' or bool(acc.content or acc.thinking or acc.tool_events or acc.api_steps
                                                       or acc.input_tokens or acc.output_tokens or acc.cost_usd))
            charge = current_charge or bool(account_usage_segments)
            effective_model = model or acc.detected_model or acc.model
            metrics = acc.build_telemetry(model=effective_model, user_prompt=user_text if current_charge else '',
                final_prompt=final_prompt if current_charge else '', duration_ms=duration_ms, finished=True,
                terminal_phase=status)
            # 终态顶层与 stage_metrics 均落「历史已封账段 + 当前累加器」之和并保留分段明细。
            _apply_usage_segments(metrics, account_usage_segments)
            if getattr(acc, 'lock_queue', None):
                metrics['lock_queue'] = dict(acc.lock_queue)
            # 收尾指标固化实际执行账号与切号轨迹，刷新历史消息时仍能还原切号提示条。
            metrics['account_id'] = current_account
            metrics['account_label'] = af.account_label(self.db, engine, current_account)
            if account_switches:
                metrics['account_switches'] = list(account_switches)
            if model_fallbacks:
                metrics['model_fallbacks'] = list(model_fallbacks)
            counts = {key: metrics[key] for key in ('input_tokens','output_tokens','cached_tokens','reasoning_tokens','cost_usd')}
            final_status = status
            final_content = acc.content or ('（已手动停止生成）' if final_status == 'cancelled' else '')
            # 终态收口：把已打标的提问前说明按时间序前置合成到正文顶部（含归一化去重），
            # 并写回 acc.content，保证 DB 落库与 turn_done WebSocket 广播内容 100% 一致。
            # 打标在轮次进行中（提问工具注册/提问事件打开）即已完成，先于本次 build_telemetry。
            final_content = acc.compose_final_content(final_content)
            acc._content = final_content
            if final_content:
                # 全路径固化本轮对话图片，工作区相对路径以实际执行目录为基站
                local_media.snapshot_ephemeral_images(final_content, thread_workspace=workspace_dir)
            final_error = combined_err[:2000] if final_status == 'error' else ''
            terminal_message = {
                'id': assistant_msg_id,
                'role': 'assistant',
                'status': final_status,
                'error_text': final_error,
                'content_head': final_content,
                'content_tail': final_content,
                'stored_plans': acc.tool_events,
                'stage_metrics': metrics,
            }
            terminal_thread = dict(self.db.get_thread(thread_id) or {'id': thread_id})
            # 当前轮刚刚落库，派生判定按本轮新鲜终态处理，不受历史更新时间影响。
            terminal_thread['updated_at'] = time.time()
            turn_outcome = inbox_core.effective_turn_outcome(
                terminal_thread, terminal_message, now=terminal_thread['updated_at'])
            try:
                upd_kwargs = dict(
                    content=final_content,
                    thinking=acc.thinking, tool_events=acc.tool_events, exit_ip=exit_ip, status=final_status,
                    error_text=final_error, duration_ms=duration_ms,
                    context_window=acc.context_window, stage_metrics=metrics, **counts
                )
                if (model_fallbacks and model) or (not model and effective_model):
                    upd_kwargs['model'] = model or effective_model
                self.db.update_message(assistant_msg_id, **upd_kwargs)
                # 父轮次进入任意终态后都收口残留子代理，避免已完成消息仍显示运行中。
                reap_fn = getattr(self.db, 'interrupt_message_subagent_runs', None)
                reaped_runs = 0
                reap_err = (
                    '所属对话轮次已结束，未正常收口的子任务已标记为中断'
                    if final_status == 'done'
                    else '父轮次异常结束或已取消，后台子任务已中断'
                )
                running_runs = []
                try:
                    list_running = getattr(self.db, 'list_running_subagent_runs_for_message', None)
                    if callable(list_running):
                        running_runs = list_running(thread_id, assistant_msg_id) or []
                    else:
                        list_runs = getattr(self.db, 'list_subagent_runs_for_message', None)
                        if callable(list_runs):
                            running_runs = [run for run in (list_runs(thread_id, assistant_msg_id) or [])
                                            if run.get('status') == 'running']
                except Exception:
                    # 查询失败不阻碍数据库中断标记与父轮次原有收尾结果。
                    running_runs = []
                if callable(reap_fn):
                    try:
                        reaped_runs = int(reap_fn(thread_id, assistant_msg_id, error_text=reap_err) or 0)
                    except Exception:
                        # 旧版数据库没有该方法或收口失败时，不得掩盖父轮次原有结果。
                        pass
                if reaped_runs > 0:
                    try:
                        runs = self.db.list_subagent_runs_for_message(thread_id, assistant_msg_id)
                        runs = [_slim_subagent_run_for_stream(run, self.db) for run in (runs or [])]
                    except Exception:
                        # 子代理列表读取失败不影响父轮次原有收尾结果。
                        pass
                    else:
                        self._broadcast(thread_id, dict(type='turn_update', thread_id=thread_id,
                                        message_id=assistant_msg_id, subagent_runs=runs))
                if running_runs:
                    try:
                        await _terminate_running_subagents(running_runs, reason=reap_err, grace_seconds=2.0)
                    except Exception:
                        # 进程清理失败不得覆盖主回合已有的终态与返回值。
                        pass
                if acc.context_window and effective_model:
                    self.db.save_reported_window(engine, effective_model, acc.context_window)
                    self.broadcast_global(dict(type='context_windows', context_windows=context_catalog(self.db)))
                run_state = dict(last_status=final_status, last_duration_ms=duration_ms,
                                 unread_done=(2 if turn_outcome['outcome'] in {'failed', 'interrupted'}
                                              and turn_outcome['inbox_kind'] != 'needs_confirm'
                                             else 1 if final_status == 'done' else 0))
                # 只有有效完成的轮次才能刷新完成时间；派生中断或待输入不得覆盖上一条成功记录。
                if turn_outcome['is_effective_done']:
                    run_state['last_done_at'] = time.time()
                self.db.set_thread_run_state(thread_id, **run_state)
            finally:
                self.agy_live_metrics.pop(thread_id, None)
                if self._active_tasks.get(thread_id) is asyncio.current_task():
                    self._active_tasks.pop(thread_id, None)
                    self.bump_thread_state(thread_id)
            # 子代理遗留提问兜底清理：父轮收尾后，归属运行已终态的未决冒泡提问一并取消。
            try:
                from .subagent_harness import cancel_stale_subagent_questions
                cancel_stale_subagent_questions(thread_id, self.db)
            except Exception:
                pass
            # 轮末计算本轮变更文件（含本轮子代理写入清单）并落库；失败不影响既有收尾结果。
            changed_files: list[str] = list(main_merged_files)
            if turn_baseline is not None:
                try:
                    from . import subagent_snapshot as _ss
                    changes = await asyncio.to_thread(_ss.collect_run_changes, workspace_dir, turn_baseline)
                    changed = [str(item) for item in (changes.get('changed_files') or []) if item]
                    for path in main_merged_files:
                        if path and path not in changed:
                            changed.append(path)
                    try:
                        for run in self.db.list_subagent_runs_for_message(thread_id, assistant_msg_id):
                            detail = self.db.get_subagent_run(str(run.get('id') or ''))
                            for path in (detail or {}).get('changed_files') or []:
                                text = str(path or '').strip()
                                if text and text not in changed:
                                    changed.append(text)
                    except Exception:
                        # 子代理清单合并失败不影响主对话侧变更记录落库。
                        pass
                    changed_files = changed
                    self.db.save_thread_turn_changed_files(thread_id, changed)
                except Exception:
                    pass
            # 推送归并状态：同一轮结束只允许一条推送，由 runner 简版或提醒引擎富摘要二选一。
            reminder_service = getattr(self, 'reminder_service', None)
            will_reminder_handle = False
            runner_push_sent = False
            im_callback_handled_now = bool(
                im_direct_callback or (on_turn_finished is not None and suppress_push))
            fresh = self.db.get_thread(thread_id)
            if fresh:
                self.enrich_thread_state(fresh)
                inbox_core.decorate(self.db, [fresh])
                if final_status == 'done' and not fresh.get('pending_question'):
                    followup = self.followup_question_for_thread(fresh)
                    if followup:
                        fresh.update(awaiting_input=True, pending_question=followup,
                                     pending_question_count=len(followup['questions']),
                                     pending_question_mode='followup')
                        self._followup_badges[thread_id] = (followup['message_id'], len(followup['questions']))
                    else:
                        self._followup_badges.pop(thread_id, None)
                final_outcome = inbox_core.effective_turn_outcome(fresh, terminal_message, now=time.time())
                # 结构化兜底提问在运行态收尾后才可提取；若此时才进入待输入，
                # 撤回本轮刚写入的完成时间，保持 last_done_at 只代表有效完成。
                if (final_status == 'done' and turn_outcome['is_effective_done']
                        and not final_outcome['is_effective_done']):
                    previous_done_at = terminal_thread.get('last_done_at') or 0
                    self.db.set_thread_run_state(thread_id, last_done_at=previous_done_at,
                                                 touch_updated_at=False)
                    fresh['last_done_at'] = previous_done_at
                # turn_done 广播携带前置合成后的完整终态正文：后台标签页或待发队列连跑
                # 跳过 selectThread 重拉时，前端也能立即拿到与 DB 落库一致的完整正文。
                self._broadcast(thread_id, dict(type='turn_done', thread_id=thread_id, message_id=assistant_msg_id,
                                                status=final_status, error_text=final_error, content=final_content, thread=fresh))
                global_state = dict(fresh)
                global_state.pop('pending_question', None)
                self.broadcast_global(dict(type='thread_state', thread=global_state, finished_status=final_status))
                # 终态用量已落库后广播，驱动跨端用量面板刷新；无真实用量时不制造噪音。
                if any((acc.input_tokens, acc.cached_tokens, acc.output_tokens,
                        acc.reasoning_tokens, acc.cost_usd)) or account_usage_segments:
                    self._broadcast_usage_updated()
                # 提醒引擎将接管常规完成推送时跳过简版推送，避免同轮双发。
                if (reminder_service is not None and final_status in ('done', 'error')
                        and final_outcome['inbox_kind'] != 'needs_confirm'
                        and not im_callback_handled_now):
                    will_check = getattr(reminder_service, 'will_handle_turn_finished', None)
                    if callable(will_check):
                        try:
                            will_reminder_handle = bool(will_check(thread_id, duration_ms))
                        except Exception:
                            will_reminder_handle = False
                # 消息与会话状态落库后再发推送，异常不得打断标题生成、回调或队列续跑。
                if (not suppress_push and self.push_hub is not None
                        and final_status in ('done', 'error', 'interrupted', 'failed')
                        and not will_reminder_handle):
                    try:
                        if final_outcome['inbox_kind'] == 'needs_confirm':
                            event_type = 'needs_confirm'
                        elif final_outcome['outcome'] in {'failed', 'interrupted'}:
                            event_type = 'error'
                        else:
                            event_type = 'done'
                        title = str(fresh.get('title') or '云端会话')
                        body = ' '.join(str(final_error or fresh.get('inbox_excerpt') or final_content or '').split())[:160]
                        runner_push_sent = bool(self.push_hub.notify_task_event(
                            event_type=event_type,
                            scope='cloud',
                            target_id=thread_id,
                            title=title,
                            body=body,
                            status=final_status,
                            duration_ms=duration_ms,
                            message_id=assistant_msg_id,
                            dedup_token=f'msg:{assistant_msg_id}:{final_status}',
                        ))
                    except Exception:
                        logging.exception("云端会话推送异常 (thread_id=%s, message_id=%s)", thread_id, assistant_msg_id)
                if final_status == 'done':
                    try:
                        schedule_auto_title(self.db, self.exit_router, self, thread_id)
                    except Exception:
                        # 标题任务独立于回复收尾和队列续跑。
                        pass
                if final_status in ('done', 'error') and callable(self.on_turn_done_hook):
                    try:
                        hook = self.on_turn_done_hook
                        supports_account = False
                        try:
                            params = list(inspect.signature(hook).parameters.values())
                            positional = [p for p in params if p.kind in (
                                inspect.Parameter.POSITIONAL_ONLY,
                                inspect.Parameter.POSITIONAL_OR_KEYWORD)]
                            supports_account = len(positional) >= 3 or any(
                                p.kind is inspect.Parameter.VAR_POSITIONAL for p in params)
                        except (TypeError, ValueError):
                            supports_account = False
                        if supports_account:
                            hook(engine, effective_model or model, current_account)
                        else:
                            hook(engine, effective_model or model)
                    except Exception:
                        # 配额预刷只做后台优化，不能打断本轮收尾或队列续跑。
                        pass
            # 长任务提醒引擎终态回调：『跑完推我』与长任务完工摘要走独立 remind: 命名空间。
            # IM 已直接回传正文或 runner 已发简版推送时消费提醒标记但不发送第二条摘要。
            im_callback_handled = bool(im_callback_handled_now or runner_push_sent)
            # 任何异常都只记日志，绝不影响结束回调、队列续跑或本轮收尾清理。
            if reminder_service is not None:
                try:
                    reminder_payload = {
                        'thread_id': thread_id,
                        'message_id': assistant_msg_id,
                        'status': final_status,
                        'duration_ms': duration_ms,
                        'content': final_content,
                        'error_text': final_error,
                        'changed_files': list(changed_files),
                    }
                    # runner 跳过简版推送时复用同一 msg: 去重令牌，确保全链路只发一条。
                    if will_reminder_handle and not runner_push_sent:
                        reminder_payload['unified_dedup_token'] = f'msg:{assistant_msg_id}:{final_status}'
                    reminder_fn = reminder_service.on_turn_finished
                    reminder_kwargs = {}
                    if im_callback_handled:
                        try:
                            parameters = inspect.signature(reminder_fn).parameters
                            supports_kwargs = any(param.kind == inspect.Parameter.VAR_KEYWORD
                                                  for param in parameters.values())
                            supports_flag = 'already_notified_im' in parameters or supports_kwargs
                        except (TypeError, ValueError):
                            supports_flag = False
                        if supports_flag:
                            reminder_kwargs['already_notified_im'] = True
                    reminder_fn(reminder_payload, **reminder_kwargs)
                except Exception:
                    logging.exception("长任务提醒终态回调异常 (thread_id=%s, message_id=%s)", thread_id, assistant_msg_id)
            # 跨会话接力引擎上游结束回调：登记终态并原子推进盯守本会话的接力规则。
            # 任何异常都只记日志，绝不影响结束回调、队列续跑或本轮收尾清理。
            # 中间轮结束但仍有未暂停的排队消息时，整段队列尚未结束，不能登记接力完成。
            queue_will_continue = (final_status == 'done' and bool(self._queued_turns.get(thread_id))
                                    and not bool(self._queue_paused.get(thread_id)))
            if self.relay_service is not None and not queue_will_continue:
                try:
                    # 最后一棒收尾先释放本会话活跃租约，避免原子抢锁把自身误判为运行中而静默返回。
                    # 保留外层 done_callback 兜底；兼容未实现 delete_run_lease 的测试替身。
                    self._release_idle_lease(thread_id)
                except Exception:
                    logging.exception("接力前释放空闲运行租约异常 (thread_id=%s)", thread_id)
                try:
                    # 看门狗、失败/未完成计划等派生中断统一接力为 interrupted；
                    # 普通会话的持久化 last_status 与消息状态仍保持 final_status。
                    relay_status = ('interrupted' if turn_outcome['outcome'] == 'interrupted'
                                    else final_status)
                    await self.relay_service.handle_upstream_finished(thread_id, relay_status)
                except Exception:
                    logging.exception("接力上游结束回调异常 (thread_id=%s, status=%s)", thread_id, final_status)
            # 在消息与会话状态均已写入 SQLite 后，安全调用结束回调（兼容同步函数与协程）
            if on_turn_finished is not None:
                try:
                    cb_res = on_turn_finished({
                        "thread_id": thread_id,
                        "message_id": assistant_msg_id,
                        "status": final_status,
                        "content": final_content,
                        "error_text": final_error,
                    })
                    if asyncio.iscoroutine(cb_res):
                        await cb_res
                except Exception:
                    logging.exception("执行轮次结束回调异常 (thread_id=%s, message_id=%s)", thread_id, assistant_msg_id)
            # 通用回合后自动压缩：非 AGY 引擎正常结束且末步上下文达阈值时后台压缩，
            # 同步占住压缩位可阻止排队消息在压缩前抢跑；必须在队列续跑检查之前调度。
            if final_status == 'done':
                try:
                    if self._should_schedule_threshold_auto_compact(
                            thread_id, engine, acc, terminal_message,
                            effective_model or acc.detected_model or acc.model or model):
                        self._schedule_threshold_auto_compact(thread_id, engine)
                except Exception:
                    logging.exception('回合结束自动压缩阈值检查异常 (thread_id=%s)', thread_id)
            if thread_id not in self._suppress_auto_dequeue and not self.is_running(thread_id) and self._queued_turns.get(thread_id):
                if status == 'done':
                    await self._start_next_queued(thread_id)
                else:
                    self._queue_paused[thread_id] = True
                    self._broadcast_queue(thread_id)
        # 收尾完成后再压缩本次恢复的旧会话，避免下一轮继续带着失败的巨型上下文。
        if (final_status == 'error' and getattr(acc, 'agy_provider_stop', False)
                and plan.resume_session_id and thread_id not in self._cancelled_threads):
            self._schedule_provider_stop_compact(thread_id, engine)

    def _should_schedule_threshold_auto_compact(self, thread_id: str, engine: str, acc,
                                                terminal_message=None, model: str = '') -> bool:
        """判断本轮正常结束后是否达到通用自动压缩阈值。"""
        if str(engine) == 'agy' or thread_id in self._cancelled_threads:
            return False
        if getattr(acc, 'compact_phase', ''):
            return False
        pct = get_auto_compact_threshold_pct(self.db)
        if pct <= 0:
            return False
        context_tokens = _extract_turn_context_tokens(terminal_message, acc)
        model_name = str(model or getattr(acc, 'detected_model', '') or getattr(acc, 'model', '') or '')
        window = resolve_model_window_tokens(self.db, engine, model_name)
        limit = compute_auto_compact_token_limit(window, pct)
        return limit > 0 and context_tokens >= limit

    def _schedule_threshold_auto_compact(self, thread_id: str, engine: str) -> None:
        """达阈值后同步占住压缩位，后台执行压缩并在完成后接续未暂停队列。"""
        self._compacting.add(thread_id)
        task = asyncio.create_task(self._compact_after_threshold(thread_id, engine))
        self._auto_compact_tasks[thread_id] = task

        def forget(done, tid=thread_id):
            if self._auto_compact_tasks.get(tid) is done:
                self._auto_compact_tasks.pop(tid, None)

        task.add_done_callback(forget)

    async def _compact_after_threshold(self, thread_id: str, engine: str) -> None:
        """执行通用回合后自动压缩，保留原生 engine_session 并在收尾续跑队列。"""
        # compact 入口要求线程空闲，撤掉占位后立即进入（中间不 await），由它随即重新占位。
        self._compacting.discard(thread_id)
        try:
            try:
                await slash_commands.compact(self.db, self, thread_id, {'engine': engine})
            except Exception:
                logging.exception('回合结束达到自动压缩阈值后压缩失败 (thread_id=%s)', thread_id)
        finally:
            self._compacting.discard(thread_id)
            if (not self.is_running(thread_id) and self._queued_turns.get(thread_id)
                    and not self._queue_paused.get(thread_id)
                    and thread_id not in self._suppress_auto_dequeue):
                try:
                    await self._start_next_queued(thread_id)
                except Exception:
                    logging.exception('回合结束自动压缩后接续队列失败 (thread_id=%s)', thread_id)

    def _schedule_provider_stop_compact(self, thread_id: str, engine: str) -> None:
        # 先同步占住压缩位：下一次用户消息到达时 is_running 已为真，不会抢跑 resume 同一原生会话。
        self._compacting.add(thread_id)
        task = asyncio.create_task(self._compact_after_provider_stop(thread_id, engine))
        self._auto_compact_tasks[thread_id] = task

        def forget(done, tid=thread_id):
            if self._auto_compact_tasks.get(tid) is done:
                self._auto_compact_tasks.pop(tid, None)

        task.add_done_callback(forget)

    async def _compact_after_provider_stop(self, thread_id: str, engine: str) -> None:
        # compact 入口要求线程空闲，撤掉占位后立刻进入（中间不 await），由它随即重新占位。
        self._compacting.discard(thread_id)
        try:
            try:
                result = await slash_commands.compact(self.db, self, thread_id, {'engine': engine})
            except Exception:
                logging.exception('AGY 上游中断后自动压缩失败 (thread_id=%s)', thread_id)
                result = None
            if (result or {}).get('mode') != 'native':
                self._unbind_engine_session(thread_id, engine)
        except Exception:
            logging.exception('AGY 上游中断后解绑会话失败 (thread_id=%s)', thread_id)
        finally:
            self._compacting.discard(thread_id)
            # 压缩期间新消息只入队不启动；未暂停的队列在此接续，报错当时已暂停的保持暂停。
            if (not self.is_running(thread_id) and self._queued_turns.get(thread_id)
                    and not self._queue_paused.get(thread_id)):
                try:
                    await self._start_next_queued(thread_id)
                except Exception:
                    logging.exception('AGY 上游中断后接续队列失败 (thread_id=%s)', thread_id)

    def _unbind_engine_session(self, thread_id: str, engine: str) -> None:
        thread = self.db.get_thread(thread_id)
        if not thread:
            return
        sessions = dict(thread.get('engine_sessions') or {})
        if sessions.pop(ea.scoped(engine, ea.active(self.db, engine)), None) is None:
            return
        self.db.update_thread(thread_id, engine_sessions=sessions)
        fresh = self.db.get_thread(thread_id)
        if fresh:
            self.broadcast_global(dict(type='thread_state', thread=self.enrich_thread_state(fresh)))

    async def _start_next_queued(self, thread_id: str) -> bool:
        items = self._queued_turns.get(thread_id)
        if not items:
            return False
        item = items.pop(0)
        if not items:
            self._queued_turns.pop(thread_id, None)
        self._broadcast_queue(thread_id, release_lease=False)
        try:
            result = await self._launch_queued_turn(thread_id, item)
        except Exception as exc:
            self._broadcast(thread_id, dict(type='error', thread_id=thread_id, message=f'队列启动失败：{exc}'))
            return False
        self._broadcast(thread_id, dict(type='queued_turn_started', thread_id=thread_id, thread=result['thread'],
                                        user_message=result['user_message'], assistant_message=result['assistant_message'],
                                        queued_turns=self.list_queued_turns(thread_id)))
        return True

    def get_discovered_auth_map(self) -> dict[str, Any]:
        """返回外部 CLI 登录态探活缓存副本，供 HTTP 路由复用到发现列表。"""
        return {key: dict(value) if isinstance(value, dict) else value
                for key, value in self._discovered_auth_map.items()}

    def _enabled_discovered_cli_rows(self) -> list[dict[str, Any]]:
        """读取已安装且已启用的外部 CLI 行，不额外触发登录态探测。"""
        try:
            result = cd.scan_discovered_clis(self.db)
        except Exception:
            result = {}
        rows: list[dict[str, Any]] = []
        for row in list(result.get('items') or []) + list(result.get('custom_clis') or []):
            if not isinstance(row, dict):
                continue
            if row.get('tier') == 'core' or not row.get('installed') or not row.get('enabled'):
                continue
            if not str(row.get('id') or '').strip():
                continue
            rows.append(row)
        if rows:
            return rows
        # 兼容仅提供已启用列表的发现实现/测试替身。
        try:
            enabled_rows = cd.get_enabled_discovered_engines(self.db)
        except Exception:
            return rows
        for row in enabled_rows or []:
            if not isinstance(row, dict):
                continue
            cli_id = str(row.get('id') or str(row.get('engine_id') or '').split(':', 1)[-1]).strip()
            if not cli_id:
                continue
            rows.append(dict(row, id=cli_id, installed=True, enabled=True))
        return rows

    async def _probe_discovered_cli_auth_row(self, row: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        """按当前活跃账号的隔离环境探测单个外部 CLI 登录态，异常降级不阻塞启动。"""
        cli_id = str(row.get('id') or '').strip()
        engine = f'ext:{cli_id}'
        try:
            account = ea.active(self.db, engine)
        except Exception:
            account = ea.DEFAULT
        try:
            env, _ = get_runner_user_env()
            env = ea.environment(env, engine, account)
            result = await asyncio.to_thread(
                cd.inspect_discovered_cli_auth, row, env, env.get('HOME'), 3.0,
            )
            if not isinstance(result, dict):
                result = {}
            return engine, {
                'logged_in': bool(result.get('logged_in')),
                'auth_detail': str(result.get('auth_detail') or ''),
                'account': account,
            }
        except Exception as exc:
            logging.debug('外部 CLI 登录态探测降级 (%s): %s', engine, exc)
            return engine, {
                'logged_in': False,
                'auth_detail': f'登录状态检测异常：{exc}',
                'account': account,
            }

    async def _refresh_discovered_cli_auth(self, *, force: bool = False,
                                           engine: str = '') -> dict[str, Any]:
        """刷新已安装且已启用外部 CLI 的登录态探活缓存，异常时保留降级结果。"""
        now = time.time()
        if not force and self._discovered_auth_map and now - self._discovered_auth_updated_at < 15.0:
            return self.get_discovered_auth_map()
        rows = self._enabled_discovered_cli_rows()
        target = str(engine or '').strip()
        if target:
            rows = [row for row in rows if f"ext:{row.get('id')}" == target]
        if not rows:
            if target:
                self._discovered_auth_map.pop(target, None)
            else:
                self._discovered_auth_map.clear()
            self._discovered_auth_updated_at = now
            return self.get_discovered_auth_map()
        try:
            probed = await asyncio.gather(*(self._probe_discovered_cli_auth_row(row) for row in rows))
        except Exception as exc:
            # 单条探测已内部捕获，这里仅防御未知异常并保留旧缓存。
            logging.debug('外部 CLI 登录态批量探测异常: %s', exc)
            probed = []
        if target:
            self._discovered_auth_map.pop(target, None)
        else:
            active_ids = {f"ext:{row.get('id')}" for row in rows}
            for key in list(self._discovered_auth_map):
                if key not in active_ids:
                    self._discovered_auth_map.pop(key, None)
        for eid, value in probed:
            self._discovered_auth_map[eid] = value
        self._discovered_auth_updated_at = time.time()
        return self.get_discovered_auth_map()

    async def refresh_discovered_cli_auth(self, engine: str = '') -> dict[str, Any]:
        """供 HTTP 路由在外部 CLI 账号变更后主动刷新对应登录态缓存。"""
        return await self._refresh_discovered_cli_auth(force=True, engine=engine)

    @ea.pinned
    async def inspect_engines_status(self, force: bool = False) -> list[dict[str, Any]]:
        if force:
            base_env, _ = get_runner_user_env()
            cli_platform.refresh_engine_binaries(ENGINE_SPECS, env=base_env)
        # 强刷直接刷新；普通读取仅在缓存为空或过期时探活，避免阻塞启动。
        await self._refresh_discovered_cli_auth(force=bool(force))
        def initial():
            engines: list[dict[str, Any]] = []
            for key, spec in ENGINE_SPECS.items():
                home = ea.home(key, ea.active(self.db, key), ea._default_home(key))
                installed = Path(spec['binary']).is_file()
                wb_site_models: dict[str, list[dict[str, Any]]] | None = None
                if is_workbuddy_engine(key):
                    wb_site = workbuddy_engine_site(key) or 'China'
                    wb_site_models = _workbuddy_site_models_map(self.db, spec)
                    initial_models = wb_site_models.get(wb_site) or wb.catalog(home, spec['binary'], '', site=wb_site)
                elif key == 'droid':
                    initial_models = list(self.db.get_setting('droid_last_discovered_models') or spec['preset_models'])
                elif key == 'pi':
                    pi_cached = self.db.get_setting(ea.scoped('pi_last_discovered_models', ea.active(self.db, 'pi')), []) or []
                    initial_models = _enrich_pi_models(gb.merge_discovered_models(list(spec['preset_models']), pi_cached))
                elif key == 'codex':
                    codex_cached = self.db.get_setting(ea.scoped('codex_last_discovered_models', ea.active(self.db, 'codex')), []) or []
                    initial_models = gb.merge_discovered_models(list(spec['preset_models']), codex_cached) if codex_cached else spec['preset_models']
                elif key == 'agy':
                    agy_cached = self.db.get_setting(ea.scoped('agy_last_discovered_models', ea.active(self.db, 'agy')), []) or []
                    if agy_cached:
                        defaults = [m for m in spec['preset_models'] if not m.get('id')]
                        seen_ids = {m['id'] for m in defaults}
                        initial_models = list(defaults)
                        for m in agy_cached:
                            if isinstance(m, dict) and m.get('id') and m['id'] not in seen_ids:
                                initial_models.append(m)
                                seen_ids.add(m['id'])
                    else:
                        initial_models = spec['preset_models']
                else:
                    initial_models = spec['preset_models']
                item = dict(
                    spec,
                    preset_models=initial_models,
                    installed=installed,
                    logged_in=has_local_auth(home, key) if installed else False,
                    auth_detail='等待后台刷新' if installed else '本机未安装',
                )
                if is_workbuddy_engine(key):
                    wb_site = workbuddy_engine_site(key) or 'China'
                    item['site'] = wb_site
                    item['active_site'] = wb_site
                    item['site_models'] = wb_site_models or _workbuddy_site_models_map(self.db, spec)
                engines.append(item)
            return engines
        engines = await ea.snapshot(self, 'snapshot', 'engines', 15).get(initial, self._refresh_engines, force)
        return [dict(spec, **gb.engine_status(self.db, spec['id'])) for spec in engines]

    async def _refresh_engines(self):
        base_env, preexec = get_runner_user_env()
        cli_platform.refresh_engine_binaries(ENGINE_SPECS, env=base_env)
        # 内置引擎快照刷新时同步刷新外部 CLI 登录态缓存，单条异常降级不阻塞启动。
        await self._refresh_discovered_cli_auth(force=False)
        accounts = {e: ea.active(self.db, e) for e in ENGINE_SPECS}
        homes = {e: ea.home(e, accounts[e], ea._default_home(e) if e == 'droid' else base_env['HOME']) for e in ENGINE_SPECS}

        def _probe_exit_id(engine_id: str) -> str:
            """渠道出口优先；所有原生引擎均复用当前账号固定出口。"""
            if gb.binding(self.db, engine_id):
                return gb.effective_exit(self.db, engine_id)
            acct_exit = ea.account_exit_id(self.db, engine_id, accounts.get(engine_id, ''))
            return acct_exit or ENGINE_SPECS[engine_id]['default_exit']

        async def _run_short(cmd: list[str], exit_id: str, timeout: float = 4.5, engine: str = '') -> tuple[int, str]:
            engine = engine or next(e for e, spec in ENGINE_SPECS.items() if spec['binary'] == cmd[0])
            if gb.binding(self.db, engine):
                return 0, ''
            if not Path(cmd[0]).is_file():
                return 127, ''
            probe_env = ea.environment(dict(base_env), engine, accounts[engine])
            probe_env['HOME'] = str(homes[engine])
            env = self.exit_router.build_cli_env(probe_env, _probe_exit_id(engine), pty_mode=False)
            try:
                proc = await asyncio.create_subprocess_exec(
                    *cli_platform.prepare_subprocess_command(cmd, env=env),
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE if engine in ('agy', 'pi') else asyncio.subprocess.STDOUT,
                    env=env,
                    **({} if cli_platform.is_windows_platform() else {'preexec_fn': preexec}),
                    **cli_platform.subprocess_kwargs(),
                )
                try:
                    out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
                except (asyncio.TimeoutError, asyncio.CancelledError):
                    # get_runner_user_env starts each CLI in its own process group.
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    except AttributeError:
                        proc.kill()
                    await proc.wait()
                    raise
                if err and proc.returncode:
                    out += b"\n" + err
                return int(proc.returncode or 0), strip_ansi(out.decode("utf-8", errors="replace")).strip()
            except asyncio.TimeoutError:
                return 1, f"探测超时（{timeout:g} 秒）"
            except Exception as exc:
                return 1, str(exc)

        (codex_rc, codex_out), (claude_rc, claude_out), (agy_rc, agy_models_out), (wb_rc, wb_help), (wb_intl_rc, wb_intl_help), (droid_rc, droid_help) = await asyncio.gather(
            _run_short([ENGINE_SPECS["codex"]["binary"], "login", "status"], _probe_exit_id('codex'), engine='codex'),
            _run_short([ENGINE_SPECS["claude"]["binary"], "auth", "status"], _probe_exit_id('claude'), engine='claude'),
            _run_short([ENGINE_SPECS["agy"]["binary"], "models"], _probe_exit_id('agy'), timeout=20.0, engine='agy'),
            _run_short([ENGINE_SPECS["workbuddy"]["binary"], "--help"], _probe_exit_id('workbuddy'), timeout=8.0, engine='workbuddy'),
            _run_short([ENGINE_SPECS["workbuddy_intl"]["binary"], "--help"], _probe_exit_id('workbuddy_intl'), timeout=8.0, engine='workbuddy_intl'),
            _run_short([ENGINE_SPECS["droid"]["binary"], "exec", "--help"], _probe_exit_id('droid'), timeout=8.0, engine='droid'),
        )

        codex_auth_file = homes["codex"] / ".codex" / "auth.json"
        codex_logged_in = (
            codex_rc == 0
            and "not logged in" not in codex_out.lower()
            and ("logged in" in codex_out.lower() or codex_auth_file.exists())
        )

        claude_logged_in = False
        claude_detail = claude_out[:160]
        try:
            cj = json.loads(claude_out)
            if isinstance(cj, dict):
                claude_logged_in = bool(cj.get("loggedIn") or cj.get("authenticated"))
                claude_detail = str(cj.get("email") or cj.get("authMethod") or claude_detail)
        except Exception:
            low_c = claude_out.lower()
            claude_logged_in = claude_rc == 0 and "not logged" not in low_c and "logged in" in low_c

        agy_logged_in = False
        agy_detail = "未检测到登录凭据"
        agy_models_extra: list[dict[str, str]] = []
        if agy_rc == 0:
            for line in agy_models_out.splitlines():
                # `agy models` writes ID<TAB>display name to stdout.
                model_id, sep, label = line.strip().partition("\t")
                if re.fullmatch(r"[a-z0-9][a-z0-9._-]*", model_id) and (sep or "-" in model_id):
                    agy_models_extra.append({"id": model_id, "label": label.strip() or model_id})

        cache_key = ea.scoped("agy_last_discovered_models", ea.active(self.db, "agy"))
        if agy_models_extra:
            agy_logged_in = True
            agy_detail = "AGY 已授权就绪"
            if agy_models_extra != self.db.get_setting(cache_key):
                self.db.set_setting(cache_key, agy_models_extra)
        else:
            # Cached model names are for selection only, not evidence of login.
            agy_models_extra = self.db.get_setting(cache_key, [])
            if has_local_auth(homes['agy'], 'agy'):
                agy_logged_in = True
                agy_detail = "检测到本地凭据缓存"
            elif agy_models_out:
                agy_detail = agy_models_out.splitlines()[0][:120]

            if agy_models_extra:
                agy_detail += "；模型列表使用上次成功探测的缓存"

        kimi_auth = inspect_kimi_local_auth(homes["kimi"], self.db)
        glm_cfg = get_glm_config(self.db, include_secret=False)
        wb_auth = inspect_workbuddy_local_auth(homes["workbuddy"])
        wb_intl_auth = inspect_workbuddy_local_auth(homes["workbuddy_intl"])
        # 双站帮助文本严格隔离：按站点归属分别采纳，绝不跨站回退。
        wb_cn_help = (
            wb_help
            if (wb_rc == 0 and str(wb_auth.get("site") or "China") != "International")
            else ""
        )
        wb_intl_help_text = (
            wb_intl_help
            if (
                wb_intl_rc == 0
                and bool(wb_intl_auth.get("logged_in"))
                and str(wb_intl_auth.get("site") or "") == "International"
            )
            else ""
        )
        wb_help_by_site = {"China": wb_cn_help, "International": wb_intl_help_text}

        results: list[dict[str, Any]] = []
        for eid, spec in ENGINE_SPECS.items():
            wb_active_site = ""
            wb_site_models: dict[str, list[dict[str, Any]]] = {}
            models = list(spec["preset_models"])
            efforts = spec.get("efforts")
            if eid == "agy":
                # 上游模型列表优先：探测成功或有上次缓存时，只保留默认项与上游模型，
                # 不再混入可能过期的硬编码预设；两者都为空才回退静态预设。
                if agy_models_extra:
                    defaults = [m for m in spec["preset_models"] if not m.get("id")]
                    seen = {m["id"] for m in defaults}
                    models = list(defaults)
                    for m in agy_models_extra:
                        if m["id"] not in seen:
                            models.append(m)
                            seen.add(m["id"])
                # 上游 ACP 回传过 thought_level 时，以其可选值为准，避免展示不支持的档位。
                upstream_efforts = agy_upstream_efforts()
                if upstream_efforts:
                    efforts = ["", *upstream_efforts]

            installed = Path(spec["binary"]).is_file()
            if bound_status := gb.engine_status(self.db, eid):
                logged, detail = True, bound_status['auth_detail']
                models = bound_status['preset_models']
            elif not installed:
                logged, detail = False, "本机未安装"
            elif eid == "codex":
                logged, detail = codex_logged_in, (codex_out.splitlines()[0][:120] if codex_out else "")
                cache_key = ea.scoped('codex_last_discovered_models', accounts['codex'])
                cached = self.db.get_setting(cache_key, []) or []
                discovered = []
                if logged:
                    probe_env = ea.environment(dict(base_env), 'codex', accounts['codex'])
                    probe_env['HOME'] = str(homes['codex'])
                    env_codex = self.exit_router.build_cli_env(probe_env, _probe_exit_id('codex'), pty_mode=False)
                    discovered = await discover_codex_models(
                        spec['binary'], env_codex, preexec, str(homes['codex']), timeout=5.0,
                    )
                    if discovered and discovered != cached:
                        self.db.set_setting(cache_key, discovered)
                if discovered or cached:
                    models = gb.merge_discovered_models(models, discovered or cached)
            elif eid == "claude":
                logged, detail = claude_logged_in, claude_detail
            elif eid == 'droid':
                logged = has_local_auth(homes[eid], eid)
                detail = '检测到 Factory 凭据' if logged else '未检测到 Factory 凭据'
                discovered = parse_droid_models(droid_help) if droid_rc == 0 else []
                cache_key = 'droid_last_discovered_models'
                if discovered:
                    models = discovered
                    if self.db.get_setting(cache_key) != models:
                        self.db.set_setting(cache_key, models)
                else:
                    cached = self.db.get_setting(cache_key)
                    models = cached or models
                    detail += '；模型目录未读到，使用上次缓存' if cached else '；模型目录未读到，使用 CLI 默认模型'
            elif eid == "kimi":
                logged, detail = bool(kimi_auth["logged_in"]), str(kimi_auth["detail"])
            elif eid == "glm":
                logged = bool(glm_cfg["has_key"])
                detail = (
                    f"已配置智谱 {'国际站 Z.ai' if glm_cfg['site'] == 'intl' else '国内站'} Key ({glm_cfg['masked_key']})"
                    if logged
                    else "待配置智谱 Coding Plan API Key"
                )
            elif eid == "pi":
                state = embedded_engines.status(eid, homes[eid])
                logged, detail = state['logged_in'], state['note']
                cache_key = ea.scoped(f'{eid}_last_discovered_models', accounts[eid])
                cached = self.db.get_setting(cache_key, [])
                discovered = []
                if logged and state['installed']:
                    rc, output = await _run_short(
                        [spec['binary'], '--list-models'], _probe_exit_id(eid), 8.0)
                    if rc == 0:
                        discovered = embedded_engines.parse_pi_models(output)
                    if discovered and discovered != cached:
                        self.db.set_setting(cache_key, discovered)
                    if not discovered and not cached:
                        detail += '；未读到模型列表，使用原生默认模型'
                if cached and not discovered:
                    detail += '；模型列表使用上次缓存'
                models = gb.merge_discovered_models(models, discovered or cached or [])
                models = _enrich_pi_models(models)
            elif eid == "deepseek":
                # dsh 官方状态探测：安装态已由外部判定，此处只取凭据配置态。
                try:
                    from . import dsh_acp_server
                    dsh_state = dsh_acp_server.dsh_status(homes[eid], binary=spec["binary"])
                    logged = bool(dsh_state.get("logged_in"))
                    detail = str(dsh_state.get("detail") or dsh_state.get("note") or "").strip() or (
                        "DeepSeek API Key 已配置" if logged else "尚未配置 DeepSeek API Key")
                except Exception:
                    # 状态模块异常不应拖垮其它引擎刷新，退回本地凭据文件探测。
                    logged = has_local_auth(homes[eid], eid)
                    detail = "DeepSeek API Key 已配置" if logged else "尚未配置 DeepSeek API Key"
            elif is_workbuddy_engine(eid):
                wb_site = workbuddy_engine_site(eid) or "China"
                wb_site_models = _workbuddy_site_models_map(
                    self.db, spec, help_by_site=wb_help_by_site)
                wb_active_site = wb_site
                models = (wb_site_models.get(wb_site)
                          or wb.catalog(homes[eid], spec["binary"], wb_help_by_site.get(wb_site, ""), site=wb_site))
                cur_auth = wb_intl_auth if eid == "workbuddy_intl" else wb_auth
                auth_site_matches = (
                    (str(cur_auth.get("site") or "") == "International")
                    if eid == "workbuddy_intl"
                    else (str(cur_auth.get("site") or "China") != "International")
                )
                logged = bool(cur_auth.get("logged_in")) and auth_site_matches
                detail = str(cur_auth.get("detail") or "") if logged else (
                    "尚未登录 WorkBuddy 国际站" if eid == "workbuddy_intl" else "尚未登录 WorkBuddy 中国站"
                )
            else:
                logged, detail = agy_logged_in, agy_detail

            results.append(
                {
                    **spec,
                    "preset_models": models,
                    "efforts": efforts,
                    **({"native_preset_models": bound_status["native_preset_models"]} if bound_status else {}),
                    "installed": installed,
                    "logged_in": logged,
                    "auth_detail": detail,
                    **(
                        {"site": wb_active_site,
                         "active_site": wb_active_site,
                         "site_models": wb_site_models}
                        if is_workbuddy_engine(eid) else {}
                    ),
                }
            )

        return results
