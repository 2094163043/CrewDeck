"""用独立伪进程验证三个原生适配器的实时提问与原轮续跑。"""
import asyncio
import json
import sys
from functools import wraps

import pytest

from modules.agy_acp_server import close_agy_pool, run_agy_acp_server
from modules.cli_runners import StreamTurnAccumulator
from modules.codex_server import close_codex_pool, run_codex_server
from modules.pi_rpc_server import close_pi_pool, run_pi_rpc_server
from modules.turn_control import TurnControl


def async_test(test):
    @wraps(test)
    def run(*args, **kwargs):
        async def scenario():
            async with asyncio.timeout(12):
                await test(*args, **kwargs)
        asyncio.run(scenario())
    return run


def executable(tmp_path, name, source):
    binary = tmp_path / name
    binary.write_text(f'#!{sys.executable}\n' + source)
    binary.chmod(0o755)
    return str(binary)


def trace_rows(tmp_path, name):
    path = tmp_path / name
    return [json.loads(line) for line in path.read_text().splitlines()]


AGY_FAKE = r'''
import json, os, sys
from pathlib import Path

session, active, count = None, None, 0

def emit(**frame):
    print(json.dumps(dict(jsonrpc='2.0', **frame), ensure_ascii=False), flush=True)

def trace(**record):
    with Path('agy-trace').open('a') as stream:
        print(json.dumps(dict(pid=os.getpid(), **record), ensure_ascii=False), file=stream)

def body(text):
    emit(method='session/update', params=dict(sessionId=session,
         update=dict(sessionUpdate='agent_message_chunk', content=dict(type='text', text=text))))

def end():
    emit(id=active, result=dict(stopReason='end_turn'))

def config():
    return dict(sessionId=session, configOptions=[])

def ask():
    emit(id=7001, method='elicitation/create', params=dict(
        message='请选择部署方式', requestedSchema=dict(type='object', required=['q1'], properties=dict(
            q1=dict(type='string', title='部署方式', oneOf=[
                dict(const='A', title='自动'), dict(const='B', title='手动'), dict(const='Other', title='Other')]),
            q1_other=dict(type='string', title='其他说明')))))

for line in sys.stdin:
    frame = json.loads(line)
    key, method = frame.get('id'), frame.get('method')
    p = frame.get('params') or {}
    if not method:
        trace(reply=key, result=frame.get('result'), error=frame.get('error'))
        if key == 7001:
            result = frame.get('result') or {}
            if result.get('action') == 'accept':
                body('已提交：' + json.dumps(result.get('content'), ensure_ascii=False, sort_keys=True))
            else:
                body('提问动作：' + str(result.get('action')))
            end()
        elif key == 7002:
            body('无头正文')
            end()
        continue
    trace(method=method, params=p)
    if method == 'initialize':
        emit(id=key, result=dict(protocolVersion=1, agentCapabilities={}))
    elif method == 'session/new':
        count += 1
        session = f'{os.getpid()}-{count}'
        emit(id=key, result=config())
    elif method.startswith('session/set_'):
        emit(id=key, result=config())
    elif method == 'session/cancel':
        trace(cancelled=active)
    elif method == 'session/prompt':
        active = key
        text = p['prompt'][0]['text']
        if text == 'question':
            ask()
        else:
            body('无头正文')
            end()
'''


CODEX_FAKE = r'''
import json, os, sys
from pathlib import Path

def emit(**frame):
    print(json.dumps(frame, ensure_ascii=False), flush=True)

def trace(**record):
    with Path('codex-trace').open('a') as stream:
        print(json.dumps(dict(pid=os.getpid(), **record), ensure_ascii=False), file=stream)

def event(method, **params):
    emit(method=method, params=params)

def finish(status='completed'):
    event('turn/completed', threadId='t', turn=dict(id='u', status=status, error={}))

def ask(mode):
    if mode == 'mcp':
        emit(id=6001, method='mcpServer/elicitation/request', params=dict(
            threadId='t', message='MCP 提问', requestedSchema=dict(type='object', properties=dict(
                q1=dict(type='string', oneOf=[dict(const='A', title='自动'), dict(const='Other', title='Other')]),
                q1_other=dict(type='string')))))
    else:
        emit(id=5001, method='item/tool/requestUserInput', params=dict(
            threadId='t', turnId='u', questions=[dict(id='q1', question='选择方案', options=[
                dict(label='自动', value='A'), dict(label='手动', value='B')])]))

for line in sys.stdin:
    msg = json.loads(line)
    key, method = msg.get('id'), msg.get('method')
    trace(request=msg)
    if method == 'initialize':
        emit(id=key, result={})
    elif method == 'thread/start':
        emit(id=key, result=dict(thread=dict(id='t')))
    elif method == 'turn/start':
        mode = msg['params']['input'][0]['text']
        emit(id=key, result=dict(turn=dict(id='u')))
        ask(mode)
    elif key == 5001:
        event('item/completed', threadId='t', turnId='u', item=dict(
            id='answer', type='agentMessage', phase='final_answer',
            text='Codex 已提交：' + json.dumps(msg.get('result'), ensure_ascii=False, sort_keys=True)))
        finish()
    elif key == 6001:
        result = msg.get('result') or {}
        event('item/completed', threadId='t', turnId='u', item=dict(
            id='answer', type='agentMessage', phase='final_answer', text='MCP 动作：' + str(result.get('action'))))
        finish('cancelled' if result.get('action') == 'cancel' else 'completed')
'''


PI_FAKE = r'''
import json, os, sys
from pathlib import Path
from uuid import uuid4

session_id = sys.argv[sys.argv.index('--session-id') + 1]
session_file = Path.cwd() / 'sessions' / (session_id + '.jsonl')
session_file.parent.mkdir(exist_ok=True)
model = dict(provider='local', id='base', contextWindow=1024)

def emit(kind, **fields):
    print(json.dumps(dict(type=kind, **fields), ensure_ascii=False), flush=True)

def trace(**record):
    with Path('pi-trace').open('a') as stream:
        print(json.dumps(dict(pid=os.getpid(), **record), ensure_ascii=False), file=stream)

def reply(key, command, data=None):
    emit('response', id=key, command=command, success=True, data=data)

def finish(text):
    emit('message_start', message=dict(role='assistant'))
    emit('message_update', assistantMessageEvent=dict(type='text_delta', contentIndex=0, delta=text))
    emit('message_end', message=dict(role='assistant', content=[dict(type='text', text=text)],
         usage=dict(input=1, output=1, cacheRead=0, cacheWrite=0), stopReason='stop'))
    emit('agent_settled', aborted=False)

for line in sys.stdin:
    req = json.loads(line)
    key, command = req.get('id'), req['type']
    trace(request=req)
    if command == 'get_state':
        reply(key, command, dict(sessionId=session_id, sessionFile=str(session_file), model=model,
                                 thinkingLevel='medium', isStreaming=False, pendingMessageCount=0))
    elif command == 'prompt':
        mode = req['message']
        session_file.touch()
        reply(key, command, dict(disposition='started'))
        emit('agent_start')
        if mode == 'select':
            emit('extension_ui_request', id='ui1', method='select', message='选择方案',
                 options=[dict(label='自动', value='A'), dict(label='手动', value='B')])
        elif mode == 'confirm':
            emit('extension_ui_request', id='ui2', method='confirm', message='允许继续？')
        elif mode == 'input':
            emit('extension_ui_request', id='ui3', method='input', message='请输入说明')
        else:
            emit('extension_ui_request', id='ui4', method='input', message='无头输入')
    elif command == 'extension_ui_response':
        expected = {'ui1': 'select', 'ui2': 'confirm', 'ui3': 'input', 'ui4': 'input'}[key]
        if req.get('cancelled') is True:
            finish('无头已取消')
        elif expected == 'confirm':
            finish('确认结果：' + str(req.get('confirmed')).lower())
        else:
            finish('输入结果：' + str(req.get('value')))
    elif command in ('clear_queue', 'abort'):
        reply(key, command)
'''


def agy_runner(tmp_path):
    binary = executable(tmp_path, 'agy', AGY_FAKE)
    procs = []

    async def run(prompt='ok', *, control=None, stop_event=None, reuse=True):
        acc = StreamTurnAccumulator('agy')
        result = await run_agy_acp_server(
            binary=binary, env={'HOME': str(tmp_path)}, preexec=None, workspace=str(tmp_path),
            prompt=prompt, model='', effort='', permission='auto', resume=None, attachments=[],
            control=control or TurnControl('agy-turn', 'acp', lambda _: None),
            acc=acc, progress=lambda: None, register=procs.append,
            reuse_pool=reuse, stop_event=stop_event,
        )
        return result

    return run, procs


def codex_runner(tmp_path):
    binary = executable(tmp_path, 'codex', CODEX_FAKE)
    procs = []

    async def run(prompt='question', *, control=None, reuse=False):
        acc = StreamTurnAccumulator('codex')
        result = await run_codex_server(
            binary=binary, env={'HOME': str(tmp_path)}, preexec=None, workspace=str(tmp_path),
            prompt=prompt, model='', effort='', permission='auto', resume=None, attachments=[],
            control=control or TurnControl('codex-turn', 'app-server', lambda _: None),
            acc=acc, progress=lambda: None, register=procs.append, reuse_pool=reuse,
        )
        return result

    return run, procs


def pi_runner(tmp_path):
    binary = executable(tmp_path, 'pi', PI_FAKE)
    procs = []

    async def run(prompt, *, control=None, reuse=False):
        acc = StreamTurnAccumulator('pi')
        result = await run_pi_rpc_server(
            binary=binary, env={'HOME': str(tmp_path)}, preexec=None, workspace=str(tmp_path),
            prompt=prompt, model='', effort='', permission='auto', resume=None, attachments=[],
            control=control or TurnControl('pi-turn', 'rpc', lambda _: None),
            acc=acc, progress=lambda: None, register=procs.append,
            reuse_pool=reuse, stop_event=None,
        )
        return result

    return run, procs


def question_control(adapter):
    opened = asyncio.Event()
    events = []

    def on_question(payload, action):
        events.append((payload, action))
        if action == 'opened':
            opened.set()

    control = TurnControl(f'{adapter}-turn', adapter, lambda _: None, on_question=on_question)
    return control, opened, events


@async_test
async def test_agy_submit_skip_stop_and_headless_pool_reuse(tmp_path):
    run, procs = agy_runner(tmp_path)
    try:
        control, opened, events = question_control('acp')
        task = asyncio.create_task(run('question', control=control))
        await asyncio.wait_for(opened.wait(), 2)
        assert control.awaiting_input
        payload = control.pending_question
        assert payload['engine'] == 'agy' and payload['turn_id'] == 'acp-turn'
        assert payload['questions'][0]['allow_other']
        control.answer_question(payload['id'], 'submit', {
            'q1': {'selected': ['A'], 'other_text': '自定义回复'},
        })
        acc, rc, error = await task
        assert (rc, error, acc.content) == (
            0, '', '已提交：{"q1": "A", "q1_other": "自定义回复"}',
        )
        initialize = next(row for row in trace_rows(tmp_path, 'agy-trace') if row.get('method') == 'initialize')
        assert initialize['params']['clientCapabilities'] == {'elicitation': {'form': {}}}
        assert next(row['result'] for row in trace_rows(tmp_path, 'agy-trace') if row.get('reply') == 7001) == {
            'action': 'accept', 'content': {'q1': 'A', 'q1_other': '自定义回复'},
        }
        assert not control.awaiting_input and events[-1][1] == 'submit'

        # 复用连接时必须关闭实时提问开关，无头请求继续自动返回方法不存在且不挂起。
        headless_control = TurnControl('agy-headless', 'acp', lambda _: None)
        headless, rc, error = await run('question', control=headless_control, reuse=True)
        assert rc == 0 and headless.content == '提问动作：None'
        assert not headless_control.awaiting_input
        assert procs[0] is procs[1]
        rows = trace_rows(tmp_path, 'agy-trace')
        assert sum(row.get('method') == 'initialize' for row in rows) == 1
        rejected = next(row for row in rows if row.get('reply') == 7001 and row.get('error'))
        assert rejected['error']['code'] == -32601

        skipped_control, skipped_opened, _ = question_control('acp')
        skipped_task = asyncio.create_task(run('question', control=skipped_control))
        await asyncio.wait_for(skipped_opened.wait(), 2)
        skipped_control.answer_question(skipped_control.pending_question['id'], 'skip')
        skipped, rc, error = await skipped_task
        assert rc == 0 and skipped.content == '提问动作：decline'

        stop = asyncio.Event()
        stop_control, stop_opened, _ = question_control('acp')
        stopped_task = asyncio.create_task(run('question', control=stop_control, stop_event=stop, reuse=False))
        await asyncio.wait_for(stop_opened.wait(), 2)
        stop.set()
        _, rc, error = await asyncio.wait_for(stopped_task, 2)
        assert (rc, error) == (130, '本轮已取消')
        assert not stop_control.awaiting_input
        assert any(row.get('cancelled') for row in trace_rows(tmp_path, 'agy-trace'))
    finally:
        await close_agy_pool()
    assert all(proc.returncode is not None for proc in procs)


@async_test
async def test_codex_submit_exact_result_and_headless_pool_reuse(tmp_path):
    run, procs = codex_runner(tmp_path)
    try:
        control, opened, events = question_control('app-server')
        task = asyncio.create_task(run(control=control, reuse=True))
        await asyncio.wait_for(opened.wait(), 2)
        assert control.awaiting_input
        payload = control.pending_question
        assert payload['engine'] == 'codex' and payload['questions'][0]['id'] == 'q1'
        control.answer_question(payload['id'], 'submit', {
            'q1': {'selected': ['A'], 'other_text': '自定义回复'},
        })
        acc, rc, error = await task
        assert rc == 0, error
        assert acc.content == 'Codex 已提交：{"answers": {"q1": {"answers": ["A", "user_note: 自定义回复"]}}}'
        rows = trace_rows(tmp_path, 'codex-trace')
        result = next(row['request']['result'] for row in rows if row['request'].get('id') == 5001)
        assert result == {'answers': {'q1': {'answers': ['A', 'user_note: 自定义回复']}}}
        assert not control.awaiting_input and events[-1][1] == 'submit'

        headless, rc, error = await run(reuse=True)
        assert rc == 0, error
        assert headless.content == 'Codex 已提交：null'
        assert procs[0] is procs[1]
        rows = trace_rows(tmp_path, 'codex-trace')
        assert sum(row['request'].get('method') == 'initialize' for row in rows) == 1
        assert any(row['request'].get('id') == 5001 and row['request'].get('error', {}).get('code') == -32601
                   for row in rows)
    finally:
        await close_codex_pool()
    assert all(proc.returncode is not None for proc in procs)


@async_test
async def test_codex_mcp_elicitation_close_cancels_without_deadlock(tmp_path):
    run, procs = codex_runner(tmp_path)
    control, opened, _ = question_control('app-server')
    task = asyncio.create_task(run('mcp', control=control))
    await asyncio.wait_for(opened.wait(), 2)
    assert control.awaiting_input
    payload = control.pending_question
    assert payload['source_method'] == 'mcpServer/elicitation/request'
    control.close('测试关闭')
    _, rc, error = await asyncio.wait_for(task, 2)
    assert rc == 1 and error == ''
    assert not control.awaiting_input
    rows = trace_rows(tmp_path, 'codex-trace')
    result = next(row['request']['result'] for row in rows if row['request'].get('id') == 6001)
    assert result == {'action': 'cancel'}
    assert procs[0].returncode is not None


@async_test
@pytest.mark.parametrize('method,answers,expected', [
    ('select', {'ui1': {'selected': ['A']}}, {'type': 'extension_ui_response', 'id': 'ui1', 'value': 'A'}),
    ('confirm', {'ui2': {'selected': ['yes']}}, {'type': 'extension_ui_response', 'id': 'ui2', 'confirmed': True}),
    ('input', {'ui3': {'other_text': '文本回答'}}, {'type': 'extension_ui_response', 'id': 'ui3', 'value': '文本回答'}),
])
async def test_pi_interactive_requests_wait_and_resume(tmp_path, method, answers, expected):
    run, procs = pi_runner(tmp_path)
    control, opened, events = question_control('rpc')
    task = asyncio.create_task(run(method, control=control))
    await asyncio.wait_for(opened.wait(), 2)
    assert control.awaiting_input
    payload = control.pending_question
    assert payload['engine'] == 'pi'
    control.answer_question(payload['id'], 'submit', answers)
    acc, rc, error = await task
    assert rc == 0, error
    if method == 'select':
        assert acc.content == '输入结果：A'
    elif method == 'confirm':
        assert acc.content == '确认结果：true'
    else:
        assert acc.content == '输入结果：文本回答'
    rows = trace_rows(tmp_path, 'pi-trace')
    response = next(row['request'] for row in rows if row['request'].get('type') == 'extension_ui_response')
    assert response == expected
    assert not control.awaiting_input and events[-1][1] == 'submit'
    assert procs[0].returncode is not None


@async_test
async def test_pi_without_question_callback_still_auto_cancels(tmp_path):
    run, procs = pi_runner(tmp_path)
    acc, rc, error = await run('headless')
    assert (rc, error, acc.content) == (0, '', '无头已取消')
    rows = trace_rows(tmp_path, 'pi-trace')
    response = next(row['request'] for row in rows if row['request'].get('type') == 'extension_ui_response')
    assert response == {'type': 'extension_ui_response', 'id': 'ui4', 'cancelled': True}
    assert procs[0].returncode is not None
