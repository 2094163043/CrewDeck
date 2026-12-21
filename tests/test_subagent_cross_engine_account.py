"""切换默认子代理引擎后的陈旧账号回落、严格校验与盲审身份继承回归测试。"""
import asyncio
import json
import os
import sys
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from modules import account_failover as af
from modules import cli_runners as cli
from modules import custom_providers as cp
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import subagent_harness as harness
from modules.db import HubDatabase


MODEL = 'tailai_gateway/step-5'
PROVIDER_ID = 'custom_step_gateway'
WB_MODEL = 'step-5'
ACCOUNT_ERROR = '该引擎下找不到指定的子代理账号'


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """隔离双引擎账号、网关绑定与子进程，不访问线上服务或真实账号目录。"""
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_DEFAULT_SUBAGENT', 'TAILAI_PARENT_', 'TAILAI_DELEGATE_', 'TAILAI_SUBAGENT_')):
            monkeypatch.delenv(key)
    home = tmp_path / 'home'
    home.mkdir()
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *args, **kwargs: True)
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
    monkeypatch.setattr(af, 'maybe_pre_switch_account', AsyncMock(return_value=None))
    monkeypatch.setattr(harness, 'snap_mod', None)
    monkeypatch.setattr(harness, 'keepalive_mod', None)
    monkeypatch.setattr(harness, '_stop_group', AsyncMock())
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args, **kwargs: 'oracle_sg')
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    monkeypatch.setattr(harness.wb, 'turn_credits', lambda *args, **kwargs: None)
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    with closing(HubDatabase(tmp_path / 'hub.db')) as db:
        monkeypatch.setattr(harness, 'DB_PATH', db.db_path)
        provider = cp.upsert_custom_provider(
            db, 'STEP', 'https://example.test/v1', 'test-only-secret', 'openai',
            'oracle_sg', ['step-5'], 'step-5', provider_id=PROVIDER_ID,
        )
        created = ea.change(db, 'workbuddy', name='WorkBuddy STEP')
        wb_account = [item['id'] for item in created['items'] if item['name'] == 'WorkBuddy STEP'][0]
        ea.change(db, 'workbuddy', activate=wb_account)
        assert wb_account != ea.DEFAULT
        pi_account = gb.bind_cli(db, dict(
            engine='pi', provider_id=provider['id'], name='Pi STEP',
            model='step-5', activate=True,
        ))
        db.set_setting('ui_prefs', {
            'default_subagent': 'pi',
            'default_subagent_account': '',
            'default_subagent_model': MODEL,
            'default_subagent_effort': 'high',
            'subagent_models': {
                'pi': {'model': MODEL, 'effort': 'high', 'account': pi_account},
                'workbuddy': {'model': WB_MODEL, 'effort': 'high', 'account': wb_account},
            },
        })
        try:
            yield SimpleNamespace(db=db, workspace=workspace, home=home,
                                  wb_account=wb_account, pi_account=pi_account)
        finally:
            af._MEM_EXHAUSTED.clear()
            af._MEM_CREDIT_SNAPSHOTS.clear()


def _prefs(hub, **updates):
    prefs = hub.db.get_setting('ui_prefs')
    prefs.update(updates)
    hub.db.set_setting('ui_prefs', prefs)


def _install_spawner(monkeypatch, outputs, on_first_spawn=None):
    """按 Pi / WorkBuddy 各自事件协议伪造真实子进程，并记录账号 HOME 与会话。"""
    calls = []

    async def spawn(*cmd, cwd, env=None, **_kwargs):
        index = len(calls)
        if index >= len(outputs):
            raise AssertionError('子进程调用次数超出测试预设')
        argv = list(cmd)
        is_pi = '--session-id' in argv
        text = outputs[index]
        if is_pi:
            frames = [
                {'type': 'session', 'id': f'pi-session-{index}'},
                {'type': 'message_end', 'message': {
                    'role': 'assistant', 'content': [{'type': 'text', 'text': text}],
                    'stopReason': 'stop',
                }},
            ]
        else:
            frames = [
                {'type': 'system', 'subtype': 'init', 'session_id': f'wb-session-{index}'},
                {'type': 'assistant', 'message': {
                    'id': f'msg-{index}', 'content': [{'type': 'text', 'text': text}],
                }},
                {'type': 'result', 'subtype': 'success', 'is_error': False, 'result': text},
            ]
        stdout = asyncio.StreamReader()
        for frame in frames:
            stdout.feed_data((json.dumps(frame, ensure_ascii=False) + '\n').encode())
        stdout.feed_eof()
        stderr = asyncio.StreamReader()
        stderr.feed_eof()
        proc = SimpleNamespace(
            stdin=Mock(drain=AsyncMock()), stdout=stdout, stderr=stderr,
            wait=AsyncMock(return_value=0), returncode=None, pid=0,
        )
        calls.append({
            'engine': 'pi' if is_pi else 'workbuddy',
            'cmd': argv,
            'home': str((env or {}).get('HOME') or ''),
            'prompt': argv[-1] if is_pi else '',
        })
        if index == 0 and on_first_spawn:
            on_first_spawn()
        return proc

    monkeypatch.setattr(harness.asyncio, 'create_subprocess_exec', spawn)
    return calls


def _run(hub, **kwargs):
    options = dict(db=hub.db, subagent_depth=0, timeout_sec=60)
    options.update(kwargs)
    return asyncio.run(harness.run_harness_subagent(
        '', '完成跨引擎切换任务', str(hub.workspace), permission_mode='auto', **options,
    ))


def test_workbuddy_to_pi_default_ignores_stale_account_and_preserves_shape(hub):
    """场景一：默认切到 Pi 后，旧 WorkBuddy ID 自动回落锁定号且不污染返回结构。"""
    _prefs(hub, **{af.SUBAGENT_ACCOUNT_LOCKS_PREF_KEY: {'pi': hub.pi_account}})
    expected = {
        'harness': 'pi', 'model': MODEL, 'effort': 'high',
        'timeout': harness.SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout'],
        'review_rounds': 2, 'account': hub.pi_account,
    }
    assert harness.resolve_default_subagent_config(hub.db, account=hub.wb_account) == expected
    routed = harness.resolve_routed_subagent_config(hub.db, account=hub.wb_account)
    assert routed == dict(expected, routing_reason='主力子代理默认路由')
    assert set(routed) == set(expected) | {'routing_reason'}
    # 仅账号被忽略时回默认路由；同时显式指定模型仍应保留显式路由原因。
    explicit_model = harness.resolve_routed_subagent_config(
        hub.db, model=MODEL, account=hub.wb_account)
    assert explicit_model['routing_reason'] == '显式指定模型参数'


def test_pi_to_workbuddy_default_ignores_stale_account_and_cli_unlocks(hub, monkeypatch):
    """场景二：默认切到 WorkBuddy 后，旧 Pi ID 自动回落保存账号，CLI 不再强锁。"""
    _prefs(hub, default_subagent='workbuddy', default_subagent_model=WB_MODEL)
    expected = {
        'harness': 'workbuddy', 'model': WB_MODEL, 'effort': 'high',
        'timeout': harness.SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout'],
        'review_rounds': 2, 'account': hub.wb_account,
    }
    assert harness.resolve_default_subagent_config(hub.db, account=hub.pi_account) == expected
    assert harness.resolve_routed_subagent_config(hub.db, account=hub.pi_account) == dict(
        expected, routing_reason='主力子代理默认路由')

    child = AsyncMock(return_value={'ok': True, 'formatted_report': '完成', 'run_id': 'sa_cli'})
    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    monkeypatch.setattr(sys, 'argv', [
        'tailai-subagent', '--cwd', str(hub.workspace), '--account', hub.pi_account, '检查',
    ])
    assert harness._main_with_cli_identity('') == 0
    kwargs = child.await_args.kwargs
    assert child.await_args.args[0] == 'workbuddy'
    assert kwargs['account'] == hub.wb_account
    assert kwargs['explicit_account'] is False
    assert kwargs['routing_reason'] == '主力子代理默认路由'


def test_explicit_harness_and_unknown_account_remain_strict(hub):
    """场景三：显式引擎与所有引擎均不存在的名称不能被跨引擎兜底误放行。"""
    for resolver in (harness.resolve_default_subagent_config, harness.resolve_routed_subagent_config):
        with pytest.raises(ValueError) as exc:
            resolver(hub.db, harness='pi', account=hub.wb_account)
        assert str(exc.value) == ACCOUNT_ERROR
        for unknown in ('缺失账号', '不存在', 'WorkBuddy STEP'):
            with pytest.raises(ValueError) as exc:
                resolver(hub.db, account=unknown)
            assert str(exc.value) == ACCOUNT_ERROR
    assert harness._is_other_engine_account_id(None, 'pi', hub.wb_account) is False
    assert harness._is_other_engine_account_id(hub.db, 'pi', '') is False
    assert harness._is_other_engine_account_id(hub.db, 'pi', ea.DEFAULT) is False
    assert harness._is_other_engine_account_id(hub.db, 'pi', hub.wb_account) is True
    assert harness._is_other_engine_account_id(hub.db, 'pi', 'WorkBuddy STEP') is False


def test_custom_default_channel_also_ignores_real_other_engine_account(hub):
    """自定义默认渠道同样只回落真实跨引擎 ID，非法账号仍报错。"""
    _prefs(hub, default_subagent=PROVIDER_ID, default_subagent_model=MODEL)
    # 未保存账号时保持原返回结构，不凭空新增 account 键。
    unconfigured = harness.resolve_default_subagent_config(hub.db, account=hub.wb_account)
    assert unconfigured['harness'] == PROVIDER_ID and 'account' not in unconfigured
    prefs = hub.db.get_setting('ui_prefs')
    prefs['subagent_models'][PROVIDER_ID] = {'model': MODEL, 'account': hub.pi_account}
    hub.db.set_setting('ui_prefs', prefs)
    config = harness.resolve_routed_subagent_config(hub.db, account=hub.wb_account)
    assert config['harness'] == PROVIDER_ID
    assert config['account'] == hub.pi_account
    assert config['routing_reason'] == '主力子代理默认路由'
    with pytest.raises(ValueError):
        harness.resolve_default_subagent_config(hub.db, account='缺失账号')


def test_resumed_workbuddy_blind_review_inherits_execution_identity(hub, monkeypatch):
    """场景四：续跑忽略旧 Pi ID，盲审继承 WorkBuddy 实际引擎、模型与账号并通过验收。"""
    _prefs(hub, default_subagent='workbuddy', default_subagent_model=WB_MODEL)
    calls = _install_spawner(monkeypatch, [
        '首轮执行完成', '续跑执行完成', '只读核验通过。\n验收结论：通过',
    ])
    first = _run(hub)
    assert first['ok'], first
    assert first['harness'] == 'workbuddy' and first['account'] == hub.wb_account
    _prefs(hub, default_subagent='pi', default_subagent_model=MODEL)

    resumed = _run(hub, resume_run_id=first['run_id'], account=hub.pi_account,
                   acceptance='确认盲审与执行轮同引擎同账号')
    assert resumed['ok'], resumed
    assert resumed['harness'] == 'workbuddy' and resumed['account'] == hub.wb_account
    assert resumed['acceptance_gate']['passed'] is True
    assert resumed['acceptance_gate']['review_run_ids']
    assert len(calls) == 3
    wb_home = str(ea.home('workbuddy', hub.wb_account, hub.home))
    assert [call['engine'] for call in calls] == ['workbuddy'] * 3
    assert [call['home'] for call in calls] == [wb_home] * 3
    first_session = hub.db.get_subagent_run(first['run_id'])['engine_session_id']
    assert first_session == 'wb-session-0'
    assert '--resume' in calls[1]['cmd'] and first_session in calls[1]['cmd']
    review = hub.db.get_subagent_run(resumed['acceptance_gate']['review_run_ids'][0])
    assert review['resumed_from_run_id'] == ''
    assert (review['harness'], review['model'], review['stage_metrics']['account_id']) == (
        'workbuddy', WB_MODEL, hub.wb_account)
    assert review['permission_mode'] == 'plan'


def test_default_switch_during_execution_keeps_blind_review_on_same_engine(hub, monkeypatch):
    """场景五：执行期间切换全局默认，盲审仍保持执行轮 Pi 身份并完整通过验收。"""
    _prefs(hub, **{af.SUBAGENT_ACCOUNT_LOCKS_PREF_KEY: {'pi': hub.pi_account}})

    def switch_default():
        _prefs(hub, default_subagent='workbuddy', default_subagent_model=WB_MODEL)

    calls = _install_spawner(monkeypatch, ['执行完成', '只读核验通过。\n验收结论：通过'],
                             on_first_spawn=switch_default)
    result = _run(hub, account=hub.wb_account, acceptance='盲审不得切到新默认引擎')
    assert result['ok'], result
    assert result['harness'] == 'pi' and result['account'] == hub.pi_account
    assert result['routing_reason'] == '主力子代理默认路由'
    assert result['acceptance_gate']['passed'] is True
    assert len(calls) == 2
    pi_home = str(ea.home('pi', hub.pi_account, hub.home))
    assert [call['engine'] for call in calls] == ['pi', 'pi']
    assert [call['home'] for call in calls] == [pi_home, pi_home]
    review = hub.db.get_subagent_run(result['acceptance_gate']['review_run_ids'][0])
    assert (review['harness'], review['model'], review['stage_metrics']['account_id']) == (
        'pi', MODEL, hub.pi_account)
