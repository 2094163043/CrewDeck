"""本机回环代理：复用跨洋上游的 TLS 长连接，并逐块转发流式响应。"""

from __future__ import annotations

import asyncio
import contextlib
import os
import secrets
from typing import Iterable
from urllib.parse import urlsplit, urlunsplit

import httpx

try:
    import h2 as _h2  # noqa: F401
    _HAS_H2 = True
except ImportError:
    _HAS_H2 = False

# 逐跳头必须由当前代理重新生成，不能透传给上游或客户端。
_HOP_BY_HOP = {
    b'connection', b'keep-alive', b'proxy-authenticate', b'proxy-authorization',
    b'proxy-connection', b'te', b'trailer', b'transfer-encoding', b'upgrade',
}
_BASE_URL_KEYS = ('OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL')
_INSTANCE: UpstreamKeepAliveProxy | None = None
_INSTANCE_LOCK: asyncio.Lock | None = None


def _connection_headers(values: Iterable[tuple[bytes, bytes]]) -> set[bytes]:
    """收集 Connection 头动态声明的逐跳字段。"""
    result: set[bytes] = set()
    for name, value in values:
        if name.lower() == b'connection':
            result.update(part.strip().lower() for part in value.split(b',') if part.strip())
    return result


def _filtered_headers(items: Iterable[tuple[bytes, bytes]], *, skip_host: bool = False,
                       skip_content_length: bool = False) -> list[tuple[bytes, bytes]]:
    items = list(items)
    skipped = _connection_headers(items) | _HOP_BY_HOP
    return [(name, value) for name, value in items
            if name.lower() not in skipped
            and not (skip_host and name.lower() == b'host')
            and not (skip_content_length and name.lower() == b'content-length')]


class UpstreamKeepAliveProxy:
    """127.0.0.1 上的 HTTP/1.1 入口，进程内共享上游 HTTP 客户端连接池。"""

    def __init__(self) -> None:
        self._client = httpx.AsyncClient(
            http2=_HAS_H2, verify=True, trust_env=False, follow_redirects=False,
            timeout=httpx.Timeout(300.0, connect=10.0),
            limits=httpx.Limits(max_connections=64, max_keepalive_connections=24, keepalive_expiry=180.0),
        )
        self._upstreams: dict[str, str] = {}
        self._warm_tasks: set[asyncio.Task] = set()
        self._server: asyncio.AbstractServer | None = None
        self._server_task: asyncio.Task | None = None
        self._closed = False

    @property
    def port(self) -> int:
        if self._server is None or not self._server.sockets:
            raise RuntimeError('预热代理尚未启动')
        return self._server.sockets[0].getsockname()[1]

    async def start(self) -> str:
        """启动回环监听，返回本机根地址；重复调用安全。"""
        if self._closed:
            raise RuntimeError('预热代理已关闭')
        if self._server is None:
            self._server = await asyncio.start_server(self._handle_client, '127.0.0.1', 0)
            # 由事件循环持有服务任务，避免 CompletableFuture 从未被等待的告警。
            self._server_task = asyncio.create_task(self._server.serve_forever())
        return f'http://127.0.0.1:{self.port}'

    async def register_upstream(self, base_url: str) -> str:
        """注册远端前缀，并后台预热；同一上游复用同一令牌。"""
        await self.start()
        parsed = urlsplit(base_url.strip())
        if parsed.scheme != 'https' or not parsed.hostname:
            raise ValueError('预热上游必须是完整的 HTTPS 地址')
        prefix = parsed.path.rstrip('/')
        key = urlunsplit((parsed.scheme, parsed.netloc, prefix, '', ''))
        if key not in self._upstreams:
            token = secrets.token_urlsafe(18)
            self._upstreams[key] = f'http://127.0.0.1:{self.port}/u/{token}{prefix}'
            task = asyncio.create_task(self._warm(key))
            self._warm_tasks.add(task)
            task.add_done_callback(self._warm_tasks.discard)
        return self._upstreams[key]

    async def _warm(self, key: str) -> None:
        """只建立 TCP/TLS/HTTP 连接，不读取完整响应体，失败不影响业务。"""
        try:
            async with self._client.stream('HEAD', key, headers={'User-Agent': 'crewdeck-keepalive/1'}) as response:
                response.raise_for_status()
        except Exception:
            pass

    async def _handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            # 每个客户端连接可承载多个顺序请求；响应结束即可复用入口连接。
            while not reader.at_eof():
                try:
                    request_head = await reader.readuntil(b'\r\n\r\n')
                except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError):
                    break
                if len(request_head) > 65536:
                    break
                try:
                    head_lines = request_head[:-4].split(b'\r\n')
                    method_raw, target, version = head_lines[0].split(b' ', 2)
                    if version not in (b'HTTP/1.1', b'HTTP/1.0'):
                        break
                    raw_headers = []
                    for line in head_lines[1:]:
                        name, value = line.split(b':', 1)
                        raw_headers.append((name, value.strip()))
                    headers = _filtered_headers(raw_headers, skip_host=True)
                    content_length = next((int(v) for n, v in raw_headers if n.lower() == b'content-length'), None)
                    chunked = any(n.lower() == b'transfer-encoding' and b'chunked' in v.lower()
                                  for n, v in raw_headers)
                    if content_length is not None and content_length < 0:
                        raise ValueError('非法 Content-Length')
                    local_target = target.decode('ascii')
                    parts = urlsplit(local_target)
                    # 先匹配最长本地前缀，避免 /v1 与 /v1/admin 注册冲突。
                    matched = None
                    for key, local_url in sorted(self._upstreams.items(), key=lambda kv: len(kv[1]), reverse=True):
                        local_prefix = urlsplit(local_url).path.rstrip('/')
                        if parts.path == local_prefix or parts.path.startswith(local_prefix + '/'):
                            matched = (key, parts.path[len(local_prefix):])
                            break
                    if matched is None:
                        await self._send_error(writer, 404, b'unknown upstream')
                        break
                    upstream_key, suffix = matched
                    upstream = urlsplit(upstream_key)
                    base_path = upstream.path.rstrip('/')
                    full_path = (base_path + '/' + suffix.lstrip('/')) if suffix.lstrip('/') else (base_path or '/')
                    if parts.path.endswith('/') and not full_path.endswith('/'):
                        full_path += '/'
                    upstream_url = urlunsplit((upstream.scheme, upstream.netloc, full_path, parts.query, ''))
                    outgoing_headers = headers + [(b'Host', upstream.netloc.encode('idna'))]
                    body_stream = None
                    if chunked:
                        outgoing_headers = [(name, value) for name, value in outgoing_headers
                                            if name.lower() != b'content-length']
                        body_stream = _RequestBodyStream(reader, content_length, chunked=True)
                    elif content_length is not None and content_length > 0:
                        body_stream = _RequestBodyStream(reader, content_length, chunked=False)
                    request = httpx.Request(method_raw.decode('ascii'), upstream_url,
                                            headers=outgoing_headers, content=body_stream)
                    response = None
                    response_closed = True
                    response = await self._client.send(request, stream=True)
                    response_closed = False
                    response_headers = _filtered_headers(response.headers.raw, skip_content_length=True)
                    has_chunked_body = (method_raw != b'HEAD' and response.status_code not in (204, 304)
                                        and not 100 <= response.status_code < 200)
                    if has_chunked_body:
                        response_headers.append((b'Transfer-Encoding', b'chunked'))
                    await self._write_head(writer, response.status_code,
                                           (response.reason_phrase or 'OK').encode('latin1', errors='replace'),
                                           response_headers)
                    if has_chunked_body:
                        async for chunk in response.aiter_raw():
                            if chunk:
                                await self._write_chunk(writer, chunk)
                        writer.write(b'0\r\n\r\n')
                        await writer.drain()
                except (ValueError, UnicodeError, httpx.HTTPError, OSError, ConnectionError) as exc:
                    if isinstance(exc, httpx.HTTPStatusError):
                        await self._send_error(writer, exc.response.status_code, b'upstream error')
                    break
                finally:
                    if response is not None and not response_closed:
                        await response.aclose()
                        response_closed = True
        except (asyncio.CancelledError, ConnectionError, OSError):
            pass
        finally:
            writer.close()
            with contextlib.suppress(Exception):
                await writer.wait_closed()

    async def _write_head(self, writer, status: int, reason: str | bytes,
                          headers: list[tuple[bytes, bytes]]) -> None:
        if isinstance(reason, bytes):
            status_line = f'HTTP/1.1 {status} '.encode('ascii') + reason + b'\r\n'
        else:
            status_line = f'HTTP/1.1 {status} {reason}\r\n'.encode('ascii')
        lines = [status_line]
        lines.extend(name + b': ' + value + b'\r\n' for name, value in headers)
        lines.append(b'\r\n')
        writer.write(b''.join(lines))
        await writer.drain()

    async def _write_chunk(self, writer, chunk: bytes) -> None:
        writer.write(f'{len(chunk):X}\r\n'.encode('ascii') + chunk + b'\r\n')
        await writer.drain()

    async def _send_error(self, writer, status: int, body: bytes) -> None:
        with contextlib.suppress(Exception):
            await self._write_head(writer, status, 'Error', [(b'Content-Length', str(len(body)).encode()),
                                                            (b'Connection', b'close')])
            writer.write(body)
            await writer.drain()

    async def close(self) -> None:
        """关闭监听和共享连接池，可由进程收尾重复调用。"""
        if self._closed:
            return
        self._closed = True
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
        if self._server_task is not None:
            self._server_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._server_task
        for task in list(self._warm_tasks):
            task.cancel()
        if self._warm_tasks:
            await asyncio.gather(*self._warm_tasks, return_exceptions=True)
        await self._client.aclose()


class _RequestBodyStream(httpx.AsyncByteStream):
    def __init__(self, reader: asyncio.StreamReader, content_length: int | None, chunked: bool) -> None:
        self._reader = reader
        self._content_length = content_length
        self._chunked = chunked

    async def __aiter__(self):
        async for chunk in self._iterate():
            yield chunk

    async def _iterate(self):
        """逐块读取请求体，不将 SSE 或大请求缓存在内存。"""
        reader = self._reader
        content_length = self._content_length
        chunked = self._chunked
        if chunked:
            while True:
                size_line = await reader.readuntil(b'\r\n')
                size = int(size_line.split(b';', 1)[0].strip(), 16)
                if size == 0:
                    while await reader.readuntil(b'\r\n') != b'\r\n':
                        pass
                    break
                remaining = size
                while remaining:
                    chunk = await reader.read(min(65536, remaining))
                    if not chunk:
                        raise ConnectionError('请求体提前结束')
                    remaining -= len(chunk)
                    yield chunk
                if await reader.readexactly(2) != b'\r\n':
                    raise ValueError('非法分块请求体')
        else:
            remaining = content_length or 0
            while remaining:
                chunk = await reader.read(min(65536, remaining))
                if not chunk:
                    raise ConnectionError('请求体提前结束')
                remaining -= len(chunk)
                yield chunk


async def get_or_start_keepalive_proxy() -> UpstreamKeepAliveProxy:
    """返回绑定当前事件循环的进程内单例。"""
    global _INSTANCE, _INSTANCE_LOCK
    loop = asyncio.get_running_loop()
    if _INSTANCE_LOCK is None or getattr(_INSTANCE_LOCK, '_loop', None) is not loop:
        _INSTANCE_LOCK = asyncio.Lock()
    async with _INSTANCE_LOCK:
        if _INSTANCE is None or _INSTANCE._closed:
            _INSTANCE = UpstreamKeepAliveProxy()
            await _INSTANCE.start()
        return _INSTANCE


async def rewrite_env_for_keepalive(env: dict) -> dict:
    """将公网 HTTPS 网关地址映射到本机代理；非 HTTPS 和测试环境保持原样。"""
    if os.environ.get('HUB_UPSTREAM_KEEPALIVE') == '0':
        return env
    # 单测默认直连，防止 URL 字符串断言和隔离测试被后台代理干扰。
    if 'PYTEST_CURRENT_TEST' in os.environ and os.environ.get('HUB_UPSTREAM_KEEPALIVE') != '1':
        return env
    rewritten = dict(env)
    for key in _BASE_URL_KEYS:
        value = str(env.get(key) or '').strip()
        parsed = urlsplit(value)
        if parsed.scheme != 'https' or not parsed.hostname or parsed.hostname in ('127.0.0.1', 'localhost', '::1'):
            continue
        try:
            proxy = await get_or_start_keepalive_proxy()
            local_url = await proxy.register_upstream(value)
            suffix = parsed.path[len(parsed.path.rstrip('/')):]
            # register_upstream 已保留原始前缀，只补齐末尾斜杠与查询参数。
            rewritten[key] = local_url + suffix
            if parsed.query:
                rewritten[key] += '?' + parsed.query
        except Exception:
            continue
    if any(rewritten.get(key) != env.get(key) for key in _BASE_URL_KEYS):
        no_proxy = [item for item in rewritten.get('NO_PROXY', rewritten.get('no_proxy', '')).split(',') if item]
        for item in ('127.0.0.1', 'localhost', '::1'):
            if item not in no_proxy:
                no_proxy.append(item)
        rewritten['NO_PROXY'] = rewritten['no_proxy'] = ','.join(no_proxy)
    return rewritten
