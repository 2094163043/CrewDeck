"""局域网 / Tailscale 手机扫码接力模块测试。"""

from __future__ import annotations

from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

from modules import lan_pairing
from modules.lan_pairing import (
    LanPairingManager,
    detect_local_access_ips,
    is_lan_or_tailscale_ip,
    register_lan_pairing_routes,
)


def _token_from_url(url: str) -> str:
    query = parse_qs(urlsplit(url).query)
    return query["token"][0]


# ---------------------------------------------------------------------------
# IP 识别与探测
# ---------------------------------------------------------------------------


class TestIpClassification:
    @pytest.mark.parametrize(
        "ip",
        [
            "127.0.0.1",
            "127.10.20.30",
            "::1",
            "10.0.0.1",  # privacy-audit: ignore
            "10.255.255.254",  # privacy-audit: ignore
            "172.16.0.1",  # privacy-audit: ignore
            "172.31.255.254",  # privacy-audit: ignore
            "192.168.0.1",  # privacy-audit: ignore
            "192.168.50.23",  # privacy-audit: ignore
            "100.64.0.1",  # privacy-audit: ignore
            "100.64.0.254",  # privacy-audit: ignore
            "::ffff:192.168.1.10",  # privacy-audit: ignore
        ],
    )
    def test_allows_loopback_lan_and_tailscale(self, ip):
        assert is_lan_or_tailscale_ip(ip) is True
        assert LanPairingManager.is_lan_or_tailscale_ip(ip) is True

    @pytest.mark.parametrize(
        "ip",
        [
            "8.8.8.8",
            "1.1.1.1",
            "203.0.113.9",
            "172.15.255.255",
            "172.32.0.1",
            "100.63.255.255",
            "100.128.0.1",
            "169.254.1.2",
            "224.0.0.1",
            "0.0.0.0",
            "2001:4860:4860::8888",
            "fe80::1",
            "",
            "not-an-ip",
            None,
        ],
    )
    def test_rejects_public_link_local_and_invalid(self, ip):
        assert is_lan_or_tailscale_ip(ip) is False
        assert LanPairingManager.is_lan_or_tailscale_ip(ip) is False

    def test_detect_local_access_ips_filters_and_prefers(self, monkeypatch):
        monkeypatch.setattr(
            lan_pairing,
            "_collect_ips_from_ip_command",
            lambda: [
                "127.0.0.1",
                "169.254.10.20",
                "172.17.0.1",  # privacy-audit: ignore
                "192.168.1.88",  # privacy-audit: ignore
                "100.64.0.103",  # privacy-audit: ignore
                "8.8.8.8",
            ],
        )
        monkeypatch.setattr(
            lan_pairing,
            "_collect_ips_from_socket",
            lambda: ["10.1.2.3", "192.168.1.88", "100.64.0.2", "100.200.0.1"],  # privacy-audit: ignore
        )
        result = detect_local_access_ips()
        assert set(result.keys()) == {"lan_ips", "tailscale_ips", "preferred_ip"}
        assert result["lan_ips"] == ["192.168.1.88", "10.1.2.3", "172.17.0.1"]  # privacy-audit: ignore
        assert result["tailscale_ips"] == ["100.64.0.2", "100.64.0.103"]  # privacy-audit: ignore
        assert result["preferred_ip"] == "192.168.1.88"  # privacy-audit: ignore
        assert "127.0.0.1" not in result["lan_ips"]
        assert "169.254.10.20" not in result["lan_ips"]
        assert "8.8.8.8" not in result["lan_ips"]

    def test_detect_local_access_ips_exception_safe(self, monkeypatch):
        def boom():
            raise RuntimeError("探测失败")

        monkeypatch.setattr(lan_pairing, "_collect_ips_from_ip_command", boom)
        monkeypatch.setattr(lan_pairing, "_collect_ips_from_socket", boom)
        result = detect_local_access_ips()
        assert result == {"lan_ips": [], "tailscale_ips": [], "preferred_ip": ""}

    def test_detect_local_access_ips_real_environment_shape(self):
        result = detect_local_access_ips()
        assert isinstance(result["lan_ips"], list)
        assert isinstance(result["tailscale_ips"], list)
        assert isinstance(result["preferred_ip"], str)
        for ip in result["lan_ips"]:
            assert is_lan_or_tailscale_ip(ip) is True
            assert ip.startswith("100.") is False
            assert ip.startswith("127.") is False
            assert ip.startswith("169.254.") is False
        for ip in result["tailscale_ips"]:
            assert is_lan_or_tailscale_ip(ip) is True
            assert ip.startswith("100.") is True


# ---------------------------------------------------------------------------
# LanPairingManager
# ---------------------------------------------------------------------------


class TestLanPairingManager:
    def test_default_state_disabled_and_no_session(self):
        manager = LanPairingManager()
        assert manager.enabled is False
        assert manager.token_ttl_sec == 300
        status = manager.status()
        assert status["enabled"] is False
        assert status["active_paired_sessions"] == 0
        assert status["pending_token"] is None
        assert manager.is_paired_session_valid("anything") is False
        ok, token, reason = manager.verify_and_consume_pairing_token("anything")
        assert (ok, token, reason) == (False, "", "disabled")

    def test_enable_issues_once_token_and_consumes_once(self):
        manager = LanPairingManager()
        result = manager.enable(18880, ttl_sec=120, host_override="192.168.1.50")  # privacy-audit: ignore
        assert result["enabled"] is True
        assert result["pairing_url"].startswith("http://192.168.1.50:18880/api/lan-pairing/pair?token=")  # privacy-audit: ignore
        assert result["qr_payload"] == result["pairing_url"]
        raw_token = _token_from_url(result["pairing_url"])
        assert result["token_preview"].startswith(raw_token[:4])
        assert result["token_preview"].endswith(raw_token[-4:])
        assert raw_token not in result["token_preview"]
        assert result["expires_at"] > 0
        assert "lan_ips" in result["ips"] and "tailscale_ips" in result["ips"]

        # 内存中绝不保存明文令牌，仅保存 SHA-256 哈希。
        serialized_tokens = repr(manager.tokens)
        assert raw_token not in serialized_tokens
        assert len(manager.tokens) == 1
        record = next(iter(manager.tokens.values()))
        assert len(record["token_hash"]) == 64
        assert record["consumed"] is False

        ok, session_token, reason = manager.verify_and_consume_pairing_token(raw_token)
        assert ok is True
        assert reason == ""
        assert session_token
        assert manager.is_paired_session_valid(session_token) is True
        assert session_token not in repr(manager.active_paired_sessions)

        # 二次重放必须拒绝，且不影响已签发的会话。
        ok2, session2, reason2 = manager.verify_and_consume_pairing_token(raw_token)
        assert (ok2, session2, reason2) == (False, "", "consumed")
        assert manager.is_paired_session_valid(session_token) is True
        assert manager.is_paired_session_valid("") is False

        # 无效令牌拒绝。
        ok3, session3, reason3 = manager.verify_and_consume_pairing_token("not-a-token")
        assert (ok3, session3, reason3) == (False, "", "invalid")

    def test_expired_token_rejected(self):
        manager = LanPairingManager()
        result = manager.enable(18880, ttl_sec=30, host_override="192.168.1.50")  # privacy-audit: ignore
        raw_token = _token_from_url(result["pairing_url"])
        expires_at = result["expires_at"]
        ok, token, reason = manager.verify_and_consume_pairing_token(raw_token, now=expires_at + 0.001)
        assert (ok, token, reason) == (False, "", "expired")
        # 过期失败不应产生会话。
        assert manager.active_paired_sessions == set()

    def test_refresh_revokes_old_unconsumed_token(self):
        manager = LanPairingManager()
        first = manager.enable(18880, ttl_sec=300, host_override="192.168.1.50")  # privacy-audit: ignore
        old_token = _token_from_url(first["pairing_url"])
        second = manager.refresh_token()
        new_token = _token_from_url(second["pairing_url"])
        assert new_token != old_token
        assert second["token_preview"] != first["token_preview"]

        ok_old, session_old, reason_old = manager.verify_and_consume_pairing_token(old_token)
        assert ok_old is False
        assert session_old == ""
        assert reason_old in ("consumed", "invalid")

        ok_new, session_new, reason_new = manager.verify_and_consume_pairing_token(new_token)
        assert (ok_new, reason_new) == (True, "")
        assert manager.is_paired_session_valid(session_new) is True

    def test_refresh_requires_enabled(self):
        manager = LanPairingManager()
        with pytest.raises(ValueError):
            manager.refresh_token()

    def test_disable_revokes_pending_tokens_and_sessions(self):
        manager = LanPairingManager()
        first = manager.enable(18880, ttl_sec=300, host_override="192.168.1.50")  # privacy-audit: ignore
        token1 = _token_from_url(first["pairing_url"])
        ok, session_token, _ = manager.verify_and_consume_pairing_token(token1)
        assert ok is True
        # 再刷新出一个未消费令牌，验证 disable 一并吊销。
        second = manager.refresh_token()
        pending_token = _token_from_url(second["pairing_url"])

        result = manager.disable_and_revoke_all()
        assert result["ok"] is True
        assert result["enabled"] is False
        assert result["revoked_tokens"] == 1
        assert result["revoked_sessions"] == 1
        assert result["revoked_total"] == 2
        assert manager.enabled is False
        assert manager.tokens == {}
        assert manager.active_paired_sessions == set()
        assert manager.is_paired_session_valid(session_token) is False
        ok2, session2, reason2 = manager.verify_and_consume_pairing_token(pending_token)
        assert (ok2, session2, reason2) == (False, "", "disabled")
        assert manager.status()["active_paired_sessions"] == 0

    def test_status_never_leaks_plaintext_tokens(self):
        manager = LanPairingManager()
        result = manager.enable(18880, ttl_sec=300, host_override="192.168.1.50")  # privacy-audit: ignore
        raw_token = _token_from_url(result["pairing_url"])
        status = manager.status()
        assert status["enabled"] is True
        assert status["pending_token"] is not None
        assert status["pending_token"]["token_preview"] == result["token_preview"]
        assert status["pending_token"]["expires_at"] == pytest.approx(result["expires_at"])
        assert raw_token not in repr(status)

        ok, session_token, _ = manager.verify_and_consume_pairing_token(raw_token)
        assert ok is True
        status_after = manager.status()
        assert status_after["pending_token"] is None
        assert status_after["pending_tokens"] == 0
        assert status_after["active_paired_sessions"] == 1
        assert raw_token not in repr(status_after)
        assert session_token not in repr(status_after)


# ---------------------------------------------------------------------------
# FastAPI 路由
# ---------------------------------------------------------------------------


def _build_app(manager, *, local_mode=True, authorized=True):
    app = FastAPI()
    issued: list[str] = []

    def issue_cookie(request, response, token):
        issued.append(token)
        response.set_cookie("tailai_unlock", token, httponly=True, samesite="lax")

    register_lan_pairing_routes(
        app,
        manager,
        require_local_fn=lambda: local_mode,
        issue_session_cookie_fn=issue_cookie,
        is_authorized_fn=lambda request: authorized,
    )
    return app, issued


class TestLanPairingRoutes:
    def test_vps_mode_enable_and_refresh_return_403(self):
        manager = LanPairingManager()
        app, _ = _build_app(manager, local_mode=False, authorized=True)
        with TestClient(app) as client:
            enable_resp = client.post("/api/lan-pairing/enable", json={"port": 18880})
            assert enable_resp.status_code == 403
            assert manager.enabled is False
            refresh_resp = client.post("/api/lan-pairing/refresh")
            assert refresh_resp.status_code == 403
            assert manager.enabled is False

    def test_local_mode_enable_pair_redirect_cookie_and_disable(self):
        manager = LanPairingManager()
        app, issued = _build_app(manager, local_mode=True, authorized=True)
        with TestClient(app, client=("192.168.50.10", 50000), follow_redirects=False) as client:  # privacy-audit: ignore
            enable_resp = client.post(
                "/api/lan-pairing/enable",
                json={"port": 18880, "ttl_sec": 120, "host_override": "192.168.50.10"},  # privacy-audit: ignore
            )
            assert enable_resp.status_code == 200
            enable_data = enable_resp.json()
            assert enable_data["ok"] is True
            assert enable_data["enabled"] is True
            assert enable_data["qr_payload"] == enable_data["pairing_url"]
            token = _token_from_url(enable_data["pairing_url"])

            pair_resp = client.get(f"/api/lan-pairing/pair?token={token}")
            assert pair_resp.status_code == 302
            assert pair_resp.headers["location"] == "/"
            set_cookie = pair_resp.headers.get("set-cookie", "")
            assert "tailai_unlock=" in set_cookie
            assert issued, "issue_session_cookie_fn 必须被调用"
            session_token = issued[-1]
            assert manager.is_paired_session_valid(session_token) is True

            # 同一令牌二次扫码必须拒绝。
            replay_resp = client.get(f"/api/lan-pairing/pair?token={token}")
            assert replay_resp.status_code == 401

            status_resp = client.get("/api/lan-pairing/status")
            assert status_resp.status_code == 200
            status_data = status_resp.json()
            assert status_data["enabled"] is True
            assert status_data["active_paired_sessions"] == 1
            assert token not in status_resp.text
            assert session_token not in status_resp.text

            disable_resp = client.post("/api/lan-pairing/disable")
            assert disable_resp.status_code == 200
            disable_data = disable_resp.json()
            assert disable_data["ok"] is True
            assert disable_data["enabled"] is False
            assert disable_data["revoked_sessions"] == 1
            assert manager.is_paired_session_valid(session_token) is False
            assert manager.enabled is False

    def test_pair_rejects_public_source_ip(self):
        manager = LanPairingManager()
        result = manager.enable(18880, ttl_sec=120, host_override="192.168.50.10")  # privacy-audit: ignore
        token = _token_from_url(result["pairing_url"])
        app, _ = _build_app(manager, local_mode=True, authorized=True)
        with TestClient(app, client=("8.8.8.8", 40000), follow_redirects=False) as client:
            resp = client.get(f"/api/lan-pairing/pair?token={token}")
            assert resp.status_code == 403
        # 公网来源被拒绝时不应消费令牌，本机来源仍可使用。
        with TestClient(app, client=("127.0.0.1", 40000), follow_redirects=False) as client:
            resp = client.get(f"/api/lan-pairing/pair?token={token}")
            assert resp.status_code == 302

    def test_pair_errors_are_clear(self):
        manager = LanPairingManager()
        app, _ = _build_app(manager, local_mode=True, authorized=True)
        with TestClient(app, client=("192.168.50.10", 50000), follow_redirects=False) as client:  # privacy-audit: ignore
            disabled_resp = client.get("/api/lan-pairing/pair?token=abc")
            assert disabled_resp.status_code == 403
            assert disabled_resp.json()["reason"] == "disabled"

            manager.enable(18880, ttl_sec=120, host_override="192.168.50.10")  # privacy-audit: ignore
            invalid_resp = client.get("/api/lan-pairing/pair?token=abc")
            assert invalid_resp.status_code == 401
            assert invalid_resp.json()["reason"] == "invalid"

    def test_unauthorized_and_local_status_rules(self):
        manager = LanPairingManager()
        app, _ = _build_app(manager, local_mode=True, authorized=False)
        with TestClient(app, client=("192.168.50.10", 50000)) as client:  # privacy-audit: ignore
            assert client.post("/api/lan-pairing/enable").status_code == 403
            assert client.post("/api/lan-pairing/disable").status_code == 403
            assert client.get("/api/lan-pairing/status").status_code == 403
        # local 模式回环直连允许读取状态。
        with TestClient(app, client=("127.0.0.1", 50000)) as client:
            status_resp = client.get("/api/lan-pairing/status")
            assert status_resp.status_code == 200
            assert status_resp.json()["enabled"] is False
