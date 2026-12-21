"""用量统计同源新鲜度字段（date_key / revision）回归测试。"""
from __future__ import annotations

import datetime
import re
import sqlite3
import types

import pytest

from modules import db as db_module
from modules.db import HubDatabase


def _ts_at(tz, day, hour=12, minute=0, second=0) -> float:
    return datetime.datetime(
        day.year, day.month, day.day, hour, minute, second, tzinfo=tz
    ).timestamp()


def _insert_message(db: HubDatabase, thread_id: str, *, created_at: float,
                    input_tokens: int = 100, output_tokens: int = 20) -> None:
    with sqlite3.connect(str(db.db_path), timeout=10) as conn:
        conn.execute(
            "INSERT INTO messages(thread_id, role, engine, model, content, status, "
            "input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, created_at) "
            "VALUES (?, 'assistant', 'codex', 'gpt-5', 'ok', 'done', ?, 10, ?, 5, 0.01, ?)",
            (thread_id, input_tokens, output_tokens, created_at),
        )
        conn.commit()


@pytest.fixture
def db(tmp_path):
    database = HubDatabase(tmp_path / 'freshness.db')
    yield database
    database.close()


def test_windows_share_same_date_key_and_revision(db):
    tz = db_module._app_tz()
    today = datetime.datetime.now(tz).date()
    thread_id = db.create_thread('新鲜度一致性')['id']
    _insert_message(db, thread_id, created_at=_ts_at(tz, today, 10, 0, 0),
                    input_tokens=100, output_tokens=20)

    seven = db.query_usage_analytics(7)
    thirty = db.query_usage_analytics(30)

    date_pattern = re.compile(r'^\d{4}-\d{2}-\d{2}$')
    rev_pattern = re.compile(r'^\d+:\d+$')
    for result in (seven, thirty):
        assert date_pattern.match(result['date_key'])
        assert result['date_key'] == today.isoformat()
        assert rev_pattern.match(result['revision'])
    assert seven['date_key'] == thirty['date_key']
    assert seven['revision'] == thirty['revision']

    assert seven['totals']['today_tokens'] == 120
    assert seven['totals']['today_tokens'] == seven['daily'][-1]['tokens']
    assert thirty['totals']['today_tokens'] == thirty['daily'][-1]['tokens']
    assert seven['totals']['today_tokens'] == thirty['totals']['today_tokens']


def test_new_message_bumps_revision_and_keeps_windows_consistent(db):
    tz = db_module._app_tz()
    today = datetime.datetime.now(tz).date()
    thread_id = db.create_thread('修订递增')['id']
    _insert_message(db, thread_id, created_at=_ts_at(tz, today, 10, 0, 0),
                    input_tokens=100, output_tokens=20)

    before_7 = db.query_usage_analytics(7)
    before_30 = db.query_usage_analytics(30)
    assert before_7['revision'] == before_30['revision']

    _insert_message(db, thread_id, created_at=_ts_at(tz, today, 11, 0, 0),
                    input_tokens=200, output_tokens=50)

    after_7 = db.query_usage_analytics(7)
    after_30 = db.query_usage_analytics(30)

    assert after_7['revision'] != before_7['revision']
    assert after_7['revision'] == after_30['revision']
    assert after_7['date_key'] == after_30['date_key'] == today.isoformat()
    assert after_7['totals']['today_tokens'] == 370
    assert after_7['totals']['today_tokens'] == after_30['totals']['today_tokens']
    assert after_7['daily'][-1]['tokens'] == after_30['daily'][-1]['tokens'] == 370

    before_pair = tuple(int(x) for x in before_7['revision'].split(':'))
    after_pair = tuple(int(x) for x in after_7['revision'].split(':'))
    assert after_pair > before_pair


def test_date_key_advances_across_day_and_skips_stale_cache(db, monkeypatch):
    tz = db_module._app_tz()
    now_real = datetime.datetime.now(tz)
    today = now_real.date()
    thread_id = db.create_thread('跨日推进')['id']
    _insert_message(db, thread_id, created_at=_ts_at(tz, today, 10, 0, 0),
                    input_tokens=100, output_tokens=20)

    day1 = db.query_usage_analytics(7)
    assert day1['date_key'] == today.isoformat()
    assert day1['totals']['today_tokens'] == 120

    tomorrow_dt = now_real + datetime.timedelta(days=1)
    tomorrow = tomorrow_dt.date()

    class FakeDateTime(datetime.datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return tomorrow_dt.replace(tzinfo=None)
            return tomorrow_dt.astimezone(tz)

    fake_datetime = types.SimpleNamespace(
        datetime=FakeDateTime,
        timedelta=datetime.timedelta,
        timezone=datetime.timezone,
        date=datetime.date,
    )
    monkeypatch.setattr(db_module, 'datetime', fake_datetime)

    day2 = db.query_usage_analytics(7)
    day2_30 = db.query_usage_analytics(30)

    assert day2['date_key'] == tomorrow.isoformat()
    assert day2['date_key'] != day1['date_key']
    assert day2_30['date_key'] == day2['date_key']
    # 跨日后不得复用前一日缓存：昨日记录不再计入今日 tokens，且 daily[-1] 为新日期。
    assert day2['totals']['today_tokens'] == 0
    assert day2_30['totals']['today_tokens'] == 0
    assert day2['daily'][-1]['tokens'] == 0
    assert day2['daily'][-1]['date'] == tomorrow.strftime('%m-%d')
    assert day2['revision'] == day2_30['revision']
