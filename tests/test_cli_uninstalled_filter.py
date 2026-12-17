"""验证未安装本机 CLI 在引擎状态、配额卡片与子代理列表中的自动过滤行为。"""
from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

from modules import cli_platform, cli_runners, subagent_harness, usage_core
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


def test_uninstalled_cli_skipped_in_engines_quotas_and_harnesses(tmp_path: Path, monkeypatch):
    db = HubDatabase(tmp_path / "hub.db")
    router = LocalExitProxyRouter(port=0)

    # 准备一个存在的假二进制与一个不存在的路径，隔绝宿主机真实 CLI 差异。
    present_bin = tmp_path / "present-cli"
    present_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    present_bin.chmod(0o755)
    missing_bin = tmp_path / "missing-cli"

    fake_specs = {
        "agy": {**cli_runners.ENGINE_SPECS["agy"], "binary": str(present_bin)},
        "codex": {**cli_runners.ENGINE_SPECS["codex"], "binary": str(missing_bin)},
        "claude": {**cli_runners.ENGINE_SPECS["claude"], "binary": str(missing_bin)},
        "droid": {**cli_runners.ENGINE_SPECS["droid"], "binary": str(missing_bin)},
        "kimi": {**cli_runners.ENGINE_SPECS["kimi"], "binary": str(missing_bin)},
        "glm": {**cli_runners.ENGINE_SPECS["glm"], "binary": str(missing_bin)},
        "workbuddy": {**cli_runners.ENGINE_SPECS["workbuddy"], "binary": str(missing_bin)},
        "workbuddy_intl": {**cli_runners.ENGINE_SPECS["workbuddy_intl"], "binary": str(missing_bin)},
        "muse": {**cli_runners.ENGINE_SPECS["muse"], "binary": str(missing_bin)},
        "pi": {**cli_runners.ENGINE_SPECS["pi"], "binary": str(missing_bin)},
        "openclaw": {**cli_runners.ENGINE_SPECS["openclaw"], "binary": str(missing_bin)},
    }
    monkeypatch.setattr(cli_runners, "ENGINE_SPECS", fake_specs)
    monkeypatch.setattr(usage_core, "ENGINE_SPECS", fake_specs)
    monkeypatch.setattr(subagent_harness, "ENGINE_SPECS", fake_specs)
    monkeypatch.setattr(cli_runners, "get_runner_user_env", lambda: ({"HOME": str(tmp_path)}, None))
    # 禁止动态发现把假缺失路径覆盖成宿主机真实安装的 /usr/local/bin/kimi 等 CLI。
    monkeypatch.setattr(cli_platform, "refresh_engine_binaries", lambda specs, **kwargs: {})

    # 即使残留本地登录文件，未安装的 CLI 也不得误报为已登录或拉起子进程。
    (tmp_path / ".claude.json").write_text('{"oauthAccount": {"emailAddress": "x@example.com"}}', encoding="utf-8")
    (tmp_path / ".muse").mkdir()
    (tmp_path / ".muse" / "auth.json").write_text('{"token": "stale"}', encoding="utf-8")

    spawned: list[str] = []

    async def fake_spawn(binary, *args, **kwargs):
        spawned.append(str(binary))
        proc = AsyncMock()
        proc.returncode = 0
        proc.communicate.return_value = (b"gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n", b"")
        return proc

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_spawn)

    runner = cli_runners.ThreadRunManager(db, router)
    engines = {e["id"]: e for e in asyncio.run(runner.inspect_engines_status(force=True))}
    assert engines["agy"]["installed"] is True
    assert engines["agy"]["logged_in"] is True
    for eid in ("claude", "kimi", "glm", "muse", "openclaw", "codex"):
        assert engines[eid]["installed"] is False
        assert engines[eid]["logged_in"] is False
        assert engines[eid]["auth_detail"] == "本机未安装"
    # 未安装的二进制不应被 _run_short 拉起子进程。
    assert all(cmd == str(present_bin) for cmd in spawned)

    # 配额卡片同样跳过未安装引擎探测并透传 installed=False。
    inspector = usage_core.QuotaInspector(router, db=db)
    claude_card = asyncio.run(inspector._engine_quota_card("claude", force=True))
    muse_card = asyncio.run(inspector._engine_quota_card("muse", force=True))
    assert claude_card["installed"] is False and claude_card["logged_in"] is False
    assert muse_card["installed"] is False and muse_card["logged_in"] is False

    # 子代理列表同样不将未安装且有残留配置的引擎误标为 logged_in=True。
    harnesses = {h["id"]: h for h in subagent_harness.list_available_harnesses(db)}
    assert harnesses["claude"]["installed"] is False and harnesses["claude"]["logged_in"] is False
    assert harnesses["muse"]["installed"] is False and harnesses["muse"]["logged_in"] is False
