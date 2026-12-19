"""Air Outer 远端额度模块的离线单元测试。"""

import asyncio
import json
import socket
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli, custom_providers as cp, engine_accounts as ea
from modules import gateway_bridge as gb, http_routes, provider_remote_quota as quota, subagent_harness as harness
from modules import usage_core
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


API_KEY = 'test-only-remote-quota-secret'
OTHER_API_KEY = 'test-only-ordinary-provider-secret'
BASE_URL = 'https://co.provider.example'
UPSTREAM_TEXT = 'upstream-private-response-text'


def make_provider(provider_id='provider', **overrides):
    provider = dict(
        id=provider_id,
        name='测试渠道',
        base_url=BASE_URL,
        api_key=API_KEY,
        has_key=True,
        default_exit='direct',
    )
    provider.update(overrides)
    return provider


def make_payload(**overrides):
    summary = dict(total=100.0, used=25.0, cost_currency='USD', period_key='2026-01', unlimited=False)
    summary.update(overrides)
    return dict(data=dict(usage_summary=summary))


def mock_client(monkeypatch, handler):
    """把真实 HTTP 客户端替换为仅使用内存传输的客户端。"""
    real_client = httpx.AsyncClient
    created = []

    def factory(**kwargs):
        created.append(kwargs)
        # httpx 会为代理单独创建传输层，测试中仅保留参数断言并使用内存传输。
        client_kwargs = dict(kwargs)
        client_kwargs.pop('proxy', None)
        return real_client(transport=httpx.MockTransport(handler), **client_kwargs)

    monkeypatch.setattr(quota.httpx, 'AsyncClient', factory)
    return created


@pytest.mark.parametrize('base_url', [
    BASE_URL,
    BASE_URL + '/',
    BASE_URL + '/v1',
    'https://CO.provider.example.',
    '  https://co.provider.example  ',
])
def test_supports_remote_quota_whitelist(base_url):
    assert quota.supports_remote_quota(make_provider(base_url=base_url))
    assert quota.supports_remote_quota(make_provider(has_key=False))
    assert quota.supports_remote_quota(make_provider(has_key=False, api_key='test-key'))


@pytest.mark.parametrize('base_url', [
    'http://co.provider.example',
    'https://sub.co.provider.example',
    'https://co.provider.example.evil.example',
    'https://other.example',
    'https://co.provider.example@evil.example',
    'https://[invalid',
    '',
    None,
])
def test_supports_remote_quota_rejects_unsafe_urls(base_url):
    assert not quota.supports_remote_quota(make_provider(base_url=base_url))


def test_supports_remote_quota_rejects_missing_key_or_non_dict():
    assert not quota.supports_remote_quota(make_provider(has_key=False, api_key=''))
    assert not quota.supports_remote_quota(make_provider(has_key=False, api_key=None))
    assert not quota.supports_remote_quota(None)
    assert not quota.supports_remote_quota([])


@pytest.mark.parametrize('value,currency,expected', [
    (100.0, '', '100'),
    (1234.56, '', '1,234.56'),
    (1234.56, 'USD', '$1,234.56'),
    (50.0, 'CNY', '¥50'),
    (50.0, 'RMB', '¥50'),
    (50.0, 'EUR', '€50'),
    (12.5, 'PTS', '12.5 PTS'),
    (0.0025, 'USD', '$0.0025'),
    (0.00999, 'USD', '$0.01'),
    (0.0, 'USD', '$0'),
    (1.2, 'usd', '$1.2'),
])
def test_format_quota_amount(value, currency, expected):
    assert quota.format_quota_amount(value, currency) == expected


@pytest.mark.parametrize('period_key,expected', [
    ('total', '累计'), ('all', '累计'),
    ('daily', '每日'), ('day', '每日'),
    ('weekly', '每周'), ('week', '每周'),
    ('monthly', '每月'), ('month', '每月'),
    ('yearly', '每年'), ('year', '每年'),
    (' TOTAL ', '累计'), ('2026-12', '周期 2026-12'),
    ('custom-period', '周期 custom-period'), ('', ''),
])
def test_format_period_label(period_key, expected):
    assert quota.format_period_label(period_key) == expected


def test_format_quota_amount_zero_values():
    assert quota.format_quota_amount(0, 'USD') == '$0'
    assert quota.format_quota_amount(0.0, 'CNY') == '¥0'
    assert quota.format_quota_amount(0, '') == '0'
    assert quota.format_quota_amount(-0.0, 'USD') == '$0'


@pytest.mark.parametrize('value', [True, False, float('nan'), float('inf'), float('-inf'), 'bad', None])
def test_format_quota_amount_rejects_invalid_numbers(value):
    with pytest.raises(ValueError):
        quota.format_quota_amount(value)


@pytest.mark.parametrize('currency,total_text,used_text,remaining_text', [
    ('USD', '$100', '$25', '$75'),
    ('CNY', '¥100', '¥25', '¥75'),
    ('PTS', '100 PTS', '25 PTS', '75 PTS'),
])
def test_parse_limited_quota(currency, total_text, used_text, remaining_text):
    result = quota.parse_air_outer_cost_payload(
        make_payload(cost_currency=currency), now=1234.5
    )
    assert result == dict(
        ok=True,
        provider_kind='air_outer',
        unlimited=False,
        total=100.0,
        used=25.0,
        remaining=75.0,
        used_pct=25.0,
        remaining_pct=75.0,
        currency=currency,
        period_key='2026-01',
        period_label='周期 2026-01',
        total_text=total_text,
        used_text=used_text,
        remaining_text=remaining_text,
        updated_at=1234.5,
        error='',
        balance_only=False,
    )


def test_parse_accepts_top_level_summary_and_normalizes_metadata():
    result = quota.parse_air_outer_cost_payload(dict(
        usage_summary=dict(total=3, used=1, cost_currency='  usd  ', period_key='  period-1  '),
    ), now=0)
    assert result['total'] == 3.0
    assert result['currency'] == 'USD'
    assert result['period_key'] == 'period-1'
    assert result['period_label'] == '周期 period-1'
    assert result['updated_at'] == 0
    assert result['used_pct'] == 33.3
    assert result['remaining_pct'] == 66.7


def test_parse_caps_percentage_and_clamps_calculated_remaining_to_zero():
    result = quota.parse_air_outer_cost_payload(make_payload(total=10, used=12.5))
    assert result['remaining'] == 0.0
    assert result['remaining_text'] == '$0'
    assert result['used_pct'] == 100.0
    assert result['remaining_pct'] == 0.0


def test_parse_validates_explicit_remaining():
    result = quota.parse_air_outer_cost_payload(make_payload(total=10, used=8, remaining=2.5))
    assert result['remaining'] == 2.5
    for invalid in (-1, True, float('nan'), float('inf'), 'bad'):
        with pytest.raises(ValueError):
            quota.parse_air_outer_cost_payload(make_payload(remaining=invalid))


def test_parse_null_remaining_uses_calculated_remaining():
    result = quota.parse_air_outer_cost_payload(make_payload(total=10, used=8, remaining=None))
    assert result['remaining'] == 2.0
    assert result['remaining_text'] == '$2'
    exhausted = quota.parse_air_outer_cost_payload(make_payload(total=10, used=12, remaining=None))
    assert exhausted['remaining'] == 0.0
    assert exhausted['remaining_text'] == '$0'


def test_parse_zero_total_has_no_percentages():
    result = quota.parse_air_outer_cost_payload(make_payload(total=0, used=0, remaining=0))
    assert result['ok'] is True
    assert result['used_pct'] is None
    assert result['remaining_pct'] is None


def test_parse_unlimited_quota_requires_only_used():
    result = quota.parse_air_outer_cost_payload(dict(
        data=dict(usage_summary=dict(
            unlimited=True,
            used=0.0025,
            total='ignored-invalid-total',
            cost_currency=' cny ',
            period_key='unlimited-period',
        ))
    ), now=99)
    assert result == dict(
        ok=True,
        provider_kind='air_outer',
        unlimited=True,
        total=None,
        used=0.0025,
        remaining=None,
        used_pct=None,
        remaining_pct=None,
        currency='CNY',
        period_key='unlimited-period',
        period_label='周期 unlimited-period',
        total_text='不限',
        used_text='¥0.0025',
        remaining_text='不限',
        updated_at=99,
        error='',
        balance_only=False,
    )


@pytest.mark.parametrize('payload', [None, [], {}, dict(data=[]), dict(data=None), dict(data=dict(usage_summary=[]))])
def test_parse_rejects_malformed_structure(payload):
    with pytest.raises(ValueError, match='^响应格式异常$'):
        quota.parse_air_outer_cost_payload(payload)


@pytest.mark.parametrize('field', ['used', 'total'])
@pytest.mark.parametrize('invalid', [None, True, False, -0.1, float('nan'), float('inf'), float('-inf'), 'bad'])
def test_parse_rejects_invalid_numeric_fields(field, invalid):
    payload = make_payload(**{field: invalid})
    with pytest.raises(ValueError):
        quota.parse_air_outer_cost_payload(payload)


def test_error_remote_quota_is_redacted_and_truncated():
    result = quota.error_remote_quota(API_KEY + 'x' * 100, now=42)
    assert result == dict(
        ok=False,
        provider_kind='air_outer',
        unlimited=None,
        total=None,
        used=None,
        remaining=None,
        used_pct=None,
        remaining_pct=None,
        currency='',
        period_key='',
        period_label='',
        total_text='',
        used_text='',
        remaining_text='',
        updated_at=42,
        error=(API_KEY + 'x' * 100)[:80],
    )


@pytest.mark.parametrize('status', [401, 500])
def test_fetch_http_failures_are_redacted(monkeypatch, status):
    def handler(request):
        return httpx.Response(status, text=f'{API_KEY} {UPSTREAM_TEXT}')

    mock_client(monkeypatch, handler)
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(make_provider(), None))
    assert result['ok'] is False
    assert result['error'] == f'HTTP {status}'
    assert API_KEY not in repr(result)
    assert UPSTREAM_TEXT not in repr(result)


@pytest.mark.parametrize('failure,expected', [
    (httpx.ReadTimeout('模拟超时'), '查询超时'),
    (httpx.ConnectError('模拟连接失败'), '请求失败'),
    (OSError('模拟系统错误'), '请求失败'),
])
def test_fetch_transport_failures_are_redacted(monkeypatch, failure, expected):
    def handler(request):
        raise failure

    mock_client(monkeypatch, handler)
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(make_provider(), None))
    assert result['ok'] is False
    assert result['error'] == expected
    assert API_KEY not in repr(result)
    assert UPSTREAM_TEXT not in repr(result)


@pytest.mark.parametrize('body', [
    f'not-json {API_KEY} {UPSTREAM_TEXT}',
    f'{{"data": {{"usage_summary": null}}, "message": "{UPSTREAM_TEXT}"}}',
    f'{{"data": {{"usage_summary": {{"used": "{API_KEY}"}}}}}}',
])
def test_fetch_invalid_json_or_payload_is_redacted(monkeypatch, body):
    mock_client(monkeypatch, lambda request: httpx.Response(200, text=body))
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(make_provider(), None))
    assert result['ok'] is False
    assert result['error'] == '响应格式异常'
    assert API_KEY not in repr(result)
    assert UPSTREAM_TEXT not in repr(result)


def test_fetch_uses_fixed_endpoint_proxy_timeout_and_exact_auth_headers(monkeypatch):
    requests = []
    proxy_calls = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json=make_payload())

    created = mock_client(monkeypatch, handler)
    router = SimpleNamespace(proxy_url_for=lambda exit_id: proxy_calls.append(exit_id) or 'http://proxy.test:8080')
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(make_provider(), router))
    assert result['ok'] is True
    assert proxy_calls == ['direct']
    assert created[0]['proxy'] == 'http://proxy.test:8080'
    assert created[0]['timeout'] == httpx.Timeout(6.0, connect=4.0)
    assert created[0]['trust_env'] is False
    assert created[0]['follow_redirects'] is False
    assert len(requests) == 1
    request = requests[0]
    assert request.method == 'GET'
    assert str(request.url) == quota.AIR_OUTER_COST_URL
    assert request.headers['authorization'] == f'Bearer {API_KEY}'
    assert request.headers['accept'] == 'application/json'
    assert request.headers['user-agent'] == 'CrewDeck-Hub/2.1'
    assert set(name for name in request.headers if name not in {
        'host', 'accept', 'accept-encoding', 'authorization', 'user-agent', 'content-length', 'connection',
    }) == set()


@pytest.mark.parametrize('default_exit,expected_exit', [
    (None, 'direct'),
    ('', 'direct'),
    ('   ', 'direct'),
    ('auto', 'direct'),
    ('  auto  ', 'direct'),
    ('direct', 'direct'),
    ('pc_local', 'pc_local'),
])
def test_fetch_normalizes_default_exit(monkeypatch, default_exit, expected_exit):
    proxy_calls = []
    mock_client(monkeypatch, lambda request: httpx.Response(200, json=make_payload()))
    router = SimpleNamespace(proxy_url_for=lambda exit_id: proxy_calls.append(exit_id) or None)
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(
        make_provider(default_exit=default_exit), router,
    ))
    assert result['ok'] is True
    assert proxy_calls == [expected_exit]


def test_fetch_unsupported_or_missing_key_never_opens_client(monkeypatch):
    def forbidden(**kwargs):
        raise AssertionError('不应创建 HTTP 客户端')

    monkeypatch.setattr(quota.httpx, 'AsyncClient', forbidden)
    store = quota.ProviderRemoteQuotaStore()
    assert asyncio.run(store.fetch_provider(make_provider(base_url='http://co.provider.example'), None)) is None
    missing = asyncio.run(store.fetch_provider(make_provider(has_key=True, api_key=''), None))
    assert missing['ok'] is False
    assert missing['error'] == '未配置渠道密钥'


def test_success_cache_expires_after_sixty_seconds_and_force_bypasses(monkeypatch):
    clock = [100.0]
    monkeypatch.setattr(quota, 'time', SimpleNamespace(
        monotonic=lambda: clock[0], time=lambda: clock[0],
    ))
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(200, json=make_payload(used=len(calls)))

    mock_client(monkeypatch, handler)

    async def exercise():
        store = quota.ProviderRemoteQuotaStore()
        first = await store.fetch_provider(make_provider(), None)
        clock[0] = 159.999
        cached = await store.fetch_provider(make_provider(), None)
        assert cached == first and cached is not first
        clock[0] = 160.0
        expired = await store.fetch_provider(make_provider(), None)
        assert expired['used'] == 2.0
        clock[0] = 161.0
        forced = await store.fetch_provider(make_provider(), None, force=True)
        assert forced['used'] == 3.0
        return first, cached, expired, forced

    first, cached, expired, forced = asyncio.run(exercise())
    assert len(calls) == 3
    cached['used'] = 999
    assert first['used'] == 1.0
    assert expired['used'] == 2.0 and forced['used'] == 3.0


def test_failure_cache_expires_after_fifteen_seconds_and_force_bypasses(monkeypatch):
    clock = [100.0]
    monkeypatch.setattr(quota, 'time', SimpleNamespace(
        monotonic=lambda: clock[0], time=lambda: clock[0],
    ))
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(500, text=UPSTREAM_TEXT)

    mock_client(monkeypatch, handler)

    async def exercise():
        store = quota.ProviderRemoteQuotaStore()
        await store.fetch_provider(make_provider(), None)
        clock[0] = 114.999
        await store.fetch_provider(make_provider(), None)
        assert len(calls) == 1
        clock[0] = 115.0
        await store.fetch_provider(make_provider(), None)
        assert len(calls) == 2
        await store.fetch_provider(make_provider(), None, force=True)
        assert len(calls) == 3

    asyncio.run(exercise())


def test_invalidate_clears_one_or_all_providers(monkeypatch):
    calls = []
    mock_client(monkeypatch, lambda request: calls.append(1) or httpx.Response(200, json=make_payload()))

    async def exercise():
        store = quota.ProviderRemoteQuotaStore()
        first = make_provider('first')
        second = make_provider('second')
        await store.fetch_provider(first, None)
        await store.fetch_provider(second, None)
        store.invalidate('first')
        await store.fetch_provider(first, None)
        await store.fetch_provider(second, None)
        assert len(calls) == 3
        store.invalidate()
        await store.fetch_provider(first, None)
        await store.fetch_provider(second, None)
        assert len(calls) == 5

    asyncio.run(exercise())


def test_concurrent_refresh_is_deduplicated_per_provider(monkeypatch):
    calls = []

    async def handler(request):
        calls.append(request)
        await asyncio.sleep(0.01)
        return httpx.Response(200, json=make_payload())

    mock_client(monkeypatch, handler)

    async def exercise():
        store = quota.ProviderRemoteQuotaStore()
        results = await asyncio.gather(*(
            store.fetch_provider(make_provider(), None) for _ in range(10)
        ))
        assert all(result == results[0] for result in results)
        assert len(calls) == 1

    asyncio.run(exercise())


def test_fetch_all_queries_supported_providers_concurrently(monkeypatch):
    active = 0
    max_active = 0
    calls = []

    async def handler(request):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        calls.append(request)
        await asyncio.sleep(0.01)
        active -= 1
        return httpx.Response(200, json=make_payload())

    mock_client(monkeypatch, handler)
    providers = [
        make_provider('first'),
        make_provider('unsupported', base_url='https://other.example'),
        make_provider('second'),
    ]
    results = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_all(providers, None))
    assert set(results) == {'first', 'second'}
    assert all(result['ok'] for result in results.values())
    assert len(calls) == 2
    assert max_active == 2


@pytest.mark.parametrize('period_key,period_label,expected', [
    ('total', '累计', 'STEP 额度（累计）'),
    ('2026-12', '周期 2026-12', 'STEP 额度（2026-12）'),
])
def test_total_and_date_period_labels(period_key, period_label, expected):
    remote = quota.parse_air_outer_cost_payload(make_payload(period_key=period_key), now=123)
    assert remote['period_label'] == period_label
    assert quota.to_quota_card_fields(remote, provider_name='STEP')['windows'][0]['label'] == expected


def test_to_quota_card_fields_limited_falls_back_to_period_key():
    remote = quota.parse_air_outer_cost_payload(make_payload(period_key='total'), now=123)
    remote.pop('period_label')
    assert quota.to_quota_card_fields(remote, provider_name='STEP')['windows'][0]['label'] == 'STEP 额度（累计）'


def test_to_quota_card_fields_limited():
    remote = quota.parse_air_outer_cost_payload(make_payload(), now=123)
    card = quota.to_quota_card_fields(remote, provider_name='Air Outer')
    assert {key: card[key] for key in (
        'can_query_live', 'display_mode', 'stale', 'error', 'updated_at', 'windows',
    )} == dict(
        can_query_live=True,
        display_mode='quota',
        stale=False,
        error='',
        updated_at=123,
        windows=[dict(
            label='Air Outer 额度（2026-01）',
            used_pct=25.0,
            value_text='剩余 $75 / $100（已用 $25）',
            is_primary=True,
        )],
    )


def test_to_quota_card_fields_limited_default_name_and_no_period():
    remote = quota.parse_air_outer_cost_payload(make_payload(period_key=''), now=123)
    card = quota.to_quota_card_fields(remote)
    assert card['windows'][0]['label'] == '渠道 额度'


def test_to_quota_card_fields_unlimited():
    remote = quota.parse_air_outer_cost_payload(make_payload(unlimited=True, used=5), now=123)
    card = quota.to_quota_card_fields(remote, base_note='在线')
    assert {key: card[key] for key in (
        'can_query_live', 'display_mode', 'stale', 'error', 'updated_at', 'windows', 'note',
    )} == dict(
        can_query_live=True,
        display_mode='status',
        stale=False,
        error='',
        updated_at=123,
        windows=[],
        note='在线 · 渠道实时已用 $5（不限额）',
    )


def test_to_quota_card_fields_failure():
    remote = quota.error_remote_quota('HTTP 500', now=123)
    card = quota.to_quota_card_fields(remote, base_note='在线')
    assert {key: card[key] for key in (
        'can_query_live', 'display_mode', 'stale', 'error', 'updated_at', 'windows', 'note',
    )} == dict(
        can_query_live=True,
        display_mode='status',
        stale=True,
        error='HTTP 500',
        updated_at=123,
        windows=[],
        note='在线 · 远端额度暂不可用（HTTP 500）',
    )


@pytest.mark.parametrize('mode', ['limited', 'balance_only', 'unlimited', 'failure'])
def test_to_quota_card_fields_preserves_structured_fields_and_safe_snapshot(mode):
    if mode == 'limited':
        remote = quota.parse_air_outer_cost_payload(make_payload(), now=123)
    elif mode == 'balance_only':
        remote = quota._balance_result('deepseek', 12.5, 'CNY', 'monthly', now=123)
    elif mode == 'unlimited':
        remote = quota.parse_air_outer_cost_payload(
            make_payload(unlimited=True, used=5), now=123,
        )
    else:
        remote = quota.error_remote_quota('HTTP 500', now=123)
    remote = dict(
        remote, api_key=API_KEY, token='must-not-leak', secret='must-not-leak',
        low_balance_threshold=12.5, low_balance_pct=10.0,
    )

    card = quota.to_quota_card_fields(remote, provider_name='STEP')

    value_fields = (
        'remaining_text', 'used_text', 'total_text', 'remaining', 'used', 'total',
        'used_pct', 'remaining_pct', 'currency', 'period_key', 'period_label',
        'balance_only', 'unlimited', 'provider_kind',
        'low_balance_threshold', 'low_balance_pct',
    )
    for field in value_fields:
        assert card[field] == remote.get(field)
    assert card['remote_quota'] == dict(
        ok=remote['ok'],
        **{field: remote.get(field) for field in value_fields},
        updated_at=123,
        error=remote.get('error', ''),
    )
    assert card['error'] == (remote.get('error') if mode == 'failure' else '')
    assert API_KEY not in repr(card)
    assert 'must-not-leak' not in repr(card)


def test_quota_broadcast_whitelist_preserves_structured_balance_fields():
    required = {
        'remaining_text', 'used_text', 'total_text', 'currency', 'remote_quota',
        'budget', 'period_key', 'period_label', 'unlimited', 'provider_kind',
    }
    assert required <= usage_core.QUOTA_BROADCAST_CARD_FIELDS
    card = usage_core.sanitize_quota_card_for_broadcast({
        'remaining_text': '$75', 'used_text': '$25', 'total_text': '$100',
        'currency': 'USD', 'period_key': 'monthly', 'period_label': '每月',
        'unlimited': False, 'provider_kind': 'air_outer',
        'remote_quota': {'ok': True, 'remaining': 75, 'api_key': API_KEY},
        'budget': {'total_limit_usd': 100, 'token': 'must-not-leak'},
        'api_key': API_KEY,
    })
    assert card['remaining_text'] == '$75'
    assert card['used_text'] == '$25'
    assert card['total_text'] == '$100'
    assert card['remote_quota'] == {'ok': True, 'remaining': 75}
    assert card['budget'] == {'total_limit_usd': 100}
    assert API_KEY not in repr(card)
    assert 'must-not-leak' not in repr(card)


def test_to_quota_card_fields_none_and_zero_total():
    assert quota.to_quota_card_fields(None) == {}
    assert quota.to_quota_card_fields(quota.parse_air_outer_cost_payload(
        make_payload(total=0, used=0)
    )) == {}


def test_usage_summary_shares_remote_quota_cache(tmp_path, monkeypatch):
    """验证汇总接口的渠道卡片与绑定引擎卡片共享同一次远端额度查询。"""
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'DATA_DIR', tmp_path)
    monkeypatch.setattr(cli, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.delenv('TAILAI_ENGINE_ACCOUNTS', raising=False)

    db = HubDatabase(tmp_path / 'hub.db')
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    try:
        step = cp.upsert_custom_provider(
            db, 'STEP', 'https://co.provider.example/v1', API_KEY,
            'openai', 'direct', ['step-model'], provider_id='step',
        )
        ordinary = cp.upsert_custom_provider(
            db, '普通外部渠道', 'https://example.test/v1', OTHER_API_KEY,
            'openai', 'direct', ['ordinary-model'], provider_id='ordinary',
        )
        cp.set_provider_budget(
            db, step['id'], daily_limit_usd=10.0, total_limit_usd=100.0,
        )
        gb.bind_cli(db, dict(
            engine='pi', provider_id=step['id'], activate=True, name='STEP 独立账号',
        ))

        requests = []

        def handler(request):
            if str(request.url) == quota.AIR_OUTER_COST_URL:
                requests.append(request)
                used = 25.0 if len(requests) == 1 else 30.0
                return httpx.Response(200, json=make_payload(period_key='total', used=used))
            return httpx.Response(503, text=UPSTREAM_TEXT)

        mock_client(monkeypatch, handler)

        async def no_gateway_snapshot(*args, **kwargs):
            return {}

        monkeypatch.setattr(gb, 'usage_gateways_snapshot', no_gateway_snapshot)
        monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))

        inspectors = []
        real_inspector = http_routes.QuotaInspector

        def capture_inspector(*args, **kwargs):
            inspector = real_inspector(*args, **kwargs)
            inspectors.append(inspector)
            return inspector

        monkeypatch.setattr(http_routes, 'QuotaInspector', capture_inspector)
        app = http_routes.build_api_app(db, router, runner)
        headers = {'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}
        with TestClient(app, headers=headers, client=('127.0.0.1', 50001)) as client:
            response = client.get('/api/usage/summary?force_quota=true')
            assert response.status_code == 200
            data = response.json()
            pi_account_id = next(
                card['account_id'] for card in data['quotas']
                if card['engine'] == 'pi' for card in card.get('accounts_quotas') or []
                if card.get('is_active')
            )
            refresh_response = client.post('/api/usage/quotas/refresh', json={
                'engine': 'pi', 'account': pi_account_id,
            })

        assert refresh_response.status_code == 200, refresh_response.text
        refreshed = refresh_response.json()
        assert refreshed['ok'] is True
        assert refreshed['engine'] == 'pi'
        assert refreshed['account'] == pi_account_id
        assert refreshed['card']['remaining_text'] == '$70'
        assert refreshed['card']['used_text'] == '$30'
        assert refreshed['card']['total_text'] == '$100'
        assert refreshed['card']['remote_quota']['remaining'] == 70.0
        assert refreshed['card']['live_query_supported'] is True
        assert len(requests) == 2

        providers = {provider['id']: provider for provider in data['custom_providers']}
        step_remote = providers[step['id']]['remote_quota']
        assert set(step_remote) == {
            'ok', 'provider_kind', 'unlimited', 'total', 'used', 'remaining',
            'used_pct', 'remaining_pct', 'currency', 'period_key', 'period_label', 'total_text',
            'used_text', 'remaining_text', 'updated_at', 'error', 'balance_only',
            'low_balance_threshold', 'low_balance_pct',
        }
        assert step_remote['ok'] is True
        assert step_remote['low_balance_threshold'] is None
        assert step_remote['low_balance_pct'] == 5.0
        assert step_remote['period_key'] == 'total'
        assert step_remote['period_label'] == '累计'
        assert step_remote['used'] == 25.0
        assert step_remote['total'] == 100.0
        assert step_remote['remaining'] == 75.0
        assert step_remote['used_text'] == '$25'
        assert step_remote['total_text'] == '$100'
        assert step_remote['remaining_text'] == '$75'
        assert 'remote_quota' not in providers[ordinary['id']]
        serialized = json.dumps([data, refreshed], ensure_ascii=False)
        assert API_KEY not in serialized
        assert OTHER_API_KEY not in serialized

        pi_card = next(card for card in data['quotas'] if card['engine'] == 'pi')
        assert pi_card['provider_id'] == step['id']
        assert pi_card['is_gateway_binding'] is True
        assert pi_card['source'] == '网关通道'
        assert pi_card['live_query_supported'] is True
        assert pi_card['display_mode'] == 'quota'
        assert pi_card['windows'][0]['label'] == 'STEP 额度（累计）'
        assert pi_card['windows'][0]['used_pct'] == 25.0
        assert '剩余 $75 / $100' in pi_card['windows'][0]['value_text']
        assert '已用 $25' in pi_card['windows'][0]['value_text']

        summary_account_cards = pi_card['accounts_quotas']
        assert len(summary_account_cards) == 1
        summary_active_card = summary_account_cards[0]
        assert summary_active_card['account_id'] == pi_account_id
        for card in (pi_card, summary_active_card):
            assert card['remaining_text'] == '$75'
            assert card['used_text'] == '$25'
            assert card['total_text'] == '$100'
            assert card['currency'] == 'USD'
            assert card['period_key'] == 'total'
            assert card['period_label'] == '累计'
            assert card['balance_only'] is False
            assert card['unlimited'] is False
            assert card['remote_quota']['remaining'] == 75.0
            assert card['remote_quota']['remaining_text'] == '$75'
            assert card['remote_quota']['used_text'] == '$25'
            assert card['remote_quota']['total_text'] == '$100'
            assert card['budget']['provider_id'] == step['id']
            assert card['budget']['daily_limit_usd'] == 10.0
            assert card['budget']['total_limit_usd'] == 100.0
            assert card['remote_quota_effective']['enabled'] is True

        account_cards = asyncio.run(inspectors[0].inspect_engine_accounts('pi'))
        active_card = next(card for card in account_cards if card['is_active'])
        assert active_card['windows'][0]['used_pct'] == 30.0
        assert '剩余 $70 / $100' in active_card['windows'][0]['value_text']
        assert active_card['remaining_text'] == '$70'
        assert active_card['remote_quota']['used'] == 30.0
        assert len(requests) == 2
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 通用多协议远端额度引擎
# ---------------------------------------------------------------------------

REMOTE_QUOTA_RESULT_KEYS = {
    'ok', 'provider_kind', 'unlimited', 'total', 'used', 'remaining',
    'used_pct', 'remaining_pct', 'currency', 'period_key', 'period_label', 'total_text',
    'used_text', 'remaining_text', 'updated_at', 'error', 'balance_only',
    'low_balance_threshold', 'low_balance_pct',
}


def make_remote_provider(preset, *, provider_id=None, base_url='https://api.example.com', **remote_quota):
    """构造带显式 remote_quota 配置的渠道。"""
    provider = make_provider(provider_id or f'remote-{preset}', base_url=base_url)
    provider['remote_quota'] = dict(enabled=True, preset=preset, **remote_quota)
    return provider


def test_remote_quota_presets_expose_frontend_metadata():
    presets = {item['id']: item for item in quota.REMOTE_QUOTA_PRESETS}
    assert set(presets) == {
        'air_outer', 'openai_billing', 'openrouter', 'deepseek', 'moonshot', 'custom',
    }
    required = {
        'id', 'name', 'description', 'default_method', 'default_auth_type',
        'default_path', 'supports_custom_url', 'example_mapping',
    }
    for item in presets.values():
        assert required <= set(item)
        assert item['default_method'] in ('GET', 'POST')
        assert item['default_auth_type'] in ('bearer', 'x-api-key', 'header')
        assert isinstance(item['example_mapping'], dict)
    assert presets['air_outer']['supports_custom_url'] is True
    assert presets['custom']['supports_custom_url'] is True


def test_preset_parser_registry_dispatches_registered_parser(monkeypatch):
    assert set(quota.PRESET_PARSER_REGISTRY) == {
        'openrouter', 'deepseek', 'moonshot', 'custom',
    }
    payload = {'data': {'balance': 1}}
    spec = {'preset': 'custom'}
    sentinel = {'ok': True}
    calls = []

    def parser(actual_payload, actual_spec):
        calls.append((actual_payload, actual_spec))
        return sentinel

    monkeypatch.setitem(quota.PRESET_PARSER_REGISTRY, 'custom', parser)
    assert quota._parse_preset_payload('custom', payload, spec) is sentinel
    assert calls == [(payload, spec)]


def test_parse_preset_payload_rejects_unregistered_preset():
    with pytest.raises(ValueError, match='^未知的远端额度预设$'):
        quota._parse_preset_payload('not-registered', {}, {})


@pytest.mark.parametrize('raw,expected', [
    (None, None),
    ({}, None),
    ({'preset': 'deepseek'}, None),
    ({'enabled': None, 'preset': 'deepseek'}, None),
    ({'enabled': False}, {'enabled': False}),
    ({'enabled': False, 'preset': 'bogus', 'stale_field': 1}, {'enabled': False}),
])
def test_normalize_remote_quota_config_disabled(raw, expected):
    assert quota.normalize_remote_quota_config(raw) == expected


def test_normalize_remote_quota_config_applies_preset_defaults():
    config = quota.normalize_remote_quota_config({'enabled': True, 'preset': 'moonshot'})
    assert config == dict(
        enabled=True,
        preset='moonshot',
        url='',
        method='GET',
        auth_type='bearer',
        auth_header='Authorization',
        auth_prefix='Bearer ',
        currency='CNY',
        period_key='',
        mapping={'scale': 1.0},
        scale=1.0,
        low_balance_threshold=None,
        low_balance_pct=5.0,
    )


def test_normalize_remote_quota_config_custom_fields():
    config = quota.normalize_remote_quota_config({
        'enabled': True,
        'preset': 'custom',
        'url': 'https://billing.example.com/balance',
        'method': 'post',
        'auth_type': 'x-api-key',
        'mapping': {
            'total_path': 'data.items.0.total',
            'remaining_path': 'data.items.0.balance',
            'currency_path': 'data.items.0.currency',
            'scale': 2,
        },
    })
    assert config['method'] == 'POST'
    assert config['auth_type'] == 'x-api-key'
    assert config['auth_header'] == 'x-api-key'
    assert config['auth_prefix'] == ''
    assert config['scale'] == 2.0
    assert config['mapping']['scale'] == 2.0
    assert config['mapping']['total_path'] == 'data.items.0.total'
    assert config['mapping']['remaining_path'] == 'data.items.0.balance'
    assert config['low_balance_threshold'] is None
    assert config['low_balance_pct'] == 5.0


@pytest.mark.parametrize('threshold,pct,expected_threshold,expected_pct', [
    (None, None, None, 5.0),
    (0, 0, 0.0, 0.0),
    ('12.50', '7.5', 12.5, 7.5),
    (100, 100, 100.0, 100.0),
])
def test_normalize_remote_quota_config_low_balance_thresholds(
    threshold, pct, expected_threshold, expected_pct,
):
    config = quota.normalize_remote_quota_config({
        'enabled': True,
        'preset': 'deepseek',
        'low_balance_threshold': threshold,
        'low_balance_pct': pct,
    })
    assert config['low_balance_threshold'] == expected_threshold
    assert config['low_balance_pct'] == expected_pct


@pytest.mark.parametrize('field,value', [
    ('low_balance_threshold', -1),
    ('low_balance_threshold', True),
    ('low_balance_threshold', float('nan')),
    ('low_balance_threshold', float('inf')),
    ('low_balance_threshold', 'bad'),
    ('low_balance_pct', -1),
    ('low_balance_pct', 100.1),
    ('low_balance_pct', True),
    ('low_balance_pct', float('nan')),
    ('low_balance_pct', float('inf')),
    ('low_balance_pct', 'bad'),
])
def test_normalize_remote_quota_config_rejects_invalid_low_balance_thresholds(field, value):
    with pytest.raises(ValueError):
        quota.normalize_remote_quota_config({
            'enabled': True, 'preset': 'deepseek', field: value,
        })


def test_normalize_remote_quota_config_custom_header_auth():
    config = quota.normalize_remote_quota_config({
        'enabled': True,
        'preset': 'custom',
        'url': 'https://billing.example.com/balance',
        'auth_type': 'header',
        'auth_header': 'X-Custom-Key',
        'auth_prefix': 'Token ',
        'mapping': {'remaining_path': 'data.balance'},
    })
    assert config['auth_header'] == 'X-Custom-Key'
    assert config['auth_prefix'] == 'Token '


@pytest.mark.parametrize('raw', [
    [],
    {'enabled': True},
    {'enabled': True, 'preset': 'nope'},
    {'enabled': True, 'preset': 'deepseek', 'unknown': 1},
    {'enabled': True, 'preset': 'deepseek', 'method': 'PUT'},
    {'enabled': True, 'preset': 'deepseek', 'auth_type': 'basic'},
    {'enabled': True, 'preset': 'deepseek', 'auth_type': 'header'},
    {'enabled': True, 'preset': 'deepseek', 'auth_header': 'Host'},
    {'enabled': True, 'preset': 'deepseek', 'auth_header': 'bad header'},
    {'enabled': True, 'preset': 'deepseek', 'auth_header': 'A' * 65},
    {'enabled': True, 'preset': 'deepseek', 'auth_prefix': 'x\nInjected: 1'},
    {'enabled': True, 'preset': 'custom'},
    {'enabled': True, 'preset': 'custom', 'url': 'http://billing.example.com/x',
     'mapping': {'remaining_path': 'data.balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://user:pass@billing.example.com/x',
     'mapping': {'remaining_path': 'data.balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://127.0.0.1/x',
     'mapping': {'remaining_path': 'data.balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://10.0.0.5/x',  # privacy-audit: ignore
     'mapping': {'remaining_path': 'data.balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://2130706433/x',
     'mapping': {'remaining_path': 'data.balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://0x7f000001/x',
     'mapping': {'remaining_path': 'data.balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://localhost/x',
     'mapping': {'remaining_path': 'data.balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://foo.local/x',
     'mapping': {'remaining_path': 'data.balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/\x01',
     'mapping': {'remaining_path': 'data.balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x#frag',
     'mapping': {'remaining_path': 'data.balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x', 'scale': 0},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x', 'scale': -1},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x',
     'scale': float('nan')},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x',
     'scale': float('inf')},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x', 'scale': True},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x', 'mapping': []},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x',
     'mapping': {'bad_path': 'data.x'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x',
     'mapping': {'remaining_path': 'data..balance'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x',
     'mapping': {'remaining_path': 'data.balance[0]'}},
    {'enabled': True, 'preset': 'custom', 'url': 'https://billing.example.com/x',
     'mapping': {'remaining_path': 'a' * 201}},
])
def test_normalize_remote_quota_config_rejects_invalid(raw):
    with pytest.raises(ValueError):
        quota.normalize_remote_quota_config(raw)


@pytest.mark.parametrize('base_url', [BASE_URL, 'https://CO.provider.example.', BASE_URL + '/v1'])
def test_resolve_legacy_air_outer_spec(base_url):
    provider = make_provider(base_url=base_url)
    spec = quota.resolve_remote_quota_spec(provider)
    assert spec['preset'] == 'air_outer'
    assert spec['url'] == quota.AIR_OUTER_COST_URL
    assert quota.supports_remote_quota(provider) is True
    assert spec['low_balance_threshold'] is None
    assert spec['low_balance_pct'] == 5.0


def test_resolve_explicit_air_outer_on_other_public_domain():
    provider = make_provider(
        base_url='https://gateway.example.com/v1',
        remote_quota={'enabled': True, 'preset': 'air_outer'},
    )
    spec = quota.resolve_remote_quota_spec(provider)
    assert spec['preset'] == 'air_outer'
    assert spec['url'] == 'https://gateway.example.com/desk/v2/open/cost'
    assert quota.supports_remote_quota(provider) is True


def test_resolve_explicit_air_outer_custom_url():
    provider = make_provider(
        base_url='https://gateway.example.com/v1',
        remote_quota={
            'enabled': True,
            'preset': 'air_outer',
            'url': 'https://gateway.example.com/custom/cost',
        },
    )
    assert quota.resolve_remote_quota_spec(provider)['url'] == 'https://gateway.example.com/custom/cost'


def test_explicit_disable_suppresses_legacy_air_outer():
    provider = make_provider(remote_quota={'enabled': False})
    assert quota.resolve_remote_quota_spec(provider) is None
    assert quota.supports_remote_quota(provider) is False


def test_ordinary_domain_still_unsupported_without_config():
    assert quota.supports_remote_quota(make_provider(base_url='https://other.example')) is False


def test_fetch_explicit_air_outer_reuses_protocol_on_other_domain(monkeypatch):
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json=make_payload())

    mock_client(monkeypatch, handler)
    provider = make_provider(
        base_url='https://gateway.example.com/v1',
        remote_quota={'enabled': True, 'preset': 'air_outer'},
    )
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['ok'] is True
    assert result['provider_kind'] == 'air_outer'
    assert set(result) == REMOTE_QUOTA_RESULT_KEYS
    assert str(requests[0].url) == 'https://gateway.example.com/desk/v2/open/cost'


def test_fetch_openai_billing_queries_usage_when_used_missing(monkeypatch):
    requests = []

    def handler(request):
        requests.append(request)
        if request.url.path.endswith('/subscription'):
            return httpx.Response(200, json={'hard_limit_usd': 100.0})
        if request.url.path.endswith('/usage'):
            return httpx.Response(200, json={'total_usage': 2500})
        return httpx.Response(404)

    mock_client(monkeypatch, handler)
    provider = make_remote_provider('openai_billing', base_url='https://billing.example.com/v1')
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['ok'] is True
    assert result['provider_kind'] == 'openai_billing'
    assert (result['total'], result['used'], result['remaining']) == (100.0, 25.0, 75.0)
    assert result['used_pct'] == 25.0
    assert result['balance_only'] is False
    assert len(requests) == 2
    assert requests[0].url.path == '/v1/dashboard/billing/subscription'
    assert requests[1].url.path == '/v1/dashboard/billing/usage'
    assert requests[1].url.params['start_date']
    assert requests[1].url.params['end_date']


def test_fetch_openai_billing_single_response_one_api(monkeypatch):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={
            'total_granted': 50.0,
            'total_used': 10.0,
            'total_available': 40.0,
        })

    mock_client(monkeypatch, handler)
    provider = make_remote_provider('openai_billing', base_url='https://billing.example.com')
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['ok'] is True
    assert (result['total'], result['used'], result['remaining']) == (50.0, 10.0, 40.0)
    assert len(calls) == 1


def test_fetch_openai_billing_available_only_is_balance_mode(monkeypatch):
    mock_client(monkeypatch, lambda request: httpx.Response(200, json={'total_available': 7.5}))
    provider = make_remote_provider('openai_billing', base_url='https://billing.example.com')
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['ok'] is True
    assert result['balance_only'] is True
    assert result['total'] is None
    assert result['used'] is None
    assert result['remaining'] == 7.5
    assert result['remaining_text'] == '$7.5'


def test_fetch_openrouter_limited_and_unlimited(monkeypatch):
    payloads = iter([
        {'data': {'limit': 20.0, 'usage': 5.0, 'limit_remaining': 15.0}},
        {'data': {'limit': None, 'usage': 3.0, 'limit_remaining': None}},
    ])
    mock_client(monkeypatch, lambda request: httpx.Response(200, json=next(payloads)))
    provider = make_remote_provider('openrouter', base_url='https://openrouter.ai/api/v1')
    store = quota.ProviderRemoteQuotaStore()

    limited = asyncio.run(store.fetch_provider(provider, None))
    assert limited['ok'] is True
    assert limited['provider_kind'] == 'openrouter'
    assert (limited['total'], limited['used'], limited['remaining']) == (20.0, 5.0, 15.0)
    assert limited['used_pct'] == 25.0
    assert limited['currency'] == 'USD'
    assert limited['balance_only'] is False

    unlimited = asyncio.run(store.fetch_provider(provider, None, force=True))
    assert unlimited['unlimited'] is True
    assert unlimited['total'] is None
    assert unlimited['remaining'] is None
    assert unlimited['used_text'] == '$3'
    assert unlimited['remaining_text'] == '不限'


def test_fetch_deepseek_balance_only_and_card(monkeypatch):
    monkeypatch.setattr(quota, 'time', SimpleNamespace(
        monotonic=lambda: 100.0, time=lambda: 777.0,
    ))
    mock_client(monkeypatch, lambda request: httpx.Response(200, json={
        'balance_infos': [{'currency': 'CNY', 'total_balance': '12.50'}],
    }))
    provider = make_remote_provider('deepseek', base_url='https://api.deepseek.com/v1')
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['ok'] is True
    assert result['provider_kind'] == 'deepseek'
    assert result['balance_only'] is True
    assert result['total'] is None
    assert result['used'] is None
    assert result['remaining'] == 12.5
    assert result['remaining_text'] == '¥12.5'
    assert quota.to_quota_card_fields(result, base_note='在线') == dict(
        can_query_live=True,
        display_mode='status',
        stale=False,
        error='',
        updated_at=777.0,
        windows=[],
        note='在线 · 渠道实时余额 ¥12.5',
        remaining_text='¥12.5', used_text='', total_text='',
        remaining=12.5, used=None, total=None, used_pct=None, remaining_pct=None,
        currency='CNY', period_key='', period_label='', balance_only=True,
        unlimited=False, provider_kind='deepseek',
        low_balance_threshold=None, low_balance_pct=5.0,
        remote_quota=dict(
            ok=True, remaining_text='¥12.5', used_text='', total_text='',
            remaining=12.5, used=None, total=None, used_pct=None, remaining_pct=None,
            currency='CNY', period_key='', period_label='', balance_only=True,
            unlimited=False, provider_kind='deepseek',
            low_balance_threshold=None, low_balance_pct=5.0,
            updated_at=777.0, error='',
        ),
    )


def test_fetch_low_balance_thresholds_reach_card_and_safe_snapshot(monkeypatch):
    mock_client(monkeypatch, lambda request: httpx.Response(200, json={
        'balance_infos': [{'currency': 'CNY', 'total_balance': 0}],
    }))
    provider = make_remote_provider(
        'deepseek',
        base_url='https://api.deepseek.com/v1',
        low_balance_threshold='2.5',
        low_balance_pct='8',
    )
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['remaining'] == 0.0
    assert result['low_balance_threshold'] == 2.5
    assert result['low_balance_pct'] == 8.0

    card = quota.to_quota_card_fields(dict(result, api_key=API_KEY, secret='must-not-leak'))
    assert card['low_balance_threshold'] == 2.5
    assert card['low_balance_pct'] == 8.0
    assert card['remote_quota']['low_balance_threshold'] == 2.5
    assert card['remote_quota']['low_balance_pct'] == 8.0
    assert card['remote_quota']['remaining'] == 0.0
    assert API_KEY not in repr(card)
    assert 'must-not-leak' not in repr(card)


def test_to_quota_card_fields_cleans_invalid_low_balance_thresholds():
    remote = quota._balance_result('deepseek', 1.0, 'CNY', '', now=123)
    card = quota.to_quota_card_fields(dict(
        remote, low_balance_threshold='bad', low_balance_pct=101,
    ))
    assert card['low_balance_threshold'] is None
    assert card['low_balance_pct'] == 5.0
    assert card['remote_quota']['low_balance_threshold'] is None
    assert card['remote_quota']['low_balance_pct'] == 5.0


def test_fetch_moonshot_defaults_to_cny(monkeypatch):
    mock_client(monkeypatch, lambda request: httpx.Response(200, json={
        'code': 0,
        'data': {'available_balance': 8.8},
    }))
    provider = make_remote_provider('moonshot', base_url='https://api.moonshot.cn/v1')
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['ok'] is True
    assert result['provider_kind'] == 'moonshot'
    assert result['balance_only'] is True
    assert result['currency'] == 'CNY'
    assert result['remaining'] == 8.8
    assert result['remaining_text'] == '¥8.8'


def test_fetch_custom_dot_path_scale_post_and_header_auth(monkeypatch):
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={
            'data': {'items': [{
                'total': 100,
                'used': 25,
                'balance': 12.5,
                'currency': 'CNY',
                'period': 'monthly',
            }]},
        })

    mock_client(monkeypatch, handler)
    provider = make_remote_provider(
        'custom',
        base_url='https://billing.example.com',
        url='https://billing.example.com/balance',
        method='POST',
        auth_type='x-api-key',
        mapping={
            'total_path': 'data.items.0.total',
            'used_path': 'data.items.0.used',
            'remaining_path': 'data.items.0.balance',
            'currency_path': 'data.items.0.currency',
            'period_path': 'data.items.0.period',
            'scale': 2,
        },
    )
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['ok'] is True
    assert result['provider_kind'] == 'custom'
    assert (result['total'], result['used'], result['remaining']) == (200.0, 50.0, 25.0)
    assert result['currency'] == 'CNY'
    assert result['period_key'] == 'monthly'
    assert result['used_pct'] == 25.0
    assert requests[0].method == 'POST'
    assert requests[0].headers['x-api-key'] == API_KEY
    assert 'content-type' in requests[0].headers


def test_fetch_custom_remaining_only_is_balance_mode(monkeypatch):
    mock_client(monkeypatch, lambda request: httpx.Response(200, json={
        'data': {'balance': 20},
    }))
    provider = make_remote_provider(
        'custom',
        url='https://billing.example.com/balance',
        mapping={'remaining_path': 'data.balance', 'scale': 0.5},
    )
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['ok'] is True
    assert result['balance_only'] is True
    assert result['total'] is None
    assert result['used'] is None
    assert result['remaining'] == 10.0
    assert result['remaining_text'] == '10'


def test_fetch_blocks_dns_resolving_to_loopback(monkeypatch):
    def fake_getaddrinfo(host, port):
        return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('127.0.0.1', port))]

    monkeypatch.setattr(quota.socket, 'getaddrinfo', fake_getaddrinfo)

    def forbidden(**kwargs):
        raise AssertionError('SSRF 目标不应创建 HTTP 客户端')

    monkeypatch.setattr(quota.httpx, 'AsyncClient', forbidden)
    provider = make_remote_provider(
        'custom',
        url='https://rebind.example.com/balance',
        mapping={'remaining_path': 'data.balance'},
    )
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['ok'] is False
    assert result['error'] == '目标地址不安全'


def test_fetch_trusted_local_gateway_uses_direct_connection(monkeypatch):
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={'data': {'balance': 5}})

    created = mock_client(monkeypatch, handler)

    def forbidden_proxy(exit_id):
        raise AssertionError('本机网关不应经过出口代理')

    provider = make_remote_provider(
        'custom',
        url='http://127.0.0.1:3430/v1',
        mapping={'remaining_path': 'data.balance'},
    )
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(
        provider, SimpleNamespace(proxy_url_for=forbidden_proxy),
    ))
    assert result['ok'] is True
    assert result['remaining'] == 5.0
    assert created[0]['proxy'] is None
    assert str(requests[0].url) == 'http://127.0.0.1:3430/v1'


def test_fetch_generic_failure_redacts_upstream_body(monkeypatch):
    mock_client(monkeypatch, lambda request: httpx.Response(
        200, text=f'{API_KEY} {UPSTREAM_TEXT}',
    ))
    provider = make_remote_provider('deepseek', base_url='https://api.deepseek.com')
    result = asyncio.run(quota.ProviderRemoteQuotaStore().fetch_provider(provider, None))
    assert result['ok'] is False
    assert result['error'] == '响应格式异常'
    assert API_KEY not in repr(result)
    assert UPSTREAM_TEXT not in repr(result)


def test_test_remote_quota_forces_fresh_query_and_redacts(monkeypatch):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={
            'balance_infos': [{'currency': 'USD', 'total_balance': 4.0}],
        })

    mock_client(monkeypatch, handler)
    provider = make_remote_provider('deepseek', base_url='https://api.deepseek.com')
    first = asyncio.run(quota.test_remote_quota(provider, None))
    second = asyncio.run(quota.test_remote_quota(provider, None))
    assert first['ok'] is True
    assert second['ok'] is True
    assert len(calls) == 2
    assert API_KEY not in repr(first)
    assert UPSTREAM_TEXT not in repr(first)


def test_test_remote_quota_returns_error_for_unsupported_provider():
    result = asyncio.run(quota.test_remote_quota(
        make_provider(remote_quota={'enabled': False}), None,
    ))
    assert result['ok'] is False
    assert result['error']
