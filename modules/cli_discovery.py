"""外部 CLI 发现、启停管理与最小 ACP/Headless 调用封装。

本模块只负责“发现与接入”，不替代现有核心引擎 runner。
所有子进程均通过 asyncio.create_subprocess_exec 启动，不经过 shell。
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import shlex
import shutil
import subprocess
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any, AsyncIterator

from .config import APP_ROOT, ENGINE_SPECS, HOME_DIR, get_default_direct_exit_id, merge_exits
from . import cli_platform
from .acp_client import run_acp_turn
from .acp_registry_snapshot import (
    ACP_REGISTRY_BUILTIN_AGENTS,
    ACP_REGISTRY_URL,
    detect_host_acp_target,
    normalize_registry_payload,
)
from .custom_providers import get_custom_provider, upsert_custom_provider

DISCOVERY_SETTING_KEY = "discovered_cli_registry_v1"
ACP_REGISTRY_CACHE_KEY = "acp_registry_cache_v1"
PROBE_CACHE_SETTING_KEY = "cli_discovery_probe_cache_v1"
BUILTIN_AGENT_ID = "builtin_agent"

_CLI_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,31}$")
_BINARY_RE = re.compile(r"^[A-Za-z0-9_./:@+\-]+$")
_ACP_MARK_RE = re.compile(r"(?<![a-z])acp(?![a-z])|agent[- ]client[- ]protocol")
_SCAN_TTL = 30.0
_PROBE_TIMEOUT = 1.1
_PROBE_VERSION_MAX = 120
_PROBE_ENTRY_KEYS = frozenset({"realpath", "mtime_ns", "size", "version", "acp"})
_SCAN_CACHE: dict[tuple[str, ...], tuple[float, dict[str, dict[str, Any]]]] = {}
# 探测结果按 (realpath, mtime_ns, size) 持久缓存，避免每次 bootstrap 同步跑子进程。
_PROBE_CACHE: dict[tuple[str, int, int], dict[str, Any]] = {}
_PROBE_INFLIGHT: set[tuple[str, int, int]] = set()
_PROBE_CACHE_LOCK = threading.Lock()


class _TurnAborted(Exception):
    """调用方取消当前 CLI 轮次。"""


def _c(cli_id: str, name: str, vendor: str, binaries: list[str], tier: str, protocol: str,
       headless_args: list[str], acp_args: list[str], homepage: str, description: str,
       login_cmd: list[str] | None = None, status_cmd: list[str] | None = None,
       config_dir_flag: str = "") -> dict[str, Any]:
    item = dict(id=cli_id, name=name, vendor=vendor, binaries=binaries, tier=tier,
                protocol=protocol, headless_args=headless_args, acp_args=acp_args,
                homepage=homepage, description=description)
    if login_cmd is not None:
        item["login_cmd"] = list(login_cmd)
    if status_cmd is not None:
        item["status_cmd"] = list(status_cmd)
    if config_dir_flag:
        item["config_dir_flag"] = config_dir_flag
    return item


# 24 项内置目录：10 个核心引擎 + 14 个可发现外部 CLI。
CLI_CATALOG: tuple[dict[str, Any], ...] = (
    _c("agy", "AGY (Gemini)", "Google Antigravity", ["agy"], "core", "headless", [], [], "https://antigravity.google", "Google Antigravity 智能体 CLI"),
    _c("codex", "Codex", "OpenAI", ["codex"], "core", "headless", [], [], "https://github.com/openai/codex", "OpenAI Codex 编程智能体"),
    _c("claude", "Claude Code", "Anthropic", ["claude"], "core", "headless", [], [], "https://github.com/anthropics/claude-code", "Anthropic Claude Code"),
    _c("droid", "Factory Droid", "Factory", ["droid"], "core", "headless", [], [], "https://factory.ai", "Factory Droid 工程智能体"),
    _c("kimi", "Kimi Code", "Moonshot AI", ["kimi"], "core", "headless", [], [], "https://github.com/MoonshotAI/kimi-code", "Moonshot Kimi Code CLI 编程智能体"),
    _c("glm", "GLM Coding", "智谱 AI", ["glm"], "core", "headless", [], [], "https://z.ai", "智谱 GLM Coding Plan"),
    _c("workbuddy", "WorkBuddy 国内", "腾讯", ["workbuddy"], "core", "headless", [], [], "", "腾讯 WorkBuddy CLI（中国站）"),
    _c("workbuddy_intl", "WorkBuddy 国际", "腾讯", ["workbuddy"], "core", "headless", [], [], "", "腾讯 WorkBuddy CLI（国际站）"),
    _c("pi", "Pi Coding Agent", "Pi", ["pi"], "core", "headless", [], [], "", "Pi 原生编程智能体"),
    _c("deepseek", "DeepSeek Harness", "DeepSeek", ["dsh"], "core", "acp", [], [], "https://api-docs.deepseek.com", "DeepSeek 官方 Harness CLI（dsh）"),
    _c("qwen", "Qwen Code", "阿里云", ["qwen"], "discovered", "acp", ["-p"], ["--acp"], "https://github.com/QwenLM/qwen-code", "通义千问编程 CLI", login_cmd=[], status_cmd=[]),
    _c("opencode", "OpenCode", "SST", ["opencode"], "discovered", "acp", ["run"], ["acp"], "https://opencode.ai", "开源终端编程智能体", login_cmd=["auth", "login"], status_cmd=[]),
    _c("goose", "Goose", "Block", ["goose"], "discovered", "acp", ["run", "-t"], ["acp"], "https://block.github.io/goose", "Block 开源 AI 智能体", login_cmd=["configure"], status_cmd=[]),
    _c("gemini", "Gemini CLI", "Google", ["gemini"], "discovered", "headless", ["-p"], [], "https://github.com/google-gemini/gemini-cli", "Google Gemini 终端智能体", login_cmd=[], status_cmd=[]),
    _c("cursor-agent", "Cursor Agent", "Cursor", ["cursor-agent"], "discovered", "headless", ["-p"], [], "https://cursor.com/cli", "Cursor 命令行智能体", login_cmd=["login"], status_cmd=[]),
    _c("copilot", "GitHub Copilot CLI", "GitHub", ["copilot"], "discovered", "headless", ["-p"], [], "https://github.com/github/copilot-cli", "GitHub Copilot 终端助手", login_cmd=["login"], status_cmd=["auth", "status"]),
    _c("aider", "Aider", "Aider", ["aider"], "discovered", "headless", ["--message"], [], "https://aider.chat", "结对编程命令行工具", login_cmd=[], status_cmd=[]),
    _c("hermes", "Hermes", "Nous Research", ["hermes"], "discovered", "headless", ["-p"], [], "", "Hermes 智能体 CLI", login_cmd=[], status_cmd=[]),
    _c("auggie", "Auggie", "Augment Code", ["auggie"], "discovered", "headless", ["-p"], [], "https://www.augmentcode.com", "Augment Code CLI", login_cmd=["login"], status_cmd=[]),
    _c("qoder", "Qoder", "Qoder", ["qoder"], "discovered", "headless", ["-p"], [], "https://qoder.com", "Qoder 编程智能体", login_cmd=["login"], status_cmd=["status"], config_dir_flag="--config-dir"),
    _c("vibe", "Mistral Vibe", "Mistral AI", ["vibe"], "discovered", "headless", ["-p"], [], "https://github.com/mistralai/mistral-vibe", "Mistral Vibe CLI", login_cmd=[], status_cmd=[]),
    _c("amp", "Amp", "Sourcegraph", ["amp"], "discovered", "headless", ["-p"], [], "https://ampcode.com", "Sourcegraph Amp 智能体", login_cmd=["login"], status_cmd=[]),
    _c("cline", "Cline", "Cline", ["cline"], "discovered", "headless", ["-p"], [], "https://cline.bot", "Cline 命令行智能体", login_cmd=["auth"], status_cmd=[]),
    _c("kiro", "Kiro", "AWS", ["kiro"], "discovered", "headless", ["-p"], [], "https://kiro.dev", "AWS Kiro 智能体 CLI", login_cmd=["login"], status_cmd=["whoami"]),
)

# 公网主流 OpenAI 兼容预设；仅保存配置，不包含明文密钥。
BUILTIN_AGENT_PRESETS: tuple[dict[str, Any], ...] = (
    dict(id="openai", name="OpenAI", base_url="https://api.openai.com/v1",
         models=["gpt-5.4", "gpt-5.4-mini", "gpt-6.2-astra"], default_model="gpt-5.4", description="OpenAI 官方 API"),
    dict(id="deepseek", name="DeepSeek", base_url="https://api.deepseek.com/v1",
         models=["deepseek-chat", "deepseek-reasoner"], default_model="deepseek-chat", description="DeepSeek 官方 API"),
    dict(id="openrouter", name="OpenRouter", base_url="https://openrouter.ai/api/v1",
         models=["openai/gpt-5.4", "anthropic/claude-sonnet-4-6", "google/gemini-2.5-pro"],
         default_model="openai/gpt-5.4", description="OpenRouter 聚合路由"),
    dict(id="anthropic_compat", name="Anthropic (OpenAI 兼容)", base_url="https://api.anthropic.com/v1",
         models=["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
         default_model="claude-sonnet-4-6", description="Anthropic OpenAI 兼容端点"),
    dict(id="siliconflow", name="硅基流动", base_url="https://api.siliconflow.cn/v1",
         models=["deepseek-ai/DeepSeek-V3.2", "Qwen/Qwen3.5-235B-A22B"],
         default_model="deepseek-ai/DeepSeek-V3.2", description="SiliconFlow 模型广场"),
    dict(id="gemini_openai", name="Gemini (OpenAI 兼容)", base_url="https://generativelanguage.googleapis.com/v1beta/openai/",
         models=["gemini-2.5-pro", "gemini-2.5-flash"], default_model="gemini-2.5-pro", description="Google Gemini 兼容端点"),
    dict(id="moonshot", name="Moonshot Kimi", base_url="https://api.moonshot.cn/v1",
         models=["kimi-k2.5", "kimi-k2-thinking"], default_model="kimi-k2.5", description="Moonshot 开放平台"),
    dict(id="zhipu", name="智谱 GLM", base_url="https://open.bigmodel.cn/api/paas/v4",
         models=["glm-5.3", "glm-4.7"], default_model="glm-5.3", description="智谱开放平台"),
)


def _registry_cache(db: Any) -> dict[str, Any]:
    raw = db.get_setting(ACP_REGISTRY_CACHE_KEY) if db is not None else None
    return raw if isinstance(raw, dict) else {}


def _normalized_registry(db: Any) -> tuple[dict[str, Any], bool]:
    """优先使用在线缓存；缓存损坏时安全退回官方内置快照。"""
    cache = _registry_cache(db)
    payload = cache.get("payload")
    if cache and isinstance(payload, dict):
        try:
            normalized = normalize_registry_payload(payload)
        except ValueError:
            pass  # 旧缓存损坏不能阻断 CLI 发现
        else:
            return normalized, False
    normalized = normalize_registry_payload({
        "version": "1.0.0", "agents": list(ACP_REGISTRY_BUILTIN_AGENTS),
    })
    return normalized, True


def sync_acp_registry(db: Any, *, proxy_url: str | None = None,
                      timeout: float = 15.0) -> dict[str, Any]:
    """在线同步官方 ACP 目录；任何网络或结构错误均保留既有缓存。"""
    handlers: list[Any] = []
    if proxy_url:
        # 仅本次请求使用出口代理，不修改进程级 urllib 默认 opener。
        handlers.append(urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}))
    opener = urllib.request.build_opener(*handlers) if handlers else urllib.request.build_opener()
    request = urllib.request.Request(ACP_REGISTRY_URL, headers={
        "User-Agent": "CrewDeck-Hub/1.0 (+ACP registry sync)", "Accept": "application/json",
    })
    try:
        with opener.open(request, timeout=max(0.1, float(timeout))) as response:
            payload = json.loads(response.read().decode("utf-8"))
        normalized = normalize_registry_payload(payload)
    except Exception as exc:
        # 统一中文错误便于路由展示，且此处尚未写入任何设置。
        raise RuntimeError(f"ACP 官方目录同步失败，已保留原有缓存：{exc}") from exc
    synced_at = time.time()
    cache = {"synced_at": synced_at, "source_url": ACP_REGISTRY_URL,
             "registry_version": normalized.get("version", ""), "payload": payload}
    db.set_setting(ACP_REGISTRY_CACHE_KEY, cache)
    return {"ok": True, "synced_at": synced_at,
            "total_registry": normalized["total_raw"],
            "extension_count": len(normalized["entries"])}


def _merge_registry_rows(rows: list[dict[str, Any]], normalized: dict[str, Any]) -> None:
    """按 cli_id 融合官方扩展；核心项仅补充元数据，绝不变成外部引擎。"""
    core_rows = {row["id"]: row for row in rows if row.get("tier") == "core"}
    for engine_id, registry_ids in normalized.get("core_map", {}).items():
        row = core_rows.get(engine_id)
        if row is not None and registry_ids:
            row["registry_id"] = registry_ids[0]
            row["registry_ids"] = list(registry_ids)
            row["source"] = "acp_registry"
    by_id = {row["id"]: row for row in rows if row.get("tier") != "core"}
    for entry in normalized.get("entries", []):
        row = by_id.get(entry["cli_id"])
        if row is None:
            row = dict(id=entry["cli_id"], name=entry["name"], vendor=entry["vendor"],
                       binaries=[], tier="discovered", protocol="acp", headless_args=[],
                       homepage=entry["homepage"], description=entry["description"])
            rows.append(row)
            by_id[row["id"]] = row
        row.update({key: entry[key] for key in (
            "registry_id", "version", "distribution_kind", "arm64_compatible",
            "host_compatible", "install_hint", "acp_env", "acp_args")})
        # 旧 cli_id/启停配置保持不变，仅扩展真实二进制候选与协议元数据。
        row["binaries"] = list(dict.fromkeys(list(row.get("binaries") or []) + entry["binaries"]))
        row["protocol"] = "acp"
        row["registry_version"] = normalized.get("version", "")
        row["source"] = "acp_registry"


def _exits() -> dict[str, dict[str, Any]]:
    try:
        return merge_exits()
    except (ValueError, OSError):
        return {}


def _pick_exit(value: Any, exits: dict[str, dict[str, Any]] | None = None) -> str:
    """校验出口；auto、空值或已失效出口回退默认直连。"""
    exits = _exits() if exits is None else exits
    candidate = str(value or "").strip()
    if candidate and candidate != "auto" and candidate in exits:
        return candidate
    return get_default_direct_exit_id(exits or None)


def _state(db: Any) -> dict[str, Any]:
    raw = db.get_setting(DISCOVERY_SETTING_KEY) if db is not None else None
    raw = raw if isinstance(raw, dict) else {}
    enabled = raw.get("enabled") if isinstance(raw.get("enabled"), dict) else {}
    exits = raw.get("exits") if isinstance(raw.get("exits"), dict) else {}
    custom = raw.get("custom_clis") if isinstance(raw.get("custom_clis"), list) else []
    return {"enabled": dict(enabled), "exits": dict(exits),
            "custom_clis": [dict(x) for x in custom if isinstance(x, dict) and x.get("id")]}


def _save_state(db: Any, state: dict[str, Any]) -> None:
    db.set_setting(DISCOVERY_SETTING_KEY, state)


def _search_dirs(extra_search_dirs: list[str] | None = None) -> list[str]:
    separator = ";" if cli_platform.is_windows_platform() else os.pathsep
    dirs = cli_platform.build_cli_search_path(home=HOME_DIR).split(separator)
    for path in extra_search_dirs or []:
        text = str(path)
        if text and text not in dirs:
            dirs.append(text)
    return dirs


def _is_exec_file(path: Path) -> bool:
    """判断可执行普通文件；无权限目录等 OSError 按不存在处理。"""
    try:
        return path.is_file() and os.access(path, os.X_OK)
    except OSError:
        return False


def _resolve_binary(name: Any, dirs: list[str]) -> str:
    text = str(name or "").strip()
    if not text:
        return ""
    if os.sep in text or (os.altsep and os.altsep in text):
        path = Path(text).expanduser()
        return str(path) if _is_exec_file(path) else ""
    for directory in dirs:
        path = Path(directory) / text
        if _is_exec_file(path):
            return str(path)
    return cli_platform.resolve_cli_binary(text, extra_dirs=dirs) or ""


def _probe_text(binary: str, flag: str) -> str:
    try:
        env = cli_platform.ensure_runner_env(os.environ.copy(), default_home=HOME_DIR)
        proc = subprocess.run(cli_platform.prepare_subprocess_command([binary, flag], env=env),
                              capture_output=True, text=True, errors="replace", env=env,
                              timeout=_PROBE_TIMEOUT, stdin=subprocess.DEVNULL, check=False,
                              **cli_platform.subprocess_kwargs())
    except (OSError, subprocess.SubprocessError):
        return ""
    return ((proc.stdout or "") + (proc.stderr or "")).strip()


def _probe(binary: str) -> dict[str, Any]:
    """短超时探测版本与帮助，帮助中出现 acp 标记即视为支持 ACP。"""
    version_text = _probe_text(binary, "--version")
    version = version_text.splitlines()[0][:120] if version_text else ""
    help_text = _probe_text(binary, "--help").lower()
    return {"version": version, "acp": bool(_ACP_MARK_RE.search(help_text))}


def _fingerprint(binary: str) -> tuple[str, int, int] | None:
    """返回二进制文件指纹 (realpath, mtime_ns, size)，不可访问时返回 None。"""
    try:
        real = os.path.realpath(binary)
        st = os.stat(real)
    except (OSError, ValueError):
        return None
    return (real, int(st.st_mtime_ns), int(st.st_size))


def _probe_cache_key(fp: tuple[str, int, int]) -> str:
    return json.dumps([fp[0], fp[1], fp[2]], ensure_ascii=False, separators=(",", ":"))


def _decode_probe_cache_key(key: Any) -> tuple[str, int, int] | None:
    try:
        raw = json.loads(key) if isinstance(key, str) else key
    except (TypeError, ValueError):
        return None
    if not isinstance(raw, (list, tuple)) or len(raw) != 3:
        return None
    if not isinstance(raw[0], str) or not raw[0]:
        return None
    if not _is_strict_int(raw[1]) or not _is_strict_int(raw[2]):
        return None
    return (raw[0], raw[1], raw[2])


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _normalize_probe_result(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    version = value.get("version")
    acp = value.get("acp")
    if not isinstance(version, str) or not isinstance(acp, bool):
        return None
    return {"version": version[:_PROBE_VERSION_MAX], "acp": acp}


def _probe_cache_entry(fp: tuple[str, int, int], result: dict[str, Any]) -> dict[str, Any]:
    """持久化条目仅保存 S7 白名单字段，不含 --help 原文或 env。"""
    return {
        "realpath": fp[0],
        "mtime_ns": fp[1],
        "size": fp[2],
        "version": str(result.get("version") or "")[:_PROBE_VERSION_MAX],
        "acp": bool(result.get("acp")),
    }


def _validate_probe_entry(
    value: Any, expected_fp: tuple[str, int, int] | None = None,
) -> tuple[tuple[str, int, int], dict[str, Any]] | None:
    """严格校验持久条目类型并重新 stat，确认磁盘文件指纹仍一致。"""
    if not isinstance(value, dict) or frozenset(value.keys()) != _PROBE_ENTRY_KEYS:
        return None
    realpath = value.get("realpath")
    mtime_ns = value.get("mtime_ns")
    size = value.get("size")
    version = value.get("version")
    acp = value.get("acp")
    if not isinstance(realpath, str) or not realpath.strip():
        return None
    if not _is_strict_int(mtime_ns) or not _is_strict_int(size):
        return None
    if not isinstance(version, str) or not isinstance(acp, bool):
        return None
    fp = (realpath, mtime_ns, size)
    if expected_fp is not None and fp != expected_fp:
        return None
    try:
        st = os.stat(realpath)
    except (OSError, ValueError):
        return None
    if int(st.st_mtime_ns) != mtime_ns or int(st.st_size) != size:
        return None
    return fp, {"version": version[:_PROBE_VERSION_MAX], "acp": acp}


def _load_probe_cache(db: Any) -> None:
    """从 db setting 恢复持久探测缓存到内存；损坏或失效数据安全忽略。"""
    if db is None:
        return
    try:
        raw = db.get_setting(PROBE_CACHE_SETTING_KEY)
    except Exception:
        return
    if not isinstance(raw, dict):
        return
    entries = raw.get("entries") if isinstance(raw.get("entries"), dict) else raw
    if not isinstance(entries, dict):
        return
    loaded: dict[tuple[str, int, int], dict[str, Any]] = {}
    for key, value in entries.items():
        key_fp = _decode_probe_cache_key(key)
        if key_fp is None:
            continue
        validated = _validate_probe_entry(value, key_fp)
        if validated is not None:
            fp, result = validated
            loaded[fp] = result
    if loaded:
        with _PROBE_CACHE_LOCK:
            for fp, result in loaded.items():
                _PROBE_CACHE.setdefault(fp, result)


def _store_probe_result(fp: tuple[str, int, int], result: dict[str, Any], db: Any) -> None:
    normalized = _normalize_probe_result(result)
    if normalized is None:
        return
    with _PROBE_CACHE_LOCK:
        _PROBE_CACHE[fp] = normalized
        if db is None:
            return
        try:
            raw = db.get_setting(PROBE_CACHE_SETTING_KEY)
        except Exception:
            raw = None
        entries: dict[str, dict[str, Any]] = {}
        if isinstance(raw, dict):
            persisted = raw.get("entries") if isinstance(raw.get("entries"), dict) else raw
            if isinstance(persisted, dict):
                for key, value in persisted.items():
                    key_fp = _decode_probe_cache_key(key)
                    if key_fp is None:
                        continue
                    validated = _validate_probe_entry(value, key_fp)
                    if validated is not None:
                        entry_fp, entry_result = validated
                        entries[_probe_cache_key(entry_fp)] = _probe_cache_entry(entry_fp, entry_result)
        for key_fp, value in _PROBE_CACHE.items():
            entries[_probe_cache_key(key_fp)] = _probe_cache_entry(key_fp, value)
        payload = {"entries": entries}
        # 仅在指纹或探测值真正变化时写库，避免无谓推进 data_version。
        if raw == payload:
            return
        try:
            db.set_setting(PROBE_CACHE_SETTING_KEY, payload)
        except Exception:
            pass


def _schedule_background_probe(binary: str, fp: tuple[str, int, int], db: Any) -> None:
    """按指纹单飞启动 daemon 后台探测；调用线程不执行子进程、不等待。"""
    with _PROBE_CACHE_LOCK:
        if fp in _PROBE_CACHE or fp in _PROBE_INFLIGHT:
            return
        _PROBE_INFLIGHT.add(fp)

    def _run() -> None:
        result: dict[str, Any] | None = None
        try:
            result = _probe(binary)
        except Exception:
            result = None
        try:
            if result is not None:
                _store_probe_result(fp, result, db)
        except Exception:
            pass
        finally:
            with _PROBE_CACHE_LOCK:
                _PROBE_INFLIGHT.discard(fp)

    thread = threading.Thread(target=_run, name=f"cli-probe-{fp[0]}", daemon=True)
    thread.start()


def _probe_fields(binary: str, db: Any, force: bool) -> dict[str, Any]:
    """返回版本/acp 字段；force=False 仅读指纹缓存或非阻塞启动后台单飞探测。"""
    fp = _fingerprint(binary)
    if fp is None:
        return {"version": "", "acp": False}
    if force:
        result = _probe(binary)
        _store_probe_result(fp, result, db)
        return dict(result)
    with _PROBE_CACHE_LOCK:
        cached = _PROBE_CACHE.get(fp)
        if cached is not None:
            return dict(cached)
    _schedule_background_probe(binary, fp, db)
    return {"version": "", "acp": False}


def _refresh_found_from_cache(found: dict[str, dict[str, Any]]) -> None:
    """把已完成后台探测的结果回填到本次返回结构，不等待未完成探测。"""
    for info in found.values():
        binary = str(info.get("binary_path") or "")
        if not binary:
            continue
        fp = _fingerprint(binary)
        if fp is None:
            continue
        with _PROBE_CACHE_LOCK:
            cached = _PROBE_CACHE.get(fp)
        if cached is not None:
            info.update(cached)


def _refresh_rows_from_cache(rows: list[dict[str, Any]]) -> None:
    for row in rows:
        if not row.get("installed"):
            continue
        binary = str(row.get("binary_path") or "")
        if not binary:
            continue
        fp = _fingerprint(binary)
        if fp is None:
            continue
        with _PROBE_CACHE_LOCK:
            cached = _PROBE_CACHE.get(fp)
        if cached is not None:
            row.update(cached)


def _detect(dirs: list[str], force: bool, specs: list[dict[str, Any]],
            db: Any = None) -> dict[str, dict[str, Any]]:
    key = tuple(dirs) + (tuple((s["id"], tuple(s.get("binaries") or [])) for s in specs),)
    now = time.time()
    _load_probe_cache(db)
    cached = _SCAN_CACHE.get(key)
    if not force and cached and now - cached[0] <= _SCAN_TTL:
        found: dict[str, dict[str, Any]] = {}
        for item in specs:
            old = cached[1].get(item["id"]) or {}
            binary = str(old.get("binary_path") or "")
            info: dict[str, Any] = {"installed": bool(binary), "binary_path": binary,
                                    "version": "", "acp": False}
            if binary:
                info.update(_probe_fields(binary, db, False))
            found[item["id"]] = info
        if not force:
            _refresh_found_from_cache(found)
        _SCAN_CACHE[key] = (now, found)
        return found
    found = {}
    for item in specs:
        binary = ""
        for name in item["binaries"]:
            binary = _resolve_binary(name, dirs)
            if binary:
                break
        info = {"installed": bool(binary), "binary_path": binary,
                "version": "", "acp": False}
        if binary:
            info.update(_probe_fields(binary, db, force))
        found[item["id"]] = info
    if not force:
        _refresh_found_from_cache(found)
    _SCAN_CACHE[key] = (now, found)
    return found


_AUTH_FAILURE_MARKERS = (
    "not logged in", "unauthenticated", "login required", "not authenticated",
    "not signed in", "no credentials", "please login", "please log in",
)
_DISCOVERED_AUTH_ENV_ALIASES: dict[str, tuple[str, ...]] = {
    "qoder": ("QODER_PERSONAL_ACCESS_TOKEN", "QODER_API_KEY", "QODER_TOKEN"),
    "qwen": ("QWEN_API_KEY", "QWEN_ACCESS_TOKEN", "DASHSCOPE_API_KEY"),
    "gemini": ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"),
    "copilot": ("COPILOT_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"),
    "aider": ("AIDER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"),
    "vibe": ("MISTRAL_API_KEY", "VIBE_API_KEY"),
    "opencode": ("OPENCODE_API_KEY",),
    "goose": ("GOOSE_API_KEY",),
    "cline": ("CLINE_API_KEY",),
    "kiro": ("KIRO_API_KEY",),
    "cursor-agent": ("CURSOR_API_KEY",),
    "auggie": ("AUGGIE_API_KEY", "AUGMENT_API_TOKEN"),
    "amp": ("AMP_API_KEY",),
    "hermes": ("HERMES_API_KEY",),
}
_DISCOVERED_AUTH_FILES: dict[str, tuple[str, ...]] = {
    "qoder": (".qoder/auth.json", ".qoder/credentials.json", ".config/qoder/auth.json",
              ".local/share/qoder/auth.json"),
    "qwen": (".qwen/oauth_creds.json", ".qwen/auth.json", ".qwen/settings.json",
             ".config/qwen/oauth_creds.json"),
    "gemini": (".gemini/oauth_creds.json", ".gemini/google_accounts.json",
               ".gemini/settings.json", ".config/gemini/oauth_creds.json"),
    "copilot": (".copilot/auth.json", ".copilot/config.json",
                ".config/github-copilot/hosts.json", ".config/github-copilot/apps.json"),
    "aider": (".aider/auth.json", ".aider.conf.yml", ".aider/.aider.conf.yml",
              ".config/aider/auth.json"),
    "vibe": (".vibe/auth.json", ".vibe/config.json", ".config/vibe/config.json",
             ".config/vibe/auth.json"),
    "opencode": (".local/share/opencode/auth.json", ".config/opencode/auth.json",
                 ".opencode/auth.json"),
    "goose": (".config/goose/config.yaml", ".config/goose/credentials.json",
              ".goose/auth.json", ".config/goose/auth.json"),
    "cline": (".cline/auth.json", ".cline/credentials.json", ".config/cline/auth.json"),
    "kiro": (".kiro/auth.json", ".kiro/credentials.json", ".config/kiro/auth.json"),
    "cursor-agent": (".cursor-agent/auth.json", ".cursor/auth.json", ".config/cursor/auth.json"),
    "auggie": (".auggie/auth.json", ".augment/auth.json", ".config/augment/auth.json"),
    "amp": (".amp/auth.json", ".config/amp/auth.json", ".local/share/amp/auth.json"),
    "hermes": (".hermes/auth.json", ".hermes/config.json", ".config/hermes/auth.json",
               ".local/share/hermes/auth.json"),
}
_AUTH_FILE_RE = re.compile(r"(auth|cred|token|session|login|oauth|account)", re.IGNORECASE)
_AUTH_KEY_RE = re.compile(r'"(?:access_?token|refresh_?token|api_?key|token|auth|oauth|session)"\s*:', re.IGNORECASE)


def _first_output_line(text: str, limit: int = 160) -> str:
    """提取命令输出首条非空行并截断，供中文登录态摘要展示。"""
    for line in str(text or "").splitlines():
        cleaned = line.strip()
        if cleaned:
            return cleaned[:limit]
    return ""


def _finalize_auth_fields(row: dict[str, Any]) -> dict[str, Any]:
    """规范化外部 CLI 登录元数据，并生成对外暴露的 login_cmd 命令字符串。"""
    raw_login = row.get("login_cmd")
    if isinstance(raw_login, (list, tuple)):
        login_args = [str(x) for x in raw_login]
    elif isinstance(raw_login, str) and raw_login.strip():
        try:
            tokens = shlex.split(raw_login)
        except ValueError:
            tokens = raw_login.split()
        login_args = tokens[1:] if tokens else []
    else:
        existing = row.get("login_args")
        login_args = [str(x) for x in existing] if isinstance(existing, (list, tuple)) else []
    raw_status = row.get("status_cmd")
    if isinstance(raw_status, (list, tuple)):
        status_args = [str(x) for x in raw_status]
    elif isinstance(raw_status, str) and raw_status.strip():
        try:
            status_args = shlex.split(raw_status)
        except ValueError:
            status_args = raw_status.split()
    else:
        existing_status = row.get("status_args")
        status_args = [str(x) for x in existing_status] if isinstance(existing_status, (list, tuple)) else []
    binary = str(row.get("binary_path") or row.get("binary") or "").strip()
    if not binary:
        binaries = row.get("binaries") or []
        binary = str(binaries[0]) if binaries else str(row.get("id") or "")
    parts = [binary] + login_args if binary else list(login_args)
    row["login_args"] = login_args
    row["status_args"] = status_args
    row["status_cmd"] = status_args
    row["login_cmd"] = " ".join(shlex.quote(part) if part else "''" for part in parts)
    row["config_dir_flag"] = str(row.get("config_dir_flag") or "")
    return row


def _status_args_from_spec(spec: dict[str, Any]) -> list[str]:
    raw_status = spec.get("status_cmd")
    if isinstance(raw_status, (list, tuple)):
        return [str(x) for x in raw_status if str(x)]
    if isinstance(raw_status, str) and raw_status.strip():
        try:
            return [str(x) for x in shlex.split(raw_status)]
        except ValueError:
            return raw_status.split()
    raw_args = spec.get("status_args")
    if isinstance(raw_args, (list, tuple)):
        return [str(x) for x in raw_args if str(x)]
    return []


def _file_has_auth_content(path: Path, *, strict: bool = False) -> bool:
    """判断文件是否非空且具备凭据特征，避免空目录或空文件被误判为已登录。"""
    try:
        if not path.is_file() or path.stat().st_size <= 0:
            return False
        raw = path.read_text(encoding="utf-8", errors="replace")[:65536]
    except OSError:
        return False
    if not raw.strip():
        return False
    if strict:
        # 仅靠通用配置文件不能直接算登录，必须含认证相关字段名。
        return bool(_AUTH_KEY_RE.search(raw))
    return True


def _detect_local_auth(cli_id: str, spec: dict[str, Any], home_dir: Path | None,
                       env: dict[str, str]) -> str:
    """在目标 home 与认证环境变量中探测常见登录凭据，返回命中的中文描述。"""
    cli = str(cli_id or "").strip().lower()
    env_names: list[str] = []
    if cli:
        prefix = re.sub(r"[^A-Z0-9]+", "_", cli.upper()).strip("_")
        if prefix:
            env_names.extend((
                f"{prefix}_PERSONAL_ACCESS_TOKEN", f"{prefix}_API_KEY", f"{prefix}_AUTH_TOKEN",
                f"{prefix}_TOKEN", f"{prefix}_OAUTH_TOKEN", f"{prefix}_ACCESS_TOKEN",
                f"{prefix}_SESSION_TOKEN", f"{prefix}_CREDENTIALS",
            ))
    env_names.extend(_DISCOVERED_AUTH_ENV_ALIASES.get(cli, ()))
    seen_env: set[str] = set()
    for name in env_names:
        if name in seen_env:
            continue
        seen_env.add(name)
        if str(env.get(name) or "").strip():
            return f"环境变量 {name}"
    if home_dir is None:
        return ""
    base = Path(home_dir)
    explicit = _DISCOVERED_AUTH_FILES.get(cli, ())
    for rel in explicit:
        path = base / rel
        strict = path.name in ("settings.json", "config.json", "config.yaml", "config.yml",
                               ".aider.conf.yml", "config.toml")
        if _file_has_auth_content(path, strict=strict):
            return f"凭据文件 {rel}"
    dir_names = [f".{cli}", f".config/{cli}", f".local/share/{cli}"]
    compact = cli.replace("-", "")
    if compact != cli:
        dir_names.append(f".{compact}")
    for rel_dir in dir_names:
        directory = base / rel_dir
        if not directory.is_dir():
            continue
        try:
            candidates = sorted(directory.iterdir())
        except OSError:
            continue
        for path in candidates[:64]:
            if not path.is_file():
                continue
            if _AUTH_FILE_RE.search(path.name) and _file_has_auth_content(path):
                try:
                    rel = path.relative_to(base).as_posix()
                except ValueError:
                    rel = path.name
                return f"凭据文件 {rel}"
    return ""


def inspect_discovered_cli_auth(spec: dict[str, Any], env: dict[str, str] | None = None,
                                home_dir: str | os.PathLike[str] | None = None,
                                timeout: float = 3.0) -> dict[str, Any]:
    """探测外部 CLI 真实登录态：优先隔离环境执行 status_cmd，否则检查本地凭据。"""
    spec = spec if isinstance(spec, dict) else {}
    cli_id = str(spec.get("id") or "").strip()
    binary = str(spec.get("binary_path") or spec.get("binary") or "").strip()
    if not binary:
        binaries = spec.get("binaries") or []
        binary = str(binaries[0]) if binaries else cli_id
    if not binary:
        return {"logged_in": False, "auth_detail": "缺少可执行文件，无法检测登录状态"}
    base_home = Path(home_dir) if home_dir else None
    probe_env = {str(k): str(v) for k, v in (env if isinstance(env, dict) else os.environ).items()}
    if base_home is not None:
        probe_env["HOME"] = str(base_home)
        probe_env["XDG_CONFIG_HOME"] = str(base_home / ".config")
        probe_env["XDG_DATA_HOME"] = str(base_home / ".local" / "share")
        probe_env["XDG_CACHE_HOME"] = str(base_home / ".cache")
        probe_env["XDG_STATE_HOME"] = str(base_home / ".local" / "state")
    status_args = _status_args_from_spec(spec)
    if status_args:
        command = [binary, *status_args]
        try:
            proc = subprocess.run(
                cli_platform.prepare_subprocess_command(command, env=probe_env),
                capture_output=True, text=True, errors="replace", env=probe_env,
                timeout=max(0.1, float(timeout)), stdin=subprocess.DEVNULL, check=False,
                **cli_platform.subprocess_kwargs(),
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return {"logged_in": False, "auth_detail": f"登录状态检测失败：{exc}"}
        output = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
        low = output.lower()
        failed = proc.returncode != 0 or any(marker in low for marker in _AUTH_FAILURE_MARKERS)
        summary = _first_output_line(output)
        if failed:
            detail = summary or f"退出码 {proc.returncode}"
            return {"logged_in": False, "auth_detail": f"未登录：{detail}"}
        return {"logged_in": True, "auth_detail": f"已登录：{summary or '状态命令返回成功'}"}
    found = _detect_local_auth(cli_id, spec, base_home, probe_env)
    if found:
        return {"logged_in": True, "auth_detail": f"已检测到登录凭据（{found}）"}
    return {"logged_in": False, "auth_detail": "未检测到登录凭据，请先在终端完成登录"}


def scan_discovered_clis(db: Any = None, extra_search_dirs: list[str] | None = None,
                         force: bool = False) -> dict[str, Any]:
    """扫描外部 CLI，融合官方 ACP 目录、自定义项与启停状态；探测缓存 30 秒。"""
    dirs = _search_dirs(extra_search_dirs)
    normalized, using_snapshot = _normalized_registry(db)
    state = _state(db)
    exits = _exits()
    fallback = get_default_direct_exit_id(exits or None)
    rows = [dict(spec) for spec in CLI_CATALOG]
    _merge_registry_rows(rows, normalized)
    external_specs = [row for row in rows if row["tier"] != "core"]
    detected = _detect(dirs, force, external_specs, db)
    items: list[dict[str, Any]] = []
    core_count = discovered_count = installed_count = 0
    for row in rows:
        spec = row
        if spec["tier"] == "core":
            core_count += 1
            engine = ENGINE_SPECS.get(spec["id"]) or {}
            binary = _resolve_binary(engine.get("binary") or spec["binaries"][0], dirs)
            row.update(installed=bool(binary), binary_path=binary, version="", acp=False,
                       enabled=True, default_exit=str(engine.get("default_exit") or fallback),
                       source="acp_registry" if row.get("registry_id") else "catalog")
        else:
            discovered_count += 1
            info = detected.get(spec["id"]) or {"installed": False, "binary_path": "", "version": "", "acp": False}
            row.update(info)
            # 本机已安装且未显式关闭的外部 CLI 默认自动启用；未安装保持停用；
            # 显式关闭后持久化保留关闭态，不自动覆盖用户选择；扫描不写库。
            row["enabled"] = bool(state["enabled"].get(spec["id"], bool(row["installed"])))
            stored = state["exits"].get(spec["id"])
            row["default_exit"] = stored if stored in exits else fallback
            row["source"] = ("acp_registry" if row.get("registry_id") else
                              "builtin" if any(spec["id"] == row["id"] for spec in CLI_CATALOG) else "catalog")
            _finalize_auth_fields(row)
            if row["installed"]:
                installed_count += 1
        items.append(row)
    custom_clis = [_custom_row(rec, dirs, state, db, force) for rec in state["custom_clis"]]
    if not force:
        _refresh_rows_from_cache(items + custom_clis)
    installed_acp_count = sum(1 for row in items + custom_clis
                              if row.get("protocol") == "acp" and row.get("installed"))
    cache = _registry_cache(db)
    synced_at = cache.get("synced_at") if not using_snapshot else None
    return {"core_count": core_count, "discovered_count": discovered_count,
            "installed_count": installed_count, "items": items,
            "custom_clis": custom_clis, "scanned_at": time.time(),
            "builtin_agent": get_builtin_agent_status(db),
            "acp_registry": {
                "source_url": ACP_REGISTRY_URL, "synced_at": synced_at,
                "using_snapshot": using_snapshot,
                "total_count": normalized["total_raw"],
                "extension_count": len(normalized["entries"]),
                "installed_acp_count": installed_acp_count,
                "host_arch": detect_host_acp_target(),
            }}


def _custom_row(rec: dict[str, Any], dirs: list[str], state: dict[str, Any],
                db: Any = None, force: bool = False) -> dict[str, Any]:
    binary = str(rec.get("binary") or "")
    path = _resolve_binary(binary, dirs)
    protocol = str(rec.get("protocol") or "headless")
    row = dict(rec)
    fields: dict[str, Any] = {"version": "", "acp": False}
    if path:
        fields = _probe_fields(path, db, force)
    row.update(tier="custom", binaries=[binary], installed=bool(path), binary_path=path,
               enabled=bool(state["enabled"].get(rec["id"], True)),
               default_exit=_pick_exit(state["exits"].get(rec["id"]), None),
               headless_args=list(rec.get("args_template") or []),
               acp_args=list(rec.get("acp_args") or (["acp"] if protocol == "acp" else [])),
               source="custom", version=fields["version"], acp=fields["acp"])
    _finalize_auth_fields(row)
    return row


def toggle_discovered_cli(db: Any, cli_id: str, enabled: bool,
                          default_exit: str = "auto") -> dict[str, Any]:
    """保存单个外部 CLI 的启停状态与出口。"""
    cli_id = str(cli_id or "").strip()
    # 官方在线目录也可能新增可启停的扩展项，不能只认旧 CLI_CATALOG。
    normalized, _snapshot = _normalized_registry(db)
    registry_rows: list[dict[str, Any]] = []
    _merge_registry_rows(registry_rows, normalized)
    catalog_ids = {item["id"] for item in CLI_CATALOG if item["tier"] == "discovered"}
    catalog_ids.update(row["id"] for row in registry_rows)
    state = _state(db)
    custom_ids = {str(rec.get("id")) for rec in state["custom_clis"]}
    if cli_id in {item["id"] for item in CLI_CATALOG if item["tier"] == "core"}:
        raise ValueError("核心引擎请在引擎管理中启停")
    if cli_id not in catalog_ids and cli_id not in custom_ids:
        raise ValueError("未知的 CLI 标识")
    exit_id = _pick_exit(default_exit)
    state["enabled"][cli_id] = bool(enabled)
    state["exits"][cli_id] = exit_id
    _save_state(db, state)
    return {"id": cli_id, "enabled": bool(enabled), "default_exit": exit_id}


def _validate_args(value: Any, field: str) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, (list, tuple)) or len(value) > 40:
        raise ValueError(f"{field} 必须是字符串列表")
    args: list[str] = []
    for arg in value:
        if not isinstance(arg, str) or len(arg) > 1000 or "\x00" in arg or "\n" in arg or "\r" in arg:
            raise ValueError(f"{field} 含非法参数")
        args.append(arg)
    return args


def register_custom_cli(db: Any, payload: dict[str, Any]) -> dict[str, Any]:
    """新增或更新用户自定义 CLI，二进制必须真实可执行。"""
    cli_id = str(payload.get("id") or "").strip()
    if not _CLI_ID_RE.fullmatch(cli_id):
        raise ValueError("id 需为 2-32 位小写字母、数字、下划线或连字符")
    # 自定义 id 同样不能覆盖官方目录，避免静默替换。
    normalized, _snapshot = _normalized_registry(db)
    registry_rows: list[dict[str, Any]] = []
    _merge_registry_rows(registry_rows, normalized)
    if cli_id in {item["id"] for item in CLI_CATALOG} or cli_id == BUILTIN_AGENT_ID \
            or cli_id in {row["id"] for row in registry_rows}:
        raise ValueError("id 与内置项冲突")
    binary = str(payload.get("binary") or "").strip()
    if not binary or len(binary) > 500 or not _BINARY_RE.fullmatch(binary):
        raise ValueError("binary 含危险字符或为空")
    dirs = _search_dirs(None)
    if not _resolve_binary(binary, dirs):
        raise ValueError("binary 不存在或不可执行")
    protocol = str(payload.get("protocol") or "headless").strip()
    if protocol not in ("headless", "acp"):
        raise ValueError("protocol 仅支持 headless 或 acp")
    args = _validate_args(payload.get("args_template"), "args_template")
    acp_args = _validate_args(payload.get("acp_args"), "acp_args")
    if protocol == "acp" and not acp_args:
        acp_args = ["acp"]
    exit_id = _pick_exit(payload.get("default_exit") or "auto")
    name = str(payload.get("name") or "").strip()[:60] or cli_id
    state = _state(db)
    record = {"id": cli_id, "name": name, "binary": binary, "protocol": protocol,
              "args_template": args, "acp_args": acp_args, "default_exit": exit_id,
              "description": str(payload.get("description") or "").strip()[:200],
              "added_at": time.time()}
    existing = next((x for x in state["custom_clis"] if x.get("id") == cli_id), None)
    if existing:
        record["added_at"] = existing.get("added_at") or record["added_at"]
        state["custom_clis"][state["custom_clis"].index(existing)] = record
    else:
        state["custom_clis"].append(record)
    state["enabled"].setdefault(cli_id, True)
    state["exits"][cli_id] = exit_id
    _save_state(db, state)
    return _custom_row(record, dirs, state, db)


def delete_custom_cli(db: Any, cli_id: str) -> bool:
    """删除自定义 CLI 及其启停记录。"""
    cli_id = str(cli_id or "").strip()
    state = _state(db)
    kept = [rec for rec in state["custom_clis"] if str(rec.get("id")) != cli_id]
    if len(kept) == len(state["custom_clis"]):
        return False
    state["custom_clis"] = kept
    state["enabled"].pop(cli_id, None)
    state["exits"].pop(cli_id, None)
    _save_state(db, state)
    return True


def _discovered_probe_home(db: Any, engine_id: str) -> Path:
    """解析外部引擎探活目录：优先活跃独立账号槽位，否则使用默认 CLI 主目录。"""
    try:
        from . import engine_accounts as ea
        default_home = Path(ea._default_home(engine_id))
        if db is None:
            return default_home
        raw = ea._raw_registry(db)
        group = raw.get(engine_id)
        if not isinstance(group, dict):
            group = raw.get(ea._storage_engine(engine_id))
        active = str((group or {}).get('active') or '').strip()
        if active and active != 'default':
            return Path(ea.home(engine_id, active, default_home))
        return default_home
    except Exception:
        return Path(HOME_DIR)


def _resolve_auth_state(db: Any, row: dict[str, Any],
                        auth_map: dict[str, Any] | None) -> tuple[bool, str]:
    """从 auth_map 或按默认/活跃账号探活，返回 (logged_in, auth_detail)。"""
    cli_id = str(row.get("id") or "")
    engine_id = f"ext:{cli_id}"
    if isinstance(auth_map, dict):
        entry = auth_map.get(engine_id)
        if entry is None:
            entry = auth_map.get(cli_id)
        if isinstance(entry, dict):
            return bool(entry.get("logged_in")), str(entry.get("auth_detail") or "")
        if isinstance(entry, bool):
            return entry, "已登录" if entry else "未登录"
    if not row.get("installed"):
        return False, "未安装或未检测到可执行文件"
    probe_home = _discovered_probe_home(db, engine_id)
    result = inspect_discovered_cli_auth(row, home_dir=probe_home)
    return bool(result.get("logged_in")), str(result.get("auth_detail") or "")


def get_installed_discovered_clis(db: Any, extra_search_dirs: list[str] | None = None,
                                  auth_map: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """返回全部已安装的非核心外部 CLI 轻量摘要，包含已手动停用项与登录态。"""
    result = scan_discovered_clis(db, extra_search_dirs)
    clis: list[dict[str, Any]] = []
    for row in result["items"] + result["custom_clis"]:
        if row.get("tier") == "core" or not row.get("installed"):
            continue
        _finalize_auth_fields(row)
        logged_in, auth_detail = _resolve_auth_state(db, row, auth_map)
        clis.append({
            "id": row["id"], "engine_id": f"ext:{row['id']}",
            "name": row.get("name") or row["id"], "vendor": row.get("vendor") or "自定义 CLI",
            "installed": True, "enabled": bool(row.get("enabled")),
            "version": row.get("version") or "", "protocol": row.get("protocol") or "headless",
            "acp": bool(row.get("acp")), "binary_path": row.get("binary_path") or "",
            "default_exit": row.get("default_exit") or "",
            "custom": row.get("tier") == "custom",
            "login_cmd": row.get("login_cmd") or "",
            "logged_in": logged_in, "auth_detail": auth_detail,
        })
    return clis


def get_enabled_discovered_engines(db: Any, extra_search_dirs: list[str] | None = None,
                                   auth_map: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """返回已启用且已安装的外部引擎，engine_id 统一为 ext:<id>，附登录态元数据。"""
    result = scan_discovered_clis(db, extra_search_dirs)
    rows = result["items"] + result["custom_clis"]
    engines: list[dict[str, Any]] = []
    for row in rows:
        if row.get("tier") == "core" or not row.get("enabled") or not row.get("installed"):
            continue
        _finalize_auth_fields(row)
        logged_in, auth_detail = _resolve_auth_state(db, row, auth_map)
        engines.append({
            "engine_id": f"ext:{row['id']}", "id": row["id"], "name": row.get("name") or row["id"],
            "vendor": row.get("vendor") or "自定义 CLI", "binary": row.get("binary_path") or "",
            "protocol": row.get("protocol") or "headless",
            "headless_args": list(row.get("headless_args") or []),
            "acp_args": list(row.get("acp_args") or []),
            "acp_env": dict(row.get("acp_env") or {}),
            "registry_id": row.get("registry_id") or "",
            "registry_version": row.get("registry_version") or "",
            "source": row.get("source") or "catalog",
            "install_hint": row.get("install_hint") or "",
            "arm64_compatible": bool(row.get("arm64_compatible")),
            "host_compatible": bool(row.get("host_compatible")),
            "default_exit": row.get("default_exit") or _pick_exit("auto"),
            "custom": row.get("tier") == "custom",
            "login_cmd": row.get("login_cmd") or "",
            "status_cmd": list(row.get("status_cmd") or []),
            "config_dir_flag": row.get("config_dir_flag") or "",
            "logged_in": logged_in, "auth_detail": auth_detail,
        })
    return engines


def get_builtin_agent_status(db: Any) -> dict[str, Any]:
    """读取内置 Agent 配置，只返回脱敏后的密钥。"""
    if db is None:
        return {
            "id": BUILTIN_AGENT_ID, "configured": False, "name": "", "base_url": "",
            "model": "", "default_exit": "", "masked_key": "", "has_key": False,
            "preset_id": "", "presets": [dict(p) for p in BUILTIN_AGENT_PRESETS],
        }
    provider = get_custom_provider(db, "custom_" + BUILTIN_AGENT_ID, include_secret=False) or {}
    base_url = str(provider.get("base_url") or "")
    preset_id = ""
    for preset in BUILTIN_AGENT_PRESETS:
        if base_url.rstrip("/") == preset["base_url"].rstrip("/"):
            preset_id = preset["id"]
            break
    return {
        "id": BUILTIN_AGENT_ID, "configured": bool(provider.get("has_key") and base_url),
        "name": str(provider.get("name") or ""), "base_url": base_url,
        "model": str(provider.get("default_model") or ""),
        "default_exit": str(provider.get("default_exit") or ""),
        "masked_key": str(provider.get("masked_key") or ""),
        "has_key": bool(provider.get("has_key")), "preset_id": preset_id,
        "presets": [dict(p) for p in BUILTIN_AGENT_PRESETS],
    }


def configure_builtin_agent(db: Any, preset_id: str = "openai", api_key: str = "",
                            base_url: str = "", model: str = "",
                            default_exit: str = "oracle_sg", name: str = "") -> dict[str, Any]:
    """按预设写入内置 Agent；api_key 为空时保留既有密钥。"""
    preset = next((p for p in BUILTIN_AGENT_PRESETS if p["id"] == preset_id), None)
    if preset is None:
        raise ValueError("未知的内置 Agent 预设")
    target_url = (base_url or preset["base_url"]).strip()
    target_model = (model or preset["default_model"]).strip()
    models = list(dict.fromkeys([target_model] + list(preset["models"])))
    upsert_custom_provider(
        db, name or preset["name"], target_url, api_key=api_key, protocol="openai",
        default_exit=default_exit, models=models, default_model=target_model,
        provider_id=BUILTIN_AGENT_ID, source="builtin_agent",
    )
    return get_builtin_agent_status(db)


def _headless_args(spec: dict[str, Any], prompt: str) -> list[str]:
    template = spec.get("headless_args") or spec.get("args_template") or []
    args = [str(x) for x in template] if isinstance(template, (list, tuple)) else []
    replaced = False
    for index, arg in enumerate(args):
        if "{prompt}" in arg:
            args[index] = arg.replace("{prompt}", prompt)
            replaced = True
    if not replaced:
        args.append(prompt)
    return args


async def _drain(stream: Any, limit: int = 8192) -> bytes:
    tail = b""
    while True:
        chunk = await stream.read(4096)
        if not chunk:
            return tail
        tail = (tail + chunk)[-limit:]


async def _read_line(stream: Any, cancel_event: asyncio.Event | None, deadline: float) -> bytes | None:
    """读取一行，同时响应超时与取消；EOF 返回 None。"""
    read_task = asyncio.create_task(stream.readline())
    cancel_task = asyncio.create_task(cancel_event.wait()) if cancel_event else None
    waiting = {read_task, cancel_task} if cancel_task else {read_task}
    done, _ = await asyncio.wait(waiting, timeout=max(0.01, deadline - time.monotonic()),
                                 return_when=asyncio.FIRST_COMPLETED)
    if not done:
        read_task.cancel()
        await asyncio.gather(read_task, return_exceptions=True)
        if cancel_task:
            cancel_task.cancel()
            await asyncio.gather(cancel_task, return_exceptions=True)
        raise asyncio.TimeoutError
    if cancel_task and cancel_task in done:
        read_task.cancel()
        await asyncio.gather(read_task, return_exceptions=True)
        raise _TurnAborted
    if cancel_task:
        cancel_task.cancel()
        await asyncio.gather(cancel_task, return_exceptions=True)
    return read_task.result() or None


async def _stream_headless(proc: asyncio.subprocess.Process, cancel_event: asyncio.Event | None,
                           deadline: float) -> AsyncIterator[dict[str, Any]]:
    stderr_task = asyncio.create_task(_drain(proc.stderr))
    emitted = False
    try:
        while True:
            line = await _read_line(proc.stdout, cancel_event, deadline)
            if line is None:
                break
            text = line.decode("utf-8", "replace")
            if text:
                emitted = True
                yield {"type": "text", "text": text}
        try:
            returncode = await asyncio.wait_for(proc.wait(), max(0.1, deadline - time.monotonic()))
        except asyncio.TimeoutError:
            raise
        stderr = (await stderr_task).decode("utf-8", "replace").strip()
        if returncode and not emitted and stderr:
            yield {"type": "text", "text": stderr[-2000:]}
    finally:
        stderr_task.cancel()
        await asyncio.gather(stderr_task, return_exceptions=True)


async def _stop(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is not None:
        return
    try:
        proc.terminate()
    except ProcessLookupError:
        return
    try:
        await asyncio.wait_for(proc.wait(), 1.5)
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.wait()


_ISOLATION_ENV_KEYS = frozenset({
    "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
})


def _is_isolation_env_key(key: str) -> bool:
    """判断环境变量是否属于 HOME/XDG 隔离键，禁止被 acp_env 覆写。"""
    text = str(key or "")
    return text in _ISOLATION_ENV_KEYS or text.upper().startswith("XDG_")


async def run_discovered_cli_turn(spec: dict[str, Any], prompt: str, workspace_dir: str,
                                  exit_proxy_env: dict[str, str] | None = None,
                                  timeout: float = 300.0,
                                  cancel_event: asyncio.Event | None = None, *,
                                  permission_mode: str = "auto",
                                  resume_session_id: str = "",
                                  base_env: dict[str, str] | None = None) -> AsyncIterator[dict[str, Any]]:
    """执行外部 CLI 轮次；ACP 委托通用客户端，Headless 保持原有无交互流。"""
    if cancel_event is not None and cancel_event.is_set():
        yield {"type": "done", "returncode": -1}
        return
    binary = _resolve_binary(spec.get("binary_path") or spec.get("binary"), _search_dirs(None))
    if not binary:
        raise ValueError("外部 CLI 不可执行")
    protocol = str(spec.get("protocol") or "headless")
    if protocol == "acp":
        command = [binary] + [str(x) for x in (spec.get("acp_args") or ["acp"])]
    else:
        command = [binary] + _headless_args(spec, prompt)
    # 优先继承调用方传入的隔离环境，禁止无条件改回 HOME_DIR。
    source_env = ({str(k): str(v) for k, v in base_env.items()}
                  if isinstance(base_env, dict) and base_env else os.environ.copy())
    caller_home = str(source_env.get("HOME") or "").strip()
    env = cli_platform.ensure_runner_env(source_env, default_home=caller_home or HOME_DIR)
    for key, value in (spec.get("acp_env") or {}).items():
        if _is_isolation_env_key(str(key)):
            continue
        env[str(key)] = str(value)
    if exit_proxy_env:
        env.update({str(k): str(v) for k, v in exit_proxy_env.items()})
    # 独立隔离 HOME 下为声明 config_dir_flag 的外部 CLI 追加专属配置目录。
    cli_id = str(spec.get("id") or "").strip()
    isolated_home = str(env.get("HOME") or "").strip()
    config_dir_flag = str(spec.get("config_dir_flag") or "").strip()
    if config_dir_flag and cli_id and isolated_home and Path(isolated_home) != Path(HOME_DIR):
        already = any(arg == config_dir_flag or arg.startswith(config_dir_flag + "=") for arg in command)
        if not already:
            command.extend([config_dir_flag, str(Path(isolated_home) / f".{cli_id}")])
    cwd = workspace_dir if workspace_dir and os.path.isdir(workspace_dir) else str(APP_ROOT)
    if protocol == "acp":
        # 完整 ACP 客户端负责权限、会话恢复、思考/工具/用量与进程组回收。
        async for event in run_acp_turn(command, prompt, cwd, env=env,
                                        permission_mode=permission_mode,
                                        resume_session_id=resume_session_id,
                                        timeout=timeout, cancel_event=cancel_event):
            yield event
        return
    proc = await asyncio.create_subprocess_exec(
        *cli_platform.prepare_subprocess_command(command, env=env), cwd=cwd, env=env,
        stdin=asyncio.subprocess.PIPE if protocol == "acp" else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=1 << 20,
        **cli_platform.subprocess_kwargs(),
    )
    deadline = time.monotonic() + max(1.0, float(timeout))
    returncode = -1
    try:
        stream = _stream_headless(proc, cancel_event, deadline)
        async for event in stream:
            yield event
        returncode = proc.returncode if proc.returncode is not None else 0
    except asyncio.TimeoutError:
        yield {"type": "text", "text": "外部 CLI 执行超时"}
    except _TurnAborted:
        pass
    except Exception as exc:  # 进程启动后失败也以事件收口，避免中断上层流
        yield {"type": "text", "text": f"外部 CLI 执行失败: {exc}"}
    finally:
        await _stop(proc)
    yield {"type": "done", "returncode": returncode}
