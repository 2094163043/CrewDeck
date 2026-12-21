from __future__ import annotations

import asyncio
import base64
import datetime
import json
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from app import create_app
from modules.agy_quota_probe import parse_agy_usage_output
from modules.cli_runners import StreamTurnAccumulator, _apply_kimi_api_key_env, build_cli_command
from modules.config import DEFAULT_EXITS, ENGINE_SPECS, get_engine_ui_meta, is_tailnet_request_allowed, resolve_effective_exit_id
from modules.context_bridge import prepare_turn_context
from modules.custom_providers import (
    OFFICIAL_BASE,
    OFFICIAL_ID,
    OFFICIAL_SETTING,
    configure_official,
    delete_custom_provider,
    list_custom_providers,
    official_provider,
    set_glm_config,
    upsert_custom_provider,
    validate_public_base_url,
)
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.pty_manager import InteractivePtySession
from modules.usage_core import (
    estimate_turn_cost_usd,
    inspect_kimi_local_auth,
    inspect_workbuddy_local_auth,
)
from modules.workbuddy_checkin import WorkBuddyCheckinManager, pick_random_daytime_ts


def test_tailnet_ip_boundary():
    assert is_tailnet_request_allowed("100.127.255.255") is True
    assert is_tailnet_request_allowed("fd7a:115c:a1e0::1") is True
    assert is_tailnet_request_allowed("127.0.0.1", x_real_ip="100.127.255.255") is True
    assert is_tailnet_request_allowed("203.0.113.9") is False
    assert is_tailnet_request_allowed("127.0.0.1", x_real_ip="203.0.113.9") is False
    assert is_tailnet_request_allowed("127.0.0.1", x_forwarded_for="100.127.255.255, 8.8.8.8") is False


@pytest.mark.parametrize("chosen", ["auto", "unknown"])
def test_smart_exit_resolution(chosen):
    for engine in ENGINE_SPECS:
        expected = "home_att" if engine == "claude" else "oracle_sg"
        assert resolve_effective_exit_id(chosen, engine) == expected
    assert resolve_effective_exit_id(chosen, "unknown") == "oracle_sg"
    for configured in (None, "", "auto", "unknown"):
        assert resolve_effective_exit_id(chosen, OFFICIAL_ID, configured) == "vmrack_us"
        assert resolve_effective_exit_id(chosen, "custom_abc123", configured) == "oracle_sg"
    assert resolve_effective_exit_id(chosen, OFFICIAL_ID, "oracle_sg") == "oracle_sg"
    assert resolve_effective_exit_id(chosen, "custom_abc123", "home_att") == "home_att"
    assert resolve_effective_exit_id("jiaren_us", OFFICIAL_ID, "home_att") == "jiaren_us"
    assert resolve_effective_exit_id("vmrack_l3", OFFICIAL_ID, "home_att") == "vmrack_l3"
    assert resolve_effective_exit_id("vmrack_l3", "workbuddy") == "vmrack_l3"
    assert resolve_effective_exit_id("home_att", "workbuddy") == "home_att"
    assert resolve_effective_exit_id("oracle_sg", "claude") == "oracle_sg"


@pytest.mark.parametrize("engine,supported,display_mode,group_mode,remote_balance", [
    ("droid", True, "windows", "none", True),
    ("agy", True, "windows", "agy_family", False),
    ("codex", True, "windows", "none", True),
    ("claude", True, "windows", "none", True),
    ("kimi", True, "windows", "none", False),
    ("glm", True, "windows", "none", False),
    ("workbuddy", True, "credits", "none", False),
    ("workbuddy_intl", True, "credits", "none", False),
    ("muse", True, "windows", "none", True),
    ("deepseek", True, "remote_balance", "none", True),
    ("pi", True, "remote_balance", "none", True),
    ("openclaw", False, "none", "none", False),
])
def test_engine_composer_quota_capabilities(engine, supported, display_mode, group_mode, remote_balance):
    expected = {
        "composer_quota_supported": supported,
        "quota_display_mode": display_mode,
        "quota_model_group_mode": group_mode,
        "supports_remote_balance": remote_balance,
    }
    # ENGINE_SPECS 是声明真源，get_engine_ui_meta() 必须原样展开给前端。
    declared = ENGINE_SPECS[engine]["ui_capabilities"]
    assert {key: declared[key] for key in expected} == expected
    assert {key: get_engine_ui_meta()[engine][key] for key in expected} == expected


def test_engine_composer_quota_capability_contract():
    meta = get_engine_ui_meta()
    assert meta.keys() == ENGINE_SPECS.keys()
    for engine, capabilities in meta.items():
        assert type(capabilities["composer_quota_supported"]) is bool, engine
        assert type(capabilities["supports_remote_balance"]) is bool, engine
        assert capabilities["quota_display_mode"] in {"windows", "credits", "remote_balance", "none"}, engine
        assert capabilities["quota_model_group_mode"] in {"agy_family", "none"}, engine
        assert capabilities["composer_quota_supported"] == (capabilities["quota_display_mode"] != "none"), engine


def test_engine_ui_meta_defaults_for_undeclared_capabilities(monkeypatch):
    monkeypatch.setitem(ENGINE_SPECS, "future_engine", {
        "name": "Future Engine", "display_label": "Future", "short_label": "Future",
    })
    expected = {
        "composer_quota_supported": False,
        "quota_display_mode": "none",
        "quota_model_group_mode": "none",
        "supports_remote_balance": False,
    }
    capabilities = get_engine_ui_meta()["future_engine"]
    assert {key: capabilities[key] for key in expected} == expected
    # 返回值仍是独立副本，调用方修改默认能力不能污染后续读取。
    capabilities["composer_quota_supported"] = True
    capabilities["quota_display_mode"] = "windows"
    fresh = get_engine_ui_meta()["future_engine"]
    assert {key: fresh[key] for key in expected} == expected


def test_pty_default_exit():
    router = LocalExitProxyRouter()
    assert router.pty_exit_id == "oracle_sg"
    auth = base64.b64encode(f"pty_active:{router.secret}".encode()).decode()
    router.pty_exit_id = "unknown"
    assert router._resolve_route_from_auth({"proxy-authorization": f"Basic {auth}"}) == "oracle_sg"


def test_official_provider_default_exit(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / "official.db")
    router = LocalExitProxyRouter()
    model = "gpt-4.1-mini"
    key = "测试用密钥"
    db.set_setting(OFFICIAL_SETTING, dict(api_key=key, models=[model], default_model=model, updated_at=1))
    assert official_provider(db)["default_exit"] == "vmrack_us"
    fetch = AsyncMock(return_value=[model])
    monkeypatch.setattr("modules.custom_providers.fetch_remote_models", fetch)
    for args, expected in [((), "vmrack_us"), (("oracle_sg",), "oracle_sg"), (("",), "vmrack_us"),
                           (("vmrack_l3",), "vmrack_l3")]:
        asyncio.run(configure_official(db, router, key, *args))
        fetch.assert_awaited_with(OFFICIAL_BASE, key, router, expected)
        assert db.get_setting(OFFICIAL_SETTING)["default_exit"] == expected
        assert official_provider(db)["default_exit"] == expected
    fetch.reset_mock()
    for invalid in ("auto", "unknown"):
        with pytest.raises(ValueError, match="^请选择有效的出口线路$"):
            asyncio.run(configure_official(db, router, key, invalid))
    fetch.assert_not_awaited()


def test_cross_model_handoff_and_delta_sync(tmp_path: Path):
    db = HubDatabase(tmp_path / "hub_test.db")
    t = db.create_thread(title="新对话", preferred_engine="agy")
    m1 = db.add_message(t["id"], "user", "先用 Gemini 设计数据库表", engine="agy")
    m2 = db.add_message(t["id"], "assistant", "设计了 users 和 orders 两张表", engine="agy", model="gemini-2.5-pro")
    db.update_thread(t["id"], engine_sessions={"agy": {"session_id": "agy-s1", "synced_msg_id": m2["id"]}})

    p1 = prepare_turn_context(
        db.list_messages(t["id"]),
        db.get_thread(t["id"])["engine_sessions"],
        "agy",
        "加上索引建议",
        "/tmp",
    )
    assert p1.resume_session_id == "agy-s1"
    assert p1.synced_msg_count == 0
    assert p1.final_prompt == "加上索引建议"

    p2 = prepare_turn_context(
        db.list_messages(t["id"]),
        db.get_thread(t["id"])["engine_sessions"],
        "kimi",
        "请用 Kimi 生成中文业务报表代码",
        "/tmp",
    )
    assert p2.resume_session_id is None
    assert "Antigravity" in p2.handoff_from
    assert "users 和 orders" in p2.final_prompt
    assert p2.synced_msg_count == 2


@pytest.mark.parametrize("sessions,force,resume,count", [
    ({}, False, None, 3),
    ({"claude": {"session_id": "s", "synced_msg_id": 2}}, False, "s", 1),
    ({"claude": {"session_id": "s", "synced_msg_id": 3}}, True, None, 3),
    ({"claude": {"session_id": "s", "synced_msg_id": 3}}, False, "s", 0),
])
def test_handoff_only_on_engine_change(sessions, force, resume, count):
    history = [dict(id=1, role="assistant", engine="codex", content="方案"),
               dict(id=2, role="user", content="验证"),
               dict(id=3, role="assistant", engine="claude", content="验证结果")]
    switched = prepare_turn_context(history[:2], {}, "claude", "继续", "/tmp")
    assert switched.handoff_from and "<conversation_handoff " in switched.final_prompt
    plan = prepare_turn_context(history, sessions, "claude", "继续", "/tmp", force)
    assert plan.handoff_from == ""
    assert plan.resume_session_id == resume and plan.synced_msg_count == count
    if count:
        assert "<conversation_context " in plan.final_prompt and "验证结果" in plan.final_prompt
        assert "接力" not in plan.final_prompt and "切换到了你" not in plan.final_prompt
    else:
        assert plan.final_prompt == "继续"


def test_history_without_previous_reply_is_not_handoff():
    plan = prepare_turn_context([dict(id=1, role="user", content="需求")], {}, "codex", "继续", "/tmp")
    assert not plan.handoff_from and "需求" in plan.final_prompt
    assert "<conversation_context " in plan.final_prompt


def test_cli_command_builders_and_parsers(tmp_path: Path):
    cmd_kimi, stdin_kimi = build_cli_command(
        "kimi", "你好", "/tmp/ws", model="kimi-for-coding", effort="high",
        permission_mode="plan", resume_session_id="kimi-session-1",
    )
    assert cmd_kimi == [
        "/usr/local/bin/kimi", "-p", "你好", "--output-format", "stream-json",
        "-m", "kimi-for-coding", "-S", "kimi-session-1",
    ]
    assert stdin_kimi is None
    for deprecated in ("--print", "--input-format", "--work-dir", "--thinking",
                       "--no-thinking", "--plan", "--yolo", "--auto"):
        assert deprecated not in cmd_kimi

    cmd_glm, stdin_glm = build_cli_command("glm", "测试 GLM", "/tmp/ws", model="glm-5.3", permission_mode="plan")
    assert cmd_glm[0] == "/usr/local/bin/claude"
    assert "--permission-mode" in cmd_glm and "glm-5.3" in cmd_glm
    assert stdin_glm == "测试 GLM".encode("utf-8")

    acc_kimi = StreamTurnAccumulator("kimi")
    acc_kimi.feed_line('{"role":"assistant","content":[{"type":"think","think":"先分析"},{"type":"text","text":"已完成重构"}]}')
    assert acc_kimi.thinking == "先分析"
    assert acc_kimi.content == "已完成重构"

    assert 'session' in acc_kimi.feed_line(json.dumps({
        'role': 'meta', 'type': 'session.resume_hint', 'session_id': 'kimi-native-s1',
        'command': 'kimi -r kimi-native-s1',
    }))
    assert acc_kimi.session_id == 'kimi-native-s1'
    assert 'content' in acc_kimi.feed_line(json.dumps({
        'role': 'meta', 'type': 'turn.step.retrying', 'failed_attempt': 1,
        'next_attempt': 2, 'max_attempts': 3, 'error_name': 'HTTPError',
        'error_message': 'temporarily unavailable',
    }))
    assert 'HTTPError' in acc_kimi.trace_stream[-1]['text']
    assert 'temporarily unavailable' in acc_kimi.trace_stream[-1]['text']
    assert not acc_kimi.feed_line(json.dumps({'role': 'meta', 'type': 'system.version', 'version': '2.10.0'}))
    acc_kimi.feed_line(json.dumps({'type': 'error', 'code': 'session.occupied', 'message': '会话占用中'}))
    assert acc_kimi.errors == ['session.occupied: 会话占用中']
    assert 'usage' in acc_kimi.feed_line(json.dumps({
        'type': 'goal.summary', 'tokensUsed': 12345, 'turnsUsed': 2,
    }))
    assert acc_kimi.context_window == 12345
    assert acc_kimi.agy_context_snapshot == {'used': 12345, 'size': 12345}

    native_env = {'ANTHROPIC_AUTH_TOKEN': 'stale-claude'}
    _apply_kimi_api_key_env(native_env, {
        'mode': 'api_key', 'token': 'sk-kimi-native', 'base_url': '',
    }, '', 'high')
    assert native_env['KIMI_MODEL_NAME'] == 'kimi-for-coding'
    assert native_env['KIMI_MODEL_API_KEY'] == 'sk-kimi-native'
    assert native_env['KIMI_MODEL_PROVIDER_TYPE'] == 'kimi'
    assert native_env['KIMI_MODEL_BASE_URL'] == 'https://api.kimi.com/coding/v1'
    assert native_env['KIMI_MODEL_THINKING_EFFORT'] == 'high'
    assert 'ANTHROPIC_AUTH_TOKEN' not in native_env

    acc_agy = StreamTurnAccumulator("agy")
    acc_agy.feed_line('{"event":"init","conversation_id":"conv-agy-1"}')
    c_tool_start = acc_agy.feed_line('{"event":"step_update","step_update":{"step_index":2,"step_type":"tool","state":"ACTIVE","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls -la"}}}}')
    assert "tools" in c_tool_start
    assert len(acc_agy.tool_events) == 1
    assert acc_agy.tool_events[0]["title"] == "Tool: run_command"
    assert acc_agy.tool_events[0]["detail"] == "ls -la"
    assert acc_agy.tool_events[0]["status"] == "running"
    c_tool_done = acc_agy.feed_line('{"event":"step_update","step_update":{"step_index":2,"step_type":"tool","state":"DONE","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls -la"},"output":"README.md"}}}')
    assert "tools" in c_tool_done
    assert len(acc_agy.tool_events) == 1
    assert acc_agy.tool_events[0]["status"] == "done"
    assert acc_agy.tool_events[0]["output"] == "README.md"
    acc_agy.feed_line('{"event":"step_update","step_update":{"step_type":"agent_response","state":"ACTIVE","text_delta":"AGY 流式输出","usage":{"input_tokens":120,"output_tokens":30,"cache_read_tokens":40}}}')
    acc_agy.feed_line('{"event":"result","result":{"conversation_id":"conv-agy-1","status":"SUCCESS","usage":{"input_tokens":500,"output_tokens":80,"cache_read_tokens":100,"thinking_tokens":20}}}')
    assert acc_agy.session_id == "conv-agy-1"
    assert acc_agy.content == "AGY 流式输出"
    # 即使没有显式 resume，汇总的输出超过本轮分步输出也不能用于计量。
    assert (acc_agy.input_tokens, acc_agy.cached_tokens, acc_agy.output_tokens, acc_agy.reasoning_tokens) == (120, 40, 30, 0)
    assert len(acc_agy.api_steps) == 1 and acc_agy.api_steps[0]['cache_reported']


def test_auth_readers_and_agy_parser(tmp_path: Path):
    exit_r = LocalExitProxyRouter(port=0)
    pty_s = InteractivePtySession(exit_r)
    kimi_hints = pty_s.extract_auth_hints("Open https://login.kimi.com/device?user_code=ABCD-1234\r\n")
    assert kimi_hints == {"url": "https://login.kimi.com/device?user_code=ABCD-1234", "code": "ABCD-1234"}

    auth_dir = tmp_path / ".local" / "share" / "CodeBuddyExtension" / "Data" / "Public" / "auth"
    auth_dir.mkdir(parents=True)
    (auth_dir / "Tencent-Cloud.coding-copilot.info").write_text(
        json.dumps({
            "auth": {"accessToken": "wb_tok_1234567890", "domain": "www.codebuddy.cn"},
            "account": {"nickname": "T.S.", "uid": "u-10001"},
        }),
        encoding="utf-8",
    )
    parsed = inspect_workbuddy_local_auth(tmp_path)
    assert parsed["logged_in"] is True
    assert parsed["site"] == "China"
    assert parsed["endpoint"] == "https://www.codebuddy.cn"
    assert parsed["uid"] == "u-10001"
    assert parsed["account"] == "T.S."

    kimi_dir = tmp_path / ".kimi-code" / "credentials"
    kimi_dir.mkdir(parents=True)
    (kimi_dir / "kimi-code.json").write_text(
        json.dumps({"access_token": "kimi_oauth_210_new"}), encoding="utf-8")
    k_parsed = inspect_kimi_local_auth(tmp_path)
    assert k_parsed["logged_in"] is True and k_parsed["mode"] == "oauth"
    assert k_parsed["token"] == "kimi_oauth_210_new"
    assert k_parsed["base_url"] == "https://api.kimi.com/coding/v1"

    legacy_home = tmp_path / "legacy"
    legacy_dir = legacy_home / ".kimi" / "credentials"
    legacy_dir.mkdir(parents=True)
    (legacy_dir / "kimi-code.json").write_text(
        json.dumps({"access_token": "kimi_oauth_legacy"}), encoding="utf-8")
    legacy_parsed = inspect_kimi_local_auth(legacy_home)
    assert legacy_parsed["logged_in"] is True and legacy_parsed["mode"] == "oauth"
    assert legacy_parsed["token"] == "kimi_oauth_legacy"

    agy_parsed = parse_agy_usage_output("Gemini 5-hour quota: 80% remaining\nWeekly quota: 25% used\nAI Credits: 450")
    assert agy_parsed["ok"] is True
    assert agy_parsed["credits"] == "450"
    assert any(abs(w["used_pct"] - 20.0) < 0.1 for w in agy_parsed["windows"])
    assert any(abs(w["used_pct"] - 25.0) < 0.1 for w in agy_parsed["windows"])


def test_workbuddy_random_schedule_and_custom_providers(tmp_path: Path):
    db = HubDatabase(tmp_path / "custom.db")
    exit_r = LocalExitProxyRouter(port=0)
    mgr = WorkBuddyCheckinManager(db=db, exit_router=exit_r)
    st = mgr.ensure_schedule(now_ts=1796088000.0)  # morning UTC+8
    assert st["next_run_ts"] > 1796088000.0
    # Verify non-fixed jitter across picks
    samples = {pick_random_daytime_ts("2026-12-02", now_ts=1796088000.0) for _ in range(8)}
    assert len(samples) > 1

    # SSRF guard blocks loopback & private IPs
    with pytest.raises(ValueError):
        validate_public_base_url("http://127.0.0.1:18788/v1")
    with pytest.raises(ValueError):
        validate_public_base_url("http://192.0.2.1:18880/v1")

    p1 = upsert_custom_provider(
        db=db,
        name="NPU365 主站",
        base_url="https://api.example.com/v1",
        api_key="sk-example-secret-9999",
        protocol="openai",
        models=["gpt-5.4", "claude-sonnet-4-6"],
    )
    p2 = upsert_custom_provider(
        db=db,
        name="备用中转站",
        base_url="https://openrouter.ai/api/v1",
        api_key="sk-or-v1-secret-8888",
        protocol="openai",
        models=["deepseek/deepseek-r1"],
    )
    listed = list_custom_providers(db, include_secret=False)
    assert len(listed) == 2
    assert "secret" not in listed[0]["masked_key"]
    assert delete_custom_provider(db, p2["id"]) is True
    assert len(list_custom_providers(db)) == 1

    g_cfg = set_glm_config(db, "glm_secret_key_123456", site="cn")
    assert g_cfg["has_key"] is True and "glm_secret" not in g_cfg["masked_key"]


def test_vmrack_l3_exit_config_and_fail_closed():
    """内置 vmrack_l3 出口指向 127.0.0.1:39088 且隧道异常时 fail-closed 阻断连接。"""
    spec = DEFAULT_EXITS["vmrack_l3"]
    assert spec["id"] == "vmrack_l3"
    assert spec["mode"] == "socks5"
    assert spec["upstream_host"] == "127.0.0.1"
    assert spec["upstream_port"] == 39088
    assert spec["fail_closed"] is True

    async def _run():
        exits = {"vmrack_l3": {**spec, "upstream_port": 19998}}
        router = LocalExitProxyRouter(port=0, exits=exits)
        await router.start()
        try:
            async with httpx.AsyncClient(proxy=router.proxy_url_for("vmrack_l3"), trust_env=False, timeout=3.0) as client:
                with pytest.raises(Exception):
                    await client.get("https://example.com")
            assert router._stats["vmrack_l3"]["blocked_conns"] >= 1
        finally:
            await router.stop()

    asyncio.run(_run())


def test_fail_closed_exit_proxy():
    async def _run():
        exits = {
            "dead": {
                "id": "dead",
                "name": "Dead",
                "short_name": "Dead",
                "mode": "socks5",
                "upstream_host": "127.0.0.1",
                "upstream_port": 19998,
                "fail_closed": True,
            }
        }
        router = LocalExitProxyRouter(port=0, exits=exits)
        await router.start()
        try:
            async with httpx.AsyncClient(proxy=router.proxy_url_for("dead"), trust_env=False, timeout=3.0) as client:
                with pytest.raises(Exception):
                    await client.get("https://example.com")
            assert router._stats["dead"]["blocked_conns"] >= 1
        finally:
            await router.stop()

    asyncio.run(_run())


def test_http_api_security_and_custom_routes(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("HUB_APP_ROOT", str(tmp_path))
    app = create_app()
    test_db = HubDatabase(tmp_path / "api.db")

    from modules.cli_runners import ThreadRunManager
    from modules.http_routes import build_api_app
    from modules.workbuddy_checkin import WorkBuddyCheckinManager

    runner = ThreadRunManager(db=test_db, exit_router=app.state.exit_router)
    wb_mgr = WorkBuddyCheckinManager(db=test_db, exit_router=app.state.exit_router)
    secured_app = build_api_app(test_db, app.state.exit_router, runner, wb_checkin=wb_mgr)
    client = TestClient(secured_app, client=("127.0.0.1", 50000))

    r_pub = client.get("/api/health", headers={"X-Real-IP": "8.8.8.8"})
    assert r_pub.status_code == 403

    r_ok = client.get("/api/health", headers={"X-Real-IP": "100.127.255.255"})
    assert r_ok.status_code == 200 and r_ok.json()["ok"] is True

    r_cp = client.post(
        "/api/custom-providers",
        json={
            "name": "NPU365 主站",
            "base_url": "https://api.example.com/v1",
            "api_key": "sk-test-1234567890",
            "protocol": "openai",
            "models": ["gpt-5.4", "claude-sonnet-4-6"],
        },
        headers={"X-Real-IP": "100.127.255.255"},
    )
    assert r_cp.status_code == 200
    prov_id = r_cp.json()["provider"]["id"]
    assert all(e["id"] != prov_id for e in r_cp.json()["engines"])

    r_tog = client.post(
        "/api/workbuddy/checkin/toggle",
        json={"enabled": True},
        headers={"X-Real-IP": "100.127.255.255"},
    )
    assert r_tog.status_code == 200 and r_tog.json()["checkin"]["auto_enabled"] is True


def test_admin_node_tunnel_header_bootstrap(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("HUB_APP_ROOT", str(tmp_path))
    app = create_app()
    app.state.db = HubDatabase(tmp_path / "adm.db")
    from modules.http_routes import build_api_app
    secured_app = build_api_app(app.state.db, app.state.exit_router, app.state.runner)
    client = TestClient(secured_app, client=("127.0.0.1", 50000))
    r_adm = client.get("/api/bootstrap", headers={"X-Real-IP": "127.0.0.1", "X-TailAI-Admin-Node": "1"})
    assert r_adm.status_code == 200 and r_adm.json()["peer"]["node"] == "管理员专属节点"


def test_removed_android_routes_and_pwa(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("HUB_APP_ROOT", str(tmp_path))
    client = TestClient(create_app(), client=("127.0.0.1", 50000))
    headers = {"X-Real-IP": "100.127.255.255"}

    for path in ("/api/app/info", "/downloads/TailAI.apk", "/static/downloads/TailAI.apk"):
        assert client.get(path, headers=headers).status_code == 404, path

    bootstrap = client.get("/api/bootstrap", headers=headers)
    assert bootstrap.status_code == 200
    assert "app_info" not in bootstrap.json()

    manifest = client.get("/manifest.webmanifest", headers=headers)
    assert manifest.status_code == 200
    assert manifest.headers["content-type"].startswith("application/manifest+json")
    assert manifest.headers["cache-control"] == "no-cache"
    manifest_icons = manifest.json()["icons"]
    assert len(manifest_icons) == 3
    assert all(icon["type"] == "image/png" for icon in manifest_icons)
    assert all("?v=20261211-m4" in icon["src"] for icon in manifest_icons)
    assert not any(icon["src"].endswith(".svg") for icon in manifest_icons)

    icon_paths = (
        "/apple-touch-icon.png",
        "/apple-touch-icon-precomposed.png",
        "/apple-touch-icon-180x180.png",
        "/apple-touch-icon-180x180-precomposed.png",
        "/apple-touch-icon-167x167.png",
        "/apple-touch-icon-167x167-precomposed.png",
        "/apple-touch-icon-152x152.png",
        "/apple-touch-icon-152x152-precomposed.png",
        "/apple-touch-icon-120x120.png",
        "/apple-touch-icon-120x120-precomposed.png",
        "/favicon.ico",
    )
    for path in icon_paths:
        icon_get = client.get(path, headers=headers)
        assert icon_get.status_code == 200, path
        assert icon_get.headers["content-type"].startswith("image/png"), path
        assert icon_get.content.startswith(b"\x89PNG\r\n\x1a\n"), path
        icon_head = client.head(path, headers=headers)
        assert icon_head.status_code == 200, path
        assert icon_head.headers["content-type"].startswith("image/png"), path

    sw = client.get("/sw.js", headers=headers)
    assert sw.status_code == 200
    assert sw.headers["content-type"].startswith("application/javascript")
    assert sw.headers["cache-control"] == "no-cache"


def test_usage_telemetry_and_analytics(tmp_path: Path):
    db = HubDatabase(tmp_path / "usage_test.db")
    t = db.create_thread(title="用量测试", preferred_engine="workbuddy")
    m = db.add_message(t["id"], "assistant", "done", engine="workbuddy", model="deepseek-v4.1-flash")
    cost = estimate_turn_cost_usd("workbuddy", "deepseek-v4.1-flash", 10000, 5000, 2000)
    assert cost > 0
    db.update_message(m["id"], input_tokens=10000, cached_tokens=5000, output_tokens=2000, cost_usd=cost)

    summary = db.query_usage_analytics(days=7)
    assert summary["totals"]["turns"] == 1
    assert summary["totals"]["total_tokens"] == 12000
    assert summary["totals"]["cache_hit_pct"] == 50.0
    assert summary["by_engine"][0]["engine"] == "workbuddy"



def test_usage_analytics_daily_breakdown(tmp_path: Path):
    """按日明细：分引擎/分模型仅统计当天数据，空日期返回空明细。"""
    db = HubDatabase(tmp_path / "usage_daily.db")
    try:
        thread = db.create_thread(title="按日用量明细", preferred_engine="workbuddy")["id"]
        tz_cn = datetime.timezone(datetime.timedelta(hours=8))
        today = datetime.datetime.now(tz_cn).replace(hour=10, minute=0, second=0, microsecond=0)
        yesterday = today - datetime.timedelta(days=1)
        # 使用内置费率表未收录的模型名，费用完全沿用写入值，便于精确断言。
        rows = [
            (yesterday, "workbuddy", "wb-custom-model", 1000, 400, 200, 1000, 0.01),
            (yesterday, "workbuddy", "wb-custom-model", 500, 100, 100, 2001, 0.02),
            (yesterday, "codex", "codex-custom-model", 2000, 1000, 400, 3000, 0.03),
            (today, "codex", "codex-custom-model", 1000, 200, 1000, 2000, 0.05),
            (today, "agy", "agy-custom-model", 3000, 1800, 1000, 4000, 0.07),
        ]
        with db._lock, db._connect() as conn:
            conn.executemany(
                """INSERT INTO messages
                   (thread_id, role, engine, model, content, status, created_at,
                    duration_ms, input_tokens, cached_tokens, output_tokens, cost_usd)
                   VALUES (?, 'assistant', ?, ?, 'done', 'done', ?, ?, ?, ?, ?, ?)""",
                [
                    (thread, engine, model, ts.timestamp(), duration, in_t, ca_t, out_t, cost)
                    for ts, engine, model, in_t, ca_t, out_t, duration, cost in rows
                ],
            )

        summary = db.query_usage_analytics(days=3)
        assert [day["date"] for day in summary["daily"]] == [
            (today - datetime.timedelta(days=2)).strftime("%m-%d"),
            yesterday.strftime("%m-%d"),
            today.strftime("%m-%d"),
        ]
        empty_day, yest, td = summary["daily"]

        # 无对话记录的日期：空明细且命中率为 0.0。
        assert empty_day["tokens"] == 0
        assert empty_day["by_engine"] == []
        assert empty_day["by_model"] == []
        assert empty_day["cache_hit_pct"] == 0.0

        # 昨天：workbuddy 两回合 + codex 一回合。
        assert yest["tokens"] == 4200
        assert yest["cache_hit_pct"] == 42.9  # 1500 / 3500
        y_engines = {item["engine"]: item for item in yest["by_engine"]}
        assert set(y_engines) == {"workbuddy", "codex"}
        assert [item["engine"] for item in yest["by_engine"]] == ["codex", "workbuddy"]
        assert y_engines["workbuddy"] == {
            "engine": "workbuddy", "turns": 2, "tokens": 1800, "input_tokens": 1500,
            "cached_tokens": 500, "output_tokens": 300, "cost_usd": 0.03,
            "avg_ms": 1500, "share_pct": 42.9,
        }
        assert y_engines["codex"] == {
            "engine": "codex", "turns": 1, "tokens": 2400, "input_tokens": 2000,
            "cached_tokens": 1000, "output_tokens": 400, "cost_usd": 0.03,
            "avg_ms": 3000, "share_pct": 57.1,
        }
        assert sum(item["share_pct"] for item in yest["by_engine"]) == pytest.approx(100.0, abs=0.2)
        y_models = {(item["engine"], item["model"]): item for item in yest["by_model"]}
        assert set(y_models) == {("workbuddy", "wb-custom-model"), ("codex", "codex-custom-model")}
        assert y_models["workbuddy", "wb-custom-model"]["tokens"] == 1800
        assert y_models["workbuddy", "wb-custom-model"]["cost_usd"] == 0.03
        assert y_models["codex", "codex-custom-model"]["tokens"] == 2400

        # 今天：codex + agy，明细不混入昨天的记录。
        assert td["tokens"] == 6000
        assert td["cache_hit_pct"] == 50.0  # 2000 / 4000
        t_engines = {item["engine"]: item for item in td["by_engine"]}
        assert set(t_engines) == {"codex", "agy"}
        assert [item["engine"] for item in td["by_engine"]] == ["agy", "codex"]
        assert t_engines["agy"]["tokens"] == 4000
        assert t_engines["agy"]["avg_ms"] == 4000
        assert t_engines["agy"]["share_pct"] == 66.7
        assert t_engines["codex"]["tokens"] == 2000
        assert t_engines["codex"]["avg_ms"] == 2000
        assert t_engines["codex"]["share_pct"] == 33.3
        assert t_engines["codex"]["turns"] == 1
        assert sum(item["share_pct"] for item in td["by_engine"]) == pytest.approx(100.0, abs=0.2)
        assert {(item["engine"], item["model"]) for item in td["by_model"]} == {
            ("codex", "codex-custom-model"), ("agy", "agy-custom-model"),
        }

        # 顶层汇总与跨天明细一致。
        totals = summary["totals"]
        assert totals["turns"] == 5
        assert totals["total_tokens"] == 10200
        assert totals["input_tokens"] == 7500
        assert totals["cached_tokens"] == 3500
        assert totals["output_tokens"] == 2700
        assert totals["cost_usd"] == 0.18
        assert totals["cache_hit_pct"] == 46.7  # 3500 / 7500
        assert totals["total_tokens"] == sum(day["tokens"] for day in summary["daily"])
        assert totals["turns"] == sum(day["turns"] for day in summary["daily"])

        top_engines = {item["engine"]: item for item in summary["by_engine"]}
        assert set(top_engines) == {"workbuddy", "codex", "agy"}
        assert top_engines["workbuddy"]["tokens"] == 1800
        assert top_engines["codex"]["tokens"] == 4400
        assert top_engines["agy"]["tokens"] == 4000
        for engine, item in top_engines.items():
            assert item["tokens"] == sum(
                d["tokens"] for day in summary["daily"] for d in day["by_engine"] if d["engine"] == engine
            )
        top_models = {(item["engine"], item["model"]): item for item in summary["by_model"]}
        assert set(top_models) == {
            ("workbuddy", "wb-custom-model"), ("codex", "codex-custom-model"), ("agy", "agy-custom-model"),
        }
        assert top_models["codex", "codex-custom-model"]["tokens"] == 4400
        assert top_models["agy", "agy-custom-model"]["tokens"] == 4000
        for key, item in top_models.items():
            assert item["tokens"] == sum(
                d["tokens"] for day in summary["daily"] for d in day["by_model"]
                if (d["engine"], d["model"]) == key
            )
        # 按日分模型条目字段与顶层一致（含 cost_known / pricing）。
        for day in summary["daily"]:
            for item in day["by_model"]:
                assert item.keys() == top_models[item["engine"], item["model"]].keys()
                assert item["pricing"] == top_models[item["engine"], item["model"]]["pricing"]
    finally:
        db.close()


def test_workbuddy_direct_usage_summary_and_engine_stats(tmp_path: Path):
    from modules.usage_core import parse_workbuddy_resource_summary

    sample_payload = {
        "code": 0,
        "msg": "OK",
        "data": {
            "TotalCredits": "2266",
            "SubscriptionPackageName": "体验版",
            "CreditGroups": [
                {"Kind": "plan_base", "Name": "套餐基础积分", "CycleTotalCapacity": "500", "CycleRemainCapacity": "500", "CycleUsedCapacity": "0", "TotalCount": 1},
                {"Kind": "plan_bonus", "Name": "套餐赠送积分", "CycleTotalCapacity": "0", "CycleRemainCapacity": "0", "CycleUsedCapacity": "0", "TotalCount": 0},
                {"Kind": "addon", "Name": "购买积分", "CycleTotalCapacity": "0", "CycleRemainCapacity": "0", "CycleUsedCapacity": "0", "TotalCount": 0},
                {"Kind": "benefit", "Name": "平台奖励积分", "CycleTotalCapacity": "1766", "CycleRemainCapacity": "1766", "CycleUsedCapacity": "0", "TotalCount": 9},
            ],
        },
    }
    parsed = parse_workbuddy_resource_summary(sample_payload)
    assert parsed["plan"] == "体验版"
    assert parsed["credits_total"] == "2,266"
    assert parsed["credits_capacity"] == "2,266"
    assert parsed["credits_used"] == "0"
    assert len(parsed["credit_groups"]) == 2
    assert parsed["credit_groups"][1]["name"] == "平台奖励积分"
    assert len(parsed["windows"]) == 3
    assert parsed["windows"][0]["is_primary"] is True
    assert "2,266" in parsed["windows"][0]["value_text"]
    assert "·" not in parsed["windows"][0]["value_text"]

    db = HubDatabase(tmp_path / "eng_stats.db")
    th = db.create_thread(title="WB对话", preferred_engine="workbuddy")
    msg = db.add_message(th["id"], "assistant", "ok", engine="workbuddy", model="deepseek-v4.1-flash")
    db.update_message(msg["id"], input_tokens=1500, cached_tokens=500, output_tokens=500, cost_usd=0.0003)
    an = db.query_usage_analytics(days=7)
    assert an["by_engine"][0]["today_tokens"] == 2000
    assert an["by_engine"][0]["today_turns"] == 1
    assert an["all_time_by_engine"]["workbuddy"]["tokens"] == 2000


def test_socks5_transient_reconnect_retry_and_ws_cleanup():
    from fastapi import WebSocketDisconnect
    from modules.exit_proxy import open_socks5_stream
    from modules.http_routes import _await_first_and_cleanup

    async def _run() -> None:
        attempts = {"count": 0}

        async def _flaky_socks_handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            attempts["count"] += 1
            if attempts["count"] == 1:
                writer.close()
                await writer.wait_closed()
                return
            greeting = await reader.readexactly(3)
            assert greeting == b"\x05\x01\x00"
            writer.write(b"\x05\x00")
            await writer.drain()
            head = await reader.readexactly(4)
            assert head[:2] == b"\x05\x01"
            dlen = (await reader.readexactly(1))[0]
            await reader.readexactly(dlen + 2)
            writer.write(b"\x05\x00\x00\x01\x7f\x00\x00\x01\x01\xbb")
            await writer.drain()
            payload = await reader.read(16)
            writer.write(b"PONG:" + payload)
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        srv = await asyncio.start_server(_flaky_socks_handler, "127.0.0.1", 0)
        port = srv.sockets[0].getsockname()[1]
        try:
            r, w = await open_socks5_stream(
                "127.0.0.1",
                port,
                "oauth2.googleapis.com",
                443,
                timeout=3.0,
                retries=1,
                retry_delay=0.05,
            )
            w.write(b"HELLO")
            await w.drain()
            got = await r.read(32)
            assert got == b"PONG:HELLO"
            assert attempts["count"] == 2
            w.close()
            await w.wait_closed()
        finally:
            srv.close()
            await srv.wait_closed()

        async def _disconnect_fast() -> None:
            raise WebSocketDisconnect(1005, "")

        async def _idle_forever() -> None:
            await asyncio.sleep(60)

        await _await_first_and_cleanup(
            [asyncio.create_task(_disconnect_fast()), asyncio.create_task(_idle_forever())]
        )

    asyncio.run(_run())



def test_pc_mode_a_sync_handoff_and_mode_b_gate(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("HUB_APP_ROOT", str(tmp_path))
    db = HubDatabase(tmp_path / "pc_test.db")
    exit_r = LocalExitProxyRouter(port=0)

    from modules.cli_runners import ThreadRunManager
    from modules.http_routes import build_api_app
    from modules.pc_bridge import PCBridgeManager
    from modules.workbuddy_checkin import WorkBuddyCheckinManager

    runner = ThreadRunManager(db=db, exit_router=exit_r)
    wb_mgr = WorkBuddyCheckinManager(db=db, exit_router=exit_r)
    pc_mgr = PCBridgeManager(db=db, runner=runner)
    tok = pc_mgr.get_or_create_sync_token()

    secured_app = build_api_app(db, exit_r, runner, wb_checkin=wb_mgr, pc_bridge=pc_mgr)
    client = TestClient(secured_app, client=("127.0.0.1", 50000))

    # 1. Invalid sync token must be rejected with 401
    r_bad = client.post(
        "/api/pc/agent/sync",
        headers={"X-Real-IP": "100.127.255.255", "X-TailAI-PC-Token": "wrong_token"},
        json={"host_id": "laptop-k9ljf0le", "sessions": []},
    )
    assert r_bad.status_code == 401

    # 2. Valid Mode A sync upserts local sessions cleanly
    r_sync = client.post(
        "/api/pc/agent/sync",
        headers={"X-Real-IP": "100.127.255.255", "X-TailAI-PC-Token": tok},
        json={
            "host_id": "laptop-k9ljf0le",
            "host_label": "Windows 本机",
            "mode": "A",
            "capabilities": {"engines": ["agy", "codex", "claude"]},
            "sessions": [
                {
                    "engine": "agy",
                    "native_session_id": "conv-abc-123",
                    "title": "本机架构讨论",
                    "workspace_dir": "C:/Users/UserTSW/Desktop/ssh",  # privacy-audit: ignore
                    "model": "gemini-2.5-pro",
                    "source_updated_at": 1796124000.0,
                    "messages": [
                        {"role": "user", "content": "请总结模块结构"},
                        {
                            "role": "assistant",
                            "engine": "agy",
                            "content": "这是本机之前的分析结论。",
                            "thinking": "先看 README",
                            "input_tokens": 5000,
                            "output_tokens": 1000,
                        },
                    ],
                }
            ],
        },
    )
    assert r_sync.status_code == 200 and r_sync.json()["upserted"] == 1

    # 3. Listing & reading PC sessions works even when PC goes offline
    r_list = client.get("/api/pc/sessions", headers={"X-Real-IP": "100.127.255.255"})
    assert r_list.status_code == 200
    sessions = r_list.json()["sessions"]
    assert len(sessions) == 1
    pcsid = sessions[0]["id"]

    r_det = client.get(f"/api/pc/sessions/{pcsid}", headers={"X-Real-IP": "100.127.255.255"})
    assert r_det.status_code == 200
    assert len(r_det.json()["messages"]) == 2

    # 4. Mode B remote execution must be blocked when in Mode A / disconnected
    r_exec_blocked = client.post(
        f"/api/pc/sessions/{pcsid}/exec",
        headers={"X-Real-IP": "100.127.255.255"},
        json={"text": "尝试未授权远程执行"},
    )
    assert r_exec_blocked.status_code in (403, 409)

    # 5. Mode A Cloud Handoff creates cloud thread WITH full context & ZERO cloud billing pollution
    r_ho = client.post(
        f"/api/pc/sessions/{pcsid}/handoff",
        headers={"X-Real-IP": "100.127.255.255"},
        json={"text": "", "engine": "codex"},
    )
    assert r_ho.status_code == 200
    ho_data = r_ho.json()
    assert ho_data["thread"]["title"].startswith("[PC接力]")
    assert len(ho_data["messages"]) == 2
    analytics = db.query_usage_analytics(days=7)
    assert analytics["totals"]["turns"] == 0 and analytics["totals"]["total_tokens"] == 0

    # 6. Active pull endpoint gracefully falls back to cached archive when PC is offline
    r_pull = client.post(
        "/api/pc/sync-now",
        headers={"X-Real-IP": "100.127.255.255"},
        json={"host_id": "laptop-k9ljf0le"},
    )
    assert r_pull.status_code == 200
    pj = r_pull.json()
    assert pj["ok"] is True and pj["online"] is False and len(pj["sessions"]) == 1


def test_agy_model_discovery_survives_failed_refresh(tmp_path, monkeypatch):
    from modules import cli_runners
    from unittest.mock import AsyncMock

    db = HubDatabase(tmp_path / 'test.db')
    router = LocalExitProxyRouter(port=0)
    monkeypatch.setattr(cli_runners, 'get_runner_user_env', lambda: ({'HOME': str(tmp_path)}, None))
    success = b'gemini-4-carbon-high\tGemini 4 Carbon (High)\n'
    responses = iter([(0, success), (0, b'Fetching available models...'), (1, b'')])

    async def spawn(binary, *args, **kwargs):
        rc, out = next(responses) if binary.endswith('/agy') else (1, b'')
        proc = AsyncMock()
        proc.returncode = rc
        proc.communicate.return_value = (out, b'Fetching available models...')
        return proc

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', spawn)
    for i in range(3):
        # A fresh manager verifies persistence independent of the status cache.
        runner = cli_runners.ThreadRunManager(db, router)
        engines = asyncio.run(runner.inspect_engines_status(force=True))
        agy = next(e for e in engines if e['id'] == 'agy')
        assert {'id': 'gemini-4-carbon-high', 'label': 'Gemini 4 Carbon (High)'} in agy['preset_models']
        assert all(m['id'] != 'Fetching' for m in agy['preset_models'])
        assert agy['logged_in'] == (i == 0)
        assert ('模型列表使用上次' in agy['auth_detail']) == (i != 0)


def test_split_leading_think_and_ui_prefs_workspace_routes(tmp_path: Path):
    from modules.custom_providers import split_leading_think_block
    from modules.cli_runners import ThreadRunManager
    from modules.http_routes import build_api_app

    # 1) 流式首部 <think> 拆分且不误伤正文内字面量
    assert split_leading_think_block("<thi") == ("", "")
    assert split_leading_think_block("<think>正在分析架构</th") == ("正在分析架构", "")
    assert split_leading_think_block("<think>推理步骤</think>\n最终结论") == ("推理步骤", "最终结论")
    assert split_leading_think_block("正文提到 <think> 标签时不应吞掉") == ("", "正文提到 <think> 标签时不应吞掉")

    # 2) ui_prefs 跨端读写合并与手动文件夹添加
    db = HubDatabase(tmp_path / "prefs.db")
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    app = build_api_app(db, router, runner)
    client = TestClient(app, client=("127.0.0.1", 50000))
    hdrs = {"X-Real-IP": "100.127.255.255"}

    r_save = client.post(
        "/api/ui-prefs",
        json={
            "last_engine": "codex",
            "last_model": "gpt-5.4",
            "last_effort": "high",
            "engine_models": {"codex": {"model": "gpt-5.4", "effort": "high"}},
            "sidebar_folders": ["/tmp/ws_a", "/tmp/ws_a", "/tmp/ws_b"],
            "show_unauth_engines": False,
            "drawer_open": True,
            "drawer_pinned": True,
            "hide_thinking": False,
        },
        headers=hdrs,
    )
    assert r_save.status_code == 200
    prefs = r_save.json()["ui_prefs"]
    assert prefs["last_engine"] == "codex"
    assert prefs["last_model"] == "gpt-5.4"
    assert prefs["sidebar_folders"] == ["/tmp/ws_a", "/tmp/ws_b"]
    assert prefs["show_unauth_engines"] is False
    assert prefs["drawer_open"] is True and prefs["drawer_pinned"] is True

    # 浅合并更新不丢失已有 last_engine
    r_patch = client.post("/api/ui-prefs", json={"hide_thinking": True}, headers=hdrs)
    assert r_patch.status_code == 200
    assert r_patch.json()["ui_prefs"]["last_engine"] == "codex"
    assert r_patch.json()["ui_prefs"]["hide_thinking"] is True

    # 支持绝对路径创建工作区文件夹
    ws_custom = tmp_path / "manual_folder"
    r_ws = client.post(
        "/api/workspaces",
        json={"path": str(ws_custom), "name": "手动测试目录"},
        headers=hdrs,
    )
    assert r_ws.status_code == 200
    assert ws_custom.is_dir()
    assert r_ws.json()["added"]["name"] == "手动测试目录"
