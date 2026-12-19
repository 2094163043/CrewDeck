"""子代理查询接口性能、slim/known_version、批量聚合与只读无锁并发回归测试。"""

import asyncio
import json
import threading
from contextlib import closing

import pytest
from fastapi.testclient import TestClient

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
    with closing(HubDatabase(tmp_path / 'subagent-perf.db')) as db:
        router = LocalExitProxyRouter()
        app = build_api_app(db, router, ThreadRunManager(db, router))
        with TestClient(app, client=('127.0.0.1', 3100), headers={'X-Real-IP': '100.127.255.255'}) as client:
            yield db, client


def test_subagent_run_slim_crops_diff_and_keeps_full_default(env):
    db, client = env
    tid = db.create_thread(title='瘦身测试')['id']
    mid = db.add_message(tid, 'assistant')['id']
    big_diff = '\n'.join([f'+line-{i}' for i in range(200)])
    changes = [
        {
            'path': 'modules/demo.py',
            'change_type': 'modified',
            'action': 'modified',
            'added_lines': 200,
            'removed_lines': 0,
            'additions': 200,
            'deletions': 0,
            'diff_text': big_diff,
            'pre_exists': True,
            'pre_snap_file': '/tmp/snap.before',
            'reverted': False,
        },
        {
            'path': 'modules/empty.py',
            'change_type': 'added',
            'action': 'added',
            'added_lines': 0,
            'removed_lines': 0,
            'additions': 0,
            'deletions': 0,
            'diff_text': '',
            'pre_exists': False,
            'pre_snap_file': '',
            'reverted': False,
        },
    ]
    run = db.create_subagent_run(thread_id=tid, message_id=mid, task='核对 diff 瘦身')
    db.update_subagent_run(
        run['id'],
        status='done',
        content='已完成',
        tool_count=2,
        duration_ms=120,
        finished_at=run['created_at'] + 0.12,
        file_changes=changes,
        changed_files=['modules/demo.py', 'modules/empty.py'],
        diff_excerpt='+line-0\n+line-1',
    )

    full_resp = client.get(f"/api/subagents/runs/{run['id']}")
    assert full_resp.status_code == 200
    full_data = full_resp.json()
    assert set(full_data.keys()) == {'ok', 'run'}
    assert full_data['run']['file_changes'][0]['diff_text'] == big_diff
    assert 'pre_snap_file' not in full_data['run']['file_changes'][0]
    assert full_data['run']['version'] == db.get_subagent_run_version(run['id'])

    # ?slim=0 同样保留完整 diff_text。
    non_slim = client.get(f"/api/subagents/runs/{run['id']}?slim=0").json()
    assert non_slim['run']['file_changes'][0]['diff_text'] == big_diff

    for slim_val in ('1', 'true', 'TRUE'):
        slim_resp = client.get(f"/api/subagents/runs/{run['id']}?slim={slim_val}")
        assert slim_resp.status_code == 200
        slim_data = slim_resp.json()
        assert slim_data['ok'] is True
        assert slim_data['version'] == slim_data['run']['version'] == full_data['run']['version']
        fc0, fc1 = slim_data['run']['file_changes']
        assert fc0['diff_text'] == ''
        assert fc0['has_diff'] is True
        assert fc0['diff_lines'] == 200
        assert (fc0['path'], fc0['action'], fc0['change_type']) == ('modules/demo.py', 'modified', 'modified')
        assert (fc0['additions'], fc0['deletions'], fc0['added_lines'], fc0['removed_lines']) == (200, 0, 200, 0)
        assert fc0['can_revert'] is True and 'pre_snap_file' not in fc0
        assert fc1['diff_text'] == '' and fc1['has_diff'] is False and fc1['diff_lines'] == 0

    # 独立 diff 接口仍从冷表返回完整内容。
    diff_resp = client.get(f"/api/subagents/runs/{run['id']}/diff", params={'path': 'modules/demo.py'})
    assert diff_resp.status_code == 200
    assert '+line-199' in diff_resp.json()['diff']
    assert 'empty.py' not in diff_resp.json()['diff']
    assert client.get('/api/subagents/runs/sa_missing/diff').status_code == 404


def test_subagent_known_version_short_circuits_blobs_and_invalidates_on_update(env, monkeypatch):
    db, client = env
    tid = db.create_thread(title='版本指纹测试')['id']
    mid = db.add_message(tid, 'assistant')['id']
    run = db.create_subagent_run(thread_id=tid, message_id=mid, task='指纹核验')
    db.update_subagent_run(
        run['id'],
        status='done',
        thinking='长思考' * 100,
        content='初版结论',
        tool_events=[{'title': 'read', 'detail': 'a.py', 'output': 'x' * 500}],
        tool_count=1,
        file_changes=[{'path': 'a.py', 'change_type': 'modified', 'added_lines': 1, 'removed_lines': 0, 'diff_text': '+a'}],
    )

    first = client.get(f"/api/subagents/runs/{run['id']}?slim=1").json()
    ver1 = first['version']
    assert ver1 and first['run']['version'] == ver1

    # 命中 known_version 时直接返回 unchanged，且不调用 get_subagent_run、不查冷表、不反序列化大 JSON。
    import modules.db as db_mod
    real_loads = db_mod.json.loads
    real_get_run = db.get_subagent_run

    def forbid_loads(*args, **kwargs):
        raise AssertionError('known_version 命中不应反序列化 JSON')

    def forbid_get_run(*args, **kwargs):
        raise AssertionError('known_version 命中不应调用 get_subagent_run')

    monkeypatch.setattr(db, 'get_subagent_run', forbid_get_run)
    monkeypatch.setattr(db_mod.json, 'loads', forbid_loads)
    try:
        hit = client.get(f"/api/subagents/runs/{run['id']}?slim=1&known_version={ver1}")
        hit_full = client.get(f"/api/subagents/runs/{run['id']}?known_version={ver1}")
    finally:
        monkeypatch.setattr(db_mod.json, 'loads', real_loads)
        monkeypatch.setattr(db, 'get_subagent_run', real_get_run)

    assert hit.status_code == 200
    assert hit.json() == {'unchanged': True, 'version': ver1}
    # 即便不带 slim，命中 known_version 也跳过冷表与 JSON。
    assert hit_full.status_code == 200
    assert hit_full.json() == {'unchanged': True, 'version': ver1}

    # FastAPI to_thread 使用工作线程的独立只读连接，额外验证直接调用 get_subagent_run_version 的 SQL。
    version_sqls: list[str] = []
    worker_ro = db._reader()
    worker_ro._conn.set_trace_callback(version_sqls.append)
    try:
        assert db.get_subagent_run_version(run['id']) == ver1
    finally:
        worker_ro._conn.set_trace_callback(None)
        worker_ro.close()
    assert version_sqls
    assert not any('subagent_run_blobs' in sql for sql in version_sqls)

    # 缺失 run 带 known_version 返回 404。
    assert client.get('/api/subagents/runs/sa_missing?slim=1&known_version=deadbeef').status_code == 404

    # 更新子代理后 version 必须变化并返回新内容。
    db.update_subagent_run(run['id'], content='新版结论', tool_count=2)
    second = client.get(f"/api/subagents/runs/{run['id']}?slim=1&known_version={ver1}").json()
    assert 'unchanged' not in second
    assert second['ok'] is True
    assert second['version'] != ver1
    assert second['run']['content'] == '新版结论'
    assert second['run']['tool_count'] == 2

    # 子节点新增/更新同样推进父节点 version。
    ver2 = second['version']
    child = db.create_subagent_run(thread_id=tid, message_id=mid, parent_run_id=run['id'], depth=2, task='下属核验')
    after_child = client.get(f"/api/subagents/runs/{run['id']}?slim=1&known_version={ver2}").json()
    assert 'unchanged' not in after_child
    assert after_child['version'] != ver2
    assert len(after_child['run']['children']) == 1 and after_child['run']['children'][0]['id'] == child['id']


def test_batch_run_summaries_and_message_subagents_avoid_n_plus_one(env, monkeypatch):
    db, client = env
    tid = db.create_thread(title='批量统计测试')['id']
    prev_mid = db.add_message(tid, 'assistant')['id']
    mid = db.add_message(tid, 'assistant')['id']

    ext_parent = db.create_subagent_run('sa_ext_parent', thread_id=tid, message_id=prev_mid, depth=1, task='跨消息父任务')
    roots = [
        db.create_subagent_run(f'sa_r{i}', thread_id=tid, message_id=mid, depth=1, task=f'根任务-{i}')
        for i in range(4)
    ]
    # sa_r0 有 2 个直接子节点；sa_r1 有 1 个；sa_r2 挂在跨消息父任务下；sa_r3 无子节点。
    c0a = db.create_subagent_run('sa_c0a', thread_id=tid, message_id=mid, parent_run_id='sa_r0', depth=2, task='子0a')
    c0b = db.create_subagent_run('sa_c0b', thread_id=tid, message_id=mid, parent_run_id='sa_r0', depth=2, task='子0b')
    c1a = db.create_subagent_run('sa_c1a', thread_id=tid, message_id=mid, parent_run_id='sa_r1', depth=2, task='子1a')
    db.create_subagent_run('sa_gc0', thread_id=tid, message_id=mid, parent_run_id=c0a['id'], depth=3, task='孙0')
    cross = db.create_subagent_run('sa_cross', thread_id=tid, message_id=mid, parent_run_id=ext_parent['id'], depth=2, task='跨消息子')
    for rid in ('sa_r0', 'sa_r1', 'sa_c0a', 'sa_cross'):
        db.update_subagent_run(rid, status='done', thinking=f'{rid}-think', content=f'{rid}-out', tool_count=1)

    # 校验 _run_summaries 使用 GROUP BY 批量统计而非相关子查询。
    sql_log: list[str] = []
    ro = db._reader()
    ro._conn.set_trace_callback(sql_log.append)
    try:
        summaries = db.list_subagent_runs_for_message(tid, mid)
    finally:
        ro._conn.set_trace_callback(None)
        ro.close()

    by_id = {item['id']: item for item in summaries}
    assert by_id['sa_r0']['child_count'] == 2
    assert by_id['sa_r1']['child_count'] == 1
    assert by_id['sa_r2']['child_count'] == 0
    assert by_id['sa_r3']['child_count'] == 0
    assert by_id[c0a['id']]['child_count'] == 1
    assert by_id[c0b['id']]['child_count'] == 0
    assert by_id[c1a['id']]['child_count'] == 0
    assert by_id[cross['id']]['child_count'] == 0
    assert not any('WHERE c.parent_run_id=r.id' in s for s in sql_log)
    assert sum('GROUP BY parent_run_id' in s for s in sql_log) == 1
    assert len(sql_log) == 2

    # 校验 api_message_subagents 不再逐条调用 get_subagent_run，且返回与单条详情完全一致。
    expected = [db.get_subagent_run(item['id']) for item in summaries]
    monkeypatch.setattr(db, 'get_subagent_run', lambda *a, **kw: (_ for _ in ()).throw(AssertionError('不应逐条调用 get_subagent_run')))
    resp = client.get(f'/api/threads/{tid}/messages/{mid}/subagents')
    assert resp.status_code == 200
    assert resp.json() == {'ok': True, 'runs': expected}
    assert len(roots) == 4
    cross_detail = next(r for r in resp.json()['runs'] if r['id'] == 'sa_cross')
    assert [a['id'] for a in cross_detail['ancestors']] == ['sa_ext_parent', 'sa_cross']


def test_readonly_subagent_methods_bypass_write_lock_and_run_off_event_loop(env, monkeypatch):
    db, client = env
    tid = db.create_thread(title='无锁并发测试')['id']
    mid = db.add_message(tid, 'assistant')['id']
    run = db.create_subagent_run(thread_id=tid, message_id=mid, task='并发只读')
    db.update_subagent_run(
        run['id'],
        status='done',
        content='ok',
        file_changes=[{'path': 'x.py', 'change_type': 'added', 'added_lines': 1, 'removed_lines': 0, 'diff_text': '+x'}],
    )

    # 1. 持住全局写锁 db._lock 时，所有只读子代理查询方法在另一线程必须立即完成不阻塞。
    lock_held = threading.Event()
    release_lock = threading.Event()

    def hold_write_lock():
        with db._lock:
            lock_held.set()
            release_lock.wait(timeout=5)

    holder = threading.Thread(target=hold_write_lock)
    holder.start()
    assert lock_held.wait(timeout=2)
    try:
        assert db.get_subagent_run_version(run['id']) is not None
        assert db.get_subagent_run(run['id'])['id'] == run['id']
        assert db.get_subagent_run(run['id'], include_diff=False)['file_changes'][0]['diff_text'] == ''
        assert '+x' in db.get_subagent_run_diff(run['id'], 'x.py')['diff']
        assert len(db.list_subagent_run_details_for_message(tid, mid)) == 1
        assert db.list_thread_subagent_tree(tid)['stats']['total'] == 1
    finally:
        release_lock.set()
        holder.join(timeout=5)

    # 2. HTTP 路由的 DB 调用必须经 asyncio.to_thread 在工作线程执行。
    recorded_threads: list[str] = []
    orig_to_thread = asyncio.to_thread

    async def spy_to_thread(func, *args, **kwargs):
        recorded_threads.append(getattr(func, '__name__', repr(func)))
        return await orig_to_thread(func, *args, **kwargs)

    monkeypatch.setattr(asyncio, 'to_thread', spy_to_thread)
    assert client.get(f"/api/subagents/runs/{run['id']}?slim=1").status_code == 200
    assert client.get(f"/api/subagents/runs/{run['id']}/diff?path=x.py").status_code == 200
    assert client.get(f"/api/threads/{tid}/messages/{mid}/subagents").status_code == 200
    assert '_load_subagent_run' in recorded_threads
    assert 'get_subagent_run_diff' in recorded_threads
    assert '_load_message_subagents' in recorded_threads
