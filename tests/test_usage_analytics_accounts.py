"""按账号用量统计：analytics_only 与完整模式的账号名称口径一致性测试。"""
from __future__ import annotations

import asyncio
import copy
import json
import sqlite3
import time
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import engine_accounts as ea
from modules import http_routes as hr
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


def _seed_db(tmp_path):
    db_path = tmp_path / 'usage_accounts.db'
    db = HubDatabase(db_path)
    now = time.time()
    thread_id = db.create_thread('账号名称一致性')['id']
    hex_active = 'a' * 32
    hex_intl = 'b' * 32
    hex_deleted_named = 'c' * 32
    hex_deleted_unnamed = 'd' * 32
    rows = [
        (thread_id, 'agy', 'm', json.dumps({'account_id': hex_active}), now),
        (thread_id, 'workbuddy', 'm', json.dumps({'account_id': hex_intl}), now),
        (thread_id, 'codex', 'm', json.dumps({'account_id': 'default'}), now),
        (thread_id, 'ext:qoder', 'm',
         json.dumps({'account_id': 'default', 'account_label': '外部默认'}), now),
        (thread_id, 'agy', 'm',
         json.dumps({'account_id': hex_deleted_named, 'account_label': '20X'}), now),
        (thread_id, 'agy', 'm', json.dumps({'account_id': hex_deleted_unnamed}), now),
        (thread_id, 'agy', 'm', '{}', now),
    ]
    conn = sqlite3.connect(db_path)
    try:
        conn.executemany(
            "INSERT INTO messages(thread_id, role, engine, model, input_tokens, "
            "cached_tokens, output_tokens, reasoning_tokens, cost_usd, stage_metrics_json, "
            "created_at) VALUES (?, 'assistant', ?, ?, 10, 0, 5, 0, 0, ?, ?)",
            rows,
        )
        conn.commit()
    finally:
        conn.close()
    return db, {
        'active': hex_active,
        'intl': hex_intl,
        'deleted_named': hex_deleted_named,
        'deleted_unnamed': hex_deleted_unnamed,
    }


def _build_app(monkeypatch, db, tmp_path):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(
        ea, 'accounts',
        lambda _db, engine: {'items': [{'id': 'a' * 32, 'name': '20x'}]}
        if engine == 'agy' else {'items': []})
    monkeypatch.setattr(
        ea, 'all_workbuddy_accounts',
        lambda _db: {'items': [{'id': 'b' * 32, 'name': '国际版', 'site': 'international'}]})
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
    async def request():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
            return await client.get(path)

    return asyncio.run(request())


def test_analytics_only_and_full_summary_share_account_names(tmp_path, monkeypatch):
    db, ids = _seed_db(tmp_path)
    app = _build_app(monkeypatch, db, tmp_path)
    try:
        # 路由读取统计缓存时必须浅拷贝外层包装，不得原地修改缓存内的嵌套结构。
        cached_snapshot = copy.deepcopy(db.query_usage_analytics(7))
        fast = _get(app, '/api/usage/summary?days=7&analytics_only=1')
        assert fast.status_code == 200, fast.text
        full = _get(app, '/api/usage/summary?days=7')
        assert full.status_code == 200, full.text
        assert db.query_usage_analytics(7) == cached_snapshot
        fast_an = fast.json()['analytics']
        full_an = full.json()['analytics']

        assert fast_an['by_account'] == full_an['by_account']
        assert fast_an['daily'] == full_an['daily']

        names = {(row['engine'], row['account_id']): row['account_name']
                 for row in fast_an['by_account']}
        assert names[('agy', ids['active'])] == '20x'
        assert names[('workbuddy_intl', ids['intl'])] == '国际版'
        assert names[('codex', 'default')] == '默认账号'
        assert names[('ext:qoder', 'default')] == '外部默认'
        assert names[('agy', ids['deleted_named'])] == '20X（已删除）'
        assert names[('agy', ids['deleted_unnamed'])] == '已删除账号'
        assert names[('agy', '__untracked__')] == '未归属账号'

        by_key = {(row['engine'], row['account_id']): row for row in fast_an['by_account']}
        assert by_key[('workbuddy_intl', ids['intl'])]['account_id'] == ids['intl']
        assert by_key[('agy', ids['deleted_named'])]['historical_account_name'] == '20X'
        assert by_key[('agy', ids['deleted_unnamed'])]['historical_account_name'] == ''

        for day in fast_an['daily']:
            day_names = {(row['engine'], row['account_id']): row['account_name']
                         for row in day['by_account']}
            for key, expected in names.items():
                if key in day_names:
                    assert day_names[key] == expected
            assert all(not (len(name) == 32 and all(c in '0123456789abcdef' for c in name))
                       for name in day_names.values())
    finally:
        db.close()


def test_account_usage_matches_main_stats_for_steps_legacy_and_reprice(tmp_path):
    """账号聚合对齐主统计的 api_steps 修正、旧子代理估算与最新费率重算。"""
    db = HubDatabase(tmp_path / 'account-parity-rules.db')
    try:
        tid = db.create_thread('账号口径对齐')['id']
        # 精确步骤修正：存储累计量大于步骤和，按步骤精确值计入。
        steps_msg = db.add_message(tid, 'assistant', 'ok', engine='agy', model='gemini-2.5-pro',
                                   status='done')['id']
        db.update_message(
            steps_msg,
            input_tokens=1000,
            cached_tokens=100,
            output_tokens=2000,
            reasoning_tokens=50,
            cost_usd=9.9,
            stage_metrics={
                'account_id': 'acct-steps',
                'api_steps': [{
                    'exact_usage': True,
                    'input_tokens': 300,
                    'cached_tokens': 20,
                    'output_tokens': 200,
                    'reasoning_tokens': 10,
                }],
            },
        )
        # 已知模型按最新费率重算，不沿用存储的异常高价。
        repriced = db.add_message(tid, 'assistant', 'ok', engine='codex', model='gpt-5',
                                  status='done')['id']
        db.update_message(
            repriced,
            input_tokens=1_000_000,
            output_tokens=100_000,
            cost_usd=999.0,
            stage_metrics={'account_id': 'acct-reprice'},
        )
        # 非失败旧子代理无 Token 时按正文与工具内容估算。
        legacy = db.create_subagent_run('legacy-account-run', thread_id=tid, message_id=steps_msg,
                                        harness='codex', model='gpt-5', task='旧任务')
        db.update_subagent_run(
            legacy['id'],
            status='done',
            thinking='先思考' * 60,
            content='最终回答' * 60,
            tool_events=[{'title': 'read_file', 'detail': {'path': 'a.py'}, 'output': '输出' * 100}],
            tool_count=1,
        )

        analytics = db.query_usage_analytics(7)
        accounts = db.query_account_model_usage(7)
        assert sum(row['calls'] for row in accounts) == analytics['totals']['turns']
        assert sum(row['total_tokens'] for row in accounts) == analytics['totals']['total_tokens']
        assert sum(row['cost_usd'] for row in accounts) == pytest.approx(analytics['totals']['cost_usd'])
        assert sum(row['cached_tokens'] for row in accounts) == analytics['totals']['cached_tokens']
        assert sum(row['output_tokens'] for row in accounts) == analytics['totals']['output_tokens']
        daily_accounts = [row for day in analytics['daily'] for row in day['by_account']]
        assert sum(row['calls'] for row in daily_accounts) == analytics['totals']['turns']
        assert sum(row['total_tokens'] for row in daily_accounts) == analytics['totals']['total_tokens']
        assert sum(row['cost_usd'] for row in daily_accounts) == pytest.approx(
            analytics['totals']['cost_usd'])
    finally:
        db.close()
