"""跨进程轻量账号并发槽位控制。

按 engine 在独立目录下维护 .coord.lock 协调锁与每个活跃占用的 .lease 文件锁：
- .lease 文件由持有进程打开并持有 LOCK_EX | LOCK_NB 独占锁，记录归属元数据；
- 扫描时只有无法非阻塞加锁的文件才视为活跃占用，因此进程崩溃或 kill -9 后
  内核自动释放文件锁，不会产生僵尸槽位；已释放的陈旧 .lease 会被顺手清理。
"""
from __future__ import annotations

import asyncio
import inspect
import json
import os
import random
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .compat_posix import SAFE_O_NOFOLLOW, lock_file, unlock_file
from .config import DATA_DIR

DEFAULT_ACCOUNT_MAX_CONCURRENCY = 2
MIN_ACCOUNT_MAX_CONCURRENCY = 0
MAX_ACCOUNT_MAX_CONCURRENCY = 8

# 单账号并发保底偏好：默认每号至少 4 路，可在设置页调整到 [1, 8]。
DEFAULT_ACCOUNT_CONCURRENCY_FLOOR = 4
MIN_ACCOUNT_CONCURRENCY_FLOOR = 1
MAX_ACCOUNT_CONCURRENCY_FLOOR = 8

# 只读轻任务快车道：默认每账号额外 1 个只读槽位，可用环境变量覆盖，0 表示关闭。
DEFAULT_READONLY_CONCURRENCY_BONUS = 1
MIN_READONLY_CONCURRENCY_BONUS = 0
MAX_READONLY_CONCURRENCY_BONUS = 8
READONLY_CONCURRENCY_BONUS_ENV = 'CREWDECK_READONLY_CONCURRENCY_BONUS'

# 排队进度回调的最小间隔（秒）。
_WAIT_NOTIFY_INTERVAL_SEC = 5.0


def clamp_account_max_concurrency(value: Any) -> int:
    """把单号并发上限夹取到 [0, 8]；空值或非法值回退默认值 2。"""
    if value is None or isinstance(value, bool):
        return DEFAULT_ACCOUNT_MAX_CONCURRENCY
    try:
        num = int(float(value))
    except (TypeError, ValueError, OverflowError):
        return DEFAULT_ACCOUNT_MAX_CONCURRENCY
    return max(MIN_ACCOUNT_MAX_CONCURRENCY, min(MAX_ACCOUNT_MAX_CONCURRENCY, num))


def clamp_account_concurrency_floor(value: Any) -> int:
    """把单账号并发保底夹取到 [1, 8]；空值、布尔或非法值回退默认值 4。"""
    if value is None or isinstance(value, bool):
        return DEFAULT_ACCOUNT_CONCURRENCY_FLOOR
    if isinstance(value, str) and not value.strip():
        return DEFAULT_ACCOUNT_CONCURRENCY_FLOOR
    try:
        num = int(float(value))
    except (TypeError, ValueError, OverflowError):
        return DEFAULT_ACCOUNT_CONCURRENCY_FLOOR
    return max(MIN_ACCOUNT_CONCURRENCY_FLOOR, min(MAX_ACCOUNT_CONCURRENCY_FLOOR, num))


def parse_account_max_concurrency_override(value: Any) -> int | None:
    """解析显式单号并发覆盖值；auto/空值返回 None，非法值同样返回 None。"""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, str):
        text = value.strip()
        if not text or text.lower() == 'auto':
            return None
    try:
        # 先校验能否转为数值，避免非法文本被 clamp 回退成默认数字而误判为显式覆盖。
        int(float(value))
    except (TypeError, ValueError, OverflowError):
        return None
    return clamp_account_max_concurrency(value)


def resolve_env_account_max_concurrency(env: dict | None = None) -> int | None:
    """从指定环境映射或 os.environ 读取单号并发显式覆盖值。"""
    source = os.environ if env is None else env
    return parse_account_max_concurrency_override(
        source.get('TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY'))


def compute_coupled_account_concurrency(
        total_parallel: Any, account_count: Any,
        *, min_per_account: Any = DEFAULT_ACCOUNT_CONCURRENCY_FLOOR) -> int:
    """按 ceil(并行拆分总路数 / 当前可用账号数) 计算单账号并发上限，并受单号保底约束。

    串行模式（总路数 <= 1）固定返回 1；其余情况返回 min(8, max(保底值, ceil(total / count)))。
    """
    if isinstance(total_parallel, bool) or total_parallel is None:
        total = 4
    else:
        try:
            total = int(float(total_parallel))
        except (TypeError, ValueError, OverflowError):
            total = 4
    total = max(1, min(MAX_ACCOUNT_MAX_CONCURRENCY, total))
    # 严格尊重串行模式：并行拆分为 1 路时不叠加保底。
    if total <= 1:
        return 1
    if isinstance(account_count, bool) or account_count is None:
        count = 1
    else:
        try:
            count = int(float(account_count))
        except (TypeError, ValueError, OverflowError):
            count = 1
    count = max(1, count)
    floor = clamp_account_concurrency_floor(min_per_account)
    coupled = (total + count - 1) // count
    return min(MAX_ACCOUNT_MAX_CONCURRENCY, max(floor, coupled))


def clamp_readonly_concurrency_bonus(value: Any) -> int:
    """把只读快车道额外配额夹取到 [0, 8]；空值、布尔或非法值回退默认 1。"""
    if value is None or isinstance(value, bool):
        return DEFAULT_READONLY_CONCURRENCY_BONUS
    if isinstance(value, str) and not value.strip():
        return DEFAULT_READONLY_CONCURRENCY_BONUS
    try:
        num = int(float(value))
    except (TypeError, ValueError, OverflowError):
        return DEFAULT_READONLY_CONCURRENCY_BONUS
    return max(MIN_READONLY_CONCURRENCY_BONUS, min(MAX_READONLY_CONCURRENCY_BONUS, num))


def resolve_readonly_concurrency_bonus(
    readonly_bonus: Any = None, env: dict | None = None,
) -> int:
    """解析只读快车道额外配额：显式参数优先，否则读取环境变量，默认 1；0 关闭。"""
    if readonly_bonus is None:
        source = os.environ if env is None else env
        raw = source.get(READONLY_CONCURRENCY_BONUS_ENV)
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            return DEFAULT_READONLY_CONCURRENCY_BONUS
        readonly_bonus = raw
    return clamp_readonly_concurrency_bonus(readonly_bonus)


def normalize_lane(lane: Any) -> str:
    """把租约通道归一化为 'write' 或 'readonly'，未知值回退普通写通道。"""
    return 'readonly' if str(lane or '').strip().lower() == 'readonly' else 'write'


def _resolve_dynamic_limit(max_per_account: Any, candidates: list[str]) -> int:
    """解析每轮的单号并发上限；支持传入按当前候选账号动态计算的 callable。"""
    if callable(max_per_account):
        try:
            value = max_per_account(candidates)
        except Exception:
            return DEFAULT_ACCOUNT_MAX_CONCURRENCY
        return clamp_account_max_concurrency(value)
    return clamp_account_max_concurrency(max_per_account)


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
    return lock_file(fd, exclusive=True, nonblocking=True)


@contextmanager
def _coordinated(directory: Path, *, create: bool = True):
    """持有目录级协调锁；目录不存在且不要求创建时直接返回未就绪。"""
    if create:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    elif not directory.is_dir():
        yield False
        return
    try:
        fd = os.open(directory / '.coord.lock', os.O_RDWR | os.O_CREAT | SAFE_O_NOFOLLOW, 0o600)
    except FileNotFoundError:
        yield False
        return
    try:
        lock_file(fd, exclusive=True)
        yield True
    finally:
        unlock_file(fd)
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
            fd = os.open(path, os.O_RDONLY | SAFE_O_NOFOLLOW)
        except OSError:
            continue
        try:
            if _try_lock(fd):
                # 能立刻加锁说明没有存活持有者，顺手清理陈旧 lease 文件。
                try:
                    path.unlink()
                except OSError:
                    pass
                unlock_file(fd)
                continue
            meta = _read_lease_meta(fd)
        finally:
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
    """把活跃 lease 列表汇总为 account_id -> 在跑数（含只读与写任务）。"""
    counts: dict[str, int] = {}
    for meta in active:
        account_id = str(meta.get('account_id') or '')
        if not account_id:
            continue
        counts[account_id] = counts.get(account_id, 0) + 1
    return counts


def _count_by_account_lane(
    active: list[dict[str, Any]],
) -> tuple[dict[str, int], dict[str, int]]:
    """把活跃 lease 汇总为 (account_id -> 写任务数, account_id -> 只读任务数)。

    缺少 lane 字段的历史 lease 视为普通写任务。
    """
    write_counts: dict[str, int] = {}
    readonly_counts: dict[str, int] = {}
    for meta in active:
        account_id = str(meta.get('account_id') or '')
        if not account_id:
            continue
        if normalize_lane(meta.get('lane')) == 'readonly':
            readonly_counts[account_id] = readonly_counts.get(account_id, 0) + 1
        else:
            write_counts[account_id] = write_counts.get(account_id, 0) + 1
    return write_counts, readonly_counts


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
    lane: str = 'write'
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
        unlock_file(self.fd)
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
    lane: str = 'write',
) -> AccountSlotLease:
    """在已持有协调锁的前提下创建并锁定一个 lease 文件。"""
    lease_path = directory / f'{uuid.uuid4().hex}.lease'
    fd = os.open(
        lease_path, os.O_RDWR | os.O_CREAT | os.O_EXCL | SAFE_O_NOFOLLOW, 0o600)
    try:
        if not _try_lock(fd):
            raise OSError('无法锁定新建 lease 文件')
        payload = {
            'run_id': str(run_id or ''),
            'pid': os.getpid(),
            'engine': str(engine or ''),
            'account_id': str(account_id or ''),
            'model': str(model or ''),
            'lane': normalize_lane(lane),
            'acquired_at': time.time(),
        }
        data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        os.lseek(fd, 0, os.SEEK_SET)
        os.write(fd, data)
    except BaseException:
        unlock_file(fd)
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
        lane=normalize_lane(lane),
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


def _choose_lane_account(
    candidates: list[str],
    write_counts: dict[str, int],
    readonly_counts: dict[str, int],
    *,
    prefer_account: str,
    max_per_account: int,
    lane: str,
    readonly_bonus: int,
) -> tuple[str, str] | None:
    """按通道挑选目标账号，返回 (account_id, mode)；无可用槽位返回 None。

    - write：仅受普通写上限 max_per_account 与总容量 max_per_account + readonly_bonus 约束；
    - readonly：普通槽位有空余时走常规容量，写槽已满时若该号只读活跃数
      小于 readonly_bonus 可进入受控快车道，且总占用不突破 max+readonly_bonus。
    - max_per_account <= 0 为历史不限并发模式，保持原有按总在跑数均衡语义。
    """
    index = {aid: pos for pos, aid in enumerate(candidates)}
    if max_per_account <= 0:
        total_counts = {
            aid: write_counts.get(aid, 0) + readonly_counts.get(aid, 0)
            for aid in candidates
        }
        if prefer_account in index and total_counts.get(prefer_account, 0) == 0:
            return prefer_account, 'primary'
        chosen = min(candidates, key=lambda aid: (total_counts.get(aid, 0), index[aid]))
        return chosen, ('primary' if chosen == prefer_account else 'balanced')

    bonus = max(0, int(readonly_bonus))
    total_cap = max_per_account + bonus
    effective_lane = lane if bonus > 0 else 'write'
    eligible: list[str] = []
    for aid in candidates:
        writes = write_counts.get(aid, 0)
        reads = readonly_counts.get(aid, 0)
        total = writes + reads
        if total >= total_cap:
            continue
        if effective_lane == 'readonly':
            # 普通写槽未满时共享常规容量；写槽已满时只能使用受控只读快车道配额。
            if writes < max_per_account or reads < bonus:
                eligible.append(aid)
        else:
            if writes < max_per_account:
                eligible.append(aid)
    if not eligible:
        return None
    if effective_lane == 'readonly':
        score = {
            aid: write_counts.get(aid, 0) + readonly_counts.get(aid, 0)
            for aid in eligible
        }
    else:
        score = {aid: write_counts.get(aid, 0) for aid in eligible}
    if prefer_account in score and score[prefer_account] == 0:
        return prefer_account, 'primary'
    chosen = min(eligible, key=lambda aid: (score[aid], index[aid]))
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
    lane: str = 'write',
    readonly_bonus: Any = None,
) -> AccountSlotLease | None:
    """在协调锁保护下原子挑选最空闲账号并签发 lease；全满返回 None。

    lane='readonly' 时可使用受控只读快车道，readonly_bonus 默认按环境变量或 1 解析。
    """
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
    resolved_lane = normalize_lane(lane)
    bonus = resolve_readonly_concurrency_bonus(readonly_bonus)
    directory = _engine_dir(engine, db, slot_root)
    with _coordinated(directory, create=True):
        active = _scan_active_leases(directory, ignore_run_ids)
        write_counts, readonly_counts = _count_by_account_lane(active)
        total_counts = _count_by_account(active)
        inflight = {aid: total_counts.get(aid, 0) for aid in candidates}
        picked = _choose_lane_account(
            candidates, write_counts, readonly_counts,
            prefer_account=prefer, max_per_account=limit,
            lane=resolved_lane, readonly_bonus=bonus,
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
            lane=resolved_lane,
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
    lane: str = 'write',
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
            lane=lane,
        )


def acquire_account_slot_with_queue(
    engine: str,
    candidate_accounts_fn,
    *,
    max_per_account: Any = DEFAULT_ACCOUNT_MAX_CONCURRENCY,
    prefer_account: str = '',
    run_id: str = '',
    model: str = '',
    wait_timeout_sec: float = 180.0,
    poll_interval_sec: float = 0.25,
    db=None,
    slot_root: str | Path | None = None,
    is_cancelled=None,
    on_wait=None,
    lane: str = 'write',
    readonly_bonus: Any = None,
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
        # 每轮按当前候选账号数动态重算单号并发上限，账号减少时可立即提额放行。
        current_limit = _resolve_dynamic_limit(max_per_account, candidates)
        lease = try_acquire_balanced_slot(
            engine,
            candidates,
            max_per_account=current_limit,
            prefer_account=prefer_account,
            run_id=run_id,
            model=model,
            db=db,
            slot_root=slot_root,
            lane=lane,
            readonly_bonus=readonly_bonus,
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
                lane=lane,
            )
        if last_notify is None or elapsed - last_notify >= _WAIT_NOTIFY_INTERVAL_SEC:
            last_notify = elapsed
            if on_wait is not None:
                inflight_map = get_engine_inflight_counts(engine, db=db, slot_root=slot_root)
                try:
                    on_wait(elapsed, inflight_map, current_limit)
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
    max_per_account: Any = DEFAULT_ACCOUNT_MAX_CONCURRENCY,
    prefer_account: str = '',
    run_id: str = '',
    model: str = '',
    wait_timeout_sec: float = 180.0,
    poll_interval_sec: float = 0.25,
    db=None,
    slot_root: str | Path | None = None,
    is_cancelled=None,
    on_wait=None,
    lane: str = 'write',
    readonly_bonus: Any = None,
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
        # 每轮按当前候选账号数动态重算单号并发上限，账号减少时可立即提额放行。
        current_limit = _resolve_dynamic_limit(max_per_account, candidates)
        lease = try_acquire_balanced_slot(
            engine,
            candidates,
            max_per_account=current_limit,
            prefer_account=prefer_account,
            run_id=run_id,
            model=model,
            db=db,
            slot_root=slot_root,
            lane=lane,
            readonly_bonus=readonly_bonus,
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
                lane=lane,
            )
        if last_notify is None or elapsed - last_notify >= _WAIT_NOTIFY_INTERVAL_SEC:
            last_notify = elapsed
            if on_wait is not None:
                inflight_map = get_engine_inflight_counts(engine, db=db, slot_root=slot_root)
                try:
                    await _maybe_await(on_wait(elapsed, inflight_map, current_limit))
                except Exception:
                    pass
        sleep_for = poll * random.uniform(0.85, 1.15)
        remaining = timeout - elapsed
        if remaining > 0:
            sleep_for = min(sleep_for, remaining)
        await asyncio.sleep(max(0.0, sleep_for))
