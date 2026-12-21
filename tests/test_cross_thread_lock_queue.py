"""跨对话主轮次非阻塞并行、专属目录并发轻提示与子代理路径写锁保持的专项回归。"""
import asyncio
import os
from contextlib import closing
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli
from modules import subagent_harness as harness
from modules import subagent_snapshot as snapshot
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture
def manager(tmp_path, monkeypatch):
    # 等锁预算由测试显式传入，避免开发机环境变量改变回归语义。
    monkeypatch.delenv('TAILAI_SUBAGENT_LOCK_WAIT_SEC', raising=False)
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
    with closing(HubDatabase(tmp_path / 'hub.db')) as db:
        router = LocalExitProxyRouter()
        runner = cli.ThreadRunManager(db, router)
        monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'}))
        monkeypatch.setattr(cli, '_discovered_main_engine', lambda *_: {})
        monkeypatch.setattr(cli, 'schedule_auto_title', lambda *_: None)
        yield runner, db, tmp_path


def _drain(queue):
    events = []
    while not queue.empty():
        events.append(queue.get_nowait())
    return events


async def _start(runner, tid, workspace, mode='auto', engine='codex'):
    started = await runner.start_turn(
        tid, f'测试 {tid}', engine, permission_mode=mode, workspace_dir=str(workspace),
        subagent_lock_wait_sec=60, suppress_push=True)
    return started, runner._active_tasks[tid]


def test_shared_default_workspace_runs_in_parallel_without_lock_or_notice(manager, monkeypatch):
    """公共默认空间（workspaces/default）下不同引擎/模型的可写主对话直接并行，零锁、零横条噪音。"""
    runner, db, root = manager
    default_ws = root / 'default'
    default_ws.mkdir()
    monkeypatch.setattr(cli, 'DEFAULT_WORKSPACES', [{'id': 'default', 'name': '默认远程 AI 空间', 'path': str(default_ws)}])
    a = db.create_thread(title='机制分析', workspace_dir=str(default_ws))
    b = db.create_thread(title='全能更名原因', workspace_dir=str(default_ws))
    both_running = asyncio.Event()
    release = asyncio.Event()
    calls = []

    async def execute(**kwargs):
        calls.append(kwargs['thread_id'])
        if len(calls) == 2:
            both_running.set()
        await release.wait()
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    b_events = runner.subscribe(b['id'])

    async def scenario():
        try:
            _, task_a = await _start(runner, a['id'], default_ws, mode='auto', engine='droid')
            _, task_b = await _start(runner, b['id'], default_ws, mode='auto', engine='agy')
            await asyncio.wait_for(both_running.wait(), 3)
            assert set(calls) == {a['id'], b['id']}
            assert not runner.enrich_thread_state({'id': a['id']})['waiting_lock']
            assert not runner.enrich_thread_state({'id': b['id']})['waiting_lock']
            lock_root = snapshot.default_storage_root('subagent_locks', db, default_ws)
            assert snapshot.inspect_workspace_lock_conflicts(str(default_ws), lock_root) == []
            assert not [e for e in _drain(b_events) if e.get('type') in ('turn_lock_waiting', 'turn_lock_concurrent')]
            release.set()
            await asyncio.wait_for(asyncio.gather(task_a, task_b), 5)
            assistant_b = [m for m in db.list_messages(b['id']) if m['role'] == 'assistant'][0]
            assert 'lock_queue' not in (assistant_b.get('stage_metrics') or {})
        finally:
            release.set()
            for task in (runner._active_tasks.get(a['id']), runner._active_tasks.get(b['id'])):
                if task and not task.done():
                    task.cancel()
            await asyncio.gather(*(t for t in (runner._active_tasks.get(a['id']), runner._active_tasks.get(b['id']))
                                   if t), return_exceptions=True)
    asyncio.run(scenario())


def test_project_workspace_runs_in_parallel_with_nonblocking_concurrent_notice(manager, monkeypatch):
    """专属项目目录下两个可写主对话不阻塞直接并行，后启动会话收到非阻塞并发轻提示，结束后状态清理干净。"""
    runner, db, root = manager
    workspace = root / 'project_repo'
    workspace.mkdir()
    a = db.create_thread(title='会话 A', workspace_dir=str(workspace))
    b = db.create_thread(title='会话 B', workspace_dir=str(workspace))
    c = db.create_thread(title='会话 C', workspace_dir=str(workspace))
    a_started = asyncio.Event()
    both_running = asyncio.Event()
    release_ab = asyncio.Event()
    calls = []

    async def execute(**kwargs):
        tid = kwargs['thread_id']
        calls.append(tid)
        if tid == a['id']:
            a_started.set()
        if {a['id'], b['id']}.issubset(calls):
            both_running.set()
        if tid in (a['id'], b['id']):
            await release_ab.wait()
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    b_events = runner.subscribe(b['id'])
    c_events = runner.subscribe(c['id'])

    async def scenario():
        try:
            _, task_a = await _start(runner, a['id'], workspace)
            await asyncio.wait_for(a_started.wait(), 3)
            _, task_b = await _start(runner, b['id'], workspace)
            # 会话 B 无需等待 A 释放即可同时进入模型执行。
            await asyncio.wait_for(both_running.wait(), 3)
            assert not runner.enrich_thread_state({'id': b['id']})['waiting_lock']
            notices = [e for e in _drain(b_events) if e.get('type') == 'turn_lock_concurrent']
            assert notices and notices[0]['holders'] == '会话「会话 A」'
            assistant_b = [m for m in db.list_messages(b['id']) if m['role'] == 'assistant'][0]
            assert assistant_b['stage_metrics']['lock_queue'] == {
                'waiting': False,
                'concurrent': True,
                'holders': '会话「会话 A」',
                'overlaps': '全工作区',
            }

            release_ab.set()
            await asyncio.wait_for(asyncio.gather(task_a, task_b), 5)
            db.delete_run_lease(a['id'])
            db.delete_run_lease(b['id'])
            for _ in range(50):
                if not db.list_live_leased_thread_ids():
                    break
                await asyncio.sleep(.02)
            assert runner._active_auto_turns == {}

            # 前序会话全部结束后，新会话 C 启动不再触发并发提示。
            _, task_c = await _start(runner, c['id'], workspace)
            await asyncio.wait_for(task_c, 5)
            assert not [e for e in _drain(c_events) if e.get('type') == 'turn_lock_concurrent']
            assistant_c = [m for m in db.list_messages(c['id']) if m['role'] == 'assistant'][0]
            assert 'lock_queue' not in (assistant_c.get('stage_metrics') or {})
        finally:
            release_ab.set()
            for tid in (a['id'], b['id'], c['id']):
                task = runner._active_tasks.get(tid)
                if task and not task.done():
                    task.cancel()
            await asyncio.gather(*(t for t in (runner._active_tasks.get(x) for x in (a['id'], b['id'], c['id']))
                                   if t), return_exceptions=True)
    asyncio.run(scenario())


@pytest.mark.parametrize('mode', ['delegate', 'plan'])
def test_delegate_and_plan_do_not_block_or_trigger_concurrent_notice(manager, monkeypatch, mode):
    runner, db, root = manager
    workspace = root / 'workspace'
    workspace.mkdir()
    a = db.create_thread(title='只读或主审', workspace_dir=str(workspace), permission_mode=mode)
    b = db.create_thread(title='读写会话', workspace_dir=str(workspace))
    both_started = asyncio.Event()
    release = asyncio.Event()
    calls = []

    async def execute(**kwargs):
        calls.append(kwargs['thread_id'])
        if len(calls) == 2:
            both_started.set()
        await release.wait()
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    b_events = runner.subscribe(b['id'])

    async def scenario():
        try:
            _, task_a = await _start(runner, a['id'], workspace, mode)
            _, task_b = await _start(runner, b['id'], workspace, 'auto')
            await asyncio.wait_for(both_started.wait(), 3)
            assert set(calls) == {a['id'], b['id']}
            assert not runner.enrich_thread_state({'id': b['id']})['waiting_lock']
            assert not [e for e in _drain(b_events) if e.get('type') == 'turn_lock_concurrent']
            release.set()
            await asyncio.wait_for(asyncio.gather(task_a, task_b), 5)
        finally:
            release.set()
            for task in (runner._active_tasks.get(a['id']), runner._active_tasks.get(b['id'])):
                if task and not task.done():
                    task.cancel()
            await asyncio.gather(*(t for t in (runner._active_tasks.get(a['id']), runner._active_tasks.get(b['id']))
                                   if t), return_exceptions=True)
    asyncio.run(scenario())


def test_subagent_lock_stays_enforced_while_main_turn_stays_nonblocking(manager, monkeypatch):
    """子代理持有路径写锁时：跨会话主对话不阻塞仅提示，而跨会话子代理仍严格按路径写锁互斥。"""
    runner, db, root = manager
    workspace = root / 'workspace'
    (workspace / 'src').mkdir(parents=True)
    owner_thread = db.create_thread(title='子代理宿主', workspace_dir=str(workspace), permission_mode='delegate')
    main_thread = db.create_thread(title='并行主对话', workspace_dir=str(workspace))
    other_sa_thread = db.create_thread(title='另一个子代理宿主', workspace_dir=str(workspace))
    owner_message = db.add_message(owner_thread['id'], 'assistant')['id']
    db.create_subagent_run('sa_sibling', thread_id=owner_thread['id'], message_id=owner_message,
                           workspace_dir=str(workspace), task='兄弟任务')
    db.create_subagent_run('sa_holder_1', thread_id=owner_thread['id'], message_id=owner_message,
                           workspace_dir=str(workspace), task='持锁任务')
    db.upsert_run_lease(owner_thread['id'], pid=os.getpid())

    calls = []

    async def execute(**kwargs):
        calls.append(kwargs['thread_id'])
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    lock_root = snapshot.default_storage_root('subagent_locks', db, workspace)
    main_events = runner.subscribe(main_thread['id'])

    with snapshot.acquire_workspace_write_lock(
            str(workspace), 'sa_holder_1', lock_root, allowed_paths=['src/a'],
            thread_id=owner_thread['id'], holder_kind='subagent'):
        # 1. 主对话不阻塞，立即执行并收到包含持锁子代理名称的非阻塞轻提示。
        async def run_main():
            _, task = await _start(runner, main_thread['id'], workspace)
            await asyncio.wait_for(task, 5)

        asyncio.run(run_main())
        assert calls == [main_thread['id']]
        notices = [e for e in _drain(main_events) if e.get('type') == 'turn_lock_concurrent']
        assert notices and notices[0]['holders'] == '「子代理宿主」子代理2'
        assert 'sa_holder_1' not in notices[0]['holders']
        assert 'src/a' in notices[0]['overlaps']

        # 2. 跨会话子代理尝试写入重叠路径 src/a 时，仍严格排队/超时互斥。
        sa_result = asyncio.run(harness.run_harness_subagent(
            'codex', '并发子代理写冲突', str(workspace), db=db, timeout_sec=30,
            run_id='sa_waiter_2', subagent_depth=0, allowed_paths=['src/a'],
            thread_id=other_sa_thread['id'], lock_wait_sec=0, isolation_mode='off'))
        assert not sa_result['ok'] and '等待工作区写锁超时' in sa_result['error']
        assert '「子代理宿主」子代理2' in sa_result['error']


def test_bypass_route_compat_and_404(manager):
    runner, db, root = manager
    workspace = root / 'workspace'
    workspace.mkdir()
    t = db.create_thread(title='兼容跳过接口', workspace_dir=str(workspace))
    app = build_api_app(db, runner.exit_router, runner)

    with TestClient(app, client=('127.0.0.1', 50000)) as client:
        res = client.post(f"/api/threads/{t['id']}/bypass-lock")
        assert res.status_code == 200
        assert res.json()['ok'] is True and res.json()['bypassed'] is False
        assert client.post('/api/threads/not-found/bypass-lock').status_code == 404
