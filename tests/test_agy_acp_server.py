"""通过独立子进程验证 AGY ACP 的行协议及连接生命周期。"""
import asyncio
import json
import sys
import time
from functools import wraps

import pytest

from modules.agy_acp_server import (
    _IdlePool, _POOL_ENV_KEYS, _StdioConnection, _feed_update, _pool_key,
    _run_prompt_loop, close_agy_pool, run_agy_acp_server,
)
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
    reply(key, dict(stopReason='end_turn', usage=dict(inputTokens=input_tokens, cachedReadTokens=2,
               outputTokens=3, thoughtTokens=1, totalTokens=input_tokens+5)))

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
        self.cancel_sent = 0
        self.reusable = True

    async def read(self):
        while not self.queue:
            await asyncio.sleep(0.02)
        return self.queue.pop(0)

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


@async_test
async def test_silence_watchdog_warns_then_auto_ends_and_keeps_content(agy):
    run, trace, procs = agy
    snapshots = []
    try:
        acc, rc, error = await run(
            'hold', progress=lambda acc: snapshots.append(dict(acc.stage_metrics.get('silence_watchdog') or {})),
            silence_warn_sec=0.4, silence_cancel_sec=0.9, silence_poll_sec=0.1)
        assert rc == 0, error
        # 工具事件前的正文段在累加器内被归档保存，看门狗不得破坏任何已产出内容。
        assert '工具前正文' in acc._archived_parts and '已自动结束本轮挂起' in acc.content
        assert acc.stage_metrics['silence_watchdog']['state'] == 'auto_ended'
        assert acc.stage_metrics['silence_watchdog']['draining'] is False
        # 原有正文完整保留场景没有运行中工具，须继续按成功收尾。
        assert acc.stage_metrics['silence_watchdog']['unfinished_tools'] is False
        assert any(snapshot.get('state') == 'warning' for snapshot in snapshots)
        assert any(frame.get('method') == 'session/cancel' for frame in trace())
        # 自动收尾后的连接不得归还连接池：下一轮必须新起进程，旧进程已被关闭。
        _, rc2, error2 = await run('ok')
        assert rc2 == 0, error2
        assert procs[0] is not procs[1] and procs[0].returncode is not None
    finally:
        await close_agy_pool()


@async_test
async def test_silence_watchdog_uses_shorter_cancel_limit_while_draining(agy):
    run, _, _ = agy
    started = time.monotonic()
    try:
        acc, rc, error = await run(
            'hold', reuse=False, is_draining=lambda: True,
            silence_warn_sec=0.2, silence_cancel_sec=5.0, silence_drain_cancel_sec=0.5,
            silence_poll_sec=0.1)
        elapsed = time.monotonic() - started
        assert rc == 0, error
        # 排空态走 0.5s 缩短阈值及时收尾，远小于 5s 的常规阈值。
        assert elapsed < 3.0 and '工具前正文' in acc._archived_parts
        watchdog = acc.stage_metrics['silence_watchdog']
        assert watchdog['state'] == 'auto_ended' and watchdog['draining'] is True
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
async def test_silence_watchdog_running_tool_returns_error_without_success_note():
    acc = StreamTurnAccumulator('agy')
    acc.content = '正文已输出'
    assert _feed_update(acc, dict(sessionUpdate='tool_call', toolCallId='bash', title='执行命令',
                                  status='in_progress', rawInput={'command': 'long-task'})) is True
    conn = ScriptedConn()
    rc, error = await _watchdog_loop(conn, acc, lambda: None, warn=0.1, cancel=0.2, poll=0.02)
    assert rc == 1 and acc.agy_cli_error is True
    assert '仍有未结束的工具调用' in error
    assert conn.cancel_sent == 1 and conn.reusable is False
    watchdog = acc.stage_metrics['silence_watchdog']
    assert watchdog['state'] == 'auto_ended' and watchdog['unfinished_tools'] is True
    # 工具被强行中断时不得宣称正文完整保留，已有内容与工具事件须继续留存。
    assert '已自动结束本轮挂起' not in acc.content and '已自动结束本轮挂起' not in acc._archived_parts
    assert '正文已输出' in acc._archived_parts
    assert acc.tool_events[0]['status'] == 'running'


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
