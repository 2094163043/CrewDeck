"""插件中心安全、发现、同步与路由集成测试；全程隔离临时 HOME。"""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

from modules import plugins_hub as ph
from modules import slash_commands as sc
from modules.hub_extensions_routes import register_hub_extension_routes


@pytest.fixture(autouse=True)
def isolated(monkeypatch, tmp_path):
    """禁止测试触碰真实 CLI，并隔离两个模块的 HOME。"""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(ph, "HOME_DIR", home)
    monkeypatch.setattr(sc, "HOME_DIR", home)
    monkeypatch.setattr(ph.shutil, "which", lambda _name: None)
    ph.clear_cache()
    sc.clear_slash_cache()
    yield home
    ph.clear_cache()
    sc.clear_slash_cache()


def make_plugin(root: Path, name: str, *, disabled: bool = False, components: bool = False) -> Path:
    plugin = root / name
    plugin.mkdir(parents=True)
    manifest = {"name": name, "displayName": f"显示 {name}", "description": "说明",
                "version": "1.2.3", "author": "测试", "homepage": "https://example.com",
                "repository": "https://github.com/example/repo", "suggestedPrompts": ["试试"]}
    if disabled:
        manifest["disabled"] = True
    (plugin / "plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
    if components:
        skill = plugin / "skills/demo"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("---\nname: plugin-demo\ndescription: 插件技能\n---\n# 标题\n", encoding="utf-8")
        (plugin / "rules").mkdir()
        (plugin / "rules/safe.md").write_text("规则", encoding="utf-8")
        (plugin / "agents").mkdir()
        (plugin / "agents/helper.md").write_text("代理", encoding="utf-8")
        (plugin / "mcp_config.json").write_text(json.dumps({"mcpServers": {"only-key": {"env": {"SECRET": "不得暴露"}}}}), encoding="utf-8")
        (plugin / "hooks").mkdir()
        (plugin / "hooks/hooks.json").write_text("{}", encoding="utf-8")
    return plugin


def test_jsonc_parser_preserves_strings_and_strips_comments(tmp_path):
    path = tmp_path / "config.json"
    path.write_text(r'''{
      // 行注释
      "url": "https://example.com/a//b",
      "literal": "/* 不是注释 */",
      "quote": "转义\"引号",
      /* 块注释 */
      "nested": {"x": 1,},
    }''', encoding="utf-8")
    data = ph._load_jsonc(path)
    assert data["url"] == "https://example.com/a//b"
    assert data["literal"] == "/* 不是注释 */"
    assert data["quote"] == '转义"引号'
    assert data["nested"] == {"x": 1}


def test_agy_three_layer_discovery_and_components(isolated, tmp_path, monkeypatch):
    home = isolated
    agy_home = tmp_path / "agy-home"
    active_home = home / ".engine-accounts/agy" / ("a" * 32)
    workspace = tmp_path / "ws"
    builtin = make_plugin(agy_home / ".gemini/antigravity-cli/builtin/plugins", "builtin-one", components=True)
    global_plugin = make_plugin(home / ".gemini/config/plugins", "global-one")
    active_plugin = make_plugin(active_home / ".gemini/config/plugins", "active-one", disabled=True)
    workspace_plugin = make_plugin(workspace / ".agents/plugins", "workspace-one")
    (home / ".gemini/config").mkdir(parents=True, exist_ok=True)
    (home / ".gemini/config/config.json").write_text(json.dumps({"plugins": {"workspace-one": {"enabled": False}, "global-one": {"enabled": True}, "builtin-one": {"enabled": False}}}), encoding="utf-8")
    rows = ph._discover_agy_plugins(workspace, home, agy_home=agy_home, active_home=active_home, use_cli=False)
    by_name = {row["name"]: row for row in rows}
    assert set(by_name) == {"builtin-one", "global-one", "active-one", "workspace-one"}
    assert by_name["builtin-one"]["scope"] == "builtin"
    assert by_name["builtin-one"]["enabled"] is False
    assert by_name["global-one"]["scope"] == "global"
    assert by_name["active-one"]["enabled"] is False
    assert by_name["workspace-one"]["enabled"] is False
    assert by_name["builtin-one"]["components"] == {
        "skills": ["demo"], "rules": ["safe"], "agents": ["helper"],
        "mcp_servers": ["only-key"], "hooks": True,
    }
    assert "不得暴露" not in json.dumps(rows, ensure_ascii=False)
    assert builtin.is_dir() and global_plugin.is_dir() and workspace_plugin.is_dir()


def test_builtin_uninstall_rejected(isolated):
    plugin = make_plugin(isolated / ".gemini/antigravity-cli/builtin/plugins", "builtin-safe")
    with pytest.raises(ValueError, match="内置插件无法卸载，请改为停用"):
        ph.uninstall_plugin("builtin-safe", home_dir=isolated)
    assert plugin.is_dir()


def test_toggle_workspace_atomic_config_and_permissions(isolated, tmp_path):
    workspace = tmp_path / "ws"
    plugin = make_plugin(workspace / ".agents/plugins", "toggle-me")
    config_path = isolated / ".gemini/config/config.json"
    config_path.parent.mkdir(parents=True)
    config_path.write_text('{"other":{"keep":1},"plugins":{}}', encoding="utf-8")
    os.chmod(config_path, 0o600)
    result = ph.toggle_plugin("toggle-me", False, workspace=workspace, home_dir=isolated)
    assert result["ok"] and result["via_cli"] is False
    data = json.loads(config_path.read_text(encoding="utf-8"))
    assert data["other"] == {"keep": 1}
    assert data["plugins"]["toggle-me"]["enabled"] is False
    assert config_path.stat().st_mode & 0o777 == 0o600
    assert plugin.is_dir()


def test_multi_account_sync_never_touches_token_or_settings(isolated, tmp_path, monkeypatch):
    home = isolated
    account = home / ".engine-accounts/agy" / ("b" * 32)
    source = make_plugin(home / ".gemini/config/plugins", "sync-me")
    token = source / "antigravity-oauth-token"
    settings = source / "settings.json"
    token.write_text("TOKEN-SENTINEL", encoding="utf-8")
    settings.write_text('{"secret":"SETTINGS-SENTINEL"}', encoding="utf-8")
    target_dir = account / ".gemini/config/plugins"
    target_dir.mkdir(parents=True)
    account_token = account / ".gemini/antigravity-oauth-token"
    account_token.parent.mkdir(parents=True, exist_ok=True)
    account_token.write_text("ACCOUNT-TOKEN", encoding="utf-8")
    account_settings = account / ".gemini/settings.json"
    account_settings.write_text("ACCOUNT-SETTINGS", encoding="utf-8")
    original_read_text = Path.read_text

    def guarded_read_text(path, *args, **kwargs):
        name = path.name.lower()
        if name == "antigravity-oauth-token" or name == "settings.json":
            raise AssertionError(f"禁止读取敏感文件：{path}")
        return original_read_text(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", guarded_read_text)
    result = ph.sync_agy_accounts(home, active_account="default")
    assert result["ok"] and result["accounts"] == 1
    assert result["synced_plugins"] == [f"{'b' * 32}/sync-me"]
    target = target_dir / "sync-me"
    assert (target / "plugin.json").is_file()
    assert not (target / "antigravity-oauth-token").exists()
    assert not (target / "settings.json").exists()
    # 守卫只约束被测代码；测试自身用原始读取方法核验哨兵未变化。
    assert original_read_text(account_token) == "ACCOUNT-TOKEN"
    assert original_read_text(account_settings) == "ACCOUNT-SETTINGS"


def test_codex_and_pi_output_parsing():
    codex = ph._parse_codex_list({"marketplaces": {"official": {"plugins": [
        {"id": "demo@official", "installed": True, "version": "2.0", "source": "registry"},
        {"id": "other", "installed": False},
    ]}}})
    assert codex[0]["id"] == "demo@official"
    assert codex[0]["plugin_id"] == "demo"
    assert codex[0]["marketplace"] == "official"
    assert codex[0]["install_target"] == "demo@official"
    assert codex[0]["scope"] == "marketplace"
    assert codex[0]["installed"] is True
    text = ph._parse_codex_list("Marketplace: official\n- demo  1.0  registry\n- absent  not installed")
    assert text[0]["id"] == "demo"
    assert text[0]["version"] == "1.0"
    assert text[0]["source"] == "registry"
    assert text[0]["install_target"] == "demo@official"
    assert text[1]["installed"] is False
    assert text[1]["enabled"] is False
    assert ph._parse_pi_list("No packages installed.") == []
    pi = ph._parse_pi_list("npm:@scope/package@1.2.3\nother-package 0.1.0")
    assert pi[0]["source"] == "npm:@scope/package@1.2.3"
    assert pi[1]["source"] == "other-package"
    assert pi[1]["version"] == "0.1.0"
    for row in pi:
        assert row["scope"] == "global"
        assert row["install_target"] == row["source"]
        assert row["target"] == row["source"]
    pi_objects = ph._parse_pi_list({"packages": [
        {"id": "object-package", "version": "3.0", "installed": False},
    ]})
    assert pi_objects == [{
        "engine": "pi", "id": "object-package", "name": "object-package",
        "source": "object-package", "version": "3.0", "installed": False,
        "enabled": True, "scope": "global", "install_target": "object-package",
        "target": "object-package",
    }]


@pytest.mark.parametrize("heading", [
    "Marketplace `openai-api-curated`",
    "Marketplace: openai-api-curated",
    "市场：openai-api-curated",
])
def test_codex_real_table_output_parsing(tmp_path, heading):
    source = make_plugin(tmp_path / ".tmp/plugins/plugins", "game-studio")
    raw = f"""{heading}
{tmp_path}/.tmp/plugins/.agents/plugins/api_marketplace.json

PLUGIN                                           STATUS         VERSION  SOURCE
game-studio@openai-api-curated                   not installed           {source}
superpowers@openai-api-curated                   not installed           {tmp_path}/.tmp/plugins/plugins/superpowers
installed-one@openai-api-curated                  enabled         1.2.3   {tmp_path}/.tmp/plugins/plugins/installed-one
"""
    rows = ph._parse_codex_list(raw)
    assert len(rows) == 3
    game, superpowers, installed = rows
    assert game["id"] == "game-studio@openai-api-curated"
    assert game["plugin_id"] == "game-studio"
    assert game["marketplace"] == "openai-api-curated"
    assert game["display_name"] == "game-studio"
    assert game["scope"] == "marketplace"
    assert game["installed"] is False and game["enabled"] is False
    assert game["version"] == "" and game["source"] == str(source)
    assert game["description"] == "说明"
    assert game["install_target"] == "game-studio@openai-api-curated"
    assert game["target"] == game["install_target"]
    assert superpowers["plugin_id"] == "superpowers"
    assert installed["installed"] is True and installed["enabled"] is True
    assert installed["version"] == "1.2.3"


def test_codex_bundle_manifest_and_components_enrichment(isolated, tmp_path, monkeypatch):
    plugin = isolated / ".codex/plugins/demo-bundle"
    bundle = plugin / ".codex-plugin"
    bundle.mkdir(parents=True)
    manifest = {
        "name": "demo-bundle",
        "description": "官方 Codex 插件简介",
        "interface": {
            "displayName": "演示插件",
            "defaultPrompt": "帮我演示这个插件",
        },
        "repository": "https://github.com/example/demo-bundle",
        "homepage": "https://example.com/demo-bundle",
    }
    (bundle / "plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
    skill = plugin / "skills/demo-skill"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: demo-skill\ndescription: 演示技能\n---\n", encoding="utf-8")

    raw = f"Marketplace: official\n- demo-bundle@official  not installed  {plugin}\n"
    rows = ph._parse_codex_list(raw)
    assert len(rows) == 1
    row = rows[0]
    assert row["display_name"] == "演示插件"
    assert row["description"] == "官方 Codex 插件简介"
    assert row["components"]["skills"] == ["demo-skill"]
    assert row["repository"] == "https://github.com/example/demo-bundle"
    assert row["homepage"] == "https://example.com/demo-bundle"
    assert row["suggested_prompts"] == ["帮我演示这个插件"]
    assert row["version"] == ""

    monkeypatch.setattr(ph, "_cli_json", lambda *args, **kwargs: [])
    local = ph._discover_codex_plugins(isolated)["plugins"]
    assert len(local) == 1
    assert local[0]["display_name"] == "演示插件"
    assert local[0]["components"]["skills"] == ["demo-skill"]
    assert local[0]["suggested_prompts"] == ["帮我演示这个插件"]


def test_sync_status_counts_valid_account_dirs_without_config(isolated):
    account = isolated / ".engine-accounts/agy/acct1"
    account.mkdir(parents=True)
    (isolated / ".engine-accounts/agy/.hidden").mkdir()
    (isolated / ".engine-accounts/agy/not-an-account").write_text("file", encoding="utf-8")
    status = ph._sync_status(isolated, [{"scope": "global", "name": "missing-plugin"}])
    assert status["agy_accounts"] == 1
    assert status["in_sync"] is False
    assert status["missing_map"] == {"acct1": ["missing-plugin"]}


def test_cli_unavailable_graceful_degradation(isolated, monkeypatch):
    monkeypatch.setattr(ph.shutil, "which", lambda _name: None)
    assert ph._discover_codex_plugins(isolated)["available"] is False
    assert ph._discover_pi_plugins(isolated)["available"] is False


@pytest.mark.parametrize("target", [
    "bad;touch /tmp/pwn", "bad$(id)", "../escape", "https://github.com/o/r/tree/main/../bad",
    "http://github.com/o/r", "/tmp/not-a-plugin", "bad name",
])
def test_parameter_safety_rejects_injection(target):
    with pytest.raises(ValueError):
        ph._validate_target(target)


def test_valid_target_whitelist(isolated):
    assert ph._validate_target("plugin@marketplace") == "plugin@marketplace"
    assert ph._validate_target("https://github.com/owner/repo/tree/main/plugins/demo").startswith("https://")
    plugin = make_plugin(isolated / "source", "local")
    assert ph._validate_target(str(plugin)) == str(plugin)


def test_run_cli_uses_argv_timeout_and_home(isolated, monkeypatch):
    calls = []

    def fake_run(argv, **kwargs):
        calls.append((argv, kwargs))
        return subprocess.CompletedProcess(argv, 0, "{}", "")

    monkeypatch.setattr(ph.shutil, "which", lambda _name: "/fake/agy")
    monkeypatch.setattr(ph.subprocess, "run", fake_run)
    ph._run_cli("agy", ["plugin", "list", "--json"], timeout=10, home_dir=isolated)
    argv, kwargs = calls[0]
    assert argv == ["/fake/agy", "plugin", "list", "--json"]
    assert kwargs["timeout"] == 10 and kwargs["shell"] is False
    assert kwargs["env"]["HOME"] == str(isolated)


def test_slash_discovers_enabled_agy_and_codex_plugin_skills(isolated, tmp_path):
    workspace = tmp_path / "ws"
    enabled = make_plugin(isolated / ".gemini/config/plugins", "enabled-plugin", components=True)
    disabled = make_plugin(isolated / ".gemini/config/plugins", "disabled-plugin", disabled=True, components=True)
    ws_plugin = make_plugin(workspace / ".agents/plugins", "ws-plugin", components=True)
    for plugin, name in ((enabled, "enabled-skill"), (disabled, "disabled-skill"), (ws_plugin, "ws-skill")):
        skill = plugin / "skills/demo/SKILL.md"
        skill.write_text(f"---\nname: {name}\ndescription: 插件技能\n---\n", encoding="utf-8")
    codex = make_plugin(isolated / ".codex/plugins", "codex-plugin", components=True)
    config = isolated / ".gemini/config/config.json"
    config.parent.mkdir(parents=True, exist_ok=True)
    config.write_text(json.dumps({"plugins": {"enabled-plugin": {"enabled": True}, "disabled-plugin": {"enabled": False}}}), encoding="utf-8")
    sc.clear_slash_cache()
    agy = sc._scan("agy", str(isolated), str(workspace), 0)
    assert agy["enabled-skill"]["description"].startswith("[插件:enabled-plugin] ")
    assert agy["ws-skill"]["description"].startswith("[插件:ws-plugin] ")
    assert "disabled-skill" not in agy
    assert codex.is_dir()
    (codex / "skills/codex-only").mkdir()
    (codex / "skills/codex-only/SKILL.md").write_text("---\nname: codex-skill\ndescription: Codex 插件\n---\n", encoding="utf-8")
    sc.clear_slash_cache()
    rows = sc._scan("codex", str(isolated), str(workspace), 0)
    assert "codex-skill" in rows
    key = ("agy", "agy", str(isolated), str(workspace))
    names = {row["name"] for row in sc.catalog(key)["commands"]}
    assert "/swarm" in names and "/plugin" not in names
    assert sc.passthrough(key, "/plugin list")


def test_list_all_cache_refresh_and_curated(isolated, monkeypatch):
    make_plugin(isolated / ".gemini/config/plugins", "superpowers")
    monkeypatch.setattr(ph, "_discover_codex_plugins", lambda home: {"available": False, "plugins": []})
    monkeypatch.setattr(ph, "_discover_pi_plugins", lambda home: {"available": False, "plugins": []})
    first = ph.list_all_plugins(home_dir=isolated)
    assert first["curated"][2]["installed"] is True
    assert len(first["curated"]) == len(ph.CURATED_PLUGINS)
    for card, original in zip(first["curated"], ph.CURATED_PLUGINS):
        assert card["scope"] == "curated"
        assert card["install_target"] == card["source"] == original["source"]
        assert card["target"] == card["source"]
        for field in ("id", "name", "description", "tags"):
            assert card[field] == original[field]
        assert original["scope"] == "curated"
        assert original["install_target"] == original["target"] == original["source"]
    make_plugin(isolated / ".gemini/config/plugins", "another")
    assert "another" not in {row["name"] for row in ph.list_all_plugins(home_dir=isolated)["plugins"]}
    assert "another" in {row["name"] for row in ph.list_all_plugins(home_dir=isolated, refresh=True)["plugins"]}


def test_import_plugin_syncs_accounts_with_db(isolated, monkeypatch):
    calls = []
    db = object()
    raw = {"imported": True}
    sync_result = {"ok": True, "accounts": 2}

    def fake_cli_json(engine, args, **kwargs):
        assert engine == "agy"
        assert args == ["plugin", "import", "claude"]
        assert kwargs["home_dir"] == isolated
        return raw

    def fake_sync(home_dir, *, db=None):
        calls.append((home_dir, db))
        return sync_result

    monkeypatch.setattr(ph, "_cli_json", fake_cli_json)
    monkeypatch.setattr(ph, "sync_agy_accounts", fake_sync)
    result = ph.import_plugin("claude", home_dir=isolated, sync_accounts=True, db=db)
    assert calls == [(isolated, db)]
    assert result == {"ok": True, "engine": "agy", "source": "claude", "raw": raw, "sync": sync_result}


@pytest.fixture()
def client(isolated, tmp_path, monkeypatch):
    """隔离 CLI 的 FastAPI 应用；导入/校验单独模拟成功输出。"""
    workspace = tmp_path / "allowed-ws"
    workspace.mkdir()
    app = FastAPI()
    register_hub_extension_routes(
        app, db=object(), get_allowed_workspaces=lambda: [{"id": "allowed", "path": str(workspace)}],
        home_dir=isolated, app_root=tmp_path,
    )

    def fake_json(engine, args, **kwargs):
        if engine == "agy" and args == ["plugin", "list", "--json"]:
            return []
        if engine == "codex" and args == ["plugin", "list"]:
            return {"marketplaces": {}}
        if engine == "pi" and args == ["list"]:
            return "No packages installed."
        if args[:2] == ["plugin", "validate"]:
            return {"errors": [], "warnings": [], "notes": ["校验通过"]}
        if args[:2] == ["plugin", "import"]:
            return {"imported": True}
        if engine == "agy" and args[:2] in (["plugin", "install"], ["plugin", "uninstall"]):
            # 模拟 CLI 不可用，使安装与卸载走安全的本地回退路径。
            raise RuntimeError("测试环境禁用 AGY CLI")
        raise AssertionError(f"测试禁止真实 CLI 调用：{engine} {args}")

    monkeypatch.setattr(ph, "_cli_json", fake_json)
    cleared = []
    monkeypatch.setattr(sc, "clear_slash_cache", lambda: cleared.append(True))
    with TestClient(app, raise_server_exceptions=False) as test_client:
        yield test_client, workspace, cleared


def test_import_route_passes_sync_accounts_and_db(isolated, monkeypatch):
    db = object()
    sync_calls = []
    sync_result = {"ok": True, "accounts": 1}

    def fake_cli_json(engine, args, **kwargs):
        assert engine == "agy" and args == ["plugin", "import", "gemini"]
        assert kwargs["home_dir"] == isolated
        return {"imported": True}

    def fake_sync(home_dir, *, db=None):
        sync_calls.append((home_dir, db))
        return sync_result

    monkeypatch.setattr(ph, "_cli_json", fake_cli_json)
    monkeypatch.setattr(ph, "sync_agy_accounts", fake_sync)
    app = FastAPI()
    register_hub_extension_routes(
        app, db=db, get_allowed_workspaces=lambda: [], home_dir=isolated,
    )
    with TestClient(app, raise_server_exceptions=False) as test_client:
        response = test_client.post(
            "/api/plugins/import", json={"source": "gemini", "sync_accounts": True},
        )
    assert response.status_code == 200, response.text
    assert sync_calls == [(isolated, db)]
    assert response.json()["sync"] == sync_result


def test_seven_plugin_routes_integration(client):
    client, workspace, cleared = client
    assert client.get("/api/plugins", params={"engine": "all", "workspace": "allowed"}).status_code == 200
    source = workspace / "source"
    plugin_dir = make_plugin(source, "route-plugin", components=True)
    invalid_parent = client.post("/api/plugins/install", json={"target": str(source)})
    assert invalid_parent.status_code == 400
    installed = client.post("/api/plugins/install", json={"target": str(plugin_dir), "workspace": "allowed"})
    assert installed.status_code == 200, installed.text
    toggled = client.post("/api/plugins/toggle", json={"engine": "agy", "plugin_id": "route-plugin", "enabled": False})
    assert toggled.status_code == 200, toggled.text
    imported = client.post("/api/plugins/import", json={"source": "claude"})
    assert imported.status_code == 200, imported.text
    assert "sync" not in imported.json()
    validated = client.post("/api/plugins/validate", json={"target": "route-plugin", "strict": True})
    assert validated.status_code == 200 and validated.json()["ok"] is True
    synced = client.post("/api/plugins/sync-accounts", json={})
    assert synced.status_code == 200, synced.text
    uninstalled = client.post("/api/plugins/uninstall", json={"engine": "agy", "plugin_id": "route-plugin", "sync_accounts": True})
    assert uninstalled.status_code == 200, uninstalled.text
    assert len(cleared) == 5  # toggle/install/import/uninstall/sync 均清理斜杠缓存


def test_routes_workspace_and_builtin_guards(client, isolated):
    client, workspace, _ = client
    denied = client.get("/api/plugins", params={"workspace": str(workspace.parent / "outside")})
    assert denied.status_code == 400
    builtin = make_plugin(isolated / ".gemini/antigravity-cli/builtin/plugins", "route-builtin")
    assert client.get("/api/plugins", params={"workspace": "allowed"}).status_code == 200
    rejected = client.post("/api/plugins/uninstall", json={"target": "route-builtin"})
    assert rejected.status_code == 400 and "内置插件无法卸载" in rejected.text
    assert builtin.is_dir()
    injection = client.post("/api/plugins/install", json={"target": "x;id"})
    assert injection.status_code == 400
    assert client.post("/api/plugins/toggle", json={}).status_code == 400
    traversal = client.get("/api/plugins", params={"workspace": "allowed/../outside"})
    assert traversal.status_code == 400
