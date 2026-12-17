from __future__ import annotations

import datetime
import hmac
import ipaddress
import json
import os
import re
import secrets
import shlex
import shutil
import socket
import subprocess
import sys
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from . import cli_platform

try:
    import pwd
except ImportError:
    pwd = None

IS_FROZEN = bool(getattr(sys, "frozen", False))
BUNDLE_ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent.parent))
APP_ROOT = Path(os.environ.get("HUB_APP_ROOT") or Path(__file__).resolve().parent.parent).resolve()


def default_user_data_dir() -> Path:
    """返回桌面端默认用户数据目录，不写进系统用户主目录根层。"""
    if sys.platform == "win32":
        root = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
        return (Path(root) if root else Path.home() / "AppData" / "Local") / "TailAI"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "TailAI"
    return Path.home() / ".local" / "share" / "tailai"


def _use_user_data_dir() -> bool:
    """桌面冻结或桌面平台使用独立用户目录；甲骨文生产仓保持原目录。"""
    return bool((os.environ.get("HUB_USER_DATA_DIR") or "").strip() or IS_FROZEN or sys.platform in {"win32", "darwin"})


def _app_root_is_writable() -> bool:
    try:
        return os.access(APP_ROOT, os.W_OK)
    except OSError:
        return False


_USER_DATA_ROOT = Path(os.environ.get("HUB_USER_DATA_DIR") or default_user_data_dir()).expanduser().resolve()
_RUNTIME_ROOT = _USER_DATA_ROOT if _use_user_data_dir() or not _app_root_is_writable() else APP_ROOT
DATA_DIR = _RUNTIME_ROOT / "data"
HOME_DIR = _RUNTIME_ROOT / "home"
STATIC_DIR = (BUNDLE_ROOT if IS_FROZEN else APP_ROOT) / "static"
LOG_DIR = _RUNTIME_ROOT / "logs"
WORKSPACES_ROOT = _RUNTIME_ROOT / "workspaces"
DB_PATH = DATA_DIR / "hub.db"
HUB_SLOT = os.environ.get("HUB_SLOT", "single")
HUB_INSTANCE_ID = os.environ.get("HUB_INSTANCE_ID") or f"{HUB_SLOT}-{os.getpid()}-{secrets.token_hex(4)}"
HUB_RUNTIME_DIR = Path(os.environ.get("HUB_RUNTIME_DIR", DATA_DIR / "runtime"))
DEFAULT_TIMEZONE_NAME = 'Asia/Shanghai'


def get_timezone_name() -> str:
    """读取统一应用时区；未配置或配置非法时保持历史东八区行为。"""
    name = (os.environ.get("HUB_TIMEZONE") or "").strip()
    if name:
        try:
            ZoneInfo(name)
        except (ZoneInfoNotFoundError, ValueError, TypeError):
            pass
        else:
            return name
    return DEFAULT_TIMEZONE_NAME


def get_timezone() -> ZoneInfo:
    """返回当前统一应用时区。"""
    try:
        return ZoneInfo(get_timezone_name())
    except ZoneInfoNotFoundError:
        if IS_FROZEN:
            return datetime.timezone(datetime.timedelta(hours=8))
        raise


def get_timezone_info(ts: float | None = None) -> dict[str, Any]:
    """返回时区名称、指定时刻的分钟偏移及可读短标签。"""
    name = get_timezone_name()
    tz = ZoneInfo(name)
    moment = datetime.datetime.fromtimestamp(ts, tz) if ts is not None else datetime.datetime.now(tz)
    offset_minutes = int((moment.utcoffset() or datetime.timedelta(0)).total_seconds() // 60)
    if name == 'Asia/Shanghai':
        label = '东八区'
    elif offset_minutes == 0:
        label = 'UTC'
    else:
        sign = '+' if offset_minutes > 0 else '-'
        hours, minutes = divmod(abs(offset_minutes), 60)
        label = f'UTC{sign}{hours}' + (f':{minutes:02d}' if minutes else '')
    return {'name': name, 'offset_minutes': offset_minutes, 'label': label}

# 仅填写已核实的窗口（token 数），按工具或自定义渠道 ID、精确模型 ID 分组。
MODEL_CONTEXT_WINDOWS: dict[str, dict[str, int]] = {
    'codex': {'gpt-5.4': 272_000, 'gpt-5.4-mini': 272_000, 'gpt-5.3-codex': 272_000,
              'gpt-5.5': 272_000, 'gpt-5.2': 272_000, 'codex-auto-review': 272_000,
              'gpt-6.2-astra': 258_400},
    # AGY 窗口以上游 ACP usage_update 实报为准（如 1_048_576），此处不再写死静态猜测，
    # 避免首轮按 512K 判断、跑完却被上游实报改写成 1.05M 的跳变。
    'agy': {},
    # DeepSeek 官方模型统一 128K 上下文窗口（V3.2/V4 系列）。
    'deepseek': {'deepseek-v4-pro': 128_000, 'deepseek-v4-flash': 128_000,
                 'deepseek-chat': 128_000, 'deepseek-reasoner': 128_000,
                 'deepseek-v4.1-flash': 128_000},
    # Kimi Code CLI 2.10.0 编程模型统一 256K 上下文窗口。
    'kimi': {'kimi-for-coding': 262_144, 'kimi-k2.5': 262_144,
             'kimi-k2-thinking': 262_144},
}


def ensure_workspace(path: Path) -> None:
    if path.exists():
        return
    path.mkdir(parents=True, exist_ok=True)
    if path.resolve().is_relative_to(WORKSPACES_ROOT.resolve()) and path.resolve() != WORKSPACES_ROOT.resolve():
        try:
            (path / 'AGENTS.md').symlink_to(HOME_DIR / '.agents/AGENTS.md')
        except FileExistsError:
            pass
        except OSError:
            source = HOME_DIR / '.agents/AGENTS.md'
            if source.is_file():
                shutil.copy2(source, path / 'AGENTS.md')


DEFAULT_RUNNER_USER = "crewdeck"


def get_runner_user_name() -> str:
    """返回服务器模式下运行引擎 CLI 的系统用户名；HUB_RUN_AS_USER 显式置空表示不切换用户。"""
    raw = os.environ.get("HUB_RUN_AS_USER")
    return DEFAULT_RUNNER_USER if raw is None else raw.strip()


def get_runner_pw():
    """返回运行用户的 passwd 记录；未配置、平台不支持或系统中不存在该用户时返回 None。"""
    name = get_runner_user_name()
    if pwd is None or not name:
        return None
    try:
        return pwd.getpwnam(name)
    except KeyError:
        return None


def alt_brand_env_key(key: str) -> str:
    """返回 CrewDeck / TailAI 双品牌环境变量名的另一写法。"""
    if key.startswith("TAILAI_"):
        return "CREWDECK_" + key[7:]
    if key.startswith("CREWDECK_"):
        return "TAILAI_" + key[9:]
    return ""


def get_env(key: str, default: str = "") -> str:
    """读取环境变量，新品牌名优先并兼容旧品牌名。"""
    alt = alt_brand_env_key(key)
    value = os.environ.get(key)
    if value is None and alt:
        value = os.environ.get(alt)
    return default if value is None else value


def set_dual_env(env: dict[str, Any], key: str, value: Any) -> None:
    """同时写入新旧品牌环境变量，保证跨版本子进程与 CLI 配置兼容。"""
    env[key] = str(value)
    alt = alt_brand_env_key(key)
    if alt:
        env[alt] = str(value)


def ensure_dual_env(env: dict[str, Any]) -> dict[str, Any]:
    """为环境中的品牌变量补齐另一写法，不覆盖已显式设置的值。"""
    for key in tuple(env):
        alt = alt_brand_env_key(str(key))
        if alt and alt not in env:
            env[alt] = env[key]
    return env


def is_desktop_local_mode() -> bool:
    """判断 CLI 是否应读取当前系统真实用户目录。"""
    if IS_FROZEN or sys.platform in {"win32", "darwin"}:
        return True
    if sys.platform == "linux" and _use_user_data_dir():
        return get_runner_pw() is None
    return False


def get_default_cli_home() -> Path:
    """返回默认账号槽位目录；桌面读真实用户目录，服务器保持 HOME_DIR 隔离。"""
    explicit = (os.environ.get("HUB_CLI_HOME_DIR") or "").strip()
    if explicit:
        return Path(explicit).expanduser().resolve()
    if is_desktop_local_mode():
        if sys.platform == "win32" and os.environ.get("USERPROFILE"):
            return Path(os.environ["USERPROFILE"])
        return Path.home()
    return HOME_DIR

HTTP_HOST = os.environ.get("HUB_HTTP_HOST", "127.0.0.1")
HTTP_PORT = int(os.environ.get("HUB_HTTP_PORT", "18880"))
EXIT_PROXY_HOST = "127.0.0.1"
EXIT_PROXY_PORT = int(os.environ.get("HUB_EXIT_PROXY_PORT", "18891"))
EXIT_PROXY_SECRET = os.environ.get("HUB_EXIT_PROXY_SECRET") or secrets.token_urlsafe(32)


def _configured_tailnet_networks() -> tuple[Any, ...]:
    """读取可选 Tailscale 网段；默认只使用标准 CGNAT，不绑定任何私有 ULA。"""
    raw = os.environ.get("HUB_TAILNET_NETWORKS", "100.64.0.0/10")
    networks = []
    for value in raw.split(','):
        value = value.strip()
        if value:
            networks.append(ipaddress.ip_network(value, strict=False))
    return tuple(networks)


TAILNET_NETWORKS = _configured_tailnet_networks()
LOOPBACK_NETWORKS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("::1/128"),
)

DEFAULT_EXITS: dict[str, dict[str, Any]] = {
    "auto": {
        "id": "auto",
        "name": "智能分流",
        "short_name": "智能分流",
        "mode": "auto",
        "upstream_host": "",
        "upstream_port": 0,
        "fail_closed": True,
        "expected_hint": "按引擎与渠道配置选择出口；未配置代理时直连",
        "description": "默认使用本机直连，可在设置中添加自定义 SOCKS5 或 HTTP 出口。",
    },
    "direct": {
        "id": "direct",
        "name": "本机直连",
        "short_name": "直连",
        "mode": "direct",
        "upstream_host": "",
        "upstream_port": 0,
        "fail_closed": False,
        "expected_hint": "当前服务器公网出口",
        "description": "不经代理，直接使用当前服务器的网络出口。",
    },
}

# 默认直连出口与自定义出口允许的模式。
DEFAULT_DIRECT_EXIT_ID = "direct"
CUSTOM_EXIT_MODES = ("direct", "socks5", "http")
DEFAULT_ADMIN_PANEL_URL = (os.environ.get("HUB_ADMIN_PANEL_URL") or "").strip()
_EXIT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")
_WORKSPACE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")


def get_default_direct_exit_id(exits: dict[str, dict[str, Any]] | None = None) -> str:
    """返回默认直连出口：优先 DEFAULT_DIRECT_EXIT_ID，其次首个 direct 出口，最后回退 'direct'。"""
    table = exits if exits else DEFAULT_EXITS
    preferred = table.get(DEFAULT_DIRECT_EXIT_ID)
    if isinstance(preferred, dict) and preferred.get("mode") == "direct":
        return DEFAULT_DIRECT_EXIT_ID
    for exit_id, spec in table.items():
        if isinstance(spec, dict) and spec.get("mode") == "direct":
            return str(exit_id)
    return "direct"


def _exit_text(spec: dict[str, Any], key: str, limit: int) -> str:
    """截断出口配置里的文本字段，避免超长内容进入接口响应。"""
    return str(spec.get(key) or "").strip()[:limit]


def normalize_custom_exit(exit_id: str, spec: Any) -> dict[str, Any]:
    """校验并标准化单条自定义出口配置（direct / socks5 / http）。"""
    raw_id = str(exit_id or "").strip()
    if not _EXIT_ID_RE.match(raw_id):
        raise ValueError(f"出口 ID 不合法：{raw_id or '(空)'}（仅允许字母、数字、下划线、短横线，长度 1~32）")
    if raw_id == "auto":
        raise ValueError("出口 ID 不能使用保留字 auto")
    if not isinstance(spec, dict):
        raise ValueError(f"出口 {raw_id} 的配置必须是 JSON 对象")
    mode = str(spec.get("mode") or "").strip().lower()
    if mode not in CUSTOM_EXIT_MODES:
        raise ValueError(f"出口 {raw_id} 的 mode 仅支持 {'/'.join(CUSTOM_EXIT_MODES)}")
    host = str(spec.get("upstream_host") or "").strip()
    try:
        port = int(spec.get("upstream_port") or 0)
    except (TypeError, ValueError):
        port = 0
    if mode == "direct":
        host, port = "", 0
    else:
        if not host:
            raise ValueError(f"出口 {raw_id} 必须填写 upstream_host")
        if not 1 <= port <= 65535:
            raise ValueError(f"出口 {raw_id} 的 upstream_port 必须在 1~65535 之间")
    name = _exit_text(spec, "name", 64) or raw_id
    return {
        "id": raw_id,
        "name": name,
        "short_name": _exit_text(spec, "short_name", 24) or name[:12],
        "mode": mode,
        "upstream_host": host,
        "upstream_port": port,
        "fail_closed": bool(spec.get("fail_closed", mode != "direct")),
        "expected_hint": _exit_text(spec, "expected_hint", 120) or f"{mode} 出口",
        "description": _exit_text(spec, "description", 400),
    }


def _parse_upstream_proxy(url: str) -> dict[str, Any]:
    """把 HUB_UPSTREAM_PROXY 解析成一条 upstream 出口配置。"""
    parsed = urlsplit((url or "").strip())
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "socks5", "socks5h"):
        raise ValueError("HUB_UPSTREAM_PROXY 仅支持 http:// 或 socks5:// 开头的地址")
    if parsed.username or parsed.password:
        raise ValueError("HUB_UPSTREAM_PROXY 暂不支持用户名密码，请使用免认证的本机代理")
    host = (parsed.hostname or "").strip()
    if not host:
        raise ValueError("HUB_UPSTREAM_PROXY 缺少主机地址")
    try:
        port = parsed.port or (1080 if scheme.startswith("socks5") else 3128)
    except ValueError as exc:
        raise ValueError("HUB_UPSTREAM_PROXY 端口不合法") from exc
    return normalize_custom_exit("upstream", {
        "name": "自定义上游代理",
        "short_name": "上游代理",
        "mode": "http" if scheme == "http" else "socks5",
        "upstream_host": host,
        "upstream_port": port,
        "fail_closed": True,
        "expected_hint": "由 HUB_UPSTREAM_PROXY 自动追加",
        "description": f"环境变量 HUB_UPSTREAM_PROXY 注入的 {scheme} 代理出口",
    })


def merge_exits(db_exits: dict[str, Any] | None = None) -> dict[str, dict[str, Any]]:
    """按「内置默认 -> 环境变量 -> 数据库」顺序合并出口表，支持覆盖与新增。"""
    merged: dict[str, dict[str, Any]] = {key: dict(spec) for key, spec in DEFAULT_EXITS.items()}
    raw_json = (os.environ.get("HUB_EXITS_JSON") or "").strip()
    if raw_json:
        try:
            env_exits = json.loads(raw_json)
        except json.JSONDecodeError as exc:
            raise ValueError("HUB_EXITS_JSON 不是合法的 JSON") from exc
        if not isinstance(env_exits, dict):
            raise ValueError("HUB_EXITS_JSON 必须是按出口 ID 索引的 JSON 对象")
        for exit_id, spec in env_exits.items():
            if not isinstance(spec, dict):
                raise ValueError(f"HUB_EXITS_JSON 中出口 {exit_id} 的配置必须是 JSON 对象")
            base = dict(DEFAULT_EXITS.get(str(exit_id)) or {})
            base.update(spec)
            merged[str(exit_id)] = normalize_custom_exit(str(exit_id), base)
    upstream = (os.environ.get("HUB_UPSTREAM_PROXY") or "").strip()
    if upstream:
        merged["upstream"] = _parse_upstream_proxy(upstream)
    for exit_id, raw in (db_exits or {}).items():
        eid = str(exit_id or "").strip()
        if not isinstance(raw, dict):
            raise ValueError(f"数据库出口 {eid or '(空)'} 的配置必须是对象")
        default_spec = DEFAULT_EXITS.get(eid) or {}
        if raw.get("deleted"):
            # auto 与默认直连出口不可隐藏，其余条目按删除标记下线。
            if eid == "auto" or default_spec.get("mode") == "direct":
                continue
            merged.pop(eid, None)
            continue
        if eid == "auto":
            continue
        base = dict(default_spec)
        base.update(raw)
        merged[eid] = normalize_custom_exit(eid, base)
    return merged

# WorkBuddy 国内/国际站共享的简洁登录指引，避免两处重复长文案。
_WORKBUDDY_CHINA_LOGIN_HINT = (
    "点击打开终端启动 workbuddy，选择 Chinese Site（中国站）扫码授权；"
    "支持实时积分与到期明细展示，以及每日自动签到领 100 积分。"
)
_WORKBUDDY_INTL_LOGIN_HINT = (
    "点击打开终端启动 workbuddy，选择 International Site（国际站）扫码授权，"
    "登录链接已自动改用 www.workbuddy.ai；支持实时积分与到期明细、"
    "每日自动签到领 25 积分及月累计阶梯加赠（0× 模型限时免费）。"
    "登录第 2 个及以上国际账号时，"
    "请复制终端登录链接到浏览器无痕窗口打开，避免复用 Cookie 绑回原账号。"
)

# 前端只读能力的统一默认值，循环填充到每个内置引擎，避免新增引擎漏声明。
_ENGINE_UI_CAPABILITY_DEFAULTS: dict[str, Any] = {
    "workbuddy_family": False,
    "is_workbuddy_intl": False,
    "checkin_supported": False,
    "strip_depth_suffix": False,
    "quota_family_mode": "",
}

ENGINE_SPECS: dict[str, dict[str, Any]] = {
    "droid": {
        "id": "droid", "name": "Factory Droid", "vendor": "Factory",
        "display_label": "Factory Droid", "short_label": "Droid",
        "binary": "",
        "default_exit": "direct", "login_cmd": "droid", "login_hint": "打开终端登录 Factory Droid",
        "preset_models": [{"id": "", "label": "跟随 Droid 默认模型"}],
        "efforts": ["", "off", "low", "medium", "high", "xhigh", "max"],
        "rebind": {"enabled": True, "allow_default": True},
        "usage_tui": {"cmd": "timeout 15 {binary} doctor --checks auth --timeout 5000", "slash": ""},
    },
    "agy": {
        "id": "agy",
        "name": "AGY (Gemini)",
        "display_label": "AGY (Gemini)", "short_label": "Gemini",
        "runtime_adapter": "agy-acp", "slash_fallback_one_shot": True,
        "ui_capabilities": {"strip_depth_suffix": True, "quota_family_mode": "agy_split"},
        "vendor": "Google Antigravity CLI",
        "binary": "",
        "default_exit": "direct",
        "login_cmd": "agy",
        "login_hint": "点击打开内置终端，AGY 会输出 Google 授权链接，打开完成登录即可。",
        "preset_models": [
            {"id": "", "label": "AGY 默认模型", "tag": "自动"},
            {"id": "gemini-2.5-pro", "label": "Gemini 2.5 Pro", "tag": "旗舰"},
            {"id": "gemini-2.5-flash", "label": "Gemini 2.5 Flash", "tag": "极速"},
            {"id": "claude-sonnet-4-6", "label": "AGY / Claude Sonnet 4.6", "tag": "混合"},
        ],
        # 与上游 ACP thought_level 实报可选值对齐，不提供上游不支持的 max 档。
        "efforts": ["", "low", "medium", "high", "xhigh"],
        "rebind": {"enabled": True, "allow_default": True},
        "usage_tui": {"cmd": "agy", "slash": "/usage"},
    },
    "codex": {
        "id": "codex",
        "name": "Codex",
        "display_label": "Codex", "short_label": "Codex",
        "runtime_adapter": "app-server",
        "vendor": "OpenAI Codex CLI",
        "binary": "",
        "default_exit": "direct",
        "login_cmd": "codex login --device-auth",
        "login_hint": "支持 Device Code 免回调授权：点击启动终端获取设备码，在浏览器输入即可登录。",
        "preset_models": [
            {"id": "", "label": "Codex 默认模型", "tag": "自动"},
            {"id": "gpt-6.2-astra", "label": "GPT-6.2 Astra", "tag": "主力"},
            {"id": "gpt-5.4", "label": "GPT-5.4", "tag": "旗舰"},
            {"id": "gpt-5.3-codex", "label": "GPT-5.3 Codex", "tag": "代码"},
            {"id": "gpt-5.4-mini", "label": "GPT-5.4 Mini", "tag": "轻量"},
            {"id": "o3", "label": "o3", "tag": "深度推理"},
            {"id": "o4-mini", "label": "o4-mini", "tag": "极速推理"},
        ],
        "efforts": ["", "low", "medium", "high", "xhigh", "max"],
        "rebind": {"enabled": True, "allow_default": True},
        "usage_tui": {"cmd": "codex", "slash": "/status"},
    },
    "claude": {
        "id": "claude",
        "name": "Claude Code",
        "display_label": "Claude", "short_label": "Claude",
        "ui_capabilities": {"quota_family_mode": "claude_opus"},
        "vendor": "Anthropic Claude CLI",
        "binary": "",
        "default_exit": "direct",
        "login_cmd": "claude auth login",
        "login_hint": "点击打开内置终端执行 claude auth login，打开输出的 Anthropic 授权链接完成绑定。",
        "preset_models": [
            {"id": "", "label": "Claude 默认模型", "tag": "自动"},
            {"id": "opus", "label": "Claude Opus", "tag": "旗舰"},
            {"id": "sonnet", "label": "Claude Sonnet", "tag": "均衡"},
            {"id": "haiku", "label": "Claude Haiku", "tag": "轻量"},
            {"id": "claude-opus-4-6", "label": "claude-opus-4-6", "tag": "精确版本"},
            {"id": "claude-sonnet-4-6", "label": "claude-sonnet-4-6", "tag": "精确版本"},
        ],
        "efforts": ["", "low", "medium", "high", "max"],
        "rebind": {"enabled": True, "allow_default": True},
        "usage_tui": {"cmd": "claude", "slash": "/usage"},
    },
    "kimi": {
        "id": "kimi",
        "name": "Kimi Code",
        "display_label": "Kimi Code", "short_label": "Kimi",
        "turn_adapter": "kimi-acp", "slash_fallback_one_shot": True,
        "vendor": "Moonshot Kimi Code CLI",
        "binary": "",
        "default_exit": "direct",
        "login_cmd": "kimi login",
        "login_hint": "支持终端执行 kimi login 扫码授权，支持中国站 kimi.com / 国际站 kimi.ai，或直接配置 Kimi Coding API Key (sk-kimi-...)；OAuth 登录可实时同步 5h/周限额。",
        "preset_models": [
            {"id": "", "label": "Kimi Coding 默认模型", "tag": "自动"},
            {"id": "kimi-for-coding", "label": "kimi-for-coding", "tag": "编程主力"},
            {"id": "kimi-k2.5", "label": "Kimi K2.5", "tag": "多模态/代码"},
            {"id": "kimi-k2-thinking", "label": "Kimi K2 Thinking", "tag": "深度思考"},
        ],
        "efforts": ["", "low", "medium", "high"],
        "rebind": {"enabled": True, "allow_default": True},
        "usage_tui": {"cmd": "kimi", "slash": "/usage"},
    },
    "glm": {
        "id": "glm",
        "name": "GLM Coding",
        "display_label": "GLM Coding", "short_label": "GLM",
        "vendor": "智谱 GLM Coding Plan (Anthropic 原生驱动)",
        "binary": "",
        "default_exit": "direct",
        "login_cmd": "",
        "auth_mode": "glm_key",
        "login_hint": "填写智谱 Coding Plan 专属 API Key（支持国内 bigmodel.cn 与国际 z.ai），独立环境驱动不影响官方 Claude 账号，自动展示 5h/周限额百分比。",
        "preset_models": [
            {"id": "", "label": "GLM Coding 默认主力", "tag": "自动"},
            {"id": "glm-5.3", "label": "GLM-5.3", "tag": "旗舰 Agent"},
            {"id": "glm-5.3-flash", "label": "GLM-5.3 Flash", "tag": "极速"},
            {"id": "glm-5.2", "label": "GLM-5.2", "tag": "稳健代码"},
            {"id": "glm-4.7", "label": "GLM-4.7", "tag": "通用编程"},
        ],
        "efforts": ["", "low", "medium", "high", "max"],
        "rebind": {"enabled": False, "allow_default": False},
        "usage_tui": None,
    },
    "workbuddy": {
        "id": "workbuddy",
        "name": "WorkBuddy 国内",
        "display_label": "WorkBuddy 国内", "short_label": "WB国内",
        "ui_capabilities": {"workbuddy_family": True, "checkin_supported": True},
        "vendor": "腾讯 WorkBuddy CLI（中国站）",
        "site": "China",
        "binary": "",
        "default_exit": "direct",
        "login_cmd": "workbuddy",
        "login_hint": _WORKBUDDY_CHINA_LOGIN_HINT,
        "login_hints": {
            "China": _WORKBUDDY_CHINA_LOGIN_HINT,
            "International": _WORKBUDDY_INTL_LOGIN_HINT,
        },
        "preset_models": [{"id": "", "label": "WorkBuddy 国内默认模型"}],
        "efforts": ["", "minimal", "low", "medium", "high", "xhigh", "max"],
        "rebind": {"enabled": True, "allow_default": False},
        "usage_tui": {"cmd": "workbuddy", "slash": "/usage"},
    },
    "workbuddy_intl": {
        "id": "workbuddy_intl",
        "name": "WorkBuddy 国际",
        "display_label": "WorkBuddy 国际", "short_label": "WB国际",
        "ui_capabilities": {"workbuddy_family": True, "is_workbuddy_intl": True},
        "vendor": "腾讯 WorkBuddy CLI（国际站）",
        "site": "International",
        "binary": "",
        "default_exit": "direct",
        "login_cmd": "workbuddy",
        "login_hint": _WORKBUDDY_INTL_LOGIN_HINT,
        "login_hints": {
            "International": _WORKBUDDY_INTL_LOGIN_HINT,
        },
        "preset_models": [{"id": "", "label": "WorkBuddy 国际默认模型"}],
        "efforts": ["", "minimal", "low", "medium", "high", "xhigh", "max"],
        "rebind": {"enabled": True, "allow_default": False},
        "usage_tui": {"cmd": "workbuddy", "slash": "/usage"},
    },
    "muse": {
        "id": "muse",
        "name": "Meta Muse",
        "display_label": "Meta Muse", "short_label": "Muse",
        "vendor": "Meta Muse Code CLI (Muse Spark)",
        "binary": "",
        "default_exit": "direct",
        "login_cmd": "muse login",
        "login_hint": "原生本地 Agent：点击启动 muse login 获取设备授权码并在浏览器批准。",
        "preset_models": [
            {"id": "", "label": "Muse 默认旗舰模型", "tag": "Agent"},
            {"id": "muse-spark-1.3", "label": "Muse Spark 1.3", "tag": "主力编程"},
            {"id": "muse-spark-1.2", "label": "Muse Spark 1.2", "tag": "稳健"},
            {"id": "muse-wonder", "label": "Muse Wonder", "tag": "多维推理"},
        ],
        "efforts": ["", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
        "rebind": {"enabled": True, "allow_default": True},
        "usage_tui": {"cmd": "muse usage", "slash": ""},
    },
    # DeepSeek 官方 Harness（dsh）：凭据写入 ~/.dsh/.credentials.yaml（0600），
    # 多账号槽位由 engine_accounts 注入独立的 DSH_HOME 实现隔离。
    "deepseek": {
        "id": "deepseek",
        "name": "DeepSeek Harness",
        "display_label": "DeepSeek", "short_label": "DS",
        "runtime_adapter": "dsh-acp", "slash_fallback_one_shot": True,
        "vendor": "DeepSeek Harness CLI (dsh)",
        "binary": "",
        "default_exit": "direct",
        "login_cmd": "dsh-auth",
        "login_hint": "点击打开内置终端配置 DeepSeek API Key（写入 ~/.dsh/.credentials.yaml，权限 0600），配置完成后立即生效。",
        "preset_models": [
            {"id": "", "label": "DeepSeek 默认模型", "tag": "自动"},
            {"id": "deepseek-v4-pro", "label": "DeepSeek V4 Pro", "tag": "旗舰"},
            {"id": "deepseek-v4-flash", "label": "DeepSeek V4 Flash", "tag": "极速"},
            {"id": "deepseek-chat", "label": "DeepSeek Chat", "tag": "对话"},
            {"id": "deepseek-reasoner", "label": "DeepSeek Reasoner", "tag": "推理"},
        ],
        "efforts": ["", "low", "medium", "high"],
        "rebind": {"enabled": True, "allow_default": True},
        "usage_tui": {"cmd": "{login_cmd}", "slash": ""},
    },
}

for _id, _name, _cmd, _hint in (
    ('pi', 'Pi Coding Agent', 'pi', '进入原生终端后用 /login 选择提供方；模型可填写 provider/model。'),
    ('openclaw', 'OpenClaw 嵌入式', 'openclaw configure', '使用原生配置向导设置模型和工作区；工作区必须与网页选择一致。'),
):
    ENGINE_SPECS[_id] = dict(id=_id, name=_name, vendor=_name, binary='',
        display_label='Pi' if _id == 'pi' else 'OpenClaw',
        short_label='Pi' if _id == 'pi' else 'OpenClaw',
        runtime_adapter='pi-rpc' if _id == 'pi' else 'one-shot',
        slash_fallback_one_shot=_id == 'pi',
        default_exit='direct', login_cmd=_cmd, login_hint=_hint,
        preset_models=[dict(id='', label='原生默认模型', tag='可自定义')],
        efforts=['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] + (['adaptive', 'ultra'] if _id == 'openclaw' else []),
        rebind={'enabled': True, 'allow_default': True},
        usage_tui={'cmd': '{login_cmd}', 'slash': ''})

for _engine_id, _spec in ENGINE_SPECS.items():
    # 运行与回退能力统一兜底；未显式声明 turn_adapter 时沿用 runtime_adapter。
    _spec.setdefault('runtime_adapter', 'one-shot')
    _spec.setdefault('turn_adapter', _spec['runtime_adapter'])
    _spec.setdefault('slash_fallback_one_shot', False)
    _spec.setdefault('display_label', _spec['name'])
    _spec.setdefault('short_label', _spec['name'])
    _ui_capabilities = _spec.setdefault('ui_capabilities', {})
    for _capability_key, _default_value in _ENGINE_UI_CAPABILITY_DEFAULTS.items():
        _ui_capabilities.setdefault(_capability_key, _default_value)


def get_engine_ui_meta() -> dict[str, dict[str, Any]]:
    """返回前端只读能力字典，展开 UI 能力并避免调用方修改引擎声明。"""
    return {
        engine: {
            'display_label': spec['display_label'],
            'short_label': spec['short_label'],
            **{key: spec['ui_capabilities'][key] for key in _ENGINE_UI_CAPABILITY_DEFAULTS},
        }
        for engine, spec in ENGINE_SPECS.items()
    }


for _spec in ENGINE_SPECS.values():
    for _preset in _spec['preset_models']:
        if _preset['id'] in ('gemini-2.5-flash', 'o3', 'o4-mini', 'sonnet', 'claude-sonnet-4-6', 'glm-5.3-flash'):
            _preset['efforts'] = ['', 'low', 'medium', 'high']
        elif _preset['id'] == 'haiku':
            _preset['efforts'] = ['', 'low', 'medium']


DEFAULT_WORKSPACES: list[dict[str, str]] = [
    {
        "id": "default",
        "name": "默认远程 AI 空间",
        "path": str(WORKSPACES_ROOT / "default"),
        "description": "日常对话、代码草稿与临时任务目录",
    },
    {
        "id": "projects",
        "name": "项目工作区",
        "path": str(WORKSPACES_ROOT / "projects"),
        "description": "按需创建的项目目录，可配置独立工作区规则",
    },
]


def _normalize_workspace(raw: Any) -> dict[str, Any]:
    """校验单条工作区配置，只保留显式提供的字段，便于逐项覆盖。"""
    if not isinstance(raw, dict):
        raise ValueError("工作区配置必须是 JSON 对象")
    workspace_id = str(raw.get("id") or "").strip()
    if not _WORKSPACE_ID_RE.match(workspace_id):
        raise ValueError(f"工作区 ID 不合法：{workspace_id or '(空)'}")
    path = str(raw.get("path") or "").strip()
    if not path:
        raise ValueError(f"工作区 {workspace_id} 缺少 path")
    item: dict[str, Any] = {"id": workspace_id, "path": path}
    if "name" in raw:
        item["name"] = str(raw.get("name") or "").strip() or workspace_id
    if "description" in raw:
        item["description"] = str(raw.get("description") or "").strip()
    if "rule_lock" in raw:
        item["rule_lock"] = bool(raw.get("rule_lock"))
    return item


def merge_workspaces(db_workspaces: list[Any] | None = None) -> list[dict[str, Any]]:
    """按「内置默认 -> 环境变量 HUB_WORKSPACES_JSON -> 数据库」顺序合并工作区列表。"""
    items: list[dict[str, Any]] = [dict(row) for row in DEFAULT_WORKSPACES]

    def merge_by_id(normalized: dict[str, Any]) -> None:
        index = next((i for i, item in enumerate(items) if item.get("id") == normalized["id"]), None)
        if index is None:
            items.append({"name": normalized["id"], "description": "", **normalized})
        else:
            items[index].update(normalized)

    raw_json = (os.environ.get("HUB_WORKSPACES_JSON") or "").strip()
    if raw_json:
        try:
            env_workspaces = json.loads(raw_json)
        except json.JSONDecodeError as exc:
            raise ValueError("HUB_WORKSPACES_JSON 不是合法的 JSON") from exc
        if not isinstance(env_workspaces, list):
            raise ValueError("HUB_WORKSPACES_JSON 必须是工作区数组")
        for raw in env_workspaces:
            merge_by_id(_normalize_workspace(raw))
    if db_workspaces is not None:
        if not isinstance(db_workspaces, list):
            raise ValueError("数据库工作区配置必须是数组")
        for raw in db_workspaces:
            # 数据库侧兼容历史条目：无 id 时按 path 去重，脏数据单条跳过而不拖垮整组。
            if not isinstance(raw, dict):
                continue
            if str(raw.get("id") or "").strip():
                try:
                    normalized = _normalize_workspace(raw)
                except ValueError:
                    continue
                merge_by_id(normalized)
                continue
            path = str(raw.get("path") or "").strip()
            if not path:
                continue
            index = next(
                (i for i, item in enumerate(items) if str(item.get("path") or "").strip() == path), None)
            if index is None:
                entry = dict(raw)
                entry["path"] = path
                if not str(entry.get("name") or "").strip():
                    entry["name"] = Path(path).name or path
                items.append(entry)
            else:
                for key, value in raw.items():
                    if key == "id":
                        continue
                    if key not in items[index] or items[index][key] in (None, ""):
                        items[index][key] = value
    # 硕士论文工作区默认锁定独立规则；显式 rule_lock=False 仍可覆盖。
    for item in items:
        if item.get("id") == "thesis":
            item["rule_lock"] = bool(item.get("rule_lock", True))
    return items


WORKBUDDY_ENGINES: tuple[str, ...] = ("workbuddy", "workbuddy_intl")
WORKBUDDY_MAX_ACCOUNTS_PER_IP: int = 5
# 自动分流池默认只排除 auto；用户可在设置中为账号显式绑定自定义出口。
WORKBUDDY_POOL_EXCLUDED_EXITS: frozenset[str] = frozenset({"auto"})
WORKBUDDY_SITE_EXIT_ORDER: dict[str, tuple[str, ...]] = {
    "China": ("direct",),
    "International": ("direct",),
}

# 账号固定出口策略：容量按引擎独立计算，仅国内/国际 WorkBuddy 共享底层计数组。
# enabled 只控制存量账号的自动/懒分配；allow_bind 始终允许人工显式绑定，不强制改写历史账号。
_DEFAULT_ACCOUNT_EXIT_POOL_ORDER = ("direct",)
ACCOUNT_EXIT_POLICIES: dict[str, dict[str, Any]] = {
    "workbuddy": {
        "enabled": True, "allow_bind": True, "capacity": WORKBUDDY_MAX_ACCOUNTS_PER_IP,
        "group": "workbuddy", "site_aware": True,
        "pool_order": WORKBUDDY_SITE_EXIT_ORDER, "exclude": ("auto",),
    },
    "workbuddy_intl": {
        "enabled": True, "allow_bind": True, "capacity": WORKBUDDY_MAX_ACCOUNTS_PER_IP,
        "group": "workbuddy", "site_aware": True,
        "pool_order": WORKBUDDY_SITE_EXIT_ORDER, "exclude": ("auto",),
    },
    "codex": {
        "enabled": False, "allow_bind": True, "capacity": 3, "group": "codex",
        "site_aware": False, "pool_order": _DEFAULT_ACCOUNT_EXIT_POOL_ORDER, "exclude": ("auto",),
    },
    "claude": {
        "enabled": False, "allow_bind": True, "capacity": 3, "group": "claude",
        "site_aware": False, "pool_order": _DEFAULT_ACCOUNT_EXIT_POOL_ORDER, "exclude": ("auto",),
    },
    "agy": {
        "enabled": False, "allow_bind": True, "capacity": 3, "group": "agy",
        "site_aware": False, "pool_order": _DEFAULT_ACCOUNT_EXIT_POOL_ORDER, "exclude": ("auto",),
    },
}
for _exit_engine in ("kimi", "droid", "muse", "glm", "pi", "openclaw", "deepseek"):
    ACCOUNT_EXIT_POLICIES[_exit_engine] = {
        "enabled": False, "allow_bind": True, "capacity": 4, "group": _exit_engine,
        "site_aware": False, "pool_order": _DEFAULT_ACCOUNT_EXIT_POOL_ORDER, "exclude": ("auto",),
    }


def get_account_exit_policy(engine: str | None) -> dict[str, Any]:
    """返回引擎独立出口策略；未知引擎保持只读兼容，允许显式绑定但不自动分配。"""
    eid = str(engine or "").strip()
    configured = ACCOUNT_EXIT_POLICIES.get(eid)
    if isinstance(configured, dict):
        return configured
    return {
        "enabled": False, "allow_bind": True, "capacity": 4, "group": eid,
        "site_aware": False, "pool_order": _DEFAULT_ACCOUNT_EXIT_POOL_ORDER, "exclude": ("auto",),
    }



def is_workbuddy_engine(engine: str | None) -> bool:
    """判断引擎 ID 是否属于 WorkBuddy（国内版或国际版）。"""
    return str(engine or "").strip() in WORKBUDDY_ENGINES


def workbuddy_engine_site(engine: str | None) -> str:
    """返回 WorkBuddy 逻辑引擎对应的默认站点标识。"""
    eid = str(engine or "").strip()
    if eid == "workbuddy_intl":
        return "International"
    if eid == "workbuddy":
        return "China"
    return ""


def workbuddy_engine_for_site(site: str | None) -> str:
    """按站点返回对应的 WorkBuddy 逻辑引擎 ID。"""
    return "workbuddy_intl" if str(site or "").strip() == "International" else "workbuddy"


def resolve_effective_exit_id(
    exit_id: str | None,
    engine: str | None,
    custom_default_exit: str | None = None,
    exits: dict[str, dict[str, Any]] | None = None,
) -> str:
    """把「auto/具体出口/工具默认」解析为当前出口表中的具体出口 ID。"""
    table = exits if exits else DEFAULT_EXITS
    direct_exit = get_default_direct_exit_id(table)

    def concrete(candidate: str | None) -> str | None:
        item = (candidate or "").strip()
        if not item or item == "auto":
            return None
        if item == "direct":
            return direct_exit
        spec = table.get(item)
        if isinstance(spec, dict) and spec.get("mode") != "auto":
            return item
        return None

    chosen = concrete(exit_id)
    if chosen:
        return chosen
    eng = (engine or "").strip()
    if eng.startswith("custom_"):
        configured = concrete(custom_default_exit)
        if configured:
            return configured
        return direct_exit
    spec = ENGINE_SPECS.get(eng) or {}
    picked = concrete(str(spec.get("default_exit") or ""))
    return picked or direct_exit


def get_admin_panel_url(db=None) -> str:
    """解析管理工作台地址：数据库 -> 环境变量 -> 空值（隐藏入口）。"""
    value: str | None = None
    if db is not None:
        config = db.get_setting("workbench_customization", None)
        if isinstance(config, dict) and "admin_panel_url" in config:
            value = str(config.get("admin_panel_url") or "").strip()
    if value is None:
        env_value = os.environ.get("HUB_ADMIN_PANEL_URL")
        value = DEFAULT_ADMIN_PANEL_URL if env_value is None else env_value.strip()
    if not value:
        return ""
    parsed = urlsplit(value)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("管理工作台地址仅支持 http(s) URL 或留空")
    return value


def get_node_display_name() -> str:
    """返回当前节点展示名，便于通用化部署时区分机器。"""
    env_name = (os.environ.get("HUB_NODE_NAME") or "").strip()
    return env_name or f"{socket.gethostname()} (local)"


def is_ip_in_networks(ip_text: str, networks: tuple[Any, ...]) -> bool:
    raw = (ip_text or "").strip()
    if not raw:
        return False
    if raw.startswith("[") and raw.endswith("]"):
        raw = raw[1:-1]
    if "%" in raw:
        raw = raw.split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(raw)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    return any(addr in net for net in networks)


def is_admin_node_header_trusted() -> bool:
    """是否显式信任本机反代写入的管理员节点标记（默认关闭）。"""
    return (os.environ.get("HUB_TRUST_ADMIN_NODE_HEADER") or "").strip().lower() in {
        "1", "true", "yes", "on",
    }


def get_admin_node_token() -> str:
    """读取本机管理员节点共享令牌；未配置时返回空字符串。"""
    return (os.environ.get("HUB_ADMIN_NODE_TOKEN") or "").strip()


def _header_value_case_insensitive(headers: Any, name: str) -> str:
    if headers is None:
        return ""
    try:
        items = headers.items()
    except (AttributeError, TypeError):
        try:
            items = iter(headers)
        except TypeError:
            return ""
    try:
        for key, value in items:
            if isinstance(key, bytes):
                key = key.decode("latin1")
            if str(key).lower() == name:
                if isinstance(value, bytes):
                    return value.decode("latin1")
                return str(value or "")
    except (TypeError, ValueError):
        return ""
    return ""


def is_trusted_admin_node_request(peer_ip: str, headers: Any) -> bool:
    """仅允许本机受信反代声明的管理员节点免登，默认 fail-closed。"""
    if not is_ip_in_networks(peer_ip, LOOPBACK_NETWORKS):
        return False
    if (_header_value_case_insensitive(headers, "x-crewdeck-admin-node") != "1"
            and _header_value_case_insensitive(headers, "x-tailai-admin-node") != "1") :
        return False
    expected_token = get_admin_node_token()
    if expected_token:
        supplied_token = (_header_value_case_insensitive(headers, "x-crewdeck-admin-node-token")
                          or _header_value_case_insensitive(headers, "x-tailai-admin-node-token"))
        return hmac.compare_digest(expected_token.encode("utf-8"), supplied_token.encode("utf-8"))
    return is_admin_node_header_trusted()


def get_access_mode() -> str:
    """读取工作台访问模式：private（默认，内网免登+可选密码）或 password（允许公网但强制账号密码登录）。"""
    raw = (os.environ.get("HUB_ACCESS_MODE") or "private").strip().lower()
    if raw in ("password", "public", "login"):
        return "password"
    return "private"


def _parse_cidr_env(env_name: str) -> tuple[Any, ...]:
    raw = (os.environ.get(env_name) or "").strip()
    if not raw:
        return ()
    nets: list[Any] = []
    for item in raw.split(","):
        token = item.strip()
        if not token:
            continue
        try:
            nets.append(ipaddress.ip_network(token, strict=False))
        except ValueError:
            continue
    return tuple(nets)


def get_extra_allowed_networks() -> tuple[Any, ...]:
    """解析 HUB_ALLOWED_CIDRS 中附加放行的局域网段（如 192.168.0.0/16,10.0.0.0/8）。"""
    return _parse_cidr_env("HUB_ALLOWED_CIDRS")


def get_trusted_proxy_networks() -> tuple[Any, ...]:
    """仅当直连来源位于本机回环、Tailnet 或 HUB_TRUST_PROXY_IPS 时才采信转发头。"""
    return LOOPBACK_NETWORKS + TAILNET_NETWORKS + _parse_cidr_env("HUB_TRUST_PROXY_IPS")


def resolve_client_ip(peer_ip: str, x_forwarded_for: str = "", x_real_ip: str = "") -> str:
    """提取用于登录限速与日志的真实客户端 IP，拒绝非受信代理伪造转发头。"""
    peer = (peer_ip or "").strip()
    if is_ip_in_networks(peer, get_trusted_proxy_networks()):
        if x_real_ip and x_real_ip.strip():
            return x_real_ip.strip()
        if x_forwarded_for:
            first = x_forwarded_for.split(",", 1)[0].strip()
            if first:
                return first
    return peer


def is_tailnet_request_allowed(peer_ip: str, x_forwarded_for: str = "", x_real_ip: str = "") -> bool:
    """Enforce strict Tailnet-only access even behind local Caddy or Tailscale Serve."""
    if is_ip_in_networks(peer_ip, TAILNET_NETWORKS):
        if not x_forwarded_for and not x_real_ip:
            return True
    if not (is_ip_in_networks(peer_ip, TAILNET_NETWORKS) or is_ip_in_networks(peer_ip, LOOPBACK_NETWORKS)):
        return False
    forwarded_candidates: list[str] = []
    if x_forwarded_for:
        forwarded_candidates.extend(p.strip() for p in x_forwarded_for.split(",") if p.strip())
    if x_real_ip:
        forwarded_candidates.append(x_real_ip.strip())
    if not forwarded_candidates:
        return True
    return all(
        is_ip_in_networks(ip_item, TAILNET_NETWORKS) or is_ip_in_networks(ip_item, LOOPBACK_NETWORKS)
        for ip_item in forwarded_candidates
    )

for _engine_id, _engine_spec in ENGINE_SPECS.items():
    _engine_command = cli_platform.ENGINE_BINARY_NAMES.get(_engine_id, _engine_id)
    _resolved_binary = cli_platform.resolve_engine_binary(
        _engine_id, home=get_default_cli_home(), extra_dirs=(HOME_DIR / '.local' / 'bin',),
    )
    if _resolved_binary:
        _engine_spec['binary'] = _resolved_binary
    elif is_desktop_local_mode() or cli_platform.is_windows_platform() or cli_platform.is_macos_platform():
        _engine_spec['binary'] = _engine_command
    elif _engine_id == 'droid':
        _engine_spec['binary'] = str(HOME_DIR / '.local' / 'bin' / 'droid')
    else:
        _engine_spec['binary'] = str(Path('/usr/local/bin') / _engine_command)
    if _engine_id == 'droid':
        _engine_spec['login_cmd'] = subprocess.list2cmdline([_engine_spec['binary']]) if cli_platform.is_windows_platform() else shlex.quote(_engine_spec['binary'])

DROID_BINARY = ENGINE_SPECS['droid']['binary']


def is_network_access_allowed(peer_ip: str, x_forwarded_for: str = "", x_real_ip: str = "") -> bool:
    """按访问模式校验来源网络：password 模式放行交由登录鉴权，private 模式仅放行回环/Tailnet/附加局域网段。"""
    if get_access_mode() == "password":
        return True
    extra_nets = get_extra_allowed_networks()
    if not extra_nets:
        return is_tailnet_request_allowed(peer_ip, x_forwarded_for, x_real_ip)
    allowed_nets = TAILNET_NETWORKS + LOOPBACK_NETWORKS + extra_nets
    if not is_ip_in_networks(peer_ip, allowed_nets):
        return False
    forwarded_candidates: list[str] = []
    if x_forwarded_for:
        forwarded_candidates.extend(p.strip() for p in x_forwarded_for.split(",") if p.strip())
    if x_real_ip:
        forwarded_candidates.append(x_real_ip.strip())
    if not forwarded_candidates:
        return True
    return all(is_ip_in_networks(ip_item, allowed_nets) for ip_item in forwarded_candidates)
