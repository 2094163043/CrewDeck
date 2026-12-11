"""新会话发送快路径、工作区检查点与用量缓存回归测试。"""
from __future__ import annotations

import re
import subprocess

import pytest
from fastapi.testclient import TestClient

from modules import db as db_module
from modules import workspace_checkpoint
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """装配真实后端接口，但把模型执行替换为轻量假实现。"""
    db = HubDatabase(tmp_path / 'fast.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    pc = PCBridgeManager(db, runner)

    async def empty(**kwargs):
        return []

    monkeypatch.setattr(runner, 'inspect_engines_status', empty)
    monkeypatch.setattr(router, 'list_exits_with_status', empty)
    with TestClient(
        build_api_app(db, router, runner, pc_bridge=pc),
        client=('127.0.0.1', 50000),
        headers={'X-Real-IP': "100." + "125.125.108", 'X-TailAI-Admin-Node': '1'},
    ) as client:
        yield client, db, runner, pc
    db.close()


def _fake_start_turn(monkeypatch, runner, db):
    """记录发送参数并立即回执，避免测试触发真实 CLI。"""
    calls = []

    async def fake_start_turn(**options):
        calls.append(options)
        thread = options.get('preloaded_thread') or db.get_thread(options['thread_id'])
        return {
            'thread': thread,
            'user_message': {'id': 1},
            'assistant_message': {'id': 2},
            'effective_exit': 'auto',
            'handoff_from': '',
        }

    monkeypatch.setattr(runner, 'start_turn', fake_start_turn)
    return calls


@pytest.mark.parametrize('raw_cid', ['abcdef012345', ' ABCDEF012345 '])
def test_new_send_adopts_valid_client_thread_id(hub, monkeypatch, raw_cid):
    """合法预分配编号经过去空格和转小写后直接成为服务端会话编号。"""
    client, db, runner, _ = hub
    calls = _fake_start_turn(monkeypatch, runner, db)
    cid = raw_cid.strip().lower()

    response = client.post('/api/threads/new/send', json={
        'text': '普通消息', 'engine': 'agy', 'client_thread_id': raw_cid,
    })

    assert response.status_code == 200, response.text
    assert response.json()['thread']['id'] == cid
    assert db.get_thread(cid) is not None
    assert calls[-1]['preloaded_thread']['id'] == cid
    assert calls[-1]['is_new_thread'] is True


def test_new_send_collision_falls_back_to_generated_id(hub, monkeypatch):
    """预分配编号碰撞时不得覆盖旧会话，应生成新的十二位编号。"""
    client, db, runner, _ = hub
    calls = _fake_start_turn(monkeypatch, runner, db)
    cid = 'deadbeef1234'
    original = db.create_thread('既有会话', thread_id=cid)

    response = client.post('/api/threads/new/send', json={
        'text': '碰撞消息', 'engine': 'agy', 'client_thread_id': cid,
    })

    assert response.status_code == 200, response.text
    new_id = response.json()['thread']['id']
    assert new_id != cid
    assert re.fullmatch(r'[0-9a-f]{12}', new_id)
    assert db.get_thread(cid)['title'] == original['title']
    assert calls[-1]['preloaded_thread']['id'] == new_id


@pytest.mark.parametrize('raw_cid', [
    'abcde', 'abcdef/12345', '../abcdef0123', 'abcdef-12345',
])
def test_new_send_invalid_client_thread_id_falls_back(hub, monkeypatch, raw_cid):
    """长度、大小写、特殊字符和路径字符均不得进入会话主键。"""
    client, db, runner, _ = hub
    calls = _fake_start_turn(monkeypatch, runner, db)

    response = client.post('/api/threads/new/send', json={
        'text': '非法编号消息', 'engine': 'agy', 'client_thread_id': raw_cid,
    })

    assert response.status_code == 200, response.text
    new_id = response.json()['thread']['id']
    assert re.fullmatch(r'[0-9a-f]{12}', new_id)
    assert new_id != raw_cid.strip().lower()
    assert calls[-1]['is_new_thread'] is True


def test_non_git_workspace_never_forks_git(tmp_path, monkeypatch):
    """非 Git 工作区应在纯 Python 判定阶段失败，不启动任何子进程。"""
    work = tmp_path / 'plain'
    work.mkdir()
    calls = []

    def forbidden_run(*args, **kwargs):
        calls.append((args, kwargs))
        raise AssertionError('非 Git 工作区不应调用 subprocess.run')

    monkeypatch.setattr(workspace_checkpoint.subprocess, 'run', forbidden_run)
    with pytest.raises(ValueError, match='非 Git 工作区'):
        workspace_checkpoint.capture(work)
    assert calls == []


def _git(cwd, *args):
    """执行测试仓库初始化所需的 Git 命令。"""
    return subprocess.run(
        ['git', *args], cwd=cwd, check=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    ).stdout


@pytest.mark.parametrize('use_worktree', [False, True], ids=['repo', 'worktree'])
def test_git_workspace_capture_and_restore(tmp_path, use_worktree):
    """普通仓库与 worktree 都保留原有检查点捕获和还原能力。"""
    repo = tmp_path / 'repo'
    repo.mkdir()
    _git(repo, 'init', '-q')
    _git(repo, 'config', 'user.email', 'test@example.com')
    _git(repo, 'config', 'user.name', 'Test')
    tracked = repo / 'tracked.txt'
    tracked.write_text('已提交\n', encoding='utf-8')
    _git(repo, 'add', 'tracked.txt')
    _git(repo, 'commit', '-qm', 'initial')

    if use_worktree:
        work = tmp_path / 'worktree'
        _git(repo, 'worktree', 'add', '-q', '-b', 'checkpoint', str(work))
    else:
        work = repo

    tracked = work / 'tracked.txt'
    tracked.write_text('检查点内容\n', encoding='utf-8')
    key, names, patch = workspace_checkpoint.capture(work)
    row = {'repo': key, 'tracked': names, 'patch': patch}
    tracked.write_text('检查点之后\n', encoding='utf-8')

    restored = workspace_checkpoint.restore(work, row)

    assert restored['workspace_restored'] is True
    assert restored['restored_files'] == ['tracked.txt']
    assert tracked.read_text(encoding='utf-8') == '检查点内容\n'


def test_usage_cache_survives_twenty_seconds_and_billing_invalidates(tmp_path, monkeypatch):
    """同版本同日缓存超过旧时限仍命中，终态计费写入则立即重算。"""
    db = HubDatabase(tmp_path / 'usage.db')
    clock = [1000.0]
    monkeypatch.setattr(db_module.time, 'monotonic', lambda: clock[0])
    try:
        tid = db.create_thread('用量缓存')['id']
        mid = db.add_message(
            tid, 'assistant', '', engine='codex', model='gpt-5', status='streaming',
        )['id']
        original = db._read_usage
        calls = []

        def counted(days, revision):
            calls.append(days)
            return original(days, revision)

        monkeypatch.setattr(db, '_read_usage', counted)
        first = db.query_usage_analytics(7)
        clock[0] += 25.0
        assert db.query_usage_analytics(7) is first
        assert calls == [7]
        assert db._recent_usage_snapshot[1] > clock[0] + 3500.0

        db.update_message(mid, status='done', input_tokens=500, output_tokens=200)
        latest = db.query_usage_analytics(7)
        assert latest is not first
        assert calls == [7, 7]
        assert latest['totals']['turns'] == 1
        assert latest['totals']['input_tokens'] == 500
        assert latest['totals']['output_tokens'] == 200
    finally:
        db.close()


def test_thread_detail_peek_preserves_unread_until_non_peek(hub):
    """peek 预取不清已读，非 peek 请求保持消息内容一致并清除未读。"""
    client, db, _, _ = hub
    tid = db.create_thread('详情会话')['id']
    db.add_message(tid, 'assistant', '完整回复', engine='codex', status='done')
    db.set_thread_run_state(tid, unread_done=1)

    peek = client.get(f'/api/threads/{tid}?page=1&slim=1&peek=1')
    assert peek.status_code == 200, peek.text
    peek_payload = peek.json()
    assert peek_payload['thread']['unread_done'] == 1
    assert db.get_thread(tid)['unread_done'] == 1

    plain = client.get(f'/api/threads/{tid}?page=1&slim=1')
    assert plain.status_code == 200, plain.text
    plain_payload = plain.json()
    assert plain_payload['thread']['unread_done'] == 0
    assert db.get_thread(tid)['unread_done'] == 0
    assert plain_payload['messages'] == peek_payload['messages']
