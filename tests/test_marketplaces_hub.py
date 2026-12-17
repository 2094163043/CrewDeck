"""市场模块的离线单元测试。

所有网络响应均由本地假对象或内存 ZIP 提供，并禁止测试进程执行真实 DNS 与 HTTP 请求。
"""

from __future__ import annotations

import io
import json
import stat
import urllib.parse
import zipfile
from pathlib import Path

import pytest

from modules import marketplaces_hub as market
from modules import mcp_skills_hub as hub
from modules.db import HubDatabase


class FakeResponse:
    """供 urllib 请求层使用的内存响应。"""

    def __init__(self, body: bytes, *, url: str = "https://example.com/resource", status: int = 200):
        self.body = body
        self.url = url
        self.status = status

    def read(self, size: int = -1) -> bytes:
        return self.body if size < 0 else self.body[:size]

    def getcode(self) -> int:
        return self.status

    def geturl(self) -> str:
        return self.url

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


@pytest.fixture(autouse=True)
def forbid_real_network(monkeypatch):
    """未显式模拟的请求或 DNS 解析立即失败。"""
    market.clear_market_cache()

    def forbidden_open(*args, **kwargs):
        raise AssertionError("测试不允许真实 HTTP 请求")

    def forbidden_dns(*args, **kwargs):
        raise AssertionError("测试不允许真实 DNS 解析")

    monkeypatch.setattr(market, "_open_request", forbidden_open)
    monkeypatch.setattr(market.socket, "getaddrinfo", forbidden_dns)
    yield
    market.clear_market_cache()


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


def mock_http(monkeypatch, handler):
    """把模块的限量读取函数替换为离线路由。"""
    calls: list[dict] = []

    def fake_request(url, *, max_bytes=market.JSON_MAX_BYTES, headers=None, timeout=20.0):
        calls.append({"url": url, "max_bytes": max_bytes, "headers": headers or {}, "timeout": timeout})
        result = handler(url)
        if isinstance(result, Exception):
            raise result
        if isinstance(result, (dict, list)):
            return json.dumps(result, ensure_ascii=False).encode("utf-8")
        if isinstance(result, str):
            return result.encode("utf-8")
        return result

    monkeypatch.setattr(market, "_request_bytes", fake_request)
    return calls


def zip_bytes(entries: dict[str, bytes | str]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path, content in entries.items():
            archive.writestr(path, content)
    return buffer.getvalue()


def skill_text(name: str = "PDF", description: str = "处理 PDF", body: str = "# 正文\n\n执行步骤。") -> str:
    return f"---\nname: {json.dumps(name, ensure_ascii=False)}\ndescription: {json.dumps(description, ensure_ascii=False)}\ntags: [文档, 测试]\n---\n\n{body}\n"


def github_tree(paths: list[str]) -> dict:
    return {"tree": [{"path": path, "type": "blob"} for path in paths]}


def public_dns(monkeypatch, address: str = "93.184.216.34"):
    """为需要真实解析分支的测试提供固定公网地址。"""
    monkeypatch.setattr(
        market.socket,
        "getaddrinfo",
        lambda host, port, **kwargs: [(market.socket.AF_INET, market.socket.SOCK_STREAM, 6, "", (address, port))],
    )


# ---------------------------------------------------------------------------
# 内置目录与 Skill 搜索
# ---------------------------------------------------------------------------


def test_curated_catalogs_are_complete_and_offline():
    assert len(market.CURATED_SKILLS) >= 14
    assert len(market.CURATED_MCP_SERVERS) >= 12
    skill_required = {"description", "tags", "source_repo", "skill_id", "subpath", "url"}
    mcp_required = {"id", "name", "description", "category", "transport", "command", "args", "url", "required_env", "required_headers", "homepage"}
    assert all(skill_required <= set(item) for item in market.CURATED_SKILLS)
    assert all(mcp_required <= set(item) for item in market.CURATED_MCP_SERVERS)
    assert {"pdf", "docx", "xlsx", "pptx", "frontend-design", "mcp-builder", "skill-creator", "webapp-testing"} <= {item["slug"] for item in market.CURATED_SKILLS}
    assert {"brainstorming", "systematic-debugging", "test-driven-development", "verification-before-completion", "find-skills"} <= {item["slug"] for item in market.CURATED_SKILLS}
    assert {"context7", "playwright", "filesystem", "fetch", "sequential-thinking", "memory", "github", "git", "sqlite", "postgres", "brave-search", "exa"} <= {item["id"] for item in market.CURATED_MCP_SERVERS}


def test_skills_sh_search_normalisation(monkeypatch, home):
    def handler(url):
        assert url.startswith("https://skills.sh/api/search?")
        assert urllib.parse.parse_qs(urllib.parse.urlsplit(url).query) == {"q": ["pdf"], "limit": ["24"]}
        return {"skills": [{"id": "anthropics/skills/pdf", "source": "anthropics/skills", "skillId": "pdf", "name": "pdf", "installs": 248435}]}

    mock_http(monkeypatch, handler)
    result = market.search_skill_market("pdf", source="skills_sh", home_dir=home)
    assert result["total"] == 1
    assert result["cached"] is False
    assert result["warnings"] == []
    assert result["sources"]["skills_sh"]["ok"] is True
    item = result["items"][0]
    assert item["repo"] == "anthropics/skills"
    assert item["owner"] == "anthropics"
    assert item["skill_id"] == "pdf"
    assert item["installs"] == 248435
    assert item["market"] == "skills_sh"
    assert {"id", "slug", "name", "description", "market", "source_label", "repo", "owner", "skill_id", "subpath", "installs", "downloads", "stars", "version", "tags", "url", "installed", "installed_slug"} <= set(item)


def test_skills_sh_short_query_uses_default_keyword(monkeypatch, home):
    calls = mock_http(monkeypatch, lambda url: {"skills": []})
    result = market.search_skill_market("x", source="skills_sh", home_dir=home)
    assert "q=skill" in calls[0]["url"]
    assert result["warnings"]
    assert result["items"] == []


def test_clawhub_popular_and_search_normalisation(monkeypatch, home):
    def handler(url):
        if "/api/v1/skills?" in url:
            assert "sort=downloads" in url
            return {"items": [{
                "ownerHandle": "pskoett",
                "slug": "self-improving-agent",
                "displayName": "自我提升",
                "summary": "持续改进工作流",
                "categories": ["效率"],
                "topics": ["agent"],
                "stats": {"downloads": 10, "installs": 20, "stars": 3},
                "latestVersion": {"version": "4.0.5"},
            }]}
        assert "/api/v1/search?" in url
        return {"results": [{
            "displayName": "PDF",
            "downloads": 99,
            "canonicalUrl": "/awspace/skills/pdf",
            "categories": ["文档"],
            "install": {"kind": "clawhub", "reference": "awspace/pdf"},
            "native": {"ownerHandle": "awspace", "skill": {"slug": "pdf", "summary": "PDF 技能"}},
        }]}

    mock_http(monkeypatch, handler)
    popular = market.search_skill_market("", source="clawhub", home_dir=home)
    assert popular["items"][0]["version"] == "4.0.5"
    assert popular["items"][0]["downloads"] == 10
    assert popular["items"][0]["installs"] == 20
    searched = market.search_skill_market("pdf", source="clawhub", home_dir=home)
    item = searched["items"][0]
    assert item["owner"] == "awspace"
    assert item["slug"] == "pdf"
    assert item["url"] == "https://clawhub.ai/awspace/skills/pdf"
    assert item["downloads"] == 99


def test_one_skill_source_failure_does_not_break_aggregation(monkeypatch, home):
    def handler(url):
        if "skills.sh" in url:
            raise TimeoutError("模拟超时")
        return {"items": [{"ownerHandle": "acme", "slug": "demo", "displayName": "Demo", "stats": {"downloads": 1}}]}

    mock_http(monkeypatch, handler)
    result = market.search_skill_market("", source="all", home_dir=home)
    assert result["items"]
    assert result["sources"]["skills_sh"]["ok"] is False
    assert result["source_status"]["clawhub"]["ok"] is True
    assert any("skills.sh" in warning for warning in result["warnings"])


def test_skill_search_cache_refresh_and_clear(monkeypatch, home):
    calls = mock_http(monkeypatch, lambda url: {"skills": []})
    first = market.search_skill_market("pdf", source="skills_sh", home_dir=home)
    second = market.search_skill_market("pdf", source="skills_sh", home_dir=home)
    refreshed = market.search_skill_market("pdf", source="skills_sh", refresh=True, home_dir=home)
    market.clear_market_cache()
    cleared = market.search_skill_market("pdf", source="skills_sh", home_dir=home)
    assert first["cached"] is False
    assert second["cached"] is True
    assert refreshed["cached"] is False
    assert cleared["cached"] is False
    assert len(calls) == 3


def test_installed_skill_detected_by_metadata_identity(monkeypatch, home):
    installed = home / ".agents" / "skills" / "my-pdf"
    installed.mkdir(parents=True)
    (installed / "SKILL.md").write_text(skill_text(), encoding="utf-8")
    (installed / ".tailai-skill.json").write_text(json.dumps({"repo": "anthropics/skills", "skill_id": "pdf"}), encoding="utf-8")
    mock_http(monkeypatch, lambda url: {"skills": [{"source": "anthropics/skills", "skillId": "pdf", "name": "pdf"}]})
    result = market.search_skill_market("pdf", source="skills_sh", home_dir=home)
    assert result["items"][0]["installed"] is True
    assert result["items"][0]["installed_slug"] == "my-pdf"


# ---------------------------------------------------------------------------
# GitHub 解析、扫描与预览
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("value,repo,branch,subpath,is_raw", [
    ("anthropics/skills", "anthropics/skills", "HEAD", "", False),
    ("anthropics/skills/skills/pdf", "anthropics/skills", "HEAD", "skills/pdf", False),
    ("https://github.com/anthropics/skills", "anthropics/skills", "HEAD", "", False),
    ("https://github.com/anthropics/skills/tree/main/skills/pdf", "anthropics/skills", "main", "skills/pdf", False),
    ("https://github.com/acme/skills/tree/feature/ui/skills/pdf", "acme/skills", "feature/ui", "skills/pdf", False),
    ("https://raw.githubusercontent.com/anthropics/skills/main/skills/pdf/SKILL.md", "anthropics/skills", "main", "skills/pdf/SKILL.md", True),
])
def test_parse_github_reference_forms(value, repo, branch, subpath, is_raw):
    parsed = market._parse_github_reference(value)
    assert parsed["repo"] == repo
    assert parsed["branch"] == branch
    assert parsed["subpath"] == subpath
    assert parsed["is_raw"] is is_raw


def test_inspect_github_repo_lists_multiple_skills(monkeypatch, home):
    raw = {
        "https://raw.githubusercontent.com/acme/skills/HEAD/skills/pdf/SKILL.md": skill_text("PDF", "PDF 说明"),
        "https://raw.githubusercontent.com/acme/skills/HEAD/skills/docx/SKILL.md": skill_text("DOCX", "Word 说明"),
    }

    def handler(url):
        if "api.github.com" in url:
            return github_tree(["skills/pdf/SKILL.md", "skills/pdf/helper.txt", "skills/docx/SKILL.md", "README.md"])
        return raw[url]

    mock_http(monkeypatch, handler)
    result = market.inspect_github_skill_repo("acme/skills", home_dir=home)
    assert result["total"] == 2
    assert [item["skill_id"] for item in result["items"]] == ["docx", "pdf"]
    assert result["items"][1]["description"] == "PDF 说明"
    assert result["items"][1]["subpath"] == "skills/pdf"
    assert result["cached"] is False


def test_inspect_github_repo_zip_fallback(monkeypatch, home):
    archive = zip_bytes({
        "skills-main/skills/pdf/SKILL.md": skill_text("PDF", "回退 PDF"),
        "skills-main/skills/docx/SKILL.md": skill_text("DOCX", "回退 Word"),
    })

    def handler(url):
        if "api.github.com" in url:
            raise TimeoutError("Tree API 不可用")
        assert "codeload.github.com/acme/skills/zip/HEAD" in url
        return archive

    mock_http(monkeypatch, handler)
    result = market.inspect_github_skill_repo("acme/skills", home_dir=home)
    assert result["total"] == 2
    assert result["warnings"]
    assert {item["description"] for item in result["items"]} == {"回退 PDF", "回退 Word"}


def test_preview_github_skill_reads_frontmatter_and_files(monkeypatch):
    raw = {
        "https://raw.githubusercontent.com/acme/skills/main/skills/pdf/SKILL.md": skill_text("PDF", "预览说明", "完整正文"),
        "https://raw.githubusercontent.com/acme/skills/main/skills/pdf/scripts/helper.py": "print('不会执行')\n",
    }

    def handler(url):
        if "api.github.com" in url:
            return github_tree(["skills/pdf/SKILL.md", "skills/pdf/scripts/helper.py"])
        return raw[url]

    mock_http(monkeypatch, handler)
    result = market.preview_market_skill({"market": "github", "repo": "acme/skills", "skill_id": "pdf", "subpath": "skills/pdf"})
    assert result["name"] == "PDF"
    assert result["description"] == "预览说明"
    assert result["frontmatter"]["tags"] == ["文档", "测试"]
    assert "完整正文" in result["content"]
    assert result["files"] == ["SKILL.md", "scripts/helper.py"]


def test_preview_clawhub_zip_is_memory_only(monkeypatch):
    archive = zip_bytes({"bundle/SKILL.md": skill_text("Claw", "ClawHub 预览"), "bundle/data.txt": "数据"})

    def handler(url):
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        assert query == {"slug": ["pdf"], "owner": ["awspace"]}
        return archive

    mock_http(monkeypatch, handler)
    result = market.preview_market_skill({"market": "clawhub", "owner": "awspace", "slug": "pdf", "skill_id": "pdf"})
    assert result["content"].startswith("---")
    assert result["files"] == ["SKILL.md", "data.txt"]


# ---------------------------------------------------------------------------
# Skill 安装与来源元数据
# ---------------------------------------------------------------------------


def test_install_github_skill_conflict_overwrite_and_metadata(monkeypatch, home):
    state = {"body": "第一版"}

    def handler(url):
        if "api.github.com" in url:
            return github_tree(["skills/pdf/SKILL.md", "skills/pdf/helper.txt"])
        if url.endswith("/SKILL.md"):
            return skill_text("PDF", "安装说明", state["body"])
        if url.endswith("/helper.txt"):
            return "辅助文件"
        raise AssertionError(url)

    calls = mock_http(monkeypatch, handler)
    payload = {"market": "github", "repo": "acme/skills", "skill_id": "pdf", "subpath": "skills/pdf", "slug": "custom-pdf", "sync_targets": ["claude"]}
    first = market.install_market_skill(payload, home_dir=home)
    target = home / ".agents" / "skills" / "custom-pdf"
    assert first["ok"] is True
    assert first["path"] == str(target)
    assert first["files"] == [".tailai-skill.json", "SKILL.md", "helper.txt"]
    assert first["links"]["claude"]["ok"] is True
    assert (target / "helper.txt").read_text(encoding="utf-8") == "辅助文件"
    metadata = json.loads((target / ".tailai-skill.json").read_text(encoding="utf-8"))
    assert metadata["market"] == "github"
    assert metadata["repo"] == "acme/skills"
    assert metadata["owner"] == "acme"
    assert metadata["skill_id"] == "pdf"
    assert metadata["subpath"] == "skills/pdf"
    assert metadata["installed_at"]

    call_count = len(calls)
    with pytest.raises(FileExistsError):
        market.install_market_skill(payload, home_dir=home)
    assert len(calls) == call_count

    state["body"] = "第二版"
    updated = market.install_market_skill({**payload, "overwrite": True}, home_dir=home)
    assert updated["ok"] is True
    assert "第二版" in (target / "SKILL.md").read_text(encoding="utf-8")


def test_install_clawhub_zip_uses_owner_and_upstream_slug(monkeypatch, home):
    archive = zip_bytes({"bundle/SKILL.md": skill_text("PDF", "ClawHub 安装"), "bundle/readme.txt": "说明"})

    def handler(url):
        assert url.startswith("https://clawhub.ai/api/v1/download?")
        assert urllib.parse.parse_qs(urllib.parse.urlsplit(url).query) == {"slug": ["pdf"], "owner": ["awspace"]}
        return archive

    mock_http(monkeypatch, handler)
    result = market.install_market_skill(
        {"market": "clawhub", "owner": "awspace", "slug": "custom-claw", "skill_id": "pdf", "sync_targets": []},
        home_dir=home,
    )
    assert result["slug"] == "custom-claw"
    assert (home / ".agents" / "skills" / "custom-claw" / "readme.txt").is_file()
    metadata = json.loads((home / ".agents" / "skills" / "custom-claw" / ".tailai-skill.json").read_text(encoding="utf-8"))
    assert metadata["owner"] == "awspace"
    assert metadata["skill_id"] == "pdf"


def test_install_direct_url_skill(monkeypatch, home):
    mock_http(monkeypatch, lambda url: skill_text("直接技能", "直接 URL"))
    result = market.install_market_skill(
        {"market": "direct_url", "url": "https://example.com/SKILL.md", "slug": "direct-skill", "sync_targets": []},
        home_dir=home,
    )
    assert result["ok"] is True
    assert (home / ".agents" / "skills" / "direct-skill" / "SKILL.md").is_file()


def test_install_uses_compatible_sync_skill_links_when_available(monkeypatch, home):
    calls = []

    def sync_skill_links(slug, skill_dir, home_dir, app_root, sync_targets=None):
        calls.append({"slug": slug, "path": str(skill_dir), "home": str(home_dir), "root": str(app_root), "targets": sync_targets})
        return {"claude": {"ok": True}}

    monkeypatch.setattr(hub, "sync_skill_links", sync_skill_links, raising=False)
    mock_http(monkeypatch, lambda url: skill_text())
    result = market.install_market_skill(
        {"market": "direct_url", "url": "https://example.com/SKILL.md", "slug": "sync-skill", "sync_targets": ["claude"]},
        home_dir=home,
    )
    assert result["links"] == {"claude": {"ok": True}}
    assert calls[0]["slug"] == "sync-skill"
    assert calls[0]["targets"] == ["claude"]


def test_install_rejects_invalid_slug_before_network(monkeypatch, home):
    mock_http(monkeypatch, lambda url: pytest.fail("非法 slug 不应触发网络"))
    with pytest.raises(ValueError):
        market.install_market_skill({"market": "direct_url", "url": "https://example.com/SKILL.md", "slug": "../escape"}, home_dir=home)


# ---------------------------------------------------------------------------
# ZIP 与 SSRF 安全边界
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("path", ["../escape.txt", "/absolute.txt", "folder/../../escape.txt", "folder\\escape.txt", "C:/escape.txt"])
def test_safe_extract_rejects_unsafe_paths(path):
    with pytest.raises(market.UnsafeArchiveError):
        market._safe_extract_zip(zip_bytes({path: "bad"}), "/tmp/never-created")


def test_safe_extract_rejects_symlink(tmp_path):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        info = zipfile.ZipInfo("link")
        info.create_system = 3
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(info, "/etc/passwd")
    with pytest.raises(market.UnsafeArchiveError):
        market._safe_extract_zip(buffer.getvalue(), tmp_path / "out")


def test_safe_extract_writes_regular_files(tmp_path):
    written = market._safe_extract_zip(zip_bytes({"skill/SKILL.md": "正文", "skill/data/a.txt": "数据"}), tmp_path / "out")
    assert written == ["skill/SKILL.md", "skill/data/a.txt"]
    assert (tmp_path / "out" / "skill" / "data" / "a.txt").read_text(encoding="utf-8") == "数据"


def test_zip_limits_are_enforced(monkeypatch, tmp_path):
    assert market.ZIP_DOWNLOAD_LIMIT == 25 * 1024 * 1024
    assert market.ZIP_MAX_FILES == 300
    assert market.ZIP_MAX_TOTAL_SIZE == 40 * 1024 * 1024
    monkeypatch.setattr(market, "ZIP_DOWNLOAD_LIMIT", 10)
    with pytest.raises(market.MarketplaceError):
        market._read_zip_bytes(b"x" * 11)
    monkeypatch.setattr(market, "ZIP_MAX_FILES", 2)
    with pytest.raises(market.MarketplaceError):
        market._safe_extract_zip(zip_bytes({"a": "1", "b": "2", "c": "3"}), tmp_path / "count")
    monkeypatch.setattr(market, "ZIP_MAX_TOTAL_SIZE", 5)
    with pytest.raises(market.MarketplaceError):
        market._safe_extract_zip(zip_bytes({"a": "123456"}), tmp_path / "size")


@pytest.mark.parametrize("url", [
    "http://example.com/file",
    "https://user:pass@example.com/file",
    "https://localhost/file",
    "https://foo.local/file",
    "https://127.0.0.1/file",
    "https://10.1.2.3/file",  # privacy-audit: ignore
    "https://172.16.0.1/file",  # privacy-audit: ignore
    "https://192.168.1.1/file",  # privacy-audit: ignore
    "https://169.254.169.254/latest/meta-data",
    "https://0.0.0.0/file",
    "https://224.0.0.1/file",
    "https://240.0.0.1/file",
    "https://[::1]/file",
    "https://[fc00::1]/file",
    "https://[fe80::1]/file",
    "https://[::ffff:127.0.0.1]/file",
])
def test_ssrf_url_validation_rejects_unsafe_targets(url):
    with pytest.raises(market.UnsafeURLValueError):
        market._validate_public_https_url(url)


def test_ssrf_url_validation_allows_public_literal():
    assert market._validate_public_https_url("https://93.184.216.34/resource") == "https://93.184.216.34/resource"


def test_ssrf_dns_resolution_rejects_private_answer(monkeypatch):
    monkeypatch.setattr(
        market.socket,
        "getaddrinfo",
        lambda host, port, **kwargs: [(market.socket.AF_INET, market.socket.SOCK_STREAM, 6, "", ("127.0.0.1", port))],
    )
    with pytest.raises(market.UnsafeURLValueError):
        market._validate_public_https_url("https://public-looking.example.com", resolve=True)


def test_request_bytes_enforces_read_limit(monkeypatch):
    public_dns(monkeypatch)
    monkeypatch.setattr(market, "_open_request", lambda request, timeout: FakeResponse(b"0123456789", url=request.full_url))
    with pytest.raises(market.MarketplaceError):
        market._request_bytes("https://example.com/large", max_bytes=5)


# ---------------------------------------------------------------------------
# MCP Registry 解析、搜索与安装
# ---------------------------------------------------------------------------


def test_mcp_registry_parses_all_package_and_remote_schemas(monkeypatch, db):
    response = {"servers": [
        {"server": {
            "name": "io.github.demo/npm-server",
            "description": "npm 服务",
            "version": "1.2.3",
            "packages": [{"registryType": "npm", "identifier": "@demo/server", "runtimeHint": "npx", "runtimeArguments": ["--verbose"], "packageArguments": ["--port", "1"], "environmentVariables": [{"name": "API_KEY", "description": "密钥", "isRequired": True}]}],
        }},
        {"server": {
            "name": "io.github.demo/pypi-server",
            "packages": [{"registryType": "pypi", "identifier": "demo-mcp", "runtimeHint": "uvx", "packageArguments": ["--mode", "read"]}],
        }},
        {"server": {
            "name": "io.github.demo/oci-server",
            "packages": [{"registryType": "oci", "identifier": "ghcr.io/demo/mcp:latest", "runtimeHint": "docker"}],
        }},
        {"server": {
            "name": "io.github.demo/http-server",
            "remotes": [{"type": "streamable-http", "url": "https://mcp.example.com/api", "headers": [{"name": "Authorization", "description": "令牌", "value": "placeholder"}]}],
        }},
        {"server": {
            "name": "io.github.demo/sse-server",
            "remotes": [{"type": "sse", "url": "https://mcp.example.com/sse"}],
        }},
    ]}
    calls = mock_http(monkeypatch, lambda url: response)
    result = market.search_mcp_market(db, "demo", source="registry")
    assert result["total"] == 5
    assert "search=demo" in calls[0]["url"]
    npm, pypi, oci, http, sse = result["items"]
    assert npm["transport"] == "stdio" and npm["command"] == "npx"
    assert npm["args"] == ["-y", "@demo/server", "--verbose", "--port", "1"]
    assert npm["required_env"] == [{"name": "API_KEY", "description": "密钥", "required": True}]
    assert pypi["command"] == "uvx" and pypi["args"][0] == "demo-mcp"
    assert oci["command"] == "docker" and oci["args"][:3] == ["run", "--rm", "-i"]
    assert http["transport"] == "http" and http["required_headers"] == ["Authorization"]
    assert http["headers"] == {"Authorization": ""}
    assert sse["transport"] == "sse"
    assert all(market._SKILL_SLUG_RE.fullmatch(item["id"].replace("-", "_")) or len(item["id"]) <= 48 for item in result["items"])


def test_mcp_search_marks_installed_and_caches(monkeypatch, db):
    hub.upsert_mcp_server(db, {"id": "io-github-demo-npm-server", "name": "已安装", "command": "npx"})
    response = {"servers": [{"server": {"name": "io.github.demo/npm-server", "description": "npm", "packages": [{"registryType": "npm", "identifier": "demo", "runtimeHint": "npx"}]}}]}
    calls = mock_http(monkeypatch, lambda url: response)
    first = market.search_mcp_market(db, source="registry")
    second = market.search_mcp_market(db, source="registry")
    assert first["items"][0]["installed"] is True
    assert first["items"][0]["installed_id"] == "io-github-demo-npm-server"
    assert first["cached"] is False and second["cached"] is True
    assert len(calls) == 1


def test_install_market_mcp_upserts_and_syncs(monkeypatch, db, home):
    sync_calls = []

    def sync_mcp_to_clis(database, targets=None, home_dir=None, app_root=None, dry_run=False):
        sync_calls.append({"targets": targets, "home": str(home_dir), "root": str(app_root)})
        return {"dry_run": False, "results": [{"target": "claude", "ok": True}]}

    monkeypatch.setattr(hub, "sync_mcp_to_clis", sync_mcp_to_clis)
    result = market.install_market_mcp(db, {
        "id": "demo-mcp",
        "name": "演示 MCP",
        "transport": "stdio",
        "command": "npx",
        "args": ["-y", "demo"],
        "required_env": [{"name": "API_KEY", "description": "密钥", "required": True}],
        "targets": ["claude"],
        "sync_now": True,
    }, home_dir=home)
    assert result["ok"] is True
    assert result["server"]["id"] == "demo-mcp"
    assert result["sync"]["results"][0]["ok"] is True
    stored = hub.list_mcp_servers(db, include_secrets=True)
    assert stored[0]["env"] == {"API_KEY": ""}
    assert sync_calls[0]["targets"] == ["claude"]


def test_install_market_mcp_rejects_unsafe_remote_url(db):
    with pytest.raises(market.UnsafeURLValueError):
        market.install_market_mcp(db, {"id": "bad-remote", "name": "危险", "transport": "http", "url": "https://127.0.0.1/mcp"})


def test_mcp_registry_failure_keeps_curated_results(monkeypatch, db):
    mock_http(monkeypatch, lambda url: TimeoutError("模拟限流"))
    result = market.search_mcp_market(db, source="all")
    assert result["items"]
    assert result["sources"]["registry"]["ok"] is False
    assert result["source_status"]["curated"]["ok"] is True
    assert any("MCP Registry" in warning for warning in result["warnings"])


def test_public_api_exports():
    expected = {
        "search_skill_market", "inspect_github_skill_repo", "preview_market_skill",
        "install_market_skill", "search_mcp_market", "install_market_mcp", "clear_market_cache",
    }
    assert expected <= set(market.__all__)
