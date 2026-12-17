"""浏览器 WebSocket 同源、独立会话吊销与跨槽实时失效安全回归测试。"""

from __future__ import annotations

import os
import time
from types import SimpleNamespace

import pytest
from fastapi import WebSocketDisconnect
from fastapi.testclient import TestClient

from modules import auth_core, http_routes
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager

PASSWORD = "S3cureInitialPass!99"
NEW_PASSWORD = ''.join(('N3wStrongP', 'assword!88'))
ORIGIN = "http://testserver"


@pytest.fixture
def hub(tmp_path, monkeypatch):
    for key in (
        "HUB_ACCESS_MODE",
        "HUB_ALLOWED_CIDRS",
        "HUB_TRUST_PROXY_IPS",
        "HUB_AUTH_USERNAME",
        "HUB_AUTH_PASSWORD",
        "HUB_AUTH_PASSWORD_HASH",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HUB_ACCESS_MODE", "password")
    monkeypatch.setenv("HUB_AUTH_USERNAME", "admin")
    monkeypatch.setenv("HUB_AUTH_PASSWORD", PASSWORD)
    db = HubDatabase(tmp_path / "hub.db")
    router = LocalExitProxyRouter(host="127.0.0.1", port=0)

    async def probe_ok(*args, **kwargs):
        return {"ok": True}

    monkeypatch.setattr(router, "probe_exit", probe_ok)
    runner = ThreadRunManager(db=db, exit_router=router)
    pc = PCBridgeManager(db=db, runner=runner)
    app = build_api_app(db=db, exit_router=router, runner=runner, pc_bridge=pc)
    return SimpleNamespace(app=app, db=db, router=router, runner=runner, pc=pc)


def _login(client: TestClient) -> str:
    response = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": PASSWORD},
        headers={"Origin": ORIGIN},
    )
    assert response.status_code == 200, response.text
    token = client.cookies.get(auth_core.AUTH_COOKIE_NAME, "")
    assert token.startswith("v3:")
    return token


def _trigger_revoke(hub, client, trigger: str) -> None:
    if trigger == "all_sessions":
        response = client.post(
            "/api/auth/logout",
            json={"all_sessions": True},
            headers={"Origin": ORIGIN},
        )
        assert response.status_code == 200, response.text
    elif trigger == "credentials":
        response = client.post(
            "/api/auth/credentials",
            json={"current_password": PASSWORD, "password": NEW_PASSWORD},
            headers={"Origin": ORIGIN},
        )
        assert response.status_code == 200, response.text
    elif trigger == "cross_slot":
        peer = HubDatabase(hub.db.db_path)
        try:
            peer.set_setting("access_auth_version", int(peer.get_setting("access_auth_version")) + 1)
        finally:
            peer.close()
    else:  # pragma: no cover - 测试参数防御
        raise AssertionError(trigger)


def test_initial_password_file_is_private_and_survives_failed_login(tmp_path, capsys, monkeypatch):
    monkeypatch.setenv("HUB_ACCESS_MODE", "password")
    monkeypatch.delenv("HUB_AUTH_PASSWORD", raising=False)
    monkeypatch.delenv("HUB_AUTH_PASSWORD_HASH", raising=False)
    monkeypatch.delenv("HUB_AUTH_USERNAME", raising=False)
    db = HubDatabase(tmp_path / "hub.db")
    try:
        manager = auth_core.AuthManager(db)
        result = manager.bootstrap_initial_credentials()
        generated = result["generated_password"]
        password_file = tmp_path / "initial_admin_password.txt"
        assert result["initialized"] is True
        assert result["password_file"] == str(password_file)
        assert len(generated) == 12
        assert password_file.read_text(encoding="utf-8").strip() == generated
        assert password_file.stat().st_mode & 0o777 == 0o600

        captured = capsys.readouterr().err
        assert str(password_file) in captured
        assert generated not in captured
        assert "初始密码:" not in captured

        assert manager.authenticate("admin", "wrong-password", client_ip="127.0.0.1")["ok"] is False
        assert password_file.is_file()
        assert manager.authenticate("admin", generated, client_ip="127.0.0.1")["ok"] is True
        assert not password_file.exists()
    finally:
        db.close()


def test_v3_sessions_are_independent_and_normal_logout_revokes_only_one(hub):
    with TestClient(hub.app, base_url=ORIGIN) as first, TestClient(hub.app, base_url=ORIGIN) as second:
        first_token = _login(first)
        second_token = _login(second)
        assert first_token != second_token
        assert hub.app.state.auth.is_cookie_valid(first_token)
        assert hub.app.state.auth.is_cookie_valid(second_token)

        response = first.post("/api/auth/logout", json={}, headers={"Origin": ORIGIN})
        assert response.status_code == 200
        assert response.json()["revoked_all"] is False
        assert not hub.app.state.auth.is_cookie_valid(first_token)
        assert hub.app.state.auth.is_cookie_valid(second_token)
        assert second.get("/api/ui-prefs").status_code == 200

        first.cookies.set(auth_core.AUTH_COOKIE_NAME, first_token)
        assert first.get("/api/ui-prefs").status_code == 401


def test_all_sessions_and_password_change_invalidate_other_devices(hub):
    with TestClient(hub.app, base_url=ORIGIN) as first, TestClient(hub.app, base_url=ORIGIN) as second:
        first_token = _login(first)
        second_token = _login(second)
        assert first.post(
            "/api/auth/logout", json={"all_sessions": True}, headers={"Origin": ORIGIN}
        ).status_code == 200
        assert not hub.app.state.auth.is_cookie_valid(first_token)
        assert not hub.app.state.auth.is_cookie_valid(second_token)

        # 重新登录后改密，同样作废其他设备，并为当前设备签发新 v3 会话。
        first_token = _login(first)
        second_token = _login(second)
        assert first.post(
            "/api/auth/credentials",
            json={"current_password": PASSWORD, "password": NEW_PASSWORD},
            headers={"Origin": ORIGIN},
        ).status_code == 200
        assert not hub.app.state.auth.is_cookie_valid(first_token)
        assert not hub.app.state.auth.is_cookie_valid(second_token)
        assert first.cookies.get(auth_core.AUTH_COOKIE_NAME, "").startswith("v3:")
        assert first.get("/api/ui-prefs").status_code == 200
        assert second.get("/api/ui-prefs").status_code == 401


@pytest.mark.parametrize("path", ["/ws/events", "/ws/threads/missing", "/ws/pc-sessions/missing", "/ws/pty"])
def test_browser_ws_rejects_cross_site_origin(hub, path):
    with TestClient(hub.app, base_url=ORIGIN) as client:
        _login(client)
        with pytest.raises(WebSocketDisconnect) as closed:
            with client.websocket_connect(path, headers={"Origin": "https://evil.example.com"}):
                pass
        assert closed.value.code == 4403


@pytest.mark.parametrize(
    "headers",
    [
        {"Origin": "http://evil.example.com"},
        {"Origin": "http://testserver:8080"},
        {"Origin": "https://testserver"},
        {"Sec-Fetch-Mode": "navigate"},
        {"User-Agent": "Mozilla/5.0"},
    ],
)
def test_browser_ws_rejects_same_site_foreign_origin_and_originless_browsers(hub, headers):
    with TestClient(hub.app, base_url=ORIGIN) as client:
        _login(client)
        with pytest.raises(WebSocketDisconnect) as closed:
            with client.websocket_connect("/ws/events", headers=headers):
                pass
        assert closed.value.code == 4403


def test_browser_ws_accepts_exact_origin_and_plain_local_tool(hub):
    with TestClient(hub.app, base_url=ORIGIN) as client:
        _login(client)
        with client.websocket_connect("/ws/events", headers={"Origin": ORIGIN}) as socket:
            assert socket.receive_json()["type"] == "events_snapshot"
        # 无 Origin、无浏览器特征头的本机工具保持兼容。
        with client.websocket_connect("/ws/events") as socket:
            assert socket.receive_json()["type"] == "events_snapshot"


@pytest.mark.parametrize("trigger", ["all_sessions", "credentials", "cross_slot"])
def test_events_disconnect_after_session_revocation(hub, trigger):
    with TestClient(hub.app, base_url=ORIGIN) as first, TestClient(hub.app, base_url=ORIGIN) as second:
        _login(first)
        _login(second)
        with first.websocket_connect("/ws/events", headers={"Origin": ORIGIN}) as socket:
            assert socket.receive_json()["type"] == "events_snapshot"
            _trigger_revoke(hub, second, trigger)
            with pytest.raises(WebSocketDisconnect) as closed:
                socket.receive_json()
            assert closed.value.code == 4401


class _FakePty:
    instances: list["_FakePty"] = []

    def __init__(self, **kwargs):
        self.master_fd = None
        self.write_fd = None
        self.writes: list[str] = []
        self.closed = False
        self.__class__.instances.append(self)

    def spawn(self):
        self.master_fd, self.write_fd = os.pipe()

    def write(self, data):
        self.writes.append(data)

    def resize(self, rows, cols):
        pass

    def extract_auth_hints(self, text):
        return None

    def close(self):
        if self.closed:
            return
        self.closed = True
        for name in ("master_fd", "write_fd"):
            fd = getattr(self, name)
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
                setattr(self, name, None)


@pytest.mark.parametrize("trigger", ["all_sessions", "credentials", "cross_slot"])
def test_pty_rejects_input_and_closes_after_session_revocation(hub, monkeypatch, trigger):
    _FakePty.instances.clear()
    monkeypatch.setattr(http_routes, "InteractivePtySession", _FakePty)
    with TestClient(hub.app, base_url=ORIGIN) as first, TestClient(hub.app, base_url=ORIGIN) as second:
        token = _login(first)
        _login(second)
        with first.websocket_connect("/ws/pty", headers={"Origin": ORIGIN}) as socket:
            assert socket.receive_json()["type"] == "output"
            session = _FakePty.instances[-1]
            _trigger_revoke(hub, second, trigger)
            # 跨槽吊销由后台巡检发现，等待鉴权生效后再发送输入，消除广播竞态。
            deadline = time.monotonic() + 2.5
            while hub.app.state.auth.is_cookie_valid(token) and time.monotonic() < deadline:
                time.sleep(0.02)
            assert hub.app.state.auth.is_cookie_valid(token) is False
            with pytest.raises(WebSocketDisconnect) as closed:
                socket.send_json({"type": "input", "data": "should-not-run"})
                socket.receive_json()
            assert closed.value.code == 4401
            assert session.writes == []
        # WebSocket 上下文退出后，服务端 finally 已完成 PTY 回收。
        assert session.closed is True


def test_pc_agent_rejects_origin_and_forwards_bound_host_id(hub, monkeypatch):
    token = hub.pc.issue_device_token("bound-host")
    with TestClient(hub.app, base_url=ORIGIN) as client:
        with pytest.raises(WebSocketDisconnect) as closed:
            with client.websocket_connect(
                "/ws/pc-agent",
                headers={"Origin": ORIGIN, "X-TailAI-PC-Token": token},
            ):
                pass
        assert closed.value.code == 4403

        seen = {}

        async def fake_handle_agent_ws(websocket, tailscale_ip, auth_host_id=None):
            seen["auth_host_id"] = auth_host_id
            await websocket.accept()
            await websocket.send_json({"type": "bound", "host_id": auth_host_id})

        monkeypatch.setattr(hub.pc, "handle_agent_ws", fake_handle_agent_ws)
        with client.websocket_connect(
            "/ws/pc-agent", headers={"X-TailAI-PC-Token": token}
        ) as socket:
            assert socket.receive_json() == {"type": "bound", "host_id": "bound-host"}
        assert seen["auth_host_id"] == "bound-host"

        wrong = client.post(
            "/api/pc/agent/sync",
            headers={"X-TailAI-PC-Token": token},
            json={"host_id": "other-host", "sessions": []},
        )
        assert wrong.status_code == 403
        correct = client.post(
            "/api/pc/agent/sync",
            headers={"X-TailAI-PC-Token": token},
            json={"host_id": "bound-host", "sessions": []},
        )
        assert correct.status_code == 200, correct.text
