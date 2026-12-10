"""AGY / Codex / Pi 原生插件中心。

模块只读取插件清单与启停配置，绝不读取 OAuth token 或密钥文件；所有外部
命令均使用参数数组、固定超时和严格白名单，避免 shell 注入。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import zipfile
from copy import deepcopy
from pathlib import Path
from typing import Any, Iterable

from .config import HOME_DIR

_CACHE_TTL = 30.0
_cache: dict[tuple[Any, ...], tuple[float, dict[str, Any]]] = {}
_cache_lock = threading.RLock()
_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
_PLUGIN_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,127})?\Z")
_FORBIDDEN_NAMES = {
    "settings.json", "antigravity-oauth-token", "auth.json", "credentials.json",
    ".env", "id_rsa", "id_ed25519",
}
_FORBIDDEN_PARTS = {".ssh", ".aws", ".gnupg"}


def clear_cache() -> None:
    """清空进程内插件列表缓存。"""
    with _cache_lock:
        _cache.clear()


def _load_jsonc(path: str | Path) -> Any:
    """安全解析 JSONC，保留字符串中的 URL、转义引号和注释符。"""
    text = Path(path).read_text(encoding="utf-8-sig")
    return json.loads(_strip_jsonc(text))


def _strip_jsonc(text: str) -> str:
    """状态机剥离字符串外注释与尾逗号。"""
    out: list[str] = []
    i = 0
    quoted = escaped = False
    while i < len(text):
        char = text[i]
        if quoted:
            out.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
            i += 1
            continue
        if char == '"':
            quoted = True
            out.append(char)
            i += 1
        elif char == "/" and i + 1 < len(text) and text[i + 1] == "/":
            i += 2
            while i < len(text) and text[i] not in "\r\n":
                i += 1
        elif char == "/" and i + 1 < len(text) and text[i + 1] == "*":
            i += 2
            while i + 1 < len(text) and text[i:i + 2] != "*/":
                # 保留换行，避免错误行号失真
                if text[i] in "\r\n":
                    out.append(text[i])
                i += 1
            i = min(i + 2, len(text))
        else:
            out.append(char)
            i += 1
    clean = "".join(out)
    out = []
    quoted = escaped = False
    for i, char in enumerate(clean):
        if quoted:
            out.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
            continue
        if char == '"':
            quoted = True
        elif char == ",":
            j = i + 1
            while j < len(clean) and clean[j].isspace():
                j += 1
            if j < len(clean) and clean[j] in "}]":
                continue
        out.append(char)
    return "".join(out)


def _read_object(path: Path) -> dict[str, Any]:
    """读取 JSON/JSONC 对象，文件不存在或格式错误时返回空对象。"""
    try:
        value = _load_jsonc(path)
    except (OSError, ValueError, RecursionError):
        return {}
    return value if isinstance(value, dict) else {}


def _safe_name(value: Any, default: str = "") -> str:
    text = str(value or default).strip()
    return text if _NAME_RE.fullmatch(text) else default


def _safe_plugin_id(value: Any) -> str:
    """插件 ID 允许一个 @marketplace 后缀。"""
    text = str(value or "").strip()
    return text if _PLUGIN_NAME_RE.fullmatch(text) else ""


def _proxy_url() -> str:
    return os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or ""


def _run_cli(engine: str, args: list[str], *, timeout: int, home_dir: str | Path | None = None) -> subprocess.CompletedProcess[str]:
    """执行原生 CLI；参数必须逐项通过白名单，绝不使用 shell。"""
    if engine not in {"agy", "codex", "pi"}:
        raise ValueError("不支持的插件引擎")
    for value in args:
        if not isinstance(value, str) or "\x00" in value or "\n" in value or "\r" in value:
            raise ValueError("非法 CLI 参数")
        # 本地绝对路径与 https URL 可包含斜杠；其余目标禁止 shell 元字符。
        if not value.startswith("/") and not value.startswith("https://"):
            if not re.fullmatch(r"[A-Za-z0-9_./:@=,+%-]+", value):
                raise ValueError("CLI 参数包含非法字符")
    binary = shutil.which(engine)
    if not binary:
        raise RuntimeError(f"未找到 {engine} CLI")
    env = os.environ.copy()
    env["HOME"] = str(Path(home_dir) if home_dir is not None else HOME_DIR)
    proxy = _proxy_url()
    if proxy:
        env.setdefault("HTTPS_PROXY", proxy)
        env.setdefault("HTTP_PROXY", proxy)
    return subprocess.run(
        [binary, *args], capture_output=True, text=True, timeout=timeout,
        env=env, check=False, shell=False,
    )


def _cli_json(engine: str, args: list[str], *, timeout: int, home_dir: str | Path | None = None) -> Any:
    result = _run_cli(engine, args, timeout=timeout, home_dir=home_dir)
    if result.returncode != 0:
        raise RuntimeError((result.stderr or result.stdout or f"{engine} 命令执行失败").strip()[:500])
    output = (result.stdout or "").strip()
    if not output:
        return []
    try:
        return json.loads(output)
    except ValueError:
        return output


def _plugin_setting(config: dict[str, Any], plugin: dict[str, Any]) -> tuple[bool, bool]:
    """返回 (enabled, explicitly_configured)。"""
    plugins = config.get("plugins")
    if not isinstance(plugins, dict):
        return not bool(plugin.get("disabled")), False
    keys = (plugin.get("dir_name"), plugin.get("path"), plugin.get("id"), plugin.get("name"))
    for key in keys:
        if key and key in plugins:
            value = plugins[key]
            if isinstance(value, bool):
                return value, True
            if isinstance(value, dict) and "enabled" in value:
                return bool(value["enabled"]), True
    return not bool(plugin.get("disabled")), False


def _config_for_plugin(plugin_dir: Path, home: Path) -> dict[str, Any]:
    """只根据插件层级选择对应 config.json，绝不读取账号设置或 token。"""
    parts = set(plugin_dir.parts)
    if "builtin" in parts:
        return _read_object(home / ".gemini/config/config.json")
    if ".agents" in parts or ".agent" in parts:
        return _read_object(home / ".gemini/config/config.json")
    return _read_object(plugin_dir.parent.parent / "config.json")


def _components(plugin_dir: Path) -> dict[str, Any]:
    """扫描插件组件；MCP 仅提取键名，不接触服务器配置值。"""
    skills = []
    for path in sorted((plugin_dir / "skills").glob("*/SKILL.md")):
        if path.is_file():
            skills.append(path.parent.name)
    rules = sorted(path.stem for path in (plugin_dir / "rules").glob("*.md") if path.is_file())
    agents = sorted(path.stem for path in (plugin_dir / "agents").glob("*.md") if path.is_file())
    mcp_servers: list[str] = []
    for candidate in (plugin_dir / "mcp_config.json", plugin_dir / ".mcp.json"):
        values = _read_object(candidate).get("mcpServers")
        if isinstance(values, dict):
            mcp_servers.extend(str(key) for key in values)
    hooks = (plugin_dir / "hooks.json").is_file() or (plugin_dir / "hooks/hooks.json").is_file()
    return {
        "skills": skills, "rules": rules, "agents": agents,
        "mcp_servers": sorted(set(mcp_servers)), "hooks": hooks,
    }


def _plugin_record(plugin_dir: Path, *, engine: str, scope: str, home: Path) -> dict[str, Any]:
    manifest = _read_object(plugin_dir / "plugin.json")
    name = _safe_name(manifest.get("name"), plugin_dir.name)
    record = {
        "engine": engine, "id": name, "name": name,
        "display_name": str(manifest.get("displayName") or name)[:200],
        "description": str(manifest.get("description") or "")[:1000],
        "version": str(manifest.get("version") or "")[:64],
        "author": manifest.get("author") if isinstance(manifest.get("author"), (str, dict)) else "",
        "homepage": str(manifest.get("homepage") or "")[:1000],
        "repository": str(manifest.get("repository") or "")[:1000],
        "suggested_prompts": manifest.get("suggestedPrompts") or [],
        "scope": scope, "dir_name": plugin_dir.name, "path": str(plugin_dir),
        "builtin": scope == "builtin", "components": _components(plugin_dir),
        "disabled": bool(manifest.get("disabled")),
    }
    config = _config_for_plugin(plugin_dir, home)
    enabled, explicit = _plugin_setting(config, record)
    record.update(enabled=enabled, explicitly_configured=explicit,
                  disabled=not enabled, installed=True)
    return record


def _discover_agy_plugins(
    workspace: str | Path | None = None,
    home_dir: str | Path | None = None,
    *,
    agy_home: str | Path | None = None,
    active_home: str | Path | None = None,
    use_cli: bool = True,
) -> list[dict[str, Any]]:
    """发现 builtin、global、workspace 三层 AGY 插件。"""
    home = Path(home_dir or HOME_DIR).expanduser().resolve()
    active = Path(active_home).expanduser().resolve() if active_home else None
    agy = Path(agy_home).expanduser().resolve() if agy_home else home
    roots: list[tuple[Path, str]] = []
    for base in dict.fromkeys((agy, home)):
        roots.append((base / ".gemini/antigravity-cli/builtin/plugins", "builtin"))
    for base in dict.fromkeys((home, active) if active else (home,)):
        roots.append((base / ".gemini/config/plugins", "global"))
    if workspace:
        ws = Path(workspace).expanduser().resolve()
        roots.extend(((ws / ".agents/plugins", "workspace"), (ws / ".agent/plugins", "workspace")))
    records: list[dict[str, Any]] = []
    seen: set[str] = set()
    for root, scope in roots:
        if not root.is_dir():
            continue
        for plugin_dir in sorted(root.iterdir()):
            if not plugin_dir.is_dir() or plugin_dir.name.startswith(".") or not (plugin_dir / "plugin.json").is_file():
                continue
            key = str(plugin_dir.resolve())
            if key in seen:
                continue
            seen.add(key)
            records.append(_plugin_record(plugin_dir, engine="agy", scope=scope, home=home))
    if use_cli:
        try:
            raw = _cli_json("agy", ["plugin", "list", "--json"], timeout=10, home_dir=home)
            records = _merge_cli_records(records, raw, "agy")
        except (OSError, RuntimeError, subprocess.TimeoutExpired):
            pass
    return records


def _merge_cli_records(local: list[dict[str, Any]], raw: Any, engine: str) -> list[dict[str, Any]]:
    """兼容不同原生 CLI 的清单结构，用 CLI 记录补全本地发现结果。"""
    rows = list(local)
    known = {str(row.get("id")) for row in rows} | {Path(str(row.get("path", ""))).name for row in rows}
    stack = [raw]
    while stack:
        value = stack.pop()
        if isinstance(value, dict):
            lowered = {str(k).lower(): k for k in value}
            id_key = next((lowered[k] for k in ("id", "plugin_id", "name") if k in lowered), None)
            if id_key and any(k in lowered for k in ("installed", "enabled", "version", "path", "marketplace")):
                plugin_id = _safe_plugin_id(value.get(id_key))
                if plugin_id and plugin_id not in known:
                    rows.append({
                        "engine": engine, "id": plugin_id, "name": plugin_id,
                        "display_name": plugin_id, "description": "", "version": str(value.get("version") or ""),
                        "marketplace": str(value.get("marketplace") or ""),
                        "source": str(value.get("source") or ""),
                        "installed": bool(value.get("installed", value.get("enabled", True))),
                        "enabled": bool(value.get("enabled", True)), "scope": "cli",
                    })
                    known.add(plugin_id)
            stack.extend(value.values())
        elif isinstance(value, list):
            stack.extend(value)
    return rows


def _atomic_write_config(path: Path, data: dict[str, Any]) -> None:
    """原子写配置并强制 0600 权限。"""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, temp_name = tempfile.mkstemp(prefix=".config-", suffix=".json", dir=path.parent)
    try:
        if hasattr(os, 'fchmod'):
            os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(data, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_name, path)
        os.chmod(path, 0o600)
    finally:
        if os.path.exists(temp_name):
            os.unlink(temp_name)


def _update_plugin_config(config_path: Path, plugin: dict[str, Any], enabled: bool) -> None:
    config = _read_object(config_path)
    plugins = config.setdefault("plugins", {})
    if not isinstance(plugins, dict):
        raise ValueError("config.json 的 plugins 必须是对象")
    key = str(plugin.get("dir_name") or plugin.get("name") or "")
    if not _NAME_RE.fullmatch(key):
        raise ValueError("非法插件目录名")
    current = plugins.get(key)
    plugins[key] = {**current, "enabled": enabled} if isinstance(current, dict) else {"enabled": enabled}
    _atomic_write_config(config_path, config)


def _find_agy_plugin(target: str, workspace: str | Path | None, home_dir: str | Path | None) -> dict[str, Any]:
    plugins = _discover_agy_plugins(workspace, home_dir, use_cli=False)
    text = str(target or "")
    for plugin in plugins:
        candidates = {plugin.get("id"), plugin.get("name"), plugin.get("dir_name"), plugin.get("path")}
        if text in candidates:
            return plugin
    raise ValueError("插件不存在或不属于当前工作区")


def toggle_plugin(
    target: str, enabled: bool, *, workspace: str | Path | None = None,
    home_dir: str | Path | None = None, sync_accounts: bool = False,
    agy_home: str | Path | None = None, active_home: str | Path | None = None,
    db: Any = None,
) -> dict[str, Any]:
    """启停 AGY 插件，优先使用 CLI，工作区或未知插件回退原子配置。"""
    plugin = _find_agy_plugin(target, workspace, home_dir)
    if active_home is None:
        active_home = _active_agy_home(Path(home_dir or HOME_DIR), db)
    cli_ok = False
    if plugin.get("scope") != "workspace":
        try:
            result = _run_cli("agy", ["plugin", "enable" if enabled else "disable", str(plugin["path"])],
                              timeout=20, home_dir=home_dir)
            cli_ok = result.returncode == 0
        except (OSError, RuntimeError, subprocess.TimeoutExpired):
            pass
    if not cli_ok:
        config_path = Path(home_dir or HOME_DIR) / ".gemini/config/config.json"
        if plugin.get("scope") == "workspace":
            config_path = Path(home_dir or HOME_DIR) / ".gemini/config/config.json"
        elif ".gemini/config/plugins" in str(plugin.get("path")):
            config_path = Path(plugin["path"]).parent.parent / "config.json"
        _update_plugin_config(config_path, plugin, enabled)
    clear_cache()
    result = {"ok": True, "engine": "agy", "id": plugin["id"], "enabled": enabled, "via_cli": cli_ok}
    if sync_accounts:
        result["sync"] = sync_agy_accounts(home_dir)
    return result


def _validate_target(target: Any) -> str:
    """校验插件目标，拒绝路径穿越、shell 元字符及非 HTTPS 地址。"""
    if not isinstance(target, str):
        raise ValueError("插件目标必须是字符串")
    text = target.strip()
    if not text or len(text) > 2048 or any(ord(char) < 32 for char in text):
        raise ValueError("插件目标为空或过长")
    if ".." in Path(text).parts or "\\" in text or any(char in text for char in ";|&$`<>\n\r\t"):
        raise ValueError("插件目标包含非法字符或路径穿越")
    if text.startswith("https://"):
        parsed = urllib.parse.urlsplit(text)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("仅允许安全的 HTTPS 插件地址")
        if parsed.hostname == "github.com":
            parts = [part for part in parsed.path.split("/") if part]
            if len(parts) != 2 and (len(parts) < 5 or parts[2] != "tree"):
                raise ValueError("GitHub 插件地址格式无效")
            if any(not re.fullmatch(r"[A-Za-z0-9._-]+", part) or part in (".", "..") for part in parts):
                raise ValueError("GitHub 插件地址包含非法路径")
        elif not re.fullmatch(r"[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+", text):
            raise ValueError("插件 URL 包含非法字符")
        return text
    path = Path(text).expanduser()
    if path.exists():
        if path.is_dir() and (path / "plugin.json").is_file():
            return str(path.resolve())
        if path.is_file() and path.suffix.lower() == ".zip":
            return str(path.resolve())
        raise ValueError("本地插件必须为含 plugin.json 的目录或 .zip 文件")
    if _PLUGIN_NAME_RE.fullmatch(text):
        return text
    raise ValueError("插件目标格式无效")


def _safe_zip_extract(archive: Path, destination: Path) -> None:
    """解压 ZIP，拒绝绝对路径、符号链接和目录穿越。"""
    try:
        with zipfile.ZipFile(archive) as bundle:
            for info in bundle.infolist():
                parts = Path(info.filename).parts
                if not parts or Path(info.filename).is_absolute() or ".." in parts or "\\" in info.filename:
                    raise ValueError("ZIP 内含不安全路径")
                mode = (info.external_attr >> 16) & 0o170000
                if mode == stat.S_IFLNK:
                    raise ValueError("ZIP 内不允许符号链接")
            bundle.extractall(destination)
    except zipfile.BadZipFile as exc:
        raise ValueError("无效的插件 ZIP 文件") from exc


def _find_plugin_root(root: Path, subpath: str = "") -> Path:
    base = root / subpath if subpath else root
    candidates = [base, *[path for path in base.rglob("plugin.json") if path.is_file()]]
    for candidate in candidates:
        path = candidate if candidate.name == "plugin.json" else candidate / "plugin.json"
        if path.is_file() and _read_object(path).get("name"):
            return path.parent
    raise ValueError("插件包中未找到有效 plugin.json")


def _download_github(url: str, destination: Path) -> tuple[Path, str]:
    """下载 GitHub 归档，支持 tree/branch/subpath 形式。"""
    parsed = urllib.parse.urlsplit(url)
    parts = [part for part in parsed.path.split("/") if part]
    branch = subpath = ""
    if len(parts) >= 5:
        branch = parts[3]
        subpath = "/".join(parts[4:])
    if branch:
        if not re.fullmatch(r"[A-Za-z0-9._/-]+", branch) or ".." in branch.split("/"):
            raise ValueError("非法 GitHub 分支")
        archive_url = f"https://codeload.github.com/{parts[0]}/{parts[1]}/zip/refs/heads/{branch}"
    else:
        archive_url = f"https://codeload.github.com/{parts[0]}/{parts[1]}/zip/HEAD"
    archive = destination / "plugin.zip"
    opener = urllib.request.build_opener()
    if _proxy_url():
        opener.add_handler(urllib.request.ProxyHandler({"https": _proxy_url(), "http": _proxy_url()}))
    with opener.open(archive_url, timeout=60) as response, archive.open("wb") as output:
        shutil.copyfileobj(response, output)
    extract = destination / "extracted"
    extract.mkdir()
    _safe_zip_extract(archive, extract)
    return _find_plugin_root(extract, subpath), subpath


def _copy_plugin_tree(source: Path, destination: Path) -> None:
    """原子复制插件目录，显式跳过所有凭据与设置文件。"""
    def ignore(directory: str, names: list[str]) -> set[str]:
        blocked = {name for name in names if name in _FORBIDDEN_NAMES or name.startswith("antigravity-oauth-token")}
        return blocked | {name for name in names if Path(directory, name).name in _FORBIDDEN_PARTS}
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = Path(tempfile.mkdtemp(prefix=".plugin-", dir=destination.parent))
    try:
        shutil.copytree(source, temp / "plugin", ignore=ignore, symlinks=True)
        os.replace(temp / "plugin", destination)
    finally:
        shutil.rmtree(temp, ignore_errors=True)


def install_plugin(
    target: str, *, workspace: str | Path | None = None, home_dir: str | Path | None = None,
    sync_accounts: bool = False,
) -> dict[str, Any]:
    """安装 AGY 插件；远程包先在临时目录验证，绝不直接执行包内代码。"""
    safe = _validate_target(target)
    home = Path(home_dir or HOME_DIR).expanduser().resolve()
    destination: Path | None = None
    if safe.startswith("https://") or safe.lower().endswith(".zip"):
        with tempfile.TemporaryDirectory(prefix="agy-plugin-") as temp:
            root = Path(temp)
            if safe.startswith("https://github.com/"):
                plugin_root, _ = _download_github(safe, root)
            else:
                _safe_zip_extract(Path(safe), root / "extracted")
                plugin_root = _find_plugin_root(root / "extracted")
            manifest = _read_object(plugin_root / "plugin.json")
            name = _safe_name(manifest.get("name"), plugin_root.name)
            destination = home / ".gemini/config/plugins" / name
            if destination.exists():
                raise FileExistsError(f"插件已存在：{name}")
            _copy_plugin_tree(plugin_root, destination)
        method = "archive"
    else:
        path = Path(safe)
        if path.is_dir():
            try:
                raw = _cli_json("agy", ["plugin", "install", safe], timeout=60, home_dir=home)
                clear_cache()
                result: dict[str, Any] = {"ok": True, "engine": "agy", "target": safe, "via_cli": True, "raw": raw}
                if sync_accounts:
                    result["sync"] = sync_agy_accounts(home)
                return result
            except (OSError, RuntimeError, subprocess.TimeoutExpired):
                manifest = _read_object(path / "plugin.json")
                name = _safe_name(manifest.get("name"), path.name)
                destination = home / ".gemini/config/plugins" / name
                if destination.exists():
                    raise FileExistsError(f"插件已存在：{name}")
                _copy_plugin_tree(path, destination)
                method = "directory"
        else:
            raw = _cli_json("agy", ["plugin", "install", safe], timeout=60, home_dir=home)
            clear_cache()
            result = {"ok": True, "engine": "agy", "target": safe, "via_cli": True, "raw": raw}
            if sync_accounts:
                result["sync"] = sync_agy_accounts(home)
            return result
    clear_cache()
    result = {"ok": True, "engine": "agy", "target": safe, "id": destination.name,
              "path": str(destination), "method": method}
    if sync_accounts:
        result["sync"] = sync_agy_accounts(home)
    return result


def import_plugin(
    source: str, *, home_dir: str | Path | None = None,
    sync_accounts: bool = False, db: Any = None,
) -> dict[str, Any]:
    """从 Claude、Gemini 或合法本地目录导入 AGY 插件，可按需同步账号。"""
    if source in {"claude", "gemini"}:
        safe = source
    else:
        safe = _validate_target(source)
        if not Path(safe).is_dir():
            raise ValueError("导入源必须是 claude、gemini 或合法本地目录")
    raw = _cli_json("agy", ["plugin", "import", safe], timeout=45, home_dir=home_dir)
    clear_cache()
    result = {"ok": True, "engine": "agy", "source": safe, "raw": raw}
    if sync_accounts:
        result["sync"] = sync_agy_accounts(home_dir, db=db)
    return result


def uninstall_plugin(target: str, *, workspace: str | Path | None = None,
                     home_dir: str | Path | None = None, sync_accounts: bool = False) -> dict[str, Any]:
    """卸载 AGY 插件；内置插件只能停用。"""
    plugin = _find_agy_plugin(target, workspace, home_dir)
    if plugin.get("builtin"):
        raise ValueError("内置插件无法卸载，请改为停用")
    removed: list[str] = []
    try:
        raw = _cli_json("agy", ["plugin", "uninstall", str(plugin["path"])], timeout=45, home_dir=home_dir)
        removed.append(str(plugin["path"]))
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        path = Path(plugin["path"])
        if path.is_dir() and path.parent.name == "plugins":
            shutil.rmtree(path)
            removed.append(str(path))
        raw = None
    if sync_accounts:
        sync = sync_agy_accounts(home_dir)
    else:
        sync = None
    clear_cache()
    return {"ok": True, "engine": "agy", "id": plugin["id"], "raw": raw,
            "removed": removed, "sync": sync}


def validate_plugin(target: str, strict: bool = False, *, home_dir: str | Path | None = None) -> dict[str, Any]:
    """调用 AGY 校验器并返回结构化结果。"""
    safe = _validate_target(target)
    args = ["plugin", "validate", safe, "--json"]
    if strict:
        args.append("--strict")
    raw = _cli_json("agy", args, timeout=45, home_dir=home_dir)
    errors: list[str] = []
    warnings: list[str] = []
    notes: list[str] = []
    if isinstance(raw, dict):
        for key, bucket in (("errors", errors), ("warnings", warnings), ("notes", notes)):
            value = raw.get(key)
            if isinstance(value, list):
                bucket.extend(str(item) for item in value)
    elif isinstance(raw, str):
        (errors if raw else notes).append(raw)
    return {"ok": not errors and (not strict or not warnings), "errors": errors,
            "warnings": warnings, "notes": notes, "raw": raw}


def _agy_account_dirs(home: Path) -> list[Path]:
    root = home / ".engine-accounts/agy"
    if not root.is_dir():
        return []
    return sorted(
        path for path in root.iterdir()
        if path.is_dir() and not path.name.startswith(".")
        and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", path.name)
    )


def _active_agy_home(home: Path, db: Any = None, active_account: str | None = None) -> Path | None:
    account = active_account
    if not account and db is not None:
        try:
            from . import engine_accounts as ea
            account = ea.active(db, "agy")
        except Exception:
            account = None
    if account and account != "default":
        target = home / ".engine-accounts/agy" / str(account)
        return target if target.is_dir() else None
    return None


def sync_agy_accounts(home_dir: str | Path | None = None, *, db: Any = None,
                      active_account: str | None = None) -> dict[str, Any]:
    """同步用户插件目录与启停状态到全部 AGY 账号，零触碰 token/settings。"""
    home = Path(home_dir or HOME_DIR).expanduser().resolve()
    active = _active_agy_home(home, db, active_account)
    accounts = _agy_account_dirs(home)
    source_roots = [home / ".gemini/config/plugins"]
    if active and active != home:
        source_roots.append(active / ".gemini/config/plugins")
    plugins: dict[str, tuple[Path, dict[str, Any], dict[str, Any]]] = {}
    configs: dict[Path, dict[str, Any]] = {}
    for root in source_roots:
        if not root.is_dir():
            continue
        config_path = root.parent / "config.json"
        configs[config_path] = _read_object(config_path)
        for path in sorted(root.iterdir()):
            if path.is_dir() and not path.name.startswith(".") and (path / "plugin.json").is_file():
                plugins[path.name] = (path, _read_object(path / "plugin.json"), configs[config_path])
    synced: list[str] = []
    details: list[dict[str, Any]] = []
    for account in accounts:
        target_root = account / ".gemini/config/plugins"
        target_config = account / ".gemini/config/config.json"
        target_data = _read_object(target_config)
        target_plugins = target_data.setdefault("plugins", {})
        if not isinstance(target_plugins, dict):
            target_plugins = {}
            target_data["plugins"] = target_plugins
        copied = 0
        for name, (source, _manifest, source_config) in plugins.items():
            target = target_root / name
            if target.exists():
                shutil.rmtree(target)
            _copy_plugin_tree(source, target)
            enabled, _ = _plugin_setting(source_config, {"dir_name": name, "name": name,
                                                          "disabled": _manifest.get("disabled", False)})
            old = target_plugins.get(name)
            target_plugins[name] = {**old, "enabled": enabled} if isinstance(old, dict) else {"enabled": enabled}
            synced.append(f"{account.name}/{name}")
            copied += 1
        _atomic_write_config(target_config, target_data)
        details.append({"account": account.name, "plugins": copied})
    return {"ok": True, "accounts": len(accounts), "synced_plugins": synced, "details": details}


def _enrich_codex_manifest(row: dict[str, Any]) -> None:
    """只读补全 Codex 插件清单与组件元数据，不改写 CLI 解析出的版本。"""
    source = str(row.get("source") or "")
    if not source:
        return
    source_dir = Path(source)
    if not source_dir.is_dir():
        return
    manifest = _read_object(source_dir / "plugin.json")
    from_codex_manifest = not manifest
    if from_codex_manifest:
        manifest = _read_object(source_dir / ".codex-plugin/plugin.json")
    if not manifest:
        return
    interface = manifest.get("interface")
    if not isinstance(interface, dict):
        interface = {}
    if not row.get("description"):
        row["description"] = str(
            manifest.get("description") or interface.get("shortDescription")
            or interface.get("longDescription") or ""
        )[:1000]
    display_name = str(interface.get("displayName") or "").strip()
    if display_name:
        row["display_name"] = display_name[:200]
    components = _components(source_dir)
    if from_codex_manifest or any((components["skills"], components["rules"],
                                   components["agents"], components["mcp_servers"])) or components["hooks"]:
        row["components"] = components
    homepage = interface.get("websiteURL") or manifest.get("homepage")
    if homepage:
        row["homepage"] = str(homepage)[:1000]
    repository = interface.get("repository") or manifest.get("repository")
    if repository:
        row["repository"] = str(repository)[:1000]
    prompts = interface.get("suggestedPrompts") or manifest.get("suggestedPrompts") or interface.get("defaultPrompt")
    if isinstance(prompts, list):
        prompt_list = [str(item).strip()[:1000] for item in prompts if str(item or "").strip()]
    else:
        prompt = str(prompts or "").strip()[:1000]
        prompt_list = [prompt] if prompt else []
    if prompt_list:
        row["suggested_prompts"] = prompt_list


def _discover_codex_plugins(home_dir: str | Path | None = None) -> dict[str, Any]:
    home = Path(home_dir or HOME_DIR).expanduser().resolve()
    plugins: list[dict[str, Any]] = []
    available = True
    try:
        raw = _cli_json("codex", ["plugin", "list"], timeout=12, home_dir=home)
        plugins = _parse_codex_list(raw)
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        available = False
    root = home / ".codex/plugins"
    if root.is_dir():
        known = {row["id"] for row in plugins}
        for path in sorted(root.iterdir()):
            if path.is_dir() and path.name not in known:
                row = {"engine": "codex", "id": path.name, "name": path.name,
                       "marketplace": "local", "installed": True, "enabled": True,
                       "version": "", "source": str(path)}
                _enrich_codex_manifest(row)
                plugins.append(row)
    return {"available": available, "plugins": plugins}


def _parse_codex_list(raw: Any) -> list[dict[str, Any]]:
    """解析按 Marketplace 分组的 JSON、Markdown 列表或真实表格清单。"""
    result: list[dict[str, Any]] = []
    if isinstance(raw, dict):
        marketplaces = raw.get("marketplaces")
        if isinstance(marketplaces, dict):
            for marketplace, value in marketplaces.items():
                values = value.get("plugins", []) if isinstance(value, dict) else value
                if isinstance(values, list):
                    for item in values:
                        if isinstance(item, dict):
                            result.append(_codex_row(item, str(marketplace)))
        result.extend(_merge_cli_records([], raw, "codex"))
    elif isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict):
                result.append(_codex_row(item, str(item.get("marketplace") or "")))
    elif isinstance(raw, str):
        marketplace = ""
        for line in raw.splitlines():
            text = line.strip()
            heading = re.match(r"^(?:Marketplace|市场)\s*(?:[:：]\s*)?`([^`]+)`\s*$", text, re.I)
            if not heading:
                heading = re.match(r"^(?:Marketplace|市场)\s*[:：]\s*(\S+)\s*$", text, re.I)
            if heading:
                marketplace = heading.group(1)
                continue
            bullet = re.match(r"[-*]\s+(.+)", text)
            content = bullet.group(1) if bullet else text
            cells = [cell.strip() for cell in re.split(r"[ \t]{2,}|\t+", content) if cell.strip()]
            if not cells:
                continue
            headers = {cell.upper() for cell in cells}
            if "PLUGIN" in headers and ({"STATUS", "VERSION", "SOURCE"} & headers):
                continue
            # 非 Markdown 行必须具有表格分列，避免把说明文字或纯路径当成插件。
            if not bullet and len(cells) < 2:
                continue
            token = cells[0].strip("`")
            full_target = token if _PLUGIN_NAME_RE.fullmatch(token) else ""
            if not full_target:
                continue
            if "@" in token:
                plugin_id, token_marketplace = token.rsplit("@", 1)
                plugin_id = _safe_name(plugin_id)
                if not plugin_id or not _NAME_RE.fullmatch(token_marketplace):
                    continue
                marketplace = token_marketplace
            else:
                plugin_id = _safe_name(token)
                if not plugin_id:
                    continue
            status_index = next(
                (index for index, cell in enumerate(cells[1:], 1)
                 if re.search(r"not installed|未安装|^installed$|已安装|^enabled$|^disabled$", cell, re.I)),
                None,
            )
            installed = not any("not installed" in cell.lower() or "未安装" in cell for cell in cells[1:])
            version = ""
            source = ""
            tail = cells[1:]
            if status_index is not None:
                tail = cells[status_index + 1:]
                if len(tail) > 1:
                    version, source = tail[0], tail[-1]
                elif tail:
                    if "/" in tail[0] or tail[0].startswith("."):
                        source = tail[0]
                    else:
                        version = tail[0]
            elif tail:
                version = tail[0]
                if len(tail) > 1:
                    source = tail[-1]
            result.append(_codex_row({
                "id": full_target, "plugin_id": plugin_id, "marketplace": marketplace,
                "installed": installed, "enabled": installed, "version": version, "source": source,
            }, marketplace))
    for row in result:
        row_id = str(row.get("id") or row.get("plugin_id") or "")
        if "@" in row_id:
            default_plugin_id, token_marketplace = row_id.rsplit("@", 1)
        else:
            default_plugin_id, token_marketplace = row_id, ""
        plugin_id = _safe_name(row.get("plugin_id") or default_plugin_id)
        marketplace = str(row.get("marketplace") or token_marketplace)
        row["plugin_id"] = plugin_id
        row["marketplace"] = marketplace
        row["scope"] = "marketplace"
        row["display_name"] = plugin_id
        _enrich_codex_manifest(row)
        install_target = f"{plugin_id}@{marketplace}" if marketplace and plugin_id else plugin_id
        row["install_target"] = install_target
        row["target"] = install_target
    unique: dict[str, dict[str, Any]] = {}
    for row in result:
        unique[str(row.get("marketplace", "")) + "/" + str(row.get("id"))] = row
    return list(unique.values())


def _codex_row(item: dict[str, Any], marketplace: str) -> dict[str, Any]:
    token = _safe_plugin_id(item.get("id") or item.get("plugin_id") or item.get("name"))
    explicit_plugin_id = _safe_name(item.get("plugin_id"))
    if "@" in token:
        default_plugin_id, token_marketplace = token.rsplit("@", 1)
    else:
        default_plugin_id, token_marketplace = token, ""
    plugin_id = explicit_plugin_id or _safe_name(default_plugin_id)
    marketplace = str(item.get("marketplace") or marketplace or token_marketplace)
    source = str(item.get("source") or "")
    install_target = f"{plugin_id}@{marketplace}" if marketplace and plugin_id else plugin_id
    row = {"engine": "codex", "id": token or plugin_id, "plugin_id": plugin_id, "name": plugin_id,
           "display_name": plugin_id, "description": "", "marketplace": marketplace,
           "installed": bool(item.get("installed", True)), "enabled": bool(item.get("enabled", True)),
           "version": str(item.get("version") or "")[:64], "source": source,
           "scope": "marketplace", "install_target": install_target, "target": install_target}
    _enrich_codex_manifest(row)
    return row


def _codex_operation(action: str, target: str, home_dir: str | Path | None = None) -> dict[str, Any]:
    safe = _validate_target(target)
    if action == "remove" and not _PLUGIN_NAME_RE.fullmatch(safe):
        raise ValueError("非法 Codex 插件 ID")
    command = "add" if action == "add" else "remove"
    raw = _cli_json("codex", ["plugin", command, safe], timeout=60, home_dir=home_dir)
    clear_cache()
    return {"ok": True, "engine": "codex", "action": command, "target": safe, "raw": raw}


def _discover_pi_plugins(home_dir: str | Path | None = None) -> dict[str, Any]:
    home = Path(home_dir or HOME_DIR).expanduser().resolve()
    available = True
    try:
        raw = _cli_json("pi", ["list"], timeout=12, home_dir=home)
        plugins = _parse_pi_list(raw)
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        available = False
        plugins = []
    return {"available": available, "plugins": plugins}


def _parse_pi_list(raw: Any) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    if isinstance(raw, dict):
        values = raw.get("packages", raw.get("plugins", []))
        if isinstance(values, list):
            for item in values:
                if isinstance(item, dict):
                    source = str(item.get("source") or item.get("name") or item.get("id") or "")
                    if source:
                        result.append({"engine": "pi", "id": source, "name": source,
                                       "source": source, "version": str(item.get("version") or ""),
                                       "installed": bool(item.get("installed", True)), "enabled": True,
                                       "scope": "global", "install_target": source, "target": source})
    elif isinstance(raw, str):
        if "No packages installed" not in raw:
            for line in raw.splitlines():
                match = re.search(r"([A-Za-z0-9][A-Za-z0-9._/@:-]*)(?:\s+([^\s]+))?", line.strip())
                if match:
                    source = match.group(1)
                    result.append({"engine": "pi", "id": source, "name": source, "source": source,
                                   "version": match.group(2) or "", "installed": True, "enabled": True,
                                   "scope": "global", "install_target": source, "target": source})
    return result


def _pi_operation(action: str, source: str, home_dir: str | Path | None = None) -> dict[str, Any]:
    if not isinstance(source, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/@:+-]{0,255}", source) or ".." in source.split("/"):
        raise ValueError("非法 Pi 包源")
    raw = _cli_json("pi", ["install" if action == "install" else "remove", source], timeout=60, home_dir=home_dir)
    clear_cache()
    return {"ok": True, "engine": "pi", "action": action, "source": source, "raw": raw}


CURATED_PLUGINS = [
    {"id": "antigravity-plugin-context-mode", "name": "Context Mode", "description": "优化 AGY 长上下文与上下文切换体验。", "source": "antigravity-plugin-context-mode", "tags": ["上下文"], "scope": "curated", "install_target": "antigravity-plugin-context-mode", "target": "antigravity-plugin-context-mode"},
    {"id": "agy-fast-io", "name": "AGY Fast IO", "description": "提升原生工具输入输出与响应效率。", "source": "agy-fast-io", "tags": ["性能"], "scope": "curated", "install_target": "agy-fast-io", "target": "agy-fast-io"},
    {"id": "superpowers", "name": "Superpowers", "description": "面向复杂开发任务的工作流与技能增强。", "source": "superpowers", "tags": ["工作流", "技能"], "scope": "curated", "install_target": "superpowers", "target": "superpowers"},
    {"id": "google-cloud-developer", "name": "Google Cloud Developer", "description": "Google Cloud 开发与调试能力扩展。", "source": "google-cloud-developer", "tags": ["云服务"], "scope": "curated", "install_target": "google-cloud-developer", "target": "google-cloud-developer"},
]


def _sync_status(home: Path, agy: list[dict[str, Any]], db: Any = None) -> dict[str, Any]:
    accounts = _agy_account_dirs(home)
    missing: dict[str, list[str]] = {}
    expected = {str(row.get("dir_name") or row.get("name")) for row in agy if row.get("scope") == "global"}
    for account in accounts:
        root = account / ".gemini/config/plugins"
        present = {path.name for path in root.iterdir() if path.is_dir()} if root.is_dir() else set()
        absent = sorted(expected - present)
        if absent:
            missing[account.name] = absent
    return {"agy_accounts": len(accounts), "in_sync": not missing, "missing_map": missing}


def list_all_plugins(
    engine: str = "all", workspace: str | Path | None = None, refresh: bool = False,
    home_dir: str | Path | None = None, *, db: Any = None, active_account: str | None = None,
    agy_home: str | Path | None = None,
) -> dict[str, Any]:
    """返回统一插件清单，默认缓存 30 秒。"""
    if engine not in {"all", "agy", "codex", "pi"}:
        raise ValueError("engine 必须是 all、agy、codex 或 pi")
    home = Path(home_dir or HOME_DIR).expanduser().resolve()
    active = _active_agy_home(home, db, active_account)
    key = (engine, str(workspace or ""), str(home), str(active or ""), str(agy_home or ""))
    if not refresh:
        with _cache_lock:
            cached = _cache.get(key)
            if cached and cached[0] > time.monotonic():
                return deepcopy(cached[1])
    engines: dict[str, Any] = {}
    plugins: list[dict[str, Any]] = []
    agy: list[dict[str, Any]] = []
    if engine in {"all", "agy"}:
        agy = _discover_agy_plugins(workspace, home, agy_home=agy_home, active_home=active)
        plugins.extend(agy)
        engines["agy"] = {"available": True, "plugins": agy}
    if engine in {"all", "codex"}:
        codex = _discover_codex_plugins(home)
        engines["codex"] = codex
        plugins.extend(codex["plugins"])
    if engine in {"all", "pi"}:
        pi = _discover_pi_plugins(home)
        engines["pi"] = pi
        plugins.extend(pi["plugins"])
    installed = {str(row.get("id")) for row in agy} | {Path(str(row.get("path", ""))).name for row in agy}
    curated = [
        {**deepcopy(card), "engine": "agy", "installed": card["id"] in installed,
         "scope": "curated", "install_target": card["source"], "target": card["source"]}
        for card in CURATED_PLUGINS
    ]
    result = {"engines": engines, "plugins": plugins, "curated": curated,
              "sync_status": _sync_status(home, agy, db)}
    with _cache_lock:
        _cache[key] = (time.monotonic() + _CACHE_TTL, deepcopy(result))
    return result
