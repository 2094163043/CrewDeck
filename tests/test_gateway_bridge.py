"""用模拟面板、临时数据库和独立 HOME 验证网关的公开契约。"""
import asyncio
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import time
import tomllib
from types import SimpleNamespace
from unittest.mock import AsyncMock
import uuid

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli, custom_providers as cp, embedded_engines, engine_accounts as ea
from modules import gateway_bridge as gb, pi_model_catalog as pmc, subagent_harness as harness, usage_core
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture
def hub(tmp_path, monkeypatch):
    home = tmp_path / 'default'
    home.mkdir()
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'DATA_DIR', tmp_path)
    monkeypatch.setattr(cli, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.delenv('TAILAI_ENGINE_ACCOUNTS', raising=False)
    for key in ('HUB_PANEL_URL', 'HUB_PANEL_HOST', 'HUB_MAGPIE_URL', 'HUB_SUB2API_LOCAL_URL',
                'HUB_SUB2API_PUBLIC_URL', 'HUB_SUB2API_ADMIN_USER', 'HUB_LOCAL_GATEWAYS'):
        monkeypatch.delenv(key, raising=False)
    # 隔离 custom_providers 的进程级受信任本机网关登记，避免测试间互相污染。
    monkeypatch.setattr(cp, '_trusted_local_gateway_netlocs', (), raising=False)
    db = HubDatabase(tmp_path / 'hub.db')
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    try:
        yield SimpleNamespace(db=db, router=router, runner=runner, home=home, root=tmp_path)
    finally:
        db.close()


def test_move_account_dir_to_trash_preserves_contents(hub):
    """账号目录回收到回收站并保留内容，默认账号目录始终禁止回收。"""
    account = ea.change(hub.db, 'codex', name='回收测试')['items'][-1]['id']
    home = ea.home('codex', account, hub.root)
    (home / '保留标记').write_text('需要归档', encoding='utf-8')

    destination = ea.move_account_dir_to_trash('codex', account)

    assert destination is not None and destination.parent == ea._trash_root()
    assert not home.exists()
    assert (destination / '保留标记').read_text(encoding='utf-8') == '需要归档'
    with pytest.raises(ValueError):
        ea.move_account_dir_to_trash('codex', ea.DEFAULT)


def test_rebind_cli_same_engine_updates_in_place_and_activates(hub):
    """同引擎换绑原地更新配置，默认重新激活且不删除重建账号目录。"""
    provider = cp.upsert_custom_provider(
        hub.db, 'STEP', 'https://example.test/v1', 'test-only-gateway-secret', 'openai',
        'direct', ['step-4', 'step-5'], 'step-4', provider_id='rebind_gateway',
    )
    account = gb.bind_cli(
        hub.db, dict(engine='pi', provider_id=provider['id'], name='STEP', model='step-4', activate=True),
    )
    gb.bind_cli(
        hub.db, dict(engine='pi', provider_id=provider['id'], name='备用', model='step-4', activate=True),
    )
    home = ea.home('pi', account, hub.root)
    (home / '保留标记').write_text('原地更新', encoding='utf-8')

    rebound, prefs = gb.rebind_cli(hub.db, {
        'from_engine': 'pi', 'from_account': account, 'to_engine': 'pi', 'model': 'step-5',
    }, with_prefs=True)

    assert rebound == account and prefs is None
    assert home.is_dir() and (home / '保留标记').read_text(encoding='utf-8') == '原地更新'
    assert ea.accounts(hub.db, 'pi')['active'] == account
    assert gb.binding(hub.db, 'pi')['model'] == 'step-5'
    assert not list(ea._trash_root().glob(f'pi-{account}-*'))


@pytest.fixture
def upstream(hub, monkeypatch):
    # 使用合成公网域名与面板 Host，避免依赖任何私有部署配置。
    monkeypatch.setattr(gb, 'PANEL_HOST', 'panel.example.com')
    monkeypatch.setattr(gb, 'SUB_PUBLIC', 'https://gateway.example.com/v1')
    monkeypatch.setattr(gb, 'SUB2API_ADMIN_USER', 'htw')
    state = SimpleNamespace(key=uuid.uuid4().hex, cookie=uuid.uuid4().hex, calls=[], clients=[],
                            magpie_down=False, sub_down=False, denied=False, models=['model-one'],
                            local_ports=set(), local_models=['local-model'], local_status=0)
    session = hub.root / 'gateway-panel-session'
    session.write_text('session=' + state.cookie)
    session.chmod(0o600)

    def serve(req):
        path = req.url.path
        state.calls.append((req.method, str(req.url)))
        if req.url.port == 18788:
            assert req.url.host == '127.0.0.1' and req.headers['host'] == 'panel.example.com'
            assert req.headers['x-sub-panel-admin-node'] == '1'
            assert req.headers['cookie'] == 'session=' + state.cookie
            assert 'authorization' not in req.headers
            if req.method == 'POST':
                assert req.headers['origin'] == 'https://panel.example.com'
                assert path.endswith('/caller-keys/copy-key') and json.loads(req.content) == {'key': 'kid'}
                data = {'key': state.key}
            elif path.startswith('/magpie-panel/api/'):
                assert 'origin' not in req.headers
                if state.magpie_down:
                    raise httpx.ReadTimeout('模拟上游故障')
                data = {
                    'caller-keys': {'keys': [dict(id='kid', name='测试调用方', masked='sk-magpie-key-…5c3c1b',
                                                   off=state.denied, lan=True, quotas=True, secret=state.key)]},
                    'caller-keys/models': {'models': ['model-one']}, 'groups': {'groups': []},
                    'usage': dict(calls=9, errors=1, input=11, output=5, cache_read=2, cache_write=3,
                                  reasoning=4, cost=.25),
                }[path.removeprefix('/magpie-panel/api/')]
            else:
                if state.sub_down:
                    return httpx.Response(503, text=state.key)
                data = {
                    'groups': {'items': [dict(id=7, name='订阅', platform='anthropic', status='active',
                                              rate_multiplier=1.5, subscription_type='subscription'),
                                         dict(id=8, name='备用组', platform='openai')]},
                    'dashboard/stats': {'today_requests': 3, 'normal_accounts': 2},
                    'users': {'items': [dict(id=1, username='htw', balance=2),
                                        dict(id=2, username='thirteenthhelen', balance=5),
                                        dict(id=3, username='55ss', balance=8)]},
                    'users/1/api-keys': [{'api_key': state.key, 'token': state.cookie}],
                    'users/1/subscriptions': [dict(group={'name': '订阅', 'daily_limit_usd': 5}, daily_usage_usd=1)],
                }[path.removeprefix('/internal/sub2api/admin/')]
            return httpx.Response(200, json={'ok': True, 'data': data})
        if req.url.port in state.local_ports:
            assert req.url.host == '127.0.0.1'
            assert 'cookie' not in req.headers and 'x-sub-panel-admin-node' not in req.headers
            if state.local_status:
                return httpx.Response(state.local_status, text=state.key)
            if path == '/v1/models':
                return httpx.Response(200, json={'data': [{'id': m} for m in state.local_models]})
            return httpx.Response(404)
        assert 'cookie' not in req.headers and 'x-sub-panel-admin-node' not in req.headers
        assert req.headers['authorization'] == 'Bearer ' + state.key
        assert str(req.url).startswith((gb.MAGPIE + '/', gb.SUB_LOCAL + '/', gb.SUB_PUBLIC + '/'))
        if path == '/v1/models':
            if state.denied:
                return httpx.Response(403, text=state.key)
            return httpx.Response(200, json={'data': [{'id': m} for m in [*state.models, state.key]]})
        if path == '/v1/chat/completions':
            return httpx.Response(200, json={'choices': [{'message': {'content': '完成'}}]})
        assert path == '/v1/responses'
        return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                              text='data: {"type":"response.output_text.delta","delta":"完成"}\n\n'
                                   'data: {"type":"response.completed","response":{"output":[]}}\n\n')

    client = httpx.AsyncClient

    def mock_client(**kwargs):
        state.clients.append(kwargs.copy())
        kwargs.pop('proxy', None)
        return client(transport=httpx.MockTransport(serve), **kwargs)

    monkeypatch.setattr(httpx, 'AsyncClient', mock_client)
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *a, **kw: [])
    return state


def public(result, upstream):
    text = json.dumps(result, ensure_ascii=False)
    assert upstream.key not in text and upstream.cookie not in text
    return result


@pytest.mark.parametrize('base', [gb.MAGPIE, gb.SUB_LOCAL, 'http://127.0.0.1:3430'])
def test_trusted_local(base):
    assert cp.is_trusted_local_gateway_url(base)
    assert cp.validate_public_base_url(base) == base


@pytest.mark.parametrize('authority', ['localhost:3430', '[::1]:8080', '127.0.0.1:18788', '127.0.0.1:18880',
                                       '127.0.0.1:22', '10.0.0.1:3430', '100.' + '64.0.1:8080', '127.0.0.1:3430/admin',  # privacy-audit: ignore
                                       'ignored@127.0.0.1:3430', '127.0.0.1:3430?redirect=1'])
def test_reject_other_targets(authority):
    url = 'http://' + authority
    assert not cp.is_trusted_local_gateway_url(url)
    with pytest.raises(ValueError):
        cp.validate_public_base_url(url)


def test_discovery_and_cache(hub, upstream, caplog):
    data = public(asyncio.run(gb.discover_gateways(hub.db)), upstream)
    mag, sub = data['magpie'], data['sub2api']
    assert mag['ok'] and sub['ok'] and data['imported'] == [] and data['gateway_bindings'] == {}
    assert mag['caller_keys'][0] == dict(id='kid', name='测试调用方', off=False, lan=True, quotas=True,
                                         masked='sk-magpie-key-…5c3c1b', prefix='sk-magpie-key-…5c3c1b')
    assert mag['today'] == dict(requests=9, errors=1, input_tokens=11, output_tokens=5, cache_read=2,
                                cache_write=3, cache_tokens=5, reasoning_tokens=4, cost=.25)
    assert [u['name'] for u in sub['users']] == ['htw']
    assert not any(name in str(data) for name in ('thirteenthhelen', '55ss'))
    user_paths = [url.split('/admin/')[1] for _, url in upstream.calls if '/admin/users' in url]
    assert sorted(user_paths) == sorted(['users?page=1&page_size=50&search=htw',
                                         'users/1/api-keys', 'users/1/subscriptions'])
    assert mag['model_count'] == 1 and sub['users'][0]['key_count'] == 1
    assert sub['groups'][0] == dict(id='7', name='订阅', platform='anthropic', status='active',
                                    rate_multiplier=1.5, subscription_type='subscription')
    assert sub['users'][0]['subscriptions'][0]['windows'] == [dict(period='daily', used=1, limit=5)]
    count = len(upstream.calls)
    upstream.magpie_down = True
    cards = public(asyncio.run(gb.usage_gateways_snapshot(hub.db)), upstream)
    assert cards['magpie']['ok'] and len(upstream.calls) == count
    assert cards['magpie']['caller_keys'] == [{k: v for k, v in mag['caller_keys'][0].items() if k != 'prefix'}]
    assert cards['sub2api']['groups'] == sub['groups']
    stamp, *rows = hub.db._gateway_discovery
    hub.db._gateway_discovery = (stamp - 21, *rows)
    cards = public(asyncio.run(gb.usage_gateways_snapshot(hub.db)), upstream)
    assert not cards['magpie']['ok'] and cards['magpie']['error'] and cards['sub2api']['ok']
    assert 'caller_keys' not in cards['magpie'] and cards['sub2api']['groups'] == sub['groups']
    upstream.magpie_down, upstream.sub_down = False, True
    cards = public(asyncio.run(gb.usage_gateways_snapshot(hub.db, force=True)), upstream)
    assert cards['magpie']['ok'] and not cards['sub2api']['ok'] and cards['sub2api']['error']
    assert all(kw['timeout'] <= 4 and not kw['trust_env'] for kw in upstream.clients)
    public(caplog.text, upstream)


def test_import_reuse_sync_and_offline_key(hub, upstream):
    db, router = hub.db, hub.router
    upstream.denied = True
    body = dict(source='magpie', key_id='kid', protocol='openai-responses')
    result = public(asyncio.run(gb.import_gateway_provider(db, router, body)), upstream)
    old = result['provider']
    assert old['gateway_meta'] == dict(key_id='kid', key_name='测试调用方', off=True)
    assert old['base_url'] == gb.MAGPIE and old['models'] == [] and '停用' in result['warning'] and '403' in result['warning']
    upstream.denied = False
    synced = public(asyncio.run(gb.sync_gateway_provider(db, router, old['id'])), upstream)['provider']
    assert synced['models'] == upstream.models and synced['protocol'] == 'openai-responses'
    for mode, platform, group, base in [('local', 'anthropic', 7, gb.SUB_LOCAL), ('public', 'openai', 8, gb.SUB_PUBLIC)]:
        args = dict(source='sub2api', endpoint_mode=mode, group_id=group)
        args.update(dict(api_key=upstream.key) if mode == 'local' else dict(reuse_provider_id=old['id']))
        new = public(asyncio.run(gb.import_gateway_provider(db, router, args)), upstream)['provider']
        assert new['protocol'] == platform and new['base_url'] == base and new['models'] == upstream.models
        assert new['gateway_meta'] == dict(group_id=str(group), group_name=new['name'], platform=platform, endpoint_mode=mode)
        assert new['id'] == asyncio.run(gb.import_gateway_provider(db, router, args))['provider']['id']
    cards = public(asyncio.run(gb.usage_gateways_snapshot(db)), upstream)
    assert (cards['magpie']['imported_count'], cards['sub2api']['imported_count']) == (1, 2)


@pytest.mark.parametrize('protocol', ['openai', 'openai-responses'])
def test_model_turn_local_proxy(hub, upstream, protocol):
    p = dict(api_key=upstream.key, base_url=gb.MAGPIE, protocol=protocol, default_model='model-one')
    acc = cli.StreamTurnAccumulator('custom_test')
    rc, error = asyncio.run(cp.run_openai_chat_agent_turn(p, '', '', '测试', str(hub.root), 'plan',
                            'http://external.invalid:80', acc, lambda: None, lambda: False))
    assert (rc, error, acc.content) == (0, '', '完成')
    assert upstream.clients[-1]['proxy'] is None and not upstream.clients[-1]['trust_env']


def test_cli_accounts_sync_and_quota(hub, upstream, monkeypatch):
    db = hub.db
    provider = asyncio.run(gb.import_gateway_provider(db, hub.router, dict(source='magpie', key_id='kid')))['provider']
    anthropic = asyncio.run(gb.import_gateway_provider(db, hub.router,
                            dict(source='magpie', key_id='kid', protocol='anthropic')))['provider']
    with pytest.raises(ValueError, match='Codex.*OpenAI'):
        gb.bind_cli(db, dict(engine='codex', provider_id=anthropic['id']))
    with pytest.raises(ValueError, match='Claude.*Anthropic'):
        gb.bind_cli(db, dict(engine='claude', provider_id=provider['id']))
    rule = hub.home / '.agents/AGENTS.md'
    rule.parent.mkdir()
    rule.write_text('共享规则')
    quota = usage_core.QuotaInspector(hub.router, db)
    ids = {}
    for engine, rel in gb.CONFIG.items():
        channel = anthropic if engine == 'claude' else provider
        default = hub.home / rel
        default.parent.mkdir(parents=True)
        default.write_text('默认账号原文')
        args = dict(engine=engine, provider_id=channel['id'], activate=True, name='专用账号')
        with pytest.raises(ValueError):
            gb.bind_cli(db, dict(args, account_id='default'))
        account = ids[engine] = gb.bind_cli(db, args)
        assert ea.active(db, engine) == account
        row = gb.binding(db, engine)
        home = ea.home(engine, account, hub.home)
        target = home / rel
        assert all(stat.S_IMODE(p.stat().st_mode) == 0o700 for p in (home, target.parent, home / rel.split('/')[0]))
        assert stat.S_IMODE(target.stat().st_mode) == 0o600
        env = ea.environment({'HOME': str(hub.home), 'http_proxy': '旧出口', 'HTTPS_PROXY': '旧出口'}, engine, account)
        model = gb.configure_env(db, engine, env, '')
        assert gb.local_gateway(db, engine) and env['HOME'] == str(home)
        assert gb.direct_env(env) is env and 'http_proxy' not in env and 'HTTPS_PROXY' not in env
        assert env.get(gb.KEY_ENV) == upstream.key or env.get('ANTHROPIC_AUTH_TOKEN') == upstream.key
        if engine in ('codex', 'claude'):
            assert (target.parent / ('AGENTS.md' if engine == 'codex' else 'CLAUDE.md')).readlink() == rule
        if engine == 'codex':
            cfg = tomllib.loads(target.read_text())
            spec = cfg['model_providers'][cfg['model_provider']]
            assert cfg['model'] == model and spec['wire_api'] == 'responses' and env[spec['env_key']] == upstream.key
        elif engine == 'claude':
            assert env['ANTHROPIC_BASE_URL'] + '/v1/messages' == gb.MAGPIE + '/messages'
            assert env['CLAUDE_CONFIG_DIR'] == str(target.parent) and model == row['model']
        elif engine == 'droid':
            cfg = json.loads(target.read_text())['customModels'][0]
            assert cfg['apiKeyHelper'].endswith(gb.KEY_ENV) and upstream.key not in target.read_text()
            assert model.startswith('custom:')
        else:
            config = json.loads(target.read_text())['providers']['tailai_gateway']
            assert config['apiKey'] == '$' + gb.KEY_ENV and env[gb.KEY_ENV] == upstream.key
            assert upstream.key not in target.read_text() and embedded_engines.has_local_auth(engine, home)
            assert model == 'tailai_gateway/model-one'
        if engine != 'pi':
            card = public(asyncio.run(getattr(quota, '_inspect_' + engine + '_quota')(home)), upstream)
            assert card['logged_in'] and card['source'] == '网关通道'
            assert (card['plan'], card['account']) == (channel['name'], row['name'])
            # 渠道名与账号备注不同时必须保留三段，同名去重由下方独立用例覆盖。
            assert card['note'] == gb.account_note(row)
            assert card['note'].split(' · ') == [row['source'], channel['name'], row['name']]
    upstream.models = ['model-two']
    public(asyncio.run(gb.sync_gateway_provider(db, hub.router, provider['id'])), upstream)
    public(asyncio.run(gb.sync_gateway_provider(db, hub.router, anthropic['id'])), upstream)
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(hub.home)}, None))
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=OSError('模拟无客户端')))
    expected_native = {engine: cli.ENGINE_SPECS[engine]['preset_models'] for engine in ids}
    assert gb.engine_status(db, 'droid')['native_preset_models'] == expected_native['droid']
    expected_native['droid'] = [dict(id='factory-new', label='探测到的模型')]
    db.set_setting('droid_last_discovered_models', expected_native['droid'])
    pi_default = expected_native['pi'][0]
    pi_cached = [dict(id='pi/new'), dict(id='pi/static', label='探测名称')]
    monkeypatch.setitem(cli.ENGINE_SPECS['pi'], 'preset_models',
                        [pi_default, dict(id='pi/static'), dict(id='pi/extra')])
    db.set_setting(ea.scoped('pi_last_discovered_models', ea.DEFAULT),
                   [dict(id=''), *pi_cached, dict(id='pi/new')])
    db.set_setting(ea.scoped('pi_last_discovered_models', ids['pi']), [dict(id='wrong-account')])
    expected_native['pi'] = [pi_default, *pi_cached, dict(id='pi/extra')]
    status = {s['id']: s for s in asyncio.run(hub.runner.inspect_engines_status(force=True))}
    # 新进程首读旧版账号快照时，直接补齐目录，无需等待探测或清库。
    old_rows = [{k: v for k, v in spec.items() if k != 'native_preset_models'} for spec in status.values()]
    db.set_setting(hub.runner.snapshot.key, dict(ts=time.time(), value=old_rows))
    restarted = cli.ThreadRunManager(db, hub.router)
    monkeypatch.setattr(restarted, '_refresh_engines', AsyncMock(side_effect=AssertionError('应命中旧缓存')))
    cached = {s['id']: s for s in asyncio.run(restarted.inspect_engines_status())}
    restarted._refresh_engines.assert_not_called()
    for engine, account in ids.items():
        row = gb.binding(db, engine)
        assert row['model'] == 'model-two'
        for spec in (status[engine], cached[engine]):
            assert spec['logged_in'] and spec['gateway_binding']['account_id'] == account
            assert spec['default_model'] == (row['model'] if engine == 'droid' else gb.cli_model(engine, row))
            assert spec['preset_models'] == [dict(
                id=spec['default_model'],
                label='model-two',
                efforts=gb.gateway_model_efforts(engine, 'model-two', row['protocol']),
            )]
            assert spec['native_preset_models'] == expected_native[engine]
        target = ea.home(engine, account, hub.home) / gb.CONFIG[engine]
        if engine != 'claude':
            assert 'model-two' in target.read_text() and 'model-one' not in target.read_text()
        gb.unbind_cli(db, engine, account)
        assert ea.active(db, engine) == ea.DEFAULT and gb.binding(db, engine) is None
        assert not target.exists() and (hub.home / gb.CONFIG[engine]).read_text() == '默认账号原文'
    assert rule.read_text() == '共享规则'


def test_account_note_dedup_and_local_card_binding_fields(hub):
    """账号备注按同名去重，本机卡片必须带渠道标识与网关绑定标记。"""
    secret = uuid.uuid4().hex
    provider = cp.upsert_custom_provider(hub.db, '同名渠道', 'https://example.test/v1', secret,
                                         'openai', 'direct', ['model-one'], provider_id='same_name')
    gb.bind_cli(hub.db, dict(engine='codex', provider_id=provider['id'], activate=True, name='同名渠道'))
    row = gb.binding(hub.db, 'codex')
    assert (row['provider_name'], row['name']) == ('同名渠道', '同名渠道')
    # 渠道名与账号名一致时只保留两段，避免卡片出现重复文案。
    assert gb.account_note(row) == '自定义渠道 · 同名渠道'
    assert len(gb.account_note(row).split(' · ')) == 2
    # 名称不同时保留三段，仍能区分渠道与账号。
    different = dict(row, name='独立账号')
    assert gb.account_note(different) == '自定义渠道 · 同名渠道 · 独立账号'
    assert len(gb.account_note(different).split(' · ')) == 3

    card = usage_core.QuotaInspector(hub.router, hub.db)._local_card('codex')
    assert card['provider_id'] == provider['id'] and card['is_gateway_binding'] is True
    assert (card['plan'], card['account'], card['note']) == ('同名渠道', '同名渠道', gb.account_note(row))


PI_NODE = Path(sys.prefix).parent / '.node24/bin/node'
PI_RUNTIME_ROOT = Path(sys.prefix).parent / '.node24-global/lib/node_modules/@earendil-works/pi-coding-agent'
PI_RESOLVE_CONFIG_VALUE = PI_RUNTIME_ROOT / 'dist/core/resolve-config-value.js'
PI_MODEL_CONFIG = PI_RUNTIME_ROOT / 'dist/core/model-config.js'
PI_PROVIDER_COMPOSER = PI_RUNTIME_ROOT / 'dist/core/provider-composer.js'
PI_AI_MODELS = PI_RUNTIME_ROOT / 'node_modules/@earendil-works/pi-ai/dist/models.js'


def _bind_pi(hub, provider_id):
    return _bind_pi_models(hub, ['model-one'], provider_id)


def _bind_pi_models(hub, models, provider_id):
    secret = uuid.uuid4().hex
    provider = cp.upsert_custom_provider(hub.db, 'Pi 测试账号', 'https://example.test/v1', secret,
                                         'openai', 'direct', models, provider_id=provider_id)
    account = gb.bind_cli(hub.db, dict(engine='pi', provider_id=provider['id'], activate=True))
    return provider, secret, account, ea.home('pi', account, hub.home)


def test_pi_legacy_api_key_config_rewritten(hub):
    _, secret, account, home = _bind_pi(hub, 'pi_legacy')
    target = home / gb.CONFIG['pi']
    target.write_text(json.dumps({'providers': {'tailai_gateway': {
        'baseUrl': gb.SUB_LOCAL, 'apiKey': gb.KEY_ENV, 'api': 'openai-completions',
        'models': [{'id': 'model-one', 'name': 'model-one'}]}}}), encoding='utf8')
    target.chmod(0o600)
    env = ea.environment({'HOME': str(home)}, 'pi', account)
    gb.configure_env(hub.db, 'pi', env, '')
    config = json.loads(target.read_text())['providers']['tailai_gateway']
    assert config['apiKey'] == '$' + gb.KEY_ENV and env[gb.KEY_ENV] == secret
    assert stat.S_IMODE(target.stat().st_mode) == 0o600
    assert secret not in target.read_text()


@pytest.mark.skipif(not (PI_NODE.is_file() and PI_RESOLVE_CONFIG_VALUE.is_file()),
                    reason='本机未安装 Pi 1.7 运行时')
def test_pi_runtime_resolves_api_key_env(hub):
    _, secret, _, home = _bind_pi(hub, 'pi_resolve')
    target = home / gb.CONFIG['pi']
    config = json.loads(target.read_text())['providers']['tailai_gateway']
    assert config['apiKey'] == '$' + gb.KEY_ENV and secret not in target.read_text()
    script = ('const mod = await import(process.argv[1]);'
              'const config = JSON.parse(process.argv[2]);'
              'process.stdout.write(String(mod.resolveConfigValue(config.apiKey,'
              " { TAILAI_GATEWAY_API_KEY: 'dummy-test-key' })));")
    result = subprocess.run([str(PI_NODE), '--input-type=module', '-e', script,
                             PI_RESOLVE_CONFIG_VALUE.as_uri(), json.dumps(config)],
                            capture_output=True, text=True, timeout=30, check=False)
    assert result.returncode == 0, result.stderr
    assert result.stdout == 'dummy-test-key'


def test_pi_step5_model_metadata_written(hub):
    _, secret, _, home = _bind_pi_models(hub, ['step-5', 'step-5-preview'], 'pi_step5_meta')
    target = home / gb.CONFIG['pi']
    config = json.loads(target.read_text())['providers']['tailai_gateway']
    by_id = {item['id']: item for item in config['models']}
    step = by_id['step-5']
    assert step['id'] == 'step-5' and step['name'] == 'step-5'
    assert step['reasoning'] is True
    assert step['contextWindow'] == 1_000_000
    assert step['maxTokens'] > 16_384
    assert step['input'] == ['text', 'image']
    assert step['thinkingLevelMap'] == {
        'off': None, 'minimal': None, 'low': 'low', 'medium': 'medium',
        'high': 'high', 'xhigh': 'xhigh', 'max': 'max',
    }
    preview = by_id['step-5-preview']
    assert preview['thinkingLevelMap'] == {
        'off': None, 'minimal': None, 'low': 'low', 'medium': 'medium',
        'high': 'high', 'xhigh': None, 'max': None,
    }
    assert config['apiKey'] == '$' + gb.KEY_ENV
    assert secret not in target.read_text()
    assert stat.S_IMODE(target.stat().st_mode) == 0o600


def test_pi_catalog_fallback_unknown_and_non_reasoning(tmp_path, monkeypatch):
    monkeypatch.setattr(pmc, 'PI_AI_MODELS_DIR', tmp_path / 'missing-pi-ai')
    expected_step5 = {
        'reasoning': True,
        'contextWindow': 1_000_000,
        'maxTokens': 65_536,
        'input': ['text', 'image'],
        'thinkingLevelMap': {
            'off': None, 'minimal': None, 'low': 'low', 'medium': 'medium',
            'high': 'high', 'xhigh': 'xhigh', 'max': 'max',
        },
    }
    expected_preview = {
        **expected_step5,
        'thinkingLevelMap': {
            'off': None, 'minimal': None, 'low': 'low', 'medium': 'medium',
            'high': 'high', 'xhigh': None, 'max': None,
        },
    }
    assert pmc.build_pi_model_entry('step-5', 'openai-completions') == {
        'id': 'step-5', 'name': 'step-5', **expected_step5,
    }
    assert pmc.build_pi_model_entry('step-5-preview', 'openai-completions') == {
        'id': 'step-5-preview', 'name': 'step-5-preview', **expected_preview,
    }
    unknown = 'totally-unknown-pi-model'
    assert pmc.build_pi_model_entry(unknown, 'openai-completions') == {'id': unknown, 'name': unknown}

    catalog = tmp_path / 'pi-ai-fixture'
    catalog.mkdir()
    (catalog / 'openai.json').write_text(json.dumps({
        'provider': 'openai',
        'models': [{
            'id': 'gpt-4o-mini', 'name': 'GPT-4o mini', 'api': 'openai-completions',
            'reasoning': False, 'contextWindow': 128_000, 'maxTokens': 16_384,
            'input': ['text', 'audio', 'image'], 'thinkingLevelMap': {'high': 'high'},
            'compat': {'private': True}, 'headers': {'private': 'value'}, 'baseUrl': 'https://private.test',
            'cost': {'input': 1}, 'inputLimits': {'private': True}, 'promptCache': {'private': True},
        }],
    }), encoding='utf8')
    monkeypatch.setattr(pmc, 'PI_AI_MODELS_DIR', catalog)
    mini = pmc.build_pi_model_entry('gpt-4o-mini', 'openai-completions')
    assert mini['reasoning'] is False
    assert mini['input'] == ['text', 'image']
    assert not ({'compat', 'headers', 'baseUrl', 'cost', 'inputLimits', 'promptCache'} & mini.keys())
    assert 'thinkingLevelMap' not in mini


def test_pi_catalog_filters_non_chat_and_prefers_supported_compat(tmp_path, monkeypatch):
    catalog = tmp_path / 'pi-ai-ordering'
    catalog.mkdir()
    (catalog / 'openai.json').write_text(json.dumps({'provider': 'openai', 'models': [
        {
            'id': 'ordered-model', 'name': 'Disabled', 'api': 'openai-completions',
            'reasoning': True, 'contextWindow': 1_000, 'maxTokens': 100,
            'thinkingLevelMap': {'high': 'high'},
            'compat': {'supportsReasoningEffort': False},
        },
        {
            'id': 'ordered-model', 'name': 'Supported', 'api': 'openai-completions',
            'reasoning': True, 'contextWindow': 2_000, 'maxTokens': 200,
            'thinkingLevelMap': {'high': ' high '},
            'compat': {'supportsReasoningEffort': True},
        },
        {
            'id': 'filtered-model', 'name': 'Filtered', 'api': 'openai-completions',
            'type': 'custom_non_chat', 'reasoning': True, 'contextWindow': 3_000,
        },
    ]}), encoding='utf8')
    (catalog / '.hidden.json').write_text(json.dumps({'models': [{
        'id': 'hidden-model', 'name': 'Hidden', 'api': 'openai-completions',
        'reasoning': True, 'contextWindow': 4_000,
    }]}), encoding='utf8')
    monkeypatch.setattr(pmc, 'PI_AI_MODELS_DIR', catalog)

    selected = pmc.build_pi_model_entry('ordered-model', 'openai-completions')
    assert selected['contextWindow'] == 2_000
    assert selected['thinkingLevelMap'] == {'high': 'high'}
    assert pmc.build_pi_model_entry('filtered-model', 'openai-completions') == {
        'id': 'filtered-model', 'name': 'filtered-model',
    }
    assert pmc.build_pi_model_entry('hidden-model', 'openai-completions') == {
        'id': 'hidden-model', 'name': 'hidden-model',
    }


def test_pi_old_models_config_self_heals_and_clears_window(hub, monkeypatch):
    _, secret, account, home = _bind_pi_models(hub, ['step-5'], 'pi_self_heal')
    row = gb.binding(hub.db, 'pi')
    target = home / gb.CONFIG['pi']
    target.write_text(json.dumps({'providers': {'tailai_gateway': {
        'baseUrl': cp.normalize_openai_v1_base(row['base_url']),
        'apiKey': '$' + gb.KEY_ENV, 'api': 'openai-completions',
        'models': [{'id': 'step-5', 'name': 'step-5'}],
    }}}), encoding='utf8')
    target.chmod(0o644)
    cli_model = gb.cli_model('pi', row, 'step-5')
    hub.db.save_reported_window('pi', cli_model, 128_000)
    hub.db.save_reported_window('pi', 'step-5', 128_000)
    monkeypatch.setattr(usage_core, 'MODEL_CONTEXT_WINDOWS', {})

    env = ea.environment({'HOME': str(home)}, 'pi', account)
    assert gb.configure_env(hub.db, 'pi', env, '') == cli_model
    digest = gb._pi_config_digest(row)
    assert env['TAILAI_GATEWAY_REV'] == f"{row['provider_id']}:{row['updated_at']}:{digest}"
    assert env['TAILAI_GATEWAY_REV'] != f"{row['provider_id']}:{row['updated_at']}"
    assert len(digest) == 12
    step = json.loads(target.read_text())['providers']['tailai_gateway']['models'][0]
    assert step['contextWindow'] == 1_000_000 and step['reasoning'] is True
    assert stat.S_IMODE(target.stat().st_mode) == 0o600
    assert secret not in target.read_text()
    reported = {(engine, model) for engine, model, _ in hub.db.reported_windows()}
    assert ('pi', cli_model) not in reported and ('pi', 'step-5') not in reported
    catalog = usage_core.context_catalog(hub.db)
    assert catalog['models']['pi'][cli_model] == {'tokens': 1_000_000, 'source': 'catalog'}


def test_pi_unchanged_config_still_clears_stale_window(hub, monkeypatch):
    _, _, account, home = _bind_pi_models(hub, ['step-5'], 'pi_unchanged_cleanup')
    row = gb.binding(hub.db, 'pi')
    target = home / gb.CONFIG['pi']
    original = target.read_bytes()
    target.chmod(0o644)
    cli_model = gb.cli_model('pi', row, 'step-5')
    hub.db.save_reported_window('pi', cli_model, 128_000)
    hub.db.save_reported_window('pi', 'step-5', 128_000)

    def unexpected_rewrite(*args, **kwargs):
        raise AssertionError('配置内容相同，不应重写 models.json')

    monkeypatch.setattr(gb, '_write_config', unexpected_rewrite)
    assert gb._ensure_pi_models_config(account, row, hub.db) is False
    assert target.read_bytes() == original
    assert stat.S_IMODE(target.stat().st_mode) == 0o600
    assert hub.db.reported_windows() == []


def test_context_catalog_accepts_pi_stale_and_latest_runtime_windows(hub, monkeypatch):
    _, _, _, _ = _bind_pi_models(hub, ['step-5'], 'pi_stale_catalog')
    row = gb.binding(hub.db, 'pi')
    cli_model = gb.cli_model('pi', row, 'step-5')
    assert cli_model == 'tailai_gateway/step-5'
    monkeypatch.setattr(usage_core, 'MODEL_CONTEXT_WINDOWS', {})

    hub.db.save_reported_window('pi', cli_model, 128_000)
    assert ('pi', cli_model, 128_000) in [tuple(item) for item in hub.db.reported_windows()]
    catalog = usage_core.context_catalog(hub.db)
    assert catalog['models']['pi'][cli_model] == {'tokens': 128_000, 'source': 'reported'}

    hub.db.save_reported_window('pi', cli_model, 1_000_000)
    catalog = usage_core.context_catalog(hub.db)
    assert catalog['models']['pi'][cli_model] == {'tokens': 1_000_000, 'source': 'reported'}


def test_pi_readonly_db_self_heals_models_config(hub):
    _, secret, account, home = _bind_pi_models(hub, ['step-5'], 'pi_readonly_self_heal')
    row = gb.binding(hub.db, 'pi')
    target = home / gb.CONFIG['pi']
    target.write_text(json.dumps({'providers': {'tailai_gateway': {
        'baseUrl': cp.normalize_openai_v1_base(row['base_url']),
        'apiKey': '$' + gb.KEY_ENV, 'api': 'openai-completions',
        'models': [{'id': 'step-5', 'name': 'step-5'}],
    }}}), encoding='utf8')
    target.chmod(0o644)
    cli_model = gb.cli_model('pi', row, 'step-5')
    hub.db.save_reported_window('pi', cli_model, 128_000)
    ro_db = HubDatabase(hub.db.db_path, read_only=True)
    try:
        env = ea.environment({'HOME': str(home)}, 'pi', account)
        assert gb.configure_env(ro_db, 'pi', env, '') == cli_model
        assert env[gb.KEY_ENV] == secret
        assert ('pi', cli_model, 128_000) in [tuple(item) for item in ro_db.reported_windows()]
    finally:
        ro_db.close()
    step = json.loads(target.read_text())['providers']['tailai_gateway']['models'][0]
    assert step['id'] == 'step-5' and step['name'] == 'step-5'
    assert step['reasoning'] is True and step['contextWindow'] == 1_000_000
    assert stat.S_IMODE(target.stat().st_mode) == 0o600
    assert secret not in target.read_text()


def test_pi_stale_window_cleanup_ignores_sqlite_errors():
    row = {'model': 'step-5', 'models': ['step-5'], 'protocol': 'openai'}

    class ReadLockedDB:
        read_only = False

        def reported_windows(self):
            raise sqlite3.OperationalError('database is locked')

    class WriteLockedDB:
        read_only = False

        def reported_windows(self):
            return [('pi', 'tailai_gateway/step-5', 128_000)]

        def delete_reported_window(self, engine, model):
            raise sqlite3.OperationalError('attempt to write a readonly database')

    gb._clear_stale_pi_reported_windows(ReadLockedDB(), row)
    gb._clear_stale_pi_reported_windows(WriteLockedDB(), row)


@pytest.mark.skipif(not (PI_NODE.is_file() and PI_MODEL_CONFIG.is_file()
                        and PI_PROVIDER_COMPOSER.is_file() and PI_AI_MODELS.is_file()),
                    reason='本机未安装 Pi 1.7 运行时')
def test_pi_runtime_loads_step5_capabilities(hub):
    _, _, _, home = _bind_pi_models(hub, ['step-5', 'step-5-preview'], 'pi_runtime_meta')
    target = home / gb.CONFIG['pi']
    script = r'''
        const modelConfigModule = await import(process.argv[1]);
        const providerComposer = await import(process.argv[2]);
        const aiModels = await import(process.argv[3]);
        const modelConfig = await modelConfigModule.ModelConfig.load(process.argv[4]);
        if (modelConfig.error || modelConfig.getError()) throw new Error(modelConfig.error || modelConfig.getError());
        const composeProviders = providerComposer.composeProviders
            || ((...args) => providerComposer.composeModelProvider(...args));
        const provider = composeProviders('tailai_gateway', null, modelConfig);
        const inspect = (id) => {
            const model = provider.getModels().find((entry) => entry.id === id);
            if (!model) throw new Error(`${id} model missing`);
            return {
                reasoning: model.reasoning,
                contextWindow: model.contextWindow,
                max: aiModels.clampThinkingLevel(model, 'max'),
                xhigh: aiModels.clampThinkingLevel(model, 'xhigh'),
                high: aiModels.clampThinkingLevel(model, 'high'),
                medium: aiModels.clampThinkingLevel(model, 'medium'),
                low: aiModels.clampThinkingLevel(model, 'low'),
            };
        };
        process.stdout.write(JSON.stringify({
            step5: inspect('step-5'),
            preview: inspect('step-5-preview'),
        }));
    '''
    result = subprocess.run(
        [str(PI_NODE), '--input-type=module', '-e', script,
         PI_MODEL_CONFIG.as_uri(), PI_PROVIDER_COMPOSER.as_uri(), PI_AI_MODELS.as_uri(), str(target)],
        env={'PATH': os.environ.get('PATH', ''), 'HOME': str(home),
             'TAILAI_GATEWAY_API_KEY': 'dummy-test-key'},
        capture_output=True, text=True, timeout=30, check=False,
    )
    assert result.returncode == 0, result.stderr
    loaded = json.loads(result.stdout)
    assert loaded['step5'] == {
        'reasoning': True, 'contextWindow': 1_000_000, 'max': 'max',
        'xhigh': 'xhigh', 'high': 'high', 'medium': 'medium', 'low': 'low',
    }
    assert loaded['preview']['reasoning'] is True
    assert loaded['preview']['max'] == 'high'
    assert loaded['preview']['xhigh'] == 'high'
    assert loaded['preview']['high'] == 'high'


def test_http_contract(hub, upstream, monkeypatch):
    # 该契约测试需要完整的本机网关状态，显式开启按需显示。
    hub.db.set_setting('ui_prefs', {'show_local_gateways': True})
    app = build_api_app(hub.db, hub.router, hub.runner)
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', AsyncMock(return_value=[]))
    monkeypatch.setattr(hub.runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(hub.router, 'list_exits_with_status', AsyncMock(return_value=[]))
    broadcasts = []
    monkeypatch.setattr(hub.runner, 'broadcast_global', broadcasts.append)
    headers = {'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}
    with TestClient(app, headers=headers, client=('127.0.0.1', 50001)) as client:
        def call(method, path, status=200, **kw):
            res = client.request(method, '/api/' + path, **kw)
            assert res.status_code == status
            data = public(res.json(), upstream)
            if status == 200 and method != 'GET' and path.startswith('gateways/'):
                assert data['custom_providers'] == cp.list_custom_providers(hub.db, include_secret=False)
                assert data['engine_accounts'] == ea.registry(hub.db)
                assert data['gateway_bindings'] == gb.bindings(hub.db)
                assert data['engines'] == []
                hub.runner.inspect_engines_status.assert_awaited_with(force=True)
            return data
        call('GET', 'gateways/discover')
        p = call('POST', 'gateways/import', json=dict(source='magpie', key_id='kid'))['provider']
        call('POST', 'gateways/import', 400, json=dict(source='sub2api', group_id=7, api_key=upstream.key, endpoint_mode='other'))
        for path, field in [('custom-providers', 'id'), ('custom-providers/fetch-models', 'provider_id')]:
            call('POST', path, 400, json={field: p['id'], 'base_url': 'https://different.example/v1'})
        call('POST', 'gateways/sync/' + p['id'])
        data = call('POST', 'gateways/bind-cli', json=dict(engine='codex', activate=True, provider_id=p['id']))
        def changed():
            return dict(type='engine_account_changed', engine='codex', group=ea.accounts(hub.db, 'codex'))

        assert broadcasts == [changed()]
        first_account_id = data['account_id']
        data = call('POST', 'gateways/bind-cli', json=dict(engine='codex', activate=True, provider_id=p['id']))
        assert data['account_id'] == first_account_id
        spare = call('POST', 'gateways/bind-cli', json=dict(engine='codex', provider_id=p['id'], name='备用'))
        call('DELETE', 'gateways/bind-cli/codex/' + spare['account_id'])
        assert len(broadcasts) == 1
        for method, path in [('GET', 'bootstrap'), ('POST', 'engines/refresh')]:
            assert call(method, path)['gateway_bindings'] == data['gateway_bindings']
        config = ea.home('codex', data['account_id'], hub.home) / gb.CONFIG['codex']
        upstream.models = ['updated-model']
        call('POST', 'custom-providers/fetch-models', json=dict(provider_id=p['id']))
        assert tomllib.loads(config.read_text())['model'] == 'updated-model'
        call('POST', 'custom-providers', json=dict(id=p['id'], name='改名', base_url=p['base_url'],
                                                   models=['saved-model'], default_model='saved-model'))
        assert tomllib.loads(config.read_text())['model'] == 'saved-model'
        assert gb.binding(hub.db, 'codex')['provider_name'] == '改名'
        call('DELETE', 'gateways/bind-cli/codex/default', 400)
        call('DELETE', 'gateways/bind-cli/codex/' + data['account_id'])
        assert len(broadcasts) == 2 and broadcasts[-1] == changed()
        assert broadcasts[-1]['group'] == {'active': '', 'items': []}
        assert ea.active(hub.db, 'codex') == ea.DEFAULT
        upstream.magpie_down = True
        cards = call('GET', 'usage/summary?force_quota=true')['gateways']
        assert cards['sub2api']['ok'] and not cards['magpie']['ok'] and cards['magpie']['imported_count'] == 1


def test_usage_summary_gateway_swr(hub, monkeypatch):
    from modules import http_routes
    from threading import Event

    # 显式开启本机网关显示，保持原有 SWR 首次填充与后台重验断言。
    hub.db.set_setting('ui_prefs', {'show_local_gateways': True})
    calls, providers = [], []
    gate = Event()
    started = Event()

    async def collect(db, force):
        calls.append(force)
        if len(calls) == 2:
            started.set()
            assert await asyncio.to_thread(gate.wait, 3)
        return {k: dict(version=len(calls), imported_count=99) for k in ('magpie', 'sub2api')}

    def public_providers(db, include_secret):
        assert not include_secret
        return list(providers)

    monkeypatch.setattr(gb, 'usage_gateways_snapshot', collect)
    monkeypatch.setattr(http_routes, 'list_custom_providers', public_providers)
    quotas = AsyncMock(return_value=[])
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', quotas)
    monkeypatch.setattr(hub.router, 'list_exits_with_status', AsyncMock(return_value=[]))
    path = '/api/usage/summary'

    def client():
        return TestClient(build_api_app(hub.db, hub.router, hub.runner), client=('127.0.0.1', 50001))

    with client() as c:
        assert c.get(path).json()['gateways']['magpie'] == dict(version=1, imported_count=0)
        providers.append(dict(source='magpie'))
        assert c.get(path).json()['gateways']['magpie'] == dict(version=1, imported_count=1)
    assert len(calls) == 1
    quotas.assert_awaited_with(force=False, warm_after=15.0)
    record = hub.db.get_setting('swr_usage_gateways')
    record['ts'] = 1
    hub.db.set_setting('swr_usage_gateways', record)
    with client() as c:
        try:
            assert c.get(path).json()['gateways']['magpie']['version'] == 1
        finally:
            # 等后台过期重验真正进入采集再放行，避免它晚于后续强刷落盘造成版本号交错。
            assert started.wait(2)
            gate.set()
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            record = hub.db.get_setting('swr_usage_gateways') or {}
            value = (record.get('value') or {}).get('magpie') or {}
            if len(calls) >= 2 and value.get('version') == 2:
                break
            time.sleep(0.01)
        assert len(calls) == 2
        # 强刷绕过缓存并等待新值。
        assert c.get(path, params=dict(force_quota='true')).json()['gateways']['magpie']['version'] == 3
        assert hub.db.get_setting('swr_usage_gateways')['value']['magpie']['version'] == len(calls)
        # 首次填充与后台重验均允许复用 20 秒发现缓存；单独强刷必须绕过它。
        assert calls[0] is False and all(calls[2:])
        version = len(calls)
        assert c.get(path, params=dict(force_quota='true')).json()['gateways']['magpie']['version'] == version + 1
        assert calls[version:] == [True]
        quotas.assert_awaited_with(force=True, warm_after=None)


def test_usage_summary_local_gateways_toggle_and_skip(hub, monkeypatch):
    """本机网关按需显示：无导入来源时跳过探测，仅有导入来源时按来源过滤。"""
    snapshot = AsyncMock(return_value={
        'magpie': dict(ok=True, imported_count=0),
        'sub2api': dict(ok=True, imported_count=0),
    })
    monkeypatch.setattr(gb, 'usage_gateways_snapshot', snapshot)
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', AsyncMock(return_value=[]))
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas', AsyncMock(return_value={}))
    monkeypatch.setattr(hub.router, 'list_exits_with_status', AsyncMock(return_value=[]))
    path = '/api/usage/summary'

    with TestClient(build_api_app(hub.db, hub.router, hub.runner), client=('127.0.0.1', 50001)) as client:
        # 默认关闭且无导入渠道：不探测、不创建快照缓存。
        response = client.get(path)
        assert response.status_code == 200 and response.json()['gateways'] is None
        snapshot.assert_not_awaited()
        assert hub.db.get_setting('swr_usage_gateways') is None

        # 关闭显示但导入了 magpie：只返回 magpie，并回填实时导入数。
        provider = cp.upsert_custom_provider(hub.db, name='本机 Magpie', base_url=gb.MAGPIE,
                                             api_key='test-key', source='magpie')
        response = client.get(path)
        assert response.status_code == 200
        assert response.json()['gateways'] == {'magpie': dict(ok=True, imported_count=1)}
        assert snapshot.await_count == 1
        # 共享快照中的导入数不能被实时回填覆盖。
        assert snapshot.return_value['magpie']['imported_count'] == 0

        # 开启显示后作废旧快照，返回完整本机网关。
        response = client.post('/api/ui-prefs', json={'show_local_gateways': True})
        assert response.status_code == 200 and response.json()['ui_prefs']['show_local_gateways'] is True
        # 作废后普通读取先返回旧值并后台重验，强刷可等待本次刷新完成。
        response = client.get(path, params=dict(force_quota='true'))
        assert response.status_code == 200
        assert response.json()['gateways'] == {
            'magpie': dict(ok=True, imported_count=1),
            'sub2api': dict(ok=True, imported_count=0),
        }
        assert snapshot.await_count == 2

        # 关闭并移除已导入渠道后再次跳过，不产生新的探测调用。
        response = client.post('/api/ui-prefs', json={'show_local_gateways': False})
        assert response.status_code == 200 and response.json()['ui_prefs']['show_local_gateways'] is False
        assert cp.delete_custom_provider(hub.db, provider['id'])
        response = client.get(path)
        assert response.status_code == 200 and response.json()['gateways'] is None
        assert snapshot.await_count == 2


def test_account_panel_save_direct_key_then_bind(hub, monkeypatch):
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *a, **kw: [])
    monkeypatch.setattr(hub.runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    model = 'gpt-fixture-model'
    secret = uuid.uuid4().hex
    client = TestClient(build_api_app(hub.db, hub.router, hub.runner),
                        headers={'X-Real-IP': '100.127.255.255'}, client=('127.0.0.1', 50000))
    saved = client.post('/api/custom-providers', json=dict(name='直配账号', base_url='https://api.openai.com/v1',
                        api_key=secret, protocol='openai-responses', models=[model], default_model=model))
    assert saved.status_code == 200 and secret not in saved.text
    channel = saved.json()['provider']
    assert channel['id'] != cp.OFFICIAL_ID and channel['models'] == [model]
    assert hub.db.get_setting(cp.OFFICIAL_SETTING) is None
    request = dict(provider_id=channel['id'], engine='codex', model=model, name='直配账号', activate=True)
    res = client.post('/api/gateways/bind-cli', json=request)
    assert res.status_code == 200 and secret not in res.text
    result = res.json()
    account = result['account_id']
    assert result['engine_accounts']['codex']['active'] == account
    assert result['gateway_bindings']['codex'][account]['provider_id'] == channel['id']
    with ea.bound(hub.db):
        env = ea.environment({'HOME': str(hub.home)}, 'codex', account)
        assert gb.configure_env(hub.db, 'codex', env, '') == model
        assert env[gb.KEY_ENV] == secret
    config = (ea.ROOT / 'codex' / account / '.codex/config.toml').read_text()
    assert 'wire_api = "responses"' in config and secret not in config


def test_snapshot_warms_only_after_fifteen_seconds(monkeypatch):
    from modules import swr

    now = 100.0
    monkeypatch.setattr(swr, 'time', SimpleNamespace(time=lambda: now))
    snap = swr.Snapshot('warm', 60)

    async def exercise():
        nonlocal now
        started, release = asyncio.Event(), asyncio.Event()

        async def refresh():
            started.set()
            await release.wait()
            return '新快照'

        collect = AsyncMock(side_effect=refresh)
        initial = lambda: '旧快照'
        snap.value, snap.updated = initial(), now
        now += 14.99
        assert await snap.get(initial, collect, warm_after=15) == '旧快照'
        assert snap.task is None
        collect.assert_not_called()

        now = 115.0
        assert await asyncio.wait_for(snap.get(initial, collect, warm_after=15), 1) == '旧快照'
        await asyncio.wait_for(started.wait(), 1)
        task = snap.task
        assert task is not None and not task.done() and snap.value == '旧快照'
        assert await snap.get(initial, collect, warm_after=15) == '旧快照'
        forced = asyncio.create_task(snap.get(initial, collect, force=True))
        await asyncio.sleep(0)
        # 强刷不得复用非强刷预热，改为另起任务；旧任务仍保留到统一收尾。
        assert snap.task is not task and not forced.done() and not task.done()
        assert snap.value == '旧快照'
        release.set()
        assert await asyncio.wait_for(forced, 1) == '新快照'
        assert await asyncio.wait_for(task, 1) == '新快照'
        assert snap.value == '新快照' and snap.updated == now
        assert collect.await_count == 2

    asyncio.run(exercise())


def test_post_turn_usage_prefetch_lifespan_and_drain(tmp_path, monkeypatch):
    import time
    from unittest.mock import Mock
    import app as hub_app
    from modules import agy_quota_probe

    monkeypatch.setattr(hub_app, 'DB_PATH', tmp_path / 'prefs.db')
    monkeypatch.setattr(hub_app, 'EXIT_PROXY_PORT', 0)
    monkeypatch.setattr(hub_app.WorkBuddyCheckinManager, 'start', Mock())
    monkeypatch.setattr(hub_app.WorkBuddyCheckinManager, 'stop', AsyncMock())
    api = hub_app.create_app()
    runner, db = api.state.runner, api.state.db
    quota_calls, models = [], []

    async def exercise():
        quota_started, agy_started = asyncio.Event(), asyncio.Event()
        quota_stopped, agy_stopped = asyncio.Event(), asyncio.Event()

        async def refresh(self, force):
            quota_calls.append(force)
            if len(quota_calls) == 1:
                return []
            quota_started.set()
            try:
                await asyncio.Future()
            finally:
                quota_stopped.set()

        async def probe(router, home, model):
            models.append(model)
            agy_started.set()
            try:
                await asyncio.Future()
            finally:
                agy_stopped.set()

        monkeypatch.setattr(usage_core.QuotaInspector, '_refresh_quotas', refresh)
        monkeypatch.setattr(agy_quota_probe, '_probe', probe)
        snapshot_key = usage_core.AGY_QUOTA_SETTING_KEY
        db.set_setting(snapshot_key, {'updated_at': time.time() - 80})
        queue = runner.subscribe_global()
        assert runner.on_turn_done_hook is None
        api.state.schedule_quota_prefetch('agy', 'disabled')
        async with api.router.lifespan_context(api):
            runner.on_turn_done_hook('agy', 'gemini-fresh')
            assert not quota_calls
            assert await asyncio.wait_for(queue.get(), 2) == {'type': 'usage_updated'}
            assert quota_calls == [True] and not models

            db.set_setting(snapshot_key, {'updated_at': time.time() - 91})
            runner.on_turn_done_hook('agy', 'gemini-stale')
            runner.on_turn_done_hook('agy', 'gemini-other')
            await asyncio.wait_for(asyncio.gather(quota_started.wait(), agy_started.wait()), 2)
            assert quota_calls == [True, True] and models == ['gemini-stale']
            runner.on_turn_done_hook('agy', 'before-drain')
            api.state.drain.draining = True
            runner.on_turn_done_hook('agy', 'during-drain')
            await asyncio.sleep(0.55)
            assert quota_calls == [True, True] and models == ['gemini-stale'] and queue.empty()
        assert runner.on_turn_done_hook is None
        assert quota_stopped.is_set() and agy_stopped.is_set() and queue.empty()
        assert not agy_quota_probe._inflight

    try:
        asyncio.run(exercise())
    finally:
        db.close()


def test_agy_quota_empty_cwd_does_not_invalidate_fresh_summary(hub, monkeypatch):
    import tempfile
    import time
    from modules import agy_quota_probe

    work = []
    monkeypatch.setattr(hub.router, 'build_cli_env', lambda base, *args, **kwargs: {})
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: hub.home)

    async def spawn(*args, cwd, **kwargs):
        folder = Path(cwd)
        assert folder.parent == Path(tempfile.gettempdir()) and not list(folder.iterdir())
        assert stat.S_IMODE(folder.stat().st_mode) == 0o700
        work.append(folder)
        out = json.dumps({'command': {'data': {'groups': [
            {'name': '模拟模型组', 'buckets': [{'window': '5h', 'remaining_fraction': .8}]},
        ]}}}).encode()
        return SimpleNamespace(communicate=AsyncMock(return_value=(out, None)), returncode=0)

    monkeypatch.setattr(agy_quota_probe.asyncio, 'create_subprocess_exec', spawn)
    inspector = usage_core.QuotaInspector(hub.router, hub.db)

    async def exercise():
        stamp = time.time()
        inspector.snapshot.value, inspector.snapshot.updated = [{'engine': 'agy'}], stamp
        assert inspector.agy_refresh_due(max_age=90)
        assert (await inspector.query_agy_quota_now(model='gemini-fixture'))['ok']
        assert not inspector.agy_refresh_due(max_age=90)
        quotas = await inspector.get_all_quotas(warm_after=15)
        assert inspector.snapshot.updated == stamp and inspector.snapshot.task is None
        assert quotas[0]['queried_model'] == 'gemini-fixture' and quotas[0]['windows'][0]['used_pct'] == 20

    asyncio.run(exercise())
    assert len(work) == 1 and not work[0].exists()


PLUGIN_ENV_KEYS = ('HUB_PANEL_URL', 'HUB_PANEL_HOST', 'HUB_MAGPIE_URL', 'HUB_SUB2API_LOCAL_URL',
                   'HUB_SUB2API_PUBLIC_URL', 'HUB_SUB2API_ADMIN_USER')


def test_gateway_plugin_config_env_db_and_validation(hub, monkeypatch):
    for key in PLUGIN_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    assert gb.get_gateway_plugin_config() == dict(
        panel_url=gb.PANEL, panel_host=gb.PANEL_HOST, magpie_url=gb.MAGPIE,
        sub2api_local_url=gb.SUB_LOCAL, sub2api_public_url=gb.SUB_PUBLIC,
        sub2api_admin_user=gb.SUB2API_ADMIN_USER)
    monkeypatch.setenv('HUB_PANEL_URL', 'http://127.0.0.1:19999')
    monkeypatch.setenv('HUB_PANEL_HOST', 'panel.example.com')
    monkeypatch.setenv('HUB_MAGPIE_URL', 'http://127.0.0.1:3431/v1')
    monkeypatch.setenv('HUB_SUB2API_LOCAL_URL', 'http://127.0.0.1:18080/v1')
    monkeypatch.setenv('HUB_SUB2API_PUBLIC_URL', 'https://gateway.example.com/v1')
    monkeypatch.setenv('HUB_SUB2API_ADMIN_USER', '*')
    config = gb.get_gateway_plugin_config(hub.db)
    assert (config['panel_url'], config['panel_host'], config['magpie_url']) == (
        'http://127.0.0.1:19999', 'panel.example.com', 'http://127.0.0.1:3431/v1')
    assert (config['sub2api_local_url'], config['sub2api_public_url'], config['sub2api_admin_user']) == (
        'http://127.0.0.1:18080/v1', 'https://gateway.example.com/v1', '*')
    # 非法环境变量回退默认值，不影响其他字段。
    monkeypatch.setenv('HUB_MAGPIE_URL', 'http://localhost:3430/v1')
    assert gb.get_gateway_plugin_config()['magpie_url'] == gb.MAGPIE
    # 空字符串是 Sub2API 通配模式，必须允许保存；数据库覆盖优先于环境变量。
    saved = gb.save_gateway_plugin_config(hub.db, dict(panel_url='http://127.0.0.1:19888',
                                                       sub2api_admin_user=''))
    assert saved['panel_url'] == 'http://127.0.0.1:19888' and saved['sub2api_admin_user'] == ''
    monkeypatch.setenv('HUB_PANEL_URL', 'http://127.0.0.1:19999')
    assert gb.get_gateway_plugin_config(hub.db)['panel_url'] == 'http://127.0.0.1:19888'
    for body in (dict(panel_url='http://example.com:18788'), dict(panel_host='bad host'),
                 dict(magpie_url='http://127.0.0.1:3430/v1?redirect=1'),
                 dict(sub2api_public_url='http://127.0.0.1:9999/v1'),
                 dict(sub2api_admin_user='bad user')):
        with pytest.raises(ValueError):
            gb.save_gateway_plugin_config(hub.db, body)
    assert gb.get_gateway_plugin_config(hub.db)['panel_url'] == 'http://127.0.0.1:19888'
    hub.db._gateway_discovery = (0, {}, {}, [])
    gb.save_gateway_plugin_config(hub.db, dict(panel_host='panel2.example.com'))
    assert not hasattr(hub.db, '_gateway_discovery')


def test_local_gateway_normalize_save_and_env(hub, monkeypatch):
    monkeypatch.delenv('HUB_LOCAL_GATEWAYS', raising=False)
    item = gb.normalize_local_gateway_item(dict(url='http://127.0.0.1:11434', name='Ollama'))
    assert item['url'] == 'http://127.0.0.1:11434/v1' and item['protocol'] == 'openai'
    assert item['enabled'] is True and item['name'] == 'Ollama' and item['id'].startswith('lg_')
    assert gb.normalize_local_gateway_item('LiteLLM=http://127.0.0.1:4000/v1/')['url'] == 'http://127.0.0.1:4000/v1'
    assert gb.normalize_local_gateway_item(dict(url='http://127.0.0.1:8000', protocol='anthropic',
                                                enabled='false'))['enabled'] is False
    for url in ('http://localhost:11434', 'https://127.0.0.1:11434', 'http://127.0.0.1:22',
                'http://127.0.0.1:18788', 'http://user:pass@127.0.0.1:11434',
                'http://127.0.0.1:11434?x=1', 'http://127.0.0.1:11434#x',
                'http://127.0.0.1:11434/api', 'http://127.0.0.1:11434/v1/extra',
                'http://10.0.0.1:11434', 'http://127.0.0.1:11434\\v1'):  # privacy-audit: ignore
        with pytest.raises(ValueError):
            gb.normalize_local_gateway_item(dict(url=url))
    with pytest.raises(ValueError):
        gb.normalize_local_gateway_item(dict(url='http://127.0.0.1:11434', protocol='responses'))
    with pytest.raises(ValueError):
        gb.normalize_local_gateway_item(dict(url='http://127.0.0.1:11434', id='bad id'))

    saved = gb.save_local_gateways(hub.db, [dict(id='ollama', name='Ollama', url='http://127.0.0.1:11434')])
    assert saved == [dict(id='ollama', name='Ollama', url='http://127.0.0.1:11434/v1',
                          protocol='openai', enabled=True)]
    assert gb.list_local_gateways(hub.db) == saved
    # 保存配置时同步登记受信任地址，后续导入不再被内网地址校验拦截。
    assert cp.is_trusted_local_gateway_url('http://127.0.0.1:11434/v1')
    with pytest.raises(ValueError):
        gb.save_local_gateways(hub.db, [dict(id='a', url='http://127.0.0.1:11434'),
                                        dict(id='b', url='http://127.0.0.1:11434')])
    assert hub.db.get_setting('local_gateways') == saved
    with pytest.raises(ValueError):
        gb.save_local_gateways(hub.db, dict(id='ollama', url='http://127.0.0.1:11434'))

    # 数据库为空时读取环境变量，支持逗号分隔与 JSON 数组两种写法。
    hub.db.set_setting('local_gateways', None)
    monkeypatch.setenv('HUB_LOCAL_GATEWAYS', 'Ollama=http://127.0.0.1:11434,vLLM=http://127.0.0.1:8000/v1')
    assert [(row['name'], row['url']) for row in gb.list_local_gateways(hub.db)] == [
        ('Ollama', 'http://127.0.0.1:11434/v1'), ('vLLM', 'http://127.0.0.1:8000/v1')]
    monkeypatch.setenv('HUB_LOCAL_GATEWAYS', json.dumps([dict(
        id='lite', name='LiteLLM', url='http://127.0.0.1:4000', protocol='anthropic', enabled=False)]))
    assert gb.list_local_gateways(hub.db) == [dict(id='lite', name='LiteLLM', url='http://127.0.0.1:4000/v1',
                                                   protocol='anthropic', enabled=False)]
    monkeypatch.setenv('HUB_LOCAL_GATEWAYS', '[not-json')
    assert gb.list_local_gateways(hub.db) == []
    # 显式保存空数组表示用户清空配置，不再回落到环境变量。
    hub.db.set_setting('local_gateways', [])
    assert gb.list_local_gateways(hub.db) == []


@pytest.mark.parametrize('admin_user', ['*', ''])
def test_sub2api_admin_user_wildcard(hub, upstream, admin_user):
    gb.save_gateway_plugin_config(hub.db, dict(sub2api_admin_user=admin_user))
    data = public(asyncio.run(gb.discover_gateways(hub.db, force=True)), upstream)
    sub = data['sub2api']
    assert sub['ok'] and [u['name'] for u in sub['users']] == ['htw', 'thirteenthhelen', '55ss']
    assert data['plugin_config']['sub2api_admin_user'] == admin_user
    user_urls = [url.split('/admin/')[1] for _, url in upstream.calls if '/admin/users' in url]
    assert user_urls == ['users?page=1&page_size=20']
    assert all(u['key_count'] is None and u['subscriptions'] == [] for u in sub['users'])


def _mock_local_gateways(monkeypatch, state):
    real = httpx.AsyncClient

    def serve(req):
        state['calls'].append(dict(url=str(req.url), auth=req.headers.get('authorization'),
                                   host=req.url.host))
        if req.url.port in state['down']:
            raise httpx.ConnectError('模拟连接失败')
        if req.url.port in state['status']:
            return httpx.Response(state['status'][req.url.port], text='上游秘密错误体')
        if req.url.path == '/v1/models':
            return httpx.Response(200, json={'data': [{'id': m} for m in state['models']]})
        return httpx.Response(404)

    def mock_client(**kwargs):
        state['clients'].append(kwargs.copy())
        return real(transport=httpx.MockTransport(serve), **kwargs)

    monkeypatch.setattr(httpx, 'AsyncClient', mock_client)


def test_generic_local_gateway_discovery_import_and_sync(hub, monkeypatch):
    state = dict(models=['llama3.1', 'qwen3'], down={11435}, status={11436: 500}, calls=[], clients=[])
    _mock_local_gateways(monkeypatch, state)
    gb.save_local_gateways(hub.db, [
        dict(id='ollama', name='Ollama', url='http://127.0.0.1:11434', protocol='openai'),
        dict(id='down', name='离线网关', url='http://127.0.0.1:11435'),
        dict(id='broken', name='异常网关', url='http://127.0.0.1:11436'),
        dict(id='off', name='停用网关', url='http://127.0.0.1:11437', enabled=False),
    ])
    rows = asyncio.run(gb.discover_generic_gateways(hub.db))
    assert [row['id'] for row in rows] == ['ollama', 'down', 'broken']
    ok, down, broken = rows
    assert ok == dict(id='ollama', name='Ollama', url='http://127.0.0.1:11434/v1', protocol='openai',
                      ok=True, models=['llama3.1', 'qwen3'], model_count=2, error='', imported_count=0)
    assert not down['ok'] and down['models'] == [] and down['model_count'] == 0 and down['error']
    assert broken['error'] == '拉取模型列表失败：HTTP 500'
    assert '秘密' not in json.dumps(rows, ensure_ascii=False)
    assert not any('11437' in call['url'] for call in state['calls'])
    assert state['clients'] and all(kw['timeout'] <= 2 and kw['trust_env'] is False for kw in state['clients'])

    provider = asyncio.run(gb.import_gateway_provider(
        hub.db, hub.router, dict(source='local_gateway', gateway_id='ollama')))['provider']
    assert provider['source'] == 'local_gateway' and provider['base_url'] == 'http://127.0.0.1:11434/v1'
    assert provider['models'] == ['llama3.1', 'qwen3'] and provider['protocol'] == 'openai'
    assert provider['gateway_meta'] == dict(gateway_id='ollama', gateway_name='Ollama')
    assert provider['has_key'] and 'api_key' not in provider
    assert cp.get_custom_provider(hub.db, provider['id'])['api_key'] == 'local-no-auth'
    assert state['calls'][-1]['auth'] == 'Bearer local-no-auth'

    # 同一网关重复导入更新原渠道，允许改用用户提供的 Key。
    again = asyncio.run(gb.import_gateway_provider(hub.db, hub.router, dict(
        source='local_gateway', gateway_id='ollama', api_key='local-token', name='Ollama 鉴权')))['provider']
    assert again['id'] == provider['id'] and again['name'] == 'Ollama 鉴权'
    assert cp.get_custom_provider(hub.db, provider['id'])['api_key'] == 'local-token'
    state['models'] = ['llama3.1', 'qwen3', 'deepseek-r1']
    synced = asyncio.run(gb.sync_gateway_provider(hub.db, hub.router, provider['id']))['provider']
    assert synced['models'] == ['llama3.1', 'qwen3', 'deepseek-r1']
    assert state['calls'][-1]['auth'] == 'Bearer local-token'
    rows = asyncio.run(gb.discover_generic_gateways(hub.db))
    assert next(row for row in rows if row['id'] == 'ollama')['imported_count'] == 1

    with pytest.raises(ValueError):
        asyncio.run(gb.import_gateway_provider(hub.db, hub.router, dict(source='local_gateway', gateway_id='off')))
    with pytest.raises(ValueError):
        asyncio.run(gb.import_gateway_provider(hub.db, hub.router, dict(source='local_gateway', gateway_id='missing')))
    # 导入后网关进入受信任列表，未配置的其他回环端口仍被拒绝。
    assert cp.is_trusted_local_gateway_url('http://127.0.0.1:11434/v1')
    assert cp.validate_public_base_url('http://127.0.0.1:11434/v1') == 'http://127.0.0.1:11434/v1'
    with pytest.raises(ValueError):
        cp.validate_public_base_url('http://127.0.0.1:11438/v1')


def test_discover_gateways_includes_generic_and_plugin_config(hub, upstream):
    upstream.local_ports.add(11434)
    upstream.local_models = ['local-model', 'local-two']
    gb.save_local_gateways(hub.db, [dict(id='ollama', name='Ollama', url='http://127.0.0.1:11434')])
    data = public(asyncio.run(gb.discover_gateways(hub.db, force=True)), upstream)
    assert {'magpie', 'sub2api', 'generic', 'imported', 'gateway_bindings', 'plugin_config'} <= set(data)
    assert data['plugin_config']['sub2api_admin_user'] == 'htw'
    assert data['generic'] == [dict(id='ollama', name='Ollama', url='http://127.0.0.1:11434/v1',
                                    protocol='openai', ok=True, models=['local-model', 'local-two'],
                                    model_count=2, error='', imported_count=0)]
    asyncio.run(gb.import_gateway_provider(hub.db, hub.router,
                                          dict(source='local_gateway', gateway_id='ollama')))
    data = public(asyncio.run(gb.discover_gateways(hub.db, force=True)), upstream)
    assert data['generic'][0]['imported_count'] == 1

    cards = public(asyncio.run(gb.usage_gateways_snapshot(hub.db)), upstream)
    assert set(cards) == {'magpie', 'sub2api', 'generic'} and cards['generic'] == data['generic']

def test_self_hosted_provider_auto_exit_resolves_direct(hub, monkeypatch):
    """用户配置的自建域名与回环渠道在 auto 下默认直连，显式指定代理出口时才走代理。"""
    from modules import config as hub_config

    monkeypatch.setattr(gb, 'SELF_HOSTED_EXIT_HOSTS',
                        gb.SELF_HOSTED_EXIT_HOSTS | {'api.example.com', 'sub.example.com'})
    monkeypatch.setitem(hub_config.DEFAULT_EXITS, 'custom_proxy', {
        'id': 'custom_proxy', 'name': '测试代理', 'mode': 'http',
        'upstream_host': 'proxy.example.test', 'upstream_port': 8080,
    })
    assert gb.is_self_hosted_provider_url('https://api.example.com/v1')
    assert gb.is_self_hosted_provider_url('https://sub.example.com/v1')
    assert gb.is_self_hosted_provider_url('http://127.0.0.1:3430/v1')
    assert not gb.is_self_hosted_provider_url('https://api.openai.com/v1')
    provider = dict(
        id='custom_selfhost', name='自建渠道', protocol='openai', source='custom',
        base_url='https://api.example.com/v1', default_exit='direct',
        models=['m1'], default_model='m1',
    )
    detail = gb.resolve_exit_detail(hub.db, 'custom_selfhost', 'auto', provider=provider)
    assert detail == {'exit_id': 'direct', 'reason': 'self_hosted_direct'}
    # 原生引擎绑定自建渠道时同样走直连保护。
    bound = gb.resolve_exit_detail(hub.db, 'codex', 'auto', provider=provider)
    assert bound == {'exit_id': 'direct', 'reason': 'self_hosted_direct'}
    # 渠道显式配置了非直连默认出口时按配置生效。
    forced = dict(provider, default_exit='custom_proxy')
    assert gb.resolve_exit_detail(hub.db, 'custom_selfhost', 'auto', provider=forced) == {
        'exit_id': 'custom_proxy', 'reason': 'self_hosted_provider_exit'}
    # 普通外部渠道仍按原有默认直连 / 显式配置解析。
    external = dict(provider, base_url='https://api.third-party.example/v1', default_exit='')
    assert gb.resolve_exit_detail(hub.db, 'custom_external', 'auto', provider=external)['exit_id'] == 'direct'
