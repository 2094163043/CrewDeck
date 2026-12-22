"""验证通用化部署配置的 HTTP 契约：出口、模型元数据、本机网关与工作台定制。"""
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli, custom_providers as cp
from modules import gateway_bridge as gb, pi_model_catalog as pmc, pty_manager
from modules import provider_remote_quota, slash_commands, subagent_harness
from modules import telemetry_core, usage_core, workbench_ops
from modules.db import HubDatabase
from modules.config import DEFAULT_WORKSPACES
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app

BOOTSTRAP_FIELDS = {
    'remote_quota_presets', 'provider_presets', 'local_title_models', 'model_metadata_overrides',
    'model_pricing', 'local_gateways', 'gateway_plugin_config', 'custom_exits', 'admin_panel_url',
    'workbench_customization',
}


@pytest.fixture
def hub(tmp_path, monkeypatch):
    home = tmp_path / 'default'
    home.mkdir()
    monkeypatch.setattr(cli, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'DATA_DIR', tmp_path)
    monkeypatch.delenv('TAILAI_ENGINE_ACCOUNTS', raising=False)
    for key in ('HUB_PANEL_URL', 'HUB_PANEL_HOST', 'HUB_MAGPIE_URL', 'HUB_MAGPIE_PUBLIC_URL',
                'HUB_SUB2API_LOCAL_URL', 'HUB_SUB2API_PUBLIC_URL', 'HUB_SUB2API_ADMIN_USER',
                'HUB_LOCAL_GATEWAYS', 'HUB_EXITS_JSON', 'HUB_UPSTREAM_PROXY'):
        monkeypatch.delenv(key, raising=False)
    # 隔离进程级受信任本机网关登记，避免测试之间互相污染。
    monkeypatch.setattr(cp, '_trusted_local_gateway_netlocs', (), raising=False)
    db = HubDatabase(tmp_path / 'hub.db')
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    try:
        yield SimpleNamespace(db=db, router=router, runner=runner, home=home, root=tmp_path)
    finally:
        # 清理进程级全局运行时状态，避免热生效配置跨文件污染后续用例。
        slash_commands.set_extra_skill_dirs({})
        pty_manager.set_extra_auth_domains([])
        subagent_harness.set_custom_subagent_aliases({})
        telemetry_core.set_model_pricing_overrides({})
        pmc.set_model_capability_overrides({})
        db.close()


@pytest.fixture
def client(hub, monkeypatch):
    # 额度与出口探测不属于本文件验证范围，统一打桩保持零外部请求。
    monkeypatch.setattr(hub.runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(hub.router, 'list_exits_with_status', AsyncMock(return_value=[]))
    app = build_api_app(hub.db, hub.router, hub.runner)
    headers = {'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}
    with TestClient(app, headers=headers, client=('127.0.0.1', 50001)) as c:
        yield c


def test_bootstrap_exposes_generalization_fields(client):
    res = client.get('/api/bootstrap')
    assert res.status_code == 200
    data = res.json()
    assert BOOTSTRAP_FIELDS <= set(data)
    assert data['remote_quota_presets'][0]['id'] == 'air_outer'
    assert data['provider_presets'][0]['id'] == 'openai_official'
    assert data['model_metadata_overrides'] == {} and data['custom_exits'] == {}
    assert data['local_gateways'] == [] and isinstance(data['local_title_models'], list)
    assert data['gateway_plugin_config']['panel_url']
    assert data['gateway_plugin_config']['magpie_public_url'] == gb.MAGPIE_PUBLIC
    assert data['admin_panel_url'] == data['workbench_customization']['admin_panel_url']


def test_magpie_public_url_route_config_and_validation(client, hub):
    """网关配置接口暴露 Magpie 公网地址，并拒绝内网/回环地址。"""
    config = client.get('/api/settings/local-gateways').json()['gateway_plugin_config']
    assert config['magpie_public_url'] == gb.MAGPIE_PUBLIC == 'https://magpie.example.com/v1'
    res = client.post('/api/settings/local-gateways', json=dict(
        gateway_plugin_config=dict(magpie_public_url='https://magpie.example.com/v1')))
    assert res.status_code == 200
    assert res.json()['gateway_plugin_config']['magpie_public_url'] == 'https://magpie.example.com/v1'
    assert gb.get_gateway_plugin_config(hub.db)['magpie_public_url'] == 'https://magpie.example.com/v1'
    for url in ('http://127.0.0.1:3430/v1', 'https://localhost:3430/v1', 'https://10.0.0.1/v1',
                'https://192.168.1.2/v1', 'https://[::1]:3430/v1', 'https://magpie.local/v1'):
        res = client.post('/api/settings/local-gateways', json=dict(
            gateway_plugin_config=dict(magpie_public_url=url)))
        assert res.status_code == 400
    assert gb.get_gateway_plugin_config(hub.db)['magpie_public_url'] == 'https://magpie.example.com/v1'


def test_custom_provider_remote_quota_and_model_metadata(client, monkeypatch):
    created = client.post('/api/custom-providers', json=dict(
        name='额度渠道', base_url='https://8.8.8.8/v1', api_key='sk-plain-secret',
        models=['quota-model'],
        remote_quota=dict(enabled=True, preset='openrouter'),
        model_metadata={'quota-model': dict(context_window=64000, in_per_1m=.5)},
    ))
    assert created.status_code == 200
    provider = created.json()['provider']
    assert provider['remote_quota']['preset'] == 'openrouter'
    assert provider['model_metadata']['quota-model'] == dict(context_window=64000, in_per_1m=.5)
    assert 'sk-plain-secret' not in created.text

    async def ok(provider, exit_router):
        assert provider['id'] == created.json()['provider']['id']
        return dict(ok=True, preset='openrouter', remaining=9.0, updated_at=1.0)

    monkeypatch.setattr(provider_remote_quota, 'test_remote_quota', ok)
    res = client.post('/api/custom-providers/test-remote-quota', json={'provider_id': provider['id']})
    assert res.status_code == 200 and res.json()['remote_quota']['ok'] is True
    assert 'sk-plain-secret' not in res.text

    async def fail(provider, exit_router):
        return dict(ok=False, preset='openrouter', error='余额接口拒绝')

    monkeypatch.setattr(provider_remote_quota, 'test_remote_quota', fail)
    res = client.post('/api/custom-providers/test-remote-quota', json={'provider_id': provider['id']})
    assert res.status_code == 400 and res.json()['ok'] is False
    assert 'sk-plain-secret' not in res.text


def test_test_remote_quota_auto_detects_air_outer(client, hub, monkeypatch):
    """仅传 provider_id 时，Air Outer 渠道依赖自动识别发起只读查询。"""
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *args, **kwargs: [])
    secret = 'test-only-air-outer-secret'
    provider = cp.upsert_custom_provider(hub.db, 'Air Outer 渠道', 'https://co.air-outer.com/v1', secret,
                                         provider_id='air_outer_auto')
    assert 'remote_quota' not in provider

    requests = []

    def upstream(req):
        requests.append(req)
        assert req.method == 'GET' and str(req.url) == provider_remote_quota.AIR_OUTER_COST_URL
        assert req.headers['authorization'] == 'Bearer ' + secret
        return httpx.Response(200, json={'data': {'usage_summary': {
            'total': 100.0, 'used': 25.0, 'cost_currency': 'USD',
            'period_key': 'total', 'unlimited': False}}})

    real_client = httpx.AsyncClient

    def mock_client(**kwargs):
        # 出口代理参数在内存传输下无意义，仅保留其余客户端参数。
        kwargs.pop('proxy', None)
        return real_client(transport=httpx.MockTransport(upstream), **kwargs)

    monkeypatch.setattr(provider_remote_quota.httpx, 'AsyncClient', mock_client)
    res = client.post('/api/custom-providers/test-remote-quota', json={'provider_id': provider['id']})
    assert res.status_code == 200
    body = res.json()
    assert body['ok'] is True and body['remote_quota']['ok'] is True
    assert body['remote_quota']['period_label'] == '累计'
    assert body['remote_quota']['remaining_text'] == '$75'
    assert len(requests) == 1 and secret not in res.text


def test_test_remote_quota_rejects_channel_without_config(client, hub):
    """既无显式配置也无法自动识别的渠道直接返回 400，而不是空跑查询。"""
    secret = 'test-only-ordinary-secret'
    provider = cp.upsert_custom_provider(hub.db, '普通渠道', 'https://8.8.8.8/v1', secret,
                                         provider_id='ordinary')
    res = client.post('/api/custom-providers/test-remote-quota', json={'provider_id': provider['id']})
    assert res.status_code == 400
    body = res.json()
    assert body['ok'] is False
    assert body['remote_quota']['ok'] is False
    assert body['remote_quota']['error'] == '该渠道尚未配置远端余额查询'
    assert secret not in res.text


def test_usage_summary_keeps_remote_quota_config_without_snapshot(client, hub, monkeypatch):
    """有显式配置但未拉到实时快照时，配置只留在 remote_quota_config。"""
    secret = 'test-only-explicit-quota-secret'
    provider = cp.upsert_custom_provider(hub.db, '显式额度渠道', 'https://8.8.8.8/v1', secret,
                                         provider_id='explicit_quota',
                                         remote_quota={'enabled': True, 'preset': 'openrouter'})
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', AsyncMock(return_value=[]))
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas',
                        AsyncMock(return_value={}))

    res = client.get('/api/usage/summary')
    assert res.status_code == 200
    row = next(item for item in res.json()['custom_providers'] if item['id'] == provider['id'])
    config = row['remote_quota_config']
    assert config['enabled'] is True and config['preset'] == 'openrouter'
    # 无实时快照时 remote_quota 不能再保留未带 ok 的配置对象。
    remote = row.get('remote_quota')
    assert remote is None or remote.get('ok') is not None
    assert 'preset' not in (remote or {})
    assert row['remote_quota_effective'] == {
        'enabled': True, 'auto': False, 'preset': 'openrouter', 'label': 'OpenRouter'}
    assert secret not in res.text


def test_openai_official_route_passes_remote_quota(client, hub, monkeypatch):
    """官方入口透传 remote_quota：保存、未传保留、传 None 清除。"""
    async def models(*args, **kwargs):
        return ['gpt-4.1-mini']

    monkeypatch.setattr(cp, 'fetch_remote_models', models)
    api = '/api/providers/openai-official'
    saved = client.post(api, json={'api_key': 'test-only-official-secret',
                                   'remote_quota': {'enabled': True, 'preset': 'air_outer'}})
    assert saved.status_code == 200, saved.text
    provider = next(item for item in saved.json()['custom_providers'] if item['id'] == cp.OFFICIAL_ID)
    assert provider['remote_quota_config']['preset'] == 'air_outer'
    assert provider['remote_quota_effective'] == {
        'enabled': True, 'auto': False, 'preset': 'air_outer', 'label': 'Air Outer'}
    assert 'test-only-official-secret' not in saved.text

    # 未带 remote_quota 字段的保存不得清空已有配置。
    kept = client.post(api, json={'api_key': ''})
    assert kept.status_code == 200, kept.text
    assert cp.official_provider(hub.db)['remote_quota_config']['preset'] == 'air_outer'

    # 显式传 None 时清除配置并同步清空生效描述。
    cleared = client.post(api, json={'remote_quota': None})
    assert cleared.status_code == 200, cleared.text
    provider = next(item for item in cleared.json()['custom_providers'] if item['id'] == cp.OFFICIAL_ID)
    assert provider['remote_quota_config'] is None
    assert provider['remote_quota_effective']['enabled'] is False
    assert 'remote_quota' not in provider


def test_custom_exit_hot_reload_and_delete(client, hub):
    data = client.get('/api/settings/exits').json()
    assert data['default_direct_exit'] == 'oracle_sg' and data['custom_exits'] == {}

    res = client.post('/api/settings/exits', json=dict(
        id='corp_http', name='公司 HTTP 出口', mode='http',
        upstream_host='127.0.0.1', upstream_port=18080))
    assert res.status_code == 200
    assert hub.router.exits['corp_http']['mode'] == 'http'
    assert hub.router.exits['corp_http']['upstream_port'] == 18080
    assert res.json()['custom_exits']['corp_http']['mode'] == 'http'

    res = client.delete('/api/settings/exits/corp_http')
    assert res.status_code == 200
    assert 'corp_http' not in hub.router.exits and res.json()['custom_exits'] == {}
    assert client.delete('/api/settings/exits/oracle_sg').status_code == 400

    # 保留字 auto 不可作为自定义出口保存。
    res = client.post('/api/settings/exits', json=dict(id='auto', mode='direct'))
    assert res.status_code == 400 and 'auto' in res.json()['detail']
    res = client.post('/api/settings/exits', json={'custom_exits': {'auto': {'mode': 'direct'}}})
    assert res.status_code == 400 and 'auto' in res.json()['detail']
    # 默认直连出口 oracle_sg 仅支持 direct 模式，不可被覆盖成代理出口。
    res = client.post('/api/settings/exits', json=dict(
        id='oracle_sg', name='甲骨文新加坡直出', mode='socks5',
        upstream_host='127.0.0.1', upstream_port=1080))
    assert res.status_code == 400 and '仅支持 direct' in res.json()['detail']
    assert hub.router.exits['oracle_sg']['mode'] == 'direct'


def test_model_metadata_hot_reload(client, hub, monkeypatch):
    # 先让内置目录收录该模型，验证覆盖值优先且删除后回落到原值。
    monkeypatch.setattr(usage_core, 'MODEL_CONTEXT_WINDOWS', {'codex': {'general-model': 32000}})
    res = client.post('/api/settings/model-metadata', json=dict(
        model_id='general-model', context_window=64000,
        in_per_1m=1.25, cache_per_1m=.25, out_per_1m=5.0))
    assert res.status_code == 200
    body = res.json()
    assert body['overrides']['general-model']['context_window'] == 64000
    assert body['context_windows']['models']['codex']['general-model'] == dict(tokens=64000, source='override')
    rates = telemetry_core.resolve_model_rates('codex', 'general-model')
    assert (rates['source'], rates['in_per_1m'], rates['out_per_1m']) == ('override', 1.25, 5.0)
    assert pmc.build_pi_model_entry('general-model', 'openai-completions')['contextWindow'] == 64000

    res = client.delete('/api/settings/model-metadata/general-model')
    assert res.status_code == 200
    body = res.json()
    assert body['overrides'] == {}
    assert body['context_windows']['models']['codex']['general-model'] == dict(tokens=32000, source='configured')
    assert telemetry_core.resolve_model_rates('codex', 'general-model')['source'] == 'none'
    assert 'contextWindow' not in pmc.build_pi_model_entry('general-model', 'openai-completions')


def test_model_pricing_synced_across_routes(client, hub):
    """bootstrap 与 model-metadata 必须回传同一份实时有效单价表。"""
    baseline = client.get('/api/bootstrap').json()['model_pricing']
    assert baseline['gpt-5.4'] == list(telemetry_core.MODEL_PRICING_PER_1M['gpt-5.4'])
    # 所有条目均为小写模型 ID 对应的三元非负浮点费率。
    assert all(key == key.lower() for key in baseline)
    assert all(len(rates) == 3 and all(isinstance(n, float) and n >= 0 for n in rates)
               for rates in baseline.values())

    # 自定义渠道上报的上游单价覆盖内置值，并补充内置表没有的模型。
    created = client.post('/api/custom-providers', json=dict(
        name='上游单价渠道', base_url='https://8.8.8.8/v1', api_key='sk-test-upstream-price',
        models=['gpt-5.4', 'upstream-only-model'],
        model_metadata={
            'gpt-5.4': dict(in_per_1m=9.5, cache_per_1m=.95, out_per_1m=95.0),
            'upstream-only-model': dict(in_per_1m=1.0, cache_per_1m=.1, out_per_1m=2.0),
        },
    ))
    assert created.status_code == 200
    upstream = client.get('/api/settings/model-metadata').json()['model_pricing']
    assert upstream['gpt-5.4'] == [9.5, .95, 95.0]
    assert upstream['upstream-only-model'] == [1.0, .1, 2.0]
    assert client.get('/api/bootstrap').json()['model_pricing'] == upstream

    # 用户覆盖单价优先级最高，保存响应与 bootstrap 均立即生效。
    saved = client.post('/api/settings/model-metadata', json=dict(
        model_id='gpt-5.4', in_per_1m=1.25, cache_per_1m=.25, out_per_1m=5.0))
    assert saved.status_code == 200
    assert saved.json()['model_pricing']['gpt-5.4'] == [1.25, .25, 5.0]
    assert client.get('/api/bootstrap').json()['model_pricing']['gpt-5.4'] == [1.25, .25, 5.0]

    # 删除覆盖后回落到自定义渠道上游单价，而不是内置值。
    deleted = client.delete('/api/settings/model-metadata/gpt-5.4')
    assert deleted.status_code == 200
    assert deleted.json()['model_pricing']['gpt-5.4'] == [9.5, .95, 95.0]
    assert client.get('/api/settings/model-metadata').json()['model_pricing']['gpt-5.4'] \
        == [9.5, .95, 95.0]
    assert client.get('/api/bootstrap').json()['model_pricing']['gpt-5.4'] == [9.5, .95, 95.0]


def test_local_gateways_save_and_reject_non_loopback(client, hub):
    res = client.post('/api/settings/local-gateways', json=dict(
        local_gateways=[dict(id='ollama', name='Ollama', url='http://127.0.0.1:11434')],
        gateway_plugin_config={'panel_url': 'http://127.0.0.1:19888'}))
    assert res.status_code == 200
    body = res.json()
    assert body['local_gateways'][0]['url'] == 'http://127.0.0.1:11434/v1'
    assert gb.list_local_gateways(hub.db) == body['local_gateways']
    assert gb.get_gateway_plugin_config(hub.db)['panel_url'] == 'http://127.0.0.1:19888'
    assert body['gateway_plugin_config']['panel_url'] == 'http://127.0.0.1:19888'

    res = client.post('/api/settings/local-gateways', json=dict(
        local_gateways=[dict(id='remote', url='http://10.0.0.5:8000')]))
    assert res.status_code == 400
    assert [row['id'] for row in gb.list_local_gateways(hub.db)] == ['ollama']


def test_workspace_rule_lock_toggle(client, tmp_path, monkeypatch):
    root, home = tmp_path / 'ws-root', tmp_path / 'ws-home'
    ws = root / 'demo'
    ws.mkdir(parents=True)
    home.mkdir()
    monkeypatch.setattr(workbench_ops, 'WORKSPACES_ROOT', root)
    monkeypatch.setattr(workbench_ops, 'HOME_DIR', home)
    marker = ws / workbench_ops.RULE_LOCK_MARKER

    res = client.post('/api/workspaces/rule-lock', json=dict(workspace_dir=str(ws), locked=True))
    assert res.status_code == 200 and res.json()['workspace']['rule_locked'] is True
    assert marker.is_file()

    res = client.post('/api/workspaces/rule-lock', json=dict(workspace_dir=str(ws), locked=False))
    assert res.status_code == 200 and res.json()['workspace']['rule_locked'] is False
    assert not marker.exists()


def test_workbench_customization_partial_update(client, hub):
    res = client.post('/api/settings/workbench-customization', json=dict(
        translate_mode='google', translate_provider='oracle_sg', translate_model='gpt-translate',
        translate_exit='oracle_sg', admin_panel_url='https://panel.example.test/',
        extra_skill_dirs={'demo_skills': 'skills/demo'},
        extra_auth_domains=['Example.TEST'],
        subagent_aliases={'Fast': 'codex'},
        custom_pty_logins=[dict(id='ops', label='运维', cmd='bash -l', exit_id='oracle_sg')],
    ))
    assert res.status_code == 200
    data = res.json()['workbench_customization']
    assert (data['translate_mode'], data['translate_provider'], data['translate_model']) == (
        'google', 'oracle_sg', 'gpt-translate')
    assert data['admin_panel_url'] == 'https://panel.example.test/'
    assert data['extra_skill_dirs']['demo_skills'] == 'skills/demo'
    assert data['extra_auth_domains'] == ['example.test']
    assert data['subagent_aliases'] == {'fast': 'codex'}
    assert data['custom_pty_logins'][0]['id'] == 'ops'
    # 三个扩展项均已热生效到对应运行时。
    assert slash_commands.get_extra_skill_dirs()['demo_skills'] == 'skills/demo'
    assert 'example.test' in pty_manager.get_extra_auth_domains()
    assert subagent_harness.get_custom_subagent_aliases()['fast'] == 'codex'

    # 局部更新只改提交字段，且空串表示隐藏管理工作台入口。
    res = client.post('/api/settings/workbench-customization', json={'admin_panel_url': ''})
    assert res.status_code == 200
    data = res.json()['workbench_customization']
    assert res.json()['admin_panel_url'] == ''
    assert data['translate_mode'] == 'google' and data['extra_auth_domains'] == ['example.test']
    assert client.get('/api/bootstrap').json()['admin_panel_url'] == ''


def test_usage_summary_generic_gateway_uses_imported_local_gateway(client, hub, monkeypatch):
    gb.save_local_gateways(hub.db, [dict(id='ollama', name='Ollama', url='http://127.0.0.1:11434')])
    cp.upsert_custom_provider(hub.db, 'Ollama 导入', 'http://127.0.0.1:11434/v1', 'local-no-auth',
                              source='local_gateway', gateway_meta={'gateway_id': 'ollama'})
    assert hub.db.get_setting('ui_prefs') is None  # 默认不展示本机网关
    monkeypatch.setattr(gb, 'usage_gateways_snapshot', AsyncMock(return_value={
        'generic': [dict(id='ollama', name='Ollama', url='http://127.0.0.1:11434/v1', ok=True),
                    dict(id='other', name='其他', url='http://127.0.0.1:11500/v1', ok=True)],
        'magpie': dict(ok=True),
    }))
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', AsyncMock(return_value=[]))
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas', AsyncMock(return_value={}))

    res = client.get('/api/usage/summary')
    assert res.status_code == 200
    gateways = res.json()['gateways']
    # 只保留已导入的通用网关条目，且导入数实时回填，不返回未导入来源。
    assert [row['id'] for row in gateways['generic']] == ['ollama']
    assert gateways['generic'][0]['imported_count'] == 1
    assert 'magpie' not in gateways
    assert json.dumps(gateways, ensure_ascii=False).count('imported_count') == 1


def test_merge_workspaces_keeps_legacy_entries_without_id(client, hub, tmp_path):
    # 线上旧接口与历史测试会写入无 id 的自定义工作区，必须完整保留且不影响默认项。
    plain = tmp_path / 'legacy-plain'
    named = tmp_path / 'legacy-named'
    plain.mkdir()
    named.mkdir()
    hub.db.set_setting('custom_workspaces', [
        {'path': str(plain)},
        {'name': '示例工作区', 'path': str(named)},
    ])

    data = client.get('/api/bootstrap').json()
    workspaces = {row['path']: row for row in data['workspaces']}
    assert str(plain) in workspaces and str(named) in workspaces
    assert workspaces[str(plain)]['name'] == plain.name
    assert workspaces[str(named)]['name'] == '示例工作区'
    assert {row['id'] for row in DEFAULT_WORKSPACES} <= {row.get('id') for row in data['workspaces']}
