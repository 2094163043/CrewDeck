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
from contextlib import closing
from copy import deepcopy
from pathlib import Path

import httpx
from pydantic import BaseModel, Field
from starlette.responses import JSONResponse

from . import config as _hub_config
from .config import EXIT_PROXY_PORT, HTTP_PORT, HUB_INSTANCE_ID, HUB_RUNTIME_DIR, HUB_SLOT
from .turn_control import close_cli_pools
from .acp_runtime import set_pool_draining

_IMPORTED_HUB_SLOT = HUB_SLOT


def _current_slot() -> str:
    """读取当前槽位，兼容模块常量注入与运行时环境变量切换。"""
    if HUB_SLOT != _IMPORTED_HUB_SLOT:
        return str(HUB_SLOT or "").strip().lower() or "single"
    return _hub_config.get_hub_slot()


def is_dual_slot() -> bool:
    """仅 blue/green 双槽启用跨槽租约与排空运维能力。"""
    return _current_slot() in ("blue", "green")


def _drain_log(level: int, message: str, *args, **kwargs) -> None:
    """单槽模式完全静默，双槽模式保持原有排空日志输出。"""
    if is_dual_slot():
        logging.log(level, message, *args, **kwargs)


def local_direct(peer, headers):
    return (peer in ('127.0.0.1', '::1') and 'x-tailai-admin-node' not in headers and 'x-crewdeck-admin-node' not in headers
            and 'x-forwarded-for' not in headers and 'x-real-ip' not in headers
            and not any(token.strip().lower() == 'cross-site'
                        for value in headers.getlist('sec-fetch-site') for token in value.split(',')))


CONTROL_TOKEN_HEADER = 'x-tailai-control-token'
CONTROL_TOKEN_ALT_HEADER = 'x-crewdeck-control-token'
# 主任务租约必须独立于界面/跨槽刷新，默认每 20 秒续租一次。
LEASE_HEARTBEAT_INTERVAL_SEC = 20.0
DENIED_CONTROL_CGROUPS = (
    'tailscaled.service', 'oracle-caddy.service', 'caddy.service',
    'podman-', 'libpod-', 'example-', 'roundcube.service',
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
    given = str(headers.get(CONTROL_TOKEN_ALT_HEADER) or headers.get(CONTROL_TOKEN_HEADER) or '').strip()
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
    has_token = (headers.get(CONTROL_TOKEN_ALT_HEADER) is not None or headers.get(CONTROL_TOKEN_HEADER) is not None)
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
    if kind == 'thread' and method == 'POST':
        if action in {'bypass-lock', 'reminder', 'pc-files/fetch'}:
            return True
        if re.fullmatch(r'relays/[^/]+/trigger-now', action):
            return True
    return bool(kind and (action.split('/')[0] in {
        'send', 'send-with-files', 'stop', 'steer', 'compact', 'exec', 'handoff', 'queue'
    } or action == 'messages' or action.endswith(('/regenerate', '/edit', '/fork'))))


class DrainOptions(BaseModel):
    grace_sec: float = Field(default=3, ge=0, allow_inf_nan=False)
    max_wait_sec: float | None = Field(default=None, ge=0, allow_inf_nan=False)


class _PeerProgressMap(dict):
    """兼容旧进度字典调用方式，同时携带运行状态顶层的待回答上报信息。"""

    def __init__(self, progress, pending_questions, pending_reported):
        super().__init__(progress)
        self.pending_questions = pending_questions
        self.pending_reported = pending_reported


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
        self.watch = self.maintenance = self.lease_heartbeat = None
        # 新主槽观察到的旧排空槽活跃会话进度；仅保存当前仍存活的外部租约。
        self._cross_slot_progress: dict[str, dict] = {}
        self._cross_slot_pending_questions: dict[str, dict] = {}
        # 区分新版本明确上报“无提问”和旧版本完全未上报，禁止把未知态覆盖成 False。
        self._cross_slot_pending_reported: dict[str, bool] = {}
        self._last_cross_slot_broadcast: dict[str, tuple[tuple, float]] = {}
        self._last_cross_slot_pending_broadcast: dict[str, tuple[tuple, float]] = {}

    def get_cross_slot_progress_map(self) -> dict[str, dict]:
        """返回外部活跃租约的合并进度浅拷贝，供侧栏快照避免重复探测对端。"""
        return {thread_id: dict(progress) for thread_id, progress in self._cross_slot_progress.items()}

    def is_cross_slot_thread(self, thread_id: str) -> bool:
        """判断会话是否仍有跨槽运行缓存，包括尚未产生进度的活跃租约。"""
        thread_id = str(thread_id or '')
        return thread_id in self._cross_slot_progress or thread_id in self._cross_slot_pending_reported

    def get_cross_slot_pending_questions_map(self) -> dict[str, dict]:
        """返回跨槽完整待回答载荷的深拷贝，全局广播不得直接使用该方法。"""
        return {thread_id: deepcopy(pending)
                for thread_id, pending in self._cross_slot_pending_questions.items()}

    def get_cross_slot_pending_question(self, thread_id: str) -> dict | None:
        """返回单会话跨槽完整待回答载荷，未上报或未提问时返回 None。"""
        pending = self._cross_slot_pending_questions.get(str(thread_id or ''))
        return deepcopy(pending) if isinstance(pending, dict) else None

    def get_cross_slot_pending_state(self, thread_id: str) -> dict | None:
        """返回单会话跨槽待回答标量与载荷；None 表示旧槽未上报该能力。"""
        thread_id = str(thread_id or '')
        if not self._cross_slot_pending_reported.get(thread_id):
            return None
        pending = self.get_cross_slot_pending_question(thread_id)
        progress = self._cross_slot_progress.get(thread_id) or {}
        count = progress.get('pending_question_count')
        mode = progress.get('pending_question_mode')
        if pending:
            count = len(pending.get('questions') or []) if count is None else count
            mode = pending.get('mode') if mode is None else mode
        return dict(awaiting_input=bool(pending or progress.get('awaiting_input')),
                    pending_question_count=int(count or 0),
                    pending_question_mode=mode,
                    pending_question=pending)

    @staticmethod
    def _pending_question_id(pending) -> str:
        if not isinstance(pending, dict):
            return ''
        return str(pending.get('id') or pending.get('question_id') or '')

    def get_cross_slot_pending_signature(self, thread_id: str | None = None) -> tuple:
        """返回跨槽待回答签名，纳入是否上报、标量与提问编号供详情和列表判重。"""
        if thread_id is not None:
            thread_id = str(thread_id)
            if not self.is_cross_slot_thread(thread_id):
                return ()
            reported = self._cross_slot_pending_reported.get(thread_id, False)
            pending = self._cross_slot_pending_questions.get(thread_id)
            progress = self._cross_slot_progress.get(thread_id) or {}
            count = progress.get('pending_question_count')
            mode = progress.get('pending_question_mode')
            if pending:
                count = len(pending.get('questions') or []) if count is None else count
                mode = pending.get('mode') if mode is None else mode
            return (reported, bool(pending or progress.get('awaiting_input')),
                    int(count or 0) if reported else None,
                    mode if reported else None, self._pending_question_id(pending))
        return tuple((tid, self.get_cross_slot_pending_signature(tid))
                     for tid in sorted(self._cross_slot_pending_reported))

    @staticmethod
    def _read_foreign_run_leases(db) -> list[dict]:
        """只读查找其它实例仍存活的主会话租约，并携带其本机回环 HTTP 端口。"""
        if not is_dual_slot():
            return []
        reader = getattr(db, '_reader', None)
        lease_live = getattr(db, '_lease_live', None)
        if not callable(reader) or not callable(lease_live):
            return []
        now = time.time()
        with closing(reader()) as conn:
            rows = conn.execute('SELECT * FROM active_run_leases').fetchall()
        return [dict(row) for row in rows
                if row['instance_id'] != HUB_INSTANCE_ID and lease_live(row, now, 120)]

    @staticmethod
    async def _fetch_peer_progress(client, lease) -> dict | None:
        """短超时读取对端运行状态；旧版本没有 thread_progress 时返回 None 触发 SQLite 降级。"""
        if not is_dual_slot():
            return None
        try:
            port = int(lease.get('http_port') or 0)
        except (TypeError, ValueError):
            return None
        if not 1 <= port <= 65535:
            return None
        headers = {}
        try:
            headers[CONTROL_TOKEN_HEADER] = ensure_control_token()
        except OSError:
            # 无令牌文件时仍允许本机直连读状态；对端安全策略会自行拒绝。
            pass
        try:
            response = await client.get(f'http://127.0.0.1:{port}/internal/runtime-status',
                                        headers=headers, timeout=0.4)
            response.raise_for_status()
            payload = response.json()
        except (httpx.HTTPError, OSError, ValueError, TypeError):
            return None
        progress = payload.get('thread_progress') if isinstance(payload, dict) else None
        if not isinstance(progress, dict):
            return None
        pending = payload.get('pending_questions')
        pending = pending if isinstance(pending, dict) else {}
        pending_reported = ('pending_questions' in payload
                            or any(isinstance(item, dict) and 'awaiting_input' in item
                                   for item in progress.values()))
        return _PeerProgressMap(progress, pending, pending_reported)

    async def _refresh_cross_slot_progress(self, db) -> None:
        """每轮合并对端实时进度与 SQLite 兜底，并按变化或约 2 秒节流广播。"""
        if not is_dual_slot():
            return
        try:
            leases = await asyncio.to_thread(self._read_foreign_run_leases, db)
        except Exception:
            # 租约表瞬时不可读时保留现有进度，避免每秒刷屏。
            _drain_log(logging.DEBUG, '跨槽活跃租约读取失败', exc_info=True)
            return
        if not leases:
            self._cross_slot_progress = {}
            self._cross_slot_pending_questions = {}
            self._cross_slot_pending_reported = {}
            self._last_cross_slot_broadcast = {}
            self._last_cross_slot_pending_broadcast = {}
            return
        foreign_ids = {str(lease.get('thread_id') or '') for lease in leases}
        foreign_ids.discard('')
        remote: dict[str, dict] = {}
        remote_pending: dict[str, dict] = {}
        remote_pending_reported: dict[str, bool] = {}
        # 同一旧槽的多个会话共享一次运行状态请求，避免会话数放大轮询压力。
        peers = {}
        peer_thread_ids = {}
        for lease in leases:
            key = (str(lease.get('instance_id') or ''), str(lease.get('http_port') or ''))
            peers.setdefault(key, lease)
            peer_thread_ids.setdefault(key, set()).add(str(lease.get('thread_id') or ''))
        async with httpx.AsyncClient(trust_env=False, timeout=0.4) as client:
            responses = await asyncio.gather(*[
                self._fetch_peer_progress(client, lease) for lease in peers.values()
            ], return_exceptions=True)
        for key, response in zip(peers, responses):
            if not isinstance(response, dict):
                continue
            pending_reported = bool(getattr(response, 'pending_reported', False))
            pending_map = getattr(response, 'pending_questions', {})
            pending_map = pending_map if isinstance(pending_map, dict) else {}
            # 能力标记属于整个旧槽；尚无进度条目的活跃租约也不能误判为未上报。
            for thread_id in peer_thread_ids[key]:
                if thread_id:
                    remote_pending_reported[thread_id] = pending_reported
            for thread_id, progress in response.items():
                if str(thread_id) in foreign_ids and isinstance(progress, dict):
                    remote[str(thread_id)] = dict(progress)
                    remote_pending_reported[str(thread_id)] = pending_reported
            # 顶层载荷可能先于 thread_progress 到达，按活跃租约单独缓存。
            for thread_id, pending in pending_map.items():
                thread_id = str(thread_id)
                if thread_id in foreign_ids and isinstance(pending, dict):
                    remote_pending[thread_id] = deepcopy(pending)
                    remote_pending_reported[thread_id] = True
        missing = sorted(foreign_ids - remote.keys())
        fallback: dict[str, dict] = {}
        fallback_ok = not missing
        if missing:
            snapshot_fn = getattr(db, 'get_live_thread_progress_snapshots', None)
            if callable(snapshot_fn):
                try:
                    fallback = await asyncio.to_thread(snapshot_fn, missing) or {}
                    fallback_ok = True
                except Exception:
                    # 对端不可达且数据库瞬时读取失败时保留现有缓存，不刷屏报错。
                    _drain_log(logging.DEBUG, '跨槽实时进度 SQLite 降级读取失败', exc_info=True)
                    fallback = {}
        current = {}
        current_pending = {}
        current_pending_reported = {}
        for thread_id in foreign_ids:
            progress = remote.get(thread_id) or fallback.get(thread_id)
            if isinstance(progress, dict) and progress:
                current[thread_id] = dict(progress, running=True)
            elif thread_id in self._cross_slot_progress:
                # 只有本轮确实读取失败时才沿用旧值；成功但无进度说明会话尚未产出消息。
                if thread_id in missing and not fallback_ok:
                    current[thread_id] = dict(self._cross_slot_progress[thread_id], running=True)
            if thread_id in remote_pending_reported:
                current_pending_reported[thread_id] = remote_pending_reported[thread_id]
                pending = remote_pending.get(thread_id)
                if isinstance(pending, dict):
                    current_pending[thread_id] = deepcopy(pending)
            elif thread_id in missing and not fallback_ok:
                # 读取失败时沿用上一次明确上报能力，避免瞬时网络抖动抹掉待回答状态。
                current_pending_reported[thread_id] = self._cross_slot_pending_reported.get(thread_id, False)
                pending = self._cross_slot_pending_questions.get(thread_id)
                if isinstance(pending, dict):
                    current_pending[thread_id] = deepcopy(pending)
            else:
                # 对端不可达且已走 SQLite 降级，或对端明确不支持新字段时标记为未上报。
                current_pending_reported[thread_id] = False
        self._cross_slot_progress = current
        self._cross_slot_pending_questions = current_pending
        self._cross_slot_pending_reported = current_pending_reported
        now = time.monotonic()
        active_broadcasts = {}
        active_pending_broadcasts = {}

        def broadcast_pending(thread_id):
            pending_state = self.get_cross_slot_pending_state(thread_id) or {}
            pending_signature = self.get_cross_slot_pending_signature(thread_id)
            previous_pending = self._last_cross_slot_pending_broadcast.get(thread_id)
            if (current_pending_reported.get(thread_id)
                    and (previous_pending is None or previous_pending[0] != pending_signature)):
                # 只广播侧栏标量；完整提问对象仅供详情按需读取，避免全局事件膨胀。
                light = dict(type='thread_state', thread_id=thread_id,
                             thread=dict(id=thread_id, running=True,
                                         awaiting_input=pending_state.get('awaiting_input', False),
                                         pending_question_count=pending_state.get('pending_question_count', 0),
                                         pending_question_mode=pending_state.get('pending_question_mode')))
                self.runner.broadcast_global(light)
                active_pending_broadcasts[thread_id] = pending_signature, now
            elif previous_pending is not None:
                active_pending_broadcasts[thread_id] = previous_pending

        for thread_id, progress in self._cross_slot_progress.items():
            pending_state = self.get_cross_slot_pending_state(thread_id) or {}
            pending = pending_state.get('pending_question')
            signature = (progress.get('phase'), progress.get('tokens'), progress.get('subagent_count'),
                         progress.get('awaiting_input'), progress.get('pending_question_count'),
                         progress.get('pending_question_mode'), self._pending_question_id(pending))
            previous = self._last_cross_slot_broadcast.get(thread_id)
            if previous is None or previous[0] != signature or now - previous[1] >= 2.0:
                payload = dict(progress, type='thread_progress', thread_id=thread_id, running=True)
                self.runner.broadcast_global(payload)
                active_broadcasts[thread_id] = signature, now
            else:
                active_broadcasts[thread_id] = previous
            broadcast_pending(thread_id)
        # 提问可能先于首条进度载荷到达，这类活跃租约仍需推送轻量待回答状态。
        for thread_id in current_pending_reported.keys() - self._cross_slot_progress.keys():
            broadcast_pending(thread_id)
        self._last_cross_slot_broadcast = active_broadcasts
        self._last_cross_slot_pending_broadcast = active_pending_broadcasts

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
        get_progress = getattr(self.runner, 'get_live_progress_map', None)
        thread_progress = get_progress() if callable(get_progress) else {}
        get_pending = getattr(self.runner, 'get_pending_questions_map', None)
        pending_questions = get_pending() if callable(get_pending) else {}
        return dict(slot=_current_slot(), instance_id=HUB_INSTANCE_ID, pid=os.getpid(), http_port=HTTP_PORT,
                    exit_proxy_port=EXIT_PROXY_PORT, started_at=self.started_at, draining=self.draining,
                    active_thread_ids=sorted(active), queued_thread_ids=sorted(queued),
                    paused_queue_thread_ids=sorted(tid for tid in queued if self.runner.is_queue_paused(tid)),
                    active_pc_session_ids=sorted(pcs), active_count=len(active | queued) + len(pcs) + anonymous,
                    thread_progress=thread_progress if isinstance(thread_progress, dict) else {},
                    pending_questions=pending_questions if isinstance(pending_questions, dict) else {})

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
                return JSONResponse({'error': '实例正在排空'}, status_code=503, headers={'X-CrewDeck-Draining': '1', 'X-TailAI-Draining': '1'})
        self.pending[owner] += 1
        try:
            return await call_next(request)
        finally:
            self.pending[owner] -= 1
            if not self.pending[owner]:
                del self.pending[owner]

    async def begin(self, options):
        if self.draining:
            return self.status()
        self.draining = True
        # 进入排空立即禁止预启动，并让运行结束的连接直接关闭而不回池。
        try:
            set_pool_draining(True)
        except Exception:
            _drain_log(logging.ERROR, '排空设置常驻池 draining 标记异常', exc_info=True)
        try:
            # 先统一停止扩展注册表；已登记其中的 checkin 不重复停止。
            if self.extensions is not None:
                try:
                    await self.extensions.stop_all()
                except Exception:
                    _drain_log(logging.ERROR, '排空停止引擎扩展异常', exc_info=True)
            if self.checkin is not None and not self.checkin_registered():
                try:
                    await self.checkin.stop()
                except Exception:
                    _drain_log(logging.ERROR, '排空停止 WorkBuddy 签到管理器异常', exc_info=True)
            # 进入蓝绿排空后立即停止旧槽抢占新的常驻主动任务。
            if self.dots is not None:
                try:
                    await self.dots.stop()
                except Exception:
                    _drain_log(logging.ERROR, '排空停止常驻主动任务管理器异常', exc_info=True)
            # 进入蓝绿排空后立即停止事件触发器轮询：排空期间不再发起新一轮检查。
            if self.event_mgr is not None:
                try:
                    stop_result = self.event_mgr.stop()
                    if inspect.isawaitable(stop_result):
                        await stop_result
                except Exception:
                    _drain_log(logging.ERROR, '排空停止事件触发器轮询异常', exc_info=True)
            if self.bridge is not None and hasattr(self.bridge, 'close_idle_agent_sockets'):
                try:
                    await self.bridge.close_idle_agent_sockets()
                except Exception:
                    _drain_log(logging.ERROR, '排空关闭空闲外设套接字异常', exc_info=True)
            try:
                await close_cli_pools()
            except Exception:
                _drain_log(logging.ERROR, '排空关闭 CLI 连接池异常', exc_info=True)
        finally:
            # 任何停止步骤失败都不能让实例卡死在半排空状态；重复 begin 不覆盖既有监听。
            if self.watch is None:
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
                try:
                    await self.bridge.close_idle_agent_sockets()
                except Exception:
                    # 监听器必须继续判断活跃数并触发退出，不能被外设清理异常杀死。
                    _drain_log(logging.DEBUG, '排空监听关闭空闲外设套接字失败', exc_info=True)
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

        async def lease_heartbeat():
            """独立续租主任务；Dots 或主任务续租单点失败均不得终止心跳循环。"""
            while True:
                await asyncio.sleep(LEASE_HEARTBEAT_INTERVAL_SEC)
                if self.dots is not None:
                    try:
                        await asyncio.to_thread(self.dots.renew_leases)
                    except Exception:
                        logging.exception('Dots 租约续租失败')
                try:
                    if self.runner.active_count():
                        await asyncio.to_thread(db.touch_instance_leases)
                except Exception:
                    logging.exception('主任务实例租约续租失败')

        async def maintain(initial_state):
            # 记录最近一次已广播的界面偏好，避免版本变化但偏好未变时重复推送。
            last_ui_prefs = None
            if ui_prefs_snapshot:
                try:
                    last_ui_prefs = await asyncio.to_thread(ui_prefs_snapshot)
                except Exception:
                    logging.exception('初始化界面偏好快照失败')
            prev_state = initial_state
            while True:
                await asyncio.sleep(1)
                refresh_snapshot = False
                refresh_prefs = False
                # 阶段 1：只读取对端水位；读取失败不影响后续各刷新阶段。
                try:
                    if use_watermarks:
                        cur_list_rev, cur_prefs_rev, _ = await asyncio.to_thread(db.poll_peer_state)
                        prev_list_rev, prev_prefs_rev, _ = prev_state
                        refresh_snapshot = (cur_list_rev != prev_list_rev
                                           or cur_prefs_rev != prev_prefs_rev)
                        refresh_prefs = cur_prefs_rev != prev_prefs_rev
                        prev_state = (cur_list_rev, cur_prefs_rev, _)
                    else:
                        version = await asyncio.to_thread(db.peer_data_version)
                        if version != prev_state:
                            await asyncio.to_thread(db.invalidate_peer_caches)
                            refresh_snapshot = True
                            refresh_prefs = True
                        prev_state = version
                except Exception:
                    logging.exception('维护任务读取跨实例事件水位失败')
                # 阶段 2：会话列表快照。
                if refresh_snapshot:
                    try:
                        if self.runner._global_subscribers:
                            threads, windows, stamp = await asyncio.to_thread(snapshot)
                            self.runner.broadcast_global(dict(type='events_snapshot', threads=threads,
                                                              context_windows=windows, version=stamp))
                    except Exception:
                        logging.exception('维护任务刷新会话列表快照失败')
                # 阶段 3：界面偏好；与快照分开保护，任一方持续失败都不能阻断另一方。
                if refresh_prefs and ui_prefs_snapshot:
                    try:
                        current_prefs = await asyncio.to_thread(ui_prefs_snapshot)
                        if current_prefs != last_ui_prefs:
                            last_ui_prefs = current_prefs
                            if self.runner._global_subscribers:
                                self.runner.broadcast_global({'type': 'ui_prefs_updated',
                                                              'ui_prefs': current_prefs})
                    except Exception:
                        logging.exception('维护任务刷新界面偏好失败')
                # 阶段 4：旧排空槽进度同步（仅双槽蓝绿模式执行，单槽保持静默跳过）。
                if is_dual_slot():
                    try:
                        await self._refresh_cross_slot_progress(db)
                    except Exception:
                        _drain_log(logging.ERROR, '维护任务同步跨槽进度失败', exc_info=True)

        initial = db.poll_peer_state() if use_watermarks else db.peer_data_version()
        self.maintenance = asyncio.create_task(maintain(initial))
        self.lease_heartbeat = asyncio.create_task(lease_heartbeat(), name='instance-lease-heartbeat')

    async def close(self, db):
        for task in (self.watch, self.maintenance, self.lease_heartbeat):
            if task:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
                except Exception:
                    _drain_log(logging.ERROR, '排空后台任务关闭异常', exc_info=True)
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
