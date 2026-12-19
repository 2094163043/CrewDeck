"""只读策略单一真源的允许、拒绝及兼容边界测试。"""
from dataclasses import FrozenInstanceError

import pytest

from modules.readonly_policy import (
    ACP_EXEC_TOOL_TOKENS,
    ACP_READONLY_TOOL_TOKENS,
    ACP_WRITE_TOOL_TOKENS,
    DROID_READONLY_TOOLS,
    ENGINE_READONLY_POLICIES,
    FIND_WRITE_ACTIONS,
    FORBIDDEN_READONLY_FLAGS,
    GIT_READONLY_SUBCOMMANDS,
    READONLY_BASH_ALLOWLIST,
    READONLY_COMMANDS,
    READONLY_DISALLOWED_TOOLS,
    READONLY_TOOL_NAMES,
    SUBAGENT_READONLY_TOOL_NAMES,
    ReadOnlyPolicy,
    assert_no_forbidden_readonly_flags,
    get_engine_readonly_approval_policy,
    get_engine_readonly_bash_allowlist,
    get_engine_readonly_capabilities,
    get_engine_readonly_disallowed_tools,
    get_engine_readonly_permission_mode,
    get_engine_readonly_policy,
    get_engine_readonly_sandbox_mode,
    get_engine_readonly_tools,
    is_acp_readonly_tool_call,
    is_engine_readonly_bash_tool,
    is_engine_readonly_tool,
    is_forbidden_readonly_token,
    is_readonly_shell_command,
    is_readonly_tool_name,
)


def _acp(name=None, title=None, command=None, *, snake_case=False):
    tool_call = {}
    if name is not None:
        tool_call['name'] = name
    if title is not None:
        tool_call['title'] = title
    if command is not None:
        tool_call['rawInput'] = {'command': command}
    return {'tool_call' if snake_case else 'toolCall': tool_call}


def test_default_policy_denies_everything():
    policy = ReadOnlyPolicy()
    assert not policy.readonly_supported
    assert not policy.allows_tool('Read')
    assert not policy.allows_bash_tool('Bash(ls:*)')
    assert not policy.allows_shell_command('ls')
    assert get_engine_readonly_policy('unknown-engine') == ReadOnlyPolicy(engine='unknown_engine')
    assert get_engine_readonly_policy('') == ReadOnlyPolicy()


def test_policy_and_capability_table_are_immutable():
    policy = get_engine_readonly_policy('workbuddy')
    with pytest.raises(FrozenInstanceError):
        policy.tool_names = ()
    with pytest.raises(TypeError):
        ENGINE_READONLY_POLICIES['unknown'] = policy


@pytest.mark.parametrize('engine', ['workbuddy', 'workbuddy_intl', 'claude', 'glm'])
def test_interactive_engine_readonly_allowlists(engine):
    assert get_engine_readonly_tools(engine) == READONLY_TOOL_NAMES
    assert get_engine_readonly_bash_allowlist(engine) == READONLY_BASH_ALLOWLIST
    assert get_engine_readonly_disallowed_tools(engine) == READONLY_DISALLOWED_TOOLS
    assert get_engine_readonly_permission_mode(engine) == 'dontAsk'
    assert get_engine_readonly_sandbox_mode(engine) is None
    assert get_engine_readonly_approval_policy(engine) is None
    assert get_engine_readonly_capabilities(engine) is get_engine_readonly_policy(engine)


def test_droid_and_codex_capabilities():
    assert get_engine_readonly_tools('droid') == DROID_READONLY_TOOLS == READONLY_TOOL_NAMES
    assert get_engine_readonly_bash_allowlist('droid') == ()
    assert get_engine_readonly_disallowed_tools('droid') == READONLY_DISALLOWED_TOOLS
    codex = get_engine_readonly_policy('codex')
    assert codex.native_readonly
    assert get_engine_readonly_tools('codex') == ()
    assert get_engine_readonly_sandbox_mode('codex') == 'read-only'
    assert get_engine_readonly_approval_policy('codex') == 'never'


@pytest.mark.parametrize('alias,canonical', [
    ('workbuddy-cn', 'workbuddy'), ('wb', 'workbuddy'),
    ('workbuddy-intl', 'workbuddy_intl'), ('wb-intl', 'workbuddy_intl'),
    ('claude-code', 'claude'), ('factory', 'droid'), ('openai', 'codex'),
    ('antigravity', 'agy'), ('gemini', 'agy'),
])
def test_engine_aliases(alias, canonical):
    assert get_engine_readonly_policy(alias).engine == canonical


@pytest.mark.parametrize('engine', ['agy', 'kimi'])
def test_acp_engines_declare_callback_enforcement(engine):
    policy = get_engine_readonly_policy(engine)
    assert policy.readonly_supported
    assert policy.acp_readonly
    assert not policy.native_readonly
    assert policy.tool_names == ()
    assert policy.bash_allowlist == ()


@pytest.mark.parametrize('engine', ['workbuddy', 'claude', 'droid'])
@pytest.mark.parametrize('tool', ['Read', 'Grep', 'Glob', 'LS'])
def test_engine_exact_readonly_tools(engine, tool):
    assert is_engine_readonly_tool(engine, tool)
    assert get_engine_readonly_policy(engine).allows_tool(tool)


@pytest.mark.parametrize('tool', [
    'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'read', 'READ',
    'ReadFile', 'Unknown', '', None,
])
def test_engine_rejects_unknown_or_write_tools(tool):
    assert not is_engine_readonly_tool('workbuddy', tool)
    assert not get_engine_readonly_policy('droid').allows_tool(tool)


@pytest.mark.parametrize('pattern', READONLY_BASH_ALLOWLIST)
def test_engine_accepts_declared_bash_patterns(pattern):
    assert is_engine_readonly_tool('workbuddy', pattern)
    assert is_engine_readonly_bash_tool('workbuddy', pattern)


@pytest.mark.parametrize('pattern', [
    'Bash(rm:*)', 'Bash(git push:*)', 'Bash(sed:*)', 'Bash(find:*)extra',
    'Bash(ls', '', None,
])
def test_engine_rejects_undeclared_bash_patterns(pattern):
    assert not is_engine_readonly_bash_tool('workbuddy', pattern)
    assert not is_engine_readonly_tool('claude', pattern)


def test_engine_read_tool_is_not_a_bash_pattern():
    assert is_engine_readonly_tool('claude', 'Read')
    assert not is_engine_readonly_bash_tool('claude', 'Read')


def test_codex_does_not_inherit_claude_tool_whitelist():
    assert not is_engine_readonly_tool('codex', 'Read')
    assert not is_engine_readonly_tool('codex', 'Bash(ls:*)')
    assert get_engine_readonly_policy('codex').allows_shell_command('git status --short')


@pytest.mark.parametrize('name', sorted(SUBAGENT_READONLY_TOOL_NAMES))
def test_subagent_exact_readonly_tool_names(name):
    assert is_readonly_tool_name(name)
    assert is_readonly_tool_name(name.upper())


@pytest.mark.parametrize('name', [
    'bash', 'shell', 'write', 'edit', 'read_and_write', 'read_file_extra', '', None,
])
def test_subagent_rejects_unknown_or_write_tool_names(name):
    assert not is_readonly_tool_name(name)


@pytest.mark.parametrize('params', [
    _acp('Read'), _acp('read_file'), _acp('Grep'), _acp('Glob'), _acp('LS'),
    _acp('list_directory'), _acp('view'), _acp('读取文件'),
    _acp('查看目录'), _acp('搜索代码'), _acp('列出文件'),
    _acp('查询定义'), _acp('浏览文档'), _acp(snake_case=True, name='Read'),
    _acp('ReadFile'), _acp('readDirectory'), _acp('mcp__filesystem__read_file'),
    _acp('functions.read'),
])
def test_acp_accepts_readonly_tools(params):
    assert is_acp_readonly_tool_call(params)


@pytest.mark.parametrize('params', [
    None, [], {}, {'toolCall': None}, {'toolCall': 'Read'},
    _acp('UnknownTool'), _acp(), _acp(None, title='未知操作'),
    _acp(None, title='读取文件'), _acp(None, title='Read'),
    _acp('UnknownTool', command='cat /etc/hosts'),
    _acp('UnknownTool', title='执行命令', command='cat /etc/hosts'),
    _acp('Read', command='cat /etc/hosts'),
    _acp('Read', title='读取并写入'), _acp('Read', title='读取并写入', command='cat /etc/hosts'),
    _acp('read_overwrite'), _acp('overwrite_file'), _acp('read_overwrites'),
    _acp('Read', title='read and overwrite'),
    _acp('Bash', title='overwrite output', command='cat /etc/hosts'),
    _acp('read_unknown'), _acp('unknown_read_tool'), _acp('ReadFileExtra'),
    _acp('unknown_bash_tool', command='cat /etc/hosts'), _acp('thread'),
    _acp('读取并执行命令'), _acp('查看并发布'), _acp('读取文件Extra'),
    _acp('Write'), _acp('Edit'), _acp('read_and_write'), _acp(None, title='读取并写入'),
    _acp('Bash'), _acp('shell'), _acp('execute'), _acp('terminal'),
    _acp('Bash', command='python -c "print(1)"'),
    _acp('Read', command='rm -rf /tmp/example'),
])
def test_acp_rejects_unknown_write_or_unvalidated_exec(params):
    assert not is_acp_readonly_tool_call(params)


def test_acp_command_fields_and_naming_variants():
    assert is_acp_readonly_tool_call({
        'toolCall': {'toolName': 'Bash', 'rawInput': {'CommandLine': 'git status --short'}},
    })
    assert is_acp_readonly_tool_call({
        'tool_call': {'tool_name': 'shell', 'args': {'shell_command': 'cat /etc/hosts'}},
    })
    assert is_acp_readonly_tool_call({
        'toolCall': {'kind': 'execute', 'input': 'ls -la'},
    })
    assert is_acp_readonly_tool_call({
        'toolCall': {'name': 'shell_command', 'input': 'cat /etc/hosts'},
    })
    assert is_acp_readonly_tool_call({
        'toolCall': {'name': 'command_execution', 'input': 'git status --short'},
    })
    assert is_acp_readonly_tool_call({
        'toolCall': {'name': 'run_command', 'input': 'ls -la'},
    })
    assert not is_acp_readonly_tool_call({
        'toolCall': {'name': 'Read', 'rawInput': {'command': 'cat /etc/hosts | head -n 1'}},
    })


def test_acp_token_sets_cover_existing_contract():
    assert {'read', 'glob', 'grep', 'ls'} <= ACP_READONLY_TOOL_TOKENS
    assert {'write', 'edit', 'delete', 'mv', 'overwrite', 'overwrites'} <= ACP_WRITE_TOOL_TOKENS
    assert {'bash', 'shell', 'execute', 'terminal'} <= ACP_EXEC_TOOL_TOKENS


@pytest.mark.parametrize('command', [
    'ls', 'ls -la /tmp', 'cat /etc/hosts', "cat '/tmp/a b.txt'",
    'head -n 5 README.md', 'tail -f /var/log/app.log', 'wc -l README.md', 'pwd',
    'find . -name "*.py" -print', "find . -type f -printf '%p'",
    "find . -name '{delete,print}' -print", "find . -name 'file?.txt' -print",
    "find . -name 'file[12].txt' -print", "cat '~/notes'", 'cat "~/notes"',
    "cat 'a{b,c}.txt'",
    'grep -R "TODO" modules', 'rg --files', 'stat README.md', 'file README.md',
    'file --brief README.md', 'file -b README.md', 'file -m magic.mgc README.md',
    'file -- -C', 'du -sh .', 'df -h', 'tree -L 2', 'tree --noreport',
    'diff before.txt after.txt', 'diff --normal before after',
    'realpath README.md', 'readlink /bin/ls', 'basename /tmp/a', 'dirname /tmp/a',
    'which python', 'type cat', 'id', 'whoami', 'date -u', 'date --utc', 'uname -a',
    'sort names.txt', 'sort --random-source=keys names.txt',
    'sort --buffer-size=1M names.txt', 'uniq names.txt', 'uniq -- names.txt', 'uniq -- -output',
    'uniq -c names.txt', 'uniq -f 1 names.txt', 'uniq -w2 names.txt',
    'uniq --skip-fields 1 names.txt', 'uniq --all-repeated=prepend names.txt',
    'cut -d: -f1 /etc/passwd',
    'tr a-z A-Z /etc/hosts', 'nl -ba README.md', 'true',
    '/bin/cat /etc/hosts', '/usr/bin/git status',
])
def test_readonly_commands_are_allowed(command):
    assert is_readonly_shell_command(command)


@pytest.mark.parametrize('subcommand', sorted(GIT_READONLY_SUBCOMMANDS))
def test_git_readonly_subcommands(subcommand):
    assert is_readonly_shell_command(f'git {subcommand}')


@pytest.mark.parametrize('command', [
    'git status --short', 'git diff --stat', 'git log --oneline -n 5',
    'git show HEAD:README.md', 'git rev-parse --show-toplevel', 'git ls-files modules',
    'git grep TODO', 'git blame README.md', 'git describe --tags',
    'git log --format=%H', 'git log --pretty=oneline',
    'git show --no-show-signature HEAD', 'git diff --no-ext-diff --no-textconv',
])
def test_git_readonly_arguments(command):
    assert is_readonly_shell_command(command)


@pytest.mark.parametrize('subcommand', [
    'push', 'commit', 'add', 'checkout', 'switch', 'branch', 'fetch', 'pull',
    'rebase', 'reset', 'merge', 'clean', 'stash', 'tag', 'worktree', 'config',
    'init', 'clone', 'am', 'apply', 'cherry-pick', 'revert', 'rm', 'mv',
    'checkout-other', 'statusx', '',
])
def test_git_rejects_write_and_unknown_subcommands(subcommand):
    assert not is_readonly_shell_command(f'git {subcommand}')


@pytest.mark.parametrize('command', [
    'git', 'git -C . status', 'git --no-pager log', 'git -c core.pager=sh show HEAD',
    'git diff --output=/tmp/diff', 'git diff --output /tmp/diff',
    'git log --output=/tmp/log', 'git show -o/tmp/show HEAD',
    'git diff --ext-diff', 'git show --textconv HEAD',
    'git grep --open-files-in-pager TODO', 'git grep -O TODO',
    'git log --show-signature', 'git show --show-signature HEAD',
    'git log --verify-signatures', 'git log --format=%G?',
    'git log --pretty=format:%GS', 'git log --format %G?', 'git log --paginate',
    'git diff --submodule=log', 'git grep --recurse-submodules TODO',
    'git diff --ext-dif', 'git log --show-sig', 'git show --verify-sig HEAD',
    'git log --out=/tmp/log', 'git grep --open-files-in-pag TODO',
    'git diff --textcon HEAD', 'git log --pag', 'git diff --submod=log',
    'git grep --recurse-sub TODO',
])
def test_git_rejects_global_options_output_and_external_programs(command):
    assert not is_readonly_shell_command(command)


@pytest.mark.parametrize('action', sorted(FIND_WRITE_ACTIONS))
def test_find_rejects_write_actions(action):
    suffix = ' /tmp/output' if action in ('-fprint', '-fprintf', '-fls') else ' true ;'
    assert not is_readonly_shell_command(f'find . {action}{suffix}')


@pytest.mark.parametrize('command', [
    'find . -fprint=/tmp/output', 'find . -fprint0=/tmp/output',
    'find -- -delete', 'find . -name "*.py" -delete',
    'find . -type f -exec rm {} ;', 'find . -ok touch {} ;',
    'find . -execdir sh -c true ;', 'find . -okdir true ;',
    'find . -fls /tmp/output', 'find . -fprintf /tmp/output %p',
])
def test_find_rejects_hidden_and_attached_write_actions(command):
    assert not is_readonly_shell_command(command)


@pytest.mark.parametrize('command', [
    "sed -n '1,5p' README.md", "sed -n '1,10 p' README.md",
    "sed -n '5p' README.md", "sed -n '/root/p' /etc/hosts",  # privacy-audit: ignore
    "sed -n -e '1p' -e '5p' README.md", "sed -ne '1,3p' README.md",
    "sed -n -e'2p' README.md", "sed --quiet --expression='2p' README.md",
    "sed -nE '/root/p' /etc/hosts", "sed -n '=' README.md",  # privacy-audit: ignore
    "sed -n '1p' README.md other.md", "sed -n '1p' -- -leading-name",
])
def test_sed_readonly_print_forms(command):
    assert is_readonly_shell_command(command)


@pytest.mark.parametrize('command', [
    "sed '1,5p' README.md", "sed -n '' README.md", "sed -n -i '1p' README.md",
    "sed -ni '1p' README.md", "sed -n --in-place '1p' README.md",
    "sed -n --in-place=.bak '1p' README.md", "sed -n -i.bak '1p' README.md",
    "sed -n -e", "sed -n --expression", "sed -n --unknown '1p' README.md",
    "sed -n -s '1p' README.md", "sed -n '1p' README.md -i",
])
def test_sed_rejects_missing_print_mode_and_in_place_forms(command):
    assert not is_readonly_shell_command(command)


@pytest.mark.parametrize('script', [
    'w /tmp/output', '1w /tmp/output', 'e touch /tmp/output',
    '1e touch /tmp/output', 's/a/b/', '1d', 'r /tmp/input', 'P', '1q',
    '1p;2p', 'x', 'h', 'G', 'y/a/b/',
])
def test_sed_rejects_write_execute_and_non_print_scripts(script):
    assert not is_readonly_shell_command(f"sed -n -e '{script}' README.md")


@pytest.mark.parametrize('command', [
    "sed -n '1p' README.md > /tmp/output", "sed -n '1p' README.md | tee /tmp/output",
    "sed -n '1p' README.md && touch /tmp/output", "sed -n '1p' $(touch /tmp/output)",
])
def test_sed_rejects_redirection_pipeline_and_substitution(command):
    assert not is_readonly_shell_command(command, allow_readonly_pipe=True)


@pytest.mark.parametrize('command', [
    'ls; touch /tmp/x', 'ls && touch /tmp/x', 'ls || true', 'ls &',
    'ls > /tmp/x', 'ls >> /tmp/x', 'cat < /tmp/x', 'ls 2>&1',
    'cat $(touch /tmp/x)', 'cat `touch /tmp/x`', 'cat /tmp/x\nrm /tmp/x',
    'cat /tmp/x\rrm /tmp/x', 'cat /tmp/x\\;rm /tmp/x',
    "sed -n '$p' README.md", 'FOO=bar cat /tmp/x', './cat /tmp/x', '../bin/cat /tmp/x',
    '/tmp/cat /tmp/x', 'echo hello', 'python -c "print(1)"',
    'rm /tmp/x', 'touch /tmp/x', 'mkdir /tmp/x', 'tee /tmp/x',
    'cat "unterminated', "cat 'unterminated", '', '   ',
])
def test_shell_rejects_meta_characters_injection_and_unknown_commands(command):
    assert not is_readonly_shell_command(command, allow_readonly_pipe=True)


@pytest.mark.parametrize('command', [
    'cat README.md | head -n 1', 'git log --oneline | head -n 5',
    "sed -n '1,5p' README.md | grep TODO", "find . -name '*.py' | sort",
    'cat README.md | grep TODO | wc -l', 'ls | /bin/cat',
])
def test_readonly_pipeline_requires_explicit_opt_in(command):
    assert not is_readonly_shell_command(command)
    assert not is_readonly_shell_command(command, allow_readonly_pipe=False)
    assert is_readonly_shell_command(command, allow_readonly_pipe=True)


@pytest.mark.parametrize('command', [
    "cat 'a|b'", "sed -n '/root|daemon/p' /etc/hosts",
    "cat 'a|b' | head -n 1",
])
def test_pipeline_split_respects_quotes(command):
    assert not is_readonly_shell_command(command)
    assert is_readonly_shell_command(command, allow_readonly_pipe=True)


@pytest.mark.parametrize('command', [
    'find . -{delete,print}', 'sort --{output=evil,} names.txt',
    'find . -name *.py -print', 'find . -name *.py -delete',
    'cat *.txt', 'cat file?.txt', 'cat file[12].txt', 'cat a{b,c}.txt',
    'cat ~/notes', 'cat ~', 'find ~/workspace', 'sort --output=~/evil names.txt',
    "find . -name '*.py' -{delete,print}", 'git diff --{output=evil,}',
])
def test_shell_rejects_unquoted_expansion(command):
    assert not is_readonly_shell_command(command)
    assert not is_readonly_shell_command(command, allow_readonly_pipe=True)


@pytest.mark.parametrize('command', [
    'cat README.md |', '| cat README.md', 'cat README.md || head',
    'cat README.md | head |', 'cat README.md || true',
    'cat README.md | head &', 'cat README.md | tee /tmp/output',
    'cat README.md | python -c "import sys"',
])
def test_readonly_pipeline_rejects_empty_dangerous_and_write_segments(command):
    assert not is_readonly_shell_command(command, allow_readonly_pipe=True)


@pytest.mark.parametrize('command', [
    'sort -o /tmp/output names.txt', 'sort -o/tmp/output names.txt',
    'sort --output=/tmp/output names.txt', 'sort --output /tmp/output names.txt',
    'sort --compress-program=touch names.txt', 'tree -o /tmp/output',
    'diff --output=/tmp/output before after', 'diff -o/tmp/output before after',
    'uniq input.txt output.txt', 'uniq --skip-fields=1 input.txt output.txt',
    'uniq input.txt -- -output', 'uniq -- input.txt -output',
    'uniq input -- output', 'uniq --bogus input.txt', 'uniq -f',
    'uniq --skip-fields', 'file -C', 'file --compile', 'file -C -m magic.mgc',
    'file -bC -m magic.mgc', 'file -b -Cm magic.mgc',
    'file --compile -m magic.mgc', 'file --compile=magic.mgc',
    'file --comp -m magic.mgc', 'file --co -m magic.mgc',
    'sort --out=evil names.txt', 'sort --compress-prog=cat names.txt',
    'tree --out=evil', 'diff --out=evil before after',
    'rg --hostname-b=cat TODO', 'rg --pr=cat TODO',
    'date --se=2030-01-01',
    'rg --pre=cat TODO .', 'rg --hostname-bin=cat TODO .',
    'date -s 2030-01-01', 'date --set=2030-01-01',
])
def test_other_readonly_commands_reject_output_or_execution_options(command):
    assert not is_readonly_shell_command(command)


def test_policy_pipeline_mode_is_explicit_and_per_instance():
    strict = ReadOnlyPolicy(engine='strict', acp_readonly=True)
    compatible = ReadOnlyPolicy(engine='subagent', acp_readonly=True, allow_readonly_pipe=True)
    assert strict.allows_shell_command('cat README.md | head -n 1') is False
    assert compatible.allows_shell_command('cat README.md | head -n 1') is True
    assert compatible.allows_shell_command('cat README.md | tee /tmp/output') is False
    assert ReadOnlyPolicy(allow_readonly_pipe=True).allows_shell_command('ls') is False


@pytest.mark.parametrize('command', [None, 1, [], {}, b'ls'])
def test_shell_rejects_non_string_commands(command):
    assert not is_readonly_shell_command(command)


@pytest.mark.parametrize('flag', FORBIDDEN_READONLY_FLAGS)
def test_s9_rejects_every_documented_flag(flag):
    assert is_forbidden_readonly_token(flag)
    with pytest.raises(ValueError, match='只读模式禁止危险权限参数'):
        assert_no_forbidden_readonly_flags(['engine', '--permission-mode', 'plan', flag])


@pytest.mark.parametrize('flag', [
    '--dangerously-skip-permissions=true', '--dangerously-anything',
    '--auto=true', '--yolo=true', '--skip-permissions-unsafe=true',
    '--permission-mode=bypassPermissions', '--permission-mode=BypassPermissions',
    '--DANGEROUSLY-SKIP-PERMISSIONS', '-Y', '-yz',
])
def test_s9_rejects_prefixed_and_case_variants(flag):
    assert is_forbidden_readonly_token(flag)
    with pytest.raises(ValueError):
        assert_no_forbidden_readonly_flags([flag])


def test_s9_rejects_separated_permission_mode_value():
    with pytest.raises(ValueError, match='bypassPermissions'):
        assert_no_forbidden_readonly_flags(['engine', '--permission-mode', 'bypassPermissions'])


@pytest.mark.parametrize('argv', [
    [], ['engine'], ['engine', '--permission-mode', 'plan'],
    ['engine', '--permission-mode=dontAsk', '--allowedTools', 'Read'],
    ['engine', '-s', 'read-only', '-c', 'approval_policy="never"'],
    ['engine', '--only-tools', 'Read,Grep,Glob,LS'],
])
def test_s9_allows_legitimate_readonly_arguments(argv):
    assert assert_no_forbidden_readonly_flags(argv) is None


@pytest.mark.parametrize('argv', ['--yolo', b'--yolo', None, 1, {'--yolo'}])
def test_s9_rejects_invalid_argv_instead_of_silently_skipping(argv):
    with pytest.raises(ValueError):
        assert_no_forbidden_readonly_flags(argv)


def test_readonly_constant_inventory_matches_callers():
    assert {'ls', 'cat', 'find', 'git', 'sed', 'nl'} <= READONLY_COMMANDS
    assert {'status', 'diff', 'log', 'grep', 'blame', 'describe'} <= GIT_READONLY_SUBCOMMANDS
    assert {'-delete', '-exec', '-fprint', '-fprintf', '-fls'} <= FIND_WRITE_ACTIONS
    assert READONLY_TOOL_NAMES == ('Read', 'Grep', 'Glob', 'LS')
    assert 'Bash(git push:*)' not in READONLY_BASH_ALLOWLIST
