"""阶段二子单 C：WorkBuddy ACP 常驻实测适配器专项测试。

覆盖同对话两轮同 PID 复用与逐段流式、plan 拒写、S4 池键哈希、S5 安全停止、
握手/斜杠回退 one-shot 与 close_cli_pools 关闭池；同时确认未安装的 Claude/GLM
保持 one-shot。
"""
import asyncio
import json
import os
import signal
import sys
import time
import uuid
from functools import wraps
from pathlib import Path
from types import SimpleNamespace

import pytest

from modules import acp_runtime as runtime
from modules import cli_runners as cli
from modules import config as hub_config
from modules import turn_control, workbuddy_acp_server
from modules.cli_runners import StreamTurnAccumulator
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.turn_control import TurnControl


def async_test(test):
    @wraps(test)
    def run(*args, **kwargs):
        async def scenario():
            async with asyncio.timeout(30):
                await test(*args, **kwargs)
        asyncio.run(scenario())
    return run


FAKE_WORKBUDDY = r'''
import asyncio, json, os, subprocess, sys
from pathlib import Path

trace_path = os.environ.get('WORKBUDDY_FAKE_TRACE', '')
mode = os.environ.get('WORKBUDDY_FAKE_PROMPT_MODE', 'normal')
chunks = (os.environ.get('WORKBUDDY_FAKE_CHUNKS') or '第一段|第二段|第三段').split('|')
permission = os.environ.get('WORKBUDDY_FAKE_PERMISSION') == '1'
fail_init = os.environ.get('WORKBUDDY_FAKE_FAIL_INIT') == '1'
empty = os.environ.get('WORKBUDDY_FAKE_EMPTY') == '1'
empty_once_path = os.environ.get('WORKBUDDY_FAKE_EMPTY_ONCE', '')
steer_mode = os.environ.get('WORKBUDDY_FAKE_STEER') == '1'
session = ''
config = dict(
    sessionId=session,
    modes=dict(availableModes=[
        dict(id='default', name='Always Ask'),
        dict(id='plan', name='Plan'),
        dict(id='auto', name='Auto'),
    ], currentModeId='default'),
    configOptions=[
        dict(id='mode', category='mode', type='select', currentValue='bypassPermissions',
             options=[dict(value='default', name='Always Ask'), dict(value='plan', name='Plan'),
                      dict(value='auto', name='Auto'),
                      dict(value='bypassPermissions', name='Bypass Permissions')]),
        dict(id='model', category='model', type='select', currentValue='default-model',
             options=[dict(value='default-model', name='Auto'), dict(value='fast-model', name='Fast')]),
        dict(id='thought_level', category='thought_level', type='select', currentValue='enabled',
             options=[dict(value='disabled', name='Off'), dict(value='low', name='Low'),
                      dict(value='medium', name='Medium'), dict(value='high', name='High'),
                      dict(value='enabled', name='Enabled')]),
    ],
)

def trace(**value):
    if not trace_path:
        return
    with Path(trace_path).open('a') as stream:
        stream.write(json.dumps(dict(pid=os.getpid(), **value), ensure_ascii=False) + '\n')
        stream.flush()

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()

def config_state():
    state = dict(config)
    state['sessionId'] = session
    return state

async def main():
    global session
    trace(event='start', argv=sys.argv)
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    protocol = asyncio.StreamReaderProtocol(reader)
    await loop.connect_read_pipe(lambda: protocol, sys.stdin)
    cancel_event = asyncio.Event()
    response_future = None
    prompt_task = None
    prompt_count = 0
    active_key = None
    steer_event = asyncio.Event()

    async def run_prompt(key, params):
        nonlocal response_future, prompt_count, active_key
        blocks = params.get('prompt') or []
        text = blocks[0].get('text') if blocks and isinstance(blocks[0], dict) else ''
        trace(event='prompt', text=text, session=session)
        if permission:
            fut = loop.create_future()
            response_future = fut
            emit(dict(jsonrpc='2.0', id=9001, method='session/request_permission', params=dict(
                sessionId=session, toolCall=dict(title='Write file', kind='edit'),
                options=[dict(optionId='allow_always', kind='allow_always', name='Always Allow'),
                         dict(optionId='allow', kind='allow_once', name='Allow'),
                         dict(optionId='reject_and_exit_plan', kind='reject_once', name='Exit plan mode'),
                         dict(optionId='reject', kind='reject_once', name='Reject')])))
            try:
                response = await asyncio.wait_for(fut, 10)
            except asyncio.TimeoutError:
                response = None
            trace(event='permission_response', response=response)
        if empty or 'EMPTY' in text:
            if not empty_once_path or not Path(empty_once_path).exists():
                if empty_once_path:
                    Path(empty_once_path).write_text('used')
                trace(event='empty_turn')
                # 仅带 usage_update 的空 end_turn 仍应被判定为空回合。
                emit(dict(jsonrpc='2.0', method='session/update', params=dict(
                    sessionId=session, update=dict(sessionUpdate='usage_update', used=10, size=100))))
                emit(dict(jsonrpc='2.0', id=key, result=dict(stopReason='end_turn')))
                return
        if steer_mode:
            prompt_count += 1
            if prompt_count == 1:
                active_key = key
                emit(dict(jsonrpc='2.0', method='session/update', params=dict(
                    sessionId=session, update=dict(sessionUpdate='agent_message_chunk',
                                                   content=dict(type='text', text='第一段')))))
                await steer_event.wait()
                return
            emit(dict(jsonrpc='2.0', id=active_key, result=dict(stopReason='end_turn')))
            emit(dict(jsonrpc='2.0', method='session/update', params=dict(
                sessionId=session, update=dict(sessionUpdate='agent_message_chunk',
                                               content=dict(type='text', text='追加已送达')))))
            emit(dict(jsonrpc='2.0', id=key, result=dict(stopReason='end_turn')))
            steer_event.set()
            return
        if 'HANG' in text:
            if os.environ.get('WORKBUDDY_FAKE_CHILD') == '1':
                child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
                trace(event='child', child_pid=child.pid)
            while True:
                await asyncio.sleep(60)
        if mode == 'hang_cancel' or os.environ.get('WORKBUDDY_FAKE_HANG_CANCEL') == '1':
            trace(event='prompt_hanging')
            try:
                await asyncio.wait_for(cancel_event.wait(), 60)
            except asyncio.TimeoutError:
                pass
            trace(event='prompt_cancelled_reply')
            emit(dict(jsonrpc='2.0', id=key, result=dict(stopReason='cancelled')))
            return
        emit(dict(jsonrpc='2.0', method='session/update', params=dict(
            sessionId=session, update=dict(sessionUpdate='agent_thought_chunk',
                                           content=dict(type='text', text='思考中')))))
        for piece in chunks:
            emit(dict(jsonrpc='2.0', method='session/update', params=dict(
                sessionId=session, update=dict(sessionUpdate='agent_message_chunk',
                                               content=dict(type='text', text=piece)))))
            await asyncio.sleep(0.01)
        emit(dict(jsonrpc='2.0', method='session/update', params=dict(
            sessionId=session, update=dict(sessionUpdate='usage_update', used=1234, size=250000))))
        emit(dict(jsonrpc='2.0', id=key, result=dict(stopReason='end_turn')))

    while True:
        line = await reader.readline()
        if not line:
            break
        frame = json.loads(line)
        key, method = frame.get('id'), frame.get('method')
        params = frame.get('params') or {}
        if method is None:
            if response_future is not None and not response_future.done() and key == 9001:
                response_future.set_result(frame.get('result'))
            continue
        trace(method=method, params={k: v for k, v in params.items() if k != 'prompt'})
        if method == 'initialize':
            if fail_init:
                emit(dict(jsonrpc='2.0', id=key, error=dict(code=-32000, message='握手失败')))
            else:
                emit(dict(jsonrpc='2.0', id=key, result=dict(
                    protocolVersion=1,
                    agentCapabilities=dict(loadSession=True, promptCapabilities=dict(image=True)))))
        elif method == 'session/new':
            session = 'fake-wb-session-1'
            emit(dict(jsonrpc='2.0', id=key, result=config_state()))
        elif method == 'session/resume':
            emit(dict(jsonrpc='2.0', id=key, error=dict(code=-32601, message='unsupported')))
        elif method == 'session/load':
            session = params.get('sessionId') or session
            state = config_state()
            state.pop('sessionId', None)
            emit(dict(jsonrpc='2.0', id=key, result=state))
        elif method == 'session/close':
            emit(dict(jsonrpc='2.0', id=key, result={}))
        elif method == 'session/set_mode':
            for item in config['configOptions']:
                if item['id'] == 'mode':
                    item['currentValue'] = params.get('modeId')
            config['modes']['currentModeId'] = params.get('modeId')
            emit(dict(jsonrpc='2.0', id=key, result={}))
        elif method == 'session/set_model':
            for item in config['configOptions']:
                if item['id'] == 'model':
                    item['currentValue'] = params.get('modelId')
            emit(dict(jsonrpc='2.0', id=key, result=dict(modelId=params.get('modelId'))))
        elif method == 'session/set_config_option':
            for item in config['configOptions']:
                if item['id'] == params.get('configId'):
                    item['currentValue'] = params.get('value')
            emit(dict(jsonrpc='2.0', id=key, result=dict(configOptions=config['configOptions'])))
        elif method == 'session/prompt':
            cancel_event = asyncio.Event()
            prompt_task = asyncio.create_task(run_prompt(key, params))
        elif method == 'session/cancel':
            trace(event='cancel', session=params.get('sessionId'))
            cancel_event.set()
        else:
            emit(dict(jsonrpc='2.0', id=key, result={}))

asyncio.run(main())
'''


def _install_fake_workbuddy(tmp_path):
    binary = tmp_path / 'fake-workbuddy'
    binary.write_text(f'#!{sys.executable}\n' + FAKE_WORKBUDDY)
    binary.chmod(0o700)
    return binary


def _read_trace(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


async def _wait_trace(path, predicate, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = _read_trace(path)
        if predicate(rows):
            return rows
        await asyncio.sleep(0.03)
    return _read_trace(path)


async def _wait_gone(pid, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            return False
        await asyncio.sleep(0.03)
    return False


async def _close_pools():
    try:
        await workbuddy_acp_server.close_workbuddy_pool()
    except Exception:
        pass
    runtime.POOL_COORDINATOR.reset()


@pytest.fixture(autouse=True)
def _reset_pool_state():
    runtime.set_pool_draining(False)
    yield
    runtime.set_pool_draining(False)


# ---------------------------------------------------------------------------
# 同对话两轮同 PID 复用与逐段流式输出
# ---------------------------------------------------------------------------

@async_test
async def test_two_turns_same_thread_reuse_pid_and_stream_chunks(tmp_path):
    await _close_pools()
    binary = _install_fake_workbuddy(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    env = {'HOME': str(tmp_path), 'WORKBUDDY_FAKE_TRACE': str(trace),
           'TAILAI_THREAD_ID': 'thread-wb-reuse', 'TAILAI_TURN_TOKEN': 'tok-wb-1'}
    pids = []
    snapshots = []
    try:
        acc1 = StreamTurnAccumulator('workbuddy')
        progress = lambda: snapshots.append(acc1.content)
        _, rc1, err1 = await workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            prompt='第一轮', model='fast-model', effort='low', permission='auto', resume=None,
            attachments=[], control=TurnControl('wb-r-1', 'workbuddy-acp', lambda _: None),
            acc=acc1, progress=progress, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True, account_key='acct-wb', site='China')
        assert rc1 == 0, err1
        assert acc1.session_id == 'fake-wb-session-1'
        assert acc1.content == '第一段第二段第三段'
        assert acc1.thinking == '思考中'
        assert acc1.context_window == 250000
        assert '第一段' in snapshots and '第一段第二段' in snapshots
        assert snapshots.index('第一段') < snapshots.index('第一段第二段') < snapshots.index('第一段第二段第三段')

        env2 = dict(env, TAILAI_TURN_TOKEN='tok-wb-2')
        acc2 = StreamTurnAccumulator('workbuddy')
        _, rc2, err2 = await workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=env2, preexec=None, workspace=str(workspace),
            prompt='第二轮', model='fast-model', effort='low', permission='auto',
            resume=acc1.session_id, attachments=[],
            control=TurnControl('wb-r-2', 'workbuddy-acp', lambda _: None),
            acc=acc2, progress=lambda: None, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True, account_key='acct-wb', site='China')
        assert rc2 == 0, err2
        assert acc2.content == '第一段第二段第三段'
        assert len(pids) == 2 and pids[0] == pids[1]
        rows = _read_trace(trace)
        assert len([row for row in rows if row.get('method') == 'initialize']) == 1
        assert len([row for row in rows if row.get('event') == 'prompt']) == 2
        config_sets = [row['params'] for row in rows if row.get('method') == 'session/set_config_option']
        assert any(item.get('configId') == 'model' and item.get('value') == 'fast-model' for item in config_sets)
        assert any(item.get('configId') == 'thought_level' and item.get('value') == 'low' for item in config_sets)
        conn, = list(workbuddy_acp_server._POOL.entries)
        assert {'tok-wb-1', 'tok-wb-2'} <= conn.used_turn_tokens
    finally:
        await _close_pools()


# ---------------------------------------------------------------------------
# plan 模式绝不带危险权限参数，且 request_permission 拒绝写操作
# ---------------------------------------------------------------------------

@async_test
async def test_plan_mode_never_skips_permissions_and_rejects_write_requests(tmp_path):
    await _close_pools()
    binary = _install_fake_workbuddy(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    env = {'HOME': str(tmp_path), 'WORKBUDDY_FAKE_TRACE': str(trace),
           'WORKBUDDY_FAKE_PERMISSION': '1', 'TAILAI_THREAD_ID': 'thread-wb-plan'}
    try:
        acc = StreamTurnAccumulator('workbuddy')
        _, rc, error = await workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            prompt='只读检查', model='fast-model', effort='high', permission='plan',
            resume=None, attachments=[], control=TurnControl('wb-plan-1', 'workbuddy-acp', lambda _: None),
            acc=acc, progress=lambda: None, reuse_pool=True, account_key='acct', site='China')
        assert rc == 0, error
        rows = _read_trace(trace)
        start_argv = next(row['argv'] for row in rows if row.get('event') == 'start')
        assert '--acp' in start_argv
        assert '--permission-mode' in start_argv and start_argv[start_argv.index('--permission-mode') + 1] == 'plan'
        for forbidden in ('-y', '--dangerously-skip-permissions', '--auto'):
            assert forbidden not in start_argv
        assert 'bypassPermissions' not in start_argv
        mode_sets = [row['params'] for row in rows
                     if row.get('method') == 'session/set_config_option' and row['params'].get('configId') == 'mode']
        assert mode_sets and mode_sets[-1].get('value') == 'plan'
        permission_responses = [row for row in rows if row.get('event') == 'permission_response']
        assert permission_responses
        outcome = permission_responses[-1]['response']['outcome']
        assert outcome == dict(outcome='selected', optionId='reject')
        assert workbuddy_acp_server._build_argv(str(binary), str(workspace), 'plan') == [
            str(binary), '--acp', '--permission-mode', 'plan']
        auto_argv = workbuddy_acp_server._build_argv(str(binary), str(workspace), 'auto')
        assert auto_argv == [
            str(binary), '--acp', '--permission-mode', 'bypassPermissions']

        # auto 模式权限请求应选择 allow_once。
        trace2 = tmp_path / 'trace-auto.jsonl'
        env2 = dict(env, WORKBUDDY_FAKE_TRACE=str(trace2), TAILAI_THREAD_ID='thread-wb-auto')
        acc2 = StreamTurnAccumulator('workbuddy')
        _, rc2, error2 = await workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=env2, preexec=None, workspace=str(workspace),
            prompt='自动执行', model='', effort='', permission='auto', resume=None,
            attachments=[], control=TurnControl('wb-auto-1', 'workbuddy-acp', lambda _: None),
            acc=acc2, progress=lambda: None, reuse_pool=True, account_key='acct', site='China')
        assert rc2 == 0, error2
        auto_rows = _read_trace(trace2)
        auto_start = next(row['argv'] for row in auto_rows if row.get('event') == 'start')
        assert auto_start[auto_start.index('--permission-mode') + 1] == 'bypassPermissions'
        auto_mode = [row['params'] for row in auto_rows
                     if row.get('method') == 'session/set_config_option' and row['params'].get('configId') == 'mode']
        assert auto_mode and auto_mode[-1].get('value') == 'bypassPermissions'
        auto_perm = [row for row in auto_rows if row.get('event') == 'permission_response']
        assert auto_perm and auto_perm[-1]['response']['outcome'] == dict(
            outcome='selected', optionId='allow')
    finally:
        await _close_pools()


# ---------------------------------------------------------------------------
# S4：池键覆盖全部隔离字段且只存哈希
# ---------------------------------------------------------------------------

def test_pool_key_hashes_all_required_fields_without_plaintext(tmp_path):
    binary = _install_fake_workbuddy(tmp_path)
    workspace = tmp_path / 'workspace-secret'
    workspace.mkdir()
    workspace_link = tmp_path / 'workspace-link'
    workspace_link.symlink_to(workspace)
    secret_proxy = 'http://route_user:proxy-secret-pw@127.0.0.1:18891'
    secret_token = 'sk-REDACTED'
    env = {
        'HOME': str(tmp_path / 'home-secret'),
        'XDG_CONFIG_HOME': str(tmp_path / 'xdg-config-secret'),
        'XDG_DATA_HOME': str(tmp_path / 'xdg-data-secret'),
        'XDG_CACHE_HOME': str(tmp_path / 'xdg-cache-secret'),
        'XDG_STATE_HOME': str(tmp_path / 'xdg-state-secret'),
        'TAILAI_ENGINE_ACCOUNTS': 'acct-secret-payload',
        'TAILAI_DEFAULT_SUBAGENT_ACCOUNT': 'subagent-secret',
        'TAILAI_GATEWAY_REV': 'rev-secret-1',
        'HTTP_PROXY': secret_proxy, 'HTTPS_PROXY': secret_proxy,
        'ALL_PROXY': secret_proxy, 'NO_PROXY': 'localhost',
        'http_proxy': secret_proxy, 'https_proxy': secret_proxy,
        'all_proxy': secret_proxy, 'no_proxy': 'localhost',
        'CLAUDE_CONFIG_DIR': str(tmp_path / 'claude-config-secret'),
        'ANTHROPIC_BASE_URL': 'https://anthropic-secret.example',
        'ANTHROPIC_AUTH_TOKEN': secret_token,
        'CODEBUDDY_CONFIG_DIR': str(tmp_path / 'codebuddy-config-secret'),
        'WORKBUDDY_CONFIG_DIR': str(tmp_path / 'workbuddy-config-secret'),
    }
    required_env = {
        'HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
        'TAILAI_ENGINE_ACCOUNTS', 'TAILAI_DEFAULT_SUBAGENT_ACCOUNT', 'TAILAI_GATEWAY_REV',
        'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
        'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
        'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN',
        'CODEBUDDY_CONFIG_DIR', 'WORKBUDDY_CONFIG_DIR',
    }
    assert required_env <= set(workbuddy_acp_server._POOL_ENV_KEYS)
    argv = [str(binary), '--acp']
    kwargs = dict(thread_id='thread-1', site='China', argv=argv)
    key = workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret', env, **kwargs)
    assert isinstance(key, str) and len(key) == 64
    assert all(char in '0123456789abcdef' for char in key)
    leaked_values = (
        str(binary), str(workspace), 'account-secret', secret_proxy, 'proxy-secret-pw',
        secret_token, 'acct-secret-payload', 'rev-secret-1', str(env['CLAUDE_CONFIG_DIR']),
        env['ANTHROPIC_BASE_URL'], str(env['CODEBUDDY_CONFIG_DIR']),
        str(env['WORKBUDDY_CONFIG_DIR']), str(env['HOME']), str(env['XDG_CONFIG_HOME']),
    )
    for leaked in leaked_values:
        assert leaked not in key
    # resolve 后的 workspace 等价，不同路径不同。
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace_link), 'auto', 'account-secret', env, **kwargs) == key
    other_ws = tmp_path / 'other-workspace'
    other_ws.mkdir()
    assert workbuddy_acp_server._pool_key(
        str(binary), str(other_ws), 'auto', 'account-secret', env, **kwargs) != key
    # 权限、账号、站点、thread_id、env、argv、binary mtime 均改变池键。
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'plan', 'account-secret', env, **kwargs) != key
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'other-account', env, **kwargs) != key
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret', env,
        thread_id='thread-1', site='International', argv=argv) != key
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret', env,
        thread_id='thread-2', site='China', argv=argv) != key
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret',
        dict(env, CLAUDE_CONFIG_DIR=str(tmp_path / 'claude-other')), **kwargs) != key
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret',
        dict(env, ANTHROPIC_BASE_URL='https://anthropic-other.example'), **kwargs) != key
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret',
        dict(env, ANTHROPIC_AUTH_TOKEN='sk-anthropic-other'), **kwargs) != key
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret',
        dict(env, HTTPS_PROXY='http://route_user:other-secret@127.0.0.1:18891'), **kwargs) != key
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret', env,
        thread_id='thread-1', site='China', argv=[str(binary), '--acp', '--permission-mode', 'plan']) != key
    stat = binary.stat()
    os.utime(binary, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000))
    assert workbuddy_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret', env, **kwargs) != key


# ---------------------------------------------------------------------------
# S5：停止后无残留可复用；有残留整组强杀并覆盖历史 turn token
# ---------------------------------------------------------------------------

@async_test
async def test_stop_without_residual_keeps_reusable_connection(tmp_path):
    await _close_pools()
    binary = _install_fake_workbuddy(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    token = 'tok-wb-safe-' + uuid.uuid4().hex
    env = {'HOME': str(tmp_path), 'WORKBUDDY_FAKE_TRACE': str(trace),
           'WORKBUDDY_FAKE_PROMPT_MODE': 'hang_cancel',
           'TAILAI_THREAD_ID': 'thread-wb-stop-safe', 'TAILAI_TURN_TOKEN': token}
    pids = []
    stop_event = asyncio.Event()
    try:
        acc = StreamTurnAccumulator('workbuddy')
        task = asyncio.create_task(workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            prompt='长任务', model='', effort='', permission='auto', resume=None,
            attachments=[], control=TurnControl('wb-s-1', 'workbuddy-acp', lambda _: None),
            acc=acc, progress=lambda: None, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True, stop_event=stop_event, account_key='acct', site='China'))
        rows = await _wait_trace(trace, lambda items: any(
            row.get('method') == 'session/prompt' for row in items))
        assert any(row.get('method') == 'session/prompt' for row in rows)
        stop_event.set()
        _, rc, error = await asyncio.wait_for(task, 8)
        assert rc == 130 and error == '本轮已取消'
        rows = _read_trace(trace)
        assert any(row.get('method') == 'session/cancel' for row in rows)
        conn, = list(workbuddy_acp_server._POOL.entries)
        assert conn._stop_reusable is True and conn.reusable is True
        assert conn.proc.returncode is None
        assert conn.proc.pid == pids[0]
    finally:
        await _close_pools()


@async_test
async def test_stop_with_residual_kills_group_and_scans_historical_tokens(tmp_path):
    await _close_pools()
    binary = _install_fake_workbuddy(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    token1 = 'tok-wb-hist-1-' + uuid.uuid4().hex
    token2 = 'tok-wb-hist-2-' + uuid.uuid4().hex
    base_env = {'HOME': str(tmp_path), 'WORKBUDDY_FAKE_TRACE': str(trace),
                'WORKBUDDY_FAKE_CHILD': '1', 'TAILAI_THREAD_ID': 'thread-wb-stop-residual',
                'TAILAI_TURN_TOKEN': token1}
    env2 = dict(base_env, TAILAI_TURN_TOKEN=token2)
    pids = []
    residual = await asyncio.create_subprocess_exec(
        sys.executable, '-c', 'import time; time.sleep(60)',
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, start_new_session=True,
        env=dict(os.environ, TAILAI_TURN_TOKEN=token1))
    stop_event = asyncio.Event()
    try:
        acc1 = StreamTurnAccumulator('workbuddy')
        _, rc1, err1 = await workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=base_env, preexec=None, workspace=str(workspace),
            prompt='第一轮普通对话', model='', effort='', permission='auto', resume=None,
            attachments=[], control=TurnControl('wb-sr-1', 'workbuddy-acp', lambda _: None),
            acc=acc1, progress=lambda: None, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True, account_key='acct', site='China')
        assert rc1 == 0, err1
        assert residual.pid in runtime.scan_turn_token_pids({token1}, exclude=set())

        acc2 = StreamTurnAccumulator('workbuddy')
        task = asyncio.create_task(workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=env2, preexec=None, workspace=str(workspace),
            prompt='HANG 长任务', model='', effort='', permission='auto',
            resume=acc1.session_id, attachments=[],
            control=TurnControl('wb-sr-2', 'workbuddy-acp', lambda _: None),
            acc=acc2, progress=lambda: None, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True, stop_event=stop_event, account_key='acct', site='China'))
        rows = await _wait_trace(trace, lambda items: any(
            row.get('event') == 'child' for row in items))
        assert any(row.get('event') == 'child' for row in rows)
        child_pid = next(row['child_pid'] for row in rows if row.get('event') == 'child')
        stop_event.set()
        _, rc, error = await asyncio.wait_for(task, 12)
        assert rc == 130
        assert not workbuddy_acp_server._POOL.entries
        assert await _wait_gone(pids[0])
        assert await _wait_gone(child_pid)
        assert await _wait_gone(residual.pid)
        await asyncio.wait_for(residual.wait(), 3)
        assert residual.returncode is not None
    finally:
        if residual.returncode is None:
            try:
                residual.kill()
            except ProcessLookupError:
                pass
            await residual.wait()
        await _close_pools()


# ---------------------------------------------------------------------------
# 握手失败回退 one-shot；斜杠/压缩回退 one-shot
# ---------------------------------------------------------------------------

def _install_fallback_manager(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'hub.db')
    manager = cli.ThreadRunManager(db, LocalExitProxyRouter())
    ws = tmp_path / 'ws'
    ws.mkdir()
    thread = db.create_thread(workspace_dir=str(ws))
    monkeypatch.setattr(cli, '_main_account', lambda *_: 'default')
    monkeypatch.setattr(cli, '_resolve_default_subagent_config', lambda *a, **kw: dict(
        harness='codex', model='gpt-6.2-astra', effort='high', account='', timeout=600, review_rounds=2))
    monkeypatch.setattr(cli.gb, 'provider_for_engine', lambda *_: None)
    monkeypatch.setattr(cli.gb, 'local_provider_for_default', lambda *_: None)
    monkeypatch.setattr(cli.gb, 'local_gateway', lambda *_: False)
    monkeypatch.setattr(cli.gb, 'configure_env', lambda db_, eng, env, m: m)
    monkeypatch.setattr(cli.gb, 'canonical_account', lambda db_, eng, acct: acct)
    monkeypatch.setattr(manager.exit_router, 'build_cli_env', lambda env, *a, **kw: env)
    monkeypatch.setattr(cli.cli_platform, 'prepare_subprocess_command', lambda cmd, env=None: list(cmd))
    monkeypatch.setattr(cli.ea, 'environment', lambda env, eng, acct: env)
    return db, manager, thread, ws


class _FakeStream:
    def __init__(self, lines=()):
        self._lines = list(lines)

    async def readline(self):
        return self._lines.pop(0) if self._lines else b''

    async def read(self, n=65536):
        return b''


class _FakeStdin:
    def __init__(self):
        self.buf = b''

    def write(self, data):
        self.buf += data

    async def drain(self):
        return None

    def close(self):
        return None

    def is_closing(self):
        return False


@async_test
async def test_handshake_failure_falls_back_to_one_shot_and_keeps_permission_mapping(tmp_path, monkeypatch):
    await _close_pools()
    fake_binary = _install_fake_workbuddy(tmp_path)
    monkeypatch.setitem(hub_config.ENGINE_SPECS['workbuddy'], 'binary', str(fake_binary))
    db, manager, thread, ws = _install_fallback_manager(tmp_path, monkeypatch)
    spawned = []

    async def fake_spawn(*cmd, **kwargs):
        argv = list(cmd)
        stdin = _FakeStdin()
        spawned.append((argv, stdin, kwargs.get('env') or {}))
        if '--acp' in argv:
            # 模拟 ACP 握手立即失败（进程不可用/EOF）。
            proc = SimpleNamespace(
                pid=43210, returncode=1, stdin=stdin, stdout=_FakeStream(),
                stderr=_FakeStream(), args=argv,
                wait=lambda: asyncio.sleep(0, result=1), kill=lambda: None, terminate=lambda: None)
            return proc
        out_line = json.dumps({'type': 'system', 'session_id': 'sess-wb-1'}).encode() + b'\n'
        proc = SimpleNamespace(
            pid=43211, returncode=0, stdin=stdin,
            stdout=_FakeStream([out_line]), stderr=_FakeStream(), args=argv,
            wait=lambda: asyncio.sleep(0, result=0), kill=lambda: None, terminate=lambda: None)
        return proc

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', fake_spawn)
    # 注入残留的沙箱标记：plan 必须清除，auto 必须显式置 1。
    monkeypatch.setenv('CODEBUDDY_IS_SANDBOX', '1')

    for permission_mode, expected_flag, forbidden_flag in (
            ('plan', '--permission-mode', '--dangerously-skip-permissions'),
            ('auto', '--dangerously-skip-permissions', '--permission-mode')):
        spawned.clear()
        manager._controls[thread['id']] = TurnControl(10, 'workbuddy-acp', lambda _: None)
        acc, rc, err = await manager._execute_cli_once(
            thread_id=thread['id'], assistant_msg_id=None, engine='workbuddy',
            prompt_to_send='检查一下', workspace_dir=str(ws), model='', effort='',
            permission_mode=permission_mode, effective_exit='oracle_sg',
            resume_session_id=None, exit_ip='', progress=lambda: None)
        assert (rc, err) == (0, ''), (permission_mode, rc, err)
        # 每次先尝试 ACP 握手，失败后回退到一次性 codebuddy CLI。
        assert any('--acp' in argv for argv, _, _ in spawned)
        one_shot = spawned[-1][0]
        assert '-p' in one_shot and expected_flag in one_shot
        assert forbidden_flag not in one_shot
        acp_argv = next(argv for argv, _, _ in reversed(spawned) if '--acp' in argv)
        for forbidden in ('-y', '--dangerously-skip-permissions', '--auto'):
            assert forbidden not in acp_argv
        for _, _, spawn_env in spawned:
            if permission_mode == 'plan':
                assert 'CODEBUDDY_IS_SANDBOX' not in spawn_env
            else:
                assert spawn_env.get('CODEBUDDY_IS_SANDBOX') == '1'
        if permission_mode == 'plan':
            assert acp_argv[acp_argv.index('--permission-mode') + 1] == 'plan'
            # 非交互 one-shot 的 plan 使用 dontAsk，并同时施加只读白名单与写工具黑名单。
            assert one_shot[one_shot.index('--permission-mode') + 1] == 'dontAsk'

            def option_items(flag):
                start = one_shot.index(flag) + 1
                end = next((index for index in range(start, len(one_shot))
                            if str(one_shot[index]).startswith('--')), len(one_shot))
                return one_shot[start:end]

            readonly_bash = {
                'Bash(ls:*)', 'Bash(cat:*)', 'Bash(head:*)', 'Bash(tail:*)',
                'Bash(wc:*)', 'Bash(pwd:*)', 'Bash(find:*)', 'Bash(grep:*)',
                'Bash(rg:*)', 'Bash(stat:*)', 'Bash(git status:*)',
                'Bash(git diff:*)', 'Bash(git log:*)',
            }
            assert set(option_items('--allowedTools')) == {
                'Read', 'Grep', 'Glob', 'LS', *readonly_bash,
            }
            assert set(option_items('--disallowedTools')) == {
                'Edit', 'Write', 'MultiEdit', 'NotebookEdit',
            }
            for forbidden in (
                    '-y', '--dangerously-skip-permissions',
                    '--dangerously-bypass-approvals-and-sandbox',
                    '--skip-permissions-unsafe', '--yolo', '--auto',
                    'bypassPermissions'):
                assert forbidden not in one_shot
        else:
            assert '--permission-mode' not in one_shot
            assert acp_argv[acp_argv.index('--permission-mode') + 1] == 'bypassPermissions'

    # 斜杠命令与压缩回退 one-shot，不进入 ACP。
    assert cli._cli_adapter('workbuddy', native_slash=True) == 'one-shot'
    assert cli._cli_adapter('workbuddy_intl', native_slash=True) == 'one-shot'
    assert cli._cli_adapter('workbuddy', compact_only=True) == 'one-shot'
    before = len(spawned)
    manager._controls[thread['id']] = TurnControl(11, 'workbuddy-acp', lambda _: None)
    acc, rc, err = await manager._execute_cli_once(
        thread_id=thread['id'], assistant_msg_id=None, engine='workbuddy',
        prompt_to_send='/compact', workspace_dir=str(ws), model='', effort='',
        permission_mode='plan', effective_exit='oracle_sg',
        resume_session_id=None, exit_ip='', progress=lambda: None, native_slash=True)
    assert (rc, err) == (0, ''), (rc, err)
    assert len(spawned) == before + 1
    assert '--acp' not in spawned[-1][0] and '-p' in spawned[-1][0]
    assert 'CODEBUDDY_IS_SANDBOX' not in spawned[-1][2]
    await _close_pools()


# ---------------------------------------------------------------------------
# WorkBuddy auto 模式 bypassPermissions / 沙箱环境变量 / 空回合与 steer 回池保护
# ---------------------------------------------------------------------------

@async_test
async def test_workbuddy_set_mode_handles_bypass_permissions_candidates():
    adapter = workbuddy_acp_server._ADAPTER

    class FakeRunner:
        def __init__(self, config_options):
            self.conn = SimpleNamespace(config_options=config_options)
            self.calls = []

        async def set_config_option(self, key, value):
            self.calls.append(('config', key, value))
            return {'configOptions': []}

        async def set_mode(self, mode_id):
            self.calls.append(('set_mode', mode_id))

    with_bypass = FakeRunner({'mode': dict(id='mode', options=[
        dict(value='default'), dict(value='plan'), dict(value='bypassPermissions')])})
    await adapter.set_mode(with_bypass, 'bypassPermissions')
    assert with_bypass.calls == [('config', 'mode', 'bypassPermissions')]

    # 候选值缺少 bypassPermissions 时跳过，不得回退 default 冲掉启动参数。
    missing_bypass = FakeRunner({'mode': dict(id='mode', options=[
        dict(value='default'), dict(value='plan')])})
    await adapter.set_mode(missing_bypass, 'bypassPermissions')
    assert missing_bypass.calls == []

    # plan 缺失候选值时仍按原逻辑调用，以触发失败回退安全 one-shot。
    missing_plan = FakeRunner({'mode': dict(id='mode', options=[dict(value='default')])})
    await adapter.set_mode(missing_plan, 'plan')
    assert missing_plan.calls == [('config', 'mode', 'plan')]

    # config_options 无 mode 项时继续回退 session/set_mode。
    no_option = FakeRunner({})
    await adapter.set_mode(no_option, 'bypassPermissions')
    assert no_option.calls == [('set_mode', 'bypassPermissions')]


def test_workbuddy_prewarm_env_sets_sandbox_only_for_non_plan(tmp_path, monkeypatch):
    db, manager, thread, ws = _install_fallback_manager(tmp_path, monkeypatch)
    try:
        db.add_message(thread['id'], 'assistant', '最近用过', engine='workbuddy', status='done')
        captured = []
        original_spec = runtime.get_pool_adapter('workbuddy')
        assert original_spec is not None

        async def fake_prewarm(**kwargs):
            captured.append(kwargs)
            return {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}

        monkeypatch.setitem(runtime.POOL_ADAPTERS, 'workbuddy', runtime.PoolAdapterSpec(
            'workbuddy', original_spec.engines, original_spec.run_fn,
            prewarm_fn=fake_prewarm, close_fn=original_spec.close_fn, supports_pool=True))
        monkeypatch.setattr(cli, 'get_runner_user_env', lambda: (
            {'HOME': str(tmp_path / 'home'), 'CODEBUDDY_IS_SANDBOX': '1'}, None))
        monkeypatch.setattr(cli, 'has_local_auth', lambda *args, **kwargs: True)

        auto = asyncio.run(manager.prewarm_thread(
            thread['id'], workspace_dir=str(ws), engine='workbuddy', permission_mode='auto'))
        assert auto == {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
        assert captured[-1]['env'].get('CODEBUDDY_IS_SANDBOX') == '1'
        assert captured[-1]['permission'] == 'auto'

        plan = asyncio.run(manager.prewarm_thread(
            thread['id'], workspace_dir=str(ws), engine='workbuddy', permission_mode='plan'))
        assert plan == {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
        assert 'CODEBUDDY_IS_SANDBOX' not in captured[-1]['env']
        assert captured[-1]['permission'] == 'plan'
    finally:
        db.close()


@async_test
async def test_reused_connection_empty_turn_destroys_and_retries_once(tmp_path):
    await _close_pools()
    binary = _install_fake_workbuddy(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    empty_once = tmp_path / 'empty-once.marker'
    env = {'HOME': str(tmp_path), 'WORKBUDDY_FAKE_TRACE': str(trace),
           'WORKBUDDY_FAKE_EMPTY_ONCE': str(empty_once),
           'TAILAI_THREAD_ID': 'thread-wb-empty-retry', 'TAILAI_TURN_TOKEN': 'tok-wb-e1'}
    try:
        acc1 = StreamTurnAccumulator('workbuddy')
        _, rc1, err1 = await workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            prompt='第一轮', model='', effort='', permission='auto', resume=None,
            attachments=[], control=TurnControl('wb-e-1', 'workbuddy-acp', lambda _: None),
            acc=acc1, progress=lambda: None, reuse_pool=True, account_key='acct', site='China')
        assert rc1 == 0, err1
        assert workbuddy_acp_server._POOL.idle_count == 1
        old_pid = next(iter(workbuddy_acp_server._POOL.entries)).proc.pid

        # 复用连接返回仅带 usage_update 的空 end_turn：旧连接销毁并换新连接重试一次。
        env2 = dict(env, TAILAI_TURN_TOKEN='tok-wb-e2')
        acc2 = StreamTurnAccumulator('workbuddy')
        _, rc2, err2 = await workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=env2, preexec=None, workspace=str(workspace),
            prompt='EMPTY 空回合', model='', effort='', permission='auto',
            resume=acc1.session_id, attachments=[],
            control=TurnControl('wb-e-2', 'workbuddy-acp', lambda _: None),
            acc=acc2, progress=lambda: None, reuse_pool=True, account_key='acct', site='China')
        assert rc2 == 0, err2
        assert acc2.content == '第一段第二段第三段'
        starts = [row for row in _read_trace(trace) if row.get('event') == 'start']
        assert len(starts) == 2 and starts[0]['pid'] != starts[1]['pid']
        assert any(row.get('event') == 'empty_turn' for row in _read_trace(trace))
        assert await _wait_gone(old_pid)
        conn, = list(workbuddy_acp_server._POOL.entries)
        assert conn.proc.pid == starts[1]['pid']
    finally:
        await _close_pools()


@async_test
async def test_fresh_connection_empty_turn_does_not_retry_and_not_pooled(tmp_path):
    await _close_pools()
    binary = _install_fake_workbuddy(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    env = {'HOME': str(tmp_path), 'WORKBUDDY_FAKE_TRACE': str(trace),
           'TAILAI_THREAD_ID': 'thread-wb-empty-fresh', 'TAILAI_TURN_TOKEN': 'tok-wb-f1'}
    try:
        acc = StreamTurnAccumulator('workbuddy')
        _, rc, error = await workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            prompt='EMPTY 空回合', model='', effort='', permission='auto', resume=None,
            attachments=[], control=TurnControl('wb-f-1', 'workbuddy-acp', lambda _: None),
            acc=acc, progress=lambda: None, reuse_pool=True, account_key='acct', site='China')
        assert (rc, error) == (0, '')
        starts = [row for row in _read_trace(trace) if row.get('event') == 'start']
        assert len(starts) == 1
        assert workbuddy_acp_server._POOL.idle_count == 0
        assert await _wait_gone(starts[0]['pid'])
    finally:
        await _close_pools()


@async_test
async def test_steer_marks_connection_destroyed_without_retry(tmp_path):
    await _close_pools()
    binary = _install_fake_workbuddy(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    env = {'HOME': str(tmp_path), 'WORKBUDDY_FAKE_TRACE': str(trace),
           'WORKBUDDY_FAKE_STEER': '1',
           'TAILAI_THREAD_ID': 'thread-wb-steer', 'TAILAI_TURN_TOKEN': 'tok-wb-st1'}
    control = TurnControl('wb-st-1', 'workbuddy-acp', lambda _: None)
    try:
        acc = StreamTurnAccumulator('workbuddy')
        task = asyncio.create_task(workbuddy_acp_server.run_workbuddy_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            prompt='开始', model='', effort='', permission='auto', resume=None,
            attachments=[], control=control, acc=acc, progress=lambda: None,
            reuse_pool=True, account_key='acct', site='China'))
        await _wait_trace(trace, lambda rows: any(row.get('event') == 'prompt' for row in rows))
        item = control.submit('steer-1', '追加内容', [])
        _, rc, error = await asyncio.wait_for(task, 8)
        assert (rc, error) == (0, '')
        assert control.items[item['id']]['status'] == 'accepted'
        rows = _read_trace(trace)
        assert len([row for row in rows if row.get('event') == 'start']) == 1
        assert len([row for row in rows if row.get('event') == 'prompt']) == 2
        assert '第一段' in acc.content and '追加已送达' in acc.content
        assert workbuddy_acp_server._POOL.idle_count == 0
    finally:
        await _close_pools()


# ---------------------------------------------------------------------------
# close_cli_pools 关闭 WorkBuddy 池；Claude/GLM 未安装保持 one-shot
# ---------------------------------------------------------------------------

class _FakeConn:
    def __init__(self):
        self.reusable = True
        self.closed = False
        self.proc = SimpleNamespace(pid=12345, returncode=None)

    def mark_ended(self):
        self.reusable = False

    async def aclose(self):
        self.closed = True
        self.reusable = False


@async_test
async def test_close_cli_pools_closes_workbuddy_pool():
    await _close_pools()
    conn = _FakeConn()
    try:
        await workbuddy_acp_server._POOL.put('k', conn)
        assert workbuddy_acp_server._POOL.idle_count == 1
        await turn_control.close_cli_pools()
        assert conn.closed is True
        assert workbuddy_acp_server._POOL.idle_count == 0
    finally:
        await _close_pools()


def test_claude_and_glm_remain_one_shot_when_binary_unavailable():
    assert cli._cli_adapter('claude') == 'one-shot'
    assert cli._cli_adapter('glm') == 'one-shot'
    assert hub_config.ENGINE_SPECS['claude'].get('turn_adapter', 'one-shot') == 'one-shot'
    assert hub_config.ENGINE_SPECS['glm'].get('turn_adapter', 'one-shot') == 'one-shot'
