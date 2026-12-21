"""失败状态用量排除的端到端回归测试。"""
from __future__ import annotations

import datetime
import time

import pytest

from modules.db import HubDatabase
from modules.quota_forecast import (
    SAMPLE_SCHEMA_SETTING_KEY,
    SAMPLE_SCHEMA_VERSION,
    SAMPLE_SETTING_KEY,
    attach_quota_forecasts,
    clear_forecast_cache,
)


PROVIDER = "failed-usage-fixture"
MODEL = "failed-usage-model"


def _add_message(db, thread_id, status, *, tokens=True, cost=0.1, reported=True, content="ok"):
    msg = db.add_message(thread_id, "assistant", content, engine=PROVIDER, model=MODEL, status=status)
    fields = {"stage_metrics": {"usage_source": "reported" if reported else "estimated"}}
    if tokens:
        fields.update(input_tokens=100, cached_tokens=0, output_tokens=50, cost_usd=cost)
    db.update_message(msg["id"], **fields)
    return msg


def _add_run(db, thread_id, message_id, run_id, status, *, tokens=True, cost=0.4, content="ok"):
    run = db.create_subagent_run(
        run_id,
        thread_id=thread_id,
        message_id=message_id,
        harness=PROVIDER,
        model=MODEL,
        task="子代理任务",
    )
    fields = {"status": status, "content": content}
    if tokens:
        fields.update(input_tokens=200, cached_tokens=0, output_tokens=100, cost_usd=cost)
    db.update_subagent_run(run_id, **fields)
    return run


def _seed_matrix(db):
    thread = db.create_thread("失败用量矩阵", preferred_engine=PROVIDER, preferred_model=MODEL)
    tid = thread["id"]
    messages = [
        _add_message(db, tid, "done", cost=0.1),
        _add_message(db, tid, "cancelled", cost=0.2),
        _add_message(db, tid, "interrupted", cost=0.3),
        _add_message(db, tid, "error", cost=99.0),
        _add_message(db, tid, "ERROR", tokens=False, cost=0.0),
        _add_message(db, tid, "failed", cost=88.0),
    ]
    runs = [
        _add_run(db, tid, messages[0]["id"], "run-done", "done", cost=0.4),
        _add_run(db, tid, messages[0]["id"], "run-cancelled", "cancelled", cost=0.5),
        _add_run(db, tid, messages[0]["id"], "run-interrupted", "interrupted", cost=0.6),
        _add_run(db, tid, messages[0]["id"], "run-error", "error", cost=77.0),
        _add_run(db, tid, messages[0]["id"], "run-failed", "failed", cost=66.0),
        # 无 token/费用但含正文与工具估算贡献的失败子代理也必须排除。
        _add_run(
            db,
            tid,
            messages[0]["id"],
            "run-failed-legacy",
            "Failed",
            tokens=False,
            cost=0.0,
            content="这段失败回答不应产生任何估算 token",
        ),
    ]
    return thread, messages, runs


def _assert_matrix(db, thread, messages):
    # error/failed 只要实际产生 Token 或费用就照实计入，仅 0 Token 且 0 费用的纯启动失败排除。
    expected_tokens = 5 * 150 + 5 * 300
    expected_cost = pytest.approx(0.1 + 0.2 + 0.3 + 99.0 + 88.0
                                  + 0.4 + 0.5 + 0.6 + 77.0 + 66.0)

    analytics = db.query_usage_analytics(7)
    assert analytics["totals"]["turns"] == 10
    assert analytics["totals"]["total_tokens"] == expected_tokens
    assert analytics["totals"]["cost_usd"] == expected_cost
    assert analytics["all_time_by_engine"][PROVIDER]["turns"] == 10
    assert analytics["all_time_by_engine"][PROVIDER]["tokens"] == expected_tokens
    assert sum(day["tokens"] for day in analytics["daily"]) == expected_tokens
    assert all(model["tokens"] == expected_tokens for model in analytics["by_model"])

    window = db.query_window_usage(PROVIDER, time.time() - 60, time.time() + 60)
    assert (window["turns"], window["tokens"]) == (10, expected_tokens)
    assert window["cost_usd"] == expected_cost

    accounts = db.query_account_model_usage(0)
    assert len(accounts) == 1
    assert accounts[0]["calls"] == 10
    assert accounts[0]["total_tokens"] == expected_tokens
    assert accounts[0]["cost_usd"] == expected_cost
    assert accounts[0]["models"][0]["calls"] == 10

    spends = db.query_provider_spends_batch([
        {"provider_id": PROVIDER},
        {"provider_id": PROVIDER, "total_since": time.time() - 60},
    ])
    for spend in spends:
        assert spend["total_tokens"] == expected_tokens
        assert spend["total_cost_usd"] == expected_cost
        assert spend["total_budget_tokens"] == expected_tokens
        assert spend["total_budget_cost_usd"] == expected_cost
    assert db.query_provider_spend(PROVIDER)["total_tokens"] == expected_tokens

    detail = db.get_thread(thread["id"])
    assert detail["message_count"] == len(messages)
    assert detail["turn_count"] == 5
    assert detail["total_tokens"] == 5 * 150
    assert detail["main_tokens"] == 5 * 150
    assert detail["subagent_tokens"] == 5 * 300
    assert detail["subagent_count"] == 5
    assert detail["total_cost_usd"] == pytest.approx(0.1 + 0.2 + 0.3 + 99.0 + 88.0)
    assert detail["subagent_cost_usd"] == pytest.approx(0.4 + 0.5 + 0.6 + 77.0 + 66.0)
    listed = next(row for row in db.list_threads() if row["id"] == thread["id"])
    assert listed["message_count"] == len(messages)
    assert listed["total_tokens"] == 5 * 150
    assert listed["main_tokens"] == 5 * 150
    assert listed["subagent_tokens"] == 5 * 300
    assert listed["subagent_count"] == 5

    assert db.thread_reported_usage(thread["id"]) == {
        "turns": 5,
        "reported_turns": 5,
        "reported_tokens": 5 * 150,
    }
    assert db.compact_turn_counts(thread["id"], messages[0]["id"]) == (1, 4)


def test_message_and_subagent_failure_matrix_and_cold_parity(tmp_path):
    db = HubDatabase(tmp_path / "matrix.db")
    cold = None
    try:
        thread, messages, _ = _seed_matrix(db)
        _assert_matrix(db, thread, messages)

        cold = HubDatabase(db.db_path, read_only=True, initialize=False)
        _assert_matrix(cold, thread, messages)
        assert cold.query_usage_analytics(7) == db.query_usage_analytics(7)
        assert cold.query_account_model_usage(0) == db.query_account_model_usage(0)
        assert cold.query_provider_spend(PROVIDER) == db.query_provider_spend(PROVIDER)
    finally:
        if cold is not None:
            cold.close()
        db.close()


def test_incremental_failure_inserts_and_status_transitions_match_cold(tmp_path, monkeypatch):
    from modules import db as db_module

    db_path = tmp_path / "incremental.db"
    db = HubDatabase(db_path)
    cold = None
    try:
        thread = db.create_thread("增量失败排除", preferred_engine=PROVIDER, preferred_model=MODEL)
        tid = thread["id"]
        done = _add_message(db, tid, "done", cost=0.1)
        _add_run(db, tid, done["id"], "run-done", "done", cost=0.4)
        assert db.query_usage_analytics(7)["totals"]["turns"] == 2

        full_calls = [0]
        original_full = db_module._usage_rows_all

        def counted_full(conn):
            full_calls[0] += 1
            return original_full(conn)

        monkeypatch.setattr(db_module, "_usage_rows_all", counted_full)

        # 有有效消耗的 error/failed 照实计入，且走增量刷新不触发全历史重建。
        error_msg = _add_message(db, tid, "error", cost=100.0)
        _add_run(db, tid, done["id"], "run-error", "error", cost=100.0)
        assert full_calls[0] == 0
        result = db.query_usage_analytics(7)
        assert result["totals"]["turns"] == 4
        assert result["totals"]["total_tokens"] == 900
        assert full_calls[0] == 0

        # 0 Token 且 0 费用的纯启动失败（含带正文的失败子代理）不得计入，也不做文本估算。
        _add_message(db, tid, "error", tokens=False, cost=0.0)
        _add_run(db, tid, done["id"], "run-failed-legacy", "Failed", tokens=False, cost=0.0,
                 content="这段失败回答不应产生任何估算 token")
        assert db.query_usage_analytics(7)["totals"]["turns"] == 4
        assert db.query_usage_analytics(7)["totals"]["total_tokens"] == 900
        assert full_calls[0] == 0

        # 消息 done -> error：有 Token 仍计入，仅有效消耗为 0 时才会被排除。
        zero_msg = _add_message(db, tid, "done", tokens=False, cost=0.0)
        assert db.query_usage_analytics(7)["totals"]["turns"] == 5
        rev = db.usage_revision()
        db.update_message(zero_msg["id"], status="error")
        assert db.usage_revision() != rev
        assert db.query_usage_analytics(7)["totals"]["turns"] == 4

        rev = db.usage_revision()
        db.update_message(done["id"], status="error")
        assert db.usage_revision() != rev
        assert db.query_usage_analytics(7)["totals"]["turns"] == 4
        db.update_message(done["id"], status="done")

        # 子代理 done -> error：仅正文无 Token 的记录在失败态必须排除。
        zero_run = _add_run(db, tid, done["id"], "run-zero-done", "done", tokens=False,
                            cost=0.0, content="有正文但无用量")
        assert db.query_usage_analytics(7)["totals"]["turns"] == 5
        rev = db.usage_revision()
        db.update_subagent_run(zero_run["id"], status="error")
        assert db.usage_revision() != rev
        assert db.query_usage_analytics(7)["totals"]["turns"] == 4
        assert full_calls[0] == 0

        # error -> done 状态恢复后结果保持一致，且与冷启动一致。
        db.update_subagent_run(zero_run["id"], status="done")
        cold = HubDatabase(db_path, read_only=True, initialize=False)
        assert cold.query_usage_analytics(7) == db.query_usage_analytics(7)
        assert cold.query_account_model_usage(0) == db.query_account_model_usage(0)
        assert cold.query_provider_spend(PROVIDER) == db.query_provider_spend(PROVIDER)
    finally:
        if cold is not None:
            cold.close()
        db.close()


def test_repair_false_done_invalidates_usage_and_removes_failed_rows(tmp_path):
    db = HubDatabase(tmp_path / "repair.db")
    try:
        tid = db.create_thread("纠偏", preferred_engine="agy", preferred_model=MODEL)["id"]
        db.set_thread_run_state(tid, last_status="done", last_done_at=123.0)
        msg = db.add_message(
            tid,
            "assistant",
            "进度\n⚠ NOT_FOUND (code 404)",
            engine="agy",
            model=MODEL,
            status="done",
        )
        db.update_message(msg["id"], input_tokens=1000, output_tokens=500, cost_usd=9.0)
        run = db.create_subagent_run(
            "repair-run",
            thread_id=tid,
            message_id=msg["id"],
            harness="agy",
            model=MODEL,
            task="纠偏子代理",
        )
        db.update_subagent_run(
            run["id"],
            status="done",
            content="429 您的使用量已超出频率限制",
            input_tokens=2000,
            output_tokens=1000,
            cost_usd=8.0,
        )
        # 0 Token 的伪成功记录被纠偏为 error 后必须从用量统计中排除。
        zero = db.add_message(
            tid,
            "assistant",
            "429 您的使用量已超出频率限制",
            engine="agy",
            model=MODEL,
            status="done",
        )
        assert db.query_usage_analytics(7)["totals"]["turns"] == 3

        rev = db.usage_revision()
        assert db.repair_false_done_error_records() == {
            "messages": 2,
            "threads": 1,
            "subagent_runs": 1,
        }
        assert db.usage_revision() != rev
        # 已实际消耗 Token 的 error 记录照实计入，0 Token 的纯失败被排除。
        analytics = db.query_usage_analytics(7)
        assert analytics["totals"]["turns"] == 2
        assert analytics["totals"]["total_tokens"] == 4500
        assert analytics["totals"]["cost_usd"] == pytest.approx(17.0)
        accounts = db.query_account_model_usage(0)
        assert accounts[0]["calls"] == 2
        assert accounts[0]["total_tokens"] == 4500
        assert accounts[0]["cost_usd"] == pytest.approx(17.0)
        assert db.query_provider_spend("agy")["total_cost_usd"] == pytest.approx(17.0)
        assert db.repair_false_done_error_records() == {
            "messages": 0,
            "threads": 0,
            "subagent_runs": 0,
        }
    finally:
        db.close()


def test_live_progress_excludes_failed_usage_but_keeps_subagent_count(tmp_path):
    db = HubDatabase(tmp_path / "progress.db")
    try:
        tid = db.create_thread("实时进度失败排除")["id"]
        main = _add_message(db, tid, "error", cost=9.0)
        _add_run(db, tid, main["id"], "progress-done", "done", cost=0.4)
        _add_run(db, tid, main["id"], "progress-error", "error", cost=8.0)
        _add_run(db, tid, main["id"], "progress-failed", "failed", cost=7.0)
        # 0 Token 且 0 费用的纯启动失败不计入用量与子代理数量。
        _add_run(db, tid, main["id"], "progress-zero-failed", "failed",
                 tokens=False, cost=0.0, content="纯启动失败")

        summary = db.get_subagent_progress_summary(tid, main["id"])
        assert summary == {
            "subagent_tokens": 900,
            "subagent_cost_usd": pytest.approx(0.4 + 8.0 + 7.0),
            "subagent_count": 3,
            "subagent_running": 0,
        }
        progress = db.get_live_thread_progress_snapshots([tid])[tid]
        assert progress["main_tokens"] == 150
        assert progress["main_cost_usd"] == pytest.approx(9.0)
        assert progress["subagent_tokens"] == 900
        assert progress["subagent_cost_usd"] == pytest.approx(0.4 + 8.0 + 7.0)
        assert progress["subagent_count"] == 3
        assert progress["tokens"] == 1050
        assert progress["cost_usd"] == pytest.approx(9.0 + 0.4 + 8.0 + 7.0)
    finally:
        db.close()


def test_quota_forecast_excludes_failures_and_invalidates_legacy_samples(tmp_path):
    clear_forecast_cache()
    db = HubDatabase(tmp_path / "quota.db")
    try:
        tid = db.create_thread("配额", preferred_engine="agy", preferred_model="gemini-fixture")["id"]
        now = 1_796_226_000.0
        reset = now + 4 * 3600
        iso = datetime.datetime.fromtimestamp(reset, datetime.timezone.utc).isoformat().replace("+00:00", "Z")

        def insert(at, inputs, status, cost=1.0):
            msg = db.add_message(
                tid,
                "assistant",
                "ok",
                engine="agy",
                model="gemini-fixture",
                status=status,
            )
            db.update_message(msg["id"], input_tokens=inputs, output_tokens=0, cost_usd=cost)
            with db._connect() as conn:
                conn.execute("UPDATE messages SET created_at=? WHERE id=?", (at, msg["id"]))

        insert(now - 3600, 50_000_000, "done")
        insert(now - 60, 50_000_000, "done")
        insert(now + 3000, 1_000_000, "done")
        insert(now + 6000, 1_000_000, "done")
        # 有 Token 的 error/failed 计入窗口；0 Token 且 0 费用的纯启动失败排除。
        insert(now + 4500, 999_000_000, "error")
        insert(now + 5000, 999_000_000, "failed")
        insert(now + 5500, 0, "error", cost=0.0)
        insert(now + 5600, 0, "failed", cost=0.0)

        bucket = int(round(reset / 600.0) * 600)
        # 首次升级前遗留的旧样本若被复用，会走 delta；新口径必须整体丢弃。
        db.set_setting(SAMPLE_SETTING_KEY, {
            "agy:default:gemini:5h": [
                {"ts": now + 600, "pct": 10.0, "reset_bucket": bucket},
            ],
        })
        quota = {
            "engine": "agy",
            "name": "AGY (Gemini)",
            "logged_in": True,
            "updated_at": now + 7200,
            "windows": [{
                "label": "Gemini Models 5h",
                "window": "5h",
                "used_pct": 15.0,
                "reset_at_iso": iso,
            }],
        }
        enriched, _ = attach_quota_forecasts(db, [quota], now_ts=now + 7200)
        forecast = enriched[0]["forecasts"][0]
        assert forecast["method"] == "window"
        assert forecast["window_tokens"] == 2_100_000_000
        assert forecast["window_turns"] == 6
        assert forecast["sample_turns"] == 6

        saved = db.get_setting(SAMPLE_SETTING_KEY)
        assert saved["version"] == SAMPLE_SCHEMA_VERSION
        assert db.get_setting(SAMPLE_SCHEMA_SETTING_KEY) is True
    finally:
        db.close()
        clear_forecast_cache()
