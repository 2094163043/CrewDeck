"""Kimi Code 2.10.0 ACP NDJSON 子进程专项测试。"""
import asyncio
import json
import os
import sys
from functools import wraps
from pathlib import Path

import pytest

from modules import acp_runtime, kimi_acp_server
from modules.cli_runners import StreamTurnAccumulator
from modules.kimi_acp_server import (
    KimiAcpPool,
    close_kimi_pool,
    prewarm_kimi_acp_turn,
    run_kimi_acp_turn,
    shutdown_kimi_acp_pool,
)
from modules.turn_control import TurnControl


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

def trace(**record):
    path = Path(os.environ.get('KIMI_TRACE', 'kimi-trace'))
    with path.open('a') as stream:
        print(json.dumps(dict(pid=os.getpid(), **record)), file=stream, flush=True)

def reply(key, result=None, error=None):
    if error:
        emit(id=key, error=error)
    else:
        emit(id=key, result=result or {})

def update(kind, **fields):
    emit(method='session/update', params=dict(sessionId=session, update=dict(sessionUpdate=kind, **fields)))

def body(text, kind='agent_message_chunk'):
    update(kind, content=dict(type='text', text=text))

def config(model='kimi-for-coding', thinking='medium'):
    return dict(sessionId=session, configOptions=[
        dict(id='model', type='select', category='model', currentValue=model, options=[
            dict(value='kimi-for-coding', name='Kimi for Coding'),
            dict(value='kimi-k2.5', name='Kimi K2.5')]),
        dict(id='thinking', type='select', category='thought_level', currentValue=thinking, options=[
            dict(value='off', name='Off'), dict(value='low', name='Low'),
            dict(value='medium', name='Medium'), dict(value='high', name='High')]),
        dict(id='mode', type='select', category='mode', currentValue=mode,
             options=[dict(value=x, name=x) for x in ('default', 'plan', 'auto', 'yolo')])])

session, active, count, pending = None, None, 0, None
notices_enabled = False
mode = os.environ.get('KIMI_STUB_MODE', 'default')
ctx = os.environ.get('TAILAI_TURN_CTX_FILE')
trace(argv=sys.argv[1:], cwd=os.getcwd(), mode=mode, ctx=ctx,
      env={k: os.environ.get(k) for k in ('KIMI_CODE_HOME', 'KIMI_MODEL_API_KEY', 'KIMI_MODEL_BASE_URL',
                                         'KIMI_MODEL_NAME', 'KIMI_MODEL_THINKING_EFFORT', 'HTTPS_PROXY')})
for line in sys.stdin:
    frame = json.loads(line)
    key, method = frame.get('id'), frame.get('method')
    p = frame.get('params') or {}
    if not method:
        trace(reply=key, result=frame.get('result'), error=frame.get('error'))
        if key == pending:
            body('权限已处理')
            reply(active, dict(stopReason='end_turn', usage=dict(
                inputTokens=11, outputTokens=7, cachedReadTokens=3, thoughtTokens=2, totalTokens=21)))
            pending, active = None, None
        continue
    safe = {k: v for k, v in p.items() if k != 'prompt'}
    if method == 'session/prompt':
        safe['prompt'] = p.get('prompt')
    trace(method=method, params=safe)
    if method == 'initialize':
        notices = (p.get('clientCapabilities') or {}).get('session', {}).get('notices')
        notices_enabled = isinstance(notices, dict)
        if not notices_enabled:
            reply(key, error=dict(code=-32602, message='session.notices must be an object'))
            continue
        reply(key, dict(protocolVersion=1, agentCapabilities=dict(
            promptCapabilities=dict(image=True), loadSession=True,
            sessionCapabilities=dict(close={}, resume={}))))
    elif method == 'session/new':
        count += 1
        session = 'new-%s-%s' % (os.getpid(), count)
        reply(key, config())
    elif method == 'session/resume':
        if p.get('sessionId') in ('missing', 'gone', 'load-only'):
            reply(key, error=dict(code=40404, message='Unknown sessionId'))
        else:
            session = p['sessionId']
            reply(key, config())
    elif method == 'session/load':
        if p.get('sessionId') == 'gone':
            reply(key, error=dict(code=40404, message='Unknown sessionId'))
        else:
            # 真实 2.10.0 load/resume 回执不含 sessionId。
            session = p['sessionId']
            reply(key, dict(configOptions=config()['configOptions']))
    elif method == 'session/close':
        reply(key)
    elif method == 'session/set_mode':
        mode = p['modeId']
        reply(key)
    elif method == 'session/set_model':
        if p.get('modelId') == 'bad-model':
            reply(key, error=dict(code=-32602, message='Unknown model'))
        else:
            reply(key)
    elif method == 'session/set_config_option':
        if (p.get('configId') == 'thinking' and os.environ.get('KIMI_STUB_FAIL_THINKING') == '1'):
            reply(key, error=dict(code=-32602, message='Unknown thinking value'))
        else:
            reply(key, config(thinking=p['value'] if p['configId'] == 'thinking' else 'medium'))
    elif method == 'session/cancel':
        trace(cancel=True)
        if active is not None:
            reply(active, dict(stopReason='cancelled'))
            active = None
    elif method == 'session/prompt':
        text = p['prompt'][0]['text']
        head = text.splitlines()[0]
        if active is not None:
            reply(active, dict(stopReason='end_turn'))
        active = key
        if head == 'crash':
            sys.exit(9)
        body('计划中', 'agent_thought_chunk')
        body('工具前正文')
        update('tool_call', toolCallId='one', title='读取文件', status='in_progress', rawInput={'path': 'a.txt'})
        update('tool_call_update', toolCallId='one', status='completed', rawOutput='完成')
        update('usage_update', used=1024, size=8192)
        update('plan', entries=[dict(content='检查代码', priority='medium', status='completed')])
        update('notice', severity='warning', title='注意', description='非致命提示')
        if head == 'late-usage':
            # 真实 2.10.0：先完成 prompt，再异步推送 usage_update。
            body('尾帧正文')
            reply(key, dict(stopReason='end_turn'))
            active = None
            update('usage_update', used=2048, size=16384)
        elif head == 'permission':
            pending = 9000
            emit(id=9000, method='session/request_permission', params=dict(
                sessionId=session, toolCall=dict(toolCallId='one'),
                options=[dict(optionId='allow-once', kind='allow_once'),
                         dict(optionId='allow-always', kind='allow_always'),
                         dict(optionId='reject-once', kind='reject_once')]))
        elif head == 'plan-review':
            pending = 9001
            emit(id=9001, method='session/request_permission', params=dict(
                sessionId=session, toolCall=dict(toolCallId='review', title='plan_review'),
                options=[dict(optionId='plan_approve', kind='allow_once'),
                         dict(optionId='plan_revise', kind='reject_once')]))
        elif head == 'elicitation':
            pending = 9002
            emit(id=9002, method='elicitation/create', params=dict(message='继续？'))
        elif head == 'hold':
            pass
        else:
            body('最终正文')
            reply(key, dict(stopReason='end_turn', usage=dict(
                inputTokens=11, outputTokens=7, cachedReadTokens=3, thoughtTokens=2, totalTokens=21)))
            active = None
'''


@pytest.fixture
def kimi(tmp_path):
    binary = tmp_path / 'kimi'
    binary.write_text(f'#!{sys.executable}\n' + FAKE)
    binary.chmod(0o755)
    procs = []

    async def run(prompt='ok', *, env=None, run_env=None, permission='auto', resume=None, model='', effort='',
                  attachments=None, control=None, progress=None, stop_event=None, reuse=True,
                  account_key='', env_sig=None, callbacks=None):
        acc = StreamTurnAccumulator('kimi', resumed=bool(resume))
        caller_env = run_env if run_env is not None else {
            'HOME': str(tmp_path), 'KIMI_TRACE': str(tmp_path / 'kimi-trace'), **(env or {})}
        result = await run_kimi_acp_turn(
            binary=str(binary), env=caller_env, preexec=None, workspace=str(tmp_path), prompt=prompt,
            model=model, effort=effort, permission=permission, resume=resume, attachments=attachments or [],
            control=control, acc=acc, progress=(lambda: progress(acc)) if progress else (lambda: None),
            register=procs.append, reuse_pool=reuse, stop_event=stop_event, account_key=account_key,
            env_sig=env_sig, callbacks=callbacks,
        )
        return result

    def trace(pid=None):
        path = tmp_path / 'kimi-trace'
        records = [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []
        return [item for item in records if pid is None or item.get('pid') == pid]

    return run, trace, procs


def test_kimi_pool_adapter_registered():
    spec = acp_runtime.get_pool_adapter('kimi-acp')
    assert isinstance(spec, acp_runtime.PoolAdapterSpec)
    assert acp_runtime.POOL_ADAPTERS['kimi-acp'] is spec
    assert spec.adapter_id == 'kimi-acp'
    assert spec.engines == ('kimi',)
    assert spec.run_fn is run_kimi_acp_turn
    assert spec.prewarm_fn is prewarm_kimi_acp_turn
    assert spec.close_fn is close_kimi_pool
    assert spec.supports_pool is True


@async_test
async def test_prewarm_uses_shared_coordinator_and_reuses_run_process(kimi, tmp_path, monkeypatch):
    run, trace, procs = kimi
    await close_kimi_pool()
    binary = tmp_path / 'kimi'
    env = {'HOME': str(tmp_path), 'KIMI_TRACE': str(tmp_path / 'kimi-trace')}
    calls = []
    shared_prewarm = kimi_acp_server.prewarm_with_spec

    async def tracked_prewarm(**kwargs):
        calls.append(kwargs)
        return await shared_prewarm(**kwargs)

    monkeypatch.setattr(kimi_acp_server, 'prewarm_with_spec', tracked_prewarm)
    try:
        first = await prewarm_kimi_acp_turn(
            binary=str(binary), env=env, preexec=None, workspace=str(tmp_path))
        assert first == {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
        assert len(calls) == 1
        assert calls[0]['pool'] is kimi_acp_server._POOL
        assert calls[0]['key'] == kimi_acp_server._pool_key(
            str(binary), str(tmp_path), 'auto', '', env, None)
        assert callable(calls[0]['spawn_and_init_fn'])
        conn, = list(kimi_acp_server._POOL.entries)
        prewarmed_proc = conn.proc

        again = await prewarm_kimi_acp_turn(
            binary=str(binary), env=env, preexec=None, workspace=str(tmp_path))
        assert again == {'ok': True, 'prewarmed': False, 'reason': 'already_warm'}
        assert len(calls) == 2

        acc, rc, error = await run()
        assert rc == 0, error
        assert procs == [prewarmed_proc]
        assert len([row for row in trace() if row.get('pid') == prewarmed_proc.pid
                    and row.get('method') == 'initialize']) == 1
    finally:
        await close_kimi_pool()


@pytest.mark.parametrize('params,expected', [
    ({'toolCall': {'name': 'Read', 'title': '读取文件'}}, True),
    ({'tool_call': {'tool_name': 'read_file', 'title': '查看目录'}}, True),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': 'git status --short'}}}, True),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': "sed -n 'p' README.md"}}}, True),
    ({'toolCall': {'name': '未知工具', 'title': '看起来只读'}}, False),
    ({'toolCall': {'name': 'Read', 'rawInput': {'command': 'rm -rf build'}}}, False),
    ({'toolCall': {'name': 'overwrite_read_file', 'title': '读取文件'}}, False),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': 'git reset --hard'}}}, False),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': 'git diff --output=/tmp/patch'}}}, False),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': 'find . -delete'}}}, False),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': 'find . -fprint /tmp/files'}}}, False),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': "sed -i 's/a/b/' README.md"}}}, False),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': 'cat README.md | sort'}}}, False),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': 'cat README.md > COPY'}}}, False),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': 'cat *.md'}}}, False),
    ({'toolCall': {'name': 'execute', 'rawInput': {'command': 'unknown-command'}}}, False),
])
def test_readonly_permission_wrappers_enforce_shared_default_deny(params, expected):
    assert kimi_acp_server._is_readonly_permission_request(params) is expected
    selected = kimi_acp_server._select_permission_option(
        {**params, 'options': [
            {'optionId': 'allow-once', 'kind': 'allow_once'},
            {'optionId': 'reject-once', 'kind': 'reject_once'},
        ]}, 'plan')
    assert selected == ('allow-once' if expected else 'reject-once')


@async_test
async def test_first_turn_full_auto_flow_and_callbacks(kimi, tmp_path):
    run, trace, _ = kimi
    uploads = tmp_path / '.tailai_uploads'
    uploads.mkdir()
    (uploads / 'image.png').write_bytes(b'x' * 32)
    (uploads / 'note.txt').write_bytes(b'note')
    events = []
    callbacks = {name: (lambda *args, name=name: events.append((name, args))) for name in
                 ('on_delta', 'on_thinking', 'on_tool', 'on_usage', 'on_session', 'on_plan', 'on_notice')}
    acc, rc, error = await run(
        model='kimi-k2.5', effort='high', reuse=False, callbacks=callbacks,
        attachments=[dict(rel_path='image.png', is_image=True, mime='image/png'),
                     dict(rel_path='note.txt', is_image=False)])
    assert rc == 0, error
    assert acc.session_id.startswith('new-')
    assert acc.content == '最终正文'
    assert '工具前正文' in acc.thinking and '计划中' in acc.thinking
    assert [(tool['id'], tool['status'], tool['output']) for tool in acc.tool_events] == [('one', 'done', '完成')]
    assert (acc.input_tokens, acc.output_tokens, acc.cached_tokens, acc.reasoning_tokens) == (14, 7, 3, 2)
    assert acc.context_window == 8192 and acc.agy_context_snapshot['used'] == 1024
    assert acc.plan_entries[0]['content'] == '检查代码'
    assert acc.notices == [dict(severity='warning', title='注意', description='非致命提示')]
    assert {name for name, _ in events} == set(callbacks)
    frames = trace()
    assert frames[0]['argv'] == ['acp']
    methods = [item['method'] for item in frames if item.get('method')]
    assert methods[:4] == ['initialize', 'session/new', 'session/set_mode', 'session/set_config_option']
    assert frames[1]['params']['protocolVersion'] == 1
    assert frames[1]['params']['clientCapabilities']['session']['notices'] == {}
    assert frames[2]['params'] == {'cwd': str(tmp_path), 'mcpServers': []}
    mode = next(item for item in frames if item.get('method') == 'session/set_mode')
    assert mode['params'] == {'sessionId': acc.session_id, 'modeId': 'auto'}
    options = [item['params'] for item in frames if item.get('method') == 'session/set_config_option']
    assert [(item['configId'], item['value']) for item in options] == [('model', 'kimi-k2.5'), ('thinking', 'high')]
    prompt_frame = next(item for item in frames if item.get('method') == 'session/prompt')
    assert prompt_frame['params']['prompt'][0]['text'] == 'ok\n.tailai_uploads/note.txt'
    assert prompt_frame['params']['prompt'][1]['type'] == 'image'


@async_test
async def test_usage_update_arriving_after_prompt_response(kimi):
    run, _, _ = kimi
    usages = []
    acc, rc, error = await run('late-usage', reuse=False, callbacks={'on_usage': usages.append})
    assert rc == 0, error
    assert acc.content == '尾帧正文'
    assert acc.context_window == 16384
    assert acc.agy_context_snapshot['used'] == 2048
    assert usages == [
        {'sessionUpdate': 'usage_update', 'used': 1024, 'size': 8192},
        {'sessionUpdate': 'usage_update', 'used': 2048, 'size': 16384},
    ]


@async_test
@pytest.mark.parametrize('prompt,expected', [('permission', 'reject-once'), ('plan-review', 'plan_revise')])
async def test_plan_read_only_permissions_never_deadlock(kimi, prompt, expected):
    run, trace, _ = kimi
    acc, rc, error = await run(prompt, permission='plan', reuse=False)
    assert rc == 0, error
    assert acc.content == '权限已处理'
    frames = trace()
    assert next(item for item in frames if item.get('method') == 'session/set_mode')['params']['modeId'] == 'plan'
    response = next(item for item in frames if item.get('reply') in (9000, 9001))
    assert response['result']['outcome'] == {'outcome': 'selected', 'optionId': expected}


@async_test
async def test_auto_permission_and_unsupported_client_request(kimi):
    run, trace, _ = kimi
    acc, rc, error = await run('permission', reuse=False)
    assert rc == 0, error
    response = next(item for item in trace() if item.get('reply') == 9000)
    assert response['result']['outcome']['optionId'] == 'allow-once'
    acc, rc, error = await run('elicitation', reuse=False)
    assert rc == 0, error
    response = next(item for item in trace() if item.get('reply') == 9002)
    assert response['result'] == {'action': 'cancel', 'content': None}


@async_test
async def test_resume_load_fallback_and_new_fallback(kimi):
    run, trace, procs = kimi
    acc, rc, error = await run(resume='saved-1', reuse=False)
    assert rc == 0, error and acc.session_id == 'saved-1'
    methods = [item['method'] for item in trace(procs[-1].pid) if item.get('method')]
    assert 'session/resume' in methods and 'session/new' not in methods
    params = next(item['params'] for item in trace(procs[-1].pid) if item.get('method') == 'session/resume')
    assert params['sessionId'] == 'saved-1' and params['mcpServers'] == []

    acc, rc, error = await run(resume='load-only', reuse=False)
    assert rc == 0, error and acc.session_id == 'load-only'
    methods = [item['method'] for item in trace(procs[-1].pid) if item.get('method')]
    assert methods.index('session/resume') < methods.index('session/load') < methods.index('session/prompt')

    acc, rc, error = await run(resume='gone', reuse=False)
    assert rc == 0, error and acc.session_id.startswith('new-')
    methods = [item['method'] for item in trace(procs[-1].pid) if item.get('method')]
    assert methods.index('session/resume') < methods.index('session/load') < methods.index('session/new')


@async_test
async def test_model_set_model_and_thinking_degradation(kimi, tmp_path):
    run, trace, _ = kimi
    acc, rc, error = await run(model='provider/kimi-alias', effort='medium', reuse=False)
    assert rc == 0, error
    methods = [item['method'] for item in trace() if item.get('method')]
    assert 'session/set_model' in methods and 'session/set_config_option' in methods
    model = next(item['params'] for item in trace() if item.get('method') == 'session/set_model')
    assert model == {'sessionId': acc.session_id, 'modelId': 'provider/kimi-alias'}

    acc, rc, error = await run(model='bad-model', effort='extreme', reuse=False)
    assert rc == 0, error
    assert any('bad-model' in item for item in acc.config_warnings)
    assert any('extreme' in item for item in acc.config_warnings)

    acc, rc, error = await run(effort='high', run_env={
        'HOME': str(tmp_path), 'KIMI_TRACE': str(tmp_path / 'kimi-trace'),
        'KIMI_STUB_FAIL_THINKING': '1'}, reuse=False)
    assert rc == 0, error
    assert any('high' in item for item in acc.config_warnings)


@async_test
async def test_pool_isolation_reuse_and_turn_context_sealing(kimi, tmp_path):
    run, trace, procs = kimi
    try:
        first, rc, error = await run(account_key='a')
        assert rc == 0, error
        ctx = next(item['ctx'] for item in trace(procs[0].pid) if item.get('ctx'))
        assert json.loads(Path(ctx).read_text())['TAILAI_TURN_ENDED'] == '1'
        second, rc, error = await run(account_key='a')
        assert rc == 0, error and procs[0] is procs[1]
        assert first.session_id != second.session_id
        assert json.loads(Path(ctx).read_text())['TAILAI_TURN_ENDED'] == '1'
        await run(permission='plan', account_key='a')
        await run(account_key='b')
        await run(account_key='a', env_sig='one')
        await run(account_key='a', env_sig='two')
        await run(account_key='a', env={'KIMI_MODEL_API_KEY': 'sk-second'})
        await run(account_key='a', env={'HTTPS_PROXY': 'http://127.0.0.1:2'})
        assert len({proc.pid for proc in procs}) == 7
    finally:
        await shutdown_kimi_acp_pool()
    assert all(proc.returncode is not None for proc in procs)


@async_test
async def test_stop_event_cancels_discards_and_rebuilds(kimi):
    run, trace, procs = kimi
    stop = asyncio.Event()
    try:
        acc, rc, error = await run(
            'hold', stop_event=stop,
            progress=lambda item: stop.set() if item.agy_context_snapshot else None)
        assert rc == 130 and error == '本轮已取消'
        assert any(item.get('cancel') for item in trace(procs[0].pid))
        assert procs[0].returncode is not None
        acc, rc, error = await run()
        assert rc == 0, error and procs[0] is not procs[1]
    finally:
        await close_kimi_pool()
    assert all(proc.returncode is not None for proc in procs)


@async_test
async def test_crash_cleanup_and_rebuild_leave_no_process(kimi):
    run, _, procs = kimi
    try:
        acc, rc, error = await run('crash')
        assert rc == 1 and '关闭' in error
        assert procs[0].returncode is not None
        acc, rc, error = await run()
        assert rc == 0, error and procs[0] is not procs[1]
    finally:
        await close_kimi_pool()
    assert all(proc.returncode is not None for proc in procs)


@async_test
async def test_production_turn_control_steer_sends_second_prompt(kimi):
    run, trace, _ = kimi
    control = TurnControl('turn', 'kimi-acp', lambda _: None)
    dispatched = asyncio.Event()
    task = asyncio.create_task(run(
        'hold', control=control, reuse=False,
        progress=lambda acc: dispatched.set() if acc.agy_context_snapshot else None))
    try:
        await asyncio.wait_for(dispatched.wait(), 5)
        control.submit('steer-1', 'steer-1', [])
        acc, rc, error = await task
        assert rc == 0, error
        assert control.items['steer-1']['status'] == 'accepted'
        prompts = [row['params']['prompt'][0]['text'] for row in trace()
                   if row.get('params', {}).get('prompt')]
        assert prompts == ['hold', 'steer-1']
        assert '最终正文' in acc.content
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await close_kimi_pool()


@async_test
async def test_default_accumulator_control_and_public_pool(kimi, tmp_path):
    run, _, _ = kimi
    control = TurnControl('turn', 'acp', lambda _: None)
    acc, rc, error = await run(control=control, reuse=False)
    assert rc == 0, error and acc.content == '最终正文' and control.closed
    binary = tmp_path / 'kimi'
    acc, rc, error = await run_kimi_acp_turn(
        binary=str(binary), env={'HOME': str(tmp_path), 'KIMI_TRACE': str(tmp_path / 'default-trace')},
        preexec=None, workspace=str(tmp_path), prompt='ok', acc=None, reuse_pool=False)
    assert rc == 0, error and acc.session_id and '最终正文' in acc.content
    pool = KimiAcpPool()
    await pool.stop()
    await pool.shutdown_all()
    await pool.close()


@pytest.mark.skipif(os.name == 'nt', reason='仅 POSIX 平台支持 setsid 与进程组检查')
@async_test
async def test_posix_preexec_setsid_and_custom_hook(kimi, tmp_path):
    _, _, _ = kimi
    binary = tmp_path / 'kimi'
    marker = tmp_path / 'custom-preexec.flag'

    def drop_like_preexec():
        os.setsid()

    def custom_preexec_without_setsid():
        marker.write_text('ran')

    try:
        for index, hook in enumerate((os.setsid, drop_like_preexec, custom_preexec_without_setsid)):
            spawned = []
            acc, rc, error = await run_kimi_acp_turn(
                binary=str(binary),
                env={'HOME': str(tmp_path), 'KIMI_TRACE': str(tmp_path / f'preexec-{index}-trace')},
                preexec=hook, workspace=str(tmp_path), prompt='ok', acc=None,
                register=spawned.append, reuse_pool=True, account_key=f'preexec-{index}',
            )
            assert rc == 0, error
            assert acc.session_id and '最终正文' in acc.content
            assert spawned and os.getpgid(spawned[0].pid) == spawned[0].pid
        assert marker.read_text() == 'ran'
    finally:
        await close_kimi_pool()
