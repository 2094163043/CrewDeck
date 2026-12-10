"""附件展示正文与模型提示词路径补全的回归测试。"""
from __future__ import annotations

import asyncio
import copy
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.context_bridge import _format_message_for_handoff
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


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
