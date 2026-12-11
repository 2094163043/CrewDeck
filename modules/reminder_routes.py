"""长任务精细提醒 API：单会话提醒配置（粘性会话路由）与全局阈值设置。"""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, HTTPException, Request

from .push_hub import PushHubManager

# push_hub 缺省时的全局默认阈值兜底值，与 push_hub 常量保持一致。
_FALLBACK_SETTINGS = {'long_task_threshold_min': 30, 'question_timeout_min': 10}


async def _object_body(request: Request) -> dict[str, Any]:
    """读取 JSON 对象；空请求体按空对象交给业务层校验。"""
    try:
        value = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail='请求体必须是有效 JSON') from exc
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail='请求体必须是 JSON 对象')
    return value


def register_reminder_routes(app: FastAPI, db, push_hub: PushHubManager | None,
                             reminder_service=None) -> None:
    """注册 4 个路由：GET/POST /api/threads/{thread_id}/reminder 与 GET/POST /api/reminders/settings。"""

    def require_push() -> PushHubManager:
        if push_hub is None:
            raise HTTPException(status_code=503, detail='推送服务尚未配置')
        return push_hub

    def _thread_or_404(thread_id: str) -> dict:
        thread = db.get_thread(str(thread_id or '').strip())
        if thread is None:
            raise HTTPException(status_code=404, detail='会话不存在')
        return thread

    def _thread_status(thread_id: str) -> dict:
        """返回单会话提醒配置与全局默认值的统一快照。"""
        row = db.get_thread_reminder(thread_id) or {}
        reminder = {
            'push_when_done': bool(row.get('push_when_done')),
            'long_task_threshold_min': int(row.get('long_task_threshold_min') or 0),
            'question_timeout_min': int(row.get('question_timeout_min') or 0),
        }
        if push_hub is not None:
            settings = push_hub.get_reminder_settings()
        else:
            settings = dict(_FALLBACK_SETTINGS)
        return {'ok': True, 'thread_id': thread_id,
                'reminder': reminder, 'global': settings}

    @app.get('/api/threads/{thread_id}/reminder')
    async def get_thread_reminder(thread_id: str):
        _thread_or_404(thread_id)
        return _thread_status(str(thread_id).strip())

    @app.post('/api/threads/{thread_id}/reminder')
    async def update_thread_reminder(thread_id: str, request: Request):
        _thread_or_404(thread_id)
        body = await _object_body(request)
        fields: dict[str, Any] = {}
        if 'push_when_done' in body:
            if not isinstance(body['push_when_done'], bool):
                raise HTTPException(status_code=400, detail='push_when_done 必须是布尔值')
            fields['push_when_done'] = body['push_when_done']
        for key, low, high in (('long_task_threshold_min', 0, 240),
                               ('question_timeout_min', 0, 120)):
            if key not in body or body[key] is None:
                continue
            value = body[key]
            if isinstance(value, bool) or not isinstance(value, int):
                raise HTTPException(status_code=400, detail=f'{key} 必须是整数')
            fields[key] = max(low, min(high, value))
        try:
            db.set_thread_reminder(str(thread_id).strip(), **fields)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return _thread_status(str(thread_id).strip())

    @app.get('/api/reminders/settings')
    async def get_reminder_settings():
        hub = require_push()
        return {'ok': True, **hub.get_reminder_settings()}

    @app.post('/api/reminders/settings')
    async def update_reminder_settings(request: Request):
        hub = require_push()
        body = await _object_body(request)
        try:
            settings = hub.update_reminder_settings(body)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {'ok': True, **settings}
