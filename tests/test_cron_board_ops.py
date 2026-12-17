"""cron_board_ops 的中文描述、调度预览、自然语言解析与并行任务看板单测。

所有时间断言都基于固定基准时间戳，保证跨机器、跨时区运行结果一致。
"""

import datetime
from zoneinfo import ZoneInfo

import pytest

from modules.cron_board_ops import (
    CRON_PRESETS,
    build_subagent_board,
    describe_cron_zh,
    parse_natural_schedule_zh,
    preview_schedule_runs,
)
from modules.db import HubDatabase

TZ_NAME = "Asia/Shanghai"
TZ = ZoneInfo(TZ_NAME)


def _ts(day: int, hour: int, minute: int, second: int = 0) -> float:
    """构造 2026 年 1 月指定日期（上海时区）的时间戳。"""
    return datetime.datetime(2026, 1, day, hour, minute, second, tzinfo=TZ).timestamp()


# 2026-01-05（周一）08:07:30，作为所有预览与解析用例的固定基准
BASE_TS = _ts(5, 8, 7, 30)


# ---------------------------------------------------------------------------
# describe_cron_zh：常见模式与非法表达式
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("expr", "expected"),
    [
        ("*/15 * * * *", "每 15 分钟"),
        ("0 * * * *", "每小时整点"),
        ("5 * * * *", "每小时第 5 分"),
        ("15,45 * * * *", "每小时的第 15、45 分"),
        ("0 */2 * * *", "每 2 小时的第 00 分"),
        ("0 9 * * *", "每天 09:00"),
        ("30 18 * * 1-5", "工作日 18:30"),
        ("0 10 * * 0,6", "周末 10:00"),
        ("0 9 * * 1", "每周一 09:00"),
        ("15 8 * * 1,3,5", "每周一、周三、周五 08:15"),
        ("0 9 1 * *", "每月 1 号 09:00"),
        ("30 8 15 * *", "每月 15 号 08:30"),
    ],
)
def test_describe_cron_zh_covers_common_patterns(expr: str, expected: str) -> None:
    assert describe_cron_zh(expr) == expected


@pytest.mark.parametrize(
    ("expr", "fragment"),
    [
        ("* * * *", "5 段格式"),
        ("99 0 * * *", "分钟"),
        ("*/0 * * * *", "步长必须为正整数"),
        ("0 0 32 * *", "日期"),
    ],
)
def test_describe_cron_zh_rejects_invalid_expr(expr: str, fragment: str) -> None:
    with pytest.raises(ValueError, match=fragment):
        describe_cron_zh(expr)


def test_cron_presets_are_consistent_with_describer() -> None:
    assert len(CRON_PRESETS) == 8
    ids = [item["id"] for item in CRON_PRESETS]
    assert len(set(ids)) == len(ids)
    for preset in CRON_PRESETS:
        assert set(preset) == {"id", "label", "expr", "desc"}
        assert preset["desc"] == describe_cron_zh(preset["expr"])


# ---------------------------------------------------------------------------
# preview_schedule_runs：cron / interval / daily / once 四种模式
# ---------------------------------------------------------------------------


def test_preview_cron_mode_is_deterministic() -> None:
    result = preview_schedule_runs(
        "cron", cron_expr="*/15 * * * *", tz_name=TZ_NAME, count=3, now_ts=BASE_TS
    )

    assert result["ok"] is True
    assert result["schedule_kind"] == "cron"
    assert result["schedule_expr"] == "*/15 * * * *"
    assert result["human_desc"] == "每 15 分钟"
    assert result["timezone"] == TZ_NAME
    assert result["next_runs"] == [
        {"ts": _ts(5, 8, 15), "iso": "2026-01-05T08:15:00+08:00", "local_text": "2026-01-05 08:15 周一"},
        {"ts": _ts(5, 8, 30), "iso": "2026-01-05T08:30:00+08:00", "local_text": "2026-01-05 08:30 周一"},
        {"ts": _ts(5, 8, 45), "iso": "2026-01-05T08:45:00+08:00", "local_text": "2026-01-05 08:45 周一"},
    ]


def test_preview_interval_mode_advances_from_now() -> None:
    result = preview_schedule_runs(
        "interval", interval_minutes=30, tz_name=TZ_NAME, count=3, now_ts=BASE_TS
    )

    assert result["ok"] is True
    assert result["human_desc"] == "每 30 分钟（自当前时刻起算）"
    assert [run["ts"] for run in result["next_runs"]] == [
        _ts(5, 8, 37, 30),
        _ts(5, 9, 7, 30),
        _ts(5, 9, 37, 30),
    ]
    assert [run["local_text"] for run in result["next_runs"]] == [
        "2026-01-05 08:37 周一",
        "2026-01-05 09:07 周一",
        "2026-01-05 09:37 周一",
    ]


def test_preview_daily_mode_rolls_to_next_day() -> None:
    result = preview_schedule_runs(
        "daily", daily_time="9:00", tz_name=TZ_NAME, count=3, now_ts=BASE_TS
    )

    assert result["ok"] is True
    assert result["schedule_expr"] == "09:00"
    assert result["human_desc"] == "每天 09:00"
    assert result["next_runs"] == [
        {"ts": _ts(5, 9, 0), "iso": "2026-01-05T09:00:00+08:00", "local_text": "2026-01-05 09:00 周一"},
        {"ts": _ts(6, 9, 0), "iso": "2026-01-06T09:00:00+08:00", "local_text": "2026-01-06 09:00 周二"},
        {"ts": _ts(7, 9, 0), "iso": "2026-01-07T09:00:00+08:00", "local_text": "2026-01-07 09:00 周三"},
    ]


def test_preview_once_mode_returns_single_run() -> None:
    result = preview_schedule_runs(
        "once", run_at="+45m", tz_name=TZ_NAME, count=5, now_ts=BASE_TS
    )

    assert result["ok"] is True
    assert result["human_desc"] == "单次运行 · 2026-01-05 08:52 周一"
    assert result["next_runs"] == [
        {"ts": _ts(5, 8, 52, 30), "iso": "2026-01-05T08:52:30+08:00", "local_text": "2026-01-05 08:52 周一"}
    ]


@pytest.mark.parametrize(
    ("kwargs", "fragment"),
    [
        (dict(schedule_kind="cron", cron_expr="bad"), "5 段格式"),
        (dict(schedule_kind="cron", cron_expr="* * * * *", count=0), "预览次数必须在"),
        (dict(schedule_kind="cron", cron_expr="* * * * *", count=11), "预览次数必须在"),
        (dict(schedule_kind="hourly"), "不支持的调度类型"),
        (dict(schedule_kind="daily", daily_time="25:00"), "超出范围"),
        (dict(schedule_kind="interval", interval_minutes=3), "5~10080"),
        (dict(schedule_kind="once", run_at="+0m"), "1~10080"),
        (dict(schedule_kind="cron", cron_expr="* * * * *", tz_name="Mars/Olympus"), "无效的时区"),
    ],
)
def test_preview_invalid_input_returns_error_dict(kwargs: dict, fragment: str) -> None:
    result = preview_schedule_runs(now_ts=BASE_TS, **kwargs)
    assert result["ok"] is False
    assert fragment in result["error"]


@pytest.mark.parametrize("tz_name", [None, ""])
def test_cron_default_timezone_follows_hub_timezone_utc(monkeypatch, tz_name) -> None:
    monkeypatch.setenv("HUB_TIMEZONE", "UTC")
    base = datetime.datetime(2026, 1, 5, 0, 30, tzinfo=ZoneInfo("UTC")).timestamp()
    result = preview_schedule_runs("daily", daily_time="9:00", tz_name=tz_name, now_ts=base)
    assert result["ok"] is True
    assert result["timezone"] == "UTC"
    assert result["next_runs"][0]["local_text"] == "2026-01-05 09:00 周一"
    parsed = parse_natural_schedule_zh("明天上午10点", tz_name=tz_name, now_ts=base)
    assert parsed["ok"] is True and parsed["timezone"] == "UTC"
    assert parsed["next_runs"][0]["local_text"] == "2026-01-06 10:00 周二"


def test_cron_omitted_timezone_follows_hub_timezone_utc(monkeypatch) -> None:
    monkeypatch.setenv("HUB_TIMEZONE", "UTC")
    base = datetime.datetime(2026, 1, 5, 0, 30, tzinfo=ZoneInfo("UTC")).timestamp()
    result = preview_schedule_runs("daily", daily_time="9:00", now_ts=base)
    assert result["ok"] is True
    assert result["timezone"] == "UTC"
    assert result["next_runs"][0]["local_text"] == "2026-01-05 09:00 周一"
    parsed = parse_natural_schedule_zh("明天上午10点", now_ts=base)
    assert parsed["ok"] is True and parsed["timezone"] == "UTC"
    assert parsed["next_runs"][0]["local_text"] == "2026-01-06 10:00 周二"


def test_cron_default_timezone_invalid_env_falls_back_to_shanghai(monkeypatch) -> None:
    monkeypatch.setenv("HUB_TIMEZONE", "Mars/Olympus")
    result = preview_schedule_runs("daily", daily_time="9:00", tz_name=None, now_ts=BASE_TS)
    assert result["ok"] is True
    assert result["timezone"] == TZ_NAME
    assert result["next_runs"][0]["local_text"] == "2026-01-05 09:00 周一"


# ---------------------------------------------------------------------------
# parse_natural_schedule_zh：中文自然语言表达
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "pattern", "schedule_kind", "schedule_expr", "first_local"),
    [
        ("每15分钟", "interval", "interval", "15", "2026-01-05 08:22 周一"),
        ("每2小时", "interval", "interval", "120", "2026-01-05 10:07 周一"),
        ("每天9点", "daily", "daily", "09:00", "2026-01-05 09:00 周一"),
        ("每天早上8:30", "daily", "daily", "08:30", "2026-01-05 08:30 周一"),
        ("工作日9点", "workday", "cron", "0 9 * * 1-5", "2026-01-05 09:00 周一"),
        ("周一到周五18:30", "workday", "cron", "30 18 * * 1-5", "2026-01-05 18:30 周一"),
        ("周末10点", "weekend", "cron", "0 10 * * 0,6", "2026-01-10 10:00 周六"),
        ("每周一上午9点", "weekly", "cron", "0 9 * * 1", "2026-01-05 09:00 周一"),
        ("每周五17点半", "weekly", "cron", "30 17 * * 5", "2026-01-09 17:30 周五"),
        ("每月1号09:00", "monthly", "cron", "0 9 1 * *", "2026-02-01 09:00 周日"),
        ("30分钟后", "once_relative", "once", "+30m", "2026-01-05 08:37 周一"),
        ("2小时后", "once_relative", "once", "+120m", "2026-01-05 10:07 周一"),
    ],
)
def test_parse_natural_schedule_zh_common_texts(
    text: str, pattern: str, schedule_kind: str, schedule_expr: str, first_local: str
) -> None:
    result = parse_natural_schedule_zh(text, tz_name=TZ_NAME, now_ts=BASE_TS)

    assert result["ok"] is True
    assert result["text"] == text
    assert result["pattern"] == pattern
    assert result["schedule_kind"] == schedule_kind
    assert result["schedule_expr"] == schedule_expr
    assert result["timezone"] == TZ_NAME
    assert result["next_runs"][0]["local_text"] == first_local


def test_parse_natural_schedule_zh_tomorrow_clock() -> None:
    result = parse_natural_schedule_zh("明天上午10点", tz_name=TZ_NAME, now_ts=BASE_TS)

    expected = str(int(_ts(6, 10, 0)))
    assert result["ok"] is True
    assert result["pattern"] == "once_tomorrow"
    assert result["schedule_expr"] == expected
    assert result["human_desc"] == "单次运行 · 2026-01-06 10:00 周二"
    assert len(result["next_runs"]) == 1


@pytest.mark.parametrize(
    ("text", "fragment"),
    [
        ("", "调度描述不能为空"),
        ("   ", "调度描述不能为空"),
        ("随便安排一下", "未识别的调度表达"),
        ("每0分钟", "重复周期的数值必须为正整数"),
        ("每月32号9点", "每月日期必须在 1~31 号之间"),
    ],
)
def test_parse_natural_schedule_zh_rejects_invalid_text(text: str, fragment: str) -> None:
    result = parse_natural_schedule_zh(text, now_ts=BASE_TS)
    assert result["ok"] is False
    assert fragment in result["error"]


# ---------------------------------------------------------------------------
# build_subagent_board：summary 计数、泳道分组与 children 嵌套
# ---------------------------------------------------------------------------


def _create_board_fixture(db: HubDatabase) -> str:
    """写入一份覆盖主任务、并行任务、早停回交与孙任务的看板数据。"""
    thread_id = db.create_thread()["id"]
    message = db.add_message(thread_id, role="user", content="查看子代理任务看板")
    common = dict(thread_id=thread_id, message_id=message["id"], harness="codex", model="deepseek", effort="high")

    root = db.create_subagent_run("sa_a_main", task="主任务：梳理整体改造", **common)
    child = db.create_subagent_run(
        "sa_b_child", parent_run_id=root["id"], depth=2, task="子任务：调整调度配置", **common
    )
    grandchild = db.create_subagent_run(
        "sa_c_grand", parent_run_id=child["id"], depth=3, task="孙任务：补充回归验证", **common
    )
    parallel = db.create_subagent_run("sa_d_parallel", task="并行任务：整理说明文档", **common)
    failed = db.create_subagent_run("sa_e_error", task="失败任务：外部依赖不可用", **common)
    cancelled = db.create_subagent_run("sa_f_cancel", task="取消任务：需求临时撤下", **common)

    db.update_subagent_run(
        root["id"],
        status="done",
        changed_files=["modules/cron_board_ops.py", "tests/test_cron_board_ops.py"],
        duration_ms=1200,
        cost_usd=0.02,
    )
    db.update_subagent_run(
        child["id"],
        status="done",
        stage_metrics={"replan": {"needed": True, "reason": "接口签名与预期不符"}},
        changed_files=["modules/proactive_dots.py"],
        duration_ms=600,
        cost_usd=0.01,
    )
    db.update_subagent_run(grandchild["id"], status="running", duration_ms=200, cost_usd=0.004)
    db.update_subagent_run(parallel["id"], status="running", duration_ms=300, cost_usd=0.005)
    db.update_subagent_run(
        failed["id"], status="error", error_text="依赖服务不可用", duration_ms=400, cost_usd=0.002
    )
    db.update_subagent_run(cancelled["id"], status="cancelled", duration_ms=50, cost_usd=0.001)
    return thread_id


def test_build_subagent_board_summary_lanes_and_children(tmp_path) -> None:
    db = HubDatabase(tmp_path / "hub.db")
    try:
        thread_id = _create_board_fixture(db)
        board = build_subagent_board(db, thread_id, limit=50)

        assert board["ok"] is True
        assert board["thread_id"] == thread_id
        assert board["summary"] == {
            "total": 6,
            "running": 2,
            "done": 2,
            "failed": 2,
            "handed_back": 1,
            "total_changed_files": 3,
            "total_duration_ms": 2750,
            "total_cost_usd": 0.040,
        }

        assert list(board["lanes"]) == ["running", "needs_review", "completed", "failed"]
        lane_ids = {
            lane: [card["run_id"] for card in cards] for lane, cards in board["lanes"].items()
        }
        assert lane_ids["running"] == ["sa_c_grand", "sa_d_parallel"]
        assert lane_ids["needs_review"] == ["sa_b_child"]
        assert lane_ids["completed"] == ["sa_a_main"]
        assert lane_ids["failed"] == ["sa_e_error", "sa_f_cancel"]
        failed_cards = board["lanes"]["failed"]
        assert [card["status"] for card in failed_cards] == ["error", "cancelled"]
        assert [card["cost_usd"] for card in failed_cards] == [0.002, 0.001]

        all_cards = [card for cards in board["lanes"].values() for card in cards]
        assert sorted(card["seq_no"] for card in all_cards) == list(range(1, 7))

        root_card = board["lanes"]["completed"][0]
        assert root_card["progress_text"] == "已变更 2 个文件：cron_board_ops.py、test_cron_board_ops.py"
        assert [child["run_id"] for child in root_card["children"]] == ["sa_b_child"]

        child_card = root_card["children"][0]
        assert child_card["lane"] == "needs_review"
        assert child_card["replan_needed"] is True
        assert child_card["progress_text"] == "已早停回交主审：接口签名与预期不符"
        assert [grandchild["run_id"] for grandchild in child_card["children"]] == ["sa_c_grand"]

        running_card = board["lanes"]["running"][1]
        assert running_card["run_id"] == "sa_d_parallel"
        assert running_card["progress_text"] == "正在启动并读取任务…"
        assert board["lanes"]["failed"][0]["progress_text"] == "依赖服务不可用"
        assert board["lanes"]["failed"][1]["progress_text"] == "执行失败"
    finally:
        db.close()


def test_build_subagent_board_rejects_bad_args_and_unknown_thread(tmp_path) -> None:
    db = HubDatabase(tmp_path / "hub.db")
    try:
        with pytest.raises(ValueError, match="thread_id 不能为空"):
            build_subagent_board(db, "   ")
        with pytest.raises(ValueError, match="limit 必须为正整数"):
            build_subagent_board(db, "thread-x", limit=0)

        empty = build_subagent_board(db, "thread-x")
        assert empty["ok"] is True
        assert empty["summary"] == {
            "total": 0,
            "running": 0,
            "done": 0,
            "failed": 0,
            "handed_back": 0,
            "total_changed_files": 0,
            "total_duration_ms": 0,
            "total_cost_usd": 0.0,
        }
        assert all(cards == [] for cards in empty["lanes"].values())
    finally:
        db.close()
