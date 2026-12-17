"""DeepSeek Harness（dsh）核心引擎接入的回归测试。

覆盖配置表、CLI 目录、轮次适配器、多账号 DSH_HOME 隔离、PTY 白名单、
斜杠命令、配额状态卡、子代理别名/命令构造与 dsh headless 事件流解析。
"""
import json
from pathlib import Path

from modules import cli_discovery, embedded_engines, engine_accounts as ea
from modules import pty_manager, slash_commands, telemetry_core, turn_control
from modules.cli_runners import StreamTurnAccumulator, build_cli_command
from modules.config import ENGINE_SPECS, MODEL_CONTEXT_WINDOWS
from modules.exit_proxy import LocalExitProxyRouter
from modules.subagent_harness import ALIASES, _feed_deepseek_event, resolve_harness_spec
from modules.usage_core import DEFAULT_CONTEXT_WINDOWS, QuotaInspector


class _FakeDB:
    """最小设置库：所有键按默认值返回，避免触碰真实数据库。"""

    def get_setting(self, key, default=None):
        return default


def test_engine_spec_fields():
    """ENGINE_SPECS 中的 deepseek 元数据、登录命令与预设模型符合约定。"""
    spec = ENGINE_SPECS['deepseek']
    assert spec['name'] == 'DeepSeek Harness'
    assert spec['vendor'] == 'DeepSeek Harness CLI (dsh)'
    assert Path(spec['binary']).name == 'dsh'
    assert spec['default_exit'] == 'direct'
    assert spec['login_cmd'] == 'dsh-auth'
    ids = [row['id'] for row in spec['preset_models']]
    assert ids == ['', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-chat', 'deepseek-reasoner']
    assert spec['efforts'] == ['', 'low', 'medium', 'high']


def test_cli_discovery_has_twelve_core_engines():
    """内置目录包含 12 个核心引擎，deepseek 以 ACP 协议登记。"""
    core = [row for row in cli_discovery.CLI_CATALOG if row['tier'] == 'core']
    assert len(core) == 12
    row = next(item for item in core if item['id'] == 'deepseek')
    assert row['name'] == 'DeepSeek Harness'
    assert row['binaries'] == ['dsh']
    assert row['protocol'] == 'acp'


def test_turn_control_adapter_is_dsh_acp():
    """轮次控制器把 deepseek 路由到 dsh 的 ACP 适配器。"""
    assert turn_control.adapter_for('deepseek') == 'dsh-acp'


def test_engine_accounts_isolates_dsh_home(tmp_path, monkeypatch):
    """独立账号槽位注入槽位内 DSH_HOME，并清理外部覆盖变量。"""
    monkeypatch.setattr(ea, 'ROOT', tmp_path / '.engine-accounts')
    account = 'a' * 32
    target = ea.ROOT / 'deepseek' / account
    target.mkdir(parents=True)
    env = {'HOME': str(tmp_path), 'DSH_HOME': '/elsewhere/.dsh', 'DEEPSEEK_API_KEY': 'sk-test'}
    result = ea.environment(env, 'deepseek', account)
    assert result['HOME'] == str(target)
    assert result['DSH_HOME'] == str(target / '.dsh')
    assert 'DEEPSEEK_API_KEY' not in result


def test_pty_whitelist_allows_only_dsh_auth_commands():
    """PTY 登录白名单只放行 dsh 专用脚本与只读诊断命令。"""
    assert pty_manager.valid_embedded_login('deepseek', 'dsh-auth')
    assert pty_manager.valid_embedded_login('deepseek', str(Path(pty_manager.APP_ROOT) / 'bin' / 'dsh-auth'))
    assert pty_manager.valid_embedded_login('deepseek', 'dsh --version')
    assert pty_manager.valid_embedded_login('deepseek', 'dsh web --no-open')
    assert not pty_manager.valid_embedded_login('deepseek', 'bash -i')
    assert not pty_manager.valid_embedded_login('deepseek', 'dsh --profile headless "rm -rf /"')


def test_slash_commands_declare_deepseek():
    """斜杠命令的终端能力与技能目录覆盖 deepseek。"""
    assert 'deepseek' in slash_commands.TERMINAL
    assert slash_commands.LAYOUT['deepseek'][0] == '.dsh/skills'
    assert '.agents/skills' in slash_commands.LAYOUT['deepseek'][1]


def test_usage_core_deepseek_status_card(tmp_path, monkeypatch):
    """配额状态卡对 deepseek 返回安装态与凭据配置态，默认窗口为 128K。"""
    binary = tmp_path / 'dsh'
    binary.write_text('#!/bin/sh\nexit 0\n', encoding='utf-8')
    binary.chmod(0o755)
    monkeypatch.setitem(ENGINE_SPECS['deepseek'], 'binary', str(binary))
    inspector = QuotaInspector(LocalExitProxyRouter(host='127.0.0.1', port=0), _FakeDB())
    card = inspector._local_card('deepseek')
    assert card['engine'] == 'deepseek'
    assert card['installed'] is True
    assert isinstance(card['logged_in'], bool)
    assert card['note']
    assert DEFAULT_CONTEXT_WINDOWS['deepseek'] == 128_000
    assert MODEL_CONTEXT_WINDOWS['deepseek']['deepseek-v4-pro'] == 128_000
    assert MODEL_CONTEXT_WINDOWS['deepseek']['deepseek-v4-flash'] == 128_000


def test_embedded_engines_deepseek_status(tmp_path):
    """嵌入式辅助判断对 deepseek 返回布尔登录态与可读说明。"""
    assert embedded_engines.has_local_auth('deepseek', tmp_path) is False
    state = embedded_engines.status('deepseek', tmp_path)
    assert state['engine'] == 'deepseek'
    assert state['logged_in'] is False
    assert state['note']


def test_subagent_alias_and_command_construction():
    """子代理别名解析与 dsh headless 命令构造满足只读/自动两种模式。"""
    assert 'deepseek' in ALIASES
    assert resolve_harness_spec('dsh') == ('deepseek', '', '')
    assert resolve_harness_spec('deepseek-harness') == ('deepseek', '', '')

    plan_cmd, plan_stdin = build_cli_command('deepseek', '分析仓库', '/tmp', permission_mode='plan')
    assert plan_stdin is None
    assert plan_cmd[0] == ENGINE_SPECS['deepseek']['binary']
    assert plan_cmd[1:4] == ['--profile', 'headless', '--json']
    assert plan_cmd[4:6] == ['--permission-mode', 'read-only']
    assert plan_cmd[-1] == '分析仓库'

    auto_cmd, _ = build_cli_command('deepseek', '修复测试', '/tmp')
    assert auto_cmd[4:6] == ['--approval-policy', 'never']

    resume_cmd, _ = build_cli_command('deepseek', '继续', '/tmp', resume_session_id='session-abc')
    assert ['--session-id', 'session-abc'] == resume_cmd[resume_cmd.index('--session-id'):][:2]


def test_subagent_parses_dsh_headless_events():
    """dsh headless --json 事件流可提取正文、会话 ID、工具与报错。"""
    acc = StreamTurnAccumulator('deepseek')
    lines = [
        {'type': 'session', 'sessionId': 'session-1', 'cwd': '/tmp'},
        {'type': 'status', 'phase': 'step_start', 'turn': 1, 'step': 1},
        {'type': 'thinking', 'text': '先检查仓库'},
        {'type': 'text', 'text': '部分正文'},
        {'type': 'tool_call', 'callId': 'c1', 'tool': 'bash', 'input': {'command': 'ls'}},
        {'type': 'tool_result', 'callId': 'c1', 'status': 'completed', 'result': 'a.py'},
        {'type': 'status', 'phase': 'step_end', 'turn': 1, 'step': 1,
         'usage': {'inputTokens': 100, 'cacheReadTokens': 20, 'outputTokens': 30}},
        {'type': 'final', 'sessionId': 'session-1', 'reason': None, 'text': '完整正文'},
    ]
    for event in lines:
        _feed_deepseek_event(acc, json.dumps(event, ensure_ascii=False))
    assert acc.session_id == 'session-1'
    assert acc.thinking == '先检查仓库'
    assert acc.content == '完整正文'
    assert acc.tool_events and acc.tool_events[0]['status'] == 'done'
    assert acc.input_tokens == 120 and acc.cached_tokens == 20 and acc.output_tokens == 30

    error_acc = StreamTurnAccumulator('deepseek')
    error_event = {
        'type': 'final', 'sessionId': 'session-2', 'text': '',
        'reason': {'kind': 'error', 'error': {'message': 'no API key', 'code': 'MISSING_CREDENTIAL'}},
    }
    _feed_deepseek_event(error_acc, json.dumps(error_event))
    assert error_acc.errors == ['no API key']


def test_deepseek_pricing_known():
    """DeepSeek 常见模型均有内置单价映射。"""
    for model in ('deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-chat', 'deepseek-reasoner'):
        rates = telemetry_core.resolve_model_rates('deepseek', model)
        assert rates['pricing_known'] is True, model
        assert rates['out_per_1m'] > 0
