import asyncio
import json
import time
from unittest.mock import AsyncMock

import pytest

from modules import agy_quota_probe as agy, usage_core
from modules.cli_runners import StreamTurnAccumulator
from modules.db import HubDatabase
from modules.telemetry_core import resolve_model_rates


@pytest.mark.parametrize('headless', [True, False])
def test_probe_command(headless):
    bare = agy._agy_command(None, headless=headless)
    assert bare == ['/usr/local/bin/agy'] + (['-p', '/usage', '--output-format', 'json', '--print-timeout', '10s'] if headless else [])
    assert agy._agy_command('gemini-4-neon-xhigh', headless=headless) == bare + ['--model', 'gemini-4-neon-xhigh']
    assert agy.valid_agy_model('--help') is None


def test_probe_fallback(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path/'test.db')
    inspector = usage_core.QuotaInspector(None, db)
    probe = AsyncMock(return_value={'ok': True, 'windows': [{'window': '5h', 'used_pct': 10}]})
    monkeypatch.setattr(usage_core, 'probe_agy_quota_interactive', probe)
    monkeypatch.setattr(usage_core, 'has_local_auth', lambda *_: False)
    def check(expected, **kwargs):
        data = asyncio.run(inspector.query_agy_quota_now(**kwargs))
        assert data['queried_model'] == data['quota']['queried_model'] == probe.await_args.kwargs['model'] == expected
    check(None)
    db.set_setting('agy_default_model', 'default-id')
    check('default-id')
    db.create_thread(preferred_engine='agy', preferred_model='gemini-4-carbon-high')
    db.create_thread(preferred_engine='claude', preferred_model='ignored')
    check('gemini-4-carbon-high')
    check('gemini-4-neon-xhigh', model='gemini-4-neon-xhigh')
    db.close()


def test_both_window_resets():
    buckets = [dict(window=kind, remaining_fraction=.8, reset_time=date, reset_text=text) for kind, date, text in
               [('5h', '2026-12-02T15:00:00Z', 'in 4 hours'), ('weekly', '2026-12-08T00:00:00Z', 'Tuesday')]]
    rows = agy.parse_agy_usage_output(json.dumps({'command': {'data': {'groups': [{'buckets': buckets}]}}}))['windows']
    assert [(r['window'], r['reset_at'], r['reset_text']) for r in rows] == [(b['window'], b['reset_time'], b['reset_text']) for b in buckets]
    rows = agy.parse_agy_usage_output('5h used 20% resets in 4h\nWeekly used 10%\nResets Tuesday')['windows']
    assert [r['reset_text'] for r in rows] == ['in 4h', 'Tuesday']


def test_workbuddy_tool_steps_ignore_summary():
    acc = StreamTurnAccumulator('workbuddy')
    def feed(kind, name, inputs, output):
        msg = dict(usage=dict(input_tokens=inputs, cache_read_input_tokens=inputs//2, output_tokens=output),
                   content=[dict(type='tool_use', id=name, name='检查')])
        if name:
            msg['id'] = name
        acc.feed_line(json.dumps(dict(type=kind, message=msg)))
    feed('assistant', 'a', 20, 2)
    feed('assistant', 'a', 20, 3)
    feed('assistant', 'b', 40, 8)
    feed('result', 'previous', 900, 15)
    feed('summary', None, 400, 20)
    acc.feed_line(json.dumps({'type': 'result', 'result': {'usage': {'input_tokens': 1200, 'output_tokens': 55}}}))
    assert (len(acc.api_steps), acc.input_tokens, acc.cached_tokens, acc.output_tokens) == (2, 60, 30, 11)


@pytest.mark.parametrize('model,rows,expected', [
    ('alpha-high', {'alpha-high': 20, 'alpha': 30}, 20), ('ALPHA', {'alpha-20261201-high': 11, 'beta': 50}, 11),
    ('opus', {'claude-opus-4-6': 7, 'haiku': 11}, 7), ('sonnet', {'claude-sonnet-4': 9, 'opus': 11}, 9),
    ('claude-haiku-4', {'haiku': 4, 'opus': 8}, 4), ('', {'actual': 10}, 10),
    ('different', {'actual': 19}, 0), ('unknown', {'a': 9, 'b': 20}, 0), ('', {'a': 5, 'b': 15}, 0),
    ('Alpha', {'Alpha': 20, 'ALPHA': 20}, 0), ('', {'a': 15, 'b': 15}, 15)])
def test_model_usage(model, rows, expected):
    acc = StreamTurnAccumulator('claude', model=model)
    acc.feed_line(json.dumps({'modelUsage': {name: {'contextWindow': size} for name, size in rows.items()}}))
    assert acc.context_window == expected


@pytest.mark.parametrize('model,prices', [('gemini-4-carbon', (4,.20,20)), ('gemini-4-carbon-high', (4,.20,20)),
    ('gemini-4-neon', (3,.15,15)), ('gemini-4-neon-xhigh', (3,.15,15)), ('gemini-4-hydrogen', (1.50,.075,7.50)),
    ('kimi-k3.1-pro', (2,.2,10)), ('hy4flash-free', (0,0,0))])
def test_rates(model, prices):
    rates = resolve_model_rates('', model)
    assert rates['pricing_known'] and tuple(rates[key] for key in ('in_per_1m', 'cache_per_1m', 'out_per_1m')) == prices


def test_usage_reprices_legacy_agy_snapshots_without_writes(tmp_path):
    """统计与额度窗口只用精确步骤纠正 AGY 累计量，不改写历史行。"""
    db = HubDatabase(tmp_path / 'usage.db')
    try:
        thread = db.create_thread('统计校验')['id']
        now = time.time()
        steps = [
            dict(exact_usage=True, input_tokens=1_000_000, cached_tokens=400_000,
                 output_tokens=100_000, reasoning_tokens=40_000),
            dict(exact_usage=True, input_tokens=1_000_000, cached_tokens=600_000,
                 output_tokens=100_000, reasoning_tokens=60_000),
        ]
        mixed = [steps[0], dict(steps[1], exact_usage=False)]
        fixtures = [
            (now, json.dumps({'api_steps': steps}, separators=(',', ':'))),
            (now - 20 * 86400, json.dumps({'api_steps': steps})),
            (now - 20 * 86400, json.dumps({'api_steps': mixed})),
        ]
        with db._lock, db._connect() as conn:
            conn.executemany(
                """INSERT INTO messages
                    (thread_id, role, engine, model, content, status, created_at, stage_metrics_json,
                     input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd)
                   VALUES (?, 'assistant', 'agy', 'gemini-4-neon', '', 'done', ?, ?,
                           3000000, 2000000, 300000, 150000, 99)""",
                [(thread, timestamp, snapshot) for timestamp, snapshot in fixtures],
            )
        recent = db.query_usage_analytics(7)
        assert recent['totals']['total_tokens'] == 2_200_000
        assert recent['daily'][-1]['cached_tokens'] == 1_000_000
        assert recent['by_model'][0]['reasoning_tokens'] == 100_000
        assert recent['totals']['cost_usd'] == 6.15
        longer = db.query_usage_analytics(30)
        assert longer['totals']['cost_usd'] == 20.1
        assert longer['all_time_by_engine'] == recent['all_time_by_engine'] == {
            'agy': {'turns': 3, 'tokens': 7_700_000, 'cost_usd': 20.1},
        }
        window = db.query_window_usage('agy', now - 21 * 86400, now, model_group='gemini')
        assert window['input_tokens'] == 7_000_000
        assert window['cached_tokens'] == 4_000_000
        assert window['output_tokens'] == 700_000
        assert window['by_model'][0]['reasoning_tokens'] == window['reasoning_tokens'] == 350_000
        assert window['cost_usd'] == 20.1
        with db._lock, db._connect() as conn:
            stored = conn.execute(
                'SELECT input_tokens, cached_tokens, output_tokens, reasoning_tokens, cost_usd, stage_metrics_json '
                'FROM messages ORDER BY id',
            ).fetchall()
        assert [tuple(row) for row in stored] == [
            (3_000_000, 2_000_000, 300_000, 150_000, 99, snapshot) for _, snapshot in fixtures
        ]
    finally:
        db.close()
