"""局域网 / Tailscale 手机扫码接力模块。

设计约束：
- 零自研加密协议：只复用现有 CrewDeck PWA 与既有鉴权 Cookie，本模块仅负责
  一次性高熵配对令牌的签发、校验、消费与吊销；
- 令牌只保存 SHA-256 哈希，明文只在校验前短暂存在于内存参数中；
- 不依赖任何外网 API 生成二维码，``qr_payload`` 即二维码内容（配对 URL）；
- 所有状态读写均由可重入锁保护，保证多线程 / 异步路由并发安全。
"""

from __future__ import annotations

import hashlib
import hmac
import inspect
import ipaddress
import json
import math
import secrets
import socket
import subprocess
import threading
import time
from typing import Any, Callable
from urllib.parse import urlencode, urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse

# 默认端口与配置保持一致，可通过 enable(port=...) 或构造参数覆盖。
DEFAULT_PORT = 18880
DEFAULT_TOKEN_TTL_SEC = 300

# RFC1918 局域网网段与 Tailscale CGNAT 网段。
_LAN_NETWORKS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
)
_TAILSCALE_NETWORK = ipaddress.ip_network("100.64.0.0/10")

# refresh_token 的 host_override 默认哨兵，用于区分“未传”与“显式传 None 清空”。
_UNSET = object()


# ---------------------------------------------------------------------------
# IP 探测与分类（只读、纯本地、异常安全）
# ---------------------------------------------------------------------------


def _parse_ip(ip_str: Any) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    """把输入解析为 ipaddress 对象，非法输入返回 None。"""
    if not isinstance(ip_str, str):
        return None
    text = ip_str.strip()
    if not text:
        return None
    if text.startswith("[") and text.endswith("]"):
        text = text[1:-1]
    # 去掉 IPv6 scope id（例如 fe80::1%eth0）。
    if "%" in text:
        text = text.split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(text)
    except ValueError:
        return None
    # IPv4-mapped IPv6（::ffff:192.168.1.2）统一还原为 IPv4 判断。  # privacy-audit: ignore
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        return addr.ipv4_mapped
    return addr


def _classify_detected_ip(ip_str: Any) -> str | None:
    """把探测到的 IPv4 分类为 'lan' / 'tailscale'，不符合则返回 None。"""
    addr = _parse_ip(ip_str)
    if addr is None or addr.version != 4:
        return None
    # 过滤回环、链路本地（169.254.x）、组播与未指定地址。
    if addr.is_loopback or addr.is_link_local or addr.is_multicast or addr.is_unspecified:
        return None
    if addr in _TAILSCALE_NETWORK:
        return "tailscale"
    if any(addr in net for net in _LAN_NETWORKS):
        return "lan"
    return None


def is_lan_or_tailscale_ip(ip_str: Any) -> bool:
    """判断来源 IP 是否属于回环 / RFC1918 局域网 / Tailscale CGNAT 网段。

    用于放行局域网手机访问，同时显式拒绝公网、链路本地与组播来源。
    """
    addr = _parse_ip(ip_str)
    if addr is None:
        return False
    if addr.version == 6:
        # 仅允许 IPv6 回环；IPv4-mapped 已在上方还原为 IPv4。
        return addr.is_loopback
    if addr.is_loopback:
        return True
    if addr.is_link_local or addr.is_multicast or addr.is_unspecified:
        return False
    if addr in _TAILSCALE_NETWORK:
        return True
    return any(addr in net for net in _LAN_NETWORKS)


def _collect_ips_from_ip_command() -> list[str]:
    """通过只读 ``ip -4 -o addr show`` 命令收集本机 IPv4，带极短超时。"""
    result: list[str] = []
    try:
        proc = subprocess.run(
            ["ip", "-4", "-o", "addr", "show"],
            capture_output=True,
            text=True,
            timeout=0.5,
            check=False,
        )
    except Exception:
        return result
    if proc.returncode != 0:
        return result
    for line in (proc.stdout or "").splitlines():
        parts = line.split()
        if "inet" not in parts:
            continue
        idx = parts.index("inet")
        if idx + 1 >= len(parts):
            continue
        raw = parts[idx + 1].split("/", 1)[0]
        if raw:
            result.append(raw)
    return result


def _collect_ips_from_socket() -> list[str]:
    """通过本地 socket 路由探测与主机名解析收集本机 IPv4。"""
    result: list[str] = []
    # UDP connect 只触发内核路由表查询，不会真正发送数据包。
    targets = (
        ("192.168.1.1", 1),  # privacy-audit: ignore
        ("10.255.255.255", 1),  # privacy-audit: ignore
        ("172.16.0.1", 1),  # privacy-audit: ignore
        ("100.64.0.1", 1),  # privacy-audit: ignore
    )
    for target in targets:
        sock = None
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.settimeout(0.05)
            sock.connect(target)
            ip = sock.getsockname()[0]
            if ip:
                result.append(ip)
        except Exception:
            pass
        finally:
            if sock is not None:
                try:
                    sock.close()
                except Exception:
                    pass
    try:
        hostname = socket.gethostname()
        for ip in socket.gethostbyname_ex(hostname)[2]:
            if ip:
                result.append(ip)
    except Exception:
        pass
    return result


def detect_local_access_ips() -> dict[str, Any]:
    """自动探测本机可用局域网 IPv4 与 Tailscale IPv4。

    返回::

        {
            "lan_ips": [...],        # RFC1918 私有网段 IPv4
            "tailscale_ips": [...],  # 100.64.0.0/10 CGNAT 网段 IPv4
            "preferred_ip": str,     # 推荐给手机扫码使用的地址，无可用地址时为 ""
        }

    探测过程仅使用本地 socket 与只读 ``ip`` 命令，任何异常都会安全降级为空列表。
    """
    candidates: list[str] = []
    for collector in (_collect_ips_from_ip_command, _collect_ips_from_socket):
        try:
            collected = collector()
        except Exception:
            collected = []
        if collected:
            candidates.extend(collected)

    lan_set: set[str] = set()
    tailscale_set: set[str] = set()
    for raw in candidates:
        kind = _classify_detected_ip(raw)
        if kind == "lan":
            addr = _parse_ip(raw)
            if addr is not None:
                lan_set.add(str(addr))
        elif kind == "tailscale":
            addr = _parse_ip(raw)
            if addr is not None:
                tailscale_set.add(str(addr))

    def _sort_key(ip: str) -> tuple[int, int]:
        # 优先常见的 192.168.x，其次 10.x，最后 172.16-31.x，保证 preferred_ip 稳定。
        if ip.startswith("192.168."):
            priority = 0
        elif ip.startswith("10."):
            priority = 1
        else:
            priority = 2
        return priority, int(ipaddress.IPv4Address(ip))

    lan_ips = sorted(lan_set, key=_sort_key)
    tailscale_ips = sorted(tailscale_set, key=_sort_key)
    preferred_ip = lan_ips[0] if lan_ips else (tailscale_ips[0] if tailscale_ips else "")
    return {
        "lan_ips": lan_ips,
        "tailscale_ips": tailscale_ips,
        "preferred_ip": preferred_ip,
    }


# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------


def _sha256_hex(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _mask_token(raw: str) -> str:
    """脱敏展示令牌：保留前 4 位与后 4 位，中间固定掩码。"""
    if len(raw) <= 8:
        return "*" * len(raw)
    return f"{raw[:4]}****{raw[-4:]}"


def _validate_port(port: Any) -> int:
    if isinstance(port, bool) or not isinstance(port, int):
        raise ValueError("端口必须是 1-65535 的整数")
    if not 1 <= port <= 65535:
        raise ValueError("端口必须在 1-65535 之间")
    return port


def _validate_ttl(ttl_sec: Any) -> int | float:
    if isinstance(ttl_sec, bool) or not isinstance(ttl_sec, (int, float)):
        raise ValueError("ttl_sec 必须是正数")
    if not math.isfinite(float(ttl_sec)) or ttl_sec <= 0:
        raise ValueError("ttl_sec 必须是正数")
    return ttl_sec


def _normalize_host_override(host_override: Any) -> str | None:
    if host_override is None:
        return None
    if not isinstance(host_override, str):
        raise ValueError("host_override 必须是字符串")
    text = host_override.strip()
    if not text:
        return None
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in text):
        raise ValueError("host_override 不能包含空白或控制字符")
    return text


def _build_pairing_url(host: str, port: int, token: str) -> str:
    """构造零外网依赖的配对 URL；支持 host_override 为纯主机或完整 URL。"""
    scheme = "http"
    raw = str(host or "").strip()
    if "://" in raw:
        parsed = urlsplit(raw)
        scheme = parsed.scheme or "http"
        hostname = parsed.hostname or ""
        if parsed.port:
            port = parsed.port
        raw = hostname
    else:
        # 兼容 "192.168.1.10:18880" 这种带端口的写法（IPv6 方括号除外）。  # privacy-audit: ignore
        if not raw.startswith("[") and raw.count(":") == 1:
            maybe_host, maybe_port = raw.rsplit(":", 1)
            if maybe_port.isdigit():
                candidate_port = int(maybe_port)
                if 1 <= candidate_port <= 65535:
                    raw = maybe_host
                    port = candidate_port
    if not raw:
        raw = "127.0.0.1"
    if ":" in raw and not raw.startswith("["):
        raw = f"[{raw}]"
    query = urlencode({"token": token})
    return f"{scheme}://{raw}:{port}/api/lan-pairing/pair?{query}"


# ---------------------------------------------------------------------------
# 配对管理器
# ---------------------------------------------------------------------------


class LanPairingManager:
    """管理局域网 / Tailscale 手机扫码配对状态。

    状态字段（均为公开属性，便于状态检查与后续路由接入）：
    - ``enabled``: 是否允许局域网 / Tailscale 手机访问，默认 False；
    - ``port``: 当前配对 URL 使用的服务端口；
    - ``token_ttl_sec``: 一次性配对令牌默认有效期（秒）；
    - ``tokens``: 哈希 -> 元数据映射，绝不保存明文令牌；
    - ``active_paired_sessions``: 已配对临时会话令牌的 SHA-256 哈希集合。
    """

    def __init__(self, port: int = DEFAULT_PORT, *, token_ttl_sec: int | float = DEFAULT_TOKEN_TTL_SEC) -> None:
        self._lock = threading.RLock()
        self.enabled: bool = False
        self.port: int = _validate_port(port)
        self.token_ttl_sec: int | float = _validate_ttl(token_ttl_sec)
        # token_hash -> {token_hash, created_at, expires_at, consumed, preview}
        self.tokens: dict[str, dict[str, Any]] = {}
        # 仅保存已签发临时会话令牌的 SHA-256 哈希。
        self.active_paired_sessions: set[str] = set()
        self._host_override: str | None = None

    # -- 内部方法（调用方需已持锁） --

    def _prune_consumed_locked(self, now: float) -> None:
        """清理过期且已消费的旧令牌记录，避免字典无限增长。"""
        stale = [
            key for key, record in self.tokens.items()
            if bool(record.get("consumed")) and float(record.get("expires_at", 0.0)) < now - 3600.0
        ]
        for key in stale:
            self.tokens.pop(key, None)

    def _issue_token_locked(
        self,
        *,
        ttl_sec: int | float,
        host_override: str | None,
        now: float,
    ) -> dict[str, Any]:
        # 作废所有尚未消费的旧令牌，防止旧二维码继续可用。
        for record in self.tokens.values():
            if not bool(record.get("consumed")):
                record["consumed"] = True
                record["revoked"] = True
        self._prune_consumed_locked(now)

        raw_token = secrets.token_urlsafe(32)
        token_hash = _sha256_hex(raw_token)
        expires_at = now + float(ttl_sec)
        preview = _mask_token(raw_token)
        self.tokens[token_hash] = {
            "token_hash": token_hash,
            "created_at": now,
            "expires_at": expires_at,
            "consumed": False,
            "preview": preview,
        }

        ips = detect_local_access_ips()
        host = host_override or ips.get("preferred_ip") or "127.0.0.1"
        pairing_url = _build_pairing_url(host, self.port, raw_token)
        return {
            "enabled": True,
            "pairing_url": pairing_url,
            "qr_payload": pairing_url,
            "expires_at": expires_at,
            "ips": ips,
            "token_preview": preview,
        }

    # -- 公开接口 --

    def enable(
        self,
        port: int,
        *,
        ttl_sec: int | float = DEFAULT_TOKEN_TTL_SEC,
        host_override: str | None = None,
    ) -> dict[str, Any]:
        """开启局域网 / Tailscale 访问并签发一个新的高熵一次性配对令牌。"""
        valid_port = _validate_port(port)
        valid_ttl = _validate_ttl(ttl_sec)
        normalized_host = _normalize_host_override(host_override)
        now = time.time()
        with self._lock:
            self.port = valid_port
            self.token_ttl_sec = valid_ttl
            self._host_override = normalized_host
            self.enabled = True
            return self._issue_token_locked(ttl_sec=valid_ttl, host_override=normalized_host, now=now)

    def refresh_token(
        self,
        *,
        ttl_sec: int | float | None = None,
        host_override: Any = _UNSET,
    ) -> dict[str, Any]:
        """重发新的 一次性配对令牌，并作废所有尚未消费的旧令牌。"""
        with self._lock:
            if not self.enabled:
                raise ValueError("局域网配对未开启，无法刷新配对令牌")
            valid_ttl = self.token_ttl_sec if ttl_sec is None else _validate_ttl(ttl_sec)
            if host_override is _UNSET:
                normalized_host = self._host_override
            else:
                normalized_host = _normalize_host_override(host_override)
                self._host_override = normalized_host
            self.token_ttl_sec = valid_ttl
            return self._issue_token_locked(
                ttl_sec=valid_ttl,
                host_override=normalized_host,
                now=time.time(),
            )

    def verify_and_consume_pairing_token(
        self,
        raw_token: str,
        *,
        now: float | None = None,
    ) -> tuple[bool, str, str]:
        """校验并一次性消费配对令牌。

        返回值固定为 ``(ok, session_token, reason)``：
        - 成功：``(True, 临时会话令牌明文, "")``，令牌立即标记为已消费；
        - 失败：``(False, "", 失败原因)``，原因可能为
          ``disabled`` / ``invalid`` / ``consumed`` / ``expired``。
        """
        if not isinstance(raw_token, str) or not raw_token.strip():
            return False, "", "invalid"
        raw = raw_token.strip()
        current = time.time() if now is None else float(now)
        digest = _sha256_hex(raw)

        with self._lock:
            if not self.enabled:
                return False, "", "disabled"
            matched_record: dict[str, Any] | None = None
            # 遍历全部记录并使用恒定时间比对，避免通过响应时间推断令牌哈希。
            for record in self.tokens.values():
                stored_hash = str(record.get("token_hash") or "")
                if hmac.compare_digest(stored_hash, digest):
                    matched_record = record
                    break
            if matched_record is None:
                return False, "", "invalid"
            if bool(matched_record.get("consumed")):
                return False, "", "consumed"
            if current >= float(matched_record.get("expires_at", 0.0)):
                return False, "", "expired"

            # 严格一次性：校验成功后立即标记已消费，防止并发重放。
            matched_record["consumed"] = True
            matched_record["consumed_at"] = current

            session_token = secrets.token_urlsafe(32)
            self.active_paired_sessions.add(_sha256_hex(session_token))
            return True, session_token, ""

    def is_paired_session_valid(self, session_token: str) -> bool:
        """仅当开关开启且临时会话凭证未被吊销时返回 True。"""
        if not isinstance(session_token, str) or not session_token.strip():
            return False
        digest = _sha256_hex(session_token.strip())
        with self._lock:
            if not self.enabled:
                return False
            # 恒定时间遍历比对已配对会话哈希。
            for stored_hash in self.active_paired_sessions:
                if hmac.compare_digest(stored_hash, digest):
                    return True
            return False

    def disable_and_revoke_all(self) -> dict[str, Any]:
        """关闭局域网访问，并立即吊销全部未消费配对令牌与已配对临时会话。"""
        with self._lock:
            self.enabled = False
            pending_count = sum(
                1 for record in self.tokens.values() if not bool(record.get("consumed"))
            )
            session_count = len(self.active_paired_sessions)
            self.tokens.clear()
            self.active_paired_sessions.clear()
            self._host_override = None
            return {
                "ok": True,
                "enabled": False,
                "revoked_tokens": pending_count,
                "revoked_sessions": session_count,
                "revoked_total": pending_count + session_count,
            }

    @staticmethod
    def is_lan_or_tailscale_ip(ip_str: Any) -> bool:
        """实例方法形式也可调用：判断 IP 是否属于回环 / 局域网 / Tailscale。"""
        return is_lan_or_tailscale_ip(ip_str)

    def status(self) -> dict[str, Any]:
        """返回当前开关状态、活跃会话数、IP 列表与未过期令牌元数据。

        绝不返回明文令牌或已消费令牌内容。
        """
        now = time.time()
        with self._lock:
            enabled = self.enabled
            port = self.port
            ttl = self.token_ttl_sec
            session_count = len(self.active_paired_sessions)
            pending_records = [
                record for record in self.tokens.values()
                if not bool(record.get("consumed"))
                and float(record.get("expires_at", 0.0)) > now
            ]
            pending_token: dict[str, Any] | None = None
            if pending_records:
                # 正常情况下同时只存在一个未消费令牌，取过期时间最晚者。
                latest = max(pending_records, key=lambda item: float(item.get("expires_at", 0.0)))
                pending_token = {
                    "active": True,
                    "expires_at": float(latest.get("expires_at", 0.0)),
                    "token_preview": str(latest.get("preview") or ""),
                }
        ips = detect_local_access_ips()
        return {
            "enabled": enabled,
            "port": port,
            "token_ttl_sec": ttl,
            "active_paired_sessions": session_count,
            "paired_sessions": session_count,
            "pending_tokens": 1 if pending_token else 0,
            "pending_token": pending_token,
            "ips": ips,
            "lan_ips": ips.get("lan_ips", []),
            "tailscale_ips": ips.get("tailscale_ips", []),
            "preferred_ip": ips.get("preferred_ip", ""),
        }


# ---------------------------------------------------------------------------
# FastAPI 路由注册
# ---------------------------------------------------------------------------


def _positional_info(fn: Callable[..., Any]) -> tuple[list[inspect.Parameter], bool] | None:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return None
    params = list(sig.parameters.values())
    positional = [
        param for param in params
        if param.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
    ]
    has_varargs = any(param.kind == inspect.Parameter.VAR_POSITIONAL for param in params)
    return positional, has_varargs


async def _call_bool(fn: Callable[..., Any] | None, request: Request) -> bool:
    """调用布尔判定回调，兼容无参或接收 request 两种签名以及 async 回调。"""
    if not callable(fn):
        return False
    info = _positional_info(fn)
    if info is None:
        result = fn(request)
    else:
        positional, has_varargs = info
        if has_varargs or positional:
            result = fn(request)
        else:
            result = fn()
    if inspect.isawaitable(result):
        result = await result
    return bool(result)


async def _issue_cookie(
    fn: Callable[..., Any] | None,
    request: Request,
    response: RedirectResponse,
    session_token: str,
) -> None:
    """调用调用方提供的 Cookie 签发回调。

    标准签名：``fn(request, response, session_token)``；同时兼容
    ``fn(response, session_token)``、``fn(request, session_token)``、
    ``fn(session_token)`` 以及 async 回调。
    """
    if not callable(fn):
        # 未提供回调时退化为设置专用配对 Cookie，仍然不引入自研加密协议。
        response.set_cookie(
            "crewdeck_lan_pairing",
            session_token,
            max_age=30 * 86400,
            httponly=True,
            samesite="lax",
            secure=request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https",
        )
        return
    info = _positional_info(fn)
    if info is None:
        result = fn(request, response, session_token)
    else:
        positional, has_varargs = info
        count = len(positional)
        if has_varargs or count >= 3:
            result = fn(request, response, session_token)
        elif count == 2:
            first_name = positional[0].name.lower()
            if "req" in first_name:
                result = fn(request, session_token)
            else:
                result = fn(response, session_token)
        elif count == 1:
            result = fn(session_token)
        else:
            result = fn()
    if inspect.isawaitable(result):
        await result


async def _optional_json_body(request: Request) -> dict[str, Any]:
    raw = await request.body()
    if not raw or not raw.strip():
        return {}
    try:
        value = json.loads(raw)
    except Exception as exc:
        raise HTTPException(status_code=400, detail="请求体必须是有效 JSON") from exc
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
    return value


def register_lan_pairing_routes(
    app: FastAPI,
    manager: LanPairingManager,
    *,
    require_local_fn: Callable[..., Any],
    issue_session_cookie_fn: Callable[..., Any],
    is_authorized_fn: Callable[..., Any],
) -> None:
    """注册局域网 / Tailscale 手机扫码接力路由。

    回调约定：
    - ``require_local_fn()`` / ``require_local_fn(request)`` -> bool：当前是否为 local 模式；
    - ``is_authorized_fn(request)`` / ``is_authorized_fn()`` -> bool：当前调用方是否已授权；
    - ``issue_session_cookie_fn(request, response, session_token)``：把受控临时会话
      写入既有认证 Cookie（也兼容更少参数的写法）。
    """

    @app.get("/api/lan-pairing/status")
    async def lan_pairing_status(request: Request):
        authorized = await _call_bool(is_authorized_fn, request)
        local_mode = await _call_bool(require_local_fn, request)
        client_host = request.client.host if request.client else ""
        loopback = is_lan_or_tailscale_ip(client_host) and (
            client_host in ("127.0.0.1", "::1") or client_host.startswith("127.")
        )
        # 需本机（local 模式回环直连）或已授权。
        if not authorized and not (local_mode and loopback):
            return JSONResponse({"ok": False, "error": "需要本机访问或已授权"}, status_code=403)
        payload = manager.status()
        payload["ok"] = True
        return payload

    @app.post("/api/lan-pairing/enable")
    async def lan_pairing_enable(request: Request):
        if not await _call_bool(require_local_fn, request):
            return JSONResponse(
                {"ok": False, "error": "仅 local 模式允许开启局域网 / Tailscale 手机访问"},
                status_code=403,
            )
        if not await _call_bool(is_authorized_fn, request):
            return JSONResponse({"ok": False, "error": "需要本机已授权"}, status_code=403)
        body = await _optional_json_body(request)
        port = body.get("port", manager.port)
        ttl_sec = body.get("ttl_sec", manager.token_ttl_sec)
        host_override = body.get("host_override")
        try:
            result = manager.enable(port, ttl_sec=ttl_sec, host_override=host_override)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        result = dict(result)
        result["ok"] = True
        return result

    @app.post("/api/lan-pairing/refresh")
    async def lan_pairing_refresh(request: Request):
        if not await _call_bool(require_local_fn, request):
            return JSONResponse(
                {"ok": False, "error": "仅 local 模式允许刷新局域网配对令牌"},
                status_code=403,
            )
        if not await _call_bool(is_authorized_fn, request):
            return JSONResponse({"ok": False, "error": "需要本机已授权"}, status_code=403)
        body = await _optional_json_body(request)
        ttl_sec = body.get("ttl_sec")
        host_override = body.get("host_override") if "host_override" in body else _UNSET
        try:
            result = manager.refresh_token(ttl_sec=ttl_sec, host_override=host_override)
        except ValueError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        result = dict(result)
        result["ok"] = True
        return result

    @app.post("/api/lan-pairing/disable")
    async def lan_pairing_disable(request: Request):
        if not await _call_bool(is_authorized_fn, request):
            return JSONResponse({"ok": False, "error": "需要已授权"}, status_code=403)
        result = manager.disable_and_revoke_all()
        result = dict(result)
        result["ok"] = True
        return result

    @app.get("/api/lan-pairing/pair")
    async def lan_pairing_pair(request: Request):
        client_host = request.client.host if request.client else ""
        if not manager.is_lan_or_tailscale_ip(client_host):
            return JSONResponse(
                {"ok": False, "error": "仅允许局域网或 Tailscale 来源设备扫码配对"},
                status_code=403,
            )
        raw_token = request.query_params.get("token", "")
        ok, session_token, reason = manager.verify_and_consume_pairing_token(raw_token)
        if not ok:
            messages = {
                "disabled": "局域网 / Tailscale 访问当前已关闭",
                "invalid": "配对令牌无效",
                "consumed": "配对令牌已被使用，请重新生成二维码",
                "expired": "配对令牌已过期，请重新生成二维码",
            }
            status_code = 403 if reason == "disabled" else 401
            return JSONResponse(
                {
                    "ok": False,
                    "error": messages.get(reason, "配对失败"),
                    "reason": reason,
                },
                status_code=status_code,
            )

        response = RedirectResponse(url="/", status_code=302)
        await _issue_cookie(issue_session_cookie_fn, request, response, session_token)
        return response
