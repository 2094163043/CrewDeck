"""并行合并场景下的独立 AI 冲突裁决模块。

本模块只负责在临时合并沙箱中裁决文件冲突、执行硬性校验并按需进行有限轮次修复，
不直接依赖其他尚未创建的业务模块，便于并行开发与独立测试。
"""
from __future__ import annotations

import fnmatch
import inspect
import json
import os
import py_compile
import re
import shutil
import subprocess
import tempfile
import tomllib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

# 支持的隔离模式与默认值。
ISOLATION_MODES = ('off', 'auto_merge')
DEFAULT_ISOLATION_MODE = 'auto_merge'

# 支持的冲突裁决策略与默认值。
CONFLICT_POLICIES = ('auto_last_intent', 'auto_compat_only', 'manual')
DEFAULT_CONFLICT_POLICY = 'auto_last_intent'

# 裁决结果允许的决策与置信度枚举。
VERDICT_DECISIONS = ('merged_both', 'prefer_theirs', 'prefer_ours', 'escalate_user')
VERDICT_CONFIDENCES = ('high', 'medium', 'low')

# UTC+8 时区常量。
_UTC8 = timezone(timedelta(hours=8))

# 优先使用的 Node.js 可执行文件路径（不存在时回退到 PATH 中的 node）。
_PREFERRED_NODE_BIN = '/data/apps/crewdeck-hub/.node24/bin/node'

# 外部语法校验命令超时时间（秒）。
_SYNTAX_CMD_TIMEOUT_SEC = 5

# 冲突标记检测正则：匹配行首的 <<<<<<<、=======、>>>>>>>。
_CONFLICT_MARKER_RE = re.compile(
    r'^(?:<{7}(?:[ \t].*)?|={7}[ \t]*|>{7}(?:[ \t].*)?)$',
    re.MULTILINE,
)

# 匹配 Markdown 代码块（支持 json 标签，大小写不敏感）。
_FENCED_BLOCK_RE = re.compile(r'```[ \t]*(?:json)?[ \t]*\r?\n?(.*?)```', re.DOTALL | re.IGNORECASE)

# 上下文提取时使用的字段别名（比较时会忽略大小写、下划线和连字符）。
_TASK_KEYS = (
    'task_description', 'task_desc', 'task_text', 'original_task', 'original_instruction',
    'user_task', 'user_instruction', 'task', 'description', 'desc', 'instruction',
    'prompt', 'request', 'title', '原始任务', '任务描述',
)
_TIME_KEYS = (
    'started_at', 'start_time', 'started_time', 'initiated_at', 'created_at',
    'created_time', 'created', 'timestamp', 'time', 'begin_at', '发起时间',
)
_SUMMARY_KEYS = (
    'change_summary', 'changes_summary', 'diff_summary', 'patch_summary', 'summary',
    'changes', 'file_changes', 'changed_files', 'modified_files', 'files_changed',
    'files', 'commit_summary', 'commit', 'diff_stat', 'stats', '改动摘要',
)


def _normalize_choice(value: Any, allowed: tuple[str, ...], default: Any, fallback: str) -> str:
    """将配置值归一化为允许枚举之一，非法或空值回退到默认值。"""
    candidate = ''
    if value is not None:
        candidate = str(value).strip().lower()
    if candidate in allowed:
        return candidate

    default_candidate = ''
    if default is not None:
        default_candidate = str(default).strip().lower()
    if default_candidate in allowed:
        return default_candidate
    return fallback


def normalize_isolation_mode(value: Any, default: str = DEFAULT_ISOLATION_MODE) -> str:
    """归一化隔离模式配置。"""
    return _normalize_choice(value, ISOLATION_MODES, default, DEFAULT_ISOLATION_MODE)


def normalize_conflict_policy(value: Any, default: str = DEFAULT_CONFLICT_POLICY) -> str:
    """归一化冲突裁决策略配置。"""
    return _normalize_choice(value, CONFLICT_POLICIES, default, DEFAULT_CONFLICT_POLICY)


def _is_blank(value: Any) -> bool:
    """判断字段值是否可视为未提供。"""
    if value is None:
        return True
    if isinstance(value, str):
        return not value.strip()
    if isinstance(value, (list, tuple, dict, set)):
        return len(value) == 0
    return False


def _stringify_text(value: Any) -> str:
    """将任意上下文值转为可读文本。"""
    if _is_blank(value):
        return ''
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (dict, list, tuple)):
        try:
            return json.dumps(value, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            return str(value)
    return str(value).strip()


def _normalize_key(key: Any) -> str:
    """归一化字典键，忽略大小写、下划线与连字符差异。"""
    return re.sub(r'[\s_\-]+', '', str(key).strip().lower())


def _lookup_field(source: Any, keys: tuple[str, ...]) -> Any:
    """从字典或对象中按别名顺序查找第一个非空字段。"""
    if source is None:
        return None
    if isinstance(source, dict):
        normalized = {}
        for key, value in source.items():
            normalized[_normalize_key(key)] = value
        for key in keys:
            value = normalized.get(_normalize_key(key))
            if not _is_blank(value):
                return value
        return None
    for key in keys:
        if hasattr(source, key):
            value = getattr(source, key)
            if not _is_blank(value):
                return value
    return None


def _format_changes(value: Any) -> str:
    """格式化改动摘要，支持字符串、列表与字典。"""
    if _is_blank(value):
        return ''
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, dict):
        try:
            return json.dumps(value, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            return str(value)
    if isinstance(value, (list, tuple, set)):
        parts: list[str] = []
        for item in value:
            if isinstance(item, dict):
                path = (
                    item.get('path') or item.get('file') or item.get('filename')
                    or item.get('file_path') or item.get('name')
                )
                detail = (
                    item.get('summary') or item.get('description') or item.get('change')
                    or item.get('status') or item.get('diff_summary')
                )
                if path and detail:
                    parts.append(f'{path}（{_stringify_text(detail)}）')
                elif path:
                    parts.append(str(path))
                else:
                    parts.append(_stringify_text(item))
            else:
                parts.append(_stringify_text(item))
        return '；'.join(part for part in parts if part)
    return str(value).strip()


def _format_utc8(value: Any) -> str:
    """把时间戳或 ISO 时间转换为 UTC+8 可读时间。"""
    if _is_blank(value):
        return '未提供'

    dt: datetime | None = None
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        try:
            ts = float(value)
            # 兼容毫秒与微秒时间戳。
            if abs(ts) >= 1e14:
                ts /= 1_000_000.0
            elif abs(ts) >= 1e11:
                ts /= 1_000.0
            dt = datetime.fromtimestamp(ts, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return str(value)
    else:
        raw = str(value).strip()
        if not raw:
            return '未提供'
        # 支持纯数字时间戳字符串。
        if re.fullmatch(r'-?\d+(?:\.\d+)?', raw):
            try:
                ts = float(raw)
                if abs(ts) >= 1e14:
                    ts /= 1_000_000.0
                elif abs(ts) >= 1e11:
                    ts /= 1_000.0
                dt = datetime.fromtimestamp(ts, tz=timezone.utc)
            except (OverflowError, OSError, ValueError):
                return raw
        if dt is None:
            iso_text = raw
            if iso_text.endswith(('Z', 'z')):
                iso_text = iso_text[:-1] + '+00:00'
            try:
                dt = datetime.fromisoformat(iso_text)
            except ValueError:
                return raw

    if dt.tzinfo is None:
        # 无时区信息时按 UTC 解释，再转换为 UTC+8。
        dt = dt.replace(tzinfo=timezone.utc)
    try:
        dt = dt.astimezone(_UTC8)
    except (OverflowError, OSError, ValueError):
        return str(value)
    return dt.strftime('%Y-%m-%d %H:%M:%S UTC+8')


def _iter_conflict_entries(conflict_entries: Any) -> list[Any]:
    """把不同形态的冲突条目统一为列表。"""
    if conflict_entries is None:
        return []
    if isinstance(conflict_entries, (str, bytes)):
        return [conflict_entries.decode('utf-8', errors='replace') if isinstance(conflict_entries, bytes) else conflict_entries]
    if isinstance(conflict_entries, dict):
        # 单个冲突条目字典。
        path_keys = {'path', 'file', 'filename', 'file_path', 'filepath', 'rel_path', 'name'}
        normalized_keys = {_normalize_key(key) for key in conflict_entries.keys()}
        if normalized_keys & {_normalize_key(key) for key in path_keys}:
            return [conflict_entries]
        # 路径到详情的映射。
        return [{'path': key, 'detail': value} for key, value in conflict_entries.items()]
    try:
        return list(conflict_entries)
    except TypeError:
        return [conflict_entries]


def _extract_entry_path(entry: Any) -> str:
    """从冲突条目中提取文件路径。"""
    if entry is None:
        return ''
    if isinstance(entry, bytes):
        entry = entry.decode('utf-8', errors='replace')
    if isinstance(entry, str):
        return entry.strip()
    if isinstance(entry, Path):
        return str(entry).strip()
    if isinstance(entry, dict):
        normalized = {_normalize_key(key): value for key, value in entry.items()}
        for key in ('path', 'file_path', 'filepath', 'file', 'filename', 'rel_path', 'name'):
            value = normalized.get(_normalize_key(key))
            if isinstance(value, Path):
                value = str(value)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return ''
    if isinstance(entry, (list, tuple)) and entry:
        return _extract_entry_path(entry[0])
    return str(entry).strip()


def _as_path_list(paths: Any) -> list[str]:
    """把路径集合统一为非空字符串列表。"""
    if paths is None:
        return []
    if isinstance(paths, (str, bytes, Path)):
        raw_items: list[Any] = [paths]
    elif isinstance(paths, dict):
        raw_items = [paths]
    else:
        try:
            raw_items = list(paths)
        except TypeError:
            raw_items = [paths]
    result: list[str] = []
    for item in raw_items:
        if isinstance(item, bytes):
            item = item.decode('utf-8', errors='replace')
        if isinstance(item, dict):
            path = _extract_entry_path(item)
        else:
            path = str(item).strip() if item is not None else ''
        if path:
            result.append(path)
    return result


def _extract_conflict_paths(conflict_entries: Any) -> list[str]:
    """从冲突条目中提取去重后的路径列表。"""
    result: list[str] = []
    seen: set[str] = set()
    for entry in _iter_conflict_entries(conflict_entries):
        path = _extract_entry_path(entry)
        if not path or path in seen:
            continue
        seen.add(path)
        result.append(path)
    return result


def _path_tokens(lower_path: str) -> set[str]:
    """按非字母数字边界切分路径，得到用于规则匹配的词元集合。"""
    return set(re.sub(r'[^a-z0-9]+', ' ', lower_path).split())


def _is_core_file(path: str) -> bool:
    """判断被删除文件是否属于核心文件（排除测试、文档与临时产物）。"""
    lower = path.replace('\\', '/').strip().lower()
    if not lower or lower.endswith('/'):
        return False
    tokens = _path_tokens(lower)
    if tokens & {
        'test', 'tests', '__tests__', 'docs', 'doc', 'example', 'examples',
        'fixture', 'fixtures', 'backup', 'backups', 'log', 'logs', 'tmp', 'temp',
        '__pycache__', 'node_modules',
    }:
        return False
    suffix = Path(lower).suffix
    if suffix in {
        '.md', '.rst', '.txt', '.log', '.png', '.jpg', '.jpeg', '.gif', '.svg',
        '.ico', '.pdf', '.lock',
    }:
        return False
    return True


def _normalize_extra_patterns(extra_patterns: Any) -> list[str]:
    """把项目自定义高风险模式统一为去重后的非空字符串列表。"""
    if extra_patterns is None:
        return []
    if isinstance(extra_patterns, str):
        raw_items: list[Any] = [extra_patterns]
    elif isinstance(extra_patterns, dict):
        raw_items = list(extra_patterns.keys())
    else:
        try:
            raw_items = list(extra_patterns)
        except TypeError:
            raw_items = [extra_patterns]

    result: list[str] = []
    seen: set[str] = set()
    for item in raw_items:
        if item is None:
            continue
        if isinstance(item, dict):
            item = (
                item.get('pattern') or item.get('glob') or item.get('keyword')
                or item.get('path') or item.get('name') or ''
            )
        text = str(item).strip()
        if not text or text in seen:
            continue
        seen.add(text)
        result.append(text)
    return result


def _match_extra_pattern(lower_path: str, pattern: str) -> bool:
    """判断路径是否命中自定义模式（支持 fnmatch 通配符或路径关键词）。"""
    normalized_pattern = pattern.replace('\\', '/').strip().lower()
    if not normalized_pattern:
        return False
    if any(char in normalized_pattern for char in '*?['):
        # 先匹配完整路径，再匹配各级子路径与文件名，便于书写 payments/* 或 *.proto 之类规则。
        segments = lower_path.split('/')
        candidates = [lower_path]
        candidates.extend('/'.join(segments[index:]) for index in range(1, len(segments)))
        return any(fnmatch.fnmatch(candidate, normalized_pattern) for candidate in candidates)
    return normalized_pattern in lower_path


def default_detect_high_risk_conflicts(
    conflict_paths: Any,
    deleted_paths: Any = None,
    *,
    extra_patterns: Any = None,
) -> tuple[bool, list[str]]:
    """内置高风险冲突红线判定。

    命中以下任一类别即视为高风险：
    - 数据库迁移或 schema 变更；
    - 鉴权、安全策略相关文件；
    - Caddy、systemd 或防火墙配置；
    - .env、凭据或密钥模板；
    - 批量删除超过 3 个核心文件；
    - 命中项目自定义 extra_patterns（fnmatch 通配符或路径关键词）。
    """
    paths = _as_path_list(conflict_paths)
    reasons: list[str] = []

    db_paths: list[str] = []
    auth_paths: list[str] = []
    infra_paths: list[str] = []
    credential_paths: list[str] = []

    db_tokens = {
        'migration', 'migrations', 'migrate', 'alembic', 'flyway', 'liquibase',
        'schema', 'schemas',
    }
    auth_tokens = {
        'auth', 'authentication', 'authorization', 'authorize', 'oauth', 'oauth2',
        'authn', 'authz', 'rbac', 'acl', 'permission', 'permissions', 'security',
        'jwt', 'sso', 'login', 'password', 'passwd', 'session',
    }
    infra_tokens = {
        'caddy', 'caddyfile', 'systemd', 'firewall', 'ufw', 'iptables',
        'ip6tables', 'nftables', 'firewalld',
    }
    credential_tokens = {
        'credential', 'credentials', 'secret', 'secrets',
        'apikey', 'apikeys', 'accesskey', 'accesskeys',
    }
    template_tokens = {'example', 'sample', 'template'}

    seen_conflict: set[str] = set()
    for raw_path in paths:
        normalized = raw_path.replace('\\', '/')
        if normalized in seen_conflict:
            continue
        seen_conflict.add(normalized)

        lower = normalized.lower()
        base = lower.rsplit('/', 1)[-1]
        tokens = _path_tokens(lower)

        if lower.endswith('.sql') or (tokens & db_tokens):
            db_paths.append(raw_path)

        if tokens & auth_tokens:
            auth_paths.append(raw_path)

        if (tokens & infra_tokens) or lower.endswith(('.service', '.timer')):
            infra_paths.append(raw_path)

        is_env_file = (
            base == '.env'
            or base.startswith('.env.')
            or base == '.envrc'
            or base in {'env.example', 'env.sample', 'env.template'}
        )
        is_template = bool(tokens & template_tokens)
        is_credential = (
            bool(tokens & credential_tokens)
            or ('env' in tokens and is_template)
            or (bool(tokens & {'key', 'keys'}) and is_template)
        )
        if is_env_file or is_credential:
            credential_paths.append(raw_path)

    if db_paths:
        reasons.append('涉及数据库迁移或 schema 变更：' + '、'.join(db_paths))
    if auth_paths:
        reasons.append('涉及鉴权或安全策略：' + '、'.join(auth_paths))
    if infra_paths:
        reasons.append('涉及 Caddy、systemd 或防火墙配置：' + '、'.join(infra_paths))
    if credential_paths:
        reasons.append('涉及 .env 或凭据模板：' + '、'.join(credential_paths))

    deleted = _as_path_list(deleted_paths)
    core_deleted: list[str] = []
    seen_deleted: set[str] = set()
    for raw_path in deleted:
        key = raw_path.replace('\\', '/')
        if key in seen_deleted:
            continue
        seen_deleted.add(key)
        if _is_core_file(key):
            core_deleted.append(raw_path)
    if len(core_deleted) > 3:
        preview = '、'.join(core_deleted[:5])
        if len(core_deleted) > 5:
            preview += ' 等'
        reasons.append(f'批量删除 {len(core_deleted)} 个核心文件（超过 3 个阈值）：{preview}')

    # 项目自定义高风险模式：同时检查冲突路径与删除路径，命中即加入原因列表。
    patterns = _normalize_extra_patterns(extra_patterns)
    if patterns:
        candidate_paths: list[str] = []
        seen_candidates: set[str] = set()
        for raw_path in list(paths) + list(deleted):
            normalized = raw_path.replace('\\', '/')
            if not normalized or normalized in seen_candidates:
                continue
            seen_candidates.add(normalized)
            candidate_paths.append(raw_path)
        for pattern in patterns:
            matched = [
                raw_path for raw_path in candidate_paths
                if _match_extra_pattern(raw_path.replace('\\', '/').lower(), pattern)
            ]
            if matched:
                preview = '、'.join(matched[:5])
                if len(matched) > 5:
                    preview += ' 等'
                reasons.append(f'命中项目自定义高风险模式「{pattern}」：{preview}')

    return bool(reasons), reasons


def _format_context(label: str, context: Any) -> str:
    """格式化单侧任务上下文，输出原始任务描述、UTC+8 发起时间与改动摘要。"""
    task = _lookup_field(context, _TASK_KEYS)
    started = _lookup_field(context, _TIME_KEYS)
    changes = _lookup_field(context, _SUMMARY_KEYS)

    # 上下文无法按已知字段解析时，保留原始内容，避免丢失任务信息。
    if _is_blank(task) and _is_blank(started) and _is_blank(changes) and not _is_blank(context):
        if isinstance(context, str):
            task = context
        else:
            task = _stringify_text(context)

    task_text = _stringify_text(task) or '未提供'
    started_text = _format_utc8(started)
    changes_text = _format_changes(changes) or '未提供'

    return '\n'.join([
        f'### {label}',
        f'- 原始任务描述：{task_text}',
        f'- 发起时间（UTC+8）：{started_text}',
        f'- 改动摘要：{changes_text}',
    ])


def _format_conflict_entries(conflict_entries: Any) -> str:
    """格式化冲突文件条目清单。"""
    entries = _iter_conflict_entries(conflict_entries)
    if not entries:
        return '（未提供冲突文件路径）'

    lines: list[str] = []
    for index, entry in enumerate(entries, 1):
        path = _extract_entry_path(entry) or '（未知路径）'
        details: list[str] = []
        if isinstance(entry, dict):
            normalized = {_normalize_key(key): value for key, value in entry.items()}
            for key in (
                'conflict_type', 'type', 'kind', 'reason', 'status', 'summary',
                'description', 'detail', 'note',
            ):
                value = normalized.get(_normalize_key(key))
                if not _is_blank(value):
                    details.append(f'{key}={_stringify_text(value)}')
        detail_text = f'（{"；".join(details)}）' if details else ''
        lines.append(f'{index}. `{path}`{detail_text}')
    return '\n'.join(lines)


def _normalize_ecosystem_tags(ecosystems: Any) -> list[str]:
    """把项目技术栈标签统一为去重后的字符串列表。"""
    if ecosystems is None:
        return []
    if isinstance(ecosystems, str):
        raw_items: list[Any] = re.split(r'[,，;；]+', ecosystems)
    elif isinstance(ecosystems, dict):
        raw_items = list(ecosystems.keys())
    else:
        try:
            raw_items = list(ecosystems)
        except TypeError:
            raw_items = [ecosystems]

    result: list[str] = []
    seen: set[str] = set()
    for item in raw_items:
        if item is None:
            continue
        if isinstance(item, dict):
            item = (
                item.get('name') or item.get('tag') or item.get('label')
                or item.get('language') or item.get('id') or ''
            )
        text = str(item).strip()
        if not text or text in seen:
            continue
        seen.add(text)
        result.append(text)
    return result


def build_arbiter_prompt(
    *,
    conflict_entries: Any,
    ours_context: Any,
    theirs_context: Any,
    policy: str,
    user_instruction: str = '',
    verify_failure_log: str = '',
    ecosystems: Any = None,
) -> str:
    """构造独立合并裁判使用的中文结构化裁决提示词。"""
    normalized_policy = normalize_conflict_policy(policy)
    instruction = str(user_instruction or '').strip()
    failure_log = str(verify_failure_log or '').strip()
    ecosystem_tags = _normalize_ecosystem_tags(ecosystems)

    if normalized_policy == 'auto_last_intent':
        policy_text = (
            '- 当前策略：auto_last_intent。\n'
            '- 能共存则全部兼容保留，尽量同时满足双方改动；\n'
            '- 真需求矛盾按后发指令优先，即优先采用后合入方（Theirs）代表的后发需求，'
            '但不得为了偏向一方而丢弃可以共存的合理改动；\n'
            '- 仅在无法兼容且无法确认后发意图时才升级人工。'
        )
    elif normalized_policy == 'auto_compat_only':
        policy_text = (
            '- 当前策略：auto_compat_only。\n'
            '- 仅合并可共存结构冲突（例如导入、格式、相邻代码整合），不得擅自取舍任何一方的业务需求；\n'
            '- 需求矛盾必须输出 escalate_user；任何语义冲突或无法确认是否可共存的情况也必须输出 escalate_user。'
        )
    else:
        policy_text = (
            '- 当前策略：manual。\n'
            '- 不得自动决定需求取舍；只允许进行不改变任何一方语义的结构性整理；\n'
            '- 任何需求矛盾、语义冲突或不确定情况都必须输出 escalate_user，交由人工裁决。'
        )

    sections: list[str] = [
        '# 独立合并裁判任务说明\n',
        '本回合为独立合并裁判（Merge Arbiter），不是任何一方的实现代理。'
        '仅在当前临时合并沙箱内编辑冲突文件，目标是安全、准确地完成冲突融合。\n',
        '## 一、沙箱与操作边界\n'
        '- 仅允许在当前临时合并沙箱内编辑下方列出的冲突文件，不得改动无关文件；\n'
        '- 不得执行 git commit、git push、部署、重启服务或任何影响沙箱外环境的操作；\n'
        '- 必须直接检查并编辑沙箱中的冲突文件，消除冲突标记并保证语义正确。\n',
        '## 二、冲突文件清单\n' + _format_conflict_entries(conflict_entries) + '\n',
        '## 三、双方原始任务上下文\n' + _format_context('先合入方（Ours）', ours_context) + '\n\n'
        + _format_context('后合入方（Theirs）', theirs_context) + '\n',
        '## 四、裁决准则\n' + policy_text + '\n',
    ]

    if ecosystem_tags:
        sections.append(
            '## 项目技术栈与语言规范\n'
            f'- 当前项目技术栈标签：{"、".join(ecosystem_tags)}；\n'
            '- 请遵循当前项目对应语言的语法规范、导入方式与文件格式要求，'
            '不得写出目标语言无法解析的语法；\n'
            '- 冲突文件涉及多种语言时，须按各文件扩展名对应的语言规范分别保证语法正确。\n'
        )

    if instruction:
        sections.append(
            '## 五、用户补充融合指令（最高优先级）\n'
            '以下用户补充指令是最高优先级准则；当它与默认策略或双方原始任务理解发生冲突时，以本指令为准，'
            '但仍须遵守上述沙箱边界：\n'
            f'{instruction}\n'
        )

    if failure_log:
        sections.append(
            '## 六、上一轮校验或验测失败日志（必须修复）\n'
            '上一轮裁决后的校验或验测未通过，请针对以下失败原因修复语义冲突并重新验证：\n'
            '```text\n'
            f'{failure_log}\n'
            '```\n'
            '修复后必须确保所有冲突标记已清除、所有被修改文件语法正确（遵循对应语言规范），并满足验测要求。\n'
        )

    sections.append(
        '## 七、硬性完成要求与输出格式\n'
        '- 必须消除全部 <<<<<<< / ======= / >>>>>>> 冲突标记，不得在文件中残留任何冲突标记；\n'
        '- 必须保证所有被修改的文件语法正确（覆盖 Python、JSON、TOML、YAML、XML/SVG、Shell、JavaScript 等语言），'
        '且不得破坏既有行为或引入明显语义冲突；\n'
        '- 完成编辑后，在回复末尾输出一个严格 JSON 代码块，字段必须完整且取值合法，示例如下：\n'
        '```json\n'
        '{\n'
        '  "decision": "merged_both",\n'
        '  "rationale": "双方改动兼容保留并完成语义整合。",\n'
        '  "confidence": "high"\n'
        '}\n'
        '```\n'
        '- decision 只能取 merged_both、prefer_theirs、prefer_ours、escalate_user：'
        'merged_both 表示双方改动已兼容融合；prefer_theirs 表示采用后合入方需求；'
        'prefer_ours 表示采用先合入方需求；escalate_user 表示存在无法自动裁决的矛盾，需要用户介入；\n'
        '- rationale 必须使用 1-2 句中文说明裁决理由；confidence 只能为 high、medium 或 low；\n'
        '- JSON 块必须位于回复最末尾，不要添加额外字段或额外说明文字。'
    )

    return '\n'.join(sections)


def _fallback_verdict(reason: str) -> dict[str, str]:
    """构造保守的解析失败裁决结果。"""
    return {
        'decision': 'escalate_user',
        'rationale': f'裁决 JSON 解析失败，已保守升级人工处理：{reason}',
        'confidence': 'low',
    }


def _try_parse_json_dict(text: str) -> dict[str, Any] | None:
    """尝试把完整字符串解析为 JSON 对象。"""
    if not isinstance(text, str):
        return None
    stripped = text.strip()
    if not stripped:
        return None
    try:
        parsed = json.loads(stripped)
    except (json.JSONDecodeError, TypeError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def parse_arbiter_verdict(text: str) -> dict:
    """稳健解析 AI 裁决回复中的 JSON，缺失或非法字段时保守升级人工。"""
    if not isinstance(text, str) or not text.strip():
        return _fallback_verdict('回复为空或不是文本')

    # 收集候选 JSON 对象：优先处理围栏代码块，同时扫描正文中的完整对象。
    candidates: list[tuple[int, int, dict[str, Any]]] = []

    for match in _FENCED_BLOCK_RE.finditer(text):
        block_obj = _try_parse_json_dict(match.group(1))
        if block_obj is not None:
            candidates.append((match.start(), match.end(), block_obj))

    decoder = json.JSONDecoder()
    for match in re.finditer(r'\{', text):
        start = match.start()
        try:
            obj, end = decoder.raw_decode(text, start)
        except (json.JSONDecodeError, TypeError, ValueError):
            continue
        if isinstance(obj, dict):
            candidates.append((start, end, obj))

    if not candidates:
        return _fallback_verdict('未找到可解析的 JSON 对象')

    # 取结束位置最靠后的对象作为最终裁决；嵌套对象结束位置更早，不会覆盖外层对象。
    _, _, payload = max(candidates, key=lambda item: (item[1], item[0]))

    raw_decision = payload.get('decision')
    if not isinstance(raw_decision, str) or not raw_decision.strip():
        return _fallback_verdict('缺少有效的 decision 字段')
    decision = raw_decision.strip().lower()
    if decision not in VERDICT_DECISIONS:
        return _fallback_verdict(f'decision 字段值非法：{raw_decision!r}')

    raw_rationale = payload.get('rationale')
    if not isinstance(raw_rationale, str) or not raw_rationale.strip():
        return _fallback_verdict('缺少有效的 rationale 字段')

    raw_confidence = payload.get('confidence')
    if not isinstance(raw_confidence, str) or not raw_confidence.strip():
        return _fallback_verdict('缺少有效的 confidence 字段')
    confidence = raw_confidence.strip().lower()
    if confidence not in VERDICT_CONFIDENCES:
        return _fallback_verdict(f'confidence 字段值非法：{raw_confidence!r}')

    return {
        'decision': decision,
        'rationale': raw_rationale.strip(),
        'confidence': confidence,
    }


def _resolve_under_root(root: Path, relative_path: str) -> Path:
    """把相对路径解析到沙箱根目录下；绝对路径按原样返回。"""
    path = Path(relative_path)
    if path.is_absolute():
        return path
    return root / path


def check_conflict_markers_remaining(staged_dir: Any, paths: Any) -> list[str]:
    """检查指定文件中是否仍残留 <<<<<<< / ======= / >>>>>>> 冲突标记。"""
    root = Path(staged_dir)
    result: list[str] = []
    seen: set[str] = set()
    for raw_path in _as_path_list(paths):
        if raw_path in seen:
            continue
        seen.add(raw_path)
        full_path = _resolve_under_root(root, raw_path)
        try:
            if not full_path.is_file():
                continue
            content = full_path.read_text(encoding='utf-8', errors='replace')
        except OSError:
            continue
        if _CONFLICT_MARKER_RE.search(content):
            result.append(raw_path)
    return result


def check_python_syntax(staged_dir: Any, paths: Any) -> tuple[bool, str]:
    """使用 py_compile 检查涉及的 Python 文件语法是否正确。"""
    root = Path(staged_dir)
    py_paths: list[str] = []
    seen: set[str] = set()
    for raw_path in _as_path_list(paths):
        if raw_path in seen:
            continue
        if Path(raw_path).suffix.lower() != '.py':
            continue
        seen.add(raw_path)
        py_paths.append(raw_path)

    if not py_paths:
        return True, ''

    errors: list[str] = []
    for raw_path in py_paths:
        full_path = _resolve_under_root(root, raw_path)
        if not full_path.is_file():
            errors.append(f'{raw_path}: 文件不存在')
            continue
        temp_fd, temp_name = tempfile.mkstemp(suffix='.pyc')
        os.close(temp_fd)
        try:
            py_compile.compile(str(full_path), cfile=temp_name, doraise=True)
        except py_compile.PyCompileError as exc:
            errors.append(f'{raw_path}: {exc}')
        except Exception as exc:  # 语法检查失败统一转为可读错误
            errors.append(f'{raw_path}: {exc}')
        finally:
            try:
                os.unlink(temp_name)
            except OSError:
                pass

    if errors:
        return False, 'Python 语法检查失败：\n' + '\n'.join(errors)
    return True, ''


def _resolve_node_bin() -> str:
    """查找可用的 Node.js 可执行文件，找不到时返回空字符串。"""
    preferred = Path(_PREFERRED_NODE_BIN)
    if preferred.is_file() and os.access(str(preferred), os.X_OK):
        return str(preferred)
    return shutil.which('node') or ''


def _run_syntax_command(cmd: list[str]) -> tuple[bool, str]:
    """执行外部语法校验命令，返回是否通过及输出详情。"""
    try:
        completed = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=_SYNTAX_CMD_TIMEOUT_SEC,
            check=False,
        )
    except FileNotFoundError:
        # 外部校验工具不可用时安全跳过。
        return True, ''
    except subprocess.TimeoutExpired:
        return False, f'语法校验命令超时（超过 {_SYNTAX_CMD_TIMEOUT_SEC} 秒）'
    except OSError as exc:
        return False, f'语法校验命令执行失败：{exc}'
    if completed.returncode == 0:
        return True, ''
    detail = (completed.stderr or completed.stdout or '').strip()
    if not detail:
        detail = f'退出码 {completed.returncode}'
    return False, detail


def check_merged_syntax(staged_dir: Any, paths: Any) -> tuple[bool, str]:
    """按文件扩展名检查多语言文件语法，发现错误立即汇总返回。

    支持的语言与校验方式：
    - .py：py_compile.compile；
    - .json：json.loads 严格解析；
    - .toml：tomllib.loads 严格解析；
    - .yaml / .yml：环境可用时使用 yaml.safe_load_all；
    - .xml / .svg：xml.etree.ElementTree.parse；
    - .sh / .bash：bash -n；
    - .js / .mjs / .cjs：node --check。
    不存在的文件或未知后缀安全跳过；缺少可选外部工具时同样安全跳过。
    """
    root = Path(staged_dir)
    seen: set[str] = set()
    errors: list[str] = []

    for raw_path in _as_path_list(paths):
        if raw_path in seen:
            continue
        seen.add(raw_path)
        full_path = _resolve_under_root(root, raw_path)
        # 已删除文件或目录安全跳过。
        if not full_path.is_file():
            continue

        suffix = full_path.suffix.lower()
        try:
            if suffix == '.py':
                temp_fd, temp_name = tempfile.mkstemp(suffix='.pyc')
                os.close(temp_fd)
                try:
                    py_compile.compile(str(full_path), cfile=temp_name, doraise=True)
                except py_compile.PyCompileError as exc:
                    errors.append(f'{raw_path}（Python）: {exc}')
                except Exception as exc:  # 语法检查失败统一转为可读错误
                    errors.append(f'{raw_path}（Python）: {exc}')
                finally:
                    try:
                        os.unlink(temp_name)
                    except OSError:
                        pass
            elif suffix == '.json':
                try:
                    content = full_path.read_text(encoding='utf-8', errors='replace')
                    json.loads(content)
                except json.JSONDecodeError as exc:
                    errors.append(
                        f'{raw_path}（JSON）: 第 {exc.lineno} 行第 {exc.colno} 列解析失败：{exc.msg}'
                    )
                except (TypeError, ValueError, OSError) as exc:
                    errors.append(f'{raw_path}（JSON）: {exc}')
            elif suffix == '.toml':
                try:
                    content = full_path.read_text(encoding='utf-8', errors='replace')
                    tomllib.loads(content)
                except tomllib.TOMLDecodeError as exc:
                    errors.append(f'{raw_path}（TOML）: {exc}')
                except (TypeError, ValueError, OSError) as exc:
                    errors.append(f'{raw_path}（TOML）: {exc}')
            elif suffix in ('.yaml', '.yml'):
                try:
                    import yaml  # 延迟导入，环境未安装时安全跳过
                except ImportError:
                    yaml = None
                if yaml is not None:
                    try:
                        content = full_path.read_text(encoding='utf-8', errors='replace')
                        # safe_load_all 为生成器，必须消费完才会触发解析错误。
                        list(yaml.safe_load_all(content))
                    except yaml.YAMLError as exc:
                        errors.append(f'{raw_path}（YAML）: {exc}')
                    except (TypeError, ValueError, OSError) as exc:
                        errors.append(f'{raw_path}（YAML）: {exc}')
            elif suffix in ('.xml', '.svg'):
                try:
                    ET.parse(str(full_path))
                except ET.ParseError as exc:
                    errors.append(f'{raw_path}（XML/SVG）: {exc}')
                except OSError as exc:
                    errors.append(f'{raw_path}（XML/SVG）: {exc}')
            elif suffix in ('.sh', '.bash'):
                bash_bin = shutil.which('bash')
                if bash_bin:
                    passed, detail = _run_syntax_command([bash_bin, '-n', str(full_path)])
                    if not passed:
                        errors.append(f'{raw_path}（Shell）: {detail}')
            elif suffix in ('.js', '.mjs', '.cjs'):
                node_bin = _resolve_node_bin()
                if node_bin:
                    passed, detail = _run_syntax_command([node_bin, '--check', str(full_path)])
                    if not passed:
                        errors.append(f'{raw_path}（JavaScript）: {detail}')
            # 其他未知后缀安全跳过。
        except OSError as exc:
            errors.append(f'{raw_path}: 读取文件失败：{exc}')

    if errors:
        return False, '语法检查失败：\n' + '\n'.join(errors)
    return True, ''


def _coerce_high_risk_result(result: Any) -> tuple[bool, list[str]]:
    """兼容多种外部高风险回调返回格式。"""
    if isinstance(result, tuple) and len(result) == 2:
        hit = bool(result[0])
        raw_reasons = result[1]
        if raw_reasons is None:
            reasons: list[str] = []
        elif isinstance(raw_reasons, str):
            reasons = [raw_reasons] if raw_reasons.strip() else []
        else:
            try:
                reasons = [str(item) for item in raw_reasons]
            except TypeError:
                reasons = [str(raw_reasons)]
        if hit and not reasons:
            reasons = ['外部高风险判定命中']
        return hit, reasons
    if isinstance(result, dict):
        hit = bool(
            result.get('high_risk')
            if 'high_risk' in result
            else result.get('is_high_risk', result.get('hit', False))
        )
        raw_reasons = result.get('reasons', result.get('high_risk_reasons', []))
        if raw_reasons is None:
            reasons = []
        elif isinstance(raw_reasons, str):
            reasons = [raw_reasons] if raw_reasons.strip() else []
        else:
            try:
                reasons = [str(item) for item in raw_reasons]
            except TypeError:
                reasons = [str(raw_reasons)]
        if hit and not reasons:
            reasons = ['外部高风险判定命中']
        return hit, reasons
    if isinstance(result, bool):
        return result, (['外部高风险判定命中'] if result else [])
    if isinstance(result, (list, set)):
        reasons = [str(item) for item in result]
        return bool(reasons), reasons
    hit = bool(result)
    return hit, (['外部高风险判定命中'] if hit else [])


def _call_high_risk_checker(
    checker: Any,
    conflict_paths: list[str],
    deleted_paths: list[str],
    extra_patterns: Any = None,
) -> Any:
    """调用外部高风险判定回调，兼容单参数回调与可选 extra_patterns 关键字。"""
    try:
        signature = inspect.signature(checker)
    except (TypeError, ValueError):
        return checker(conflict_paths, deleted_paths)

    # 仅当回调签名显式接受 extra_patterns 时才传入项目自定义模式。
    if extra_patterns:
        try:
            signature.bind(conflict_paths, deleted_paths, extra_patterns=extra_patterns)
        except TypeError:
            pass
        else:
            return checker(conflict_paths, deleted_paths, extra_patterns=extra_patterns)

    for args in ((conflict_paths, deleted_paths), (conflict_paths,), ()):
        try:
            signature.bind(*args)
        except TypeError:
            continue
        return checker(*args)
    return checker(conflict_paths, deleted_paths)


def _normalize_ai_result(raw: Any) -> tuple[str, str]:
    """把调用器返回值统一拆分为回复文本与模型名。"""
    if isinstance(raw, str):
        return raw, ''
    if isinstance(raw, dict):
        text = ''
        for key in ('text', 'content', 'reply', 'output', 'response', 'message', 'verdict_text'):
            value = raw.get(key)
            if isinstance(value, str):
                text = value
                break
        if not text:
            if any(key in raw for key in ('decision', 'rationale', 'confidence')):
                text = json.dumps(raw, ensure_ascii=False, default=str)
            else:
                text = str(raw)
        model = ''
        for key in ('model', 'model_name', 'engine', 'arbiter_model'):
            value = raw.get(key)
            if value:
                model = str(value)
                break
        return text, model
    if isinstance(raw, (tuple, list)):
        if len(raw) >= 2 and isinstance(raw[0], str) and isinstance(raw[1], str):
            first, second = raw[0], raw[1]
            # 常见返回为 (text, model)，同时兼容 (model, text)。
            if ('{' in second and '{' not in first) or (len(second) > len(first) * 2 and '{' in second):
                return second, first
            return first, second
        if len(raw) == 1:
            return _normalize_ai_result(raw[0])
        if len(raw) >= 2:
            return str(raw[0]), str(raw[1]) if raw[1] else ''
        return '', ''
    if raw is None:
        return '', ''
    if hasattr(raw, 'text') or hasattr(raw, 'content'):
        text = getattr(raw, 'text', None) or getattr(raw, 'content', None) or ''
        model = getattr(raw, 'model', None) or getattr(raw, 'model_name', None) or ''
        return str(text), str(model) if model else ''
    return str(raw), ''


def _resolve_invoker_model(invoke_ai_fn: Any) -> str:
    """尝试从调用器对象上读取默认模型名。"""
    for attr in ('model', 'model_name', 'arbiter_model'):
        value = getattr(invoke_ai_fn, attr, None)
        if value:
            return str(value)
    return ''


def _coerce_verify_result(result: Any) -> tuple[bool, str]:
    """兼容多种验测回调返回格式，统一为是否通过与详情。"""
    if isinstance(result, bool):
        return result, '' if result else '验测返回失败'
    if isinstance(result, dict):
        passed = bool(
            result.get('passed')
            if 'passed' in result
            else result.get('ok', result.get('success', False))
        )
        detail = ''
        for key in ('summary', 'detail', 'output', 'error', 'log', 'message'):
            value = result.get(key)
            if value:
                detail = _stringify_text(value)
                break
        return passed, detail
    if isinstance(result, (tuple, list)):
        if not result:
            return False, '验测未返回结果'
        passed = bool(result[0])
        detail = _stringify_text(result[1]) if len(result) > 1 else ''
        return passed, detail
    return bool(result), '' if result else '验测返回失败'


def _build_pending_result(
    *,
    rationale: str,
    high_risk_reasons: list[str] | None = None,
    model: str = '',
    rounds: int = 0,
    remaining_conflict_paths: list[str] | None = None,
    syntax_ok: bool = True,
    syntax_error: str = '',
    verify_failure_log: str = '',
    confidence: str = 'low',
    decision: str = 'escalate_user',
    message: str = '',
) -> dict[str, Any]:
    """构造冲突待人工处理的统一返回结构。"""
    return {
        'status': 'conflict_pending',
        'decision': decision,
        'rationale': rationale,
        'confidence': confidence,
        'model': model,
        'rounds': rounds,
        'verify_passed': False,
        'high_risk_reasons': list(high_risk_reasons or []),
        'remaining_conflict_paths': list(remaining_conflict_paths or []),
        'syntax_ok': syntax_ok,
        'syntax_error': syntax_error,
        'verify_failure_log': verify_failure_log,
        'message': message or rationale,
    }


async def run_merge_arbiter(
    *,
    staged_dir: Any,
    workspace_dir: Any,
    conflict_entries: Any,
    ours_context: Any,
    theirs_context: Any,
    policy: str = DEFAULT_CONFLICT_POLICY,
    deleted_paths: Any = None,
    verify_cmds: Any = None,
    user_instruction: str = '',
    invoke_ai_fn: Any = None,
    run_verify_fn: Any = None,
    high_risk_checker: Any = None,
    max_repair_rounds: int = 1,
    ecosystems: Any = None,
    extra_high_risk_patterns: Any = None,
    default_verify_cmds: Any = None,
) -> dict[str, Any]:
    """执行独立 AI 冲突裁决主流程。

    流程包括：高风险红线检查、manual 策略拦截、AI 裁决、冲突标记与多语言语法硬检、
    可选验测回调，以及最多 max_repair_rounds 轮失败修复。
    """
    normalized_policy = normalize_conflict_policy(policy)
    conflict_paths = _extract_conflict_paths(conflict_entries)
    deleted = _as_path_list(deleted_paths)
    instruction = str(user_instruction or '').strip()

    def _normalize_cmds(value: Any) -> list[str]:
        """把验测命令配置统一为字符串列表。"""
        if value is None:
            return []
        if isinstance(value, str):
            return [value] if value.strip() else []
        try:
            raw_items = list(value)
        except TypeError:
            raw_items = [value]
        result: list[str] = []
        for item in raw_items:
            if item is None:
                continue
            text = str(item).strip()
            if text:
                result.append(text)
        return result

    # 调用方未显式传入 verify_cmds 时，使用项目级默认验测命令。
    if verify_cmds is None:
        verify_list = _normalize_cmds(default_verify_cmds)
    else:
        verify_list = _normalize_cmds(verify_cmds)

    # 1）无用户补充指令时先执行高风险红线判定。
    if not instruction:
        checker = high_risk_checker or default_detect_high_risk_conflicts
        try:
            high_risk_raw = _call_high_risk_checker(
                checker,
                conflict_paths,
                deleted,
                extra_patterns=extra_high_risk_patterns,
            )
            if inspect.isawaitable(high_risk_raw):
                high_risk_raw = await high_risk_raw
            is_high_risk, high_risk_reasons = _coerce_high_risk_result(high_risk_raw)
        except Exception as exc:  # 外部回调异常按保守止损处理
            return _build_pending_result(
                rationale=f'高风险红线判定回调执行异常，已保守止损升级人工处理：{exc}',
                high_risk_reasons=[f'高风险判定回调异常：{exc}'],
            )
        if is_high_risk:
            reason_text = '；'.join(high_risk_reasons) if high_risk_reasons else '命中高风险红线'
            return _build_pending_result(
                rationale=f'命中高风险合并红线，已直接止损升级人工处理：{reason_text}',
                high_risk_reasons=high_risk_reasons,
            )

        # 2）manual 策略且无用户补充指令时直接升级人工。
        if normalized_policy == 'manual':
            return _build_pending_result(
                rationale='冲突策略为 manual 且未提供用户补充指令，已升级人工处理。',
                message='manual 策略禁止自动裁决，需要人工确认合并方案。',
            )

    # 3）未配置 AI 裁决调用器时无法自动裁决。
    if invoke_ai_fn is None:
        return _build_pending_result(
            rationale='未配置裁决调用器（invoke_ai_fn 为空），无法自动裁决冲突，已升级人工处理。',
            message='未配置裁决调用器，请提供 invoke_ai_fn 后重试。',
        )

    try:
        repair_rounds = max(0, int(max_repair_rounds))
    except (TypeError, ValueError):
        repair_rounds = 0
    total_calls = 1 + repair_rounds

    rounds = 0
    model = ''
    verify_failure_log = ''

    for attempt in range(total_calls):
        prompt = build_arbiter_prompt(
            conflict_entries=conflict_entries,
            ours_context=ours_context,
            theirs_context=theirs_context,
            policy=normalized_policy,
            user_instruction=instruction,
            verify_failure_log=verify_failure_log,
            ecosystems=ecosystems,
        )
        rounds += 1
        try:
            raw_result = invoke_ai_fn(prompt, cwd=str(staged_dir))
            if inspect.isawaitable(raw_result):
                raw_result = await raw_result
        except Exception as exc:  # AI 调用失败按止损返回
            return _build_pending_result(
                rationale=f'AI 裁决调用失败，已升级人工处理：{exc}',
                model=model,
                rounds=rounds,
                verify_failure_log=verify_failure_log,
            )

        response_text, raw_model = _normalize_ai_result(raw_result)
        if raw_model:
            model = raw_model
        elif not model:
            model = _resolve_invoker_model(invoke_ai_fn)

        verdict = parse_arbiter_verdict(response_text)

        # 4）AI 主动要求升级人工时立即止损，不再执行后续校验。
        if verdict['decision'] == 'escalate_user':
            return _build_pending_result(
                rationale=verdict['rationale'],
                decision='escalate_user',
                confidence=verdict['confidence'],
                model=model,
                rounds=rounds,
                verify_failure_log=verify_failure_log,
            )

        # 5）硬性检查残留冲突标记、多语言语法以及可选验测。
        remaining_markers = check_conflict_markers_remaining(staged_dir, conflict_paths)
        syntax_ok, syntax_error = check_merged_syntax(staged_dir, conflict_paths)

        failure_parts: list[str] = []
        if remaining_markers:
            failure_parts.append(
                '以下文件仍残留合并冲突标记（<<<<<<< / ======= / >>>>>>>）：'
                + '、'.join(remaining_markers)
            )
        if not syntax_ok:
            failure_parts.append(syntax_error)

        if run_verify_fn is not None:
            try:
                verify_raw = run_verify_fn(str(staged_dir), verify_list)
                if inspect.isawaitable(verify_raw):
                    verify_raw = await verify_raw
                verify_passed, verify_detail = _coerce_verify_result(verify_raw)
            except Exception as exc:  # 验测回调异常视为失败并允许修复
                verify_passed = False
                verify_detail = f'验测回调执行异常：{exc}'
            if not verify_passed:
                if verify_detail:
                    failure_parts.append(f'验测未通过：{verify_detail}')
                else:
                    failure_parts.append('验测未通过')

        if not failure_parts:
            # 7）全部校验与验测通过，返回合并成功结果。
            return {
                'status': 'arbiter_merged',
                'decision': verdict['decision'],
                'rationale': verdict['rationale'],
                'confidence': verdict['confidence'],
                'model': model or 'unknown',
                'rounds': rounds,
                'verify_passed': True,
                'high_risk_reasons': [],
                'remaining_conflict_paths': [],
                'syntax_ok': True,
                'syntax_error': '',
                'verify_failure_log': '',
                'message': 'AI 裁决与硬性校验、验测均已通过。',
            }

        verify_failure_log = '\n\n'.join(part for part in failure_parts if part)

        # 6）仍有修复轮次时携带失败日志再调一轮 AI；否则止损。
        if attempt < total_calls - 1:
            continue

        return _build_pending_result(
            rationale=(
                'AI 裁决后冲突标记、语法校验或验测仍未通过，已止损升级人工处理：'
                + verify_failure_log
            ),
            model=model or 'unknown',
            rounds=rounds,
            remaining_conflict_paths=remaining_markers,
            syntax_ok=syntax_ok,
            syntax_error=syntax_error,
            verify_failure_log=verify_failure_log,
        )

    # 理论上不会到达此处，保留保守兜底。
    return _build_pending_result(
        rationale='裁决流程未获得有效结果，已保守升级人工处理。',
        model=model,
        rounds=rounds,
        verify_failure_log=verify_failure_log,
    )
