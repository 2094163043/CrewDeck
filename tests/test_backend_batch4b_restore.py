import subprocess
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.mark.parametrize('case', ['restore', 'default', 'false', 'non_git', 'missing', 'switched'])
def test_edit_checkpoint(tmp_path, monkeypatch, case):
    root = tmp_path / 'repo'
    work = root / 'sub'
    work.mkdir(parents=True)
    file = work / 'file'
    outside = root / 'outside'
    file.write_text('initial')
    outside.write_text('initial')

    def git(*args):
        return subprocess.check_output(['git', '-C', str(root), *args], timeout=5)

    if case != 'non_git':
        git('init', '-q')
        git('add', '.')
        git('-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'base')
        file.write_text('staged')
        git('add', 'sub/file')
    file.write_text('before turn')
    db = HubDatabase(tmp_path / 'hub.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    monkeypatch.setattr(runner, '_run_turn_task', AsyncMock())
    with TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': '100.127.255.255'}) as client:
        sent = client.post('/api/threads/new/send', json=dict(text='old', workspace_dir=str(work), engine='droid')).json()
        tid, mid = sent['thread']['id'], sent['user_message']['id']
        is_git = case != 'non_git'
        assert sent['thread']['workspace_is_git'] is is_git
        url = f'/api/threads/{tid}'
        assert client.get(url).json()['thread']['workspace_is_git'] is is_git
        assert any(thread['id'] == tid and thread['workspace_is_git'] is is_git
                   for thread in client.get('/api/threads').json()['threads'])
        assert any(thread['id'] == tid and thread['workspace_is_git'] is is_git
                   for thread in client.get('/api/bootstrap').json()['threads'])
        if case == 'missing':
            with db._connect() as conn:
                conn.execute('DELETE FROM message_checkpoints WHERE message_id=?', (mid,))
        if case == 'switched':
            db.update_thread(tid, workspace_dir=str(root))
        url = f'/api/threads/{tid}'
        for suffix in ('', '?page=1'):
            assert client.get(url + suffix).json()['messages'][0]['can_restore_workspace'] == (case not in ('missing', 'switched', 'non_git'))
        file.write_text('after turn')
        outside.write_text('leave outside alone')
        other = work / 'untracked'
        other.write_bytes(b'keep')
        params = {} if case == 'default' else {'restore_workspace': case != 'false'}
        replay = client.post(f'{url}/messages/{mid}/edit', json=dict(content='edited', **params))
        assert replay.status_code == 200, replay.text
        data = replay.json()
        assert data['thread']['workspace_is_git'] is is_git
        assert data['workspace_restored'] == (case == 'restore')
        assert data['restored_files'] == (['file'] if case == 'restore' else [])
        assert data['restore_note'] and data['user_message']['content'] == 'edited'
        assert file.read_text() == ('before turn' if case == 'restore' else 'after turn')
        assert other.read_bytes() == b'keep' and outside.read_text() == 'leave outside alone'
        if case != 'non_git':
            assert git('show', ':sub/file') == b'staged'
