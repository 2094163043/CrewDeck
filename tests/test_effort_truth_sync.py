"""思考深度单一数据源、校验升档、DeepSeek ACP 子代理与运行时压档回传专项测试。"""
import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli
from modules import codex_server, custom_providers as cp, engine_accounts as ea
from modules import gateway_bridge as gb, pi_model_catalog as pmc, subagent_harness as harness
from modules import workbuddy_models as wb
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import _slim_subagent_run, build_api_app
from modules.pi_rpc_server import close_pi_pool, run_pi_rpc_server
from modules.turn_control import TurnControl


def _use_fixture_catalog(tmp_path, monkeypatch):
    """用临时目录复刻 pi-ai 目录契约，避免测试依赖本机 Node 安装。"""
    directory = tmp_path / 'pi-models'
    directory.mkdir()
    base = {'off': None, 'minimal': None, 'low': 'low', 'medium': 'medium', 'high': 'high'}
    payload = {'provider': 'google-ai-ultra', 'api': 'google-generative-ai', 'models': {
        'gemini-4-carbon': {'reasoning': True, 'thinkingLevelMap': base},
        'gemini-4-neon': {'reasoning': True, 'thinkingLevelMap': {**base, 'xhigh': 'xhigh'}},
        'gemini-3.5-flash-lite': {'reasoning': True, 'thinkingLevelMap': {**base, 'minimal': 'minimal'}},
    }}
    (directory / 'google.json').write_text(json.dumps(payload), encoding='utf-8')
    monkeypatch.setattr(pmc, 'PI_AI_MODELS_DIR', directory)


def test_droid_legacy_effort_uses_selected_bound_model(monkeypatch):
    row = {'model': 'default-model', 'models': ['default-model', 'second-model'], 'protocol': 'openai'}
    monkeypatch.setattr(gb, 'bindings', lambda db: {'droid': {'team': row}})
    monkeypatch.setattr(gb, 'gateway_model_efforts', lambda engine, model, protocol: [model])
    for selection in ('second-model', 'custom:TailAI-Gateway-1'):
        assert harness.resolve_model_efforts('droid', selection, db=object(), account='team') == ['second-model']


def test_pi_model_efforts_aligns_with_pi_ai_catalog_and_overrides(tmp_path, monkeypatch):
    """Pi 单模型思考深度与 pi-ai thinkingLevelMap 规则对齐，且支持动态覆写。"""
    _use_fixture_catalog(tmp_path, monkeypatch)
    assert pmc.pi_model_efforts('tailai_gateway/step-5', 'openai-completions') == [
        '', 'low', 'medium', 'high', 'xhigh', 'max',
    ]
    assert pmc.pi_model_efforts('step-5-preview', 'openai-completions') == [
        '', 'low', 'medium', 'high',
    ]
    assert pmc.pi_model_efforts('google-ai-ultra/gemini-4-carbon') == [
        '', 'low', 'medium', 'high',
    ]
    assert pmc.pi_model_efforts('google-ai-ultra/gemini-4-neon') == [
        '', 'low', 'medium', 'high', 'xhigh',
    ]
    assert pmc.pi_model_efforts('google-ai-ultra/gemini-3.5-flash-lite') == [
        '', 'minimal', 'low', 'medium', 'high',
    ]
    # 未知无 reasoning 元数据的模型在 Pi 中会被压成 off，前端标为固定深度。
    assert pmc.pi_model_efforts('unknown-non-reasoning-model-xyz', 'openai-completions') == ['']

    prev = pmc.get_model_capability_overrides()
    try:
        pmc.set_model_capability_overrides({
            'unknown-non-reasoning-model-xyz': {
                'reasoning': True,
                'thinking_level_map': {
                    'off': None, 'minimal': None, 'low': 'low', 'medium': 'medium',
                    'high': 'high', 'xhigh': 'xhigh', 'max': None,
                },
            },
        })
        assert pmc.pi_model_efforts('unknown-non-reasoning-model-xyz', 'openai-completions') == [
            '', 'low', 'medium', 'high', 'xhigh',
        ]
    finally:
        pmc.set_model_capability_overrides(prev)


def test_workbuddy_catalog_extracts_model_efforts_and_clamped_cap(tmp_path):
    """WorkBuddy 读取 supportedEfforts，缺表推理模型按真实压档上限收口至 high。"""
    cli_bin = tmp_path / 'bin/workbuddy'
    (tmp_path / 'product.json').write_text(json.dumps({
        'models': [
            {
                'id': 'gpt-6-astra',
                'name': 'GPT-6-Astra',
                'supportsReasoning': True,
                'reasoning': {'supportedEfforts': ['low', 'medium', 'high', 'xhigh', 'max']},
            },
            {
                'id': 'hy4-preview',
                'name': 'Hy4 preview',
                'supportsReasoning': True,
                'reasoning': {'supportedEfforts': ['high']},
            },
            {
                'id': 'deepseek-v4.1-flash',
                'name': 'DeepSeek V4.1 Flash',
                'supportsReasoning': True,
                'reasoning': {'effort': 'high'},
            },
            {
                'id': 'plain-chat',
                'name': 'Plain Chat',
                'supportsReasoning': False,
            },
        ],
    }), encoding='utf-8')
    help_text = '--model <model> Currently supported: (gpt-6-astra, hy4-preview, deepseek-v4.1-flash, plain-chat)'
    rows = {row['id']: row for row in wb.catalog(tmp_path, cli_bin, help_text, site='International')}
    assert rows['gpt-6-astra']['efforts'] == ['', 'low', 'medium', 'high', 'xhigh', 'max']
    assert rows['hy4-preview']['efforts'] == ['', 'high']
    assert rows['deepseek-v4.1-flash']['efforts'] == ['', 'minimal', 'low', 'medium', 'high']
    assert rows['plain-chat']['efforts'] == ['']
    assert wb.model_efforts(tmp_path, cli_bin, 'hy4-preview', site='International') == ['', 'high']


def test_parse_droid_models_extracts_per_model_efforts_and_default_label():
    """Droid 解析 Model details 里的单模型 supported 列表，并兼容 (default) 后缀。"""
    help_text = """
Available Models:
  auto                  Auto Model
  claude-opus-5-5       Opus 5.5 (default)
  claude-fable-5.1      Fable 5.1
  claude-opus-4-6       Opus 4.6

Model details:
  - Auto Model: supports reasoning: No; supported: [none]; default: none
  - Opus 5.5: supports reasoning: Yes; supported: [low, medium, high, xhigh, max]; default: medium
  - Fable 5.1: supports reasoning: Yes; supported: [off, low, medium, high, xhigh, max]; default: high
  - Opus 4.6: supports reasoning: Yes; supported: [off, low, medium, high, max]; default: high
"""
    rows = {row['id']: row for row in cli.parse_droid_models(help_text)}
    assert rows['auto']['efforts'] == ['']
    assert rows['claude-opus-5-5']['efforts'] == ['', 'low', 'medium', 'high', 'xhigh', 'max']
    assert rows['claude-fable-5.1']['efforts'] == ['', 'off', 'low', 'medium', 'high', 'xhigh', 'max']
    assert rows['claude-opus-4-6']['efforts'] == ['', 'off', 'low', 'medium', 'high', 'max']


def test_codex_model_list_filters_hidden_and_ultra():
    """Codex model/list 过滤隐藏模型和会静默压档的 ultra，保留 low~max。"""
    parsed = codex_server.parse_codex_model_list([
        {
            'id': 'gpt-6.2-astra',
            'displayName': 'GPT-6.2 Astra',
            'hidden': False,
            'supportedReasoningEfforts': [
                {'reasoningEffort': 'low'}, {'reasoningEffort': 'medium'},
                {'reasoningEffort': 'high'}, {'reasoningEffort': 'xhigh'},
                {'reasoningEffort': 'max'}, {'reasoningEffort': 'ultra'},
            ],
        },
        {
            'id': 'gpt-5.5',
            'hidden': False,
            'supportedReasoningEfforts': ['low', 'medium', 'high', 'xhigh'],
        },
        {
            'id': 'secret-hidden',
            'hidden': True,
            'supportedReasoningEfforts': ['high'],
        },
    ])
    assert [row['id'] for row in parsed] == ['gpt-6.2-astra', 'gpt-5.5']
    assert parsed[0]['efforts'] == ['', 'low', 'medium', 'high', 'xhigh', 'max']
    assert parsed[1]['efforts'] == ['', 'low', 'medium', 'high', 'xhigh']


def test_gateway_bridge_public_bindings_and_engine_status_include_efforts(tmp_path, monkeypatch):
    """网关绑定视图为 Pi/Codex/Droid 下发准确的单模型 efforts 与 model_efforts。"""
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'DATA_DIR', tmp_path)
    db = HubDatabase(tmp_path / 'hub.db')
    try:
        provider = cp.upsert_custom_provider(
            db, 'STEP', 'https://example.test/v1', 'sk-test-secret', 'openai',
            'direct', ['step-5', 'step-5-preview'], 'step-5', provider_id='gw_step',
        )
        pi_acc = gb.bind_cli(db, dict(engine='pi', provider_id=provider['id'], name='STEP-Pi', model='step-5', activate=True))
        droid_acc = gb.bind_cli(db, dict(engine='droid', provider_id=provider['id'], name='STEP-Droid', model='step-5', activate=True))
        codex_acc = gb.bind_cli(db, dict(engine='codex', provider_id=provider['id'], name='STEP-Codex', model='step-5', activate=True))

        pi_status = gb.engine_status(db, 'pi')
        pi_by_id = {m['id']: m['efforts'] for m in pi_status['preset_models']}
        assert pi_by_id['tailai_gateway/step-5'] == ['', 'low', 'medium', 'high', 'xhigh', 'max']
        assert pi_by_id['tailai_gateway/step-5-preview'] == ['', 'low', 'medium', 'high']

        droid_status = gb.engine_status(db, 'droid')
        assert all(m['efforts'] == [''] for m in droid_status['preset_models'])

        codex_status = gb.engine_status(db, 'codex')
        assert codex_status['preset_models'][0]['efforts'] == ['', 'low', 'medium', 'high', 'xhigh', 'max']

        pub = gb.public_model_efforts(db)
        assert pub['pi'][pi_acc]['step-5'] == ['', 'low', 'medium', 'high', 'xhigh', 'max']
        assert pub['pi'][pi_acc]['step-5-preview'] == ['', 'low', 'medium', 'high']
        assert pub['droid'][droid_acc]['step-5'] == ['']
        assert pub['codex'][codex_acc]['step-5'] == ['', 'low', 'medium', 'high', 'xhigh', 'max']
    finally:
        db.close()


def test_kimi_api_key_native_effort_and_ui_prefs_keeps_off_adaptive(tmp_path):
    """Kimi API Key 使用原生命令与 KIMI_MODEL_THINKING_EFFORT，不再借用 Claude --effort。"""
    cmd, payload = cli.build_cli_command(
        'kimi', '测试', '/tmp', model='kimi-for-coding', effort='high', kimi_mode='api_key')
    assert cmd[:4] == [cli.ENGINE_SPECS['kimi']['binary'], '-p', '测试', '--output-format']
    assert cmd[4:] == ['stream-json', '-m', 'kimi-for-coding']
    assert payload is None
    assert '--effort' not in cmd and '--thinking' not in cmd
    env = {}
    cli._apply_kimi_api_key_env(env, {'token': 'sk-kimi-test'}, 'kimi-for-coding', 'high')
    assert env['KIMI_MODEL_THINKING_EFFORT'] == 'high'
    assert env['KIMI_MODEL_PROVIDER_TYPE'] == 'kimi'
    assert env['KIMI_MODEL_API_KEY'] == 'sk-kimi-test'

    db = HubDatabase(tmp_path / 'hub.db')
    try:
        app = build_api_app(db, LocalExitProxyRouter(port=0), cli.ThreadRunManager(db, LocalExitProxyRouter(port=0)))
        headers = {'X-Real-IP': '100.' + '125.125.108', 'X-TailAI-Admin-Node': '1'}
        client = TestClient(app, headers=headers, client=('127.0.0.1', 50001))
        resp = client.post('/api/ui-prefs', json={
            'default_subagent': 'pi',
            'default_subagent_effort': 'off',
            'subagent_models': {
                'pi': {'model': 'tailai_gateway/step-5', 'effort': 'off'},
                'openclaw': {'model': 'x', 'effort': 'adaptive'},
            },
        })
        assert resp.status_code == 200
        prefs = resp.json()['ui_prefs']
        assert prefs['default_subagent_effort'] == 'off'
        assert prefs['subagent_models']['pi']['effort'] == 'off'
        assert prefs['subagent_models']['openclaw']['effort'] == 'adaptive'
    finally:
        db.close()

    slim = _slim_subagent_run({
        'id': 'run-1',
        'stage_metrics': {
            'cost_usd': 0.01,
            'effort_adjustment': {'requested': 'max', 'effective': 'high', 'source': 'pi', 'extra': 'drop'},
        },
    })
    assert slim['stage_metrics']['effort_adjustment'] == {'requested': 'max', 'effective': 'high', 'source': 'pi'}


def test_escalate_effort_respects_model_capabilities(tmp_path, monkeypatch):
    """打回升档按目标模型实际支持档位阶梯递增，不超过上限且不破坏无模型上下文旧行为。"""
    _use_fixture_catalog(tmp_path, monkeypatch)
    # step-5: high -> xhigh -> max -> max
    assert harness.escalate_effort('high', 'pi', model='tailai_gateway/step-5') == 'xhigh'
    assert harness.escalate_effort('xhigh', 'pi', model='tailai_gateway/step-5') == 'max'
    assert harness.escalate_effort('max', 'pi', model='tailai_gateway/step-5') == 'max'
    # step-5-preview / gemini-4-carbon: 上限为 high，不再盲升 xhigh
    assert harness.escalate_effort('high', 'pi', model='step-5-preview') == 'high'
    assert harness.escalate_effort('high', 'pi', model='google-ai-ultra/gemini-4-carbon') == 'high'
    # 固定深度模型不升档
    assert harness.escalate_effort('high', 'droid', efforts=['']) == ''
    # 兼容旧双参调用
    assert harness.escalate_effort('high', 'claude') == 'max'
    assert harness.escalate_effort('high', 'codex') == 'xhigh'


def test_runtime_effort_clamping_captured_for_droid_pi_and_custom_provider(tmp_path):
    """Droid init 帧、Pi RPC 压档与自定义渠道自动降档均记录 effort_adjustment 并进入 telemetry。"""
    # 1. Droid init 帧捕获 reasoning_effort='none'
    droid_acc = cli.StreamTurnAccumulator('droid', model='custom:TailAI-Gateway-0')
    droid_acc.requested_effort = 'high'
    changed = droid_acc.feed_line(json.dumps({
        'type': 'system', 'subtype': 'init', 'model': 'custom:TailAI-Gateway-0', 'reasoning_effort': 'none',
    }))
    assert 'usage' in changed
    assert droid_acc.effort_adjustment == {'requested': 'high', 'effective': 'none', 'source': 'droid'}
    telemetry = droid_acc.build_telemetry(model='custom:TailAI-Gateway-0', user_prompt='u', final_prompt='u', duration_ms=10)
    assert telemetry['effort_adjustment'] == {'requested': 'high', 'effective': 'none', 'source': 'droid'}

    # 2. Pi RPC 模拟底层 clampThinkingLevel('max' -> 'high')
    fake_pi = tmp_path / 'fake_pi.py'
    fake_pi.write_text("""#!/usr/bin/env python3
import json, sys
thinking = 'medium'
for line in sys.stdin:
    req = json.loads(line)
    rid, cmd = req.get('id'), req.get('type')
    if cmd == 'get_state':
        print(json.dumps({'type':'response','id':rid,'command':cmd,'success':True,'data':{
            'sessionId':'sess-clamp','sessionFile':'/tmp/x.jsonl',
            'model':{'provider':'tailai_gateway','id':'step-5-preview','contextWindow':1000000},
            'thinkingLevel':thinking,'isStreaming':False,'pendingMessageCount':0
        }}), flush=True)
    elif cmd == 'set_thinking_level':
        # 模拟 Pi 内部 clampThinkingLevel 把 max 静默压回 high
        thinking = 'high' if req.get('level') in ('xhigh', 'max') else req.get('level')
        print(json.dumps({'type':'response','id':rid,'command':cmd,'success':True,'data':{}}), flush=True)
    elif cmd == 'prompt':
        print(json.dumps({'type':'response','id':rid,'command':cmd,'success':True,'data':{'disposition':'started'}}), flush=True)
        print(json.dumps({'type':'agent_start'}), flush=True)
        print(json.dumps({'type':'message_end','message':{'role':'assistant','content':[{'type':'text','text':'ok'}]}}), flush=True)
        print(json.dumps({'type':'agent_settled','aborted':False}), flush=True)
""", encoding='utf-8')
    fake_pi.chmod(0o755)

    async def _run_pi_clamp():
        acc = cli.StreamTurnAccumulator('pi', model='tailai_gateway/step-5-preview')
        acc.requested_effort = 'max'
        control = TurnControl('t1', 'pi-rpc', lambda _: None)
        try:
            _, rc, err = await run_pi_rpc_server(
                binary=str(fake_pi), env={'HOME': str(tmp_path)}, preexec=None, workspace=str(tmp_path),
                prompt='hi', model='tailai_gateway/step-5-preview', effort='max', permission='auto',
                resume=None, attachments=[], control=control, acc=acc, progress=lambda: None,
                register=lambda _: None, reuse_pool=False,
            )
            assert rc == 0, err
            assert acc.effort_adjustment == {'requested': 'max', 'effective': 'high', 'source': 'pi'}
        finally:
            await close_pi_pool()

    asyncio.run(_run_pi_clamp())

    # 3. 自定义渠道 400 reasoning 报错触发 xhigh -> high 降档并记录 effort_adjustment
    async def _run_custom_clamp():
        calls = []

        def serve(req):
            body = json.loads(req.content)
            calls.append(body.get('reasoning_effort'))
            if body.get('reasoning_effort') == 'xhigh':
                return httpx.Response(400, text='unsupported reasoning_effort xhigh')
            return httpx.Response(
                200,
                headers={'content-type': 'text/event-stream'},
                text='data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            )

        orig_client = httpx.AsyncClient
        monkey_client = lambda **kw: orig_client(transport=httpx.MockTransport(serve))
        saved_client = cp.httpx.AsyncClient
        cp.httpx.AsyncClient = monkey_client
        try:
            acc = cli.StreamTurnAccumulator('custom_demo', model='demo-model')
            acc.requested_effort = 'xhigh'
            provider = {
                'id': 'custom_demo', 'name': 'Demo', 'base_url': 'https://example.test/v1',
                'api_key': 'sk-test', 'protocol': 'openai', 'default_model': 'demo-model',
                'models': ['demo-model'], 'cost_multiplier': 1.0,
            }
            rc, err = await cp.run_openai_chat_agent_turn(
                provider, 'demo-model', 'xhigh', 'hello', str(tmp_path), 'plan',
                proxy_url=None, acc=acc, on_progress=lambda: None, is_cancelled=lambda: False,
            )
            assert rc == 0, err
            assert calls == ['xhigh', 'high']
            assert acc.effort_adjustment == {'requested': 'xhigh', 'effective': 'high', 'source': 'custom_provider'}
        finally:
            cp.httpx.AsyncClient = saved_client

    asyncio.run(_run_custom_clamp())


def test_kimi_subagent_uses_native_acp_plan_and_api_key_env(tmp_path, monkeypatch):
    """Kimi 子代理保持 engine=kimi，plan 落入 ACP 只读模式且 API Key 走原生命令环境。"""
    home = tmp_path / 'home'
    home.mkdir()
    ws = tmp_path / 'ws'
    ws.mkdir()
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(cli, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(cli, 'inspect_kimi_local_auth', lambda *_: {
        'logged_in': True, 'mode': 'api_key', 'token': 'sk-kimi-subagent', 'base_url': '',
    })
    db = HubDatabase(tmp_path / 'hub.db')
    captured = {}

    async def fake_kimi_acp(**kwargs):
        captured.update(kwargs)
        acc = kwargs['acc']
        assert acc.engine == 'kimi'
        acc.session_id = 'kimi-acp-subagent-1'
        acc.content = 'Kimi ACP 只读完成'
        kwargs['progress']()
        return acc, 0, ''

    from modules import kimi_acp_server
    monkeypatch.setattr(kimi_acp_server, 'run_kimi_acp_turn', fake_kimi_acp)
    try:
        res = asyncio.run(harness.run_harness_subagent(
            harness='kimi', task='只读检查', workspace_dir=str(ws),
            permission_mode='plan', model='kimi-for-coding', effort='high',
            db=db, read_only=True,
        ))
        assert res['ok'] is True, res
        assert captured['permission'] == 'plan'
        assert captured['model'] == 'kimi-for-coding' and captured['effort'] == 'high'
        assert captured['env']['KIMI_MODEL_API_KEY'] == 'sk-kimi-subagent'
        assert captured['env']['KIMI_MODEL_THINKING_EFFORT'] == 'high'
        assert captured['env']['KIMI_MODEL_PROVIDER_TYPE'] == 'kimi'
        assert 'Kimi ACP 只读完成' in res['content']
    finally:
        db.close()


def test_deepseek_subagent_routes_through_dsh_acp_with_model_and_effort(tmp_path, monkeypatch):
    """DeepSeek 子代理改走 dsh_acp_server，确保 model 与 effort 完整透传。"""
    home = tmp_path / 'home'
    home.mkdir()
    ws = tmp_path / 'ws'
    ws.mkdir()
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(cli, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    db = HubDatabase(tmp_path / 'hub.db')
    captured = {}

    async def fake_dsh_acp(**kwargs):
        captured.update(kwargs)
        acc = kwargs['acc']
        acc.session_id = 'dsh-acp-sess-1'
        acc.content = 'DeepSeek ACP 完成'
        kwargs['progress']()
        return acc, 0, ''

    from modules import dsh_acp_server
    monkeypatch.setattr(dsh_acp_server, 'run_dsh_acp_server', fake_dsh_acp)
    try:
        res = asyncio.run(harness.run_harness_subagent(
            harness='deepseek', task='检查思考深度透传', workspace_dir=str(ws),
            permission_mode='plan', model='deepseek-v4-pro', effort='high',
            db=db, read_only=True,
        ))
        assert res['ok'] is True, res
        assert captured['model'] == 'deepseek-v4-pro'
        assert captured['effort'] == 'high'
        assert captured['permission'] == 'plan'
        assert 'DeepSeek ACP 完成' in res['content']
    finally:
        db.close()
