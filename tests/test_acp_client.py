"""通用 ACP 客户端的协议级测试：所有代理均为 sys.executable 启动的内联假进程。"""
import asyncio
import json
import os
import sys
import textwrap
from pathlib import Path

import pytest

from modules.acp_client import run_acp_turn


# 假代理只依赖 Python 标准库；测试关注真实 NDJSON、cwd、权限与进程回收。
_FAKE_ACP = r'''
import json
import os
import sys
import time

scenario = os.environ['FAKE_ACP_SCENARIO']
serial = 0


def send(frame):
    sys.stdout.write(json.dumps(frame, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def read():
    line = sys.stdin.buffer.readline()
    if not line:
        raise SystemExit(0)
    return json.loads(line)


def respond(request_id, result):
    send({'jsonrpc': '2.0', 'id': request_id, 'result': result})


def error(request_id, code, message):
    send({'jsonrpc': '2.0', 'id': request_id, 'error': {'code': code, 'message': message}})


def update(update_type, **fields):
    send({'jsonrpc': '2.0', 'method': 'session/update',
          'params': {'sessionId': 'current', 'update': dict(sessionUpdate=update_type, **fields)}})


def text(value):
    update('agent_message_chunk', content={'type': 'text', 'text': value})


init = read()
assert init['method'] == 'initialize', init
assert init['params']['protocolVersion'] == 1
assert init['params']['clientCapabilities'] == {}
assert init['params']['clientInfo']['name'] == 'test-client'
assert init['params']['clientInfo']['version'] == '9.1'
if scenario == 'auth':
    error(init['id'], -32000, 'Authentication required: please login')
    raise SystemExit(0)
capabilities = {'loadSession': scenario != 'resume-only'}
if scenario == 'resume-only':
    capabilities['sessionCapabilities'] = {'resume': True}
respond(init['id'], {'protocolVersion': 1, 'agentCapabilities': capabilities,
                     'authMethods': [{'id': 'login', 'name': 'Login', 'description': 'terminal login'}]})

bind = read()
assert bind['method'] in ('session/new', 'session/load', 'session/resume'), bind
assert bind['params']['cwd'] == os.getcwd(), (bind['params']['cwd'], os.getcwd())
assert bind['params']['mcpServers'] == []
if bind['method'] == 'session/load':
    if scenario == 'load-error':
        error(bind['id'], -32601, 'session/load unsupported')
        bind = read()
        assert bind['method'] == 'session/new', bind
if bind['method'] == 'session/new':
    session_id = 'new-session'
    text('new:' + os.getcwd())
elif bind['method'] == 'session/load':
    session_id = 'loaded-' + bind['params']['sessionId']
    text('loaded:' + bind['params']['sessionId'])
else:
    session_id = 'resumed-' + bind['params']['sessionId']
    text('resumed:' + bind['params']['sessionId'])
respond(bind['id'], {'sessionId': session_id})

prompt = read()
assert prompt['method'] == 'session/prompt', prompt
assert prompt['params']['sessionId'] == session_id
assert prompt['params']['prompt'] == [{'type': 'text', 'text': '请测试'}]

if scenario in ('normal', 'load', 'load-error', 'resume-only'):
    text('你好')
    text('，世界')
    update('agent_thought_chunk', content={'type': 'text', 'text': '先思考'})
    update('tool_call', toolCallId='call-1', title='读取文件', kind='read', status='pending',
           rawInput={'path': 'a.txt'})
    update('tool_call_update', toolCallId='call-1', title='读取文件', kind='read', status='completed',
           rawOutput={'text': 'ok'}, content=[{'type': 'content', 'content': {'type': 'text', 'text': 'ok'}}])
    update('plan', entries=[{'content': '检查输入', 'status': 'completed'},
                            {'content': '生成结果', 'status': 'pending'}])
    update('usage_update', used=12, size=100, tokenUsage={'inputTokens': 7, 'outputTokens': 5})
    respond(prompt['id'], {'stopReason': 'end_turn', 'usage': {'totalTokens': 12}})
elif scenario == 'large':
    text('L' * (100 * 1024))
    respond(prompt['id'], {'stopReason': 'end_turn'})
elif scenario.startswith('permission-'):
    tool = {'toolCallId': 'perm-call', 'title': 'Read file', 'kind': 'read',
            'rawInput': {'path': 'a.txt'}}
    expected = 'allow-once'
    if scenario == 'permission-auto':
        options = [{'optionId': 'always', 'kind': 'allow_always'},
                   {'optionId': 'allow-once', 'kind': 'allow_once'},
                   {'optionId': 'reject', 'kind': 'reject_once'}]
    elif scenario == 'permission-delegate':
        tool.update(title='Apply patch', kind='edit')
        expected = 'always'
        options = [{'optionId': 'reject', 'kind': 'reject_once'},
                   {'optionId': 'always', 'kind': 'allow_always'}]
    elif scenario == 'permission-delegate-fallback':
        expected = 'custom-allow'
        options = [{'optionId': 'reject', 'kind': 'reject_once'},
                   {'optionId': 'custom-allow', 'kind': 'allow_custom'}]
    elif scenario == 'permission-plan-write':
        tool.update(title='Run shell command', kind='execute', rawInput={'command': 'rm -rf build'})
        expected = 'reject-once'
        options = [{'optionId': 'allow-once', 'kind': 'allow_once'},
                   {'optionId': 'reject-once', 'kind': 'reject_once'}]
    elif scenario == 'permission-plan-write-title':
        # 标题写操作黑名单必须优先于只读 kind，参数中的 path 不参与判定。
        tool.update(title='Write file', kind='read')
        expected = 'reject-once'
        options = [{'optionId': 'allow-once', 'kind': 'allow_once'},
                   {'optionId': 'reject-once', 'kind': 'reject_once'}]
    elif scenario == 'permission-plan-write-kind':
        # 写/执行 kind 必须优先于看似只读的标题。
        tool.update(title='Read file', kind='write')
        expected = 'reject-once'
        options = [{'optionId': 'allow-once', 'kind': 'allow_once'},
                   {'optionId': 'reject-once', 'kind': 'reject_once'}]
    elif scenario == 'permission-plan-unknown':
        # 未知工具默认拒绝，不能靠 rawInput 中的 read 等文本获得放行。
        tool.update(title='Mystery tool', kind='other', rawInput={'path': 'a.txt', 'query': 'read'})
        expected = 'reject-once'
        options = [{'optionId': 'allow-once', 'kind': 'allow_once'},
                   {'optionId': 'reject-once', 'kind': 'reject_once'}]
    elif scenario == 'permission-plan-read':
        tool.update(title='Search code', kind='search', rawInput={'query': 'acp'})
        options = [{'optionId': 'allow-once', 'kind': 'allow_once'},
                   {'optionId': 'reject-once', 'kind': 'reject_once'}]
    else:
        tool.update(title='Refactor module', kind='edit')
        assert tool['rawInput'] == {'path': 'a.txt'}
        expected = 'reject-once'
        options = [{'optionId': 'reject-once', 'kind': 'reject_once'},
                   {'optionId': 'reject-always', 'kind': 'reject_always'}]
    send({'jsonrpc': '2.0', 'id': 'perm-1', 'method': 'session/request_permission',
          'params': {'sessionId': session_id, 'toolCall': tool, 'options': options}})
    answer = read()
    assert answer['id'] == 'perm-1' and 'result' in answer, answer
    selected = answer['result']['outcome']
    if expected is None:
        assert selected == {'outcome': 'cancelled'}, selected
        text('permission:cancelled')
    else:
        assert selected == {'outcome': 'selected', 'optionId': expected}, selected
        text('permission:' + selected['optionId'])
    respond(prompt['id'], {'stopReason': 'end_turn'})
elif scenario == 'unknown':
    send({'jsonrpc': '2.0', 'id': 77, 'method': 'fs/read_text_file',
          'params': {'sessionId': session_id, 'path': 'a.txt'}})
    answer = read()
    assert answer == {'jsonrpc': '2.0', 'id': 77,
                      'error': {'code': -32601, 'message': 'Method not supported by client'}}, answer
    text('unknown:' + str(answer['error']['code']))
    respond(prompt['id'], {'stopReason': 'end_turn'})
elif scenario == 'cancel':
    text('started:' + str(os.getpid()))
    while True:
        frame = read()
        if frame.get('method') == 'session/cancel':
            assert frame['params'] == {'sessionId': session_id}, frame
            text('cancelled')
            respond(prompt['id'], {'stopReason': 'cancelled'})
            break
elif scenario == 'cancel-ignore':
    text('started:' + str(os.getpid()))
    # 模拟不理会取消的代理：客户端必须在宽限期后强杀。
    while True:
        time.sleep(1)
elif scenario == 'resident':
    # 常驻代理返回正常回执后忽略 EOF，必须由客户端收场但不得误判失败。
    text('resident-ok')
    respond(prompt['id'], {'stopReason': 'end_turn'})
    while True:
        time.sleep(1)
elif scenario == 'crash':
    sys.stderr.write('START_SECRET' + 'x' * 18000 + '\nTAIL_FAILURE\n')
    sys.stderr.flush()
    raise SystemExit(7)
elif scenario == 'timeout':
    while True:
        time.sleep(1)
else:
    raise AssertionError(scenario)
'''


def _fake_command(tmp_path: Path) -> list[str]:
    script = tmp_path / 'fake_acp.py'
    script.write_text(textwrap.dedent(_FAKE_ACP), encoding='utf-8')
    return [sys.executable, str(script)]


def _workspace(tmp_path: Path) -> str:
    workspace = tmp_path / '工作目录 with spaces'
    workspace.mkdir(exist_ok=True)
    return str(workspace)


async def _collect(command, workspace, scenario, **kwargs):
    events = []
    async for event in run_acp_turn(
        command, '请测试', workspace,
        env={'FAKE_ACP_SCENARIO': scenario},
        client_name='test-client', client_version='9.1', **kwargs,
    ):
        events.append(event)
    return events


def _run(tmp_path, scenario, **kwargs):
    return asyncio.run(asyncio.wait_for(
        _collect(_fake_command(tmp_path), _workspace(tmp_path), scenario, **kwargs), 15,
    ))


def _by_type(events, kind):
    return [event for event in events if event['type'] == kind]


def _text(events):
    return ''.join(event['text'] for event in _by_type(events, 'text'))


def test_normal_stream_tools_usage_and_real_cwd(tmp_path):
    workspace = _workspace(tmp_path)
    events = asyncio.run(_collect(_fake_command(tmp_path), workspace, 'normal'))
    assert events[0] == {'type': 'session', 'session_id': 'new-session'}
    assert _text(events) == 'new:' + workspace + '你好，世界'
    assert _by_type(events, 'thinking')[0]['text'] == '先思考'
    assert any(event['text'].startswith('计划：') for event in _by_type(events, 'thinking'))
    tools = _by_type(events, 'tool')
    assert tools[0] == {
        'type': 'tool', 'call_id': 'call-1', 'name': '读取文件', 'status': 'pending',
        'input': {'path': 'a.txt'}, 'output': None,
    }
    assert tools[1]['status'] == 'completed'
    assert tools[1]['output'] == {'text': 'ok'}
    assert _by_type(events, 'usage') == [
        {'type': 'usage', 'usage': {'inputTokens': 7, 'outputTokens': 5}},
        {'type': 'usage', 'usage': {'totalTokens': 12}},
    ]
    assert not _by_type(events, 'error')
    assert events[-1] == {'type': 'done', 'returncode': 0, 'session_id': 'new-session'}


def test_long_ndjson_line_does_not_hit_default_64kb_limit(tmp_path):
    events = _run(tmp_path, 'large')
    assert _text(events).endswith('L' * (100 * 1024))
    assert events[-1]['returncode'] == 0


def test_resume_session_load_success(tmp_path):
    events = _run(tmp_path, 'load', resume_session_id='abc')
    assert _text(events).startswith('loaded:abc')
    assert events[0]['session_id'] == 'loaded-abc'
    assert events[-1]['session_id'] == 'loaded-abc'
    assert not _by_type(events, 'error')


def test_resume_session_resume_when_load_capability_absent(tmp_path):
    events = _run(tmp_path, 'resume-only', resume_session_id='xyz')
    assert _text(events).startswith('resumed:xyz')
    assert events[-1]['session_id'] == 'resumed-xyz'


def test_resume_load_error_falls_back_to_new(tmp_path):
    events = _run(tmp_path, 'load-error', resume_session_id='old')
    assert _text(events).startswith('new:' + _workspace(tmp_path))
    assert events[0]['session_id'] == 'new-session'
    assert not _by_type(events, 'error')


@pytest.mark.parametrize(('scenario', 'expected'), [
    ('permission-auto', 'allow-once'),
    ('permission-delegate', 'always'),
    ('permission-delegate-fallback', 'custom-allow'),
    ('permission-plan-read', 'allow-once'),
    ('permission-plan-write', 'reject-once'),
    ('permission-plan-write-title', 'reject-once'),
    ('permission-plan-write-kind', 'reject-once'),
    ('permission-plan-unknown', 'reject-once'),
    ('permission-plan-edit', 'reject-once'),
])
def test_permission_modes(tmp_path, scenario, expected):
    mode = 'plan' if 'plan' in scenario else ('delegate' if 'delegate' in scenario else 'auto')
    events = _run(tmp_path, scenario, permission_mode=mode)
    assert _text(events).endswith('permission:' + expected)
    permission = _by_type(events, 'tool')[0]
    assert permission['status'] == 'permission'
    assert permission['output'] == {'outcome': 'selected', 'optionId': expected}
    assert events[-1]['returncode'] == 0


def test_unknown_reverse_request_gets_method_not_found_and_turn_finishes(tmp_path):
    events = _run(tmp_path, 'unknown')
    assert _text(events).endswith('unknown:-32601')
    assert events[-1]['returncode'] == 0


def test_resident_agent_cleanup_after_result_is_success(tmp_path):
    events = _run(tmp_path, 'resident')
    assert _text(events).endswith('resident-ok')
    assert not _by_type(events, 'error')
    assert events[-1] == {'type': 'done', 'returncode': 0, 'session_id': 'new-session'}


def test_cancel_event_sends_session_cancel_and_reaps_process(tmp_path):
    cancel_event = asyncio.Event()
    pid = None

    async def scenario():
        nonlocal pid
        events = []
        async for event in run_acp_turn(
            _fake_command(tmp_path), '请测试', _workspace(tmp_path),
            env={'FAKE_ACP_SCENARIO': 'cancel'}, cancel_event=cancel_event,
            client_name='test-client', client_version='9.1', timeout=10,
        ):
            events.append(event)
            if event['type'] == 'text' and event['text'].startswith('started:'):
                pid = int(event['text'].split(':')[1])
                cancel_event.set()
        return events

    events = asyncio.run(asyncio.wait_for(scenario(), 15))
    assert _text(events).endswith('cancelled')
    assert not _by_type(events, 'error')
    assert events[-1]['returncode'] == 0
    assert events[-1]['session_id'] == 'new-session'
    assert pid is not None
    if os.name != 'nt':
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)


def test_cancel_event_kills_unresponsive_agent_after_grace(tmp_path):
    cancel_event = asyncio.Event()

    async def scenario():
        events = []
        async for event in run_acp_turn(
            _fake_command(tmp_path), '请测试', _workspace(tmp_path),
            env={'FAKE_ACP_SCENARIO': 'cancel-ignore'}, cancel_event=cancel_event,
            client_name='test-client', client_version='9.1', timeout=10,
        ):
            events.append(event)
            if event['type'] == 'text' and event['text'].startswith('started:'):
                cancel_event.set()
        return events

    events = asyncio.run(asyncio.wait_for(scenario(), 15))
    assert not _by_type(events, 'error')
    assert events[-1]['returncode'] != 0


def test_auth_error_explains_manual_terminal_login(tmp_path):
    events = _run(tmp_path, 'auth')
    error = _by_type(events, 'error')[0]['text']
    assert '登录或授权' in error and '终端' in error
    assert events[-1]['returncode'] == 0


def test_abnormal_exit_includes_bounded_stderr_tail(tmp_path):
    events = _run(tmp_path, 'crash')
    error = _by_type(events, 'error')[0]['text']
    assert 'returncode=7' in error
    assert 'TAIL_FAILURE' in error
    assert 'START_SECRET' not in error
    assert len(error) < 1200
    assert events[-1] == {'type': 'done', 'returncode': 7, 'session_id': 'new-session'}


def test_timeout_returns_clear_error_and_nonzero_done(tmp_path):
    events = _run(tmp_path, 'timeout', timeout=0.2)
    assert '超时' in _by_type(events, 'error')[0]['text']
    assert events[-1]['returncode'] != 0


def test_invalid_workspace_still_yields_error_and_done(tmp_path):
    events = asyncio.run(_collect(
        _fake_command(tmp_path), str(tmp_path / 'missing'), 'normal',
    ))
    assert '工作目录不存在' in _by_type(events, 'error')[0]['text']
    assert events[-1] == {'type': 'done', 'returncode': -1, 'session_id': ''}
