"""Fail-Closed Shell 命令词法分析器。

设计目标：
- 仅对能够被状态机确定词法拆解的简单/复合命令（&&、||、;、|）逐段判定
  安全等级（safe / risky / destructive / unsafe）；
- 对任何无法确定语义的写法（子 shell、反引号、变量/命令展开、重定向覆盖、
  未闭合引号、转义或引号拼接命令名等）一律按 unsafe 处理（Fail-Closed），
  并且禁止生成“本会话总是允许”规则（allow_session_grant=False）；
- 对确定的高危破坏操作标记 destructive（critical，且禁止会话授权）。

本模块只做静态分析与分类，不执行任何命令。
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from typing import Any

__all__ = [
    'CommandSafetyResult',
    'analyze_command',
    'analyze_shell_command',
    'check_command_safety',
]

# 安全等级从低到高的排序：safe < risky < unsafe < destructive。
_LEVEL_ORDER = {'safe': 0, 'risky': 1, 'unsafe': 2, 'destructive': 3}
_LEVEL_RISK = {
    'safe': 'low',
    'risky': 'medium',
    'unsafe': 'high',
    'destructive': 'critical',
}
_RISK_ORDER = {'low': 0, 'medium': 1, 'high': 2, 'critical': 3}

# 明确的只读安全命令（命令名，不含路径前缀）。
_SAFE_COMMANDS = frozenset({
    'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'which', 'grep', 'rg', 'stat',
    'file', 'du', 'df', 'tree', 'diff', 'realpath', 'readlink', 'basename',
    'dirname', 'type', 'id', 'whoami', 'date', 'uname', 'sort', 'uniq', 'cut',
    'tr', 'true', 'nl', 'echo', 'printf', 'less', 'more',
})

# find 中会写文件/执行外部程序的危险参数。
_FIND_UNSAFE_FLAGS = frozenset({
    '-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf',
    '-fls', '-fprint0',
})

# 只读 git 子命令。
_GIT_SAFE_SUBCOMMANDS = frozenset({
    'status', 'diff', 'log', 'branch', 'show', 'rev-parse', 'ls-files',
    'grep', 'blame', 'describe',
})

# 会启动解释器执行内联代码的命令前缀。
_INLINE_SHELL_COMMANDS = frozenset({
    'eval', 'source', '.', 'exec', 'bash', 'sh', 'zsh', 'dash', 'ksh',
})

# 明确 destructive 的命令名（任意参数即高危）。
_DESTRUCTIVE_COMMANDS = frozenset({
    'chmod', 'chown', 'chgrp', 'systemctl', 'service', 'iptables',
    'ip6tables', 'nft', 'ufw', 'mkfs', 'dd', 'reboot', 'shutdown', 'halt',
    'poweroff', 'wipefs', 'fdisk', 'parted',
})

# 删除类命令：直接按 destructive 处理，禁止会话授权。
_DELETE_COMMANDS = frozenset({'rm', 'unlink', 'shred', 'rmdir'})

# 网络/安装等常规但会改变外部状态的命令，标记 risky high。
_HIGH_RISK_RISKY_COMMANDS = frozenset({
    'curl', 'wget', 'pip', 'pip3', 'npm', 'npx', 'yarn', 'pnpm', 'apt',
    'apt-get', 'yum', 'dnf', 'brew', 'docker', 'podman', 'kubectl', 'helm',
    'ssh', 'scp', 'rsync', 'nc', 'ncat', 'telnet',
})

# SQL DDL 模式（只在明确的 SQL 语义上下文或表级 DDL 短语上命中）。
_SQL_DDL_RE = re.compile(
    r'\b(?:drop|alter|truncate)\s+(?:table|database|schema|index|view|user|role|column)\b',
    re.IGNORECASE,
)
_SQL_CLIENTS = frozenset({'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd'})


@dataclass
class CommandSafetyResult:
    """命令安全分析结果。"""

    level: str = 'unsafe'
    risk_level: str = 'high'
    allow_session_grant: bool = False
    parse_uncertain: bool = False
    reason: str = ''
    segments: list[dict] = field(default_factory=list)
    rule_key: str = ''

    def to_dict(self) -> dict[str, Any]:
        """转换为可 JSON 序列化的字典。"""
        return {
            'level': self.level,
            'risk_level': self.risk_level,
            'allow_session_grant': self.allow_session_grant,
            'parse_uncertain': self.parse_uncertain,
            'reason': self.reason,
            'segments': [dict(seg) for seg in self.segments],
            'rule_key': self.rule_key,
        }


def _merge_level(a: str, b: str) -> str:
    return a if _LEVEL_ORDER.get(a, 2) >= _LEVEL_ORDER.get(b, 2) else b


def _merge_risk(a: str, b: str) -> str:
    return a if _RISK_ORDER.get(a, 2) >= _RISK_ORDER.get(b, 2) else b


def _unsafe_result(reason: str, *, parse_uncertain: bool = True,
                   rule_key: str = '') -> CommandSafetyResult:
    """构造 Fail-Closed 的 unsafe 结果。"""
    return CommandSafetyResult(
        level='unsafe',
        risk_level='high',
        allow_session_grant=False,
        parse_uncertain=parse_uncertain,
        reason=reason,
        segments=[],
        rule_key=rule_key,
    )


def _is_under_workspace(path: str, workspace_root: str | None) -> bool:
    """判断路径是否位于工作区内（已做 expanduser + realpath 规范化）。"""
    if not workspace_root:
        return False
    try:
        root = os.path.realpath(os.path.abspath(os.path.expanduser(str(workspace_root))))
        target = os.path.expanduser(str(path))
        if not os.path.isabs(target):
            target = os.path.join(root, target)
        target = os.path.realpath(os.path.abspath(target))
        return os.path.commonpath([root, target]) == root
    except (ValueError, OSError):
        return False


def _extract_mv_paths(args: list[str]) -> list[str] | None:
    """提取 mv 的源/目标路径（含 --target-directory/-t 目标目录）。

    无法可靠解析（缺少选项值）时返回 None，由调用方按 Fail-Closed 处理。
    """
    paths: list[str] = []
    i = 0
    end_of_options = False
    while i < len(args):
        a = args[i]
        if end_of_options:
            paths.append(a)
            i += 1
            continue
        if a == '--':
            end_of_options = True
            i += 1
            continue
        if a.startswith('--target-directory='):
            val = a.split('=', 1)[1]
            if not val:
                return None
            paths.append(val)
            i += 1
            continue
        if a == '--target-directory':
            if i + 1 >= len(args):
                return None
            paths.append(args[i + 1])
            i += 2
            continue
        if a == '-t':
            if i + 1 >= len(args):
                return None
            paths.append(args[i + 1])
            i += 2
            continue
        if a.startswith('-t') and not a.startswith('--') and len(a) > 2:
            paths.append(a[2:])
            i += 1
            continue
        if a.startswith('-') and a != '-':
            i += 1
            continue
        paths.append(a)
        i += 1
    return paths


def _strip_git_global_options(args: list[str]) -> list[str] | None:
    """跳过 git 全局选项，返回子命令及其参数；解析失败返回 None。"""
    value_opts = {
        '-C', '-c', '--git-dir', '--work-tree', '--namespace',
        '--config-env', '--super-prefix', '--exec-path',
    }
    flag_opts = {
        '-p', '-P', '--paginate', '--no-pager', '--bare',
        '--no-replace-objects', '--literal-pathspecs', '--glob-pathspecs',
        '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks',
        '--no-advice', '--html-path', '--man-path', '--info-path',
        '--version', '-v', '--help', '-h',
    }
    i = 0
    while i < len(args):
        a = args[i]
        if not a.startswith('-'):
            return args[i:]
        if a in value_opts:
            if i + 1 >= len(args):
                return None
            i += 2
            continue
        if a.startswith('--'):
            if '=' in a:
                name = a.split('=', 1)[0]
                if name in value_opts or name in (
                        '--git-dir', '--work-tree', '--namespace',
                        '--config-env', '--super-prefix', '--exec-path'):
                    i += 1
                    continue
                return None
            if a in flag_opts:
                i += 1
                continue
            return None
        # 短选项：-Cdir / -cfoo 等附带值的形态。
        if len(a) > 2 and a[:2] in ('-C', '-c'):
            i += 1
            continue
        if a in flag_opts:
            i += 1
            continue
        return None
    return None


def _strip_gh_global_options(args: list[str]) -> list[str] | None:
    """跳过 gh 全局选项，返回子命令及其参数；解析失败返回 None。"""
    value_opts = {'-R', '--repo', '--hostname'}
    flag_opts = {'-h', '--help', '--version'}
    i = 0
    while i < len(args):
        a = args[i]
        if not a.startswith('-'):
            return args[i:]
        if a in value_opts:
            if i + 1 >= len(args):
                return None
            i += 2
            continue
        if a.startswith('--') and '=' in a:
            name = a.split('=', 1)[0]
            if name in value_opts:
                i += 1
                continue
            return None
        if a.startswith('-R') and len(a) > 2:
            i += 1
            continue
        if a in flag_opts:
            i += 1
            continue
        return None
    return None


def _expand_wrapper(tokens: list[dict], head: str,
                    args: list[str]) -> tuple[list[dict] | None, str]:
    """递归展开命令包装器，返回 (内部命令 tokens, 失败原因)。

    成功时返回的 tokens 为被包装的真实命令（含原始 token 元数据）；
    无法可靠解析或携带未知危险选项时返回 (None, reason)，按 Fail-Closed 处理。
    """
    wrapper = head.lower()
    n = len(tokens)
    i = 1  # tokens[0] 是包装器命令名
    end_opts = False

    def fail(reason: str):
        return None, reason

    def need_value(j: int) -> int:
        return j + 1 if j + 1 < n else -1

    if wrapper == 'env':
        while i < n:
            v = str(tokens[i].get('value') or '')
            if not end_opts and v == '--':
                end_opts = True
                i += 1
                continue
            if not end_opts and v.startswith('-'):
                if v in ('-i', '--ignore-environment', '-0', '--null', '-v', '--debug'):
                    i += 1
                    continue
                if v in ('-u', '--unset', '-C', '--chdir'):
                    j = need_value(i)
                    if j < 0:
                        return fail(f'env 选项 {v} 缺少参数（Fail-Closed）')
                    i = j + 1
                    continue
                if v.startswith('--unset=') or v.startswith('--chdir='):
                    i += 1
                    continue
                return fail(f'env 携带未知选项 {v}（Fail-Closed）')
            if not end_opts and '=' in v and not v.startswith('='):
                i += 1
                continue
            break
        if i >= n:
            return fail('env 未指定要执行的命令（Fail-Closed）')
        return tokens[i:], ''

    if wrapper == 'command':
        while i < n:
            v = str(tokens[i].get('value') or '')
            if v == '--':
                i += 1
                break
            if v in ('-p', '-v', '-V'):
                i += 1
                continue
            if v.startswith('-'):
                return fail(f'command 携带未知选项 {v}（Fail-Closed）')
            break
        if i >= n:
            return fail('command 未指定要执行的命令（Fail-Closed）')
        return tokens[i:], ''

    if wrapper == 'sudo':
        value_opts = {
            '-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '-R',
        }
        flag_opts = {
            '-E', '-n', '-H', '-S', '-s', '-i', '-k', '-K', '-b', '-l',
            '-v', '-e', '-A', '-N', '-P', '-B', '-V',
        }
        while i < n:
            v = str(tokens[i].get('value') or '')
            if v == '--':
                i += 1
                break
            if v in value_opts:
                j = need_value(i)
                if j < 0:
                    return fail(f'sudo 选项 {v} 缺少参数（Fail-Closed）')
                i = j + 1
                continue
            if v.startswith('--'):
                name = v.split('=', 1)[0]
                if '=' in v and name in (
                        '--user', '--group', '--host', '--prompt', '--chdir',
                        '--chroot', '--role', '--type', '--other-user'):
                    i += 1
                    continue
                if v in (
                        '--preserve-env', '--non-interactive', '--set-home',
                        '--stdin', '--shell', '--login', '--reset-timestamp',
                        '--list', '--validate', '--edit', '--askpass',
                        '--background', '--close-from', '--version', '--help',
                ):
                    i += 1
                    continue
                return fail(f'sudo 携带未知选项 {v}（Fail-Closed）')
            if v in flag_opts:
                i += 1
                continue
            if v.startswith('-') and len(v) > 2 and v[1:2] in ('u', 'g', 'h', 'p', 'C', 'D', 'r', 't', 'U', 'T', 'R'):
                i += 1
                continue
            if v.startswith('-'):
                return fail(f'sudo 携带未知选项 {v}（Fail-Closed）')
            if '=' in v and not v.startswith('='):
                i += 1
                continue
            break
        if i >= n:
            return fail('sudo 未指定要执行的命令（Fail-Closed）')
        return tokens[i:], ''

    if wrapper == 'nohup':
        while i < n:
            v = str(tokens[i].get('value') or '')
            if v == '--':
                i += 1
                break
            if v.startswith('-'):
                return fail(f'nohup 携带未知选项 {v}（Fail-Closed）')
            break
        if i >= n:
            return fail('nohup 未指定要执行的命令（Fail-Closed）')
        return tokens[i:], ''

    if wrapper == 'time':
        while i < n:
            v = str(tokens[i].get('value') or '')
            if v == '--':
                i += 1
                break
            if v in ('-p', '--portability', '-v', '--verbose', '-q', '--quiet'):
                i += 1
                continue
            if v.startswith('-'):
                return fail(f'time 携带未知选项 {v}（Fail-Closed）')
            break
        if i >= n:
            return fail('time 未指定要执行的命令（Fail-Closed）')
        return tokens[i:], ''

    if wrapper == 'timeout':
        value_opts = {'-k', '--kill-after', '-s', '--signal'}
        flag_opts = {'--preserve-status', '--foreground', '-v', '--verbose'}
        while i < n:
            v = str(tokens[i].get('value') or '')
            if v == '--':
                i += 1
                break
            if v in value_opts:
                j = need_value(i)
                if j < 0:
                    return fail(f'timeout 选项 {v} 缺少参数（Fail-Closed）')
                i = j + 1
                continue
            if v.startswith('--') and '=' in v:
                if v.split('=', 1)[0] in value_opts:
                    i += 1
                    continue
                return fail(f'timeout 携带未知选项 {v}（Fail-Closed）')
            if v in flag_opts:
                i += 1
                continue
            if v.startswith('-'):
                return fail(f'timeout 携带未知选项 {v}（Fail-Closed）')
            break
        # 跳过时长参数。
        if i >= n:
            return fail('timeout 缺少时长参数（Fail-Closed）')
        duration = str(tokens[i].get('value') or '')
        if not duration:
            return fail('timeout 时长参数为空（Fail-Closed）')
        i += 1
        if i >= n:
            return fail('timeout 未指定要执行的命令（Fail-Closed）')
        return tokens[i:], ''

    if wrapper == 'nice':
        value_opts = {'-n', '--adjustment'}
        while i < n:
            v = str(tokens[i].get('value') or '')
            if v == '--':
                i += 1
                break
            if v in value_opts:
                j = need_value(i)
                if j < 0:
                    return fail(f'nice 选项 {v} 缺少参数（Fail-Closed）')
                i = j + 1
                continue
            if v.startswith('--adjustment='):
                i += 1
                continue
            if re.fullmatch(r'-\d+', v):
                i += 1
                continue
            if v.startswith('-'):
                return fail(f'nice 携带未知选项 {v}（Fail-Closed）')
            break
        if i >= n:
            return fail('nice 未指定要执行的命令（Fail-Closed）')
        return tokens[i:], ''

    if wrapper == 'xargs':
        value_opts = {
            '-n', '--max-args', '-L', '--max-lines', '-P', '--max-procs',
            '-I', '--replace', '-s', '--max-chars', '-d', '--delimiter',
            '-E', '--eof', '-a', '--arg-file', '--process-slot-var',
        }
        flag_opts = {
            '-0', '--null', '-r', '--no-run-if-empty', '-t', '--verbose',
            '-p', '--interactive', '-x', '--exit', '-o', '--open-tty',
            '--show-limits', '-e',
        }
        while i < n:
            v = str(tokens[i].get('value') or '')
            if v == '--':
                i += 1
                break
            if v in value_opts:
                j = need_value(i)
                if j < 0:
                    return fail(f'xargs 选项 {v} 缺少参数（Fail-Closed）')
                i = j + 1
                continue
            if v.startswith('--') and '=' in v:
                if v.split('=', 1)[0] in value_opts:
                    i += 1
                    continue
                return fail(f'xargs 携带未知选项 {v}（Fail-Closed）')
            if v in flag_opts:
                i += 1
                continue
            if v.startswith('-I') and len(v) > 2:
                i += 1
                continue
            if v.startswith('-'):
                return fail(f'xargs 携带未知选项 {v}（Fail-Closed）')
            break
        if i >= n:
            return fail('xargs 未指定明确命令，按默认高危处理（Fail-Closed）')
        return tokens[i:], ''

    return None, ''


# 支持递归展开的命令包装器。
_WRAPPER_COMMANDS = frozenset({
    'env', 'command', 'sudo', 'nohup', 'time', 'timeout', 'nice', 'xargs',
})


def _tokenize_and_split(command: str):
    """状态机词法扫描：识别引号/转义/危险展开/重定向，并拆分复合命令。

    返回 (segments, error_reason, parse_uncertain)。segments 为已拆分的
    原始片段字符串列表；error_reason 非空代表需要整体 Fail-Closed。
    """
    if not isinstance(command, str) or not command.strip():
        return None, '命令为空或类型非法', True

    segments: list[list[dict]] = []
    current: list[dict] = []
    operator_pending = False
    # current token 状态
    token_chars: list[str] = []
    token_raw: list[str] = []
    token_tainted = False  # 命令名是否出现过引号/反斜杠拼接
    token_started = False
    quote = ''  # '' / "'" / '"'

    def start_token():
        nonlocal token_tainted, token_started, operator_pending
        token_started = True
        operator_pending = False

    def finish_token():
        nonlocal token_chars, token_raw, token_tainted, token_started
        if token_started:
            current.append({
                'value': ''.join(token_chars),
                'raw': ''.join(token_raw),
                'tainted': token_tainted,
            })
        token_chars = []
        token_raw = []
        token_tainted = False
        token_started = False

    def finish_segment() -> bool:
        nonlocal current
        finish_token()
        if not current:
            return False
        segments.append(current)
        current = []
        return True

    i = 0
    n = len(command)
    while i < n:
        ch = command[i]
        nxt = command[i + 1] if i + 1 < n else ''

        if quote == "'":
            # 单引号内一切都是字面量，只等待闭合单引号。
            if ch == "'":
                quote = ''
                token_raw.append(ch)
            else:
                token_chars.append(ch)
                token_raw.append(ch)
            i += 1
            continue

        if quote == '"':
            if ch == '\\':
                if i + 1 >= n:
                    return None, '双引号内存在悬空转义', True
                # 双引号内反斜杠只转义少数字符，但保守统一视为转义拼接。
                token_chars.append(nxt)
                token_raw.append(ch + nxt)
                token_tainted = True
                i += 2
                continue
            if ch == '"':
                quote = ''
                token_raw.append(ch)
                i += 1
                continue
            if ch == '`':
                return None, '命令包含反引号命令替换（Fail-Closed）', True
            if ch == '$':
                return None, '命令包含变量/命令展开（Fail-Closed）', True
            if ch in '<>' and nxt == '(':
                return None, '命令包含进程替换（Fail-Closed）', True
            token_chars.append(ch)
            token_raw.append(ch)
            i += 1
            continue

        # 引号外状态 ------------------------------------------------------
        if ch in (' ', '\t'):
            finish_token()
            i += 1
            continue
        if ch in ('\n', '\r'):
            # 换行是命令分隔符，但为避免绕过解析，按解析不确定 Fail-Closed。
            return None, '命令包含换行符等未支持控制字符（Fail-Closed）', True
        if ch == "'":
            start_token()
            quote = "'"
            token_tainted = True
            token_raw.append(ch)
            i += 1
            continue
        if ch == '"':
            start_token()
            quote = '"'
            token_tainted = True
            token_raw.append(ch)
            i += 1
            continue
        if ch == '\\':
            if i + 1 >= n:
                return None, '命令末尾存在悬空转义（Fail-Closed）', True
            start_token()
            token_chars.append(nxt)
            token_raw.append(ch + nxt)
            token_tainted = True
            i += 2
            continue
        if ch == '`':
            return None, '命令包含反引号命令替换（Fail-Closed）', True
        if ch == '$':
            return None, '命令包含变量/命令展开（Fail-Closed）', True
        if ch == '(' or ch == ')':
            return None, '命令包含子 shell/括号结构（Fail-Closed）', True
        if ch in '<>':
            if nxt == '(':
                return None, '命令包含进程替换（Fail-Closed）', True
            return None, '命令包含重定向操作符（Fail-Closed）', True
        if ch == '&':
            if nxt == '&':
                if not finish_segment():
                    return None, '命令包含空段/悬空操作符（Fail-Closed）', True
                operator_pending = True
                i += 2
                continue
            return None, '命令包含后台执行或单个 &（Fail-Closed）', True
        if ch == '|':
            if nxt == '|':
                if not finish_segment():
                    return None, '命令包含空段/悬空操作符（Fail-Closed）', True
                operator_pending = True
                i += 2
                continue
            if not finish_segment():
                return None, '命令包含空段/悬空操作符（Fail-Closed）', True
            operator_pending = True
            i += 1
            continue
        if ch == ';':
            if not finish_segment():
                return None, '命令包含空段/悬空操作符（Fail-Closed）', True
            operator_pending = False
            i += 1
            continue
        # 其余字符作为普通 token 字符。
        start_token()
        token_chars.append(ch)
        token_raw.append(ch)
        i += 1

    if quote:
        return None, '命令存在未闭合引号（Fail-Closed）', True
    if operator_pending:
        return None, '命令以悬空操作符结尾（Fail-Closed）', True
    finish_token()
    if current:
        segments.append(current)
    if not segments:
        return None, '命令包含空段（Fail-Closed）', True
    return segments, '', False


def _classify_segment(tokens: list[dict], *, workspace_root: str | None,
                      _depth: int = 0) -> CommandSafetyResult:
    """判定单个确定性命令段的安全等级。"""
    if not tokens:
        return _unsafe_result('空命令段（Fail-Closed）', parse_uncertain=True)

    head_token = tokens[0]
    head = str(head_token.get('value') or '')
    if not head:
        return _unsafe_result('命令名为空（Fail-Closed）', parse_uncertain=True)
    # 命令名含反斜杠或引号拼接变形（r\m、'r'm、"rm"）一律 Fail-Closed。
    if head_token.get('tainted'):
        return _unsafe_result(
            f'命令名包含转义/引号拼接变形：{head_token.get("raw")!r}（Fail-Closed）',
            parse_uncertain=True,
        )
    if '/' in head:
        # 带路径的命令名：拒绝相对路径伪装，只接受常见系统二进制绝对路径。
        if not os.path.isabs(head):
            return _unsafe_result(
                f'命令名包含相对路径伪装：{head!r}（Fail-Closed）',
                parse_uncertain=True,
            )
        base = os.path.basename(head)
        allowed_dirs = {'/bin', '/usr/bin', '/usr/local/bin', '/sbin', '/usr/sbin'}
        if os.path.dirname(head) not in allowed_dirs:
            return _unsafe_result(
                f'命令路径不在受信任系统目录：{head!r}（Fail-Closed）',
                parse_uncertain=True,
            )
        head = base

    args = [str(t.get('value') or '') for t in tokens[1:]]
    raw_text = ' '.join([head, *args])
    lower = head.lower()

    # 0) 命令包装器递归展开：env/command/sudo/nohup/time/timeout/nice/xargs。
    if lower in _WRAPPER_COMMANDS:
        if _depth >= 8:
            return _unsafe_result(
                f'命令包装器嵌套过深：{head}（Fail-Closed）',
                parse_uncertain=True, rule_key=f'wrap:{lower}',
            )
        inner_tokens, err = _expand_wrapper(tokens, head, args)
        if inner_tokens is None:
            return _unsafe_result(
                err or f'命令包装器 {head} 无法可靠解析（Fail-Closed）',
                parse_uncertain=True, rule_key=f'wrap:{lower}',
            )
        return _classify_segment(
            inner_tokens, workspace_root=workspace_root, _depth=_depth + 1,
        )

    # 1) 内联解释执行：eval / source / . / exec / bash -c / sh -c / python -c
    if lower in _INLINE_SHELL_COMMANDS:
        if lower in ('bash', 'sh', 'zsh', 'dash', 'ksh'):
            if any(a == '-c' or (a.startswith('-') and 'c' in a[1:] and not a.startswith('--'))
                   for a in args):
                return _unsafe_result(
                    f'内联 shell 执行（{head} -c）无法静态判断，Fail-Closed',
                    parse_uncertain=True, rule_key=f'shell:{lower}',
                )
            # 直接调用 bash 脚本同样无法静态判断。
            return _unsafe_result(
                f'启动 shell 解释器 {head} 无法静态判断，Fail-Closed',
                parse_uncertain=True, rule_key=f'shell:{lower}',
            )
        return _unsafe_result(
            f'内联执行/加载命令 {head} 无法静态判断，Fail-Closed',
            parse_uncertain=True, rule_key=f'shell:{lower}',
        )
    if lower in ('python', 'python3', 'python2', 'node', 'ruby', 'perl', 'php') and any(
        a == '-c' or (a.startswith('-') and a.endswith('c') and len(a) == 2) for a in args
    ):
        return _unsafe_result(
            f'内联解释执行（{head} -c）无法静态判断，Fail-Closed',
            parse_uncertain=True, rule_key=f'shell:{lower}',
        )
    if any(a.startswith('-c') and lower in ('python', 'python3', 'python2') for a in args):
        return _unsafe_result(
            f'内联解释执行（{head} -c）无法静态判断，Fail-Closed',
            parse_uncertain=True, rule_key=f'shell:{lower}',
        )

    # 2) 明确 destructive 操作
    ddl = _SQL_DDL_RE.search(raw_text)
    if ddl or (lower in _SQL_CLIENTS and re.search(
            r'\b(drop|alter|truncate)\b', raw_text, re.IGNORECASE)):
        return CommandSafetyResult(
            level='destructive', risk_level='critical', allow_session_grant=False,
            parse_uncertain=False,
            reason=f'SQL DDL 操作（{ddl.group(0) if ddl else head}）',
            segments=[], rule_key=f'sql:{lower}',
        )

    if lower in _DESTRUCTIVE_COMMANDS or lower.startswith('mkfs.'):
        return CommandSafetyResult(
            level='destructive', risk_level='critical', allow_session_grant=False,
            parse_uncertain=False, reason=f'高危系统/破坏性命令：{head}',
            segments=[], rule_key=f'shell:{lower}',
        )

    if lower in _DELETE_COMMANDS:
        return CommandSafetyResult(
            level='destructive', risk_level='critical', allow_session_grant=False,
            parse_uncertain=False, reason=f'删除类高危命令：{head}',
            segments=[], rule_key=f'shell:{lower}',
        )

    if lower == 'mv':
        # 源或目标越界工作区（或无法确认工作区）→ destructive。
        paths = _extract_mv_paths(args)
        if paths is None or not workspace_root or not paths or any(
            not _is_under_workspace(p, workspace_root) for p in paths
        ):
            return CommandSafetyResult(
                level='destructive', risk_level='critical', allow_session_grant=False,
                parse_uncertain=not bool(workspace_root) or paths is None,
                reason='mv 源/目标越出工作区或无法确认边界',
                segments=[], rule_key='shell:mv',
            )
        return CommandSafetyResult(
            level='risky', risk_level='high', allow_session_grant=True,
            parse_uncertain=False, reason='工作区内 mv 移动文件',
            segments=[], rule_key='shell:mv',
        )

    if lower == 'kill':
        if any(a in ('-9', '-KILL', '-SIGKILL') for a in args):
            return CommandSafetyResult(
                level='destructive', risk_level='critical', allow_session_grant=False,
                parse_uncertain=False, reason='kill -9 强制杀进程',
                segments=[], rule_key='shell:kill',
            )

    if lower == 'git':
        git_args = _strip_git_global_options(args)
        if git_args is None:
            return _unsafe_result(
                'git 全局选项无法可靠解析（Fail-Closed）',
                parse_uncertain=True, rule_key='git:unknown',
            )
        sub = git_args[0].lower() if git_args else ''
        rest = [a.lower() for a in git_args[1:]]
        if sub == 'reset' and any(a == '--hard' for a in rest):
            return CommandSafetyResult(
                level='destructive', risk_level='critical', allow_session_grant=False,
                parse_uncertain=False, reason='git reset --hard 会丢弃本地改动',
                segments=[], rule_key='git:reset-hard',
            )
        if sub == 'push' and any(
            a in ('-f', '--force', '--force-with-lease', '--force-if-includes')
            or a.startswith('--force') or (a.startswith('-') and not a.startswith('--') and 'f' in a[1:])
            for a in rest
        ):
            return CommandSafetyResult(
                level='destructive', risk_level='critical', allow_session_grant=False,
                parse_uncertain=False, reason='git push --force 强制推送',
                segments=[], rule_key='git:push-force',
            )
        if sub == 'clean' and any(
            a.startswith('-') and not a.startswith('--') and 'f' in a[1:] for a in rest
        ):
            return CommandSafetyResult(
                level='destructive', risk_level='critical', allow_session_grant=False,
                parse_uncertain=False, reason='git clean -f 删除未跟踪文件',
                segments=[], rule_key='git:clean-force',
            )
        if sub == 'branch' and any(
            a in ('-d', '-D', '--delete')
            or (a.startswith('-') and not a.startswith('--') and ('d' in a[1:] or 'D' in a[1:]))
            for a in rest
        ):
            return CommandSafetyResult(
                level='destructive', risk_level='critical', allow_session_grant=False,
                parse_uncertain=False, reason='git branch 删除分支',
                segments=[], rule_key='git:branch-delete',
            )

    if lower == 'gh':
        gh_args = _strip_gh_global_options(args)
        if gh_args is None:
            return _unsafe_result(
                'gh 全局选项无法可靠解析（Fail-Closed）',
                parse_uncertain=True, rule_key='gh:unknown',
            )
        if len(gh_args) >= 2 and gh_args[0].lower() == 'pr' and gh_args[1].lower() == 'merge':
            return CommandSafetyResult(
                level='destructive', risk_level='critical', allow_session_grant=False,
                parse_uncertain=False, reason='gh pr merge 合并 PR',
                segments=[], rule_key='gh:pr-merge',
            )

    # 3) 明确安全白名单
    if lower in _SAFE_COMMANDS:
        return CommandSafetyResult(
            level='safe', risk_level='low', allow_session_grant=True,
            parse_uncertain=False, reason=f'只读安全命令：{head}',
            segments=[], rule_key=f'shell:{lower}',
        )

    if lower == 'find':
        if any(a.split('=', 1)[0] in _FIND_UNSAFE_FLAGS for a in args):
            return CommandSafetyResult(
                level='destructive', risk_level='critical', allow_session_grant=False,
                parse_uncertain=False, reason='find 携带写文件/执行外部程序参数',
                segments=[], rule_key='shell:find',
            )
        return CommandSafetyResult(
            level='safe', risk_level='low', allow_session_grant=True,
            parse_uncertain=False, reason='find 只读查找',
            segments=[], rule_key='shell:find',
        )

    if lower == 'git':
        git_args = _strip_git_global_options(args)
        if git_args is None:
            return _unsafe_result(
                'git 全局选项无法可靠解析（Fail-Closed）',
                parse_uncertain=True, rule_key='git:unknown',
            )
        sub = git_args[0].lower() if git_args else ''
        rest = git_args[1:]
        rest_lower = [a.lower() for a in rest]
        if sub in ('diff', 'log', 'show') and any(
            a == '--output' or a.startswith('--output=') for a in rest_lower
        ):
            return CommandSafetyResult(
                level='risky', risk_level='high', allow_session_grant=False,
                parse_uncertain=False, reason=f'git {sub} 携带写文件选项 --output，需审批',
                segments=[], rule_key=f'git:{sub}:output',
            )
        if sub == 'branch':
            allowed_branch_flags = {
                '-a', '-r', '-v', '-vv', '--list', '--all', '--remotes',
                '--show-current', '--contains', '--merged', '--no-merged',
            }
            if all(
                a in allowed_branch_flags or a.startswith('--sort=')
                for a in rest_lower
            ):
                return CommandSafetyResult(
                    level='safe', risk_level='low', allow_session_grant=True,
                    parse_uncertain=False, reason='只读 git 子命令：git branch',
                    segments=[], rule_key='git:branch',
                )
            return CommandSafetyResult(
                level='risky', risk_level='high', allow_session_grant=True,
                parse_uncertain=False,
                reason='git branch 携带写/删/创建参数，需审批',
                segments=[], rule_key='git:branch',
            )
        if sub in _GIT_SAFE_SUBCOMMANDS:
            return CommandSafetyResult(
                level='safe', risk_level='low', allow_session_grant=True,
                parse_uncertain=False, reason=f'只读 git 子命令：git {sub}',
                segments=[], rule_key=f'git:{sub}',
            )
        return CommandSafetyResult(
            level='risky', risk_level='medium', allow_session_grant=True,
            parse_uncertain=False, reason=f'可解析但非只读白名单命令：{raw_text}',
            segments=[], rule_key=f'git:{sub or "unknown"}',
        )

    if lower in ('pytest', 'py.test'):
        return CommandSafetyResult(
            level='safe', risk_level='low', allow_session_grant=True,
            parse_uncertain=False, reason='常规单测命令：pytest',
            segments=[], rule_key='shell:pytest',
        )

    if lower in ('python', 'python3', 'python2'):
        if len(args) >= 2 and args[0] == '-m':
            mod = args[1]
            if mod in ('pytest', 'unittest', 'compileall', 'py_compile'):
                return CommandSafetyResult(
                    level='safe', risk_level='low', allow_session_grant=True,
                    parse_uncertain=False, reason=f'常规单测/编译命令：python -m {mod}',
                    segments=[], rule_key=f'python:m:{mod}',
                )
        return CommandSafetyResult(
            level='risky', risk_level='medium', allow_session_grant=True,
            parse_uncertain=False, reason=f'常规 python 命令：{raw_text}',
            segments=[], rule_key='shell:python',
        )

    if lower == 'npm':
        sub = args[0].lower() if args else ''
        if sub == 'test' or (sub == 'run' and len(args) >= 2 and args[1] in ('test', 'build', 'lint')):
            return CommandSafetyResult(
                level='safe', risk_level='low', allow_session_grant=True,
                parse_uncertain=False, reason=f'常规 npm 构建/测试命令：npm {" ".join(args[:2])}',
                segments=[], rule_key=f'npm:{sub}:{args[1] if sub == "run" and len(args) >= 2 else ""}'.rstrip(':'),
            )
        if sub == 'run' and len(args) >= 2 and args[1] in ('dev', 'start'):
            return CommandSafetyResult(
                level='risky', risk_level='medium', allow_session_grant=True,
                parse_uncertain=False, reason=f'npm 启动开发服务：{raw_text}',
                segments=[], rule_key=f'npm:run:{args[1]}',
            )
        return CommandSafetyResult(
            level='risky', risk_level='high', allow_session_grant=True,
            parse_uncertain=False, reason=f'npm 安装/修改依赖命令：{raw_text}',
            segments=[], rule_key=f'npm:{sub or "install"}',
        )

    if lower == 'node' and any(a == '--check' for a in args):
        return CommandSafetyResult(
            level='safe', risk_level='low', allow_session_grant=True,
            parse_uncertain=False, reason='node --check 语法检查',
            segments=[], rule_key='shell:node-check',
        )

    if lower == 'cargo':
        sub = args[0].lower() if args else ''
        if sub in ('check', 'clippy', 'test', 'build'):
            return CommandSafetyResult(
                level='safe', risk_level='low', allow_session_grant=True,
                parse_uncertain=False, reason=f'常规 cargo 构建/检查命令：cargo {sub}',
                segments=[], rule_key=f'cargo:{sub}',
            )
        return CommandSafetyResult(
            level='risky', risk_level='high', allow_session_grant=True,
            parse_uncertain=False, reason=f'cargo 命令：{raw_text}',
            segments=[], rule_key=f'cargo:{sub or "unknown"}',
        )

    if lower in ('go',) and args and args[0].lower() in ('test', 'build', 'vet'):
        return CommandSafetyResult(
            level='safe', risk_level='low', allow_session_grant=True,
            parse_uncertain=False, reason=f'常规 go 构建/测试命令：go {args[0]}',
            segments=[], rule_key=f'go:{args[0].lower()}',
        )

    # 4) 其余可确定解析的常规命令 → risky（允许会话授权）
    risky_level = 'high' if lower in _HIGH_RISK_RISKY_COMMANDS or lower in (
        'pip', 'pip3', 'apt', 'apt-get', 'yum', 'dnf', 'npm', 'yarn', 'pnpm',
    ) else 'medium'
    return CommandSafetyResult(
        level='risky', risk_level=risky_level, allow_session_grant=True,
        parse_uncertain=False, reason=f'可解析但非安全白名单命令：{raw_text}',
        segments=[], rule_key=f'shell:{lower}',
    )


def analyze_command(command: str, workspace_root: str | None = None) -> CommandSafetyResult:
    """分析 shell 命令字符串，返回 Fail-Closed 安全分析结果。

    - 遇到任何不确定词法结构（子 shell、反引号、变量展开、重定向、未闭合引号、
      命令名拼接/转义等）立即返回 unsafe，且 allow_session_grant=False；
    - 按 &&、||、;、| 拆分为独立命令段逐段分析，取最高风险级别汇总。
    """
    if not isinstance(command, str):
        return _unsafe_result('命令不是字符串（Fail-Closed）', parse_uncertain=True)
    segments_tokens, error, uncertain = _tokenize_and_split(command)
    if error:
        return _unsafe_result(error, parse_uncertain=uncertain)

    segment_results: list[CommandSafetyResult] = []
    segment_dicts: list[dict] = []
    for tokens in segments_tokens or []:
        res = _classify_segment(tokens, workspace_root=workspace_root)
        seg = {
            'command': ' '.join(t.get('raw', '') for t in tokens),
            'tokens': [t.get('value', '') for t in tokens],
            'level': res.level,
            'risk_level': res.risk_level,
            'reason': res.reason,
            'allow_session_grant': res.allow_session_grant,
            'rule_key': res.rule_key,
            'parse_uncertain': res.parse_uncertain,
        }
        res.segments = [seg]
        segment_results.append(res)
        segment_dicts.append(seg)

    if not segment_results:
        return _unsafe_result('没有可解析命令段（Fail-Closed）', parse_uncertain=True)

    overall_level = 'safe'
    overall_risk = 'low'
    overall_allow = True
    overall_uncertain = False
    reasons: list[str] = []
    rule_key = ''
    for res in segment_results:
        overall_level = _merge_level(overall_level, res.level)
        overall_risk = _merge_risk(overall_risk, res.risk_level)
        if not res.allow_session_grant or res.parse_uncertain:
            overall_allow = False
        overall_uncertain = overall_uncertain or res.parse_uncertain
        if res.reason:
            reasons.append(res.reason)
        if res.allow_session_grant and not rule_key:
            rule_key = res.rule_key
    # 只要任一段禁止授权或解析不确定，整体禁止会话授权。
    if overall_uncertain:
        overall_allow = False
    # 取最严格段（风险最高）的 rule_key 作为整体规则键。
    worst = max(segment_results, key=lambda r: (
        _LEVEL_ORDER.get(r.level, 2), _RISK_ORDER.get(r.risk_level, 2)))
    rule_key = worst.rule_key or rule_key
    if not overall_allow:
        # 不可授权项不给出可用于白名单的 rule_key 也保留原因标识，但调用方会看 allow 标志。
        pass

    # 结果以最严格段的风险等级为准；如果最严格段是 risky 但存在 high 段则取最高 risk。
    return CommandSafetyResult(
        level=overall_level,
        risk_level=overall_risk,
        allow_session_grant=bool(overall_allow and not overall_uncertain),
        parse_uncertain=overall_uncertain,
        reason=reasons[0] if len(segment_results) == 1 else '; '.join(reasons),
        segments=segment_dicts,
        rule_key=rule_key,
    )


# 兼容别名，供不同调用方接入。
analyze_shell_command = analyze_command
check_command_safety = analyze_command
