from __future__ import annotations

import asyncio
import codecs
import copy
import hashlib
import hmac
import inspect
import json
import logging
import math
import mimetypes
import os
import re
import secrets
import shutil
import stat
from collections import OrderedDict
from contextlib import closing, suppress
from datetime import datetime, timedelta, timezone

from . import attachments
from .attachments import (
    cleanup_staged_uploads,
    read_attachment_request,
    save_attachments,
    touch_attachment_path,
    upload_path,
)
from . import thread_history, inbox_core, interactive_questions
from . import host_metrics, subagent_questions
from . import client_releases as cr
from . import hub_updates as hu
from . import push_routes as pr
from . import im_routes as imr
from .reminder_routes import register_reminder_routes
from .relay_routes import register_relay_routes
# 副屏只读监工薄接入：模块完全独立（见 monitor_routes.py），此处仅装配守卫与路由注册器。
from .monitor_routes import monitor_readonly_guard_response, register_monitor_routes
# AGY 会话写入口复用：占位模型识别与思考档位后缀判定（与接力回退共用同一份实现）。
from .agy_quota_probe import agy_model_has_thought_suffix, is_placeholder_agy_model
# W2-D：Agent OS 五大后端模块薄装配所需的类型与集中路由注册器
from .agent_os_routes import register_agent_os_routes
from .action_gate import ActionGateManager
from .connector_vault import ConnectorVault
from .event_connectors import EventTriggerManager
from .spaces_core import SpacesManager
from . import cli_discovery as cd, hub_extensions_routes as her
from . import cli_platform
from . import local_media
from . import workbench_ops as workbench
from .lan_pairing import LanPairingManager, register_lan_pairing_routes
from .workspace_preview import BrowserPreviewStore, register_browser_preview_routes
from pydantic import BaseModel
from .config import ensure_workspace
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import Body, FastAPI, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from .precompressed_static import PrecompressedStaticFiles

from .cli_runners import CUSTOM_MAIN_ENGINE_ERROR, ThreadRunManager, strip_prepended_question_briefs
from .fast_json import FastORJSONResponse
from . import auth_core
from . import config as _hub_config
from .config import (
    DEFAULT_EXITS,
    DEFAULT_WORKSPACES,
    ENGINE_SPECS,
    HOME_DIR,
    HUB_INSTANCE_ID,
    STATIC_DIR,
    WORKSPACES_ROOT,
    get_engine_ui_meta,
    is_network_access_allowed,
    is_tailnet_request_allowed,
    is_workbuddy_engine,
    is_trusted_admin_node_request,
    resolve_client_ip,
    workbuddy_engine_site,
)
from .custom_providers import (
    BUDGET_INPUT_FIELDS,
    OFFICIAL_ID,
    PROVIDER_PRESETS,
    check_gateway_destination,
    configure_official,
    delete_custom_provider,
    fetch_remote_models,
    fetch_remote_models_with_meta,
    get_custom_provider,
    get_glm_config,
    get_kimi_config,
    list_custom_providers,
    set_provider_budget,
    upsert_custom_provider,
    with_provider_budgets,
)
from .streaming_slim import compact_streaming_stage_metrics, compact_streaming_tools
from . import compaction_reader, slash_commands, cli_powertools
from .drain_control import DrainControl, is_dual_slot, mount_control
from .db import HubDatabase, plan_event as _plan_event
from .exit_proxy import LocalExitProxyRouter
from .pc_bridge import DEFAULT_HANDOFF_ATTACHMENT_TEXT, PCBridgeManager
from . import engine_accounts as ea
from . import workbuddy_models
from . import account_keys
from . import account_model_sync as ams
from . import gateway_bridge as gb
from . import subagent_harness
from . import merge_arbiter, workspace_merge
from .subagent_activity import attach_subagent_lock_wait as _attach_subagent_lock_wait
from .turn_control import close_cli_pools
from .acp_runtime import is_pool_draining
from .pty_manager import (
    InteractivePtySession,
    ManagedPtySession,
    PersistentPtyPool,
    PtyCapacityError,
    valid_embedded_login,
)
from .swr import Snapshot
from . import usage_core
from . import account_failover as af
from . import telemetry_core
from .usage_core import QuotaInspector, context_catalog
from .quota_forecast import attach_quota_forecasts
from .workbuddy_checkin import WorkBuddyCheckinManager, _resolve_engine
from .engine_extensions import EngineExtensionRegistry
from . import general_settings_routes as gsr
from .provider_remote_quota import REMOTE_QUOTA_PRESETS, describe_remote_quota, supports_remote_quota
from . import thread_titles
from .workspace_checkpoint import is_git_workspace
# 项目级隔离与融合策略：解析、原子保存、删除与覆盖列表。
from .workspace_merge_policy import (
    delete_workspace_merge_policy,
    list_workspace_merge_policies,
    resolve_workspace_merge_policy,
    save_workspace_merge_policy,
)


async def _terminate_subagents_for_runs(runs, *, reason='', grace_seconds=2.0) -> int:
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
        # 清理失败不得阻断原有的 HTTP 响应。
        return 0


async def _await_first_and_cleanup(tasks: list[asyncio.Task[Any]]) -> None:
    """Wait until one WebSocket pump finishes, cancel peers, and consume exceptions cleanly."""
    from anyio import CancelScope

    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        with CancelScope(shield=True):
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


async def _optional_json(request: Request) -> dict[str, Any]:
    """读取可选 JSON 请求体；空体、非对象或非法 JSON 一律回退为空字典。"""
    try:
        raw = await request.body()
    except Exception:
        return {}
    if not raw or not raw.strip():
        return {}
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return {}
    return data if isinstance(data, dict) else {}


class RulesUpdate(BaseModel):
    scope: str
    content: str
    workspace_dir: str = ''
    workspace_mode: str = ''


class WorktreeCreate(BaseModel):
    workspace_dir: str = ''
    label: str = ''
    register_workspace: bool = True


class WorkspaceDirectoryCreate(BaseModel):
    parent_path: str = ''
    name: str = ''


def _digest(value):
    payload = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    return hashlib.sha256(payload.encode('utf-8', 'surrogatepass')).hexdigest()


def _threads_snapshot_version(threads, context_windows) -> str:
    keys = ('id', 'updated_at', 'pinned', 'running', 'last_status', 'unread_done', 'queued_count',
            'queue_paused', 'message_count', 'title', 'title_source', 'last_model', 'last_duration_ms', 'total_tokens', 'total_cost_usd',
            'main_tokens', 'subagent_tokens', 'subagent_count', 'main_cost_usd', 'subagent_cost_usd',
            'inbox_kind', 'inbox_manual', 'last_msg_id', 'awaiting_input',
            'pending_question_count', 'pending_question_mode','preferred_engine','preferred_model','preferred_effort',
            'preferred_account_mode','preferred_account','subagent_override','im_source',
            # 等待接力摘要与跑完推送标记纳入版本哈希，保障侧栏与 /ws/events 即时感知。
            'waiting_relay', 'push_when_done')
    return _digest([context_windows, [[thread.get(key) for key in keys] for thread in threads]])


def _clean_title_engine(value: Any) -> str:
    engine = value.strip()[:64] if isinstance(value, str) else ''
    if engine in ('workbuddy', 'workbuddy_intl', 'agy', 'local') or re.fullmatch(r'custom_[a-zA-Z0-9_-]+', engine):
        return engine
    return ''


def _clean_title_model(value: Any) -> str:
    if not isinstance(value, str):
        return ''
    return ''.join(char for char in value if char.isprintable()).strip()[:120].rstrip()


def _clean_unique_ids(values: list, width: int, cap: int) -> list[str]:
    clean: dict[str, None] = {}
    for value in values:
        if not isinstance(value, str):
            continue
        value = value.strip()
        if not value or len(value) > width:
            continue
        try:
            value.encode('utf-8')
        except UnicodeError:
            continue
        clean[value] = None
        if len(clean) >= cap:
            break
    return list(clean)


def get_thread_runtime_overrides(db, thread_id: str) -> dict[str, Any]:
    """读取网页端保存的线程运行时覆盖，供 HTTP 与 IM 发送入口共享。

    账号策略与子代理覆盖来自 thread_model_choice；返回值同时提供简洁键名和
    preferred_* 兼容键名，调用方无需了解数据库 settings 的存储细节。
    """
    thread = db.get_thread(thread_id) or {}
    override = thread.get('subagent_override')
    return {
        'account_mode': str(thread.get('preferred_account_mode') or ''),
        'account': str(thread.get('preferred_account') or ''),
        'subagent_override': copy.deepcopy(override) if isinstance(override, dict) else None,
        'engine': str(thread.get('preferred_engine') or ''),
        'model': str(thread.get('preferred_model') or ''),
        'effort': str(thread.get('preferred_effort') or ''),
        'exit_choice': str(thread.get('preferred_exit') or 'auto'),
        'permission_mode': str(thread.get('permission_mode') or 'auto'),
        'workspace_dir': str(thread.get('workspace_dir') or ''),
        'preferred_account_mode': str(thread.get('preferred_account_mode') or ''),
        'preferred_account': str(thread.get('preferred_account') or ''),
        'preferred_engine': str(thread.get('preferred_engine') or ''),
        'preferred_model': str(thread.get('preferred_model') or ''),
        'preferred_effort': str(thread.get('preferred_effort') or ''),
        'preferred_exit': str(thread.get('preferred_exit') or 'auto'),
    }


def _active_im_bindings(im_hub, thread_id: str) -> list[dict[str, Any]]:
    """只读提取当前实例中仍指向该线程的活跃 IM 通道绑定。"""
    if im_hub is None:
        return []
    getter = getattr(im_hub, 'get_thread_binding', None)
    if callable(getter):
        try:
            value = getter(thread_id)
            if inspect.isawaitable(value):
                value = None  # 由异步路由另行 await；此处只处理同步管理器。
            if isinstance(value, dict):
                return [value]
            if isinstance(value, list):
                return [copy.deepcopy(item) for item in value if isinstance(item, dict)]
        except Exception:
            logging.getLogger(__name__).exception('读取 IM 线程绑定失败 (thread_id=%s)', thread_id)
    state = getattr(im_hub, '_state', None)
    active = state.get('active_threads') if isinstance(state, dict) else None
    if not isinstance(active, dict):
        return []
    bindings = []
    for peer, bound_tid in active.items():
        if str(bound_tid or '') != str(thread_id):
            continue
        channel, separator, target = str(peer).partition(':')
        bindings.append({'channel': channel if separator else '',
                         'peer': str(peer), 'target_id': target if separator else str(peer),
                         'thread_id': str(thread_id), 'active': True})
    return bindings


def _fingerprint(value):
    if isinstance(value, str) and len(value) > 256:
        return ('摘要', hashlib.sha256(value.encode('utf-8', 'surrogatepass')).hexdigest())
    if isinstance(value, dict):
        return {key: _fingerprint(item) for key, item in value.items()}
    if isinstance(value, list):
        return ('列表', [_fingerprint(item) for item in value])
    return value


# 主聊天流 slim 视图中子代理卡片与汇总所需的轻量字段白名单。
_SUBAGENT_SLIM_KEYS = (
    'id',
    'thread_id',
    'message_id',
    'parent_run_id',
    'root_run_id',
    'resumed_from_run_id',
    'depth',
    'harness',
    'harness_name',
    'model',
    'effort',
    'permission_mode',
    'exit_id',
    'status',
    'round_index',
    'max_rounds',
    'task_kind',
    'routing_reason',
    'lock_wait',
    'task_preview',
    'error_text',
    'duration_ms',
    'tool_count',
    'changed_files_count',
    'input_tokens',
    'cached_tokens',
    'output_tokens',
    'reasoning_tokens',
    'cost_usd',
    'child_count',
    'activity_kind',
    'activity_text',
    'merge_record',
    'created_at',
    'updated_at',
    'finished_at',
)
_SUBAGENT_TASK_MAX_CHARS = 240
_SUBAGENT_METRICS_SCALAR_KEYS = ('cost_known', 'cost_usd', 'total_tokens', 'account_id', 'account_label')
# 合并记录精简字段白名单：仅保留前端渲染与操作所需字段，绝不暴露本机快照绝对路径。
_SUBAGENT_MERGE_SLIM_KEYS = (
    'id',
    'run_id',
    'status',
    'isolation_mode',
    'policy',
    'arbiter_model',
    'arbiter_decision',
    'arbiter_rationale',
    'conflict_files',
    'merged_files',
    'high_risk_reasons',
    'verify_passed',
    'verify_summary',
    'error_text',
    'created_at',
    'updated_at',
    'reverted_at',
)
_SUBAGENT_MERGE_REVERTABLE_STATUSES = ('clean_merged', 'arbiter_merged', 'switched')
_SUBAGENT_MERGE_SWITCHABLE_STATUSES = ('clean_merged', 'arbiter_merged', 'switched', 'conflict_pending')


def _slim_merge_record(record: Any) -> Any:
    """裁剪合并记录并计算前端可执行能力，剔除 pre_merge_snap_dir 等本机绝对快照路径。"""
    if not isinstance(record, dict):
        return record
    slim: dict[str, Any] = {key: record.get(key) for key in _SUBAGENT_MERGE_SLIM_KEYS}
    # 列表字段缺失时归一为空列表，便于前端稳定渲染。
    for list_key in ('conflict_files', 'merged_files', 'high_risk_reasons'):
        if not isinstance(slim.get(list_key), list):
            slim[list_key] = []
    status = str(record.get('status') or '')
    # 是否可撤回/改选由隐藏快照目录是否存在决定，但目录路径本身不返回给前端。
    slim['can_revert'] = bool(
        status in _SUBAGENT_MERGE_REVERTABLE_STATUSES and str(record.get('pre_merge_snap_dir') or '').strip()
    )
    slim['can_switch'] = bool(
        status in _SUBAGENT_MERGE_SWITCHABLE_STATUSES and str(record.get('theirs_snap_dir') or '').strip()
    )
    return _scrub_sensitive_fields(slim)


def _attach_main_merge_records(db: Any, thread_id: str, messages: Any) -> None:
    """批量查询线程合并记录并挂载到主对话助手消息的 merge_record 字段。

    仅识别 run_id 为 main_{thread_id}_{msg_id} 的记录，单次批量查询避免 N+1，
    且统一经 _slim_merge_record 脱敏，不暴露本机绝对快照路径。
    """
    if not isinstance(messages, list) or not messages:
        return
    lister = getattr(db, 'list_subagent_merge_records_for_thread', None)
    if not callable(lister):
        return
    try:
        records = lister(thread_id, limit=50)
    except Exception:
        return
    if not isinstance(records, list) or not records:
        return
    prefix = f'main_{thread_id}_'
    latest_by_msg: dict[str, dict] = {}
    for record in records:
        if not isinstance(record, dict):
            continue
        run_id = str(record.get('run_id') or '')
        if not run_id.startswith(prefix):
            continue
        msg_key = run_id[len(prefix):]
        if not msg_key or not msg_key.isdigit():
            continue
        # 记录按创建时间倒序返回，同一消息只保留最新一条。
        if msg_key in latest_by_msg:
            continue
        latest_by_msg[msg_key] = _slim_merge_record(record)
    if not latest_by_msg:
        return
    for message in messages:
        if not isinstance(message, dict) or message.get('role') != 'assistant':
            continue
        msg_id = message.get('id')
        if msg_id is None:
            continue
        record = latest_by_msg.get(str(msg_id))
        if record is not None:
            message['merge_record'] = record


def _slim_subagent_run(run: Any, db=None) -> Any:
    """裁剪主聊天流中子代理摘要的超长任务全文与巨型遥测明细，不原地修改入参字典。"""
    if not isinstance(run, dict):
        return run
    run = _attach_subagent_lock_wait(run, db)
    slim: dict[str, Any] = {key: run[key] for key in _SUBAGENT_SLIM_KEYS if key in run}
    if 'merge_record' in run:
        slim['merge_record'] = _slim_merge_record(run.get('merge_record'))
    if 'task' in run:
        task = run['task']
        if isinstance(task, str) and len(task) > _SUBAGENT_TASK_MAX_CHARS:
            preview = run.get('task_preview')
            slim['task'] = preview if isinstance(preview, str) and preview else task[:_SUBAGENT_TASK_MAX_CHARS]
        else:
            slim['task'] = task
    if 'stage_metrics' in run:
        metrics = run['stage_metrics']
        if isinstance(metrics, dict):
            # 仅保留卡片展示与费用汇总所需轻量字段，剔除 api_steps/phases/steps/tool_calls/pricing/events 等大对象。
            slim_metrics: dict[str, Any] = {
                key: metrics[key] for key in _SUBAGENT_METRICS_SCALAR_KEYS if key in metrics
            }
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
    return _scrub_sensitive_fields(slim)


_SENSITIVE_FIELD_KEYS = frozenset({
    'access_token', 'accesstoken', 'token', 'uid', 'api_key', 'apikey', 'cookie', 'endpoint',
})


def _scrub_sensitive_fields(value: Any) -> Any:
    """S6：递归剔除 WebSocket/心跳载荷中的敏感字段，且不原地修改入参。"""
    if isinstance(value, dict):
        return {
            key: _scrub_sensitive_fields(item)
            for key, item in value.items()
            if str(key).strip().lower().replace('-', '_') not in _SENSITIVE_FIELD_KEYS
        }
    if isinstance(value, list):
        return [_scrub_sensitive_fields(item) for item in value]
    return value


# 心跳去重指纹忽略纯计时字段，避免秒表推进导致每 2 秒重复推送完整子代理数组。
_HEARTBEAT_TIMING_KEYS = frozenset({
    'duration_ms', 'elapsed_ms', 'thinking_ms', 'waited_ms',
    'started_at', 'created_at', 'updated_at', 'finished_at', 'server_ts',
})


def _heartbeat_signature_payload(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            key: _heartbeat_signature_payload(item)
            for key, item in value.items()
            if key not in _HEARTBEAT_TIMING_KEYS
        }
    if isinstance(value, list):
        return [_heartbeat_signature_payload(item) for item in value]
    return value


def _heartbeat_signature(heartbeat: dict[str, Any]) -> str:
    payload = {key: value for key, value in heartbeat.items() if key != 'server_ts'}
    canonical = json.dumps(
        _heartbeat_signature_payload(payload),
        ensure_ascii=False, sort_keys=True, separators=(',', ':'), default=str,
    )
    return hashlib.sha256(canonical.encode('utf-8', 'surrogatepass')).hexdigest()


def _heartbeat_with_dedup(
    heartbeat: dict[str, Any], last_sig: str | None,
) -> tuple[dict[str, Any], str]:
    """内容未变化时仅发极简保活心跳（省略重复 subagent_runs），变化时立即发送完整裁剪载荷。"""
    sig = _heartbeat_signature(heartbeat)
    if sig == last_sig:
        minimal = {key: heartbeat[key] for key in ('type', 'thread_id', 'message_id') if key in heartbeat}
        minimal['server_ts'] = heartbeat.get('server_ts')
        minimal['subagent_runs_omitted'] = True
        return minimal, sig
    return heartbeat, sig


_TRACE_SKELETON_KEYS = ('kind', 'ts_ms', 'duration_ms', 'tool_id', 'instruction_id', 'question_id')


def _message_has_pending_question(msg):
    """判断消息最后一个非规划工具事件是否为尚未作答的提问工具。"""
    if not isinstance(msg, dict) or msg.get('role') != 'assistant':
        return False
    tools = msg.get('tool_events')
    if not isinstance(tools, list):
        return False
    substantive = [tool for tool in tools
                   if isinstance(tool, dict) and not _plan_event(tool)]
    if not substantive:
        return False
    last = substantive[-1]
    if not interactive_questions.is_question_tool_event(last):
        return False
    if isinstance(last.get('question_resolution'), dict):
        return False
    return interactive_questions._output_state(last.get('output')) == 'pending'


def _slim_message(msg, *, preserve_pending: bool = False, db=None):
    if '_plans' in msg:
        msg = msg.copy()
        projected = msg.pop('_plans')
        chars, total, duration = (msg.pop(key) for key in ('_chars', '_tools', '_tool_ms'))
    else:
        projected = None
    original_metrics = msg.get('stage_metrics') if isinstance(msg.get('stage_metrics'), dict) else {}
    raw_content = msg.get('content')
    stripped_content = raw_content
    trace_for_strip = original_metrics.get('trace_stream')
    if isinstance(raw_content, str) and raw_content and isinstance(trace_for_strip, list) and trace_for_strip:
        stripped_content = strip_prepended_question_briefs(raw_content, trace_for_strip)
    content_changed = stripped_content != raw_content
    # 无论消息是否处于 streaming，只要包含子代理列表均统一瘦身，且不原地改动入参。
    raw_runs = msg.get('subagent_runs')
    slim_runs = [_slim_subagent_run(run, db) for run in raw_runs] if isinstance(raw_runs, list) and raw_runs else raw_runs
    if msg.get('status') == 'streaming':
        tools = msg.get('tool_events')
        slim_tools = compact_streaming_tools(tools) if isinstance(tools, list) else tools
        metrics = msg.get('stage_metrics')
        slim_metrics = compact_streaming_stage_metrics(metrics) if isinstance(metrics, dict) else metrics
        if slim_tools is tools and slim_metrics is metrics and slim_runs is raw_runs and not content_changed:
            return msg
        out = dict(msg, tool_events=slim_tools, stage_metrics=slim_metrics)
        if content_changed:
            out['content'] = stripped_content
        if 'subagent_runs' in msg:
            out['subagent_runs'] = slim_runs
        return out
    thinking = msg.get('thinking') or ''
    tools = msg.get('tool_events') or []
    pending_question = bool(preserve_pending or _message_has_pending_question(msg))
    plans = json.loads(projected) if projected is not None else [tool for tool in tools if _plan_event(tool)]
    if projected is None:
        chars, total, duration = len(thinking), len(tools), sum(tool.get('duration_ms') or 0 for tool in tools)
    count = total - len(plans)
    metrics = original_metrics.copy()
    trimmed_metrics = {}
    for key in ('phases', 'api_steps', 'steps', 'trace_stream'):
        if key not in metrics:
            continue
        # 待回答消息保留完整 trace_stream 供首屏原位渲染前置说明与提问卡片。
        if key == 'trace_stream' and pending_question:
            continue
        trimmed_metrics[key] = metrics.pop(key)
    retained_trace = (metrics.get('trace_stream')
                      if pending_question and isinstance(metrics.get('trace_stream'), list) else None)
    trace_stream = trimmed_metrics.get('trace_stream')
    if (bool(slim_runs) or bool(msg.get('instructions'))) and isinstance(trace_stream, list) and trace_stream:
        skeleton = [
            {key: item[key] for key in _TRACE_SKELETON_KEYS if key in item and item[key] is not None}
            for item in trace_stream if isinstance(item, dict)
        ]
        skeleton = [item for item in skeleton if item]
        if skeleton:
            metrics['trace_skeleton'] = skeleton
    phases = trimmed_metrics.get('phases') or {}
    # 折叠条保留真实思考摘要，避免为了标题和时长再次拉取完整 /trace。
    if 'thinking_ms' in metrics:
        if metrics['thinking_ms'] is None:
            metrics['thinking_ms'] = (phases.get('thinking') or {}).get('duration_ms', 0)
    elif isinstance(phases.get('thinking'), dict) and 'duration_ms' in phases['thinking']:
        metrics['thinking_ms'] = phases['thinking']['duration_ms']
    steps = trimmed_metrics.get('api_steps') or []
    last = {}
    if metrics.get('agy_usage_scope') != 'prompt':
        last = next((step for step in reversed(steps) if step.get('input_tokens', 0) > 0), {})
    if trimmed_metrics:
        metrics['ctx_stats'] = [phases.get('tools', {}).get('duration_ms', duration),
                                len(steps), last.get('input_tokens'), last.get('output_tokens'),
                                last.get('cached_tokens') if last.get('cache_reported', bool(last.get('cached_tokens'))) else None,
                                *[phases.get(key, {}).get('tokens') for key in ('context_input', 'thinking', 'tools', 'answer')]]
    if pending_question:
        pending_tools = [tool for tool in tools if isinstance(tool, dict)
                         and (interactive_questions.is_question_tool_event(tool) or _plan_event(tool))]
        out_tools = pending_tools or plans
    else:
        out_tools = plans
    out = dict(msg, thinking='', tool_events=out_tools, thinking_chars=chars, tool_count=count,
               stage_metrics=metrics, has_stage_detail=bool(trimmed_metrics or retained_trace),
               has_thinking=bool(chars), has_tools=bool(count),
               trace_deferred=False if pending_question else bool(chars or count or trimmed_metrics))
    if content_changed:
        out['content'] = stripped_content
    if 'subagent_runs' in msg:
        out['subagent_runs'] = slim_runs
    return out


_TURN_OUTCOME_FIELDS = frozenset({
    'outcome', 'reason', 'plan_tail_exempt', 'rule_version',
    'inbox_kind', 'is_effective_done',
})
_LOW_BALANCE_MAX_AMOUNT = 1_000_000_000_000
_LOW_BALANCE_PROVIDER_ID_RE = re.compile(r'^[A-Za-z0-9_.:-]{1,160}$')


_SIDEBAR_DROP_KEYS = (
    'engine_sessions',
    'last_preview',
    'total_cost_usd',
    'turn_count',
    'fork_message_id',
    'last_model',
    'permission_mode',
)


_LIVE_PROGRESS_KEYS = (
    'running', 'message_id', 'phase', 'tokens', 'cost_usd',
    'main_tokens', 'subagent_tokens', 'subagent_count', 'subagent_running',
    'main_cost_usd', 'subagent_cost_usd', 'started_at_ms', 'elapsed_ms',
)


def _slim_live_progress(progress: dict[str, Any]) -> dict[str, Any]:
    """侧栏只保留实时统计标量，禁止把对端任意字段扩展进会话快照。"""
    return {key: progress.get(key) for key in _LIVE_PROGRESS_KEYS if key in progress}


def _slim_sidebar_thread(thread: dict[str, Any]) -> dict[str, Any]:
    """裁剪侧栏列表无用冗长载荷及静止会话默认运行态字段，减小 /api/threads 与 events_snapshot 体积。"""
    # turn_outcome 是 inbox_core 的完整 canonical 契约，不属于可裁剪字段，始终原样保留。
    for key in _SIDEBAR_DROP_KEYS:
        thread.pop(key, None)
    # 提问选项全文只出现在会话详情，侧栏与全局快照始终剥离重对象。
    thread.pop('pending_question', None)
    if not thread.get('awaiting_input'):
        for key in ('awaiting_input', 'pending_question_count', 'pending_question_mode'):
            thread.pop(key, None)
    if not thread.get('compacting'):
        thread.pop('compacting', None)
        thread.pop('compacting_meta', None)
    live_progress = thread.get('live_progress')
    if not thread.get('running') or not isinstance(live_progress, dict):
        thread.pop('live_progress', None)
    else:
        thread['live_progress'] = _slim_live_progress(live_progress)
    if not thread.get('running') and thread.get('active_turn_id') is None:
        thread.pop('active_turn_id', None)
        if not thread.get('supports_steer'):
            thread.pop('supports_steer', None)
        if not thread.get('supports_interrupt'):
            thread.pop('supports_interrupt', None)
        if thread.get('running_input_mode') is None:
            thread.pop('running_input_mode', None)
    if not thread.get('queued_count') and not thread.get('queue_paused'):
        thread.pop('queued_turns', None)
        thread.pop('queue_paused', None)
    if not thread.get('inbox_excerpt'):
        thread.pop('inbox_excerpt', None)
    return thread


def _merge_cross_slot_pending(thread: dict[str, Any], control, thread_id: str) -> dict[str, Any]:
    """合并异槽待回答态；旧槽未上报时移除本槽 enrich 产生的空字段。"""
    state = control.get_cross_slot_pending_state(thread_id)
    if state is None:
        for key in ('awaiting_input', 'pending_question', 'pending_question_count', 'pending_question_mode'):
            thread.pop(key, None)
        return thread
    thread.update(awaiting_input=bool(state.get('awaiting_input')),
                  pending_question=state.get('pending_question'),
                  pending_question_count=int(state.get('pending_question_count') or 0),
                  pending_question_mode=state.get('pending_question_mode'))
    return thread


def _enrich_thread_with_control(runner, thread, control=None):
    # 工作区是否受版本控制仅按目录标记判断，避免会话列表触发 Git 子进程。
    thread['workspace_is_git'] = is_git_workspace(thread.get('workspace_dir'))
    if hasattr(runner, 'enrich_thread_state'):
        thread = runner.enrich_thread_state(thread)
    else:
        thread['running'] = runner.is_running(thread['id'])
    # 仅当数据库仍标记为运行中时才采用跨槽运行态覆盖，避免旧槽已终态但跨槽进度缓存尚未清理时把完成会话误判为运行中。
    if (control is not None and control.is_cross_slot_thread(thread['id'])
            and not runner.is_running(thread['id']) and thread.get('last_status') == 'running'):
        thread['running'] = True
        _merge_cross_slot_pending(thread, control, thread['id'])
    return thread


def _enrich_thread(runner, thread):
    return _enrich_thread_with_control(runner, thread)


def _foreign_active_slot(db, runner, thread_id: str) -> str | None:
    if runner.is_running(thread_id):
        return None
    with closing(db._reader()) as conn:
        row = conn.execute(
            'SELECT instance_id, slot, updated_at FROM active_run_leases WHERE thread_id=?', (thread_id,)
        ).fetchone()
    if row and row['instance_id'] != HUB_INSTANCE_ID and time.time() - float(row['updated_at'] or 0) < 120.0:
        return str(row['slot'] or '')
    return None


def _extract_client_ip(headers: Any, client_host: str) -> tuple[str, str, str]:
    xff = headers.get("x-forwarded-for", "")
    xri = headers.get("x-real-ip", "")
    return client_host or "", xff, xri


def _effective_tailnet_ip(peer_ip: str, xff: str, xri: str) -> str:
    if xri.strip():
        return xri.strip()
    if xff.strip():
        return xff.split(",")[0].strip()
    return peer_ip


def _check_same_origin_write(request: Request) -> bool:
    if request.method in ("GET", "HEAD", "OPTIONS"):
        return True
    sfs = (request.headers.get("sec-fetch-site") or "").strip().lower()
    if sfs in ("cross-site",):
        return False
    origin = (request.headers.get("origin") or "").strip()
    if origin:
        parsed = urlsplit(origin)
        req_host = (request.headers.get("x-forwarded-host") or request.headers.get("host") or "").split(",")[0].strip()
        if parsed.netloc and req_host and parsed.netloc.lower() != req_host.lower():
            return False
    return True


def _is_allowed_ws_origin(websocket: WebSocket) -> bool:
    """浏览器 WebSocket 必须与请求目标精确同源；无 Origin 仅允许纯本机工具。"""
    origin = (websocket.headers.get("origin") or "").strip()
    if not origin:
        browser_headers = ("sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest")
        if any(name in websocket.headers for name in browser_headers):
            return False
        return "mozilla/" not in (websocket.headers.get("user-agent") or "").lower()

    try:
        parsed = urlsplit(origin)
        if (parsed.scheme not in ("http", "https") or not parsed.hostname
                or parsed.username is not None or parsed.password is not None
                or parsed.path not in ("", "/") or parsed.query or parsed.fragment):
            return False
        origin_port = parsed.port or (443 if parsed.scheme == "https" else 80)

        host_header = (websocket.headers.get("x-forwarded-host") or websocket.headers.get("host") or "").split(",", 1)[0].strip()
        if not host_header:
            return False
        target = urlsplit("//" + host_header)
        if not target.hostname or target.username is not None or target.password is not None:
            return False
        target_port = target.port
        raw_target_has_port = target_port is not None

        forwarded_proto = (websocket.headers.get("x-forwarded-proto") or "").split(",", 1)[0].strip().lower()
        if forwarded_proto:
            if forwarded_proto not in ("http", "https"):
                return False
            target_scheme = forwarded_proto
        else:
            ws_scheme = str(websocket.url.scheme or "ws").lower()
            if ws_scheme not in ("ws", "wss"):
                return False
            target_scheme = "https" if ws_scheme == "wss" else "http"
        if target_port is None:
            fwd_port = (websocket.headers.get("x-forwarded-port") or "").split(",", 1)[0].strip()
            if fwd_port.isdigit():
                target_port = int(fwd_port)
            else:
                target_port = 443 if target_scheme == "https" else 80
        if parsed.scheme != target_scheme or parsed.hostname.lower() != target.hostname.lower():
            return False
        if int(origin_port) == int(target_port):
            return True
        # 兼容 Caddy 反代备用 HTTPS 端口（如 :9443）剥离 Host 端口的场景：仅在同协议、同域名下放行白名单端口
        if target_scheme == "https" and not raw_target_has_port and int(target_port) == 443:
            alt_raw = os.environ.get("HUB_WS_ALLOWED_ALT_PORTS", "9443")
            alt_ports = {int(p.strip()) for p in alt_raw.split(",") if p.strip().isdigit()}
            if int(origin_port) in alt_ports:
                return True
        return False
    except (TypeError, ValueError):
        return False


class TailscaleWhoisCache:
    def __init__(self) -> None:
        self._cache: dict[str, tuple[float, dict[str, str]]] = {}

    async def lookup(self, ip_str: str) -> dict[str, str]:
        now = time.time()
        cached = self._cache.get(ip_str)
        if cached and (now - cached[0]) < 300.0:
            return cached[1]

        info = {"ip": ip_str, "node": "", "user": ""}
        if ip_str.startswith("127.") or ip_str == "::1":
            info["node"] = _hub_config.get_node_display_name()
            self._cache[ip_str] = (now, info)
            return info

        try:
            proc = await asyncio.create_subprocess_exec(
                *cli_platform.prepare_subprocess_command([
                "tailscale",
                "whois",
                "--json",
                ip_str]),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                **cli_platform.subprocess_kwargs(),
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=2.0)
            if proc.returncode == 0 and out:
                data = json.loads(out.decode("utf-8", errors="replace"))
                node = (data.get("Node") or {}).get("ComputedName") or (data.get("Node") or {}).get("Name") or ""
                user = (data.get("UserProfile") or {}).get("LoginName") or ""
                info["node"] = str(node).rstrip(".")
                info["user"] = str(user)
        except Exception:
            pass
        self._cache[ip_str] = (now, info)
        return info


# 局域网 / Tailscale 扫码配对临时会话 Cookie 名称（独立于管理员登录 Cookie）。
_LAN_PAIR_COOKIE_NAME = 'tailai_lan_pair'


def _permission_mode(value: Any) -> str:
    mode = str(value or '').strip().lower()
    return mode if mode in ('auto', 'plan', 'delegate', 'managed_auto') else 'auto'


# 跨端界面偏好中的布尔开关白名单：路由内清洗与模块级校验共用同一份清单。
_UI_PREF_BOOL_KEYS = (
    "show_unauth_engines",
    "drawer_open",
    "drawer_pinned",
    "show_local_gateways",
    "auto_switch_account",
    "prefer_expiring_credits",
    "auto_refresh_models_daily",
    "task_popup_notify",
    "browser_notify",
    "lab_settings_v2",
)


# 分渠道最低可用积分水线合法渠道键：与 account_failover 常量保持一致。
_UI_CREDIT_CHANNEL_KEYS = ('workbuddy_intl', 'workbuddy', 'qoder', 'other')


def _sanitize_min_usable_credits_by_channel(raw: Any) -> dict[str, float | None]:
    """清洗分渠道水线补丁：仅保留合法渠道键；None 表示删除该渠道覆盖恢复默认。"""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, float | None] = {}
    for key in _UI_CREDIT_CHANNEL_KEYS:
        if key not in raw:
            continue
        raw_value = raw[key]
        if raw_value is None:
            out[key] = None
            continue
        if isinstance(raw_value, bool):
            continue
        num = None
        if isinstance(raw_value, (int, float)):
            num = float(raw_value)
        elif isinstance(raw_value, str) and raw_value.strip():
            try:
                num = float(raw_value.strip())
            except ValueError:
                num = None
        if num is not None and math.isfinite(num):
            out[key] = af.normalize_min_usable_credits(num)
    return out


def _sanitize_ui_prefs(raw: Any, *, keep_empty_locks: bool = False) -> dict[str, Any]:
    """模块级界面偏好清洗：校验布尔开关白名单，供路由与独立校验直接复用。"""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, Any] = {}
    for key in _UI_PREF_BOOL_KEYS:
        # false 是有效显式值；null 表达删除覆盖并恢复缺省语义，不能被 bool(None) 吞掉。
        if key in raw and raw[key] is None:
            out[key] = None
        elif isinstance(raw.get(key), bool):
            out[key] = raw[key]
    # 最低可用积分水线：null 表示重置默认；数字或数值字符串夹取到 0~1000，布尔与非法值忽略。
    if 'min_usable_credits' in raw:
        raw_value = raw['min_usable_credits']
        if raw_value is None:
            out['min_usable_credits'] = None
        elif not isinstance(raw_value, bool):
            num = None
            if isinstance(raw_value, (int, float)):
                num = float(raw_value)
            elif isinstance(raw_value, str) and raw_value.strip():
                try:
                    num = float(raw_value.strip())
                except ValueError:
                    num = None
            if num is not None and math.isfinite(num):
                out['min_usable_credits'] = af.normalize_min_usable_credits(num)
    # 分渠道最低可用积分水线：null 重置默认；dict 仅提取合法渠道键并保留 None 删除语义。
    if 'min_usable_credits_by_channel' in raw:
        raw_map = raw['min_usable_credits_by_channel']
        if raw_map is None:
            out['min_usable_credits_by_channel'] = None
        elif isinstance(raw_map, dict):
            cleaned_map = _sanitize_min_usable_credits_by_channel(raw_map)
            if cleaned_map:
                out['min_usable_credits_by_channel'] = cleaned_map
    return out


_WORKSPACE_GIT_TTL = 15.0
_WORKSPACE_GIT_CACHE_SIZE = 256
_GIT_MARKER_LIMIT = 4096
_GIT_SENSITIVE_ROOTS = tuple(Path(p) for p in ('/etc', '/proc', '/sys', '/dev', '/boot', '/root', '/run'))
_NO_WORKSPACE_GIT = ('', '', False)


def _git_path_blocked(path: Path, home: Path) -> bool:
    return path == Path(path.anchor) or any(path.is_relative_to(root)
                                           for root in (*_GIT_SENSITIVE_ROOTS, HOME_DIR, home))


def _git_safe_dir(path: Path, home: Path) -> Path:
    if not path.is_absolute() or _git_path_blocked(path, home):
        raise ValueError('Git 元数据路径不允许探测')
    resolved = path.resolve(strict=True)
    if _git_path_blocked(resolved, home) or not resolved.is_dir():
        raise ValueError('Git 元数据路径不是允许探测的目录')
    return resolved


def _read_git_marker(path: Path) -> str:
    # 只读小型普通文件；禁止跟随标记软链，也不因文件被替换成管道而阻塞请求。
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError('Git 标记不是普通文件')
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError('Git 标记不是普通文件')
        raw = stream.read(_GIT_MARKER_LIMIT + 1)
    line = raw.decode('utf-8').strip()
    if len(raw) > _GIT_MARKER_LIMIT or not line or any(c in line for c in '\0\r\n'):
        raise ValueError('Git 标记内容无效')
    return line


def _gitfile_repo(marker: Path, home: Path) -> tuple[Path, bool]:
    line = _read_git_marker(marker)
    ref = line.removeprefix('gitdir: ').strip()
    if not line.startswith('gitdir: ') or not ref:
        raise ValueError('gitdir 标记无效')
    gitdir = _git_safe_dir(marker.parent / ref, home)
    try:
        common_ref = _read_git_marker(gitdir / 'commondir')
    except FileNotFoundError:
        common = gitdir.parent.parent
        if gitdir.parent.name != 'worktrees' or common.name != '.git':
            # 子模块或使用独立 Git 目录的检出仍是仓库，但不是关联工作树。
            return marker.parent, False
    else:
        common = _git_safe_dir(gitdir / common_ref, home)
        if common == gitdir:
            return marker.parent, False
    if common.name != '.git':
        # 独立的公共 Git 目录无法仅凭路径反推出主检出位置。
        return marker.parent, True
    return _git_safe_dir(common.parent, home), True


def _detect_workspace_git(raw_path: str) -> tuple[str, str, bool]:
    """只读取文件系统中的 Git 标记，不启动子进程。"""
    managed = False
    try:
        home = HOME_DIR.resolve()
        ws = _git_safe_dir(Path(raw_path), home)
        managed_root = WORKSPACES_ROOT.resolve() / '.worktrees'
        managed = ws != managed_root and ws.is_relative_to(managed_root)
        for directory in (ws, *ws.parents):
            # 托管工作树缺少标记时，不借用工作树容器上方的仓库。
            if _git_path_blocked(directory, home) or (managed and directory == managed_root):
                break
            marker = directory / '.git'
            try:
                mode = marker.lstat().st_mode
            except FileNotFoundError:
                continue
            if stat.S_ISDIR(mode):
                repo, linked = directory, False
            elif stat.S_ISREG(mode):
                repo, linked = _gitfile_repo(marker, home)
            else:
                break
            # 文件系统路径可能含非 UTF-8 字节，不让它破坏 JSON 响应。
            root = str(repo)
            root.encode('utf-8')
            return root, repo.name, linked or managed
    except (OSError, RuntimeError, ValueError):
        # 缺失、不可读或无效的标记不应影响侧栏加载。
        pass
    return ('', '', True) if managed else _NO_WORKSPACE_GIT


def _cycle_to_float(value: Any) -> float | None:
    """容错读取周期计算中的有限浮点数。"""
    if value is None or value == '' or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return num if math.isfinite(num) else None


def _cycle_parse_timestamp(value: Any) -> float | None:
    """解析秒/毫秒时间戳或 ISO 时间串，无时区按 UTC 解释。"""
    if value is None or value == '' or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        num = float(value)
    else:
        text = str(value).strip()
        if not text:
            return None
        try:
            num = float(text)
        except (TypeError, ValueError):
            candidate = text.replace('Z', '+00:00').replace('z', '+00:00')
            try:
                parsed = datetime.fromisoformat(candidate)
            except ValueError:
                return None
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            num = parsed.timestamp()
    if not math.isfinite(num):
        return None
    if abs(num) >= 1e11:
        num /= 1000.0
    if num <= 0:
        return None
    return num


def _cycle_window_reset_ts(win: dict[str, Any]) -> float | None:
    """读取额度窗口的重置时间，reset_at 优先于 reset_at_iso。"""
    for key in ('reset_at', 'reset_at_iso'):
        ts = _cycle_parse_timestamp(win.get(key))
        if ts is not None:
            return ts
    return None


def _cycle_parse_window_duration(value: Any) -> float | None:
    """从显式秒数或 5h/24h/7d/中文窗口描述中识别窗口时长（秒）。"""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        num = _cycle_to_float(value)
        return num if num is not None and num > 0 else None
    text = str(value).strip().lower()
    if not text:
        return None
    compact = text.replace(' ', '')
    if compact in ('weekly', 'week', '7d', '7天', 'seven_day', '7天周限额'):
        return 604800.0
    if compact in ('daily', 'day', '24h', '1d', 'daily_limit'):
        return 86400.0
    if compact in ('five_hour', '5h'):
        return 18000.0
    match = re.search(r'(\d+(?:\.\d+)?)\s*(?:天|days?|d)', text)
    if match:
        return float(match.group(1)) * 86400.0
    match = re.search(r'(\d+(?:\.\d+)?)\s*(?:小时|hours?|hrs?|h)', text)
    if match:
        return float(match.group(1)) * 3600.0
    match = re.search(r'(\d+(?:\.\d+)?)\s*(?:分钟|minutes?|mins?|m(?![a-z]))', text)
    if match:
        return float(match.group(1)) * 60.0
    if '周' in text or 'weekly' in text or 'week' in text:
        return 604800.0
    if '日' in text or 'daily' in text:
        return 86400.0
    if '月' in text or 'month' in text:
        return 30.0 * 86400.0
    return None


def _cycle_window_duration_sec(win: dict[str, Any]) -> float | None:
    """提取额度窗口自身声明的周期时长。"""
    if not isinstance(win, dict):
        return None
    for key in ('window_sec', 'window_seconds', 'limit_window_seconds', 'windowSeconds'):
        num = _cycle_to_float(win.get(key))
        if num is not None and num > 0:
            return num
    for key in ('window_hours', 'windowHours'):
        num = _cycle_to_float(win.get(key))
        if num is not None and num > 0:
            return num * 3600.0
    for key in ('windowDurationMins', 'window_duration_mins', 'window_minutes'):
        num = _cycle_to_float(win.get(key))
        if num is not None and num > 0:
            return num * 60.0
    for key in ('window', 'window_kind', 'kind', 'window_type'):
        duration = _cycle_parse_window_duration(win.get(key))
        if duration is not None and duration > 0:
            return duration
    for key in ('label', 'name', 'title'):
        duration = _cycle_parse_window_duration(win.get(key))
        if duration is not None and duration > 0:
            return duration
    return None


def _cycle_window_label(window_sec: float, *, cooldown: bool) -> str:
    """生成周期窗口中文标签，如 5h 周期 / 7天周期 / 24h 限流周期。"""
    try:
        secs = float(window_sec)
    except (TypeError, ValueError):
        secs = 0.0
    if secs == 86400:
        core = '24h'
    elif secs == 18000:
        core = '5h'
    elif secs == 604800:
        core = '7天'
    elif secs >= 86400 and secs % 86400 == 0:
        core = f'{int(secs // 86400)}天'
    elif secs >= 3600 and secs % 3600 == 0:
        core = f'{int(secs // 3600)}h'
    elif secs >= 60 and secs % 60 == 0:
        core = f'{int(secs // 60)}m'
    else:
        core = f'{int(secs)}s'
    if cooldown:
        return f'{core}限流周期' if core.endswith('天') else f'{core} 限流周期'
    return f'{core}周期' if core.endswith('天') else f'{core} 周期'


def _cycle_match_window_sec(windows: Any, reset_until: float, tolerance: float = 1800.0) -> float | None:
    """在额度窗口列表中匹配 reset_at 最接近冷却 until 的窗口时长。"""
    best: tuple[tuple[float, int, float], float] | None = None
    if not isinstance(windows, (list, tuple)):
        return None
    for win in windows:
        if not isinstance(win, dict):
            continue
        reset_ts = _cycle_window_reset_ts(win)
        if reset_ts is None:
            continue
        diff = abs(reset_ts - reset_until)
        if diff > tolerance:
            continue
        duration = _cycle_window_duration_sec(win)
        if duration is None or duration <= 0:
            continue
        score = (diff, 0 if win.get('is_primary') else 1, duration)
        if best is None or score < best[0]:
            best = (score, duration)
    return best[1] if best is not None else None


def _cooldown_bucket(cd: Any) -> str:
    """读取冷却条目的分桶名，缺省或空白视为全账号 all 桶。"""
    if not isinstance(cd, dict):
        return 'all'
    return str(cd.get('bucket') or 'all').strip() or 'all'


def _cooldown_scope(cd: Any) -> str:
    """读取冷却条目作用域：优先 scope 字段，历史条目按是否 all 桶兜底。"""
    if isinstance(cd, dict):
        scope = str(cd.get('scope') or '').strip().lower()
        if scope in ('account', 'model', 'credits'):
            return scope
    return 'account' if _cooldown_bucket(cd) == 'all' else 'model'


def _workbuddy_non_paid_model_matcher(
    db: Any,
    engine: str,
    account_id: str,
    target: dict[str, Any],
):
    """生成 WorkBuddy 周期统计专用的非付费积分模型过滤器，剔除扣积分付费模型。"""
    engine_s = str(engine or '').strip()
    if engine_s not in ('workbuddy', 'workbuddy_intl'):
        return None
    aid = str(account_id or '').strip()
    site_s = str((target or {}).get('site') or '').strip()
    verdict_cache: dict[str, bool] = {}

    def _matches(model_name: str) -> bool:
        raw = str(model_name or '').strip()
        key = raw.lower()
        cached = verdict_cache.get(key)
        if cached is not None:
            return cached
        allowed = not af.is_workbuddy_paid_model(
            db, engine_s, aid, raw, site=site_s,
        )
        verdict_cache[key] = allowed
        return allowed

    return _matches


def _build_cooldown_cycle_spec(
    engine: str,
    target: Any,
    cd: Any,
    until: float,
    *,
    db: Any = None,
    account_id: str = '',
) -> dict[str, Any]:
    """按单条活跃冷却构造周期窗口 spec；WorkBuddy 周期统计统一剔除付费积分模型。"""
    engine_s = str(engine or '')
    target_d = target if isinstance(target, dict) else {}
    if engine_s in ('workbuddy', 'workbuddy_intl'):
        window_sec = 86400.0
    else:
        matched = _cycle_match_window_sec(target_d.get('windows'), until, 1800.0)
        window_sec = matched if matched is not None and matched > 0 else 18000.0
    window_sec_out: int | float = int(window_sec) if float(window_sec).is_integer() else window_sec
    bucket = _cooldown_bucket(cd)
    cd_model = str((cd or {}).get('model') or '').strip() if isinstance(cd, dict) else ''
    cd_scope = _cooldown_scope(cd)
    wb_non_paid = _workbuddy_non_paid_model_matcher(db, engine_s, account_id, target_d)
    spec: dict[str, Any] = {
        'mode': 'exact',
        'source': 'cooldown',
        'since_ts': float(until) - float(window_sec),
        'until_ts': float(until),
        'window_sec': window_sec_out,
        'window_hours': round(float(window_sec) / 3600.0, 6),
        'window_label': _cycle_window_label(window_sec, cooldown=True),
    }
    if cd_scope != 'account':
        # 单模型/模型组 429：优先按条目 scope 判定，兼容 bucket=all 但仅限单模型的场景。
        spec['scope'] = 'model'
        spec['model'] = cd_model or bucket
        spec['bucket'] = bucket
        account_wide_bucket = str(
            af.get_engine_cooldown_policy(engine_s).get('account_wide_bucket') or 'all'
        ).replace(':', '_') or 'all'
        if bucket != account_wide_bucket:
            base_matcher = (
                lambda m, eng=engine_s, b=bucket, cm=cd_model:
                af.model_bucket(eng, str(m or '')) == b
                or (bool(cm) and str(m or '').strip().lower() == cm.lower())
            )
        elif cd_model:
            # all 桶但 scope=model（如 Claude haiku / AGY 未分组模型）：只精确匹配该模型。
            base_matcher = (
                lambda m, cm=cd_model:
                str(m or '').strip().lower() == cm.lower()
            )
        else:
            base_matcher = (
                lambda m, eng=engine_s, b=bucket:
                af.model_bucket(eng, str(m or '')) == b
            )
        if wb_non_paid is not None:
            spec['model_matcher'] = (
                lambda m, bm=base_matcher, np=wb_non_paid:
                bool(bm(m) and np(m))
            )
        else:
            spec['model_matcher'] = base_matcher
    else:
        # 全账号冷却：非 WorkBuddy 聚合全部模型；WorkBuddy 剔除扣积分付费模型，仅统计限免模型。
        spec['scope'] = 'account'
        spec['model'] = ''
        spec['bucket'] = 'all'
        if wb_non_paid is not None:
            spec['model_matcher'] = wb_non_paid
    return spec


def _resolve_account_cycle_spec(
    engine: str,
    target: Any,
    cooldowns: Any,
    expired_cooldown_until: Any,
    now: Any,
    *,
    db: Any = None,
    account_id: str = '',
) -> dict[str, Any] | None:
    """按三档自适应判定账号 429 限流周期窗口：精确冷却/配额窗、滚动 24h 预估、无周期。"""
    now_f = _cycle_to_float(now)
    if now_f is None:
        now_f = time.time()
    engine_s = str(engine or '')
    target_d = target if isinstance(target, dict) else {}
    wb_non_paid = _workbuddy_non_paid_model_matcher(db, engine_s, account_id, target_d)
    active: list[tuple[dict[str, Any], float]] = []
    expired_until: float | None = None
    if isinstance(cooldowns, (list, tuple)):
        for cd in cooldowns:
            if not isinstance(cd, dict):
                continue
            # WorkBuddy 积分耗尽条目（scope=credits）并非 429 限流冷却，不参与 429 周期窗口或起算下界。
            if (_cooldown_scope(cd) == 'credits'
                    or af.is_workbuddy_credits_exhausted_entry(
                        db, engine_s, cd, account_id=account_id)):
                continue
            until = _cycle_to_float(cd.get('until'))
            if until is None:
                continue
            if until > now_f:
                active.append((cd, until))
            elif (str(cd.get('kind') or '') != 'rate_limit'
                  and until > now_f - 86400.0
                  and (expired_until is None or until > expired_until)):
                expired_until = until
    arg_expired = _cycle_to_float(expired_cooldown_until)
    if arg_expired is not None and now_f - 86400.0 < arg_expired < now_f:
        if expired_until is None or arg_expired > expired_until:
            expired_until = arg_expired

    # 档位 A(a)：存在活跃冷却，优先 429/额度耗尽桶；整号冷却优先于单模型冷却。
    if active:
        preferred = [
            (cd, until) for cd, until in active
            if cd.get('is_429') is not False or str(cd.get('kind') or '') == 'exhausted'
        ]
        pool = preferred or active
        _chosen_cd, until = max(pool, key=lambda item: (
            1 if _cooldown_scope(item[0]) == 'account' else 0,
            item[1],
            1 if item[0].get('is_429') is True else 0,
            1 if str(item[0].get('kind') or '') == 'exhausted' else 0,
        ))
        return _build_cooldown_cycle_spec(
            engine_s, target_d, _chosen_cd, until, db=db, account_id=account_id,
        )

    # 档位 A(b)：无活跃冷却，但配额卡含有效未来重置时间且可识别窗口时长，优先最短主周期窗。
    windows = target_d.get('windows')
    candidates: list[tuple[float, int, float, dict[str, Any]]] = []
    if isinstance(windows, (list, tuple)):
        for win in windows:
            if not isinstance(win, dict):
                continue
            reset_ts = _cycle_window_reset_ts(win)
            if reset_ts is None or reset_ts <= now_f:
                continue
            duration = _cycle_window_duration_sec(win)
            if duration is None or duration <= 0:
                continue
            candidates.append((
                float(duration),
                0 if win.get('is_primary') else 1,
                reset_ts,
                win,
            ))
    if candidates:
        candidates.sort(key=lambda item: (item[0], item[1], item[2]))
        duration, _primary_rank, reset_ts, _win = candidates[0]
        window_sec_out = int(duration) if float(duration).is_integer() else duration
        win_spec: dict[str, Any] = {
            'mode': 'exact',
            'source': 'quota_window',
            'since_ts': float(reset_ts) - float(duration),
            'until_ts': float(reset_ts),
            'window_sec': window_sec_out,
            'window_hours': round(float(duration) / 3600.0, 6),
            'window_label': _cycle_window_label(duration, cooldown=False),
            'scope': 'account',
            'model': '',
            'bucket': 'all',
        }
        if wb_non_paid is not None:
            win_spec['model_matcher'] = wb_non_paid
        return win_spec

    # 档位 B：WorkBuddy 国际站未显式登出且无精确周期，按近 24h 滚动窗口预估（仅统计限免模型，剔除付费积分模型）。
    # 兼容双引擎名：国际站账号可能以 engine=workbuddy + site=International 出现。
    site_s = str(target_d.get('site') or '').strip().lower()
    is_workbuddy_intl = bool(
        engine_s == 'workbuddy_intl'
        or (engine_s == 'workbuddy' and site_s in ('international', 'intl'))
    )
    if is_workbuddy_intl and target_d.get('logged_in') is not False:
        since_ts = now_f - 86400.0
        if expired_until is not None and since_ts < expired_until < now_f:
            since_ts = expired_until
        est_spec: dict[str, Any] = {
            'mode': 'estimated',
            'source': 'rolling_24h',
            'since_ts': since_ts,
            'until_ts': None,
            'window_sec': 86400,
            'window_hours': 24.0,
            'window_label': '近 24h（预估周期）',
            'scope': 'account',
            'model': '',
            'bucket': 'all',
        }
        if wb_non_paid is not None:
            est_spec['model_matcher'] = wb_non_paid
        return est_spec

    # 档位 C：自定义 API、未登录或无窗口无冷却账号不提供周期用量。
    return None


def build_api_app(
    db: HubDatabase,
    exit_router: LocalExitProxyRouter,
    runner: ThreadRunManager,
    wb_checkin: WorkBuddyCheckinManager | None = None,
    pc_bridge: PCBridgeManager | None = None,
    dots: Any = None,
    extensions: EngineExtensionRegistry | None = None,
    push_hub: Any = None,
    im_hub: Any = None,
    reminder_service: Any = None,
    relay_service: Any = None,
    action_gate: Any = None,
    spaces_mgr: Any = None,
    event_mgr: Any = None,
    connector_vault: Any = None,
    pty_pool: Any = None,
) -> FastAPI:
    # 默认 JSON 响应改走 orjson 快速编码；显式 JSONResponse 返回保持原样。
    app = FastAPI(title="CrewDeck Remote Hub", docs_url=None, redoc_url=None, openapi_url=None,
                  default_response_class=FastORJSONResponse)
    # 阶段四：局域网 / Tailscale 手机扫码配对管理器（默认关闭，仅 local 模式可开启）。
    lan_pairing = LanPairingManager()
    app.state.lan_pairing = lan_pairing
    # 阶段六：浏览器观察窗快照存储（按会话落盘，路由保持既有 /api 鉴权守卫）。
    browser_preview_store = BrowserPreviewStore()
    app.state.browser_preview_store = browser_preview_store
    whois_cache = TailscaleWhoisCache()
    whois_snapshots = {}
    checkin_mgr = wb_checkin or WorkBuddyCheckinManager(db=db, exit_router=exit_router)
    ext_registry = extensions or EngineExtensionRegistry()
    # 启动时幂等为所有启用自动分配的引擎补齐账号固定出口，防止重启后漂移。
    try:
        ea.ensure_account_exits(db)
    except Exception:
        pass
    # 兼容未显式注入注册表的调用方：签到管理仍需登记，排空时统一停止且不重复停止。
    if ext_registry.get('workbuddy_checkin') is None:
        ext_registry.register('workbuddy_checkin', checkin_mgr)
    bridge_mgr = pc_bridge or PCBridgeManager(db=db, runner=runner)
    # S8：出口表配置变更后关闭相关常驻池（保持 reload_exits 同步签名不变）。
    try:
        _orig_reload_exits = exit_router.reload_exits
        if callable(_orig_reload_exits) and not getattr(_orig_reload_exits, '_cli_pool_aware', False):
            def _pool_aware_reload_exits(*args, **kwargs):
                result = _orig_reload_exits(*args, **kwargs)
                try:
                    loop = asyncio.get_running_loop()
                    loop.create_task(close_cli_pools())
                except RuntimeError:
                    pass
                return result
            _pool_aware_reload_exits._cli_pool_aware = True
            exit_router.reload_exits = _pool_aware_reload_exits
    except Exception:
        pass

    def _pc_agent_auth_host_id(token: str) -> str | None:
        """兼容新旧设备令牌校验，并提取新接口返回的绑定 host_id。"""
        authenticate = getattr(bridge_mgr, "authenticate_sync_token", None)
        if callable(authenticate):
            result = authenticate(token)
            if result is None or result is False:
                return None
            if isinstance(result, dict):
                if result.get("ok") is False:
                    return None
                host_id = result.get("host_id") or result.get("bound_host_id") or ""
            elif isinstance(result, (tuple, list)):
                if not result or result[0] is False:
                    return None
                host_id = result[0] if len(result) == 1 else result[1]
            else:
                host_id = result
            return str(host_id or "").strip()
        return "" if bridge_mgr.verify_sync_token(token) else None
    # 初始化常驻主动任务管理器；若并发落盘期模块暂不可用则兼容置空并在路由访问时惰性挂载
    if dots is not None:
        dots_mgr = dots
    else:
        try:
            from .proactive_dots import ProactiveDotsManager
            dots_mgr = ProactiveDotsManager(db=db, runner=runner)
        except Exception:
            dots_mgr = None
    app.state.dots = dots_mgr
    # 长任务提醒与跨会话接力服务：显式注入优先（生产由 app.py 装配并随 lifespan 启停）；
    # 缺省时基于 db/runner/push_hub 惰性实例化，模块暂不可用则安全跳过，
    # 确保旧调用方（含既有单测直接 build_api_app(db, router, runner)）无需改动即可挂载新路由。
    if reminder_service is None:
        try:
            from .reminder_engine import LongTaskReminderService
            reminder_service = LongTaskReminderService(db, runner, push_hub)
        except Exception:
            reminder_service = None
    if relay_service is None:
        try:
            from .relay_engine import ThreadRelayService
            relay_service = ThreadRelayService(db, runner, push_hub=push_hub,
                                               reminder_service=reminder_service)
        except Exception:
            relay_service = None
    app.state.reminder_service = reminder_service
    app.state.relay_service = relay_service
    # ------------------------------------------------------------------
    # W2-D：Agent OS 五大模块薄装配 —— 未显式传入时基于 db 安全构建默认实例，
    # 既有调用方（含旧单测直接 build_api_app(db, router, runner)）零改动即自动启用。
    # ------------------------------------------------------------------
    if connector_vault is None:
        try:
            connector_vault = ConnectorVault()
        except Exception:
            connector_vault = None
    if action_gate is None:
        try:
            action_gate = ActionGateManager(
                db,
                # 广播与推送优先复用运行器的全局 WS 广播与统一推送底座
                broadcast_fn=getattr(runner, 'broadcast_global', None),
                push_hub=push_hub,
            )
        except Exception:
            action_gate = None
    # 运行器与路由层必须共享同一审批闸门实例，保证引擎挂起等待、WS/IM 推送与
    # /api/approvals/{id}/approve(grant_session=True) 会话白名单写入完全一致。
    try:
        runner.action_gate = action_gate
    except Exception:
        pass
    if spaces_mgr is None:
        try:
            spaces_mgr = SpacesManager(
                db, broadcast_fn=getattr(runner, 'broadcast_global', None))
        except Exception:
            spaces_mgr = None
    if event_mgr is None and connector_vault is not None:
        try:
            event_mgr = EventTriggerManager(
                db, connector_vault,
                runner=runner,
                action_gate=action_gate,
                spaces_core=spaces_mgr,
                push_hub=push_hub,
            )
        except Exception:
            event_mgr = None
    # IM 通道管理器复用同一份审批闸门：IM 侧动作也统一走 action_gate 审批。
    if im_hub is not None and action_gate is not None:
        try:
            setattr(im_hub, 'action_gate', action_gate)
        except Exception:
            pass  # 个别管理器使用 __slots__ 等受限结构时静默跳过，不阻断装配
    # 挂载到 app.state 供 lifespan 与其他模块读取
    app.state.connector_vault = connector_vault
    app.state.action_gate = action_gate
    app.state.spaces_mgr = spaces_mgr
    app.state.event_mgr = event_mgr
    pty_pool_mgr = pty_pool if pty_pool is not None else PersistentPtyPool(
        exit_router=exit_router,
        session_factory=lambda **kwargs: InteractivePtySession(**kwargs),
    )
    app.state.pty_pool = pty_pool_mgr
    control = DrainControl(runner, bridge_mgr, checkin_mgr, dots=dots_mgr,
                           extensions=ext_registry, event_mgr=event_mgr)
    mount_control(app, control)

    def _enrich_thread(runner_arg, thread):
        # 路由层统一复用跨槽待回答合并，避免标已读、改名、暂搁等辅助广播覆盖旧槽状态。
        return _enrich_thread_with_control(runner_arg, thread, control)

    def _ensure_turn_outcome(thread):
        """保留 inbox_core 已产出的完整终态；缺失时按同一规则补齐，绝不投影成旧四字段。"""
        if not isinstance(thread, dict):
            return thread
        outcome = thread.get('turn_outcome')
        if isinstance(outcome, dict) and _TURN_OUTCOME_FIELDS <= outcome.keys():
            return thread
        return inbox_core.decorate(db, [thread])[0]

    def _thread_payload(thread):
        return _ensure_turn_outcome(_enrich_thread(runner, thread))

    def _broadcast_thread_state(thread, **extra):
        runner.broadcast_global(dict(type='thread_state', thread=_ensure_turn_outcome(thread), **extra))

    class _TitleRunnerProxy:
        """让标题模块复用路由层跨槽感知的 enrich 与广播，其他运行器能力保持透传。"""

        def __getattr__(self, name):
            return getattr(runner, name)

        def enrich_thread_state(self, thread):
            return _enrich_thread_with_control(runner, thread, control)

    title_runner = _TitleRunnerProxy()
    quota_inspector = QuotaInspector(exit_router=exit_router, db=db, wb_checkin=checkin_mgr,
                                     extensions=ext_registry)
    # 自定义渠道远端额度改为真 SWR：后台单飞刷新，完成后通过全局 WS 广播轻量通知。
    _remote_quota_store = getattr(quota_inspector, 'remote_quota_store', None)
    if _remote_quota_store is not None and callable(getattr(_remote_quota_store, 'enable_swr', None)):
        def _broadcast_remote_quota_refreshed(provider_id, _result=None):
            try:
                broadcast = getattr(runner, 'broadcast_global', None)
                if callable(broadcast):
                    broadcast({'type': 'usage_quotas_refreshed', 'provider_id': str(provider_id)})
            except Exception:
                pass

        def _save_remote_quota_snapshot(payload):
            try:
                db.set_setting('provider_remote_quotas_snapshot', payload)
            except Exception:
                pass

        try:
            _remote_quota_store.enable_swr(
                on_refresh=_broadcast_remote_quota_refreshed,
                snapshot_loader=lambda: db.get_setting('provider_remote_quotas_snapshot'),
                snapshot_saver=_save_remote_quota_snapshot,
            )
        except Exception:
            pass
    multi_account_quotas_cache: dict[Any, tuple[float, list[dict[str, Any]]]] = {}
    # 多账号配额缓存写入优先级（普通=0、force=True=1、live_agy=True=2）与单调写入序号。
    multi_account_quotas_rank: dict[Any, tuple[int, int]] = {}
    multi_account_write_seq = 0
    # 多账号后台刷新单飞登记：同一账户组合只保留一笔在途刷新，避免并发请求重复探测远端。
    multi_account_bg_tasks: dict[Any, asyncio.Task[Any]] = {}
    # 记录当前单飞任务是否强刷；普通任务在途时允许另起强刷，避免手动刷新被旧预热截流。
    multi_account_bg_force: dict[Any, bool] = {}
    # 主配额卡与自定义渠道远端额度的后台强刷单飞登记，统一纳入退出清理。
    usage_quota_bg_tasks: dict[str, asyncio.Task[Any]] = {}

    # 多账号配额脱敏快照持久化：蓝绿重启后先水合旧快照，避免冷启动同步探测全部账号。
    MULTI_ACCOUNT_QUOTA_SNAPSHOT_SETTING = 'multi_account_quotas_snapshot'
    _SENSITIVE_SNAPSHOT_KEY_HINTS = (
        'api_key', 'apikey', 'token', 'cookie', 'secret', 'password',
        'authorization', 'credential', 'session',
    )
    persisted_multi_account_quotas: dict[Any, tuple[float, list[dict[str, Any]]]] = {}
    multi_snapshot_loaded = {'done': False, 'initialized': False}
    multi_snapshot_db_updated_at = {'value': 0.0}

    def _multi_snapshot_meta() -> tuple[Any, float]:
        getter = getattr(db, 'get_setting_with_meta', None)
        if callable(getter):
            try:
                raw, updated_at = getter(MULTI_ACCOUNT_QUOTA_SNAPSHOT_SETTING)
                return raw, float(updated_at or 0.0)
            except Exception:
                pass
        try:
            return db.get_setting(MULTI_ACCOUNT_QUOTA_SNAPSHOT_SETTING), 0.0
        except Exception:
            return None, 0.0

    def _sanitize_quota_snapshot(value: Any, depth: int = 0) -> Any:
        if depth > 8:
            return None
        if isinstance(value, dict):
            cleaned: dict[str, Any] = {}
            for raw_key, raw_value in value.items():
                key = str(raw_key)
                lowered = key.lower()
                if any(hint in lowered for hint in _SENSITIVE_SNAPSHOT_KEY_HINTS):
                    continue
                cleaned[key] = _sanitize_quota_snapshot(raw_value, depth + 1)
            return cleaned
        if isinstance(value, (list, tuple)):
            return [_sanitize_quota_snapshot(item, depth + 1) for item in value]
        if value is None or isinstance(value, (str, int, float, bool)):
            return value
        return str(value)

    def _quota_key_record(c_key: Any) -> dict[str, Any]:
        engine, items, active = c_key
        return {
            'engine': str(engine),
            'items': [[str(item_id), str(name)] for item_id, name in items],
            'active': str(active),
        }

    def _quota_key_from_record(record: Any) -> Any:
        if not isinstance(record, dict):
            return None
        engine = str(record.get('engine') or '')
        raw_items = record.get('items') or []
        items: list[tuple[str, str]] = []
        for item in raw_items:
            if isinstance(item, (list, tuple)) and len(item) >= 2:
                items.append((str(item[0]), str(item[1])))
        if not engine:
            return None
        return (engine, tuple(items), str(record.get('active') or ''))

    def _parse_persisted_quota_snapshot(raw: Any) -> dict[Any, tuple[float, list[dict[str, Any]]]]:
        result: dict[Any, tuple[float, list[dict[str, Any]]]] = {}
        if not isinstance(raw, dict):
            return result
        entries = raw.get('entries')
        if not isinstance(entries, list):
            return result
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            key = _quota_key_from_record(entry)
            if key is None:
                continue
            raw_cards = entry.get('cards')
            if not isinstance(raw_cards, list):
                continue
            cards = [_sanitize_quota_snapshot(card) for card in raw_cards]
            cards = [card for card in cards if isinstance(card, dict)]
            try:
                ts = float(entry.get('ts') or 0.0)
            except (TypeError, ValueError):
                ts = 0.0
            result[key] = (ts, cards)
        return result

    def _load_persisted_quota_snapshots(*, force: bool = False) -> bool:
        """从数据库水合多账号快照；落库 updated_at 更新时立即穿透到内存缓存。"""
        raw, meta_ts = _multi_snapshot_meta()
        if (not force and multi_snapshot_loaded['done']
                and meta_ts <= multi_snapshot_db_updated_at['value']):
            return False
        parsed = _parse_persisted_quota_snapshot(raw)
        first_load = not multi_snapshot_loaded['initialized']
        multi_snapshot_loaded['done'] = True
        multi_snapshot_loaded['initialized'] = True
        if first_load or force:
            for key, value in parsed.items():
                persisted_multi_account_quotas.setdefault(key, value)
        else:
            # 其他实例写入了更新的持久化版本：以数据库快照为准重水合内存缓存。
            persisted_multi_account_quotas.clear()
            persisted_multi_account_quotas.update(parsed)
            for key in list(multi_account_quotas_cache):
                if key not in parsed:
                    multi_account_quotas_cache.pop(key, None)
                    multi_account_quotas_rank.pop(key, None)
            for key, (wall_ts, cards) in parsed.items():
                age = max(0.0, time.time() - float(wall_ts or 0.0))
                multi_account_quotas_cache[key] = (
                    time.monotonic() - age,
                    [dict(card) for card in cards if isinstance(card, dict)],
                )
                multi_account_quotas_rank[key] = (0, multi_account_write_seq)
        multi_snapshot_db_updated_at['value'] = max(
            multi_snapshot_db_updated_at['value'], float(meta_ts or 0.0))
        return True

    def _save_persisted_quota_snapshots() -> None:
        entries = []
        for key, (ts, cards) in persisted_multi_account_quotas.items():
            record = _quota_key_record(key)
            record['ts'] = float(ts)
            record['cards'] = cards
            entries.append(record)
        try:
            db.set_setting(
                MULTI_ACCOUNT_QUOTA_SNAPSHOT_SETTING,
                {'version': 1, 'entries': entries},
            )
            _raw, meta_ts = _multi_snapshot_meta()
            if meta_ts > 0:
                multi_snapshot_db_updated_at['value'] = max(
                    multi_snapshot_db_updated_at['value'], float(meta_ts))
        except Exception:
            pass

    def _valid_multi_account_quota_keys() -> set[Any]:
        valid: set[Any] = set()
        for eng_name in ENGINE_SPECS:
            try:
                grp = ea.accounts(db, eng_name)
            except Exception:
                continue
            if len(list(grp.get('items') or [])) > 1:
                valid.add(account_quota_key(eng_name, grp))
        return valid

    def _persist_multi_account_quotas_snapshot(c_key: Any, cards: list[dict[str, Any]]) -> None:
        try:
            _load_persisted_quota_snapshots()
            sanitized_cards = _sanitize_quota_snapshot(cards)
            if not isinstance(sanitized_cards, list):
                sanitized_cards = []
            sanitized_cards = [card for card in sanitized_cards if isinstance(card, dict)]
            persisted_multi_account_quotas[c_key] = (time.time(), sanitized_cards)
            valid_keys = _valid_multi_account_quota_keys()
            valid_keys.add(c_key)
            for stale_key in [key for key in persisted_multi_account_quotas if key not in valid_keys]:
                persisted_multi_account_quotas.pop(stale_key, None)
            # 重新读取最新持久化内容并按时间戳合并，避免并发写入互相覆盖。
            try:
                latest_raw, _latest_meta = _multi_snapshot_meta()
                latest = _parse_persisted_quota_snapshot(latest_raw)
            except Exception:
                latest = {}
            for key, (ts, card_list) in latest.items():
                if key not in valid_keys or key == c_key:
                    continue
                current = persisted_multi_account_quotas.get(key)
                if current is None or ts > current[0]:
                    persisted_multi_account_quotas[key] = (ts, card_list)
            _save_persisted_quota_snapshots()
        except Exception:
            pass

    def _hydrate_multi_account_quota(c_key: Any):
        _load_persisted_quota_snapshots()
        cached = multi_account_quotas_cache.get(c_key)
        if cached is not None:
            return cached
        saved = persisted_multi_account_quotas.get(c_key)
        if saved is None:
            return None
        wall_ts, cards = saved
        age = max(0.0, time.time() - float(wall_ts or 0.0))
        entry = (
            time.monotonic() - age,
            [dict(card) for card in cards if isinstance(card, dict)],
        )
        multi_account_quotas_cache[c_key] = entry
        multi_account_quotas_rank[c_key] = (0, multi_account_write_seq)
        return entry

    quota_cache_versions = dict.fromkeys(ENGINE_SPECS, 0)

    def invalidate_account_quota_cache(engine=None):
        for key in tuple(multi_account_quotas_cache):
            if engine is None or key[0] == engine:
                del multi_account_quotas_cache[key]
                multi_account_quotas_rank.pop(key, None)
        # 受影响引擎的在途后台刷新只摘除登记、不主动取消：fetch_account_quotas 自带版本守卫，
        # 旧结果不会写回；保留在途探测也可被随后调度复用，避免取消共享中的远端请求。
        for key in tuple(multi_account_bg_tasks):
            if engine is None or key[0] == engine:
                multi_account_bg_tasks.pop(key, None)
                multi_account_bg_force.pop(key, None)
        # 同步丢弃持久化旧快照，避免失效后又被重新水合或重启恢复。
        _load_persisted_quota_snapshots()
        removed_snapshot = False
        for key in tuple(persisted_multi_account_quotas):
            if engine is None or key[0] == engine:
                persisted_multi_account_quotas.pop(key, None)
                removed_snapshot = True
        if removed_snapshot:
            _save_persisted_quota_snapshots()
        for name in ([engine] if engine else list(quota_cache_versions)):
            quota_cache_versions[name] = quota_cache_versions.get(name, 0) + 1

    def account_quota_key(engine, group):
        return (engine, tuple((str(it["id"]), str(it.get("name"))) for it in group["items"]),
                str(group.get("active") or ea.DEFAULT))

    async def fetch_account_quotas(key, *, force=False, live_agy=False):
        nonlocal multi_account_write_seq
        version = quota_cache_versions.setdefault(key[0], 0)
        before = multi_account_quotas_cache.get(key)
        # 本轮写入优先级：live_agy 最高，其次强刷，普通刷新最低。
        rank = 2 if live_agy else (1 if force else 0)
        cards = await quota_inspector.inspect_engine_accounts(key[0], force=force, live_agy=live_agy)
        latest = multi_account_quotas_cache.get(key)
        latest_rank = multi_account_quotas_rank.get(key, (0, 0))
        # 较早的请求完成时，按优先级决定是否沿用期间已经提交的新结果。
        if latest is not None and latest is not before and not live_agy:
            if rank == 0:
                # 普通刷新期间有任何更新提交都沿用它，避免回退到更旧的结果。
                return latest[1]
            if latest_rank[0] > rank:
                # 强刷期间已写入更高优先级的 live_agy 结果，不做降级覆盖。
                return latest[1]
            # 强刷期间只结束了普通后台刷新时，保留并写回自己的强刷结果。
        if version == quota_cache_versions.get(key[0], 0):
            multi_account_write_seq += 1
            multi_account_quotas_cache[key] = (time.monotonic(), cards)
            multi_account_quotas_rank[key] = (rank, multi_account_write_seq)
            _persist_multi_account_quotas_snapshot(key, cards)
        return cards

    def _update_multi_account_cache_card(engine: str, card: dict[str, Any]) -> None:
        """单账号刷新成功后原位更新多账号缓存，不触发其他账号远端探测。"""
        nonlocal multi_account_write_seq
        if not isinstance(card, dict):
            return
        try:
            group = ea.accounts(db, engine)
            items = list(group.get('items') or [])
            if len(items) <= 1:
                return
            c_key = account_quota_key(engine, group)
            entry = _hydrate_multi_account_quota(c_key)
            if entry is None:
                return
            account_id = str(card.get('account_id') or ea.active(db, engine))
            cards = [dict(item) for item in entry[1] if isinstance(item, dict)]
            replaced = False
            for index, item in enumerate(cards):
                if str(item.get('account_id') or '') == account_id:
                    merged = dict(item)
                    merged.update(card)
                    merged['account_id'] = account_id
                    cards[index] = merged
                    replaced = True
                    break
            if not replaced:
                merged = dict(card)
                merged.setdefault('account_id', account_id)
                cards.append(merged)
            multi_account_write_seq += 1
            multi_account_quotas_cache[c_key] = (time.monotonic(), cards)
            multi_account_quotas_rank[c_key] = (1, multi_account_write_seq)
            _persist_multi_account_quotas_snapshot(c_key, cards)
        except Exception:
            pass

    def _invalidate_quota_caches() -> None:
        """统一清理配额探测器缓存与多账号汇总短效缓存。"""
        quota_inspector.invalidate_cache()
        invalidate_account_quota_cache()

    def _invalidate_workbuddy_site_cache_safe(account_id: Any = None) -> None:
        """安全调用 W2 的 WorkBuddy 站点识别缓存失效入口，兼容模块未提供该函数。"""
        invalidator = getattr(ea, 'invalidate_workbuddy_site_cache', None)
        if not callable(invalidator):
            return
        try:
            if account_id not in (None, ''):
                invalidator(account_id=str(account_id))
            else:
                invalidator()
        except TypeError:
            try:
                if account_id not in (None, ''):
                    invalidator(str(account_id))
                else:
                    invalidator()
            except Exception:
                pass
        except Exception:
            pass

    # 自动切号：向运行器注入配额探测器与切号回调，保证切号后额度缓存同步失效。
    runner.quota_inspector = quota_inspector

    def _on_auto_account_switched(switched_engine: str) -> None:
        invalidate_account_quota_cache(switched_engine)
        quota_inspector.invalidate_cache()

    runner.on_account_switched_hook = _on_auto_account_switched
    # 直接调用 build_api_app 的入口与测试不经过 create_app，这里补绑使用中签到钩子。
    if getattr(runner, 'on_engine_used_hook', None) is None and callable(getattr(checkin_mgr, 'on_engine_used', None)):
        runner.on_engine_used_hook = checkin_mgr.on_engine_used
    # 后台自动或使用中签到成功后失效配额缓存：先调用既有回调链，再清空本引擎的配额缓存。
    _prev_claimed = getattr(checkin_mgr, 'on_checkin_claimed', None)

    def _resolve_checkin_engine(acct: str | None, engine: str | None = None) -> str:
        """合法显式引擎优先，其次按账号站点归属或真实凭据站点识别。"""
        if engine in ('workbuddy', 'workbuddy_intl'):
            return engine
        if acct:
            domestic_ids = {str(row.get('id') or '') for row in ea.accounts(db, 'workbuddy').get('items') or []}
            intl_ids = {str(row.get('id') or '') for row in ea.accounts(db, 'workbuddy_intl').get('items') or []}
            if acct in intl_ids and acct not in domestic_ids:
                return 'workbuddy_intl'
            return _resolve_engine(db, acct)
        return 'workbuddy'

    def _on_workbuddy_claimed(*args: Any, engine: str | None = None) -> None:
        if callable(_prev_claimed):
            _prev_claimed(*args)
        # 管理器兼容单参回调时未显式传引擎，按账号实际站点推导并失效双站缓存。
        acct = str(args[0] or ea.DEFAULT) if args else ea.active(db, 'workbuddy')
        target_engine = _resolve_checkin_engine(acct, engine)
        for eng in ('workbuddy', 'workbuddy_intl') if target_engine == 'workbuddy' else (target_engine,):
            invalidate_account_quota_cache(eng)
        quota_inspector.invalidate_cache()

    checkin_mgr.on_checkin_claimed = _on_workbuddy_claimed
    usage_gateways = Snapshot('usage_gateways', 60, db)
    gb.register_gateway_routes(app, db, runner, quota_inspector, exit_router, usage_gateways)

    quota_prefetch_tasks: set[asyncio.Task[None]] = set()
    agy_prefetch_accounts: set[str] = set()

    async def prefetch_agy(used_model: str | None) -> None:
        account = ea.active(db, 'agy')
        if account in agy_prefetch_accounts or not quota_inspector.agy_refresh_due(max_age=90.0):
            return
        agy_prefetch_accounts.add(account)
        try:
            await quota_inspector.query_agy_quota_now(model=used_model)
            invalidate_account_quota_cache("agy")
        finally:
            agy_prefetch_accounts.discard(account)

    async def prefetch_quotas(engine: str, used_model: str | None,
                              account: str | None = None) -> None:
        await asyncio.sleep(0.5)
        if control.draining:
            return
        if engine not in ENGINE_SPECS:
            return
        # 每轮结束只刷新本轮引擎与本轮账号（AGY 带本轮模型），绝不触发全引擎强刷。
        with ea.bound(db, fresh=True):
            target_account = (str(account).strip() if account not in (None, '')
                              else ea.active(db, engine))
            try:
                card = await quota_inspector.refresh_engine_quota(
                    engine,
                    model=used_model if engine == 'agy' else None,
                    account=target_account,
                )
            except asyncio.CancelledError:
                raise
            except Exception:
                card = None
            if not control.draining and isinstance(card, dict):
                if engine == 'agy':
                    invalidate_account_quota_cache(engine)
                else:
                    _update_multi_account_cache_card(engine, card)
                try:
                    runner.broadcast_global({
                        'type': 'usage_quota_updated',
                        'engine': engine,
                        'card': usage_core.sanitize_quota_card_for_broadcast(card),
                    })
                except Exception:
                    pass
        if not control.draining:
            runner.broadcast_global({'type': 'usage_updated'})

    def schedule_quota_prefetch(engine: str, used_model: str | None,
                                account: str | None = None) -> None:
        if runner.on_turn_done_hook is not schedule_quota_prefetch or control.draining:
            return
        task = asyncio.create_task(prefetch_quotas(engine, used_model, account))
        quota_prefetch_tasks.add(task)

        def finished(done):
            quota_prefetch_tasks.discard(done)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(finished)

    async def stop_quota_prefetch() -> None:
        runner.on_turn_done_hook = None
        tasks = tuple(quota_prefetch_tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await quota_inspector.cancel_pending_refreshes()
        _remote_store = getattr(quota_inspector, 'remote_quota_store', None)
        _cancel_remote = getattr(_remote_store, 'cancel_pending', None)
        if callable(_cancel_remote):
            try:
                result = _cancel_remote()
                if inspect.isawaitable(result):
                    await result
            except Exception:
                pass

    app.state.schedule_quota_prefetch = schedule_quota_prefetch
    app.state.stop_quota_prefetch = stop_quota_prefetch

    def _schedule_bg_multi_refresh(eng_name: str, c_key: Any, *, force: bool = False):
        """调度多账号配额后台刷新；同组合单飞，强刷可绕过普通预热任务。"""
        if control.draining:
            return None
        existing = multi_account_bg_tasks.get(c_key)
        if (existing is not None and not existing.done()
                and (not force or multi_account_bg_force.get(c_key, False))):
            # 普通请求复用任意在途任务；强刷请求只复用已有的强刷任务。
            return existing

        async def _bg_job():
            try:
                cards = await fetch_account_quotas(c_key, force=force)
            except asyncio.CancelledError:
                raise
            except Exception:
                return None
            try:
                broadcast = getattr(runner, 'broadcast_global', None)
                if callable(broadcast):
                    broadcast({
                        'type': 'usage_quotas_refreshed',
                        'engine': eng_name,
                        'forced': bool(force),
                    })
            except Exception:
                pass
            return cards

        bg_task = asyncio.create_task(_bg_job())
        multi_account_bg_tasks[c_key] = bg_task
        multi_account_bg_force[c_key] = bool(force)
        quota_prefetch_tasks.add(bg_task)

        def _finished(done: asyncio.Task[Any]) -> None:
            # 完成回调同时清理单飞登记与退出等待集合，并取回异常避免未消费告警。
            if multi_account_bg_tasks.get(c_key) is done:
                multi_account_bg_tasks.pop(c_key, None)
                multi_account_bg_force.pop(c_key, None)
            quota_prefetch_tasks.discard(done)
            if not done.cancelled():
                done.exception()

        bg_task.add_done_callback(_finished)
        return bg_task

    def _schedule_bg_quota_scope_refresh(scope: str):
        """将主配额卡、渠道远端额度或网关状态强刷放入后台单飞，并广播完成事件。"""
        if control.draining or scope not in ('quotas', 'providers', 'gateways'):
            return None
        existing = usage_quota_bg_tasks.get(scope)
        if existing is not None and not existing.done():
            return existing

        async def _bg_job():
            try:
                if scope == 'quotas':
                    await quota_inspector.get_all_quotas(force=True)
                elif scope == 'providers':
                    await quota_inspector.fetch_custom_provider_remote_quotas(force=True)
                else:
                    # 网关强刷在后台等待完整探测并写回共享快照，不阻塞主请求。
                    await usage_gateways.get(
                        lambda: None,
                        lambda: gb.usage_gateways_snapshot(db, force=True),
                        True,
                        warm_after=None,
                        auto_refresh=False,
                    )
            except asyncio.CancelledError:
                raise
            except Exception:
                return None
            try:
                broadcast = getattr(runner, 'broadcast_global', None)
                if callable(broadcast):
                    broadcast({'type': 'usage_quotas_refreshed', 'scope': scope, 'forced': True})
            except Exception:
                pass

        bg_task = asyncio.create_task(_bg_job())
        usage_quota_bg_tasks[scope] = bg_task
        quota_prefetch_tasks.add(bg_task)

        def _finished(done: asyncio.Task[Any]) -> None:
            if usage_quota_bg_tasks.get(scope) is done:
                usage_quota_bg_tasks.pop(scope, None)
            quota_prefetch_tasks.discard(done)
            if not done.cancelled():
                done.exception()

        bg_task.add_done_callback(_finished)
        return bg_task

    auth_mgr = auth_core.AuthManager(db)
    auth_mgr.bootstrap_initial_credentials()
    app.state.auth = auth_mgr

    def _is_admin_node(request_or_ws: Request | WebSocket) -> bool:
        peer_ip = request_or_ws.client.host if request_or_ws.client else ""
        return is_trusted_admin_node_request(peer_ip, request_or_ws.headers)

    def _local_direct_bypass(request_or_ws: Request | WebSocket) -> bool:
        """仅 local 模式且回环直连、无任何代理转发头时免口令放行，vps 模式永不生效。"""
        profile = _hub_config.get_runtime_profile()
        if profile != "local":
            return False
        if not _hub_config.get_runtime_capabilities(profile).get("allow_local_no_auth"):
            return False
        peer_ip = str((request_or_ws.client.host if request_or_ws.client else "") or "").strip()
        if peer_ip.startswith("[") and peer_ip.endswith("]"):
            peer_ip = peer_ip[1:-1]
        if peer_ip not in ("127.0.0.1", "::1"):
            return False
        headers = request_or_ws.headers
        # 只要出现代理转发头或受信节点头，就说明请求并非浏览器直连本机。
        for name in (
            "x-forwarded-for", "x-real-ip", "forwarded", "x-forwarded-host",
            "x-forwarded-proto", "x-forwarded-port",
            "x-tailai-admin-node", "x-crewdeck-admin-node",
        ):
            if headers.get(name) is not None:
                return False
        for value in headers.getlist("sec-fetch-site"):
            if any(token.strip().lower() == "cross-site" for token in value.split(",")):
                return False
        return True

    def _lan_pair_source_allowed(request_or_ws: Request | WebSocket) -> bool:
        """仅回环 / RFC1918 局域网 / Tailscale 来源允许使用局域网配对能力。"""
        if lan_pairing is None:
            return False
        peer_ip = request_or_ws.client.host if request_or_ws.client else ""
        peer_ip, xff, xri = _extract_client_ip(request_or_ws.headers, peer_ip)
        candidates = [peer_ip]
        if xff:
            candidates.extend(part.strip() for part in xff.split(",") if part.strip())
        if xri:
            candidates.append(xri.strip())
        candidates = [ip for ip in candidates if ip]
        if not candidates:
            return False
        return all(lan_pairing.is_lan_or_tailscale_ip(ip) for ip in candidates)

    def _lan_pair_local_source(request_or_ws: Request | WebSocket) -> bool:
        # vps 模式零放宽：任何配对网络/鉴权放行都仅在 local 模式生效。
        return (
            _hub_config.get_runtime_profile() == "local"
            and _lan_pair_source_allowed(request_or_ws)
        )

    def _lan_pair_cookie_valid(request_or_ws: Request | WebSocket) -> bool:
        if lan_pairing is None or not _lan_pair_local_source(request_or_ws):
            return False
        if not lan_pairing.enabled:
            return False
        token = request_or_ws.cookies.get(_LAN_PAIR_COOKIE_NAME, "")
        return bool(token) and lan_pairing.is_paired_session_valid(token)

    def _lan_pair_network_bypass(request: Request | WebSocket) -> bool:
        """local 模式下对局域网/Tailscale 配对流量放行网络层限制。

        - /api/lan-pairing/pair 仅在开关开启且来源合规时放行；
        - 已配对临时会话放行；
        - 携带已失效配对 Cookie 时仅放行到鉴权层返回 401，绝不因此解锁。
        """
        if not _lan_pair_local_source(request):
            return False
        path = request.url.path
        if path == "/api/lan-pairing/pair":
            return bool(lan_pairing is not None and lan_pairing.enabled)
        if _lan_pair_cookie_valid(request):
            return True
        return bool(request.cookies.get(_LAN_PAIR_COOKIE_NAME, ""))

    def _is_unlocked(request_or_ws: Request | WebSocket) -> bool:
        if _local_direct_bypass(request_or_ws):
            return True
        if _is_admin_node(request_or_ws):
            return True
        if _lan_pair_cookie_valid(request_or_ws):
            return True
        return auth_mgr.is_cookie_valid(request_or_ws.cookies.get(auth_core.AUTH_COOKIE_NAME, ""))

    browser_ws_connections: dict[int, dict[str, Any]] = {}

    def _register_browser_ws(websocket: WebSocket) -> dict[str, Any]:
        record = {
            "websocket": websocket,
            "token": websocket.cookies.get(auth_core.AUTH_COOKIE_NAME, ""),
            "admin_node": _is_admin_node(websocket),
            "local_bypass": _local_direct_bypass(websocket),
            "lan_pair_token": websocket.cookies.get(_LAN_PAIR_COOKIE_NAME, ""),
            "lan_paired": _lan_pair_cookie_valid(websocket),
            "session": None,
        }
        browser_ws_connections[id(websocket)] = record
        return record

    def _ws_lan_pair_still_valid(record: dict[str, Any]) -> bool:
        if not record.get("lan_paired"):
            return False
        token = str(record.get("lan_pair_token") or "")
        if not token or lan_pairing is None:
            return False
        return (
            _hub_config.get_runtime_profile() == "local"
            and bool(lan_pairing.enabled)
            and lan_pairing.is_paired_session_valid(token)
        )

    def _unregister_browser_ws(record: dict[str, Any]) -> None:
        browser_ws_connections.pop(id(record["websocket"]), None)

    async def _watch_browser_ws_auth(record: dict[str, Any]) -> None:
        websocket = record["websocket"]
        while True:
            await asyncio.sleep(1.0)
            if (record.get("admin_node") or record.get("local_bypass")
                    or auth_mgr.is_cookie_valid(record["token"])
                    or _ws_lan_pair_still_valid(record)):
                continue
            session = record.get("session")
            if session is not None:
                with suppress(Exception):
                    session.close()
            with suppress(Exception):
                await websocket.close(code=4401, reason="session revoked")
            return

    async def _close_browser_ws(*, token: str | None = None, all_sessions: bool = False) -> None:
        records = [
            record for record in tuple(browser_ws_connections.values())
            if not record.get("admin_node") and not record.get("local_bypass")
            and (all_sessions or (token is not None and record.get("token") == token))
        ]
        for record in records:
            browser_ws_connections.pop(id(record["websocket"]), None)
            session = record.get("session")
            if session is not None:
                with suppress(Exception):
                    session.close()

        async def _close_one(record: dict[str, Any]) -> None:
            with suppress(Exception):
                await record["websocket"].close(code=4401, reason="session revoked")

        if records:
            await asyncio.gather(*(_close_one(record) for record in records))

    def _client_ip_for_auth(request: Request) -> str:
        peer_ip, xff, xri = _extract_client_ip(request.headers, request.client.host if request.client else "")
        return resolve_client_ip(peer_ip, xff, xri)

    def _set_auth_cookie(request: Request, response: Response, token: str) -> None:
        if not token:
            response.delete_cookie(auth_core.AUTH_COOKIE_NAME)
            return
        response.set_cookie(
            auth_core.AUTH_COOKIE_NAME,
            token,
            max_age=auth_core.AUTH_COOKIE_MAX_AGE,
            httponly=True,
            samesite="lax",
            secure=request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https",
        )

    def _issue_lan_pair_cookie(request: Request, response: Response, session_token: str) -> None:
        if not session_token:
            response.delete_cookie(_LAN_PAIR_COOKIE_NAME)
            return
        response.set_cookie(
            _LAN_PAIR_COOKIE_NAME,
            session_token,
            max_age=auth_core.AUTH_COOKIE_MAX_AGE,
            httponly=True,
            samesite="lax",
            secure=request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https",
        )

    @app.middleware("http")
    async def tailnet_and_csrf_guard(request: Request, call_next: Any) -> Response:
        peer_ip = request.client.host if request.client else ""
        peer_ip, xff, xri = _extract_client_ip(request.headers, peer_ip)
        path = request.url.path
        lan_pair_bypass = _lan_pair_network_bypass(request)
        if not is_network_access_allowed(peer_ip, xff, xri) and not lan_pair_bypass:
            return JSONResponse({"error": "Forbidden: Tailscale internal network only"}, status_code=403)
        if path.startswith("/api/pc/agent/"):
            agent_tok = request.headers.get("x-crewdeck-pc-token") or request.headers.get("x-tailai-pc-token") or ""
            auth_host_id = _pc_agent_auth_host_id(agent_tok)
            if auth_host_id is None:
                return JSONResponse({"error": "Invalid PC sync token"}, status_code=401)
            request.state.pc_agent_host_id = auth_host_id
        elif path.startswith("/api/events/webhook/"):
            # 事件 webhook 回调：路由内部强制 HMAC-SHA256 / Bearer 验签，
            # 放行登录 Cookie 与同源写校验（外部回调方没有会话 Cookie 与 Origin）。
            pass
        else:
            if not _check_same_origin_write(request):
                return JSONResponse({"error": "Cross-site write request blocked"}, status_code=403)
            # 副屏只读监工守卫：命中只读上下文（请求头/Referer/Query/Cookie/局域网开关）的
            # 写操作一律 403，先于解锁检查执行；GET/HEAD/OPTIONS 与主站正常写零误伤。
            ro_resp = monitor_readonly_guard_response(request)
            if ro_resp is not None:
                return ro_resp
            public_client_read = request.method in ("GET", "HEAD") and (
                path == "/api/client/releases"
                or path == "/api/auth/desktop-bootstrap"
                or path.startswith("/api/client/tauri-updater/")
                or path.startswith("/api/client/download/")
            )
            lan_pair_route_allowed = (
                path == "/api/lan-pairing/pair"
                and _lan_pair_local_source(request)
                and lan_pairing is not None
                and bool(lan_pairing.enabled)
            )
            if (path.startswith("/api/") and not public_client_read
                    and path not in ("/api/health", "/api/auth/status", "/api/auth/login", "/api/auth/unlock")
                    and not lan_pair_route_allowed):
                if not _is_unlocked(request):
                    return JSONResponse({"error": "Locked", "locked": True}, status_code=401)

        response = await control.admit(request, call_next)
        if path == '/':
            response.headers['Cache-Control'] = 'no-cache'
        elif response.status_code == 200 and path.startswith('/static/') and ('v' in request.query_params or path.endswith(('.woff2','.woff','.ttf'))):
            response.headers['Cache-Control'] = 'public, max-age=31536000, immutable'
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "same-origin"
        return response

    def _desktop_bootstrap_allowed(request: Request) -> bool:
        """仅允许持有共享令牌的真实回环客户端，拒绝代理转发头伪造来源。"""
        expected = (os.environ.get('HUB_DESKTOP_BOOTSTRAP_TOKEN') or '').strip()
        client_host = request.client.host if request.client else ''
        if not expected or client_host not in ('127.0.0.1', '::1'):
            return False
        if any(name == 'forwarded' or name.startswith('x-forwarded-') or name == 'x-real-ip'
               for name in request.headers):
            return False
        authorization = request.headers.get('authorization', '')
        supplied = (authorization[7:].strip() if authorization.lower().startswith('bearer ') else
                    request.headers.get('x-tailai-desktop-bootstrap-token', '').strip())
        if not supplied:
            # Tauri 顶层跳转通过查询参数传递一次性引导令牌。
            supplied = (request.query_params.get('token') or '').strip()
        return hmac.compare_digest(supplied.encode('utf-8'), expected.encode('utf-8'))

    @app.get('/api/auth/desktop-bootstrap')
    async def api_auth_desktop_bootstrap(request: Request) -> RedirectResponse:
        if not _desktop_bootstrap_allowed(request):
            raise HTTPException(status_code=403, detail='Invalid desktop bootstrap request')
        redirect = RedirectResponse(url='/', status_code=302)
        redirect.headers['Cache-Control'] = 'no-store'
        if auth_mgr.is_password_required():
            _set_auth_cookie(request, redirect, auth_mgr.create_session_token())
        return redirect

    @app.get("/api/health")
    async def api_health() -> dict[str, Any]:
        status = control.status()
        payload = {"ok": True, "service": "tail-ai-hub", "ts": int(time.time())}
        # 单槽模式不暴露蓝绿槽位运维概念，仅双槽 blue/green 保持原有健康检查字段。
        if is_dual_slot():
            payload.update({key: status[key] for key in ("slot", "instance_id", "pid", "draining", "active_count")})
        return payload

    @app.get("/api/auth/status")
    async def api_auth_status(request: Request) -> dict[str, Any]:
        return auth_mgr.status_payload(
            unlocked=_is_unlocked(request),
            client_ip=_client_ip_for_auth(request),
            admin_node_bypass=_is_admin_node(request),
            local_bypass=_local_direct_bypass(request),
        )

    async def _handle_login(request: Request, response: Response, *, allow_legacy_passcode: bool) -> dict[str, Any]:
        body = await request.json()
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="请求格式无效")
        has_user_field = "username" in body and str(body.get("username") or "").strip() != ""
        username = str(body.get("username") or "").strip()
        password = body.get("password")
        if password is None and allow_legacy_passcode:
            password = body.get("passcode")
        result = auth_mgr.authenticate(
            username,
            str(password or ""),
            client_ip=_client_ip_for_auth(request),
            legacy_passcode_only=allow_legacy_passcode and not has_user_field and "passcode" in body,
        )
        if not result.get("ok"):
            status_code = int(result.get("status_code") or 403)
            if status_code == 403:
                await asyncio.sleep(0.35)
            headers = {"Retry-After": str(result["retry_after"])} if result.get("retry_after") else None
            raise HTTPException(status_code=status_code, detail=result.get("detail") or "用户名或密码不正确", headers=headers)
        if result.get("cookie_token"):
            _set_auth_cookie(request, response, result["cookie_token"])
        _invalidate_workbuddy_site_cache_safe()
        return {
            "ok": True,
            "username": result.get("username") or "",
            "auth": auth_mgr.status_payload(unlocked=True, admin_node_bypass=_is_admin_node(request)),
        }

    @app.post("/api/auth/login")
    async def api_auth_login(request: Request, response: Response) -> dict[str, Any]:
        return await _handle_login(request, response, allow_legacy_passcode=False)

    @app.post("/api/auth/unlock")
    async def api_auth_unlock(request: Request, response: Response) -> dict[str, Any]:
        return await _handle_login(request, response, allow_legacy_passcode=True)

    @app.post("/api/auth/logout")
    async def api_auth_logout(request: Request, response: Response) -> dict[str, Any]:
        raw = await request.body()
        body: dict[str, Any] = {}
        if raw:
            try:
                parsed = json.loads(raw.decode("utf-8"))
                if isinstance(parsed, dict):
                    body = parsed
            except Exception:
                body = {}
        revoked_all = False
        token = request.cookies.get(auth_core.AUTH_COOKIE_NAME, "")
        if bool(body.get("all_sessions")):
            auth_mgr.revoke_all_sessions()
            await _close_browser_ws(all_sessions=True)
            revoked_all = True
        else:
            auth_mgr.revoke_session(token)
            await _close_browser_ws(token=token)
        response.delete_cookie(auth_core.AUTH_COOKIE_NAME)
        _invalidate_workbuddy_site_cache_safe()
        return {
            "ok": True,
            "revoked_all": revoked_all,
            "auth": auth_mgr.status_payload(
                unlocked=(_is_admin_node(request) or _local_direct_bypass(request)
                          or not auth_mgr.is_password_required()),
                admin_node_bypass=_is_admin_node(request),
            ),
        }

    @app.post("/api/auth/credentials")
    async def api_update_credentials(request: Request, response: Response) -> dict[str, Any]:
        body = await request.json()
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="请求格式无效")
        try:
            res = auth_mgr.update_credentials(
                username=body.get("username"),
                new_password=body.get("password"),
                current_password=body.get("current_password"),
                disable_password=bool(body.get("disable_password")),
                require_current_when_set=True,
            )
        except PermissionError as exc:
            await asyncio.sleep(0.35)
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        await _close_browser_ws(all_sessions=True)
        _set_auth_cookie(request, response, res.get("cookie_token") or "")
        st = auth_mgr.status_payload(unlocked=True, admin_node_bypass=_is_admin_node(request))
        return {
            "ok": True,
            "has_password": bool(res["has_password"]),
            "has_passcode": bool(res["has_password"]),
            "username": res["username"],
            "auth": st,
        }

    @app.post("/api/auth/passcode")
    async def api_set_passcode(request: Request, response: Response) -> dict[str, Any]:
        body = await request.json()
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="请求格式无效")
        new_code = str(body.get("password") if "password" in body else body.get("passcode") or "")
        disable = bool(body.get("disable_password")) or (not new_code.strip() and "username" not in body)
        try:
            res = auth_mgr.update_credentials(
                username=body.get("username"),
                new_password=new_code,
                current_password=body.get("current_password"),
                disable_password=disable,
                require_current_when_set="current_password" in body,
            )
        except PermissionError as exc:
            await asyncio.sleep(0.35)
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        await _close_browser_ws(all_sessions=True)
        _set_auth_cookie(request, response, res.get("cookie_token") or "")
        st = auth_mgr.status_payload(unlocked=True, admin_node_bypass=_is_admin_node(request))
        return {
            "ok": True,
            "has_password": bool(res["has_password"]),
            "has_passcode": bool(res["has_password"]),
            "username": res["username"],
            "auth": st,
        }

    def _registered_workspaces() -> list[dict[str, str]]:
        custom = db.get_setting("custom_workspaces")
        try:
            return _hub_config.merge_workspaces(custom if isinstance(custom, list) else None)
        except ValueError:
            # 环境变量或历史脏配置非法时不阻断侧栏，回落到内置默认工作区。
            return [dict(ws) for ws in DEFAULT_WORKSPACES]

    # 启动时应用出口、模型元数据、本机网关与工作台定制的运行时设置，并挂载通用设置路由。
    gsr.apply_runtime_customizations(db, exit_router)
    gsr.register_general_settings_routes(
        app, db, exit_router, runner, quota_inspector, usage_gateways,
        _invalidate_quota_caches, _registered_workspaces,
    )
    her.register_hub_extension_routes(app, db=db, get_allowed_workspaces=_registered_workspaces, dots=dots)
    cr.register_client_release_routes(app, db=db)
    # Hub 服务端更新检查与配置：认证沿用全局中间件，与 /api/settings 保持一致。
    hu.register_hub_update_routes(app, db=db)
    pr.register_push_routes(app, push_hub=push_hub)
    imr.register_im_routes(app, im_hub=im_hub)
    # 阶段六：挂载浏览器观察窗路由，快照更新仅向对应会话 WS 订阅者推送轻量事件。
    register_browser_preview_routes(
        app, browser_preview_store, broadcast_fn=runner._broadcast)
    # 绑定查询/解绑路由与 IM 管理器共用同一实例；缺省 IM 时为 None。
    app.state.im_channels = im_hub
    # 挂载长任务提醒与跨会话接力路由：服务缺省时路由仍可用，仅触发/全局阈值类操作降级报错。
    register_reminder_routes(app, db, push_hub, reminder_service)
    register_relay_routes(app, db, relay_service)
    # 阶段四：挂载局域网 / Tailscale 手机扫码配对路由（仅 local 模式可开启）。
    register_lan_pairing_routes(
        app,
        lan_pairing,
        require_local_fn=lambda: _hub_config.get_runtime_profile() == "local",
        issue_session_cookie_fn=_issue_lan_pair_cookie,
        is_authorized_fn=lambda request: _is_unlocked(request),
    )
    # 挂载 Agent OS 五组路由（记忆/审批闸门/动态空间/事件触发器/连接器凭据）：
    # 依赖缺省时由 register_agent_os_routes 内部基于 db 安全降级。
    register_agent_os_routes(
        app, db,
        action_gate=action_gate,
        spaces_mgr=spaces_mgr,
        event_mgr=event_mgr,
        vault=connector_vault,
        broadcast_fn=getattr(runner, 'broadcast_global', None),
    )
    # 挂载本机导入会话的随行文档与按需读取单文件路由。
    from .pc_file_routes import register_pc_file_routes
    if bridge_mgr is not None:
        register_pc_file_routes(app, db, bridge_mgr)

    workspace_git_cache: OrderedDict[str, tuple[float, tuple[str, str, bool]]] = OrderedDict()

    def _merged_workspaces() -> list[dict[str, Any]]:
        # 正负结果都短期缓存；元数据只随响应返回，不回写工作区配置。
        now = time.monotonic()
        out = []
        for ws in _registered_workspaces():
            path = ws['path']
            cached = workspace_git_cache.get(path)
            if cached is None or cached[0] <= now:
                cached = now + _WORKSPACE_GIT_TTL, _detect_workspace_git(path)
                workspace_git_cache[path] = cached
            workspace_git_cache.move_to_end(path)
            if len(workspace_git_cache) > _WORKSPACE_GIT_CACHE_SIZE:
                workspace_git_cache.popitem(last=False)
            repo_root, repo_name, is_worktree = cached[1]
            out.append(dict(ws, repo_root=repo_root, repo_name=repo_name, is_worktree=is_worktree))
        return out

    def _authorize_workspace(raw_path):
        try:
            return workbench.authorize_workspace(raw_path, _registered_workspaces())
        except ValueError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

    def _authorize_remote_workspace(raw_path):
        try:
            return workbench.authorize_remote_workspace(raw_path)
        except ValueError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

    def _choice_patch(body, *, sending=False):
        prefix = '' if sending else 'preferred_'
        mode_key, account_key = prefix + 'account_mode', prefix + 'account'
        patch = {}
        if mode_key in body or account_key in body:
            mode = body.get(mode_key) or ('fixed' if body.get(account_key) else 'auto')
            account = body.get(account_key) or ''
            if mode not in ('fixed','auto') or not isinstance(account, str) or len(account) > 64:
                raise HTTPException(400, '账号选择无效')
            if mode == 'fixed' and not account.strip():
                raise HTTPException(400, '请为固定模式选择账号')
            patch.update(preferred_account_mode=mode, preferred_account=account.strip() if mode == 'fixed' else '')
        if 'subagent_override' in body:
            value = body['subagent_override']
            if value is not None:
                if not isinstance(value, dict) or not isinstance(value.get('harness'), str) or not value['harness'].strip():
                    raise HTTPException(400, '会话子代理缺少引擎')
                if any(not isinstance(value.get(key, ''), str) for key in ('model','effort','account')):
                    raise HTTPException(400, '会话子代理选项无效')
                locked = value.get('account_locked', bool(value.get('account')))
                if not isinstance(locked, bool) or (locked and not value.get('account')):
                    raise HTTPException(400, '会话子代理账号锁定无效')
                value = {key:value.get(key, '').strip()[:limit] for key, limit in (
                    ('harness', 160), ('model', 160), ('effort', 32), ('account', 64))}
                value['account_locked'] = locked
            patch['subagent_override'] = value
        return patch

    def _subagent_options(body, thread=None):
        # 顾问位键名与 W-Wire-1（runner 侧接线）对齐：仅当请求体显式携带时
        # 才进入清洗与透传，旧 runner 未接受这些形参时保持旧行为，避免既有调用方报 TypeError。
        options = _sanitize_ui_prefs({key: body[key] for key in ('default_subagent', 'default_subagent_model',
            'default_subagent_effort', 'default_subagent_account', 'default_subagent_timeout',
            'subagent_step_timeout', 'subagent_verify_rounds',
            'agy_native_orchestrator', 'delegate_review_rounds', 'delegate_max_parallel', 'subagent_lock_wait_sec',
            'subagent_account_max_concurrency', 'subagent_account_concurrency_floor',
            'subagent_isolation_mode', 'subagent_conflict_policy',
            'advisor_enabled', 'advisor_harness', 'advisor_gate_limit', 'advisor_breaker_pct') if key in body})
        options = {key: value for key, value in options.items() if value is not None}
        # 子代理账号锁定是可选的显式布尔值：缺省 None 交给运行链路按锁定表自动判断。
        if isinstance(body.get('default_subagent_account_locked'), bool):
            options['default_subagent_account_locked'] = body['default_subagent_account_locked']
        policy = _choice_patch(body, sending=True)
        override = policy.get('subagent_override', (thread or {}).get('subagent_override'))
        if override:
            options.update(default_subagent=override['harness'], default_subagent_model=override['model'],
                default_subagent_effort=override['effort'], default_subagent_account=override['account'],
                default_subagent_account_locked=override['account_locked'])
        if 'preferred_account_mode' in policy:
            options.update(account_mode=policy['preferred_account_mode'], account=policy['preferred_account'])
        return options

    def _reject_custom_main_engine(engine: str) -> None:
        if engine.startswith('custom_'):
            raise HTTPException(400, CUSTOM_MAIN_ENGINE_ERROR)

    def _validate_main_engine(engine: str) -> None:
        """校验主引擎；扩展引擎必须已启用且已安装，原有 custom_* 禁用规则优先。"""
        _reject_custom_main_engine(engine)
        if engine == cd.BUILTIN_AGENT_ID or engine in ENGINE_SPECS:
            return
        if engine.startswith('ext:') and any(
            spec.get('engine_id') == engine for spec in cd.get_enabled_discovered_engines(db)
        ):
            return
        if engine.startswith('ext:'):
            raise HTTPException(400, '该扩展 CLI 未启用或未安装')
        raise HTTPException(400, f'不支持的引擎: {engine}')

    def _sanitize_lock_map(raw_map: Any, *, keep_empty: bool = False) -> dict[str, str]:
        """归一化引擎账号锁定表：引擎键截断 64 字符，账号值截断 48 字符。

        keep_empty=True 用于保存补丁，保留空串标记以便调用方执行删除；
        展示/全量清洗时丢弃空字符串，确保落库与下发都只含有效锁定项。
        """
        if not isinstance(raw_map, dict):
            return {}
        out: dict[str, str] = {}
        for engine_key, account_value in list(raw_map.items())[:40]:
            if not isinstance(engine_key, str):
                continue
            key = engine_key.strip()[:64]
            if not key:
                continue
            if account_value is None:
                value = ''
            elif isinstance(account_value, str):
                value = account_value.strip()[:48]
            else:
                continue
            if keep_empty or value:
                out[key] = value
        return out

    def _sanitize_low_balance_number(value: Any, maximum: float) -> int | float | None:
        # 仅接受 JSON 数值；布尔、数字文本、NaN/Inf、负数与超大值均不进入持久化偏好。
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        try:
            number = float(value)
        except (TypeError, ValueError, OverflowError):
            return None
        if not math.isfinite(number) or not 0 <= number <= maximum:
            return None
        return value

    def _sanitize_low_balance_thresholds(raw: Any) -> dict[str, Any] | None:
        """清洗低余额预警偏好：固定币种/credits、百分比及有界的按渠道覆盖。"""
        if not isinstance(raw, dict):
            return None
        out: dict[str, Any] = {}
        for key in ('cny', 'other', 'credits'):
            value = _sanitize_low_balance_number(raw.get(key), _LOW_BALANCE_MAX_AMOUNT)
            if value is not None:
                out[key] = value
        pct = _sanitize_low_balance_number(raw.get('pct'), 100)
        if pct is not None:
            out['pct'] = pct
        raw_providers = raw.get('providers')
        if isinstance(raw_providers, dict):
            providers: dict[str, Any] = {}
            for provider_id, item in list(raw_providers.items())[:40]:
                if (not isinstance(provider_id, str)
                        or not _LOW_BALANCE_PROVIDER_ID_RE.fullmatch(provider_id)
                        or not isinstance(item, dict)):
                    continue
                clean: dict[str, Any] = {}
                threshold = _sanitize_low_balance_number(item.get('threshold'), _LOW_BALANCE_MAX_AMOUNT)
                if threshold is not None:
                    clean['threshold'] = threshold
                provider_pct = _sanitize_low_balance_number(item.get('pct'), 100)
                if provider_pct is not None:
                    clean['pct'] = provider_pct
                if clean:
                    providers[provider_id] = clean
            # 显式空对象可清空覆盖；非空但全部非法时不覆盖已保存配置。
            if providers or not raw_providers:
                out['providers'] = providers
        return out if out or not raw else None

    def _sanitize_ui_prefs(raw: Any, *, keep_empty_locks: bool = False) -> dict[str, Any]:
        """校验并归一化跨端界面偏好，保留未随补丁提交的偏好。"""
        if not isinstance(raw, dict):
            return {}
        out: dict[str, Any] = {}
        for skey in (
            "last_model",
            "last_effort",
            "last_exit",
            "last_permission_mode",
            "last_workspace_dir",
            "sidebar_mode",
        ):
            if skey in raw and isinstance(raw[skey], str):
                out[skey] = raw[skey].strip()[:240]
        last_engine = raw.get('last_engine')
        if isinstance(last_engine, str) and (last_engine.strip() in ENGINE_SPECS
                or last_engine.strip() == cd.BUILTIN_AGENT_ID or last_engine.strip().startswith('ext:')):
            out['last_engine'] = last_engine.strip()
        if raw.get('last_account_mode') in ('auto','fixed'):
            out['last_account_mode'] = raw['last_account_mode']
            out['last_account'] = str(raw.get('last_account') or '')[:64] if raw['last_account_mode'] == 'fixed' else ''
        if 'default_subagent' in raw:
            from .subagent_harness import resolve_harness_spec
            value = str(raw['default_subagent'] or '').strip()
            # 渠道已删除或引擎无效时保留原值，由派单入口显式报错，禁止静默换成 codex。
            try:
                out['default_subagent'] = resolve_harness_spec(value or 'codex', db=db)[0]
            except ValueError:
                out['default_subagent'] = value
        efforts = ('', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'adaptive', 'ultra')
        def clean_model(value):
            return value.strip()[:160] if isinstance(value, str) else ''
        if isinstance(raw.get('default_subagent_account'), str):
            out['default_subagent_account'] = raw['default_subagent_account'].strip()[:48]
        for key in ('subagent_escalate_effort', 'agy_native_orchestrator'):
            if key in raw and raw[key] is None:
                out[key] = None
            elif isinstance(raw.get(key), bool):
                out[key] = raw[key]
        # 运行参数：None 表示恢复出厂默认（保存时删除该键），其余按统一范围归一。
        from .subagent_harness import SUBAGENT_RUNTIME_DEFAULTS, clamp_runtime_value
        for key in SUBAGENT_RUNTIME_DEFAULTS:
            if key in raw:
                out[key] = None if raw[key] is None else clamp_runtime_value(key, raw[key])
        if 'default_subagent_model' in raw:
            out['default_subagent_model'] = clean_model(raw['default_subagent_model'])
        if 'default_subagent_effort' in raw:
            value = raw['default_subagent_effort']
            out['default_subagent_effort'] = value if value in efforts else ''
        if 'delegate_max_parallel' in raw:
            from .subagent_harness import clamp_delegate_max_parallel
            out['delegate_max_parallel'] = (None if raw['delegate_max_parallel'] is None
                else clamp_delegate_max_parallel(raw['delegate_max_parallel']))
        if 'subagent_lock_wait_sec' in raw:
            from .subagent_harness import clamp_lock_wait_sec
            out['subagent_lock_wait_sec'] = (None if raw['subagent_lock_wait_sec'] is None
                else clamp_lock_wait_sec(raw['subagent_lock_wait_sec']))
        if 'subagent_account_max_concurrency' in raw:
            from .account_concurrency import clamp_account_max_concurrency
            raw_concurrency = raw['subagent_account_max_concurrency']
            if raw_concurrency is None:
                out['subagent_account_max_concurrency'] = None
            elif isinstance(raw_concurrency, str) and (
                    not raw_concurrency.strip() or raw_concurrency.strip().lower() == 'auto'):
                # 空串或 auto（忽略大小写）统一归一为 None，表示自动耦合。
                out['subagent_account_max_concurrency'] = None
            else:
                out['subagent_account_max_concurrency'] = clamp_account_max_concurrency(raw_concurrency)
        if 'subagent_account_concurrency_floor' in raw:
            from .account_concurrency import clamp_account_concurrency_floor
            raw_floor = raw['subagent_account_concurrency_floor']
            if raw_floor is None or (isinstance(raw_floor, str) and not raw_floor.strip()):
                # 空值或空串归一为 None，表示回落默认保底 4 路。
                out['subagent_account_concurrency_floor'] = None
            else:
                out['subagent_account_concurrency_floor'] = clamp_account_concurrency_floor(raw_floor)
        # 并行隔离模式与冲突裁决策略：非法或空值按 merge_arbiter 默认值回退。
        if 'subagent_isolation_mode' in raw:
            out['subagent_isolation_mode'] = merge_arbiter.normalize_isolation_mode(
                raw['subagent_isolation_mode'])
        if 'subagent_conflict_policy' in raw:
            out['subagent_conflict_policy'] = merge_arbiter.normalize_conflict_policy(
                raw['subagent_conflict_policy'])
        # 稀缺顾问位（Advisor）偏好：仅当请求显式携带时参与清洗合并，
        # 缺省即默认语义（advisor_enabled=False、advisor_harness=''、
        # advisor_gate_limit=3、advisor_breaker_pct=30），
        # 与 subagent_harness.resolve_advisor_runtime 的兜底口径保持一致。
        if 'advisor_enabled' in raw:
            value = raw['advisor_enabled']
            out['advisor_enabled'] = value if isinstance(value, bool) else False
        if 'advisor_harness' in raw:
            # 白名单清理：仅保留可打印且可 UTF-8 编码的字符，去首尾空白并截断 40；
            # 非字符串一律回落空串（空串表示未指定顾问引擎）。
            value = raw['advisor_harness']
            if isinstance(value, str):
                cleaned = ''.join(ch for ch in value if ch.isprintable()).strip()
                try:
                    cleaned.encode('utf-8')
                except UnicodeError:
                    cleaned = ''
                out['advisor_harness'] = cleaned[:40]
            else:
                out['advisor_harness'] = ''
        # 顾问位运行参数：统一经 clamp_advisor_runtime_value 夹紧（次数 1..10、百分比 5..80），
        # None/布尔/非法值回落出厂默认（3 次与 30%）。
        for advisor_key in ('advisor_gate_limit', 'advisor_breaker_pct'):
            if advisor_key in raw:
                out[advisor_key] = subagent_harness.clamp_advisor_runtime_value(advisor_key, raw[advisor_key])
        # 通用自动压缩百分比：合法时落库，未显式传入旧字段时同步换算 AGY 压缩档位。
        if 'auto_compact_threshold_pct' in raw:
            parsed_pct = usage_core.parse_auto_compact_threshold_pct(raw['auto_compact_threshold_pct'])
            if parsed_pct is not None:
                out['auto_compact_threshold_pct'] = parsed_pct
                if 'agy_auto_compact_tokens' not in raw:
                    if parsed_pct == 0:
                        out['agy_auto_compact_tokens'] = usage_core.AGY_DEFAULT_AUTO_COMPACT_TOKENS
                    else:
                        out['agy_auto_compact_tokens'] = usage_core._clamp_agy_auto_compact_tokens(
                            usage_core.AGY_THEORETICAL_MAX_TOKENS * parsed_pct / 100.0)
        if 'agy_auto_compact_tokens' in raw:
            parsed = usage_core.parse_agy_auto_compact_tokens(raw['agy_auto_compact_tokens'])
            if parsed is not None:
                out['agy_auto_compact_tokens'] = parsed
                if 'auto_compact_threshold_pct' not in raw:
                    # 旧接口只传 token 档位时显式关闭百分比，避免历史百分比遮蔽新档位。
                    out['auto_compact_threshold_pct'] = usage_core.AUTO_COMPACT_DEFAULT_PCT
        if 'low_balance_thresholds' in raw:
            thresholds = _sanitize_low_balance_thresholds(raw['low_balance_thresholds'])
            if thresholds is not None:
                out['low_balance_thresholds'] = thresholds
        if isinstance(raw.get('subagent_models'), dict):
            out['subagent_models'] = {key.strip()[:64]: dict(model=clean_model(item.get('model')),
                effort=item['effort'] if item.get('effort') in efforts else '',
                **({'account': item['account'].strip()[:48]} if isinstance(item.get('account'), str) else {}))
                for key, item in list(raw['subagent_models'].items())[:40] if isinstance(key, str) and isinstance(item, dict)}
        # 引擎账号锁定表：展示/全量清洗时剔除空值；保存补丁时可保留空值以表达删除意图。
        for key in ('account_locks', 'subagent_account_locks'):
            if isinstance(raw.get(key), dict):
                out[key] = _sanitize_lock_map(raw[key], keep_empty=keep_empty_locks)
        if 'last_permission_mode' in out:
            out['last_permission_mode'] = _permission_mode(out['last_permission_mode'])
        for key in _UI_PREF_BOOL_KEYS:
            # false 是有效显式值；null 表达删除覆盖并恢复缺省语义，不能被 bool(None) 吞掉。
            if key in raw and raw[key] is None:
                out[key] = None
            elif isinstance(raw.get(key), bool):
                out[key] = raw[key]
        # 最低可用积分水线：null 表示重置默认；数字或数值字符串夹取到 0~1000，布尔与非法值忽略。
        if 'min_usable_credits' in raw:
            raw_value = raw['min_usable_credits']
            if raw_value is None:
                out['min_usable_credits'] = None
            elif not isinstance(raw_value, bool):
                num = None
                if isinstance(raw_value, (int, float)):
                    num = float(raw_value)
                elif isinstance(raw_value, str) and raw_value.strip():
                    try:
                        num = float(raw_value.strip())
                    except ValueError:
                        num = None
                if num is not None and math.isfinite(num):
                    out['min_usable_credits'] = af.normalize_min_usable_credits(num)
        # 分渠道最低可用积分水线：null 重置默认；dict 仅提取合法渠道键并保留 None 删除语义。
        if 'min_usable_credits_by_channel' in raw:
            raw_map = raw['min_usable_credits_by_channel']
            if raw_map is None:
                out['min_usable_credits_by_channel'] = None
            elif isinstance(raw_map, dict):
                cleaned_map = _sanitize_min_usable_credits_by_channel(raw_map)
                if cleaned_map:
                    out['min_usable_credits_by_channel'] = cleaned_map
        if "hide_thinking" in raw:
            out["hide_thinking"] = bool(raw["hide_thinking"])
        thinking_display = raw.get('thinking_display')
        if isinstance(thinking_display, str) and thinking_display in ('auto', 'expanded', 'compact', 'hidden'):
            out['thinking_display'] = thinking_display
            out['hide_thinking'] = thinking_display == 'hidden'
        elif out.get('hide_thinking') is True:
            # 旧客户端只提交布尔开关时，补齐新枚举以保持双向同步。
            out['thinking_display'] = 'hidden'
        if isinstance(raw.get("engine_models"), dict):
            em_clean: dict[str, dict[str, str]] = {}
            for ek, ev in list(raw["engine_models"].items())[:40]:
                if isinstance(ek, str) and isinstance(ev, dict):
                    em_clean[ek.strip()[:64]] = {
                        "model": str(ev.get("model") or "").strip()[:160],
                        "effort": str(ev.get("effort") or "").strip()[:32],
                        **({k: ev.get(k, '') for k in ('account_mode', 'account')}
                           if ev.get('account_mode') in ('fixed','auto') and isinstance(ev.get('account',''), str) else {}),
                    }
            out["engine_models"] = em_clean
        if isinstance(raw.get("recent_models"), list):
            rec_clean: list[dict[str, str]] = []
            for it in raw["recent_models"][:8]:
                if isinstance(it, dict) and it.get("engine"):
                    rec_clean.append(
                        {
                            "engine": str(it.get("engine") or "").strip()[:64],
                            "model": str(it.get("model") or "").strip()[:160],
                            "effort": str(it.get("effort") or "").strip()[:32],
                            **({k: it.get(k, '') for k in ('account_mode','account')}
                               if it.get('account_mode') in ('fixed','auto') and isinstance(it.get('account',''), str) else {}),
                        }
                    )
            out["recent_models"] = rec_clean
        for key, allowed in (
            ('sidebar_group_by', ('project', 'repo', 'env', 'status', 'none')),
            ('sidebar_sort_by', ('manual', 'updated', 'created')),
            # 推荐设置弹窗：非法枚举不覆盖已保存值；缺省时更新渠道按 stable 处理。
            ('client_update_channel', ('stable', 'beta')),
            ('default_relay_handoff_mode', ('none', 'links', 'summary')),
        ):
            if key in raw and raw[key] is None:
                out[key] = None
            else:
                value = raw.get(key)
                if isinstance(value, str) and value in allowed:
                    out[key] = value
        # 前端视觉主题仅放行两个最小偏好键；非法值不参与浅合并，避免覆盖已保存设置。
        if 'theme_preset' in raw:
            value = raw.get('theme_preset')
            if value is None:
                out['theme_preset'] = None
            elif isinstance(value, str) and value in ('default', 'linear', 'paper'):
                out['theme_preset'] = value
        if 'accent_color' in raw:
            value = raw.get('accent_color')
            if value is None:
                out['accent_color'] = None
            elif isinstance(value, str):
                value = value.strip().lower()
                if value == '' or re.fullmatch(r'#[0-9a-f]{6}', value):
                    out['accent_color'] = value
        if isinstance(raw.get('sidebar_archived_only'), bool):
            out['sidebar_archived_only'] = raw['sidebar_archived_only']
        # 非法字段不参加浅合并；显式传空列表仍可清空已有偏好。
        for key, width, cap in (('sidebar_manual_order', 160, 200), ('archived_threads', 64, 300)):
            values = raw.get(key)
            if not isinstance(values, list):
                continue
            out[key] = _clean_unique_ids(values, width, cap)
        for lkey, cap in (("sidebar_folders", 60), ("collapsed_folders", 120)):
            if isinstance(raw.get(lkey), list):
                dedup: list[str] = []
                seen_p: set[str] = set()
                for p in raw[lkey]:
                    ps = str(p or "").strip()[:300]
                    if ps and ps not in seen_p:
                        seen_p.add(ps)
                        dedup.append(ps)
                    if len(dedup) >= cap:
                        break
                out[lkey] = dedup
        if 'hud_capsules' in raw:
            # 只保留前端已支持的胶囊项并去重，非法值静默丢弃。
            allowed_capsules = ('context', 'delta', 'cache', 'speed', 'ttft', 'cost', 'phase')
            capsules = raw.get('hud_capsules')
            if isinstance(capsules, list):
                clean_capsules: list[str] = []
                for item in capsules:
                    if isinstance(item, str) and item in allowed_capsules and item not in clean_capsules:
                        clean_capsules.append(item)
                out['hud_capsules'] = clean_capsules
        if 'auto_translate_thinking' in raw:
            out['auto_translate_thinking'] = bool(raw['auto_translate_thinking'])
        if 'auto_title_enabled' in raw:
            out['auto_title_enabled'] = None if raw['auto_title_enabled'] is None else bool(raw['auto_title_enabled'])
        # 兼容旧标题设置契约：None 仍归一为空字符串并保留键；精准删键由 remove_keys 表达。
        if 'auto_title_engine' in raw:
            out['auto_title_engine'] = _clean_title_engine(raw['auto_title_engine'])
        if 'auto_title_model' in raw:
            out['auto_title_model'] = _clean_title_model(raw['auto_title_model'])
        if 'auto_title_priority' in raw:
            # 标题模型优先级：去空、截断、去重，最多 20 项；非列表值静默忽略。
            values = raw['auto_title_priority']
            if isinstance(values, list):
                priority: list[str] = []
                for item in values:
                    if not isinstance(item, str):
                        continue
                    text = item.strip()[:64]
                    if text and text not in priority:
                        priority.append(text)
                    if len(priority) >= 20:
                        break
                out['auto_title_priority'] = priority
        return out

    snapshots = {}
    versions = {}
    # 有界 LRU 详情响应缓存：仅存已完成 _slim_message 且带合法 version 的稳定详情，上限 64 条。
    detail_payloads: OrderedDict[Any, tuple[str, dict[str, Any]]] = OrderedDict()
    detail_payload_limit = 64
    compaction_inputs = {}
    epoch = secrets.token_hex(8)

    def list_stamp():
        db_list_rev = db.list_revision() if hasattr(db, 'list_revision') else db.revision()
        return db_list_rev, getattr(runner, 'state_revision', 0)

    def detail_stamp(local, owner):
        if local:
            ext_rev = db.external_revision() if hasattr(db, 'external_revision') else db.revision()
            pc_rev = bridge_mgr.session_revision(owner) if hasattr(bridge_mgr, 'session_revision') else getattr(bridge_mgr, 'state_revision', 0)
            return ext_rev, pc_rev
        db_rev = db.thread_revision(owner) if hasattr(db, 'thread_revision') else db.revision()
        run_rev = runner.thread_state_revision(owner) if hasattr(runner, 'thread_state_revision') else getattr(runner, 'state_revision', 0)
        # 跨槽提问不写本地线程水位，必须显式并入详情版本与实时游标。
        return db_rev, run_rev, control.get_cross_slot_pending_signature(owner)

    async def cloud_compaction(owner, db_rev):
        # 数据库切点按线程版本复用；原生日志在数据库无写入时也能独立追加。
        cached = compaction_inputs.get(owner)
        if not cached or cached['rev'] != db_rev:
            def _load_inputs():
                thread = db.get_thread(owner)
                if not thread:
                    return None
                return dict(rev=db_rev, thread=thread, events=db.list_compact_events(owner),
                            checkpoint=db.compact_checkpoint(owner))

            loaded = await asyncio.to_thread(_load_inputs)
            if not loaded:
                return None, None
            cached = loaded
            if len(compaction_inputs) >= 512 and owner not in compaction_inputs:
                compaction_inputs.pop(next(iter(compaction_inputs)))
            compaction_inputs[owner] = cached
        checkpoint = cached['checkpoint']
        if not checkpoint.get('cutoff'):
            native = await asyncio.to_thread(compaction_reader.read_native, cached['thread'])
            if native is not None:
                return cached, native
        if 'fallback' not in cached:
            cached['fallback'] = await asyncio.to_thread(
                compaction_reader.read_db_status, db, owner, checkpoint, cached['events'])
        return cached, cached['fallback']

    async def live_detail_stamp(owner, page, before, slim, compaction_status, relay_state=None):
        """为运行中会话生成瞬时游标，接力与提醒变化也必须穿透快速路径。"""
        live = getattr(runner, 'agy_live_metrics', {}).get(owner)
        context = (live[0], live[1].get('agy_context_updated_at')) if live else None
        if relay_state is None:
            relay_state = await _thread_relay_push_state(owner)
        stamp = await asyncio.to_thread(detail_stamp, False, owner)
        return _digest([epoch, 'live', owner, page, before, bool(slim), stamp,
                        compaction_status, context, relay_state])

    def restore_agy_history(messages, thread, compaction_status):
        # 精简 SQL 投影已去掉已完成的工具明细。只有疑似旧回执且有工具的记录需要查原生步标记。
        candidates = [msg['id'] for msg in messages if msg.get('engine') == 'agy' and msg.get('_tools') and
                      not (msg.get('stage_metrics') or {}).get('agy_usage_scope') and
                      cli_powertools.legacy_agy_prompt_usage(msg, msg.get('stage_metrics') or {})]
        stream_json = set()
        for offset in range(0, len(candidates), 128):
            ids = candidates[offset:offset + 128]
            markers = ','.join('?' for _ in ids)
            with closing(db._reader()) as conn:
                stream_json.update(row[0] for row in conn.execute(f"""
                    SELECT id FROM messages WHERE thread_id=? AND id IN ({markers}) AND EXISTS (
                        SELECT 1 FROM json_each(CASE WHEN json_valid(tool_events_json) THEN tool_events_json ELSE '[]' END)
                        WHERE json_valid(value) AND json_extract(value, '$.id') GLOB 'agy-step-*'
                    )
                """, (thread['id'], *ids)))
        logs = {}
        for index, msg in enumerate(messages):
            if msg['id'] in stream_json:
                msg = dict(msg, stage_metrics=dict(msg['stage_metrics'], agy_usage_scope='step'))
            messages[index] = cli_powertools.with_agy_context(msg, thread, compaction=compaction_status, logs=logs)

    async def attach_followup_question(thread, messages, slim):
        """为详情补齐历史兜底提问；slim 视图最多额外读取末条完整消息一次。"""
        if thread.get('pending_question') or thread.get('running') or not messages:
            return
        last_message = messages[-1]
        followup = runner.followup_question_for_thread(thread, last_message)
        if (followup is None and slim
                and last_message.get('role') == 'assistant' and last_message.get('status') == 'done'
                and (last_message.get('_tools') or last_message.get('tool_count')
                     or last_message.get('has_stage_detail'))):
            complete = await asyncio.to_thread(db.message_page, thread['id'], last_message['id'] + 1, slim=False)
            complete_last = (complete['messages'] or [None])[-1]
            followup = runner.followup_question_for_thread(thread, complete_last)
        if followup:
            thread.update(awaiting_input=True, pending_question=followup,
                          pending_question_count=len(followup['questions']),
                          pending_question_mode='followup')
            if hasattr(runner, '_followup_badges'):
                runner._followup_badges[thread['id']] = (followup['message_id'], len(followup['questions']))
                # 角标仅存内存，显式推进版本，让已缓存的侧栏与 WS 快照立即失效。
                runner.state_revision += 1
                runner.bump_thread_state(thread['id'])

    def attach_live_agy(messages, thread, compaction_status):
        live = getattr(runner, 'agy_live_metrics', {}).get(thread['id'])
        for index, msg in enumerate(messages):
            if live and msg.get('status') == 'streaming' and msg.get('id') == live[0]:
                msg = dict(msg, stage_metrics=live[1])
                model = (live[1].get('context_snapshot') or {}).get('model')
                if model and not msg.get('model'):
                    msg['model'] = model
                messages[index] = cli_powertools.with_agy_context(msg, thread, compaction=compaction_status)

    def _relay_push_overlays():
        """读取等待接力摘要（按目标会话）与开启“跑完推我”的会话名单。

        接力与提醒写入走独立路径（不触发 list_revision），因此把两者的摘要
        并入快照 rev；读取失败降级为空，不阻断侧栏加载。
        """
        try:
            relays_map = db.list_waiting_relay_summary_map() if hasattr(db, 'list_waiting_relay_summary_map') else {}
        except Exception:
            relays_map = {}
        try:
            push_ids = sorted(str(row.get('thread_id') or '')
                              for row in (db.list_thread_reminders(push_when_done_only=True)
                                          if hasattr(db, 'list_thread_reminders') else [])
                              if row.get('thread_id'))
        except Exception:
            push_ids = []
        return relays_map, push_ids

    def _waiting_relay_with_titles(relays_map: dict, thread_id: str):
        """把等待接力摘要补上上游中文标题（结构与侧栏快照完全一致），无则 None。"""
        summary = relays_map.get(str(thread_id))
        if not summary:
            return None
        titles = []
        for wid in summary.get('watch_thread_ids') or []:
            try:
                upstream = db.get_thread(str(wid))
            except Exception:
                upstream = None
            titles.append(str((upstream or {}).get('title') or wid))
        return dict(summary, watch_titles=titles)

    def _thread_relay_push_state_sync(thread_id):
        """读取单个目标会话的接力与提醒附加状态，异常时按空状态降级。"""
        relays_map, push_ids = _relay_push_overlays()
        return dict(waiting_relay=_waiting_relay_with_titles(relays_map, str(thread_id)),
                    push_when_done=str(thread_id) in set(push_ids))

    async def _thread_relay_push_state(thread_id):
        """异步读取附加状态，SQLite 查询不阻塞事件循环。"""
        return await asyncio.to_thread(_thread_relay_push_state_sync, thread_id)

    def _decorate_thread_relay_push(detail, relay_state):
        """浅拷贝详情与线程后附加状态，避免污染 detail_payloads 中的原始缓存。"""
        if 'thread' not in detail or detail.get('unchanged'):
            return detail
        decorated = detail.copy()
        decorated['thread'] = dict(detail['thread'], **relay_state)
        return decorated

    def threads_snapshot():
        relays_map, push_ids = _relay_push_overlays()

        def attach_live_progress(items):
            """实时进度不参与 12 秒列表缓存，保证 /api/threads 与 events_snapshot 每次读取都是最新值。"""
            running_ids = [str(thread.get('id') or '') for thread in items if thread.get('running')]
            running_ids = [thread_id for thread_id in running_ids if thread_id]
            local_progress = {}
            get_local = getattr(runner, 'get_live_progress_map', None)
            if callable(get_local):
                local_progress = get_local() or {}
            cross_progress = {}
            get_cross = getattr(control, 'get_cross_slot_progress_map', None)
            if callable(get_cross):
                cross_progress = get_cross() or {}
            missing = [thread_id for thread_id in running_ids
                       if not isinstance(local_progress.get(thread_id), dict)
                       and not isinstance(cross_progress.get(thread_id), dict)]
            db_progress = {}
            if missing:
                snapshot_progress = getattr(db, 'get_live_thread_progress_snapshots', None)
                if callable(snapshot_progress):
                    with suppress(Exception):
                        db_progress = snapshot_progress(missing) or {}
            decorated = []
            for original in items:
                thread = dict(original)
                thread_id = str(thread.get('id') or '')
                if ((thread_id in cross_progress or control.is_cross_slot_thread(thread_id))
                        and not runner.is_running(thread_id) and thread.get('last_status') == 'running'):
                    # 缓存中的侧栏线程已经瘦身，跨槽提问变化时需重新合并标量并再次剥离重对象。
                    thread['running'] = True
                    _merge_cross_slot_pending(thread, control, thread_id)
                    _slim_sidebar_thread(thread)
                progress = local_progress.get(thread_id) or cross_progress.get(thread_id) or db_progress.get(thread_id)
                if thread.get('running') and isinstance(progress, dict) and progress:
                    thread['live_progress'] = _slim_live_progress(progress)
                else:
                    thread.pop('live_progress', None)
                decorated.append(thread)
            return decorated

        # 接力/提醒摘要并入 rev：创建或取消接力、开关“跑完推我”后立即失效重建，
        # 无需等待 12 秒 TTL，保障侧栏开屏与 /ws/events 即时刷新。
        rev = (*list_stamp(), _digest([relays_map, push_ids]), control.get_cross_slot_pending_signature())
        if snapshots.get('rev') == rev and time.monotonic() < snapshots['expires']:
            threads, windows, stamp = snapshots['value']
            decorated = attach_live_progress(threads)
            # 跨槽待回答不属于数据库列表水位，合并后必须重算快照版本供 known_version 正确判重。
            return decorated, windows, _digest([windows, decorated, control.get_cross_slot_pending_signature()])
        # 未被单测替换 list_threads 时，直接单次聚合查库并复用末条消息片段，省去二次回表。
        if (hasattr(db, 'list_threads_with_last_messages')
                and 'list_threads' not in getattr(db, '__dict__', {})
                and type(db).list_threads is HubDatabase.list_threads):
            raw_threads, last_messages = db.list_threads_with_last_messages(limit=100)
            threads = inbox_core.decorate(db, [_enrich_thread(runner, thread) for thread in raw_threads],
                                          last_messages=last_messages)
        else:
            threads = inbox_core.decorate(db, [_enrich_thread(runner, thread) for thread in db.list_threads(limit=100)])
        leases = db.list_live_leased_thread_ids()
        badges = getattr(runner, '_followup_badges', {})
        dismissed = runner.get_dismissed_followup_questions()
        for thread in threads:
            # 旧会话缺少来源时保留未知状态，避免误计为自动标题。
            thread.setdefault('title_source', None)
            if thread.get('last_status') == 'running' and thread['id'] in leases:
                if not thread.get('running') or control.is_cross_slot_thread(thread['id']):
                    # 跨槽租约只证明其它实例在运行，不能把本实例的空控制态覆盖到旧槽的同轮追加状态。
                    for key in ('active_turn_id', 'supports_steer', 'supports_interrupt', 'running_input_mode'):
                        thread.pop(key, None)
                    thread['running'] = True
            if (control.is_cross_slot_thread(thread['id']) and not runner.is_running(thread['id'])
                    and thread.get('last_status') == 'running'):
                thread['running'] = True
                _merge_cross_slot_pending(thread, control, thread['id'])
            badge = badges.get(thread['id'])
            if (not thread.get('running') and not thread.get('awaiting_input') and badge
                    and str(thread.get('last_msg_id')) == str(badge[0])
                    and str(dismissed.get(str(thread['id']))) != str(badge[0])):
                thread.update(awaiting_input=True, pending_question_mode='followup',
                              pending_question_count=badge[1])
            # 轻量附加等待接力摘要与跑完推送标记：有接力则带上游中文标题列表，无则为 None。
            thread['waiting_relay'] = _waiting_relay_with_titles(relays_map, thread['id'])
            thread['push_when_done'] = thread['id'] in set(push_ids)
            _slim_sidebar_thread(thread)
        windows = context_catalog(db)
        result = threads, windows, _digest([windows, threads])
        snapshots.update(rev=rev, value=result, expires=time.monotonic()+12)
        decorated_threads = attach_live_progress(threads)
        return decorated_threads, windows, _digest([windows, decorated_threads, control.get_cross_slot_pending_signature()])

    app.state.threads_snapshot = threads_snapshot
    # 跨端界面偏好快照：供蓝绿排空轮询比对其它槽写入的偏好变化。
    app.state.ui_prefs_snapshot = lambda: _sanitize_ui_prefs(db.get_setting('ui_prefs') or {})

    async def cached_detail(kind, owner, page, before, slim, known, peek=True, limit=16):
        local = kind == 'pc'
        key = kind, owner, page, before, slim, limit
        rev = await asyncio.to_thread(detail_stamp, local, owner)
        if not local:
            inputs, compaction_status = await cloud_compaction(owner, rev[0])
            if not inputs:
                return None
            relay_state = await _thread_relay_push_state(owner)
            rev += (compaction_status, _digest(relay_state))
        prior = versions.get(key)
        if prior and prior[0] == rev and (peek or not prior[2]) and time.monotonic() < prior[5]:
            if not local or bridge_mgr.get_host(prior[3]) == prior[4]:
                if known and prior[1] == known:
                    return dict(unchanged=True, version=known)
                # 无 known_version 或版本不等时复用同版本稳定详情缓存，跳过查库与后处理。
                cached_entry = detail_payloads.get(key)
                if cached_entry and cached_entry[0] == prior[1]:
                    detail_payloads.move_to_end(key)
                    copied = cached_entry[1].copy()
                    if 'thread' in copied:
                        copied['thread'] = dict(copied['thread'])
                    return copied
        if local:
            if page == 1:
                detail = await asyncio.to_thread(bridge_mgr.session_page, owner, before)
            else:
                detail = await asyncio.to_thread(bridge_mgr.get_session_detail, owner)
            if not detail:
                return None
        else:
            thread = inputs['thread'].copy()

            def load_cloud_history():
                # 数据库读取与已读状态写入均在工作线程完成，避免并发预取卡住事件循环。
                current_thread = thread
                marked_read = False
                if not peek and current_thread.get('unread_done'):
                    current_thread = db.mark_thread_read(owner)
                    marked_read = True
                history = (db.message_page(owner, before, slim=slim) if page == 1
                           else dict(messages=db.list_messages(owner, slim=slim)))
                # 批量挂载主对话并发融合记录，确保刷新页面后仍可展示融合卡片与操作入口。
                _attach_main_merge_records(db, owner, history.get('messages'))
                return current_thread, history, marked_read

            thread, history, marked_read = await asyncio.to_thread(load_cloud_history)
            if marked_read:
                runner.broadcast_global(dict(type='thread_read', thread_id=owner))
                fresh_stamp = await asyncio.to_thread(detail_stamp, False, owner)
                rev = (*fresh_stamp, compaction_status, _digest(relay_state))
            if any(msg.get('engine') == 'agy' and msg.get('role') == 'assistant' and msg.get('status') != 'streaming'
                   for msg in history['messages']):
                await asyncio.to_thread(restore_agy_history, history['messages'], thread, compaction_status)
            attach_live_agy(history['messages'], thread, compaction_status)
            detail = dict(thread=_enrich_thread(runner, thread), compact_events=inputs['events'],
                          compaction_status=compaction_status, **history)
            await attach_followup_question(detail['thread'], detail['messages'], slim)
            if slim and not local and isinstance(detail.get('messages'), list):
                # 待回答消息在 slim 首屏需携带完整提问轨迹与提问工具事件，按消息号回补完整字段。
                pending_thread = detail.get('thread') if isinstance(detail.get('thread'), dict) else {}
                pending_payload = pending_thread.get('pending_question')
                pending_msg_id = None
                if isinstance(pending_payload, dict):
                    pending_msg_id = pending_payload.get('message_id')
                    if pending_msg_id is None:
                        pending_msg_id = pending_payload.get('turn_id')
                if pending_msg_id is not None:
                    try:
                        full_trace = await asyncio.to_thread(db.message_trace, owner, int(pending_msg_id))
                    except (TypeError, ValueError):
                        full_trace = None
                    if isinstance(full_trace, dict):
                        for index, item in enumerate(detail['messages']):
                            if isinstance(item, dict) and str(item.get('id')) == str(pending_msg_id):
                                merged = dict(item)
                                merged['tool_events'] = full_trace.get('tool_events') or []
                                if isinstance(full_trace.get('stage_metrics'), dict):
                                    merged['stage_metrics'] = full_trace['stage_metrics']
                                detail['messages'][index] = merged
                                break
            detail = _decorate_thread_relay_push(detail, relay_state)
        meta = detail.get('session') if local else detail['thread']
        version = None
        if not meta.get('running') and not any(msg.get('status') == 'streaming' for msg in detail['messages']):
            def build_version():
                # 摘要可能遍历较多消息，纯计算同样移出事件循环。
                context = [(msg['id'], metrics.get('context_snapshot')) for msg in detail['messages']
                           if (metrics := msg.get('stage_metrics') or {}).get('agy_usage_scope') == 'prompt']
                version = _digest([epoch, key, rev, detail.get('host'), context])
                expires = time.monotonic() + 5 if any(snap is None for _, snap in context) else float('inf')
                return version, expires

            version, expires = await asyncio.to_thread(build_version)
            if len(versions) >= 1024 and key not in versions:
                versions.pop(next(iter(versions)))
            versions[key] = rev, version, meta.get('unread_done'), meta.get('host_id'), detail.get('host'), expires
            if known == version:
                return dict(unchanged=True, version=version)
            detail['version'] = version
        if slim:
            slim_thread = detail.get('thread') if isinstance(detail.get('thread'), dict) else {}
            slim_pending = slim_thread.get('pending_question')
            slim_pending_id = None
            if isinstance(slim_pending, dict):
                slim_pending_id = slim_pending.get('message_id')
                if slim_pending_id is None:
                    slim_pending_id = slim_pending.get('turn_id')

            def _slim_detail_messages():
                out = []
                total_messages = len(detail['messages'])
                for index, message in enumerate(detail['messages']):
                    preserve = False
                    if isinstance(message, dict):
                        if slim_pending_id is not None and str(message.get('id')) == str(slim_pending_id):
                            preserve = True
                        elif (slim_thread.get('awaiting_input') and index == total_messages - 1
                              and slim_pending_id is None):
                            preserve = True
                    out.append(_slim_message(message, preserve_pending=preserve, db=db))
                return out

            detail['messages'] = await asyncio.to_thread(_slim_detail_messages)
        if version is not None:
            # 存入已完成瘦身且带合法 version 的稳定详情，并返回顶层浅拷贝防止外部修改污染缓存。
            detail_payloads[key] = (version, detail)
            detail_payloads.move_to_end(key)
            while len(detail_payloads) > detail_payload_limit:
                detail_payloads.popitem(last=False)
            return detail.copy()
        # 运行中或流式态会话不缓存完整载荷，同时清掉旧条目以免残留。
        detail_payloads.pop(key, None)
        return detail

    @app.get("/api/bootstrap")
    async def api_bootstrap(request: Request) -> dict[str, Any]:
        peer_ip, xff, xri = _extract_client_ip(request.headers, request.client.host if request.client else "")
        eff_ip = _effective_tailnet_ip(peer_ip, xff, xri)
        is_admin_tunnel = _is_admin_node(request)
        runtime_profile = _hub_config.get_runtime_profile()
        runtime_capabilities = _hub_config.get_runtime_capabilities(runtime_profile)
        engines_task = asyncio.create_task(runner.inspect_engines_status(force=False))
        threads_task = asyncio.create_task(asyncio.to_thread(threads_snapshot))
        if runtime_profile == "local":
            # 本机 local 模式跳过远端出口探测与 Tailscale whois 查询，避免无意义依赖。
            exits = []
            peer_info = {}
            engines, threads_snapshot_result = await asyncio.gather(engines_task, threads_task)
        else:
            exits_task = asyncio.create_task(exit_router.list_exits_with_status(force_probe=False))
            if is_admin_tunnel:
                engines, exits, threads_snapshot_result = await asyncio.gather(
                    engines_task, exits_task, threads_task
                )
                peer_info = {"ip": "admin-tunnel", "node": "管理员专属节点", "user": "admin"}
            else:
                if eff_ip not in whois_snapshots:
                    whois_snapshots[eff_ip] = Snapshot('whois', 300)
                peer_info = await whois_snapshots[eff_ip].get(lambda: dict(ip=eff_ip, node='', user=''), lambda: whois_cache.lookup(eff_ip))
                engines, exits, threads_snapshot_result = await asyncio.gather(
                    engines_task, exits_task, threads_task
                )
        threads, windows, version = threads_snapshot_result

        def _build_bootstrap_sync_payload() -> dict[str, Any]:
            # 配置、数据库与文件系统读取统一移至后台线程，避免阻塞主事件循环。
            cur_dots = getattr(app.state, "dots", None) or dots_mgr
            try:
                admin_panel_url = _hub_config.get_admin_panel_url(db)
            except ValueError:
                admin_panel_url = ''
            # 鉴权状态只计算一次并复用于 has_passcode 与 auth 字段，避免重复开销。
            auth_status = auth_mgr.status_payload(
                unlocked=True, admin_node_bypass=is_admin_tunnel,
                local_bypass=_local_direct_bypass(request),
            )
            discovered_auth_map = runner.get_discovered_auth_map()
            ui_prefs = _sanitize_ui_prefs(db.get_setting("ui_prefs") or {})
            if "lab_settings_v2" not in ui_prefs:
                ui_prefs["lab_settings_v2"] = True

            return {
            "engine_ui_meta": get_engine_ui_meta(),
            "context_windows": windows,
            "threads_version": version,
            "thread_history_enabled": db.get_setting('thread_history_enabled', True),
            "turn_controls": 1,
            "slash_capabilities": {"compact": True, "diff": True, "native": True, "discovery": True},
            "engines": engines,
            "discovered_engines": cd.get_enabled_discovered_engines(
                db, auth_map=discovered_auth_map),
            "installed_discovered_clis": cd.get_installed_discovered_clis(
                db, auth_map=discovered_auth_map),
            "builtin_agent": cd.get_builtin_agent_status(db),
            "engine_accounts": ea.all_accounts(db),
            "gateway_bindings": gb.bindings(db),
            "gateway_model_efforts": gb.public_model_efforts(db),
            "default_account_meta": gb.default_account_meta(db),
            "custom_providers": list_custom_providers(db, include_secret=False),
            "glm_config": dict(get_glm_config(db), account=ea.active(db, "glm")),
            "kimi_config": dict(get_kimi_config(db), account=ea.active(db, "kimi")),
            "dots_enabled": True,
            "dots_summary": (
                cur_dots.public_summary()
                if cur_dots is not None
                else {
                    "total": 0,
                    "enabled": 0,
                    "running": 0,
                    "needs_confirm": 0,
                    "notified_today": 0,
                    "silent_today": 0,
                }
            ),
            "exits": exits,
            "workspaces": _merged_workspaces(),
            "threads": threads,
            "pc_status": bridge_mgr.get_public_summary(),
            "pty_exit_id": exit_router.pty_exit_id,
            "peer": peer_info,
            "has_passcode": bool(auth_status["has_password"]),
            "auth": auth_status,
            "ui_prefs": ui_prefs,
            "remote_quota_presets": list(REMOTE_QUOTA_PRESETS),
            "provider_presets": list(PROVIDER_PRESETS),
            "local_title_models": thread_titles.list_local_title_models(db),
            "model_metadata_overrides": db.get_setting('model_metadata_overrides') or {},
            # 有效单价表：内置 < 自定义渠道上游单价 < 用户覆盖，前端直接以此为准。
            "model_pricing": telemetry_core.effective_model_pricing(db),
            "local_gateways": gb.list_local_gateways(db),
            "gateway_plugin_config": gb.get_gateway_plugin_config(db),
            "custom_exits": db.get_setting('custom_exits') or {},
            "admin_panel_url": admin_panel_url,
            "runtime": {
                "profile": runtime_profile,
                "capabilities": runtime_capabilities,
            },
            "workbench_customization": gsr.public_workbench_customization(db),
            "native_orchestrator": subagent_harness.get_native_orchestrator_spec(db),
            # 子代理运行参数出厂默认值与范围，前端「恢复默认」和缺省展示都以此为准。
            "subagent_runtime_defaults": dict(subagent_harness.SUBAGENT_RUNTIME_DEFAULTS),
            "subagent_runtime_limits": {key: list(value) for key, value in subagent_harness.SUBAGENT_RUNTIME_LIMITS.items()},
            # 并行隔离与冲突裁决策略默认值，供前端在 ui_prefs 未显式保存时对齐。
            "subagent_isolation_mode": merge_arbiter.DEFAULT_ISOLATION_MODE,
            "subagent_conflict_policy": merge_arbiter.DEFAULT_CONFLICT_POLICY,
            "subagent_merge_defaults": {
                "isolation_mode": merge_arbiter.DEFAULT_ISOLATION_MODE,
                "conflict_policy": merge_arbiter.DEFAULT_CONFLICT_POLICY,
            },
                "timezone": _hub_config.get_timezone_info() if hasattr(_hub_config, 'get_timezone_info') else {'name': 'Asia/Shanghai', 'offset_minutes': 480, 'label': '东八区'},
            }

        return await asyncio.to_thread(_build_bootstrap_sync_payload)

    @app.get("/api/ui-prefs")
    async def api_get_ui_prefs() -> dict[str, Any]:
        return {"ui_prefs": _sanitize_ui_prefs(db.get_setting("ui_prefs") or {})}

    def merge_ui_prefs(body):
        # 快照回滚契约：白名单字段显式传 null 即删除该覆盖键（标题引擎/模型保留旧空串语义）；
        # remove_keys 可精准删除任意已保存的白名单覆盖键，用于还原“原本键不存在”的快照。
        existing = _sanitize_ui_prefs(db.get_setting("ui_prefs") or {})
        # 保存变更前的独立副本，用于判断本次提交是否真正产生了变化。
        before = copy.deepcopy(existing)
        patch = _sanitize_ui_prefs(body)
        if isinstance(body, dict) and 'last_engine' in body:
            engine = str(body['last_engine'] or '').strip()
            _validate_main_engine(engine)
            if engine != existing.get('last_engine'):
                saved = (existing.get('engine_models') or {}).get(engine, {})
                for key in ('model', 'effort', 'account_mode', 'account'):
                    field = 'last_' + key
                    if field not in patch:
                        if key in saved:
                            patch[field] = saved[key]
                        else:
                            existing.pop(field, None)
        if isinstance(body, dict) and ('last_account_mode' in body or 'last_account' in body):
            requested = {k:body['last_' + k] for k in ('account_mode', 'account') if 'last_' + k in body}
            policy = _choice_patch(requested, sending=True)
            patch.update(last_account_mode=policy['preferred_account_mode'], last_account=policy['preferred_account'])
        # 引擎级偏好按键浅合并：一端只提交某个引擎时，保留另一端已保存的其它引擎条目。
        for key in ("subagent_models", "engine_models"):
            if isinstance(patch.get(key), dict) and isinstance(existing.get(key), dict):
                merged = dict(existing[key])
                merged.update(patch[key])
                patch[key] = merged
        # 账号锁定表按引擎键增量合并：非空字符串写入，空字符串或 None 删除该引擎键。
        for key in ('account_locks', 'subagent_account_locks'):
            raw_map = body.get(key) if isinstance(body, dict) else None
            if not isinstance(raw_map, dict):
                continue
            merged = dict(existing[key]) if isinstance(existing.get(key), dict) else {}
            for engine_key, account_value in _sanitize_lock_map(raw_map, keep_empty=True).items():
                if account_value:
                    merged[engine_key] = account_value
                else:
                    merged.pop(engine_key, None)
            patch[key] = merged
        # 分渠道水线按渠道键增量合并：None 删除该渠道覆盖恢复默认，整值 null 重置整个字段。
        raw_channel_map = body.get('min_usable_credits_by_channel') if isinstance(body, dict) else None
        if isinstance(raw_channel_map, dict):
            existing_map = existing.get('min_usable_credits_by_channel')
            merged_map = dict(existing_map) if isinstance(existing_map, dict) else {}
            for channel_key, channel_value in (patch.get('min_usable_credits_by_channel') or {}).items():
                if channel_value is None:
                    merged_map.pop(channel_key, None)
                else:
                    merged_map[channel_key] = channel_value
            patch['min_usable_credits_by_channel'] = merged_map
        # 显式删键仅作用于已清洗白名单中的字段；未知键与敏感键既不会落库也不会被删除。
        remove_keys = body.get('remove_keys') if isinstance(body, dict) else None
        if isinstance(remove_keys, list):
            for key in remove_keys[:100]:
                if isinstance(key, str) and (key in existing or key in patch):
                    existing.pop(key, None)
                    patch.pop(key, None)
        existing.update(patch)
        for key in [key for key, value in existing.items() if value is None]:
            existing.pop(key)
        # 落库只保留非空锁定项，但清空时保留空字典，确保跨端广播能明确表达“已解锁”。
        for key in ('account_locks', 'subagent_account_locks'):
            value = existing.get(key)
            if isinstance(value, dict):
                existing[key] = {engine_key: account for engine_key, account in value.items() if account}
        mode = patch.get('last_account_mode')
        engine = existing.get('last_engine')
        if engine and mode:
            try:
                account = gb.resolve_main_account(db, engine, existing.get('last_model'), mode,
                                                  existing.get('last_account', ''))
                gb.validate_main_effort(db, engine, existing.get('last_model'), existing.get('last_effort'), account)
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
        db.set_setting("ui_prefs", existing)
        return before, patch, existing

    def save_ui_prefs(body):
        with db._lock, db._connect() as conn:
            if not conn.in_transaction:
                conn.execute('BEGIN IMMEDIATE')
            return merge_ui_prefs(body)

    @app.post("/api/ui-prefs")
    async def api_save_ui_prefs(request: Request) -> dict[str, Any]:
        body = await request.json()
        before, patch, existing = await asyncio.to_thread(save_ui_prefs, body)
        # 本机网关显示开关变化时，作废旧快照，避免下次读取复用隐藏前的探测结果。
        if bool(before.get("show_local_gateways", False)) != bool(existing.get("show_local_gateways", False)):
            usage_gateways.invalidate()
        # 仅当确有字段变化时才广播，避免重复提交相同值触发无意义的多端刷新。
        if patch and existing != before:
            runner.broadcast_global({'type': 'ui_prefs_updated', 'ui_prefs': existing})
        return {"ok": True, "ui_prefs": existing}

    @app.post("/api/exits/probe")
    async def api_probe_exits() -> dict[str, Any]:
        exits = await exit_router.list_exits_with_status(force_probe=True)
        return {"exits": exits, "pty_exit_id": exit_router.pty_exit_id}

    @app.post("/api/engines/refresh")
    async def api_refresh_engines() -> dict[str, Any]:
        ea.prune_unlogged_defaults(db)
        ea.sync_workbuddy_account_sites(db)
        cooldown_changes = af.reconcile_account_cooldowns(db, active_only=True)
        if cooldown_changes.get('cleared'):
            _invalidate_quota_caches()
            runner.broadcast_global({'type': 'usage_updated', 'cooldowns_changed': True})
        engines = await runner.inspect_engines_status(force=True)
        auth_map = runner.get_discovered_auth_map()
        engine_accounts = ea.all_accounts(db)
        return {
            "engines": engines,
            "discovered_engines": cd.get_enabled_discovered_engines(db, auth_map=auth_map),
            "installed_discovered_clis": cd.get_installed_discovered_clis(db, auth_map=auth_map),
            "engine_accounts": engine_accounts,
            "gateway_bindings": gb.bindings(db),
            "gateway_model_efforts": gb.public_model_efforts(db),
            "default_account_meta": gb.default_account_meta(db),
            "custom_providers": list_custom_providers(db, include_secret=False),
            "glm_config": dict(get_glm_config(db), account=ea.active(db, "glm")),
            "kimi_config": dict(get_kimi_config(db), account=ea.active(db, "kimi")),
        }

    def _set_main_account_lock(engine: str, account: str, lock: bool) -> tuple[bool, dict[str, Any]]:
        """仅维护 ui_prefs.account_locks[engine]，不改动任何子代理账号偏好。"""
        original = db.get_setting('ui_prefs') or {}
        original = copy.deepcopy(original) if isinstance(original, dict) else {}
        prefs = copy.deepcopy(original)
        locks = dict(prefs.get('account_locks')) if isinstance(prefs.get('account_locks'), dict) else {}
        if lock and account:
            locks[engine] = account
        else:
            locks.pop(engine, None)
        if locks:
            prefs['account_locks'] = locks
        elif 'account_locks' in prefs:
            # 解锁后保留空字典，便于清洗与广播明确下发 account_locks: {} 清除其他标签页旧锁；
            # 原本没有该键时不凭空写入，避免影响旧场景断言。
            prefs['account_locks'] = {}
        if prefs != original:
            db.set_setting('ui_prefs', prefs)
            return True, prefs
        return False, original

    def _sync_subagent_account_prefs(engine: str, account: str, *, previous_account: str,
                                     main_engine: str, lock: bool | None) -> tuple[bool, dict[str, Any]]:
        """调用账号模块反向同步子代理偏好；lock 参数按并行模块实际签名兼容传入。"""
        kwargs: dict[str, Any] = dict(previous_account=previous_account, main_engine=main_engine)
        supports_lock = False
        try:
            params = inspect.signature(ea.sync_subagent_prefs_on_account_change).parameters
            supports_lock = 'lock' in params or any(
                param.kind is inspect.Parameter.VAR_KEYWORD for param in params.values())
        except (TypeError, ValueError):
            supports_lock = False
        if lock is not None and supports_lock:
            kwargs['lock'] = lock
        changed, updated = ea.sync_subagent_prefs_on_account_change(db, engine, account, **kwargs)
        if lock is not None and not supports_lock:
            # 并行模块尚未合入 lock 参数时，本地兜底只维护主账号锁定表，保证不丢锁定意图。
            lock_changed, lock_prefs = _set_main_account_lock(engine, account, lock)
            if lock_changed:
                return True, lock_prefs
        return changed, updated

    def verified_account(engine, body, *, allow_initial_default=False):
        try:
            return ea.choose(db, engine, body.get('account', ea.DEFAULT), allow_initial_default=allow_initial_default)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    def _account_directory_map() -> dict[tuple[str, str], str]:
        """读取引擎账号名录：(engine, account_id) -> 可读名称；WorkBuddy 按站点映射逻辑引擎。"""
        directory: dict[tuple[str, str], str] = {}
        for eng in ENGINE_SPECS:
            if is_workbuddy_engine(eng):
                continue
            try:
                group = ea.accounts(db, eng)
            except Exception:
                continue
            for row in group.get('items') or []:
                if not isinstance(row, dict):
                    continue
                aid = str(row.get('id') or '')
                if aid:
                    directory[(eng, aid)] = str(row.get('name') or aid)
        try:
            wb_storage = ea.all_workbuddy_accounts(db)
        except Exception:
            wb_storage = {}
        for row in wb_storage.get('items') or []:
            if not isinstance(row, dict):
                continue
            aid = str(row.get('id') or '')
            if not aid:
                continue
            site = str(row.get('site') or '').strip().lower()
            eng = 'workbuddy_intl' if site in (
                'international', 'intl', 'global', '国际', '国际站') else 'workbuddy'
            directory[(eng, aid)] = str(row.get('name') or aid)
        return directory

    def _load_account_groups_and_directory() -> tuple[dict[str, dict[str, Any]],
                                                     dict[tuple[str, str], str]]:
        """一次性加载全引擎账号组并派生账号名称目录，避免同一请求重复扫描凭据目录。"""
        groups: dict[str, dict[str, Any]] = {}
        directory: dict[tuple[str, str], str] = {}
        wb_storage: dict[str, Any] = {}
        try:
            raw_wb = ea.all_workbuddy_accounts(db)
            if isinstance(raw_wb, dict):
                wb_storage = raw_wb
        except Exception:
            wb_storage = {}
        for name in ENGINE_SPECS:
            if is_workbuddy_engine(name):
                # WorkBuddy 双站共用一份底层存储，只规范化一次后切分逻辑引擎视图。
                try:
                    view_fn = getattr(ea, '_workbuddy_engine_view', None)
                    group = (view_fn(db, name, wb_storage) if callable(view_fn)
                             else ea.accounts(db, name))
                except Exception:
                    continue
            else:
                try:
                    group = ea.accounts(db, name)
                except Exception:
                    # 单个引擎读取失败不影响其余引擎账号与统计响应。
                    continue
            if not isinstance(group, dict):
                continue
            groups[name] = group
            if is_workbuddy_engine(name):
                # WorkBuddy 名称统一由下方合并账号表按站点写入目录，避免双站重复键覆盖。
                continue
            for row in group.get('items') or []:
                if not isinstance(row, dict):
                    continue
                aid = str(row.get('id') or '')
                if not aid:
                    continue
                directory[(name, aid)] = str(row.get('name') or aid)
        # 以合并账号表兜底补齐 WorkBuddy 站点归属与名称，保持与账号目录映射完全一致。
        for row in wb_storage.get('items') or []:
            if not isinstance(row, dict):
                continue
            aid = str(row.get('id') or '')
            if not aid:
                continue
            site = str(row.get('site') or '').strip().lower()
            eng = 'workbuddy_intl' if site in (
                'international', 'intl', 'global', '国际', '国际站') else 'workbuddy'
            directory[(eng, aid)] = str(row.get('name') or aid)
        return groups, directory

    def _workbuddy_usage_context(engine: str, account_id: str) -> tuple[str, Any, str]:
        """解析账号用量明细的站点、HOME 与 WorkBuddy CLI 路径。"""
        site = 'International' if engine == 'workbuddy_intl' else ''
        if engine == 'workbuddy':
            try:
                detected = ea.account_site(db, 'workbuddy', account_id)
                if detected in ('China', 'International'):
                    site = detected
            except Exception:
                pass
            if site not in ('China', 'International'):
                for snap_engine in ('workbuddy', 'workbuddy_intl'):
                    try:
                        snapshot = af.get_credit_quota_snapshot(db, snap_engine, account_id)
                    except Exception:
                        snapshot = None
                    snap_site = str((snapshot or {}).get('site') or '')
                    if snap_site in ('China', 'International'):
                        site = snap_site
                        break
        try:
            legacy = ea._default_home(engine)
            home = ea.home(engine, account_id, legacy)
        except Exception:
            home = ''
        binary = str(
            (ENGINE_SPECS.get(engine) or {}).get('binary')
            or (ENGINE_SPECS.get('workbuddy') or {}).get('binary') or '')
        return site, home, binary

    def _merge_account_usage_rows(rows: list[dict[str, Any]],
                                 directory: dict[tuple[str, str], str] | None = None
                                 ) -> list[dict[str, Any]]:
        """合并 WorkBuddy 双站同账号历史并补齐 account_name，保持严格输出结构。"""
        if directory is None:
            directory = _account_directory_map()
        merged: dict[tuple[str, str], dict[str, Any]] = {}

        def _new_model(model: str) -> dict[str, Any]:
            return {
                'model': model,
                'input_tokens': 0,
                'cached_tokens': 0,
                'output_tokens': 0,
                'reasoning_tokens': 0,
                'calls': 0,
                'cost_usd': 0.0,
                'last_used_at': 0.0,
            }

        def _historical_name(raw, slot=None) -> str:
            for source in (raw, slot or {}):
                name = str(source.get('historical_account_name') or '').strip()
                account_id = str(raw.get('account_id') or source.get('account_id') or '')
                if (name and name != '__untracked__'
                        and name.lower() != 'default'
                        and name != account_id
                        and not re.fullmatch(r'[0-9a-fA-F]{32}', name)):
                    return name
            return ''

        def _display_name(raw, name, slot=None) -> str:
            account_id = str(raw.get('account_id') or '')
            if account_id == '__untracked__':
                return '未归属账号'
            if name and not (account_id == 'default' and name == 'default'):
                return name
            historical = _historical_name(raw, slot)
            if account_id == 'default':
                return historical or '默认账号'
            if not historical:
                return '已删除账号'
            suffix = '（已删除）'
            return historical if historical.endswith(suffix) else historical + suffix

        for raw in rows or []:
            if not isinstance(raw, dict):
                continue
            engine = str(raw.get('engine') or '')
            account_id = str(raw.get('account_id') or '') or '__untracked__'
            if is_workbuddy_engine(engine) and account_id != '__untracked__':
                if (engine, account_id) not in directory:
                    for candidate in ('workbuddy', 'workbuddy_intl'):
                        if (candidate, account_id) in directory:
                            engine = candidate
                            break
            name = directory.get((engine, account_id))
            key = (engine, account_id)
            slot = merged.get(key)
            name = _display_name(raw, name, slot)
            historical = _historical_name(raw, slot)
            if slot is None:
                slot = {
                    'engine': engine,
                    'account_id': account_id,
                    'account_name': name,
                    'historical_account_name': historical,
                    'input_tokens': 0,
                    'cached_tokens': 0,
                    'output_tokens': 0,
                    'reasoning_tokens': 0,
                    'calls': 0,
                    'cost_usd': 0.0,
                    'last_used_at': 0.0,
                    'models': {},
                }
                merged[key] = slot
            elif name and (slot['account_name'] == account_id or not slot['account_name']):
                slot['account_name'] = name
            in_t = int(raw.get('input_tokens') or 0)
            ca_t = int(raw.get('cached_tokens') or 0)
            out_t = int(raw.get('output_tokens') or 0)
            rea_t = int(raw.get('reasoning_tokens') or 0)
            calls = int(raw.get('calls') or 0)
            cost = float(raw.get('cost_usd') or 0.0)
            last_ts = float(raw.get('last_used_at') or 0.0)
            slot['input_tokens'] += in_t
            slot['cached_tokens'] += ca_t
            slot['output_tokens'] += out_t
            slot['reasoning_tokens'] += rea_t
            slot['calls'] += calls
            slot['cost_usd'] += cost
            if last_ts > slot['last_used_at']:
                slot['last_used_at'] = last_ts
            if historical and last_ts >= slot.get('_historical_ts', float('-inf')):
                slot['historical_account_name'] = historical
                slot['_historical_ts'] = last_ts
                if not directory.get((engine, account_id)) and account_id != '__untracked__':
                    slot['account_name'] = _display_name(raw, '', slot)
            for raw_model in raw.get('models') or []:
                if not isinstance(raw_model, dict):
                    continue
                model_name = str(raw_model.get('model') or '')
                mslot = slot['models'].get(model_name)
                if mslot is None:
                    mslot = _new_model(model_name)
                    slot['models'][model_name] = mslot
                m_in = int(raw_model.get('input_tokens') or 0)
                m_ca = int(raw_model.get('cached_tokens') or 0)
                m_out = int(raw_model.get('output_tokens') or 0)
                m_rea = int(raw_model.get('reasoning_tokens') or 0)
                m_calls = int(raw_model.get('calls') or 0)
                m_cost = float(raw_model.get('cost_usd') or 0.0)
                m_last = float(raw_model.get('last_used_at') or 0.0)
                mslot['input_tokens'] += m_in
                mslot['cached_tokens'] += m_ca
                mslot['output_tokens'] += m_out
                mslot['reasoning_tokens'] += m_rea
                mslot['calls'] += m_calls
                mslot['cost_usd'] += m_cost
                if m_last > mslot['last_used_at']:
                    mslot['last_used_at'] = m_last
        result: list[dict[str, Any]] = []
        for slot in merged.values():
            models = []
            for mslot in slot['models'].values():
                models.append({
                    'model': mslot['model'],
                    'input_tokens': mslot['input_tokens'],
                    'cached_tokens': mslot['cached_tokens'],
                    'output_tokens': mslot['output_tokens'],
                    'reasoning_tokens': mslot['reasoning_tokens'],
                    'total_tokens': mslot['input_tokens'] + mslot['output_tokens'],
                    'calls': mslot['calls'],
                    'cost_usd': round(mslot['cost_usd'], 6),
                    'last_used_at': mslot['last_used_at'],
                })
            if is_workbuddy_engine(slot['engine']):
                acct_site, acct_home, wb_binary = _workbuddy_usage_context(
                    slot['engine'], slot['account_id'])
                meta_cache: dict[str, dict[str, Any] | None] = {}
                for model in models:
                    model_name = model['model']
                    if model_name not in meta_cache:
                        meta_cache[model_name] = workbuddy_models.resolve_model_billing_meta(
                            model_name, site=acct_site, home=acct_home, binary=wb_binary)
                    meta = meta_cache[model_name]
                    if meta:
                        model['billing'] = meta.get('billing', '')
                        model['rate'] = meta.get('rate')
                        model['limited_free'] = bool(meta.get('limited_free'))
                        model['rate_tag'] = meta.get('rate_tag', '')
            models.sort(key=lambda item: (-item['total_tokens'], item['model']))
            result.append({
                'engine': slot['engine'],
                'account_id': slot['account_id'],
                'account_name': slot['account_name'],
                'historical_account_name': slot.get('historical_account_name') or '',
                'input_tokens': slot['input_tokens'],
                'cached_tokens': slot['cached_tokens'],
                'output_tokens': slot['output_tokens'],
                'reasoning_tokens': slot['reasoning_tokens'],
                'total_tokens': slot['input_tokens'] + slot['output_tokens'],
                'calls': slot['calls'],
                'cost_usd': round(slot['cost_usd'], 6),
                'last_used_at': slot['last_used_at'],
                'models': models,
            })
        result.sort(key=lambda item: (
            item['account_id'] == '__untracked__',
            -item['total_tokens'],
            item['engine'],
            item['account_id'],
        ))
        return result

    # 积分池倍率提示缓存：按 (引擎, 站点, 活跃账号) 缓存 300 秒，避免快速额度刷新反复读磁盘目录。
    _credit_rate_hint_cache: dict[tuple[str, str, str], tuple[float, dict[str, Any] | None]] = {}
    # 后台预热任务登记表：按缓存键单飞，防止 quotas_only 冷启动并发重复读取目录。
    _credit_rate_hint_bg_tasks: dict[tuple[str, str, str], asyncio.Task[Any]] = {}
    _CREDIT_RATE_HINT_TTL = 300.0
    # 各站点目录中优先选取的 DeepSeek 付费模型顺序。
    _WB_DEEPSEEK_RATE_PREFERENCE = (
        'deepseek-v4.1-flash-sg',
        'deepseek-v4.1-flash',
        'deepseek-v3.1',
    )

    def _credit_rate_hint_cache_key(eng_name: str,
                                    grp: dict[str, Any] | None) -> tuple[str, str, str]:
        """生成积分池倍率提示缓存键，站点按逻辑引擎固定映射避免跨站混用。"""
        target_site = workbuddy_engine_site(eng_name)
        active_id = str((grp or {}).get('active') or '')
        return str(eng_name or ''), target_site, active_id

    def _peek_credit_rate_hint(eng_name: str,
                               grp: dict[str, Any] | None) -> tuple[bool, dict[str, Any] | None]:
        """命中未过期内存缓存时返回提示副本；未命中或过期时返回 (False, None)。"""
        key = _credit_rate_hint_cache_key(eng_name, grp)
        cached = _credit_rate_hint_cache.get(key)
        if cached is None:
            return False, None
        cached_at, cached_hint = cached
        if time.monotonic() - cached_at >= _CREDIT_RATE_HINT_TTL:
            _credit_rate_hint_cache.pop(key, None)
            return False, None
        return True, (dict(cached_hint) if isinstance(cached_hint, dict) else None)

    def _schedule_credit_rate_hint_prewarm(eng_name: str,
                                           grp: dict[str, Any] | None) -> None:
        """在后台线程预热积分池倍率提示缓存，不阻塞当前快速额度请求。"""
        key = _credit_rate_hint_cache_key(eng_name, grp)
        existing = _credit_rate_hint_bg_tasks.get(key)
        if existing is not None and not existing.done():
            # 同键已有在途预热任务时直接复用，避免重复读取磁盘目录。
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        async def _bg_job() -> None:
            try:
                await asyncio.to_thread(_resolve_pool_credit_rate_hint, eng_name, grp, None)
            except asyncio.CancelledError:
                raise
            except Exception:
                return None

        try:
            bg_task = loop.create_task(_bg_job())
        except Exception:
            return
        _credit_rate_hint_bg_tasks[key] = bg_task

        def _finished(done: asyncio.Task[Any]) -> None:
            # 完成回调清理单飞登记并取回异常，避免未消费告警。
            if _credit_rate_hint_bg_tasks.get(key) is done:
                _credit_rate_hint_bg_tasks.pop(key, None)
            if not done.cancelled():
                done.exception()

        bg_task.add_done_callback(_finished)

    def _positive_paid_rate_meta(model_id: str, target_site: str,
                                 acct_home: Any, wb_binary: str) -> dict[str, Any] | None:
        """按目标站点解析模型计费元数据，仅接受正数且非限免的真实付费倍率。"""
        if not model_id:
            return None
        try:
            meta = workbuddy_models.resolve_model_billing_meta(
                model_id, site=target_site, home=acct_home or '', binary=wb_binary or '')
        except Exception:
            return None
        if not isinstance(meta, dict):
            return None
        rate = meta.get('rate')
        if (not isinstance(rate, (int, float)) or isinstance(rate, bool)
                or not math.isfinite(float(rate)) or float(rate) <= 0
                or meta.get('limited_free')):
            return None
        return meta

    def _credit_rate_hint_from_meta(model_id: str, meta: dict[str, Any],
                                    source: str) -> dict[str, Any]:
        """把模型计费元数据整理为前端展示用的倍率提示结构。"""
        rate = float(meta.get('rate'))
        return {
            'model': str(model_id),
            'rate': rate,
            'rate_tag': str(meta.get('rate_tag') or f'{rate:g}×'),
            'source': source,
        }

    def _configured_engine_models(eng_name: str) -> list[str]:
        """读取系统设置中该引擎已配置的具体模型，按优先级去重返回。"""
        try:
            prefs = db.get_setting('ui_prefs') or {}
        except Exception:
            prefs = {}
        if not isinstance(prefs, dict):
            return []
        names: list[str] = []

        def _add(value: Any) -> None:
            if isinstance(value, str):
                cleaned = value.strip()
                if cleaned and cleaned not in names:
                    names.append(cleaned)

        engine_models = prefs.get('engine_models')
        if isinstance(engine_models, dict):
            entry = engine_models.get(eng_name)
            if isinstance(entry, dict):
                _add(entry.get('model'))
        subagent_models = prefs.get('subagent_models')
        if isinstance(subagent_models, dict):
            entry = subagent_models.get(eng_name)
            if isinstance(entry, dict):
                _add(entry.get('model'))
        if str(prefs.get('default_subagent') or '') == eng_name:
            _add(prefs.get('default_subagent_model'))
        if str(prefs.get('last_engine') or '') == eng_name:
            _add(prefs.get('last_model'))
        recent_models = prefs.get('recent_models')
        if isinstance(recent_models, list):
            for item in recent_models:
                if isinstance(item, dict) and str(item.get('engine') or '') == eng_name:
                    _add(item.get('model'))
        return names

    def _active_usage_credit_rate_hint(eng_name: str, target_site: str,
                                       analytics_rows: Any) -> dict[str, Any] | None:
        """从近期真实消耗记录中筛选归属该引擎与站点的最高消耗付费模型。"""
        if not isinstance(analytics_rows, list):
            return None
        best_key: tuple[int, int] | None = None
        best_hint: dict[str, Any] | None = None
        for row in analytics_rows:
            if not isinstance(row, dict):
                continue
            if str(row.get('engine') or '') != eng_name:
                continue
            account_id = str(row.get('account_id') or '')
            if not account_id or account_id == '__untracked__':
                continue
            try:
                ctx_site, acct_home, wb_binary = _workbuddy_usage_context(eng_name, account_id)
            except Exception:
                continue
            # 账号识别站点与目标站点不一致时跳过，防止国内站与国际站倍率混用。
            if ctx_site in ('China', 'International') and ctx_site != target_site:
                continue
            for model in row.get('models') or []:
                if not isinstance(model, dict):
                    continue
                model_name = str(model.get('model') or '').strip()
                if not model_name:
                    continue
                meta = _positive_paid_rate_meta(model_name, target_site, acct_home, wb_binary)
                if meta is None:
                    continue
                try:
                    total_tokens = model.get('total_tokens')
                    if total_tokens is None:
                        total_tokens = (int(model.get('input_tokens') or 0)
                                        + int(model.get('output_tokens') or 0))
                    total_tokens = int(total_tokens or 0)
                except (TypeError, ValueError):
                    total_tokens = 0
                try:
                    calls = int(model.get('calls') or 0)
                except (TypeError, ValueError):
                    calls = 0
                rank = (total_tokens, calls)
                if best_key is None or rank > best_key:
                    best_key = rank
                    best_hint = _credit_rate_hint_from_meta(model_name, meta, 'active_usage')
        return best_hint

    def _catalog_credit_rate_hint(eng_name: str, target_site: str,
                                  grp: dict[str, Any] | None) -> dict[str, Any] | None:
        """从目标站点的账号目录或参考目录中解析付费模型倍率提示。"""
        active_id = str((grp or {}).get('active') or '')
        account_ids: list[str] = []
        if active_id:
            account_ids.append(active_id)
        for item in (grp or {}).get('items') or []:
            if isinstance(item, dict):
                aid = str(item.get('id') or '')
                if aid:
                    account_ids.append(aid)
        if not account_ids:
            account_ids.append('')
        seen: set[str] = set()
        contexts: list[tuple[bool, str, str]] = []
        for aid in account_ids:
            if aid in seen:
                continue
            seen.add(aid)
            try:
                ctx_site, acct_home, wb_binary = _workbuddy_usage_context(eng_name, aid)
            except Exception:
                continue
            if ctx_site in ('China', 'International') and ctx_site != target_site:
                continue
            home_text = str(acct_home or '')
            has_cache = False
            if home_text:
                try:
                    has_cache = (Path(home_text) / workbuddy_models.CACHE).is_file()
                except OSError:
                    has_cache = False
            contexts.append((has_cache, home_text, str(wb_binary or '')))
        # 优先尝试带本地目录缓存的账号，活跃账号保持最前。
        ordered = ([item for item in contexts if item[0]]
                   + [item for item in contexts if not item[0]])
        catalog_ids: dict[str, str] = {}
        selected_home = ''
        selected_binary = ''
        for _has_cache, home_text, binary_text in ordered:
            home_path: Any = Path(home_text) if home_text else ''
            try:
                ids = workbuddy_models.catalog_model_ids(
                    home_path, binary_text, site=target_site)
            except Exception:
                ids = set()
            cleaned = {
                str(mid).strip(): str(mid).strip()
                for mid in (ids or [])
                if isinstance(mid, str) and str(mid).strip()
            }
            if cleaned:
                catalog_ids = {mid.lower(): mid for mid in sorted(cleaned.values())}
                selected_home = home_path
                selected_binary = binary_text
                break
        if not catalog_ids:
            return None
        # 优先采用系统设置中该引擎配置的具体模型（需属于目标站点目录且为正数付费倍率）。
        for configured in _configured_engine_models(eng_name):
            model_id = catalog_ids.get(configured.strip().lower())
            if not model_id:
                continue
            meta = _positive_paid_rate_meta(
                model_id, target_site, selected_home, selected_binary)
            if meta is not None:
                return _credit_rate_hint_from_meta(model_id, meta, 'catalog')
        # 其次优先目标站点目录中的 DeepSeek 付费模型。
        for preferred in _WB_DEEPSEEK_RATE_PREFERENCE:
            model_id = catalog_ids.get(preferred.lower())
            if not model_id:
                continue
            meta = _positive_paid_rate_meta(
                model_id, target_site, selected_home, selected_binary)
            if meta is not None:
                return _credit_rate_hint_from_meta(model_id, meta, 'catalog')
        for lowered in sorted(catalog_ids):
            if not lowered.startswith('deepseek'):
                continue
            model_id = catalog_ids[lowered]
            meta = _positive_paid_rate_meta(
                model_id, target_site, selected_home, selected_binary)
            if meta is not None:
                return _credit_rate_hint_from_meta(model_id, meta, 'catalog')
        # 最后回退到目标站点目录中倍率最低的正数付费模型。
        best_rate: float | None = None
        best_hint: dict[str, Any] | None = None
        for lowered in sorted(catalog_ids):
            model_id = catalog_ids[lowered]
            meta = _positive_paid_rate_meta(
                model_id, target_site, selected_home, selected_binary)
            if meta is None:
                continue
            rate = float(meta.get('rate'))
            if best_rate is None or (rate, model_id) < (best_rate, str((best_hint or {}).get('model') or '')):
                best_rate = rate
                best_hint = _credit_rate_hint_from_meta(model_id, meta, 'catalog')
        return best_hint

    def _resolve_pool_credit_rate_hint(eng_name: str, grp: dict[str, Any] | None,
                                       analytics_rows: Any) -> dict[str, Any] | None:
        """解析积分池引擎顶卡的真实付费模型倍率提示；解析不到时返回 None。"""
        if not is_workbuddy_engine(eng_name):
            return None
        target_site = workbuddy_engine_site(eng_name)
        if target_site not in ('China', 'International'):
            return None
        # 第一优先级：当前请求已装饰倍率后的近期真实付费消耗模型。
        try:
            active_hint = _active_usage_credit_rate_hint(eng_name, target_site, analytics_rows)
        except Exception:
            active_hint = None
        if active_hint is not None:
            return active_hint
        # 第二优先级：带 300 秒内存缓存的目录参考付费模型。
        key = _credit_rate_hint_cache_key(eng_name, grp)
        cached = _credit_rate_hint_cache.get(key)
        if cached is not None and time.monotonic() - cached[0] < _CREDIT_RATE_HINT_TTL:
            hint = cached[1]
            return dict(hint) if isinstance(hint, dict) else None
        try:
            hint = _catalog_credit_rate_hint(eng_name, target_site, grp)
        except Exception:
            hint = None
        if len(_credit_rate_hint_cache) >= 64 and key not in _credit_rate_hint_cache:
            _credit_rate_hint_cache.pop(next(iter(_credit_rate_hint_cache)))
        _credit_rate_hint_cache[key] = (time.monotonic(), hint)
        return dict(hint) if isinstance(hint, dict) else None

    def _decorate_analytics_accounts(analytics: Any,
                                     directory: dict[tuple[str, str], str] | None = None,
                                     merged_by_account: list[dict[str, Any]] | None = None
                                     ) -> Any:
        """统一 analytics.by_account 与 daily[].by_account 的账号名称口径。"""
        if not isinstance(analytics, dict):
            return analytics
        if directory is None:
            directory = _account_directory_map()
        result = dict(analytics)
        if merged_by_account is None:
            result['by_account'] = _merge_account_usage_rows(
                analytics.get('by_account') or [], directory)
        else:
            result['by_account'] = merged_by_account
        daily = result.get('daily')
        if isinstance(daily, list):
            result['daily'] = [
                dict(item, by_account=_merge_account_usage_rows(
                    item.get('by_account') or [], directory))
                if isinstance(item, dict) else item
                for item in daily
            ]
        return result

    def _reconcile_key_cooldowns(engine: str, account: str) -> None:
        result = af.reconcile_account_cooldowns(db, engine=engine, account_id=account, active_only=False)
        if result.get('cleared'):
            runner.invalidate_auth_cache()
            _invalidate_quota_caches()
            runner.broadcast_global({'type': 'usage_updated', 'engine': engine,
                                     'cooldowns_changed': True})

    async def _refresh_after_account_key_change(
        engine: str, account: str = '', previous_fp: str = '',
    ) -> list[dict[str, Any]]:
        """账号 Key 变更后统一刷新索引、鉴权/配额缓存、引擎状态并广播。"""
        ea.sync_engine(db, engine)
        if account:
            current_fp = ea.account_identity_fp(db, engine, account)
            if previous_fp != current_fp:
                af.clear_account_cooldown(db, engine, account, clear_identity_baseline=True)
            _reconcile_key_cooldowns(engine, account)
        await close_cli_pools()
        runner.invalidate_auth_cache()
        _invalidate_quota_caches()
        _invalidate_workbuddy_site_cache_safe(account or None)
        group = ea.accounts(db, engine)
        runner.broadcast_global({'type': 'engine_account_changed', 'engine': engine, 'group': group})
        return await runner.inspect_engines_status(force=True)

    def _account_key_payload(state: dict[str, Any], engines: list[dict[str, Any]]) -> dict[str, Any]:
        """统一 Key 状态响应只透传脱敏字段与账号/引擎元数据。"""
        return {
            'ok': True,
            **state,
            'engine_accounts': ea.all_accounts(db),
            'default_account_meta': gb.default_account_meta(db),
            'engines': engines,
        }

    def _account_cooldown_snapshot():
        """额度快速刷新只读账号冷却映射，不查询或合并 messages 用量统计。"""
        cooldown_rows = af.list_active_cooldowns(db)
        cooldown_map: dict[tuple[str, str], list[dict[str, Any]]] = {}
        for cd in cooldown_rows:
            cooldown_map.setdefault((cd['engine'], cd['account_id']), []).append(cd)
        return {}, cooldown_map, cooldown_rows

    def _account_activity_snapshot(days: int = 0, base_rows: list[dict[str, Any]] | None = None,
                                  directory: dict[tuple[str, str], str] | None = None):
        raw_rows = base_rows if base_rows is not None else db.query_account_model_usage(days=days)
        merged_rows = _merge_account_usage_rows(raw_rows, directory)
        usage_map = {
            (row['engine'], row['account_id']): row
            for row in merged_rows if row['account_id'] != '__untracked__'
        }
        cooldown_rows = af.list_active_cooldowns(db)
        cooldown_map: dict[tuple[str, str], list[dict[str, Any]]] = {}
        for cd in cooldown_rows:
            cooldown_map.setdefault((cd['engine'], cd['account_id']), []).append(cd)
        return usage_map, cooldown_map, cooldown_rows, merged_rows

    def _attach_account_activity(target: dict[str, Any], engine: str, account_id: str,
                                 usage_map: dict[tuple[str, str], dict[str, Any]],
                                 cooldown_map: dict[tuple[str, str], list[dict[str, Any]]]) -> None:
        aid = str(account_id or '')
        target['token_usage'] = usage_map.get((engine, aid)) if aid else None
        cooldowns = list(cooldown_map.get((engine, aid), [])) if aid else []
        # 浅拷贝冷却条目，避免后续挂载 cycle_usage 时污染共享 cooldown_map。
        target['cooldowns'] = [dict(cd) if isinstance(cd, dict) else cd for cd in cooldowns]
        target['rate_limited'] = bool(cooldowns)
        scope_summary = af.summarize_account_cooldowns(cooldowns, engine)
        target['account_rate_limited'] = scope_summary['account_rate_limited']
        target['partial_rate_limited'] = scope_summary['partial_rate_limited']
        target['cooldown_scope'] = scope_summary['cooldown_scope']
        target['cooldown_models'] = scope_summary['cooldown_models']

    def _expired_cooldown_map(now: float) -> dict[tuple[str, str], float]:
        """读取近 24h 内已过期冷却的最近 until，供预估周期确定下界。"""
        raw: Any = None
        try:
            loader = getattr(af, '_load_persisted', None)
            if callable(loader):
                raw = loader(db)
        except Exception:
            raw = None
        if not isinstance(raw, dict):
            try:
                raw = db.get_setting(af.EXHAUSTED_SETTING_KEY)
            except Exception:
                raw = {}
        expired: dict[tuple[str, str], float] = {}
        if not isinstance(raw, dict):
            return expired
        for key, entry in raw.items():
            if not isinstance(entry, dict):
                continue
            if str(entry.get('kind') or '') == 'rate_limit':
                continue
            until = _cycle_to_float(entry.get('until'))
            if until is None or until > now or until <= now - 86400.0:
                continue
            eng = str(entry.get('engine') or '')
            acc = str(entry.get('account_id') or '')
            if (not eng or not acc) and isinstance(key, str):
                parts = key.split(':', 2)
                if len(parts) == 3:
                    eng = eng or parts[0]
                    acc = acc or parts[1]
            if not eng or not acc:
                continue
            if af.is_workbuddy_credits_exhausted_entry(db, eng, entry, account_id=acc):
                continue
            engines = ('workbuddy', 'workbuddy_intl') if is_workbuddy_engine(eng) else (eng,)
            for eng_name in engines:
                slot_key = (eng_name, acc)
                if until > expired.get(slot_key, 0.0):
                    expired[slot_key] = until
        return expired

    async def _attach_cycle_usage(entries: list[tuple[str, str, dict[str, Any]]],
                                  cooldown_map: dict[tuple[str, str], list[dict[str, Any]]],
                                  expired_map: dict[tuple[str, str], float],
                                  now: float) -> None:
        """批量解析账号周期窗口并一次性查询内存用量，写入浅拷贝卡片与冷却浅拷贝。"""
        now_f = _cycle_to_float(now)
        if now_f is None:
            now_f = time.time()
        query_specs: list[dict[str, Any]] = []
        specs_by_key: dict[str, dict[str, Any]] = {}
        # 每个 entry 的活跃冷却分桶 -> 查询 key / spec，用于挂载 cd['cycle_usage'] 与 by_model。
        entry_buckets: list[dict[str, Any]] = []

        def _register_spec(spec: dict[str, Any], key: str, eng_name: str, aid: str) -> None:
            query_spec = {
                'key': key,
                'engine': eng_name,
                'account_id': aid,
                'since_ts': spec.get('since_ts'),
                'until_ts': spec.get('until_ts'),
            }
            # WorkBuddy 国际站账号的历史记录可能分属 workbuddy 与 workbuddy_intl
            # 两个引擎名，非 default 账号同时绑定双引擎名以合并同一周期用量。
            if is_workbuddy_engine(eng_name) and aid and aid != ea.DEFAULT:
                query_spec['engines'] = ['workbuddy', 'workbuddy_intl']
            if spec.get('model_matcher') is not None:
                query_spec['model_matcher'] = spec.get('model_matcher')
            query_specs.append(query_spec)
            specs_by_key[key] = spec

        for index, (eng_name, account_id, target) in enumerate(entries):
            if not isinstance(target, dict):
                entry_buckets.append({'buckets': {}})
                continue
            aid = str(account_id or '')
            cooldowns = list(cooldown_map.get((eng_name, aid), [])) if aid else []
            other_engine = ''
            if aid and is_workbuddy_engine(eng_name):
                # WorkBuddy 双引擎名下冷却互通：合并另一引擎名的同账号冷却并去重。
                other_engine = 'workbuddy' if eng_name == 'workbuddy_intl' else 'workbuddy_intl'
                for cd in cooldown_map.get((other_engine, aid), []):
                    if cd not in cooldowns:
                        cooldowns.append(cd)
            expired_until = expired_map.get((eng_name, aid)) if aid else None
            if aid and other_engine:
                other_expired = expired_map.get((other_engine, aid))
                if other_expired is not None and (
                        expired_until is None or other_expired > expired_until):
                    expired_until = other_expired
            spec = _resolve_account_cycle_spec(
                eng_name, target, cooldowns, expired_until, now_f,
                db=db, account_id=aid)
            if spec is None:
                target['cycle_usage'] = None
                entry_buckets.append({'buckets': {}})
                continue
            key = f'cycle_{index}'
            _register_spec(spec, key, eng_name, aid)

            # 收集该账号全部活跃冷却，按 bucket 去重并保留 until 最新的冷却项。
            latest_by_bucket: dict[str, tuple[dict[str, Any], float]] = {}
            for cd in cooldowns:
                if not isinstance(cd, dict):
                    continue
                if (_cooldown_scope(cd) == 'credits'
                        or af.is_workbuddy_credits_exhausted_entry(
                            db, eng_name, cd, account_id=aid)):
                    continue
                until = _cycle_to_float(cd.get('until'))
                if until is None or until <= now_f:
                    continue
                bucket = _cooldown_bucket(cd)
                prev = latest_by_bucket.get(bucket)
                if prev is None or until > prev[1]:
                    latest_by_bucket[bucket] = (cd, until)
            bucket_keys: dict[str, str] = {}
            bucket_specs: dict[str, dict[str, Any]] = {}
            extra_idx = 0
            for bucket in sorted(latest_by_bucket):
                cd, until = latest_by_bucket[bucket]
                cd_spec = _build_cooldown_cycle_spec(
                    eng_name, target, cd, until, db=db, account_id=aid)
                same_as_main = (
                    spec.get('source') == 'cooldown'
                    and spec.get('scope') == cd_spec.get('scope')
                    and spec.get('bucket') == cd_spec.get('bucket')
                    and spec.get('until_ts') == cd_spec.get('until_ts')
                )
                if same_as_main:
                    b_key = key
                else:
                    b_key = f'cycle_{index}_b{extra_idx}'
                    extra_idx += 1
                    _register_spec(cd_spec, b_key, eng_name, aid)
                bucket_keys[bucket] = b_key
                bucket_specs[bucket] = cd_spec
            entry_buckets.append({
                'target': target,
                'main_key': key,
                'buckets': bucket_keys,
                'specs': bucket_specs,
                'cooldowns': cooldowns,
            })

        if not query_specs:
            return
        usage_by_key = await asyncio.to_thread(db.query_account_window_usage, query_specs)
        empty_usage = {
            'input_tokens': 0,
            'cached_tokens': 0,
            'output_tokens': 0,
            'reasoning_tokens': 0,
            'total_tokens': 0,
            'calls': 0,
            'cost_usd': 0.0,
        }
        cycles_by_key: dict[str, dict[str, Any]] = {}
        for key, spec in specs_by_key.items():
            usage = usage_by_key.get(key) or dict(empty_usage)
            cycle = {k: v for k, v in spec.items() if k != 'model_matcher'}
            cycle.update(usage)
            cycles_by_key[key] = cycle
        for info in entry_buckets:
            target = info.get('target')
            if not isinstance(target, dict):
                continue
            main_key = info.get('main_key')
            target['cycle_usage'] = cycles_by_key.get(main_key)
            bucket_keys = info.get('buckets') or {}
            bucket_specs = info.get('specs') or {}
            # 冷却列表浅拷贝后再挂 cycle_usage，严禁原地修改 cooldown_map 原始 dict。
            raw_cds = target.get('cooldowns')
            if not isinstance(raw_cds, list):
                raw_cds = []
            if not raw_cds:
                raw_cds = list(info.get('cooldowns') or [])
            new_cds: list[Any] = []
            for cd in raw_cds:
                if not isinstance(cd, dict):
                    new_cds.append(cd)
                    continue
                cd_copy = dict(cd)
                until_cd = _cycle_to_float(cd_copy.get('until'))
                if until_cd is not None and until_cd > now_f:
                    bucket = _cooldown_bucket(cd_copy)
                    b_key = bucket_keys.get(bucket)
                    if b_key and b_key in cycles_by_key:
                        cd_copy['cycle_usage'] = cycles_by_key[b_key]
                new_cds.append(cd_copy)
            target['cooldowns'] = new_cds

            # 只要存在至少 1 个单模型活跃冷却，就附带全部单模型周期消耗摘要。
            model_buckets = [
                bucket for bucket in bucket_keys
                if (bucket_specs.get(bucket) or {}).get('scope') == 'model'
            ]
            if model_buckets and isinstance(target.get('cycle_usage'), dict):
                by_model: list[dict[str, Any]] = []
                for bucket in model_buckets:
                    cycle = cycles_by_key.get(bucket_keys.get(bucket)) or {}
                    by_model.append({
                        'model': cycle.get('model', ''),
                        'bucket': bucket,
                        'window_label': cycle.get('window_label', ''),
                        'since_ts': cycle.get('since_ts'),
                        'until_ts': cycle.get('until_ts'),
                        'total_tokens': cycle.get('total_tokens', 0),
                        'calls': cycle.get('calls', 0),
                        'cost_usd': cycle.get('cost_usd', 0.0),
                    })
                by_model.sort(key=lambda item: float(item.get('until_ts') or 0.0), reverse=True)
                target['cycle_usage']['by_model'] = by_model

    def _account_group_payload(engine_name: str, group_data: dict[str, Any]) -> dict[str, Any]:
        """组装账号列表响应，并统一下发账号固定出口策略与共享组占用。"""
        payload = dict(group_data, default_account_meta=gb.default_account_meta(db))
        policy = ea.account_exit_policy(engine_name, db=db)
        payload['exit_policy'] = policy
        payload['exit_usage'] = ea.engine_exit_counts(db, engine_name)
        payload['exit_limit'] = int(policy.get('capacity') or 1)
        wb_mode = is_workbuddy_engine(engine_name)
        active_id = str(group_data.get('active') or '')
        site_active_ids = group_data.get('site_active_ids')
        if wb_mode and not isinstance(site_active_ids, dict):
            site_active_ids = {site: ea.active_for_site(db, engine_name, site) for site in ea.SITES}
        items: list[dict[str, Any]] = []
        identities: list[tuple[str, str] | None] = []
        for row in group_data.get('items') or []:
            if not isinstance(row, dict):
                continue
            item = dict(row)
            item_id = str(item.get('id') or '')
            # 只读本地授权元数据补充视图字段，绝不把身份明文或视图字段写回持久化账号索引。
            item['duplicate_binding'] = False
            item['duplicate_peers'] = []
            identity: tuple[str, str] | str = ''
            if wb_mode:
                item_site = str(item.get('site') or '')
                item['active'] = item_id == active_id
                item['site_active'] = bool(
                    item_site in ea.SITES and str(site_active_ids.get(item_site) or '') == item_id
                )
                auth: dict[str, Any] = {}
                try:
                    auth = usage_core.inspect_workbuddy_local_auth(
                        ea.home(engine_name, item_id, ea._default_home(engine_name)))
                except Exception:
                    auth = {}
                logged_in = bool(auth.get('logged_in'))
                item['logged_in'] = logged_in
                item['auth_account'] = str(auth.get('account') or '')
                if logged_in:
                    identity = ea.account_identity(db, engine_name, item_id)
            else:
                # 单账号槽位无需读取身份文件，保持列表查询轻量。
                if len(group_data.get('items') or []) > 1:
                    identity = ea.account_identity(db, engine_name, item_id)
            item['model_sync'] = ams.describe_account_model_sync(db, engine_name, item_id)
            items.append(item)
            if isinstance(identity, tuple) and len(identity) == 2 and identity[1]:
                identities.append(identity)
            else:
                identities.append(None)
        if len(items) > 1:
            # 同一登录身份出现在多个槽位时标记重复绑定，便于前端提醒换绑重登。
            by_identity: dict[tuple[str, str], list[int]] = {}
            for idx, identity in enumerate(identities):
                if identity:
                    by_identity.setdefault(identity, []).append(idx)
            for indexes in by_identity.values():
                if len(indexes) < 2:
                    continue
                for idx in indexes:
                    items[idx]['duplicate_binding'] = True
                    items[idx]['duplicate_peers'] = [
                        str(items[other].get('name') or '')
                        for other in indexes if other != idx
                    ]
        payload['items'] = items
        if wb_mode:
            payload['site_active_ids'] = {site: str(site_active_ids.get(site) or '') for site in ea.SITES}
            payload['active_site'] = str(group_data.get('active_site') or next((r.get('site') for r in items if str(r.get('id') or '') == active_id), '') or '')
            # WorkBuddy 旧字段继续透传；通用 exit_usage / exit_limit 已按策略组统一计算。
            payload['workbuddy_exit_usage'] = dict(payload['exit_usage'])
            payload['workbuddy_exit_limit'] = int(payload['exit_limit'])
        return payload

    @app.get('/api/engine-accounts/{engine}')
    async def account_list(engine: str, days: int = 0):
        try:
            if is_workbuddy_engine(engine):
                ea.sync_workbuddy_account_sites(db)
            group = ea.accounts(db, engine)
            payload = _account_group_payload(engine, group)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        usage_map, cooldown_map, _cooldowns, _rows = await asyncio.to_thread(
            _account_activity_snapshot, days)
        for item in payload.get('items') or []:
            if isinstance(item, dict):
                _attach_account_activity(item, engine, str(item.get('id') or ''), usage_map, cooldown_map)
        return payload

    @app.get('/api/engine-accounts/{engine}/quotas')
    async def account_quotas(engine: str, force: bool = False, days: int = 0) -> dict[str, Any]:
        """按引擎并发查询其下所有已登记账号的独立配额与容量预测。"""
        try:
            if is_workbuddy_engine(engine):
                await asyncio.to_thread(ea.sync_workbuddy_account_sites, db)
            group = await asyncio.to_thread(ea.accounts, db, engine)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        c_key = account_quota_key(engine, group)
        cached_entry = None if force else _hydrate_multi_account_quota(c_key)
        if not force and cached_entry is not None:
            # 非强刷直接命中多账号缓存（含持久化水合），读取缓存不再自动触发后台刷新。
            accounts = [dict(card) for card in cached_entry[1]]
        else:
            accounts = [dict(card) for card in await fetch_account_quotas(c_key, force=force, live_agy=force)]
        usage_map, cooldown_map, _cooldowns, _rows = await asyncio.to_thread(
            _account_activity_snapshot, days)
        for card in accounts:
            if isinstance(card, dict):
                _attach_account_activity(card, engine, str(card.get('account_id') or ''), usage_map, cooldown_map)
        # accounts 已是缓存卡片的浅拷贝，可安全写入 cycle_usage 而不污染多账号缓存。
        now_cycle = time.time()
        expired_map = await asyncio.to_thread(_expired_cooldown_map, now_cycle)
        await _attach_cycle_usage(
            [(engine, str(card.get('account_id') or ''), card)
             for card in accounts if isinstance(card, dict)],
            cooldown_map, expired_map, now_cycle)
        payload = _account_group_payload(engine, group)
        return {
            "ok": True,
            "engine": engine,
            "active": group["active"],
            "items": payload["items"],
            "accounts": accounts,
            "exit_policy": payload['exit_policy'],
            "exit_usage": payload['exit_usage'],
            "exit_limit": payload['exit_limit'],
            **({key: payload[key] for key in ('active_site', 'site_active_ids', 'workbuddy_exit_usage', 'workbuddy_exit_limit')}
               if is_workbuddy_engine(engine) else {}),
        }

    @app.get('/api/engine-accounts/{engine}/{account}/key-config')
    async def account_key_config(engine: str, account: str):
        if not account_keys.is_key_engine_supported(engine):
            raise HTTPException(400, '该引擎不使用内置 Key 配置')
        chosen = verified_account(engine, {'account': account}, allow_initial_default=True)
        try:
            return account_keys.legacy_key_config(db, engine, chosen)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.get('/api/engine-accounts/{engine}/{account}/api-key')
    async def account_api_key_state(engine: str, account: str):
        if engine not in ENGINE_SPECS:
            raise HTTPException(400, '仅内置引擎支持账号 API Key 配置')
        chosen = verified_account(engine, {'account': account}, allow_initial_default=True)
        state = account_keys.describe_account_key(db, engine, chosen)
        return {'ok': True, **state}

    @app.put('/api/engine-accounts/{engine}/{account}/api-key')
    async def account_api_key_update(engine: str, account: str, request: Request):
        if engine not in ENGINE_SPECS:
            raise HTTPException(400, '仅内置引擎支持账号 API Key 配置')
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(400, '请输入有效 JSON') from exc
        if not isinstance(body, dict):
            raise HTTPException(400, '请求格式无效')
        chosen = verified_account(engine, {'account': account}, allow_initial_default=True)
        options = body.get('options')
        if options is not None and not isinstance(options, dict):
            raise HTTPException(400, 'API Key 选项格式无效')
        previous_fp = ea.account_identity_fp(db, engine, chosen)
        try:
            state = account_keys.set_account_key(
                db, engine, chosen, body.get('api_key'), options=options, legacy_compat=False,
            )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        engines = await _refresh_after_account_key_change(engine, chosen, previous_fp)
        return _account_key_payload(state, engines)

    @app.delete('/api/engine-accounts/{engine}/{account}/api-key')
    async def account_api_key_clear(engine: str, account: str):
        if engine not in ENGINE_SPECS:
            raise HTTPException(400, '仅内置引擎支持账号 API Key 配置')
        chosen = verified_account(engine, {'account': account}, allow_initial_default=True)
        previous_fp = ea.account_identity_fp(db, engine, chosen)
        try:
            state = account_keys.clear_account_key(db, engine, chosen)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        engines = await _refresh_after_account_key_change(engine, chosen, previous_fp)
        return _account_key_payload(state, engines)

    @app.post('/api/engine-accounts/{engine}/switch-next')
    async def account_switch_next(engine: str, request: Request):
        # 需注册在通用 /{engine}/{action} 之前，避免被当作账号操作 action。
        # 请求体可选：旧调用方不传 body 时按空模型处理，保持完全兼容。
        body = await _optional_json(request)
        model = str(body.get('model') or '').strip()
        before_active = ''
        if engine in ENGINE_SPECS or ea.is_discovered_engine(engine):
            try:
                before_active = ea.accounts(db, engine)['active']
            except Exception:
                before_active = ''
        result = cli_powertools.switch_next_available_account(db, engine, model=model)
        prefs_changed = False
        updated_prefs: dict[str, Any] = {}
        if result.get('switched'):
            await close_cli_pools()
            runner.invalidate_auth_cache()
            _invalidate_quota_caches()
            runner.broadcast_global({'type': 'engine_account_changed', 'engine': engine,
                                     'group': result.get('group'), 'preserve_model': bool(model)})
            prefs_changed, updated_prefs = ea.sync_subagent_prefs_on_account_change(
                db, engine, result.get('active_account') or '',
                previous_account=before_active,
                main_engine=str(body.get('main_engine') or '').strip(),
            )
            active_next = str(result.get('active_account') or '').strip()
            if active_next and engine in ENGINE_SPECS:
                ams.maybe_schedule_daily_model_sync(
                    db, runner, exit_router, engine, active_next,
                    trigger='daily_first_use',
                    usage_gateways=usage_gateways,
                    quota_inspector=quota_inspector,
                )
        sanitized = None
        if prefs_changed:
            sanitized = _sanitize_ui_prefs(updated_prefs)
        elif isinstance(result.get('ui_prefs'), dict) and result.get('ui_prefs'):
            # 自动切号可能顺带清除账号锁定；即使未判为 prefs_changed，
            # 也要把清洗后的偏好（含空锁定表）广播给其他标签页。
            sanitized = _sanitize_ui_prefs(result['ui_prefs'])
        if sanitized is not None and isinstance(result.get('ui_prefs'), dict):
            # 兜底：无论上面的分支取自哪份偏好，只要切号确实把锁表清空，都要让空字典随广播下发，
            # 避免其他标签页残留旧锁（原本没有该键时不会补写，保持旧场景不变）。
            for lock_key in ('account_locks', 'subagent_account_locks'):
                cleared = result['ui_prefs'].get(lock_key)
                if isinstance(cleared, dict) and not cleared and lock_key not in sanitized:
                    sanitized[lock_key] = {}
        if sanitized is not None:
            runner.broadcast_global({'type': 'ui_prefs_updated', 'ui_prefs': sanitized})
        payload = dict(result, default_account_meta=gb.default_account_meta(db))
        if sanitized is not None:
            payload['ui_prefs'] = sanitized
        return payload

    @app.post('/api/cli-powertools/translate-thinking')
    async def api_translate_thinking(request: Request):
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(400, '请求体不是合法 JSON') from exc
        text = str((body or {}).get('text') or '') if isinstance(body, dict) else ''
        # 出口选择交给翻译模块按配置解析；旧调用方只接受 proxy_url 时按同一规则动态选出口。
        try:
            params = inspect.signature(cli_powertools.translate_thinking_text).parameters
        except (TypeError, ValueError):
            params = {}
        supports_exit_router = 'exit_router' in params or any(
            param.kind is inspect.Parameter.VAR_KEYWORD for param in params.values())
        if supports_exit_router:
            return await cli_powertools.translate_thinking_text(text, exit_router=exit_router, db=db)
        chosen = cli_powertools._pick_translate_exit(exit_router)
        proxy_url = exit_router.proxy_url_for(chosen) if chosen else None
        return await cli_powertools.translate_thinking_text(text, proxy_url=proxy_url, db=db)

    @app.post('/api/engine-accounts/{engine}/refresh-models')
    async def account_refresh_models(engine: str, request: Request):
        # 注册在通用 /{engine}/{action} 之前，避免被当作账号操作 action。
        if engine not in ENGINE_SPECS:
            raise HTTPException(400, f'不支持的引擎：{engine}')
        body = await _optional_json(request)
        account_id = str(body.get('account') or body.get('account_id') or '').strip()
        if account_id:
            account_id = verified_account(engine, {'account': account_id}, allow_initial_default=True)
        else:
            account_id = ea.active(db, engine)
        force = body.get('force', True)
        if not isinstance(force, bool):
            force = True
        try:
            result = await ams.sync_account_models(
                db,
                runner,
                exit_router,
                engine,
                account_id,
                force=force,
                trigger='manual' if force else 'daily_first_use',
                usage_gateways=usage_gateways,
                quota_inspector=quota_inspector,
            )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(502, str(exc)) from exc
        try:
            group = _account_group_payload(engine, ea.accounts(db, engine))
        except Exception:
            group = ea.accounts(db, engine)
        return dict(result, group=group)

    @app.post('/api/engine-accounts/{engine}/{action}')
    async def account_action(engine: str, action: str, request: Request):
        body = await request.json()
        # lock 仅在显式布尔时生效；缺省 None 表示沿用既有自动选号行为。
        lock_opt = body.get('lock') if isinstance(body, dict) and isinstance(body.get('lock'), bool) else None
        before_active = ''
        if engine in ENGINE_SPECS or ea.is_discovered_engine(engine):
            try:
                before_active = ea.accounts(db, engine)['active']
            except Exception:
                before_active = ''
        gateway_unbound = False
        updated_prefs: dict[str, Any] = {}
        rebind_archived = False
        rebind_has_api_key = False
        logout_result: dict[str, Any] | None = None
        try:
            if not isinstance(body, dict):
                raise ValueError('账号请求无效')
            if action in ('add', 'create'):
                group = ea.change(db, engine, name=body.get('name', ''), site=body.get('site'),
                                  exit_id=body.get('exit_id'))
            elif action == 'switch':
                group = ea.change(db, engine, activate=body.get('account'))
            elif action == 'set_site':
                target = body.get('account_id') or body.get('account')
                group = ea.change(db, engine, action='set_site', account_id=target, site=body.get('site'))
            elif action == 'set_exit':
                target = body.get('account_id') or body.get('account')
                group = ea.change(db, engine, action='set_exit', account_id=target, exit_id=body.get('exit_id'))
            elif action in ('rename', 'edit'):
                target = body.get('account_id') or body.get('account')
                extra = {}
                if 'site' in body:
                    extra['site'] = body.get('site')
                if 'exit_id' in body:
                    extra['exit_id'] = body.get('exit_id')
                group = ea.change(db, engine, action=action, account_id=target,
                                  rename=(target, body.get('name')), **extra)
            elif action == 'remove':
                account = str(body.get('account') or '').strip()
                if account in gb.bindings(db).get(engine, {}):
                    updated_prefs = gb.unbind_cli(db, engine, account, with_prefs=True)
                    group = ea.accounts(db, engine)
                    gateway_unbound = True
                else:
                    group = ea.change(db, engine, remove=account)
            elif action == 'rebind':
                spec = ENGINE_SPECS.get(engine) or {}
                rebind_cfg = spec.get('rebind') if isinstance(spec.get('rebind'), dict) else {}
                if not rebind_cfg.get('enabled'):
                    if engine == 'glm':
                        raise ValueError('智谱使用专属 API Key 认证，请在 API Key 配置中清除密钥')
                    raise ValueError('当前引擎不支持换绑清理')
                target = str(body.get('account') or body.get('id') or '').strip()
                if target in gb.bindings(db).get(engine, {}):
                    raise ValueError('网关挂载账号请使用「解绑」操作')
                rebind_res = ea.rebind_engine_account(db, engine, target)
                rebind_archived = bool(rebind_res.get('archived'))
                rebind_has_api_key = bool(rebind_res.get('has_api_key'))
                if is_workbuddy_engine(engine):
                    ea.sync_workbuddy_account_sites(db)
                group = ea.accounts(db, engine)
            elif action == 'logout':
                target = str(body.get('account_id') or body.get('account') or '').strip()
                if target in gb.bindings(db).get(engine, {}):
                    raise ValueError('网关挂载账号请使用「解绑」操作')
                logout_result = ea.logout_engine_account(db, engine, target)
                group = ea.accounts(db, engine)
            else:
                raise ValueError('不支持的账号操作')
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        site_cache_target = ''
        if isinstance(body, dict):
            site_cache_target = str(body.get('account_id') or body.get('account') or '').strip()
        if action in ('add', 'create'):
            items = list(group.get('items') or [])
            if items:
                site_cache_target = str(items[-1].get('id') or '')
        elif action == 'switch':
            site_cache_target = str(group.get('active') or site_cache_target)
        if action in ('add', 'create', 'remove', 'logout', 'rebind', 'switch'):
            _invalidate_workbuddy_site_cache_safe(site_cache_target or None)
        if action in ('remove', 'logout', 'rebind', 'set_site'):
            # 生命周期入口立即清旧全桶/别名冷却，不依赖下一次配额或用量查询。
            target = str(body.get('account_id') or body.get('account') or
                         body.get('id') or '').strip()
            if action == 'remove' and gateway_unbound and body.get('account'):
                target = str(body.get('account')).strip()
            af.clear_account_cooldown(db, engine, target, clear_identity_baseline=True)
        active_changed = group.get('active') != before_active
        if action in ('switch', 'remove', 'set_exit', 'rebind', 'logout') or (action in ('add', 'create') and active_changed):
            await close_cli_pools()
        if action in ('switch', 'rename', 'remove', 'edit', 'set_site', 'set_exit', 'rebind', 'logout') or (action in ('add', 'create') and active_changed):
            runner.invalidate_auth_cache()
            _invalidate_quota_caches()
            runner.broadcast_global({'type': 'engine_account_changed', 'engine': engine, 'group': group})
            if is_workbuddy_engine(engine) and action in ('add', 'remove', 'set_site', 'set_exit', 'edit', 'rebind', 'logout'):
                peer = 'workbuddy_intl' if engine == 'workbuddy' else 'workbuddy'
                runner.broadcast_global({'type': 'engine_account_changed', 'engine': peer, 'group': ea.accounts(db, peer)})
        elif action in ('add', 'create'):
            invalidate_account_quota_cache()
            if is_workbuddy_engine(engine):
                peer = 'workbuddy_intl' if engine == 'workbuddy' else 'workbuddy'
                runner.broadcast_global({'type': 'engine_account_changed', 'engine': peer, 'group': ea.accounts(db, peer)})
        if action in ('rename', 'edit', 'remove'):
            group = dict(group, gateway_bindings=gb.bindings(db))
        # 切换/移除后反向同步子代理账号偏好；switch 无论 active_changed 与否都执行，
        # 以修复历史错位（before_active 已是新号但子代理偏好仍指向旧号）。
        prefs_changed = False
        if action == 'switch':
            switched_acct = str(group.get('active') or '').strip()
            if switched_acct and engine in ENGINE_SPECS:
                ams.maybe_schedule_daily_model_sync(
                    db, runner, exit_router, engine, switched_acct,
                    trigger='daily_first_use',
                    usage_gateways=usage_gateways,
                    quota_inspector=quota_inspector,
                )
            sync_sub = not isinstance(body, dict) or body.get('sync_subagent', True) is not False
            if not sync_sub and lock_opt is not None:
                # 仅同步锁定状态：绝不触碰与锁定无关的子代理账号偏好。
                prefs_changed, updated_prefs = _set_main_account_lock(
                    engine, group.get('active') or '', lock_opt)
            elif sync_sub:
                # sync_subagent 非 False 时交由账号模块同步，并透传可选 lock。
                prefs_changed, updated_prefs = _sync_subagent_account_prefs(
                    engine, group.get('active') or '',
                    previous_account=before_active,
                    main_engine=str(body.get('main_engine') or '').strip(),
                    lock=lock_opt,
                )
        elif action == 'remove' and not gateway_unbound:
            prefs_changed, updated_prefs = ea.sync_subagent_prefs_on_account_change(
                db, engine, group.get('active') or '',
                previous_account=before_active,
                removed_account=str(body.get('account') or '').strip(),
                main_engine=str(body.get('main_engine') or '').strip(),
            )
        elif gateway_unbound:
            prefs_changed = updated_prefs is not None
        if ea.is_discovered_engine(engine) and action in (
                'add', 'create', 'switch', 'rename', 'edit', 'remove', 'rebind', 'logout'):
            try:
                # 账号切换/登出/移除等变更后立即刷新该外部 CLI 的登录态探活缓存。
                await runner.refresh_discovered_cli_auth(engine)
            except Exception:
                logging.debug('刷新外部 CLI 登录态缓存失败 (%s/%s)', engine, action, exc_info=True)
        sanitized = None
        if prefs_changed:
            sanitized = _sanitize_ui_prefs(updated_prefs)
            runner.broadcast_global({'type': 'ui_prefs_updated', 'ui_prefs': sanitized})
        result = _account_group_payload(engine, group)
        if action == 'rebind':
            result['rebind_archived'] = rebind_archived
            result['has_api_key'] = rebind_has_api_key
        if action == 'logout':
            result['logout_archived'] = bool((logout_result or {}).get('archived'))
            result['logout_files_count'] = len((logout_result or {}).get('files') or [])
            result['has_api_key'] = bool((logout_result or {}).get('has_api_key'))
        if prefs_changed:
            result['ui_prefs'] = sanitized
        return result

    # --- WorkBuddy 双站每日签到接口（支持可选 account / engine，国际站按月累计阶梯加赠） ---
    def _checkin_target_engine(body: dict[str, Any]) -> str:
        """显式合法引擎优先；仅传账号时按账号归属或实际登录站点推导。"""
        acct = body.get("account")
        return _resolve_checkin_engine(acct.strip() if isinstance(acct, str) and acct.strip() else None,
                                       body.get("engine"))

    @app.post("/api/workbuddy/checkin/claim")
    async def api_wb_claim(request: Request) -> dict[str, Any]:
        body = await _optional_json(request)
        target_engine = _checkin_target_engine(body)
        chosen = verified_account(target_engine, body)
        with ea.bound(db, target_engine, chosen):
            res = await checkin_mgr.claim_daily_credit(
                trigger="manual", account_id=chosen, engine=target_engine)
        invalidate_account_quota_cache(target_engine)
        quota_inspector.invalidate_cache()
        return res

    @app.post("/api/workbuddy/checkin/toggle")
    async def api_wb_toggle(request: Request) -> dict[str, Any]:
        body = await _optional_json(request)
        enabled = bool(body.get("enabled", True))
        target_engine = _checkin_target_engine(body)
        chosen = verified_account(target_engine, body)
        with ea.bound(db, target_engine, chosen):
            summary = checkin_mgr.set_auto_enabled(
                enabled, account_id=chosen, engine=target_engine)
        invalidate_account_quota_cache(target_engine)
        quota_inspector.invalidate_cache()
        if summary is None:
            return {"ok": False, "message": "WorkBuddy 签到不可用", "checkin": None}
        return {"ok": True, "checkin": summary}

    # --- 单账号按需实时额度探测：官方查额接口统一入口，兼容旧 AGY 别名 ---
    async def _live_account_quota_query(
        engine: str, *, account: Any = None, model: Any = None,
    ) -> dict[str, Any]:
        if not usage_core.supports_live_quota_query(engine):
            raise HTTPException(400, '该引擎不支持按需额度探测')
        selected_model = str(model).strip() if model not in (None, '') else None
        if engine == 'agy' and selected_model:
            from .agy_quota_probe import valid_agy_model
            if not valid_agy_model(selected_model):
                raise HTTPException(422, '无效的 AGY 模型标识')
        chosen_account: str | None = None
        if account not in (None, ''):
            if not isinstance(account, str):
                raise HTTPException(400, '无效的引擎账号')
            chosen_account = verified_account(
                engine, {'account': account.strip()}, allow_initial_default=True,
            )
        result = await quota_inspector.inspect_engine_account(
            engine, account=chosen_account, force=True, model=selected_model,
        )
        target_account = str((result or {}).get('account') or chosen_account or ea.active(db, engine))
        raw_card = (result or {}).get('card')
        card = dict(raw_card) if isinstance(raw_card, dict) else {}
        if card:
            with ea.bound(db, engine, target_account):
                enriched, _ = await asyncio.to_thread(attach_quota_forecasts, db, [card])
            if enriched:
                card = dict(enriched[0])
        invalidate_account_quota_cache(engine)
        runner.broadcast_global({
            'type': 'usage_quotas_refreshed', 'engine': engine, 'account': target_account,
        })
        payload = {
            'ok': bool((result or {}).get('ok')),
            'engine': engine,
            'account': target_account,
            'quota': card,
            'card': card,
            'error': (result or {}).get('error'),
        }
        if engine == 'agy':
            payload['queried_model'] = selected_model or card.get('queried_model')
        return payload

    @app.post('/api/usage/quotas/refresh')
    async def api_usage_quota_refresh(body: dict | None = Body(None)) -> dict[str, Any]:
        """单引擎额度刷新：只查询指定引擎（可选账号/模型），合并快照并广播脱敏卡片。"""
        data = body if isinstance(body, dict) else {}
        engine = str(data.get('engine') or '').strip().lower()
        if not engine or engine not in ENGINE_SPECS:
            raise HTTPException(400, '该引擎不支持按需额度刷新')
        raw_account = data.get('account')
        account: str | None = None
        if raw_account not in (None, ''):
            if not isinstance(raw_account, str):
                raise HTTPException(400, '无效的引擎账号')
            account = verified_account(
                engine, {'account': raw_account.strip()}, allow_initial_default=True,
            )
        if not usage_core.supports_live_quota_query(engine):
            # Pi 等引擎没有官方查额接口，但绑定渠道可提供远端余额时仍允许按需刷新。
            target_account = account or ea.active(db, engine)
            binding = gb.bindings(db).get(engine, {}).get(target_account)
            provider = (
                get_custom_provider(db, binding.get('provider_id'), include_secret=True)
                if isinstance(binding, dict) else None
            )
            if not supports_remote_quota(provider):
                raise HTTPException(400, '该引擎不支持按需额度刷新')
        raw_model = data.get('model')
        model: str | None = None
        if raw_model not in (None, ''):
            if not isinstance(raw_model, str):
                raise HTTPException(400, '无效的模型标识')
            from .agy_quota_probe import list_known_agy_models, valid_agy_model
            model = valid_agy_model(raw_model.strip())
            if not model:
                raise HTTPException(400, '无效的模型标识')
            if engine == 'agy' and model not in list_known_agy_models(db):
                raise HTTPException(400, '无效的模型标识')
        try:
            card = await quota_inspector.refresh_engine_quota(
                engine, model=model, account=account,
            )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        card = dict(card) if isinstance(card, dict) else {}
        _update_multi_account_cache_card(engine, card)
        broadcast_card = usage_core.sanitize_quota_card_for_broadcast(card)
        try:
            broadcast = getattr(runner, 'broadcast_global', None)
            if callable(broadcast):
                broadcast({
                    'type': 'usage_quota_updated',
                    'engine': engine,
                    'card': broadcast_card,
                })
        except Exception:
            pass
        return {
            'ok': True,
            'engine': engine,
            'account': card.get('account_id') or account,
            'model': model,
            'card': card,
            'updated_at': card.get('updated_at'),
            'last_used_at': card.get('last_used_at'),
        }

    @app.post('/api/usage/{engine}/quota-query')
    async def api_engine_live_quota_query(
        engine: str, body: dict | None = Body(None),
    ) -> dict[str, Any]:
        data = body or {}
        return await _live_account_quota_query(
            engine, account=data.get('account'), model=data.get('model'),
        )

    @app.post("/api/usage/agy-query")
    async def api_agy_live_query(
        model: str | None = None,
        account: str | None = None,
        body: dict | None = Body(None),
    ) -> dict[str, Any]:
        """旧 AGY 入口转为通用实时探测，保持 ok / quota / error 响应兼容。"""
        data = body or {}
        selected = model if model is not None else data.get('model')
        raw_acct = account if account is not None else data.get('account')
        return await _live_account_quota_query('agy', account=raw_acct, model=selected)

    # --- GLM / Kimi 内置 API Key 配置接口（统一生命周期适配器的旧路由薄包装） ---
    async def _save_legacy_account_key(engine: str, body: dict[str, Any]) -> dict[str, Any]:
        account = verified_account(engine, body, allow_initial_default=True)
        previous_fp = ea.account_identity_fp(db, engine, account)
        try:
            payload = account_keys.legacy_save_payload(db, engine, account, body)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        engines = await _refresh_after_account_key_change(engine, account, previous_fp)
        return {
            **payload,
            'engine_accounts': ea.all_accounts(db),
            'default_account_meta': gb.default_account_meta(db),
            'engines': engines,
        }

    @app.post("/api/providers/glm-key")
    async def api_save_glm_key(request: Request) -> dict[str, Any]:
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(400, '请输入有效 JSON') from exc
        if not isinstance(body, dict):
            raise HTTPException(400, '请求格式无效')
        return await _save_legacy_account_key('glm', body)

    @app.post("/api/providers/kimi-key")
    async def api_save_kimi_key(request: Request) -> dict[str, Any]:
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(400, '请输入有效 JSON') from exc
        if not isinstance(body, dict):
            raise HTTPException(400, '请求格式无效')
        return await _save_legacy_account_key('kimi', body)

    # --- Multi-Channel Custom URL + Key CRUD & Auto Model Fetch ---
    @app.get("/api/custom-providers")
    async def api_list_custom_providers() -> dict[str, Any]:
        return {"custom_providers": await asyncio.to_thread(list_custom_providers, db, include_budget=True)}

    @app.post("/api/providers/openai-official")
    async def api_configure_official(request: Request) -> dict[str, Any]:
        body = await request.json()
        if not isinstance(body, dict) or set(body) - {"api_key", "default_exit", "remote_quota", *BUDGET_INPUT_FIELDS}:
            raise HTTPException(status_code=400, detail="官方 API 地址和协议固定，不接受自定义参数")
        try:
            save_kwargs = {key: body[key] for key in BUDGET_INPUT_FIELDS if key in body}
            # 请求体带 remote_quota 时才透传，未带则保留原配置。
            if "remote_quota" in body:
                save_kwargs["remote_quota"] = body.get("remote_quota")
            await configure_official(db, exit_router, str(body.get("api_key") or ""),
                                     str(body.get("default_exit") or "vmrack_us"), **save_kwargs)
            try:
                gb.sync_accounts(db, get_custom_provider(db, OFFICIAL_ID, include_secret=False))
            finally:
                await close_cli_pools()
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        usage_gateways.invalidate()
        quota_inspector.invalidate_cache()
        runner.invalidate_auth_cache()
        return {"ok": True, "custom_providers": list_custom_providers(db, include_budget=True),
                "engines": await runner.inspect_engines_status(force=True), "gateway_bindings": gb.bindings(db),
                "gateway_model_efforts": gb.public_model_efforts(db),
                "default_account_meta": gb.default_account_meta(db)}

    @app.post("/api/providers/openai-official/refresh-models")
    async def api_refresh_official_models() -> dict[str, Any]:
        """一键刷新 OpenAI 官方 API 模型列表，并同步所有挂载该渠道的 CLI 账号。"""
        try:
            prev_ids, models, _ = await ams._sync_openai_official(db, exit_router)
            changed = prev_ids != models
            if changed:
                await close_cli_pools()
            usage_gateways.invalidate()
            quota_inspector.invalidate_cache()
            runner.invalidate_auth_cache()
            now_ts = time.time()
            today_str = ams.today_shanghai_str(now_ts)
            prev_set = set(prev_ids)
            next_set = set(models)
            added = [m for m in models if m not in prev_set]
            removed = [m for m in prev_ids if m not in next_set]
            record = {
                'date': today_str,
                'synced_at': now_ts,
                'count': len(models),
                'source': 'openai_official',
                'trigger': 'manual',
                'changed': changed,
                'added_count': len(added),
                'removed_count': len(removed),
            }
            updates = {
                ams._sync_key(be, ba): dict(record)
                for be, ba, _ in gb.find_bindings_for_provider(db, OFFICIAL_ID)
            }
            ams._save_sync_records(db, updates)
            engines = await runner.inspect_engines_status(force=True)
            custom_providers = list_custom_providers(db, include_budget=True)
            bindings_map = gb.bindings(db)
            efforts_map = gb.public_model_efforts(db)
            default_meta = gb.default_account_meta(db)
            runner.broadcast_global({
                'type': 'engine_models_updated',
                'engine': '',
                'account_id': '',
                'account_label': 'OpenAI 官方 API',
                'trigger': 'manual',
                'changed': changed,
                'count': len(models),
                'added_count': len(added),
                'added_models': added[:5],
                'synced_date': today_str,
                'synced_at': now_ts,
                'engines': engines,
                'custom_providers': custom_providers,
                'gateway_bindings': bindings_map,
                'gateway_model_efforts': efforts_map,
                'default_account_meta': default_meta,
            })
            return {
                "ok": True,
                "models": models,
                "count": len(models),
                "changed": changed,
                "added_count": len(added),
                "custom_providers": custom_providers,
                "engines": engines,
                "gateway_bindings": bindings_map,
                "gateway_model_efforts": efforts_map,
                "default_account_meta": default_meta,
            }
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.post("/api/custom-providers/fetch-models")
    async def api_fetch_custom_models(request: Request) -> dict[str, Any]:
        body = await request.json()
        base_url = str(body.get("base_url") or "").strip()
        api_key = str(body.get("api_key") or "").strip()
        provider_id = str(body.get("provider_id") or "").strip()
        if provider_id in (OFFICIAL_ID, OFFICIAL_ID.removeprefix("custom_")):
            raise HTTPException(status_code=400, detail="请使用 OpenAI 官方 API 专用入口")
        exit_id = str(body.get("default_exit") or "oracle_sg").strip()

        if not api_key and provider_id:
            existing = get_custom_provider(db, provider_id, include_secret=True)
            if existing:
                api_key = existing.get("api_key", "")
                if not base_url:
                    base_url = existing.get("base_url", "")

        try:
            check_gateway_destination(db, provider_id, base_url)
            try:
                models, model_metadata = await fetch_remote_models_with_meta(
                    base_url=base_url,
                    api_key=api_key,
                    exit_router=exit_router,
                    exit_id=exit_id,
                )
            except Exception:
                # 兼容仍只替换 fetch_remote_models 的调用方：元数据嗅探失败时退回纯模型列表。
                models = await fetch_remote_models(
                    base_url=base_url,
                    api_key=api_key,
                    exit_router=exit_router,
                    exit_id=exit_id,
                )
                model_metadata = {}
            # If refreshing an already-saved provider, persist updated model list immediately
            if provider_id:
                existing = get_custom_provider(db, provider_id, include_secret=True)
                if existing:
                    saved = upsert_custom_provider(
                        db=db,
                        provider_id=provider_id,
                        name=existing["name"],
                        base_url=base_url or existing["base_url"],
                        api_key=api_key,
                        protocol=existing["protocol"],
                        default_exit=exit_id or existing["default_exit"],
                        models=models,
                        default_model=existing.get("default_model") if existing.get("default_model") in models else (models[0] if models else ""),
                        # 嗅探到有效元数据时随模型列表一并落盘，空结果保留旧值。
                        **({'model_metadata': model_metadata} if model_metadata else {}),
                    )
                    try:
                        gb.sync_accounts(db, saved)
                    finally:
                        await close_cli_pools()
                    ams.mark_provider_synced(db, saved.get('id') or provider_id, models, source='custom_provider', trigger='manual')
                    usage_gateways.invalidate()
                    quota_inspector.invalidate_cache()
                    runner.invalidate_auth_cache()
            engines = await runner.inspect_engines_status(force=True) if provider_id else None
            return {"ok": True, "models": models, "count": len(models), "engines": engines,
                    "model_metadata": model_metadata,
                    "gateway_bindings": gb.bindings(db), "gateway_model_efforts": gb.public_model_efforts(db),
                    "default_account_meta": gb.default_account_meta(db)}
        except ValueError as ve:
            raise HTTPException(status_code=400, detail=str(ve)) from ve
        except Exception as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @app.post("/api/custom-providers")
    async def api_save_custom_provider(request: Request) -> dict[str, Any]:
        body = await request.json()
        allowed_fields = {"id", "name", "base_url", "api_key", "protocol", "default_exit", "default_model",
                          "models", "cost_multiplier", "source", "gateway_meta", "remote_quota",
                          "model_metadata", *BUDGET_INPUT_FIELDS}
        if not isinstance(body, dict) or set(body) - allowed_fields:
            raise HTTPException(status_code=400, detail="自定义渠道存在不支持的参数")
        name = str(body.get("name") or "").strip()
        base_url = str(body.get("base_url") or "").strip()
        api_key = str(body.get("api_key") or "").strip()
        protocol = str(body.get("protocol") or "openai").strip()
        default_exit = str(body.get("default_exit") or "oracle_sg").strip()
        provider_id = str(body.get("id") or "").strip()
        if provider_id in (OFFICIAL_ID, OFFICIAL_ID.removeprefix("custom_")):
            raise HTTPException(status_code=400, detail="请使用 OpenAI 官方 API 专用入口")
        default_model = str(body.get("default_model") or "").strip()
        models_in = body.get("models")

        eff_key = api_key
        if not eff_key and provider_id:
            prev = get_custom_provider(db, provider_id, include_secret=True)
            if prev:
                eff_key = prev.get("api_key", "")

        try:
            check_gateway_destination(db, provider_id, base_url)
            if provider_id:
                normalized_id = 'custom_' + provider_id.removeprefix('custom_')
                for bound_engine, _, _ in gb.find_bindings_for_provider(db, normalized_id):
                    gb.validate_protocol(bound_engine, 'openai-responses' if protocol == 'codex' else protocol)
            models_list: list[str] | None = None
            sniffed_meta: dict[str, dict[str, Any]] = {}
            if isinstance(models_in, list) and models_in:
                models_list = [str(m).strip() for m in models_in if str(m).strip()]
            elif eff_key and base_url:
                try:
                    models_list, sniffed_meta = await fetch_remote_models_with_meta(
                        base_url=base_url,
                        api_key=eff_key,
                        exit_router=exit_router,
                        exit_id=default_exit,
                    )
                except Exception:
                    # 元数据嗅探失败时退回纯模型列表，保持对旧调用钩子的兼容。
                    try:
                        models_list = await fetch_remote_models(
                            base_url=base_url,
                            api_key=eff_key,
                            exit_router=exit_router,
                            exit_id=default_exit,
                        )
                    except Exception:
                        models_list = []

            # 远端额度与模型元数据：提交了显式值就透传（None 表示清空），否则用拉取结果补充元数据。
            extra_kwargs: dict[str, Any] = {}
            if 'remote_quota' in body:
                extra_kwargs['remote_quota'] = body.get('remote_quota')
            if 'model_metadata' in body:
                extra_kwargs['model_metadata'] = body.get('model_metadata')
            elif sniffed_meta:
                extra_kwargs['model_metadata'] = sniffed_meta

            saved = upsert_custom_provider(
                db=db,
                name=name,
                base_url=base_url,
                api_key=api_key,
                protocol=protocol,
                default_exit=default_exit,
                cost_multiplier=body.get("cost_multiplier"),
                models=models_list,
                default_model=default_model,
                provider_id=provider_id,
                **extra_kwargs,
                **{key: body[key] for key in BUDGET_INPUT_FIELDS if key in body},
            )
            try:
                if provider_id:
                    gb.sync_accounts(db, saved)
            finally:
                await close_cli_pools()
            usage_gateways.invalidate()
            quota_inspector.invalidate_cache()
            runner.invalidate_auth_cache()
            engines = await runner.inspect_engines_status(force=True)
            return {
                "ok": True,
                "provider": saved,
                "gateway_bindings": gb.bindings(db),
                "gateway_model_efforts": gb.public_model_efforts(db),
                "default_account_meta": gb.default_account_meta(db),
                "custom_providers": list_custom_providers(db, include_budget=True),
                "engines": engines,
            }
        except ValueError as ve:
            raise HTTPException(status_code=400, detail=str(ve)) from ve

    @app.post("/api/custom-providers/{provider_id}/budget")
    async def api_save_provider_budget(provider_id: str, request: Request) -> dict[str, Any]:
        body = await request.json()
        if not isinstance(body, dict) or set(body) - set(BUDGET_INPUT_FIELDS):
            raise HTTPException(status_code=400, detail="仅接受每日费用限额、累计费用限额及累计限额起算时间")
        try:
            if not set_provider_budget(db, provider_id, **body):
                raise HTTPException(status_code=404, detail="API 渠道不存在或尚未配置")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        await close_cli_pools()
        usage_gateways.invalidate()
        quota_inspector.invalidate_cache()
        providers = await asyncio.to_thread(list_custom_providers, db, include_budget=True)
        return {"ok": True, "custom_providers": providers,
                "budget": next((p['budget'] for p in providers if p['id'] == provider_id), None)}

    @app.delete("/api/custom-providers/{provider_id}")
    async def api_delete_custom_provider(provider_id: str) -> dict[str, Any]:
        try:
            affected, ui_prefs = gb.unbind_provider(db, provider_id, with_prefs=True)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        deleted = delete_custom_provider(db, provider_id)
        await close_cli_pools()
        usage_gateways.invalidate()
        quota_inspector.invalidate_cache()
        runner.invalidate_auth_cache()
        for engine in affected:
            runner.broadcast_global(dict(type='engine_account_changed', engine=engine, group=ea.accounts(db, engine)))
        engines = await runner.inspect_engines_status(force=True)
        result = {
            "ok": deleted,
            "custom_providers": list_custom_providers(db, include_secret=False),
            "engine_accounts": ea.all_accounts(db),
            "gateway_bindings": gb.bindings(db),
            "gateway_model_efforts": gb.public_model_efforts(db),
            "default_account_meta": gb.default_account_meta(db),
            "engines": engines,
        }
        if ui_prefs is not None:
            runner.broadcast_global(dict(type='ui_prefs_updated', ui_prefs=ui_prefs))
            result["ui_prefs"] = ui_prefs
        return result

    def _format_pty_banner(display_exit_id: str) -> str:
        return (
            f"\x1b[38;5;39m● CrewDeck 内置终端已就绪\x1b[0m "
            f"(当前终端出口: \x1b[32m{display_exit_id}\x1b[0m，可随时在上方下拉框热切换)\r\n"
        )

    def _resolve_pty_launch_params(
        *,
        engine: Any = "",
        account: Any = "",
        cmd: Any = "",
        cwd: Any = "",
        cols: Any = 100,
        rows: Any = 28,
        exit_id: Any = "",
    ) -> dict[str, Any]:
        """统一校验并解析终端启动参数（账号固定出口优先于临时 exit_id）。"""
        for label, value in (
            ("引擎", engine),
            ("账号", account),
            ("初始命令", cmd),
            ("工作目录", cwd),
            ("出口", exit_id),
        ):
            if value is not None and not isinstance(value, str):
                raise ValueError(f"{label}参数无效")
        engine_text = str(engine or "").strip()
        requested_account = str(account or "").strip()
        if engine_text:
            requested = requested_account or ea.accounts(db, engine_text)["active"] or ea.DEFAULT
            chosen_account = ea.choose(db, engine_text, requested, allow_initial_default=True)
        else:
            if requested_account:
                raise ValueError("缺少引擎")
            chosen_account = ea.DEFAULT
        init_cmd = str(cmd or "")
        if not valid_embedded_login(engine_text, init_cmd):
            raise ValueError("不允许的初始命令")
        cwd_text = str(cwd or "").strip() or None
        if cwd_text and "\x00" in cwd_text:
            raise ValueError("工作目录路径非法")
        if isinstance(cols, bool) or isinstance(rows, bool):
            raise ValueError("终端尺寸参数无效")
        try:
            cols_int = int(100 if cols is None or cols == "" else cols)
            rows_int = int(28 if rows is None or rows == "" else rows)
        except (TypeError, ValueError) as exc:
            raise ValueError("终端尺寸参数无效") from exc
        exit_override = str(exit_id or "").strip()
        # 账号固定出口优先于临时出口；每个 PTY 通过独立 route_{exit_id} 认证，绝不污染全局 pty_exit_id。
        resolved_exit_id = ea.account_exit_id(db, engine_text, chosen_account) if engine_text else ""
        if resolved_exit_id not in exit_router.exits or resolved_exit_id == "auto":
            resolved_exit_id = ""
        if not resolved_exit_id and exit_override in exit_router.exits and exit_override != "auto":
            resolved_exit_id = exit_override
        display_exit_id = resolved_exit_id or exit_router.pty_exit_id
        return {
            "engine": engine_text,
            "account": chosen_account,
            "init_cmd": init_cmd,
            "cwd": cwd_text,
            "cols": cols_int,
            "rows": rows_int,
            "resolved_exit_id": resolved_exit_id,
            "display_exit_id": display_exit_id,
        }

    def _finalize_pty_engine(engine: str, account: str) -> None:
        """终端销毁后同步 WorkBuddy 站点并清理对应账号冷却状态。"""
        if is_workbuddy_engine(engine):
            try:
                ea.sync_workbuddy_account_sites(db)
            except Exception:
                pass
        if engine:
            try:
                result = af.reconcile_account_cooldowns(
                    db, engine=engine, account_id=account, active_only=False
                )
                if result.get("cleared"):
                    _invalidate_quota_caches()
                    runner.invalidate_auth_cache()
                    runner.broadcast_global({
                        "type": "usage_updated",
                        "engine": engine,
                        "cooldowns_changed": True,
                    })
            except Exception:
                pass

    @app.post("/api/pty/exit")
    async def api_set_pty_exit(request: Request) -> dict[str, Any]:
        body = await request.json()
        eid = str(body.get("exit_id") or "oracle_sg").strip()
        valid_exits = getattr(exit_router, "exits", None) or DEFAULT_EXITS
        spec = valid_exits.get(eid)
        if eid == "auto" or not isinstance(spec, dict) or str(spec.get("mode") or "") == "auto":
            eid = "oracle_sg"
        exit_router.pty_exit_id = eid
        probe = await exit_router.probe_exit(eid, force=False)
        return {"ok": True, "pty_exit_id": eid, "probe": probe}

    @app.get("/api/pty/sessions")
    async def api_list_pty_sessions() -> dict[str, Any]:
        return {
            "ok": True,
            "max_sessions": pty_pool_mgr.max_sessions,
            "sessions": pty_pool_mgr.list_sessions(),
        }

    @app.post("/api/pty/sessions")
    async def api_create_pty_session(request: Request) -> Response:
        try:
            raw_body = await request.body()
        except Exception:
            return JSONResponse({"ok": False, "error": "请求格式无效"}, status_code=400)
        if not raw_body or not raw_body.strip():
            body: dict[str, Any] = {}
        else:
            try:
                parsed = json.loads(raw_body)
            except (TypeError, ValueError):
                return JSONResponse({"ok": False, "error": "请求格式无效"}, status_code=400)
            if not isinstance(parsed, dict):
                return JSONResponse({"ok": False, "error": "请求格式无效"}, status_code=400)
            body = parsed

        raw_title = body.get("title")
        if raw_title is not None and not isinstance(raw_title, str):
            return JSONResponse({"ok": False, "error": "终端标题参数无效"}, status_code=400)

        try:
            params = _resolve_pty_launch_params(
                engine=body.get("engine", ""),
                account=body.get("account", ""),
                cmd=body.get("cmd", ""),
                cwd=body.get("cwd", ""),
                cols=body.get("cols", 100),
                rows=body.get("rows", 28),
                exit_id=body.get("exit_id", ""),
            )
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

        try:
            managed = pty_pool_mgr.create_session(
                title=raw_title or "",
                initial_cmd=params["init_cmd"],
                cwd=params["cwd"],
                cols=params["cols"],
                rows=params["rows"],
                engine=params["engine"],
                account=params["account"],
                exit_id=params["resolved_exit_id"] or None,
                display_exit_id=params["display_exit_id"],
                banner=_format_pty_banner(params["display_exit_id"]),
            )
        except PtyCapacityError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=409)
        except (ValueError, OSError) as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return JSONResponse({"ok": True, "session": managed.to_summary()})

    @app.patch("/api/pty/sessions/{session_id}")
    async def api_rename_pty_session(session_id: str, request: Request) -> Response:
        if pty_pool_mgr.get(session_id) is None:
            return JSONResponse({"ok": False, "error": "终端会话已关闭或已过期"}, status_code=404)
        try:
            body = json.loads(await request.body())
        except (TypeError, ValueError):
            return JSONResponse({"ok": False, "error": "请求格式无效"}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"ok": False, "error": "请求格式无效"}, status_code=400)
        raw_title = body.get("title")
        if not isinstance(raw_title, str):
            return JSONResponse({"ok": False, "error": "终端标题不能为空"}, status_code=400)
        try:
            managed = pty_pool_mgr.rename_session(session_id, raw_title)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        if managed is None:
            return JSONResponse({"ok": False, "error": "终端会话已关闭或已过期"}, status_code=404)
        return JSONResponse({"ok": True, "session": managed.to_summary()})

    @app.delete("/api/pty/sessions/{session_id}")
    async def api_delete_pty_session(session_id: str) -> Response:
        managed = pty_pool_mgr.close_session(session_id)
        if managed is None:
            return JSONResponse({"ok": False, "error": "终端会话已关闭或已过期"}, status_code=404)
        _finalize_pty_engine(managed.engine, managed.account)
        return JSONResponse({"ok": True, "closed": True, "engine": managed.engine})

    async def _workbench_call(func, *args):
        try:
            return await asyncio.to_thread(func, *args)
        except (OSError, ValueError) as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.get('/api/rules')
    async def api_rules(workspace_dir: str = ''):
        return await _workbench_call(workbench.inspect_rules_bundle, workspace_dir, _registered_workspaces())

    @app.post('/api/rules')
    async def api_save_rules(body: RulesUpdate):
        return await _workbench_call(workbench.save_rules_content, body.scope, body.content, body.workspace_dir,
                                     _registered_workspaces(), body.workspace_mode)

    @app.get('/api/workspaces/browse')
    async def api_workspace_browse(path: str = '', show_hidden: bool = False, limit: int = 300):
        return await _workbench_call(workbench.browse_host_directories, path, _registered_workspaces(), show_hidden, limit)

    @app.post('/api/workspaces/mkdir')
    async def api_workspace_mkdir(body: WorkspaceDirectoryCreate):
        return await _workbench_call(workbench.create_browsed_directory, body.parent_path, body.name)

    @app.get('/api/workspaces/files')
    async def api_workspace_files(workspace_dir: str = '', q: str = '', limit: int = 40):
        try:
            return {'files': await workbench.search_workspace_files(workspace_dir, _registered_workspaces(), q, limit)}
        except (OSError, ValueError) as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.get('/api/workspaces/git-diff')
    async def api_workspace_git(workspace_dir: str = '', file: str = '', thread_id: str = '',
                                only_turn: bool = False):
        # 提供 thread_id 时读取该会话“本轮变更”文件清单：only_turn=True 只保留命中文件；
        # 无论是否过滤都在返回体附带 turn_files_count（本轮变更文件总数）供前端渲染切换条徽标。
        only_files = None
        turn_files_count = 0
        if thread_id:
            turn_files = await asyncio.to_thread(db.get_thread_turn_changed_files, thread_id)
            turn_files_count = len(turn_files)
            if only_turn:
                only_files = turn_files
        result = await _workbench_call(
            lambda allowed: workbench.inspect_workspace_git(
                workspace_dir, allowed, file, only_files=only_files),
            _registered_workspaces())
        if thread_id:
            result = dict(result, turn_files_count=turn_files_count)
        return result

    @app.post('/api/workspaces/worktree')
    async def api_workspace_worktree(body: WorktreeCreate):
        info = await _workbench_call(workbench.create_git_worktree, body.workspace_dir, _registered_workspaces(), body.label)
        if body.register_workspace:
            item = dict(id='wt_' + info['branch'].split('-')[-1], name=info['name'], path=info['worktree_path'], description='Git 工作树')
            db.set_setting('custom_workspaces', [*(db.get_setting('custom_workspaces') or []), item])
            workspace_git_cache.pop(item['path'], None)
        return dict(info, workspaces=_merged_workspaces())

    @app.get('/api/subagents/harnesses')
    async def api_subagents():
        from .subagent_harness import list_available_harnesses
        return {'harnesses': await _workbench_call(list_available_harnesses, db)}

    @app.post("/api/workspaces")
    async def api_add_workspace(request: Request) -> dict[str, Any]:
        body = await request.json()
        raw_path = str(body.get("path") or "").strip()
        name = str(body.get("name") or "").strip()
        if not raw_path:
            raise HTTPException(status_code=400, detail="请输入文件夹名称或服务器绝对路径")
        if raw_path.startswith("/"):
            p = Path(raw_path).resolve()
        else:
            # 允许直接输入文件夹名，在默认 workspaces 根目录下自动创建独立项目空间
            clean_rel = raw_path.strip("/\\").replace("..", "").strip()
            if not clean_rel or "/" in clean_rel or "\\" in clean_rel:
                raise HTTPException(status_code=400, detail="文件夹名称不合法，或请输入以 / 开头的绝对路径")
            p = (WORKSPACES_ROOT / clean_rel).resolve()
            if not p.is_relative_to(WORKSPACES_ROOT.resolve()):
                raise HTTPException(status_code=400, detail="路径越界")
        try:
            p = workbench.validate_workspace_target(p)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        try:
            ensure_workspace(p)
        except (PermissionError, OSError) as exc:
            raise HTTPException(status_code=400, detail='目标目录无写入或创建权限') from exc
        workspace_git_cache.pop(str(p), None)
        for dw in DEFAULT_WORKSPACES:
            if Path(dw["path"]).resolve() == p:
                return {"workspaces": _merged_workspaces(), "added": dw}
        custom = db.get_setting("custom_workspaces") or []
        item = {
            "id": f"ws_{int(time.time())}",
            "name": name or p.name or str(p),
            "path": str(p),
            "description": "自定义工作目录",
        }
        custom = [x for x in custom if isinstance(x, dict) and x.get("path") != str(p)]
        custom.append(item)
        db.set_setting("custom_workspaces", custom)
        return {"workspaces": _merged_workspaces(), "added": item}

    def require_thread_history():
        if not db.get_setting('thread_history_enabled', True):
            raise HTTPException(404, '云端历史功能未启用')

    @app.post('/api/history/resolve')
    async def resolve_history(request: Request, response: Response):
        require_thread_history()
        response.headers['Cache-Control'] = 'private, no-store'
        try:
            body = await request.json()
        except ValueError:
            raise HTTPException(400, '请输入有效 JSON')
        return await asyncio.to_thread(thread_history.resolve, db, body.get('ids') if isinstance(body, dict) else None)

    @app.get('/api/history/search')
    async def search_thread_history(q: str, response: Response):
        require_thread_history()
        response.headers['Cache-Control'] = 'private, no-store'
        return await asyncio.to_thread(thread_history.search, db, q)

    @app.get('/api/threads/{thread_id}/reference')
    async def preview_thread_reference(thread_id: str, response: Response, before: int | None = None):
        response.headers['Cache-Control'] = 'private, no-store'
        if before is not None and not 0 < before < 2**63:
            raise HTTPException(400, '分页编号无效')
        return await asyncio.to_thread(thread_history.preview, db, thread_id, before)

    def _inbox_snooze_view(summary: dict, include_snoozed: bool, limit: int) -> dict:
        """对收件箱聚合结果应用暂搁过滤：未到期已暂搁的线程默认不计入待确认红点。

        include_snoozed=True 时把暂搁项（附带 snoozed/snooze_until 标记）重新并入 items
        便于前端展开查看，但 counts 仍只统计未暂搁项；snoozed_count 单独返回。
        """
        items = [item for item in (summary.get('items') or []) if isinstance(item, dict)]
        kept: list[dict] = []
        snoozed: list[dict] = []
        for item in items:
            thread = db.get_thread(str(item.get('thread_id') or ''))
            if isinstance(thread, dict) and thread.get('is_snoozed'):
                snoozed.append(dict(item, snoozed=True, snooze_until=thread.get('snooze_until')))
            else:
                kept.append(item)
        counts = {'all': len(kept),
                  **{kind: sum(item.get('kind') == kind for item in kept) for kind in inbox_core.KINDS}}
        view_items = [*kept, *snoozed] if include_snoozed else kept
        # 与 build_inbox_summary 保持同一排序语义，保证插入暂搁项后顺序仍稳定。
        view_items.sort(key=lambda it: (inbox_core.KINDS.index(it['kind'])
                                        if it.get('kind') in inbox_core.KINDS else len(inbox_core.KINDS),
                                        -(it.get('updated_at') or 0)))
        return dict(summary, items=view_items[:max(1, limit)], counts=counts, snoozed_count=len(snoozed))

    @app.get('/api/inbox')
    async def api_inbox(limit: int = 120, include_snoozed: bool = False):
        # 先取全量聚合（counts 基于全部待办，与原语义一致），暂搁过滤后再按 limit 截断返回项。
        summary = await asyncio.to_thread(inbox_core.build_inbox_summary, db, runner, 10 ** 9)
        return await asyncio.to_thread(_inbox_snooze_view, summary, include_snoozed, max(1, limit))

    @app.post('/api/inbox/ack')
    async def api_inbox_ack(body: dict):
        items = body.get('items', [body])
        if (not isinstance(items, list)
                or any(not isinstance(item, dict) or not isinstance(item.get('thread_id'), str)
                       or 'message_id' not in item
                       or (item['message_id'] is not None and type(item['message_id']) is not int)
                       for item in items)
                or type(body.get('mark_read', False)) is not bool):
            raise HTTPException(422, '请提供会话和消息编号')
        await asyncio.to_thread(db.ack_inbox, {item['thread_id']: item['message_id'] for item in items}, body.get('mark_read', False))
        snapshots.clear()
        # 任意设备确认待办后同步标记对应提问已查看，停止其它设备重复催办。
        if reminder_service is not None:
            for tid in dict.fromkeys(str(item['thread_id']) for item in items):
                try:
                    mark_viewed = getattr(reminder_service, 'mark_question_viewed', None)
                    if callable(mark_viewed):
                        mark_viewed(tid)
                except Exception:
                    pass
        runner.broadcast_global({'type': 'inbox_updated'})
        # 广播已确认条目与最新回执，供其它在线设备立即静默旧通知。
        runner.broadcast_global(dict(type='inbox_ack', items=items,
                                     acks=db.get_setting('inbox_acks') or {}))
        summary = await asyncio.to_thread(inbox_core.build_inbox_summary, db, runner, 0)
        return {'ok': True, 'counts': summary['counts'], 'acks': summary['acks']}

    @app.post('/api/inbox/manual-confirm')
    async def api_inbox_manual_confirm(body: dict):
        thread_id = body.get('thread_id')
        enabled = body.get('enabled')
        if not isinstance(thread_id, str) or not thread_id.strip() or type(enabled) is not bool:
            raise HTTPException(422, '请提供会话编号和布尔状态')
        thread_id = thread_id.strip()
        updated = await asyncio.to_thread(db.set_manual_confirm, thread_id, enabled)
        if updated is None:
            raise HTTPException(404, '对话不存在')
        enriched = _enrich_thread(runner, updated)
        inbox_core.decorate(db, [enriched])
        snapshots.clear()
        _broadcast_thread_state(enriched)
        runner.broadcast_global({'type': 'inbox_updated'})
        summary = await asyncio.to_thread(inbox_core.build_inbox_summary, db, runner, 0)
        return {'ok': True, 'thread': enriched, 'manual_confirm': enabled, 'counts': summary['counts']}

    @app.get('/api/host-metrics')
    async def api_host_metrics(force: bool = False):
        """宿主机负载指标；?force=1 跳过短 TTL 缓存强制重新采样。"""
        metrics = await asyncio.to_thread(host_metrics.get_host_metrics, force=force)
        return {'ok': True, 'metrics': metrics}

    # --- 常驻主动任务 Dots 全套 REST 路由 ---
    def _require_dots() -> Any:
        """获取或惰性初始化常驻主动任务管理器并挂载至 app.state.dots。"""
        nonlocal dots_mgr
        current = getattr(app.state, "dots", None) or dots_mgr
        if current is not None:
            return current
        try:
            from .proactive_dots import ProactiveDotsManager
            dots_mgr = ProactiveDotsManager(db=db, runner=runner)
            app.state.dots = dots_mgr
            control.dots = dots_mgr
            return dots_mgr
        except Exception as exc:
            raise HTTPException(503, f"常驻主动任务模块暂不可用: {exc}") from exc

    @app.get("/api/dots")
    async def api_dots_list() -> dict[str, Any]:
        d = _require_dots()
        return {"ok": True, "tasks": d.list_tasks(), "summary": d.public_summary()}

    @app.post("/api/dots")
    async def api_dots_create(request: Request) -> dict[str, Any]:
        d = _require_dots()
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(400, "请输入有效 JSON") from exc
        if not isinstance(body, dict):
            raise HTTPException(400, "常驻任务参数必须为对象")
        try:
            task = d.create_task(body)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        summary = d.public_summary()
        runner.broadcast_global({"type": "dots_updated", "summary": summary, "task_id": task.get("id")})
        return {"ok": True, "task": task, "summary": summary}

    @app.put("/api/dots/{task_id}")
    @app.patch("/api/dots/{task_id}")
    async def api_dots_update(task_id: str, request: Request) -> dict[str, Any]:
        d = _require_dots()
        try:
            body = await request.json()
        except ValueError as exc:
            raise HTTPException(400, "请输入有效 JSON") from exc
        if not isinstance(body, dict):
            raise HTTPException(400, "常驻任务参数必须为对象")
        try:
            task = d.update_task(task_id, body)
        except KeyError as exc:
            raise HTTPException(404, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        summary = d.public_summary()
        runner.broadcast_global({"type": "dots_updated", "summary": summary, "task_id": task_id})
        return {"ok": True, "task": task, "summary": summary}

    @app.delete("/api/dots/{task_id}")
    async def api_dots_delete(task_id: str) -> dict[str, Any]:
        d = _require_dots()
        ok = d.delete_task(task_id)
        if not ok:
            raise HTTPException(404, "常驻任务不存在")
        summary = d.public_summary()
        runner.broadcast_global({"type": "dots_updated", "summary": summary, "task_id": task_id})
        return {"ok": True, "summary": summary}

    @app.post("/api/dots/{task_id}/run-now")
    async def api_dots_run_now(task_id: str) -> dict[str, Any]:
        d = _require_dots()
        try:
            res = await d.trigger_task_now(task_id)
        except KeyError as exc:
            raise HTTPException(404, str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        summary = d.public_summary()
        runner.broadcast_global({"type": "dots_updated", "summary": summary, "task_id": task_id})
        return dict(res, summary=summary)

    @app.get("/api/dots/{task_id}/runs")
    async def api_dots_runs(task_id: str, limit: int = 20) -> dict[str, Any]:
        d = _require_dots()
        if not d.get_task(task_id):
            raise HTTPException(404, "常驻任务不存在")
        safe_limit = max(1, min(200, int(limit)))
        runs = []
        for run in d.list_runs(task_id, limit=safe_limit):
            item = dict(run) if isinstance(run, dict) else run
            if isinstance(item, dict) and str(item.get("status") or "") == "skipped_near_limit":
                item.setdefault("reason", str(item.get("summary") or ""))
            runs.append(item)
        return {"ok": True, "task_id": task_id, "runs": runs}

    @app.get("/api/threads")
    async def api_list_threads() -> dict[str, Any]:
        threads = (await asyncio.to_thread(threads_snapshot))[0]
        return {"threads": threads}

    @app.post('/api/threads/{thread_id}/regenerate-title')
    async def api_regenerate_thread_title(thread_id: str, body: dict | None = Body(None)):
        from . import thread_titles

        body = body or {}
        force = body.get('force', True)
        if not isinstance(force, bool):
            raise HTTPException(400, 'force 必须为布尔值')
        try:
            return await thread_titles.regenerate_thread_title(
                db, exit_router, title_runner, thread_id, engine=_clean_title_engine(body.get('engine')) or None,
                model=_clean_title_model(body.get('model')) or None, force=force,
            )
        except ValueError as exc:
            if '不存在' in str(exc):
                raise HTTPException(404, '对话不存在') from exc
            if '暂无' in str(exc):
                raise HTTPException(400, '该对话暂无可总结的消息内容') from exc
            raise HTTPException(400, '无法按当前参数生成对话标题') from exc
        except thread_titles._TitleFailure as exc:
            raise HTTPException(502, str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(502, '标题生成服务暂时不可用') from exc

    @app.post('/api/threads/regenerate-titles-batch')
    async def api_regenerate_titles_batch(body: dict | None = Body(None)):
        from . import thread_titles

        body = body or {}
        scope = body.get('scope', 'non_manual')
        if scope not in ('heuristic', 'non_manual', 'all'):
            raise HTTPException(400, '标题筛选范围无效')
        limit = body.get('limit', 20)
        if isinstance(limit, bool) or not isinstance(limit, int):
            raise HTTPException(400, 'limit 必须为整数')
        thread_ids = body.get('thread_ids')
        if thread_ids is not None:
            if not isinstance(thread_ids, list):
                raise HTTPException(400, '会话编号必须为列表')
            thread_ids = _clean_unique_ids(thread_ids, 64, 50)
        try:
            return await thread_titles.regenerate_titles_batch(
                db, exit_router, title_runner, thread_ids=thread_ids, scope=scope, limit=max(1, min(50, limit)),
                engine=_clean_title_engine(body.get('engine')) or None,
                model=_clean_title_model(body.get('model')) or None,
            )
        except ValueError as exc:
            raise HTTPException(400, '无法按当前参数批量生成对话标题') from exc
        except thread_titles._TitleFailure as exc:
            raise HTTPException(502, str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(502, '标题生成服务暂时不可用') from exc

    @app.post("/api/threads")
    async def api_create_thread(request: Request) -> dict[str, Any]:
        body = await request.json()
        engine = str(body.get('preferred_engine') or body.get('engine') or 'agy').strip()
        _validate_main_engine(engine)
        workspace_dir = _authorize_workspace(body.get("workspace_dir"))
        preferred_model = str(body.get("preferred_model") or "")
        preferred_effort = str(body.get("preferred_effort") or "")
        if engine == 'agy':
            # AGY 会话写入口拦截内部占位模型 ID，避免脏模型入库后才在接力触发时暴露「模型出错了」。
            if is_placeholder_agy_model(preferred_model):
                raise HTTPException(400, f'无效的 AGY 模型 ID：{preferred_model}')
            # 模型已自带思考档位（后缀或 orchestrator 融合模型）时，冗余 effort 自动清空。
            if agy_model_has_thought_suffix(preferred_model):
                preferred_effort = ''
        t = db.create_thread(
            **_choice_patch(body),
            title=str(body.get("title") or "新对话"),
            workspace_dir=workspace_dir,
            preferred_engine=engine,
            preferred_model=preferred_model,
            preferred_effort=preferred_effort,
            preferred_exit=str(body.get("preferred_exit") or "auto"),
            permission_mode=_permission_mode(body.get("permission_mode")),
        )
        return {"thread": _thread_payload(t), "messages": []}

    @app.post('/api/threads/{thread_id}/messages/{msg_id}/fork')
    async def fork_conversation(thread_id: str, msg_id: int):
        try:
            thread = _thread_payload(db.fork_thread(thread_id, msg_id))
        except LookupError as exc:
            raise HTTPException(404, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        _broadcast_thread_state(thread)
        return dict(thread=thread)

    @app.get('/api/threads/{thread_id}/usage')
    async def thread_usage(thread_id: str):
        if not db.get_thread(thread_id):
            raise HTTPException(404, '对话不存在')
        return db.thread_reported_usage(thread_id)

    @app.get('/api/slash-commands')
    async def slash_catalog(engine: str, workspace_dir: str = ''):
        if engine not in ENGINE_SPECS and not (engine.startswith('custom_') and get_custom_provider(db,engine)):
            raise HTTPException(400,'未知引擎')
        try:
            workspace = workbench.resolve_allowed_workspace(workspace_dir, _registered_workspaces())
        except (ValueError, RuntimeError, OSError) as exc:
            raise HTTPException(400,'工作区路径无效') from exc
        return await asyncio.to_thread(slash_commands.catalog, slash_commands.scope(db, engine, workspace))

    @app.post('/api/threads/{thread_id}/compact')
    async def compact_thread(thread_id: str, body: dict | None = Body(default=None)):
        options = body or {}
        for key, kind in [('engine',str), ('instructions',str), ('fallback_web',bool)]:
            if key in options and not isinstance(options[key],kind):
                raise HTTPException(422, f'{key} 类型无效')
        thread = db.get_thread(thread_id)
        _reject_custom_main_engine((options.get('engine') or (thread or {}).get('last_engine') or (thread or {}).get('preferred_engine') or '').strip())
        return await slash_commands.compact(db, runner, thread_id, options)

    @app.get("/api/threads/{thread_id}/im-binding")
    async def api_get_thread_im_binding(thread_id: str, request: Request) -> dict[str, Any]:
        thread = db.get_thread(thread_id)
        if not thread:
            raise HTTPException(404, '对话不存在')
        im_hub = getattr(request.app.state, 'im_channels', None)
        getter = getattr(im_hub, 'get_thread_binding', None)
        bindings = []
        if callable(getter):
            value = getter(thread_id)
            if inspect.isawaitable(value):
                value = await value
            if isinstance(value, dict):
                bindings = [copy.deepcopy(value)]
            elif isinstance(value, list):
                bindings = [copy.deepcopy(item) for item in value if isinstance(item, dict)]
        if not bindings:
            bindings = _active_im_bindings(im_hub, thread_id)
        return {'ok': True, 'thread_id': thread_id,
                'im_source': copy.deepcopy(thread.get('im_source')),
                'binding': bindings[0] if bindings else None, 'bindings': bindings}

    @app.delete("/api/threads/{thread_id}/im-binding")
    async def api_delete_thread_im_binding(thread_id: str, request: Request) -> dict[str, Any]:
        if not db.get_thread(thread_id):
            raise HTTPException(404, '对话不存在')
        cleared = await asyncio.to_thread(db.clear_thread_im_source, thread_id)
        if not cleared:
            raise HTTPException(404, '对话不存在')
        im_hub = getattr(request.app.state, 'im_channels', None)
        unbind = getattr(im_hub, 'unbind_thread', None)
        if callable(unbind):
            result = unbind(thread_id)
            if inspect.isawaitable(result):
                await result
        snapshots.clear()
        fresh = _thread_payload(db.get_thread(thread_id) or {'id': thread_id})
        _broadcast_thread_state(fresh, thread_id=thread_id)
        return {'ok': True, 'thread_id': thread_id}

    @app.get("/api/threads/{thread_id}")
    async def api_get_thread(thread_id: str, response: Response, peek: int = 0, known_version: str = '', page: int = 0, before: int | None = None, slim: str = '') -> dict[str, Any]:
        detail = await cached_detail('thread', thread_id, page, before, slim == '1', known_version, peek)
        if not detail:
            raise HTTPException(status_code=404, detail="对话不存在")
        if 'version' not in detail:
            response.headers['X-CrewDeck-Live-Stamp'] = response.headers['X-TailAI-Live-Stamp'] = await live_detail_stamp(
                thread_id, page, before, slim == '1', detail['compaction_status'],
                {key: detail['thread'].get(key) for key in ('waiting_relay', 'push_when_done')})
        return detail

    @app.get('/api/threads/{thread_id}/cli-diagnostics')
    async def api_thread_cli_diagnostics(thread_id: str, anomaly: str = ''):
        if not db.get_thread(thread_id):
            raise HTTPException(404, '对话不存在')
        result = cli_powertools.inspect_cli_session_diagnostics(db, thread_id=thread_id)
        if anomaly:
            result['matching_steps'] = [step for step in result.get('steps', []) if anomaly in step.get('anomalies', [])]
        return result

    @app.get('/api/threads/{thread_id}/messages/{message_id}/subagents')
    async def api_message_subagents(thread_id: str, message_id: int):
        def _load_message_subagents():
            if not db.message_exists(thread_id, message_id):
                return None
            # 批量只读查询并保留完整任务与遥测，消除逐条 get_subagent_run 的 N+1 与写锁争用。
            runs = db.list_subagent_run_details_for_message(thread_id, message_id)
            return [_attach_subagent_lock_wait(run, db) for run in runs]

        runs = await asyncio.to_thread(_load_message_subagents)
        if runs is None:
            raise HTTPException(404, '消息不存在')
        return dict(ok=True, runs=runs)

    @app.get('/api/subagents/runs/{run_id}')
    async def api_subagent_run(run_id: str, slim: str = '', known_version: str = ''):
        is_slim = str(slim or '').strip().lower() in ('1', 'true')
        expected_version = str(known_version or '').strip()

        def _load_subagent_run():
            if expected_version:
                cur_ver = db.get_subagent_run_version(run_id)
                if cur_ver is None:
                    return None
                if cur_ver == expected_version:
                    return dict(unchanged=True, version=cur_ver)
            run = db.get_subagent_run(run_id, include_diff=not is_slim)
            if run is None:
                return None
            run = _attach_subagent_lock_wait(run, db)
            if is_slim:
                return dict(ok=True, run=run, version=run['version'])
            return dict(ok=True, run=run)

        payload = await asyncio.to_thread(_load_subagent_run)
        if payload is None:
            raise HTTPException(404, '子对话不存在')
        return payload

    @app.get('/api/subagents/runs/{run_id}/diff')
    async def api_subagent_run_diff(run_id: str, path: str = ''):
        result = await asyncio.to_thread(db.get_subagent_run_diff, run_id, path)
        if result is None:
            raise HTTPException(404, '子对话不存在')
        return dict(ok=True, **result)

    @app.post('/api/subagents/runs/{run_id}/revert-file')
    async def api_subagent_revert_file(run_id: str, body: dict = Body(...)):
        path = str(body.get('path') or '').strip()
        if not path:
            raise HTTPException(422, '文件路径不能为空')
        internal_run = db.get_subagent_run(run_id, include_internal=True)
        if internal_run is None:
            raise HTTPException(404, '子对话不存在')
        if internal_run.get('status') == 'running':
            raise HTTPException(409, '子代理仍在执行中，请等待结束后再回滚文件')
        from . import subagent_snapshot
        workspace = internal_run['workspace_dir']
        item = next((item for item in internal_run.get('file_changes') or [] if item.get('path') == path), None)
        if item is None:
            raise HTTPException(404, '未找到该文件的本轮变更记录')
        lock_root = subagent_snapshot.default_storage_root('subagent_locks', db, workspace)

        def revert_locked():
            if subagent_snapshot.is_workspace_write_locked(workspace, lock_root, target_paths=[path]):
                raise ValueError('当前文件有写任务正在执行，暂不可回滚')
            # 检查后仍须持有目标文件的锁，避免新写任务在回滚前抢入。
            with subagent_snapshot.acquire_workspace_write_lock(workspace, run_id, lock_root, allowed_paths=[path]):
                return subagent_snapshot.revert_single_file(workspace, item)

        try:
            res = await asyncio.to_thread(revert_locked)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        if not res.get('ok'):
            raise HTTPException(409, res.get('error') or res.get('message') or '单文件回滚失败')
        updated = db.mark_subagent_file_reverted(run_id, path)
        return dict(ok=True, result=res, run=updated)

    @app.post('/api/subagents/runs/{run_id}/checkpoint-stop')
    async def api_subagent_checkpoint_stop(run_id: str, request: Request):
        """通知运行中的子代理温和收口，保留已产生变更并交回主审复核。"""
        raw_body = await request.body()
        if raw_body and raw_body.strip():
            try:
                body = json.loads(raw_body)
            except (ValueError, TypeError) as exc:
                raise HTTPException(400, '请求体不是有效 JSON') from exc
            if not isinstance(body, dict):
                raise HTTPException(400, '请求体必须为 JSON 对象')
        else:
            body = {}
        note = str(body.get('note') or '').strip()[:400]
        internal_run = db.get_subagent_run(run_id, include_internal=True)
        if internal_run is None:
            raise HTTPException(404, '子对话不存在')
        if internal_run.get('status') != 'running':
            raise HTTPException(409, '子代理已结束，无需中途收口')
        from . import subagent_harness
        subagent_harness.write_subagent_signal(
            run_id, 'checkpoint_stop', note=note,
            thread_id=str(internal_run.get('thread_id') or ''), db=db,
        )
        return {'ok': True, 'run_id': run_id, 'action': 'checkpoint_stop', 'note': note}

    async def _load_merge_record_or_404(merge_id: str) -> dict:
        """读取合并记录，不存在时返回 404。"""
        record = await asyncio.to_thread(db.get_subagent_merge_record, merge_id)
        if not record:
            raise HTTPException(404, '合并记录不存在')
        return record

    def _merge_conflict_detail(res: dict, default_message: str) -> dict:
        """统一整理工作区漂移冲突的 409 响应明细。"""
        conflicts = res.get('conflicts') if isinstance(res.get('conflicts'), list) else []
        conflict_files = list(res.get('conflicting_paths') or res.get('drifted_paths') or [])
        if not conflict_files:
            conflict_files = [
                str(item.get('path') or '') for item in conflicts
                if isinstance(item, dict) and str(item.get('path') or '').strip()
            ]
        return {
            'message': res.get('message') or res.get('error') or default_message,
            'conflict_files': conflict_files,
            'conflicting_paths': conflict_files,
            'drifted_paths': list(res.get('drifted_paths') or conflict_files),
            'conflicts': conflicts,
        }

    def _scrub_merge_paths(value: Any) -> Any:
        """递归剔除合并操作结果中的本机快照与工作区绝对路径字段。"""
        hidden_keys = frozenset({
            'pre_merge_snap_dir', 'theirs_snap_dir', 'base_snap_dir', 'workspace_dir',
        })
        if isinstance(value, dict):
            return {
                key: _scrub_merge_paths(item)
                for key, item in value.items()
                if str(key) not in hidden_keys
            }
        if isinstance(value, list):
            return [_scrub_merge_paths(item) for item in value]
        return value

    def _broadcast_merge_updated(record: dict, slim: dict) -> None:
        """广播合并记录更新事件，供前端即时刷新卡片操作状态。"""
        runner.broadcast_global({
            'type': 'subagent_merge_updated',
            'merge': slim,
            'thread_id': record.get('thread_id') or '',
            'run_id': record.get('run_id') or '',
        })

    # 项目级合并策略路由允许覆盖的字段集合，与 workspace_merge_policy 保持一致。
    _WORKSPACE_MERGE_POLICY_FIELDS = (
        'isolation_mode', 'conflict_policy', 'isolate_main_turns',
        'extra_skip_dirs', 'include_dirs', 'extra_high_risk_patterns', 'verify_cmds',
    )

    def _resolve_merge_policy_sync(workspace_dir: str) -> dict:
        """结合数据库与当前 ui_prefs 解析工作区生效的合并策略。"""
        current_prefs = db.get_setting('ui_prefs') or {}
        return resolve_workspace_merge_policy(
            workspace_dir, db=db, ui_prefs=current_prefs)

    @app.get('/api/workspaces/merge-policy')
    async def api_get_workspace_merge_policy(workspace_dir: str = ''):
        target = str(workspace_dir or '').strip()

        def _load():
            overrides = list_workspace_merge_policies(db)
            if not target:
                return {'ok': True, 'overrides': overrides}
            policy = _resolve_merge_policy_sync(target)
            return {'ok': True, 'policy': policy, 'overrides': overrides}

        return await asyncio.to_thread(_load)

    @app.put('/api/workspaces/merge-policy')
    async def api_put_workspace_merge_policy(body: Any = Body(...)):
        if not isinstance(body, dict):
            raise HTTPException(422, '请求体必须为 JSON 对象')
        raw_workspace = body.get('workspace_dir')
        if not isinstance(raw_workspace, str) or not raw_workspace.strip():
            raise HTTPException(422, 'workspace_dir 不能为空')
        target = raw_workspace.strip()
        # 仅提取策略白名单字段，未知字段不落库。
        patch = {
            key: body[key] for key in _WORKSPACE_MERGE_POLICY_FIELDS if key in body
        }

        def _save():
            saved = save_workspace_merge_policy(db, target, patch)
            policy = _resolve_merge_policy_sync(target)
            overrides = list_workspace_merge_policies(db)
            return saved, policy, overrides

        try:
            saved, policy, overrides = await asyncio.to_thread(_save)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        runner.broadcast_global({
            'type': 'workspace_merge_policy_updated',
            'workspace_dir': policy.get('workspace_dir') or saved.get('workspace_dir') or target,
            'policy': policy,
        })
        return {'ok': True, 'policy': policy, 'overrides': overrides}

    @app.delete('/api/workspaces/merge-policy')
    async def api_delete_workspace_merge_policy(workspace_dir: str = ''):
        target = str(workspace_dir or '').strip()
        if not target:
            raise HTTPException(422, 'workspace_dir 不能为空')

        def _delete():
            removed = delete_workspace_merge_policy(db, target)
            policy = _resolve_merge_policy_sync(target)
            overrides = list_workspace_merge_policies(db)
            return removed, policy, overrides

        try:
            removed, policy, overrides = await asyncio.to_thread(_delete)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        runner.broadcast_global({
            'type': 'workspace_merge_policy_updated',
            'workspace_dir': policy.get('workspace_dir') or target,
            'policy': policy,
        })
        return {'ok': True, 'removed': bool(removed), 'policy': policy,
                'overrides': overrides}

    @app.get('/api/subagents/merges/{merge_id}')
    async def api_subagent_merge_get(merge_id: str):
        record = await _load_merge_record_or_404(merge_id)
        slim = _slim_merge_record(record)
        # 同时提供顶层字段与 merge 包裹，兼容不同前端调用方式且不泄露快照路径。
        payload = dict(slim)
        payload['ok'] = True
        payload['merge'] = slim
        return payload

    @app.post('/api/subagents/merges/{merge_id}/revert')
    async def api_subagent_merge_revert(merge_id: str):
        record = await _load_merge_record_or_404(merge_id)
        if record.get('status') == 'running':
            raise HTTPException(409, '子代理仍在执行中，暂不可撤回合并')
        workspace = str(record.get('workspace_dir') or '')
        if not workspace:
            raise HTTPException(409, '合并记录缺少工作区路径')
        from . import subagent_snapshot
        lock_root = subagent_snapshot.default_storage_root('subagent_locks', db, workspace)
        res = await asyncio.to_thread(
            workspace_merge.revert_merge_transaction,
            workspace, record, lock_root=lock_root,
        )
        if not res.get('ok'):
            if res.get('conflict') or res.get('stale'):
                raise HTTPException(409, detail=_merge_conflict_detail(res, '检测到后续修改，已拒绝回滚'))
            raise HTTPException(409, detail=res.get('error') or res.get('message') or '合并回滚失败')
        updated = await asyncio.to_thread(
            db.update_subagent_merge_record, merge_id,
            status='reverted', reverted_at=time.time(),
        )
        updated = updated or record
        slim = _slim_merge_record(updated)
        _broadcast_merge_updated(updated, slim)
        return {'ok': True, 'merge': slim, 'result': _scrub_merge_paths(res)}

    @app.post('/api/subagents/merges/{merge_id}/switch-side')
    async def api_subagent_merge_switch_side(merge_id: str, body: dict = Body(...)):
        side = body.get('side') if isinstance(body, dict) else None
        if not isinstance(side, str) or side.strip().lower() not in ('ours', 'theirs'):
            raise HTTPException(422, "side 仅允许 'ours' 或 'theirs'")
        side = side.strip().lower()
        record = await _load_merge_record_or_404(merge_id)
        workspace = str(record.get('workspace_dir') or '')
        if not workspace:
            raise HTTPException(409, '合并记录缺少工作区路径')
        from . import subagent_snapshot
        lock_root = subagent_snapshot.default_storage_root('subagent_locks', db, workspace)
        res = await asyncio.to_thread(
            workspace_merge.switch_merge_side,
            workspace, record, side, lock_root=lock_root,
        )
        if not res.get('ok'):
            if res.get('stale') or res.get('conflict'):
                raise HTTPException(409, detail=_merge_conflict_detail(res, '检测到后续修改，已拒绝切换'))
            raise HTTPException(409, detail=res.get('error') or res.get('message') or '合并改选失败')
        merged_files = res.get('merged_files')
        if not isinstance(merged_files, list):
            merged_files = []
        updated = await asyncio.to_thread(
            db.update_subagent_merge_record, merge_id,
            status='switched', arbiter_decision=f'user_switch_{side}',
            merged_files=merged_files,
        )
        updated = updated or record
        slim = _slim_merge_record(updated)
        _broadcast_merge_updated(updated, slim)
        return {'ok': True, 'merge': slim, 'result': _scrub_merge_paths(res)}

    @app.post('/api/subagents/merges/{merge_id}/retry-arbiter')
    async def api_subagent_merge_retry_arbiter(merge_id: str, body: dict = Body(default={})):
        instruction = body.get('instruction') if isinstance(body, dict) else None
        if instruction is None:
            instruction = ''
        if not isinstance(instruction, str):
            raise HTTPException(422, 'instruction 必须为字符串')
        record = await _load_merge_record_or_404(merge_id)
        # 延迟导入 harness，避免与并发开发的合并裁决入口产生模块级循环依赖。
        from . import subagent_harness as _subagent_harness
        result = await _subagent_harness.retry_merge_with_arbiter(
            db, merge_id, instruction=instruction)
        fresh = await asyncio.to_thread(db.get_subagent_merge_record, merge_id)
        if fresh is None and isinstance(result, dict):
            candidate = result.get('merge_record') or result.get('merge')
            if isinstance(candidate, dict) and candidate.get('id'):
                fresh = candidate
        updated = fresh or record
        slim = _slim_merge_record(updated)
        _broadcast_merge_updated(updated, slim)
        return {'ok': True, 'merge': slim, 'result': _scrub_merge_paths(result)}

    def _load_slim_thread_trace(tid, mid):
        trace = db.message_trace(tid, mid)
        if trace is not None:
            if trace.get('subagent_runs'):
                trace = dict(trace, subagent_runs=[
                    _slim_subagent_run(run, db) for run in trace['subagent_runs']
                ])
            else:
                trace.pop('subagent_runs', None)
        return trace

    @app.get('/api/threads/{thread_id}/messages/{message_id}/trace')
    async def api_thread_trace(thread_id: str, message_id: int):
        trace = await asyncio.to_thread(_load_slim_thread_trace, thread_id, message_id)
        if trace is None:
            raise HTTPException(404, '消息不存在')
        return dict(ok=True, **trace)

    @app.post('/api/threads/{thread_id}/read')
    async def api_read_thread(thread_id: str):
        thread = db.mark_thread_read(thread_id)
        if not thread:
            raise HTTPException(404, '对话不存在')
        # 任意设备已读后标记当前提问已查看，避免其它设备继续重复催办。
        if reminder_service is not None:
            try:
                mark_viewed = getattr(reminder_service, 'mark_question_viewed', None)
                if callable(mark_viewed):
                    mark_viewed(thread_id)
            except Exception:
                pass
        runner.broadcast_global(dict(type='thread_read', thread_id=thread_id))
        return dict(ok=True, thread=_thread_payload(thread))

    @app.patch("/api/threads/{thread_id}")
    async def api_patch_thread(thread_id: str, request: Request) -> dict[str, Any]:
        body = await request.json()
        if 'workspace_dir' in body:
            body['workspace_dir'] = _authorize_workspace(body['workspace_dir'])
        if 'pinned' in body and body['pinned'] not in (0, 1):
            raise HTTPException(400, 'pinned 必须为 0 或 1')
        if body.get('preferred_engine'):
            _validate_main_engine(str(body['preferred_engine']).strip())
        # AGY 会话在写入口拦截占位模型并规范化冗余思考档位：缺省 engine/model/effort
        # 均沿用原线程当前值。preferred_model/preferred_effort 只落 threads 表，
        # thread_model_choice 缓存仅存账号模式与子代理覆盖项，路由层清空后两者天然一致。
        if body.get('preferred_engine') or 'preferred_model' in body or 'preferred_effort' in body:
            current = db.get_thread(thread_id)
            if current:
                effective_engine = str(body.get('preferred_engine') or current.get('preferred_engine') or '').strip()
                if effective_engine == 'agy':
                    explicit_model = body.get('preferred_model')
                    if explicit_model is not None and is_placeholder_agy_model(str(explicit_model)):
                        raise HTTPException(400, f'无效的 AGY 模型 ID：{explicit_model}')
                    effective_model = str(body.get('preferred_model', current.get('preferred_model')) or '')
                    effective_effort = str(body.get('preferred_effort', current.get('preferred_effort')) or '')
                    if agy_model_has_thought_suffix(effective_model) and (
                            'preferred_model' in body or 'preferred_effort' in body or effective_effort):
                        # 模型自带思考档位时写入的冗余 effort 自动清空（含遗留脏 effort 的归一化）。
                        body['preferred_effort'] = ''
        policy = _choice_patch(body)
        if 'preferred_account_mode' in policy:
            original = require_thread(thread_id)
            try:
                engine = body.get('preferred_engine') or original['preferred_engine']
                model = body.get('preferred_model', original['preferred_model'])
                selected = gb.resolve_main_account(db, engine, model, policy['preferred_account_mode'],
                                                   policy['preferred_account'])
                gb.validate_main_effort(db, engine, model, body.get('preferred_effort'), selected)
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
        elif body.get('preferred_engine'):
            previous = require_thread(thread_id)
            if previous['preferred_engine'] != body['preferred_engine']:
                policy.update(preferred_account_mode='', preferred_account='')
        title = body.get('title')
        rename = {'title': title.strip(), 'title_source': 'manual'} if isinstance(title, str) and title.strip() else {}
        # 元数据变更（置顶/取消置顶、重命名、偏好与目录切换）不刷新 updated_at，避免打乱对话时间排序。
        updated = db.update_thread(
            thread_id,
            touch_updated_at=False,
            **rename, **policy,
            workspace_dir=body.get("workspace_dir"),
            preferred_engine=body.get("preferred_engine"),
            preferred_model=body.get("preferred_model"),
            preferred_effort=body.get("preferred_effort"),
            preferred_exit=body.get("preferred_exit"),
            permission_mode=_permission_mode(body["permission_mode"]) if "permission_mode" in body else None,
            pinned=body.get("pinned"),
        )
        if not updated:
            raise HTTPException(status_code=404, detail="对话不存在")
        enriched = _thread_payload(updated)
        if rename:
            # 手动改名必须即时广播，并异步回写已绑定的 Codex 原生会话。
            _broadcast_thread_state(enriched, title_updated=True)
            sync = getattr(runner, 'sync_title_to_native_async', None)
            if callable(sync):
                sync(thread_id, updated['title'])
        elif policy or any(key in body for key in ('preferred_engine','preferred_model','preferred_effort')):
            _broadcast_thread_state(enriched, thread_id=thread_id)
        return {"thread": enriched}

    @app.delete("/api/threads/{thread_id}")
    async def api_delete_thread(thread_id: str) -> dict[str, Any]:
        if hasattr(runner, 'clear_queued_turns'):
            runner.clear_queued_turns(thread_id, cleanup_files=True)
        if runner.is_running(thread_id):
            try:
                stop_and_wait = getattr(runner, 'stop_and_wait', None)
                if callable(stop_and_wait):
                    try:
                        parameters = inspect.signature(stop_and_wait).parameters
                    except (TypeError, ValueError):
                        parameters = {}
                    supports_timeout = 'timeout' in parameters or any(
                        parameter.kind is inspect.Parameter.VAR_KEYWORD
                        for parameter in parameters.values()
                    )
                    if supports_timeout:
                        await stop_and_wait(thread_id, timeout=3.0)
                    else:
                        # 旧版停止接口没有超时参数，由路由层保证删除等待有上界。
                        await asyncio.wait_for(stop_and_wait(thread_id), timeout=3.0)
                else:
                    await runner.stop_turn(thread_id)
            except Exception:
                # 停止主回合失败不能阻断后续子代理清理与删除流程。
                pass
        running_runs = []
        try:
            list_running = getattr(db, 'list_running_subagent_runs_for_thread', None)
            if callable(list_running):
                running_runs = list_running(thread_id) or []
            else:
                list_runs = getattr(db, 'list_subagent_runs_for_thread', None)
                if callable(list_runs):
                    running_runs = [run for run in (list_runs(thread_id) or [])
                                    if run.get('status') == 'running']
                else:
                    list_messages = getattr(db, 'list_messages', None)
                    if callable(list_messages):
                        running_runs = [
                            run for message in (list_messages(thread_id) or [])
                            for run in (message.get('subagent_runs') or [])
                            if run.get('status') == 'running'
                        ]
        except Exception:
            # 查询失败不能阻断会话删除。
            running_runs = []
        if running_runs:
            try:
                await _terminate_subagents_for_runs(
                    running_runs, reason='所属会话已删除，后台子任务已终止', grace_seconds=2.0)
            except Exception:
                pass
        ok = db.delete_thread(thread_id)
        clear_permissions = getattr(runner, 'clear_thread_permissions', None)
        if callable(clear_permissions):
            clear_permissions(thread_id)
        return {"ok": ok}

    @app.post("/api/threads/{thread_id}/messages")
    @app.post("/api/threads/{thread_id}/send-with-files")
    @app.post("/api/threads/{thread_id}/send")
    async def api_send_message(thread_id: str, request: Request) -> dict[str, Any]:
        importing = request.url.path.endswith("/send-with-files")
        body = await read_attachment_request(request) if importing else await request.json()
        try:
            return await _send_message_with_upload_cleanup(thread_id, request, importing, body)
        finally:
            # multipart 临时目录必须在成功、提前返回和异常路径都清理。
            cleanup_staged_uploads(body)

    async def _send_message_with_upload_cleanup(
        thread_id: str, request: Request, importing: bool, body: dict[str, Any],
    ) -> dict[str, Any]:
        if 'native_slash' in body and not isinstance(body['native_slash'],bool):
            raise HTTPException(422,'native_slash 应为布尔值')
        mode = str(body.get('mode') or '').strip().lower()
        if mode not in ('', 'start', 'queue', 'steer', 'interrupt'):
            raise HTTPException(400, f'不支持的发送模式: {mode}')
        new_thread = thread_id == 'new'
        if mode == 'interrupt' and new_thread:
            raise HTTPException(409, '没有可软打断的会话')
        text = str(body.get("text") or "").strip()
        if 'thread_reference' in body:
            text = await asyncio.to_thread(thread_history.attach_reference, db, text, body['thread_reference'])
        if not text and not importing:
            raise HTTPException(status_code=400, detail="消息内容不能为空")
        thread = {} if new_thread else await asyncio.to_thread(require_thread, thread_id)
        engine = str(body.get('engine') or thread.get('preferred_engine') or 'agy').strip()
        _validate_main_engine(engine)
        same_engine = engine == thread.get('preferred_engine')
        model = str(body.get('model', thread.get('preferred_model') if same_engine else '') or '').strip()
        effort = str(body.get('effort', thread.get('preferred_effort') if same_engine else '') or '').strip()
        exit_choice = str(body.get('exit_id') or thread.get('preferred_exit') or 'auto').strip()
        permission_mode = _permission_mode(body.get('permission_mode', thread.get('permission_mode')))
        policy = _choice_patch(body, sending=True)
        if 'subagent_override' in policy:
            body = dict(body, subagent_override=policy['subagent_override'])
        workspace_dir = _authorize_workspace(body.get("workspace_dir"))
        # 未显式切换目录时，仍校验会话现有工作区；新会话则先校验数据库默认目录。
        effective_workspace = _authorize_workspace(
            workspace_dir or thread.get('workspace_dir') or DEFAULT_WORKSPACES[0]['path'])

        if mode == 'steer' and new_thread:
            raise HTTPException(409, '没有可追加的当前轮')
        if new_thread:
            create_options = dict(
                **policy, workspace_dir=workspace_dir, preferred_engine=engine, preferred_model=model,
                preferred_effort=effort, preferred_exit=exit_choice, permission_mode=permission_mode,
            )
            raw_cid = body.get("client_thread_id")
            if isinstance(raw_cid, str):
                cid = raw_cid.strip().lower()
                if re.fullmatch(r'[0-9a-f]{12}', cid):
                    create_options['thread_id'] = cid
            thread = await asyncio.to_thread(db.create_thread, **create_options)
            thread_id = thread['id']
        elif 'subagent_override' in policy and mode != 'steer' and thread.get('subagent_override') != policy['subagent_override']:
            thread = await asyncio.to_thread(db.update_thread, thread_id, touch_updated_at=False,
                                             subagent_override=policy['subagent_override'])
        had_manual = False if new_thread else thread_id in await asyncio.to_thread(db.get_manual_confirms)
        folder = None
        attachments = []
        if importing:
            thread = await asyncio.to_thread(db.get_thread, thread_id)
            if not thread:
                raise HTTPException(404, '会话不存在')
            if mode in ('', 'start') and runner.is_running(thread_id):
                raise HTTPException(409, '当前会话正在运行')
            ws = Path(effective_workspace)
            ensure_workspace(ws)
            try:
                folder, attachments = await asyncio.to_thread(
                    save_attachments,
                    ws,
                    body.get('attachments'),
                    staged_uploads=body.get('_staged_uploads'),
                )
            except Exception:
                if new_thread:
                    await asyncio.to_thread(db.delete_thread, thread_id)
                raise
            text = text or '请查看附件。'
            if mode not in ('', 'start', 'interrupt'):
                workspace_dir = str(ws)
        try:
            options = dict(
                **({'native_slash': True} if body.get('native_slash') else {}),
                thread_id=thread_id,
                user_text=text,
                **_subagent_options(body, thread),
                attachments=attachments,
                engine=engine,
                model=model,
                effort=effort,
                exit_choice=exit_choice,
                permission_mode=permission_mode,
                workspace_dir=workspace_dir,
                **({'workbuddy_site': str(body.get('workbuddy_site') or '').strip()}
                   if engine == 'workbuddy' and str(body.get('workbuddy_site') or '').strip() else {}),
            )
            if mode == 'queue':
                started = await runner.enqueue_turn(**options, attachment_folders=[str(folder)] if folder else [])
            elif mode == 'steer':
                started = runner.steer_turn(thread_id, body.get('turn_id'), body.get('request_id'), text, attachments)
            elif mode == 'interrupt':
                started = await runner.interrupt_and_continue(expected_turn_id=body.get('turn_id'), **options)
            else:
                started = await runner.start_turn(
                    **options,
                    preloaded_thread=thread if new_thread and not importing else None,
                    is_new_thread=bool(new_thread),
                )
            if mode != 'steer' or attachments == started['instruction']['attachments']:
                folder = None
            if had_manual:
                await asyncio.to_thread(db.clear_manual_confirm, thread_id)
                snapshots.clear()
                runner.broadcast_global({'type': 'inbox_updated'})
            if thread.get('is_snoozed'):
                # 用户发新消息即视为回归会话：自动解除暂搁（不刷新 updated_at），
                # 避免该会话的待办继续被收件箱红点过滤吞掉。
                fresh = await asyncio.to_thread(db.set_thread_snooze, thread_id, 0.0)
                snapshots.clear()
                _broadcast_thread_state(_thread_payload(fresh or thread))
            if isinstance(started.get('thread'), dict):
                started['thread'] = _thread_payload(started['thread'])
            return started
        except ValueError as ve:
            raise HTTPException(status_code=400, detail=str(ve)) from ve
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

        finally:
            if folder is not None:
                shutil.rmtree(folder, ignore_errors=True)

    def require_thread(thread_id):
        thread = db.get_thread(thread_id)
        if not thread:
            raise HTTPException(404, '会话不存在')
        return thread

    @app.post('/api/threads/{thread_id}/snooze')
    async def api_thread_snooze(thread_id: str, body: dict | None = None):
        """设置会话暂搁：1h/tomorrow/indefinite/clear/custom；不刷新 updated_at。

        写库后统一广播 thread_state，让所有在线端即时刷新侧栏与红点。
        """
        require_thread(thread_id)
        body = body if isinstance(body, dict) else {}
        mode = str(body.get('mode') or '').strip().lower()
        if mode == '1h':
            until = time.time() + 3600.0
        elif mode == 'tomorrow':
            # 次日 UTC+8 09:00：固定东八区偏移计算，不依赖宿主机时区。
            tz8 = timezone(timedelta(hours=8))
            expected = (datetime.now(tz8) + timedelta(days=1)).replace(
                hour=9, minute=0, second=0, microsecond=0)
            until = expected.timestamp()
        elif mode == 'indefinite':
            until = -1.0
        elif mode == 'clear':
            until = 0.0
        elif mode == 'custom':
            raw = body.get('snooze_until')
            if isinstance(raw, bool) or not isinstance(raw, (int, float, str)):
                raise HTTPException(400, 'snooze_until 必须是数值时间戳')
            try:
                until = float(raw)
            except (TypeError, ValueError, OverflowError) as exc:
                raise HTTPException(400, 'snooze_until 必须是数值时间戳') from exc
        else:
            raise HTTPException(400, f'不支持的暂搁模式: {mode or "(空)"}')
        try:
            updated = await asyncio.to_thread(db.set_thread_snooze, thread_id, until)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        if updated is None:
            raise HTTPException(404, '会话不存在')
        fresh = _thread_payload(updated)
        snapshots.clear()
        _broadcast_thread_state(fresh)
        return {'ok': True, 'thread_id': thread_id, 'snooze_until': fresh.get('snooze_until'),
                'is_snoozed': bool(fresh.get('is_snoozed'))}

    @app.get('/api/threads/{thread_id}/subagents/tree')
    async def api_thread_subagent_tree(thread_id: str, limit: int = 80):
        """整会话子代理谱系树（主→子→孙）+ 当前线程未决的 saq_* 冒泡提问列表。"""
        require_thread(thread_id)
        tree = await asyncio.to_thread(db.list_thread_subagent_tree, thread_id, limit)
        pending = await asyncio.to_thread(subagent_questions.list_pending_subagent_questions, thread_id)
        return {'ok': True, 'thread_id': thread_id, **tree,
                'pending_questions': [subagent_questions.format_question_for_thread_ui(record)
                                      for record in pending]}

    def _record_followup_question_resolution(thread_id, followup, action, answers=None, note=''):
        """历史兜底提问回答或跳过后，把结构化决议写回原提问消息的工具事件与轨迹条目。"""
        message_id = followup.get('message_id') if isinstance(followup, dict) else None
        if message_id is None:
            return
        try:
            trace = db.message_trace(thread_id, int(message_id))
        except (TypeError, ValueError):
            trace = None
        if not isinstance(trace, dict):
            return
        tool_events = trace.get('tool_events') if isinstance(trace.get('tool_events'), list) else []
        stage_metrics = trace.get('stage_metrics') if isinstance(trace.get('stage_metrics'), dict) else {}
        trace_stream = stage_metrics.get('trace_stream') if isinstance(stage_metrics.get('trace_stream'), list) else []
        interactive_questions.apply_question_resolution(
            followup, action, answers, note,
            tool_events=tool_events, trace_stream=trace_stream)
        fields: dict[str, Any] = {'tool_events': tool_events}
        if trace_stream:
            fields['stage_metrics'] = dict(stage_metrics, trace_stream=trace_stream)
        db.update_message(int(message_id), **fields)

    @app.post('/api/threads/{thread_id}/question-response')
    async def api_question_response(thread_id: str, body: dict | None = None):
        # 跨槽检查与发送入口一致，旧槽不得抢占仍归新槽管理的会话。
        foreign_slot = await asyncio.to_thread(_foreign_active_slot, db, runner, thread_id)
        if foreign_slot:
            raise HTTPException(503, '当前会话由其他活跃槽位处理，请稍后重试',
                                headers={'X-CrewDeck-Draining': '1', 'X-TailAI-Draining': '1'})
        thread = require_thread(thread_id)
        body = body if isinstance(body, dict) else {}
        question_id = str(body.get('question_id') or '').strip()
        if not question_id:
            raise HTTPException(400, 'question_id 不能为空')
        action = str(body.get('action') or 'submit').strip()
        answers = body.get('answers') if isinstance(body.get('answers'), dict) else None
        note = str(body.get('note') or '')
        control = runner._controls.get(thread_id)
        pending = control.pending_question if control is not None else None
        if pending is not None and str(pending.get('id')) == question_id:
            try:
                return runner.respond_pending_question(thread_id, question_id, action, answers, note)
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
            except (KeyError, LookupError) as exc:
                raise HTTPException(409, str(exc)) from exc
        if question_id.startswith('saq_'):
            # saq_* 子代理冒泡提问：运行时控制槽未命中时直接落盘应答，
            # 让跨进程中继的子代理提问也能经 question-response 顺畅回流。
            try:
                record = await asyncio.to_thread(
                    subagent_questions.answer_subagent_question, question_id, action, answers, note)
            except ValueError as exc:
                status = 400 if '不支持' in str(exc) else 409
                raise HTTPException(status, str(exc)) from exc
            fresh = _thread_payload(await asyncio.to_thread(db.get_thread, thread_id) or thread)
            _broadcast_thread_state(fresh, thread_id=thread_id)
            formatted = subagent_questions.format_question_for_thread_ui(record)
            return dict(ok=True, mode='live', source='subagent', action=action,
                        question_id=question_id, title=formatted.get('title'),
                        summary=interactive_questions.summarize_question_answers(
                            formatted, action, answers, note))

        followup = await asyncio.to_thread(runner.followup_question_for_thread, thread)
        if not followup or str(followup.get('id')) != question_id:
            raise HTTPException(409, '该提问已过期或已处理')
        try:
            cleaned_answers, cleaned_note = interactive_questions.validate_question_submission(
                followup, action, answers, note)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        if action in ('skip', 'decline', 'cancel'):
            _record_followup_question_resolution(thread_id, followup, action, cleaned_answers, cleaned_note)
            runner.dismiss_followup_question(thread_id, followup['message_id'])
            message_id = followup['message_id']
            runner._broadcast(thread_id, dict(
                type='turn_question', thread_id=thread_id, message_id=message_id,
                awaiting_input=False, pending_question=None, event=action))
            fresh = _thread_payload(thread)
            _broadcast_thread_state(fresh, thread_id=thread_id)
            return dict(ok=True, mode='followup', action=action, summary='已跳过提问')

        answer_text = interactive_questions.format_followup_answer_text(
            followup, cleaned_answers, cleaned_note)
        workspace_dir = _authorize_workspace(thread.get('workspace_dir'))
        try:
            await runner.start_turn(
                **_subagent_options({}, thread),
                thread_id=thread_id,
                user_text=answer_text,
                engine=str(thread.get('preferred_engine') or 'agy'),
                model=str(thread.get('preferred_model') or ''),
                effort=str(thread.get('preferred_effort') or ''),
                exit_choice=str(thread.get('preferred_exit') or 'auto'),
                permission_mode=str(thread.get('permission_mode') or 'auto'),
                workspace_dir=workspace_dir,
            )
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(400 if isinstance(exc, ValueError) else 409, str(exc)) from exc
        _record_followup_question_resolution(thread_id, followup, action, cleaned_answers, cleaned_note)
        runner.dismiss_followup_question(thread_id, followup['message_id'])
        return dict(ok=True, mode='followup', action='submit',
                    summary=interactive_questions.summarize_question_answers(
                        followup, 'submit', cleaned_answers, cleaned_note),
                    answer_text=answer_text, started=True)

    @app.get('/api/threads/{thread_id}/messages/{mid}/instructions/{key}')
    async def instruction_receipt(thread_id: str, mid: int, key: str):
        return dict(instruction=db.instruction_receipt(thread_id, mid, key))

    @app.delete('/api/threads/{thread_id}/queue/{queue_id}')
    async def remove_queued(thread_id: str, queue_id: str):
        thread = require_thread(thread_id)
        removed = runner.remove_queued_turn(thread_id, queue_id, cleanup_files=True)
        if removed is None:
            raise HTTPException(404, '排队消息不存在')
        return dict(ok=True, removed=removed, queued_turns=runner.list_queued_turns(thread_id), thread=_enrich_thread(runner, thread))

    @app.delete('/api/threads/{thread_id}/queue')
    async def clear_queued(thread_id: str):
        thread = require_thread(thread_id)
        cleared = runner.clear_queued_turns(thread_id, cleanup_files=True)
        return dict(ok=True, cleared=cleared, queued_turns=[], thread=_enrich_thread(runner, thread))

    @app.post('/api/threads/{thread_id}/queue/{queue_id}/promote')
    async def promote_queued(thread_id: str, queue_id: str, body: dict | None = None):
        require_thread(thread_id)
        try:
            return await runner.promote_queued_turn(thread_id, queue_id, mode='start')
        except KeyError as exc:
            raise HTTPException(404, exc.args[0]) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.get('/api/threads/{thread_id}/uploads/{rel_path:path}')
    async def preview(thread_id: str, rel_path: str, w: int | None = Query(None)):
        thread = db.get_thread(thread_id)
        if not thread:
            raise HTTPException(404, '会话不存在')
        path = upload_path(Path(thread['workspace_dir']), rel_path)
        # 预览/下载即视为最近使用，刷新上传目录活跃时间以免被 7 天 TTL 或 LRU 误删。
        try:
            await asyncio.to_thread(touch_attachment_path, Path(thread['workspace_dir']), rel_path)
        except Exception:
            pass
        # 图片可按需转码为 WebP 缩略图；其余文件保持原样返回
        if w is not None and path.suffix.lower() in local_media.IMAGE_EXT_MIME:
            serve_path, serve_mime, extra_headers = await asyncio.to_thread(
                local_media.maybe_make_thumbnail, path, None, w,
            )
            return FileResponse(serve_path, media_type=serve_mime, headers={
                'Cache-Control': 'private, max-age=86400',
                'Content-Security-Policy': "sandbox; default-src 'none'",
                'X-Content-Type-Options': 'nosniff',
                'Accept-Ranges': 'bytes',
                **extra_headers,
            })
        video_mime_types = {
            '.3g2': 'video/3gpp2',
            '.3gp': 'video/3gpp',
            '.avi': 'video/x-msvideo',
            '.flv': 'video/x-flv',
            '.m4v': 'video/mp4',
            '.mkv': 'video/x-matroska',
            '.mov': 'video/quicktime',
            '.mp4': 'video/mp4',
            '.mpeg': 'video/mpeg',
            '.mpg': 'video/mpeg',
            '.ogv': 'video/ogg',
            '.ts': 'video/mp2t',
            '.webm': 'video/webm',
            '.wmv': 'video/x-ms-wmv',
        }
        # 显式补齐系统 mimetypes 可能未注册的视频类型，确保 <video> 可直接播放。
        media_type = video_mime_types.get(path.suffix.lower())
        if media_type is None:
            media_type = mimetypes.guess_type(path.name)[0]
        return FileResponse(
            path,
            media_type=media_type,
            headers={
                'Cache-Control': 'private, max-age=86400',
                'Content-Security-Policy': "sandbox; default-src 'none'",
                'X-Content-Type-Options': 'nosniff',
                'Accept-Ranges': 'bytes',
            },
        )

    @app.post('/api/threads/{thread_id}/messages/{msg_id}/regenerate')
    @app.post('/api/threads/{thread_id}/messages/{msg_id}/edit')
    async def replay_message(thread_id: str, msg_id: int, request: Request):
        body = await read_attachment_request(request)
        try:
            return await _replay_message_with_upload_cleanup(thread_id, msg_id, request, body)
        finally:
            # 编辑重发使用 multipart 时，同样覆盖所有提前返回与异常路径。
            cleanup_staged_uploads(body)

    async def _replay_message_with_upload_cleanup(
        thread_id: str, msg_id: int, request: Request, body: dict[str, Any],
    ):
        editing = request.url.path.endswith('/edit')
        restore_requested = body.get('restore_workspace', False)
        if type(restore_requested) is not bool or (restore_requested and not editing):
            raise HTTPException(400, 'restore_workspace 仅支持在编辑时传入布尔值')
        thread = db.get_thread(thread_id)
        history = db.list_messages(thread_id)
        target = next((msg for msg in history if msg['id'] == msg_id), None)
        if not thread or not target:
            raise HTTPException(404, '消息不存在')
        user = next((msg for msg in reversed(history) if msg['id'] <= msg_id and msg['role'] == 'user'), None)
        if not user or (editing and user != target):
            raise HTTPException(400, '目标不是用户消息')
        text = body.get('content', '') if editing else user['content']
        if not isinstance(text, str):
            raise HTTPException(400, '消息内容必须为字符串')
        orig_attachments = user.get('attachments') or []
        staged_uploads = body.get('_staged_uploads')
        # 兼容旧客户端的 new_attachments，同时接受统一字段 attachments 和纯 staged 上传。
        new_items = body.get('new_attachments')
        if new_items is None:
            new_items = body.get('attachments') or []
        attachments_edited = editing and (
            'keep_attachments' in body
            or 'new_attachments' in body
            or 'attachments' in body
            or staged_uploads is not None
        )
        kept_items = []
        existing_bytes = 0
        if attachments_edited:
            keep_paths = body.get('keep_attachments', [])
            if (not isinstance(keep_paths, list)
                    or not all(isinstance(path, str) for path in keep_paths)):
                raise HTTPException(400, 'keep_attachments 必须为字符串列表')
            if (not isinstance(new_items, list)
                    or not all(isinstance(item, dict) for item in new_items)):
                raise HTTPException(400, 'new_attachments 必须为附件对象列表')
            if (not isinstance(orig_attachments, list)
                    or any(not isinstance(item, dict) or not isinstance(item.get('rel_path'), str)
                           for item in orig_attachments)):
                raise HTTPException(400, '原消息附件格式无效')
            # 仅从原消息附件建立索引，禁止客户端通过任意路径引用工作区文件。
            originals = {item['rel_path']: item for item in orig_attachments}
            kept_items = []
            seen_paths = set()
            for rel_path in keep_paths:
                if rel_path not in originals:
                    raise HTTPException(400, '只能保留原消息中的附件')
                if rel_path not in seen_paths:
                    kept_items.append(originals[rel_path])
                    seen_paths.add(rel_path)
            if len(kept_items) + len(new_items) > 8:
                raise HTTPException(400, '每条消息最多支持 8 个附件')
        final_attachments = orig_attachments
        run_options = _subagent_options(body, thread)
        engine = str(body.get('engine') or target['engine'] or thread['preferred_engine']).strip()
        _validate_main_engine(engine)
        # 历史脏目录必须在停止运行、截断消息或恢复工作区之前被拒绝。
        workspace_dir = _authorize_workspace(thread.get('workspace_dir'))
        if not attachments_edited:
            # 旧客户端编辑与重新生成也必须先确认旧附件真实存在，失败时不得截断历史。
            try:
                final_attachments = attachments.validate_existing_attachments(
                    workspace_dir, orig_attachments, touch=True)
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
        else:
            try:
                kept_validated = attachments.validate_existing_attachments(
                    workspace_dir, kept_items, touch=True)
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
            # 只统计已通过路径与存在性校验的保留附件，避免客户端伪造 size 绕过总上限。
            for item in kept_validated:
                try:
                    existing_bytes += upload_path(Path(workspace_dir), item['rel_path']).stat().st_size
                except (OSError, HTTPException) as exc:
                    raise HTTPException(400, '原附件文件已不存在或路径无效，请移除后再重发') from exc
            final_attachments = kept_validated
        run_options = _subagent_options(body, thread)
        mode = run_options.get('account_mode')
        account = run_options.get('account', '')
        if not mode and engine == thread['preferred_engine']:
            mode, account = thread.get('preferred_account_mode'), thread.get('preferred_account', '')
        try:
            gb.resolve_main_account(db, engine, body.get('model', target['model']), mode, account)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        if runner.is_running(thread_id):
            suppressed = getattr(runner, '_suppress_auto_dequeue', set())
            if thread_id in suppressed:
                raise HTTPException(409, '会话正在切换轮次')
            suppressed.add(thread_id)
            try:
                await runner.stop_and_wait(thread_id)
            finally:
                suppressed.discard(thread_id)
        if runner.is_running(thread_id):
            raise HTTPException(409, '会话正在运行')
        from .workspace_checkpoint import result
        restoration = db.restore_workspace(thread_id, user['id']) if restore_requested else result()
        cutoff_id = user['id'] if editing else user['id'] + 1
        running_runs = []
        try:
            list_running = getattr(db, 'list_running_subagent_runs_from_message', None)
            if callable(list_running):
                running_runs = list_running(thread_id, cutoff_id) or []
            else:
                list_runs = getattr(db, 'list_subagent_runs_for_thread', None)
                if callable(list_runs):
                    candidates = list_runs(thread_id) or []
                else:
                    list_messages = getattr(db, 'list_messages', None)
                    candidates = [] if not callable(list_messages) else [
                        run for message in (list_messages(thread_id) or [])
                        for run in (message.get('subagent_runs') or [])
                    ]
                for run in candidates:
                    try:
                        affected = int(run.get('message_id') or 0) >= cutoff_id
                    except (TypeError, ValueError):
                        affected = False
                    if affected and run.get('status') == 'running':
                        running_runs.append(run)
        except Exception:
            # 查询失败不能阻断原有的重生成或编辑流程。
            running_runs = []
        if running_runs:
            try:
                await _terminate_subagents_for_runs(
                    running_runs, reason='原回复已重新生成或编辑截断，后台子任务已终止', grace_seconds=2.0)
            except Exception:
                pass
        saved_folder = None
        turn_started = False
        protected_dirs = []
        try:
            if new_items or staged_uploads:
                # 新附件同样在截断前完成落盘；任一校验失败均不会影响原历史。
                if existing_bytes > attachments.LIMIT:
                    raise HTTPException(413, f'每条消息的附件合计不能超过 {attachments.LIMIT // (1024 * 1024)} MiB')
                try:
                    saved_folder, saved_new = await asyncio.to_thread(
                        save_attachments,
                        Path(workspace_dir),
                        new_items,
                        staged_uploads=staged_uploads,
                        existing_bytes=existing_bytes,
                    )
                except HTTPException:
                    raise
                except ValueError as exc:
                    raise HTTPException(400, str(exc)) from exc
                final_attachments = kept_validated + saved_new
                # save_attachments 负责新附件落盘前的限额校验；此处再核对合并结果，
                # 防止保留旧附件与新附件组合后突破条数或 200 MiB 总字节限制。
                if len(final_attachments) > 8:
                    raise HTTPException(400, '每条消息最多支持 8 个附件')
                combined_bytes = existing_bytes + sum(
                    int(item.get('size') or 0) for item in saved_new
                )
                if combined_bytes > attachments.LIMIT:
                    raise HTTPException(413, f'每条消息的附件合计不能超过 {attachments.LIMIT // (1024 * 1024)} MiB')
            if not text.strip() and final_attachments:
                text = '请查看附件。'
            if not text.strip():
                raise HTTPException(400, '消息不能为空')
            # 租约覆盖截断到启动完成的窗口，避免回收线程在新附件落库前删除目录。
            upload_root = Path(workspace_dir) / '.tailai_uploads'
            for item in final_attachments:
                folder = upload_root / item['rel_path'].split('/', 1)[0]
                if str(folder) not in protected_dirs:
                    protected_dirs.append(str(folder))
            attachments.acquire_upload_dirs(protected_dirs)
            db.truncate_messages(thread_id, cutoff_id)
            started = await runner.start_turn(thread_id, text, engine, model=body.get('model', target['model']),
                                           effort=body.get('effort', target['effort']), exit_choice=thread['preferred_exit'],
                                           permission_mode=_permission_mode(body.get('permission_mode', thread['permission_mode'])),
                                           **run_options, attachments=final_attachments,
                                           workspace_dir=workspace_dir,
                                           reuse_user=None if editing else user)
            turn_started = True
            if isinstance(started.get('thread'), dict):
                started['thread'] = _thread_payload(started['thread'])
            return {**started, **restoration} if editing else started
        finally:
            attachments.release_upload_dirs(protected_dirs)
            if saved_folder is not None and not turn_started:
                shutil.rmtree(saved_folder, ignore_errors=True)

    @app.post('/api/threads/{thread_id}/bypass-lock')
    async def api_bypass_turn_lock(thread_id: str) -> dict[str, Any]:
        require_thread(thread_id)
        return runner.bypass_turn_lock(thread_id)

    prewarm_inflight: set[str] = set()

    @app.post("/api/threads/{thread_id}/prewarm")
    async def api_prewarm_thread(thread_id: str, request: Request) -> dict[str, Any]:
        """S1/S3：按会话现有配置预热常驻连接，只接受路径 thread_id。"""
        body = await _optional_json(request)
        if isinstance(body, dict) and any(
                key in body for key in ('binary', 'args', 'env', 'workspace', 'workspace_dir')):
            raise HTTPException(400, '预启动接口只接受会话标识，不接受启动参数')
        if is_pool_draining():
            return JSONResponse({"ok": False, "reason": "draining"}, status_code=503)
        thread = await asyncio.to_thread(db.get_thread, thread_id)
        if not thread:
            raise HTTPException(404, '会话不存在')
        if thread_id in prewarm_inflight:
            return {"ok": True, "prewarmed": False, "reason": "already_prewarming"}
        engine = str(thread.get('preferred_engine') or '').strip()
        model = str(thread.get('preferred_model') or '').strip()
        effort = str(thread.get('preferred_effort') or '').strip()
        exit_choice = str(thread.get('preferred_exit') or 'auto').strip()
        permission_mode = _permission_mode(thread.get('permission_mode'))
        workspace_dir = _authorize_workspace(
            thread.get('workspace_dir') or DEFAULT_WORKSPACES[0]['path'])
        account_mode = str(thread.get('preferred_account_mode') or '').strip()
        requested_account = str(thread.get('preferred_account') or '').strip()
        try:
            chosen_account = gb.resolve_main_account(db, engine, model, account_mode, requested_account)
        except ValueError:
            return {"ok": True, "prewarmed": False, "reason": "account_invalid"}
        prewarm = getattr(runner, 'prewarm_thread', None)
        if not callable(prewarm):
            return {"ok": True, "prewarmed": False, "reason": "unsupported_engine"}
        prewarm_inflight.add(thread_id)
        try:
            return await prewarm(
                thread_id, workspace_dir=workspace_dir, engine=engine, model=model, effort=effort,
                exit_choice=exit_choice, permission_mode=permission_mode,
                chosen_account=chosen_account)
        finally:
            prewarm_inflight.discard(thread_id)

    @app.post("/api/threads/{thread_id}/stop")
    async def api_stop_turn(thread_id: str, body: dict | None = None) -> dict[str, Any]:
        if body and body.get('turn_id') is not None and runner.enrich_thread_state({'id': thread_id})['active_turn_id'] != body['turn_id']:
            raise HTTPException(409, '目标轮次已结束；没有停止其他轮次')
        stopped = await runner.stop_turn(thread_id)
        return {"ok": True, "stopped": stopped}

    async def _authorize_socket(websocket):
        peer_ip = websocket.client.host if websocket.client else ""
        peer_ip, xff, xri = _extract_client_ip(websocket.headers, peer_ip)
        lan_pair_bypass = _lan_pair_network_bypass(websocket)
        if (not _is_allowed_ws_origin(websocket)
                or (not is_network_access_allowed(peer_ip, xff, xri) and not lan_pair_bypass)
                or not _is_unlocked(websocket)):
            await websocket.close(code=4403)
            return False

        return True

    async def _stream_queue(websocket, q):
        async def _recv_loop() -> None:
            while True:
                msg = await websocket.receive_text()
                if msg == "ping":
                    await websocket.send_json({"type": "pong"})

        async def _send_loop() -> None:
            while True:
                ev = await q.get()
                if hasattr(ev, 'text'):
                    await websocket.send_text(ev.text)
                else:
                    await websocket.send_json(ev)

        await _await_first_and_cleanup(
            [asyncio.create_task(_recv_loop()), asyncio.create_task(_send_loop())]
        )

    @app.websocket('/ws/events')
    async def ws_events(websocket: WebSocket):
        if not await _authorize_socket(websocket):
            return
        await websocket.accept()
        record = _register_browser_ws(websocket)
        watch_task = asyncio.create_task(_watch_browser_ws_auth(record))
        q = runner.subscribe_global()
        try:
            threads, windows, version = await asyncio.to_thread(threads_snapshot)
            known_version = websocket.query_params.get('known_version', '').strip()
            snapshot = dict(unchanged=True) if known_version == version else dict(context_windows=windows, threads=threads)
            await websocket.send_json(dict(type='events_snapshot', version=version, **snapshot))
            await _stream_queue(websocket, q)
        except WebSocketDisconnect:
            pass
        finally:
            watch_task.cancel()
            _unregister_browser_ws(record)
            runner.unsubscribe_global(q)

    def _build_turn_heartbeat(thread_id: str) -> dict[str, Any]:
        with closing(db._reader()) as conn:
            row = conn.execute(
                "SELECT id FROM messages WHERE thread_id=? AND role='assistant' "
                "AND status='streaming' ORDER BY id DESC LIMIT 1", (thread_id,)
            ).fetchone()
        server_ts = time.time()
        heartbeat: dict[str, Any] = dict(type='turn_heartbeat', thread_id=thread_id, server_ts=server_ts)
        if row:
            msg_id = row['id']
            runs = db.list_subagent_runs_for_message(thread_id, msg_id)
            # 长工具没有中间事件时也推进秒表，但不修改已落库的耗时。
            for run in runs:
                if run['status'] in ('running', 'queued') and run.get('created_at'):
                    run['duration_ms'] = max(run['duration_ms'], int((server_ts - run['created_at']) * 1000))
            runs = [_slim_subagent_run(run, db) for run in runs]
            heartbeat.update(message_id=msg_id, subagent_runs=runs)
        return heartbeat

    @app.websocket("/ws/threads/{thread_id}")
    async def ws_thread_stream(websocket: WebSocket, thread_id: str) -> None:
        if not await _authorize_socket(websocket):
            return
        await websocket.accept()
        record = _register_browser_ws(websocket)
        watch_task = asyncio.create_task(_watch_browser_ws_auth(record))
        q = runner.subscribe(thread_id)
        try:
            params = websocket.query_params
            page_i = int(params.get('page', 0))
            before_i = int(params['before']) if params.get('before') else None
            is_slim = params.get('slim') == '1'
            live_stamp = params.get('live_stamp', '').strip()
            if live_stamp:
                live_rev = await asyncio.to_thread(detail_stamp, False, thread_id)
                inputs, status = await cloud_compaction(thread_id, live_rev[0])
            else:
                inputs, status = None, None
            if inputs and live_stamp == await live_detail_stamp(thread_id, page_i, before_i, is_slim, status):
                await websocket.send_json(dict(type='snapshot', unchanged=True, live_stamp=live_stamp))
            else:
                detail = await cached_detail('thread', thread_id, page_i, before_i, is_slim, params.get('known_version'))
                if not detail:
                    await websocket.close(code=4404)
                    return
                await websocket.send_json(dict(type='snapshot', **detail))

            async def receive_thread() -> None:
                while True:
                    if await websocket.receive_text() == 'ping':
                        await websocket.send_json({'type': 'pong'})

            async def send_thread() -> None:
                last_sent = time.monotonic()
                foreign_since = None
                last_checked_lease_rev = None
                cached_foreign_slot: str | None = None
                last_hb_sig: str | None = None
                while True:
                    is_running = runner.is_running(thread_id)
                    timeout = 1.5
                    if is_running:
                        timeout = min(timeout, max(.01, last_sent + 2.0 - time.monotonic()))
                    try:
                        ev = await asyncio.wait_for(q.get(), timeout=timeout)
                    except TimeoutError:
                        is_draining = getattr(getattr(app.state, 'drain', None), 'draining', False)
                        is_running = runner.is_running(thread_id)
                        now = time.monotonic()
                        # 空闲且非排空时，仅在 lease_revision 变化后才检查跨槽租约，避免每 1.5s 重复查库。
                        cur_lease_rev = ((await asyncio.to_thread(db.lease_revision))
                                         if hasattr(db, 'lease_revision') else None)
                        if is_running:
                            slot = None
                        elif (not is_draining and cached_foreign_slot is None
                              and cur_lease_rev is not None and cur_lease_rev == last_checked_lease_rev):
                            slot = None
                        else:
                            slot = await asyncio.to_thread(_foreign_active_slot, db, runner, thread_id)
                            cached_foreign_slot = slot
                            last_checked_lease_rev = cur_lease_rev
                        if slot:
                            if foreign_since is None:
                                foreign_since = now
                            # 非排空槽先等路由器刷新归属，防止重连落回本槽。
                            if is_draining or now - foreign_since >= 1.2:
                                await websocket.send_json(dict(type='slot_redirect', thread_id=thread_id, slot=slot))
                                await websocket.close(code=4012, reason='slot_redirect')
                                return
                        else:
                            foreign_since = None
                        if is_running and now - last_sent >= 2.0:
                            heartbeat = await asyncio.to_thread(_build_turn_heartbeat, thread_id)
                            heartbeat, last_hb_sig = _heartbeat_with_dedup(heartbeat, last_hb_sig)
                            await websocket.send_json(heartbeat)
                            last_sent = time.monotonic()
                    else:
                        if hasattr(ev, 'text'):
                            await websocket.send_text(ev.text)
                        else:
                            await websocket.send_json(ev)
                        last_sent = time.monotonic()
                        foreign_since = None

            await _await_first_and_cleanup([asyncio.create_task(receive_thread()), asyncio.create_task(send_thread())])
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            watch_task.cancel()
            _unregister_browser_ws(record)
            runner.unsubscribe(thread_id, q)


    # --- Local PC Session Sync (Mode A) & On-Demand Bridge (Mode B) ---
    @app.post("/api/pc/agent/sync")
    async def api_pc_agent_sync(request: Request) -> dict[str, Any]:
        peer_ip, xff, xri = _extract_client_ip(request.headers, request.client.host if request.client else "")
        eff_ip = _effective_tailnet_ip(peer_ip, xff, xri)
        body = await request.json()
        bound_host_id = str(getattr(request.state, "pc_agent_host_id", "") or "").strip()
        body_host_id = str(body.get("host_id") or "").strip()
        if bound_host_id and body_host_id and bound_host_id != body_host_id:
            raise HTTPException(status_code=403, detail="PC token is bound to another host")
        if eff_ip in ("127.0.0.1", "::1") and str(body.get("tailscale_ip") or "").startswith("100."):
            eff_ip = str(body.get("tailscale_ip"))
        return bridge_mgr.upsert_synced_sessions(
            host_id=bound_host_id or body_host_id,
            host_label=str(body.get("host_label") or ""),
            tailscale_ip=eff_ip,
            sessions=body.get("sessions") if isinstance(body.get("sessions"), list) else [],
            mode=str(body.get("mode") or "A"),
            mode_b_expires_at=float(body.get("mode_b_expires_at") or 0.0),
            capabilities=body.get("capabilities") if isinstance(body.get("capabilities"), dict) else None,
        )

    @app.post("/api/pc/agent/heartbeat")
    async def api_pc_agent_heartbeat(request: Request) -> dict[str, Any]:
        peer_ip, xff, xri = _extract_client_ip(request.headers, request.client.host if request.client else "")
        eff_ip = _effective_tailnet_ip(peer_ip, xff, xri)
        body = await request.json()
        bound_host_id = str(getattr(request.state, "pc_agent_host_id", "") or "").strip()
        body_host_id = str(body.get("host_id") or "").strip()
        if bound_host_id and body_host_id and bound_host_id != body_host_id:
            raise HTTPException(status_code=403, detail="PC token is bound to another host")
        if eff_ip in ("127.0.0.1", "::1") and str(body.get("tailscale_ip") or "").startswith("100."):
            eff_ip = str(body.get("tailscale_ip"))
        host = bridge_mgr.record_heartbeat(
            host_id=bound_host_id or body_host_id,
            host_label=str(body.get("host_label") or ""),
            tailscale_ip=eff_ip,
            mode=str(body.get("mode") or "A"),
            mode_b_expires_at=float(body.get("mode_b_expires_at") or 0.0),
            capabilities=body.get("capabilities") if isinstance(body.get("capabilities"), dict) else None,
        )
        return {"ok": True, "host": host}

    @app.get("/api/pc/sessions")
    async def api_list_pc_sessions(limit: int = 100, engine: str = "", host_id: str = "", q: str = "") -> dict[str, Any]:
        def _load_pc_sessions() -> dict[str, Any]:
            return {
                "hosts": bridge_mgr.list_hosts(),
                "sessions": bridge_mgr.list_sessions(limit=limit, engine=engine, host_id=host_id, query=q),
            }
        return await asyncio.to_thread(_load_pc_sessions)

    @app.get("/api/pc/sessions/{session_id}")
    async def api_get_pc_session(session_id: str, known_version: str = '', page: int = 0, before: int | None = None, slim: str = '') -> dict[str, Any]:
        detail = await cached_detail('pc', session_id, page, before, slim == '1', known_version)
        if not detail:
            raise HTTPException(status_code=404, detail="本机会话不存在")
        return detail

    @app.get('/api/pc/sessions/{session_id}/cli-diagnostics')
    async def api_pc_cli_diagnostics(session_id: str, anomaly: str = ''):
        if not bridge_mgr.get_session_detail(session_id):
            raise HTTPException(404, '本机会话不存在')
        result = cli_powertools.inspect_cli_session_diagnostics(db, pc_session_id=session_id)
        if anomaly:
            result['matching_steps'] = [step for step in result.get('steps', []) if anomaly in step.get('anomalies', [])]
        return result

    @app.get('/api/pc/sessions/{session_id}/messages/{message_id}/trace')
    async def api_pc_trace(session_id: str, message_id: int):
        trace = await asyncio.to_thread(bridge_mgr.message_trace, session_id, message_id)
        if trace is None:
            raise HTTPException(404, '消息不存在')
        return dict(ok=True, **trace)

    @app.delete("/api/pc/sessions/{session_id}")
    async def api_delete_pc_session(session_id: str) -> dict[str, Any]:
        return {"ok": bridge_mgr.delete_session(session_id)}

    @app.post("/api/pc/sessions/{session_id}/handoff")
    async def api_pc_session_handoff(session_id: str, request: Request) -> dict[str, Any]:
        # 接力请求可能携带手动选择的附件，统一走新版附件读取与保存器。
        body = await read_attachment_request(request)
        try:
            return await _pc_session_handoff_with_upload_cleanup(session_id, request, body)
        finally:
            cleanup_staged_uploads(body)

    async def _pc_session_handoff_with_upload_cleanup(
        session_id: str, request: Request, body: dict[str, Any],
    ) -> dict[str, Any]:
        raw_attachments = body.get('attachments')
        staged_uploads = body.get('_staged_uploads')
        has_attachments = bool(raw_attachments or staged_uploads)
        if raw_attachments is not None and not isinstance(raw_attachments, list):
            raise HTTPException(400, '附件格式错误')
        allow_start = True
        if 'start_turn' in body:
            if not isinstance(body['start_turn'], bool):
                raise HTTPException(400, 'start_turn 应为布尔值')
            allow_start = body['start_turn']
        if has_attachments and not allow_start:
            raise HTTPException(400, '显式禁止启动轮次时不能携带附件')
        with closing(db._reader()) as conn:
            source = conn.execute('SELECT engine,model FROM pc_sessions WHERE id=?', (session_id,)).fetchone()
        if source is None:
            raise HTTPException(404, '本机会话不存在')
        engine = str(body.get('engine') or source['engine'] or 'agy').strip()
        model = str(body.get('model', source['model'] if engine == source['engine'] else '') or '').strip()
        _validate_main_engine(engine)
        # PC 接力最终创建的是云端会话，必须按云端默认/显式目录授权，且早于接管、写消息与启动。
        target_ws = str(body.get('workspace_dir') or DEFAULT_WORKSPACES[0]['path']).strip()
        if target_ws.startswith(("C:", "c:", "D:", "d:", "E:", "e:", "\\\\")) or not target_ws.startswith('/'):
            target_ws = DEFAULT_WORKSPACES[0]['path']
        target_ws = _authorize_workspace(target_ws)
        policy = _choice_patch(body, sending=True)
        try:
            account = gb.resolve_main_account(db, engine, model, policy.get('preferred_account_mode'),
                                              policy.get('preferred_account', ''))
            gb.validate_main_effort(db, engine, model, body.get('effort'), account)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        saved_folder = None
        saved_attachments: list[dict] = []
        if has_attachments:
            saved_folder, saved_attachments = await asyncio.to_thread(
                save_attachments,
                Path(target_ws),
                raw_attachments or [],
                staged_uploads=staged_uploads,
            )

        def cleanup_saved_folder() -> None:
            """仅在目标工作区 .tailai_uploads 内安全删除本次新建上传目录。"""
            nonlocal saved_folder
            if saved_folder is None:
                return
            try:
                root = Path(target_ws).resolve() / '.tailai_uploads'
                folder_path = Path(saved_folder)
                if (not folder_path.is_symlink() and folder_path.parent.resolve() == root.resolve()
                        and re.fullmatch(r'tailai-files-[A-Za-z0-9_-]+', folder_path.name)):
                    shutil.rmtree(folder_path, ignore_errors=True)
            except Exception:
                pass
            finally:
                saved_folder = None

        try:
            text = str(body.get('text') or '').strip()
            if has_attachments and not text:
                # 无文本但带附件时补默认用户提示词，确保创建承载附件的用户消息并启动轮次。
                text = DEFAULT_HANDOFF_ATTACHMENT_TEXT
            resume_pending = bool(body.get('resume_pending'))
            takeover_running = bool(body.get('takeover_running'))
            # 若本机正在跑，先在数据库锁外尽力停止并落盘最新缓冲，避免持锁跨 await
            takeover = await bridge_mgr.takeover_running_session(session_id) if takeover_running else None
            # 数据库锁不得跨 await 持有：handoff 内部自行管理各次写事务，避免阻塞心跳与状态读。
            imported = await bridge_mgr.handoff_to_cloud_thread(
                session_id=session_id,
                user_text=text,
                engine=engine, model=model,
                effort=str(body.get('effort') or ''),
                exit_id=str(body.get('exit_id') or 'auto'),
                permission_mode=_permission_mode(body.get('permission_mode')),
                workspace_dir=target_ws,
                resume_pending=resume_pending,
                takeover_info=takeover,
                start_turn=False,
            )
            if policy:
                imported['thread'] = db.update_thread(imported['thread']['id'], touch_updated_at=False, **policy)
            resume_plan = imported.pop('_resume_plan', None)
            thread = imported['thread']
            if text and allow_start:
                start_kwargs: dict[str, Any] = {}
                if saved_attachments:
                    start_kwargs['attachments'] = saved_attachments
                imported['started'] = await runner.start_turn(thread['id'], text, thread['preferred_engine'],
                    model=thread['preferred_model'], effort=thread['preferred_effort'], exit_choice=thread['preferred_exit'],
                    **_subagent_options(body, thread), permission_mode=thread['permission_mode'], workspace_dir=thread['workspace_dir'],
                    **start_kwargs)
                imported['messages'] = db.list_messages(thread['id'])
                imported['thread'] = db.get_thread(thread['id'])
            elif resume_plan and allow_start:
                reuse_user = resume_plan.get('user_msg') if resume_plan.get('mode') == 'reuse_user' else None
                start_kwargs = {}
                if saved_attachments:
                    start_kwargs['attachments'] = saved_attachments
                imported['started'] = await runner.start_turn(
                    thread['id'],
                    resume_plan['text'],
                    thread['preferred_engine'],
                    model=thread['preferred_model'],
                    effort=thread['preferred_effort'],
                    exit_choice=thread['preferred_exit'],
                    **_subagent_options(body, thread),
                    permission_mode=thread['permission_mode'],
                    workspace_dir=thread['workspace_dir'],
                    reuse_user=reuse_user,
                    **start_kwargs,
                )
                imported['messages'] = db.list_messages(thread['id'])
                imported['thread'] = db.get_thread(thread['id'])
            _enrich_thread(runner, imported['thread'])
            if saved_attachments:
                imported['attachments'] = saved_attachments
            return imported
        except HTTPException:
            cleanup_saved_folder()
            raise
        except ValueError as ve:
            cleanup_saved_folder()
            raise HTTPException(status_code=404, detail=str(ve)) from ve
        except RuntimeError as exc:
            cleanup_saved_folder()
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except Exception:
            cleanup_saved_folder()
            raise

    @app.post("/api/pc/sync-now")
    async def api_pc_sync_now(request: Request) -> dict[str, Any]:
        body: dict[str, Any] = {}
        try:
            raw_b = await request.body()
            if raw_b:
                body = json.loads(raw_b.decode("utf-8", errors="replace"))
        except Exception:
            body = {}
        host_id = str(body.get("host_id") or "").strip()
        return await bridge_mgr.trigger_sync_now(host_id=host_id)

    @app.post("/api/pc/unlock-b")
    async def api_pc_unlock_b(request: Request) -> dict[str, Any]:
        body = await request.json()
        host_id = str(body.get("host_id") or "").strip()
        pin = str(body.get("pin") or "")
        ttl = int(body.get("ttl_minutes") or 60)
        if not host_id:
            hosts = bridge_mgr.list_hosts()
            if not hosts:
                raise HTTPException(status_code=404, detail="尚未检测到已绑定的本机节点")
            host_id = hosts[0]["host_id"]
        try:
            return await bridge_mgr.unlock_mode_b(host_id=host_id, pin=pin, ttl_minutes=ttl)
        except PermissionError as pe:
            await asyncio.sleep(0.35)
            raise HTTPException(status_code=403, detail=str(pe)) from pe
        except RuntimeError as re_err:
            raise HTTPException(status_code=409, detail=str(re_err)) from re_err

    @app.post("/api/pc/lock-a")
    async def api_pc_lock_a(request: Request) -> dict[str, Any]:
        body = await request.json()
        host_id = str(body.get("host_id") or "").strip()
        if not host_id:
            hosts = bridge_mgr.list_hosts()
            if hosts:
                host_id = hosts[0]["host_id"]
        if not host_id:
            return {"ok": True}
        return await bridge_mgr.lock_mode_a(host_id=host_id)

    @app.post("/api/pc/sessions/{session_id}/exec")
    async def api_pc_session_exec(session_id: str, request: Request) -> dict[str, Any]:
        body = await request.json()
        text = str(body.get("text") or "").strip()
        if not text:
            raise HTTPException(status_code=400, detail="消息内容不能为空")
        # 真机路径属于远端文件系统：在 RPC 前执行独立词授权，不能套用 Hub 路径解析。
        detail = await asyncio.to_thread(bridge_mgr.get_session_detail, session_id)
        if not detail:
            raise HTTPException(status_code=404, detail='本机会话不存在')
        remote_ws = _authorize_remote_workspace(
            body.get('workspace_dir') or detail['session'].get('workspace_dir') or '')
        try:
            return await bridge_mgr.send_pc_turn(
                mode=body.get('mode') or 'start', session_id=session_id,
                user_text=text,
                engine=str(body.get("engine") or ""),
                model=str(body.get("model") or ""),
                effort=str(body.get("effort") or ""),
                permission_mode='plan' if _permission_mode(body.get("permission_mode")) == 'plan' else 'auto',
                workspace_dir=remote_ws,
            )
        except ValueError as ve:
            raise HTTPException(status_code=404, detail=str(ve)) from ve
        except PermissionError as pe:
            raise HTTPException(status_code=403, detail=str(pe)) from pe
        except RuntimeError as re_err:
            raise HTTPException(status_code=409, detail=str(re_err)) from re_err

    @app.delete('/api/pc/sessions/{sid}/queue')
    @app.delete('/api/pc/sessions/{sid}/queue/{key}')
    async def remove_pc_queue(sid: str, key: str | None = None):
        try:
            return bridge_mgr.remove_pc_item(sid, key)
        except ValueError as exc:
            raise HTTPException(404, str(exc)) from exc

    @app.post('/api/pc/sessions/{sid}/queue/{key}/promote')
    async def promote_pc_queue(sid: str, key: str):
        try:
            return await bridge_mgr.start_pc_item(sid, key)
        except (ValueError, RuntimeError, PermissionError) as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.post("/api/pc/sessions/{session_id}/stop")
    async def api_pc_session_stop(session_id: str, body: dict | None = None) -> dict[str, Any]:
        if body and body.get('turn_id') is not None and bridge_mgr.queue_state(session_id)['active_turn_id'] != body['turn_id']:
            raise HTTPException(409, '目标本机轮次已结束')
        try:
            return await bridge_mgr.stop_pc_exec_turn(session_id=session_id)
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.websocket("/ws/pc-agent")
    async def ws_pc_agent_endpoint(websocket: WebSocket) -> None:
        if (websocket.headers.get("origin") or "").strip():
            await websocket.close(code=4403)
            return
        peer_ip = websocket.client.host if websocket.client else ""
        peer_ip, xff, xri = _extract_client_ip(websocket.headers, peer_ip)
        if not is_network_access_allowed(peer_ip, xff, xri):
            await websocket.close(code=4403)
            return
        tok = websocket.headers.get("x-crewdeck-pc-token") or websocket.headers.get("x-tailai-pc-token") or websocket.query_params.get("token") or ""
        auth_host_id = _pc_agent_auth_host_id(tok)
        if auth_host_id is None:
            await websocket.close(code=4401)
            return
        eff_ip = _effective_tailnet_ip(peer_ip, xff, xri)
        kwargs: dict[str, Any] = {"tailscale_ip": eff_ip}
        handler = bridge_mgr.handle_agent_ws
        parameters = inspect.signature(handler).parameters
        if auth_host_id and ("auth_host_id" in parameters or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in parameters.values())):
            kwargs["auth_host_id"] = auth_host_id
        await handler(websocket, **kwargs)

    @app.websocket("/ws/pc-sessions/{session_id}")
    async def ws_pc_session_stream(websocket: WebSocket, session_id: str) -> None:
        if not await _authorize_socket(websocket):
            return
        await websocket.accept()
        record = _register_browser_ws(websocket)
        watch_task = asyncio.create_task(_watch_browser_ws_auth(record))
        q = bridge_mgr.subscribe_session(session_id)
        try:
            params = websocket.query_params
            detail = await cached_detail('pc', session_id, int(params.get('page', 0)), int(params['before']) if params.get('before') else None,
                                   params.get('slim') == '1', params.get('known_version'))
            if not detail:
                await websocket.close(code=4404)
                return
            await websocket.send_json(dict(type='snapshot', **detail))
            await _stream_queue(websocket, q)
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            watch_task.cancel()
            _unregister_browser_ws(record)
            bridge_mgr.unsubscribe_session(session_id, q)

    async def _serve_persistent_pty_ws(
        websocket: WebSocket,
        managed: ManagedPtySession,
        *,
        reattached: bool,
        banner: str = "",
        probe_exit_id: str = "",
    ) -> None:
        """将浏览器 WebSocket 附着到持久化 PTY 会话；普通断开或鉴权撤销只 detach，不杀死 PTY。"""
        record = _register_browser_ws(websocket)
        watch_task = asyncio.create_task(_watch_browser_ws_auth(record))
        sub_q, snap = managed.attach()
        sent_exit = False
        probe_warn_task: asyncio.Task[None] | None = None

        async def _send_exit_once() -> None:
            nonlocal sent_exit
            if not sent_exit:
                sent_exit = True
                with suppress(Exception):
                    await websocket.send_json({"type": "exit"})

        try:
            await websocket.send_json({
                "type": "session",
                "session": snap["session"],
                "reattached": reattached,
            })
            if reattached:
                if snap["scrollback"]:
                    await websocket.send_json({
                        "type": "history",
                        "data": snap["scrollback"],
                        "seq": snap["seq"],
                    })
                if snap["auth_hints"]:
                    await websocket.send_json({"type": "auth_helper", **snap["auth_hints"]})
                if not snap["alive"]:
                    await _send_exit_once()
            else:
                if banner:
                    await websocket.send_json({"type": "output", "data": banner})
                if probe_exit_id:
                    async def _warn_if_persistent_exit_down(checked_exit_id: str) -> None:
                        try:
                            pr = await exit_router.probe_exit(checked_exit_id, force=False)
                            if not pr.get("ok", True):
                                warn = (
                                    f"\r\n\x1b[33m⚠ 提醒：当前终端出口 [{checked_exit_id}] 探测暂不可达，"
                                    f"正在等待反向隧道自动重连；提交单次 OAuth 授权码前建议先点上方「测出口」确认恢复，避免 502 Bad Gateway。\x1b[0m\r\n"
                                )
                                managed.append_system_text(warn, broadcast=True)
                        except Exception:
                            pass

                    probe_warn_task = asyncio.create_task(_warn_if_persistent_exit_down(probe_exit_id))

            async def _pump_out() -> None:
                while True:
                    event = await sub_q.get()
                    if event is None:
                        await _send_exit_once()
                        break
                    if event.get("type") == "exit":
                        await _send_exit_once()
                        continue
                    await websocket.send_json(event)

            async def _pump_in() -> None:
                while True:
                    raw = await websocket.receive_text()
                    if not _is_unlocked(websocket):
                        await websocket.close(code=4401, reason="session revoked")
                        return
                    try:
                        msg = json.loads(raw)
                    except Exception:
                        managed.write(raw)
                        continue
                    if not isinstance(msg, dict):
                        managed.write(raw)
                        continue
                    mtype = msg.get("type")
                    if mtype == "input":
                        managed.write(str(msg.get("data") or ""))
                    elif mtype == "resize":
                        try:
                            rows = int(msg.get("rows") or 28)
                            cols = int(msg.get("cols") or 100)
                        except (TypeError, ValueError):
                            continue
                        managed.resize(rows, cols)
                    elif mtype == "run_cmd":
                        cmd_line = str(msg.get("cmd") or "").strip()
                        if cmd_line:
                            managed.write(cmd_line + "\n")
                    elif mtype == "terminate":
                        closed = pty_pool_mgr.close_session(managed.session_id)
                        if closed is not None:
                            _finalize_pty_engine(closed.engine, closed.account)
                        await _send_exit_once()
                        return

            await _await_first_and_cleanup(
                [asyncio.create_task(_pump_out()), asyncio.create_task(_pump_in()), watch_task]
            )
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            if probe_warn_task is not None and not probe_warn_task.done():
                probe_warn_task.cancel()
            if not watch_task.done():
                watch_task.cancel()
            _unregister_browser_ws(record)
            managed.detach(sub_q)

    @app.websocket("/ws/pty")
    async def ws_pty_terminal(websocket: WebSocket) -> None:
        if not await _authorize_socket(websocket):
            return

        qp = websocket.query_params
        session_id = (qp.get("session_id") or "").strip()
        persist = (qp.get("persist") or "").strip() == "1"

        # 持久化模式 A：按 session_id 附着已有会话，刷新网页可无缝回放历史与授权条。
        # 先 accept 再查找会话，避免 accept 等待期间会话被删除/回收造成的 TOCTOU 竞态。
        if session_id:
            await websocket.accept()
            managed = pty_pool_mgr.get(session_id)
            if managed is None or managed.is_destroyed:
                await websocket.send_json({
                    "type": "error",
                    "code": "not_found",
                    "message": "终端会话已关闭或已过期",
                })
                await websocket.close(code=4404)
                return
            await _serve_persistent_pty_ws(websocket, managed, reattached=True)
            return

        try:
            params = _resolve_pty_launch_params(
                engine=qp.get("engine", ""),
                account=qp.get("account", ""),
                cmd=qp.get("cmd", ""),
                cwd=qp.get("cwd", ""),
                cols=qp.get("cols", "100") or 100,
                rows=qp.get("rows", "28") or 28,
                exit_id=qp.get("exit_id", ""),
            )
        except ValueError:
            await websocket.close(code=4400)
            return
        engine = params["engine"]
        account = params["account"]
        init_cmd = params["init_cmd"]
        cwd = params["cwd"]
        cols = params["cols"]
        rows = params["rows"]
        resolved_exit_id = params["resolved_exit_id"]
        display_exit_id = params["display_exit_id"]

        await websocket.accept()

        # 持久化模式 B：未带 session_id 但带 persist=1 时自动创建持久化会话并附着。
        if persist:
            banner = _format_pty_banner(display_exit_id)
            try:
                managed = pty_pool_mgr.create_session(
                    title=qp.get("title", ""),
                    initial_cmd=init_cmd,
                    cwd=cwd,
                    cols=cols,
                    rows=rows,
                    engine=engine,
                    account=account,
                    exit_id=resolved_exit_id or None,
                    display_exit_id=display_exit_id,
                    banner=banner,
                )
            except PtyCapacityError as exc:
                await websocket.send_json({
                    "type": "error",
                    "code": "capacity_exceeded",
                    "message": str(exc),
                })
                await websocket.close(code=4429)
                return
            except (ValueError, OSError) as exc:
                await websocket.send_json({
                    "type": "error",
                    "code": "spawn_failed",
                    "message": str(exc),
                })
                await websocket.close(code=4400)
                return
            await _serve_persistent_pty_ws(
                websocket,
                managed,
                reattached=False,
                banner=banner,
                probe_exit_id=display_exit_id,
            )
            return

        # 兼容模式 C：未带 session_id 且未带 persist=1，保持原有临时单连接 PTY 行为。
        record = _register_browser_ws(websocket)
        watch_task = asyncio.create_task(_watch_browser_ws_auth(record))
        out_queue: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=1024)

        def _on_windows_output(chunk: bytes) -> None:
            try:
                out_queue.put_nowait(chunk or None)
            except asyncio.QueueFull:
                pass

        windows_pty = cli_platform.is_windows_platform()
        session = InteractivePtySession(
            exit_router=exit_router,
            initial_cmd=init_cmd,
            engine=engine, account=account,
            cwd=cwd,
            cols=cols,
            rows=rows,
            output_callback=_on_windows_output if windows_pty else None,
            exit_id=resolved_exit_id or None,
        )
        session.spawn()
        record["session"] = session
        master_fd = session.master_fd
        loop = asyncio.get_running_loop()

        if not windows_pty:
            assert master_fd is not None

            def _on_pty_readable() -> None:
                if session.master_fd is None:
                    return
                try:
                    chunk = os.read(session.master_fd, 16384)
                    if not chunk:
                        out_queue.put_nowait(None)
                    else:
                        out_queue.put_nowait(chunk)
                except BlockingIOError:
                    return
                except OSError:
                    try:
                        out_queue.put_nowait(None)
                    except asyncio.QueueFull:
                        pass

            loop.add_reader(master_fd, _on_pty_readable)

        probe_warn_task: asyncio.Task[None] | None = None
        try:
            banner = _format_pty_banner(display_exit_id)
            await websocket.send_json({"type": "output", "data": banner})

            async def _warn_if_pty_exit_down(checked_exit_id: str) -> None:
                try:
                    pr = await exit_router.probe_exit(checked_exit_id, force=False)
                    if not pr.get("ok", True):
                        warn = (
                            f"\r\n\x1b[33m⚠ 提醒：当前终端出口 [{checked_exit_id}] 探测暂不可达，"
                            f"正在等待反向隧道自动重连；提交单次 OAuth 授权码前建议先点上方「测出口」确认恢复，避免 502 Bad Gateway。\x1b[0m\r\n"
                        )
                        await websocket.send_json({"type": "output", "data": warn})
                except Exception:
                    pass

            probe_warn_task = asyncio.create_task(_warn_if_pty_exit_down(display_exit_id))

            async def _pump_out() -> None:
                decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
                while True:
                    chunk = await out_queue.get()
                    if chunk is None:
                        await websocket.send_json({"type": "exit"})
                        break
                    txt = decoder.decode(chunk)
                    await websocket.send_json({"type": "output", "data": txt})
                    hints = session.extract_auth_hints(txt)
                    if hints:
                        await websocket.send_json({"type": "auth_helper", **hints})

            async def _pump_in() -> None:
                while True:
                    raw = await websocket.receive_text()
                    if not _is_unlocked(websocket):
                        with suppress(Exception):
                            session.close()
                        await websocket.close(code=4401, reason="session revoked")
                        return
                    try:
                        msg = json.loads(raw)
                    except Exception:
                        session.write(raw)
                        continue
                    mtype = msg.get("type")
                    if mtype == "input":
                        session.write(str(msg.get("data") or ""))
                    elif mtype == "resize":
                        session.resize(int(msg.get("rows") or 28), int(msg.get("cols") or 100))
                    elif mtype == "run_cmd":
                        cmd_line = str(msg.get("cmd") or "").strip()
                        if cmd_line:
                            session.write(cmd_line + "\n")

            await _await_first_and_cleanup(
                [asyncio.create_task(_pump_out()), asyncio.create_task(_pump_in()), watch_task]
            )
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            if probe_warn_task is not None and not probe_warn_task.done():
                probe_warn_task.cancel()
            if not watch_task.done():
                watch_task.cancel()
            _unregister_browser_ws(record)
            try:
                loop.remove_reader(master_fd)
            except Exception:
                pass
            session.close()
            _finalize_pty_engine(engine, account)

    @app.get("/api/usage/summary")
    async def api_usage_summary(days: int = 7, force_quota: bool = False,
                                analytics_only: bool = False, quotas_only: bool = False,
                                stream_multi: bool = False,
                                include_cycles: bool = True) -> dict[str, Any]:
        if analytics_only:
            # 仅统计查询：在任何账号、配额、余额、出口或网关探测前早返回；
            # days 按与常规路径一致的合法范围 1..90 透传，不再把非 30 天强行压成 7 天。
            try:
                analytics_days = max(1, min(int(days), 90))
            except (TypeError, ValueError):
                analytics_days = 7
            analytics = await asyncio.to_thread(
                db.query_usage_analytics, days=analytics_days)
            if not include_cycles:
                # 显式关闭周期补齐：只做统计与账号名称修饰，跳过冷却对账与周期重算。
                if isinstance(analytics, dict):
                    analytics = dict(analytics)
                    analytics = await asyncio.to_thread(
                        _decorate_analytics_accounts, analytics)
                    analytics["days"] = analytics_days
                return {
                    "ok": True,
                    "days": analytics_days,
                    "analytics_only": True,
                    "include_cycles": False,
                    "analytics": analytics,
                    "usage": analytics,
                }
            # 需要周期数据时一次性加载账号组与目录，账号名称修饰和周期卡片共用同一轮扫描结果。
            groups, directory = await asyncio.to_thread(_load_account_groups_and_directory)
            if isinstance(analytics, dict):
                # 浅拷贝外层新字典包装，避免后续写入 days 或装饰账号时原地修改缓存对象。
                analytics = dict(analytics)
                analytics = await asyncio.to_thread(
                    _decorate_analytics_accounts, analytics, directory)
                analytics["days"] = analytics_days

            # 仅复用已登记账号组、内存/持久化多账号配额快照与活跃冷却，
            # 在内存扫描级补齐各账号 429 周期消耗；绝不触发远端配额或余额探测。
            account_cycles: list[dict[str, Any]] = []
            try:
                cycle_entries: list[tuple[str, str, dict[str, Any], str]] = []
                covered_keys: set[tuple[str, str]] = set()
                covered_workbuddy_accounts: set[str] = set()

                def _snapshot_cards_for(eng: str, grp: dict[str, Any]) -> list[dict[str, Any]]:
                    # 只读取内存缓存或持久化快照水合结果，不发起任何网络请求。
                    try:
                        c_key = account_quota_key(eng, grp)
                        entry = _hydrate_multi_account_quota(c_key)
                        if entry is not None and entry[1]:
                            return [card for card in entry[1] if isinstance(card, dict)]
                        for key, cached in list(multi_account_quotas_cache.items()):
                            if key and key[0] == eng and cached and cached[1]:
                                return [card for card in cached[1] if isinstance(card, dict)]
                    except Exception:
                        return []
                    return []

                for eng_name, grp in groups.items():
                    if not isinstance(grp, dict):
                        continue
                    items = list(grp.get('items') or [])
                    if not items:
                        continue
                    cards = _snapshot_cards_for(eng_name, grp)
                    cards_by_id = {
                        str(card.get('account_id') or ''): card for card in cards
                    }
                    active_id = str(grp.get('active') or '')
                    for item in items:
                        if not isinstance(item, dict):
                            continue
                        aid = str(item.get('id') or '')
                        if not aid:
                            continue
                        cached_card = cards_by_id.get(aid)
                        target = dict(cached_card) if isinstance(cached_card, dict) else {}
                        # 冷却与周期统一按当前活跃状态重新挂载，避免沿用快照里的过期结果。
                        target.pop('cooldowns', None)
                        target.pop('cycle_usage', None)
                        target['cooldowns'] = []
                        card_engine = str(target.get('engine') or eng_name or '')
                        if not card_engine:
                            card_engine = eng_name
                        target['engine'] = card_engine
                        target['account_id'] = aid
                        target.setdefault('account_label', str(item.get('name') or aid))
                        target['is_active'] = aid == active_id
                        site = str(target.get('site') or item.get('site') or '')
                        if not site and is_workbuddy_engine(card_engine or eng_name):
                            site = workbuddy_engine_site(card_engine or eng_name)
                        target['site'] = site
                        entry_key = (card_engine, aid)
                        if entry_key in covered_keys:
                            continue
                        covered_keys.add(entry_key)
                        if is_workbuddy_engine(card_engine) or is_workbuddy_engine(eng_name):
                            covered_workbuddy_accounts.add(aid)
                        cycle_entries.append((card_engine, aid, target, site))

                cooldown_rows = await asyncio.to_thread(af.list_active_cooldowns, db)
                cooldown_map: dict[tuple[str, str], list[dict[str, Any]]] = {}
                for cd in cooldown_rows:
                    if not isinstance(cd, dict):
                        continue
                    cd_engine = str(cd.get('engine') or '')
                    cd_aid = str(cd.get('account_id') or '')
                    if not cd_engine or not cd_aid:
                        continue
                    cooldown_map.setdefault((cd_engine, cd_aid), []).append(cd)
                    if (cd_engine, cd_aid) in covered_keys:
                        continue
                    # WorkBuddy 双引擎名视为同一账号，已登记过则不再重复追加。
                    if is_workbuddy_engine(cd_engine) and cd_aid in covered_workbuddy_accounts:
                        continue
                    cd_site = (
                        workbuddy_engine_site(cd_engine)
                        if is_workbuddy_engine(cd_engine) else ''
                    )
                    target = {
                        'engine': cd_engine,
                        'account_id': cd_aid,
                        'account_label': str(cd.get('account_name') or cd_aid),
                        'site': cd_site,
                        'cooldowns': [],
                    }
                    covered_keys.add((cd_engine, cd_aid))
                    if is_workbuddy_engine(cd_engine):
                        covered_workbuddy_accounts.add(cd_aid)
                    cycle_entries.append((cd_engine, cd_aid, target, cd_site))

                if cycle_entries:
                    now_cycle = time.time()
                    expired_map = await asyncio.to_thread(_expired_cooldown_map, now_cycle)
                    await _attach_cycle_usage(
                        [(eng_c, aid_c, target_c) for eng_c, aid_c, target_c, _site in cycle_entries],
                        cooldown_map, expired_map, now_cycle)
                    for eng_c, aid_c, target_c, site_c in cycle_entries:
                        account_cycles.append({
                            'engine': eng_c,
                            'account_id': aid_c,
                            'site': site_c,
                            'cycle_usage': target_c.get('cycle_usage'),
                            'cooldowns': target_c.get('cooldowns'),
                        })
            except Exception:
                # 周期补齐只是增强信息，异常时保持原有 analytics_only 契约不变。
                account_cycles = []

            payload = {
                "ok": True,
                "days": analytics_days,
                "analytics": analytics,
                "usage": analytics,
                "analytics_only": True,
            }
            # 无任何已登记/活跃冷却账号时省略字段，保持既有轻量响应结构兼容。
            if account_cycles:
                payload["account_cycles"] = account_cycles
            return payload

        # 预先识别多账号引擎以决定是否并入顶层并发查询；单账号引擎保持零额外子进程与零额外耗时
        stream_force = bool(stream_multi and force_quota)
        engine_groups: dict[str, dict[str, Any]] = {}
        multi_fetch_engines: dict[str, Any] = {}
        cold_bg_tasks: dict[str, asyncio.Task[Any]] = {}
        refreshing_engines: list[str] = []

        def _load_engine_groups():
            groups: dict[str, dict[str, Any]] = {}
            for name in ENGINE_SPECS:
                try:
                    groups[name] = ea.accounts(db, name)
                except ValueError:
                    continue
            return groups

        loaded_groups = await asyncio.to_thread(_load_engine_groups)
        for eng_name, grp in loaded_groups.items():
            engine_groups[eng_name] = grp
            items = list(grp.get("items") or [])
            if len(items) > 1:
                c_key = account_quota_key(eng_name, grp)
                if stream_force:
                    # 流式强刷：已有快照立即回显，所有多账号引擎分别后台强刷、完成后广播。
                    cached_entry = _hydrate_multi_account_quota(c_key)
                    if cached_entry is None:
                        # 纯冷启动没有可展示的分卡，保留同步兜底避免空白。
                        multi_fetch_engines[eng_name] = c_key
                    else:
                        bg_task = _schedule_bg_multi_refresh(eng_name, c_key, force=True)
                        if bg_task is not None:
                            refreshing_engines.append(eng_name)
                elif force_quota:
                    # 仅强刷时同步拉取，保持手动刷新实时准确性。
                    multi_fetch_engines[eng_name] = c_key
                else:
                    # 读缓存不再自动触发后台刷新；仅冷启动完全没有任何快照时调度一次初始化。
                    cached_entry = _hydrate_multi_account_quota(c_key)
                    if cached_entry is None:
                        bg_task = _schedule_bg_multi_refresh(eng_name, c_key)
                        if bg_task is not None:
                            cold_bg_tasks[eng_name] = bg_task

        # 先读取显示偏好与公开渠道列表，供预算计算和按需网关探测共用。
        ui_prefs = _sanitize_ui_prefs(db.get_setting('ui_prefs') or {})
        show_local_gateways = bool(ui_prefs.get('show_local_gateways', False))
        raw_providers = await asyncio.to_thread(list_custom_providers, db, include_secret=False)
        has_remote_quota_providers = any(supports_remote_quota(p) for p in raw_providers)
        imported_sources = {p.get('source') for p in raw_providers
                            if p.get('source') in ('magpie', 'sub2api', 'local_gateway')}

        async def _fetch_gateways():
            # 关闭显示且没有导入来源时完全跳过，既不探测本机网关，也不读写快照缓存。
            if not show_local_gateways and not imported_sources:
                return None
            if stream_force:
                # 流式强刷只读已有缓存快照，命中后把强刷探测交给后台单飞任务。
                cached_gateways = await usage_gateways.peek()
                if cached_gateways is not None:
                    nonlocal refresh_queued
                    if _schedule_bg_quota_scope_refresh('gateways') is not None:
                        refresh_queued = True
                    return cached_gateways
                # 纯冷启动没有任何缓存快照时才同步强刷兜底一次，避免返回空白网关状态。
                return await usage_gateways.get(
                    lambda: None, lambda: gb.usage_gateways_snapshot(db, force=True),
                    True, warm_after=None, auto_refresh=False)
            return await usage_gateways.get(
                lambda: None, lambda: gb.usage_gateways_snapshot(db, force=force_quota),
                force_quota, warm_after=None, auto_refresh=bool(force_quota))

        # 并行拉取本地统计、各引擎额度、渠道预算、多账号分卡（按需）与出口网关状态，缩短强刷端到端等待。
        warm_after = None
        multi_eng_names = list(multi_fetch_engines.keys())
        # 记录本轮拉取前的写入序号，用于识别期间新写入的更高优先级结果。
        multi_rank_before = {
            en: multi_account_quotas_rank.get(multi_fetch_engines[en], (0, 0))[1]
            for en in multi_eng_names
        }

        async def _load_analytics():
            # 额度页快速刷新完全不读取 messages 大表，也不做每日统计合并。
            if quotas_only:
                return None
            return await asyncio.to_thread(db.query_usage_analytics, days=days)

        refresh_queued = False
        if stream_force:
            # 先瞬时读取主卡与渠道快照；只有完全无快照的冷启动才同步强刷兜底。
            cached_quotas, cached_remote_quotas = await asyncio.gather(
                quota_inspector.get_all_quotas(force=False, warm_after=None),
                quota_inspector.fetch_custom_provider_remote_quotas(force=False),
            )
            quotas = cached_quotas
            if isinstance(quotas, list) and quotas:
                if _schedule_bg_quota_scope_refresh('quotas') is not None:
                    refresh_queued = True
            else:
                quotas = await quota_inspector.get_all_quotas(force=True)

            remote_quotas = cached_remote_quotas if isinstance(cached_remote_quotas, dict) else {}
            if remote_quotas or not has_remote_quota_providers:
                if remote_quotas and _schedule_bg_quota_scope_refresh('providers') is not None:
                    refresh_queued = True
            else:
                # 已配置渠道但没有任何可用余额快照：同步拉取一次，避免返回空白额度。
                remote_quotas = await quota_inspector.fetch_custom_provider_remote_quotas(force=True)

            gathered = await asyncio.gather(
                _load_analytics(),
                exit_router.list_exits_with_status(force_probe=False),
                _fetch_gateways(),
                asyncio.to_thread(lambda: with_provider_budgets(db, raw_providers)),
                *(fetch_account_quotas(multi_fetch_engines[en], force=force_quota) for en in multi_eng_names),
            )
            analytics, exits, gateways, providers = gathered[:4]
        else:
            gathered = await asyncio.gather(
                _load_analytics(),
                quota_inspector.get_all_quotas(force=force_quota, warm_after=warm_after),
                quota_inspector.fetch_custom_provider_remote_quotas(force=force_quota),
                exit_router.list_exits_with_status(force_probe=False),
                _fetch_gateways(),
                asyncio.to_thread(lambda: with_provider_budgets(db, raw_providers)),
                *(fetch_account_quotas(multi_fetch_engines[en], force=force_quota) for en in multi_eng_names),
            )
            analytics, quotas, remote_quotas, exits, gateways, providers = gathered[:6]
        fetched_multi_map = dict(zip(multi_eng_names, gathered[-len(multi_eng_names):] if multi_eng_names else []))
        if isinstance(analytics, dict):
            # 避免原地改写 db.query_usage_analytics 缓存对象中的 by_account/daily。
            analytics = dict(analytics)
            if isinstance(analytics.get('daily'), list):
                analytics['daily'] = [dict(item) if isinstance(item, dict) else item
                                      for item in analytics['daily']]
        raw_account_rows = analytics.get("by_account") if isinstance(analytics, dict) else None
        # query_usage_analytics 已按同窗口计算过账号×模型用量，直接复用以消除重复查询；
        # days<=0 或超出 analytics 90 天上限时口径不同，仍走原查询保持兼容。
        try:
            days_int = int(days)
        except (TypeError, ValueError):
            days_int = 0
        reuse_account_rows = (
            raw_account_rows
            if isinstance(raw_account_rows, list) and 1 <= days_int <= 90
            else None
        )
        account_directory = None
        if quotas_only:
            # 快速额度刷新只提取冷却状态；usage_map 为空，卡片保留 token_usage=None。
            usage_map, cooldown_map, active_cooldowns = await asyncio.to_thread(
                _account_cooldown_snapshot)
            merged_usage = None
        else:
            account_directory = await asyncio.to_thread(_account_directory_map)
            usage_map, cooldown_map, active_cooldowns, merged_usage = await asyncio.to_thread(
                _account_activity_snapshot, days, reuse_account_rows, account_directory)
        if isinstance(analytics, dict) and account_directory is not None:
            analytics = await asyncio.to_thread(
                _decorate_analytics_accounts, analytics,
                account_directory, merged_usage)
        exit_traffic = [
            {
                "id": ex["id"],
                "name": ex["name"],
                "short_name": ex["short_name"],
                "ip": (ex.get("probe") or {}).get("ip", ""),
                "ok": (ex.get("probe") or {}).get("ok", True),
                "tx_bytes": (ex.get("stats") or {}).get("tx_bytes", 0),
                "rx_bytes": (ex.get("stats") or {}).get("rx_bytes", 0),
                "total_conns": (ex.get("stats") or {}).get("total_conns", 0),
                "blocked_conns": (ex.get("stats") or {}).get("blocked_conns", 0),
            }
            for ex in exits
            if ex["id"] != "auto"
        ]
        quotas, quota_forecasts = await asyncio.to_thread(attach_quota_forecasts, db, quotas)
        # 已装饰账号名称与模型倍率后的统计行，供 WorkBuddy 积分池解析近期真实付费模型。
        analytics_rows = analytics.get("by_account") if isinstance(analytics, dict) else None
        enriched_quotas: list[dict[str, Any]] = []
        for raw_q in quotas:
            q = {k: v for k, v in raw_q.items() if k != "accounts_quotas"}
            # 非 WorkBuddy 引擎若原始卡片自带合法的倍率提示字典，后续原样透传。
            original_rate_hint = (q.get("credit_rate_hint")
                                  if isinstance(q.get("credit_rate_hint"), dict) else None)
            eng_name = str(q.get("engine") or "")
            grp = engine_groups.get(eng_name)
            if grp is None and eng_name:
                try:
                    grp = await asyncio.to_thread(ea.accounts, db, eng_name)
                except ValueError:
                    grp = None
            if grp is not None:
                items = list(grp.get("items") or [])
                active_id = str(grp.get("active") or "")
                active_label = next(
                    (str(it.get("name") or active_id) for it in items if str(it.get("id")) == active_id),
                    "默认账号" if active_id == ea.DEFAULT else active_id,
                )
                q["account_count"] = len(items)
                q["active_account_id"] = active_id
                q["active_account_label"] = active_label
                c_key = account_quota_key(eng_name, grp)
                entry = multi_account_quotas_cache.get(c_key)
                if len(items) > 1:
                    if force_quota and eng_name in fetched_multi_map:
                        # 强刷优先采用本轮同步拉取结果，避免被期间写回的普通后台缓存截流。
                        cards = fetched_multi_map[eng_name]
                        entry_rank = multi_account_quotas_rank.get(c_key)
                        if (entry is not None and entry_rank and entry_rank[0] == 2
                                and entry_rank[1] > multi_rank_before.get(eng_name, 0)):
                            # 期间已写入更高优先级的 live_agy 结果，沿用缓存不降级。
                            cards = entry[1]
                    else:
                        cards = entry[1] if entry else fetched_multi_map.get(eng_name, [])
                        if not cards and not force_quota:
                            bg_task = cold_bg_tasks.get(eng_name)
                            if (bg_task is not None and bg_task.done()
                                    and not bg_task.cancelled()):
                                try:
                                    bg_cards = bg_task.result()
                                except Exception:
                                    bg_cards = None
                                if isinstance(bg_cards, list):
                                    cards = bg_cards
                elif entry and not force_quota and time.monotonic() - entry[0] < 60:
                    cards = entry[1]
                elif items:
                    cards = [dict(q, account_id=active_id, account_label=active_label, is_active=True)]
                else:
                    cards = []

                account_cards = [dict(card) for card in cards]
                for card in account_cards:
                    if isinstance(card, dict):
                        _attach_account_activity(
                            card, eng_name, str(card.get("account_id") or ""), usage_map, cooldown_map)
                current = next((card for card in account_cards if card.get("is_active")), None)
                if current:
                    if eng_name == "agy" and (q.get("updated_at") or 0) > (current.get("updated_at") or 0):
                        # 顶层刚读到较新的单号快照，子列表的活跃账号也用该快照。
                        current.update({k: v for k, v in q.items()
                                        if k not in ("account_count", "active_account_id", "active_account_label")})
                    else:
                        q.update({k: v for k, v in current.items()
                                  if k not in ("account_id", "account_label", "is_active", "gateway_binding")})
                q["accounts_quotas"] = account_cards
                _attach_account_activity(q, eng_name, active_id, usage_map, cooldown_map)
            else:
                q_aid = str(q.get("active_account_id") or q.get("account_id") or "")
                if not q_aid and eng_name:
                    try:
                        q_aid = str(ea.active(db, eng_name) or "")
                    except Exception:
                        q_aid = ""
                _attach_account_activity(q, str(q.get("engine") or eng_name), q_aid, usage_map, cooldown_map)
            if is_workbuddy_engine(eng_name):
                # WorkBuddy 家族按引擎固定站点独立解析真实付费模型倍率提示；
                # 无统计行（quotas_only）时仅命中内存缓存即返回，冷缓存未命中改为后台预热不阻塞响应。
                hint: dict[str, Any] | None = None
                if analytics_rows is None:
                    cache_hit, cached_hint = _peek_credit_rate_hint(eng_name, grp)
                    if cache_hit:
                        hint = cached_hint
                    else:
                        _schedule_credit_rate_hint_prewarm(eng_name, grp)
                else:
                    try:
                        hint = await asyncio.to_thread(
                            _resolve_pool_credit_rate_hint, eng_name, grp, analytics_rows)
                    except Exception:
                        hint = None
                if isinstance(hint, dict):
                    q["credit_rate_hint"] = hint
            elif original_rate_hint is not None:
                q["credit_rate_hint"] = original_rate_hint
            enriched_quotas.append(q)
        quotas = enriched_quotas
        if not quotas_only:
            # 非快速路径才补充周期用量；卡片已在上面浅拷贝，绝不原地写回多账号缓存。
            cycle_entries: list[tuple[str, str, dict[str, Any]]] = []
            for quota_card in quotas:
                if not isinstance(quota_card, dict):
                    continue
                eng_q = str(quota_card.get("engine") or "")
                for account_card in quota_card.get("accounts_quotas") or []:
                    if isinstance(account_card, dict):
                        cycle_entries.append((
                            eng_q, str(account_card.get("account_id") or ""), account_card))
                q_aid = str(quota_card.get("active_account_id") or quota_card.get("account_id") or "")
                if not q_aid and eng_q:
                    try:
                        q_aid = str(ea.active(db, eng_q) or "")
                    except Exception:
                        q_aid = ""
                cycle_entries.append((eng_q, q_aid, quota_card))
            if cycle_entries:
                now_cycle = time.time()
                expired_map = await asyncio.to_thread(_expired_cooldown_map, now_cycle)
                await _attach_cycle_usage(cycle_entries, cooldown_map, expired_map, now_cycle)
        providers_with_remote_quotas = []
        for provider in providers:
            # 合并前先固化渠道自身的额度配置，避免实时快照覆盖掉持久化配置。
            existing_cfg = provider.get('remote_quota_config')
            if existing_cfg is None:
                saved = provider.get('remote_quota')
                if isinstance(saved, dict) and 'ok' not in saved:
                    existing_cfg = copy.deepcopy(saved)
            if 'remote_quota_effective' not in provider:
                # 补齐额度来源描述，缺失时按渠道配置与地址自动识别。
                provider['remote_quota_effective'] = describe_remote_quota(provider)
            remote_quota = remote_quotas.get(str(provider.get('id') or ''))
            provider = dict(provider, remote_quota_config=existing_cfg)
            if remote_quota is not None:
                # 有实时快照时展示快照。
                provider['remote_quota'] = remote_quota
            else:
                # 无快照时移除残留的持久化配置对象，避免前端误判为查询失败；
                # 额度配置只保留在 remote_quota_config 中。
                provider.pop('remote_quota', None)
            provider.pop('api_key', None)
            providers_with_remote_quotas.append(provider)
        providers = providers_with_remote_quotas
        providers_by_id = {
            str(provider.get('id') or ''): provider
            for provider in providers if provider.get('id')
        }
        bound_remote_fields = (
            'remaining_text', 'used_text', 'total_text', 'remaining', 'used', 'total',
            'used_pct', 'remaining_pct', 'currency', 'period_key', 'period_label',
            'balance_only', 'unlimited', 'provider_kind',
            'low_balance_threshold', 'low_balance_pct',
        )
        bound_remote_snapshot_fields = (
            'ok', *bound_remote_fields, 'updated_at', 'error',
        )

        def _merge_bound_provider_fields(card: dict[str, Any]) -> None:
            if not isinstance(card, dict):
                return
            binding = card.get('gateway_binding')
            provider_id = str(
                card.get('provider_id')
                or (binding.get('provider_id') if isinstance(binding, dict) else '')
                or ''
            )
            provider = providers_by_id.get(provider_id)
            if provider is None:
                return
            remote = provider.get('remote_quota')
            if isinstance(remote, dict) and 'ok' in remote:
                # 只补充缺失字段，保留账号卡或单账号刷新刚写入的较新结果。
                for key in bound_remote_fields:
                    if key in remote:
                        card.setdefault(key, copy.deepcopy(remote[key]))
                snapshot = {
                    key: copy.deepcopy(remote[key])
                    for key in bound_remote_snapshot_fields if key in remote
                }
                card.setdefault('remote_quota', snapshot)
                card.setdefault('can_query_live', True)
                card.setdefault('live_query_supported', True)
            for key in ('remote_quota_effective', 'budget'):
                if key in provider:
                    card.setdefault(key, copy.deepcopy(provider[key]))
            card.setdefault('provider_id', provider_id)
            card.setdefault('is_gateway_binding', True)
            card.setdefault('source', '网关通道')

        for quota_card in quotas:
            _merge_bound_provider_fields(quota_card)
            for account_card in quota_card.get('accounts_quotas') or []:
                _merge_bound_provider_fields(account_card)
        # 导入数是本机实时状态，不随远端网关快照过期；不要修改共享快照。
        if gateways is not None:
            merged_gateways: dict[str, Any] = {}
            for source, card in gateways.items():
                if source == 'generic' and isinstance(card, list):
                    # 通用本机网关的已导入渠道 source 是 local_gateway，
                    # 是否可见按 local_gateway 判断，不能拿 source 本身比对。
                    if not (show_local_gateways or 'local_gateway' in imported_sources):
                        continue
                    # 按条目逐一统计已导入渠道数，保持列表结构不变。
                    rows: list[Any] = []
                    for item in card:
                        if not isinstance(item, dict):
                            rows.append(item)
                            continue
                        gateway_id = item.get('id')
                        imported_count = sum(
                            1 for p in providers
                            if p.get('source') == 'local_gateway'
                            and (p.get('gateway_meta') or {}).get('gateway_id') == gateway_id
                        )
                        rows.append(dict(item, imported_count=imported_count))
                    if not show_local_gateways:
                        # 未开启显示时只回传已导入的网关条目，全被过滤则不写该段。
                        rows = [row for row in rows
                                if isinstance(row, dict) and int(row.get('imported_count') or 0) > 0]
                    if show_local_gateways or rows:
                        merged_gateways[source] = rows
                    continue
                if not (show_local_gateways or source in imported_sources):
                    continue
                merged_gateways[source] = dict(
                    card, imported_count=sum(p.get('source') == source for p in providers))
            gateways = merged_gateways
        payload = {
            "quotas": quotas,
            "quota_forecasts": quota_forecasts,
            "gateways": gateways,
            "custom_providers": providers,
            "analytics": analytics,
            "usage": analytics,
            "active_cooldowns": active_cooldowns,
            "exit_traffic": exit_traffic,
        }
        if quotas_only:
            payload["quotas_only"] = True
        if stream_force:
            # 仅在显式流式强刷时补充调度状态，默认汇总响应字段保持原样。
            payload["refresh_queued"] = bool(refresh_queued or refreshing_engines)
            payload["refreshing_engines"] = refreshing_engines
        return payload

    @app.get("/manifest.webmanifest")
    async def pwa_manifest() -> FileResponse:
        return FileResponse(
            STATIC_DIR / "manifest.webmanifest",
            media_type="application/manifest+json",
            headers={"Cache-Control": "no-cache"},
        )

    # iPadOS 添加主屏幕时会直接请求根目录图标；这些路由必须先于 SPA catch-all 注册。
    @app.api_route("/apple-touch-icon.png", methods=["GET", "HEAD"])
    @app.api_route("/apple-touch-icon-precomposed.png", methods=["GET", "HEAD"])
    @app.api_route("/apple-touch-icon-180x180.png", methods=["GET", "HEAD"])
    @app.api_route("/apple-touch-icon-180x180-precomposed.png", methods=["GET", "HEAD"])
    @app.api_route("/apple-touch-icon-167x167.png", methods=["GET", "HEAD"])
    @app.api_route("/apple-touch-icon-167x167-precomposed.png", methods=["GET", "HEAD"])
    @app.api_route("/apple-touch-icon-152x152.png", methods=["GET", "HEAD"])
    @app.api_route("/apple-touch-icon-152x152-precomposed.png", methods=["GET", "HEAD"])
    @app.api_route("/apple-touch-icon-120x120.png", methods=["GET", "HEAD"])
    @app.api_route("/apple-touch-icon-120x120-precomposed.png", methods=["GET", "HEAD"])
    async def pwa_apple_touch_icon() -> FileResponse:
        return FileResponse(
            STATIC_DIR / "apple-touch-icon.png",
            media_type="image/png",
            headers={"Cache-Control": "public, max-age=86400"},
        )

    @app.api_route("/favicon.ico", methods=["GET", "HEAD"])
    async def pwa_favicon() -> FileResponse:
        # 虽然扩展名是 .ico，仍返回真实 PNG，避免浏览器收到 SPA HTML。
        return FileResponse(
            STATIC_DIR / "icon-192.png",
            media_type="image/png",
            headers={"Cache-Control": "public, max-age=86400"},
        )

    @app.get("/sw.js")
    async def pwa_sw() -> FileResponse:
        return FileResponse(
            STATIC_DIR / "sw.js",
            media_type="application/javascript",
            headers={"Cache-Control": "no-cache"},
        )

    app.mount("/static", PrecompressedStaticFiles(directory=str(STATIC_DIR)), name="static")

    async def _monitor_multi_account_quotas(engine: str) -> list[dict[str, Any]]:
        """副屏复用主屏多账号缓存；只读缓存，绝不触发上游刷新。"""
        try:
            group = ea.accounts(db, engine)
            if len(list(group.get("items") or [])) <= 1:
                return []
            c_key = account_quota_key(engine, group)
        except Exception:
            return []
        cached = _hydrate_multi_account_quota(c_key)
        if cached is not None:
            return list(cached[1])
        return []

    # 副屏只读监工路由薄接入（GET /monitor 与 GET /api/monitor/snapshot）。
    # 必须注册于 /static 挂载与 SPA catch-all 之前，确保 /monitor 优先返回真实 monitor.html；
    # threads_snapshot 为零参同步函数，返回 (threads, windows, version) 元组，由监工模块自行适配。
    register_monitor_routes(
        app,
        db=db,
        static_dir=STATIC_DIR,
        threads_snapshot_fn=threads_snapshot,
        quota_inspector=quota_inspector,
        active_slot_fn=lambda: _hub_config.HUB_SLOT,
        multi_account_quotas_fn=_monitor_multi_account_quotas,
    )

    # 按 mtime_ns 与 size 缓存 index.html 内容，避免每次首屏访问重复读盘。
    _index_cache: dict[str, Any] = {"sig": None, "html": ""}

    @app.get("/{full_path:path}")
    async def spa_index(full_path: str, request: Request) -> Response:
        if full_path.startswith(("api/", "downloads/")):
            raise HTTPException(status_code=404, detail="Not Found")
        index_file = STATIC_DIR / "index.html"
        st = index_file.stat()
        sig = (st.st_mtime_ns, st.st_size)
        etag = '"' + hashlib.sha256(f"{st.st_mtime_ns}:{st.st_size}".encode()).hexdigest() + '"'
        if_none_match = request.headers.get("if-none-match", "")
        if if_none_match:
            candidates = [tag.strip().removeprefix("W/") for tag in if_none_match.split(",")]
            if "*" in candidates or etag in candidates:
                return Response(status_code=304, headers={"Cache-Control": "no-cache", "ETag": etag})
        if _index_cache["sig"] != sig:
            _index_cache["html"] = index_file.read_text(encoding="utf-8")
            _index_cache["sig"] = sig
        return HTMLResponse(
            _index_cache["html"],
            headers={"Cache-Control": "no-cache", "ETag": etag},
        )

    return app
