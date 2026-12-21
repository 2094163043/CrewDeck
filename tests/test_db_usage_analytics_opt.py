"""用量分析窗口数值剪枝与列表水位聚合回归测试。"""
from __future__ import annotations

import datetime
import sqlite3
import time

import pytest

from modules import db as db_module
from modules.db import HubDatabase


@pytest.fixture(autouse=True)
def _clear_process_caches():
    db_module._API_STEPS_CORRECTION_CACHE.clear()
    db_module._LEGACY_SUBAGENT_USAGE_CACHE.clear()
    yield
    db_module._API_STEPS_CORRECTION_CACHE.clear()
    db_module._LEGACY_SUBAGENT_USAGE_CACHE.clear()


def _ts_at(tz, day, hour=12, minute=0, second=0, microsecond=0) -> float:
    return datetime.datetime(
        day.year, day.month, day.day, hour, minute, second, microsecond, tzinfo=tz
    ).timestamp()


def _insert_message(db: HubDatabase, thread_id: str, *, created_at: float,
                    engine: str = 'codex', model: str = 'gpt-5',
                    input_tokens: int = 100, output_tokens: int = 20,
                    account_id: str = 'acct-opt') -> None:
    stage = (
        '{"account_id":"%s","billing_provider_id":"prov-opt","billing_model":"%s"}'
        % (account_id, model)
    )
    with sqlite3.connect(str(db.db_path), timeout=10) as conn:
        conn.execute(
            "INSERT INTO messages(thread_id, role, engine, model, content, status, "
            "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, "
            "stage_metrics_json, created_at) "
            "VALUES (?, 'assistant', ?, ?, 'ok', 'done', ?, 10, ?, 5, 0.01, ?, ?)",
            (thread_id, engine, model, input_tokens, output_tokens, stage, created_at),
        )
        conn.commit()


def _insert_run(db: HubDatabase, run_id: str, thread_id: str, *, created_at: float,
                engine: str = 'codex', model: str = 'gpt-5',
                input_tokens: int = 200, output_tokens: int = 40,
                account_id: str = 'acct-opt') -> None:
    stage = (
        '{"account_id":"%s","billing_provider_id":"prov-opt","billing_model":"%s"}'
        % (account_id, model)
    )
    with sqlite3.connect(str(db.db_path), timeout=10) as conn:
        conn.execute(
            "INSERT INTO subagent_runs(id, thread_id, message_id, harness, model, status, task, "
            "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, "
            "stage_metrics_json, created_at, updated_at, finished_at) "
            "VALUES (?, ?, 0, ?, ?, 'done', 'opt-run', ?, 20, ?, 10, 0.02, ?, ?, ?, ?)",
            (run_id, thread_id, engine, model, input_tokens, output_tokens, stage,
             created_at, created_at + 1, created_at + 1),
        )
        conn.commit()


def _seed_mixed_history(db: HubDatabase, tz) -> tuple[str, dict[int, list[float]]]:
    """构造跨越 1/7/30 天窗口与东八区午夜边界的混合历史记录。"""
    thread_id = db.create_thread('窗口剪枝测试')['id']
    today = datetime.datetime.now(tz).date()
    offsets = {
        0: [_ts_at(tz, today, 0, 0, 0), _ts_at(tz, today, 23, 59, 59)],
        1: [_ts_at(tz, today - datetime.timedelta(days=1), 23, 59, 59, 999000)],
        6: [_ts_at(tz, today - datetime.timedelta(days=6), 0, 0, 0)],
        7: [_ts_at(tz, today - datetime.timedelta(days=7), 23, 59, 59, 999000)],
        29: [_ts_at(tz, today - datetime.timedelta(days=29), 0, 0, 0)],
        30: [_ts_at(tz, today - datetime.timedelta(days=30), 23, 59, 59, 999000)],
        45: [_ts_at(tz, today - datetime.timedelta(days=45), 12, 0, 0)],
    }
    seq = 0
    for offset, timestamps in offsets.items():
        for idx, created_at in enumerate(timestamps):
            seq += 1
            _insert_message(
                db, thread_id, created_at=created_at,
                engine='codex' if seq % 2 else 'agy',
                model='gpt-5' if seq % 2 else 'gemini-2.5-pro',
                input_tokens=100 + seq, output_tokens=20 + idx,
                account_id=f'acct-{seq % 3}',
            )
            _insert_run(
                db, f'run-opt-{seq}', thread_id, created_at=created_at,
                engine='codex' if seq % 2 else 'agy',
                model='gpt-5' if seq % 2 else 'gemini-2.5-pro',
                input_tokens=200 + seq, output_tokens=40 + idx,
                account_id=f'acct-{seq % 3}',
            )
    return thread_id, offsets


def _legacy_daily_by_account(db: HubDatabase, days: int) -> list[list[dict]]:
    """按优化前的全历史 fromtimestamp/strftime 口径生成每日账号聚合基准。"""
    tz = db_module._app_tz()
    today = datetime.datetime.now(tz).date()
    start_dt = (datetime.datetime(today.year, today.month, today.day, tzinfo=tz)
                - datetime.timedelta(days=days - 1))
    date_keys = [
        (start_dt + datetime.timedelta(days=i)).strftime('%Y-%m-%d')
        for i in range(days)
    ]
    records_by_date = {
        key: {'msg_records': {}, 'run_records': {}}
        for key in date_keys
    }
    state = db._account_usage_state
    for record_kind in ('msg_records', 'run_records'):
        for row_id, rec_or_list in state[record_kind].items():
            rec_items = rec_or_list if isinstance(rec_or_list, list) else (rec_or_list,)
            for rec in rec_items:
                if not isinstance(rec, dict):
                    continue
                try:
                    date_key = datetime.datetime.fromtimestamp(
                        float(rec['created_at']), tz).strftime('%Y-%m-%d')
                except (TypeError, ValueError, OSError, OverflowError):
                    continue
                records = records_by_date.get(date_key)
                if records is not None:
                    bucket = records[record_kind].get(row_id)
                    if bucket is None:
                        records[record_kind][row_id] = rec
                    elif isinstance(bucket, list):
                        bucket.append(rec)
                    else:
                        records[record_kind][row_id] = [bucket, rec]
    return [
        db._aggregate_account_usage(records_by_date[key], cutoff=None)
        for key in date_keys
    ]


def test_usage_analytics_window_parity_across_midnight_boundaries(tmp_path):
    """1/7/30 天窗口输出与全量日期格式化口径逐字段一致，边界严格贴合东八区午夜。"""
    db = HubDatabase(tmp_path / 'parity.db')
    try:
        tz = db_module._app_tz()
        _thread_id, offsets = _seed_mixed_history(db, tz)
        for days in (1, 7, 30):
            result = db.query_usage_analytics(days)
            assert result['days'] == days
            assert len(result['daily']) == days
            legacy = _legacy_daily_by_account(db, days)
            for daily, expected_by_account in zip(result['daily'], legacy):
                assert daily['by_account'] == expected_by_account

            # 顶层与每日总计口径一致，且窗口外记录不进入汇总。
            today = datetime.datetime.now(tz).date()
            start_ts = _ts_at(tz, today - datetime.timedelta(days=days - 1), 0, 0, 0)
            end_ts = _ts_at(tz, today + datetime.timedelta(days=1), 0, 0, 0)
            in_window = sum(
                1
                for timestamps in offsets.values()
                for ts in timestamps
                if start_ts <= ts < end_ts
            ) * 2  # 每个时间戳同时写入一条消息与一条子代理记录
            assert result['totals']['turns'] == in_window
            assert sum(day['turns'] for day in result['daily']) == in_window

        # 东八区午夜边界：昨天 23:59:59.999 只属于昨天，今天 00:00:00 只属于今天。
        one_day = db.query_usage_analytics(1)
        assert one_day['daily'][-1]['turns'] == len(offsets[0]) * 2
        seven_day = db.query_usage_analytics(7)
        assert seven_day['daily'][-1]['turns'] == len(offsets[0]) * 2
        assert seven_day['daily'][-2]['turns'] == len(offsets[1]) * 2
        assert seven_day['daily'][0]['turns'] == len(offsets[6]) * 2
        thirty_day = db.query_usage_analytics(30)
        assert thirty_day['daily'][0]['turns'] == len(offsets[29]) * 2

        # 冷启动只读库口径一致。
        cold = HubDatabase(db.db_path, read_only=True, initialize=False)
        try:
            for days in (1, 7, 30):
                assert cold.query_usage_analytics(days) == db.query_usage_analytics(days)
        finally:
            cold.close()
    finally:
        db.close()


def test_out_of_window_history_skips_date_conversion_and_speeds_up_7d(tmp_path, monkeypatch):
    """窗口外大量历史记录不再进入日期格式化，7 天查询仅转换窗口内记录并显著更快。"""
    db = HubDatabase(tmp_path / 'perf.db')
    try:
        tz = db_module._app_tz()
        thread_id = db.create_thread('剪枝性能')['id']
        today = datetime.datetime.now(tz).date()
        base_day = today - datetime.timedelta(days=8)
        old_rows = 12000
        old_messages = []
        old_runs = []
        for i in range(old_rows):
            created_at = _ts_at(tz, base_day - datetime.timedelta(days=i % 40), 12, 0, 0) - i
            old_messages.append((
                thread_id, 'codex', 'gpt-5', 100, 10, 20, 5, 0.01, created_at,
            ))
            old_runs.append((
                f'run-old-{i}', thread_id, 'codex', 'gpt-5', 200, 20, 40, 10, 0.02,
                created_at, created_at + 1, created_at + 1,
            ))
        recent_messages = []
        recent_runs = []
        recent_count = 0
        for i in range(10):
            created_at = _ts_at(tz, today, 10, 0, i)
            recent_messages.append((
                thread_id, 'codex', 'gpt-5', 100, 10, 20, 5, 0.01, created_at,
            ))
            recent_count += 1
        for i in range(5):
            created_at = _ts_at(tz, today, 11, 0, i)
            recent_runs.append((
                f'run-recent-{i}', thread_id, 'codex', 'gpt-5', 200, 20, 40, 10, 0.02,
                created_at, created_at + 1, created_at + 1,
            ))
            recent_count += 1
        with sqlite3.connect(str(db.db_path), timeout=10) as conn:
            conn.executemany(
                "INSERT INTO messages(thread_id, role, engine, model, content, status, "
                "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, created_at) "
                "VALUES (?, 'assistant', ?, ?, 'ok', 'done', ?, ?, ?, ?, ?, ?)",
                old_messages,
            )
            conn.executemany(
                "INSERT INTO messages(thread_id, role, engine, model, content, status, "
                "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, created_at) "
                "VALUES (?, 'assistant', ?, ?, 'ok', 'done', ?, ?, ?, ?, ?, ?)",
                recent_messages,
            )
            conn.executemany(
                "INSERT INTO subagent_runs(id, thread_id, message_id, harness, model, status, task, "
                "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, "
                "created_at, updated_at, finished_at) "
                "VALUES (?, ?, 0, ?, ?, 'done', 'perf-run', ?, ?, ?, ?, ?, ?, ?, ?)",
                old_runs,
            )
            conn.executemany(
                "INSERT INTO subagent_runs(id, thread_id, message_id, harness, model, status, task, "
                "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, "
                "created_at, updated_at, finished_at) "
                "VALUES (?, ?, 0, ?, ?, 'done', 'perf-run', ?, ?, ?, ?, ?, ?, ?, ?)",
                recent_runs,
            )
            conn.commit()

        # 预热逐行缓存（1 天结果），随后测 7 天查询的窗口剪枝路径。
        db.query_usage_analytics(1)
        calls = [0]
        original_day_key = db_module._usage_day_key

        def counted_day_key(ts, timezone):
            calls[0] += 1
            return original_day_key(ts, timezone)

        monkeypatch.setattr(db_module, '_usage_day_key', counted_day_key)
        started = time.perf_counter()
        result = db.query_usage_analytics(7)
        elapsed = time.perf_counter() - started
        assert calls[0] == recent_count, (
            f'仅窗口内 {recent_count} 条记录应进入日期转换，实际 {calls[0]} 次'
        )
        assert result['totals']['turns'] == recent_count
        assert elapsed < 0.5, f'大量窗口外历史下 7 天查询耗时 {elapsed:.4f}s，超过 500ms'

        # 与优化前口径对比：同样数据若全量转换日期，耗时显著更高。
        state = db._account_usage_state
        legacy_started = time.perf_counter()
        date_keys = set()
        today_dt = datetime.datetime(today.year, today.month, today.day, tzinfo=tz)
        start_dt = today_dt - datetime.timedelta(days=6)
        for i in range(7):
            date_keys.add((start_dt + datetime.timedelta(days=i)).strftime('%Y-%m-%d'))
        for record_kind in ('msg_records', 'run_records'):
            for rec_or_list in state[record_kind].values():
                rec_items = rec_or_list if isinstance(rec_or_list, list) else (rec_or_list,)
                for rec in rec_items:
                    if not isinstance(rec, dict):
                        continue
                    try:
                        date_key = datetime.datetime.fromtimestamp(
                            float(rec['created_at']), tz).strftime('%Y-%m-%d')
                    except (TypeError, ValueError, OSError, OverflowError):
                        continue
                    if date_key in date_keys:
                        pass
        legacy_elapsed = time.perf_counter() - legacy_started
        assert elapsed < legacy_elapsed * 0.5, (
            f'剪枝后 7 天查询 {elapsed:.4f}s 未显著低于全量日期转换基准 {legacy_elapsed:.4f}s'
        )
    finally:
        db.close()


def test_watermark_detects_external_subagent_token_change(tmp_path):
    """即使外部只改 subagent_runs token 且不推进 updated_at，列表与用量水位仍能感知。"""
    db = HubDatabase(tmp_path / 'watermark.db')
    try:
        thread_id = db.create_thread('水位测试')['id']
        run = db.create_subagent_run(
            'run-watermark', thread_id=thread_id, message_id=0,
            harness='codex', model='gpt-5', task='水位子代理',
        )
        db.update_subagent_run(
            run['id'], status='done', input_tokens=100, output_tokens=50,
            finished_at=time.time(),
        )
        list_rev0 = db.list_revision()
        usage_rev0 = db.usage_revision()

        # 模拟旧槽/外部原始 SQL 仅更新 token，不修改 updated_at 与行数。
        conn = sqlite3.connect(str(db.db_path), timeout=10)
        try:
            conn.execute(
                "UPDATE subagent_runs SET input_tokens=900, output_tokens=300 WHERE id=?",
                (run['id'],),
            )
            conn.commit()
        finally:
            conn.close()

        assert db.list_revision() != list_rev0, '列表水位必须感知子代理 token 变化'
        assert db.usage_revision() != usage_rev0, '用量水位必须感知子代理 token 变化'
        result = db.query_usage_analytics(7)
        assert result['totals']['input_tokens'] == 900
        assert result['totals']['output_tokens'] == 300
    finally:
        db.close()


def test_streaming_and_running_usage_follow_live_tokens_and_watermark(tmp_path):
    """流式消息与运行中子代理 0 Token 排除，实时写入有效 Token 后立即计入并推进水位。"""
    db = HubDatabase(tmp_path / 'live-stream.db')
    try:
        tid = db.create_thread('流式实时统计')['id']
        mid = db.add_message(tid, 'assistant', '', engine='codex', model='gpt-5',
                             status='streaming')['id']
        run = db.create_subagent_run('run-live-stream', thread_id=tid, message_id=mid,
                                     harness='codex', model='gpt-5', task='运行中')
        initial = db.query_usage_analytics(7)
        assert initial['totals']['turns'] == 0
        assert initial['totals']['total_tokens'] == 0
        assert db.query_account_model_usage(7) == []

        # 流式正文刷新仍为 0 Token，不虚增轮次。
        db.update_message_progress(mid, thread_id=tid, content='流式正文')
        assert db.query_usage_analytics(7)['totals']['turns'] == 0

        # 流式节流写入 Token 后立即计入，并推进用量版本。
        rev = db.usage_revision()
        db.update_message_progress(
            mid, thread_id=tid, input_tokens=100, output_tokens=20, cost_usd=0.01)
        assert db.usage_revision() != rev
        live = db.query_usage_analytics(7)
        assert live['totals']['turns'] == 1
        assert live['totals']['total_tokens'] == 120
        assert sum(row['calls'] for row in db.query_account_model_usage(7)) == 1

        # 运行中子代理写入 Token 同样立即计入。
        rev = db.usage_revision()
        db.update_subagent_run(run['id'], input_tokens=200, output_tokens=40, cost_usd=0.02)
        assert db.usage_revision() != rev
        live = db.query_usage_analytics(7)
        assert live['totals']['turns'] == 2
        assert live['totals']['total_tokens'] == 360

        # 跨槽外部 SQL 更新运行中子代理 Token，水位线必须变化并触发缓存失效。
        rev = db.usage_revision()
        with sqlite3.connect(str(db.db_path), timeout=10) as conn:
            conn.execute(
                "UPDATE subagent_runs SET input_tokens=300, output_tokens=60 WHERE id=?",
                (run['id'],))
            conn.commit()
        assert db.usage_revision() != rev
        refreshed = db.query_usage_analytics(7)
        assert refreshed['totals']['total_tokens'] == 100 + 20 + 300 + 60

        # 缓存命中保持原引用零拷贝返回，保障热路径性能与身份断言。
        assert db.query_usage_analytics(7) is refreshed
    finally:
        db.close()


def test_account_usage_filters_and_natural_day_window_match_main_stats(tmp_path):
    """账号统计补齐 inherited/pc_imported 过滤与自然日零点窗口，并与主统计闭合。"""
    db = HubDatabase(tmp_path / 'account-parity.db')
    try:
        tz = db_module._app_tz()
        tid = db.create_thread('账号自然日')['id']
        now_dt = datetime.datetime.now(tz)
        today = now_dt.date()
        yesterday_noon = _ts_at(tz, today - datetime.timedelta(days=1), 12, 0, 0)
        _insert_message(db, tid, created_at=yesterday_noon, input_tokens=100, output_tokens=20,
                        account_id='acct-window')
        _insert_run(db, 'run-window', tid, created_at=yesterday_noon,
                    input_tokens=200, output_tokens=40, account_id='acct-window')

        # 位于“滚动 48h 窗口内、但早于自然日零点起点”的记录，按自然日口径必须排除。
        today_start = datetime.datetime(today.year, today.month, today.day, tzinfo=tz)
        natural_cutoff = (today_start - datetime.timedelta(days=1)).timestamp()
        rolling_cutoff = time.time() - 2 * 86400.0
        if rolling_cutoff < natural_cutoff:
            stale_ts = (rolling_cutoff + natural_cutoff) / 2.0
            _insert_message(db, tid, created_at=stale_ts, input_tokens=777, output_tokens=77,
                            account_id='acct-stale')

        # inherited 与 pc_imported 记录不得进入主统计或账号统计。
        stage = ('{"account_id":"acct-hidden","billing_provider_id":"prov-opt",'
                 '"billing_model":"gpt-5"}')
        with sqlite3.connect(str(db.db_path), timeout=10) as conn:
            conn.execute(
                "INSERT INTO messages(thread_id, role, engine, model, content, status, "
                "inherited, exit_id, input_tokens, cached_tokens, output_tokens, reasoning_tokens, "
                "cost_usd, stage_metrics_json, created_at) "
                "VALUES (?, 'assistant', 'codex', 'gpt-5', 'ok', 'done', 1, '', 500, 0, 50, 0, "
                "0.5, ?, ?)",
                (tid, stage, yesterday_noon),
            )
            conn.execute(
                "INSERT INTO messages(thread_id, role, engine, model, content, status, "
                "inherited, exit_id, input_tokens, cached_tokens, output_tokens, reasoning_tokens, "
                "cost_usd, stage_metrics_json, created_at) "
                "VALUES (?, 'assistant', 'codex', 'gpt-5', 'ok', 'done', 0, 'pc_imported', 600, 0, 60, 0, "
                "0.6, ?, ?)",
                (tid, stage, yesterday_noon),
            )
            conn.commit()

        analytics = db.query_usage_analytics(2)
        accounts = db.query_account_model_usage(2)
        assert analytics['totals']['turns'] == 2
        assert analytics['totals']['total_tokens'] == 360
        assert sum(row['calls'] for row in accounts) == analytics['totals']['turns']
        assert sum(row['total_tokens'] for row in accounts) == analytics['totals']['total_tokens']
        assert all(row['account_id'] != 'acct-hidden' for row in accounts)
        assert all(row['account_id'] != 'acct-stale' for row in accounts)
        daily_accounts = [row for day in analytics['daily'] for row in day['by_account']]
        assert sum(row['calls'] for row in daily_accounts) == analytics['totals']['turns']
        assert sum(row['total_tokens'] for row in daily_accounts) == analytics['totals']['total_tokens']
    finally:
        db.close()


def test_cross_process_incremental_refresh_matches_full_and_falls_back_on_delete(tmp_path, monkeypatch):
    """双实例跨进程写入走水位增量刷新且与冷启动全量一致，物理删除时自动回退全量。"""
    db_a = HubDatabase(tmp_path / 'cross-process.db')
    db_b = None
    try:
        now = time.time()
        tid = db_a.create_thread('跨进程增量')['id']
        _insert_message(db_a, tid, created_at=now - 3600, input_tokens=100, output_tokens=20,
                        account_id='acct-cross')
        _insert_run(db_a, 'run-cross-base', tid, created_at=now - 3500,
                    input_tokens=200, output_tokens=40, account_id='acct-cross')
        with sqlite3.connect(str(db_a.db_path), timeout=10) as conn:
            base_msg_id = int(conn.execute(
                'SELECT id FROM messages ORDER BY id LIMIT 1').fetchone()[0])

        # 实例 A 先预热 7 天与 30 天统计缓存。
        db_a.query_usage_analytics(7)
        db_a.query_usage_analytics(30)

        # 实例 B 模拟另一蓝绿槽或独立子代理进程，写入同一 SQLite 文件。
        db_b = HubDatabase(db_a.db_path, initialize=False)
        stream_tid = db_b.create_thread('跨进程流式')['id']
        streaming_msg = db_b.add_message(
            stream_tid, 'assistant', '', engine='codex', model='gpt-5',
            status='streaming')
        db_b.update_message_progress(
            streaming_msg['id'], thread_id=stream_tid,
            input_tokens=321, output_tokens=45, cost_usd=0.03)
        done_msg = db_b.add_message(
            stream_tid, 'assistant', '跨进程新消息', engine='agy', model='gemini-2.5-pro',
            status='done')
        db_b.update_message(
            done_msg['id'], input_tokens=150, output_tokens=30, cost_usd=0.02)
        # 更新既有消息 Token，模拟流式终态落账。
        db_b.update_message(
            base_msg_id, input_tokens=180, output_tokens=36, cost_usd=0.015)
        run = db_b.create_subagent_run(
            'run-cross-new', thread_id=stream_tid, message_id=streaming_msg['id'],
            harness='codex', model='gpt-5', task='跨进程子代理')
        db_b.update_subagent_run(
            run['id'], status='done', input_tokens=400, output_tokens=80,
            cost_usd=0.05, finished_at=time.time())

        # 全新冷实例按全量口径计算结果，作为逐字段对照基准。
        cold = HubDatabase(db_a.db_path, read_only=True, initialize=False)
        try:
            expected7 = cold.query_usage_analytics(7)
            expected30 = cold.query_usage_analytics(30)
        finally:
            cold.close()

        original_scan = db_module._usage_rows_all
        scans = []

        def counted_scan(conn):
            scans.append(1)
            return original_scan(conn)

        monkeypatch.setattr(db_module, '_usage_rows_all', counted_scan)
        scans.clear()
        warm7 = db_a.query_usage_analytics(7)
        warm30 = db_a.query_usage_analytics(30)
        assert scans == [], '跨进程增量刷新不应触发 _usage_rows_all 全表重扫'
        for warm, expected in ((warm7, expected7), (warm30, expected30)):
            for field in ('totals', 'daily', 'by_model', 'by_engine', 'by_account'):
                assert warm[field] == expected[field], f'跨进程增量字段 {field} 与全量不一致'

        # 物理删除消息导致表行数下降，必须自动回退全量重扫并保持口径一致。
        with sqlite3.connect(str(db_a.db_path), timeout=10) as conn:
            conn.execute('DELETE FROM messages WHERE id = ?', (streaming_msg['id'],))
            conn.commit()
        cold_deleted = HubDatabase(db_a.db_path, read_only=True, initialize=False)
        try:
            expected_deleted7 = cold_deleted.query_usage_analytics(7)
            expected_deleted30 = cold_deleted.query_usage_analytics(30)
        finally:
            cold_deleted.close()
        scans.clear()
        fallback7 = db_a.query_usage_analytics(7)
        fallback30 = db_a.query_usage_analytics(30)
        assert scans, '删除消息后应自动回退 _usage_rows_all 全量重扫'
        for warm, expected in ((fallback7, expected_deleted7), (fallback30, expected_deleted30)):
            for field in ('totals', 'daily', 'by_model', 'by_engine', 'by_account'):
                assert warm[field] == expected[field], f'删除回退字段 {field} 与全量不一致'
    finally:
        if db_b is not None:
            db_b.close()
        db_a.close()
