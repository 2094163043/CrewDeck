"""cli_discovery 模块单元测试：覆盖目录扫描、启停、自定义注册与内置 Agent 配置。"""

from __future__ import annotations

import asyncio
import json
import os
import stat
import sys
from pathlib import Path

import pytest

from modules.cli_discovery import (
    CLI_CATALOG,
    BUILTIN_AGENT_ID,
    BUILTIN_AGENT_PRESETS,
    scan_discovered_clis,
    toggle_discovered_cli,
    register_custom_cli,
    delete_custom_cli,
    get_enabled_discovered_engines,
    run_discovered_cli_turn,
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

def test_catalog_has_25_items_and_tiers():
    assert len(CLI_CATALOG) == 25
    tiers = {"core": 0, "discovered": 0}
    for item in CLI_CATALOG:
        tiers[item["tier"]] += 1
    assert tiers["core"] == 11
    assert tiers["discovered"] == 14
    assert "deepseek" in {item["id"] for item in CLI_CATALOG if item["tier"] == "core"}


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
    assert result["core_count"] == 11
    assert result["discovered_count"] == 14

    gemini = next(i for i in result["items"] if i["id"] == "gemini")
    assert gemini["installed"] is True
    assert "1.0.0" in gemini["version"]
    assert gemini["acp"] is False

    qwen = next(i for i in result["items"] if i["id"] == "qwen")
    assert qwen["installed"] is True
    assert "2.0.0" in qwen["version"]
    assert qwen["acp"] is True


def test_toggle_discovered_cli(db):
    row = toggle_discovered_cli(db, "qwen", True, default_exit="direct")
    assert row["enabled"] is True
    assert row["default_exit"] == "direct"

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
        "import sys, json\n"
        "for line in sys.stdin:\n"
        "    msg = json.loads(line)\n"
        "    mid = msg.get('id')\n"
        "    if msg.get('method') == 'initialize':\n"
        "        print(json.dumps({'jsonrpc':'2.0','id':mid,'result':{}}), flush=True)\n"
        "    elif msg.get('method') == 'session/new':\n"
        "        print(json.dumps({'jsonrpc':'2.0','id':mid,'result':{'sessionId':'s1'}}), flush=True)\n"
        "    elif msg.get('method') == 'session/prompt':\n"
        "        print(json.dumps({'jsonrpc':'2.0','id':mid,'result':{}}), flush=True)\n"
        "        print(json.dumps({'jsonrpc':'2.0','method':'update','params':{'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'hello acp'}}}}), flush=True)\n"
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
    assert any("hello acp" in t for t in texts)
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
