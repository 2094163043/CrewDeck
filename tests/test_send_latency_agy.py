"""AGY 连接池、同配置续聊与提示词提交状态的专项回归测试。"""
import asyncio
from functools import wraps
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from modules import agy_acp_server as agy
from modules.cli_runners import StreamTurnAccumulator
from modules.turn_control import TurnControl


def async_test(test):
    # 沿用现有 AGY 测试的同步包装，避免依赖未安装的 asyncio 插件。
    @wraps(test)
    def run(*args, **kwargs):
        asyncio.run(test(*args, **kwargs))
    return run


def _connection(permission='auto'):
    # 绕过真实子进程构造，只验证会话绑定发出的 RPC 序列。
    conn = object.__new__(agy._AgyConnection)
    conn.permission = permission
    conn.capabilities = {}
    conn.session_id = None
    conn.config_options = {}
    conn._applied_mode = None
    conn._applied_model = None
    conn._applied_effort = None
    conn.slash_key = None
    conn.available_commands = []

    async def call(method, **params):
        if method == 'initialize':
            return {'protocolVersion': 1}
        if method in ('session/new', 'session/resume'):
            return dict(sessionId=params.get('sessionId') or 'session-1', configOptions=[
                dict(id='model', category='model', options=[dict(value='model-a'), dict(value='model-b')]),
                dict(id='thought_level', category='thoughtLevel'),
            ])
        return {}

    conn.call = AsyncMock(side_effect=call)
    return conn


def test_pool_capacity_and_compact_override_are_preserved():
    assert agy._POOL_MAX_IDLE >= 8
    assert agy._POOL_IDLE_SECONDS >= 300.0
    assert 'AGY_CLI_AUTO_COMPACT_OVERRIDE' in agy._POOL_ENV_KEYS


@pytest.mark.parametrize(('permission', 'model', 'effort', 'expected'), [
    ('auto', 'model-a', 'high', [('session/set_mode', dict(modeId='auto'))]),
    ('plan', 'model-a', 'high', [('session/set_mode', dict(modeId='plan'))]),
    ('auto', 'model-b', 'high', [
        ('session/set_mode', dict(modeId='auto')),
        ('session/set_config_option', dict(configId='model', value='model-b')),
        ('session/set_config_option', dict(configId='thought_level', value='high')),
    ]),
    ('auto', 'model-a', 'xhigh', [
        ('session/set_mode', dict(modeId='auto')),
        ('session/set_config_option', dict(configId='thought_level', value='xhigh')),
    ]),
])
@async_test
async def test_same_resume_skips_unchanged_rpc_and_applies_only_changes(permission, model, effort, expected):
    conn = _connection()
    await conn.bind('/workspace', None, 'model-a', 'high')
    conn.call.reset_mock()

    conn.permission = permission
    await conn.bind('/workspace', 'session-1', model, effort)

    calls = []
    for item in conn.call.await_args_list:
        params = dict(item.kwargs)
        params.pop('sessionId', None)
        calls.append((item.args[0], params))
    assert calls == expected


@async_test
async def test_model_switch_invalidates_effort_even_when_effort_is_unchanged():
    conn = _connection()
    await conn.bind('/workspace', None, 'model-a', 'high')
    conn.call.reset_mock()

    # 不在初始 options 中的模型走 set_model，切换后仍须重新应用思考深度。
    await conn.bind('/workspace', 'session-1', 'model-c', 'high')

    assert [item.args[0] for item in conn.call.await_args_list] == [
        'session/set_mode', 'session/set_model', 'session/set_config_option']
    assert conn.call.await_args_list[1].kwargs == dict(sessionId='session-1', modelId='model-c')
    assert conn.call.await_args_list[2].kwargs['configId'] == 'thought_level'
    assert conn.call.await_args_list[2].kwargs['value'] == 'high'


@async_test
async def test_fixed_model_does_not_apply_thought_effort():
    conn = _connection()
    await conn.bind('/workspace', None, 'model-a-high', 'xhigh')
    assert [item.args[0] for item in conn.call.await_args_list] == [
        'session/new', 'session/set_mode', 'session/set_model']
    assert conn._applied_model == 'model-a-high'
    assert conn._applied_effort is None


def test_prompt_dispatched_keeps_connecting_phase_and_enters_telemetry():
    acc = StreamTurnAccumulator('agy')
    acc.mark_prompt_dispatched()
    assert acc.prompt_dispatched is True
    assert acc.current_phase() == 'connecting'
    metrics = acc.build_telemetry(model='model-a', user_prompt='问题', final_prompt='问题', duration_ms=10)
    assert metrics['prompt_dispatched'] is True
    assert metrics['current_phase'] == 'connecting'


@async_test
async def test_agy_first_progress_after_bind_has_prompt_dispatched(monkeypatch, tmp_path):
    conn = _connection()
    proc = SimpleNamespace(returncode=None)

    async def spawn(*args, **kwargs):
        return conn

    async def close():
        proc.returncode = 0

    async def run_prompt(*args, **kwargs):
        return 0, ''

    conn.proc = proc
    conn._closed = False
    conn._write_error = None
    conn.aclose = close
    monkeypatch.setattr(agy._AgyConnection, 'spawn', spawn)
    monkeypatch.setattr(agy, '_run_prompt', run_prompt)
    snapshots = []
    acc = StreamTurnAccumulator('agy')

    async def run():
        async with asyncio.timeout(2):
            return await agy.run_agy_acp_server(
                binary='agy', env={'HOME': str(tmp_path)}, preexec=None,
                workspace=str(tmp_path), prompt='问题', model='model-a', effort='high',
                permission='auto', resume=None, attachments=[],
                control=TurnControl('turn', 'agy-acp', lambda _: None), acc=acc,
                progress=lambda: snapshots.append(acc.build_telemetry(
                    model='model-a', user_prompt='问题', final_prompt='问题', duration_ms=10)),
                register=lambda _: None, reuse_pool=False,
            )

    acc, rc, error = await run()
    assert rc == 0 and not error
    assert snapshots[0]['prompt_dispatched'] is True
    assert snapshots[0]['current_phase'] == 'connecting'
    assert [item.args[0] for item in conn.call.await_args_list] == [
        'initialize', 'session/new', 'session/set_mode',
        'session/set_config_option', 'session/set_config_option']
