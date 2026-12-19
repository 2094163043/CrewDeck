"""DeepSeek Harness ACP 适配器、配 Key 脚本与凭据检查的单元测试。"""
import asyncio
import json
import os
import subprocess
import sys
import types
from functools import wraps
from pathlib import Path

import pytest

from modules import acp_runtime, dsh_acp_server
from modules.cli_runners import StreamTurnAccumulator
from modules.dsh_acp_server import (
    close_dsh_pool,
    dsh_status,
    has_dsh_auth,
    prewarm_dsh_acp_server,
    run_dsh_acp_server,
)
from modules.turn_control import TurnControl

PROJECT = Path(__file__).resolve().parents[1]


def async_test(test):
    @wraps(test)
    def run(*args, **kwargs):
        async def scenario():
            async with asyncio.timeout(20):
                await test(*args, **kwargs)
        asyncio.run(scenario())
    return run


FAKE = r'''
import json, os, sys
from pathlib import Path

def emit(**frame):
    print(json.dumps(dict(jsonrpc='2.0', **frame)), flush=True)

def update(kind, **fields):
    emit(method='session/update', params=dict(sessionId=session, update=dict(sessionUpdate=kind, **fields)))

def body(text, kind='agent_message_chunk'):
    update(kind, content=dict(type='text', text=text))

def reply(key, result=None):
    emit(id=key, result=result or {})

def error(key, code, message):
    emit(id=key, error=dict(code=code, message=message))

def trace(**record):
    with Path('dsh-trace').open('a') as stream:
        print(json.dumps(dict(pid=os.getpid(), **record)), file=stream)

def config():
    model = dict(id='model', category='model', currentValue='["deepseek","deepseek-chat"]',
                 options=[dict(group='deepseek', name='DeepSeek', options=[
                     dict(value='["deepseek","deepseek-chat"]', name='DeepSeek Chat'),
                     dict(value='["deepseek","deepseek-reasoner"]', name='DeepSeek Reasoner'),
                     dict(value='alias/deepseek-reasoner', name='别名')])])
    effort = dict(id='reasoning_effort', category='thought_level', currentValue='medium',
                  options=[dict(value='low', name='低'), dict(value='medium', name='中'),
                           dict(value='high', name='高')])
    return dict(sessionId=session, configOptions=[model, effort])

session, active, count, pending_permission = None, None, 0, None
trace(argv=sys.argv[1:], permission_mode=os.environ.get('DSH_PERMISSION_MODE'))
for line in sys.stdin:
    frame = json.loads(line)
    key, method = frame.get('id'), frame.get('method')
    p = frame.get('params') or {}
    if not method:
        trace(reply=key, result=frame.get('result'), error=frame.get('error'))
        if key == pending_permission:
            body('权限已处理')
            reply(active, dict(stopReason='end_turn', usage=dict(
                inputTokens=11, outputTokens=7, cachedReadTokens=3, thoughtTokens=2, totalTokens=21)))
            pending_permission, active = None, None
        continue
    trace(method=method, params={k: v for k, v in p.items() if k != 'prompt'})
    if method == 'initialize':
        reply(key, dict(protocolVersion=1, agentCapabilities=dict(
            promptCapabilities=dict(image=True),
            sessionCapabilities=dict(close={}, resume={}))))
    elif method == 'session/new':
        count += 1
        session = 'new-%s-%s' % (os.getpid(), count)
        reply(key, config())
    elif method == 'session/resume':
        if p.get('sessionId') == 'missing':
            error(key, -32001, '没有可恢复的会话')
        else:
            session = p['sessionId']
            reply(key, config())
    elif method == 'session/close':
        reply(key)
    elif method == 'session/set_config_option':
        reply(key, config())
    elif method == 'session/cancel':
        if active is not None:
            reply(active, dict(stopReason='cancelled'))
            active = None
    elif method == 'session/prompt':
        blocks = p['prompt']
        text = blocks[0]['text']
        head = text.splitlines()[0]
        trace(prompt=text, images=[(x.get('mimeType'), len(x.get('data') or '')) for x in blocks[1:]])
        if active is not None:
            reply(active, dict(stopReason='end_turn'))
        active = key
        body('工具前正文')
        body('思考', 'agent_thought_chunk')
        update('tool_call', toolCallId='one', title='读取文件', status='in_progress', rawInput={'path': 'a.txt'})
        update('tool_call_update', toolCallId='one', status='completed', rawOutput='完成')
        update('usage_update', used=1024, size=8192)
        update('config_option_update', configOptions=config()['configOptions'])
        if head == 'permission':
            pending_permission = 9000
            emit(id=9000, method='session/request_permission', params=dict(
                sessionId=session, toolCall=dict(toolCallId='one'),
                options=[dict(optionId='allow-once', kind='allow_once'),
                         dict(optionId='reject-once', kind='reject_once')]))
        elif head != 'hold':
            body('最终正文')
            reply(key, dict(stopReason='end_turn', usage=dict(
                inputTokens=11, outputTokens=7, cachedReadTokens=3, thoughtTokens=2, totalTokens=21)))
            active = None
'''


@pytest.fixture
def dsh(tmp_path):
    binary = tmp_path / 'dsh'
    binary.write_text(f'#!{sys.executable}\n' + FAKE)
    binary.chmod(0o755)
    procs = []

    async def run(prompt='ok', *, env=None, run_env=None, permission='auto', resume=None, model='', effort='',
                  attachments=None, control=None, progress=None, stop_event=None, reuse=True):
        acc = StreamTurnAccumulator('deepseek', resumed=bool(resume))
        caller_env = run_env if run_env is not None else {'HOME': str(tmp_path), **(env or {})}
        result = await run_dsh_acp_server(
            binary=str(binary), env=caller_env, preexec=None,
            workspace=str(tmp_path), prompt=prompt, model=model, effort=effort, permission=permission,
            resume=resume, attachments=attachments or [], control=control, acc=acc,
            progress=(lambda: progress(acc)) if progress else (lambda: None),
            register=procs.append, reuse_pool=reuse, stop_event=stop_event,
        )
        return result

    def trace():
        path = tmp_path / 'dsh-trace'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    return run, trace, procs


def test_dsh_pool_adapter_registered():
    spec = acp_runtime.get_pool_adapter('dsh-acp')
    assert isinstance(spec, acp_runtime.PoolAdapterSpec)
    assert acp_runtime.POOL_ADAPTERS['dsh-acp'] is spec
    assert spec.adapter_id == 'dsh-acp'
    assert spec.engines == ('deepseek',)
    assert spec.run_fn is run_dsh_acp_server
    assert spec.prewarm_fn is prewarm_dsh_acp_server
    assert spec.close_fn is close_dsh_pool
    assert spec.supports_pool is True


@async_test
async def test_prewarm_uses_shared_coordinator_and_reuses_run_process(dsh, tmp_path, monkeypatch):
    run, trace, procs = dsh
    await close_dsh_pool()
    binary = tmp_path / 'dsh'
    env = {'HOME': str(tmp_path)}
    calls = []
    shared_prewarm = dsh_acp_server.prewarm_with_spec

    async def tracked_prewarm(**kwargs):
        calls.append(kwargs)
        return await shared_prewarm(**kwargs)

    monkeypatch.setattr(dsh_acp_server, 'prewarm_with_spec', tracked_prewarm)
    try:
        first = await prewarm_dsh_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(tmp_path))
        assert first == {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
        assert len(calls) == 1
        assert calls[0]['pool'] is dsh_acp_server._POOL
        assert calls[0]['key'] == dsh_acp_server._pool_key(
            str(binary), str(tmp_path), 'auto', env, dsh_acp_server._POOL_ENV_KEYS)
        assert callable(calls[0]['spawn_and_init_fn'])
        conn, = list(dsh_acp_server._POOL.entries)
        prewarmed_proc = conn.proc

        again = await prewarm_dsh_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(tmp_path))
        assert again == {'ok': True, 'prewarmed': False, 'reason': 'already_warm'}
        assert len(calls) == 2

        acc, rc, error = await run()
        assert rc == 0, error
        assert procs == [prewarmed_proc]
        assert len([row for row in trace() if row.get('pid') == prewarmed_proc.pid
                    and row.get('method') == 'initialize']) == 1
    finally:
        await close_dsh_pool()


def test_has_dsh_auth_sources(tmp_path):
    home = tmp_path / 'home'
    home.mkdir()
    dsh_home = home / '.dsh'
    dsh_home.mkdir()
    assert has_dsh_auth(home, env={}) == (
        False, '尚未配置 DeepSeek API Key，请打开终端运行配 Key 向导')

    secret = 'sk-REDACTED'
    credentials = dsh_home / '.credentials.yaml'
    credentials.write_text('version: 1\nrefs:\n  "DEEPSEEK_API_KEY": "%s"\n' % secret)
    logged, note = has_dsh_auth(home, env={})
    assert logged and note == '已配置 DeepSeek 凭据（.credentials.yaml）'
    assert secret not in note

    credentials.write_text(
        'version: 1\nrecords:\n  deepseek/default:\n    kind: grant\n    payload:\n'
        '      access_token: "tok-123"\n')
    assert has_dsh_auth(home, env={})[0]

    credentials.write_text('version: 1\nrefs:\n  DEEPSEEK_API_KEY: ""\n')
    assert not has_dsh_auth(home, env={})[0]

    assert has_dsh_auth(home, env={'DEEPSEEK_API_KEY': 'sk-env-123'})[0]

    (dsh_home / '.env').write_text('export DEEPSEEK_API_KEY="sk-dotenv-123"\n')
    logged, note = has_dsh_auth(home, env={})
    assert logged and note == '已配置 DeepSeek 凭据（.env）'

    other = tmp_path / 'other'
    other.mkdir()
    (other / '.credentials.yaml').write_text('DEEPSEEK_API_KEY: sk-other-123\n')
    assert has_dsh_auth(home, env={'DSH_HOME': str(other)})[0]


def test_dsh_status(tmp_path, monkeypatch):
    monkeypatch.delenv('DEEPSEEK_API_KEY', raising=False)
    monkeypatch.delenv('DSH_HOME', raising=False)
    home = tmp_path / 'home'
    home.mkdir()
    binary = tmp_path / 'dsh'
    missing = dsh_status(home, binary=str(binary))
    assert missing == dict(engine='deepseek', name='DeepSeek Harness', installed=False, logged_in=False,
                           windows=[], can_query_live=False, display_mode='status',
                           note='尚未配置 DeepSeek API Key，请打开终端运行配 Key 向导')
    binary.write_text('#!/bin/sh\nexit 0\n')
    binary.chmod(0o755)
    installed = dsh_status(home, binary=str(binary))
    assert installed['installed'] is True and installed['logged_in'] is False


def _auth_script():
    return PROJECT / 'bin' / 'dsh-auth'


def _load_auth_module():
    path = _auth_script()
    module = types.ModuleType('dsh_auth_test')
    module.__file__ = str(path)
    exec(compile(path.read_text(encoding='utf-8'), str(path), 'exec'), module.__dict__)
    return module


def test_auth_script_status(tmp_path):
    script = _auth_script()
    dsh_home = tmp_path / 'dsh-home'
    env = {'DSH_HOME': str(dsh_home), 'HOME': str(tmp_path), 'PATH': os.environ.get('PATH', '/usr/bin:/bin')}
    result = subprocess.run([str(script), '--status'], capture_output=True, text=True, env=env, timeout=15)
    assert result.returncode == 0 and '尚未配置' in result.stdout

    secret = 'sk-status-1234567890'
    dsh_home.mkdir(parents=True)
    (dsh_home / '.credentials.yaml').write_text('version: 1\nrefs:\n  DEEPSEEK_API_KEY: "%s"\n' % secret)
    result = subprocess.run([str(script), '--status'], capture_output=True, text=True, env=env, timeout=15)
    assert result.returncode == 0
    assert secret[:5] in result.stdout and secret[-4:] in result.stdout
    assert secret not in result.stdout


def test_auth_script_write_preserves_keys(tmp_path):
    module = _load_auth_module()
    path = tmp_path / '.credentials.yaml'
    module.write_text(path, 'version: 1\nrefs:\n  OTHER_KEY: "keep"\n')
    module.write_text(path, module.upsert_key(path.read_text(), 'sk-first-123456'))
    assert module.read_key(path) == 'sk-first-123456'
    assert 'OTHER_KEY: "keep"' in path.read_text()
    assert (path.stat().st_mode & 0o777) == 0o600

    module.write_text(path, module.upsert_key(path.read_text(), 'sk-second-654321'))
    assert path.read_text().count('DEEPSEEK_API_KEY') == 1
    assert module.read_key(path) == 'sk-second-654321'

    module.write_text(path, module.remove_key(path.read_text()))
    assert 'DEEPSEEK_API_KEY' not in path.read_text()
    assert 'OTHER_KEY: "keep"' in path.read_text()


@async_test
async def test_full_flow_with_options_and_updates(dsh, tmp_path):
    run, trace, _ = dsh
    uploads = tmp_path / '.tailai_uploads'
    uploads.mkdir()
    (uploads / 'image.png').write_bytes(b'x' * 32)
    (uploads / 'note.txt').write_bytes(b'note')
    attachments = [dict(rel_path='image.png', is_image=True, mime='image/png'),
                   dict(rel_path='note.txt', is_image=False)]
    acc, rc, error = await run(model='deepseek-reasoner', effort='high', attachments=attachments, reuse=False)
    assert rc == 0, error
    assert acc.session_id.startswith('new-')
    assert acc.content == '最终正文'
    assert '工具前正文' in acc.thinking and '思考' in acc.thinking
    assert [(tool['id'], tool['status']) for tool in acc.tool_events] == [('one', 'done')]
    assert (acc.input_tokens, acc.output_tokens, acc.cached_tokens, acc.reasoning_tokens) == (14, 7, 3, 2)
    assert acc.context_window == 8192 and acc.agy_context_snapshot['used'] == 1024
    frames = trace()
    methods = [frame['method'] for frame in frames if frame.get('method')]
    assert methods[:2] == ['initialize', 'session/new']
    options = [frame['params'] for frame in frames if frame.get('method') == 'session/set_config_option']
    assert [(item['configId'], item['value']) for item in options] == [
        ('model', '["deepseek","deepseek-reasoner"]'), ('reasoning_effort', 'high')]
    prompt_frame = next(frame for frame in frames if frame.get('prompt'))
    assert prompt_frame['prompt'] == 'ok\n.tailai_uploads/note.txt'
    assert prompt_frame['images'] == [['image/png', 44]]


@async_test
@pytest.mark.parametrize('mode,choice', [('auto', 'allow-once'), ('plan', 'reject-once')])
async def test_permission_auto_and_plan(dsh, mode, choice):
    run, trace, _ = dsh
    acc, rc, error = await run('permission', permission=mode, reuse=False)
    assert rc == 0, error
    assert acc.content == '权限已处理'
    reply = next(frame for frame in trace() if frame.get('reply') == 9000)
    assert reply['result'] == {'outcome': {'outcome': 'selected', 'optionId': choice}}


@async_test
async def test_plan_permission_env_isolated(dsh, tmp_path):
    run, trace, _ = dsh
    caller_env = {'HOME': str(tmp_path), 'DSH_PERMISSION_MODE': 'auto'}
    original_env = dict(caller_env)
    _, rc, error = await run(permission='plan', run_env=caller_env, reuse=False)
    assert rc == 0, error
    assert trace()[0]['permission_mode'] == 'read-only'
    assert caller_env == original_env


@async_test
async def test_auto_permission_clears_inherited_readonly(dsh, tmp_path):
    run, trace, _ = dsh
    caller_env = {'HOME': str(tmp_path), 'DSH_PERMISSION_MODE': 'read-only'}
    original_env = dict(caller_env)
    _, rc, error = await run(run_env=caller_env, permission='auto', reuse=False)
    assert rc == 0, error
    assert trace()[0]['permission_mode'] is None
    assert caller_env == original_env


@async_test
async def test_resume_success_and_fallback(dsh):
    run, trace, procs = dsh
    resumed, rc, error = await run(resume='saved-1', reuse=False)
    assert rc == 0, error
    assert resumed.session_id == 'saved-1'
    methods = [frame['method'] for frame in trace()
               if frame.get('pid') == procs[-1].pid and frame.get('method')]
    assert 'session/resume' in methods and 'session/new' not in methods

    fallback, rc, error = await run(resume='missing', reuse=False)
    assert rc == 0, error
    assert fallback.session_id.startswith('new-')
    methods = [frame['method'] for frame in trace()
               if frame.get('pid') == procs[-1].pid and frame.get('method')]
    assert methods.index('session/resume') < methods.index('session/new')


@async_test
async def test_pool_reuse_and_env_buckets(dsh):
    run, _, procs = dsh
    try:
        first, rc, error = await run()
        assert rc == 0, error
        second, rc, error = await run()
        assert rc == 0, error
        assert procs[0] is procs[1]
        assert first.session_id != second.session_id
        await run(env={'HTTPS_PROXY': 'http://127.0.0.1:1'})
        await run(permission='plan')
        assert len({proc.pid for proc in procs}) == 3
    finally:
        await close_dsh_pool()
    assert all(proc.returncode is not None for proc in procs)


@async_test
async def test_stop_event_cancels_and_discards(dsh):
    run, trace, procs = dsh
    stop = asyncio.Event()
    try:
        acc, rc, error = await run('hold', stop_event=stop,
                                   progress=lambda item: stop.set() if item.context_window else None)
        assert rc == 130 and error == '本轮已取消'
        assert any(frame.get('method') == 'session/cancel' for frame in trace())
        assert procs[0].returncode is not None
        await run()
        assert procs[0] is not procs[1]
    finally:
        await close_dsh_pool()


@async_test
async def test_production_turn_control_steer_sends_second_prompt(dsh):
    run, trace, _ = dsh
    control = TurnControl('turn', 'dsh-acp', lambda _: None)
    task = asyncio.create_task(run('hold', control=control, reuse=False))
    try:
        async with asyncio.timeout(5):
            while not any(row.get('prompt') == 'hold' for row in trace()):
                await asyncio.sleep(0.01)
        control.submit('steer-1', 'steer-1', [])
        acc, rc, error = await task
        assert rc == 0, error
        assert control.items['steer-1']['status'] == 'accepted'
        assert [row['prompt'] for row in trace() if row.get('prompt') in ('hold', 'steer-1')] == [
            'hold', 'steer-1']
        assert '最终正文' in acc.content
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await close_dsh_pool()


@async_test
async def test_control_and_default_accumulator(dsh, tmp_path):
    run, _, _ = dsh
    control = TurnControl('turn', 'acp', lambda _: None)
    acc, rc, error = await run(control=control, reuse=False)
    assert rc == 0, error
    assert acc.content == '最终正文'

    binary = tmp_path / 'dsh'
    fallback, rc, error = await run_dsh_acp_server(
        binary=str(binary), env={'HOME': str(tmp_path)}, preexec=None, workspace=str(tmp_path),
        prompt='ok', acc=None, reuse_pool=False)
    assert rc == 0, error
    assert fallback.session_id and '最终正文' in fallback.content
