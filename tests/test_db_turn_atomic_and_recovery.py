# -*- coding: utf-8 -*-
"""数据层稳定性回归：恢复容错、接力领取互斥与轮次原子落库。"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import logging
import sqlite3
import threading

import pytest

from modules import config
from modules import db as db_module
from modules.db import HubDatabase
from modules.relay_engine import ThreadRelayService


def _make_db(tmp_path, name='stability.db') -> HubDatabase:
    return HubDatabase(tmp_path / name)


def test_recover_interrupted_runs_tolerates_each_corrupt_instruction_record(tmp_path, caplog):
    db = _make_db(tmp_path)
    tid = db.create_thread(title='恢复容错')['id']
    db.set_thread_run_state(tid, last_status='running')
    records = {
        'valid': '[{"id":"ok","status":"waiting"}]',
        'bad_json': '{"status":',
        'not_list': '{"id":"object","status":"waiting"}',
        'missing_status': '[{"id":"missing"}]',
        'non_dict': '[null, 3, {"id":"mixed","status":"waiting"}]',
    }
    ids = {}
    for name, raw in records.items():
        msg = db.add_message(tid, 'assistant', name, status='streaming')
        ids[name] = msg['id']
        with db._connect() as conn:
            conn.execute('UPDATE messages SET instructions_json=? WHERE id=?', (raw, msg['id']))

    with caplog.at_level(logging.WARNING):
        db.recover_interrupted_runs()

    with db._connect() as conn:
        rows = {row['id']: dict(row) for row in conn.execute(
            'SELECT id,status,instructions_json FROM messages WHERE thread_id=?', (tid,))}
    assert all(row['status'] == 'interrupted' for row in rows.values())
    assert json.loads(rows[ids['valid']]['instructions_json'])[0] == {
        'id': 'ok', 'status': 'failed', 'error': '服务重启，未收到引擎确认'}
    mixed = json.loads(rows[ids['non_dict']]['instructions_json'])
    assert mixed[0] is None and mixed[1] == 3
    assert mixed[2]['status'] == 'failed'
    # 无法解析/不是列表的历史原文保留，不能阻断其它消息与线程状态恢复。
    assert rows[ids['bad_json']]['instructions_json'] == records['bad_json']
    assert rows[ids['not_list']]['instructions_json'] == records['not_list']
    assert rows[ids['missing_status']]['instructions_json'] == records['missing_status']
    assert db.get_thread(tid)['last_status'] == 'interrupted'
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert any('bad_json' in text or str(ids['bad_json']) in text for text in warnings)
    assert sum('instructions_json' in text for text in warnings) >= 2
    assert any('非对象指令' in text for text in warnings)
    db.close()


def _claim_from_connection(db: HubDatabase, relay_id: str, barrier: threading.Barrier):
    barrier.wait(timeout=5)
    return db.claim_due_thread_relay(relay_id, 'same-instance', now_ts=1_000_000.0)


def test_concurrent_claim_from_same_instance_allows_exactly_one(tmp_path):
    path = tmp_path / 'claim-race.db'
    setup = HubDatabase(path)
    relay = setup.create_thread_relay('target', ['upstream'], '只领取一次')
    setup.record_relay_upstream_outcome('upstream', 'done')
    connections = [HubDatabase(path) for _ in range(8)]
    barrier = threading.Barrier(len(connections))
    try:
        with ThreadPoolExecutor(max_workers=len(connections)) as pool:
            futures = [pool.submit(_claim_from_connection, db, relay['id'], barrier)
                       for db in connections]
            claimed = [future.result(timeout=10) for future in futures]
        assert sum(item is not None for item in claimed) == 1
        fresh = setup.get_thread_relay(relay['id'])
        assert fresh['lease_instance_id'] == 'same-instance'
        assert fresh['lease_until'] == 1_000_120.0
    finally:
        for db in connections:
            db.close()
        setup.close()


def _comparable_message(message):
    return {key: value for key, value in message.items() if key not in ('id', 'thread_id')}


def test_create_turn_messages_atomic_matches_legacy_writes(tmp_path, monkeypatch):
    db = _make_db(tmp_path)
    monkeypatch.setattr(db_module.time, 'time', lambda: 1_700_000_000.0)
    legacy_thread = db.create_thread(title='旧写法')
    atomic_thread = db.create_thread(title='原子写法')
    attachments = [{'name': 'a.txt', 'rel_path': 'folder/a.txt', 'size': 3}]
    options = dict(engine='codex', model='model-x', effort='high', exit_id='exit-x')

    legacy_user = db.add_message(
        legacy_thread['id'], 'user', '同一输入', attachments=attachments,
        status='done', **options)
    legacy_assistant = db.add_message(
        legacy_thread['id'], 'assistant', '', status='streaming',
        handoff_from='slash-command', **options)
    legacy_fresh = db.set_thread_run_state(
        legacy_thread['id'], last_status='running',
        last_started_at=1_700_000_000.0, unread_done=0)

    db.set_manual_confirm(atomic_thread['id'], True)
    after_write_calls = []
    original_after_write = db._after_write

    def record_after_write(**kwargs):
        after_write_calls.append(kwargs)
        return original_after_write(**kwargs)

    monkeypatch.setattr(db, '_after_write', record_after_write)
    user, assistant, fresh = db.create_turn_messages_atomic(
        thread_id=atomic_thread['id'], user_text='同一输入', attachments=attachments,
        handoff_from='slash-command', started_at=1_700_000_000.0, **options)

    assert _comparable_message(user) == _comparable_message(legacy_user)
    assert _comparable_message(assistant) == _comparable_message(legacy_assistant)
    assert user['status'] == 'done' and assistant['status'] == 'streaming'
    assert user['attachments'] == attachments and assistant['attachments'] == []
    assert user['engine'] == assistant['engine'] == 'codex'
    assert user['handoff_from'] == '' and assistant['handoff_from'] == 'slash-command'
    for key in ('last_status', 'last_started_at', 'unread_done', 'updated_at',
                'message_count', 'turn_count', 'last_preview', 'last_model'):
        assert fresh[key] == legacy_fresh[key]
    assert after_write_calls == [{'thread_id': atomic_thread['id'], 'affects_list': True,
                                  'affects_settings': True}]
    assert atomic_thread['id'] not in db.get_manual_confirms()
    db.close()


def test_create_turn_messages_atomic_reuses_user_without_duplicate(tmp_path):
    db = _make_db(tmp_path)
    tid = db.create_thread(title='复用 user')['id']
    existing = db.add_message(tid, 'user', '已存在', attachments=[{'name': 'x'}])
    db.set_manual_confirm(tid, True)
    user, assistant, fresh = db.create_turn_messages_atomic(
        thread_id=tid, user_text='不应再次写入', reuse_user=existing,
        engine='agy', model='m', started_at=123.0)
    assert user is existing
    assert assistant['id'] > existing['id']
    assert fresh['message_count'] == 2
    assert fresh['last_status'] == 'running' and fresh['last_started_at'] == 123.0
    # reuse_user 路径不执行新 user 的附带动作。
    assert tid in db.get_manual_confirms()
    with db._connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM messages WHERE role='user'").fetchone()[0] == 1
    db.close()


@pytest.mark.parametrize('failure_step', ['user', 'assistant', 'thread'])
def test_create_turn_messages_atomic_rolls_back_every_write(tmp_path, failure_step):
    db = _make_db(tmp_path)
    tid = db.create_thread(title='回滚')['id']
    db.set_thread_run_state(tid, last_status='done', last_started_at=12.0, unread_done=1)
    before = db.get_thread(tid)
    with db._connect() as conn:
        if failure_step == 'thread':
            conn.execute(
                "CREATE TRIGGER fail_atomic_thread BEFORE UPDATE ON threads "
                "BEGIN SELECT RAISE(ABORT, 'forced thread failure'); END")
        else:
            role = 'user' if failure_step == 'user' else 'assistant'
            conn.execute(
                f"CREATE TRIGGER fail_atomic_{role} BEFORE INSERT ON messages "
                f"WHEN NEW.role='{role}' BEGIN SELECT RAISE(ABORT, 'forced {role} failure'); END")

    with pytest.raises(sqlite3.IntegrityError, match='forced'):
        db.create_turn_messages_atomic(
            thread_id=tid, user_text='回滚输入', engine='agy', started_at=99.0)

    with db._connect() as conn:
        assert conn.execute('SELECT COUNT(*) FROM messages').fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM messages WHERE status='streaming'").fetchone()[0] == 0
    assert db.get_thread(tid) == before
    db.close()


class _BlockingRunner:
    def __init__(self):
        self.enqueued = []
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def enqueue_turn(self, thread_id, user_text, **kwargs):
        self.started.set()
        await self.release.wait()
        self.enqueued.append((thread_id, user_text, kwargs))
        return {'queued': False}

    def broadcast_global(self, event):
        pass

    def bump_thread_state(self, thread_id):
        pass


def test_callback_and_tick_dispatch_same_relay_only_once(tmp_path, monkeypatch):
    async def scenario():
        db = _make_db(tmp_path)
        monkeypatch.setattr(config, 'HUB_SLOT', 'single')
        target = db.create_thread(title='目标')['id']
        upstream = db.create_thread(title='上游')['id']
        relay = db.create_thread_relay(target, [upstream], '只入队一次')
        db.add_message(upstream, 'assistant', '完成', status='done')
        db.set_thread_run_state(upstream, last_status='done')
        # 先落齐活进度，让回调与巡检同时拿到可执行快照。
        db.record_relay_upstream_outcome(upstream, 'done')
        runner = _BlockingRunner()
        service = ThreadRelayService(db, runner, instance_id='same-instance')

        callback = asyncio.create_task(service.handle_upstream_finished(upstream, 'done'))
        await asyncio.wait_for(runner.started.wait(), timeout=2)
        tick = asyncio.create_task(service.tick())
        assert await asyncio.wait_for(tick, timeout=2) == 0
        runner.release.set()
        results = await asyncio.wait_for(callback, timeout=2)

        assert len(results) == 1 and results[0]['triggered'] is True
        assert len(runner.enqueued) == 1
        assert db.get_thread_relay(relay['id'])['status'] == 'triggered'
        assert service._dispatching_relay_ids == set()
        db.close()

    asyncio.run(scenario())
