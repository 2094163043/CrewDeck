"""P6 只读/plan 模式专项测试：S9 参数红线、OpenClaw 拒绝、ACP 只读权限与写入检测。"""
import asyncio
import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from modules import cli_runners as cli
from modules import embedded_engines as engines
from modules import subagent_harness as harness
from modules import subagent_snapshot as ss
from modules import agy_acp_server as agy
from modules import kimi_acp_server as kimi
from modules.config import ENGINE_SPECS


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


def plan_command(engine, workspace, *, prompt='检查工作区', model='', effort='',
                 resume_session_id=None):
    cmd, payload = cli.build_cli_command(
        engine, prompt, str(workspace), model, effort, 'plan',
        resume_session_id=resume_session_id, env={'HOME': str(workspace)})
    return harness._apply_readonly_command_policy(engine, cmd), payload


@pytest.mark.parametrize('engine', ['workbuddy', 'workbuddy_intl', 'claude', 'glm'])
def test_workbuddy_family_plan_uses_dontask_and_tool_allowlists(tmp_path, engine):
    cmd, payload = plan_command(engine, tmp_path)
    assert_s9(cmd)
    assert '--permission-mode' in cmd
    assert cmd[cmd.index('--permission-mode') + 1] == 'dontAsk'
    assert 'plan' not in [cmd[cmd.index('--permission-mode') + 1]]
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


def test_codex_plan_read_only_sandbox_and_never_approval(tmp_path):
    cmd, payload = plan_command('codex', tmp_path)
    assert_s9(cmd)
    assert '-s' in cmd and cmd[cmd.index('-s') + 1] == 'read-only'
    assert 'approval_policy="never"' in cmd
    assert payload is not None
    resumed, _ = plan_command('codex', tmp_path, resume_session_id='sess-1')
    assert_s9(resumed)
    assert 'sandbox_mode="read-only"' in resumed
    assert 'approval_policy="never"' in resumed


def test_droid_plan_only_readonly_tools(tmp_path):
    cmd, _ = plan_command('droid', tmp_path)
    assert_s9(cmd)
    assert '--only-tools' in cmd
    assert cmd[cmd.index('--only-tools') + 1] == 'Read,Grep,Glob,LS'
    assert '--skip-permissions-unsafe' not in cmd
    assert '--auto' not in cmd


def test_pi_plan_keeps_readonly_tools_and_other_engines_s9(tmp_path):
    cmd, _ = engines.command('pi', '检查', str(tmp_path), '', '', 'plan', 'sid', {'HOME': str(tmp_path)})
    assert_s9(cmd)
    assert cmd[cmd.index('--tools') + 1] == 'read,grep,find,ls'
    assert '--no-mcp' in cmd
    for engine in ('agy', 'deepseek', 'muse'):
        plan, _ = plan_command(engine, tmp_path)
        assert_s9(plan)


def test_openclaw_plan_is_explicitly_rejected(tmp_path):
    with pytest.raises(ValueError, match='OpenClaw 无原生只读沙箱，plan/只读模式禁止运行'):
        engines.command('openclaw', '检查', str(tmp_path), '', '', 'plan', 'sid', {'HOME': str(tmp_path)})
    with pytest.raises(ValueError, match='OpenClaw 无原生只读沙箱'):
        harness._apply_readonly_command_policy('openclaw', ['openclaw'])
    result = asyncio.run(harness._run_harness_subagent_once(
        'openclaw', '检查', str(tmp_path), 'auto', read_only=True))
    assert result['ok'] is False
    assert 'OpenClaw 无原生只读沙箱，plan/只读模式禁止运行' in result['error']


def _options():
    return [
        dict(optionId='allow-once', kind='allow_once'),
        dict(optionId='allow-always', kind='allow_always'),
        dict(optionId='reject-once', kind='reject_once'),
        dict(optionId='reject-always', kind='reject_always'),
    ]


@pytest.mark.parametrize('module', [agy, kimi])
def test_acp_plan_permission_allows_only_readonly_tools_and_commands(module):
    select = module._select_permission_option
    readonly_requests = [
        dict(toolCall=dict(kind='read', title='读取文件'), options=_options()),
        dict(toolCall=dict(kind='grep', title='Grep'), options=_options()),
        dict(toolCall=dict(name='glob', title='Glob'), options=_options()),
        dict(toolCall=dict(kind='ls', title='List'), options=_options()),
        dict(toolCall=dict(kind='search', title='Search'), options=_options()),
        dict(toolCall=dict(kind='list', title='List files'), options=_options()),
        dict(toolCall=dict(kind='execute', title='Run command',
                           rawInput=dict(command='ls -la')), options=_options()),
        dict(toolCall=dict(kind='execute', title='Run command',
                           rawInput=dict(command='git status --short')), options=_options()),
        dict(toolCall=dict(kind='execute', title='Run command',
                           rawInput=dict(command='cat README.md')), options=_options()),
        dict(toolCall=dict(kind='execute', title='Run command',
                           rawInput=dict(command='grep -n foo a.py')), options=_options()),
    ]
    for params in readonly_requests:
        assert select(params, 'plan') == 'allow-once', params
    blocked_requests = [
        dict(toolCall=dict(kind='edit', title='Edit file'), options=_options()),
        dict(toolCall=dict(kind='write', title='Write file'), options=_options()),
        dict(toolCall=dict(kind='delete', title='Delete file'), options=_options()),
        dict(toolCall=dict(kind='execute', title='Run command',
                           rawInput=dict(command='touch x.txt')), options=_options()),
        dict(toolCall=dict(kind='execute', title='Run command',
                           rawInput=dict(command='rm -rf build')), options=_options()),
        dict(toolCall=dict(kind='execute', title='Run command',
                           rawInput=dict(command='ls; touch x')), options=_options()),
        dict(toolCall=dict(kind='execute', title='Run command',
                           rawInput=dict(command='echo x > file')), options=_options()),
        dict(toolCall=dict(kind='execute', title='Run command',
                           rawInput=dict(command='python -c "open(1)"')), options=_options()),
        dict(toolCall=dict(kind='unknown', title='Unknown'), options=_options()),
        dict(toolCall=dict(toolCallId='one'), options=_options()),
    ]
    for params in blocked_requests:
        assert select(params, 'plan') == 'reject-once', params
    # 非 plan 模式保持放行，plan_review 仍优先修改计划而非批准写操作。
    assert select(dict(toolCall=dict(kind='edit'), options=_options()), 'auto') == 'allow-once'
    review = dict(toolCall=dict(title='plan_review'), options=[
        dict(optionId='plan_approve', kind='allow_once'),
        dict(optionId='plan_revise', kind='reject_once')])
    assert select(review, 'plan', plan_review=True) == 'plan_revise'


def test_acp_server_permission_hooks_use_readonly_policy():
    async def scenario():
        runner = SimpleNamespace(options=SimpleNamespace(permission='plan'))
        readonly = dict(toolCall=dict(kind='read', title='读取文件'), options=_options())
        write = dict(toolCall=dict(kind='write', title='写入文件'), options=_options())
        assert await kimi._handle_permission(runner, readonly, {}) == {
            'outcome': {'outcome': 'selected', 'optionId': 'allow-once'}}
        assert await kimi._handle_permission(runner, write, {}) == {
            'outcome': {'outcome': 'selected', 'optionId': 'reject-once'}}
        agy_runner = object.__new__(agy._AgySessionRunner)
        agy_runner.options = SimpleNamespace(permission='plan')
        assert await agy_runner.handle_permission(readonly, {}) == {
            'outcome': {'outcome': 'selected', 'optionId': 'allow-once'}}
        assert await agy_runner.handle_permission(write, {}) == {
            'outcome': {'outcome': 'selected', 'optionId': 'reject-once'}}
    asyncio.run(scenario())


def test_snapshot_readonly_baseline_is_lightweight_and_detects_writes(tmp_path):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'keep.txt').write_text('v1', encoding='utf-8')
    (ws / 'old.txt').write_text('old', encoding='utf-8')
    base = ss.capture_run_baseline(str(ws), 'ro-1', read_only=True, snap_root=tmp_path / 'snaps')
    assert base['read_only'] is True and base['snap_dir'] == ''
    assert not (tmp_path / 'snaps').exists()
    assert base['files']['keep.txt'] == {
        'size': 2, 'mtime_ns': (ws / 'keep.txt').stat().st_mtime_ns}
    assert 'pre_snap_file' not in base['files']['keep.txt']
    assert 'sha256' not in base['files']['keep.txt']
    assert not any(ss.collect_run_changes(str(ws), base).values())

    (ws / 'keep.txt').write_text('v2-longer', encoding='utf-8')
    (ws / 'old.txt').unlink()
    (ws / 'new.txt').write_text('new', encoding='utf-8')
    (ws / 'noise.db-wal').write_text('runtime', encoding='utf-8')
    result = ss.collect_run_changes(str(ws), base)
    assert result['changed_files'] == ['keep.txt', 'new.txt', 'old.txt']
    types = {item['path']: item['change_type'] for item in result['file_changes']}
    assert types == {'keep.txt': 'modified', 'new.txt': 'added', 'old.txt': 'deleted'}
    assert 'noise.db-wal' not in result['changed_files']
    assert 'noise.db-wal' in result['runtime_noise_files']
    assert '只读' in result['summary']


def test_snapshot_readonly_git_head_and_concurrent_lock_filter(tmp_path):
    ws = tmp_path / 'ws'
    ws.mkdir()
    subprocess.run(['git', '-C', str(ws), 'init'], check=True, capture_output=True)
    (ws / 'a.txt').write_text('a', encoding='utf-8')
    subprocess.run(['git', '-C', str(ws), 'add', 'a.txt'], check=True, capture_output=True)
    subprocess.run(['git', '-C', str(ws), '-c', 'user.name=T', '-c', 'user.email=t@example.com',
                    'commit', '-m', 'init'], check=True, capture_output=True)
    base = ss.capture_run_baseline(str(ws), 'ro-git', read_only=True)
    assert base['is_git'] and base['head'] and 'git_status' in base
    lock_root = tmp_path / 'locks'
    with ss.acquire_workspace_write_lock(str(ws), 'peer', lock_root, allowed_paths=['peer']):
        (ws / 'peer').mkdir()
        (ws / 'peer/from-peer.txt').write_text('peer', encoding='utf-8')
        concurrent = ss.collect_concurrent_locked_paths(
            str(ws), lock_root, run_id='ro-git', since_ts=0.0)
        result = ss.collect_run_changes(
            str(ws), base, concurrent_allowed_paths=concurrent)
    assert result['changed_files'] == []
    assert result['concurrent_external_files'] == ['peer/from-peer.txt']
    (ws / 'peer/from-peer.txt').unlink()
    (ws / 'peer').rmdir()
    (ws / 'a.txt').write_text('changed', encoding='utf-8')
    changed = ss.collect_run_changes(str(ws), base)
    assert changed['changed_files'] == ['a.txt']


def test_harness_marks_readonly_write_as_failed_and_alerts(tmp_path, monkeypatch):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'readme.txt').write_text('hello', encoding='utf-8')
    monkeypatch.setattr(harness, 'DB_PATH', tmp_path / 'unused.db')
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(tmp_path)}, None))
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *_: 'oracle_sg')

    def fake_build(engine, prompt, workspace, model, effort, mode, **kwargs):
        script = (
            'from pathlib import Path; '
            'Path("illegal.txt").write_text("bad", encoding="utf-8"); '
            'print("done")'
        )
        return [sys.executable, '-c', script, '--session-id', 'sid'], None

    monkeypatch.setattr(cli, 'build_cli_command', fake_build)
    result = asyncio.run(harness.run_harness_subagent(
        'pi', '只读检查', str(ws), 'plan', subagent_depth=0, read_only=True))
    assert result['ok'] is False
    assert result['status'] == 'failed'
    assert result['read_only_violation'] is True
    assert 'illegal.txt' in result['read_only_violation_files']
    assert '只读越权写入告警' in result['error']
    assert 'illegal.txt' in result['formatted_report']
