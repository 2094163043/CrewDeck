"""Factory Droid ACP 常驻适配器专项测试：S4 池键、S5 安全停止、plan 拒写与回退。"""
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

from modules import cli_runners as cli
from modules import config as hub_config
from modules import droid_acp_server, turn_control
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


FAKE_DROID = r'''
import asyncio, json, os, subprocess, sys, time
from pathlib import Path

trace_path = os.environ.get('DROID_FAKE_TRACE', '')
mode = os.environ.get('DROID_FAKE_PROMPT_MODE', 'normal')
chunks = (os.environ.get('DROID_FAKE_CHUNKS') or '第一段|第二段|第三段').split('|')
permission = os.environ.get('DROID_FAKE_PERMISSION') == '1'
fail_init = os.environ.get('DROID_FAKE_FAIL_INIT') == '1'
session = ''
config = dict(
    sessionId=session,
    modes=dict(availableModes=[
        dict(id='normal', name='Auto (Off)'),
        dict(id='spec', name='Spec'),
        dict(id='auto-high', name='Auto (High)'),
    ], currentModeId='auto-medium'),
    configOptions=[
        dict(id='autonomy_level', category='mode', type='select', currentValue='auto-medium',
             options=[dict(value='normal', name='Off'), dict(value='spec', name='Spec'),
                      dict(value='auto-high', name='High')]),
        dict(id='model', category='model', type='select', currentValue='claude-opus-5-5',
             options=[dict(value='claude-opus-5-5', name='Opus'), dict(value='claude-haiku-4-5', name='Haiku')]),
        dict(id='reasoning_effort', category='thought_level', type='select', currentValue='high',
             options=[dict(value='low', name='Low'), dict(value='medium', name='Medium'),
                      dict(value='high', name='High'), dict(value='xhigh', name='XHigh')]),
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
    pending_prompt = None
    cancel_event = asyncio.Event()
    response_future = None
    prompt_task = None

    async def run_prompt(key, params):
        nonlocal pending_prompt, cancel_event, response_future
        text = ''
        blocks = params.get('prompt') or []
        if blocks and isinstance(blocks[0], dict):
            text = blocks[0].get('text') or ''
        trace(event='prompt', text=text, session=session)
        if permission:
            loop_fut = loop.create_future()
            response_future = loop_fut
            emit(dict(jsonrpc='2.0', id=9001, method='session/request_permission', params=dict(
                sessionId=session, toolCall=dict(title='Write file', kind='edit'),
                options=[dict(optionId='allow-write', kind='allow_once', name='Allow'),
                         dict(optionId='reject-write', kind='reject_once', name='Reject')])))
            try:
                response = await asyncio.wait_for(loop_fut, 10)
            except asyncio.TimeoutError:
                response = None
            trace(event='permission_response', response=response)
        if 'HANG' in text:
            if os.environ.get('DROID_FAKE_CHILD') == '1':
                child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
                trace(event='child', child_pid=child.pid)
            while True:
                await asyncio.sleep(60)
        if mode == 'hang_cancel' or os.environ.get('DROID_FAKE_HANG_CANCEL') == '1':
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
            await asyncio.sleep(0)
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
                    agentCapabilities=dict(loadSession=True, promptCapabilities=dict(image=True),
                                           sessionCapabilities=dict(close={}, resume={}, load={})))))
        elif method == 'session/new':
            session = 'fake-session-1'
            emit(dict(jsonrpc='2.0', id=key, result=config_state()))
        elif method in ('session/resume', 'session/load'):
            session = params.get('sessionId') or session
            emit(dict(jsonrpc='2.0', id=key, result=config_state()))
        elif method == 'session/close':
            emit(dict(jsonrpc='2.0', id=key, result={}))
        elif method == 'session/set_mode':
            for item in config['configOptions']:
                if item['id'] == 'autonomy_level':
                    item['currentValue'] = params.get('modeId')
            config['modes']['currentModeId'] = params.get('modeId')
            emit(dict(jsonrpc='2.0', id=key, result={}))
        elif method == 'session/set_model':
            for item in config['configOptions']:
                if item['id'] == 'model':
                    item['currentValue'] = params.get('modelId')
            emit(dict(jsonrpc='2.0', id=key, result={}))
        elif method == 'session/set_config_option':
            for item in config['configOptions']:
                if item['id'] == params.get('configId'):
                    item['currentValue'] = params.get('value')
            emit(dict(jsonrpc='2.0', id=key, result=dict(configOptions=config['configOptions'])))
        elif method == 'session/prompt':
            cancel_event = asyncio.Event()
            pending_prompt = key
            prompt_task = asyncio.create_task(run_prompt(key, params))
        elif method == 'session/cancel':
            trace(event='cancel', session=params.get('sessionId'))
            cancel_event.set()
        else:
            emit(dict(jsonrpc='2.0', id=key, result={}))

asyncio.run(main())
'''


def _install_fake_droid(tmp_path):
    binary = tmp_path / 'fake-droid'
    binary.write_text(f'#!{sys.executable}\n' + FAKE_DROID)
    binary.chmod(0o700)
    return binary


def _read_trace(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def _close_conn(*args, **kwargs):
    return None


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


async def _close_pools():
    try:
        await droid_acp_server.close_droid_pool()
    except Exception:
        pass
    from modules import acp_runtime
    acp_runtime.POOL_COORDINATOR.reset()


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


# ---------------------------------------------------------------------------
# S9：plan 模式绝不带 --skip-permissions-unsafe，且拒绝写类权限请求
# ---------------------------------------------------------------------------

@async_test
async def test_plan_mode_never_skips_permissions_and_rejects_write_requests(tmp_path):
    await _close_pools()
    binary = _install_fake_droid(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    env = {'HOME': str(tmp_path), 'DROID_FAKE_TRACE': str(trace),
           'DROID_FAKE_PERMISSION': '1', 'TAILAI_THREAD_ID': 'thread-plan'}
    try:
        acc = StreamTurnAccumulator('droid')
        result_acc, rc, error = await droid_acp_server.run_droid_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            prompt='只读检查', model='claude-opus-5-5', effort='high', permission='plan',
            resume=None, attachments=[], control=TurnControl('plan-1', 'droid-acp', lambda _: None),
            acc=acc, progress=lambda: None, reuse_pool=True)
        assert rc == 0, error
        assert result_acc.content == '第一段第二段第三段'
        rows = _read_trace(trace)
        starts = [row for row in rows if row.get('event') == 'prompt']
        assert starts
        # 启动参数：plan 模式永不出现跳过权限参数，并显式进入 spec。
        start_argv = next(row['argv'] for row in rows if row.get('event') == 'start')
        assert '--skip-permissions-unsafe' not in start_argv
        assert 'acp' in start_argv
        set_modes = [row['params'].get('modeId') for row in rows if row.get('method') == 'session/set_mode']
        assert set_modes and set_modes[-1] == 'spec'
        permission_responses = [row for row in rows if row.get('event') == 'permission_response']
        assert permission_responses
        outcome = permission_responses[-1]['response']['outcome']
        assert outcome == dict(outcome='selected', optionId='reject-write')
        # 配置项也正确落位。
        config_sets = [row['params'] for row in rows if row.get('method') == 'session/set_config_option']
        assert any(item.get('configId') == 'model' for item in config_sets)
        assert any(item.get('configId') == 'reasoning_effort' and item.get('value') == 'high'
                   for item in config_sets)

        # auto 模式权限请求应选择 allow_once。
        trace2 = tmp_path / 'trace-auto.jsonl'
        env2 = dict(env, DROID_FAKE_TRACE=str(trace2), TAILAI_THREAD_ID='thread-auto')
        acc2 = StreamTurnAccumulator('droid')
        _, rc2, error2 = await droid_acp_server.run_droid_acp_server(
            binary=str(binary), env=env2, preexec=None, workspace=str(workspace),
            prompt='自动执行', model='', effort='', permission='auto', resume=None,
            attachments=[], control=TurnControl('auto-1', 'droid-acp', lambda _: None),
            acc=acc2, progress=lambda: None, reuse_pool=True)
        assert rc2 == 0, error2
        rows2 = _read_trace(trace2)
        auto_modes = [row['params'].get('modeId') for row in rows2 if row.get('method') == 'session/set_mode']
        assert auto_modes and auto_modes[-1] == 'auto-high'
        auto_perm = [row for row in rows2 if row.get('event') == 'permission_response']
        assert auto_perm and auto_perm[-1]['response']['outcome'] == dict(
            outcome='selected', optionId='allow-write')
        assert droid_acp_server._build_argv(str(binary), str(workspace), mode='plan') == [
            str(binary), 'acp', '--cwd', str(workspace)]
    finally:
        await _close_pools()


# ---------------------------------------------------------------------------
# 同一对话连续两轮复用同一进程且正文逐段推送
# ---------------------------------------------------------------------------

@async_test
async def test_two_turns_same_thread_reuse_pid_and_stream_chunks(tmp_path):
    await _close_pools()
    binary = _install_fake_droid(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    env = {'HOME': str(tmp_path), 'DROID_FAKE_TRACE': str(trace),
           'TAILAI_THREAD_ID': 'thread-reuse', 'TAILAI_TURN_TOKEN': 'tok-reuse-1'}
    pids = []
    snapshots = []
    try:
        acc1 = StreamTurnAccumulator('droid')
        progress = lambda: snapshots.append(acc1.content)
        _, rc1, err1 = await droid_acp_server.run_droid_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            prompt='第一轮', model='', effort='', permission='auto', resume=None,
            attachments=[], control=TurnControl('r-1', 'droid-acp', lambda _: None),
            acc=acc1, progress=progress, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True)
        assert rc1 == 0, err1
        session_id = acc1.session_id
        assert session_id == 'fake-session-1'
        # 正文逐段出现：progress 中先出现第一段，最后才是完整三段。
        assert '第一段' in snapshots and '第一段第二段' in snapshots
        assert snapshots.index('第一段') < snapshots.index('第一段第二段') < snapshots.index('第一段第二段第三段')
        assert acc1.thinking == '思考中'
        assert acc1.context_window == 250000

        env2 = dict(env, TAILAI_TURN_TOKEN='tok-reuse-2')  # privacy-audit: ignore
        acc2 = StreamTurnAccumulator('droid')
        _, rc2, err2 = await droid_acp_server.run_droid_acp_server(
            binary=str(binary), env=env2, preexec=None, workspace=str(workspace),
            prompt='第二轮', model='', effort='', permission='auto', resume=session_id,
            attachments=[], control=TurnControl('r-2', 'droid-acp', lambda _: None),
            acc=acc2, progress=lambda: None, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True)
        assert rc2 == 0, err2
        assert acc2.content == '第一段第二段第三段'
        assert len(pids) == 2 and pids[0] == pids[1]
        rows = _read_trace(trace)
        assert len([row for row in rows if row.get('method') == 'initialize']) == 1
        assert len([row for row in rows if row.get('event') == 'prompt']) == 2
        conn, = list(droid_acp_server._POOL.entries)
        assert {'tok-reuse-1', 'tok-reuse-2'} <= conn.used_turn_tokens
    finally:
        await _close_pools()


# ---------------------------------------------------------------------------
# S3：预热池键与真实运行一致并复用同一进程
# ---------------------------------------------------------------------------

@async_test
async def test_prewarm_droid_reuses_same_process_for_real_run(tmp_path):
    await _close_pools()
    binary = _install_fake_droid(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    env = {'HOME': str(tmp_path), 'DROID_FAKE_TRACE': str(trace),
           'TAILAI_THREAD_ID': 'thread-prewarm'}
    try:
        first = await droid_acp_server.prewarm_droid_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            permission='auto', account_key='acct', thread_id='thread-prewarm')
        assert first == {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
        conn, = list(droid_acp_server._POOL.entries)
        prewarmed_pid = conn.proc.pid
        again = await droid_acp_server.prewarm_droid_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            permission='auto', account_key='acct', thread_id='thread-prewarm')
        assert again == {'ok': True, 'prewarmed': False, 'reason': 'already_warm'}
        pids = []
        acc = StreamTurnAccumulator('droid')
        _, rc, error = await droid_acp_server.run_droid_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            prompt='预热后运行', model='', effort='', permission='auto', resume=None,
            attachments=[], control=TurnControl('pw-1', 'droid-acp', lambda _: None),
            acc=acc, progress=lambda: None, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True, account_key='acct', thread_id='thread-prewarm')
        assert rc == 0, error
        assert pids == [prewarmed_pid]
        assert len([row for row in _read_trace(trace) if row.get('method') == 'initialize']) == 1
    finally:
        await _close_pools()


# ---------------------------------------------------------------------------
# S5：停止后无残留可复用；有残留整组强杀并覆盖历史 turn token
# ---------------------------------------------------------------------------

@async_test
async def test_stop_without_residual_keeps_reusable_connection(tmp_path):
    await _close_pools()
    binary = _install_fake_droid(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    token = 'tok-safe-' + uuid.uuid4().hex
    env = {'HOME': str(tmp_path), 'DROID_FAKE_TRACE': str(trace),
           'DROID_FAKE_PROMPT_MODE': 'hang_cancel',
           'TAILAI_THREAD_ID': 'thread-stop-safe', 'TAILAI_TURN_TOKEN': token}
    pids = []
    stop_event = asyncio.Event()
    try:
        acc = StreamTurnAccumulator('droid')
        task = asyncio.create_task(droid_acp_server.run_droid_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(workspace),
            prompt='长任务', model='', effort='', permission='auto', resume=None,
            attachments=[], control=TurnControl('s-1', 'droid-acp', lambda _: None),
            acc=acc, progress=lambda: None, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True, stop_event=stop_event))
        rows = await _wait_trace(trace, lambda items: any(
            row.get('method') == 'session/prompt' for row in items))
        assert any(row.get('method') == 'session/prompt' for row in rows)
        stop_event.set()
        _, rc, error = await asyncio.wait_for(task, 8)
        assert rc == 130 and error == '本轮已取消'
        rows = _read_trace(trace)
        assert any(row.get('method') == 'session/cancel' for row in rows)
        conn, = list(droid_acp_server._POOL.entries)
        assert conn._stop_reusable is True and conn.reusable is True
        assert conn.proc.returncode is None
        assert conn.proc.pid == pids[0]
    finally:
        await _close_pools()


@async_test
async def test_stop_with_residual_kills_group_and_scans_historical_tokens(tmp_path):
    await _close_pools()
    binary = _install_fake_droid(tmp_path)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    trace = tmp_path / 'trace.jsonl'
    token1 = 'tok-hist-1-' + uuid.uuid4().hex
    token2 = 'tok-hist-2-' + uuid.uuid4().hex
    base_env = {'HOME': str(tmp_path), 'DROID_FAKE_TRACE': str(trace),
                'DROID_FAKE_CHILD': '1', 'TAILAI_THREAD_ID': 'thread-stop-residual',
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
        acc1 = StreamTurnAccumulator('droid')
        _, rc1, err1 = await droid_acp_server.run_droid_acp_server(
            binary=str(binary), env=base_env, preexec=None, workspace=str(workspace),
            prompt='第一轮普通对话', model='', effort='', permission='auto', resume=None,
            attachments=[], control=TurnControl('sr-1', 'droid-acp', lambda _: None),
            acc=acc1, progress=lambda: None, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True)
        assert rc1 == 0, err1
        from modules import acp_runtime
        assert residual.pid in acp_runtime.scan_turn_token_pids({token1}, exclude=set())

        acc2 = StreamTurnAccumulator('droid')
        task = asyncio.create_task(droid_acp_server.run_droid_acp_server(
            binary=str(binary), env=env2, preexec=None, workspace=str(workspace),
            prompt='HANG 长任务', model='', effort='', permission='auto',
            resume=acc1.session_id, attachments=[],
            control=TurnControl('sr-2', 'droid-acp', lambda _: None),
            acc=acc2, progress=lambda: None, register=lambda proc: pids.append(proc.pid),
            reuse_pool=True, stop_event=stop_event))
        rows = await _wait_trace(trace, lambda items: any(
            row.get('event') == 'child' for row in items))
        assert any(row.get('event') == 'child' for row in rows)
        child_pid = next(row['child_pid'] for row in rows if row.get('event') == 'child')
        stop_event.set()
        _, rc, error = await asyncio.wait_for(task, 12)
        assert rc == 130
        assert not droid_acp_server._POOL.entries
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
# S4：池键覆盖全部隔离字段且只存哈希
# ---------------------------------------------------------------------------

def test_pool_key_hashes_all_required_fields_without_plaintext(tmp_path):
    binary = _install_fake_droid(tmp_path)
    workspace = tmp_path / 'workspace-secret'
    workspace.mkdir()
    workspace_link = tmp_path / 'workspace-link'
    workspace_link.symlink_to(workspace)
    settings = tmp_path / 'settings-runtime.json'
    settings.write_text('{"model":"claude-opus-5-5"}', encoding='utf-8')
    factory = tmp_path / 'factory-override-secret' / '.factory'
    factory.mkdir(parents=True)
    settings_file = factory / 'settings.json'
    settings_file.write_text(json.dumps({
        'trustedFolders': {str(workspace): {'trustedAt': '2026-12-18T00:00:00Z'}}
    }), encoding='utf-8')
    secret_proxy = 'http://route_user:proxy-secret-pw@127.0.0.1:18891'
    env = {
        'HOME': str(tmp_path / 'home'),
        'XDG_CONFIG_HOME': str(tmp_path / 'xdg-config-secret'),
        'XDG_DATA_HOME': str(tmp_path / 'xdg-data-secret'),
        'FACTORY_HOME_OVERRIDE': str(tmp_path / 'factory-override-secret'),
        'TAILAI_ENGINE_ACCOUNTS': 'acct-secret-payload',
        'TAILAI_DEFAULT_SUBAGENT_ACCOUNT': 'subagent-secret',
        'TAILAI_GATEWAY_REV': 'rev-secret-1',
        'HTTP_PROXY': secret_proxy, 'HTTPS_PROXY': secret_proxy,
        'ALL_PROXY': secret_proxy, 'NO_PROXY': 'localhost',
        'http_proxy': secret_proxy, 'https_proxy': secret_proxy,
        'all_proxy': secret_proxy, 'no_proxy': 'localhost',
    }
    required_env = {
        'HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
        'FACTORY_HOME_OVERRIDE', 'DROID_PROFILE', 'DROID_ROOT',
        'TAILAI_ENGINE_ACCOUNTS', 'TAILAI_DEFAULT_SUBAGENT_ACCOUNT', 'TAILAI_GATEWAY_REV',
        'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
        'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    }
    assert required_env <= set(droid_acp_server._POOL_ENV_KEYS)
    prompt = 'append-system-prompt-secret'
    kwargs = dict(settings_path=str(settings), append_system_prompt=prompt, thread_id='thread-1')
    key = droid_acp_server._pool_key(str(binary), str(workspace), 'auto', 'account-secret',
                                     env, **kwargs)
    assert isinstance(key, str) and len(key) == 64
    assert all(char in '0123456789abcdef' for char in key)
    leaked_values = (
        str(binary), str(workspace), 'account-secret', secret_proxy, 'proxy-secret-pw',
        'acct-secret-payload', 'rev-secret-1', str(settings), 'append-system-prompt-secret',
        str(workspace), 'xdg-config-secret', 'factory-override-secret',
    )
    for leaked in leaked_values:
        assert leaked not in key
    # resolve 后的 workspace 等价，不同路径不同。
    assert droid_acp_server._pool_key(
        str(binary), str(workspace_link), 'auto', 'account-secret', env, **kwargs) == key
    other_ws = tmp_path / 'other-workspace'
    other_ws.mkdir()
    assert droid_acp_server._pool_key(
        str(binary), str(other_ws), 'auto', 'account-secret', env, **kwargs) != key
    # 权限、账号、thread_id、env、settings 内容、append prompt、folder-trust、binary mtime 均改变池键。
    assert droid_acp_server._pool_key(str(binary), str(workspace), 'plan', 'account-secret', env, **kwargs) != key
    assert droid_acp_server._pool_key(str(binary), str(workspace), 'auto', 'other-account', env, **kwargs) != key
    assert droid_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret', env,
        settings_path=str(settings), append_system_prompt=prompt, thread_id='thread-2') != key
    assert droid_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret', dict(env, TAILAI_GATEWAY_REV='rev-2'), **kwargs) != key
    assert droid_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret', dict(env, HTTP_PROXY='http://other@127.0.0.1:1'), **kwargs) != key
    settings.write_text('{"model":"claude-haiku-4-5"}', encoding='utf-8')
    assert droid_acp_server._pool_key(str(binary), str(workspace), 'auto', 'account-secret', env, **kwargs) != key
    settings.write_text('{"model":"claude-opus-5-5"}', encoding='utf-8')
    assert droid_acp_server._pool_key(
        str(binary), str(workspace), 'auto', 'account-secret', env,
        settings_path=str(settings), append_system_prompt='other-prompt', thread_id='thread-1') != key
    settings_file.write_text(json.dumps({'trustedFolders': {}}), encoding='utf-8')
    assert droid_acp_server._pool_key(str(binary), str(workspace), 'auto', 'account-secret', env, **kwargs) != key
    settings_file.write_text(json.dumps({
        'trustedFolders': {str(workspace): {'trustedAt': '2026-12-18T00:00:00Z'}}
    }), encoding='utf-8')
    stat = binary.stat()
    os.utime(binary, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000))
    assert droid_acp_server._pool_key(str(binary), str(workspace), 'auto', 'account-secret', env, **kwargs) != key


# ---------------------------------------------------------------------------
# ACP 握手失败回退 droid exec，保持权限映射；斜杠/压缩回退 one-shot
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
async def test_handshake_failure_falls_back_to_droid_exec_and_keeps_permission_mapping(tmp_path, monkeypatch):
    await _close_pools()
    fake_binary = _install_fake_droid(tmp_path)
    monkeypatch.setitem(hub_config.ENGINE_SPECS['droid'], 'binary', str(fake_binary))
    db, manager, thread, ws = _install_fallback_manager(tmp_path, monkeypatch)
    spawned = []

    async def fake_spawn(*cmd, **kwargs):
        argv = list(cmd)
        stdin = _FakeStdin()
        spawned.append((argv, stdin))
        if 'acp' in argv:
            # 模拟 ACP 握手立即失败（进程不可用/EOF）。
            proc = SimpleNamespace(
                pid=43210, returncode=1, stdin=stdin, stdout=_FakeStream(),
                stderr=_FakeStream(), args=argv,
                wait=lambda: asyncio.sleep(0, result=1), kill=lambda: None, terminate=lambda: None)
            return proc
        out_line = json.dumps({'type': 'system', 'session_id': 'sess-droid-1'}).encode() + b'\n'
        proc = SimpleNamespace(
            pid=43211, returncode=0, stdin=stdin,
            stdout=_FakeStream([out_line]), stderr=_FakeStream(), args=argv,
            wait=lambda: asyncio.sleep(0, result=0), kill=lambda: None, terminate=lambda: None)
        return proc

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', fake_spawn)

    for permission_mode, expected_flag, forbidden_flag in (
            ('plan', '--use-spec', '--skip-permissions-unsafe'),
            ('auto', '--skip-permissions-unsafe', '--use-spec')):
        manager._controls[thread['id']] = TurnControl(10, 'droid-acp', lambda _: None)
        acc, rc, err = await manager._execute_cli_once(
            thread_id=thread['id'], assistant_msg_id=None, engine='droid',
            prompt_to_send='检查一下', workspace_dir=str(ws), model='claude-opus-5-5',
            effort='high', permission_mode=permission_mode, effective_exit='direct',
            resume_session_id=None, exit_ip='', progress=lambda: None)
        assert (rc, err) == (0, ''), (permission_mode, rc, err)
        # 每次先尝试 ACP 握手，失败后回退到 droid exec。
        assert any('acp' in argv for argv, _ in spawned)
        one_shot = spawned[-1][0]
        assert 'exec' in one_shot and expected_flag in one_shot
        assert forbidden_flag not in one_shot
        assert 'exec' in one_shot and one_shot[-1] == '检查一下'

    # 斜杠命令与压缩回退 one-shot，不进入 ACP。
    assert cli._cli_adapter('droid', native_slash=True) == 'one-shot'
    assert cli._cli_adapter('droid', compact_only=True) == 'one-shot'
    before = len(spawned)
    manager._controls[thread['id']] = TurnControl(11, 'droid-acp', lambda _: None)
    acc, rc, err = await manager._execute_cli_once(
        thread_id=thread['id'], assistant_msg_id=None, engine='droid',
        prompt_to_send='/compact', workspace_dir=str(ws), model='claude-opus-5-5',
        effort='high', permission_mode='plan', effective_exit='direct',
        resume_session_id=None, exit_ip='', progress=lambda: None, native_slash=True)
    assert (rc, err) == (0, ''), (rc, err)
    assert len(spawned) == before + 1
    assert 'acp' not in spawned[-1][0] and 'exec' in spawned[-1][0]
    await _close_pools()


# ---------------------------------------------------------------------------
# close_cli_pools 关闭 droid 池
# ---------------------------------------------------------------------------

@async_test
async def test_close_cli_pools_closes_droid_pool():
    await _close_pools()
    conn = _FakeConn()
    try:
        await droid_acp_server._POOL.put('k', conn)
        assert droid_acp_server._POOL.idle_count == 1
        await turn_control.close_cli_pools()
        assert conn.closed is True
        assert droid_acp_server._POOL.idle_count == 0
    finally:
        await _close_pools()
