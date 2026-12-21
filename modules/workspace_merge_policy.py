"""项目级隔离与融合策略中心。

集中管理每个工作区的隔离模式、冲突裁决策略、跳过/纳入目录、自定义高风险
路径模式与验测命令，并负责探测多语言工程特征与读写项目根目录策略文件。
"""
from __future__ import annotations

import copy
import fnmatch
import json
import os
import re
import stat
from pathlib import Path
from typing import Any

# 数据库设置键与项目根目录策略文件名。
WORKSPACE_MERGE_POLICIES_KEY = 'workspace_merge_policies'
PROJECT_POLICY_FILENAME = '.crewdeck-merge.json'
PROJECT_POLICY_MAX_BYTES = 64 * 1024

# 支持的隔离模式、冲突裁决策略与默认值。
ISOLATION_MODES = ('off', 'auto_merge')
CONFLICT_POLICIES = ('auto_last_intent', 'auto_compat_only', 'manual')
DEFAULT_ISOLATION_MODE = 'auto_merge'
DEFAULT_CONFLICT_POLICY = 'auto_last_intent'
DEFAULT_ISOLATE_MAIN_TURNS = True

# 防止单个项目配置滥用：限制列表条目数量与单条长度。
MAX_POLICY_VERIFY_CMDS = 20
MAX_POLICY_HIGH_RISK_PATTERNS = 100
MAX_POLICY_DIRS = 64
MAX_POLICY_DIR_LENGTH = 256
MAX_POLICY_PATTERN_LENGTH = 256
MAX_POLICY_VERIFY_CMD_LENGTH = 2000

# 各语言生态的重型/构建目录与工程清单文件定义。
_NODE_MANIFESTS = ('package.json', 'tsconfig.json', 'jsconfig.json')
_NODE_MANIFEST_GLOBS = ('vite.config.*', 'next.config.*')
_NODE_HEAVY = ('node_modules', '.next', '.nuxt', '.turbo', 'dist', 'build')
_PYTHON_MANIFESTS = ('pyproject.toml', 'setup.py', 'setup.cfg', 'pytest.ini')
_PYTHON_HEAVY = ('__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache')
_GO_MANIFESTS = ('go.mod', 'go.sum')
_GO_HEAVY = ('vendor',)
_RUST_MANIFESTS = ('Cargo.toml', 'Cargo.lock')
_RUST_HEAVY = ('target',)
_JAVA_MANIFESTS = (
    'build.gradle', 'build.gradle.kts', 'settings.gradle',
    'settings.gradle.kts', 'pom.xml', 'gradle.properties',
)
_JAVA_HEAVY = ('.gradle', 'gradle-home', '.android-toolchain', 'build')
_GENERIC_MANIFESTS = ('Makefile', 'CMakeLists.txt', '.editorconfig')

# 策略字段集合，顺序固定便于测试与序列化。
POLICY_FIELDS = (
    'isolation_mode', 'conflict_policy', 'isolate_main_turns',
    'extra_skip_dirs', 'include_dirs', 'extra_high_risk_patterns', 'verify_cmds',
)
_LIST_POLICY_FIELDS = (
    'extra_skip_dirs', 'include_dirs', 'extra_high_risk_patterns', 'verify_cmds',
)

_WINDOWS_DRIVE_RE = re.compile(r'^[A-Za-z]:')


def _safe_resolve_dir(workspace_dir: Any) -> str | None:
    """安全解析工作区目录为规范绝对路径，非法输入返回 None。"""
    if isinstance(workspace_dir, Path):
        raw = str(workspace_dir)
    elif isinstance(workspace_dir, str):
        raw = workspace_dir.strip()
    else:
        return None
    if not raw or '\x00' in raw:
        return None
    try:
        return str(Path(raw).resolve())
    except (OSError, ValueError, RuntimeError):
        return None


def _validate_workspace_dir(workspace_dir: Any) -> str:
    """严格校验并规范化工作区路径，供写操作使用。"""
    if isinstance(workspace_dir, Path):
        raw = str(workspace_dir)
    elif isinstance(workspace_dir, str):
        raw = workspace_dir.strip()
    else:
        raise ValueError('无效的工作区路径')
    if not raw or '\x00' in raw:
        raise ValueError('无效的工作区路径')
    path = Path(raw)
    if not path.is_absolute():
        raise ValueError('工作区路径必须为绝对路径')
    if '..' in path.parts:
        raise ValueError('工作区路径不允许包含上级目录')
    try:
        resolved = str(path.resolve())
    except (OSError, ValueError, RuntimeError) as exc:
        raise ValueError(f'无法解析工作区路径：{exc}') from exc
    if resolved in ('', '/', '\\'):
        raise ValueError('工作区路径不能是文件系统根目录')
    return resolved


def _hub_application_roots() -> set[str]:
    """收集 CrewDeck Hub 应用根目录候选集合。"""
    roots: set[str] = set()
    try:
        from . import config
        for attr in ('APP_ROOT', 'BUNDLE_ROOT'):
            value = getattr(config, attr, None)
            if value:
                try:
                    roots.add(str(Path(value).resolve()))
                except (OSError, ValueError, RuntimeError):
                    pass
    except Exception:
        pass
    env_root = os.environ.get('HUB_APP_ROOT')
    if env_root and env_root.strip():
        try:
            roots.add(str(Path(env_root.strip()).resolve()))
        except (OSError, ValueError, RuntimeError):
            pass
    try:
        roots.add(str(Path(__file__).resolve().parent.parent))
    except (OSError, ValueError, RuntimeError):
        pass
    return roots


def is_hub_service_root(workspace_dir: Any) -> bool:
    """判断目录是否为 CrewDeck Hub 服务应用根目录。

    仅当目录与 Hub 应用根目录一致，或同时包含 app.py、router.py 与 modules/
    目录时返回 True；普通用户项目一律返回 False，避免误跳过项目 data/ 等目录。
    """
    resolved = _safe_resolve_dir(workspace_dir)
    if not resolved:
        return False
    root = Path(resolved)
    try:
        if not root.is_dir():
            return False
    except OSError:
        return False
    if resolved in _hub_application_roots():
        return True
    try:
        return (
            (root / 'app.py').is_file()
            and (root / 'router.py').is_file()
            and (root / 'modules').is_dir()
        )
    except OSError:
        return False


def _list_root_entries(root: Path) -> dict[str, Path]:
    """读取工作区根目录条目映射，失败时返回空字典。"""
    entries: dict[str, Path] = {}
    try:
        for entry in root.iterdir():
            entries[entry.name] = entry
    except OSError:
        return {}
    return entries


def _existing_manifest_names(entries: dict[str, Path], names, globs=()) -> list[str]:
    """返回根目录中实际存在的清单文件名列表。"""
    result: list[str] = []
    for name in names:
        entry = entries.get(name)
        if entry is not None and not entry.is_symlink() and entry.is_file():
            result.append(name)
    if globs:
        for name in sorted(entries):
            if name in result:
                continue
            if any(fnmatch.fnmatchcase(name, pattern) for pattern in globs):
                entry = entries[name]
                if not entry.is_symlink() and entry.is_file():
                    result.append(name)
    return result


def _existing_heavy_dirs(entries: dict[str, Path], names) -> list[str]:
    """返回根目录中实际存在的重型目录名列表。"""
    result: list[str] = []
    for name in names:
        entry = entries.get(name)
        if entry is not None and not entry.is_symlink() and entry.is_dir():
            result.append(name)
    return result


def detect_project_ecosystems(workspace_dir: Any) -> dict:
    """探测工作区常见多语言工程特征。

    返回包含 ecosystems、shared_dirs、manifest_files 三个列表的字典；
    shared_dirs 仅包含根目录实际存在的重型/构建目录，manifest_files 仅包含
    根目录实际存在的工程清单文件。
    """
    resolved = _safe_resolve_dir(workspace_dir)
    if not resolved:
        return dict(ecosystems=[], shared_dirs=[], manifest_files=[])
    root = Path(resolved)
    entries = _list_root_entries(root)
    ecosystems: list[str] = []
    shared_dirs: list[str] = []
    manifest_files: list[str] = []

    def add_unique(target: list[str], items) -> None:
        for item in items:
            if item not in target:
                target.append(item)

    # Python 工程：清单、重型缓存目录或根目录 Python 源文件。
    py_manifests = _existing_manifest_names(entries, _PYTHON_MANIFESTS)
    py_heavy = _existing_heavy_dirs(entries, _PYTHON_HEAVY)
    has_root_py = any(
        not entry.is_symlink() and entry.is_file() and entry.suffix == '.py'
        for entry in entries.values()
    )
    if py_manifests or py_heavy or has_root_py:
        ecosystems.append('python')
        add_unique(shared_dirs, py_heavy)
        add_unique(manifest_files, py_manifests)

    # Node/JS/TS 工程：清单、通配配置或 Node 特有重型目录。
    node_manifests = _existing_manifest_names(entries, _NODE_MANIFESTS, _NODE_MANIFEST_GLOBS)
    node_specific = [
        name for name in ('node_modules', '.next', '.nuxt', '.turbo')
        if name in entries
        and not entries[name].is_symlink()
        and entries[name].is_dir()
    ]
    if node_manifests or node_specific:
        ecosystems.append('node')
        add_unique(shared_dirs, _existing_heavy_dirs(entries, _NODE_HEAVY))
        add_unique(manifest_files, node_manifests)

    # Go 工程：go.mod/go.sum 或 vendor 目录。
    go_manifests = _existing_manifest_names(entries, _GO_MANIFESTS)
    go_heavy = _existing_heavy_dirs(entries, _GO_HEAVY)
    if go_manifests or go_heavy:
        ecosystems.append('go')
        add_unique(shared_dirs, go_heavy)
        add_unique(manifest_files, go_manifests)

    # Rust 工程：Cargo 清单或 target 目录。
    rust_manifests = _existing_manifest_names(entries, _RUST_MANIFESTS)
    rust_heavy = _existing_heavy_dirs(entries, _RUST_HEAVY)
    if rust_manifests or rust_heavy:
        ecosystems.append('rust')
        add_unique(shared_dirs, rust_heavy)
        add_unique(manifest_files, rust_manifests)

    # Java/Android/Gradle 工程：Gradle/Maven 清单或专属构建目录。
    java_manifests = _existing_manifest_names(entries, _JAVA_MANIFESTS)
    java_specific = [
        name for name in ('.gradle', 'gradle-home', '.android-toolchain')
        if name in entries
        and not entries[name].is_symlink()
        and entries[name].is_dir()
    ]
    if java_manifests or java_specific:
        ecosystems.append('java-gradle')
        add_unique(shared_dirs, _existing_heavy_dirs(entries, _JAVA_HEAVY))
        add_unique(manifest_files, java_manifests)

    # 通用工程清单：不绑定具体生态，但裁剪副本需要保留。
    generic_manifests = _existing_manifest_names(entries, _GENERIC_MANIFESTS)
    add_unique(manifest_files, generic_manifests)

    return dict(
        ecosystems=ecosystems,
        shared_dirs=shared_dirs,
        manifest_files=manifest_files,
    )


def _normalize_choice(value: Any, allowed: tuple[str, ...]) -> str | None:
    """归一化枚举字段，非法或空白返回 None。"""
    if value is None:
        return None
    if not isinstance(value, str):
        return None
    candidate = value.strip().lower()
    if candidate == 'auto':
        candidate = 'auto_merge'
    return candidate if candidate in allowed else None


def _normalize_bool(value: Any) -> bool | None:
    """归一化布尔字段，无法识别返回 None。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        text = value.strip().lower()
        if text in ('true', '1', 'yes', 'on', 'y'):
            return True
        if text in ('false', '0', 'no', 'off', 'n'):
            return False
    return None


def _normalize_dir_list(value: Any, *, limit: int = MAX_POLICY_DIRS,
                        strict: bool = False) -> list[str]:
    """规范化目录列表：去重、去除首尾空白并拒绝越界路径。"""
    if value is None:
        return []
    if isinstance(value, str):
        items = [value]
    elif isinstance(value, (list, tuple, set)):
        items = list(value)
    else:
        if strict:
            raise ValueError('目录列表必须是字符串或字符串数组')
        return []
    result: list[str] = []
    for item in items:
        if not isinstance(item, str):
            if strict:
                raise ValueError('目录条目必须是字符串')
            continue
        text = item.strip().replace('\\', '/')
        while text.startswith('./'):
            text = text[2:]
        text = text.rstrip('/')
        if not text or text == '.':
            continue
        if '\x00' in text or text.startswith('/') or _WINDOWS_DRIVE_RE.match(text):
            if strict:
                raise ValueError(f'目录路径不允许为绝对路径：{item}')
            continue
        parts = text.split('/')
        if any(part in ('', '.', '..') for part in parts):
            if strict:
                raise ValueError(f'目录路径不允许包含越界片段：{item}')
            continue
        if len(text) > MAX_POLICY_DIR_LENGTH:
            if strict:
                raise ValueError(f'目录路径过长：{item}')
            continue
        if text in result:
            continue
        if len(result) >= limit:
            break
        result.append(text)
    return result


def _normalize_pattern_list(value: Any, *, limit: int = MAX_POLICY_HIGH_RISK_PATTERNS,
                            strict: bool = False) -> list[str]:
    """规范化高风险路径模式列表，保留通配符并限制长度与数量。"""
    if value is None:
        return []
    if isinstance(value, str):
        items = [value]
    elif isinstance(value, (list, tuple, set)):
        items = list(value)
    else:
        if strict:
            raise ValueError('高风险模式列表必须是字符串或字符串数组')
        return []
    result: list[str] = []
    for item in items:
        if not isinstance(item, str):
            if strict:
                raise ValueError('高风险模式条目必须是字符串')
            continue
        text = item.strip().replace('\\', '/')
        while text.startswith('./'):
            text = text[2:]
        if not text:
            continue
        if any(ord(char) < 32 for char in text):
            if strict:
                raise ValueError(f'高风险模式包含非法控制字符：{item}')
            continue
        if len(text) > MAX_POLICY_PATTERN_LENGTH:
            if strict:
                raise ValueError(f'高风险模式过长：{item}')
            continue
        if text in result:
            continue
        if len(result) >= limit:
            break
        result.append(text)
    return result


def _normalize_verify_cmds(value: Any, *, limit: int = MAX_POLICY_VERIFY_CMDS,
                           strict: bool = False) -> list[str]:
    """规范化验测命令列表：支持单字符串或数组并去重。"""
    if value is None:
        return []
    if isinstance(value, str):
        items = [value]
    elif isinstance(value, (list, tuple, set)):
        items = list(value)
    else:
        if strict:
            raise ValueError('verify_cmds 必须是字符串或字符串数组')
        return []
    result: list[str] = []
    for item in items:
        if not isinstance(item, str):
            if strict:
                raise ValueError('verify_cmds 条目必须是字符串')
            continue
        text = item.strip()
        if not text:
            continue
        if '\x00' in text:
            if strict:
                raise ValueError('verify_cmds 条目包含非法字符')
            continue
        if len(text) > MAX_POLICY_VERIFY_CMD_LENGTH:
            if strict:
                raise ValueError('verify_cmds 条目过长')
            continue
        if text in result:
            continue
        if len(result) >= limit:
            break
        result.append(text)
    return result


def _normalize_policy_patch(raw: Any, *, strict: bool = False) -> dict:
    """规范化策略补丁，仅保留原始输入中出现的字段。"""
    if not isinstance(raw, dict):
        if strict:
            raise ValueError('策略补丁必须是 JSON 对象')
        return {}
    patch: dict = {}
    if 'isolation_mode' in raw:
        raw_value = raw.get('isolation_mode')
        if raw_value is not None and str(raw_value).strip():
            value = _normalize_choice(raw_value, ISOLATION_MODES)
            if value is None:
                if strict:
                    raise ValueError(f'不支持的隔离模式：{raw_value}')
            else:
                patch['isolation_mode'] = value
    if 'conflict_policy' in raw:
        raw_value = raw.get('conflict_policy')
        if raw_value is not None and str(raw_value).strip():
            value = _normalize_choice(raw_value, CONFLICT_POLICIES)
            if value is None:
                if strict:
                    raise ValueError(f'不支持的冲突裁决策略：{raw_value}')
            else:
                patch['conflict_policy'] = value
    if 'isolate_main_turns' in raw:
        raw_value = raw.get('isolate_main_turns')
        if raw_value is not None:
            value = _normalize_bool(raw_value)
            if value is None:
                if strict:
                    raise ValueError(f'无效的 isolate_main_turns 值：{raw_value}')
            else:
                patch['isolate_main_turns'] = value
    if 'extra_skip_dirs' in raw:
        patch['extra_skip_dirs'] = _normalize_dir_list(
            raw.get('extra_skip_dirs'), strict=strict)
    if 'include_dirs' in raw:
        patch['include_dirs'] = _normalize_dir_list(
            raw.get('include_dirs'), strict=strict)
    if 'extra_high_risk_patterns' in raw:
        patch['extra_high_risk_patterns'] = _normalize_pattern_list(
            raw.get('extra_high_risk_patterns'), strict=strict)
    if 'verify_cmds' in raw:
        patch['verify_cmds'] = _normalize_verify_cmds(
            raw.get('verify_cmds'), strict=strict)
    return patch


def normalize_workspace_policy_patch(raw: Any) -> dict:
    """公开的策略补丁规范化入口，非法输入安全返回空字典。"""
    return _normalize_policy_patch(raw, strict=False)


def _read_project_policy_raw(workspace_dir: Any) -> dict | None:
    """安全读取根目录 .crewdeck-merge.json 原始 JSON 对象。"""
    resolved = _safe_resolve_dir(workspace_dir)
    if not resolved:
        return None
    path = Path(resolved) / PROJECT_POLICY_FILENAME
    try:
        if path.is_symlink() or not path.is_file():
            return None
        info = path.stat()
        if info.st_size > PROJECT_POLICY_MAX_BYTES:
            return None
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
        fd = os.open(path, flags)
        try:
            stat_info = os.fstat(fd)
            if not stat.S_ISREG(stat_info.st_mode):
                return None
            if stat_info.st_size > PROJECT_POLICY_MAX_BYTES:
                return None
            chunks: list[bytes] = []
            remaining = PROJECT_POLICY_MAX_BYTES + 1
            while remaining > 0:
                chunk = os.read(fd, min(remaining, 8192))
                if not chunk:
                    break
                chunks.append(chunk)
                remaining -= len(chunk)
            data = b''.join(chunks)
        finally:
            os.close(fd)
        if len(data) > PROJECT_POLICY_MAX_BYTES:
            return None
        parsed = json.loads(data.decode('utf-8'))
    except (OSError, ValueError, UnicodeDecodeError, RecursionError):
        return None
    if not isinstance(parsed, dict):
        return None
    return parsed


def _load_project_merge_patch(workspace_dir: Any) -> dict | None:
    """读取并规范化项目策略补丁；文件缺失或非法时返回 None。"""
    raw = _read_project_policy_raw(workspace_dir)
    if raw is None:
        return None
    return normalize_workspace_policy_patch(raw)


def load_project_merge_file(workspace_dir: Any) -> dict | None:
    """只读加载根目录 .crewdeck-merge.json 并返回规范化策略字段。"""
    patch = _load_project_merge_patch(workspace_dir)
    if patch is None:
        return None
    return dict(
        isolation_mode=patch.get('isolation_mode'),
        conflict_policy=patch.get('conflict_policy'),
        isolate_main_turns=patch.get('isolate_main_turns'),
        extra_skip_dirs=list(patch.get('extra_skip_dirs', [])),
        include_dirs=list(patch.get('include_dirs', [])),
        extra_high_risk_patterns=list(patch.get('extra_high_risk_patterns', [])),
        verify_cmds=list(patch.get('verify_cmds', [])),
    )


def _db_get_setting(db: Any, key: str, default: Any = None) -> Any:
    """安全读取数据库设置，兼容缺失方法或异常。"""
    getter = getattr(db, 'get_setting', None)
    if not callable(getter):
        return copy.deepcopy(default)
    try:
        return getter(key, default)
    except TypeError:
        try:
            return getter(key)
        except Exception:
            return copy.deepcopy(default)
    except Exception:
        return copy.deepcopy(default)


def _db_set_setting(db: Any, key: str, value: Any) -> None:
    """安全写入数据库设置，供不支持原子接口的旧实现兜底。"""
    setter = getattr(db, 'set_setting', None)
    if not callable(setter):
        raise ValueError('数据库缺少设置写入接口')
    setter(key, value)


def _ui_prefs_patch(ui_prefs: Any) -> dict:
    """把 ui_prefs 中的隔离与合并偏好转换为策略补丁。"""
    if not isinstance(ui_prefs, dict):
        return {}
    raw: dict = {}
    aliases = {
        'isolation_mode': ('subagent_isolation_mode', 'isolation_mode'),
        'conflict_policy': ('subagent_conflict_policy', 'conflict_policy'),
        'isolate_main_turns': ('subagent_isolate_main_turns', 'isolate_main_turns'),
        'extra_skip_dirs': ('extra_skip_dirs',),
        'include_dirs': ('include_dirs',),
        'extra_high_risk_patterns': ('extra_high_risk_patterns',),
        'verify_cmds': ('verify_cmds',),
    }
    nested = ui_prefs.get('workspace_merge_policy')
    if isinstance(nested, dict):
        raw.update(normalize_workspace_policy_patch(nested))
    for field, keys in aliases.items():
        for key in keys:
            if key in ui_prefs and ui_prefs.get(key) is not None:
                raw.setdefault(field, ui_prefs.get(key))
                break
    return normalize_workspace_policy_patch(raw)


def resolve_workspace_merge_policy(
    workspace_dir: Any,
    *,
    db: Any = None,
    ui_prefs: Any = None,
    explicit_isolation_mode: Any = None,
    explicit_conflict_policy: Any = None,
) -> dict:
    """解析工作区最终生效的隔离与融合策略。

    优先级：显式参数 > .crewdeck-merge.json > DB 项目覆盖 > ui_prefs > 默认值。
    """
    resolved = _safe_resolve_dir(workspace_dir)
    if resolved is None:
        resolved = str(workspace_dir) if workspace_dir is not None else ''

    # 1）显式参数补丁。
    explicit_raw: dict = {}
    if explicit_isolation_mode is not None and str(explicit_isolation_mode).strip():
        explicit_raw['isolation_mode'] = (
            _normalize_choice(explicit_isolation_mode, ISOLATION_MODES)
            or DEFAULT_ISOLATION_MODE
        )
    if explicit_conflict_policy is not None and str(explicit_conflict_policy).strip():
        explicit_raw['conflict_policy'] = (
            _normalize_choice(explicit_conflict_policy, CONFLICT_POLICIES)
            or DEFAULT_CONFLICT_POLICY
        )
    explicit_patch = normalize_workspace_policy_patch(explicit_raw)

    # 2）项目根目录策略文件。
    project_loaded = _load_project_merge_patch(resolved)
    project_patch = project_loaded or {}
    has_project_file = project_loaded is not None

    # 3）数据库中的项目级覆盖。
    db_patch: dict = {}
    has_db_override = False
    if db is not None:
        mapping = _db_get_setting(db, WORKSPACE_MERGE_POLICIES_KEY, {})
        if isinstance(mapping, dict):
            entry = mapping.get(resolved)
            if isinstance(entry, dict):
                has_db_override = True
                db_patch = normalize_workspace_policy_patch(entry)

    # 4）ui_prefs 偏好；未显式传入时尝试从数据库读取。
    prefs = ui_prefs
    if prefs is None and db is not None:
        prefs = _db_get_setting(db, 'ui_prefs', {})
    prefs_patch = _ui_prefs_patch(prefs)

    def pick(field: str, default: Any) -> Any:
        for patch in (explicit_patch, project_patch, db_patch, prefs_patch):
            if field in patch:
                value = patch[field]
                return list(value) if isinstance(value, list) else value
        return default

    isolation_mode = pick('isolation_mode', DEFAULT_ISOLATION_MODE)
    conflict_policy = pick('conflict_policy', DEFAULT_CONFLICT_POLICY)
    isolate_main_turns = pick('isolate_main_turns', DEFAULT_ISOLATE_MAIN_TURNS)
    extra_skip_dirs = list(pick('extra_skip_dirs', []))
    include_dirs = list(pick('include_dirs', []))
    extra_high_risk_patterns = list(pick('extra_high_risk_patterns', []))
    verify_cmds = list(pick('verify_cmds', []))

    if explicit_patch:
        source = 'explicit'
    elif has_project_file:
        source = 'project_file'
    elif has_db_override:
        source = 'db'
    elif prefs_patch:
        source = 'ui_prefs'
    else:
        source = 'default'

    try:
        detected = detect_project_ecosystems(resolved)
    except Exception:
        detected = dict(ecosystems=[], shared_dirs=[], manifest_files=[])

    return dict(
        workspace_dir=resolved,
        isolation_mode=isolation_mode,
        conflict_policy=conflict_policy,
        isolate_main_turns=bool(isolate_main_turns),
        extra_skip_dirs=extra_skip_dirs,
        include_dirs=include_dirs,
        extra_high_risk_patterns=extra_high_risk_patterns,
        verify_cmds=verify_cmds,
        ecosystems=list(detected.get('ecosystems') or []),
        shared_dirs=list(detected.get('shared_dirs') or []),
        manifest_files=list(detected.get('manifest_files') or []),
        is_hub_root=is_hub_service_root(resolved),
        source=source,
        has_db_override=has_db_override,
        has_project_file=has_project_file,
    )


def _canonical_stored_entry(workspace_dir: str, patch: dict) -> dict:
    """构建数据库存储用的规范策略条目（补齐默认值）。"""
    normalized = normalize_workspace_policy_patch(patch)
    return dict(
        workspace_dir=workspace_dir,
        isolation_mode=normalized.get('isolation_mode', DEFAULT_ISOLATION_MODE),
        conflict_policy=normalized.get('conflict_policy', DEFAULT_CONFLICT_POLICY),
        isolate_main_turns=normalized.get(
            'isolate_main_turns', DEFAULT_ISOLATE_MAIN_TURNS),
        extra_skip_dirs=list(normalized.get('extra_skip_dirs', [])),
        include_dirs=list(normalized.get('include_dirs', [])),
        extra_high_risk_patterns=list(
            normalized.get('extra_high_risk_patterns', [])),
        verify_cmds=list(normalized.get('verify_cmds', [])),
    )


def list_workspace_merge_policies(db: Any) -> dict:
    """列出数据库中的项目级合并策略覆盖。"""
    mapping = _db_get_setting(db, WORKSPACE_MERGE_POLICIES_KEY, {})
    if not isinstance(mapping, dict):
        return {}
    result: dict = {}
    for key, entry in mapping.items():
        if not isinstance(key, str) or not key.strip():
            continue
        if not isinstance(entry, dict):
            continue
        result[key] = _canonical_stored_entry(key, entry)
    return result


def save_workspace_merge_policy(db: Any, workspace_dir: Any, patch: Any) -> dict:
    """原子保存单个工作区的合并策略覆盖并返回规范条目。"""
    if db is None:
        raise ValueError('缺少数据库连接')
    resolved = _validate_workspace_dir(workspace_dir)
    if not isinstance(patch, dict):
        raise ValueError('策略补丁必须是对象')
    normalized = _normalize_policy_patch(patch, strict=True)
    saved_holder: dict = {}

    def mutate(old: Any) -> dict:
        mapping = dict(old) if isinstance(old, dict) else {}
        old_entry = mapping.get(resolved)
        base_patch = (
            normalize_workspace_policy_patch(old_entry)
            if isinstance(old_entry, dict) else {}
        )
        merged = dict(base_patch)
        merged.update(normalized)
        # 数据库仅保存显式配置过的字段，未配置字段继续按优先级回落到 ui_prefs/默认值。
        mapping[resolved] = copy.deepcopy(merged)
        saved_holder['entry'] = _canonical_stored_entry(resolved, merged)
        return mapping

    atomic = getattr(db, 'update_setting_atomic', None)
    if callable(atomic):
        atomic(WORKSPACE_MERGE_POLICIES_KEY, mutate, {})
    else:
        old = _db_get_setting(db, WORKSPACE_MERGE_POLICIES_KEY, {})
        new_map = mutate(old)
        _db_set_setting(db, WORKSPACE_MERGE_POLICIES_KEY, new_map)
    return copy.deepcopy(saved_holder.get('entry') or _canonical_stored_entry(resolved, normalized))


def delete_workspace_merge_policy(db: Any, workspace_dir: Any) -> bool:
    """原子删除单个工作区的合并策略覆盖，返回是否实际删除。"""
    if db is None:
        raise ValueError('缺少数据库连接')
    resolved = _validate_workspace_dir(workspace_dir)
    removed = {'value': False}

    def mutate(old: Any) -> dict:
        mapping = dict(old) if isinstance(old, dict) else {}
        if resolved in mapping:
            mapping.pop(resolved, None)
            removed['value'] = True
        return mapping

    atomic = getattr(db, 'update_setting_atomic', None)
    if callable(atomic):
        atomic(WORKSPACE_MERGE_POLICIES_KEY, mutate, {})
    else:
        old = _db_get_setting(db, WORKSPACE_MERGE_POLICIES_KEY, {})
        new_map = mutate(old)
        if removed['value']:
            _db_set_setting(db, WORKSPACE_MERGE_POLICIES_KEY, new_map)
    return bool(removed['value'])
