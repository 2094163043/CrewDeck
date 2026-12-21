"""账号 429 冷却的生命周期回归：换号、退出、删号、换站点与跨槽隔离。"""
from __future__ import annotations

import json
import time
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules import account_failover as af
from modules import custom_providers as cp
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes as hr
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def env(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: home)
    af._MEM_EXHAUSTED.clear()
    db = HubDatabase(tmp_path / 'hub.db')
    yield db, home
    db.close()
    af._MEM_EXHAUSTED.clear()


def _identity_a(db, engine, account):
    return 'account', 'a' * 64


def _identity_b(db, engine, account):
    return 'account', 'b' * 64


def _add(db, engine='claude'):
    return ea.change(db, engine, name='槽位')['items'][-1]['id']


def _mark(db, engine, account, *, model='model-a', kind='exhausted'):
    if kind == 'exhausted':
        return af.mark_account_exhausted(db, engine, account, model, reason='HTTP 429',
                                         cooldown_sec=86400)
    return af.mark_account_rate_limited(db, engine, account, model, reason='HTTP 429 rate limit')


def _all_entries(db):
    return db.get_setting(af.EXHAUSTED_SETTING_KEY) or {}


def test_identity_change_clears_all_buckets_and_workbuddy_aliases(env, monkeypatch):
    db, _home = env
    account = _add(db, 'workbuddy_intl')
    # WorkBuddy 两套历史别名下各有 3 个桶（model-a / model-b / all），换号后必须一次清空。
    # 先建立身份基线，再直接注入历史双别名记录，避免写入路径主动合并同桶别名键影响清理计数场景。
    monkeypatch.setattr(ea, 'account_identity', _identity_a)
    af.reconcile_account_cooldowns(db, engine='workbuddy_intl', account_id=account,
                                   active_only=False)
    now = time.time()
    seeded = {}
    for engine in ('workbuddy', 'workbuddy_intl'):
        for bucket, model in (('model-a', 'model-a'), ('model-b', 'model-b'), ('all', '')):
            seeded[f'{engine}:{account}:{bucket}'] = {
                'engine': engine,
                'account_id': account,
                'model': model,
                'bucket': bucket,
                'scope': 'account' if bucket == 'all' else 'model',
                'until': now + 3600,
                'marked_at': now,
                'reason': 'HTTP 429',
                'kind': 'exhausted',
            }
    db.set_setting(af.EXHAUSTED_SETTING_KEY, seeded)
    assert len(_all_entries(db)) == 6
    monkeypatch.setattr(ea, 'account_identity', _identity_b)
    result = af.reconcile_account_cooldowns(db, engine='workbuddy_intl', account_id=account,
                                            active_only=True)
    assert result['cleared'] == 6
    assert result['affected_accounts'] == [f'workbuddy:{account}']
    assert _all_entries(db) == {}
    # 新基线已更新；同号刷新不会再次触发清理。
    _mark(db, 'workbuddy_intl', account)
    assert af.reconcile_account_cooldowns(db, active_only=True)['cleared'] == 0
    assert len(_all_entries(db)) == 1


def test_same_identity_refresh_keeps_long_exhausted_cooldown(env, monkeypatch):
    db, _home = env
    account = _add(db)
    monkeypatch.setattr(ea, 'account_identity', _identity_a)
    hit = _mark(db, 'claude', account)
    af.reconcile_account_cooldowns(db, active_only=True)
    # 模拟同号重新登录：token 文件刷新但 account_identity 仍为 A。
    monkeypatch.setattr(ea, 'account_identity', lambda *_args: _identity_a(*_args))
    assert af.reconcile_account_cooldowns(db, active_only=True)['cleared'] == 0
    kept = af.get_account_cooldown(db, 'claude', account, 'model-a')
    assert kept and kept['until'] == hit['until']
    assert kept['kind'] == 'exhausted'


def test_unknown_mock_account_and_stale_memory_cannot_override_sqlite(env):
    db, _home = env
    # 没有账号索引的临时 DB/mock 场景不能把直接指定的 account_id 当孤儿。
    _mark(db, 'claude', 'mock-account')
    assert af.reconcile_account_cooldowns(db, active_only=True)['cleared'] == 0
    assert af.get_account_cooldown(db, 'claude', 'mock-account', 'model-a')
    # 模拟蓝绿槽共享 DB 但不共享内存：本槽残留旧条目，另一槽已删除 DB 记录。
    stale = dict(next(iter(_all_entries(db).values())))
    af._MEM_EXHAUSTED['claude:mock-account:model-a'] = stale
    other = HubDatabase(db.db_path)
    try:
        af.clear_account_cooldown(other, 'claude', 'mock-account')
        assert _all_entries(db) == {}
        assert af.get_account_cooldown(db, 'claude', 'mock-account', 'model-a') is None
        assert af.list_active_cooldowns(db) == []
        assert af._MEM_EXHAUSTED == {}
    finally:
        other.close()


def test_delete_logout_rebind_and_site_change_clear_immediately(env, monkeypatch):
    db, home = env
    monkeypatch.setattr(ea, 'account_identity', _identity_a)
    deleted = _add(db)
    _mark(db, 'claude', deleted)
    ea.change(db, 'claude', remove=deleted)
    assert _all_entries(db) == {}

    logout = _add(db, 'codex')
    auth = ea.home('codex', logout, home) / '.codex' / 'auth.json'
    auth.parent.mkdir(parents=True)
    auth.write_text(json.dumps({'tokens': {'account_id': 'same-account'}}), encoding='utf-8')
    _mark(db, 'codex', logout)
    ea.logout_engine_account(db, 'codex', logout)
    assert _all_entries(db) == {}

    rebound = ea.change(db, 'codex', name='换绑槽位')['items'][-1]['id']
    auth = ea.home('codex', rebound, home) / '.codex' / 'auth.json'
    auth.parent.mkdir(parents=True)
    auth.write_text(json.dumps({'tokens': {'account_id': 'same-account'}}), encoding='utf-8')
    _mark(db, 'codex', rebound)
    ea.rebind_engine_account(db, 'codex', rebound)
    assert _all_entries(db) == {}

    site_account = _add(db, 'workbuddy')
    _mark(db, 'workbuddy', site_account)
    _mark(db, 'workbuddy_intl', site_account)
    ea.change(db, 'workbuddy', action='set_site', account_id=site_account, site='International')
    assert _all_entries(db) == {}


def _client(db):
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    runner.inspect_engines_status = AsyncMock(return_value=[])
    app = hr.build_api_app(db, router, runner)
    return TestClient(app, headers={'X-Real-IP': '100.127.255.255'},
                      client=('127.0.0.1', 50001))


def test_key_routes_clear_only_when_identity_changes(env, monkeypatch):
    db, _home = env
    account = _add(db, 'glm')
    _mark(db, 'glm', account)
    with _client(db) as client:
        response = client.post('/api/providers/glm-key', json={
            'account': account, 'api_key': 'sk-lifecycle-A', 'site': 'cn'})
        assert response.status_code == 200, response.text
        assert _all_entries(db) == {}
        _mark(db, 'glm', account)
        response = client.post('/api/providers/glm-key', json={
            'account': account, 'api_key': 'sk-lifecycle-A', 'site': 'cn'})
        assert response.status_code == 200, response.text
        assert len(_all_entries(db)) == 1
        response = client.post('/api/providers/glm-key', json={
            'account': account, 'api_key': 'sk-lifecycle-B', 'site': 'cn'})
        assert response.status_code == 200, response.text
        assert _all_entries(db) == {}


def test_gateway_unbind_and_rebind_clear_old_cooldowns(env):
    db, _home = env
    provider = cp.upsert_custom_provider(
        db, 'Lifecycle', 'https://example.invalid/v1', 'fake-lifecycle-key',
        'openai', 'oracle_sg', ['step-5'], 'step-5')
    account = gb.bind_cli(db, dict(engine='pi', provider_id=provider['id'], name='Lifecycle'))
    _mark(db, 'pi', account)
    gb.unbind_cli(db, 'pi', account)
    assert _all_entries(db) == {}

    account = gb.bind_cli(db, dict(engine='pi', provider_id=provider['id'], name='Lifecycle'))
    _mark(db, 'pi', account)
    # 同凭据同步只更新模型，不误清真实 429；覆盖/更换 Key 后才清理。
    gb.sync_accounts(db, cp.get_custom_provider(db, provider['id']))
    assert len(_all_entries(db)) == 1
    providers = db.get_setting(cp.CUSTOM_PROVIDERS_KEY)
    next(row for row in providers if row['id'] == provider['id'])['api_key'] = 'fake-lifecycle-key-B'
    db.set_setting(cp.CUSTOM_PROVIDERS_KEY, providers)
    gb.sync_accounts(db, cp.get_custom_provider(db, provider['id']))
    assert _all_entries(db) == {}


def test_reconcile_does_not_clear_same_identity_without_baseline(env, monkeypatch):
    db, _home = env
    account = _add(db)
    monkeypatch.setattr(ea, 'account_identity', _identity_a)
    # 旧版本写入的冷却没有 identity_fp，首次核对只建立基线，不误清。
    _mark(db, 'claude', account)
    entry = next(iter(_all_entries(db).values()))
    entry.pop('identity_fp', None)
    db.set_setting(af.EXHAUSTED_SETTING_KEY, _all_entries(db))
    db.set_setting(af.IDENTITY_FP_SETTING_KEY, {})
    result = af.reconcile_account_cooldowns(db, active_only=True)
    assert result['cleared'] == 0
    assert result['baselines_updated'] == 1
    assert len(_all_entries(db)) == 1


def test_explicit_single_account_reconcile_baselines_without_any_cooldown(env, monkeypatch):
    db, _home = env
    account = _add(db)
    monkeypatch.setattr(ea, 'account_identity', _identity_a)
    assert _all_entries(db) == {}
    result = af.reconcile_account_cooldowns(db, engine='claude', account_id=account,
                                            active_only=False)
    assert result['cleared'] == 0
    assert result['baselines_updated'] == 1
    assert _all_entries(db) == {}
    baselines = db.get_setting(af.IDENTITY_FP_SETTING_KEY)
    assert af._baseline_get({af.IDENTITY_FP_SETTING_KEY: baselines}, 'claude', account) == (
        'account:' + 'a' * 64)
    # 全局轻量自愈不因零冷却账号扩大扫描范围。
    assert af.reconcile_account_cooldowns(db, active_only=True)['baselines_updated'] == 0
    # 基线建立后，同号刷新保留基线；真正换号并能清理随后产生的旧冷却。
    assert af.reconcile_account_cooldowns(db, engine='claude', account_id=account,
                                          active_only=False)['baselines_updated'] == 0
    _mark(db, 'claude', account)
    monkeypatch.setattr(ea, 'account_identity', _identity_b)
    changed = af.reconcile_account_cooldowns(db, engine='claude', account_id=account,
                                             active_only=False)
    assert changed['cleared'] == 1
    assert _all_entries(db) == {}


def test_engine_cooldown_policies_drive_buckets_and_safe_windows(env, monkeypatch):
    db, _home = env
    assert af.ENGINE_COOLDOWN_POLICIES['agy']['bucket_mode'] == 'model_group'
    assert af.ENGINE_COOLDOWN_POLICIES['claude']['bucket_mode'] == 'model_family'
    assert af.ENGINE_COOLDOWN_POLICIES['workbuddy']['bucket_mode'] == 'model'
    assert af.ENGINE_COOLDOWN_POLICIES['workbuddy']['account_wide_bucket'] == 'all'
    assert af.model_bucket('agy', 'gemini-4-neon') == 'gemini'
    assert af.model_bucket('claude', 'claude-opus-4-6') == 'opus'
    assert af.model_bucket('workbuddy', 'model-a') == 'model-a'

    base = time.time()
    monkeypatch.setitem(af.ENGINE_COOLDOWN_POLICIES, 'policy_test', {
        **af._DEFAULT_ENGINE_COOLDOWN_POLICY,
        'bucket_mode': 'model',
        'default_cooldown_seconds': 12.0,
        'default_rate_limit_cooldown_seconds': 7.0,
        'min_rate_limit_cooldown_seconds': 2.0,
        'max_rate_limit_cooldown_seconds': 9.0,
        'trust_upstream_reset': False,
    })
    rate = af.mark_account_rate_limited(
        db, 'policy_test', 'acct', 'model-a', reason='429 resets in 10m', now=base,
    )
    assert rate['bucket'] == 'model-a'
    assert rate['until'] == pytest.approx(base + 7.0)
    exhausted = af.mark_account_exhausted(
        db, 'policy_test', 'acct', 'model-a', reset_at=base + 100, now=base,
    )
    assert exhausted['until'] == pytest.approx(base + 12.0)


def test_record_cooldown_and_notify_persists_once_and_swallows_broadcast_errors(env, monkeypatch):
    db, _home = env
    monkeypatch.setattr(ea, 'account_identity', _identity_a)
    account = _add(db)
    original = af.mark_account_exhausted
    calls = []

    def counted(*args, **kwargs):
        calls.append((args, kwargs))
        return original(*args, **kwargs)

    monkeypatch.setattr(af, 'mark_account_exhausted', counted)
    events = []
    base = time.time()
    entry = af.record_cooldown_and_notify(
        db, 'claude', account, 'claude-sonnet-4-6', reason='429 Too Many Requests',
        kind='rate_limit', now=base, broadcaster=events.append,
    )
    assert len(calls) == 1
    assert entry['kind'] == 'rate_limit'
    assert af.get_account_cooldown(db, 'claude', account, 'claude-sonnet-4-6', now=base + 1)
    assert events == [{
        'type': 'usage_updated', 'engine': 'claude', 'account': account,
        'model': 'claude-sonnet-4-6', 'cooldowns_changed': True,
    }]

    def broken_broadcaster(_payload):
        raise RuntimeError('socket closed')

    # 广播异常不影响落库，也不会触发重复写入。
    af.record_cooldown_and_notify(
        db, 'claude', account, 'claude-sonnet-4-6', reason='429',
        kind='rate_limit', now=base + 1, broadcaster=broken_broadcaster,
    )
    assert len(calls) == 2
    assert len(_all_entries(db)) == 1

    # notify=False 时只落库，不派发事件。
    af.record_cooldown_and_notify(
        db, 'claude', account, 'claude-sonnet-4-6', reason='429',
        kind='rate_limit', now=base + 2, broadcaster=events.append, notify=False,
    )
    assert len(calls) == 3
    assert len(events) == 1
