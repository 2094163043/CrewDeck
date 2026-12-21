import asyncio
import fcntl
import json
import os
import signal
import sqlite3
import subprocess
import sys
import time
from contextlib import closing, contextmanager
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from modules import custom_providers as providers, http_routes, subagent_harness as harness, subagent_snapshot as snapshot
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


def test_conflicts_keep_immediate_lock_and_reap_dead_owner(tmp_path):
    ws = str(tmp_path / 'work')
    os.mkdir(ws)
    locks = tmp_path / 'locks'
    inspect = snapshot.inspect_workspace_lock_conflicts
    acquire = snapshot.acquire_workspace_write_lock
    with acquire(ws, 'sa_first', locks, allowed_paths=['src']), acquire(ws, 'sa_second', locks, allowed_paths=['docs/a']):
        first, second = inspect(ws, locks)
        assert [first['run_id'], second['run_id']] == ['sa_first', 'sa_second']
        assert first['ts'] <= second['ts'] and first['pid'] == os.getpid()
        assert first['overlap_paths'] == second['overlap_paths'] == ['全工作区']
        assert inspect(ws, locks, target_paths=['src/a', 'docs/b']) == [dict(first, overlap_paths=['src/a'])]
        assert inspect(ws, locks, target_paths=['other']) == []
        with pytest.raises(ValueError, match='^当前工作区已有写模式子代理正在执行，请等待完成或改用只读模式$'):
            with acquire(ws, 'sa_blocked', locks, allowed_paths=['src/a']):
                pytest.fail('冲突范围不应立即获锁')
        with acquire(ws, 'sa_disjoint', locks, allowed_paths=['other']):
            assert len(inspect(ws, locks)) == 3

    # 模拟进程异常退出，绕过上下文清理，只留下磁盘上的锁文件。
    program = """
import os, sys
from modules.subagent_snapshot import acquire_workspace_write_lock
with acquire_workspace_write_lock(sys.argv[1], 'sa_dead', sys.argv[2]):
    os._exit(0)
"""
    subprocess.run([sys.executable, '-c', program, ws, str(locks)], check=True, timeout=8)
    directory, = locks.glob('*.locks')
    abandoned, = [path for path in directory.glob('*.lock') if path.name != '.coord.lock']
    assert inspect(ws, locks) == [] and not abandoned.exists()
    assert (directory / '.coord.lock').exists()
    broken = directory / 'broken.lock'
    with broken.open('wb') as fd:
        fcntl.flock(fd, fcntl.LOCK_EX)
        fd.write(b'\xff{')
        fd.flush()
        assert inspect(ws, locks, target_paths=['unrelated']) == [dict(run_id='', pid=None, ts=0,
                                                                      allowed_paths=[], overlap_paths=['全工作区'])]
        with pytest.raises(ValueError, match='已有写模式子代理'):
            with acquire(ws, 'sa_blocked', locks, allowed_paths=['unrelated']):
                pytest.fail('损坏元数据必须按整工作区锁处理')
    assert inspect(ws, locks) == [] and not broken.exists()


@pytest.fixture
def work_db(tmp_path, monkeypatch):
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_PARENT_', 'TAILAI_SUBAGENT_', 'TAILAI_DEFAULT_SUBAGENT', 'TAILAI_DELEGATE_')):
            monkeypatch.delenv(key)
    monkeypatch.delenv('TAILAI_THREAD_ID', raising=False)
    monkeypatch.delenv('TAILAI_MESSAGE_ID', raising=False)
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
    work = tmp_path / 'work'
    work.mkdir()
    with closing(HubDatabase(tmp_path / 'data' / 'hub.db')) as db:
        monkeypatch.setattr(harness, 'DB_PATH', db.db_path)
        monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'oracle_sg')
        yield str(work), db


@pytest.mark.parametrize('outcome', ['acquire', 'timeout', 'cancel'])
def test_harness_queue_persists_progress_and_restarts_exec_budget(work_db, monkeypatch, outcome):
    ws, db = work_db
    budget = '2' if outcome == 'acquire' else '.95'
    monkeypatch.setenv('TAILAI_SUBAGENT_LOCK_WAIT_SEC', budget)
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'oracle_sg')
    events, calls = [], []
    lock_root = snapshot.default_storage_root('subagent_locks', db, ws)
    owner_thread = db.create_thread(title='持锁对话')['id']
    owner_message = db.add_message(owner_thread, 'assistant')['id']
    for sibling_id in ('sa_01', 'sa_02', 'sa_holder'):
        db.create_subagent_run(sibling_id, thread_id=owner_thread, message_id=owner_message,
                               workspace_dir=ws, task='持锁任务')
    if outcome == 'timeout':
        db.update_subagent_run('sa_holder', status='done')
    reason = '主力槽｜排队等锁：等待 「持锁对话」子代理3 释放'
    cancelled = False

    def progress(event):
        if 'status' in event:
            events.append((event['status'], time.monotonic(), db.get_subagent_run('sa_waiter')))
            if event['status'] == 'queued':
                assert event['routing_reason'] == reason
                assert event['type'] == 'subagent_queue_waiting'
                assert event['lock_wait']['summary'] == '「持锁对话」子代理3'
                assert event['lock_wait']['holders'][0]['run_id'] == 'sa_holder'
                assert event['lock_wait']['holders'][0]['overlap_paths'] == ['src/a']
                assert events[-1][2]['routing_reason'] == reason

    spawn = asyncio.create_subprocess_exec
    timeout = asyncio.timeout
    execution_timeouts = []

    def capture_timeout(seconds):
        if seconds > 10:
            execution_timeouts.append(seconds)
        return timeout(seconds)

    async def native(*cmd, **options):
        calls.append(time.monotonic())
        running = db.get_subagent_run('sa_waiter')
        assert running['status'] == 'running' and '排队等锁：' not in running['routing_reason']
        assert snapshot.inspect_workspace_lock_conflicts(ws, lock_root, target_paths=['src/a'])[0]['run_id'] == 'sa_waiter'
        reply = dict(type='item.completed', item=dict(type='agent_message', text='已获取锁并完成'))
        code = 'import sys; sys.stdin.read(); print(sys.argv[1])'
        return await spawn(sys.executable, '-c', code, json.dumps(reply), **options)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', native)
    monkeypatch.setattr(asyncio, 'timeout', capture_timeout)

    async def run():
        nonlocal cancelled
        with snapshot.acquire_workspace_write_lock(ws, 'sa_holder', lock_root, allowed_paths=['src']):
            task = asyncio.create_task(harness.run_harness_subagent(
                'codex', '核验范围', ws, db=db, timeout_sec=1, run_id='sa_waiter', subagent_depth=0,
                allowed_paths=['src/a'], routing_reason='主力槽', on_progress=progress,
                is_cancelled=lambda: cancelled, isolation_mode='off'))
            try:
                async with asyncio.timeout(4):
                    while not events and not task.done():
                        await asyncio.sleep(.01)
                    assert events and not task.done(), task.result() if task.done() else events
                    assert db.get_subagent_run('sa_waiter')['routing_reason'] == reason
                    assert not calls
                    if outcome == 'cancel':
                        cancelled = True
                    if outcome != 'acquire':
                        return await task
            except BaseException:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                raise
        return await asyncio.wait_for(task, 4)

    result = asyncio.run(run())
    record = db.get_subagent_run('sa_waiter')
    if outcome == 'acquire':
        assert result['ok'] and record['status'] == 'done' and result['content'] == '已获取锁并完成'
        assert result['routing_reason'].startswith('主力槽｜等锁 ') and result['routing_reason'].endswith('s 后执行')
        (_, queued_at, _), (status, acquired_at, _) = events
        assert status == 'running' and acquired_at - queued_at >= .45
        assert calls[0] >= acquired_at
        # 15 秒的执行预算从获锁时开始，等待锁不占用执行时间。
        assert execution_timeouts == pytest.approx([15], abs=.35)
    elif outcome == 'timeout':
        assert not result['ok'] and not calls and record['status'] == 'error'
        for text in ('等待工作区写锁超时', '持锁任务：「持锁对话」子代理3', '--allowed-paths'):
            assert text in result['error']
        assert 'sa_holder' not in result['error'] and '重叠路径：' not in result['error']
    else:
        assert not result['ok'] and not calls and record['status'] == 'cancelled' and result['error'] == '子任务已取消'
    assert not snapshot.inspect_workspace_lock_conflicts(ws, lock_root)


@pytest.fixture
def harness_cli(work_db, tmp_path):
    ws, _ = work_db
    # 保留真实模块入口、进程组、写锁和数据库，用本地进程替代模型客户端。
    (tmp_path / 'sitecustomize.py').write_text('''
import os
import sys
from pathlib import Path
from modules import cli_runners as cli, config, engine_accounts as ea

config.resolve_effective_exit_id = lambda *args: 'oracle_sg'
cli.get_runner_user_env = lambda: (os.environ.copy(), None)
cli.local_rules_text = lambda *args: ''
ea.environment = lambda *args: None

def command(engine, prompt, *args, **kwargs):
    from modules import subagent_harness as imported
    assert imported is sys.modules['__main__']
    worker_path = Path(os.environ['HUB_APP_ROOT']) / 'worker_fixture.py'
    return [sys.executable, '-S', str(worker_path), prompt.splitlines()[0]], None

cli.build_cli_command = command
''', encoding='utf-8')
    (tmp_path / 'worker_fixture.py').write_text('''
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

task = sys.argv[1]
root = Path(os.environ['HUB_APP_ROOT'])
if task == '取消原生客户端':
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    (root / 'worker').write_text(str(os.getpid()))
    time.sleep(60)
if task == '持锁孙任务':
    while not (root / 'release').exists():
        time.sleep(.02)
if task == '原生父任务':
    child = subprocess.run([sys.executable, '-m', 'modules.subagent_harness', '--json',
                            '-H', 'codex', '原生孙任务'], capture_output=True, text=True, timeout=5)
    assert child.returncode == 0 and not child.stderr, (child.stdout, child.stderr)
    content = json.loads(child.stdout)['run_id']
else:
    content = '执行完成'
print(json.dumps(dict(type='item.completed', item=dict(type='agent_message', text=content))))
''', encoding='utf-8')

    @contextmanager
    def start(task, *, engine='codex', allowed_paths=None, **extra_env):
        project = Path(__file__).resolve().parents[1]
        env = dict(os.environ, HUB_APP_ROOT=str(tmp_path), PYTHONPATH=os.pathsep.join(map(str, (tmp_path, project))),
                   PYTHONDONTWRITEBYTECODE='1', TAILAI_SUBAGENT_LOCK_WAIT_SEC='0')
        env.update(extra_env)
        cmd = [sys.executable, '-m', 'modules.subagent_harness', '--json', '-H', engine, '-C', ws,
               '--isolation-mode', 'off']
        if allowed_paths is not None:
            cmd += ['--allowed-paths', allowed_paths]
        with subprocess.Popen([*cmd, task], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True) as proc:
            try:
                yield proc
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.communicate(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.communicate()

    return start


def _cli_result(proc, returncode=0):
    out, err = proc.communicate(timeout=8)
    assert proc.returncode == returncode, (out, err)
    assert not err
    return json.loads(out)


def _wait_for_cli(proc, predicate):
    end = time.monotonic() + 8
    while time.monotonic() < end:
        if proc.poll() is not None:
            pytest.fail(f'子进程提前退出：{proc.communicate()}')
        if result := predicate():
            return result
        time.sleep(.02)
    pytest.fail('未在时限内观察到预期的子进程状态')


def test_harness_cli_native_descendant_inherits_parent_paths(work_db, harness_cli):
    ws, db = work_db
    with harness_cli('原生父任务', allowed_paths='src') as proc:
        result = _cli_result(proc)
    parent = db.get_subagent_run(result['run_id'])
    child = db.get_subagent_run(result['content'])
    assert parent['depth'] == 1 and child['depth'] == 2
    assert child['parent_run_id'] == parent['id'] and child['status'] == 'done'
    assert child['allowed_paths'] == ['src'] and '排队等锁' not in child['routing_reason']
    assert not snapshot.is_workspace_write_locked(ws, snapshot.default_storage_root('subagent_locks', db, ws))


def test_harness_cli_ancestor_lock_keeps_siblings_exclusive(work_db, harness_cli, tmp_path):
    ws, db = work_db
    thread_id = db.create_thread(title='原生孙任务对话')['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    db.create_subagent_run('sa_parent', thread_id=thread_id, message_id=message_id, depth=1,
                           workspace_dir=ws, task='原生父任务')
    lock_root = snapshot.default_storage_root('subagent_locks', db, ws)
    env = dict(TAILAI_PARENT_SUBAGENT_ID='sa_parent', TAILAI_SUBAGENT_DEPTH='1',
               TAILAI_THREAD_ID=thread_id, TAILAI_MESSAGE_ID=str(message_id))
    inspect = snapshot.inspect_workspace_lock_conflicts

    def queued_sibling():
        with closing(sqlite3.connect(db.db_path)) as conn:
            row = conn.execute('SELECT status, routing_reason FROM subagent_runs WHERE task=?', ('重叠孙任务',)).fetchone()
        return row if row and '排队等锁' in row[1] else None

    with snapshot.acquire_workspace_write_lock(ws, 'sa_parent', lock_root, allowed_paths=['src']):
        assert not snapshot.is_workspace_write_locked(ws, lock_root, ignore_run_ids=frozenset({'sa_parent'}))
        with harness_cli('持锁孙任务', **env) as first:
            def child_lock():
                return next((lock for lock in inspect(ws, lock_root, ignore_run_ids={'sa_parent'})
                             if lock['pid'] == first.pid), None)

            held = _wait_for_cli(first, child_lock)
            assert snapshot._is_ancestor_pid(os.getpid(), first.pid)
            assert held['allowed_paths'] == ['src']
            assert snapshot.is_workspace_write_locked(ws, lock_root, target_paths=['src/a'], ignore_run_ids={'sa_parent'})
            # 白名单不重叠也必须检查父锁，不允许把越界当成可并发执行。
            with harness_cli('越界孙任务', allowed_paths='outside', **env) as outside:
                assert _cli_result(outside, 1) == {'ok': False, 'error': '子任务白名单超出父任务的允许修改路径'}
            with harness_cli('重叠孙任务', allowed_paths='src/a', TAILAI_SUBAGENT_LOCK_WAIT_SEC='6', **env) as second:
                status, reason = _wait_for_cli(second, queued_sibling)
                assert status == 'running' and '「原生孙任务对话」子代理1' in reason
                assert held['run_id'] not in reason and 'src/a' not in reason
                assert [lock['run_id'] for lock in inspect(ws, lock_root)] == ['sa_parent', held['run_id']]
                (tmp_path / 'release').touch()
                assert _cli_result(first)['run_id'] == held['run_id']
                result = _cli_result(second)
                assert result['ok'] and db.get_subagent_run(result['run_id'])['allowed_paths'] == ['src/a']
        assert [lock['run_id'] for lock in inspect(ws, lock_root)] == ['sa_parent']
    assert not inspect(ws, lock_root)


def test_harness_cli_rejects_matching_parent_lock_from_non_ancestor(work_db, harness_cli):
    ws, db = work_db
    locks = snapshot.default_storage_root('subagent_locks', db, ws)
    program = """
import sys
from modules.subagent_snapshot import acquire_workspace_write_lock
with acquire_workspace_write_lock(sys.argv[1], 'sa_unrelated', sys.argv[2], allowed_paths=['src']):
    sys.stdin.read()
"""
    with subprocess.Popen([sys.executable, '-c', program, ws, str(locks)], stdin=subprocess.PIPE, text=True) as holder:
        try:
            _wait_for_cli(holder, lambda: snapshot.is_workspace_write_locked(ws, locks))
            assert not snapshot._is_ancestor_pid(holder.pid)
            with harness_cli('拒绝借用', allowed_paths='src/a', TAILAI_PARENT_SUBAGENT_ID='sa_unrelated',
                             TAILAI_SUBAGENT_DEPTH='1', TAILAI_SUBAGENT_LOCK_WAIT_SEC='60') as proc:
                result = _cli_result(proc, 1)
                assert not result['ok'] and result['error'] == '父任务写锁不属于存活的祖先进程，已拒绝等待'
        finally:
            holder.communicate(timeout=8)
        assert holder.returncode == 0


@pytest.mark.parametrize('signum', [signal.SIGTERM, signal.SIGINT])
def test_harness_cli_signal_persists_cancel_and_releases_lock(work_db, harness_cli, tmp_path, signum):
    ws, db = work_db
    locks = snapshot.default_storage_root('subagent_locks', db, ws)
    ready = tmp_path / 'worker'
    with harness_cli('取消原生客户端', engine='codex', allowed_paths='src') as proc:
        pid = _wait_for_cli(proc, lambda: ready.exists() and ready.read_text())
        held, = snapshot.inspect_workspace_lock_conflicts(ws, locks)
        run_id = held['run_id']
        assert db.get_subagent_run(run_id)['status'] == 'running'
        proc.send_signal(signum)
        out, err = proc.communicate(timeout=8)
        assert proc.returncode == 128 + signum, (out, err)
    record = db.get_subagent_run(run_id)
    assert record['status'] == 'cancelled' and record['error_text'] == '子任务已取消' and record['finished_at'] > 0
    assert not [lock for lock in locks.glob('*/*.lock') if lock.name != '.coord.lock']
    assert not snapshot.is_workspace_write_locked(ws, locks)
    with pytest.raises(ProcessLookupError):
        os.kill(int(pid), 0)


@pytest.mark.parametrize('protocol', ['responses', 'openai'])
def test_soft_deadline_keeps_every_tool_result_paired(tmp_path, monkeypatch, protocol):
    clock = SimpleNamespace(monotonic=lambda: 1, perf_counter=time.perf_counter, time=time.time)
    monkeypatch.setattr(providers, 'time', clock)
    (tmp_path / 'data.txt').write_text('第一行\n', encoding='utf-8')
    calls = []
    acc = StreamTurnAccumulator('custom_fixture')
    args = {'path': 'data.txt', 'start_line': 1, 'end_line': 1}
    def progress():
        for event in acc.tool_events:
            if event['status'] == 'running':
                assert not calls
                calls.append('read_file')
        if any(event['status'] == 'done' for event in acc.tool_events):
            clock.monotonic = lambda: 3

    responses = protocol == 'responses'
    requests = []
    ids = ['call_read', 'call_skipped', 'call_also_skipped']
    fn = dict(name='read_file', arguments=json.dumps(args))
    response_calls = [dict(type='function_call', call_id=id_, **fn) for id_ in ids]
    chat_calls = [dict(type='function', id=id_, function=fn) for id_ in ids]

    def sse(*events):
        return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                              text=''.join('data: ' + json.dumps(event) + '\n\n' for event in events))

    def upstream(req):
        body = json.loads(req.content)
        requests.append(body)
        assert len(requests) <= 2
        if len(requests) == 1:
            assert body['tools']
            if responses:
                return sse(*(dict(type='response.output_item.done', output_index=i, item=call)
                             for i, call in enumerate(response_calls)), dict(type='response.completed', response={}))
            return httpx.Response(200, json=dict(choices=[dict(message=dict(tool_calls=chat_calls))]))
        assert 'tools' not in body and calls == ['read_file']
        messages = body['input' if responses else 'messages']
        if responses:
            assert [m['call_id'] for m in messages if m.get('type') == 'function_call'] == ids
            outputs = [(m['call_id'], m['output']) for m in messages if m.get('type') == 'function_call_output']
            notice = messages[-1]['content']
            if isinstance(notice, list):
                notice = notice[0]['text']
        else:
            assert [call['id'] for m in messages for call in m.get('tool_calls', [])] == ids
            outputs = [(m['tool_call_id'], m['content']) for m in messages if m.get('role') == 'tool']
            notice = messages[-1]['content']
        assert [key for key, _ in outputs] == ids
        assert '第一行' in outputs[0][1] and all('跳过额外工具调用' in out for _, out in outputs[1:])
        assert '已临近单轮时间上限，工具调用已关闭' in notice
        text = '根据首份证据直接输出结论'
        if responses:
            return sse(dict(type='response.output_text.delta', delta=text), dict(type='response.completed', response={}))
        return httpx.Response(200, json=dict(choices=[dict(message=dict(content=text))]))

    client = httpx.AsyncClient
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kw: client(transport=httpx.MockTransport(upstream)))
    p = dict(protocol=protocol, base_url='https://example.invalid', api_key='test-only', default_model='fixture')
    rc, err = asyncio.run(providers.run_openai_chat_agent_turn(
        p, '', '', '仅核对文件', str(tmp_path), 'plan', None, acc, progress, lambda: False,
        soft_deadline_mono=2, default_subagent='codex'))
    assert (rc, err, acc.content) == (0, '', '根据首份证据直接输出结论')
    assert len(requests) == 2 and [event['status'] for event in acc.tool_events] == ['done'] * 3


@pytest.mark.parametrize('foreign', [True, False])
def test_thread_socket_redirect_or_heartbeat_closes_readers(work_db, monkeypatch, foreign):
    _, db = work_db
    tid = db.create_thread(title='会话详情测试')['id']
    mid = db.add_message(tid, 'assistant', '运行中', status='streaming')['id']
    slot = 'blue' if not foreign else 'green'
    reason = '排队等锁：等待 sa_holder 释放（src/a）'
    db.upsert_run_lease(tid, instance_id='fixture-other-slot' if foreign else http_routes.HUB_INSTANCE_ID, slot=slot)
    db.create_subagent_run('sa_test', thread_id=tid, message_id=mid, routing_reason=reason)
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    monkeypatch.setattr(runner, 'is_running', lambda thread_id: not foreign and thread_id == tid)
    app = http_routes.build_api_app(db, router, runner)
    app.state.drain.draining = True
    readers = {}
    real_reader = db._reader

    class Reader:
        def __init__(self):
            self.conn = real_reader()

        def execute(self, sql, args=()):
            if 'FROM active_run_leases' in sql or sql.startswith('SELECT id FROM messages'):
                readers[sql] = self.conn
            return self.conn.execute(sql, args)

        def close(self):
            self.conn.close()

    monkeypatch.setattr(db, '_reader', Reader)
    with TestClient(app, client=('127.0.0.1', 3100), headers={'X-Real-IP': '100.127.255.255'}) as client:
        with client.websocket_connect(f'/ws/threads/{tid}?page=1&slim=1') as ws:
            assert ws.receive_json()['type'] == 'snapshot'
            frame = ws.receive_json()
            if foreign:
                assert frame == dict(type='slot_redirect', thread_id=tid, slot=slot)
                with pytest.raises(WebSocketDisconnect) as caught:
                    ws.receive_json()
                assert caught.value.code == 4012
            else:
                assert (frame['type'], frame['message_id']) == ('turn_heartbeat', mid)
                run, = frame['subagent_runs']
                assert run['routing_reason'] == reason and run['duration_ms'] >= 1500
                assert db.get_subagent_run('sa_test')['duration_ms'] == 0
            conn, = readers.values()
            with pytest.raises(sqlite3.ProgrammingError, match='closed'):
                conn.execute('SELECT 1')
