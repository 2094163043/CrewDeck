"""通过独立子进程验证 Pi RPC 的回执、流和连接复用。"""
import asyncio
import json
import sys
from functools import wraps
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from modules import acp_runtime, pi_rpc_server
from modules.acp_runtime import StdioConnection
from modules.cli_runners import StreamTurnAccumulator
from modules.pi_rpc_server import close_pi_pool, prewarm_pi_rpc_server, run_pi_rpc_server
from modules.slash_commands import _reap_probe
from modules.turn_control import TurnControl


def async_test(test):
    @wraps(test)
    def run(*args, **kwargs):
        async def scenario():
            async with asyncio.timeout(15):
                await test(*args, **kwargs)
        asyncio.run(scenario())
    return run


FAKE = r'''
import json, os, sys
from pathlib import Path
from uuid import uuid4

models = [dict(provider='local', id='base', contextWindow=1024),
          dict(provider='tailai_gateway', id='remote/reasoner', contextWindow=8192)]
folder = Path.cwd() / 'sessions'
folder.mkdir(exist_ok=True)
session_id = sys.argv[sys.argv.index('--session-id')+1]
file = folder / ('stamp_' + session_id + '.jsonl')
model, thinking = models[0], 'medium'
active = False
mode = None
steers = []

def trace(**record):
    with Path('pi-trace').open('a') as stream:
        print(json.dumps(dict(pid=os.getpid(), **record)), file=stream)

def emit(kind, **fields):
    print(json.dumps(dict(type=kind, **fields), ensure_ascii=False), flush=True)

def reply(key, command, data=None, error=None):
    emit('response', id=key, command=command, data=data, success=error is None, error=error)

def assistant(text, error=None):
    emit('message_start', message=dict(role='assistant'))
    if text:
        emit('message_update', assistantMessageEvent=dict(type='text_delta', contentIndex=0, delta=text))
    emit('message_end', message=dict(role='assistant', content=[dict(type='text',text=text)],
         usage=dict(input=9, output=4, cacheRead=3, cacheWrite=2), stopReason='error' if error else 'stop',
         errorMessage=error))

def settle():
    global active
    active = False
    emit('agent_settled', aborted=False)

def finish():
    emit('turn_end')
    emit('agent_end', willRetry=False)
    settle()

trace(argv=sys.argv[1:])
for line in sys.stdin:
    req = json.loads(line)
    key, command = req.get('id'), req['type']
    trace(command=command, args={k:v for k,v in req.items() if k not in ('images','type')},
          images=[(item['mimeType'], len(item['data'])) for item in req.get('images', [])])
    if command == 'get_state':
        reply(key, command, dict(sessionId=session_id, sessionFile=str(file), model=model,
                                 thinkingLevel=thinking, isStreaming=active, pendingMessageCount=0))
    elif command == 'get_available_models':
        reply(key, command, dict(models=models))
    elif command == 'set_model':
        model = next(item for item in models if item['id'] == req['modelId'] and item['provider'] == req['provider'])
        reply(key, command, model)
    elif command == 'set_thinking_level':
        thinking = req['level']
        reply(key, command)
    elif command == 'new_session':
        session_id = str(uuid4())
        file = folder / ('stamp_' + session_id + '.jsonl')
        model, thinking = models[0], 'medium'
        reply(key, command, dict(cancelled=False))
    elif command == 'switch_session':
        file = Path(req['sessionPath'])
        session_id = file.stem.split('_', 1)[1]
        model, thinking = models[0], 'medium'
        reply(key, command, dict(cancelled=False))
    elif command == 'prompt':
        mode = req['message'].splitlines()[-1]
        if mode == 'handled':
            reply(key, command, dict(disposition='handled'))
            continue
        file.touch()
        reply(key, command, dict(disposition='started'))
        active = True
        emit('agent_start')
        if mode == 'hold':
            assistant('', '暂时不可用')
            emit('agent_end', willRetry=True)
            emit('agent_start')
            emit('message_start', message=dict(role='assistant'))
            emit('message_update', assistantMessageEvent=dict(type='thinking_delta', contentIndex=0, delta='思考'))
            emit('tool_execution_start', toolCallId='tool', toolName='read', args=dict(path='x'))
            emit('tool_execution_update', toolCallId='tool', toolName='read', partialResult=dict(content='部分'))
            emit('tool_execution_end', toolCallId='tool', toolName='read', result=dict(content='完成'))
        elif mode == 'cancel':
            emit('tool_execution_start', toolCallId='cancel', toolName='read', args={})
        elif mode == 'extension':
            emit('extension_ui_request', id='notify', method='notify')
            emit('extension_ui_request', id='confirm', method='confirm', message='允许写入？')
        elif mode == 'late':
            assistant('即将结束')
            finish()
        else:
            assistant(f'{model["id"]}:{thinking}')
            finish()
    elif command == 'steer':
        if mode == 'late':
            reply(key, command, dict(disposition='queued'))
            continue
        steers.append((key, req['message']))
        if len(steers) == 2:
            reply('wrong-id', command, error='此回执无关')
            for req_id, text in reversed(steers):
                reply(req_id, command, dict(disposition='queued'), error='拒绝追加' if text == 'fail' else None)
            assistant('最终\u2028正文')
            finish()
    elif command == 'extension_ui_response':
        assert key == 'confirm' and req['cancelled'] is True
        assistant('对话框已取消')
        finish()
    elif command in ('clear_queue', 'abort'):
        reply(key, command)
'''


@async_test
async def test_reap_probe_cleans_stdio_connection_tasks():
    """公共 ACP 连接的 stderr 缓冲区不是任务，回收时应取消两个后台任务。"""
    proc = SimpleNamespace(
        stdin=SimpleNamespace(is_closing=Mock(return_value=False), close=Mock()),
        wait=AsyncMock(return_value=0), kill=Mock(), stderr=asyncio.StreamReader(),
    )
    conn = StdioConnection(proc)
    conn._flush_task = asyncio.create_task(asyncio.Event().wait())
    tasks = (conn._stderr_task, conn._flush_task)
    try:
        assert isinstance(conn._stderr, bytearray)
        await _reap_probe(conn)
        proc.stdin.close.assert_called_once_with()
        proc.wait.assert_awaited_once_with()
        proc.kill.assert_not_called()
        assert all(task.cancelled() for task in tasks)
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.fixture
def pi(tmp_path):
    binary = tmp_path / 'pi'
    binary.write_text(f'#!{sys.executable}\n' + FAKE)
    binary.chmod(0o755)
    procs = []

    async def run(prompt='ok', *, permission='auto', env=None, resume=None, model='', effort='',
                  control=None, progress=None, stop_event=None, reuse=True):
        acc = StreamTurnAccumulator('pi', resumed=bool(resume))
        return await run_pi_rpc_server(
            binary=str(binary), env={'HOME': str(tmp_path), **(env or {})}, preexec=None,
            workspace=str(tmp_path), prompt=prompt, model=model, effort=effort, permission=permission,
            resume=resume, attachments=[], control=control or TurnControl('turn', 'rpc', lambda _: None),
            acc=acc, progress=(lambda: progress(acc)) if progress else lambda: None,
            register=procs.append, reuse_pool=reuse, stop_event=stop_event,
        )

    def trace():
        return [json.loads(line) for line in (tmp_path / 'pi-trace').read_text().splitlines()]

    return run, trace, procs


def test_pi_pool_adapter_registered():
    spec = acp_runtime.get_pool_adapter('pi-rpc')
    assert isinstance(spec, acp_runtime.PoolAdapterSpec)
    assert acp_runtime.POOL_ADAPTERS['pi-rpc'] is spec
    assert spec.adapter_id == 'pi-rpc'
    assert spec.engines == ('pi',)
    assert spec.run_fn is run_pi_rpc_server
    assert spec.prewarm_fn is prewarm_pi_rpc_server
    assert spec.close_fn is close_pi_pool
    assert spec.supports_pool is True


@async_test
async def test_prewarm_uses_shared_coordinator_and_reuses_run_process(pi, tmp_path, monkeypatch):
    run, _, procs = pi
    await close_pi_pool()
    binary = tmp_path / 'pi'
    env = {'HOME': str(tmp_path)}
    calls = []
    shared_prewarm = pi_rpc_server.prewarm_with_spec

    async def tracked_prewarm(**kwargs):
        calls.append(kwargs)
        return await shared_prewarm(**kwargs)

    monkeypatch.setattr(pi_rpc_server, 'prewarm_with_spec', tracked_prewarm)
    try:
        first = await prewarm_pi_rpc_server(
            binary=str(binary), env=env, preexec=None, workspace=str(tmp_path))
        assert first == {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
        assert len(calls) == 1
        assert calls[0]['pool'] is pi_rpc_server._POOL
        assert calls[0]['key'] == pi_rpc_server._pool_key(
            str(binary), str(tmp_path), 'auto', env, pi_rpc_server._POOL_ENV_KEYS)
        assert callable(calls[0]['spawn_and_init_fn'])
        conn, = list(pi_rpc_server._POOL.entries)
        prewarmed_proc = conn.proc

        again = await prewarm_pi_rpc_server(
            binary=str(binary), env=env, preexec=None, workspace=str(tmp_path))
        assert again == {'ok': True, 'prewarmed': False, 'reason': 'already_warm'}
        assert len(calls) == 2

        acc, rc, error = await run()
        assert rc == 0, error
        assert procs == [prewarmed_proc]
    finally:
        await close_pi_pool()


@async_test
async def test_session_and_model_isolation_and_gateway_revision(pi):
    run, trace, procs = pi
    env = {'TAILAI_GATEWAY_REV': 'provider:1'}
    try:
        first, rc, error = await run(env=env, model='tailai_gateway/remote/reasoner', effort='high')
        assert rc == 0, error
        assert (first.content, first.context_window) == ('remote/reasoner:high', 8192)
        second, rc, error = await run(env=env)
        assert rc == 0, error
        assert second.content == 'base:medium' and second.session_id != first.session_id
        switched, rc, error = await run(env=env, resume=first.session_id, model='base', effort='low')
        assert rc == 0, error
        assert switched.session_id == first.session_id and switched.content == 'base:low'
        same, rc, error = await run(env=env, resume=first.session_id)
        assert rc == 0, error
        assert same.content == 'base:low'
        current, rc, error = await run(env={'TAILAI_GATEWAY_REV': 'provider:2'}, resume=first.session_id)
        assert rc == 0, error
        assert current.session_id == first.session_id
        missing, rc, error = await run(resume='b666df0c-0a7a-4bc6-9f53-081811e96cae')
        assert rc != 0 and '不存在' in error and not missing.content
        assert procs[0] is procs[1] is procs[2] is procs[3]
        assert procs[4] is not procs[3]
        assert procs[5].returncode is not None
        frames = trace()
        commands = [f.get('command') for f in frames]
        assert commands.count('new_session') == commands.count('switch_session') == 1
        assert [f['args']['modelId'] for f in frames if f.get('command') == 'set_model'] == ['remote/reasoner']
    finally:
        await close_pi_pool()
    assert all(proc.returncode is not None for proc in procs)


@async_test
async def test_steer_receipts_images_and_settled(pi, tmp_path):
    run, trace, _ = pi
    uploads = tmp_path / '.tailai_uploads'
    uploads.mkdir()
    (uploads / 'sample.png').write_bytes(b'picture')
    files = [dict(rel_path='sample.png', is_image=True, mime='image/png'),
             dict(rel_path='guide.txt', is_image=False)]
    control = TurnControl('turn', 'rpc', lambda _: None)
    submitted = False

    def progress(acc):
        nonlocal submitted
        if not submitted and acc.tool_events and acc.tool_events[-1]['status'] == 'done':
            submitted = True
            control.submit('ok', 'correct', files)
            control.submit('bad', 'fail', [])

    acc, rc, error = await run('hold', control=control, progress=progress, reuse=False)
    assert rc == 0, error
    assert control.items['ok']['status'] == 'accepted' and control.items['bad']['status'] == 'failed'
    assert control.items['bad']['error'] == '拒绝追加'
    assert (acc.content, acc.thinking, acc.errors) == ('最终\u2028正文', '思考', [])
    assert (acc.input_tokens, acc.output_tokens, acc.cached_tokens) == (28, 8, 6)
    assert acc.tool_events[0]['status'] == 'done' and '完成' in acc.tool_events[0]['output']
    sent = next(f for f in trace() if f.get('command') == 'steer' and f['images'])
    assert sent['args']['message'] == 'correct\n.tailai_uploads/guide.txt'
    assert sent['images'] == [['image/png', 12]]


@async_test
async def test_extension_ui_and_handled_disposition(pi):
    run, trace, procs = pi
    try:
        acc, rc, error = await run('extension', permission='plan')
        assert rc == 0, error
        assert acc.content == '对话框已取消'
        handled, rc, error = await run('handled', permission='plan')
        assert rc == 0, error
        assert not handled.content and procs[0] is procs[1]
        frames = trace()
        replies = [f['args'] for f in frames if f.get('command') == 'extension_ui_response']
        assert replies == [dict(id='confirm', cancelled=True)]
        argv = frames[0]['argv']
        # 只读规划必须保留读取工具，且不得启用 bash/edit/write 等写工具。
        tools = argv[argv.index('--tools') + 1].split(',')
        assert tools == ['read', 'grep', 'find', 'ls']
        assert '--no-tools' not in argv and '--no-mcp' in argv
        assert not {'bash', 'edit', 'write'} & set(tools)
    finally:
        await close_pi_pool()


@async_test
async def test_late_steer_is_cleared(pi):
    run, trace, _ = pi
    control = TurnControl('turn', 'rpc', lambda _: None)

    def progress(acc):
        if acc.content:
            control.submit('late', 'late', [])

    try:
        _, rc, error = await run('late', control=control, progress=progress)
        assert rc == 0, error
        assert control.items['late']['status'] == 'failed'
        assert any(f.get('command') == 'clear_queue' for f in trace())
    finally:
        await close_pi_pool()


@async_test
async def test_abort_discards_connection(pi):
    run, trace, procs = pi
    stop = asyncio.Event()
    try:
        _, rc, error = await run('cancel', stop_event=stop, progress=lambda acc: stop.set() if acc.tool_events else None)
        assert rc == 130 and error == '本轮已取消'
        assert any(f.get('command') == 'abort' for f in trace())
        assert procs[0].returncode is not None
        await run()
        assert procs[0] is not procs[1]
    finally:
        await close_pi_pool()
