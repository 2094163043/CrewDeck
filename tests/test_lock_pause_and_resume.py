"""工作区写锁暂停、活跃续等与释放通知的专项回归测试。"""

import asyncio
import json
import os
import sys
import time
from contextlib import ExitStack, closing
from types import SimpleNamespace

import pytest

from modules import subagent_harness as harness, subagent_snapshot as snapshot
from modules.db import HubDatabase


@pytest.fixture
def lock_env(tmp_path, monkeypatch):
    # 清理父进程上下文，避免测试继承真实的锁预算或父子关系。
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_PARENT_', 'TAILAI_SUBAGENT_', 'TAILAI_DEFAULT_SUBAGENT', 'TAILAI_DELEGATE_')):
            monkeypatch.delenv(key, raising=False)
    monkeypatch.delenv('TAILAI_THREAD_ID', raising=False)
    monkeypatch.delenv('TAILAI_MESSAGE_ID', raising=False)
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
    workspace = tmp_path / 'work'
    workspace.mkdir()
    with closing(HubDatabase(tmp_path / 'data' / 'hub.db')) as db:
        monkeypatch.setattr(harness, 'DB_PATH', db.db_path)
        monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *_: 'oracle_sg')
        monkeypatch.setattr(harness.cli, 'local_rules_text', lambda *_: '')
        yield workspace, db


def _install_fake_native(monkeypatch, prompts, spawn_times):
    # 保留真实子进程管道协议，只替换模型命令，便于断言排队期间没有启动进程。
    real_spawn = asyncio.create_subprocess_exec

    def build_command(engine, prompt, *args, **kwargs):
        prompts.append(prompt)
        reply = dict(type='item.completed', item=dict(type='agent_message', text='已完成'))
        code = 'import sys; sys.stdin.read(); print(sys.argv[1])'
        return [sys.executable, '-c', code, json.dumps(reply, ensure_ascii=False)], None

    async def spawn(*cmd, **options):
        spawn_times.append(harness.time.monotonic())
        return await real_spawn(*cmd, **options)

    monkeypatch.setattr(harness.cli, 'build_cli_command', build_command)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', spawn)


def test_lock_metadata_and_conflict_summary(lock_env):
    workspace, _ = lock_env
    locks = workspace.parent / 'locks'
    title = '这是一个超过二十四个字符的主对话标题用于验证截断行为'
    with snapshot.acquire_workspace_write_lock(
            str(workspace), 'main-holder', locks, allowed_paths=['src'], thread_id='thread-1',
            holder_kind='main_turn', title=title):
        conflict, = snapshot.inspect_workspace_lock_conflicts(str(workspace), locks, target_paths=['src/a'])
        assert conflict['thread_id'] == 'thread-1'
        assert conflict['holder_kind'] == 'main_turn'
        assert conflict['title'] == title
        assert conflict['thread_title'] == title and conflict['subagent_index'] is None
        assert snapshot.format_lock_holder_label(conflict) == f'会话「{title[:24]}」'
        assert snapshot.format_lock_conflict_summary([conflict]) == (
            f'会话「{title[:24]}」', 'src/a')

    assert snapshot.format_lock_conflict_summary([]) == ('未知任务', '待确认')
    assert snapshot.is_pid_alive(os.getpid())
    assert not snapshot.is_pid_alive(None)
    assert not snapshot.is_pid_alive(True)
    assert not snapshot.is_pid_alive(0)


@pytest.mark.parametrize('holder_kind', ['subagent', 'main_turn'])
def test_active_holder_extends_wait_without_starting_model(lock_env, monkeypatch, holder_kind):
    workspace, db = lock_env
    thread = db.create_thread()
    thread_id = thread['id']
    if holder_kind == 'subagent':
        db.create_subagent_run('active-holder', thread_id=thread_id, workspace_dir=str(workspace), task='持锁任务')
        db.update_subagent_run('active-holder', status='running')
    else:
        db.upsert_run_lease(thread_id, pid=os.getpid())

    prompts, spawn_times, events = [], [], []
    _install_fake_native(monkeypatch, prompts, spawn_times)
    clock = SimpleNamespace(now=0.0)
    monkeypatch.setattr(harness, 'time', SimpleNamespace(monotonic=lambda: clock.now, time=time.time))
    locks = snapshot.default_storage_root('subagent_locks', db, workspace)
    holder = snapshot.acquire_workspace_write_lock(
        str(workspace), 'active-holder', locks, allowed_paths=['src'], thread_id=thread_id,
        holder_kind=holder_kind, title='主对话持锁')
    holder.__enter__()
    released = False
    release_at = 0.7  # lock_wait_sec=0.3，释放点超过两倍预算。
    budget = 0.3

    async def sleep(seconds):
        nonlocal released
        clock.now += seconds
        if not released and clock.now >= release_at:
            holder.__exit__(None, None, None)
            released = True

    monkeypatch.setattr(asyncio, 'sleep', sleep)
    try:
        result = asyncio.run(harness.run_harness_subagent(
            'codex', '修改目标文件', str(workspace), db=db, timeout_sec=30, run_id='lock-waiter',
            subagent_depth=0, allowed_paths=['src/a'], thread_id=thread_id,
            routing_reason='主力槽', on_progress=events.append, lock_wait_sec=budget,
            isolation_mode='off'))
    finally:
        if not released:
            holder.__exit__(None, None, None)

    assert result['ok'], result
    assert result['content'] == '已完成'
    assert released and clock.now >= release_at
    # 模型进程只在锁释放后启动一次，排队期间没有任何词元消耗。
    assert len(spawn_times) == 1 and spawn_times[0] >= release_at
    acquired = [event for event in events if event.get('lock_acquired')]
    assert acquired and acquired[0]['waited_lock_sec'] >= 0.5
    assert '【锁释放通知】' in prompts[0]
    assert '重新读取目标文件最新内容' in prompts[0]


@pytest.mark.parametrize('status', [None, 'done'])
def test_inactive_holder_times_out_at_budget(lock_env, monkeypatch, status):
    workspace, db = lock_env
    if status is not None:
        db.create_subagent_run('inactive-holder', thread_id='thread-1', workspace_dir=str(workspace), task='已结束')
        db.update_subagent_run('inactive-holder', status=status)

    clock = SimpleNamespace(now=0.0)
    monkeypatch.setattr(harness, 'time', SimpleNamespace(monotonic=lambda: clock.now, time=time.time))

    async def sleep(seconds):
        clock.now += seconds

    monkeypatch.setattr(asyncio, 'sleep', sleep)
    locks = snapshot.default_storage_root('subagent_locks', db, workspace)
    stack = ExitStack()
    with snapshot.acquire_workspace_write_lock(
            str(workspace), 'inactive-holder', locks, allowed_paths=['src']):
        with pytest.raises(ValueError, match='等待工作区写锁超时'):
            asyncio.run(harness._queue_workspace_write_lock(
                stack, str(workspace), 'waiter', locks, ['src/a'], 30, None, lambda *_: None,
                lock_wait_sec=0.2, db=db))
    assert clock.now == pytest.approx(0.2)
    assert not stack._exit_callbacks


def test_same_thread_main_turn_lock_is_exempt_for_descendant(lock_env, monkeypatch):
    workspace, db = lock_env
    thread_id = db.create_thread()['id']
    prompts, spawn_times = [], []
    _install_fake_native(monkeypatch, prompts, spawn_times)
    # 单进程测试无法让当前进程成为自己的祖先，仅替换祖先判定，锁仍由真实存活 PID 持有。
    monkeypatch.setattr(snapshot, '_is_ancestor_pid', lambda pid: pid == os.getpid())
    locks = snapshot.default_storage_root('subagent_locks', db, workspace)
    with snapshot.acquire_workspace_write_lock(
            str(workspace), 'main-holder', locks, allowed_paths=['src'], thread_id=thread_id,
            holder_kind='main_turn', title='同会话主对话'):
        result = asyncio.run(harness.run_harness_subagent(
            'codex', '同会话派生任务', str(workspace), db=db, timeout_sec=30, run_id='descendant',
            subagent_depth=0, allowed_paths=['src/a'], thread_id=thread_id, lock_wait_sec=0,
            isolation_mode='off'))
    assert result['ok'], result
    assert len(spawn_times) == 1
    assert '【锁释放通知】' not in prompts[0]


def test_other_thread_main_turn_lock_queues_with_title(lock_env, monkeypatch):
    workspace, db = lock_env
    owner_thread = db.create_thread()['id']
    waiter_thread = db.create_thread()['id']
    db.upsert_run_lease(owner_thread, pid=os.getpid())
    prompts, spawn_times, events = [], [], []
    _install_fake_native(monkeypatch, prompts, spawn_times)
    locks = snapshot.default_storage_root('subagent_locks', db, workspace)
    with snapshot.acquire_workspace_write_lock(
            str(workspace), 'main-holder', locks, allowed_paths=['src'], thread_id=owner_thread,
            holder_kind='main_turn', title='标题'):
        result = asyncio.run(harness.run_harness_subagent(
            'codex', '跨会话任务', str(workspace), db=db, timeout_sec=30, run_id='cross-thread',
            subagent_depth=0, allowed_paths=['src/a'], thread_id=waiter_thread,
            on_progress=events.append, lock_wait_sec=0, isolation_mode='off'))
    assert not result['ok'] and '等待工作区写锁超时' in result['error']
    assert '会话「标题」' in result['error']
    queued = [event for event in events if event.get('status') == 'queued']
    assert queued and queued[0]['type'] == 'subagent_queue_waiting'
    assert queued[0]['routing_reason'].endswith('排队等锁：等待 会话「标题」 释放')
    assert '（' not in queued[0]['routing_reason'] and 'src/a' not in queued[0]['routing_reason']
    assert queued[0]['lock_wait']['summary'] == '会话「标题」'
    assert queued[0]['lock_wait']['holders'][0]['label'] == '会话「标题」'
    assert not spawn_times


def test_subagent_queue_enriches_legacy_holder_and_writes_own_metadata(lock_env):
    workspace, db = lock_env
    owner_thread = db.create_thread(title='宿主对话')['id']
    owner_message = db.add_message(owner_thread, 'assistant')['id']
    for sibling_id in ('sa_01', 'sa_02', 'sa_holder'):
        db.create_subagent_run(sibling_id, thread_id=owner_thread, message_id=owner_message,
                               workspace_dir=str(workspace), task='持锁任务')
    waiter_thread = db.create_thread(title='等待对话')['id']
    waiter_message = db.add_message(waiter_thread, 'assistant')['id']
    db.create_subagent_run('sa_wait_1', thread_id=waiter_thread, message_id=waiter_message,
                           workspace_dir=str(workspace), task='兄弟任务')
    db.create_subagent_run('sa_waiter', thread_id=waiter_thread, message_id=waiter_message,
                           workspace_dir=str(workspace), task='等待任务')
    locks = snapshot.default_storage_root('subagent_locks', db, workspace)
    notices = []
    stack = ExitStack()
    with snapshot.acquire_workspace_write_lock(
            str(workspace), 'sa_holder', locks, allowed_paths=['src'], title='过时标题'):
        # 模拟旧版本只写 title、没有 thread_title 的锁文件。
        lock_dir = snapshot._lock_dir(str(workspace), locks)
        active, = [path for path in lock_dir.glob('*.lock') if path.name != '.coord.lock']
        meta = json.loads(active.read_text(encoding='utf-8'))
        meta.pop('thread_title', None)
        active.write_text(json.dumps(meta, ensure_ascii=False), encoding='utf-8')
        with pytest.raises(ValueError, match='等待工作区写锁超时'):
            asyncio.run(harness._queue_workspace_write_lock(
                stack, str(workspace), 'sa_waiter', locks, ['src/a'], 30, None,
                lambda *args: notices.append(args), lock_wait_sec=0, db=db,
                thread_id=waiter_thread))
    assert notices
    holders, overlaps, lock_wait = notices[0]
    assert holders == '「宿主对话」子代理3' and overlaps == 'src/a'
    assert lock_wait['summary'] == holders
    assert lock_wait['holders'][0]['thread_title'] == '宿主对话'
    assert lock_wait['holders'][0]['subagent_index'] == 3
    assert lock_wait['holders'][0]['overlap_paths'] == ['src/a']

    asyncio.run(harness._queue_workspace_write_lock(
        stack, str(workspace), 'sa_waiter', locks, ['src/a'], 30, None,
        lambda *_: None, lock_wait_sec=0, db=db, thread_id=waiter_thread))
    own_lock, = snapshot.inspect_workspace_lock_conflicts(str(workspace), locks, target_paths=['src/a'])
    assert own_lock['run_id'] == 'sa_waiter'
    assert own_lock['thread_title'] == '等待对话' and own_lock['subagent_index'] == 2
    stack.close()


def test_bypass_event_skips_lock_wait_immediately(lock_env):
    workspace, db = lock_env
    locks = snapshot.default_storage_root('subagent_locks', db, workspace)
    stack = ExitStack()
    bypass = asyncio.Event()
    bypass.set()
    with snapshot.acquire_workspace_write_lock(
            str(workspace), 'holder', locks, allowed_paths=['src']):
        started, waited = asyncio.run(harness._queue_workspace_write_lock(
            stack, str(workspace), 'waiter', locks, ['src/a'], 30, None,
            lambda *_: pytest.fail('绕过事件不应触发排队通知'), lock_wait_sec=60, db=db,
            bypass_event=bypass))
        assert [lock['run_id'] for lock in snapshot.inspect_workspace_lock_conflicts(
            str(workspace), locks)] == ['holder']
    assert started > 0 and waited == 0.0
    assert not stack._exit_callbacks
