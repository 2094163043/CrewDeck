# -*- coding: utf-8 -*-
"""W2-D 装配验收：Agent OS 五大后端模块薄装配进 build_api_app / DrainControl。

覆盖点：
1. build_api_app 未显式传入时安全构造默认实例，四项服务挂载 app.state 且
   /api/memories、/api/approvals、/api/spaces、/api/events/triggers、
   /api/connectors/secrets 经真实 app 全部 200 可用；
2. 开启管理员密码保护后，保护路由未登录一律 401，而 /api/events/webhook/{id}
   不走 Cookie 登录：无有效签名 403、合法 HMAC-SHA256 签名 200；
3. DrainControl.begin()/close() 对同步与协程两种 stop 实现均优雅触发。
全程零外网请求、零真实发信。
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac

import pytest
from fastapi.testclient import TestClient

from modules import auth_core
from modules.action_gate import ActionGateManager
from modules.cli_runners import ThreadRunManager
from modules.connector_vault import ConnectorVault
from modules.db import HubDatabase
from modules.drain_control import DrainControl, DrainOptions
from modules.event_connectors import EventTriggerManager
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.spaces_core import SpacesManager

# 登录保护后必须 401 的五组 Agent OS 路由（GET 均为只读入口）。
PROTECTED_GETS = (
    "/api/memories",
    "/api/approvals",
    "/api/spaces",
    "/api/events/triggers",
    "/api/connectors/secrets",
)


@pytest.fixture
def wiring(tmp_path, monkeypatch):
    """真实临时库 + 凭据隔离库 + build_api_app 装配出的真实应用。"""
    for key in ("HUB_ACCESS_MODE", "HUB_ALLOWED_CIDRS", "HUB_TRUST_PROXY_IPS",
                "HUB_AUTH_USERNAME", "HUB_AUTH_PASSWORD", "HUB_AUTH_PASSWORD_HASH"):
        monkeypatch.delenv(key, raising=False)
    db = HubDatabase(tmp_path / "hub.db")
    exit_router = LocalExitProxyRouter(host="127.0.0.1", port=0)
    runner = ThreadRunManager(db=db, exit_router=exit_router)
    vault = ConnectorVault(tmp_path / "connector_vault.json")
    # 不传 action_gate / spaces_mgr / event_mgr：验证 build_api_app 内部安全构造默认实例。
    app = build_api_app(db=db, exit_router=exit_router, runner=runner, connector_vault=vault)
    return SimpleBox(db=db, runner=runner, vault=vault, app=app)


class SimpleBox:
    """轻量容器：打包测试依赖，便于夹具与用例读写。"""

    def __init__(self, **deps):
        self.__dict__.update(deps)


def test_state_services_mounted_and_routes_200(wiring):
    """四项服务挂载 app.state、DrainControl 收到 event_mgr、五组路由全部 200。"""
    app = wiring.app
    # 1) 四项服务均已挂载且类型正确
    assert app.state.connector_vault is wiring.vault
    assert isinstance(app.state.action_gate, ActionGateManager)
    assert isinstance(app.state.spaces_mgr, SpacesManager)
    assert isinstance(app.state.event_mgr, EventTriggerManager)
    # 2) event_mgr 已传给 DrainControl，且共享同一凭据库与同一审批闸门
    assert app.state.drain.event_mgr is app.state.event_mgr
    assert app.state.event_mgr.vault is wiring.vault
    assert app.state.event_mgr.action_gate is app.state.action_gate
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000)) as client:
        # 3) 五组 Agent OS 路由经真实 app 全部 200 OK 可用
        for path in PROTECTED_GETS:
            res = client.get(path)
            assert res.status_code == 200, f"{path} 应 200，实际 {res.status_code}: {res.text}"
        assert client.get("/api/connectors/secrets").json()["items"] == []
        assert client.get("/api/events/triggers").json()["ok"] is True


def test_login_protected_routes_and_webhook_hmac_flow(wiring):
    """登录保护模式下保护路由 401，webhook 回调按自身 HMAC 验签放行。"""
    app, vault = wiring.app, wiring.vault
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000)) as client:
        # 开启管理员密码保护（同源写校验需带本站 Origin）
        res = client.post(
            "/api/auth/credentials",
            json={"username": "ops_admin", "password": "MyStrongPassword123"},
            headers={"Origin": "http://127.0.0.1"},
        )
        assert res.status_code == 200
        # 未登录前先建好带强制 HMAC 验签的 webhook 触发器并写入凭据库
        res = client.post(
            "/api/events/triggers",
            json={"name": "装配验收回调", "trigger_type": "webhook",
                  "config": {"signature_mode": "hmac"}},
        )
        assert res.status_code == 200
        tid = res.json()["item"]["id"]
        secret = "wiring-test-webhook-secret"
        vault.set_secret(f"webhook:{tid}", {"kind": "webhook", "webhook_secret": secret})
        # 清空 Cookie 进入未登录（锁定）状态
        client.cookies.clear()
        # 1) 五组保护路由未登录一律 401
        for path in PROTECTED_GETS:
            assert client.get(path).status_code == 401, f"{path} 未登录应 401"
        # 2) webhook 不走 Cookie 登录：无签名 → 403（验签失败，而非 401 锁定）
        payload = b'{"action": "ping"}'
        res = client.post(f"/api/events/webhook/{tid}", content=payload)
        assert res.status_code == 403
        assert "签名" in res.json()["detail"]
        # 3) 伪造签名 → 403
        bad_sig = "sha256=" + "0" * 64
        res = client.post(f"/api/events/webhook/{tid}", content=payload,
                          headers={"x-hub-signature-256": bad_sig})
        assert res.status_code == 403
        # 4) 合法 HMAC-SHA256 签名 → 200；且跨站标记不触发同源拦截（验签即准入）
        good_sig = "sha256=" + hmac.new(secret.encode(), payload, hashlib.sha256).hexdigest()
        res = client.post(f"/api/events/webhook/{tid}", content=payload,
                          headers={"x-hub-signature-256": good_sig,
                                   "sec-fetch-site": "cross-site"})
        assert res.status_code == 200, f"合法 HMAC 应 200，实际 {res.status_code}: {res.text}"
        assert res.json()["ok"] is True and res.json()["run"]["trigger_id"] == tid
        # 5) 已登录会话下，保护路由的跨站写仍被同源校验拦截（403 而非放行）
        res = client.post("/api/auth/login",
                          json={"username": "ops_admin", "password": "MyStrongPassword123"})
        assert res.status_code == 200
        res = client.post("/api/memories", json={"content": "跨站写应被拦截"},
                          headers={"Origin": "http://evil.example"})
        assert res.status_code == 403
        # 6) 同源写正常放行，且未登录访问已彻底被 Cookie 门槛挡住
        res = client.post("/api/memories", json={"content": "装配验收记忆"},
                          headers={"Origin": "http://127.0.0.1"})
        assert res.status_code == 200


class _SyncStopRecorder:
    """同步 stop 实现桩：记录调用次数。"""

    def __init__(self):
        self.stops = 0

    def stop(self):
        self.stops += 1
        return None


class _AsyncStopRecorder:
    """协程 stop 实现桩：记录调用次数，验证 DrainControl 兼容 await 形态。"""

    def __init__(self):
        self.stops = 0

    async def stop(self):
        self.stops += 1


@pytest.mark.parametrize("recorder_cls", [_SyncStopRecorder, _AsyncStopRecorder])
def test_drain_control_stops_event_mgr_on_begin_and_close(wiring, recorder_cls):
    """begin() 与 close() 均安全触发 event_mgr.stop()（同步/协程两种实现）。"""
    app = wiring.app
    # 复用真实 runner/bridge 兼容性：bridge 仅需 active_session_ids
    from types import SimpleNamespace
    event_mgr = recorder_cls()
    control = DrainControl(wiring.runner, SimpleNamespace(active_session_ids=set),
                           None, event_mgr=event_mgr)

    async def scenario():
        status = await control.begin(DrainOptions(grace_sec=0, max_wait_sec=0))
        assert status["draining"] is True
        await control.close(wiring.db)
        return event_mgr.stops

    assert asyncio.run(scenario()) == 2
    # 排空结束后不再误停其他对象：stop 只由 begin/close 各触发一次
    assert event_mgr.stops == 2
