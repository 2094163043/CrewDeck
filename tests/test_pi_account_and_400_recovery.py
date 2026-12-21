"""Pi 网关账号反查、盲审账号继承与上游 400 自愈回归测试。"""
import asyncio
import json
import os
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
MAX_ERROR = "HTTP 400 Bad Request: reasoning_effort 'max' does not support this model"
ROUTING_ERROR = ('HTTP 400 Bad Request: Function tools with reasoning_effort are not supported '
                 'for /v1/chat/completions')


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """隔离账号目录、数据库与子进程，仅保留 Pi 网关路由所需行为。"""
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
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    with closing(HubDatabase(tmp_path / 'hub.db')) as db:
        monkeypatch.setattr(harness, 'DB_PATH', db.db_path)
        db.set_setting(ea.INDEX, {'pi': {'active': ea.DEFAULT, 'items': [
            {'id': ea.DEFAULT, 'name': '默认 Pi'},
        ]}})
        provider = cp.upsert_custom_provider(
            db, 'STEP', 'https://example.test/v1', 'test-only-gateway-secret', 'openai',
            'oracle_sg', ['step-5'], 'step-5', provider_id='step_gateway',
        )
        step = gb.bind_cli(db, dict(engine='pi', provider_id=provider['id'], name='STEP',
                                    model='step-5', activate=False))
        db.set_setting('ui_prefs', {
            'default_subagent': 'pi',
            'default_subagent_account': '',
            'default_subagent_model': MODEL,
            'default_subagent_effort': 'high',
            'subagent_models': {'pi': {'model': MODEL, 'effort': 'high', 'account': ''}},
        })
        accumulators = []
        real_accumulator = cli.StreamTurnAccumulator

        def capture_accumulator(*args, **kwargs):
            acc = real_accumulator(*args, **kwargs)
            accumulators.append(acc)
            return acc

        monkeypatch.setattr(harness.cli, 'StreamTurnAccumulator', capture_accumulator)
        try:
            yield SimpleNamespace(db=db, workspace=workspace, home=home, step=step,
                                  accumulators=accumulators)
        finally:
            af._MEM_EXHAUSTED.clear()
            af._MEM_CREDIT_SNAPSHOTS.clear()


def _install_spawner(monkeypatch, attempts):
    """按预设帧序列伪造 Pi 子进程，并记录账号 HOME、会话与思考深度。"""
    calls = []

    async def spawn(*cmd, cwd, env=None, **_kwargs):
        if len(calls) >= len(attempts):
            raise AssertionError('子进程重试次数超出测试预设')
        spec = attempts[len(calls)]
        stdout = asyncio.StreamReader()
        for frame in spec.get('frames', ()):
            stdout.feed_data((json.dumps(frame, ensure_ascii=False) + '\n').encode())
        stdout.feed_eof()
        stderr = asyncio.StreamReader()
        stderr.feed_data(str(spec.get('stderr') or '').encode())
        stderr.feed_eof()
        proc = SimpleNamespace(
            stdin=Mock(drain=AsyncMock()), stdout=stdout, stderr=stderr,
            wait=AsyncMock(return_value=int(spec.get('rc', 0))), returncode=None, pid=0,
        )
        argv = list(cmd)
        calls.append({
            'cmd': argv,
            'home': str((env or {}).get('HOME') or ''),
            'session': argv[argv.index('--session-id') + 1],
            'effort': argv[argv.index('--thinking') + 1] if '--thinking' in argv else '',
            'prompt': argv[-1] if argv else '',
        })
        return proc

    monkeypatch.setattr(harness.asyncio, 'create_subprocess_exec', spawn)
    return calls


def _session(session_id='pi-session'):
    return {'type': 'session', 'id': session_id}


def _text(content, usage=None):
    message = {'role': 'assistant', 'content': [{'type': 'text', 'text': content}], 'stopReason': 'stop'}
    if usage:
        message['usage'] = usage
    return {'type': 'message_end', 'message': message}


def _tool(tool_id='tool-1'):
    return [
        {'type': 'tool_execution_start', 'toolCallId': tool_id, 'toolName': 'write',
         'args': {'path': 'allowed.txt', 'content': 'ok'}},
        {'type': 'tool_execution_end', 'toolCallId': tool_id, 'toolName': 'write',
         'args': {'path': 'allowed.txt', 'content': 'ok'}, 'result': 'written', 'isError': False},
    ]


def _success(content='已完成', session_id='pi-session'):
    return {'frames': [_session(session_id), _text(content)], 'rc': 0}


def _run_pi(hub, **kwargs):
    options = dict(db=hub.db, subagent_depth=0, timeout_sec=60, model=MODEL,
                   account=hub.step, explicit_account=True)
    options.update(kwargs)
    return asyncio.run(harness.run_harness_subagent(
        'pi', '完成 Pi 任务', str(hub.workspace), permission_mode='plan', **options))


def test_account_supports_model_blocks_both_gateway_prefixes_on_native_pi(hub):
    """无绑定默认 Pi 账号不能误判支持两种网关前缀，STEP 绑定账号可支持下划线前缀。"""
    assert af.account_supports_model(hub.db, 'pi', ea.DEFAULT, 'tailai_gateway/step-5') is False
    assert af.account_supports_model(hub.db, 'pi', ea.DEFAULT, 'tailai-gateway/step-5') is False
    assert af.account_supports_model(hub.db, 'pi', hub.step, MODEL) is True


def test_gateway_account_lookup_skips_stale_provider_and_prefers_active(hub):
    """反查时跳过已删除渠道，并在多个有效匹配账号中优先返回活跃账号。"""
    other = gb.bind_cli(hub.db, dict(engine='pi', provider_id=gb.bindings(hub.db)['pi'][hub.step]['provider_id'],
                                     name='OTHER', model='step-5', activate=False))
    stale = 'b' * 32
    bindings = gb.bindings(hub.db)
    bindings['pi'][stale] = {'provider_id': 'deleted-provider', 'model': 'step-5', 'models': ['step-5']}
    hub.db.set_setting(gb.BINDINGS, bindings)
    items = [
        {'id': ea.DEFAULT, 'name': '默认 Pi'},
        {'id': other, 'name': 'OTHER'},
        {'id': stale, 'name': 'STALE'},
        {'id': hub.step, 'name': 'STEP'},
    ]
    hub.db.set_setting(ea.INDEX, {'pi': {'active': hub.step, 'items': items}})
    assert harness._resolve_gateway_model_account(hub.db, 'pi', MODEL, ea.DEFAULT) == hub.step
    # 没有活跃匹配项时，严格返回账号索引中首个有效匹配项。
    hub.db.set_setting(ea.INDEX, {'pi': {'active': ea.DEFAULT, 'items': items}})
    assert harness._resolve_gateway_model_account(hub.db, 'pi', MODEL, ea.DEFAULT) == other
    assert harness._resolve_gateway_model_account(hub.db, 'codex', MODEL, ea.DEFAULT) == ea.DEFAULT


def test_default_pi_gateway_model_auto_routes_to_step(hub, monkeypatch):
    """默认 active=default 且偏好账号为空时，配置解析与实际执行都落到 STEP。"""
    config = harness.resolve_default_subagent_config(hub.db, model=MODEL)
    assert config['account'] == hub.step
    calls = _install_spawner(monkeypatch, [_success()])
    result = asyncio.run(harness.run_harness_subagent(
        'pi', '执行网关任务', str(hub.workspace), permission_mode='plan', model=MODEL,
        effort='high', timeout_sec=60, db=hub.db, subagent_depth=0,
    ))
    assert result['ok'], result
    assert result['account'] == hub.step
    assert calls[0]['home'] == str(ea.home('pi', hub.step, hub.home))
    assert calls[0]['cmd'][calls[0]['cmd'].index('--model') + 1] == MODEL
    # 仅本单绑定账号目录，不擅自改写全局激活账号。
    assert ea.active(hub.db, 'pi') == ea.DEFAULT


def test_explicit_pi_account_is_not_overridden_by_gateway_lookup(hub, monkeypatch):
    """显式指定 default 时，即使模型是网关模型也不能自动改派 STEP。"""
    calls = _install_spawner(monkeypatch, [_success()])
    result = asyncio.run(harness.run_harness_subagent(
        'pi', '显式账号任务', str(hub.workspace), permission_mode='plan', model=MODEL,
        effort='high', timeout_sec=60, db=hub.db, subagent_depth=0,
        account=ea.DEFAULT, explicit_account=True,
    ))
    assert result['ok'], result
    assert result['account'] == ea.DEFAULT
    assert calls[0]['home'] == str(hub.home)


def test_locked_pi_account_keeps_priority_over_gateway_lookup(hub):
    """手动锁定账号仍优先于网关模型反查。"""
    prefs = hub.db.get_setting('ui_prefs')
    prefs[af.SUBAGENT_ACCOUNT_LOCKS_PREF_KEY] = {'pi': ea.DEFAULT}
    hub.db.set_setting('ui_prefs', prefs)
    config = harness.resolve_default_subagent_config(hub.db, model=MODEL)
    assert config['account'] == ea.DEFAULT


def test_resumed_task_blind_review_inherits_step_account(hub, monkeypatch):
    """续跑继承 STEP 后，清空 resume_run_id 的只读盲审仍使用 STEP。"""
    calls = _install_spawner(monkeypatch, [
        _success('首轮完成'),
        _success('续跑完成', session_id='pi-resumed'),
        _success('只读核验通过。\n验收结论：通过', session_id='pi-review'),
    ])
    first = asyncio.run(harness.run_harness_subagent(
        'pi', '首轮任务', str(hub.workspace), permission_mode='auto', model=MODEL,
        effort='high', timeout_sec=60, db=hub.db, subagent_depth=0,
    ))
    assert first['ok'] and first['account'] == hub.step
    resumed = asyncio.run(harness.run_harness_subagent(
        '', '继续任务', str(hub.workspace), permission_mode='auto', resume_run_id=first['run_id'],
        acceptance='确认账号未掉回 default', timeout_sec=60, db=hub.db, subagent_depth=0,
    ))
    assert resumed['ok'], resumed
    assert resumed['account'] == hub.step
    assert len(calls) == 3
    step_home = str(ea.home('pi', hub.step, hub.home))
    assert [call['home'] for call in calls] == [step_home, step_home, step_home]
    review_run_id = resumed['acceptance_gate']['review_run_ids'][0]
    review_row = hub.db.get_subagent_run(review_run_id)
    assert review_row['resumed_from_run_id'] == ''
    assert review_row['stage_metrics']['account_id'] == hub.step


@pytest.mark.parametrize('effort,blob,expected', [
    (' MAX ', MAX_ERROR, True),
    ('max', "reasoning_effort: unsupported value 'max'", True),
    ('xhigh', MAX_ERROR, False),
    ('max', 'ordinary 400 error', False),
])
def test_pi_max_error_predicate(effort, blob, expected):
    assert harness._is_pi_reasoning_effort_max_error(blob, effort) is expected


def test_pi_transient_routing_predicate():
    assert harness._is_pi_transient_routing_400(ROUTING_ERROR.upper()) is True
    assert harness._is_pi_transient_routing_400(
        'Function tools with reasoning_effort are not supported') is False
    assert harness._is_pi_transient_routing_400('/v1/chat/completions returned 400') is False


def test_pi_max_downgrade_retries_from_step_zero(hub, monkeypatch):
    """第 0 步即失败时丢弃失败会话，以 xhigh 从头重跑成功。"""
    calls = _install_spawner(monkeypatch, [
        {'stderr': MAX_ERROR, 'rc': 1},
        _success('降档后完成', session_id='pi-new-session'),
    ])
    result = _run_pi(hub, effort='max')
    assert result['ok'], result
    assert result['effort'] == 'xhigh'
    assert [call['effort'] for call in calls] == ['max', 'xhigh']
    assert calls[0]['session'] != calls[1]['session']
    assert '已自动降档为 xhigh' not in calls[1]['prompt']
    assert '上游不支持 max 已自动降档为 xhigh 重试' in result['routing_reason']
    assert hub.accumulators[0].requested_effort == 'xhigh'
    assert hub.accumulators[0].errors == []


def test_pi_max_downgrade_resumes_progress_after_tools(hub, monkeypatch):
    """多步工具后失败时沿用原会话和已保留的工具、遥测进度。"""
    progress = [
        _session('pi-progress'),
        *_tool('tool-1'),
        *_tool('tool-2'),
        _text('已完成后半步。', usage={'input': 10, 'output': 2, 'cacheRead': 1}),
    ]
    calls = _install_spawner(monkeypatch, [
        {'frames': progress, 'stderr': MAX_ERROR, 'rc': 1},
        _success('继续后完成', session_id='pi-progress'),
    ])
    result = _run_pi(hub, effort='max')
    assert result['ok'], result
    assert [call['effort'] for call in calls] == ['max', 'xhigh']
    assert calls[1]['session'] == 'pi-progress'
    assert '已自动降档为 xhigh' in calls[1]['prompt']
    assert '从当前进度继续' in calls[1]['prompt']
    assert result['tool_count'] == 2
    assert len(hub.accumulators[0].tool_events) == 2
    assert hub.accumulators[0].input_tokens == 11
    assert hub.accumulators[0].cached_tokens == 1
    assert hub.accumulators[0].output_tokens == 2


def test_pi_max_downgrade_happens_at_most_once(hub, monkeypatch):
    """第二次 max 拒绝必须原样失败，不能继续降档或无限重跑。"""
    calls = _install_spawner(monkeypatch, [
        {'stderr': MAX_ERROR, 'rc': 1},
        {'stderr': MAX_ERROR, 'rc': 1},
    ])
    result = _run_pi(hub, effort='max')
    assert result['ok'] is False
    assert len(calls) == 2
    assert [call['effort'] for call in calls] == ['max', 'xhigh']
    assert result['routing_reason'].count('上游不支持 max 已自动降档为 xhigh 重试') == 1


def test_pi_transient_routing_400_backs_off_and_resumes_once(hub, monkeypatch):
    """混池路由 400 退避后沿用会话与工具进度重试成功。"""
    monkeypatch.setattr(harness, '_PI_ROUTING_400_RETRY_DELAY', 0)
    sleep = AsyncMock()
    monkeypatch.setattr(harness.asyncio, 'sleep', sleep)
    progress = [_session('pi-routing-progress'), *_tool(), _text('路由失败前进度。')]
    calls = _install_spawner(monkeypatch, [
        {'frames': progress, 'stderr': ROUTING_ERROR, 'rc': 1},
        _success('路由重试完成', session_id='pi-routing-progress'),
    ])
    result = _run_pi(hub, effort='high')
    assert result['ok'], result
    assert len(calls) == 2
    assert [call['effort'] for call in calls] == ['high', 'high']
    assert calls[1]['session'] == 'pi-routing-progress'
    assert '上游路由异常已自动重试' in calls[1]['prompt']
    assert '上游路由异常已自动重试' in result['routing_reason']
    assert result['tool_count'] == 1
    sleep.assert_awaited_once_with(0)


def test_pi_transient_routing_400_retries_at_most_once(hub, monkeypatch):
    """第二次路由 400 必须失败收尾，不能再次退避重试。"""
    monkeypatch.setattr(harness, '_PI_ROUTING_400_RETRY_DELAY', 0)
    sleep = AsyncMock()
    monkeypatch.setattr(harness.asyncio, 'sleep', sleep)
    calls = _install_spawner(monkeypatch, [
        {'stderr': ROUTING_ERROR, 'rc': 1},
        {'stderr': ROUTING_ERROR, 'rc': 1},
    ])
    result = _run_pi(hub, effort='high')
    assert result['ok'] is False
    assert len(calls) == 2
    assert result['routing_reason'].count('上游路由异常已自动重试') == 1
    sleep.assert_awaited_once_with(0)
