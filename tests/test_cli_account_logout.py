"""全 CLI 账号退出登录专项测试：凭据归档、混合配置清理、权限与 HTTP/前端契约。

所有测试仅使用 tmp_path 与假占位值，不触碰真实凭据或生产目录。
"""
import hashlib
import json
import os
import stat
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes as hr
from modules import slash_commands
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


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
    yield db, home
    db.close()


@pytest.fixture
def http_hub(tmp_path, monkeypatch):
    """HTTP 路由测试夹具：隔离数据库、运行器与默认登录态。"""
    # 不继承宿主机的公网密码模式，确保临时应用保持测试所需的私网免登语义。
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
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


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')
    return path


def _write_json(path: Path, data) -> Path:
    return _write(path, json.dumps(data, ensure_ascii=False))


def _add_account(db, engine: str, name: str = '独立槽位') -> str:
    return ea.change(db, engine, name=name)['items'][-1]['id']


def _assert_trash_permissions(result: dict) -> Path:
    trash = Path(result['trash_dir'])
    assert trash.is_dir()
    assert stat.S_IMODE(trash.stat().st_mode) == 0o700
    for rel in result['files']:
        archived = trash / rel
        assert archived.is_file(), f'归档文件不存在: {rel}'
        assert stat.S_IMODE(archived.stat().st_mode) == 0o600
    return trash


def _write_workbuddy_auth(home: Path, *, uid: str = 'u-fake-1',
                          domain: str = 'www.codebuddy.ai',
                          token: str = 'fake-workbuddy-token') -> Path:
    return _write_json(
        home / '.local' / 'share' / 'CodeBuddyExtension' / 'Data' / 'Public' / 'auth'
        / 'Tencent-Cloud.coding-copilot.info',
        {'auth': {'accessToken': token, 'domain': domain},
         'account': {'uid': uid, 'nickname': '测试槽位'}},
    )


def _prepare_workbuddy_home(home: Path) -> dict:
    auth_file = _write_workbuddy_auth(home)
    local_auth = _write_json(
        home / '.codebuddy' / 'local_storage' / 'entry_auth.info',
        {'accessToken': 'fake-local-auth-token', 'scope': 'test'},
    )
    local_models = _write_json(
        home / '.codebuddy' / 'local_storage' / 'entry_models.info',
        {'models': ['fake-model'], 'updatedAt': 1},
    )
    settings = _write_json(home / '.codebuddy' / 'settings.json', {
        'theme': 'dark',
        'apiKey': 'fake-settings-api-key',
        'accessToken': 'fake-settings-token',
        'env': {'CODEBUDDY_API_KEY': 'fake-env-key', 'PATH': '/usr/bin'},
        'nested': {'apiKey': 'fake-nested-key', 'access_token': 'fake-nested-token', 'keep': 1},
        'keepList': [1, 2],
    })
    settings_local = _write_json(home / '.codebuddy' / 'settings.local.json', {
        'accessToken': 'fake-local-token', 'language': 'zh',
    })
    root_config = _write_json(home / '.codebuddy.json', {
        'apiKey': 'fake-root-key', 'region': 'cn',
    })
    return {
        'auth_file': auth_file,
        'local_auth': local_auth,
        'local_models': local_models,
        'settings': settings,
        'settings_local': settings_local,
        'root_config': root_config,
    }


def _assert_workbuddy_logout(home: Path, result: dict, files: dict) -> None:
    assert result['logged_out'] is True
    assert result['archived'] is True
    rels = set(result['files'])
    assert '.local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info' in rels
    assert '.codebuddy/local_storage/entry_auth.info' in rels
    assert '.codebuddy/settings.json' in rels
    assert '.codebuddy/settings.local.json' in rels
    assert '.codebuddy.json' in rels
    assert '.codebuddy/local_storage/entry_models.info' not in rels
    assert not files['auth_file'].exists()
    assert not files['local_auth'].exists()
    assert files['local_models'].is_file()
    assert files['local_models'].read_text(encoding='utf-8') == json.dumps(
        {'models': ['fake-model'], 'updatedAt': 1}, ensure_ascii=False)

    settings = json.loads(files['settings'].read_text(encoding='utf-8'))
    assert settings['theme'] == 'dark'
    assert settings['keepList'] == [1, 2]
    assert settings['env'] == {'PATH': '/usr/bin'}
    assert settings['nested'] == {'keep': 1}
    assert 'apiKey' not in settings and 'accessToken' not in settings

    local = json.loads(files['settings_local'].read_text(encoding='utf-8'))
    assert local == {'language': 'zh'}
    root = json.loads(files['root_config'].read_text(encoding='utf-8'))
    assert root == {'region': 'cn'}

    trash = _assert_trash_permissions(result)
    backup_settings = json.loads((trash / '.codebuddy/settings.json').read_text(encoding='utf-8'))
    assert backup_settings['apiKey'] == 'fake-settings-api-key'
    backup_local = json.loads((trash / '.codebuddy/settings.local.json').read_text(encoding='utf-8'))
    assert backup_local['accessToken'] == 'fake-local-token'
    backup_root = json.loads((trash / '.codebuddy.json').read_text(encoding='utf-8'))
    assert backup_root['apiKey'] == 'fake-root-key'
    assert usage_core.inspect_workbuddy_local_auth(home)['logged_in'] is False


def test_logout_kimi_default_and_slots(env):
    db, home = env
    # 默认槽位：覆盖 .kimi-code 凭据、旧版 .kimi 凭据、含凭据根 JSON、非凭据 JSON、region/skills 与 config.toml。
    _write_json(home / '.kimi-code' / 'credentials' / 'main.json', {
        'access_token': 'fake-kimi-token-1', 'region': 'global'})
    _write_json(home / '.kimi' / 'credentials' / 'legacy.json', {
        'access_token': 'fake-kimi-token-2'})
    _write_json(home / '.kimi' / 'cred.json', {'api_key': 'fake-kimi-token-3'})
    _write_json(home / '.kimi' / 'settings.json', {'theme': 'dark'})
    _write(home / '.kimi-code' / 'region', 'global\n')
    _write(home / '.kimi-code' / 'skills' / 'demo' / 'SKILL.md', '# demo\n')
    config_text = (
        'model = "kimi-for-coding"\n'
        '[providers.moonshot]\n'
        'api_key = "fake-kimi-config-key"\n'
        'base_url = "https://example.invalid/v1"\n'
    )
    _write(home / '.kimi-code' / 'config.toml', config_text)
    db.set_setting('kimi_coding_config', {'api_key': 'fake-db-key'})
    assert usage_core.has_local_auth(home, 'kimi') is True

    result = ea.logout_engine_account(db, 'kimi', 'default')
    assert result['logged_out'] is True and result['archived'] is True
    assert result['has_api_key'] is True
    rels = set(result['files'])
    assert {
        '.kimi-code/credentials/main.json',
        '.kimi/credentials/legacy.json',
        '.kimi/cred.json',
        '.kimi-code/config.toml',
    } <= rels
    assert '.kimi/settings.json' not in rels
    assert not (home / '.kimi-code' / 'credentials' / 'main.json').exists()
    assert not (home / '.kimi' / 'credentials' / 'legacy.json').exists()
    assert not (home / '.kimi' / 'cred.json').exists()
    assert json.loads((home / '.kimi' / 'settings.json').read_text(encoding='utf-8')) == {'theme': 'dark'}
    assert (home / '.kimi-code' / 'region').read_text(encoding='utf-8') == 'global\n'
    assert (home / '.kimi-code' / 'skills' / 'demo' / 'SKILL.md').read_text(encoding='utf-8') == '# demo\n'

    cleaned_config = (home / '.kimi-code' / 'config.toml').read_text(encoding='utf-8')
    assert 'api_key' not in cleaned_config
    assert 'model = "kimi-for-coding"' in cleaned_config
    assert 'base_url = "https://example.invalid/v1"' in cleaned_config
    trash = _assert_trash_permissions(result)
    backup_config = (trash / '.kimi-code' / 'config.toml').read_text(encoding='utf-8')
    assert 'api_key = "fake-kimi-config-key"' in backup_config
    assert usage_core.has_local_auth(home, 'kimi') is False

    # 独立槽位：无 DB 专属 Key 时 has_api_key=False。
    slot = _add_account(db, 'kimi', '独立槽位')
    slot_home = ea.ROOT / 'kimi' / slot
    _write_json(slot_home / '.kimi-code' / 'credentials' / 'main.json', {
        'access_token': 'fake-kimi-slot-token'})
    slot_result = ea.logout_engine_account(db, 'kimi', slot)
    assert slot_result['archived'] is True
    assert slot_result['has_api_key'] is False
    assert not (slot_home / '.kimi-code' / 'credentials' / 'main.json').exists()
    _assert_trash_permissions(slot_result)

    # 独立槽位：配置 DB 专属 Key 时 has_api_key=True。
    keyed_slot = _add_account(db, 'kimi', '带 Key 槽位')
    keyed_home = ea.ROOT / 'kimi' / keyed_slot
    _write_json(keyed_home / '.kimi-code' / 'credentials' / 'main.json', {
        'access_token': 'fake-kimi-keyed-token'})
    db.set_setting(ea.scoped('kimi_coding_config', keyed_slot), {'api_key': 'fake-slot-db-key'})
    keyed_result = ea.logout_engine_account(db, 'kimi', keyed_slot)
    assert keyed_result['archived'] is True
    assert keyed_result['has_api_key'] is True
    _assert_trash_permissions(keyed_result)


def test_logout_claude_archives_credentials_and_cleans_config(env):
    db, home = env
    creds = _write_json(home / '.claude' / '.credentials.json', {'token': 'fake-claude-token'})
    original = {
        'oauthAccount': {'email': 'fake@example.invalid'},
        'theme': 'dark',
        'projects': {'/fake/project': {'allowed': True}},
    }
    claude_json = _write_json(home / '.claude.json', original)
    assert usage_core.has_local_auth(home, 'claude') is True

    result = ea.logout_engine_account(db, 'claude', 'default')
    assert result['archived'] is True
    assert {'.claude/.credentials.json', '.claude.json'} <= set(result['files'])
    assert not creds.exists()
    cleaned = json.loads(claude_json.read_text(encoding='utf-8'))
    assert 'oauthAccount' not in cleaned
    assert cleaned == {'theme': 'dark', 'projects': {'/fake/project': {'allowed': True}}}
    trash = _assert_trash_permissions(result)
    assert json.loads((trash / '.claude.json').read_text(encoding='utf-8')) == original
    assert json.loads((trash / '.claude/.credentials.json').read_text(encoding='utf-8')) == {
        'token': 'fake-claude-token'}
    assert usage_core.has_local_auth(home, 'claude') is False


def _prepare_engine_home(engine: str, home: Path) -> dict:
    files = {}
    if engine == 'codex':
        files['auth'] = _write_json(home / '.codex' / 'auth.json', {'access_token': 'fake-codex-token'})
        files['keep'] = _write(home / '.codex' / 'config.toml', 'model = "fake-codex-model"\n')
    elif engine == 'agy':
        files['token'] = _write(home / '.gemini' / 'antigravity-cli' / 'antigravity-oauth-token',
                                'fake-agy-token')
        files['unified'] = _write(home / '.gemini' / 'antigravity-cli'
                                  / 'antigravity-oauth-token-unified', 'fake-agy-unified-token')
        files['oauth'] = _write_json(home / '.gemini' / 'oauth_creds.json',
                                     {'access_token': 'fake-agy-oauth-token'})
        files['keep'] = _write_json(home / '.gemini' / 'settings.json', {'theme': 'dark'})
    elif engine == 'droid':
        files['file'] = _write(home / '.factory' / 'auth.v2.file', 'fake-droid-file')
        files['key'] = _write(home / '.factory' / 'auth.v2.key', 'fake-droid-key')
        files['auth'] = _write_json(home / '.factory' / 'auth.json', {'token': 'fake-droid-token'})
        files['keep'] = _write_json(home / '.factory' / 'settings.json', {'theme': 'dark'})
    elif engine == 'muse':
        files['config'] = _write_json(home / '.config' / 'muse' / 'auth.json',
                                      {'access_token': 'fake-muse-token'})
        files['dot'] = _write_json(home / '.muse' / 'auth.json', {'access_token': 'fake-muse-token-2'})
        files['local'] = _write_json(home / '.local' / 'share' / 'muse' / 'auth.json',
                                     {'api_key': 'fake-muse-token-3'})
        files['keep'] = _write_json(home / '.config' / 'muse' / 'config.json', {'theme': 'dark'})
    elif engine == 'deepseek':
        files['creds'] = _write(home / '.dsh' / '.credentials.yaml', 'api_key: fake-dsh-key\n')
        files['env'] = _write(home / '.dsh' / '.env',
                              'DEEPSEEK_API_KEY=fake-dsh-env-key\nKEEP_ME=keep-value\n')
        files['keep'] = _write_json(home / '.dsh' / 'config.json', {'theme': 'dark'})
    elif engine == 'pi':
        files['auth'] = _write_json(home / '.pi' / 'agent' / 'auth.json',
                                    {'openai': 'fake-pi-token'})
        files['models'] = _write_json(home / '.pi' / 'agent' / 'models.json', {
            'providers': {
                'openai': {'apiKey': 'fake-pi-key', 'baseUrl': 'https://example.invalid/v1',
                           'models': [{'id': 'fake-model'}]},
                'other': {'baseUrl': 'https://other.invalid'},
            },
            'theme': 'dark',
        })
    elif engine == 'openclaw':
        files['profiles'] = _write_json(home / '.openclaw' / 'auth-profiles.json',
                                        {'profiles': {'p1': {'token': 'fake-oc-token'}}})
        files['agent'] = _write_json(home / '.openclaw' / 'agents' / 'a1' / 'agent'
                                     / 'auth-profiles.json',
                                     {'profiles': {'p1': {'token': 'fake-oc-agent-token'}}})
        files['config'] = _write_json(home / '.openclaw' / 'openclaw.json', {
            'auth': {'profiles': {'p1': {'token': 'fake-oc-token'}}, 'mode': 'oauth'},
            'env': {'OPENAI_API_KEY': 'fake-oc-env-key', 'KEEP_VAR': 'keep'},
            'theme': 'dark',
        })
    else:
        raise AssertionError(engine)
    return files


def _assert_engine_logout(engine: str, home: Path, result: dict, files: dict) -> None:
    assert result['logged_out'] is True
    assert result['archived'] is True
    rels = set(result['files'])
    trash = _assert_trash_permissions(result)
    if engine == 'codex':
        assert '.codex/auth.json' in rels
        assert not files['auth'].exists()
        assert files['keep'].read_text(encoding='utf-8') == 'model = "fake-codex-model"\n'
        assert usage_core.has_local_auth(home, 'codex') is False
    elif engine == 'agy':
        expected = {
            '.gemini/antigravity-cli/antigravity-oauth-token',
            '.gemini/antigravity-cli/antigravity-oauth-token-unified',
            '.gemini/oauth_creds.json',
        }
        assert expected <= rels
        for key in ('token', 'unified', 'oauth'):
            assert not files[key].exists()
        assert json.loads(files['keep'].read_text(encoding='utf-8')) == {'theme': 'dark'}
        assert usage_core.has_local_auth(home, 'agy') is False
    elif engine == 'droid':
        assert {'.factory/auth.v2.file', '.factory/auth.v2.key', '.factory/auth.json'} <= rels
        for key in ('file', 'key', 'auth'):
            assert not files[key].exists()
        assert json.loads(files['keep'].read_text(encoding='utf-8')) == {'theme': 'dark'}
        assert usage_core.has_local_auth(home, 'droid') is False
    elif engine == 'muse':
        expected = {
            '.config/muse/auth.json',
            '.muse/auth.json',
            '.local/share/muse/auth.json',
        }
        assert expected <= rels
        for key in ('config', 'dot', 'local'):
            assert not files[key].exists()
        assert json.loads(files['keep'].read_text(encoding='utf-8')) == {'theme': 'dark'}
        assert usage_core.has_local_auth(home, 'muse') is False
    elif engine == 'deepseek':
        assert '.dsh/.credentials.yaml' in rels
        assert '.dsh/.env' in rels
        assert not files['creds'].exists()
        cleaned_env = files['env'].read_text(encoding='utf-8')
        assert 'DEEPSEEK_API_KEY' not in cleaned_env
        assert 'KEEP_ME=keep-value' in cleaned_env
        backup_env = (trash / '.dsh' / '.env').read_text(encoding='utf-8')
        assert 'DEEPSEEK_API_KEY=fake-dsh-env-key' in backup_env
        assert json.loads(files['keep'].read_text(encoding='utf-8')) == {'theme': 'dark'}
        assert usage_core.has_local_auth(home, 'deepseek') is False
    elif engine == 'pi':
        assert '.pi/agent/auth.json' in rels
        assert '.pi/agent/models.json' in rels
        assert not files['auth'].exists()
        models = json.loads(files['models'].read_text(encoding='utf-8'))
        assert models['theme'] == 'dark'
        assert models['providers']['openai']['baseUrl'] == 'https://example.invalid/v1'
        assert models['providers']['openai']['models'] == [{'id': 'fake-model'}]
        assert 'apiKey' not in models['providers']['openai']
        assert models['providers']['other'] == {'baseUrl': 'https://other.invalid'}
        backup_models = json.loads((trash / '.pi/agent/models.json').read_text(encoding='utf-8'))
        assert backup_models['providers']['openai']['apiKey'] == 'fake-pi-key'
    elif engine == 'openclaw':
        assert {
            '.openclaw/auth-profiles.json',
            '.openclaw/agents/a1/agent/auth-profiles.json',
            '.openclaw/openclaw.json',
        } <= rels
        assert not files['profiles'].exists()
        assert not files['agent'].exists()
        config = json.loads(files['config'].read_text(encoding='utf-8'))
        assert config['theme'] == 'dark'
        assert config['auth'] == {'mode': 'oauth'}
        assert config['env'] == {'KEEP_VAR': 'keep'}
        backup_config = json.loads((trash / '.openclaw/openclaw.json').read_text(encoding='utf-8'))
        assert backup_config['auth']['profiles']['p1']['token'] == 'fake-oc-token'
        assert backup_config['env']['OPENAI_API_KEY'] == 'fake-oc-env-key'
    else:
        raise AssertionError(engine)


@pytest.mark.parametrize('engine', ['codex', 'agy', 'droid', 'muse', 'deepseek', 'pi', 'openclaw'])
def test_logout_engine_archives_and_cleans_config(engine, env):
    db, home = env
    # 默认槽位
    files = _prepare_engine_home(engine, home)
    result = ea.logout_engine_account(db, engine, 'default')
    _assert_engine_logout(engine, home, result, files)

    # 独立槽位
    slot = _add_account(db, engine, '独立槽位')
    slot_home = ea.ROOT / ea._storage_engine(engine) / slot
    files = _prepare_engine_home(engine, slot_home)
    slot_result = ea.logout_engine_account(db, engine, slot)
    _assert_engine_logout(engine, slot_home, slot_result, files)


def test_logout_workbuddy_default_and_slots(env):
    db, home = env
    files = _prepare_workbuddy_home(home)
    result = ea.logout_engine_account(db, 'workbuddy', 'default')
    _assert_workbuddy_logout(home, result, files)

    slot = _add_account(db, 'workbuddy', '国内槽位')
    slot_home = ea.ROOT / 'workbuddy' / slot
    files = _prepare_workbuddy_home(slot_home)
    slot_result = ea.logout_engine_account(db, 'workbuddy', slot)
    _assert_workbuddy_logout(slot_home, slot_result, files)

    intl_slot = _add_account(db, 'workbuddy_intl', '国际槽位')
    intl_home = ea.ROOT / 'workbuddy' / intl_slot
    files = _prepare_workbuddy_home(intl_home)
    intl_result = ea.logout_engine_account(db, 'workbuddy_intl', intl_slot)
    _assert_workbuddy_logout(intl_home, intl_result, files)


@pytest.mark.parametrize('engine', [
    'kimi', 'claude', 'codex', 'agy', 'droid', 'muse', 'deepseek', 'pi', 'openclaw', 'workbuddy',
])
def test_logout_without_credentials_is_lazy(engine, env):
    db, home = env
    # 默认槽位无凭据：不创建空回收站目录。
    default_result = ea.logout_engine_account(db, engine, 'default')
    assert default_result == {
        'logged_out': False,
        'archived': False,
        'files': [],
        'trash_dir': '',
        'has_api_key': False,
    }
    assert not ea._trash_root().exists()

    # 独立空槽位同样惰性。
    slot = _add_account(db, engine, '空槽位')
    slot_result = ea.logout_engine_account(db, engine, slot)
    assert slot_result['archived'] is False
    assert slot_result['logged_out'] is False
    assert slot_result['files'] == []
    assert slot_result['trash_dir'] == ''
    assert slot_result['has_api_key'] is False
    assert not ea._trash_root().exists()


def test_logout_rejects_symlink_escape(env, tmp_path):
    db, home = env
    outside = tmp_path / 'outside'
    outside.mkdir()
    outside_secret = _write_json(outside / 'auth.json', {'access_token': 'fake-outside-token'})

    # 文件符号链接逃逸：拒绝归档且外部文件保持不变。
    slot = _add_account(db, 'codex', '软链槽位')
    slot_home = ea.ROOT / 'codex' / slot
    link_dir = slot_home / '.codex'
    link_dir.mkdir(parents=True)
    (link_dir / 'auth.json').symlink_to(outside_secret)
    result = ea.logout_engine_account(db, 'codex', slot)
    assert result['archived'] is False
    assert result['files'] == []
    assert result['trash_dir'] == ''
    assert outside_secret.is_file()
    assert json.loads(outside_secret.read_text(encoding='utf-8')) == {
        'access_token': 'fake-outside-token'}
    assert not ea._trash_root().exists()

    # 目录符号链接逃逸：Kimi 凭据目录指向槽位外时同样拒绝。
    outside_kimi = tmp_path / 'outside-kimi'
    _write_json(outside_kimi / 'credentials' / 'main.json', {'access_token': 'fake-outside-kimi'})
    kimi_slot = _add_account(db, 'kimi', '软链 Kimi 槽位')
    kimi_home = ea.ROOT / 'kimi' / kimi_slot
    (kimi_home / '.kimi-code').symlink_to(outside_kimi, target_is_directory=True)
    kimi_result = ea.logout_engine_account(db, 'kimi', kimi_slot)
    assert kimi_result['archived'] is False
    assert kimi_result['files'] == []
    assert kimi_result['trash_dir'] == ''
    assert (outside_kimi / 'credentials' / 'main.json').is_file()
    assert not ea._trash_root().exists()


def test_logout_rejects_glm(env):
    db, _home = env
    with pytest.raises(ValueError, match='智谱'):
        ea.logout_engine_account(db, 'glm', 'default')
    assert not ea._trash_root().exists()


def test_http_logout_success_invalidates_and_broadcasts(http_hub, monkeypatch):
    db, runner, _home = http_hub
    slot = _add_account(db, 'kimi', 'HTTP 槽位')
    slot_home = ea.ROOT / 'kimi' / slot
    cred = _write_json(slot_home / '.kimi-code' / 'credentials' / 'main.json', {
        'access_token': 'fake-http-token'})
    db.set_setting(ea.scoped('kimi_coding_config', slot), {'api_key': 'fake-http-db-key'})

    calls = {'close': 0, 'invalidate_auth': 0, 'quota': 0}

    async def fake_close():
        calls['close'] += 1

    monkeypatch.setattr(hr, 'close_cli_pools', fake_close)
    monkeypatch.setattr(
        runner, 'invalidate_auth_cache',
        lambda: calls.__setitem__('invalidate_auth', calls['invalidate_auth'] + 1),
    )
    original_invalidate = usage_core.QuotaInspector.invalidate_cache

    def recording_invalidate(self):
        calls['quota'] += 1
        return original_invalidate(self)

    monkeypatch.setattr(usage_core.QuotaInspector, 'invalidate_cache', recording_invalidate)
    app = build_api_app(db, runner.exit_router, runner)
    events = []
    monkeypatch.setattr(runner, 'broadcast_global', events.append)
    baseline = dict(calls)
    client = TestClient(app, headers={'X-Real-IP': '100.127.255.255'},
                        client=('127.0.0.1', 50001))
    try:
        response = client.post('/api/engine-accounts/kimi/logout', json={'account': slot})
        assert response.status_code == 200, response.text
        data = response.json()
        assert data['logout_archived'] is True
        assert data['logout_files_count'] >= 1
        assert data['has_api_key'] is True
        assert any(item['id'] == slot for item in data['items'])
        assert calls['close'] - baseline['close'] == 1
        assert calls['invalidate_auth'] - baseline['invalidate_auth'] == 1
        assert calls['quota'] - baseline['quota'] >= 1
        changed = [
            event for event in events
            if event.get('type') == 'engine_account_changed' and event.get('engine') == 'kimi'
        ]
        assert changed
        assert any(item['id'] == slot for item in changed[-1]['group']['items'])
        assert not cred.exists()
        assert any(ea._trash_root().glob(f'kimi-logout-{slot}-*'))
    finally:
        client.close()


def test_http_logout_rejects_gateway_bound_account(http_hub, monkeypatch):
    db, runner, _home = http_hub
    slot = _add_account(db, 'codex', '网关槽位')
    slot_home = ea.ROOT / 'codex' / slot
    auth_file = _write_json(slot_home / '.codex' / 'auth.json', {'access_token': 'fake-gw-token'})
    db.set_setting(gb.BINDINGS, {'codex': {slot: {'name': '网关槽位', 'provider_id': 'custom_mock'}}})
    calls = []

    async def fake_close():
        calls.append(True)

    monkeypatch.setattr(hr, 'close_cli_pools', fake_close)
    app = build_api_app(db, runner.exit_router, runner)
    client = TestClient(app, headers={'X-Real-IP': '100.127.255.255'},
                        client=('127.0.0.1', 50001))
    try:
        response = client.post('/api/engine-accounts/codex/logout', json={'account': slot})
        assert response.status_code == 400
        assert '解绑' in response.json()['detail']
        assert auth_file.is_file()
        assert calls == []
    finally:
        client.close()


def test_http_workbuddy_rebind_default_rejected_and_slot_closes_pools(http_hub, monkeypatch):
    db, runner, _home = http_hub
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: True)
    slot = _add_account(db, 'workbuddy', '换绑槽位')
    slot_home = ea.ROOT / 'workbuddy' / slot
    auth_file = _write_workbuddy_auth(slot_home)
    calls = []

    async def fake_close():
        calls.append(True)

    monkeypatch.setattr(hr, 'close_cli_pools', fake_close)
    app = build_api_app(db, runner.exit_router, runner)
    client = TestClient(app, headers={'X-Real-IP': '100.127.255.255'},
                        client=('127.0.0.1', 50001))
    try:
        rejected = client.post('/api/engine-accounts/workbuddy/rebind',
                               json={'account': 'default'})
        assert rejected.status_code == 400
        assert '默认账号槽位' in rejected.json()['detail']
        assert calls == []

        rebound = client.post('/api/engine-accounts/workbuddy/rebind',
                              json={'account': slot})
        assert rebound.status_code == 200, rebound.text
        assert rebound.json()['rebind_archived'] is True
        assert calls == [True]
        assert not auth_file.exists()
    finally:
        client.close()


def test_kimi_logout_slash_commands():
    assert 'logout' in slash_commands.TERMINAL['kimi'].split()
    assert 'logout' in slash_commands.CLI_DIRECT_COMMANDS['kimi']


def test_built_app_js_contains_logout_flow():
    js = (Path(__file__).resolve().parents[1] / 'static' / 'app.js').read_text(encoding='utf-8')
    assert "form.id === 'accountEditForm' && (form.dataset?.action === 'remove' || form.dataset?.action === 'logout')" in js
    assert "action==='rename'||action==='remove'||action==='logout'" in js
    assert "action('logout','退出登录','is-danger')" in js
    assert 'data-account-action="${key}"' in js
    assert "accountUrl(engine)+'/logout'" in js
    assert 'logout_archived' in js
    assert 'logout_files_count' in js or 'has_api_key' in js


def test_built_app_js_keeps_account_edit_inline_and_preserves_on_refresh():
    js = (Path(__file__).resolve().parents[1] / 'static' / 'app.js').read_text(encoding='utf-8')
    assert 'data-account-row-id="${id}"' in js
    assert 'data-account-row-edit-slot="${id}"' in js
    row_markup = js.split('const html=`<div class="option-row account-row', 1)[1].split('return {id:', 1)[0]
    assert row_markup.index('<div class="quota-actions">') < row_markup.index('data-account-row-edit-slot="${id}"') < row_markup.index('${quotaStrip}')
    assert 'account-inline-confirm is-danger-confirm' in js
    assert 'account-inline-confirm is-inline-edit' in js
    assert "'solid-btn is-danger-solid'" in js
    assert 'class="quota-actions account-inline-confirm-actions"' in js
    assert "panel.querySelector('#accountEditForm')?.remove?.()" in js
    assert 'el.dataset.accountRowEditSlot===id' in js
    assert "panel.querySelector('[data-account-edit-slot]')" in js
    assert "editing.classList.add('is-restored')" in js
    assert 'activeElement.focus?.({preventScroll:true})' in js
    assert "form.scrollIntoView?.({block:'nearest'" in js


def test_account_inline_confirm_styles_are_distinct_and_motion_safe():
    css = (Path(__file__).resolve().parents[1] / 'static' / 'app.css').read_text(encoding='utf-8')
    inline = '.account-row-edit-slot {' + css.split('.account-row-edit-slot {', 1)[1].split('.account-quota-strip progress', 1)[0]
    assert '.account-row-edit-slot { flex: 1 1 100%; width: 100%; min-width: 0; }' in inline
    assert '.account-row-edit-slot:empty { display: none; }' in inline
    assert 'background: color-mix(in srgb, var(--err) 8%, var(--surface));' in inline
    assert 'border: 1px solid color-mix(in srgb, var(--err) 42%, var(--line));' in inline
    assert '.account-inline-confirm.is-inline-edit .clean-input { font-size: 16px;' in inline
    assert '.account-inline-confirm.is-restored { animation: none; }' in inline
    assert '@media (prefers-reduced-motion: reduce)' in inline
    assert '@keyframes account-inline-confirm-enter' in inline
    assert '@media (hover: hover) and (pointer: fine)' in inline
    assert 'transition: all' not in inline
    assert 'border-inline-start' not in inline


def test_static_asset_cache_hashes_match_built_assets():
    static = Path(__file__).resolve().parents[1] / 'static'
    js_hash = hashlib.sha256((static / 'app.js').read_bytes()).hexdigest()[:10]
    css_hash = hashlib.sha256((static / 'app.css').read_bytes()).hexdigest()[:10]
    sw_hash = hashlib.sha256(f'{js_hash}:{css_hash}'.encode()).hexdigest()[:10]
    html = (static / 'index.html').read_text(encoding='utf-8')
    sw = (static / 'sw.js').read_text(encoding='utf-8')
    assert f'/static/app.js?v={js_hash}' in html
    assert f'/static/app.css?v={css_hash}' in html
    assert f"const SHELL = 'tailai-shell-{sw_hash}';" in sw
    assert f"const STATIC = 'tailai-static-{sw_hash}';" in sw
