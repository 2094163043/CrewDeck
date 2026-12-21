"""通过独立子进程验证 AGY ACP 的行协议及连接生命周期。"""
import asyncio
import json
import sys
import time
from functools import wraps

import pytest

import modules.acp_runtime as acp_runtime
import modules.agy_acp_server as agy_module
import modules.readonly_policy as readonly_policy
from modules.agy_acp_server import (
    _AgyConnection, _AgySessionRunner, _IdlePool, _POOL_ENV_KEYS, _StdioConnection, _feed_update, _pool_key,
    _is_readonly_permission_request, _is_readonly_shell_command, _run_prompt_loop, _select_permission_option,
    close_agy_pool, prewarm_agy_acp_server, run_agy_acp_server, unregister_title_connection,
)
from modules.acp_runtime import AcpSessionOptions, ProtocolError
from modules.cli_runners import StreamTurnAccumulator, _apply_agy_auto_compact_env
from modules.db import HubDatabase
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

def end(key, input_tokens=4):
    result = dict(stopReason='end_turn', usage=dict(inputTokens=input_tokens, cachedReadTokens=2,
                  outputTokens=3, thoughtTokens=1, totalTokens=input_tokens+5))
    # 记录上游结束回执，用于断言反向提问回答先于 end_turn 到达。
    trace(reply=key, result=result)
    emit(id=key, result=result)

def config():
    model = dict(id='model', category='model', options=[dict(value='gemini')])
    thought = dict(id='thought_level', category='thought_level')
    if os.environ.get('AGY_FAKE_CURRENT_CONFIG'):
        model['currentValue'] = 'gemini-4-neon'
        thought['currentValue'] = 'xhigh'
    return dict(sessionId=session, configOptions=[model, thought])

def trace(**record):
    with Path('agy-trace').open('a') as stream:
        print(json.dumps(dict(pid=os.getpid(), **record)), file=stream)

session, active, count = None, None, 0
trace(argv=sys.argv[1:])
for line in sys.stdin:
    frame = json.loads(line)
    key, method = frame.get('id'), frame.get('method')
    p = frame.get('params', {})
    if not method:
        trace(reply=key, result=frame.get('result'), error=frame.get('error'))
        if key == 9001:
            body('权限已处理')
            end(active)
        elif key == 9100:
            trace(question_reply=frame.get('result'))
            body('已回答')
            update('tool_call_update', toolCallId='ask', status='completed', rawOutput='已选择')
            end(active)
        continue
    trace(method=method, params={k:v for k,v in p.items() if k != 'prompt'})
    if method == 'initialize':
        reply(key, dict(protocolVersion=1, agentCapabilities=dict(loadSession=True,
              sessionCapabilities=dict(close={}, load={}, resume={}), promptCapabilities=dict(image=True))))
    elif method == 'session/new':
        count += 1
        session = f'{os.getpid()}-{count}'
        reply(key, config())
    elif method in ('session/resume', 'session/load'):
        session = p['sessionId']
        if session == 'restart' and count:
            sys.exit()
        if method == 'session/resume' and session == 'via-load':
            error(key, -32601, 'resume 不可用')
        elif session == 'missing':
            error(key, -32001, '没有历史')
        else:
            body('历史正文不能进入本轮')
            reply(key, config())
    elif method == 'session/close':
        reply(key)
    elif method.startswith('session/set_'):
        reply(key, config())
    elif method == 'session/cancel':
        reply(active, dict(stopReason='cancelled'))
    elif method == 'session/prompt':
        blocks = p['prompt']
        text = blocks[0]['text']
        head = text.splitlines()[0]
        trace(prompt=text, images=[(x['mimeType'], len(x['data'])) for x in blocks[1:]])
        if head in ('hold', 'rollback', 'cancel'):
            active = key
            body('工具前正文')
            body('思考', 'agent_thought_chunk')
            update('tool_call', toolCallId='one', title='读取', status='in_progress', rawInput={'command':'cat file'})
            update('tool_call_update', toolCallId='one', status='completed', rawOutput='结果')
            update('plan', entries=[dict(content='步骤',status='completed')])
            update('usage_update', used=999, size=4096)
            update('config_option_update', configOptions=[None, 5, {}, {'id': []}])
            update('config_option_update', configOptions='无效配置')
            emit(method='session/update', params=[None])
        elif head == 'model-update':
            active = key
            update('config_option_update', configOptions=[
                dict(id='model', category='model', currentValue='gemini-4-neon'),
                dict(id='thought_level', category='thoughtLevel', currentValue='xhigh')])
            update('usage_update', used=184939, size=1048576)
            update('config_option_update', configOptions=[
                dict(id='model', category='model', currentValue='gemini-4-carbon'),
                dict(id='thought_level', category='thought_level', currentValue='high')])
            end(key)
        elif head == 'invalid':
            error(key, -32602, '空追加')
        elif head == 'eof':
            active = key
            body('EOF 前正文')
            print('fake fatal before end_turn', file=sys.stderr, flush=True)
            sys.exit(7)
        elif head in ('middle', 'last'):
            end(active)
            active = key
            body('中段正文' if head == 'middle' else '最终正文')
            if head == 'last':
                end(key, 8)
        elif head == 'permission':
            active = key
            emit(id=9000, method='session/request_permission', params=dict(sessionId=session,
                 toolCall=dict(kind='edit'), options=[dict(optionId='allow', kind='allow_once'),
                                                    dict(optionId='deny', kind='reject_once')]))
            emit(id=9001, method='workspace/unknown', params={})
        elif head == 'ask-question':
            active = key
            body('提问前正文')
            update('tool_call', toolCallId='ask', name='ask_question', title='Ask question',
                   status='in_progress', rawInput={'message': '请选择'})
            emit(id=9100, method='elicitation/create', params=dict(sessionId=session,
                 message='请选择发布方式', requestedSchema=dict(type='object', properties=dict(
                 q1=dict(type='string', title='发布方式', oneOf=[
                     dict(const='stable', title='稳定版'), dict(const='preview', title='预览版')])),
                 required=['q1'])))
        else:
            body('普通正文')
            end(key)
'''


@pytest.fixture
def agy(tmp_path):
    binary = tmp_path / 'agy'
    binary.write_text(f'#!{sys.executable}\n' + FAKE)
    binary.chmod(0o755)
    procs = []

    async def run(prompt='ok', *, env=None, permission='auto', resume=None, model='', effort='',
                  attachments=None, control=None, progress=None, stop_event=None, reuse=True, **extra):
        acc = StreamTurnAccumulator('agy', resumed=bool(resume))
        result = await run_agy_acp_server(
            binary=str(binary), env={'HOME': str(tmp_path), **(env or {})}, preexec=None,
            workspace=str(tmp_path), prompt=prompt, model=model, effort=effort, permission=permission,
            resume=resume, attachments=attachments or [], control=control or TurnControl('turn', 'acp', lambda _: None),
            acc=acc, progress=(lambda: progress(acc)) if progress else lambda: None,
            register=procs.append, reuse_pool=reuse, stop_event=stop_event, **extra,
        )
        return result

    def trace():
        return [json.loads(line) for line in (tmp_path / 'agy-trace').read_text().splitlines()]

    return run, trace, procs


def test_pool_key_includes_agy_auto_compact_override():
    assert 'AGY_CLI_AUTO_COMPACT_OVERRIDE' in _POOL_ENV_KEYS
    args = ('agy', '/workspace', 'auto')
    default_env = {'AGY_CLI_AUTO_COMPACT_OVERRIDE': '512000'}
    compact_env = {'AGY_CLI_AUTO_COMPACT_OVERRIDE': '768000'}
    assert _pool_key(*args, default_env, _POOL_ENV_KEYS) != _pool_key(*args, compact_env, _POOL_ENV_KEYS)


def test_agy_pool_adapter_registered():
    spec = acp_runtime.get_pool_adapter('agy-acp')
    assert isinstance(spec, acp_runtime.PoolAdapterSpec)
    assert acp_runtime.POOL_ADAPTERS['agy-acp'] is spec
    assert spec.adapter_id == 'agy-acp'
    assert spec.engines == ('agy',)
    assert spec.run_fn is run_agy_acp_server
    assert spec.prewarm_fn is prewarm_agy_acp_server
    assert spec.close_fn is close_agy_pool
    assert spec.supports_pool is True


@async_test
async def test_prewarm_uses_shared_coordinator_and_reuses_run_process(agy, tmp_path, monkeypatch):
    run, trace, procs = agy
    await close_agy_pool()
    binary = tmp_path / 'agy'
    env = {'HOME': str(tmp_path)}
    calls = []
    shared_prewarm = agy_module.prewarm_with_spec

    async def tracked_prewarm(**kwargs):
        calls.append(kwargs)
        return await shared_prewarm(**kwargs)

    monkeypatch.setattr(agy_module, 'prewarm_with_spec', tracked_prewarm)
    try:
        first = await prewarm_agy_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(tmp_path))
        assert first == {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
        assert len(calls) == 1
        assert calls[0]['pool'] is agy_module._POOL
        assert calls[0]['key'] == _pool_key(
            str(binary), str(tmp_path), 'auto', env, agy_module._POOL_ENV_KEYS)
        assert callable(calls[0]['spawn_and_init_fn'])
        conn, = list(agy_module._POOL.entries)
        prewarmed_proc = conn.proc
        assert conn.request_dispatcher is None

        again = await prewarm_agy_acp_server(
            binary=str(binary), env=env, preexec=None, workspace=str(tmp_path))
        assert again == {'ok': True, 'prewarmed': False, 'reason': 'already_warm'}
        assert len(calls) == 2

        acc, rc, error = await run()
        assert rc == 0, error
        assert procs == [prewarmed_proc]
        assert len([row for row in trace() if row.get('pid') == prewarmed_proc.pid
                    and row.get('method') == 'initialize']) == 1
    finally:
        await close_agy_pool()


def test_readonly_helpers_delegate_to_shared_policy(monkeypatch):
    assert agy_module._READONLY_TOOL_TOKENS is readonly_policy.ACP_READONLY_TOOL_TOKENS
    assert agy_module._WRITE_TOOL_TOKENS is readonly_policy.ACP_WRITE_TOOL_TOKENS
    assert agy_module._EXEC_TOOL_TOKENS is readonly_policy.ACP_EXEC_TOOL_TOKENS
    assert agy_module._READONLY_COMMANDS is readonly_policy.READONLY_COMMANDS
    assert agy_module._GIT_READONLY_SUBCOMMANDS is readonly_policy.GIT_READONLY_SUBCOMMANDS
    calls = []

    def shell_policy(command, *, allow_readonly_pipe=False):
        calls.append(('shell', command, allow_readonly_pipe))
        return True

    def permission_policy(params):
        calls.append(('permission', params))
        return True

    monkeypatch.setattr(readonly_policy, 'is_readonly_shell_command', shell_policy)
    monkeypatch.setattr(readonly_policy, 'is_acp_readonly_tool_call', permission_policy)
    assert _is_readonly_shell_command('ls') is True
    assert _is_readonly_permission_request({'toolCall': {'kind': 'read'}}) is True
    assert calls == [('shell', 'ls', False), ('permission', {'toolCall': {'kind': 'read'}})]


@pytest.mark.parametrize('tool_name,command,expected', [
    ('read_file', None, True),
    ('mcp__agy__read_file', None, True),
    ('查看目录', None, True),
    ('edit_file', None, False),
    ('read_and_write_file', None, False),
    ('unknown_tool', None, False),
    ('execute', None, False),
    ('execute', 'ls -la', True),
    ('run_command', '/usr/bin/git status --short', True),
    ('bash', 'git grep needle', True),
    ('bash', "sed -n '1,5p' file", True),
    ('bash', '/bin/cat file', True),
    ('bash', 'git add file', False),
    ('bash', 'git diff --output=/tmp/out file', False),
    ('bash', "git diff '--format=%G?'", False),
    ('bash', 'find . -delete', False),
    ('bash', 'find . -fprint0', False),
    ('bash', "find . -name '*.py'", True),
    ('bash', "sed -i 's/a/b/' file", False),
    ('bash', 'sort -o out file', False),
    ('bash', 'rg --pre cat needle .', False),
    ('bash', 'cat file | grep text', False),
    ('bash', 'cat file > copy', False),
    ('bash', 'cat *', False),
    ('bash', 'unknown-command', False),
    ('read_file', 'cat file', False),
    ('unknown_tool', 'cat file', False),
])
def test_plan_permission_readonly_boundaries(tool_name, command, expected):
    tool_call = dict(kind=tool_name)
    if command is not None:
        tool_call['rawInput'] = {'command': command}
    params = dict(toolCall=tool_call, options=[
        dict(optionId='allow', kind='allow_once'),
        dict(optionId='deny', kind='reject_once'),
    ])
    assert _is_readonly_permission_request(params) is expected
    assert _select_permission_option(params, 'plan') == ('allow' if expected else 'deny')
    if command is not None and tool_name in ('execute', 'run_command', 'bash'):
        assert _is_readonly_shell_command(command) is expected


def test_apply_agy_auto_compact_env_default_override_and_model_clamp(tmp_path):
    db = HubDatabase(tmp_path / 'agy-env.db')
    env = {'AGY_CLI_AUTO_COMPACT_OVERRIDE': '残留值'}
    try:
        _apply_agy_auto_compact_env(env, db, 'gemini-small-high')
        assert 'AGY_CLI_AUTO_COMPACT_OVERRIDE' not in env

        db.set_setting('ui_prefs', {'agy_auto_compact_tokens': 768_000})
        _apply_agy_auto_compact_env(env, db, 'gemini-small-high')
        assert env['AGY_CLI_AUTO_COMPACT_OVERRIDE'] == '768000'

        db.save_reported_window('agy', 'gemini-small-high', 200_000)
        _apply_agy_auto_compact_env(env, db, 'gemini-small-xhigh')
        assert env['AGY_CLI_AUTO_COMPACT_OVERRIDE'] == '200000'
    finally:
        db.close()


def test_feed_update_preserves_run_command_metadata_and_cancelled_status():
    acc = StreamTurnAccumulator('agy')
    args = dict(CommandLine='cat file', toolSummary='读取文件内容', WaitMsBeforeAsync=1000)
    assert _feed_update(acc, dict(
        sessionUpdate='tool_call', toolCallId='run', name='run_command', title='Run command',
        status='in_progress', rawInput=args)) is True
    tool = acc.tool_events[0]
    assert json.loads(tool['detail']) == {**args, '_title': 'Run command'}
    assert tool['status'] == 'running' and acc.current_phase() == 'tools'
    assert _feed_update(acc, dict(
        sessionUpdate='tool_call_update', toolCallId='run', status='cancelled', rawOutput='已取消')) is True
    assert tool['status'] == 'cancelled' and acc.current_phase() != 'tools'
    assert tool['output'] == '已取消'


def test_feed_update_preserves_read_file_line_metadata():
    acc = StreamTurnAccumulator('agy')
    args = dict(Path='demo.py', StartLine=10, EndLine=20)
    assert _feed_update(acc, dict(
        sessionUpdate='tool_call', toolCallId='read', name='read_file', title='Read file',
        status='pending', rawInput=args)) is True
    assert json.loads(acc.tool_events[0]['detail']) == {**args, '_title': 'Read file'}


def test_feed_update_keeps_simple_single_argument_detail_compatible():
    acc = StreamTurnAccumulator('agy')
    assert _feed_update(acc, dict(
        sessionUpdate='tool_call', toolCallId='simple', title='读取', status='in_progress',
        rawInput={'command': 'cat file'})) is True
    assert acc.tool_events[0]['detail'] == 'cat file'


@async_test
async def test_reuse_and_resume_options(agy):
    run, trace, procs = agy
    try:
        first, rc, error = await run(model='gemini', effort='high')
        assert rc == 0, error
        same, rc, error = await run(resume=first.session_id, model='gemini-low', effort='xhigh')
        assert rc == 0, error
        assert same.session_id == first.session_id and same.content == '普通正文'
        other, rc, error = await run()
        assert rc == 0, error
        assert other.session_id != same.session_id and procs[0] is procs[1] is procs[2]
        await run(env={'TAILAI_DEFAULT_SUBAGENT_ACCOUNT': 'other'})
        await run(env={'HTTPS_PROXY': 'http://127.0.0.1:1'})
        await run(permission='plan')
        frames = trace()
        assert len({p.pid for p in procs}) == 4
        methods = [frame.get('method') for frame in frames]
        assert 'session/resume' not in methods
        assert 'session/close' in methods
        assert methods.count('session/set_mode') == 6
        opts = [f['params'] for f in frames if f.get('method') == 'session/set_config_option']
        assert [(o['configId'], o['value']) for o in opts] == [('model', 'gemini'), ('thought_level', 'high')]
        assert [f['params']['modelId'] for f in frames if f.get('method') == 'session/set_model'] == ['gemini-low']
    finally:
        await close_agy_pool()
    assert all(p.returncode is not None for p in procs)


@async_test
async def test_resume_fallback_and_retry(agy):
    run, trace, procs = agy
    try:
        await run()
        acc, rc, error = await run(resume='restart')
        assert rc == 0, error
        assert acc.session_id == 'restart' and acc.content == '普通正文'
        assert procs[0] is procs[1] and procs[2] is not procs[1] and procs[1].returncode is not None
        loaded, rc, error = await run(resume='via-load')
        assert rc == 0, error
        assert loaded.session_id == 'via-load' and loaded.content == '普通正文'
        assert any(f.get('method') == 'session/load' for f in trace())
        missing, rc, error = await run(resume='missing')
        assert rc != 0 and error == '没有历史' and not missing.content and not missing.session_id
    finally:
        await close_agy_pool()


@async_test
@pytest.mark.parametrize('instructions', [('last',), ('middle', 'last'), ('invalid', 'middle', 'last')])
async def test_steer_handoff_and_usage(agy, tmp_path, instructions):
    run, trace, _ = agy
    uploads = tmp_path / '.tailai_uploads'
    uploads.mkdir()
    (uploads / 'image.png').write_bytes(b'x' * (2 * 1024 * 1024))
    files = [dict(rel_path='image.png', is_image=True, mime='image/png'), dict(rel_path='note.txt', is_image=False)]
    snapshots = []
    control = TurnControl('turn', 'acp', snapshots.append)
    submitted = False

    def progress(acc):
        nonlocal submitted
        if acc.context_window and not submitted:
            submitted = True
            for instruction in instructions:
                control.submit(instruction, instruction, files if instruction == 'last' else [])

    async with asyncio.timeout(10):
        acc, rc, error = await run('rollback' if 'invalid' in instructions else 'hold', control=control,
                                   progress=progress, reuse=False)
    assert rc == 0, error
    assert [control.items[key]['status'] for key in instructions] == [
        'failed' if key == 'invalid' else 'accepted' for key in instructions]
    assert all(item['status'] != 'waiting' for item in snapshots[-1])
    assert acc.content == '最终正文' and '工具前正文' in acc.thinking and '思考' in acc.thinking
    assert ('中段正文' in acc.thinking) == ('middle' in instructions)
    expected_steps = 3 if 'middle' in instructions else 2
    assert not acc.api_steps
    assert (len(acc.agy_prompt_usage), acc.input_tokens, acc.output_tokens, acc.cached_tokens, acc.reasoning_tokens) == (
        expected_steps, 6 * (expected_steps - 1) + 10, 3 * expected_steps, 2 * expected_steps, expected_steps)
    assert acc.context_window == 4096 and acc._agy_cache_reported
    stage = acc.build_telemetry(model='', user_prompt='', final_prompt='', duration_ms=50, finished=True)
    assert len(stage['agy_prompt_usage']) == expected_steps and not stage['api_steps']
    assert stage['exact_usage'] and stage['context_snapshot']['used'] == 999
    assert [(tool['id'], tool['status']) for tool in acc.tool_events] == [('one', 'done'), ('plan', 'done')]
    last_frame = next(f for f in trace() if f.get('images'))
    assert last_frame['prompt'] == 'last\n.tailai_uploads/note.txt'
    assert last_frame['images'] == [['image/png', 2796204]]


@async_test
async def test_initial_config_options_restore_explicit_thought_model(agy):
    run, _, _ = agy
    acc, rc, error = await run(env={'AGY_FAKE_CURRENT_CONFIG': '1'}, reuse=False)
    assert rc == 0, error
    assert acc._agy_acp_model == 'gemini-4-neon-xhigh'
    assert acc.detected_model == 'gemini-4-neon-xhigh'


@async_test
async def test_config_option_update_preserves_explicit_thought_model(agy):
    run, trace, _ = agy
    snapshots = []

    def progress(acc):
        snapshots.append(acc.build_telemetry(model='', user_prompt='', final_prompt='', duration_ms=50))

    acc, rc, error = await run('model-update', model='gemini-4-neon-xhigh',
                               progress=progress, reuse=False)
    assert rc == 0, error
    assert any(frame.get('method') == 'session/set_model'
               and frame['params']['modelId'] == 'gemini-4-neon-xhigh' for frame in trace())
    recorded = next(stage for stage in snapshots if stage.get('context_snapshot'))
    assert recorded['context_snapshot']['model'] == 'gemini-4-neon-xhigh'
    assert recorded['context_snapshot']['used'] == 184939
    assert recorded['context_snapshot']['size'] == 1048576
    assert acc._agy_acp_model == 'gemini-4-carbon-high'
    assert acc.detected_model == 'gemini-4-carbon-high'
    assert acc.context_window == 0
    assert acc.build_telemetry(model='', user_prompt='', final_prompt='', duration_ms=50)[
        'context_snapshot'] is None


@async_test
@pytest.mark.parametrize('mode,choice', [('plan', 'deny'), ('auto', 'allow')])
async def test_permissions_and_unsupported_requests(agy, mode, choice):
    run, trace, _ = agy
    acc, rc, error = await run('permission', permission=mode, reuse=False)
    assert rc == 0, error
    assert acc.content == '权限已处理'
    frames = trace()
    assert ('--dangerously-skip-permissions' in frames[0]['argv']) == (mode == 'auto')
    assert next(f['result'] for f in frames if f.get('reply') == 9000) == {
        'outcome': {'outcome': 'selected', 'optionId': choice}}
    assert next(f['error'] for f in frames if f.get('reply') == 9001)['code'] == -32601


@async_test
async def test_elicitation_full_handshake_and_borrowed_connection(agy, monkeypatch):
    run, trace, procs = agy
    opened = []
    answered = []
    pending_seen = []
    active_runners = []
    submit_tasks = []
    submitting = False
    control = None
    original_handle = _AgySessionRunner.handle_elicitation

    async def checked_handle(runner, params, frame):
        active_runners.append(runner)
        return await original_handle(runner, params, frame)

    monkeypatch.setattr(_AgySessionRunner, 'handle_elicitation', checked_handle)

    import modules.agy_acp_server as agy_module
    original_start_reader = _AgySessionRunner._start_reader

    async def checked_start_reader(runner):
        if runner._reader_task is None:
            # 每次握手 reader 取消后，新回合 reader 启动前归属必须已经显式清空。
            assert getattr(runner.conn, 'request_dispatcher', None) is None
        await original_start_reader(runner)

    original_pool_put = agy_module._POOL.put

    async def checked_pool_put(key, conn):
        # 回合 reader 结束后连接回池，不得残留已结束 runner 的引用。
        assert getattr(conn, 'request_dispatcher', None) is None
        await original_pool_put(key, conn)

    monkeypatch.setattr(_AgySessionRunner, '_start_reader', checked_start_reader)
    monkeypatch.setattr(agy_module._POOL, 'put', checked_pool_put)

    async def submit():
        nonlocal submitting
        try:
            # 挂起时间严格超过取消阈值，验证 pending_questions 持续豁免看门狗。
            await asyncio.sleep(0.65)
            payload = control.pending_question
            assert payload is not None
            answered.append(time.monotonic() - opened[0][2])
            control.answer_question(payload['id'], 'submit', {'q1': {'selected': ['stable']}})
        finally:
            submitting = False

    def on_question(payload, action):
        nonlocal submitting
        if action == 'opened':
            pending_seen.append(bool(active_runners[-1].context['pending_questions']))
            assert not submitting, '同一轮提问只能调度一次回答任务'
            submitting = True
            # 由 opened 回调单次调度，避免 progress 重入创建多个回答任务。
            submit_tasks.append(asyncio.create_task(submit()))
        opened.append((payload, action, time.monotonic()))

    first_session = None
    try:
        for index in range(2):
            opened.clear()
            answered.clear()
            pending_seen.clear()
            active_runners.clear()
            submit_tasks.clear()
            submitting = False
            # run_pooled 会在每轮结束关闭 control；温热复用仅复用连接，不复用已关闭控制对象。
            control = TurnControl('turn', 'acp', lambda _: None, on_question=on_question)
            acc, rc, error = await run(
                'ask-question', resume=first_session, control=control,
                silence_warn_sec=0.1, silence_cancel_sec=0.25,
                silence_drain_cancel_sec=0.1, silence_poll_sec=0.02)
            # 主动等待并检索回答任务异常，杜绝未检索 Task exception。
            await asyncio.gather(*submit_tasks)
            assert (rc, error) == (0, '')
            first_session = acc.session_id
            assert len(opened) == 2
            assert [event[1] for event in opened] == ['opened', 'submit']
            assert pending_seen == [True], 'open_question 触发时 pending_questions 必须非空'
            assert opened[0][0]['source_method'] == 'elicitation/create'
            assert answered and answered[0] > 0.25
            assert control.pending_question is None
            assert '已回答' in acc._archived_parts
            assert acc.tool_events[0]['status'] == 'done'
            assert 'elicitation_orphan' not in acc.stage_metrics
            assert 'silence_watchdog' not in acc.stage_metrics
        assert procs[0] is procs[1], '温热复用连接不应重新启动子进程'
        rows = trace()
        assert len([row for row in rows if row.get('method') == 'initialize']) == 1
        replies = [row for row in rows if 'question_reply' in row]
        assert len(replies) == 2
        assert all(reply['question_reply']['action'] == 'accept' for reply in replies)
        assert all(reply['question_reply']['content']['q1'] == 'stable' for reply in replies)
        # 上游必须在收到 JSON-RPC 回答回执后才结束 prompt。
        receipt_positions = [pos for pos, row in enumerate(rows) if row.get('reply') == 9100]
        assert len(receipt_positions) == 2
        for pos in receipt_positions:
            assert any(row.get('result', {}).get('stopReason') == 'end_turn' for row in rows[pos + 1:])
    finally:
        # 断言失败时也要回收尚未完成的回答任务，并显式传播其异常。
        if submit_tasks:
            await asyncio.gather(*submit_tasks, return_exceptions=True)
        await close_agy_pool()


@async_test
async def test_direct_agy_read_keeps_permission_and_unknown_receipts():
    class Writer:
        def __init__(self):
            self.frames = []

        def is_closing(self):
            return False

        def write(self, data):
            self.frames.append(json.loads(data))

        async def drain(self):
            pass

    proc = type('Proc', (), {})()
    proc.returncode = None
    proc.stdin = Writer()
    proc.stdout = asyncio.StreamReader()
    proc.stderr = asyncio.StreamReader()
    requests = [
        dict(id=1, method='session/request_permission', params=dict(options=[
            dict(kind='allow_once', optionId='allow'), dict(kind='reject_once', optionId='deny')])),
        dict(id=2, method='workspace/unknown', params={}),
    ]
    for request in requests:
        proc.stdout.feed_data(json.dumps(dict(jsonrpc='2.0', **request)).encode() + b'\n')
    proc.stdout.feed_eof()
    proc.stderr.feed_eof()
    conn = _AgyConnection(proc)
    try:
        assert conn.request_handler is None
        assert (await conn.read())['id'] == 1
        assert (await conn.read())['id'] == 2
        assert conn.request_handler is None, '兼容读取路径不得再安装空操作哨兵'
        assert conn.request_dispatcher is None
        assert proc.stdin.frames == [
            dict(jsonrpc='2.0', id=1, result=dict(outcome=dict(outcome='selected', optionId='allow'))),
            dict(jsonrpc='2.0', id=2, error=dict(code=-32601, message='工作台不支持此交互请求')),
        ]
    finally:
        await asyncio.gather(conn._stderr_task, return_exceptions=True)
        unregister_title_connection(conn)


@async_test
async def test_ask_question_orphan_auto_cancels_and_clears(caplog, monkeypatch):
    import modules.agy_acp_server as agy_module

    monkeypatch.setattr(agy_module, '_ELICITATION_ORPHAN_SEC', 0.02)
    acc = StreamTurnAccumulator('agy')
    assert _feed_update(acc, dict(sessionUpdate='tool_call', toolCallId='ask', name='ask_question',
                                  title='Ask question', status='in_progress'))
    pending = set()
    progress_calls = []
    conn = ScriptedConn()
    runner = _AgySessionRunner(conn, AcpSessionOptions(workspace='/tmp'), dict(
        acc=acc, pending_questions=pending, progress=lambda: progress_calls.append(1)))
    await runner.on_idle_tick(0)
    assert 'elicitation_orphan' not in acc.stage_metrics

    # 真实未完成提问存在时无限豁免，并清除孤儿诊断。
    question = asyncio.get_running_loop().create_future()
    pending.add(question)
    await asyncio.sleep(0.03)
    await runner.on_idle_tick(0.03)
    assert 'elicitation_orphan' not in acc.stage_metrics and conn.cancel_sent == 0
    pending.clear()
    question.cancel()
    await runner.on_idle_tick(0.04)
    await asyncio.sleep(0.03)
    with pytest.raises(ProtocolError, match='底层交互选择栏未送达'):
        await runner.on_idle_tick(0.07)
    marker = acc.stage_metrics['elicitation_orphan']
    assert marker['state'] == 'auto_ended' and marker['tool_ids'] == ['ask']
    assert '超过 0.02 秒' in marker['message']
    assert conn.cancel_sent == 1 and conn.reusable is False and acc.agy_cli_error is True
    assert len([record for record in caplog.records if 'elicitation_orphan' in record.message or 'ask_question' in record.message]) == 1
    assert progress_calls
    await runner.close()


@async_test
async def test_cancel_discards_connection(agy):
    run, trace, procs = agy
    stop = asyncio.Event()
    try:
        _, rc, error = await run('cancel', stop_event=stop,
                                 progress=lambda acc: stop.set() if acc.context_window else None)
        assert rc == 130 and error == '本轮已取消'
        assert any(f.get('method') == 'session/cancel' for f in trace())
        assert procs[0].returncode is not None
        await run()
        assert procs[0] is not procs[1]
    finally:
        await close_agy_pool()


@async_test
async def test_idle_limit_and_expiration_are_safe():
    class Conn:
        reusable = True
        closed = 0

        async def aclose(self):
            self.closed += 1

    pool = _IdlePool(3, 0.01)
    a, b, c, d, other = (Conn() for _ in range(5))
    for conn in (a, b, c, other, d):
        await pool.put('other' if conn is other else 'same', conn)
    assert a.closed == 1 and other.closed == 0
    assert await pool.take('same') is d
    pool.expire(d)
    assert not d.closed
    await asyncio.sleep(0.03)
    await pool.close()
    assert [conn.closed for conn in (a, b, c, d, other)] == [1, 1, 1, 0, 1]


@async_test
async def test_writer_flushes_while_stdout_is_idle():
    class Writer:
        def __init__(self):
            self.enter = asyncio.Event()
            self.release = asyncio.Event()
            self.calls = 0

        def is_closing(self):
            return False

        def write(self, _):
            pass

        async def drain(self):
            self.calls += 1
            self.enter.set()
            await self.release.wait()

    class Proc:
        returncode = None
        stderr = asyncio.StreamReader()

        def __init__(self):
            self.stdin = Writer()

    conn = _StdioConnection(Proc())
    try:
        conn.write({'data': 'x' * (2 * 1024 * 1024)})
        async with asyncio.timeout(1):
            await conn.proc.stdin.enter.wait()
        flushed = conn._flush_task
        conn.write({'data': 'second'})
        assert conn._flush_task is flushed and conn.proc.stdin.calls == 1
        conn.proc.stdin.release.set()
        await flushed
        assert conn._flush_task is None
    finally:
        conn._stderr.cancel()
        await asyncio.gather(conn._stderr, return_exceptions=True)


# ---- 分层静默看门狗 ----

def _body_frame(text):
    return dict(method='session/update', params=dict(sessionId='watch-s1', update=dict(
        sessionUpdate='agent_message_chunk', content=dict(type='text', text=text))))


def _end_frame(key):
    return dict(id=key, result=dict(stopReason='end_turn'))


class ScriptedConn:
    """看门狗单测用脚本化连接：按序回放帧，队列空时轮询等待新帧到达。"""

    def __init__(self, frames=()):
        self.queue = list(frames)
        self.session_id = 'watch-s1'
        self.serial = 0
        self.prompts = []
        self.sent = []
        self.cancel_sent = 0
        self.reusable = True

    async def send(self, frame):
        self.sent.append(frame)

    async def aclose(self):
        self.reusable = False

    async def read(self):
        while not self.queue:
            await asyncio.sleep(0.02)
        frame = self.queue.pop(0)
        callback = getattr(self, 'on_activity', None)
        if callable(callback):
            callback()
        return frame

    def prompt(self, text, workspace, attachments):
        self.serial += 1
        self.prompts.append(text)
        return self.serial

    def cancel(self):
        self.cancel_sent += 1

    @staticmethod
    def is_response(frame):
        return 'id' in frame and 'method' not in frame

    @staticmethod
    def result(frame):
        if frame.get('error'):
            raise ProtocolError(frame['error'].get('message') or 'AGY 拒绝追加')
        return frame.get('result') or {}


def _watchdog_loop(conn, acc, progress, *, pending=(), has_subagents=None, draining=None,
                   warn=0.2, cancel=5.0, drain_cancel=0.3, poll=0.05):
    control = TurnControl('turn', 'acp', lambda _: None)
    return _run_prompt_loop(
        conn, '/tmp', '看门狗', [], control, acc, progress,
        stop_event=None, home_dir=None, start_question=lambda frame: None,
        pending_questions=pending, silence_warn_sec=warn, silence_cancel_sec=cancel,
        silence_drain_cancel_sec=drain_cancel, silence_poll_sec=poll,
        has_active_subagents=has_subagents, is_draining=draining)


def _direct_agy_runner(conn=None, acc=None):
    acc = acc or StreamTurnAccumulator('agy')
    ctx = dict(acc=acc, pending_questions=set(), progress=lambda: None, on_title=None, home_dir=None,
               has_active_subagents=None, is_draining=None, silence_warn_sec=300.0,
               silence_cancel_sec=900.0, silence_drain_cancel_sec=300.0, silence_poll_sec=0.01,
               system_rules='', interactive=False, answer=None)
    runner = _AgySessionRunner(conn or ScriptedConn(), AcpSessionOptions(
        workspace='/tmp', idle_poll_seconds=0.01, tail_drain_seconds=0.01), ctx)
    runner.session_id = conn.session_id if conn is not None else runner.conn.session_id
    return runner


async def _wait_until(predicate, timeout=2.0):
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(0.005)


@async_test
async def test_agy_steer_new_receipt_first_waits_for_all_handoffs():
    conn = ScriptedConn()
    runner = _direct_agy_runner(conn)
    control = TurnControl('turn', 'agy-acp', lambda _: None)
    handoffs = []
    original_handoff = runner.on_steer_handoff

    async def record_handoff(item, old, new, result):
        handoffs.append((old, new))
        await original_handoff(item, old, new, result)

    runner.on_steer_handoff = record_handoff
    task = asyncio.create_task(runner.run_turn('hold', control=control))
    try:
        await _wait_until(lambda: len(conn.sent) == 1)
        control.submit('one', 'one', [])
        control.submit('two', 'two', [])
        assert conn.sent[0]['params']['prompt'][0]['text'] == 'hold'
        assert conn.prompts == ['one', 'two']
        # 最终新 prompt 先回执也不能结单，两个旧 prompt 仍必须依次移交。
        conn.queue.append(_end_frame(3))
        await asyncio.sleep(0.05)
        assert not task.done()
        assert [control.items[key]['status'] for key in ('one', 'two')] == ['waiting', 'waiting']
        conn.queue.append(_end_frame(2))
        await _wait_until(lambda: control.items['two']['status'] == 'accepted')
        assert not task.done() and control.items['one']['status'] == 'waiting'
        conn.queue.append(_end_frame(1))
        assert await task == (0, '')
        assert handoffs == [(2, 3), (1, 2)]
        assert all(item['status'] == 'accepted' for item in control.items.values())
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await runner.close()


@async_test
async def test_agy_rejected_steer_falls_back_without_unretrieved_future():
    conn = ScriptedConn()
    runner = _direct_agy_runner(conn)
    control = TurnControl('turn', 'agy-acp', lambda _: None)
    loop = asyncio.get_running_loop()
    unhandled = []
    previous_handler = loop.get_exception_handler()
    loop.set_exception_handler(lambda _loop, context: unhandled.append(context))
    task = asyncio.create_task(runner.run_turn('hold', control=control))
    try:
        await _wait_until(lambda: len(conn.sent) == 1)
        control.submit('bad', 'bad', [])
        conn.queue.append(dict(id=2, error=dict(code=-32602, message='拒绝追加')))
        await _wait_until(lambda: control.items['bad']['status'] == 'failed')
        assert runner._active_prompt == 1 and not runner._steers and not runner._superseded_keys
        assert control.items['bad']['error'] == '拒绝追加'
        conn.queue.append(_end_frame(1))
        assert await task == (0, '')
        await asyncio.sleep(0.02)
        assert not unhandled
    finally:
        loop.set_exception_handler(previous_handler)
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await runner.close()


@async_test
async def test_agy_steer_rejected_during_pending_question():
    conn = ScriptedConn()
    runner = _direct_agy_runner(conn)
    active = asyncio.get_running_loop().create_future()
    question = asyncio.get_running_loop().create_future()
    runner._active_prompt = 1
    runner._prompt_futures[1] = active
    runner.context['pending_questions'].add(question)
    try:
        with pytest.raises(RuntimeError, match='等待问题回答'):
            runner.steer(dict(id='blocked', text='不应发送', attachments=[]))
        assert conn.prompts == []
    finally:
        question.cancel()
        active.cancel()
        await runner.close()


@async_test
async def test_ask_question_orphan_without_elicitation_auto_ends(monkeypatch):
    import modules.agy_acp_server as agy_module

    monkeypatch.setattr(agy_module, '_ELICITATION_ORPHAN_SEC', 0.02)
    acc = StreamTurnAccumulator('agy')
    assert _feed_update(acc, dict(sessionUpdate='tool_call', toolCallId='ask', name='ask_question',
                                  title='Ask question', status='in_progress'))
    conn = ScriptedConn()
    with pytest.raises(ProtocolError, match='底层交互选择栏未送达'):
        await _watchdog_loop(conn, acc, lambda: None, warn=0.01, cancel=5.0, poll=0.01)
    assert conn.cancel_sent == 1 and conn.reusable is False and acc.agy_cli_error is True
    assert acc.stage_metrics['elicitation_orphan']['state'] == 'auto_ended'


@async_test
async def test_empty_body_silence_has_hard_timeout(monkeypatch):
    import modules.agy_acp_server as agy_module

    monkeypatch.setattr(agy_module, '_EMPTY_BODY_TIMEOUT_SEC', 0.05)
    acc = StreamTurnAccumulator('agy')
    conn = ScriptedConn()
    rc, error = await _watchdog_loop(conn, acc, lambda: None, warn=0.01, cancel=5.0, poll=0.01)
    assert rc == 1 and '空正文长时间无进展' in error
    assert conn.cancel_sent == 1 and conn.reusable is False and acc.agy_cli_error is True
    assert acc.stage_metrics['silence_watchdog']['reason'] == 'empty_body_timeout'


@async_test
async def test_silence_watchdog_warns_then_auto_ends_and_keeps_content(agy, caplog):
    run, trace, procs = agy
    snapshots = []
    try:
        acc, rc, error = await run(
            'hold', env={'TAILAI_THREAD_ID': 'watch-thread'},
            progress=lambda acc: snapshots.append(dict(acc.stage_metrics.get('silence_watchdog') or {})),
            silence_warn_sec=0.4, silence_cancel_sec=0.9, silence_poll_sec=0.1)
        assert rc == 0, error
        # 工具事件前的正文段在累加器内被归档保存，看门狗不得破坏任何已产出内容。
        assert '工具前正文' in acc._archived_parts and '已自动结束本轮挂起' in acc.content
        assert '未收到正常的 end_turn 回执' in acc.content and '这不是正常完成' in acc.content
        watchdog = acc.stage_metrics['silence_watchdog']
        assert watchdog['state'] == 'auto_ended'
        assert watchdog['draining'] is False
        # 原有正文完整保留场景没有运行中工具，须继续按成功收尾。
        assert watchdog['unfinished_tools'] is False
        assert watchdog['thread_id'] == 'watch-thread' and watchdog['running_tools'] == 0
        assert watchdog['cancel_limit_sec'] == 0.9
        assert any(snapshot.get('state') == 'warning' for snapshot in snapshots)
        assert any(frame.get('method') == 'session/cancel' for frame in trace())
        logs = [record.getMessage() for record in caplog.records]
        assert any('silence watchdog warning' in message and 'thread_id=watch-thread' in message
                   and 'idle_sec=' in message and 'draining=False' in message and 'running_tools=0' in message
                   for message in logs)
        assert any('silence watchdog auto_end' in message and 'thread_id=watch-thread' in message
                   and 'idle_sec=' in message and 'draining=False' in message and 'running_tools=0' in message
                   for message in logs)
        # 自动收尾后的连接不得归还连接池：下一轮必须新起进程，旧进程已被关闭。
        _, rc2, error2 = await run('ok')
        assert rc2 == 0, error2
        assert procs[0] is not procs[1] and procs[0].returncode is not None
    finally:
        await close_agy_pool()


@async_test
async def test_silence_watchdog_uses_shorter_cancel_limit_while_draining(agy, caplog):
    run, _, _ = agy
    started = time.monotonic()
    try:
        acc, rc, error = await run(
            'hold', env={'TAILAI_THREAD_ID': 'drain-thread'}, reuse=False, is_draining=lambda: True,
            silence_warn_sec=0.2, silence_cancel_sec=5.0, silence_drain_cancel_sec=0.5,
            silence_poll_sec=0.1)
        elapsed = time.monotonic() - started
        assert rc == 0, error
        # 排空态走 0.5s 缩短阈值及时收尾，远小于 5s 的常规阈值。
        assert elapsed < 3.0 and '工具前正文' in acc._archived_parts
        assert '蓝绿排空期间' in acc.content and '未收到正常的 end_turn 回执' in acc.content
        watchdog = acc.stage_metrics['silence_watchdog']
        assert watchdog['state'] == 'auto_ended' and watchdog['draining'] is True
        assert watchdog['thread_id'] == 'drain-thread'
        logs = [record.getMessage() for record in caplog.records]
        assert any('silence watchdog auto_end' in message and 'thread_id=drain-thread' in message
                   and 'draining=True' in message and 'running_tools=0' in message for message in logs)
    finally:
        await close_agy_pool()


@async_test
@pytest.mark.parametrize('exempt', ['subagents', 'questions', 'schedule'])
async def test_silence_watchdog_exemptions_skip_auto_cancel(exempt):
    acc = StreamTurnAccumulator('agy')
    acc.content = '正文已输出'
    if exempt == 'schedule':
        assert _feed_update(acc, dict(sessionUpdate='tool_call', toolCallId='cron', name='schedule_task',
                                      status='in_progress', rawInput={'cron': '每日 9 点'})) is True
    conn = ScriptedConn()
    asyncio.get_running_loop().call_later(0.7, conn.queue.append, _end_frame(1))
    pending = {object()} if exempt == 'questions' else set()
    subagents = (lambda: True) if exempt == 'subagents' else None
    progress_calls = []
    rc, error = await _watchdog_loop(conn, acc, lambda: progress_calls.append(1),
                                     pending=pending, has_subagents=subagents,
                                     warn=0.2, cancel=0.4, drain_cancel=0.3)
    assert (rc, error) == (0, '')
    assert conn.cancel_sent == 0 and conn.reusable is True
    assert '已自动结束本轮挂起' not in acc.content
    assert 'silence_watchdog' not in acc.stage_metrics


@async_test
@pytest.mark.parametrize('exempt', ['subagents', 'questions', 'schedule'])
async def test_silence_exemption_refreshes_timer_before_normal_end(exempt):
    acc = StreamTurnAccumulator('agy')
    acc.content = '正文已输出'
    pending = {object()} if exempt == 'questions' else set()
    subagent_state = {'active': exempt == 'subagents'}
    if exempt == 'schedule':
        assert _feed_update(acc, dict(sessionUpdate='tool_call', toolCallId='cron', name='schedule_task',
                                      status='in_progress', rawInput={'cron': '每日 9 点'})) is True
    conn = ScriptedConn()
    loop = asyncio.get_running_loop()

    def release_exemption():
        # 先解除豁免，再在宽限期内正常结束，验证豁免期间没有累计旧静默时长。
        if exempt == 'questions':
            pending.clear()
        elif exempt == 'subagents':
            subagent_state['active'] = False
        else:
            assert _feed_update(acc, dict(sessionUpdate='tool_call_update', toolCallId='cron',
                                          status='completed', rawOutput='已返回')) is True
        # 相对解除时刻调度结束帧，避免并发调度延迟破坏宽限期内结束的场景。
        loop.call_later(0.1, conn.queue.append, _end_frame(1))

    loop.call_later(0.7, release_exemption)
    rc, error = await _watchdog_loop(
        conn, acc, lambda: None,
        pending=pending, has_subagents=lambda: subagent_state['active'],
        warn=0.3, cancel=0.4, drain_cancel=0.3, poll=0.02)
    assert (rc, error) == (0, '')
    assert conn.cancel_sent == 0 and conn.reusable is True
    assert '已自动结束本轮挂起' not in acc.content
    # 豁免已持续超过取消阈值，解除后仍在宽限期内正常结束且未触发看门狗。
    assert 'silence_watchdog' not in acc.stage_metrics


@async_test
async def test_silence_exemption_clears_stale_warning_and_restarts_timer():
    acc = StreamTurnAccumulator('agy')
    acc.content = '正文已输出'
    conn = ScriptedConn()
    loop = asyncio.get_running_loop()
    subagent_state = {'active': False}
    snapshots = []

    def capture():
        snapshots.append(dict(acc.stage_metrics.get('silence_watchdog') or {}))

    loop.call_later(0.35, lambda: subagent_state.update(active=True))
    loop.call_later(0.55, lambda: subagent_state.update(active=False))
    loop.call_later(0.75, conn.queue.append, _end_frame(1))
    rc, error = await _watchdog_loop(
        conn, acc, capture, has_subagents=lambda: subagent_state['active'],
        warn=0.15, cancel=0.4, drain_cancel=0.3, poll=0.02)
    assert (rc, error) == (0, '') and conn.cancel_sent == 0
    states = [snapshot.get('state') for snapshot in snapshots]
    # 先出现预警，进入子代理豁免后立即清除，解除豁免也不会沿用旧计时。
    assert states[0] == 'warning' and None in states
    assert 'silence_watchdog' not in acc.stage_metrics


@async_test
async def test_silence_watchdog_running_tool_and_heartbeats_are_not_cancelled():
    acc = StreamTurnAccumulator('agy')
    acc.content = '正文已输出'
    assert _feed_update(acc, dict(sessionUpdate='tool_call', toolCallId='bash', title='执行命令',
                                  status='in_progress', rawInput={'command': 'long-task'})) is True
    conn = ScriptedConn()
    loop = asyncio.get_running_loop()
    loop.call_later(0.08, conn.queue.append, dict(method='session/update', params=dict(
        sessionId='watch-s1', update=dict(sessionUpdate='agent_thought_chunk',
        content=dict(type='text', text='仍在思考')))))
    loop.call_later(0.16, conn.queue.append, dict(method='session/update', params=dict(
        sessionId='watch-s1', update=dict(sessionUpdate='tool_call_update', toolCallId='bash',
        status='in_progress', rawOutput='心跳：仍在执行'))))
    loop.call_later(0.24, conn.queue.append, dict(method='session/update', params=dict(
        sessionId='watch-s1', update=dict(sessionUpdate='tool_call_update', toolCallId='bash',
        status='completed', rawOutput='完成'))))
    loop.call_later(0.27, conn.queue.append, _end_frame(1))
    rc, error = await _watchdog_loop(
        conn, acc, lambda: None, warn=0.02, cancel=0.1, drain_cancel=0.05, poll=0.02,
        draining=lambda: True)
    assert (rc, error) == (0, '')
    assert conn.cancel_sent == 0 and conn.reusable is True
    assert acc.tool_events[0]['status'] == 'done' and acc.tool_events[0]['output'] == '完成'
    assert '仍在思考' in acc.thinking
    assert '已自动结束本轮挂起' not in acc.content and 'silence_watchdog' not in acc.stage_metrics


@async_test
@pytest.mark.parametrize('active', ['tool', 'subagent', 'permission'])
async def test_active_work_is_exempt_even_beyond_all_silence_limits(active):
    acc = StreamTurnAccumulator('agy')
    acc.content = '正文已输出'
    if active == 'tool':
        assert _feed_update(acc, dict(sessionUpdate='tool_call', toolCallId='long', title='长耗时调用',
                                      status='in_progress')) is True
    conn = ScriptedConn()
    runner = _direct_agy_runner(conn, acc)
    runner.context['has_active_subagents'] = (lambda: True) if active == 'subagent' else None
    runner.context['is_draining'] = lambda: True
    if active == 'permission':
        control = TurnControl('permission-turn', 'agy-acp', lambda _: None)
        runner.attach_control(control)
        control.begin_request('session/request_permission')
    runner._last_activity -= 10000.0
    try:
        assert await runner.on_watchdog(10000.0) is None
        assert conn.cancel_sent == 0 and conn.reusable is True
    finally:
        if active == 'permission':
            control.end_request('session/request_permission')
        await runner.close()


@async_test
async def test_abnormal_stdout_eof_is_reported_and_keeps_partial_content(agy, caplog):
    run, _, procs = agy
    try:
        acc, rc, error = await run('eof', env={'TAILAI_THREAD_ID': 'eof-thread'}, reuse=False)
        assert rc == 1 and 'stdout EOF' in error and 'eof-thread' in error
        assert 'EOF 前正文' in acc.content and acc.agy_cli_error is True
        marker = acc.stage_metrics['acp_transport_error']
        assert marker['state'] == 'failed' and marker['thread_id'] == 'eof-thread'
        assert 'stdout EOF' in marker['error']
        assert procs[0].returncode is not None
        assert any('abnormal EOF' in record.getMessage() and 'thread_id=eof-thread' in record.getMessage()
                   for record in caplog.records)
    finally:
        await close_agy_pool()


@async_test
async def test_missing_end_turn_is_not_reported_as_success():
    acc = StreamTurnAccumulator('agy')
    conn = ScriptedConn([dict(id=1, result={})])
    rc, error = await _watchdog_loop(conn, acc, lambda: None, warn=0.1, cancel=5.0, poll=0.02)
    assert rc == 1 and '未收到明确的 end_turn 回执' in error
    assert conn.reusable is False and acc.agy_cli_error is True
    assert acc.stage_metrics['acp_transport_error']['state'] == 'failed'


@async_test
async def test_silence_watchdog_never_cancels_before_any_content():
    acc = StreamTurnAccumulator('agy')
    conn = ScriptedConn()
    asyncio.get_running_loop().call_later(0.7, conn.queue.append, _end_frame(1))
    rc, error = await _watchdog_loop(conn, acc, lambda: None, warn=0.2, cancel=0.4, drain_cancel=0.3)
    assert (rc, error) == (0, '')
    assert conn.cancel_sent == 0 and acc.content == ''
    assert 'silence_watchdog' not in acc.stage_metrics


@async_test
async def test_new_progress_resets_silence_timer_and_clears_warning():
    acc = StreamTurnAccumulator('agy')
    conn = ScriptedConn([_body_frame('第一段正文')])
    asyncio.get_running_loop().call_later(0.5, conn.queue.append, _body_frame('第二段正文'))
    asyncio.get_running_loop().call_later(1.1, conn.queue.append, _end_frame(1))
    seen = []
    rc, error = await _watchdog_loop(conn, acc, lambda: seen.append(
        dict(acc.stage_metrics.get('silence_watchdog') or {})), warn=0.2, cancel=5.0)
    assert (rc, error) == (0, '')
    assert conn.cancel_sent == 0
    assert '第二段正文' in acc.content and '已自动结束本轮挂起' not in acc.content
    states = [snapshot.get('state') for snapshot in seen]
    assert 'warning' in states and None in states
    warnings = [snapshot for snapshot in seen if snapshot.get('state') == 'warning']
    # 预警被新进展清除后计时已重置，第二次预警的静默时长从零重新起算。
    assert len(warnings) >= 2 and warnings[-1]['idle_sec'] <= warnings[0]['idle_sec'] + 1


@async_test
async def test_agy_usage_update_collects_flat_and_nested_tokens_idempotently():
    """usage_update 同时兼容顶层平铺与 usage 子字典 token，并按同一 prompt 快照差值更新。"""
    acc = StreamTurnAccumulator('agy')
    conn = ScriptedConn()
    runner = _direct_agy_runner(conn, acc)
    future = asyncio.get_running_loop().create_future()
    runner._active_prompt = 1
    runner._prompt_futures[1] = future
    try:
        await runner.handle_session_update(dict(
            sessionUpdate='usage_update', used=100, size=4096,
            inputTokens=10, cachedReadTokens=4, outputTokens=3, thoughtTokens=1, totalTokens=17), {})
        assert acc.context_window == 4096
        assert (acc.input_tokens, acc.cached_tokens, acc.output_tokens, acc.reasoning_tokens) == (14, 4, 3, 1)
        # 同一 prompt 的后续通知只累加增量，不重复叠加已有快照。
        await runner.handle_session_update(dict(
            sessionUpdate='usage_update', usage=dict(
                inputTokens=20, cachedReadTokens=4, outputTokens=5, thoughtTokens=1, totalTokens=29)), {})
        assert (acc.input_tokens, acc.cached_tokens, acc.output_tokens, acc.reasoning_tokens) == (24, 4, 5, 1)
        # 只有 totalTokens 的回执不得写入全 0 精确步。
        before_steps = len(acc.api_steps)
        await runner.handle_session_update(dict(
            sessionUpdate='usage_update', totalTokens=999), {})
        assert len(acc.api_steps) == before_steps and acc.input_tokens == 24
    finally:
        future.cancel()


@async_test
async def test_agy_steer_late_usage_update_binds_old_prompt_and_dedupes_handoff():
    """steer 后旧 prompt 未结束前到达的 usage_update 仍归旧 prompt，且与回执幂等去重。"""
    conn = ScriptedConn()
    acc = StreamTurnAccumulator('agy')
    runner = _direct_agy_runner(conn, acc)
    control = TurnControl('turn', 'agy-acp', lambda _: None)
    task = asyncio.create_task(runner.run_turn('hold', control=control))
    try:
        await _wait_until(lambda: len(conn.sent) == 1)
        control.submit('append', 'append', [])
        await _wait_until(lambda: len(conn.prompts) == 1 and runner._active_prompt == 2)
        # 旧 prompt(1) 仍在途：晚到 usage_update 必须绑定旧 prompt，而不是已被改写的新 active prompt(2)。
        conn.queue.append(dict(method='session/update', params=dict(
            sessionId=conn.session_id,
            update=dict(sessionUpdate='usage_update', inputTokens=10, cachedReadTokens=2,
                        outputTokens=3, thoughtTokens=1, totalTokens=15))))
        await _wait_until(lambda: acc.output_tokens == 3)
        # 旧 prompt 回执携带相同用量：同一 prompt_id 幂等差值更新，不重复计费。
        conn.queue.append(dict(id=1, result=dict(
            stopReason='end_turn', usage=dict(inputTokens=10, cachedReadTokens=2, outputTokens=3,
                                              thoughtTokens=1, totalTokens=15))))
        await _wait_until(lambda: control.items['append']['status'] == 'accepted')
        conn.queue.append(dict(id=2, result=dict(
            stopReason='end_turn', usage=dict(inputTokens=20, cachedReadTokens=2, outputTokens=4,
                                              thoughtTokens=1, totalTokens=26))))
        assert await task == (0, '')
        assert [(step['input_tokens'], step['cached_tokens'], step['output_tokens'], step['reasoning_tokens'])
                for step in acc.api_steps] == [(12, 2, 3, 1), (22, 2, 4, 1)]
        assert (acc.input_tokens, acc.cached_tokens, acc.output_tokens, acc.reasoning_tokens) == (34, 4, 7, 2)
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await runner.close()


def test_agy_usage_parsing_robustness_and_anonymous_steps():
    """数值解析兼容整数 float/带空白字符串，排除 bool/负数；缺省 step_index 不互相污染。"""
    acc = StreamTurnAccumulator('agy')
    acc._agy_usage(dict(input_tokens=123.0, output_tokens=' 45 ', cache_read_tokens=True,
                        thinking_tokens=-5, total_tokens='200'), 1)
    assert (acc.input_tokens, acc.output_tokens, acc.cached_tokens, acc.reasoning_tokens) == (123, 45, 0, 0)

    total_only = StreamTurnAccumulator('agy')
    total_only._agy_usage(dict(total_tokens=500), 1)
    assert not total_only.api_steps and not total_only.saw_exact_usage and total_only.input_tokens == 0

    anonymous = StreamTurnAccumulator('agy')
    anonymous._agy_usage(dict(input_tokens=100, output_tokens=10), None)
    anonymous._agy_usage(dict(input_tokens=50, output_tokens=5), None)
    assert (anonymous.input_tokens, anonymous.output_tokens, len(anonymous.api_steps)) == (150, 15, 2)

    native = StreamTurnAccumulator('agy')
    native.feed_line(json.dumps({'event': 'step_update', 'step_update': {
        'step_type': 'agent_response', 'usage': {'input_tokens': 70, 'output_tokens': 7}}}))
    native.feed_line(json.dumps({'event': 'step_update', 'step_update': {
        'step_type': 'agent_response', 'usage': {'input_tokens': 30, 'output_tokens': 3}}}))
    assert (native.input_tokens, native.output_tokens, len(native.api_steps)) == (100, 10, 2)


@async_test
async def test_acp_runtime_usage_update_forwards_flat_token_fields():
    """公共 ACP 运行时将顶层平铺 token 字段透传给下游 on_usage_update。"""
    from modules.acp_runtime import AcpSessionRunner
    seen = []

    class Recorder(AcpSessionRunner):
        async def on_usage_update(self, usage, update):
            seen.append(dict(usage))

    runner = Recorder(ScriptedConn(), AcpSessionOptions(workspace='/tmp'))
    await runner.handle_session_update(dict(
        sessionUpdate='usage_update', used=5, size=10, inputTokens=7, outputTokens=3,
        cachedReadTokens=2, thoughtTokens=1, totalTokens=13), {})
    assert seen == [dict(used=5, size=10, inputTokens=7, outputTokens=3,
                         cachedReadTokens=2, thoughtTokens=1, totalTokens=13)]
    await runner.handle_session_update(dict(sessionUpdate='usage', inputTokens=4, outputTokens=2), {})
    assert seen[-1] == dict(inputTokens=4, outputTokens=2)
