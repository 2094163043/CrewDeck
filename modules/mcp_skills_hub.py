"""统一 MCP 配置中心、三层 Skills 体系与轻量助手预设。

本模块只做配置整理、探测与本地同步，不读取任何独立的密钥或 OAuth 凭证文件。
所有持久化均通过 HubDatabase 的 settings 完成，配置常量来自 modules.config。
"""

from __future__ import annotations

import copy
import errno
import http.client
import ipaddress
import json
import os
import re
import shlex
import shutil
import socket
import stat
import tempfile
import time
import tomllib
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from modules.compat_posix import (
    SAFE_O_CLOEXEC,
    SAFE_O_DIRECTORY,
    SAFE_O_NOFOLLOW,
    SAFE_O_NONBLOCK,
)
from modules.config import APP_ROOT, ENGINE_SPECS, HOME_DIR
from modules.db import HubDatabase

MCP_SETTING_KEY = "mcp_registry_v1"
ASSISTANTS_SETTING_KEY = "assistants_registry_v1"
THREAD_COWORK_SETTING_KEY = "thread_cowork_v1"

VALID_MCP_TRANSPORTS = ("stdio", "sse", "http")
MCP_TARGETS = ("agy", "codex", "droid", "pi", "claude", "gemini", "kimi", "workbuddy")
MCP_TARGET_LABELS = {
    "agy": "AGY",
    "codex": "Codex",
    "droid": "Droid",
    "pi": "Pi",
    "claude": "Claude Code",
    "gemini": "Gemini CLI",
    "kimi": "Kimi Code",
    "workbuddy": "WorkBuddy",
}
SKILL_SYNC_TARGETS = MCP_TARGETS
# 保留旧版目录常量，避免破坏既有导入；新逻辑统一使用技能目标映射。
CLI_HOME_DIRS = (".claude", ".codex", ".gemini", ".kimi-code", ".kimi", ".workbuddy")

_MCP_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,48}$")
_SKILL_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
_SECRET_KEY_RE = re.compile(r"(KEY|TOKEN|SECRET|AUTH|PASS)", re.I)
_TOML_TABLE_RE = re.compile(r"^\s*\[\[?\s*mcp_servers\s*\.\s*(?:\"([^\"]+)\"|'([^']+)'|([A-Za-z0-9_-]+))")
_ANY_TABLE_RE = re.compile(r"^\s*\[\[?")
_MASK_PREFIX = "***"


# ---------------------------------------------------------------------------
# 通用小工具
# ---------------------------------------------------------------------------

def _now() -> float:
    return time.time()


def _entry_ts(entry: object) -> float:
    if not isinstance(entry, dict):
        return 0.0
    try:
        return float(entry.get("updated_at") or 0)
    except (TypeError, ValueError):
        return 0.0


def _clean_str_list(value: object) -> list[str]:
    """把任意输入整理成去重、去空白的字符串列表。"""
    if value is None:
        return []
    if not isinstance(value, (list, tuple)):
        raise ValueError("列表字段必须是数组")
    result: list[str] = []
    for item in value:
        text = str(item).strip()
        if text and text not in result:
            result.append(text)
    return result


def _agy_account_dirs(home: Path) -> list[Path]:
    """只列出真实账号目录，不跟随软链，避免写出预期目录。"""
    root = home / ".engine-accounts" / "agy"
    try:
        if not root.is_dir():
            return []
        return sorted(
            (path for path in root.iterdir() if path.is_dir() and not path.is_symlink()),
            key=lambda path: path.name,
        )
    except OSError:
        return []


def _target_installed(target: str) -> bool:
    """优先使用引擎配置中的二进制，其次在 PATH 中查找目标名。"""
    specs = ENGINE_SPECS if isinstance(ENGINE_SPECS, dict) else {}
    spec = specs.get(target) if isinstance(specs.get(target), dict) else {}
    binary = str(spec.get("binary") or "").strip()
    candidate = os.path.expanduser(binary) if binary else target
    return shutil.which(candidate) is not None


# ---------------------------------------------------------------------------
# 一、统一 MCP 配置中心
# ---------------------------------------------------------------------------

def mask_secret_map(mapping: object) -> dict[str, object]:
    """对键名含 KEY/TOKEN/SECRET/AUTH/PASS 的值脱敏，仅保留末四位。"""
    if not isinstance(mapping, dict):
        return {}
    result: dict[str, object] = {}
    for raw_key, value in mapping.items():
        key = str(raw_key)
        if _SECRET_KEY_RE.search(key) and isinstance(value, str):
            if value.startswith(_MASK_PREFIX):
                result[key] = value
            else:
                result[key] = (_MASK_PREFIX + value[-4:]) if value else ""
        elif isinstance(value, dict):
            result[key] = mask_secret_map(value)
        else:
            result[key] = value
    return result


def _mask_server(server: dict) -> dict:
    masked = copy.deepcopy(server)
    masked["headers"] = mask_secret_map(masked.get("headers") or {})
    masked["env"] = mask_secret_map(masked.get("env") or {})
    return masked


def _load_registry(db: HubDatabase) -> list[dict]:
    raw = db.get_setting(MCP_SETTING_KEY, {})
    servers = raw.get("servers") if isinstance(raw, dict) else raw
    if not isinstance(servers, list):
        return []
    return [copy.deepcopy(item) for item in servers if isinstance(item, dict) and item.get("id")]


def _save_registry(db: HubDatabase, servers: list[dict]) -> None:
    db.set_setting(MCP_SETTING_KEY, {"version": 1, "servers": servers, "updated_at": _now()})


def list_mcp_servers(db: HubDatabase, include_secrets: bool = False) -> list[dict]:
    """列出注册表中的 MCP；默认对 headers/env 中的敏感值脱敏。"""
    servers = _load_registry(db)
    if include_secrets:
        return servers
    return [_mask_server(server) for server in servers]


def _merge_secret_map(old: object, incoming: object, field: str) -> dict[str, str]:
    """合并 headers/env：*** 开头的占位值沿用旧值，避免脱敏展示后误清空。"""
    old_map = old if isinstance(old, dict) else {}
    if incoming is None:
        return {str(k): str(v) for k, v in old_map.items()}
    if not isinstance(incoming, dict):
        raise ValueError(f"{field} 必须是对象")
    merged: dict[str, str] = {}
    for raw_key, value in incoming.items():
        if not isinstance(raw_key, str) or not raw_key.strip():
            raise ValueError(f"{field} 的键必须是非空字符串")
        if value is None or isinstance(value, (dict, list)):
            raise ValueError(f"{field} 的值必须是字符串")
        text = str(value)
        if text.startswith(_MASK_PREFIX):
            if raw_key in old_map:
                merged[raw_key] = str(old_map[raw_key])
            continue
        merged[raw_key] = text
    return merged


def upsert_mcp_server(db: HubDatabase, payload: dict) -> dict:
    """新增或更新一个 MCP，返回脱敏后的服务定义。"""
    if not isinstance(payload, dict):
        raise ValueError("payload 必须是字典")
    server_id = str(payload.get("id") or "").strip()
    if not _MCP_ID_RE.fullmatch(server_id):
        raise ValueError("id 只能包含字母、数字、下划线和短横线，长度 1~48")

    servers = _load_registry(db)
    index = next((i for i, item in enumerate(servers) if item.get("id") == server_id), -1)
    old = copy.deepcopy(servers[index]) if index >= 0 else {}
    server = _build_mcp_server(payload, old)
    if index >= 0:
        servers[index] = server
    else:
        servers.append(server)
    _save_registry(db, servers)
    return _mask_server(server)


def _build_mcp_server(payload: dict, old: dict | None = None) -> dict:
    """校验并构造 MCP 定义；不访问数据库，供保存与预览共用。"""
    old = old or {}
    server_id = str(payload.get("id") or "").strip()
    if not _MCP_ID_RE.fullmatch(server_id):
        raise ValueError("id 只能包含字母、数字、下划线和短横线，长度 1~48")
    name = str(payload.get("name") or old.get("name") or "").strip()
    if not name:
        raise ValueError("name 不能为空")
    transport = str(payload.get("transport") or old.get("transport") or "stdio").strip().lower()
    if transport not in VALID_MCP_TRANSPORTS:
        raise ValueError("transport 必须是 stdio、sse 或 http")

    command = str(payload.get("command", old.get("command", "")) or "").strip()
    raw_args = payload.get("args", old.get("args", []))
    if raw_args is None:
        raw_args = []
    if not isinstance(raw_args, (list, tuple)) or any(not isinstance(arg, str) for arg in raw_args):
        raise ValueError("args 必须是字符串数组")
    args = list(raw_args)
    if (
        transport == "stdio"
        and not args
        and any(char.isspace() for char in command)
        and not Path(command).expanduser().is_file()
    ):
        try:
            command_parts = shlex.split(command)
        except ValueError as exc:
            raise ValueError(f"command 无法拆分：{exc}") from exc
        if not command_parts:
            raise ValueError("stdio 类型必须提供 command")
        command, args = command_parts[0], command_parts[1:]

    url = str(payload.get("url", old.get("url", "")) or "").strip()
    if transport == "stdio" and not command:
        raise ValueError("stdio 类型必须提供 command")
    if transport != "stdio" and not url.lower().startswith(("http://", "https://")):
        raise ValueError("sse/http 类型必须提供 http(s) 地址")

    headers = _merge_secret_map(old.get("headers"), payload.get("headers") if "headers" in payload else None, "headers")
    env = _merge_secret_map(old.get("env"), payload.get("env") if "env" in payload else None, "env")

    enabled = payload.get("enabled", old.get("enabled", True))
    if not isinstance(enabled, bool):
        raise ValueError("enabled 必须是布尔值")
    if "targets" in payload:
        if not isinstance(payload["targets"], (list, tuple)):
            raise ValueError("targets 必须是数组")
        targets: list[str] = []
        for item in payload["targets"]:
            target = str(item).strip().lower()
            if target not in MCP_TARGETS:
                raise ValueError(f"未知的同步目标：{target}")
            if target not in targets:
                targets.append(target)
    else:
        targets = [str(x) for x in old.get("targets") or MCP_TARGETS if str(x) in MCP_TARGETS]

    server = {
        "id": server_id,
        "name": name,
        "transport": transport,
        "command": command,
        "args": args,
        "url": url,
        "headers": headers,
        "env": env,
        "enabled": enabled,
        "targets": targets,
        "description": str(payload.get("description", old.get("description", "")) or "").strip(),
        "created_at": old.get("created_at") or _now(),
        "updated_at": _now(),
    }
    return server


def toggle_mcp_server(db: HubDatabase, server_id: str) -> dict | None:
    """切换 MCP 启用状态并保存；不存在时返回 None。"""
    servers = _load_registry(db)
    for server in servers:
        if server.get("id") == str(server_id):
            server["enabled"] = not bool(server.get("enabled", False))
            server["updated_at"] = _now()
            _save_registry(db, servers)
            return _mask_server(server)
    return None


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """探测不跟随重定向，避免公网地址跳转到内网地址。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _is_public_probe_address(raw: str) -> bool:
    """仅允许公网地址，显式拦截回环、私网、链路本地和保留地址。"""
    try:
        address = ipaddress.ip_address(raw)
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    if (
        address.is_loopback
        or address.is_private
        or address.is_link_local
        or address.is_multicast
        or address.is_reserved
        or address.is_unspecified
        or not address.is_global
    ):
        return False
    return address not in ipaddress.ip_network("100.64.0.0/10")


def _probe_http_url(url: str) -> tuple[bool, str]:
    """执行四秒超时的无重定向 HTTP 探测，并在请求前完成 SSRF 校验。"""
    parsed = urlsplit(url)
    hostname = (parsed.hostname or "").rstrip(".").lower()
    if parsed.scheme not in ("http", "https") or not hostname:
        raise ValueError("探测地址必须是有效的 http(s) URL")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("探测地址不允许包含账号信息")
    if hostname == "localhost" or hostname.endswith(".localhost"):
        raise ValueError("安全策略拒绝探测本地地址")
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError as exc:
        raise ValueError("探测地址端口无效") from exc

    try:
        literal = ipaddress.ip_address(hostname)
    except ValueError:
        literal = None
    if literal is not None:
        addresses = [str(literal)]
    else:
        try:
            addresses = [item[4][0] for item in socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)]
        except OSError as exc:
            raise ValueError(f"探测地址解析失败：{type(exc).__name__}") from exc
    if not addresses or any(not _is_public_probe_address(address) for address in addresses):
        raise ValueError("安全策略拒绝探测本地、回环或私网地址")

    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())
    request = urllib.request.Request(
        url,
        headers={"User-Agent": "CrewDeck-Hub-MCP-Probe/1.0"},
        method="GET",
    )
    try:
        with opener.open(request, timeout=4) as response:
            return True, f"HTTP {response.getcode()}"
    except urllib.error.HTTPError as exc:
        # 收到任何 HTTP 状态码都说明网络可达，但不读取响应体。
        status = exc.code
        exc.close()
        return True, f"HTTP {status}"
    except (urllib.error.URLError, OSError, http.client.HTTPException, ValueError) as exc:
        return False, f"探测失败：{type(exc).__name__}"


def dry_run_mcp_server(payload: dict, probe: bool = False) -> dict:
    """预览 MCP 配置合法性；按需附加安全 HTTP 探测结果。"""
    command_found: bool | None = None
    try:
        server = _build_mcp_server(payload)
        if server["transport"] == "stdio":
            command = server["command"]
            if Path(command).is_absolute():
                command_found = command_path_is_executable(Path(command))
            else:
                command_found = shutil.which(command) is not None
        else:
            parsed = urlsplit(server["url"])
            if parsed.scheme not in ("http", "https") or not parsed.hostname:
                raise ValueError("sse/http 类型必须提供有效的 http(s) 地址")
            # 提前触发端口校验，避免无效端口进入后续探测。
            _ = parsed.port
    except (ValueError, TypeError, OSError) as exc:
        return {"ok": False, "error": str(exc), "command_found": command_found}

    result: dict[str, Any] = {"ok": True, "error": None, "command_found": command_found}
    if (probe or bool(payload.get("probe"))) and server["transport"] in ("http", "sse"):
        try:
            reachable, detail = _probe_http_url(server["url"])
        except (ValueError, OSError) as exc:
            reachable, detail = False, str(exc)
        result.update(reachable=reachable, detail=detail)
    return result


def command_path_is_executable(path: Path) -> bool:
    """仅检查文件属性，不启动命令。"""
    return path.is_file() and os.access(path, os.X_OK)



def delete_mcp_server(db: HubDatabase, server_id: str) -> bool:
    servers = _load_registry(db)
    remaining = [item for item in servers if item.get("id") != str(server_id)]
    if len(remaining) == len(servers):
        return False
    _save_registry(db, remaining)
    return True


def _normalise_transport(raw: object, command: str, url: str) -> str:
    value = str(raw or "").strip().lower().replace("_", "-")
    if value in VALID_MCP_TRANSPORTS:
        return value
    if value in ("streamable-http", "http-stream", "streamable"):
        return "http"
    if command:
        return "stdio"
    if url:
        return "http"
    return "stdio"


def _normalise_detected(cli: str, slug: object, entry: object) -> dict | None:
    """把各 CLI 的原始条目收敛成白名单字段，顺带丢弃 OAuth/token 等敏感字段。"""
    if not isinstance(entry, dict):
        return None
    server_id = str(slug)
    if not _MCP_ID_RE.fullmatch(server_id):
        return None
    command = entry.get("command")
    if isinstance(command, list):
        command = " ".join(str(part) for part in command)
    command = str(command or "").strip()
    raw_args = entry.get("args")
    args = [str(arg) for arg in raw_args] if isinstance(raw_args, list) else []
    url = entry.get("url") or entry.get("httpUrl") or entry.get("serverUrl")
    url = str(url or "").strip()
    transport = _normalise_transport(entry.get("transport") or entry.get("type"), command, url)
    if transport == "stdio" and not command:
        return None
    if transport != "stdio" and not url:
        return None
    return {
        "id": server_id,
        "name": str(entry.get("name") or server_id).strip() or server_id,
        "transport": transport,
        "command": command if transport == "stdio" else "",
        "args": args if transport == "stdio" else [],
        "url": url if transport != "stdio" else "",
        "headers": mask_secret_map(entry.get("headers") or entry.get("http_headers") or {}),
        "env": mask_secret_map(entry.get("env") or {}),
        "enabled": bool(entry.get("enabled", True)),
        "targets": [cli],
        "description": str(entry.get("description") or "").strip(),
    }


def _read_json_dict(path: Path) -> tuple[dict, str | None]:
    if not path.exists():
        return {}, None
    try:
        with path.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        return {}, f"读取失败：{type(exc).__name__}"
    if not isinstance(data, dict):
        return {}, "配置文件顶层不是 JSON 对象"
    return data, None


def _collect_mcp_table(cli: str, table: object, result: dict, seen: dict, source_path: Path | None = None) -> None:
    if not isinstance(table, dict):
        return
    result.setdefault(cli, [])
    seen.setdefault(cli, set())
    for slug, entry in table.items():
        server_id = str(slug)
        if server_id in seen[cli]:
            continue
        item = _normalise_detected(cli, server_id, entry)
        if item:
            if source_path is not None:
                item["source_path"] = str(source_path)
            result[cli].append(item)
            seen[cli].add(server_id)


def _mcp_config_paths(home: Path) -> dict[str, Path]:
    return {
        "agy": home / ".gemini" / "config" / "mcp_config.json",
        "codex": home / ".codex" / "config.toml",
        "droid": home / ".factory" / "mcp.json",
        "pi": home / ".pi" / "agent" / "mcp.json",
        "claude": home / ".claude.json",
        "gemini": home / ".gemini" / "settings.json",
        "kimi": home / ".kimi-code" / "mcp.json",
        "workbuddy": home / ".workbuddy" / "mcp.json",
    }


def _kimi_legacy_mcp_path(home: Path) -> Path:
    return home / ".kimi" / "mcp.json"


def list_mcp_targets(home_dir: str | Path | None = None) -> list[dict[str, Any]]:
    """列出 MCP 同步目标、本机 CLI 安装状态与配置文件存在性。"""
    home = Path(home_dir if home_dir is not None else HOME_DIR).expanduser()
    paths = _mcp_config_paths(home)
    result: list[dict[str, Any]] = []
    for target in MCP_TARGETS:
        path = paths[target]
        config_exists = path.exists() or (target == "kimi" and _kimi_legacy_mcp_path(home).exists())
        result.append({
            "id": target,
            "label": MCP_TARGET_LABELS[target],
            "config_path": str(path),
            "installed": _target_installed(target),
            "config_exists": config_exists,
        })
    return result


def detect_local_mcp_servers(home_dir: str | Path = HOME_DIR) -> dict[str, list[dict]]:
    """只读探测本机 CLI 与已安装插件的 MCP 配置，返回脱敏后的结果。"""
    home = Path(home_dir).expanduser()
    result: dict[str, list[dict]] = {target: [] for target in MCP_TARGETS}
    seen: dict[str, set[str]] = {target: set() for target in MCP_TARGETS}

    def collect_json(cli: str, path: Path) -> None:
        data, _ = _read_json_dict(path)
        try:
            source_path = path.relative_to(home)
        except ValueError:
            source_path = path
        _collect_mcp_table(cli, data.get("mcpServers"), result, seen, source_path)

    collect_json("claude", home / ".claude.json")
    collect_json("gemini", home / ".gemini" / "settings.json")
    collect_json("agy", home / ".gemini" / "config" / "mcp_config.json")
    collect_json("agy", home / ".gemini" / "antigravity-cli" / "mcp_config.json")
    kimi_mcp_path = home / ".kimi-code" / "mcp.json"
    collect_json("kimi", kimi_mcp_path if kimi_mcp_path.exists() else _kimi_legacy_mcp_path(home))
    collect_json("workbuddy", home / ".workbuddy" / "mcp.json")
    collect_json("workbuddy", home / ".codebuddy" / "mcp.json")
    collect_json("workbuddy", home / ".codebuddy" / "settings.json")

    for cli, config_dir in (("droid", home / ".factory"), ("pi", home / ".pi" / "agent")):
        for filename in ("mcp.json", "settings.json"):
            collect_json(cli, config_dir / filename)

    # 多账号 AGY 配置只读取明确的 MCP 文件，不接触账号或 OAuth 数据。
    for account in _agy_account_dirs(home):
        for relative in (".gemini/config/mcp_config.json", ".gemini/antigravity-cli/mcp_config.json"):
            collect_json("agy", account / relative)

    # 已安装插件的 MCP 清单与 CLI 分组对应，附加分组仅在有发现时返回。
    for cli, plugin_roots in (
        ("agy", (home / ".gemini/config/plugins", home / ".gemini/antigravity-cli/builtin/plugins")),
        ("codex", (home / ".codex/plugins",)),
        ("pi", (home / ".pi/agent/plugins",)),
    ):
        for plugin_root in plugin_roots:
            for plugin_dir in sorted(plugin_root.glob("*")):
                for filename in ("mcp_config.json", ".mcp.json", "mcp.json", "settings.json"):
                    collect_json(cli, plugin_dir / filename)

    codex_data: dict = {}
    try:
        codex_data = tomllib.loads((home / ".codex" / "config.toml").read_text(encoding="utf-8"))
    except (OSError, ValueError, tomllib.TOMLDecodeError):
        codex_data = {}
    try:
        codex_source = (home / ".codex" / "config.toml").relative_to(home)
    except ValueError:
        codex_source = home / ".codex" / "config.toml"
    _collect_mcp_table("codex", codex_data.get("mcp_servers"), result, seen, codex_source)
    return {key: value for key, value in result.items() if key in MCP_TARGETS or value}


def import_detected_mcp(db: HubDatabase, home_dir: str | Path = HOME_DIR) -> dict:
    """导入探测到的 MCP；同 id 已存在时跳过，不覆盖人工配置。"""
    detected = detect_local_mcp_servers(home_dir)
    known = {str(item.get("id")) for item in _load_registry(db)}
    imported = skipped = total = 0
    for cli, entries in detected.items():
        for item in entries:
            total += 1
            if item["id"] in known:
                skipped += 1
                continue
            # 保留探测结果中的合法同步目标，供导入后直接定向同步。
            targets = [target for target in item.get("targets") or [] if target in MCP_TARGETS]
            try:
                upsert_mcp_server(db, {**item, "enabled": True, "targets": targets})
            except ValueError:
                skipped += 1
                continue
            known.add(item["id"])
            imported += 1
    return {"imported": imported, "skipped": skipped, "total": total}


def _is_ready_server(server: dict) -> bool:
    transport = server.get("transport")
    if transport not in VALID_MCP_TRANSPORTS:
        return False
    if transport == "stdio":
        return bool(str(server.get("command") or "").strip())
    return str(server.get("url") or "").lower().startswith(("http://", "https://"))


def _server_to_json_entry(server: dict, target: str) -> dict:
    """生成单 CLI 的 JSON 条目；gemini 使用 httpUrl 表达 Streamable HTTP。"""
    transport = server["transport"]
    entry: dict = {}
    if transport == "stdio":
        entry["command"] = str(server.get("command") or "")
        if target == "agy" or server.get("args"):
            entry["args"] = [str(arg) for arg in server.get("args") or []]
        if target == "agy":
            if isinstance(server.get("env"), dict) and server["env"]:
                entry["env"] = dict(server["env"])
            return entry
    elif target == "gemini":
        entry["httpUrl" if transport == "http" else "url"] = str(server.get("url") or "")
    else:
        entry["type"] = transport
        entry["url"] = str(server.get("url") or "")
    if isinstance(server.get("headers"), dict) and server["headers"]:
        entry["headers"] = dict(server["headers"])
    if target != "agy" and isinstance(server.get("env"), dict) and server["env"]:
        entry["env"] = dict(server["env"])
    return entry


def _write_with_backup(path: Path, text: str, app_root: str | Path, target: str, dry_run: bool) -> str | None:
    """原子写入；写前备份到 backups/mcp-sync 并保留原文件权限。"""
    if dry_run:
        return None
    path.parent.mkdir(parents=True, exist_ok=True)
    backup_path: Path | None = None
    mode = 0o600
    if path.exists():
        mode = path.stat().st_mode & 0o7777
        backup_dir = Path(app_root) / "backups" / "mcp-sync"
        backup_dir.mkdir(parents=True, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S") + f"-{time.time_ns() % 1_000_000_000:09d}"
        backup_path = backup_dir / f"{target}-{stamp}{path.suffix or '.bak'}"
        shutil.copy2(path, backup_path)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return str(backup_path) if backup_path else None


def _sync_json_target(
    target: str,
    path: Path,
    servers: list[dict],
    app_root: str | Path,
    dry_run: bool,
    prune_ids: set[str] | None = None,
) -> tuple[str | None, str | None]:
    data, error = _read_json_dict(path)
    if error:
        return None, error
    table = data.get("mcpServers")
    if table is None:
        table = {}
        data["mcpServers"] = table
    if not isinstance(table, dict):
        return None, "mcpServers 必须是 JSON 对象，已跳过以保护原文件"
    for server_id in prune_ids or set():
        table.pop(server_id, None)
    for server in servers:
        table[str(server["id"])] = _server_to_json_entry(server, target)
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    return _write_with_backup(path, text, app_root, target, dry_run), None


def _toml_string(value: object) -> str:
    return json.dumps(str(value), ensure_ascii=False)


def _toml_block(server: dict) -> str:
    server_id = server["id"]
    lines = [f"[mcp_servers.{server_id}]"]
    if server["transport"] == "stdio":
        lines.append(f"command = {_toml_string(server.get('command') or '')}")
        if server.get("args"):
            lines.append("args = [" + ", ".join(_toml_string(arg) for arg in server["args"]) + "]")
    else:
        lines.append(f"url = {_toml_string(server.get('url') or '')}")
    for field in ("env", "headers"):
        values = server.get(field)
        if isinstance(values, dict) and values:
            lines.append("")
            lines.append(f"[mcp_servers.{server_id}.{field}]")
            for key, value in values.items():
                lines.append(f"{_toml_string(key)} = {_toml_string(value)}")
    return "\n".join(lines)


def _strip_managed_toml(text: str, managed_ids: set[str]) -> str:
    """逐段保留非托管内容，只剔除本次受管理 id 的所有表段。"""
    kept: list[str] = []
    skipping = False
    for line in text.splitlines():
        if _ANY_TABLE_RE.match(line):
            match = _TOML_TABLE_RE.match(line)
            table_id = next((group for group in match.groups() if group), "") if match else ""
            skipping = bool(table_id) and table_id in managed_ids
        if not skipping:
            kept.append(line)
    while kept and not kept[-1].strip():
        kept.pop()
    return "\n".join(kept)


def _sync_toml_target(
    path: Path,
    servers: list[dict],
    app_root: str | Path,
    dry_run: bool,
    prune_ids: set[str] | None = None,
) -> tuple[str | None, str | None]:
    text = ""
    if path.exists():
        try:
            text = path.read_text(encoding="utf-8")
            tomllib.loads(text)
        except (OSError, ValueError, tomllib.TOMLDecodeError) as exc:
            return None, f"现有 TOML 无法解析：{type(exc).__name__}"
    managed = {str(server["id"]) for server in servers} | (prune_ids or set())
    kept = _strip_managed_toml(text, managed)
    blocks = "\n\n".join(_toml_block(server) for server in servers)
    new_text = (kept + "\n\n" if kept else "") + blocks + "\n"
    try:
        tomllib.loads(new_text)
    except tomllib.TOMLDecodeError as exc:
        return None, f"生成的 TOML 校验失败：{exc}"
    return _write_with_backup(path, new_text, app_root, "codex", dry_run), None


def sync_mcp_to_clis(
    db: HubDatabase,
    targets: object = None,
    home_dir: str | Path = HOME_DIR,
    app_root: str | Path = APP_ROOT,
    dry_run: bool = False,
    prune_disabled: bool = False,
) -> dict:
    """合并托管 MCP；可选清理已停用或未勾选当前目标的托管项。"""
    chosen: list[str] = []
    for raw_target in targets if targets is not None else MCP_TARGETS:
        target = str(raw_target).strip().lower()
        if target not in MCP_TARGETS:
            raise ValueError(f"未知的同步目标：{target}")
        if target not in chosen:
            chosen.append(target)

    home = Path(home_dir).expanduser()
    paths = _mcp_config_paths(home)
    servers = _load_registry(db)
    results: list[dict] = []
    for target in chosen:
        path = paths[target]
        assigned = [item for item in servers if target in (item.get("targets") or [])]
        active = [item for item in assigned if item.get("enabled") and _is_ready_server(item)]
        active_ids = {str(item["id"]) for item in active}
        skipped = [str(item["id"]) for item in assigned if str(item["id"]) not in active_ids]
        prune_ids = {
            str(item["id"])
            for item in servers
            if prune_disabled
            and (not item.get("enabled", False) or target not in (item.get("targets") or []))
        }
        pruned_ids = [str(item["id"]) for item in servers if str(item["id"]) in prune_ids]
        result = {
            "target": target,
            "path": str(path),
            "ok": True,
            "synced_ids": [],
            "skipped_ids": skipped,
            "pruned_ids": [],
            "backup_path": None,
            "error": None,
            "account_sync_count": 0,
            "synced_accounts": [],
        }
        if not active and not prune_ids:
            results.append(result)
            continue
        try:
            if target == "codex":
                backup, error = _sync_toml_target(path, active, app_root, dry_run, prune_ids)
            else:
                backup, error = _sync_json_target(target, path, active, app_root, dry_run, prune_ids)
            if error:
                result.update(ok=False, error=error, skipped_ids=[str(item["id"]) for item in assigned])
            else:
                result.update(
                    synced_ids=[str(item["id"]) for item in active],
                    pruned_ids=pruned_ids,
                    backup_path=backup,
                )
                if target == "agy":
                    account_errors: list[str] = []
                    for account in _agy_account_dirs(home):
                        account_path = account / ".gemini" / "config" / "mcp_config.json"
                        try:
                            _account_backup, account_error = _sync_json_target(
                                "agy", account_path, active, app_root, dry_run, prune_ids,
                            )
                        except Exception as exc:  # 单个账号失败不影响其余账号
                            account_error = f"{type(exc).__name__}: {exc}"
                        if account_error:
                            account_errors.append(f"{account.name}: {account_error}")
                        else:
                            result["synced_accounts"].append(account.name)
                    result["account_sync_count"] = len(result["synced_accounts"])
                    if account_errors:
                        result.update(ok=False, error="部分 AGY 账号同步失败：" + "；".join(account_errors))
        except Exception as exc:  # 单个目标失败不影响其余目标
            result.update(
                ok=False,
                error=f"{type(exc).__name__}: {exc}",
                skipped_ids=[str(item["id"]) for item in assigned],
            )
        results.append(result)
    return {"dry_run": bool(dry_run), "results": results}


# ---------------------------------------------------------------------------
# 二、三层 Skills 体系
# ---------------------------------------------------------------------------

def _skill_target_dirs(home: Path) -> dict[str, list[Path]]:
    """返回八个技能同步目标的基础目录，AGY 账号目录在同步时追加。"""
    return {
        "agy": [home / ".gemini/config/skills", home / ".gemini/antigravity-cli/skills"],
        "codex": [home / ".codex/skills"],
        "droid": [home / ".factory/skills"],
        "pi": [home / ".pi/agent/skills"],
        "claude": [home / ".claude/skills"],
        "gemini": [home / ".gemini/skills"],
        "kimi": [home / ".kimi-code/skills"],
        "workbuddy": [home / ".workbuddy/skills"],
    }


def _skill_sync_dirs(home: Path) -> dict[str, list[Path]]:
    """在基础目录上追加已存在的 AGY 多账号技能目录。"""
    dirs = _skill_target_dirs(home)
    dirs["agy"].extend(
        account / ".gemini" / "config" / "skills"
        for account in _agy_account_dirs(home)
    )
    return dirs


def list_skill_targets(home_dir: str | Path | None = None) -> list[dict[str, Any]]:
    """列出八个技能同步目标、安装状态与可用于软链的目录。"""
    home = Path(home_dir if home_dir is not None else HOME_DIR).expanduser()
    dirs = _skill_sync_dirs(home)
    return [
        {
            "id": target,
            "label": MCP_TARGET_LABELS[target],
            "installed": _target_installed(target),
            "skill_dirs": [str(path) for path in dirs[target]],
        }
        for target in SKILL_SYNC_TARGETS
    ]


def _skill_link_points_to(link: Path, source_abs: Path) -> bool:
    """仅当软链确实指向指定技能目录时才允许清理。"""
    if not link.is_symlink():
        return False
    try:
        return link.resolve(strict=False) == source_abs
    except (OSError, RuntimeError):
        return False


def sync_skill_links(
    slug: str,
    targets: object = None,
    home_dir: str | Path = HOME_DIR,
) -> dict:
    """为自定义技能建立软链，并仅清理未选中目标中的旧软链。"""
    slug = str(slug).strip()
    if not _SKILL_SLUG_RE.fullmatch(slug):
        raise ValueError("slug 必须以小写字母或数字开头，只能含小写字母、数字、下划线和短横线，长度 1~48")
    if targets is not None and not isinstance(targets, (list, tuple)):
        raise ValueError("targets 必须是数组")
    chosen: list[str] = []
    for raw_target in targets if targets is not None else SKILL_SYNC_TARGETS:
        target = str(raw_target).strip().lower()
        if target not in SKILL_SYNC_TARGETS:
            raise ValueError(f"未知的技能同步目标：{target}")
        if target not in chosen:
            chosen.append(target)

    home = Path(home_dir).expanduser()
    source = home / ".agents" / "skills" / slug
    if not source.is_dir():
        raise FileNotFoundError("自定义技能不存在")
    source_abs = source.resolve(strict=False)
    all_dirs = _skill_sync_dirs(home)
    links: dict[str, dict] = {}
    cleaned: dict[str, list[str]] = {}
    errors: list[dict[str, str]] = []

    for target in SKILL_SYNC_TARGETS:
        selected = target in chosen
        paths: list[str] = []
        removed: list[str] = []
        target_errors: list[str] = []
        for skills_dir in all_dirs[target]:
            link = skills_dir / slug
            if not selected:
                if _skill_link_points_to(link, source_abs):
                    try:
                        link.unlink()
                        removed.append(str(link))
                    except OSError as exc:
                        target_errors.append(f"{link}: {type(exc).__name__}")
                continue
            try:
                skills_dir.mkdir(parents=True, exist_ok=True)
                if link.is_symlink():
                    if _skill_link_points_to(link, source_abs):
                        paths.append(str(link))
                        continue
                    target_errors.append(f"{link}: 同名软链指向其他目录，未覆盖")
                    continue
                if link.exists():
                    target_errors.append(f"{link}: 同名文件已存在，未覆盖")
                    continue
                os.symlink(source_abs, link, target_is_directory=True)
                paths.append(str(link))
            except OSError as exc:
                target_errors.append(f"{link}: {type(exc).__name__}")
        if selected:
            links[target] = {
                "ok": not target_errors,
                "path": paths[0] if paths else None,
                "paths": paths,
                "error": target_errors[0] if target_errors else None,
            }
        else:
            cleaned[target] = removed
        errors.extend({"target": target, "error": error} for error in target_errors)

    return {
        "slug": slug,
        "source": str(source),
        "targets": chosen,
        "links": links,
        "cleaned": cleaned,
        "errors": errors,
    }


_DIR_OPEN_FLAGS = os.O_RDONLY | SAFE_O_DIRECTORY | SAFE_O_NOFOLLOW | SAFE_O_CLOEXEC
_READ_FILE_FLAGS = os.O_RDONLY | SAFE_O_NOFOLLOW | SAFE_O_NONBLOCK | SAFE_O_CLOEXEC
_WRITE_FILE_FLAGS = os.O_WRONLY | os.O_CREAT | SAFE_O_NOFOLLOW | SAFE_O_NONBLOCK | SAFE_O_CLOEXEC
_NEW_SKILL_FILE_MODE = 0o600


def _open_dir_nofollow(path: Path) -> int:
    """从根目录逐级打开目录，任何一级软链或非目录都被拒绝。"""
    path = Path(os.path.abspath(os.fspath(path)))
    fd = os.open(path.anchor, _DIR_OPEN_FLAGS)
    try:
        for part in path.parts[1:]:
            child = os.open(part, _DIR_OPEN_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except Exception:
        os.close(fd)
        raise


def _open_child_dir(parent_fd: int, name: str, create: bool = False) -> int:
    """基于已打开父目录安全打开子目录，可选创建，但绝不跟随软链。"""
    try:
        return os.open(name, _DIR_OPEN_FLAGS, dir_fd=parent_fd)
    except FileNotFoundError:
        if not create:
            raise
        try:
            os.mkdir(name, 0o777, dir_fd=parent_fd)
        except FileExistsError:
            pass
        return os.open(name, _DIR_OPEN_FLAGS, dir_fd=parent_fd)


def _open_regular_file(
    parent_fd: int,
    name: str,
    flags: int = _READ_FILE_FLAGS,
    mode: int = _NEW_SKILL_FILE_MODE,
) -> int:
    """打开单个普通文件；软链、目录、FIFO 等均在读取或写入前拒绝。"""
    # mode 只用于 O_CREAT 新建文件；显式 0600 避免默认 0777 带入执行位，既有权限不变。
    fd = os.open(name, flags, mode, dir_fd=parent_fd)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(errno.EINVAL, "不是普通文件", name)
        return fd
    except Exception:
        os.close(fd)
        raise


def _read_regular_file_at(parent_fd: int, name: str) -> bytes:
    fd = _open_regular_file(parent_fd, name)
    try:
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            return handle.read()
    finally:
        if fd >= 0:
            os.close(fd)


def _read_optional_regular_file_at(parent_fd: int, name: str) -> bytes | None:
    """读取可选普通文件；把软链/非普通文件转成明确的值错误。"""
    try:
        return _read_regular_file_at(parent_fd, name)
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EINVAL, errno.EISDIR):
            raise ValueError(f"{name} 不能是软链或非普通文件") from exc
        raise


def _read_regular_bytes(path: Path) -> bytes:
    parent_fd = _open_dir_nofollow(path.parent)
    try:
        return _read_regular_file_at(parent_fd, path.name)
    finally:
        os.close(parent_fd)


def _write_regular_file_at(parent_fd: int, name: str, text: str) -> None:
    """通过 dirfd 安全改写普通文件，O_NOFOLLOW 阻止改写软链目标。"""
    fd = _open_regular_file(parent_fd, name, _WRITE_FILE_FLAGS)
    try:
        os.ftruncate(fd, 0)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            fd = -1
            handle.write(text)
    finally:
        if fd >= 0:
            os.close(fd)


def _absolute_root(path: str | Path) -> Path:
    """返回规范绝对路径但不解析软链，供已授权工作区逐级 O_NOFOLLOW 校验。"""
    return Path(os.path.abspath(os.fspath(Path(path).expanduser())))


def _resolved_root(path: str | Path) -> Path:
    """仅解析显式信任根；根内各层仍由 O_NOFOLLOW 逐级校验。"""
    try:
        return Path(path).expanduser().resolve(strict=False)
    except (OSError, RuntimeError):
        return Path(path).expanduser()


def _canonical_roots(paths: object) -> tuple[Path, ...]:
    roots: list[Path] = []
    for path in paths or ():
        try:
            root = Path(path).expanduser().resolve(strict=False)
        except (OSError, RuntimeError):
            continue
        if root not in roots:
            roots.append(root)
    return tuple(roots)


def _allowed_symlink_target(path: Path, allowed_roots: tuple[Path, ...]) -> Path | None:
    """只放行解析后仍位于受信技能根内的目录软链。"""
    if not allowed_roots:
        return None
    try:
        target = path.resolve(strict=True)
        if not target.is_dir():
            return None
    except (OSError, RuntimeError):
        return None
    for root in allowed_roots:
        try:
            target.relative_to(root)
        except ValueError:
            continue
        if target != root:
            return target
    return None


def _safe_glob_files(base: Path, pattern: str, allowed_link_roots: tuple[Path, ...] = ()) -> list[Path]:
    """安全匹配技能文件；通配目录不跟随软链，受信目录软链需仍在技能根内。"""
    parts = Path(pattern).parts
    if not parts or Path(pattern).is_absolute() or ".." in parts:
        return []
    try:
        base_fd = _open_dir_nofollow(base)
    except OSError:
        return []
    results: list[Path] = []

    def walk(parent_fd: int, current: Path, index: int) -> None:
        part = parts[index]
        last = index == len(parts) - 1
        if part == "*":
            try:
                with os.scandir(parent_fd) as iterator:
                    entries = list(iterator)
            except OSError:
                return
            for entry in entries:
                try:
                    if last:
                        if entry.is_file(follow_symlinks=False):
                            results.append(current / entry.name)
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        child_fd = os.open(entry.name, _DIR_OPEN_FLAGS, dir_fd=parent_fd)
                        try:
                            walk(child_fd, current / entry.name, index + 1)
                        finally:
                            os.close(child_fd)
                    elif entry.is_symlink():
                        target = _allowed_symlink_target(current / entry.name, allowed_link_roots)
                        if target is None:
                            continue
                        child_fd = _open_dir_nofollow(target)
                        try:
                            walk(child_fd, target, index + 1)
                        finally:
                            os.close(child_fd)
                except OSError:
                    continue
            return
        try:
            if last:
                file_fd = _open_regular_file(parent_fd, part)
                os.close(file_fd)
                results.append(current / part)
            else:
                child_fd = _open_child_dir(parent_fd, part)
                try:
                    walk(child_fd, current / part, index + 1)
                finally:
                    os.close(child_fd)
        except OSError:
            return

    try:
        walk(base_fd, Path(base), 0)
    finally:
        os.close(base_fd)
    return sorted(results, key=str)


def _safe_child_dirs(base: Path) -> list[Path]:
    """列出真实子目录，不跟随软链，供共享技能根发现使用。"""
    try:
        base_fd = _open_dir_nofollow(base)
    except OSError:
        return []
    try:
        with os.scandir(base_fd) as entries:
            return sorted(
                [base / entry.name for entry in entries if entry.is_dir(follow_symlinks=False)],
                key=lambda path: path.name,
            )
    except OSError:
        return []
    finally:
        os.close(base_fd)


def _safe_regular_files(skill_dir: Path) -> list[str]:
    """递归列出技能内普通文件，隐藏过滤由调用方决定，全程不跟随软链。"""
    try:
        root_fd = _open_dir_nofollow(skill_dir)
    except OSError:
        return []
    files: list[str] = []

    def walk(parent_fd: int, relative: Path) -> None:
        try:
            with os.scandir(parent_fd) as iterator:
                entries = list(iterator)
        except OSError:
            return
        for entry in entries:
            child_relative = relative / entry.name
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    child_fd = os.open(entry.name, _DIR_OPEN_FLAGS, dir_fd=parent_fd)
                    try:
                        walk(child_fd, child_relative)
                    finally:
                        os.close(child_fd)
                elif entry.is_file(follow_symlinks=False):
                    files.append(child_relative.as_posix())
            except OSError:
                continue

    try:
        walk(root_fd, Path())
    finally:
        os.close(root_fd)
    return files


def _read_installed_from(skill_dir: Path) -> dict:
    """安全读取可选来源元数据；软链、断链、环和非法 JSON 均按无元数据处理。"""
    try:
        raw = _read_regular_bytes(skill_dir / ".tailai-skill.json")
        data = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, RuntimeError):
        return {}
    return mask_secret_map(data) if isinstance(data, dict) else {}


def _count_skill_files(skill_dir: Path) -> int:
    return len(_safe_regular_files(skill_dir))


def _synced_skill_targets(skill_dir: Path, slug: str, home: Path) -> list[str]:
    source_abs = skill_dir.resolve(strict=False)
    return [
        target
        for target in SKILL_SYNC_TARGETS
        if any(_skill_link_points_to(directory / slug, source_abs) for directory in _skill_sync_dirs(home)[target])
    ]


def _skill_files(skill_dir: Path, limit: int = 100) -> list[str]:
    """列出技能目录内的相对普通文件路径，排除隐藏路径与来源元数据。"""
    files = [
        name for name in _safe_regular_files(skill_dir)
        if not any(part.startswith(".") for part in Path(name).parts)
    ]
    return sorted(files)[:limit]


def _yaml_scalar(raw: object) -> str:
    value = str(raw).strip()
    if not value:
        return ""
    if value[0] == value[-1] and value[0] in ("'", '"'):
        if value[0] == '"':
            try:
                return str(json.loads(value))
            except ValueError:
                pass
        return value[1:-1].replace("''", "'")
    return value


def _parse_tags(raw: object) -> list[str]:
    text = str(raw).strip()
    if not text:
        return []
    if text.startswith("[") and text.endswith("]"):
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        if isinstance(parsed, list):
            return [str(tag).strip() for tag in parsed if str(tag).strip()]
        text = text[1:-1]
    tags: list[str] = []
    for part in text.split(","):
        tag = _yaml_scalar(part)
        if tag and tag not in tags:
            tags.append(tag)
    return tags


def _parse_frontmatter_lines(lines: list[str]) -> dict:
    meta: dict = {}
    current = ""
    for raw_line in lines:
        line = raw_line.rstrip()
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("- ") and current == "tags":
            meta.setdefault("tags", [])
            if not isinstance(meta["tags"], list):
                meta["tags"] = _parse_tags(meta["tags"])
            tag = _yaml_scalar(stripped[2:])
            if tag:
                meta["tags"].append(tag)
            continue
        match = re.match(r"^([A-Za-z0-9_-]+):\s*(.*)$", line)
        if not match:
            if current in ("name", "description") and meta.get(current):
                meta[current] = f"{meta[current]} {stripped}"
            continue
        current = match.group(1).lower()
        value = match.group(2).strip()
        if current == "tags":
            meta["tags"] = _parse_tags(value) if value else []
        else:
            meta[current] = _yaml_scalar(value)
    return meta


def _split_frontmatter(text: str) -> tuple[dict, str]:
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text
    for index in range(1, len(lines)):
        if lines[index].strip() in ("---", "..."):
            return _parse_frontmatter_lines(lines[1:index]), "\n".join(lines[index + 1:])
    return {}, text


def _summarise(text: str, limit: int = 160) -> str:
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


def _read_skill(path: Path) -> dict | None:
    try:
        text = _read_regular_bytes(path).decode("utf-8", errors="replace")
    except OSError:
        return None
    meta, body = _split_frontmatter(text)
    return {"meta": meta, "body": body, "summary": _summarise(body)}


def _skill_item(layer: str, md_path: Path, source: str = "", home: Path | None = None) -> dict | None:
    parsed = _read_skill(md_path)
    if parsed is None:
        return None
    meta = parsed["meta"]
    slug = md_path.parent.name
    raw_tags = meta.get("tags") or []
    if isinstance(raw_tags, str):
        raw_tags = _parse_tags(raw_tags)
    tags = [str(tag).strip() for tag in raw_tags if str(tag).strip()] if isinstance(raw_tags, list) else []
    item = {
        "layer": layer,
        "id": slug,
        "slug": slug,
        "name": str(meta.get("name") or slug).strip() or slug,
        "source": source,
        "description": str(meta.get("description") or "").strip(),
        "tags": tags,
        "path": str(md_path),
        "readonly": layer != "custom",
        "summary": parsed["summary"],
        "installed_from": _read_installed_from(md_path.parent),
    }
    if layer == "custom":
        item["file_count"] = _count_skill_files(md_path.parent)
        item["synced_targets"] = _synced_skill_targets(md_path.parent, slug, home) if home is not None else []
    return item


def list_skills(
    workspace_dir: str | Path | None = None,
    home_dir: str | Path = HOME_DIR,
    app_root: str | Path = APP_ROOT,
) -> list[dict]:
    """按 builtin/custom/workspace/local 顺序扫描 SKILL.md，返回轻量索引。"""
    home = _resolved_root(home_dir)
    root = _resolved_root(app_root)
    layers: list[tuple[str, str, list[tuple[Path, str]]]] = [
        ("builtin", "内置", [("*/SKILL.md", root / "skills" / "builtin")]),
        ("custom", "自定义", [("*/SKILL.md", home / ".agents" / "skills")]),
        ("workspace", "工作区", []),
        ("local", "", []),
    ]
    if workspace_dir:
        workspace = _absolute_root(workspace_dir)
        layers[2][2].extend([
            ("*/SKILL.md", workspace / ".agents" / "skills"),
            ("*/SKILL.md", workspace / ".claude" / "skills"),
            ("*/SKILL.md", workspace / ".codex" / "skills"),
            ("*/SKILL.md", workspace / ".gemini" / "skills"),
        ])

    local_roots = [
        ("Codex", [("*/SKILL.md", home / ".codex/skills"), (".system/*/SKILL.md", home / ".codex/skills")]),
        ("AGY", [("*/SKILL.md", home / relative) for relative in (
            ".gemini/config/skills", ".gemini/antigravity-cli/skills",
            ".gemini/antigravity-cli/builtin/skills", ".gemini/skills",
        )]),
        ("Claude", [("*/SKILL.md", home / ".claude/skills")]),
        ("Droid", [("*/SKILL.md", home / ".factory/skills"), ("*/skill-data/*/SKILL.md", home / ".factory/tools")]),
        ("Pi", [("*/SKILL.md", home / ".pi/agent/skills")]),
        ("Kimi", [("*/SKILL.md", home / ".kimi-code/skills"), ("*/SKILL.md", home / ".kimi/skills")]),
        ("WorkBuddy", [("*/SKILL.md", home / ".workbuddy/skills"), ("*/SKILL.md", home / ".codebuddy/skills")]),
    ]
    # 只有真实 HOME 才允许读取受信任映射，避免临时测试目录串读宿主配置。
    trusted_dirs: set[str] = set()
    try:
        is_real_home = home.resolve(strict=False) == Path(HOME_DIR).expanduser().resolve(strict=False)
    except (OSError, RuntimeError):
        is_real_home = False
    if is_real_home:
        from modules.slash_commands import get_extra_skill_dirs

        for name, relative in get_extra_skill_dirs().items():
            directory = _resolved_root(home / relative)
            trusted_dirs.add(str(directory))
            local_roots.append((name, [("SKILL.md", directory), ("skills/*/SKILL.md", directory)]))

    # 通配外部目录在任何隔离 HOME 下均可发现，不依赖环境变量。
    share = home / ".local/share"
    for directory in _safe_child_dirs(share):
        if not directory.name.endswith("-skill"):
            continue
        if str(directory) in trusted_dirs:
            continue
        local_roots.append((directory.name.removesuffix("-skill"), [
            ("SKILL.md", directory), ("skills/*/SKILL.md", directory),
        ]))
    layers[3][2].extend([(pattern, base) for _source, entries in local_roots for pattern, base in entries])
    local_sources = [source for source, entries in local_roots for _entry in entries]
    custom_root = home / ".agents" / "skills"
    local_link_roots = _canonical_roots(
        [custom_root, *(base for _source, entries in local_roots for _pattern, base in entries)]
    )
    layer_link_roots = {
        "builtin": _canonical_roots([root / "skills" / "builtin"]),
        "custom": _canonical_roots([custom_root]),
        "workspace": (),
        "local": local_link_roots,
    }

    items: list[dict] = []
    seen_paths: set[str] = set()
    seen_local_slugs: set[str] = set()
    local_index = 0
    for layer, source, groups in layers:
        for pattern, base in groups:
            item_source = local_sources[local_index] if layer == "local" else source
            if layer == "local":
                local_index += 1
            try:
                files = _safe_glob_files(base, pattern, layer_link_roots[layer])
            except (OSError, RuntimeError):
                continue
            for md_path in files:
                key = str(md_path)
                if key in seen_paths:
                    continue
                # 本机缓存可能含同名技能的多套版本，仅保留扫描顺序中的首条。
                if layer == "local" and md_path.parent.name in seen_local_slugs:
                    continue
                item = _skill_item(layer, md_path, item_source, home if layer == "custom" else None)
                if item:
                    items.append(item)
                    seen_paths.add(key)
                    if layer == "local":
                        seen_local_slugs.add(item["slug"])
    return items


def get_skill_detail(
    slug: str,
    layer: str = "",
    workspace_dir: str | Path | None = None,
    home_dir: str | Path = HOME_DIR,
    app_root: str | Path = APP_ROOT,
) -> dict | None:
    order = [layer] if layer else ["workspace", "custom", "builtin", "local"]
    for wanted in order:
        for item in list_skills(workspace_dir, home_dir, app_root):
            if item["slug"] != slug or item["layer"] != wanted:
                continue
            parsed = _read_skill(Path(item["path"]))
            if parsed is None:
                return None
            return {
                **item,
                "body": parsed["body"],
                "frontmatter": parsed["meta"],
                "files": _skill_files(Path(item["path"]).parent),
                "installed_from": item.get("installed_from", {}),
                "synced_targets": item.get("synced_targets", []),
            }
    return None


def _open_custom_skill_dir(home: Path, slug: str, create: bool = False) -> tuple[int, Path]:
    """逐级打开自定义技能目录，父目录或技能目录为软链时直接失败。"""
    home_fd = _open_dir_nofollow(home)
    try:
        agents_fd = _open_child_dir(home_fd, ".agents", create=create)
    finally:
        os.close(home_fd)
    try:
        skills_fd = _open_child_dir(agents_fd, "skills", create=create)
    finally:
        os.close(agents_fd)
    try:
        skill_fd = _open_child_dir(skills_fd, slug, create=create)
    finally:
        os.close(skills_fd)
    return skill_fd, home / ".agents" / "skills" / slug


def save_custom_skill(
    slug: str,
    name: str,
    description: str,
    body: str,
    home_dir: str | Path = HOME_DIR,
    sync_cli_links: bool = True,
    tags: list[str] | None = None,
    sync_targets: list[str] | None = None,
    meta: dict | None = None,
) -> dict:
    """新建或更新自定义 Skill，并按需同步八个目标的技能软链。"""
    slug = str(slug).strip()
    if not _SKILL_SLUG_RE.fullmatch(slug):
        raise ValueError("slug 必须以小写字母或数字开头，只能含小写字母、数字、下划线和短横线，长度 1~48")
    name = str(name or "").strip()
    if not name:
        raise ValueError("name 不能为空")
    description = str(description or "").strip()
    body = str(body or "").strip()
    if meta is not None and not isinstance(meta, dict):
        raise ValueError("meta 必须是对象")

    home = _resolved_root(home_dir)
    skill_dir = home / ".agents" / "skills" / slug
    try:
        skill_fd, skill_dir = _open_custom_skill_dir(home, slug, create=True)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            raise ValueError("自定义技能路径不能包含软链") from exc
        raise
    try:
        # 所有既有内容都在写前通过 dirfd + O_NOFOLLOW 读取，软链不会被跟随。
        existing_raw = _read_optional_regular_file_at(skill_fd, "SKILL.md")
        existing = None
        if existing_raw is not None:
            existing_meta, _ = _split_frontmatter(existing_raw.decode("utf-8", errors="replace"))
            existing = {"meta": existing_meta}

        previous_meta: dict = {}
        if meta is not None:
            meta_raw = _read_optional_regular_file_at(skill_fd, ".tailai-skill.json")
            if meta_raw is not None:
                try:
                    parsed_meta = json.loads(meta_raw.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    parsed_meta = {}
                if isinstance(parsed_meta, dict):
                    previous_meta = parsed_meta
            previous_meta.update(copy.deepcopy(meta))

        if tags is None:
            raw_tags = existing["meta"].get("tags", []) if existing else []
        else:
            raw_tags = tags
        if isinstance(raw_tags, str):
            tag_list = _parse_tags(raw_tags)
        else:
            tag_list = _clean_str_list(raw_tags)
        text = (
            f"---\nname: {json.dumps(name, ensure_ascii=False)}\n"
            f"description: {json.dumps(description, ensure_ascii=False)}\n"
            f"tags: {json.dumps(tag_list, ensure_ascii=False)}\n---\n\n{body}\n"
        )
        meta_text = (
            json.dumps(previous_meta, ensure_ascii=False, indent=2) + "\n"
            if meta is not None else None
        )

        _write_regular_file_at(skill_fd, "SKILL.md", text)
        if meta_text is not None:
            _write_regular_file_at(skill_fd, ".tailai-skill.json", meta_text)
    finally:
        os.close(skill_fd)

    links: dict[str, dict] = {}
    if sync_cli_links:
        links = sync_skill_links(slug, targets=sync_targets, home_dir=home)["links"]
    return {
        "layer": "custom",
        "slug": slug,
        "name": name,
        "description": description,
        "tags": tag_list,
        "installed_from": _read_installed_from(skill_dir),
        "path": str(skill_dir / "SKILL.md"),
        "readonly": False,
        "links": links,
    }


def delete_custom_skill(
    slug: str,
    home_dir: str | Path = HOME_DIR,
    app_root: str | Path = APP_ROOT,
) -> bool:
    """把自定义 Skill 移入回收目录，并清理指向它的失效软链。"""
    slug = str(slug).strip()
    if not _SKILL_SLUG_RE.fullmatch(slug):
        return False
    home = Path(home_dir).expanduser()
    source = home / ".agents" / "skills" / slug
    if not source.is_dir():
        return False
    source_abs = source.resolve(strict=False)
    for directories in _skill_sync_dirs(home).values():
        for skills_dir in directories:
            link = skills_dir / slug
            try:
                if _skill_link_points_to(link, source_abs):
                    link.unlink()
            except OSError:
                continue
    trash = Path(app_root) / "backups" / "skills-trash"
    trash.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S") + f"-{time.time_ns() % 1_000_000_000:09d}"
    shutil.move(str(source), str(trash / f"{slug}-{stamp}"))
    return True


def get_thread_cowork_state(db: HubDatabase, thread_id: str) -> dict:
    entry = _thread_store(db).get(str(thread_id))
    if not isinstance(entry, dict):
        entry = {}
    return {
        "enabled_skills": [str(x) for x in entry.get("enabled_skills") or [] if str(x).strip()],
        "disabled_skills": [str(x) for x in entry.get("disabled_skills") or [] if str(x).strip()],
        "assistant_id": str(entry.get("assistant_id") or ""),
    }


def _thread_store(db: HubDatabase) -> dict:
    raw = db.get_setting(THREAD_COWORK_SETTING_KEY, {})
    return raw if isinstance(raw, dict) else {}


def set_thread_cowork_state(
    db: HubDatabase,
    thread_id: str,
    enabled_skills: object = None,
    disabled_skills: object = None,
    assistant_id: object = None,
) -> dict:
    thread_id = str(thread_id or "").strip()
    if not thread_id:
        raise ValueError("thread_id 不能为空")
    previous = get_thread_cowork_state(db, thread_id)
    store = _thread_store(db)
    store[thread_id] = {
        "enabled_skills": previous["enabled_skills"] if enabled_skills is None else _clean_str_list(enabled_skills),
        "disabled_skills": previous["disabled_skills"] if disabled_skills is None else _clean_str_list(disabled_skills),
        "assistant_id": previous["assistant_id"] if assistant_id is None else str(assistant_id).strip(),
        "updated_at": _now(),
    }
    ranked = sorted(store.items(), key=lambda pair: _entry_ts(pair[1]), reverse=True)[:500]
    db.set_setting(THREAD_COWORK_SETTING_KEY, dict(ranked))
    return get_thread_cowork_state(db, thread_id)


# ---------------------------------------------------------------------------
# 三、轻量助手预设
# ---------------------------------------------------------------------------

BUILTIN_ASSISTANTS = [
    {
        "id": "cowork",
        "name": "通用协作",
        "icon": "users-round",
        "description": "日常问答、任务拆解与多步骤协作的首选助手。",
        "system_prompt": "你是稳重的中文协作助手。先确认目标与约束，再给出可执行的步骤；信息不足时明确指出假设，避免编造事实，输出尽量简洁。",
        "default_skills": [],
        "recommended_mode": "cowork",
        "builtin": True,
    },
    {
        "id": "coder",
        "name": "编码工程师",
        "icon": "code-2",
        "description": "面向功能实现、调试与重构的工程助手。",
        "system_prompt": "你是严谨的软件工程师。修改前先阅读相关代码，遵循现有风格，只做必要改动；完成后说明改动点、验证方式与潜在风险。",
        "default_skills": ["test-driven-development"],
        "recommended_mode": "code",
        "builtin": True,
    },
    {
        "id": "reviewer",
        "name": "代码审查员",
        "icon": "scan-search",
        "description": "专注缺陷、安全与可维护性的审查助手。",
        "system_prompt": "你是挑剔但务实的代码审查员。优先指出会导致错误、安全问题或回归的缺陷，给出文件与行号；没有问题时明确说明，不做无意义的风格挑刺。",
        "default_skills": ["code-review"],
        "recommended_mode": "review",
        "builtin": True,
    },
    {
        "id": "office_docs",
        "name": "文档办公",
        "icon": "file-text",
        "description": "撰写、润色与整理办公文档和演示材料。",
        "system_prompt": "你是中文办公文档专家。输出结构清晰、语气得体，默认使用分段文字而非复杂表格；涉及数据时标明口径与来源，避免空话套话。",
        "default_skills": ["docx", "pdf"],
        "recommended_mode": "docs",
        "builtin": True,
    },
    {
        "id": "data_excel",
        "name": "表格数据",
        "icon": "table-2",
        "description": "处理 Excel、统计口径与数据核对任务。",
        "system_prompt": "你是数据处理助手。先确认字段含义与统计口径，再给出公式或脚本；结果要可复核，异常值和缺失值必须单独说明。",
        "default_skills": ["xlsx"],
        "recommended_mode": "data",
        "builtin": True,
    },
    {
        "id": "academic",
        "name": "学术研究",
        "icon": "book-open",
        "description": "文献梳理、论证写作与学术表达辅助。",
        "system_prompt": "你是学术写作助手。区分事实、推断与观点，引用需可追溯；论证保持克制，不夸大结论，主动提示证据不足之处。",
        "default_skills": ["academic-writing"],
        "recommended_mode": "research",
        "builtin": True,
    },
]


def _load_custom_assistants(db: HubDatabase) -> list[dict]:
    raw = db.get_setting(ASSISTANTS_SETTING_KEY, {})
    items = raw.get("custom") if isinstance(raw, dict) else raw
    if not isinstance(items, list):
        return []
    return [copy.deepcopy(item) for item in items if isinstance(item, dict) and item.get("id")]


def _save_custom_assistants(db: HubDatabase, items: list[dict]) -> None:
    db.set_setting(ASSISTANTS_SETTING_KEY, {"version": 1, "custom": items, "updated_at": _now()})


def list_assistants(db: HubDatabase) -> list[dict]:
    """返回内置与自定义助手，内置项始终在前。"""
    result = copy.deepcopy(BUILTIN_ASSISTANTS)
    for item in _load_custom_assistants(db):
        item["builtin"] = False
        result.append(item)
    return result


def upsert_custom_assistant(db: HubDatabase, payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise ValueError("payload 必须是字典")
    assistant_id = str(payload.get("id") or "").strip()
    if not _SKILL_SLUG_RE.fullmatch(assistant_id):
        raise ValueError("助手 id 只能使用小写字母、数字、下划线和短横线，长度 1~48")
    if any(item["id"] == assistant_id for item in BUILTIN_ASSISTANTS):
        raise ValueError("不能覆盖内置助手")
    name = str(payload.get("name") or "").strip()
    if not name:
        raise ValueError("name 不能为空")

    items = _load_custom_assistants(db)
    index = next((i for i, item in enumerate(items) if item.get("id") == assistant_id), -1)
    old = items[index] if index >= 0 else {}
    if "default_skills" in payload:
        defaults = _clean_str_list(payload["default_skills"])
    else:
        defaults = [str(x) for x in old.get("default_skills") or []]
    entry = {
        "id": assistant_id,
        "name": name,
        "icon": str(payload.get("icon", old.get("icon", "sparkles")) or "sparkles"),
        "description": str(payload.get("description", old.get("description", "")) or "").strip(),
        "system_prompt": str(payload.get("system_prompt", old.get("system_prompt", "")) or "").strip(),
        "default_skills": defaults,
        "recommended_mode": str(payload.get("recommended_mode", old.get("recommended_mode", "cowork")) or "cowork"),
        "builtin": False,
        "created_at": old.get("created_at") or _now(),
        "updated_at": _now(),
    }
    if index >= 0:
        items[index] = entry
    else:
        items.append(entry)
    _save_custom_assistants(db, items)
    return copy.deepcopy(entry)


def delete_custom_assistant(db: HubDatabase, assistant_id: str) -> bool:
    assistant_id = str(assistant_id or "").strip()
    items = _load_custom_assistants(db)
    remaining = [item for item in items if item.get("id") != assistant_id]
    if len(remaining) == len(items):
        return False
    _save_custom_assistants(db, remaining)
    return True


def build_cowork_context_prefix(
    db: HubDatabase,
    thread_id: str,
    workspace_dir: str | Path | None = None,
    home_dir: str | Path = HOME_DIR,
    app_root: str | Path = APP_ROOT,
    max_chars: int = 2800,
) -> str:
    """汇总会话激活的助手与 Skills，生成紧凑中文引导段；未启用时返回空串。"""
    limit = max(0, int(max_chars))
    if limit == 0:
        return ""
    state = get_thread_cowork_state(db, thread_id)
    assistant = None
    if state["assistant_id"]:
        assistant = next(
            (item for item in list_assistants(db) if item.get("id") == state["assistant_id"]),
            None,
        )
    enabled = list(state["enabled_skills"])
    if not enabled and assistant:
        enabled = [str(slug) for slug in assistant.get("default_skills") or []]
    disabled = set(state["disabled_skills"])
    enabled = [slug for slug in enabled if slug not in disabled]
    if not assistant and not enabled:
        return ""

    available = {item["slug"]: item for item in list_skills(workspace_dir, home_dir, app_root)}
    lines: list[str] = []
    if assistant:
        description = str(assistant.get("description") or "").strip()
        title = str(assistant.get("name") or assistant.get("id") or "").strip()
        lines.append(f"当前协作助手：{title}——{description}" if description else f"当前协作助手：{title}")
        prompt = str(assistant.get("system_prompt") or "").strip()
        if prompt:
            lines.append(f"行为要求：{prompt[:900]}")
    labels: list[str] = []
    for slug in enabled:
        item = available.get(slug)
        labels.append(f"{item['name']}（{slug}）" if item else slug)
    if labels:
        lines.append("本会话启用 Skills：" + "、".join(labels))
        lines.append("涉及上述 Skill 时先读取对应 SKILL.md 并按其步骤执行，无关任务不要强行套用。")

    text = "\n".join(lines).strip()
    if len(text) > limit:
        text = text[: max(0, limit - 1)].rstrip() + "…"
    return text


__all__ = [
    "VALID_MCP_TRANSPORTS",
    "MCP_TARGETS",
    "MCP_TARGET_LABELS",
    "SKILL_SYNC_TARGETS",
    "list_mcp_targets",
    "list_skill_targets",
    "sync_skill_links",
    "BUILTIN_ASSISTANTS",
    "mask_secret_map",
    "list_mcp_servers",
    "upsert_mcp_server",
    "toggle_mcp_server",
    "dry_run_mcp_server",
    "delete_mcp_server",
    "detect_local_mcp_servers",
    "import_detected_mcp",
    "sync_mcp_to_clis",
    "list_skills",
    "get_skill_detail",
    "save_custom_skill",
    "delete_custom_skill",
    "get_thread_cowork_state",
    "set_thread_cowork_state",
    "list_assistants",
    "upsert_custom_assistant",
    "delete_custom_assistant",
    "build_cowork_context_prefix",
]
