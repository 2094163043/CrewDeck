"""用量汇总 100× 快速链路、积分池倍率提示与渠道额度连接池回退回归。"""
from __future__ import annotations

import asyncio
import time
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes
from modules import provider_remote_quota
from modules import usage_core
from modules import workbuddy_models
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    # 统一在免密内网测试模式下运行，避免鉴权中间件拦截。
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


@pytest.fixture
def api(monkeypatch, tmp_path):
    # 隔离账号目录与数据库，并桩掉外部网关、渠道与预测依赖。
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
    # 创建两个 agy 账号，用于覆盖多账号分卡缓存预热与后台强刷路径。
    ea.change(db, 'agy', name='第一号')
    second = ea.change(db, 'agy', name='第二号')['items'][-1]['id']
    ea.change(db, 'agy', activate=second)
    return ea.accounts(db, 'agy')


def _cards(db: HubDatabase, stamp: int) -> list[dict]:
    # 构造带版本戳的多账号分卡，便于验证响应是否来自旧快照。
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
    # 最小统计响应结构，空 by_account 走目录倍率解析分支。
    return {
        'days': days,
        'daily': [],
        'totals': {'total_tokens': days * 10, 'turns': days},
        'by_account': [],
        'by_model': [],
    }


def _provider() -> dict:
    # 模拟已配置 OpenRouter 远端额度的测试渠道。
    return {
        'id': 'custom_test_provider',
        'name': '测试渠道',
        'protocol': 'openai',
        'base_url': 'https://example.test/v1',
        'default_exit': 'oracle_sg',
        'models': [],
        'default_model': '',
        'has_key': True,
        'remote_quota_config': {'enabled': True, 'preset': 'openrouter'},
        'remote_quota_effective': {
            'enabled': True, 'auto': False, 'preset': 'openrouter', 'label': 'OpenRouter',
        },
    }


def test_stream_multi_full_summary_non_blocking_with_gateways_and_providers(api, monkeypatch):
    # 预热网关、主卡、渠道远程额度与多账号分卡缓存后，将强刷探测全部阻塞 1.2 秒，
    # 验证新工作台「刷新全部」（无 quotas_only）依然秒回旧快照并仅排队后台强刷。
    db, app, _router, runner = api
    _two_named_accounts(db)
    # 打开本机网关展示开关，确保网关缓存读路径被实际覆盖。
    db.set_setting('ui_prefs', {'show_local_gateways': True})

    old_cards = _cards(db, 1)
    forced_cards = _cards(db, 2)
    old_main = [dict(engine='agy', updated_at=1, windows=[])]
    forced_main = [dict(engine='agy', updated_at=2, windows=[])]
    old_remote = {'custom_test_provider': {'ok': True, 'used': 25, 'remaining': 75}}
    forced_remote = {'custom_test_provider': {'ok': True, 'used': 30, 'remaining': 70}}

    async def inspect(self, engine, force=False, *, live_agy=False):
        # 强刷分支模拟慢探测，验证多账号强刷不会阻塞主响应。
        if force:
            await asyncio.sleep(1.2)
            return [dict(card) for card in forced_cards]
        return [dict(card) for card in old_cards]

    async def all_quotas(self, force=False, *, warm_after=None):
        # 主卡强刷模拟慢探测，非强刷直接返回预热缓存。
        if force:
            await asyncio.sleep(1.2)
            return [dict(card) for card in forced_main]
        return [dict(card) for card in old_main]

    async def remote_quotas(self, *, force=False):
        # 渠道远程额度强刷模拟慢探测，非强刷直接返回预热缓存。
        if force:
            await asyncio.sleep(1.2)
            return forced_remote
        return old_remote

    async def gateways_snapshot(_db=None, *, force=False, **kwargs):
        # 网关强刷模拟慢探测，验证网关快照读缓存后后台化。
        if force:
            await asyncio.sleep(1.2)
            return {'generic': [{'id': 'gateway-forced'}]}
        return {'generic': [{'id': 'gateway-old', 'name': '预热网关'}]}

    monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts', inspect)
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', all_quotas)
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas', remote_quotas)
    monkeypatch.setattr(http_routes, 'list_custom_providers', lambda *args, **kwargs: [_provider()])
    monkeypatch.setattr(gb, 'usage_gateways_snapshot', gateways_snapshot)
    monkeypatch.setattr(runner, 'broadcast_global', lambda event: None)

    async def run():
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                # 先预热多账号分卡缓存，再预热网关/主卡/渠道缓存。
                warm_multi = await client.get('/api/engine-accounts/agy/quotas')
                assert warm_multi.status_code == 200, warm_multi.text
                assert len(warm_multi.json()['accounts']) == 2
                warm_summary = await client.get('/api/usage/summary?days=7&quotas_only=true')
                assert warm_summary.status_code == 200, warm_summary.text

                started = time.perf_counter()
                response = await asyncio.wait_for(
                    client.get('/api/usage/summary?days=7&force_quota=true&stream_multi=true'),
                    timeout=1,
                )
                elapsed = time.perf_counter() - started
                assert response.status_code == 200, response.text
                # 远小于 1.2 秒的强刷探测耗时，证明主响应未被同步阻塞。
                assert elapsed < 0.4, f'流式全量汇总耗时 {elapsed:.3f}s'
                payload = response.json()
                assert 'analytics' in payload and payload['analytics']['days'] == 7
                assert 'quotas' in payload and payload['quotas']
                assert payload['refresh_queued'] is True
                assert payload['refreshing_engines'] == ['agy']
                # 返回体必须是旧快照，而不是等待强刷完成后写入的新结果。
                assert payload['quotas'][0]['updated_at'] == 1
                assert payload['custom_providers'][0]['remote_quota']['used'] == 25
                assert payload['gateways']['generic'][0]['id'] == 'gateway-old'
        finally:
            await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_independent_credit_rate_hint_for_china_vs_international_and_passthrough(api, monkeypatch):
    # WorkBuddy 国内站与国际站按引擎固定站点独立解析倍率提示，第三方卡自带的提示原样透传。
    db, app, _router, _runner = api
    monkeypatch.setattr(db, 'query_usage_analytics', Mock(return_value=_analytics(7)))

    third_party_hint = {
        'model': 'qoder-pro',
        'rate': 0.2,
        'rate_tag': '0.2×',
        'source': 'catalog',
    }
    quotas = [
        {'engine': 'workbuddy', 'updated_at': 1, 'windows': []},
        {'engine': 'workbuddy_intl', 'updated_at': 1, 'windows': []},
        {'engine': 'qoder', 'updated_at': 1, 'windows': [], 'credit_rate_hint': dict(third_party_hint)},
    ]
    seen_meta_sites: list[str] = []

    def fake_catalog_model_ids(home, binary, *, site='China', **kwargs):
        # 两个站点返回不同模型标识，进一步验证站点参数被独立传递。
        if site == 'International':
            return {'deepseek-v4.1-flash'}
        return {'deepseek-v4.1-flash-sg'}

    def fake_resolve_model_billing_meta(model_id, *, site='', home='', binary='', **kwargs):
        # 按站点返回不同真实付费倍率，若串站会直接暴露在断言中。
        seen_meta_sites.append(site)
        if site == 'China':
            return {'rate': 0.11, 'rate_tag': '0.11×', 'limited_free': False, 'billing': 'credits'}
        if site == 'International':
            return {'rate': 0.03, 'rate_tag': '0.03×', 'limited_free': False, 'billing': 'credits'}
        return {}

    monkeypatch.setattr(workbuddy_models, 'catalog_model_ids', fake_catalog_model_ids)
    monkeypatch.setattr(workbuddy_models, 'resolve_model_billing_meta', fake_resolve_model_billing_meta)
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', AsyncMock(return_value=quotas))
    monkeypatch.setattr(
        usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas', AsyncMock(return_value={}),
    )

    async def run():
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                response = await client.get('/api/usage/summary?days=7')
                assert response.status_code == 200, response.text
                payload = response.json()
                by_engine = {card['engine']: card for card in payload['quotas']}
                assert by_engine['workbuddy']['credit_rate_hint'] == {
                    'model': 'deepseek-v4.1-flash-sg',
                    'rate': 0.11,
                    'rate_tag': '0.11×',
                    'source': 'catalog',
                }
                assert by_engine['workbuddy_intl']['credit_rate_hint'] == {
                    'model': 'deepseek-v4.1-flash',
                    'rate': 0.03,
                    'rate_tag': '0.03×',
                    'source': 'catalog',
                }
                assert by_engine['qoder']['credit_rate_hint'] == third_party_hint
                assert {'China', 'International'} <= set(seen_meta_sites)
        finally:
            await app.state.stop_quota_prefetch()

    asyncio.run(run())


def test_provider_remote_quota_pool_reuse_and_monkeypatch_fallback(monkeypatch):
    # 正常情况下模块保存原始 httpx.AsyncClient 引用供连接池识别；
    # 测试替换 httpx.AsyncClient 时必须回退到临时 async with 客户端分支，不能复用旧连接池。
    assert hasattr(provider_remote_quota, '_ORIG_HTTPX_ASYNC_CLIENT')
    assert provider_remote_quota._ORIG_HTTPX_ASYNC_CLIENT is httpx.AsyncClient

    class FakeResponse:
        status_code = 200

        def json(self):
            return {'data': {'usage': 12.5, 'limit': 100, 'limit_remaining': 87.5}}

    class FakeClient:
        instances: list['FakeClient'] = []

        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.entered = False
            self.exited = False
            self.requests: list[tuple[str, str, dict]] = []
            FakeClient.instances.append(self)

        async def __aenter__(self):
            self.entered = True
            return self

        async def __aexit__(self, exc_type, exc, tb):
            self.exited = True
            return False

        async def request(self, method, url, **kwargs):
            self.requests.append((method, url, dict(kwargs)))
            return FakeResponse()

    def _forbid_shared_client(_proxy):
        raise AssertionError('monkeypatch 回退分支不应复用共享连接池客户端')

    monkeypatch.setattr(provider_remote_quota.httpx, 'AsyncClient', FakeClient)
    monkeypatch.setattr(provider_remote_quota, '_get_shared_async_client', _forbid_shared_client)

    provider = {
        'id': 'fallback_provider',
        'base_url': 'https://example.test/v1',
        'api_key': 'sk-test-key',
        'has_key': True,
        'remote_quota_config': {'enabled': True, 'preset': 'openrouter'},
    }
    store = provider_remote_quota.ProviderRemoteQuotaStore(ttl_seconds=0.0)

    async def run():
        loop = asyncio.get_running_loop()
        # 预置一条旧连接池缓存记录，确认回退路径完全不受其干扰。
        monkeypatch.setitem(
            provider_remote_quota._SHARED_ASYNC_CLIENTS,
            (id(loop), None, False, False),
            (loop, object()),
        )
        result = await store.fetch_provider(provider, None, force=True)
        assert result is not None
        assert result['ok'] is True
        assert result['provider_kind'] == 'openrouter'
        assert result['total'] == 100
        assert result['used'] == 12.5
        assert result['remaining'] == 87.5
        assert len(FakeClient.instances) == 1
        fake_client = FakeClient.instances[0]
        assert fake_client.entered is True and fake_client.exited is True
        assert fake_client.kwargs['proxy'] is None
        assert fake_client.kwargs['trust_env'] is False
        assert fake_client.kwargs['follow_redirects'] is False
        assert fake_client.requests[0][0] == 'GET'
        assert fake_client.requests[0][1] == 'https://example.test/api/v1/key'
        assert provider_remote_quota._ORIG_HTTPX_ASYNC_CLIENT is not FakeClient

    asyncio.run(run())
