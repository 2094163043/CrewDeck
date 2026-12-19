"""modules/mcp_skills_hub.py 单元测试。

全部用例只操作 tmp_path 假 HOME 与临时 HubDatabase，不触碰真实 home 目录。
"""

from __future__ import annotations

import json
import stat
import tomllib
from pathlib import Path

import pytest

from modules import mcp_skills_hub as hub
from modules.db import HubDatabase


@pytest.fixture()
def db(tmp_path):
    database = HubDatabase(tmp_path / "hub.db")
    yield database
    database.close()


@pytest.fixture()
def home(tmp_path):
    path = tmp_path / "home"
    path.mkdir()
    return path


def _write_skill(md_path: Path, name: str, description: str, body: str, tags=()) -> None:
    md_path.parent.mkdir(parents=True, exist_ok=True)
    tag_text = ", ".join(tags)
    md_path.write_text(
        f"---\nname: {name}\ndescription: {description}\ntags: [{tag_text}]\n---\n\n{body}\n",
        encoding="utf-8",
    )


# ---------------------------------------------------------------------------
# 一、MCP CRUD 与脱敏
# ---------------------------------------------------------------------------

def test_mcp_crud_masking_and_masked_update(db):
    stdio = hub.upsert_mcp_server(db, {
        "id": "fs-tools", "name": "文件工具", "transport": "stdio",
        "command": "npx", "args": ["-y", "@demo/fs"],
        "env": {"API_TOKEN": "supersecret1234", "PLAIN": "v1"},
    })
    assert stdio["env"]["API_TOKEN"] == "***1234"
    assert stdio["env"]["PLAIN"] == "v1"

    sse = hub.upsert_mcp_server(db, {
        "id": "remote_sse", "name": "远端 SSE", "transport": "sse",
        "url": "https://example.com/sse",
        "headers": {"Authorization": "Bearer abcdefgh", "X-Source": "demo"},
    })
    assert sse["headers"]["Authorization"] == "***efgh"
    assert sse["headers"]["X-Source"] == "demo"

    http = hub.upsert_mcp_server(db, {
        "id": "remote_http", "name": "远端 HTTP", "transport": "http",
        "url": "https://example.com/mcp", "targets": ["claude", "gemini"],
    })
    assert http["transport"] == "http"
    assert http["targets"] == ["claude", "gemini"]

    listed = {item["id"]: item for item in hub.list_mcp_servers(db)}
    assert listed["fs-tools"]["env"]["API_TOKEN"] == "***1234"
    assert len(listed) == 3

    hub.upsert_mcp_server(db, {"id": "fs-tools", "env": {"API_TOKEN": "***1234", "NEW_TOKEN": "***9999"}})
    raw = {item["id"]: item for item in hub.list_mcp_servers(db, include_secrets=True)}
    assert raw["fs-tools"]["env"]["API_TOKEN"] == "supersecret1234"
    assert "NEW_TOKEN" not in raw["fs-tools"]["env"]
    assert raw["fs-tools"]["name"] == "文件工具"

    assert hub.mask_secret_map({"nested": {"DB_PASS": "abcdefgh"}}) == {"nested": {"DB_PASS": "***efgh"}}
    assert hub.mask_secret_map("not-a-dict") == {}


@pytest.mark.parametrize("payload", [
    {"id": "bad id", "name": "x", "command": "x"},
    {"id": "", "name": "x", "command": "x"},
    {"id": "no-cmd", "name": "x", "transport": "stdio"},
    {"id": "bad-url", "name": "x", "transport": "http", "url": "ftp://example.com"},
    {"id": "bad-target", "name": "x", "command": "x", "targets": ["vim"]},
    {"id": "bad-enabled", "name": "x", "command": "x", "enabled": "yes"},
])
def test_mcp_upsert_rejects_invalid_payload(db, payload):
    with pytest.raises(ValueError):
        hub.upsert_mcp_server(db, payload)


def test_mcp_delete(db):
    hub.upsert_mcp_server(db, {"id": "gone", "name": "待删", "command": "npx"})
    assert hub.delete_mcp_server(db, "gone") is True
    assert hub.delete_mcp_server(db, "gone") is False
    assert hub.list_mcp_servers(db) == []


# ---------------------------------------------------------------------------
# 二、本地探测与导入
# ---------------------------------------------------------------------------

def test_list_mcp_targets_reports_install_and_config_state(tmp_path, home, monkeypatch):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for cli in ("claude", "codex", "gemini"):
        binary = bin_dir / cli
        binary.write_text("#!/bin/sh\n", encoding="utf-8")
        binary.chmod(0o755)
    monkeypatch.setenv("PATH", str(bin_dir))
    monkeypatch.setattr(hub, "ENGINE_SPECS", {
        "claude": {"binary": str(bin_dir / "claude")},
        "codex": {"binary": str(bin_dir / "codex")},
    })
    (home / ".claude.json").write_text("{}", encoding="utf-8")
    (home / ".gemini").mkdir()
    (home / ".gemini" / "settings.json").write_text("{}", encoding="utf-8")
    (home / ".kimi-code").mkdir()
    (home / ".kimi-code" / "mcp.json").write_text("{}", encoding="utf-8")

    targets = hub.list_mcp_targets(home)

    assert [item["id"] for item in targets] == list(hub.MCP_TARGETS)
    assert targets == [
        {"id": "agy", "label": "AGY", "config_path": str(home / ".gemini/config/mcp_config.json"), "installed": False, "config_exists": False},
        {"id": "codex", "label": "Codex", "config_path": str(home / ".codex/config.toml"), "installed": True, "config_exists": False},
        {"id": "droid", "label": "Droid", "config_path": str(home / ".factory/mcp.json"), "installed": False, "config_exists": False},
        {"id": "pi", "label": "Pi", "config_path": str(home / ".pi/agent/mcp.json"), "installed": False, "config_exists": False},
        {"id": "claude", "label": "Claude Code", "config_path": str(home / ".claude.json"), "installed": True, "config_exists": True},
        {"id": "gemini", "label": "Gemini CLI", "config_path": str(home / ".gemini/settings.json"), "installed": True, "config_exists": True},
        {"id": "kimi", "label": "Kimi Code", "config_path": str(home / ".kimi-code/mcp.json"), "installed": False, "config_exists": True},
        {"id": "workbuddy", "label": "WorkBuddy", "config_path": str(home / ".workbuddy/mcp.json"), "installed": False, "config_exists": False},
    ]
    assert "list_mcp_targets" in hub.__all__
    assert "MCP_TARGET_LABELS" in hub.__all__


def test_list_mcp_targets_defaults_to_home_dir(home, monkeypatch):
    monkeypatch.setattr(hub, "HOME_DIR", home)
    monkeypatch.setattr(hub, "ENGINE_SPECS", {})
    monkeypatch.setattr(hub.shutil, "which", lambda binary: None)

    targets = hub.list_mcp_targets()

    assert len(targets) == len(hub.MCP_TARGETS)
    assert all(not item["installed"] and not item["config_exists"] for item in targets)
    assert targets[0]["config_path"] == str(home / ".gemini/config/mcp_config.json")


def test_detect_local_and_import_dedupe(home, db):
    (home / ".claude.json").write_text(json.dumps({
        "userID": "local-user",
        "projects": {"/tmp/proj": {"allowedTools": []}},
        "mcpServers": {
            "fs": {"command": "npx", "args": ["-y", "@demo/fs"]},
            "web": {
                "type": "sse", "url": "https://example.com/sse",
                "headers": {"Authorization": "Bearer abcdefgh", "X-Source": "demo"},
            },
            "broken": {"type": "sse"},
        },
    }, ensure_ascii=False), encoding="utf-8")
    (home / ".codex").mkdir()
    (home / ".codex" / "config.toml").write_text(
        '[model_providers.demo]\nname = "Demo"\nbase_url = "https://api.example.com/v1"\n\n'
        '[mcp_servers.demo]\ncommand = "uvx"\nargs = ["demo-mcp"]\n',
        encoding="utf-8",
    )

    detected = hub.detect_local_mcp_servers(home)
    assert [item["id"] for item in detected["claude"]] == ["fs", "web"]
    assert detected["claude"][1]["headers"]["Authorization"] == "***efgh"
    assert detected["claude"][1]["headers"]["X-Source"] == "demo"
    assert detected["claude"][1]["transport"] == "sse"
    assert detected["codex"][0]["command"] == "uvx"
    assert detected["codex"][0]["targets"] == ["codex"]
    assert detected["kimi"] == [] and detected["workbuddy"] == []

    first = hub.import_detected_mcp(db, home)
    assert first == {"imported": 3, "skipped": 0, "total": 3}
    second = hub.import_detected_mcp(db, home)
    assert second == {"imported": 0, "skipped": 3, "total": 3}
    stored = {item["id"]: item for item in hub.list_mcp_servers(db, include_secrets=True)}
    assert stored["fs"]["targets"] == ["claude"]
    assert stored["demo"]["targets"] == ["codex"]


# ---------------------------------------------------------------------------
# 三、安全同步
# ---------------------------------------------------------------------------


def test_detect_additional_cli_configs_and_import_unknown_targets(tmp_path, home, db):
    configs = {
        ".gemini/settings.json": ("gemini", "gemini-settings"),
        ".gemini/config/mcp_config.json": ("agy", "agy-config"),
        ".gemini/antigravity-cli/mcp_config.json": ("agy", "agy-legacy-main"),
        ".engine-accounts/agy/account-a/.gemini/config/mcp_config.json": ("agy", "agy-account-config"),
        ".engine-accounts/agy/account-a/.gemini/antigravity-cli/mcp_config.json": ("agy", "agy-account-legacy"),
        ".gemini/config/plugins/demo/mcp_config.json": ("agy", "plugin-mcp"),
        ".codebuddy/mcp.json": ("workbuddy", "codebuddy-mcp"),
        ".codebuddy/settings.json": ("workbuddy", "codebuddy-settings"),
        ".factory/mcp.json": ("droid", "droid-mcp"),
        ".factory/settings.json": ("droid", "droid-settings"),
        ".pi/agent/mcp.json": ("pi", "pi-mcp"),
        ".pi/agent/settings.json": ("pi", "pi-settings"),
    }
    for relative, (_cli, server_id) in configs.items():
        path = home / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({
            "unrelatedSecret": "不应读取",
            "mcpServers": {server_id: {
                "command": "npx", "args": [server_id],
                "env": {"API_TOKEN": "secret-value-1234"},
                "oauth": {"access_token": "oauth-secret"},
            }},
        }), encoding="utf-8")

    detected = hub.detect_local_mcp_servers(home)
    assert list(detected) == list(hub.MCP_TARGETS)
    for relative, (cli, server_id) in configs.items():
        item = next(item for item in detected[cli] if item["id"] == server_id)
        assert item["env"]["API_TOKEN"] == "***1234"
        assert "oauth" not in item and "unrelatedSecret" not in item
        assert item["source_path"] == relative
    serialised = json.dumps(detected)
    assert "secret-value" not in serialised and "oauth-secret" not in serialised

    result = hub.import_detected_mcp(db, home)
    assert result == {"imported": len(configs), "skipped": 0, "total": len(configs)}
    stored = {item["id"]: item for item in hub.list_mcp_servers(db, include_secrets=True)}
    assert stored["droid-mcp"]["targets"] == ["droid"]
    assert stored["pi-settings"]["targets"] == ["pi"]
    assert stored["agy-config"]["targets"] == ["agy"]
    assert stored["gemini-settings"]["targets"] == ["gemini"]
    assert stored["codebuddy-mcp"]["targets"] == ["workbuddy"]
    assert hub.detect_local_mcp_servers(home)["gemini"][0]["targets"] == ["gemini"]


def test_detect_kimi_mcp_prefers_new_path_and_falls_back_to_legacy(home):
    legacy = home / ".kimi" / "mcp.json"
    current = home / ".kimi-code" / "mcp.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(json.dumps({"mcpServers": {"legacy": {"command": "legacy-cmd"}}}), encoding="utf-8")

    detected = hub.detect_local_mcp_servers(home)["kimi"]
    assert [item["id"] for item in detected] == ["legacy"]
    assert detected[0]["source_path"] == ".kimi/mcp.json"
    target = next(item for item in hub.list_mcp_targets(home) if item["id"] == "kimi")
    assert target["config_path"] == str(current) and target["config_exists"] is True

    current.parent.mkdir(parents=True)
    current.write_text(json.dumps({"mcpServers": {"current": {"command": "current-cmd"}}}), encoding="utf-8")
    detected = hub.detect_local_mcp_servers(home)["kimi"]
    assert [item["id"] for item in detected] == ["current"]
    assert detected[0]["source_path"] == ".kimi-code/mcp.json"


def test_detect_empty_keeps_only_original_targets(home):
    assert hub.detect_local_mcp_servers(home) == {target: [] for target in hub.MCP_TARGETS}


def test_toggle_mcp_server_and_dry_run(tmp_path, home, db):
    executable = tmp_path / "fake-mcp"
    executable.write_text("#!/bin/sh\n", encoding="utf-8")
    executable.chmod(0o700)
    created = hub.upsert_mcp_server(db, {
        "id": "toggle", "name": "切换", "command": str(executable),
        "env": {"TOKEN": "abcdefgh"},
    })
    toggled = hub.toggle_mcp_server(db, "toggle")
    assert toggled["enabled"] is False
    assert toggled["env"]["TOKEN"] == "***efgh"
    assert hub.toggle_mcp_server(db, "toggle")["enabled"] is True
    assert hub.toggle_mcp_server(db, "missing") is None
    assert "toggle_mcp_server" in hub.__all__ and "dry_run_mcp_server" in hub.__all__

    before = hub.list_mcp_servers(db, include_secrets=True)
    preview = hub.dry_run_mcp_server({
        "id": "preview", "name": "预览", "command": str(executable),
    })
    assert preview == {"ok": True, "error": None, "command_found": True}
    assert hub.dry_run_mcp_server({
        "id": "preview", "name": "预览", "command": str(tmp_path / "absent"),
    })["command_found"] is False
    not_executable = tmp_path / "plain-file"
    not_executable.write_text("文本", encoding="utf-8")
    assert hub.dry_run_mcp_server({"id": "plain-file", "name": "预览", "command": str(not_executable)})["command_found"] is False
    assert hub.dry_run_mcp_server({
        "id": "remote-preview", "name": "预览", "transport": "http", "url": "https://example.com/mcp",
    }) == {"ok": True, "error": None, "command_found": None}
    assert hub.dry_run_mcp_server({"id": "remote-preview", "name": "预览", "transport": "sse", "url": "ftp://example.com"})["ok"] is False
    assert hub.dry_run_mcp_server({"id": "remote-preview", "name": "预览", "transport": "sse", "url": "http://"})["ok"] is False
    assert hub.dry_run_mcp_server({"name": "预览", "command": ""})["ok"] is False
    assert hub.dry_run_mcp_server({"name": "缺少 ID", "command": str(executable)}) == {
        "ok": False, "error": "id 只能包含字母、数字、下划线和短横线，长度 1~48", "command_found": None,
    }
    assert hub.dry_run_mcp_server({"id": "bad id", "name": "预览", "command": "x"})["ok"] is False
    assert hub.list_mcp_servers(db, include_secrets=True) == before
    assert created["enabled"] is True


def test_sync_dry_run_then_apply_preserves_fields(tmp_path, home, db):
    app_root = tmp_path / "app"
    app_root.mkdir()
    (home / ".claude.json").write_text(json.dumps({
        "theme": "dark",
        "mcpServers": {"legacy": {"command": "old-cli"}},
    }), encoding="utf-8")
    (home / ".codex").mkdir()
    (home / ".codex" / "config.toml").write_text(
        '[model_providers.demo]\nname = "Demo"\n\n[mcp_servers.legacy]\ncommand = "old-cli"\n',
        encoding="utf-8",
    )
    (home / ".gemini").mkdir()
    (home / ".gemini" / "settings.json").write_text('{"theme": "light"}', encoding="utf-8")

    hub.upsert_mcp_server(db, {
        "id": "fs-tools", "name": "文件", "transport": "stdio",
        "command": "npx", "args": ["-y", "pkg"], "env": {"PLAIN": "v1"},
    })
    hub.upsert_mcp_server(db, {
        "id": "remote_http", "name": "远端", "transport": "http",
        "url": "https://example.com/mcp",
    })

    before_claude = (home / ".claude.json").read_text(encoding="utf-8")
    dry = hub.sync_mcp_to_clis(db, home_dir=home, app_root=app_root, dry_run=True)
    assert dry["dry_run"] is True
    assert all(r["ok"] and r["backup_path"] is None for r in dry["results"])
    assert (home / ".claude.json").read_text(encoding="utf-8") == before_claude
    assert not (home / ".kimi-code" / "mcp.json").exists()
    assert not (app_root / "backups").exists()

    done = hub.sync_mcp_to_clis(db, home_dir=home, app_root=app_root, dry_run=False)
    assert done["dry_run"] is False
    assert {r["target"] for r in done["results"]} == set(hub.MCP_TARGETS)
    assert all(r["ok"] for r in done["results"])
    for result in done["results"]:
        if result["target"] in ("claude", "codex", "gemini"):
            assert result["backup_path"] and Path(result["backup_path"]).is_file()

    claude = json.loads((home / ".claude.json").read_text(encoding="utf-8"))
    assert claude["theme"] == "dark"
    assert claude["mcpServers"]["legacy"] == {"command": "old-cli"}
    assert claude["mcpServers"]["fs-tools"]["command"] == "npx"
    assert claude["mcpServers"]["remote_http"]["type"] == "http"

    codex_cfg = tomllib.loads((home / ".codex" / "config.toml").read_text(encoding="utf-8"))
    assert codex_cfg["model_providers"]["demo"]["name"] == "Demo"
    assert codex_cfg["mcp_servers"]["legacy"]["command"] == "old-cli"
    assert codex_cfg["mcp_servers"]["fs-tools"]["args"] == ["-y", "pkg"]

    gemini = json.loads((home / ".gemini" / "settings.json").read_text(encoding="utf-8"))
    assert gemini["theme"] == "light"
    assert gemini["mcpServers"]["remote_http"]["httpUrl"] == "https://example.com/mcp"
    agy = json.loads((home / ".gemini/config/mcp_config.json").read_text(encoding="utf-8"))
    assert agy["mcpServers"]["fs-tools"]["args"] == ["-y", "pkg"]
    assert agy["mcpServers"]["remote_http"]["type"] == "http"
    droid = json.loads((home / ".factory/mcp.json").read_text(encoding="utf-8"))
    assert droid["mcpServers"]["fs-tools"]["command"] == "npx"
    pi = json.loads((home / ".pi/agent/mcp.json").read_text(encoding="utf-8"))
    assert pi["mcpServers"]["remote_http"]["type"] == "http"
    assert json.loads((home / ".kimi-code" / "mcp.json").read_text(encoding="utf-8"))["mcpServers"]["fs-tools"]["command"] == "npx"
    assert not (home / ".kimi" / "mcp.json").exists()
    assert json.loads((home / ".workbuddy" / "mcp.json").read_text(encoding="utf-8"))["mcpServers"]["remote_http"]["type"] == "http"

    backups = list((app_root / "backups" / "mcp-sync").iterdir())
    assert len(backups) == 3

    with pytest.raises(ValueError):
        hub.sync_mcp_to_clis(db, targets=["vim"], home_dir=home, app_root=app_root)


# ---------------------------------------------------------------------------
# 四、三层 Skills
# ---------------------------------------------------------------------------

def test_three_layer_skills_save_and_delete(tmp_path, home):
    app_root = tmp_path / "app"
    _write_skill(app_root / "skills" / "builtin" / "alpha" / "SKILL.md",
                 "内置 Alpha", "内置技能", "## 用法\n\n这是内置技能的第一段说明。", ["base"])
    _write_skill(home / ".agents" / "skills" / "my-custom" / "SKILL.md",
                 "自定义", "自定义技能", "自定义技能正文摘要。")
    workspace = tmp_path / "ws"
    _write_skill(workspace / ".agents" / "skills" / "ws-one" / "SKILL.md", "WS One", "工作区一", "工作区一摘要。")
    _write_skill(workspace / ".claude" / "skills" / "ws-two" / "SKILL.md", "WS Two", "工作区二", "工作区二摘要。")

    by_slug = {item["slug"]: item for item in hub.list_skills(workspace, home, app_root)}
    assert set(by_slug) == {"alpha", "my-custom", "ws-one", "ws-two"}
    assert by_slug["alpha"]["layer"] == "builtin" and by_slug["alpha"]["readonly"] is True
    assert by_slug["my-custom"]["layer"] == "custom" and by_slug["my-custom"]["readonly"] is False
    assert by_slug["ws-one"]["layer"] == "workspace" and by_slug["ws-two"]["layer"] == "workspace"
    assert by_slug["alpha"]["tags"] == ["base"]
    assert by_slug["alpha"]["summary"] == "这是内置技能的第一段说明。"
    assert hub.get_skill_detail("ws-one", workspace_dir=workspace, home_dir=home, app_root=app_root)["body"].strip() == "工作区一摘要。"

    saved = hub.save_custom_skill("new-skill", "新技能", "新建技能描述", "## 步骤\n\n先读文档。", home_dir=home)
    md_path = Path(saved["path"])
    assert md_path.is_file()
    assert 'name: "新技能"' in md_path.read_text(encoding="utf-8")
    assert set(saved["links"]) == set(hub.SKILL_SYNC_TARGETS)
    assert len(saved["links"]["agy"]["paths"]) == 2
    link = home / ".claude" / "skills" / "new-skill"
    assert link.is_symlink() and link.resolve() == md_path.parent.resolve()
    assert "new-skill" in {item["slug"] for item in hub.list_skills(None, home, app_root)}

    with pytest.raises(ValueError):
        hub.save_custom_skill("Bad Slug!", "非法", "", "", home_dir=home)

    assert hub.delete_custom_skill("new-skill", home, app_root) is True
    assert not md_path.parent.exists()
    trash = list((app_root / "backups" / "skills-trash").iterdir())
    assert len(trash) == 1 and trash[0].name.startswith("new-skill-")
    assert not link.exists() and not link.is_symlink()
    assert hub.delete_custom_skill("new-skill", home, app_root) is False


def test_workspace_skill_symlink_escapes_are_ignored(tmp_path, home):
    app_root = tmp_path / "app"
    workspace = tmp_path / "ws"
    outside = tmp_path / "outside"
    _write_skill(app_root / "skills/builtin/alpha/SKILL.md", "内置", "内置", "内置正文。")
    _write_skill(home / ".agents/skills/custom-one/SKILL.md", "自定义", "自定义", "自定义正文。")
    legal_dir = workspace / ".agents/skills/legal"
    _write_skill(legal_dir / "SKILL.md", "合法", "工作区", "合法工作区正文。")
    _write_skill(outside / "skill/SKILL.md", "越界目录", "不应读取", "outside-directory-marker")
    _write_skill(outside / "outside.md", "越界文件", "不应读取", "outside-file-marker")
    (outside / "meta.json").write_text(
        json.dumps({"source": "outside-metadata-marker"}), encoding="utf-8",
    )

    # 工作区下层目录、技能目录和 SKILL.md 的软链都不能读出工作区边界。
    lower = outside / "lower"
    _write_skill(lower / "skills/lower-link/SKILL.md", "下层越界", "不应读取", "outside-lower-marker")
    (workspace / ".claude").symlink_to(lower, target_is_directory=True)
    codex_skills = workspace / ".codex/skills"
    codex_skills.mkdir(parents=True)
    (codex_skills / "dir-link").symlink_to(outside / "skill", target_is_directory=True)
    gemini_skill = workspace / ".gemini/skills/file-link"
    gemini_skill.mkdir(parents=True)
    (gemini_skill / "SKILL.md").symlink_to(outside / "outside.md")

    # 可选元数据被拒绝时不影响合法技能，但绝不返回外部元数据。
    meta_skill = workspace / ".agents/skills/meta-link"
    _write_skill(meta_skill / "SKILL.md", "元数据软链", "工作区", "元数据技能正文。")
    (meta_skill / ".tailai-skill.json").symlink_to(outside / "meta.json")
    (legal_dir / "outside.txt").symlink_to(outside / "outside.md")
    (legal_dir / "outside-dir").symlink_to(outside / "skill", target_is_directory=True)

    # 断链与互环必须按单项拒绝处理，不能拖垮整个列表。
    (workspace / ".agents/skills/broken").symlink_to(outside / "missing", target_is_directory=True)
    (workspace / ".agents/skills/cycle-a").symlink_to("cycle-b", target_is_directory=True)
    (workspace / ".agents/skills/cycle-b").symlink_to("cycle-a", target_is_directory=True)

    items = hub.list_skills(workspace, home, app_root)
    by_slug = {item["slug"]: item for item in items}
    assert {"alpha", "custom-one", "legal", "meta-link"} <= set(by_slug)
    assert not {"lower-link", "dir-link", "file-link", "broken", "cycle-a", "cycle-b"} & set(by_slug)
    assert by_slug["meta-link"]["installed_from"] == {}
    assert "outside-" not in json.dumps(items, ensure_ascii=False)

    detail = hub.get_skill_detail("legal", layer="workspace", workspace_dir=workspace, home_dir=home, app_root=app_root)
    assert detail["body"].strip() == "合法工作区正文。"
    assert detail["files"] == ["SKILL.md"]
    assert hub.get_skill_detail("dir-link", layer="workspace", workspace_dir=workspace, home_dir=home, app_root=app_root) is None
    assert hub.get_skill_detail("file-link", layer="workspace", workspace_dir=workspace, home_dir=home, app_root=app_root) is None


def test_get_skill_detail_rechecks_skill_file_symlink(tmp_path, home, monkeypatch):
    app_root = tmp_path / "app"
    workspace = tmp_path / "ws"
    outside = tmp_path / "outside.md"
    _write_skill(workspace / ".agents/skills/swapped/SKILL.md", "临时替换", "工作区", "原正文。")
    _write_skill(outside, "外部", "不应读取", "outside-detail-marker")
    original_list_skills = hub.list_skills

    def swap_after_listing(*args, **kwargs):
        items = original_list_skills(*args, **kwargs)
        md_path = workspace / ".agents/skills/swapped/SKILL.md"
        md_path.unlink()
        md_path.symlink_to(outside)
        return items

    monkeypatch.setattr(hub, "list_skills", swap_after_listing)
    detail = hub.get_skill_detail(
        "swapped", layer="workspace", workspace_dir=workspace, home_dir=home, app_root=app_root,
    )
    assert detail is None
    assert "outside-detail-marker" not in json.dumps(detail, ensure_ascii=False)


def test_save_custom_skill_rejects_symlinks_before_read_or_write(tmp_path, home):
    outside = tmp_path / "outside"
    _write_skill(outside / "SKILL.md", "外部", "不应改写", "outside-save-marker")
    outside_meta = tmp_path / "outside-meta.json"
    outside_meta.write_text(json.dumps({"source": "outside-save-meta-marker"}), encoding="utf-8")
    custom_root = home / ".agents/skills"
    custom_root.mkdir(parents=True)

    # 技能目录软链：必须在读取既有正文前拒绝。
    (custom_root / "dir-link").symlink_to(outside, target_is_directory=True)
    with pytest.raises(ValueError):
        hub.save_custom_skill("dir-link", "新", "描述", "新正文。", home_dir=home, sync_cli_links=False)
    assert "outside-save-marker" in (outside / "SKILL.md").read_text(encoding="utf-8")

    # 正文软链：不能读取或改写外部目标。
    file_skill = custom_root / "file-link"
    file_skill.mkdir()
    (file_skill / "SKILL.md").symlink_to(outside / "SKILL.md")
    with pytest.raises(ValueError):
        hub.save_custom_skill("file-link", "新", "描述", "新正文。", home_dir=home, sync_cli_links=False)
    assert "outside-save-marker" in (outside / "SKILL.md").read_text(encoding="utf-8")

    # 元数据软链：写正文前就应拒绝，避免只完成一半更新。
    meta_skill = custom_root / "meta-link"
    _write_skill(meta_skill / "SKILL.md", "旧", "旧描述", "旧正文。")
    before = (meta_skill / "SKILL.md").read_text(encoding="utf-8")
    (meta_skill / ".tailai-skill.json").symlink_to(outside_meta)
    with pytest.raises(ValueError):
        hub.save_custom_skill(
            "meta-link", "新", "新描述", "新正文。", home_dir=home,
            sync_cli_links=False, meta={"version": "new"},
        )
    assert (meta_skill / "SKILL.md").read_text(encoding="utf-8") == before
    assert json.loads(outside_meta.read_text(encoding="utf-8")) == {"source": "outside-save-meta-marker"}


def test_safe_skill_access_keeps_cli_sync_links_compatible(tmp_path, home):
    app_root = tmp_path / "app"
    saved = hub.save_custom_skill("safe-link", "同步", "描述", "同步正文。", home_dir=home)
    source = Path(saved["path"]).parent
    item = next(item for item in hub.list_skills(home_dir=home, app_root=app_root) if item["slug"] == "safe-link")
    assert set(item["synced_targets"]) == set(hub.SKILL_SYNC_TARGETS)
    detail = hub.get_skill_detail("safe-link", layer="custom", home_dir=home, app_root=app_root)
    assert detail["body"].strip() == "同步正文。"
    for directories in hub._skill_target_dirs(home).values():
        for directory in directories:
            link = directory / "safe-link"
            assert link.is_symlink() and link.resolve() == source.resolve()


def test_save_custom_skill_file_modes_are_safe_and_existing_modes_unchanged(tmp_path, home):
    saved = hub.save_custom_skill(
        "mode-safe", "权限", "描述", "正文。", home_dir=home,
        sync_cli_links=False, meta={"version": "1"},
    )
    md_path = Path(saved["path"])
    meta_path = md_path.parent / ".tailai-skill.json"
    assert stat.S_IMODE(md_path.stat().st_mode) & 0o111 == 0
    assert stat.S_IMODE(meta_path.stat().st_mode) & 0o111 == 0

    # 显式创建模式不能覆盖既有文件权限。
    md_path.chmod(0o640)
    meta_path.chmod(0o640)
    hub.save_custom_skill(
        "mode-safe", "权限", "描述", "更新正文。", home_dir=home,
        sync_cli_links=False, meta={"version": "2"},
    )
    assert stat.S_IMODE(md_path.stat().st_mode) == 0o640
    assert stat.S_IMODE(meta_path.stat().st_mode) == 0o640


def test_list_skills_rejects_replaced_workspace_root_symlink(tmp_path, home):
    app_root = tmp_path / "app"
    workspace = tmp_path / "ws"
    outside = tmp_path / "outside"
    _write_skill(workspace / ".agents/skills/before/SKILL.md", "原先", "工作区", "原先正文。")
    _write_skill(outside / ".agents/skills/root-link/SKILL.md", "根软链", "不应读取", "outside-root-marker")
    assert "before" in {item["slug"] for item in hub.list_skills(workspace, home, app_root)}

    # 模拟授权后工作区根被替换：不得再次 resolve 成外部目录。
    workspace.rename(tmp_path / "ws-real")
    workspace.symlink_to(outside, target_is_directory=True)
    items = hub.list_skills(workspace, home, app_root)
    assert all(item["layer"] != "workspace" for item in items)
    assert "outside-root-marker" not in json.dumps(items, ensure_ascii=False)
    assert hub.get_skill_detail(
        "root-link", layer="workspace", workspace_dir=workspace, home_dir=home, app_root=app_root,
    ) is None


def test_list_skills_keeps_trusted_home_and_app_root_aliases(tmp_path, home):
    app_real = tmp_path / "app-real"
    _write_skill(app_real / "skills/builtin/alias-builtin/SKILL.md", "内置别名", "内置", "内置正文。")
    _write_skill(home / ".agents/skills/alias-custom/SKILL.md", "自定义别名", "自定义", "自定义正文。")
    home_alias = tmp_path / "home-alias"
    home_alias.symlink_to(home, target_is_directory=True)
    app_alias = tmp_path / "app-alias"
    app_alias.symlink_to(app_real, target_is_directory=True)

    by_slug = {item["slug"]: item for item in hub.list_skills(home_dir=home_alias, app_root=app_alias)}
    assert by_slug["alias-builtin"]["layer"] == "builtin"
    assert by_slug["alias-custom"]["layer"] == "custom"


# ---------------------------------------------------------------------------
# 五、本机 Skills 发现与去重
# ---------------------------------------------------------------------------


def test_local_skills_discovery_order_sources_and_detail(tmp_path, home, monkeypatch):
    app_root = tmp_path / "app"
    workspace = tmp_path / "ws"
    _write_skill(app_root / "skills/builtin/alpha/SKILL.md", "内置", "内置", "内置正文。")
    _write_skill(home / ".agents/skills/custom-one/SKILL.md", "自定义", "自定义", "自定义正文。")
    _write_skill(workspace / ".codex/skills/ws-codex/SKILL.md", "工作区", "工作区", "工作区正文。")
    _write_skill(workspace / ".gemini/skills/ws-gemini/SKILL.md", "工作区", "工作区", "工作区正文。")
    local_specs = {
        "codex-native": ".codex/skills/codex-native",
        "codex-system": ".codex/skills/.system/codex-system",
        "agy-config": ".gemini/config/skills/agy-config",
        "agy-native": ".gemini/antigravity-cli/skills/agy-native",
        "agy-builtin": ".gemini/antigravity-cli/builtin/skills/agy-builtin",
        "agy-shared": ".gemini/skills/agy-shared",
        "claude-native": ".claude/skills/claude-native",
        "droid-native": ".factory/skills/droid-native",
        "droid-tool": ".factory/tools/demo/skill-data/droid-tool",
        "pi-native": ".pi/agent/skills/pi-native",
        "kimi-native": ".kimi-code/skills/kimi-native",
        "kimi-legacy-native": ".kimi/skills/kimi-legacy-native",
        "workbuddy-native": ".workbuddy/skills/workbuddy-native",
        "codebuddy-native": ".codebuddy/skills/codebuddy-native",
        "kdocs-skill": ".local/share/kdocs-skill",
        "kdocs-child": ".local/share/kdocs-skill/skills/kdocs-child",
    }
    for slug, relative in local_specs.items():
        _write_skill(home / relative / "SKILL.md", slug, "本机技能", f"{slug} 正文。")
    # 新旧 Kimi 目录指向同一真实技能时只保留一条。
    (home / ".kimi/skills/legacy-alias").symlink_to(
        home / ".kimi-code/skills/kimi-native", target_is_directory=True,
    )

    # 同名缓存版本只保留首条；custom 的 CLI 软链按真实路径去重。
    _write_skill(home / ".gemini/skills/duplicate-cache/SKILL.md", "首条", "本机", "首条。")
    _write_skill(home / ".claude/skills/duplicate-cache/SKILL.md", "次条", "本机", "次条。")
    saved = hub.save_custom_skill("linked-custom", "软链技能", "自定义", "软链正文。", home_dir=home)

    def forbidden_extra_dirs():
        raise AssertionError("临时 HOME 不应读取受信任外部目录")

    from modules import slash_commands
    monkeypatch.setattr(slash_commands, "get_extra_skill_dirs", forbidden_extra_dirs)
    items = hub.list_skills(workspace, home, app_root)
    assert [item["layer"] for item in items] == [
        "builtin", "custom", "custom", "workspace", "workspace", *(["local"] * (len(local_specs) + 1)),
    ], [item["slug"] for item in items]
    by_slug = {item["slug"]: item for item in items}
    assert by_slug["linked-custom"]["layer"] == "custom"
    assert sum(item["slug"] == "linked-custom" for item in items) == 1
    assert by_slug["duplicate-cache"]["name"] == "首条"
    for slug in local_specs:
        assert by_slug[slug]["layer"] == "local"
        assert by_slug[slug]["id"] == slug
        assert by_slug[slug]["readonly"] is True
    assert by_slug["kdocs-skill"]["id"] == "kdocs-skill"
    assert by_slug["kdocs-skill"]["source"] == "kdocs"
    assert by_slug["codex-native"]["source"] == "Codex"
    assert by_slug["agy-native"]["source"] == "AGY"
    assert by_slug["claude-native"]["source"] == "Claude"
    assert by_slug["droid-native"]["source"] == "Droid"
    assert by_slug["pi-native"]["source"] == "Pi"
    assert by_slug["kimi-native"]["source"] == "Kimi"
    assert by_slug["kimi-legacy-native"]["source"] == "Kimi"
    assert "legacy-alias" not in by_slug
    assert by_slug["workbuddy-native"]["source"] == "WorkBuddy"
    assert by_slug["kdocs-child"]["source"] == "kdocs"
    assert by_slug["alpha"]["source"] == "内置"
    assert by_slug["custom-one"]["source"] == "自定义"
    assert by_slug["ws-codex"]["source"] == "工作区"
    detail = hub.get_skill_detail("agy-builtin", home_dir=home, app_root=app_root)
    assert detail["body"].strip() == "agy-builtin 正文。"
    assert detail["source"] == "AGY"
    assert Path(saved["path"]).is_file()


def test_trusted_extra_skill_dirs_only_for_real_home(tmp_path, home, monkeypatch):
    app_root = tmp_path / "app"
    from modules import slash_commands
    monkeypatch.setattr(hub, "HOME_DIR", home)
    _write_skill(home / ".local/share/trusted-skill/skills/trusted-two/SKILL.md", "外部", "外部", "外部正文。")
    monkeypatch.setattr(slash_commands, "get_extra_skill_dirs", lambda: {"trusted": ".local/share/trusted-skill"})
    by_slug = {item["slug"]: item for item in hub.list_skills(home_dir=home, app_root=app_root)}
    assert by_slug["trusted-two"]["source"] == "trusted"
    assert by_slug["trusted-two"]["readonly"] is True


# ---------------------------------------------------------------------------
# 六、助手与会话协作
# ---------------------------------------------------------------------------

def test_assistants_and_cowork_prefix(tmp_path, home, db):
    app_root = tmp_path / "app"
    _write_skill(app_root / "skills" / "builtin" / "alpha" / "SKILL.md", "内置 Alpha", "内置技能", "内部说明。")

    builtin = hub.list_assistants(db)
    assert len(builtin) == 6
    assert [item["id"] for item in builtin] == [
        "cowork", "coder", "reviewer", "office_docs", "data_excel", "academic",
    ]

    custom = hub.upsert_custom_assistant(db, {
        "id": "helper", "name": "小助手", "description": "帮忙整理",
        "default_skills": ["alpha"], "system_prompt": "保持简洁。",
    })
    assert custom["builtin"] is False and custom["default_skills"] == ["alpha"]
    assert len(hub.list_assistants(db)) == 7
    with pytest.raises(ValueError):
        hub.upsert_custom_assistant(db, {"id": "coder", "name": "覆盖内置"})

    state = hub.set_thread_cowork_state(
        db, "thread-1", enabled_skills=["alpha", "alpha", "beta"],
        disabled_skills=["beta"], assistant_id="helper",
    )
    assert state == {"enabled_skills": ["alpha", "beta"], "disabled_skills": ["beta"], "assistant_id": "helper"}
    assert hub.get_thread_cowork_state(db, "thread-1") == state

    prefix = hub.build_cowork_context_prefix(db, "thread-1", home_dir=home, app_root=app_root)
    assert "当前协作助手：小助手" in prefix
    assert "内置 Alpha（alpha）" in prefix
    assert "beta" not in prefix

    default_prefix = hub.build_cowork_context_prefix(db, "thread-2", home_dir=home, app_root=app_root)
    hub.set_thread_cowork_state(db, "thread-2", assistant_id="helper")
    assert "alpha" in hub.build_cowork_context_prefix(db, "thread-2", home_dir=home, app_root=app_root)
    assert default_prefix == ""

    truncated = hub.build_cowork_context_prefix(db, "thread-1", home_dir=home, app_root=app_root, max_chars=30)
    assert len(truncated) <= 30 and truncated.endswith("…")
    assert hub.build_cowork_context_prefix(db, "thread-1", home_dir=home, app_root=app_root, max_chars=0) == ""

    assert hub.delete_custom_assistant(db, "helper") is True
    assert hub.delete_custom_assistant(db, "helper") is False
    assert len(hub.list_assistants(db)) == 6


# ---------------------------------------------------------------------------
# 七、八目标 MCP 同步与安全探测
# ---------------------------------------------------------------------------


def test_sync_agy_writes_main_then_all_accounts_without_touching_other_files(tmp_path, home, db, monkeypatch):
    app_root = tmp_path / "app"
    main_path = home / ".gemini/config/mcp_config.json"
    main_path.parent.mkdir(parents=True)
    main_path.write_text(json.dumps({
        "theme": "main",
        "mcpServers": {"legacy": {"command": "old-cli"}},
    }), encoding="utf-8")
    account_paths = []
    protected_files = []
    for account in ("account-a", "account-b"):
        config_path = home / ".engine-accounts/agy" / account / ".gemini/config/mcp_config.json"
        config_path.parent.mkdir(parents=True)
        config_path.write_text(json.dumps({
            "accountFlag": account,
            "mcpServers": {"legacy": {"command": "old-cli"}},
        }), encoding="utf-8")
        account_paths.append(config_path)
        for relative in (".gemini/config/settings.json", ".gemini/config/keep.txt"):
            protected = home / ".engine-accounts/agy" / account / relative
            protected.parent.mkdir(parents=True, exist_ok=True)
            protected.write_text(f"保持不变-{account}-{relative}", encoding="utf-8")
            protected_files.append(protected)

    hub.upsert_mcp_server(db, {
        "id": "stdio-agy", "name": "本地", "transport": "stdio",
        "command": "npx", "args": ["-y", "demo"], "env": {"PLAIN": "v1"},
        "targets": ["agy"],
    })
    hub.upsert_mcp_server(db, {
        "id": "http-agy", "name": "远端", "transport": "http",
        "url": "https://example.com/mcp", "headers": {"X-Demo": "yes"},
        "env": {"PLAIN": "不写入 HTTP 条目"}, "targets": ["agy"],
    })

    calls = []
    original = hub._sync_json_target

    def recorded_sync(target, path, servers, app_root, dry_run, prune_ids=None):
        calls.append(str(path))
        return original(target, path, servers, app_root, dry_run, prune_ids)

    monkeypatch.setattr(hub, "_sync_json_target", recorded_sync)
    result = hub.sync_mcp_to_clis(db, targets=["agy"], home_dir=home, app_root=app_root)
    assert result["results"][0]["ok"] is True
    assert result["results"][0]["account_sync_count"] == 2
    assert result["results"][0]["synced_accounts"] == ["account-a", "account-b"]
    assert calls == [str(main_path), *(str(path) for path in account_paths)]

    for index, path in enumerate([main_path, *account_paths]):
        data = json.loads(path.read_text(encoding="utf-8"))
        assert data["mcpServers"]["legacy"] == {"command": "old-cli"}
        assert data["mcpServers"]["stdio-agy"] == {
            "command": "npx", "args": ["-y", "demo"], "env": {"PLAIN": "v1"},
        }
        assert data["mcpServers"]["http-agy"] == {
            "type": "http", "url": "https://example.com/mcp", "headers": {"X-Demo": "yes"},
        }
        if index == 0:
            assert data["theme"] == "main"
        else:
            assert data["accountFlag"] == account_paths[index - 1].parts[-4]
    assert [path.read_text(encoding="utf-8") for path in protected_files] == [
        f"保持不变-{path.parts[-4]}-{path.relative_to(home / '.engine-accounts/agy' / path.parts[-4]).as_posix()}"
        for path in protected_files
    ]
    backups = list((app_root / "backups/mcp-sync").glob("agy-*"))
    assert len(backups) == 3


def test_droid_and_pi_detection_import_and_standard_json_sync(tmp_path, home, db):
    app_root = tmp_path / "app"
    configs = {
        ".factory/mcp.json": "droid-mcp",
        ".factory/settings.json": "droid-settings",
        ".pi/agent/mcp.json": "pi-mcp",
        ".pi/agent/settings.json": "pi-settings",
        ".pi/agent/plugins/demo/mcp.json": "pi-plugin",
    }
    for relative, server_id in configs.items():
        path = home / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({
            "theme": relative,
            "mcpServers": {server_id: {"command": "npx", "args": [server_id]}},
        }), encoding="utf-8")
    settings_before = {relative: (home / relative).read_bytes() for relative in configs if relative.endswith("settings.json")}

    detected = hub.detect_local_mcp_servers(home)
    assert [item["id"] for item in detected["droid"]] == ["droid-mcp", "droid-settings"]
    assert [item["id"] for item in detected["pi"]] == ["pi-mcp", "pi-settings", "pi-plugin"]
    assert all(item["targets"] == ["droid"] for item in detected["droid"])
    assert all(item["targets"] == ["pi"] for item in detected["pi"])
    assert hub.import_detected_mcp(db, home) == {"imported": 5, "skipped": 0, "total": 5}

    # 加入未托管项，确认标准 JSON 合并不删除既有内容。
    for relative in (".factory/mcp.json", ".pi/agent/mcp.json"):
        path = home / relative
        data = json.loads(path.read_text(encoding="utf-8"))
        data["mcpServers"]["unmanaged"] = {"command": "keep-me"}
        path.write_text(json.dumps(data), encoding="utf-8")
    result = hub.sync_mcp_to_clis(db, targets=["droid", "pi"], home_dir=home, app_root=app_root)
    assert all(item["ok"] for item in result["results"])
    droid = json.loads((home / ".factory/mcp.json").read_text(encoding="utf-8"))
    pi = json.loads((home / ".pi/agent/mcp.json").read_text(encoding="utf-8"))
    assert droid["theme"] == ".factory/mcp.json"
    assert pi["theme"] == ".pi/agent/mcp.json"
    assert droid["mcpServers"]["unmanaged"] == {"command": "keep-me"}
    assert pi["mcpServers"]["unmanaged"] == {"command": "keep-me"}
    assert droid["mcpServers"]["droid-mcp"]["command"] == "npx"
    assert pi["mcpServers"]["pi-mcp"]["command"] == "npx"
    assert {relative: (home / relative).read_bytes() for relative in settings_before} == settings_before


def test_stdio_command_with_spaces_is_split_only_when_args_are_empty(tmp_path, db):
    split = hub.upsert_mcp_server(db, {
        "id": "split-command", "name": "拆分命令",
        "command": 'node "/tmp/demo script.js" --flag',
    })
    assert split["command"] == "node"
    assert split["args"] == ["/tmp/demo script.js", "--flag"]

    executable = tmp_path / "my script.sh"
    executable.write_text("#!/bin/sh\n", encoding="utf-8")
    executable.chmod(0o700)
    local_path = hub.upsert_mcp_server(db, {
        "id": "local-path", "name": "本地路径", "command": str(executable),
    })
    assert local_path["command"] == str(executable)
    assert local_path["args"] == []

    explicit_args = hub.upsert_mcp_server(db, {
        "id": "explicit-args", "name": "显式参数",
        "command": "node server.js", "args": ["--flag"],
    })
    assert explicit_args["command"] == "node server.js"
    assert explicit_args["args"] == ["--flag"]


def test_prune_disabled_removes_only_managed_ids_and_is_opt_in(tmp_path, home, db):
    app_root = tmp_path / "app"
    json_path = home / ".claude.json"
    json_path.write_text(json.dumps({"mcpServers": {
        server_id: {"command": "old"}
        for server_id in ("legacy", "active-claude", "disabled", "unselected", "active-codex")
    }}), encoding="utf-8")
    toml_path = home / ".codex/config.toml"
    toml_path.parent.mkdir(parents=True)
    toml_path.write_text(
        "[mcp_servers.legacy]\ncommand = \"old\"\n\n"
        + "\n\n".join(
            f'[mcp_servers.{server_id}]\ncommand = "old"'
            for server_id in ("active-claude", "disabled", "unselected", "active-codex")
        ) + "\n",
        encoding="utf-8",
    )
    hub.upsert_mcp_server(db, {"id": "active-claude", "name": "当前", "command": "npx", "targets": ["claude"]})
    hub.upsert_mcp_server(db, {"id": "active-codex", "name": "当前", "command": "npx", "targets": ["codex"]})
    hub.upsert_mcp_server(db, {"id": "disabled", "name": "停用", "command": "npx", "targets": ["claude"], "enabled": False})
    hub.upsert_mcp_server(db, {"id": "unselected", "name": "未勾选", "command": "npx", "targets": ["gemini"]})

    safe = hub.sync_mcp_to_clis(db, targets=["claude", "codex"], home_dir=home, app_root=app_root)
    assert all(item["pruned_ids"] == [] for item in safe["results"])
    assert set(json.loads(json_path.read_text(encoding="utf-8"))["mcpServers"]) == {
        "legacy", "active-claude", "disabled", "unselected", "active-codex",
    }
    assert set(tomllib.loads(toml_path.read_text(encoding="utf-8"))["mcp_servers"]) == {
        "legacy", "active-claude", "disabled", "unselected", "active-codex",
    }

    pruned = hub.sync_mcp_to_clis(
        db, targets=["claude", "codex"], home_dir=home, app_root=app_root, prune_disabled=True,
    )
    assert all(item["ok"] for item in pruned["results"])
    assert set(json.loads(json_path.read_text(encoding="utf-8"))["mcpServers"]) == {"legacy", "active-claude"}
    assert set(tomllib.loads(toml_path.read_text(encoding="utf-8"))["mcp_servers"]) == {"legacy", "active-codex"}


def test_dry_run_probe_is_opt_in_uses_four_seconds_and_never_follows_redirects(monkeypatch):
    payload = {"id": "remote", "name": "远端", "transport": "http", "url": "https://example.com/mcp"}
    assert hub.dry_run_mcp_server(payload) == {"ok": True, "error": None, "command_found": None}

    captured = {}

    class FakeResponse:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def getcode(self):
            return 200

    class FakeOpener:
        def open(self, request, timeout):
            captured["timeout"] = timeout
            captured["url"] = request.full_url
            return FakeResponse()

    monkeypatch.setattr(hub.socket, "getaddrinfo", lambda *args, **kwargs: [(2, 1, 6, "", ("93.184.216.34", 0))])
    monkeypatch.setattr(hub.urllib.request, "build_opener", lambda *handlers: FakeOpener())
    preview = hub.dry_run_mcp_server(payload, probe=True)
    assert preview == {"ok": True, "error": None, "command_found": None, "reachable": True, "detail": "HTTP 200"}
    assert captured == {"timeout": 4, "url": "https://example.com/mcp"}
    assert hub.dry_run_mcp_server({**payload, "probe": True})["reachable"] is True


@pytest.mark.parametrize("url", [
    "http://localhost/mcp",
    "http://127.0.0.1/mcp",
    "http://[::1]/mcp",
    "http://10.0.0.1/mcp",  # privacy-audit: ignore
    "http://169.254.169.254/mcp",
    "http://100.64.0.1/mcp",  # privacy-audit: ignore
])
def test_dry_run_probe_rejects_local_and_private_addresses(url, monkeypatch):
    def forbidden_opener(*args, **kwargs):
        raise AssertionError("不安全地址不应创建 HTTP 客户端")

    monkeypatch.setattr(hub.urllib.request, "build_opener", forbidden_opener)
    preview = hub.dry_run_mcp_server({
        "id": "blocked", "name": "阻断", "transport": "http", "url": url,
    }, probe=True)
    assert preview["ok"] is True
    assert preview["reachable"] is False
    assert "安全策略" in preview["detail"]


def test_dry_run_probe_rejects_private_dns_answer(monkeypatch):
    monkeypatch.setattr(hub.socket, "getaddrinfo", lambda *args, **kwargs: [(2, 1, 6, "", ("10.1.2.3", 0))])  # privacy-audit: ignore
    monkeypatch.setattr(hub.urllib.request, "build_opener", lambda *args: (_ for _ in ()).throw(AssertionError("不应发起请求")))
    preview = hub.dry_run_mcp_server({
        "id": "blocked-dns", "name": "阻断", "transport": "sse", "url": "https://example.com/sse",
    }, probe=True)
    assert preview["reachable"] is False
    assert "安全策略" in preview["detail"]


# ---------------------------------------------------------------------------
# 八、八目标 Skills 软链、元数据与编辑删除
# ---------------------------------------------------------------------------


def test_list_skill_targets_reports_eight_targets_and_account_dirs(tmp_path, home, monkeypatch):
    binary = tmp_path / "agy-bin"
    binary.write_text("#!/bin/sh\n", encoding="utf-8")
    binary.chmod(0o755)
    account = home / ".engine-accounts/agy/account-a"
    account.mkdir(parents=True)
    monkeypatch.setattr(hub, "ENGINE_SPECS", {"agy": {"binary": str(binary)}})
    monkeypatch.setattr(hub.shutil, "which", lambda candidate: str(candidate) if candidate == str(binary) else None)

    targets = hub.list_skill_targets(home)
    assert [item["id"] for item in targets] == list(hub.SKILL_SYNC_TARGETS)
    assert targets[0]["installed"] is True
    assert targets[0]["skill_dirs"] == [
        str(home / ".gemini/config/skills"),
        str(home / ".gemini/antigravity-cli/skills"),
        str(account / ".gemini/config/skills"),
    ]
    assert all(set(item) == {"id", "label", "installed", "skill_dirs"} for item in targets)
    assert {"SKILL_SYNC_TARGETS", "list_skill_targets", "sync_skill_links"} <= set(hub.__all__)


def test_sync_skill_links_all_targets_and_safe_selective_cleanup(tmp_path, home):
    saved = hub.save_custom_skill("linked", "软链", "描述", "正文。", home_dir=home, sync_cli_links=False)
    source = Path(saved["path"]).parent
    result = hub.sync_skill_links("linked", home_dir=home)
    assert set(result["links"]) == set(hub.SKILL_SYNC_TARGETS)
    for target, directories in hub._skill_target_dirs(home).items():
        for directory in directories:
            link = directory / "linked"
            assert link.is_symlink() and link.resolve() == source.resolve()

    # 未选中目标只清理指向本技能的软链，真实目录与其他软链必须保留。
    claude_link = home / ".claude/skills/linked"
    claude_link.unlink()
    claude_link.mkdir()
    sentinel = claude_link / "keep.txt"
    sentinel.write_text("保留", encoding="utf-8")
    other = tmp_path / "other-skill"
    other.mkdir()
    kimi_link = home / ".kimi-code/skills/linked"
    kimi_link.unlink()
    kimi_link.symlink_to(other, target_is_directory=True)

    selective = hub.sync_skill_links("linked", targets=["codex"], home_dir=home)
    assert set(selective["links"]) == {"codex"}
    assert (home / ".codex/skills/linked").resolve() == source.resolve()
    assert claude_link.is_dir() and not claude_link.is_symlink() and sentinel.read_text(encoding="utf-8") == "保留"
    assert kimi_link.is_symlink() and kimi_link.resolve() == other.resolve()
    assert len(selective["cleaned"]["agy"]) == 2
    assert not (home / ".gemini/config/skills/linked").is_symlink()
    assert not (home / ".factory/skills/linked").is_symlink()


def test_agy_multi_account_skill_links_and_target_cancellation(tmp_path, home):
    accounts = [home / ".engine-accounts/agy/account-a", home / ".engine-accounts/agy/account-b"]
    for account in accounts:
        account.mkdir(parents=True)
    hub.save_custom_skill("agy-skill", "AGY", "描述", "正文。", home_dir=home, sync_cli_links=False)
    source = home / ".agents/skills/agy-skill"

    hub.sync_skill_links("agy-skill", targets=["agy"], home_dir=home)
    agy_dirs = [home / ".gemini/config/skills", home / ".gemini/antigravity-cli/skills"]
    agy_dirs.extend(account / ".gemini/config/skills" for account in accounts)
    assert all((directory / "agy-skill").resolve() == source.resolve() for directory in agy_dirs)
    item = next(item for item in hub.list_skills(home_dir=home, app_root=tmp_path / "app") if item["slug"] == "agy-skill")
    assert item["synced_targets"] == ["agy"]
    assert item["file_count"] == 1

    hub.sync_skill_links("agy-skill", targets=["gemini"], home_dir=home)
    assert all(not (directory / "agy-skill").is_symlink() for directory in agy_dirs)
    assert (home / ".gemini/skills/agy-skill").resolve() == source.resolve()
    item = next(item for item in hub.list_skills(home_dir=home, app_root=tmp_path / "app") if item["slug"] == "agy-skill")
    assert item["synced_targets"] == ["gemini"]


def test_skill_metadata_file_count_and_detail_files_limit(tmp_path, home):
    app_root = tmp_path / "app"
    metadata = {
        "market": "demo-market", "repo": "demo/repo", "source_id": "source-1",
        "url": "https://example.com/skill", "version": "1.2.3", "installed_at": "2026-01-01T00:00:00Z",
    }
    hub.save_custom_skill("metadata-skill", "元数据", "描述", "正文。", home_dir=home, sync_cli_links=False)
    skill_dir = home / ".agents/skills/metadata-skill"
    (skill_dir / ".tailai-skill.json").write_text(json.dumps(metadata), encoding="utf-8")
    (skill_dir / "scripts").mkdir()
    (skill_dir / "scripts/run.py").write_text("print('ok')\n", encoding="utf-8")
    (skill_dir / ".hidden").mkdir()
    (skill_dir / ".hidden/secret.txt").write_text("不列出", encoding="utf-8")
    for index in range(105):
        (skill_dir / f"file-{index:03d}.txt").write_text(str(index), encoding="utf-8")

    item = next(item for item in hub.list_skills(home_dir=home, app_root=app_root) if item["slug"] == "metadata-skill")
    assert item["installed_from"] == metadata
    assert item["file_count"] == 109
    detail = hub.get_skill_detail("metadata-skill", layer="custom", home_dir=home, app_root=app_root)
    assert detail["installed_from"] == metadata
    assert detail["synced_targets"] == []
    assert len(detail["files"]) == 100
    assert "SKILL.md" in detail["files"]
    assert all(".tailai-skill.json" not in name and ".hidden" not in name for name in detail["files"])


def test_custom_skill_edit_update_and_delete_clean_all_targets(tmp_path, home):
    app_root = tmp_path / "app"
    saved = hub.save_custom_skill(
        "editable", "旧名称", "旧描述", "旧正文。", home_dir=home,
        tags=["one", "two"], sync_targets=["claude", "codex"],
        meta={"market": "demo", "version": "1"},
    )
    skill_dir = Path(saved["path"]).parent
    assert saved["tags"] == ["one", "two"]
    assert (home / ".claude/skills/editable").is_symlink()
    assert (home / ".codex/skills/editable").is_symlink()
    assert not (home / ".factory/skills/editable").exists()

    updated = hub.save_custom_skill(
        "editable", "新名称", "新描述", "新正文。", home_dir=home,
        tags=["three"], sync_targets=["pi"], meta={"version": "2"},
    )
    assert updated["name"] == "新名称" and updated["tags"] == ["three"]
    assert updated["installed_from"] == {"market": "demo", "version": "2"}
    assert not (home / ".claude/skills/editable").is_symlink()
    assert not (home / ".codex/skills/editable").is_symlink()
    assert (home / ".pi/agent/skills/editable").resolve() == skill_dir.resolve()
    detail = hub.get_skill_detail("editable", layer="custom", home_dir=home, app_root=app_root)
    assert detail["frontmatter"]["tags"] == ["three"]
    assert detail["body"].strip() == "新正文。"

    # 删除前补齐全目标软链，并放入一个必须保留的真实目录。
    account = home / ".engine-accounts/agy/account-a"
    account.mkdir(parents=True)
    hub.sync_skill_links("editable", home_dir=home)
    kimi_link = home / ".kimi-code/skills/editable"
    kimi_link.unlink()
    kimi_link.mkdir()
    sentinel = kimi_link / "keep.txt"
    sentinel.write_text("保留", encoding="utf-8")

    assert hub.delete_custom_skill("editable", home, app_root) is True
    assert not skill_dir.exists()
    assert len(list((app_root / "backups/skills-trash").iterdir())) == 1
    for directories in hub._skill_sync_dirs(home).values():
        for directory in directories:
            assert not (directory / "editable").is_symlink()
    assert kimi_link.is_dir() and sentinel.read_text(encoding="utf-8") == "保留"
