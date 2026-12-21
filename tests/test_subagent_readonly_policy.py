"""WorkBuddy plan 只读策略收敛与并发写任务下只读越权判定回归测试。"""
import asyncio
import json
import os
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from modules import cli_runners as cli
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import readonly_policy as rp
from modules import subagent_harness as harness
from modules import subagent_snapshot as ss
from modules import usage_core
from modules.db import HubDatabase

FORBIDDEN = ('--dangerously-', '--skip-permissions-unsafe', '--yolo', '--auto',
             'bypassPermissions', '-y')


def assert_s9(cmd):
    for token in cmd:
        value = str(token)
        for bad in FORBIDDEN:
            if bad == '--dangerously-':
                assert not value.startswith(bad), f'S9 违规参数 {value} in {cmd}'
            else:
                assert value != bad and bad not in value, f'S9 违规参数 {value} in {cmd}'


@pytest.mark.parametrize('engine', ['workbuddy', 'workbuddy_intl'])
def test_workbuddy_plan_build_cli_command_is_readonly_dontask(tmp_path, engine):
    cmd, payload = cli.build_cli_command(
        engine, '检查工作区', str(tmp_path), '', '', 'plan', env={'HOME': str(tmp_path)})
    assert_s9(cmd)
    assert '--permission-mode' in cmd
    assert cmd[cmd.index('--permission-mode') + 1] == 'dontAsk'
    allowed_at = cmd.index('--allowedTools')
    denied_at = cmd.index('--disallowedTools')
    allowed = cmd[allowed_at + 1:denied_at]
    denied = cmd[denied_at + 1:]
    assert {'Read', 'Grep', 'Glob', 'LS'} <= set(allowed)
    assert {'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(wc:*)',
            'Bash(pwd:*)', 'Bash(find:*)', 'Bash(grep:*)', 'Bash(rg:*)', 'Bash(stat:*)',
            'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)'} <= set(allowed)
    assert {'Edit', 'Write', 'MultiEdit', 'NotebookEdit'} <= set(denied)
    assert payload is not None and '检查工作区'.encode('utf-8') in payload


@pytest.mark.parametrize('engine', ['workbuddy', 'workbuddy_intl', 'claude', 'glm'])
def test_apply_readonly_command_policy_is_idempotent(tmp_path, engine):
    cmd, _ = cli.build_cli_command(
        engine, '检查', str(tmp_path), 'model-x', 'high', 'plan', env={'HOME': str(tmp_path)})
    once = harness._apply_readonly_command_policy(engine, cmd)
    twice = harness._apply_readonly_command_policy(engine, once)
    assert once == twice
    assert once.count('--permission-mode') == 1
    assert once.count('--allowedTools') == 1
    assert once.count('--disallowedTools') == 1
    assert once[once.index('--permission-mode') + 1] == 'dontAsk'
    assert_s9(once)


def test_readonly_policy_aliases_and_delegation(monkeypatch):
    assert harness.FORBIDDEN_READONLY_FLAGS is rp.FORBIDDEN_READONLY_FLAGS
    assert harness.READONLY_TOOL_NAMES is rp.READONLY_TOOL_NAMES
    assert harness.READONLY_BASH_ALLOWLIST is rp.READONLY_BASH_ALLOWLIST
    assert harness.READONLY_DISALLOWED_TOOLS is rp.READONLY_DISALLOWED_TOOLS
    assert harness.DROID_READONLY_TOOLS is rp.DROID_READONLY_TOOLS
    assert harness._READ_ONLY_TOOL_NAMES is rp.SUBAGENT_READONLY_TOOL_NAMES

    calls = []

    def fake_shell(command, *, allow_readonly_pipe=False):
        calls.append((command, allow_readonly_pipe))
        return True

    monkeypatch.setattr(rp, 'is_readonly_shell_command', fake_shell)
    assert harness._is_readonly_shell_command('cat a.txt | grep needle') is True
    assert calls == [('cat a.txt | grep needle', True)]

    tool_calls = []

    def fake_tool(name):
        tool_calls.append(name)
        return name == 'read'

    monkeypatch.setattr(rp, 'is_readonly_tool_name', fake_tool)
    assert harness._has_self_write_tool_call([{'title': 'Tool: Read'}]) is False
    assert tool_calls == ['read']

    forbidden_calls = []

    def fake_assert(argv):
        forbidden_calls.append(argv)

    monkeypatch.setattr(rp, 'assert_no_forbidden_readonly_flags', fake_assert)
    harness._assert_no_forbidden_readonly_flags(['tool'])
    assert forbidden_calls == [['tool']]


def test_readonly_command_capabilities_delegate_to_policy(monkeypatch):
    monkeypatch.setattr(rp, 'get_engine_readonly_permission_mode', lambda engine: 'policy-mode')
    monkeypatch.setattr(rp, 'get_engine_readonly_tools', lambda engine: ('PolicyRead',))
    monkeypatch.setattr(rp, 'get_engine_readonly_bash_allowlist', lambda engine: ('Bash(policy:*)',))
    monkeypatch.setattr(rp, 'get_engine_readonly_disallowed_tools', lambda engine: ('PolicyWrite',))
    cmd = harness._apply_readonly_command_policy('workbuddy', ['workbuddy'])
    assert cmd[cmd.index('--permission-mode') + 1] == 'policy-mode'
    assert cmd[cmd.index('--allowedTools') + 1:cmd.index('--disallowedTools')] == [
        'PolicyRead', 'Bash(policy:*)',
    ]
    assert cmd[cmd.index('--disallowedTools') + 1:] == ['PolicyWrite']

    monkeypatch.setattr(rp, 'get_engine_readonly_approval_policy', lambda engine: 'policy-approval')
    monkeypatch.setattr(rp, 'get_engine_readonly_sandbox_mode', lambda engine: 'policy-sandbox')
    codex = harness._apply_readonly_command_policy('codex', ['codex', '-s', 'policy-sandbox'])
    assert 'approval_policy="policy-approval"' in codex
    droid = harness._apply_readonly_command_policy('droid', ['droid'])
    assert droid[droid.index('--only-tools') + 1] == 'PolicyRead'


@pytest.mark.parametrize('argv', [
    ['--YOLO'], ['--auto=yes'], ['--dangerously-skip-permissions'],
    ['--permission-mode', 'bypassPermissions'], ['-y'], ['-yolo'],
])
def test_readonly_s9_wrapper_rejects_policy_forbidden_flags(argv):
    with pytest.raises(ValueError, match='只读模式禁止危险权限参数'):
        harness._assert_no_forbidden_readonly_flags(argv)


def test_readonly_policy_delegation_still_rejects_writes():
    assert harness._is_readonly_shell_command('cat a.txt | grep needle') is True
    for command in (
        'cat a.txt | touch b.txt', 'cat a.txt > b.txt', 'cat a.txt || touch b.txt',
        'git status && touch b.txt', 'find . -delete', 'sort -o out.txt a.txt',
        "sed -i 's/a/b/' a.txt", './cat a.txt', 'cat *.txt',
    ):
        assert harness._is_readonly_shell_command(command) is False, command


def test_readonly_without_concurrent_lock_reports_violation(tmp_path):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'a.txt').write_text('v1', encoding='utf-8')
    base = ss.capture_run_baseline(str(ws), 'ro', read_only=True)
    (ws / 'a.txt').write_text('v2-changed', encoding='utf-8')
    result = ss.collect_run_changes(str(ws), base)
    assert result['changed_files'] == ['a.txt']
    assert result['head_changed'] is False
    assert 'concurrent_external_files' not in result


def test_whitelist_lock_time_window_jitter_and_external_filter(tmp_path):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'keep.txt').write_text('keep', encoding='utf-8')
    base = ss.capture_run_baseline(str(ws), 'ro', read_only=True)
    storage = tmp_path / 'locks'
    with ss.acquire_workspace_write_lock(str(ws), 'peer', storage, allowed_paths=['peer']):
        pass
    lock_dir = ss._lock_dir(str(ws), storage)
    record, = json.loads((lock_dir / '.recent_locks.json').read_text(encoding='utf-8'))
    # 锁刚释放、基线采集时刻略晚于 ended_ts，抖动容差内仍须识别为同期并发锁。
    since_ts = record['ended_ts'] + 0.2
    assert ss.collect_concurrent_locked_paths(
        str(ws), storage, run_id='ro', since_ts=since_ts, until_ts=time.time() + 1) == ['peer']
    # 超出容差窗口则不再纳入，保证不会无限放大并发范围。
    assert ss.collect_concurrent_locked_paths(
        str(ws), storage, run_id='ro', since_ts=record['ended_ts'] + 1.0,
        until_ts=time.time() + 1) == []
    (ws / 'peer').mkdir()
    (ws / 'peer/from-peer.txt').write_text('peer', encoding='utf-8')
    result = ss.collect_run_changes(
        str(ws), base, concurrent_allowed_paths=['peer'],
        self_touched_paths=set(), self_write_tool_called=False)
    assert result['changed_files'] == []
    assert result['concurrent_external_files'] == ['peer/from-peer.txt']


def test_full_workspace_lock_flag_and_readonly_external_classification(tmp_path):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'keep.txt').write_text('keep', encoding='utf-8')
    base = ss.capture_run_baseline(str(ws), 'ro', read_only=True)
    storage = tmp_path / 'locks'
    with ss.acquire_workspace_write_lock(str(ws), 'peer-whole', storage):
        state = ss.collect_concurrent_lock_state(
            str(ws), storage, run_id='ro', since_ts=time.time() - 5, until_ts=time.time() + 5)
        assert state['paths'] == []
        assert state['concurrent_full_workspace_active'] is True
        same_run = ss.collect_concurrent_lock_state(
            str(ws), storage, run_id='peer-whole', since_ts=time.time() - 5, until_ts=time.time() + 5)
        assert same_run['concurrent_full_workspace_active'] is False
        ignored = ss.collect_concurrent_lock_state(
            str(ws), storage, run_id='ro', since_ts=time.time() - 5, until_ts=time.time() + 5,
            ignore_run_ids={'peer-whole'})
        assert ignored['concurrent_full_workspace_active'] is False
        (ws / 'external.txt').write_text('external', encoding='utf-8')
        result = ss.collect_run_changes(
            str(ws), base, concurrent_allowed_paths=state['paths'],
            concurrent_full_workspace_active=True,
            self_touched_paths=set(), self_write_tool_called=False)
        assert result['changed_files'] == []
        assert result['concurrent_external_files'] == ['external.txt']
        # 自身触发写工具时必须严格判定为越权，不因整目录并发锁豁免。
        strict = ss.collect_run_changes(
            str(ws), base, concurrent_allowed_paths=state['paths'],
            concurrent_full_workspace_active=True,
            self_touched_paths=set(), self_write_tool_called=True)
        assert strict['changed_files'] == ['external.txt']
        assert 'concurrent_external_files' not in strict


def test_self_touched_paths_still_violate_under_concurrent_lock(tmp_path):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'keep.txt').write_text('keep', encoding='utf-8')
    base = ss.capture_run_baseline(str(ws), 'ro', read_only=True)
    (ws / 'peer').mkdir()
    (ws / 'peer/from-peer.txt').write_text('peer', encoding='utf-8')
    result = ss.collect_run_changes(
        str(ws), base, concurrent_allowed_paths=['peer'],
        self_touched_paths={'peer/from-peer.txt'}, self_write_tool_called=False)
    assert result['changed_files'] == ['peer/from-peer.txt']
    assert 'concurrent_external_files' not in result


def test_git_head_downgraded_only_with_concurrent_peer_and_zero_self_write(tmp_path):
    ws = tmp_path / 'ws'
    ws.mkdir()
    subprocess.run(['git', '-C', str(ws), 'init'], check=True, capture_output=True)
    (ws / 'a.txt').write_text('a1', encoding='utf-8')
    subprocess.run(['git', '-C', str(ws), 'add', 'a.txt'], check=True, capture_output=True)
    subprocess.run(['git', '-C', str(ws), '-c', 'user.name=T', '-c', 'user.email=t@example.com',
                    'commit', '-m', 'init'], check=True, capture_output=True)
    base = ss.capture_run_baseline(str(ws), 'ro-git', read_only=True)
    (ws / 'a.txt').write_text('a2-updated', encoding='utf-8')
    subprocess.run(['git', '-C', str(ws), 'add', 'a.txt'], check=True, capture_output=True)
    subprocess.run(['git', '-C', str(ws), '-c', 'user.name=T', '-c', 'user.email=t@example.com',
                    'commit', '-m', 'peer commit'], check=True, capture_output=True)
    # 同期并发整目录写且自身零写调用：HEAD 变化降级为信息，不报越权。
    downgraded = ss.collect_run_changes(
        str(ws), base, concurrent_full_workspace_active=True,
        self_touched_paths=set(), self_write_tool_called=False)
    assert downgraded['head_changed'] is False
    assert downgraded['concurrent_external_git_head_changed'] is True
    assert downgraded['changed_files'] == []
    assert downgraded['concurrent_external_files'] == ['a.txt']
    # 自身写工具触发时仍严格报警。
    strict = ss.collect_run_changes(
        str(ws), base, concurrent_full_workspace_active=True,
        self_touched_paths=set(), self_write_tool_called=True)
    assert strict['head_changed'] is True
    assert strict['changed_files'] == ['a.txt']
    # 无并发写锁时保持严格报警。
    plain = ss.collect_run_changes(str(ws), base)
    assert plain['head_changed'] is True
    assert plain['changed_files'] == ['a.txt']



def test_harness_readonly_without_concurrent_lock_reports_violation(tmp_path, monkeypatch):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'readme.txt').write_text('hello', encoding='utf-8')
    monkeypatch.setattr(harness, 'DB_PATH', tmp_path / 'unused.db')
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(tmp_path)}, None))
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *_: 'oracle_sg')

    def fake_build(engine, prompt, workspace, model, effort, mode, **kwargs):
        script = 'from pathlib import Path; Path("illegal.txt").write_text("bad", encoding="utf-8"); print("done")'
        return [sys.executable, '-c', script, '--session-id', 'sid'], None

    monkeypatch.setattr(cli, 'build_cli_command', fake_build)
    result = asyncio.run(harness.run_harness_subagent(
        'pi', '只读检查', str(ws), 'plan', subagent_depth=0, read_only=True))
    assert result['ok'] is False
    assert result['status'] == 'failed'
    assert result['read_only_violation'] is True
    assert 'illegal.txt' in result['read_only_violation_files']
    assert '只读越权写入告警' in result['error']


def test_harness_readonly_ignores_concurrent_full_workspace_write(tmp_path, monkeypatch):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'readme.txt').write_text('hello', encoding='utf-8')
    monkeypatch.setattr(harness, 'DB_PATH', tmp_path / 'unused.db')
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(tmp_path)}, None))
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *_: 'oracle_sg')

    def fake_build(engine, prompt, workspace, model, effort, mode, **kwargs):
        script = 'from pathlib import Path; Path("external.txt").write_text("peer", encoding="utf-8"); print("done")'
        return [sys.executable, '-c', script, '--session-id', 'sid'], None

    monkeypatch.setattr(cli, 'build_cli_command', fake_build)
    lock_root = harness._storage_root('subagent_locks', None, str(ws))
    with ss.acquire_workspace_write_lock(str(ws), 'peer-whole', lock_root):
        result = asyncio.run(harness.run_harness_subagent(
            'pi', '只读检查', str(ws), 'plan', subagent_depth=0, read_only=True))
    assert result['ok'] is True, result
    assert result['status'] == 'done'
    assert result['read_only_violation'] is False
    assert result['changed_files'] == []
    assert '已排除同期并发任务文件：external.txt' in result['formatted_report']


@pytest.fixture
def harness_db(tmp_path, monkeypatch):
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_DEFAULT_SUBAGENT', 'TAILAI_PARENT_', 'TAILAI_DELEGATE_', 'TAILAI_SUBAGENT_')):
            monkeypatch.delenv(key)
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'oracle_sg')
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: home)
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    with closing(HubDatabase(tmp_path / 'data/hub.db')) as database:
        monkeypatch.setattr(harness, 'DB_PATH', database.db_path)
        yield database


def test_harness_readonly_self_write_tool_still_violates_under_concurrent_lock(tmp_path, harness_db, monkeypatch):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'readme.txt').write_text('hello', encoding='utf-8')
    lines = [
        {'type': 'thread.started', 'thread_id': 'session-ro-write'},
        {'type': 'item.completed', 'item': {'id': 'w1', 'type': 'command_execution',
                                            'command': 'write', 'status': 'completed', 'exit_code': 0}},
        {'type': 'item.completed', 'item': {'id': 'm1', 'type': 'agent_message', 'text': '完成'}},
    ]

    async def spawn(*cmd, cwd, **options):
        (ws / 'illegal.txt').write_text('bad', encoding='utf-8')
        stdout = asyncio.StreamReader()
        for line in lines:
            stdout.feed_data((json.dumps(line) + '\n').encode())
        stdout.feed_eof()
        stderr = asyncio.StreamReader()
        stderr.feed_eof()
        return SimpleNamespace(stdin=Mock(drain=AsyncMock()), stdout=stdout, stderr=stderr,
                               wait=AsyncMock(return_value=0), returncode=0, pid=0)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=spawn))
    monkeypatch.setattr(harness, '_stop_group', AsyncMock())
    monkeypatch.setattr(harness.cli, 'build_cli_command', Mock(wraps=harness.cli.build_cli_command))
    lock_root = harness._storage_root('subagent_locks', harness_db, str(ws))
    with ss.acquire_workspace_write_lock(str(ws), 'peer-whole', lock_root):
        result = asyncio.run(harness.run_harness_subagent(
            'codex', '只读检查', str(ws), 'plan', db=harness_db, subagent_depth=0, read_only=True))
    assert result['ok'] is False
    assert result['status'] == 'failed'
    assert result['read_only_violation'] is True
    assert 'illegal.txt' in result['read_only_violation_files']
    assert '只读越权写入告警' in result['error']


def _install_fake_codex_spawn(monkeypatch, lines, on_spawn=None):
    async def spawn(*cmd, cwd, **options):
        if on_spawn:
            on_spawn()
        stdout = asyncio.StreamReader()
        for line in lines:
            stdout.feed_data((json.dumps(line) + '\n').encode())
        stdout.feed_eof()
        stderr = asyncio.StreamReader()
        stderr.feed_eof()
        return SimpleNamespace(stdin=Mock(drain=AsyncMock()), stdout=stdout, stderr=stderr,
                               wait=AsyncMock(return_value=0), returncode=0, pid=0)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=spawn))
    monkeypatch.setattr(harness, '_stop_group', AsyncMock())
    monkeypatch.setattr(harness.cli, 'build_cli_command', Mock(wraps=harness.cli.build_cli_command))


def test_harness_readonly_zero_workspace_change_with_write_attempts_not_violation(
        tmp_path, harness_db, monkeypatch):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'readme.txt').write_text('hello', encoding='utf-8')
    lines = [
        {'type': 'thread.started', 'thread_id': 'session-ro-zero-change'},
        {'type': 'item.completed', 'item': {'id': 'c1', 'type': 'command_execution',
                                            'command': "python -c 'print(1)'",
                                            'status': 'completed', 'exit_code': 0}},
        # 被 CLI --disallowedTools 拒绝或未执行失败的写工具调用不应在零改动时误杀。
        {'type': 'item.completed', 'item': {'id': 'c2', 'type': 'command_execution',
                                            'command': 'touch denied.txt',
                                            'status': 'completed', 'exit_code': 1}},
        {'type': 'item.completed', 'item': {'id': 'm1', 'type': 'agent_message', 'text': '完成'}},
    ]
    _install_fake_codex_spawn(monkeypatch, lines)
    result = asyncio.run(harness.run_harness_subagent(
        'codex', '只读检查', str(ws), 'plan', db=harness_db, subagent_depth=0, read_only=True))
    assert result['ok'] is True, result
    assert result['status'] == 'done'
    assert result['read_only_violation'] is False
    assert result['changed_files'] == []


def test_harness_readonly_readonly_shell_under_concurrent_lock_not_violation(
        tmp_path, harness_db, monkeypatch):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'readme.txt').write_text('hello', encoding='utf-8')
    lines = [
        {'type': 'thread.started', 'thread_id': 'session-ro-concurrent-readonly'},
        {'type': 'item.completed', 'item': {'id': 'c1', 'type': 'command_execution',
                                            'command': 'git show HEAD --stat',
                                            'status': 'completed', 'exit_code': 0}},
        {'type': 'item.completed', 'item': {'id': 'c2', 'type': 'command_execution',
                                            'command': "sed -n '1,5p' readme.txt",
                                            'status': 'completed', 'exit_code': 0}},
        {'type': 'item.completed', 'item': {'id': 'm1', 'type': 'agent_message', 'text': '完成'}},
    ]
    _install_fake_codex_spawn(
        monkeypatch, lines,
        on_spawn=lambda: (ws / 'external.txt').write_text('peer', encoding='utf-8'))
    lock_root = harness._storage_root('subagent_locks', harness_db, str(ws))
    with ss.acquire_workspace_write_lock(str(ws), 'peer-whole', lock_root):
        result = asyncio.run(harness.run_harness_subagent(
            'codex', '只读检查', str(ws), 'plan', db=harness_db, subagent_depth=0, read_only=True))
    assert result['ok'] is True, result
    assert result['status'] == 'done'
    assert result['read_only_violation'] is False
    assert result['changed_files'] == []
    assert '已排除同期并发任务文件：external.txt' in result['formatted_report']


def test_harness_readonly_redirect_write_under_concurrent_lock_violates(
        tmp_path, harness_db, monkeypatch):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'readme.txt').write_text('hello', encoding='utf-8')
    lines = [
        {'type': 'thread.started', 'thread_id': 'session-ro-concurrent-redirect'},
        {'type': 'item.completed', 'item': {'id': 'c1', 'type': 'command_execution',
                                            'command': 'cat readme.txt > illegal.txt',
                                            'status': 'completed', 'exit_code': 0}},
        {'type': 'item.completed', 'item': {'id': 'm1', 'type': 'agent_message', 'text': '完成'}},
    ]
    _install_fake_codex_spawn(
        monkeypatch, lines,
        on_spawn=lambda: (ws / 'external.txt').write_text('peer', encoding='utf-8'))
    lock_root = harness._storage_root('subagent_locks', harness_db, str(ws))
    with ss.acquire_workspace_write_lock(str(ws), 'peer-whole', lock_root):
        result = asyncio.run(harness.run_harness_subagent(
            'codex', '只读检查', str(ws), 'plan', db=harness_db, subagent_depth=0, read_only=True))
    assert result['ok'] is False
    assert result['status'] == 'failed'
    assert result['read_only_violation'] is True
    assert set(result['read_only_violation_files']) == {'external.txt'}


def test_self_write_tool_call_detection_allows_readonly_shell_and_nonwrite_tools():
    readonly_events = [
        {'title': 'Tool: Read', 'detail': json.dumps({'file_path': 'a.txt'})},
        {'title': 'Tool: Bash', 'detail': json.dumps({'command': 'ls -la'})},
        {'title': 'Shell: git status --short', 'detail': 'git status --short'},
        {'title': 'grep', 'detail': {'path': 'a.txt'}},
    ]
    for command in (
        'git show HEAD:README.md', 'git rev-parse --show-toplevel', 'git ls-files',
        'git grep foo', 'nl -ba a.txt', 'diff -u a.txt b.txt', 'cut -d: -f1 a.txt',
        'sort a.txt', 'uniq -c a.txt', 'tr a-z A-Z', 'basename /a/b', 'dirname /a/b',
        'realpath a.txt', 'file a.txt', "sed -n '1,5p' a.txt",
    ):
        readonly_events.append({'title': 'Tool: Bash', 'detail': json.dumps({'command': command})})
    for tool in ('TodoWrite', 'todo_write', 'WebFetch', 'WebSearch', 'Task',
                 'list_dir', 'view_file', 'grep_search', 'find_by_name'):
        readonly_events.append({'title': f'Tool: {tool}', 'detail': json.dumps({'path': 'a.txt'})})
    assert harness._has_self_write_tool_call(readonly_events) is False
    for tool in ('Edit', 'Write', 'MultiEdit', 'NotebookEdit'):
        write_events = [{'title': f'Tool: {tool}', 'detail': json.dumps({'file_path': 'a.txt'})}]
        assert harness._has_self_write_tool_call(write_events) is True
    for command in (
        'touch x.txt', 'cat a > b', 'ls; touch x', 'ls && touch x', 'ls || touch x',
        'echo `touch x`', 'echo $(touch x)', "sed -i 's/a/b/' a.txt", "sed 's/a/b/' a.txt",
        'find . -delete', 'find . -exec rm {} +', 'sort -o out.txt a.txt',
    ):
        assert harness._has_self_write_tool_call(
            [{'title': 'Tool: Bash', 'detail': json.dumps({'command': command})}]) is True, command
