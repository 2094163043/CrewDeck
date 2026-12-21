"""用量统计跨进程水位与轻量读取回归测试。"""
from __future__ import annotations

import json
import sqlite3
import time

import pytest

from modules import db as db_module
from modules.db import (
    HubDatabase,
    _estimate_legacy_subagent_usage,
    _usage_rows,
    _usage_token_counts,
)


@pytest.fixture(autouse=True)
def _clear_process_caches():
    """每个用例前清空进程内缓存，避免跨用例的库命名空间残留干扰断言。"""
    db_module._API_STEPS_CORRECTION_CACHE.clear()
    db_module._LEGACY_SUBAGENT_USAGE_CACHE.clear()
    yield
    db_module._API_STEPS_CORRECTION_CACHE.clear()
    db_module._LEGACY_SUBAGENT_USAGE_CACHE.clear()


def _exec(db: HubDatabase, sql: str, args=()) -> None:
    """用独立连接提交写入，模拟跨进程或另一槽位的真实落库。"""
    conn = sqlite3.connect(str(db.db_path), timeout=10)
    try:
        conn.execute(sql, args)
        conn.commit()
    finally:
        conn.close()


def _count_reads(db: HubDatabase, monkeypatch) -> list[int]:
    calls = [0]
    original = db._read_usage

    def counted(days, rev):
        calls[0] += 1
        return original(days, rev)

    monkeypatch.setattr(db, '_read_usage', counted)
    return calls


def test_unrelated_external_writes_keep_usage_revision_and_cache(tmp_path, monkeypatch):
    """心跳、列表、流式消息与运行中子代理的跨连接写入不得击穿用量缓存。"""
    db = HubDatabase(tmp_path / 'unrelated.db')
    try:
        tid = db.create_thread('无关写入')['id']
        mid = db.add_message(tid, 'assistant', '', engine='codex', model='gpt-5', status='streaming')['id']
        calls = _count_reads(db, monkeypatch)
        first = db.query_usage_analytics(7)
        assert calls[0] == 1
        rev0 = db.usage_revision()
        now = time.time()

        _exec(db, 'INSERT OR REPLACE INTO active_run_leases VALUES (?,?,?,?,?,?)',
              ('thread-heartbeat', 'slot-blue', 4242, 'blue', 18881, now))
        assert db.usage_revision() == rev0
        assert db.query_usage_analytics(7) is first

        _exec(db, "INSERT OR REPLACE INTO settings(key,value_json,updated_at) VALUES('swr_quotas','{}',?)",
              (now,))
        assert db.usage_revision() == rev0
        assert db.query_usage_analytics(7) is first

        _exec(db, 'UPDATE threads SET title=?, updated_at=? WHERE id=?',
              ('外部改名', now + 1, tid))
        assert db.usage_revision() == rev0
        assert db.query_usage_analytics(7) is first

        _exec(db, 'UPDATE messages SET content=?, thinking=? WHERE id=?',
              ('流式中间正文', '流式中间思考', mid))
        assert db.usage_revision() == rev0
        assert db.query_usage_analytics(7) is first

        _exec(db, "INSERT INTO subagent_runs (id,thread_id,message_id,status,task,created_at,updated_at) "
                  "VALUES ('run-unrelated',?,?,'running','执行中',?,?)",
              (tid, mid, now, now))
        assert db.usage_revision() == rev0
        assert db.query_usage_analytics(7) is first

        _exec(db, "UPDATE subagent_runs SET thinking=?, content=?, updated_at=? WHERE id='run-unrelated'",
              ('运行中思考', '运行中正文', now + 2))
        assert db.usage_revision() == rev0
        assert db.query_usage_analytics(7) is first

        # 0 Token 的运行中子代理不刷水位线；一旦写入有效实时 Token 则立即刷新并计入统计。
        _exec(db, "UPDATE subagent_runs SET input_tokens=?, reasoning_tokens=?, updated_at=? "
                  "WHERE id='run-unrelated'", (100, 500, now + 3))
        assert db.usage_revision() != rev0
        live = db.query_usage_analytics(7)
        assert calls[0] == 2
        assert live is not first
        assert live['totals']['turns'] == 1
        assert live['totals']['total_tokens'] == 100

        # 流式消息实时写入有效 Token 同样立即刷新水位线并计入统计。
        rev1 = db.usage_revision()
        _exec(db, "UPDATE messages SET input_tokens=?, output_tokens=? WHERE id=?",
              (50, 10, mid))
        assert db.usage_revision() != rev1
        live2 = db.query_usage_analytics(7)
        assert calls[0] == 3
        assert live2 is not live
        assert live2['totals']['turns'] == 2
        assert live2['totals']['total_tokens'] == 160

        # 转为终态后 finished_at 变化仍会刷新水位线，统计值保持不变。
        rev2 = db.usage_revision()
        _exec(db, "UPDATE subagent_runs SET status='done', finished_at=? WHERE id='run-unrelated'",
              (now + 4,))
        assert db.usage_revision() != rev2
        live3 = db.query_usage_analytics(7)
        assert calls[0] == 4
        assert live3['totals']['turns'] == 2
        assert live3['totals']['total_tokens'] == 160
    finally:
        db.close()


def test_terminal_external_writes_refresh_usage_immediately(tmp_path, monkeypatch):
    """终态消息、终态子代理与 custom_providers 倍率的跨连接写入必须立即刷新统计。"""
    db = HubDatabase(tmp_path / 'terminal.db')
    try:
        tid = db.create_thread('终态写入')['id']
        mid = db.add_message(tid, 'assistant', '', engine='codex', model='gpt-5', status='streaming')['id']
        calls = _count_reads(db, monkeypatch)
        base = db.query_usage_analytics(7)
        assert base['totals']['total_tokens'] == 0

        rev = db.usage_revision()
        _exec(db, "UPDATE messages SET status='done', input_tokens=?, output_tokens=?, cost_usd=? WHERE id=?",
              (1_000_000, 100_000, 1.0, mid))
        assert db.usage_revision() != rev
        current = db.query_usage_analytics(7)
        assert calls[0] == 2
        assert current['totals']['total_tokens'] == 1_100_000
        assert current['totals']['cost_usd'] == pytest.approx(2.25, abs=5e-5)

        run = db.create_subagent_run('run-terminal-speed', thread_id=tid, message_id=mid,
                                     harness='codex', model='gpt-5', task='终态子任务')
        rev = db.usage_revision()
        _exec(db, "UPDATE subagent_runs SET status='done', input_tokens=?, output_tokens=?, "
                  "cost_usd=?, finished_at=? WHERE id=?",
              (500_000, 50_000, 1.0, time.time(), run['id']))
        assert db.usage_revision() != rev
        current = db.query_usage_analytics(7)
        assert calls[0] == 3
        assert current['totals']['total_tokens'] == 1_650_000
        assert current['totals']['cost_usd'] == pytest.approx(3.375, abs=5e-5)

        billed = db.add_message(tid, 'assistant', '', engine='codex', model='gpt-5')['id']
        db.update_message(
            billed,
            input_tokens=1_000_000,
            output_tokens=0,
            stage_metrics={'billing_provider_id': 'custom_speed', 'billing_model': 'gpt-5'},
        )
        provider = [{
            'id': 'custom_speed',
            'name': '速度测试通道',
            'cost_multiplier': 0.5,
        }]
        rev = db.usage_revision()
        _exec(db, "INSERT OR REPLACE INTO settings(key,value_json,updated_at) VALUES('custom_providers',?,?)",
              (json.dumps(provider, ensure_ascii=False), time.time()))
        assert db.usage_revision() != rev
        current = db.query_usage_analytics(7)
        assert calls[0] == 4
        assert current['totals']['total_tokens'] == 2_650_000
        assert current['totals']['cost_usd'] == pytest.approx(4.0, abs=5e-5)

        provider[0]['cost_multiplier'] = 2.0
        rev = db.usage_revision()
        _exec(db, "UPDATE settings SET value_json=?, updated_at=? WHERE key='custom_providers'",
              (json.dumps(provider, ensure_ascii=False), time.time() + 1))
        assert db.usage_revision() != rev
        current = db.query_usage_analytics(7)
        assert calls[0] == 5
        assert current['totals']['cost_usd'] == pytest.approx(5.875, abs=5e-5)
    finally:
        db.close()


def _add_agy_steps_message(db: HubDatabase, tid: str, sums: tuple[int, int, int, int]) -> int:
    """写入一条带精确步骤的 AGY 消息，存储计数与步骤累计刻意不一致。"""
    mid = db.add_message(tid, 'assistant', '', engine='agy', model='gemini-2.5-pro')['id']
    db.update_message(
        mid,
        input_tokens=1000,
        cached_tokens=100,
        output_tokens=2000,
        reasoning_tokens=50,
        stage_metrics={'api_steps': [{
            'exact_usage': True,
            'input_tokens': sums[0],
            'cached_tokens': sums[1],
            'output_tokens': sums[2],
            'reasoning_tokens': sums[3],
        }]},
    )
    return mid


def _row_by_msg(rows, msg_id: int):
    return next(row for row in rows if not row['is_subagent'] and row['msg_id'] == msg_id)


def test_api_steps_cache_reuses_result_and_isolates_db_namespace(tmp_path):
    """api_steps 修正结果二次读取一致、命中后不回表，且不同临时库的同主键不串缓存。"""
    db_a = HubDatabase(tmp_path / 'db_a' / 'hub.db')
    db_b = HubDatabase(tmp_path / 'db_b' / 'hub.db')
    try:
        tid_a = db_a.create_thread('库 A')['id']
        mid_a = _add_agy_steps_message(db_a, tid_a, (300, 20, 200, 10))
        conn_a = db_a._connect()
        rows_a = list(_usage_rows(conn_a, ('created_at >= ?',), (0,)))
        row_a = _row_by_msg(rows_a, mid_a)
        assert row_a['sm_len'] > 2
        assert row_a['sm_json']
        assert _usage_token_counts(row_a) == (300, 20, 200, 10)

        sqls: list[str] = []
        conn_a.set_trace_callback(sqls.append)
        rows_a_warm = list(_usage_rows(conn_a, ('created_at >= ?',), (0,)))
        conn_a.set_trace_callback(None)
        row_a_warm = _row_by_msg(rows_a_warm, mid_a)
        assert row_a_warm['sm_json'] is None
        assert _usage_token_counts(row_a_warm) == (300, 20, 200, 10)
        assert not any('stage_metrics_json FROM messages WHERE id IN' in sql for sql in sqls)

        tid_b = db_b.create_thread('库 B')['id']
        mid_b = _add_agy_steps_message(db_b, tid_b, (700, 30, 300, 15))
        conn_b = db_b._connect()
        rows_b = list(_usage_rows(conn_b, ('created_at >= ?',), (0,)))
        row_b = _row_by_msg(rows_b, mid_b)
        assert mid_a == mid_b == 1
        assert row_a['_db_ns'] and row_b['_db_ns'] and row_a['_db_ns'] != row_b['_db_ns']
        # 同主键同存储计数但不同步骤明细，必须返回本库的修正值。
        assert _usage_token_counts(row_b) == (700, 30, 300, 15)
    finally:
        db_a.close()
        db_b.close()


def test_legacy_subagent_cache_second_read_matches_and_skips_big_columns(tmp_path):
    """旧子代理估算二次查询结果一致，命中缓存后不再回表读取正文与工具大列。"""
    db = HubDatabase(tmp_path / 'legacy.db')
    try:
        tid = db.create_thread('旧子代理')['id']
        mid = db.add_message(tid, 'assistant', '', engine='codex', model='gpt-5')['id']
        run = db.create_subagent_run('run-legacy-speed', thread_id=tid, message_id=mid,
                                     harness='codex', model='gpt-5', task='旧任务')
        db.update_subagent_run(
            run['id'],
            status='done',
            thinking='先思考' * 80,
            content='最终回答' * 80,
            tool_events=[{'title': 'read_file', 'detail': {'path': 'a.py'}, 'output': '输出' * 200}],
            tool_count=1,
        )
        conn = db._connect()
        rows = list(_usage_rows(conn, ('created_at >= ?',), (0,)))
        row = next(item for item in rows if item['is_subagent'] and str(item['run_id']) == run['id'])
        cold = _estimate_legacy_subagent_usage(row)
        assert any(cold)

        sqls: list[str] = []
        conn.set_trace_callback(sqls.append)
        rows_warm = list(_usage_rows(conn, ('created_at >= ?',), (0,)))
        conn.set_trace_callback(None)
        row_warm = next(item for item in rows_warm if item['is_subagent'] and str(item['run_id']) == run['id'])
        assert row_warm['task'] is None and row_warm['thinking'] is None
        assert _estimate_legacy_subagent_usage(row_warm) == cold
        assert not any('task, thinking, content, tool_events_json FROM subagent_runs WHERE id IN' in sql
                       for sql in sqls)
    finally:
        db.close()


def test_billing_projection_like_short_circuit_boundaries(tmp_path):
    """计费字段投影在含字段、无字段与坏 JSON 边界下都保持原口径。"""
    db = HubDatabase(tmp_path / 'billing.db')
    try:
        tid = db.create_thread('计费投影')['id']
        cases = {
            'text': '{"billing_provider_id":"prov_speed","billing_model":"gpt-5"}',
            'missing': '{"api_steps":[{"exact_usage":true}]}',
            'bad': '{"billing_provider_id": "broken"',
            'numeric': '{"billing_provider_id":123,"billing_model":true}',
            'nested': '{"billing_provider_id":{"id":"x"},"billing_model":["y"]}',
            'spaced': '{"billing_provider_id": "prov_space", "billing_model": "m"}',
        }
        mids = {}
        for name, raw in cases.items():
            msg = db.add_message(tid, 'assistant', '', engine='codex', model='gpt-5')
            with db._connect() as conn:
                conn.execute('UPDATE messages SET stage_metrics_json=? WHERE id=?', (raw, msg['id']))
            mids[name] = msg['id']

        with db._connect() as conn:
            rows = {row['msg_id']: row for row in _usage_rows(conn) if not row['is_subagent']}

        assert (rows[mids['text']]['billing_provider_id'], rows[mids['text']]['billing_model']) == (
            'prov_speed', 'gpt-5')
        assert (rows[mids['spaced']]['billing_provider_id'], rows[mids['spaced']]['billing_model']) == (
            'prov_space', 'm')
        for name in ('missing', 'bad', 'numeric', 'nested'):
            assert rows[mids[name]]['billing_provider_id'] is None
            assert rows[mids[name]]['billing_model'] is None
    finally:
        db.close()
