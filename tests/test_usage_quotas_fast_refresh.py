"""用量汇总快速刷新回归：统计跳过、快照秒回、后台强刷与冷启动兜底。"""
from __future__ import annotations

import asyncio
import time
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from modules import account_failover as af
from modules import auth_core
from modules import custom_providers as cp
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


@pytest.fixture
def api(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(gb, 'usage_gateways_snapshot', AsyncMock(return_value={}))
    monkeypatch.setattr(http_routes, 'list_custom_providers', lambda *args, **kwargs: [])
    monkeypatch.setattr(http_routes, 'with_provider_budgets', lambda _db, providers: providers)
    monkeypatch.setattr(http_routes, 'attach_quota_forecasts', lambda _db, quotas: (quotas, []))
    app = build_api_app(db, router, runner)
    yield db, app, router, runner
    db.close()


def _two_named_accounts(db: HubDatabase) -> dict:
    ea.change(db, 'agy', name='第一号')
    second = ea.change(db, 'agy', name='第二号')['items'][-1]['id']
    ea.change(db, 'agy', activate=second)
    return ea.accounts(db, 'agy')


def _cards(db: HubDatabase, stamp: int) -> list[dict]:
    group = ea.accounts(db, 'agy')
    return [
        dict(
            engine='agy',
            account_id=str(item['id']),
            account_label=str(item.get('name') or item['id']),
            is_active=str(item['id']) == group['active'],
            updated_at=stamp,
            logged_in=True,
            windows=[],
        )
        for item in group['items']
    ]


def _analytics(days: int = 7) -> dict:
    return {
        'days': days,
        'daily': [],
        'totals': {'total_tokens': days * 10, 'turns': days},
        'by_account': [],
        'by_model': [],
    }


def _provider(*, has_key: bool = True) -> dict:
    return {
        'id': 'custom_test_provider',
        'name': '测试渠道',
        'protocol': 'openai',
        'base_url': 'https://example.test/v1',
        'default_exit': 'oracle_sg',
        'models': [],
        'default_model': '',
        'has_key': has_key,
        'remote_quota_config': {'enabled': True, 'preset': 'openrouter'},
        'remote_quota_effective': {'enabled': True, 'auto': False, 'preset': 'openrouter', 'label': 'OpenRouter'},
    }


async def _wait_until(predicate, timeout: float = 2.0) -> None:
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(0.01)


def test_quotas_only_skips_analytics_and_keeps_active_cooldowns(api, monkeypatch):
    db, app, _router, _runner = api
    ea.change(db, 'agy', name='唯一账号')
    active_id = ea.active(db, 'agy')
    cooldown = {
        'engine': 'agy',
        'account_id': active_id,
        'kind': 'exhausted',
        'until': time.time() + 300,
        'rate_limited': True,
    }
    analytics = Mock(side_effect=AssertionError('quotas_only 不应查询 messages 统计'))
    account_usage = Mock(side_effect=AssertionError('quotas_only 不应查询账号用量'))
    monkeypatch.setattr(db, 'query_usage_analytics', analytics)
    monkeypatch.setattr(db, 'query_account_model_usage', account_usage)
    monkeypatch.setattr(af, 'list_active_cooldowns', lambda _db: [cooldown])
    monkeypatch.setattr(
        usage_core.QuotaInspector,
        'get_all_quotas',
        AsyncMock(return_value=[dict(engine='agy', account_id=active_id, updated_at=1, windows=[])]),
    )
    monkeypatch.setattr(
        usage_core.QuotaInspector,
        'fetch_custom_provider_remote_quotas',
        AsyncMock(return_value={}),
    )

    async def run():
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                response = await client.get('/api/usage/summary?quotas_only=true')
                assert response.status_code == 200, response.text
                payload = response.json()
                assert payload['quotas_only'] is True
                assert payload['analytics'] is None and payload['usage'] is None
                assert payload['active_cooldowns'] == [cooldown]
                assert {'quotas', 'quota_forecasts', 'gateways', 'custom_providers'} <= payload.keys()
                card = payload['quotas'][0]
                assert card['cooldowns'] == [cooldown]
                assert card['rate_limited'] is True
                assert card['accounts_quotas'][0]['cooldowns'] == [cooldown]
                analytics.assert_not_called()
                account_usage.assert_not_called()
        finally:
            await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_custom_provider_edit_keeps_low_balance_thresholds_without_secrets(api, monkeypatch):
    db, app, _router, runner = api
    # 仅本用例读取真实持久化渠道；其他用例仍使用 api fixture 的轻量空列表。
    monkeypatch.setattr(http_routes, 'list_custom_providers', cp.list_custom_providers)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(http_routes, 'close_cli_pools', AsyncMock())
    secret = 'sk-low-balance-secret'
    remote_quota = {
        'enabled': True, 'preset': 'openrouter',
        'low_balance_threshold': 12.5, 'low_balance_pct': 10,
    }

    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
            response = await client.post('/api/custom-providers', json={
                'id': 'low_balance', 'name': '低余额渠道',
                'base_url': 'https://api.example.com/v1', 'api_key': secret,
                'models': ['test-model'], 'remote_quota': remote_quota,
            })
            assert response.status_code == 200, response.text
            provider = response.json()['provider']
            assert provider['remote_quota_config']['low_balance_threshold'] == 12.5
            assert provider['remote_quota_config']['low_balance_pct'] == 10
            assert secret not in response.text and 'api_key' not in provider

            listed = await client.get('/api/custom-providers')
            assert listed.status_code == 200, listed.text
            assert listed.json()['custom_providers'][0]['remote_quota_config']['low_balance_threshold'] == 12.5
            assert secret not in listed.text

    asyncio.run(run())


def test_quota_broadcast_keeps_low_balance_fields_and_strips_credentials():
    assert {'low_balance_threshold', 'low_balance_pct'} <= usage_core.QUOTA_BROADCAST_CARD_FIELDS
    card = {
        'engine': 'agy', 'low_balance_threshold': 12.5, 'low_balance_pct': 10,
        'api_key': 'top-secret', 'access_token': 'token-secret', 'uid': 'user-secret',
        'remote_quota': {
            'ok': True, 'low_balance_threshold': 12.5, 'low_balance_pct': 10,
            'api_key': 'nested-secret', 'authorization': 'Bearer nested-secret',
            'endpoint': 'https://secret.example', 'cookie': 'session=secret',
        },
        'metadata': {'safe': 'visible', 'secret': 'nested-secret'},
    }
    clean = usage_core.sanitize_quota_card_for_broadcast(card)
    assert clean['low_balance_threshold'] == 12.5 and clean['low_balance_pct'] == 10
    assert clean['remote_quota']['low_balance_threshold'] == 12.5
    assert clean['remote_quota']['low_balance_pct'] == 10
    assert clean['metadata'] == {'safe': 'visible'}
    assert 'secret' not in repr(clean) and 'user-secret' not in repr(clean)


def test_summary_merges_low_balance_thresholds_into_bound_account_cards(api, monkeypatch):
    db, app, _router, _runner = api
    _two_named_accounts(db)
    provider = cp.upsert_custom_provider(
        db, '余额渠道', 'https://api.example.com/v1', 'sk-summary-secret',
        provider_id='low_balance', models=['test-model'],
        remote_quota={'enabled': True, 'preset': 'openrouter',
                      'low_balance_threshold': 12.5, 'low_balance_pct': 10},
    )
    remote = {
        'ok': True, 'remaining': 5, 'used': 95, 'total': 100,
        'low_balance_threshold': 12.5, 'low_balance_pct': 10,
    }
    cards = _cards(db, 2)
    for card in cards:
        card.update(provider_id=provider['id'], gateway_binding={'provider_id': provider['id']})
    monkeypatch.setattr(http_routes, 'list_custom_providers', cp.list_custom_providers)
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', AsyncMock(return_value=[
        {'engine': 'agy', 'updated_at': 1, 'windows': []},
    ]))
    monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts', AsyncMock(return_value=cards))
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas',
                        AsyncMock(return_value={provider['id']: remote}))

    async def run():
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                response = await client.get('/api/usage/summary?quotas_only=true&force_quota=true')
                assert response.status_code == 200, response.text
                payload = response.json()
                provider_row = payload['custom_providers'][0]
                assert provider_row['remote_quota_config']['low_balance_threshold'] == 12.5
                assert provider_row['remote_quota']['low_balance_pct'] == 10
                quota = payload['quotas'][0]
                assert quota['low_balance_threshold'] == 12.5 and quota['low_balance_pct'] == 10
                assert len(quota['accounts_quotas']) == 2
                for account_card in quota['accounts_quotas']:
                    assert account_card['low_balance_threshold'] == 12.5
                    assert account_card['low_balance_pct'] == 10
                    assert account_card['remote_quota']['low_balance_threshold'] == 12.5
                    assert account_card['remote_quota']['low_balance_pct'] == 10
                assert 'sk-summary-secret' not in response.text
        finally:
            await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_stream_force_returns_snapshot_immediately_and_streams_background_refreshes(api, monkeypatch):
    db, app, _router, runner = api
    _two_named_accounts(db)
    old_cards = _cards(db, 1)
    forced_cards = _cards(db, 2)
    old_main = [dict(engine='agy', updated_at=1, windows=[])]
    forced_main = [dict(engine='agy', updated_at=2, windows=[])]
    old_remote = {'custom_test_provider': {'ok': True, 'used': 25, 'remaining': 75}}
    forced_remote = {'custom_test_provider': {'ok': True, 'used': 30, 'remaining': 70}}

    multi_started, main_started, providers_started = asyncio.Event(), asyncio.Event(), asyncio.Event()
    multi_release, main_release, providers_release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    inspect_calls: list[bool] = []
    main_calls: list[bool] = []
    provider_calls: list[bool] = []
    broadcasts: list[dict] = []

    async def inspect(self, engine, force=False, *, live_agy=False):
        inspect_calls.append(bool(force))
        if force:
            multi_started.set()
            await multi_release.wait()
            return [dict(card) for card in forced_cards]
        return [dict(card) for card in old_cards]

    async def all_quotas(self, force=False, *, warm_after=None):
        main_calls.append(bool(force))
        if force:
            main_started.set()
            await main_release.wait()
            return [dict(card) for card in forced_main]
        return [dict(card) for card in old_main]

    async def remote_quotas(self, *, force=False):
        provider_calls.append(bool(force))
        if force:
            providers_started.set()
            await providers_release.wait()
            return forced_remote
        return old_remote

    monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts', inspect)
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', all_quotas)
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas', remote_quotas)
    monkeypatch.setattr(http_routes, 'list_custom_providers', lambda *args, **kwargs: [_provider()])
    monkeypatch.setattr(runner, 'broadcast_global', lambda event: broadcasts.append(dict(event)))

    async def run():
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                warm = await client.get('/api/engine-accounts/agy/quotas')
                assert warm.status_code == 200, warm.text
                assert len(warm.json()['accounts']) == 2

                started = time.perf_counter()
                response = await asyncio.wait_for(
                    client.get('/api/usage/summary?quotas_only=true&stream_multi=true&force_quota=true'),
                    timeout=1,
                )
                elapsed = time.perf_counter() - started
                assert response.status_code == 200, response.text
                assert elapsed < 0.5, f'快照响应耗时 {elapsed:.3f}s'
                payload = response.json()
                assert payload['refresh_queued'] is True
                assert payload['refreshing_engines'] == ['agy']
                assert all(card['updated_at'] == 1 for card in payload['quotas'][0]['accounts_quotas'])
                provider = payload['custom_providers'][0]
                assert provider['remote_quota']['used'] == 25

                await asyncio.wait_for(
                    asyncio.gather(multi_started.wait(), main_started.wait(), providers_started.wait()),
                    timeout=1,
                )
                multi_release.set()
                main_release.set()
                providers_release.set()
                await _wait_until(lambda: len(broadcasts) >= 3)

                assert inspect_calls == [False, True]
                assert main_calls == [False, True]
                assert provider_calls == [False, True]
                assert {
                    'type': 'usage_quotas_refreshed', 'engine': 'agy', 'forced': True,
                } in broadcasts
                assert {
                    'type': 'usage_quotas_refreshed', 'scope': 'quotas', 'forced': True,
                } in broadcasts
                assert {
                    'type': 'usage_quotas_refreshed', 'scope': 'providers', 'forced': True,
                } in broadcasts

                cached = await client.get('/api/engine-accounts/agy/quotas')
                assert cached.status_code == 200, cached.text
                assert all(card['updated_at'] == 2 for card in cached.json()['accounts'])
        finally:
            await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_stream_force_cold_start_falls_back_to_synchronous_fetches(api, monkeypatch):
    db, app, _router, _runner = api
    _two_named_accounts(db)
    cold_cards = _cards(db, 2)
    cold_main = [dict(engine='agy', updated_at=2, windows=[])]
    cold_remote = {'custom_test_provider': {'ok': True, 'used': 10, 'remaining': 90}}
    inspect_calls: list[bool] = []
    main_calls: list[bool] = []
    provider_calls: list[bool] = []

    async def inspect(self, engine, force=False, *, live_agy=False):
        inspect_calls.append(bool(force))
        assert force is True
        return [dict(card) for card in cold_cards]

    async def all_quotas(self, force=False, *, warm_after=None):
        main_calls.append(bool(force))
        return [dict(card) for card in cold_main] if force else []

    async def remote_quotas(self, *, force=False):
        provider_calls.append(bool(force))
        return cold_remote if force else {}

    monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts', inspect)
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', all_quotas)
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas', remote_quotas)
    monkeypatch.setattr(http_routes, 'list_custom_providers', lambda *args, **kwargs: [_provider()])

    async def run():
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                response = await client.get(
                    '/api/usage/summary?quotas_only=true&stream_multi=true&force_quota=true'
                )
                assert response.status_code == 200, response.text
                payload = response.json()
                assert payload['refresh_queued'] is False
                assert payload['refreshing_engines'] == []
                assert all(card['updated_at'] == 2 for card in payload['quotas'][0]['accounts_quotas'])
                assert payload['custom_providers'][0]['remote_quota']['used'] == 10
                assert inspect_calls == [True]
                assert main_calls == [False, True]
                assert provider_calls == [False, True]
        finally:
            await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_stream_force_skips_remote_force_when_no_provider_supports_remote_quota(api, monkeypatch):
    _db, app, _router, _runner = api
    main_calls: list[bool] = []
    provider_calls: list[bool] = []

    async def all_quotas(self, force=False, *, warm_after=None):
        main_calls.append(bool(force))
        return [dict(engine='agy', updated_at=2 if force else 1, windows=[])]

    async def remote_quotas(self, *, force=False):
        provider_calls.append(bool(force))
        assert force is False, '无远端额度渠道时不应同步强刷渠道余额'
        return {}

    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', all_quotas)
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas', remote_quotas)
    monkeypatch.setattr(
        http_routes,
        'list_custom_providers',
        lambda *args, **kwargs: [_provider(has_key=False)],
    )

    async def run():
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                response = await client.get(
                    '/api/usage/summary?quotas_only=true&stream_multi=true&force_quota=true'
                )
                assert response.status_code == 200, response.text
                assert response.json()['refresh_queued'] is True
                assert provider_calls == [False]
                assert main_calls == [False, True]
        finally:
            await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_stop_quota_prefetch_cancels_stream_background_tasks(api, monkeypatch):
    db, app, _router, runner = api
    _two_named_accounts(db)
    old_cards = _cards(db, 1)
    started = {name: asyncio.Event() for name in ('multi', 'quotas', 'providers')}
    cancelled = {name: asyncio.Event() for name in started}
    releases = {name: asyncio.Event() for name in started}
    broadcasts: list[dict] = []

    async def _block(name):
        started[name].set()
        try:
            await releases[name].wait()
        except asyncio.CancelledError:
            cancelled[name].set()
            raise

    async def inspect(self, engine, force=False, *, live_agy=False):
        if force:
            await _block('multi')
            return _cards(db, 2)
        return [dict(card) for card in old_cards]

    async def all_quotas(self, force=False, *, warm_after=None):
        if force:
            await _block('quotas')
        return [dict(engine='agy', updated_at=2 if force else 1, windows=[])]

    async def remote_quotas(self, *, force=False):
        if force:
            await _block('providers')
        return {'custom_test_provider': {'ok': True, 'used': 1}} if not force else {}

    monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts', inspect)
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', all_quotas)
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas', remote_quotas)
    monkeypatch.setattr(http_routes, 'list_custom_providers', lambda *args, **kwargs: [_provider()])
    monkeypatch.setattr(runner, 'broadcast_global', lambda event: broadcasts.append(dict(event)))

    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
            warm = await client.get('/api/engine-accounts/agy/quotas')
            assert warm.status_code == 200, warm.text
            baseline = set(asyncio.all_tasks())
            response = await client.get(
                '/api/usage/summary?quotas_only=true&stream_multi=true&force_quota=true'
            )
            assert response.status_code == 200, response.text
            await asyncio.wait_for(
                asyncio.gather(*(event.wait() for event in started.values())), timeout=1,
            )
            await app.state.stop_quota_prefetch()
            assert all(event.is_set() for event in cancelled.values())
            assert broadcasts == []
            remaining = [task for task in asyncio.all_tasks() if task not in baseline and not task.done()]
            assert remaining == []
            snapshot = db.get_setting('multi_account_quotas_snapshot')
            entry = next(item for item in snapshot['entries'] if item['engine'] == 'agy')
            assert all(card['updated_at'] == 1 for card in entry['cards'])

    asyncio.run(run())


def test_default_summary_parameters_keep_existing_response_contract(api, monkeypatch):
    db, app, _router, _runner = api
    analytics = Mock(return_value=_analytics(7))
    monkeypatch.setattr(db, 'query_usage_analytics', analytics)
    all_quotas = AsyncMock(return_value=[])
    remote_quotas = AsyncMock(return_value={})
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', all_quotas)
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas', remote_quotas)

    async def run():
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                response = await client.get('/api/usage/summary?days=7')
                assert response.status_code == 200, response.text
                payload = response.json()
                assert set(payload) == {
                    'quotas', 'quota_forecasts', 'gateways', 'custom_providers',
                    'analytics', 'usage', 'active_cooldowns', 'exit_traffic',
                }
                assert payload['analytics'] == payload['usage'] == _analytics(7)
                analytics.assert_called_once_with(days=7)
                all_quotas.assert_awaited_once_with(force=False, warm_after=None)
                remote_quotas.assert_awaited_once_with(force=False)
        finally:
            await app.state.stop_quota_prefetch()

    asyncio.run(run())
