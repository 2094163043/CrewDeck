import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import custom_providers as cp
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture(autouse=True)
def _isolate_auth_env(monkeypatch):
    # 隔离宿主访问模式与密码环境变量，避免接口测试被强制登录拦截。
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')
    monkeypatch.delenv('HUB_AUTH_PASSWORD', raising=False)
    monkeypatch.delenv('HUB_AUTH_PASSWORD_HASH', raising=False)


def test_official_channel(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'test.db')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    async def specs(force=False):
        return [cp.build_dynamic_engine_spec(p) for p in cp.list_custom_providers(db)]
    monkeypatch.setattr(runner, 'inspect_engines_status', specs)
    client = TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000),
                        headers={'X-Real-IP': '100.127.255.255'})
    calls = []
    secret = 'test-only-official-credential'
    def upstream(req):
        assert req.url.host == 'api.openai.com' and req.url.scheme == 'https'
        calls.append(req.url.path)
        if req.headers['Authorization'] != 'Bearer ' + secret:
            return httpx.Response(401, text=req.headers['Authorization'])
        if req.url.path == '/v1/models':
            assert 'x-api-key' not in req.headers
            # 上游返回的 codex、-pro、deep-research、tts 等模型都必须原样透传，不再被本地关键词剔除。
            return httpx.Response(200, json={'data': [{'id': m} for m in (
                'gpt-4.1-mini', 'gpt-5.2-codex', 'gpt-5-pro', 'o4-deep-research', 'tts-1')]})
        assert req.url.path == '/v1/chat/completions' and json.loads(req.content)['model'] == 'gpt-4.1-mini'
        return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                              text='data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')
    transport = httpx.MockTransport(upstream)
    http_client = httpx.AsyncClient
    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **kwargs: http_client(transport=transport))
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *args, **kwargs: [])
    api = '/api/providers/openai-official'
    saved = client.post(api, json={'api_key': secret})
    assert saved.status_code == 200 and secret not in saved.text
    provider, = saved.json()['custom_providers']
    assert provider['models'] == ['gpt-4.1-mini', 'gpt-5-pro', 'gpt-5.2-codex', 'o4-deep-research', 'tts-1']
    assert cp.official_provider(db)['id'] == cp.OFFICIAL_ID
    assert db.get_setting(cp.CUSTOM_PROVIDERS_KEY) is None
    failed = client.post(api, json={'api_key': 'invalid-test-credential'})
    assert failed.status_code == 502 and 'invalid-test-credential' not in failed.text
    assert client.post(api, json={}).status_code == 200
    assert client.post(api, json={'base_url': 'https://example.com'}).status_code == 400
    for path, field in [('/api/custom-providers', 'id'), ('/api/custom-providers/fetch-models', 'provider_id')]:
        assert client.post(path, json={field: cp.OFFICIAL_ID, 'base_url': 'https://example.com'}).status_code == 400
    acc = StreamTurnAccumulator(cp.OFFICIAL_ID)
    rc, _ = asyncio.run(cp.run_openai_chat_agent_turn(cp.get_custom_provider(db, cp.OFFICIAL_ID), '', '',
                        '测试', str(tmp_path), 'plan', None, acc, lambda: None, lambda: False))
    assert rc == 0 and acc.content == 'OK' and calls == ['/v1/models'] * 3 + ['/v1/chat/completions']
    assert client.delete('/api/custom-providers/' + cp.OFFICIAL_ID).json()['custom_providers'] == []
    assert not cp.get_custom_provider(db, cp.OFFICIAL_ID)


def _responses_sse(*events):
    return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                          text=''.join(f'data: {json.dumps(event)}\n\n' for event in events))


def test_official_gpt62_responses_tool_round_trip(tmp_path, monkeypatch):
    (tmp_path / 'probe.txt').write_text('TAILAI_PROBE\n')
    requests = []
    reasoning = {'type': 'reasoning', 'id': 'rs_test', 'summary': [], 'encrypted_content': 'opaque'}
    call = {'type': 'function_call', 'id': 'fc_test', 'call_id': 'call_probe', 'name': 'read_file',
            'arguments': '{"path":"probe.txt","start_line":1,"end_line":1}', 'status': 'completed'}
    usage = {'input_tokens': 30, 'output_tokens': 12, 'output_tokens_details': {'reasoning_tokens': 8}}

    def upstream(req):
        assert str(req.url) == cp.OFFICIAL_BASE + '/responses'
        body = json.loads(req.content)
        requests.append(body)
        assert body['model'] == 'gpt-6.2-sol' and body['reasoning'] == {'effort': 'xhigh'}
        assert body['store'] is False and body['include'] == ['reasoning.encrypted_content']
        assert 'messages' not in body and 'reasoning_effort' not in body
        tools = {tool['name']: tool for tool in body['tools']}
        assert 'run_command' not in tools and 'write_file' not in tools
        assert tools['read_file']['type'] == 'function' and tools['read_file']['strict'] is False
        assert body['input'][0]['content'] == [{'type': 'input_text', 'text': '读取测试文件'}]
        if len(requests) == 1:
            return _responses_sse(
                {'type': 'response.output_item.added', 'output_index': 1, 'item': dict(call, arguments='')},
                {'type': 'response.function_call_arguments.delta', 'output_index': 1, 'delta': call['arguments']},
                {'type': 'response.output_item.done', 'output_index': 1, 'item': call},
                {'type': 'response.completed', 'response': {'output': [reasoning, call], 'usage': usage}},
            )
        assert len(requests) == 2
        assert body['input'][1:] == [reasoning, call, {'type': 'function_call_output', 'call_id': 'call_probe',
                                                       'output': '1: TAILAI_PROBE'}]
        return _responses_sse(
            {'type': 'response.output_text.delta', 'delta': '读取成功'},
            {'type': 'response.completed', 'response': {'output': [], 'usage': usage}},
        )

    http_client = httpx.AsyncClient
    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **kwargs: http_client(transport=httpx.MockTransport(upstream)))
    acc = StreamTurnAccumulator(cp.OFFICIAL_ID)
    provider = dict(id=cp.OFFICIAL_ID, protocol='openai', base_url=cp.OFFICIAL_BASE, api_key='test-only',
                    default_model='gpt-6.2-sol')
    rc, err = asyncio.run(cp.run_openai_chat_agent_turn(provider, '', 'xhigh', '读取测试文件', str(tmp_path),
                                                        'plan', None, acc, lambda: None, lambda: False))
    assert (rc, err) == (0, '') and acc.content == '读取成功'
    tool, = acc.tool_events
    assert tool['status'] == 'done' and tool['output'] == '1: TAILAI_PROBE'
    assert len(requests) == 2


def test_official_rejection_does_not_drop_tools(tmp_path, monkeypatch):
    secret = 'test-only-do-not-display'
    paths = []

    def upstream(req):
        paths.append(req.url.path)
        body = json.loads(req.content)
        assert body['tools'] and 'reasoning' not in body and 'reasoning_effort' not in body
        return httpx.Response(400, json={'error': {'message': f'reasoning and tools are not supported: {secret}'}})

    http_client = httpx.AsyncClient
    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **kwargs: http_client(transport=httpx.MockTransport(upstream)))
    provider = dict(id=cp.OFFICIAL_ID, protocol='openai', base_url=cp.OFFICIAL_BASE, api_key=secret)
    for model, path in [('gpt-6.2-sol', '/v1/responses'), ('gpt-4.1-mini', '/v1/chat/completions')]:
        acc = StreamTurnAccumulator(cp.OFFICIAL_ID)
        rc, err = asyncio.run(cp.run_openai_chat_agent_turn(provider, model, '', '测试', str(tmp_path),
                                                            'auto', None, acc, lambda: None, lambda: False))
        assert rc == 1 and 'HTTP 400' in err and '未降级为纯聊天' in err and secret not in err
        assert paths[-1:] == [path]
    assert paths == ['/v1/responses', '/v1/chat/completions']


def test_provider_presets_registry():
    from modules import provider_remote_quota as quota

    assert isinstance(cp.PROVIDER_PRESETS, tuple)
    ids = [p['id'] for p in cp.PROVIDER_PRESETS]
    assert ids == ['openai_official', 'deepseek', 'openrouter', 'moonshot', 'glm_cn', 'glm_intl',
                   'kimi_coding', 'air_outer', 'anthropic_official', 'one_api']
    fields = {'id', 'name', 'protocol', 'base_url', 'default_exit', 'remote_quota_preset', 'suggested_cli', 'hint'}
    assert all(fields <= set(p) and all(p[f] for f in fields - {'base_url', 'remote_quota_preset'})
               for p in cp.PROVIDER_PRESETS)
    by_id = {p['id']: p for p in cp.PROVIDER_PRESETS}
    assert by_id['glm_cn']['base_url'] == 'https://open.bigmodel.cn/api/anthropic'
    assert by_id['glm_intl']['base_url'] == 'https://api.z.ai/api/anthropic'
    assert by_id['kimi_coding']['base_url'] == 'https://api.kimi.com/coding'
    assert by_id['air_outer']['base_url'] == 'https://co.air-outer.com/v1'
    assert by_id['one_api']['remote_quota_preset'] == 'openai_billing'
    # OpenAI 协议预设只能建议 Codex/Pi，Claude Code 仅支持 Anthropic 协议。
    assert all(p['suggested_cli'] in ('codex', 'pi') for p in cp.PROVIDER_PRESETS if p['protocol'] == 'openai')
    # 预设引用的远端额度方案必须真实存在，避免前端选填后保存报错。
    known = {item['id'] for item in quota.REMOTE_QUOTA_PRESETS}
    assert {p['remote_quota_preset'] for p in cp.PROVIDER_PRESETS if p['remote_quota_preset']} <= known


def test_custom_provider_remote_quota_and_model_metadata(tmp_path, monkeypatch):
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *args, **kwargs: [])
    db = HubDatabase(tmp_path / 'test.db')
    secret = 'test-only-relay-secret'
    metadata = {'gpt-4.1-mini': {'context_window': 1047576, 'max_tokens': 32768,
                                 'in_per_1m': 0.4, 'cache_per_1m': 0.1, 'out_per_1m': 1.6}}
    saved = cp.upsert_custom_provider(db, '测试中转', 'https://relay.example.com/v1', secret,
                                      provider_id='relay', remote_quota={'enabled': True, 'preset': 'openai_billing'},
                                      model_metadata=metadata)
    assert saved['id'] == 'custom_relay' and saved['remote_quota']['preset'] == 'openai_billing'
    assert saved['remote_quota']['enabled'] is True and saved['model_metadata'] == metadata
    assert secret not in json.dumps(saved, ensure_ascii=False)

    # 未传参数时保留已有远端额度与元数据。
    kept = cp.upsert_custom_provider(db, '测试中转', 'https://relay.example.com/v1', '', provider_id='relay')
    assert kept['remote_quota']['preset'] == 'openai_billing' and kept['model_metadata'] == metadata
    # 显式禁用必须保留，用于压过 Air Outer 的默认自动识别。
    disabled = cp.upsert_custom_provider(db, '测试中转', 'https://relay.example.com/v1', '', provider_id='relay',
                                         remote_quota={'enabled': False})
    assert disabled['remote_quota'] == {'enabled': False} and disabled['model_metadata'] == metadata
    # 传 None 清空两项配置。
    cleared = cp.upsert_custom_provider(db, '测试中转', 'https://relay.example.com/v1', '', provider_id='relay',
                                        remote_quota=None, model_metadata=None)
    assert 'remote_quota' not in cleared and 'model_metadata' not in cleared
    listed, = cp.list_custom_providers(db)
    assert 'remote_quota' not in listed and 'model_metadata' not in listed
    assert secret not in json.dumps(cp.get_custom_provider(db, 'custom_relay', include_secret=False), ensure_ascii=False)


def test_official_remote_quota_save_keep_and_clear(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'test.db')
    router = LocalExitProxyRouter(port=0)

    async def models(*args, **kwargs):
        return ['gpt-4.1-mini', 'tts-1']

    monkeypatch.setattr(cp, 'fetch_remote_models', models)
    disabled = {'enabled': False, 'auto': False, 'preset': '', 'label': ''}

    def configure(**kwargs):
        # 未传 api_key 时沿用已保存的密钥，只验证额度字段的保存行为。
        asyncio.run(cp.configure_official(db, router, 'test-only-official-key', **kwargs))

    configure()
    official = cp.official_provider(db)
    assert official['remote_quota_config'] is None and official['remote_quota_effective'] == disabled
    assert 'remote_quota' not in official

    # 显式配置经规范化后保存，生效描述不再标记为自动识别。
    configure(remote_quota={'enabled': True, 'preset': 'air_outer'})
    official = cp.official_provider(db)
    config = official['remote_quota_config']
    assert config['enabled'] is True and config['preset'] == 'air_outer'
    assert official['remote_quota_effective'] == {
        'enabled': True, 'auto': False, 'preset': 'air_outer', 'label': 'Air Outer'}
    listed, = cp.list_custom_providers(db)
    assert listed['id'] == cp.OFFICIAL_ID
    assert listed['remote_quota_config'] == config
    assert listed['remote_quota_effective'] == official['remote_quota_effective']
    assert 'test-only-official-key' not in json.dumps(official, ensure_ascii=False)

    # 未传 remote_quota 时必须保留已有配置。
    configure()
    assert cp.official_provider(db)['remote_quota_config']['preset'] == 'air_outer'
    assert cp.official_provider(db)['remote_quota_effective']['enabled'] is True

    # 显式传 None 表示清除配置。
    configure(remote_quota=None)
    official = cp.official_provider(db)
    assert official['remote_quota_config'] is None and official['remote_quota_effective'] == disabled
    assert 'remote_quota' not in db.get_setting(cp.OFFICIAL_SETTING)


def test_list_custom_providers_remote_quota_effective_air_outer(tmp_path, monkeypatch):
    # 域名离线解析，避免用例依赖真实 DNS。
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *args, **kwargs: [])
    db = HubDatabase(tmp_path / 'test.db')
    saved = cp.upsert_custom_provider(db, 'Air Outer 渠道', 'https://co.air-outer.com/v1',
                                      'test-only-air-outer-key', provider_id='air_outer_auto')
    # 未保存显式配置时，按 base_url 自动识别为 Air Outer。
    assert saved['remote_quota_config'] is None
    assert saved['remote_quota_effective'] == {
        'enabled': True, 'auto': True, 'preset': 'air_outer', 'label': 'Air Outer'}
    assert 'remote_quota' not in saved

    # 显式禁用必须保留，用于压过 Air Outer 的自动识别。
    cp.upsert_custom_provider(db, 'Air Outer 渠道', 'https://co.air-outer.com/v1', '', provider_id='air_outer_auto',
                              remote_quota={'enabled': False})
    listed, = cp.list_custom_providers(db)
    assert listed['remote_quota_config'] == {'enabled': False}
    assert listed['remote_quota_effective'] == {
        'enabled': False, 'auto': False, 'preset': '', 'label': ''}


def test_fetch_remote_models_with_meta(tmp_path, monkeypatch):
    payload = {'data': [
        {'id': 'openai/gpt-4.1', 'context_length': 1047576, 'max_completion_tokens': 32768,
         'pricing': {'prompt': '0.000002', 'completion': '0.000008'}},
        {'id': 'vendor/ctx', 'context_window': '128000', 'max_output_tokens': 16384,
         'pricing': {'prompt': '0.0000005', 'completion': '0.0000015', 'input_cache_read': '0.0000001'}},
        {'id': 'vendor/broken', 'context_length': -1, 'max_tokens': 'NaN',
         'pricing': {'prompt': '-1', 'completion': 'inf'}},
        {'id': 'vendor/plain'},
        'vendor/plain-string',
    ]}

    def upstream(req):
        assert req.url.host == 'relay.example.com'
        return httpx.Response(200, json=payload)

    http_client = httpx.AsyncClient
    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **kwargs: http_client(transport=httpx.MockTransport(upstream)))
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *args, **kwargs: [])
    router = LocalExitProxyRouter(port=0)
    models, meta = asyncio.run(cp.fetch_remote_models_with_meta(
        'https://relay.example.com/v1', 'test-only-model-key', router))
    expected = ['openai/gpt-4.1', 'vendor/ctx', 'vendor/broken', 'vendor/plain', 'vendor/plain-string']
    assert models == expected
    assert meta['openai/gpt-4.1'] == {'context_window': 1047576, 'max_tokens': 32768,
                                      'in_per_1m': 2.0, 'out_per_1m': 8.0}
    assert meta['vendor/ctx'] == {'context_window': 128000, 'max_tokens': 16384,
                                  'in_per_1m': 0.5, 'out_per_1m': 1.5, 'cache_per_1m': 0.1}
    assert 'vendor/broken' not in meta and 'vendor/plain' not in meta
    # 原有函数签名与行为保持不变。
    assert asyncio.run(cp.fetch_remote_models('https://relay.example.com/v1', 'test-only-model-key', router)) == expected


def test_trusted_local_gateway_dynamic_extension(monkeypatch):
    monkeypatch.delenv('HUB_LOCAL_GATEWAYS', raising=False)
    cp.set_trusted_local_gateway_urls(())
    try:
        assert cp.get_trusted_local_gateway_netlocs() == ('127.0.0.1:3425', '127.0.0.1:3430', '127.0.0.1:8080')
        assert (cp.is_trusted_local_gateway_url('http://127.0.0.1:3425')
                and cp.is_trusted_local_gateway_url('http://127.0.0.1:3430')
                and cp.is_trusted_local_gateway_url('http://127.0.0.1:8080/v1'))
        assert not cp.is_trusted_local_gateway_url('http://127.0.0.1:39090/v1')

        registered = cp.set_trusted_local_gateway_urls([
            'http://127.0.0.1:39090', '127.0.0.1:39091/v1', 'http://127.0.0.1:18788',
            'http://localhost:39092', 'http://[::1]:39093', 'https://127.0.0.1:39094', 'http://10.0.0.1:39095'])
        assert registered == ('127.0.0.1:39090', '127.0.0.1:39091')
        assert cp.is_trusted_local_gateway_url('http://127.0.0.1:39090/v1')
        assert cp.validate_public_base_url('http://127.0.0.1:39091/v1') == 'http://127.0.0.1:39091/v1'
        for url in ('http://127.0.0.1:18788', 'http://localhost:39090', 'http://[::1]:39090',
                    'http://127.0.0.1:39090/admin', 'http://127.0.0.1:39090?redirect=1',
                    'ignored@127.0.0.1:39090', 'http://10.0.0.1:39090', 'http://127.0.0.1:22'):
            assert not cp.is_trusted_local_gateway_url(url)

        # 环境变量支持逗号/空白分隔，敏感管理端口仍被排除。
        monkeypatch.setenv('HUB_LOCAL_GATEWAYS', 'http://127.0.0.1:39096, http://127.0.0.1:18880')
        assert cp.is_trusted_local_gateway_url('http://127.0.0.1:39096/v1')
        assert not cp.is_trusted_local_gateway_url('http://127.0.0.1:18880')
        # 与 gateway_bridge 一致：兼容 JSON 数组与 name=url 写法。
        monkeypatch.setenv('HUB_LOCAL_GATEWAYS', json.dumps([
            {'name': 'Ollama', 'url': 'http://127.0.0.1:39097/v1'}, 'ollama=http://127.0.0.1:39098/v1']))
        assert cp.is_trusted_local_gateway_url('http://127.0.0.1:39097/v1')
        assert cp.is_trusted_local_gateway_url('http://127.0.0.1:39098/v1')
        monkeypatch.setenv('HUB_LOCAL_GATEWAYS', 'ollama=http://127.0.0.1:39099/v1,http://127.0.0.1:18881')
        assert cp.is_trusted_local_gateway_url('http://127.0.0.1:39099/v1')
        assert not cp.is_trusted_local_gateway_url('http://127.0.0.1:18881')
    finally:
        cp.set_trusted_local_gateway_urls(())


def test_upsert_accepts_dynamic_exit(tmp_path, monkeypatch):
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *args, **kwargs: [])
    monkeypatch.setenv('HUB_EXITS_JSON', json.dumps({'custom_sg': {'mode': 'direct'}}))
    db = HubDatabase(tmp_path / 'test.db')
    saved = cp.upsert_custom_provider(db, '动态出口', 'https://relay.example.com/v1', 'test-only-exit-key',
                                      default_exit='custom_sg')
    assert saved['default_exit'] == 'custom_sg'
    fallback = cp.upsert_custom_provider(db, '动态出口', 'https://relay.example.com/v1', '', provider_id=saved['id'],
                                         default_exit='missing')
    assert fallback['default_exit'] == cp.get_default_direct_exit_id() == 'oracle_sg'
