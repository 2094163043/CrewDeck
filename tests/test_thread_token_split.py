"""对话级主模型 / 子代理 Token 与费用拆分聚合回归测试。"""
from __future__ import annotations

import pytest

from modules import http_routes
from modules.db import HubDatabase


PROVIDER = "split-fixture"
MODEL = "split-model"


def _add_message(db, thread_id, status="done", *, input_tokens=100, output_tokens=50, cost_usd=0.1):
    msg = db.add_message(thread_id, "assistant", "ok", engine=PROVIDER, model=MODEL, status=status)
    db.update_message(msg["id"], input_tokens=input_tokens, cached_tokens=0,
                      output_tokens=output_tokens, cost_usd=cost_usd)
    return msg


def _add_run(db, thread_id, message_id, run_id, status, *, input_tokens=200, output_tokens=100,
             cost_usd=0.4):
    run = db.create_subagent_run(
        run_id,
        thread_id=thread_id,
        message_id=message_id,
        harness=PROVIDER,
        model=MODEL,
        task="子代理任务",
    )
    fields = {"status": status}
    if input_tokens or output_tokens:
        fields.update(input_tokens=input_tokens, cached_tokens=0, output_tokens=output_tokens)
    if cost_usd:
        fields.update(cost_usd=cost_usd)
    db.update_subagent_run(run_id, **fields)
    return run


def test_thread_token_split_counts_effective_failed_usage(tmp_path):
    db = HubDatabase(tmp_path / "split.db")
    try:
        thread = db.create_thread("主/子拆分", preferred_engine=PROVIDER, preferred_model=MODEL)
        tid = thread["id"]
        done = _add_message(db, tid, "done", input_tokens=100, output_tokens=50, cost_usd=0.1)
        _add_message(db, tid, "cancelled", input_tokens=30, output_tokens=20, cost_usd=0.2)
        # 有 Token 的失败主消息照实计入主模型口径，0 消耗纯启动失败排除。
        _add_message(db, tid, "error", input_tokens=999, output_tokens=999, cost_usd=99.0)
        _add_message(db, tid, "failed", input_tokens=888, output_tokens=888, cost_usd=88.0)
        _add_message(db, tid, "error", input_tokens=0, output_tokens=0, cost_usd=0.0)

        _add_run(db, tid, done["id"], "split-ok", "done", input_tokens=200, output_tokens=100, cost_usd=0.4)
        _add_run(db, tid, done["id"], "split-running", "running", input_tokens=10, output_tokens=5, cost_usd=0.02)
        _add_run(db, tid, done["id"], "split-zero", "done", input_tokens=0, output_tokens=0, cost_usd=0.0)
        _add_run(db, tid, done["id"], "split-error", "error", input_tokens=700, output_tokens=300, cost_usd=7.0)
        _add_run(db, tid, done["id"], "split-failed", "Failed", input_tokens=800, output_tokens=400, cost_usd=8.0)
        _add_run(db, tid, done["id"], "split-zero-failed", "error", input_tokens=0, output_tokens=0, cost_usd=0.0)

        expected_main_tokens = 150 + 50 + 1998 + 1776
        expected_main_cost = pytest.approx(0.1 + 0.2 + 99.0 + 88.0)
        expected_sub_tokens = 300 + 15 + 1000 + 1200
        expected_sub_cost = pytest.approx(0.4 + 0.02 + 7.0 + 8.0)
        # 有 token 或费用（含有效失败）计入有效子代理数量，0 消耗排除。
        expected_sub_count = 4

        detail = db.get_thread(tid)
        assert detail["main_tokens"] == expected_main_tokens
        assert detail["total_tokens"] == expected_main_tokens
        assert detail["subagent_tokens"] == expected_sub_tokens
        assert detail["subagent_count"] == expected_sub_count
        assert detail["main_cost_usd"] == expected_main_cost
        assert detail["total_cost_usd"] == expected_main_cost
        assert detail["subagent_cost_usd"] == expected_sub_cost

        listed = next(row for row in db.list_threads() if row["id"] == tid)
        assert listed["main_tokens"] == expected_main_tokens
        assert listed["total_tokens"] == expected_main_tokens
        assert listed["subagent_tokens"] == expected_sub_tokens
        assert listed["subagent_count"] == expected_sub_count
        assert listed["main_cost_usd"] == expected_main_cost
        assert listed["subagent_cost_usd"] == expected_sub_cost
    finally:
        db.close()


def test_thread_token_split_without_subagents_is_zero(tmp_path):
    db = HubDatabase(tmp_path / "no-sub.db")
    try:
        tid = db.create_thread("无子代理")["id"]
        _add_message(db, tid, "done", input_tokens=40, output_tokens=10, cost_usd=0.05)

        for record in (db.get_thread(tid), next(r for r in db.list_threads() if r["id"] == tid)):
            assert record["main_tokens"] == 50
            assert record["total_tokens"] == 50
            assert record["subagent_tokens"] == 0
            assert record["subagent_count"] == 0
            assert record["main_cost_usd"] == pytest.approx(0.05)
            assert record["subagent_cost_usd"] == 0.0
    finally:
        db.close()


def test_subagent_usage_and_terminal_status_advance_list_revision(tmp_path):
    db = HubDatabase(tmp_path / "revision.db")
    try:
        tid = db.create_thread("列表版本")["id"]
        msg = _add_message(db, tid)
        run = db.create_subagent_run(thread_id=tid, message_id=msg["id"], harness=PROVIDER, model=MODEL)
        base = db.list_revision()

        # 非零 token/cost 写入应推进列表版本。
        db.update_subagent_run(run["id"], input_tokens=30, output_tokens=10, cost_usd=0.03)
        after_usage = db.list_revision()
        assert after_usage != base

        # 纯心跳（token/cost/status 均未变化）不得误触发列表版本推进。
        db.update_subagent_run(run["id"], duration_ms=1500, stage_metrics={"note": "heartbeat"})
        assert db.list_revision() == after_usage
        db.update_subagent_run(run["id"], input_tokens=30, output_tokens=10, cost_usd=0.03)
        assert db.list_revision() == after_usage

        # 状态进入终态同样推进列表版本。
        db.update_subagent_run(run["id"], status="done")
        after_terminal = db.list_revision()
        assert after_terminal != after_usage

        # 再次纯心跳仍保持稳定。
        db.update_subagent_run(run["id"], duration_ms=2000)
        assert db.list_revision() == after_terminal
    finally:
        db.close()


def test_threads_snapshot_version_and_sidebar_slim_keep_split_fields():
    thread = {
        "id": "t1",
        "main_tokens": 150,
        "subagent_tokens": 300,
        "subagent_count": 2,
        "main_cost_usd": 0.3,
        "subagent_cost_usd": 0.42,
    }
    version_before = http_routes._threads_snapshot_version([thread], [])
    for key, value in (
        ("main_tokens", 151),
        ("subagent_tokens", 301),
        ("subagent_count", 3),
        ("main_cost_usd", 0.31),
        ("subagent_cost_usd", 0.43),
    ):
        changed = dict(thread, **{key: value})
        assert http_routes._threads_snapshot_version([changed], []) != version_before

    slim = http_routes._slim_sidebar_thread(dict(thread))
    for key, value in (
        ("main_tokens", 150),
        ("subagent_tokens", 300),
        ("subagent_count", 2),
        ("main_cost_usd", 0.3),
        ("subagent_cost_usd", 0.42),
    ):
        assert slim[key] == value


def test_thread_queries_use_subagent_runs_index(tmp_path):
    db = HubDatabase(tmp_path / "plan.db")
    try:
        with db._connect() as conn:
            list_plan = [str(row["detail"]) for row in conn.execute(
                "EXPLAIN QUERY PLAN " + db._thread_list_query, (100,))]
            thread_plan = [str(row["detail"]) for row in conn.execute(
                "EXPLAIN QUERY PLAN " + db._thread_query + " WHERE t.id = ?", ("missing",))]
        for plan in (list_plan, thread_plan):
            joined = "\n".join(plan)
            # W1 新增 idx_subagent_runs_thread_status 后查询计划可优先选用该线程状态索引。
            assert ("idx_subagent_runs_thread_status" in joined
                    or "idx_subagent_runs_msg" in joined), joined
            assert "SEARCH TABLE subagent_runs" in joined, joined
            assert "SCAN TABLE subagent_runs" not in joined, joined
            assert "SCAN subagent_runs" not in joined, joined
    finally:
        db.close()
