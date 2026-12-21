"""cli_discovery 模块单元测试：覆盖目录扫描、启停、自定义注册与内置 Agent 配置。"""

from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
from pathlib import Path

from unittest.mock import Mock

import pytest

from modules import cli_discovery as cd_module
from modules.acp_registry_snapshot import ACP_REGISTRY_URL

from modules.cli_discovery import (
    CLI_CATALOG,
    BUILTIN_AGENT_ID,
    BUILTIN_AGENT_PRESETS,
    scan_discovered_clis,
    toggle_discovered_cli,
    register_custom_cli,
    delete_custom_cli,
    get_enabled_discovered_engines,
    get_installed_discovered_clis,
    run_discovered_cli_turn,
    sync_acp_registry,
    configure_builtin_agent,
    get_builtin_agent_status,
)
from modules.db import HubDatabase


@pytest.fixture()
def db(tmp_path):
    return HubDatabase(tmp_path / "hub.db")


@pytest.fixture()
def fake_bin_dir(tmp_path):
    d = tmp_path / "bin"
    d.mkdir()
    return d


def _make_exec(path: Path, content: str) -> str:
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)
    return str(path)


# ---------- CLI_CATALOG 结构 ----------

def test_catalog_has_24_items_and_tiers():
    assert len(CLI_CATALOG) == 24
    tiers = {"core": 0, "discovered": 0}
    for item in CLI_CATALOG:
        tiers[item["tier"]] += 1
    assert tiers["core"] == 10
    assert tiers["discovered"] == 14
    catalog_ids = {item["id"] for item in CLI_CATALOG}
    assert "deepseek" in {item["id"] for item in CLI_CATALOG if item["tier"] == "core"}
    assert "muse" not in catalog_ids and "openclaw" not in catalog_ids
    qoder = next(item for item in CLI_CATALOG if item["id"] == "qoder")
    assert qoder["login_cmd"] == ["login"] and qoder["status_cmd"] == ["status"]
    assert qoder["config_dir_flag"] == "--config-dir"


# ---------- 扫描与启停 ----------

def test_scan_with_fake_headless_and_acp(db, fake_bin_dir):
    _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0")
    acp_script = (
        "#!/bin/sh\n"
        "if [ \"$1\" = '--help' ]; then echo 'supports acp'; fi\n"
        "if [ \"$1\" = '--version' ]; then echo '2.0.0'; fi\n"
    )
    _make_exec(fake_bin_dir / "qwen", acp_script)

    result = scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    assert result["core_count"] == 10
    assert result["discovered_count"] == 38

    gemini = next(i for i in result["items"] if i["id"] == "gemini")
    assert gemini["installed"] is True
    assert "1.0.0" in gemini["version"]
    assert gemini["acp"] is False
    assert gemini["protocol"] == "acp"
    assert result["acp_registry"]["extension_count"] >= 35
    assert result["builtin_agent"]["id"] == BUILTIN_AGENT_ID

    qwen = next(i for i in result["items"] if i["id"] == "qwen")
    assert qwen["installed"] is True
    assert "2.0.0" in qwen["version"]
    assert qwen["acp"] is True


def test_installed_external_cli_auto_enables_and_scans_without_writing(db, fake_bin_dir):
    _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0")
    assert db.get_setting(cd_module.DISCOVERY_SETTING_KEY) is None

    result = scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    gemini = next(i for i in result["items"] if i["id"] == "gemini")
    assert gemini["installed"] is True
    assert gemini["enabled"] is True
    # 自动启用仅由扫描推导，不写库。
    assert db.get_setting(cd_module.DISCOVERY_SETTING_KEY) is None

    engines = get_enabled_discovered_engines(db, extra_search_dirs=[str(fake_bin_dir)])
    gemini_engine = next(e for e in engines if e["id"] == "gemini")
    assert gemini_engine["engine_id"] == "ext:gemini"
    assert gemini_engine["binary"] == str(fake_bin_dir / "gemini")


def test_uninstalled_external_cli_remains_disabled(db, fake_bin_dir):
    result = scan_discovered_clis(db, extra_search_dirs=[str(fake_bin_dir)])
    qwen = next(i for i in result["items"] if i["id"] == "qwen")
    assert qwen["installed"] is False
    assert qwen["enabled"] is False
    assert "ext:qwen" not in {e["engine_id"] for e in get_enabled_discovered_engines(db, [str(fake_bin_dir)])}
    assert "qwen" not in {c["id"] for c in get_installed_discovered_clis(db, [str(fake_bin_dir)])}


def test_explicit_disable_persists_and_installed_summary_includes_disabled_cli(db, fake_bin_dir):
    _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0")
    dirs = [str(fake_bin_dir)]

    toggle_discovered_cli(db, "gemini", False)
    assert db.get_setting(cd_module.DISCOVERY_SETTING_KEY)["enabled"]["gemini"] is False
    result = scan_discovered_clis(db, dirs)
    gemini = next(i for i in result["items"] if i["id"] == "gemini")
    assert gemini["installed"] is True
    assert gemini["enabled"] is False
    assert "ext:gemini" not in {e["engine_id"] for e in get_enabled_discovered_engines(db, dirs)}

    installed = get_installed_discovered_clis(
        db, dirs, {"gemini": {"logged_in": False, "auth_detail": "未检测到登录凭据"}},
    )
    summary = next(c for c in installed if c["id"] == "gemini")
    assert summary == {
        "id": "gemini", "engine_id": "ext:gemini", "name": gemini["name"],
        "vendor": gemini["vendor"], "installed": True, "enabled": False,
        "version": "1.0.0", "protocol": "acp", "acp": False,
        "binary_path": str(fake_bin_dir / "gemini"),
        "default_exit": gemini["default_exit"], "custom": False,
        "login_cmd": str(fake_bin_dir / "gemini"),
        "logged_in": False, "auth_detail": "未检测到登录凭据",
    }

    toggle_discovered_cli(db, "gemini", True)
    result = scan_discovered_clis(db, dirs)
    gemini = next(i for i in result["items"] if i["id"] == "gemini")
    assert gemini["installed"] is True
    assert gemini["enabled"] is True
    assert "ext:gemini" in {e["engine_id"] for e in get_enabled_discovered_engines(db, dirs)}
    assert next(c for c in get_installed_discovered_clis(db, dirs) if c["id"] == "gemini")["enabled"] is True


def test_installed_summary_includes_custom_cli_and_excludes_core(db, fake_bin_dir):
    _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0")
    register_custom_cli(db, {
        "id": "mytool", "binary": str(fake_bin_dir / "gemini"), "protocol": "headless",
    })

    summaries = get_installed_discovered_clis(db, [str(fake_bin_dir)])
    by_id = {row["id"]: row for row in summaries}
    assert by_id["gemini"]["custom"] is False
    assert by_id["mytool"]["custom"] is True
    assert by_id["mytool"]["engine_id"] == "ext:mytool"
    assert all(set(row) == {"id", "engine_id", "name", "vendor", "installed", "enabled",
                            "version", "protocol", "acp", "binary_path", "default_exit", "custom",
                            "login_cmd", "logged_in", "auth_detail"}
               for row in summaries)
    assert not any(cli_id in {item["id"] for item in CLI_CATALOG if item["tier"] == "core"}
                   for cli_id in by_id)


def test_toggle_discovered_cli(db):
    row = toggle_discovered_cli(db, "qwen", True, default_exit="oracle_sg")
    assert row["enabled"] is True
    assert row["default_exit"] == "oracle_sg"

    result = scan_discovered_clis(db)
    qwen = next(i for i in result["items"] if i["id"] == "qwen")
    assert qwen["enabled"] is True

    toggle_discovered_cli(db, "qwen", False)
    result = scan_discovered_clis(db)
    qwen = next(i for i in result["items"] if i["id"] == "qwen")
    assert qwen["enabled"] is False


def test_toggle_core_raises(db):
    with pytest.raises(ValueError, match="核心引擎"):
        toggle_discovered_cli(db, "agy", True)


def test_toggle_unknown_raises(db):
    with pytest.raises(ValueError, match="未知"):
        toggle_discovered_cli(db, "ghost-cli", True)


# ---------- 自定义 CLI ----------

def test_register_custom_cli_roundtrip(db, fake_bin_dir):
    _make_exec(fake_bin_dir / "mytool", "#!/bin/sh\necho hello")
    row = register_custom_cli(db, {
        "id": "mytool",
        "binary": str(fake_bin_dir / "mytool"),
        "protocol": "headless",
        "args_template": ["{prompt}"],
    })
    assert row["id"] == "mytool"
    assert row["tier"] == "custom"
    assert row["installed"] is True

    result = scan_discovered_clis(db)
    custom = result["custom_clis"]
    assert any(c["id"] == "mytool" for c in custom)

    assert delete_custom_cli(db, "mytool") is True
    assert delete_custom_cli(db, "mytool") is False


def test_register_custom_cli_bad_id(db):
    with pytest.raises(ValueError, match="id"):
        register_custom_cli(db, {"id": "BAD!", "binary": "python3"})


def test_register_custom_cli_builtin_conflict(db):
    with pytest.raises(ValueError, match="内置"):
        register_custom_cli(db, {"id": "agy", "binary": "python3"})


def test_register_custom_cli_missing_binary(db):
    with pytest.raises(ValueError, match="binary"):
        register_custom_cli(db, {"id": "missing", "binary": "not-a-real-binary-xyz"})


def test_register_custom_cli_illegal_binary_chars(db):
    with pytest.raises(ValueError, match="binary"):
        register_custom_cli(db, {"id": "bad", "binary": "rm -rf /"})


# ---------- get_enabled_discovered_engines ----------

def test_get_enabled_discovered_engines_returns_ext_prefix(db, fake_bin_dir):
    _make_exec(fake_bin_dir / "gemini", "#!/bin/sh\necho 1.0.0")
    toggle_discovered_cli(db, "gemini", True)
    engines = get_enabled_discovered_engines(db, extra_search_dirs=[str(fake_bin_dir)])
    gemini = next(e for e in engines if e["id"] == "gemini")
    assert gemini["engine_id"] == "ext:gemini"


# ---------- run_discovered_cli_turn 流式与代理环境变量 ----------

def test_run_headless_streaming(fake_bin_dir):
    script = (
        "#!/bin/sh\n"
        "echo 'line1'\n"
        "echo 'line2'\n"
    )
    _make_exec(fake_bin_dir / "say", script)

    spec = {
        "id": "say",
        "binary_path": str(fake_bin_dir / "say"),
        "protocol": "headless",
        "headless_args": [],
    }

    async def _collect():
        out = []
        async for ev in run_discovered_cli_turn(spec, "hi", str(fake_bin_dir)):
            out.append(ev)
        return out

    events = asyncio.run(_collect())
    texts = [e["text"] for e in events if e.get("type") == "text"]
    assert any("line1" in t for t in texts)
    assert any("line2" in t for t in texts)
    assert events[-1]["type"] == "done"


def test_run_acp_minimal_streaming(fake_bin_dir):
    # 最小 JSON-RPC ACP 伪进程
    py = (
        "import sys, json, time\n"
        "for line in sys.stdin:\n"
        "    msg = json.loads(line)\n"
        "    mid = msg.get('id')\n"
        "    if msg.get('method') == 'initialize':\n"
        "        print(json.dumps({'jsonrpc':'2.0','id':mid,'result':{}}), flush=True)\n"
        "    elif msg.get('method') == 'session/new':\n"
        "        print(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'sessionId':'s1'}}), flush=True)\n"
        "    elif msg.get('method') == 'session/prompt':\n"
        "        print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'hello acp'}}}}), flush=True)\n"
        "        print(json.dumps({'jsonrpc':'2.0','id':mid,'result':{}}), flush=True)\n"
        "        time.sleep(0.05)\n"
    )
    path = fake_bin_dir / "mini_acp.py"
    path.write_text(py, encoding="utf-8")
    _make_exec(fake_bin_dir / "mini_acp", "#!/bin/sh\nexec python3 " + str(path))

    spec = {
        "id": "mini_acp",
        "binary_path": str(fake_bin_dir / "mini_acp"),
        "protocol": "acp",
        "acp_args": [],
    }

    async def _collect():
        out = []
        async for ev in run_discovered_cli_turn(spec, "hi", str(fake_bin_dir)):
            out.append(ev)
        return out

    events = asyncio.run(_collect())
    texts = [e["text"] for e in events if e.get("type") == "text"]
    assert any("hello acp" in t for t in texts), events
    assert events[-1]["type"] == "done"


def test_run_discovered_cli_env_pass_through(fake_bin_dir, monkeypatch):
    script = (
        "#!/bin/sh\n"
        "echo \"$MY_PROXY\"\n"
    )
    _make_exec(fake_bin_dir / "envprint", script)
    spec = {
        "id": "envprint",
        "binary_path": str(fake_bin_dir / "envprint"),
        "protocol": "headless",
        "headless_args": [],
    }

    async def _collect():
        out = []
        async for ev in run_discovered_cli_turn(
            spec, "x", str(fake_bin_dir), exit_proxy_env={"MY_PROXY": "socks5://127.0.0.1:1080"}
        ):
            out.append(ev)
        return out

    events = asyncio.run(_collect())
    texts = [e["text"] for e in events if e.get("type") == "text"]
    assert any("socks5://127.0.0.1:1080" in t for t in texts)


# ---------- 官方 ACP 目录融合与同步 ----------

def test_official_snapshot_merges_extensions_without_core_duplicates(db):
    result = scan_discovered_clis(db, force=True)
    registry = result["acp_registry"]
    assert registry["total_count"] == 46
    assert registry["extension_count"] == 36
    assert registry["using_snapshot"] is True
    assert registry["synced_at"] is None
    assert registry["source_url"] == ACP_REGISTRY_URL
    assert registry["host_arch"]
    assert result["discovered_count"] == 38
    ids = [row["id"] for row in result["items"]]
    assert len(ids) == len(set(ids))
    external = [row for row in result["items"] if row["tier"] == "discovered"]
    assert len(external) == 38
    assert all(row["protocol"] == "acp" for row in external if row["source"] == "acp_registry")
    assert all("source" in row and "registry_id" in row and "registry_version" in row
               and "distribution_kind" in row and "arm64_compatible" in row
               and "host_compatible" in row and "install_hint" in row and "acp_env" in row
               for row in external if row["source"] == "acp_registry")
    # 36 项官方扩展 + aider/hermes 两项非官方内置项，核心映射只附元数据。
    assert sum(row["source"] == "acp_registry" for row in external) == 36
    assert {row["id"] for row in external if row["source"] == "builtin"} == {"aider", "hermes"}
    assert {"grok-build", "devin", "kilo", "minimax-code", "junie", "stakpak", "vtcode"} <= set(ids)
    for cli_id in ("qwen", "gemini", "cursor-agent", "copilot", "vibe", "amp", "opencode",
                   "goose", "auggie", "qoder", "cline", "kiro"):
        row = next(row for row in external if row["id"] == cli_id)
        assert row["protocol"] == "acp" and row["install_hint"]
        assert isinstance(row["arm64_compatible"], bool)
    assert all(row["tier"] == "core" for row in result["items"] if row["id"] in {
        "agy", "claude", "codex", "droid", "kimi", "glm", "workbuddy", "pi"})
    assert not {"muse", "openclaw"} & set(ids)
    assert next(row for row in result["items"] if row["id"] == "codex")["registry_id"] == "codex-acp"


def test_sync_acp_registry_caches_and_failure_preserves_old(db, monkeypatch):
    import io
    payload = {"version": "2.0.0", "agents": [{"id": "test-agent", "name": "Test",
               "distribution": {"npx": {"package": "test-agent@1.0.0", "args": ["acp"]}}}]}
    response = io.BytesIO(json.dumps(payload).encode())
    opener = Mock()
    opener.open.return_value = response
    monkeypatch.setattr(cd_module.urllib.request, "build_opener", Mock(return_value=opener))
    result = sync_acp_registry(db, proxy_url="http://127.0.0.1:9999", timeout=3)
    assert result["ok"] is True and result["total_registry"] == 1
    old = db.get_setting(cd_module.ACP_REGISTRY_CACHE_KEY)
    assert old["registry_version"] == "2.0.0" and old["payload"] == payload
    request = opener.open.call_args.args[0]
    assert request.full_url == ACP_REGISTRY_URL
    assert request.get_header("User-agent")
    assert opener.open.call_args.kwargs["timeout"] == 3
    # HTTP 失败与非法 JSON/结构均不能覆盖旧缓存。
    opener.open.side_effect = OSError("模拟网络断开")
    with pytest.raises(RuntimeError, match="保留原有缓存"):
        sync_acp_registry(db)
    assert db.get_setting(cd_module.ACP_REGISTRY_CACHE_KEY) == old
    opener.open.side_effect = None
    opener.open.return_value = io.BytesIO(b"not json")
    with pytest.raises(RuntimeError, match="同步失败"):
        sync_acp_registry(db)
    assert db.get_setting(cd_module.ACP_REGISTRY_CACHE_KEY) == old
    opener.open.return_value = io.BytesIO(b'{"agents": {}}')
    with pytest.raises(RuntimeError, match="同步失败"):
        sync_acp_registry(db)
    assert db.get_setting(cd_module.ACP_REGISTRY_CACHE_KEY) == old


def test_run_acp_delegates_events_env_and_resume(fake_bin_dir, monkeypatch):
    seen = {}

    async def fake_turn(command, prompt, cwd, **kwargs):
        seen.update(command=command, prompt=prompt, cwd=cwd, **kwargs)
        for event in ({"type": "session", "session_id": "s-new"},
                      {"type": "thinking", "text": "思考"},
                      {"type": "tool", "call_id": "t1", "status": "completed"},
                      {"type": "text", "text": "正文"},
                      {"type": "usage", "usage": {"inputTokens": 2}},
                      {"type": "done", "returncode": 0}):
            yield event

    monkeypatch.setattr(cd_module, "run_acp_turn", fake_turn)
    executable = _make_exec(fake_bin_dir / "fake-acp", "#!/bin/sh\nexit 0")
    spec = {"binary_path": executable, "protocol": "acp", "acp_args": ["--acp"],
            "acp_env": {"ACP_TEST": "yes"}}

    async def collect():
        return [event async for event in run_discovered_cli_turn(
            spec, "问题", str(fake_bin_dir), {"HTTPS_PROXY": "http://proxy"},
            permission_mode="plan", resume_session_id="s-old")]

    events = asyncio.run(collect())
    assert [event["type"] for event in events] == ["session", "thinking", "tool", "text", "usage", "done"]
    assert seen["prompt"] == "问题" and seen["cwd"] == str(fake_bin_dir)
    assert seen["command"][1:] == ["--acp"]
    assert seen["permission_mode"] == "plan" and seen["resume_session_id"] == "s-old"
    assert seen["env"]["ACP_TEST"] == "yes" and seen["env"]["HTTPS_PROXY"] == "http://proxy"


# ---------- 内置 Agent 配置 ----------

def test_configure_builtin_agent_and_status(db):
    status = configure_builtin_agent(db, preset_id="openai", api_key="sk-test-1234567890")
    assert status["configured"] is True
    assert status["preset_id"] == "openai"
    assert "sk-test" not in status["masked_key"]
    assert status["has_key"] is True

    # 留空保留原 Key
    status2 = configure_builtin_agent(db, preset_id="openai", api_key="")
    assert status2["has_key"] is True


def test_configure_builtin_agent_bad_preset(db):
    with pytest.raises(ValueError, match="未知"):
        configure_builtin_agent(db, preset_id="nope")


def test_get_builtin_agent_status_before_config(db):
    status = get_builtin_agent_status(db)
    assert status["configured"] is False
    assert status["id"] == BUILTIN_AGENT_ID
    assert "presets" in status
    assert len(status["presets"]) == len(BUILTIN_AGENT_PRESETS)


# ---------- 外部 CLI 登录态探测与隔离环境 ----------

def test_inspect_discovered_cli_auth_status_command(fake_bin_dir):
    ok_bin = _make_exec(
        fake_bin_dir / "qoder-ok",
        "#!/bin/sh\nif [ \"$1\" = 'status' ]; then echo 'Logged in as demo@example.com'; exit 0; fi\nexit 1\n",
    )
    ok = cd_module.inspect_discovered_cli_auth(
        {"id": "qoder", "binary_path": ok_bin, "status_cmd": ["status"]},
        env={"PATH": os.environ.get("PATH", "")}, home_dir=fake_bin_dir / "home",
    )
    assert ok["logged_in"] is True and "demo@example.com" in ok["auth_detail"]

    bad_bin = _make_exec(
        fake_bin_dir / "qoder-bad",
        "#!/bin/sh\necho 'Not logged in, please run login'\nexit 1\n",
    )
    bad = cd_module.inspect_discovered_cli_auth(
        {"id": "qoder", "binary_path": bad_bin, "status_cmd": ["status"]},
        home_dir=fake_bin_dir / "home",
    )
    assert bad["logged_in"] is False and "未登录" in bad["auth_detail"]


def test_inspect_discovered_cli_auth_without_status_checks_home_and_env(tmp_path, fake_bin_dir):
    binary = _make_exec(fake_bin_dir / "qwen", "#!/bin/sh\nexit 0\n")
    empty_home = tmp_path / "empty-home"
    empty_home.mkdir()
    no_auth = cd_module.inspect_discovered_cli_auth(
        {"id": "qwen", "binary_path": binary}, env={"PATH": os.environ.get("PATH", "")},
        home_dir=empty_home,
    )
    assert no_auth["logged_in"] is False and "未检测到登录凭据" in no_auth["auth_detail"]

    file_home = tmp_path / "file-home"
    cred = file_home / ".qwen" / "oauth_creds.json"
    cred.parent.mkdir(parents=True)
    cred.write_text('{"access_token":"fake-token"}', encoding="utf-8")
    by_file = cd_module.inspect_discovered_cli_auth(
        {"id": "qwen", "binary_path": binary}, env={"PATH": os.environ.get("PATH", "")},
        home_dir=file_home,
    )
    assert by_file["logged_in"] is True and "oauth_creds.json" in by_file["auth_detail"]

    by_env = cd_module.inspect_discovered_cli_auth(
        {"id": "qoder", "binary_path": binary},
        env={"PATH": os.environ.get("PATH", ""), "QODER_PERSONAL_ACCESS_TOKEN": "fake-pat"},
        home_dir=empty_home,
    )
    assert by_env["logged_in"] is True and "QODER_PERSONAL_ACCESS_TOKEN" in by_env["auth_detail"]


def test_get_enabled_and_installed_expose_login_metadata(db, fake_bin_dir):
    _make_exec(fake_bin_dir / "qoder", "#!/bin/sh\necho 1.0.0\n")
    dirs = [str(fake_bin_dir)]
    auth_map = {"ext:qoder": {"logged_in": True, "auth_detail": "已登录：测试账号"}}
    engines = get_enabled_discovered_engines(db, dirs, auth_map)
    qoder = next(e for e in engines if e["id"] == "qoder")
    assert qoder["login_cmd"].endswith("qoder login")
    assert qoder["status_cmd"] == ["status"] and qoder["config_dir_flag"] == "--config-dir"
    assert qoder["logged_in"] is True and qoder["auth_detail"] == "已登录：测试账号"
    installed = get_installed_discovered_clis(db, dirs, auth_map)
    summary = next(c for c in installed if c["id"] == "qoder")
    assert summary["login_cmd"].endswith("qoder login")
    assert summary["logged_in"] is True and summary["auth_detail"] == "已登录：测试账号"


def test_run_discovered_cli_preserves_isolated_env_and_appends_config_dir(fake_bin_dir, monkeypatch, tmp_path):
    seen = {}

    async def fake_acp_turn(command, prompt, cwd, **kwargs):
        seen.update(command=command, env=kwargs.get("env") or {})
        yield {"type": "done", "returncode": 0}

    monkeypatch.setattr(cd_module, "run_acp_turn", fake_acp_turn)
    executable = _make_exec(fake_bin_dir / "qoder", "#!/bin/sh\nexit 0\n")
    isolated = tmp_path / "isolated-home"
    isolated.mkdir()
    spec = {
        "id": "qoder", "binary_path": executable, "protocol": "acp", "acp_args": ["--acp"],
        "config_dir_flag": "--config-dir",
        "acp_env": {
            "ACP_TEST": "yes", "HOME": "/evil-home",
            "XDG_CONFIG_HOME": "/evil-config", "XDG_DATA_HOME": "/evil-data",
        },
    }

    async def collect():
        return [event async for event in run_discovered_cli_turn(
            spec, "问题", str(fake_bin_dir),
            base_env={"HOME": str(isolated), "XDG_CONFIG_HOME": str(isolated / "custom-xdg"),
                      "PATH": os.environ.get("PATH", "")},
        )]

    events = asyncio.run(collect())
    assert events[-1]["type"] == "done"
    assert seen["env"]["HOME"] == str(isolated)
    assert seen["env"]["XDG_CONFIG_HOME"] == str(isolated / "custom-xdg")
    assert "XDG_DATA_HOME" not in seen["env"]
    assert seen["env"]["ACP_TEST"] == "yes"
    flag_index = seen["command"].index("--config-dir")
    assert seen["command"][flag_index + 1] == str(isolated / ".qoder")
