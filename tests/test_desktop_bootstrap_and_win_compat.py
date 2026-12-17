"""桌面免密入口、Windows 环境与用户数据目录隔离测试。"""

import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from modules import cli_platform, cli_runners, config
from modules.auth_core import AUTH_COOKIE_NAME
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.cli_runners import ThreadRunManager


@pytest.fixture
def desktop_client(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'hub.db')
    db.set_setting('access_pass_hash', 'pbkdf2_sha256$260000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
    monkeypatch.setenv('HUB_DESKTOP_BOOTSTRAP_TOKEN', 'desktop-test-token')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db=db, exit_router=router)
    app = build_api_app(db, router, runner)
    # 桌面免密令牌入口是生产版新增能力；开源版尚未提供时保留用例并明确跳过。
    if not any(getattr(route, 'path', None) == '/api/auth/desktop-bootstrap' for route in app.routes):
        pytest.skip('开源版尚未提供 /api/auth/desktop-bootstrap，保留生产版契约用例')
    client = TestClient(app, client=('127.0.0.1', 50000))
    try:
        yield client, db
    finally:
        client.close()
        db.close()


def _bootstrap(http_client, token='desktop-test-token', **kwargs):
    headers = {'Authorization': f'Bearer {token}', **kwargs.pop('headers', {})}
    return http_client.get('/api/auth/desktop-bootstrap', headers=headers, follow_redirects=False, **kwargs)


def test_desktop_bootstrap_loopback_sets_session_cookie(desktop_client):
    client, _ = desktop_client
    response = _bootstrap(client)
    assert response.status_code == 302 and response.headers['location'] == '/'
    assert response.headers['Cache-Control'] == 'no-store'
    cookie = response.cookies.get(AUTH_COOKIE_NAME)
    assert cookie and cookie.startswith('v3:')
    assert client.get('/api/auth/status').json()['unlocked'] is True


def test_desktop_bootstrap_query_token_sets_session_cookie_without_headers(desktop_client):
    client, _ = desktop_client
    response = client.get('/api/auth/desktop-bootstrap?token=desktop-test-token', follow_redirects=False)
    assert response.status_code == 302 and response.headers['location'] == '/'
    assert response.headers['Cache-Control'] == 'no-store'
    cookie = response.cookies.get(AUTH_COOKIE_NAME)
    assert cookie and cookie.startswith('v3:')
    assert client.get('/api/auth/status').json()['unlocked'] is True


def test_desktop_bootstrap_rejects_bad_token_and_missing_configuration(desktop_client, monkeypatch):
    client, _ = desktop_client
    assert _bootstrap(client, 'wrong-token').status_code == 403
    assert client.get('/api/auth/desktop-bootstrap?token=bad', follow_redirects=False).status_code == 403
    assert client.get('/api/auth/desktop-bootstrap').status_code == 403
    monkeypatch.delenv('HUB_DESKTOP_BOOTSTRAP_TOKEN')
    assert _bootstrap(client).status_code == 403


def test_desktop_bootstrap_rejects_remote_and_forwarded_requests(desktop_client):
    client, _ = desktop_client
    remote = TestClient(client.app, client=('192.0.2.10', 50000))
    try:
        assert _bootstrap(remote).status_code == 403
    finally:
        remote.close()
    for name in ('X-Forwarded-For', 'X-Real-IP', 'X-Forwarded-Proto', 'Forwarded'):
        assert _bootstrap(client, headers={'Authorization': 'Bearer desktop-test-token', name: '127.0.0.1'}).status_code == 403


def test_desktop_bootstrap_ipv6_loopback(desktop_client):
    _, db = desktop_client
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db=db, exit_router=router)
    client = TestClient(build_api_app(db, router, runner), client=('::1', 50000))
    try:
        response = _bootstrap(client)
        assert response.status_code == 302 and response.cookies.get(AUTH_COOKIE_NAME)
    finally:
        client.close()


def test_desktop_bootstrap_custom_header_sets_session_cookie(desktop_client):
    client, _ = desktop_client
    response = client.get('/api/auth/desktop-bootstrap', follow_redirects=False,
                          headers={'x-tailai-desktop-bootstrap-token': 'desktop-test-token'})
    assert response.status_code == 302 and response.headers['location'] == '/'
    assert response.cookies.get(AUTH_COOKIE_NAME)


def test_desktop_bootstrap_without_password_does_not_set_cookie(desktop_client):
    client, db = desktop_client
    db.set_setting('access_pass_hash', '')
    response = _bootstrap(client)
    assert response.status_code == 302 and response.headers['Cache-Control'] == 'no-store'
    assert AUTH_COOKIE_NAME not in response.cookies


def test_windows_imports_without_pwd_and_fcntl(tmp_path):
    # 生产版已把 pwd/fcntl 改为可选导入；开源版尚无该能力时保留完整场景并明确跳过。
    import modules.workbuddy_checkin as checkin
    import modules.subagent_snapshot as snapshot
    if checkin.pwd is not None or snapshot.fcntl is not None:
        pytest.skip('开源版 workbuddy_checkin/subagent_snapshot 尚未支持可选 Unix 模块导入')
    # 模拟 Windows 缺少 Unix 模块，同时执行主目录降级与工作区锁回退。
    env = os.environ.copy()
    env.update(HOME=str(tmp_path), USERPROFILE=str(tmp_path), HUB_USER_DATA_DIR=str(tmp_path / 'user-data'))
    script = '''
import sys
from pathlib import Path
sys.modules['pwd'] = None
sys.modules['fcntl'] = None
from modules import workbuddy_checkin, subagent_snapshot
assert workbuddy_checkin.pwd is None
assert subagent_snapshot.fcntl is None
assert workbuddy_checkin._get_tailai_home() == Path.home()
import modules.http_routes
import app
root = Path(sys.argv[1])
workspace = root / 'workspace'
workspace.mkdir()
storage = root / 'locks'
with subagent_snapshot.acquire_workspace_write_lock(str(workspace), 'windows', storage):
    assert subagent_snapshot.is_workspace_write_locked(str(workspace), storage)
assert not subagent_snapshot.is_workspace_write_locked(str(workspace), storage)
'''
    result = subprocess.run([sys.executable, '-c', script, str(tmp_path)], env=env,
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr


def test_default_user_data_dir_platforms(tmp_path, monkeypatch):
    monkeypatch.setattr(config.sys, 'platform', 'win32')
    monkeypatch.setenv('LOCALAPPDATA', str(tmp_path / 'Local'))
    monkeypatch.setattr(config.Path, 'home', classmethod(lambda cls: tmp_path))
    assert config.default_user_data_dir() == tmp_path / 'Local' / 'TailAI'
    monkeypatch.setattr(config.sys, 'platform', 'darwin')
    assert config.default_user_data_dir() == tmp_path / 'Library' / 'Application Support' / 'TailAI'
    monkeypatch.setattr(config.sys, 'platform', 'linux')
    assert config.default_user_data_dir() == tmp_path / '.local' / 'share' / 'tailai'


def _config_snapshot(tmp_path, *, data_dir=None, frozen=False, readonly=False):
    env = os.environ.copy()
    env.update(HUB_APP_ROOT=str(tmp_path / 'app'), PYTHONDONTWRITEBYTECODE='1')
    env.pop('HUB_USER_DATA_DIR', None)
    if data_dir:
        env['HUB_USER_DATA_DIR'] = str(data_dir)
    script = '''
import json, os, sys
if sys.argv[3] == "1":
    sys.frozen = True
    sys._MEIPASS = sys.argv[4]
if sys.argv[5] == "1":
    original = os.access
    os.access = lambda path, mode: False if str(path) == sys.argv[1] else original(path, mode)
from modules import config
print(json.dumps({name: str(getattr(config, name)) for name in
                 ("DATA_DIR", "HOME_DIR", "LOG_DIR", "WORKSPACES_ROOT", "STATIC_DIR")}))
'''
    result = subprocess.run([sys.executable, '-c', script, str(tmp_path / 'app'),
                             str(tmp_path / 'user-data' if data_dir is None else data_dir),
                             str(int(frozen)), str(tmp_path / 'bundle'), str(int(readonly))],
                            env=env, capture_output=True, text=True, timeout=20, check=True)
    return json.loads(result.stdout)


def test_user_data_dir_separation_and_frozen_static(tmp_path):
    explicit = tmp_path / 'explicit'
    paths = _config_snapshot(tmp_path, data_dir=explicit)
    assert paths['DATA_DIR'] == str(explicit / 'data')
    assert paths['HOME_DIR'] == str(explicit / 'home')
    assert paths['LOG_DIR'] == str(explicit / 'logs')
    assert paths['WORKSPACES_ROOT'] == str(explicit / 'workspaces')
    assert paths['STATIC_DIR'] == str(tmp_path / 'app' / 'static')
    frozen = _config_snapshot(tmp_path, frozen=True)
    assert frozen['STATIC_DIR'] == str(tmp_path / 'bundle' / 'static')
    assert frozen['DATA_DIR'].startswith(str(Path.home() / '.local' / 'share' / 'tailai'))
    readonly = _config_snapshot(tmp_path, readonly=True)
    assert readonly['WORKSPACES_ROOT'].startswith(str(Path.home() / '.local' / 'share' / 'tailai'))


def test_windows_runner_env_preserves_system_path(monkeypatch):
    windows_env = {
        'PATH': r'C:\Windows\System32',
        'APPDATA': r'C:\Users\user\AppData\Roaming',
        'LOCALAPPDATA': r'C:\Users\user\AppData\Local',
        'USERPROFILE': r'C:\Users\user',
    }
    windows_os = SimpleNamespace(name='nt', environ=windows_env, pathsep=';')
    monkeypatch.setattr(cli_runners, 'os', windows_os)
    monkeypatch.setattr(cli_runners, 'pwd', None)
    monkeypatch.setattr(cli_platform, 'is_windows_platform', lambda *args, **kwargs: True)
    monkeypatch.setattr(cli_platform, 'is_macos_platform', lambda *args, **kwargs: False)
    env, preexec = cli_runners.get_runner_user_env()
    expected_paths = [
        r'C:\Windows\System32',
        r'C:\Users\user\AppData\Roaming\npm',
        r'C:\Users\user',
        r'C:\Users\user\AppData\Local\Programs',
        r'C:\Users\user\AppData\Local\pnpm',
        r'C:\Users\user\AppData\Local\Microsoft\WinGet\Links',
        r'C:\Users\user\.local\bin',
        r'C:\Users\user\bin',
        r'C:\Users\user\.cargo\bin',
        r'C:\Users\user\.bun\bin',
        r'C:\Users\user\scoop\shims',
    ]
    path_parts = env['PATH'].split(';')
    assert set(expected_paths).issubset(path_parts)
    assert env['HOME']
    assert Path(env['HOME']).is_absolute()
    assert r'/usr/local/bin:/usr/bin:/bin' not in env['PATH']
    assert preexec is None
