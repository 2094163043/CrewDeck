"""Cowork 后端全链路集成测试。

所有数据库、HOME、工作区、脚本及捕获文件均位于 tmp_path；不导入 app.py，
避免模块级 create_app() 使用真实实例数据库。API 测试使用完整 build_api_app，
执行测试使用真实 ThreadRunManager、临时 HubDatabase 与本地 fake exit_router。
"""

from __future__ import annotations

import asyncio
import functools
import inspect
import json
import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from modules import cli_discovery as cd
from modules import cli_runners as cr
from modules import config as hub_config
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes as hr
from modules import mcp_skills_hub as msh
from modules import marketplaces_hub as mh
from modules import slash_commands as sc
from modules import workbench_ops as wbo
from modules.db import HubDatabase
from modules.exit_proxy import DEFAULT_EXITS, LocalExitProxyRouter


class _FakeExitRouter(LocalExitProxyRouter):
    """不监听端口、不探测网络的本地出口替身，保留真实环境构造逻辑。"""

    def __init__(self) -> None:
        super().__init__(
            host="127.0.0.1",
            port=0,
            exits={"oracle_sg": dict(DEFAULT_EXITS["oracle_sg"])},
        )

    async def before_turn(self, exit_id: str) -> dict:
        return {"ok": True, "ip": "127.0.0.1", "exit_id": exit_id}

    async def list_exits_with_status(self, force_probe=False, *, force=False) -> list[dict]:
        return [dict(spec, probe={"ok": True, "ip": "127.0.0.1"}) for spec in self.exits.values()]


@pytest.fixture(autouse=True)
def isolated_paths(tmp_path, monkeypatch):
    """把应用各模块的 HOME/APP_ROOT 及文件型依赖全部重定向到 tmp_path。"""
    home = tmp_path / "home"
    root = tmp_path / "app-root"
    workspace = tmp_path / "workspace"
    for directory in (home, root, workspace):
        directory.mkdir()

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("HUB_APP_ROOT", str(root))
    monkeypatch.setenv("HUB_RUNTIME_DIR", str(tmp_path / "runtime"))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(home / ".config"))
    monkeypatch.setenv("XDG_CACHE_HOME", str(home / ".cache"))
    monkeypatch.setenv("HUB_WORKSPACES_JSON", "")

    for module in (hub_config, hr, cd, cr, gb):
        monkeypatch.setattr(module, "HOME_DIR", home, raising=False)
    for module in (hub_config, cd):
        monkeypatch.setattr(module, "APP_ROOT", root, raising=False)
    monkeypatch.setattr(hub_config, "DATA_DIR", tmp_path / "data")
    monkeypatch.setattr(hub_config, "LOG_DIR", tmp_path / "logs")
    monkeypatch.setattr(hub_config, "WORKSPACES_ROOT", tmp_path / "workspaces")
    monkeypatch.setattr(ea, "ROOT", home / ".engine-accounts")
    monkeypatch.setattr(wbo, "GLOBAL_AGENTS_PATH", home / ".agents" / "AGENTS.md")
    monkeypatch.setattr(
        hub_config,
        "DEFAULT_WORKSPACES",
        [{"id": "default", "name": "临时工作区", "path": str(workspace), "description": ""}],
    )

    # 这些模块的默认参数在导入时已绑定，显式覆盖文件型 Skill 依赖。
    def bind_tmp_paths(func, **paths):
        signature = inspect.signature(func)

        @functools.wraps(func)
        def bound(*args, **kwargs):
            bound_args = signature.bind_partial(*args, **kwargs)
            # 强制覆盖为隔离路径；显式传入同名参数时也不会重复传递。
            bound_args.arguments.update(paths)
            return func(*bound_args.args, **bound_args.kwargs)

        return bound

    monkeypatch.setattr(msh, "list_skills", bind_tmp_paths(msh.list_skills, home_dir=home, app_root=root))
    monkeypatch.setattr(msh, "list_mcp_targets", bind_tmp_paths(msh.list_mcp_targets, home_dir=home))
    monkeypatch.setattr(msh, "list_skill_targets", bind_tmp_paths(msh.list_skill_targets, home_dir=home))
    monkeypatch.setattr(msh, "sync_skill_links", bind_tmp_paths(msh.sync_skill_links, home_dir=home))
    monkeypatch.setattr(msh, "get_skill_detail", bind_tmp_paths(msh.get_skill_detail, home_dir=home, app_root=root))
    monkeypatch.setattr(msh, "save_custom_skill", bind_tmp_paths(msh.save_custom_skill, home_dir=home))
    monkeypatch.setattr(msh, "delete_custom_skill", bind_tmp_paths(msh.delete_custom_skill, home_dir=home, app_root=root))
    monkeypatch.setattr(msh, "build_cowork_context_prefix", bind_tmp_paths(msh.build_cowork_context_prefix, home_dir=home, app_root=root))
    monkeypatch.setattr(mh, "search_skill_market", bind_tmp_paths(mh.search_skill_market, home_dir=home, app_root=root))
    monkeypatch.setattr(mh, "install_market_skill", bind_tmp_paths(mh.install_market_skill, home_dir=home, app_root=root))
    monkeypatch.setattr(mh, "install_market_mcp", bind_tmp_paths(mh.install_market_mcp, home_dir=home, app_root=root))
    monkeypatch.setattr(mh, "_MARKET_CACHE", {})

    # CLI 扫描仍走真实发现实现，但不探测宿主机已安装的二进制，也不共享缓存。
    monkeypatch.setattr(cd, "_SCAN_CACHE", {})
    monkeypatch.setattr(cd, "_probe", lambda _binary: {"version": "test", "acp": False})
    monkeypatch.setattr(
        cr,
        "get_runner_user_env",
        lambda: ({**os.environ, "HOME": str(home)}, None),
    )
    return {"home": home, "root": root, "workspace": workspace}


def _api_client(tmp_path, isolated_paths):
    db = HubDatabase(tmp_path / "api" / "hub.db")
    runner = cr.ThreadRunManager(db=db, exit_router=_FakeExitRouter())
    # bootstrap 只验证装配与字段，不探测宿主引擎。
    runner.inspect_engines_status = AsyncMock(return_value=[])
    app = hr.build_api_app(db=db, exit_router=runner.exit_router, runner=runner)
    return db, runner, TestClient(app, client=("127.0.0.1", 50000), raise_server_exceptions=False)


def test_full_api_app_bootstrap_extension_routes_and_engine_redlines(tmp_path, isolated_paths):
    db, _runner, client = _api_client(tmp_path, isolated_paths)
    assert db.db_path.is_relative_to(tmp_path)
    headers = {"X-Real-IP": "100.127.255.255", "X-TailAI-Admin-Node": "1"}

    bootstrap = client.get("/api/bootstrap", headers=headers)
    assert bootstrap.status_code == 200, bootstrap.text
    payload = bootstrap.json()
    assert payload["builtin_agent"]["id"] == "builtin_agent"
    assert payload["builtin_agent"]["configured"] is False
    assert isinstance(payload["discovered_engines"], list)
    assert isinstance(payload["installed_discovered_clis"], list)

    extension_routes = (
        "/api/mcp/servers",
        "/api/skills",
        "/api/assistants",
        "/api/preview/tools",
        "/api/cli-discovery",
        "/api/cron/presets",
    )
    for route in extension_routes:
        response = client.get(route, headers=headers)
        assert response.status_code == 200, (route, response.text)

    custom = client.post("/api/threads", json={"preferred_engine": "custom_nope"}, headers=headers)
    assert custom.status_code == 400, custom.text
    assert "独立 API 渠道不可直接作为主引擎运行" in custom.json()["detail"]

    disabled_ext = client.post(
        "/api/threads/new/send",
        json={"engine": "ext:foo", "text": "不应启动"},
        headers=headers,
    )
    assert disabled_ext.status_code == 400, disabled_ext.text
    assert "未启用或未安装" in disabled_ext.json()["detail"]
    assert db.list_threads() == []


def test_bootstrap_lists_installed_external_cli_after_explicit_disable(tmp_path, isolated_paths):
    db, _runner, client = _api_client(tmp_path, isolated_paths)
    headers = {"X-Real-IP": "100.127.255.255", "X-TailAI-Admin-Node": "1"}
    script, _capture = _write_fake_cli(tmp_path)
    cd.register_custom_cli(
        db,
        {
            "id": "disabled-bootstrap-cli",
            "name": "已停用 bootstrap CLI",
            "binary": str(script),
            "protocol": "headless",
            "args_template": ["{prompt}"],
        },
    )
    cd.toggle_discovered_cli(db, "disabled-bootstrap-cli", False)

    bootstrap = client.get("/api/bootstrap", headers=headers)
    assert bootstrap.status_code == 200, bootstrap.text
    payload = bootstrap.json()
    assert isinstance(payload["installed_discovered_clis"], list)
    assert "ext:disabled-bootstrap-cli" not in {
        item["engine_id"] for item in payload["discovered_engines"]
    }
    installed = next(
        item
        for item in payload["installed_discovered_clis"]
        if item["engine_id"] == "ext:disabled-bootstrap-cli"
    )
    assert installed["installed"] is True
    assert installed["enabled"] is False


def _write_fake_cli(tmp_path: Path) -> tuple[Path, Path]:
    capture = tmp_path / "captured-argv.json"
    script = tmp_path / "fake-cowork-cli"
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys, time\n"
        "from pathlib import Path\n"
        f"Path({str(capture)!r}).write_text(json.dumps(sys.argv[1:], ensure_ascii=False), encoding='utf-8')\n"
        "sys.stdout.write('流式回复第一段\\n')\n"
        "sys.stdout.flush()\n"
        "time.sleep(0.1)\n"
        "sys.stdout.write('流式回复第二段\\n')\n"
        "sys.stdout.flush()\n",
        encoding="utf-8",
    )
    script.chmod(0o700)
    return script, capture


async def _wait_for_turn(runner: cr.ThreadRunManager, thread_id: str) -> None:
    task = runner._active_tasks[thread_id]
    await asyncio.wait_for(asyncio.shield(task), timeout=15)
    assert not runner.is_running(thread_id)


def test_thread_run_manager_ext_cli_streams_cowork_without_rewriting_user_message(
    tmp_path, isolated_paths
):
    async def scenario():
        db = HubDatabase(tmp_path / "ext-run" / "hub.db")
        db.set_setting("ui_prefs", {"auto_title_enabled": False})
        workspace = isolated_paths["workspace"]
        script, capture = _write_fake_cli(tmp_path)
        registered = cd.register_custom_cli(
            db,
            {
                "id": "cowork-cli",
                "name": "临时协作 CLI",
                "binary": str(script),
                "protocol": "headless",
                "args_template": ["{prompt}"],
                "default_exit": "oracle_sg",
            },
        )
        assert registered["installed"] is True
        engine = "ext:cowork-cli"
        assert any(item["engine_id"] == engine for item in cd.get_enabled_discovered_engines(db))

        thread = db.create_thread(title="协作测试", workspace_dir=str(workspace), preferred_engine=engine)
        thread_id = thread["id"]
        msh.upsert_custom_assistant(
            db,
            {
                "id": "cowork-helper",
                "name": "集成测试助手",
                "description": "验证协作上下文",
                "system_prompt": "必须遵守临时测试助手的行为要求。",
            },
        )
        msh.save_custom_skill(
            "cowork-skill",
            "集成测试技能",
            "验证 Skill 注入",
            "先读取本技能，再执行用户任务。",
            sync_cli_links=False,
        )
        msh.set_thread_cowork_state(
            db,
            thread_id,
            enabled_skills=["cowork-skill"],
            assistant_id="cowork-helper",
        )

        runner = cr.ThreadRunManager(db=db, exit_router=_FakeExitRouter())
        queue = runner.subscribe(thread_id)
        user_text = "请保留这条用户原消息。"
        try:
            started = await runner.start_turn(
                thread_id,
                user_text,
                engine,
                exit_choice="oracle_sg",
                workspace_dir=str(workspace),
            )
            assert started["user_message"]["content"] == user_text
            await _wait_for_turn(runner, thread_id)
        finally:
            runner.unsubscribe(thread_id, queue)

        messages = db.list_messages(thread_id)
        assert [message["role"] for message in messages] == ["user", "assistant"]
        assert messages[0]["content"] == user_text
        assistant = messages[1]
        print(
            "扩展 CLI 助手消息:",
            {"status": assistant["status"], "error_text": assistant["error_text"], "content": assistant["content"]},
        )
        assert assistant["status"] == "done", assistant["error_text"]
        assert assistant["content"] == "流式回复第一段\n流式回复第二段\n"
        assert assistant["error_text"] == ""
        assert db.get_thread(thread_id)["last_status"] == "done"

        received_args = json.loads(capture.read_text(encoding="utf-8"))
        assert len(received_args) == 1
        received_prompt = received_args[0]
        assert received_prompt.startswith("当前协作助手：集成测试助手")
        assert "必须遵守临时测试助手的行为要求。" in received_prompt
        assert "集成测试技能（cowork-skill）" in received_prompt
        assert received_prompt.endswith(user_text)
        assert messages[0]["content"] != received_prompt

        streamed = []
        while not queue.empty():
            event = queue.get_nowait()
            if event.get("type") == "turn_update" and event.get("content"):
                streamed.append(event["content"])
        assert "流式回复第一段\n" in streamed
        assert "流式回复第一段\n流式回复第二段\n" in streamed

    asyncio.run(scenario())


def test_builtin_agent_without_key_finishes_with_clear_chinese_error(tmp_path, isolated_paths, monkeypatch):
    async def scenario():
        db = HubDatabase(tmp_path / "builtin-run" / "hub.db")
        db.set_setting("ui_prefs", {"auto_title_enabled": False})
        thread = db.create_thread(
            title="内置 Agent 缺 Key 测试",
            workspace_dir=str(isolated_paths["workspace"]),
            preferred_engine=cd.BUILTIN_AGENT_ID,
        )
        runner = cr.ThreadRunManager(db=db, exit_router=_FakeExitRouter())
        network_agent = AsyncMock(side_effect=AssertionError("未配置 Key 时不应调用网络 Agent"))
        monkeypatch.setattr(cr, "run_openai_chat_agent_turn", network_agent)
        finished = []

        started = await runner.start_turn(
            thread["id"],
            "这条消息应原样落库。",
            cd.BUILTIN_AGENT_ID,
            exit_choice="oracle_sg",
            on_turn_finished=finished.append,
        )
        assert started["user_message"]["content"] == "这条消息应原样落库。"
        await _wait_for_turn(runner, thread["id"])

        expected = "内置默认 Agent 尚未配置 API Key，请前往「设置 → 扩展与自动化」配置密钥"
        assert finished[-1]["status"] == "error"
        assert expected in finished[-1]["error_text"]
        messages = db.list_messages(thread["id"])
        assert messages[0]["content"] == "这条消息应原样落库。"
        assert messages[1]["status"] == "error"
        assert expected in messages[1]["error_text"]
        network_agent.assert_not_awaited()

    asyncio.run(scenario())


def test_targets_and_custom_skill_lifecycle_clear_slash_cache(tmp_path, isolated_paths, monkeypatch):
    _db, _runner, client = _api_client(tmp_path, isolated_paths)
    home = isolated_paths["home"]
    clear_cache = Mock()
    monkeypatch.setattr(sc, "clear_slash_cache", clear_cache)

    servers = client.get("/api/mcp/servers")
    assert servers.status_code == 200, servers.text
    assert servers.json()["targets"] == list(msh.MCP_TARGETS)
    assert servers.json()["target_labels"] == msh.MCP_TARGET_LABELS
    assert servers.json()["servers"] == []

    response = client.get("/api/mcp/targets")
    assert response.status_code == 200, response.text
    targets = response.json()["targets"]
    assert [item["id"] for item in targets] == list(msh.MCP_TARGETS)
    assert all(Path(item["config_path"]).is_relative_to(home) for item in targets)

    response = client.get("/api/skills/targets")
    assert response.status_code == 200, response.text
    targets = response.json()["targets"]
    assert [item["id"] for item in targets] == list(msh.SKILL_SYNC_TARGETS)
    assert all(
        Path(directory).is_relative_to(home)
        for item in targets for directory in item["skill_dirs"]
    )

    payload = {
        "slug": "api-skill",
        "name": "接口集成技能",
        "description": "验证标签、元数据与目标同步",
        "body": "优先使用 body 正文。",
        "content": "content 兼容正文不应覆盖 body。",
        "tags": ["接口", "测试"],
        "sync_targets": ["codex", "pi"],
        "meta": {"origin": "integration-test"},
    }
    response = client.post("/api/skills/custom", json=payload)
    assert response.status_code == 200, response.text
    created = response.json()
    assert created["tags"] == ["接口", "测试"]
    assert set(created["links"]) == {"codex", "pi"}
    skill_path = Path(created["path"])
    assert skill_path.is_relative_to(home)
    assert "优先使用 body 正文。" in skill_path.read_text(encoding="utf-8")
    assert "content 兼容正文" not in skill_path.read_text(encoding="utf-8")
    metadata = json.loads((skill_path.parent / ".tailai-skill.json").read_text(encoding="utf-8"))
    assert metadata["origin"] == "integration-test"
    assert clear_cache.call_count == 1

    response = client.post("/api/skills/custom/api-skill/sync", json={"targets": ["claude"]})
    assert response.status_code == 200, response.text
    synced = response.json()
    assert synced["targets"] == ["claude"]
    assert set(synced["links"]) == {"claude"}
    assert set(synced["cleaned"]["codex"]) == {str(home / ".codex" / "skills" / "api-skill")}
    assert set(synced["cleaned"]["pi"]) == {str(home / ".pi" / "agent" / "skills" / "api-skill")}
    assert clear_cache.call_count == 2

    response = client.delete("/api/skills/custom/api-skill")
    assert response.status_code == 200, response.text
    assert response.json() == {"ok": True}
    assert not skill_path.exists()
    assert clear_cache.call_count == 3

    # 旧客户端仅提供 content 时仍可创建技能。
    response = client.post(
        "/api/skills/custom",
        json={
            "slug": "content-skill",
            "name": "兼容正文技能",
            "description": "",
            "content": "旧版 content 正文。",
            "sync_cli_links": False,
        },
    )
    assert response.status_code == 200, response.text
    assert "旧版 content 正文。" in Path(response.json()["path"]).read_text(encoding="utf-8")
    assert client.delete("/api/skills/custom/content-skill").status_code == 200
    assert clear_cache.call_count == 5


def test_curated_markets_and_market_installs_are_isolated(tmp_path, isolated_paths, monkeypatch):
    db, _runner, client = _api_client(tmp_path, isolated_paths)
    home = isolated_paths["home"]
    clear_cache = Mock()
    monkeypatch.setattr(sc, "clear_slash_cache", clear_cache)

    response = client.get("/api/market/skills", params={"source": "curated", "limit": 3})
    assert response.status_code == 200, response.text
    skills = response.json()
    assert len(skills["items"]) == 3
    assert skills["sources"]["curated"]["status"] == "offline"
    assert skills["warnings"] == []

    response = client.get("/api/market/mcp", params={"source": "curated", "limit": 3})
    assert response.status_code == 200, response.text
    servers = response.json()
    assert len(servers["items"]) == 3
    assert servers["sources"]["curated"]["status"] == "offline"
    assert servers["warnings"] == []

    # 模拟公开上游内容，安装流程仍执行真实落盘、来源记录与软链同步。
    upstream = Mock(return_value={
        "files": {
            "SKILL.md": (
                "---\nname: 市场测试技能\ndescription: 验证市场安装\ntags: [市场]\n---\n\n"
                "执行市场技能正文。\n"
            ).encode("utf-8"),
            "scripts/example.txt": b"example\n",
        },
        "skill_path": "skills/market-test/SKILL.md",
    })
    monkeypatch.setattr(mh, "_collect_skill", upstream)
    install_payload = {
        "market": "github",
        "repo": "example/skills",
        "owner": "example",
        "skill_id": "market-test",
        "slug": "market-test",
        "sync_targets": ["codex"],
    }
    response = client.post("/api/market/skills/install", json=install_payload)
    assert response.status_code == 200, response.text
    installed = response.json()
    assert installed["ok"] is True
    assert installed["slug"] == "market-test"
    assert installed["installed_from"]["repo"] == "example/skills"
    assert Path(installed["path"]).is_relative_to(home)
    assert "执行市场技能正文。" in (Path(installed["path"]) / "SKILL.md").read_text(encoding="utf-8")
    assert (home / ".codex" / "skills" / "market-test").is_symlink()
    upstream.assert_called_once_with(install_payload)
    assert clear_cache.call_count == 1

    conflict = client.post("/api/market/skills/install", json=install_payload)
    assert conflict.status_code == 409, conflict.text
    assert "已存在" in conflict.json()["detail"]
    assert clear_cache.call_count == 1

    response = client.post(
        "/api/market/mcp/install",
        json={
            "id": "fetch",
            "name": "网页抓取",
            "description": "市场安装测试",
            "transport": "stdio",
            "command": "uvx",
            "args": ["mcp-server-fetch"],
            "targets": ["codex"],
            "sync_now": True,
        },
    )
    assert response.status_code == 200, response.text
    installed_mcp = response.json()
    assert installed_mcp["ok"] is True
    assert installed_mcp["server"]["id"] == "fetch"
    assert installed_mcp["sync"]["results"][0]["target"] == "codex"
    assert Path(installed_mcp["sync"]["results"][0]["path"]).is_relative_to(home)
    assert any(item["id"] == "fetch" for item in msh.list_mcp_servers(db))


def test_market_and_mcp_routes_forward_optional_parameters(tmp_path, isolated_paths, monkeypatch):
    db, _runner, client = _api_client(tmp_path, isolated_paths)

    dry_run = Mock(return_value={"dry_run": True, "valid": True})
    monkeypatch.setattr(msh, "dry_run_mcp_server", dry_run)
    probe_payload = {"name": "探测服务", "transport": "stdio", "command": "example", "dry_run": True, "probe": True}
    response = client.post("/api/mcp/servers", json=probe_payload)
    assert response.status_code == 200, response.text
    dry_run.assert_called_once_with(probe_payload, probe=True)

    sync = Mock(return_value={"dry_run": False, "results": []})
    monkeypatch.setattr(msh, "sync_mcp_to_clis", sync)
    response = client.post(
        "/api/mcp/sync",
        json={"targets": ["codex"], "dry_run": False, "prune_disabled": True},
    )
    assert response.status_code == 200, response.text
    assert sync.call_args.args == (db,)
    assert sync.call_args.kwargs == {"targets": ["codex"], "dry_run": False, "prune_disabled": True}

    inspect_repo = Mock(return_value={"repo": "example/skills", "items": []})
    monkeypatch.setattr(mh, "inspect_github_skill_repo", inspect_repo)
    response = client.post("/api/market/skills/inspect-repo", json={"url": "example/skills", "refresh": True})
    assert response.status_code == 200, response.text
    inspect_repo.assert_called_once_with("example/skills", refresh=True)

    preview = Mock(return_value={"slug": "preview-test", "content": "预览内容"})
    monkeypatch.setattr(mh, "preview_market_skill", preview)
    preview_payload = {"market": "github", "repo": "example/skills", "skill_id": "preview-test"}
    response = client.post("/api/market/skills/preview", json=preview_payload)
    assert response.status_code == 200, response.text
    preview.assert_called_once_with(preview_payload)


def test_api_parameter_conflict_and_marketplace_error_mapping(tmp_path, isolated_paths, monkeypatch):
    _db, _runner, client = _api_client(tmp_path, isolated_paths)

    response = client.get("/api/market/skills", params={"source": "unknown"})
    assert response.status_code == 400, response.text
    assert "请求参数无效" in response.json()["detail"]

    response = client.post("/api/market/skills/inspect-repo", json={})
    assert response.status_code == 400, response.text
    assert "缺少" in response.json()["detail"]

    response = client.post("/api/market/mcp/install", json={})
    assert response.status_code == 400, response.text
    assert "缺少 id" in response.json()["detail"]

    response = client.post("/api/market/skills/install", json={"market": "github", "slug": "invalid slug"})
    assert response.status_code == 400, response.text
    assert "slug" in response.json()["detail"]

    # 先建立同名技能，再验证资源冲突不会被误映射为参数错误。
    conflict_payload = {"market": "github", "slug": "already-exists"}
    msh.save_custom_skill(
        "already-exists", "已存在技能", "冲突测试", "已有正文。", sync_cli_links=False,
    )
    conflict = client.post("/api/market/skills/install", json=conflict_payload)
    assert conflict.status_code == 409, conflict.text
    assert "已存在" in conflict.json()["detail"]

    for keyword in ("无效", "缺少", "非法", "不支持", "必须"):
        monkeypatch.setattr(mh, "preview_market_skill", Mock(side_effect=mh.MarketplaceError(f"{keyword}的测试参数")))
        response = client.post("/api/market/skills/preview", json={})
        assert response.status_code == 400, (keyword, response.text)
        assert "市场请求参数无效" in response.json()["detail"]

    monkeypatch.setattr(
        mh,
        "preview_market_skill",
        Mock(side_effect=mh.MarketplaceError("上游服务暂时不可用")),
    )
    response = client.post("/api/market/skills/preview", json={})
    assert response.status_code == 502, response.text
    assert "市场服务暂不可用" in response.json()["detail"]


def test_ext_acp_two_turn_resume_persists_session_and_plan_denies_write(tmp_path, isolated_paths):
    """真实 ACP 子进程两轮续聊：首轮事件落库，第二轮恢复会话并拒绝计划模式写操作。"""
    async def scenario():
        db = HubDatabase(tmp_path / "acp-resume" / "hub.db")
        db.set_setting("ui_prefs", {"auto_title_enabled": False})
        capture = tmp_path / "acp-capture.jsonl"
        script = tmp_path / "resume-acp"
        script.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys, time\n"
            f"capture = {str(capture)!r}\n"
            "def send(frame):\n"
            "    print(json.dumps(frame), flush=True)\n"
            "def record(frame):\n"
            "    with open(capture, 'a', encoding='utf-8') as stream:\n"
            "        stream.write(json.dumps(frame) + '\\n')\n"
            "for line in sys.stdin:\n"
            "    msg = json.loads(line)\n"
            "    method = msg.get('method')\n"
            "    record(msg)\n"
            "    if method == 'initialize':\n"
            "        send({'jsonrpc':'2.0','id':msg['id'],'result':{'agentCapabilities':{'loadSession':True}}})\n"
            "    elif method == 'session/load':\n"
            "        sid = msg['params']['sessionId']\n"
            "        send({'jsonrpc':'2.0','id':msg['id'],'result':{'sessionId':sid}})\n"
            "    elif method == 'session/new':\n"
            "        send({'jsonrpc':'2.0','id':msg['id'],'result':{'sessionId':'acp-session-1'}})\n"
            "    elif method == 'session/prompt':\n"
            "        send({'jsonrpc':'2.0','method':'session/update','params':{'update':{'sessionUpdate':'agent_thought_chunk','content':{'type':'text','text':'先思考'}}}})\n"
            "        send({'jsonrpc':'2.0','method':'session/update','params':{'update':{'sessionUpdate':'tool_call','toolCallId':'call-1','title':'读取文件','kind':'read','status':'pending'}}})\n"
            "        send({'jsonrpc':'2.0','method':'session/update','params':{'update':{'sessionUpdate':'tool_call_update','toolCallId':'call-1','status':'completed','rawOutput':'ok'}}})\n"
            "        if os.getenv('ACP_TEST_PLAN') == '1':\n"
            "            record({'id':900,'method':'session/request_permission'})\n"
            "            send({'jsonrpc':'2.0','id':900,'method':'session/request_permission','params':{'toolCall':{'toolCallId':'write-1','kind':'edit','title':'写入文件'},'options':[{'optionId':'allow','kind':'allow_once'},{'optionId':'reject','kind':'reject_once'}]}})\n"
            "            answer = json.loads(sys.stdin.readline())\n"
            "            record(answer)\n"
            "            send({'jsonrpc':'2.0','method':'session/update','params':{'update':{'sessionUpdate':'tool_call_update','toolCallId':'write-1','status':'failed','rawOutput':'plan 模式拒绝写入'}}})\n"
            "        send({'jsonrpc':'2.0','method':'session/update','params':{'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'ACP 正文'}}}})\n"
            "        send({'jsonrpc':'2.0','id':msg['id'],'result':{'usage':{'inputTokens':7,'outputTokens':5}}})\n"
            "        time.sleep(0.05)\n",
            encoding="utf-8",
        )
        script.chmod(0o700)
        registered = cd.register_custom_cli(db, {"id": "resume-acp", "binary": str(script),
            "protocol": "acp", "acp_args": [], "default_exit": "oracle_sg"})
        assert registered["installed"]
        engine = "ext:resume-acp"
        thread = db.create_thread(title="ACP 续聊", workspace_dir=str(isolated_paths["workspace"]),
                                  preferred_engine=engine)
        runner = cr.ThreadRunManager(db=db, exit_router=_FakeExitRouter())
        try:
            await runner.start_turn(thread["id"], "第一轮", engine, exit_choice="oracle_sg",
                                    workspace_dir=str(isolated_paths["workspace"]))
            await _wait_for_turn(runner, thread["id"])
            first = db.list_messages(thread["id"])[1]
            assert first["status"] == "done", first["error_text"]
            assert first["content"] == "ACP 正文"
            assert first["thinking"] == "先思考"
            assert len(first["tool_events"]) == 1
            assert first["tool_events"][0]["status"] == "done"
            assert first["input_tokens"] == 7 and first["output_tokens"] == 5
            sessions = db.get_thread(thread["id"])["engine_sessions"]
            assert sessions[ea.scoped(engine, ea.DEFAULT)]["session_id"] == "acp-session-1"

            # plan 模式通过运行器环境注入到真实 ACP 子进程，验证权限回执而非仅检查参数。
            from modules import acp_client
            original_client = acp_client.run_acp_turn

            async def plan_client(command, prompt, workspace_dir, **kwargs):
                assert kwargs["resume_session_id"] == "acp-session-1"
                assert kwargs["permission_mode"] == "plan"
                kwargs["env"]["ACP_TEST_PLAN"] = "1"
                async for event in original_client(command, prompt, workspace_dir, **kwargs):
                    yield event

            # cd 已绑定函数符号，替换该符号即可保持真实 ACP 协议链路。
            cd.run_acp_turn = plan_client
            try:
                await runner.start_turn(thread["id"], "第二轮", engine, exit_choice="oracle_sg",
                                        workspace_dir=str(isolated_paths["workspace"]),
                                        permission_mode="plan")
                await _wait_for_turn(runner, thread["id"])
            finally:
                cd.run_acp_turn = original_client
            second = db.list_messages(thread["id"])[-1]
            assert second["status"] == "done", second["error_text"]
            frames = [json.loads(line) for line in capture.read_text(encoding="utf-8").splitlines()]
            assert any(frame.get("method") == "session/load"
                       and frame["params"]["sessionId"] == "acp-session-1" for frame in frames)
            permission = next(frame for frame in frames if frame.get("id") == 900
                              and frame.get("method") == "session/request_permission")
            assert permission["method"] == "session/request_permission"
            denied = next(frame for frame in frames if frame.get("id") == 900 and "result" in frame)
            assert denied["result"]["outcome"] == {"outcome": "selected", "optionId": "reject"}
            assert any(tool["id"] == "write-1" and tool["status"] == "error"
                       for tool in second["tool_events"])
        finally:
            for task in list(runner._active_tasks.values()):
                task.cancel()
            await asyncio.gather(*runner._active_tasks.values(), return_exceptions=True)

    asyncio.run(scenario())


def test_market_routes_are_async_and_use_threadpool(tmp_path, isolated_paths):
    _db, _runner, client = _api_client(tmp_path, isolated_paths)
    expected = {
        "/api/market/skills": "GET",
        "/api/market/skills/inspect-repo": "POST",
        "/api/market/skills/preview": "POST",
        "/api/market/skills/install": "POST",
        "/api/market/mcp": "GET",
        "/api/market/mcp/install": "POST",
    }
    for path, method in expected.items():
        route = next(route for route in client.app.routes if getattr(route, "path", None) == path and method in route.methods)
        assert inspect.iscoroutinefunction(route.endpoint), path
