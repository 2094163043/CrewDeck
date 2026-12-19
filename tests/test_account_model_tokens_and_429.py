import asyncio
import copy
import datetime
import json
import sqlite3
import time
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import account_failover as af
from modules import engine_accounts as ea
from modules import http_routes as hr
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.usage_core import parse_workbuddy_international_quota


@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


def test_parse_workbuddy_international_quota_packages_no_double_count():
    single = parse_workbuddy_international_quota({
        'data': {
            'SubscriptionPackageName': 'Free',
            'TotalCredits': 100,
            'Packages': [
                {'PackageName': '免费限额', 'CycleTotalCapacity': 100, 'CycleUsedCapacity': 40},
            ],
            'CreditGroups': [
                {'GroupName': '积分', 'CycleTotalCapacity': 100, 'CycleUsedCapacity': 40},
            ],
        },
    })
    assert single['quota_known'] is True
    assert single['limit_total'] == '100'
    assert single['limit_used'] == '40'
    assert single['limit_remaining'] == '60'
    assert single['limit_used_pct'] == 40.0

    dual = parse_workbuddy_international_quota({
        'data': {
            'SubscriptionPackageName': 'Free',
            'TotalCredits': 350,
            'Packages': [
                {'PackageName': '免费限额', 'CycleTotalCapacity': 100, 'CycleUsedCapacity': 20},
                {'PackageName': '免费限额', 'CycleTotalCapacity': 250, 'CycleUsedCapacity': 80},
            ],
            'CreditGroups': [
                {'GroupName': '积分', 'CycleTotalCapacity': 350, 'CycleUsedCapacity': 100},
            ],
        },
    })
    assert dual['quota_known'] is True
    assert dual['limit_total'] == '350'
    assert dual['limit_used'] == '100'
    assert dual['limit_remaining'] == '250'
    assert dual['limit_used_pct'] == 28.6


def _seed_usage_db(tmp_path):
    db_path = tmp_path / 'hub.db'
    db = HubDatabase(db_path)
    now = time.time()
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "INSERT INTO threads(id, title, workspace_dir, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            ('thr-1', 'usage test', str(tmp_path), now, now),
        )
        rows = [
            # 同账号同模型：messages + subagent_runs 合并为 200 tokens / 2 calls
            ('thr-1', 'assistant', 'workbuddy_intl', 'model-large', 120, 0, 30, 0, 0.1,
             json.dumps({'account_id': 'acct-a'}), now),
            # 同账号另一模型：50 tokens
            ('thr-1', 'assistant', 'workbuddy_intl', 'model-small', 40, 0, 10, 0, 0.02,
             json.dumps({'account_id': 'acct-a'}), now),
            # 空 account_id 归入 __untracked__
            ('thr-1', 'assistant', 'workbuddy_intl', 'model-small', 70, 0, 20, 0, 0.01,
             '{}', now),
            # 40 天前旧记录，仅 days=0 统计
            ('thr-1', 'assistant', 'workbuddy_intl', 'model-old', 500, 0, 50, 0, 0.0,
             json.dumps({'account_id': 'acct-old'}), now - 40 * 86400),
        ]
        conn.executemany(
            "INSERT INTO messages(thread_id, role, engine, model, input_tokens, cached_tokens, "
            "output_tokens, reasoning_tokens, cost_usd, stage_metrics_json, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            rows,
        )
        conn.execute(
            "INSERT INTO subagent_runs(id, thread_id, harness, model, status, input_tokens, "
            "cached_tokens, output_tokens, reasoning_tokens, cost_usd, stage_metrics_json, "
            "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ('run-1', 'thr-1', 'workbuddy_intl', 'model-large', 'done', 30, 0, 20, 0, 0.03,
             json.dumps({'account_id': 'acct-a'}), now, now),
        )
        conn.commit()
    finally:
        conn.close()
    return db, db_path, now


def test_query_account_model_usage_and_analytics_by_account(tmp_path):
    db, _db_path, _now = _seed_usage_db(tmp_path)
    try:
        rows = db.query_account_model_usage(days=7)
        by_key = {(row['engine'], row['account_id']): row for row in rows}

        acct = by_key[('workbuddy_intl', 'acct-a')]
        assert acct['total_tokens'] == 250
        assert acct['calls'] == 3
        assert [m['model'] for m in acct['models']] == ['model-large', 'model-small']
        assert acct['models'][0]['total_tokens'] == 200
        assert acct['models'][0]['calls'] == 2
        assert acct['models'][1]['total_tokens'] == 50

        untracked = by_key[('workbuddy_intl', '__untracked__')]
        assert untracked['total_tokens'] == 90
        assert rows[-1]['account_id'] == '__untracked__'

        analytics = db.query_usage_analytics(days=7)['by_account']
        assert [(r['engine'], r['account_id']) for r in analytics] == [
            (r['engine'], r['account_id']) for r in rows
        ]
        assert analytics[0]['models'][0]['model'] == 'model-large'
    finally:
        db.close()


def test_query_account_model_usage_days_filter_and_untracked(tmp_path):
    db, _db_path, _now = _seed_usage_db(tmp_path)
    try:
        recent = db.query_account_model_usage(days=7)
        recent_accounts = {row['account_id'] for row in recent}
        assert 'acct-old' not in recent_accounts
        assert '__untracked__' in recent_accounts

        all_rows = db.query_account_model_usage(days=0)
        all_accounts = {row['account_id'] for row in all_rows}
        assert 'acct-old' in all_accounts
        old = next(row for row in all_rows if row['account_id'] == 'acct-old')
        assert old['total_tokens'] == 550
        assert old['models'][0]['model'] == 'model-old'
    finally:
        db.close()


def test_list_active_cooldowns_filters_expired_and_formats_cn(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    now = time.time()
    engine = 'claude'
    active_id = 'acct-active-unit-429'
    expired_id = 'acct-expired-unit-429'
    db.set_setting(af.EXHAUSTED_SETTING_KEY, {
        f'{engine}:{active_id}:all': {
            'engine': engine,
            'account_id': active_id,
            'model': '',
            'bucket': 'all',
            'until': now + 300,
            'marked_at': now,
            'reason': 'HTTP 429 Too Many Requests',
        },
        f'{engine}:{expired_id}:all': {
            'engine': engine,
            'account_id': expired_id,
            'model': '',
            'bucket': 'all',
            'until': now - 60,
            'marked_at': now - 360,
            'reason': 'HTTP 429 Too Many Requests',
        },
    })
    try:
        active = af.list_active_cooldowns(db, engine=engine, account_id=active_id)
        assert len(active) == 1
        item = active[0]
        assert item['account_id'] == active_id
        assert item['until_cn']
        assert item['remaining_sec'] > 0
        assert item['is_429'] is True

        expired = af.list_active_cooldowns(db, engine=engine, account_id=expired_id)
        assert expired == []
    finally:
        db.close()


def _seed_account_names_db(tmp_path, metrics, created_at=None):
    db_path = tmp_path / 'names.db'
    db = HubDatabase(db_path)
    now = time.time() if created_at is None else created_at
    thread_id = db.create_thread('账号名称测试')['id']
    conn = sqlite3.connect(db_path)
    try:
        for idx, stage in enumerate(metrics):
            conn.execute(
                "INSERT INTO messages(thread_id, role, engine, model, input_tokens, "
                "cached_tokens, output_tokens, reasoning_tokens, cost_usd, stage_metrics_json, "
                "created_at) VALUES (?, 'assistant', 'agy', ?, 10, 0, 5, 0, 0, ?, ?)",
                (thread_id, f'model-{idx}', json.dumps(stage), now + idx),
            )
        conn.commit()
    finally:
        conn.close()
    return db, now


def _build_usage_app(monkeypatch, db):
    monkeypatch.setattr(hr, 'list_custom_providers', lambda *_a, **_kw: [])
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', AsyncMock(return_value=[]))
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas',
                        AsyncMock(return_value={}))
    router = LocalExitProxyRouter()
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    return hr.build_api_app(db, router, ThreadRunManager(db, router))


def test_deleted_account_usage_names_fall_back_to_history(tmp_path, monkeypatch):
    hex_20x = 'a' * 32
    hex_step = 'b' * 32
    metrics = [
        {'account_id': hex_20x, 'account_label': '20X', 'account_name': '忽略',
         'billing_provider_name': '忽略'},
        {'account_id': hex_step, 'billing_provider_name': 'STEP'},
        {'account_id': 'c' * 32},
        {'account_id': 'd' * 32, 'account_label': 'd' * 32, 'account_name': hex_step,
         'billing_provider_name': 'FALLBACK'},
    ]
    db, _now = _seed_account_names_db(tmp_path, metrics)
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    current = ea.change(db, 'agy', name='现存账号')['items'][0]['id']
    metrics.append({'account_id': current, 'account_label': '旧称呼'})
    conn = sqlite3.connect(db.db_path)
    try:
        conn.execute(
            "INSERT INTO messages(thread_id, role, engine, model, input_tokens, output_tokens, "
            "stage_metrics_json, created_at) SELECT id, 'assistant', 'agy', 'current-model', 10, 5, ?, ? "
            "FROM threads LIMIT 1",
            (json.dumps(metrics[-1]), time.time()),
        )
        conn.commit()
    finally:
        conn.close()

    def accounts(_db, engine):
        return {'items': [{'id': current, 'name': '现存账号'}] if engine == 'agy' else []}

    monkeypatch.setattr(ea, 'accounts', accounts)
    monkeypatch.setattr(ea, 'all_workbuddy_accounts', lambda _db: {'items': []})
    app = _build_usage_app(monkeypatch, db)
    try:
        async def run():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                         base_url='http://localhost') as client:
                response = await client.get('/api/usage/summary?days=7')
                assert response.status_code == 200, response.text
                return response.json()

        body = asyncio.run(run())
        names = {row['account_id']: row['account_name'] for row in body['analytics']['by_account']}
        assert names[hex_20x] == '20X（已删除）'
        assert names[hex_step] == 'STEP（已删除）'
        assert names['c' * 32] == '已删除账号'
        assert names['d' * 32] == 'FALLBACK（已删除）'
        assert names[current] == '现存账号'
        assert all(not (len(name) == 32 and all(c in '0123456789abcdefABCDEF' for c in name))
                   for name in names.values())
        assert all(row['account_name'] == names[row['account_id']]
                   for day in body['analytics']['daily'] for row in day['by_account'])
    finally:
        db.close()


def test_historical_account_name_uses_latest_nonempty_record(tmp_path, monkeypatch):
    db, now = _seed_account_names_db(tmp_path, [])
    metrics = [
        ({'account_id': 'e' * 32, 'account_label': 'OLD'}, 'm'),
        ({'account_id': 'e' * 32, 'billing_provider_name': 'NEW'}, 'm'),
        ({'account_id': 'f' * 32, 'account_label': '20X'}, 'm'),
        ({'account_id': 'f' * 32}, 'newer-model'),
        ({'account_id': '9' * 32, 'account_label': '20X'}, 'm'),
        ({'account_id': '9' * 32}, 'm'),
    ]
    conn = sqlite3.connect(db.db_path)
    try:
        for offset, (stage, model) in enumerate(metrics):
            conn.execute(
                "INSERT INTO messages(thread_id, role, engine, model, input_tokens, output_tokens, "
                "stage_metrics_json, created_at) SELECT id, 'assistant', 'agy', ?, 1, 1, ?, ? "
                "FROM threads LIMIT 1", (model, json.dumps(stage), now + offset),
            )
        conn.commit()
    finally:
        conn.close()
    try:
        rows = {row['account_id']: row for row in db.query_account_model_usage(days=7)}
        assert rows['e' * 32]['historical_account_name'] == 'NEW'
        # 同模型较新空名不清空 OLD；跨模型较新空名也不清空 20X。
        assert rows['f' * 32]['historical_account_name'] == '20X'
        assert rows['9' * 32]['historical_account_name'] == '20X'

        monkeypatch.setattr(ea, 'accounts', lambda *_a: {'items': []})
        monkeypatch.setattr(ea, 'all_workbuddy_accounts', lambda _db: {'items': []})
        app = _build_usage_app(monkeypatch, db)

        async def run():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                         base_url='http://localhost') as client:
                response = await client.get('/api/usage/summary?days=7')
                assert response.status_code == 200, response.text
                return response.json()

        body = asyncio.run(run())
        names = {row['account_id']: row['account_name']
                 for row in body['analytics']['by_account']}
        assert names['f' * 32] == '20X（已删除）'
        assert names['9' * 32] == '20X（已删除）'
        assert names['f' * 32] != '已删除账号'
    finally:
        db.close()


def test_daily_by_account_tz_slicing_and_route_cache_isolation(tmp_path, monkeypatch):
    db_path = tmp_path / 'daily.db'
    db = HubDatabase(db_path)
    tz = datetime.timezone(datetime.timedelta(hours=8))
    local_now = datetime.datetime.now(tz)
    today_start = local_now.replace(hour=0, minute=0, second=0, microsecond=0)
    yesterday = today_start - datetime.timedelta(hours=12)
    older = today_start - datetime.timedelta(days=3, hours=12)
    today = today_start + datetime.timedelta(seconds=60)
    thread_id = db.create_thread('单日切片')['id']
    conn = sqlite3.connect(db_path)
    try:
        for created, aid, tokens in ((older, 'older', 500), (yesterday, 'shared', 20),
                                     (today, 'shared', 10)):
            conn.execute(
                "INSERT INTO messages(thread_id, role, engine, model, input_tokens, output_tokens, "
                "stage_metrics_json, created_at) VALUES (?, 'assistant', 'agy', 'm', ?, 0, ?, ?)",
                (thread_id, tokens, json.dumps({'account_id': aid, 'account_label': aid.title()}),
                 created.timestamp()),
            )
        conn.execute(
            "INSERT INTO subagent_runs(id, thread_id, harness, model, status, input_tokens, "
            "output_tokens, stage_metrics_json, created_at, updated_at) "
            "VALUES ('daily-run', ?, 'agy', 'm', 'done', 7, 3, ?, ?, ?)",
            (thread_id, json.dumps({'account_id': 'shared'}), today.timestamp(), today.timestamp()),
        )
        conn.commit()
    finally:
        conn.close()

    monkeypatch.setattr(ea, 'accounts', lambda *_a: {'items': []})
    monkeypatch.setattr(ea, 'all_workbuddy_accounts', lambda _db: {'items': []})
    app = _build_usage_app(monkeypatch, db)
    try:
        analytics = db.query_usage_analytics(days=4)
        assert len(analytics['daily']) == 4
        assert analytics['daily'][0]['by_account'] == []
        by_date = {day['date']: day for day in analytics['daily']}
        yesterday_rows = by_date[yesterday.strftime('%m-%d')]['by_account']
        today_rows = by_date[today.strftime('%m-%d')]['by_account']
        assert [(row['account_id'], row['total_tokens']) for row in yesterday_rows] == [('shared', 20)]
        assert [(row['account_id'], row['total_tokens']) for row in today_rows] == [('shared', 20)]
        assert sum(row['total_tokens'] for row in today_rows) == by_date[today.strftime('%m-%d')]['tokens']
        assert 'older' not in {row['account_id'] for day in analytics['daily'] for row in day['by_account']}

        cached = db._usage_cache[(4, local_now.date())][2]
        before = copy.deepcopy(cached)

        async def run():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                         base_url='http://localhost') as client:
                response = await client.get('/api/usage/summary?days=4')
                assert response.status_code == 200, response.text
                return response.json()

        body = asyncio.run(run())
        assert body['analytics']['daily'][-1]['by_account'][0]['account_name'] == 'Shared（已删除）'
        assert cached == before
        assert db._usage_cache[(4, local_now.date())][2] is cached
    finally:
        db.close()


def test_usage_route_merges_workbuddy_sites_for_total_and_daily(tmp_path, monkeypatch):
    db_path = tmp_path / 'workbuddy.db'
    db = HubDatabase(db_path)
    thread_id = db.create_thread('WorkBuddy 双站')['id']
    now = time.time()
    conn = sqlite3.connect(db_path)
    try:
        for engine in ('workbuddy', 'workbuddy_intl'):
            conn.execute(
                "INSERT INTO messages(thread_id, role, engine, model, input_tokens, output_tokens, "
                "stage_metrics_json, created_at) VALUES (?, 'assistant', ?, 'm', 10, 5, ?, ?)",
                (thread_id, engine, json.dumps({'account_id': 'wb-current'}), now),
            )
        conn.commit()
    finally:
        conn.close()
    monkeypatch.setattr(ea, 'accounts', lambda *_a: {'items': []})
    monkeypatch.setattr(ea, 'all_workbuddy_accounts', lambda _db: {
        'items': [{'id': 'wb-current', 'name': '现存 WorkBuddy', 'site': 'International'}]
    })
    app = _build_usage_app(monkeypatch, db)
    try:
        cached = db.query_usage_analytics(days=2)
        before = copy.deepcopy(cached)

        async def run():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                         base_url='http://localhost') as client:
                response = await client.get('/api/usage/summary?days=2')
                assert response.status_code == 200, response.text
                return response.json()['analytics']

        analytics = asyncio.run(run())
        assert len(analytics['by_account']) == 1
        merged = analytics['by_account'][0]
        assert merged['engine'] == 'workbuddy_intl'
        assert merged['account_name'] == '现存 WorkBuddy'
        assert merged['calls'] == 2
        assert merged['total_tokens'] == 30
        assert sum(row['calls'] for day in analytics['daily'] for row in day['by_account']) == 2
        assert all(row['account_name'] == '现存 WorkBuddy'
                   for day in analytics['daily'] for row in day['by_account'])
        assert cached == before
    finally:
        db.close()


def test_built_app_js_contains_account_tokens_and_429_hooks():
    app_js = (Path(__file__).resolve().parents[1] / 'static' / 'app.js').read_text(encoding='utf-8')
    for needle in (
        '__tailaiRenderAccountTokenUsage',
        '__tailaiRenderCooldownBadges',
        'usage-cooldown-banner',
        'notifyRateLimitToast',
        'acct-429-tag',
    ):
        assert needle in app_js, needle
