"""失败记录不纳入辅助统计用量，但保留诊断与任务卡详情。"""

import pytest

from modules import cli_powertools
from modules.cron_board_ops import build_subagent_board
from modules.db import HubDatabase
from modules.telemetry_core import estimate_turn_cost_usd


def test_cli_diagnostics_exclude_failed_usage_but_keep_failed_steps():
    rows = [
        {"status": "done", "input_tokens": 100, "cached_tokens": 20, "output_tokens": 10},
        {"status": "cancelled", "input_tokens": 200, "cached_tokens": 30, "output_tokens": 20},
        {"status": "interrupted", "input_tokens": 300, "cached_tokens": 40, "output_tokens": 30},
        {"status": "ERROR", "input_tokens": 900, "cached_tokens": 10, "output_tokens": 90,
         "quota_error": True},
        {"status": "FaIlEd", "input_tokens": 1000, "cached_tokens": 20, "output_tokens": 100,
         "model": "failed-only", "quota_error": True},
    ]
    for index, row in enumerate(rows, 1):
        row.update(engine="codex", model=row.get("model", "gpt-5.4"), turn_index=1)

    report = cli_powertools._build_report(steps=cli_powertools._finalize(rows))

    # 失败步骤与异常标签仍可用于排障，步骤总数也保持为诊断记录数。
    assert [step["status"] for step in report["steps"]] == [
        "done", "cancelled", "interrupted", "ERROR", "FaIlEd",
    ]
    assert report["anomalies_summary"]["quota_or_api_error"]["count"] == 2
    assert all("quota_or_api_error" in step["anomalies"] for step in report["steps"][-2:])
    assert report["totals"]["steps"] == 5
    assert report["totals"]["input_tokens"] == 600
    assert report["totals"]["cached_tokens"] == 90
    assert report["totals"]["output_tokens"] == 60

    expected_cost = sum(
        estimate_turn_cost_usd("codex", "gpt-5.4", row["input_tokens"],
                               row["cached_tokens"], row["output_tokens"])
        for row in rows[:3]
    )
    assert report["totals"]["cost_usd"] == pytest.approx(round(expected_cost, 6))
    assert len(report["model_summaries"]) == 1
    model = report["model_summaries"][0]
    assert model["calls"] == 3
    assert model["input_tokens"] == 600
    assert model["cached_tokens"] == 90
    assert model["output_tokens"] == 60
    assert model["cost_usd"] == pytest.approx(round(expected_cost, 6))


def test_board_excludes_failed_cost_but_keeps_failed_lane_cards(tmp_path):
    db = HubDatabase(tmp_path / "failed-usage-board.db")
    try:
        thread_id = db.create_thread()["id"]
        message_id = db.add_message(
            thread_id, "assistant", "board fixture", engine="codex", status="done",
        )["id"]
        costs = {
            "done": 0.1,
            "cancelled": 0.2,
            "interrupted": 0.3,
            "running": 0.4,
            "error": 0.5,
            "failed": 0.6,
            "ERROR": 0.7,
        }
        for index, (status, cost) in enumerate(costs.items()):
            run = db.create_subagent_run(
                f"sa_{index}", thread_id=thread_id, message_id=message_id,
                harness="codex", model="gpt-5.4", task=f"task-{status}",
            )
            db.update_subagent_run(run["id"], status=status, cost_usd=cost)

        board = build_subagent_board(db, thread_id)

        assert board["summary"]["total_cost_usd"] == pytest.approx(1.0)
        failed_cards = board["lanes"]["failed"]
        assert {card["status"] for card in failed_cards} == {
            "cancelled", "interrupted", "error", "failed", "ERROR",
        }
        assert {card["run_id"]: card["cost_usd"] for card in failed_cards} == {
            "sa_1": 0.2, "sa_2": 0.3, "sa_4": 0.5, "sa_5": 0.6, "sa_6": 0.7,
        }
        assert board["lanes"]["completed"][0]["cost_usd"] == 0.1
        assert board["lanes"]["running"][0]["cost_usd"] == 0.4
    finally:
        db.close()
