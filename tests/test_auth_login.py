"""TailAI Hub 管理员账号密码认证、初始随机密码引导、防爆破与访问模式专项测试。"""

from __future__ import annotations

import asyncio
import hashlib
import io
import os
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi import WebSocketDisconnect
from fastapi.testclient import TestClient

from modules import auth_core, config as hub_config
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.edge_router import create_router, forward_headers
from modules.event_connectors import EventTriggerManager
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager


def _make_app(tmp_path: Path, *, monkeypatch: pytest.MonkeyPatch, env: dict[str, str] | None = None):
    for key in (
        "HUB_ACCESS_MODE",
        "HUB_ALLOWED_CIDRS",
        "HUB_TRUST_PROXY_IPS",
        "HUB_AUTH_USERNAME",
        "HUB_AUTH_PASSWORD",
        "HUB_AUTH_PASSWORD_HASH",
        "HUB_TRUST_ADMIN_NODE_HEADER",
        "HUB_ADMIN_NODE_TOKEN",
    ):
        monkeypatch.delenv(key, raising=False)
    for k, v in (env or {}).items():
        monkeypatch.setenv(k, v)
    db = HubDatabase(tmp_path / "hub.db")
    exit_router = LocalExitProxyRouter(host="127.0.0.1", port=0)
    runner = ThreadRunManager(db=db, exit_router=exit_router)
    pc_bridge = PCBridgeManager(db=db, runner=runner)
    app = build_api_app(db=db, exit_router=exit_router, runner=runner, pc_bridge=pc_bridge)
    return app, db


def test_pbkdf2_hash_verify_and_legacy_sha256_compat():
    hashed = auth_core.hash_password("S3curePass!99", iterations=210_000)
    assert auth_core.is_pbkdf2_hash(hashed)
    ok, upgrade = auth_core.verify_password("S3curePass!99", hashed)
    assert ok is True and upgrade is False
    bad, _ = auth_core.verify_password("wrong", hashed)
    assert bad is False

    legacy = hashlib.sha256(b"oldpass").hexdigest()
    assert auth_core.is_legacy_sha256_hash(legacy)
    ok_legacy, upgrade_legacy = auth_core.verify_password("oldpass", legacy)
    assert ok_legacy is True and upgrade_legacy is True


def test_network_access_modes_and_lan_cidrs(monkeypatch):
    monkeypatch.delenv("HUB_ACCESS_MODE", raising=False)
    monkeypatch.delenv("HUB_ALLOWED_CIDRS", raising=False)
    assert hub_config.get_access_mode() == "private"
    assert hub_config.is_network_access_allowed("127.0.0.1") is True
    assert hub_config.is_network_access_allowed("192.0.2.1") is True
    assert hub_config.is_network_access_allowed("192.168.1.25") is False
    assert hub_config.is_network_access_allowed("203.0.113.10") is False

    # 追加局域网段后放行对应内网，仍拒绝公网。
    monkeypatch.setenv("HUB_ALLOWED_CIDRS", "192.168.0.0/16, 10.0.0.0/8, invalid-cidr")
    assert hub_config.is_network_access_allowed("192.168.1.25") is True
    assert hub_config.is_network_access_allowed("127.0.0.1", x_real_ip="10.20.30.40") is True
    assert hub_config.is_network_access_allowed("127.0.0.1", x_real_ip="203.0.113.10") is False

    # password 模式网络层放行，交由应用层账号密码强制拦住。
    monkeypatch.setenv("HUB_ACCESS_MODE", "password")
    assert hub_config.is_network_access_allowed("203.0.113.10") is True
    assert hub_config.is_network_access_allowed("127.0.0.1", x_real_ip="203.0.113.10") is True
    # 非受信公网客户端不能伪造 X-Forwarded-For 绕过真实 IP 识别。
    assert hub_config.resolve_client_ip("203.0.113.10", x_forwarded_for="1.2.3.4") == "203.0.113.10"
    assert hub_config.resolve_client_ip("127.0.0.1", x_forwarded_for="198.51.100.7, 127.0.0.1") == "198.51.100.7"


def test_private_mode_default_no_password_and_optional_enable_disable(tmp_path, monkeypatch):
    app, db = _make_app(tmp_path, monkeypatch=monkeypatch)
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000)) as client:
        st = client.get("/api/auth/status").json()
        assert st["access_mode"] == "private"
        assert st["auth_required"] is False
        assert st["has_password"] is False
        assert st["unlocked"] is True
        assert st["username"] == "admin"
        assert st["can_disable_password"] is True

        # 启用账号密码保护（设置用户名与 8 位以上强密码）。
        r_set = client.post(
            "/api/auth/credentials",
            json={"username": "ops_admin", "password": "MyStrongPassword123"},
            headers={"Origin": "http://127.0.0.1"},
        )
        assert r_set.status_code == 200
        data = r_set.json()
        assert data["has_password"] is True
        assert data["username"] == "ops_admin"
        assert auth_core.is_pbkdf2_hash(db.get_setting("access_pass_hash"))

        # 清空 Cookie 后接口立即返回 401，且 /api/auth/status 不泄露用户名。
        client.cookies.clear()
        assert client.get("/api/ui-prefs").status_code == 401
        st_locked = client.get("/api/auth/status").json()
        assert st_locked["unlocked"] is False
        assert st_locked["username"] == ""

        # 错误用户名或密码均返回 403。
        assert client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "MyStrongPassword123"},
            headers={"Origin": "http://127.0.0.1"},
        ).status_code == 403

        # 正确用户名 + 密码登录成功。
        r_login = client.post(
            "/api/auth/login",
            json={"username": "ops_admin", "password": "MyStrongPassword123"},
            headers={"Origin": "http://127.0.0.1"},
        )
        assert r_login.status_code == 200
        assert client.get("/api/ui-prefs").status_code == 200

        # 关闭密码保护须验证当前密码。
        assert client.post(
            "/api/auth/credentials",
            json={"disable_password": True, "current_password": "wrong-password"},
            headers={"Origin": "http://127.0.0.1"},
        ).status_code == 403
        r_off = client.post(
            "/api/auth/credentials",
            json={"disable_password": True, "current_password": "MyStrongPassword123"},
            headers={"Origin": "http://127.0.0.1"},
        )
        assert r_off.status_code == 200
        assert r_off.json()["has_password"] is False
        client.cookies.clear()
        assert client.get("/api/ui-prefs").status_code == 200


def test_password_mode_generates_random_initial_password_once_and_blocks_disable(tmp_path, monkeypatch, capsys):
    app, db = _make_app(tmp_path, monkeypatch=monkeypatch, env={"HUB_ACCESS_MODE": "password"})
    captured = capsys.readouterr().err
    assert "初始密码:" not in captured
    assert str(tmp_path / "initial_admin_password.txt") in captured
    password_path = tmp_path / "initial_admin_password.txt"
    assert password_path.is_file()
    assert password_path.stat().st_mode & 0o777 == 0o600
    init_pass = password_path.read_text(encoding="utf-8").strip()
    assert len(init_pass) == 12
    assert init_pass not in captured
    assert auth_core.is_pbkdf2_hash(db.get_setting("access_pass_hash"))

    # 再次引导（模拟重启或另一蓝绿槽启动）不会覆盖密码，也不再打印明文密码。
    buf = io.StringIO()
    res2 = app.state.auth.bootstrap_initial_credentials(emit_banner=True, stream=buf)
    assert res2["initialized"] is False
    assert res2["generated_password"] == ""
    assert buf.getvalue() == ""

    with TestClient(app, base_url="http://127.0.0.1") as client:
        # 即使来源为公网 IP，也允许访问登录入口但未登录访问业务接口为 401。
        pub_headers = {"X-Real-IP": "203.0.113.55", "Origin": "http://127.0.0.1"}
        assert client.get("/api/ui-prefs", headers=pub_headers).status_code == 401
        st = client.get("/api/auth/status", headers=pub_headers).json()
        assert st["access_mode"] == "password"
        assert st["can_disable_password"] is False
        assert st["unlocked"] is False

        # 输错密码不得销毁一次性初始密码文件。
        r_bad = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "definitely-wrong"},
            headers=pub_headers,
        )
        assert r_bad.status_code == 403
        assert password_path.is_file()

        # 使用密码文件中的初始密码登录成功，文件随即自动销毁。
        r_ok = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": init_pass},
            headers=pub_headers,
        )
        assert r_ok.status_code == 200
        assert not password_path.exists()
        assert client.cookies.get(auth_core.AUTH_COOKIE_NAME, "").startswith("v3:")
        assert client.get("/api/ui-prefs", headers=pub_headers).status_code == 200

        # password 模式下禁止关闭密码保护。
        r_dis = client.post(
            "/api/auth/credentials",
            json={"disable_password": True, "current_password": init_pass},
            headers=pub_headers,
        )
        assert r_dis.status_code == 400

        # 退出全部设备后旧 Cookie 立即失效。
        saved_cookie = client.cookies.get(auth_core.AUTH_COOKIE_NAME)
        r_out = client.post("/api/auth/logout", json={"all_sessions": True}, headers=pub_headers)
        assert r_out.status_code == 200
        assert r_out.json()["revoked_all"] is True
        client.cookies.set(auth_core.AUTH_COOKIE_NAME, saved_cookie)
        assert client.get("/api/ui-prefs", headers=pub_headers).status_code == 401


def test_rate_limit_and_legacy_sha256_auto_upgrade(tmp_path, monkeypatch):
    app, db = _make_app(tmp_path, monkeypatch=monkeypatch)
    # 写入旧版无盐 SHA-256 口令，模拟存量升级场景。
    legacy_hash = hashlib.sha256(b"legacy9999").hexdigest()
    db.set_setting("access_pass_hash", legacy_hash)
    # 收窄限速阈值以便快速验证防爆破。
    app.state.auth.limiter = auth_core.LoginRateLimiter(window_seconds=120, max_attempts=3)

    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000)) as client:
        h = {"Origin": "http://127.0.0.1", "X-Real-IP": "100.64.0.9"}  # privacy-audit: ignore
        assert client.post("/api/auth/login", json={"username": "admin", "password": "bad1"}, headers=h).status_code == 403
        assert client.post("/api/auth/login", json={"username": "admin", "password": "bad2"}, headers=h).status_code == 403
        r3 = client.post("/api/auth/login", json={"username": "admin", "password": "bad3"}, headers=h)
        assert r3.status_code == 429
        assert int(r3.headers.get("Retry-After", "0")) > 0

        # 换一个 IP 用旧版 /api/auth/unlock 仅传 passcode 仍可登录，并自动平滑升级为 PBKDF2 散列。
        h2 = {"Origin": "http://127.0.0.1", "X-Real-IP": "100.64.0.10"}  # privacy-audit: ignore
        r_up = client.post("/api/auth/unlock", json={"passcode": "legacy9999"}, headers=h2)
        assert r_up.status_code == 200
        assert auth_core.is_pbkdf2_hash(db.get_setting("access_pass_hash"))


def test_cli_reset_password_invalidates_old_cookie(tmp_path):
    env = dict(os.environ)
    env["HUB_APP_ROOT"] = str(tmp_path)
    env["HUB_ACCESS_MODE"] = "password"
    proc = subprocess.run(
        [sys.executable, "app.py", "--reset-password", "boss"],
        cwd=str(Path(__file__).resolve().parents[1]),
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert "用户名:   boss" in proc.stdout
    assert "初始密码:" in proc.stdout
    db = HubDatabase(tmp_path / "data" / "hub.db")
    assert db.get_setting("access_username") == "boss"
    assert auth_core.is_pbkdf2_hash(db.get_setting("access_pass_hash"))
    assert int(db.get_setting("access_auth_version")) >= 2


def test_edge_router_respects_access_mode_and_keeps_internal_local(monkeypatch):
    router = create_router()
    monkeypatch.setenv("HUB_ACCESS_MODE", "password")
    with TestClient(router) as client:
        # 内部控制面即便在 password 模式下也绝不放行公网转发头或外部控制请求。
        r_int = client.get("/internal/runtime-status", headers={"X-Forwarded-For": "203.0.113.8"})
        assert r_int.status_code == 403


def _make_password_app(tmp_path, monkeypatch):
    return _make_app(
        tmp_path,
        monkeypatch=monkeypatch,
        env={
            "HUB_ACCESS_MODE": "password",
            "HUB_AUTH_USERNAME": "admin",
            "HUB_AUTH_PASSWORD": "S3cureInitialPass!99",
        },
    )


@pytest.mark.parametrize("value", ["1", "true", "YES", "on"])
def test_admin_node_header_trust_opt_in_and_token_precedence(monkeypatch, value):
    monkeypatch.delenv("HUB_ADMIN_NODE_TOKEN", raising=False)
    monkeypatch.setenv("HUB_TRUST_ADMIN_NODE_HEADER", value)
    assert hub_config.is_admin_node_header_trusted() is True
    assert hub_config.is_trusted_admin_node_request(
        "127.0.0.1", {"X-TailAI-Admin-Node": "1"}
    ) is True
    assert hub_config.is_trusted_admin_node_request(
        "::1", [(b"x-tailai-admin-node", b"1")]
    ) is True
    assert hub_config.is_trusted_admin_node_request(
        "127.0.0.1", {"X-TailAI-Admin-Node": " 1"}
    ) is False
    assert hub_config.is_trusted_admin_node_request(
        "203.0.113.8", {"X-TailAI-Admin-Node": "1"}
    ) is False

    monkeypatch.setenv("HUB_ADMIN_NODE_TOKEN", "  node-secret  ")
    assert hub_config.get_admin_node_token() == "node-secret"
    assert hub_config.is_trusted_admin_node_request(
        "127.0.0.1", {"X-TailAI-Admin-Node": "1", "X-TailAI-Admin-Node-Token": "wrong"}
    ) is False
    assert hub_config.is_trusted_admin_node_request(
        "127.0.0.1",
        {"x-tailai-admin-node": "1", "x-tailai-admin-node-token": "node-secret"},
    ) is True


def test_admin_node_default_fail_closed_and_password_http_bypass(tmp_path, monkeypatch):
    app, _ = _make_password_app(tmp_path, monkeypatch)
    admin_headers = {"X-TailAI-Admin-Node": "1"}
    with TestClient(app, base_url="http://testserver", client=("127.0.0.1", 50000)) as client:
        status = client.get("/api/auth/status", headers=admin_headers)
        assert status.status_code == 200
        assert status.json()["admin_node_bypass"] is False
        assert status.json()["unlocked"] is False
        assert client.get("/api/ui-prefs", headers=admin_headers).status_code == 401

        monkeypatch.setenv("HUB_TRUST_ADMIN_NODE_HEADER", "1")
        status = client.get("/api/auth/status", headers=admin_headers).json()
        assert status["admin_node_bypass"] is True
        assert status["unlocked"] is True
        assert client.get("/api/ui-prefs", headers=admin_headers).status_code == 200

        login = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "S3cureInitialPass!99"},
            headers={**admin_headers, "Origin": "http://testserver"},
        )
        assert login.status_code == 200
        assert login.json()["auth"]["admin_node_bypass"] is True
        unlock = client.post(
            "/api/auth/unlock",
            json={"passcode": "S3cureInitialPass!99"},
            headers={**admin_headers, "Origin": "http://testserver"},
        )
        assert unlock.status_code == 200
        assert unlock.json()["auth"]["admin_node_bypass"] is True

        logout = client.post(
            "/api/auth/logout",
            json={"all_sessions": True},
            headers={**admin_headers, "Origin": "http://testserver"},
        )
        assert logout.status_code == 200
        assert logout.json()["auth"]["unlocked"] is True
        assert logout.json()["auth"]["admin_node_bypass"] is True


def test_admin_node_requires_matching_token_and_bootstrap_uses_trusted_identity(tmp_path, monkeypatch):
    app, _ = _make_password_app(tmp_path, monkeypatch)
    monkeypatch.setenv("HUB_ADMIN_NODE_TOKEN", "node-secret")

    async def engines_ok(*args, **kwargs):
        return []

    async def exits_ok(*args, **kwargs):
        return []

    monkeypatch.setattr(ThreadRunManager, "inspect_engines_status", engines_ok)
    monkeypatch.setattr(LocalExitProxyRouter, "list_exits_with_status", exits_ok)
    headers = {"X-TailAI-Admin-Node": "1", "X-TailAI-Admin-Node-Token": "wrong"}
    with TestClient(app, base_url="http://testserver", client=("127.0.0.1", 50000)) as client:
        assert client.get("/api/ui-prefs", headers=headers).status_code == 401
        headers["X-TailAI-Admin-Node-Token"] = "node-secret"
        bootstrap = client.get("/api/bootstrap", headers=headers)
        assert bootstrap.status_code == 200
        assert bootstrap.json()["peer"] == {"ip": "admin-tunnel", "node": "管理员专属节点", "user": "admin"}
        assert bootstrap.json()["auth"]["admin_node_bypass"] is True


def test_public_client_cannot_forge_admin_node_even_with_trust_enabled(tmp_path, monkeypatch):
    app, _ = _make_password_app(tmp_path, monkeypatch)
    monkeypatch.setenv("HUB_TRUST_ADMIN_NODE_HEADER", "1")
    headers = {
        "X-TailAI-Admin-Node": "1",
        "X-TailAI-Admin-Node-Token": "node-secret",
        "X-Real-IP": "127.0.0.1",
        "X-Forwarded-For": "127.0.0.1",
    }
    with TestClient(app, base_url="http://testserver", client=("203.0.113.9", 50001)) as client:
        status = client.get("/api/auth/status", headers=headers).json()
        assert status["admin_node_bypass"] is False
        assert status["unlocked"] is False
        assert client.get("/api/ui-prefs", headers=headers).status_code == 401
        with pytest.raises(WebSocketDisconnect) as closed:
            with client.websocket_connect("/ws/events", headers=headers):
                pass
        assert closed.value.code == 4403


def test_admin_node_ws_bypass_survives_public_session_revocation(tmp_path, monkeypatch):
    app, _ = _make_password_app(tmp_path, monkeypatch)
    monkeypatch.setenv("HUB_TRUST_ADMIN_NODE_HEADER", "1")
    admin_headers = {"X-TailAI-Admin-Node": "1"}
    origin = "http://testserver"
    with (
        TestClient(app, base_url=origin, client=("127.0.0.1", 50000)) as admin,
        TestClient(app, base_url=origin, client=("203.0.113.9", 50001)) as public,
    ):
        assert admin.cookies.get(auth_core.AUTH_COOKIE_NAME) is None
        login = public.post(
            "/api/auth/login",
            json={"username": "admin", "password": "S3cureInitialPass!99"},
            headers={"Origin": origin},
        )
        assert login.status_code == 200
        with (
            admin.websocket_connect("/ws/events", headers={**admin_headers, "Origin": origin}) as admin_ws,
            public.websocket_connect("/ws/events", headers={"Origin": origin}) as public_ws,
        ):
            assert admin.cookies.get(auth_core.AUTH_COOKIE_NAME) is None
            assert admin_ws.receive_json()["type"] == "events_snapshot"
            assert public_ws.receive_json()["type"] == "events_snapshot"
            revoked = admin.post(
                "/api/auth/logout",
                json={"all_sessions": True},
                headers={**admin_headers, "Origin": origin},
            )
            assert revoked.status_code == 200
            with pytest.raises(WebSocketDisconnect) as closed:
                public_ws.receive_json()
            assert closed.value.code == 4401
            admin_ws.send_text("ping")
            assert admin_ws.receive_json() == {"type": "pong"}


def test_edge_router_strips_spoofed_headers_from_non_loopback_and_preserves_loopback_proxy():
    spoofed = [
        (b"X-TailAI-Admin-Node", b"1"),
        (b"x-tailai-admin-node-token", b"node-secret"),
        (b"X-Real-IP", b"127.0.0.1"),
        (b"X-Forwarded-For", b"127.0.0.1"),
        (b"X-Forwarded-Proto", b"https"),
        (b"host", b"example.com"),
    ]
    forwarded = forward_headers({"headers": spoofed, "client": ("203.0.113.9", 50000)})
    forwarded_map = dict(forwarded)
    assert b"x-tailai-admin-node" not in forwarded_map
    assert b"x-tailai-admin-node-token" not in forwarded_map
    assert b"x-forwarded-proto" not in forwarded_map
    assert forwarded_map[b"x-forwarded-for"] == b"203.0.113.9"
    assert forwarded_map[b"x-real-ip"] == b"203.0.113.9"
    assert forwarded_map[b"host"] == b"example.com"

    trusted = forward_headers({"headers": spoofed, "client": ("127.0.0.1", 50000)})
    assert (b"x-tailai-admin-node", b"1") in trusted
    assert (b"x-tailai-admin-node-token", b"node-secret") in trusted
    assert (b"x-real-ip", b"127.0.0.1") in trusted
    assert (b"x-forwarded-for", b"127.0.0.1") in trusted
    assert (b"x-forwarded-proto", b"https") in trusted
    fallback = forward_headers({"headers": [], "client": ("::1", 50000)})
    assert fallback == [(b"x-forwarded-for", b"::1")]


def test_password_mode_rate_limit_uses_independent_real_forwarded_ips(tmp_path, monkeypatch):
    app, _ = _make_password_app(tmp_path, monkeypatch)
    app.state.auth.limiter = auth_core.LoginRateLimiter(window_seconds=120, max_attempts=3)
    origin = "http://testserver"
    with TestClient(app, base_url=origin, client=("127.0.0.1", 50000)) as client:
        first = {"Origin": origin, "X-Real-IP": "198.51.100.10"}
        second = {"Origin": origin, "X-Real-IP": "198.51.100.11"}
        for index in range(3):
            response = client.post("/api/auth/login", json={"username": "admin", "password": f"bad-{index}"}, headers=first)
            assert response.status_code == (429 if index == 2 else 403)
        assert client.post(
            "/api/auth/login", json={"username": "admin", "password": "bad-other"}, headers=second
        ).status_code == 403

    with TestClient(app, base_url=origin, client=("203.0.113.9", 50001)) as public:
        for index in range(3):
            response = public.post(
                "/api/auth/login",
                json={"username": "admin", "password": f"bad-public-{index}"},
                headers={"Origin": origin, "X-Real-IP": f"198.51.100.{20 + index}"},
            )
            assert response.status_code == (429 if index == 2 else 403)


def test_password_mode_webhook_rejects_unsigned_but_private_mode_stays_compatible(tmp_path, monkeypatch):
    monkeypatch.setenv("HUB_ACCESS_MODE", "password")
    db = HubDatabase(tmp_path / "events.db")
    try:
        db.create_event_trigger(
            name="unsigned", trigger_type="webhook", trigger_id="unsigned",
            config={"credential_ref": "webhook:unsigned"},
        )
        manager = EventTriggerManager(db, None, slot="single")
        unsigned = asyncio.run(manager.handle_webhook("unsigned", b'{"title":"x"}'))
        assert unsigned["ok"] is False
        assert "凭据缺失" in unsigned["error"]
        invalid = asyncio.run(manager.handle_webhook(
            "unsigned", b'{"title":"x"}', {"X-Hub-Signature-256": "sha256=" + "0" * 64}
        ))
        assert invalid["ok"] is False
        monkeypatch.setenv("HUB_ACCESS_MODE", "private")
        assert asyncio.run(manager.handle_webhook("unsigned", b'{"title":"x"}'))["ok"] is True
    finally:
        db.close()
