"""子代理跨进程提问中继（subagent_questions）单测：落盘中继、等待取消与 UI 兼容载荷。"""

from __future__ import annotations

import asyncio
import time
from typing import Any

import pytest

from modules import subagent_questions


# ============================================================================
# 二、subagent_questions：跨进程提问中继队列
# ============================================================================


def _make_question(**overrides: Any) -> dict:
    """构造一条标准子代理问题。"""
    question = {
        "id": "q1",
        "header": "部署环境",
        "question": "本次巡检结果部署到哪个环境？",
        "options": ["dev", "prod"],
    }
    question.update(overrides)
    return question


def test_saq_create_get_and_answer_flow(tmp_path) -> None:
    """创建、查询、回答与重复回答报错的完整闭环。"""
    record = subagent_questions.create_subagent_question(
        "thread-1", "run-42", [_make_question()],
        run_label="巡检子代理", engine="agy", timeout_sec=120, base_dir=tmp_path,
    )
    assert record["id"].startswith("saq_")
    assert record["status"] == "pending"
    assert record["parent_thread_id"] == "thread-1"
    assert record["run_id"] == "run-42"
    assert record["engine"] == "agy"
    assert record["answer_payload"] is None and record["answered_at"] is None
    assert record["expires_at"] == pytest.approx(record["created_at"] + 120.0)

    # 查询：落盘内容与内存记录一致
    loaded = subagent_questions.get_subagent_question(record["id"], base_dir=tmp_path)
    assert loaded is not None
    assert loaded["id"] == record["id"]
    assert loaded["questions"] == record["questions"]

    # 回答
    answered = subagent_questions.answer_subagent_question(
        record["id"], "submit",
        {"q1": {"selected": ["prod"], "other_text": ""}},
        note="请尽快", base_dir=tmp_path,
    )
    assert answered["status"] == "answered"
    assert answered["answer_payload"]["action"] == "submit"
    assert answered["answer_payload"]["answers"]["q1"]["selected"] == ["prod"]
    assert answered["answer_payload"]["note"] == "请尽快"
    assert answered["answered_at"] is not None

    # 重复回答必须报错
    with pytest.raises(ValueError, match="该子代理提问已过期或已处理"):
        subagent_questions.answer_subagent_question(record["id"], "submit", {}, base_dir=tmp_path)

    # 非法 qid 与不存在的记录
    assert subagent_questions.get_subagent_question("../evil", base_dir=tmp_path) is None
    with pytest.raises(ValueError, match="未找到"):
        subagent_questions.answer_subagent_question("saq_missing", base_dir=tmp_path)


def test_saq_list_pending_filters_and_marks_expired(tmp_path) -> None:
    """待回答列表按父线程过滤，并把到期项落盘标记为 expired 后剔除。"""
    a = subagent_questions.create_subagent_question(
        "thread-1", "run-1", [_make_question()], timeout_sec=60, base_dir=tmp_path,
    )
    # timeout_sec=0 → 创建即到期
    b = subagent_questions.create_subagent_question(
        "thread-1", "run-2", [_make_question()], timeout_sec=0, base_dir=tmp_path,
    )
    c = subagent_questions.create_subagent_question(
        "thread-2", "run-3", [_make_question()], timeout_sec=60, base_dir=tmp_path,
    )

    # 全量：只剩 a 与 c（b 已到期并被标记）
    all_pending = subagent_questions.list_pending_subagent_questions(base_dir=tmp_path)
    assert {r["id"] for r in all_pending} == {a["id"], c["id"]}
    assert all(r["status"] == "pending" for r in all_pending)

    # b 被落盘标记为 expired
    expired = subagent_questions.get_subagent_question(b["id"], base_dir=tmp_path)
    assert expired is not None and expired["status"] == "expired"

    # 按父线程过滤
    only_thread1 = subagent_questions.list_pending_subagent_questions("thread-1", base_dir=tmp_path)
    assert [r["id"] for r in only_thread1] == [a["id"]]
    only_thread2 = subagent_questions.list_pending_subagent_questions("thread-2", base_dir=tmp_path)
    assert [r["id"] for r in only_thread2] == [c["id"]]


def test_saq_async_wait_wakes_on_answer(tmp_path) -> None:
    """并发回答唤醒：等待中的协程在另一任务写入回答后立即拿到结果。"""
    record = subagent_questions.create_subagent_question(
        "thread-1", "run-7", [_make_question()], timeout_sec=30, base_dir=tmp_path,
    )

    async def _answer_later(qid: str) -> None:
        await asyncio.sleep(0.1)
        subagent_questions.answer_subagent_question(
            qid, "submit", {"q1": {"selected": ["prod"]}}, note="确认", base_dir=tmp_path,
        )

    async def _scenario() -> dict:
        waiter = asyncio.create_task(
            subagent_questions.async_wait_for_subagent_answer(
                record["id"], timeout_sec=10, poll_interval=0.05, base_dir=tmp_path,
            )
        )
        answerer = asyncio.create_task(_answer_later(record["id"]))
        result = await asyncio.wait_for(waiter, timeout=5)
        await answerer
        return result

    result = asyncio.run(_scenario())
    assert result["action"] == "submit"
    assert result["answers"]["q1"]["selected"] == ["prod"]
    assert result["note"] == "确认"
    final = subagent_questions.get_subagent_question(record["id"], base_dir=tmp_path)
    assert final is not None and final["status"] == "answered"


def test_saq_sync_wait_timeout_marks_expired(tmp_path) -> None:
    """同步等待超时：返回 timeout 结果并把记录标记为 expired。"""
    record = subagent_questions.create_subagent_question(
        "thread-1", "run-8", [_make_question()], timeout_sec=60, base_dir=tmp_path,
    )
    result = subagent_questions.wait_for_subagent_answer(
        record["id"], timeout_sec=0.3, poll_interval=0.05, base_dir=tmp_path,
    )
    assert result == {"action": "timeout", "answers": {}}
    final = subagent_questions.get_subagent_question(record["id"], base_dir=tmp_path)
    assert final is not None and final["status"] == "expired"


def test_saq_async_wait_timeout_and_answered_record(tmp_path) -> None:
    """异步等待超时同样标记过期；已回答记录立即返回不再等待。"""
    record = subagent_questions.create_subagent_question(
        "thread-1", "run-9", [_make_question()], timeout_sec=60, base_dir=tmp_path,
    )
    result = asyncio.run(
        subagent_questions.async_wait_for_subagent_answer(
            record["id"], timeout_sec=0.2, poll_interval=0.05, base_dir=tmp_path,
        )
    )
    assert result == {"action": "timeout", "answers": {}}
    assert subagent_questions.get_subagent_question(record["id"], base_dir=tmp_path)["status"] == "expired"

    # 已回答记录：wait 立即返回答案
    rec2 = subagent_questions.create_subagent_question(
        "thread-1", "run-10", [_make_question()], timeout_sec=60, base_dir=tmp_path,
    )
    subagent_questions.answer_subagent_question(rec2["id"], "skip", None, note="跳过", base_dir=tmp_path)
    result2 = subagent_questions.wait_for_subagent_answer(
        rec2["id"], timeout_sec=5, poll_interval=0.05, base_dir=tmp_path,
    )
    assert result2["action"] == "skip"
    assert result2["note"] == "跳过"


def test_saq_cancel_and_waiter_cancel_check(tmp_path) -> None:
    """cancel_check 协作取消与 cancel_subagent_question 幂等取消。"""
    record = subagent_questions.create_subagent_question(
        "thread-1", "run-11", [_make_question()], timeout_sec=60, base_dir=tmp_path,
    )
    result = subagent_questions.wait_for_subagent_answer(
        record["id"], timeout_sec=5, poll_interval=0.05,
        cancel_check=lambda: True, base_dir=tmp_path,
    )
    assert result["action"] == "cancelled"
    assert subagent_questions.get_subagent_question(record["id"], base_dir=tmp_path)["status"] == "cancelled"

    # 直接取消接口
    rec2 = subagent_questions.create_subagent_question(
        "thread-1", "run-12", [_make_question()], timeout_sec=60, base_dir=tmp_path,
    )
    cancelled = subagent_questions.cancel_subagent_question(rec2["id"], reason="不再需要", base_dir=tmp_path)
    assert cancelled is not None and cancelled["status"] == "cancelled"
    assert cancelled["answer_payload"]["note"] == "不再需要"
    # 对非 pending 记录重复取消是幂等的
    again = subagent_questions.cancel_subagent_question(rec2["id"], base_dir=tmp_path)
    assert again is not None and again["status"] == "cancelled"
    assert again["answer_payload"]["note"] == "不再需要"
    # 不存在的记录返回 None
    assert subagent_questions.cancel_subagent_question("saq_missing", base_dir=tmp_path) is None


def test_saq_cleanup_expired_records(tmp_path) -> None:
    """过期清理只删除超过保留时长的已终结记录，pending 与新记录保留。"""
    old = subagent_questions.create_subagent_question(
        "thread-1", "run-old", [_make_question()], timeout_sec=0, base_dir=tmp_path,
    )
    # 把旧记录时间戳调老，超过 1 小时保留期
    stale = subagent_questions.get_subagent_question(old["id"], base_dir=tmp_path)
    assert stale is not None
    stale["created_at"] = time.time() - 7200
    stale["expires_at"] = time.time() - 7200
    subagent_questions._atomic_write_json(tmp_path / f"{old['id']}.json", stale)

    fresh_answered = subagent_questions.create_subagent_question(
        "thread-1", "run-new", [_make_question()], timeout_sec=60, base_dir=tmp_path,
    )
    subagent_questions.answer_subagent_question(fresh_answered["id"], "submit", {}, base_dir=tmp_path)
    still_pending = subagent_questions.create_subagent_question(
        "thread-1", "run-live", [_make_question()], timeout_sec=600, base_dir=tmp_path,
    )

    removed = subagent_questions.cleanup_expired_questions(max_age_sec=3600, base_dir=tmp_path)
    assert removed == 1
    assert subagent_questions.get_subagent_question(old["id"], base_dir=tmp_path) is None
    assert subagent_questions.get_subagent_question(fresh_answered["id"], base_dir=tmp_path) is not None
    assert subagent_questions.get_subagent_question(still_pending["id"], base_dir=tmp_path) is not None
    # 二次清理无更多可删项
    assert subagent_questions.cleanup_expired_questions(max_age_sec=3600, base_dir=tmp_path) == 0


def test_saq_format_question_for_thread_ui(tmp_path) -> None:
    """UI 兼容 payload 保留 mode='live'、source='subagent'、source_run_id、source_label。"""
    record = subagent_questions.create_subagent_question(
        "thread-9", "run-99",
        [_make_question(id="env", options=["dev", "prod"])],
        run_label="每日巡检", engine="codex", timeout_sec=120, base_dir=tmp_path,
    )
    payload = subagent_questions.format_question_for_thread_ui(record)
    assert payload["id"] == record["id"]
    assert payload["mode"] == "live"
    assert payload["source"] == "subagent"
    assert payload["source_run_id"] == "run-99"
    assert payload["source_label"] == "每日巡检"
    assert payload["parent_thread_id"] == "thread-9"
    assert payload["engine"] == "codex"
    assert payload["allow_skip"] is True
    assert payload["title"].startswith("[子代理]")
    question = payload["questions"][0]
    assert question["id"] == "env"
    assert question["input_kind"] == "choice"
    assert [opt["label"] for opt in question["options"]] == ["dev", "prod"]
    assert question["options"][0]["value"] == "dev"

    # 纯文本问题降级为 text 输入
    text_record = subagent_questions.create_subagent_question(
        "thread-9", "run-100", [{"id": "memo", "question": "补充说明"}], base_dir=tmp_path,
    )
    text_payload = subagent_questions.format_question_for_thread_ui(text_record)
    assert text_payload["questions"][0]["input_kind"] == "text"
    assert text_payload["questions"][0]["options"] == []


def test_saq_default_base_dir_follows_app_root(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    """默认落盘目录动态读取 config.APP_ROOT（遵循 HUB_APP_ROOT）。"""
    from modules import config as hub_config

    alt_root = tmp_path / "alt-root"
    monkeypatch.setattr(hub_config, "APP_ROOT", alt_root)
    expected = alt_root / "runtime" / "subagent_questions"
    assert subagent_questions.default_base_dir() == expected
    record = subagent_questions.create_subagent_question(
        "t", "r", [_make_question()], base_dir=None,
    )
    assert (expected / f"{record['id']}.json").exists()
    assert subagent_questions.get_subagent_question(record["id"], base_dir=None) is not None


