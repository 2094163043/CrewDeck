"""ACP 公共传输、连接池与会话运行时。

第一层只依赖标准库和平台工具，可替换各引擎私有的 stdio 连接实现；
第二层用单一读取循环分发 JSON-RPC 帧，引擎通过选项和钩子保留协议差异。
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import inspect
import json
import os
import re
import signal
import sys
import threading
import time
import weakref
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

from fastapi import HTTPException

from . import cli_platform
from . import config as hub_config
from .attachments import image_paths
from .turn_control import TURN_CTX_FILE_ENV, TURN_TOKEN_ENV, TurnContextFile

DEFAULT_STDERR_LIMIT = 16 * 1024
READ_LIMIT = 16 * 1024 * 1024


class ProtocolError(RuntimeError):
    """JSON-RPC 或 ACP 协议错误，可携带服务端错误码与数据。"""

    def __init__(self, message: str, code: Any = None, data: Any = None):
        super().__init__(message)
        self.code = code
        self.data = data


class SetupFailed(Exception):
    """借用连接在握手阶段失效，连接池可以换新连接重试一次。"""


# 保留旧模块的异常元组导出契约；取消异常不属于可重试的连接错误。
_IO_ERRORS = (OSError, ValueError, RuntimeError, KeyError, TypeError, asyncio.TimeoutError, HTTPException)
_ProtocolError = ProtocolError
_SetupFailed = SetupFailed


def _error_text(error: BaseException) -> str:
    return str(getattr(error, 'detail', '') or error or '原生协议连接异常')


def hash_pool_key(*parts) -> str:
    """把池键材料统一哈希为 SHA-256 hex，池与日志只保存哈希值，绝不保留 env 原文。"""
    normalized = []
    for part in parts:
        if isinstance(part, bytes):
            normalized.append({'__bytes__': part.hex()})
        elif isinstance(part, Mapping):
            normalized.append({str(key): part[key] for key in sorted(part, key=str)})
        elif isinstance(part, (list, tuple)):
            normalized.append([str(item) if not isinstance(item, (dict, list, tuple, bytes)) else item
                               for item in part])
        else:
            normalized.append(part)
    payload = json.dumps(normalized, ensure_ascii=False, sort_keys=True, default=str, separators=(',', ':'))
    return hashlib.sha256(payload.encode('utf-8')).hexdigest()


def _read_proc_stat_fields(pid: int):
    """读取 /proc/<pid>/stat 的 state/ppid/pgrp/session；解析异常返回 None。"""
    raw = Path(f'/proc/{pid}/stat').read_text(encoding='utf-8', errors='replace')
    end = raw.rfind(')')
    if end < 0:
        raise ValueError('invalid proc stat')
    fields = raw[end + 1:].split()
    if len(fields) < 20 or len(fields[0]) != 1:
        raise ValueError('invalid proc stat fields')
    return fields[0], int(fields[1]), int(fields[2]), int(fields[3])


def find_descendant_pids(root_pid: int, pgid: int | None = None, sid: int | None = None) -> tuple[bool, set[int]]:
    """枚举 root_pid 的全部后代以及同 pgid/sid 残留进程。

    返回 (verified, pids)：/proc 不可读或任何解析异常返回 (False, set()) 表示无法确认。
    root_pid 本体不计入残留集合。
    """
    if not isinstance(root_pid, int) or isinstance(root_pid, bool) or root_pid <= 1:
        return False, set()
    if not sys.platform.startswith('linux'):
        return False, set()
    try:
        entries = [entry for entry in Path('/proc').iterdir() if entry.name.isdecimal()]
    except (OSError, ValueError):
        return False, set()
    if not entries:
        return False, set()
    stats: dict[int, tuple[str, int, int, int]] = {}
    for entry in entries:
        pid = int(entry.name)
        try:
            stats[pid] = _read_proc_stat_fields(pid)
        except FileNotFoundError:
            # 进程在扫描瞬间退出，不视为 /proc 不可读。
            continue
        except (OSError, ValueError, IndexError, UnicodeError, TypeError):
            return False, set()
    root = stats.get(root_pid)
    if root is None:
        # 常驻进程已退出时不存在任何后代；调用方会另行检查进程健康态。
        return True, set()
    root_pgid = root[2] if pgid is None else int(pgid)
    root_sid = root[3] if sid is None else int(sid)
    children: dict[int, list[int]] = {}
    for pid, (state, ppid, _pgrp, _sid) in stats.items():
        children.setdefault(ppid, []).append(pid)
    found: set[int] = set()
    pending = [root_pid]
    seen = {root_pid}
    while pending:
        parent = pending.pop()
        for child in children.get(parent, ()):
            if child in seen:
                continue
            seen.add(child)
            pending.append(child)
            found.add(child)
    for pid, (state, _ppid, pgrp, sid_value) in stats.items():
        if pid == root_pid or pid == os.getpid():
            continue
        if (root_pgid and pgrp == root_pgid) or (root_sid and sid_value == root_sid):
            found.add(pid)
    # 过滤已退出/僵尸进程；只报告仍可能继续工作的残留。
    live = set()
    for pid in found:
        info = stats.get(pid)
        if info is None or info[0] == 'Z':
            continue
        live.add(pid)
    return True, live


def _protected_pid_chain() -> set[int]:
    protected = {os.getpid()}
    pid = os.getpid()
    while pid and pid not in protected - {os.getpid()}:
        try:
            info = _read_proc_stat_fields(pid)
        except Exception:
            break
        parent = info[1]
        if not parent or parent in protected:
            break
        protected.add(parent)
        pid = parent
    return protected


def scan_turn_token_pids(tokens: Iterable[str], *, exclude: Iterable[int] = ()) -> set[int]:
    """扫描 /proc/<pid>/environ，找出带任一历史 turn token 的残留进程。"""
    wanted = {str(token) for token in (tokens or ()) if token}
    if not wanted:
        return set()
    if not sys.platform.startswith('linux'):
        return set()
    markers = set()
    for token in wanted:
        for env_name in (TURN_TOKEN_ENV, 'CREWDECK_TURN_TOKEN'):
            markers.add(os.fsencode(f'{env_name}={token}'))
    protected = _protected_pid_chain() | {int(pid) for pid in (exclude or ()) if isinstance(pid, int)}
    try:
        uid = os.geteuid()
        entries = list(Path('/proc').iterdir())
    except OSError:
        return set()
    matches: set[int] = set()
    for entry in entries:
        if not entry.name.isdecimal():
            continue
        pid = int(entry.name)
        if pid in protected:
            continue
        try:
            if entry.stat().st_uid != uid:
                continue
            environ = (entry / 'environ').read_bytes().split(b'\0')
        except (FileNotFoundError, PermissionError, ProcessLookupError, OSError):
            continue
        if markers.intersection(environ):
            matches.add(pid)
    return matches


def _record_conn_turn_token(conn, env) -> None:
    """把本轮 turn token 记入连接历史，供停止后覆盖全部历史残留扫描。"""
    if not isinstance(env, Mapping):
        return
    tokens = getattr(conn, 'used_turn_tokens', None)
    if tokens is None:
        tokens = set()
        try:
            conn.used_turn_tokens = tokens
        except Exception:
            return
    for key in (TURN_TOKEN_ENV, 'CREWDECK_TURN_TOKEN'):
        value = str(env.get(key) or '').strip()
        if value:
            tokens.add(value)


class PoolCapacityError(RuntimeError):
    """当前槽常驻进程总数已达 CLI_POOL_MAX_TOTAL 上限。"""


class PoolDrainingError(RuntimeError):
    """实例排空期间拒绝预启动或新增常驻进程。"""


class GlobalPoolCoordinator:
    """跨引擎统一统计与淘汰当前槽常驻进程（空闲 + 借出运行 + 启动中）。"""

    def __init__(self):
        self._pools: weakref.WeakSet = weakref.WeakSet()
        self._starting: dict[int, dict[str, Any]] = {}
        self._token_seq = 0
        self._draining = False
        self._locks: dict[int, asyncio.Lock] = {}
        self._state_lock = threading.RLock()

    def _get_lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        key = id(loop)
        lock = self._locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[key] = lock
        return lock

    def register_pool(self, pool) -> None:
        with self._state_lock:
            self._pools.add(pool)

    def unregister_pool(self, pool) -> None:
        with self._state_lock:
            self._pools.discard(pool)

    @property
    def draining(self) -> bool:
        return self._draining

    def set_draining(self, value: bool) -> None:
        with self._state_lock:
            self._draining = bool(value)

    def starting_count(self) -> int:
        with self._state_lock:
            return len(self._starting)

    def total_processes(self) -> int:
        total = self.starting_count()
        for pool in list(self._pools):
            try:
                total += int(pool.process_count())
            except Exception:
                continue
        return total

    def _idle_candidates(self):
        candidates = []
        for pool in list(self._pools):
            for conn, entry in list(getattr(pool, 'entries', {}).items()):
                last_used = entry[3] if len(entry) > 3 else 0.0
                candidates.append((float(last_used), id(pool), pool, conn))
        candidates.sort(key=lambda item: (item[0], item[1]))
        return candidates

    async def evict_oldest_idle(self) -> bool:
        for _ts, _pid, pool, conn in self._idle_candidates():
            if conn in getattr(pool, 'entries', {}):
                await pool.discard(conn)
                return True
        return False

    async def evict_idle_to_fit(self, *, limit: int | None = None) -> None:
        cap = max(1, int(limit if limit is not None else hub_config.CLI_POOL_MAX_TOTAL))
        while self.total_processes() >= cap:
            if not await self.evict_oldest_idle():
                break

    async def reserve_starting(self, *, kind: str = 'run') -> int:
        async with self._get_lock():
            if kind == 'prewarm' and self._draining:
                raise PoolDrainingError('draining')
            if self._draining and kind == 'prewarm':
                raise PoolDrainingError('draining')
            cap = max(1, int(hub_config.CLI_POOL_MAX_TOTAL))
            while self.total_processes() >= cap:
                if not await self.evict_oldest_idle():
                    raise PoolCapacityError('常驻进程已达上限')
            with self._state_lock:
                self._token_seq += 1
                token = self._token_seq
                self._starting[token] = {'kind': kind, 'created_at': time.monotonic()}
                return token

    def release_starting(self, token: int | None) -> None:
        if token is None:
            return
        with self._state_lock:
            self._starting.pop(token, None)

    def reset(self) -> None:
        with self._state_lock:
            self._starting.clear()
            self._draining = False
        self._locks.clear()


POOL_COORDINATOR = GlobalPoolCoordinator()


def set_pool_draining(value: bool) -> None:
    """设置当前槽 draining 标记：拒绝预启动且运行结束连接不再回池。"""
    POOL_COORDINATOR.set_draining(value)


def is_pool_draining() -> bool:
    return POOL_COORDINATOR.draining


@dataclass(frozen=True)
class PoolAdapterSpec:
    """常驻 ACP 适配器的声明式注册信息。

    运行时只依赖这里声明的入口，无需导入具体引擎模块；同一 adapter_id
    重复注册会替换旧声明，便于模块重载并保证注册表只有一个关闭入口。
    """

    adapter_id: str
    engines: tuple[str, ...]
    run_fn: Callable[..., Any]
    prewarm_fn: Callable[..., Any] | None = None
    close_fn: Callable[..., Any] | None = None
    supports_pool: bool = True

    def __post_init__(self) -> None:
        adapter_id = str(self.adapter_id or '').strip()
        if not adapter_id:
            raise ValueError('adapter_id 不能为空')
        engines = (self.engines,) if isinstance(self.engines, str) else tuple(self.engines or ())
        object.__setattr__(self, 'adapter_id', adapter_id)
        object.__setattr__(self, 'engines', tuple(str(engine) for engine in engines if str(engine)))


def resolve_live_callable(fn):
    """优先返回函数在所属模块中的最新可调用绑定，兼容 monkeypatch 与模块重载。"""
    module_name = getattr(fn, '__module__', None)
    name = getattr(fn, '__name__', None)
    if module_name and name:
        module = sys.modules.get(module_name)
        live_fn = getattr(module, name, None) if module is not None else None
        if callable(live_fn):
            return live_fn
    return fn


# 声明顺序即迭代顺序；注册表只保存函数引用，不持有引擎配置或进程。
POOL_ADAPTERS: dict[str, PoolAdapterSpec] = {}


def register_pool_adapter(spec: PoolAdapterSpec) -> PoolAdapterSpec:
    """注册（或替换）一个常驻适配器声明。"""
    if not isinstance(spec, PoolAdapterSpec):
        raise TypeError('spec 必须是 PoolAdapterSpec')
    POOL_ADAPTERS[spec.adapter_id] = spec
    return spec


def get_pool_adapter(adapter_id: str) -> PoolAdapterSpec | None:
    """按适配器 id 查询声明；未注册返回 None。"""
    return POOL_ADAPTERS.get(str(adapter_id or '').strip())


def iter_pool_adapters() -> tuple[PoolAdapterSpec, ...]:
    """返回注册表快照，避免调用方迭代时修改全局注册表。"""
    return tuple(POOL_ADAPTERS.values())


async def close_all_registered_pools() -> None:
    """逐一关闭已注册常驻池；单个适配器关闭失败不阻断其它适配器。"""
    for spec in iter_pool_adapters():
        if not spec.supports_pool or spec.close_fn is None:
            continue
        try:
            await _maybe_await(resolve_live_callable(spec.close_fn)())
        except Exception:
            # 关闭是尽力而为：其它引擎仍必须获得回收机会，调用方负责后续重试。
            continue


async def _close_prewarm_connection(conn) -> None:
    """预热失败/取消时释放已经交接的连接，且不覆盖原始异常。"""
    if conn is None:
        return
    try:
        await _maybe_await(conn.aclose())
    except Exception:
        pass


async def prewarm_with_spec(*, pool, key, spawn_and_init_fn) -> dict[str, Any]:
    """协调一次声明式预热：占位、spawn/init、释放占位、排空检查、回池。

    ``spawn_and_init_fn`` 必须返回已完成握手且可由协调器持有的连接；若它
    在返回前失败，应由该回调关闭自己已创建的半初始化连接。协调器保证所有
    已接管连接在排空、回池失败或取消时都被关闭，并始终释放启动占位。
    """
    if is_pool_draining():
        return {'ok': True, 'prewarmed': False, 'reason': 'draining'}
    if pool.has_idle(key):
        return {'ok': True, 'prewarmed': False, 'reason': 'already_warm'}
    token = None
    try:
        token = await POOL_COORDINATOR.reserve_starting(kind='prewarm')
    except PoolDrainingError:
        return {'ok': True, 'prewarmed': False, 'reason': 'draining'}
    except PoolCapacityError:
        return {'ok': True, 'prewarmed': False, 'reason': 'pool_full'}

    conn = None
    try:
        try:
            conn = await _maybe_await(spawn_and_init_fn())
        except Exception:
            return {'ok': True, 'prewarmed': False, 'reason': 'prewarm_failed'}
        # 进程已进入稳定状态，先归还全局“启动中”占位，再决定回池或关闭。
        POOL_COORDINATOR.release_starting(token)
        token = None
        try:
            if is_pool_draining():
                await conn.aclose()
                return {'ok': True, 'prewarmed': False, 'reason': 'draining'}
            await pool.put(key, conn)
            return {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
        except asyncio.CancelledError:
            await _close_prewarm_connection(conn)
            raise
        except Exception:
            await _close_prewarm_connection(conn)
            return {'ok': True, 'prewarmed': False, 'reason': 'prewarm_failed'}
    finally:
        if token is not None:
            POOL_COORDINATOR.release_starting(token)


def _active_connection_registry() -> dict[int, Any]:
    global _CONNECTIONS_BY_PID
    return _CONNECTIONS_BY_PID


_CONNECTIONS_BY_PID: dict[int, Any] = {}


def register_connection_pid(conn, pid) -> None:
    if isinstance(pid, int) and pid > 0:
        _CONNECTIONS_BY_PID[pid] = conn


def unregister_connection_pid(conn, pid=None) -> None:
    if isinstance(pid, int):
        if _CONNECTIONS_BY_PID.get(pid) is conn:
            _CONNECTIONS_BY_PID.pop(pid, None)
        return
    for key, value in list(_CONNECTIONS_BY_PID.items()):
        if value is conn:
            _CONNECTIONS_BY_PID.pop(key, None)


def connection_for_pid(pid) -> Any:
    try:
        return _CONNECTIONS_BY_PID.get(int(pid))
    except (TypeError, ValueError):
        return None


async def _maybe_await(value):
    if inspect.isawaitable(value):
        return await value
    return value


async def terminate_process_group(
    proc,
    *,
    grace: float = 1.0,
    term_timeout: float = 1.0,
    kill_timeout: float = 2.0,
    close_stdin: bool = True,
    drain_stdout: bool = True,
    force_group_cleanup: bool = True,
    group_id: int | None = None,
) -> dict[str, Any]:
    """安全关闭子进程及其进程组，返回退出码和实际采取的终止手段。"""
    result = {'returncode': -1, 'terminated_by_client': False, 'signals': []}
    pid = group_id if group_id is not None else getattr(proc, 'pid', None)
    windows = cli_platform.is_windows_platform()
    own_group = bool(pid and not windows and hasattr(os, 'getpgrp') and pid != os.getpgrp())

    def signal_group(sig):
        if not own_group:
            return False
        try:
            os.killpg(pid, sig)
            result['signals'].append(sig)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return False

    def kill_proc():
        try:
            proc.kill()
            result['terminated_by_client'] = True
        except (ProcessLookupError, RuntimeError, AttributeError):
            pass

    async def wait(seconds):
        try:
            await asyncio.wait_for(proc.wait(), max(0.0, seconds))
            return True
        except asyncio.TimeoutError:
            return False

    if close_stdin:
        try:
            if proc.stdin is not None and not proc.stdin.is_closing():
                proc.stdin.close()
                await proc.stdin.wait_closed()
        except (AttributeError, OSError, RuntimeError, ValueError):
            pass
    stdout_task = None
    if drain_stdout and getattr(proc, 'stdout', None) is not None:
        stdout_task = asyncio.create_task(_drain_stream(proc.stdout))
    try:
        if not await wait(grace):
            if not windows:
                signal_group(signal.SIGTERM)
            if proc.returncode is None:
                result['terminated_by_client'] = True
                try:
                    proc.terminate()
                except (ProcessLookupError, RuntimeError, AttributeError):
                    pass
            if not await wait(term_timeout):
                if not windows:
                    signal_group(signal.SIGKILL)
                kill_proc()
                await wait(kill_timeout)
        # 即使直接子进程已经退出，也必须补杀仍存活的工具或终端后代。
        if force_group_cleanup and not windows:
            signal_group(signal.SIGKILL)
    finally:
        result['returncode'] = getattr(proc, 'returncode', None)
        if result['returncode'] is None:
            result['returncode'] = -1
        if stdout_task is not None:
            stdout_task.cancel()
            await asyncio.gather(stdout_task, return_exceptions=True)
    return result


async def _drain_stream(stream):
    while True:
        try:
            chunk = await stream.read(65536)
        except (AttributeError, ValueError, OSError):
            return
        if not chunk:
            return


class StdioConnection:
    """线程安全写入、单读取循环兼容的 ACP NDJSON 连接。"""

    def __init__(self, proc, *args, on_ended=None, stderr_limit=DEFAULT_STDERR_LIMIT):
        # 兼容旧连接子类 spawn(..., permission) 等额外位置参数。
        self.turn_ctx = None
        self.proc = proc
        self.serial = 0
        self._closed = False
        self._ended = False
        self._reusable_override = None
        self._write_error = None
        self._flush_task = None
        self._write_lock = threading.RLock()
        self._read_lock = asyncio.Lock()
        self._send_lock = asyncio.Lock()
        self._close_lock = asyncio.Lock()
        self._stderr = bytearray()
        self.stderr_limit = max(0, int(stderr_limit))
        self._on_ended = on_ended
        self.end_callback = on_ended
        self._loop = asyncio.get_running_loop()
        self.request_handler = None
        # 会话运行时显式拥有反向请求分发；传输层不再靠哨兵猜测当前归属。
        self.request_dispatcher = None
        self.notification_handler = None
        self.session_id = None
        self.session_title = ''
        self.capabilities = {}
        self.available_commands = []
        self.config_options = {}
        # S5：记录该常驻连接历史上用过的全部 turn token，停止时统一扫描残留。
        self.used_turn_tokens: set[str] = set()
        self._stop_reusable = False
        self._stderr_task = asyncio.create_task(self._drain(self.proc.stderr))
        register_connection_pid(self, getattr(self.proc, 'pid', None))

    @property
    def alive(self):
        return not self._closed and self.proc.returncode is None and self._write_error is None

    def is_alive(self):
        return self.alive

    @staticmethod
    async def _drain_stderr(stream=None, sink=None):
        return await _drain_stream(stream)

    async def _drain(self, stream):
        while True:
            chunk = await stream.read(4096)
            if not chunk:
                return
            if isinstance(chunk, str):
                chunk = chunk.encode('utf-8', errors='replace')
            self._stderr.extend(chunk)
            if len(self._stderr) > self.stderr_limit:
                del self._stderr[:len(self._stderr) - self.stderr_limit]

    @classmethod
    async def spawn(cls, argv, env, preexec, workspace, *args, **kwargs):
        """启动独立进程组；兼容旧版 spawn 的全部位置参数。"""
        turn_ctx = TurnContextFile()
        try:
            turn_ctx.write_from_env(env)
            spawn_env = {**env, TURN_CTX_FILE_ENV: str(turn_ctx.path)}
            options = dict(cli_platform.subprocess_kwargs())
            if not cli_platform.is_windows_platform():
                if preexec is None or preexec is getattr(os, 'setsid', None):
                    options['start_new_session'] = True
                else:
                    def process_session():
                        preexec()
                        if os.getpgrp() != os.getpid():
                            os.setsid()
                    options['preexec_fn'] = process_session
            proc = await asyncio.create_subprocess_exec(
                *cli_platform.prepare_subprocess_command(argv, env=spawn_env), cwd=workspace, env=spawn_env,
                limit=READ_LIMIT, **options,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            conn = cls(proc, *args, **kwargs)
            conn.turn_ctx = turn_ctx
            _record_conn_turn_token(conn, env)
            return conn
        except BaseException:
            turn_ctx.close()
            raise

    def refresh_turn_context(self, env):
        _record_conn_turn_token(self, env)
        if self.turn_ctx is not None:
            self.turn_ctx.write_from_env(env)

    def mark_ended(self):
        """显式结束本轮状态；被标记的连接不再允许归还池。"""
        if self._ended:
            return
        self._ended = True
        self._reusable_override = False
        if self.turn_ctx is not None:
            self.turn_ctx.mark_ended()
        callback = self._on_ended or self.end_callback
        if callable(callback):
            try:
                value = callback(self)
                if inspect.isawaitable(value):
                    try:
                        asyncio.get_running_loop().create_task(value)
                    except RuntimeError:
                        # 无事件循环时无法等待异步回调，关闭其协程避免泄漏。
                        value.close()
            except Exception:
                pass

    @property
    def ended(self):
        return self._ended

    @property
    def reusable(self):
        if self._ended:
            return False
        if self._reusable_override is not None:
            return self._reusable_override and self.alive
        return self.alive

    @reusable.setter
    def reusable(self, value):
        # 停止后默认收紧为 False；仅 S5 校验通过时显式放宽，且仍要求进程存活。
        if not value:
            self._reusable_override = False
        elif self.alive and not self._ended:
            self._reusable_override = True
        else:
            self._reusable_override = False

    @property
    def stderr(self):
        return self._stderr

    def stderr_tail(self, limit=800):
        return bytes(self._stderr).decode('utf-8', errors='replace').strip()[-limit:]

    def _write_unlocked(self, frame):
        if not self.reusable:
            raise ProtocolError('ACP 连接已关闭')

        def perform_write():
            stdin = getattr(self.proc, 'stdin', None)
            if stdin is None or stdin.is_closing():
                raise ProtocolError('ACP 连接已关闭')
            try:
                stdin.write(json.dumps(frame, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n')
            except (OSError, ValueError, RuntimeError) as exc:
                self._write_error = exc
                self._reusable_override = False
                raise ProtocolError('ACP 连接写入失败') from exc

        # StreamWriter 归属创建它的事件循环；外部线程必须回到该 Loop 执行写入。
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is not self._loop and self._loop.is_running():
            done = threading.Event()
            errors = []

            def write_and_notify():
                try:
                    perform_write()
                except BaseException as exc:
                    errors.append(exc)
                finally:
                    done.set()

            self._loop.call_soon_threadsafe(write_and_notify)
            if not done.wait(5):
                raise ProtocolError('ACP 跨线程写入超时')
            if errors:
                raise errors[0]
        else:
            perform_write()

    def write(self, frame):
        with self._write_lock:
            self._write_unlocked(frame)
        if self._flush_task is None:
            try:
                running = asyncio.get_running_loop()
            except RuntimeError:
                running = None
            if running is self._loop:
                self._flush_task = asyncio.create_task(self._flush())
            elif self._loop.is_running():
                self._loop.call_soon_threadsafe(self._ensure_flush_task)

    def _ensure_flush_task(self):
        if self._flush_task is None and self._loop.is_running():
            self._flush_task = self._loop.create_task(self._flush())

    async def _flush(self):
        try:
            await self.proc.stdin.drain()
        except (OSError, RuntimeError, ValueError) as exc:
            self._write_error = exc
            self._reusable_override = False
        finally:
            self._flush_task = None

    async def drain(self):
        if self._flush_task is not None:
            await asyncio.shield(self._flush_task)
        else:
            await self.proc.stdin.drain()

    async def send(self, frame):
        async with self._send_lock:
            with self._write_lock:
                self._write_unlocked(frame)
            await self.proc.stdin.drain()

    def request(self, method, **params):
        self.serial += 1
        key = self.serial
        self.write(dict(jsonrpc='2.0', id=key, method=method, params=params))
        return key

    async def request_async(self, method, params=None, *, timeout=40.0):
        self.serial += 1
        key = self.serial
        await self.send(dict(jsonrpc='2.0', id=key, method=method, params=params or {}))
        return key

    def notify(self, method, params=None):
        self.write(dict(jsonrpc='2.0', method=method, params=params or {}))

    async def notify_async(self, method, params=None):
        await self.send(dict(jsonrpc='2.0', method=method, params=params or {}))

    @staticmethod
    def is_response(frame):
        return 'id' in frame and 'method' not in frame

    @staticmethod
    def result(frame):
        error = frame.get('error')
        if error:
            if not isinstance(error, dict):
                error = {'message': str(error)}
            raise ProtocolError(str(error.get('message') or 'ACP 请求失败'),
                                error.get('code'), error.get('data'))
        return frame.get('result') or {}

    async def read(self, timeout=None):
        async with asyncio.timeout(timeout) if timeout is not None else _nullcontext():
            async with self._read_lock:
                try:
                    line = await self.proc.stdout.readline()
                except (ValueError, OSError) as exc:
                    raise ProtocolError('ACP 标准输出读取失败') from exc
                if not line:
                    raise ProtocolError('ACP 连接已关闭')
                try:
                    frame = json.loads(line)
                except (ValueError, UnicodeError) as exc:
                    raise ProtocolError('ACP 返回了无效 NDJSON') from exc
                if not isinstance(frame, dict):
                    raise ProtocolError('ACP 返回了非对象数据')
                dispatcher = self.request_dispatcher
                if 'id' in frame and 'method' in frame and dispatcher is None and self.request_handler is not None:
                    result = await _maybe_await(self.request_handler(frame, self))
                    await self.send(dict(jsonrpc='2.0', id=frame['id'], result=result))
                elif self.notification_handler is not None and 'method' in frame and 'id' not in frame:
                    await _maybe_await(self.notification_handler(frame, self))
                return frame

    async def call(self, method, **params):
        key = self.request(method, **params)
        async with asyncio.timeout(40):
            while True:
                frame = await self.read()
                if self.is_response(frame) and frame.get('id') == key:
                    return self.result(frame)

    def cancel(self):
        if self.session_id:
            self.notify('session/cancel', {'sessionId': self.session_id})

    async def aclose(self):
        async with self._close_lock:
            if self._closed:
                return
            self._closed = True
            unregister_connection_pid(self)
            self.mark_ended()
            try:
                await terminate_process_group(self.proc)
            finally:
                if self.turn_ctx is not None:
                    self.turn_ctx.close()
                if self._flush_task is not None:
                    self._flush_task.cancel()
                await asyncio.gather(*[t for t in (self._flush_task, self._stderr_task) if t is not None],
                                     return_exceptions=True)

    async def _close_process(self):
        await terminate_process_group(self.proc)


# 旧引擎可原样替换导入路径。
_StdioConnection = StdioConnection


class IdlePool:
    """按事件循环和 key 隔离的空闲连接池，支持工厂获取与 TTL 回收。"""

    def __init__(self, max_idle=8, idle_seconds=None, factory=None):
        self.max_idle = max(1, int(max_idle))
        self.idle_seconds = float(hub_config.CLI_POOL_IDLE_SECONDS if idle_seconds is None else idle_seconds)
        self.factory = factory
        self.entries = {}
        self._borrowed = set()
        POOL_COORDINATOR.register_pool(self)

    def process_count(self):
        return len(self.entries) + len(self._borrowed)

    def track_borrowed(self, conn):
        self._borrowed.add(conn)

    def untrack_borrowed(self, conn):
        self._borrowed.discard(conn)

    def has_idle(self, key):
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        return any(entry[0] == key and (loop is None or entry[1] is loop)
                   for entry in self.entries.values())

    def idle_key_count(self, key):
        return sum(1 for entry in self.entries.values() if entry[0] == key)

    @staticmethod
    def _matching(entries, key, loop):
        return [conn for conn, entry in entries.items()
                if entry[0] == key and entry[1] is loop]

    async def take(self, key):
        loop = asyncio.get_running_loop()
        for conn in reversed(list(self.entries)):
            entry = self.entries.get(conn)
            if entry is None or entry[0] != key:
                continue
            if entry[1] is not loop:
                # 跨循环不能安全 await，先摘除并同步杀进程，再排入当前循环关闭。
                self.entries.pop(conn, None)
                entry[2].cancel()
                self._borrowed.discard(conn)
                try:
                    conn.proc.kill()
                except (ProcessLookupError, RuntimeError, AttributeError):
                    pass
                if entry[1].is_running():
                    entry[1].call_soon_threadsafe(entry[1].create_task, conn.aclose())
                else:
                    conn.proc.kill()
                continue
            self.entries.pop(conn, None)
            entry[2].cancel()
            # 借用也计入常驻进程数。
            if conn.reusable:
                self._borrowed.add(conn)
                return conn
            await conn.aclose()
        return None

    async def acquire(self, key, factory=None):
        conn = await self.take(key)
        if conn is not None:
            return conn
        create = factory or self.factory
        if create is None:
            return None
        return await _maybe_await(create(key))

    async def put(self, key, conn):
        self._borrowed.discard(conn)
        if not conn.reusable or is_pool_draining():
            await conn.aclose()
            return
        old = self.entries.pop(conn, None)
        if old is not None:
            old[2].cancel()
        loop = asyncio.get_running_loop()
        timer = loop.call_later(self.idle_seconds, self.expire, conn)
        self.entries[conn] = (key, loop, timer, time.monotonic())
        matching = self._matching(self.entries, key, loop)
        if len(matching) > self.max_idle:
            await self.discard(matching[0])

    async def release(self, key, conn):
        await self.put(key, conn)

    def expire(self, conn):
        if self.entries.pop(conn, None) is not None:
            self._borrowed.discard(conn)
            try:
                asyncio.get_running_loop().create_task(conn.aclose())
            except RuntimeError:
                # TTL 定时器可能在其它线程触发；只做同步回收，不阻塞旧循环。
                try:
                    conn.proc.kill()
                except (ProcessLookupError, RuntimeError, AttributeError):
                    pass

    async def discard(self, conn):
        entry = self.entries.pop(conn, None)
        self._borrowed.discard(conn)
        if entry is not None:
            entry[2].cancel()
        await conn.aclose()

    async def mark_ended(self, key=None, conn=None):
        """结束指定连接或该 key 下全部连接，并立即移出空闲池。"""
        targets = [conn] if conn is not None else [
            item for item, entry in list(self.entries.items()) if key is None or entry[0] == key]
        for item in targets:
            entry = self.entries.pop(item, None)
            self._borrowed.discard(item)
            if entry is not None:
                entry[2].cancel()
            item.mark_ended()
            await item.aclose()

    async def close_key(self, key):
        await self.mark_ended(key)

    def active_count(self):
        return len(self.entries)

    @property
    def idle_count(self):
        return len(self.entries)

    async def close(self):
        await self.mark_ended()

    async def stop(self):
        await self.close()

    async def shutdown_all(self):
        await self.close()

    async def close_all(self):
        await self.close()


_IdlePool = IdlePool


async def _kill_stopped_connection(conn, tokens) -> None:
    """停止校验失败时强杀整个进程组，并按历史全部 turn token 补杀残留。"""
    proc = getattr(conn, 'proc', None)
    if proc is not None:
        try:
            await terminate_process_group(proc, grace=0.2, term_timeout=0.3, kill_timeout=0.5)
        except Exception:
            pass
    for pid in scan_turn_token_pids(tokens):
        try:
            os.kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
    try:
        conn.reusable = False
    except Exception:
        pass


async def _verify_stop_reusable(conn, *, cancel_ok: bool, converged: bool) -> bool:
    """S5：仅当协议内 cancel 正常收敛、进程健康、/proc 无残留且历史 token 无残留才允许回池。"""
    if getattr(conn, '_steer_used', False):
        # 发生过 steer 的连接后台队列可能仍在运行，停止路径不得恢复为可复用。
        return False
    if not cancel_ok or not converged:
        return False
    tokens = set(getattr(conn, 'used_turn_tokens', set()) or ())
    # 生产常驻连接每轮都携带 turn token；无历史 token 的连接无法完成残留校验，保持收紧。
    if not tokens:
        return False
    alive = getattr(conn, 'alive', False)
    if callable(alive):
        try:
            alive = alive()
        except Exception:
            alive = False
    proc = getattr(conn, 'proc', None)
    if not alive or proc is None or getattr(proc, 'returncode', None) is not None:
        return False
    pid = getattr(proc, 'pid', None)
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 1:
        return False
    verified, descendants = find_descendant_pids(pid)
    if not verified or descendants:
        return False
    if scan_turn_token_pids(tokens, exclude={pid}):
        return False
    try:
        conn.reusable = True
    except Exception:
        return False
    return bool(getattr(conn, 'reusable', False))


async def _run_with_stop(conn, run, stop_event, cancel_timeout=1.5):
    if stop_event is None:
        return await run()
    try:
        conn._stop_reusable = False
    except Exception:
        pass
    active = asyncio.create_task(run())
    stop = asyncio.create_task(stop_event.wait())
    try:
        done, _ = await asyncio.wait((active, stop), return_when=asyncio.FIRST_COMPLETED)
        if not stop_event.is_set():
            return active.result()
        cancel_ok = False
        cancel_fn = getattr(conn, 'cancel', None)
        if callable(cancel_fn):
            try:
                value = cancel_fn()
                if inspect.isawaitable(value):
                    await value
                cancel_ok = True
            except _IO_ERRORS:
                cancel_ok = False
            except Exception:
                cancel_ok = False
        # 先给本轮协议内 cancel 短暂收敛窗口，再决定回池或强杀整组。
        if not active.done():
            try:
                await asyncio.wait_for(asyncio.shield(active), max(0.05, float(cancel_timeout)))
            except asyncio.CancelledError:
                raise
            except Exception:
                pass
        converged = False
        if active.done() and not active.cancelled():
            try:
                active.result()
                converged = True
            except BaseException:
                converged = False
        safe = await _verify_stop_reusable(conn, cancel_ok=cancel_ok, converged=converged)
        try:
            conn._stop_reusable = bool(safe)
        except Exception:
            pass
        if not safe:
            try:
                conn.reusable = False
            except Exception:
                pass
            await _kill_stopped_connection(conn, getattr(conn, 'used_turn_tokens', set()))
        return 130, '本轮已取消'
    finally:
        for task in (active, stop):
            if not task.done():
                task.cancel()
        await asyncio.gather(active, stop, return_exceptions=True)


def _runner_pending_prompts(conn):
    """找出连接上仍未完成的 prompt Future，防止异常状态被空闲池复用。"""
    runner = (getattr(conn, '_turn_runner', None) or getattr(conn, 'runner', None)
              or getattr(conn, '_kimi_runner', None))
    pending = getattr(runner, 'pending', None)
    if not isinstance(pending, dict):
        return runner, []
    return runner, [future for future in pending.values()
                    if isinstance(future, asyncio.Future) and not future.done()]


async def run_pooled(
    *, pool, key, open_connection, run, acc, control, register, reuse_pool,
    stop_event, env=None, max_retries=1,
):
    """运行池化回合；借用连接握手失效时仅换新连接重试一次。"""
    try:
        if stop_event is not None and stop_event.is_set():
            return acc, 130, '本轮已取消'
        conn = await pool.take(key) if reuse_pool else None
        borrowed = conn is not None
        retries = 0
        while True:
            healthy = False
            stop_safe = False
            start_token = None
            try:
                if conn is None:
                    if reuse_pool and pool is not None:
                        try:
                            start_token = await POOL_COORDINATOR.reserve_starting(kind='run')
                        except PoolCapacityError:
                            return acc, 1, '常驻进程已达上限'
                    try:
                        conn = await open_connection()
                    finally:
                        if start_token is not None:
                            POOL_COORDINATOR.release_starting(start_token)
                            start_token = None
                    if reuse_pool and pool is not None:
                        pool.track_borrowed(conn)
                elif env is not None:
                    conn.refresh_turn_context(env)
                if register is not None:
                    register(conn.proc)
                rc, error = await _run_with_stop(conn, lambda: run(conn, borrowed), stop_event)
                healthy = rc == 0
                stop_safe = bool(getattr(conn, '_stop_reusable', False))
                return acc, rc, error
            except (SetupFailed, *_IO_ERRORS) as exc:
                if borrowed and retries < max_retries:
                    retries += 1
                else:
                    return acc, 1, _error_text(exc)
            finally:
                if start_token is not None:
                    POOL_COORDINATOR.release_starting(start_token)
                if control is not None:
                    control.send_native = None
                if conn is not None:
                    turn_ctx = getattr(conn, 'turn_ctx', None)
                    runner, unfinished_prompts = _runner_pending_prompts(conn)
                    if unfinished_prompts:
                        # 回池前发现未完成 prompt 时，先取消全部等待者再关闭连接。
                        for future in unfinished_prompts:
                            future.cancel()
                        conn.reusable = False
                    if ((healthy or stop_safe) and reuse_pool and not unfinished_prompts
                            and not is_pool_draining()
                            and not getattr(conn, '_steer_used', False)
                            and getattr(conn, 'reusable', True)
                            and (stop_event is None or not stop_event.is_set() or stop_safe)):
                        if turn_ctx is not None:
                            try:
                                turn_ctx.mark_ended()
                            except Exception:
                                pass
                        await pool.put(key, conn)
                    else:
                        try:
                            conn.mark_ended()
                        except Exception:
                            pass
                        if pool is not None:
                            pool.untrack_borrowed(conn)
                        await conn.aclose()
            borrowed, conn = False, None
    finally:
        if control is not None:
            control.close()


_run_pooled = run_pooled


_MANAGED_AUTO_TIMEOUT_SEC = 300.0

_MANAGED_AUTO_DELETE_TOKENS = frozenset({
    'delete', 'remove', 'rm', 'unlink', 'rmdir', 'purge', 'trash',
})
_MANAGED_AUTO_WRITE_TOKENS = frozenset({
    'edit', 'write', 'create', 'patch', 'apply', 'save', 'modify', 'update',
    'insert', 'append', 'truncate', 'mkdir', 'touch', 'chmod', 'chown',
    'move', 'rename', 'copy', 'cp', 'mv', 'overwrite', 'overwrites',
    'overwriting', 'overwritten',
})
_MANAGED_AUTO_EXEC_TOKENS = frozenset({
    'execute', 'exec', 'run', 'bash', 'shell', 'command', 'terminal',
})
_MANAGED_AUTO_DELETE_WORDS = ('删除', '移除', '清空')
_MANAGED_AUTO_WRITE_WORDS = ('写入', '修改', '创建', '保存', '移动', '重命名',
                             '追加', '覆盖', '编辑', '新建')
_MANAGED_AUTO_EXEC_WORDS = ('执行命令', '运行命令', '执行', '运行')


def _identifier_tokens(text) -> set[str]:
    raw = str(text or '')
    spaced = re.sub(r'(?<=[a-z0-9])(?=[A-Z])', ' ', raw)
    return set(re.findall(r'[a-z0-9]+', spaced.lower()))


def _first_mapping_text(mapping, keys) -> str:
    if not isinstance(mapping, Mapping):
        return ''
    for key in keys:
        value = mapping.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ''


def _path_from_text(text) -> str:
    for raw in re.split(r'[\s，。；：:、（）()\[\]"\'“”‘’`]+', str(text or '')):
        candidate = raw.strip('`')
        if not candidate:
            continue
        if candidate.startswith(('http://', 'https://')):
            continue
        if ('/' in candidate or candidate.startswith('.')
                or re.search(r'\.[A-Za-z0-9]{1,10}$', candidate)):
            return candidate
    return ''


def classify_tool_action(tool_name: str = '', args=None, title: str = '') -> tuple[str, dict]:
    """把 ACP / Pi / 工具调用映射为 evaluate_managed_auto 的动作类型与载荷。"""
    args_map = dict(args) if isinstance(args, Mapping) else {}
    if isinstance(args, str) and args.strip():
        args_map.setdefault('raw_input', args.strip())
    command = _first_mapping_text(args_map, (
        'command', 'CommandLine', 'cmd', 'command_line', 'shell_command', 'commandLine',
    ))
    path = _first_mapping_text(args_map, (
        'path', 'file_path', 'target_path', 'filepath', 'file', 'target',
        'AbsolutePath', 'Path', 'TargetFile', 'DirectoryPath',
    ))
    name = str(tool_name or '').strip()
    title_text = str(title or '').strip()
    combined = f'{name} {title_text}'
    lower = combined.lower()
    tokens = _identifier_tokens(combined)
    if not path:
        path = _path_from_text(title_text) or _path_from_text(
            _first_mapping_text(args_map, ('raw_input',)))
    # 明确的命令字段优先归为 shell_exec。
    if command:
        return 'shell_exec', {
            'command': command,
            'tool_name': name or title_text,
            'name': name or title_text,
            'summary': title_text or command,
        }
    if tokens & _MANAGED_AUTO_DELETE_TOKENS or any(w in lower for w in _MANAGED_AUTO_DELETE_WORDS):
        return 'file_delete', {
            'path': path,
            'tool_name': name or title_text,
            'name': name or title_text,
            'summary': title_text,
        }
    if tokens & _MANAGED_AUTO_WRITE_TOKENS or any(w in lower for w in _MANAGED_AUTO_WRITE_WORDS):
        return 'file_write', {
            'path': path,
            'tool_name': name or title_text,
            'name': name or title_text,
            'summary': title_text,
        }
    if tokens & _MANAGED_AUTO_EXEC_TOKENS or any(w in lower for w in _MANAGED_AUTO_EXEC_WORDS):
        return 'shell_exec', {
            'command': '',
            'tool_name': name or title_text,
            'name': name or title_text,
            'summary': title_text,
        }
    return 'mcp_tool', {
        'tool_name': name or title_text,
        'name': name or title_text,
        'description': title_text,
        'summary': title_text,
    }


def classify_acp_permission_request(params) -> tuple[str, dict]:
    """从 ACP session/request_permission 参数提取动作类型与载荷。"""
    if not isinstance(params, Mapping):
        return classify_tool_action('', {})
    tool_call = params.get('toolCall')
    if not isinstance(tool_call, Mapping):
        tool_call = params.get('tool_call')
    if not isinstance(tool_call, Mapping):
        tool_call = params
    name = _first_mapping_text(tool_call, ('kind', 'name', 'toolName', 'tool_name'))
    title = str(tool_call.get('title') or '') if isinstance(tool_call.get('title'), str) else ''
    raw_input = (tool_call.get('rawInput') or tool_call.get('args')
                 or tool_call.get('input') or {})
    return classify_tool_action(name, raw_input, title)


def _call_managed_auto_evaluator(action_gate, action_type, payload, workspace_root, thread_id):
    session_grants = None
    if action_gate is not None:
        getter = getattr(action_gate, 'get_session_grants', None)
        if callable(getter):
            try:
                session_grants = getter(thread_id)
            except Exception:
                session_grants = None
    evaluator = None
    if action_gate is not None:
        candidate = getattr(action_gate, 'evaluate_managed_auto', None)
        if callable(candidate):
            evaluator = candidate
    if evaluator is None:
        try:
            from . import action_gate as gate_module
            evaluator = getattr(gate_module, 'evaluate_managed_auto', None)
        except Exception:
            evaluator = None
    if not callable(evaluator):
        return {
            'decision': 'require_approval', 'requires_approval': True,
            'risk_level': 'high', 'level': 'unsafe',
            'reason': 'evaluate_managed_auto 不可用，Fail-Closed 挂起审批',
            'allow_session_grant': False, 'session_rule_key': '',
            'safety_detail': {'parse_uncertain': True}, 'diff_summary': {},
        }
    try:
        return evaluator(action_type, payload, workspace_root, thread_id,
                         session_grants=session_grants)
    except TypeError:
        return evaluator(action_type, payload, workspace_root, thread_id)


def _managed_approval_payload(payload: dict | None, decision: dict) -> dict:
    merged = dict(payload) if isinstance(payload, dict) else {}
    merged['allow_session_grant'] = bool(decision.get('allow_session_grant'))
    merged['session_rule_key'] = str(decision.get('session_rule_key') or '')
    safety_detail = decision.get('safety_detail')
    merged['safety_detail'] = safety_detail if isinstance(safety_detail, dict) else {}
    diff_summary = decision.get('diff_summary')
    merged['diff_summary'] = diff_summary if isinstance(diff_summary, dict) else {}
    merged['reason'] = str(decision.get('reason') or '')
    merged['level'] = str(decision.get('level') or '')
    return merged


async def evaluate_managed_auto_action(
    action_gate,
    action_type: str,
    payload: dict | None,
    workspace_root: str | None,
    thread_id: str | None = None,
    *,
    timeout: float | None = None,
) -> dict:
    """托管 Auto 统一执行闸门：绿灯直行，黄/红灯创建审批单并异步等待结果。

    返回 {'decision': 'allow'|'reject', 'decision_detail', 'approval', 'wait'}。
    """
    decision = _call_managed_auto_evaluator(
        action_gate, action_type, payload, workspace_root, thread_id)
    if str(decision.get('decision') or '') == 'allow':
        return {'decision': 'allow', 'decision_detail': decision,
                'approval': None, 'wait': None}
    request_fn = getattr(action_gate, 'request_approval', None) if action_gate is not None else None
    wait_fn = getattr(action_gate, 'async_wait_for_approval', None) if action_gate is not None else None
    if not callable(request_fn) or not callable(wait_fn):
        return {'decision': 'reject', 'decision_detail': decision,
                'approval': None, 'wait': None,
                'reason': 'action_gate 未注入，无法创建审批单，Fail-Closed 拒绝'}
    merged_payload = _managed_approval_payload(payload, decision)
    reason = str(decision.get('reason') or '')
    risk_level = str(decision.get('risk_level') or 'high')
    if risk_level not in ('medium', 'high', 'critical'):
        risk_level = 'high'
    title = f'托管 Auto 审批：{action_type}'
    summary = reason or f'{action_type} 需要人工审批'
    try:
        approval = request_fn(
            action_type,
            title,
            summary=summary,
            payload=merged_payload,
            risk_level=risk_level,
            source_kind='chat',
            thread_id=str(thread_id or ''),
        )
    except Exception as exc:
        return {'decision': 'reject', 'decision_detail': decision,
                'approval': None, 'wait': None,
                'reason': f'创建审批单失败：{exc}'}
    approval_ref = ''
    if isinstance(approval, dict):
        approval_ref = str(approval.get('id') or approval.get('code')
                           or approval.get('short_code') or '')
    if not approval_ref:
        return {'decision': 'reject', 'decision_detail': decision,
                'approval': approval, 'wait': None,
                'reason': '审批单缺少标识，Fail-Closed 拒绝'}
    wait_timeout = float(timeout if timeout is not None else _MANAGED_AUTO_TIMEOUT_SEC)
    try:
        wait_result = await wait_fn(approval_ref, timeout=wait_timeout)
    except Exception as exc:
        return {'decision': 'reject', 'decision_detail': decision,
                'approval': approval, 'wait': None,
                'reason': f'等待审批异常：{exc}'}
    status = str(wait_result.get('status') or '') if isinstance(wait_result, dict) else ''
    approved = bool(
        isinstance(wait_result, dict)
        and (wait_result.get('approved') is True
             or status in ('approved', 'executed', 'succeeded')
             or wait_result.get('decision') in ('approved', 'approved_executed'))
    )
    return {
        'decision': 'allow' if approved else 'reject',
        'decision_detail': decision,
        'approval': approval,
        'wait': wait_result,
        'reason': '' if approved else str(
            (wait_result or {}).get('decision') or status or 'rejected'),
    }


def permission_outcome_result(params, allow: bool) -> dict:
    """按 allow/reject 选择 ACP permission options 中的 allow_once / reject_once。"""
    options = [item for item in ((params or {}).get('options') or ())
               if isinstance(item, dict) and item.get('optionId')]
    by_kind = {}
    for item in options:
        by_kind.setdefault(item.get('kind'), item.get('optionId'))
    kinds = ('allow_once', 'allow_always') if allow else ('reject_once', 'reject_always')
    selected = next((by_kind[kind] for kind in kinds if kind in by_kind), None)
    outcome = {'outcome': 'selected', 'optionId': selected} if selected else {'outcome': 'cancelled'}
    return {'outcome': outcome}


async def _handle_managed_auto_permission(runner, params, frame) -> dict:
    options = getattr(runner, 'options', None)
    conn = getattr(runner, 'conn', None)
    gate = getattr(runner, 'action_gate', None)
    if gate is None and options is not None:
        gate = getattr(options, 'action_gate', None)
    if gate is None:
        gate = getattr(conn, 'action_gate', None)
    thread_id = str(getattr(runner, 'thread_id', '') or '')
    if not thread_id and options is not None:
        thread_id = str(getattr(options, 'thread_id', '') or '')
    if not thread_id and conn is not None:
        thread_id = str(getattr(conn, 'agy_thread_id', '') or getattr(conn, 'thread_id', '') or '')
    workspace = ''
    if options is not None:
        workspace = str(getattr(options, 'workspace_root', '') or '')
        if not workspace:
            workspace = str(getattr(options, 'workspace', '') or '')
    timeout = getattr(options, 'approval_timeout', None) if options is not None else None
    action_type, payload = classify_acp_permission_request(params)
    result = await evaluate_managed_auto_action(
        gate, action_type, payload, workspace, thread_id, timeout=timeout)
    return permission_outcome_result(params, result.get('decision') == 'allow')


class _nullcontext:
    async def __aenter__(self):
        return None

    async def __aexit__(self, *args):
        return False


@dataclass
class AcpSessionOptions:
    """引擎差异集中为策略数据，避免会话循环散落条件分支。"""

    workspace: str
    resume: str = ''
    model: str = ''
    effort: str = ''
    permission: str = 'auto'
    protocol_version: int = 1
    initialize_params: dict[str, Any] = field(default_factory=dict)
    session_params: dict[str, Any] = field(default_factory=dict)
    restore_strategy: str = 'resume_load_new'
    require_resume_id: bool = False
    fallback_to_request_id: bool = True
    set_mode: bool = True
    mode_param: str = 'modeId'
    config_failure: str = 'raise'
    image_prompt: bool = True
    turn_timeout: float | None = None
    tail_drain_seconds: float = 0.20
    idle_poll_seconds: float = 1.0
    cancel_grace_seconds: float = 1.5
    initialized_notification: bool = True
    action_gate: Any = None
    thread_id: str = ''
    workspace_root: str = ''
    approval_timeout: float | None = None


@dataclass
class AcpTurnHooks:
    """所有钩子均可覆盖；返回值由公共运行时解释。"""

    on_initialize_result: Callable | None = None
    apply_session_config: Callable | None = None
    build_prompt_blocks: Callable | None = None
    handle_permission: Callable | None = None
    handle_elicitation: Callable | None = None
    handle_request: Callable | None = None
    handle_session_update: Callable | None = None
    on_session_info: Callable | None = None
    on_session_info_update: Callable | None = None
    on_available_commands: Callable | None = None
    on_usage_update: Callable | None = None
    on_idle_tick: Callable | None = None
    on_watchdog: Callable | None = None
    on_turn_end_drain: Callable | None = None
    on_turn_end: Callable | None = None
    on_steer_handoff: Callable | None = None
    on_warning: Callable | None = None


class AcpSessionRunner:
    """单一后台读取循环的公共 ACP 会话运行时。"""

    def __init__(self, conn, options: AcpSessionOptions, hooks: AcpTurnHooks | None = None, *,
                 action_gate: Any = None, thread_id: str | None = None):
        self.conn = conn
        self.options = options
        self.hooks = hooks or AcpTurnHooks()
        self.action_gate = action_gate if action_gate is not None else getattr(options, 'action_gate', None)
        self.thread_id = str(thread_id if thread_id is not None else getattr(options, 'thread_id', '') or '')
        self.session_id = ''
        self.session_title = ''
        self.initialize_result = {}
        self.capabilities = {}
        self.pending = {}
        self._prompt_futures = {}
        self.notifications = asyncio.Queue()
        self._reader_task = None
        self._request_tasks = set()
        self._closed = False
        self._failure = None
        self._last_activity = time.monotonic()
        self._steers = {}
        self._steer_items = {}
        self._active_prompt = None
        self._superseded_keys = set()
        self._steer_lock = asyncio.Lock()
        self._control = None

    async def _hook(self, name, *args):
        callback = getattr(self.hooks, name, None)
        if callback is not None:
            return await _maybe_await(callback(self, *args))
        method = getattr(self, name, None)
        if method is not None:
            return await _maybe_await(method(*args))
        return None

    async def _warn(self, message):
        await self._hook('on_warning', message)

    async def _start_reader(self):
        if self._reader_task is None:
            # 先明确分发归属，再启动读取，覆盖握手 reader 取消后的温热连接复用。
            self.conn.request_dispatcher = self
            self._reader_task = asyncio.create_task(self._reader_loop())

    async def _reader_loop(self):
        try:
            while True:
                frame = await self.conn.read()
                self._last_activity = time.monotonic()
                if self.conn.is_response(frame):
                    future = self.pending.pop(frame.get('id'), None)
                    if future is not None and not future.done():
                        try:
                            future.set_result(self.conn.result(frame))
                        except BaseException as exc:
                            future.set_exception(exc)
                elif 'id' in frame and 'method' in frame:
                    # 传输层已将全部分发交给本 runner；每次请求都显式登记，不依赖帧间哨兵。
                    task = asyncio.create_task(self._serve_request(frame))
                    self._request_tasks.add(task)
                    task.add_done_callback(self._request_tasks.discard)
                else:
                    self.notifications.put_nowait(frame)
        except asyncio.CancelledError:
            raise
        except BaseException as exc:
            self._failure = exc
            for future in list(self.pending.values()):
                if not future.done():
                    future.set_exception(exc)
            self.pending.clear()
            self.notifications.put_nowait(None)

    async def _serve_request(self, frame):
        method = frame.get('method')
        params = frame.get('params') or {}
        tracking = self._control is not None and hasattr(self._control, 'begin_request')
        if tracking:
            self._control.begin_request(method)
        try:
            if method == 'session/request_permission':
                result = await self._hook('handle_permission', params, frame)
            elif method == 'elicitation/create':
                result = await self._hook('handle_elicitation', params, frame)
            else:
                result = await self._hook('handle_request', method, params, frame)
            if result is not None:
                await self._send(dict(jsonrpc='2.0', id=frame['id'], result=result))
            else:
                await self._send(dict(jsonrpc='2.0', id=frame['id'], error={
                    'code': -32601, 'message': '工作台不支持此交互请求'}))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await self._send(dict(jsonrpc='2.0', id=frame['id'], error={
                'code': -32603, 'message': str(exc)}))
        finally:
            if tracking:
                self._control.end_request(method)
    async def _send(self, frame):
        if hasattr(self.conn, 'send'):
            await self.conn.send(frame)
        else:
            self.conn.write(frame)
            if hasattr(self.conn, 'drain'):
                await self.conn.drain()

    async def call(self, method, params=None, *, timeout=40.0):
        await self._start_reader()
        if self._failure is not None:
            raise self._failure
        future = asyncio.get_running_loop().create_future()
        # 先登记回执 Future 再写请求，避免子进程同步回包时发生匹配竞态。
        self.conn.serial += 1
        key = self.conn.serial
        self.pending[key] = future
        try:
            await self._send(dict(jsonrpc='2.0', id=key, method=method, params=params or {}))
            async with asyncio.timeout(timeout):
                return await future
        finally:
            self.pending.pop(key, None)

    async def notify(self, method, params=None):
        await self._send(dict(jsonrpc='2.0', method=method, params=params or {}))

    async def initialize(self):
        await self._start_reader()
        params = dict(protocolVersion=self.options.protocol_version, clientCapabilities={},
                      clientInfo={'name': 'tailai', 'version': '1.0'})
        params.update(self.options.initialize_params)
        self.initialize_result = await self.call('initialize', params)
        reported_version = self.initialize_result.get('protocolVersion')
        if reported_version is not None and reported_version != self.options.protocol_version:
            raise ProtocolError('ACP 协议版本不兼容')
        self.capabilities = self.initialize_result.get('agentCapabilities') or {}
        await self._hook('on_initialize_result', self.initialize_result)
        if self.options.initialized_notification:
            await self.notify('initialized')
        return self.initialize_result

    def _caps(self):
        return {**self.capabilities, **(self.capabilities.get('sessionCapabilities') or {})}

    async def open_session(self, state=None):
        """按策略执行 new/load/resume，并兼容不带 sessionId 的旧版回执。"""
        if state is None:
            state = await self._restore()
        if not isinstance(state, dict):
            raise ProtocolError('ACP 会话回执不是对象')
        session_id = str(state.get('sessionId') or '')
        if not session_id and self.options.fallback_to_request_id:
            session_id = self.options.resume
        if not session_id:
            raise ProtocolError('ACP 未返回会话标识')
        if self.options.require_resume_id and self.options.resume and session_id != self.options.resume:
            raise ProtocolError('ACP 返回的会话与本轮不一致')
        self.session_id = session_id
        self.conn.session_id = session_id
        self._apply_state(state)
        await self._hook('apply_session_config', state)
        return state

    async def _restore(self):
        caps = self._caps()
        params = {'cwd': str(self.options.workspace), 'mcpServers': []}
        params.update(self.options.session_params)
        resume = self.options.resume
        if not resume:
            return await self.call('session/new', params)
        strategy = self.options.restore_strategy
        methods = {
            'resume_new': ('session/resume', 'session/new'),
            'resume_load_new': ('session/resume', 'session/load', 'session/new'),
            'resume_load_id_new': ('session/resume', 'session/load', 'session/new'),
            'resume_load_id': ('session/resume', 'session/load'),
            'resume_id': ('session/resume',),
            'load_new': ('session/load', 'session/new'),
        }.get(strategy, ('session/resume', 'session/new'))
        last_error = None
        for index, method in enumerate(methods):
            if method == 'session/load' and not ('loadSession' in caps or 'load' in caps):
                continue
            try:
                state = await self.call(method, {**params, 'sessionId': resume})
                if method != 'session/new' and not state.get('sessionId') and not self.options.fallback_to_request_id:
                    raise ProtocolError('ACP 恢复回执缺少 sessionId')
                return state
            except ProtocolError as exc:
                last_error = exc
        if last_error is not None:
            raise last_error
        return await self.call('session/new', params)

    async def bind(self):
        """兼容引擎连接对象的 bind 命名。"""
        return await self.open_session()

    def _apply_state(self, state):
        entries = state.get('configOptions')
        if isinstance(entries, list):
            self.conn.config_options.update({item['id']: item for item in entries
                                             if isinstance(item, dict) and isinstance(item.get('id'), str)})

    def update_options(self, state):
        self._apply_state(state)

    async def set_config_option(self, config_id, value, *, session_id=None):
        state = await self.call('session/set_config_option', {
            'sessionId': session_id or self.session_id, 'configId': config_id, 'value': value})
        self._apply_state(state)
        return state

    async def set_model(self, model_id, *, session_id=None):
        return await self.call('session/set_model', {
            'sessionId': session_id or self.session_id, 'modelId': model_id})

    async def set_mode(self, mode, *, param=None, session_id=None):
        return await self.call('session/set_mode', {
            'sessionId': session_id or self.session_id, param or self.options.mode_param: mode})

    async def apply_session_config(self, state):
        """默认应用权限、模型和思考档位；严格/降级策略由选项控制。"""
        if self.options.set_mode:
            try:
                await self.set_mode(self.options.permission)
            except ProtocolError as exc:
                if self.options.config_failure == 'raise':
                    raise
                await self._warn(f'ACP 权限模式未生效：{exc}')
        model = self.options.model
        if model:
            option = self.conn.config_options.get('model') or {}
            value = self._model_value(option, model)
            try:
                if value:
                    await self.set_config_option('model', value)
                else:
                    await self.set_model(model)
            except ProtocolError as exc:
                if self.options.config_failure == 'raise':
                    raise
                if value:
                    try:
                        await self.set_model(model)
                    except ProtocolError as fallback:
                        exc = fallback
                await self._warn(f'ACP 模型 {model!r} 未生效：{exc}')
        effort = self.options.effort
        if effort:
            thought = next((item for item in self.conn.config_options.values()
                            if item.get('category') in ('thought_level', 'thoughtLevel')
                            or item.get('id') in ('thought_level', 'thinking', 'reasoning_effort')), None)
            if thought is not None:
                values = [item.get('value') for item in thought.get('options') or [] if isinstance(item, dict)]
                value = effort if effort in values else ('on' if 'on' in values else '')
                if value:
                    try:
                        await self.set_config_option(thought['id'], value)
                    except ProtocolError as exc:
                        if self.options.config_failure == 'raise':
                            raise
                        await self._warn(f'ACP 思考档位未生效：{exc}')

    @staticmethod
    def _model_value(option, model):
        for item in option.get('options') or []:
            if not isinstance(item, dict):
                continue
            value = item.get('value')
            if value == model or (isinstance(value, str) and value.endswith('/' + model)):
                return value
            try:
                parsed = json.loads(value)
            except (ValueError, TypeError):
                continue
            if isinstance(parsed, list) and parsed and parsed[-1] == model:
                return value
        return ''

    async def build_prompt_blocks(self, text, workspace, attachments):
        blocks = []
        supports_image = bool((self.capabilities.get('promptCapabilities') or {}).get('image'))
        for item in attachments or ():
            if not item.get('is_image'):
                path = '.tailai_uploads/' + item['rel_path']
                if path not in text:
                    text += '\n' + path
        blocks.append({'type': 'text', 'text': text})
        if supports_image and self.options.image_prompt:
            for path, mime in image_paths(workspace, attachments):
                blocks.append({'type': 'image', 'mimeType': mime,
                               'data': base64.b64encode(path.read_bytes()).decode('ascii')})
        return blocks

    async def prompt(self, text, attachments=None, *, workspace=None):
        blocks = await self._hook('build_prompt_blocks', text, workspace or self.options.workspace,
                                  attachments or [])
        if isinstance(blocks, dict):
            params = dict(blocks)
            params.setdefault('sessionId', self.session_id)
        else:
            params = {'sessionId': self.session_id, 'prompt': blocks}
        await self._start_reader()
        if self._failure is not None:
            raise self._failure
        self.conn.serial += 1
        key = self.conn.serial
        future = asyncio.get_running_loop().create_future()
        self.pending[key] = future
        self._prompt_futures[key] = future
        try:
            await self._send(dict(jsonrpc='2.0', id=key, method='session/prompt', params=params))
        except BaseException:
            self.pending.pop(key, None)
            self._prompt_futures.pop(key, None)
            raise
        return key

    async def wait_response(self, key, *, timeout=40.0):
        future = self._prompt_futures.get(key)
        if future is None:
            raise KeyError(f'未知 ACP prompt 请求：{key}')
        async with asyncio.timeout(timeout):
            return await asyncio.shield(future)

    async def handle_permission(self, params, frame):
        if self.options.permission == 'managed_auto':
            return await _handle_managed_auto_permission(self, params, frame)
        kinds = ('reject_once', 'reject_always') if self.options.permission == 'plan' else ('allow_once', 'allow_always')
        choices = {item.get('kind'): item.get('optionId') for item in params.get('options') or ()
                   if isinstance(item, dict) and item.get('optionId')}
        selected = next((choices[kind] for kind in kinds if kind in choices), None)
        outcome = {'outcome': 'selected', 'optionId': selected} if selected else {'outcome': 'cancelled'}
        return {'outcome': outcome}

    async def handle_elicitation(self, params, frame):
        return {'action': 'cancel', 'content': None}

    async def handle_request(self, method, params, frame):
        return None

    async def handle_session_update(self, update, params):
        kind = update.get('sessionUpdate')
        if kind == 'session_info_update':
            title = update.get('title')
            if isinstance(title, str) and title.strip():
                self.session_title = title.strip()
                self.conn.session_title = self.session_title
            await self._hook('on_session_info', update)
            await self._hook('on_session_info_update', update)
        elif kind == 'available_commands_update':
            commands = update.get('availableCommands')
            values = commands if isinstance(commands, list) else []
            self.conn.available_commands = list(values)
            await self._hook('on_available_commands', values, update)
        elif kind in ('usage_update', 'usage'):
            usage = update.get('usage') or update.get('tokenUsage')
            if not isinstance(usage, dict):
                usage = {key: update[key] for key in ('used', 'size', 'tokenUsage') if key in update}
            # AGY 可能把 token 统计平铺在 update 顶层；兼容并透传给下游累加器。
            flat_tokens = {
                key: update[key] for key in (
                    'inputTokens', 'outputTokens', 'cachedReadTokens', 'thoughtTokens', 'totalTokens',
                    'input_tokens', 'output_tokens', 'cache_read_tokens', 'thinking_tokens', 'total_tokens',
                ) if key in update
            }
            if flat_tokens:
                if isinstance(usage, dict):
                    for key, value in flat_tokens.items():
                        usage.setdefault(key, value)
                else:
                    usage = flat_tokens
            if usage:
                self.last_usage = dict(usage)
                await self._hook('on_usage_update', usage, update)
        elif kind == 'config_option_update':
            self.update_options(update)

    async def on_session_info(self, update):
        title = update.get('title')
        if isinstance(title, str) and title.strip():
            self.session_title = title.strip()
            self.conn.session_title = self.session_title

    async def on_available_commands(self, commands, update):
        self.conn.available_commands = list(commands)

    async def on_usage_update(self, usage, update):
        self.last_usage = dict(usage)

    async def _dispatch(self, frame):
        if not isinstance(frame, dict):
            return
        if frame.get('method') != 'session/update':
            return
        params = frame.get('params') or {}
        if not isinstance(params, dict):
            return
        if self.session_id and params.get('sessionId') not in (None, '', self.session_id):
            return
        update = params.get('update')
        if isinstance(update, dict):
            await self._hook('handle_session_update', update, params)

    def attach_control(self, control):
        """把同轮原生追加入口接到控制对象，保持与旧引擎一致。"""
        self._control = control
        control.send_native = self.steer
        control.flush_native()

    def _ensure_steer_available(self):
        """发送前校验活跃 prompt 与交互等待状态。"""
        control = self._control
        if control is not None and getattr(control, 'awaiting_input', False):
            raise RuntimeError('当前正在等待问题回答，请先提交选项或按 Tab 排队发送')
        if control is not None and (getattr(control, 'awaiting_permission', False)
                                    or getattr(control, 'has_pending_requests', False)):
            raise RuntimeError('当前正在等待权限审批，请先处理审批或按 Tab 排队发送')
        if any(not task.done() for task in self._request_tasks):
            raise RuntimeError('当前正在等待引擎交互请求，请先处理或按 Tab 排队发送')
        active = self._active_prompt
        future = self._prompt_futures.get(active) if active is not None else None
        if active is None or future is None or future.done():
            raise ProtocolError('当前没有可追加的 ACP 回合')
        if len(self._steers) >= 32:
            raise ProtocolError('等待移交的追加过多')
        return active

    def _register_steer(self, old, new, item):
        """登记旧 prompt 到新 prompt 的移交边与回执项。"""
        self._steers[old] = new
        self._steer_items[new] = item
        self._superseded_keys.add(old)
        self._active_prompt = new

    def current_usage_prompt(self):
        """返回当前应归属 token 用量的 prompt 标识。

        steer 登记后 _active_prompt 会立即指向新 prompt，但旧 prompt 尚未结束前
        到达的 usage_update 仍属于旧 prompt；因此优先取最早未完成的 prompt。
        """
        for key, future in self._prompt_futures.items():
            if not future.done():
                return key
        return self._active_prompt

    def _discard_prompt(self, key):
        self.pending.pop(key, None)
        self._prompt_futures.pop(key, None)

    def _fail_steer(self, key, exc):
        """摘除被拒 steer，并回退或重接仍然存活的 prompt 链。"""
        item = self._steer_items.pop(key, None)
        predecessor = next((old for old, new in self._steers.items() if new == key), None)
        successor = self._steers.pop(key, None)
        if predecessor is not None:
            self._steers.pop(predecessor, None)
        self._superseded_keys.discard(key)
        self._discard_prompt(key)
        if successor is not None:
            if predecessor is None:
                raise ProtocolError(f'ACP 追加移交链已断裂：{exc}')
            self._steers[predecessor] = successor
        else:
            if self._active_prompt == key:
                self._active_prompt = predecessor
            if predecessor is not None:
                self._superseded_keys.discard(predecessor)
        if item is not None and self._control is not None:
            self._control.resolve(item, str(exc))
        if self._active_prompt is None and not self._steers:
            raise ProtocolError(f'所有 ACP prompt 均已失败，无法继续本轮：{exc}')

    async def steer(self, item):
        # 公共运行时允许异步发送；TurnControl 会调度并追踪此协程。
        async with self._steer_lock:
            old = self._ensure_steer_available()
            new = await self.prompt(item['text'], item.get('attachments') or [])
            # 记录本轮发生过 steer，确保连接不回池且不误判为空回合。
            setattr(self.conn, '_steer_used', True)
            self._register_steer(old, new, item)
            return new

    async def cancel(self):
        if hasattr(self.conn, 'cancel'):
            self.conn.cancel()
        else:
            await self.notify('session/cancel', {'sessionId': self.session_id})

    async def _cancel_safely(self):
        try:
            await self.cancel()
            drain = getattr(self.conn, 'drain', None)
            if callable(drain):
                await drain()
        except (ProtocolError, OSError, RuntimeError):
            pass

    def _native_tasks(self):
        control = self._control
        tasks = getattr(control, '_native_tasks', ()) if control is not None else ()
        return {task for task in tasks if isinstance(task, asyncio.Future) and not task.done()}

    async def run_turn(self, text, attachments=None, *, stop_event=None, control=None,
                       timeout=None, on_frame=None):
        """执行一个 prompt 回合，处理通知、反向请求、steer、取消和尾帧。"""
        if control is not None:
            self.attach_control(control)
        else:
            self._control = None
        # 连接引用保留到回池校验之后，便于 run_pooled 检查未完成 prompt。
        self.conn._turn_runner = self
        self._steers.clear()
        self._steer_items.clear()
        self._superseded_keys.clear()
        key = await self.prompt(text, attachments)
        self._active_prompt = key
        self._last_activity = time.monotonic()
        notify_task = asyncio.create_task(self.notifications.get())
        stop_task = asyncio.create_task(stop_event.wait()) if stop_event is not None else None
        deadline = time.monotonic() + timeout if timeout is not None else (
            time.monotonic() + self.options.turn_timeout if self.options.turn_timeout is not None else None)
        cancel_sent = False
        cancel_deadline = None
        drained = []
        result = None
        final_result = None
        rc, error = 0, None
        try:
            while True:
                if deadline is not None and time.monotonic() >= deadline:
                    raise TimeoutError('ACP 回合超时')
                native_tasks = self._native_tasks()
                unfinished = [future for future in self._prompt_futures.values() if not future.done()]
                if final_result is not None and not self._steers and not unfinished and not native_tasks:
                    result = final_result
                    break
                watched = [notify_task, *self._prompt_futures.values(), *native_tasks]
                if stop_task is not None:
                    watched.append(stop_task)
                remaining = None if deadline is None else max(0.001, deadline - time.monotonic())
                done, _ = await asyncio.wait(
                    watched, timeout=min(remaining, self.options.idle_poll_seconds)
                    if remaining is not None else self.options.idle_poll_seconds,
                    return_when=asyncio.FIRST_COMPLETED)
                if not done:
                    idle = time.monotonic() - self._last_activity
                    draining = bool(stop_event is not None and stop_event.is_set())
                    if await self._hook('on_idle_tick', idle, draining):
                        await self._cancel_safely()
                        rc, error = 130, '本轮已取消'
                        return rc, error
                    # 空闲钩子可能重置静默起点，看门狗必须使用重置后的时长。
                    idle = time.monotonic() - self._last_activity
                    watchdog = await self._hook('on_watchdog', idle)
                    if watchdog:
                        await self._cancel_safely()
                        self.conn.reusable = False
                        if isinstance(watchdog, str):
                            rc, error = 1, watchdog
                        else:
                            rc, error = 130, 'ACP 看门狗超时'
                        return rc, error
                    if deadline is not None and time.monotonic() >= deadline:
                        raise TimeoutError('ACP 回合超时')
                if stop_task is not None and stop_task in done:
                    if not cancel_sent:
                        cancel_sent = True
                        await self.cancel()
                        cancel_deadline = time.monotonic() + self.options.cancel_grace_seconds
                if cancel_deadline is not None and time.monotonic() >= cancel_deadline and any(
                        not future.done() for future in self._prompt_futures.values()):
                    rc, error = 130, '本轮已取消'
                    return rc, error
                # 原生任务必须被检索；异常已由 TurnControl 转成失败回执。
                for task in native_tasks:
                    if task in done:
                        try:
                            task.result()
                        except BaseException:
                            pass
                completed = [(prompt_key, future) for prompt_key, future in list(self._prompt_futures.items())
                             if future.done()]
                # 先处理拒绝再处理成功，避免旧 prompt 与新拒绝同批到达时错误接受新 prompt。
                for prompt_key, future in completed:
                    if prompt_key not in self._steer_items or not future.cancelled() and future.exception() is None:
                        continue
                    try:
                        future.result()
                    except BaseException as exc:
                        self._fail_steer(prompt_key, exc)
                for prompt_key, future in completed:
                    if prompt_key not in self._prompt_futures or future.cancelled():
                        continue
                    try:
                        prompt_result = future.result()
                    except BaseException as exc:
                        if prompt_key in self._steer_items:
                            self._fail_steer(prompt_key, exc)
                            continue
                        raise
                    if prompt_key in self._steers:
                        new = self._steers.pop(prompt_key)
                        self._superseded_keys.discard(prompt_key)
                        self._discard_prompt(prompt_key)
                        item = self._steer_items.get(new)
                        try:
                            await self._hook('on_steer_handoff', item, prompt_key, new, prompt_result)
                        except BaseException as exc:
                            if item is not None and self._control is not None:
                                self._control.resolve(item, str(exc))
                            raise
                        if item is not None and self._control is not None:
                            self._control.resolve(item)
                    elif prompt_key == self._active_prompt:
                        final_result = prompt_result
                        self._discard_prompt(prompt_key)
                    else:
                        self._discard_prompt(prompt_key)
                if notify_task in done:
                    frame = notify_task.result()
                    notify_task = asyncio.create_task(self.notifications.get())
                    if frame is None:
                        if any(not future.done() for future in self._prompt_futures.values()):
                            raise self._failure or ProtocolError('ACP 连接在回合完成前关闭')
                    else:
                        if on_frame is not None:
                            await _maybe_await(on_frame(frame))
                        await self._dispatch(frame)
            # 只等待已经排队的尾通知，按空闲间隔提前结束，避免拖住常驻连接。
            drain_deadline = time.monotonic() + self.options.tail_drain_seconds
            while time.monotonic() < drain_deadline:
                try:
                    frame = await asyncio.wait_for(self.notifications.get(),
                                                   min(0.03, max(0.001, drain_deadline - time.monotonic())))
                except asyncio.TimeoutError:
                    break
                if frame is None:
                    break
                drained.append(frame)
                if on_frame is not None:
                    await _maybe_await(on_frame(frame))
                await self._dispatch(frame)
            await self._hook('on_turn_end_drain', drained, result)
            if isinstance(result.get('usage'), dict):
                await self._hook('on_usage_update', result['usage'], {'sessionUpdate': 'usage_update'})
            elif isinstance(result.get('tokenUsage'), dict):
                await self._hook('on_usage_update', result['tokenUsage'], {'sessionUpdate': 'usage_update'})
            reason = result.get('stopReason')
            if reason in (None, 'end_turn'):
                rc, error = 0, ''
            elif reason == 'cancelled':
                rc, error = 130, '本轮已取消'
            else:
                rc, error = 1, f'ACP 停止原因：{reason}'
            return rc, error
        except TimeoutError:
            rc, error = 1, 'ACP 回合超时'
            await self._cancel_safely()
            self.conn.reusable = False
            raise TimeoutError(error) from None
        except BaseException as exc:
            rc, error = 1, str(exc)
            raise
        finally:
            if self._control is not None:
                for item in list(getattr(self._control, 'items', {}).values()):
                    if item.get('status') == 'waiting':
                        self._control.resolve(item, error or '引擎未确认追加')
                self._control.send_native = None
            # 取消并检索全部 prompt Future，杜绝拒绝路径留下未处理异常。
            futures = list(self._prompt_futures.values()) + list(self.pending.values())
            unique_futures = {id(future): future for future in futures if isinstance(future, asyncio.Future)}
            for future in unique_futures.values():
                if not future.done():
                    future.cancel()
            native_tasks = list(getattr(self._control, '_native_tasks', ())) if self._control is not None else []
            for task in native_tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*unique_futures.values(), *native_tasks, return_exceptions=True)
            self.pending.clear()
            self._prompt_futures.clear()
            self._steers.clear()
            self._steer_items.clear()
            self._superseded_keys.clear()
            self._active_prompt = None
            if not notify_task.done():
                notify_task.cancel()
            if stop_task is not None and not stop_task.done():
                stop_task.cancel()
            await asyncio.gather(*[t for t in (notify_task, stop_task) if t is not None], return_exceptions=True)
            await self._hook('on_turn_end', result, rc, error)

    async def on_idle_tick(self, idle_seconds, draining=False):
        return False

    async def on_watchdog(self, idle_seconds):
        return None

    async def close(self):
        if self._closed:
            return
        self._closed = True
        if self._reader_task is not None:
            self._reader_task.cancel()
            await asyncio.gather(self._reader_task, return_exceptions=True)
        tasks = list(self._request_tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        # 关闭后释放显式归属，避免连接对象残留已结束的 runner。
        if getattr(self.conn, 'request_dispatcher', None) is self:
            self.conn.request_dispatcher = None
        for future in list(self.pending.values()):
            if not future.done():
                future.cancel()
        self.pending.clear()
        await self.conn.aclose()


class TitleConnectionRegistry:
    """活跃连接注册表，供标题异步回写并抑制原生标题回声。"""

    def __init__(self):
        self.connections = set()

    def register(self, conn, thread_id=''):
        if not hasattr(conn, '_title_echo'):
            conn._title_echo = {}
        if not hasattr(conn, '_title_requests'):
            conn._title_requests = set()
        if thread_id:
            conn.thread_id = thread_id
        self.connections.add(conn)
        return conn

    def unregister(self, conn):
        self.connections.discard(conn)

    register_connection = register
    unregister_connection = unregister

    async def sync_title(self, thread_id, title, *, method='session/set_title',
                         params_builder=None, request_builder=None):
        """向匹配的活跃连接回写标题；同步/异步 request 均可。"""
        sent = 0
        for conn in list(self.connections):
            current_id = str(getattr(conn, 'thread_id', '') or getattr(conn, 'session_id', '') or '')
            if thread_id and current_id != str(thread_id):
                continue
            if not getattr(conn, 'reusable', True):
                continue
            echoes = getattr(conn, '_title_echo', {})
            if echoes.get(current_id) == title:
                continue
            echoes[current_id] = title
            try:
                params = params_builder(conn, current_id, title) if params_builder else {
                    'sessionId': current_id, 'title': title}
                if request_builder is not None:
                    key = await _maybe_await(request_builder(conn, method, params))
                elif hasattr(conn, 'request'):
                    key = conn.request(method, **params)
                else:
                    key = await conn.request_async(method, params)
                conn._title_requests.add(key)
                sent += 1
            except Exception:
                echoes.pop(current_id, None)
                raise
        return sent


_ACTIVE_CONNECTIONS = set()
TITLE_CONNECTIONS = TitleConnectionRegistry()


def register_title_connection(conn, thread_id=''):
    _ACTIVE_CONNECTIONS.add(conn)
    return TITLE_CONNECTIONS.register(conn, thread_id)


def unregister_title_connection(conn):
    _ACTIVE_CONNECTIONS.discard(conn)
    TITLE_CONNECTIONS.unregister(conn)


__all__ = [
    'ProtocolError', 'SetupFailed', '_ProtocolError', '_SetupFailed', '_IO_ERRORS',
    'terminate_process_group', 'StdioConnection', '_StdioConnection',
    'IdlePool', '_IdlePool', 'run_pooled', '_run_pooled', '_run_with_stop',
    'AcpSessionOptions', 'AcpTurnHooks', 'AcpSessionRunner',
    'TitleConnectionRegistry', 'TITLE_CONNECTIONS',
    'register_title_connection', 'unregister_title_connection',
    'hash_pool_key', 'find_descendant_pids', 'scan_turn_token_pids',
    'GlobalPoolCoordinator', 'POOL_COORDINATOR', 'PoolCapacityError', 'PoolDrainingError',
    'set_pool_draining', 'is_pool_draining', 'connection_for_pid',
]
