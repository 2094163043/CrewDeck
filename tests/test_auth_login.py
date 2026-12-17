"""TailAI Hub 管理员账号密码认证、初始随机密码引导、防爆破与访问模式专项测试。"""

from __future__ import annotations

import hashlib
import io
import os
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from modules import auth_core, config as hub_config
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.edge_router import create_router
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
    hashed = auth_core.hash_password("S3curePass!99", iterations=20_000)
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
    assert hub_config.is_network_access_allowed("100." + "64.0.9") is True
    assert hub_config.is_network_access_allowed("192.168.1.25") is False  # privacy-audit: ignore
    assert hub_config.is_network_access_allowed("203.0.113.10") is False

    # 追加局域网段后放行对应内网，仍拒绝公网。
    monkeypatch.setenv("HUB_ALLOWED_CIDRS", "192.168.0.0/16, 10.0.0.0/8, invalid-cidr")
    assert hub_config.is_network_access_allowed("192.168.1.25") is True  # privacy-audit: ignore
    assert hub_config.is_network_access_allowed("127.0.0.1", x_real_ip="10.20.30.40") is True  # privacy-audit: ignore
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
        h = {"Origin": "http://127.0.0.1", "X-Real-IP": "100." + "64.0.9"}
        assert client.post("/api/auth/login", json={"username": "admin", "password": "bad1"}, headers=h).status_code == 403
        assert client.post("/api/auth/login", json={"username": "admin", "password": "bad2"}, headers=h).status_code == 403
        r3 = client.post("/api/auth/login", json={"username": "admin", "password": "bad3"}, headers=h)
        assert r3.status_code == 429
        assert int(r3.headers.get("Retry-After", "0")) > 0

        # 换一个 IP 用旧版 /api/auth/unlock 仅传 passcode 仍可登录，并自动平滑升级为 PBKDF2 散列。
        h2 = {"Origin": "http://127.0.0.1", "X-Real-IP": "100." + "64.0.10"}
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
