"""阶段一后端回归：local / vps 运行模式能力位、本机免口令直连与单槽隐藏蓝绿概念。"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules import config, drain_control, http_routes
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


ENV_KEYS = (
    "HUB_RUNTIME_PROFILE",
    "HUB_DESKTOP_SHELL",
    "HUB_SLOT",
    "HUB_ACCESS_MODE",
    "HUB_ALLOWED_CIDRS",
    "HUB_TRUST_PROXY_IPS",
    "HUB_AUTH_USERNAME",
    "HUB_AUTH_PASSWORD",
    "HUB_AUTH_PASSWORD_HASH",
    "HUB_TRUST_ADMIN_NODE_HEADER",
    "HUB_ADMIN_NODE_TOKEN",
    "HUB_ADMIN_PANEL_URL",
    "HUB_EXITS_JSON",
    "HUB_WORKSPACES_JSON",
    "HUB_UPSTREAM_PROXY",
)


@pytest.fixture(autouse=True)
def _isolate_runtime_env(monkeypatch):
    """隔离宿主蓝绿槽与认证环境，避免测试间串扰。"""
    for key in ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(config, "IS_FROZEN", False)
    monkeypatch.setattr(config, "HUB_SLOT", "single")
    monkeypatch.setattr(drain_control, "HUB_SLOT", "single")


@pytest.fixture
def app_factory(tmp_path, monkeypatch):
    """构造零外部依赖的测试应用，并按用例回收数据库连接。"""
    created = []

    def make(exits=None):
        db = HubDatabase(tmp_path / f"runtime-{len(created)}.db")
        router = LocalExitProxyRouter(host="127.0.0.1", port=0)
        runner = ThreadRunManager(db=db, exit_router=router)
        monkeypatch.setattr(runner, "inspect_engines_status", AsyncMock(return_value=[]))
        exits_mock = AsyncMock(return_value=list(exits or []))
        monkeypatch.setattr(router, "list_exits_with_status", exits_mock)
        app = build_api_app(db=db, exit_router=router, runner=runner)
        created.append(db)
        return app, exits_mock

    yield make
    for db in created:
        db.close()


@pytest.mark.parametrize("value,expected", [("local", "local"), ("vps", "vps"),
                                            ("LOCAL", "local"), (" VPS ", "vps")])
def test_runtime_profile_explicit_env_wins(monkeypatch, value, expected):
    monkeypatch.setenv("HUB_RUNTIME_PROFILE", value)
    monkeypatch.setattr(config, "IS_FROZEN", True)
    monkeypatch.setattr(config, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setenv("HUB_DESKTOP_SHELL", "1")
    assert config.get_runtime_profile() == expected


@pytest.mark.parametrize("scenario,expected", [
    ("frozen", "local"),
    ("win32", "local"),
    ("darwin", "local"),
    ("desktop_shell", "local"),
    ("linux_server", "vps"),
    ("invalid_env_linux", "vps"),
])
def test_runtime_profile_detection(monkeypatch, scenario, expected):
    monkeypatch.delenv("HUB_RUNTIME_PROFILE", raising=False)
    monkeypatch.delenv("HUB_DESKTOP_SHELL", raising=False)
    monkeypatch.setattr(config, "IS_FROZEN", False)
    platform = "linux"
    if scenario == "frozen":
        monkeypatch.setattr(config, "IS_FROZEN", True)
    elif scenario in ("win32", "darwin"):
        platform = scenario
    elif scenario == "desktop_shell":
        monkeypatch.setenv("HUB_DESKTOP_SHELL", "1")
    elif scenario == "invalid_env_linux":
        monkeypatch.setenv("HUB_RUNTIME_PROFILE", "invalid-mode")
    monkeypatch.setattr(config, "sys", SimpleNamespace(platform=platform))
    assert config.get_runtime_profile() == expected


def test_runtime_capabilities_matrix(monkeypatch):
    monkeypatch.setenv("HUB_RUNTIME_PROFILE", "local")
    assert config.get_runtime_capabilities() == {
        "profile": "local",
        "show_exits": False,
        "show_pc_bridge": False,
        "show_admin_panel": False,
        "local_fs_picker": True,
        "local_preview_annotate": True,
        "allow_local_no_auth": True,
    }
    assert config.get_runtime_capabilities("vps") == {
        "profile": "vps",
        "show_exits": True,
        "show_pc_bridge": True,
        "show_admin_panel": True,
        "local_fs_picker": False,
        "local_preview_annotate": False,
        "allow_local_no_auth": False,
    }
    assert config.get_runtime_capabilities("unknown")["profile"] == "vps"


def test_admin_panel_url_defaults_empty_and_env_injectable(monkeypatch):
    monkeypatch.delenv("HUB_ADMIN_PANEL_URL", raising=False)
    assert config.DEFAULT_ADMIN_PANEL_URL == ""
    assert config.get_admin_panel_url() == ""
    monkeypatch.setenv("HUB_ADMIN_PANEL_URL", "https://admin.example.test/console")
    assert config.get_admin_panel_url() == "https://admin.example.test/console"


def _clear_builtin_text_env(monkeypatch):
    """清除内置出口与工作区的逐字段环境变量，确保验证默认中性文案。"""
    for exit_id in ("auto", "home_att", "vmrack_us", "vmrack_l3", "jiaren_us", "oracle_sg"):
        for suffix in ("NAME", "SHORT_NAME", "EXPECTED_HINT", "DESCRIPTION"):
            monkeypatch.delenv(f"HUB_EXIT_{exit_id.upper()}_{suffix}", raising=False)
    for workspace_id in ("default", "thesis", "ops", "admin_panel", "schematic"):
        for suffix in ("NAME", "PATH", "DESCRIPTION"):
            monkeypatch.delenv(f"HUB_WORKSPACE_{workspace_id.upper()}_{suffix}", raising=False)


def test_config_defaults_clean_private_infra_hardcoding(monkeypatch):
    _clear_builtin_text_env(monkeypatch)
    source = Path(config.__file__).read_text(encoding="utf-8")
    for token in ("192.0.2.1", "192.0.2.1", "192.0.2.1",
                  "panel.example.com", "npu" + "365" + "-panel", "甲骨文", "家人云", "VMRACK"):
        assert token not in source
    assert "npu" + "365" not in source.lower()

    forbidden = ("192.0.2.1", "192.0.2.1", "192.0.2.1",
                 "npu" + "365", "甲骨文", "家人云", "VMRACK", "AT&T", "新加坡", "美国")
    exits = config.merge_exits()
    assert set(exits) >= {"auto", "home_att", "vmrack_us", "vmrack_l3", "jiaren_us", "oracle_sg"}
    for spec in exits.values():
        text = " ".join(str(spec.get(key) or "") for key in
                        ("name", "short_name", "expected_hint", "description"))
        assert all(token not in text for token in forbidden)
        assert spec["name"] and spec["expected_hint"] and spec["description"]

    workspaces = config.merge_workspaces()
    assert [row["id"] for row in workspaces] == [row["id"] for row in config.DEFAULT_WORKSPACES]
    assert "admin_panel" in {row["id"] for row in workspaces}
    for row in workspaces:
        text = " ".join(str(row.get(key) or "") for key in ("id", "name", "path", "description"))
        assert all(token not in text for token in forbidden)
        assert row["path"].startswith(str(config.WORKSPACES_ROOT))


def test_builtin_exit_and_workspace_texts_env_injectable(monkeypatch):
    _clear_builtin_text_env(monkeypatch)
    monkeypatch.setenv("HUB_EXIT_ORACLE_SG_NAME", "自定义直连出口")
    monkeypatch.setenv("HUB_EXIT_ORACLE_SG_EXPECTED_HINT", "自定义直连提示")
    monkeypatch.setenv("HUB_EXIT_ORACLE_SG_DESCRIPTION", "自定义直连描述")
    monkeypatch.setenv("HUB_EXIT_VMRACK_US_SHORT_NAME", "自定义出口一")
    monkeypatch.setenv("HUB_EXITS_JSON", json.dumps({
        "home_att": {"name": "JSON 注入住宅出口", "expected_hint": "JSON 住宅提示"},
    }))
    exits = config.merge_exits()
    # 保留既有兼容出口 ID，同时环境变量与 HUB_EXITS_JSON 均可恢复文案。
    assert exits["oracle_sg"]["id"] == "oracle_sg"
    assert exits["oracle_sg"]["name"] == "自定义直连出口"
    assert exits["oracle_sg"]["expected_hint"] == "自定义直连提示"
    assert exits["oracle_sg"]["description"] == "自定义直连描述"
    assert exits["vmrack_us"]["short_name"] == "自定义出口一"
    assert exits["vmrack_us"]["mode"] == "socks5"
    assert exits["home_att"]["name"] == "JSON 注入住宅出口"
    assert exits["home_att"]["expected_hint"] == "JSON 住宅提示"

    monkeypatch.setenv("HUB_WORKSPACE_OPS_NAME", "自定义运维区")
    monkeypatch.setenv("HUB_WORKSPACE_OPS_DESCRIPTION", "自定义运维描述")
    monkeypatch.setenv("HUB_WORKSPACE_ADMIN_PANEL_PATH", "/tmp/custom-admin-panel")
    workspaces = {row["id"]: row for row in config.merge_workspaces()}
    assert workspaces["ops"]["name"] == "自定义运维区"
    assert workspaces["ops"]["description"] == "自定义运维描述"
    assert workspaces["admin_panel"]["path"] == "/tmp/custom-admin-panel"

    monkeypatch.setenv("HUB_WORKSPACES_JSON", json.dumps([
        {"id": "thesis", "path": "/tmp/thesis-custom", "name": "自定义文档区"},
    ]))
    merged = {row["id"]: row for row in config.merge_workspaces()}
    assert merged["thesis"]["name"] == "自定义文档区"
    assert merged["thesis"]["path"] == "/tmp/thesis-custom"


def test_local_bootstrap_skips_remote_exits_and_whois_and_allows_loopback_no_auth(
    app_factory, monkeypatch,
):
    monkeypatch.setenv("HUB_RUNTIME_PROFILE", "local")
    monkeypatch.setenv("HUB_ACCESS_MODE", "password")
    monkeypatch.setenv("HUB_AUTH_PASSWORD", "LocalBypassPass123")

    async def fail_whois(self, ip):
        raise AssertionError("local 模式不应触发 whois 查询")

    monkeypatch.setattr(http_routes.TailscaleWhoisCache, "lookup", fail_whois)
    app, exits_mock = app_factory(exits=[{"id": "remote-only", "name": "远端出口"}])

    with TestClient(app, base_url="http://testserver", client=("127.0.0.1", 50000)) as client:
        res = client.get("/api/bootstrap")
        assert res.status_code == 200
        data = res.json()
        assert data["runtime"] == {
            "profile": "local",
            "capabilities": {
                "profile": "local",
                "show_exits": False,
                "show_pc_bridge": False,
                "show_admin_panel": False,
                "local_fs_picker": True,
                "local_preview_annotate": True,
                "allow_local_no_auth": True,
            },
        }
        assert data["exits"] == [] and data["peer"] == {}
        assert data["auth"]["unlocked"] is True
        assert data["auth"]["auth_required"] is False
        assert exits_mock.await_count == 0

        status = client.get("/api/auth/status").json()
        assert status["unlocked"] is True
        assert status["auth_required"] is False
        assert client.get("/api/ui-prefs").status_code == 200

        with client.websocket_connect("/ws/events") as ws:
            event = ws.receive_json()
            assert event["type"] == "events_snapshot"
            # 超过鉴权巡检一轮后连接仍应保持，避免本地免口令 WS 被误踢。
            time.sleep(1.1)
            ws.send_text("ping")
            assert ws.receive_json() == {"type": "pong"}


@pytest.mark.parametrize("client_addr,headers", [
    (("203.0.113.9", 50001), {}),
    (("127.0.0.1", 50000), {"X-Forwarded-For": "100.64.0.1"}),  # privacy-audit: ignore
    (("127.0.0.1", 50000), {"X-Real-IP": "203.0.113.9"}),
])
def test_local_mode_does_not_bypass_non_loopback_or_proxied_requests(
    app_factory, monkeypatch, client_addr, headers,
):
    monkeypatch.setenv("HUB_RUNTIME_PROFILE", "local")
    monkeypatch.setenv("HUB_ACCESS_MODE", "password")
    monkeypatch.setenv("HUB_AUTH_PASSWORD", "LocalBypassPass123")
    app, _ = app_factory()
    with TestClient(app, base_url="http://testserver", client=client_addr) as client:
        status = client.get("/api/auth/status", headers=headers).json()
        assert status["unlocked"] is False
        assert status["auth_required"] is True
        assert client.get("/api/ui-prefs", headers=headers).status_code == 401
        assert client.get("/api/bootstrap", headers=headers).status_code == 401


def test_vps_bootstrap_and_auth_behavior_unchanged(app_factory, monkeypatch):
    monkeypatch.setenv("HUB_RUNTIME_PROFILE", "vps")
    monkeypatch.setenv("HUB_ACCESS_MODE", "password")
    monkeypatch.setenv("HUB_AUTH_PASSWORD", "VpsPass123456")

    whois_calls = []

    async def fake_whois(self, ip):
        whois_calls.append(ip)
        return {"ip": ip, "node": "vps-node", "user": "tester"}

    monkeypatch.setattr(http_routes.TailscaleWhoisCache, "lookup", fake_whois)
    app, exits_mock = app_factory(exits=[{"id": "remote-exit", "name": "远端出口"}])

    with TestClient(app, base_url="http://testserver", client=("127.0.0.1", 50000)) as client:
        status = client.get("/api/auth/status").json()
        assert status["unlocked"] is False
        assert status["auth_required"] is True
        assert client.get("/api/ui-prefs").status_code == 401
        assert client.get("/api/bootstrap").status_code == 401

        login = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "VpsPass123456"},
            headers={"Origin": "http://testserver"},
        )
        assert login.status_code == 200, login.text
        res = client.get("/api/bootstrap")
        assert res.status_code == 200
        data = res.json()
        assert data["runtime"] == {
            "profile": "vps",
            "capabilities": {
                "profile": "vps",
                "show_exits": True,
                "show_pc_bridge": True,
                "show_admin_panel": True,
                "local_fs_picker": False,
                "local_preview_annotate": False,
                "allow_local_no_auth": False,
            },
        }
        assert data["exits"] == [{"id": "remote-exit", "name": "远端出口"}]
        # vps 模式仍会触发 whois 缓存刷新，轮询等待异步快照回填节点信息。
        deadline = time.time() + 1.0
        refreshed = {}
        while time.time() < deadline:
            refreshed = client.get("/api/bootstrap").json()
            if refreshed["peer"].get("node") == "vps-node":
                break
            time.sleep(0.02)
        assert whois_calls
        assert refreshed["peer"] == {"ip": "127.0.0.1", "node": "vps-node", "user": "tester"}
        assert exits_mock.await_count >= 1


def test_single_slot_health_hides_bluegreen_fields(app_factory):
    monkeypatch_slot = config.HUB_SLOT
    assert monkeypatch_slot == "single"
    app, _ = app_factory()
    with TestClient(app, base_url="http://testserver", client=("127.0.0.1", 50000)) as client:
        data = client.get("/api/health").json()
        assert data["ok"] is True and data["service"] == "tail-ai-hub"
        assert set(data) == {"ok", "service", "ts"}
        bootstrap = client.get("/api/bootstrap").json()
        for key in ("slot", "instance_id", "draining", "active_count"):
            assert key not in bootstrap


def test_bluegreen_slot_health_keeps_existing_fields(app_factory, monkeypatch):
    monkeypatch.setenv("HUB_SLOT", "blue")
    monkeypatch.setattr(config, "HUB_SLOT", "blue")
    monkeypatch.setattr(drain_control, "HUB_SLOT", "blue")
    app, _ = app_factory()
    with TestClient(app, base_url="http://testserver", client=("127.0.0.1", 50000)) as client:
        data = client.get("/api/health").json()
        assert data["ok"] is True
        assert data["slot"] == "blue"
        assert {"slot", "instance_id", "pid", "draining", "active_count"} <= set(data)
        # 双槽同样应保留 runtime 字段，且不引入任何新槽位键。
        assert client.get("/api/bootstrap").json()["runtime"]["profile"] == "vps"


def test_single_slot_drain_is_silent_and_skips_cross_slot_peer_polling(monkeypatch, caplog):
    assert drain_control.is_dual_slot() is False
    runner = SimpleNamespace(
        active_count=lambda: 0,
        active_thread_ids=lambda: set(),
        queued_thread_ids=lambda: set(),
        is_queue_paused=lambda _tid: False,
        broadcast_global=lambda _event: None,
    )
    bridge = SimpleNamespace(active_session_ids=lambda: set())
    control = drain_control.DrainControl(runner, bridge)

    calls = []
    monkeypatch.setattr(control, "_read_foreign_run_leases",
                        lambda db: calls.append("leases") or [])
    monkeypatch.setattr(drain_control, "close_cli_pools", AsyncMock(return_value=None))

    class DB:
        def poll_peer_state(self):
            return 1, 1, 0

        def touch_instance_leases(self):
            pass

        def clear_instance_leases(self):
            pass

    async def fail_refresh(db):
        calls.append("refresh")
        raise AssertionError("single 模式不应执行跨槽刷新")

    with caplog.at_level(logging.DEBUG, logger="modules.drain_control"):
        assert asyncio.run(
            drain_control.DrainControl._refresh_cross_slot_progress(control, DB())
        ) is None
        assert asyncio.run(drain_control.DrainControl._fetch_peer_progress(None, {"http_port": 18881})) is None
        drain_control._drain_log(logging.ERROR, "排空静默测试日志")
        monkeypatch.setattr(control, "_refresh_cross_slot_progress", fail_refresh)

        async def scenario():
            control.start(DB(), lambda: ([], {}, 1), None)
            try:
                await asyncio.sleep(1.15)
                assert not control.maintenance.done()
                assert not control.lease_heartbeat.done()
            finally:
                await control.close(DB())

        asyncio.run(scenario())

    assert calls == []
    assert not any("跨槽" in record.getMessage() or "排空" in record.getMessage()
                   for record in caplog.records)


def test_bluegreen_slot_keeps_cross_slot_polling_enabled(monkeypatch):
    monkeypatch.setenv("HUB_SLOT", "green")
    monkeypatch.setattr(config, "HUB_SLOT", "green")
    monkeypatch.setattr(drain_control, "HUB_SLOT", "green")
    assert drain_control.is_dual_slot() is True
    runner = SimpleNamespace(
        active_count=lambda: 0,
        active_thread_ids=lambda: set(),
        queued_thread_ids=lambda: set(),
        is_queue_paused=lambda _tid: False,
        broadcast_global=lambda _event: None,
    )
    control = drain_control.DrainControl(runner, SimpleNamespace(active_session_ids=lambda: set()))
    calls = []
    monkeypatch.setattr(control, "_read_foreign_run_leases",
                        lambda db: calls.append("leases") or [])
    asyncio.run(control._refresh_cross_slot_progress(SimpleNamespace()))
    assert calls == ["leases"]
