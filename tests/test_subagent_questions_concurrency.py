from __future__ import annotations

import asyncio
import multiprocessing as mp
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest

from modules import subagent_questions as saq


def _question(**overrides: Any) -> dict:
    value = {
        "id": "q1",
        "header": "环境",
        "question": "请选择部署环境",
        "options": ["dev", "prod"],
    }
    value.update(overrides)
    return value


def _create(tmp_path: Path, **overrides: Any) -> dict:
    kwargs = {
        "parent_thread_id": "thread-1",
        "run_id": "run-1",
        "questions": [_question()],
        "timeout_sec": 60,
        "base_dir": tmp_path,
    }
    kwargs.update(overrides)
    return saq.create_subagent_question(**kwargs)


def _process_answer_worker(
    qid: str,
    base_dir: str,
    token: str,
    start_event: Any,
    result_queue: Any,
) -> None:
    """多进程并发回答 worker；只把可序列化结果放回队列。"""
    try:
        start_event.wait(10)
        record = saq.answer_subagent_question(
            qid,
            "submit",
            {"worker": token},
            note=token,
            base_dir=base_dir,
        )
        result_queue.put(("ok", token, record["answer_payload"]))
    except ValueError as exc:
        result_queue.put(("value_error", token, str(exc)))
    except Exception as exc:  # pragma: no cover - 让子进程异常在主进程可诊断
        result_queue.put(("unexpected_error", token, repr(exc)))


def test_normal_create_answer_cancel_expire_and_wait_flows(tmp_path: Path) -> None:
    """正常创建、查询、列表、回答、取消、到期与等待结果保持兼容。"""
    answered = _create(tmp_path, run_id="run-answer")
    assert answered["status"] == saq.STATUS_PENDING
    assert saq.get_subagent_question(answered["id"], base_dir=tmp_path) == answered
    assert [item["id"] for item in saq.list_pending_subagent_questions(base_dir=tmp_path)] == [answered["id"]]

    result = saq.answer_subagent_question(
        answered["id"],
        "submit",
        {"q1": {"selected": ["prod"]}},
        note="已确认",
        base_dir=tmp_path,
    )
    assert result["status"] == saq.STATUS_ANSWERED
    assert result["answer_payload"]["answers"]["q1"]["selected"] == ["prod"]
    assert saq.wait_for_subagent_answer(answered["id"], timeout_sec=1, base_dir=tmp_path) == {
        "action": "submit",
        "answers": {"q1": {"selected": ["prod"]}},
        "note": "已确认",
    }
    with pytest.raises(ValueError, match="该子代理提问已过期或已处理"):
        saq.answer_subagent_question(answered["id"], base_dir=tmp_path)

    cancelled = _create(tmp_path, run_id="run-cancel")
    first = saq.cancel_subagent_question(cancelled["id"], reason="不需要了", base_dir=tmp_path)
    second = saq.cancel_subagent_question(cancelled["id"], reason="重复取消", base_dir=tmp_path)
    assert first is not None and second == first
    assert first["status"] == saq.STATUS_CANCELLED
    assert first["answer_payload"]["note"] == "不需要了"
    assert saq.wait_for_subagent_answer(cancelled["id"], timeout_sec=1, base_dir=tmp_path) == {
        "action": "cancelled",
        "answers": {},
    }

    expired = _create(tmp_path, run_id="run-expire", timeout_sec=0)
    assert saq.list_pending_subagent_questions(base_dir=tmp_path) == []
    stored = saq.get_subagent_question(expired["id"], base_dir=tmp_path)
    assert stored is not None and stored["status"] == saq.STATUS_EXPIRED
    assert saq.wait_for_subagent_answer(expired["id"], timeout_sec=1, base_dir=tmp_path) == {
        "action": "timeout",
        "answers": {},
    }


def test_sync_and_async_wait_poll_until_answer(tmp_path: Path) -> None:
    """同步/异步等待都会轮询到稍后落盘的回答。"""
    sync_record = _create(tmp_path, run_id="sync")

    def answer_sync() -> None:
        time.sleep(0.05)
        saq.answer_subagent_question(sync_record["id"], "skip", note="同步", base_dir=tmp_path)

    thread = threading.Thread(target=answer_sync)
    thread.start()
    try:
        assert saq.wait_for_subagent_answer(
            sync_record["id"], timeout_sec=2, poll_interval=0.01, base_dir=tmp_path
        ) == {"action": "skip", "answers": {}, "note": "同步"}
    finally:
        thread.join(2)

    async_record = _create(tmp_path, run_id="async")

    async def scenario() -> dict:
        async def answer_later() -> None:
            await asyncio.sleep(0.05)
            saq.answer_subagent_question(async_record["id"], "decline", note="异步", base_dir=tmp_path)

        answerer = asyncio.create_task(answer_later())
        waiter = asyncio.create_task(
            saq.async_wait_for_subagent_answer(
                async_record["id"], timeout_sec=2, poll_interval=0.01, base_dir=tmp_path
            )
        )
        try:
            return await waiter
        finally:
            await answerer

    assert asyncio.run(scenario()) == {"action": "decline", "answers": {}, "note": "异步"}


def test_multithreaded_answers_have_exactly_one_winner(tmp_path: Path) -> None:
    """同 qid 多线程回答串行化，恰好一次成功且落盘内容与赢家一致。"""
    record = _create(tmp_path)
    workers = 12
    barrier = threading.Barrier(workers)

    def answer(index: int) -> tuple[str, Any]:
        token = f"thread-{index}"
        barrier.wait(5)
        try:
            winner = saq.answer_subagent_question(
                record["id"], "submit", {"worker": token}, note=token, base_dir=tmp_path
            )
            return ("ok", token, winner["answer_payload"])
        except ValueError as exc:
            return ("value_error", token, str(exc))

    with ThreadPoolExecutor(max_workers=workers) as pool:
        outcomes = list(pool.map(answer, range(workers)))

    successes = [item for item in outcomes if item[0] == "ok"]
    failures = [item for item in outcomes if item[0] == "value_error"]
    assert len(successes) == 1
    assert len(failures) == workers - 1
    assert all("该子代理提问已过期或已处理" in item[2] for item in failures)

    winner_token = successes[0][1]
    stored = saq.get_subagent_question(record["id"], base_dir=tmp_path)
    assert stored is not None
    assert stored["status"] == saq.STATUS_ANSWERED
    assert stored["answer_payload"]["answers"] == {"worker": winner_token}
    assert stored["answer_payload"]["note"] == winner_token


def test_multiprocess_answers_have_exactly_one_winner(tmp_path: Path) -> None:
    """同 qid 多进程回答通过 flock 串行化，恰好一次成功。"""
    record = _create(tmp_path)
    workers = 6
    ctx = mp.get_context("spawn")
    start_event = ctx.Event()
    result_queue = ctx.Queue()
    processes = [
        ctx.Process(
            target=_process_answer_worker,
            args=(record["id"], str(tmp_path), f"process-{index}", start_event, result_queue),
        )
        for index in range(workers)
    ]
    for process in processes:
        process.start()
    start_event.set()
    try:
        for process in processes:
            process.join(15)
        assert all(process.exitcode == 0 for process in processes)
        outcomes = [result_queue.get(timeout=5) for _ in range(workers)]
    finally:
        for process in processes:
            if process.is_alive():
                process.terminate()
                process.join(2)
        result_queue.close()

    successes = [item for item in outcomes if item[0] == "ok"]
    failures = [item for item in outcomes if item[0] == "value_error"]
    assert len(successes) == 1, outcomes
    assert len(failures) == workers - 1, outcomes
    assert all("该子代理提问已过期或已处理" in item[2] for item in failures)

    winner_token = successes[0][1]
    stored = saq.get_subagent_question(record["id"], base_dir=tmp_path)
    assert stored is not None
    assert stored["status"] == saq.STATUS_ANSWERED
    assert stored["answer_payload"]["answers"] == {"worker": winner_token}
    assert stored["answer_payload"]["note"] == winner_token


def test_expiry_scan_cannot_overwrite_concurrent_answer(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """扫描器持旧 pending 快照等锁时，回答先落盘则扫描必须返回 answered。"""
    record = _create(tmp_path, timeout_sec=60)
    json_path = tmp_path / f"{record['id']}.json"
    scanner_read = threading.Event()
    release_scanner = threading.Event()
    original_read = saq._read_record
    paused = False

    def delayed_read(path: Path) -> dict | None:
        nonlocal paused
        data = original_read(path)
        if (
            threading.current_thread().name == "expiry-scanner"
            and path == json_path
            and not paused
        ):
            paused = True
            scanner_read.set()
            assert release_scanner.wait(5)
        return data

    monkeypatch.setattr(saq, "_read_record", delayed_read)

    def scan() -> list[dict]:
        threading.current_thread().name = "expiry-scanner"
        # 边界时间点：now == expires_at；真实 answer 仍在到期前完成。
        return saq.list_pending_subagent_questions(now=record["expires_at"], base_dir=tmp_path)

    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(scan)
        try:
            assert scanner_read.wait(5)
            answered = saq.answer_subagent_question(
                record["id"], "submit", {"q1": "prod"}, note="winner", base_dir=tmp_path
            )
        finally:
            release_scanner.set()
        assert future.result(timeout=5) == []

    # 即使扫描器最初拿到的是旧 pending 快照，也不能覆盖已回答记录。
    stale_pending = dict(record, expires_at=time.time() - 1)
    latest = saq._mark_expired_if_due(stale_pending, tmp_path)
    assert latest["status"] == saq.STATUS_ANSWERED
    assert latest["answer_payload"] == answered["answer_payload"]
    stored = saq.get_subagent_question(record["id"], base_dir=tmp_path)
    assert stored == answered


def test_answer_at_exact_expiry_boundary_is_rejected(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """expires_at 边界使用 >= 判定：到期当刻不能回答，只能落盘 expired。"""
    monkeypatch.setattr(saq.time, "time", lambda: 1_000.0)
    record = _create(tmp_path, timeout_sec=10)
    assert record["expires_at"] == 1_010.0
    monkeypatch.setattr(saq.time, "time", lambda: 1_010.0)

    with pytest.raises(ValueError, match="该子代理提问已过期或已处理"):
        saq.answer_subagent_question(record["id"], base_dir=tmp_path)
    stored = saq.get_subagent_question(record["id"], base_dir=tmp_path)
    assert stored is not None and stored["status"] == saq.STATUS_EXPIRED


def test_cancel_never_overwrites_answered_and_lock_files_do_not_affect_list(tmp_path: Path) -> None:
    """取消对已回答记录幂等；.lock 不进入 list 的 *.json 扫描。"""
    record = _create(tmp_path)
    answered = saq.answer_subagent_question(record["id"], "submit", {"q1": "dev"}, base_dir=tmp_path)
    cancelled = saq.cancel_subagent_question(record["id"], reason="late cancel", base_dir=tmp_path)
    assert cancelled == answered
    assert saq.get_subagent_question(record["id"], base_dir=tmp_path) == answered
    assert (tmp_path / f"{record['id']}.lock").exists()
    assert saq.list_pending_subagent_questions(base_dir=tmp_path) == []

    pending = _create(tmp_path, run_id="still-pending")
    listed = saq.list_pending_subagent_questions(base_dir=tmp_path)
    assert [item["id"] for item in listed] == [pending["id"]]


def test_answer_cancel_race_remains_monotonic(tmp_path: Path) -> None:
    """回答与取消竞争时只能产生一种终态，后到操作不能覆盖赢家。"""
    record = _create(tmp_path)
    barrier = threading.Barrier(2)

    def answer() -> str:
        barrier.wait(5)
        try:
            saq.answer_subagent_question(record["id"], "submit", {"q1": "prod"}, base_dir=tmp_path)
            return "answered"
        except ValueError:
            return "rejected"

    def cancel() -> str:
        barrier.wait(5)
        result = saq.cancel_subagent_question(record["id"], base_dir=tmp_path)
        assert result is not None
        return result["status"]

    with ThreadPoolExecutor(max_workers=2) as pool:
        answer_future = pool.submit(answer)
        cancel_future = pool.submit(cancel)
        answer_outcome = answer_future.result(timeout=5)
        cancel_outcome = cancel_future.result(timeout=5)

    stored = saq.get_subagent_question(record["id"], base_dir=tmp_path)
    assert stored is not None
    if answer_outcome == "answered":
        assert cancel_outcome == saq.STATUS_ANSWERED
        assert stored["status"] == saq.STATUS_ANSWERED
        assert stored["answer_payload"]["answers"] == {"q1": "prod"}
    else:
        assert answer_outcome == "rejected"
        assert cancel_outcome == saq.STATUS_CANCELLED
        assert stored["status"] == saq.STATUS_CANCELLED


def test_cleanup_removes_old_record_and_orphan_lock(tmp_path: Path) -> None:
    """清理旧终态记录时，同时安全移除对应孤儿 .lock。"""
    record = _create(tmp_path, timeout_sec=0)
    stale = saq.get_subagent_question(record["id"], base_dir=tmp_path)
    assert stale is not None
    stale["created_at"] = time.time() - 7200
    stale["expires_at"] = time.time() - 7200
    saq._atomic_write_json(tmp_path / f"{record['id']}.json", stale)
    # 先制造锁文件，再执行统一清理。
    saq.cancel_subagent_question(record["id"], base_dir=tmp_path)
    assert (tmp_path / f"{record['id']}.lock").exists()

    assert saq.cleanup_expired_questions(max_age_sec=3600, base_dir=tmp_path) == 1
    assert not (tmp_path / f"{record['id']}.json").exists()
    assert not (tmp_path / f"{record['id']}.lock").exists()
