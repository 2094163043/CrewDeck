"""工作区授权、规则管理与版本审查。"""

import asyncio
import difflib
import ntpath
import os
import posixpath
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from .config import APP_ROOT, DATA_DIR, HOME_DIR, WORKSPACES_ROOT, ensure_workspace

# 系统与凭据敏感根路径始终禁止浏览或选为工作区。
_SYSTEM_SENSITIVE_ROOTS = tuple(Path(path) for path in (
    '/etc', '/proc', '/sys', '/dev', '/boot', '/root', '/run', '/var/run', '/lost+found',
))
# 任意层级命中这些目录名时强制屏蔽，不因显示隐藏项而放行。
_FORCED_SENSITIVE_NAMES = frozenset({
    '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.codex', '.gemini', '.claude',
    '.engine-accounts', '.tailai_uploads', '.codebuddy', '.workbuddy', '.kimi-code', '.kimi',
})
# 默认隐藏的构建缓存噪声；显示隐藏项时除 .git 外仍可浏览。
_HIDDEN_NOISE_NAMES = frozenset({
    '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'node_modules',
    '.git', '.venv', 'venv', '.tox',
})

GLOBAL_AGENTS_PATH = HOME_DIR / '.agents/AGENTS.md'
RULES_BACKUP_DIR = APP_ROOT / 'backups/rules-history'
RULE_LOCK_MARKER = '.tailai-rule-lock'
_LOCK = threading.RLock()
_ALIASES = ('.gemini/GEMINI.md', '.codex/AGENTS.md', '.claude/CLAUDE.md',
            '.codebuddy/CODEBUDDY.md', '.workbuddy/AGENTS.md', '.kimi-code/AGENTS.md', '.kimi/AGENTS.md')
_IGNORES = ('.git', 'node_modules', '__pycache__', '.tailai_uploads', '.pytest_cache')
_DENIED = '不允许访问未授权的工作区路径'


def _sensitive(path):
    """判断解析后的路径是否位于系统、凭据或应用敏感区域内。"""
    resolved = Path(path).resolve()
    roots = (*_SYSTEM_SENSITIVE_ROOTS, HOME_DIR.resolve(), DATA_DIR.resolve())
    return (resolved == Path('/') or any(resolved.is_relative_to(root) for root in roots) or
            bool(_FORCED_SENSITIVE_NAMES.intersection(resolved.parts)))


def authorize_workspace(
    raw_path: str | None,
    allowed_workspaces: list[dict[str, Any]] | None = None,
) -> str | None:
    """授权会话工作区，返回规范化绝对路径；未提供时保留数据库默认值。

    安全拒绝先于允许目录判断，注册表不能为系统、应用数据或凭据目录提权。
    兼容默认工作区子目录、已注册项目目录及 pytest/系统临时目录。
    """
    if raw_path is None:
        return None
    if not isinstance(raw_path, str):
        raise ValueError('工作区路径必须是字符串')
    raw = raw_path.strip()
    if not raw:
        return None
    if '\x00' in raw:
        raise ValueError('工作区路径含有无效字符')
    try:
        resolved = Path(raw).expanduser().resolve()
    except (OSError, RuntimeError) as exc:
        raise ValueError('工作区路径无法解析') from exc
    # 拒绝条件不可被注册表覆盖，且 resolve 已消除软链/.. 绕过。
    if _sensitive(resolved):
        raise ValueError('不允许将系统、应用数据或敏感凭据目录设为工作目录')
    if resolved.exists() and not resolved.is_dir():
        raise ValueError('工作区路径是文件而非文件夹')
    root = WORKSPACES_ROOT.resolve()
    allowed = resolved != root and resolved.is_relative_to(root)
    if not allowed:
        for item in allowed_workspaces or ():
            if not isinstance(item, dict):
                continue
            item_raw = str(item.get('path') or '').strip()
            if not item_raw:
                continue
            try:
                item_path = Path(item_raw).expanduser().resolve()
            except (OSError, RuntimeError):
                continue
            if resolved == item_path or resolved.is_relative_to(item_path):
                allowed = True
                break
    if not allowed:
        # 既有测试与临时项目广泛使用 /tmp/ws-*、pytest tmp_path；仅放行临时根。
        for temp_root in {Path(tempfile.gettempdir()).resolve(), Path('/tmp'), Path('/var/tmp')}:
            if resolved != temp_root and resolved.is_relative_to(temp_root):
                allowed = True
                break
    if not allowed:
        raise ValueError(_DENIED)
    return str(resolved)


def authorize_remote_workspace(raw_path: str | None) -> str:
    """授权 PC 真机 RPC 工作区：按远端绝对路径与敏感目录名做词法校验。

    远端文件系统不可由 Hub 解析，故不调用本机 Path.resolve；Windows 盘符、
    UNC 与 POSIX 绝对路径均兼容，空值表示沿用远端默认工作区。
    """
    if raw_path is None:
        return ''
    if not isinstance(raw_path, str):
        raise ValueError('远端工作区路径必须是字符串')
    raw = raw_path.strip()
    if not raw:
        return ''
    if '\x00' in raw:
        raise ValueError('远端工作区路径含有无效字符')
    normalized = raw.replace('\\', '/')
    windows = PureWindowsPath(raw)
    posix = PurePosixPath(normalized)
    is_windows_abs = bool(windows.drive and windows.root)
    is_unc = normalized.startswith('//')
    if not (is_windows_abs or is_unc or posix.is_absolute()):
        raise ValueError('远端工作区路径必须是绝对路径')
    # 先折叠 . / .. 词法段，避免用父目录跳转绕过敏感根；不访问远端文件系统。
    comparison = (ntpath.normpath(raw) if is_windows_abs or is_unc
                  else posixpath.normpath(normalized)).replace('\\', '/')
    comparable = PurePosixPath(comparison)
    # POSIX 允许冗余根斜杠；PurePosixPath 会保留双斜杠锚点，因此敏感根匹配
    # 同时检查原路径与折叠为单根斜杠后的 POSIX 词法路径。普通 UNC 仍按
    # 原 UNC 形式放行，只是不能借 // 外观绕过 Hub 的 POSIX 敏感根。
    posix_comparable = (
        PurePosixPath(posixpath.normpath('/' + normalized.lstrip('/')))
        if normalized.startswith('/') else comparable
    )
    # Hub 数据/账户目录即使出现在远端 RPC 参数中也必须显式拒绝，不能因
    # 远端文件系统无法解析而漏检；按规范化 POSIX 词法路径做边界匹配。
    for sensitive_root in (DATA_DIR, HOME_DIR):
        root = PurePosixPath(str(sensitive_root).replace('\\', '/'))
        if any(candidate == root or candidate.is_relative_to(root)
               for candidate in (comparable, posix_comparable)):
            raise ValueError('不允许将应用数据或账户目录设为远端工作区')
    parts = [part for part in re.split(r'[/\\]+', comparison) if part]
    if is_windows_abs and not is_unc:
        parts = parts[1:]  # 盘符本身不是目录段。
    if not parts:
        raise ValueError('不允许将文件系统根目录设为远端工作区')
    lowered = {part.casefold() for part in parts}
    if lowered.intersection(_FORCED_SENSITIVE_NAMES):
        raise ValueError('不允许将系统或敏感凭据目录设为远端工作区')
    first = parts[0].casefold()
    if first in {'etc', 'proc', 'sys', 'dev', 'boot', 'root', 'run', 'lost+found'}:
        raise ValueError('不允许将系统敏感目录设为远端工作区')
    return raw


def validate_workspace_target(path: Path) -> Path:
    """校验可创建工作区的目标，返回解析后的绝对路径。"""
    resolved = Path(path).resolve()
    if resolved == Path('/'):
        raise ValueError('不能将系统根目录 / 直接设为工作目录，请选择具体子文件夹')
    if resolved == WORKSPACES_ROOT.resolve():
        raise ValueError('请选择或新建 workspaces 下的具体子文件夹')
    if _sensitive(resolved):
        raise ValueError('不允许将系统或敏感凭据目录设为工作目录')
    if resolved.exists() and not resolved.is_dir():
        raise ValueError('目标路径是文件而非文件夹')
    return resolved


def _browse_target_allowed(target: Path) -> bool:
    """根目录与工作区容器可浏览，但不可直接选为工作区。"""
    return target in (Path('/'), WORKSPACES_ROOT.resolve()) or not _sensitive(target)


def browse_host_directories(
    raw_path: str | None = None,
    allowed_workspaces: list[dict[str, Any]] | None = None,
    show_hidden: bool = False,
    limit: int = 300,
) -> dict[str, Any]:
    """从宿主机根目录逐级浏览允许访问的文件夹。"""
    raw = (raw_path or '').strip()
    if not raw:
        apps = Path('/data/apps').resolve()
        target = apps if apps.exists() and apps.is_dir() else WORKSPACES_ROOT.resolve()
    else:
        if not raw.startswith('/'):
            raise ValueError('浏览路径必须是以 / 开头的绝对路径')
        target = Path(raw).resolve()
    if not _browse_target_allowed(target):
        raise ValueError('不允许浏览系统或敏感目录')
    if not target.exists():
        raise ValueError('目录不存在')
    if not target.is_dir():
        raise ValueError('目标路径不是文件夹')

    try:
        with os.scandir(target) as iterator:
            entries = list(iterator)
    except PermissionError as exc:
        raise ValueError('无权限访问该目录') from exc

    registered_set = set()
    for item in allowed_workspaces or ():
        if not isinstance(item, dict):
            continue
        item_path = str(item.get('path') or '').strip()
        if item_path:
            try:
                registered_set.add(Path(item_path).resolve())
            except OSError:
                continue

    directories = []
    for entry in entries:
        name = entry.name
        if name in _FORCED_SENSITIVE_NAMES:
            continue
        if not show_hidden and (name.startswith('.') or name in _HIDDEN_NOISE_NAMES):
            continue
        if show_hidden and name == '.git':
            continue
        try:
            resolved_child = Path(entry.path).resolve()
            if not resolved_child.is_dir() or _sensitive(resolved_child):
                continue
            if not os.access(resolved_child, os.R_OK | os.X_OK):
                continue
            child_selectable = True
            try:
                validate_workspace_target(resolved_child)
            except ValueError:
                child_selectable = False
        except OSError:
            # 断链、竞态删除或解析失败的目录不进入结果。
            continue
        directories.append({
            'name': name,
            'path': str(resolved_child),
            'is_git': (resolved_child / '.git').exists(),
            'registered': resolved_child in registered_set,
            'selectable': child_selectable,
        })

    directories.sort(key=lambda item: item['name'].lower())
    safe_limit = max(1, min(limit, 500))
    truncated = len(directories) > safe_limit
    directories = directories[:safe_limit]

    selectable = True
    select_hint = ''
    try:
        validate_workspace_target(target)
    except ValueError:
        selectable = False
        select_hint = '请选择或新建具体子文件夹'

    breadcrumbs = []
    current = Path('/')
    breadcrumbs.append({'label': '/', 'path': '/'})
    for part in target.parts[1:]:
        current = current / part
        breadcrumbs.append({'label': current.name, 'path': str(current)})

    roots = []
    seen_roots = set()
    for label, raw_root in (
        ('工作区空间', str(WORKSPACES_ROOT.resolve())),
        ('/data/apps', '/data/apps'),
        ('/data', '/data'),
        ('/opt', '/opt'),
        ('/home', '/home'),
        ('根目录 /', '/'),
    ):
        try:
            root = Path(raw_root).resolve()
            if root in seen_roots or not root.exists() or not root.is_dir():
                continue
            if not _browse_target_allowed(root) or not os.access(root, os.R_OK | os.X_OK):
                continue
        except OSError:
            continue
        seen_roots.add(root)
        roots.append({'label': label, 'path': str(root)})

    return {
        'current_path': str(target),
        'parent_path': None if target == Path('/') else str(target.parent),
        'selectable': selectable,
        'select_hint': select_hint,
        'breadcrumbs': breadcrumbs,
        'roots': roots,
        'directories': directories,
        'truncated': truncated,
    }


def create_browsed_directory(parent_raw: str, folder_name: str) -> dict[str, Any]:
    """在已允许浏览的父目录下创建子文件夹。"""
    raw = str(parent_raw or '').strip()
    if not raw.startswith('/'):
        raise ValueError('浏览路径必须是以 / 开头的绝对路径')
    parent = Path(raw).resolve()
    if not _browse_target_allowed(parent):
        raise ValueError('不允许浏览系统或敏感目录')
    if not parent.exists():
        raise ValueError('目录不存在')
    if not parent.is_dir():
        raise ValueError('目标路径不是文件夹')
    if parent == Path('/'):
        raise ValueError('不支持直接在根目录 / 下新建文件夹，请先进入具体目录')

    clean_name = str(folder_name or '').strip()
    if not clean_name:
        raise ValueError('文件夹名称不能为空')
    if len(clean_name) > 120:
        raise ValueError('文件夹名称不能超过 120 个字符')
    if '/' in clean_name or '\\' in clean_name:
        raise ValueError('文件夹名称不能包含路径分隔符')
    if clean_name in ('.', '..'):
        raise ValueError('文件夹名称不合法')
    if clean_name in _FORCED_SENSITIVE_NAMES:
        raise ValueError('不允许使用系统或敏感凭据目录名称')

    target = (parent / clean_name).resolve()
    if target.parent != parent:
        raise ValueError('目标路径越界')
    target = validate_workspace_target(target)
    try:
        ensure_workspace(target)
    except (PermissionError, OSError) as exc:
        raise ValueError('当前目录无写入权限，无法新建子文件夹') from exc
    return {'ok': True, 'path': str(target), 'name': target.name}


def resolve_allowed_workspace(raw_dir: str | None, allowed_workspaces: list[dict[str, Any]]) -> Path:
    authorized = authorize_workspace(raw_dir, allowed_workspaces)
    return Path(authorized or (WORKSPACES_ROOT.resolve() / 'default'))


def _regular(path):
    return not path.is_symlink() and path.is_file()


def _legacy_thesis(ws: Path) -> bool:
    """兼容历史行为：thesis 工作区默认视为锁定独立规则。"""
    return ws == (WORKSPACES_ROOT / 'thesis').resolve()


def _workspace_entry(ws: Path, allowed_workspaces) -> dict[str, Any] | None:
    for item in allowed_workspaces or ():
        raw = str(item.get('path') or '').strip() if isinstance(item, dict) else ''
        if raw and Path(raw).resolve() == ws:
            return item
    return None


def _rule_locked(ws: Path, allowed_workspaces) -> bool:
    """判断工作区是否锁定独立规则：标记文件 > 显式 rule_lock > 旧 thesis 路径。"""
    marker = ws / RULE_LOCK_MARKER
    if marker.is_symlink():
        raise ValueError('工作区规则锁标记不允许使用软链')
    if _regular(marker):
        return True
    entry = _workspace_entry(ws, allowed_workspaces)
    if entry is not None and 'rule_lock' in entry:
        return bool(entry.get('rule_lock'))
    return _legacy_thesis(ws)


def local_rules_text(ws):
    path = Path(ws) / 'AGENTS.local.md'
    return path.read_text(encoding='utf-8') if _regular(path) else ''


def _global_safe():
    if GLOBAL_AGENTS_PATH.resolve() != GLOBAL_AGENTS_PATH or (GLOBAL_AGENTS_PATH.exists() and not _regular(GLOBAL_AGENTS_PATH)):
        raise ValueError('全局规则真源路径异常')


def _mode(path):
    if path.is_symlink():
        target = path.resolve()
        if target == GLOBAL_AGENTS_PATH:
            return 'inherited'
        if target.parent != path.parent or not target.is_file():
            raise ValueError('工作区规则软链目标不合法')
    if path.exists() and not path.is_file():
        raise ValueError('工作区规则不是普通文件')
    return 'dedicated' if path.exists() else 'missing'


def inspect_rules_bundle(workspace_dir, allowed_workspaces):
    ws = resolve_allowed_workspace(workspace_dir, allowed_workspaces)
    _global_safe()
    path = ws / 'AGENTS.md'
    mode = _mode(path)
    supplement = ws / 'AGENTS.local.md'
    source = GLOBAL_AGENTS_PATH
    name = next((item.get('name') for item in allowed_workspaces if Path(item['path']).resolve() == ws), None)
    return {'global_rules': {'path': str(source), 'exists': source.exists(),
            'content': source.read_text('utf-8') if source.exists() else '',
            'updated_at': source.stat().st_mtime if source.exists() else 0.0},
            'workspace': {'dir': str(ws), 'name': name or ws.name, 'path': str(path),
            'local_supplement_path': str(supplement), 'mode': mode,
            'local_supplement_updated_at': supplement.stat().st_mtime if _regular(supplement) else 0.0,
            'is_symlink_to_global': mode == 'inherited', 'is_protected_thesis': _legacy_thesis(ws),
            'rule_locked': _rule_locked(ws, allowed_workspaces),
            'content': path.read_text('utf-8') if mode == 'dedicated' else '',
            'local_supplement': local_rules_text(ws), 'updated_at': path.stat().st_mtime if path.exists() else 0.0}}


def _backup(path, label):
    if not path.exists():
        return ''
    if RULES_BACKUP_DIR.resolve() != RULES_BACKUP_DIR:
        raise ValueError('备份目录不允许使用软链')
    RULES_BACKUP_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    while True:
        now = time.time()
        stamp = time.strftime('%Y%m%d-%H%M%S', time.localtime(now))
        dest = RULES_BACKUP_DIR / f'{label}_{stamp}_{int(now*1000)%1000:03d}.md'
        try:
            fd = os.open(dest, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            break
        except FileExistsError:
            time.sleep(.001)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(path.read_bytes())
    for old in sorted(RULES_BACKUP_DIR.glob('*.md'), key=lambda item: item.stat().st_mtime_ns, reverse=True)[30:]:
        old.unlink()
    return str(dest)


def _replace(path, content=None, link=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        staged = Path(tmp) / 'rules'
        if link is None:
            staged.write_text(content, encoding='utf-8')
            staged.chmod(0o600)
        else:
            staged.symlink_to(link)
        os.replace(staged, path)


def save_rules_content(scope, content, workspace_dir, allowed_workspaces, workspace_mode=''):
    if not isinstance(content, str) or len(content) > 128_000:
        raise ValueError('规则内容须为不超过 128000 字的文本')
    with _LOCK:
        info = inspect_rules_bundle(workspace_dir, allowed_workspaces)['workspace']
        ws = Path(info['dir'])
        path = Path(info['path'])
        backup = ''
        if scope == 'global':
            links = [HOME_DIR / alias for alias in _ALIASES]
            for alias in links:
                if alias.parent.resolve() != alias.parent or (alias.exists() and not alias.is_file()):
                    raise ValueError('全局规则别名路径异常')
            backup = _backup(GLOBAL_AGENTS_PATH, 'global')
            _replace(GLOBAL_AGENTS_PATH, content)
            for alias in links:
                if alias.is_symlink() and alias.resolve() == GLOBAL_AGENTS_PATH:
                    continue
                if _regular(alias):
                    _backup(alias, alias.parent.name.strip('.'))
                _replace(alias, link=GLOBAL_AGENTS_PATH)
        elif scope == 'workspace':
            if not ws.is_dir():
                raise ValueError('工作区目录不存在')
            mode = workspace_mode or 'supplement'
            if mode == 'supplement':
                local = ws / 'AGENTS.local.md'
                if local.is_symlink() or (local.exists() and not _regular(local)):
                    raise ValueError('工作区补充规则不是普通文件')
                backup = _backup(local, 'supplement')
                _replace(local, content)
                if info['mode'] == 'missing' and ws.is_relative_to(WORKSPACES_ROOT.resolve()) and not info['rule_locked']:
                    _replace(path, link=GLOBAL_AGENTS_PATH)
            elif mode == 'dedicated':
                backup = _backup(path, 'dedicated')
                _replace(path, content)
                for alias in (ws / 'CLAUDE.md', ws / 'GEMINI.md'):
                    if alias.is_symlink() and alias.resolve() == GLOBAL_AGENTS_PATH:
                        _replace(alias, link='AGENTS.md')
            elif mode == 'inherit_global':
                if info['rule_locked']:
                    if _legacy_thesis(ws):
                        raise ValueError('硕士论文工作区保留独立规则，不支持覆盖为全局运维软链')
                    raise ValueError('该工作区已锁定独立规则，不支持覆盖为全局运维软链')
                if info['mode'] != 'inherited':
                    backup = _backup(path, 'inherit')
                    _replace(path, link=GLOBAL_AGENTS_PATH)
            else:
                raise ValueError('工作区规则模式不合法')
        else:
            raise ValueError('规则范围不合法')
        return dict(inspect_rules_bundle(workspace_dir, allowed_workspaces), backup_path=backup)


def set_workspace_rule_lock(workspace_dir, allowed_workspaces, locked: bool) -> dict[str, Any]:
    """写入或移除工作区内的规则锁标记文件，返回最新的规则检查结果。"""
    with _LOCK:
        ws = resolve_allowed_workspace(workspace_dir, allowed_workspaces)
        if not ws.is_dir():
            raise ValueError('工作区目录不存在')
        marker = ws / RULE_LOCK_MARKER
        if marker.is_symlink():
            raise ValueError('工作区规则锁标记不允许使用软链')
        if locked:
            if marker.exists() and not _regular(marker):
                raise ValueError('工作区规则锁标记不是普通文件')
            _replace(marker, '该工作区已锁定独立规则，由 CrewDeck 工作台维护。\n')
        elif marker.exists():
            if not _regular(marker):
                raise ValueError('工作区规则锁标记不是普通文件')
            marker.unlink()
        return inspect_rules_bundle(workspace_dir, allowed_workspaces)


_FILE_INDEX_TTL_SEC = 12.0
_FILE_INDEX_MAX_WORKSPACES = 16
_FILE_INDEX_GUARD = threading.Lock()
_FILE_INDEX_CACHE: dict[str, tuple[float, list[str]]] = {}
_FILE_INDEX_LOCKS: dict[str, threading.Lock] = {}


def clear_workspace_file_cache(workspace_dir: str | Path | None = None) -> None:
    """清理指定工作区或全部工作区的文件索引缓存。"""
    with _FILE_INDEX_GUARD:
        if workspace_dir is None:
            _FILE_INDEX_CACHE.clear()
            return
        key = str(Path(workspace_dir).resolve())
        _FILE_INDEX_CACHE.pop(key, None)


def _walk(ws):
    found = []
    for base, dirs, names in os.walk(ws):
        dirs[:] = sorted(name for name in dirs if name not in _IGNORES and 'venv' not in name
                         and not (Path(base) / name).is_symlink() and not _sensitive(Path(base) / name))
        for name in sorted(names):
            path = Path(base) / name
            if 'venv' not in name and _regular(path):
                found.append(path.relative_to(ws).as_posix())
                if len(found) >= 8000:
                    return found
    return found


def _scan_workspace_files_sync(ws: Path) -> list[str]:
    """在工作线程中扫描工作区文件列表（优先 rg --files，失败时回退 os.walk），严格过滤软链与敏感目录。"""
    rg_bin = shutil.which('rg')
    if rg_bin:
        try:
            proc = subprocess.run(
                [rg_bin, '--files', '--hidden', '--null',
                 *(arg for name in (*_IGNORES, '*venv*') for arg in ('-g', '!' + name))],
                cwd=ws,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=2.5,
                check=False,
            )
            if proc.returncode == 0:
                files: list[str] = []
                for raw in proc.stdout.split(b'\0'):
                    if not raw:
                        continue
                    name = os.fsdecode(raw)
                    candidate = ws / name
                    if candidate.is_symlink():
                        continue
                    try:
                        resolved = candidate.resolve()
                    except OSError:
                        continue
                    if _sensitive(resolved) or not resolved.is_relative_to(ws):
                        continue
                    files.append(name)
                    if len(files) >= 8000:
                        break
                return files
        except (OSError, subprocess.TimeoutExpired):
            pass
    return _walk(ws)


def _load_workspace_index(ws: Path) -> list[str]:
    """带 TTL 有界缓存与单工作区并发单飞去重（single-flight）的文件索引加载。"""
    key = str(ws)
    now = time.monotonic()
    with _FILE_INDEX_GUARD:
        cached = _FILE_INDEX_CACHE.get(key)
        if cached and cached[0] > now:
            return cached[1]
        ws_lock = _FILE_INDEX_LOCKS.setdefault(key, threading.Lock())
    with ws_lock:
        now = time.monotonic()
        with _FILE_INDEX_GUARD:
            cached = _FILE_INDEX_CACHE.get(key)
            if cached and cached[0] > now:
                return cached[1]
        files = _scan_workspace_files_sync(ws)
        expires = time.monotonic() + _FILE_INDEX_TTL_SEC
        with _FILE_INDEX_GUARD:
            if len(_FILE_INDEX_CACHE) >= _FILE_INDEX_MAX_WORKSPACES and key not in _FILE_INDEX_CACHE:
                oldest_key = min(_FILE_INDEX_CACHE, key=lambda item: _FILE_INDEX_CACHE[item][0])
                _FILE_INDEX_CACHE.pop(oldest_key, None)
            _FILE_INDEX_CACHE[key] = (expires, files)
        return files


async def search_workspace_files(workspace_dir, allowed_workspaces, query='', limit=40):
    ws = resolve_allowed_workspace(workspace_dir, allowed_workspaces)
    if not ws.is_dir():
        raise ValueError('工作区目录不存在')
    files = await asyncio.to_thread(_load_workspace_index, ws)
    query = query.strip().casefold()
    matches = []
    for rel in files:
        path, name = rel.casefold(), Path(rel).name.casefold()
        chars = iter(path)
        score = (0 if not query or name.startswith(query) else 1 if query in name else
                 2 if query in path else 3 if all(char in chars for char in query) else 4)
        if score < 4:
            matches.append((score, rel.count('/'), path, rel))
    return [{'path': rel, 'name': Path(rel).name} for *_, rel in sorted(matches)[:max(0, min(limit, 80))]]


def _git(ws, *args, timeout=4):
    try:
        return subprocess.run(['git', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null',
            '-c', 'core.fsmonitor=false', '-C', str(ws), *args], capture_output=True, timeout=timeout, check=False,
            env={key: value for key, value in os.environ.items() if not key.startswith('GIT_')})
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ValueError('Git 未安装或操作超时') from exc


def _out(ws, *args):
    result = _git(ws, *args)
    if result.returncode:
        raise ValueError('Git 操作失败：' + result.stderr.decode(errors='replace')[:240])
    return result.stdout.decode(errors='replace')


def _normalize_turn_file_filter(only_files) -> set[str] | None:
    """把本轮变更文件入参规范化为 POSIX 相对路径集合；入参为 None 时返回 None 表示不过滤。

    绝对路径、包含 .. 的越界项与空串永远无法命中 porcelain 相对路径，直接丢弃不报错。
    """
    if only_files is None:
        return None
    items = [only_files] if isinstance(only_files, str) else only_files
    normalized: set[str] = set()
    for item in items if isinstance(items, (list, tuple, set)) else ():
        if not isinstance(item, str):
            continue
        text = item.strip().replace('\\', '/')
        while text.startswith('./'):
            text = text[2:]
        text = text.strip('/')
        if not text or text.startswith('/') or text == '..' or '/../' in f'/{text}/' or '\0' in text:
            continue
        normalized.add(text)
    return normalized


def inspect_workspace_git(workspace_dir, allowed_workspaces, target_file='', max_diff_chars=120_000, only_files=None):
    ws = resolve_allowed_workspace(workspace_dir, allowed_workspaces)
    if target_file and (Path(target_file).is_absolute() or '..' in Path(target_file).parts or target_file.startswith('-') or '\0' in target_file):
        raise ValueError('目标文件必须是工作区内的相对路径')
    # only_files 非 None 时进入“本轮变更”过滤模式：只保留命中的文件并重算汇总。
    turn_filter = _normalize_turn_file_filter(only_files)
    result = {'is_git': False, 'repo_root': '', 'branch': '', 'files': [],
              'summary': {'changed': 0, 'insertions': 0, 'deletions': 0}, 'diff': '', 'truncated': False,
              'filtered_by_turn': turn_filter is not None, 'turn_files_count': 0}
    top = _git(ws, 'rev-parse', '--show-toplevel')
    if top.returncode:
        return result
    root = Path(os.fsdecode(top.stdout.rstrip(b'\n')))
    head = not _git(ws, 'rev-parse', '--verify', 'HEAD').returncode
    branch = _out(ws, 'rev-parse', '--abbrev-ref', 'HEAD') if head else _out(ws, 'symbolic-ref', '--short', 'HEAD')
    result.update(is_git=True, repo_root=str(root), branch=branch.strip())
    status = _out(ws, '-c', 'status.relativePaths=true', 'status', '--porcelain=v1', '--no-renames', '-z', '-uall', '--', '.')
    files = {}
    for entry in filter(None, status.split('\0')):
        rel = (root / entry[3:]).relative_to(ws).as_posix()
        files[rel] = {'path': rel, 'status': entry[:2], 'insertions': 0, 'deletions': 0}
    if turn_filter is not None:
        files = {rel: item for rel, item in files.items() if rel in turn_filter}
    chunks = []
    for revisions in ([['HEAD']] if head else [[], ['--cached']]):
        args = ('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative', *revisions)
        for entry in filter(None, _out(ws, *args, '--numstat', '-z', '--', '.').split('\0')):
            added, removed, rel = entry.split('\t', 2)
            if rel in files:
                files[rel]['insertions'] += int(added) if added.isdigit() else 0
                files[rel]['deletions'] += int(removed) if removed.isdigit() else 0
        if turn_filter is None:
            # 原有行为：全量 diff 或按 target_file 单文件过滤，保持 100% 向后兼容。
            chunks.append(_out(ws, *args, '--', target_file or '.'))
        elif target_file:
            # 本轮过滤模式下，target_file 不在命中集合中时必须返回空 diff。
            if target_file in turn_filter:
                chunks.append(_out(ws, *args, '--', target_file))
        else:
            matched = sorted(set(files) & turn_filter)
            if matched:
                chunks.append(_out(ws, *args, '--', *matched))
    for rel, item in files.items():
        path = ws / rel
        if item['status'] != '??' or not _regular(path) or path.resolve() != path or _sensitive(path) or path.stat().st_size > 65536:
            continue
        raw = path.read_bytes()
        if b'\0' not in raw:
            lines = raw.decode(errors='replace').splitlines(True)
            item['insertions'] = len(lines)
            if not target_file or rel == target_file:
                chunks.extend(difflib.unified_diff([], lines, '/dev/null', 'b/' + rel))
                if lines and not lines[-1].endswith('\n'):
                    chunks.append('\n\\ No newline at end of file\n')
    diff = ''.join(chunks)
    cap = max(0, max_diff_chars)
    insertions = sum(row['insertions'] for row in files.values())
    deletions = sum(row['deletions'] for row in files.values())
    summary = {'changed': len(files), 'insertions': insertions, 'deletions': deletions}
    if turn_filter is not None:
        # 本轮过滤模式追加语义化别名键，原 changed/insertions/deletions 保持同值兼容。
        summary.update(files_count=len(files), added=insertions, removed=deletions)
    result.update(files=list(files.values()), diff=diff[:cap], truncated=len(diff) > cap, summary=summary,
                  turn_files_count=len(files) if turn_filter is not None else 0)
    return result


def create_git_worktree(workspace_dir, allowed_workspaces, label=''):
    ws = resolve_allowed_workspace(workspace_dir, allowed_workspaces)
    root = Path(_out(ws, 'rev-parse', '--show-toplevel').strip())
    resolve_allowed_workspace(str(root), allowed_workspaces)
    _out(ws, 'rev-parse', '--verify', 'HEAD')
    slug = re.sub('[^a-z0-9]+', '-', label.lower()).strip('-')[:42] or 'task'
    suffix = f'{slug}-{uuid.uuid4().hex[:10]}'
    branch = 'crewdeck/' + suffix
    parent = WORKSPACES_ROOT / '.worktrees'
    if parent.resolve() != parent:
        raise ValueError(_DENIED)
    parent.mkdir(parents=True, exist_ok=True)
    dest = parent / f'{root.name}-{suffix}'
    proc = _git(root, 'worktree', 'add', '-b', branch, str(dest), 'HEAD', timeout=10)
    if proc.returncode:
        raise ValueError('无法建立 Git 工作树：' + proc.stderr.decode(errors='replace')[:240])
    for name in ('AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'AGENTS.local.md'):
        source, target = ws / name, dest / name
        if os.path.lexists(target) or not _git(ws, 'ls-files', '--error-unmatch', '--', name).returncode:
            continue
        if name == 'AGENTS.local.md' and _regular(source):
            _replace(target, local_rules_text(ws))
        elif source.is_symlink() and source.resolve() == GLOBAL_AGENTS_PATH:
            target.symlink_to('AGENTS.md' if os.readlink(source) == 'AGENTS.md' else GLOBAL_AGENTS_PATH)
        elif source.is_symlink() and source.resolve().parent == ws and (dest / source.resolve().name).is_file():
            target.symlink_to(source.resolve().name)
    return {'ok': True, 'worktree_path': str(dest), 'branch': branch, 'repo_root': str(root), 'name': f'{root.name} [分支 {branch}]'}
