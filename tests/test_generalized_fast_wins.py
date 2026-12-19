"""泛化快速收口专项测试：多引擎重复绑定、一步换绑与终端查额度配置化。

所有用例仅使用 tmp_path 与假占位值，不触碰真实凭据或生产目录。
"""
import base64
import json
import shlex
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules.cli_runners import ThreadRunManager
from modules.config import ENGINE_SPECS
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pty_manager import valid_embedded_login


@pytest.fixture
def env(tmp_path, monkeypatch):
    """隔离 HOME、账号根目录、回收站与默认账号登录态。"""
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'DATA_DIR', tmp_path)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: False)
    monkeypatch.delenv('DEEPSEEK_API_KEY', raising=False)
    db = HubDatabase(tmp_path / 'db')
    runner = ThreadRunManager(db, LocalExitProxyRouter())
    yield db, runner, home
    db.close()


def _client(db, runner):
    app = build_api_app(db, runner.exit_router, runner)
    return TestClient(app, headers={'X-Real-IP': '100.127.255.255'},
                       client=('127.0.0.1', 50001))


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')
    return path


def _write_json(path: Path, data) -> Path:
    return _write(path, json.dumps(data, ensure_ascii=False))


def _add(db, engine: str, name: str) -> str:
    return ea.change(db, engine, name=name)['items'][-1]['id']


def _slot_home(engine: str, slot: str) -> Path:
    return ea.ROOT / ea._storage_engine(engine) / slot


def _jwt(payload: dict) -> str:
    header = base64.urlsafe_b64encode(json.dumps({'alg': 'none', 'typ': 'JWT'}).encode()).rstrip(b'=').decode()
    body = base64.urlsafe_b64encode(json.dumps(payload).encode()).rstrip(b'=').decode()
    return f'{header}.{body}.signature'


def _rows_for(client, engine: str):
    response = client.get(f'/api/engine-accounts/{engine}')
    assert response.status_code == 200, response.text
    body = response.json()
    return response, body, {row['id']: row for row in body['items']}


def test_duplicate_binding_codex(env):
    db, runner, _home = env
    slot_a = _add(db, 'codex', 'Codex 一号')
    slot_b = _add(db, 'codex', 'Codex 二号')
    secret_token = 'codex-secret-token-123456'
    secret_account = 'codex-account-secret-789'
    for slot in (slot_a, slot_b):
        _write_json(_slot_home('codex', slot) / '.codex' / 'auth.json', {
            'tokens': {'access_token': secret_token, 'account_id': secret_account},
        })
    with _client(db, runner) as client:
        response, _body, rows = _rows_for(client, 'codex')
        for slot, peer in ((slot_a, slot_b), (slot_b, slot_a)):
            assert rows[slot]['duplicate_binding'] is True
            assert rows[slot]['duplicate_peers'] == [rows[peer]['name']]
        assert secret_token not in response.text
        assert secret_account not in response.text
        persisted = json.dumps(db.get_setting(ea.INDEX), ensure_ascii=False)
        assert 'duplicate_binding' not in persisted and secret_account not in persisted


def test_codex_identity_from_id_token_email(env):
    db, runner, _home = env
    slot_a = _add(db, 'codex', 'Codex 邮箱一')
    slot_b = _add(db, 'codex', 'Codex 邮箱二')
    secret_email = 'codex-dup@example.invalid'
    token = _jwt({'email': secret_email})
    for slot in (slot_a, slot_b):
        _write_json(_slot_home('codex', slot) / '.codex' / 'auth.json', {
            'tokens': {'access_token': 'codex-token-only', 'id_token': token},
        })
    with _client(db, runner) as client:
        response, _body, rows = _rows_for(client, 'codex')
        assert rows[slot_a]['duplicate_binding'] is True
        assert rows[slot_b]['duplicate_binding'] is True
        assert rows[slot_a]['duplicate_peers'] == [rows[slot_b]['name']]
        assert secret_email not in response.text


def test_duplicate_binding_claude(env):
    db, runner, _home = env
    slot_a = _add(db, 'claude', 'Claude 一号')
    slot_b = _add(db, 'claude', 'Claude 二号')
    secret_email = 'claude-dup@example.invalid'
    secret_uuid = 'claude-account-uuid-secret'
    secret_org = 'claude-org-uuid-secret'
    secret_token = 'claude-secret-token-123456'
    for slot in (slot_a, slot_b):
        home = _slot_home('claude', slot)
        _write_json(home / '.claude.json', {
            'oauthAccount': {
                'emailAddress': secret_email,
                'accountUuid': secret_uuid,
                'organizationUuid': secret_org,
            },
        })
        _write_json(home / '.claude' / '.credentials.json', {
            'claudeAiOauth': {'accessToken': secret_token},
        })
    with _client(db, runner) as client:
        response, _body, rows = _rows_for(client, 'claude')
        for slot, peer in ((slot_a, slot_b), (slot_b, slot_a)):
            assert rows[slot]['duplicate_binding'] is True
            assert rows[slot]['duplicate_peers'] == [rows[peer]['name']]
        for secret in (secret_email, secret_uuid, secret_org, secret_token):
            assert secret not in response.text


def test_duplicate_binding_agy(env):
    db, runner, _home = env
    slot_a = _add(db, 'agy', 'AGY 一号')
    slot_b = _add(db, 'agy', 'AGY 二号')
    secret_email = 'agy-dup@example.invalid'
    secret_sub = 'agy-sub-secret'
    token = _jwt({'sub': secret_sub, 'email': secret_email})
    for slot in (slot_a, slot_b):
        _write_json(_slot_home('agy', slot) / '.gemini' / 'antigravity-cli'
                    / 'antigravity-oauth-token-unified', {'token': token})
    with _client(db, runner) as client:
        response, _body, rows = _rows_for(client, 'agy')
        for slot, peer in ((slot_a, slot_b), (slot_b, slot_a)):
            assert rows[slot]['duplicate_binding'] is True
            assert rows[slot]['duplicate_peers'] == [rows[peer]['name']]
        assert secret_email not in response.text and secret_sub not in response.text
        assert token not in response.text


def test_duplicate_binding_kimi_oauth(env):
    db, runner, _home = env
    slot_a = _add(db, 'kimi', 'Kimi 一号')
    slot_b = _add(db, 'kimi', 'Kimi 二号')
    secret_email = 'kimi-dup@example.invalid'
    secret_token = 'kimi-secret-token-123456'
    for slot in (slot_a, slot_b):
        _write_json(_slot_home('kimi', slot) / '.kimi-code' / 'credentials' / 'main.json', {
            'access_token': secret_token,
            'email': secret_email,
        })
    with _client(db, runner) as client:
        response, _body, rows = _rows_for(client, 'kimi')
        for slot, peer in ((slot_a, slot_b), (slot_b, slot_a)):
            assert rows[slot]['duplicate_binding'] is True
            assert rows[slot]['duplicate_peers'] == [rows[peer]['name']]
        assert secret_email not in response.text and secret_token not in response.text


def test_kimi_api_key_identity_hashes_real_key(env):
    db, runner, _home = env
    slot_a = _add(db, 'kimi', 'Kimi Key 一号')
    slot_b = _add(db, 'kimi', 'Kimi Key 二号')
    slot_c = _add(db, 'kimi', 'Kimi Key 三号')
    same_key = 'sk-REDACTED'
    other_key = 'sk-REDACTED'
    db.set_setting(ea.scoped('kimi_coding_config', slot_a), {'api_key': same_key, 'masked_key': 'sk-****1111'})
    db.set_setting(ea.scoped('kimi_coding_config', slot_b), {'api_key': same_key, 'masked_key': 'sk-****1111'})
    db.set_setting(ea.scoped('kimi_coding_config', slot_c), {'api_key': other_key, 'masked_key': 'sk-****1111'})
    id_a = ea.account_identity(db, 'kimi', slot_a)
    id_b = ea.account_identity(db, 'kimi', slot_b)
    id_c = ea.account_identity(db, 'kimi', slot_c)
    assert id_a and id_a == id_b
    assert id_c and id_c != id_a
    assert same_key not in json.dumps([id_a, id_b, id_c])
    assert other_key not in json.dumps([id_a, id_b, id_c])
    with _client(db, runner) as client:
        response, _body, rows = _rows_for(client, 'kimi')
        assert rows[slot_a]['duplicate_binding'] is True
        assert rows[slot_b]['duplicate_binding'] is True
        assert rows[slot_c]['duplicate_binding'] is False
        assert same_key not in response.text and other_key not in response.text


def test_duplicate_binding_glm_and_site_isolation(env):
    db, runner, _home = env
    slot_a = _add(db, 'glm', 'GLM 一号')
    slot_b = _add(db, 'glm', 'GLM 二号')
    slot_c = _add(db, 'glm', 'GLM 国际')
    secret_key = 'glm-secret-key-1234567890'
    db.set_setting(ea.scoped('glm_coding_config', slot_a), {'api_key': secret_key, 'site': 'cn'})
    db.set_setting(ea.scoped('glm_coding_config', slot_b), {'api_key': secret_key, 'site': 'cn'})
    db.set_setting(ea.scoped('glm_coding_config', slot_c), {'api_key': secret_key, 'site': 'intl'})
    with _client(db, runner) as client:
        response, _body, rows = _rows_for(client, 'glm')
        for slot, peer in ((slot_a, slot_b), (slot_b, slot_a)):
            assert rows[slot]['duplicate_binding'] is True
            assert rows[slot]['duplicate_peers'] == [rows[peer]['name']]
        assert rows[slot_c]['duplicate_binding'] is False
        assert rows[slot_c]['duplicate_peers'] == []
        assert secret_key not in response.text


@pytest.mark.parametrize('engine', ['codex', 'claude', 'kimi'])
def test_rebind_non_workbuddy_success(engine, env):
    db, runner, _home = env
    slot = _add(db, engine, f'{engine} 换绑槽位')
    home = _slot_home(engine, slot)
    secret = f'{engine}-rebind-secret-token'
    if engine == 'codex':
        auth_file = _write_json(home / '.codex' / 'auth.json', {'access_token': secret})
    elif engine == 'claude':
        auth_file = _write_json(home / '.claude' / '.credentials.json', {
            'claudeAiOauth': {'accessToken': secret}})
    else:
        auth_file = _write_json(home / '.kimi-code' / 'credentials' / 'main.json', {
            'access_token': secret})
        db.set_setting(ea.scoped('kimi_coding_config', slot), {'api_key': 'kimi-db-secret-key'})
    with _client(db, runner) as client:
        response = client.post(f'/api/engine-accounts/{engine}/rebind', json={'account': slot})
        assert response.status_code == 200, response.text
        payload = response.json()
        assert payload.get('rebind_archived') is True
        assert not auth_file.exists()
        assert secret not in response.text
        if engine == 'kimi':
            assert payload.get('has_api_key') is True
        rows = {row['id']: row for row in payload['items']}
        assert rows[slot]['duplicate_binding'] is False
        assert any(ea._trash_root().glob(f'{ea._storage_engine(engine)}-logout-{slot}-*'))


def test_rebind_codex_default_allowed(env):
    db, runner, home = env
    auth_file = _write_json(home / '.codex' / 'auth.json', {'access_token': 'codex-default-secret'})
    with _client(db, runner) as client:
        response = client.post('/api/engine-accounts/codex/rebind', json={'account': 'default'})
        assert response.status_code == 200, response.text
        assert response.json().get('rebind_archived') is True
        assert not auth_file.exists()


def test_rebind_rejects_glm_gateway_and_workbuddy_default(env, monkeypatch):
    db, runner, _home = env
    with _client(db, runner) as client:
        glm_res = client.post('/api/engine-accounts/glm/rebind', json={'account': 'default'})
        assert glm_res.status_code == 400
        assert '智谱' in glm_res.json()['detail']

        codex_slot = _add(db, 'codex', '网关槽位')
        codex_auth = _write_json(_slot_home('codex', codex_slot) / '.codex' / 'auth.json',
                                 {'access_token': 'codex-gateway-secret'})
        db.set_setting(gb.BINDINGS, {'codex': {
            codex_slot: {'name': '网关槽位', 'provider_id': 'custom_mock'},
        }})
        gw_res = client.post('/api/engine-accounts/codex/rebind', json={'account': codex_slot})
        assert gw_res.status_code == 400
        assert '解绑' in gw_res.json()['detail']
        assert codex_auth.is_file()

        monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: True)
        wb_res = client.post('/api/engine-accounts/workbuddy/rebind', json={'account': 'default'})
        assert wb_res.status_code == 400
        assert '默认账号槽位' in wb_res.json()['detail']


def test_engine_specs_usage_tui_and_rebind_config():
    assert ENGINE_SPECS['droid']['usage_tui'] == {
        'cmd': 'timeout 15 {binary} doctor --checks auth --timeout 5000', 'slash': ''}
    for engine in ('agy', 'claude', 'kimi'):
        assert ENGINE_SPECS[engine]['usage_tui']['slash'] == '/usage'
    for engine in ('workbuddy', 'workbuddy_intl'):
        assert ENGINE_SPECS[engine]['usage_tui'] == {'cmd': 'workbuddy', 'slash': '/usage'}
        assert ENGINE_SPECS[engine]['rebind'] == {'enabled': True, 'allow_default': False}
    assert ENGINE_SPECS['codex']['usage_tui'] == {'cmd': 'codex', 'slash': '/status'}
    assert ENGINE_SPECS['muse']['usage_tui'] == {'cmd': 'muse usage', 'slash': ''}
    for engine in ('pi', 'openclaw', 'deepseek'):
        assert ENGINE_SPECS[engine]['usage_tui'] == {'cmd': '{login_cmd}', 'slash': ''}
    assert ENGINE_SPECS['glm']['usage_tui'] is None
    assert ENGINE_SPECS['glm']['rebind'] == {'enabled': False, 'allow_default': False}
    for engine, spec in ENGINE_SPECS.items():
        assert 'usage_tui' in spec, engine
        assert isinstance(spec.get('rebind'), dict), engine
        assert set(spec['rebind']) == {'enabled', 'allow_default'}, engine
        if engine not in ('glm', 'workbuddy', 'workbuddy_intl'):
            assert spec['rebind'] == {'enabled': True, 'allow_default': True}, engine


def test_valid_embedded_login_allows_spec_commands_and_rejects_injection():
    for engine, spec in ENGINE_SPECS.items():
        login_cmd = str(spec.get('login_cmd') or '').strip()
        if login_cmd:
            assert valid_embedded_login(engine, login_cmd), (engine, login_cmd)
        usage_tui = spec.get('usage_tui')
        if isinstance(usage_tui, dict):
            template = usage_tui['cmd']
            binary = str(spec.get('binary') or '')
            rendered = template.replace('{binary}', binary).replace('{login_cmd}', login_cmd)
            assert valid_embedded_login(engine, rendered), (engine, rendered)
            if '{binary}' in template:
                quoted = template.replace('{binary}', shlex.quote(binary)).replace('{login_cmd}', login_cmd)
                assert valid_embedded_login(engine, quoted), (engine, quoted)
        assert not valid_embedded_login(engine, 'bash -i'), engine
        assert not valid_embedded_login(engine, 'codex login --device-auth; id'), engine
