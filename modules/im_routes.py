"""IM 通道薄 REST 路由；错误统一转换为中文 detail。"""
from __future__ import annotations

from typing import Any

from fastapi import FastAPI, HTTPException, Request

from .im_channels import IMChannelManager
from .im_protocols import IMProtocolError


async def _object_body(request: Request) -> dict[str, Any]:
    """读取 JSON 对象，空请求体按空对象处理。"""
    try:
        value = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail='请求体必须是有效 JSON') from exc
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail='请求体必须是 JSON 对象')
    return value


def _http_error(exc: Exception) -> HTTPException:
    """协议参数错误返回 400，远端服务错误返回 502。"""
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, IMProtocolError):
        status = 502 if exc.code in ('network_error', 'http_error', 'api_error', 'auth_error',
                                    'invalid_response', 'session_expired', 'conflict') else 400
        return HTTPException(status_code=status, detail=exc.message)
    return HTTPException(status_code=502, detail='IM 服务暂时不可用，请稍后重试')


def register_im_routes(app: FastAPI, im_hub: IMChannelManager | None) -> None:
    """注册 IM 配置、配对、验证、测试及微信扫码共 8 个路由。"""

    def require_hub() -> IMChannelManager:
        if im_hub is None:
            raise HTTPException(status_code=503, detail='IM 通道服务尚未配置')
        return im_hub

    @app.get('/api/im/config')
    async def get_im_config():
        try:
            return require_hub().get_public_config()
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/config')
    async def update_im_config(request: Request):
        hub = require_hub()
        body = await _object_body(request)
        try:
            return hub.update_config(body)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/pair-code')
    async def create_im_pair_code(request: Request):
        hub = require_hub()
        body = await _object_body(request)
        try:
            return hub.generate_pair_code(channel=body.get('channel') or 'any',
                                          ttl_sec=body.get('ttl_sec', 600))
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/verify')
    async def verify_im_channel(request: Request):
        hub = require_hub()
        body = await _object_body(request)
        try:
            return await hub.verify_channel(body)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/test')
    async def test_im_channel(request: Request):
        hub = require_hub()
        body = await _object_body(request)
        try:
            return await hub.send_test(channel=body.get('channel') or 'all')
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/wechat/qr/start')
    async def start_wechat_qr(request: Request):
        hub = require_hub()
        body = await _object_body(request)
        try:
            return await hub.start_wechat_qr(base_url=body.get('base_url') or '')
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.get('/api/im/wechat/qr/status')
    async def poll_wechat_qr(qr_id: str):
        try:
            return await require_hub().poll_wechat_qr(qr_id)
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc

    @app.post('/api/im/wechat/logout')
    async def logout_wechat():
        try:
            return await require_hub().logout_wechat()
        except (ValueError, IMProtocolError) as exc:
            raise _http_error(exc) from exc
