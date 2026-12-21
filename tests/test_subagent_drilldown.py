import asyncio
import json
import os
import sys
from contextlib import closing

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import subagent_harness as harness, subagent_snapshot as snapshot
from modules.cli_runners import ThreadRunManager
from modules.custom_providers import upsert_custom_provider
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app, _slim_subagent_run


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
    with closing(HubDatabase(tmp_path / 'hub.db')) as database:
        yield database


def test_run_tree_and_message_views(db):
    tid = db.create_thread()['id']
    msg = db.add_message(tid, 'assistant')['id']
    other = db.add_message(tid, 'assistant')['id']
    conn = db._connect()
    indexes = {r['name'] for r in conn.execute('PRAGMA index_list(subagent_runs)')}
    assert {'idx_subagent_runs_msg', 'idx_subagent_runs_parent'} <= indexes
    args = dict(thread_id=tid, message_id=msg, harness='codex', model='astra', effort='high')
    root = db.create_subagent_run(task='核验改动', **args)
    child = db.create_subagent_run(parent_run_id=root['id'], depth=2, task='检查' * 200, **args)
    assert root['status'] == 'running' and root['depth'] == 1
    rev = db.thread_revision(tid)
    tools = [dict(title='shell', detail='pwd', output='/tmp')]
    db.update_subagent_run(child['id'], thinking='推理', content='回复', tool_events=tools, tool_count=1,
                           status='done', changed_files=['demo.txt'], change_summary='修改文件',
                           diff_excerpt='+新内容', duration_ms=15, finished_at=child['created_at']+.015)
    assert db.thread_revision(tid) != rev
    assert db.get_subagent_run('sa_missing') is db.update_subagent_run('sa_missing', status='error') is None
    detail = db.get_subagent_run(child['id'])
    assert (detail['thinking'], detail['tool_events'], detail['changed_files'], detail['diff_excerpt']) == (
        '推理', tools, ['demo.txt'], '+新内容')
    assert [a['id'] for a in detail['ancestors']] == [root['id'], child['id']]
    runs = db.list_subagent_runs_for_message(tid, msg)
    assert [r['id'] for r in runs] == [root['id'], child['id']]
    assert runs[0]['child_count'] == runs[1]['changed_files_count'] == 1
    assert runs[1]['task'].startswith(runs[1]['task_preview']) and len(runs[1]['task_preview']) < len(runs[1]['task'])
    assert db.get_subagent_run(root['id'])['children'] == [runs[1]]
    assert detail['children'] == [] and 'thinking' not in runs[1] and 'tool_events_json' not in runs[1]
    assert db.message_trace(tid, msg)['subagent_runs'] == runs
    with closing(db._reader()) as ro:
        ro_conn = getattr(ro, '_conn', ro)
    for slim in (True, False):
        statements = []
        # list_messages 已切至只读连接池，需同时在写连接与只读连接挂载 trace 严格校验单次查询。
        conn.set_trace_callback(statements.append)
        ro_conn.set_trace_callback(statements.append)
        try:
            messages = db.list_messages(tid, slim=slim)
        finally:
            conn.set_trace_callback(None)
            ro_conn.set_trace_callback(None)
        assert sum('FROM subagent_runs r' in query for query in statements) == 1
        assert [m['subagent_runs'] for m in messages] == [runs, []]
        assert db.message_page(tid, before=other, slim=slim)['messages'][0]['subagent_runs'] == runs
    db.recover_interrupted_runs()
    recovered = db.get_subagent_run(root['id'])
    assert recovered['status'] == 'interrupted' and recovered['finished_at'] >= root['created_at']
    assert db.get_subagent_run(child['id'])['status'] == 'done'
    assert db.delete_thread(tid)
    assert not db.get_subagent_run(root['id']) and not db.get_subagent_run(child['id'])


def test_queued_run_detail_and_slim_expose_lock_wait(db, tmp_path):
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    owner_thread = db.create_thread(title='持锁对话')['id']
    owner_message = db.add_message(owner_thread, 'assistant')['id']
    for sibling_id in ('sa_01', 'sa_02', 'sa_holder'):
        db.create_subagent_run(sibling_id, thread_id=owner_thread, message_id=owner_message,
                               workspace_dir=str(workspace), task='持锁任务')
    waiter_thread = db.create_thread(title='等待对话')['id']
    waiter_message = db.add_message(waiter_thread, 'assistant')['id']
    reason = '主力槽｜排队等锁：等待 sa_holder 释放（src/sa_utils.py）'
    db.create_subagent_run('sa_waiter', thread_id=waiter_thread, message_id=waiter_message,
                           workspace_dir=str(workspace), task='等待任务', allowed_paths=['src/sa_utils.py'],
                           routing_reason=reason)
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, ThreadRunManager(db, router))
    locks = snapshot.default_storage_root('subagent_locks', db, workspace)

    with snapshot.acquire_workspace_write_lock(str(workspace), 'sa_holder', locks, allowed_paths=['src']):
        with TestClient(app, client=('127.0.0.1', 3100)) as client:
            run = client.get('/api/subagents/runs/sa_waiter').json()['run']
            assert run['routing_reason'] == reason
            assert run['lock_wait']['label'] == '「持锁对话」子代理3'
            holder = run['lock_wait']['holders'][0]
            assert holder['run_id'] == 'sa_holder'
            assert holder['thread_id'] == owner_thread
            assert holder['thread_title'] == '持锁对话'
            assert holder['subagent_index'] == 3
            assert holder['overlap_paths'] == ['src/sa_utils.py']
            assert _slim_subagent_run(run, db)['lock_wait'] == run['lock_wait']

    # 锁已释放后，详情接口仍从旧 routing_reason 的 sa_xxx 实时反查归属。
    with TestClient(app, client=('127.0.0.1', 3100)) as client:
        run = client.get('/api/subagents/runs/sa_waiter').json()['run']
        assert run['lock_wait']['label'] == '「持锁对话」子代理3'
        assert [holder['run_id'] for holder in run['lock_wait']['holders']] == ['sa_holder']
        assert run['lock_wait']['holders'][0]['subagent_index'] == 3


def test_queued_run_detail_keeps_readable_label_with_sa_token(db, tmp_path):
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    tid = db.create_thread(title='等待对话')['id']
    mid = db.add_message(tid, 'assistant')['id']
    reason = '排队等锁：等待 「sa_utils」子代理2 释放（src/sa_utils.py）'
    db.create_subagent_run('sa_waiter', thread_id=tid, message_id=mid,
                           workspace_dir=str(workspace), task='等待任务',
                           allowed_paths=['src/sa_utils.py'], routing_reason=reason)
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, ThreadRunManager(db, router))
    with TestClient(app, client=('127.0.0.1', 3100)) as client:
        run = client.get('/api/subagents/runs/sa_waiter').json()['run']
        assert run['lock_wait'] == {'holders': [], 'label': '「sa_utils」子代理2'}


def test_queued_run_detail_excludes_ancestor_lock(db, tmp_path):
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    tid = db.create_thread(title='嵌套对话')['id']
    mid = db.add_message(tid, 'assistant')['id']
    db.create_subagent_run('sa_parent', thread_id=tid, message_id=mid, depth=1,
                           workspace_dir=str(workspace), task='父任务')
    db.create_subagent_run('sa_brother', thread_id=tid, message_id=mid, depth=2,
                           parent_run_id='sa_parent', workspace_dir=str(workspace), task='兄弟任务')
    db.create_subagent_run('sa_waiter', thread_id=tid, message_id=mid, depth=2,
                           parent_run_id='sa_parent', workspace_dir=str(workspace), task='等待任务',
                           allowed_paths=['src/a'], routing_reason='排队等锁：等待 sa_brother 释放（src/a）',
                           stage_metrics={'runner_pid': os.getpid()})
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, ThreadRunManager(db, router))
    locks = snapshot.default_storage_root('subagent_locks', db, workspace)

    with snapshot.acquire_workspace_write_lock(
            str(workspace), 'sa_parent', locks, allowed_paths=['src'], thread_id=tid):
        with snapshot.acquire_workspace_write_lock(
                str(workspace), 'sa_brother', locks, allowed_paths=['src'], thread_id=tid,
                ignore_run_ids={'sa_parent'}):
            with TestClient(app, client=('127.0.0.1', 3100)) as client:
                run = client.get('/api/subagents/runs/sa_waiter').json()['run']
                assert [holder['run_id'] for holder in run['lock_wait']['holders']] == ['sa_brother']
                assert run['lock_wait']['label'] == '「嵌套对话」子代理1'


def test_routes_auth_and_external_cache_invalidation(db):
    tid = db.create_thread()['id']
    other = db.create_thread()['id']
    mid = db.add_message(tid, 'assistant')['id']
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, ThreadRunManager(db, router))
    prefix = f'/api/threads/{tid}/messages/{mid}'
    with TestClient(app, client=('127.0.0.1', 3100), headers={'X-Real-IP': '100.127.255.255'}) as client:
        assert client.get(prefix+'/subagents').json() == dict(ok=True, runs=[])
        url = f'/api/threads/{tid}?page=1&slim=1'
        version = client.get(url).json()['version']
        with closing(HubDatabase(db.db_path)) as writer:
            run = writer.create_subagent_run(thread_id=tid, message_id=mid)
        refreshed = client.get(url+'&known_version='+version).json()
        assert refreshed['messages'][0]['subagent_runs'][0]['id'] == run['id']
        detail = '/api/subagents/runs/'+run['id']
        assert client.get(detail).json() == dict(ok=True, run=run)
        full_runs = client.get(prefix+'/subagents').json()['runs']
        trace_runs = client.get(prefix+'/trace').json()['subagent_runs']
        assert [item['id'] for item in full_runs] == [item['id'] for item in trace_runs] == [run['id']]
        assert 'thinking' in full_runs[0] and 'task_preview' in trace_runs[0]
        for path in (f'/api/threads/{other}/messages/{mid}/subagents', f'/api/threads/{tid}/messages/0/subagents',
                     '/api/subagents/runs/sa_missing'):
            assert client.get(path).status_code == 404
        db.set_setting('access_pass_hash', 'test-hash')
        for path in (detail, prefix+'/subagents'):
            assert client.get(path).status_code == 401


def test_nested_harness_progress_and_native_context(db, tmp_path, monkeypatch):
    work = tmp_path / 'work'
    work.mkdir()
    tid = db.create_thread()['id']
    mid = db.add_message(tid, 'assistant', status='streaming')['id']
    engine = upsert_custom_provider(db, '测试引擎', 'https://example.test', 'test', 'openai', 'oracle_sg',
                                    ['test-model'], 'test-model', 'custom_test')['id']
    monkeypatch.setattr(harness, 'DB_PATH', db.db_path)
    monkeypatch.setenv('TAILAI_THREAD_ID', tid)
    monkeypatch.setenv('TAILAI_MESSAGE_ID', str(mid))
    monkeypatch.setenv('TAILAI_SUBAGENT_DEPTH', '0')
    monkeypatch.delenv('TAILAI_PARENT_SUBAGENT_ID', raising=False)
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'oracle_sg')
    spawn = asyncio.create_subprocess_exec
    async def native(*cmd, **options):
        env = options['env']
        child = db.get_subagent_run(env['TAILAI_PARENT_SUBAGENT_ID'])
        assert (env['TAILAI_THREAD_ID'], env['TAILAI_MESSAGE_ID'], env['TAILAI_SUBAGENT_DEPTH']) == (tid, str(mid), '2')
        assert child['status'] == 'running' and child['depth'] == 2 and child['parent_run_id'] == 'sa_parent'
        return await spawn(sys.executable, '-c', 'from pathlib import Path;Path("demo.txt").touch();print("已核验")', **options)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', native)
    def handle(request):
        last = json.loads(request.content)['messages'][-1]
        if last['role'] == 'tool':
            assert '会话：sa_' in last['content']
            message = dict(content='主审结果')
        else:
            message = dict(tool_calls=[dict(id='child', type='function', function=dict(name='run_subagent',
                           arguments=json.dumps(dict(harness='codex', task='核验文件'))))])
        return httpx.Response(200, json=dict(choices=[dict(message=message)]))
    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(harness.providers.httpx, 'AsyncClient', lambda **kwargs: client)
    progress = []
    def observe(event):
        current = db.get_subagent_run(event['run_id'])
        assert current['status'] == 'running' and current['tool_count'] == event['tool_count']
        progress.append(current)
    with closing(HubDatabase(db.db_path, read_only=True)) as reader:
        parent_acc = harness.cli.StreamTurnAccumulator(engine)
        db.create_subagent_run('sa_parent', thread_id=tid, message_id=mid, depth=1,
                               harness=engine, workspace_dir=str(work), task='派发子任务')
        rc, detail = asyncio.run(harness.providers.run_openai_chat_agent_turn(
            harness.providers.get_custom_provider(reader, engine), '', '', '派发子任务',
            str(work), 'auto', None, parent_acc, lambda: None, lambda: False,
            db=reader, thread_id=tid, message_id=mid, parent_run_id='sa_parent', subagent_depth=1))
        assert rc == 0, detail
        db.update_subagent_run('sa_parent', status='done', content=parent_acc.content,
                               tool_events=parent_acc.tool_events)
    parent = db.get_subagent_run('sa_parent')
    child = db.get_subagent_run(parent['children'][0]['id'])
    assert child['status'] == parent['status'] == 'done'
    assert child['content'].strip() == '已核验' and child['changed_files'] == ['demo.txt']
    assert parent['content'] == '主审结果' and child['id'] in parent['tool_events'][0]['output']


@pytest.mark.parametrize('selected', ['', '手选模型'])
def test_detected_model_is_persisted(db, tmp_path, monkeypatch, selected):
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'oracle_sg')
    detected = '实际模型'
    event = dict(type='item.started', model=detected, item=dict(id='one', type='command_execution', command='pwd'))
    spawn = asyncio.create_subprocess_exec

    async def native(*cmd, **options):
        return await spawn(sys.executable, '-c', 'import sys; print(sys.argv[1])', json.dumps(event), **options)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', native)
    progress = []

    def observe(event):
        if event['tool_count']:
            progress.append(db.get_subagent_run(event['run_id'])['model'])

    result = asyncio.run(harness.run_harness_subagent('codex', '核对模型', str(tmp_path), model=selected,
                         db=db, subagent_depth=0, on_progress=observe))
    run_id = result['run_id']
    expected = selected or detected
    assert result['ok'] and expected in progress
    assert db.get_subagent_run(run_id)['model'] == expected
    for empty in ('', None, '  '):
        db.update_subagent_run(run_id, model=empty, content='完成')
        assert db.get_subagent_run(run_id)['model'] == expected


def test_store_failure_and_cancellation(db, tmp_path, monkeypatch):
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'oracle_sg')
    monkeypatch.setenv('TAILAI_SUBAGENT_DEPTH', '0')
    kwargs = dict(harness='codex', task='检查', workspace_dir=str(tmp_path), db=db)
    result = asyncio.run(harness.run_harness_subagent(**kwargs, is_cancelled=lambda: True))
    assert not result['ok'] and db.get_subagent_run(result['run_id'])['status'] == 'cancelled'
    monkeypatch.setattr(db, 'update_subagent_run', lambda *args, **fields: 1/0)
    spawn = asyncio.create_subprocess_exec
    async def native(*cmd, **options):
        return await spawn(sys.executable, '-c', 'print("正常执行")', **options)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', native)
    assert asyncio.run(harness.run_harness_subagent(**kwargs))['ok']
