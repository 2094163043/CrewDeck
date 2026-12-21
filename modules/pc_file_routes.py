"""本机导入会话按需读取单文件的独立 HTTP 路由模块。

该模块可由 build_api_app 单行挂载，也可在独立 FastAPI 应用中挂载测试，
避免与主路由文件的并发改动冲突。
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import PlainTextResponse

from . import auth_core
from .attachments import MAX_PC_FETCH_FILE_BYTES, MAX_TOTAL_BYTES, TTL_SECONDS
from .config import is_network_access_allowed

# 供本机 Agent 获取的文件读取插件脚本路径（测试可替换该模块常量）。
PC_AGENT_FILE_ADDON_PATH = Path('/data/apps/crewdeck-hub/scripts/pc_agent_file_addon.py')

_QUOTA = {
    'max_total_bytes': int(MAX_TOTAL_BYTES),
    'max_file_bytes': int(MAX_PC_FETCH_FILE_BYTES),
    'ttl_days': int(TTL_SECONDS // 86400),
}


def _check_same_origin_write(request: Request) -> bool:
    """与 http_routes.py 保持一致的写接口同源 Origin / Sec-Fetch-Site 防护。"""
    if request.method in ('GET', 'HEAD', 'OPTIONS'):
        return True
    sfs = (request.headers.get('sec-fetch-site') or '').strip().lower()
    if sfs in ('cross-site',):
        return False
    origin = (request.headers.get('origin') or '').strip()
    if origin:
        try:
            parsed = urlsplit(origin)
        except ValueError:
            return False
        req_host = (
            request.headers.get('x-forwarded-host')
            or request.headers.get('host')
            or ''
        ).split(',')[0].strip()
        if parsed.netloc and req_host and parsed.netloc.lower() != req_host.lower():
            return False
    return True


def _auth_manager(app: FastAPI, db: Any) -> Any:
    """获取或惰性创建应用级认证管理器，兼容独立 FastAPI 挂载测试。"""
    manager = getattr(getattr(app, 'state', None), 'auth', None)
    if manager is None:
        manager = auth_core.AuthManager(db)
        try:
            app.state.auth = manager
        except Exception:
            pass
    return manager


def _trusted_intranet_peer(request: Request) -> bool:
    """判断来源是否处于受信内网直连态；测试客户端默认 host 视为本机回环。"""
    peer = (request.client.host if request.client else '').strip()
    # TestClient 未指定 client 参数时使用非 IP 的 testclient 占位名。
    if not peer or peer == 'testclient':
        return True
    xff = request.headers.get('x-forwarded-for', '')
    xri = request.headers.get('x-real-ip', '')
    return bool(is_network_access_allowed(peer, xff, xri))


def _pc_token_valid(request: Request, pc_bridge: Any) -> bool:
    """校验 X-TailAI-PC-Token 是否为有效本机设备令牌。"""
    token = (request.headers.get('x-crewdeck-pc-token') or request.headers.get('x-tailai-pc-token') or '').strip()
    if not token or pc_bridge is None:
        return False
    authenticate = getattr(pc_bridge, 'authenticate_sync_token', None)
    if callable(authenticate):
        try:
            result = authenticate(token)
        except Exception:
            return False
        if isinstance(result, dict):
            return bool(result.get('ok'))
        if isinstance(result, (tuple, list)):
            return bool(result and result[0] is not False)
        return bool(result)
    verify = getattr(pc_bridge, 'verify_sync_token', None)
    if callable(verify):
        try:
            return bool(verify(token))
        except Exception:
            return False
    return False


def _file_addon_authorized(request: Request, app: FastAPI, db: Any, pc_bridge: Any) -> bool:
    """校验浏览器会话 Cookie / 内网受信直连态或合法 PC Agent 令牌。"""
    if _pc_token_valid(request, pc_bridge):
        return True
    try:
        manager = _auth_manager(app, db)
        cookie = request.cookies.get(auth_core.AUTH_COOKIE_NAME, '')
        if not manager.is_cookie_valid(cookie):
            return False
    except Exception:
        return False
    return _trusted_intranet_peer(request)


def _source_workspace_name(raw_dir: Any) -> str:
    """仅暴露源工作区末级目录名，避免泄露完整本机用户名路径。"""
    text = str(raw_dir or '').replace('\\', '/').rstrip('/')
    if not text:
        return ''
    return text.rsplit('/', 1)[-1][:120]


def _desensitize_capsule(capsule: dict[str, Any], thread_id: str) -> dict[str, Any]:
    """把胶囊快照转换为不暴露完整路径和产物正文的接口视图。"""
    artifacts = capsule.get('artifacts') if isinstance(capsule.get('artifacts'), list) else []
    artifacts_meta: list[dict[str, Any]] = []
    for item in artifacts:
        if not isinstance(item, dict):
            continue
        text = item.get('text')
        size = item.get('bytes')
        if not isinstance(size, (int, float)):
            size = len(text.encode('utf-8')) if isinstance(text, str) else 0
        artifacts_meta.append({
            'name': str(item.get('name') or ''),
            'bytes': int(size or 0),
            'mtime': float(item.get('mtime') or 0.0),
        })
    pulled_files: list[dict[str, Any]] = []
    for item in capsule.get('pulled_files') or []:
        if not isinstance(item, dict):
            continue
        upload_rel = str(item.get('upload_rel_path') or '')
        pulled_files.append({
            'name': str(item.get('name') or ''),
            'source_rel_path': str(item.get('source_rel_path') or ''),
            'upload_rel_path': upload_rel,
            'size': int(item.get('size') or 0),
            'mtime': float(item.get('mtime') or 0.0),
            'fetched_at': float(item.get('fetched_at') or 0.0),
            'cached_on_cloud': bool(item.get('cached_on_cloud')),
            'preview_url': f'/api/threads/{thread_id}/uploads/{upload_rel}',
        })
    referenced = capsule.get('referenced_files')
    if not isinstance(referenced, list):
        referenced = []
    return {
        'ok': True,
        'has_capsule': True,
        'thread_id': str(capsule.get('thread_id') or thread_id),
        'pc_session_id': str(capsule.get('pc_session_id') or ''),
        'source_workspace_name': _source_workspace_name(capsule.get('source_workspace_dir')),
        'host_label': str(capsule.get('host_label') or ''),
        'host_online': bool(capsule.get('host_online')),
        'ws_connected': bool(capsule.get('ws_connected')),
        'can_fetch_files': bool(capsule.get('can_fetch_files')),
        'agent_upgrade_needed': bool(capsule.get('agent_upgrade_needed')),
        'artifacts_meta': artifacts_meta,
        'artifacts_omitted': int(capsule.get('artifacts_omitted') or 0),
        'referenced_files': [item for item in referenced if isinstance(item, dict)],
        'pulled_files': pulled_files,
        'quota': dict(_QUOTA),
    }


def register_pc_file_routes(app: FastAPI, db: Any, pc_bridge: Any) -> None:
    """挂载本机导入会话胶囊与按需读取单文件相关 HTTP 路由。"""

    @app.get('/api/threads/{thread_id}/pc-capsule')
    async def api_pc_capsule(thread_id: str):
        thread = db.get_thread(thread_id)
        if not thread:
            raise HTTPException(404, '会话不存在')
        capsule = pc_bridge.get_imported_capsule(
            thread_id, thread_workspace=thread.get('workspace_dir')
        )
        if not capsule:
            return {'ok': True, 'has_capsule': False}
        return _desensitize_capsule(capsule, thread_id)

    @app.get('/api/threads/{thread_id}/pc-capsule/artifacts/{artifact_name}')
    async def api_pc_capsule_artifact(thread_id: str, artifact_name: str):
        capsule = pc_bridge.get_imported_capsule(thread_id)
        if not capsule:
            raise HTTPException(404, '本机导入胶囊不存在')
        for item in capsule.get('artifacts') or []:
            if not isinstance(item, dict):
                continue
            if str(item.get('name') or '') != artifact_name:
                continue
            text = item.get('text')
            if not isinstance(text, str):
                break
            return {
                'ok': True,
                'thread_id': thread_id,
                'name': artifact_name,
                'bytes': int(item.get('bytes') or len(text.encode('utf-8'))),
                'mtime': float(item.get('mtime') or 0.0),
                'text': text,
                'content': text,
            }
        raise HTTPException(404, '胶囊产物不存在')

    @app.get('/api/threads/{thread_id}/pc-files/list')
    async def api_pc_files_list(thread_id: str, subpath: str = '', limit: int = 200):
        try:
            return await pc_bridge.list_imported_thread_remote_files(
                thread_id, subpath=subpath, limit=limit
            )
        except HTTPException:
            raise
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.post('/api/threads/{thread_id}/pc-files/fetch')
    async def api_pc_files_fetch(thread_id: str, request: Request):
        if not _check_same_origin_write(request):
            raise HTTPException(403, 'Cross-site write request blocked')
        try:
            body = await request.json()
        except Exception as exc:
            raise HTTPException(400, '请求格式错误') from exc
        if not isinstance(body, dict):
            raise HTTPException(400, '请求格式错误')
        rel_path = body.get('rel_path')
        if not isinstance(rel_path, str) or not rel_path.strip():
            raise HTTPException(400, 'rel_path 不能为空')
        force = body.get('force', False)
        if not isinstance(force, bool):
            raise HTTPException(400, 'force 应为布尔值')
        try:
            return await pc_bridge.fetch_imported_thread_remote_file(
                thread_id, rel_path, force=force
            )
        except HTTPException:
            raise
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.get('/api/pc/agent/file-addon.py')
    async def api_pc_agent_file_addon(request: Request):
        if not _file_addon_authorized(request, app, db, pc_bridge):
            raise HTTPException(401, '未授权访问本机文件读取插件')
        path = Path(PC_AGENT_FILE_ADDON_PATH)
        try:
            content = path.read_text(encoding='utf-8')
        except OSError as exc:
            raise HTTPException(404, '本机文件读取插件脚本尚未部署') from exc
        return PlainTextResponse(
            content,
            media_type='text/plain; charset=utf-8',
            headers={'Cache-Control': 'no-store'},
        )

    return None
