"""配额预测进程内缓存单测：命中、失效、隔离与降级。"""
from __future__ import annotations

import copy
import datetime
import sqlite3

from modules.db import HubDatabase
from modules.quota_forecast import attach_quota_forecasts, clear_forecast_cache

NOW = 1_796_226_000.0


def _iso(ts: float) -> str:
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def _insert_message(
    db_path,
    thread_id: str,
    *,
    engine: str,
    model: str,
    input_tokens: int,
    cached_tokens: int,
    output_tokens: int,
    cost_usd: float,
    created_at: float,
) -> None:
    """用独立连接写入计费消息，模拟跨进程写库，确保 usage_revision 能观测到变更。"""
    with sqlite3.connect(str(db_path)) as conn:
        conn.execute(
            """
            INSERT INTO messages (
                thread_id, role, engine, model, content, status,
                input_tokens, cached_tokens, output_tokens, cost_usd, created_at
            ) VALUES (?, 'assistant', ?, ?, 'ok', 'done', ?, ?, ?, ?, ?)
            """,
            (thread_id, engine, model, input_tokens, cached_tokens, output_tokens, cost_usd, created_at),
        )


def _agy_quota(*, used_pct: float = 10.0, reset_at: float | None = None) -> dict:
    reset_at = NOW + 4 * 3600 if reset_at is None else reset_at
    return {
        "engine": "agy",
        "name": "AGY (Gemini)",
        "logged_in": True,
        "updated_at": NOW,
        "windows": [
            {"label": "Gemini Models 5h", "window": "5h", "used_pct": used_pct, "reset_at_iso": _iso(reset_at)},
        ],
    }


def _prepare_db(tmp_path):
    db = HubDatabase(tmp_path / "hub.db")
    thread = db.create_thread("缓存测试", str(tmp_path), "agy", "gemini-4-neon-xhigh")
    # 两笔消耗跨越窗口 25% 以上，保证样本覆盖度达标并走 window 推算
    _insert_message(
        db.db_path, thread["id"], engine="agy", model="gemini-4-neon-xhigh",
        input_tokens=48_000_000, cached_tokens=45_000_000, output_tokens=2_000_000,
        cost_usd=20.0, created_at=NOW - 3600,
    )
    _insert_message(
        db.db_path, thread["id"], engine="agy", model="gemini-4-neon-xhigh",
        input_tokens=48_000_000, cached_tokens=45_000_000, output_tokens=2_000_000,
        cost_usd=20.0, created_at=NOW - 60,
    )
    return db, thread


def _count_queries(db, monkeypatch) -> list[int]:
    """包装 query_window_usage，记录累计调用次数。"""
    original = db.query_window_usage
    counter = [0]

    def counted(*args, **kwargs):
        counter[0] += 1
        return original(*args, **kwargs)

    monkeypatch.setattr(db, "query_window_usage", counted)
    return counter


def test_second_call_hits_cache_without_query(tmp_path, monkeypatch):
    """同一 db 与相同配额连续调用两次：第二次零次扫库且结果逐字段一致。"""
    clear_forecast_cache()
    db, _ = _prepare_db(tmp_path)
    counter = _count_queries(db, monkeypatch)
    quotas = [_agy_quota()]

    first_enriched, first_summary = attach_quota_forecasts(db, quotas, now_ts=NOW)
    first_calls = counter[0]
    assert first_calls >= 1
    assert first_enriched[0]["forecasts"][0]["method"] == "window"

    second_enriched, second_summary = attach_quota_forecasts(db, quotas, now_ts=NOW)
    assert counter[0] == first_calls, "第二次调用应完全命中缓存"
    assert second_enriched == first_enriched
    assert second_summary == first_summary


def test_cache_invalidated_by_usage_revision(tmp_path, monkeypatch):
    """写入新计费消息使 usage_revision 变化后，缓存必须立即失效并重算。"""
    clear_forecast_cache()
    db, thread = _prepare_db(tmp_path)
    counter = _count_queries(db, monkeypatch)
    quotas = [_agy_quota()]

    first_enriched, _ = attach_quota_forecasts(db, quotas, now_ts=NOW)
    tokens_before = first_enriched[0]["forecasts"][0]["window_tokens"]
    calls_before = counter[0]

    rev_before = db.usage_revision()
    _insert_message(
        db.db_path, thread["id"], engine="agy", model="gemini-4-neon-xhigh",
        input_tokens=1_000_000, cached_tokens=0, output_tokens=0,
        cost_usd=1.0, created_at=NOW - 120,
    )
    assert db.usage_revision() != rev_before, "独立连接写库后 usage_revision 必须变化"

    second_enriched, _ = attach_quota_forecasts(db, quotas, now_ts=NOW)
    assert counter[0] > calls_before, "版本号变化后必须重新扫库"
    assert second_enriched[0]["forecasts"][0]["window_tokens"] == tokens_before + 1_000_000


def test_cache_invalidated_by_window_change(tmp_path, monkeypatch):
    """窗口 used_pct 或 reset_at 变化后，缓存键不同必须重算。"""
    clear_forecast_cache()
    db, _ = _prepare_db(tmp_path)
    counter = _count_queries(db, monkeypatch)

    attach_quota_forecasts(db, [_agy_quota(used_pct=10.0)], now_ts=NOW)
    calls_after_warm = counter[0]

    changed_pct, _ = attach_quota_forecasts(db, [_agy_quota(used_pct=25.0)], now_ts=NOW)
    assert counter[0] > calls_after_warm
    assert changed_pct[0]["forecasts"][0]["used_pct"] == 25.0

    calls_after_pct = counter[0]
    changed_reset, _ = attach_quota_forecasts(db, [_agy_quota(used_pct=25.0, reset_at=NOW + 3 * 3600)], now_ts=NOW)
    assert counter[0] > calls_after_pct
    assert changed_reset[0]["forecasts"][0]["reset_at"] == int(NOW + 3 * 3600)


def test_returned_rows_do_not_pollute_cache(tmp_path, monkeypatch):
    """首次未命中与后续命中的返回值被外部原地修改，都不得污染缓存内容。"""
    clear_forecast_cache()
    db, _ = _prepare_db(tmp_path)
    counter = _count_queries(db, monkeypatch)
    quotas = [_agy_quota()]

    first_enriched, _ = attach_quota_forecasts(db, quotas, now_ts=NOW)
    baseline = copy.deepcopy(first_enriched)
    calls_first = counter[0]

    # 篡改首次未命中时拿到的返回值（含嵌套 model_breakdown）
    first_enriched[0]["forecasts"][0]["used_pct"] = 999.0
    first_enriched[0]["forecasts"][0]["note"] = "polluted"
    first_enriched[0]["forecasts"][0]["model_breakdown"].append({"model": "polluted"})

    second_enriched, _ = attach_quota_forecasts(db, quotas, now_ts=NOW)
    assert counter[0] == calls_first, "篡改返回值不应导致缓存失效"
    assert second_enriched == baseline

    # 篡改命中后拿到的副本，再次调用仍应返回未被污染的数据
    second_enriched[0]["forecasts"][0]["est_limit_tokens"] = -1
    third_enriched, _ = attach_quota_forecasts(db, quotas, now_ts=NOW)
    assert counter[0] == calls_first
    assert third_enriched == baseline


def test_plain_mock_db_bypasses_cache(tmp_path, monkeypatch):
    """无 usage_revision 的裸 mock db 不启用缓存，安全降级为每次实时计算。"""
    clear_forecast_cache()
    usage = {
        "tokens": 1_000_000,
        "priced_tokens": 1_000_000,
        "unpriced_tokens": 0,
        "input_tokens": 1_000_000,
        "cached_tokens": 0,
        "output_tokens": 0,
        "cost_usd": 1.0,
        "turns": 2,
        "cost_known_turns": 2,
        "by_model": [],
        "first_ts": NOW - 4 * 3600,
        "last_ts": NOW - 60,
    }
    counter = [0]

    class PlainDb:
        def get_setting(self, key, default=None):
            return default

        def set_setting(self, key, value):
            return None

        def query_window_usage(self, *args, **kwargs):
            counter[0] += 1
            return dict(usage)

    db = PlainDb()
    quotas = [_agy_quota()]
    first_enriched, _ = attach_quota_forecasts(db, quotas, now_ts=NOW)
    first_calls = counter[0]
    assert first_calls == 1
    assert len(first_enriched[0]["forecasts"]) == 1

    second_enriched, _ = attach_quota_forecasts(db, quotas, now_ts=NOW)
    assert counter[0] == first_calls * 2, "无版本号时每次调用都应重新扫库"
    assert second_enriched == first_enriched
