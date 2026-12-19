"""阶段三 P1：心跳裁剪/去重与数据库全局锁争用回归测试。"""
from __future__ import annotations

import json
import threading
import time

import pytest
from fastapi.testclient import TestClient

from modules import http_routes
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager
from modules.subagent_activity import attach_subagent_lock_wait


@pytest.fixture
def hub(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'heartbeat-lock.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    pc = PCBridgeManager(db, runner)

    async def empty(**kwargs):
        return []

    monkeypatch.setattr(runner, 'inspect_engines_status', empty)
    monkeypatch.setattr(router, 'list_exits_with_status', empty)
    with TestClient(
        build_api_app(db, router, runner, pc_bridge=pc),
        client=('127.0.0.1', 50000),
        headers={'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'},
    ) as client:
        yield client, db, runner, pc
    db.close()


_SENSITIVE_KEYS = {'access_token', 'token', 'uid', 'api_key', 'cookie', 'endpoint'}


def _walk_keys(value):
    if isinstance(value, dict):
        for key, item in value.items():
            yield str(key)
            yield from _walk_keys(item)
    elif isinstance(value, list):
        for item in value:
            yield from _walk_keys(item)


def _seed_big_run(db: HubDatabase, thread_id: str, message_id: int, run_id: str = 'sa_big') -> dict:
    big_task = '超长任务全文' * 800
    metrics = {
        'cost_known': True,
        'cost_usd': 0.123,
        'total_tokens': 321,
        'account_id': 'acct-1',
        'account_label': '主账号',
        'api_steps': [{'index': i, 'text': 'step' * 100} for i in range(80)],
        'trace_stream': [{'kind': 'text', 'text': 'trace' * 100} for i in range(80)],
        'pricing': {'input': 1.0, 'output': 2.0, 'pricing_known': True},
        'phases': [{'name': 'p' * 200}] * 20,
        # S6 敏感字段即使混入 stage_metrics 也不得进入心跳。
        'access_token': 'secret-token',
        'token': 'secret',
        'uid': 'u-1',
        'api_key': 'k-1',
        'cookie': 'sid=1',
        'endpoint': 'https://internal.example',
    }
    run = db.create_subagent_run(run_id, thread_id=thread_id, message_id=message_id,
                                 task=big_task, stage_metrics=metrics)
    db.update_subagent_run(
        run_id, status='running', input_tokens=200, output_tokens=121, cost_usd=0.123,
        tool_count=3,
    )
    return db.list_subagent_runs_for_message(thread_id, message_id)[0]


def test_heartbeat_trim_unit_and_ws_dedup(hub):
    """心跳裁剪大 task/大 stage_metrics/敏感字段，且无变化时不重复推送大数组，有变化立即推送。"""
    client, db, runner, _pc = hub
    tid = db.create_thread(title='心跳裁剪')['id']
    mid = db.add_message(tid, 'assistant', '流式输出中', status='streaming')['id']
    raw_run = _seed_big_run(db, tid, mid)

    # 1) 单元级：_slim_subagent_run 严格白名单裁剪且剥离 S6 敏感字段。
    dirty_run = dict(
        raw_run,
        task='大任务全文' * 1000,
        access_token='x', token='y', uid='z', api_key='k', cookie='c', endpoint='e',
        stage_metrics=dict(
            raw_run['stage_metrics'],
            api_steps=[{'text': 's' * 200}] * 50,
            trace_stream=[{'text': 't' * 200}] * 50,
            pricing={'input': 1.0, 'output': 2.0},
            access_token='x', token='y', uid='z', api_key='k', cookie='c', endpoint='e',
        ),
        lock_wait={'holders': [{'run_id': 'holder', 'uid': 'u', 'api_key': 'k',
                                'endpoint': 'e', 'cookie': 'c', 'access_token': 't', 'token': 't'}],
                   'label': '等待中'},
    )
    slim = http_routes._slim_subagent_run(dirty_run, db)
    assert len(slim['task']) <= http_routes._SUBAGENT_TASK_MAX_CHARS
    assert 'api_steps' not in slim['stage_metrics']
    assert 'trace_stream' not in slim['stage_metrics']
    assert 'pricing' not in slim['stage_metrics']
    assert slim['stage_metrics']['cost_known'] is True
    assert slim['stage_metrics']['total_tokens'] == 321
    assert slim['stage_metrics']['account_id'] == 'acct-1'
    assert slim['stage_metrics']['account_label'] == '主账号'
    assert slim['lock_wait']['holders'] == [{'run_id': 'holder'}]
    leaked = [key for key in _walk_keys(slim) if key.strip().lower().replace('-', '_') in _SENSITIVE_KEYS]
    assert leaked == []

    # 2) 集成级：首帧心跳体积大幅小于未裁剪原始载荷，且前端卡片所需摘要字段齐全。
    raw_heartbeat = dict(
        type='turn_heartbeat', thread_id=tid, server_ts=time.time(), message_id=mid,
        subagent_runs=[attach_subagent_lock_wait(dict(raw_run), db)],
    )
    raw_bytes = len(json.dumps(raw_heartbeat, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
    assert raw_bytes > 20000

    monkeypatch_is_running = lambda thread_id: thread_id == tid
    runner.is_running = monkeypatch_is_running
    with client.websocket_connect(f'/ws/threads/{tid}?page=1&slim=1') as ws:
        assert ws.receive_json()['type'] == 'snapshot'
        first = ws.receive_json()
        assert first['type'] == 'turn_heartbeat' and first['message_id'] == mid
        runs = first['subagent_runs']
        assert len(runs) == 1
        run = runs[0]
        required = {
            'id', 'thread_id', 'message_id', 'harness', 'model', 'status', 'task', 'task_preview',
            'duration_ms', 'tool_count', 'changed_files_count', 'input_tokens', 'output_tokens',
            'cost_usd', 'child_count', 'activity_kind', 'activity_text', 'stage_metrics',
            'created_at', 'updated_at', 'finished_at',
        }
        assert required <= set(run)
        assert len(run['task']) <= http_routes._SUBAGENT_TASK_MAX_CHARS
        assert 'api_steps' not in run['stage_metrics']
        assert 'trace_stream' not in run['stage_metrics']
        assert 'pricing' not in run['stage_metrics']
        assert run['stage_metrics']['account_label'] == '主账号'
        assert not [k for k in _walk_keys(first) if k.strip().lower().replace('-', '_') in _SENSITIVE_KEYS]
        first_bytes = len(json.dumps(first, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
        assert first_bytes < raw_bytes * 0.25
        assert first_bytes < 15000

        # 连续无变化心跳：仅极简保活，不再重复携带 subagent_runs 大数组。
        second = ws.receive_json()
        assert second['type'] == 'turn_heartbeat'
        assert second['thread_id'] == tid and second['message_id'] == mid
        assert 'subagent_runs' not in second
        assert second.get('subagent_runs_omitted') is True
        second_bytes = len(json.dumps(second, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))
        assert second_bytes < first_bytes / 5

        # 关键进度变化后下一拍立即恢复携带裁剪后的 subagent_runs。
        db.update_subagent_run('sa_big', input_tokens=999, output_tokens=222)
        changed = None
        for _ in range(3):
            frame = ws.receive_json()
            if frame.get('type') == 'turn_heartbeat' and 'subagent_runs' in frame:
                changed = frame
                break
        assert changed is not None
        changed_run = changed['subagent_runs'][0]
        assert changed_run['input_tokens'] == 999
        assert changed_run['output_tokens'] == 222
        assert len(changed_run['task']) <= http_routes._SUBAGENT_TASK_MAX_CHARS
        assert 'api_steps' not in changed_run['stage_metrics']


def test_heartbeat_signature_ignores_timing_fields():
    """纯计时字段推进不应击穿心跳去重；状态/用量变化必须改变签名。"""
    base = dict(
        type='turn_heartbeat', thread_id='t1', message_id=1, server_ts=100.0,
        subagent_runs=[{
            'id': 'r1', 'status': 'running', 'duration_ms': 10, 'updated_at': 100.0,
            'input_tokens': 5, 'activity_text': '思考中',
        }],
    )
    first, sig = http_routes._heartbeat_with_dedup(base, None)
    assert first is base and sig
    ticked = json.loads(json.dumps(base))
    ticked['server_ts'] = 102.0
    ticked['subagent_runs'][0]['duration_ms'] = 2010
    ticked['subagent_runs'][0]['updated_at'] = 102.0
    minimal, sig2 = http_routes._heartbeat_with_dedup(ticked, sig)
    assert sig2 == sig and 'subagent_runs' not in minimal
    changed = json.loads(json.dumps(ticked))
    changed['subagent_runs'][0]['input_tokens'] = 6
    full, sig3 = http_routes._heartbeat_with_dedup(changed, sig2)
    assert sig3 != sig2 and full['subagent_runs'][0]['input_tokens'] == 6


def test_concurrent_reads_bypass_global_lock_and_mixed_rw_no_deadlock(tmp_path):
    """只读高频方法不再抢占全局锁；并发读写无死锁、无 database is locked 且结果正确。"""
    db = HubDatabase(tmp_path / 'lock-bench.db')
    try:
        tid = db.create_thread('锁争用')['id']
        mid = db.add_message(tid, 'assistant', '内容', status='streaming')['id']
        for i in range(4):
            db.create_subagent_run(f'r{i}', thread_id=tid, message_id=mid, task='T' * 2000,
                                   stage_metrics={'api_steps': [{'x': i}] * 20, 'cost_known': True})
            db.update_subagent_run(f'r{i}', status='running', input_tokens=10, output_tokens=5)
        for i in range(10):
            db.add_message(tid, 'user' if i % 2 == 0 else 'assistant', '历史' * 50, status='done')
        db.set_setting('ui_prefs', {'x': 1})
        db.upsert_run_lease(tid, instance_id='bench-inst', slot='blue')

        class CountingLock:
            def __init__(self, inner):
                self._inner = inner
                self.acquisitions = 0
                self._guard = threading.Lock()

            def __enter__(self):
                self._inner.acquire()
                with self._guard:
                    self.acquisitions += 1
                return self

            def __exit__(self, *exc):
                self._inner.release()

            def acquire(self, *a, **kw):
                result = self._inner.acquire(*a, **kw)
                if result:
                    with self._guard:
                        self.acquisitions += 1
                return result

            def release(self):
                return self._inner.release()

        counted = CountingLock(db._lock)
        db._lock = counted

        def read_worker():
            for _ in range(25):
                assert db.list_subagent_runs_for_message(tid, mid)
                assert db.get_thread(tid)['id'] == tid
                assert db.list_messages(tid, slim=True)
                assert db.message_page(tid, slim=True)['messages']
                assert db.message_trace(tid, mid)['id'] == mid
                assert db.get_setting('ui_prefs') == {'x': 1}
                ended, _reason = db.is_subagent_upstream_ended(tid, mid, 'r0')
                assert ended is False
                assert db.list_running_subagent_runs_for_message(tid, mid)

        threads = [threading.Thread(target=read_worker) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)
            assert not t.is_alive()
        # 只读方法全部走只读连接池，不应触发全局锁。
        assert counted.acquisitions == 0

        errors: list[BaseException] = []
        final_tokens = {f'r{i}': 1000 + i for i in range(4)}

        def mixed_reader():
            try:
                for _ in range(40):
                    runs = db.list_subagent_runs_for_message(tid, mid)
                    assert len(runs) == 4
                    assert db.get_thread(tid)['id'] == tid
                    assert db.message_trace(tid, mid)['subagent_runs']
                    assert (db.get_setting('ui_prefs') or {}).get('x') == 1
                    db.message_page(tid, slim=True)
                    db.is_subagent_upstream_ended(tid, mid, 'r0')
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        def writer(worker_idx: int):
            try:
                rid = f'r{worker_idx}'
                for step in range(30):
                    db.update_subagent_run(
                        rid, input_tokens=1000 + worker_idx, output_tokens=step,
                        stage_metrics={'usage_source': 'reported', 'step': step},
                    )
                    db.upsert_run_lease(tid, instance_id='bench-inst', slot='blue')
                    db.set_setting('ui_prefs', {'x': 1, 'step': step})
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        workers = [threading.Thread(target=mixed_reader) for _ in range(3)]
        workers += [threading.Thread(target=writer, args=(i,)) for i in range(2)]
        started = time.monotonic()
        for t in workers:
            t.start()
        for t in workers:
            t.join(timeout=20)
            assert not t.is_alive(), '并发读写出现死锁'
        assert time.monotonic() - started < 20
        assert errors == []
        # 正确性：写入全部落库，读者可见最新提交且连接池仍可继续读。
        runs = {r['id']: r for r in db.list_subagent_runs_for_message(tid, mid)}
        assert runs['r0']['input_tokens'] == final_tokens['r0']
        assert runs['r1']['input_tokens'] == final_tokens['r1']
        assert db.get_setting('ui_prefs')['x'] == 1
        assert db.get_thread(tid)['id'] == tid
    finally:
        db.close()
