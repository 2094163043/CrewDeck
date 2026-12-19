"""Fail-Closed 命令分析器（command_safety）核心单测。"""
import pytest

from modules.command_safety import CommandSafetyResult, analyze_command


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
