"""切号反向同步子代理账号全链路测试。

覆盖跨引擎切号、历史错位修复、显式跳过同步、同引擎刻意分号、同引擎跟随、
删除在用账号以及 switch-next / 自动切号两条自动路径，并验证 ui_prefs 与
resolve_default_subagent_config 的一致性。
"""
from copy import deepcopy
from types import SimpleNamespace
import json
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules import account_failover as af
from modules import custom_providers as cp
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes as hr
from modules import subagent_harness as sh
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app

# 账号 id 必须是 32 位小写十六进制，才能映射到独立 HOME。
MAIN = '1' * 32
OTHER = '2' * 32
THIRD = '3' * 32
SMALL = '4' * 32
FIFTH = '5' * 32
SPARE = '6' * 32

MODEL = 'deepseek-v4.1-flash'
EFFORT = 'max'
# 模拟 Tailscale 内网来源，绕过仅限内网的访问守卫。
_HEADERS = {'X-Real-IP': "100." + "64.0.9"}
_CLIENT = ('127.0.0.1', 50001)


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """隔离账号目录、默认登录态与关闭连接的副作用。"""
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'DATA_DIR', tmp_path)
    # 默认槽位一律视为未登录，账号组只保留显式植入的条目。
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: False)

    async def _noop_close():
        return None

    # 跳过真实 CLI 连接池关闭，避免测试触碰外部进程。
    monkeypatch.setattr(hr, 'close_cli_pools', _noop_close)
    monkeypatch.setattr(gb, 'close_cli_pools', _noop_close)

    db = HubDatabase(tmp_path / 'db')
    runner = ThreadRunManager(db, LocalExitProxyRouter())
    yield db, runner
    db.close()


def _seed(db, engine, rows, active):
    """按 (账号 id, 备注名) 列表植入账号索引，并指定当前激活账号。

    先读取已有索引并浅拷贝，避免多次 _seed 不同引擎时互相覆盖。
    """
    existing = db.get_setting(ea.INDEX)
    if not isinstance(existing, dict):
        existing = {}
    else:
        existing = dict(existing)
    existing[engine] = {'active': active, 'items': [{'id': ident, 'name': name} for ident, name in rows]}
    db.set_setting(ea.INDEX, existing)


def _write_prefs(db, *, last_engine, sub_engine, account):
    """写入一份默认子代理归属 sub_engine、账号指向 account 的偏好。"""
    prefs = {
        'last_engine': last_engine,
        'default_subagent': sub_engine,
        'default_subagent_account': account,
        'subagent_models': {sub_engine: {'model': MODEL, 'effort': EFFORT, 'account': account}},
    }
    db.set_setting('ui_prefs', prefs)


def _client(db, runner):
    app = build_api_app(db, runner.exit_router, runner)
    return TestClient(app, headers=_HEADERS, client=_CLIENT)


def _record_events(runner, monkeypatch):
    """把全局广播替换为记录器，返回事件列表供断言。"""
    events = []
    monkeypatch.setattr(runner, 'broadcast_global', lambda event: events.append(event))
    return events


def _sync_events(events):
    return [e for e in events if e.get('type') == 'ui_prefs_updated']


def _gateway_prefs(db, engine, account, model):
    """写入带网关账号与模型记忆的默认子代理偏好。"""
    db.set_setting('ui_prefs', {
        'last_engine': engine,
        'default_subagent': engine,
        'default_subagent_model': model,
        'default_subagent_account': account,
        'default_subagent_effort': 'high',
        'subagent_models': {engine: {'model': model, 'effort': 'high', 'account': account}},
        'engine_models': {engine: {'model': model, 'account': account}},
    })


def _step_provider(db):
    return cp.upsert_custom_provider(
        db, 'STEP', 'https://example.test/v1', 'test-only-gateway-secret', 'openai',
        'direct', ['step-5'], 'step-5', provider_id='step_gateway',
    )


def _gateway_client(db, runner, monkeypatch):
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    return _client(db, runner)


def test_rebind_cli_pi_to_codex_cleans_source_and_migrates_default(hub, monkeypatch):
    """一步换绑 Pi 到 Codex：回收旧目录、清理旧模型并迁移默认子代理。"""
    db, runner = hub
    provider = _step_provider(db)
    pi_account = gb.bind_cli(db, dict(engine='pi', provider_id=provider['id'], name='STEP', activate=True))
    pi_home = ea.ROOT / 'pi' / pi_account
    (pi_home / '保留标记').write_text('旧账号归档', encoding='utf-8')
    _gateway_prefs(db, 'pi', pi_account, 'tailai_gateway/step-5')
    events = _record_events(runner, monkeypatch)

    with _gateway_client(db, runner, monkeypatch) as client:
        response = client.post('/api/gateways/rebind-cli', json={
            'from_engine': 'pi', 'from_account': pi_account, 'to_engine': 'codex',
        })

    assert response.status_code == 200, response.text
    result = response.json()
    codex_account = result['account_id']
    assert result['from_engine'] == 'pi' and result['to_engine'] == 'codex'
    assert pi_account not in gb.bindings(db).get('pi', {})
    assert not pi_home.exists()
    archived, = ea._trash_root().glob(f'pi-{pi_account}-*')
    assert (archived / '保留标记').read_text(encoding='utf-8') == '旧账号归档'
    assert gb.bindings(db)['codex'][codex_account]['provider_id'] == provider['id']
    assert ea.accounts(db, 'codex')['active'] == codex_account
    assert (ea.ROOT / 'codex' / codex_account / gb.CONFIG['codex']).is_file()

    prefs = db.get_setting('ui_prefs')
    assert prefs['subagent_models']['pi']['model'] == ''
    assert prefs['engine_models']['pi']['model'] == ''
    assert prefs['default_subagent'] == 'codex'
    assert prefs['default_subagent_model'] == 'step-5'
    assert prefs['default_subagent_account'] == ''
    assert result['ui_prefs'] == prefs
    assert {event['engine'] for event in events if event.get('type') == 'engine_account_changed'} == {'pi', 'codex'}
    assert len(_sync_events(events)) == 1


def test_rebind_cli_protocol_failure_keeps_source_intact(hub, monkeypatch):
    """目标引擎协议不兼容时返回 400，来源绑定、目录与默认子代理均不变。"""
    db, runner = hub
    provider = cp.upsert_custom_provider(
        db, 'ANTHROPIC', 'https://example.test/v1', 'test-only-anthropic-secret', 'anthropic',
        'direct', ['step-5'], 'step-5', provider_id='anthropic_gateway',
    )
    pi_account = gb.bind_cli(db, dict(engine='pi', provider_id=provider['id'], name='STEP', activate=True))
    _gateway_prefs(db, 'pi', pi_account, 'tailai_gateway/step-5')
    pi_home = ea.ROOT / 'pi' / pi_account
    config = pi_home / gb.CONFIG['pi']
    before_bindings = deepcopy(gb.bindings(db))
    before_accounts = deepcopy(ea.raw_registry(db))
    before_prefs = deepcopy(db.get_setting('ui_prefs'))
    before_config = config.read_bytes()
    events = _record_events(runner, monkeypatch)

    with _gateway_client(db, runner, monkeypatch) as client:
        response = client.post('/api/gateways/rebind-cli', json={
            'from_engine': 'pi', 'from_account': pi_account, 'to_engine': 'codex',
        })

    assert response.status_code == 400, response.text
    assert gb.bindings(db) == before_bindings
    assert ea.raw_registry(db) == before_accounts
    assert db.get_setting('ui_prefs') == before_prefs
    assert config.read_bytes() == before_config
    assert not events


def test_rebind_cli_name_conflict_keeps_both_accounts_intact(hub, monkeypatch):
    """目标引擎同名账号属于其他渠道时中止，来源与目标绑定均不被改动。"""
    db, runner = hub
    source_provider = _step_provider(db)
    target_provider = cp.upsert_custom_provider(
        db, 'OTHER', 'https://other.example.test/v1', 'test-only-other-secret', 'openai',
        'direct', ['other-model'], 'other-model', provider_id='other_gateway',
    )
    pi_account = gb.bind_cli(db, dict(engine='pi', provider_id=source_provider['id'], name='STEP', activate=True))
    codex_account = gb.bind_cli(
        db, dict(engine='codex', provider_id=target_provider['id'], name='STEP', model='other-model', activate=True),
    )
    _gateway_prefs(db, 'pi', pi_account, 'tailai_gateway/step-5')
    pi_home = ea.ROOT / 'pi' / pi_account
    codex_home = ea.ROOT / 'codex' / codex_account
    before_bindings = deepcopy(gb.bindings(db))
    before_accounts = deepcopy(ea.raw_registry(db))
    before_prefs = deepcopy(db.get_setting('ui_prefs'))
    before_pi_config = (pi_home / gb.CONFIG['pi']).read_bytes()
    before_codex_config = (codex_home / gb.CONFIG['codex']).read_bytes()

    with _gateway_client(db, runner, monkeypatch) as client:
        response = client.post('/api/gateways/rebind-cli', json={
            'from_engine': 'pi', 'from_account': pi_account, 'to_engine': 'codex',
        })

    assert response.status_code == 400, response.text
    assert gb.bindings(db) == before_bindings
    assert ea.raw_registry(db) == before_accounts
    assert db.get_setting('ui_prefs') == before_prefs
    assert (pi_home / gb.CONFIG['pi']).read_bytes() == before_pi_config
    assert (codex_home / gb.CONFIG['codex']).read_bytes() == before_codex_config


def test_remove_gateway_account_uses_unified_unbind_cleanup(hub, monkeypatch):
    """从账号移除接口删除网关账号时，同样回收目录并清空失效网关模型。"""
    db, runner = hub
    provider = _step_provider(db)
    pi_account = gb.bind_cli(db, dict(engine='pi', provider_id=provider['id'], name='STEP', activate=True))
    pi_home = ea.ROOT / 'pi' / pi_account
    (pi_home / '保留标记').write_text('旧账号归档', encoding='utf-8')
    _gateway_prefs(db, 'pi', pi_account, 'tailai_gateway/step-5')
    events = _record_events(runner, monkeypatch)

    with _gateway_client(db, runner, monkeypatch) as client:
        response = client.post('/api/engine-accounts/pi/remove', json={'account': pi_account})

    assert response.status_code == 200, response.text
    result = response.json()
    assert pi_account not in gb.bindings(db).get('pi', {})
    assert not pi_home.exists()
    archived, = ea._trash_root().glob(f'pi-{pi_account}-*')
    assert (archived / '保留标记').read_text(encoding='utf-8') == '旧账号归档'
    prefs = db.get_setting('ui_prefs')
    assert prefs['subagent_models']['pi']['model'] == ''
    assert prefs['engine_models']['pi']['model'] == ''
    assert result['ui_prefs']['subagent_models']['pi']['model'] == ''
    assert result['ui_prefs']['engine_models']['pi']['model'] == ''
    assert result['ui_prefs']['default_subagent_model'] == ''
    assert [event['engine'] for event in events if event.get('type') == 'engine_account_changed'] == ['pi']
    assert len(_sync_events(events)) == 1


def test_unbind_pi_then_bind_codex_migrates_default_subagent(hub, monkeypatch):
    """先解绑旧 CLI 再绑定新 CLI：清空 Pi 模型并恢复原默认子代理与深度。"""
    db, runner = hub
    provider = _step_provider(db)
    pi_account = gb.bind_cli(db, dict(engine='pi', provider_id=provider['id'], name='STEP', activate=True))
    _gateway_prefs(db, 'pi', pi_account, 'tailai_gateway/step-5')
    events = _record_events(runner, monkeypatch)
    with _gateway_client(db, runner, monkeypatch) as client:
        response = client.delete(f'/api/gateways/bind-cli/pi/{pi_account}')
        assert response.status_code == 200, response.text
        assert response.json()['ui_prefs']['default_subagent_model'] == ''
        assert db.get_setting('last_unbound_subagent_gateway_v1')['provider_id'] == provider['id']
        response = client.post('/api/gateways/bind-cli', json={
            'engine': 'codex', 'provider_id': provider['id'], 'name': 'STEP', 'model': 'step-5', 'activate': True,
        })
        assert response.status_code == 200, response.text
        assert response.json()['ui_prefs']['default_subagent'] == 'codex'
    prefs = db.get_setting('ui_prefs')
    assert prefs['subagent_models']['pi']['model'] == ''
    assert prefs['engine_models']['pi']['model'] == ''
    assert prefs['default_subagent'] == 'codex'
    assert prefs['default_subagent_model'] == 'step-5'
    assert prefs['default_subagent_account'] == ''
    assert prefs['default_subagent_effort'] == 'high'
    codex_entry = prefs['subagent_models']['codex']
    assert codex_entry == {'model': 'step-5', 'effort': 'high', 'account': ''}
    assert db.get_setting('last_unbound_subagent_gateway_v1') == {}
    assert len(_sync_events(events)) == 2


def test_bind_codex_then_unbind_pi_migrates_to_existing_binding(hub, monkeypatch):
    """先绑定新 CLI 再解绑旧 CLI：直接迁移到同渠道最新的其他引擎绑定。"""
    db, runner = hub
    provider = _step_provider(db)
    codex_account = gb.bind_cli(
        db, dict(engine='codex', provider_id=provider['id'], name='STEP', model='step-5', activate=True),
    )
    pi_account = gb.bind_cli(db, dict(engine='pi', provider_id=provider['id'], name='STEP', activate=True))
    _gateway_prefs(db, 'pi', pi_account, 'tailai_gateway/step-5')
    events = _record_events(runner, monkeypatch)
    with _gateway_client(db, runner, monkeypatch) as client:
        response = client.delete(f'/api/gateways/bind-cli/pi/{pi_account}')
        assert response.status_code == 200, response.text
    prefs = db.get_setting('ui_prefs')
    assert prefs['default_subagent'] == 'codex'
    assert prefs['default_subagent_model'] == 'step-5'
    assert prefs['default_subagent_account'] == ''
    assert prefs['default_subagent_effort'] == 'high'
    assert prefs['subagent_models']['pi']['model'] == ''
    assert prefs['engine_models']['pi']['model'] == ''
    assert prefs['subagent_models']['codex'] == {'model': 'step-5', 'effort': 'high', 'account': ''}
    assert response.json()['ui_prefs'] == prefs
    assert len(_sync_events(events)) == 1
    assert ea.accounts(db, 'codex')['active'] == codex_account


def test_delete_provider_broadcasts_cleared_gateway_model(hub, monkeypatch):
    """删除渠道同样触发解绑同步、广播和响应回传。"""
    db, runner = hub
    provider = _step_provider(db)
    pi_account = gb.bind_cli(db, dict(engine='pi', provider_id=provider['id'], name='STEP', activate=True))
    _gateway_prefs(db, 'pi', pi_account, 'tailai_gateway/step-5')
    events = _record_events(runner, monkeypatch)
    with _gateway_client(db, runner, monkeypatch) as client:
        response = client.delete(f'/api/custom-providers/{provider["id"]}')
    assert response.status_code == 200, response.text
    assert response.json()['ui_prefs']['default_subagent_model'] == ''
    assert response.json()['ui_prefs']['subagent_models']['pi']['model'] == ''
    assert len(_sync_events(events)) == 1


def test_cross_engine_switch_syncs_all_subagent_account_fields(hub, monkeypatch):
    """跨引擎切号：顶层字段、per-engine 条目全部对齐，保留模型与深度。"""
    db, runner = hub
    _seed(db, 'workbuddy', [(SMALL, 'small'), (FIFTH, '账号五')], SMALL)
    _seed(db, 'agy', [(MAIN, 'main')], MAIN)
    # 主审停在 agy，子代理使用 workbuddy 备用账号，属于跨引擎场景。
    _write_prefs(db, last_engine='agy', sub_engine='workbuddy', account=SMALL)
    events = _record_events(runner, monkeypatch)

    with _client(db, runner) as client:
        resp = client.post('/api/engine-accounts/workbuddy/switch', json={'account': FIFTH})
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body['active'] == FIFTH
        # 响应体必须回传 ui_prefs，便于前端就地刷新。
        assert body['ui_prefs']['default_subagent_account'] == FIFTH

    prefs = db.get_setting('ui_prefs')
    assert prefs['default_subagent_account'] == FIFTH
    assert prefs['subagent_models']['workbuddy'] == {'model': MODEL, 'effort': EFFORT, 'account': FIFTH}

    pushed = _sync_events(events)
    assert pushed and pushed[0]['ui_prefs']['default_subagent_account'] == FIFTH

    # 解析函数立即读到新账号，说明反向同步已对派单入口生效。
    cfg = sh.resolve_default_subagent_config(db)
    assert cfg['harness'] == 'workbuddy'
    assert cfg['account'] == FIFTH
    assert cfg['model'] == MODEL
    assert cfg['effort'] == EFFORT


def test_switch_again_realigns_stale_subagent_prefs(hub, monkeypatch):
    """历史错位：active 已是 FIFTH 但偏好仍指向备用账号，再次切号仍会纠正。"""
    db, runner = hub
    _seed(db, 'workbuddy', [(SMALL, 'small'), (FIFTH, '账号五')], FIFTH)
    _write_prefs(db, last_engine='agy', sub_engine='workbuddy', account=SMALL)
    events = _record_events(runner, monkeypatch)

    with _client(db, runner) as client:
        resp = client.post('/api/engine-accounts/workbuddy/switch', json={'account': FIFTH})
        assert resp.status_code == 200, resp.text
        assert resp.json()['ui_prefs']['default_subagent_account'] == FIFTH

    prefs = db.get_setting('ui_prefs')
    assert prefs['default_subagent_account'] == FIFTH
    assert prefs['subagent_models']['workbuddy']['account'] == FIFTH
    assert _sync_events(events)


def test_switch_can_skip_subagent_sync(hub, monkeypatch):
    """显式传 sync_subagent=False 时完全不改 ui_prefs，也不广播。"""
    db, runner = hub
    _seed(db, 'workbuddy', [(SMALL, 'small'), (FIFTH, '账号五')], SMALL)
    _write_prefs(db, last_engine='agy', sub_engine='workbuddy', account=SMALL)
    before = db.get_setting('ui_prefs')
    events = _record_events(runner, monkeypatch)

    with _client(db, runner) as client:
        resp = client.post('/api/engine-accounts/workbuddy/switch',
                           json={'account': FIFTH, 'sync_subagent': False})
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body['active'] == FIFTH
        assert 'ui_prefs' not in body

    assert db.get_setting('ui_prefs') == before
    assert not _sync_events(events)


def test_same_engine_explicit_split_is_preserved(hub, monkeypatch):
    """同引擎刻意分号：主审切走时子代理账号保持独立，不被覆盖。"""
    db, runner = hub
    _seed(db, 'agy', [(MAIN, 'main'), (OTHER, 'other'), (THIRD, 'third')], MAIN)
    _write_prefs(db, last_engine='agy', sub_engine='agy', account=OTHER)
    events = _record_events(runner, monkeypatch)

    with _client(db, runner) as client:
        resp = client.post('/api/engine-accounts/agy/switch', json={'account': THIRD})
        assert resp.status_code == 200, resp.text
        assert resp.json()['active'] == THIRD

    prefs = db.get_setting('ui_prefs')
    assert prefs['default_subagent_account'] == OTHER
    assert prefs['subagent_models']['agy']['account'] == OTHER
    assert not _sync_events(events)


def test_same_engine_default_subagent_follows_switch(hub, monkeypatch):
    """同引擎未分号：子代理沿用的正是主审原账号，切号后跟随同步。"""
    db, runner = hub
    _seed(db, 'agy', [(MAIN, 'main'), (OTHER, 'other')], MAIN)
    _write_prefs(db, last_engine='agy', sub_engine='agy', account=MAIN)
    events = _record_events(runner, monkeypatch)

    with _client(db, runner) as client:
        resp = client.post('/api/engine-accounts/agy/switch', json={'account': OTHER})
        assert resp.status_code == 200, resp.text
        assert resp.json()['active'] == OTHER

    prefs = db.get_setting('ui_prefs')
    assert prefs['default_subagent_account'] == OTHER
    assert prefs['subagent_models']['agy']['account'] == OTHER
    assert _sync_events(events)


def test_remove_in_use_account_realigns_subagent_to_new_active(hub, monkeypatch):
    """删除子代理正在使用的账号时，子代理自动改指新的 active 账号。"""
    db, runner = hub
    _seed(db, 'workbuddy', [(SMALL, 'small'), (FIFTH, '账号五')], FIFTH)
    _write_prefs(db, last_engine='agy', sub_engine='workbuddy', account=FIFTH)
    events = _record_events(runner, monkeypatch)

    with _client(db, runner) as client:
        resp = client.post('/api/engine-accounts/workbuddy/remove', json={'account': FIFTH})
        assert resp.status_code == 200, resp.text
        body = resp.json()
        # 删除当前激活账号后，索引回落到剩余的第一个账号。
        assert body['active'] == SMALL
        assert body['ui_prefs']['default_subagent_account'] == SMALL

    prefs = db.get_setting('ui_prefs')
    assert prefs['default_subagent_account'] == SMALL
    assert prefs['subagent_models']['workbuddy']['account'] == SMALL
    assert _sync_events(events)


def test_switch_next_and_failover_sync_prefs_and_tolerate_mock_db(hub, monkeypatch):
    """switch-next 与自动切号均同步 ui_prefs；缺少设置读写接口的 mock db 不报错。"""
    db, runner = hub
    _seed(db, 'workbuddy', [(MAIN, 'main'), (SPARE, 'spare')], MAIN)
    _write_prefs(db, last_engine='agy', sub_engine='workbuddy', account=MAIN)
    # 备用账号就绪且额度可用，保证 switch-next 一定会切号。
    monkeypatch.setattr(af, 'is_account_ready', lambda *a, **k: True)
    monkeypatch.setattr(af, 'evaluate_account_quota',
                        lambda *a, **k: {'status': 'available', 'score': 1.0, 'reason': ''})
    events = _record_events(runner, monkeypatch)

    with _client(db, runner) as client:
        resp = client.post('/api/engine-accounts/workbuddy/switch-next', json={})
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body['switched'] is True
        assert body['active_account'] == SPARE
        assert body['ui_prefs']['default_subagent_account'] == SPARE

    prefs = db.get_setting('ui_prefs')
    assert prefs['default_subagent_account'] == SPARE
    assert prefs['subagent_models']['workbuddy']['account'] == SPARE
    assert _sync_events(events)

    # 自动切号路径：把激活账号切回主号后同样应反向同步偏好。
    ea.change(db, 'workbuddy', activate=MAIN)
    _write_prefs(db, last_engine='agy', sub_engine='workbuddy', account=MAIN)
    result = af.activate_failover_account(db, 'workbuddy', SPARE)
    assert result['ui_prefs_changed'] is True
    assert result['ui_prefs']['default_subagent_account'] == SPARE
    assert db.get_setting('ui_prefs')['default_subagent_account'] == SPARE

    # 裸 mock db 没有 get_setting/set_setting，同步应安全跳过而不是抛错。
    bare = SimpleNamespace()
    assert ea.sync_subagent_prefs_on_account_change(bare, 'workbuddy', SPARE) == (False, {})
    # 自动切号在无法读写偏好时也不得打断主流程。
    monkeypatch.setattr(ea, 'change', lambda *a, **k: {'active': SPARE, 'items': []})
    bare_result = af.activate_failover_account(bare, 'workbuddy', SPARE)
    assert bare_result['ui_prefs_changed'] is False
    assert bare_result['ui_prefs'] is None
