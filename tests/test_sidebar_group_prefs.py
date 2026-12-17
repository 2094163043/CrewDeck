from pathlib import Path
import subprocess

import pytest
from fastapi.testclient import TestClient

from modules import http_routes
from modules import cli_discovery
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def sidebar(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'sidebar.db')
    router = LocalExitProxyRouter(host='127.0.0.1', port=0)
    runner = ThreadRunManager(db=db, exit_router=router)

    async def empty(*args, **kwargs):
        return []

    async def whois(*args, **kwargs):
        return {}

    def forbid_process(*args, **kwargs):
        pytest.fail('侧栏元数据不应启动子进程')

    monkeypatch.setattr(cli_discovery, 'get_enabled_discovered_engines', lambda db: [])

    monkeypatch.setattr(runner, 'inspect_engines_status', empty)
    monkeypatch.setattr(router, 'list_exits_with_status', empty)
    monkeypatch.setattr(http_routes.TailscaleWhoisCache, 'lookup', whois)
    monkeypatch.setattr(subprocess, 'Popen', forbid_process)
    monkeypatch.setattr(http_routes, 'WORKSPACES_ROOT', tmp_path)
    app = http_routes.build_api_app(db, router, runner)
    with TestClient(app, client=('127.0.0.1', 50000)) as client:
        yield db, client
    db.close()


def test_workspace_git_metadata_and_cache(sidebar, tmp_path, monkeypatch):
    db, client = sidebar
    repo = tmp_path / '示例仓库'
    main_git = repo / '.git'
    linked_git = main_git / 'worktrees' / 'linked'
    linked_git.mkdir(parents=True)
    (linked_git / 'commondir').write_text('../..\n')
    linked = tmp_path / '.worktrees' / '示例仓库-branch'
    linked.mkdir(parents=True)
    (linked / '.git').write_text('gitdir: ../../示例仓库/.git/worktrees/linked\n')
    (linked / 'sub').mkdir()
    alternate_git = tmp_path / 'alternate' / 'linked'
    alternate_git.mkdir(parents=True)
    (alternate_git / 'commondir').write_text(str(main_git) + '\n')
    outside = tmp_path / 'outside'
    outside.mkdir()
    (outside / '.git').write_text(f'gitdir: {alternate_git}\n')
    no_common = main_git / 'worktrees' / 'second'
    no_common.mkdir()
    absolute = tmp_path / 'absolute'
    absolute.mkdir()
    (absolute / '.git').write_text(f'gitdir: {no_common}\n')
    plain = tmp_path / 'plain'
    plain.mkdir()
    managed = tmp_path / '.worktrees' / 'pending'
    managed.mkdir()
    paths = (repo, linked / 'sub', outside, absolute, plain, managed, Path('/etc'))
    db.set_setting('custom_workspaces', [{'name': p.name, 'path': str(p)} for p in paths])
    expected = [(str(repo), repo.name, flag) for flag in (False, True, True, True)] + [('', '', False), ('', '', True), ('', '', False)]
    detect = http_routes._detect_workspace_git
    seen = []

    def track(path):
        seen.append(path)
        return detect(path)

    monkeypatch.setattr(http_routes, '_detect_workspace_git', track)

    def metadata():
        response = client.get('/api/bootstrap')
        assert response.status_code == 200, response.text
        workspaces = {w['path']: w for w in response.json()['workspaces']}
        return [tuple(workspaces[str(p)][key] for key in ('repo_root', 'repo_name', 'is_worktree')) for p in paths]

    assert metadata() == expected
    assert all(seen.count(str(p)) == 1 for p in paths)
    calls = seen[:]
    assert metadata() == expected
    assert seen == calls
    assert all('repo_root' not in w for w in db.get_setting('custom_workspaces'))


def test_sidebar_preferences_sanitized_by_api(sidebar):
    db, client = sidebar
    for group in ('project', 'repo', 'env', 'status', 'none'):
        assert client.post('/api/ui-prefs', json={'sidebar_group_by': group}).json()['ui_prefs']['sidebar_group_by'] == group
    for sort in ('manual', 'updated', 'created'):
        assert client.post('/api/ui-prefs', json={'sidebar_sort_by': sort}).json()['ui_prefs']['sidebar_sort_by'] == sort
    patch = {
        'sidebar_mode': 'flat', 'sidebar_archived_only': True,
        'sidebar_manual_order': ['  first  ', 'first', '  ', None, 9, 'x' * 161, 'y' * 160] + [f'm{i}' for i in range(205)],
        'archived_threads': ['  start ', 'start', '\t', {}, 23, 'x' * 65, 'y' * 64] + [f'a{i}' for i in range(305)],
    }
    wanted = dict(sidebar_mode='flat', sidebar_group_by='none', sidebar_sort_by='created', sidebar_archived_only=True,
                  sidebar_manual_order=['first', 'y' * 160] + [f'm{i}' for i in range(198)],
                  archived_threads=['start', 'y' * 64] + [f'a{i}' for i in range(298)])
    assert client.post('/api/ui-prefs', json=patch).json()['ui_prefs'] == wanted
    assert client.post('/api/ui-prefs', json=dict(sidebar_group_by=['env'], sidebar_sort_by='bad', sidebar_archived_only=1,
                                                 sidebar_manual_order={}, archived_threads='a')).json()['ui_prefs'] == wanted
    assert db.get_setting('ui_prefs') == client.get('/api/ui-prefs').json()['ui_prefs'] == wanted
    assert client.post('/api/ui-prefs', json=dict(sidebar_archived_only=False, sidebar_manual_order=[], archived_threads=[])).json()['ui_prefs'] == {
        **wanted, 'sidebar_archived_only': False, 'sidebar_manual_order': [], 'archived_threads': [],
    }
