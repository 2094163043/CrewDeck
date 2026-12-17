import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli, custom_providers as cp, engine_accounts as ea
from modules import gateway_bridge as gb, subagent_harness as harness, usage_core
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


PID = 'custom_local_fixture'
MODEL = 'gpt-6.2-sol'
ASTRA = 'gpt-6.2-astra'
BASE = 'https://provider.example.test/v1'
FAKE_KEY = 'fixture-only-not-a-credential'
CONFIG = f'''model_provider = "local"
[model_providers.local]
name = "配置中的名字"
base_url = "{BASE}/responses/"
experimental_bearer_token = "{FAKE_KEY}"
'''


@pytest.fixture
def hub(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    config = home / '.codex/config.toml'
    config.parent.mkdir(parents=True)
    config.write_text(CONFIG, encoding='utf-8')
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    db = HubDatabase(tmp_path / 'hub.db')
    monkeypatch.setattr(ea, 'ROOT', home / 'accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: home)
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    monkeypatch.delenv('TAILAI_TURN_CTX_FILE', raising=False)
    db.set_setting(cp.CUSTOM_PROVIDERS_KEY, [dict(id=PID, name='NPU365', protocol='responses',
        base_url=BASE.removesuffix('/v1'), api_key=FAKE_KEY, models=[MODEL], default_model=MODEL,
        default_exit='cloud_sg', cost_multiplier=2)])
    account = gb.bind_cli(db, dict(engine='codex', provider_id=PID, name='NPU365 · Key'))
    router = LocalExitProxyRouter(port=0)
    monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'}))
    try:
        yield SimpleNamespace(db=db, home=home, config=config, account=account, workspace=workspace, router=router)
    finally:
        db.close()


def test_source_and_active_duplicate(hub, monkeypatch):
    catalog = Mock(wraps=cp.list_custom_providers)
    monkeypatch.setattr(cp, 'list_custom_providers', catalog)
    meta = gb.inspect_default_account(hub.db, 'codex')
    catalog.assert_called_once_with(hub.db, include_secret=False)
    assert meta == dict(native_logged_in=False, provider_id=PID, provider_name='NPU365', base_url=BASE, local_model='',
                        duplicate_of=hub.account, duplicate_name='NPU365 · Key', display_label='NPU365 · 本地')
    assert FAKE_KEY not in json.dumps(meta)
    assert gb.default_account_meta(hub.db, ['pi', 'claude', 'codex']) == {'codex': meta}
    assert gb.default_account_meta(hub.db, []) == {}
    second = gb.bind_cli(hub.db, dict(engine='codex', provider_id=PID, name='第二账号', activate=True))
    assert gb.canonical_account(hub.db, 'codex', ea.DEFAULT) == second
    assert gb.local_provider_for_default(hub.db, 'codex') is None
    codex = next(row for row in harness.list_available_harnesses(hub.db) if row['id'] == 'codex')
    assert [item['id'] for item in codex['accounts']] == [hub.account, second]
    # 本地 provider 本身不构成登录态；写入非空官方授权后 default 才进入账号列表并保留自身元数据。
    hub.config.with_name('auth.json').write_text(FAKE_KEY, encoding='utf-8')
    assert gb.canonical_account(hub.db, 'codex', ea.DEFAULT) == ea.DEFAULT
    codex = next(row for row in harness.list_available_harnesses(hub.db) if row['id'] == 'codex')
    default = next(item for item in codex['accounts'] if item['id'] == ea.DEFAULT)
    assert default == dict(id=ea.DEFAULT, name='默认账号', active=False, gateway_provider_id='',
        gateway_provider_name='', gateway_protocol='', local_provider_id=PID, local_provider_name='NPU365',
        duplicate_of='', native_logged_in=True, display_label='NPU365 · 本地')
    with ea.bound(hub.db, 'codex', ea.DEFAULT):
        local = gb.local_provider_for_default(hub.db, 'codex')
        assert local['id'] == PID and 'api_key' not in local


def test_native_auth_only_checks_existence(hub, monkeypatch):
    auth = hub.config.with_name('auth.json')
    auth.write_text(FAKE_KEY, encoding='utf-8')
    original = Path.open

    def checked_open(path, *args, **kwargs):
        assert path != auth, '检测官方登录只允许检查文件是否存在'
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, 'open', checked_open)
    meta = gb.inspect_default_account(hub.db, 'codex')
    assert meta['native_logged_in'] and meta['provider_id'] == PID
    assert meta['duplicate_of'] == meta['duplicate_name'] == ''
    assert gb.canonical_account(hub.db, 'codex', ea.DEFAULT) == ea.DEFAULT
    hub.config.unlink()
    assert gb.inspect_default_account(hub.db, 'codex') is None


@pytest.mark.parametrize('config', [None, 'model = "gpt"', '[broken', 'model_provider = []',
                                    CONFIG.replace(BASE, 'https://user:private@example.test')])
def test_no_usable_local_provider(hub, config):
    if config is None:
        hub.config.unlink()
    else:
        hub.config.write_text(config, encoding='utf-8')
    meta = gb.inspect_default_account(hub.db, 'codex')
    assert meta == dict(native_logged_in=False, provider_id='', provider_name='', base_url='', local_model='',
                        duplicate_of='', duplicate_name='', display_label='官方账号 · 未登录')
    gb.unbind_cli(hub.db, 'codex', hub.account)
    assert gb.default_account_meta(hub.db) == {}


def test_unregistered_base_and_stale_binding(hub):
    hub.config.write_text(CONFIG.replace(BASE, BASE + '/other'), encoding='utf-8')
    meta = gb.inspect_default_account(hub.db, 'codex')
    assert meta == dict(native_logged_in=False, provider_id='', provider_name='配置中的名字', base_url=BASE + '/other', local_model='',
                        duplicate_of='', duplicate_name='', display_label='配置中的名字 · 本地')
    assert gb.local_provider_for_default(hub.db, 'codex') is None
    hub.config.write_text(CONFIG, encoding='utf-8')
    hub.db.set_setting(ea.INDEX, {})
    assert gb.canonical_account(hub.db, 'codex', ea.DEFAULT) == ea.DEFAULT


@pytest.mark.parametrize('invalid_model', ['42', '["gpt-6.2-astra"]', '"   "'])
def test_invalid_local_model_is_empty(hub, invalid_model):
    hub.config.write_text(f'model = {invalid_model}\n' + CONFIG, encoding='utf-8')
    meta = gb.inspect_default_account(hub.db, 'codex')
    assert meta['provider_id'] == PID and meta['local_model'] == ''


def stub_child(monkeypatch, detected_model=''):
    events = [
        dict(type='thread.started', thread_id='session-fixture'),
        dict(type='item.completed', item=dict(type='agent_message', id='m1', text='完成')),
        dict(type='turn.completed', usage=dict(input_tokens=10000, cached_input_tokens=2000, output_tokens=1000)),
    ]
    if detected_model:
        events[0]['model'] = detected_model
    script = 'import sys\nsys.stdin.read()\n' + '\n'.join(f'print({json.dumps(event)!r})' for event in events)
    spawn = asyncio.create_subprocess_exec
    calls = []

    async def fake(*cmd, **options):
        calls.append((cmd, options['env']['HOME']))
        return await spawn(sys.executable, '-c', script, **options)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', fake)
    return calls


def run_child(hub, **options):
    result = asyncio.run(harness.run_harness_subagent('codex', '检查', str(hub.workspace), 'plan',
                         db=hub.db, exit_router=hub.router, **options))
    return hub.db.get_subagent_run(result['run_id'])


def test_implicit_explicit_and_resumed_selection(hub, monkeypatch):
    calls = stub_child(monkeypatch)
    hub.db.set_setting('ui_prefs', dict(default_subagent='codex', default_subagent_account=ea.DEFAULT))
    assert ea.accounts(hub.db, 'codex') == {'active': hub.account, 'items': [
        {'id': hub.account, 'name': 'NPU365 · Key'},
    ]}
    codex = next(row for row in harness.list_available_harnesses(hub.db) if row['id'] == 'codex')
    assert [item['id'] for item in codex['accounts']] == [hub.account]
    assert harness.resolve_default_subagent_config(hub.db)['account'] == hub.account
    # 无官方授权时，隐式 default 先实际收口到绑定账号运行。
    implicit = run_child(hub)
    # 显式选择或运行 default 需要真实非空官方授权，避免把本地渠道配置伪装成登录态。
    hub.config.with_name('auth.json').write_text(FAKE_KEY, encoding='utf-8')
    assert harness.resolve_default_subagent_config(hub.db, account=ea.DEFAULT)['account'] == ea.DEFAULT
    explicit = run_child(hub, account=ea.DEFAULT)
    resumed = run_child(hub, resume_run_id=explicit['id'])
    assert [r['status'] for r in (implicit, explicit, resumed)] == ['done'] * 3
    assert [r['stage_metrics']['account_id'] for r in (implicit, explicit, resumed)] == [hub.account, ea.DEFAULT, ea.DEFAULT]
    assert [home for _, home in calls] == [str(ea.home('codex', hub.account, hub.home)), str(hub.home), str(hub.home)]
    assert 'resume' in calls[-1][0] and 'session-fixture' in calls[-1][0]
    hub.db.set_setting('ui_prefs', {})
    assert run_child(hub)['stage_metrics']['account_id'] == hub.account


def run_main(hub, *, account=ea.DEFAULT, **options):
    async def run():
        runner = cli.ThreadRunManager(hub.db, hub.router)
        thread = hub.db.create_thread(workspace_dir=str(hub.workspace))['id']
        await runner.start_turn(thread, '检查', engine='codex', account=account, **options)
        await asyncio.wait_for(runner._active_tasks[thread], timeout=8)
        return hub.db.list_messages(thread)[-1]

    return asyncio.run(run())


@pytest.mark.parametrize('as_child', [False, True])
@pytest.mark.parametrize('local_model, explicit_model, detected_model, expected_cost, limit', [
    (ASTRA, '', '', .2096, .1),
    ('', '', ASTRA, .2096, .1),
    (ASTRA, 'gpt-4.1-mini', MODEL, .010, .009),
], ids=['config', 'runtime', 'explicit'])
def test_local_billing_live_and_prelaunch_budget(hub, monkeypatch, as_child, local_model, explicit_model,
                                                detected_model, expected_cost, limit):
    # 显式 default 运行/计费以非空官方授权为前提；本地 config.toml 仅提供渠道与模型信息。
    hub.config.with_name('auth.json').write_text(FAKE_KEY, encoding='utf-8')
    if local_model:
        hub.config.write_text(f'model = " {local_model} "\n' + CONFIG, encoding='utf-8')
    assert gb.inspect_default_account(hub.db, 'codex')['local_model'] == local_model
    billing_model = explicit_model or local_model
    priced_model = billing_model or detected_model
    write_usage = 'update_subagent_run' if as_child else 'update_message_progress'
    original_write = getattr(hub.db, write_usage)
    live_costs = []

    def observe_write(*args, **fields):
        result = original_write(*args, **fields)
        if fields.get('input_tokens') and not fields.get('status'):
            live_costs.append(hub.db.query_provider_spend(PID)['total_cost_usd'])
        return result

    monkeypatch.setattr(hub.db, write_usage, observe_write)
    if as_child:
        calls = stub_child(monkeypatch, detected_model)
    else:
        calls = []

        async def server(acc, progress, **kwargs):
            calls.append(kwargs['env']['HOME'])
            acc.detected_model = detected_model
            acc.record_api_step(input_tokens=10000, cached_tokens=2000, output_tokens=1000, exact_usage=True)
            progress()
            pytest.fail('超限后的客户端仍在运行')

        monkeypatch.setattr(cli, 'run_codex_server', server)
    cp.set_provider_budget(hub.db, PID, total_limit_usd=limit)

    def run():
        return run_child(hub, account=ea.DEFAULT, model=explicit_model) if as_child else run_main(hub, model=explicit_model)

    live = run()
    assert live['status'] == 'error' and '累计费用限额' in live['error_text']
    stage = live['stage_metrics']
    assert (stage['billing_provider_id'], stage['billing_provider_name'], stage['billing_model'],
            stage['account_id'], stage['executor']) == (PID, 'NPU365', billing_model, ea.DEFAULT, 'native-cli')
    assert stage['pricing']['matched_model'] == priced_model
    assert live['cost_usd'] == pytest.approx(expected_cost)
    assert live_costs and live_costs[-1] == pytest.approx(live['cost_usd'])
    # 失败轮次保留真实用量供排障，但按正式契约不进入消费统计与后续预算基准。
    assert (live['input_tokens'], live['cached_tokens'], live['output_tokens']) == (10000, 2000, 1000)
    failed_spent = hub.db.query_provider_spend(PID)
    assert failed_spent['total_tokens'] == 0
    assert failed_spent['total_cost_usd'] == 0
    assert cp.provider_budget_error(hub.db, PID, model=priced_model) == ''

    # 成功历史用量仍参与预算：下一轮应在拉起 CLI 前被拦截。
    history_thread = hub.db.create_thread(workspace_dir=str(hub.workspace))['id']
    history = hub.db.add_message(history_thread, 'assistant', '历史成功用量',
                                 engine=PID, model=priced_model, status='done')
    hub.db.update_message_progress(history['id'], thread_id=history_thread,
                                   input_tokens=10000, cached_tokens=2000, output_tokens=1000,
                                   cost_usd=expected_cost)
    spent = hub.db.query_provider_spend(PID)
    assert spent['total_tokens'] == 11000
    assert spent['total_cost_usd'] == pytest.approx(expected_cost)
    assert '累计费用限额' in cp.provider_budget_error(hub.db, PID, model=priced_model)
    blocked = run()
    assert len(calls) == 1
    assert '累计费用限额' in blocked['error_text'] and blocked['status'] == 'error'
    assert blocked['cost_usd'] == 0 and blocked['stage_metrics']['billing_provider_id'] == PID
    assert hub.db.query_provider_spend(PID) == spent


def test_account_routes(hub, monkeypatch):
    runner = cli.ThreadRunManager(hub.db, hub.router)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(hub.router, 'list_exits_with_status', AsyncMock(return_value=[]))
    app = build_api_app(hub.db, hub.router, runner)
    with TestClient(app, headers={'X-TailAI-Admin-Node': '1'}, client=('127.0.0.1', 50001)) as client:
        for method, path in [('GET', 'bootstrap'), ('POST', 'engines/refresh'), ('GET', 'engine-accounts/codex')]:
            response = client.request(method, '/api/' + path)
            assert response.status_code == 200 and FAKE_KEY not in response.text
            meta = response.json()['default_account_meta']
            assert meta == gb.default_account_meta(hub.db) and meta['codex']['duplicate_of'] == hub.account
        res = client.post('/api/engine-accounts/codex/rename', json=dict(account=hub.account, name='桥接新名'))
        assert res.json()['default_account_meta']['codex']['duplicate_name'] == '桥接新名'
        res = client.delete('/api/gateways/bind-cli/codex/' + hub.account)
        assert res.json()['default_account_meta']['codex']['duplicate_of'] == ''
        res = client.post('/api/gateways/bind-cli', json=dict(engine='codex', provider_id=PID, name='重新绑定'))
        data = res.json()
        assert data['default_account_meta']['codex']['duplicate_of'] == data['account_id']


def test_delegate_prompt(hub, monkeypatch):

    async def answer(acc, **kwargs):
        acc.content = '测试完成'
        return acc, 0, ''

    server = AsyncMock(side_effect=answer)
    monkeypatch.setattr(cli, 'run_codex_server', server)
    hub.db.set_setting('ui_prefs', dict(default_subagent='codex', default_subagent_account=ea.DEFAULT))
    for native in (False, True):
        if native:
            hub.config.with_name('auth.json').write_text(FAKE_KEY, encoding='utf-8')
        row = run_main(hub, account='', permission_mode='delegate')
        assert row['status'] == 'done', row.get('error_text')
        args = server.await_args.kwargs
        assert args['env']['TAILAI_DEFAULT_SUBAGENT_ACCOUNT'] == (ea.DEFAULT if native else hub.account)
        assert ('NPU365 · 本地' if native else 'NPU365 · Key') in args['system_rules']
        assert args['prompt'] == '检查'
