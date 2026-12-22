"""统一推送 API 路由；参数错误统一返回中文 detail，不泄露任何密钥。"""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, HTTPException, Request

from .push_hub import PushHubManager


async def _object_body(request: Request) -> dict[str, Any]:
    """读取 JSON 对象；空请求体按空对象交给业务层校验。"""
    try:
        value = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail='请求体必须是有效 JSON') from exc
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail='请求体必须是 JSON 对象')
    return value


def register_push_routes(app: FastAPI, push_hub: PushHubManager | None) -> None:
    """注册推送配置、订阅、退订、测试与展示判定共 7 个路由。"""

    def require_hub() -> PushHubManager:
        if push_hub is None:
            raise HTTPException(status_code=503, detail='推送服务尚未配置')
        return push_hub

    @app.get('/api/push/config')
    async def get_push_config():
        try:
            return require_hub().get_public_config()
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post('/api/push/config')
    async def update_push_config(request: Request):
        hub = require_hub()
        body = await _object_body(request)
        try:
            return hub.update_config(body)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post('/api/push/subscriptions')
    async def upsert_push_subscription(request: Request):
        hub = require_hub()
        body = await _object_body(request)
        try:
            return hub.upsert_subscription(body)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post('/api/push/unsubscribe')
    async def unsubscribe_push_subscription(request: Request):
        hub = require_hub()
        body = await _object_body(request)
        try:
            return hub.remove_subscription(body.get('id', ''), body.get('endpoint', ''))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.delete('/api/push/subscriptions/{sub_id}')
    async def delete_push_subscription(sub_id: str):
        try:
            return require_hub().remove_subscription(sub_id=sub_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get('/api/push/should-display')
    async def should_display_push(scope: str = 'cloud', id: str = '', tag: str = '', mid: str = ''):
        # 供前端/Service Worker 在弹通知前查询：已读、已确认或已被新消息覆盖时静默跳过。
        try:
            return require_hub().should_display_notification(
                scope=scope, target_id=id, tag=tag, message_id=mid or None)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post('/api/push/test')
    async def test_push_delivery(request: Request):
        hub = require_hub()
        body = await _object_body(request)
        try:
            return await hub.send_test(channel=body.get('channel') or 'all',
                                                 subscription_id=body.get('subscription_id') or '')
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
