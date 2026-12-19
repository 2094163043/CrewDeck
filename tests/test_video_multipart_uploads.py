"""视频附件与 multipart/form-data 上传专项回归。

所有请求均使用临时数据库和工作区；限额通过 monkeypatch 缩小，不分配大字节串。
"""
from __future__ import annotations

import base64
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from modules import attachments
from modules.attachments import image_paths
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager, DEFAULT_HANDOFF_ATTACHMENT_TEXT


VIDEO_CASES = [
    ('clip.mp4', b'\x00\x00\x00\x18ftypmp42video-mp4', 'video/mp4'),
    ('clip.mov', b'\x00\x00\x00\x14ftypqt  video-quicktime', 'video/quicktime'),
    ('clip.webm', b'\x1a\x45\xdf\xa3webm-video-payload', 'video/webm'),
]


@pytest.fixture(autouse=True)
def _isolated_access_mode(monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


class _RecordingRunner(ThreadRunManager):
    def __init__(self, db, router):
        super().__init__(db=db, exit_router=router)
        self.calls = []
        self.fail_next = False

    async def start_turn(self, thread_id, user_text, engine, *, attachments=None,
                         reuse_user=None, **kwargs):
        if self.fail_next:
            self.fail_next = False
            raise RuntimeError('模拟启动失败')
        self.calls.append({'thread_id': thread_id, 'text': user_text,
                           'attachments': list(attachments or [])})
        user = reuse_user or self.db.add_message(
            thread_id, 'user', user_text, engine=engine, status='done',
            attachments=attachments,
        )
        assistant = self.db.add_message(
            thread_id, 'assistant', '', engine=engine, status='streaming',
        )
        return {'ok': True, 'thread': self.db.get_thread(thread_id),
                'user_message': user, 'assistant_message': assistant}


@pytest.fixture
def env(tmp_path, monkeypatch):
    staging = tmp_path / 'staging'
    staging.mkdir()
    # 只改变本测试进程临时目录，便于精确断言 multipart 暂存零残留。
    monkeypatch.setattr(attachments.tempfile, 'tempdir', str(staging))
    db = HubDatabase(tmp_path / 'hub.db')
    router = LocalExitProxyRouter(port=0)
    runner = _RecordingRunner(db, router)
    bridge = PCBridgeManager(db, runner)
    app = build_api_app(db, router, runner, pc_bridge=bridge)
    workspace = tmp_path / 'workspace'
    thread = db.create_thread(title='视频测试', workspace_dir=str(workspace))
    with TestClient(app, client=('127.0.0.1', 50000)) as client:
        yield SimpleNamespace(db=db, runner=runner, bridge=bridge, client=client,
                              workspace=workspace, thread=thread, staging=staging)
    db.close()


def _multipart(client, url, payload, files, *, method='POST'):
    return client.request(
        method,
        url,
        data={'payload': json.dumps(payload, ensure_ascii=False)},
        files=[('files', (name, content, mime)) for name, content, mime in files],
    )


def _json_attachment(name, content, mime=None):
    item = {'name': name, 'data': base64.b64encode(content).decode('ascii')}
    if mime:
        item['mime'] = mime
    return item


def _sync_pc(env):
    env.bridge.upsert_synced_sessions(
        'pc1', '测试电脑', '100.127.255.255',
        [{'engine': 'agy', 'native_session_id': 'video-session',
          'title': '本机视频', 'workspace_dir': 'C:/repo',
          'messages': [{'role': 'user', 'content': '本机问题'}]}],
    )
    return 'pc:pc1:agy:video-session'


def _upload_dirs(env):
    root = env.workspace / '.tailai_uploads'
    return set(root.iterdir()) if root.is_dir() else set()


def _assert_staging_clean(env):
    assert list(env.staging.glob('tailai-multipart-*')) == []


def _assert_video_file(env, metadata, name, content, mime):
    path = env.workspace / '.tailai_uploads' / metadata['rel_path']
    assert path.read_bytes() == content
    assert metadata['name'] == name
    assert metadata['mime'] == mime
    assert metadata['size'] == len(content)
    assert metadata['is_video'] is True
    assert metadata['is_image'] is False
    assert list(image_paths(env.workspace, [metadata])) == []


def test_video_limits_are_the_new_lightweight_testable_boundaries():
    assert attachments.LIMIT == 200 * 1024 * 1024
    assert attachments.WIRE_LIMIT == 210 * 1024 * 1024
    assert attachments.JSON_WIRE_LIMIT == 284 * 1024 * 1024
    assert attachments.MAX_TOTAL_BYTES == 2 * 1024 * 1024 * 1024


@pytest.mark.parametrize('name,content,mime', VIDEO_CASES)
def test_multipart_video_upload_metadata_disk_and_range_playback(env, name, content, mime):
    response = _multipart(
        env.client, f'/api/threads/{env.thread["id"]}/send-with-files',
        {'text': '请看视频'}, [(name, content, mime)],
    )
    assert response.status_code == 200, response.text
    metadata = response.json()['user_message']['attachments'][0]
    _assert_video_file(env, metadata, name, content, mime)

    url = f'/api/threads/{env.thread["id"]}/uploads/{metadata["rel_path"]}'
    full = env.client.get(url)
    assert full.status_code == 200
    assert full.content == content
    assert full.headers['content-type'].split(';', 1)[0] == mime
    assert full.headers['accept-ranges'] == 'bytes'

    partial = env.client.get(url, headers={'Range': 'bytes=0-3'})
    assert partial.status_code == 206, partial.text
    assert partial.content == content[:4]
    assert partial.headers['content-range'] == f'bytes 0-3/{len(content)}'
    assert partial.headers['content-type'].split(';', 1)[0] == mime
    assert env.runner.calls[-1]['attachments'][0]['is_video'] is True
    _assert_staging_clean(env)


def test_multipart_file_limit_413_cleans_staging(env, monkeypatch):
    monkeypatch.setattr(attachments, 'LIMIT', 4)
    monkeypatch.setattr(attachments, 'WIRE_LIMIT', 4096)
    response = _multipart(
        env.client, f'/api/threads/{env.thread["id"]}/send-with-files',
        {'text': '超限'}, [('clip.mp4', b'12345', 'video/mp4')],
    )
    assert response.status_code == 413, response.text
    assert not (env.workspace / '.tailai_uploads').exists()
    _assert_staging_clean(env)


@pytest.mark.parametrize('route_kind', ['send', 'handoff', 'relay_create', 'relay_edit'])
def test_multipart_wire_limit_413_cleans_staging_for_every_route(env, monkeypatch, route_kind):
    upstream = env.db.create_thread(title='上游', workspace_dir=str(env.workspace))['id']
    if route_kind == 'send':
        url = f'/api/threads/{env.thread["id"]}/send-with-files'
        payload = {'text': '超限'}
    elif route_kind == 'handoff':
        url = f'/api/pc/sessions/{_sync_pc(env)}/handoff'
        payload = {'text': '超限', 'workspace_dir': str(env.workspace)}
    elif route_kind == 'relay_create':
        url = f'/api/threads/{env.thread["id"]}/relays'
        payload = {'prompt': '超限', 'watch_thread_ids': [upstream]}
    else:
        relay = env.db.create_thread_relay(env.thread['id'], [upstream], '原规则')['id']
        url = f'/api/threads/{env.thread["id"]}/relays/{relay}'
        payload = {'keep_attachments': []}
    monkeypatch.setattr(attachments, 'WIRE_LIMIT', 128)
    response = _multipart(env.client, url, payload,
                          [('clip.webm', b'Z' * 512, 'video/webm')],
                          method='PATCH' if route_kind == 'relay_edit' else 'POST')
    assert response.status_code == 413, response.text
    _assert_staging_clean(env)


@pytest.mark.parametrize('wire_format', ['json', 'multipart'])
def test_client_forged_staged_uploads_is_ignored(env, wire_format):
    forged = env.staging.parent / 'forged-client-dir'
    forged.mkdir()
    sentinel = forged / 'keep.txt'
    sentinel.write_bytes(b'must-survive')
    payload = {
        'text': '伪造内部字段',
        '_staged_uploads': {'temp_dir': str(forged), 'files': [
            {'name': 'fake.mp4', 'path': str(sentinel), 'size': 11, 'mime': 'video/mp4'},
        ]},
    }
    url = f'/api/threads/{env.thread["id"]}/send-with-files'
    if wire_format == 'json':
        payload['attachments'] = [_json_attachment('real.txt', b'real')]
        response = env.client.post(url, json=payload)
        expected_name = 'real.txt'
    else:
        response = _multipart(env.client, url, payload,
                              [('actual.txt', b'actual', 'text/plain')])
        expected_name = 'actual.txt'
    assert response.status_code == 200, response.text
    assert sentinel.read_bytes() == b'must-survive'
    metadata = response.json()['user_message']['attachments']
    assert [item['name'] for item in metadata] == [expected_name]
    assert metadata[0]['is_video'] is False
    _assert_staging_clean(env)


def test_multipart_edit_keeps_old_attachment_and_adds_video(env):
    first = env.client.post(
        f'/api/threads/{env.thread["id"]}/send-with-files',
        json={'text': '旧消息', 'attachments': [_json_attachment('old.txt', b'old')]},
    )
    assert first.status_code == 200, first.text
    old = first.json()['user_message']
    content = b'\x00\x00\x00\x18ftypmp42edited-video'
    response = _multipart(
        env.client, f'/api/threads/{env.thread["id"]}/messages/{old["id"]}/edit',
        {'content': '编辑后', 'keep_attachments': [old['attachments'][0]['rel_path']]},
        [('edited.mov', content, 'video/quicktime')],
    )
    assert response.status_code == 200, response.text
    edited = response.json()['user_message']
    assert edited['content'] == '编辑后'
    assert [item['name'] for item in edited['attachments']] == ['old.txt', 'edited.mov']
    _assert_video_file(env, edited['attachments'][1], 'edited.mov', content, 'video/quicktime')
    old_path = env.workspace / '.tailai_uploads' / old['attachments'][0]['rel_path']
    assert old_path.read_bytes() == b'old'
    _assert_staging_clean(env)


def test_multipart_edit_old_plus_new_overflow_preserves_message_and_dirs(env, monkeypatch):
    first = env.client.post(
        f'/api/threads/{env.thread["id"]}/send-with-files',
        json={'text': '原消息', 'attachments': [_json_attachment('old.txt', b'12345')]},
    )
    assert first.status_code == 200, first.text
    user = first.json()['user_message']
    before_messages = env.db.list_messages(env.thread['id'])
    before_dirs = _upload_dirs(env)
    before_files = {path: path.read_bytes() for folder in before_dirs for path in folder.iterdir()
                    if path.name != attachments.META_FILENAME}
    monkeypatch.setattr(attachments, 'LIMIT', 8)
    monkeypatch.setattr(attachments, 'WIRE_LIMIT', 4096)
    response = _multipart(
        env.client, f'/api/threads/{env.thread["id"]}/messages/{user["id"]}/edit',
        {'content': '不应落库', 'keep_attachments': [user['attachments'][0]['rel_path']]},
        [('new.mp4', b'abcd', 'video/mp4')],
    )
    assert response.status_code == 413, response.text
    assert env.db.list_messages(env.thread['id']) == before_messages
    assert _upload_dirs(env) == before_dirs
    assert {path: path.read_bytes() for folder in before_dirs for path in folder.iterdir()
            if path.name != attachments.META_FILENAME} == before_files
    _assert_staging_clean(env)


def test_multipart_pc_handoff_video_lands_and_starts(env):
    sid = _sync_pc(env)
    content = b'\x00\x00\x00\x14ftypqt  handoff-video'
    response = _multipart(
        env.client, f'/api/pc/sessions/{sid}/handoff',
        {'text': '', 'engine': 'agy', 'workspace_dir': str(env.workspace)},
        [('handoff.mov', content, 'video/quicktime')],
    )
    assert response.status_code == 200, response.text
    metadata = response.json()['attachments'][0]
    _assert_video_file(env, metadata, 'handoff.mov', content, 'video/quicktime')
    thread_id = response.json()['thread']['id']
    users = [msg for msg in env.db.list_messages(thread_id) if msg['role'] == 'user']
    # 导入历史正文保持原样；默认交接文案只用于最新追加轮次。
    assert users[0]['content'] == '本机问题'
    assert users[0]['attachments'] == []
    appended = users[-1]
    assert appended['id'] != users[0]['id']
    assert appended['content'] == DEFAULT_HANDOFF_ATTACHMENT_TEXT
    assert appended['attachments'][0]['is_video'] is True
    assert appended['attachments'][0]['rel_path'] == metadata['rel_path']
    assert env.runner.calls[-1]['text'] == DEFAULT_HANDOFF_ATTACHMENT_TEXT
    assert env.runner.calls[-1]['attachments'][0]['rel_path'] == metadata['rel_path']
    _assert_staging_clean(env)


def test_multipart_pc_handoff_start_failure_cleans_staging_and_upload(env):
    sid = _sync_pc(env)
    env.runner.fail_next = True
    response = _multipart(
        env.client, f'/api/pc/sessions/{sid}/handoff',
        {'text': '失败', 'workspace_dir': str(env.workspace)},
        [('fail.mp4', b'failure-video', 'video/mp4')],
    )
    assert response.status_code == 409, response.text
    assert _upload_dirs(env) == set()
    _assert_staging_clean(env)


@pytest.mark.parametrize('route_kind', ['global', 'shortcut', 'regular'])
def test_multipart_relay_create_video_lands(env, route_kind):
    upstream = env.db.create_thread(title='视频上游', workspace_dir=str(env.workspace))['id']
    content = b'\x1a\x45\xdf\xa3relay-create-video'
    payload = {'prompt': '看视频', 'watch_thread_ids': [upstream],
               'workspace_dir': str(env.workspace)}
    if route_kind == 'global':
        payload['create_target'] = True
        url = '/api/relays'
    elif route_kind == 'shortcut':
        payload['create_target'] = True
        url = f'/api/threads/{upstream}/relays'
    else:
        url = f'/api/threads/{env.thread["id"]}/relays'
    response = _multipart(env.client, url, payload,
                          [('relay.webm', content, 'video/webm')])
    assert response.status_code == 200, response.text
    result = response.json()
    metadata = result['relay']['attachments'][0]
    _assert_video_file(env, metadata, 'relay.webm', content, 'video/webm')
    assert env.db.get_thread_relay(result['relay']['id'])['attachments'][0]['is_video'] is True
    assert result['target_thread']['waiting_relay']['attachment_count'] == 1
    _assert_staging_clean(env)


def test_multipart_relay_edit_keeps_old_and_adds_video(env):
    upstream = env.db.create_thread(title='编辑上游', workspace_dir=str(env.workspace))['id']
    created = env.client.post(
        f'/api/threads/{env.thread["id"]}/relays',
        json={'prompt': '原规则', 'watch_thread_ids': [upstream],
              'attachments': [_json_attachment('old.txt', b'old')]},
    )
    assert created.status_code == 200, created.text
    relay = created.json()['relay']
    content = b'\x00\x00\x00\x18ftypmp42relay-edit-video'
    response = _multipart(
        env.client,
        f'/api/threads/{env.thread["id"]}/relays/{relay["id"]}',
        {'keep_attachments': [relay['attachments'][0]['rel_path']]},
        [('relay-edit.mp4', content, 'video/mp4')],
        method='PATCH',
    )
    assert response.status_code == 200, response.text
    edited = response.json()['relay']
    assert [item['name'] for item in edited['attachments']] == ['old.txt', 'relay-edit.mp4']
    _assert_video_file(env, edited['attachments'][1], 'relay-edit.mp4', content, 'video/mp4')
    old_path = env.workspace / '.tailai_uploads' / relay['attachments'][0]['rel_path']
    assert old_path.read_bytes() == b'old'
    _assert_staging_clean(env)


def test_multipart_relay_create_failure_cleans_staging_and_rolls_back(env, monkeypatch):
    upstream = env.db.create_thread(title='回滚上游', workspace_dir=str(env.workspace))['id']
    before_threads = {item['id'] for item in env.db.list_threads(limit=500)}

    def fail_create(*args, **kwargs):
        raise ValueError('模拟接力创建失败')

    monkeypatch.setattr(env.db, 'create_thread_relay', fail_create)
    response = _multipart(
        env.client, f'/api/threads/{env.thread["id"]}/relays',
        {'prompt': '失败', 'watch_thread_ids': [upstream]},
        [('fail.webm', b'relay-failure', 'video/webm')],
    )
    assert response.status_code == 400, response.text
    assert _upload_dirs(env) == set()
    assert {item['id'] for item in env.db.list_threads(limit=500)} == before_threads
    _assert_staging_clean(env)


def test_multipart_relay_edit_failure_preserves_old_rule_and_cleans_staging(env, monkeypatch):
    upstream = env.db.create_thread(title='回滚上游', workspace_dir=str(env.workspace))['id']
    created = env.client.post(
        f'/api/threads/{env.thread["id"]}/relays',
        json={'prompt': '原规则', 'watch_thread_ids': [upstream],
              'attachments': [_json_attachment('old.txt', b'old')]},
    )
    assert created.status_code == 200, created.text
    relay = created.json()['relay']
    before_dirs = _upload_dirs(env)

    def fail_update(*args, **kwargs):
        raise ValueError('模拟接力编辑失败')

    monkeypatch.setattr(env.db, 'update_thread_relay', fail_update)
    response = _multipart(
        env.client, f'/api/threads/{env.thread["id"]}/relays/{relay["id"]}',
        {'keep_attachments': [relay['attachments'][0]['rel_path']]},
        [('fail.mp4', b'relay-edit-failure', 'video/mp4')],
        method='PATCH',
    )
    assert response.status_code == 400, response.text
    assert env.db.get_thread_relay(relay['id'])['attachments'] == relay['attachments']
    assert _upload_dirs(env) == before_dirs
    _assert_staging_clean(env)


def test_application_json_base64_uploads_remain_compatible(env):
    # 普通发送。
    sent = env.client.post(
        f'/api/threads/{env.thread["id"]}/send-with-files',
        json={'text': 'Base64', 'attachments': [_json_attachment('old.txt', b'old')]},
    )
    assert sent.status_code == 200, sent.text
    user = sent.json()['user_message']
    # 编辑重发（保留旧附件 + Base64 新视频）。
    video = b'\x00\x00\x00\x18ftypmp42base64-video'
    edited = env.client.post(
        f'/api/threads/{env.thread["id"]}/messages/{user["id"]}/edit',
        json={'content': 'Base64 编辑', 'keep_attachments': [user['attachments'][0]['rel_path']],
              'new_attachments': [_json_attachment('base64.mp4', video, 'video/mp4')]},
    )
    assert edited.status_code == 200, edited.text
    _assert_video_file(env, edited.json()['user_message']['attachments'][1],
                       'base64.mp4', video, 'video/mp4')
    # PC 接力。
    sid = _sync_pc(env)
    handoff = env.client.post(
        f'/api/pc/sessions/{sid}/handoff',
        json={'text': 'Base64 接力', 'workspace_dir': str(env.workspace),
              'attachments': [_json_attachment('handoff.webm', b'base64-handoff', 'video/webm')]},
    )
    assert handoff.status_code == 200, handoff.text
    _assert_video_file(env, handoff.json()['attachments'][0],
                       'handoff.webm', b'base64-handoff', 'video/webm')
    # 接力创建与编辑。
    upstream = env.db.create_thread(title='Base64 上游', workspace_dir=str(env.workspace))['id']
    relay = env.client.post(
        f'/api/threads/{env.thread["id"]}/relays',
        json={'prompt': 'Base64 规则', 'watch_thread_ids': [upstream],
              'attachments': [_json_attachment('relay.txt', b'relay')]},
    )
    assert relay.status_code == 200, relay.text
    rule = relay.json()['relay']
    patched = env.client.patch(
        f'/api/threads/{env.thread["id"]}/relays/{rule["id"]}',
        json={'keep_attachments': [rule['attachments'][0]['rel_path']],
              'new_attachments': [_json_attachment('relay-edit.mov', b'base64-edit', 'video/quicktime')]},
    )
    assert patched.status_code == 200, patched.text
    _assert_video_file(env, patched.json()['relay']['attachments'][1],
                       'relay-edit.mov', b'base64-edit', 'video/quicktime')
    _assert_staging_clean(env)
