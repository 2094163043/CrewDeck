"""多端客户端发布清单、Tauri 更新协议与 GitHub 本地镜像。

本模块只通过既有 settings 表保存配置，不改变数据库结构；路由注册保持薄入口。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse

from .config import DATA_DIR

CONFIG_KEY = "client_release_config"
STANDARD_PLATFORMS = ("windows", "macos", "linux", "android", "ios", "harmony")
MIRROR_MODES = ("local", "github_mirror", "github_redirect")
MAX_ASSET_BYTES = 200 * 1024 * 1024
GITHUB_API_LATEST = "https://api.github.com/repos/{repo}/releases/latest"
GITHUB_ASSET_HOSTS = {"github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com",
                      "github-releases.githubusercontent.com"}
DEFAULT_CONFIG: dict[str, Any] = {
    "github_repo": "",
    "mirror_mode": "github_mirror",
    "auto_sync_assets": True,
    "ios_testflight_url": "",
    "harmony_store_url": "",
}
_SEMVER_RE = re.compile(
    r"^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)
_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_FORMATS = {
    ".exe": ("windows", "exe"),
    ".msi": ("windows", "msi"),
    ".nsis.zip": ("windows", "nsis.zip"),
    ".dmg": ("macos", "dmg"),
    ".pkg": ("macos", "pkg"),
    ".app.tar.gz": ("macos", "app.tar.gz"),
    ".tar.gz": ("linux", "tar.gz"),
    ".appimage.tar.gz": ("linux", "appimage.tar.gz"),
    ".appimage": ("linux", "appimage"),
    ".deb": ("linux", "deb"),
    ".rpm": ("linux", "rpm"),
    ".apk": ("android", "apk"),
    ".aab": ("android", "aab"),
    ".ipa": ("ios", "ipa"),
    ".hap": ("harmony", "hap"),
    ".hsp": ("harmony", "hsp"),
}
# 用户安装包与 Tauri 自动更新归档的格式集合；更新归档不能作为默认下载。
_UPDATER_FORMATS = frozenset({"app.tar.gz", "appimage.tar.gz", "nsis.zip"})
# 各平台默认安装包格式优先级，越靠前越优先。
_FORMAT_PRIORITY = {
    "windows": ("exe", "msi"),
    "macos": ("dmg", "pkg"),
    "linux": ("appimage", "deb", "rpm", "tar.gz"),
    "android": ("apk", "aab"),
}
# 各平台默认架构优先级，越靠前越优先。
_ARCH_PRIORITY = {
    "macos": ("aarch64", "x86_64"),
    "windows": ("x86_64", "aarch64"),
    "linux": ("x86_64", "aarch64"),
}
# 客户端与清单中的架构别名统一映射，避免同架构因命名差异被漏选。
_ARCH_ALIASES = {
    "x64": "x86_64", "amd64": "x86_64", "x86_64": "x86_64",
    "arm64": "aarch64", "aarch64": "aarch64", "arm64-v8a": "aarch64",
    "x86": "x86", "i386": "x86", "i686": "x86",
    "armeabi-v7a": "armeabi-v7a",
}
_ARCH_WILDCARDS = frozenset({"", "universal", "all", "any", "unknown"})
# Tauri updater 同版本下的格式优先级。
_TAURI_FORMAT_PRIORITY = {
    "windows": ("exe", "nsis.zip", "msi"),
    "darwin": ("app.tar.gz",),
    "linux": ("appimage", "appimage.tar.gz"),
}
_FORMAT_PLATFORM = {fmt: platform for platform, fmt in _FORMATS.values()}
# 按后缀长度从长到短匹配，避免 .app.tar.gz 被更短的 .tar.gz 抢先识别。
_CLASSIFY_SUFFIXES = tuple(sorted(_FORMATS, key=len, reverse=True))
_FETCH_ERRORS = (OSError, httpx.HTTPError)


class AssetTooLarge(ValueError):
    """下载内容超过允许的单个文件大小。"""


def default_releases_dir() -> Path:
    """按环境变量或共享数据目录确定镜像位置。"""
    override = os.environ.get("TAILAI_CLIENT_RELEASES_DIR")
    return Path(override).expanduser() if override else Path(DATA_DIR) / "client-releases"


def _version_parts(value: str) -> tuple[tuple[int, int, int], tuple[tuple[int, Any], ...]]:
    if not isinstance(value, str):
        raise ValueError("版本号必须是字符串")
    if value != value.strip():
        raise ValueError("版本号不能包含首尾空白")
    match = _SEMVER_RE.fullmatch(value)
    if not match:
        raise ValueError(f"非法语义化版本号: {value!r}")
    core = tuple(int(match.group(i)) for i in (1, 2, 3))
    prerelease: list[tuple[int, Any]] = []
    if match.group(4):
        for item in match.group(4).split("."):
            if item.isdigit():
                if len(item) > 1 and item.startswith("0"):
                    raise ValueError("语义化版本预发布段不能有前导零")
                prerelease.append((0, int(item)))
            else:
                prerelease.append((1, item))
    return core, tuple(prerelease)


def compare_versions(a: str, b: str) -> int:
    """安全比较 SemVer，返回 -1/0/1，忽略构建元数据。"""
    core_a, pre_a = _version_parts(a)
    core_b, pre_b = _version_parts(b)
    if core_a != core_b:
        return 1 if core_a > core_b else -1
    if not pre_a or not pre_b:
        return (1 if pre_b else 0) - (1 if pre_a else 0)
    for left, right in zip(pre_a, pre_b):
        if left == right:
            continue
        if left[0] != right[0]:
            return 1 if left[0] > right[0] else -1
        return 1 if left[1] > right[1] else -1
    return (len(pre_a) > len(pre_b)) - (len(pre_a) < len(pre_b))


def _validate_repo(repo: Any, *, allow_empty: bool = True) -> str:
    value = str(repo or "").strip()
    if not value and allow_empty:
        return ""
    if not _REPO_RE.fullmatch(value) or any(part in (".", "..") for part in value.split("/")):
        raise ValueError("github_repo 必须为 owner/repo 格式")
    return value


def _https_url(value: Any, field: str, *, allow_empty: bool = True) -> str:
    value = str(value or "").strip()
    if not value and allow_empty:
        return ""
    parsed = urlsplit(value)
    if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.password:
        raise ValueError(f"{field} 仅允许可信 https:// 地址")
    return value


def _safe_filename(value: Any) -> str:
    value = str(value or "")
    if (not _FILENAME_RE.fullmatch(value) or ".." in value or "/" in value or "\\" in value
            or value in (".", "..")):
        raise ValueError("filename 含非法路径字符")
    return value


def _empty_manifest() -> dict[str, Any]:
    return {"version": "0.0.0", "pub_date": "", "notes": "",
            "min_supported_version": "0.0.0", "platforms": {}}


def validate_config(raw: Any) -> dict[str, Any]:
    """合并配置并拒绝非法枚举、仓库名与非 HTTPS 商店链接。"""
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ValueError("配置必须是 JSON 对象")
    merged = dict(DEFAULT_CONFIG)
    merged.update(raw)
    mode = merged.get("mirror_mode")
    if mode not in MIRROR_MODES:
        raise ValueError("mirror_mode 仅支持 local、github_mirror、github_redirect")
    if not isinstance(merged.get("auto_sync_assets"), bool):
        raise ValueError("auto_sync_assets 必须是布尔值")
    return {
        "github_repo": _validate_repo(merged.get("github_repo")),
        "mirror_mode": mode,
        "auto_sync_assets": merged["auto_sync_assets"],
        "ios_testflight_url": _https_url(merged.get("ios_testflight_url"), "ios_testflight_url"),
        "harmony_store_url": _https_url(merged.get("harmony_store_url"), "harmony_store_url"),
    }


def validate_manifest(raw: Any) -> dict[str, Any]:
    """校验并规范化清单，特别阻止文件名和远程地址变成路径或恶意链接。"""
    if not isinstance(raw, dict):
        raise ValueError("发布清单必须是 JSON 对象")
    manifest = _empty_manifest()
    manifest["version"] = str(raw.get("version") or "0.0.0")
    manifest["min_supported_version"] = str(raw.get("min_supported_version") or "0.0.0")
    _version_parts(manifest["version"])
    _version_parts(manifest["min_supported_version"])
    for field in ("pub_date", "notes"):
        manifest[field] = str(raw.get(field) or "")
    platforms = raw.get("platforms")
    if not isinstance(platforms, dict):
        raise ValueError("platforms 必须是 JSON 对象")
    for platform, entry in platforms.items():
        if platform not in STANDARD_PLATFORMS or not isinstance(entry, dict):
            raise ValueError("清单包含未知平台或非法平台数据")
        clean = {
            # 无产物平台必须显式声明版本，避免从全局版本误继承出商店更新。
            "version": str(entry.get("version") or (manifest["version"] if entry.get("artifacts") else "0.0.0")),
            "notes": str(entry.get("notes") if entry.get("notes") is not None else manifest["notes"]),
            "pub_date": str(entry.get("pub_date") or manifest["pub_date"]),
            "store_url": _https_url(entry.get("store_url"), f"{platform}.store_url"),
            "artifacts": [],
        }
        _version_parts(clean["version"])
        artifacts = entry.get("artifacts", [])
        if not isinstance(artifacts, list):
            raise ValueError(f"{platform}.artifacts 必须是数组")
        for artifact in artifacts:
            if not isinstance(artifact, dict):
                raise ValueError("更新产物必须是 JSON 对象")
            item = dict(artifact)
            item["filename"] = _safe_filename(item.get("filename"))
            item["arch"] = str(item.get("arch") or "")
            item["format"] = str(item.get("format") or "").lower()
            item["notes"] = str(item.get("notes") or "")
            item["pub_date"] = str(item.get("pub_date") or clean["pub_date"])
            item["signature"] = str(item.get("signature") or "")
            item["id"] = str(item.get("id") or "")
            item["tauri_target"] = str(item.get("tauri_target") or "")
            item["updater_url"] = str(item.get("updater_url") or "")
            item["remote_url"] = _https_url(item.get("remote_url"), "remote_url")
            size = item.get("size", 0)
            if isinstance(size, bool) or not isinstance(size, int) or size < 0:
                raise ValueError("产物 size 必须为非负整数")
            item["size"] = size
            digest = item.get("sha256", "")
            if digest and not _SHA256_RE.fullmatch(str(digest)):
                raise ValueError("产物 sha256 格式非法")
            item["sha256"] = str(digest).lower()
            item["local_cached"] = bool(item.get("local_cached"))
            clean["artifacts"].append(item)
        manifest["platforms"][platform] = clean
    return manifest


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _normalize_arch(value: Any) -> str:
    """归一化架构别名；通配或无法识别的架构统一返回空串。"""
    normalized = str(value or "").strip().lower()
    if normalized in _ARCH_WILDCARDS:
        return ""
    return _ARCH_ALIASES.get(normalized, "")


def _arch_matches(client_arch: Any, artifact_arch: Any) -> bool:
    """判断客户端与产物架构是否兼容，空值和通配架构匹配任意产物。"""
    client = _normalize_arch(client_arch)
    artifact = _normalize_arch(artifact_arch)
    return not client or not artifact or client == artifact


def _arch(filename: str) -> str:
    name = filename.lower()
    if re.search(r"(?:^|[._-])(x86_64|amd64|x64)(?:[._-]|$)", name):
        return "x86_64"
    if re.search(r"(?:^|[._-])(aarch64|arm64)(?:[._-]|$)", name):
        return "aarch64"
    return ""


def _classify(filename: str) -> tuple[str, str] | None:
    lower = filename.lower()
    for suffix in _CLASSIFY_SUFFIXES:
        if lower.endswith(suffix):
            return _FORMATS[suffix]
    return None


def _artifact_format(artifact: dict[str, Any]) -> str:
    fmt = str(artifact.get("format") or "").strip().lower()
    if fmt:
        return fmt
    classified = _classify(str(artifact.get("filename") or ""))
    return classified[1] if classified else ""


def _is_updater_only(artifact: dict[str, Any]) -> bool:
    """纯 Tauri 自动更新归档只能用于更新，不能当作面向用户的安装包。"""
    return _artifact_format(artifact) in _UPDATER_FORMATS


def _version_key(value: str) -> tuple[tuple[int, int, int], int, tuple[tuple[int, Any], ...]]:
    """SemVer 升序键：正式版高于同版本预发布版，供 max() 使用。"""
    core, prerelease = _version_parts(value)
    return core, 0 if prerelease else 1, prerelease


def _rank(value: str, order: tuple[str, ...]) -> int:
    return order.index(value) if value in order else len(order)


def _tauri_sort_key(target: str, artifact: dict[str, Any], fallback_version: str) -> tuple[Any, ...]:
    """Tauri 更新包排序：先版本，再同版本下的更新格式优先级。"""
    fmt = _artifact_format(artifact)
    return (_version_key(artifact.get("version") or fallback_version),
            -_rank(fmt, _TAURI_FORMAT_PRIORITY.get(target, ())))


def _atomic_write(path: Path, data: bytes) -> None:
    """同目录临时文件加原子替换，避免下载中断留下半个可执行文件。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=".download-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_name, path)
    finally:
        if os.path.exists(temp_name):
            os.unlink(temp_name)


class ClientReleaseService:
    """共享核心：配置、清单、下载与同步逻辑均由路由和测试复用。"""

    def __init__(self, db: Any, releases_dir: Path | str | None = None,
                 http_fetcher: Callable[..., bytes] | None = None) -> None:
        self.db = db
        self.releases_dir = Path(releases_dir).expanduser() if releases_dir is not None else default_releases_dir()
        self.manifest_path = self.releases_dir / "manifest.json"
        self.http_fetcher = http_fetcher or self._default_fetcher

    @staticmethod
    def _validate_official_url(url: str, *, api_only: bool = False) -> None:
        parsed = urlsplit(url)
        allowed = (parsed.scheme == "https" and parsed.hostname == "api.github.com" and not parsed.username
                   and not parsed.password and not parsed.port)
        if not api_only:
            allowed = (parsed.scheme == "https" and parsed.hostname in GITHUB_ASSET_HOSTS
                       and not parsed.username and not parsed.password
                       and parsed.port in (None, 443))
        if not allowed:
            raise ValueError("拒绝访问非 GitHub 官方远程地址")

    @staticmethod
    def _default_fetcher(url: str, *, max_bytes: int = MAX_ASSET_BYTES) -> bytes:
        headers = {"Accept": "application/vnd.github+json", "User-Agent": "TailAI-Hub-Client-Releases"}
        with httpx.Client(timeout=httpx.Timeout(60.0, connect=10.0), follow_redirects=False) as client:
            current = url
            # 官方 CDN 重定向逐跳复核，防止合法 GitHub 地址跳转到内网或其他主机。
            for _ in range(6):
                ClientReleaseService._validate_official_url(
                    current, api_only=urlsplit(current).hostname == "api.github.com")
                with client.stream("GET", current, headers=headers) as response:
                    if response.is_redirect:
                        location = response.headers.get("location", "")
                        current = str(response.url.join(location))
                        continue
                    response.raise_for_status()
                    content_length = int(response.headers.get("content-length") or 0)
                    if content_length > max_bytes:
                        raise AssetTooLarge("远程文件超过大小限制")
                    chunks = bytearray()
                    for chunk in response.iter_bytes():
                        chunks.extend(chunk)
                        if len(chunks) > max_bytes:
                            raise AssetTooLarge("远程文件超过大小限制")
                    return bytes(chunks)
        raise ValueError("GitHub 重定向次数过多")

    def get_config(self) -> dict[str, Any]:
        return validate_config(self.db.get_setting(CONFIG_KEY, DEFAULT_CONFIG))

    def set_config(self, raw: Any) -> dict[str, Any]:
        config = validate_config({**self.get_config(), **(raw if isinstance(raw, dict) else {})})
        self.db.set_setting(CONFIG_KEY, config)
        return config

    def load_manifest(self) -> dict[str, Any]:
        if not self.manifest_path.exists():
            return _empty_manifest()
        try:
            return validate_manifest(json.loads(self.manifest_path.read_text(encoding="utf-8")))
        except (OSError, ValueError, TypeError):
            # 损坏清单不公开给下载端，也不影响其他既有接口。
            return _empty_manifest()

    def save_manifest(self, raw: Any) -> dict[str, Any]:
        manifest = validate_manifest(raw)
        _atomic_write(self.manifest_path, json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))
        return manifest

    def artifact_path(self, platform: str, filename: str) -> Path:
        if platform not in STANDARD_PLATFORMS:
            raise HTTPException(status_code=400, detail="非法客户端平台")
        try:
            filename = _safe_filename(filename)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="非法下载文件名") from exc
        path = self.releases_dir / platform / filename
        # 即使平台目录被替换成符号链接，也绝不能读出镜像目录之外的文件。
        try:
            path.resolve().relative_to(self.releases_dir.resolve())
        except ValueError as exc:
            raise HTTPException(status_code=404, detail="文件不存在") from exc
        return path

    def find_artifact(self, platform: str, filename: str, manifest: dict[str, Any] | None = None) -> dict[str, Any] | None:
        entry = (manifest or self.load_manifest()).get("platforms", {}).get(platform, {})
        return next((item for item in entry.get("artifacts", []) if item["filename"] == filename), None)

    def _is_cached(self, platform: str, artifact: dict[str, Any]) -> bool:
        path = self.artifact_path(platform, artifact["filename"])
        if not path.is_file():
            return False
        expected = artifact.get("sha256")
        if expected:
            try:
                digest = hashlib.sha256()
                with path.open("rb") as handle:
                    for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                        digest.update(chunk)
                return digest.hexdigest() == expected
            except OSError:
                return False
        return True

    def download_url(self, request: Request, platform: str, artifact: dict[str, Any]) -> str:
        if self._is_cached(platform, artifact):
            return f"{str(request.base_url).rstrip('/')}/api/client/download/{platform}/{quote(artifact['filename'])}"
        return artifact.get("remote_url") or ""

    @staticmethod
    def _latest(entry: dict[str, Any], platform: str | None = None) -> dict[str, Any] | None:
        """按版本、安装包优先、平台格式与默认架构选出默认产物。"""
        artifacts = entry.get("artifacts", [])
        if not artifacts:
            return None
        fallback = entry.get("version") or "0.0.0"

        def sort_key(item: dict[str, Any]) -> tuple[Any, ...]:
            fmt = _artifact_format(item)
            resolved = platform or _FORMAT_PLATFORM.get(fmt, "")
            return (
                _version_key(item.get("version") or fallback),
                0 if fmt not in _UPDATER_FORMATS else -1,  # installer 优先于 updater-only
                -_rank(fmt, _FORMAT_PRIORITY.get(resolved, ())),
                -_rank(_normalize_arch(item.get("arch")), _ARCH_PRIORITY.get(resolved, ())),
            )

        return max(artifacts, key=sort_key)

    def release_query(self, request: Request, platform: str | None = None,
                      current_version: str | None = None, arch: str | None = None) -> dict[str, Any]:
        manifest = self.load_manifest()
        if platform is not None and platform not in STANDARD_PLATFORMS:
            raise HTTPException(status_code=400, detail="非法客户端平台")
        if current_version:
            try:
                _version_parts(current_version)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail="current_version 格式非法") from exc
        config = self.get_config()
        platforms: dict[str, Any] = {}
        for name in STANDARD_PLATFORMS:
            entry = manifest.get("platforms", {}).get(name, {})
            all_artifacts = entry.get("artifacts", [])
            requested_arch = _normalize_arch(arch)
            candidates = [a for a in all_artifacts if _arch_matches(requested_arch, a.get("arch"))]
            # 未知或无法归一化的机型不参与精确筛选，回退到平台全部产物选择默认最新包。
            if arch and not requested_arch and not candidates:
                candidates = list(all_artifacts)
            latest = self._latest({**entry, "artifacts": candidates}, name)
            store_url = entry.get("store_url") or ""
            if name == "ios":
                store_url = config["ios_testflight_url"] or store_url
            elif name == "harmony":
                store_url = config["harmony_store_url"] or store_url
            platform_version = (latest.get("version") or entry.get("version") or "") if latest else ""
            # 纯商店平台没有产物时，仍保留清单明确发布的非零版本供客户端判断更新。
            if (not latest and not all_artifacts and store_url
                    and _version_parts(entry.get("version") or "0.0.0")[0] != (0, 0, 0)):
                platform_version = entry.get("version") or ""
            if latest:
                platform_notes = latest.get("notes") or entry.get("notes", "")
                platform_pub_date = latest.get("pub_date") or entry.get("pub_date", "")
            elif platform_version:
                # 纯商店平台保留版本时，同时保留清单中的更新说明与发布时间。
                platform_notes = entry.get("notes", "")
                platform_pub_date = entry.get("pub_date", "")
            else:
                platform_notes = ""
                platform_pub_date = ""
            platforms[name] = {
                "version": platform_version,
                "notes": platform_notes,
                "pub_date": platform_pub_date,
                "store_url": store_url,
                "download_url": self.download_url(request, name, latest) if latest else "",
                "artifacts": [
                    {**a,
                     "local_cached": self._is_cached(name, a),
                     "download_url": self.download_url(request, name, a),
                     "kind": "updater" if _is_updater_only(a) else "installer"}
                    for a in candidates
                ],
            }
        result: dict[str, Any] = {"version": manifest["version"], "pub_date": manifest["pub_date"],
                                  "notes": manifest["notes"],
                                  "min_supported_version": manifest["min_supported_version"],
                                  "platforms": platforms, "config": config}
        if platform and current_version:
            platform_entry = platforms[platform]
            latest_version = platform_entry["version"]
            # 复用已补充本地镜像地址、缓存状态与产物类型的平台产物列表。
            artifact = self._latest({"version": latest_version,
                                     "artifacts": platform_entry["artifacts"]}, platform)
            source_entry = manifest.get("platforms", {}).get(platform, {})
            download_url = ((artifact or {}).get("download_url")
                            or platform_entry["download_url"] or "")
            pub_date = ((artifact or {}).get("pub_date") or platform_entry["pub_date"]
                        or source_entry.get("pub_date") or manifest["pub_date"])
            has_update = bool(latest_version) and compare_versions(latest_version, current_version) > 0
            result["update"] = {
                "has_update": has_update,
                "force_update": has_update and compare_versions(current_version, manifest["min_supported_version"]) < 0,
                "latest_version": latest_version,
                "artifact": artifact,
                "download_url": download_url,
                "pub_date": pub_date,
                "store_url": platform_entry["store_url"],
                "notes": platform_entry["notes"],
            }
        return result

    def tauri_latest(self, request: Request, target: str, arch: str | None, current_version: str) -> dict[str, Any] | None:
        platform = {"windows": "windows", "darwin": "macos", "linux": "linux"}.get(target)
        if not platform:
            raise HTTPException(status_code=404, detail="未知 Tauri target")
        if arch is not None:
            arch = _normalize_arch(arch)
            if arch not in ("x86_64", "aarch64"):
                raise HTTPException(status_code=400, detail="非法 Tauri 架构")
        try:
            _version_parts(current_version)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="current_version 格式非法") from exc
        manifest = self.load_manifest()
        candidates = []
        for artifact in manifest.get("platforms", {}).get(platform, {}).get("artifacts", []):
            item_target = artifact.get("tauri_target") or target
            if item_target != target or not _arch_matches(arch, artifact.get("arch")):
                continue
            if not artifact.get("signature"):
                continue
            if compare_versions(artifact.get("version") or manifest["version"], current_version) > 0:
                candidates.append(artifact)
        if not candidates:
            return None
        latest = max(candidates, key=lambda item: _tauri_sort_key(target, item, manifest["version"]))
        remote = latest.get("remote_url") or ""
        if self._is_cached(platform, latest):
            remote = self.download_url(request, platform, latest)
        elif not remote:
            raise HTTPException(status_code=404, detail="更新产物无下载地址")
        return {"version": latest.get("version") or manifest["version"],
                "notes": latest.get("notes") or manifest["notes"],
                "pub_date": latest.get("pub_date") or manifest["pub_date"],
                "url": remote, "signature": latest["signature"]}

    def _fetch(self, url: str, *, max_bytes: int = MAX_ASSET_BYTES) -> bytes:
        parsed = urlsplit(url)
        self._validate_official_url(url, api_only=parsed.hostname == "api.github.com")
        if parsed.hostname == "api.github.com" and not re.fullmatch(r"/repos/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/releases/latest", parsed.path):
            raise ValueError("仅允许访问指定仓库的 GitHub latest Release API")
        data = self.http_fetcher(url, max_bytes=max_bytes)
        if not isinstance(data, bytes):
            raise ValueError("fetcher 必须返回 bytes")
        if len(data) > max_bytes:
            raise AssetTooLarge("远程文件超过大小限制")
        return data

    def _download_asset(self, platform: str, artifact: dict[str, Any], *, download: bool) -> None:
        remote = artifact.get("remote_url") or ""
        if not remote:
            return
        path = self.artifact_path(platform, artifact["filename"])
        if int(artifact.get("size") or 0) > MAX_ASSET_BYTES:
            raise AssetTooLarge("GitHub 声明的文件超过 200MiB 限制")
        expected = artifact.get("sha256")
        if self._is_cached(platform, artifact):
            artifact["local_cached"] = True
            return
        if not download:
            return
        data = self._fetch(remote)
        if len(data) > MAX_ASSET_BYTES:
            raise AssetTooLarge("远程文件超过 200MiB 限制")
        digest = _sha256(data)
        if expected and digest != expected:
            raise ValueError(f"产物 SHA256 校验失败: {artifact['filename']}")
        artifact["sha256"] = digest
        artifact["size"] = len(data)
        _atomic_write(path, data)
        artifact["local_cached"] = True

    def sync_github(self, repo: str | None = None) -> dict[str, Any]:
        """同步最新 Release；所有网络访问均通过可注入 fetcher，便于离线测试。"""
        config = self.get_config()
        repo = _validate_repo(repo if repo is not None else config["github_repo"], allow_empty=False)
        if repo != config["github_repo"]:
            config["github_repo"] = repo
            self.db.set_setting(CONFIG_KEY, config)
        release = json.loads(self._fetch(GITHUB_API_LATEST.format(repo=repo), max_bytes=2 * 1024 * 1024))
        if not isinstance(release, dict) or not isinstance(release.get("assets"), list):
            raise ValueError("GitHub Release 响应格式非法")
        assets = []
        for asset in release["assets"]:
            if not isinstance(asset, dict):
                continue
            filename = _safe_filename(asset.get("name") or asset.get("filename") or "")
            item = {"id": str(asset.get("id") or ""), "filename": filename,
                    "size": int(asset.get("size") or 0), "remote_url": _https_url(asset.get("browser_download_url"), "remote_url"),
                    "sha256": str(asset.get("digest") or "").removeprefix("sha256:").lower()}
            if item["sha256"] and not _SHA256_RE.fullmatch(item["sha256"]):
                raise ValueError("GitHub 产物摘要格式非法")
            self._validate_official_url(item["remote_url"])
            assets.append(item)
        by_name = {item["filename"]: item for item in assets}
        embedded = next((item for item in assets if item["filename"] == "releases-manifest.json"), None)
        if embedded:
            raw = json.loads(self._fetch(embedded["remote_url"], max_bytes=2 * 1024 * 1024))
            manifest = validate_manifest(raw)
            for entry in manifest["platforms"].values():
                # 内嵌清单以本次 Release 实际资产为同步范围，避免拉取已下架或第三方文件。
                entry["artifacts"] = [a for a in entry.get("artifacts", []) if a["filename"] in by_name]
                for artifact in entry["artifacts"]:
                    source = by_name[artifact["filename"]]
                    if source:
                        artifact.update({key: source[key] for key in ("id", "size", "remote_url")})
                        if source["sha256"]:
                            if artifact["sha256"] and artifact["sha256"] != source["sha256"]:
                                raise ValueError("清单与 GitHub 产物 SHA256 不一致")
                            artifact["sha256"] = source["sha256"]
                    artifact["version"] = artifact.get("version") or manifest["version"]
        else:
            manifest = _empty_manifest()
            signatures: dict[str, str] = {}
            for item in assets:
                if item["filename"].endswith(".sig"):
                    content = self._fetch(item["remote_url"], max_bytes=64 * 1024)
                    signatures[item["filename"][:-4]] = content.decode("utf-8").strip()
            for item in assets:
                classified = _classify(item["filename"])
                if not classified:
                    continue
                platform, fmt = classified
                entry = manifest["platforms"].setdefault(platform, {
                    "version": "", "notes": "",
                    "pub_date": "", "store_url": "", "artifacts": [],
                })
                entry["artifacts"].append({
                    **item, "version": "", "notes": "",
                    "pub_date": "", "arch": _arch(item["filename"]),
                    "format": fmt, "signature": signatures.get(item["filename"], ""),
                    "updater_url": "", "local_cached": False, "tauri_target": "",
                })
        version = str(release.get("tag_name") or manifest["version"]).removeprefix("v")
        manifest["version"] = version
        _version_parts(version)
        if not manifest["pub_date"]:
            manifest["pub_date"] = str(release.get("published_at") or _utc_now())
        if not manifest["notes"]:
            manifest["notes"] = str(release.get("body") or release.get("name") or "")
        for platform, entry in manifest["platforms"].items():
            entry["version"] = str(entry.get("version") or version)
            entry["pub_date"] = entry.get("pub_date") or manifest["pub_date"]
            entry["notes"] = entry.get("notes") or manifest["notes"]
            for artifact in entry["artifacts"]:
                artifact["version"] = artifact.get("version") or entry["version"]
                artifact["pub_date"] = artifact.get("pub_date") or entry["pub_date"]
                artifact["notes"] = artifact.get("notes") or entry["notes"]
                if platform in ("windows", "macos", "linux"):
                    target = {"windows": "windows", "macos": "darwin", "linux": "linux"}[platform]
                    if not artifact.get("tauri_target"):
                        artifact["tauri_target"] = target
                    artifact["updater_url"] = f"/api/client/tauri-updater/{target}/{artifact.get('arch') or 'x86_64'}/{{current_version}}"
                self._download_asset(platform, artifact, download=config["auto_sync_assets"])
        manifest = self.save_manifest(manifest)
        return {"manifest": manifest, "github_repo": repo, "synced_assets": sum(
            bool(a["local_cached"]) for entry in manifest["platforms"].values() for a in entry["artifacts"])}


def _json_body(raw: bytes) -> dict[str, Any]:
    try:
        value = json.loads(raw)
    except (ValueError, UnicodeDecodeError) as exc:
        raise HTTPException(status_code=400, detail="请求必须是合法 JSON") from exc
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail="请求必须是 JSON 对象")
    return value


def register_client_release_routes(app: FastAPI, db: Any, releases_dir: Path | str | None = None,
                                  http_fetcher: Callable[..., bytes] | None = None) -> ClientReleaseService:
    """薄注册入口；认证与同源校验沿用 http_routes 的全局中间件。"""
    service = ClientReleaseService(db, releases_dir, http_fetcher)

    @app.api_route("/api/client/releases", methods=["GET", "HEAD"])
    async def client_releases(request: Request):
        if request.method == "HEAD":
            return Response(headers={"Content-Type": "application/json"})
        return service.release_query(request, request.query_params.get("platform"),
                                     request.query_params.get("current_version"), request.query_params.get("arch"))

    @app.api_route("/api/client/tauri-updater/latest.json", methods=["GET", "HEAD"])
    async def client_tauri_static(request: Request):
        # 静态端点必须先于动态端点注册；空清单也返回稳定的空 platforms 对象。
        manifest = service.load_manifest()
        payload = {"version": manifest["version"], "notes": manifest["notes"],
                   "pub_date": manifest["pub_date"], "platforms": {}}
        for platform, target in (("windows", "windows"), ("macos", "darwin"), ("linux", "linux")):
            best: dict[str, dict[str, Any]] = {}
            for artifact in manifest.get("platforms", {}).get(platform, {}).get("artifacts", []):
                if (artifact.get("tauri_target") or target) != target or not artifact.get("signature"):
                    continue
                key = f"{target}-{artifact.get('arch') or 'x86_64'}"
                previous = best.get(key)
                # 同版本时按 Tauri 更新格式优先级挑选，避免任意产物抢占。
                if previous is None or (_tauri_sort_key(target, artifact, manifest["version"])
                                        > _tauri_sort_key(target, previous, manifest["version"])):
                    best[key] = artifact
            for key, artifact in best.items():
                url = service.download_url(request, platform, artifact)
                if not url:
                    continue
                payload["platforms"][key] = {"version": artifact.get("version") or manifest["version"],
                                            "signature": artifact["signature"], "url": url}
        if request.method == "HEAD":
            return Response(headers={"Content-Type": "application/json"})
        return payload

    @app.api_route("/api/client/tauri-updater/{target}/{arch}/{current_version}", methods=["GET", "HEAD"])
    async def client_tauri_updater(request: Request, target: str, arch: str, current_version: str):
        payload = service.tauri_latest(request, target, arch, current_version)
        if payload is None:
            return Response(status_code=204)
        if request.method == "HEAD":
            return Response(headers={"Content-Type": "application/json"})
        return payload

    @app.api_route("/api/client/download/{platform}/{filename}", methods=["GET", "HEAD"])
    async def client_download(request: Request, platform: str, filename: str):
        # 校验必须在读取文件和重定向之前完成，路径穿越统一返回 400。
        path = service.artifact_path(platform, filename)
        if path.is_file():
            artifact = service.find_artifact(platform, filename)
            if artifact and artifact.get("sha256") and not service._is_cached(platform, artifact):
                return JSONResponse(status_code=404, content={"detail": "本地文件校验失败"})
            headers = {"X-Content-SHA256": artifact.get("sha256", "")} if artifact else {}
            if request.method == "HEAD":
                return Response(headers=headers)
            return FileResponse(path, media_type="application/octet-stream", filename=filename, headers=headers)
        artifact = service.find_artifact(platform, filename)
        remote = artifact.get("remote_url") if artifact else ""
        if remote and service.get_config()["mirror_mode"] != "local":
            return RedirectResponse(url=_https_url(remote, "remote_url", allow_empty=False), status_code=302)
        return JSONResponse(status_code=404, content={"detail": "文件不存在"})

    @app.get("/api/client/config")
    async def client_config_get():
        return service.get_config()

    @app.post("/api/client/config")
    async def client_config_post(request: Request):
        try:
            return service.set_config(_json_body(await request.body()))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/client/sync-github")
    async def client_sync_github(request: Request):
        body = _json_body(await request.body())
        try:
            return await asyncio.to_thread(service.sync_github, body.get("github_repo"))
        except _FETCH_ERRORS as exc:
            raise HTTPException(status_code=502, detail=f"同步 GitHub 失败: {exc}") from exc
        except AssetTooLarge as exc:
            raise HTTPException(status_code=413, detail=str(exc)) from exc
        except (ValueError, TypeError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/client/manifest")
    async def client_manifest_post(request: Request):
        try:
            manifest = service.save_manifest(_json_body(await request.body()))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True, "manifest": manifest}

    return service

