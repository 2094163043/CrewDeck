"""用量统计近期快照、模型费率与流式刷新性能回归测试。"""
from __future__ import annotations

import datetime
import math
import sqlite3
import time

import pytest

from modules import db as db_module
from modules import telemetry_core
from modules.db import HubDatabase


@pytest.fixture(autouse=True)
def _clear_process_caches():
    """隔离进程内共享缓存，避免其他测试库的主键与旧子代理估算串用。"""
    db_module._API_STEPS_CORRECTION_CACHE.clear()
    db_module._LEGACY_SUBAGENT_USAGE_CACHE.clear()
    yield
    db_module._API_STEPS_CORRECTION_CACHE.clear()
    db_module._LEGACY_SUBAGENT_USAGE_CACHE.clear()


def _old_estimate(text: str) -> int:
    """保留逐字符公式作为数值基准。"""
    if not text:
        return 0
    ascii_chars = sum(1 for ch in text if ord(ch) < 128)
    return max(1, int(math.ceil(ascii_chars / 3.8 + (len(text) - ascii_chars) / 1.6)))


def test_estimate_text_tokens_matches_old_formula_and_is_fast():
    """空串、ASCII、中文、Emoji 与孤立代理项均保持精确数值一致。"""
    samples = ("", "plain ASCII 123", "中英mixed😀", "\ud800abc中文", "🚀" * 100)
    for text in samples:
        assert telemetry_core.estimate_text_tokens(text) == _old_estimate(text)

    mixed = ("abc中文😀" * 400_000) + "\ud800" * 100
    assert len(mixed) > 2_000_000
    started = time.perf_counter()
    actual = telemetry_core.estimate_text_tokens(mixed)
    elapsed = time.perf_counter() - started
    assert actual == _old_estimate(mixed)
    assert elapsed < 0.05, f"2MB 混合文本估算耗时 {elapsed:.6f}s，超过 50ms"


def _insert_usage(db: HubDatabase, thread_id: str, *, engine: str, model: str,
                  created_at: float, input_tokens: int = 1000, output_tokens: int = 200,
                  cached_tokens: int = 100) -> None:
    """独立连接写入历史计费消息，确保时间戳可以自由覆盖不同窗口。"""
    with sqlite3.connect(str(db.db_path)) as conn:
        conn.execute(
            "INSERT INTO messages(thread_id, role, engine, model, content, status, "
            "input_tokens, cached_tokens, output_tokens, cost_usd, created_at) "
            "VALUES (?, 'assistant', ?, ?, 'ok', 'done', ?, ?, ?, 0.25, ?)",
            (thread_id, engine, model, input_tokens, cached_tokens, output_tokens, created_at),
        )


def test_recent_snapshot_shared_by_analytics_and_quota_windows(tmp_path, monkeypatch):
    """同一版本仅扫描一次近期行，冷热查询及历史累计结果逐字段一致。"""
    db = HubDatabase(tmp_path / "snapshot.db")
    try:
        tid = db.create_thread("快照测试", str(tmp_path))["id"]
        now = time.time()
        _insert_usage(db, tid, engine="agy", model="gemini-4-neon", created_at=now - 60)
        _insert_usage(db, tid, engine="agy", model="", created_at=now - 120)
        _insert_usage(db, tid, engine="codex", model="claude-opus-5", created_at=now - 3600)
        _insert_usage(db, tid, engine="codex", model="gpt-5.4-high", created_at=now - 10 * 86400)
        _insert_usage(db, tid, engine="codex", model="o3-mini", created_at=now - 20 * 86400)
        # 超出 35 天覆盖范围的行仍须通过历史聚合进入全时段累计。
        _insert_usage(db, tid, engine="codex", model="gpt-5", created_at=now - 60 * 86400)

        original = db_module._usage_rows
        recent_scans = []
        total_calls = []

        def counted(conn, clauses=(), params=(), **kwargs):
            total_calls.append(tuple(clauses))
            if tuple(clauses) == ("created_at >= ?",):
                recent_scans.append(tuple(params))
            yield from original(conn, clauses, params, **kwargs)

        monkeypatch.setattr(db_module, "_usage_rows", counted)
        windows = [
            ("agy", now - 30 * 86400, now, {"model_group": "gemini"}),
            ("agy", now - 5 * 3600, now, {}),
            ("codex", now - 7 * 86400, now, {"model_group": "claude_gpt"}),
            ("codex", now - 30 * 86400, now, {"model_group": "opus"}),
            ("codex", now - 60, now, {"strict_start": True}),
            ("codex", now - 30 * 86400, now, {}),
        ]
        warm = [db.query_usage_analytics(days) for days in (7, 30)]
        warm += [db.query_window_usage(*args, **kwargs) for *args, kwargs in windows]
        # 冷查另一次近期行与一次更早历史行；全部后续窗口共享该近期快照。
        assert len(recent_scans) == 1, "7天、30天及配额窗口只能扫描一次近期计费行"
        assert len(total_calls) == 2
        calls_after_warm = len(total_calls)

        cold = []
        for days in (7, 30):
            db._usage_cache.clear()
            db._recent_usage_snapshot = None
            cold.append(db.query_usage_analytics(days))
        for *args, kwargs in windows:
            db._recent_usage_snapshot = None
            cold.append(db.query_window_usage(*args, **kwargs))
        assert len(total_calls) > calls_after_warm
        assert warm == cold

        # 返回的费率字典与全时段累计副本均不得反向污染共享快照。
        warm[0]["by_engine"][0]["turns"] = -1
        warm[0]["all_time_by_engine"]["codex"]["turns"] = -1
        if warm[0]["by_model"]:
            warm[0]["by_model"][0]["pricing"]["in_per_1m"] = -1
        db._usage_cache.clear()
        assert db.query_usage_analytics(7) == cold[0]

        # 更早的历史窗口仍可走 SQL 兜底，并得到一致结果。
        assert db.query_window_usage("codex", 0.0, now) == db.query_window_usage("codex", 0.0, now)
    finally:
        db.close()


def test_streaming_message_refresh_keeps_usage_cache_until_billing(tmp_path, monkeypatch):
    """流式正文刷新不推进用量版本，终态 token 写入立即使统计生效。"""
    db = HubDatabase(tmp_path / "streaming.db")
    try:
        tid = db.create_thread("流式测试", str(tmp_path))["id"]
        mid = db.add_message(tid, "assistant", "", engine="codex", model="gpt-5", status="streaming")["id"]
        initial = db.query_usage_analytics(7)
        rev = db.usage_revision()
        original = db._read_usage
        calls = []

        def counted(days, revision):
            calls.append(days)
            return original(days, revision)

        monkeypatch.setattr(db, "_read_usage", counted)
        db.update_message(mid, content="流式片段", thinking="思考中")
        db.update_message(mid, content="流式片段二", tool_events=[])
        assert db.usage_revision() == rev
        assert db.query_usage_analytics(7) is initial
        assert calls == []

        db.update_message(mid, status="done", input_tokens=500, output_tokens=200)
        assert db.usage_revision() != rev
        latest = db.query_usage_analytics(7)
        assert latest is not initial
        assert calls == [7]
        assert latest["totals"]["turns"] == 1
        assert latest["totals"]["input_tokens"] == 500
        assert latest["totals"]["output_tokens"] == 200
        assert latest["totals"]["total_tokens"] == 700
    finally:
        db.close()


def test_model_rate_cache_keeps_overrides_and_builtin_updates_live(monkeypatch):
    """后缀键缓存不得屏蔽运行时覆盖表与内置单价表的实时修改。"""
    original = dict(telemetry_core.MODEL_PRICING_PER_1M)
    try:
        telemetry_core.set_model_pricing_overrides({"gpt-5.4": (1, 2, 3)})
        assert telemetry_core.resolve_model_rates("codex", "GPT-5.4-20261209-high")["in_per_1m"] == 1
        telemetry_core.set_model_pricing_overrides({})
        monkeypatch.setitem(telemetry_core.MODEL_PRICING_PER_1M, "gpt-5.4", (9, 8, 7))
        assert telemetry_core.resolve_model_rates("codex", "gpt-5.4-high")["in_per_1m"] == 9
        monkeypatch.setitem(telemetry_core.MODEL_PRICING_PER_1M, "perf-only-model", (4, 5, 6))
        assert telemetry_core.resolve_model_rates("codex", "perf-only-model-low")["in_per_1m"] == 4
    finally:
        telemetry_core.MODEL_PRICING_PER_1M.clear()
        telemetry_core.MODEL_PRICING_PER_1M.update(original)
        telemetry_core.set_model_pricing_overrides({})
