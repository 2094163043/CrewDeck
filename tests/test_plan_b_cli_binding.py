"""在临时数据库和 HOME 中验证方案 B 第一阶段。"""
import asyncio
import json
from pathlib import Path
import subprocess
import sys
import tomllib
from types import SimpleNamespace
from unittest.mock import AsyncMock
import uuid

import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli, codex_server, config as hub_config, custom_providers as cp, engine_accounts as ea
from modules import gateway_bridge as gb, subagent_harness as harness, usage_core
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.telemetry_core import estimate_turn_cost_usd


MODELS = ['gpt-5.4', 'gpt-5.4-mini', 'gpt-4.1-mini']


@pytest.fixture
def hub(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setenv('HOME', str(home))
    # 使用中性测试出口，验证动态出口表下的绑定与切换，不依赖生产出口名。
    monkeypatch.setenv('HUB_UPSTREAM_PROXY', '')
    test_exits = {
        'test_proxy': {'mode': 'socks5', 'upstream_host': '127.0.0.1', 'upstream_port': 19081},
        'test_backup': {'mode': 'socks5', 'upstream_host': '127.0.0.1', 'upstream_port': 19082},
    }
    monkeypatch.setenv('HUB_EXITS_JSON', json.dumps(test_exits))
    for exit_id, spec in test_exits.items():
        monkeypatch.setitem(hub_config.DEFAULT_EXITS, exit_id, spec)
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    for mod in (gb, cli, harness):
        monkeypatch.setattr(mod, 'HOME_DIR', home)
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *a, **k: [])
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(home), 'PATH': '/usr/bin'}, None))
    db = HubDatabase(tmp_path / 'hub.db')
    monkeypatch.setattr(harness, 'DB_PATH', db.db_path)
    router = LocalExitProxyRouter(port=0)
    monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True}))
    runner = cli.ThreadRunManager(db, router)
    try:
        yield SimpleNamespace(db=db, home=home, router=router, runner=runner, work=tmp_path,
                              key=uuid.uuid4().hex)
    finally:
        db.close()


def save(hub, *, pid='plan_b', protocol='openai', name='渠道账号', models=None, **kwargs):
    return cp.upsert_custom_provider(hub.db, name, kwargs.pop('base', 'https://example.test/v1'),
        kwargs.pop('key', hub.key), protocol, kwargs.pop('exit_id', 'test_proxy'),
        MODELS if models is None else models, provider_id=pid, **kwargs)


def bind(hub, engine, channel, **kwargs):
    return gb.bind_cli(hub.db, dict(engine=engine, provider_id=channel['id'], **kwargs))


@pytest.mark.parametrize('engine,protocol', [('codex', 'codex'), ('claude', 'anthropic'),
                                             ('droid', 'responses'), ('pi', 'openai')])
def test_complete_cli_catalog_and_explicit_switch(hub, engine, protocol):
    provider = save(hub, protocol=protocol, models=[*MODELS, MODELS[1]], default_model=MODELS[1])
    if protocol == 'codex':
        assert provider['protocol'] == 'openai-responses'
    account = bind(hub, engine, provider, activate=True)
    row = gb.binding(hub.db, engine)
    ordered = [MODELS[1], MODELS[0], MODELS[2]]
    assert row['models'] == ordered and row['default_exit'] == 'test_proxy'
    status = gb.engine_status(hub.db, engine)
    assert status['logged_in'] and status['default_exit'] == 'test_proxy'
    assert status['gateway_binding']['account_id'] == account
    assert [item['label'] for item in status['preset_models']] == ordered
    assert status['preset_models'][0]['tag'] == '默认'
    ids = [item['id'] for item in status['preset_models']]
    env = {'HOME': str(ea.home(engine, account, hub.home))}
    assert ids[0] == status['default_model']
    execution_ids = [f'custom:CrewDeck-Gateway-{i}' for i in range(3)] if engine == 'droid' else ids
    assert gb.configure_env(hub.db, engine, env, '') == execution_ids[0]
    assert gb.configure_env(hub.db, engine, env, ordered[2]) == execution_ids[2]
    assert gb.configure_env(hub.db, engine, env, ids[1]) == execution_ids[1]
    assert gb.resolve_raw_model(hub.db, engine, ids[2]) == ordered[2]
    config = (Path(env['HOME']) / gb.CONFIG[engine]).read_text()
    assert hub.key not in config
    if engine == 'codex':
        assert tomllib.loads(config)['model'] == MODELS[1]
    elif engine == 'claude':
        assert json.loads(config)['hasCompletedOnboarding']
    elif engine == 'droid':
        assert ids == ordered
        entries = json.loads(config)['customModels']
        assert [item['model'] for item in entries] == ordered
        assert all(item['apiKeyHelper'].endswith(gb.KEY_ENV) for item in entries)
        with pytest.raises(ValueError, match='Droid 模型'):
            gb.configure_env(hub.db, engine, env, 'custom:CrewDeck-Gateway-4')
    else:
        provider_cfg = json.loads(config)['providers']['tailai_gateway']
        assert provider_cfg['apiKey'] == '$' + gb.KEY_ENV
        assert [m['id'] for m in provider_cfg['models']] == ordered
    with pytest.raises(ValueError, match='支持的模型'):
        bind(hub, engine, provider, model='未知模型')
    updated = save(hub, protocol=protocol, models=MODELS[1:], name='新渠道名称', exit_id='test_backup')
    gb.sync_accounts(hub.db, updated)
    assert ea.active(hub.db, engine) == account
    assert gb.binding(hub.db, engine)['models'] == MODELS[1:]
    assert gb.binding(hub.db, engine)['provider_name'] == '新渠道名称'
    assert gb.engine_status(hub.db, engine)['default_exit'] == 'test_backup'


@pytest.mark.parametrize('protocol', ['openai', 'responses', 'openai-responses'])
def test_claude_rejects_openai_protocols(hub, protocol):
    with pytest.raises(ValueError, match='Claude.*Anthropic'):
        bind(hub, 'claude', save(hub, protocol=protocol))


def test_codex_rejects_anthropic_protocol(hub):
    provider = save(hub, protocol='anthropic')
    with pytest.raises(ValueError, match='Codex.*OpenAI'):
        bind(hub, 'codex', provider)
    for engine in ('droid', 'pi'):
        assert bind(hub, engine, provider)


def test_official_sync_pool_and_delete_routes(hub, monkeypatch):
    fetch = AsyncMock(side_effect=[MODELS, MODELS[1:]])
    monkeypatch.setattr(cp, 'fetch_remote_models', fetch)
    close = AsyncMock()
    monkeypatch.setattr(codex_server, 'close_codex_pool', close)
    monkeypatch.setattr(hub.runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    broadcast = []
    monkeypatch.setattr(hub.runner, 'broadcast_global', broadcast.append)
    headers = {'X-Real-IP': '100.64.0.0', 'X-TailAI-Admin-Node': '1'}
    client = TestClient(build_api_app(hub.db, hub.router, hub.runner), headers=headers, client=('127.0.0.1', 50001))
    url = '/api/providers/openai-official'
    saved = client.post(url, json=dict(api_key=hub.key, default_exit='test_backup', daily_limit_usd=2, total_limit_usd=5))
    assert saved.status_code == 200
    official = cp.official_provider(hub.db)
    assert (official['base_url'], official['protocol']) == (cp.OFFICIAL_BASE, 'openai')
    assert (official['daily_limit_usd'], official['total_limit_usd']) == (2, 5)
    response = client.post('/api/gateways/bind-cli', json=dict(engine='codex', provider_id=cp.OFFICIAL_ID,
                                                              model=MODELS[0], activate=True))
    assert response.status_code == 200 and hub.key not in response.text
    account = response.json()['account_id']
    home = ea.home('codex', account, hub.home)
    env = {'HOME': str(home), **dict.fromkeys(('OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'CODEX_API_KEY'), '旧值')}
    gb.configure_env(hub.db, 'codex', env, '')
    assert not {'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'CODEX_API_KEY'} & env.keys()
    pool_before = codex_server._pool_key('codex', hub.work, env)
    updated = client.post(url, json=dict(default_exit='test_proxy', total_limit_usd=6))
    assert updated.status_code == 200 and hub.key not in updated.text
    gb.configure_env(hub.db, 'codex', env, '')
    pool_after = codex_server._pool_key('codex', hub.work, env)
    assert pool_before != pool_after and hub.key not in repr(pool_after)
    row = gb.binding(hub.db, 'codex')
    assert (row['base_url'], row['protocol'], row['default_exit']) == (cp.OFFICIAL_BASE, 'openai', 'test_proxy')
    assert row['models'] == [MODELS[2], MODELS[1]]
    assert cp.official_provider(hub.db)['daily_limit_usd'] == 2
    bind(hub, 'pi', official, activate=True)
    deleted = client.delete('/api/custom-providers/' + cp.OFFICIAL_ID)
    assert deleted.status_code == 200 and deleted.json()['ok']
    assert not gb.find_bindings_for_provider(hub.db, cp.OFFICIAL_ID)
    out = deleted.json()
    assert not any(out['gateway_bindings'].values())
    for key in ('codex', 'pi'):
        assert out['engine_accounts'][key]['active'] == ''
        assert out['engine_accounts'][key]['items'] == []
    assert {msg['engine'] for msg in broadcast[-2:]} == {'codex', 'pi'}
    assert not (home / gb.CONFIG['codex']).exists() and close.await_count == 4


def test_custom_provider_routes_and_account_prefs(hub, monkeypatch):
    channel = save(hub)
    account = bind(hub, 'codex', channel, activate=True)
    close = AsyncMock()
    monkeypatch.setattr(codex_server, 'close_codex_pool', close)
    monkeypatch.setattr(hub.runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    headers = {'X-Real-IP': '100.64.0.0', 'X-TailAI-Admin-Node': '1'}
    client = TestClient(build_api_app(hub.db, hub.router, hub.runner), headers=headers, client=('127.0.0.1', 50001))
    payload = dict(id=channel['id'], name=channel['name'], base_url=channel['base_url'],
                   protocol='codex', models=MODELS[1:], default_exit='test_backup')
    saved = client.post('/api/custom-providers', json=payload)
    assert saved.status_code == 200 and saved.json()['provider']['protocol'] == 'openai-responses'
    assert gb.binding(hub.db, 'codex')['models'] == MODELS[1:]
    rejected = client.post('/api/custom-providers', json=dict(payload, protocol='anthropic'))
    assert rejected.status_code == 400 and cp.get_custom_provider(hub.db, channel['id'])['protocol'] == 'openai-responses'
    extra = ea.change(hub.db, 'codex', name='轻量账号')['items'][-1]['id']
    prefs = dict(default_subagent='codex', default_subagent_account=account,
                 subagent_models={'codex': dict(account=extra, model=MODELS[2], effort='high')})
    # 已删除的轻量槽字段即使由旧前端提交也会被丢弃。
    legacy = dict(prefs, eco_subagent='codex', eco_subagent_account=extra, subagent_auto_route=True)
    assert client.post('/api/ui-prefs', json=legacy).json()['ui_prefs'] == prefs
    assert client.get('/api/ui-prefs').json()['ui_prefs'] == prefs
    assert harness.resolve_default_subagent_config(hub.db)['account'] == account
    # 数据库实时偏好优先于陈旧环境变量；数据库未设默认账号与引擎级账号时环境变量仍兜底。
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT_ACCOUNT', '轻量账号')
    assert harness.resolve_default_subagent_config(hub.db)['account'] == account
    saved_prefs = hub.db.get_setting('ui_prefs')
    stripped = {k: v for k, v in saved_prefs.items() if k != 'default_subagent_account'}
    stripped['subagent_models'] = {'codex': {k: v for k, v in saved_prefs['subagent_models']['codex'].items()
                                             if k != 'account'}}
    hub.db.set_setting('ui_prefs', stripped)
    assert harness.resolve_default_subagent_config(hub.db)['account'] == extra
    hub.db.set_setting('ui_prefs', saved_prefs)
    with pytest.raises(ValueError, match='找不到'):
        harness.resolve_default_subagent_config(hub.db, account='缺失账号')
    out = client.delete(f'/api/gateways/bind-cli/codex/{account}')
    assert out.status_code == 200 and close.await_count == 2


def test_main_turn_exit_billing_and_live_budget(hub, monkeypatch):
    channel = save(hub, models=MODELS[:2], exit_id='test_backup', cost_multiplier=2, total_limit_usd=.001)
    account = bind(hub, 'codex', channel)
    seen = []

    async def run_app_server(**kwargs):
        seen.append(kwargs['model'])
        assert kwargs['env']['HOME'] == str(ea.home('codex', account, hub.home))
        acc = kwargs['acc']
        acc.record_api_step(input_tokens=10000, output_tokens=100, exact_usage=True)
        kwargs['progress']()
        pytest.fail('预算熔断后不得继续处理本轮事件')

    monkeypatch.setattr(cli, 'run_codex_server', run_app_server)

    async def turn():
        thread = hub.db.create_thread(workspace_dir=str(hub.work))['id']
        started = await hub.runner.start_turn(thread, '核对预算', 'codex', model=MODELS[1], account=account)
        await hub.runner._active_tasks[thread]
        return next(item for item in hub.db.list_messages(thread) if item['id'] == started['assistant_message']['id'])

    first = asyncio.run(turn())
    priced = estimate_turn_cost_usd(channel['id'], MODELS[1], 10000, 0, 100, 2)
    # 实时熔断轮次按失败消息排除计费；另建已完成的历史消费验证下一轮预检。
    assert hub.db.query_provider_spend(channel['id'])['total_cost_usd'] == 0
    billed = hub.db.add_message(first['thread_id'], 'assistant', engine=channel['id'], model=MODELS[1],
                                exit_id='test_backup', status='done')
    hub.db.update_message(billed['id'], input_tokens=10000, output_tokens=100, cost_usd=priced)
    blocked = asyncio.run(turn())
    assert seen == [MODELS[1]]
    assert first['exit_id'] == blocked['exit_id'] == 'test_backup'
    assert first['status'] == blocked['status'] == 'error'
    assert '费用限额' in first['error_text'] and '费用限额' in blocked['error_text']
    assert blocked['input_tokens'] == 0
    billing = first['stage_metrics']
    assert (billing['billing_provider_id'], billing['billing_provider_name'], billing['billing_model'],
            billing['account_id'], billing['executor']) == (channel['id'], channel['name'], MODELS[1], account, 'codex-cli')
    assert hub.db.query_provider_spend(channel['id'])['total_cost_usd'] == pytest.approx(priced)
    assert hub.db.query_provider_spend(channel['id'], exclude_message_id=billed['id'])['total_cost_usd'] == 0
    with hub.db._connect() as conn:
        conn.execute("UPDATE messages SET stage_metrics_json='损坏' WHERE id=?", (blocked['id'],))
    assert hub.db.query_provider_spend(channel['id'])['total_cost_usd'] == pytest.approx(priced)


def test_compact_local_exit_and_queue_account(hub, monkeypatch):
    remote = save(hub, exit_id='test_backup')
    account = bind(hub, 'codex', remote, activate=True)
    monkeypatch.setattr(cli, 'resolve_allowed_workspace', lambda *a: hub.work)
    execute = AsyncMock(return_value=(cli.StreamTurnAccumulator('codex'), 0, ''))
    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    thread = hub.db.create_thread(workspace_dir=str(hub.work), preferred_exit='auto')
    asyncio.run(hub.runner.native_compact(thread, 'codex', '测试会话'))
    assert execute.await_args.kwargs['effective_exit'] == 'test_backup'
    local = save(hub, pid='local', base=gb.MAGPIE)
    bind(hub, 'codex', local, name='本机', activate=True)
    assert gb.effective_exit(hub.db, 'codex', 'test_proxy') == 'direct'

    async def queue():
        monkeypatch.setattr(hub.runner, 'is_running', lambda _: True)
        pending = await hub.runner.enqueue_turn(thread['id'], '排队任务', 'codex', default_subagent_account=account)
        monkeypatch.setattr(hub.runner, 'is_running', lambda _: False)
        start = AsyncMock(return_value={})
        monkeypatch.setattr(hub.runner, 'start_turn', start)
        await hub.runner.promote_queued_turn(thread['id'], pending['queued_item']['id'])
        assert start.await_args.kwargs['default_subagent_account'] == account

    asyncio.run(queue())
    prompt, fingerprint = hub.runner._compose_prompt_with_rules(engine='codex', resume_session_id=None,
        permission_mode='delegate', prompt_to_send='任务', supplement='', default_subagent='codex',
        default_subagent_model='', default_subagent_effort='', default_subagent_timeout=360,
        delegate_review_rounds=2, default_subagent_account=account)
    assert f'--account {account}' in prompt and remote['name'] in prompt and fingerprint


def test_delegate_prompt_cost_controls_and_strict_mode():
    prefix = cli.build_subagent_prompt_prefix('delegate', 'codex', '大任务', delegate_direct_max_files=2)
    for required in (
        '主审子做四步硬契约', '小单直做豁免：预计只改 1~2 个文件', '改 3 个及以上文件',
        '子代理侧验收通过', '--verify-cmd', '--acceptance', '--allowed-paths', '--inspect', '--resume',
        '渠道额度已耗尽', '前置摸底外包', '--mode plan --read-only', '严禁后台轮询',
        'manage_task / sleep', '收口外包', 'README.txt', 'edit_file/write_file',
    ):
        assert required in prefix
    strict = cli.build_subagent_prompt_prefix('delegate', 'codex', '大任务', delegate_direct_max_files=0)
    assert '小单直做' not in strict and '严禁自行修改项目文件' in strict
    for required in ('前置摸底外包', '--mode plan --read-only', '严禁后台轮询',
                     'manage_task / sleep', '收口外包', 'README.txt', 'edit_file/write_file'):
        assert required in strict
    for required in ('主审子做四步硬契约', '--verify-cmd', '--acceptance', '子代理侧验收通过',
                     '前置摸底外包', '严禁后台轮询', 'manage_task / sleep', '收口外包', 'README.txt'):
        assert required in cli.ThreadRunManager._RESUME_RULE_REMINDER


def test_subagent_account_cli_alias_prefs_and_billing(hub, monkeypatch, capsys):
    channel = save(hub, cost_multiplier=2, exit_id='test_proxy')
    account = bind(hub, 'codex', channel, activate=True, name='独立执行账号')
    bind(hub, 'pi', channel, activate=True)
    hub.db.set_setting('ui_prefs', dict(default_subagent='codex', default_subagent_account='独立执行账号',
        eco_subagent='pi', eco_subagent_account='渠道账号', subagent_models={'codex': {'account': account}}))
    assert harness.resolve_default_subagent_config(hub.db)['account'] == account
    # 历史库中残留的轻量槽偏好不再参与路由，任何任务类型都走主力子代理。
    assert harness.resolve_routed_subagent_config(hub.db, task_kind='review')['harness'] == 'codex'
    with pytest.raises(ValueError, match='找不到'):
        harness.resolve_default_subagent_config(hub.db, account='不存在')
    status = next(item for item in harness.list_available_harnesses(hub.db) if item['id'] == 'codex')
    assert status['gateway_binding']['account_id'] == account
    assert len(status['accounts']) == 1
    assert status['accounts'][0] == dict(id=account, name='独立执行账号', active=True,
        gateway_provider_id=channel['id'], gateway_provider_name=channel['name'], gateway_protocol='openai')

    calls = []

    def command(engine, prompt, work, model, *args, **kwargs):
        calls.append(model)
        assert engine == 'codex' and model == MODELS[1]
        assert ea.active(hub.db, 'codex') == account
        code = 'import json; print(json.dumps({"type":"turn.completed","usage":{"input_tokens":10000,"output_tokens":100}}))'
        return [sys.executable, '-c', code], None

    monkeypatch.setattr(cli, 'build_cli_command', command)
    result = asyncio.run(harness.run_harness_subagent(channel['id'], '测试任务', str(hub.work), 'plan',
                                                      MODELS[1], db=hub.db, exit_router=hub.router))
    assert result['ok'] and result['harness'] == 'codex' and result['executor'] == 'codex-cli'
    assert result['harness_name'] == 'Codex（独立执行账号）' and result['exit_id'] == 'test_proxy'
    row = hub.db.get_subagent_run(result['run_id'])
    assert row['stage_metrics']['billing_model'] == MODELS[1] and row['stage_metrics']['account_id'] == account
    priced = estimate_turn_cost_usd(channel['id'], MODELS[1], 10000, 0, 100, 2)
    assert hub.db.query_provider_spend(channel['id'])['total_cost_usd'] == pytest.approx(priced)
    cp.set_provider_budget(hub.db, channel['id'], total_limit_usd=priced * 1.5)
    stopped = asyncio.run(harness.run_harness_subagent('codex', '流式触限', str(hub.work), 'plan', MODELS[1],
                        account='独立执行账号', db=hub.db, exit_router=hub.router))
    assert not stopped['ok'] and '费用限额' in stopped['error']
    # 失败轮次不计入历史消费；补一条已完成子代理消费后验证发起前熔断。
    history = hub.db.create_subagent_run(harness='codex', model=MODELS[1],
        stage_metrics={'billing_provider_id': channel['id'], 'billing_model': MODELS[1]})
    hub.db.update_subagent_run(history['id'], status='done', input_tokens=10000, output_tokens=100, cost_usd=priced)
    assert hub.db.query_provider_spend(channel['id'])['total_cost_usd'] == pytest.approx(2 * priced)
    blocked = asyncio.run(harness.run_harness_subagent('codex', '发起前触限', str(hub.work), 'plan', MODELS[1],
                        account='独立执行账号', db=hub.db, exit_router=hub.router))
    assert not blocked['ok'] and '费用限额' in blocked['error']
    assert calls == [MODELS[1], MODELS[1]]
    rejected = asyncio.run(harness.run_harness_subagent('codex', '测试', str(hub.work), 'plan', '未知模型', db=hub.db))
    assert not rejected['ok'] and '模型不在' in rejected['error']
    monkeypatch.setattr(harness, 'run_harness_subagent', AsyncMock(return_value={'ok': True}))
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '--harness', 'codex', '--account', '独立执行账号',
                                      '--model', MODELS[1], '--json', '任务'])
    assert harness.main() == 0
    assert json.loads(capsys.readouterr().out)['ok']
    assert harness.run_harness_subagent.await_args.kwargs['account'] == account


def test_wave2a_engine_catalogs_only_list_native_cli(hub, monkeypatch):
    mounted = save(hub)
    save(hub, pid='unmounted', name='未挂载')
    account = bind(hub, 'codex', mounted, activate=True)

    async def status():
        snapshot = ea.snapshot(hub.runner, 'snapshot', 'engines', 15)
        first = await hub.runner.inspect_engines_status()
        assert {item['id'] for item in first} == set(cli.ENGINE_SPECS)
        if snapshot.task:
            await snapshot.task
        refreshed = await hub.runner.inspect_engines_status(force=True)
        assert {item['id'] for item in refreshed} == set(cli.ENGINE_SPECS)
        assert next(item for item in refreshed if item['id'] == 'codex')['gateway_binding']['account_id'] == account

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=OSError('测试不启动认证探测')))
    asyncio.run(status())
    catalogue = {item['id']: item for item in harness.list_available_harnesses(hub.db)}
    assert catalogue.keys() == cli.ENGINE_SPECS.keys()
    assert catalogue['codex']['gateway_binding']['account_id'] == account
    assert any(item['id'] == account and item['active'] for item in catalogue['codex']['accounts'])


def test_wave2a_http_runner_and_dots_reject_standalone_channels(hub):
    channel = save(hub)
    pid = channel['id']
    bind(hub, 'codex', channel)
    thread = hub.db.create_thread(workspace_dir=str(hub.work), preferred_engine=pid)
    tid = thread['id']
    user = hub.db.add_message(tid, 'user', '历史问题', engine=pid)
    answer = hub.db.add_message(tid, 'assistant', '历史回复', engine=pid)
    original = hub.db.list_messages(tid)
    for run in (hub.runner.start_turn, hub.runner.enqueue_turn):
        with pytest.raises(ValueError, match='独立 API 渠道.*挂载到具体 CLI'):
            asyncio.run(run(tid, '请继续', pid))

    app = build_api_app(hub.db, hub.router, hub.runner)
    client = TestClient(app, client=('127.0.0.1', 50001))
    prefix = f'/api/threads/{tid}'
    cases = [
        ('post', '/api/threads', {'preferred_engine': pid}),
        ('patch', prefix, {'preferred_engine': pid}),
        ('post', '/api/threads/new/send', {'engine': pid, 'text': '测试'}),
        ('post', prefix + '/messages', {'engine': pid, 'text': '测试'}),
        ('post', prefix + '/send', {'engine': pid, 'mode': 'queue', 'text': '测试'}),
        ('post', prefix + f"/messages/{answer['id']}/regenerate", {}),
        ('post', prefix + f"/messages/{user['id']}/edit", {'content': '改写'}),
    ]
    for method, url, payload in cases:
        response = client.request(method, url, json=payload)
        assert response.status_code == 400 and response.json()['detail'] == cli.CUSTOM_MAIN_ENGINE_ERROR
    assert hub.db.list_messages(tid) == original
    assert {item['id'] for item in hub.db.list_threads()} == {tid}
    assert client.get(prefix).status_code == client.get(prefix + '/usage').status_code == 200

    valid_prefs = {'last_engine': 'codex', 'archived_threads': [tid]}
    response = client.post('/api/ui-prefs', json=valid_prefs)
    assert response.json()['ui_prefs'] == valid_prefs
    response = client.post('/api/ui-prefs', json={'last_engine': pid})
    assert response.status_code == 400
    assert client.get('/api/ui-prefs').json()['ui_prefs'] == valid_prefs
    hub.db.set_setting('ui_prefs', {'last_engine': pid})
    assert 'last_engine' not in client.get('/api/ui-prefs').json()['ui_prefs']

    dot = {'title': '常驻检查', 'goal_prompt': '检查运行状态', 'workspace_dir': str(hub.work), 'engine': pid}
    with pytest.raises(ValueError, match='挂载到具体 CLI.*对应账号'):
        app.state.dots.create_task(dot)
    response = client.post('/api/dots', json=dot)
    assert response.status_code == 400 and '挂载到具体 CLI' in response.json()['detail']
    assert client.delete(prefix).json()['ok']


def test_wave2a_bound_codex_continues_legacy_channel_thread(hub, monkeypatch):
    channel = save(hub, exit_id='test_backup')
    pid = channel['id']
    account = bind(hub, 'codex', channel, activate=True)
    tid = hub.db.create_thread(workspace_dir=str(hub.work), preferred_engine=pid)['id']
    hub.db.add_message(tid, 'user', '需要核对历史标记', engine=pid)
    previous = hub.db.add_message(tid, 'assistant', '历史标记是青松-708', engine=pid)
    hub.db.update_thread(tid, engine_sessions={pid: {'session_id': 'old-channel-session',
                                                      'synced_msg_id': previous['id']}})

    async def run_app_server(**kwargs):
        assert '青松-708' in kwargs['prompt']
        assert '请继续核查' in kwargs['prompt']
        assert not kwargs['resume']
        assert kwargs['env']['HOME'] == str(ea.home('codex', account, hub.home))
        kwargs['acc'].content = '已继续核查青松-708'
        kwargs['acc'].session_id = 'new-codex-session'
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(cli, 'run_codex_server', run_app_server)
    client = TestClient(build_api_app(hub.db, hub.router, hub.runner), client=('127.0.0.1', 50001))
    detail = client.get(f'/api/threads/{tid}').json()
    assert [msg['engine'] for msg in detail['messages']] == [pid, pid]

    async def run():
        await hub.runner.start_turn(tid, '请继续核查', 'codex', account=account)
        await hub.runner._active_tasks[tid]

    asyncio.run(run())
    messages = hub.db.list_messages(tid)
    assert [msg['engine'] for msg in messages] == [pid, pid, 'codex', 'codex']
    assert messages[-1]['status'] == 'done', messages[-1]['error_text']
    assert messages[-1]['handoff_from'] == '自定义渠道'
    assert messages[-1]['content'] == '已继续核查青松-708'


def test_wave2a_unbound_subagent_refuses_without_launching(hub, monkeypatch):
    channel = save(hub)
    fallback = AsyncMock(side_effect=AssertionError('不得调用内置 HTTP 循环'))
    launch = AsyncMock(side_effect=AssertionError('未挂载渠道不得启动 CLI'))
    monkeypatch.setattr(cp, 'run_openai_chat_agent_turn', fallback)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', launch)
    for account in ('', '默认账号'):
        result = asyncio.run(harness.run_harness_subagent(channel['id'], '验证拒绝', str(hub.work),
                                                          'plan', db=hub.db, account=account))
        assert result == {'ok': False, 'error': f"渠道「{channel['name']}」尚未挂载到任何 CLI 引擎，"
                         '请先将其挂载到 Codex / Claude Code / Factory Droid / Pi 后再使用'}
    fallback.assert_not_awaited()
    launch.assert_not_awaited()
