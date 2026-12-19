"""统一只读策略：未知工具、未知命令及未知引擎一律拒绝。

本模块只做判定与白名单查询，不执行命令，也不依赖具体引擎的运行时状态。
ACP 默认严格拒绝管道；子代理的事件审核可显式开启只读管道兼容。
"""
from __future__ import annotations

import re
import shlex
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from fnmatch import fnmatchcase
from pathlib import PurePosixPath
from types import MappingProxyType
from typing import Any

__all__ = [
    'FORBIDDEN_READONLY_FLAGS',
    'READONLY_TOOL_NAMES',
    'READONLY_BASH_ALLOWLIST',
    'READONLY_DISALLOWED_TOOLS',
    'DROID_READONLY_TOOLS',
    'ACP_READONLY_TOOL_TOKENS',
    'ACP_WRITE_TOOL_TOKENS',
    'ACP_EXEC_TOOL_TOKENS',
    'SUBAGENT_READONLY_TOOL_NAMES',
    'READONLY_COMMANDS',
    'GIT_READONLY_SUBCOMMANDS',
    'FIND_WRITE_ACTIONS',
    'ENGINE_READONLY_POLICIES',
    'ReadOnlyPolicy',
    'assert_no_forbidden_readonly_flags',
    'is_forbidden_readonly_token',
    'is_readonly_tool_name',
    'is_readonly_shell_command',
    'is_acp_readonly_tool_call',
    'get_engine_readonly_policy',
    'get_engine_readonly_capabilities',
    'get_engine_readonly_tools',
    'get_engine_readonly_bash_allowlist',
    'get_engine_readonly_disallowed_tools',
    'get_engine_readonly_permission_mode',
    'get_engine_readonly_sandbox_mode',
    'get_engine_readonly_approval_policy',
    'is_engine_readonly_tool',
    'is_engine_readonly_bash_tool',
]

# S9 硬红线：只读或计划模式禁止任何形式的权限提权参数。
FORBIDDEN_READONLY_FLAGS = (
    '--dangerously-skip-permissions', '--dangerously-bypass-approvals-and-sandbox',
    '--skip-permissions-unsafe', '--yolo', '--auto', 'bypassPermissions', '-y',
)
_FORBIDDEN_READONLY_FLAG_NAMES = frozenset(flag.lower() for flag in FORBIDDEN_READONLY_FLAGS)

# 交互式子代理共用的工具白名单；元组不可变，避免调用方意外改写单一真源。
READONLY_TOOL_NAMES = ('Read', 'Grep', 'Glob', 'LS')
READONLY_BASH_ALLOWLIST = (
    'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(wc:*)',
    'Bash(pwd:*)', 'Bash(find:*)', 'Bash(grep:*)', 'Bash(rg:*)', 'Bash(stat:*)',
    'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)',
)
READONLY_DISALLOWED_TOOLS = ('Edit', 'Write', 'MultiEdit', 'NotebookEdit')
DROID_READONLY_TOOLS = READONLY_TOOL_NAMES

# ACP 工具名按词元识别；写工具词元优先于只读词元，防止混合名称绕过。
ACP_READONLY_TOOL_TOKENS = frozenset({
    'read', 'readfile', 'view', 'cat', 'grep', 'glob', 'ls', 'list', 'listdir',
    'search', 'find', 'query', 'lookup', 'inspect', 'stat', 'head', 'tail', 'wc',
    'pwd', 'show',
})
ACP_WRITE_TOOL_TOKENS = frozenset({
    'edit', 'write', 'create', 'delete', 'remove', 'rm', 'move', 'rename', 'patch',
    'apply', 'save', 'modify', 'update', 'insert', 'append', 'truncate', 'mkdir',
    'touch', 'chmod', 'chown', 'copy', 'cp', 'mv', 'overwrite', 'overwrites',
    'overwriting', 'overwritten',
})
ACP_EXEC_TOOL_TOKENS = frozenset({
    'execute', 'exec', 'run', 'bash', 'shell', 'command', 'terminal',
})

# 子代理工具事件审核采用精确名称匹配，不把通用词元当作白名单。
SUBAGENT_READONLY_TOOL_NAMES = frozenset({
    'read', 'read_file', 'readfile', 'grep', 'grep_search', 'find', 'find_by_name',
    'ls', 'glob', 'list_dir', 'listdir', 'view', 'view_file', 'search', 'search_files',
    'read_directory', 'todowrite', 'todo_write', 'webfetch', 'websearch', 'task',
})

# 只读命令取各调用方白名单的并集；管道及每个命令的参数仍须单独通过安全检查。
READONLY_COMMANDS = frozenset({
    'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'find', 'grep', 'rg', 'stat', 'file',
    'du', 'df', 'tree', 'git', 'diff', 'realpath', 'readlink', 'basename', 'dirname',
    'which', 'type', 'id', 'whoami', 'date', 'uname', 'sort', 'uniq', 'cut', 'tr',
    'true', 'nl', 'sed',
})
GIT_READONLY_SUBCOMMANDS = frozenset({
    'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'grep', 'blame',
    'describe',
})
FIND_WRITE_ACTIONS = frozenset({
    '-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf',
    '-fls', '-fprint0',
})

_SHELL_META_RE = re.compile(r'[><|;&`$()\n\r\\]')
_TOKEN_RE = re.compile(r'[a-z]+')
_ACP_CAMEL_BOUNDARY_RE = re.compile(r'(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])')
_ACP_READONLY_NAME_RE = re.compile(
    r'^(?:read|readfile|view|cat|grep|glob|ls|list|listdir|search|find|query|lookup|'
    r'inspect|stat|head|tail|wc|pwd|show)'
    r'(?:[_-](?:file|files|directory|dir|name|search|content|text|by))*$'
)
_ACP_EXEC_NAME_RE = re.compile(
    r'^(?:execute|exec|run|bash|shell|command|terminal)'
    r'(?:[_-](?:command|execution|tool|call))*$'
)
# 中文工具名只接受封闭集合中的精确名称，不使用子串推断只读能力。
_ACP_READONLY_ZH_NAMES = frozenset({
    '读取文件', '查看目录', '搜索代码', '列出文件', '查询定义', '浏览文档',
})
_SHELL_EXPANSION_CHARS = frozenset('*?[]{}~')
_READONLY_BIN_DIRS = frozenset({
    '/bin', '/usr/bin', '/usr/local/bin', '/sbin', '/usr/sbin',
})
_SED_ADDRESS = r'(?:[0-9]+|\$|/[^/\r\n]*/)'
_SED_PRINT_SCRIPT_RE = re.compile(
    rf'\s*(?:(?:{_SED_ADDRESS})(?:,(?:{_SED_ADDRESS}))?\s*)?[p=]\s*'
)


def is_forbidden_readonly_token(token: str) -> bool:
    """判断单个参数是否命中 S9 红线，同时覆盖等号形式及大小写变体。"""
    value = str(token or '')
    lower = value.lower()
    if lower in _FORBIDDEN_READONLY_FLAG_NAMES:
        return True
    if lower.startswith(('--dangerously-', '--auto=', '--yolo=',
                         '--skip-permissions-unsafe=',
                         '--permission-mode=bypasspermissions')):
        return True
    return lower.startswith('-y') and not lower.startswith('--')


def assert_no_forbidden_readonly_flags(argv: Sequence[str]) -> None:
    """校验完整参数序列；分离形式的权限模式及非法入参也不会放行。"""
    if isinstance(argv, (str, bytes)) or not isinstance(argv, Sequence):
        raise ValueError('只读模式权限参数必须以参数序列传入')
    for token in argv:
        if is_forbidden_readonly_token(str(token or '')):
            raise ValueError(f'只读模式禁止危险权限参数：{token}')


def is_readonly_tool_name(tool_name: str) -> bool:
    """判断子代理工具事件是否属于精确只读工具白名单。"""
    return isinstance(tool_name, str) and tool_name.strip().lower() in SUBAGENT_READONLY_TOOL_NAMES


def _command_name(token: str) -> str:
    """只接受裸命令或系统二进制目录中的绝对路径，拒绝相对路径伪装。"""
    if '/' not in token:
        return token
    path = PurePosixPath(token)
    if not path.is_absolute() or str(path.parent) not in _READONLY_BIN_DIRS:
        return ''
    return path.name


def _has_write_option(
    args: Sequence[str],
    *,
    long_options: Sequence[str] = (),
    short_options: Sequence[str] = (),
) -> bool:
    """识别会写文件、启动外部程序或修改系统状态的常见参数及唯一缩写。"""
    for token in args:
        if token == '--':
            break
        name = token.partition('=')[0]
        for option in long_options:
            if (token == option or token.startswith(option + '=')
                    or (name.startswith('--') and option.startswith(name))):
                return True
        for option in short_options:
            if token.startswith(option) and not token.startswith('--'):
                return True
    return False


def _has_short_option_in_bundle(args: Sequence[str], option: str) -> bool:
    """识别短选项组合中的目标选项，并遵守双横线后的操作数边界。"""
    for token in args:
        if token == '--':
            break
        if (token.startswith('-') and not token.startswith('--')
                and option in token[1:]):
            return True
    return False


def _has_long_option_prefix(args: Sequence[str], option: str) -> bool:
    """识别接受唯一缩写形式的长选项，并遵守双横线后的操作数边界。"""
    for token in args:
        if token == '--':
            break
        name = token.partition('=')[0]
        if name.startswith('--') and option.startswith(name):
            return True
    return False


def _is_readonly_uniq(args: Sequence[str]) -> bool:
    """解析去重命令的选项与操作数，第二个操作数始终是输出文件。"""
    value_short = frozenset({'f', 's', 'w'})
    flag_short = frozenset({'c', 'd', 'D', 'i', 'u', 'z'})
    value_long = frozenset({'--skip-fields', '--skip-chars', '--check-chars'})
    flag_long = frozenset({
        '--count', '--repeated', '--all-repeated', '--ignore-case',
        '--unique', '--zero-terminated', '--group',
    })
    operands: list[str] = []
    options_enabled = True
    index = 0
    while index < len(args):
        token = args[index]
        if options_enabled and token == '--':
            options_enabled = False
        elif options_enabled and token.startswith('--'):
            option = token.partition('=')[0]
            if option in value_long:
                if '=' not in token:
                    index += 1
                    if index >= len(args):
                        return False
            elif option not in flag_long:
                return False
        elif options_enabled and token.startswith('-') and token != '-':
            offset = 1
            while offset < len(token):
                flag = token[offset]
                if flag in value_short:
                    if offset + 1 == len(token):
                        index += 1
                        if index >= len(args):
                            return False
                    break
                if flag not in flag_short:
                    return False
                offset += 1
        else:
            operands.append(token)
        index += 1
    return len(operands) <= 1


def _has_git_signature_format(args: Sequence[str]) -> bool:
    """拒绝会触发签名验证及外部 GPG 的 pretty 格式占位符。"""
    for index, token in enumerate(args):
        value = ''
        if token in ('--format', '--pretty') and index + 1 < len(args):
            value = args[index + 1]
        elif token.startswith('--format=') or token.startswith('--pretty='):
            value = token.partition('=')[2]
        if re.search(r'%G', value):
            return True
    return False


def _is_safe_sed_script(script: str) -> bool:
    """仅允许显式输出地址行的打印脚本，排除写入、执行与替换命令。"""
    return bool(_SED_PRINT_SCRIPT_RE.fullmatch(script))


def _is_readonly_sed(args: Sequence[str]) -> bool:
    """解析 sed 选项，要求显式静默打印且脚本只能输出到标准输出。"""
    print_mode = False
    explicit_script = False
    scripts: list[str] = []
    index = 0
    while index < len(args):
        token = args[index]
        if token == '--':
            break
        if token.startswith('--'):
            option, separator, value = token.partition('=')
            if option == '--expression':
                if not separator:
                    index += 1
                    if index >= len(args):
                        return False
                    value = args[index]
                scripts.append(value)
                explicit_script = True
            elif option in ('--quiet', '--silent'):
                print_mode = True
            elif option not in ('--regexp-extended', '--posix', '--debug'):
                return False
        elif token.startswith('-') and token != '-':
            offset = 1
            while offset < len(token):
                flag = token[offset]
                if flag == 'n':
                    print_mode = True
                    offset += 1
                elif flag == 'E':
                    offset += 1
                elif flag == 'e':
                    value = token[offset + 1:]
                    if not value:
                        index += 1
                        if index >= len(args):
                            return False
                        value = args[index]
                    scripts.append(value)
                    explicit_script = True
                    offset = len(token)
                else:
                    return False
        elif not explicit_script:
            # 未使用表达式选项时，首个位置参数是脚本，其余位置参数是输入文件。
            scripts.append(token)
            explicit_script = True
        index += 1
    return bool(print_mode and scripts) and all(_is_safe_sed_script(script) for script in scripts)


def _is_readonly_segment(tokens: Sequence[str]) -> bool:
    """判定一个不含 shell 元字符的命令片段是否只读。"""
    if not tokens:
        return False
    head = _command_name(tokens[0])
    args = list(tokens[1:])
    if head not in READONLY_COMMANDS:
        return False
    if head == 'git':
        # 全局参数可能替换命令或注入分页器，因此只接受直接的只读子命令。
        if len(args) < 1 or args[0] not in GIT_READONLY_SUBCOMMANDS:
            return False
        if _has_write_option(
            args[1:],
            long_options=('--output', '--ext-diff', '--textconv',
                          '--open-files-in-pager', '--show-signature',
                          '--verify-signatures', '--paginate', '--submodule',
                          '--recurse-submodules'),
            short_options=('-o', '-O'),
        ) or _has_git_signature_format(args[1:]):
            return False
    elif head == 'find':
        for token in args:
            if token.split('=', 1)[0] in FIND_WRITE_ACTIONS:
                return False
    elif head == 'sed':
        return _is_readonly_sed(args)
    elif head == 'sort':
        if _has_write_option(
            args, long_options=('--output', '--compress-program'), short_options=('-o',),
        ):
            return False
    elif head == 'uniq':
        return _is_readonly_uniq(args)
    elif head == 'file':
        # 编译魔法文件会写入磁盘，短选项还可能隐藏在组合参数中。
        if (_has_write_option(args, long_options=('--compile',))
                or _has_long_option_prefix(args, '--compile')):
            return False
        if _has_short_option_in_bundle(args, 'C'):
            return False
    elif head in ('tree', 'diff'):
        if _has_write_option(args, long_options=('--output',), short_options=('-o',)):
            return False
    elif head == 'rg':
        if _has_write_option(args, long_options=('--pre', '--hostname-bin')):
            return False
    elif head == 'date':
        if _has_write_option(args, long_options=('--set',), short_options=('-s',)):
            return False
    return True


def _has_unquoted_shell_expansion(text: str) -> bool:
    """拒绝未加引号的通配符、花括号及波浪号，避免校验后发生 shell 展开。"""
    quote = ''
    for char in text:
        if quote == "'":
            if char == "'":
                quote = ''
            continue
        if quote == '"':
            if char == '"':
                quote = ''
            continue
        if char in ("'", '"'):
            quote = char
        elif char in _SHELL_EXPANSION_CHARS:
            return True
    return False


def _split_unquoted_pipes(text: str) -> list[str]:
    """仅在引号外拆分管道运算符，保留正则或文件名中的字面管道。"""
    segments: list[str] = []
    quote = ''
    start = 0
    for index, char in enumerate(text):
        if quote == "'":
            if char == "'":
                quote = ''
            continue
        if quote == '"':
            if char == '"':
                quote = ''
            continue
        if char in ("'", '"'):
            quote = char
        elif char == '|':
            segments.append(text[start:index])
            start = index + 1
    segments.append(text[start:])
    return segments


def is_readonly_shell_command(command: str, *, allow_readonly_pipe: bool = False) -> bool:
    """判断 shell 命令是否完全只读；默认拒绝管道，显式开启后逐段校验。"""
    if not isinstance(command, str):
        return False
    text = command.strip()
    if not text or '\n' in text or '\r' in text:
        return False
    if _has_unquoted_shell_expansion(text):
        return False
    if allow_readonly_pipe:
        # 仅移除普通管道后再检查元字符，双管道、后台符及重定向仍会被拒绝。
        if _SHELL_META_RE.search(text.replace('|', '')):
            return False
        segments = _split_unquoted_pipes(text)
    else:
        if _SHELL_META_RE.search(text):
            return False
        segments = [text]
    for segment in segments:
        if not segment.strip():
            return False
        try:
            tokens = shlex.split(segment, posix=True)
        except (ValueError, TypeError):
            return False
        if not _is_readonly_segment(tokens):
            return False
    return True


def _permission_tool_info(params: Mapping[str, Any]) -> tuple[list[str], str, str]:
    """从 ACP 两种命名风格中提取工具名、标题及待执行命令。"""
    if not isinstance(params, Mapping):
        return [], '', ''
    tool_call = params.get('toolCall')
    if not isinstance(tool_call, Mapping):
        tool_call = params.get('tool_call')
    if not isinstance(tool_call, Mapping):
        return [], '', ''
    names = []
    for key in ('kind', 'name', 'toolName', 'tool_name'):
        value = tool_call.get(key)
        if isinstance(value, str) and value.strip():
            names.append(value.strip())
    title = tool_call.get('title') if isinstance(tool_call.get('title'), str) else ''
    raw_input = tool_call.get('rawInput') or tool_call.get('args') or tool_call.get('input') or {}
    command = ''
    if isinstance(raw_input, Mapping):
        for key in ('command', 'CommandLine', 'cmd', 'command_line', 'shell_command'):
            value = raw_input.get(key)
            if isinstance(value, str) and value.strip():
                command = value
                break
    elif isinstance(raw_input, str):
        command = raw_input
    return names, title, command


def _token_set(text: str) -> set[str]:
    return set(_TOKEN_RE.findall(text.lower()))


def _acp_name_forms(name: str):
    """生成驼峰转分隔符及去命名空间后的工具名候选。"""
    normalized = _ACP_CAMEL_BOUNDARY_RE.sub('_', name).lower()
    yield re.sub(r'[.:]+', '_', normalized)
    if '__' in normalized or '.' in normalized or ':' in normalized:
        yield re.split(r'__|[:.]', normalized)[-1]


def _is_known_acp_readonly_name(name: str) -> bool:
    return name in _ACP_READONLY_ZH_NAMES or any(
        _ACP_READONLY_NAME_RE.fullmatch(form) for form in _acp_name_forms(name)
    )


def _is_known_acp_exec_name(name: str) -> bool:
    return any(_ACP_EXEC_NAME_RE.fullmatch(form) for form in _acp_name_forms(name))


def is_acp_readonly_tool_call(params: Mapping[str, Any]) -> bool:
    """判定 ACP 权限请求是否只读；写工具优先，未知请求默认拒绝。"""
    names, title, command = _permission_tool_info(params)
    if not names and not title and not command:
        return False
    name_tokens: set[str] = set()
    for value in names:
        name_tokens |= _token_set(value)
    all_tokens = name_tokens | _token_set(title)
    known_readonly_name = any(_is_known_acp_readonly_name(value) for value in names)
    known_exec_name = any(_is_known_acp_exec_name(value) for value in names)
    if all_tokens & ACP_WRITE_TOOL_TOKENS:
        return False
    lower = ' '.join([*names, title]).lower()
    if any(word in lower for word in ('写入', '修改', '删除', '创建', '保存', '移动',
                                      '重命名', '追加', '覆盖', '清空', '复制')):
        return False
    if command:
        # 只有明确声明的执行类工具才能进入命令校验，读工具与未知工具不借用命令放行。
        return bool(
            known_exec_name and not known_readonly_name
            and is_readonly_shell_command(command, allow_readonly_pipe=False)
        )
    if all_tokens & ACP_EXEC_TOOL_TOKENS:
        return False
    if known_readonly_name:
        return True
    return False


@dataclass(frozen=True)
class ReadOnlyPolicy:
    """不可变的引擎只读能力声明；空声明即默认拒绝。"""

    engine: str = ''
    tool_names: tuple[str, ...] = ()
    bash_allowlist: tuple[str, ...] = ()
    disallowed_tools: tuple[str, ...] = ()
    permission_mode: str | None = None
    sandbox_mode: str | None = None
    approval_policy: str | None = None
    native_readonly: bool = False
    acp_readonly: bool = False
    allow_readonly_pipe: bool = False

    @property
    def readonly_supported(self) -> bool:
        """是否存在可执行的只读约束；纯空策略不代表支持只读。"""
        return bool(
            self.tool_names or self.bash_allowlist or self.permission_mode
            or self.sandbox_mode or self.approval_policy
            or self.native_readonly or self.acp_readonly
        )

    def allows_tool(self, tool_name: str) -> bool:
        """按引擎声明的精确工具白名单判定。"""
        return self.readonly_supported and isinstance(tool_name, str) and tool_name in self.tool_names

    def allows_bash_tool(self, tool_spec: str) -> bool:
        """按引擎声明的 Bash 规则匹配；规则之外的命令一律拒绝。"""
        return bool(
            self.readonly_supported and isinstance(tool_spec, str)
            and any(fnmatchcase(tool_spec, pattern) for pattern in self.bash_allowlist)
        )

    def allows_shell_command(self, command: str) -> bool:
        """在引擎具备只读能力的前提下，按统一 shell 策略判定。"""
        return self.readonly_supported and is_readonly_shell_command(
            command, allow_readonly_pipe=self.allow_readonly_pipe,
        )


# 引擎能力是唯一真源；未登记的引擎返回空策略，不继承其他引擎的白名单。
_AGY_POLICY = ReadOnlyPolicy(engine='agy', acp_readonly=True)
_KIMI_POLICY = ReadOnlyPolicy(engine='kimi', acp_readonly=True)
ENGINE_READONLY_POLICIES = MappingProxyType({
    'workbuddy': ReadOnlyPolicy(
        engine='workbuddy', tool_names=READONLY_TOOL_NAMES,
        bash_allowlist=READONLY_BASH_ALLOWLIST,
        disallowed_tools=READONLY_DISALLOWED_TOOLS, permission_mode='dontAsk',
    ),
    'workbuddy_intl': ReadOnlyPolicy(
        engine='workbuddy_intl', tool_names=READONLY_TOOL_NAMES,
        bash_allowlist=READONLY_BASH_ALLOWLIST,
        disallowed_tools=READONLY_DISALLOWED_TOOLS, permission_mode='dontAsk',
    ),
    'claude': ReadOnlyPolicy(
        engine='claude', tool_names=READONLY_TOOL_NAMES,
        bash_allowlist=READONLY_BASH_ALLOWLIST,
        disallowed_tools=READONLY_DISALLOWED_TOOLS, permission_mode='dontAsk',
    ),
    'glm': ReadOnlyPolicy(
        engine='glm', tool_names=READONLY_TOOL_NAMES,
        bash_allowlist=READONLY_BASH_ALLOWLIST,
        disallowed_tools=READONLY_DISALLOWED_TOOLS, permission_mode='dontAsk',
    ),
    'droid': ReadOnlyPolicy(
        engine='droid', tool_names=DROID_READONLY_TOOLS,
        disallowed_tools=READONLY_DISALLOWED_TOOLS,
    ),
    'codex': ReadOnlyPolicy(
        engine='codex', sandbox_mode='read-only', approval_policy='never',
        native_readonly=True,
    ),
    'agy': _AGY_POLICY,
    'kimi': _KIMI_POLICY,
})

_ENGINE_ALIASES = MappingProxyType({
    'wb': 'workbuddy', 'workbuddy_cn': 'workbuddy',
    'workbuddy_intl': 'workbuddy_intl', 'wb_intl': 'workbuddy_intl',
    'claude_code': 'claude', 'factory': 'droid', 'openai': 'codex',
    'antigravity': 'agy', 'gemini': 'agy',
})


def get_engine_readonly_policy(engine: str) -> ReadOnlyPolicy:
    """查询引擎只读能力；未知引擎返回默认拒绝策略。"""
    normalized = str(engine or '').strip().lower().replace('-', '_')
    canonical = _ENGINE_ALIASES.get(normalized, normalized)
    return ENGINE_READONLY_POLICIES.get(canonical, ReadOnlyPolicy(engine=canonical))


def get_engine_readonly_capabilities(engine: str) -> ReadOnlyPolicy:
    """返回引擎能力声明的兼容查询接口。"""
    return get_engine_readonly_policy(engine)


def get_engine_readonly_tools(engine: str) -> tuple[str, ...]:
    """查询引擎精确工具白名单。"""
    return get_engine_readonly_policy(engine).tool_names


def get_engine_readonly_bash_allowlist(engine: str) -> tuple[str, ...]:
    """查询引擎 Bash 规则白名单。"""
    return get_engine_readonly_policy(engine).bash_allowlist


def get_engine_readonly_disallowed_tools(engine: str) -> tuple[str, ...]:
    """查询引擎显式禁用的写工具。"""
    return get_engine_readonly_policy(engine).disallowed_tools


def get_engine_readonly_permission_mode(engine: str) -> str | None:
    """查询引擎只读权限模式。"""
    return get_engine_readonly_policy(engine).permission_mode


def get_engine_readonly_sandbox_mode(engine: str) -> str | None:
    """查询引擎只读沙箱模式。"""
    return get_engine_readonly_policy(engine).sandbox_mode


def get_engine_readonly_approval_policy(engine: str) -> str | None:
    """查询引擎只读审批策略。"""
    return get_engine_readonly_policy(engine).approval_policy


def is_engine_readonly_tool(engine: str, tool_name: str) -> bool:
    """查询工具名或 Bash 规则是否命中引擎只读白名单。"""
    policy = get_engine_readonly_policy(engine)
    return policy.allows_tool(tool_name) or policy.allows_bash_tool(tool_name)


def is_engine_readonly_bash_tool(engine: str, tool_spec: str) -> bool:
    """仅查询 Bash 规则是否命中引擎只读白名单。"""
    return get_engine_readonly_policy(engine).allows_bash_tool(tool_spec)
