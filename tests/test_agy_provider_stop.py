"""AGY 上游流式中断识别、回退重试与自动压缩的回归测试。"""
import asyncio
import sqlite3
import time
from functools import wraps

import pytest

from modules import agy_acp_server, cli_runners
from modules.agy_acp_server import _VERIFY_CONTINUE_PROMPT, _run_prompt
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.context_bridge import TurnContextPlan
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.turn_control import TurnControl


STOP_MESSAGE = ('上游模型流式输出中断（AGY 内置重试已耗尽），已保留本轮进度：'
                'Output retries exhausted after 4 attempts')


def async_test(test):
    @wraps(test)
    def run(*args, **kwargs):
        async def scenario():
            async with asyncio.timeout(15):
                await test(*args, **kwargs)
        asyncio.run(scenario())
    return run


class _FakeConn:
    """按顺序回放 ACP 帧，只覆盖 _run_prompt 用到的接口。"""

    session_id = 'sid'

    def __init__(self, frames):
        self.frames = list(frames)
        self.prompts = []
        self.reusable = True
        self.cancelled = False

    def cancel(self):
        self.cancelled = True

    def prompt(self, text, workspace, attachments):
        self.prompts.append(text)
        return 1

    @staticmethod
    def is_response(frame):
        return 'id' in frame and 'method' not in frame

    @staticmethod
    def result(frame):
        return frame.get('result') or {}

    async def read(self):
        return self.frames.pop(0)


def _chunk(text):
    return {'method': 'session/update', 'params': dict(
        sessionId='sid', update=dict(sessionUpdate='agent_message_chunk',
                                     content=dict(type='text', text=text)))}


def _end():
    return {'id': 1, 'result': dict(stopReason='end_turn', usage={})}


def _run_frames(frames, *, conn=None, stop_event=None, home_dir=None):
    acc = StreamTurnAccumulator('agy')
    control = TurnControl('turn', 'acp', lambda _: None)
    conn = conn or _FakeConn(frames)
    rc, error = asyncio.run(_run_prompt(
        conn, '/tmp', '任务', [], control, acc, lambda: None,
        stop_event=stop_event, home_dir=home_dir,
    ))
    control.close()
    return acc, rc, error


def test_end_turn_provider_stop_is_split_across_chunks():
    acc, rc, error = _run_frames([
        _chunk('进度说明\n⚠ agent executor '),
        _chunk('error: Output retries exhausted after 4 attempts'),
        _end(),
    ])
    assert rc != 0
    assert acc.content == '进度说明'
    assert acc.agy_provider_stop is True
    assert '上游模型流式输出中断' in error and 'Output retries exhausted' in error


def test_normal_end_turn_keeps_body_and_ignores_inline_marker():
    frames = [_chunk('进度说明'), _end()]
    acc, rc, error = _run_frames(frames)
    assert (rc, error) == (0, '')
    assert acc.content == '进度说明' and acc.agy_provider_stop is False

    inline = '正文引用 ⚠ agent executor error: 只是示例，不算中断'
    acc, rc, error = _run_frames([_chunk(inline), _end()])
    assert (rc, error) == (0, '')
    assert acc.content == inline and acc.agy_provider_stop is False


@pytest.fixture
def fast_verify_retry(monkeypatch):
    monkeypatch.setattr(agy_acp_server, '_VERIFY_RETRY_DELAYS', (0.01, 0.01))


@pytest.mark.parametrize(('warning_count', 'prefix', 'split'), [
    (1, '进度说明\n', True),
    (1, '', False),
    (2, '进度说明\n', True),
    (2, '', False),
])
def test_verification_stop_retries_in_same_session(fast_verify_retry, warning_count, prefix, split):
    frames = [_chunk(prefix)] if prefix else []
    for _ in range(warning_count):
        if split:
            frames.extend([_chunk('⚠ Verification'), _chunk(' Required: blocked\n')])
        else:
            frames.append(_chunk('⚠ Verification Required\n'))
        frames.append(_end())
    frames.extend([_chunk('续跑完成'), _end()])
    conn = _FakeConn(frames)

    acc, rc, error = _run_frames(frames, conn=conn)

    expected = (prefix.rstrip() + '\n\n' if prefix else '') + '续跑完成'
    assert (rc, error) == (0, '')
    assert acc.content == expected
    assert '⚠ Verification Required' not in acc.content
    assert getattr(acc, 'agy_verification_required', False) is False
    assert acc.agy_provider_stop is False
    assert conn.prompts == ['任务'] + [_VERIFY_CONTINUE_PROMPT] * warning_count


def test_verification_marker_in_middle_is_normal_body(fast_verify_retry):
    body = '正文引用\n⚠ Verification Required\n后续正文'
    conn = _FakeConn([_chunk(body), _end()])

    acc, rc, error = _run_frames([], conn=conn)

    assert (rc, error) == (0, '')
    assert acc.content == body
    assert getattr(acc, 'agy_verification_required', False) is False
    assert conn.prompts == ['任务']


@async_test
async def test_verification_retry_wait_is_cancelled(fast_verify_retry):
    acc = StreamTurnAccumulator('agy')
    control = TurnControl('turn', 'acp', lambda _: None)
    conn = _FakeConn([_chunk('⚠ Verification Required\n'), _end()])
    stop_event = asyncio.Event()
    asyncio.get_running_loop().call_soon(stop_event.set)

    rc, error = await _run_prompt(
        conn, '/tmp', '任务', [], control, acc, lambda: None, stop_event=stop_event,
    )
    control.close()

    assert (rc, error) == (130, '本轮已取消')
    assert conn.cancelled is True
    assert conn.prompts == ['任务']


def test_verification_retry_exhaustion_keeps_progress_and_extracts_url(fast_verify_retry, tmp_path):
    home_dir = tmp_path / 'home'
    db_path = home_dir / '.gemini' / 'antigravity-cli' / 'conversations' / 'sid.db'
    db_path.parent.mkdir(parents=True)
    url = 'https://accounts.google.com/v3/signin/continue?plt=TEST&continue=https%3A%2F%2Fexample.com'
    payload = ('{"url":"https://accounts.google.com/v3/signin/continue?plt=TEST'
               r'\u0026continue=https%3A%2F%2Fexample.com"}')
    with sqlite3.connect(db_path) as conn:
        conn.execute('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB, error_details TEXT)')
        conn.execute('INSERT INTO steps VALUES (1, ?, ?)', (payload.encode('utf-8'), ''))

    frames = []
    for _ in range(3):
        frames.extend([_chunk('⚠ Verification Required: blocked\n'), _end()])
    conn = _FakeConn(frames)

    acc, rc, error = _run_frames(frames, conn=conn, home_dir=str(home_dir))

    assert rc == 1
    assert acc.content == ''
    assert acc.agy_verification_required is True
    assert acc.agy_provider_stop is False
    assert url in error
    assert r'\u0026' not in error
    assert conn.prompts == ['任务', _VERIFY_CONTINUE_PROMPT, _VERIFY_CONTINUE_PROMPT]


def _setup(tmp_path):
    db = HubDatabase(tmp_path / 'provider_stop.db')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    ws = tmp_path / 'work'
    ws.mkdir()
    tid = db.create_thread(workspace_dir=str(ws), preferred_engine='agy')['id']
    return db, router, runner, ws, tid


@async_test
@pytest.mark.parametrize(('engine', 'body'), [
    ('agy', '进度说明\n⚠ NOT_FOUND (code 404): Requested entity was not found.'),
    ('codex', 'Error: HTTP 502 Bad Gateway'),
    ('claude', '{"error": {"code": 500, "message": "boom"}}'),
])
async def test_rc0_terminal_errors_never_mark_done(tmp_path, monkeypatch, engine, body):
    db, _, runner, ws, tid = _setup(tmp_path)
    db.set_thread_run_state(tid, last_status='done', last_done_at=123.5)
    queue = runner.subscribe(tid)

    async def execute(**kwargs):
        kwargs['acc'].content = body
        return kwargs['acc'], 0, ''

    mid, _ = await _run_turn(runner, db, tid, ws, monkeypatch, execute, resume='', engine=engine)
    message = next(m for m in db.list_messages(tid) if m['id'] == mid)
    assert message['status'] == 'error'
    assert db.get_thread(tid)['last_done_at'] == 123.5
    assert message['stage_metrics']['current_phase'] == 'error'
    event = next(e for e in _drain(queue) if e.get('type') == 'turn_done')
    assert event['error_text']
    if engine == 'agy':
        assert message['content'] == '进度说明'
    db.close()


def _drain(queue):
    items = []
    while not queue.empty():
        items.append(queue.get_nowait())
    return items


def test_interrupt_message_subagent_runs_is_targeted(tmp_path):
    db = HubDatabase(tmp_path / 'interrupt_subagent.db')
    tid = db.create_thread()['id']
    done_id = db.add_message(tid, 'assistant', '完成', status='done')['id']
    streaming_id = db.add_message(tid, 'assistant', '', status='streaming')['id']
    empty_error = db.create_subagent_run('empty-error', thread_id=tid, message_id=done_id)
    existing_error = db.create_subagent_run('existing-error', thread_id=tid, message_id=done_id)
    current = db.create_subagent_run('current', thread_id=tid, message_id=streaming_id)
    db.update_subagent_run(existing_error['id'], error_text='原有错误')

    changed = db.interrupt_message_subagent_runs(tid, done_id, error_text='消息已结束')

    assert changed == 2
    first = db.get_subagent_run(empty_error['id'])
    second = db.get_subagent_run(existing_error['id'])
    active = db.get_subagent_run(current['id'])
    assert first['status'] == 'interrupted' and first['finished_at'] > 0
    assert first['error_text'] == '消息已结束'
    assert second['status'] == 'interrupted' and second['error_text'] == '原有错误'
    assert active['status'] == 'running' and active['finished_at'] == 0
    assert db.interrupt_message_subagent_runs(tid, done_id) == 0
    db.close()


def test_recover_interrupted_runs_collects_old_done_message_orphan(tmp_path):
    db = HubDatabase(tmp_path / 'recover_subagent.db')
    tid = db.create_thread()['id']
    done_id = db.add_message(tid, 'assistant', '完成', status='done')['id']
    streaming_id = db.add_message(tid, 'assistant', '', status='streaming')['id']
    old_run = db.create_subagent_run('old-orphan', thread_id=tid, message_id=done_id)
    current_run = db.create_subagent_run('current-streaming', thread_id=tid, message_id=streaming_id)
    db.upsert_run_lease(tid)
    with db._connect() as conn:
        conn.execute('UPDATE subagent_runs SET updated_at=? WHERE id=?', (time.time() - 61.0, old_run['id']))

    db.recover_interrupted_runs()

    old = db.get_subagent_run(old_run['id'])
    current = db.get_subagent_run(current_run['id'])
    assert old['status'] == 'interrupted' and old['finished_at'] > 0
    assert current['status'] == 'running' and current['finished_at'] == 0
    db.close()


def _probe(monkeypatch):
    monkeypatch.setattr(cli_runners.gb, 'local_gateway', lambda *args, **kwargs: False)

    async def before_turn(_):
        return {'ok': True, 'ip': '127.0.0.1'}

    return before_turn


async def _run_turn(runner, db, tid, ws, monkeypatch, execute, *, resume='old', cancelled=False,
                    prior_messages=None, await_compact=True, engine='agy'):
    monkeypatch.setattr(runner.exit_router, 'before_turn', _probe(monkeypatch))
    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    mid = db.add_message(tid, 'assistant', '', engine=engine, status='streaming')['id']
    runner._controls[tid] = TurnControl(mid, engine, lambda _: None)
    if cancelled:
        runner._cancelled_threads.add(tid)
    plan = TurnContextPlan(resume_session_id=resume, final_prompt='继续', handoff_from='', synced_msg_count=0)
    await runner._run_turn_task(
        thread_id=tid, assistant_msg_id=mid, user_text='继续', prior_messages=prior_messages or [], plan=plan,
        engine=engine, model='gemini', effort='', effective_exit='auto', permission_mode='auto',
        workspace_dir=str(ws))
    task = runner._auto_compact_tasks.get(tid)
    if task is not None and await_compact:
        await task
    return mid, task


def _stopped_acc(acc, *, tools=False, session='old'):
    acc.session_id = session
    acc.agy_provider_stop = True
    if tools:
        acc.upsert_tool('edit', '修改文件', status='done')
    return acc, 1, STOP_MESSAGE


@async_test
async def test_retry_full_handoff_when_no_tools(tmp_path, monkeypatch):
    db, _, runner, ws, tid = _setup(tmp_path)
    calls = []

    async def execute(**kwargs):
        calls.append(kwargs)
        acc = kwargs['acc']
        if len(calls) == 1:
            return _stopped_acc(acc)
        acc.session_id = 'new-session'
        acc.content = '已完成'
        return acc, 0, ''

    mid, _ = await _run_turn(runner, db, tid, ws, monkeypatch, execute, prior_messages=[
        {'id': 1, 'role': 'user', 'content': '旧问题', 'status': 'done'},
        {'id': 2, 'role': 'assistant', 'content': '旧回答', 'engine': 'agy', 'status': 'done'},
    ])
    assert len(calls) == 2
    assert calls[1]['resume_session_id'] is None
    assert '旧回答' in calls[1]['prompt_to_send']
    message = next(m for m in db.list_messages(tid) if m['id'] == mid)
    assert message['status'] == 'done' and message['content'] == '已完成'
    assert db.get_thread(tid)['engine_sessions']['agy']['session_id'] == 'new-session'
    db.close()


@async_test
async def test_no_retry_after_tools_and_error_text_is_chinese(tmp_path, monkeypatch):
    db, _, runner, ws, tid = _setup(tmp_path)
    calls = []

    async def execute(**kwargs):
        calls.append(kwargs)
        return _stopped_acc(kwargs['acc'], tools=True)

    async def fake_compact(db_, runner_, tid_, options):
        return {'mode': 'native'}

    monkeypatch.setattr(cli_runners.slash_commands, 'compact', fake_compact)
    mid, _ = await _run_turn(runner, db, tid, ws, monkeypatch, execute)
    assert len(calls) == 1
    message = next(m for m in db.list_messages(tid) if m['id'] == mid)
    assert message['status'] == 'error'
    assert message['error_text'] == STOP_MESSAGE
    db.close()


@async_test
async def test_auto_compact_native_keeps_new_session(tmp_path, monkeypatch):
    db, _, runner, ws, tid = _setup(tmp_path)
    db.update_thread(tid, engine_sessions={
        'agy': {'session_id': 'old', 'synced_msg_id': 0},
        'codex': {'session_id': 'keep'},
    })
    calls = []

    async def execute(**kwargs):
        return _stopped_acc(kwargs['acc'], tools=True)

    async def fake_compact(db_, runner_, tid_, options):
        calls.append((tid_, options))
        db_.update_thread(tid_, engine_sessions={
            'agy': {'session_id': 'compacted', 'synced_msg_id': 0},
            'codex': {'session_id': 'keep'},
        })
        return {'mode': 'native'}

    monkeypatch.setattr(cli_runners.slash_commands, 'compact', fake_compact)
    await _run_turn(runner, db, tid, ws, monkeypatch, execute)
    assert calls == [(tid, {'engine': 'agy'})]
    sessions = db.get_thread(tid)['engine_sessions']
    assert sessions['agy']['session_id'] == 'compacted' and sessions['codex']['session_id'] == 'keep'
    db.close()


@async_test
@pytest.mark.parametrize('outcome', ['fallback', 'raise'])
async def test_auto_compact_non_native_unbinds_session(tmp_path, monkeypatch, outcome):
    db, _, runner, ws, tid = _setup(tmp_path)
    db.update_thread(tid, engine_sessions={
        'agy': {'session_id': 'old', 'synced_msg_id': 0},
        'codex': {'session_id': 'keep'},
    })

    async def execute(**kwargs):
        return _stopped_acc(kwargs['acc'], tools=True)

    async def fake_compact(db_, runner_, tid_, options):
        if outcome == 'raise':
            raise RuntimeError('原生压缩不可用')
        return {'mode': 'web_fallback'}

    monkeypatch.setattr(cli_runners.slash_commands, 'compact', fake_compact)
    _, _ = await _run_turn(runner, db, tid, ws, monkeypatch, execute)
    sessions = db.get_thread(tid)['engine_sessions']
    assert 'agy' not in sessions and sessions['codex']['session_id'] == 'keep'
    db.close()


@async_test
@pytest.mark.parametrize('flag,cancelled', [(False, False), (True, True)])
async def test_no_auto_compact_for_other_error_or_cancelled(tmp_path, monkeypatch, flag, cancelled):
    db, _, runner, ws, tid = _setup(tmp_path)
    calls = []

    async def execute(**kwargs):
        acc = kwargs['acc']
        acc.upsert_tool('edit', '修改文件', status='done')
        acc.agy_provider_stop = flag
        return acc, 1, '其他错误'

    mid, _ = await _run_turn(runner, db, tid, ws, monkeypatch, execute, cancelled=cancelled)
    assert tid not in runner._auto_compact_tasks
    message = next(m for m in db.list_messages(tid) if m['id'] == mid)
    assert message['status'] == ('cancelled' if cancelled else 'error')
    db.close()


@async_test
async def test_compact_scheduled_when_retry_also_truncated_without_tools(tmp_path, monkeypatch):
    """本轮无工具时仍会回退重试；重试再次截断也要压缩旧会话，避免下一轮继续救旧上下文。"""
    db, _, runner, ws, tid = _setup(tmp_path)
    calls, compacted = [], []

    async def execute(**kwargs):
        calls.append(kwargs)
        return _stopped_acc(kwargs['acc'])

    async def fake_compact(db_, runner_, tid_, options):
        compacted.append((tid_, options))
        return {'mode': 'native'}

    monkeypatch.setattr(cli_runners.slash_commands, 'compact', fake_compact)
    mid, _ = await _run_turn(runner, db, tid, ws, monkeypatch, execute)
    assert len(calls) == 2 and calls[1]['resume_session_id'] is None
    assert compacted == [(tid, {'engine': 'agy'})]
    message = next(m for m in db.list_messages(tid) if m['id'] == mid)
    assert message['status'] == 'error'
    db.close()


async def _queue_case(tmp_path, monkeypatch, *, paused):
    db, _, runner, ws, tid = _setup(tmp_path)
    if paused:
        runner._queue_paused[tid] = True
    observed = {}

    async def execute(**kwargs):
        return _stopped_acc(kwargs['acc'], tools=True)

    async def fake_compact(db_, runner_, tid_, options):
        # 打桩替换了整个 compact，这里补上真实实现会持有的压缩占位。
        runner_._compacting.add(tid_)
        await runner_.enqueue_turn(tid_, '压缩期间的新消息', engine='agy')
        observed['paused_after_enqueue'] = bool(runner_._queue_paused.get(tid_))
        observed['queued_after_enqueue'] = len(runner_._queued_turns.get(tid_) or [])
        return {'mode': 'native'}

    monkeypatch.setattr(cli_runners.slash_commands, 'compact', fake_compact)
    mid, task = await _run_turn(runner, db, tid, ws, monkeypatch, execute, await_compact=False)
    assert task is not None

    started = []

    async def fake_start(thread_id, text, **kwargs):
        started.append((thread_id, text))
        return {'thread': {'id': thread_id}, 'user_message': {'id': 1}, 'assistant_message': {'id': 2}}

    monkeypatch.setattr(runner, 'start_turn', fake_start)
    await task
    await asyncio.sleep(0)
    db.close()
    return runner, tid, observed, started


@async_test
async def test_queue_during_compact_starts_after_finish(tmp_path, monkeypatch):
    runner, tid, observed, started = await _queue_case(tmp_path, monkeypatch, paused=False)
    assert observed == {'paused_after_enqueue': False, 'queued_after_enqueue': 1}
    assert started == [(tid, '压缩期间的新消息')]
    assert not runner._queued_turns.get(tid)


@async_test
async def test_paused_queue_stays_paused_after_compact(tmp_path, monkeypatch):
    runner, tid, observed, started = await _queue_case(tmp_path, monkeypatch, paused=True)
    # enqueue_turn 不会重置暂停标记，压缩结束后继续保留“报错当时已暂停”的语义。
    assert observed == {'paused_after_enqueue': True, 'queued_after_enqueue': 1}
    assert started == []
    assert runner._queued_turns.get(tid) and runner._queue_paused.get(tid)
