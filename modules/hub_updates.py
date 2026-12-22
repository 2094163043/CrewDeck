"""Hub 服务端新版本检测与配置管理。

本模块只通过既有 settings 表保存配置，不改变数据库结构；
对外路由保持薄入口，认证沿用 http_routes 的全局中间件。
"""
from __future__ import annotations

import asyncio
import inspect
import json
import os
import re
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request

from . import client_releases as cr

DEFAULT_HUB_UPDATE_REPO = "2094163043/CrewDeck"
DEFAULT_CHECK_INTERVAL_SEC = 21600
SETTING_KEY = "hub_update_config"

GITHUB_API_LATEST = "https://api.github.com/repos/{repo}/releases/latest"
GITHUB_WEB_LATEST = "https://github.com/{repo}/releases/latest"
GITHUB_WEB_PREFIX = "https://github.com/"
REQUEST_TIMEOUT_SEC = 8.0
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
MAX_NOTES_CHARS = 1200
MAX_NOTES_LINES = 12
USER_AGENT = "CrewDeck-Hub-Updater"
ACCEPT_HEADER = "application/vnd.github+json"

UPGRADE_COMMANDS: dict[str, str] = {
    "script": "bash scripts/upgrade.sh",
    "git": "git pull --ff-only && .venv/bin/pip install -r requirements.txt",
    "docker": "docker compose pull && docker compose up -d",
}

_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_TRUE_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_VALUES = frozenset({"0", "false", "no", "off"})


class _GitHubHttpError(Exception):
    """默认抓取器遇到非 200 响应时抛出的内部异常。"""

    def __init__(self, status_code: int) -> None:
        super().__init__(f"GitHub API HTTP {status_code}")
        self.status_code = status_code


class _ReleaseIgnored(ValueError):
    """远端最新 Release 为草稿或预发布版本，需要忽略。"""


def _default_root_dir() -> Path:
    """默认项目根目录取代码所在项目根，确保测试隔离根也能读到 VERSION。"""
    try:
        from .config import BUNDLE_ROOT

        return Path(BUNDLE_ROOT)
    except Exception:
        return Path(__file__).resolve().parents[1]


def _clean_version(value: Any) -> str:
    """清理版本号首尾空白并移除单个前缀 v/V。"""
    text = str(value or "").strip()
    if text[:1] in ("v", "V"):
        text = text[1:].strip()
    return text


def get_local_hub_version(root_dir: str | Path) -> str:
    """读取本地 VERSION；缺失时只读尝试 git describe，最终回退 0.0.0。"""
    root = Path(root_dir)
    version_file = root / "VERSION"
    try:
        if version_file.is_file():
            text = _clean_version(version_file.read_text(encoding="utf-8", errors="ignore"))
            if text:
                return text
    except OSError:
        pass
    try:
        env = dict(os.environ)
        # 禁止 git 为可选操作加锁，保证检测过程只读安全。
        env["GIT_OPTIONAL_LOCKS"] = "0"
        proc = subprocess.run(
            ["git", "describe", "--tags", "--abbrev=0"],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
            env=env,
        )
        if proc.returncode == 0:
            text = _clean_version(proc.stdout)
            if text:
                return text
    except (OSError, subprocess.SubprocessError, ValueError):
        pass
    return "0.0.0"


def _is_container_environment() -> bool:
    """检测当前进程是否运行在 Docker/containerd 容器中。"""
    try:
        if Path("/.dockerenv").exists():
            return True
    except OSError:
        pass
    try:
        cgroup = Path("/proc/1/cgroup").read_text(encoding="utf-8", errors="ignore").lower()
        if "docker" in cgroup or "containerd" in cgroup:
            return True
    except OSError:
        pass
    return False


def detect_deploy_mode(root_dir: str | Path) -> str:
    """识别运行方式：容器 docker、源码 git、压缩包 archive。"""
    if _is_container_environment():
        return "docker"
    if (Path(root_dir) / ".git").exists():
        return "git"
    return "archive"


def _env_enabled_default() -> bool:
    """读取环境变量覆盖的启用默认值，非法值回退 True。"""
    raw = (os.environ.get("HUB_UPDATE_CHECK_ENABLED") or "").strip().lower()
    if raw in _FALSE_VALUES:
        return False
    if raw in _TRUE_VALUES:
        return True
    return True


def _validate_repo(value: Any, *, allow_empty: bool = False) -> str:
    """严格校验 owner/repo 格式，复用 client_releases 的同等级规则。"""
    text = str(value or "").strip()
    if not text:
        if allow_empty:
            return ""
        raise ValueError("github_repo 必须为 owner/repo 格式")
    if len(text) > 200 or not _REPO_RE.fullmatch(text):
        raise ValueError("github_repo 必须为 owner/repo 格式")
    if any(part in (".", "..") for part in text.split("/")):
        raise ValueError("github_repo 必须为 owner/repo 格式")
    # 复用发布模块的仓库校验，保持两个配置入口规则完全一致。
    return cr._validate_repo(text, allow_empty=False)


def _env_repo_default() -> str:
    """读取环境变量覆盖的默认仓库，非法时回退内置默认仓库。"""
    raw = (os.environ.get("HUB_UPDATE_REPO") or "").strip()
    if not raw:
        return DEFAULT_HUB_UPDATE_REPO
    try:
        return _validate_repo(raw)
    except ValueError:
        return DEFAULT_HUB_UPDATE_REPO


def get_hub_update_config(db: Any) -> dict[str, Any]:
    """从 settings 表读取配置并应用环境变量默认值。"""
    raw = db.get_setting(SETTING_KEY, {})
    if not isinstance(raw, dict):
        raw = {}
    enabled = raw.get("enabled")
    if not isinstance(enabled, bool):
        enabled = _env_enabled_default()
    stored_repo = raw.get("github_repo")
    repo = ""
    if isinstance(stored_repo, str) and stored_repo.strip():
        try:
            repo = _validate_repo(stored_repo)
        except ValueError:
            repo = ""
    if not repo:
        repo = _env_repo_default()
    return {"enabled": enabled, "github_repo": repo}


def save_hub_update_config(db: Any, raw: Any) -> dict[str, Any]:
    """校验并保存配置，留空 github_repo 恢复默认仓库。"""
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ValueError("配置必须是 JSON 对象")
    current = get_hub_update_config(db)
    enabled = current["enabled"]
    if "enabled" in raw:
        if not isinstance(raw["enabled"], bool):
            raise ValueError("enabled 必须是布尔值")
        enabled = raw["enabled"]
    repo = current["github_repo"]
    if "github_repo" in raw:
        value = raw["github_repo"]
        if value is None:
            value = ""
        if not isinstance(value, str):
            raise ValueError("github_repo 必须是字符串")
        value = value.strip()
        repo = _env_repo_default() if not value else _validate_repo(value)
    config = {"enabled": enabled, "github_repo": repo}
    db.set_setting(SETTING_KEY, config)
    return config


def _build_latest_release_url(repo: str) -> str:
    """构造并校验官方 GitHub Latest Release API 地址。"""
    repo = _validate_repo(repo)
    url = GITHUB_API_LATEST.format(repo=repo)
    _validate_github_api_url(url, repo)
    return url


def _validate_github_api_url(url: str, repo: str | None = None) -> None:
    """仅允许 https 且主机为 api.github.com 的官方接口。"""
    parsed = urlsplit(str(url or ""))
    if (
        parsed.scheme != "https"
        or parsed.hostname != "api.github.com"
        or parsed.username
        or parsed.password
        or parsed.port not in (None, 443)
    ):
        raise ValueError("拒绝访问非 GitHub 官方 API 地址")
    if repo is not None:
        expected = f"/repos/{repo}/releases/latest"
        if parsed.path != expected or parsed.query:
            raise ValueError("仅允许访问配置仓库的 releases/latest 接口")


def _default_http_fetcher(repo: str) -> Any:
    """通过 urllib 请求 GitHub Latest Release，调用方需放入线程避免阻塞。"""
    url = _build_latest_release_url(repo)
    request = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": ACCEPT_HEADER},
        method="GET",
    )
    with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SEC) as response:
        final_url = url
        geturl = getattr(response, "geturl", None)
        if callable(geturl):
            try:
                candidate_url = geturl()
                if isinstance(candidate_url, str):
                    final_url = candidate_url or url
            except Exception:
                final_url = url
        if final_url and final_url != url:
            _validate_github_api_url(final_url, repo)
        status = getattr(response, "status", None)
        if status is None and callable(getattr(response, "getcode", None)):
            status = response.getcode()
        if isinstance(status, int) and status != 200:
            raise _GitHubHttpError(status)
        raw = response.read(MAX_RESPONSE_BYTES + 1)
    if len(raw) > MAX_RESPONSE_BYTES:
        raise ValueError("GitHub Release 响应过大")
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8")
    return json.loads(raw)


def _normalize_payload(payload: Any) -> dict[str, Any]:
    """兼容注入的 fetcher 直接返回字典、字节串或 JSON 字符串。"""
    if isinstance(payload, dict):
        return payload
    if isinstance(payload, (bytes, bytearray)):
        payload = bytes(payload).decode("utf-8")
    if isinstance(payload, str):
        value = json.loads(payload)
        if isinstance(value, dict):
            return value
        raise ValueError("GitHub Release 响应不是 JSON 对象")
    raise ValueError("GitHub Release 响应格式非法")


def _safe_release_url(value: Any, repo: str) -> str:
    """仅接受 https://github.com/ 开头的页面地址，否则回退 Release 页面。"""
    text = str(value or "").strip()
    if text:
        parsed = urlsplit(text)
        if (
            parsed.scheme == "https"
            and parsed.hostname == "github.com"
            and not parsed.username
            and not parsed.password
        ):
            return text
    return GITHUB_WEB_LATEST.format(repo=repo)


def _summarize_notes(body: Any) -> tuple[str, list[str]]:
    """裁剪 Release 正文为摘要与最多 12 行列表。"""
    text = str(body or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        return "", []
    lines = [line.strip() for line in text.split("\n") if line.strip()]
    notes_lines = lines[:MAX_NOTES_LINES]
    if len(text) > MAX_NOTES_CHARS:
        notes = text[:MAX_NOTES_CHARS].rstrip() + "…"
    else:
        notes = text
    return notes, notes_lines


def _extract_release_info(payload: Any, repo: str) -> dict[str, Any]:
    """从 GitHub Release JSON 提取版本、链接、时间与说明。"""
    data = _normalize_payload(payload)
    if data.get("draft") or data.get("prerelease"):
        raise _ReleaseIgnored("最新 Release 为草稿或预发布版本，已忽略")
    latest_version = _clean_version(data.get("tag_name"))
    if not latest_version:
        raise ValueError("Release 缺少 tag_name")
    # 用既有 SemVer 校验拒绝异常标签，避免前端收到脏版本号。
    cr._version_parts(latest_version)
    notes, notes_lines = _summarize_notes(data.get("body"))
    return {
        "latest_version": latest_version,
        "release_url": _safe_release_url(data.get("html_url"), repo),
        "release_name": str(data.get("name") or "").strip(),
        "published_at": str(data.get("published_at") or "").strip(),
        "notes": notes,
        "notes_lines": notes_lines,
    }


def _empty_release() -> dict[str, Any]:
    return {
        "latest_version": "",
        "release_url": "",
        "release_name": "",
        "published_at": "",
        "notes": "",
        "notes_lines": [],
    }


def _has_update(latest_version: str, current_version: str) -> tuple[bool, str]:
    """比较远端与本地版本；版本非法时返回错误提示而不抛异常。"""
    if not latest_version:
        return False, ""
    try:
        return cr.compare_versions(latest_version, current_version) > 0, ""
    except ValueError as exc:
        return False, f"版本号格式非法，无法比较版本：{exc}"


class HubUpdateService:
    """Hub 服务端版本检测、配置读写与进程内缓存。"""

    def __init__(
        self,
        db: Any,
        root_dir: str | Path | None = None,
        http_fetcher: Callable[[str], Any] | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.db = db
        self.root_dir = Path(root_dir) if root_dir is not None else _default_root_dir()
        self.http_fetcher = http_fetcher or _default_http_fetcher
        self.clock = clock or time.time
        self._cache: dict[str, dict[str, Any]] = {}
        self._cache_lock = threading.Lock()

    def get_config(self) -> dict[str, Any]:
        return get_hub_update_config(self.db)

    def set_config(self, raw: Any) -> dict[str, Any]:
        return save_hub_update_config(self.db, raw)

    def clear_cache(self) -> dict[str, Any]:
        """清空进程内缓存并返回清理结果，供配置更新后反馈。"""
        with self._cache_lock:
            keys = sorted(self._cache)
            self._cache.clear()
        return {"cleared": True, "entries": len(keys), "keys": keys}

    def update_config(self, raw: Any) -> dict[str, Any]:
        """保存配置、清理缓存并返回配置与清理后缓存状态。"""
        config = save_hub_update_config(self.db, raw)
        cache_state = self.clear_cache()
        return {
            "ok": True,
            "enabled": config["enabled"],
            "github_repo": config["github_repo"],
            "config": config,
            "cache_cleared": True,
            "cache": cache_state,
        }

    def _base_payload(
        self,
        *,
        config: dict[str, Any],
        current_version: str,
        deploy_mode: str,
    ) -> dict[str, Any]:
        return {
            "ok": True,
            "current_version": current_version,
            "latest_version": "",
            "has_update": False,
            "status": "up_to_date",
            "error": "",
            "github_repo": config["github_repo"],
            "enabled": config["enabled"],
            "deploy_mode": deploy_mode,
            "release_url": "",
            "release_name": "",
            "published_at": "",
            "notes": "",
            "notes_lines": [],
            "checked_at": 0,
            "cached": False,
            "upgrade_commands": dict(UPGRADE_COMMANDS),
        }

    def _apply_release(
        self,
        payload: dict[str, Any],
        release: dict[str, Any],
        *,
        checked_at: int,
        cached: bool,
    ) -> None:
        current_version = payload["current_version"]
        latest_version = release.get("latest_version", "")
        has_update, compare_error = _has_update(latest_version, current_version)
        payload.update(
            latest_version=latest_version,
            has_update=has_update,
            release_url=release.get("release_url", ""),
            release_name=release.get("release_name", ""),
            published_at=release.get("published_at", ""),
            notes=release.get("notes", ""),
            notes_lines=list(release.get("notes_lines") or []),
            checked_at=checked_at,
            cached=cached,
        )
        if compare_error:
            payload["status"] = "error"
            payload["error"] = compare_error
        else:
            payload["status"] = "update_available" if has_update else "up_to_date"
            payload["error"] = ""

    def _classify_fetch_error(self, exc: BaseException) -> tuple[str, str]:
        """把网络与响应异常归类为可读中文提示，绝不向上抛出。"""
        code = getattr(exc, "code", None)
        if isinstance(exc, urllib.error.HTTPError) or isinstance(exc, _GitHubHttpError):
            if code is None:
                code = getattr(exc, "status_code", None)
            if code in (403, 429):
                return "rate_limited", "GitHub API 请求触发限流，请稍后再试"
            if code == 404:
                return "not_found", "未找到该仓库的正式 Release"
            return "error", f"GitHub API 返回异常状态码：{code}"
        if isinstance(exc, _ReleaseIgnored):
            return "not_found", str(exc)
        if isinstance(exc, (urllib.error.URLError, TimeoutError, socket.timeout)):
            return "offline", "无法连接 GitHub（网络不可用或请求超时），请稍后重试"
        if isinstance(exc, OSError):
            return "offline", "无法连接 GitHub（网络不可用或请求超时），请稍后重试"
        if isinstance(exc, ValueError):
            return "error", f"GitHub Release 响应解析失败：{exc}"
        return "error", "检查 Hub 更新失败，请稍后重试"

    def check_update(self, force: bool = False) -> dict[str, Any]:
        """执行版本检查；缓存 6 小时，force 时穿透缓存强制刷新。"""
        config = self.get_config()
        repo = config["github_repo"]
        current_version = get_local_hub_version(self.root_dir)
        deploy_mode = detect_deploy_mode(self.root_dir)
        payload = self._base_payload(
            config=config,
            current_version=current_version,
            deploy_mode=deploy_mode,
        )
        now = int(self.clock())
        if not config["enabled"] and not force:
            # 关闭检查时不发起任何网络请求。
            payload["status"] = "disabled"
            payload["checked_at"] = now
            return payload

        with self._cache_lock:
            cached_entry = self._cache.get(repo)
            cached_entry = json.loads(json.dumps(cached_entry)) if cached_entry else None

        if (
            not force
            and cached_entry
            and now - int(cached_entry.get("checked_at") or 0) < DEFAULT_CHECK_INTERVAL_SEC
        ):
            release = cached_entry.get("release") or {}
            self._apply_release(
                payload,
                release,
                checked_at=int(cached_entry.get("checked_at") or now),
                cached=True,
            )
            return payload

        try:
            raw_payload = self.http_fetcher(repo)
            release = _extract_release_info(raw_payload, repo)
        except Exception as exc:  # noqa: BLE001 - 更新检查失败必须优雅降级
            status, message = self._classify_fetch_error(exc)
            payload["status"] = status
            payload["error"] = message
            payload["checked_at"] = now
            payload["cached"] = False
            if cached_entry:
                # 网络异常时保留上次成功检查的版本信息，避免界面闪烁丢失。
                previous = cached_entry.get("release") or {}
                if previous:
                    has_update, _ = _has_update(previous.get("latest_version", ""), current_version)
                    payload.update(
                        latest_version=previous.get("latest_version", ""),
                        has_update=has_update,
                        release_url=previous.get("release_url", ""),
                        release_name=previous.get("release_name", ""),
                        published_at=previous.get("published_at", ""),
                        notes=previous.get("notes", ""),
                        notes_lines=list(previous.get("notes_lines") or []),
                    )
            return payload

        with self._cache_lock:
            self._cache[repo] = {"checked_at": now, "release": dict(release)}
        self._apply_release(payload, release, checked_at=now, cached=False)
        return payload


async def _ensure_authorized(request: Request, auth_guard: Any) -> None:
    """可选认证钩子：未通过时统一返回 401，不泄露内部细节。"""
    if auth_guard is None:
        return
    try:
        allowed = auth_guard(request)
        if inspect.isawaitable(allowed):
            allowed = await allowed
    except HTTPException:
        raise
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail="无权访问 Hub 更新接口") from exc
    except Exception as exc:  # noqa: BLE001 - 认证钩子异常一律按未授权处理
        raise HTTPException(status_code=401, detail="未授权访问") from exc
    if not allowed:
        raise HTTPException(status_code=401, detail="未授权访问")


def _parse_json_body(raw: bytes) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        value = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise HTTPException(status_code=400, detail="请求必须是合法 JSON") from exc
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail="请求必须是 JSON 对象")
    return value


def register_hub_update_routes(
    app: FastAPI,
    db: Any,
    auth_guard: Callable[[Request], Any] | None = None,
    *,
    root_dir: str | Path | None = None,
    http_fetcher: Callable[[str], Any] | None = None,
    clock: Callable[[], float] | None = None,
    service: HubUpdateService | None = None,
) -> HubUpdateService:
    """注册 Hub 更新检查与配置路由；默认认证由全局中间件负责。"""
    svc = service or HubUpdateService(
        db,
        root_dir=root_dir,
        http_fetcher=http_fetcher,
        clock=clock,
    )

    @app.get("/api/hub/update")
    async def api_hub_update(request: Request):
        await _ensure_authorized(request, auth_guard)
        raw_force = str(request.query_params.get("force", "")).strip().lower()
        force = raw_force in _TRUE_VALUES
        # 网络请求在线程池执行，避免阻塞事件循环。
        return await asyncio.to_thread(svc.check_update, force)

    @app.put("/api/hub/update/config")
    async def api_hub_update_config(request: Request):
        await _ensure_authorized(request, auth_guard)
        body = _parse_json_body(await request.body())
        try:
            return await asyncio.to_thread(svc.update_config, body)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    return svc


__all__ = [
    "DEFAULT_CHECK_INTERVAL_SEC",
    "DEFAULT_HUB_UPDATE_REPO",
    "SETTING_KEY",
    "UPGRADE_COMMANDS",
    "HubUpdateService",
    "detect_deploy_mode",
    "get_hub_update_config",
    "get_local_hub_version",
    "register_hub_update_routes",
    "save_hub_update_config",
]
