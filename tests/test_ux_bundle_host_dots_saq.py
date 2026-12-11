"""体验升级包第 1 波后端独立核心能力单测：
宿主机指标采集（host_metrics）、子代理跨进程提问中继（subagent_questions）
与常驻任务轮末热缓存提前压缩（proactive_dots）。
"""

from __future__ import annotations

import asyncio
import time
from typing import Any
from unittest.mock import AsyncMock

import pytest

from modules import host_metrics, slash_commands, subagent_questions
from modules.proactive_dots import ProactiveDotsManager, should_warm_cache_compact


# ============================================================================
# 一、host_metrics：宿主机指标采集与负载提示
# ============================================================================


class _FakeUsage:
    """模拟 shutil.disk_usage 返回的用量三元组。"""

    def __init__(self, total: int, used: int, free: int) -> None:
        self.total = total
        self.used = used
        self.free = free


def _patch_sources(
    monkeypatch: pytest.MonkeyPatch,
    *,
    loadavg: tuple[float, float, float] | None,
    meminfo: tuple[float, float] | None,
    disk_path: str = "/",
    disk: _FakeUsage | None = None,
    cpu_count: int = 4,
    fail_disk: bool = False,
) -> None:
    """把 host_metrics 的底层采集源全部替换为可控桩。"""
    monkeypatch.setattr(host_metrics, "_read_loadavg", lambda: loadavg)
    monkeypatch.setattr(host_metrics, "_read_meminfo_mb", lambda: meminfo)
    monkeypatch.setattr(host_metrics, "_pick_disk_path", lambda: disk_path)
    monkeypatch.setattr(host_metrics, "_cpu_count", lambda: cpu_count)
    if fail_disk:
        def _raise(path: str) -> _FakeUsage:
            raise OSError("模拟磁盘读取失败")
        monkeypatch.setattr(host_metrics, "disk_usage", _raise)
    else:
        monkeypatch.setattr(host_metrics, "disk_usage", lambda path: disk)


REQUIRED_KEYS = {
    "ts", "cpu_count", "load_1m", "load_5m", "load_15m", "load_ratio",
    "mem_total_mb", "mem_avail_mb", "mem_used_pct",
    "disk_path", "disk_total_gb", "disk_free_gb", "disk_used_pct",
    "status", "warnings",
}


def test_host_metrics_normal_status_and_notice_empty(monkeypatch: pytest.MonkeyPatch) -> None:
    """资源充裕时应判定为 ok，warnings 为空，负载提示为零 token 空串。"""
    _patch_sources(
        monkeypatch,
        loadavg=(1.0, 2.0, 3.0),
        meminfo=(16384.0, 12288.0),  # 已用 25%
        disk=_FakeUsage(100 * 2**30, 40 * 2**30, 60 * 2**30),  # 已用 40%
        cpu_count=4,
    )
    metrics = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert REQUIRED_KEYS.issubset(metrics.keys())
    assert metrics["status"] == "ok"
    assert metrics["warnings"] == []
    assert metrics["cpu_count"] == 4
    assert metrics["load_1m"] == 1.0 and metrics["load_5m"] == 2.0 and metrics["load_15m"] == 3.0
    assert metrics["load_ratio"] == 0.5  # 2.0 / 4
    assert metrics["mem_total_mb"] == 16384.0 and metrics["mem_avail_mb"] == 12288.0
    assert metrics["mem_used_pct"] == 25.0
    assert metrics["disk_path"] == "/" and metrics["disk_used_pct"] == 40.0
    assert metrics["disk_total_gb"] == 100.0 and metrics["disk_free_gb"] == 60.0
    # ok 状态：提示词零开销
    assert host_metrics.build_agent_load_notice(metrics) == ""


def test_host_metrics_warn_status_and_notice(monkeypatch: pytest.MonkeyPatch) -> None:
    """内存/磁盘/负载同时越过预警阈值时判定为 warn，提示包含关键数字。"""
    _patch_sources(
        monkeypatch,
        loadavg=(1.6, 1.6, 1.6),
        meminfo=(8192.0, 1310.72),  # 已用 84% >= 82，可用约 1.28 GiB
        disk=_FakeUsage(100 * 2**30, 86 * 2**30, 14 * 2**30),  # 已用 86% >= 85
        cpu_count=1,
    )
    metrics = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert metrics["status"] == "warn"
    assert metrics["load_ratio"] == 1.6
    assert metrics["mem_used_pct"] == 84.0
    assert metrics["disk_used_pct"] == 86.0
    # 命中的每项阈值都应写入 warnings
    assert len(metrics["warnings"]) >= 3
    notice = host_metrics.build_agent_load_notice(metrics)
    assert notice.startswith("[宿主机资源提示]")
    assert "内存已用 84%" in notice
    assert "请控制并发构建/测试规模" in notice


def test_host_metrics_critical_status_and_notice(monkeypatch: pytest.MonkeyPatch) -> None:
    """任一指标越过危急阈值即判定为 critical，提示升级为「立即」措辞。"""
    _patch_sources(
        monkeypatch,
        loadavg=(2.6, 2.6, 2.6),
        meminfo=(8192.0, 737.28),  # 已用 91% >= 90 且可用 737.28 MiB <= 768
        disk=_FakeUsage(100 * 2**30, 94 * 2**30, 6 * 2**30),  # 已用 94% >= 93
        cpu_count=1,
    )
    metrics = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert metrics["status"] == "critical"
    notice = host_metrics.build_agent_load_notice(metrics)
    assert notice.startswith("[宿主机资源提示]")
    assert "请立即降低并发" in notice
    assert "避免大内存操作" in notice


def test_host_metrics_warn_threshold_mem_avail_only(monkeypatch: pytest.MonkeyPatch) -> None:
    """使用率未达 82% 但可用内存 <= 1536 MiB 时也应触发 warn。"""
    _patch_sources(
        monkeypatch,
        loadavg=(0.2, 0.2, 0.2),
        meminfo=(8000.0, 1500.0),  # 已用约 81.25% < 82，但可用 1500 MiB <= 1536
        disk=_FakeUsage(100 * 2**30, 10 * 2**30, 90 * 2**30),
        cpu_count=8,
    )
    metrics = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert metrics["status"] == "warn"
    assert metrics["mem_used_pct"] == pytest.approx(81.25, abs=0.1)
    assert any("可用内存" in w for w in metrics["warnings"])


def test_host_metrics_degrades_gracefully_without_proc(monkeypatch: pytest.MonkeyPatch) -> None:
    """非 Linux / /proc 不可读 / 磁盘读取失败时优雅降级不报错。"""
    _patch_sources(monkeypatch, loadavg=None, meminfo=None, fail_disk=True)
    metrics = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert metrics["status"] == "ok"  # 无任何可判定数据时不误报
    assert metrics["load_1m"] is None and metrics["load_ratio"] is None
    assert metrics["mem_total_mb"] is None and metrics["mem_used_pct"] is None
    assert metrics["disk_total_gb"] is None
    assert len(metrics["warnings"]) == 3  # loadavg / meminfo / disk 三条降级说明
    assert host_metrics.build_agent_load_notice(metrics) == ""


def test_host_metrics_cache_ttl_and_force(monkeypatch: pytest.MonkeyPatch) -> None:
    """缓存 TTL 内复用采样结果；force=True 跳过缓存；返回值为深拷贝。"""
    calls = {"n": 0}

    def _loadavg() -> tuple[float, float, float]:
        calls["n"] += 1
        return (0.1, 0.1, 0.1)

    _patch_sources(
        monkeypatch,
        loadavg=None,
        meminfo=(16384.0, 12288.0),
        disk=_FakeUsage(100 * 2**30, 40 * 2**30, 60 * 2**30),
    )
    monkeypatch.setattr(host_metrics, "_read_loadavg", _loadavg)

    first = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert calls["n"] == 1
    # TTL 内命中缓存，不再触发采集
    second = host_metrics.get_host_metrics(cache_ttl=60.0)
    assert calls["n"] == 1
    assert second == first
    # force=True 强制重新采样（ts 时间戳会更新，其余指标应一致）
    third = host_metrics.get_host_metrics(cache_ttl=60.0, force=True)
    assert calls["n"] == 2
    assert {k: v for k, v in third.items() if k != "ts"} == {k: v for k, v in first.items() if k != "ts"}
    assert third["ts"] >= first["ts"]
    # 缓存命中返回副本，外部修改不会污染缓存
    second["status"] = "critical"
    fourth = host_metrics.get_host_metrics(cache_ttl=60.0)
    assert fourth["status"] == "ok"


def test_build_agent_load_notice_pulls_metrics_when_absent(monkeypatch: pytest.MonkeyPatch) -> None:
    """metrics 缺省时自动采集；warn 提示遵循约定格式并给出内存剩余 GiB。"""
    monkeypatch.setattr(
        host_metrics,
        "get_host_metrics",
        lambda: {
            "status": "warn",
            "mem_used_pct": 88.0,
            "mem_avail_mb": 1126.4,  # 1.1 GiB
            "disk_used_pct": None,
            "disk_free_gb": None,
            "load_ratio": None,
        },
    )
    notice = host_metrics.build_agent_load_notice()
    assert notice.startswith("[宿主机资源提示]")
    assert "内存已用 88%" in notice
    assert "剩余 1.1 GiB" in notice
    assert notice.endswith("避免大内存操作。")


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


# ============================================================================
# 三、proactive_dots：轮末热缓存窗口提前压缩
# ============================================================================


class _StubDB:
    """轻量数据库桩：仅提供 _maybe_warm_cache_compact 所需接口。"""

    def __init__(self, settings=None, thread=None, messages=None, checkpoint=None) -> None:
        self.settings = dict(settings or {})
        self.thread = thread
        self.messages = messages or []
        self.checkpoint = checkpoint or {}

    def get_setting(self, key: str, default: Any = None) -> Any:
        return self.settings.get(key, default)

    def get_thread(self, thread_id: str) -> dict | None:
        return self.thread

    def list_messages(self, thread_id: str, *, slim: bool = False) -> list[dict]:
        return self.messages

    def compact_checkpoint(self, thread_id: str) -> dict:
        return self.checkpoint


class _StubRunner:
    """轻量运行器桩：线程空闲状态与广播收集。"""

    def __init__(self) -> None:
        self._compacting: set[str] = set()
        self.running_ids: set[str] = set()
        self.broadcasts: list[dict] = []

    def is_running(self, thread_id: str) -> bool:
        return thread_id in self.running_ids

    def broadcast_global(self, payload: dict) -> None:
        self.broadcasts.append(payload)


def _make_task(**overrides: Any) -> dict:
    """构造一条周期性常驻任务配置。"""
    task = {
        "id": "task-1",
        "title": "巡检",
        "engine": "claude",
        "schedule_kind": "interval",
        "schedule_expr": "60m",
    }
    task.update(overrides)
    return task


def _make_thread(engine: str = "claude") -> dict:
    """构造一条会话线程记录。"""
    return {"id": "thread-1", "preferred_engine": engine, "last_engine": engine}


def test_should_warm_cache_compact_boundaries() -> None:
    """覆盖 once / 短间隔 / 低占用短对话 / 满足条件各边界。"""
    now = 1000.0
    info_ok = {"context_pct": 0.5, "uncompressed_rounds": 6}

    # 1) once 单次任务不触发
    ok, reason = should_warm_cache_compact(
        _make_task(schedule_kind="once"), _make_thread(), now, now + 3600.0, info_ok,
    )
    assert ok is False and "once" in reason

    # 2) 无下次运行时间（已停用）不触发
    ok, _ = should_warm_cache_compact(_make_task(), _make_thread(), now, 0.0, info_ok)
    assert ok is False

    # 3) 下次间隔短于缓存 TTL 的 85%（claude TTL=300，阈值 255s）不触发
    ok, reason = should_warm_cache_compact(
        _make_task(), _make_thread(), now, now + 250.0, info_ok,
    )
    assert ok is False and "缓存" in reason

    # 3b) 长窗口引擎 agy：TTL=3600，间隔 3000 < 3060 同样不触发
    ok, _ = should_warm_cache_compact(
        _make_task(engine="agy"), _make_thread("agy"), now, now + 3000.0, info_ok,
    )
    assert ok is False

    # 4) 低占用且短对话不触发
    ok, reason = should_warm_cache_compact(
        _make_task(), _make_thread(), now, now + 3600.0,
        {"context_pct": 0.1, "uncompressed_rounds": 2},
    )
    assert ok is False and "30%" in reason

    # 5) 上下文占用占比达到 30% 触发
    ok, _ = should_warm_cache_compact(
        _make_task(), _make_thread(), now, now + 3600.0,
        {"context_pct": 0.30, "uncompressed_rounds": 0},
    )
    assert ok is True

    # 6) 无精确占比但未压缩轮次 >= 4 触发
    ok, _ = should_warm_cache_compact(
        _make_task(), _make_thread(), now, now + 3600.0,
        {"context_pct": None, "uncompressed_rounds": 4},
    )
    assert ok is True

    # 7) 长窗口引擎满足全部条件触发
    ok, _ = should_warm_cache_compact(
        _make_task(engine="muse"), _make_thread("muse"), now, now + 7200.0, info_ok,
    )
    assert ok is True


def test_read_thread_context_info_with_checkpoint() -> None:
    """上下文信息读取：占比取最近带窗口的助手消息，轮次按检查点 cutoff 统计。"""
    messages = [
        {"id": 5, "role": "assistant", "context_window": 100000, "input_tokens": 20000, "cached_tokens": 10000},
        {"id": 9, "role": "assistant", "context_window": 0, "input_tokens": 0, "cached_tokens": 0},
    ]
    db = _StubDB(messages=messages, checkpoint={"cutoff": 8})
    mgr = ProactiveDotsManager(db, _StubRunner())
    info = mgr._read_thread_context_info("thread-1")
    assert info["context_pct"] == pytest.approx(0.30)  # 30000 / 100000
    assert info["uncompressed_rounds"] == 1  # 仅 id=9 在 cutoff=8 之后


def test_warm_cache_compact_triggers_and_calls_compact(monkeypatch: pytest.MonkeyPatch) -> None:
    """满足条件时异步调用 slash_commands.compact 并广播留痕。"""
    compact_mock = AsyncMock(return_value={"mode": "native", "compacted": True})
    monkeypatch.setattr(slash_commands, "compact", compact_mock)
    messages = [
        {"id": 1, "role": "assistant", "context_window": 200000, "input_tokens": 40000, "cached_tokens": 30000},
    ]
    db = _StubDB(thread=_make_thread(), messages=messages)
    runner = _StubRunner()
    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    # 占比 0.35 >= 0.30，间隔 3600 > claude TTL 300*0.85 → 触发
    asyncio.run(mgr._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_awaited_once()
    args, _ = compact_mock.await_args
    assert args[0] is db and args[1] is runner and args[2] == "thread-1"
    assert args[3] == {"reason": "warm_cache_precompact"}
    # 广播留痕
    assert any(b.get("type") == "dots_warm_compact" and b.get("reason") == "warm_cache_precompact"
               for b in runner.broadcasts)
    assert "thread-1" not in mgr._warm_compact_inflight


def test_warm_cache_compact_disabled_by_setting(monkeypatch: pytest.MonkeyPatch) -> None:
    """settings 开关 dots_warm_compact_enabled=False 时不压缩（默认开启）。"""
    compact_mock = AsyncMock()
    monkeypatch.setattr(slash_commands, "compact", compact_mock)
    db = _StubDB(settings={"dots_warm_compact_enabled": False}, thread=_make_thread(), messages=[])
    runner = _StubRunner()
    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    asyncio.run(mgr._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_not_awaited()


def test_warm_cache_compact_guards_busy_and_error_outcome(monkeypatch: pytest.MonkeyPatch) -> None:
    """线程忙碌 / 压缩中 / 防重入 / error 结局时不触发压缩。"""
    compact_mock = AsyncMock()
    monkeypatch.setattr(slash_commands, "compact", compact_mock)
    now = time.time()

    # 线程仍在运行
    db = _StubDB(thread=_make_thread(), messages=[])
    runner = _StubRunner()
    runner.running_ids.add("thread-1")
    mgr = ProactiveDotsManager(db, runner)
    asyncio.run(mgr._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_not_awaited()

    # 线程正在压缩中
    db2 = _StubDB(thread=_make_thread(), messages=[])
    runner2 = _StubRunner()
    runner2._compacting.add("thread-1")
    mgr2 = ProactiveDotsManager(db2, runner2)
    asyncio.run(mgr2._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_not_awaited()

    # 防重入：同线程已有进行中的提前压缩
    mgr2._warm_compact_inflight.add("thread-1")
    runner2._compacting.clear()
    asyncio.run(mgr2._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_not_awaited()
    mgr2._warm_compact_inflight.clear()

    # outcome=error / aborted 时即使其余条件满足也不触发
    messages = [
        {"id": 1, "role": "assistant", "context_window": 100000, "input_tokens": 50000, "cached_tokens": 0},
    ]
    db3 = _StubDB(thread=_make_thread(), messages=messages)
    runner3 = _StubRunner()
    mgr3 = ProactiveDotsManager(db3, runner3)
    asyncio.run(mgr3._maybe_warm_cache_compact(_make_task(), "thread-1", "error", now + 3600.0, now))
    asyncio.run(mgr3._maybe_warm_cache_compact(_make_task(), "thread-1", "aborted", now + 3600.0, now))
    compact_mock.assert_not_awaited()


def test_warm_cache_compact_swallows_compact_exception(monkeypatch: pytest.MonkeyPatch) -> None:
    """compact 抛异常时被完全吞掉：不向调用方传播，防重入集合正确清理。"""
    compact_mock = AsyncMock(side_effect=RuntimeError("压缩服务不可用"))
    monkeypatch.setattr(slash_commands, "compact", compact_mock)
    messages = [
        {"id": 1, "role": "assistant", "context_window": 100000, "input_tokens": 60000, "cached_tokens": 0},
    ]
    db = _StubDB(thread=_make_thread(), messages=messages)
    runner = _StubRunner()
    mgr = ProactiveDotsManager(db, runner)
    now = time.time()
    # 异常不外抛
    asyncio.run(mgr._maybe_warm_cache_compact(_make_task(), "thread-1", "notified", now + 3600.0, now))
    compact_mock.assert_awaited_once()
    assert "thread-1" not in mgr._warm_compact_inflight
    # 即使 compact 触发全链路异常（含广播），也不炸主流程
    assert not any(b.get("type") == "dots_warm_compact" for b in runner.broadcasts)


def test_warm_cache_compact_scheduled_as_background_task(monkeypatch: pytest.MonkeyPatch) -> None:
    """_schedule_warm_cache_compact 以 asyncio 后台任务运行并完成 compact 调用。"""
    compact_mock = AsyncMock(return_value={})
    monkeypatch.setattr(slash_commands, "compact", compact_mock)
    messages = [
        {"id": 1, "role": "assistant", "context_window": 100000, "input_tokens": 60000, "cached_tokens": 0},
    ]
    db = _StubDB(thread=_make_thread(), messages=messages)
    runner = _StubRunner()
    mgr = ProactiveDotsManager(db, runner)

    async def _scenario() -> None:
        task = _make_task(next_run_at=time.time() + 3600.0)
        mgr._schedule_warm_cache_compact(task, "thread-1", "notified", time.time())
        # 等待后台任务真正执行完成
        pending = list(mgr._warm_compact_tasks)
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    asyncio.run(_scenario())
    compact_mock.assert_awaited_once()
    assert mgr._warm_compact_tasks == set()  # done_callback 已清理强引用
