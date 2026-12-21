"""账号动态模型拉取与每日首次使用自动同步单元测试。"""
from __future__ import annotations

import asyncio
from dataclasses import fields, is_dataclass
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient
import httpx
import pytest

from modules import account_model_sync as ams
from modules import custom_providers as cp
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture(autouse=True)
def _reset_sync_runtime(tmp_path, monkeypatch):
    ams.clear_runtime_state()
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'engine-accounts')
    yield
    ams.clear_runtime_state()


def _make_app(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'hub.db')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    broadcasts: list[dict] = []
    monkeypatch.setattr(runner, 'broadcast_global', lambda payload: broadcasts.append(dict(payload)))

    async def fake_engines(force=False):
        return [
            {
                'id': 'codex',
                'name': 'Codex',
                'binary': '/usr/local/bin/codex',
                'preset_models': [{'id': '', 'label': '默认'}],
                **gb.engine_status(db, 'codex'),
            },
            {
                'id': 'agy',
                'name': 'AGY',
                'binary': '/usr/local/bin/agy',
                'preset_models': [{'id': '', 'label': '默认'}],
                **gb.engine_status(db, 'agy'),
            },
            {
                'id': 'claude',
                'name': 'Claude',
                'binary': '/usr/local/bin/claude',
                'preset_models': [{'id': '', 'label': '默认'}],
                **gb.engine_status(db, 'claude'),
            },
        ]

    monkeypatch.setattr(runner, 'inspect_engines_status', fake_engines)
    app = build_api_app(db, router, runner)
    client = TestClient(
        app,
        client=('127.0.0.1', 50000),
        headers={'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'},
    )
    return db, router, runner, client, broadcasts


def test_today_shanghai_str_boundary(monkeypatch):
    monkeypatch.setattr(ams.config, 'get_timezone', lambda: ZoneInfo('Asia/Shanghai'))
    # 2026-12-19 15:59:59 UTC == 2026-12-19 23:59:59 UTC+8
    ts_before = datetime(2026, 12, 19, 15, 59, 59, tzinfo=timezone.utc).timestamp()
    # 2026-12-19 16:00:00 UTC == 2026-12-20 00:00:00 UTC+8
    ts_after = datetime(2026, 12, 19, 16, 0, 0, tzinfo=timezone.utc).timestamp()
    assert ams.today_shanghai_str(ts_before) == '2026-12-19'
    assert ams.today_shanghai_str(ts_after) == '2026-12-20'


def test_today_uses_configured_timezone(monkeypatch):
    monkeypatch.setattr(ams.config, 'get_timezone', lambda: ZoneInfo('America/New_York'))
    # 2026-12-20 04:59:59 UTC == 2026-12-19 23:59:59 EST
    ts_before = datetime(2026, 12, 20, 4, 59, 59, tzinfo=timezone.utc).timestamp()
    ts_after = datetime(2026, 12, 20, 5, 0, 0, tzinfo=timezone.utc).timestamp()
    assert ams.today_shanghai_str(ts_before) == '2026-12-19'
    assert ams.today_shanghai_str(ts_after) == '2026-12-20'


def test_today_timezone_fallback_for_legacy_config(monkeypatch):
    monkeypatch.delattr(ams.config, 'get_timezone')
    monkeypatch.setattr(ams.config, 'get_timezone_name', lambda: 'Invalid/Timezone')
    ts_before = datetime(2026, 12, 19, 15, 59, 59, tzinfo=timezone.utc).timestamp()
    ts_after = datetime(2026, 12, 19, 16, 0, 0, tzinfo=timezone.utc).timestamp()
    assert ams.today_shanghai_str(ts_before) == '2026-12-19'
    assert ams.today_shanghai_str(ts_after) == '2026-12-20'


def test_native_model_probe_spec_registry():
    expected = {'agy', 'codex', 'pi', 'droid', 'workbuddy', 'workbuddy_intl'}
    assert is_dataclass(ams.ModelProbeSpec)
    assert set(ams.NATIVE_MODEL_PROBE_SPECS) == expected
    assert ams.NATIVE_SYNC_ENGINES == frozenset(expected)
    field_names = {field.name for field in fields(ams.ModelProbeSpec)}
    assert {
        'command', 'timeout', 'parser', 'cache_key', 'stderr_policy',
        'auth_check', 'merge_strategy', 'probe_strategy',
    } <= field_names
    for engine, probe_spec in ams.NATIVE_MODEL_PROBE_SPECS.items():
        assert probe_spec.command
        assert probe_spec.timeout > 0
        assert probe_spec.cache_key == f'{engine}_last_discovered_models'
        assert probe_spec.cache_key_for('a' * 32) == f'{probe_spec.cache_key}:{"a" * 32}'
        assert callable(probe_spec.auth_check)
        assert probe_spec.stderr_policy in ('capture', 'merge')
        if probe_spec.probe_strategy == 'cli':
            assert callable(probe_spec.parser)
    assert ams.NATIVE_MODEL_PROBE_SPECS['droid'].legacy_cache_key == 'droid_last_discovered_models'


@pytest.mark.parametrize('engine', sorted(ams.NATIVE_MODEL_PROBE_SPECS))
def test_native_accounts_expose_boolean_model_sync_supported(tmp_path, monkeypatch, engine):
    db = HubDatabase(tmp_path / f'{engine}.db')
    fake_bin = tmp_path / engine
    fake_bin.write_text('#!/bin/sh\n')
    monkeypatch.setitem(ams.ENGINE_SPECS[engine], 'binary', str(fake_bin))
    state = ams.describe_account_model_sync(db, engine, 'default')
    assert state['supported'] is True
    assert state['mode'] == engine


@pytest.mark.parametrize(
    ('source', 'expected_mode'),
    [
        (None, 'custom_provider'),
        ('magpie', 'gateway_sync'),
        ('sub2api', 'gateway_sync'),
        ('local_gateway', 'gateway_sync'),
    ],
)
def test_channel_bound_accounts_expose_boolean_model_sync_supported(tmp_path, source, expected_mode):
    db = HubDatabase(tmp_path / 'hub.db')
    provider = cp.upsert_custom_provider(
        db=db,
        name='测试渠道',
        base_url='https://api.example.com/v1',
        api_key='sk-supported-test',
        protocol='openai',
        models=['model-one'],
        default_model='model-one',
        source=source,
    )
    account_id = gb.bind_cli(
        db,
        {'provider_id': provider['id'], 'engine': 'codex', 'name': '渠道号', 'model': 'model-one'},
    )
    state = ams.describe_account_model_sync(db, 'codex', account_id)
    assert state['supported'] is True
    assert state['mode'] == expected_mode


def test_official_bound_account_exposes_boolean_model_sync_supported(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    db.set_setting(
        cp.OFFICIAL_SETTING,
        {'api_key': 'sk-official-supported', 'models': ['gpt-5.1'], 'default_model': 'gpt-5.1', 'updated_at': 1.0},
    )
    account_id = gb.bind_cli(
        db,
        {'provider_id': cp.OFFICIAL_ID, 'engine': 'codex', 'name': '官方号', 'model': 'gpt-5.1'},
    )
    state = ams.describe_account_model_sync(db, 'codex', account_id)
    assert state['supported'] is True
    assert state['mode'] == 'openai_official'


def test_custom_provider_daily_first_use_dedup_next_day_and_manual(tmp_path, monkeypatch):
    db, router, runner, _client, broadcasts = _make_app(tmp_path, monkeypatch)
    saved = cp.upsert_custom_provider(
        db=db,
        name='测试渠道',
        base_url='https://api.example.com/v1',
        api_key='sk-test-sync-key',
        protocol='openai-responses',
        default_exit='oracle_sg',
        models=['gpt-5.1'],
        default_model='gpt-5.1',
    )
    acct_id = gb.bind_cli(
        db,
        {'provider_id': saved['id'], 'engine': 'codex', 'name': '渠道号', 'model': 'gpt-5.1', 'activate': True},
    )

    remote_calls: list[int] = []
    remote_models = ['gpt-5.1', 'gpt-5.2']

    async def fake_fetch_with_meta(*, base_url, api_key, exit_router, exit_id):
        remote_calls.append(1)
        return list(remote_models), {}

    async def fake_close_pools():
        return None

    monkeypatch.setattr(cp, 'fetch_remote_models_with_meta', fake_fetch_with_meta)
    monkeypatch.setattr(cp, 'check_gateway_destination', lambda *a, **kw: None)
    monkeypatch.setattr(ams, 'close_cli_pools', fake_close_pools)

    # 1. 当天第 1 次使用触发同步：拉到新模型 gpt-5.2 并广播
    day1 = '2026-12-19'
    monkeypatch.setattr(ams, 'today_shanghai_str', lambda now=None: day1)

    async def run_daily():
        task = ams.maybe_schedule_daily_model_sync(db, runner, router, 'codex', acct_id)
        assert task is not None
        return await task

    res1 = asyncio.run(run_daily())
    assert res1['ok'] is True
    assert res1['skipped'] is False
    assert res1['added_models'] == ['gpt-5.2']
    assert len(remote_calls) == 1
    assert cp.get_custom_provider(db, saved['id'])['models'] == ['gpt-5.1', 'gpt-5.2']
    assert any(ev.get('type') == 'engine_models_updated' and ev.get('added_count') == 1 for ev in broadcasts)

    # 2. 当天第 2 次使用直接跳过，不重复打上游
    async def run_second_same_day():
        return ams.maybe_schedule_daily_model_sync(db, runner, router, 'codex', acct_id)

    assert asyncio.run(run_second_same_day()) is None
    assert len(remote_calls) == 1

    # 3. 手动强刷忽略当日标记，立刻拉取最新模型
    remote_models.append('gpt-5.3')
    res_manual = asyncio.run(
        ams.sync_account_models(db, runner, router, 'codex', acct_id, force=True, trigger='manual')
    )
    assert res_manual['ok'] is True
    assert res_manual['added_models'] == ['gpt-5.3']
    assert len(remote_calls) == 2

    # 4. 跨到东八区次日，首次使用再次自动拉取
    monkeypatch.setattr(ams, 'today_shanghai_str', lambda now=None: '2026-12-20')
    remote_models.append('gpt-5.4')
    res_day2 = asyncio.run(run_daily())
    assert res_day2['ok'] is True
    assert res_day2['added_models'] == ['gpt-5.4']
    assert len(remote_calls) == 3

    # 5. 关闭开关后不再自动拉取
    db.set_setting('ui_prefs', {'auto_refresh_models_daily': False})
    monkeypatch.setattr(ams, 'today_shanghai_str', lambda now=None: '2026-12-21')
    assert asyncio.run(run_second_same_day()) is None
    assert len(remote_calls) == 3


def test_failure_backoff_and_manual_bypass(tmp_path, monkeypatch):
    db, router, runner, _client, _broadcasts = _make_app(tmp_path, monkeypatch)
    saved = cp.upsert_custom_provider(
        db=db,
        name='不稳定渠道',
        base_url='https://api.example.com/v1',
        api_key='sk-test-backoff',
        protocol='openai-responses',
        default_exit='oracle_sg',
        models=['m1'],
        default_model='m1',
    )
    acct_id = gb.bind_cli(
        db,
        {'provider_id': saved['id'], 'engine': 'codex', 'name': '测试号', 'model': 'm1', 'activate': True},
    )
    monkeypatch.setattr(cp, 'check_gateway_destination', lambda *a, **kw: None)
    monkeypatch.setattr(ams, 'close_cli_pools', lambda: asyncio.sleep(0))

    should_fail = {'flag': True}

    async def flaky_fetch(*, base_url, api_key, exit_router, exit_id):
        if should_fail['flag']:
            raise RuntimeError('upstream timeout')
        return ['m1', 'm2'], {}

    monkeypatch.setattr(cp, 'fetch_remote_models_with_meta', flaky_fetch)
    monkeypatch.setattr(cp, 'fetch_remote_models', flaky_fetch)

    # 每日首用失败：不写入今日成功标记，并进入退避期
    async def run_once():
        task = ams.maybe_schedule_daily_model_sync(db, runner, router, 'codex', acct_id)
        assert task is not None
        return await task

    fail_res = asyncio.run(run_once())
    assert fail_res['ok'] is False
    assert ams.get_account_sync_record(db, 'codex', acct_id) is None

    # 退避期内再次自动触发会跳过
    async def check_backoff():
        return ams.maybe_schedule_daily_model_sync(db, runner, router, 'codex', acct_id)

    assert asyncio.run(check_backoff()) is None

    # 上游恢复后手动强刷可穿透退避并成功落盘
    should_fail['flag'] = False
    ok_res = asyncio.run(
        ams.sync_account_models(db, runner, router, 'codex', acct_id, force=True, trigger='manual')
    )
    assert ok_res['ok'] is True
    assert ok_res['added_models'] == ['m2']
    rec = ams.get_account_sync_record(db, 'codex', acct_id)
    assert rec is not None and rec['count'] == 2


def test_native_agy_and_static_claude_sync(tmp_path, monkeypatch):
    db, router, runner, _client, _broadcasts = _make_app(tmp_path, monkeypatch)
    fake_bin = tmp_path / 'agy'
    fake_bin.write_text('#!/bin/sh\n')
    monkeypatch.setitem(ams.ENGINE_SPECS['agy'], 'binary', str(fake_bin))

    async def fake_probe(db_, exit_router_, engine_, account_id_, cmd_, *, timeout=12.0):
        assert engine_ == 'agy'
        assert cmd_[1:] == ['models']
        return 0, 'gemini-neon-high\tGemini Neon (High)\ngemini-carbon-high\tGemini Carbon (High)'

    monkeypatch.setattr(ams, '_run_cli_probe', fake_probe)
    res = asyncio.run(
        ams.sync_account_models(db, runner, router, 'agy', 'default', force=True, trigger='manual')
    )
    assert res['ok'] is True
    assert res['models'] == ['gemini-neon-high', 'gemini-carbon-high']
    assert res['model_sync']['supported'] is True
    cached = db.get_setting(ea.scoped('agy_last_discovered_models', 'default'))
    assert [m['id'] for m in cached] == ['gemini-neon-high', 'gemini-carbon-high']

    # 原生静态引擎 claude（未绑定网关）不支持手动远程拉取，每日首用静默跳过
    with pytest.raises(ValueError, match='内置静态模型列表'):
        asyncio.run(ams.sync_account_models(db, runner, router, 'claude', 'default', force=True, trigger='manual'))
    skipped = asyncio.run(
        ams.sync_account_models(db, runner, router, 'claude', 'default', force=False, trigger='daily_first_use')
    )
    assert skipped['ok'] is True and skipped['skipped'] is True


def test_droid_probe_cache_is_account_scoped_with_legacy_fallback(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'hub.db')

    # 缺失哨兵需在 deepcopy 后保持单例身份，避免 get_setting 默认值拷贝影响兼容回退判断。
    class _MissingSentinel:
        def __deepcopy__(self, memo):
            return self

    monkeypatch.setattr(ams, '_MISSING_MODEL_CACHE', _MissingSentinel())
    fake_bin = tmp_path / 'droid'
    fake_bin.write_text('#!/bin/sh\n')
    monkeypatch.setitem(ams.ENGINE_SPECS['droid'], 'binary', str(fake_bin))
    legacy = [{'id': 'legacy-model', 'label': 'Legacy'}]
    db.set_setting('droid_last_discovered_models', legacy)
    account_a = 'a' * 32
    account_b = 'b' * 32
    output_by_account = {
        account_a: 'model-a',
        account_b: 'model-b',
    }

    async def fake_probe(_db, _router, engine, account_id, cmd, *, timeout=12.0):
        assert engine == 'droid'
        assert cmd == [str(fake_bin), 'exec', '--help']
        assert timeout == 10.0
        model_id = output_by_account[account_id]
        return 0, f'Available Models:\n  {model_id}  {model_id} label\n'

    monkeypatch.setattr(ams, '_run_cli_probe', fake_probe)

    # 首个账号迁移：隔离键缺失时读取旧全局目录作为比较基线。
    prev, discovered, merged = asyncio.run(
        ams._sync_native_engine_account(db, None, 'droid', account_a)
    )
    assert prev == ['legacy-model']
    assert discovered == ['model-a']
    assert merged == [{'id': 'model-a', 'label': 'model-a label'}]
    key_a = ea.scoped('droid_last_discovered_models', account_a)
    assert db.get_setting(key_a) == merged
    assert db.get_setting('droid_last_discovered_models') == legacy

    # 第二个账号仍回退旧全局键，且不会读到第一个账号的新缓存。
    prev_b, discovered_b, merged_b = asyncio.run(
        ams._sync_native_engine_account(db, None, 'droid', account_b)
    )
    assert prev_b == ['legacy-model']
    assert discovered_b == ['model-b']
    key_b = ea.scoped('droid_last_discovered_models', account_b)
    assert db.get_setting(key_b) == merged_b
    assert db.get_setting(key_a) == merged

    # 已有隔离键时优先使用它；显式空列表也不得回退旧全局目录。
    db.set_setting(key_a, [])
    prev_a, _, _ = asyncio.run(ams._sync_native_engine_account(db, None, 'droid', account_a))
    assert prev_a == []
    assert db.get_setting(key_b) == merged_b
    assert db.get_setting('droid_last_discovered_models') == legacy


def test_http_routes_refresh_models_switch_and_official(tmp_path, monkeypatch):
    db, router, runner, client, broadcasts = _make_app(tmp_path, monkeypatch)
    saved = cp.upsert_custom_provider(
        db=db,
        name='主中转',
        base_url='https://api.example.com/v1',
        api_key='sk-http-test',
        protocol='openai-responses',
        default_exit='oracle_sg',
        models=['gpt-5.1'],
        default_model='gpt-5.1',
    )
    acct_id = gb.bind_cli(
        db,
        {'provider_id': saved['id'], 'engine': 'codex', 'name': '主中转号', 'model': 'gpt-5.1', 'activate': True},
    )
    monkeypatch.setattr(cp, 'check_gateway_destination', lambda *a, **kw: None)
    monkeypatch.setattr(ams, 'close_cli_pools', lambda: asyncio.sleep(0))

    async def fake_fetch(*, base_url, api_key, exit_router, exit_id):
        return ['gpt-5.1', 'gpt-6.2-astra'], {}

    monkeypatch.setattr(cp, 'fetch_remote_models_with_meta', fake_fetch)

    # 1. GET /api/engine-accounts/codex 带 model_sync 元数据
    listed = client.get('/api/engine-accounts/codex')
    assert listed.status_code == 200
    row = next(item for item in listed.json()['items'] if item['id'] == acct_id)
    assert row['model_sync']['supported'] is True
    assert row['model_sync']['synced_today'] is False

    # 2. POST /api/engine-accounts/codex/refresh-models 拉取并更新 synced_today
    refreshed = client.post('/api/engine-accounts/codex/refresh-models', json={'account': acct_id})
    assert refreshed.status_code == 200
    body = refreshed.json()
    assert body['ok'] is True
    assert body['added_models'] == ['gpt-6.2-astra']
    assert body['model_sync']['supported'] is True
    assert body['model_sync']['synced_today'] is True
    row_after = next(item for item in body['group']['items'] if item['id'] == acct_id)
    assert row_after['model_sync']['synced_today'] is True

    # 3. POST /api/ui-prefs 支持持久化 auto_refresh_models_daily
    pref_res = client.post('/api/ui-prefs', json={'auto_refresh_models_daily': False})
    assert pref_res.status_code == 200
    assert pref_res.json()['ui_prefs']['auto_refresh_models_daily'] is False
    assert ams.is_daily_auto_sync_enabled(db) is False
    client.post('/api/ui-prefs', json={'auto_refresh_models_daily': True})
    assert ams.is_daily_auto_sync_enabled(db) is True

    # 4. POST /api/engine-accounts/codex/switch 触发每日首次同步调度
    scheduled: list[tuple[str, str]] = []
    monkeypatch.setattr(
        ams,
        'maybe_schedule_daily_model_sync',
        lambda _db, _runner, _router, eng, acct, **kw: scheduled.append((eng, acct)),
    )
    sw = client.post('/api/engine-accounts/codex/switch', json={'account': acct_id})
    assert sw.status_code == 200
    assert ('codex', acct_id) in scheduled

    # 5. POST /api/providers/openai-official/refresh-models 刷新官方模型列表
    secret = 'sk-REDACTED'
    db.set_setting(
        cp.OFFICIAL_SETTING,
        {'api_key': secret, 'default_exit': 'vmrack_us', 'models': ['gpt-4.1-mini'], 'default_model': 'gpt-4.1-mini', 'updated_at': 1.0},
    )
    transport = httpx.MockTransport(
        lambda req: httpx.Response(200, json={'data': [{'id': 'gpt-4.1-mini'}, {'id': 'gpt-6.2-sol'}]})
    )
    http_client = httpx.AsyncClient
    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **kwargs: http_client(transport=transport))
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *args, **kwargs: [])
    off_res = client.post('/api/providers/openai-official/refresh-models')
    assert off_res.status_code == 200, off_res.text
    off_data = off_res.json()
    assert off_data['ok'] is True
    assert off_data['added_count'] == 1
    assert 'gpt-6.2-sol' in off_data['models']
