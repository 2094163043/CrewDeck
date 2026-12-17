"""蓝绿入口。已建立的连接留在原槽，新连接按任务归属选槽。"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import tempfile
from contextlib import asynccontextmanager, suppress
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import websockets
from fastapi import FastAPI, HTTPException, Request, WebSocket
from pydantic import BaseModel, ConfigDict
from starlette.datastructures import Headers
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.websockets import WebSocketDisconnect
from websockets.exceptions import ConnectionClosed, InvalidHandshake, InvalidStatus

from .config import HUB_RUNTIME_DIR, LOOPBACK_NETWORKS, is_ip_in_networks, is_network_access_allowed
from .drain_control import direct_control, ensure_control_token, resource_owner


def _slot_port(name: str, default: int) -> int:
    value = int(os.environ.get(f'HUB_{name.upper()}_PORT', default))
    if not 1 <= value <= 65535:
        raise ValueError(f'{name} 槽位端口无效')
    return value


@dataclass(frozen=True)
class Slots:
    active_slot: str = 'blue'
    active_upstream: str = field(default_factory=lambda: f"http://127.0.0.1:{_slot_port('blue', 18881)}")
    draining_slot: str | None = None
    draining_upstream: str | None = None

    def __post_init__(self):
        if self.active_slot not in ('blue', 'green'):
            raise ValueError('主槽位无效')
        if self.draining_slot is None:
            if self.draining_upstream is not None:
                raise ValueError('排空地址缺少槽位')
        elif self.draining_slot not in ('blue', 'green') or self.draining_slot == self.active_slot:
            raise ValueError('排空槽位无效')
        for slot, addr in [(self.active_slot, self.active_upstream)] + (
                [(self.draining_slot, self.draining_upstream)] if self.draining_slot else []):
            url = urlsplit(addr or '')
            expected_port = _slot_port(slot, 18881 if slot == 'blue' else 18882)
            if (url.scheme != 'http' or url.hostname != '127.0.0.1' or url.port != expected_port
                    or url.username is not None or url.path not in ('', '/') or url.query or url.fragment):
                raise ValueError(f'{slot} 槽位必须固定使用 127.0.0.1:{expected_port}')
        if self.draining_slot and self.active_upstream.rstrip('/') == self.draining_upstream.rstrip('/'):
            raise ValueError('两个槽位不能共用监听地址')


class Switch(BaseModel):
    model_config = ConfigDict(extra='forbid')
    active_slot: str
    active_upstream: str
    draining_slot: str | None = None
    draining_upstream: str | None = None
    expected_active_slot: str | None = None


class Edge:
    def __init__(self):
        self.path = Path(os.environ.get('HUB_ROUTER_STATE_PATH', HUB_RUNTIME_DIR / 'router_state.json'))
        self.interval = max(.05, float(os.environ.get('HUB_ROUTER_POLL_INTERVAL', '1')))
        self.state = Slots()
        self.lock = asyncio.Lock()
        self.owners = set()

    def save(self, state):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile('w', dir=self.path.parent, delete=False) as out:
            try:
                json.dump(asdict(state), out)
                out.flush()
                os.fsync(out.fileno())
                os.replace(out.name, self.path)
            finally:
                Path(out.name).unlink(missing_ok=True)
        self.state = state

    async def read_owners(self, state):
        if not state.draining_slot:
            return set()
        request = httpx.Request(
            'GET', state.draining_upstream.rstrip('/') + '/internal/runtime-status',
            headers={'X-CrewDeck-Control-Token': ensure_control_token(), 'X-TailAI-Control-Token': ensure_control_token()})
        async with asyncio.timeout(3):
            response = await self.client.send(request)
        data = response.raise_for_status().json()
        if data['slot'] != state.draining_slot:
            raise ValueError('排空端口返回了其他槽位')
        owners = {('thread', tid) for key in ('active_thread_ids', 'queued_thread_ids') for tid in data[key]}
        owners.update(('pc', sid) for sid in data['active_pc_session_ids'])
        return owners

    async def refresh(self):
        state = self.state
        try:
            self.owners = await self.read_owners(state)
        except httpx.ConnectError as exc:
            # 只有端口明确拒绝连接时才摘除，短时负载、连接池超时保留原清单。
            cause = exc
            while cause and not isinstance(cause, ConnectionRefusedError):
                cause = cause.__cause__ or cause.__context__
            if cause is not None:
                self.save(replace(state, draining_slot=None, draining_upstream=None))
                self.owners = set()
            return
        except (TimeoutError, httpx.HTTPError, ValueError, KeyError, TypeError):
            return

    async def poll(self):
        while True:
            await asyncio.sleep(self.interval)
            try:
                async with self.lock:
                    await self.refresh()
            except OSError:
                logging.exception('更新路由状态文件失败')

    async def switch(self, options):
        async with self.lock:
            old = self.state
            if options.expected_active_slot and options.expected_active_slot != old.active_slot:
                raise HTTPException(409, '主槽位已变更')
            drain = options.draining_slot
            upstream = options.draining_upstream
            if not {'draining_slot', 'draining_upstream'} & options.model_fields_set:
                if (options.active_slot, options.active_upstream) == (old.active_slot, old.active_upstream):
                    return asdict(old)
                drain, upstream = old.active_slot, old.active_upstream
            elif drain == old.active_slot and upstream is None:
                upstream = old.active_upstream
            try:
                state = Slots(options.active_slot, options.active_upstream, drain, upstream)
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc
            # 切流前收集旧槽的归属，新请求在网络等待期间仍使用旧路由。
            try:
                owners = await self.read_owners(state)
            except (TimeoutError, httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
                raise HTTPException(503, '读取排空槽位状态失败，路由未切换') from exc
            self.save(state)
            self.owners = owners
            return asdict(state)

    def target(self, path):
        state = self.state
        if state.draining_upstream and resource_owner(path) in self.owners:
            return state.draining_upstream, True
        return state.active_upstream, False

    @asynccontextmanager
    async def lifespan(self, app):
        if self.path.exists():
            self.state = Slots(**json.loads(self.path.read_text()))
        else:
            self.save(self.state)
        timeout = httpx.Timeout(None, connect=3, pool=5)
        limits = httpx.Limits(max_connections=200, max_keepalive_connections=64, keepalive_expiry=60.0)
        async with httpx.AsyncClient(timeout=timeout, limits=limits, trust_env=False) as self.client:
            await self.refresh()
            poll = asyncio.create_task(self.poll())
            try:
                yield
            finally:
                poll.cancel()
                with suppress(asyncio.CancelledError):
                    await poll


HOP = {b'connection', b'proxy-connection', b'keep-alive', b'te', b'trailer', b'transfer-encoding',
       b'upgrade', b'proxy-authenticate', b'proxy-authorization'}


def end_headers(raw):
    excluded = HOP.union(token.strip().lower() for key, value in raw if key.lower() == b'connection'
                         for token in value.split(b','))
    return [(key.lower(), value) for key, value in raw if key.lower() not in excluded]


def forward_headers(scope):
    raw = end_headers(scope['headers'])
    client_host = scope['client'][0]
    if not is_ip_in_networks(client_host, LOOPBACK_NETWORKS):
        # 公网直连不能携带任何可由客户端伪造的代理/管理员节点头。
        spoofable = {
            b'x-crewdeck-admin-node', b'x-crewdeck-admin-node-token', b'x-tailai-admin-node', b'x-tailai-admin-node-token', b'x-real-ip',
            b'x-forwarded-for', b'x-forwarded-proto',
        }
        raw = [(key, value) for key, value in raw if key not in spoofable]
        real_ip = client_host.encode('ascii')
        raw.extend(((b'x-real-ip', real_ip), (b'x-forwarded-for', real_ip)))
    elif not any(key == b'x-forwarded-for' for key, _ in raw):
        # 本机 Caddy/Serve 等受信反代保留原始转发头，仅补齐缺失的 XFF。
        raw.append((b'x-forwarded-for', client_host.encode('ascii')))
    return raw


def target_path(scope):
    path = scope['raw_path']
    query = scope['query_string']
    return path + (b'?' + query if query else b'')


async def proxy_http(edge, scope, receive, send):
    request = Request(scope, receive)
    target, draining = edge.target(scope['path'])
    headers = forward_headers(scope)
    length = request.headers.get('content-length')
    chunked = 'transfer-encoding' in request.headers
    has_body = chunked or length not in (None, '0')
    replay = tempfile.SpooledTemporaryFile(max_size=512 * 1024) if draining and has_body and not chunked else None
    complete = False

    async def upload():
        nonlocal complete
        async for chunk in request.stream():
            if replay is not None:
                replay.write(chunk)
            yield chunk
        complete = True

    async def rewind():
        replay.seek(0)
        while chunk := replay.read(64 * 1024):
            yield chunk

    async def forward(upstream, body):
        url = httpx.URL(upstream).copy_with(raw_path=target_path(scope))
        return await edge.client.send(httpx.Request(request.method, url, headers=headers, content=body), stream=True)

    response = None
    try:
        try:
            response = await forward(target, upload() if has_body else None)
            if (draining and response.status_code == 503 and (response.headers.get('x-crewdeck-draining') == '1' or response.headers.get('x-tailai-draining') == '1')
                    and (not has_body or (replay is not None and complete))):
                await response.aclose()
                response = await forward(edge.state.active_upstream, rewind() if has_body else None)
        except httpx.RequestError:
            await JSONResponse({'error': '上游连接失败'}, 502)(scope, receive, send)
            return
        raw_headers = end_headers(response.headers.raw)
        ctype = (response.headers.get('content-type') or '').lower()
        clen_raw = response.headers.get('content-length')
        is_stream_type = any(tok in ctype for tok in ('text/event-stream', 'application/x-ndjson', 'multipart/'))
        try:
            clen = int(clen_raw) if clen_raw is not None else None
        except ValueError:
            clen = None
        # 对明确长度（<= 2 MiB）的非流式普通响应直读原始字节返回，避免 StreamingResponse 异步生成器开销，
        # 同时保持 SSE/流式/大响应零缓冲透传，且不触发 httpx 自动解压 gzip 原始字节。
        if not is_stream_type and clen is not None and 0 <= clen <= 2 * 1024 * 1024:
            if request.method == 'HEAD' or clen == 0:
                body = b''
            else:
                chunks = [chunk async for chunk in response.aiter_raw()]
                body = chunks[0] if len(chunks) == 1 else b''.join(chunks)
            outgoing = Response(content=body, status_code=response.status_code)
            outgoing.raw_headers = raw_headers
            await outgoing(scope, receive, send)
        else:
            outgoing = StreamingResponse(response.aiter_raw(), status_code=response.status_code)
            outgoing.raw_headers = raw_headers
            await outgoing(scope, receive, send)
    finally:
        if replay is not None:
            replay.close()
        if response is not None:
            await response.aclose()


def close_code(code):
    return code if code in (1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014) or 3000 <= code < 5000 else 1011


async def proxy_ws(edge, scope, receive, send):
    ws = WebSocket(scope, receive, send)
    upstream, _ = edge.target(scope['path'])
    url = urlsplit(upstream)
    # 握手沿用客户端 Host，实际 TCP 目的地固定到选中的回环槽位。
    host = ws.headers.get('host', url.netloc)
    uri = 'ws://' + host + target_path(scope).decode('ascii')
    extra = [(k.decode('ascii'), v.decode('latin1')) for k, v in forward_headers(scope)
             if k != b'host' and not k.startswith(b'sec-websocket-')]
    try:
        async with websockets.connect(uri, host=url.hostname, port=url.port, additional_headers=extra, proxy=None,
                                      subprotocols=scope['subprotocols'] or None, max_size=None,
                                      compression=None, open_timeout=5, close_timeout=2) as peer:
            cookies = [(b'set-cookie', v.encode('latin1')) for v in peer.response.headers.get_all('Set-Cookie')]
            await ws.accept(subprotocol=peer.subprotocol, headers=cookies)

            async def to_peer():
                while True:
                    event = await ws.receive()
                    if event['type'] == 'websocket.disconnect':
                        await peer.close(close_code(event['code']), event.get('reason', ''))
                        return
                    await peer.send(event['text'] if event.get('text') is not None else event['bytes'])

            async def to_client():
                try:
                    while True:
                        message = await peer.recv()
                        if isinstance(message, bytes):
                            await ws.send_bytes(message)
                        else:
                            await ws.send_text(message)
                except ConnectionClosed:
                    await ws.close(close_code(peer.close_code or 1006), peer.close_reason or '')

            tasks = [asyncio.create_task(pump()) for pump in (to_peer, to_client)]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
    except (ConnectionClosed, WebSocketDisconnect):
        pass
    except InvalidStatus as exc:
        denied = Response(bytes(exc.response.body or b''), status_code=exc.response.status_code)
        denied.raw_headers = end_headers([(k.encode(), v.encode('latin1')) for k, v in exc.response.headers.raw_items()])
        await ws.send_denial_response(denied)
    except (InvalidHandshake, OSError, TimeoutError, ValueError):
        await ws.close(1011, '上游连接失败')


def create_router():
    edge = Edge()
    control = FastAPI(lifespan=edge.lifespan, openapi_url=None, docs_url=None, redoc_url=None)

    @control.get('/__router__/status')
    async def status():
        async with edge.lock:
            return asdict(edge.state)

    @control.post('/__router__/switch')
    async def switch(options: Switch):
        return await edge.switch(options)

    @control.post('/__router__/clear-draining')
    async def clear():
        async with edge.lock:
            edge.save(replace(edge.state, draining_slot=None, draining_upstream=None))
            edge.owners = set()
            return asdict(edge.state)

    async def app(scope, receive, send):
        if scope['type'] == 'lifespan':
            return await control(scope, receive, send)
        headers = Headers(scope=scope)
        peer = (scope.get('client') or ('',))[0]
        path = scope['path']
        internal = path.split('/', 2)[1] in ('__router__', 'internal')
        if internal:
            require_token = path in ('/__router__/switch', '/__router__/clear-draining')
            if (path.startswith('/__router__/') and scope['type'] == 'http'
                    and await direct_control(scope, headers, require_token=require_token)):
                return await control(scope, receive, send)
            denied = JSONResponse({'error': '仅限本机直连'}, 403)
        elif not is_network_access_allowed(peer, headers.get('x-forwarded-for', ''), headers.get('x-real-ip', '')):
            denied = JSONResponse({'error': '仅限内网访问'}, 403)
        elif scope['type'] == 'http':
            return await proxy_http(edge, scope, receive, send)
        elif path.startswith('/ws/'):
            return await proxy_ws(edge, scope, receive, send)
        else:
            denied = Response(status_code=404)
        if scope['type'] == 'websocket':
            return await WebSocket(scope, receive, send).send_denial_response(denied)
        return await denied(scope, receive, send)

    return app
