from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from modules.attachments import save_attachments
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture(autouse=True)
def _isolated_access_mode(monkeypatch):
    """业务测试使用私有模式，避免继承部署环境的管理员密码配置。"""
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


def test_db_open_does_not_interrupt(tmp_path):
    db = HubDatabase(tmp_path / 'db')
    tid = db.create_thread()['id']
    db.add_message(tid, 'assistant', '部分结果', status='streaming')
    again = HubDatabase(db.db_path)
    assert again.list_messages(tid)[0]['status'] == 'streaming'
    again.recover_interrupted_runs()
    msg = again.list_messages(tid)[0]
    assert (msg['status'], msg['content'], msg['error_text']) == ('interrupted', '部分结果', '')


def test_import_turn(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'db')
    ws = tmp_path / 'work'
    tid = db.create_thread(workspace_dir=str(ws))['id']
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    app = build_api_app(db, router, runner)
    client = TestClient(app, client=('127.0.0.1', 50000))
    async def start(**kw):
        # 与真实 runner 一致地把附件引用写入消息，避免上传目录成为无引用缓存。
        user = db.add_message(tid, 'user', kw['user_text'], status='done',
                              attachments=kw['attachments'])
        return {'prompt': kw['user_text'], 'attachments': kw['attachments'],
                'user_message': user}
    monkeypatch.setattr(runner, 'start_turn', start)
    payload = {'attachments': [{'name': '../截图.png', 'data': 'AP8='}, {'name': '截图.png', 'data': 'YQ=='}]}
    url = f'/api/threads/{tid}/send-with-files'
    headers = {'X-Real-IP': '100.127.255.255'}
    res = client.post(url, json=payload, headers=headers)
    assert res.status_code == 200
    upload_root = ws / '.tailai_uploads'
    paths = [upload_root / item['rel_path'] for item in res.json()['attachments']]
    assert [p.read_bytes() for p in paths] == [b'\x00\xff', b'a']
    assert all(p.resolve().is_relative_to(ws) for p in paths)
    first_upload_dirs = {path.parent for path in paths}
    assert len(first_upload_dirs) == 1
    async def busy(**kw):
        raise RuntimeError('运行中')
    monkeypatch.setattr(runner, 'start_turn', busy)
    assert client.post(url, json=payload, headers=headers).status_code == 409
    assert set(upload_root.iterdir()) == first_upload_dirs
    assert client.post(url, json={'attachments': []}, headers=headers).status_code == 400
    assert client.post(url, json=payload, headers={**headers, 'Sec-Fetch-Site':'cross-site'}).status_code == 403


def test_import_limit(tmp_path, monkeypatch):
    monkeypatch.setattr('modules.attachments.LIMIT', 1)
    with pytest.raises(HTTPException) as exc:
        save_attachments(tmp_path, [{'name': 'x', 'data': 'AP8='}])
    assert exc.value.status_code == 413
    assert not list(tmp_path.iterdir())
