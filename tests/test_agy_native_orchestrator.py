"""AGY 同账号原生 Orchestrator 直通的解析、提示词、执行链与 HTTP 回归测试。"""

import asyncio
import hashlib
import json
import os
from contextlib import closing
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli, config as hub_config, engine_accounts as ea, gateway_bridge as gb, subagent_harness as harness
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.context_bridge import TurnContextPlan
from modules.turn_control import TurnControl


@pytest.fixture(autouse=True)
def isolate_env(monkeypatch):
    monkeypatch.delenv('HUB_NATIVE_ORCHESTRATOR_JSON', raising=False)
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_DEFAULT_SUBAGENT', 'TAILAI_PARENT_', 'TAILAI_DELEGATE_',
                           'TAILAI_SUBAGENT_', 'TAILAI_AGY_NATIVE_ORCHESTRATOR')):
            monkeypatch.delenv(key)
    monkeypatch.setattr(harness, 'get_turn_env', lambda key: os.environ.get(key))


@pytest.fixture
def db(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    for module in (ea, gb, harness, cli):
        monkeypatch.setattr(module, 'HOME_DIR', home, raising=False)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    with closing(HubDatabase(tmp_path / 'data/hub.db')) as database:
        yield database


def resolve(**overrides):
    options = dict(main_engine='agy', main_model='gemini-4-neon', sub_engine='agy',
                   sub_model='gemini-4-hydrogen')
    options.update(overrides)
    return harness.resolve_agy_native_orchestrator(**options)


def test_default_native_orchestrator_spec_and_legacy_mapping():
    expected = {
        'engine': 'agy',
        'sub_models': ['gemini-4-hydrogen'],
        'models': {
            'gemini-4-neon': {'model': 'gemini-pro-orchestrator-neon', 'short': 'Neon', 'label': 'Orchestrator (Neon)'},
            'gemini-4-carbon': {'model': 'gemini-pro-orchestrator', 'short': 'Carbon', 'label': 'Orchestrator (Carbon)'},
            'gemini-4-argon': {'model': 'gemini-pro-orchestrator-argon', 'short': 'Argon', 'label': 'Orchestrator (Argon)'},
        },
    }
    assert harness.get_native_orchestrator_spec() == expected
    assert harness._AGY_NATIVE_ORCHESTRATOR_MODELS == {
        name: entry['model'] for name, entry in expected['models'].items()
    }


def test_native_orchestrator_spec_custom_mapping(monkeypatch):
    custom = {
        'engine': 'agy',
        'sub_models': ['custom-hydrogen'],
        'models': {
            'custom-neon': {'model': 'custom-native-neon', 'short': 'Nova', 'label': 'Orchestrator (Nova)'},
        },
    }
    monkeypatch.setenv('HUB_NATIVE_ORCHESTRATOR_JSON', json.dumps(custom))
    assert harness.get_native_orchestrator_spec() == custom
    assert resolve(main_model='custom-neon-high', sub_model='custom-hydrogen-xhigh') == 'custom-native-neon'
    assert resolve(main_model='custom-native-neon-max', sub_model='custom-hydrogen') == 'custom-native-neon'
    assert resolve(main_model='gemini-4-neon', sub_model='custom-hydrogen') == ''
    assert resolve(main_model='custom-neon', sub_model='gemini-4-hydrogen') == ''


@pytest.mark.parametrize('raw', [
    '{invalid json',
    '[]',
    json.dumps({'engine': 1}),
    json.dumps({'sub_models': 'gemini-4-hydrogen'}),
    json.dumps({'models': {'custom': {'model': 'native-only'}}}),
])
def test_native_orchestrator_spec_invalid_override_falls_back(monkeypatch, raw):
    monkeypatch.setenv('HUB_NATIVE_ORCHESTRATOR_JSON', raw)
    assert harness.get_native_orchestrator_spec()['models']['gemini-4-neon']['model'] == 'gemini-pro-orchestrator-neon'
    assert resolve() == 'gemini-pro-orchestrator-neon'


@pytest.mark.parametrize('main_model,expected', [
    ('gemini-4-neon', 'gemini-pro-orchestrator-neon'),
    ('GEMINI-4-NEON-high', 'gemini-pro-orchestrator-neon'),
    ('gemini-4-carbon-low', 'gemini-pro-orchestrator'),
    ('gemini-4-argon-ultra', 'gemini-pro-orchestrator-argon'),
    ('gemini-pro-orchestrator-neon-max', 'gemini-pro-orchestrator-neon'),
    ('GEMINI-PRO-ORCHESTRATOR', 'gemini-pro-orchestrator'),
    ('gemini-pro-orchestrator-argon-xhigh', 'gemini-pro-orchestrator-argon'),
])
def test_resolve_supported_models_and_agy_depth_suffixes(main_model, expected):
    assert resolve(main_model=main_model) == expected


@pytest.mark.parametrize('suffix', ['-minimal', '-low', '-medium', '-high', '-xhigh', '-max', '-ultra'])
def test_resolve_hydrogen_depth_suffixes(suffix):
    assert resolve(sub_model='gemini-4-hydrogen' + suffix) == 'gemini-pro-orchestrator-neon'


@pytest.mark.parametrize('overrides', [
    dict(main_account='acc-a', sub_account='acc-b'),
    dict(main_account='acc-a', sub_account='acc-c'),
    dict(main_engine='claude'), dict(sub_engine='codex'),
    dict(main_engine=' AGY ', sub_engine='agy', gateway_bound=True),
    dict(permission_mode='plan'), dict(enabled=False), dict(enabled=1),
    dict(prompt_text='请 @sub:claude 处理'), dict(prompt_text='使用 TAILAI-SUBAGENT 执行'),
    dict(sub_model='gemini-3-pro-high'), dict(sub_model='gemini-4-hydrogen-pro'),
    dict(main_model='gemini-3-pro'), dict(main_model=''),
])
def test_resolve_rejects_ineligible_combinations(overrides):
    assert resolve(**overrides) == ''


@pytest.mark.parametrize('main_account,sub_account', [
    ('', ''), ('default', ''), ('', 'default'), ('default', 'default'),
    (' acc-a ', 'acc-a'), ('acc-a', ''),
])
def test_resolve_same_or_unspecified_accounts(main_account, sub_account):
    assert resolve(main_account=main_account, sub_account=sub_account) == 'gemini-pro-orchestrator-neon'


def test_enabled_precedence_and_environment_values(db, monkeypatch):
    assert harness.resolve_agy_native_orchestrator_enabled(db) is True
    db.set_setting('ui_prefs', {'agy_native_orchestrator': False})
    assert harness.resolve_agy_native_orchestrator_enabled(db) is False
    assert harness.resolve_agy_native_orchestrator_enabled(db, True) is True
    assert harness.resolve_agy_native_orchestrator_enabled(db, False) is False
    for raw in ('1', 'true', 'on', 'yes', ' TRUE '):
        monkeypatch.setenv('TAILAI_AGY_NATIVE_ORCHESTRATOR', raw)
        assert harness.resolve_agy_native_orchestrator_enabled(db, None) is True
    for raw in ('0', 'false', 'off', 'no', ' OFF '):
        monkeypatch.setenv('TAILAI_AGY_NATIVE_ORCHESTRATOR', raw)
        assert harness.resolve_agy_native_orchestrator_enabled(db, None) is False
    monkeypatch.setenv('TAILAI_AGY_NATIVE_ORCHESTRATOR', 'unknown')
    assert harness.resolve_agy_native_orchestrator_enabled(db, None) is False


def compose(manager, *, native='', resume=None, supplement='工作区规则', return_system_rules=True):
    return manager._compose_prompt_with_rules(
        engine='agy', resume_session_id=resume, permission_mode='delegate', prompt_to_send='执行任务',
        supplement=supplement, default_subagent='agy', default_subagent_model='gemini-4-hydrogen',
        default_subagent_effort='high', default_subagent_timeout=360, delegate_review_rounds=2,
        native_orchestrator=native, return_system_rules=return_system_rules)


def test_compose_native_rules_resume_and_switch_back(db):
    manager = cli.ThreadRunManager(db, LocalExitProxyRouter())
    native = 'gemini-pro-orchestrator-neon'
    first, fingerprint, rules = compose(manager, native=native, supplement='我的规则')
    assert first == '执行任务'
    assert rules.startswith('当前工作区补充规则：\n我的规则\n\n当前会话已直通 AGY 原生 Orchestrator')
    assert f'（{native}）' in rules
    assert '无需调用 crewdeck-subagent。' in rules
    assert '主审子做四步硬契约：' not in rules
    manager._session_rule_fingerprints[('agy', 'session-native')] = fingerprint
    assert compose(manager, native=native, resume='session-native', supplement='我的规则') == ('执行任务', None, '')
    # 指纹切回普通模式后，重新注入完整四步硬契约。
    back, back_fingerprint, back_rules = compose(manager, resume='session-native')
    assert back == '执行任务'
    assert back_fingerprint and back_fingerprint != fingerprint
    assert '主审子做四步硬契约：' in back_rules
    manager._session_rule_fingerprints[('agy', 'session-native')] = back_fingerprint
    assert compose(manager, resume='session-native') == ('执行任务', None, manager._RESUME_RULE_REMINDER)


def test_fingerprint_legacy_compatibility_and_native_difference(db):
    manager = cli.ThreadRunManager(db, LocalExitProxyRouter())
    args = ('规则', 'delegate', 'agy', 'gemini-4-hydrogen', 'high', 2, '')
    payload = ['规则', 'delegate', 'agy', 'gemini-4-hydrogen', 'high', 2, '', 4]
    expected = hashlib.sha256(json.dumps(payload, ensure_ascii=False).encode()).hexdigest()[:16]
    assert manager._session_rule_fingerprint(*args) == expected
    assert manager._session_rule_fingerprint(*args, native_orchestrator='') == expected
    assert manager._session_rule_fingerprint(*args, native_orchestrator='native') != expected


@pytest.mark.parametrize('enabled,sub_account,expected_model,rewrite', [
    (True, 'same', 'gemini-pro-orchestrator-neon', False),
    (False, 'same', 'gemini-4-neon', False),
    (True, 'other', 'gemini-4-neon', False),
    (False, 'same', 'gemini-4-neon-configured', True),
])
def test_execute_cli_once_native_model_effort_prompt_and_env(db, tmp_path, monkeypatch,
                                                              enabled, sub_account, expected_model, rewrite):
    manager = cli.ThreadRunManager(db, LocalExitProxyRouter())
    thread = db.create_thread(workspace_dir=str(tmp_path))
    manager._controls[thread['id']] = TurnControl(1, 'agy', lambda _: None)
    # 用明确账号替身隔离本机账号文件，同时覆盖 default 的 canonical 归一化。
    accounts = {'1' * 32: '1' * 32, '2' * 32: '2' * 32}
    main_account, other_account = '1' * 32, '2' * 32
    db.set_setting(ea.INDEX, {'agy': {'active': main_account, 'items': [
        {'id': main_account, 'name': '主账号'}, {'id': other_account, 'name': '其他账号'}]}})
    for account_id in (main_account, other_account):
        ea.home('agy', account_id, cli.HOME_DIR).mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(cli, '_main_account', lambda *_: main_account)
    monkeypatch.setattr(gb, 'canonical_account', lambda db, engine, account: accounts.get(account, account))
    monkeypatch.setattr(cli.gb, 'provider_for_engine', lambda *_: None)
    monkeypatch.setattr(cli.gb, 'local_provider_for_default', lambda *_: None)
    monkeypatch.setattr(cli.gb, 'local_gateway', lambda *_: False)
    configured_model = expected_model if rewrite else 'gemini-4-neon'
    monkeypatch.setattr(cli.gb, 'configure_env', lambda db, engine, env, model: configured_model)
    monkeypatch.setattr(manager.exit_router, 'build_cli_env', lambda env, *args, **kwargs: env)
    run = AsyncMock(side_effect=lambda **kwargs: (kwargs['acc'], 0, ''))
    monkeypatch.setattr(cli, 'run_agy_acp_server', run)

    async def scenario():
        acc, rc, error = await manager._execute_cli_once(
            thread_id=thread['id'], assistant_msg_id=None, engine='agy', prompt_to_send='实现并复核',
            workspace_dir=str(tmp_path), model='gemini-4-neon', effort='high', permission_mode='delegate',
            effective_exit='oracle_sg', resume_session_id=None, exit_ip='', progress=lambda: None,
            default_subagent='agy', default_subagent_model='gemini-4-hydrogen',
            default_subagent_effort='high', default_subagent_account=main_account if sub_account == 'same' else other_account,
            agy_native_orchestrator=enabled)
        return acc, rc, error

    acc, rc, error = asyncio.run(scenario())
    assert (rc, error) == (0, '')
    call = run.await_args.kwargs
    assert call['model'] == expected_model
    assert acc.model == expected_model
    if expected_model.startswith('gemini-pro-orchestrator'):
        assert call['effort'] == ''
        assert call['env']['TAILAI_AGY_NATIVE_ORCHESTRATOR'] == expected_model
        assert 'AGY 原生 Orchestrator' in call['system_rules']
        assert '主审子做四步硬契约：' not in call['system_rules']
        assert call['prompt'] == '实现并复核'
    else:
        assert call['effort'] == 'high'
        assert 'TAILAI_AGY_NATIVE_ORCHESTRATOR' not in call['env']
        assert '主审子做四步硬契约：' in call['system_rules']
        assert call['prompt'] == '实现并复核'


def test_run_turn_task_passes_switch_to_resume_fallback(db, tmp_path, monkeypatch):
    manager = cli.ThreadRunManager(db, LocalExitProxyRouter())
    thread = db.create_thread(workspace_dir=str(tmp_path))
    assistant = db.add_message(thread['id'], 'assistant', '', engine='agy', status='streaming')
    manager._controls[thread['id']] = TurnControl(1, 'agy', lambda _: None)
    manager.on_turn_done_hook = None
    monkeypatch.setattr(cli, '_main_account', lambda *_: 'default')
    monkeypatch.setattr(manager.exit_router, 'before_turn', AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'}))
    monkeypatch.setattr(cli, 'schedule_auto_title', lambda *args: None)
    calls = []

    async def execute(**kwargs):
        calls.append(kwargs)
        acc = kwargs['acc']
        if len(calls) == 1:
            # 空输出的续聊失败触发同账号全新上下文回退。
            acc.api_steps.append({})
            return acc, 19, 'resume failed'
        acc.content = '回退成功'
        return acc, 0, ''

    monkeypatch.setattr(manager, '_execute_cli_once', AsyncMock(side_effect=execute))
    plan = TurnContextPlan(resume_session_id='old-session', final_prompt='执行任务', handoff_from='', synced_msg_count=0)
    asyncio.run(manager._run_turn_task(
        thread_id=thread['id'], assistant_msg_id=int(assistant['id']), user_text='执行任务',
        prior_messages=[], plan=plan, engine='agy', model='gemini-4-neon', effort='high',
        effective_exit='oracle_sg', permission_mode='delegate', workspace_dir=str(tmp_path),
        default_subagent='agy', default_subagent_model='gemini-4-hydrogen',
        agy_native_orchestrator=False))
    assert len(calls) == 2
    assert [call['agy_native_orchestrator'] for call in calls] == [False, False]
    assert calls[0]['resume_session_id'] == 'old-session'
    assert calls[1]['resume_session_id'] is None


def make_app(db):
    return build_api_app(db, LocalExitProxyRouter(), cli.ThreadRunManager(db, LocalExitProxyRouter()))


def test_bootstrap_exposes_native_orchestrator_and_timezone(db, monkeypatch):
    custom = {
        'engine': 'agy',
        'sub_models': ['custom-hydrogen'],
        'models': {
            'custom-neon': {'model': 'custom-native-neon', 'short': 'Nova', 'label': 'Orchestrator (Nova)'},
        },
    }
    timezone_info = {'name': 'UTC', 'offset_minutes': 0, 'label': 'UTC'}
    monkeypatch.setenv('HUB_NATIVE_ORCHESTRATOR_JSON', json.dumps(custom))
    monkeypatch.setattr(hub_config, 'get_timezone_info', lambda: timezone_info, raising=False)
    router = LocalExitProxyRouter()
    runner = cli.ThreadRunManager(db, router)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    app = build_api_app(db, router, runner)
    with TestClient(app, client=('127.0.0.1', 3100),
                    headers={'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}) as client:
        data = client.get('/api/bootstrap').json()
        assert data['native_orchestrator'] == custom
        assert data['timezone'] == timezone_info
        monkeypatch.delattr(hub_config, 'get_timezone_info')
        fallback = client.get('/api/bootstrap').json()
        assert fallback['timezone'] == {'name': 'Asia/Shanghai', 'offset_minutes': 480, 'label': '东八区'}


def test_ui_prefs_read_write_agy_native_orchestrator(db):
    with TestClient(make_app(db), client=('127.0.0.1', 3100),
                    headers={'X-Real-IP': '100.127.255.255'}) as client:
        assert client.get('/api/ui-prefs').json()['ui_prefs'].get('agy_native_orchestrator', True) is True
        for value in (False, True):
            response = client.post('/api/ui-prefs', json={'agy_native_orchestrator': value})
            assert response.status_code == 200
            assert response.json()['ui_prefs']['agy_native_orchestrator'] is value
            assert client.get('/api/ui-prefs').json()['ui_prefs']['agy_native_orchestrator'] is value
            assert db.get_setting('ui_prefs')['agy_native_orchestrator'] is value
        # 非布尔值不得覆盖已保存的合法偏好。
        client.post('/api/ui-prefs', json={'agy_native_orchestrator': 'false'})
        assert client.get('/api/ui-prefs').json()['ui_prefs']['agy_native_orchestrator'] is True


def test_subagent_options_passes_agy_native_orchestrator(db, tmp_path, monkeypatch):
    runner = cli.ThreadRunManager(db, LocalExitProxyRouter())
    thread = db.create_thread(workspace_dir=str(tmp_path))
    monkeypatch.setattr(runner, 'is_running', lambda *_: True)
    enqueue = AsyncMock(return_value={'queued': True})
    monkeypatch.setattr(runner, 'enqueue_turn', enqueue)
    app = build_api_app(db, runner.exit_router, runner)
    with TestClient(app, client=('127.0.0.1', 3100),
                    headers={'X-Real-IP': '100.127.255.255'}) as client:
        response = client.post(f'/api/threads/{thread["id"]}/send', json={
            'text': '测试开关透传', 'engine': 'agy', 'permission_mode': 'delegate',
            'agy_native_orchestrator': False, 'mode': 'queue'})
    assert response.status_code == 200, response.text
    assert enqueue.await_args.kwargs['agy_native_orchestrator'] is False
