"""账号中途切号分段记账与三档 429 限流周期用量回归测试。"""
from __future__ import annotations

import asyncio
import datetime
import json
import sqlite3
import time
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from modules import account_failover as af
from modules import engine_accounts as ea
from modules import http_routes as hr
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


def _insert_message(db_path, thread_id, *, engine, model, input_tokens=0, cached_tokens=0,
                    output_tokens=0, reasoning_tokens=0, cost_usd=0.0, stage_metrics=None,
                    created_at=None):
    created = time.time() if created_at is None else created_at
    conn = sqlite3.connect(db_path)
    try:
        cur = conn.execute(
            "INSERT INTO messages(thread_id, role, engine, model, input_tokens, cached_tokens, "
            "output_tokens, reasoning_tokens, cost_usd, stage_metrics_json, created_at) "
            "VALUES (?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (thread_id, engine, model, input_tokens, cached_tokens, output_tokens,
             reasoning_tokens, cost_usd, json.dumps(stage_metrics or {}), created),
        )
        msg_id = int(cur.lastrowid)
        conn.commit()
    finally:
        conn.close()
    return msg_id


def _insert_run(db_path, run_id, thread_id, *, engine, model, input_tokens=0, cached_tokens=0,
                output_tokens=0, reasoning_tokens=0, cost_usd=0.0, stage_metrics=None,
                created_at=None):
    created = time.time() if created_at is None else created_at
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "INSERT INTO subagent_runs(id, thread_id, harness, model, status, input_tokens, "
            "cached_tokens, output_tokens, reasoning_tokens, cost_usd, stage_metrics_json, "
            "created_at, updated_at) VALUES (?, ?, ?, ?, 'done', ?, ?, ?, ?, ?, ?, ?, ?)",
            (run_id, thread_id, engine, model, input_tokens, cached_tokens, output_tokens,
             reasoning_tokens, cost_usd, json.dumps(stage_metrics or {}), created, created),
        )
        conn.commit()
    finally:
        conn.close()


def test_account_records_split_single_and_multiple_switches(tmp_path):
    db_path = tmp_path / 'split.db'
    db = HubDatabase(db_path)
    try:
        tid = db.create_thread('切号分段')['id']
        now = time.time()
        _insert_message(
            db_path, tid, engine='workbuddy_intl', model='m-new',
            input_tokens=100, cached_tokens=10, output_tokens=50, reasoning_tokens=5,
            cost_usd=0.15,
            stage_metrics={
                'account_id': 'acct-new',
                'account_label': '新号',
                'account_usage_segments': [{
                    'account_id': 'acct-old',
                    'account_label': '旧号',
                    'model': 'm-old',
                    'input_tokens': 60,
                    'cached_tokens': 6,
                    'output_tokens': 20,
                    'reasoning_tokens': 2,
                    'cost_usd': 0.06,
                    'started_at': now - 100,
                    'ended_at': now - 50,
                }],
            },
            created_at=now,
        )
        _insert_run(
            db_path, 'run-split', tid, engine='workbuddy_intl', model='r-new',
            input_tokens=300, output_tokens=60, cost_usd=0.3,
            stage_metrics={
                'account_id': 'acct-new',
                'account_usage_segments': [
                    {'account_id': 'acct-old-1', 'account_label': '旧号一',
                     'model': 'r-old-1', 'input_tokens': 100, 'output_tokens': 20,
                     'cost_usd': 0.1, 'started_at': now - 300, 'ended_at': now - 200},
                    {'account_id': 'acct-old-2', 'account_label': 'a' * 32,
                     'model': 'r-old-2', 'input_tokens': 100, 'output_tokens': 20,
                     'cost_usd': 0.1, 'started_at': now - 200, 'ended_at': now - 100},
                ],
            },
            created_at=now,
        )

        rows = db.query_account_model_usage(days=7)
        by_account = {row['account_id']: row for row in rows}
        old = by_account['acct-old']
        assert old['historical_account_name'] == '旧号'
        assert old['total_tokens'] == 80 and old['cost_usd'] == pytest.approx(0.06)
        assert old['models'][0]['model'] == 'm-old'
        new = by_account['acct-new']
        assert new['total_tokens'] == 70 + 120
        assert new['cost_usd'] == pytest.approx(0.19)
        old1 = by_account['acct-old-1']
        assert old1['historical_account_name'] == '旧号一'
        assert old1['total_tokens'] == 120
        old2 = by_account['acct-old-2']
        # 32 位十六进制 UUID 不作为历史展示名。
        assert old2['historical_account_name'] == ''
        assert old2['total_tokens'] == 120

        analytics = db.query_usage_analytics(days=7)
        assert sum(row['total_tokens'] for row in rows) == analytics['totals']['total_tokens']
        assert sum(row['cost_usd'] for row in rows) == pytest.approx(
            analytics['totals']['cost_usd'], abs=1e-6)
    finally:
        db.close()


def test_account_records_tolerate_invalid_segments_payloads():
    assert HubDatabase._parse_account_usage_segments(None) == []
    assert HubDatabase._parse_account_usage_segments('') == []
    assert HubDatabase._parse_account_usage_segments('   ') == []
    assert HubDatabase._parse_account_usage_segments('{bad json') == []
    assert HubDatabase._parse_account_usage_segments('{"a": 1}') == []
    parsed = HubDatabase._parse_account_usage_segments('[{"account_id": "a"}]')
    assert parsed == [{'account_id': 'a'}]


def test_daily_by_account_slices_switch_segments_across_midnight(tmp_path):
    db_path = tmp_path / 'midnight.db'
    db = HubDatabase(db_path)
    tz = datetime.timezone(datetime.timedelta(hours=8))
    today_start = datetime.datetime.now(tz).replace(hour=0, minute=0, second=0, microsecond=0)
    yesterday_ts = (today_start - datetime.timedelta(hours=1)).timestamp()
    today_ts = (today_start + datetime.timedelta(hours=1)).timestamp()
    try:
        tid = db.create_thread('跨午夜')['id']
        _insert_message(
            db_path, tid, engine='workbuddy_intl', model='m',
            input_tokens=40, output_tokens=10, cost_usd=0.05,
            stage_metrics={
                'account_id': 'acct-today',
                'account_usage_segments': [{
                    'account_id': 'acct-yesterday',
                    'account_label': '昨日号',
                    'model': 'm-old',
                    'input_tokens': 30,
                    'output_tokens': 10,
                    'cost_usd': 0.04,
                    'started_at': yesterday_ts - 60,
                    'ended_at': yesterday_ts,
                }],
            },
            created_at=today_ts,
        )
        analytics = db.query_usage_analytics(days=2)
        by_date = {day['date']: day['by_account'] for day in analytics['daily']}
        yesterday_key = (today_start - datetime.timedelta(days=1)).strftime('%m-%d')
        today_key = today_start.strftime('%m-%d')
        y_rows = {row['account_id']: row for row in by_date[yesterday_key]}
        t_rows = {row['account_id']: row for row in by_date[today_key]}
        assert y_rows['acct-yesterday']['total_tokens'] == 40
        assert y_rows['acct-yesterday']['historical_account_name'] == '昨日号'
        assert 'acct-today' not in y_rows
        assert t_rows['acct-today']['total_tokens'] == 10
        assert 'acct-yesterday' not in t_rows
    finally:
        db.close()


def test_incremental_refresh_matches_full_rebuild_after_segment_update(tmp_path):
    db_path = tmp_path / 'incremental.db'
    db = HubDatabase(db_path)
    try:
        tid = db.create_thread('增量刷新')['id']
        now = time.time()
        msg_id = _insert_message(
            db_path, tid, engine='workbuddy_intl', model='m',
            input_tokens=100, output_tokens=40, cost_usd=0.1,
            stage_metrics={
                'account_id': 'acct-new',
                'account_usage_segments': [{
                    'account_id': 'acct-old', 'account_label': '旧号',
                    'model': 'm', 'input_tokens': 60, 'output_tokens': 20,
                    'cost_usd': 0.06, 'started_at': now - 10, 'ended_at': now - 5,
                }],
            },
            created_at=now,
        )
        initial = {row['account_id']: row for row in db.query_account_model_usage(days=7)}
        assert initial['acct-old']['total_tokens'] == 80
        assert initial['acct-new']['total_tokens'] == 60

        # 更新为新的切号分段，触发 mutation_seq 增量刷新。
        db.update_message(
            msg_id,
            input_tokens=150,
            output_tokens=50,
            cost_usd=0.16,
            stage_metrics={
                'account_id': 'acct-new',
                'account_usage_segments': [
                    {'account_id': 'acct-old', 'account_label': '旧号',
                     'model': 'm', 'input_tokens': 40, 'output_tokens': 10,
                     'cost_usd': 0.04, 'started_at': now - 20, 'ended_at': now - 15},
                    {'account_id': 'acct-old-2', 'account_label': '旧号二',
                     'model': 'm', 'input_tokens': 60, 'output_tokens': 20,
                     'cost_usd': 0.06, 'started_at': now - 15, 'ended_at': now - 5},
                ],
            },
        )
        incremental = db.query_account_model_usage(days=7)
        fresh_db = HubDatabase(db_path)
        try:
            full = fresh_db.query_account_model_usage(days=7)
        finally:
            fresh_db.close()
        assert incremental == full
        by_account = {row['account_id']: row for row in incremental}
        assert by_account['acct-old']['total_tokens'] == 50
        assert by_account['acct-old-2']['total_tokens'] == 80
        assert by_account['acct-new']['total_tokens'] == 70
    finally:
        db.close()


def test_query_account_window_usage_cross_midnight_24h(tmp_path):
    db_path = tmp_path / 'window.db'
    db = HubDatabase(db_path)
    tz = datetime.timezone(datetime.timedelta(hours=8))
    today_start = datetime.datetime.now(tz).replace(hour=0, minute=0, second=0, microsecond=0)
    now_ts = (today_start + datetime.timedelta(hours=10)).timestamp()
    today_ts = (today_start + datetime.timedelta(hours=9)).timestamp()
    last_night_ts = (today_start - datetime.timedelta(hours=1)).timestamp()
    too_old_ts = now_ts - 25 * 3600
    try:
        tid = db.create_thread('窗口聚合')['id']
        _insert_message(db_path, tid, engine='workbuddy_intl', model='m',
                        input_tokens=28_000_000, output_tokens=0, created_at=today_ts,
                        stage_metrics={'account_id': 'acct-current'})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='m',
                        input_tokens=6_000_000, output_tokens=0, created_at=last_night_ts,
                        stage_metrics={'account_id': 'acct-current'})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='m',
                        input_tokens=1_000_000, output_tokens=0, created_at=too_old_ts,
                        stage_metrics={'account_id': 'acct-current'})
        _insert_run(
            db_path, 'run-pre-switch', tid, engine='workbuddy_intl', model='m',
            input_tokens=2_000_000, output_tokens=0, cost_usd=0.02,
            stage_metrics={
                'account_id': 'acct-current',
                'account_usage_segments': [{
                    'account_id': 'acct-old', 'account_label': '切号前',
                    'model': 'm', 'input_tokens': 2_000_000, 'output_tokens': 0,
                    'cost_usd': 0.02, 'started_at': last_night_ts - 10,
                    'ended_at': last_night_ts,
                }],
            },
            created_at=today_ts,
        )
        since = now_ts - 86400
        result = db.query_account_window_usage([
            {'key': 'current', 'engine': 'workbuddy_intl', 'account_id': 'acct-current',
             'since_ts': since, 'until_ts': None},
            {'key': 'both', 'engine': 'workbuddy_intl',
             'account_ids': ['acct-current', 'acct-old'], 'since_ts': since, 'until_ts': None},
            {'key': 'old', 'engine': 'workbuddy_intl', 'account_id': 'acct-old',
             'since_ts': since, 'until_ts': None},
            {'key': 'empty', 'engine': 'workbuddy_intl', 'account_id': 'missing',
             'since_ts': since, 'until_ts': None},
        ])
        assert result['current']['total_tokens'] == 34_000_000
        assert result['current']['input_tokens'] == 34_000_000
        assert result['old']['total_tokens'] == 2_000_000
        assert result['both']['total_tokens'] == 36_000_000
        assert result['empty']['total_tokens'] == 0
        assert result['empty']['calls'] == 0
    finally:
        db.close()


def test_resolve_account_cycle_spec_three_tiers():
    now = 1_800_000_000.0

    # 档位 A(a)：WorkBuddy 国际站活跃 429 冷却固定 24h 精确周期。
    until = now + 7200
    spec = hr._resolve_account_cycle_spec(
        'workbuddy_intl', {'logged_in': True, 'windows': []},
        [{'until': until, 'is_429': True, 'kind': 'exhausted'}], None, now)
    assert spec['mode'] == 'exact' and spec['source'] == 'cooldown'
    assert spec['until_ts'] == until and spec['since_ts'] == until - 86400
    assert spec['window_sec'] == 86400 and spec['window_label'] == '24h 限流周期'

    # 其他引擎优先匹配 reset_at 最接近冷却 until 的窗口时长，否则默认 5h。
    spec = hr._resolve_account_cycle_spec(
        'codex',
        {'logged_in': True, 'windows': [
            {'label': '5 小时窗口', 'reset_at': int(until - 120)},
            {'label': '7 天周限额', 'reset_at': int(until + 604800)},
        ]},
        [{'until': until, 'is_429': True, 'kind': 'rate_limit'}], None, now)
    assert spec['window_sec'] == 18000 and spec['window_label'] == '5h 限流周期'
    assert spec['since_ts'] == until - 18000
    spec_default = hr._resolve_account_cycle_spec(
        'codex', {'logged_in': True, 'windows': []},
        [{'until': until, 'is_429': True}], None, now)
    assert spec_default['window_sec'] == 18000
    # 优先 429/exhausted 冷却桶。
    spec_priority = hr._resolve_account_cycle_spec(
        'codex', {'windows': []},
        [{'until': now + 1000, 'is_429': False, 'kind': 'rate_limit'},
         {'until': now + 500, 'is_429': True, 'kind': 'exhausted'}], None, now)
    assert spec_priority['until_ts'] == now + 500

    # 档位 A(b)：无活跃冷却但存在有效配额重置窗口，优先最短主周期窗。
    reset_5h = now + 2 * 3600
    reset_7d = now + 3 * 86400
    iso = lambda ts: datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).isoformat().replace('+00:00', 'Z')
    spec = hr._resolve_account_cycle_spec(
        'claude',
        {'logged_in': True, 'windows': [
            {'label': '7 天周限额', 'reset_at_iso': iso(reset_7d), 'is_primary': True},
            {'label': '5 小时窗口', 'reset_at_iso': iso(reset_5h)},
        ]},
        [], None, now)
    assert spec['mode'] == 'exact' and spec['source'] == 'quota_window'
    assert spec['window_sec'] == 18000 and spec['window_label'] == '5h 周期'
    assert spec['since_ts'] == reset_5h - 18000 and spec['until_ts'] == reset_5h

    # 档位 B：WorkBuddy 国际站未登出、无精确窗口，按近 24h 预估；过期冷却作为下界。
    spec = hr._resolve_account_cycle_spec(
        'workbuddy_intl', {'logged_in': True, 'windows': []}, [], None, now)
    assert spec['mode'] == 'estimated' and spec['source'] == 'rolling_24h'
    assert spec['since_ts'] == now - 86400 and spec['until_ts'] is None
    assert spec['window_hours'] == 24.0 and spec['window_label'] == '近 24h（预估周期）'
    spec_expired = hr._resolve_account_cycle_spec(
        'workbuddy_intl', {'windows': []}, [], now - 3600, now)
    assert spec_expired['since_ts'] == now - 3600

    # 档位 C：自定义 API、未登录、无窗口无冷却账号返回 None。
    assert hr._resolve_account_cycle_spec(
        'workbuddy_intl', {'logged_in': False, 'windows': []}, [], None, now) is None
    assert hr._resolve_account_cycle_spec(
        'agy', {'logged_in': True, 'windows': []}, [], None, now) is None
    assert hr._resolve_account_cycle_spec(
        'workbuddy', {'logged_in': True, 'windows': []}, [], None, now) is None
    assert hr._resolve_account_cycle_spec(
        'agy', {'logged_in': True, 'windows': [{'label': '5 小时窗口', 'reset_at': int(now - 1)}]},
        [], None, now) is None


def _build_app(monkeypatch, db, tmp_path):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(hr, 'list_custom_providers', lambda *_a, **_kw: [])
    monkeypatch.setattr(hr, 'with_provider_budgets', lambda _db, providers: providers)
    monkeypatch.setattr(hr, 'attach_quota_forecasts', lambda _db, quotas: (quotas, []))
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', AsyncMock(return_value=[]))
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas',
                        AsyncMock(return_value={}))
    router = LocalExitProxyRouter()
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    return hr.build_api_app(db, router, ThreadRunManager(db, router))


def _get(app, path):
    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
            return await client.get(path)
    return asyncio.run(run())


def test_quotas_endpoint_attaches_cycle_usage_without_polluting_cache(tmp_path, monkeypatch):
    db_path = tmp_path / 'quotas.db'
    db = HubDatabase(db_path)
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    try:
        ea.change(db, 'workbuddy_intl', name='国际一号')
        second = ea.change(db, 'workbuddy_intl', name='国际二号')['items'][-1]['id']
        ea.change(db, 'workbuddy_intl', activate=second)
        group = ea.accounts(db, 'workbuddy_intl')
        items = list(group['items'])
        assert len(items) >= 2
        first_id = str(items[0]['id'])
        second_id = str(second)
        now = time.time()
        tid = db.create_thread('周期接口')['id']
        _insert_message(db_path, tid, engine='workbuddy_intl', model='m',
                        input_tokens=28_000_000, output_tokens=0, created_at=now - 60,
                        stage_metrics={'account_id': second_id})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='m',
                        input_tokens=6_000_000, output_tokens=0, created_at=now - 3600,
                        stage_metrics={'account_id': second_id})
        _insert_run(
            db_path, 'run-old', tid, engine='workbuddy_intl', model='m',
            input_tokens=2_000_000, output_tokens=0,
            stage_metrics={
                'account_id': second_id,
                'account_usage_segments': [{
                    'account_id': first_id, 'account_label': '国际一号',
                    'model': 'm', 'input_tokens': 2_000_000, 'output_tokens': 0,
                    'cost_usd': 0.0, 'started_at': now - 4000, 'ended_at': now - 3500,
                }],
            },
            created_at=now - 3000,
        )
        original_cards = [
            {
                'engine': 'workbuddy_intl',
                'account_id': str(item['id']),
                'account_label': str(item.get('name') or item['id']),
                'is_active': str(item['id']) == str(group['active']),
                'updated_at': 1,
                'logged_in': True,
                'windows': [],
            }
            for item in items
        ]
        monkeypatch.setattr(
            usage_core.QuotaInspector, 'inspect_engine_accounts',
            AsyncMock(return_value=original_cards))
        app = _build_app(monkeypatch, db, tmp_path)
        try:
            response = _get(app, '/api/engine-accounts/workbuddy_intl/quotas')
            assert response.status_code == 200, response.text
            body = response.json()
            cards = {str(card['account_id']): card for card in body['accounts']}
            active_cycle = cards[second_id]['cycle_usage']
            assert active_cycle['mode'] == 'estimated'
            assert active_cycle['source'] == 'rolling_24h'
            assert active_cycle['window_label'] == '近 24h（预估周期）'
            assert active_cycle['total_tokens'] == 34_000_000
            old_cycle = cards[first_id]['cycle_usage']
            assert old_cycle['total_tokens'] == 2_000_000
            # 路由必须只写浅拷贝卡片，不得污染多账号缓存中的原始 dict。
            assert all('cycle_usage' not in card for card in original_cards)

            # /api/usage/summary 非 quotas_only 路径同样给顶层 q 与子卡片挂 cycle_usage。
            monkeypatch.setattr(
                usage_core.QuotaInspector, 'get_all_quotas',
                AsyncMock(return_value=[dict(engine='workbuddy_intl', logged_in=True,
                                             windows=[], updated_at=1)]))
            summary = _get(app, '/api/usage/summary?days=7')
            assert summary.status_code == 200, summary.text
            quota_card = next(q for q in summary.json()['quotas']
                              if q.get('engine') == 'workbuddy_intl')
            assert quota_card['cycle_usage']['total_tokens'] == 34_000_000
            sub_cards = {str(card['account_id']): card
                         for card in quota_card['accounts_quotas']}
            assert sub_cards[second_id]['cycle_usage']['total_tokens'] == 34_000_000
            assert all('cycle_usage' not in card for card in original_cards)

            # quotas_only 快速路径跳过周期用量聚合。
            monkeypatch.setattr(
                db, 'query_account_window_usage',
                Mock(side_effect=AssertionError('quotas_only 不应聚合周期用量')))
            fast = _get(app, '/api/usage/summary?quotas_only=true')
            assert fast.status_code == 200, fast.text
        finally:
            asyncio.run(app.state.stop_quota_prefetch())
    finally:
        db.close()


def test_query_account_window_usage_filters_by_model_and_matcher(tmp_path):
    """按 model / models / model_matcher 精确过滤模型消耗，不混入前缀相似的其它模型。"""
    db_path = tmp_path / 'model_filter.db'
    db = HubDatabase(db_path)
    try:
        tid = db.create_thread('模型过滤')['id']
        now = time.time()
        # 同一账号：deepseek-v4.1-flash 34M，deepseek-v4.1-flash-sg 15M。
        _insert_message(db_path, tid, engine='workbuddy_intl', model='deepseek-v4.1-flash',
                        input_tokens=34_000_000, output_tokens=0, created_at=now - 60,
                        stage_metrics={'account_id': 'acct-model'})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='deepseek-v4.1-flash-sg',
                        input_tokens=15_000_000, output_tokens=0, created_at=now - 120,
                        stage_metrics={'account_id': 'acct-model'})
        since = now - 86400
        result = db.query_account_window_usage([
            {'key': 'all', 'engine': 'workbuddy_intl', 'account_id': 'acct-model',
             'since_ts': since, 'until_ts': None},
            {'key': 'exact', 'engine': 'workbuddy_intl', 'account_id': 'acct-model',
             'since_ts': since, 'until_ts': None, 'model': 'deepseek-v4.1-flash'},
            {'key': 'models_ci', 'engine': 'workbuddy_intl', 'account_id': 'acct-model',
             'since_ts': since, 'until_ts': None, 'models': ['DeepSeek-V4.1-Flash']},
            {'key': 'matcher', 'engine': 'workbuddy_intl', 'account_id': 'acct-model',
             'since_ts': since, 'until_ts': None,
             'model_matcher': lambda m: af.model_bucket('workbuddy_intl', m) == 'deepseek-v4.1-flash'},
        ])
        # 不传过滤保持全账号汇总，返回 49M。
        assert result['all']['total_tokens'] == 49_000_000
        # 过滤精确模型只返回 34M，不混入 -sg 的 15M。
        assert result['exact']['total_tokens'] == 34_000_000
        assert result['models_ci']['total_tokens'] == 34_000_000
        assert result['matcher']['total_tokens'] == 34_000_000
    finally:
        db.close()


def _make_two_accounts(db):
    ea.change(db, 'workbuddy_intl', name='国际一号')
    second = ea.change(db, 'workbuddy_intl', name='国际二号')['items'][-1]['id']
    ea.change(db, 'workbuddy_intl', activate=second)
    group = ea.accounts(db, 'workbuddy_intl')
    items = list(group['items'])
    return str(items[0]['id']), str(second)


def _cards_for(items, *, logged_in=True):
    return [
        {
            'engine': 'workbuddy_intl',
            'account_id': str(item['id']),
            'account_label': str(item.get('name') or item['id']),
            'is_active': bool(item.get('active')),
            'updated_at': 1,
            'logged_in': logged_in,
            'windows': [],
        }
        for item in items
    ]


def test_single_model_429_cycle_usage_scoped_to_model(tmp_path, monkeypatch):
    """单模型 429 仅统计该模型本周期消耗，并同步挂载到浅拷贝冷却条目。"""
    db_path = tmp_path / 'single_model.db'
    db = HubDatabase(db_path)
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    try:
        _first_id, second_id = _make_two_accounts(db)
        group = ea.accounts(db, 'workbuddy_intl')
        items = list(group['items'])
        now = time.time()
        tid = db.create_thread('单模型周期')['id']
        _insert_message(db_path, tid, engine='workbuddy_intl', model='deepseek-v4.1-flash',
                        input_tokens=34_000_000, output_tokens=0, created_at=now - 60,
                        stage_metrics={'account_id': second_id})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='hy3',
                        input_tokens=10_000_000, output_tokens=0, created_at=now - 120,
                        stage_metrics={'account_id': second_id})
        # 记录单模型 429 冷却（bucket 为具体模型名），捕获原始冷却列表验证不被原地污染。
        # 测试账号未写入真实登录凭据，关闭身份核对避免冷却被自愈清理。
        monkeypatch.setattr(af, 'reconcile_account_cooldowns', lambda *_a, **_kw: {})
        af.mark_account_exhausted(
            db, 'workbuddy_intl', second_id, 'deepseek-v4.1-flash',
            reset_at=now + 7200, now=now, reason='HTTP 429 rate limit')
        original_cds = af.list_active_cooldowns(db)
        assert original_cds and original_cds[0]['bucket'] == 'deepseek-v4.1-flash'
        monkeypatch.setattr(af, 'list_active_cooldowns', lambda *_a, **_kw: original_cds)
        cards = _cards_for(items)
        monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts',
                            AsyncMock(return_value=cards))
        app = _build_app(monkeypatch, db, tmp_path)
        try:
            response = _get(app, '/api/engine-accounts/workbuddy_intl/quotas')
            assert response.status_code == 200, response.text
            body = response.json()
            card = {str(c['account_id']): c for c in body['accounts']}[second_id]
            cycle = card['cycle_usage']
            assert cycle['scope'] == 'model'
            assert cycle['model'] == 'deepseek-v4.1-flash'
            assert cycle['bucket'] == 'deepseek-v4.1-flash'
            # 仅统计命中模型 34M，不混入同账号 hy3 的 10M。
            assert cycle['total_tokens'] == 34_000_000
            cd = card['cooldowns'][0]
            assert cd['cycle_usage']['scope'] == 'model'
            assert cd['cycle_usage']['total_tokens'] == 34_000_000
            assert cd['cycle_usage']['window_label'] == '24h 限流周期'
            # 原始冷却 dict 不得被挂上 cycle_usage。
            assert all('cycle_usage' not in item for item in original_cds)
            assert all('cycle_usage' not in item for item in cards)
        finally:
            asyncio.run(app.state.stop_quota_prefetch())
    finally:
        db.close()


def test_two_models_rate_limited_simultaneously_isolated_and_by_model(tmp_path, monkeypatch):
    """同账号两个模型同时 429：各自周期消耗互不串联，顶层附带 by_model 两项独立摘要。"""
    db_path = tmp_path / 'two_models.db'
    db = HubDatabase(db_path)
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    try:
        _first_id, second_id = _make_two_accounts(db)
        group = ea.accounts(db, 'workbuddy_intl')
        items = list(group['items'])
        now = time.time()
        tid = db.create_thread('多模型周期')['id']
        _insert_message(db_path, tid, engine='workbuddy_intl', model='deepseek-v4.1-flash',
                        input_tokens=34_000_000, output_tokens=0, created_at=now - 60,
                        stage_metrics={'account_id': second_id})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='hy3',
                        input_tokens=12_000_000, output_tokens=0, created_at=now - 90,
                        stage_metrics={'account_id': second_id})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='other-model',
                        input_tokens=3_000_000, output_tokens=0, created_at=now - 120,
                        stage_metrics={'account_id': second_id})
        monkeypatch.setattr(af, 'reconcile_account_cooldowns', lambda *_a, **_kw: {})
        af.mark_account_exhausted(
            db, 'workbuddy_intl', second_id, 'deepseek-v4.1-flash',
            reset_at=now + 7200, now=now, reason='HTTP 429 rate limit')
        af.mark_account_exhausted(
            db, 'workbuddy_intl', second_id, 'hy3',
            reset_at=now + 5400, now=now, reason='HTTP 429 rate limit')
        original_cds = af.list_active_cooldowns(db)
        assert len(original_cds) == 2
        monkeypatch.setattr(af, 'list_active_cooldowns', lambda *_a, **_kw: original_cds)
        cards = _cards_for(items)
        monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts',
                            AsyncMock(return_value=cards))
        app = _build_app(monkeypatch, db, tmp_path)
        try:
            response = _get(app, '/api/engine-accounts/workbuddy_intl/quotas')
            assert response.status_code == 200, response.text
            body = response.json()
            card = {str(c['account_id']): c for c in body['accounts']}[second_id]
            cycle = card['cycle_usage']
            by_model = cycle.get('by_model')
            assert isinstance(by_model, list) and len(by_model) == 2
            summary = {item['bucket']: item for item in by_model}
            assert summary['deepseek-v4.1-flash']['total_tokens'] == 34_000_000
            assert summary['hy3']['total_tokens'] == 12_000_000
            for item in by_model:
                for field in ('model', 'bucket', 'window_label', 'since_ts',
                              'until_ts', 'total_tokens', 'calls', 'cost_usd'):
                    assert field in item
            cd_by_bucket = {cd['bucket']: cd for cd in card['cooldowns']}
            assert cd_by_bucket['deepseek-v4.1-flash']['cycle_usage']['total_tokens'] == 34_000_000
            assert cd_by_bucket['hy3']['cycle_usage']['total_tokens'] == 12_000_000
            # 各自 cd['cycle_usage'] 互不串联，且不包含第三个模型的 3M。
            assert cd_by_bucket['deepseek-v4.1-flash']['cycle_usage']['model'] == 'deepseek-v4.1-flash'
            assert cd_by_bucket['hy3']['cycle_usage']['model'] == 'hy3'
            assert all('cycle_usage' not in item for item in original_cds)
        finally:
            asyncio.run(app.state.stop_quota_prefetch())
    finally:
        db.close()


def test_workbuddy_credits_exhausted_and_estimated_24h_exclude_paid_models(tmp_path, monkeypatch):
    """积分耗尽不伪造整号 429 周期卡；WorkBuddy 429 周期卡与近 24h 预估周期均剔除付费积分模型。"""
    db_path = tmp_path / 'all_bucket.db'
    db = HubDatabase(db_path)
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    try:
        _first_id, second_id = _make_two_accounts(db)
        now = time.time()
        tid = db.create_thread('周期剔除付费模型')['id']
        third_id = str(ea.change(db, 'workbuddy_intl', name='国际三号')['items'][-1]['id'])
        fourth_id = str(ea.change(db, 'workbuddy_intl', name='国际四号')['items'][-1]['id'])
        items = list(ea.accounts(db, 'workbuddy_intl')['items'])
        # second_id：积分耗尽（0 积分），近 24h 跑了免费 deepseek-v4.1-flash 34M + 付费 deepseek-v4.1-flash-sg 160M。
        _insert_message(db_path, tid, engine='workbuddy_intl', model='deepseek-v4.1-flash',
                        input_tokens=34_000_000, output_tokens=0, created_at=now - 60,
                        stage_metrics={'account_id': second_id})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='deepseek-v4.1-flash-sg',
                        input_tokens=160_000_000, output_tokens=0, cost_usd=4.5, created_at=now - 90,
                        stage_metrics={'account_id': second_id})
        # third_id：无冷却账号走预估近 24h，跑了免费 deepseek-v4.1-flash 20M + 免费 hy3 5M + 付费 gpt-6-astra 50M。
        _insert_message(db_path, tid, engine='workbuddy_intl', model='deepseek-v4.1-flash',
                        input_tokens=20_000_000, output_tokens=0, created_at=now - 60,
                        stage_metrics={'account_id': third_id})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='hy3',
                        input_tokens=5_000_000, output_tokens=0, created_at=now - 90,
                        stage_metrics={'account_id': third_id})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='gpt-6-astra',
                        input_tokens=50_000_000, output_tokens=0, cost_usd=2.0, created_at=now - 120,
                        stage_metrics={'account_id': third_id})
        # fourth_id：显式整号 429 冷却（scope=account），同样剔除付费 deepseek-v4.1-flash-sg 80M，仅统计免费 30M。
        _insert_message(db_path, tid, engine='workbuddy_intl', model='deepseek-v4.1-flash',
                        input_tokens=30_000_000, output_tokens=0, created_at=now - 60,
                        stage_metrics={'account_id': fourth_id})
        _insert_message(db_path, tid, engine='workbuddy_intl', model='deepseek-v4.1-flash-sg',
                        input_tokens=80_000_000, output_tokens=0, cost_usd=2.4, created_at=now - 90,
                        stage_metrics={'account_id': fourth_id})

        monkeypatch.setattr(af, 'reconcile_account_cooldowns', lambda *_a, **_kw: {})
        # 明确模拟付费与免费计费元数据：-sg 与 gpt-6-astra 为付费，deepseek-v4.1-flash 与 hy3 为 0x 限免。
        monkeypatch.setattr(
            af, 'is_workbuddy_paid_model',
            lambda _db, _eng, _aid='', m='', **_kw: str(m) in ('deepseek-v4.1-flash-sg', 'gpt-6-astra'),
        )
        af.mark_account_exhausted(
            db, 'workbuddy_intl', second_id, 'deepseek-v4.1-flash-sg',
            reset_at=now + 300, now=now, reason='积分已用尽')
        # 写入一条已过期的积分耗尽短冷却到 third_id，确认不会截断 rolling_24h 起算时间。
        db.mutate_settings_json((af.EXHAUSTED_SETTING_KEY,), lambda vals: vals.setdefault(
            af.EXHAUSTED_SETTING_KEY, {},
        ).__setitem__(f'workbuddy_intl:{third_id}:all', {
            'engine': 'workbuddy_intl', 'account_id': third_id,
            'model': 'deepseek-v4.1-flash-sg', 'bucket': 'all', 'scope': 'credits',
            'until': now - 30, 'marked_at': now - 330, 'reason': '积分已用尽', 'kind': 'exhausted',
        }))
        # fourth_id 注入一条显式整号 429 冷却。
        db.mutate_settings_json((af.EXHAUSTED_SETTING_KEY,), lambda vals: vals.setdefault(
            af.EXHAUSTED_SETTING_KEY, {},
        ).__setitem__(f'workbuddy_intl:{fourth_id}:all', {
            'engine': 'workbuddy_intl', 'account_id': fourth_id,
            'model': '', 'bucket': 'all', 'scope': 'account',
            'until': now + 7200, 'marked_at': now, 'reason': 'HTTP 429 Too Many Requests', 'kind': 'exhausted',
        }))

        original_cds = af.list_active_cooldowns(db)
        # second_id 的积分耗尽不作为活跃 429 冷却返回，只有 fourth_id 存在活跃 429 冷却。
        assert [cd['account_id'] for cd in original_cds] == [fourth_id]
        monkeypatch.setattr(af, 'list_active_cooldowns', lambda *_a, **_kw: original_cds)
        cards = _cards_for(items)
        monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts',
                            AsyncMock(return_value=cards))
        app = _build_app(monkeypatch, db, tmp_path)
        try:
            response = _get(app, '/api/engine-accounts/workbuddy_intl/quotas')
            assert response.status_code == 200, response.text
            body = response.json()
            cards_by_id = {str(c['account_id']): c for c in body['accounts']}

            # 1) 积分耗尽账号（second_id）：不伪造 cooldown 429 周期卡，回退 rolling_24h 且只算限免 34M（剔除 160M 付费）。
            exhausted_card = cards_by_id[second_id]
            assert exhausted_card['rate_limited'] is False
            assert exhausted_card['account_rate_limited'] is False
            exhausted_cycle = exhausted_card['cycle_usage']
            assert exhausted_cycle['mode'] == 'estimated'
            assert exhausted_cycle['source'] == 'rolling_24h'
            assert exhausted_cycle['total_tokens'] == 34_000_000

            # 2) 无冷却账号（third_id）：预估近 24h 只算限免 20M + 5M = 25M（剔除 50M 付费），且未被过期积分冷却截断。
            est_card = cards_by_id[third_id]
            est_cycle = est_card['cycle_usage']
            assert est_cycle['mode'] == 'estimated'
            assert est_cycle['source'] == 'rolling_24h'
            assert est_cycle['total_tokens'] == 25_000_000

            # 3) 整号 429 冷却账号（fourth_id）：仅统计限免 30M（剔除 80M 付费）。
            acct_429_card = cards_by_id[fourth_id]
            acct_429_cycle = acct_429_card['cycle_usage']
            assert acct_429_cycle['source'] == 'cooldown'
            assert acct_429_cycle['scope'] == 'account'
            assert acct_429_cycle['total_tokens'] == 30_000_000
            assert acct_429_card['cooldowns'][0]['cycle_usage']['total_tokens'] == 30_000_000
            assert all('cycle_usage' not in item for item in original_cds)
        finally:
            asyncio.run(app.state.stop_quota_prefetch())
    finally:
        db.close()


def test_broadcast_sanitize_keeps_cycle_usage_and_cooldown_fields():
    """广播白名单必须保留 cycle_usage 及冷却作用域摘要，同时继续剥离凭据。"""
    assert {
        'cycle_usage', 'account_rate_limited', 'partial_rate_limited',
        'cooldown_scope', 'cooldown_models',
    } <= usage_core.QUOTA_BROADCAST_CARD_FIELDS
    cycle = {
        'mode': 'exact',
        'source': 'cooldown',
        'since_ts': 1_700_000_000.0,
        'until_ts': 1_700_086_400.0,
        'window_sec': 86400,
        'window_hours': 24.0,
        'window_label': '24h 限流周期',
        'scope': 'model',
        'model': 'deepseek-v4.1-flash',
        'bucket': 'deepseek-v4.1-flash',
        'input_tokens': 40_000_000,
        'cached_tokens': 0,
        'output_tokens': 0,
        'reasoning_tokens': 0,
        'total_tokens': 40_000_000,
        'calls': 2,
        'cost_usd': 0.1,
        'by_model': [{
            'model': 'deepseek-v4.1-flash',
            'bucket': 'deepseek-v4.1-flash',
            'window_label': '24h 限流周期',
            'total_tokens': 40_000_000,
            'calls': 2,
            'cost_usd': 0.1,
        }],
    }
    card = {
        'engine': 'workbuddy',
        'site': 'International',
        'cycle_usage': cycle,
        'cooldowns': [{
            'engine': 'workbuddy_intl',
            'account_id': 'acct-intl',
            'bucket': 'deepseek-v4.1-flash',
            'model': 'deepseek-v4.1-flash',
            'until': 1_700_086_400.0,
            'cycle_usage': cycle,
        }],
        'account_rate_limited': False,
        'partial_rate_limited': True,
        'cooldown_scope': 'model',
        'cooldown_models': ['deepseek-v4.1-flash'],
        'api_key': 'never-broadcast',
        'access_token': 'never-broadcast-token',
    }
    clean = usage_core.sanitize_quota_card_for_broadcast(card)
    assert clean['cycle_usage']['total_tokens'] == 40_000_000
    assert clean['cycle_usage']['by_model'][0]['total_tokens'] == 40_000_000
    assert clean['cooldowns'][0]['cycle_usage']['total_tokens'] == 40_000_000
    assert clean['cooldown_scope'] == 'model'
    assert clean['cooldown_models'] == ['deepseek-v4.1-flash']
    assert clean['partial_rate_limited'] is True
    assert 'api_key' not in clean and 'access_token' not in clean
    assert 'never-broadcast' not in repr(clean)


def test_analytics_only_returns_account_cycles_for_workbuddy_international(tmp_path, monkeypatch):
    """analytics_only=1 仅走内存/持久化快照补齐国际站账号的精确 24h 周期用量。"""
    db_path = tmp_path / 'analytics_cycle.db'
    db = HubDatabase(db_path)
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    try:
        ea.change(db, 'workbuddy_intl', name='国际一号')
        second = ea.change(db, 'workbuddy_intl', name='国际二号')['items'][-1]['id']
        ea.change(db, 'workbuddy_intl', activate=second)
        group = ea.accounts(db, 'workbuddy_intl')
        items = list(group['items'])
        second_id = str(second)
        now = time.time()
        tid = db.create_thread('国际站周期接口')['id']
        # 同一国际站账号：主对话记在 workbuddy，子代理记在 workbuddy_intl，周期内需合并。
        _insert_message(db_path, tid, engine='workbuddy', model='deepseek-v4.1-flash',
                        input_tokens=34_000_000, output_tokens=0, created_at=now - 60,
                        stage_metrics={'account_id': second_id})
        _insert_run(db_path, 'run-intl', tid, engine='workbuddy_intl',
                    model='deepseek-v4.1-flash', input_tokens=6_000_000, output_tokens=0,
                    created_at=now - 120, stage_metrics={'account_id': second_id})
        # 非受限模型不计入单模型 429 周期。
        _insert_message(db_path, tid, engine='workbuddy', model='hy3',
                        input_tokens=10_000_000, output_tokens=0, created_at=now - 90,
                        stage_metrics={'account_id': second_id})
        monkeypatch.setattr(af, 'reconcile_account_cooldowns', lambda *_a, **_kw: {})
        af.mark_account_exhausted(
            db, 'workbuddy_intl', second_id, 'deepseek-v4.1-flash',
            reset_at=now + 7200, now=now, reason='HTTP 429 rate limit')
        original_cds = af.list_active_cooldowns(db)
        assert original_cds and original_cds[0]['engine'] == 'workbuddy_intl'
        monkeypatch.setattr(af, 'list_active_cooldowns', lambda *_a, **_kw: original_cds)
        # 配额卡以 engine=workbuddy + site=International 表达国际站账号。
        cards = [
            {
                'engine': 'workbuddy',
                'account_id': str(item['id']),
                'account_label': str(item.get('name') or item['id']),
                'site': 'International',
                'is_active': str(item['id']) == str(group['active']),
                'updated_at': 1,
                'logged_in': True,
                'windows': [],
            }
            for item in items
        ]
        monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts',
                            AsyncMock(return_value=cards))
        app = _build_app(monkeypatch, db, tmp_path)
        try:
            warm = _get(app, '/api/engine-accounts/workbuddy_intl/quotas')
            assert warm.status_code == 200, warm.text
            # analytics_only 只能读取上述内存/持久化快照，严禁再触发远端探测。
            monkeypatch.setattr(
                usage_core.QuotaInspector, 'inspect_engine_accounts',
                AsyncMock(side_effect=AssertionError('analytics_only 不应探测账号配额')))
            monkeypatch.setattr(
                usage_core.QuotaInspector, 'get_all_quotas',
                AsyncMock(side_effect=AssertionError('analytics_only 不应探测主配额')))
            monkeypatch.setattr(
                usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas',
                AsyncMock(side_effect=AssertionError('analytics_only 不应探测渠道余额')))
            response = _get(app, '/api/usage/summary?analytics_only=1&days=7')
            assert response.status_code == 200, response.text
            payload = response.json()
            assert payload['analytics_only'] is True
            entries = payload.get('account_cycles')
            assert isinstance(entries, list) and entries
            entry = next(
                item for item in entries
                if item.get('account_id') == second_id and item.get('engine') == 'workbuddy')
            assert entry['site'] == 'International'
            cycle = entry['cycle_usage']
            assert cycle['mode'] == 'exact' and cycle['source'] == 'cooldown'
            assert cycle['window_sec'] == 86400 and cycle['window_label'] == '24h 限流周期'
            assert cycle['scope'] == 'model' and cycle['model'] == 'deepseek-v4.1-flash'
            # 34M(workbuddy 主对话) + 6M(workbuddy_intl 子代理)，不含 hy3 的 10M。
            assert cycle['total_tokens'] == 40_000_000
            assert cycle['calls'] == 2
            assert entry['cooldowns'][0]['cycle_usage']['total_tokens'] == 40_000_000
            # 同一账号不得在双引擎名下重复追加。
            assert [item for item in entries if item.get('account_id') == second_id] == [entry]
        finally:
            asyncio.run(app.state.stop_quota_prefetch())
    finally:
        db.close()


def test_query_account_window_usage_merges_workbuddy_dual_engine_names(tmp_path):
    """engines 双引擎名绑定同一累加槽：主对话与子代理各计一次，不重不漏。"""
    db_path = tmp_path / 'dual_engine.db'
    db = HubDatabase(db_path)
    try:
        tid = db.create_thread('双引擎名合并')['id']
        now = time.time()
        since = now - 86400
        _insert_message(db_path, tid, engine='workbuddy', model='deepseek-v4.1-flash',
                        input_tokens=34_000_000, output_tokens=1_000_000,
                        cost_usd=0.3, created_at=now - 60,
                        stage_metrics={'account_id': 'acct-intl'})
        _insert_run(db_path, 'run-dual', tid, engine='workbuddy_intl',
                    model='deepseek-v4.1-flash', input_tokens=6_000_000,
                    output_tokens=500_000, cost_usd=0.1,
                    created_at=now - 120, stage_metrics={'account_id': 'acct-intl'})
        result = db.query_account_window_usage([
            {'key': 'dual', 'engine': 'workbuddy',
             'engines': ['workbuddy', 'workbuddy_intl'],
             'account_id': 'acct-intl', 'since_ts': since, 'until_ts': None},
            {'key': 'single', 'engine': 'workbuddy',
             'account_id': 'acct-intl', 'since_ts': since, 'until_ts': None},
            {'key': 'dual_other', 'engine': 'workbuddy_intl',
             'engines': ['workbuddy', 'workbuddy_intl'],
             'account_id': 'acct-intl', 'since_ts': since, 'until_ts': None},
        ])
        assert result['dual']['input_tokens'] == 40_000_000
        assert result['dual']['output_tokens'] == 1_500_000
        assert result['dual']['total_tokens'] == 41_500_000
        assert result['dual']['calls'] == 2
        assert result['dual']['cost_usd'] > 0
        # 未传 engines 保持原有单引擎名匹配语义。
        assert result['single']['total_tokens'] == 35_000_000
        assert result['single']['calls'] == 1
        # 从国际站引擎名发起双引擎查询得到同一份合并结果。
        assert result['dual_other'] == result['dual']
    finally:
        db.close()
