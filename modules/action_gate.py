"""动作级审批闸门（Muse Sentinel）。

对敏感写操作（发邮件、外部 webhook 写入、外部 IM、高危命令、表单提交等）
在真正执行前强制挂起，等待用户通过 Web / IM 明确批准或拒绝：

- evaluate_action_policy：只读动作直接放行；危险命令升格 critical；写操作硬挂起；
- sanitize_action_payload：递归脱敏 password/secret/token/api_key/authorization/cookie
  等敏感字段并截断超长值，保证审批预览不泄露凭据；
- ActionGateManager：审批单的创建、批准、拒绝与受控执行。
  批准动作经 db.decide_action_approval 原子落状态，天然防重放：
  非 pending 状态的审批单不会二次触发执行器；
- parse_im_approval_command：解析 IM 文本指令（/approve A102 备注 等），
  供 im_channels.py 直接复用。

本模块通过鸭子类型调用 db 层审批契约方法（create_action_approval /
decide_action_approval / mark_action_approval_executed / expire_stale_action_approvals），
不修改 db.py。
"""
from __future__ import annotations

import asyncio
import inspect
import json
import logging
import os
import re
import threading
import time
from typing import Any, Callable

from modules.command_safety import analyze_command

# 合法动作类型白名单：只有这些类型允许进入审批闸门。
VALID_ACTION_TYPES = (
    'send_email', 'webhook_write', 'external_im',
    'shell_high_risk', 'browser_submit', 'custom',
    'file_write', 'file_delete', 'shell_exec', 'mcp_tool',
)

# 合法风险等级白名单：审批单只允许落这三档。
VALID_RISK_LEVELS = ('medium', 'high', 'critical')

# 各动作类型的默认风险档位。
_ACTION_DEFAULT_RISK = {
    'send_email': 'medium',
    'external_im': 'medium',
    'webhook_write': 'high',
    'browser_submit': 'high',
    'shell_high_risk': 'critical',
    'custom': 'medium',
    'file_write': 'medium',
    'file_delete': 'high',
    'shell_exec': 'high',
    'mcp_tool': 'medium',
}

# 托管 Auto 模式下禁止会话授权/需要重点拦截的系统目录。
_SYSTEM_DIRS = ('/etc', '/usr', '/bin', '/sbin', '/boot', '/root', '/var', '/sys', '/proc')

# 敏感文件/目录特征。
_SENSITIVE_PATH_COMPONENTS = (
    '.git', '.ssh', '.aws', '.gnupg', '.kube', '.docker',
)
_SENSITIVE_FILENAMES = (
    'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
    '.npmrc', '.pypirc', '.netrc', '.git-credentials',
    'credentials', 'credentials.json', 'secret', 'secrets',
)
_SENSITIVE_EXTS = ('.pem', '.key', '.p12', '.pfx', '.jks', '.keystore')

# MCP 工具名中代表只读的词元与代表写入/执行风险的词元。
_MCP_READONLY_TOKENS = (
    'read', 'get', 'list', 'search', 'query', 'lookup', 'inspect',
    'stat', 'show', 'view', 'fetch', 'find', 'describe', 'help', 'info',
)
_MCP_WRITE_OR_EXEC_TOKENS = (
    'write', 'edit', 'create', 'delete', 'remove', 'rm', 'move', 'rename',
    'update', 'modify', 'patch', 'apply', 'save', 'execute', 'exec', 'run',
    'shell', 'bash', 'command', 'terminal', 'submit', 'send', 'post', 'put',
)

# 风险等级从低到高的排序表，用于“只升不降”合并。
_RISK_ORDER = {'medium': 1, 'high': 2, 'critical': 3}

# 危险命令特征（小写匹配）：payload 中出现任一特征即升格 critical。
CRITICAL_COMMAND_PATTERNS = (
    'rm -rf', 'rm -fr', 'drop table', 'drop database', 'truncate table',
    'systemctl restart', 'systemctl stop', 'systemctl disable',
    'iptables', 'mkfs', 'dd if=', 'shutdown', 'reboot', 'halt',
    'kill -9', 'chmod -r 777', '> /dev/sd', 'format c:', 'fork bomb',
)

# 敏感字段关键词（子串匹配，键名统一小写并把连字符归一为下划线）。
SENSITIVE_KEY_PATTERNS = (
    'password', 'passwd', 'secret', 'token', 'api_key', 'apikey',
    'authorization', 'cookie', 'auth',
)

# 脱敏后的占位值。
MASKED_VALUE = '***'

# 单个字符串字段的最大保留长度（超出截断并标注）。
PAYLOAD_MAX_STR_LEN = 500

# 容器（dict/list）最大条目数，防止超大 payload 撑爆审批预览。
PAYLOAD_MAX_ITEMS = 50

# 递归最大深度，超过深度直接折叠为占位字符串。
PAYLOAD_MAX_DEPTH = 6

# IM 审批指令正则：斜杠命令式（/approve A102 备注）。
_IM_SLASH_RE = re.compile(
    r'^/(approve|reject)\s+([A-Za-z]{1,4}\d{1,8})(?:\s+(.*))?$',
    re.IGNORECASE,
)
# IM 审批指令正则：中文动词式（批准 A102 备注）。
_IM_CN_RE = re.compile(
    r'^(批准|拒绝)\s*([A-Za-z]{1,4}\d{1,8})(?:[\s,，:：]+(.*))?$'
)


def _is_sensitive_key(key: str) -> bool:
    """判断字段名是否命中敏感关键词（大小写与连字符归一后子串匹配）。"""
    norm = str(key).strip().lower().replace('-', '_').replace(' ', '_')
    return any(pattern in norm for pattern in SENSITIVE_KEY_PATTERNS)


def _truncate_str(value: str, max_len: int = PAYLOAD_MAX_STR_LEN) -> str:
    """超长字符串截断并追加标注，保证审批预览体积可控。"""
    if len(value) <= max_len:
        return value
    return value[:max_len] + f'…(截断，原长{len(value)}字符)'


def sanitize_action_payload(payload: dict | None) -> dict:
    """递归脱敏审批 payload：敏感字段置为掩码、超长值截断、结构收敛。

    规则：
    - 命中 password/secret/token/api_key/authorization/cookie 等关键词的
      字段值一律替换为 '***'（保留字段名，方便用户理解被隐藏的内容）；
    - 字符串值超过上限截断；dict/list 条目数超限裁剪；深度超限折叠；
    - 非 JSON 安全类型（对象/字节等）转字符串再截断；
    - 非法输入（None/非 dict）一律返回空 dict。
    """
    if not isinstance(payload, dict):
        return {}

    def _walk(value: Any, depth: int) -> Any:
        if depth > PAYLOAD_MAX_DEPTH:
            return '…(层级过深，已折叠)'
        if isinstance(value, dict):
            items = list(value.items())[:PAYLOAD_MAX_ITEMS]
            out: dict = {}
            for key, val in items:
                if _is_sensitive_key(key):
                    out[str(key)] = MASKED_VALUE
                else:
                    out[str(key)] = _walk(val, depth + 1)
            if len(value) > PAYLOAD_MAX_ITEMS:
                out['…'] = f'(其余{len(value) - PAYLOAD_MAX_ITEMS}项已省略)'
            return out
        if isinstance(value, (list, tuple)):
            items = list(value)[:PAYLOAD_MAX_ITEMS]
            out_list = [_walk(item, depth + 1) for item in items]
            if len(value) > PAYLOAD_MAX_ITEMS:
                out_list.append(f'…(其余{len(value) - PAYLOAD_MAX_ITEMS}项已省略)')
            return out_list
        if isinstance(value, bool) or value is None:
            return value
        if isinstance(value, (int, float)):
            return value
        # 其余类型（含 str/bytes/对象）统一转字符串并截断。
        return _truncate_str(str(value))

    return _walk(payload, 0)


def _scan_critical_commands(payload: dict | None) -> list[str]:
    """扫描 payload 文本中出现的危险命令特征，返回命中的特征列表。"""
    if not isinstance(payload, dict):
        return []
    try:
        text = json.dumps(payload, ensure_ascii=False, default=str).lower()
    except (TypeError, ValueError):
        text = str(payload).lower()
    return [p for p in CRITICAL_COMMAND_PATTERNS if p in text]


def evaluate_action_policy(
    action_type: str,
    payload: dict | None = None,
    *,
    read_only: bool = False,
) -> dict:
    """评估动作策略：是否需要人工审批、风险档位与依据。

    规则：
    - read_only=True：只读动作直接放行，requires_approval=False；
    - payload 命中危险命令特征（rm -rf / DROP TABLE / systemctl restart /
      iptables 等）：风险升格 critical，强制审批；
    - 发邮件 / 外部写操作 / 表单提交等写动作：requires_approval=True；
    - 未知动作类型：按最保守策略处理（视为 critical 并强制审批）。
    """
    base = {
        'action_type': action_type,
        'valid': action_type in VALID_ACTION_TYPES,
        'read_only': bool(read_only),
        'requires_approval': True,
        'risk_level': 'critical',
        'matched_patterns': [],
        'reason': '',
    }
    # 只读动作：不产生外部副作用，直接放行。
    if read_only:
        base['risk_level'] = 'low'
        base['requires_approval'] = False
        base['reason'] = '只读动作，无外部副作用，直接放行'
        return base
    # 未知动作类型：fail-safe，按最保守策略强制审批。
    if action_type not in VALID_ACTION_TYPES:
        base['reason'] = f'未知动作类型 {action_type!r}，按最保守策略强制审批'
        return base
    # 危险命令特征扫描：命中即升格 critical（覆盖默认档位，只升不降）。
    matched = _scan_critical_commands(payload)
    if matched:
        base['risk_level'] = 'critical'
        base['matched_patterns'] = matched
        base['requires_approval'] = True
        base['reason'] = f'payload 命中危险命令特征：{", ".join(matched)}，升格 critical'
        return base
    # 常规写动作：按类型默认档位强制审批。
    base['risk_level'] = _ACTION_DEFAULT_RISK[action_type]
    base['requires_approval'] = True
    base['reason'] = f'外部写操作（{action_type}），需人工批准后执行'
    return base


def _risk_max(a: str, b: str) -> str:
    """取两档风险中更高的一档（未知档位按 critical 兜底）。"""
    return a if _RISK_ORDER.get(a, 3) >= _RISK_ORDER.get(b, 3) else b


# ---------------------------------------------------------------------------
# 托管 Auto：路径安全校验与统一策略评估
# ---------------------------------------------------------------------------
def _normalize_path(raw_path: str, workspace_root: str | None) -> tuple[str, str]:
    """使用 expanduser + realpath 规范化路径，返回 (规范路径, 原始绝对路径)。"""
    text = str(raw_path or '').strip()
    if not text:
        return '', ''
    expanded = os.path.expanduser(text)
    if workspace_root and not os.path.isabs(expanded):
        expanded = os.path.join(str(workspace_root), expanded)
    abs_path = os.path.abspath(expanded)
    # realpath 会解析符号链接，从而识别 symlink 逃逸工作区。
    resolved = os.path.realpath(abs_path)
    return resolved, abs_path


def _is_path_inside(path: str, workspace_root: str | None) -> bool:
    """判断规范路径是否位于工作区内。"""
    if not workspace_root or not path:
        return False
    try:
        root = os.path.realpath(os.path.abspath(str(workspace_root)))
        return os.path.commonpath([root, path]) == root
    except (ValueError, OSError):
        return False


def _path_sensitive_reason(path: str, raw_path: str = '') -> str:
    """检测敏感文件/目录/系统目录，返回命中原因（空串代表不敏感）。"""
    if not path:
        return ''
    lower = path.lower()
    base = os.path.basename(lower)
    raw_lower = str(raw_path or '').lower()
    # 系统目录前缀（按路径边界匹配）。
    for sys_dir in _SYSTEM_DIRS:
        if lower == sys_dir or lower.startswith(sys_dir + '/'):
            return f'系统目录路径：{sys_dir}'
    # 路径组件中的 .git/.ssh 等敏感目录（同时检查未解析的原始路径）。
    parts = [p for p in lower.replace('\\', '/').split('/') if p]
    raw_parts = [p for p in raw_lower.replace('\\', '/').split('/') if p]
    for comp in _SENSITIVE_PATH_COMPONENTS:
        if comp in parts or comp in raw_parts:
            return f'敏感目录/文件：{comp}'
    # .env 及 .env.* 文件。
    if base == '.env' or base.startswith('.env.') or any(
            p == '.env' or p.startswith('.env.') for p in raw_parts):
        return '.env 环境变量/凭据文件'
    if base in _SENSITIVE_FILENAMES or any(p in _SENSITIVE_FILENAMES for p in raw_parts):
        return f'凭据/私钥相关文件：{base}'
    if base.endswith(_SENSITIVE_EXTS):
        return f'私钥/证书文件：{base}'
    if 'credential' in base or 'secret' in base or 'private_key' in base:
        return f'凭据相关文件：{base}'
    return ''


def _extract_path(payload: dict | None) -> str:
    """从 payload 中提取待操作文件路径（兼容常见字段名）。"""
    if not isinstance(payload, dict):
        return ''
    for key in ('path', 'file_path', 'target_path', 'filepath', 'file', 'target'):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ''


def _extract_command(payload: dict | None) -> str:
    """从 payload 中提取待执行命令字符串。"""
    if not isinstance(payload, dict):
        return ''
    for key in ('command', 'cmd', 'command_line', 'shell_command'):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ''


def _extract_mcp_tool(payload: dict | None) -> tuple[str, str]:
    """提取 MCP 工具名与描述文本，供只读/高危判定。"""
    if not isinstance(payload, dict):
        return '', ''
    name = ''
    for key in ('tool_name', 'tool', 'name', 'mcp_tool'):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            name = value.strip()
            break
    desc = ''
    for key in ('description', 'title'):
        value = payload.get(key)
        if isinstance(value, str):
            desc += ' ' + value.lower()
    return name, desc.strip()


def _sanitize_for_diff(payload: dict | None) -> dict:
    """生成审批预览用的精简摘要（强制脱敏，避免泄露凭据）。"""
    if not isinstance(payload, dict):
        return {}
    preview: dict[str, Any] = {}
    for key in ('path', 'file_path', 'target_path', 'command', 'cmd',
                'tool_name', 'tool', 'name', 'summary'):
        if key in payload:
            preview[key] = payload[key]
    return sanitize_action_payload(preview)


def _session_grants_contains(session_grants: Any, thread_id: str | None,
                             rule_key: str) -> bool:
    """判断 session_grants 是否包含当前 thread 的 rule_key。

    session_grants 支持两种形态：
    - 直接是 rule_key 的集合/列表（由调用方已按 thread 过滤）；
    - {thread_id: set/list[rule_key]} 映射（按 thread_id 隔离）。
    """
    if not rule_key or not session_grants:
        return False
    if isinstance(session_grants, dict):
        granted = session_grants.get(str(thread_id or ''))
        if granted is None:
            return False
    else:
        granted = session_grants
    if isinstance(granted, (str, bytes)):
        return str(granted) == rule_key
    try:
        return rule_key in granted
    except TypeError:
        return False


def _managed_result(
    *,
    decision: str,
    requires_approval: bool,
    risk_level: str,
    level: str,
    reason: str,
    allow_session_grant: bool = False,
    session_rule_key: str = '',
    safety_detail: dict | None = None,
    diff_summary: dict | None = None,
    granted_by_session: bool = False,
) -> dict:
    """构造 evaluate_managed_auto 的统一返回字典。"""
    return {
        'decision': decision,
        'requires_approval': bool(requires_approval),
        'risk_level': risk_level,
        'level': level,
        'reason': reason,
        'allow_session_grant': bool(allow_session_grant),
        'session_rule_key': session_rule_key,
        'safety_detail': safety_detail if isinstance(safety_detail, dict) else {},
        'diff_summary': diff_summary if isinstance(diff_summary, dict) else {},
        'granted_by_session': bool(granted_by_session),
    }


def evaluate_managed_auto(
    action_type: str,
    payload: dict | None,
    workspace_root: str | None,
    thread_id: str | None = None,
    *,
    session_grants: Any = None,
) -> dict:
    """托管 Auto 模式统一动作策略：安全操作直接放行，其余挂起审批。

    返回统一字典：
    {decision, requires_approval, risk_level, level, reason,
     allow_session_grant, session_rule_key, safety_detail, diff_summary,
     granted_by_session}
    """
    safe_payload = payload if isinstance(payload, dict) else {}
    diff_summary = _sanitize_for_diff(safe_payload)

    if not isinstance(payload, dict):
        return _managed_result(
            decision='require_approval', requires_approval=True,
            risk_level='high', level='unsafe',
            reason='payload 非法或缺失，Fail-Closed 挂起审批',
            safety_detail={'parse_uncertain': True}, diff_summary={},
        )

    if action_type not in VALID_ACTION_TYPES:
        return _managed_result(
            decision='require_approval', requires_approval=True,
            risk_level='critical', level='unsafe',
            reason=f'未知动作类型 {action_type!r}，按最保守策略挂起审批',
            safety_detail={'valid': False}, diff_summary=diff_summary,
        )

    # 1) 文件写入：仅工作区内、非敏感路径可直接放行；其余挂起审批。
    if action_type == 'file_write':
        raw_path = _extract_path(payload)
        if not raw_path:
            return _managed_result(
                decision='require_approval', requires_approval=True,
                risk_level='high', level='unsafe',
                reason='file_write 缺少目标路径，Fail-Closed 挂起审批',
                safety_detail={'parse_uncertain': True},
                diff_summary=diff_summary,
            )
        resolved, abs_path = _normalize_path(raw_path, workspace_root)
        inside = _is_path_inside(resolved, workspace_root)
        sensitive = _path_sensitive_reason(resolved, raw_path)
        detail = {
            'path': resolved or abs_path,
            'in_workspace': inside,
            'sensitive': sensitive,
        }
        if inside and not sensitive:
            return _managed_result(
                decision='allow', requires_approval=False,
                risk_level='low', level='safe',
                reason='工作区内普通文件写入，直接放行',
                safety_detail=detail, diff_summary=diff_summary,
            )
        # 敏感文件（.env/凭据/.git/系统目录）禁止生成会话授权规则；
        # 普通越界写入可按路径规则授予本会话白名单。
        if sensitive:
            return _managed_result(
                decision='require_approval', requires_approval=True,
                risk_level='high', level='risky',
                reason=f'写入敏感路径需审批：{sensitive}',
                allow_session_grant=False,
                safety_detail=detail, diff_summary=diff_summary,
            )
        rule_key = f'file_write:{resolved or abs_path}'
        if _session_grants_contains(session_grants, thread_id, rule_key):
            return _managed_result(
                decision='allow', requires_approval=False,
                risk_level='high', level='risky',
                reason='命中本会话白名单，放行工作区外普通写入',
                allow_session_grant=True, session_rule_key=rule_key,
                safety_detail=detail, diff_summary=diff_summary,
                granted_by_session=True,
            )
        return _managed_result(
            decision='require_approval', requires_approval=True,
            risk_level='high', level='risky',
            reason='工作区外路径写入，挂起审批',
            allow_session_grant=True, session_rule_key=rule_key,
            safety_detail=detail, diff_summary=diff_summary,
        )

    # 2) 文件删除：一律 destructive 挂起审批，禁止会话授权。
    if action_type == 'file_delete':
        raw_path = _extract_path(payload)
        resolved, abs_path = _normalize_path(raw_path, workspace_root) if raw_path else ('', '')
        detail = {
            'path': resolved or abs_path, 'in_workspace': _is_path_inside(resolved, workspace_root),
            'sensitive': _path_sensitive_reason(resolved, raw_path) if resolved else '',
        }
        return _managed_result(
            decision='require_approval', requires_approval=True,
            risk_level='critical', level='destructive',
            reason='file_delete 删除文件属于破坏性操作，必须人工审批',
            allow_session_grant=False, safety_detail=detail,
            diff_summary=diff_summary,
        )

    # 3) shell 命令：交给 Fail-Closed 词法分析器。
    if action_type == 'shell_exec':
        command = _extract_command(payload)
        if not command:
            return _managed_result(
                decision='require_approval', requires_approval=True,
                risk_level='high', level='unsafe',
                reason='shell_exec 缺少命令行，Fail-Closed 挂起审批',
                safety_detail={'parse_uncertain': True},
                diff_summary=diff_summary,
            )
        safety = analyze_command(command, workspace_root)
        detail = safety.to_dict()
        if safety.level == 'safe':
            return _managed_result(
                decision='allow', requires_approval=False,
                risk_level=safety.risk_level, level=safety.level,
                reason=safety.reason, allow_session_grant=safety.allow_session_grant,
                session_rule_key=safety.rule_key,
                safety_detail=detail, diff_summary=diff_summary,
            )
        # 仅非 destructive 且 allow_session_grant=True 才可基于会话白名单放行。
        grantable = (
            safety.level not in ('destructive', 'unsafe')
            and safety.allow_session_grant
            and not safety.parse_uncertain
        )
        rule_key = safety.rule_key if grantable else ''
        if grantable and _session_grants_contains(session_grants, thread_id, rule_key):
            return _managed_result(
                decision='allow', requires_approval=False,
                risk_level=safety.risk_level, level=safety.level,
                reason=f'命中本会话白名单（{rule_key}），放行 {safety.level} 命令',
                allow_session_grant=True, session_rule_key=rule_key,
                safety_detail=detail, diff_summary=diff_summary,
                granted_by_session=True,
            )
        return _managed_result(
            decision='require_approval', requires_approval=True,
            risk_level=safety.risk_level if safety.risk_level in VALID_RISK_LEVELS else 'high',
            level=safety.level or 'unsafe', reason=safety.reason,
            allow_session_grant=bool(grantable), session_rule_key=rule_key,
            safety_detail=detail, diff_summary=diff_summary,
        )

    # 4) MCP 工具：只读工具放行，写入/执行/未知工具挂起审批。
    if action_type == 'mcp_tool':
        tool_name, desc = _extract_mcp_tool(payload)
        tokens = set(re.findall(r'[a-z0-9]+', (tool_name + ' ' + desc).lower()))
        detail = {'tool': tool_name, 'readonly_tokens': sorted(tokens)}
        if not tool_name and not desc:
            return _managed_result(
                decision='require_approval', requires_approval=True,
                risk_level='high', level='unsafe',
                reason='mcp_tool 缺少工具名，Fail-Closed 挂起审批',
                safety_detail=detail, diff_summary=diff_summary,
            )
        risky_hit = sorted(tokens & set(_MCP_WRITE_OR_EXEC_TOKENS))
        explicit_readonly = payload.get('read_only') is True or payload.get('readonly') is True
        readonly_hit = sorted(tokens & set(_MCP_READONLY_TOKENS))
        explicit_risk = str(payload.get('risk_level') or '').strip().lower()
        # 显式声明 high/critical 风险必须强制审批，绝不允许被 read_only=True 覆盖放行。
        if explicit_risk in ('critical', 'high'):
            detail['explicit_risk'] = explicit_risk
            return _managed_result(
                decision='require_approval', requires_approval=True,
                risk_level=explicit_risk,
                level='destructive' if explicit_risk == 'critical' else 'risky',
                reason=f'MCP 工具显式声明风险等级 {explicit_risk}，强制挂起审批',
                allow_session_grant=explicit_risk == 'high',
                session_rule_key=f'mcp:{tool_name or desc}' if explicit_risk == 'high' else '',
                safety_detail=detail, diff_summary=diff_summary,
            )
        if not risky_hit and (explicit_readonly or readonly_hit):
            return _managed_result(
                decision='allow', requires_approval=False,
                risk_level='low', level='safe',
                reason=f'MCP 只读工具直接放行：{tool_name or desc}',
                safety_detail=detail, diff_summary=diff_summary,
            )
        rule_key = f'mcp:{tool_name or desc}'
        if _session_grants_contains(session_grants, thread_id, rule_key):
            return _managed_result(
                decision='allow', requires_approval=False,
                risk_level='high', level='risky',
                reason=f'命中本会话白名单（{rule_key}），放行 MCP 工具',
                allow_session_grant=True, session_rule_key=rule_key,
                safety_detail=detail, diff_summary=diff_summary,
                granted_by_session=True,
            )
        return _managed_result(
            decision='require_approval', requires_approval=True,
            risk_level='high', level='risky',
            reason=f'MCP 非只读/高危工具需审批：{tool_name or "未知工具"}',
            allow_session_grant=True, session_rule_key=rule_key,
            safety_detail=detail, diff_summary=diff_summary,
        )

    # 5) 其他已有动作类型保持原有策略评估语义，托管 Auto 下挂起审批。
    policy = evaluate_action_policy(action_type, safe_payload)
    return _managed_result(
        decision='require_approval', requires_approval=True,
        risk_level=policy['risk_level'], level='risky',
        reason=policy['reason'],
        safety_detail=policy, diff_summary=diff_summary,
    )


class ActionGateManager:
    """动作审批闸门管理器：审批单创建 / 批准 / 拒绝 / 受控执行。"""

    def __init__(
        self,
        db: Any,
        *,
        broadcast_fn: Callable[[dict], Any] | None = None,
        push_hub: Any = None,
        default_ttl_sec: int = 86400,
        on_execution_result: Callable[[dict], Any] | None = None,
    ) -> None:
        self.db = db
        self.broadcast_fn = broadcast_fn
        self.push_hub = push_hub
        self.default_ttl_sec = max(60, int(default_ttl_sec))
        # 已注册的受控执行器：action_type -> fn(payload) -> 任意结果。
        self._executors: dict[str, Callable[[dict], Any]] = {}
        self._execution_result_callbacks: list[Callable[[dict], Any]] = []
        if on_execution_result is not None:
            self.register_execution_result_callback(on_execution_result)
        # 进程内锁：保证“原子决策 + 防重放检查 + 执行”序列串行化。
        self._lock = threading.RLock()
        # 进程内会话白名单：thread_id -> set(rule_key)，线程结束由 clear 清理。
        self._session_grants: dict[str, set[str]] = {}
        # 挂起等待审批的等待者：ref(code/id) -> waiter 列表。
        self._waiters: dict[str, list[dict]] = {}

    # ------------------------------------------------------------------
    # 基础设施
    # ------------------------------------------------------------------
    def _broadcast(self, event: dict) -> None:
        """广播 WS 事件；广播失败不阻断主流程。"""
        if self.broadcast_fn is None:
            return
        try:
            self.broadcast_fn(event)
        except Exception:
            pass

    def _notify_push(self, approval: dict) -> None:
        """经推送中心通知用户有待审批动作；任何异常都吞掉，不阻断主流程。"""
        if self.push_hub is None:
            return
        try:
            self.push_hub.notify_task_event(
                event_type='action_approval',
                scope='action_approval',
                target_id=str(approval.get('id') or approval.get('code') or ''),
                title=f'动作审批待处理：{approval.get("title", "")}',
                body=(
                    f'[{approval.get("code", "")}] {approval.get("action_type", "")} '
                    f'风险 {approval.get("risk_level", "")}，等待批准或拒绝'
                ),
                status='pending',
                dedup_token=str(approval.get('id') or ''),
            )
        except Exception:
            pass

    # ------------------------------------------------------------------
    # 托管 Auto：本会话白名单（按 thread_id 隔离，进程内线程安全）
    # ------------------------------------------------------------------
    def grant_session_rule(self, thread_id: str, rule_key: str) -> bool:
        """为指定 thread 写入一条“本会话总是允许”规则。"""
        tid = str(thread_id or '').strip()
        key = str(rule_key or '').strip()
        if not tid or not key:
            return False
        with self._lock:
            self._session_grants.setdefault(tid, set()).add(key)
        return True

    def has_session_grant(self, thread_id: str, rule_key: str) -> bool:
        """查询指定 thread 是否已拥有某条会话白名单规则。"""
        tid = str(thread_id or '').strip()
        key = str(rule_key or '').strip()
        if not tid or not key:
            return False
        with self._lock:
            return key in self._session_grants.get(tid, set())

    def clear_session_grants(self, thread_id: str) -> None:
        """清理指定 thread 的全部进程内会话白名单。"""
        tid = str(thread_id or '').strip()
        if not tid:
            return
        with self._lock:
            self._session_grants.pop(tid, None)

    def get_session_grants(self, thread_id: str) -> set[str]:
        """返回指定 thread 当前会话白名单副本，供 evaluate_managed_auto 使用。"""
        tid = str(thread_id or '').strip()
        if not tid:
            return set()
        with self._lock:
            return set(self._session_grants.get(tid, set()))

    def _maybe_grant_session_from_record(self, record: dict) -> bool:
        """根据审批记录 payload 决定是否写入会话白名单。

        仅当 payload.allow_session_grant is True 且 risk_level != 'critical'
        （非 destructive）且携带非空 session_rule_key 时允许写入。
        """
        if not isinstance(record, dict):
            return False
        risk_level = str(record.get('risk_level') or '').lower()
        if risk_level == 'critical':
            return False
        payload = record.get('payload')
        if not isinstance(payload, dict):
            return False
        if payload.get('allow_session_grant') is not True:
            return False
        detail = payload.get('safety_detail')
        if isinstance(detail, dict) and str(detail.get('level') or '') in (
                'destructive', 'unsafe'):
            return False
        rule_key = str(payload.get('session_rule_key') or '').strip()
        thread_id = str(record.get('thread_id') or '').strip()
        if not rule_key or not thread_id:
            return False
        return self.grant_session_rule(thread_id, rule_key)

    # ------------------------------------------------------------------
    # 托管 Auto：挂起等待审批桥接（同步 Event / 异步 Future，零轮询）
    # ------------------------------------------------------------------
    @staticmethod
    def _ref_keys(ref: Any, record: dict | None = None) -> list[str]:
        """收集审批单的 id/code/short_code 引用键，用于匹配等待者。"""
        keys: list[str] = []
        if isinstance(ref, dict):
            record = record or ref
            ref = ref.get('id') or ref.get('code') or ref.get('short_code') or ''
        if ref:
            keys.append(str(ref))
        if isinstance(record, dict):
            for field in ('id', 'code', 'short_code'):
                value = record.get(field)
                if value:
                    keys.append(str(value))
        # 去重保序。
        seen: set[str] = set()
        out: list[str] = []
        for key in keys:
            if key and key not in seen:
                seen.add(key)
                out.append(key)
        return out

    def _register_waiter(self, keys: list[str], waiter: dict) -> None:
        with self._lock:
            for key in keys:
                self._waiters.setdefault(key, []).append(waiter)

    def _unregister_waiter(self, keys: list[str], waiter: dict) -> None:
        with self._lock:
            for key in keys:
                entries = self._waiters.get(key)
                if not entries:
                    continue
                self._waiters[key] = [w for w in entries if w is not waiter]
                if not self._waiters[key]:
                    self._waiters.pop(key, None)

    def resolve_waiters(self, id_or_code: Any, result: dict) -> int:
        """即时唤醒等待指定审批单的所有同步/异步等待者，返回唤醒数量。"""
        if not isinstance(result, dict):
            result = {'ok': False, 'status': 'unknown', 'approval': None}
        keys = self._ref_keys(id_or_code)
        woke: list[dict] = []
        with self._lock:
            for key in keys:
                entries = self._waiters.pop(key, [])
                for waiter in entries:
                    if waiter.get('resolved'):
                        continue
                    waiter['resolved'] = True
                    waiter['result'] = dict(result)
                    woke.append(waiter)
        for waiter in woke:
            waiter['event'].set()
            loop = waiter.get('loop')
            future = waiter.get('future')
            if loop is not None and future is not None:
                def _set_future(fut=future, res=dict(result)):
                    if not fut.done():
                        fut.set_result(res)
                try:
                    loop.call_soon_threadsafe(_set_future)
                except RuntimeError:
                    pass
        return len(woke)

    @staticmethod
    def _decision_result_from_record(record: dict, *,
                                     raw_result: dict | None = None) -> dict:
        """把审批单现状归一化为等待返回结构（兼容 approved/executed 等）。"""
        status = str(record.get('status') or '')
        approved = status in ('approved', 'executed', 'succeeded') or bool(
            record.get('executed_at'))
        rejected = status == 'rejected'
        expired = status == 'expired'
        out = {
            'ok': approved or rejected,
            'approved': approved,
            'rejected': rejected,
            'timed_out': expired,
            'decision': 'approved' if approved else ('rejected' if rejected else status),
            'status': status,
            'approval': dict(record),
            'result': raw_result,
        }
        return out

    def _wait_registration_keys(self, id_or_code: Any) -> tuple[list[str], dict | None]:
        """查询当前审批单并返回等待注册键与记录（不存在时记录为 None）。"""
        record = self._resolve_for_ownership(str(id_or_code))
        keys = self._ref_keys(id_or_code, record)
        return keys, record

    def wait_for_approval(
        self,
        id_or_code: str,
        *,
        timeout: float | None = None,
        timeout_sec: float | None = None,
    ) -> dict:
        """同步阻塞等待审批结果；approve/reject 调用时通过 Event 即时唤醒。"""
        wait_timeout = timeout_sec if timeout_sec is not None else (
            timeout if timeout is not None else 300.0)
        waiter = {
            'event': threading.Event(), 'loop': None, 'future': None,
            'result': None, 'resolved': False,
        }
        with self._lock:
            keys, record = self._wait_registration_keys(id_or_code)
            if not isinstance(record, dict):
                return {'ok': False, 'approved': False, 'rejected': False,
                        'timed_out': False, 'decision': 'not_found',
                        'status': 'not_found', 'approval': None, 'result': None,
                        'error': f'审批单不存在：{id_or_code}'}
            status = str(record.get('status') or '')
            if status != 'pending':
                return self._decision_result_from_record(record)
            for key in keys:
                self._waiters.setdefault(key, []).append(waiter)
        signaled = waiter['event'].wait(wait_timeout)
        if signaled and waiter.get('result') is not None:
            return waiter['result']
        self._unregister_waiter(keys, waiter)
        if waiter.get('resolved') and waiter.get('result') is not None:
            return waiter['result']
        # 超时后再读一次库，避免极窄竞态下错过刚完成的决策。
        record = self._resolve_for_ownership(str(id_or_code))
        if isinstance(record, dict) and str(record.get('status') or '') != 'pending':
            return self._decision_result_from_record(record)
        return {'ok': False, 'approved': False, 'rejected': False,
                'timed_out': True, 'decision': 'timeout', 'status': 'timeout',
                'approval': record if isinstance(record, dict) else None,
                'result': None}

    async def async_wait_for_approval(
        self,
        id_or_code: str,
        *,
        timeout: float | None = None,
        timeout_sec: float | None = None,
    ) -> dict:
        """异步挂起等待审批结果；approve/reject 通过 Future 即时唤醒。"""
        wait_timeout = timeout_sec if timeout_sec is not None else (
            timeout if timeout is not None else 300.0)
        loop = asyncio.get_running_loop()
        future = loop.create_future()
        waiter = {
            'event': threading.Event(), 'loop': loop, 'future': future,
            'result': None, 'resolved': False,
        }
        with self._lock:
            keys, record = self._wait_registration_keys(id_or_code)
            if not isinstance(record, dict):
                return {'ok': False, 'approved': False, 'rejected': False,
                        'timed_out': False, 'decision': 'not_found',
                        'status': 'not_found', 'approval': None, 'result': None,
                        'error': f'审批单不存在：{id_or_code}'}
            status = str(record.get('status') or '')
            if status != 'pending':
                return self._decision_result_from_record(record)
            for key in keys:
                self._waiters.setdefault(key, []).append(waiter)
        try:
            return await asyncio.wait_for(future, timeout=wait_timeout)
        except asyncio.TimeoutError:
            self._unregister_waiter(keys, waiter)
            record = self._resolve_for_ownership(str(id_or_code))
            if isinstance(record, dict) and str(record.get('status') or '') != 'pending':
                return self._decision_result_from_record(record)
            return {'ok': False, 'approved': False, 'rejected': False,
                    'timed_out': True, 'decision': 'timeout', 'status': 'timeout',
                    'approval': record if isinstance(record, dict) else None,
                    'result': None}

    # 兼容别名：英文语序更贴近调用方习惯。
    wait_for_approval_async = async_wait_for_approval

    def register_executor(self, action_type: str, fn: Callable[[dict], Any]) -> None:
        """注册批准后的受控执行器；执行器只在对应动作被批准后调用。"""
        if action_type not in VALID_ACTION_TYPES:
            raise ValueError(f'非法动作类型：{action_type!r}（白名单：{VALID_ACTION_TYPES}）')
        if not callable(fn):
            raise ValueError('执行器必须是可调用对象')
        self._executors[action_type] = fn

    def register_execution_result_callback(self, fn: Callable[[dict], Any]) -> None:
        """注册执行完成/失败回调；支持同步或异步函数，供 IM 补发回执。"""
        if not callable(fn):
            raise ValueError('执行结果回调必须是可调用对象')
        self._execution_result_callbacks.append(fn)

    def _emit_execution_result(self, record: dict) -> None:
        event = {
            'type': 'action_execution_result',
            'approval_id': str(record.get('id') or ''),
            'thread_id': str(record.get('thread_id') or ''),
            'status': str(record.get('status') or ''),
            'ok': record.get('status') in ('executed', 'succeeded'),
            'result_summary': str(record.get('result_summary') or ''),
            'approval': dict(record),
        }
        for callback in tuple(self._execution_result_callbacks):
            try:
                value = callback(dict(event))
                if inspect.isawaitable(value):
                    try:
                        loop = asyncio.get_running_loop()
                    except RuntimeError:
                        asyncio.run(value)
                    else:
                        loop.create_task(value)
            except Exception:
                logging.exception('动作执行结果回调异常 (approval_id=%s)', event['approval_id'])

    @staticmethod
    def _ownership_error(record: dict | None, *, expected_thread_id: str | None,
                         allowed_thread_ids: Any, actor_id: str | None) -> str:
        if expected_thread_id is None and allowed_thread_ids is None and actor_id is None:
            return ''
        if not isinstance(record, dict):
            return '无法读取审批单归属，已拒绝操作'
        actual_thread = str(record.get('thread_id') or '').strip()
        if expected_thread_id is not None and actual_thread != str(expected_thread_id).strip():
            return f'审批单归属会话不匹配（实际 {actual_thread or "未知"}）'
        if allowed_thread_ids is not None:
            if isinstance(allowed_thread_ids, (str, bytes)):
                allowed = {str(allowed_thread_ids).strip()}
            else:
                try:
                    allowed = {str(tid).strip() for tid in allowed_thread_ids}
                except TypeError:
                    allowed = set()
            if actual_thread not in allowed:
                return f'越权：会话 {actual_thread or "未知"} 不在允许审批范围'
        if actor_id is not None:
            owner = next((record.get(key) for key in
                          ('actor_id', 'requester_id', 'created_by', 'owner_id')
                          if record.get(key)), '')
            if owner and str(owner) != str(actor_id):
                return '越权：当前操作者无权审批此审批单'
        return ''

    def _resolve_for_ownership(self, ref: str) -> dict | None:
        getter = getattr(self.db, 'get_action_approval', None)
        if callable(getter):
            try:
                record = getter(ref)
                if isinstance(record, dict):
                    return record
            except Exception:
                pass
        # 兼容未提供查询方法的旧 db 适配器，决策前也必须完成归属校验。
        records = getattr(self.db, 'records', None)
        if isinstance(records, dict):
            codes = getattr(self.db, 'code_index', {})
            resolved = codes.get(ref, ref) if isinstance(codes, dict) else ref
            for record in records.values():
                if isinstance(record, dict) and (
                        record.get('id') == resolved or record.get('code') == ref
                        or record.get('short_code') == ref):
                    return dict(record)
        return None

    def _decide_approval(self, ref: str, decision: str, *, channel: str, note: str):
        """调用 db.decide_action_approval 并把返回值归一化为决策字典。

        兼容两种契约：
        - 真实 db.py：decide_action_approval(ref, decision, *,
          decision_channel, decision_note) 返回 (record, changed) 元组，
          记录不存在返回 (None, False)；
        - 测试假桩：decide_action_approval(ref, *, status, channel, note)
          返回 {'approval': ..., 'changed': ...} 字典或 None。
        统一返回 {'approval': record, 'changed': bool}；记录不存在返回 None。
        """
        try:
            raw = self.db.decide_action_approval(
                ref, decision, decision_channel=channel, decision_note=note,
            )
        except TypeError:
            # 假桩契约回退：status/channel/note 全关键字形态。
            raw = self.db.decide_action_approval(
                ref, status=decision, channel=channel, note=note,
            )
        if raw is None:
            return None
        if isinstance(raw, dict):
            record = raw.get('approval')
            changed = bool(raw.get('changed'))
        else:
            # 真实库契约：解包 (record, changed) 元组。
            record, changed = raw
        if record is None:
            return None
        return {'approval': record, 'changed': bool(changed)}

    # ------------------------------------------------------------------
    # 审批单创建
    # ------------------------------------------------------------------
    def request_approval(
        self,
        action_type: str,
        title: str,
        *,
        summary: str = '',
        payload: dict | None = None,
        risk_level: str | None = None,
        source_kind: str = 'chat',
        thread_id: str = '',
        space_id: str = '',
        ttl_sec: int | None = None,
    ) -> dict:
        """创建审批单：策略评估 → 脱敏 → 落库 → 广播 WS + 推送通知。

        返回 db.create_action_approval 产生的审批单记录（含 id / code）。
        risk_level 传入时只能收紧（升档）不能放宽（降档）；critical 不可降。
        """
        policy = evaluate_action_policy(action_type, payload)
        effective_risk = policy['risk_level']
        if risk_level is not None:
            if risk_level not in VALID_RISK_LEVELS:
                raise ValueError(f'非法风险等级：{risk_level!r}（白名单：{VALID_RISK_LEVELS}）')
            effective_risk = _risk_max(effective_risk, risk_level)
        # 落库前脱敏：审批预览永远看不到明文凭据。
        safe_payload = sanitize_action_payload(payload)
        ttl = max(60, int(ttl_sec)) if ttl_sec is not None else self.default_ttl_sec
        expires_at = time.time() + ttl
        record = self.db.create_action_approval(
            action_type,
            title=title,
            summary=summary,
            payload=safe_payload,
            risk_level=effective_risk,
            source_kind=source_kind,
            thread_id=thread_id,
            space_id=space_id,
            expires_at=expires_at,
        )
        self._broadcast({
            'type': 'action_approval_update',
            'approval': record,
        })
        self._notify_push(record)
        return record

    # ------------------------------------------------------------------
    # 批准 / 拒绝
    # ------------------------------------------------------------------
    def approve(
        self,
        id_or_code: str,
        *,
        channel: str = 'web',
        note: str = '',
        execute: bool = True,
        expected_thread_id: str | None = None,
        allowed_thread_ids: Any = None,
        actor_id: str | None = None,
        grant_session: bool = False,
    ) -> dict:
        """批准审批单；execute=True 且已注册执行器时立即受控执行。

        防重放：先 expire_stale_action_approvals 清理过期单，再经
        db.decide_action_approval 原子决策；非本次变更（已被决定/过期）
        返回 already_decided=True，绝不二次触发执行器。
        grant_session=True 且 payload.allow_session_grant=True 且非 critical 时，
        将 session_rule_key 写入对应 thread_id 的进程内会话白名单。
        """
        with self._lock:
            ownership_error = self._ownership_error(
                self._resolve_for_ownership(id_or_code),
                expected_thread_id=expected_thread_id,
                allowed_thread_ids=allowed_thread_ids, actor_id=actor_id)
            if ownership_error:
                return {'ok': False, 'error': ownership_error, 'already_decided': False,
                        'executed': False, 'approval': None}
            # 过期单先统一清理，避免僵尸 pending 单被批准。
            try:
                self.db.expire_stale_action_approvals()
            except Exception:
                pass
            decision = self._decide_approval(
                id_or_code, 'approved', channel=channel, note=note,
            )
            if decision is None:
                return {'ok': False, 'error': f'审批单不存在：{id_or_code}',
                        'already_decided': False, 'executed': False, 'approval': None}
            record = decision['approval']
            self._broadcast({'type': 'action_approval_update', 'approval': record})
            if not decision['changed']:
                # 幂等防重放：该单已在先前被批准/拒绝/过期，直接返回现状。
                result = {'ok': True, 'already_decided': True, 'executed': False,
                          'status': record.get('status'), 'approval': record}
                wait_result = self._decision_result_from_record(record, raw_result=result)
                self.resolve_waiters(id_or_code, wait_result)
                self.resolve_waiters(record, wait_result)
                return result
            # 本次决策成功：按需写入本会话白名单（destructive 永不可入白名单）。
            if grant_session:
                self._maybe_grant_session_from_record(record)
            # 本次决策成功：若要求执行且执行器已注册，则受控执行。
            if execute:
                record = self._execute_approval(record)
            executed = record.get('status') in ('executed', 'succeeded')
            result = {'ok': record.get('status') != 'failed', 'already_decided': False,
                      'executed': executed, 'status': record.get('status'), 'approval': record}
            if not executed and record.get('status') == 'failed':
                result['error'] = str(record.get('result_summary') or '动作执行失败')
            wait_result = self._decision_result_from_record(record, raw_result=result)
            wait_result['ok'] = bool(result.get('ok', True))
            self.resolve_waiters(id_or_code, wait_result)
            self.resolve_waiters(record, wait_result)
            return result

    def reject(self, id_or_code: str, *, channel: str = 'web', note: str = '',
               expected_thread_id: str | None = None,
               allowed_thread_ids: Any = None, actor_id: str | None = None) -> dict:
        """拒绝审批单：原子落 rejected 并广播 WS；重复拒绝幂等返回。"""
        with self._lock:
            ownership_error = self._ownership_error(
                self._resolve_for_ownership(id_or_code),
                expected_thread_id=expected_thread_id,
                allowed_thread_ids=allowed_thread_ids, actor_id=actor_id)
            if ownership_error:
                return {'ok': False, 'error': ownership_error, 'already_decided': False,
                        'approval': None}
            try:
                self.db.expire_stale_action_approvals()
            except Exception:
                pass
            decision = self._decide_approval(
                id_or_code, 'rejected', channel=channel, note=note,
            )
            if decision is None:
                return {'ok': False, 'error': f'审批单不存在：{id_or_code}',
                        'already_decided': False, 'approval': None}
            record = decision['approval']
            self._broadcast({'type': 'action_approval_update', 'approval': record})
            result = {'ok': True, 'already_decided': not decision['changed'],
                      'status': record.get('status'), 'approval': record}
            wait_result = self._decision_result_from_record(record, raw_result=result)
            self.resolve_waiters(id_or_code, wait_result)
            self.resolve_waiters(record, wait_result)
            return result

    # ------------------------------------------------------------------
    # 受控执行
    # ------------------------------------------------------------------
    def _execute_approval(self, record: dict) -> dict:
        """执行已批准的审批单：找到执行器则执行，并落 executed/failed 状态。

        执行器支持同步函数与协程函数：
        - 当前无事件循环时，协程用 asyncio.run 同步跑完再落状态；
        - 已处于事件循环内时，调度为后台任务并在完成回调中落状态。
        未注册执行器时保持 approved 状态（可稍后由人工通道补执行）。
        """
        action_type = str(record.get('action_type') or '')
        fn = self._executors.get(action_type)
        if fn is None:
            return record
        payload = record.get('payload') if isinstance(record.get('payload'), dict) else {}
        # 同步执行器：异常就地捕获，落 failed 状态，绝不让异常外溢。
        try:
            result = fn(payload)
        except Exception as exc:
            return self._finalize_execution(record, None, error=repr(exc))
        # 同步路径：拿到结果立即落状态并广播。
        if not inspect.isawaitable(result):
            return self._finalize_execution(record, result, error=None)
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            # 无运行中的事件循环：同步驱动协程到完成。
            try:
                value = asyncio.run(result)
            except Exception as exc:
                return self._finalize_execution(record, None, error=repr(exc))
            return self._finalize_execution(record, value, error=None)
        # 事件循环内：后台任务完成后回调落状态（不阻塞当前调用方）。
        task = loop.create_task(result)

        def _done(done_task: 'asyncio.Task') -> None:
            exc = None
            value = None
            if done_task.cancelled():
                exc = RuntimeError('执行器任务被取消')
            elif done_task.exception() is not None:
                exc = done_task.exception()
            else:
                value = done_task.result()
            self._finalize_execution(record, value, error=exc)

        task.add_done_callback(_done)
        record = dict(record)
        record['status'] = 'running'
        return record

    def _finalize_execution(self, record: dict, result: Any, *, error: Any) -> dict:
        """落执行结果状态（executed/failed）与摘要，并广播 WS。"""
        approval_id = str(record.get('id') or '')
        if error is not None:
            status = 'failed'
            result_summary = _truncate_str(f'执行失败：{error}', 500)
        else:
            status = 'executed'
            result_summary = _truncate_str(
                json.dumps(result, ensure_ascii=False, default=str)
                if not isinstance(result, str) else result,
                500,
            )
            if not result_summary:
                result_summary = '执行完成（无返回值）'
        try:
            record = self.db.mark_action_approval_executed(
                approval_id, status=status, result_summary=result_summary,
            ) or dict(record)
        except TypeError:
            # 兼容仅收 result_summary 的旧 db 实现：状态由调用方兜底回填。
            try:
                record = self.db.mark_action_approval_executed(
                    approval_id, result_summary=result_summary,
                ) or dict(record)
            except Exception:
                record = dict(record)
        except Exception:
            record = dict(record)
        record['status'] = status
        record['result_summary'] = result_summary
        self._broadcast({'type': 'action_approval_update', 'approval': record})
        self._emit_execution_result(record)
        return record

    # ------------------------------------------------------------------
    # IM 审批指令解析
    # ------------------------------------------------------------------
    def parse_im_approval_command(self, text: str) -> tuple[str, str, str] | None:
        """解析 IM 审批指令文本，供 im_channels.py 直接复用。

        支持形式：
        - '/approve A102 备注'  -> ('approve', 'A102', '备注')
        - '/reject A102 原因'   -> ('reject', 'A102', '原因')
        - '批准 A102'           -> ('approve', 'A102', '')
        - '拒绝 A102 原因'      -> ('reject', 'A102', '原因')
        其余文本返回 None（不是审批指令）。
        """
        if not isinstance(text, str):
            return None
        stripped = text.strip()
        if not stripped:
            return None
        match = _IM_SLASH_RE.match(stripped)
        if match:
            action = match.group(1).lower()
            return (action, match.group(2).upper(), (match.group(3) or '').strip())
        match = _IM_CN_RE.match(stripped)
        if match:
            action = 'approve' if match.group(1) == '批准' else 'reject'
            return (action, match.group(2).upper(), (match.group(3) or '').strip())
        return None
