"""工作区文件预览、在线保存、Office 转 PDF 与 Git 历史读取。

所有公开入口先通过 resolve_allowed_workspace 做工作区授权，再基于
realpath 二次复核，拦截路径穿越、软链逃逸、HOME_DIR/系统目录以及
敏感文件名；写操作只允许白名单内的文本类型并采用同目录原子替换。
"""

import base64
import copy
import csv
import difflib
import hashlib
import io
import json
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
from urllib.parse import quote, unquote

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse

from .config import APP_ROOT, DATA_DIR, HOME_DIR
from .workbench_ops import resolve_allowed_workspace

__all__ = [
    'classify_preview_kind', 'resolve_preview_target', 'list_workspace_tree',
    'stat_preview_file', 'read_preview_file', 'save_preview_file',
    'render_office_to_pdf', 'list_file_git_history', 'read_file_git_revision',
    'get_office_tools_status', 'build_download_headers', 'resolve_file_within_workspace',
    'ARTIFACT_WORKSPACE_TOKEN', 'GLOBAL_READONLY_WORKSPACE_TOKEN',
    'split_path_line_anchor', 'resolve_artifact_file',
    'resolve_global_readonly_file', 'resolve_preview_location',
    'resolve_authorized_readonly_file',
    'normalize_local_file_input',
    'BrowserPreviewStore', 'register_browser_preview_routes',
    'BROWSER_PREVIEW_MAX_SNAPSHOTS', 'BROWSER_PREVIEW_MAX_CONSOLE_ITEMS',
    'BROWSER_PREVIEW_MAX_NETWORK_ITEMS',
]

# 受控只读产物工作区哨兵值：仅允许 HOME_DIR 下白名单产物目录
ARTIFACT_WORKSPACE_TOKEN = '__artifact__'
# 全局普通文件只读预览哨兵值：仅允许工作区外非敏感普通文件只读预览
GLOBAL_READONLY_WORKSPACE_TOKEN = '__global_readonly__'
MAX_TEXT_BYTES = 1024 * 1024
CACHE_MAX_FILES = 50
CACHE_MAX_BYTES = 200 * 1024 * 1024
CACHE_TTL_SECONDS = 60
GIT_BLOB_LIMIT = 4 * 1024 * 1024
DIFF_MAX_CHARS = 256 * 1024
SOFFICE_PATH = Path('/usr/local/bin/soffice')
_REV_RE = re.compile(r'^[a-zA-Z0-9._~^/]{1,64}$')
_HASH_LINE_ANCHOR_RE = re.compile(
    r'^(?P<base>.+?)#L(?P<start>\d+)(?:-L?(?P<end>\d+))?$', re.IGNORECASE)
_COLON_LINE_ANCHOR_RE = re.compile(
    r'^(?P<base>.+?):(?P<start>\d+)(?:-(?P<end>\d+))?(?::(?P<col>\d+))?$')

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

# 全局只读预览额外敏感根：系统运行态、日志与备份目录
_GLOBAL_SYSTEM_ROOTS = tuple(Path(item) for item in (
    '/etc', '/proc', '/sys', '/dev', '/boot', '/root', '/run', '/var/run',
    '/lost+found', '/var/lib', '/var/spool', '/var/mail', '/var/backups',
))
# 全局只读预览任意层级禁止出现的敏感目录/文件名（大小写不敏感）
_GLOBAL_DENIED_PARTS = frozenset({
    '.git', '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.codex', '.gemini',
    '.claude', '.engine-accounts', '.codebuddy', '.workbuddy', '.kimi-code',
    '.kimi', '.netrc',
})
# 全局只读预览敏感文件名（大小写不敏感）
_GLOBAL_SENSITIVE_NAMES = frozenset({
    'credentials.json', 'auth.json', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
    'authorized_keys', 'known_hosts', '.netrc', '.npmrc', '.pypirc', 'shadow',
    'gshadow', 'sudoers', 'secrets.toml', 'secret.toml', 'secrets.json',
    'secrets.yaml', 'secrets.yml',
})
# 全局只读预览敏感后缀：密钥、证书与全部常见数据库文件
_GLOBAL_SENSITIVE_SUFFIXES = (
    '.env', '.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx',
    '.db', '.sqlite', '.sqlite3', '.db-wal', '.db-shm', '.db-journal',
    '.sqlite-wal', '.sqlite-shm',
)
# 全局只读预览敏感关键词（大小写不敏感）
_GLOBAL_SENSITIVE_KEYWORDS = (
    'oauth-token', 'secret', 'private_key', 'apikey', 'api_key',
    'access_token', 'refresh_token',
)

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


def _root_variants(root: Any) -> list[Path]:
    """返回路径根的原始写法与 resolve 后写法，用于双重边界校验。"""
    variants: list[Path] = []
    try:
        base = Path(root)
    except (TypeError, ValueError):
        return variants
    variants.append(base)
    try:
        resolved = base.resolve()
    except (OSError, RuntimeError):
        return variants
    if resolved != base:
        variants.append(resolved)
    return variants


def _under_roots(path: Path, roots: list[Path]) -> bool:
    for root in roots:
        if path == root or path.is_relative_to(root):
            return True
    return False


def _home_path_roots() -> list[Path]:
    return _root_variants(HOME_DIR)


def _data_path_roots() -> list[Path]:
    return _root_variants(DATA_DIR)


def _global_sensitive_name(name: str) -> bool:
    """判断文件名是否命中全局只读预览敏感规则（大小写不敏感）。"""
    low = name.lower()
    if not low:
        return False
    if _sensitive_name(low):
        return True
    if low in _GLOBAL_SENSITIVE_NAMES:
        return True
    if low.startswith('.env'):
        return True
    if low.endswith(_GLOBAL_SENSITIVE_SUFFIXES):
        return True
    return any(keyword in low for keyword in _GLOBAL_SENSITIVE_KEYWORDS)


def _global_path_denied(path: Path) -> bool:
    """校验单个词法或真实路径是否命中全局只读敏感黑名单。"""
    if path == Path('/'):
        return True
    if _under_roots(path, _home_path_roots()):
        return True
    if _under_roots(path, _data_path_roots()):
        return True
    for root in _GLOBAL_SYSTEM_ROOTS:
        if path == root or path.is_relative_to(root):
            return True
    for part in path.parts:
        if part.lower() in _GLOBAL_DENIED_PARTS:
            return True
    return False


def _global_input_probe(raw_path: str) -> tuple[Path, Path]:
    """把输入路径整理为绝对词法路径并解析真实路径，拒绝盘符与 .. 穿越。"""
    if not isinstance(raw_path, str):
        raise ValueError('路径参数必须是字符串')
    text = raw_path.strip()
    if not text:
        raise ValueError('路径不能为空')
    if '\x00' in text or len(text) > 4096:
        raise ValueError('路径不合法')
    text = text.replace('\\', '/')
    if re.match(r'^[A-Za-z]:', text):
        raise PermissionError('路径不允许使用盘符')
    if not text.startswith('/'):
        text = '/' + text
    else:
        text = '/' + text.lstrip('/')
    if any(part == '..' for part in text.split('/')):
        raise PermissionError('路径不允许包含 ..')
    try:
        lexical = Path(text)
        real = lexical.resolve()
    except (OSError, RuntimeError) as exc:
        raise ValueError('路径解析失败') from exc
    return lexical, real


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


def _line_anchor_range(start_raw: Any, end_raw: Any) -> tuple[int, int]:
    try:
        start = int(start_raw)
    except (TypeError, ValueError):
        start = 1
    start = max(1, start)
    if end_raw is None or end_raw == '':
        return start, start
    try:
        end = int(end_raw)
    except (TypeError, ValueError):
        end = start
    end = max(1, end)
    if end < start:
        start, end = end, start
    return start, end


def split_path_line_anchor(path: Any) -> tuple[str, int | None, int | None]:
    """剥离路径末尾的行号锚点，返回 (纯路径, line_start, line_end)。

    支持 path:12、path:12-34、path:12:5、path#L12、path#L12-L34、path#L12-34；
    不会误伤 Windows 盘符（如 C:\\work\\a.py 或 C:/work/a.py）。
    """
    text = path if isinstance(path, str) else ('' if path is None else str(path))
    if not text:
        return text, None, None
    hash_match = _HASH_LINE_ANCHOR_RE.match(text)
    if hash_match and hash_match.group('base'):
        start, end = _line_anchor_range(hash_match.group('start'), hash_match.group('end'))
        return hash_match.group('base'), start, end
    colon_match = _COLON_LINE_ANCHOR_RE.match(text)
    if colon_match:
        base = colon_match.group('base')
        # 单独的盘符（如 C:12）不是行号锚点。
        if base and not re.fullmatch(r'[A-Za-z]', base):
            start, end = _line_anchor_range(colon_match.group('start'), colon_match.group('end'))
            return base, start, end
    return text, None, None


def _validate_artifact_parts(parts: list[str]) -> None:
    """校验 HOME 相对路径是否命中只读产物白名单，并拒绝隐藏路径段。"""
    if not parts or any(part in ('', '.', '..') for part in parts):
        raise PermissionError('产物路径不合法')
    hidden_indexes: list[int]
    if (len(parts) >= 7 and parts[0] == '.engine-accounts' and parts[1] == 'agy'
            and parts[3] == '.gemini' and parts[4] == 'antigravity-cli' and parts[5] == 'brain'):
        hidden_indexes = [2, *range(6, len(parts))]
    elif (len(parts) >= 4 and parts[0] == '.gemini'
          and parts[1] == 'antigravity-cli' and parts[2] == 'brain'):
        hidden_indexes = list(range(3, len(parts)))
    elif (len(parts) >= 5 and parts[0] == '.engine-accounts'
          and parts[3] in ('artifacts', 'screenshots')):
        hidden_indexes = [1, 2, *range(4, len(parts))]
    else:
        raise PermissionError('产物路径不在允许的只读白名单内')
    for index in hidden_indexes:
        if parts[index].startswith('.'):
            raise PermissionError('产物路径不允许包含隐藏文件或目录')


def resolve_artifact_file(rel_path: str) -> tuple[Path, str]:
    """严格校验 HOME_DIR 下只读产物白名单，返回 (real_target, HOME 相对 POSIX 路径)。

    仅允许 AGY brain 与引擎 artifacts/screenshots 白名单目录内的普通文件；
    隐藏路径段、'..'、敏感文件、软链逃逸与目录/缺失目标均被明确区分。
    """
    if not isinstance(rel_path, str):
        raise ValueError('路径参数必须是字符串')
    text = rel_path.strip()
    if not text or '\x00' in text or len(text) > 4096:
        raise ValueError('路径不合法')
    text = text.replace('\\', '/')
    home = Path(HOME_DIR)
    try:
        real_home = home.resolve()
    except (OSError, RuntimeError) as exc:
        raise PermissionError('产物根目录不可用') from exc

    raw_name = ''
    if text.startswith('/'):
        raw_path = Path(text)
        if any(part == '..' for part in raw_path.parts):
            raise PermissionError('产物路径不允许包含 ..')
        lexical_parts: list[str] | None = None
        for root in (home, real_home):
            try:
                lexical_parts = list(raw_path.relative_to(root).parts)
                break
            except ValueError:
                continue
        if lexical_parts is not None:
            _validate_artifact_parts(lexical_parts)
        try:
            target = raw_path.resolve()
        except (OSError, RuntimeError) as exc:
            raise PermissionError('产物路径解析失败') from exc
        raw_name = raw_path.name
    else:
        if re.match(r'^[A-Za-z]:', text):
            raise PermissionError('产物路径不允许使用盘符')
        parts: list[str] = []
        for part in text.split('/'):
            if part in ('', '.'):
                continue
            if part == '..':
                raise PermissionError('产物路径不允许包含 ..')
            parts.append(part)
        if not parts:
            raise ValueError('路径不能为空')
        _validate_artifact_parts(parts)
        raw_name = parts[-1]
        try:
            target = real_home.joinpath(*parts).resolve()
        except (OSError, RuntimeError) as exc:
            raise PermissionError('产物路径解析失败') from exc

    try:
        rel_parts = list(target.relative_to(real_home).parts)
    except ValueError as exc:
        raise PermissionError('产物路径越界，不在只读白名单内') from exc
    _validate_artifact_parts(rel_parts)
    if _sensitive_name(raw_name) or _sensitive_name(target.name):
        raise PermissionError('该文件属于敏感文件，禁止访问')
    if target.is_dir():
        raise ValueError('目标路径是目录，无法在线预览')
    if not target.exists():
        raise FileNotFoundError('文件不存在')
    if not target.is_file():
        raise PermissionError('目标不是普通文件，禁止访问')
    rel_posix = target.relative_to(real_home).as_posix()
    return target, rel_posix


def resolve_global_readonly_file(raw_path: str, *, require_exists: bool = True) -> tuple[Path, str]:
    """校验工作区外普通非敏感文件，返回 (real_target, 绝对 POSIX 路径)。

    词法路径与 resolve() 真实路径做双重敏感黑名单校验：拒绝根目录、系统与数据
    敏感根、HOME_DIR、任意层级敏感目录段、密钥/.env/数据库等敏感文件名；软链
    逃逸到敏感目标同样被拒绝。目录抛 ValueError，缺失抛 FileNotFoundError，
    非普通文件与越权/敏感命中抛 PermissionError。
    """
    lexical, target = _global_input_probe(raw_path)
    if _global_path_denied(lexical) or _global_path_denied(target):
        raise PermissionError('该路径属于敏感路径或目录，禁止访问')
    if _global_sensitive_name(lexical.name) or _global_sensitive_name(target.name):
        raise PermissionError('该文件属于敏感文件，禁止访问')
    if target.is_dir():
        raise ValueError('目标路径是目录，无法在线预览')
    if require_exists:
        if not target.exists():
            raise FileNotFoundError('文件不存在')
        if not target.is_file():
            raise PermissionError('目标不是普通文件，禁止访问')
    return target, target.as_posix()


def _global_readonly_location(base_path: str, line_start: int | None,
                              line_end: int | None,
                              require_exists: bool = True) -> dict[str, Any]:
    target, rel = resolve_global_readonly_file(base_path, require_exists=require_exists)
    return {
        'scope': 'global_readonly', 'readonly': True, 'workspace_root': None,
        'workspace_dir': GLOBAL_READONLY_WORKSPACE_TOKEN, 'target': target,
        'rel_path': rel, 'full_path': str(target), 'name': target.name,
        'is_dir': False, 'line_start': line_start, 'line_end': line_end,
    }


def _artifact_location(base_path: str, line_start: int | None,
                       line_end: int | None) -> dict[str, Any]:
    target, rel = resolve_artifact_file(base_path)
    return {
        'scope': 'artifact', 'readonly': True, 'workspace_root': None,
        'workspace_dir': ARTIFACT_WORKSPACE_TOKEN, 'target': target,
        'rel_path': rel, 'full_path': str(target), 'name': target.name,
        'is_dir': False, 'line_start': line_start, 'line_end': line_end,
    }


def _workspace_location(ws: Path, target: Path, rel: str, scope: str,
                        line_start: int | None, line_end: int | None) -> dict[str, Any]:
    return {
        'scope': scope, 'readonly': False, 'workspace_root': ws,
        'workspace_dir': str(ws), 'target': target, 'rel_path': rel,
        'full_path': str(target), 'name': target.name, 'is_dir': False,
        'line_start': line_start, 'line_end': line_end,
    }


def normalize_local_file_input(raw_path: Any) -> str:
    """规范化本地图片/文件输入：剥离 <>、file:// 前缀与 #fragment。"""
    text = raw_path if isinstance(raw_path, str) else ('' if raw_path is None else str(raw_path))
    text = text.strip().strip('<>').strip()
    if text.lower().startswith('file://'):
        text = unquote(text[len('file://'):])
    return text.split('#', 1)[0].strip()


def resolve_authorized_readonly_file(
    raw_path: str,
    workspace_dir: str | None,
    allowed_workspaces: list[dict[str, Any]] | None,
    require_exists: bool = True,
    *,
    strict: bool = True,
    allow_artifact: bool = True,
    allow_global_readonly: bool = True,
) -> dict[str, Any]:
    """统一只读文件授权解析入口。

    依次处理：当前工作区绝对/相对路径 -> 跨已授权工作区只读兜底 ->
    __artifact__（HOME_DIR 下 brain/artifacts/screenshots）只读白名单 ->
    __global_readonly__（工作区外普通非敏感文件）全局只读。
    所有分支均做 realpath 边界复核，拒绝目录穿越、软链逃逸、敏感文件/目录；
    HOME_DIR 下目标只走产物白名单，绝不跌落到全局只读通道；
    越权/敏感抛 PermissionError，缺失抛 FileNotFoundError，目录抛 ValueError。
    """
    allowed_workspaces = allowed_workspaces or ()
    base_path, line_start, line_end = split_path_line_anchor(raw_path)
    if workspace_dir == ARTIFACT_WORKSPACE_TOKEN:
        if not allow_artifact:
            raise PermissionError('产物路径不在允许的只读白名单内')
        return _artifact_location(base_path, line_start, line_end)
    if workspace_dir == GLOBAL_READONLY_WORKSPACE_TOKEN:
        if not allow_global_readonly:
            raise PermissionError('全局只读预览未开启')
        lexical, real = _global_input_probe(base_path)
        if (_under_roots(lexical, _home_path_roots())
                or _under_roots(real, _home_path_roots())):
            if not allow_artifact:
                raise PermissionError('产物路径不在允许的只读白名单内')
            return _artifact_location(base_path, line_start, line_end)
        return _global_readonly_location(
            base_path, line_start, line_end, require_exists=require_exists,
        )
    if not isinstance(base_path, str):
        raise ValueError('路径参数必须是字符串')
    ws = resolve_allowed_workspace(workspace_dir, allowed_workspaces)

    if base_path.startswith('/'):
        try:
            real = Path(base_path).resolve()
        except (OSError, RuntimeError) as exc:
            raise ValueError('路径解析失败') from exc
        candidates: list[Path] = [ws]
        others: list[Path] = []
        for item in allowed_workspaces or ():
            raw = item.get('path') if isinstance(item, dict) else item
            if not raw:
                continue
            try:
                other = resolve_allowed_workspace(str(raw), allowed_workspaces or ())
            except Exception:
                continue
            if other != ws and other not in others:
                others.append(other)
        others.sort(key=lambda path: len(path.parts), reverse=True)
        candidates.extend(others)
        matched_ws: Path | None = None
        for candidate in candidates:
            if _inside(real, candidate):
                matched_ws = candidate
                break
        if matched_ws is None:
            lexical = Path(base_path)
            if (_under_roots(lexical, _home_path_roots())
                    or _under_roots(real, _home_path_roots())):
                # HOME_DIR 下目标只能命中产物白名单，未命中一律按越权拒绝
                if not allow_artifact:
                    raise PermissionError('产物路径不在允许的只读白名单内')
                return _artifact_location(base_path, line_start, line_end)
            # 词法路径仍在已授权工作区内但真实路径已逃逸，按软链逃逸直接拒绝
            if any(_inside(lexical, candidate) for candidate in candidates):
                raise PermissionError('路径越界或指向工作区外')
            if allow_global_readonly:
                return _global_readonly_location(
                    base_path, line_start, line_end, require_exists=require_exists,
                )
            if strict:
                raise PermissionError('路径越界或指向工作区外')
            raise ValueError('路径越界或指向工作区外')
        ws = matched_ws
        try:
            rel = real.relative_to(ws).as_posix()
        except ValueError as exc:
            raise ValueError('路径越界或指向工作区外') from exc
        if rel == '':
            if real.is_dir():
                raise ValueError('目标路径是目录，无法在线预览')
            if strict:
                raise PermissionError('路径越界或指向工作区外')
            raise ValueError('路径越界或指向工作区外')
        try:
            rel = _norm_rel(rel, allow_empty=False)
        except ValueError as exc:
            if strict:
                raise PermissionError(str(exc)) from exc
            raise
        target = real
        if (_sensitive_name(PurePosixPath(rel).name) or _sensitive_name(target.name)
                or _sensitive_path(target)):
            message = '该文件属于敏感文件，禁止访问'
            if strict:
                raise PermissionError(message)
            raise ValueError(message)
        scope = 'workspace'
    else:
        try:
            rel = _norm_rel(base_path, allow_empty=False)
            target = _resolve_rel(ws, rel)
        except ValueError as exc:
            if strict:
                message = str(exc)
                if '不能为空' in message or '必须是字符串' in message:
                    raise
                raise PermissionError(message) from exc
            raise
        if _sensitive_name(PurePosixPath(rel).name) or _sensitive_name(target.name):
            message = '该文件属于敏感文件，禁止访问'
            if strict:
                raise PermissionError(message)
            raise ValueError(message)
        scope = 'workspace'

    if target.is_dir():
        raise ValueError('目标路径是目录，无法在线预览')
    if require_exists and not target.is_file():
        raise FileNotFoundError('文件不存在')
    return _workspace_location(ws, target, rel, scope, line_start, line_end)


def resolve_preview_location(raw_workspace: str | None, raw_path: str,
                             allowed_workspaces: list[dict[str, Any]],
                             require_exists: bool = True) -> dict[str, Any]:
    """三层解析预览目标：当前工作区 -> 跨已授权工作区兜底 -> 只读产物白名单。

    返回包含 scope/readonly/workspace_dir/rel_path/full_path/line_start/line_end 的定位信息。
    越界/敏感/隐藏路径抛 PermissionError，缺失抛 FileNotFoundError，目录抛 ValueError。
    """
    return resolve_authorized_readonly_file(
        raw_path, raw_workspace, allowed_workspaces,
        require_exists=require_exists, strict=True,
    )


def resolve_preview_target(raw_workspace: str | None, rel_path: str,
                           allowed_workspaces: list[dict[str, Any]],
                           require_exists: bool = True) -> tuple[Path, Path, str]:
    """校验工作区与路径（含只读产物作用域），返回 (workspace_root, target_path, rel_path)。"""
    info = resolve_authorized_readonly_file(
        rel_path, raw_workspace, allowed_workspaces,
        require_exists=require_exists, strict=False,
    )
    ws_root = info['workspace_root']
    if ws_root is None:
        if info.get('scope') == 'global_readonly':
            ws_root = info['target'].parent
        else:
            ws_root = Path(HOME_DIR).resolve()
    return ws_root, info['target'], info['rel_path']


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
    # 虚拟只读作用域不允许枚举目录树，只支持已注册工作区
    if raw_workspace in (ARTIFACT_WORKSPACE_TOKEN, GLOBAL_READONLY_WORKSPACE_TOKEN):
        raise PermissionError('只读作用域不允许浏览目录树')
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
    info = resolve_authorized_readonly_file(rel_path, raw_workspace, allowed_workspaces, strict=False)
    target, rel = info['target'], info['rel_path']
    kind, language = classify_preview_kind(target)
    result = _fingerprint(target, rel, kind, language)
    result.update(
        readonly=info['readonly'], scope=info['scope'], full_path=info['full_path'],
        line_start=info['line_start'], line_end=info['line_end'],
    )
    if info['readonly']:
        result['editable'] = False
    return result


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
    info = resolve_authorized_readonly_file(rel_path, raw_workspace, allowed_workspaces, strict=False)
    target, rel = info['target'], info['rel_path']
    kind, language = classify_preview_kind(target)
    st = target.stat()
    result: dict[str, Any] = {
        'rel_path': rel, 'name': PurePosixPath(rel).name, 'kind': kind,
        'language': language, 'size': st.st_size, 'mtime_ns': st.st_mtime_ns,
        'etag': _etag(rel, st), 'readonly': info['readonly'], 'scope': info['scope'],
        'full_path': info['full_path'],
        'editable': (not info['readonly']) and kind in _SAVE_KINDS,
        'line_start': info['line_start'], 'line_end': info['line_end'],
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
    if raw_workspace in (ARTIFACT_WORKSPACE_TOKEN, GLOBAL_READONLY_WORKSPACE_TOKEN):
        raise PermissionError('只读文件禁止修改')
    info = resolve_authorized_readonly_file(rel_path, raw_workspace, allowed_workspaces, strict=False)
    if info['readonly']:
        raise PermissionError('只读文件禁止修改')
    target, rel = info['target'], info['rel_path']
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
    info = resolve_authorized_readonly_file(rel_path, raw_workspace, allowed_workspaces, strict=False)
    target = info['target']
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
    if raw_workspace in (ARTIFACT_WORKSPACE_TOKEN, GLOBAL_READONLY_WORKSPACE_TOKEN):
        return {'commits': [], 'readonly': True}
    info = resolve_authorized_readonly_file(rel_path, raw_workspace, allowed_workspaces, strict=False)
    if info['readonly']:
        return {'commits': [], 'readonly': True}
    ws, target, rel = info['workspace_root'], info['target'], info['rel_path']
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
    if raw_workspace in (ARTIFACT_WORKSPACE_TOKEN, GLOBAL_READONLY_WORKSPACE_TOKEN):
        raise PermissionError('只读文件不支持查看历史版本')
    info = resolve_authorized_readonly_file(rel_path, raw_workspace, allowed_workspaces, strict=False)
    if info['readonly']:
        raise PermissionError('只读文件不支持查看历史版本')
    ws, target, rel = info['workspace_root'], info['target'], info['rel_path']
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


# ---------------------------------------------------------------------------
# 浏览器实时预览快照存储与事件桥接
# ---------------------------------------------------------------------------

BROWSER_PREVIEW_MAX_SNAPSHOTS = 10
BROWSER_PREVIEW_MAX_CONSOLE_ITEMS = 20
BROWSER_PREVIEW_MAX_NETWORK_ITEMS = 20

# 单个 thread_id 严格限制字符集，杜绝路径穿越与特殊路径片段
_BROWSER_THREAD_RE = re.compile(r'^[A-Za-z0-9_-]{1,64}$')
# 图片文件名仅允许安全字符与白名单后缀，禁止斜杠、反斜杠与 .. 片段
_BROWSER_FILE_RE = re.compile(
    r'^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:png|jpe?g|webp)$', re.IGNORECASE)
_BROWSER_IMAGE_SUFFIXES = frozenset({'.png', '.jpg', '.jpeg', '.webp'})
_BROWSER_MEDIA_TYPES = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
}
_BROWSER_MAX_IMAGE_BYTES = 20 * 1024 * 1024
_BROWSER_MAX_URL_CHARS = 2048
_BROWSER_MAX_TITLE_CHARS = 300
_BROWSER_MAX_MESSAGE_CHARS = 1000
_BROWSER_MAX_SOURCE_CHARS = 500
_BROWSER_MAX_ERROR_CHARS = 1000
_BROWSER_VIEWPORT_LABELS = frozenset({'desktop', 'ipad', 'mobile'})


def _validate_browser_thread_id(thread_id: Any) -> str:
    """校验 thread_id 字符集，非法即抛 ValueError。"""
    if not isinstance(thread_id, str) or not _BROWSER_THREAD_RE.fullmatch(thread_id):
        raise ValueError('非法的 thread_id')
    return thread_id


def _browser_clip_str(value: Any, limit: int) -> str:
    """把任意值转为字符串并截断到指定长度。"""
    if value is None:
        return ''
    text = value if isinstance(value, str) else str(value)
    return text[:limit]


def _browser_safe_int(value: Any, default: int = 0, low: int = 0, high: int = 100000) -> int:
    """安全解析整数并夹紧范围。"""
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(number, high))


def _normalize_browser_viewport(viewport: Any) -> dict[str, Any]:
    """规范化视口信息为 {width, height, label}，label 仅限 desktop/ipad/mobile。"""
    source = viewport if isinstance(viewport, dict) else {}
    width = _browser_safe_int(source.get('width'), 0, 0, 100000)
    height = _browser_safe_int(source.get('height'), 0, 0, 100000)
    raw_label = source.get('label')
    label = raw_label.strip().lower() if isinstance(raw_label, str) else ''
    if label == 'tablet':
        label = 'ipad'
    elif label == 'phone':
        label = 'mobile'
    if label not in _BROWSER_VIEWPORT_LABELS:
        # 未显式提供合法标签时按宽度推断，宽度未知默认桌面
        if width and width <= 480:
            label = 'mobile'
        elif width and width <= 1100:
            label = 'ipad'
        else:
            label = 'desktop'
    return {'width': width, 'height': height, 'label': label}


def _browser_norm_ts(value: Any) -> Any:
    """保留时间戳的数值或短字符串形态，避免超长内容写入 manifest。"""
    if value is None:
        return 0
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, (int, float)):
        return value
    return _browser_clip_str(value, 64)


def _normalize_console_errors(items: Any) -> list[dict[str, Any]]:
    """规范化 Console error/warning，仅保留最近 20 条并做长度保护。"""
    if not isinstance(items, (list, tuple)):
        return []
    normalized: list[dict[str, Any]] = []
    for raw in items:
        if isinstance(raw, str):
            entry: dict[str, Any] = {'level': 'error', 'message': raw, 'source': '', 'ts': 0}
        elif isinstance(raw, dict):
            raw_level = raw.get('level')
            level = str(raw_level).strip().lower() if raw_level is not None else 'error'
            if level == 'warn':
                level = 'warning'
            if level not in ('error', 'warning'):
                continue
            entry = {
                'level': level,
                'message': raw.get('message', raw.get('text', '')),
                'source': raw.get('source', ''),
                'ts': raw.get('ts', 0),
            }
        else:
            continue
        normalized.append({
            'level': entry['level'],
            'message': _browser_clip_str(entry['message'], _BROWSER_MAX_MESSAGE_CHARS),
            'source': _browser_clip_str(entry['source'], _BROWSER_MAX_SOURCE_CHARS),
            'ts': _browser_norm_ts(entry['ts']),
        })
    return normalized[-BROWSER_PREVIEW_MAX_CONSOLE_ITEMS:]


def _normalize_network_failures(items: Any) -> list[dict[str, Any]]:
    """规范化失败网络请求摘要，仅保留最近 20 条并做长度保护。"""
    if not isinstance(items, (list, tuple)):
        return []
    normalized: list[dict[str, Any]] = []
    for raw in items:
        if not isinstance(raw, dict):
            continue
        status_raw = raw.get('status')
        status: int | None
        if status_raw is None or status_raw == '':
            status = None
        else:
            try:
                status = int(status_raw)
            except (TypeError, ValueError):
                status = None
        normalized.append({
            'url': _browser_clip_str(raw.get('url'), _BROWSER_MAX_URL_CHARS),
            'method': _browser_clip_str(raw.get('method'), 16).upper(),
            'status': status,
            'error': _browser_clip_str(raw.get('error'), _BROWSER_MAX_ERROR_CHARS),
            'ts': _browser_norm_ts(raw.get('ts')),
        })
    return normalized[-BROWSER_PREVIEW_MAX_NETWORK_ITEMS:]


def _browser_atomic_write_bytes(target: Path, data: bytes) -> None:
    """同目录临时文件 + os.replace 原子写入二进制文件。"""
    temp = target.parent / f'.{target.name}.{uuid.uuid4().hex}.tmp'
    try:
        with open(temp, 'xb') as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.chmod(temp, 0o600)
        except OSError:
            pass
        os.replace(temp, target)
        _sync_directory(target.parent)
    finally:
        temp.unlink(missing_ok=True)


def _browser_atomic_write_json(target: Path, payload: dict[str, Any]) -> None:
    """将 manifest 以 UTF-8 JSON 原子替换写入。"""
    data = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    _browser_atomic_write_bytes(target, data)


class BrowserPreviewStore:
    """按会话保存最近一次浏览器观察快照与最近 10 条历史记录。

    - 不启动任何常驻无头浏览器进程，仅按需落盘调用方提供的截图；
    - 每个 thread_id 独占一个子目录，所有文件访问均做字符集与 realpath 校验；
    - 超出上限时立即删除最旧快照的磁盘图片，并清理目录中的孤立旧图。
    """

    def __init__(self, root_dir: str | os.PathLike[str] | None = None) -> None:
        self.root_dir = (Path(root_dir).expanduser() if root_dir is not None
                         else DATA_DIR / 'browser_preview').resolve()
        self._lock = threading.RLock()

    def _thread_dir(self, thread_id: str) -> Path:
        """返回会话快照目录（调用前会校验 thread_id）。"""
        safe_id = _validate_browser_thread_id(thread_id)
        return self.root_dir / safe_id

    def _manifest_path(self, thread_dir: Path) -> Path:
        return thread_dir / 'manifest.json'

    def _load_snapshots(self, thread_dir: Path) -> list[dict[str, Any]]:
        """读取 manifest；文件不存在或损坏时按空历史处理。"""
        manifest = self._manifest_path(thread_dir)
        try:
            raw = manifest.read_text(encoding='utf-8')
            payload = json.loads(raw)
        except (OSError, ValueError, TypeError):
            return []
        items = payload.get('snapshots') if isinstance(payload, dict) else None
        if not isinstance(items, list):
            return []
        snapshots: list[dict[str, Any]] = []
        for item in items:
            if isinstance(item, dict) and isinstance(item.get('snapshot_id'), str):
                snapshots.append(item)
        return snapshots

    def _save_snapshots(self, thread_id: str, thread_dir: Path,
                        snapshots: list[dict[str, Any]]) -> None:
        """原子写入会话 manifest。"""
        payload = {
            'thread_id': thread_id,
            'updated_at': int(time.time()),
            'snapshots': snapshots,
        }
        _browser_atomic_write_json(self._manifest_path(thread_dir), payload)

    def _cleanup_files(self, thread_dir: Path, snapshots: list[dict[str, Any]]) -> None:
        """删除不在保留清单内的旧图片与孤立图片文件。"""
        referenced: set[str] = set()
        for item in snapshots:
            for key in ('image_filename', 'thumb_filename'):
                name = item.get(key)
                if isinstance(name, str) and name:
                    referenced.add(name)
        try:
            entries = list(thread_dir.iterdir())
        except OSError:
            return
        for entry in entries:
            name = entry.name
            if name in referenced:
                continue
            is_image = entry.suffix.lower() in _BROWSER_IMAGE_SUFFIXES
            is_temp = name.startswith('.') and name.endswith('.tmp')
            if not (is_image or is_temp):
                continue
            try:
                if entry.is_dir():
                    continue
                entry.unlink(missing_ok=True)
            except OSError:
                continue

    def _create_thumbnail(self, image_path: Path, thumb_path: Path) -> bool:
        """尽力生成缩略图；Pillow 不可用或图片无法解析时回退为原图。"""
        try:
            from PIL import Image
        except Exception:
            return False
        temp = thumb_path.parent / f'.{thumb_path.name}.{uuid.uuid4().hex}.tmp'
        try:
            with Image.open(image_path) as image:
                image.thumbnail((480, 480))
                if image.mode not in ('RGB', 'RGBA'):
                    image = image.convert('RGBA')
                image.save(temp, format='PNG')
            os.replace(temp, thumb_path)
            return True
        except Exception:
            return False
        finally:
            try:
                temp.unlink(missing_ok=True)
            except OSError:
                pass

    @staticmethod
    def _normalize_ext(image_ext: Any, source_path: Path | None = None) -> str:
        """规范化图片后缀；给定源文件时优先沿用其白名单后缀。"""
        if source_path is not None and source_path.suffix.lower() in _BROWSER_IMAGE_SUFFIXES:
            return source_path.suffix.lower().lstrip('.')
        ext = str(image_ext or 'png').strip().lower().lstrip('.')
        if ext not in ('png', 'jpg', 'jpeg', 'webp'):
            raise ValueError('不支持的图片格式')
        return ext

    def record_snapshot(
        self,
        thread_id: str,
        *,
        url: str = '',
        title: str = '',
        viewport: dict[str, Any] | None = None,
        image_bytes: bytes | bytearray | None = None,
        image_path: str | os.PathLike[str] | None = None,
        image_ext: str = 'png',
        console_errors: list[dict[str, Any]] | None = None,
        network_failures: list[dict[str, Any]] | None = None,
        ts: int | float | str | None = None,
        broadcast_fn: Any = None,
    ) -> dict[str, Any]:
        """记录一次浏览器观察快照并返回轻量元信息（绝不包含 Base64 图片数据）。"""
        safe_id = _validate_browser_thread_id(thread_id)
        if ts is None:
            created_at = int(time.time())
        else:
            try:
                created_at = int(float(ts))
            except (TypeError, ValueError, OverflowError) as exc:
                raise ValueError('ts 不合法') from exc

        # 读取图片内容：支持直接字节或本机截图路径
        data: bytes | None = None
        source_path: Path | None = None
        if image_bytes is not None:
            if not isinstance(image_bytes, (bytes, bytearray)):
                raise ValueError('image_bytes 必须是字节数据')
            data = bytes(image_bytes)
        elif image_path is not None:
            source_path = Path(image_path).expanduser()
            if not source_path.is_file():
                raise ValueError('截图文件不存在或不是普通文件')
            try:
                size = source_path.stat().st_size
            except OSError as exc:
                raise ValueError('截图文件无法读取') from exc
            if size > _BROWSER_MAX_IMAGE_BYTES:
                raise ValueError('截图文件过大')
            try:
                with source_path.open('rb') as handle:
                    data = handle.read(_BROWSER_MAX_IMAGE_BYTES + 1)
            except OSError as exc:
                raise ValueError('截图文件无法读取') from exc
            if len(data) > _BROWSER_MAX_IMAGE_BYTES:
                raise ValueError('截图文件过大')
        if data is not None and len(data) > _BROWSER_MAX_IMAGE_BYTES:
            raise ValueError('截图文件过大')
        ext = self._normalize_ext(image_ext, source_path) if data is not None else 'png'

        clean_url = _browser_clip_str(url, _BROWSER_MAX_URL_CHARS)
        clean_title = _browser_clip_str(title, _BROWSER_MAX_TITLE_CHARS)
        clean_viewport = _normalize_browser_viewport(viewport)
        clean_console = _normalize_console_errors(console_errors)
        clean_network = _normalize_network_failures(network_failures)

        snapshot_id = f'{uuid.uuid4().hex[:12]}-{int(time.time() * 1000)}'
        with self._lock:
            thread_dir = self._thread_dir(safe_id)
            thread_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            snapshots = self._load_snapshots(thread_dir)

            image_filename = ''
            thumb_filename = ''
            image_url = ''
            thumb_url = ''
            if data is not None:
                image_filename = f'{snapshot_id}.{ext}'
                image_file = thread_dir / image_filename
                _browser_atomic_write_bytes(image_file, data)
                thumb_name = f'{snapshot_id}.thumb.png'
                if self._create_thumbnail(image_file, thread_dir / thumb_name):
                    thumb_filename = thumb_name
                image_url = f'/api/browser-preview/{safe_id}/image/{image_filename}'
                thumb_url = (f'/api/browser-preview/{safe_id}/image/{thumb_filename}'
                             if thumb_filename else image_url)

            meta: dict[str, Any] = {
                'snapshot_id': snapshot_id,
                'thread_id': safe_id,
                'url': clean_url,
                'title': clean_title,
                'viewport': clean_viewport,
                'image_filename': image_filename,
                'thumb_filename': thumb_filename,
                'image_url': image_url,
                'thumb_url': thumb_url,
                'created_at': created_at,
                'console_errors': clean_console,
                'network_failures': clean_network,
                'history_count': 0,
            }
            snapshots.append(meta)
            # 仅保留最近 10 条，超出部分立即裁掉并清理对应磁盘文件
            if len(snapshots) > BROWSER_PREVIEW_MAX_SNAPSHOTS:
                snapshots = snapshots[-BROWSER_PREVIEW_MAX_SNAPSHOTS:]
            for item in snapshots:
                item['history_count'] = len(snapshots)
            self._save_snapshots(safe_id, thread_dir, snapshots)
            self._cleanup_files(thread_dir, snapshots)

            result = copy.deepcopy(meta)
            result['history_count'] = len(snapshots)

        if broadcast_fn is not None:
            event = {
                'type': 'browser_preview_update',
                'thread_id': safe_id,
                'snapshot': copy.deepcopy(result),
            }
            try:
                broadcast_fn(safe_id, event)
            except Exception:
                # 广播失败不影响快照已落盘的结果
                pass
        return result

    def get_latest_snapshot(self, thread_id: str) -> dict[str, Any] | None:
        """返回该会话最新一条快照元信息，无记录时返回 None。"""
        safe_id = _validate_browser_thread_id(thread_id)
        with self._lock:
            thread_dir = self._thread_dir(safe_id)
            snapshots = self._load_snapshots(thread_dir)
            if not snapshots:
                return None
            result = copy.deepcopy(snapshots[-1])
            result['history_count'] = len(snapshots)
            return result

    def list_snapshots(self, thread_id: str) -> list[dict[str, Any]]:
        """返回该会话最近快照历史（按时间从新到旧）。"""
        safe_id = _validate_browser_thread_id(thread_id)
        with self._lock:
            thread_dir = self._thread_dir(safe_id)
            snapshots = self._load_snapshots(thread_dir)
            history: list[dict[str, Any]] = []
            for item in reversed(snapshots):
                entry = copy.deepcopy(item)
                entry['history_count'] = len(snapshots)
                history.append(entry)
            return history

    def resolve_image_file(self, thread_id: str, filename: str) -> Path:
        """解析会话快照图片路径，严格 realpath 校验防路径穿越与软链逃逸。"""
        safe_id = _validate_browser_thread_id(thread_id)
        if (not isinstance(filename, str) or not filename
                or '\x00' in filename or not _BROWSER_FILE_RE.fullmatch(filename)):
            raise ValueError('非法的图片文件名')
        thread_dir = self._thread_dir(safe_id)
        if not thread_dir.is_dir():
            raise FileNotFoundError('图片不存在')
        raw_candidate = thread_dir / filename
        if raw_candidate.is_symlink():
            raise ValueError('图片路径不允许为软链')
        try:
            real_dir = thread_dir.resolve()
            real_candidate = raw_candidate.resolve()
        except (OSError, RuntimeError) as exc:
            raise ValueError('图片路径解析失败') from exc
        if (not _inside(real_candidate, real_dir)
                or real_candidate.parent != real_dir
                or real_candidate.suffix.lower() not in _BROWSER_IMAGE_SUFFIXES):
            raise ValueError('图片路径越界')
        if not real_candidate.is_file():
            raise FileNotFoundError('图片不存在')
        return real_candidate

    def clear_thread_snapshots(self, thread_id: str) -> int:
        """清空该会话的全部快照与磁盘文件，返回被清理的快照条数。"""
        safe_id = _validate_browser_thread_id(thread_id)
        with self._lock:
            thread_dir = self._thread_dir(safe_id)
            snapshots = self._load_snapshots(thread_dir)
            if thread_dir.exists():
                # 再次确认目录位于存储根目录内
                real_root = self.root_dir.resolve()
                try:
                    real_dir = thread_dir.resolve()
                except (OSError, RuntimeError) as exc:
                    raise ValueError('快照目录解析失败') from exc
                if not _inside(real_dir, real_root) or real_dir == real_root:
                    raise ValueError('快照目录越界')
                shutil.rmtree(thread_dir, ignore_errors=True)
            return len(snapshots)


def register_browser_preview_routes(app: FastAPI, store: BrowserPreviewStore,
                                    *, broadcast_fn: Any = None) -> None:
    """注册浏览器预览查询、快照上报、安全图片读取与清理路由。"""
    active_store = store if store is not None else BrowserPreviewStore()

    async def _json_object(request: Request) -> dict[str, Any]:
        try:
            value = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail='请求体必须是有效 JSON') from exc
        if not isinstance(value, dict):
            raise HTTPException(status_code=400, detail='请求体必须是 JSON 对象')
        return value

    @app.get('/api/browser-preview/{thread_id}')
    async def get_browser_preview(thread_id: str) -> dict[str, Any]:
        try:
            latest = active_store.get_latest_snapshot(thread_id)
            history = active_store.list_snapshots(thread_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {'latest': latest, 'history': history}

    @app.post('/api/browser-preview/{thread_id}/snapshot')
    async def post_browser_preview_snapshot(thread_id: str, request: Request) -> dict[str, Any]:
        try:
            _validate_browser_thread_id(thread_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        payload = await _json_object(request)
        image_bytes: bytes | None = None
        image_ext = payload.get('image_ext') or 'png'
        image_base64 = payload.get('image_base64')
        image_path = payload.get('image_path')
        if isinstance(image_base64, str) and image_base64.strip():
            encoded = image_base64.strip()
            if encoded.startswith('data:'):
                header, sep, encoded = encoded.partition(',')
                if not sep:
                    raise HTTPException(status_code=400, detail='image_base64 数据格式错误')
                mime = header[5:].split(';', 1)[0].strip().lower()
                mime_ext = {'image/png': 'png', 'image/jpeg': 'jpg',
                            'image/webp': 'webp'}.get(mime)
                if mime_ext and not payload.get('image_ext'):
                    image_ext = mime_ext
            try:
                image_bytes = base64.b64decode(encoded, validate=True)
            except Exception as exc:
                raise HTTPException(status_code=400, detail='image_base64 解码失败') from exc
        elif image_base64 is not None and not isinstance(image_base64, str):
            raise HTTPException(status_code=400, detail='image_base64 必须是字符串')
        try:
            snapshot = active_store.record_snapshot(
                thread_id,
                url=payload.get('url') or '',
                title=payload.get('title') or '',
                viewport=payload.get('viewport'),
                image_bytes=image_bytes,
                image_path=image_path if image_bytes is None else None,
                image_ext=image_ext,
                console_errors=payload.get('console_errors'),
                network_failures=payload.get('network_failures'),
                ts=payload.get('ts'),
                broadcast_fn=broadcast_fn,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return snapshot

    @app.get('/api/browser-preview/{thread_id}/image/{filename}')
    async def get_browser_preview_image(thread_id: str, filename: str) -> FileResponse:
        try:
            path = active_store.resolve_image_file(thread_id, filename)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        media_type = _BROWSER_MEDIA_TYPES.get(path.suffix.lower(), 'application/octet-stream')
        headers = {
            'Cache-Control': 'private, max-age=300',
            'X-Content-Type-Options': 'nosniff',
        }
        return FileResponse(path, media_type=media_type, headers=headers)

    @app.delete('/api/browser-preview/{thread_id}')
    async def delete_browser_preview(thread_id: str) -> dict[str, Any]:
        try:
            deleted = active_store.clear_thread_snapshots(thread_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {'thread_id': thread_id, 'deleted': deleted}
