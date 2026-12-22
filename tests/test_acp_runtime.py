"""ACP 公共连接池、传输和会话运行时的专项测试。"""
import asyncio
import inspect
import json
import os
import signal
import subprocess
import sys
from functools import wraps
from pathlib import Path
from types import SimpleNamespace

import pytest

from modules import acp_runtime as runtime
from modules.turn_control import TurnControl


def async_test(test):
    @wraps(test)
    def run(*args, **kwargs):
        async def scenario():
            async with asyncio.timeout(15):
                await test(*args, **kwargs)
        asyncio.run(scenario())
    return run


FAKE_AGENT = r'''
import json, os, sys, time
from pathlib import Path

trace_path = os.environ['ACP_TRACE']
scenario = os.environ.get('ACP_SCENARIO', 'basic')
session = ''
prompt_count = 0

def trace(**value):
    with Path(trace_path).open('a') as stream:
        stream.write(json.dumps(value, ensure_ascii=False) + '\n')

def emit(**frame):
    print(json.dumps(dict(jsonrpc='2.0', **frame), ensure_ascii=False), flush=True)

def reply(key, result=None):
    emit(id=key, result=result or {})

def error(key, message='失败', code=-32001):
    emit(id=key, error=dict(code=code, message=message))

def update(kind, **fields):
    emit(method='session/update', params=dict(sessionId=session, update=dict(sessionUpdate=kind, **fields)))

def config():
    return dict(sessionId=session, configOptions=[
        dict(id='model', category='model', currentValue='m1', options=[
            dict(value='m1', name='模型一'), dict(value='provider/m2', name='模型二')]),
        dict(id='thinking', category='thought_level', currentValue='low', options=[
            dict(value='off', name='关'), dict(value='high', name='高')])])

sys.stderr.write('诊断开始\n')
sys.stderr.flush()
for line in sys.stdin:
    frame = json.loads(line)
    key, method = frame.get('id'), frame.get('method')
    params = frame.get('params') or {}
    if method is None:
        trace(response=key, result=frame.get('result'), error=frame.get('error'))
        if key == pending_request:
            update('agent_message_chunk', content=dict(type='text', text='反向请求已答复'))
            reply(active, dict(stopReason='end_turn'))
            active, pending_request = None, None
        continue
    trace(method=method, params={k: v for k, v in params.items() if k != 'prompt'})
    if method == 'initialize':
        reply(key, dict(protocolVersion=1, agentCapabilities=dict(
            promptCapabilities=dict(image=True), loadSession={},
            sessionCapabilities=dict(load={}, resume={}, close={}))))
    elif method == 'session/new':
        session = 'new-session'
        reply(key, config())
    elif method in ('session/resume', 'session/load'):
        requested = params.get('sessionId')
        if requested == 'missing':
            error(key, '会话不存在')
        elif scenario == 'noid':
            session = requested
            reply(key, {})
        elif scenario == 'mismatch':
            session = 'wrong-session'
            reply(key, config())
        else:
            session = requested
            reply(key, config())
    elif method == 'session/set_mode':
        reply(key, config())
    elif method == 'session/set_model':
        reply(key, config())
    elif method == 'session/set_config_option':
        if scenario == 'config_fail':
            error(key, '配置项暂不可用', -32603)
            continue
        state = config()
        for item in state['configOptions']:
            if item['id'] == params['configId']:
                item['currentValue'] = params['value']
        reply(key, state)
    elif method == 'session/prompt':
        prompt_count += 1
        blocks = params.get('prompt') or []
        text = blocks[0].get('text', '') if blocks else ''
        trace(prompt=text, blocks=blocks, session=session)
        if scenario == 'steer' and prompt_count > 1:
            if active is not None:
                reply(active, dict(stopReason='end_turn'))
            update('agent_message_chunk', content=dict(type='text', text='追加已送达'))
            reply(key, dict(stopReason='end_turn'))
            active = None
            continue
        if scenario == 'steer' and prompt_count == 1:
            active = key
            update('agent_message_chunk', content=dict(type='text', text='第一段'))
            continue
        if scenario in ('hold', 'badhold'):
            active = key
            update('agent_message_chunk', content=dict(type='text', text='等待取消'))
            continue
        update('session_info_update', title='原生标题')
        update('available_commands_update', availableCommands=[dict(name='review', description='审查')])
        update('usage_update', used=100, size=1000)
        update('config_option_update', configOptions=config()['configOptions'])
        if text.startswith('permission'):
            pending_request, active = 9000, key
            emit(id=pending_request, method='session/request_permission', params=dict(
                sessionId=session, toolCall=dict(toolCallId='t1', kind='execute'),
                options=[dict(optionId='allow', kind='allow_once'),
                         dict(optionId='reject', kind='reject_once')]))
        elif text.startswith('elicitation'):
            pending_request, active = 9001, key
            emit(id=pending_request, method='elicitation/create', params=dict(
                sessionId=session, message='请选择', requestedSchema=dict(type='object', properties={})))
        elif text.startswith('custom'):
            pending_request, active = 9002, key
            emit(id=pending_request, method='custom/ask', params=dict(value=42))
        else:
            update('agent_message_chunk', content=dict(type='text', text='最终正文'))
            reply(key, dict(stopReason='end_turn', usage=dict(inputTokens=3, outputTokens=2)))
            # 模拟上游在 prompt 回执之后异步发送尾帧。
            def tail():
                time.sleep(0.01)
                update('usage_update', used=120, size=1000)
            import threading
            threading.Thread(target=tail, daemon=True).start()
    elif method == 'session/cancel':
        trace(cancel=params)
        if scenario != 'badhold' and active is not None:
            reply(active, dict(stopReason='cancelled'))
            active = None
    elif method == 'session/set_title':
        reply(key)
    elif method == 'session/close':
        reply(key)
    else:
        error(key, '不支持方法', -32601)
'''


@pytest.fixture
def agent(tmp_path):
    binary = tmp_path / 'fake-acp'
    binary.write_text(f'#!{sys.executable}\n' + FAKE_AGENT)
    binary.chmod(0o755)
    trace = tmp_path / 'trace.jsonl'

    def records():
        return [json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []

    async def open_runner(*, scenario='basic', permission='auto', model='', effort='', resume='',
                          strategy='resume_load_new', require_id=False, initialize=True, hooks=None,
                          tail=0.20, workspace=None, bind=True, config_failure='raise'):
        env = {**os.environ, 'ACP_TRACE': str(trace), 'ACP_SCENARIO': scenario}
        conn = await runtime.StdioConnection.spawn([str(binary)], env, None, workspace or str(tmp_path))
        options = runtime.AcpSessionOptions(
            workspace=str(workspace or tmp_path), resume=resume, permission=permission,
            model=model, effort=effort, restore_strategy=strategy,
            require_resume_id=require_id, tail_drain_seconds=tail, config_failure=config_failure)
        runner = runtime.AcpSessionRunner(conn, options, hooks)
        if initialize:
            await runner.initialize()
            if bind:
                await runner.open_session()
        return runner

    return binary, trace, records, open_runner


def methods(records, name):
    return [row for row in records if row.get('method') == name]


class MemoryConnection:
    def __init__(self, *, reusable=True):
        self.proc = SimpleNamespace(returncode=None, kill=lambda: None)
        self.reusable = reusable
        self.closed = 0
        self.ended = 0
        self.turn_ctx = None

    def mark_ended(self):
        self.ended += 1
        self.reusable = False

    async def aclose(self):
        self.closed += 1
        self.reusable = False


class Control:
    def __init__(self, item=None):
        self.send_native = None
        self.item = item
        self.resolved = []
        self.closed = False
        self.flushed = False

    def flush_native(self):
        self.flushed = True
        if self.item is not None and self.send_native is not None:
            asyncio.create_task(self.send_native(self.item))

    def resolve(self, item, error=None):
        self.resolved.append((item, error))

    def close(self):
        self.closed = True


def test_aliases_and_signatures():
    assert runtime._StdioConnection is runtime.StdioConnection
    assert runtime._IdlePool is runtime.IdlePool
    assert runtime._run_pooled is runtime.run_pooled
    assert str(inspect.signature(runtime.StdioConnection.spawn)).startswith('(argv, env, preexec, workspace, *args')
    assert list(inspect.signature(runtime.run_pooled).parameters) == [
        'pool', 'key', 'open_connection', 'run', 'acc', 'control', 'register',
        'reuse_pool', 'stop_event', 'env', 'max_retries']
    assert {'acquire', 'release', 'discard', 'close_all', 'close_key', 'mark_ended',
            'active_count'} <= set(dir(runtime.IdlePool))
    assert {'on_initialize_result', 'apply_session_config', 'build_prompt_blocks',
            'handle_permission', 'handle_elicitation', 'handle_session_update',
            'on_session_info', 'on_available_commands', 'on_usage_update',
            'on_idle_tick', 'on_watchdog', 'on_turn_end_drain'} <= set(runtime.AcpTurnHooks.__dataclass_fields__)
    namespace = {}
    exec('from modules.acp_runtime import *', namespace)
    assert namespace['run_pooled'] is runtime.run_pooled
    assert namespace['_run_pooled'] is runtime.run_pooled


@async_test
async def test_transport_spawn_call_stderr_timeout_and_thread_write(tmp_path):
    proc = await asyncio.create_subprocess_exec(
        sys.executable, '-u', '-c',
        'import sys,time; sys.stderr.write("x"*30000); sys.stderr.flush(); '
        '\nfor line in sys.stdin:\n print(line.strip(),flush=True)',
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    conn = runtime.StdioConnection(proc, '额外参数', stderr_limit=1024)
    await asyncio.sleep(0.05)
    assert len(conn.stderr) == 1024
    assert 'x' in conn.stderr_tail()
    with pytest.raises(asyncio.TimeoutError):
        await conn.read(timeout=0.01)
    await asyncio.to_thread(conn.notify, 'thread/ping', {'值': 1})
    frame = await conn.read(timeout=1)
    assert frame['method'] == 'thread/ping' and frame['params'] == {'值': 1}
    assert conn.alive and conn.reusable
    await conn.aclose()
    assert conn.ended and not conn.reusable


@async_test
async def test_transport_json_rpc_and_mark_ended_callback(agent):
    _, trace, records, open_runner = agent
    ended = []
    # 使用真实假代理验证错误码、响应匹配与显式结束回调。
    binary = agent[0]
    conn = await runtime.StdioConnection.spawn(
        [str(binary)], {**os.environ, 'ACP_TRACE': str(agent[1])}, None, str(agent[1].parent),
        on_ended=lambda item: ended.append(item))
    key = conn.request('unknown', value=1)
    while True:
        frame = await conn.read()
        if runtime.StdioConnection.is_response(frame) and frame.get('id') == key:
            with pytest.raises(runtime.ProtocolError) as caught:
                conn.result(frame)
            assert caught.value.code == -32601
            break
    conn.mark_ended()
    conn.mark_ended()
    assert ended == [conn] and conn.ended and not conn.reusable
    with pytest.raises(runtime.ProtocolError):
        conn.write({'jsonrpc': '2.0'})
    await conn.aclose()


@async_test
async def test_pool_reuse_ttl_mark_ended_and_close_key():
    pool = runtime.IdlePool(2, 0.03)
    first, second = MemoryConnection(), MemoryConnection()
    assert await pool.take('a') is None
    await pool.put('a', first)
    assert pool.active_count() == 1 and pool.idle_count == 1
    assert await pool.acquire('a') is first
    await pool.release('a', first)
    await asyncio.sleep(0.06)
    await asyncio.sleep(0)
    assert first.closed == 1 and pool.active_count() == 0
    third = MemoryConnection()
    await pool.put('a', third)
    await pool.put('b', second)
    await pool.mark_ended('a')
    assert third.ended == 1 and pool.active_count() == 1
    await asyncio.gather(pool.close_all(), pool.close_all())
    assert second.closed == 1 and pool.active_count() == 0
    await pool.close()
    await pool.shutdown_all()


@async_test
async def test_pool_factory_replacement_and_concurrent_close():
    made = []
    async def factory(key):
        conn = MemoryConnection()
        made.append(conn)
        return conn
    pool = runtime.IdlePool(1, 10, factory=factory)
    first = await pool.acquire('same')
    second = await pool.acquire('same')
    assert first is not second and made == [first, second]
    await pool.put('same', first)
    await pool.put('same', second)
    assert pool.active_count() == 1 and first.closed == 1
    await asyncio.gather(*(pool.close() for _ in range(10)))
    assert pool.active_count() == 0 and second.closed == 1


@async_test
async def test_pool_cross_loop_connection_is_not_reused():
    async def other_loop():
        pool = runtime.IdlePool()
        await pool.put('k', MemoryConnection())
        return pool
    pool = await asyncio.to_thread(lambda: asyncio.run(other_loop()))
    assert await pool.take('k') is None
    assert pool.active_count() == 0


@async_test
async def test_run_pooled_retries_stale_connection_once():
    pool = runtime.IdlePool()
    stale, fresh = MemoryConnection(), MemoryConnection()
    await pool.put('k', stale)
    control = Control()
    opened, borrowed = [], []

    async def open_connection():
        opened.append(True)
        return fresh

    async def run(conn, was_borrowed):
        borrowed.append(was_borrowed)
        if conn is stale:
            raise runtime.SetupFailed('温热连接已失效')
        return 0, ''

    result = await runtime.run_pooled(
        pool=pool, key='k', open_connection=open_connection, run=run, acc={'ok': True},
        control=control, register=lambda proc: None, reuse_pool=True, stop_event=None)
    assert result == ({'ok': True}, 0, '')
    assert borrowed == [True, False] and opened == [True]
    assert stale.closed == 1 and await pool.take('k') is fresh
    assert control.closed and control.send_native is None
    await pool.close()


@async_test
async def test_run_pooled_io_retry_and_fresh_failure():
    pool = runtime.IdlePool()
    stale, fresh = MemoryConnection(), MemoryConnection()
    await pool.put('k', stale)
    calls = []

    async def run(conn, borrowed):
        calls.append(conn)
        if conn is stale:
            raise runtime.ProtocolError('断连')
        return 0, ''

    result = await runtime._run_pooled(
        pool=pool, key='k', open_connection=lambda: asyncio.sleep(0, result=fresh), run=run,
        acc=None, control=None, register=None, reuse_pool=True, stop_event=None)
    assert result == (None, 0, '') and calls == [stale, fresh]
    await pool.close()
    bad = MemoryConnection()
    async def fail(conn, borrowed):
        raise runtime.ProtocolError('新连接也失败')
    result = await runtime.run_pooled(
        pool=pool, key='x', open_connection=lambda: asyncio.sleep(0, result=bad), run=fail,
        acc='acc', control=None, register=None, reuse_pool=False, stop_event=None)
    assert result[0:2] == ('acc', 1) and '新连接也失败' in result[2]


@async_test
async def test_run_pooled_refuses_connection_with_unfinished_prompt():
    pool = runtime.IdlePool()
    conn = MemoryConnection()
    pending = asyncio.get_running_loop().create_future()
    conn._turn_runner = SimpleNamespace(pending={1: pending})
    control = TurnControl('turn', 'acp', lambda _: None)

    async def open_connection():
        return conn

    async def run(current, borrowed):
        assert current is conn and borrowed is False
        return 0, ''

    result = await runtime.run_pooled(
        pool=pool, key='k', open_connection=open_connection, run=run, acc=None,
        control=control, register=None, reuse_pool=True, stop_event=None)
    assert result == (None, 0, '')
    assert pending.cancelled() and conn.closed == 1 and pool.idle_count == 0
    assert control.closed
    await pool.close()


@async_test
async def test_terminate_process_group_real_child():
    proc = await asyncio.create_subprocess_exec(
        sys.executable, '-c', 'import time; time.sleep(30)', start_new_session=True)
    result = await runtime.terminate_process_group(proc, grace=0.01, term_timeout=0.2, kill_timeout=1)
    assert result['returncode'] is not None and result['returncode'] != 0
    assert result['terminated_by_client']


@async_test
@pytest.mark.skipif(os.name == 'nt', reason='进程组回归测试仅适用于 POSIX')
async def test_terminate_process_group_reaps_descendant_after_parent_exit(tmp_path):
    pid_file = tmp_path / 'descendant.pid'
    parent_code = (
        'import subprocess,sys; '
        'child=subprocess.Popen([sys.executable,"-c",'
        '"import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); time.sleep(30)"]); '
        'open(sys.argv[1],"w").write(str(child.pid))'
    )
    proc = await asyncio.create_subprocess_exec(
        sys.executable, '-c', parent_code, str(pid_file), start_new_session=True)
    descendant = None
    try:
        await asyncio.wait_for(proc.wait(), 2)
        assert proc.returncode == 0
        for _ in range(100):
            if pid_file.exists() and pid_file.read_text().strip():
                descendant = int(pid_file.read_text().strip())
                break
            await asyncio.sleep(0.01)
        assert descendant is not None
        result = await runtime.terminate_process_group(
            proc, grace=0.01, term_timeout=0.1, kill_timeout=0.5)
        assert result['returncode'] == 0
        assert not result['terminated_by_client']
        assert signal.SIGKILL in result['signals']
        # 孤儿进程可能短暂保留僵尸状态，只要不再运行即视为完成回收。
        for _ in range(100):
            try:
                state = Path(f'/proc/{descendant}/stat').read_text().split()[2]
            except FileNotFoundError:
                break
            if state == 'Z':
                break
            await asyncio.sleep(0.01)
        else:
            pytest.fail('直接子进程退出后，后代进程仍存活')
    finally:
        if descendant is not None:
            try:
                os.kill(descendant, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if proc.returncode is None:
            proc.kill()
            await proc.wait()


@async_test
async def test_runner_handshake_dynamic_config_and_tail_usage(agent, tmp_path):
    _, trace, records, open_runner = agent
    usages, titles, commands, drains = [], [], [], []
    hooks = runtime.AcpTurnHooks(
        on_usage_update=lambda runner, usage, update: usages.append(usage),
        on_session_info=lambda runner, update: titles.append(update['title']),
        on_available_commands=lambda runner, values, update: commands.append(values),
        on_turn_end_drain=lambda runner, frames, result: drains.append(frames))
    runner = await open_runner(model='m2', effort='high', hooks=hooks, tail=0.15)
    upload = tmp_path / '.tailai_uploads'
    upload.mkdir()
    (upload / 'a.png').write_bytes(b'\x89PNG fake')
    result = await runner.run_turn('basic', [dict(is_image=True, rel_path='a.png', mime='image/png'),
                                                dict(is_image=False, rel_path='note.txt')])
    assert result == (0, '')
    assert runner.session_id == 'new-session'
    assert runner.session_title == '原生标题' and titles == ['原生标题']
    assert commands == [[{'name': 'review', 'description': '审查'}]]
    assert {'used': 100, 'size': 1000} in usages
    assert {'used': 120, 'size': 1000} in usages
    assert {'inputTokens': 3, 'outputTokens': 2} in usages
    assert drains and drains[0]
    calls = records()
    assert methods(calls, 'session/set_mode')[0]['params']['modeId'] == 'auto'
    assert methods(calls, 'session/set_config_option')[0]['params'] == {
        'sessionId': 'new-session', 'configId': 'model', 'value': 'provider/m2'}
    assert methods(calls, 'session/set_config_option')[1]['params']['configId'] == 'thinking'
    prompt = next(row for row in calls if 'blocks' in row)
    assert '.tailai_uploads/note.txt' in prompt['blocks'][0]['text']
    assert prompt['blocks'][1]['type'] == 'image'
    assert methods(calls, 'initialized')
    await runner.close()


@async_test
async def test_runner_resume_strategies_and_empty_receipt(agent):
    _, trace, records, open_runner = agent
    runner = await open_runner(resume='history', strategy='resume_load_new', bind=False)
    await runner.open_session()
    assert runner.session_id == 'history'
    assert [row['method'] for row in records() if row['method'].startswith('session/')][0] == 'session/resume'
    await runner.close()
    trace.write_text('')
    runner = await open_runner(scenario='noid', resume='history', strategy='resume_load_id_new', bind=False)
    await runner.open_session()
    assert runner.session_id == 'history'
    await runner.close()
    trace.write_text('')
    runner = await open_runner(scenario='mismatch', resume='history', strategy='resume_id', require_id=True, bind=False)
    with pytest.raises(runtime.ProtocolError, match='不一致'):
        await runner.open_session()
    await runner.close()


@async_test
async def test_runner_load_failure_falls_back_to_new(agent):
    _, trace, records, open_runner = agent
    runner = await open_runner(resume='missing', strategy='resume_load_new', bind=False)
    state = await runner.open_session()
    assert state['sessionId'] == 'new-session' and runner.session_id == 'new-session'
    assert [row['method'] for row in records() if row['method'] in ('session/resume', 'session/load', 'session/new')] == [
        'session/resume', 'session/load', 'session/new']
    await runner.close()


@async_test
async def test_runner_resume_new_strategy_never_loads(agent):
    _, _, records, open_runner = agent
    runner = await open_runner(resume='missing', strategy='resume_new', bind=False)
    await runner.open_session()
    assert not methods(records(), 'session/load')
    await runner.close()


@async_test
async def test_runner_permission_plan_and_elicitation_custom_hooks(agent):
    _, _, records, open_runner = agent
    runner = await open_runner(permission='plan')
    assert await runner.run_turn('permission') == (0, '')
    answer = [row for row in records() if row.get('response') == 9000][0]
    assert answer['result']['outcome']['optionId'] == 'reject'
    await runner.close()
    agent[1].write_text('')
    events = []
    async def permission(runner, params, frame):
        return {'outcome': {'outcome': 'selected', 'optionId': 'custom-allow'}}
    async def elicitation(runner, params, frame):
        events.append(params['message'])
        return {'action': 'accept', 'content': {'answer': '是'}}
    async def custom(runner, method, params, frame):
        events.append((method, params['value']))
        return {'ok': True}
    hooks = runtime.AcpTurnHooks(handle_permission=permission, handle_elicitation=elicitation,
                                handle_request=custom)
    runner = await open_runner(hooks=hooks)
    assert await runner.run_turn('elicitation') == (0, '')
    assert await runner.run_turn('custom') == (0, '')
    rows = agent[2]()
    assert [row for row in rows if row.get('response') == 9001][0]['result']['action'] == 'accept'
    assert [row for row in rows if row.get('response') == 9002][0]['result'] == {'ok': True}
    assert events == ['请选择', ('custom/ask', 42)]
    await runner.close()


@async_test
async def test_runner_unknown_request_gets_method_not_found(agent):
    _, _, records, open_runner = agent
    hooks = runtime.AcpTurnHooks(handle_request=lambda runner, method, params, frame: None)
    runner = await open_runner(hooks=hooks)
    assert await runner.run_turn('custom') == (0, '')
    response = [row for row in records() if row.get('response') == 9002][0]
    assert response['error']['code'] == -32601
    await runner.close()


@async_test
async def test_runner_config_failure_warn_and_set_model_fallback(agent):
    _, _, records, open_runner = agent
    warnings = []
    hooks = runtime.AcpTurnHooks(on_warning=lambda runner, message: warnings.append(message))
    runner = await open_runner(scenario='config_fail', model='m2', config_failure='warn', hooks=hooks)
    await runner.open_session()
    assert methods(records(), 'session/set_model')[0]['params']['modelId'] == 'm2'
    assert warnings and '未生效' in warnings[0]
    await runner.close()


@async_test
async def test_runner_cancel_and_cancel_timeout(agent):
    _, trace, records, open_runner = agent
    runner = await open_runner(scenario='hold')
    stop = asyncio.Event()
    task = asyncio.create_task(runner.run_turn('hold', stop_event=stop))
    while not methods(records(), 'session/prompt'):
        await asyncio.sleep(0.005)
    stop.set()
    assert await task == (130, '本轮已取消')
    assert methods(records(), 'session/cancel')[0]['params'] == {'sessionId': 'new-session'}
    await runner.close()
    trace.write_text('')
    runner = await open_runner(scenario='badhold')
    runner.options.cancel_grace_seconds = 0.03
    stop = asyncio.Event()
    task = asyncio.create_task(runner.run_turn('hold', stop_event=stop))
    while not methods(records(), 'session/prompt'):
        await asyncio.sleep(0.005)
    stop.set()
    assert await task == (130, '本轮已取消')
    assert methods(records(), 'session/cancel')
    await runner.close()


@async_test
async def test_runner_turn_timeout_and_call_timeout(agent):
    _, trace, records, open_runner = agent
    runner = await open_runner(scenario='hold')
    with pytest.raises(TimeoutError, match='回合超时'):
        await runner.run_turn('hold', timeout=0.05)
    for _ in range(50):
        if methods(records(), 'session/cancel'):
            break
        await asyncio.sleep(0.02)
    assert methods(records(), 'session/cancel')
    await runner.close()
    trace.write_text('')
    runner = await open_runner(initialize=False, bind=False)
    # 不启动读取循环时，请求超时必须由 call 的 timeout 保护并回收连接。
    runner._reader_task = asyncio.create_task(asyncio.sleep(10))
    with pytest.raises(asyncio.TimeoutError):
        await runner.call('session/new', {'cwd': str(agent[1].parent)}, timeout=0.01)
    assert not runner.pending
    await runner.close()


@async_test
async def test_runner_idle_watchdog_and_steer(agent):
    _, trace, records, open_runner = agent
    ticks = []
    async def idle(runner, seconds, draining):
        ticks.append(seconds)
        return False
    async def watchdog(runner, seconds):
        return '看门狗结束'
    hooks = runtime.AcpTurnHooks(on_idle_tick=idle, on_watchdog=watchdog)
    runner = await open_runner(scenario='hold', hooks=hooks)
    runner.options.idle_poll_seconds = 0.01
    assert await runner.run_turn('hold') == (1, '看门狗结束')
    assert ticks and not runner.conn.reusable
    await runner.close()
    trace.write_text('')
    handoffs = []
    hooks = runtime.AcpTurnHooks(on_steer_handoff=lambda runner, item, old, new, result: handoffs.append(new))
    runner = await open_runner(scenario='steer', hooks=hooks)
    control = TurnControl('turn', 'acp', lambda _: None)
    item = control.submit('steer-1', '追加内容', [])
    assert await runner.run_turn('开始', control=control) == (0, '')
    assert control.items[item['id']]['status'] == 'accepted' and handoffs
    prompts = [row for row in records() if 'blocks' in row]
    assert len(prompts) == 2 and prompts[1]['blocks'][0]['text'] == '追加内容'
    assert control.send_native is None
    await runner.close()


@async_test
async def test_title_registry_registration_echo_and_unregister():
    class TitleConnection:
        def __init__(self):
            self.reusable = True
            self.session_id = 's1'
            self.calls = []
        def request(self, method, **params):
            self.calls.append((method, params))
            return len(self.calls)
    registry = runtime.TitleConnectionRegistry()
    conn = TitleConnection()
    registry.register(conn)
    assert await registry.sync_title('s1', '标题') == 1
    assert await registry.sync_title('s1', '标题') == 0
    assert conn.calls == [('session/set_title', {'sessionId': 's1', 'title': '标题'})]
    assert conn._title_requests == {1}
    registry.unregister(conn)
    assert await registry.sync_title('s1', '新标题') == 0
    runtime.register_title_connection(conn, 'thread-1')
    assert conn in runtime._ACTIVE_CONNECTIONS
    runtime.unregister_title_connection(conn)
    assert conn not in runtime._ACTIVE_CONNECTIONS


def test_pool_adapter_spec_registry_register_get_iter_and_replace(monkeypatch):
    monkeypatch.setattr(runtime, 'POOL_ADAPTERS', {})
    run = lambda **kwargs: None
    spec = runtime.PoolAdapterSpec('droid', ['droid'], run)

    assert spec.adapter_id == 'droid' and spec.engines == ('droid',)
    assert spec.run_fn is run and spec.supports_pool is True
    assert spec.prewarm_fn is None and spec.close_fn is None
    assert runtime.register_pool_adapter(spec) is spec
    assert runtime.get_pool_adapter('droid') is spec
    assert runtime.get_pool_adapter('missing') is None

    snapshot = runtime.iter_pool_adapters()
    assert snapshot == (spec,)
    replacement = runtime.PoolAdapterSpec(
        'droid', ('droid',), run, prewarm_fn=lambda **kwargs: None,
        close_fn=lambda: None, supports_pool=False)
    runtime.register_pool_adapter(replacement)
    assert runtime.get_pool_adapter('droid') is replacement
    assert snapshot == (spec,)
    assert runtime.iter_pool_adapters() == (replacement,)

    with pytest.raises(ValueError, match='adapter_id'):
        runtime.PoolAdapterSpec('', ('droid',), run)
    with pytest.raises(TypeError, match='PoolAdapterSpec'):
        runtime.register_pool_adapter(object())


@async_test
async def test_close_all_registered_pools_calls_supported_closers_and_isolates_errors(monkeypatch):
    monkeypatch.setattr(runtime, 'POOL_ADAPTERS', {})
    calls = []

    async def close_first():
        calls.append('first')

    def close_second():
        calls.append('second')

    def close_broken():
        calls.append('broken')
        raise RuntimeError('关闭失败')

    run = lambda **kwargs: None
    for spec in (
            runtime.PoolAdapterSpec('first', ('first',), run, close_fn=close_first),
            runtime.PoolAdapterSpec('unsupported', ('unsupported',), run,
                                    close_fn=lambda: calls.append('unsupported'), supports_pool=False),
            runtime.PoolAdapterSpec('no-close', ('no-close',), run),
            runtime.PoolAdapterSpec('second', ('second',), run, close_fn=close_second),
            runtime.PoolAdapterSpec('broken', ('broken',), run, close_fn=close_broken)):
        runtime.register_pool_adapter(spec)

    assert await runtime.close_all_registered_pools() is None
    assert calls == ['first', 'second', 'broken']


@pytest.fixture
def clean_pool_coordinator(monkeypatch):
    runtime.POOL_COORDINATOR.reset()
    runtime.set_pool_draining(False)
    monkeypatch.setattr(runtime.hub_config, 'CLI_POOL_MAX_TOTAL', 8)
    yield
    runtime.POOL_COORDINATOR.reset()
    runtime.set_pool_draining(False)


@async_test
async def test_prewarm_with_spec_success_already_warm_and_releases_reservation(clean_pool_coordinator):
    pool = runtime.IdlePool()
    conn = MemoryConnection()
    calls = 0

    async def spawn_and_init():
        nonlocal calls
        calls += 1
        assert runtime.POOL_COORDINATOR.starting_count() == 1
        return conn

    try:
        assert await runtime.prewarm_with_spec(
            pool=pool, key='key', spawn_and_init_fn=spawn_and_init) == {
                'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
        assert pool.idle_count == 1 and conn.closed == 0
        assert runtime.POOL_COORDINATOR.starting_count() == 0
        assert await runtime.prewarm_with_spec(
            pool=pool, key='key', spawn_and_init_fn=spawn_and_init) == {
                'ok': True, 'prewarmed': False, 'reason': 'already_warm'}
        assert calls == 1
    finally:
        await pool.close()
    assert conn.closed == 1


@async_test
async def test_prewarm_with_spec_refuses_draining_without_spawning(clean_pool_coordinator):
    pool = runtime.IdlePool()
    called = False

    async def spawn_and_init():
        nonlocal called
        called = True
        return MemoryConnection()

    try:
        runtime.set_pool_draining(True)
        assert await runtime.prewarm_with_spec(
            pool=pool, key='key', spawn_and_init_fn=spawn_and_init) == {
                'ok': True, 'prewarmed': False, 'reason': 'draining'}
        assert not called and pool.idle_count == 0
        assert runtime.POOL_COORDINATOR.starting_count() == 0
    finally:
        runtime.set_pool_draining(False)
        await pool.close()


@async_test
async def test_prewarm_with_spec_closes_connection_when_draining_during_init(clean_pool_coordinator):
    pool = runtime.IdlePool()
    conn = MemoryConnection()

    async def spawn_and_init():
        assert runtime.POOL_COORDINATOR.starting_count() == 1
        runtime.set_pool_draining(True)
        return conn

    try:
        assert await runtime.prewarm_with_spec(
            pool=pool, key='key', spawn_and_init_fn=spawn_and_init) == {
                'ok': True, 'prewarmed': False, 'reason': 'draining'}
        assert conn.closed == 1 and pool.idle_count == 0
        assert runtime.POOL_COORDINATOR.starting_count() == 0
    finally:
        runtime.set_pool_draining(False)
        await pool.close()


@async_test
async def test_prewarm_with_spec_capacity_full_does_not_spawn(clean_pool_coordinator, monkeypatch):
    monkeypatch.setattr(runtime.hub_config, 'CLI_POOL_MAX_TOTAL', 1)
    pool = runtime.IdlePool()
    busy = MemoryConnection()
    pool.track_borrowed(busy)
    called = False

    async def spawn_and_init():
        nonlocal called
        called = True
        return MemoryConnection()

    try:
        assert await runtime.prewarm_with_spec(
            pool=pool, key='key', spawn_and_init_fn=spawn_and_init) == {
                'ok': True, 'prewarmed': False, 'reason': 'pool_full'}
        assert not called and pool.idle_count == 0
        assert runtime.POOL_COORDINATOR.starting_count() == 0
    finally:
        pool.untrack_borrowed(busy)
        await busy.aclose()
        await pool.close()


@async_test
async def test_prewarm_with_spec_init_failure_cleans_partial_connection_and_reservation(
        clean_pool_coordinator):
    pool = runtime.IdlePool()
    conn = MemoryConnection()

    async def spawn_and_init():
        assert runtime.POOL_COORDINATOR.starting_count() == 1
        try:
            raise RuntimeError('握手失败')
        finally:
            # 交接前的半初始化资源由 spawn 回调负责关闭。
            await conn.aclose()

    try:
        assert await runtime.prewarm_with_spec(
            pool=pool, key='key', spawn_and_init_fn=spawn_and_init) == {
                'ok': True, 'prewarmed': False, 'reason': 'prewarm_failed'}
        assert conn.closed == 1 and pool.idle_count == 0
        assert runtime.POOL_COORDINATOR.starting_count() == 0
    finally:
        await pool.close()


@async_test
async def test_prewarm_with_spec_put_failure_closes_handed_off_connection(
        clean_pool_coordinator, monkeypatch):
    pool = runtime.IdlePool()
    conn = MemoryConnection()

    async def spawn_and_init():
        return conn

    async def fail_put(key, current):
        assert key == 'key' and current is conn
        raise RuntimeError('回池失败')

    monkeypatch.setattr(pool, 'put', fail_put)
    try:
        assert await runtime.prewarm_with_spec(
            pool=pool, key='key', spawn_and_init_fn=spawn_and_init) == {
                'ok': True, 'prewarmed': False, 'reason': 'prewarm_failed'}
        assert conn.closed == 1 and pool.idle_count == 0
        assert runtime.POOL_COORDINATOR.starting_count() == 0
    finally:
        await pool.close()


@async_test
async def test_verify_stop_reusable_rejects_steered_connection(monkeypatch):
    class SteerConn:
        def __init__(self):
            self.alive = True
            self.proc = SimpleNamespace(pid=12345, returncode=None)
            self.used_turn_tokens = {'tok'}
            self.reusable = False
            self._steer_used = True

    monkeypatch.setattr(runtime, 'find_descendant_pids', lambda pid: (True, []))
    monkeypatch.setattr(runtime, 'scan_turn_token_pids', lambda tokens, exclude=None: [])
    conn = SteerConn()
    assert await runtime._verify_stop_reusable(conn, cancel_ok=True, converged=True) is False
    assert conn.reusable is False
    conn._steer_used = False
    assert await runtime._verify_stop_reusable(conn, cancel_ok=True, converged=True) is True
    assert conn.reusable is True


@async_test
async def test_run_pooled_rejects_steered_connection_from_pool():
    pool = runtime.IdlePool()
    stale = MemoryConnection()
    stale._steer_used = True
    await pool.put('k', stale)
    borrowed_flags = []

    async def open_connection():
        return MemoryConnection()

    async def run(conn, borrowed):
        borrowed_flags.append(borrowed)
        return 0, ''

    result = await runtime.run_pooled(
        pool=pool, key='k', open_connection=open_connection, run=run, acc=None,
        control=None, register=None, reuse_pool=True, stop_event=None)
    assert result == (None, 0, '') and borrowed_flags == [True]
    assert stale.closed == 1 and pool.idle_count == 0

    fresh = MemoryConnection()

    async def run_steer(conn, borrowed):
        conn._steer_used = True
        return 0, ''

    result = await runtime.run_pooled(
        pool=pool, key='k2', open_connection=lambda: asyncio.sleep(0, result=fresh),
        run=run_steer, acc=None, control=None, register=None, reuse_pool=True, stop_event=None)
    assert result == (None, 0, '')
    assert fresh.closed == 1 and pool.idle_count == 0
    await pool.close()
