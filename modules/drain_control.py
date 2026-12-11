"""本实例的任务准入、租约心跳和排空生命周期。"""
from __future__ import annotations

import asyncio
import inspect
import logging
import os
import re
import secrets
import subprocess
import tempfile
import time
from collections import Counter
from contextlib import suppress
from pathlib import Path

from pydantic import BaseModel, Field
from starlette.responses import JSONResponse

from .config import EXIT_PROXY_PORT, HTTP_PORT, HUB_INSTANCE_ID, HUB_RUNTIME_DIR, HUB_SLOT
from .turn_control import close_cli_pools


def local_direct(peer, headers):
    return (peer in ('127.0.0.1', '::1') and 'x-tailai-admin-node' not in headers
            and 'x-forwarded-for' not in headers and 'x-real-ip' not in headers
            and not any(token.strip().lower() == 'cross-site'
                        for value in headers.getlist('sec-fetch-site') for token in value.split(',')))


CONTROL_TOKEN_HEADER = 'x-tailai-control-token'
DENIED_CONTROL_CGROUPS = (
    'tailscaled.service', 'oracle-caddy.service', 'caddy.service',
    'podman-', 'libpod-', 'app-', 'roundcube.service',
    'schematic-review-', 'magpie.service', 'sub2api-',
)


def ensure_control_token() -> str:
    """返回本机运维控制令牌；首次创建时以原子链接发布 0600 文件。"""
    runtime = Path(os.environ.get('HUB_RUNTIME_DIR') or HUB_RUNTIME_DIR)
    runtime.mkdir(parents=True, exist_ok=True)
    path = runtime / 'control.token'
    token = secrets.token_urlsafe(32)
    fd, temporary = tempfile.mkstemp(prefix='.control.token.', dir=runtime)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w') as out:
            out.write(token)
            out.flush()
            os.fsync(out.fileno())
        try:
            os.link(temporary, path)
        except FileExistsError:
            pass
    finally:
        Path(temporary).unlink(missing_ok=True)
    # 不接受符号链接或非普通文件，并修复历史文件的过宽权限。
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    file_fd = os.open(path, flags)
    with os.fdopen(file_fd) as inp:
        if not os.path.isfile(path):
            raise OSError('控制令牌不是普通文件')
        os.fchmod(inp.fileno(), 0o600)
        return inp.read().strip()


def verify_control_token(headers) -> bool:
    given = str(headers.get(CONTROL_TOKEN_HEADER) or '').strip()
    return bool(given) and hmac_compare(given, ensure_control_token())


def hmac_compare(given: str, expected: str) -> bool:
    import hmac
    return hmac.compare_digest(given, expected)


def direct_socket(client, server):
    # Tailscale Serve 的纯 TCP 转发不带 HTTP 代理头。反查客户端一端的套接字，
    # 同时拒绝代理/业务 cgroup，以及（ss 提供时）非运维 UID。
    host, port = client
    family = '-4' if host == '127.0.0.1' else '-6'
    try:
        result = subprocess.run(
            ['/usr/sbin/ss', family, '-Htne', '--cgroup', 'state', 'established',
             f'sport = :{int(port)} and dport = :{int(server[1])} and src {host} and dst {server[0]}'],
            capture_output=True, text=True, timeout=1, check=True)
    except (OSError, ValueError, subprocess.SubprocessError):
        return False
    output = result.stdout
    groups = {word.removeprefix('cgroup:') for word in output.split() if word.startswith('cgroup:/')}
    if len(groups) != 1:
        return False
    group = next(iter(groups))
    if any(pattern in group for pattern in DENIED_CONTROL_CGROUPS):
        return False
    uids = {int(value) for value in re.findall(r'\buid:(\d+)\b', output)}
    return not uids or uids.issubset({0, os.getuid()})


async def direct_control(scope, headers, require_token=False):
    client = scope.get('client')
    if not client or not local_direct(client[0], headers) or not scope.get('server'):
        return False
    if not await asyncio.to_thread(direct_socket, client, scope['server']):
        return False
    has_token = headers.get(CONTROL_TOKEN_HEADER) is not None
    return verify_control_token(headers) if require_token or has_token else True


def resource_owner(path):
    bits = path.strip('/').split('/')
    if bits[:2] in (['api', 'threads'], ['ws', 'threads']) and len(bits) >= 3:
        return 'thread', bits[2]
    if bits[:3] == ['api', 'pc', 'sessions'] and len(bits) >= 4:
        return 'pc', bits[3]
    if bits[:2] == ['ws', 'pc-sessions'] and len(bits) >= 3:
        return 'pc', bits[2]
    return '', ''


def task_request(method, path):
    if method not in ('POST', 'DELETE'):
        return False
    path = path.rstrip('/')
    if path == '/api/threads':
        return method == 'POST'
    kind, _ = resource_owner(path)
    parts = path.split('/')
    action = '/'.join(parts[4 if kind == 'thread' else 5:])
    if kind == 'thread' and action == 'question-response':
        return method == 'POST'
    return bool(kind and (action.split('/')[0] in {
        'send', 'send-with-files', 'stop', 'steer', 'compact', 'exec', 'handoff', 'queue'
    } or action == 'messages' or action.endswith(('/regenerate', '/edit', '/fork'))))


class DrainOptions(BaseModel):
    grace_sec: float = Field(default=3, ge=0, allow_inf_nan=False)
    max_wait_sec: float | None = Field(default=None, ge=0, allow_inf_nan=False)


class DrainControl:
    def __init__(self, runner, bridge, checkin=None, dots=None, extensions=None, event_mgr=None):
        self.runner = runner
        self.bridge = bridge
        self.checkin = checkin
        # 常驻主动任务管理器（默认空值以保持向后兼容）
        self.dots = dots
        # 引擎扩展注册表；排空时统一停止其中登记的扩展
        self.extensions = extensions
        # 事件触发器管理器（默认空值以保持 100% 向后兼容）：排空与关闭时优雅停止轮询
        self.event_mgr = event_mgr
        self.started_at = time.time()
        self.draining = False
        self.pending = Counter()
        self.exit_requested = False
        self.request_exit = None
        self.watch = self.maintenance = None

    def owners(self):
        threads = self.runner.active_thread_ids()
        pcs = self.bridge.active_session_ids()
        for (kind, key) in self.pending:
            if kind == 'thread' and key != 'new':
                threads.add(key)
            elif kind == 'pc':
                pcs.add(key)
        return threads, self.runner.queued_thread_ids(), pcs

    def status(self):
        active, queued, pcs = self.owners()
        anonymous = sum(n for (kind, key), n in self.pending.items() if not kind or key == 'new')
        return dict(slot=HUB_SLOT, instance_id=HUB_INSTANCE_ID, pid=os.getpid(), http_port=HTTP_PORT,
                    exit_proxy_port=EXIT_PROXY_PORT, started_at=self.started_at, draining=self.draining,
                    active_thread_ids=sorted(active), queued_thread_ids=sorted(queued),
                    paused_queue_thread_ids=sorted(tid for tid in queued if self.runner.is_queue_paused(tid)),
                    active_pc_session_ids=sorted(pcs), active_count=len(active | queued) + len(pcs) + anonymous)

    async def admit(self, request, call_next):
        path = request.url.path
        if path.startswith('/internal/'):
            require_token = request.method == 'POST' and path.rstrip('/') == '/internal/drain'
            if not await direct_control(request.scope, request.headers, require_token=require_token):
                return JSONResponse({'error': '仅限本机直连或控制令牌无效'}, status_code=403)
            return await call_next(request)
        if not task_request(request.method, path):
            return await call_next(request)
        owner = kind, key = resource_owner(path)
        if self.draining:
            active, queued, pcs = self.owners()
            allowed = key in (pcs if kind == 'pc' else active | queued)
            if self.exit_requested or not allowed:
                return JSONResponse({'error': '实例正在排空'}, status_code=503, headers={'X-TailAI-Draining': '1'})
        self.pending[owner] += 1
        try:
            return await call_next(request)
        finally:
            self.pending[owner] -= 1
            if not self.pending[owner]:
                del self.pending[owner]

    async def begin(self, options):
        if not self.draining:
            self.draining = True
            # 先统一停止扩展注册表；已登记其中的 checkin 不重复停止
            if self.extensions is not None:
                await self.extensions.stop_all()
            if self.checkin is not None and not self.checkin_registered():
                await self.checkin.stop()
            # 进入蓝绿排空后立即停止旧槽抢占新的常驻主动任务
            if self.dots is not None:
                await self.dots.stop()
            # 进入蓝绿排空后立即停止事件触发器轮询：排空期间不再发起新一轮检查
            if self.event_mgr is not None:
                try:
                    stop_result = self.event_mgr.stop()
                    if inspect.isawaitable(stop_result):
                        await stop_result
                except Exception:
                    logging.exception('排空停止事件触发器轮询异常')
            if self.bridge is not None and hasattr(self.bridge, 'close_idle_agent_sockets'):
                await self.bridge.close_idle_agent_sockets()
            await close_cli_pools()
            self.watch = asyncio.create_task(self._wait(options))
        return self.status()

    def checkin_registered(self):
        """判断 checkin 是否已由扩展注册表统一管理，避免排空时重复停止。"""
        extensions = self.extensions
        if extensions is None or self.checkin is None:
            return False
        names, getter = getattr(extensions, 'names', None), getattr(extensions, 'get', None)
        if not callable(names) or not callable(getter):
            return False
        return any(getter(name) is self.checkin for name in names())

    async def _wait(self, options):
        start = time.monotonic()
        idle_since = None
        while True:
            now = time.monotonic()
            if self.bridge is not None and hasattr(self.bridge, 'close_idle_agent_sockets'):
                await self.bridge.close_idle_agent_sockets()
            if self.status()['active_count']:
                idle_since = None
            elif idle_since is None:
                idle_since = now
            if ((idle_since is not None and now - idle_since >= options.grace_sec)
                    or (options.max_wait_sec is not None and now - start >= options.max_wait_sec)):
                self.exit_requested = True
                if self.request_exit:
                    self.request_exit()
                return
            await asyncio.sleep(.1)

    def start(self, db, snapshot, ui_prefs_snapshot=None):
        use_watermarks = hasattr(db, 'poll_peer_state')

        async def maintain(initial_state):
            heartbeat = time.monotonic()
            # 记录最近一次已广播的界面偏好，避免版本变化但偏好未变时重复推送。
            last_ui_prefs = await asyncio.to_thread(ui_prefs_snapshot) if ui_prefs_snapshot else None
            prev_state = initial_state
            while True:
                await asyncio.sleep(1)
                try:
                    if use_watermarks:
                        cur_list_rev, cur_prefs_rev, _ = await asyncio.to_thread(db.poll_peer_state)
                        prev_list_rev, prev_prefs_rev, _ = prev_state
                        if (cur_list_rev != prev_list_rev or cur_prefs_rev != prev_prefs_rev) and self.runner._global_subscribers:
                            threads, windows, stamp = await asyncio.to_thread(snapshot)
                            self.runner.broadcast_global(dict(type='events_snapshot', threads=threads,
                                                              context_windows=windows, version=stamp))
                        if cur_prefs_rev != prev_prefs_rev and ui_prefs_snapshot:
                            current_prefs = await asyncio.to_thread(ui_prefs_snapshot)
                            if current_prefs != last_ui_prefs:
                                last_ui_prefs = current_prefs
                                if self.runner._global_subscribers:
                                    self.runner.broadcast_global({'type': 'ui_prefs_updated',
                                                                  'ui_prefs': current_prefs})
                        prev_state = (cur_list_rev, cur_prefs_rev, _)
                    else:
                        version = await asyncio.to_thread(db.peer_data_version)
                        if version != prev_state:
                            await asyncio.to_thread(db.invalidate_peer_caches)
                            if self.runner._global_subscribers:
                                threads, windows, stamp = await asyncio.to_thread(snapshot)
                                self.runner.broadcast_global(dict(type='events_snapshot', threads=threads,
                                                                  context_windows=windows, version=stamp))
                            if ui_prefs_snapshot:
                                current_prefs = await asyncio.to_thread(ui_prefs_snapshot)
                                if current_prefs != last_ui_prefs:
                                    last_ui_prefs = current_prefs
                                    if self.runner._global_subscribers:
                                        self.runner.broadcast_global({'type': 'ui_prefs_updated',
                                                                      'ui_prefs': current_prefs})
                        prev_state = version
                    if time.monotonic() - heartbeat >= 20:
                        if self.dots is not None:
                            await asyncio.to_thread(self.dots.renew_leases)
                        if self.runner.active_count():
                            await asyncio.to_thread(db.touch_instance_leases)
                        heartbeat = time.monotonic()
                except Exception:
                    logging.exception('维护任务租约或刷新跨实例事件失败')

        initial = db.poll_peer_state() if use_watermarks else db.peer_data_version()
        self.maintenance = asyncio.create_task(maintain(initial))

    async def close(self, db):
        for task in (self.watch, self.maintenance):
            if task:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
        # 关闭时优雅停止事件触发器管理器（stop 兼容同步/协程两种实现）
        if self.event_mgr is not None:
            try:
                stop_result = self.event_mgr.stop()
                if inspect.isawaitable(stop_result):
                    await stop_result
            except Exception:
                logging.exception('关闭停止事件触发器管理器异常')
        try:
            await close_cli_pools()
        finally:
            db.clear_instance_leases()


def mount_control(app, control):
    app.state.drain = control

    @app.get('/internal/runtime-status')
    async def runtime_status():
        return control.status()

    @app.post('/internal/drain')
    async def drain(options: DrainOptions | None = None):
        return await control.begin(options or DrainOptions())
