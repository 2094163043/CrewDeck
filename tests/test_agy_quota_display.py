import asyncio
import json
from unittest.mock import AsyncMock

from modules import usage_core
from modules.agy_quota_probe import parse_agy_usage_output


def test_official_buckets():
    buckets = [dict(window='weekly', remaining_fraction=1, reset_time='1970-01-01T00:00:00Z'),
               dict(window='5h', remaining_fraction=.956, reset_time='2026-12-01T21:42:21Z')]
    payload = {'command': {'data': {'groups': [{'name': 'Gemini Models', 'buckets': buckets}]}}}
    weekly, short = parse_agy_usage_output(json.dumps(payload))['windows']
    assert weekly['used_pct'] == 0 and 'reset_at_iso' not in weekly
    assert (short['window'], short['used_pct'], short['reset_at_iso']) == ('5h', 4.4, buckets[1]['reset_time'])


def test_failed_query_keeps_snapshot(monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    wins = [{'window': '5h', 'label': 'Gemini 5h', 'used_pct': 4.4}]
    monkeypatch.setattr(usage_core, 'probe_agy_quota_interactive', AsyncMock(side_effect=[
        {'ok': True, 'windows': wins}, {'ok': True, 'windows': []}]))
    good = asyncio.run(inspector.query_agy_quota_now())
    failed = asyncio.run(inspector.query_agy_quota_now())
    assert good['ok'] and not failed['ok'] and failed['quota']['stale']
    assert failed['quota']['windows'] == wins
    assert failed['quota']['updated_at'] == good['quota']['updated_at']
