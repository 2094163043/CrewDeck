# -*- coding: utf-8 -*-
"""Agent OS 集中 REST 路由（记忆 / 审批闸门 / 动态空间 / 事件触发器 / 连接器凭据）。

本模块仿照 relay_routes.py 的工厂注册风格，把五组 Agent OS 能力以
register_agent_os_routes(app, db, ...) 一次性挂载到 FastAPI 应用：

- 组 1 /api/memories     ：跨会话长期记忆的 CRUD + 显式记忆提炼（memory_core）；
- 组 2 /api/approvals    ：动作级审批闸门（action_gate），批准 / 拒绝 / 过期清理；
- 组 3 /api/spaces       ：动态项目空间与结构化卡片（spaces_core）；
- 组 4 /api/events       ：事件触发器 CRUD + 立即测试 + webhook 回调（event_connectors）；
- 组 5 /api/connectors   ：凭据隔离库脱敏读写 + 受控发信申请（connector_vault）。

安全红线：
- 记忆写入一律过 memory_core.normalize_memory_payload 敏感凭据护栏，命中即 400；
- 凭据接口只回显 list_masked() 脱敏清单，任何路径都不回传明文密钥；
- web_watch 触发器建 / 改时强制 validate_safe_public_url SSRF 校验，不安全即 400；
- webhook 回调验签由 event_mgr.handle_webhook 完成，失败映射 401/403；
- send-email-request 绝不直发，强制走 action_gate.request_approval 审批闸门。
"""
from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Callable

from fastapi import FastAPI, HTTPException, Request

from . import config
from .action_gate import VALID_ACTION_TYPES, ActionGateManager
from .connector_vault import ConnectorVault
from .db import HubDatabase
from .event_connectors import VALID_TRIGGER_TYPES, validate_safe_public_url
from .memory_core import (
    capture_explicit_memories,
    extract_explicit_memories,
    normalize_memory_payload,
)
from .spaces_core import (
    ALLOWED_CARD_TYPES,
    ALLOWED_COLORS,
    ALLOWED_ICONS,
    SpacesManager,
    normalize_card_data,
)

# 连接器凭据 key 的合法格式白名单：字母数字点下划线连字符，1~64 位。
_SECRET_KEY_RE = re.compile(r'^[a-zA-Z0-9._-]{1,64}$')

# chromium 候选路径口径与 event_connectors._resolve_chromium_bin 保持一致。
_CHROMIUM_CANDIDATES = (
    Path(config.APP_ROOT) / 'bin' / 'chromium',
    Path('/tmp/chromium'),
)

# 空间 PATCH 允许编辑的字段白名单（与 db.update_space 的白名单对齐）。
_SPACE_EDITABLE_FIELDS = (
    'name', 'icon', 'color_token', 'description', 'goal', 'workspace_dir',
    'default_engine', 'default_model', 'pinned', 'archived', 'sort_order',
)

# 触发器 PATCH 允许编辑的字段白名单（与 db.update_event_trigger 的白名单对齐）。
_TRIGGER_EDITABLE_FIELDS = (
    'name', 'space_id', 'trigger_type', 'enabled', 'config', 'prompt_template',
    'target_thread_id', 'thread_mode', 'engine', 'model', 'permission_mode',
    'require_approval_for_writes', 'poll_interval_sec',
)


async def _object_body(request: Request) -> dict[str, Any]:
    """读取 JSON 对象请求体，空请求体按空对象处理，非法时抛 400。"""
    try:
        value = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail='请求体必须是有效 JSON') from exc
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail='请求体必须是 JSON 对象')
    return value


def _as_bool(value: Any, default: bool = False) -> bool:
    """宽松布尔解析：true/1/yes 视为真，false/0/no 视为假，其余按默认值。"""
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    text = str(value).strip().lower()
    if text in ('true', '1', 'yes', 'on'):
        return True
    if text in ('false', '0', 'no', 'off', ''):
        return False
    return default


def _detect_chromium() -> tuple[bool, str]:
    """探测无头渲染二进制是否可用：命中第一个可执行文件返回 (True, 路径)。"""
    for candidate in _CHROMIUM_CANDIDATES:
        try:
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return True, str(candidate)
        except OSError:
            continue
    return False, ''


def _approval_view(record: Any) -> Any:
    """透传审批 payload 中的风险解析 / allow_session_grant / diff_summary 摘要。"""
    if not isinstance(record, dict):
        return record
    out = dict(record)
    payload = out.get('payload') if isinstance(out.get('payload'), dict) else {}
    safety_detail = payload.get('safety_detail') if isinstance(payload.get('safety_detail'), dict) else {}
    diff_summary = payload.get('diff_summary') if isinstance(payload.get('diff_summary'), dict) else {}
    allow_session_grant = bool(payload.get('allow_session_grant', out.get('allow_session_grant', False)))
    session_rule_key = str(payload.get('session_rule_key') or out.get('session_rule_key') or '')
    risk_reason = str(payload.get('reason') or payload.get('risk_reason')
                      or out.get('risk_reason') or '')
    risk_level = str(out.get('risk_level') or payload.get('risk_level') or '')
    level = str(payload.get('level') or safety_detail.get('level') or '')
    out['allow_session_grant'] = allow_session_grant
    out['session_rule_key'] = session_rule_key
    out['diff_summary'] = diff_summary
    out['safety_detail'] = safety_detail
    out['risk_reason'] = risk_reason
    out['risk_parse'] = {
        'risk_level': risk_level,
        'level': level,
        'reason': risk_reason,
        'allow_session_grant': allow_session_grant,
        'session_rule_key': session_rule_key,
        'safety_detail': safety_detail,
        'diff_summary': diff_summary,
    }
    return out


def _scope_id_of(normalized: dict) -> str:
    """把归一化记忆载荷折叠成真实库的 scope_id（space→space_id，workspace→目录）。"""
    scope = str(normalized.get('scope') or 'global')
    if scope == 'space':
        return str(normalized.get('space_id') or '')
    if scope == 'workspace':
        return str(normalized.get('workspace_dir') or '')
    return ''


def register_agent_os_routes(
    app: FastAPI,
    db: HubDatabase,
    *,
    action_gate: Any = None,
    spaces_mgr: Any = None,
    event_mgr: Any = None,
    vault: Any = None,
    broadcast_fn: Callable[[dict], Any] | None = None,
) -> None:
    """注册 Agent OS 五组路由；未显式传入的依赖基于 db 安全构建默认实例。

    - action_gate / spaces_mgr 缺省时基于 db 构建（挂 broadcast_fn）；
    - vault 缺省时用默认 data/connector_vault.json 路径构建；
    - event_mgr 缺省时保持 None：依赖实时轮询的路由返回 503，其余照常可用。
    """
    if action_gate is None:
        action_gate = ActionGateManager(db, broadcast_fn=broadcast_fn)
    if spaces_mgr is None:
        spaces_mgr = SpacesManager(db, broadcast_fn=broadcast_fn)
    if vault is None:
        vault = ConnectorVault()

    def _broadcast(event: dict) -> None:
        """广播 WS 事件；广播失败不阻断接口主流程。"""
        if broadcast_fn is None:
            return
        try:
            broadcast_fn(event)
        except Exception:
            pass

    # ------------------------------------------------------------------
    # 组 1：跨会话长期记忆 /api/memories
    # ------------------------------------------------------------------

    @app.get('/api/memories')
    async def list_memories(
        scope: str | None = None,
        scope_id: str | None = None,
        category: str | None = None,
        q: str | None = None,
        enabled_only: str | None = None,
    ):
        """列出长期记忆：支持作用域 / 分类 / 关键词 / 启用态过滤。"""
        enabled: bool | None = None
        if enabled_only is not None:
            enabled = _as_bool(enabled_only, default=False) or None
            if enabled_only.strip().lower() in ('false', '0', 'no'):
                enabled = False
        items = db.list_user_memories(
            scope=scope or None,
            scope_id=scope_id or None,
            category=category or None,
            enabled=enabled,
            query=q or '',
        )
        return {'ok': True, 'items': items}

    @app.post('/api/memories')
    async def create_memory(request: Request):
        """新建长期记忆：先过敏感凭据护栏，命中即 400，绝不落库。"""
        body = await _object_body(request)
        try:
            normalized = normalize_memory_payload(body)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        scope_id = _scope_id_of(normalized)
        try:
            item = db.create_user_memory(
                str(normalized.get('content') or ''),
                scope=str(normalized.get('scope') or 'global'),
                scope_id=scope_id,
                category=str(normalized.get('category') or 'fact'),
                title=str(normalized.get('title') or ''),
                source_thread_id=str(body.get('thread_id') or ''),
                confidence=float(normalized.get('confidence', 1.0)),
                pinned=bool(normalized.get('pinned')),
                enabled=bool(normalized.get('enabled', True)),
            )
        except TypeError:
            # 兼容 space_id / workspace_dir 关键字形态的假桩契约。
            item = db.create_user_memory(
                scope=str(normalized.get('scope') or 'global'),
                space_id=str(normalized.get('space_id') or ''),
                workspace_dir=str(normalized.get('workspace_dir') or ''),
                category=str(normalized.get('category') or 'fact'),
                title=str(normalized.get('title') or ''),
                content=str(normalized.get('content') or ''),
                pinned=bool(normalized.get('pinned')),
                confidence=float(normalized.get('confidence', 1.0)),
            )
        _broadcast({'type': 'memory_update'})
        return {'ok': True, 'item': item}

    @app.post('/api/memories/extract')
    async def extract_memories(request: Request):
        """显式记忆提炼：识别「记住：… / 以后都…」句式，save=True 时落库。"""
        body = await _object_body(request)
        text = str(body.get('text') or '')
        candidates = extract_explicit_memories(text)
        saved: list[dict] = []
        if _as_bool(body.get('save')) and candidates:
            saved = capture_explicit_memories(
                db, text,
                thread_id=str(body.get('thread_id') or ''),
                space_id=str(body.get('space_id') or ''),
                workspace_dir=str(body.get('workspace_dir') or ''),
            )
            if saved:
                _broadcast({'type': 'memory_update'})
        return {'ok': True, 'candidates': candidates, 'saved': saved}

    @app.patch('/api/memories/{memory_id}')
    async def update_memory(memory_id: str, request: Request):
        """编辑长期记忆：合并既有内容后统一过敏感凭据护栏再落库。"""
        existing = db.get_user_memory(memory_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f'记忆不存在: {memory_id}')
        body = await _object_body(request)
        # 以既有记录为底、请求体覆盖，保证部分字段 PATCH 也能整体过护栏。
        merged: dict[str, Any] = {
            'scope': str(existing.get('scope') or 'global'),
            'category': str(existing.get('category') or 'fact'),
            'title': str(existing.get('title') or ''),
            'content': str(existing.get('content') or ''),
            'pinned': bool(existing.get('pinned')),
            'confidence': 1.0,
        }
        scope = merged['scope']
        if scope == 'space':
            merged['space_id'] = str(existing.get('scope_id') or '')
        elif scope == 'workspace':
            merged['workspace_dir'] = str(existing.get('scope_id') or '')
        for key in ('scope', 'category', 'title', 'content', 'space_id', 'workspace_dir'):
            if key in body and body[key] is not None:
                merged[key] = body[key]
        try:
            normalized = normalize_memory_payload(merged)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        fields: dict[str, Any] = {
            'scope': normalized['scope'],
            'scope_id': _scope_id_of(normalized),
            'category': normalized['category'],
            'title': normalized['title'],
            'content': normalized['content'],
        }
        if 'pinned' in body:
            fields['pinned'] = _as_bool(body.get('pinned'))
        if 'enabled' in body:
            fields['enabled'] = _as_bool(body.get('enabled'))
        if 'confidence' in body:
            fields['confidence'] = normalized['confidence']
        updated = db.update_user_memory(memory_id, **fields)
        if updated is None:
            raise HTTPException(status_code=404, detail=f'记忆不存在: {memory_id}')
        _broadcast({'type': 'memory_update'})
        return {'ok': True, 'item': updated}

    @app.delete('/api/memories/{memory_id}')
    async def delete_memory(memory_id: str):
        """删除单条长期记忆；不存在返回 404。"""
        if not db.delete_user_memory(memory_id):
            raise HTTPException(status_code=404, detail=f'记忆不存在: {memory_id}')
        _broadcast({'type': 'memory_update'})
        return {'ok': True, 'deleted': True}

    # ------------------------------------------------------------------
    # 组 2：动作级审批闸门 /api/approvals
    # ------------------------------------------------------------------

    @app.get('/api/approvals')
    async def list_approvals(
        status: str | None = None,
        space_id: str | None = None,
        thread_id: str | None = None,
        limit: int = 200,
    ):
        """列出审批单：先统一清理过期单，再按状态 / 空间 / 会话过滤。"""
        try:
            db.expire_stale_action_approvals()
        except Exception:
            pass  # 过期清理失败不阻断列表
        items = db.list_action_approvals(
            status=status or None,
            space_id=space_id or None,
            thread_id=thread_id or None,
            limit=max(1, min(int(limit), 500)),
        )
        try:
            pending_count = int(db.count_pending_action_approvals(space_id=space_id or None))
        except Exception:
            pending_count = 0
        return {'ok': True, 'items': [_approval_view(item) for item in items],
                'pending_count': pending_count}

    @app.get('/api/approvals/pending-count')
    async def approvals_pending_count(space_id: str | None = None):
        """查询待审批数量（可选按空间过滤）。"""
        try:
            pending_count = int(db.count_pending_action_approvals(space_id=space_id or None))
        except Exception:
            pending_count = 0
        return {'ok': True, 'pending_count': pending_count}

    @app.get('/api/approvals/{id_or_code}')
    async def get_approval_detail(id_or_code: str):
        """审批单详情：透传 payload 中的风险解析与允许会话授权摘要。"""
        record = None
        getter = getattr(db, 'get_action_approval', None)
        if callable(getter):
            try:
                record = getter(id_or_code)
            except Exception:
                record = None
        if record is None:
            try:
                for item in db.list_action_approvals(limit=500):
                    if str(item.get('id') or '') == id_or_code or str(item.get('short_code') or '') == id_or_code:
                        record = item
                        break
            except Exception:
                record = None
        if record is None:
            raise HTTPException(status_code=404, detail=f'审批单不存在: {id_or_code}')
        view = _approval_view(record)
        return {'ok': True, 'item': view, 'approval': view}

    @app.post('/api/approvals')
    async def create_approval(request: Request):
        """创建审批单：统一走 action_gate.request_approval（策略评估 + 脱敏落库）。"""
        body = await _object_body(request)
        action_type = str(body.get('action_type') or '').strip()
        title = str(body.get('title') or '').strip()
        if not action_type:
            raise HTTPException(status_code=400, detail='action_type 不能为空')
        if not title:
            raise HTTPException(status_code=400, detail='title 不能为空')
        try:
            record = action_gate.request_approval(
                action_type,
                title,
                summary=str(body.get('summary') or ''),
                payload=body.get('payload') if isinstance(body.get('payload'), dict) else {},
                risk_level=body.get('risk_level'),
                source_kind=str(body.get('source_kind') or 'chat'),
                thread_id=str(body.get('thread_id') or ''),
                space_id=str(body.get('space_id') or ''),
                ttl_sec=int(body['ttl_sec']) if body.get('ttl_sec') is not None else None,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        view = _approval_view(record)
        return {'ok': True, 'item': view, 'approval': view}

    @app.post('/api/approvals/{id_or_code}/approve')
    async def approve_approval(id_or_code: str, request: Request):
        """批准审批单：可选带执行器受控执行；防重放，重复决策幂等返回。"""
        body = await _object_body(request)
        grant_session = _as_bool(body.get('grant_session'), default=False)
        result = action_gate.approve(
            id_or_code,
            channel=str(body.get('channel') or 'web'),
            note=str(body.get('note') or ''),
            execute=_as_bool(body.get('execute'), default=True),
            grant_session=grant_session,
        )
        if not result.get('ok'):
            raise HTTPException(status_code=404, detail=str(result.get('error') or '审批单不存在'))
        approval = _approval_view(result.get('approval'))
        return {
            'ok': True,
            'item': approval,
            'approval': approval,
            'already_decided': bool(result.get('already_decided')),
            'executed': bool(result.get('executed')),
            'grant_session': grant_session,
        }

    @app.post('/api/approvals/{id_or_code}/reject')
    async def reject_approval(id_or_code: str, request: Request):
        """拒绝审批单：原子落 rejected，重复拒绝幂等返回。"""
        body = await _object_body(request)
        result = action_gate.reject(
            id_or_code,
            channel=str(body.get('channel') or 'web'),
            note=str(body.get('note') or ''),
        )
        if not result.get('ok'):
            raise HTTPException(status_code=404, detail=str(result.get('error') or '审批单不存在'))
        approval = _approval_view(result.get('approval'))
        return {
            'ok': True,
            'item': approval,
            'approval': approval,
            'already_decided': bool(result.get('already_decided')),
        }

    # ------------------------------------------------------------------
    # 组 3：动态项目空间 /api/spaces
    # ------------------------------------------------------------------

    def _require_space(space_id: str) -> dict[str, Any]:
        """按主键读取空间，不存在时抛 404。"""
        space = db.get_space(space_id)
        if space is None:
            raise HTTPException(status_code=404, detail=f'空间不存在: {space_id}')
        return space

    def _require_space_card(space_id: str, card_id: str) -> dict[str, Any]:
        """读取卡片并校验其归属空间，不匹配或不存在时抛 404。"""
        card = db.get_space_card(card_id)
        if card is None or str(card.get('space_id') or '') != str(space_id):
            raise HTTPException(status_code=404, detail='卡片不存在')
        return card

    @app.get('/api/spaces')
    async def list_spaces(include_archived: str | None = None):
        """列出全部空间并附侧栏聚合计数，同时返回受控图标 / 色板 / 卡片类型白名单。"""
        items = spaces_mgr.list_spaces_with_summary()
        if not _as_bool(include_archived):
            items = [item for item in items if not item.get('archived')]
        return {
            'ok': True,
            'items': items,
            'meta': {
                'icons': list(ALLOWED_ICONS),
                'colors': list(ALLOWED_COLORS),
                'card_types': list(ALLOWED_CARD_TYPES),
            },
        }

    @app.post('/api/spaces')
    async def create_space(request: Request):
        """创建空间：auto_cards=True（默认）按一句话目标自动装配初始卡片。"""
        body = await _object_body(request)
        name = str(body.get('name') or '').strip()
        if not name:
            raise HTTPException(status_code=400, detail='空间名称不能为空')
        icon = str(body.get('icon') or 'compass')
        color_token = str(body.get('color_token') or 'blue')
        # 非白名单标识一律回退默认值，与 spaces_core 的受控口径一致。
        if icon not in ALLOWED_ICONS:
            icon = 'compass'
        if color_token not in ALLOWED_COLORS:
            color_token = 'blue'
        goal = str(body.get('goal') or '')
        if _as_bool(body.get('auto_cards'), default=True):
            space = spaces_mgr.create_space_from_goal(
                name, goal,
                icon=icon,
                color_token=color_token,
                description=str(body.get('description') or ''),
                workspace_dir=str(body.get('workspace_dir') or ''),
                default_engine=str(body.get('default_engine') or ''),
                default_model=str(body.get('default_model') or ''),
            )
            cards = db.list_space_cards(str(space.get('id') or ''))
        else:
            # 只建空空间，不装配任何初始卡片。
            try:
                space = db.create_space(
                    name=name,
                    icon=icon,
                    color_token=color_token,
                    description=str(body.get('description') or ''),
                    goal=goal,
                    workspace_dir=str(body.get('workspace_dir') or ''),
                    default_engine=str(body.get('default_engine') or ''),
                    default_model=str(body.get('default_model') or ''),
                )
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            cards = []
        return {'ok': True, 'space': space, 'cards': cards}

    @app.get('/api/spaces/{space_id}')
    async def get_space_detail(space_id: str):
        """空间聚合详情：空间 + 卡片 + 会话 + 记忆 + 触发器 + 待审批数。"""
        detail = spaces_mgr.get_space_detail(space_id)
        if detail is None:
            raise HTTPException(status_code=404, detail=f'空间不存在: {space_id}')
        return {'ok': True, 'detail': detail}

    @app.patch('/api/spaces/{space_id}')
    async def update_space(space_id: str, request: Request):
        """编辑空间白名单字段；不存在返回 404。"""
        _require_space(space_id)
        body = await _object_body(request)
        fields = {
            key: body[key] for key in _SPACE_EDITABLE_FIELDS
            if key in body and body[key] is not None
        }
        if 'name' in fields and not str(fields['name']).strip():
            raise HTTPException(status_code=400, detail='空间名称不能为空')
        updated = db.update_space(space_id, **fields)
        if updated is None:
            raise HTTPException(status_code=404, detail=f'空间不存在: {space_id}')
        return {'ok': True, 'space': updated}

    @app.delete('/api/spaces/{space_id}')
    async def delete_space(space_id: str):
        """删除空间；不存在返回 404。"""
        if not db.delete_space(space_id):
            raise HTTPException(status_code=404, detail=f'空间不存在: {space_id}')
        return {'ok': True, 'deleted': True}

    @app.post('/api/spaces/{space_id}/cards')
    async def create_space_card(space_id: str, request: Request):
        """在空间内新建结构化卡片：数据先经 normalize_card_data 白名单规范化。"""
        _require_space(space_id)
        body = await _object_body(request)
        title = str(body.get('title') or '').strip()
        if not title:
            raise HTTPException(status_code=400, detail='卡片标题不能为空')
        card_type = str(body.get('card_type') or 'status')
        try:
            data = normalize_card_data(card_type, body.get('data'))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        try:
            card = db.create_space_card(
                space_id,
                title,
                card_type=card_type,
                subtitle=str(body.get('subtitle') or ''),
                data=data,
                sort_order=int(body['sort_order']) if body.get('sort_order') is not None else 0,
                pinned=_as_bool(body.get('pinned')),
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _broadcast({'type': 'space_card_update', 'space_id': space_id, 'card': card})
        return {'ok': True, 'card': card}

    @app.patch('/api/spaces/{space_id}/cards/{card_id}')
    async def update_space_card(space_id: str, card_id: str, request: Request):
        """编辑卡片：标题 / 副标题 / 数据 / 排序等；数据同样过白名单规范化。"""
        card = _require_space_card(space_id, card_id)
        body = await _object_body(request)
        fields: dict[str, Any] = {}
        for key in ('title', 'subtitle', 'pinned', 'sort_order', 'refresh_source', 'refresh_ref_id'):
            if key in body and body[key] is not None:
                fields[key] = body[key]
        if 'data' in body:
            try:
                fields['data'] = normalize_card_data(
                    str(card.get('card_type') or 'status'), body.get('data'))
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        updated = db.update_space_card(card_id, **fields)
        if updated is None:
            raise HTTPException(status_code=404, detail='卡片不存在')
        _broadcast({'type': 'space_card_update', 'space_id': space_id, 'card': updated})
        return {'ok': True, 'card': updated}

    @app.post('/api/spaces/{space_id}/cards/{card_id}/checklist-toggle')
    async def toggle_checklist_item(space_id: str, card_id: str, request: Request):
        """勾选 / 取消勾选清单卡片项；卡片不属于该空间或项不存在返回 404。"""
        _require_space_card(space_id, card_id)
        body = await _object_body(request)
        item_id = str(body.get('item_id') or '').strip()
        if not item_id:
            raise HTTPException(status_code=400, detail='item_id 不能为空')
        updated = spaces_mgr.toggle_checklist_item(card_id, item_id, _as_bool(body.get('done')))
        if updated is None:
            raise HTTPException(status_code=404, detail=f'清单项不存在: {item_id}')
        _broadcast({'type': 'space_card_update', 'space_id': space_id, 'card': updated})
        return {'ok': True, 'card': updated}

    @app.delete('/api/spaces/{space_id}/cards/{card_id}')
    async def delete_space_card(space_id: str, card_id: str):
        """删除卡片；不属于该空间或不存在返回 404。"""
        _require_space_card(space_id, card_id)
        if not db.delete_space_card(card_id):
            raise HTTPException(status_code=404, detail='卡片不存在')
        _broadcast({'type': 'space_card_update', 'space_id': space_id, 'card': None})
        return {'ok': True, 'deleted': True}

    @app.post('/api/spaces/{space_id}/threads/{thread_id}')
    async def bind_space_thread(space_id: str, thread_id: str):
        """把会话绑定到空间；空间或会话不存在返回 404，重复绑定幂等。"""
        _require_space(space_id)
        if db.get_thread(thread_id) is None:
            raise HTTPException(status_code=404, detail=f'会话不存在: {thread_id}')
        try:
            db.bind_thread_to_space(space_id, thread_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        _broadcast({'type': 'space_update', 'space_id': space_id, 'action': 'thread_bound'})
        return {'ok': True, 'bound': True}

    @app.delete('/api/spaces/{space_id}/threads/{thread_id}')
    async def unbind_space_thread(space_id: str, thread_id: str):
        """解除会话与空间的绑定；未绑定过返回 404。"""
        _require_space(space_id)
        if not db.unbind_thread_from_space(space_id, thread_id):
            raise HTTPException(status_code=404, detail='会话未绑定到该空间')
        _broadcast({'type': 'space_update', 'space_id': space_id, 'action': 'thread_unbound'})
        return {'ok': True, 'unbound': True}

    # ------------------------------------------------------------------
    # 组 4：事件触发器 /api/events
    # ------------------------------------------------------------------

    def _check_watch_url(url: str) -> None:
        """web_watch 监控地址的 SSRF 硬校验：不安全直接 400。"""
        ok, reason = validate_safe_public_url(url)
        if not ok:
            raise HTTPException(status_code=400, detail=f'监控地址不安全：{reason}')

    @app.get('/api/events/triggers')
    async def list_event_triggers(
        space_id: str | None = None,
        trigger_type: str | None = None,
    ):
        """列出事件触发器（可按空间 / 类型过滤），并附 chromium 渲染能力探测。"""
        items = db.list_event_triggers(
            space_id=space_id or None,
            trigger_type=trigger_type or None,
        )
        available, chromium_path = _detect_chromium()
        return {
            'ok': True,
            'items': items,
            'chromium_available': available,
            'chromium_path': chromium_path,
        }

    @app.post('/api/events/triggers')
    async def create_event_trigger(request: Request):
        """新建事件触发器：web_watch 配置了 url 时强制 SSRF 校验。"""
        body = await _object_body(request)
        name = str(body.get('name') or '').strip()
        if not name:
            raise HTTPException(status_code=400, detail='触发器名称不能为空')
        trigger_type = str(body.get('trigger_type') or '').strip()
        if trigger_type not in VALID_TRIGGER_TYPES:
            raise HTTPException(
                status_code=400,
                detail=f'非法触发器类型：{trigger_type or "(空)"}（白名单：{VALID_TRIGGER_TYPES}）')
        config_spec = body.get('config') if isinstance(body.get('config'), dict) else {}
        if trigger_type == 'web_watch':
            url = str(config_spec.get('url') or '').strip()
            if url:
                _check_watch_url(url)
        try:
            item = db.create_event_trigger(
                name,
                trigger_type,
                space_id=str(body.get('space_id') or ''),
                enabled=_as_bool(body.get('enabled'), default=True),
                config=config_spec,
                prompt_template=str(body.get('prompt_template') or ''),
                target_thread_id=str(body.get('target_thread_id') or ''),
                thread_mode=str(body.get('thread_mode') or 'reuse'),
                engine=str(body.get('engine') or ''),
                model=str(body.get('model') or ''),
                permission_mode=str(body.get('permission_mode') or 'plan'),
                require_approval_for_writes=_as_bool(
                    body.get('require_approval_for_writes'), default=True),
                poll_interval_sec=int(body.get('poll_interval_sec') or 300),
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {'ok': True, 'item': item}

    @app.patch('/api/events/triggers/{trigger_id}')
    async def update_event_trigger(trigger_id: str, request: Request):
        """编辑触发器白名单字段：同步校验 web_watch URL 的 SSRF 安全性。"""
        existing = db.get_event_trigger(trigger_id)
        if existing is None:
            raise HTTPException(status_code=404, detail=f'触发器不存在: {trigger_id}')
        body = await _object_body(request)
        if 'trigger_type' in body and str(body['trigger_type'] or '') not in VALID_TRIGGER_TYPES:
            raise HTTPException(
                status_code=400,
                detail=f'非法触发器类型：{body["trigger_type"]}（白名单：{VALID_TRIGGER_TYPES}）')
        fields = {
            key: body[key] for key in _TRIGGER_EDITABLE_FIELDS
            if key in body and body[key] is not None
        }
        # 合并出"改后"的类型与配置，按最终态做 SSRF 校验（改类型或改配置都覆盖）。
        new_type = str(fields.get('trigger_type') or existing.get('trigger_type') or '')
        if 'config' in fields and isinstance(fields['config'], dict):
            merged_config = dict(fields['config'])
        else:
            merged_config = dict(existing.get('config') or {})
        if new_type == 'web_watch':
            url = str(merged_config.get('url') or '').strip()
            if url:
                _check_watch_url(url)
        updated = db.update_event_trigger(trigger_id, **fields)
        if updated is None:
            raise HTTPException(status_code=404, detail=f'触发器不存在: {trigger_id}')
        return {'ok': True, 'item': updated}

    @app.delete('/api/events/triggers/{trigger_id}')
    async def delete_event_trigger(trigger_id: str):
        """删除事件触发器；不存在返回 404。"""
        if not db.delete_event_trigger(trigger_id):
            raise HTTPException(status_code=404, detail=f'触发器不存在: {trigger_id}')
        return {'ok': True, 'deleted': True}

    @app.post('/api/events/triggers/{trigger_id}/test')
    async def test_event_trigger(trigger_id: str, request: Request):
        """「立即测试」：实时执行一次检查并返回结构化结果；依赖 event_mgr。"""
        if event_mgr is None:
            raise HTTPException(status_code=503, detail='事件触发器服务尚未配置，无法实时测试')
        body = await _object_body(request)
        result = await event_mgr.run_trigger_now(trigger_id, dry_run=_as_bool(body.get('dry_run')))
        if not result.get('ok') and '不存在' in str(result.get('error') or ''):
            raise HTTPException(status_code=404, detail=str(result.get('error')))
        return {'ok': True, 'result': result}

    @app.get('/api/events/runs')
    async def list_event_runs(trigger_id: str | None = None, limit: int = 200):
        """列出事件执行记录（可按触发器过滤），供前端排查触发历史。"""
        items = db.list_event_runs(trigger_id=trigger_id or None,
                                   limit=max(1, min(int(limit), 500)))
        return {'ok': True, 'items': items}

    @app.post('/api/events/webhook/{trigger_id}')
    async def event_webhook(trigger_id: str, request: Request):
        """webhook 回调入口：验签（HMAC / Bearer）→ 写运行记录 → 分发。"""
        if event_mgr is None:
            raise HTTPException(status_code=503, detail='事件触发器服务尚未配置，无法接收 webhook')
        raw_body = await request.body()
        result = await event_mgr.handle_webhook(trigger_id, raw_body, request.headers)
        if not result.get('ok'):
            error = str(result.get('error') or '')
            if '不存在' in error:
                raise HTTPException(status_code=404, detail=error)
            if '凭据缺失' in error:
                # 配置了强制验签但凭据缺失：无法完成验签，返回 401。
                raise HTTPException(status_code=401, detail=error)
            # 其余验签失败（签名不匹配 / 缺失签名头）一律 403。
            raise HTTPException(status_code=403, detail=error or '签名校验失败')
        return {
            'ok': True,
            'run': {
                'id': result.get('run_id'),
                'trigger_id': result.get('trigger_id'),
            },
        }

    # ------------------------------------------------------------------
    # 组 5：连接器凭据与受控发信 /api/connectors
    # ------------------------------------------------------------------

    @app.get('/api/connectors/secrets')
    async def list_secrets():
        """凭据脱敏清单：只回 key/kind/masked_hint/updated_at，永不回显明文。"""
        return {'ok': True, 'items': vault.list_masked()}

    @app.put('/api/connectors/secrets/{key}')
    async def set_secret(key: str, request: Request):
        """写入 / 覆盖一条凭据：key 过白名单格式校验，响应只回脱敏项。"""
        if not _SECRET_KEY_RE.match(str(key or '')):
            raise HTTPException(
                status_code=400,
                detail='凭据 key 只允许字母数字与 . _ -，长度 1~64')
        body = await _object_body(request)
        # 兼容 {'data': {...}} 包裹形态：优先取 data 子对象作为凭据内容。
        payload = body.get('data') if isinstance(body.get('data'), dict) else body
        try:
            vault.set_secret(key, payload)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        masked = next(
            (item for item in vault.list_masked() if item.get('key') == key), None)
        return {'ok': True, 'item': masked}

    @app.delete('/api/connectors/secrets/{key}')
    async def delete_secret(key: str):
        """删除凭据；不存在返回 404。"""
        if not vault.delete_secret(key):
            raise HTTPException(status_code=404, detail=f'凭据不存在: {key}')
        return {'ok': True, 'deleted': True}

    @app.post('/api/connectors/send-email-request')
    async def send_email_request(request: Request):
        """受控发信申请：校验必填项后强制走审批闸门，绝不直接发送邮件。"""
        body = await _object_body(request)
        # 收件人兼容字符串与列表两种形态，统一清洗为非空列表。
        raw_to = body.get('to')
        if isinstance(raw_to, str):
            recipients = [raw_to.strip()]
        elif isinstance(raw_to, (list, tuple)):
            recipients = [str(x).strip() for x in raw_to if str(x or '').strip()]
        else:
            recipients = []
        recipients = [r for r in recipients if r]
        subject = str(body.get('subject') or '').strip()
        body_text = str(body.get('body') or '').strip()
        credential_ref = str(body.get('credential_ref') or '').strip()
        if not recipients:
            raise HTTPException(status_code=400, detail='收件人(to)不能为空')
        if not subject:
            raise HTTPException(status_code=400, detail='主题(subject)不能为空')
        if not body_text:
            raise HTTPException(status_code=400, detail='正文(body)不能为空')
        if not credential_ref:
            raise HTTPException(status_code=400, detail='credential_ref 不能为空')
        # 硬红线：绝不直发，一律生成 send_email 审批单等待人工批准。
        approval = action_gate.request_approval(
            'send_email',
            f'代发邮件：{subject}',
            summary=f'收件人 {", ".join(recipients)}，凭据 {credential_ref}',
            payload={
                'to': recipients,
                'subject': subject,
                'body': body_text,
                'credential_ref': credential_ref,
            },
            source_kind='connector',
            thread_id=str(body.get('thread_id') or ''),
            space_id=str(body.get('space_id') or ''),
        )
        return {'ok': True, 'approval': approval, 'item': approval}
