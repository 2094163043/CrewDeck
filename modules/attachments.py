"""云端消息附件：限制请求体，保存到本轮独立的工作区目录，并按 TTL 与全局配额回收。"""
import base64
import binascii
import json
import mimetypes
import os
import re
import shutil
import tempfile
import threading
import time
import uuid
from pathlib import Path

from fastapi import HTTPException, Request

LIMIT = 8 * 1024 * 1024
WIRE_LIMIT = 12 * 1024 * 1024
# 未使用附件的保留时间（7 天）与跨工作区总占用上限（512 MiB）。
TTL_SECONDS = 7 * 86400
MAX_TOTAL_BYTES = 512 * 1024 * 1024
META_FILENAME = '.tailai_meta.json'
UPLOAD_FOLDER_RE = re.compile(r'^tailai-files-[A-Za-z0-9_-]+$')
# 按需拉取单文件上限（20 MiB），与全局 512 MiB / 7 天缓存配额配合。
MAX_PC_FETCH_FILE_BYTES = 20 * 1024 * 1024

# 正在排队或执行轮次引用的上传目录采用进程内引用计数保护，避免回收线程误删。
_ACTIVE_UPLOAD_LOCK = threading.Lock()
_ACTIVE_UPLOAD_COUNTS: dict[str, int] = {}


def _active_upload_key(path) -> str:
    """将上传目录规范化为稳定的绝对路径键，仅用于引用计数比较。"""
    try:
        return str(Path(path).expanduser().resolve(strict=False))
    except OSError:
        return os.path.abspath(os.sep.join(str(path).replace('\\', '/').split('/')))


def _normalize_paths(paths) -> list:
    """兼容单个路径、字符串或任意可迭代对象，过滤空值。"""
    if paths is None:
        return []
    if isinstance(paths, (str, os.PathLike)):
        paths = [paths]
    out = []
    try:
        for item in paths:
            if not item:
                continue
            if isinstance(item, (str, os.PathLike)):
                out.append(item)
    except TypeError:
        return []
    return out


def acquire_upload_dirs(paths) -> int:
    """登记活跃上传目录引用；线程安全且可重复调用。"""
    added = 0
    with _ACTIVE_UPLOAD_LOCK:
        for item in _normalize_paths(paths):
            key = _active_upload_key(item)
            _ACTIVE_UPLOAD_COUNTS[key] = _ACTIVE_UPLOAD_COUNTS.get(key, 0) + 1
            added += 1
    return added


def release_upload_dirs(paths) -> int:
    """释放活跃上传目录引用；计数归零后移除该目录保护。"""
    released = 0
    with _ACTIVE_UPLOAD_LOCK:
        for item in _normalize_paths(paths):
            key = _active_upload_key(item)
            count = _ACTIVE_UPLOAD_COUNTS.get(key, 0)
            if count <= 1:
                _ACTIVE_UPLOAD_COUNTS.pop(key, None)
            else:
                _ACTIVE_UPLOAD_COUNTS[key] = count - 1
            released += 1
    return released


def _active_upload_keys_snapshot() -> set[str]:
    with _ACTIVE_UPLOAD_LOCK:
        return {key for key, count in _ACTIVE_UPLOAD_COUNTS.items() if count > 0}


async def read_attachment_request(request: Request) -> dict:
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > WIRE_LIMIT:
            raise HTTPException(413, '附件请求过大')
        raw.extend(chunk)
    try:
        data = json.loads(raw)
    except (ValueError, RecursionError):
        raise HTTPException(400, '附件请求格式错误')
    if not isinstance(data, dict):
        raise HTTPException(400, '附件请求格式错误')
    return data


def upload_root(workspace: Path) -> Path:
    root = workspace.resolve() / '.tailai_uploads'
    if root.is_symlink():
        raise HTTPException(403, '附件目录无效')
    return root


def upload_path(workspace: Path, rel_path: str) -> Path:
    root = upload_root(workspace)
    target = (root / rel_path).resolve()
    if not target.is_relative_to(root) or not target.is_file():
        raise HTTPException(404, '附件不存在')
    return target


def validate_existing_attachments(
    workspace_dir: str,
    attachments: list | None,
    *,
    touch: bool = True,
) -> list[dict]:
    """校验编辑重发引用的旧附件，并返回不修改原对象的规范化副本。"""
    message = '原附件文件已不存在或路径无效，请移除后再重发'
    if attachments is None:
        return []
    if not isinstance(attachments, list):
        raise ValueError(message)

    validated: list[tuple[dict, str]] = []
    try:
        workspace = Path(workspace_dir)
        root = upload_root(workspace).resolve()
        for item in attachments:
            if not isinstance(item, dict):
                raise ValueError(message)
            rel_path = item.get('rel_path')
            if not isinstance(rel_path, str) or not rel_path.strip():
                raise ValueError(message)
            # 复用上传路径的边界与真实文件校验，目录、穿越路径和缺失文件均拒绝。
            target = upload_path(workspace, rel_path)
            normalized_path = target.relative_to(root).as_posix()
            normalized = dict(item)
            normalized['rel_path'] = normalized_path
            validated.append((normalized, normalized_path))
    except (HTTPException, OSError, RuntimeError, TypeError, ValueError):
        raise ValueError(message) from None

    # 全部条目通过后才刷新时间，避免后半段非法导致部分目录被误触达。
    if touch:
        for _, rel_path in validated:
            touch_attachment_path(workspace, rel_path)
    return [item for item, _ in validated]


def referenced_upload_dirs(db_path: str | Path | None = None,
                          workspace_dirs=None, *, relay_only: bool = False) -> set[str]:
    """只读扫描历史消息与等待接力附件，返回仍被引用的上传目录名集合。

    接力仅保护 waiting/blocked 状态；传入工作区时按目标会话工作区过滤，
    避免同名上传目录在其他工作区被误保护。旧库缺表/缺列时安全降级。
    """
    try:
        if db_path is None:
            from .config import DB_PATH
            db_path = DB_PATH
        path = Path(db_path)
        if not path.is_file():
            return set()

        import sqlite3

        # 只读 URI 不创建数据库，也不会为清理操作获取写锁。
        conn = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True, timeout=1.0)
        referenced: set[str] = set()

        def add_attachments(raw):
            """从附件 JSON 中提取合法的上传目录名。"""
            try:
                items = json.loads(raw)
            except (TypeError, ValueError, RecursionError):
                return
            if not isinstance(items, list):
                return
            for item in items:
                if not isinstance(item, dict):
                    continue
                rel_path = item.get('rel_path')
                if not isinstance(rel_path, str) or not rel_path.strip():
                    continue
                folder = rel_path.replace('\\', '/').split('/', 1)[0]
                if UPLOAD_FOLDER_RE.match(folder):
                    referenced.add(folder)

        workspace_keys = None
        if workspace_dirs is not None:
            workspace_keys = set()
            for raw_ws in _normalize_paths(workspace_dirs):
                try:
                    workspace_keys.add(str(Path(raw_ws).expanduser().resolve(strict=False)))
                except (OSError, RuntimeError, TypeError, ValueError):
                    continue
        try:
            if not relay_only:
                rows = conn.execute(
                    "SELECT attachments_json FROM messages "
                    "WHERE attachments_json IS NOT NULL AND attachments_json != '' AND attachments_json != '[]'"
                )
                for (raw,) in rows:
                    add_attachments(raw)
            relay_cols = {row[1] for row in conn.execute('PRAGMA table_info(thread_relays)')}
            if 'attachments_json' in relay_cols:
                try:
                    rows = conn.execute(
                        "SELECT r.attachments_json, t.workspace_dir FROM thread_relays r "
                        "LEFT JOIN threads t ON t.id = r.target_thread_id "
                        "WHERE r.status IN ('waiting', 'blocked')"
                    )
                    for raw, workspace_dir in rows:
                        if workspace_keys is not None:
                            try:
                                key = str(Path(workspace_dir or '').expanduser().resolve(strict=False))
                            except (OSError, RuntimeError, TypeError, ValueError):
                                continue
                            if key not in workspace_keys:
                                continue
                        add_attachments(raw)
                except sqlite3.Error:
                    # 极旧测试库可能没有 threads 表；保留已扫描的历史消息引用。
                    pass
            return referenced
        finally:
            conn.close()
    except Exception:
        # 数据库缺失、旧版无表或记录损坏均不应阻断附件清理。
        return set()


def image_paths(workspace, attachments):
    for item in attachments or []:
        if item.get('is_image'):
            path = upload_path(Path(workspace), item['rel_path'])
            if path.stat().st_size <= LIMIT:
                yield path, item['mime']


def _read_meta_full(folder: Path) -> dict | None:
    """读取原始元数据字典，保留 source / source_rel_path 等扩展字段。"""
    try:
        raw = (folder / META_FILENAME).read_text(encoding='utf-8')
        data = json.loads(raw)
    except (OSError, ValueError, TypeError):
        return None
    return data if isinstance(data, dict) else None


def _read_meta(folder: Path) -> dict | None:
    """读取目录元数据；缺失或损坏时返回 None 以便回退到文件 mtime。"""
    data = _read_meta_full(folder)
    if data is None:
        return None
    raw_created = data.get('created_at')
    raw_used = data.get('last_used_at')
    if raw_created is None and raw_used is None:
        return None
    try:
        created = float(raw_created if raw_created is not None else raw_used)
        used = float(raw_used if raw_used is not None else raw_created)
    except (TypeError, ValueError):
        return None
    if created != created or used != used:  # 过滤 NaN
        return None
    return {'created_at': created, 'last_used_at': used}


def _write_meta(folder: Path, created_at: float, last_used_at: float,
                extra: dict | None = None) -> None:
    """原子写入目录元数据，避免并发回收读到半截 JSON。"""
    payload = dict(extra or {})
    payload.update({'created_at': float(created_at), 'last_used_at': float(last_used_at)})
    tmp_name = f'.tailai_meta.{os.getpid()}.{threading.get_ident()}.tmp'
    tmp_path = folder / tmp_name
    try:
        tmp_path.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
        os.replace(tmp_path, folder / META_FILENAME)
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass


def _fallback_mtime(folder: Path) -> float:
    """旧目录无元数据时，回退取目录及内部普通文件的最大 mtime。"""
    latest = 0.0
    try:
        latest = float(folder.lstat().st_mtime)
    except OSError:
        latest = 0.0
    try:
        for dirpath, dirnames, filenames in os.walk(folder, followlinks=False):
            base = Path(dirpath)
            # 不跟随软链接目录，避免统计或清理越界。
            dirnames[:] = [d for d in dirnames if not (base / d).is_symlink()]
            for name in filenames:
                file_path = base / name
                try:
                    st = file_path.lstat()
                except OSError:
                    continue
                if file_path.is_symlink():
                    continue
                if st.st_mtime > latest:
                    latest = float(st.st_mtime)
    except OSError:
        pass
    return latest


def _folder_size(folder: Path) -> int:
    """统计目录内普通文件字节数，不计软链接与元数据文件自身。"""
    total = 0
    try:
        for dirpath, dirnames, filenames in os.walk(folder, followlinks=False):
            base = Path(dirpath)
            dirnames[:] = [d for d in dirnames if not (base / d).is_symlink()]
            for name in filenames:
                if name == META_FILENAME:
                    continue
                file_path = base / name
                try:
                    if file_path.is_symlink():
                        continue
                    st = file_path.lstat()
                except OSError:
                    continue
                if os.path.isfile(file_path):
                    total += int(st.st_size)
    except OSError:
        pass
    return total


def _safe_rmtree_folder(folder: Path, root: Path) -> int:
    """仅在确认是根目录下匹配命名规则的真实目录时整目录删除。"""
    try:
        if root.is_symlink() or folder.is_symlink():
            return 0
        if folder.parent != root:
            return 0
        if not UPLOAD_FOLDER_RE.match(folder.name):
            return 0
        if not folder.is_dir():
            return 0
        size = _folder_size(folder)
        shutil.rmtree(folder)
        return size
    except OSError:
        return 0


def cleanup_uploads(
    workspace_dirs,
    ttl_seconds: float = TTL_SECONDS,
    max_total_bytes: int = MAX_TOTAL_BYTES,
    now: float | None = None,
    protected_dirs: set[str] | None = None,
    db_path: str | Path | None = None,
) -> dict:
    """回收 .tailai_uploads 下过期或超配额的 tailai-files-* 目录。

    仅处理直接子级的真实目录，跳过软链接根目录与软链接子目录；
    正在运行/排队轮次引用的目录会被跳过，绝不删除。
    未显式传入保护集合时，自动只读扫描历史消息与等待接力附件，避免 TTL 误删旧附件。
    """
    current = time.time() if now is None else float(now)
    workspace_paths = _normalize_paths(workspace_dirs)
    active = _active_upload_keys_snapshot()
    protected = (referenced_upload_dirs(db_path, workspace_paths) if protected_dirs is None
                 else set(protected_dirs))
    # 接力附件是尚未消费的输入，即使全局配额超限也绝不能被历史附件兜底淘汰。
    protected_relays = referenced_upload_dirs(db_path, workspace_paths, relay_only=True)
    entries: list[dict] = []
    removed_expired = 0
    removed_quota = 0
    removed_bytes = 0

    for raw_ws in workspace_paths:
        try:
            ws_path = Path(raw_ws).expanduser()
            if not ws_path.is_dir():
                continue
            # .tailai_uploads 根目录若为软链接则整工作区跳过，防止越界清理。
            raw_root = ws_path.resolve() / '.tailai_uploads'
            if raw_root.is_symlink():
                continue
            root = raw_root
            if not root.is_dir():
                continue
            for child in list(root.iterdir()):
                try:
                    if child.is_symlink() or not child.is_dir():
                        continue
                    if not UPLOAD_FOLDER_RE.match(child.name):
                        continue
                    if child.resolve().parent != root.resolve():
                        continue
                except OSError:
                    continue
                meta = _read_meta(child)
                if meta is None:
                    fallback = _fallback_mtime(child)
                    created_at = fallback
                    last_used_at = fallback
                else:
                    created_at = meta['created_at']
                    last_used_at = meta['last_used_at']
                key = _active_upload_key(child)
                entries.append({
                    'folder': child,
                    'root': root,
                    'created_at': created_at,
                    'last_used_at': last_used_at,
                    'size': _folder_size(child),
                    'active': key in active,
                    'protected': child.name in protected,
                    'protected_relay': child.name in protected_relays,
                })
        except OSError:
            continue

    # 第一阶段：先回收超过 7 天未使用的未占用、未被历史消息引用的目录。
    remaining: list[dict] = []
    for entry in entries:
        if (not entry['active'] and not entry['protected']
                and current - entry['last_used_at'] > ttl_seconds):
            freed = _safe_rmtree_folder(entry['folder'], entry['root'])
            if freed or not entry['folder'].exists():
                removed_expired += 1
                removed_bytes += freed
                continue
        remaining.append(entry)

    # 第二阶段：优先清理未被消息引用的目录，全部清理后仍超额才回退到原 LRU 策略。
    total_bytes = sum(item['size'] for item in remaining)
    if total_bytes > max_total_bytes:
        ordered = sorted(
            remaining,
            key=lambda item: (item['last_used_at'], item['created_at'], str(item['folder'])),
        )
        for entry in ordered:
            if total_bytes <= max_total_bytes:
                break
            if entry['active'] or entry['protected']:
                continue
            freed = _safe_rmtree_folder(entry['folder'], entry['root'])
            if not freed and entry['folder'].exists():
                continue
            total_bytes = max(0, total_bytes - entry['size'])
            removed_quota += 1
            removed_bytes += entry['size']
            entry['deleted'] = True

        # 活跃引用与等待接力仍不可删除；历史消息附件仅在无其他目录可回收时参与兜底淘汰。
        if total_bytes > max_total_bytes:
            for entry in ordered:
                if total_bytes <= max_total_bytes:
                    break
                if entry['active'] or entry.get('deleted') or entry['protected_relay']:
                    continue
                freed = _safe_rmtree_folder(entry['folder'], entry['root'])
                if not freed and entry['folder'].exists():
                    continue
                total_bytes = max(0, total_bytes - entry['size'])
                removed_quota += 1
                removed_bytes += entry['size']
                entry['deleted'] = True

    remaining_total = sum(
        int(item['size']) for item in remaining if not item.get('deleted')
    )
    return {
        'removed': removed_expired + removed_quota,
        'removed_expired': removed_expired,
        'removed_quota': removed_quota,
        'removed_bytes': removed_bytes,
        'total_bytes': remaining_total,
    }


def _load_custom_workspaces_from_db(db=None) -> list:
    """从传入数据库或当前运行库只读加载 custom_workspaces 配置。"""
    if db is not None and callable(getattr(db, 'get_setting', None)):
        try:
            value = db.get_setting('custom_workspaces')
            return value if isinstance(value, list) else []
        except Exception:
            return []
    try:
        from .config import DB_PATH
    except Exception:
        return []
    try:
        import sqlite3

        path = Path(DB_PATH)
        if not path.is_file():
            return []
        conn = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True, timeout=1.0)
        try:
            row = conn.execute(
                "SELECT value_json FROM settings WHERE key = 'custom_workspaces'"
            ).fetchone()
        finally:
            conn.close()
        if not row or not row[0]:
            return []
        value = json.loads(row[0])
        return value if isinstance(value, list) else []
    except Exception:
        return []


def all_configured_workspace_paths(
    extra_workspace: Path | None = None,
    db=None,
) -> list[Path]:
    """汇总全部已配置云端工作区（含数据库自定义工作区）与当前线程工作区并去重。"""
    from .config import DEFAULT_WORKSPACES, merge_workspaces

    custom = _load_custom_workspaces_from_db(db)
    candidates: list = []
    try:
        items = merge_workspaces(custom if isinstance(custom, list) else None)
    except Exception:
        try:
            items = merge_workspaces(None)
        except Exception:
            items = [dict(item) for item in DEFAULT_WORKSPACES]
        if isinstance(custom, list):
            items = [*items, *custom]
    for item in items:
        if isinstance(item, dict) and item.get('path'):
            candidates.append(item['path'])
    for item in custom if isinstance(custom, list) else []:
        if isinstance(item, dict) and item.get('path'):
            candidates.append(item['path'])
    for item in DEFAULT_WORKSPACES:
        if isinstance(item, dict) and item.get('path'):
            candidates.append(item['path'])
    if extra_workspace is not None:
        candidates.append(extra_workspace)
    out: list[Path] = []
    seen: set[str] = set()
    for raw in candidates:
        try:
            path = Path(raw).expanduser()
            key = str(path.resolve(strict=False))
        except (OSError, RuntimeError, TypeError, ValueError):
            continue
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(path)
    return out


def _safe_fetch_filename(rel_path: str) -> str:
    """从原相对路径提取纯文件名并做跨平台安全字符清洗。"""
    base = str(rel_path or '').replace('\\', '/').split('/')[-1]
    name = re.sub(r'[^\w. -]', '_', base).strip(' .')
    return (name or 'file')[:120]


class PCFetchWriter:
    """按需拉取单文件的零残片分块落盘上下文。"""

    def __init__(self, workspace: Path, source_rel_path: str, *,
                 max_bytes: int = MAX_PC_FETCH_FILE_BYTES, db=None):
        self.workspace = Path(workspace)
        self.source_rel_path = str(source_rel_path or '')
        self.max_bytes = int(max_bytes)
        self.db = db
        self.folder: Path | None = None
        self.root: Path | None = None
        self.size = 0
        self._fp = None
        self._tmp_path: Path | None = None
        self.result: dict | None = None

    def __enter__(self) -> 'PCFetchWriter':
        folder: Path | None = None
        try:
            self.workspace.mkdir(parents=True, exist_ok=True)
            root = upload_root(self.workspace)
            root.mkdir(exist_ok=True)
            # 使用显式十六进制目录名，稳定匹配 tailai-files-<hex> 清理规则。
            folder = root / f'tailai-files-{uuid.uuid4().hex[:20]}'
            folder.mkdir(mode=0o700)
            self.folder = folder
            self.root = root
            acquire_upload_dirs([folder])
            self._tmp_path = folder / f'.tailai-part-{os.getpid()}-{threading.get_ident()}'
            self._fp = open(self._tmp_path, 'wb')
            return self
        except BaseException:
            # __enter__ 尚未完成时 Python 不会调用 __exit__，必须在此立即回收资源。
            if self._fp is not None:
                try:
                    self._fp.close()
                except Exception:
                    pass
                self._fp = None
            if folder is not None:
                try:
                    shutil.rmtree(folder, ignore_errors=True)
                except Exception:
                    pass
                try:
                    release_upload_dirs([folder])
                except Exception:
                    pass
            self.folder = None
            self.root = None
            self._tmp_path = None
            raise

    def write_chunk(self, data: bytes) -> None:
        """追加写入分块并严格校验累计大小不超过 20 MiB。"""
        if self._fp is None or self.folder is None:
            raise RuntimeError('分块落盘上下文尚未打开')
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise ValueError('文件分块格式无效')
        chunk = bytes(data)
        if self.size + len(chunk) > self.max_bytes:
            raise ValueError('单文件超过 20 MiB 上限')
        self._fp.write(chunk)
        self.size += len(chunk)

    def _finalize(self) -> dict:
        if self.folder is None or self._tmp_path is None:
            raise RuntimeError('分块落盘目录尚未就绪')
        if self._fp is not None:
            self._fp.flush()
            self._fp.close()
            self._fp = None
        safe_name = _safe_fetch_filename(self.source_rel_path)
        final_name = f'1-{safe_name}'
        final_path = self.folder / final_name
        os.replace(self._tmp_path, final_path)
        now = time.time()
        _write_meta(self.folder, now, now, extra={
            'source': 'pc_fetch',
            'source_rel_path': self.source_rel_path,
        })
        st = final_path.stat()
        return {
            'name': safe_name,
            'rel_path': f'{self.folder.name}/{final_name}',
            'folder': self.folder,
            'size': int(self.size),
            'mtime': float(st.st_mtime),
            'fetched_at': now,
        }

    def __exit__(self, exc_type, exc, tb) -> bool:
        success = False
        folder = self.folder
        try:
            if exc_type is None:
                self.result = self._finalize()
                success = True
        finally:
            if self._fp is not None:
                try:
                    self._fp.close()
                except OSError:
                    pass
                self._fp = None
            if folder is not None and not success:
                try:
                    shutil.rmtree(folder, ignore_errors=True)
                except Exception:
                    pass
            if folder is not None:
                release_upload_dirs([folder])
            if success:
                try:
                    try:
                        paths = all_configured_workspace_paths(self.workspace, db=self.db)
                    except TypeError:
                        paths = all_configured_workspace_paths(self.workspace)
                    cleanup_uploads(paths, ttl_seconds=TTL_SECONDS, max_total_bytes=MAX_TOTAL_BYTES)
                except Exception:
                    pass
        return False


def open_pc_fetch_writer(workspace: Path, source_rel_path: str, *,
                         max_bytes: int = MAX_PC_FETCH_FILE_BYTES,
                         db=None) -> PCFetchWriter:
    """创建按需拉取分块落盘上下文管理器。"""
    return PCFetchWriter(workspace, source_rel_path, max_bytes=max_bytes, db=db)


def save_attachments(workspace: Path, items: list, *, protect: bool = False) -> tuple[Path, list[dict]]:
    """保存附件；protect=True 时在内部清理前登记引用，由调用方提交后释放。"""
    if not isinstance(items, list) or not 1 <= len(items) <= 8:
        raise HTTPException(400, '每条消息支持 1 至 8 个附件')
    files = []
    total = 0
    for i, item in enumerate(items, 1):
        if not isinstance(item, dict) or not isinstance(item.get('data'), str):
            raise HTTPException(400, '附件格式错误')
        name = re.sub(r'[^\w. -]', '_', str(item.get('name') or '附件').replace('\\', '/').split('/')[-1]).strip(' .') or '附件'
        try:
            content = base64.b64decode(item['data'], validate=True)
        except (ValueError, binascii.Error):
            raise HTTPException(400, '附件编码无效')
        total += len(content)
        if total > LIMIT:
            raise HTTPException(413, '每条消息的附件合计不能超过 8 MiB')
        files.append((f'{i}-{name[-60:]}', content))
    workspace.mkdir(parents=True, exist_ok=True)
    root = upload_root(workspace)
    root.mkdir(exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix='tailai-files-', dir=root))
    metadata = []
    try:
        for name, content in files:
            (folder / name).write_bytes(content)
            mime = mimetypes.guess_type(name)[0] or 'application/octet-stream'
            metadata.append(dict(name=name.split('-', 1)[1], rel_path=f'{folder.name}/{name}', mime=mime,
                                 size=len(content), is_image=mime in ('image/png','image/jpeg','image/webp','image/gif')))
        now = time.time()
        _write_meta(folder, now, now)
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    # protect 模式必须先于内部清理登记活跃引用，避免新目录尚未写库时被配额淘汰。
    if protect:
        acquire_upload_dirs([folder])
    # 保存成功后轻量触发一次清理，确保新增附件不会长期突破全局配额。
    try:
        cleanup_uploads(all_configured_workspace_paths(workspace),
                        ttl_seconds=TTL_SECONDS, max_total_bytes=MAX_TOTAL_BYTES)
    except Exception:
        pass
    return folder, metadata


def touch_attachment_path(workspace, rel_path: str | None = None, *, now: float | None = None) -> bool:
    """刷新附件目录最近使用时间，兼容预览/下载路由传入工作区与相对路径。"""
    if rel_path is None:
        # 兼容只传附件文件绝对路径的调用形式。
        target = Path(workspace).expanduser()
        if not target.exists() and not target.is_symlink():
            return False
        rel_parts = target.parts
        folder = None
        for part in rel_parts:
            if UPLOAD_FOLDER_RE.match(part):
                folder = None
                # 找到 tailai-files-* 对应真实目录。
                candidate = target
                while candidate.parent != candidate:
                    if candidate.name == part:
                        folder = candidate
                        break
                    candidate = candidate.parent
                break
        if folder is None:
            return False
        root = folder.parent
    else:
        try:
            root = upload_root(Path(workspace))
            root_real = root.resolve()
            target = (root / rel_path).resolve()
            if not target.is_relative_to(root_real):
                return False
        except HTTPException:
            return False
        try:
            parts = target.relative_to(root_real).parts
        except ValueError:
            return False
        if not parts:
            return False
        folder = root_real / parts[0]
    try:
        if root.is_symlink() or folder.is_symlink() or not folder.is_dir():
            return False
        if folder.parent != root and folder.parent.resolve() != root.resolve():
            return False
        if not UPLOAD_FOLDER_RE.match(folder.name):
            return False
        current = time.time() if now is None else float(now)
        meta = _read_meta(folder)
        created_at = meta['created_at'] if meta else _fallback_mtime(folder)
        raw_meta = _read_meta_full(folder) or {}
        extras = {key: value for key, value in raw_meta.items()
                  if key not in ('created_at', 'last_used_at')}
        _write_meta(folder, created_at, current, extra=extras)
        return True
    except OSError:
        return False
