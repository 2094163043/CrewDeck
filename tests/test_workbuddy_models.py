import asyncio
import json
import sqlite3
import time
from unittest.mock import AsyncMock

import httpx
import pytest
from modules import account_failover as af
from modules import engine_accounts as ea
from modules import http_routes as hr
from modules import usage_core
from modules import workbuddy_models as wb
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


def test_catalog(tmp_path):
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([{'data': {'models': [{'id': 'a', 'credits': 'x0.69 credits'}]}}]))
    cli = tmp_path / 'bin/workbuddy'
    (tmp_path / 'product.json').write_text(json.dumps({'models': [{'id': 'a', 'credits': 'x0.79 credits'}, {'id': 'b', 'credits': 'x1.25 credits'}]}))
    rows = wb.catalog(tmp_path, cli, '--model <model>   Currently supported: (a, b, c, a)')
    assert [m['id'] for m in rows] == ['', 'a', 'b', 'c']
    assert [m['tag'] for m in rows[1:]] == ['0.69×', '1.25×', '倍率未知']
    assert rows[1]['rate'] == 0.69 and rows[1]['limited_free'] is False


def test_catalog_zero_rate_limited_free(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([{'data': {'models': [
        {'id': 'free-a', 'credits': 'x0.00'},
        {'id': 'free-b', 'credits': 'x0 credits'},
    ]}}]))
    (tmp_path / 'product.json').write_text(json.dumps({'models': [
        {'id': 'free-c', 'credits': 'x0.00 credits'},
    ]}))
    rows = wb.catalog(tmp_path, cli, '--model <model> Currently supported: (free-a, free-b, free-c)')
    assert [m['tag'] for m in rows[1:]] == ['0× 限免', '0× 限免', '0× 限免']
    assert all(m['rate'] == 0.0 and m['limited_free'] is True for m in rows[1:])


@pytest.mark.parametrize(
    ('row', 'expected_rate', 'expected_tag'),
    [
        ({'credits': 'x0 credits'}, 0.0, '0× 限免'),
        ({'credits': '0x'}, 0.0, '0× 限免'),
        ({'credits': '0 credits'}, 0.0, '0× 限免'),
        ({'credits': '0'}, 0.0, '0× 限免'),
        ({'credits': 'x0.5'}, 0.5, '0.5×'),
        ({'credits': 'X0.5 CREDITS'}, 0.5, '0.5×'),
        ({'credits': 'x0.5 credits (限时5折)'}, 0.5, '0.5×'),
        ({'credits': 'x0.5 credits 限时5折'}, 0.5, '0.5×'),
        ({'credits': '0x（免费）'}, 0.0, '0× 限免'),
        ({'credits': '0.5'}, 0.5, '0.5×'),
        ({'credits': '50%'}, 0.5, '0.5×'),
        ({'credits': '5折'}, 0.5, '0.5×'),
        ({'credit': 'x1 credits'}, 1.0, '1×'),
        ({'Credits': 'X0.00 CREDITS'}, 0.0, '0× 限免'),
        ({'Rate': 'x0.25'}, 0.25, '0.25×'),
        ({'multiplier': 0.75}, 0.75, '0.75×'),
        ({'Multiplier': 0}, 0.0, '0× 限免'),
        ({'creditsPerRequest': '0 credits'}, 0.0, '0× 限免'),
        ({'credit_per_request': 'x0.5 credits'}, 0.5, '0.5×'),
        ({'discount': 0}, 0.0, '0× 限免'),
        ({'free': True}, 0.0, '0× 限免'),
        ({'free': 'true'}, 0.0, '0× 限免'),
    ],
)
def test_catalog_rate_formats_and_fields(tmp_path, row, expected_rate, expected_tag):
    cli = tmp_path / 'bin/workbuddy'
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    model = dict(id='m', name='M', **row)
    cache.write_text(json.dumps([{'data': {'models': [model]}}]))
    (tmp_path / 'product.json').write_text(json.dumps({'models': []}))
    rows = wb.catalog(tmp_path, cli, '--model <model> Currently supported: (m)')
    assert rows[1]['tag'] == expected_tag
    assert rows[1]['rate'] == expected_rate
    assert rows[1]['limited_free'] is (expected_rate == 0.0)
    assert wb.model_rate(tmp_path, cli, 'm') == expected_rate


def test_catalog_site_bundled_fallback(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    public = {'models': [
        {'id': 'a', 'name': '公共 A', 'credits': 'x0.79 credits', 'maxInputTokens': 200},
        {'id': 'b', 'credits': 'x1.25 credits', 'maxInputTokens': 300},
    ]}
    internal = {'models': [
        {'id': 'a', 'name': '内部 A', 'credits': 'x0.69 credits', 'maxInputTokens': 100},
    ]}
    (tmp_path / 'product.json').write_text(json.dumps(public))
    (tmp_path / 'product.internal.json').write_text(json.dumps(internal))
    help_text = '--model <model>   Currently supported: (a, b)'
    china = wb.catalog(tmp_path, cli, help_text, site='China', domain='copilot.tencent.com')
    international = wb.catalog(tmp_path, cli, help_text, site='International', domain='www.workbuddy.ai')
    assert [m['tag'] for m in china[1:]] == ['0.69×', '1.25×']
    assert [m['label'] for m in china[1:]] == ['a', 'b']
    assert china[1]['upstream_name'] == '内部 A'
    assert [m['tag'] for m in international[1:]] == ['0.79×', '1.25×']
    assert [m['label'] for m in international[1:]] == ['a', 'b']
    assert international[1]['upstream_name'] == '公共 A'
    assert wb.catalog_windows(tmp_path, cli, site='China', domain='copilot.tencent.com') == {'a': 100, 'b': 300}
    assert wb.catalog_windows(tmp_path, cli, site='International', domain='www.workbuddy.ai') == {'a': 200, 'b': 300}


def test_international_site_detected_from_local_auth(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    auth = tmp_path / '.codebuddy/auth.json'
    auth.parent.mkdir(parents=True)
    auth.write_text(json.dumps({'accessToken': 'intl-test-token', 'domain': 'www.workbuddy.ai'}))
    (tmp_path / 'product.json').write_text(json.dumps({'models': [{'id': 'public', 'maxInputTokens': 200}]}))
    (tmp_path / 'product.internal.json').write_text(json.dumps({'models': [{'id': 'internal', 'maxInputTokens': 100}]}))
    assert wb.catalog_windows(tmp_path, cli) == {'public': 200}
    assert wb.catalog_model_ids(tmp_path, cli) == {'public'}
    assert wb.catalog(tmp_path, cli) == [wb.DEFAULT]


def test_catalog_model_ids_site_fallback(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    (tmp_path / 'product.json').write_text(json.dumps({'models': [{'id': 'gpt-6-astra'}, {'id': 'shared'}]}))
    (tmp_path / 'product.internal.json').write_text(json.dumps({'models': [{'id': 'internal'}]}))
    assert wb.catalog_model_ids(tmp_path, cli, site='China', domain='copilot.tencent.com') == {'internal'}
    assert wb.catalog_model_ids(tmp_path, cli, site='International', domain='www.workbuddy.ai') == {'gpt-6-astra', 'shared'}
    # 内部表无有效模型时，中国站回退到公共参考表。
    (tmp_path / 'product.internal.json').write_text(json.dumps({'models': []}))
    assert wb.catalog_model_ids(tmp_path, cli, site='China', domain='copilot.tencent.com') == {'gpt-6-astra', 'shared'}
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([{'data': {'agents': [{'name': 'cli', 'models': ['account', 'account', 'bad/id']}]}}]))
    assert wb.catalog_model_ids(tmp_path, cli, site='International', domain='www.workbuddy.ai') == {'account'}
    assert wb.catalog_model_ids(tmp_path, cli, '--model <model> Currently supported: (help-model)', site='International', domain='www.workbuddy.ai') == {'help-model'}


def test_model_id_normalization_and_alias_match(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([{'data': {'models': [
        {'id': 'deepseek/DeepSeek-V4.1-Flash', 'name': 'DS', 'credits': 'x0.00'},
        {'id': 'kimi-k3.1-pro', 'name': 'Kimi Pro', 'aliases': ['kimi-k2.6'], 'credits': 'x0.97 credits'},
    ]}}]))
    (tmp_path / 'product.json').write_text(json.dumps({'models': []}))
    help_text = '--model <model> Currently supported: (deepseek-v4.1-flash, kimi-k2.6)'
    rows = wb.catalog(tmp_path, cli, help_text)
    assert [m['tag'] for m in rows[1:]] == ['0× 限免', '0.97×']
    assert rows[1]['limited_free'] is True
    assert wb.model_rate(tmp_path, cli, 'deepseek_v4.1_flash') == 0.0
    assert wb.model_rate(tmp_path, cli, 'kimi-k2.6') == 0.97


def test_multi_entry_cache_matches_account_domain(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    auth = tmp_path / '.codebuddy/auth.json'
    auth.parent.mkdir(parents=True)
    auth.write_text(json.dumps({'accessToken': 'intl-test-token', 'domain': 'www.workbuddy.ai'}))
    (tmp_path / 'product.json').write_text(json.dumps({'models': [{'id': 'a', 'credits': 'x0.79 credits', 'maxInputTokens': 200}]}))
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([
        {'endpoint': 'https://copilot.tencent.com', 'data': {'models': [{'id': 'a', 'credits': 'x0.11 credits', 'maxInputTokens': 110}]}},
        {'data': {'url': 'https://www.workbuddy.ai/api', 'models': [{'id': 'a', 'credits': 'x0.22 credits', 'maxInputTokens': 220}]}},
        {'domain': 'api.codebuddy.ai', 'data': {'models': [{'id': 'a', 'credits': 'x0.33 credits', 'maxInputTokens': 330}]}},
    ]))
    assert [m['tag'] for m in wb.catalog(tmp_path, cli, '--model <model> Currently supported: (a)')[1:]] == ['0.22×']
    assert wb.catalog_windows(tmp_path, cli) == {'a': 220}
    # 同一站点出现多条记录时合并有效模型元数据，不再清空整个账号目录。
    cache.write_text(json.dumps([
        {'domain': 'www.workbuddy.ai', 'data': {'models': [{'id': 'a', 'maxInputTokens': 221, 'credits': ''}]}},
        {'key': 'api.codebuddy.ai', 'data': {'models': [{'id': 'b', 'maxInputTokens': 222, 'credits': 'x0.00'}, {'id': 'a', 'credits': 'x0.5 credits'}]}},
    ]))
    assert wb.catalog_windows(tmp_path, cli, site='International', domain='other.workbuddy.ai') == {'a': 221, 'b': 222}
    merged = {m['id']: m for m in wb.catalog(tmp_path, cli, '--model <model> Currently supported: (a, b)', site='International', domain='other.workbuddy.ai')}
    assert merged['a']['tag'] == '0.5×'
    assert merged['b']['tag'] == '0× 限免'


def test_multi_entry_cache_without_hosts_merges_models(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    (tmp_path / 'product.json').write_text(json.dumps({'models': []}))
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([
        {'data': {'models': [
            {'id': 'a', 'credits': 'x0.00'},
            {'id': 'b', 'credits': ''},
        ]}},
        {'data': {'models': [
            {'id': 'a', 'credits': 'x0.00'},
            {'id': 'b', 'credits': 'x0.5 credits'},
        ]}},
    ]))
    rows = wb.catalog(tmp_path, cli, '--model <model> Currently supported: (a, b)',
                      site='International', domain='other.workbuddy.ai')
    assert [m['tag'] for m in rows[1:]] == ['0× 限免', '0.5×']
    assert wb.model_rate(tmp_path, cli, 'a', site='International', domain='other.workbuddy.ai') == 0.0
    assert wb.model_rate(tmp_path, cli, 'b', site='International', domain='other.workbuddy.ai') == 0.5


def test_multi_entry_cache_matches_unique_site(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    (tmp_path / 'product.json').write_text(json.dumps({'models': []}))
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([
        {'domain': 'www.workbuddy.ai', 'data': {'models': [{'id': 'a', 'maxInputTokens': 100}]}},
        {'endpoint': 'https://copilot.tencent.com', 'data': {'models': [{'id': 'a', 'maxInputTokens': 200}]}},
    ]))
    assert wb.catalog_windows(tmp_path, cli, site='International', domain='account.example.com') == {'a': 100}
    assert wb.catalog_windows(tmp_path, cli, site='China', domain='account.example.com') == {'a': 200}


def test_credit_isolation(tmp_path):
    p = tmp_path / 'session.jsonl'
    def row(role, **pd):
        with p.open('a') as f:
            print(json.dumps(dict(type='message', sessionId=p.stem, timestamp=100, role=role, providerData=dict(conversationRequestId='r', **pd))), file=f)
    row('user'); row('assistant', messageId='old', rawUsage={'credit': 20})
    mark = wb.checkpoint(p)
    row('user'); row('assistant', messageId='new')
    assert wb.turn_credits(p, mark, 100) is None
    row('assistant', messageId='new', rawUsage={'credit': 0})
    assert wb.turn_credits(p, mark, 100) == 0
    for _ in range(2):
        row('assistant', messageId='tool', rawUsage={'credit': 1.37})
    assert wb.turn_credits(p, mark, 100) == 1.37
    assert wb.turn_credits(p, mark, 101) is None
    assert wb.transcript(tmp_path, '/', '../wrong') is None


def test_catalog_auto_route_default_model(tmp_path):
    cli = tmp_path / 'bin/workbuddy'
    cache = tmp_path / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([{'data': {'models': [
        {'id': 'default-model', 'name': 'Auto'},
        {'id': 'auto-flag', 'name': 'Auto Flag', 'isDefault': True},
        {'id': 'mystery'},
    ]}}]))
    (tmp_path / 'product.json').write_text(json.dumps({'models': []}))
    rows = wb.catalog(tmp_path, cli, '--model <model> Currently supported: (default-model, auto-flag, mystery)')
    by_id = {m['id']: m for m in rows}
    assert by_id['default-model']['tag'] == '自动路由'
    assert by_id['default-model']['rate'] is None
    assert by_id['default-model']['limited_free'] is False
    assert by_id['auto-flag']['tag'] == '自动路由'
    assert by_id['auto-flag']['rate'] is None
    assert by_id['auto-flag']['billing'] == 'auto'
    assert by_id['default-model']['billing'] == 'auto'
    assert by_id['mystery']['tag'] == '倍率未知'
    assert by_id['mystery']['billing'] == ''


def _write_wb_bundle(tmp_path, public_models, internal_models=None):
    package = tmp_path / 'wb-cli'
    (package / 'bin').mkdir(parents=True, exist_ok=True)
    binary = package / 'bin' / 'workbuddy'
    (package / 'product.json').write_text(
        json.dumps({'models': public_models}), encoding='utf-8')
    if internal_models is not None:
        (package / 'product.internal.json').write_text(
            json.dumps({'models': internal_models}), encoding='utf-8')
    return binary


def test_catalog_labels_are_raw_upstream_model_ids(tmp_path):
    """国际站同名模型按上游原始 ID 区分，不再被展示名合并吞掉 -sg。"""
    cli = _write_wb_bundle(tmp_path, [
        {'id': 'deepseek-v4.1-flash', 'name': 'Deepseek-V4.1-Flash', 'credits': 'x0.00 credits'},
        {'id': 'deepseek-v4.1-flash-sg', 'name': 'Deepseek-V4.1-Flash', 'credits': 'x0.03 credits'},
    ])
    help_text = ('--model <model> Currently supported: '
                 '(deepseek-v4.1-flash, deepseek-v4.1-flash-sg)')
    rows = wb.catalog(tmp_path, cli, help_text, site='International')
    assert rows[0] == {'id': '', 'label': '默认模型', 'tag': '默认'}
    by_id = {row['id']: row for row in rows[1:]}
    assert list(by_id) == ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg']
    assert by_id['deepseek-v4.1-flash']['label'] == 'deepseek-v4.1-flash'
    assert by_id['deepseek-v4.1-flash-sg']['label'] == 'deepseek-v4.1-flash-sg'
    assert by_id['deepseek-v4.1-flash']['upstream_name'] == 'Deepseek-V4.1-Flash'
    assert by_id['deepseek-v4.1-flash-sg']['upstream_name'] == 'Deepseek-V4.1-Flash'
    assert by_id['deepseek-v4.1-flash']['billing'] == 'free'
    assert by_id['deepseek-v4.1-flash']['rate'] == 0.0
    assert by_id['deepseek-v4.1-flash']['limited_free'] is True
    assert by_id['deepseek-v4.1-flash-sg']['billing'] == 'paid'
    assert by_id['deepseek-v4.1-flash-sg']['rate'] == 0.03
    assert by_id['deepseek-v4.1-flash-sg']['limited_free'] is False


def test_resolve_model_billing_meta_site_specific_free_and_paid(tmp_path):
    binary = _write_wb_bundle(
        tmp_path,
        public_models=[
            {'id': 'deepseek-v4.1-flash', 'name': 'Deepseek-V4.1-Flash', 'credits': 'x0.00 credits'},
            {'id': 'deepseek-v4.1-flash-sg', 'name': 'Deepseek-V4.1-Flash', 'credits': 'x0.03 credits'},
            {'id': 'default-model', 'name': 'Auto', 'credits': '', 'isDefault': True},
        ],
        internal_models=[
            {'id': 'deepseek-v4.1-flash', 'name': 'Deepseek-V4.1-Flash', 'credits': 'x0.03 credits'},
            {'id': 'hy3', 'name': 'Hy3', 'credits': 'x0.00 credits'},
        ],
    )
    intl_free = wb.resolve_model_billing_meta(
        'deepseek-v4.1-flash', site='International', binary=str(binary))
    assert intl_free == {
        'rate': 0.0, 'limited_free': True, 'billing': 'free', 'rate_tag': '0× 限免',
    }
    intl_paid = wb.resolve_model_billing_meta(
        'deepseek-v4.1-flash-sg', site='International', binary=str(binary))
    assert intl_paid == {
        'rate': 0.03, 'limited_free': False, 'billing': 'paid', 'rate_tag': '0.03×',
    }
    china_paid = wb.resolve_model_billing_meta(
        'deepseek-v4.1-flash', site='China', binary=str(binary))
    assert china_paid['rate'] == 0.03 and china_paid['billing'] == 'paid'
    assert china_paid['limited_free'] is False and china_paid['rate_tag'] == '0.03×'
    china_free = wb.resolve_model_billing_meta('hy3', site='China', binary=str(binary))
    assert china_free == {
        'rate': 0.0, 'limited_free': True, 'billing': 'free', 'rate_tag': '0× 限免',
    }
    # 中国站已知免费模型在参考表缺失时兜底为 0× 免费。
    china_fallback = wb.resolve_model_billing_meta(
        'hy4flash-free', site='China', binary=str(binary))
    assert china_fallback == {
        'rate': 0.0, 'limited_free': True, 'billing': 'free', 'rate_tag': '0× 限免',
    }
    auto = wb.resolve_model_billing_meta(
        'default-model', site='International', binary=str(binary))
    assert auto == {
        'rate': None, 'limited_free': False, 'billing': 'auto', 'rate_tag': '自动路由',
    }
    unknown = wb.resolve_model_billing_meta(
        'unknown-model', site='International', binary=str(binary))
    assert unknown == {
        'rate': None, 'limited_free': False, 'billing': '', 'rate_tag': '倍率未知',
    }
    assert wb.resolve_model_billing_meta('', site='International', binary=str(binary)) is None


def test_resolve_model_billing_meta_prefers_account_cache(tmp_path):
    binary = _write_wb_bundle(
        tmp_path,
        public_models=[{'id': 'm', 'credits': 'x0.9 credits'}],
    )
    home = tmp_path / 'home'
    cache = home / wb.CACHE
    cache.parent.mkdir(parents=True)
    cache.write_text(json.dumps([{'data': {'models': [
        {'id': 'm', 'credits': 'x0.5 credits'},
    ]}}]), encoding='utf-8')
    meta = wb.resolve_model_billing_meta(
        'm', site='International', home=home, binary=str(binary))
    assert meta['rate'] == 0.5 and meta['billing'] == 'paid' and meta['rate_tag'] == '0.5×'


def _insert_usage_message(db_path, thread_id, *, engine, model, account_id, cost_usd):
    created = time.time() - 30
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "INSERT INTO messages(thread_id, role, engine, model, input_tokens, cached_tokens, "
            "output_tokens, reasoning_tokens, cost_usd, stage_metrics_json, created_at) "
            "VALUES (?, 'assistant', ?, ?, 1000, 0, 100, 0, ?, ?, ?)",
            (thread_id, engine, model, cost_usd,
             json.dumps({'account_id': account_id}), created),
        )
        conn.commit()
    finally:
        conn.close()


def test_usage_summary_decorates_workbuddy_account_model_billing(tmp_path, monkeypatch):
    """账号模型明细按账号真实站点补充免费/付费元数据，且不改动 cost_usd。"""
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    binary = _write_wb_bundle(
        tmp_path,
        public_models=[
            {'id': 'deepseek-v4.1-flash', 'name': 'Deepseek-V4.1-Flash', 'credits': 'x0.00 credits'},
            {'id': 'deepseek-v4.1-flash-sg', 'name': 'Deepseek-V4.1-Flash', 'credits': 'x0.03 credits'},
            {'id': 'hy3', 'name': 'Hy3', 'credits': 'x0.00 credits'},
        ],
        internal_models=[
            {'id': 'deepseek-v4.1-flash', 'name': 'Deepseek-V4.1-Flash', 'credits': 'x0.03 credits'},
            {'id': 'hy3', 'name': 'Hy3', 'credits': 'x0.00 credits'},
        ],
    )
    monkeypatch.setitem(hr.ENGINE_SPECS['workbuddy'], 'binary', str(binary))
    monkeypatch.setitem(hr.ENGINE_SPECS['workbuddy_intl'], 'binary', str(binary))
    db_path = tmp_path / 'usage.db'
    db = HubDatabase(db_path)
    try:
        ea.change(db, 'workbuddy_intl', name='国际一号')
        intl_id = str(ea.accounts(db, 'workbuddy_intl')['active'])
        ea.change(db, 'workbuddy', name='国内一号', site='China')
        china_id = str(ea.accounts(db, 'workbuddy')['active'])
        tid = db.create_thread('模型计费装饰')['id']
        _insert_usage_message(db_path, tid, engine='workbuddy_intl',
                              model='deepseek-v4.1-flash', account_id=intl_id, cost_usd=0.12)
        _insert_usage_message(db_path, tid, engine='workbuddy_intl',
                              model='deepseek-v4.1-flash-sg', account_id=intl_id, cost_usd=0.34)
        _insert_usage_message(db_path, tid, engine='workbuddy',
                              model='deepseek-v4.1-flash', account_id=china_id, cost_usd=0.56)
        _insert_usage_message(db_path, tid, engine='workbuddy',
                              model='hy3', account_id=china_id, cost_usd=0.0)
        expected_costs = {
            (row['account_id'], model['model']): model['cost_usd']
            for row in db.query_account_model_usage(days=7)
            for model in row.get('models') or []
        }

        monkeypatch.setattr(hr, 'list_custom_providers', lambda *_a, **_kw: [])
        monkeypatch.setattr(hr, 'with_provider_budgets', lambda _db, providers: providers)
        monkeypatch.setattr(hr, 'attach_quota_forecasts', lambda _db, quotas: (quotas, []))
        monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas',
                            AsyncMock(return_value=[]))
        monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas',
                            AsyncMock(return_value={}))
        router = LocalExitProxyRouter()
        monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
        app = hr.build_api_app(db, router, ThreadRunManager(db, router))

        async def fetch():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
                return await client.get('/api/usage/summary?days=7')

        try:
            response = asyncio.run(fetch())
            assert response.status_code == 200, response.text
            analytics = response.json()['analytics']
            by_account = {row['account_id']: row for row in analytics['by_account']}
            intl_models = {m['model']: m for m in by_account[intl_id]['models']}
            assert intl_models['deepseek-v4.1-flash']['billing'] == 'free'
            assert intl_models['deepseek-v4.1-flash']['rate'] == 0.0
            assert intl_models['deepseek-v4.1-flash']['limited_free'] is True
            assert intl_models['deepseek-v4.1-flash']['rate_tag'] == '0× 限免'
            assert intl_models['deepseek-v4.1-flash']['cost_usd'] == pytest.approx(
                expected_costs[(intl_id, 'deepseek-v4.1-flash')])
            assert intl_models['deepseek-v4.1-flash-sg']['billing'] == 'paid'
            assert intl_models['deepseek-v4.1-flash-sg']['rate'] == 0.03
            assert intl_models['deepseek-v4.1-flash-sg']['limited_free'] is False
            assert intl_models['deepseek-v4.1-flash-sg']['rate_tag'] == '0.03×'
            assert intl_models['deepseek-v4.1-flash-sg']['cost_usd'] == pytest.approx(
                expected_costs[(intl_id, 'deepseek-v4.1-flash-sg')])

            china_models = {m['model']: m for m in by_account[china_id]['models']}
            assert china_models['deepseek-v4.1-flash']['billing'] == 'paid'
            assert china_models['deepseek-v4.1-flash']['rate'] == 0.03
            assert china_models['deepseek-v4.1-flash']['limited_free'] is False
            assert china_models['deepseek-v4.1-flash']['rate_tag'] == '0.03×'
            assert china_models['deepseek-v4.1-flash']['cost_usd'] == pytest.approx(
                expected_costs[(china_id, 'deepseek-v4.1-flash')])
            assert china_models['hy3']['billing'] == 'free'
            assert china_models['hy3']['rate'] == 0.0
            assert china_models['hy3']['limited_free'] is True
            assert china_models['hy3']['cost_usd'] == pytest.approx(
                expected_costs[(china_id, 'hy3')])

            daily_rows = [
                row for day in analytics.get('daily') or []
                for row in day.get('by_account') or []
                if row.get('account_id') in (intl_id, china_id) and row.get('models')
            ]
            assert daily_rows
            daily_models = [m for row in daily_rows for m in row['models']]
            assert all('billing' in m and 'rate_tag' in m for m in daily_models)
        finally:
            asyncio.run(app.state.stop_quota_prefetch())
    finally:
        db.close()
