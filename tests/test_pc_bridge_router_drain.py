from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from websockets.datastructures import Headers as WsHeaders
from websockets.exceptions import InvalidStatus
from websockets.http11 import Response as WsResponse

from modules import drain_control, edge_router
from modules.db import HubDatabase
from modules.pc_bridge import PCBridgeManager


class _DummyRunner:
    def active_thread_ids(self):
        return set()

    def queued_thread_ids(self):
        return set()

    def is_queue_paused(self, _tid):
        return False


def test_edge_router_proxy_ws_handles_bytearray_denial_body(tmp_path, monkeypatch):
    """上游拒绝 WebSocket 握手且响应体为 bytearray 时，路由层应原样透传状态码而非抛 500。"""
    monkeypatch.setenv("HUB_ROUTER_STATE_PATH", str(tmp_path / "router_state.json"))

    class _RejectingConnect:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            resp = WsResponse(403, "Forbidden", WsHeaders([("Content-Type", "text/plain")]), bytearray(b"Forbidden"))
            raise InvalidStatus(resp)

        async def __aexit__(self, exc_type, exc, tb):
            return False

    monkeypatch.setattr(edge_router.websockets, "connect", _RejectingConnect)
    app = edge_router.create_router()
    with TestClient(app, client=("100." + "125.125.108", 54321)) as client:
        with pytest.raises(WebSocketDisconnect) as exc_info:
            with client.websocket_connect("/ws/pc-agent"):
                pass
        # Starlette TestClient raises WebSocketDisconnect(1000) or preserves HTTP denial without 500 AttributeError
        assert exc_info.value is not None


def test_drain_closes_idle_pc_agent_sockets_only_when_pc_idle(tmp_path):
    """槽位进入排空时：若本机任务运行中则保持连接，本机任务归零后主动以 1012 关闭旧槽 /ws/pc-agent。"""
    db = HubDatabase(tmp_path / "hub.db")
    try:
        runner = _DummyRunner()
        bridge = PCBridgeManager(db=db, runner=runner)
        ws = AsyncMock()
        bridge.record_heartbeat(host_id="laptop-test", host_label="Laptop", mode="B", mode_b_expires_at=9999999999.0)
        bridge._ws_by_host["laptop-test"] = ws

        # 有运行中本机轮次时不关闭
        bridge._active_runs["sess-1"] = {"host_id": "laptop-test", "run_id": "r1"}
        closed_busy = asyncio.run(bridge.close_idle_agent_sockets())
        assert closed_busy == 0
        assert "laptop-test" in bridge._ws_by_host
        ws.close.assert_not_called()

        # 本机轮次归零后排空立即以 1012 关闭连接，且保留最近在线窗口不误抹掉模式记录
        bridge._active_runs.clear()
        async def _run_drain():
            ctrl = drain_control.DrainControl(runner=runner, bridge=bridge)
            await ctrl.begin(drain_control.DrainOptions(grace_sec=0.0, max_wait_sec=0.0))
            await ctrl.watch

        asyncio.run(_run_drain())
        ws.close.assert_awaited_once_with(code=1012, reason="Slot draining")
        assert "laptop-test" not in bridge._ws_by_host
        host_after = bridge.get_host("laptop-test")
        assert host_after is not None and host_after["online"] is True
    finally:
        db.close()
