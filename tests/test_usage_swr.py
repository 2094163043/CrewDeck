"""用量汇总多账号/自定义渠道远端额度的 SWR 非阻塞与持久化回归测试。"""
from __future__ import annotations

import asyncio
import json
import time
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import custom_providers as cp
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import provider_remote_quota as quota
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


SLOW_SECONDS = 0.6
API_KEY = 'test-only-swr-secret-key'



@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')

def _prepare(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'db')
    ea.change(db, 'agy', name='第一号')
    other = ea.change(db, 'agy', name='第二号')['items'][-1]['id']
    ea.change(db, 'agy', activate=other)
    cp.upsert_custom_provider(
        db, '慢速渠道', 'https://openrouter.ai/api/v1', API_KEY,
        provider_id='custom_slow-provider',
        remote_quota={'enabled': True, 'preset': 'openrouter'},
    )

    probe_calls: list[tuple[str, bool, bool]] = []
    request_calls: list[str] = []
    broadcasts: list[dict] = []

    async def slow_inspect(self, engine, force=False, *, live_agy=False):
        probe_calls.append((engine, bool(force), bool(live_agy)))
        await asyncio.sleep(SLOW_SECONDS)
        group = ea.accounts(db, engine)
        stamp = 2 if force else 1
        return [
            dict(
                engine=engine,
                account_id=str(item['id']),
                account_label=str(item.get('name') or item['id']),
                is_active=str(item['id']) == group['active'],
                updated_at=stamp,
                logged_in=True,
                windows=[],
            )
            for item in group['items']
        ]

    async def slow_request(self, provider, api_key, exit_router):
        request_calls.append(str(provider.get('id') or ''))
        await asyncio.sleep(SLOW_SECONDS)
        return dict(
            ok=True,
            provider_kind='openrouter',
            unlimited=False,
            total=100.0,
            used=25.0,
            remaining=75.0,
            used_pct=25.0,
            remaining_pct=75.0,
            currency='USD',
            period_key='',
            period_label='',
            total_text='$100',
            used_text='$25',
            remaining_text='$75',
            updated_at=time.time(),
            error='',
            balance_only=False,
        )

    monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts', slow_inspect)
    monkeypatch.setattr(
        usage_core.QuotaInspector, 'get_all_quotas',
        AsyncMock(return_value=[dict(engine='agy', updated_at=0, windows=[])]),
    )
    monkeypatch.setattr(quota.ProviderRemoteQuotaStore, '_request', slow_request)
    monkeypatch.setattr(gb, 'usage_gateways_snapshot', AsyncMock(return_value={}))

    def build():
        router = LocalExitProxyRouter()
        runner = ThreadRunManager(db, router)
        app = build_api_app(db, router, runner)

        async def no_exits(*_args, **_kwargs):
            return []

        monkeypatch.setattr(router, 'list_exits_with_status', no_exits)

        def capture(event):
            broadcasts.append(dict(event))

        monkeypatch.setattr(runner, 'broadcast_global', capture)
        return app, runner

    return db, build, probe_calls, request_calls, broadcasts


def _wait_for_background(db, broadcasts, timeout=5.0):
    async def waiter():
        deadline = time.monotonic() + timeout
        state = {'multi': None, 'remote': None, 'engine_event': False, 'provider_event': False}
        while time.monotonic() < deadline:
            state['multi'] = db.get_setting('multi_account_quotas_snapshot')
            state['remote'] = db.get_setting('provider_remote_quotas_snapshot')
            state['engine_event'] = any(
                e.get('type') == 'usage_quotas_refreshed' and e.get('engine') == 'agy'
                for e in broadcasts
            )
            state['provider_event'] = any(
                e.get('type') == 'usage_quotas_refreshed' and e.get('provider_id') == 'custom_slow-provider'
                for e in broadcasts
            )
            has_multi = isinstance(state['multi'], dict) and bool(state['multi'].get('entries'))
            has_remote = (
                isinstance(state['remote'], dict)
                and bool((state['remote'].get('entries') or {}).get('custom_slow-provider'))
            )
            if has_multi and has_remote and state['engine_event'] and state['provider_event']:
                return state
            await asyncio.sleep(0.02)
        return state

    return waiter()


def test_usage_summary_cold_start_returns_immediately_and_persists(monkeypatch, tmp_path):
    db, build, probe_calls, request_calls, broadcasts = _prepare(monkeypatch, tmp_path)
    app, _runner = build()
    try:
        async def run():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                started = time.perf_counter()
                res = await client.get('/api/usage/summary?force_quota=false')
                elapsed = time.perf_counter() - started
                assert res.status_code == 200
                assert elapsed < 0.2, f'冷启动汇总耗时 {elapsed:.3f}s，超过 200ms'

                body = res.json()
                agy_q = next(q for q in body['quotas'] if q['engine'] == 'agy')
                assert agy_q['accounts_quotas'] == []
                prov = next(p for p in body['custom_providers'] if p['id'] == 'custom_slow-provider')
                assert 'remote_quota' not in prov

                state = await _wait_for_background(db, broadcasts)
                assert isinstance(state['multi'], dict) and state['multi'].get('entries')
                assert isinstance(state['remote'], dict) and (state['remote'].get('entries') or {}).get('custom_slow-provider')
                assert state['engine_event'] and state['provider_event']
                assert API_KEY not in json.dumps(state['multi'], ensure_ascii=False)
                assert API_KEY not in json.dumps(state['remote'], ensure_ascii=False)
                agy_entry = next(e for e in state['multi']['entries'] if e['engine'] == 'agy')
                assert len(agy_entry['cards']) == 2
                assert probe_calls == [('agy', False, False)]
                assert request_calls == ['custom_slow-provider']
            await app.state.stop_quota_prefetch()

        asyncio.run(run())
    finally:
        db.close()


def test_usage_summary_restart_hydrates_persisted_snapshot(monkeypatch, tmp_path):
    db, build, probe_calls, request_calls, broadcasts = _prepare(monkeypatch, tmp_path)
    try:
        app1, _runner1 = build()

        async def warm():
            transport = httpx.ASGITransport(app=app1)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                await client.get('/api/usage/summary?force_quota=false')
                state = await _wait_for_background(db, broadcasts)
                assert state['multi'] and state['remote']
            await app1.state.stop_quota_prefetch()

        asyncio.run(warm())

        # 令持久化快照时间戳过期，验证重启后直接水合旧快照且不自动触发多账号后台刷新。
        raw_multi = db.get_setting('multi_account_quotas_snapshot')
        for entry in raw_multi['entries']:
            entry['ts'] = 1.0
        db.set_setting('multi_account_quotas_snapshot', raw_multi)
        raw_remote = db.get_setting('provider_remote_quotas_snapshot')
        for record in (raw_remote.get('entries') or {}).values():
            record['ts'] = 1.0
        db.set_setting('provider_remote_quotas_snapshot', raw_remote)

        probes_before = len(probe_calls)
        app2, _runner2 = build()

        async def check():
            transport = httpx.ASGITransport(app=app2)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                started = time.perf_counter()
                res = await client.get('/api/usage/summary?force_quota=false')
                elapsed = time.perf_counter() - started
                assert res.status_code == 200
                assert elapsed < 0.2, f'重启后水合汇总耗时 {elapsed:.3f}s，超过 200ms'

                body = res.json()
                agy_q = next(q for q in body['quotas'] if q['engine'] == 'agy')
                cards = agy_q['accounts_quotas']
                assert len(cards) == 2
                assert all(card.get('updated_at') == 1 for card in cards)
                prov = next(p for p in body['custom_providers'] if p['id'] == 'custom_slow-provider')
                assert prov['remote_quota']['ok'] is True
                assert prov['remote_quota']['used'] == 25.0
            # 只读缓存读取不再自动触发多账号上游刷新。
            assert len(probe_calls) == probes_before
            await app2.state.stop_quota_prefetch()

        asyncio.run(check())
        assert len(probe_calls) == probes_before
    finally:
        db.close()


def test_usage_summary_force_quota_still_blocks_for_latest(monkeypatch, tmp_path):
    db, build, probe_calls, request_calls, broadcasts = _prepare(monkeypatch, tmp_path)
    app, _runner = build()
    try:
        async def run():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                started = time.perf_counter()
                res = await asyncio.wait_for(
                    client.get('/api/usage/summary?force_quota=true'), 5,
                )
                elapsed = time.perf_counter() - started
                assert res.status_code == 200
                assert elapsed >= SLOW_SECONDS * 0.8

                body = res.json()
                agy_q = next(q for q in body['quotas'] if q['engine'] == 'agy')
                assert len(agy_q['accounts_quotas']) == 2
                assert all(card['updated_at'] == 2 for card in agy_q['accounts_quotas'])
                prov = next(p for p in body['custom_providers'] if p['id'] == 'custom_slow-provider')
                assert prov['remote_quota']['ok'] is True
                assert prov['remote_quota']['used'] == 25.0
                assert any(force for _engine, force, _live in probe_calls)
                assert request_calls == ['custom_slow-provider']
            await app.state.stop_quota_prefetch()

        asyncio.run(run())
    finally:
        db.close()
