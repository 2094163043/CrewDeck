from __future__ import annotations

import asyncio
import socket
import time

import pytest

from modules import exit_proxy


def _fake_addrinfo(ip: str, port: int = 443):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port))]


def test_should_local_resolve_for_socks5():
    """仅匹配 codebuddy.ai / workbuddy.ai 及其子域名，不影响其他域名或 IP。"""
    assert exit_proxy._should_local_resolve_for_socks5("www.codebuddy.ai") is True
    assert exit_proxy._should_local_resolve_for_socks5("codebuddy.ai.") is True
    assert exit_proxy._should_local_resolve_for_socks5("api.codebuddy.ai") is True
    assert exit_proxy._should_local_resolve_for_socks5("www.workbuddy.ai") is True
    assert exit_proxy._should_local_resolve_for_socks5("api.openai.com") is False
    assert exit_proxy._should_local_resolve_for_socks5("evilcodebuddy.ai") is False
    assert exit_proxy._should_local_resolve_for_socks5("43.169.32.91") is False
    assert exit_proxy._should_local_resolve_for_socks5("") is False


def test_resolve_socks5_filters_blackhole_and_falls_back(monkeypatch):
    """遇到 0.0.0.1 黑洞地址时自动过滤并回退查询 www.workbuddy.ai，随后命中 TTL 缓存。"""
    exit_proxy._LOCAL_DNS_CACHE.clear()
    calls: list[str] = []

    async def fake_getaddrinfo(self, host, port, family=0, type=0, proto=0, flags=0):
        calls.append(host)
        if host == "www.codebuddy.ai":
            return _fake_addrinfo("0.0.0.1", port) + _fake_addrinfo("127.0.0.1", port)
        if host == "www.workbuddy.ai":
            return _fake_addrinfo("43.169.32.91", port)
        return []

    monkeypatch.setattr(asyncio.BaseEventLoop, "getaddrinfo", fake_getaddrinfo)

    ip1 = asyncio.run(exit_proxy._resolve_socks5_target_host("www.codebuddy.ai", 443))
    ip2 = asyncio.run(exit_proxy._resolve_socks5_target_host("www.codebuddy.ai", 443))

    assert ip1 == "43.169.32.91"
    assert ip2 == "43.169.32.91"
    assert calls == ["www.codebuddy.ai", "www.workbuddy.ai"]


def test_resolve_socks5_uses_stale_cache_when_dns_fails(monkeypatch):
    """缓存过期且本次 DNS 全失败时，若仍在陈旧宽限期内则继续复用上次有效 IP。"""
    exit_proxy._LOCAL_DNS_CACHE.clear()
    exit_proxy._LOCAL_DNS_CACHE["www.codebuddy.ai"] = ("43.169.32.91", time.monotonic() - 120.0)

    async def failing_getaddrinfo(self, host, port, family=0, type=0, proto=0, flags=0):
        return _fake_addrinfo("0.0.0.1", port)

    monkeypatch.setattr(asyncio.BaseEventLoop, "getaddrinfo", failing_getaddrinfo)

    resolved = asyncio.run(exit_proxy._resolve_socks5_target_host("www.codebuddy.ai", 443))
    assert resolved == "43.169.32.91"


def test_open_exit_connection_passes_resolved_ipv4_for_codebuddy(monkeypatch):
    """SOCKS5 模式下仅对命中域名传本机解析后的公网 IPv4，其余域名原样传递。"""
    exit_proxy._LOCAL_DNS_CACHE.clear()
    recorded: list[tuple[str, int, str, int]] = []

    async def fake_resolve(host: str, port: int) -> str:
        return "43.169.32.91" if host == "www.codebuddy.ai" else host

    async def fake_open_socks5(socks_host, socks_port, target_host, target_port, timeout=10.0):
        recorded.append((socks_host, socks_port, target_host, target_port))
        return ("reader", "writer")

    monkeypatch.setattr(exit_proxy, "_resolve_socks5_target_host", fake_resolve)
    monkeypatch.setattr(exit_proxy, "open_socks5_stream", fake_open_socks5)

    srv = exit_proxy.LocalExitProxyRouter(
        exits={
            "vmrack_us": {
                "id": "vmrack_us",
                "mode": "socks5",
                "upstream_host": "127.0.0.1",
                "upstream_port": 39086,
            }
        }
    )

    async def _run():
        await srv._open_exit_connection("vmrack_us", "www.codebuddy.ai", 443)
        await srv._open_exit_connection("vmrack_us", "api.openai.com", 443)

    asyncio.run(_run())
    assert recorded == [
        ("127.0.0.1", 39086, "43.169.32.91", 443),
        ("127.0.0.1", 39086, "api.openai.com", 443),
    ]
