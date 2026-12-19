"""跨会话零耗接力（thread_relays）薄 REST 路由：错误统一转换为中文 detail。

注册函数：register_relay_routes(app, db, relay_service)。
路径约定：凡带 {thread_id} 的路径均按蓝绿粘性口径使用目标/上游会话主键。
"""
from __future__ import annotations

import inspect
import shutil
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request

from . import cli_discovery as cd
from . import attachments
from .attachments import (
    cleanup_staged_uploads,
    acquire_upload_dirs,
    read_attachment_request,
    release_upload_dirs,
    save_attachments,
    upload_path,
    validate_existing_attachments,
)
from . import gateway_bridge as gb
from .custom_providers import get_custom_provider
from .db import HubDatabase
from .relay_engine import ThreadRelayService
from .agy_quota_probe import resolve_safe_model_choice
from .config import DEFAULT_WORKSPACES, ENGINE_SPECS, merge_workspaces
from .workbench_ops import authorize_workspace

# PATCH 允许编辑的字段白名单（仅等待中的接力可改）。
_EDITABLE_FIELDS = ('prompt', 'watch_thread_ids', 'trigger_on', 'auto_accept_recommended', 'handoff_mode')
# 模型选择五项统一解析，四条写入口共用同一套校验与账号锁规则。
_MODEL_FIELDS = ('engine', 'model', 'reasoning_effort', 'preferred_account_mode', 'preferred_account')
# 接力执行模式白名单：读写执行、只读规划、主审子做。
_VALID_PERMISSION_MODES = ('auto', 'plan', 'delegate')


def _validate_permission_mode(raw: Any) -> str:
    """严格校验显式执行模式，去空白并转小写后返回合法值。"""
    mode = str(raw).strip().lower()
    if mode not in _VALID_PERMISSION_MODES:
        raise ValueError('执行模式无效，仅支持 auto、plan、delegate')
    return mode


def _validate_engine(db: HubDatabase, engine: str) -> None:
    """校验主引擎：内置/发现扩展沿用主入口规则，保留自定义渠道字符串兼容性。"""
    if engine == cd.BUILTIN_AGENT_ID or engine in ENGINE_SPECS:
        return
    if engine.startswith('custom_') and get_custom_provider(db, engine, include_secret=False):
        return
    if engine.startswith('ext:'):
        if any(spec.get('engine_id') == engine for spec in cd.get_enabled_discovered_engines(db)):
            return
        raise HTTPException(status_code=400, detail='该扩展 CLI 未启用或未安装')
    raise HTTPException(status_code=400, detail=f'不支持的引擎: {engine}')


def _account_config(db: HubDatabase, body: dict[str, Any], engine: str,
                    model: str, effort: str) -> dict[str, str]:
    """解析账号模式/固定账号，并按主会话口径校验账号兼容性与思考深度。"""
    raw_mode = body.get('preferred_account_mode')
    raw_account = body.get('preferred_account')
    if raw_account is not None and (not isinstance(raw_account, str) or len(raw_account) > 64):
        raise ValueError('账号选择无效')
    account = (raw_account or '').strip()
    mode = str(raw_mode).strip() if raw_mode is not None else ('fixed' if account else 'auto')
    if mode not in ('', 'auto', 'fixed'):
        raise ValueError('账号选择无效')
    if mode == 'fixed' and not account:
        raise ValueError('请为固定模式选择账号')
    if mode != 'fixed':
        account = ''
    # 与 PATCH /api/threads 一致：显式账号策略才做绑定兼容性校验。
    if mode or account:
        try:
            selected = gb.resolve_main_account(db, engine, model, mode, account)
            gb.validate_main_effort(db, engine, model, effort, selected)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {'preferred_account_mode': mode, 'preferred_account': account}


def _model_config(db: HubDatabase, body: dict[str, Any],
                  thread: dict[str, Any] | None = None) -> tuple[dict[str, Any], dict[str, str]]:
    """统一解析显式模型字段，返回（线程偏好补丁、完整生效值）。

    未传引擎时沿用目标会话；切引擎且未显式传模型/深度/账号时清空旧值，
    绝不把旧引擎配置带到新引擎。所有校验均在写库前完成。
    """
    current = thread or {}
    original_engine = str(current.get('preferred_engine') or '').strip()
    chosen_engine = str(body.get('engine') or original_engine or 'agy').strip()
    _validate_engine(db, chosen_engine)
    switched = bool(original_engine and original_engine != chosen_engine)

    model = body.get('model') if 'model' in body else (
        '' if switched else str(current.get('preferred_model') or ''))
    effort = body.get('reasoning_effort') if 'reasoning_effort' in body else (
        '' if switched else str(current.get('preferred_effort') or ''))
    safe_model, safe_effort, _ = resolve_safe_model_choice(
        db, chosen_engine, str(model or ''), str(effort or ''))
    patch: dict[str, Any] = {}
    if 'engine' in body or 'model' in body or 'reasoning_effort' in body:
        patch.update(preferred_engine=chosen_engine, preferred_model=safe_model,
                     preferred_effort=safe_effort)
    elif switched:
        patch.update(preferred_engine=chosen_engine, preferred_model='', preferred_effort='')

    policy: dict[str, str] = {}
    if 'preferred_account_mode' in body or 'preferred_account' in body:
        policy = _account_config(db, body, chosen_engine, safe_model, safe_effort)
        patch.update(policy)
    elif switched:
        # 切引擎未带账号策略：连同旧账号锁一起清空，避免账号跨引擎误用。
        policy = {'preferred_account_mode': '', 'preferred_account': ''}
        patch.update(policy)

    effective = {
        'engine': chosen_engine,
        'model': safe_model if (not current or patch.get('preferred_model') is not None) else str(
            current.get('preferred_model') or ''),
        'effort': safe_effort if (not current or patch.get('preferred_effort') is not None) else str(
            current.get('preferred_effort') or ''),
        **policy,
    }
    return patch, effective


def _rollback_thread(db: HubDatabase, thread_id: str, snapshot: dict[str, Any]) -> dict[str, Any]:
    """把目标会话偏好恢复为操作前快照，供模型或执行模式写入后的规则失败回滚。"""
    restored = db.update_thread(
        thread_id, touch_updated_at=False, **{key: snapshot.get(key) for key in (
            'preferred_engine', 'preferred_model', 'preferred_effort',
            'preferred_account_mode', 'preferred_account', 'permission_mode')})
    return restored or dict(snapshot)


def _validate_attachment_items(raw: Any) -> list[dict]:
    """校验新上传附件清单，保持与普通消息一致的 Base64 对象格式。"""
    if raw is None:
        return []
    if not isinstance(raw, list) or not all(isinstance(item, dict) for item in raw):
        raise HTTPException(status_code=400, detail='附件格式错误')
    if len(raw) > 8:
        raise HTTPException(status_code=400, detail='每条消息支持 1 至 8 个附件')
    return raw


def _validate_relay_attachment_total(count: int, total_bytes: int) -> None:
    """接力附件沿用普通消息的数量与 200 MiB 合计上限。"""
    if count > 8:
        raise HTTPException(status_code=400, detail='每条消息支持 1 至 8 个附件')
    if total_bytes > attachments.LIMIT:
        raise HTTPException(
            status_code=413,
            detail=f'每条消息的附件合计不能超过 {attachments.LIMIT // (1024 * 1024)} MiB',
        )


def _save_new_attachments(workspace_dir: str, raw: Any, *,
                          staged_uploads: dict | None = None, existing_bytes: int = 0,
                          existing_count: int = 0) -> tuple[Path | None, list[dict]]:
    """落盘 Base64 或 multipart 新附件，并按合并后的数量与字节数校验。"""
    items = _validate_attachment_items(raw)
    if staged_uploads is None:
        if not items:
            return None, []
        new_count = len(items)
    else:
        files = staged_uploads.get('files') if isinstance(staged_uploads, dict) else None
        # 非法的 staged 结构交由 save_attachments 返回统一的格式错误。
        new_count = len(files) if isinstance(files, list) else 0
    _validate_relay_attachment_total(existing_count + new_count, existing_bytes)
    folder, metadata = save_attachments(
        Path(workspace_dir), items, protect=True,
        staged_uploads=staged_uploads, existing_bytes=existing_bytes,
    )
    return folder, metadata


def _authorize_attachment_workspace(db: HubDatabase, raw_path: Any) -> str:
    """附件落盘前复核既有目标工作区；空路径不得回退到进程当前目录。"""
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise HTTPException(status_code=403, detail='目标会话工作区无效')
    authorized = _authorize_workspace(db, raw_path)
    if not authorized:
        raise HTTPException(status_code=403, detail='目标会话工作区无效')
    return authorized


def _cleanup_new_upload(folder: Path | None) -> None:
    """删除本次失败请求的新上传目录，并释放临时活跃引用。"""
    if folder is not None:
        shutil.rmtree(folder, ignore_errors=True)
        release_upload_dirs([folder])


def _kept_relay_attachments(workspace_dir: str, existing: list[dict], keep_raw: Any,
                            ) -> tuple[list[dict], int]:
    """筛选保留附件并按真实文件大小计算字节数，避免元数据 size 绕过限额。"""
    if keep_raw is None:
        kept = list(existing)
    else:
        if not isinstance(keep_raw, list):
            raise HTTPException(status_code=400, detail='keep_attachments 必须是列表')
        keep_paths: list[str] = []
        for item in keep_raw:
            rel_path = item if isinstance(item, str) else item.get('rel_path') if isinstance(item, dict) else None
            if not isinstance(rel_path, str) or not rel_path.strip():
                raise HTTPException(status_code=400, detail='keep_attachments 格式错误')
            keep_paths.append(rel_path.strip())
        by_path = {item.get('rel_path'): item for item in existing if isinstance(item, dict)}
        kept = [by_path[path] for path in dict.fromkeys(keep_paths) if path in by_path]
    try:
        validated = validate_existing_attachments(workspace_dir, kept, touch=False)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        existing_bytes = sum(
            upload_path(Path(workspace_dir), item['rel_path']).stat().st_size
            for item in validated
        )
    except (OSError, HTTPException) as exc:
        raise HTTPException(
            status_code=400, detail='原附件文件已不存在或路径无效，请移除后再重发',
        ) from exc
    _validate_relay_attachment_total(len(validated), existing_bytes)
    return validated, existing_bytes


def _combine_relay_attachments(workspace_dir: str, existing: list[dict], keep_raw: Any,
                               new_metadata: list[dict]) -> list[dict]:
    """按当前规则已有附件过滤保留项，再联合新增附件校验数量与字节数。"""
    kept, existing_bytes = _kept_relay_attachments(workspace_dir, existing, keep_raw)
    combined = [*kept, *new_metadata]
    if not combined:
        return []
    _validate_relay_attachment_total(
        len(combined), existing_bytes + sum(int(item.get('size') or 0) for item in new_metadata),
    )
    return combined


async def _relay_body(request: Request) -> dict[str, Any]:
    """接力请求复用普通附件请求读取器，统一大附件限额与错误提示。"""
    return await read_attachment_request(request)


async def _object_body(request: Request) -> dict[str, Any]:
    """读取 JSON 对象请求体，空请求体按空对象处理。"""
    try:
        value = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail='请求体必须是有效 JSON') from exc
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail='请求体必须是 JSON 对象')
    return value


def _clean_watch_ids(raw: Any) -> list[str]:
    """清洗上游会话 ID 列表：转字符串、去空白、丢弃空串并保序去重。"""
    if raw is None:
        return []
    items = raw if isinstance(raw, (list, tuple, set)) else [raw]
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        wid = str(item or '').strip()
        if wid and wid not in seen:
            seen.add(wid)
            out.append(wid)
    return out


def _require_thread(db: HubDatabase, thread_id: str, *, label: str = '会话') -> dict[str, Any]:
    """按主键读取会话，不存在时抛 404。"""
    thread = db.get_thread(thread_id)
    if thread is None:
        raise HTTPException(status_code=404, detail=f'{label}不存在: {thread_id}')
    return thread


def _require_owned_relay(db: HubDatabase, thread_id: str, relay_id: str) -> dict[str, Any]:
    """读取接力规则并校验其目标会话归属，不匹配或不存在时抛 404。"""
    relay = db.get_thread_relay(relay_id)
    if relay is None or str(relay.get('target_thread_id') or '') != thread_id:
        raise HTTPException(status_code=404, detail='接力规则不存在')
    return relay


def _thread_titles(db: HubDatabase, thread_ids: list[str]) -> dict[str, str]:
    """批量读取会话标题映射，缺失会话不进映射。"""
    titles: dict[str, str] = {}
    for tid in dict.fromkeys(tid for tid in thread_ids if tid):
        try:
            thread = db.get_thread(tid)
        except Exception:
            thread = None
        if thread:
            titles[tid] = str(thread.get('title') or tid)
    return titles


def _opt_str(value: Any) -> str | None:
    """可选字符串字段：None 或空白串统一按未提供处理。"""
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _explicit_str(body: dict[str, Any], key: str) -> str | None:
    """保留字段存在性：缺省返回 None 供上层继承，显式空值返回空串以清空配置。"""
    if key not in body:
        return None
    value = body[key]
    return '' if value is None else str(value).strip()


def _watch_titles_list(db: HubDatabase, watch_ids: list[Any]) -> list[str]:
    """按盯守顺序解析上游中文标题，缺失会话回退为原始 ID（与侧栏口径一致）。"""
    titles: list[str] = []
    for wid in watch_ids or []:
        try:
            upstream = db.get_thread(str(wid))
        except Exception:
            upstream = None
        titles.append(str((upstream or {}).get('title') or wid))
    return titles


def _relay_with_watch_titles(db: HubDatabase, relay: dict[str, Any]) -> dict[str, Any]:
    """浅拷贝接力规则并附加 watch_titles 上游中文标题列表。"""
    out = dict(relay)
    out['watch_titles'] = _watch_titles_list(db, out.get('watch_thread_ids') or [])
    return out


def _waiting_relay_overlay(db: HubDatabase, thread_id: str):
    """目标会话的等待接力摘要（含 watch_titles，与侧栏快照结构完全一致），无则 None。"""
    try:
        summary = db.list_waiting_relay_summary_map().get(str(thread_id))
    except Exception:
        summary = None
    if not summary:
        return None
    return dict(summary, watch_titles=_watch_titles_list(db, summary.get('watch_thread_ids') or []))


def _push_when_done_flag(db: HubDatabase, thread_id: str) -> bool:
    """目标会话是否开启“跑完推我”提醒。"""
    try:
        row = db.get_thread_reminder(str(thread_id))
    except Exception:
        row = None
    return bool(row and row.get('push_when_done'))


def _decorate_relay_payload(db: HubDatabase, relay: dict[str, Any],
                            target_thread: dict[str, Any] | None = None) -> dict[str, Any]:
    """组装接力响应：relay 附 watch_titles；target_thread 附 waiting_relay 与 push_when_done。"""
    payload: dict[str, Any] = {'relay': _relay_with_watch_titles(db, relay)}
    if target_thread is not None:
        thread = dict(target_thread)
        tid = str(thread.get('id') or '')
        thread['waiting_relay'] = _waiting_relay_overlay(db, tid)
        thread['push_when_done'] = _push_when_done_flag(db, tid)
        payload['target_thread'] = thread
    return payload


def _allowed_workspaces(db: HubDatabase) -> list[dict[str, Any]]:
    custom = db.get_setting('custom_workspaces')
    try:
        return merge_workspaces(custom if isinstance(custom, list) else None)
    except ValueError:
        return [dict(ws) for ws in DEFAULT_WORKSPACES]


def _authorize_workspace(db: HubDatabase, raw_path: str | None) -> str | None:
    try:
        return authorize_workspace(raw_path, _allowed_workspaces(db))
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc


def _create_relay_with_new_target(
    db: HubDatabase,
    watch_ids: list[str],
    prompt: str,
    *,
    trigger_on: str,
    handoff_mode: str,
    auto_accept: bool,
    title: str | None = None,
    workspace_dir: str | None = None,
    engine: str | None = None,
    model: str | None = None,
    reasoning_effort: str | None = None,
    preferred_account_mode: str | None = None,
    preferred_account: str | None = None,
    permission_mode: str | None = None,
    exit_mode: str | None = None,
    attachments: list[dict] | None = None,
    staged_uploads: dict | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """以 watch_ids 为上游集合新建下游目标会话并绑定接力规则，返回 (relay, target_thread)。

    配置字段优先使用调用方显式传入值，未传则继承首个上游会话的偏好；模型经
    resolve_safe_model_choice 清洗（阻断占位/失效模型扩散到新会话）。只有目标
    引擎与首个上游一致时才继承模型/深度/账号，切引擎不串用旧配置。建规则
    失败时回滚新建的下游会话，避免留下孤儿会话。
    """
    upstream = db.get_thread(watch_ids[0]) or {}
    upstream_engine = str(upstream.get('preferred_engine') or '').strip()
    chosen_engine = (engine or upstream_engine or 'agy').strip()
    inherit_model = chosen_engine == upstream_engine
    raw_model = model if model is not None else (
        str(upstream.get('preferred_model') or '') if inherit_model else '')
    raw_effort = reasoning_effort if reasoning_effort is not None else (
        str(upstream.get('preferred_effort') or '') if inherit_model else '')
    config_body: dict[str, Any] = {'engine': chosen_engine, 'model': raw_model,
                                   'reasoning_effort': raw_effort}
    # 只有同引擎继承或调用方显式指定时才带账号策略，切引擎默认清空。
    if preferred_account_mode is not None:
        config_body['preferred_account_mode'] = preferred_account_mode
        config_body['preferred_account'] = preferred_account or ''
    elif preferred_account is not None:
        config_body['preferred_account'] = preferred_account
    elif inherit_model:
        config_body['preferred_account_mode'] = str(upstream.get('preferred_account_mode') or '')
        config_body['preferred_account'] = str(upstream.get('preferred_account') or '')
    else:
        config_body['preferred_account_mode'] = ''
        config_body['preferred_account'] = ''
    _validate_engine(db, chosen_engine)
    safe_model, safe_effort, _changed = resolve_safe_model_choice(
        db, chosen_engine, str(raw_model or ''), str(raw_effort or ''))
    # 复用统一账号校验（显式模式或固定账号才检查绑定，普通 auto 不误伤）。
    policy = _account_config(db, config_body, chosen_engine, safe_model, safe_effort)
    mode = policy['preferred_account_mode']
    account = policy['preferred_account']
    # 显式模式严格校验；缺省继承首个上游，历史脏值统一回落 auto。
    if permission_mode is not None:
        resolved_permission_mode = _validate_permission_mode(permission_mode)
    else:
        try:
            resolved_permission_mode = _validate_permission_mode(upstream.get('permission_mode'))
        except ValueError:
            resolved_permission_mode = 'auto'
    target_workspace = _authorize_workspace(
        db, (workspace_dir or str(upstream.get('workspace_dir') or '')).strip() or None)
    options: dict[str, Any] = dict(
        title=title or ('接力 · ' + str(upstream.get('title') or watch_ids[0])[:80]),
        workspace_dir=target_workspace,
        preferred_engine=chosen_engine,
        preferred_model=safe_model,
        preferred_effort=safe_effort,
        preferred_exit=(exit_mode or str(upstream.get('preferred_exit') or '') or 'auto').strip(),
        permission_mode=resolved_permission_mode,
    )
    # 精简单测的假 db 可能仍使用旧签名；仅在支持时透传账号锁字段。
    try:
        if {'preferred_account_mode', 'preferred_account'} <= set(inspect.signature(db.create_thread).parameters):
            options.update(preferred_account_mode=mode, preferred_account=account)
    except (TypeError, ValueError):
        pass
    target_thread = db.create_thread(**options)
    folder: Path | None = None
    try:
        # 必须先确定并授权目标工作区，才能落盘附件；失败时连同新会话一起回滚。
        attachment_workspace = str(target_thread.get('workspace_dir') or '')
        if attachments or staged_uploads is not None:
            attachment_workspace = _authorize_attachment_workspace(db, attachment_workspace)
        folder, saved = _save_new_attachments(
            attachment_workspace, attachments, staged_uploads=staged_uploads,
        )
        relay_options: dict[str, Any] = {}
        if saved:
            try:
                if 'attachments' in inspect.signature(db.create_thread_relay).parameters:
                    relay_options['attachments'] = saved
            except (TypeError, ValueError):
                pass
        relay = db.create_thread_relay(
            str(target_thread['id']), watch_ids, prompt,
            trigger_on=trigger_on, auto_accept_recommended=auto_accept,
            handoff_mode=handoff_mode, **relay_options)
    except BaseException:
        _cleanup_new_upload(folder)
        db.delete_thread(str(target_thread['id']))
        raise
    if folder is not None:
        # 数据库已提交，后续由 waiting/blocked 接力引用扫描接管保护。
        release_upload_dirs([folder])
    return relay, target_thread


def _broadcast_relay_change(db: HubDatabase, service: ThreadRelayService | None,
                             relay: dict[str, Any], *, reason: str) -> None:
    """创建/编辑/取消后广播完整摘要并推进目标缓存，旁路失败不影响接口。"""
    builder = getattr(service, '_build_relay_event_payload', None) if service is not None else None
    if callable(builder):
        try:
            payload = builder(relay)
        except Exception:
            payload = {}
    else:
        payload = {}
    if not payload:
        # 无服务或旧测试替身缺少组装方法时仍保证字段完整。
        payload = {
            'id': str(relay.get('id') or ''), 'relay_id': str(relay.get('id') or ''),
            'target_thread_id': str(relay.get('target_thread_id') or ''),
            'watch_thread_ids': list(relay.get('watch_thread_ids') or []),
            'watch_titles': _watch_titles_list(db, relay.get('watch_thread_ids') or []),
            'completed_ids': list(relay.get('completed_ids') or []),
            'failed_ids': list(relay.get('failed_ids') or []),
            'trigger_on': str(relay.get('trigger_on') or ''),
            'auto_accept_recommended': bool(relay.get('auto_accept_recommended')),
            'status': str(relay.get('status') or ''),
            'prompt_preview': str(relay.get('prompt') or '')[:80],
            'last_error': str(relay.get('last_error') or ''),
        }
    broadcaster = getattr(service, '_broadcast_relay_updated', None) if service is not None else None
    if callable(broadcaster):
        broadcaster([payload], reason=reason)
        bump = getattr(service, '_bump_target_thread', None)
        if callable(bump):
            bump(relay)
        else:
            runner = getattr(service, 'runner', None)
            target_id = str(relay.get('target_thread_id') or '')
            bump_runner = getattr(runner, 'bump_thread_state', None)
            if target_id and callable(bump_runner):
                try:
                    bump_runner(target_id)
                except Exception:
                    pass
        return
    runner = getattr(service, 'runner', None)
    broadcast = getattr(runner, 'broadcast_global', None)
    if callable(broadcast):
        try:
            broadcast({'type': 'relay_updated', 'reason': reason, 'relays': [payload]})
        except Exception:
            pass
    bump = getattr(runner, 'bump_thread_state', None)
    target_id = str(relay.get('target_thread_id') or '')
    if target_id and callable(bump):
        try:
            bump(target_id)
        except Exception:
            pass


def register_relay_routes(app: FastAPI, db: HubDatabase, relay_service: ThreadRelayService | None) -> None:
    """注册接力规则的列表、创建、编辑、取消与立即触发共 6 个路由。"""

    @app.get('/api/relays')
    async def list_relays(status: str | None = None, target_thread_id: str | None = None,
                          watch_thread_id: str | None = None):
        """列出接力规则（可按状态/目标/盯守上游过滤）并附会话标题映射。"""
        relays = db.list_thread_relays(
            status=status or None,
            target_thread_id=target_thread_id or None,
            watch_thread_id=watch_thread_id or None,
        )
        ids: list[str] = []
        for relay in relays:
            ids.append(str(relay.get('target_thread_id') or ''))
            ids.extend(str(w) for w in (relay.get('watch_thread_ids') or []))
        return {'relays': relays, 'titles': _thread_titles(db, ids)}

    @app.get('/api/threads/{thread_id}/relays')
    async def list_thread_relays(thread_id: str):
        """列出以该会话为目标或为上游的全部接力规则（合并去重）。"""
        merged: dict[str, dict[str, Any]] = {}
        for relay in db.list_thread_relays(target_thread_id=thread_id):
            merged[str(relay['id'])] = relay
        for relay in db.list_thread_relays(watch_thread_id=thread_id):
            merged.setdefault(str(relay['id']), relay)
        relays = list(merged.values())
        ids: list[str] = [thread_id]
        for relay in relays:
            ids.append(str(relay.get('target_thread_id') or ''))
            ids.extend(str(w) for w in (relay.get('watch_thread_ids') or []))
        return {'relays': relays, 'titles': _thread_titles(db, ids)}

    @app.post('/api/relays')
    async def create_relay(request: Request):
        """空白新对话快捷创建接力：由后端新建下游目标会话并绑定等待规则。

        请求体 { create_target: true, watch_thread_ids, prompt, ... }，配置字段
        （engine/model/reasoning_effort/workspace_dir/permission_mode/exit_mode/title）
        显式传入优先，未传则继承首个上游会话的偏好。
        """
        body = await _relay_body(request)
        staged_uploads = body.get('_staged_uploads')
        try:
            if not body.get('create_target'):
                raise HTTPException(status_code=400, detail='create_target 必须为 true（本接口面向空白新对话）')
            prompt = str(body.get('prompt') or '').strip()
            attachments = _validate_attachment_items(body.get('attachments'))
            if not prompt and (attachments or staged_uploads is not None):
                prompt = '请查看附件。'
            if not prompt:
                raise HTTPException(status_code=400, detail='prompt 不能为空')
            watch_ids = _clean_watch_ids(body.get('watch_thread_ids'))
            if not watch_ids:
                raise HTTPException(status_code=400, detail='watch_thread_ids 不能为空')
            for wid in watch_ids:
                _require_thread(db, wid, label='上游会话')
            try:
                relay, target_thread = _create_relay_with_new_target(
                    db, watch_ids, prompt,
                    trigger_on=str(body.get('trigger_on') or 'done').strip(),
                    handoff_mode=str(body.get('handoff_mode') or 'none').strip(),
                    auto_accept=bool(body.get('auto_accept_recommended')),
                    title=_opt_str(body.get('title')),
                    workspace_dir=_opt_str(body.get('workspace_dir')),
                    engine=_opt_str(body.get('engine')),
                    model=_explicit_str(body, 'model'),
                    reasoning_effort=_explicit_str(body, 'reasoning_effort'),
                    preferred_account_mode=body.get('preferred_account_mode'),
                    preferred_account=body.get('preferred_account'),
                    permission_mode=body.get('permission_mode'),
                    exit_mode=_opt_str(body.get('exit_mode')),
                    attachments=attachments,
                    staged_uploads=staged_uploads)
            except ValueError as exc:
                # 环校验失败或枚举字段非法等业务校验错误统一返回 400（新建会话已回滚）。
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            payload = _decorate_relay_payload(db, relay, target_thread)
            _broadcast_relay_change(db, relay_service, relay, reason='created')
            return payload
        finally:
            cleanup_staged_uploads(body)

    @app.post('/api/threads/{thread_id}/relays')
    async def create_thread_relay(thread_id: str, request: Request):
        """创建接力规则。

        - 常规模式：thread_id 为下游目标会话，body 传 watch_thread_ids + prompt；
        - 快捷模式 create_target=true：thread_id 作为上游之一（合并可选额外
          watch_thread_ids），后端自动新建继承工作区与偏好的下游会话并绑定规则。
        """
        body = await _relay_body(request)
        staged_uploads = body.get('_staged_uploads')
        try:
            prompt = str(body.get('prompt') or '').strip()
            attachments = _validate_attachment_items(body.get('attachments'))
            if not prompt and (attachments or staged_uploads is not None):
                prompt = '请查看附件。'
            if not prompt:
                raise HTTPException(status_code=400, detail='prompt 不能为空')
            trigger_on = str(body.get('trigger_on') or 'done').strip()
            handoff_mode = str(body.get('handoff_mode') or 'none').strip()
            auto_accept = bool(body.get('auto_accept_recommended'))
            raw_watch = _clean_watch_ids(body.get('watch_thread_ids'))

            try:
                if body.get('create_target'):
                    # 快捷接力：thread_id 为上游，复用共享装配函数新建下游会话。
                    _require_thread(db, thread_id, label='上游会话')
                    for wid in raw_watch:
                        _require_thread(db, wid, label='上游会话')
                    watch_ids = _clean_watch_ids([thread_id, *raw_watch])
                    relay, target_thread = _create_relay_with_new_target(
                        db, watch_ids, prompt,
                        trigger_on=trigger_on, handoff_mode=handoff_mode,
                        auto_accept=auto_accept,
                        title=_opt_str(body.get('title')),
                        workspace_dir=_opt_str(body.get('workspace_dir')),
                        engine=_opt_str(body.get('engine')),
                        model=_explicit_str(body, 'model'),
                        reasoning_effort=_explicit_str(body, 'reasoning_effort'),
                        preferred_account_mode=body.get('preferred_account_mode'),
                        preferred_account=body.get('preferred_account'),
                        permission_mode=body.get('permission_mode'),
                        exit_mode=_opt_str(body.get('exit_mode')),
                        attachments=attachments,
                        staged_uploads=staged_uploads)
                    payload = _decorate_relay_payload(db, relay, target_thread)
                    _broadcast_relay_change(db, relay_service, relay, reason='created')
                    return payload

                # 常规模式：thread_id 为下游目标会话。模型、执行模式与规则字段先全部校验，再写库。
                target_thread = _require_thread(db, thread_id, label='目标会话')
                if not raw_watch:
                    raise HTTPException(status_code=400, detail='watch_thread_ids 不能为空')
                for wid in raw_watch:
                    _require_thread(db, wid, label='上游会话')
                model_patch: dict[str, Any] = {}
                if any(key in body for key in _MODEL_FIELDS):
                    try:
                        model_patch, _choice = _model_config(db, body, target_thread)
                    except ValueError as exc:
                        raise HTTPException(status_code=400, detail=str(exc)) from exc
                thread_patch = dict(model_patch)
                if body.get('permission_mode') is not None:
                    thread_patch['permission_mode'] = _validate_permission_mode(body['permission_mode'])
                snapshot = dict(target_thread)
                attachment_workspace = str(target_thread.get('workspace_dir') or '')
                if attachments or staged_uploads is not None:
                    attachment_workspace = _authorize_attachment_workspace(db, attachment_workspace)
                folder: Path | None = None
                try:
                    if thread_patch:
                        updated_thread = db.update_thread(thread_id, touch_updated_at=False, **thread_patch)
                        if updated_thread is None:
                            raise HTTPException(status_code=404, detail='目标会话不存在')
                        target_thread = updated_thread
                    folder, saved = _save_new_attachments(
                        attachment_workspace, attachments, staged_uploads=staged_uploads,
                    )
                    relay_options: dict[str, Any] = {}
                    if saved:
                        try:
                            if 'attachments' in inspect.signature(db.create_thread_relay).parameters:
                                relay_options['attachments'] = saved
                        except (TypeError, ValueError):
                            pass
                    relay = db.create_thread_relay(
                        thread_id, raw_watch, prompt,
                        trigger_on=trigger_on, auto_accept_recommended=auto_accept,
                        handoff_mode=handoff_mode, **relay_options)
                except BaseException:
                    # 规则或附件失败时恢复目标会话原偏好（含执行模式），并清理新上传目录。
                    _cleanup_new_upload(folder)
                    if thread_patch:
                        target_thread = _rollback_thread(db, thread_id, snapshot)
                    raise
                if folder is not None:
                    release_upload_dirs([folder])
                payload = _decorate_relay_payload(db, relay, db.get_thread(thread_id))
                _broadcast_relay_change(db, relay_service, relay, reason='created')
                return payload
            except HTTPException:
                raise
            except ValueError as exc:
                # 环校验失败或枚举字段非法等业务校验错误统一返回 400。
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        finally:
            cleanup_staged_uploads(body)

    @app.patch('/api/threads/{thread_id}/relays/{relay_id}')
    async def update_thread_relay(thread_id: str, relay_id: str, request: Request):
        """编辑等待中接力的规则、目标会话模型与执行模式，两者作为一次操作校验和回滚。"""
        relay = _require_owned_relay(db, thread_id, relay_id)
        if str(relay.get('status') or '') != 'waiting':
            raise HTTPException(status_code=400, detail='仅等待中的接力可编辑')
        body = await _relay_body(request)
        staged_uploads = body.get('_staged_uploads')
        try:
            fields: dict[str, Any] = {}
            for key in _EDITABLE_FIELDS:
                if key in body and body[key] is not None:
                    fields[key] = body[key]
            has_attachment_update = (
                'keep_attachments' in body or 'new_attachments' in body
                or staged_uploads is not None
            )
            if (not fields and not any(key in body for key in _MODEL_FIELDS)
                    and body.get('permission_mode') is None and not has_attachment_update):
                raise HTTPException(status_code=400, detail='没有可更新的字段')
            if 'prompt' in fields and not str(fields['prompt']).strip():
                raise HTTPException(status_code=400, detail='prompt 不能为空')
            if 'watch_thread_ids' in fields:
                cleaned = _clean_watch_ids(fields['watch_thread_ids'])
                if not cleaned:
                    raise HTTPException(status_code=400, detail='watch_thread_ids 不能为空')
                for wid in cleaned:
                    _require_thread(db, wid, label='上游会话')
                fields['watch_thread_ids'] = cleaned
            target_thread = _require_thread(db, thread_id, label='目标会话')
            thread_patch: dict[str, Any] = {}
            if any(key in body for key in _MODEL_FIELDS):
                try:
                    thread_patch, _choice = _model_config(db, body, target_thread)
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from exc
            if body.get('permission_mode') is not None:
                try:
                    thread_patch['permission_mode'] = _validate_permission_mode(body['permission_mode'])
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from exc
            # 附件读取、落盘与联合校验均先于目标偏好写入，失败时无需半更新。
            new_attachments = _validate_attachment_items(body.get('new_attachments'))
            attachment_workspace = ''
            kept: list[dict] = []
            existing_bytes = 0
            if has_attachment_update:
                attachment_workspace = _authorize_attachment_workspace(
                    db, target_thread.get('workspace_dir'))
                kept, existing_bytes = _kept_relay_attachments(
                    attachment_workspace,
                    list(relay.get('attachments') or []),
                    body.get('keep_attachments'),
                )
            folder: Path | None = None
            try:
                folder, saved = _save_new_attachments(
                    attachment_workspace, new_attachments,
                    staged_uploads=staged_uploads,
                    existing_bytes=existing_bytes, existing_count=len(kept),
                )
                if has_attachment_update:
                    fields['attachments'] = _combine_relay_attachments(
                        attachment_workspace, kept, None, saved)
            except BaseException:
                _cleanup_new_upload(folder)
                raise
            snapshot = dict(target_thread)
            try:
                if thread_patch:
                    updated_thread = db.update_thread(thread_id, touch_updated_at=False, **thread_patch)
                    if updated_thread is None:
                        _cleanup_new_upload(folder)
                        raise HTTPException(status_code=404, detail='目标会话不存在')
                    target_thread = updated_thread
                updated = db.update_thread_relay(relay_id, **fields)
            except ValueError as exc:
                _cleanup_new_upload(folder)
                if thread_patch:
                    target_thread = _rollback_thread(db, thread_id, snapshot)
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            except BaseException:
                _cleanup_new_upload(folder)
                if thread_patch:
                    _rollback_thread(db, thread_id, snapshot)
                raise
            if updated is None:
                _cleanup_new_upload(folder)
                if thread_patch:
                    _rollback_thread(db, thread_id, snapshot)
                raise HTTPException(status_code=404, detail='接力规则不存在')
            if folder is not None:
                release_upload_dirs([folder])
            updated_payload = _relay_with_watch_titles(db, updated)
            _broadcast_relay_change(db, relay_service, updated, reason='updated')
            payload = _decorate_relay_payload(db, updated, db.get_thread(thread_id) or target_thread)
            return payload
        finally:
            cleanup_staged_uploads(body)

    @app.delete('/api/threads/{thread_id}/relays/{relay_id}')
    async def cancel_thread_relay(thread_id: str, relay_id: str):
        """取消等待中的接力规则（waiting/blocked 均可取消）。"""
        _require_owned_relay(db, thread_id, relay_id)
        cancelled = db.cancel_thread_relay(relay_id)
        if cancelled is None:
            raise HTTPException(status_code=404, detail='接力规则不存在或已结束，无法取消')
        _broadcast_relay_change(db, relay_service, cancelled, reason='cancelled')
        return {'ok': True, 'relay': cancelled}

    @app.post('/api/threads/{thread_id}/relays/{relay_id}/trigger-now')
    async def trigger_relay_now(thread_id: str, relay_id: str):
        """立即强制触发：不等上游结束、基于当前快照直接唤醒下游会话。"""
        if relay_service is None:
            raise HTTPException(status_code=503, detail='接力引擎服务尚未配置')
        _require_owned_relay(db, thread_id, relay_id)
        try:
            return await relay_service.trigger_relay_now(relay_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
