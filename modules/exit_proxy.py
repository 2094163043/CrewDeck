from __future__ import annotations
from .swr import Snapshot

import asyncio
import base64
import ipaddress
import socket
import struct
import time
from typing import Any
from urllib.parse import urlsplit

import httpx

from .config import (
    DEFAULT_EXITS,
    EXIT_PROXY_HOST,
    EXIT_PROXY_PORT,
    EXIT_PROXY_SECRET,
    get_default_direct_exit_id,
)


class ExitTunnelError(RuntimeError):
    """Raised when an upstream SOCKS5 exit tunnel is unreachable (Fail-Closed)."""


class _TransientTunnelHandshakeError(ExitTunnelError):
    """Raised when local SOCKS5 port refuses or drops before target connect (safe to retry once)."""


# 美区 DNS 对 codebuddy.ai 常下发黑洞地址 0.0.0.1，导致经美区 SOCKS5 远端解析超时 502；
# 命中以下后缀时先在本机（新加坡）动态解析有效公网 IPv4，再以 IPv4 经目标出口建连（不改变出口 IP）。
_LOCAL_RESOLVE_SOCKS5_SUFFIXES: tuple[str, ...] = ("codebuddy.ai", "workbuddy.ai")
_LOCAL_RESOLVE_FALLBACK_HOST: str = "www.workbuddy.ai"
_LOCAL_DNS_TTL_SEC: float = 60.0
_LOCAL_DNS_STALE_SEC: float = 600.0
_LOCAL_DNS_CACHE: dict[str, tuple[str, float]] = {}


def _should_local_resolve_for_socks5(host: str) -> bool:
    """判断域名是否需要在本机预解析有效公网 IPv4 再交由 SOCKS5 隧道建连。"""
    clean = str(host or "").strip().strip("[]").rstrip(".").lower()
    if not clean:
        return False
    try:
        ipaddress.ip_address(clean)
        return False
    except ValueError:
        pass
    return any(clean == suffix or clean.endswith(f".{suffix}") for suffix in _LOCAL_RESOLVE_SOCKS5_SUFFIXES)


async def _resolve_public_ipv4(host: str, port: int, timeout: float = 3.0) -> str | None:
    """使用本机异步 DNS 解析并筛选有效公网 IPv4，自动剔除 0.0.0.1 等黑洞或私网地址。"""
    loop = asyncio.get_running_loop()
    try:
        infos = await asyncio.wait_for(
            loop.getaddrinfo(host, int(port), family=socket.AF_INET, type=socket.SOCK_STREAM),
            timeout=timeout,
        )
    except Exception:
        return None
    for info in infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        candidate = str(sockaddr[0]).strip()
        try:
            ip_obj = ipaddress.IPv4Address(candidate)
        except ValueError:
            continue
        if ip_obj.is_global:
            return candidate
    return None


async def _resolve_socks5_target_host(target_host: str, target_port: int) -> str:
    """对易受美区 DNS 黑洞影响的域名执行本机代解析，拿不到有效公网 IP 时安全回退原域名。"""
    if not _should_local_resolve_for_socks5(target_host):
        return target_host
    key = str(target_host or "").strip().strip("[]").rstrip(".").lower()
    now = time.monotonic()
    cached = _LOCAL_DNS_CACHE.get(key)
    if cached and (now - cached[1]) < _LOCAL_DNS_TTL_SEC:
        return cached[0]

    resolved = await _resolve_public_ipv4(key, target_port)
    if not resolved and (key == "codebuddy.ai" or key.endswith(".codebuddy.ai")):
        # 极端情况下本机 DNS 也短暂返回 0.0.0.1 时，回退查询同 EdgeOne 栈的 www.workbuddy.ai
        resolved = await _resolve_public_ipv4(_LOCAL_RESOLVE_FALLBACK_HOST, target_port)
    if resolved:
        _LOCAL_DNS_CACHE[key] = (resolved, now)
        return resolved
    if cached and (now - cached[1]) < _LOCAL_DNS_STALE_SEC:
        return cached[0]
    return target_host


async def _open_socks5_stream_once(
    socks_host: str,
    socks_port: int,
    target_host: str,
    target_port: int,
    timeout: float = 10.0,
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    handshake_timeout = min(float(timeout), 4.5)
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(socks_host, socks_port),
            timeout=handshake_timeout,
        )
    except Exception as exc:
        detail = str(exc).strip() or type(exc).__name__
        raise _TransientTunnelHandshakeError(
            f"无法连接本地代理隧道 {socks_host}:{socks_port}: {detail}"
        ) from exc

    greeting_done = False
    try:
        writer.write(b"\x05\x01\x00")
        await asyncio.wait_for(writer.drain(), timeout=handshake_timeout)
        greeting = await asyncio.wait_for(reader.readexactly(2), timeout=handshake_timeout)
        if greeting != b"\x05\x00":
            raise _TransientTunnelHandshakeError(f"SOCKS5 握手异常: {greeting!r}")
        greeting_done = True

        host_clean = target_host.strip("[]")
        addr_payload: bytes
        try:
            ip_obj = ipaddress.ip_address(host_clean)
            if isinstance(ip_obj, ipaddress.IPv4Address):
                addr_payload = b"\x01" + ip_obj.packed
            else:
                addr_payload = b"\x04" + ip_obj.packed
        except ValueError:
            encoded_domain = host_clean.encode("idna")
            if len(encoded_domain) > 255:
                raise ExitTunnelError("目标域名过长")
            addr_payload = b"\x03" + bytes([len(encoded_domain)]) + encoded_domain

        req = b"\x05\x01\x00" + addr_payload + struct.pack("!H", int(target_port))
        writer.write(req)
        await asyncio.wait_for(writer.drain(), timeout=timeout)

        head = await asyncio.wait_for(reader.readexactly(4), timeout=timeout)
        ver, rep, _rsv, atyp = head[0], head[1], head[2], head[3]
        if ver != 5 or rep != 0:
            raise ExitTunnelError(f"SOCKS5 远端连接失败 (code={rep}) -> {target_host}:{target_port}")

        if atyp == 1:
            await asyncio.wait_for(reader.readexactly(4 + 2), timeout=timeout)
        elif atyp == 3:
            dlen = (await asyncio.wait_for(reader.readexactly(1), timeout=timeout))[0]
            await asyncio.wait_for(reader.readexactly(dlen + 2), timeout=timeout)
        elif atyp == 4:
            await asyncio.wait_for(reader.readexactly(16 + 2), timeout=timeout)
        else:
            raise ExitTunnelError(f"未知 SOCKS5 地址类型: {atyp}")

        return reader, writer
    except Exception as exc:
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass
        if isinstance(exc, ExitTunnelError):
            raise
        detail = str(exc).strip() or type(exc).__name__
        if not greeting_done:
            raise _TransientTunnelHandshakeError(f"SOCKS5 隧道握手中断: {detail}") from exc
        raise ExitTunnelError(f"SOCKS5 隧道建立失败: {detail}") from exc


async def open_socks5_stream(
    socks_host: str,
    socks_port: int,
    target_host: str,
    target_port: int,
    timeout: float = 10.0,
    retries: int = 1,
    retry_delay: float = 0.4,
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    last_err: Exception | None = None
    total_attempts = max(1, int(retries) + 1)
    for attempt in range(total_attempts):
        try:
            return await _open_socks5_stream_once(
                socks_host,
                socks_port,
                target_host,
                target_port,
                timeout=timeout,
            )
        except _TransientTunnelHandshakeError as exc:
            last_err = exc
            if attempt + 1 < total_attempts:
                await asyncio.sleep(retry_delay)
                continue
            raise ExitTunnelError(str(exc)) from exc
    assert last_err is not None
    raise ExitTunnelError(str(last_err))


async def _close_writer(writer: asyncio.StreamWriter) -> None:
    writer.close()
    try:
        await writer.wait_closed()
    except Exception:
        pass


def _upstream_endpoint(spec: dict[str, Any], exit_id: str) -> tuple[str, int]:
    """读取并校验上游代理地址，缺失时按 fail-closed 直接拒绝。"""
    host = str(spec.get("upstream_host") or "").strip()
    try:
        port = int(spec.get("upstream_port") or 0)
    except (TypeError, ValueError):
        port = 0
    if not host or not 1 <= port <= 65535:
        raise ExitTunnelError(f"出口 {exit_id} 的上游地址未配置完整")
    return host, port


async def _open_http_proxy_stream_once(
    proxy_host: str,
    proxy_port: int,
    target_host: str,
    target_port: int,
    timeout: float = 12.0,
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    """通过上游 HTTP 代理的 CONNECT 隧道建立到目标的裸流（fail-closed）。"""
    handshake_timeout = min(float(timeout), 6.0)
    if not proxy_host or not 1 <= int(proxy_port) <= 65535:
        raise ExitTunnelError("HTTP 上游代理地址或端口未配置")
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(proxy_host, int(proxy_port)),
            timeout=handshake_timeout,
        )
    except Exception as exc:
        detail = str(exc).strip() or type(exc).__name__
        raise ExitTunnelError(f"无法连接 HTTP 上游代理 {proxy_host}:{proxy_port}: {detail}") from exc

    host_clean = target_host.strip("[]")
    authority = f"[{host_clean}]:{target_port}" if ":" in host_clean else f"{host_clean}:{target_port}"
    request = (
        f"CONNECT {authority} HTTP/1.1\r\n"
        f"Host: {authority}\r\n"
        "Proxy-Connection: keep-alive\r\n\r\n"
    ).encode("latin-1")
    try:
        writer.write(request)
        await asyncio.wait_for(writer.drain(), timeout=handshake_timeout)
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=timeout)
    except Exception as exc:
        await _close_writer(writer)
        detail = str(exc).strip() or type(exc).__name__
        raise ExitTunnelError(f"HTTP 上游代理握手失败: {detail}") from exc

    status_line = head.split(b"\r\n", 1)[0].decode("latin-1", errors="replace").strip()
    parts = status_line.split(" ", 2)
    if len(parts) < 2 or not parts[0].upper().startswith("HTTP/") or parts[1] != "200":
        await _close_writer(writer)
        raise ExitTunnelError(f"HTTP 上游代理拒绝 CONNECT（{status_line[:100]}）-> {authority}")
    return reader, writer


class LocalExitProxyRouter:
    """Local HTTP/CONNECT proxy on 127.0.0.1 routing per-CLI/per-session traffic to chosen AI exits."""

    def __init__(
        self,
        host: str = EXIT_PROXY_HOST,
        port: int = EXIT_PROXY_PORT,
        secret: str = EXIT_PROXY_SECRET,
        exits: dict[str, dict[str, Any]] | None = None,
    ) -> None:
        self.host = host
        self.port = port
        self.secret = secret
        self.exits: dict[str, dict[str, Any]] = {
            k: dict(v) for k, v in (exits or DEFAULT_EXITS).items()
        }
        self.pty_exit_id: str = get_default_direct_exit_id(self.exits)
        self._server: asyncio.AbstractServer | None = None
        self._stats: dict[str, dict[str, int]] = {
            k: {"tx_bytes": 0, "rx_bytes": 0, "total_conns": 0, "active_conns": 0, "blocked_conns": 0}
            for k in self.exits
        }
        self._probe_cache: dict[str, dict[str, Any]] = {}
        self.snapshot = Snapshot('exits', 45)
        self._renewals = {}

    def _direct_exit_id(self) -> str:
        """按当前出口表动态识别默认直连出口（兼容 oracle_sg）。"""
        return get_default_direct_exit_id(self.exits)

    def reload_exits(self, exits: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
        """热更新出口表：保留既有统计、补齐新出口并失效快照缓存，无需重启。"""
        fresh = {str(key): dict(spec) for key, spec in (exits or {}).items()}
        if not fresh:
            raise ValueError("出口表不能为空")
        for exit_id in fresh:
            self._stats.setdefault(
                exit_id,
                {"tx_bytes": 0, "rx_bytes": 0, "total_conns": 0, "active_conns": 0, "blocked_conns": 0},
            )
        # 仅清理已下线出口的统计与探测缓存，在线出口的累计流量继续保留。
        for exit_id in [key for key in self._stats if key not in fresh]:
            self._stats.pop(exit_id, None)
            self._probe_cache.pop(exit_id, None)
        self.exits = fresh
        pty_id = self.pty_exit_id
        if pty_id not in self.exits or self.exits[pty_id].get("mode") == "auto":
            self.pty_exit_id = self._direct_exit_id()
        self.snapshot.value = None
        self.snapshot.invalidate()
        return self.exits

    async def start(self) -> None:
        if self._server is not None:
            return
        self._server = await asyncio.start_server(
            self._handle_client,
            host=self.host,
            port=self.port,
            backlog=256,
        )
        sockets = self._server.sockets or []
        if sockets:
            self.port = int(sockets[0].getsockname()[1])

    async def stop(self) -> None:
        if self._server is None:
            return
        self._server.close()
        await self._server.wait_closed()
        self._server = None

    def proxy_url_for(self, exit_id: str) -> str:
        user = f"route_{exit_id}"
        return f"http://{user}:{self.secret}@{self.host}:{self.port}"

    def pty_proxy_url(self) -> str:
        return f"http://pty_active:{self.secret}@{self.host}:{self.port}"

    def build_cli_env(self, base_env: dict[str, str], exit_id: str, pty_mode: bool = False) -> dict[str, str]:
        env = dict(base_env)
        proxy_url = self.pty_proxy_url() if pty_mode else self.proxy_url_for(exit_id)
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            env[key] = proxy_url
        no_proxy = "localhost,127.0.0.1,::1,100.64.0.0/10,.ts.net"
        env["NO_PROXY"] = no_proxy
        env["no_proxy"] = no_proxy
        return env

    def _resolve_route_from_auth(self, headers: dict[str, str]) -> str | None:
        auth_val = headers.get("proxy-authorization", "")
        if not auth_val.lower().startswith("basic "):
            return None
        try:
            raw = base64.b64decode(auth_val[6:].strip()).decode("utf-8", errors="replace")
        except Exception:
            return None
        if ":" not in raw:
            return None
        user, pw = raw.split(":", 1)
        if pw != self.secret:
            return None
        if user == "pty_active":
            return self.pty_exit_id if self.pty_exit_id in self.exits else self._direct_exit_id()
        if user.startswith("route_"):
            candidate = user[6:]
            if candidate in self.exits and candidate != "auto":
                return candidate
        return None

    async def _open_exit_connection(
        self, exit_id: str, target_host: str, target_port: int
    ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        spec = self.exits.get(exit_id)
        if not spec or spec.get("mode") == "auto":
            raise ExitTunnelError(f"未定义的具体出口: {exit_id}")
        mode = spec.get("mode")
        if mode == "direct":
            try:
                return await asyncio.wait_for(
                    asyncio.open_connection(target_host, target_port),
                    timeout=12.0,
                )
            except Exception as exc:
                raise ExitTunnelError(f"直连目标失败 {target_host}:{target_port}: {exc}") from exc
        if mode == "socks5":
            upstream_host, upstream_port = _upstream_endpoint(spec, exit_id)
            socks_target = await _resolve_socks5_target_host(target_host, target_port)
            return await open_socks5_stream(
                upstream_host,
                upstream_port,
                socks_target,
                target_port,
                timeout=12.0,
            )
        if mode == "http":
            upstream_host, upstream_port = _upstream_endpoint(spec, exit_id)
            return await _open_http_proxy_stream_once(
                upstream_host,
                upstream_port,
                target_host,
                target_port,
                timeout=12.0,
            )
        raise ExitTunnelError(f"不支持的出口模式: {mode}")

    async def _handle_client(
        self, client_reader: asyncio.StreamReader, client_writer: asyncio.StreamWriter
    ) -> None:
        cur_task = asyncio.current_task()
        active_set = getattr(self, "_client_tasks", None)
        if active_set is None:
            active_set = set()
            self._client_tasks = active_set
        if cur_task is not None:
            active_set.add(cur_task)
        closing_from_gc = False
        try:
            first_line_bytes = await asyncio.wait_for(client_reader.readline(), timeout=15.0)
            if not first_line_bytes:
                return
            first_line = first_line_bytes.decode("latin-1", errors="replace").strip()
            parts = first_line.split(" ")
            if len(parts) < 3:
                return
            method, target, http_ver = parts[0].upper(), parts[1], parts[2]

            headers: dict[str, str] = {}
            header_lines: list[bytes] = []
            while True:
                line = await asyncio.wait_for(client_reader.readline(), timeout=10.0)
                if line in (b"\r\n", b"\n", b""):
                    break
                header_lines.append(line)
                decoded = line.decode("latin-1", errors="replace")
                if ":" in decoded:
                    k, v = decoded.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            exit_id = self._resolve_route_from_auth(headers)
            if not exit_id:
                client_writer.write(
                    b"HTTP/1.1 407 Proxy Authentication Required\r\n"
                    b"Proxy-Authenticate: Basic realm=\"CrewDeckHub\"\r\n"
                    b"Connection: close\r\n\r\n"
                )
                await client_writer.drain()
                return

            stats = self._stats.setdefault(
                exit_id,
                {"tx_bytes": 0, "rx_bytes": 0, "total_conns": 0, "active_conns": 0, "blocked_conns": 0},
            )

            if method == "CONNECT":
                if ":" in target and not target.endswith("]"):
                    host_part, port_str = target.rsplit(":", 1)
                    target_port = int(port_str)
                else:
                    host_part, target_port = target, 443
                target_host = host_part.strip("[]")

                try:
                    up_reader, up_writer = await self._open_exit_connection(exit_id, target_host, target_port)
                except ExitTunnelError as exc:
                    stats["blocked_conns"] += 1
                    msg = f"AI Exit [{exit_id}] unavailable (Fail-Closed): {exc}\n".encode("utf-8")
                    client_writer.write(
                        b"HTTP/1.1 502 Bad Gateway\r\n"
                        b"Content-Type: text/plain; charset=utf-8\r\n"
                        + f"Content-Length: {len(msg)}\r\nConnection: close\r\n\r\n".encode("ascii")
                        + msg
                    )
                    await client_writer.drain()
                    return

                client_writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                await client_writer.drain()
                stats["total_conns"] += 1
                stats["active_conns"] += 1
                try:
                    await self._relay_bidirectional(client_reader, client_writer, up_reader, up_writer, stats)
                finally:
                    stats["active_conns"] = max(0, stats["active_conns"] - 1)
                return

            parsed = urlsplit(target)
            if not parsed.hostname:
                client_writer.write(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
                await client_writer.drain()
                return
            target_host = parsed.hostname
            target_port = parsed.port or (443 if parsed.scheme == "https" else 80)
            rel_path = parsed.path or "/"
            if parsed.query:
                rel_path = f"{rel_path}?{parsed.query}"

            try:
                up_reader, up_writer = await self._open_exit_connection(exit_id, target_host, target_port)
            except ExitTunnelError as exc:
                stats["blocked_conns"] += 1
                msg = f"AI Exit [{exit_id}] unavailable (Fail-Closed): {exc}\n".encode("utf-8")
                client_writer.write(
                    b"HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\n"
                    + f"Content-Length: {len(msg)}\r\nConnection: close\r\n\r\n".encode("ascii")
                    + msg
                )
                await client_writer.drain()
                return

            stats["total_conns"] += 1
            stats["active_conns"] += 1
            try:
                up_writer.write(f"{method} {rel_path} {http_ver}\r\n".encode("latin-1"))
                for hline in header_lines:
                    low = hline.lower()
                    if low.startswith(b"proxy-authorization:") or low.startswith(b"proxy-connection:"):
                        continue
                    up_writer.write(hline)
                up_writer.write(b"Connection: close\r\n\r\n")
                await up_writer.drain()
                await self._relay_bidirectional(client_reader, client_writer, up_reader, up_writer, stats)
            finally:
                stats["active_conns"] = max(0, stats["active_conns"] - 1)
        except (Exception, asyncio.CancelledError):
            pass
        except GeneratorExit:
            closing_from_gc = True
            raise
        finally:
            if cur_task is not None:
                active_set.discard(cur_task)
            client_writer.close()
            if not closing_from_gc:
                try:
                    await client_writer.wait_closed()
                except (Exception, asyncio.CancelledError):
                    pass

    async def _relay_bidirectional(
        self,
        c_reader: asyncio.StreamReader,
        c_writer: asyncio.StreamWriter,
        u_reader: asyncio.StreamReader,
        u_writer: asyncio.StreamWriter,
        stats: dict[str, int],
    ) -> None:
        async def pipe(src: asyncio.StreamReader, dst: asyncio.StreamWriter, counter_key: str) -> None:
            try:
                while True:
                    chunk = await src.read(32768)
                    if not chunk:
                        break
                    stats[counter_key] += len(chunk)
                    dst.write(chunk)
                    await dst.drain()
            except Exception:
                pass
            finally:
                try:
                    if dst.can_write_eof():
                        dst.write_eof()
                except Exception:
                    pass

        try:
            await asyncio.gather(
                pipe(c_reader, u_writer, "tx_bytes"),
                pipe(u_reader, c_writer, "rx_bytes"),
            )
        finally:
            u_writer.close()
            try:
                await u_writer.wait_closed()
            except Exception:
                pass

    async def probe_exit(self, exit_id: str, force: bool = False) -> dict[str, Any]:
        if exit_id == "auto":
            return {
                "id": "auto",
                "ok": True,
                "ip": "智能自动分流",
                "loc": "AUTO",
                "latency_ms": 0,
                "checked_at": int(time.time()),
            }
        now = time.time()
        cached = self._probe_cache.get(exit_id)
        if not force and cached and (now - cached.get("_ts", 0)) < 45.0:
            return {k: v for k, v in cached.items() if not k.startswith("_")}

        t0 = time.perf_counter()
        result: dict[str, Any]
        try:
            async with httpx.AsyncClient(
                proxy=self.proxy_url_for(exit_id),
                timeout=httpx.Timeout(6.5, connect=4.5),
                trust_env=False,
            ) as client:
                resp = await client.get("https://cloudflare.com/cdn-cgi/trace")
                resp.raise_for_status()
                kv: dict[str, str] = {}
                for line in resp.text.splitlines():
                    if "=" in line:
                        k, v = line.split("=", 1)
                        kv[k.strip()] = v.strip()
                latency_ms = int((time.perf_counter() - t0) * 1000)
                result = {
                    "id": exit_id,
                    "ok": True,
                    "ip": kv.get("ip", ""),
                    "loc": kv.get("loc", ""),
                    "latency_ms": latency_ms,
                    "checked_at": int(time.time()),
                    "_ts": time.time(),
                }
        except Exception as exc:
            latency_ms = int((time.perf_counter() - t0) * 1000)
            result = {
                "id": exit_id,
                "ok": False,
                "ip": "",
                "loc": "",
                "latency_ms": latency_ms,
                "error": str(exc)[:180],
                "checked_at": int(time.time()),
                "_ts": time.time(),
            }
        self._probe_cache[exit_id] = result
        return {k: v for k, v in result.items() if not k.startswith("_")}

    async def before_turn(self, exit_id):
        cached = self._probe_cache.get(exit_id, {})
        if not cached and self.snapshot.db:
            snapshot = self.snapshot.value
            if snapshot is None:
                snapshot = (self.snapshot.db.get_setting(self.snapshot.key) or {}).get('value', [])
            cached = next((item['probe'] for item in snapshot if item['id'] == exit_id), {})
        direct = (self.exits.get(exit_id) or {}).get('mode') == 'direct' or exit_id == 'oracle_sg'
        if direct or (cached.get('ok') and time.time() - cached.get('_ts', cached.get('checked_at', 0)) < 300):
            pending = self._renewals.get(exit_id)
            if not pending or pending.done():
                self._renewals[exit_id] = asyncio.create_task(self.probe_exit(exit_id, force=True))
            return {**cached, 'ok': True}
        return await self.probe_exit(exit_id, force=True)

    async def list_exits_with_status(self, force_probe=False, *, force=False):
        return await self.snapshot.get(lambda: [dict(spec, probe={}, stats=self._stats[key]) for key, spec in self.exits.items()],
                                       self._refresh_exits, force or force_probe)

    async def _refresh_exits(self) -> list[dict[str, Any]]:
        concrete_ids = [eid for eid in self.exits if eid != "auto"]
        probes = await asyncio.gather(*(self.probe_exit(eid, force=True) for eid in concrete_ids))
        probe_map = {p["id"]: p for p in probes}
        probe_map["auto"] = await self.probe_exit("auto")

        items: list[dict[str, Any]] = []
        for eid, spec in self.exits.items():
            st = dict(self._stats.get(eid) or {})
            pr = probe_map.get(eid, {})
            items.append({
                **spec,
                "probe": pr,
                "stats": st,
            })
        return items
