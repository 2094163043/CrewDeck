"""阶段二核心安全层单测：Fail-Closed 命令分析器 + ActionGate 托管 Auto。"""
import asyncio
import threading
import time

import pytest

from modules.action_gate import (
    ActionGateManager,
    MASKED_VALUE,
    VALID_ACTION_TYPES,
    evaluate_managed_auto,
    sanitize_action_payload,
)
from modules.command_safety import CommandSafetyResult, analyze_command


# ---------------------------------------------------------------------------
# 测试用审批 DB 桩（与既有 action_gate 契约一致）
# ---------------------------------------------------------------------------
class FakeApprovalDB:
    def __init__(self):
        self.records = {}
        self.code_index = {}
        self._seq = 0
        self.now = time.time()
        self.expire_calls = 0

    def create_action_approval(self, action_type, *, title, summary='',
                               payload=None, risk_level='medium',
                               source_kind='chat', thread_id='',
                               space_id='', expires_at=0.0):
        self._seq += 1
        rec_id = f'ap-{self._seq}'
        code = f'A{100 + self._seq}'
        rec = {
            'id': rec_id, 'code': code, 'action_type': action_type,
            'title': title, 'summary': summary, 'payload': payload,
            'risk_level': risk_level, 'source_kind': source_kind,
            'thread_id': thread_id, 'space_id': space_id,
            'status': 'pending', 'channel': '', 'note': '',
            'result_summary': '', 'expires_at': expires_at,
            'created_at': self.now,
        }
        self.records[rec_id] = rec
        self.code_index[code] = rec_id
        return dict(rec)

    def _resolve(self, id_or_code):
        rec_id = self.code_index.get(id_or_code, id_or_code)
        return self.records.get(rec_id)

    def decide_action_approval(self, id_or_code, *, status, channel='', note=''):
        rec = self._resolve(id_or_code)
        if rec is None:
            return None
        if rec['status'] != 'pending':
            return {'changed': False, 'approval': dict(rec)}
        rec['status'] = status
        rec['channel'] = channel
        rec['note'] = note
        rec['decided_at'] = self.now
        return {'changed': True, 'approval': dict(rec)}

    def mark_action_approval_executed(self, approval_id, *, status,
                                      result_summary=''):
        rec = self.records[approval_id]
        rec['status'] = status
        rec['result_summary'] = result_summary
        return dict(rec)

    def expire_stale_action_approvals(self, now_ts=None):
        self.expire_calls += 1
        now = self.now if now_ts is None else now_ts
        count = 0
        for rec in self.records.values():
            if rec['status'] == 'pending' and rec['expires_at'] < now:
                rec['status'] = 'expired'
                count += 1
        return count


# ---------------------------------------------------------------------------
# command_safety：安全 / 风险 / destructive / Fail-Closed
# ---------------------------------------------------------------------------
class TestCommandSafetySafe:
    @pytest.mark.parametrize('command', [
        'ls -la', 'cat README.md', 'head -n 10 a.txt', 'tail -n 5 a.log',
        'wc -l file.py', 'pwd', 'which python', 'grep -n "foo" a.py',
        'rg --files', 'find . -name "*.py"', 'git status', 'git diff HEAD',
        'git log --oneline -5', 'git branch', 'git show HEAD',
        'git rev-parse HEAD', 'pytest -q', 'python -m pytest -q',
        'python3 -m compileall -q modules', 'npm test', 'npm run test',
        'npm run build', 'node --check app.js', 'cargo check',
        'cargo clippy', 'cargo test', 'echo hello',
    ])
    def test_safe_commands(self, command):
        res = analyze_command(command)
        assert res.level == 'safe', (command, res)
        assert res.risk_level == 'low'
        assert res.parse_uncertain is False
        assert res.allow_session_grant is True
        assert res.rule_key

    def test_compound_safe_segments_split(self):
        res = analyze_command('git status && pytest -q || ls')
        assert res.level == 'safe'
        assert len(res.segments) == 3
        assert [s['level'] for s in res.segments] == ['safe', 'safe', 'safe']
        assert res.allow_session_grant is True

    def test_pipe_safe_segments(self):
        res = analyze_command('git log | head -n 20 | wc -l')
        assert res.level == 'safe'
        assert len(res.segments) == 3

    def test_to_dict_serializable(self):
        data = analyze_command('ls').to_dict()
        for key in ('level', 'risk_level', 'allow_session_grant',
                    'parse_uncertain', 'reason', 'segments', 'rule_key'):
            assert key in data
        assert isinstance(data['segments'], list)


class TestCommandSafetyRisky:
    @pytest.mark.parametrize('command', [
        'curl https://example.com', 'npm install pinia',
        'git commit -m "msg"', 'pip install requests', 'touch a.txt',
        'mkdir -p build', 'git add file.py',
    ])
    def test_risky_commands_grantable(self, command):
        res = analyze_command(command)
        assert res.level == 'risky', (command, res)
        assert res.risk_level in ('medium', 'high')
        assert res.parse_uncertain is False
        assert res.allow_session_grant is True
        assert res.rule_key


class TestCommandSafetyDestructive:
    @pytest.mark.parametrize('command', [
        'rm -rf /tmp/x', 'rm file.txt', 'unlink a.txt', 'shred -u a.txt',
        'rmdir emptydir', 'chmod 777 a.sh', 'chown root:root a.txt',
        'chgrp staff a.txt', 'git reset --hard HEAD~1',
        'git push --force origin main', 'git push -f origin main',
        'git clean -fd', 'gh pr merge 12 --squash',
        'systemctl restart nginx', 'service nginx stop', 'iptables -F',
        'ip6tables -F', 'nft flush ruleset', 'ufw disable',
        'mkfs.ext4 /dev/sdb1', 'dd if=/dev/zero of=/tmp/x',
        'kill -9 1234', 'reboot', 'shutdown -h now',
        'psql -c "DROP TABLE users;"', 'mysql -e "ALTER TABLE t ADD c int"',
        'sqlite3 db.sqlite "TRUNCATE TABLE logs"',
    ])
    def test_destructive_commands(self, command):
        res = analyze_command(command)
        assert res.level == 'destructive', (command, res)
        assert res.risk_level == 'critical'
        assert res.allow_session_grant is False
        assert res.parse_uncertain is False

    def test_mv_outside_workspace_destructive(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        res = analyze_command('mv a.txt /etc/passwd', workspace_root=str(ws))
        assert res.level == 'destructive'
        assert res.risk_level == 'critical'
        assert res.allow_session_grant is False

    def test_mv_inside_workspace_risky(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        res = analyze_command('mv a.txt b.txt', workspace_root=str(ws))
        assert res.level == 'risky'
        assert res.allow_session_grant is True

    def test_compound_destructive_dominates_and_no_grant(self):
        res = analyze_command('echo hello && rm -rf /tmp/x')
        assert res.level == 'destructive'
        assert res.risk_level == 'critical'
        assert res.allow_session_grant is False
        assert len(res.segments) == 2

    def test_find_dangerous_flags_not_safe(self):
        for cmd in ('find . -delete', 'find . -exec rm {} \\;'):
            res = analyze_command(cmd)
            assert res.level != 'safe'
            assert res.allow_session_grant is False


class TestCommandSafetyFailClosed:
    @pytest.mark.parametrize('command', [
        'echo $(rm -rf /)', 'echo `id`', 'echo ${HOME}', 'echo $HOME',
        'echo "$HOME"', 'cat <(ls)', 'echo hi > /tmp/x',
        'echo hi >> /tmp/x', 'cmd 2>&1', 'ls &> out.log',
        'r\\m -rf /tmp/x', "'r'm -rf /tmp/x", '"rm" -rf /tmp/x',
        'eval "rm -rf /"', 'bash -c "rm -rf /"', 'sh -c "id"',
        'zsh -c "id"', 'dash -c "id"', 'source ./x.sh', '. ./x.sh',
        'exec ls', "python -c 'print(1)'", 'python3 -c "import os"',
        'echo "unclosed', "echo 'unclosed", 'ls \\', 'ls\nrm -rf /',
        'ls &', 'ls &&', 'echo hi ||', 'echo (ls)',
    ])
    def test_uncertain_or_obfuscated_is_unsafe(self, command):
        res = analyze_command(command)
        assert res.level == 'unsafe', (command, res)
        assert res.allow_session_grant is False
        assert res.parse_uncertain is True
        assert res.risk_level in ('high', 'critical')

    def test_single_quoted_literal_dollar_allowed_as_arg(self):
        res = analyze_command("grep '$HOME' file.txt")
        assert res.level == 'safe'
        assert res.parse_uncertain is False

    def test_aggregate_unsafe_with_safe_disables_grant(self):
        res = analyze_command('ls; echo $(id)')
        assert res.level == 'unsafe'
        assert res.allow_session_grant is False
        assert res.parse_uncertain is True
        # 词法阶段即 Fail-Closed，不保证保留部分已解析段。
        assert res.segments == []

    def test_aggregate_deterministic_segments_collects_both(self):
        res = analyze_command('ls; curl https://example.com')
        assert res.level == 'risky'
        assert res.allow_session_grant is True
        assert len(res.segments) == 2
        assert [s['level'] for s in res.segments] == ['safe', 'risky']

    def test_non_string_and_empty_input_fail_closed(self):
        for value in ('', '   ', None, 123):
            res = analyze_command(value)
            assert res.level == 'unsafe'
            assert isinstance(res, CommandSafetyResult)
            assert res.allow_session_grant is False
            assert res.parse_uncertain is True


# ---------------------------------------------------------------------------
# evaluate_managed_auto 托管 Auto 策略
# ---------------------------------------------------------------------------
class TestEvaluateManagedAuto:
    def test_valid_action_types_extended(self):
        for action in ('file_write', 'file_delete', 'shell_exec', 'mcp_tool'):
            assert action in VALID_ACTION_TYPES

    def test_workspace_safe_file_write_allowed(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        res = evaluate_managed_auto(
            'file_write', {'path': str(ws / 'src' / 'a.py'), 'content': 'x'},
            str(ws), 'thread-a')
        assert res['decision'] == 'allow'
        assert res['requires_approval'] is False
        assert res['risk_level'] == 'low'
        assert res['level'] == 'safe'

    def test_file_write_missing_path_requires_approval(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        res = evaluate_managed_auto('file_write', {'content': 'x'}, str(ws))
        assert res['decision'] == 'require_approval'
        assert res['requires_approval'] is True

    def test_outside_workspace_write_requires_approval(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        outside = tmp_path / 'outside' / 'a.txt'
        res = evaluate_managed_auto(
            'file_write', {'path': str(outside)}, str(ws), 't1')
        assert res['decision'] == 'require_approval'
        assert res['requires_approval'] is True
        assert res['risk_level'] == 'high'
        assert res['allow_session_grant'] is True
        assert res['session_rule_key']

    def test_relative_parent_escape_requires_approval(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        res = evaluate_managed_auto(
            'file_write', {'path': '../escaped.txt'}, str(ws), 't1')
        assert res['requires_approval'] is True

    def test_symlink_escape_requires_approval(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        outside = tmp_path / 'outside'
        outside.mkdir()
        link = ws / 'link'
        link.symlink_to(outside)
        res = evaluate_managed_auto(
            'file_write', {'path': str(link / 'evil.txt')}, str(ws), 't1')
        assert res['decision'] == 'require_approval'
        assert res['safety_detail']['in_workspace'] is False

    @pytest.mark.parametrize('rel_path', [
        '.env', '.env.local', 'config/.env.production',
        'id_rsa', 'keys/server.key', 'cert.pem', '.git/config',
        'sub/.git/hooks/pre-commit', '.ssh/config',
    ])
    def test_sensitive_files_inside_workspace_blocked(self, tmp_path, rel_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        target = ws / rel_path
        res = evaluate_managed_auto(
            'file_write', {'path': str(target)}, str(ws), 't1')
        assert res['decision'] == 'require_approval'
        assert res['requires_approval'] is True
        assert res['allow_session_grant'] is False

    def test_system_directory_write_blocked(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        for path in ('/etc/passwd', '/usr/local/bin/x', '/bin/sh',
                     '/boot/grub', '/var/log/x', '/proc/self/x'):
            res = evaluate_managed_auto(
                'file_write', {'path': path}, str(ws), 't1')
            assert res['decision'] == 'require_approval', path
            assert res['allow_session_grant'] is False

    def test_file_delete_always_requires_approval(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        res = evaluate_managed_auto(
            'file_delete', {'path': str(ws / 'a.py')}, str(ws), 't1')
        assert res['decision'] == 'require_approval'
        assert res['level'] == 'destructive'
        assert res['risk_level'] == 'critical'
        assert res['allow_session_grant'] is False

    def test_shell_safe_command_allowed(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        for cmd in ('git status', 'pytest -q', 'npm test',
                    'python -m compileall -q modules'):
            res = evaluate_managed_auto(
                'shell_exec', {'command': cmd}, str(ws), 't1')
            assert res['decision'] == 'allow', cmd
            assert res['requires_approval'] is False

    def test_shell_risky_requires_approval_and_grantable(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        res = evaluate_managed_auto(
            'shell_exec', {'command': 'curl https://example.com'}, str(ws), 't1')
        assert res['decision'] == 'require_approval'
        assert res['level'] == 'risky'
        assert res['allow_session_grant'] is True
        assert res['session_rule_key']

    def test_shell_destructive_and_unsafe_no_grant(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        for cmd in ('rm -rf /tmp/x', 'chmod 777 a.sh',
                    'git reset --hard', 'DROP TABLE users;'):
            res = evaluate_managed_auto(
                'shell_exec', {'command': cmd}, str(ws), 't1')
            assert res['decision'] == 'require_approval', cmd
            assert res['level'] == 'destructive', cmd
            assert res['allow_session_grant'] is False
            assert res['session_rule_key'] == ''
        res = evaluate_managed_auto(
            'shell_exec', {'command': 'echo $(id)'}, str(ws), 't1')
        assert res['requires_approval'] is True
        assert res['level'] == 'unsafe'
        assert res['allow_session_grant'] is False

    def test_shell_missing_command_fail_closed(self, tmp_path):
        res = evaluate_managed_auto('shell_exec', {}, str(tmp_path))
        assert res['requires_approval'] is True
        assert res['level'] == 'unsafe'

    def test_mcp_readonly_allowed(self, tmp_path):
        for payload in (
            {'tool_name': 'read_file', 'arguments': {'path': 'a.py'}},
            {'tool': 'list_issues'},
            {'tool': 'search_code', 'read_only': True},
            {'tool_name': 'get_weather'},
        ):
            res = evaluate_managed_auto('mcp_tool', payload, str(tmp_path), 't1')
            assert res['decision'] == 'allow', payload
            assert res['requires_approval'] is False

    def test_mcp_high_risk_requires_approval(self, tmp_path):
        for payload in (
            {'tool_name': 'write_file'},
            {'tool': 'delete_file'},
            {'tool': 'execute_shell'},
            {'tool': 'unknown_custom_tool'},
            {'tool': 'read_file', 'read_only': False, 'risk_level': 'high'},
            {'tool': 'write_file', 'read_only': True},
        ):
            res = evaluate_managed_auto('mcp_tool', payload, str(tmp_path), 't1')
            assert res['decision'] == 'require_approval', payload
            assert res['requires_approval'] is True

    def test_invalid_payload_and_unknown_action_require_approval(self, tmp_path):
        res = evaluate_managed_auto('file_write', None, str(tmp_path))
        assert res['requires_approval'] is True
        res = evaluate_managed_auto('send_email', {'to': 'a@b.c'}, str(tmp_path))
        assert res['requires_approval'] is True

    def test_session_grant_scope_and_granted_flag(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        first = evaluate_managed_auto(
            'shell_exec', {'command': 'curl https://example.com'}, str(ws), 't1')
        key = first['session_rule_key']
        grants = {'t1': {key}}
        same_thread = evaluate_managed_auto(
            'shell_exec', {'command': 'curl https://other.example.com'},
            str(ws), 't1', session_grants=grants)
        assert same_thread['decision'] == 'allow'
        assert same_thread['granted_by_session'] is True
        other_thread = evaluate_managed_auto(
            'shell_exec', {'command': 'curl https://example.com'},
            str(ws), 't2', session_grants=grants)
        assert other_thread['decision'] == 'require_approval'
        assert other_thread['granted_by_session'] is False
        # 直接传集合也可用。
        direct = evaluate_managed_auto(
            'shell_exec', {'command': 'curl https://example.com'},
            str(ws), 't1', session_grants={key})
        assert direct['decision'] == 'allow'

    def test_session_grant_never_overrides_destructive_or_unsafe(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        destructive = evaluate_managed_auto(
            'shell_exec', {'command': 'rm -rf /tmp/x'}, str(ws), 't1')
        assert destructive['decision'] == 'require_approval'
        ans = analyze_command('rm -rf /tmp/x')
        grants = {'t1': {ans.rule_key, ''}}
        res = evaluate_managed_auto(
            'shell_exec', {'command': 'rm -rf /tmp/x'}, str(ws), 't1',
            session_grants=grants)
        assert res['decision'] == 'require_approval'
        assert res['granted_by_session'] is False

    def test_diff_summary_does_not_leak_secret(self, tmp_path):
        ws = tmp_path / 'ws'
        ws.mkdir()
        res = evaluate_managed_auto(
            'file_write',
            {'path': str(ws / 'a.py'), 'password': 'plain-pw',
             'api_key': 'sk-secret'},
            str(ws), 't1')
        assert 'plain-pw' not in str(res['diff_summary'])
        assert 'sk-secret' not in str(res['diff_summary'])


# ---------------------------------------------------------------------------
# ActionGateManager：会话白名单 / 等待审批桥接 / 凭据脱敏
# ---------------------------------------------------------------------------
class TestActionGateSessionGrants:
    def _make(self):
        return ActionGateManager(FakeApprovalDB(), default_ttl_sec=3600)

    def test_grant_scope_and_clear(self):
        gate = self._make()
        assert gate.grant_session_rule('t1', 'shell:curl') is True
        assert gate.has_session_grant('t1', 'shell:curl') is True
        assert gate.has_session_grant('t2', 'shell:curl') is False
        assert gate.grant_session_rule('', 'x') is False
        assert gate.grant_session_rule('t1', '') is False
        gate.clear_session_grants('t1')
        assert gate.has_session_grant('t1', 'shell:curl') is False

    def test_approve_grant_session_writes_whitelist(self):
        gate = self._make()
        record = gate.request_approval(
            'shell_exec', '允许 curl',
            payload={
                'command': 'curl https://example.com',
                'allow_session_grant': True,
                'session_rule_key': 'shell:curl',
                'safety_detail': {'level': 'risky'},
            },
            risk_level='high', thread_id='t1')
        # 未传 grant_session 时不写白名单。
        res = gate.approve(record['id'])
        assert res['ok'] is True
        assert gate.has_session_grant('t1', 'shell:curl') is False
        # 再建一单并 grant_session=True。
        record2 = gate.request_approval(
            'shell_exec', '允许 curl',
            payload={
                'command': 'curl https://example.com',
                'allow_session_grant': True,
                'session_rule_key': 'shell:curl',
                'safety_detail': {'level': 'risky'},
            },
            risk_level='high', thread_id='t1')
        gate.approve(record2['id'], grant_session=True)
        assert gate.has_session_grant('t1', 'shell:curl') is True
        assert gate.has_session_grant('t2', 'shell:curl') is False

    def test_destructive_critical_cannot_enter_whitelist(self):
        gate = self._make()
        record = gate.request_approval(
            'shell_exec', '删除',
            payload={
                'command': 'rm -rf /tmp/x',
                'allow_session_grant': True,
                'session_rule_key': 'shell:rm',
                'safety_detail': {'level': 'destructive'},
            },
            thread_id='t1')
        assert record['risk_level'] == 'critical'
        gate.approve(record['id'], grant_session=True)
        assert gate.has_session_grant('t1', 'shell:rm') is False

    def test_allow_session_grant_false_cannot_enter_whitelist(self):
        gate = self._make()
        record = gate.request_approval(
            'file_write', '写敏感文件',
            payload={
                'path': '/etc/passwd',
                'allow_session_grant': False,
                'session_rule_key': 'file_write:/etc/passwd',
            },
            risk_level='high', thread_id='t1')
        gate.approve(record['id'], grant_session=True)
        assert gate.has_session_grant('t1', 'file_write:/etc/passwd') is False

    def test_unsafe_safety_detail_cannot_enter_whitelist(self):
        gate = self._make()
        record = gate.request_approval(
            'shell_exec', 'unsafe',
            payload={
                'command': 'echo $(id)',
                'allow_session_grant': True,
                'session_rule_key': 'shell:echo',
                'safety_detail': {'level': 'unsafe'},
            },
            risk_level='high', thread_id='t1')
        gate.approve(record['id'], grant_session=True)
        assert gate.has_session_grant('t1', 'shell:echo') is False


class TestActionGateWaiters:
    def _make(self):
        return ActionGateManager(FakeApprovalDB(), default_ttl_sec=3600)

    def test_sync_wait_wakes_on_approve(self):
        gate = self._make()
        record = gate.request_approval('send_email', '等审批', payload={'x': 1})
        result_box = {}

        def waiter_thread():
            result_box['result'] = gate.wait_for_approval(
                record['id'], timeout=5)

        thread = threading.Thread(target=waiter_thread, daemon=True)
        thread.start()
        # 等等待者注册完成（确认已进入挂起态）。
        deadline = time.time() + 2
        while time.time() < deadline:
            if any(record['id'] in entries for entries in gate._waiters.values()):
                break
            time.sleep(0.005)
        assert gate._waiters
        started = time.time()
        gate.approve(record['id'], channel='web')
        thread.join(timeout=2)
        assert time.time() - started < 1.0
        assert not thread.is_alive()
        result = result_box['result']
        assert result['approved'] is True
        assert result['rejected'] is False
        assert result['status'] == 'approved'

    def test_sync_wait_wakes_on_reject(self):
        gate = self._make()
        record = gate.request_approval('send_email', '等拒绝', payload={})
        result_box = {}

        def waiter_thread():
            result_box['result'] = gate.wait_for_approval(
                record['code'], timeout=5)

        thread = threading.Thread(target=waiter_thread, daemon=True)
        thread.start()
        deadline = time.time() + 2
        while time.time() < deadline:
            if gate._waiters:
                break
            time.sleep(0.005)
        gate.reject(record['code'], channel='web', note='no')
        thread.join(timeout=2)
        assert not thread.is_alive()
        result = result_box['result']
        assert result['approved'] is False
        assert result['rejected'] is True
        assert result['status'] == 'rejected'

    def test_async_wait_wakes_on_approve_and_grant_session(self):
        gate = self._make()
        record = gate.request_approval(
            'shell_exec', '异步审批',
            payload={
                'command': 'curl https://example.com',
                'allow_session_grant': True,
                'session_rule_key': 'shell:curl',
                'safety_detail': {'level': 'risky'},
            },
            risk_level='high', thread_id='thread-async')

        async def scenario():
            task = asyncio.create_task(
                gate.async_wait_for_approval(record['code'], timeout=5))
            await asyncio.sleep(0)
            gate.approve(record['id'], grant_session=True)
            return await task

        result = asyncio.run(scenario())
        assert result['approved'] is True
        assert result['status'] == 'approved'
        assert gate.has_session_grant('thread-async', 'shell:curl') is True

    def test_wait_timeout_returns_timed_out(self):
        gate = self._make()
        record = gate.request_approval('send_email', '超时', payload={})
        started = time.time()
        result = gate.wait_for_approval(record['id'], timeout=0.05)
        assert result['timed_out'] is True
        assert result['approved'] is False
        assert time.time() - started < 1.0

    def test_async_wait_timeout(self):
        gate = self._make()
        record = gate.request_approval('send_email', '异步超时', payload={})

        async def scenario():
            return await gate.async_wait_for_approval(record['id'], timeout=0.05)

        result = asyncio.run(scenario())
        assert result['timed_out'] is True

    def test_wait_returns_immediately_when_already_decided(self):
        gate = self._make()
        record = gate.request_approval('send_email', '已决定', payload={})
        gate.approve(record['id'])
        result = gate.wait_for_approval(record['id'], timeout=1)
        assert result['approved'] is True
        assert result['timed_out'] is False

    def test_wait_missing_approval(self):
        gate = self._make()
        result = gate.wait_for_approval('missing-id', timeout=0.1)
        assert result['ok'] is False
        assert result['decision'] == 'not_found'


class TestActionGateSanitizeCompatibility:
    def test_sanitize_still_masks_credentials(self):
        gate = ActionGateManager(FakeApprovalDB())
        record = gate.request_approval(
            'shell_exec', '脱敏校验',
            payload={
                'command': 'curl https://example.com',
                'password': 'plain-pw',
                'api_key': 'sk-123',
                'nested': {'token': 'tok-abc'},
            },
            thread_id='t1')
        assert record['payload']['password'] == MASKED_VALUE
        assert record['payload']['api_key'] == MASKED_VALUE
        assert record['payload']['nested']['token'] == MASKED_VALUE
        assert record['payload']['command'] == 'curl https://example.com'
        # 原始脱敏函数行为保持。
        assert sanitize_action_payload({'secret': 'x'})['secret'] == MASKED_VALUE


# ---------------------------------------------------------------------------
# 安全盲审整改回归：mv 越界 / git gh 全局选项 / 包装器 / git 白名单 / MCP 风险
# ---------------------------------------------------------------------------
class TestSecurityHardeningRegression:
    @pytest.mark.parametrize('command', [
        'mv a.txt ~/outside',
        'mv --target-directory=/etc a.txt',
        'mv --target-directory /etc a.txt',
        'mv -t /tmp a.txt',
        'mv -t/tmp a.txt',
    ])
    def test_mv_target_directory_escape_destructive(self, tmp_path, command):
        ws = tmp_path / 'ws'
        ws.mkdir()
        res = analyze_command(command, workspace_root=str(ws))
        assert res.level == 'destructive', (command, res)
        assert res.risk_level == 'critical'
        assert res.allow_session_grant is False

    @pytest.mark.parametrize('command', [
        'git -C . reset --hard',
        'git -c x=y push --force',
        'gh -R o/r pr merge 1',
    ])
    def test_git_gh_global_options_destructive(self, command):
        res = analyze_command(command)
        assert res.level == 'destructive', (command, res)
        assert res.risk_level == 'critical'
        assert res.allow_session_grant is False

    @pytest.mark.parametrize('command', [
        'env rm -rf /',
        'command rm -rf /',
        'sudo rm -rf /',
        'xargs rm -rf',
        'nohup rm -rf /',
    ])
    def test_wrapped_destructive_no_grant(self, command):
        res = analyze_command(command)
        assert res.level == 'destructive', (command, res)
        assert res.risk_level == 'critical'
        assert res.allow_session_grant is False

    @pytest.mark.parametrize('command', [
        'env bash -c "echo hi"',
        'sudo bash -c "echo hi"',
        'env UNKNOWN_FLAG=1',
        'xargs --unknown-flag rm -rf',
    ])
    def test_wrapper_fail_closed_unsafe(self, command):
        res = analyze_command(command)
        assert res.level in ('unsafe', 'destructive'), (command, res)
        assert res.allow_session_grant is False
        if command == 'env bash -c "echo hi"':
            assert res.level == 'unsafe'

    def test_git_branch_delete_destructive(self):
        res = analyze_command('git branch -D main')
        assert res.level == 'destructive'
        assert res.risk_level == 'critical'
        assert res.allow_session_grant is False

    def test_git_branch_write_not_safe(self):
        for cmd in ('git branch new-branch', 'git branch -m old new',
                    'git branch -f main HEAD'):
            res = analyze_command(cmd)
            assert res.level == 'risky', (cmd, res)
            assert res.level != 'safe'

    def test_git_branch_query_forms_safe(self):
        for cmd in ('git branch', 'git branch -a', 'git branch -vv',
                    'git branch --show-current', 'git branch --list',
                    'git branch --sort=-committerdate'):
            res = analyze_command(cmd)
            assert res.level == 'safe', (cmd, res)
            assert res.allow_session_grant is True

    def test_git_diff_output_not_safe(self):
        for cmd in ('git diff --output=/etc/x HEAD',
                    'git diff --output /etc/x HEAD',
                    'git log --output=/etc/x'):
            res = analyze_command(cmd)
            assert res.level != 'safe', (cmd, res)
            assert res.level in ('risky', 'unsafe')
            assert res.allow_session_grant is False

    def test_mcp_explicit_critical_overrides_readonly(self, tmp_path):
        res = evaluate_managed_auto(
            'mcp_tool',
            {'tool': 'read_file', 'read_only': True, 'risk_level': 'critical'},
            str(tmp_path), 't1')
        assert res['decision'] == 'require_approval'
        assert res['requires_approval'] is True
        assert res['risk_level'] == 'critical'
        assert res['allow_session_grant'] is False
