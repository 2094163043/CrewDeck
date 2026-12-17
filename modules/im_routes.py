"""IM 通道薄 REST 路由；旧 8 路由保持兼容，并新增多实例 CRUD/操作。"""
from __future__ import annotations

import json
from typing import Any

from fastapi import FastAPI, HTTPException, Request

from .im_channels import IMChannelManager
from .im_protocols import IMProtocolError


async def _object_body(request: Request) -> dict[str, Any]:
    raw = await request.body()
    if not raw.strip():
        return {}
    try:
        value = json.loads(raw)
    except Exception as exc:
        raise HTTPException(status_code=400, detail='请求体必须是有效 JSON') from exc
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail='请求体必须是 JSON 对象')
    return value


def _http_error(exc: Exception) -> HTTPException:
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, IMProtocolError):
        status = 502 if exc.code in ('network_error', 'http_error', 'api_error', 'auth_error',
                                    'invalid_response', 'session_expired', 'conflict') else 400
        return HTTPException(status_code=status, detail=exc.message)
    return HTTPException(status_code=502, detail='IM 服务暂时不可用，请稍后重试')


def register_im_routes(app: FastAPI, im_hub: IMChannelManager | None) -> None:
    """注册旧版兼容 API 与多实例 API。"""

    def require_hub() -> IMChannelManager:
        if im_hub is None:
            raise HTTPException(status_code=503, detail='IM 通道服务尚未配置')
        return im_hub

    def expected_version(body: dict[str, Any]) -> int | None:
        value = body.get('expected_version')
        if value is not None and (isinstance(value, bool) or not isinstance(value, int)):
            raise HTTPException(status_code=400, detail='expected_version 必须是整数')
        return value

    @app.get('/api/im/config')
    async def get_im_config():
        try:
            return require_hub().get_public_config()
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/config')
    async def update_im_config(request: Request):
        body = await _object_body(request)
        try:
            return require_hub().update_config(body, expected_version=expected_version(body))
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/pair-code')
    async def create_im_pair_code(request: Request):
        body = await _object_body(request)
        try:
            return require_hub().generate_pair_code(channel=body.get('channel') or 'any',
                ttl_sec=body.get('ttl_sec', 600), instance_id=body.get('instance_id') or '')
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/verify')
    async def verify_im_channel(request: Request):
        body = await _object_body(request)
        try:
            return await require_hub().verify_channel(body)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/test')
    async def test_im_channel(request: Request):
        body = await _object_body(request)
        try:
            return await require_hub().send_test(channel=body.get('channel') or 'all',
                instance_id=body.get('instance_id') or '', force=bool(body.get('force')))
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/wechat/qr/start')
    async def start_wechat_qr(request: Request):
        body = await _object_body(request)
        try:
            return await require_hub().start_wechat_qr(base_url=body.get('base_url') or '',
                                                       instance_id=body.get('instance_id') or '')
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.get('/api/im/wechat/qr/status')
    async def poll_wechat_qr(qr_id: str):
        try:
            return await require_hub().poll_wechat_qr(qr_id)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/wechat/logout')
    async def logout_wechat(request: Request):
        body = await _object_body(request)
        try:
            return await require_hub().logout_wechat(instance_id=body.get('instance_id') or '',
                                                     clear_bindings=body.get('clear_bindings', True) is not False)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    # ---- 多实例 CRUD ----
    @app.post('/api/im/instances')
    async def create_im_instance(request: Request):
        body = await _object_body(request)
        try:
            return require_hub().create_instance(body)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.patch('/api/im/instances/{instance_id}')
    @app.post('/api/im/instances/{instance_id}')
    async def update_im_instance(instance_id: str, request: Request):
        body = await _object_body(request)
        try:
            return require_hub().patch_instance(instance_id, body,
                                                expected_version=expected_version(body))
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.delete('/api/im/instances/{instance_id}')
    async def delete_im_instance(instance_id: str):
        try:
            return require_hub().delete_instance(instance_id)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/instances/{instance_id}/verify')
    async def verify_im_instance(instance_id: str, request: Request):
        body = await _object_body(request)
        try:
            return await require_hub().verify_instance(instance_id, body)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/instances/{instance_id}/test')
    async def test_im_instance(instance_id: str, request: Request):
        body = await _object_body(request)
        try:
            return await require_hub().send_test(channel='all', instance_id=instance_id,
                                                 force=body.get('force') is True)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/instances/{instance_id}/pair-code')
    async def create_instance_pair_code(instance_id: str, request: Request):
        body = await _object_body(request)
        try:
            return require_hub().generate_pair_code(channel=body.get('channel') or 'any',
                ttl_sec=body.get('ttl_sec', 600), instance_id=instance_id)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/instances/{instance_id}/wechat/qr/start')
    async def start_instance_wechat_qr(instance_id: str, request: Request):
        body = await _object_body(request)
        try:
            return await require_hub().start_wechat_qr(base_url=body.get('base_url') or '',
                                                       instance_id=instance_id)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.get('/api/im/instances/{instance_id}/wechat/qr/status')
    async def poll_instance_wechat_qr(instance_id: str, qr_id: str):
        try:
            result = await require_hub().poll_wechat_qr(qr_id)
            if result.get('instance_id') and result['instance_id'] != instance_id:
                raise HTTPException(status_code=404, detail='二维码不属于该实例')
            return result
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/instances/{instance_id}/wechat/logout')
    async def logout_instance_wechat(instance_id: str, request: Request):
        body = await _object_body(request)
        try:
            return await require_hub().logout_wechat(instance_id=instance_id,
                clear_bindings=body.get('clear_bindings', True) is not False)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc
