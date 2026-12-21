"""W1/W2 性能优化专项单测：索引、配置缓存、冷表压缩、终态子代理查询与收件箱缓存。"""
from __future__ import annotations

import json
import sqlite3
import time
from contextlib import closing

import pytest

from modules import inbox_core
from modules.db import (
    HubDatabase,
    _BLOB_ZLIB_PREFIX,
    _decode_blob_text,
    _encode_blob_text,
)
from modules.monitor_routes import _recent_terminal_subagents


@pytest.fixture
def db(tmp_path):
    """每个用例使用独立临时 SQLite 库，绝不触碰线上 hub.db。"""
    database = HubDatabase(tmp_path / 'perf_wave12.db')
    try:
        yield database
    finally:
        database.close()


def test_perf_indexes_exist_in_new_database(db):
    """新建数据库必须包含本次新增的 4 个热点查询索引。"""
    expected = {
        'idx_messages_thread_role_id',
        'idx_messages_thread_status',
        'idx_subagent_runs_thread_status',
        'idx_subagent_runs_status_created',
    }
    with closing(db._reader()) as conn:
        rows = conn.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()
    names = {row[0] for row in rows}
    assert expected <= names


def test_get_setting_cache_hit_invalidation_and_copy_isolation(db, monkeypatch):
    """get_setting 命中缓存、写操作自动失效，且返回值深拷贝防止外部污染。"""
    key = 'perf_wave12_setting'
    original_value = {'items': [1, 2], 'nested': {'flag': True}}
    db.set_setting(key, original_value)

    original_reader = db._reader
    reads = []

    def counted_reader():
        reads.append(1)
        return original_reader()

    monkeypatch.setattr(db, '_reader', counted_reader)

    first = db.get_setting(key)
    assert first == original_value
    assert len(reads) == 1
    # 修改首次返回值不得污染缓存中的副本。
    first['items'].append(99)
    first['nested']['flag'] = False

    second = db.get_setting(key)
    assert len(reads) == 1
    assert second == original_value
    assert second is not first
    second['items'].clear()
    assert db.get_setting(key) == original_value
    assert len(reads) == 1

    # 本地写入后版本戳推进，下一次读取必须重新回表拿到新值。
    db.set_setting(key, {'items': [7]})
    third = db.get_setting(key)
    assert len(reads) == 2
    assert third == {'items': [7]}


def test_subagent_run_blobs_transparent_zlib_and_legacy_plaintext(db):
    """subagent_run_blobs 大字段自动压缩，小字段与旧明文历史数据保持兼容读取。"""
    thread = db.create_thread(title='冷表压缩')
    tid = thread['id']
    message = db.add_message(tid, 'assistant', '完成', status='done')

    large_thinking = '深度思考片段-' * 1200
    large_tool_events = [{'name': 'run', 'output': '工具输出-' * 1500}]
    run = db.create_subagent_run(
        thread_id=tid, message_id=message['id'], task='压缩校验', harness='codex', model='gpt-test')
    db.update_subagent_run(
        run['id'], status='done', finished_at=time.time(),
        thinking=large_thinking, tool_events=large_tool_events)

    with closing(db._reader()) as conn:
        row = conn.execute(
            'SELECT thinking, tool_events_json FROM subagent_run_blobs WHERE run_id=?',
            (run['id'],),
        ).fetchone()
    assert row['thinking'].startswith(_BLOB_ZLIB_PREFIX)
    assert row['tool_events_json'].startswith(_BLOB_ZLIB_PREFIX)
    assert len(row['thinking']) < len(large_thinking)

    loaded = db.get_subagent_run(run['id'])
    assert loaded['thinking'] == large_thinking
    assert loaded['tool_events'] == large_tool_events

    # 小于 4KB 阈值的字段保持明文写入。
    small_run = db.create_subagent_run(
        thread_id=tid, message_id=message['id'], task='小字段', harness='codex', model='gpt-test')
    db.update_subagent_run(
        small_run['id'], status='done', finished_at=time.time(), thinking='短思考')
    with closing(db._reader()) as conn:
        small_raw = conn.execute(
            'SELECT thinking FROM subagent_run_blobs WHERE run_id=?',
            (small_run['id'],),
        ).fetchone()['thinking']
    assert small_raw == '短思考'
    assert db.get_subagent_run(small_run['id'])['thinking'] == '短思考'

    # 模拟升级前直接写入冷表的旧明文大字段，读取链路必须 100% 兼容。
    legacy_thinking = '历史明文思考-' * 1000
    legacy_tools = json.dumps(
        [{'name': 'legacy', 'output': '历史工具-' * 1200}], ensure_ascii=False)
    legacy_run = db.create_subagent_run(
        thread_id=tid, message_id=message['id'], task='旧明文', harness='codex', model='gpt-test')
    with sqlite3.connect(db.db_path) as raw_conn:
        raw_conn.execute(
            'INSERT INTO subagent_run_blobs '
            '(run_id, thinking, tool_events_json, file_changes_json, resume_context_json) '
            'VALUES (?,?,?,?,?)',
            (legacy_run['id'], legacy_thinking, legacy_tools, '[]', '[]'),
        )
        raw_conn.execute(
            "UPDATE subagent_runs SET status='done', finished_at=? WHERE id=?",
            (time.time(), legacy_run['id']),
        )
        raw_conn.commit()
    legacy_loaded = db.get_subagent_run(legacy_run['id'])
    assert legacy_loaded['thinking'] == legacy_thinking
    assert legacy_loaded['tool_events'] == json.loads(legacy_tools)

    # 损坏或前缀碰撞的压缩串安全降级为原文返回。
    broken = _BLOB_ZLIB_PREFIX + 'not-valid-base64'
    assert _decode_blob_text(broken) == broken
    assert _encode_blob_text('x' * 5000).startswith(_BLOB_ZLIB_PREFIX)
    assert _encode_blob_text('短文本') == '短文本'


def test_list_recent_terminal_subagent_runs_and_monitor_no_n_plus_one(db, monkeypatch):
    """终态子代理查询返回完整摘要，且 monitor 命中专用查询后不再逐线程回退。"""
    thread = db.create_thread(title='终态子代理')
    tid = thread['id']
    message = db.add_message(tid, 'assistant', '完成', status='done')
    now = time.time()

    run = db.create_subagent_run(
        thread_id=tid, message_id=message['id'], task='终态任务', harness='codex', model='gpt-test')
    db.update_subagent_run(
        run['id'], status='done', finished_at=now - 1, tool_count=3,
        tool_events=[{'name': 'read', 'output': 'x'}], changed_files=['a.py'])
    old_run = db.create_subagent_run(
        thread_id=tid, message_id=message['id'], task='旧任务', harness='codex', model='gpt-test')
    db.update_subagent_run(old_run['id'], status='done', finished_at=now - 120)

    recent = db.list_recent_terminal_subagent_runs(since=now - 60, limit=200, now=now)
    assert [item['id'] for item in recent] == [run['id']]
    item = recent[0]
    assert item['thread_id'] == tid
    assert item['task_preview'] == '终态任务'
    assert item['changed_files_count'] == 1
    assert item['engine'] == 'codex'
    assert item['last_tool_summary']
    assert item['activity_text'] == item['last_tool_summary']

    # 专用查询可用时 monitor 不得再调用逐线程会话树形成 N+1。
    def fail_tree(*args, **kwargs):
        raise AssertionError('专用查询命中后不应回退逐线程会话树')

    monkeypatch.setattr(db, 'list_thread_subagent_tree', fail_tree)
    calls = []
    original = db.list_recent_terminal_subagent_runs

    def counted(**kwargs):
        calls.append(kwargs)
        return original(**kwargs)

    monkeypatch.setattr(db, 'list_recent_terminal_subagent_runs', counted)
    terminal = _recent_terminal_subagents(db, [{'id': tid}], now)
    assert len(calls) == 1
    assert [entry['id'] for entry in terminal] == [run['id']]


def test_inbox_summary_cache_hit_and_write_invalidation(db, monkeypatch):
    """收件箱摘要命中进程内缓存，写入（ack）后版本推进立即失效并返回新结果。"""
    inbox_core._INBOX_SUMMARY_CACHE.clear()
    try:
        tid = db.create_thread(title='收件箱缓存')['id']
        mid = db.add_message(tid, 'assistant', '处理完成。', status='done')['id']
        db.set_thread_run_state(tid, last_status='done', unread_done=1)

        class Runner:
            def is_running(self, thread_id):
                return False

            def active_thread_ids(self):
                return set()

        runner = Runner()
        original = db.list_inbox_threads
        calls = []

        def counted():
            calls.append(1)
            return original()

        monkeypatch.setattr(db, 'list_inbox_threads', counted)

        first = inbox_core.build_inbox_summary(db, runner, limit=50)
        assert len(calls) == 1
        assert [item['thread_id'] for item in first['items']] == [tid]
        # 修改返回结果不得污染缓存中的副本。
        first['items'].clear()
        second = inbox_core.build_inbox_summary(db, runner, limit=50)
        assert len(calls) == 1
        assert [item['thread_id'] for item in second['items']] == [tid]

        db.ack_inbox({tid: mid}, False)
        third = inbox_core.build_inbox_summary(db, runner, limit=50)
        assert len(calls) == 2
        assert third['items'] == []
        assert third['acks'].get(tid) == mid
    finally:
        inbox_core._INBOX_SUMMARY_CACHE.clear()
