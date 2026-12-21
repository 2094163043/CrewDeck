"""跨进程轻量账号并发槽位控制。

按 engine 在独立目录下维护 .coord.lock 协调锁与每个活跃占用的 .lease 文件锁：
- .lease 文件由持有进程打开并持有 LOCK_EX | LOCK_NB 独占锁，记录归属元数据；
- 扫描时只有无法非阻塞加锁的文件才视为活跃占用，因此进程崩溃或 kill -9 后
  内核自动释放文件锁，不会产生僵尸槽位；已释放的陈旧 .lease 会被顺手清理。
"""
from __future__ import annotations

import asyncio
import errno
try:
    import fcntl
except ImportError:
    fcntl = None
try:
    import msvcrt
except ImportError:
    msvcrt = None
import inspect
import json
import os
import random
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .config import DATA_DIR

# Windows 缺少 O_NOFOLLOW；同进程锁操作串行化，避免线程同时操作文件锁。
_NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
_PROCESS_FILE_LOCK = threading.RLock()
_PROCESS_HELD_LOCKS: set[tuple[int, int]] = set()


def _file_identity(fd: int) -> tuple[int, int]:
    info = os.fstat(fd)
    return info.st_dev, info.st_ino


def _release_process_lock(fd: int) -> None:
    with _PROCESS_FILE_LOCK:
        _PROCESS_HELD_LOCKS.discard(_file_identity(fd))

DEFAULT_ACCOUNT_MAX_CONCURRENCY = 2
MIN_ACCOUNT_MAX_CONCURRENCY = 0
MAX_ACCOUNT_MAX_CONCURRENCY = 6

# 排队进度回调的最小间隔（秒）。
_WAIT_NOTIFY_INTERVAL_SEC = 5.0


def clamp_account_max_concurrency(value: Any) -> int:
    """把单号并发上限夹取到 [0, 6]；空值或非法值回退默认值 2。"""
    if value is None or isinstance(value, bool):
        return DEFAULT_ACCOUNT_MAX_CONCURRENCY
    try:
        num = int(float(value))
    except (TypeError, ValueError):
        return DEFAULT_ACCOUNT_MAX_CONCURRENCY
    return max(MIN_ACCOUNT_MAX_CONCURRENCY, min(MAX_ACCOUNT_MAX_CONCURRENCY, num))


def default_slot_root(db=None, slot_root: str | Path | None = None) -> Path:
    """解析槽位根目录：显式传入优先，其次按数据库路径隔离，最后回退 DATA_DIR。"""
    if slot_root is not None:
        return Path(slot_root)
    db_path = None
    if db is not None:
        raw = getattr(db, 'db_path', None)
        if raw:
            db_path = raw
        elif isinstance(db, (str, Path)):
            db_path = db
    if db_path:
        return Path(db_path).parent / 'account_slots'
    return DATA_DIR / 'account_slots'


def _engine_dir(engine: str, db=None, slot_root: str | Path | None = None) -> Path:
    """返回指定引擎的槽位目录。"""
    name = str(engine or '').strip() or 'unknown'
    name = name.replace('/', '_').replace('\\', '_')
    if name in ('.', '..'):
        name = 'unknown'
    return default_slot_root(db, slot_root) / name


def _try_lock(fd: int) -> bool:
    """尝试非阻塞独占加锁；已被其他打开实例持有时返回 False。"""
    with _PROCESS_FILE_LOCK:
        identity = _file_identity(fd)
        if fcntl is None and identity in _PROCESS_HELD_LOCKS:
            return False
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            elif msvcrt is not None:
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            else:
                # 非 Windows 且没有 fcntl 的极端环境仅协调本进程线程。
                _PROCESS_HELD_LOCKS.add(identity)
                return True
        except OSError as exc:
            if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                return False
            raise
        if fcntl is None:
            _PROCESS_HELD_LOCKS.add(identity)
    return True


@contextmanager
def _coordinated(directory: Path, *, create: bool = True):
    """持有目录级协调锁；目录不存在且不要求创建时直接返回未就绪。"""
    if create:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    elif not directory.is_dir():
        yield False
        return
    try:
        fd = os.open(directory / '.coord.lock', os.O_RDWR | os.O_CREAT | _NOFOLLOW, 0o600)
    except FileNotFoundError:
        yield False
        return
    try:
        with _PROCESS_FILE_LOCK:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_EX)
            elif msvcrt is not None:
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
            yield True
    finally:
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_UN)
            elif msvcrt is not None:
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
        try:
            os.close(fd)
        except OSError:
            pass


def _read_lease_meta(fd: int) -> dict[str, Any]:
    """读取 lease 文件中的 JSON 元数据，损坏时返回空字典。"""
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        raw = os.read(fd, 65536)
        meta = json.loads(raw.decode('utf-8', errors='replace'))
    except (OSError, ValueError, RecursionError):
        return {}
    return dict(meta) if isinstance(meta, dict) else {}


def _scan_active_leases(
    directory: Path,
    ignore_run_ids: set[str] | frozenset[str] | None = None,
) -> list[dict[str, Any]]:
    """扫描活跃 lease：仅统计无法非阻塞加锁的文件，并清理陈旧文件。

    必须在 _coordinated 协调锁保护下调用。
    """
    ignored = {str(item) for item in (ignore_run_ids or ())}
    active: list[dict[str, Any]] = []
    try:
        paths = sorted(directory.glob('*.lease'))
    except OSError:
        return active
    for path in paths:
        try:
            fd = os.open(path, os.O_RDONLY | _NOFOLLOW)
        except OSError:
            continue
        try:
            if _try_lock(fd):
                # 能立刻加锁说明没有存活持有者，顺手清理陈旧 lease 文件。
                try:
                    path.unlink()
                except OSError:
                    pass
                continue
            meta = _read_lease_meta(fd)
        finally:
            _release_process_lock(fd)
            try:
                os.close(fd)
            except OSError:
                pass
        run_id = str(meta.get('run_id') or '')
        if run_id and run_id in ignored:
            continue
        active.append(meta)
    return active


def _count_by_account(active: list[dict[str, Any]]) -> dict[str, int]:
    """把活跃 lease 列表汇总为 account_id -> 在跑数。"""
    counts: dict[str, int] = {}
    for meta in active:
        account_id = str(meta.get('account_id') or '')
        if not account_id:
            continue
        counts[account_id] = counts.get(account_id, 0) + 1
    return counts


@dataclass
class AccountSlotLease:
    """一次账号并发槽位占用；release() 幂等释放锁并删除 lease 文件。"""

    fd: int
    lease_path: Path
    engine: str
    account_id: str
    run_id: str = ''
    model: str = ''
    inflight_before: int = 0
    waited_sec: float = 0.0
    queued: bool = False
    mode: str = 'primary'
    released: bool = False
    acquired_at: float = field(default_factory=time.time)

    def release(self) -> None:
        if self.released:
            return
        self.released = True
        # 先删文件再关闭 fd：删除时仍持有锁，其他扫描不会误判为活跃。
        try:
            self.lease_path.unlink()
        except OSError:
            pass
        _release_process_lock(self.fd)
        try:
            os.close(self.fd)
        except OSError:
            pass

    def __enter__(self) -> 'AccountSlotLease':
        return self

    def __exit__(self, exc_type, exc, tb) -> bool:
        self.release()
        return False


def _create_lease(
    directory: Path,
    *,
    engine: str,
    account_id: str,
    run_id: str,
    model: str,
    inflight_before: int,
    waited_sec: float,
    queued: bool,
    mode: str,
) -> AccountSlotLease:
    """在已持有协调锁的前提下创建并锁定一个 lease 文件。"""
    lease_path = directory / f'{uuid.uuid4().hex}.lease'
    fd = os.open(lease_path, os.O_RDWR | os.O_CREAT | os.O_EXCL | _NOFOLLOW, 0o600)
    try:
        if not _try_lock(fd):
            raise OSError('无法锁定新建 lease 文件')
        payload = {
            'run_id': str(run_id or ''),
            'pid': os.getpid(),
            'engine': str(engine or ''),
            'account_id': str(account_id or ''),
            'model': str(model or ''),
            'acquired_at': time.time(),
        }
        data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        os.lseek(fd, 0, os.SEEK_SET)
        os.write(fd, data)
    except BaseException:
        _release_process_lock(fd)
        try:
            os.close(fd)
        except OSError:
            pass
        try:
            lease_path.unlink()
        except OSError:
            pass
        raise
    return AccountSlotLease(
        fd=fd,
        lease_path=lease_path,
        engine=str(engine or ''),
        account_id=str(account_id or ''),
        run_id=str(run_id or ''),
        model=str(model or ''),
        inflight_before=int(inflight_before),
        waited_sec=float(waited_sec),
        queued=bool(queued),
        mode=str(mode or 'primary'),
    )


def get_engine_inflight_counts(
    engine: str,
    *,
    db=None,
    slot_root: str | Path | None = None,
    ignore_run_ids: set[str] | frozenset[str] | None = None,
) -> dict[str, int]:
    """返回该引擎各 account_id 当前活跃在跑数。"""
    directory = _engine_dir(engine, db, slot_root)
    if not directory.is_dir():
        return {}
    with _coordinated(directory, create=False) as ready:
        if not ready:
            return {}
        active = _scan_active_leases(directory, ignore_run_ids)
        return _count_by_account(active)


def _choose_account(
    candidates: list[str],
    inflight: dict[str, int],
    *,
    prefer_account: str,
    max_per_account: int,
) -> tuple[str, str] | None:
    """按均衡规则挑选目标账号，返回 (account_id, mode)；全满返回 None。"""
    index = {aid: pos for pos, aid in enumerate(candidates)}
    if max_per_account <= 0:
        if prefer_account in index and inflight.get(prefer_account, 0) == 0:
            return prefer_account, 'primary'
        chosen = min(candidates, key=lambda aid: (inflight.get(aid, 0), index[aid]))
        return chosen, ('primary' if chosen == prefer_account else 'balanced')
    unfull = [aid for aid in candidates if inflight.get(aid, 0) < max_per_account]
    if not unfull:
        return None
    if prefer_account in unfull and inflight.get(prefer_account, 0) == 0:
        return prefer_account, 'primary'
    chosen = min(unfull, key=lambda aid: (inflight.get(aid, 0), index[aid]))
    return chosen, ('primary' if chosen == prefer_account else 'balanced')


def try_acquire_balanced_slot(
    engine: str,
    candidate_accounts,
    *,
    max_per_account: int = DEFAULT_ACCOUNT_MAX_CONCURRENCY,
    prefer_account: str = '',
    run_id: str = '',
    model: str = '',
    db=None,
    slot_root: str | Path | None = None,
    ignore_run_ids: set[str] | frozenset[str] | None = None,
) -> AccountSlotLease | None:
    """在协调锁保护下原子挑选最空闲账号并签发 lease；全满返回 None。"""
    candidates: list[str] = []
    seen: set[str] = set()
    for raw in candidate_accounts or ():
        account_id = str(raw or '')
        if account_id and account_id not in seen:
            seen.add(account_id)
            candidates.append(account_id)
    if not candidates:
        return None
    try:
        limit = int(max_per_account)
    except (TypeError, ValueError):
        limit = DEFAULT_ACCOUNT_MAX_CONCURRENCY
    prefer = str(prefer_account or '')
    directory = _engine_dir(engine, db, slot_root)
    with _coordinated(directory, create=True):
        active = _scan_active_leases(directory, ignore_run_ids)
        counts = _count_by_account(active)
        inflight = {aid: counts.get(aid, 0) for aid in candidates}
        picked = _choose_account(
            candidates, inflight,
            prefer_account=prefer, max_per_account=limit,
        )
        if picked is None:
            return None
        chosen, mode = picked
        return _create_lease(
            directory,
            engine=engine,
            account_id=chosen,
            run_id=run_id,
            model=model,
            inflight_before=inflight.get(chosen, 0),
            waited_sec=0.0,
            queued=False,
            mode=mode,
        )


def _force_overflow_lease(
    engine: str,
    candidates: list[str],
    *,
    waited_sec: float,
    run_id: str,
    model: str,
    db=None,
    slot_root: str | Path | None = None,
) -> AccountSlotLease | None:
    """排队超时兜底：在当前候选中挑在跑数最小者强制签发 lease。"""
    if not candidates:
        return None
    directory = _engine_dir(engine, db, slot_root)
    with _coordinated(directory, create=True):
        active = _scan_active_leases(directory, None)
        counts = _count_by_account(active)
        index = {aid: pos for pos, aid in enumerate(candidates)}
        chosen = min(candidates, key=lambda aid: (counts.get(aid, 0), index[aid]))
        return _create_lease(
            directory,
            engine=engine,
            account_id=chosen,
            run_id=run_id,
            model=model,
            inflight_before=counts.get(chosen, 0),
            waited_sec=float(waited_sec),
            queued=True,
            mode='overflow_timeout',
        )


def acquire_account_slot_with_queue(
    engine: str,
    candidate_accounts_fn,
    *,
    max_per_account: int = DEFAULT_ACCOUNT_MAX_CONCURRENCY,
    prefer_account: str = '',
    run_id: str = '',
    model: str = '',
    wait_timeout_sec: float = 180.0,
    poll_interval_sec: float = 0.25,
    db=None,
    slot_root: str | Path | None = None,
    is_cancelled=None,
    on_wait=None,
) -> AccountSlotLease | None:
    """带排队削峰的同步槽位获取；超时兜底强制放行避免死锁。"""
    started = time.monotonic()
    last_notify: float | None = None
    poll = float(poll_interval_sec) if poll_interval_sec is not None else 0.25
    if poll <= 0:
        poll = 0.01
    timeout = float(wait_timeout_sec) if wait_timeout_sec is not None else 180.0
    while True:
        candidates = [str(aid) for aid in (candidate_accounts_fn() or ()) if str(aid or '')]
        lease = try_acquire_balanced_slot(
            engine,
            candidates,
            max_per_account=max_per_account,
            prefer_account=prefer_account,
            run_id=run_id,
            model=model,
            db=db,
            slot_root=slot_root,
        )
        if lease is not None:
            elapsed = time.monotonic() - started
            if elapsed > 0:
                lease.waited_sec = elapsed
                lease.queued = True
            return lease
        elapsed = time.monotonic() - started
        if is_cancelled is not None:
            try:
                if is_cancelled():
                    return None
            except Exception:
                pass
        if elapsed >= timeout:
            candidates = [str(aid) for aid in (candidate_accounts_fn() or ()) if str(aid or '')]
            return _force_overflow_lease(
                engine,
                candidates,
                waited_sec=elapsed,
                run_id=run_id,
                model=model,
                db=db,
                slot_root=slot_root,
            )
        if last_notify is None or elapsed - last_notify >= _WAIT_NOTIFY_INTERVAL_SEC:
            last_notify = elapsed
            if on_wait is not None:
                inflight_map = get_engine_inflight_counts(engine, db=db, slot_root=slot_root)
                try:
                    on_wait(elapsed, inflight_map, max_per_account)
                except Exception:
                    pass
        sleep_for = poll * random.uniform(0.85, 1.15)
        remaining = timeout - elapsed
        if remaining > 0:
            sleep_for = min(sleep_for, remaining)
        time.sleep(max(0.0, sleep_for))


async def _maybe_await(value):
    """兼容同步与异步回调返回值。"""
    if inspect.isawaitable(value):
        return await value
    return value


async def async_acquire_account_slot_with_queue(
    engine: str,
    candidate_accounts_fn,
    *,
    max_per_account: int = DEFAULT_ACCOUNT_MAX_CONCURRENCY,
    prefer_account: str = '',
    run_id: str = '',
    model: str = '',
    wait_timeout_sec: float = 180.0,
    poll_interval_sec: float = 0.25,
    db=None,
    slot_root: str | Path | None = None,
    is_cancelled=None,
    on_wait=None,
) -> AccountSlotLease | None:
    """异步版槽位获取：等待期间使用 asyncio.sleep，不阻塞事件循环。"""
    started = time.monotonic()
    last_notify: float | None = None
    poll = float(poll_interval_sec) if poll_interval_sec is not None else 0.25
    if poll <= 0:
        poll = 0.01
    timeout = float(wait_timeout_sec) if wait_timeout_sec is not None else 180.0
    while True:
        raw_candidates = await _maybe_await(candidate_accounts_fn())
        candidates = [str(aid) for aid in (raw_candidates or ()) if str(aid or '')]
        lease = try_acquire_balanced_slot(
            engine,
            candidates,
            max_per_account=max_per_account,
            prefer_account=prefer_account,
            run_id=run_id,
            model=model,
            db=db,
            slot_root=slot_root,
        )
        if lease is not None:
            elapsed = time.monotonic() - started
            if elapsed > 0:
                lease.waited_sec = elapsed
                lease.queued = True
            return lease
        elapsed = time.monotonic() - started
        if is_cancelled is not None:
            try:
                if await _maybe_await(is_cancelled()):
                    return None
            except Exception:
                pass
        if elapsed >= timeout:
            raw_candidates = await _maybe_await(candidate_accounts_fn())
            candidates = [str(aid) for aid in (raw_candidates or ()) if str(aid or '')]
            return _force_overflow_lease(
                engine,
                candidates,
                waited_sec=elapsed,
                run_id=run_id,
                model=model,
                db=db,
                slot_root=slot_root,
            )
        if last_notify is None or elapsed - last_notify >= _WAIT_NOTIFY_INTERVAL_SEC:
            last_notify = elapsed
            if on_wait is not None:
                inflight_map = get_engine_inflight_counts(engine, db=db, slot_root=slot_root)
                try:
                    await _maybe_await(on_wait(elapsed, inflight_map, max_per_account))
                except Exception:
                    pass
        sleep_for = poll * random.uniform(0.85, 1.15)
        remaining = timeout - elapsed
        if remaining > 0:
            sleep_for = min(sleep_for, remaining)
        await asyncio.sleep(max(0.0, sleep_for))
