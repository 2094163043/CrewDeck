"""hub_extensions_routes 的 API 集成测试：覆盖五大类路由的读写与错误处理。"""

from __future__ import annotations

import base64
import gzip

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

from modules.db import HubDatabase
from modules.hub_extensions_routes import register_hub_extension_routes


@pytest.fixture()
def client(tmp_path):
    """构造独立的 FastAPI 应用与临时数据库 / 工作区 / HOME 目录。"""
    workspace = tmp_path / "ws"
    workspace.mkdir()
    (workspace / "note.txt").write_text("你好，世界", encoding="utf-8")
    (workspace / "page.html").write_text("<h1>标题</h1>", encoding="utf-8")
    # 本地空白图片夹具用于验证原图响应头，不依赖外部资源。
    (workspace / "blank.png").write_bytes(base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk"
        "+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    ))
    blank_svg = b'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>'
    for name in ("blank.svg", "BLANK.SVG"):
        (workspace / name).write_bytes(blank_svg)
    for name in ("blank.svgz", "BLANK.SVGZ"):
        (workspace / name).write_bytes(gzip.compress(blank_svg))

    tmp_home = tmp_path / "home"
    tmp_home.mkdir()
    tmp_root = tmp_path / "root"
    tmp_root.mkdir()

    app = FastAPI()
    register_hub_extension_routes(
        app,
        db=HubDatabase(tmp_path / "hub.db"),
        get_allowed_workspaces=lambda: [{"id": "w", "path": str(workspace)}],
        home_dir=tmp_home,
        app_root=tmp_root,
        preview_cache_dir=tmp_path / "cache",
    )
    with TestClient(app, raise_server_exceptions=False) as c:
        yield c


# ---------- MCP 服务器 ----------
class TestMcpServers:
    def test_list_empty(self, client):
        resp = client.get("/api/mcp/servers")
        assert resp.status_code == 200
        data = resp.json()
        assert data["servers"] == []
        assert "claude" in data["targets"]

    def test_upsert_and_delete(self, client):
        resp = client.post("/api/mcp/servers", json={
            "id": "srv1", "name": "示例", "transport": "stdio", "command": "python3",
        })
        assert resp.status_code == 200
        assert client.get("/api/mcp/servers").json()["servers"][0]["id"] == "srv1"
        assert client.delete("/api/mcp/servers/srv1").json()["ok"] is True

    def test_upsert_invalid_id_returns_400(self, client):
        resp = client.post("/api/mcp/servers", json={"id": "非法 id!", "name": "x"})
        assert resp.status_code == 400

    def test_delete_missing_returns_404(self, client):
        assert client.delete("/api/mcp/servers/nope").status_code == 404

    def test_no_plaintext_secret_leak(self, client):
        client.post("/api/mcp/servers", json={
            "id": "srv2", "name": "密钥", "transport": "http",
            "url": "http://127.0.0.1:9", "headers": {"Authorization": "sk-secret-123"},
        })
        assert "sk-secret-123" not in client.get("/api/mcp/servers").text


# ---------- 技能 ----------
class TestSkills:
    def test_save_list_get_delete(self, client):
        resp = client.post("/api/skills/custom", json={
            "slug": "my-skill", "name": "我的技能", "description": "说明", "body": "正文",
        })
        assert resp.status_code == 200
        skills = client.get("/api/skills").json()["skills"]
        assert any(s.get("slug") == "my-skill" for s in skills)
        detail = client.get("/api/skills/my-skill")
        assert detail.status_code == 200
        assert client.delete("/api/skills/custom/my-skill").json()["ok"] is True

    def test_save_invalid_slug_returns_400(self, client):
        resp = client.post("/api/skills/custom", json={"slug": "Bad Slug!", "name": "x"})
        assert resp.status_code == 400

    def test_get_missing_returns_404(self, client):
        assert client.get("/api/skills/not-exist").status_code == 404

    def test_unregistered_workspace_rejected_before_scan(self, client, tmp_path, monkeypatch):
        """未登记工作区必须在进入扫描函数前被拒绝。"""
        from unittest.mock import Mock
        from modules import mcp_skills_hub as msh

        other = tmp_path / "other"
        other.mkdir()
        list_scan = Mock(side_effect=AssertionError("未授权工作区不应进入列表扫描"))
        detail_scan = Mock(side_effect=AssertionError("未授权工作区不应进入详情扫描"))
        monkeypatch.setattr(msh, "list_skills", list_scan)
        monkeypatch.setattr(msh, "get_skill_detail", detail_scan)

        responses = [
            client.get("/api/skills", params={"workspace_dir": str(other)}),
            client.get("/api/skills/demo", params={"workspace_dir": str(other)}),
        ]
        assert all(resp.status_code == 400 for resp in responses)
        assert all("允许列表" in resp.json()["detail"] for resp in responses)
        list_scan.assert_not_called()
        detail_scan.assert_not_called()

    @pytest.mark.parametrize("workspace_kind", ["id", "path", "empty"])
    def test_list_and_detail_workspace_authorization(
        self, client, tmp_path, monkeypatch, workspace_kind,
    ):
        """登记 id、登记真实路径和空值分别保持授权与默认行为。"""
        from unittest.mock import Mock
        from modules import mcp_skills_hub as msh

        workspace_path = tmp_path / "ws"
        workspace_value = {
            "id": "w",
            "path": str(workspace_path),
            "empty": "",
        }[workspace_kind]
        expected = None if workspace_kind == "empty" else str(workspace_path)
        list_scan = Mock(return_value=[])
        detail_scan = Mock(return_value={"slug": "demo"})
        monkeypatch.setattr(msh, "list_skills", list_scan)
        monkeypatch.setattr(msh, "get_skill_detail", detail_scan)

        listed = client.get("/api/skills", params={"workspace_dir": workspace_value})
        detail = client.get("/api/skills/demo", params={"workspace_dir": workspace_value})
        assert listed.status_code == 200
        assert detail.status_code == 200
        assert list_scan.call_args.kwargs["workspace_dir"] == expected
        assert detail_scan.call_args.kwargs["workspace_dir"] == expected

    def test_delete_missing_returns_404(self, client):
        assert client.delete("/api/skills/custom/not-exist").status_code == 404


# ---------- 助手与会话协作 ----------
class TestAssistantsAndCowork:
    def test_upsert_list_delete(self, client):
        resp = client.post("/api/assistants", json={"id": "helper", "name": "助手甲"})
        assert resp.status_code == 200
        assistants = client.get("/api/assistants").json()["assistants"]
        assert any(a.get("id") == "helper" for a in assistants)
        assert client.delete("/api/assistants/helper").json()["ok"] is True

    def test_upsert_invalid_returns_400(self, client):
        assert client.post("/api/assistants", json={"id": "", "name": ""}).status_code == 400

    def test_delete_missing_returns_404(self, client):
        assert client.delete("/api/assistants/nope").status_code == 404

    def test_cowork_roundtrip(self, client):
        assert client.get("/api/threads/t1/cowork").status_code == 200
        resp = client.put("/api/threads/t1/cowork", json={
            "enabled_skills": ["my-skill"], "assistant_id": "helper",
        })
        assert resp.status_code == 200
        state = client.get("/api/threads/t1/cowork").json()
        assert "my-skill" in state.get("enabled_skills", [])


# ---------- 工作区预览 ----------
class TestPreview:
    def test_tree_and_stat(self, client):
        tree = client.get("/api/preview/tree", params={"workspace": "w"})
        assert tree.status_code == 200
        stat = client.get("/api/preview/stat", params={"workspace": "w", "path": "note.txt"})
        assert stat.status_code == 200

    def test_read_and_save(self, client):
        resp = client.get("/api/preview/file", params={"workspace": "w", "path": "note.txt"})
        assert resp.status_code == 200
        assert "你好" in resp.text
        save = client.put("/api/preview/file", json={
            "workspace": "w", "path": "note.txt", "content": "新内容",
        })
        assert save.status_code == 200

    def test_read_missing_returns_404(self, client):
        resp = client.get("/api/preview/file", params={"workspace": "w", "path": "none.txt"})
        assert resp.status_code == 404

    def test_path_traversal_rejected(self, client):
        resp = client.get("/api/preview/file", params={"workspace": "w", "path": "../x"})
        assert resp.status_code in (400, 403, 404)

    def test_raw_html_has_sandbox_headers(self, client):
        resp = client.get("/api/preview/raw", params={"workspace": "w", "path": "page.html"})
        assert resp.status_code == 200
        assert resp.headers["Content-Security-Policy"] == "sandbox allow-scripts"
        assert resp.headers["X-Content-Type-Options"] == "nosniff"

        downloaded = client.get(
            "/api/preview/raw",
            params={"workspace": "w", "path": "page.html", "download": True},
        )
        assert downloaded.status_code == 200
        assert downloaded.headers["Content-Security-Policy"] == "sandbox allow-scripts"
        assert downloaded.headers["Content-Disposition"].startswith("attachment;")

    @pytest.mark.parametrize("name", ["blank.svg", "BLANK.SVG", "blank.svgz", "BLANK.SVGZ"])
    @pytest.mark.parametrize("download", [False, True])
    def test_raw_svg_has_strict_sandbox_headers(self, client, tmp_path, name, download):
        """大小写与 svgz 变体都必须使用严格 SVG 沙箱并保留下载头。"""
        resp = client.get(
            "/api/preview/raw",
            params={"workspace": "w", "path": name, "download": download},
        )
        assert resp.status_code == 200
        assert resp.headers["Content-Security-Policy"] == "sandbox; default-src 'none'"
        assert resp.headers["X-Content-Type-Options"] == "nosniff"
        assert resp.headers["Content-Type"].startswith("image/svg+xml")
        assert resp.content == (tmp_path / "ws" / name).read_bytes()
        if download:
            assert resp.headers["Content-Disposition"].startswith("attachment;")
        else:
            assert "Content-Disposition" not in resp.headers

    def test_raw_svg_with_width_stays_sandboxed_original(self, client, tmp_path, monkeypatch):
        """SVG 即使携带宽度参数也返回原图，不能误进位图缩略图分支。"""
        from unittest.mock import Mock
        from modules import local_media as lm

        thumbnail = Mock(side_effect=AssertionError("SVG 原图不应进入位图缩略图"))
        monkeypatch.setattr(lm, "maybe_make_thumbnail", thumbnail)
        resp = client.get(
            "/api/preview/raw",
            params={"workspace": "w", "path": "blank.svg", "w": 64},
        )
        assert resp.status_code == 200
        assert resp.headers["Content-Security-Policy"] == "sandbox; default-src 'none'"
        assert resp.content == (tmp_path / "ws" / "blank.svg").read_bytes()
        thumbnail.assert_not_called()

    def test_raw_bitmap_and_thumbnail_keep_safe_behavior(self, client, tmp_path, monkeypatch):
        """安全位图原图与 WebP 缩略图分支保持原有响应语义。"""
        from unittest.mock import Mock
        from modules import local_media as lm

        original = client.get("/api/preview/raw", params={"workspace": "w", "path": "blank.png"})
        assert original.status_code == 200
        assert original.headers["Content-Type"].startswith("image/png")
        assert original.headers["X-Content-Type-Options"] == "nosniff"
        assert "Content-Security-Policy" not in original.headers
        assert original.content == (tmp_path / "ws" / "blank.png").read_bytes()

        thumb_path = tmp_path / "thumb.webp"
        thumb_path.write_bytes(b"blank-webp")
        thumbnail = Mock(return_value=(
            thumb_path, "image/webp", {"X-TailAI-Image-Mode": "thumb"},
        ))
        monkeypatch.setattr(lm, "maybe_make_thumbnail", thumbnail)
        resized = client.get(
            "/api/preview/raw",
            params={"workspace": "w", "path": "blank.png", "w": 64, "download": True},
        )
        assert resized.status_code == 200
        assert resized.headers["Content-Type"].startswith("image/webp")
        assert resized.headers["Content-Security-Policy"] == "sandbox; default-src 'none'"
        assert resized.headers["X-Content-Type-Options"] == "nosniff"
        assert resized.headers["X-TailAI-Image-Mode"] == "thumb"
        assert resized.headers["Content-Disposition"].startswith("attachment;")
        assert resized.content == b"blank-webp"
        thumbnail.assert_called_once()

    def test_office_tools_status(self, client):
        assert client.get("/api/preview/tools").status_code == 200

    def test_git_history_on_missing_file(self, client):
        resp = client.get("/api/preview/git-history", params={"workspace": "w", "path": "none.txt"})
        assert resp.status_code in (200, 400, 404)


# ---------- CLI 发现与内置 Agent ----------
class TestCliDiscovery:
    def test_scan(self, client):
        resp = client.get("/api/cli-discovery")
        assert resp.status_code == 200
        # 后端无论前端版本如何都返回 ACP 摘要与融合条目。
        registry = resp.json()["acp_registry"]
        assert registry["extension_count"] == 36
        assert registry["using_snapshot"] is True
        assert registry["host_arch"]
        assert len(resp.json()["items"]) == 50

    def test_sync_registry_success_and_failure(self, client, monkeypatch):
        from unittest.mock import Mock
        from modules import cli_discovery as cd

        scan = Mock(return_value={"items": [], "acp_registry": {"extension_count": 36}})
        sync = Mock(return_value={"ok": True, "synced_at": 123.0, "total_registry": 47,
                                  "extension_count": 36})
        monkeypatch.setattr(cd, "scan_discovered_clis", scan)
        monkeypatch.setattr(cd, "sync_acp_registry", sync)
        # 无正文也可同步；独立应用没有出口路由，因此安全使用默认网络配置。
        resp = client.post("/api/cli-discovery/sync-registry")
        assert resp.status_code == 200, resp.text
        assert resp.json()["scan"]["acp_registry"]["extension_count"] == 36
        assert sync.call_args.kwargs == {"proxy_url": None}
        scan.assert_called_once()
        with_json = client.post("/api/cli-discovery/sync-registry", json={"exit_id": "oracle_sg"})
        assert with_json.status_code == 200, with_json.text
        assert with_json.json()["ok"] is True
        assert scan.call_count == 2
        sync.side_effect = RuntimeError("ACP 官方目录同步失败，已保留原有缓存")
        failed = client.post("/api/cli-discovery/sync-registry", json={"exit_id": "oracle_sg"})
        assert failed.status_code == 502
        assert "保留原有缓存" in failed.json()["detail"]
        assert scan.call_count == 2

    def test_register_and_delete_custom(self, client):
        resp = client.post("/api/cli-discovery/custom", json={
            "id": "my-cli", "binary": "python3", "protocol": "headless",
        })
        assert resp.status_code == 200
        assert client.delete("/api/cli-discovery/custom/my-cli").json()["ok"] is True

    def test_register_bad_binary_returns_400(self, client):
        resp = client.post("/api/cli-discovery/custom", json={
            "id": "bad-cli", "binary": "definitely-not-exists-xyz",
        })
        assert resp.status_code == 400

    def test_delete_missing_returns_404(self, client):
        assert client.delete("/api/cli-discovery/custom/nope").status_code == 404

    def test_toggle_unknown_cli_returns_400(self, client):
        resp = client.post("/api/cli-discovery/toggle", json={
            "cli_id": "ghost-cli", "enabled": True,
        })
        assert resp.status_code in (400, 404)

    def test_builtin_agent_configure_masks_key(self, client):
        resp = client.post("/api/builtin-agent", json={
            "preset_id": "openai", "api_key": "sk-should-hide-456",
        })
        assert resp.status_code == 200
        assert "sk-should-hide-456" not in resp.text
        status = client.get("/api/builtin-agent")
        assert status.status_code == 200
        assert "sk-should-hide-456" not in status.text

    def test_builtin_agent_bad_preset_returns_400(self, client):
        resp = client.post("/api/builtin-agent", json={"preset_id": "nope"})
        assert resp.status_code == 400


# ---------- 定时任务与子代理面板 ----------
class TestCronAndBoard:
    def test_presets(self, client):
        resp = client.get("/api/cron/presets")
        assert resp.status_code == 200
        assert len(resp.json()["presets"]) > 0

    def test_preview_cron(self, client):
        resp = client.post("/api/cron/preview", json={
            "schedule_kind": "cron", "cron_expr": "0 9 * * *",
        })
        assert resp.status_code == 200

    def test_preview_invalid_returns_400(self, client):
        resp = client.post("/api/cron/preview", json={
            "schedule_kind": "cron", "cron_expr": "不是表达式",
        })
        assert resp.status_code == 400

    def test_parse_natural(self, client):
        resp = client.post("/api/cron/parse-natural", json={"text": "每天早上9点"})
        assert resp.status_code == 200

    def test_subagent_board(self, client):
        resp = client.get("/api/threads/t1/subagent-board")
        assert resp.status_code == 200
