"""工作区文件预览、在线保存、Office 转 PDF 与 Git 历史读取。

所有公开入口先通过 resolve_allowed_workspace 做工作区授权，再基于
realpath 二次复核，拦截路径穿越、软链逃逸、HOME_DIR/系统目录以及
敏感文件名；写操作只允许白名单内的文本类型并采用同目录原子替换。
"""

import csv
import difflib
import hashlib
import io
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import quote

from .config import APP_ROOT, DATA_DIR, HOME_DIR
from .workbench_ops import resolve_allowed_workspace

__all__ = [
    'classify_preview_kind', 'resolve_preview_target', 'list_workspace_tree',
    'stat_preview_file', 'read_preview_file', 'save_preview_file',
    'render_office_to_pdf', 'list_file_git_history', 'read_file_git_revision',
    'get_office_tools_status', 'build_download_headers', 'resolve_file_within_workspace',
]

MAX_TEXT_BYTES = 1024 * 1024
CACHE_MAX_FILES = 50
CACHE_MAX_BYTES = 200 * 1024 * 1024
CACHE_TTL_SECONDS = 60
GIT_BLOB_LIMIT = 4 * 1024 * 1024
DIFF_MAX_CHARS = 256 * 1024
SOFFICE_PATH = Path('/usr/local/bin/soffice')
_REV_RE = re.compile(r'^[a-zA-Z0-9._~^/]{1,64}$')

# 敏感文件名：命中即拒绝读取、保存、列举与历史查看
_SENSITIVE_NAMES = frozenset({'credentials.json', 'auth.json', 'id_rsa', 'id_ed25519'})
_SENSITIVE_SUFFIXES = ('.env', '.pem', '.key', '.p12')
_DENIED_PARTS = frozenset({'.git', '.ssh', '.gnupg', '.aws', '.kube', '.docker'})
_IGNORED_DIRS = frozenset({
    '.git', 'node_modules', '__pycache__', '.venv', 'venv', '.pytest_cache',
    '.mypy_cache', '.ruff_cache', '.tailai_uploads', '.tox', '.cache',
    '.ssh', '.gnupg', '.aws', '.kube', '.docker',
})
_SYSTEM_ROOTS = tuple(Path(item) for item in ('/etc', '/proc', '/sys', '/dev', '/boot', '/root'))

_TEXT_KINDS = frozenset({'code', 'markdown', 'html', 'diff', 'csv'})
_SAVE_KINDS = frozenset({'code', 'markdown', 'html', 'csv'})

_KIND_BY_SUFFIX = {
    '.md': 'markdown', '.markdown': 'markdown', '.mdx': 'markdown',
    '.html': 'html', '.htm': 'html',
    '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image',
    '.webp': 'image', '.svg': 'image', '.bmp': 'image', '.ico': 'image', '.avif': 'image',
    '.pdf': 'pdf',
    '.docx': 'office', '.doc': 'office', '.xlsx': 'office', '.xls': 'office',
    '.pptx': 'office', '.ppt': 'office', '.odt': 'office', '.ods': 'office', '.odp': 'office',
    '.csv': 'csv', '.tsv': 'csv',
    '.diff': 'diff', '.patch': 'diff',
}
_LANGUAGE_BY_SUFFIX = {'.md': 'markdown', '.markdown': 'markdown', '.mdx': 'markdown',
                       '.htm': 'html', '.bmp': 'bmp', '.ico': 'ico'}
_CODE_LANGUAGES = {
    '.py': 'python', '.pyi': 'python', '.js': 'javascript', '.mjs': 'javascript',
    '.cjs': 'javascript', '.ts': 'typescript', '.tsx': 'tsx', '.jsx': 'jsx',
    '.json': 'json', '.jsonc': 'json', '.yaml': 'yaml', '.yml': 'yaml',
    '.toml': 'toml', '.ini': 'ini', '.conf': 'ini', '.cfg': 'ini',
    '.css': 'css', '.scss': 'scss', '.sass': 'sass', '.less': 'less',
    '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell', '.fish': 'shell',
    '.go': 'go', '.rs': 'rust', '.java': 'java', '.kt': 'kotlin', '.kts': 'kotlin',
    '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp',
    '.hpp': 'cpp', '.hh': 'cpp', '.cs': 'csharp', '.rb': 'ruby', '.php': 'php',
    '.swift': 'swift', '.lua': 'lua', '.pl': 'perl', '.r': 'r', '.scala': 'scala',
    '.dart': 'dart', '.sql': 'sql', '.xml': 'xml', '.txt': 'text', '.log': 'text',
    '.vue': 'vue', '.svelte': 'svelte', '.proto': 'protobuf', '.graphql': 'graphql',
    '.gql': 'graphql', '.tf': 'hcl', '.hcl': 'hcl', '.gradle': 'groovy',
    '.bat': 'bat', '.ps1': 'powershell', '.cmake': 'cmake', '.mk': 'makefile',
}
_SPECIAL_NAMES = {
    'dockerfile': ('code', 'dockerfile'), 'makefile': ('code', 'makefile'),
    'cmakelists.txt': ('code', 'cmake'), '.gitignore': ('code', 'text'),
    '.dockerignore': ('code', 'text'), '.editorconfig': ('code', 'ini'),
}

_TOOLS_LOCK = threading.Lock()
_TOOLS_CACHE: dict[str, Any] = {'at': 0.0, 'value': None}

_GIT_ENV = {
    'PATH': os.defpath, 'HOME': '/nonexistent', 'LC_ALL': 'C',
    'GIT_CONFIG_NOSYSTEM': '1', 'GIT_OPTIONAL_LOCKS': '0',
    'GIT_TERMINAL_PROMPT': '0', 'GIT_LITERAL_PATHSPECS': '1',
}


def _sensitive_name(name: str) -> bool:
    """判断文件名是否属于敏感文件（按小写匹配）。"""
    low = name.lower()
    if not low:
        return False
    if low in _SENSITIVE_NAMES or low.startswith('.env'):
        return True
    if low.endswith(_SENSITIVE_SUFFIXES):
        return True
    return 'oauth-token' in low or 'secret' in low


def _sensitive_path(path: Path) -> bool:
    """判断真实路径是否落在 HOME_DIR 或系统敏感目录。"""
    if path == Path('/') or path == HOME_DIR or path.is_relative_to(HOME_DIR):
        return True
    return any(path == root or path.is_relative_to(root) for root in _SYSTEM_ROOTS)


def _inside(path: Path, root: Path) -> bool:
    return path == root or path.is_relative_to(root)


def _norm_rel(raw: Any, *, allow_empty: bool) -> str:
    """规范化相对路径：拒绝绝对路径、盘符、空字节与 .. 片段。"""
    if raw is None:
        raw = ''
    if not isinstance(raw, str):
        raise ValueError('路径参数必须是字符串')
    text = raw.replace('\\', '/')
    if len(text) > 4096 or '\x00' in text:
        raise ValueError('路径不合法')
    if text.startswith('/') or re.match(r'^[A-Za-z]:', text):
        raise ValueError('只允许工作区内的相对路径')
    parts = []
    for part in text.split('/'):
        if part in ('', '.'):
            continue
        if part == '..':
            raise ValueError('路径不允许包含 ..')
        if part.lower() in _DENIED_PARTS:
            raise ValueError('该目录不允许访问')
        parts.append(part)
    if not parts and not allow_empty:
        raise ValueError('路径不能为空')
    return '/'.join(parts)


def _resolve_rel(ws: Path, rel: str) -> Path:
    """在工作区内解析相对路径，并以 realpath 复核软链目标。"""
    base = ws / rel if rel else ws
    try:
        target = base.resolve()
    except (OSError, RuntimeError) as exc:
        raise ValueError('路径解析失败') from exc
    if not _inside(target, ws):
        raise ValueError('路径越界或指向工作区外')
    if _sensitive_path(target):
        raise ValueError('路径位于敏感目录')
    return target


def classify_preview_kind(path: Path) -> tuple[str, str]:
    """按文件名/扩展名返回 (kind, language)。"""
    name = Path(path).name.lower()
    if name in _SPECIAL_NAMES:
        return _SPECIAL_NAMES[name]
    if name.startswith('dockerfile.'):
        return 'code', 'dockerfile'
    suffix = PurePosixPath(name).suffix.lower()
    kind = _KIND_BY_SUFFIX.get(suffix)
    if kind:
        return kind, _LANGUAGE_BY_SUFFIX.get(suffix, suffix.lstrip('.'))
    language = _CODE_LANGUAGES.get(suffix)
    if language:
        return 'code', language
    return 'binary', ''


def resolve_preview_target(raw_workspace: str | None, rel_path: str,
                           allowed_workspaces: list[dict[str, Any]],
                           require_exists: bool = True) -> tuple[Path, Path, str]:
    """校验工作区与相对路径，返回 (workspace_root, target_path, normalized_rel_path)。"""
    ws = resolve_allowed_workspace(raw_workspace, allowed_workspaces or ())
    rel = _norm_rel(rel_path, allow_empty=False)
    target = _resolve_rel(ws, rel)
    if _sensitive_name(PurePosixPath(rel).name) or _sensitive_name(target.name):
        raise ValueError('该文件属于敏感文件，禁止访问')
    if target.is_dir():
        raise ValueError('目标路径是目录')
    if require_exists and not target.is_file():
        raise ValueError('文件不存在或不是普通文件')
    return ws, target, rel


def build_download_headers(path: Path) -> dict[str, str]:
    """生成 RFC 5987 兼容的附件下载响应头（Content-Disposition: attachment）。

    中文等非 ASCII 文件名走 filename*=UTF-8''percent-encoding，同时提供 ASCII
    fallback filename 保证旧客户端可用；先剔除引号、反斜杠与全部控制字符
    （含 CR/LF），杜绝 HTTP 头注入。
    """
    raw = Path(path).name or 'download'
    # 防注入清洗：只保留可打印字符并去掉引号与反斜杠，文件名不可能换行或携带引号。
    cleaned = ''.join(ch for ch in raw if ch not in '"\\' and ord(ch) >= 32 and ord(ch) != 127)
    name = cleaned.strip() or 'download'
    try:
        fallback = name.encode('ascii').decode('ascii')
    except UnicodeEncodeError:
        fallback = ''
    if not fallback or fallback != name:
        suffix = PurePosixPath(name.lower()).suffix
        fallback = f'download{suffix}' if re.fullmatch(r'\.[a-z0-9]{1,12}', suffix or '') else 'download'
    # RFC 5987 attr-char 白名单之外全部转义；quote 不会转义字母数字与 safe 集合。
    quoted = quote(name, safe="!#$&+-.^_`|~")
    disposition = f'attachment; filename="{fallback}"; filename*=UTF-8\'\'{quoted}'
    return {'Content-Disposition': disposition}


def resolve_file_within_workspace(raw_path: str, workspace_dir: str | None,
                                  allowed_workspaces: list[dict[str, Any]]) -> tuple[Path, str]:
    """把正文中引用的本地文件（绝对路径或相对路径）安全转换为 (绝对路径, 工作区相对路径)。

    仅接受位于已授权工作区内的普通文件：绝对路径先 realpath 再复核包含关系，
    相对路径复用 _norm_rel/_resolve_rel 校验（拒绝 ..、敏感目录与软链逃逸），
    便于前端点击本地文件胶囊直接定位到右侧预览。
    """
    ws = resolve_allowed_workspace(workspace_dir, allowed_workspaces or ())
    text = str(raw_path or '').strip()
    if not text or '\x00' in text:
        raise ValueError('路径不能为空')
    if len(text) > 4096:
        raise ValueError('路径过长')
    if text.startswith('/'):
        try:
            real = Path(text).resolve()
        except (OSError, RuntimeError) as exc:
            raise ValueError('路径解析失败') from exc
        if not _inside(real, ws):
            raise ValueError('路径越界或指向工作区外')
    else:
        rel = _norm_rel(text.replace('\\', '/'), allow_empty=False)
        real = _resolve_rel(ws, rel)
    if _sensitive_name(real.name) or _sensitive_path(real):
        raise ValueError('该文件属于敏感文件或位于敏感目录，禁止访问')
    if not real.is_file():
        raise ValueError('文件不存在或不是普通文件')
    try:
        rel_path = real.relative_to(ws).as_posix()
    except ValueError as exc:
        raise ValueError('路径越界或指向工作区外') from exc
    return real, rel_path


def _etag(rel: str, st: os.stat_result) -> str:
    seed = f'{rel}|{st.st_size}|{st.st_mtime_ns}'.encode('utf-8', 'surrogateescape')
    return hashlib.sha256(seed).hexdigest()[:32]


def _fingerprint(target: Path, rel: str, kind: str, language: str) -> dict[str, Any]:
    """生成前端用于条件请求/并发校验的轻量指纹。"""
    st = target.stat()
    return {
        'rel_path': rel, 'name': PurePosixPath(rel).name, 'kind': kind,
        'language': language, 'size': st.st_size, 'mtime_ns': st.st_mtime_ns,
        'etag': _etag(rel, st), 'editable': kind in _SAVE_KINDS,
        'office_convertible': kind == 'office',
    }


def _safe_int(value: Any, default: int, low: int, high: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(number, high))


def _safe_mtime(path: Path) -> int:
    try:
        return path.stat().st_mtime_ns
    except OSError:
        return 0


def _list_dir(ws: Path, directory: Path, rel_prefix: str, level: int, max_depth: int,
              limit: int, state: dict[str, Any]) -> list[dict[str, Any]]:
    """递归列出目录；目录优先、按名称排序，超出 limit 即停止。"""
    try:
        entries = sorted(directory.iterdir(), key=lambda item: (not item.is_dir(), item.name.casefold()))
    except OSError:
        return []
    nodes: list[dict[str, Any]] = []
    for entry in entries:
        if state['count'] >= limit:
            state['truncated'] = True
            break
        name = entry.name
        if _sensitive_name(name):
            continue
        try:
            real = entry.resolve()
        except (OSError, RuntimeError):
            continue
        if not _inside(real, ws) or _sensitive_path(real):
            continue
        rel = f'{rel_prefix}/{name}' if rel_prefix else name
        if real.is_dir():
            if name in _IGNORED_DIRS:
                continue
            state['count'] += 1
            node = {'name': name, 'rel_path': rel, 'is_dir': True, 'kind': 'directory',
                    'language': '', 'size': 0, 'mtime_ns': _safe_mtime(real),
                    'children': []}
            if level < max_depth:
                node['children'] = _list_dir(ws, real, rel, level + 1, max_depth, limit, state)
            else:
                node['children'] = None  # None 表示因深度限制未展开
            nodes.append(node)
        elif real.is_file():
            try:
                st = real.stat()
            except OSError:
                continue
            if name in _IGNORED_DIRS:
                continue
            kind, language = classify_preview_kind(real)
            state['count'] += 1
            nodes.append({'name': name, 'rel_path': rel, 'is_dir': False, 'kind': kind,
                          'language': language, 'size': st.st_size,
                          'mtime_ns': st.st_mtime_ns, 'children': None})
    return nodes


def list_workspace_tree(raw_workspace: str | None, allowed_workspaces: list[dict[str, Any]],
                        rel_dir: str = '', max_depth: int = 2, limit: int = 250) -> dict[str, Any]:
    """列出工作区目录树，跳过依赖/缓存/版本库等噪声目录。"""
    ws = resolve_allowed_workspace(raw_workspace, allowed_workspaces or ())
    rel = _norm_rel(rel_dir, allow_empty=True)
    base = _resolve_rel(ws, rel)
    if not base.is_dir():
        raise ValueError('目录不存在或不是目录')
    depth = _safe_int(max_depth, 2, 0, 6)
    count_limit = _safe_int(limit, 250, 1, 2000)
    state: dict[str, Any] = {'count': 0, 'truncated': False}
    nodes = _list_dir(ws, base, rel, 1, depth, count_limit, state)
    return {'workspace': str(ws), 'rel_dir': rel, 'max_depth': depth,
            'count': state['count'], 'truncated': state['truncated'], 'nodes': nodes}


def stat_preview_file(raw_workspace: str | None, rel_path: str,
                      allowed_workspaces: list[dict[str, Any]]) -> dict[str, Any]:
    """返回文件轻量指纹，不读取正文。"""
    _, target, rel = resolve_preview_target(raw_workspace, rel_path, allowed_workspaces)
    kind, language = classify_preview_kind(target)
    return _fingerprint(target, rel, kind, language)


def _csv_preview(text: str, suffix: str) -> tuple[list[str], list[list[str]], bool]:
    """解析 CSV/TSV 表头与前 200 行，返回 (header, rows, 是否还有更多)。"""
    delimiter = '\t' if suffix == '.tsv' else ','
    try:
        csv.field_size_limit(MAX_TEXT_BYTES)
    except (OverflowError, ValueError):
        pass
    rows: list[list[str]] = []
    try:
        for index, row in enumerate(csv.reader(io.StringIO(text), delimiter=delimiter)):
            if index > 200:
                break
            rows.append(row)
    except csv.Error:
        pass
    header = rows[0] if rows else []
    return header, rows[1:201], len(rows) > 201


def read_preview_file(raw_workspace: str | None, rel_path: str,
                      allowed_workspaces: list[dict[str, Any]],
                      max_bytes: int = MAX_TEXT_BYTES) -> dict[str, Any]:
    """读取文本预览；二进制类型只返回元数据。"""
    _, target, rel = resolve_preview_target(raw_workspace, rel_path, allowed_workspaces)
    kind, language = classify_preview_kind(target)
    st = target.stat()
    result: dict[str, Any] = {
        'rel_path': rel, 'name': PurePosixPath(rel).name, 'kind': kind,
        'language': language, 'size': st.st_size, 'mtime_ns': st.st_mtime_ns,
        'etag': _etag(rel, st),
    }
    if kind not in _TEXT_KINDS:
        result.update(content=None, truncated=False, line_count=0)
        return result
    limit = _safe_int(max_bytes, MAX_TEXT_BYTES, 1, 8 * MAX_TEXT_BYTES)
    with target.open('rb') as handle:
        raw = handle.read(limit + 1)
    truncated = len(raw) > limit
    text = raw[:limit].decode('utf-8-sig', 'replace')
    line_count = text.count('\n') + (1 if text and not text.endswith('\n') else 0)
    result.update(content=text, truncated=truncated, line_count=line_count)
    if kind == 'csv':
        header, rows, more = _csv_preview(text, target.suffix.lower())
        result.update(csv_header=header, csv_rows=rows, csv_truncated=truncated or more)
    return result


def _sync_directory(path: Path) -> None:
    """尽力刷新目录项，保证 rename 落盘。"""
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def save_preview_file(raw_workspace: str | None, rel_path: str, content: str,
                      allowed_workspaces: list[dict[str, Any]],
                      expected_mtime_ns: int | None = None) -> dict[str, Any]:
    """以同目录临时文件 + os.replace 原子保存文本文件，返回新指纹。"""
    _, target, rel = resolve_preview_target(raw_workspace, rel_path, allowed_workspaces)
    kind, language = classify_preview_kind(target)
    if kind not in _SAVE_KINDS:
        raise ValueError('该文件类型不支持在线保存')
    if not isinstance(content, str):
        raise ValueError('content 必须是字符串')
    data = content.encode('utf-8')
    if len(data) > MAX_TEXT_BYTES:
        raise ValueError('内容超过 1 MiB 限制')
    st = target.stat()
    if expected_mtime_ns is not None:
        try:
            expected = int(expected_mtime_ns)
        except (TypeError, ValueError) as exc:
            raise ValueError('expected_mtime_ns 不合法') from exc
        if expected != st.st_mtime_ns:
            raise FileExistsError('文件已被外部修改，请先刷新')
    temp = target.parent / f'.{target.name}.{uuid.uuid4().hex}.tmp'
    try:
        with open(temp, 'xb') as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp, st.st_mode & 0o777)
        os.replace(temp, target)
        _sync_directory(target.parent)
    finally:
        temp.unlink(missing_ok=True)
    return _fingerprint(target, rel, kind, language)


def _find_soffice() -> Path | None:
    env_path = os.environ.get('HUB_SOFFICE_BIN')
    if env_path:
        candidate = Path(env_path).expanduser()
        if os.access(candidate, os.X_OK):
            return candidate
    if os.access(SOFFICE_PATH, os.X_OK):
        return SOFFICE_PATH
    for name in ('soffice', 'libreoffice'):
        found = shutil.which(name)
        if found:
            return Path(found)
    return None


def _prune_cache(cache_dir: Path) -> None:
    """按 mtime 从新到旧保留至多 50 份 / 200 MiB，并清理残留临时文件。"""
    now = time.time()
    pdfs: list[tuple[float, int, Path]] = []
    try:
        entries = list(cache_dir.iterdir())
    except OSError:
        return
    for item in entries:
        try:
            st = item.stat()
        except OSError:
            continue
        if item.name.endswith('.tmp'):
            if now - st.st_mtime > 3600:
                item.unlink(missing_ok=True)
            continue
        if item.suffix.lower() == '.pdf' and item.is_file():
            pdfs.append((st.st_mtime, st.st_size, item))
    pdfs.sort(key=lambda pair: pair[0], reverse=True)
    total = 0
    for index, (_, size, item) in enumerate(pdfs):
        total += size
        if index >= CACHE_MAX_FILES or total > CACHE_MAX_BYTES:
            item.unlink(missing_ok=True)


def render_office_to_pdf(raw_workspace: str | None, rel_path: str,
                         allowed_workspaces: list[dict[str, Any]],
                         cache_dir: str | Path | None = None,
                         timeout: int = 35) -> Path:
    """调用 LibreOffice 将 Office 文档转为 PDF，并按内容指纹缓存。"""
    _, target, _ = resolve_preview_target(raw_workspace, rel_path, allowed_workspaces)
    kind, _ = classify_preview_kind(target)
    if kind != 'office':
        raise ValueError('仅支持 Office 文档转换')
    soffice = _find_soffice()
    if soffice is None:
        raise RuntimeError('未检测到 LibreOffice(soffice)，无法转换 Office 文档')
    cache = Path(cache_dir).expanduser().resolve() if cache_dir else (DATA_DIR / 'preview_cache').resolve()
    if _sensitive_path(cache):
        raise ValueError('缓存目录不允许位于敏感路径')
    cache.mkdir(parents=True, exist_ok=True, mode=0o700)
    st = target.stat()
    key = hashlib.sha256(f'{target}|{st.st_mtime_ns}|{st.st_size}'.encode(
        'utf-8', 'surrogateescape')).hexdigest()
    cached = cache / f'{key}.pdf'
    if cached.is_symlink():
        cached.unlink(missing_ok=True)
    elif cached.is_file() and cached.stat().st_size > 0:
        try:
            os.utime(cached, None)
        except OSError:
            pass
        _prune_cache(cache)
        return cached
    try:
        seconds = max(5.0, min(float(timeout), 300.0))
    except (TypeError, ValueError):
        seconds = 35.0
    with tempfile.TemporaryDirectory(prefix='office-profile-') as profile, \
            tempfile.TemporaryDirectory(prefix='office-out-') as out_dir:
        profile_path, out_path = Path(profile), Path(out_dir)
        command = [str(soffice), '--headless',
                   f'-env:UserInstallation={profile_path.as_uri()}',
                   '--convert-to', 'pdf', '--outdir', str(out_path), str(target)]
        env = dict(os.environ)
        env['HOME'] = profile
        try:
            proc = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  stdin=subprocess.DEVNULL, timeout=seconds,
                                  check=False, env=env)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError('Office 转换超时') from exc
        except OSError as exc:
            raise RuntimeError(f'Office 转换失败: {exc}') from exc
        outputs = sorted(out_path.glob('*.pdf'))
        if proc.returncode != 0 or not outputs:
            detail = (proc.stderr or proc.stdout or b'').decode('utf-8', 'replace').strip()[:300]
            raise RuntimeError(f'Office 转换失败（code={proc.returncode}）{detail}')
        temp_cache = cache / f'.{key}.{uuid.uuid4().hex}.tmp'
        try:
            shutil.copyfile(outputs[0], temp_cache)
            os.replace(temp_cache, cached)
        finally:
            temp_cache.unlink(missing_ok=True)
    _prune_cache(cache)
    return cached


def _git_run(ws: Path, args: list[str], timeout: int = 15) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(['git', '-c', 'core.quotepath=false', '-C', str(ws), *args],
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env=_GIT_ENV,
                              timeout=timeout, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError(f'git 调用失败: {exc}') from exc


def _git_context(ws: Path, target: Path) -> tuple[str, str]:
    """返回 (仓库根相对路径, 工作区相对路径)，并确认文件在 git 仓库内。"""
    proc = _git_run(ws, ['rev-parse', '--show-toplevel'])
    if proc.returncode != 0:
        raise ValueError('当前工作区不是 git 仓库')
    root_text = proc.stdout.decode('utf-8', 'replace').strip()
    if not root_text:
        raise ValueError('无法定位 git 仓库根目录')
    root = Path(root_text).resolve()
    real = target.resolve()
    try:
        repo_rel = real.relative_to(root).as_posix()
        ws_rel = real.relative_to(ws).as_posix()
    except ValueError as exc:
        raise ValueError('文件不在 git 仓库或工作区内') from exc
    if ':' in repo_rel or ':' in ws_rel:
        raise ValueError('文件名包含冒号，暂不支持查看历史')
    return repo_rel, ws_rel


def list_file_git_history(raw_workspace: str | None, rel_path: str,
                          allowed_workspaces: list[dict[str, Any]],
                          limit: int = 20) -> dict[str, Any]:
    """返回文件最近的 git 提交列表。"""
    ws, target, rel = resolve_preview_target(raw_workspace, rel_path, allowed_workspaces)
    _, ws_rel = _git_context(ws, target)
    count = _safe_int(limit, 20, 1, 100)
    fmt = '--pretty=format:%H%x1f%h%x1f%an%x1f%ad%x1f%s%x1e'
    proc = _git_run(ws, ['log', f'--max-count={count}', '--date=iso-strict',
                         fmt, '--', ws_rel], timeout=20)
    if proc.returncode != 0:
        raise ValueError('读取 git 历史失败')
    commits: list[dict[str, str]] = []
    for record in proc.stdout.decode('utf-8', 'replace').split('\x1e'):
        fields = record.strip('\n').split('\x1f')
        if len(fields) < 5:
            continue
        commits.append({'hash': fields[0], 'short_hash': fields[1], 'author': fields[2],
                        'date': fields[3], 'subject': fields[4]})
    return {'rel_path': rel, 'count': len(commits), 'commits': commits}


def read_file_git_revision(raw_workspace: str | None, rel_path: str, rev: str,
                           allowed_workspaces: list[dict[str, Any]],
                           max_bytes: int = 512 * 1024) -> dict[str, Any]:
    """读取指定历史版本内容，并与当前磁盘内容生成 unified diff。"""
    ws, target, rel = resolve_preview_target(raw_workspace, rel_path, allowed_workspaces)
    if not isinstance(rev, str) or rev.startswith('-') or not _REV_RE.fullmatch(rev):
        raise ValueError('非法的版本标识')
    repo_rel, _ = _git_context(ws, target)
    spec = f'{rev}:{repo_rel}'
    size_proc = _git_run(ws, ['cat-file', '-s', spec])
    if size_proc.returncode != 0:
        raise ValueError('历史版本不存在或无法读取')
    try:
        history_size = int(size_proc.stdout.strip())
    except (TypeError, ValueError) as exc:
        raise ValueError('无法读取历史版本大小') from exc
    if history_size > GIT_BLOB_LIMIT:
        raise ValueError('历史文件过大（>4 MiB），暂不支持预览')
    show = _git_run(ws, ['show', spec], timeout=20)
    if show.returncode != 0:
        raise ValueError('读取历史版本失败')
    raw = show.stdout
    is_binary = b'\x00' in raw[:8192]
    limit = _safe_int(max_bytes, 512 * 1024, 1, GIT_BLOB_LIMIT)
    content = '' if is_binary else raw[:limit].decode('utf-8-sig', 'replace')
    truncated = len(raw) > limit
    full_old = '' if is_binary else raw.decode('utf-8-sig', 'replace')
    with target.open('rb') as handle:
        current_raw = handle.read(MAX_TEXT_BYTES + 1)
    current_truncated = len(current_raw) > MAX_TEXT_BYTES
    current_binary = b'\x00' in current_raw[:8192]
    current_text = '' if current_binary else current_raw[:MAX_TEXT_BYTES].decode('utf-8', 'replace')
    diff_text: str | None = None
    diff_truncated = False
    if not is_binary and not current_binary:
        joined = '\n'.join(difflib.unified_diff(
            full_old.splitlines(), current_text.splitlines(),
            fromfile=f'{rev}:{rel}', tofile=rel, lineterm='', n=3))
        if len(joined) > DIFF_MAX_CHARS:
            joined, diff_truncated = joined[:DIFF_MAX_CHARS], True
        diff_text = joined
    line_count = full_old.count('\n') + (1 if full_old and not full_old.endswith('\n') else 0)
    return {'rel_path': rel, 'rev': rev, 'content': '' if is_binary else content,
            'truncated': truncated, 'line_count': line_count, 'is_binary': is_binary,
            'diff': diff_text, 'diff_truncated': diff_truncated,
            'current_truncated': current_truncated, 'current_binary': current_binary,
            'size': history_size}


def _probe_version(command: Path) -> str:
    env = {'PATH': os.defpath, 'HOME': '/nonexistent', 'LC_ALL': 'C'}
    try:
        proc = subprocess.run([str(command), '--version'], stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              timeout=8, check=False, env=env)
    except (OSError, subprocess.SubprocessError):
        return ''
    text = (proc.stdout or proc.stderr).decode('utf-8', 'replace').strip()
    return text.splitlines()[0][:200] if text else ''


def _probe_tools() -> dict[str, Any]:
    cli_path, cli_source = None, ''
    env_cli = os.environ.get('HUB_OFFICECLI_BIN')
    if env_cli:
        candidate = Path(env_cli).expanduser()
        if os.access(candidate, os.X_OK):
            cli_path, cli_source = candidate, 'env'
    if cli_path is None:
        fixed_cli = APP_ROOT / 'bin' / 'officecli'
        if os.access(fixed_cli, os.X_OK):
            cli_path, cli_source = fixed_cli, 'app'
        else:
            found = shutil.which('officecli')
            if found:
                cli_path, cli_source = Path(found), 'path'
    so_path, so_source = None, ''
    env_soffice = os.environ.get('HUB_SOFFICE_BIN')
    if env_soffice:
        candidate = Path(env_soffice).expanduser()
        if os.access(candidate, os.X_OK):
            so_path, so_source = candidate, 'env'
    if so_path is None and os.access(SOFFICE_PATH, os.X_OK):
        so_path, so_source = SOFFICE_PATH, 'system'
    if so_path is None:
        for name in ('soffice', 'libreoffice'):
            found = shutil.which(name)
            if found:
                so_path, so_source = Path(found), 'path'
                break
    return {
        'officecli': {'available': cli_path is not None,
                      'path': str(cli_path) if cli_path else '', 'source': cli_source,
                      'version': _probe_version(cli_path) if cli_path else ''},
        'soffice': {'available': so_path is not None,
                    'path': str(so_path) if so_path else '', 'source': so_source,
                    'version': _probe_version(so_path) if so_path else ''},
        'pdf_ready': so_path is not None,
        'ok': cli_path is not None or so_path is not None,
        'checked_at': int(time.time()),
    }


def _clone_status(value: dict[str, Any]) -> dict[str, Any]:
    return {key: dict(item) if isinstance(item, dict) else item for key, item in value.items()}


def get_office_tools_status() -> dict[str, Any]:
    """检测 officecli 与 soffice 的可用性及版本，结果缓存 60 秒。"""
    now = time.time()
    with _TOOLS_LOCK:
        cached = _TOOLS_CACHE['value']
        if cached is not None and now - _TOOLS_CACHE['at'] < CACHE_TTL_SECONDS:
            return _clone_status(cached)
        value = _probe_tools()
        _TOOLS_CACHE.update(at=now, value=value)
        return _clone_status(value)
