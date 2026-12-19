"""子代理上游回合存活守卫、跨阶段门禁与进程身份回归测试。"""

import asyncio
import contextlib
import json
import os
import sys
import time
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from modules import subagent_harness as harness
from modules.db import HubDatabase


@pytest.fixture(autouse=True)
def reset_guard_state(monkeypatch):
    # 每个用例独立重置进程身份与回合环境，避免跨用例缓存污染。
    monkeypatch.setattr(harness, '_IS_STANDALONE_CLI', False)
    monkeypatch.setattr(harness, '_CLI_TURN_CTX_FILE', '')
    monkeypatch.setattr(harness, '_RUNNER_IDENTITY_CACHE', None)
    for key in ('TAILAI_TURN_CTX_FILE', 'TAILAI_TURN_TOKEN', 'TAILAI_TURN_ENDED',
                'TAILAI_THREAD_ID', 'TAILAI_MESSAGE_ID'):
        monkeypatch.delenv(key, raising=False)


@pytest.fixture
def work(tmp_path):
    path = tmp_path / 'workspace'
    path.mkdir()
    return path


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'direct')
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    with closing(HubDatabase(tmp_path / 'data/hub.db')) as database:
        monkeypatch.setattr(harness, 'DB_PATH', database.db_path)
        yield database


def _write_ctx(path, **values):
    path.write_text(json.dumps(values, ensure_ascii=False), encoding='utf-8')
    return path


def _install_hanging_cli(monkeypatch, started):
    async def spawn(*cmd, cwd, **options):
        stdout = asyncio.StreamReader()
        stderr = asyncio.StreamReader()
        stderr.feed_eof()
        process = SimpleNamespace(
            stdin=Mock(drain=AsyncMock()), stdout=stdout, stderr=stderr,
            wait=AsyncMock(return_value=0), returncode=None, pid=0,
        )
        started.set()
        return process

    process_mock = AsyncMock(side_effect=spawn)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', process_mock)
    return process_mock


def _main_result():
    return {
        'ok': True, 'status': 'done', 'run_id': 'sa_main_guard', 'changed_files': [],
        'content': '主任务完成', 'change_summary': '', 'diff_excerpt': '',
        'duration_ms': 1, 'tool_count': 0, 'formatted_report': '主任务完成',
    }


def test_current_runner_identity_contains_mode_pgid_and_live_turn_token(tmp_path, monkeypatch):
    ctx = _write_ctx(tmp_path / 'ctx.json', TAILAI_TURN_TOKEN='token-first')  # privacy-audit: ignore
    monkeypatch.setenv(harness.TURN_CTX_FILE_ENV, str(ctx))
    monkeypatch.setattr(harness.os, 'getpgrp', lambda: 34567)

    first = harness._current_runner_identity()
    assert first['runner_mode'] == 'in_process'
    assert first['runner_pgid'] == 34567
    assert first['turn_token'] == 'token-first'

    # 令牌不能停留在进程级缓存中，下一回合必须随上下文原子切换。
    _write_ctx(ctx, TAILAI_TURN_TOKEN='token-second')  # privacy-audit: ignore
    assert harness._current_runner_identity()['turn_token'] == 'token-second'

    monkeypatch.setattr(harness, '_IS_STANDALONE_CLI', True)
    monkeypatch.setattr(harness, '_RUNNER_IDENTITY_CACHE', None)
    assert harness._current_runner_identity()['runner_mode'] == 'cli'


def test_cli_main_sets_identity_and_keeps_guard_snapshot_after_env_strip(tmp_path, monkeypatch):
    ctx = _write_ctx(tmp_path / 'ctx.json', TAILAI_TURN_TOKEN='cli-token')  # privacy-audit: ignore
    monkeypatch.setenv(harness.TURN_CTX_FILE_ENV, str(ctx))
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '检查'])
    observed = {}

    @contextlib.contextmanager
    def settings_db(_):
        yield None

    def fake_main(args, parser, db):
        observed.update(harness._current_runner_identity())
        observed['ctx_env_present'] = harness.TURN_CTX_FILE_ENV in os.environ
        guard = harness._UpstreamGuard('thread-a', 41)
        observed['origin_turn_ctx_file'] = guard.origin_turn_ctx_file
        return 0

    monkeypatch.setattr(harness, '_settings_db', settings_db)
    monkeypatch.setattr(harness.ea, 'inherited', lambda *args: contextlib.nullcontext())
    monkeypatch.setattr(harness, '_main', fake_main)

    assert harness.main() == 0
    assert observed['runner_mode'] == 'cli'
    assert observed['turn_token'] == 'cli-token'
    assert observed['ctx_env_present'] is False
    assert observed['origin_turn_ctx_file'] == str(ctx)


@pytest.mark.parametrize(
    'mutation,expected_reason',
    [
        ('delete', '上游回合上下文已关闭'),
        ('ended', '上游回合已结束'),
        ('message', '上游连接已切换至新回合'),
        ('token', '上游回合令牌已变更'),
    ],
    ids=['deleted', 'ended', 'message-switched', 'token-switched'],
)
def test_turn_context_guard_detects_all_upstream_transitions(tmp_path, mutation, expected_reason):
    ctx = _write_ctx(
        tmp_path / 'ctx.json', TAILAI_MESSAGE_ID='41', TAILAI_TURN_TOKEN='token-a',  # privacy-audit: ignore
        TAILAI_TURN_ENDED='0',
    )
    guard = harness._UpstreamGuard(
        'thread-a', 41, 'sa_guard', origin_turn_ctx_file=str(ctx), expected_turn_token='token-a',
    )
    assert guard.check() == (False, '')

    if mutation == 'delete':
        ctx.unlink()
    elif mutation == 'ended':
        _write_ctx(ctx, TAILAI_MESSAGE_ID='41', TAILAI_TURN_TOKEN='token-a', TAILAI_TURN_ENDED='1')  # privacy-audit: ignore
    elif mutation == 'message':
        _write_ctx(ctx, TAILAI_MESSAGE_ID='42', TAILAI_TURN_TOKEN='token-a', TAILAI_TURN_ENDED='0')  # privacy-audit: ignore
    else:
        _write_ctx(ctx, TAILAI_MESSAGE_ID='41', TAILAI_TURN_TOKEN='token-b', TAILAI_TURN_ENDED='0')  # privacy-audit: ignore

    assert guard.check() == (True, expected_reason)


def test_run_deleted_is_only_enforced_after_record_persisted(db):
    thread = db.create_thread('run 删除守卫测试')
    message = db.add_message(thread['id'], 'assistant', status='running')
    run_id = 'sa_deleted_guard'
    guard = harness._UpstreamGuard(thread['id'], message['id'], run_id, db=db)

    # 建库前必须传空 run_id，不能把尚不存在的记录误报为 run_deleted。
    assert guard.record_persisted is False
    assert guard.check() == (False, '')
    assert db.create_subagent_run(
        run_id, thread_id=thread['id'], message_id=message['id'], require_active_parent=True,
    ) is not None
    guard.mark_recorded()
    assert guard.check() == (False, '')

    with db._connect() as conn:
        conn.execute('DELETE FROM subagent_runs WHERE id=?', (run_id,))
    assert guard.check() == (True, 'run_deleted')


def test_legacy_db_fallback_detects_deleted_record_only_after_mark_recorded(db):
    thread = db.create_thread('旧版数据库兜底测试')
    message = db.add_message(thread['id'], 'assistant', status='running')
    run_id = 'sa_legacy_deleted'

    class LegacyDB:
        def _reader(self):
            return db._reader()

    guard = harness._UpstreamGuard(thread['id'], message['id'], run_id, db=LegacyDB())
    assert guard.check() == (False, '')
    db.create_subagent_run(run_id, thread_id=thread['id'], message_id=message['id'])
    guard.mark_recorded()
    assert guard.check() == (False, '')
    with db._connect() as conn:
        conn.execute('DELETE FROM subagent_runs WHERE id=?', (run_id,))
    assert guard.check() == (True, 'run_deleted')


def test_db_none_never_opens_default_production_database(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path / 'runtime'))
    monkeypatch.setattr(harness, 'DB_PATH', tmp_path / 'production.db')
    connect = Mock(side_effect=AssertionError('未传 db 时不得连接生产库'))
    monkeypatch.setattr(harness.sqlite3, 'connect', connect)
    guard = harness._UpstreamGuard('isolated-thread', 123, 'sa_isolated', db=None)

    assert guard.check() == (False, '')
    connect.assert_not_called()


def test_turn_context_guard_tolerates_transient_json_race(tmp_path):
    ctx = tmp_path / 'ctx.json'
    ctx.write_text('{', encoding='utf-8')
    guard = harness._UpstreamGuard(
        'thread-a', 41, 'sa_guard', origin_turn_ctx_file=str(ctx), expected_turn_token='token-a',
    )
    assert guard.check() == (False, '')


def test_abort_turn_signal_forces_hard_cancel(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    signal_dir = harness.subagent_signal_dir()
    signal_dir.mkdir(parents=True)
    (signal_dir / 'sa_abort.json').write_text(json.dumps({
        'abort_turn': True, 'abort_reason': '主回合已停止',
    }, ensure_ascii=False), encoding='utf-8')
    guard = harness._UpstreamGuard('thread-a', 41, 'sa_abort')

    assert guard.check() == (True, '主回合已停止')


@pytest.mark.parametrize('thread_id,message_id', [('', 0), ('thread-a', 0), ('', 41)])
def test_independent_calls_are_never_blocked(tmp_path, monkeypatch, thread_id, message_id):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    ctx = _write_ctx(tmp_path / 'ctx.json', TAILAI_TURN_ENDED='1', TAILAI_MESSAGE_ID='999')
    signal_dir = harness.subagent_signal_dir()
    signal_dir.mkdir(parents=True)
    (signal_dir / 'sa_independent.json').write_text(
        json.dumps({'abort_turn': True}), encoding='utf-8',
    )
    guard = harness._UpstreamGuard(
        thread_id, message_id, 'sa_independent', origin_turn_ctx_file=str(ctx),
    )

    assert guard.check() == (False, '')


def test_initial_execution_completion_gate_blocks_verify_and_blind_review(tmp_path, monkeypatch):
    ctx = _write_ctx(tmp_path / 'ctx.json', TAILAI_TURN_ENDED='0', TAILAI_MESSAGE_ID='41')
    monkeypatch.setenv(harness.TURN_CTX_FILE_ENV, str(ctx))
    verify = AsyncMock(return_value=(True, [], '通过'))
    once = AsyncMock(side_effect=lambda **kwargs: (_write_ctx(ctx, TAILAI_TURN_ENDED='1'), _main_result())[1])
    monkeypatch.setattr(harness, '_run_harness_subagent_once', once)
    monkeypatch.setattr(harness, '_run_verify_commands', verify)

    result = asyncio.run(harness.run_harness_subagent(
        'codex', '主任务', str(tmp_path), db=None, thread_id='thread-a', message_id=41,
        subagent_depth=0, verify_cmds=['echo must-not-run'], acceptance='必须零调用',
        verify_rounds=1, verify_cmd_timeout_sec=15,
    ))

    assert result['ok'] is False
    assert result['status'] == 'cancelled'
    assert result['upstream_end_reason'] == '上游回合已结束'
    assert once.await_count == 1
    verify.assert_not_awaited()


def test_post_verify_gate_blocks_blind_review_when_upstream_ends(tmp_path, monkeypatch):
    ctx = _write_ctx(tmp_path / 'ctx.json', TAILAI_TURN_ENDED='0', TAILAI_MESSAGE_ID='41')
    monkeypatch.setenv(harness.TURN_CTX_FILE_ENV, str(ctx))
    once = AsyncMock(return_value=_main_result())

    async def verify(*args, **kwargs):
        _write_ctx(ctx, TAILAI_TURN_ENDED='1')
        return True, [], '通过'

    verify_mock = AsyncMock(side_effect=verify)
    monkeypatch.setattr(harness, '_run_harness_subagent_once', once)
    monkeypatch.setattr(harness, '_run_verify_commands', verify_mock)

    result = asyncio.run(harness.run_harness_subagent(
        'codex', '主任务', str(tmp_path), db=None, thread_id='thread-a', message_id=41,
        subagent_depth=0, verify_cmds=['echo verify'], acceptance='必须零盲审',
        verify_rounds=1, verify_cmd_timeout_sec=15,
    ))

    assert result['status'] == 'cancelled'
    assert once.await_count == 1
    verify_mock.assert_awaited_once()


def test_pre_rework_gate_blocks_new_rework_record(tmp_path, monkeypatch):
    ctx = _write_ctx(tmp_path / 'ctx.json', TAILAI_TURN_ENDED='0', TAILAI_MESSAGE_ID='41')
    monkeypatch.setenv(harness.TURN_CTX_FILE_ENV, str(ctx))
    once = AsyncMock(side_effect=[_main_result(), {
        **_main_result(), 'run_id': 'sa_review_guard', 'ok': True,
        'content': '验收结论：不通过\n需要整改',
    }])

    def parse_verdict(text):
        # 盲审结论解析发生在盲审后检查之后，用于稳定触发打回前硬门禁。
        _write_ctx(ctx, TAILAI_TURN_ENDED='1')
        return False, '需要整改'

    monkeypatch.setattr(harness, '_run_harness_subagent_once', once)
    monkeypatch.setattr(harness, '_run_verify_commands', AsyncMock(return_value=(True, [], '通过')))
    monkeypatch.setattr(harness, '_parse_acceptance_verdict', parse_verdict)

    result = asyncio.run(harness.run_harness_subagent(
        'codex', '主任务', str(tmp_path), db=None, thread_id='thread-a', message_id=41,
        subagent_depth=0, verify_cmds=['echo verify'], acceptance='需要整改',
        verify_rounds=1, verify_cmd_timeout_sec=15,
    ))

    assert result['status'] == 'cancelled'
    assert once.await_count == 2  # 仅主任务与盲审，没有第三次整改记录。


def test_create_run_rejection_never_starts_engine(db, work, monkeypatch):
    monkeypatch.setattr(db, 'create_subagent_run', Mock(return_value=None))
    spawn = AsyncMock(side_effect=AssertionError('数据库拒绝后不得启动引擎'))
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', spawn)

    result = asyncio.run(harness._run_harness_subagent_once(
        'codex', '不应启动', str(work), db=db, subagent_depth=0, run_id='sa_rejected',
    ))

    assert result['ok'] is False
    assert result['status'] == 'cancelled'
    spawn.assert_not_awaited()
    assert db.get_subagent_run('sa_rejected') is None


@pytest.mark.parametrize('trigger', ['turn_ctx', 'abort_signal'], ids=['turn-ctx', 'abort-signal'])
def test_runtime_upstream_end_stops_native_process_group(db, work, tmp_path, monkeypatch, trigger):
    thread = db.create_thread('守卫运行期测试', workspace_dir=str(work))
    message = db.add_message(thread['id'], 'assistant', status='running')
    ctx = _write_ctx(
        tmp_path / 'ctx.json', TAILAI_TURN_ENDED='0', TAILAI_MESSAGE_ID=str(message['id']),
        TAILAI_TURN_TOKEN='runtime-token',  # privacy-audit: ignore
    )
    monkeypatch.setenv(harness.TURN_CTX_FILE_ENV, str(ctx))
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path / 'runtime'))
    started = asyncio.Event()
    _install_hanging_cli(monkeypatch, started)
    stop_group = AsyncMock()
    monkeypatch.setattr(harness, '_stop_group', stop_group)

    async def scenario():
        task = asyncio.create_task(harness._run_harness_subagent_once(
            'codex', '运行中上游结束', str(work), db=db, subagent_depth=0,
            thread_id=thread['id'], message_id=message['id'], run_id='sa_runtime_guard',
        ))
        started_wait = asyncio.create_task(started.wait())
        done, _ = await asyncio.wait([task, started_wait], timeout=3,
                                     return_when=asyncio.FIRST_COMPLETED)
        if task in done:
            started_wait.cancel()
            await asyncio.gather(started_wait, return_exceptions=True)
            raise AssertionError(f'原生引擎未启动：{task.result()}')
        started_wait.cancel()
        await asyncio.gather(started_wait, return_exceptions=True)
        if trigger == 'turn_ctx':
            _write_ctx(ctx, TAILAI_TURN_ENDED='1', TAILAI_MESSAGE_ID=str(message['id']),
                       TAILAI_TURN_TOKEN='runtime-token')  # privacy-audit: ignore
        else:
            signal_dir = harness.subagent_signal_dir(db)
            signal_dir.mkdir(parents=True, exist_ok=True)
            (signal_dir / 'sa_runtime_guard.json').write_text(json.dumps({
                'abort_turn': True, 'abort_reason': '运行中收到中止信号',
            }, ensure_ascii=False), encoding='utf-8')
        return await asyncio.wait_for(task, 4)

    began = time.monotonic()
    result = asyncio.run(scenario())
    elapsed = time.monotonic() - began

    assert result['ok'] is False
    assert result['status'] == 'cancelled'
    stop_group.assert_awaited()
    assert elapsed < 4
    assert db.get_subagent_run('sa_runtime_guard')['status'] == 'cancelled'
