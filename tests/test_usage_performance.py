"""用量统计增量缓存与性能回归测试。"""
from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path

import pytest

from modules import custom_providers as cp
from modules import db as db_module
from modules.db import HubDatabase


@pytest.fixture(autouse=True)
def _clear_process_caches():
    db_module._API_STEPS_CORRECTION_CACHE.clear()
    db_module._LEGACY_SUBAGENT_USAGE_CACHE.clear()
    yield
    db_module._API_STEPS_CORRECTION_CACHE.clear()
    db_module._LEGACY_SUBAGENT_USAGE_CACHE.clear()


def _exec(db_path: Path, sql: str, args=()):
    conn = sqlite3.connect(str(db_path), timeout=10)
    try:
        conn.execute(sql, args)
        conn.commit()
    finally:
        conn.close()


def _seed_baseline(db: HubDatabase, now: float):
    thread_id = db.create_thread('用量性能基线')['id']
    rows = [
        # 普通助手消息，带完整计费与账号阶段指标。
        (thread_id, 'assistant', 'codex', 'gpt-5', 0, '', 1000, 100, 500, 20, 0.1,
         json.dumps({'account_id': 'acct-a', 'billing_provider_id': 'prov-a', 'billing_model': 'gpt-5'}),
         now - 3600),
        # 继承消息：用量分析排除，但账号聚合 SQL 原本包含 role='assistant' 的全部消息。
        (thread_id, 'assistant', 'codex', 'gpt-5', 1, '', 300, 30, 100, 5, 0.03,
         json.dumps({'account_id': 'acct-inherited'}), now - 7200),
        # pc_imported 同样只进入账号聚合。
        (thread_id, 'assistant', 'codex', 'gpt-5', 0, 'pc_imported', 200, 20, 80, 4, 0.02,
         json.dumps({'account_id': 'acct-pc'}), now - 10800),
        # 用户消息不进入任何计费统计。
        (thread_id, 'user', '', '', 0, '', 999, 0, 999, 0, 1.0, '{}', now - 1000),
        # 跨天及 35 天窗口外的历史记录。
        (thread_id, 'assistant', 'agy', 'gemini-2.5-pro', 0, '', 700, 70, 300, 10, 0.05,
         json.dumps({'account_id': 'acct-old'}), now - 40 * 86400),
        (thread_id, 'assistant', 'agy', 'gemini-2.5-pro', 0, '', 400, 40, 200, 8, 0.04,
         '{}', now - 2 * 86400),
    ]
    conn = sqlite3.connect(str(db.db_path), timeout=10)
    try:
        conn.executemany(
            "INSERT INTO messages(thread_id, role, engine, model, inherited, exit_id, "
            "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, "
            "stage_metrics_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
        conn.execute(
            "INSERT INTO subagent_runs(id, thread_id, message_id, harness, model, status, task, "
            "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, "
            "stage_metrics_json, created_at, updated_at, finished_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ('run-base-1', thread_id, 0, 'codex', 'gpt-5', 'done', '基线子代理',
             600, 60, 240, 12, 0.06,
             json.dumps({'account_id': 'acct-a', 'billing_provider_id': 'prov-a'}),
             now - 1800, now - 1700, now - 1700),
        )
        conn.execute(
            "INSERT INTO subagent_runs(id, thread_id, message_id, harness, model, status, task, "
            "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, "
            "stage_metrics_json, created_at, updated_at, finished_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ('run-base-2', thread_id, 0, 'codex', 'gpt-5', 'done', '无阶段指标子代理',
             150, 0, 50, 0, 0.01, '{}', now - 900, now - 800, now - 800),
        )
        conn.commit()
    finally:
        conn.close()
    return thread_id


def _provider_specs(now: float):
    return [
        {'id': 'prov-a', 'name': '通道 A', 'cost_multiplier': 1.0,
         'daily_limit_usd': 10.0, 'total_limit_usd': 20.0, 'total_limit_since': now - 7200},
        {'id': 'prov-b', 'name': '通道 B', 'cost_multiplier': 1.0,
         'daily_limit_usd': 5.0, 'total_limit_usd': 15.0, 'total_limit_since': None},
    ]


def _collect(db: HubDatabase, days: int, specs, exclude_message_id=None, exclude_run_id='', since=None):
    analytics = db.query_usage_analytics(days)
    accounts = db.query_account_model_usage(days)
    spends = [
        db.query_provider_spend('prov-a'),
        db.query_provider_spend('prov-a', exclude_message_id=exclude_message_id),
        db.query_provider_spend('prov-a', exclude_run_id=exclude_run_id),
        db.query_provider_spend('prov-a', total_since=since),
        db.query_provider_spend('prov-b'),
    ]
    budgets = cp.with_provider_budgets(db, [dict(spec) for spec in specs])
    return analytics, accounts, spends, budgets


def _collect_cold(db_path: Path, days: int, specs, exclude_message_id=None, exclude_run_id='', since=None):
    db_module._API_STEPS_CORRECTION_CACHE.clear()
    db_module._LEGACY_SUBAGENT_USAGE_CACHE.clear()
    cold = HubDatabase(db_path, read_only=True, initialize=False)
    try:
        return _collect(cold, days, specs, exclude_message_id, exclude_run_id, since)
    finally:
        cold.close()


def _assert_parity(db: HubDatabase, now: float, days: int = 7,
                   exclude_message_id=None, exclude_run_id='', since=None):
    specs = _provider_specs(now)
    live = _collect(db, days, specs, exclude_message_id, exclude_run_id, since)
    cold = _collect_cold(db.db_path, days, specs, exclude_message_id, exclude_run_id, since)
    assert live == cold


def test_empty_database_boundary_matches_cold(tmp_path):
    db_path = tmp_path / 'empty.db'
    db = HubDatabase(db_path)
    try:
        now = time.time()
        live = _collect(db, 7, _provider_specs(now), since=now)
        cold = _collect_cold(db_path, 7, _provider_specs(now), since=now)
        assert live == cold
        assert live[0]['totals']['total_tokens'] == 0
        assert live[1] == []
    finally:
        db.close()


def test_incremental_message_and_subagent_parity(tmp_path, monkeypatch):
    db_path = tmp_path / 'incremental.db'
    db = HubDatabase(db_path)
    try:
        now = time.time()
        thread_id = _seed_baseline(db, now)
        specs = _provider_specs(now)
        _collect(db, 7, specs)
        _collect_cold(db_path, 7, specs)

        # 增量路径不得再走全历史冷重建入口。
        full_calls = [0]
        original_full = db_module._usage_rows_all

        def counted_full(conn):
            full_calls[0] += 1
            return original_full(conn)

        monkeypatch.setattr(db_module, '_usage_rows_all', counted_full)

        def assert_parity_no_full(days=7):
            full_calls[0] = 0
            live = _collect(db, days, specs)
            assert full_calls[0] == 0, '纯增量追加/行级更新不应触发全历史重建'
            cold = _collect_cold(db_path, days, specs)
            assert live == cold

        # 追加带 stage_metrics 的消息（流式创建后更新终态）。
        msg1 = db.add_message(thread_id, 'assistant', '增量一', engine='codex', model='gpt-5',
                              status='streaming')
        db.update_message(msg1['id'], status='done', input_tokens=1200, cached_tokens=120,
                          output_tokens=600, reasoning_tokens=30, cost_usd=0.12,
                          stage_metrics={'account_id': 'acct-b',
                                         'billing_provider_id': 'prov-a',
                                         'billing_model': 'gpt-5'})
        assert_parity_no_full()

        # 追加无 stage_metrics 的消息。
        msg2 = db.add_message(thread_id, 'assistant', '增量二', engine='codex', model='gpt-5')
        db.update_message(msg2['id'], input_tokens=500, cached_tokens=0,
                          output_tokens=200, reasoning_tokens=0, cost_usd=0.02)
        assert_parity_no_full()

        # 追加子代理并落终态计费。
        run1 = db.create_subagent_run(thread_id=thread_id, message_id=msg1['id'],
                                      harness='codex', model='gpt-5', task='增量子代理')
        db.update_subagent_run(run1['id'], status='done', input_tokens=800, cached_tokens=80,
                               output_tokens=320, reasoning_tokens=16, cost_usd=0.08,
                               stage_metrics={'account_id': 'acct-b',
                                              'billing_provider_id': 'prov-a',
                                              'billing_model': 'gpt-5'})
        assert_parity_no_full()

        # 追加无 stage_metrics 子代理。
        run2 = db.create_subagent_run(thread_id=thread_id, message_id=msg2['id'],
                                      harness='agy', model='gemini-2.5-pro', task='无指标子代理')
        db.update_subagent_run(run2['id'], status='done', input_tokens=300, cached_tokens=0,
                               output_tokens=100, reasoning_tokens=0, cost_usd=0.01)
        assert_parity_no_full()

        # 更新既有历史行（仅阶段指标与 token），应走行级刷新而非全量重建。
        db.update_message(msg2['id'], input_tokens=650, output_tokens=250,
                          stage_metrics={'account_id': 'acct-c',
                                         'billing_provider_id': 'prov-b'})
        assert_parity_no_full()

        # 跨天与全历史窗口口径一致。
        assert_parity_no_full(days=1)
        assert_parity_no_full(days=0)
    finally:
        db.close()


def test_delete_external_update_and_rollback_match_cold(tmp_path):
    db_path = tmp_path / 'rebuild.db'
    db = HubDatabase(db_path)
    try:
        now = time.time()
        thread_id = _seed_baseline(db, now)
        specs = _provider_specs(now)
        _collect(db, 7, specs)

        # 外部直接删除消息：水位变化后安全重建。
        _exec(db_path, "DELETE FROM messages WHERE engine='agy' AND created_at < ?", (now - 30 * 86400,))
        _assert_parity(db, now)

        # 外部更新历史 token：结果必须同步。
        _exec(db_path, "UPDATE subagent_runs SET input_tokens=999, output_tokens=111 WHERE id='run-base-2'")
        _assert_parity(db, now)

        # 内部截断消息与子代理（删除回退）后结果一致。
        db.truncate_messages(thread_id, 0)
        _assert_parity(db, now)
        assert db.query_usage_analytics(7)['totals']['turns'] == 0

        # 回退后重新追加，仍与冷启动一致。
        msg = db.add_message(thread_id, 'assistant', '回退后新增', engine='codex', model='gpt-5')
        db.update_message(msg['id'], input_tokens=777, cached_tokens=77,
                          output_tokens=333, reasoning_tokens=11, cost_usd=0.05,
                          stage_metrics={'account_id': 'acct-re',
                                         'billing_provider_id': 'prov-a'})
        _assert_parity(db, now)
    finally:
        db.close()


def test_multiplier_change_rebuilds_and_matches_cold(tmp_path):
    db_path = tmp_path / 'multiplier.db'
    db = HubDatabase(db_path)
    try:
        now = time.time()
        _seed_baseline(db, now)
        specs = _provider_specs(now)
        _collect(db, 7, specs)

        db.set_setting('custom_providers', [{
            'id': 'prov-a', 'name': '通道 A', 'cost_multiplier': 2.5,
            'daily_limit_usd': 10.0, 'total_limit_usd': 20.0,
            'total_limit_since': now - 7200,
        }])
        _assert_parity(db, now)

        # 外部更新倍率同样触发重建。
        changed = [{
            'id': 'prov-a', 'name': '通道 A', 'cost_multiplier': 0.5,
            'daily_limit_usd': 10.0, 'total_limit_usd': 20.0,
            'total_limit_since': now - 7200,
        }]
        _exec(db_path, "UPDATE settings SET value_json=?, updated_at=? WHERE key='custom_providers'",
              (json.dumps(changed, ensure_ascii=False), time.time()))
        _assert_parity(db, now)
    finally:
        db.close()


def test_provider_spend_exclude_and_total_since_parameters(tmp_path):
    db_path = tmp_path / 'spend.db'
    db = HubDatabase(db_path)
    try:
        now = time.time()
        thread_id = _seed_baseline(db, now)
        specs = _provider_specs(now)
        _collect(db, 7, specs)
        msg = db.add_message(thread_id, 'assistant', '排除测试', engine='codex', model='gpt-5')
        db.update_message(msg['id'], input_tokens=400, cached_tokens=40, output_tokens=200,
                          cost_usd=0.04,
                          stage_metrics={'account_id': 'acct-x',
                                         'billing_provider_id': 'prov-a'})
        run = db.create_subagent_run(thread_id=thread_id, message_id=msg['id'],
                                     harness='codex', model='gpt-5', task='排除子代理')
        db.update_subagent_run(run['id'], status='done', input_tokens=250, cached_tokens=0,
                               output_tokens=100, cost_usd=0.02,
                               stage_metrics={'account_id': 'acct-x',
                                              'billing_provider_id': 'prov-a'})

        full = db.query_provider_spend('prov-a')
        assert full['total_cost_usd'] > 0
        assert full['total_budget_cost_usd'] == full['total_cost_usd']
        _assert_parity(db, now, exclude_message_id=msg['id'], exclude_run_id=run['id'],
                       since=now - 3600)
        assert db.query_provider_spend('prov-a', exclude_message_id=msg['id'])['total_tokens'] == (
            full['total_tokens'] - 600)
        assert db.query_provider_spend('prov-a', exclude_run_id=run['id'])['total_tokens'] == (
            full['total_tokens'] - 350)
        future = db.query_provider_spend('prov-a', total_since=now + 3600)
        assert future['total_budget_cost_usd'] == 0.0
        assert future['total_budget_tokens'] == 0
        _assert_parity(db, now, since=now + 3600)
    finally:
        db.close()


def test_incremental_hit_performance_avoids_full_stage_metrics_scan(tmp_path, monkeypatch):
    db_path = tmp_path / 'perf.db'
    db = HubDatabase(db_path)
    try:
        now = time.time()
        thread_id = db.create_thread('性能基线')['id']
        payload = json.dumps({
            'account_id': 'acct-perf', 'billing_provider_id': 'prov-a',
            'billing_model': 'gpt-5', 'padding': 'x' * 3000,
        })
        conn = sqlite3.connect(str(db_path), timeout=10)
        try:
            conn.executemany(
                "INSERT INTO messages(thread_id, role, engine, model, input_tokens, cached_tokens, "
                "output_tokens, reasoning_tokens, cost_usd, stage_metrics_json, created_at) "
                "VALUES (?, 'assistant', 'codex', 'gpt-5', 100, 10, 50, 5, 0.01, ?, ?)",
                [(thread_id, payload, now - 3600 - i) for i in range(600)],
            )
            conn.executemany(
                "INSERT INTO subagent_runs(id, thread_id, message_id, harness, model, status, task, "
                "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, "
                "stage_metrics_json, created_at, updated_at, finished_at) "
                "VALUES (?, ?, 0, 'codex', 'gpt-5', 'done', '性能子代理', 100, 10, 50, 5, 0.01, ?, ?, ?, ?)",
                [(f'run-perf-{i}', thread_id, payload, now - 3500 - i, now - 3400 - i, now - 3400 - i)
                 for i in range(400)],
            )
            conn.commit()
        finally:
            conn.close()

        specs = _provider_specs(now)
        db.query_usage_analytics(7)
        db.query_account_model_usage(7)
        cp.with_provider_budgets(db, [dict(spec) for spec in specs])

        # 新消息写入后，增量命中不得触发全历史重建。
        full_calls = [0]
        original_full = db_module._usage_rows_all

        def counted_full(conn):
            full_calls[0] += 1
            return original_full(conn)

        monkeypatch.setattr(db_module, '_usage_rows_all', counted_full)
        msg = db.add_message(thread_id, 'assistant', '新消息', engine='codex', model='gpt-5')
        db.update_message(msg['id'], input_tokens=200, cached_tokens=20, output_tokens=100,
                          reasoning_tokens=10, cost_usd=0.02,
                          stage_metrics={'account_id': 'acct-perf',
                                         'billing_provider_id': 'prov-a',
                                         'billing_model': 'gpt-5'})

        started = time.perf_counter()
        db.query_usage_analytics(7)
        db.query_account_model_usage(7)
        cp.with_provider_budgets(db, [dict(spec) for spec in specs])
        incremental_seconds = time.perf_counter() - started
        assert full_calls[0] == 0

        cold_started = time.perf_counter()
        cold = HubDatabase(db_path, read_only=True, initialize=False)
        try:
            cold.query_usage_analytics(7)
        finally:
            cold.close()
        cold_seconds = time.perf_counter() - cold_started
        assert incremental_seconds < 0.2
        assert incremental_seconds < cold_seconds
    finally:
        db.close()
