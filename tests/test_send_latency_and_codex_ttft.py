"""P4 发送链路提速与 P5 首字统计口径回归测试。"""
import asyncio
import json
import subprocess
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from modules import cli_runners
from modules import codex_server
from modules import engine_accounts as ea
from modules import subagent_snapshot
from modules import workspace_checkpoint
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.context_bridge import TurnContextPlan
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.turn_control import TurnControl


pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return 'asyncio'


async def _run_codex_events(monkeypatch, tmp_path, timed_events):
    """用可控时间线驱动真实 codex_server 事件分发并返回累加器。"""
    acc = StreamTurnAccumulator('codex')
    states = []
    pending = list(timed_events)

    async def read():
        if not pending:
            return dict(method='turn/completed', params=dict(
                threadId='t', turn=dict(id='u', status='completed')))
        delay, event = pending.pop(0)
        if delay:
            await asyncio.sleep(delay)
        if event is None:
            return dict(method='turn/completed', params=dict(
                threadId='t', turn=dict(id='u', status='completed')))
        return event

    conn = SimpleNamespace(
        proc=None, aclose=AsyncMock(), read=AsyncMock(side_effect=read),
        handshake=AsyncMock(side_effect=[{'thread': {'id': 't'}}, {'turn': {'id': 'u'}}]),
    )
    monkeypatch.setattr(codex_server, '_open_fresh', AsyncMock(return_value=conn))
    control = TurnControl(1, 'app-server', lambda _: None)
    await codex_server.run_codex_server(
        binary='fixture', env={}, preexec=None, workspace=str(tmp_path),
        prompt='测试首字口径', model='gpt-5.4', effort='low', permission='plan',
        resume=None, attachments=[], control=control, acc=acc,
        progress=lambda: states.append((acc.content, acc.thinking, acc._first_visible_ms, acc._first_body_ms)),
        register=lambda _: None,
    )
    return acc, states


def _frame(method, **params):
    return dict(method=method, params=dict(threadId='t', turnId='u', **params))


def _item(method, key, kind='agentMessage', **fields):
    return _frame('item/' + method, item=dict(id=key, type=kind, **fields))


def _delta(key, text):
    return _frame('item/agentMessage/delta', itemId=key, delta=text)


@pytest.mark.parametrize('first_kind', ['thinking', 'tool'])
def test_non_codex_engine_first_visible_before_final_body(first_kind):
    acc = StreamTurnAccumulator('pi')
    if first_kind == 'thinking':
        time.sleep(0.05)
        acc.append_thinking('先思考')
    else:
        time.sleep(0.05)
        acc.upsert_tool('tool-1', '读取文件', status='running')
    time.sleep(0.12)
    acc.content = '最终正文'
    metrics = acc.build_telemetry(
        model='test-model', user_prompt='hi', final_prompt='hi', duration_ms=200, finished=True)
    assert 0 <= metrics['ttft_ms'] < metrics['first_body_ms']
    assert metrics['first_body_ms'] >= 120


@pytest.mark.parametrize('first_kind', ['commentary', 'reasoning', 'tool'])
async def test_codex_first_visible_is_commentary_or_tool_not_final_answer(
        monkeypatch, tmp_path, first_kind):
    timed = []
    if first_kind == 'commentary':
        timed.extend([
            (0.2, _item('started', 'c', phase='commentary', text='')),
            (0.0, _delta('c', '先检查')),
        ])
    elif first_kind == 'reasoning':
        timed.extend([
            (0.2, _item('started', 'r', 'reasoning', summary=[])),
            (0.0, _frame('item/reasoning/summaryTextDelta', itemId='r', delta='推理')),
        ])
    else:
        timed.append((0.2, _item('started', 'cmd', 'commandExecution', command='pwd')))
    # 中间工具事件与较晚的最终正文，确保 ttft 不被拖到最终正文时间。
    timed.extend([
        (0.05, _item('started', 'cmd2', 'commandExecution', command='ls')),
        (0.05, _item('completed', 'cmd2', 'commandExecution', command='ls')),
        (0.8, _item('started', 'f', phase='final_answer', text='')),
        (0.0, _delta('f', '最终结论')),
    ])
    acc, states = await _run_codex_events(monkeypatch, tmp_path, timed)
    metrics = acc.build_telemetry(
        model='gpt-5.4', user_prompt='hi', final_prompt='hi', duration_ms=1200, finished=True)
    assert acc.content == '最终结论'
    assert 100 <= metrics['ttft_ms'] <= 750
    assert metrics['first_body_ms'] >= metrics['ttft_ms'] + 400
    assert metrics['first_body_ms'] >= 900
    # 最终正文到达前已有可见输出，但 first_body_ms 仍保持为空。
    assert any(content == '' and body is None for content, _, _, body in states)


@pytest.fixture
async def runtime(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'latency.db')
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    thread = db.create_thread(
        workspace_dir=str(workspace), preferred_engine='codex', title='链路提速回归')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)

    async def before_turn(_exit_id):
        return {'ok': True, 'ip': '127.0.0.1'}

    monkeypatch.setattr(router, 'before_turn', before_turn)
    monkeypatch.setattr(cli_runners.gb, 'local_gateway', lambda *args, **kwargs: False)
    monkeypatch.setattr(cli_runners, 'schedule_auto_title', lambda *args, **kwargs: None)
    monkeypatch.setattr(db, 'reap_dead_subagent_runs', lambda *args, **kwargs: 0, raising=False)
    try:
        yield SimpleNamespace(db=db, runner=runner, tid=thread['id'], workspace=workspace)
    finally:
        tasks = list(runner._active_tasks.values())
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        for control in list(runner._controls.values()):
            control.close()
        runner._controls.clear()
        runner._turn_accs.clear()
        db.close()


def test_non_git_workspace_capture_never_forks_git(tmp_path, monkeypatch):
    """非 Git 工作区 capture 应在并行前快速失败，不启动任何 git 子进程。"""
    work = tmp_path / 'plain'
    work.mkdir()
    calls = []

    def forbidden_run(*args, **kwargs):
        calls.append((args, kwargs))
        raise AssertionError('非 Git 工作区不应调用 subprocess.run')

    monkeypatch.setattr(workspace_checkpoint.subprocess, 'run', forbidden_run)
    with pytest.raises(ValueError, match='非 Git 工作区'):
        workspace_checkpoint.capture(work)
    assert calls == []


def _git_repo(work):
    subprocess.check_call(['git', 'init', '-q'], cwd=work)
    subprocess.check_call(['git', '-c', 'user.name=t', '-c', 'user.email=t@localhost',
                           'add', '.'], cwd=work)
    subprocess.check_call(['git', '-c', 'user.name=t', '-c', 'user.email=t@localhost',
                           'commit', '-qm', 'init'], cwd=work)


async def test_slow_workspace_snapshot_and_baseline_do_not_block_spawn(runtime, monkeypatch):
    db, runner, tid, workspace = runtime.db, runtime.runner, runtime.tid, runtime.workspace
    (workspace / 'tracked.txt').write_text('before')
    _git_repo(workspace)

    original_capture = db.capture_workspace
    original_baseline = subagent_snapshot.capture_run_baseline
    capture_done = {'value': False}

    def slow_capture(message_id, work):
        time.sleep(0.8)
        result = original_capture(message_id, work)
        capture_done['value'] = True
        return result

    def slow_baseline(workspace_dir, run_id, **kwargs):
        time.sleep(1.0)
        return original_baseline(workspace_dir, run_id, **kwargs)

    monkeypatch.setattr(db, 'capture_workspace', slow_capture)
    monkeypatch.setattr(subagent_snapshot, 'capture_run_baseline', slow_baseline)

    spawn = {}

    async def fake_execute(**kwargs):
        acc = kwargs['acc']
        spawn['at'] = time.perf_counter()
        cli_runners._record_startup_timing(
            acc, 'send_to_spawn_ms', (spawn['at'] - acc._send_started_mono) * 1000)
        acc.content = '完成'
        return acc, 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', fake_execute)

    send_started = time.perf_counter()
    result = await runner.start_turn(tid, '发送延迟测试', 'codex', model='gpt-test', effort='high')
    assistant_id = result['assistant_message']['id']
    task = runner._active_tasks.get(tid)
    if task is not None:
        await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), timeout=5)
    assert 'at' in spawn
    spawn_delay = spawn['at'] - send_started
    # 快照 0.8s + 基线 1.0s 若串行会阻塞约 1.8s；并发后 spawn 不应等待它们。
    assert spawn_delay < 0.6, f'CLI spawn 被慢快照/基线阻塞: {spawn_delay:.3f}s'

    # 检查点仍完整落库供回滚使用（后台完成即可）。
    deadline = time.monotonic() + 3
    checkpoint_row = None
    while time.monotonic() < deadline:
        with db._connect() as conn:
            checkpoint_row = conn.execute(
                'SELECT message_id, repo, tracked, patch FROM message_checkpoints WHERE message_id=?',
                (result['user_message']['id'],)).fetchone()
        if checkpoint_row is not None:
            break
        await asyncio.sleep(0.05)
    assert capture_done['value'] is True
    assert checkpoint_row is not None

    message = next(item for item in db.list_messages(tid) if item['id'] == assistant_id)
    metrics = message.get('stage_metrics') or {}
    timings = metrics.get('startup_timings') or {}
    for key in ('prepare_turn_ms', 'capture_workspace_ms', 'capture_baseline_ms',
                'exit_router_ms', 'send_to_spawn_ms'):
        assert key in timings, f'缺少启动分段耗时 {key}: {timings}'
    assert metrics.get('send_to_spawn_ms') == timings['send_to_spawn_ms']
    assert timings['capture_workspace_ms'] >= 700
    assert timings['capture_baseline_ms'] >= 900


def _has_forbidden_key(value):
    forbidden = {'access_token', 'accesstoken', 'token', 'uid', 'api_key', 'apikey',
                 'cookie', 'endpoint'}
    if isinstance(value, dict):
        for key, item in value.items():
            if str(key).strip().lower().replace('-', '_') in forbidden:
                return True
            if _has_forbidden_key(item):
                return True
    elif isinstance(value, list):
        return any(_has_forbidden_key(item) for item in value)
    return False


async def test_heartbeat_subagent_runs_are_slimmed_and_scrubbed(runtime, monkeypatch):
    db, runner, tid, workspace = runtime.db, runtime.runner, runtime.tid, runtime.workspace
    raw_run = {
        'id': 'run-1', 'thread_id': tid, 'message_id': 1, 'status': 'done',
        'task': 'T' * 5000, 'task_preview': '短任务摘要',
        'stage_metrics': {
            'cost_usd': 1.25, 'total_tokens': 321, 'cost_known': True,
            'api_steps': [{'input_tokens': 1, 'payload': 'X' * 10000}],
            'phases': [{'name': 'tools', 'detail': 'Y' * 5000}],
            'access_token': 'secret-token', 'token': 'secret',
        },
        'access_token': 'secret-token', 'token': 'secret', 'uid': 'u-1',
        'api_key': 'k-1', 'cookie': 'c-1', 'endpoint': 'https://secret',
        'lock_wait': {'waiting': False, 'token': 'secret', 'access_token': 'secret'},
        'activity_text': '正在处理',
    }
    monkeypatch.setattr(db, 'list_subagent_runs_for_message',
                        lambda thread_id, message_id: [dict(raw_run)])
    monkeypatch.setattr(subagent_snapshot, 'capture_run_baseline',
                        lambda *args, **kwargs: {})

    broadcast_payloads = []
    got_runs = asyncio.Event()
    original_broadcast = runner._broadcast

    def broadcast(thread_id, payload):
        original_broadcast(thread_id, payload)
        if payload.get('type') == 'turn_update' and 'subagent_runs' in payload:
            broadcast_payloads.append(payload['subagent_runs'])
            got_runs.set()

    monkeypatch.setattr(runner, '_broadcast', broadcast)

    async def execute(**kwargs):
        await asyncio.wait_for(got_runs.wait(), timeout=3)
        kwargs['acc'].content = '主回合完成'
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    mid = db.add_message(tid, 'assistant', '', engine='codex', status='streaming')['id']
    runner._controls[tid] = TurnControl(mid, 'codex', lambda _: None)
    queue = runner.subscribe(tid)
    plan = TurnContextPlan(resume_session_id='', final_prompt='继续', handoff_from='', synced_msg_count=0)
    await runner._run_turn_task(
        thread_id=tid, assistant_msg_id=mid, user_text='继续', prior_messages=[], plan=plan,
        engine='codex', model='gpt-test', effort='', effective_exit='auto',
        permission_mode='plan', workspace_dir=str(workspace), suppress_push=True)

    assert broadcast_payloads, '心跳未广播子代理列表'
    runs = broadcast_payloads[0]
    assert isinstance(runs, list) and len(runs) == 1
    run = runs[0]
    assert not _has_forbidden_key(run)
    assert len(run['task']) <= 240
    assert 'api_steps' not in run['stage_metrics']
    assert 'phases' not in run['stage_metrics']
    assert run['stage_metrics']['cost_usd'] == 1.25
    # 队列里的广播载荷同样不得带敏感字段。
    while not queue.empty():
        event = queue.get_nowait()
        if event.get('type') == 'turn_update' and 'subagent_runs' in event:
            assert not _has_forbidden_key(event['subagent_runs'])
    assert 'secret' not in json.dumps(runs)
