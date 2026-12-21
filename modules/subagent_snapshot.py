from __future__ import annotations

import errno
try:
    import fcntl
except ImportError:
    fcntl = None
try:
    import msvcrt
except ImportError:
    msvcrt = None
import hashlib
import json
import math
import os
import re
import shutil
import stat
import subprocess
import tempfile
import time
import uuid
from contextlib import ExitStack, contextmanager
from pathlib import Path, PurePosixPath, PureWindowsPath
from threading import RLock

from .config import DATA_DIR

# 与执行器保持相同的遍历边界，不反向导入执行器。
# 同时覆盖工具链、构建缓存与临时目录，避免交接包被海量缓存文件撑爆。
_SKIP_DIRS = {'.git', 'node_modules', '.node24', '.node24-global', '__pycache__', 'backups', '.tailai_uploads',
              '.pytest_cache', 'subagent_snaps', 'subagent_locks',
              '.android-toolchain', 'gradle-home', '.gradle', '.tmp', '.cache'}


def _is_skip_dir(name: str) -> bool:
    """判断目录是否跳过扫描：命中基础名单，或目录名包含 venv（如 .venv、.doc-venv、my_venv）。"""
    return name in _SKIP_DIRS or 'venv' in str(name).lower()


def _is_noise_path(rel_path: str) -> bool:
    """统一噪音路径判定：相对路径中任意一级目录段命中跳过名单即整体跳过。"""
    return any(_is_skip_dir(part) for part in PurePosixPath(rel_path).parts[:-1])


_RUNTIME_DIRS = {'data', 'home', 'logs', 'workspaces'}
_RECENT_LOCKS_TTL_SECONDS = 2 * 3600
# 文件系统 mtime 与锁账本落盘存在微抖动，时间窗口边界保留容差避免漏检同期并发任务。
_CONCURRENT_LOCK_JITTER_SECONDS = 0.5
_RECENT_LOCKS_LIMIT = 200
_BINARY = set('.png .jpg .jpeg .gif .webp .pdf .doc .docx .xls .xlsx .ppt .pptx .zip .gz .tar .sqlite .db .bin .woff .woff2 .so .exe'.split())
_RUNTIME_DB_SUFFIXES = ('.db', '.db-wal', '.db-shm', '.db-journal', '.sqlite', '.sqlite3',
                        '.sqlite-wal', '.sqlite-shm', '.sqlite3-wal', '.sqlite3-shm')
_SECRET = re.compile(r'sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{35}|ghp_[A-Za-z0-9]{36}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|REDACTED KEY')
_LIMIT = 2000
_MIB = 1024 * 1024
_BUSY = '当前工作区已有写模式子代理正在执行，请等待完成或改用只读模式'
_CONFLICT = '文件在本轮结束后已被修改，已拒绝覆盖以保护新改动'
# Windows 缺少 O_NOFOLLOW；同进程锁操作串行化，避免线程同时操作文件锁。
_NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
_PROCESS_FILE_LOCK = RLock()
_PROCESS_HELD_LOCKS: set[tuple[int, int]] = set()


def _file_identity(fd):
    info = os.fstat(fd)
    return info.st_dev, info.st_ino


def _release_process_lock(fd):
    with _PROCESS_FILE_LOCK:
        _PROCESS_HELD_LOCKS.discard(_file_identity(fd))


def _relative(root, value, *, absolute=False, no_links=False):
    path = Path(value)
    if '..' in path.parts or '\x00' in value or '.git' in path.parts:
        raise ValueError(f'不安全的路径：{value}')
    if path.is_absolute():
        if not absolute or not path.is_relative_to(root):
            raise ValueError(f'路径越界：{value}')
        path = path.relative_to(root)
    current = root
    for component in path.parts:
        current /= component
        if current.is_symlink():
            try:
                target = current.resolve().relative_to(root)
            except (ValueError, RuntimeError, OSError) as exc:
                raise ValueError(f'不安全的符号链接：{value}') from exc
            if no_links or '.git' in target.parts:
                raise ValueError(f'不安全的符号链接：{value}')
    return path.as_posix()


def normalize_allowed_paths(workspace_dir: str, raw_paths: list[str] | str | None = None) -> list[str]:
    root = Path(workspace_dir).resolve()
    items = raw_paths.split(',') if isinstance(raw_paths, str) else raw_paths or []
    result = []
    for item in items:
        value = item.strip().replace('\\', '/')
        if not value:
            continue
        if PureWindowsPath(value).drive:
            raise ValueError(f'路径越界：{value}')
        rel = _relative(root, value, absolute=True)
        if rel != '.' and rel not in result:
            result.append(rel)
    return result


def is_path_allowed(rel_path: str, allowed_paths: list[str] | None = None) -> bool:
    return not allowed_paths or any(rel_path == r or rel_path.startswith(r + '/') for r in allowed_paths)


def _is_runtime_db_noise(rel_path: str) -> bool:
    """判断路径是否为运行期数据库及其旁路状态文件。"""
    return rel_path.lower().endswith(_RUNTIME_DB_SUFFIXES)


def default_storage_root(kind: str, db=None, workspace_dir: str | Path | None = None) -> Path:
    if kind not in ('subagent_snaps', 'subagent_locks'):
        raise ValueError('未知存储类型')
    if getattr(db, 'db_path', None):
        candidate = Path(db.db_path).parent / kind
    elif 'PYTEST_CURRENT_TEST' in os.environ:
        candidate = Path(tempfile.gettempdir()) / f'tailai_{kind}'
    else:
        candidate = DATA_DIR / kind
    if workspace_dir is not None and candidate.resolve().is_relative_to(Path(workspace_dir).resolve()):
        return Path(tempfile.gettempdir()) / f'tailai_{kind}'
    return candidate


def _storage(root, override, kind):
    storage = Path(default_storage_root(kind, workspace_dir=root) if override is None else override).resolve()
    if storage.is_relative_to(root):
        raise ValueError('快照和锁必须存储在工作区之外')
    return storage


def _lock_dir(workspace_dir, lock_root):
    root = Path(workspace_dir).resolve()
    key = hashlib.sha256(os.fsencode(root)).hexdigest()
    return _storage(root, lock_root, 'subagent_locks') / (key + '.locks')


def _try_lock(fd):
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


def paths_overlap(paths_a: list[str] | None, paths_b: list[str] | None) -> bool:
    return not paths_a or not paths_b or any(
        a == b or a.startswith(b + '/') or b.startswith(a + '/') for a in paths_a for b in paths_b)


@contextmanager
def _coordinated(directory):
    # 协调锁文件不删除，避免并发调用锁住不同的索引节点。
    fd = os.open(directory / '.coord.lock', os.O_RDWR | os.O_CREAT | _NOFOLLOW, 0o600)
    try:
        with _PROCESS_FILE_LOCK:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_EX)
            elif msvcrt is not None:
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
            yield
    finally:
        os.close(fd)


def _held_workspace_locks(directory):
    for path in directory.glob('*.lock'):
        if path.name == '.coord.lock':
            continue
        with os.fdopen(os.open(path, os.O_RDONLY | _NOFOLLOW), 'r', encoding='utf-8') as stream:
            if _try_lock(stream.fileno()):
                _release_process_lock(stream.fileno())
                path.unlink()
                continue
            try:
                meta = json.load(stream)
            except (ValueError, RecursionError):
                meta = None
        metadata_valid = isinstance(meta, dict)
        meta = meta if metadata_valid else {}
        paths = meta.get('allowed_paths')
        # 元数据不完整时，只信任内核的持锁状态，按整工作区冲突处理。
        if not isinstance(paths, list) or not all(isinstance(p, str) and p for p in paths):
            paths = []
        ts = meta.get('ts')
        lock = dict(run_id=meta['run_id'] if isinstance(meta.get('run_id'), str) else '',
                    pid=meta['pid'] if type(meta.get('pid')) is int and meta['pid'] > 0 else None,
                    ts=ts if type(ts) is int or isinstance(ts, float) and math.isfinite(ts) else 0,
                    allowed_paths=paths)
        if metadata_valid:
            holder_kind = meta.get('holder_kind')
            workspace_dir = meta.get('workspace_dir')
            subagent_index = meta.get('subagent_index')
            lock.update(thread_id=meta.get('thread_id') if isinstance(meta.get('thread_id'), str) else '',
                        holder_kind=holder_kind if isinstance(holder_kind, str) and holder_kind else 'subagent',
                        title=meta.get('title') if isinstance(meta.get('title'), str) else '',
                        thread_title=meta.get('thread_title') if isinstance(meta.get('thread_title'), str) else '',
                        subagent_index=(subagent_index if type(subagent_index) is int and subagent_index > 0 else None),
                        holder_label=meta.get('holder_label') if isinstance(meta.get('holder_label'), str) else '',
                        workspace_dir=workspace_dir if isinstance(workspace_dir, str) else '')
        # 损坏元数据没有可扩展字段，保留旧形状以兼容既有精确断言。
        yield lock


def is_pid_alive(pid: int | None) -> bool:
    """判断进程存在且未处于僵尸或已退出状态。"""
    if type(pid) is not int or pid <= 0:
        return False
    try:
        status = Path(f'/proc/{pid}/status').read_text(encoding='utf-8', errors='replace')
    except OSError:
        # Windows 没有 /proc，改用系统信号 0 探测进程是否存在。
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        except OSError:
            return False
        return True
    for line in status.splitlines():
        if line.startswith('State:'):
            fields = line.split(':', 1)[1].split()
            return bool(fields) and fields[0] not in ('Z', 'X', 'x')
    return False


def _is_ancestor_pid(ancestor_pid: int | None, child_pid: int | None = None) -> bool:
    pid = os.getpid() if child_pid is None else child_pid
    if type(ancestor_pid) is not int or ancestor_pid <= 0 or ancestor_pid == pid:
        return False
    seen = set()
    # 从子进程向上最多走 32 条父子关系，并确认命中的父进程未退出。
    for _ in range(33):
        if type(pid) is not int or pid <= 0 or pid in seen:
            return False
        seen.add(pid)
        try:
            status = dict(line.split(':', 1) for line in
                          Path(f'/proc/{pid}/status').read_text(encoding='utf-8', errors='replace').splitlines()
                          if ':' in line)
            state = status['State'].split()[0]
            if state in ('Z', 'X', 'x'):
                return False
            if pid == ancestor_pid:
                return True
            pid = int(status['PPid'])
        except (OSError, ValueError, KeyError, IndexError):
            return False
    return False


def _has_conflict(directory, paths, *, ignore_run_ids: set[str] | frozenset[str] | None = None):
    ignored = ignore_run_ids or ()
    return any(other['run_id'] not in ignored and paths_overlap(paths, other['allowed_paths'])
               for other in _held_workspace_locks(directory))


def inspect_workspace_lock_conflicts(workspace_dir: str, lock_root: Path | str | None = None, *,
                                     target_paths: list[str] | str | None = None,
                                     ignore_run_ids: set[str] | frozenset[str] | None = None) -> list[dict]:
    ignored = ignore_run_ids or ()
    targets = normalize_allowed_paths(workspace_dir, target_paths)
    directory = _lock_dir(workspace_dir, lock_root)
    if not directory.exists():
        return []
    conflicts = []
    with _coordinated(directory):
        for lock in _held_workspace_locks(directory):
            other = lock['allowed_paths']
            if lock['run_id'] in ignored or not paths_overlap(targets, other):
                continue
            overlaps = (list(dict.fromkeys(
                a if len(a) >= len(b) else b for a in targets for b in other if paths_overlap([a], [b])
            ))[:4] if targets and other else ['全工作区'])
            conflicts.append(dict(lock, overlap_paths=overlaps))
    return sorted(conflicts, key=lambda lock: lock['ts'])


def _lock_thread_title(lock: dict) -> str:
    return str(lock.get('thread_title') or lock.get('title') or '').strip()


def _lock_subagent_index(lock: dict) -> int | None:
    value = lock.get('subagent_index')
    return value if type(value) is int and value > 0 else None


def format_lock_holder_label(lock: dict) -> str:
    """返回持锁方的可读归属；优先使用锁内已解析好的标签。"""
    saved = str(lock.get('holder_label') or '').strip()
    if saved:
        return saved
    title = _lock_thread_title(lock)
    short_title = title[:24]
    if lock.get('holder_kind') == 'main_turn':
        return f'会话「{short_title}」' if title else (
            lock.get('run_id') or (f"PID {lock['pid']}" if lock.get('pid') else '未知任务'))
    subagent_index = _lock_subagent_index(lock)
    if lock.get('holder_kind') == 'subagent' or subagent_index is not None:
        if title and subagent_index is not None:
            return f'「{short_title}」子代理{subagent_index}'
        if title:
            return f'「{short_title}」子代理'
        if subagent_index is not None:
            return f'子代理{subagent_index}'
    return lock.get('run_id') or (f"PID {lock['pid']}" if lock.get('pid') else '未知任务')


def format_lock_conflict_summary(conflicts: list[dict]) -> tuple[str, str]:
    """将锁冲突列表格式化为持锁任务与重叠路径摘要。"""
    holder_names = []
    for lock in conflicts:
        name = format_lock_holder_label(lock)
        if name not in holder_names:
            holder_names.append(name)
    holders = '、'.join(holder_names[:4]) + (' 等' if len(holder_names) > 4 else '') if holder_names else '未知任务'
    overlap_paths = []
    for lock in conflicts:
        for path in lock.get('overlap_paths') or []:
            if path not in overlap_paths:
                overlap_paths.append(path)
    overlaps = '、'.join(overlap_paths[:4]) if overlap_paths else '待确认'
    return holders, overlaps


def build_lock_wait_payload(conflicts: list[dict]) -> dict:
    """构建排队等锁的结构化归属，重叠路径仅保留在 payload 中。"""
    holders = []
    for lock in conflicts:
        overlap_paths = lock.get('overlap_paths') or []
        holders.append(dict(
            run_id=str(lock.get('run_id') or ''),
            holder_kind=str(lock.get('holder_kind') or 'subagent'),
            thread_id=str(lock.get('thread_id') or ''),
            thread_title=_lock_thread_title(lock),
            subagent_index=_lock_subagent_index(lock),
            label=format_lock_holder_label(lock),
            overlap_paths=[str(path) for path in overlap_paths if str(path)],
        ))
    summary, _ = format_lock_conflict_summary(conflicts)
    return dict(holders=holders, summary=summary)


def is_workspace_write_locked(workspace_dir: str, lock_root: Path | str | None = None, *,
                              target_paths: list[str] | str | None = None,
                              ignore_run_ids: set[str] | frozenset[str] | None = None) -> bool:
    targets = normalize_allowed_paths(workspace_dir, target_paths)
    directory = _lock_dir(workspace_dir, lock_root)
    if not directory.exists():
        return False
    with _coordinated(directory):
        return _has_conflict(directory, targets, ignore_run_ids=ignore_run_ids)


def _record_recent_workspace_lock(directory, run_id, started_ts, ended_ts, paths, workspace_dir=None):
    """在协调锁内原子记录近期写锁，账本异常不得阻塞释放锁。"""
    temporary = ''
    try:
        ledger = directory / '.recent_locks.json'
        try:
            records = json.loads(ledger.read_text(encoding='utf-8'))
            if not isinstance(records, list):
                records = []
        except (OSError, ValueError, RecursionError):
            records = []
        records = [item for item in records if isinstance(item, dict)
                   and type(item.get('ended_ts')) in (int, float)
                   and item['ended_ts'] >= ended_ts - _RECENT_LOCKS_TTL_SECONDS]
        record = dict(run_id=run_id, started_ts=started_ts, ended_ts=ended_ts, allowed_paths=paths)
        if workspace_dir is not None:
            record['workspace_dir'] = str(Path(workspace_dir).resolve())
        records.append(record)
        records = sorted(records, key=lambda item: item['ended_ts'])[-_RECENT_LOCKS_LIMIT:]
        # 临时文件与账本同目录，保证 os.replace 不会跨文件系统。
        fd, temporary = tempfile.mkstemp(prefix='.recent_locks.', suffix='.tmp', dir=directory)
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump(records, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, ledger)
        temporary = ''
    except (OSError, ValueError, TypeError, RecursionError):
        pass
    finally:
        if temporary:
            try:
                os.unlink(temporary)
            except OSError:
                pass


def collect_concurrent_lock_state(workspace_dir: str, lock_root=None, *, run_id="", since_ts=0.0,
                                  until_ts=None, ignore_run_ids=None) -> dict:
    """汇总同期并发写锁路径，并标记是否存在覆盖当前工作区的整目录写锁。"""
    cur_root = Path(workspace_dir).resolve()
    directory = _lock_dir(cur_root, lock_root)
    storage = _storage(cur_root, lock_root, 'subagent_locks')
    ignored = ignore_run_ids or ()
    until = time.time() if until_ts is None else until_ts
    collected = []
    full_workspace_active = False

    def add_path(value):
        if not isinstance(value, str) or not value:
            return
        try:
            rel, = normalize_allowed_paths(str(cur_root), [value])
        except (OSError, RuntimeError, ValueError, TypeError):
            return
        if rel != '.' and rel not in collected:
            collected.append(rel)

    def record_root(record, fallback):
        value = record.get('workspace_dir') if isinstance(record, dict) else None
        if value is None or value == '':
            return fallback
        if not isinstance(value, str):
            return None
        try:
            return Path(value).resolve()
        except (OSError, RuntimeError, ValueError):
            return None

    def add_lock_paths(record, fallback_root):
        other_root = record_root(record, fallback_root)
        if other_root is None:
            return
        raw_paths = record.get('allowed_paths')
        if not isinstance(raw_paths, list) or not all(isinstance(p, str) and p for p in raw_paths):
            return
        try:
            paths = normalize_allowed_paths(str(other_root), raw_paths)
        except (OSError, RuntimeError, ValueError, TypeError):
            return
        if other_root == cur_root:
            # 同工作区整目录锁不代表具体文件，空名单不能过滤真实越界修改。
            for path in paths:
                add_path(path)
            return
        if other_root.is_relative_to(cur_root):
            prefix = other_root.relative_to(cur_root).as_posix()
            if not paths:
                add_path(prefix)
            else:
                for path in paths:
                    add_path(f'{prefix}/{path}')
            return
        if cur_root.is_relative_to(other_root):
            # 父工作区仅透传落在当前子工作区内部的非空路径。
            for path in paths:
                target = other_root / path
                if target.is_relative_to(cur_root) and target != cur_root:
                    add_path(target.relative_to(cur_root).as_posix())

    def is_full_workspace_lock(record, fallback_root):
        """整目录锁（allowed_paths 为空）且覆盖当前工作区时返回 True。"""
        other_root = record_root(record, fallback_root)
        if other_root is None:
            return False
        raw_paths = record.get('allowed_paths')
        if not isinstance(raw_paths, list) or not all(isinstance(p, str) and p for p in raw_paths):
            return False
        try:
            paths = normalize_allowed_paths(str(other_root), raw_paths)
        except (OSError, RuntimeError, ValueError, TypeError):
            return False
        return not paths and (other_root == cur_root or cur_root.is_relative_to(other_root))

    def scan_directory(scan_dir, fallback_root):
        nonlocal full_workspace_active
        try:
            with _coordinated(scan_dir):
                for lock in _held_workspace_locks(scan_dir):
                    if lock['run_id'] != run_id and lock['run_id'] not in ignored:
                        add_lock_paths(lock, fallback_root)
                        if is_full_workspace_lock(lock, fallback_root):
                            full_workspace_active = True
                try:
                    records = json.loads((scan_dir / '.recent_locks.json').read_text(encoding='utf-8'))
                except (OSError, ValueError, RecursionError):
                    records = []
                if isinstance(records, list):
                    for item in records:
                        if (not isinstance(item, dict) or item.get('run_id') == run_id
                                or item.get('run_id') in ignored):
                            continue
                        started, ended = item.get('started_ts'), item.get('ended_ts')
                        if (type(started) not in (int, float) or type(ended) not in (int, float)
                                or not math.isfinite(started) or not math.isfinite(ended)):
                            continue
                        # 时间窗口两端加入落盘抖动容差，避免刚释放锁或刚落盘的边界漏检。
                        if (ended >= since_ts - _CONCURRENT_LOCK_JITTER_SECONDS
                                and started <= until + _CONCURRENT_LOCK_JITTER_SECONDS):
                            add_lock_paths(item, fallback_root)
                            if is_full_workspace_lock(item, fallback_root):
                                full_workspace_active = True
        except (OSError, RuntimeError, ValueError):
            # 目录可能在遍历期间被删除或不可读，跳过它而不影响其他工作区。
            return

    if directory.is_dir():
        scan_directory(directory, cur_root)
    try:
        other_directories = sorted(storage.glob('*.locks'), key=lambda path: path.name)
    except (OSError, RuntimeError, ValueError):
        other_directories = []
    for other_directory in other_directories:
        try:
            if (other_directory == directory or other_directory.is_symlink()
                    or not other_directory.is_dir()):
                continue
        except OSError:
            continue
        scan_directory(other_directory, None)
    return {'paths': collected, 'concurrent_full_workspace_active': full_workspace_active}


def collect_concurrent_locked_paths(workspace_dir: str, lock_root=None, *, run_id="", since_ts=0.0,
                                    until_ts=None, ignore_run_ids=None) -> list[str]:
    """汇总当前及父子嵌套工作区同期存活、近期已释放写锁的路径。"""
    return collect_concurrent_lock_state(
        workspace_dir, lock_root, run_id=run_id, since_ts=since_ts,
        until_ts=until_ts, ignore_run_ids=ignore_run_ids)['paths']


@contextmanager
def acquire_workspace_write_lock(workspace_dir: str, run_id: str = '', lock_root: Path | str | None = None, *,
                                 allowed_paths: list[str] | str | None = None,
                                 ignore_run_ids: set[str] | frozenset[str] | None = None,
                                 thread_id: str = '', holder_kind: str = 'subagent', title: str = '',
                                 thread_title: str = '', subagent_index: int | None = None):
    root = Path(workspace_dir).resolve()
    paths = normalize_allowed_paths(str(root), allowed_paths)
    started_ts = time.time()
    directory = _lock_dir(root, lock_root)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = directory / (uuid.uuid4().hex + '.lock')
    with ExitStack() as stack:
        with _coordinated(directory):
            if _has_conflict(directory, paths, ignore_run_ids=ignore_run_ids):
                raise ValueError(_BUSY)
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | _NOFOLLOW, 0o600)
            stream = stack.enter_context(os.fdopen(fd, 'w'))
            try:
                if not _try_lock(fd):
                    raise ValueError(_BUSY)
                json.dump(dict(run_id=run_id, pid=os.getpid(), ts=time.time(), allowed_paths=paths,
                                workspace_dir=str(root), thread_id=str(thread_id or ''),
                                holder_kind=str(holder_kind or 'subagent'), title=str(title or ''),
                                thread_title=str(thread_title or title or ''),
                                subagent_index=(subagent_index if type(subagent_index) is int and subagent_index > 0 else None)), stream)
                stream.flush()
            except BaseException:
                path.unlink()
                raise
        try:
            yield
        finally:
            with _coordinated(directory):
                _record_recent_workspace_lock(directory, run_id, started_ts, time.time(), paths, str(root))
                path.unlink(missing_ok=True)
                _release_process_lock(fd)


def _git(root, *args):
    result = subprocess.run(['git', '--no-optional-locks', '-C', root, *args], capture_output=True)
    return result.stdout if result.returncode == 0 else b''


def _head(root):
    return _git(root, 'rev-parse', '--verify', 'HEAD').decode().strip()


def _walk(directory, depth=None):
    service_root = Path(directory).resolve() == DATA_DIR.parent.resolve()
    for parent, dirs, files in os.walk(directory):
        level = len(Path(parent).relative_to(directory).parts) + 1
        skip = _RUNTIME_DIRS if service_root and level == 1 else set()
        dirs[:] = sorted(d for d in dirs if d not in skip and not _is_skip_dir(d) and (depth is None or level < depth))
        for name in sorted(files):
            yield Path(parent) / name


def _candidates(root, is_git, rules):
    runtime_dirs = {root / d for d in _RUNTIME_DIRS} if root == DATA_DIR.parent.resolve() else set()

    def runtime_path(path):
        if not runtime_dirs:
            return False
        return any(p.is_relative_to(d) for p in (path, path.resolve()) for d in runtime_dirs)

    def paths():
        if is_git:
            prefix = os.fsdecode(_git(root, 'rev-parse', '--show-prefix').removesuffix(b'\n'))
            excludes = [f':(exclude){d}' for d in _RUNTIME_DIRS] if runtime_dirs else []
            rows = _git(root, 'status', '--porcelain', '--no-renames', '-uall', '-z', '--', '.', *excludes)
            for row in rows.split(b'\0'):
                name = os.fsdecode(row[3:])
                if name and name.startswith(prefix):
                    yield root / name[len(prefix):]
        for rule in rules:
            path = root / rule
            if runtime_path(path):
                continue
            if path.is_dir():
                yield from _walk(path)
            else:
                yield path
        yield from _walk(root, 5)

    found = set()
    for path in paths():
        try:
            rel = _relative(root, path.relative_to(root).as_posix())
            # 目录遍历、白名单规则与 git status 三种来源统一在此过滤噪音路径，
            # 确保 .android-toolchain/gradle-home/.tmp 等缓存不进入快照与变更采集。
            if _is_noise_path(rel):
                continue
            if rel not in found and not runtime_path(path) and path.is_file():
                found.add(rel)
        except (OSError, ValueError):
            continue
        if len(found) > _LIMIT:
            found.remove(rel)
            return found, True
    return found, False


def _fingerprint(path, backup=None):
    with path.open('rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('不是常规文件')
        snap_file = ''
        if backup and info.st_size <= _MIB:
            data = stream.read(_MIB + 1)
            if len(data) <= _MIB:
                backup.write_bytes(data)
                snap_file = str(backup)
                digest = hashlib.sha256(data)
            else:
                stream.seek(0)
                digest = hashlib.file_digest(stream, 'sha256')
        else:
            digest = hashlib.file_digest(stream, 'sha256')
    return dict(sha256=digest.hexdigest(), size=info.st_size, mtime_ns=info.st_mtime_ns,
                is_binary=path.suffix.lower() in _BINARY, pre_snap_file=snap_file)


def _light_scan(root: Path) -> dict:
    """只读模式轻量扫描：仅记录文件大小与 mtime_ns，不落盘任何 .before 备份。"""
    files = {}
    for path in _walk(root):
        try:
            rel = _relative(root, path.relative_to(root).as_posix())
        except (OSError, ValueError):
            continue
        if _is_noise_path(rel) or path.is_symlink():
            continue
        try:
            if not path.is_file():
                continue
            st = path.stat()
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        files[rel] = dict(size=st.st_size, mtime_ns=st.st_mtime_ns)
    return files


def _git_status_z(root: Path) -> str:
    return _git(root, 'status', '--porcelain=v1', '-z').decode('utf-8', 'surrogateescape')


def capture_run_baseline(workspace_dir: str, run_id: str, *, allowed_paths: list[str] | None = None,
                         read_only: bool = False, snap_root: Path | str | None = None) -> dict:
    root = Path(workspace_dir).resolve()
    is_git = _git(root, 'rev-parse', '--is-inside-work-tree').strip() == b'true'
    result = dict(read_only=read_only, is_git=is_git, head=_head(root) if is_git else '', snap_dir='', files={})
    if read_only:
        # 只读基线零拷贝：记录 (size, mtime_ns) 清单，git 仓库额外记录 HEAD 与工作区状态。
        result['files'] = _light_scan(root)
        if is_git:
            result['git_status'] = _git_status_z(root)
        return result
    rules = normalize_allowed_paths(workspace_dir, allowed_paths)
    if not run_id or Path(run_id).name != run_id or run_id in ('.', '..'):
        raise ValueError('无效的执行编号')
    directory = _storage(root, snap_root, 'subagent_snaps') / run_id
    if directory.resolve().is_relative_to(root):
        raise ValueError('快照不能位于工作区中')
    directory.mkdir(mode=0o700, parents=True)
    result['snap_dir'] = str(directory)
    result['captured_at'] = time.time()
    candidates, result['scan_limited'] = _candidates(root, is_git, rules)
    for rel in candidates:
        backup = directory / (hashlib.sha1(os.fsencode(rel)).hexdigest() + '.before')
        # 兼容既有二进制文件回滚能力；文本监测文件不再落盘，避免海量写放大。
        backup = backup if not rules or is_path_allowed(rel, rules) or Path(rel).suffix.lower() in _BINARY else None
        try:
            result['files'][rel] = _fingerprint(root / rel, backup)
        except PermissionError:
            # 背景扫描跳过白名单外无读权限文件；显式写目标无权限时仍正常抛出。
            if rules and is_path_allowed(rel, rules):
                raise
    return result


def _diff(root, rel, before, exists, before_bytes=None):
    # 只改写差异头；截断展示后仍统计后续行并检测密钥。
    output = []
    remaining = 24000
    added = removed = 0
    secret = hunk = False
    with tempfile.TemporaryDirectory() as tmp:
        if before:
            shutil.copyfile(before, Path(tmp) / 'before')
        elif before_bytes is not None:
            (Path(tmp) / 'before').write_bytes(before_bytes)
        if exists:
            shutil.copyfile(root / rel, Path(tmp) / 'after')
        args = ['git', 'diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv',
                '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', '--',
                'before' if before or before_bytes is not None else os.devnull, 'after' if exists else os.devnull]
        with subprocess.Popen(args, cwd=tmp, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
            for raw in proc.stdout:
                line = raw.decode(errors='replace')
                if line.startswith('@@ '):
                    hunk = True
                if not hunk:
                    if line.startswith('diff --git '):
                        line = f'diff --git a/{rel} b/{rel}\n'
                    elif line.startswith('--- '):
                        line = f'--- a/{rel}\n'
                    elif line.startswith('+++ '):
                        line = f'+++ b/{rel}\n'
                    elif line.startswith('Binary files '):
                        line = '[二进制文件变更]\n'
                elif line.startswith('+'):
                    added += 1
                    secret |= not line.startswith('+++') and bool(_SECRET.search(line))
                elif line.startswith('-'):
                    removed += 1
                if remaining:
                    output.append(line[:remaining])
                    remaining -= len(output[-1])
            if proc.wait() not in (0, 1):
                raise ValueError('无法生成本轮差异')
    return ''.join(output), added, removed, secret


_SNAP_TTL_SECONDS = 7 * 86400
_TMP_SNAP_TTL_SECONDS = 2 * 86400
_SNAP_PRUNE_INTERVAL = 3600.0
_LAST_PRUNE_AT: dict[str, float] = {}


def _env_ttl_seconds(name: str, default: float) -> float:
    try:
        return max(0.0, float(os.environ.get(name, default)))
    except (TypeError, ValueError):
        return float(default)


def _snapshot_ttl_seconds(snap_root: Path | str) -> float:
    root = Path(snap_root).resolve()
    tmp_root = Path(tempfile.gettempdir()).resolve()
    if root.is_relative_to(tmp_root):
        return _env_ttl_seconds('HUB_TMP_SUBAGENT_SNAP_TTL_SEC', _TMP_SNAP_TTL_SECONDS)
    return _env_ttl_seconds('HUB_SUBAGENT_SNAP_TTL_SEC', _SNAP_TTL_SECONDS)


def prune_expired_snapshots(snap_root: Path | str, *, max_age_sec: float | None = None,
                            active_run_ids: set[str] | frozenset[str] | None = None,
                            force: bool = False) -> int:
    """清理超过 TTL 的历史子代理快照目录，跳过仍处于活跃集合中的 run_id。"""
    root = Path(snap_root)
    if not root.is_dir():
        return 0
    if max_age_sec is None:
        max_age_sec = _snapshot_ttl_seconds(root)
    key = str(root.resolve())
    now_mono = time.monotonic()
    if not force and now_mono - _LAST_PRUNE_AT.get(key, 0.0) < _SNAP_PRUNE_INTERVAL:
        return 0
    _LAST_PRUNE_AT[key] = now_mono
    cutoff = time.time() - max(0.0, float(max_age_sec))
    protected = set(active_run_ids or ())
    removed = 0
    try:
        entries = list(root.iterdir())
    except OSError:
        return 0
    for entry in entries:
        if entry.name in protected or not entry.is_dir() or entry.is_symlink():
            continue
        try:
            st = entry.stat()
            if st.st_mtime < cutoff:
                shutil.rmtree(entry, ignore_errors=True)
                removed += 1
        except OSError:
            continue
    return removed


def _collect_readonly_changes(root, baseline, result, rules, concurrent_rules, self_touched, *,
                              concurrent_full_workspace_active=False, self_write_tool_called=False):
    """只读模式变更检测：重新轻量扫描并与基线比对，检出任何写入即报告。"""
    old = baseline.get('files') or {}
    current = _light_scan(root)
    # 自身写工具调用或命中自触达路径时绝不可借并发锁豁免。
    self_wrote = bool(self_write_tool_called or self_touched)
    concurrent_present = bool(concurrent_rules or concurrent_full_workspace_active)
    if result['is_git']:
        if _head(root) != baseline.get('head', ''):
            if concurrent_present and not self_wrote:
                # 同期存在并发写任务且自身零写调用时，HEAD 变化降级为信息记录。
                result['concurrent_external_git_head_changed'] = True
            else:
                result['head_changed'] = True
        if 'git_status' in baseline:
            status_changed = _git_status_z(root) != baseline.get('git_status', '')
            if status_changed:
                result['git_status_changed'] = True
    changes = 0
    for rel in sorted(set(old) | set(current)):
        prior = old.get(rel)
        cur = current.get(rel)
        if prior and cur and (prior.get('size') == cur.get('size')
                              and prior.get('mtime_ns') == cur.get('mtime_ns')):
            continue
        if not prior and not cur:
            continue
        try:
            _relative(root, rel)
        except ValueError:
            continue
        if concurrent_rules and is_path_allowed(rel, concurrent_rules) and not self_wrote:
            # 自身存在写工具调用或自触达路径时，任何同期并发锁均不得豁免真实变更。
            result.setdefault('concurrent_external_files', []).append(rel)
            continue
        if _is_runtime_db_noise(rel):
            result['runtime_noise_files'].append(rel)
            continue
        if concurrent_full_workspace_active and not self_wrote:
            # 同期其他任务持有整目录写锁且自身零写工具调用/无自触达路径，归入外部并发文件。
            result.setdefault('concurrent_external_files', []).append(rel)
            continue
        outside = not is_path_allowed(rel, rules)
        changes += 1
        change_type = 'added' if not prior else 'deleted' if not cur else 'modified'
        result['changed_files'].append(rel)
        if len(result['file_changes']) < 30:
            warnings = ['只读模式禁止写入']
            if outside:
                warnings.append('超出允许修改路径')
                result['out_of_scope_files'].append(rel)
            result['file_changes'].append(dict(
                path=rel, change_type=change_type, added_lines=0, removed_lines=0,
                out_of_scope=outside, secret_warning=False, warnings=warnings, diff_text='',
                pre_exists=bool(prior), pre_snap_file='', after_sha256='', reverted=False))
    result['runtime_noise_files'] = sorted(set(result['runtime_noise_files']))
    if (changes or result.get('head_changed') or result.get('git_status_changed')
            or result.get('concurrent_external_git_head_changed')):
        parts = [f'只读模式检测到 {changes} 项越权写入' if changes else '只读模式未检测到文件内容变更']
        if result.get('head_changed'):
            parts.append('Git HEAD 已改变')
        if result.get('concurrent_external_git_head_changed'):
            parts.append('Git HEAD 变化归因于同期并发任务')
        if result.get('git_status_changed'):
            parts.append('Git 工作区状态已改变')
        if result.get('concurrent_external_files'):
            parts.append(f"已排除 {len(result['concurrent_external_files'])} 项同期并发任务文件")
        result['summary'] = '；'.join(parts)
    if result['is_git']:
        result['diff_excerpt'] = ''
    return result


def collect_run_changes(workspace_dir: str, baseline: dict, *, allowed_paths: list[str] | None = None,
                       concurrent_allowed_paths: list[str] | None = None,
                       self_touched_paths: set[str] | None = None,
                       concurrent_full_workspace_active: bool = False,
                       self_write_tool_called: bool = False) -> dict:
    result = dict(is_git=bool(baseline and baseline.get('is_git')), changed_files=[], file_changes=[],
                  out_of_scope_files=[], runtime_noise_files=[], secret_warning_files=[], head_changed=False,
                  summary='', diff_excerpt='')
    if not baseline:
        return result
    root = Path(workspace_dir).resolve()
    rules = normalize_allowed_paths(workspace_dir, allowed_paths)
    concurrent_rules = normalize_allowed_paths(workspace_dir, concurrent_allowed_paths)
    self_touched = list(normalize_allowed_paths(workspace_dir, list(self_touched_paths or ())))
    if baseline.get('read_only'):
        return _collect_readonly_changes(
            root, baseline, result, rules, concurrent_rules, self_touched,
            concurrent_full_workspace_active=bool(concurrent_full_workspace_active),
            self_write_tool_called=bool(self_write_tool_called))
    old = baseline['files']
    result['head_changed'] = _head(root) != baseline['head']
    changes = 0
    kept_snaps: set[str] = set()
    candidates, limited = _candidates(root, result['is_git'], rules)
    if baseline.get('scan_limited'):
        # 未备份不等于原先不存在；不能把溢出扫描范围的旧文件当作可删除的新文件。
        candidates.intersection_update(old)
    for rel in sorted(candidates | old.keys()):
        path = root / rel
        try:
            _relative(root, rel)
        except ValueError:
            continue
        prior = old.get(rel, {})
        exists = path.is_file()
        if prior and exists and rules and not is_path_allowed(rel, rules):
            # 白名单外的无关文件用已采集元信息快速排重，仍对目标文件严格计算摘要。
            try:
                st = path.stat()
                if (st.st_size == prior.get('size') and st.st_mtime_ns == prior.get('mtime_ns')
                        and st.st_mtime_ns > 0):
                    continue
            except OSError:
                pass
        try:
            digest = _fingerprint(path)['sha256'] if exists else ''
        except PermissionError:
            # 背景扫描跳过白名单外无读权限文件；显式写目标无权限时仍正常抛出。
            if rules and is_path_allowed(rel, rules):
                raise
            continue
        if digest == prior.get('sha256', ''):
            continue
        outside = not is_path_allowed(rel, rules)
        if outside:
            touched = bool(self_touched and is_path_allowed(rel, self_touched))
            if concurrent_rules and is_path_allowed(rel, concurrent_rules) and not touched:
                result.setdefault('concurrent_external_files', []).append(rel)
                continue
            if not touched and _is_runtime_db_noise(rel):
                result['runtime_noise_files'].append(rel)
                continue
            result['out_of_scope_files'].append(rel)
        changes += 1
        if changes > 30:
            continue
        snap = prior.get('pre_snap_file', '')
        if snap:
            kept_snaps.add(snap)
        text, added, removed, secret = '', 0, 0, False
        if path.suffix.lower() in _BINARY:
            text = '[二进制文件变更]'
        elif not prior or snap or (outside and result['is_git'] and baseline.get('head')):
            before_bytes = None
            if prior and not snap and result['is_git'] and baseline.get('head'):
                # 越界文件未落盘备份时，按需从基线 HEAD 读取原文用于精准 diff。
                before_bytes = _git(root, 'cat-file', '-p', f"{baseline['head']}:{rel}")
            if not prior or snap or before_bytes:
                text, added, removed, secret = _diff(root, rel, snap, exists, before_bytes)
        warnings = ['超出允许修改路径'] if outside else []
        if secret:
            warnings.append('疑似硬编码密钥或私钥')
            result['secret_warning_files'].append(rel)
        result['changed_files'].append(rel)
        result['file_changes'].append(dict(path=rel, change_type=('deleted' if not exists else 'modified' if prior else 'added'),
                                          added_lines=added, removed_lines=removed, out_of_scope=outside, secret_warning=secret,
                                          warnings=warnings, diff_text=text, pre_exists=bool(prior), pre_snap_file=snap,
                                          after_sha256=digest, reverted=False))
    # 立即清理未发生修改文件的 .before 备份，防止只改少数文件时整目录历史快照无限膨胀。
    snap_dir_raw = baseline.get('snap_dir') or ''
    if snap_dir_raw:
        snap_dir = Path(snap_dir_raw)
        for prior in old.values():
            pre_snap = prior.get('pre_snap_file') or ''
            if pre_snap and pre_snap not in kept_snaps:
                try:
                    Path(pre_snap).unlink(missing_ok=True)
                except OSError:
                    pass
                prior['pre_snap_file'] = ''
        try:
            if changes == 0 and snap_dir.is_dir() and not any(snap_dir.iterdir()):
                snap_dir.rmdir()
        except OSError:
            pass
        # 按存储位置对应的 TTL 节流清理同根目录下的历史过期快照目录，跳过本次 run_id。
        prune_expired_snapshots(snap_dir.parent, active_run_ids={snap_dir.name})
    result['runtime_noise_files'] = sorted(set(result['runtime_noise_files']))
    result['summary'] = f'检测到 {changes} 项净变化，最多展示 30 项'
    if limited or baseline.get('scan_limited'):
        result['summary'] += '；警告：文件扫描达到上限，报告可能不完整'
    if result.get('concurrent_external_files'):
        result['summary'] += f"（已排除 {len(result['concurrent_external_files'])} 项同期并发任务文件）"
    for key, label in [('out_of_scope_files', '超出允许修改路径'), ('secret_warning_files', '疑似硬编码密钥或私钥'), ('head_changed', 'Git HEAD 已改变')]:
        if result[key]:
            result['summary'] += f'；警告：{label}'
    if result['is_git']:
        result['diff_excerpt'] = '\n'.join(c['diff_text'] for c in result['file_changes'])[:3500]
    return result


def inspect_run_change(file_changes: list[dict], file_path: str = '', max_chars: int = 24000) -> str:
    if file_path:
        name = Path(file_path.strip().replace('\\', '/')).as_posix()
        for item in file_changes:
            if item['path'] == name:
                return (f"{name} ({item['change_type']}, +{item['added_lines']} -{item['removed_lines']})\n" + item['diff_text'])[:max_chars]
        return f'未找到文件变更：{name}'
    return '\n'.join(item['diff_text'] for item in file_changes)[:max_chars]


@contextmanager
def _parent_fd(root, rel, create):
    # 固定父目录描述符，避免在检查后跟随被替换的目录链接。
    flags = os.O_DIRECTORY | _NOFOLLOW | os.O_RDONLY
    fd = os.open(root, flags)
    try:
        for part in Path(rel).parts[:-1]:
            if create:
                try:
                    os.mkdir(part, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def revert_single_file(workspace_dir: str, change_item: dict) -> dict:
    root = Path(workspace_dir).resolve()
    rel = change_item.get('path', '')
    try:
        rel = _relative(root, rel, no_links=True)
        if rel == '.':
            raise ValueError('文件路径不能为空')
        if change_item.get('reverted'):
            return dict(ok=True, path=rel, action='noop', already_reverted=True, message='该文件此前已回滚')
        name = Path(rel).name
        deleted = change_item['change_type'] == 'deleted'
        conflict = dict(ok=False, path=rel, error=_CONFLICT)
        snap = Path(change_item.get('pre_snap_file') or '.')
        with _parent_fd(root, rel, deleted) as fd:
            try:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                info = None
            if deleted:
                if info is not None:
                    return conflict
            else:
                if not info or not stat.S_ISREG(info.st_mode):
                    return conflict
                with os.fdopen(os.open(name, os.O_RDONLY | _NOFOLLOW, dir_fd=fd), 'rb') as stream:
                    if hashlib.file_digest(stream, 'sha256').hexdigest() != change_item.get('after_sha256'):
                        return conflict
            if not change_item.get('pre_exists'):
                os.unlink(name, dir_fd=fd)
                return dict(ok=True, path=rel, action='deleted', already_reverted=False, message=f'已移除本轮新建文件 {rel}')
            if not snap.is_file() or snap.is_symlink():
                return dict(ok=False, path=rel, error='执行前快照缺失')
            temp = '.rollback-' + uuid.uuid4().hex
            tmp_fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=fd)
            try:
                with os.fdopen(tmp_fd, 'wb') as dest, snap.open('rb') as src:
                    shutil.copyfileobj(src, dest)
                    if info:
                        os.fchmod(dest.fileno(), info.st_mode & 0o777)
                if deleted:
                    # 不覆盖在复制快照期间重新出现的同名文件。
                    try:
                        os.link(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
                    except FileExistsError:
                        return conflict
                else:
                    current = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    if (current.st_dev, current.st_ino, current.st_ctime_ns) != (info.st_dev, info.st_ino, info.st_ctime_ns):
                        return conflict
                    os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
            finally:
                try:
                    os.unlink(temp, dir_fd=fd)
                except FileNotFoundError:
                    pass
            return dict(ok=True, path=rel, action='restored', already_reverted=False, message=f'已恢复文件 {rel} 至执行前状态')
    except FileNotFoundError:
        return dict(ok=False, path=rel, error=_CONFLICT)
    except (OSError, ValueError) as exc:
        return dict(ok=False, path=rel, error=str(exc))
