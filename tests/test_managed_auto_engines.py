# -*- coding: utf-8 -*-
"""阶段二：托管 Auto（managed_auto）引擎权限回调接入回归测试。

覆盖：
- AGY ACP managed_auto 启动参数保持 default 权限模式（不传 --dangerously-skip-permissions），
  auto 模式保持原行为；
- AGY ACP 权限回调：安全命令即时 allow_once；危险命令 / 敏感写入挂起生成审批单，
  并发 approve/reject 后正确恢复为 allow_once / reject_once；
- Pi RPC managed_auto 确认帧经同一审批闸门放行 / 挂起审批 / 拒绝，原有 auto/plan 不受影响；
- 自定义 API Agent（custom_providers.execute_tool）在 managed_auto 下安全工具直行，
  危险命令 / 敏感写入 / 删文件挂起并按审批结果执行或拒绝；
- agent_os_routes 的 /api/approvals/{id}/approve 透传 grant_session 并写入会话白名单，
  列表 / 详情透传风险解析与 diff_summary。
"""
from __future__ import annotations

import asyncio
import json
import sys
import time
from functools import wraps

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules import custom_providers as cp
from modules.action_gate import ActionGateManager
from modules.agent_os_routes import register_agent_os_routes
from modules.agy_acp_server import (
    close_agy_pool,
    prewarm_agy_acp_server,
    run_agy_acp_server,
)
from modules.cli_runners import StreamTurnAccumulator
from modules.connector_vault import ConnectorVault
from modules.db import HubDatabase
from modules.pi_rpc_server import close_pi_pool, run_pi_rpc_server
from modules.turn_control import TurnControl


def async_test(test):
    @wraps(test)
    def run(*args, **kwargs):
        async def scenario():
            async with asyncio.timeout(20):
                await test(*args, **kwargs)
        asyncio.run(scenario())
    return run


class FakeApprovalDB:
    """内存版审批契约桩，与 action_gate.ActionGateManager 契约一致。"""

    def __init__(self):
        self.records = {}
        self.code_index = {}
        self._seq = 0
        self.now = time.time()

    def create_action_approval(self, action_type, *, title, summary='',
                               payload=None, risk_level='medium',
                               source_kind='chat', thread_id='',
                               space_id='', expires_at=0.0):
        self._seq += 1
        rec_id = f'ap-{self._seq}'
        code = f'A{100 + self._seq}'
        rec = {
            'id': rec_id, 'code': code, 'action_type': action_type,
            'title': title, 'summary': summary, 'payload': payload,
            'risk_level': risk_level, 'source_kind': source_kind,
            'thread_id': thread_id, 'space_id': space_id,
            'status': 'pending', 'channel': '', 'note': '',
            'result_summary': '', 'expires_at': expires_at,
            'created_at': self.now,
        }
        self.records[rec_id] = rec
        self.code_index[code] = rec_id
        return dict(rec)

    def _resolve(self, id_or_code):
        rec_id = self.code_index.get(id_or_code, id_or_code)
        return self.records.get(rec_id)

    def decide_action_approval(self, id_or_code, *, status, channel='', note=''):
        rec = self._resolve(id_or_code)
        if rec is None:
            return None
        if rec['status'] != 'pending':
            return {'changed': False, 'approval': dict(rec)}
        rec['status'] = status
        rec['channel'] = channel
        rec['note'] = note
        rec['decided_at'] = self.now
        return {'changed': True, 'approval': dict(rec)}

    def mark_action_approval_executed(self, approval_id, *, status,
                                      result_summary=''):
        rec = self.records[approval_id]
        rec['status'] = status
        rec['result_summary'] = result_summary
        return dict(rec)

    def expire_stale_action_approvals(self, now_ts=None):
        now = self.now if now_ts is None else now_ts
        count = 0
        for rec in self.records.values():
            if rec['status'] == 'pending' and rec['expires_at'] < now:
                rec['status'] = 'expired'
                count += 1
        return count

    def get_action_approval(self, ref):
        rec = self._resolve(ref)
        return dict(rec) if rec is not None else None


def make_gate():
    db = FakeApprovalDB()
    return db, ActionGateManager(db)


async def wait_for_pending(db, *, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        pending = [rec for rec in db.records.values() if rec['status'] == 'pending']
        if pending:
            return pending[0]
        await asyncio.sleep(0.02)
    raise AssertionError('等待审批单挂起超时')


# ---------------------------------------------------------------------------
# 假 AGY ACP 进程
# ---------------------------------------------------------------------------
FAKE_AGY = r'''
import json, os, sys
from pathlib import Path

def trace(**record):
    with Path('agy-trace').open('a') as stream:
        print(json.dumps(record, ensure_ascii=False), file=stream)

def emit(**frame):
    print(json.dumps(dict(jsonrpc='2.0', **frame), ensure_ascii=False), flush=True)

def reply(key, result=None):
    emit(id=key, result=result or {})

def config():
    return dict(sessionId=session, configOptions=[
        dict(id='model', category='model', options=[dict(value='gemini')])])

session = None
active = None
pending_request = None
for line in sys.stdin:
    frame = json.loads(line)
    key, method = frame.get('id'), frame.get('method')
    p = frame.get('params') or {}
    if not method:
        if key == pending_request:
            outcome = ((frame.get('result') or {}).get('outcome') or {})
            trace(permission_response=outcome)
            pending_request = None
            emit(method='session/update', params=dict(sessionId=session, update=dict(
                sessionUpdate='agent_message_chunk', content=dict(type='text', text='ok'))))
            reply(active, dict(stopReason='end_turn'))
        continue
    if method == 'initialize':
        trace(argv=sys.argv[1:])
        reply(key, dict(protocolVersion=1, agentCapabilities=dict(
            loadSession=True, sessionCapabilities=dict(close={}, load={}, resume={}),
            promptCapabilities=dict(image=True))))
    elif method == 'session/new':
        session = 'sess-1'
        reply(key, config())
    elif method in ('session/resume', 'session/load'):
        session = p.get('sessionId')
        reply(key, config())
    elif method == 'session/close':
        reply(key)
    elif method.startswith('session/set_'):
        if method == 'session/set_mode':
            trace(set_mode=p.get('modeId'))
        reply(key, config())
    elif method == 'session/cancel':
        reply(active, dict(stopReason='cancelled'))
    elif method == 'session/prompt':
        active = key
        text = p['prompt'][0]['text']
        head = text.splitlines()[0]
        tool_call = None
        if head == 'safe-cmd':
            tool_call = dict(kind='execute', title='Run command',
                             rawInput=dict(command='git status'))
        elif head == 'danger-cmd':
            tool_call = dict(kind='execute', title='Run command',
                             rawInput=dict(command='rm -rf /'))
        elif head == 'env-write':
            tool_call = dict(kind='edit', title='Edit file',
                             rawInput=dict(path='.env', content='SECRET=1'))
        elif head == 'delete-file':
            tool_call = dict(kind='delete', title='Delete file',
                             rawInput=dict(path='victim.txt'))
        if tool_call is None:
            emit(method='session/update', params=dict(sessionId=session, update=dict(
                sessionUpdate='agent_message_chunk', content=dict(type='text', text='ok'))))
            reply(active, dict(stopReason='end_turn'))
            continue
        pending_request = 9001
        emit(id=pending_request, method='session/request_permission', params=dict(
            sessionId=session, toolCall=tool_call,
            options=[dict(optionId='opt-allow-once', kind='allow_once'),
                     dict(optionId='opt-allow-always', kind='allow_always'),
                     dict(optionId='opt-reject-once', kind='reject_once'),
                     dict(optionId='opt-reject-always', kind='reject_always')]))
'''


@pytest.fixture
def agy(tmp_path):
    binary = tmp_path / 'agy'
    binary.write_text(f'#!{sys.executable}\n' + FAKE_AGY)
    binary.chmod(0o755)

    async def run(prompt='plain', *, permission='managed_auto', action_gate=None,
                  thread_id='thread-agy', reuse=False):
        acc = StreamTurnAccumulator('agy')
        return await run_agy_acp_server(
            binary=str(binary), env={'HOME': str(tmp_path)}, preexec=None,
            workspace=str(tmp_path), prompt=prompt, model='', effort='',
            permission=permission, resume=None, attachments=[],
            control=TurnControl('turn', 'acp', lambda _: None), acc=acc,
            progress=lambda: None, register=lambda _proc: None,
            reuse_pool=reuse, action_gate=action_gate, thread_id=thread_id,
            workspace_root=str(tmp_path),
        )

    def trace():
        path = tmp_path / 'agy-trace'
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()]

    def clear_trace():
        path = tmp_path / 'agy-trace'
        if path.exists():
            path.unlink()

    return run, trace, clear_trace


@async_test
async def test_agy_managed_auto_startup_keeps_default_permission(agy, tmp_path):
    run, trace, clear_trace = agy
    try:
        _, rc, err = await run('plain', permission='managed_auto')
        assert rc == 0, err
        frames = trace()
        argv = next(f['argv'] for f in frames if 'argv' in f)
        assert '--dangerously-skip-permissions' not in argv
        assert argv == ['acp']
        assert any(f.get('set_mode') == 'default' for f in frames)

        clear_trace()
        _, rc, err = await run('plain', permission='auto')
        assert rc == 0, err
        frames = trace()
        argv = next(f['argv'] for f in frames if 'argv' in f)
        assert '--dangerously-skip-permissions' in argv
        assert any(f.get('set_mode') == 'auto' for f in frames)

        clear_trace()
        await close_agy_pool()
        result = await prewarm_agy_acp_server(
            binary=str(tmp_path / 'agy'), env={'HOME': str(tmp_path)},
            preexec=None, workspace=str(tmp_path), permission='managed_auto')
        assert result['ok'] is True
        frames = trace()
        argv = next(f['argv'] for f in frames if 'argv' in f)
        assert '--dangerously-skip-permissions' not in argv
    finally:
        await close_agy_pool()


@async_test
async def test_agy_managed_auto_green_light_immediate_allow_once(agy):
    run, trace, clear_trace = agy
    clear_trace()
    db, gate = make_gate()
    try:
        started = time.monotonic()
        _, rc, err = await run('safe-cmd', permission='managed_auto', action_gate=gate)
        elapsed = time.monotonic() - started
        assert rc == 0, err
        assert elapsed < 2.0
        assert db.records == {}
        responses = [f['permission_response'] for f in trace() if 'permission_response' in f]
        assert responses == [{'outcome': 'selected', 'optionId': 'opt-allow-once'}]
    finally:
        await close_agy_pool()


@async_test
async def test_agy_managed_auto_dangerous_command_suspends_then_approve(agy):
    run, trace, clear_trace = agy
    clear_trace()
    db, gate = make_gate()
    try:
        task = asyncio.create_task(run('danger-cmd', permission='managed_auto', action_gate=gate))
        rec = await wait_for_pending(db)
        assert rec['action_type'] == 'shell_exec'
        assert rec['risk_level'] == 'critical'
        assert rec['payload']['command'] == 'rm -rf /'
        assert rec['payload']['allow_session_grant'] is False
        assert rec['payload']['diff_summary']['command'] == 'rm -rf /'
        # 未决策前回调必须保持挂起
        await asyncio.sleep(0.05)
        assert not task.done()
        result = gate.approve(rec['id'])
        assert result['ok'] is True
        _, rc, err = await task
        assert rc == 0, err
        responses = [f['permission_response'] for f in trace() if 'permission_response' in f]
        assert responses == [{'outcome': 'selected', 'optionId': 'opt-allow-once'}]
    finally:
        await close_agy_pool()


@async_test
async def test_agy_managed_auto_dangerous_command_suspends_then_reject(agy):
    run, trace, clear_trace = agy
    clear_trace()
    db, gate = make_gate()
    try:
        task = asyncio.create_task(run('danger-cmd', permission='managed_auto', action_gate=gate))
        rec = await wait_for_pending(db)
        result = gate.reject(rec['id'], note='拒绝危险命令')
        assert result['ok'] is True
        _, rc, err = await task
        assert rc == 0, err
        responses = [f['permission_response'] for f in trace() if 'permission_response' in f]
        assert responses == [{'outcome': 'selected', 'optionId': 'opt-reject-once'}]
    finally:
        await close_agy_pool()


@async_test
async def test_agy_managed_auto_sensitive_env_write_and_delete_file_gated(agy):
    run, trace, clear_trace = agy
    clear_trace()
    db, gate = make_gate()
    try:
        task = asyncio.create_task(run('env-write', permission='managed_auto', action_gate=gate))
        rec = await wait_for_pending(db)
        assert rec['action_type'] == 'file_write'
        assert rec['risk_level'] == 'high'
        assert rec['payload']['path'] == '.env'
        assert rec['payload']['allow_session_grant'] is False
        assert rec['payload']['diff_summary']['path'] == '.env'
        gate.reject(rec['id'])
        _, rc, err = await task
        assert rc == 0, err
        responses = [f['permission_response'] for f in trace() if 'permission_response' in f]
        assert responses == [{'outcome': 'selected', 'optionId': 'opt-reject-once'}]

        clear_trace()
        task = asyncio.create_task(run('delete-file', permission='managed_auto', action_gate=gate))
        rec = await wait_for_pending(db, timeout=3.0)
        while rec['status'] != 'pending':
            rec = await wait_for_pending(db, timeout=3.0)
        assert rec['action_type'] == 'file_delete'
        assert rec['risk_level'] == 'critical'
        gate.reject(rec['id'])
        _, rc, err = await task
        assert rc == 0, err
        responses = [f['permission_response'] for f in trace() if 'permission_response' in f]
        assert responses == [{'outcome': 'selected', 'optionId': 'opt-reject-once'}]
    finally:
        await close_agy_pool()


# ---------------------------------------------------------------------------
# 假 Pi RPC 进程
# ---------------------------------------------------------------------------
FAKE_PI = r'''
import json, os, sys
from pathlib import Path

def trace(**record):
    with Path('pi-trace').open('a') as stream:
        print(json.dumps(record, ensure_ascii=False), file=stream)

def emit(kind, **fields):
    print(json.dumps(dict(type=kind, **fields), ensure_ascii=False), flush=True)

def reply(key, command, data=None, error=None):
    emit('response', id=key, command=command, data=data, success=error is None, error=error)

def assistant(text):
    emit('message_start', message=dict(role='assistant'))
    if text:
        emit('message_update', assistantMessageEvent=dict(type='text_delta', contentIndex=0, delta=text))
    emit('message_end', message=dict(role='assistant', content=[dict(type='text', text=text)],
         usage=dict(input=2, output=1, cacheRead=0, cacheWrite=0), stopReason='stop'))

def finish():
    emit('turn_end')
    emit('agent_end', willRetry=False)
    emit('agent_settled', aborted=False)

models = [dict(provider='local', id='base', contextWindow=1024)]
session_id = sys.argv[sys.argv.index('--session-id') + 1]
folder = Path.cwd() / 'sessions'
folder.mkdir(exist_ok=True)
file = folder / ('stamp_' + session_id + '.jsonl')
model, thinking = models[0], 'medium'
pending_mode = None

for line in sys.stdin:
    req = json.loads(line)
    key, command = req.get('id'), req.get('type')
    trace(command=command, args={k: v for k, v in req.items() if k not in ('images', 'type')},
          argv=sys.argv[1:] if command == 'prompt' else None)
    if command == 'get_state':
        reply(key, command, dict(sessionId=session_id, sessionFile=str(file), model=model,
                                 thinkingLevel=thinking, isStreaming=False, pendingMessageCount=0))
    elif command == 'get_available_models':
        reply(key, command, dict(models=models))
    elif command == 'set_model':
        reply(key, command, model)
    elif command == 'set_thinking_level':
        reply(key, command)
    elif command == 'new_session':
        reply(key, command, dict(cancelled=False))
    elif command == 'switch_session':
        reply(key, command, dict(cancelled=False))
    elif command == 'prompt':
        file.touch()
        reply(key, command, dict(disposition='started'))
        pending_mode = req['message'].splitlines()[-1]
        if pending_mode == 'safe-cmd':
            emit('extension_ui_request', id='perm1', method='confirm',
                 message='允许执行 git status？', toolName='bash', args=dict(command='git status'))
        elif pending_mode == 'danger-cmd':
            emit('extension_ui_request', id='perm1', method='confirm',
                 message='允许执行 rm -rf /？', toolName='bash', args=dict(command='rm -rf /'))
        elif pending_mode == 'env-write':
            emit('extension_ui_request', id='perm1', method='confirm',
                 message='允许写入 .env？', toolName='edit', args=dict(path='.env', content='X=1'))
        elif pending_mode == 'delete-file':
            emit('extension_ui_request', id='perm1', method='confirm',
                 message='允许删除文件？', toolName='delete_file', args=dict(path='victim.txt'))
        else:
            assistant(f'{model["id"]}:{thinking}')
            finish()
            pending_mode = None
    elif command == 'extension_ui_response':
        trace(extension_response={k: v for k, v in req.items() if k != 'type'})
        assistant('confirmed=' + str(bool(req.get('confirmed'))).lower())
        finish()
        pending_mode = None
    elif command in ('clear_queue', 'abort'):
        reply(key, command)
'''


@pytest.fixture
def pi(tmp_path):
    binary = tmp_path / 'pi'
    binary.write_text(f'#!{sys.executable}\n' + FAKE_PI)
    binary.chmod(0o755)

    async def run(prompt='plain', *, permission='managed_auto', action_gate=None,
                  thread_id='thread-pi', reuse=False):
        acc = StreamTurnAccumulator('pi')
        return await run_pi_rpc_server(
            binary=str(binary), env={'HOME': str(tmp_path)}, preexec=None,
            workspace=str(tmp_path), prompt=prompt, model='', effort='',
            permission=permission, resume=None, attachments=[],
            control=TurnControl('turn', 'rpc', lambda _: None), acc=acc,
            progress=lambda: None, register=lambda _proc: None,
            reuse_pool=reuse, action_gate=action_gate, thread_id=thread_id,
            workspace_root=str(tmp_path),
        )

    def trace():
        path = tmp_path / 'pi-trace'
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()]

    def clear_trace():
        path = tmp_path / 'pi-trace'
        if path.exists():
            path.unlink()

    return run, trace, clear_trace


@async_test
async def test_pi_managed_auto_safe_tool_allows_without_approval(pi):
    run, trace, clear_trace = pi
    clear_trace()
    db, gate = make_gate()
    try:
        acc, rc, err = await run('safe-cmd', permission='managed_auto', action_gate=gate)
        assert rc == 0, err
        assert db.records == {}
        assert 'confirmed=true' in acc.content
        replies = [f['extension_response'] for f in trace() if 'extension_response' in f]
        assert replies == [{'id': 'perm1', 'confirmed': True}]
    finally:
        await close_pi_pool()


@async_test
async def test_pi_managed_auto_dangerous_suspends_then_approve_or_reject(pi):
    run, trace, clear_trace = pi
    clear_trace()
    db, gate = make_gate()
    try:
        task = asyncio.create_task(run('danger-cmd', permission='managed_auto', action_gate=gate))
        rec = await wait_for_pending(db)
        assert rec['action_type'] == 'shell_exec'
        assert rec['risk_level'] == 'critical'
        await asyncio.sleep(0.05)
        assert not task.done()
        gate.approve(rec['id'])
        acc, rc, err = await task
        assert rc == 0, err
        assert 'confirmed=true' in acc.content
        replies = [f['extension_response'] for f in trace() if 'extension_response' in f]
        assert replies == [{'id': 'perm1', 'confirmed': True}]

        clear_trace()
        task = asyncio.create_task(run('env-write', permission='managed_auto', action_gate=gate))
        rec = await wait_for_pending(db)
        while rec['status'] != 'pending':
            rec = await wait_for_pending(db)
        assert rec['action_type'] == 'file_write'
        assert rec['payload']['path'] == '.env'
        gate.reject(rec['id'])
        acc, rc, err = await task
        assert rc == 0, err
        assert 'confirmed=false' in acc.content
        replies = [f['extension_response'] for f in trace() if 'extension_response' in f]
        assert replies == [{'id': 'perm1', 'confirmed': False}]
    finally:
        await close_pi_pool()


@async_test
async def test_pi_plan_mode_keeps_auto_cancel_behavior(pi):
    run, trace, clear_trace = pi
    clear_trace()
    try:
        acc, rc, err = await run('safe-cmd', permission='plan', action_gate=None)
        assert rc == 0, err
        assert 'confirmed=false' in acc.content
        replies = [f['extension_response'] for f in trace() if 'extension_response' in f]
        assert replies == [{'id': 'perm1', 'cancelled': True}]
    finally:
        await close_pi_pool()


# ---------------------------------------------------------------------------
# custom_providers.execute_tool（自定义 API Agent）
# ---------------------------------------------------------------------------
def _sse_stream(events):
    payload = ''.join('data: ' + json.dumps(event, ensure_ascii=False) + '\n\n' for event in events)
    return payload + 'data: [DONE]\n\n'


def _install_tool_stream(monkeypatch, tool_name, tool_args):
    calls = {'count': 0}
    first = {'choices': [{'delta': {'tool_calls': [{
        'index': 0, 'id': 'call_1',
        'function': {'name': tool_name, 'arguments': json.dumps(tool_args, ensure_ascii=False)},
    }]}}]}
    second = {'choices': [{'delta': {'content': 'done'}}]}

    def handler(request):
        calls['count'] += 1
        events = [first] if calls['count'] == 1 else [second]
        return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                              text=_sse_stream(events))

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **_: client)
    return calls


async def _run_custom_turn(tmp_path, permission_mode, gate, thread_id='thread-custom'):
    acc = StreamTurnAccumulator('custom_test')
    return await cp.run_openai_chat_agent_turn(
        dict(protocol='openai', base_url='https://example.test/v1', api_key=''),
        'model', '', '执行工具', str(tmp_path), permission_mode, None, acc,
        lambda: None, lambda: False,
        default_subagent='claude', thread_id=thread_id,
        action_gate=gate, workspace_root=str(tmp_path),
    ), acc


@async_test
async def test_custom_managed_auto_safe_tool_executes_directly(monkeypatch, tmp_path):
    (tmp_path / 'hello.txt').write_text('hello-managed-auto', encoding='utf-8')
    calls = _install_tool_stream(monkeypatch, 'read_file', {'path': 'hello.txt'})
    db, gate = make_gate()
    (rc, err), acc = await _run_custom_turn(tmp_path, 'managed_auto', gate)
    assert (rc, err) == (0, '')
    assert db.records == {}
    assert calls['count'] == 2
    assert any('hello-managed-auto' in (tool.get('output') or '') for tool in acc.tool_events)


@async_test
async def test_custom_managed_auto_dangerous_command_rejected(monkeypatch, tmp_path):
    _install_tool_stream(monkeypatch, 'run_command', {'command': 'rm -rf /'})
    db, gate = make_gate()
    task = asyncio.create_task(_run_custom_turn(tmp_path, 'managed_auto', gate))
    rec = await wait_for_pending(db)
    assert rec['action_type'] == 'shell_exec'
    assert rec['risk_level'] == 'critical'
    await asyncio.sleep(0.05)
    assert not task.done()
    gate.reject(rec['id'])
    (rc, err), acc = await task
    assert (rc, err) == (0, '')
    assert acc.tool_events
    assert acc.tool_events[-1]['status'] == 'error'
    assert '托管 Auto 审批未通过' in acc.tool_events[-1]['output']


@async_test
async def test_custom_managed_auto_sensitive_write_executes_after_approval(monkeypatch, tmp_path):
    _install_tool_stream(monkeypatch, 'write_file', {'path': '.env', 'content': 'SECRET=1'})
    db, gate = make_gate()
    task = asyncio.create_task(_run_custom_turn(tmp_path, 'managed_auto', gate))
    rec = await wait_for_pending(db)
    assert rec['action_type'] == 'file_write'
    assert rec['risk_level'] == 'high'
    assert rec['payload']['path'] == '.env'
    gate.approve(rec['id'])
    (rc, err), acc = await task
    assert (rc, err) == (0, '')
    assert (tmp_path / '.env').read_text(encoding='utf-8') == 'SECRET=1'
    assert acc.tool_events[-1]['status'] == 'done'
    assert '已写入' in acc.tool_events[-1]['output']


@async_test
async def test_custom_managed_auto_delete_tool_rejected_without_execution(monkeypatch, tmp_path):
    victim = tmp_path / 'victim.txt'
    victim.write_text('keep-me', encoding='utf-8')
    _install_tool_stream(monkeypatch, 'delete_file', {'path': 'victim.txt'})
    db, gate = make_gate()
    task = asyncio.create_task(_run_custom_turn(tmp_path, 'managed_auto', gate))
    rec = await wait_for_pending(db)
    assert rec['action_type'] == 'file_delete'
    assert rec['risk_level'] == 'critical'
    gate.reject(rec['id'])
    (rc, err), acc = await task
    assert (rc, err) == (0, '')
    assert victim.read_text(encoding='utf-8') == 'keep-me'
    assert acc.tool_events[-1]['status'] == 'error'
    assert '托管 Auto 审批未通过' in acc.tool_events[-1]['output']


@async_test
async def test_custom_auto_mode_keeps_direct_execution_without_gate(monkeypatch, tmp_path):
    _install_tool_stream(monkeypatch, 'write_file', {'path': 'plain.txt', 'content': 'ok'})
    (rc, err), acc = await _run_custom_turn(tmp_path, 'auto', None)
    assert (rc, err) == (0, '')
    assert (tmp_path / 'plain.txt').read_text(encoding='utf-8') == 'ok'
    assert acc.tool_events[-1]['status'] == 'done'


# ---------------------------------------------------------------------------
# agent_os_routes：approve 透传 grant_session + 列表/详情风险摘要
# ---------------------------------------------------------------------------
def test_approvals_route_grant_session_and_payload_summary(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'hub.db')
    gate = ActionGateManager(db)
    app = FastAPI()
    register_agent_os_routes(app, db, action_gate=gate,
                             vault=ConnectorVault(tmp_path / 'vault.json'))
    captured = []
    original_approve = gate.approve

    def spy_approve(*args, **kwargs):
        captured.append(dict(kwargs))
        return original_approve(*args, **kwargs)

    monkeypatch.setattr(gate, 'approve', spy_approve)
    payload = {
        'path': '/tmp/outside.txt',
        'allow_session_grant': True,
        'session_rule_key': 'file_write:/tmp/outside.txt',
        'safety_detail': {'level': 'risky', 'path': '/tmp/outside.txt'},
        'diff_summary': {'path': '/tmp/outside.txt'},
        'reason': '工作区外路径写入，挂起审批',
        'level': 'risky',
    }
    approval = gate.request_approval(
        'file_write', '托管 Auto 审批：file_write',
        summary='工作区外路径写入，挂起审批', payload=payload,
        risk_level='high', thread_id='thread-grant',
    )
    with TestClient(app) as client:
        res = client.get('/api/approvals')
        assert res.status_code == 200
        item = next(row for row in res.json()['items'] if row['id'] == approval['id'])
        assert item['allow_session_grant'] is True
        assert item['diff_summary'] == {'path': '/tmp/outside.txt'}
        assert item['risk_parse']['reason'] == '工作区外路径写入，挂起审批'

        detail = client.get(f"/api/approvals/{approval['id']}")
        assert detail.status_code == 200
        assert detail.json()['item']['diff_summary']['path'] == '/tmp/outside.txt'
        assert detail.json()['item']['allow_session_grant'] is True

        res = client.post(f"/api/approvals/{approval['id']}/approve",
                          json={'grant_session': True, 'execute': False})
        assert res.status_code == 200
        assert res.json()['ok'] is True
        assert res.json()['grant_session'] is True
        assert captured[-1]['grant_session'] is True
        assert gate.has_session_grant('thread-grant', 'file_write:/tmp/outside.txt') is True

        # 默认 grant_session=False 不写入会话白名单
        second_payload = dict(payload, session_rule_key='file_write:/tmp/second.txt',
                              path='/tmp/second.txt')
        second = gate.request_approval(
            'file_write', '托管 Auto 审批：file_write',
            payload=second_payload, risk_level='high', thread_id='thread-grant')
        res = client.post(f"/api/approvals/{second['id']}/approve",
                          json={'execute': False})
        assert res.status_code == 200
        assert captured[-1]['grant_session'] is False
        assert gate.has_session_grant('thread-grant', 'file_write:/tmp/second.txt') is False

        # critical（destructive）审批即使勾选 grant_session 也不写入会话白名单
        critical = gate.request_approval(
            'file_delete', '删除文件',
            payload={'path': 'victim.txt', 'allow_session_grant': True,
                     'session_rule_key': 'file_delete:victim.txt',
                     'safety_detail': {'level': 'destructive'}},
            risk_level='critical', thread_id='thread-grant')
        res = client.post(f"/api/approvals/{critical['id']}/approve",
                          json={'grant_session': True, 'execute': False})
        assert res.status_code == 200
        assert gate.has_session_grant('thread-grant', 'file_delete:victim.txt') is False
