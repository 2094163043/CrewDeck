"""统一 Skill 与 MCP 市场后端。

模块只访问公开 HTTPS 接口，不读取 OAuth 或密钥文件，也不会执行下载包中的任何脚本。
所有归档先经过路径、文件类型和大小校验，再以普通文件方式写入隔离目录。
"""

from __future__ import annotations

import copy
import hashlib
import inspect
import io
import ipaddress
import json
import os
import re
import shutil
import socket
import stat
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any

from modules.config import APP_ROOT, HOME_DIR

# 缓存与下载上限集中定义，避免不同市场使用不一致的安全尺度。
CACHE_TTL_SECONDS = 300
JSON_MAX_BYTES = 5 * 1024 * 1024
RAW_SKILL_MAX_BYTES = 2 * 1024 * 1024
ZIP_DOWNLOAD_LIMIT = 25 * 1024 * 1024
ZIP_MAX_FILES = 300
ZIP_MAX_TOTAL_SIZE = 40 * 1024 * 1024
SKILL_FILE_MAX_BYTES = 8 * 1024 * 1024
CLI_HOME_DIRS = (".claude", ".codex", ".gemini", ".kimi-code", ".kimi", ".workbuddy")

_SKILL_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
_GITHUB_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
_CACHE_LOCK = threading.RLock()
_MARKET_CACHE: dict[str, tuple[float, Any]] = {}


class MarketplaceError(RuntimeError):
    """市场请求、解析或安全校验失败。"""


class UnsafeURLValueError(ValueError):
    """URL 不符合公网 HTTPS 安全要求。"""


class UnsafeArchiveError(ValueError):
    """归档包含不允许的路径、文件类型或超限内容。"""


# ---------------------------------------------------------------------------
# 内置精选目录
# ---------------------------------------------------------------------------


def _curated_skill(
    slug: str,
    name: str,
    description: str,
    tags: list[str],
    source_repo: str,
    skill_id: str,
    subpath: str,
) -> dict[str, Any]:
    owner, repo = source_repo.split("/", 1)
    return {
        "id": f"curated:{slug}",
        "slug": slug,
        "name": name,
        "description": description,
        "tags": tags,
        "source_repo": source_repo,
        "repo": source_repo,
        "owner": owner,
        "skill_id": skill_id,
        "subpath": subpath,
        "url": f"https://github.com/{source_repo}/tree/main/{subpath}",
        "market": "curated",
        "source_label": "内置精选",
    }


CURATED_SKILLS: list[dict[str, Any]] = [
    _curated_skill("pdf", "PDF 文档处理", "读取、提取、合并和生成 PDF 文档，适合报告与办公自动化。", ["文档", "PDF", "办公"], "anthropics/skills", "pdf", "skills/pdf"),
    _curated_skill("docx", "Word 文档处理", "创建和编辑 Word 文档，支持样式、表格与模板化排版。", ["文档", "Word", "办公"], "anthropics/skills", "docx", "skills/docx"),
    _curated_skill("xlsx", "Excel 表格处理", "读取、分析和生成 Excel 工作簿，避免破坏既有公式与格式。", ["表格", "Excel", "数据分析"], "anthropics/skills", "xlsx", "skills/xlsx"),
    _curated_skill("pptx", "PowerPoint 演示文稿", "创建和修改演示文稿，统一版式、图表与视觉风格。", ["演示", "PowerPoint", "设计"], "anthropics/skills", "pptx", "skills/pptx"),
    _curated_skill("frontend-design", "前端界面设计", "为 Web 界面提供高质量视觉设计、响应式布局与交互细节建议。", ["前端", "设计", "UI"], "anthropics/skills", "frontend-design", "skills/frontend-design"),
    _curated_skill("mcp-builder", "MCP 服务构建", "指导构建可靠、可测试的 Model Context Protocol 服务器。", ["MCP", "后端", "开发"], "anthropics/skills", "mcp-builder", "skills/mcp-builder"),
    _curated_skill("skill-creator", "技能创作指南", "帮助作者设计结构清晰、可复用、易维护的 Agent Skill。", ["Skill", "创作", "Agent"], "anthropics/skills", "skill-creator", "skills/skill-creator"),
    _curated_skill("webapp-testing", "Web 应用测试", "使用 Playwright 等工具对 Web 应用执行可靠的端到端测试。", ["测试", "Web", "Playwright"], "anthropics/skills", "webapp-testing", "skills/webapp-testing"),
    _curated_skill("cloudflare-deploy", "Cloudflare 部署", "将 Web 应用安全部署到 Cloudflare Workers 与 Pages。", ["部署", "Cloudflare", "Web"], "openai/skills", "cloudflare-deploy", "skills/.curated/cloudflare-deploy"),
    _curated_skill("imagegen", "图像生成", "调用图像生成能力并整理提示词、输出与后续处理流程。", ["图像", "生成", "AI"], "openai/skills", "imagegen", "skills/.curated/imagegen"),
    _curated_skill("jupyter-notebook", "Jupyter 笔记本", "创建、检查和执行 Jupyter Notebook，并保持输出整洁可复现。", ["Notebook", "Python", "数据分析"], "openai/skills", "jupyter-notebook", "skills/.curated/jupyter-notebook"),
    _curated_skill("brainstorming", "系统化头脑风暴", "在动手前澄清目标、探索方案并形成可执行计划。", ["规划", "创意", "协作"], "obra/superpowers", "brainstorming", "skills/brainstorming"),
    _curated_skill("systematic-debugging", "系统化调试", "通过复现、假设和证据定位根因，避免盲目修改。", ["调试", "排障", "工程"], "obra/superpowers", "systematic-debugging", "skills/systematic-debugging"),
    _curated_skill("test-driven-development", "测试驱动开发", "以红绿重构循环实现行为清晰、可回归的代码。", ["测试", "TDD", "工程"], "obra/superpowers", "test-driven-development", "skills/test-driven-development"),
    _curated_skill("verification-before-completion", "完成前验证", "在宣告完成前运行验证并检查真实结果与边界条件。", ["验证", "质量", "工程"], "obra/superpowers", "verification-before-completion", "skills/verification-before-completion"),
    _curated_skill("find-skills", "技能发现", "根据任务需求搜索、比较并选择合适的 Agent Skill。", ["Skill", "搜索", "发现"], "vercel-labs/skills", "find-skills", "skills/find-skills"),
]


def _curated_mcp(
    server_id: str,
    name: str,
    description: str,
    category: str,
    transport: str,
    command: str,
    args: list[str],
    homepage: str,
    *,
    url: str = "",
    required_env: list[dict[str, Any]] | None = None,
    required_headers: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "id": server_id,
        "name": name,
        "description": description,
        "category": category,
        "market": "curated",
        "source_label": "内置精选",
        "transport": transport,
        "command": command,
        "args": args,
        "url": url,
        "required_env": required_env or [],
        "required_headers": required_headers or [],
        "homepage": homepage,
        "version": "",
    }


CURATED_MCP_SERVERS: list[dict[str, Any]] = [
    _curated_mcp("context7", "Context7", "查询最新的软件库文档与代码示例。", "开发工具", "stdio", "npx", ["-y", "@upstash/context7-mcp"], "https://context7.com"),
    _curated_mcp("playwright", "Playwright", "控制浏览器进行页面操作、截图与端到端测试。", "浏览器", "stdio", "npx", ["-y", "@playwright/mcp@latest"], "https://playwright.dev"),
    _curated_mcp("filesystem", "文件系统", "在授权目录内读取、搜索和修改文件。", "文件", "stdio", "npx", ["-y", "@modelcontextprotocol/server-filesystem", "./workspace"], "https://github.com/modelcontextprotocol/servers"),
    _curated_mcp("fetch", "网页抓取", "抓取网页并转换为适合模型阅读的文本。", "网络", "stdio", "uvx", ["mcp-server-fetch"], "https://github.com/modelcontextprotocol/servers"),
    _curated_mcp("sequential-thinking", "顺序思考", "把复杂问题拆解为可追踪的思考步骤。", "推理", "stdio", "npx", ["-y", "@modelcontextprotocol/server-sequential-thinking"], "https://github.com/modelcontextprotocol/servers"),
    _curated_mcp("memory", "知识记忆", "以实体和关系形式持久保存可检索的知识。", "知识", "stdio", "npx", ["-y", "@modelcontextprotocol/server-memory"], "https://github.com/modelcontextprotocol/servers"),
    _curated_mcp("github", "GitHub", "查询仓库、议题、拉取请求并执行常见 GitHub 操作。", "开发工具", "stdio", "npx", ["-y", "@modelcontextprotocol/server-github"], "https://github.com/mcp-server/mcp-github", required_env=[{"name": "GITHUB_PERSONAL_ACCESS_TOKEN", "description": "GitHub 个人访问令牌", "required": True}]),
    _curated_mcp("git", "Git 仓库", "读取 Git 状态、日志、差异并执行常用仓库操作。", "开发工具", "stdio", "uvx", ["mcp-server-git"], "https://github.com/modelcontextprotocol/servers"),
    _curated_mcp("sqlite", "SQLite", "查询和操作本地 SQLite 数据库。", "数据库", "stdio", "uvx", ["mcp-server-sqlite", "--db-path", "./data.db"], "https://github.com/modelcontextprotocol/servers"),
    _curated_mcp("postgres", "PostgreSQL", "连接 PostgreSQL 并执行只读或显式授权的查询。", "数据库", "stdio", "npx", ["-y", "@modelcontextprotocol/server-postgres"], "https://github.com/modelcontextprotocol/servers", required_env=[{"name": "POSTGRES_CONNECTION_STRING", "description": "PostgreSQL 连接字符串", "required": True}]),
    _curated_mcp("brave-search", "Brave Search", "使用 Brave Search 执行公开网页搜索。", "搜索", "stdio", "npx", ["-y", "@modelcontextprotocol/server-brave-search"], "https://github.com/modelcontextprotocol/servers", required_env=[{"name": "BRAVE_API_KEY", "description": "Brave Search API 密钥", "required": True}]),
    _curated_mcp("exa", "Exa Search", "使用 Exa 执行语义化网页搜索与内容提取。", "搜索", "stdio", "npx", ["-y", "exa-mcp-server"], "https://exa.ai", required_env=[{"name": "EXA_API_KEY", "description": "Exa API 密钥", "required": True}]),
]


# ---------------------------------------------------------------------------
# 缓存与公网 HTTPS 请求
# ---------------------------------------------------------------------------


def _cache_get(key: str) -> tuple[bool, Any]:
    now = time.monotonic()
    with _CACHE_LOCK:
        entry = _MARKET_CACHE.get(key)
        if not entry:
            return False, None
        expires_at, value = entry
        if expires_at <= now:
            _MARKET_CACHE.pop(key, None)
            return False, None
        return True, copy.deepcopy(value)


def _cache_set(key: str, value: Any) -> None:
    with _CACHE_LOCK:
        _MARKET_CACHE[key] = (time.monotonic() + CACHE_TTL_SECONDS, copy.deepcopy(value))


def clear_market_cache() -> None:
    """清空全部市场内存缓存。"""
    with _CACHE_LOCK:
        _MARKET_CACHE.clear()


def _is_public_ip(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """仅允许全球可路由地址，并显式拦截转换型 IPv6 地址。"""
    if not address.is_global or address.is_multicast or address.is_reserved:
        return False
    if isinstance(address, ipaddress.IPv6Address):
        for converted in (address.ipv4_mapped, address.sixtofour, address.teredo):
            if converted is None:
                continue
            candidates = converted if isinstance(converted, tuple) else (converted,)
            for candidate in candidates:
                try:
                    if not _is_public_ip(candidate):
                        return False
                except (AttributeError, ValueError):
                    return False
    return True


def _normalise_ip_like_host(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    """识别简写 IPv4 和十六进制 IPv4，避免解析器差异绕过私网拦截。"""
    if ":" in host:
        return None
    if re.fullmatch(r"(?:0x[0-9a-fA-F]+|\d+)(?:\.(?:0x[0-9a-fA-F]+|\d+)){0,3}", host):
        try:
            return ipaddress.IPv4Address(socket.inet_aton(host))
        except (OSError, ValueError):
            return None
    return None


def _validate_public_https_url(url: str, *, resolve: bool = False) -> str:
    """校验公网 HTTPS 地址；请求与重定向路径额外解析 DNS 并复核全部结果。"""
    if not isinstance(url, str) or not url.strip():
        raise UnsafeURLValueError("URL 必须是非空字符串")
    url = url.strip()
    if any(ord(char) < 32 or char.isspace() for char in url) or "\\" in url:
        raise UnsafeURLValueError("URL 包含空白、控制字符或反斜杠")
    try:
        parsed = urllib.parse.urlsplit(url)
        port = parsed.port
    except ValueError as exc:
        raise UnsafeURLValueError(f"URL 格式无效：{exc}") from exc
    if parsed.scheme.lower() != "https":
        raise UnsafeURLValueError("仅允许 HTTPS 外链")
    if not parsed.hostname:
        raise UnsafeURLValueError("URL 缺少主机名")
    if parsed.username is not None or parsed.password is not None:
        raise UnsafeURLValueError("URL 不允许包含用户名或密码")
    if port is not None and not 1 <= port <= 65535:
        raise UnsafeURLValueError("URL 端口无效")
    host = parsed.hostname.rstrip(".").lower()
    if not host or "%" in host:
        raise UnsafeURLValueError("URL 主机名无效")
    blocked_suffixes = (".localhost", ".local", ".localdomain", ".internal", ".lan", ".home")
    if host == "localhost" or host.endswith(blocked_suffixes):
        raise UnsafeURLValueError("禁止访问本机或局域网主机")

    address = _normalise_ip_like_host(host)
    if address is None:
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            address = None
    if address is not None:
        if not _is_public_ip(address):
            raise UnsafeURLValueError("禁止访问回环、私网、链路本地或保留 IP")
        return url

    if resolve:
        try:
            answers = socket.getaddrinfo(host, port or 443, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise UnsafeURLValueError("无法解析 URL 主机名") from exc
        if not answers:
            raise UnsafeURLValueError("URL 主机名没有可用地址")
        for answer in answers:
            raw_address = str(answer[4][0]).split("%", 1)[0]
            try:
                resolved = ipaddress.ip_address(raw_address)
            except ValueError as exc:
                raise UnsafeURLValueError("URL 主机名解析结果无效") from exc
            if not _is_public_ip(resolved):
                raise UnsafeURLValueError("URL 主机名解析到非公网地址")
    return url


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """每次重定向都重新执行 HTTPS 与 SSRF 校验。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        _validate_public_https_url(urllib.parse.urljoin(req.full_url, newurl), resolve=True)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _open_request(request: urllib.request.Request, timeout: float):
    """构建默认 opener，以继承 HTTPS_PROXY、HTTP_PROXY 与 NO_PROXY。"""
    opener = urllib.request.build_opener(_SafeRedirectHandler())
    return opener.open(request, timeout=timeout)


def _request_bytes(
    url: str,
    *,
    max_bytes: int = JSON_MAX_BYTES,
    headers: dict[str, str] | None = None,
    timeout: float = 20.0,
) -> bytes:
    """限量读取公网 HTTPS 响应，绝不无限下载。"""
    validated = _validate_public_https_url(url, resolve=True)
    request = urllib.request.Request(
        validated,
        headers={
            "User-Agent": "CrewDeck-Marketplace/1.0",
            "Accept": "*/*",
            **(headers or {}),
        },
    )
    try:
        with _open_request(request, timeout) as response:
            status = getattr(response, "status", None) or response.getcode()
            if status is not None and status >= 400:
                raise MarketplaceError(f"上游返回 HTTP {status}")
            final_url = response.geturl()
            if final_url:
                _validate_public_https_url(final_url, resolve=True)
            data = response.read(max_bytes + 1)
    except MarketplaceError:
        raise
    except urllib.error.HTTPError as exc:
        raise MarketplaceError(f"上游返回 HTTP {exc.code}") from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise MarketplaceError(f"上游请求失败：{type(exc).__name__}") from exc
    if len(data) > max_bytes:
        raise MarketplaceError(f"响应超过 {max_bytes} 字节上限")
    return data


def _fetch_json(
    url: str,
    *,
    headers: dict[str, str] | None = None,
    refresh: bool = False,
) -> Any:
    """读取 JSON；缓存键由调用方提供更具体的语义时优先使用专用缓存函数。"""
    del refresh
    data = _request_bytes(url, max_bytes=JSON_MAX_BYTES, headers=headers)
    try:
        return json.loads(data.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise MarketplaceError("上游返回的 JSON 无法解析") from exc


def _with_query(url: str, **params: Any) -> str:
    parsed = urllib.parse.urlsplit(url)
    query = urllib.parse.urlencode({key: value for key, value in params.items() if value is not None})
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path, query, parsed.fragment))


# ---------------------------------------------------------------------------
# ZIP 安全校验
# ---------------------------------------------------------------------------


def _validate_archive_path(name: str) -> PurePosixPath:
    """拒绝绝对路径、盘符、反斜杠、空段与任何父目录穿越。"""
    if not isinstance(name, str) or not name or "\x00" in name or "\\" in name:
        raise UnsafeArchiveError("归档包含非法路径")
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise UnsafeArchiveError("归档禁止绝对路径")
    is_dir = name.endswith("/")
    body = name[:-1] if is_dir else name
    parts = body.split("/")
    if not body or any(part in ("", ".", "..") for part in parts):
        raise UnsafeArchiveError("归档路径包含空段或目录穿越")
    path = PurePosixPath(body)
    if path.is_absolute() or ".." in path.parts:
        raise UnsafeArchiveError("归档路径越界")
    return path


def _read_zip_bytes(data: bytes) -> dict[str, bytes]:
    """在内存中严格校验并读取 ZIP，供预览使用且不落盘。"""
    if not isinstance(data, (bytes, bytearray)):
        raise UnsafeArchiveError("ZIP 内容必须是字节")
    if len(data) > ZIP_DOWNLOAD_LIMIT:
        raise MarketplaceError("ZIP 下载超过 25 MiB 上限")
    files: dict[str, bytes] = {}
    total_size = 0
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise UnsafeArchiveError("无效的 ZIP 归档") from exc
    with archive:
        for info in archive.infolist():
            path = _validate_archive_path(info.filename)
            mode = (info.external_attr >> 16) & 0xFFFF
            file_type = stat.S_IFMT(mode)
            if file_type == stat.S_IFLNK:
                raise UnsafeArchiveError("ZIP 禁止符号链接")
            if file_type not in (0, stat.S_IFREG, stat.S_IFDIR):
                raise UnsafeArchiveError("ZIP 包含不允许的特殊文件")
            if info.flag_bits & 0x1:
                raise UnsafeArchiveError("ZIP 禁止加密条目")
            if info.is_dir():
                continue
            key = path.as_posix()
            if key in files:
                raise UnsafeArchiveError("ZIP 包含重复文件路径")
            if len(files) >= ZIP_MAX_FILES:
                raise MarketplaceError("ZIP 解压文件数超过 300 个上限")
            if info.file_size < 0 or total_size + info.file_size > ZIP_MAX_TOTAL_SIZE:
                raise MarketplaceError("ZIP 解压总大小超过 40 MiB 上限")
            remaining = ZIP_MAX_TOTAL_SIZE - total_size
            try:
                with archive.open(info) as member:
                    content = member.read(min(info.file_size, remaining) + 1)
            except (zipfile.BadZipFile, RuntimeError, OSError) as exc:
                raise UnsafeArchiveError("ZIP 条目读取失败") from exc
            if len(content) != info.file_size or len(content) > remaining:
                raise MarketplaceError("ZIP 解压总大小超过 40 MiB 上限")
            total_size += len(content)
            files[key] = content
    return files


def _safe_extract_zip(data: bytes | str | os.PathLike[str], destination: str | os.PathLike[str]) -> list[str]:
    """严格解压 ZIP 到目标目录，返回已写入的相对文件路径。"""
    if isinstance(data, (bytes, bytearray)):
        archive_bytes = bytes(data)
    else:
        try:
            archive_bytes = Path(data).read_bytes()
        except OSError as exc:
            raise MarketplaceError("无法读取 ZIP 文件") from exc
    files = _read_zip_bytes(archive_bytes)
    target_root = Path(destination)
    if target_root.is_symlink():
        raise UnsafeArchiveError("解压目标不能是符号链接")
    target_root.mkdir(parents=True, exist_ok=True)
    root_resolved = target_root.resolve(strict=False)
    written: list[str] = []
    for relative, content in sorted(files.items()):
        path = _validate_archive_path(relative)
        target = target_root.joinpath(*path.parts)
        try:
            target.resolve(strict=False).relative_to(root_resolved)
        except ValueError as exc:
            raise UnsafeArchiveError("解压路径越界") from exc
        current = target_root
        for part in path.parts[:-1]:
            current = current / part
            if current.is_symlink():
                raise UnsafeArchiveError("解压路径经过符号链接")
            current.mkdir(exist_ok=True)
        if target.exists() or target.is_symlink():
            raise FileExistsError(f"解压目标已存在：{relative}")
        target.write_bytes(content)
        written.append(relative)
    return written


# ---------------------------------------------------------------------------
# Skill 元数据与已安装状态
# ---------------------------------------------------------------------------


def _yaml_scalar(raw: object) -> str:
    value = str(raw).strip()
    if not value:
        return ""
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        if value[0] == '"':
            try:
                return str(json.loads(value))
            except ValueError:
                pass
        return value[1:-1].replace("''", "'")
    return value


def _parse_tags(raw: object) -> list[str]:
    text = str(raw or "").strip()
    if text.startswith("[") and text.endswith("]"):
        text = text[1:-1]
    result: list[str] = []
    for part in text.split(","):
        tag = _yaml_scalar(part)
        if tag and tag not in result:
            result.append(tag)
    return result


def _parse_frontmatter_lines(lines: list[str]) -> dict[str, Any]:
    meta: dict[str, Any] = {}
    current = ""
    for raw_line in lines:
        stripped = raw_line.strip()
        if not stripped:
            continue
        if stripped.startswith("- ") and current == "tags":
            tags = meta.setdefault("tags", [])
            if not isinstance(tags, list):
                tags = _parse_tags(tags)
                meta["tags"] = tags
            tag = _yaml_scalar(stripped[2:])
            if tag:
                tags.append(tag)
            continue
        match = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", raw_line)
        if not match:
            if current in ("name", "description") and meta.get(current):
                meta[current] = f"{meta[current]} {stripped}"
            continue
        current = match.group(1).lower()
        value = match.group(2).strip()
        meta[current] = _parse_tags(value) if current == "tags" else _yaml_scalar(value)
    return meta


def _split_frontmatter(text: str) -> tuple[dict[str, Any], str]:
    text = text.lstrip("\ufeff")
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text
    for index in range(1, len(lines)):
        if lines[index].strip() in ("---", "..."):
            return _parse_frontmatter_lines(lines[1:index]), "\n".join(lines[index + 1 :])
    return {}, text


def _skill_summary(text: str, limit: int = 180) -> str:
    parts: list[str] = []
    in_code = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if line.startswith("```"):
            in_code = not in_code
            continue
        if in_code or not line or line.startswith("#"):
            continue
        parts.append(re.sub(r"^[-*+]\s+", "", line))
        if sum(len(part) for part in parts) >= limit:
            break
    summary = re.sub(r"\s+", " ", " ".join(parts)).strip()
    return summary[:limit] + ("…" if len(summary) > limit else "")


def _safe_int(value: object) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _slugify(value: object, fallback: str = "skill") -> str:
    text = re.sub(r"[^a-z0-9_-]+", "-", str(value or "").strip().lower())
    text = re.sub(r"[-_]+", "-", text).strip("-_")
    if not text:
        text = fallback
    if not text[0].isalnum():
        text = f"skill-{text}"
    return text[:48].rstrip("-_") or fallback


def _safe_mcp_id(value: object) -> str:
    text = re.sub(r"[^a-z0-9_-]+", "-", str(value or "").strip().lower()).strip("-_")
    if not text:
        text = "mcp-server"
    if len(text) > 48:
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()[:8]
        text = f"{text[:39].rstrip('-_')}-{digest}"
    if not text[0].isalnum():
        text = f"mcp-{text}"[:48]
    return text


def _normalise_skill_item(item: dict[str, Any]) -> dict[str, Any]:
    base = {
        "id": "",
        "slug": "",
        "name": "",
        "description": "",
        "market": "",
        "source_label": "",
        "repo": "",
        "owner": "",
        "skill_id": "",
        "subpath": "",
        "installs": 0,
        "downloads": 0,
        "stars": 0,
        "version": "",
        "tags": [],
        "url": "",
        "installed": False,
        "installed_slug": "",
    }
    base.update(copy.deepcopy(item))
    base["installs"] = _safe_int(base.get("installs"))
    base["downloads"] = _safe_int(base.get("downloads"))
    base["stars"] = _safe_int(base.get("stars"))
    tags = base.get("tags") or []
    if isinstance(tags, str):
        tags = _parse_tags(tags)
    base["tags"] = [str(tag).strip() for tag in tags if str(tag).strip()] if isinstance(tags, (list, tuple)) else []
    return base


def _installed_skill_index(home_dir: str | Path, app_root: str | Path) -> dict[str, Any]:
    """仅扫描技能目录与 SKILL.md，不接触任何 OAuth 或密钥文件。"""
    home = Path(home_dir).expanduser()
    root = home / ".agents" / "skills"
    by_slug: dict[str, dict[str, Any]] = {}
    by_identity: dict[tuple[str, str], str] = {}
    if root.is_dir():
        for child in sorted(root.iterdir(), key=lambda path: path.name):
            try:
                if child.is_symlink() or not child.is_dir():
                    continue
                resolved = child.resolve(strict=True)
                resolved.relative_to(root.resolve(strict=True))
            except (OSError, ValueError):
                continue
            slug = child.name
            info: dict[str, Any] = {"slug": slug, "path": str(child)}
            metadata_path = child / ".tailai-skill.json"
            try:
                if metadata_path.is_file() and metadata_path.stat().st_size <= 128 * 1024:
                    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
                    if isinstance(metadata, dict):
                        info["metadata"] = metadata
                        repo = str(metadata.get("repo") or "").strip().lower()
                        skill_id = str(metadata.get("skill_id") or "").strip().lower()
                        if repo and skill_id:
                            by_identity[(repo, skill_id)] = slug
            except (OSError, ValueError, json.JSONDecodeError):
                pass
            by_slug[slug] = info
    try:
        from modules import mcp_skills_hub as hub

        for skill in hub.list_skills(home_dir=home, app_root=app_root):
            if skill.get("layer") not in ("custom", "local"):
                continue
            slug = str(skill.get("slug") or "")
            if slug and slug not in by_slug:
                by_slug[slug] = {"slug": slug, "path": skill.get("path", "")}
    except Exception:
        # 技能索引失败不应阻止市场浏览，安装时仍会进行目标冲突检查。
        pass
    return {"by_slug": by_slug, "by_identity": by_identity}


def _mark_skill_installed(item: dict[str, Any], installed_index: dict[str, Any]) -> None:
    slug = str(item.get("slug") or "")
    if slug and slug in installed_index["by_slug"]:
        item["installed"] = True
        item["installed_slug"] = slug
        return
    repo = str(item.get("repo") or "").strip().lower()
    skill_id = str(item.get("skill_id") or "").strip().lower()
    if repo and skill_id:
        matched = installed_index["by_identity"].get((repo, skill_id))
        if matched:
            item["installed"] = True
            item["installed_slug"] = matched


def _merge_skill_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """合并同一仓库同一技能的精选与实时结果，避免重复展示。"""
    merged: list[dict[str, Any]] = []
    positions: dict[tuple[str, str], int] = {}
    for raw_item in items:
        item = _normalise_skill_item(raw_item)
        repo = str(item.get("repo") or "").strip().lower()
        skill_id = str(item.get("skill_id") or "").strip().lower()
        key = ("identity", f"{repo}/{skill_id}") if repo and skill_id else ("item", str(item.get("id") or item.get("slug")))
        if key not in positions:
            positions[key] = len(merged)
            merged.append(item)
            continue
        index = positions[key]
        current = merged[index]
        for field in ("name", "description", "url", "version", "subpath"):
            if not current.get(field) and item.get(field):
                current[field] = item[field]
        for field in ("installs", "downloads", "stars"):
            current[field] = max(_safe_int(current.get(field)), _safe_int(item.get(field)))
        if not current.get("tags"):
            current["tags"] = item.get("tags") or []
    return merged


# ---------------------------------------------------------------------------
# Skill 市场搜索
# ---------------------------------------------------------------------------


def _search_skills_sh(query: str, limit: int, refresh: bool) -> tuple[list[dict[str, Any]], bool]:
    effective_query = query if len(query) >= 2 else "skill"
    key = f"skills_sh:{effective_query}:{limit}"
    hit, cached_value = _cache_get(key)
    if hit and not refresh:
        return cached_value, True
    url = _with_query("https://skills.sh/api/search", q=effective_query, limit=limit)
    data = _fetch_json(url)
    rows = data.get("skills") if isinstance(data, dict) else []
    if not isinstance(rows, list):
        rows = []
    items: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        source = str(row.get("source") or "").strip().strip("/")
        skill_id = str(row.get("skillId") or row.get("skill_id") or "").strip()
        if not source or not skill_id or "/" not in source:
            continue
        owner = source.split("/", 1)[0]
        items.append(_normalise_skill_item({
            "id": f"skills_sh:{source}/{skill_id}",
            "slug": _slugify(skill_id),
            "name": str(row.get("name") or skill_id),
            "description": str(row.get("description") or ""),
            "market": "skills_sh",
            "source_label": "skills.sh",
            "repo": source,
            "owner": owner,
            "skill_id": skill_id,
            "subpath": "",
            "installs": row.get("installs", 0),
            "url": f"https://skills.sh/{source}/{skill_id}",
        }))
    _cache_set(key, items)
    return items, False


def _clawhub_owner_slug(row: dict[str, Any]) -> tuple[str, str]:
    native = row.get("native") if isinstance(row.get("native"), dict) else {}
    native_skill = native.get("skill") if isinstance(native.get("skill"), dict) else {}
    install = row.get("install") if isinstance(row.get("install"), dict) else {}
    reference = str(install.get("reference") or "").strip().strip("/")
    owner = str(row.get("owner") or row.get("ownerHandle") or native.get("ownerHandle") or "").strip()
    slug = str(row.get("slug") or native_skill.get("slug") or "").strip()
    if reference and "/" in reference:
        ref_owner, ref_slug = reference.split("/", 1)
        owner = owner or ref_owner
        slug = slug or ref_slug
    if not slug:
        canonical = str(row.get("canonicalUrl") or "").rstrip("/")
        if canonical:
            slug = canonical.rsplit("/", 1)[-1]
    return owner, slug


def _normalise_clawhub_item(row: dict[str, Any]) -> dict[str, Any] | None:
    if not isinstance(row, dict):
        return None
    native = row.get("native") if isinstance(row.get("native"), dict) else {}
    native_skill = native.get("skill") if isinstance(native.get("skill"), dict) else {}
    owner, slug = _clawhub_owner_slug(row)
    if not owner or not slug:
        return None
    stats = row.get("stats") if isinstance(row.get("stats"), dict) else {}
    latest = row.get("latestVersion") if isinstance(row.get("latestVersion"), dict) else {}
    canonical = str(row.get("canonicalUrl") or f"/{owner}/skills/{slug}")
    url = canonical if canonical.startswith(("https://", "http://")) else f"https://clawhub.ai{canonical}"
    tags: list[str] = []
    for field in ("categories", "topics"):
        value = row.get(field)
        if isinstance(value, list):
            tags.extend(str(tag) for tag in value if str(tag).strip())
    return _normalise_skill_item({
        "id": f"clawhub:{owner}/{slug}",
        "slug": _slugify(slug),
        "name": str(row.get("displayName") or native_skill.get("name") or slug),
        "description": str(row.get("summary") or native_skill.get("summary") or ""),
        "market": "clawhub",
        "source_label": "ClawHub",
        "repo": f"{owner}/{slug}",
        "owner": owner,
        "skill_id": slug,
        "subpath": "",
        "installs": stats.get("installs", row.get("installs", 0)),
        "downloads": row.get("downloads", stats.get("downloads", 0)),
        "stars": stats.get("stars", row.get("stars", 0)),
        "version": latest.get("version", row.get("version", "")),
        "tags": tags,
        "url": url,
    })


def _search_clawhub(query: str, limit: int, refresh: bool) -> tuple[list[dict[str, Any]], bool]:
    mode = "search" if query else "popular"
    key = f"clawhub:{mode}:{query}:{limit}"
    hit, cached_value = _cache_get(key)
    if hit and not refresh:
        return cached_value, True
    if query:
        url = _with_query("https://clawhub.ai/api/v1/search", q=query, limit=limit)
        result_key = "results"
    else:
        url = _with_query("https://clawhub.ai/api/v1/skills", limit=limit, sort="downloads")
        result_key = "items"
    data = _fetch_json(url)
    rows = data.get(result_key) if isinstance(data, dict) else []
    if not isinstance(rows, list):
        rows = []
    items = [item for row in rows if (item := _normalise_clawhub_item(row)) is not None]
    _cache_set(key, items)
    return items, False


def _matches_skill_query(item: dict[str, Any], query: str) -> bool:
    if not query:
        return True
    needle = query.casefold()
    haystack = " ".join(str(item.get(field) or "") for field in ("name", "description", "slug", "repo", "skill_id", "tags"))
    return needle in haystack.casefold()


def _source_status(ok: bool, *, status: str, count: int = 0, error: str = "") -> dict[str, Any]:
    return {"ok": ok, "status": status, "count": count, "error": error}


def search_skill_market(
    query: str = "",
    source: str = "all",
    limit: int = 24,
    refresh: bool = False,
    home_dir: str | Path = HOME_DIR,
    app_root: str | Path = APP_ROOT,
) -> dict[str, Any]:
    """聚合精选、skills.sh 与 ClawHub 技能搜索。"""
    query = str(query or "").strip()
    source_key = str(source or "all").strip().lower().replace("-", "_")
    source_key = {"skills.sh": "skills_sh", "skills": "skills_sh", "claw_hub": "clawhub"}.get(source_key, source_key)
    if source_key not in ("all", "curated", "skills_sh", "clawhub"):
        raise ValueError("未知 Skill 市场来源")
    try:
        limit = max(1, min(100, int(limit)))
    except (TypeError, ValueError) as exc:
        raise ValueError("limit 必须是整数") from exc

    warnings: list[str] = []
    statuses: dict[str, dict[str, Any]] = {}
    items: list[dict[str, Any]] = []
    cache_flags: list[bool] = []

    if source_key in ("all", "curated"):
        curated = [item for item in CURATED_SKILLS if _matches_skill_query(item, query)]
        items.extend(curated)
        statuses["curated"] = _source_status(True, status="offline", count=len(curated))

    if source_key in ("all", "skills_sh"):
        if query and len(query) < 2:
            warnings.append("skills.sh 查询少于 2 个字符，已使用默认关键词 skill")
        try:
            remote_items, cached = _search_skills_sh(query, limit, refresh)
            items.extend(remote_items)
            cache_flags.append(cached)
            statuses["skills_sh"] = _source_status(True, status="cached" if cached else "ok", count=len(remote_items))
        except Exception as exc:
            statuses["skills_sh"] = _source_status(False, status="error", error=f"{type(exc).__name__}: {exc}")
            warnings.append(f"skills.sh 搜索失败：{exc}")
            cache_flags.append(False)

    if source_key in ("all", "clawhub"):
        try:
            remote_items, cached = _search_clawhub(query, limit, refresh)
            items.extend(remote_items)
            cache_flags.append(cached)
            statuses["clawhub"] = _source_status(True, status="cached" if cached else "ok", count=len(remote_items))
        except Exception as exc:
            statuses["clawhub"] = _source_status(False, status="error", error=f"{type(exc).__name__}: {exc}")
            warnings.append(f"ClawHub 搜索失败：{exc}")
            cache_flags.append(False)

    installed_index = _installed_skill_index(home_dir, app_root)
    for item in items:
        _mark_skill_installed(item, installed_index)
    items = _merge_skill_items(items)
    total = len(items)
    visible = items[:limit]
    cached = not cache_flags or all(cache_flags)
    return {
        "items": visible,
        "total": total,
        "sources": statuses,
        "source_status": copy.deepcopy(statuses),
        "warnings": warnings,
        "cached": bool(cached),
    }


# ---------------------------------------------------------------------------
# GitHub 仓库解析、扫描与内容读取
# ---------------------------------------------------------------------------


def _split_branch_and_subpath(parts: list[str]) -> tuple[str, str]:
    """在分支名可能包含斜线时，优先把 skills 等路径标记留给子路径。"""
    if not parts:
        return "HEAD", ""
    best_branch = parts[0]
    best_subpath = "/".join(parts[1:])
    best_score = -1
    common_branches = {"main", "master", "head", "develop", "dev"}
    for branch_length in range(1, len(parts)):
        branch = "/".join(parts[:branch_length])
        subpath = "/".join(parts[branch_length:])
        score = 20 if branch_length == 1 else 0
        if branch.lower() in common_branches:
            score += 50
        if subpath == "SKILL.md" or subpath.endswith("/SKILL.md"):
            score += 80
        if subpath.startswith(("skills/", ".curated/", "skill/", "skills/")):
            score += 150
        if "/skills/" in f"/{subpath}":
            score += 60
        if score > best_score:
            best_score = score
            best_branch = branch
            best_subpath = subpath
    return best_branch, best_subpath


def _parse_github_reference(repo_or_url: str) -> dict[str, Any]:
    """解析仓库、目录、tree 与 raw SKILL.md 形式。"""
    value = str(repo_or_url or "").strip()
    if not value:
        raise ValueError("GitHub 仓库或 URL 不能为空")
    is_raw = False
    if "://" in value:
        _validate_public_https_url(value)
        parsed = urllib.parse.urlsplit(value)
        host = (parsed.hostname or "").lower()
        if host not in ("github.com", "raw.githubusercontent.com"):
            raise ValueError("仅支持 github.com 或 raw.githubusercontent.com")
        is_raw = host == "raw.githubusercontent.com"
        parts = [part for part in parsed.path.split("/") if part]
    else:
        value = value.strip("/")
        if value.startswith("github.com/"):
            value = value[len("github.com/") :]
        parts = [part for part in value.split("/") if part]
    if len(parts) < 2:
        raise ValueError("GitHub 仓库格式应为 owner/repo")
    owner, repo = parts[0], parts[1].removesuffix(".git")
    if not _GITHUB_REPO_RE.fullmatch(owner) or not _GITHUB_REPO_RE.fullmatch(repo) or owner in (".", "..") or repo in (".", ".."):
        raise ValueError("GitHub owner/repo 名称非法")

    branch = "HEAD"
    subpath = ""
    if is_raw:
        if "SKILL.md" not in parts[2:]:
            raise ValueError("raw URL 必须指向 SKILL.md")
        skill_index = max(index for index in range(2, len(parts)) if parts[index] == "SKILL.md")
        prefix = parts[2:skill_index]
        branch, parent_path = _split_branch_and_subpath(prefix)
        subpath = f"{parent_path}/SKILL.md" if parent_path else "SKILL.md"
    elif len(parts) > 2 and parts[2] in ("tree", "blob"):
        branch, subpath = _split_branch_and_subpath(parts[3:])
    else:
        subpath = "/".join(parts[2:])
    subpath = _validate_archive_path(subpath).as_posix() if subpath else ""
    skill_id = PurePosixPath(subpath).parent.name if subpath.endswith("/SKILL.md") or subpath == "SKILL.md" else (PurePosixPath(subpath).name if subpath else "")
    return {
        "repo": f"{owner}/{repo}",
        "owner": owner,
        "repo_name": repo,
        "branch": branch or "HEAD",
        "subpath": subpath,
        "skill_id": skill_id,
        "url": value if "://" in value else f"https://github.com/{owner}/{repo}",
        "is_raw": is_raw,
    }


def _github_raw_url(info: dict[str, Any], path: str) -> str:
    branch = urllib.parse.quote(str(info.get("branch") or "HEAD"), safe="/")
    encoded_path = urllib.parse.quote(path, safe="/")
    return f"https://raw.githubusercontent.com/{info['owner']}/{info['repo_name']}/{branch}/{encoded_path}"


def _request_github_raw_file(info: dict[str, Any], path: str, *, max_bytes: int) -> bytes:
    """默认 HEAD 拉取失败时兼容主分支为 main 的仓库。"""
    branch = str(info.get("branch") or "HEAD")
    branches = [branch]
    if branch.upper() == "HEAD":
        branches.append("main")
    for index, candidate in enumerate(branches):
        try:
            return _request_bytes(_github_raw_url({**info, "branch": candidate}, path), max_bytes=max_bytes)
        except Exception:
            if index == len(branches) - 1:
                raise
    raise MarketplaceError("GitHub 原始文件读取失败")


def _github_zip_url(info: dict[str, Any]) -> str:
    owner = urllib.parse.quote(info["owner"], safe="")
    repo = urllib.parse.quote(info["repo_name"], safe="")
    branch = str(info.get("branch") or "HEAD")
    if branch.upper() == "HEAD":
        return f"https://codeload.github.com/{owner}/{repo}/zip/HEAD"
    encoded_branch = urllib.parse.quote(branch, safe="/")
    return f"https://codeload.github.com/{owner}/{repo}/zip/refs/heads/{encoded_branch}"


def _github_tree(info: dict[str, Any], refresh: bool = False) -> tuple[list[dict[str, Any]], bool]:
    key = f"github_tree:{info['repo']}:{info['branch']}"
    hit, value = _cache_get(key)
    if hit and not refresh:
        return value, True
    branch = urllib.parse.quote(str(info.get("branch") or "HEAD"), safe="")
    url = f"https://api.github.com/repos/{info['owner']}/{info['repo_name']}/git/trees/{branch}?recursive=1"
    data = _fetch_json(url, headers={"Accept": "application/vnd.github+json"})
    rows = data.get("tree") if isinstance(data, dict) else []
    if not isinstance(rows, list):
        rows = []
    tree = [row for row in rows if isinstance(row, dict) and row.get("type") == "blob" and isinstance(row.get("path"), str)]
    _cache_set(key, tree)
    return tree, False


def _tree_paths_under(tree: list[dict[str, Any]], directory: str) -> list[str]:
    prefix = f"{directory.rstrip('/')}/"
    return sorted(str(row["path"]) for row in tree if str(row.get("path", "")).startswith(prefix))


def _find_skill_md_paths(tree: list[dict[str, Any]], subpath: str = "", skill_id: str = "") -> list[str]:
    paths = sorted(str(row["path"]) for row in tree if str(row.get("path", "")) == "SKILL.md" or str(row.get("path", "")).endswith("/SKILL.md"))
    if subpath:
        if subpath.endswith("/SKILL.md") or subpath == "SKILL.md":
            paths = [path for path in paths if path == subpath]
        else:
            prefix = f"{subpath.rstrip('/')}/"
            paths = [path for path in paths if path.startswith(prefix)]
    if skill_id:
        matched = [path for path in paths if PurePosixPath(path).parent.name == skill_id]
        if matched:
            paths = matched
    return paths


def _strip_zip_root(files: dict[str, bytes]) -> dict[str, bytes]:
    if not files:
        return files
    roots = {path.split("/", 1)[0] for path in files if "/" in path}
    if len(roots) == 1:
        root = next(iter(roots))
        if all(path == root or path.startswith(f"{root}/") for path in files):
            return {path[len(root) + 1 :]: content for path, content in files.items() if path.startswith(f"{root}/")}
    return files


def _select_files_for_skill(files: dict[str, bytes], skill_path: str) -> dict[str, bytes]:
    directory = PurePosixPath(skill_path).parent.as_posix()
    prefix = "" if directory == "." else f"{directory}/"
    selected: dict[str, bytes] = {}
    for path, content in files.items():
        if path.startswith(prefix):
            relative = path[len(prefix) :]
            if relative and relative != ".tailai-skill.json":
                selected[relative] = content
    if "SKILL.md" not in selected:
        raise MarketplaceError("所选目录中缺少 SKILL.md")
    return selected


def _github_zip_files(info: dict[str, Any]) -> dict[str, bytes]:
    data = _request_bytes(_github_zip_url(info), max_bytes=ZIP_DOWNLOAD_LIMIT)
    return _strip_zip_root(_read_zip_bytes(data))


def _collect_github_skill(payload: dict[str, Any], refresh: bool = False) -> dict[str, Any]:
    repo = str(payload.get("repo") or "").strip()
    subpath = str(payload.get("subpath") or "").strip()
    url = str(payload.get("url") or "").strip()
    if url:
        info = _parse_github_reference(url)
    elif repo:
        reference = f"{repo}/{subpath}" if subpath else repo
        info = _parse_github_reference(reference)
    else:
        raise ValueError("GitHub 技能缺少 repo 或 url")
    if subpath and not info.get("is_raw"):
        info["subpath"] = _validate_archive_path(subpath).as_posix()
    skill_id = str(payload.get("skill_id") or info.get("skill_id") or "").strip()
    info["skill_id"] = skill_id

    if info.get("is_raw"):
        content = _request_github_raw_file(info, info["subpath"], max_bytes=RAW_SKILL_MAX_BYTES)
        return {"files": {"SKILL.md": content}, "info": info, "skill_path": info["subpath"], "cached": False}

    tree: list[dict[str, Any]] = []
    tree_error = ""
    selected_path = ""
    try:
        tree, _cached = _github_tree(info, refresh=refresh)
        paths = _find_skill_md_paths(tree, info.get("subpath", ""), skill_id)
        if paths:
            selected_path = paths[0]
    except Exception as exc:
        tree_error = f"{type(exc).__name__}: {exc}"

    if selected_path:
        directory = PurePosixPath(selected_path).parent.as_posix()
        paths = _tree_paths_under(tree, directory) if directory != "." else [str(row["path"]) for row in tree]
        if selected_path not in paths:
            paths.append(selected_path)
        files: dict[str, bytes] = {}
        total_size = 0
        try:
            if len(paths) > ZIP_MAX_FILES:
                raise MarketplaceError("技能文件数超过 300 个上限")
            for path in sorted(paths):
                relative = path[len(directory) + 1 :] if directory != "." else path
                _validate_archive_path(relative)
                if relative == ".tailai-skill.json":
                    continue
                remaining = ZIP_MAX_TOTAL_SIZE - total_size
                if remaining <= 0:
                    raise MarketplaceError("技能文件总大小超过 40 MiB 上限")
                content = _request_github_raw_file(info, path, max_bytes=min(SKILL_FILE_MAX_BYTES, remaining))
                total_size += len(content)
                files[relative] = content
            if "SKILL.md" not in files:
                raise MarketplaceError("技能目录中缺少 SKILL.md")
            info["subpath"] = directory
            return {"files": files, "info": info, "skill_path": selected_path, "cached": False}
        except Exception:
            # 原始文件读取不完整时回退到严格校验的仓库 ZIP。
            pass

    try:
        archive_files = _github_zip_files(info)
        paths = _find_skill_md_paths([{"path": path, "type": "blob"} for path in archive_files], info.get("subpath", ""), skill_id)
        if not paths:
            raise MarketplaceError("仓库 ZIP 中未找到匹配的 SKILL.md")
        selected_path = paths[0]
        files = _select_files_for_skill(archive_files, selected_path)
        info["subpath"] = PurePosixPath(selected_path).parent.as_posix()
        return {"files": files, "info": info, "skill_path": selected_path, "cached": False}
    except Exception as exc:
        if tree_error:
            raise MarketplaceError(f"GitHub API 与 ZIP 回退均失败：{tree_error}；{exc}") from exc
        raise


def inspect_github_skill_repo(
    repo_or_url: str,
    refresh: bool = False,
    home_dir: str | Path = HOME_DIR,
    app_root: str | Path = APP_ROOT,
) -> dict[str, Any]:
    """列出 GitHub 仓库或目录中的所有技能，并标记本机安装状态。"""
    info = _parse_github_reference(repo_or_url)
    warnings: list[str] = []
    cached = False
    discovered: list[tuple[str, dict[str, bytes]]] = []
    try:
        tree, cached = _github_tree(info, refresh=refresh)
        paths = _find_skill_md_paths(tree, info.get("subpath", ""), info.get("skill_id", ""))
        for path in paths:
            content = b""
            try:
                content = _request_bytes(_github_raw_url(info, path), max_bytes=RAW_SKILL_MAX_BYTES)
            except Exception as exc:
                warnings.append(f"读取 {path} 失败：{exc}")
            discovered.append((path, {"SKILL.md": content}))
    except Exception as exc:
        warnings.append(f"GitHub Tree API 失败，尝试 ZIP 回退：{exc}")
        try:
            archive_files = _github_zip_files(info)
            paths = _find_skill_md_paths([{"path": path, "type": "blob"} for path in archive_files], info.get("subpath", ""), info.get("skill_id", ""))
            discovered = [(path, _select_files_for_skill(archive_files, path)) for path in paths]
        except Exception as zip_exc:
            raise MarketplaceError(f"无法扫描 GitHub 仓库：{zip_exc}") from zip_exc

    installed_index = _installed_skill_index(home_dir, app_root)
    items: list[dict[str, Any]] = []
    used_slugs: set[str] = set()
    for path, files in discovered:
        content = files.get("SKILL.md", b"")
        text = content.decode("utf-8", errors="replace")
        meta, _body = _split_frontmatter(text)
        skill_id = PurePosixPath(path).parent.name
        base_slug = _slugify(skill_id)
        slug = base_slug
        suffix = 2
        while slug in used_slugs:
            slug = f"{base_slug[:44]}-{suffix}"
            suffix += 1
        used_slugs.add(slug)
        item = _normalise_skill_item({
            "id": f"github:{info['repo']}:{path}",
            "slug": slug,
            "name": str(meta.get("name") or skill_id),
            "description": str(meta.get("description") or _skill_summary(text)),
            "market": "github",
            "source_label": "GitHub",
            "repo": info["repo"],
            "owner": info["owner"],
            "skill_id": skill_id,
            "subpath": PurePosixPath(path).parent.as_posix(),
            "tags": meta.get("tags") or [],
            "url": f"https://github.com/{info['repo']}/tree/{info['branch']}/{path}",
        })
        _mark_skill_installed(item, installed_index)
        items.append(item)
    return {
        "repo": info["repo"],
        "owner": info["owner"],
        "branch": info["branch"],
        "subpath": info.get("subpath", ""),
        "items": items,
        "total": len(items),
        "sources": {"github": _source_status(True, status="cached" if cached else "ok", count=len(items))},
        "source_status": {"github": _source_status(True, status="cached" if cached else "ok", count=len(items))},
        "warnings": warnings,
        "cached": cached,
    }


# ---------------------------------------------------------------------------
# ClawHub 与预览/安装
# ---------------------------------------------------------------------------


def _clawhub_zip_url(payload: dict[str, Any]) -> str:
    owner, slug = _clawhub_owner_slug(payload)
    if not owner or not slug:
        repo = str(payload.get("repo") or "").strip().strip("/")
        if "/" in repo:
            owner, slug = repo.split("/", 1)
    slug = str(payload.get("skill_id") or payload.get("slug") or slug).strip()
    if "/" in slug:
        slug = slug.rsplit("/", 1)[-1]
    if not owner or not slug:
        raise ValueError("ClawHub 技能缺少 owner 或 slug")
    return _with_query("https://clawhub.ai/api/v1/download", slug=slug, owner=owner)


def _collect_clawhub_skill(payload: dict[str, Any]) -> dict[str, Any]:
    url = _clawhub_zip_url(payload)
    data = _request_bytes(url, max_bytes=ZIP_DOWNLOAD_LIMIT, headers={"Accept": "application/zip"})
    files = _read_zip_bytes(data)
    paths = sorted(path for path in files if path == "SKILL.md" or path.endswith("/SKILL.md"))
    wanted = str(payload.get("skill_id") or payload.get("slug") or "").rsplit("/", 1)[-1]
    matched = [path for path in paths if PurePosixPath(path).parent.name == wanted]
    if matched:
        paths = matched
    if not paths:
        raise MarketplaceError("ClawHub ZIP 中未找到 SKILL.md")
    selected = _select_files_for_skill(files, paths[0])
    return {"files": selected, "info": {"owner": _clawhub_owner_slug(payload)[0], "skill_id": wanted}, "skill_path": paths[0], "cached": False}


def _resolve_curated_payload(payload: dict[str, Any]) -> dict[str, Any]:
    result = copy.deepcopy(payload)
    wanted = str(result.get("id") or result.get("slug") or result.get("skill_id") or "")
    for item in CURATED_SKILLS:
        if wanted in (item["id"], item["slug"], item["skill_id"]) or (
            result.get("repo") == item["repo"] and result.get("skill_id") == item["skill_id"]
        ):
            for key, value in item.items():
                result.setdefault(key, value)
            break
    return result


def _collect_direct_skill(payload: dict[str, Any]) -> dict[str, Any]:
    url = str(payload.get("url") or "").strip()
    if not url:
        raise ValueError("direct_url 技能缺少 url")
    parsed = urllib.parse.urlsplit(_validate_public_https_url(url))
    if parsed.hostname in ("github.com", "raw.githubusercontent.com"):
        return _collect_github_skill(payload)
    path = parsed.path.lower()
    if path.endswith(".md") or path.endswith(".markdown"):
        content = _request_bytes(url, max_bytes=RAW_SKILL_MAX_BYTES)
        return {"files": {"SKILL.md": content}, "info": {}, "skill_path": "SKILL.md", "cached": False}
    data = _request_bytes(url, max_bytes=ZIP_DOWNLOAD_LIMIT)
    files = _read_zip_bytes(data)
    paths = sorted(path for path in files if path == "SKILL.md" or path.endswith("/SKILL.md"))
    wanted = str(payload.get("skill_id") or payload.get("slug") or "")
    matched = [path for path in paths if PurePosixPath(path).parent.name == wanted]
    if matched:
        paths = matched
    if not paths:
        raise MarketplaceError("直接下载地址中未找到 SKILL.md")
    return {"files": _select_files_for_skill(files, paths[0]), "info": {}, "skill_path": paths[0], "cached": False}


def _collect_skill(payload: dict[str, Any], refresh: bool = False) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("payload 必须是字典")
    market = str(payload.get("market") or payload.get("source") or "github").strip().lower().replace("-", "_")
    if market in ("curated", "skills_sh", "github"):
        if market == "curated":
            resolved = _resolve_curated_payload(payload)
        else:
            resolved = copy.deepcopy(payload)
        if market == "skills_sh" and resolved.get("url"):
            host = (urllib.parse.urlsplit(str(resolved["url"])).hostname or "").lower()
            if host not in ("github.com", "raw.githubusercontent.com"):
                resolved["url"] = ""
        return _collect_github_skill(resolved, refresh=refresh)
    if market in ("clawhub", "claw_hub"):
        return _collect_clawhub_skill(payload)
    if market in ("direct_url", "direct", "url"):
        return _collect_direct_skill(payload)
    raise ValueError(f"不支持的 Skill 市场：{market}")


def preview_market_skill(payload: dict[str, Any]) -> dict[str, Any]:
    """在内存中预览完整 SKILL.md、frontmatter 与技能目录文件列表。"""
    collected = _collect_skill(payload)
    files = collected["files"]
    if "SKILL.md" not in files:
        raise MarketplaceError("技能内容中缺少 SKILL.md")
    text = files["SKILL.md"].decode("utf-8", errors="replace")
    frontmatter, body = _split_frontmatter(text)
    info = collected.get("info") or {}
    skill_id = str(payload.get("skill_id") or info.get("skill_id") or PurePosixPath(collected["skill_path"]).parent.name)
    if skill_id == ".":
        skill_id = str(payload.get("slug") or "skill")
    return {
        "market": str(payload.get("market") or "github"),
        "repo": str(payload.get("repo") or info.get("repo") or ""),
        "owner": str(payload.get("owner") or info.get("owner") or ""),
        "skill_id": skill_id,
        "subpath": str(payload.get("subpath") or info.get("subpath") or ""),
        "slug": str(payload.get("slug") or _slugify(skill_id)),
        "name": str(frontmatter.get("name") or payload.get("name") or skill_id),
        "description": str(frontmatter.get("description") or payload.get("description") or ""),
        "frontmatter": frontmatter,
        "content": text,
        "body": body,
        "files": sorted(files),
        "url": str(payload.get("url") or ""),
    }


def _call_sync_skill_links(hub: Any, slug: str, skill_dir: Path, payload: dict[str, Any], home_dir: Path, app_root: Path) -> Any:
    """兼容未来版本可能新增的 sync_skill_links 签名。"""
    function = getattr(hub, "sync_skill_links", None)
    if not callable(function):
        return None
    try:
        signature = inspect.signature(function)
    except (TypeError, ValueError):
        return function()
    accepts_kwargs = any(param.kind == inspect.Parameter.VAR_KEYWORD for param in signature.parameters.values())
    kwargs: dict[str, Any] = {}
    values = {
        "slug": slug,
        "skill_slug": slug,
        "skill_dir": skill_dir,
        "path": skill_dir,
        "home_dir": home_dir,
        "app_root": app_root,
        "sync_targets": payload.get("sync_targets"),
        "targets": payload.get("sync_targets"),
    }
    for name, value in values.items():
        if value is None:
            continue
        param = signature.parameters.get(name)
        if accepts_kwargs or (param is not None and param.kind in (inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY)):
            kwargs[name] = value
    required = [
        param for param in signature.parameters.values()
        if param.default is inspect.Parameter.empty and param.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
    ]
    if required and required[0].name not in kwargs:
        kwargs[required[0].name] = slug
    return function(**kwargs)


def _fallback_skill_links(slug: str, skill_dir: Path, home: Path, sync_targets: object = None) -> dict[str, dict[str, Any]]:
    selected = {str(item).lstrip(".") for item in sync_targets} if isinstance(sync_targets, (list, tuple)) else {item.lstrip(".") for item in CLI_HOME_DIRS}
    links: dict[str, dict[str, Any]] = {}
    for cli_dir in CLI_HOME_DIRS:
        key = cli_dir.lstrip(".")
        if key not in selected:
            continue
        link = home / cli_dir / "skills" / slug
        try:
            link.parent.mkdir(parents=True, exist_ok=True)
            if link.is_symlink():
                link.unlink()
            elif link.exists():
                links[key] = {"ok": False, "error": "同名文件已存在，未覆盖"}
                continue
            os.symlink(skill_dir, link, target_is_directory=True)
            links[key] = {"ok": True, "path": str(link)}
        except OSError as exc:
            links[key] = {"ok": False, "error": type(exc).__name__}
    return links


def _write_skill_tree(stage: Path, files: dict[str, bytes]) -> list[str]:
    written: list[str] = []
    for relative, content in sorted(files.items()):
        path = _validate_archive_path(relative)
        target = stage.joinpath(*path.parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists() or target.is_symlink():
            raise FileExistsError(f"技能文件冲突：{relative}")
        target.write_bytes(content)
        written.append(relative)
    return written


def install_market_skill(
    payload: dict[str, Any],
    home_dir: str | Path = HOME_DIR,
    app_root: str | Path = APP_ROOT,
) -> dict[str, Any]:
    """安全安装市场 Skill，并写入来源元数据与 CLI 软链。"""
    if not isinstance(payload, dict):
        raise ValueError("payload 必须是字典")
    resolved = _resolve_curated_payload(payload) if str(payload.get("market") or "").lower() == "curated" else copy.deepcopy(payload)
    overwrite = resolved.get("overwrite", False)
    if not isinstance(overwrite, bool):
        raise ValueError("overwrite 必须是布尔值")
    slug = str(resolved.get("slug") or resolved.get("custom_slug") or resolved.get("skill_id") or "skill").strip()
    if not _SKILL_SLUG_RE.fullmatch(slug):
        raise ValueError("slug 必须以小写字母或数字开头，只能含小写字母、数字、下划线和短横线，长度 1~48")

    home = Path(home_dir).expanduser()
    root = Path(app_root).expanduser()
    skills_root = home / ".agents" / "skills"
    destination = skills_root / slug
    if (destination.exists() or destination.is_symlink()) and not overwrite:
        raise FileExistsError(f"技能已存在：{slug}")

    collected = _collect_skill(resolved)
    files = collected["files"]
    if "SKILL.md" not in files:
        raise MarketplaceError("技能包中缺少 SKILL.md")
    text = files["SKILL.md"].decode("utf-8", errors="replace")
    frontmatter, _body = _split_frontmatter(text)
    name = str(frontmatter.get("name") or resolved.get("name") or resolved.get("skill_id") or slug)
    description = str(frontmatter.get("description") or resolved.get("description") or "")
    metadata = {
        "market": str(resolved.get("market") or "github"),
        "repo": str(resolved.get("repo") or collected.get("info", {}).get("repo") or ""),
        "owner": str(resolved.get("owner") or collected.get("info", {}).get("owner") or ""),
        "skill_id": str(resolved.get("skill_id") or collected.get("info", {}).get("skill_id") or ""),
        "subpath": str(resolved.get("subpath") or collected.get("info", {}).get("subpath") or ""),
        "url": str(resolved.get("url") or ""),
        "version": str(resolved.get("version") or frontmatter.get("version") or ""),
        "installed_at": datetime.now(timezone.utc).isoformat(),
    }

    skills_root.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix=f".{slug}-install-", dir=skills_root))
    backup: Path | None = None
    try:
        installed_files = _write_skill_tree(stage, files)
        metadata_bytes = (json.dumps(metadata, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        (stage / ".tailai-skill.json").write_bytes(metadata_bytes)
        installed_files.append(".tailai-skill.json")
        if destination.exists() or destination.is_symlink():
            backup = Path(tempfile.mkdtemp(prefix=f".{slug}-backup-", dir=skills_root)) / slug
            os.replace(destination, backup)
        try:
            os.replace(stage, destination)
        except Exception:
            if backup is not None and backup.exists() and not destination.exists():
                os.replace(backup, destination)
            raise
        if backup is not None:
            if backup.is_dir() and not backup.is_symlink():
                shutil.rmtree(backup)
            else:
                backup.unlink(missing_ok=True)
            backup = None
    finally:
        if stage.exists():
            shutil.rmtree(stage, ignore_errors=True)
        if backup is not None and backup.exists() and not destination.exists():
            os.replace(backup, destination)

    links: Any = None
    try:
        from modules import mcp_skills_hub as hub

        links = _call_sync_skill_links(hub, slug, destination, resolved, home, root)
    except Exception as exc:
        links = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
    if links is None:
        links = _fallback_skill_links(slug, destination, home, resolved.get("sync_targets"))
    elif isinstance(links, dict) and isinstance(links.get("links"), dict):
        links = links["links"]

    return {
        "ok": True,
        "slug": slug,
        "name": name,
        "description": description,
        "path": str(destination),
        "files": sorted(installed_files),
        "links": links,
        "installed_from": metadata,
    }


# ---------------------------------------------------------------------------
# MCP 官方注册表与安装
# ---------------------------------------------------------------------------


def _string_args(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    return [str(item) for item in value if isinstance(item, (str, int, float)) and not isinstance(item, bool)]


def _required_env_from_packages(packages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    seen: set[str] = set()
    for package in packages:
        variables = package.get("environmentVariables")
        if not isinstance(variables, list):
            continue
        for variable in variables:
            if not isinstance(variable, dict):
                continue
            name = str(variable.get("name") or "").strip()
            if not name or name in seen:
                continue
            seen.add(name)
            result.append({
                "name": name,
                "description": str(variable.get("description") or ""),
                "required": bool(variable.get("isRequired", True)),
            })
    return result


def _normalise_registry_server(entry: dict[str, Any]) -> dict[str, Any] | None:
    raw = entry.get("server") if isinstance(entry.get("server"), dict) else entry
    if not isinstance(raw, dict):
        return None
    name = str(raw.get("name") or "").strip()
    if not name:
        return None
    server_id = _safe_mcp_id(name)
    description = str(raw.get("description") or "").strip()
    version = str(raw.get("version") or "").strip()
    homepage = str(raw.get("websiteUrl") or "").strip()
    repository = raw.get("repository") if isinstance(raw.get("repository"), dict) else {}
    if not homepage:
        homepage = str(repository.get("url") or "").strip()

    packages = [item for item in raw.get("packages", []) if isinstance(item, dict)] if isinstance(raw.get("packages"), list) else []
    transport = ""
    command = ""
    args: list[str] = []
    url = ""
    required_env: list[dict[str, Any]] = []
    required_headers: list[str] = []
    headers: dict[str, str] = {}
    selected_package: dict[str, Any] | None = None
    preference = {"npm": 0, "pypi": 1, "oci": 2}
    packages.sort(key=lambda item: preference.get(str(item.get("registryType") or "").lower(), 9))
    for package in packages:
        registry_type = str(package.get("registryType") or "").lower()
        runtime_hint = str(package.get("runtimeHint") or "").lower()
        identifier = str(package.get("identifier") or "").strip()
        if not identifier:
            continue
        runtime_arguments = _string_args(package.get("runtimeArguments"))
        package_arguments = _string_args(package.get("packageArguments"))
        if registry_type == "npm" or runtime_hint == "npx":
            transport, command = "stdio", "npx"
            args = ["-y", identifier, *runtime_arguments, *package_arguments]
        elif registry_type == "pypi" or runtime_hint == "uvx":
            transport, command = "stdio", "uvx"
            args = [identifier, *runtime_arguments, *package_arguments]
        elif registry_type == "oci" or runtime_hint == "docker":
            transport, command = "stdio", "docker"
            args = ["run", "--rm", "-i", *runtime_arguments, identifier, *package_arguments]
        else:
            continue
        selected_package = package
        required_env = _required_env_from_packages([package])
        break

    if selected_package is None:
        remotes = [item for item in raw.get("remotes", []) if isinstance(item, dict)] if isinstance(raw.get("remotes"), list) else []
        remotes.sort(key=lambda item: 0 if item.get("type") == "streamable-http" else 1)
        for remote in remotes:
            remote_url = str(remote.get("url") or "").strip()
            if not remote_url:
                continue
            try:
                _validate_public_https_url(remote_url)
            except UnsafeURLValueError:
                continue
            remote_type = str(remote.get("type") or "streamable-http").lower()
            transport = "sse" if remote_type == "sse" else "http"
            url = remote_url
            remote_headers = remote.get("headers") if isinstance(remote.get("headers"), list) else []
            for header in remote_headers:
                if not isinstance(header, dict):
                    continue
                header_name = str(header.get("name") or "").strip()
                if header_name and header_name not in required_headers:
                    required_headers.append(header_name)
                    headers[header_name] = ""
            break
    if not transport:
        return None
    return {
        "id": server_id,
        "name": name,
        "description": description,
        "category": "官方注册表",
        "market": "mcp_registry",
        "source_label": "MCP Registry",
        "version": version,
        "transport": transport,
        "command": command,
        "args": args,
        "url": url,
        "required_env": required_env,
        "required_headers": required_headers,
        "headers": headers,
        "homepage": homepage,
        "installed": False,
        "installed_id": "",
    }


def _search_mcp_registry(query: str, limit: int, refresh: bool) -> tuple[list[dict[str, Any]], bool]:
    key = f"mcp_registry:{query}:{limit}"
    hit, value = _cache_get(key)
    if hit and not refresh:
        return value, True
    url = _with_query("https://registry.modelcontextprotocol.io/v0.1/servers", limit=limit, search=query or None)
    data = _fetch_json(url)
    rows = data.get("servers") if isinstance(data, dict) else []
    if not isinstance(rows, list):
        rows = []
    items = [item for row in rows if isinstance(row, dict) and (item := _normalise_registry_server(row)) is not None]
    _cache_set(key, items)
    return items, False


def _matches_mcp_query(item: dict[str, Any], query: str) -> bool:
    if not query:
        return True
    needle = query.casefold()
    haystack = " ".join(str(item.get(field) or "") for field in ("id", "name", "description", "category", "homepage"))
    return needle in haystack.casefold()


def search_mcp_market(
    db: Any,
    query: str = "",
    source: str = "all",
    limit: int = 24,
    refresh: bool = False,
) -> dict[str, Any]:
    """合并内置 MCP 模板与官方 MCP Registry 实时检索。"""
    query = str(query or "").strip()
    source_key = str(source or "all").strip().lower().replace("-", "_")
    source_key = {"official": "registry", "mcp_registry": "registry", "modelcontextprotocol": "registry"}.get(source_key, source_key)
    if source_key not in ("all", "curated", "registry"):
        raise ValueError("未知 MCP 市场来源")
    try:
        limit = max(1, min(100, int(limit)))
    except (TypeError, ValueError) as exc:
        raise ValueError("limit 必须是整数") from exc

    warnings: list[str] = []
    statuses: dict[str, dict[str, Any]] = {}
    items: list[dict[str, Any]] = []
    cache_flags: list[bool] = []
    if source_key in ("all", "curated"):
        curated = [copy.deepcopy(item) for item in CURATED_MCP_SERVERS if _matches_mcp_query(item, query)]
        items.extend(curated)
        statuses["curated"] = _source_status(True, status="offline", count=len(curated))
    if source_key in ("all", "registry"):
        try:
            remote_items, cached = _search_mcp_registry(query, limit, refresh)
            items.extend(remote_items)
            cache_flags.append(cached)
            statuses["registry"] = _source_status(True, status="cached" if cached else "ok", count=len(remote_items))
        except Exception as exc:
            statuses["registry"] = _source_status(False, status="error", error=f"{type(exc).__name__}: {exc}")
            warnings.append(f"MCP Registry 检索失败：{exc}")
            cache_flags.append(False)

    installed_ids: set[str] = set()
    try:
        from modules import mcp_skills_hub as hub

        for server in hub.list_mcp_servers(db):
            server_id = str(server.get("id") or "")
            if server_id:
                installed_ids.add(server_id)
    except Exception as exc:
        warnings.append(f"读取本机 MCP 注册表失败：{exc}")
    for item in items:
        item["installed"] = item["id"] in installed_ids
        item["installed_id"] = item["id"] if item["installed"] else ""

    deduped: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in items:
        if item["id"] in seen:
            continue
        seen.add(item["id"])
        deduped.append(item)
    total = len(deduped)
    return {
        "items": deduped[:limit],
        "total": total,
        "sources": statuses,
        "source_status": copy.deepcopy(statuses),
        "warnings": warnings,
        "cached": bool(not cache_flags or all(cache_flags)),
    }


def _string_map(value: object, field: str) -> dict[str, str]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError(f"{field} 必须是对象")
    result: dict[str, str] = {}
    for key, item in value.items():
        if not isinstance(key, str) or not key.strip():
            raise ValueError(f"{field} 的键必须是非空字符串")
        if item is None or isinstance(item, (dict, list)):
            raise ValueError(f"{field} 的值必须是字符串")
        result[key] = str(item)
    return result


def install_market_mcp(
    db: Any,
    payload: dict[str, Any],
    home_dir: str | Path = HOME_DIR,
    app_root: str | Path = APP_ROOT,
) -> dict[str, Any]:
    """校验市场 MCP 配置并写入统一注册表，按需同步到 CLI。"""
    if not isinstance(payload, dict):
        raise ValueError("payload 必须是字典")
    data = copy.deepcopy(payload)
    server_id = str(data.get("id") or "").strip()
    if not server_id:
        raise ValueError("MCP 市场条目缺少 id")
    transport = str(data.get("transport") or "stdio").lower()
    if transport not in ("stdio", "sse", "http"):
        raise ValueError("MCP transport 必须是 stdio、sse 或 http")
    if transport != "stdio":
        url = str(data.get("url") or "").strip()
        _validate_public_https_url(url)

    env = _string_map(data.get("env"), "env")
    headers = _string_map(data.get("headers"), "headers")
    for spec in data.get("required_env") or []:
        if isinstance(spec, dict) and spec.get("name"):
            env.setdefault(str(spec["name"]), "")
    for spec in data.get("required_headers") or []:
        name = str(spec.get("name") if isinstance(spec, dict) else spec or "").strip()
        if name:
            headers.setdefault(name, "")
    data["env"] = env
    data["headers"] = headers

    try:
        from modules import mcp_skills_hub as hub
    except ImportError as exc:
        raise MarketplaceError("MCP 配置中心不可用") from exc
    server = hub.upsert_mcp_server(db, data)
    sync = None
    if data.get("sync_now") is True:
        sync = hub.sync_mcp_to_clis(
            db,
            targets=data.get("targets"),
            home_dir=home_dir,
            app_root=app_root,
        )
    return {"ok": True, "server": server, "sync": sync}


__all__ = [
    "CURATED_SKILLS",
    "CURATED_MCP_SERVERS",
    "CACHE_TTL_SECONDS",
    "ZIP_DOWNLOAD_LIMIT",
    "ZIP_MAX_FILES",
    "ZIP_MAX_TOTAL_SIZE",
    "MarketplaceError",
    "UnsafeURLValueError",
    "UnsafeArchiveError",
    "clear_market_cache",
    "search_skill_market",
    "inspect_github_skill_repo",
    "preview_market_skill",
    "install_market_skill",
    "search_mcp_market",
    "install_market_mcp",
    "_validate_public_https_url",
    "_safe_extract_zip",
]
