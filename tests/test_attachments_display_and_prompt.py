"""附件展示正文与模型提示词路径补全的回归测试。"""
from __future__ import annotations

import asyncio
import copy
import json
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules.attachments import (
    META_FILENAME,
    cleanup_uploads,
    referenced_upload_dirs,
    validate_existing_attachments,
)
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.context_bridge import _format_message_for_handoff
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.workspace_checkpoint import is_git_workspace


@pytest.fixture(autouse=True)
def _isolated_access_mode(monkeypatch):
    """业务测试使用私有模式，避免继承部署环境的管理员密码配置。"""
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture
def db(tmp_path):
    database = HubDatabase(tmp_path / 'attachments.db')
    try:
        yield database
    finally:
        database.close()


@pytest.fixture
def router():
    return LocalExitProxyRouter()


@pytest.fixture
def runner(db, router):
    return ThreadRunManager(db, router)


@pytest.fixture
def route_client(db, router, runner, tmp_path, monkeypatch):
    """装配真实发送接口，仅替换 runner 以检查接口传入的正文。"""
    thread = db.create_thread(workspace_dir=str(tmp_path / 'workspace'))
    calls = []

    async def fake_start_turn(**options):
        calls.append(options)
        return {
            'thread': options.get('preloaded_thread') or db.get_thread(options['thread_id']),
            'user_message': {'id': 1},
            'assistant_message': {'id': 2},
            'effective_exit': 'auto',
            'handoff_from': '',
        }

    monkeypatch.setattr(runner, 'start_turn', fake_start_turn)
    app = build_api_app(db, router, runner)
    with TestClient(app, client=('127.0.0.1', 50000)) as client:
        yield client, thread['id'], calls


@pytest.mark.parametrize(
    'text, expected_text',
    [('', '请查看附件。'), ('请分析附件', '请分析附件')],
)
def test_send_with_files_keeps_attachment_paths_out_of_user_text(route_client, text, expected_text):
    client, thread_id, calls = route_client
    response = client.post(
        f'/api/threads/{thread_id}/send-with-files',
        json={'text': text, 'attachments': [{'name': '报告.txt', 'data': 'YQ=='}]},
    )

    assert response.status_code == 200, response.text
    user_text = calls[-1]['user_text']
    assert user_text == expected_text
    assert '本轮附件' not in user_text
    assert '.tailai_uploads/' not in user_text
    assert len(calls[-1]['attachments']) == 1
    assert calls[-1]['attachments'][0]['rel_path'].endswith('报告.txt')


def test_handoff_adds_missing_attachment_paths_without_mutating_message():
    msg = {
        'role': 'user',
        'content': '请分析附件',
        'attachments': [
            {'rel_path': 'group/a.txt'},
            {'rel_path': 'group/b.txt'},
            '无效附件项',
            {'name': '缺少路径'},
        ],
    }
    original = copy.deepcopy(msg)

    rendered = _format_message_for_handoff(msg)

    assert rendered == (
        '【用户】：\n请分析附件\n\n本轮附件：\n'
        '.tailai_uploads/group/a.txt\n.tailai_uploads/group/b.txt'
    )
    assert msg == original


def test_handoff_does_not_duplicate_existing_attachment_paths():
    content = '请查看 .tailai_uploads/group/a.txt 和 .tailai_uploads/group/b.txt'
    msg = {
        'role': 'user',
        'content': content,
        'attachments': [{'rel_path': 'group/a.txt'}, {'rel_path': 'group/b.txt'}],
    }
    original = copy.deepcopy(msg)

    rendered = _format_message_for_handoff(msg)

    assert rendered == f'【用户】：\n{content}'
    assert msg == original


@pytest.mark.anyio
@pytest.mark.parametrize(
    'user_text, expected_missing',
    [
        (
            '请处理附件',
            ['.tailai_uploads/group/a.txt', '.tailai_uploads/group/b.txt'],
        ),
        (
            '请查看 .tailai_uploads/group/a.txt',
            ['.tailai_uploads/group/b.txt'],
        ),
    ],
)
async def test_start_turn_prompt_adds_only_missing_attachment_paths(
    db, router, runner, tmp_path, monkeypatch, user_text, expected_missing
):
    thread = db.create_thread(workspace_dir=str(tmp_path / 'workspace'))
    db.update_thread(thread['id'], title='已有标题', title_source='manual')
    attachments = [{'rel_path': 'group/a.txt'}, {'rel_path': 'group/b.txt'}]
    execute = AsyncMock(return_value=(StreamTurnAccumulator('codex'), 0, ''))
    monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True}))
    monkeypatch.setattr(runner, '_execute_cli_once', execute)

    started = await runner.start_turn(
        thread['id'], user_text, engine='codex', attachments=attachments
    )
    task = runner._active_tasks[thread['id']]
    await asyncio.wait_for(task, timeout=3)

    prompt = execute.await_args.kwargs['prompt_to_send']
    expected_prompt = user_text + '\n\n本轮附件：\n' + '\n'.join(expected_missing)
    assert prompt == expected_prompt
    assert started['user_message']['content'] == user_text
    persisted = db.list_messages(thread['id'])[0]
    assert persisted['role'] == 'user'
    assert persisted['content'] == user_text


def test_is_git_workspace_checks_markers_without_subprocess(tmp_path, monkeypatch):
    repo = tmp_path / 'repo'
    nested = repo / 'src' / 'nested'
    nested.mkdir(parents=True)
    (repo / '.git').mkdir()
    plain = tmp_path / 'plain'
    plain.mkdir()

    def fail_subprocess(*args, **kwargs):
        raise AssertionError('工作区判断不应启动子进程')

    monkeypatch.setattr('modules.workspace_checkpoint.subprocess.run', fail_subprocess)

    assert is_git_workspace(repo) is True
    assert is_git_workspace(nested) is True
    assert is_git_workspace(plain) is False
    assert is_git_workspace(tmp_path / 'missing') is False


def _make_attachment_folder(workspace, name='tailai-files-one', payload=b'a', last_used=1.0):
    folder = workspace / '.tailai_uploads' / name
    folder.mkdir(parents=True)
    (folder / '1-a.txt').write_bytes(payload)
    (folder / META_FILENAME).write_text(
        json.dumps({'created_at': 1.0, 'last_used_at': last_used}), encoding='utf-8'
    )
    return folder


def test_validate_existing_attachments_returns_copies_and_touches_folder(tmp_path):
    folder = _make_attachment_folder(tmp_path)
    attachments = [{'name': 'a.txt', 'rel_path': f'{folder.name}/./1-a.txt', 'size': 1}]
    original = copy.deepcopy(attachments)

    validated = validate_existing_attachments(str(tmp_path), attachments)

    assert validated == [{'name': 'a.txt', 'rel_path': f'{folder.name}/1-a.txt', 'size': 1}]
    assert validated is not attachments
    assert validated[0] is not attachments[0]
    assert attachments == original
    meta = json.loads((folder / META_FILENAME).read_text(encoding='utf-8'))
    assert meta['last_used_at'] > 1.0


def test_validate_existing_attachments_can_skip_touch_and_accepts_none(tmp_path):
    folder = _make_attachment_folder(tmp_path)
    attachments = [{'rel_path': f'{folder.name}/1-a.txt'}]

    assert validate_existing_attachments(str(tmp_path), attachments, touch=False) == attachments
    assert validate_existing_attachments(str(tmp_path), None) == []
    meta = json.loads((folder / META_FILENAME).read_text(encoding='utf-8'))
    assert meta['last_used_at'] == 1.0


@pytest.mark.parametrize(
    'rel_path',
    [
        'tailai-files-missing/1-a.txt',
        'tailai-files-one',
        '../outside.txt',
        'tailai-files-one/../../outside.txt',
    ],
)
def test_validate_existing_attachments_rejects_missing_directory_and_traversal(tmp_path, rel_path):
    _make_attachment_folder(tmp_path)
    (tmp_path / 'outside.txt').write_text('外部文件', encoding='utf-8')

    with pytest.raises(ValueError, match='原附件文件已不存在或路径无效'):
        validate_existing_attachments(str(tmp_path), [{'rel_path': rel_path}])


@pytest.mark.parametrize(
    'item',
    ['损坏条目', None, {}, {'rel_path': ''}, {'rel_path': '   '}, {'rel_path': None}, {'rel_path': 3}],
)
def test_validate_existing_attachments_rejects_malformed_items(tmp_path, item):
    _make_attachment_folder(tmp_path)

    with pytest.raises(ValueError, match='原附件文件已不存在或路径无效'):
        validate_existing_attachments(str(tmp_path), [item])


def test_cleanup_uploads_preserves_expired_directories_referenced_by_messages(
    tmp_path, db, monkeypatch
):
    workspace = tmp_path / 'workspace'
    referenced = _make_attachment_folder(workspace, 'tailai-files-referenced', b'a', last_used=1.0)
    unreferenced = _make_attachment_folder(workspace, 'tailai-files-unreferenced', b'b', last_used=1.0)
    thread = db.create_thread(workspace_dir=str(workspace))
    db.add_message(
        thread['id'],
        'user',
        attachments=[
            {'rel_path': f'{referenced.name}/1-a.txt'},
            '损坏条目',
            {'rel_path': ''},
        ],
    )
    # 未显式传数据库时，应动态读取当前配置的默认数据库路径。
    monkeypatch.setattr('modules.config.DB_PATH', db.db_path)

    assert referenced_upload_dirs() == {referenced.name}
    result = cleanup_uploads([workspace], ttl_seconds=10, now=100.0)

    assert referenced.is_dir()
    assert not unreferenced.exists()
    assert result['removed_expired'] == 1


def test_cleanup_uploads_quota_prefers_unreferenced_then_falls_back(tmp_path, db):
    workspace = tmp_path / 'workspace'
    referenced = _make_attachment_folder(workspace, 'tailai-files-referenced', b'a' * 60, last_used=80.0)
    unreferenced = _make_attachment_folder(workspace, 'tailai-files-unreferenced', b'b' * 60, last_used=90.0)
    thread = db.create_thread(workspace_dir=str(workspace))
    db.add_message(thread['id'], 'user', attachments=[{'rel_path': f'{referenced.name}/1-a.txt'}])

    cleanup_uploads(
        [workspace], ttl_seconds=1000, max_total_bytes=70, now=100.0, db_path=db.db_path
    )

    assert referenced.is_dir()
    assert not unreferenced.exists()

    cleanup_uploads(
        [workspace], ttl_seconds=1000, max_total_bytes=10, now=100.0, db_path=db.db_path
    )

    assert not referenced.exists()


@pytest.mark.anyio
async def test_start_turn_ignores_malformed_attachment_entries(
    db, router, runner, tmp_path, monkeypatch
):
    thread = db.create_thread(workspace_dir=str(tmp_path / 'workspace'))
    db.update_thread(thread['id'], title='已有标题', title_source='manual')
    attachments = [
        {'rel_path': 'group/a.txt'},
        '损坏条目',
        None,
        {'name': '缺少路径'},
        {'rel_path': ''},
        {'rel_path': None},
        {'rel_path': 3},
    ]
    execute = AsyncMock(return_value=(StreamTurnAccumulator('codex'), 0, ''))
    monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True}))
    monkeypatch.setattr(runner, '_execute_cli_once', execute)

    started = await runner.start_turn(
        thread['id'], '请处理附件', engine='codex', attachments=attachments
    )
    task = runner._active_tasks[thread['id']]
    await asyncio.wait_for(task, timeout=3)

    prompt = execute.await_args.kwargs['prompt_to_send']
    assert prompt == '请处理附件\n\n本轮附件：\n.tailai_uploads/group/a.txt'
    assert started['user_message']['attachments'] == attachments
