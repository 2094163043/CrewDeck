"""宿主机目录浏览、新建文件夹与工作区安全边界测试。"""

from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from modules import config as hub_config
from modules import http_routes as hr
from modules import workbench_ops as ops
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """构造隔离的应用路径、数据库与 HTTP 客户端。"""
    app_root = tmp_path / 'app'
    home = app_root / 'home'
    data = app_root / 'data'
    workspaces = app_root / 'workspaces'
    default = workspaces / 'default'
    default.mkdir(parents=True)
    (home / '.agents').mkdir(parents=True)
    data.mkdir(parents=True)

    for module in (hub_config, hr, ops):
        monkeypatch.setattr(module, 'HOME_DIR', home)
        monkeypatch.setattr(module, 'WORKSPACES_ROOT', workspaces)
    monkeypatch.setattr(hub_config, 'DATA_DIR', data)
    monkeypatch.setattr(ops, 'DATA_DIR', data)
    defaults = [{'id': 'default', 'name': '默认空间', 'path': str(default)}]
    monkeypatch.setattr(hub_config, 'DEFAULT_WORKSPACES', defaults)
    monkeypatch.setattr(hr, 'DEFAULT_WORKSPACES', defaults)

    db = HubDatabase(tmp_path / 'hub.db')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    client = TestClient(hr.build_api_app(db, router, runner), client=('127.0.0.1', 50000))
    try:
        yield SimpleNamespace(client=client, root=app_root, home=home, data=data,
                              workspaces=workspaces, default=default, db=db)
    finally:
        client.close()
        db.close()


def _browse(client, path='', **params):
    return client.get('/api/workspaces/browse', params={'path': path, **params})


def test_browse_defaults_to_workspaces_root(hub):
    response = _browse(hub.client)
    assert response.status_code == 200
    payload = response.json()
    assert payload['current_path'] == str(hub.workspaces.resolve())
    assert payload['parent_path'] is not None
    assert payload['breadcrumbs'][0] == {'label': '/', 'path': '/'}
    assert payload['breadcrumbs'][-1]['path'] == payload['current_path']
    # 工作区根是顶层容器，不能直接选为某个对话的工作目录。
    assert payload['selectable'] is False
    assert payload['select_hint'] == '请选择或新建具体子文件夹'
    assert next(item for item in payload['directories'] if item['path'] == str(hub.default.resolve()))['selectable'] is True
    root_paths = [item['path'] for item in payload['roots']]
    assert len(root_paths) == len(set(root_paths))
    assert str(hub.workspaces.resolve()) in root_paths
    assert len(root_paths) >= 1


def test_browse_root_drilldown_hides_system_roots(hub):
    response = _browse(hub.client, '/')
    assert response.status_code == 200
    payload = response.json()
    assert payload['current_path'] == '/'
    assert payload['parent_path'] is None
    assert payload['selectable'] is False
    assert payload['select_hint'] == '请选择或新建具体子文件夹'
    assert payload['breadcrumbs'] == [{'label': '/', 'path': '/'}]
    names = {item['name'] for item in payload['directories']}
    assert not names.intersection({'etc', 'proc', 'sys', 'dev', 'boot', 'root'})

    drilled = _browse(hub.client, '/data')
    assert drilled.status_code == 200
    drill_payload = drilled.json()
    assert drill_payload['current_path'] == str(Path('/data').resolve())
    assert drill_payload['parent_path'] == '/'
    assert drill_payload['breadcrumbs'] == [
        {'label': '/', 'path': '/'},
        {'label': 'data', 'path': '/data'},
    ]


@pytest.mark.parametrize('kind', ['etc', 'root', 'home', 'data', 'ssh', 'nested_ssh'])
def test_browse_rejects_sensitive_paths(hub, tmp_path, kind):
    project = tmp_path / 'project'
    project.mkdir()
    paths = {
        'etc': Path('/etc'),
        'root': Path('/root'),
        'home': hub.home,
        'data': hub.data,
        'ssh': hub.home / '.ssh',
        'nested_ssh': project / '.ssh',
    }
    response = _browse(hub.client, str(paths[kind]))
    assert response.status_code == 400
    assert response.json()['detail'] == '不允许浏览系统或敏感目录'


def test_browse_filters_symlinks_to_sensitive_targets(hub, tmp_path):
    parent = tmp_path / 'browse-parent'
    parent.mkdir()
    (parent / 'etc-link').symlink_to('/etc', target_is_directory=True)
    (parent / 'home-link').symlink_to(hub.home, target_is_directory=True)
    (parent / 'normal').mkdir()

    response = _browse(hub.client, str(parent))
    assert response.status_code == 200
    rows = {item['name']: item for item in response.json()['directories']}
    assert set(rows) == {'normal'}
    assert rows['normal']['selectable'] is True

    for name in ('etc-link', 'home-link'):
        rejected = _browse(hub.client, str(parent / name))
        assert rejected.status_code == 400
        assert rejected.json()['detail'] == '不允许浏览系统或敏感目录'


def test_workspaces_root_is_browsable_but_not_selectable(hub):
    root_response = _browse(hub.client, str(hub.workspaces))
    assert root_response.status_code == 200
    root_payload = root_response.json()
    assert root_payload['selectable'] is False
    assert root_payload['select_hint'] == '请选择或新建具体子文件夹'
    child = next(item for item in root_payload['directories'] if item['name'] == 'default')
    assert child['path'] == str(hub.default.resolve())
    assert child['selectable'] is True
    assert child['registered'] is True

    child_response = _browse(hub.client, str(hub.default))
    assert child_response.status_code == 200
    assert child_response.json()['selectable'] is True


def test_show_hidden_rules_and_forced_names(hub, tmp_path):
    parent = tmp_path / 'hidden-parent'
    parent.mkdir()
    for name in ('normal', '.hidden', '.git', '.ssh', '.aws', 'node_modules', '.venv',
                 'venv', '.pytest_cache', '__pycache__', '.tox', '.mypy_cache', '.ruff_cache'):
        (parent / name).mkdir()

    default_names = {item['name'] for item in _browse(hub.client, str(parent)).json()['directories']}
    assert default_names == {'normal'}

    shown_names = {item['name'] for item in _browse(
        hub.client, str(parent), show_hidden='true').json()['directories']}
    assert shown_names == {
        'normal', '.hidden', 'node_modules', '.venv', 'venv', '.pytest_cache',
        '__pycache__', '.tox', '.mypy_cache', '.ruff_cache',
    }


def test_browse_limit_and_truncation(hub, tmp_path):
    parent = tmp_path / 'many-folders'
    parent.mkdir()
    for name in ('c', 'a', 'b'):
        (parent / name).mkdir()
    payload = _browse(hub.client, str(parent), limit=2).json()
    assert [item['name'] for item in payload['directories']] == ['a', 'b']
    assert payload['truncated'] is True
    assert len(_browse(hub.client, str(parent), limit=0).json()['directories']) == 1
    assert len(_browse(hub.client, str(parent), limit=999).json()['directories']) == 3


def test_browse_permission_error_is_http_400(hub, monkeypatch):
    def denied(_path):
        raise PermissionError('拒绝访问')

    monkeypatch.setattr(ops.os, 'scandir', denied)
    response = _browse(hub.client, '/tmp')
    assert response.status_code == 400
    assert response.json()['detail'] == '无权限访问该目录'


def test_mkdir_creates_child_and_rejects_root(hub, tmp_path):
    parent = tmp_path / 'mkdir-parent'
    parent.mkdir()
    response = hub.client.post('/api/workspaces/mkdir', json={
        'parent_path': str(parent), 'name': '  new-project  ',
    })
    assert response.status_code == 200
    payload = response.json()
    target = parent / 'new-project'
    assert payload == {'ok': True, 'path': str(target.resolve()), 'name': 'new-project'}
    assert target.is_dir()

    rejected = hub.client.post('/api/workspaces/mkdir', json={
        'parent_path': '/', 'name': 'not-allowed',
    })
    assert rejected.status_code == 400
    assert '不支持直接在根目录' in rejected.json()['detail']


def test_mkdir_empty_body_returns_chinese_http_400(hub):
    response = hub.client.post('/api/workspaces/mkdir', json={})
    assert response.status_code == 400
    assert response.json()['detail'] == '浏览路径必须是以 / 开头的绝对路径'


@pytest.mark.parametrize('name', ['../escape', '.ssh', '', '.', '..', 'a/b', 'a\\b', 'x' * 121])
def test_mkdir_rejects_invalid_names(hub, tmp_path, name):
    parent = tmp_path / 'mkdir-parent'
    parent.mkdir()
    response = hub.client.post('/api/workspaces/mkdir', json={
        'parent_path': str(parent), 'name': name,
    })
    assert response.status_code == 400
    assert list(parent.iterdir()) == []


def test_add_workspace_rejects_sensitive_and_file_targets(hub, tmp_path):
    plain_file = tmp_path / 'plain.txt'
    plain_file.write_text('普通文件', encoding='utf-8')
    for path in ('/', '/etc', str(hub.home), str(plain_file)):
        response = hub.client.post('/api/workspaces', json={'path': path, 'name': '非法'})
        assert response.status_code == 400, path


def test_add_workspace_accepts_absolute_and_relative_folders(hub, tmp_path):
    absolute = tmp_path / 'absolute-project'
    response = hub.client.post('/api/workspaces', json={
        'path': str(absolute), 'name': '绝对目录',
    })
    assert response.status_code == 200
    assert absolute.is_dir()
    assert response.json()['added']['path'] == str(absolute.resolve())

    relative = hub.client.post('/api/workspaces', json={
        'path': 'relative-project', 'name': '相对目录',
    })
    assert relative.status_code == 200
    relative_path = hub.workspaces / 'relative-project'
    assert relative_path.is_dir()
    assert relative.json()['added']['path'] == str(relative_path.resolve())


def test_validate_workspace_target_keeps_normal_host_paths(tmp_path):
    normal = tmp_path / 'normal'
    assert ops.validate_workspace_target(normal) == normal.resolve()
    assert ops.validate_workspace_target(Path('/tmp')) == Path('/tmp')
    project = Path(__file__).resolve().parents[1]
    assert ops.validate_workspace_target(project) == project.resolve()
    assert ops.validate_workspace_target(Path('/workspace/example')) == Path('/workspace/example')
    assert ops.validate_workspace_target(Path('/opt/example')) == Path('/opt/example')
    assert ops.validate_workspace_target(Path('/home/example')) == Path('/home/example')
