"""子代理运行标识持久化、取消快速落库与 SIGHUP 兼容性回归测试。"""

import asyncio
import copy
import json
import os
import signal
import sys
import threading
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from modules import subagent_harness as harness
from modules.db import HubDatabase


@pytest.fixture(autouse=True)
def reset_runner_identity_cache(monkeypatch):
    # 每个用例独立验证进程标识缓存，避免 monkeypatch 的 PID 或主机名相互串扰。
    monkeypatch.setattr(harness, '_RUNNER_IDENTITY_CACHE', None)


@pytest.fixture
def work(tmp_path):
    path = tmp_path / 'workspace'
    path.mkdir()
    return path


@pytest.fixture
def db(tmp_path, monkeypatch):
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_DEFAULT_SUBAGENT', 'TAILAI_PARENT_', 'TAILAI_DELEGATE_', 'TAILAI_SUBAGENT_')):
            monkeypatch.delenv(key)
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'oracle_sg')
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    with closing(HubDatabase(tmp_path / 'data/hub.db')) as database:
        monkeypatch.setattr(harness, 'DB_PATH', database.db_path)
        yield database


def _install_fake_cli(monkeypatch, lines=(), *, hang=False, started=None):
    """伪造原生 CLI 进程，支持有限输出与等待外部取消的挂起状态。"""
    async def spawn(*cmd, cwd, **options):
        stdout = asyncio.StreamReader()
        for line in lines:
            stdout.feed_data((json.dumps(line) + '\n').encode())
        if not hang:
            stdout.feed_eof()
        stderr = asyncio.StreamReader()
        stderr.feed_eof()
        process = SimpleNamespace(
            stdin=Mock(drain=AsyncMock()), stdout=stdout, stderr=stderr,
            wait=AsyncMock(return_value=0), returncode=None if hang else 0, pid=0,
        )
        if started is not None:
            started.set()
        return process

    process_mock = AsyncMock(side_effect=spawn)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', process_mock)
    monkeypatch.setattr(harness, '_stop_group', AsyncMock())
    return process_mock


def _assert_identity(metrics, *, require_start_ticks=True):
    assert metrics['runner_pid'] == os.getpid()
    assert isinstance(metrics['runner_host'], str) and metrics['runner_host']
    if require_start_ticks and sys.platform.startswith('linux'):
        assert isinstance(metrics['runner_start_ticks'], int)
        assert metrics['runner_start_ticks'] > 0


def test_current_runner_identity_reports_live_process():
    identity = harness._current_runner_identity()

    _assert_identity(identity)
    assert identity['runner_host'] == harness.socket.gethostname()
    # 返回副本，调用方补写账号等字段时不能污染进程级缓存。
    identity['runner_pid'] = -1
    assert harness._current_runner_identity()['runner_pid'] == os.getpid()


def test_current_runner_identity_parses_comm_and_caches_per_pid(monkeypatch):
    monkeypatch.setattr(sys, 'platform', 'linux')
    monkeypatch.setattr(harness.os, 'getpid', lambda: 4321)
    monkeypatch.setattr(harness.socket, 'gethostname', lambda: 'runner-host')
    # comm 中同时放空格与右括号，只有 rfind(')') 才能找到真正的字段边界。
    tail = ['S', *map(str, range(4, 23))]
    tail[-1] = '987654'
    stat_text = f"4321 (worker ) tricky) {' '.join(tail)}"
    read_stat = Mock(return_value=stat_text)
    monkeypatch.setattr(harness.Path, 'read_text', read_stat)

    first = harness._current_runner_identity()
    second = harness._current_runner_identity()

    assert first == dict(runner_pid=4321, runner_host='runner-host', runner_start_ticks=987654)
    assert second == first
    assert read_stat.call_count == 1
    # fork 后 PID 变化必须重新读取，不能沿用父进程的启动刻度。
    monkeypatch.setattr(harness.os, 'getpid', lambda: 4322)
    child = harness._current_runner_identity()
    assert child['runner_pid'] == 4322 and child['runner_start_ticks'] == 987654
    assert read_stat.call_count == 2


@pytest.mark.parametrize('stat_text', ['损坏的 stat', '4321 (worker) S 1 2 3'])
def test_current_runner_identity_omits_start_ticks_on_parse_failure(monkeypatch, stat_text):
    monkeypatch.setattr(sys, 'platform', 'linux')
    monkeypatch.setattr(harness.os, 'getpid', lambda: 4321)
    monkeypatch.setattr(harness.socket, 'gethostname', lambda: 'runner-host')
    monkeypatch.setattr(harness.Path, 'read_text', Mock(return_value=stat_text))

    assert harness._current_runner_identity() == dict(runner_pid=4321, runner_host='runner-host')


def test_current_runner_identity_omits_start_ticks_on_read_failure(monkeypatch):
    monkeypatch.setattr(sys, 'platform', 'linux')
    monkeypatch.setattr(harness.os, 'getpid', lambda: 4321)
    monkeypatch.setattr(harness.socket, 'gethostname', lambda: 'runner-host')
    monkeypatch.setattr(harness.Path, 'read_text', Mock(side_effect=OSError('读取失败')))

    assert harness._current_runner_identity() == dict(runner_pid=4321, runner_host='runner-host')


def test_current_runner_identity_skips_proc_on_non_linux(monkeypatch):
    monkeypatch.setattr(sys, 'platform', 'win32')
    read_stat = Mock(side_effect=AssertionError('非 Linux 不应读取 /proc'))
    monkeypatch.setattr(harness.Path, 'read_text', read_stat)

    identity = harness._current_runner_identity()

    assert identity['runner_pid'] == os.getpid()
    assert identity['runner_host']
    assert 'runner_start_ticks' not in identity
    read_stat.assert_not_called()


def test_begin_record_and_runtime_persist_keep_runner_identity(db, work, monkeypatch):
    run_id = 'sa_runner_identity'
    created = []
    updates = []
    original_create = db.create_subagent_run
    original_update = db.update_subagent_run

    def create_subagent_run(record_id='', **fields):
        row = original_create(record_id, **fields)
        if row:
            created.append(copy.deepcopy(row))
        return row

    def update_subagent_run(record_id, **fields):
        row = original_update(record_id, **fields)
        if row and record_id == run_id:
            updates.append(copy.deepcopy(row))
        return row

    monkeypatch.setattr(db, 'create_subagent_run', create_subagent_run)
    monkeypatch.setattr(db, 'update_subagent_run', update_subagent_run)
    _install_fake_cli(monkeypatch, [
        {'type': 'thread.started', 'thread_id': 'session-identity'},
        {'type': 'item.completed', 'item': {'id': 'cmd1', 'type': 'command_execution',
                                          'command': 'true', 'status': 'completed', 'exit_code': 0}},
        {'type': 'item.completed', 'item': {'id': 'msg1', 'type': 'agent_message', 'text': '运行中已完成'}},
    ])

    result = asyncio.run(harness._run_harness_subagent_once(
        'codex', '验证运行标识', str(work), db=db, subagent_depth=0, run_id=run_id))

    assert result['ok'], result
    assert len(created) == 1
    # 建记录瞬间已有标识，不依赖后续任何一次 persist。
    assert created[0]['status'] == 'running'
    _assert_identity(created[0]['stage_metrics'])
    runtime = [row for row in updates if row['status'] == 'running' and row['tool_count'] >= 1]
    assert runtime
    for row in runtime:
        # executor 由 build_telemetry 之后写入，可确认这里经历过遥测字典重建。
        assert row['stage_metrics']['executor'] == 'native-cli'
        _assert_identity(row['stage_metrics'])
    assert all('runner_pid' in row['stage_metrics'] for row in updates)
    _assert_identity(db.get_subagent_run(run_id)['stage_metrics'])


def test_cancel_fast_persists_before_stop_and_blocked_snapshot(db, work, monkeypatch):
    run_id = 'sa_cancel_fast'
    started = asyncio.Event()
    collect_entered = threading.Event()
    release_collect = threading.Event()
    events = []
    fast_updates = []
    observed_at_collect = []
    original_update = db.update_subagent_run

    def update_subagent_run(record_id, **fields):
        # 快速取消写库只带终态字段；最终 persist 还会带 content、stage_metrics 等字段。
        if record_id == run_id and fields.get('status') == 'cancelled' and 'stage_metrics' not in fields:
            events.append('fast_cancel')
            fast_updates.append(dict(fields))
        return original_update(record_id, **fields)

    async def stop_group(proc):
        events.append('stop_group')

    def collect_run_changes(*args, **kwargs):
        events.append('collect')
        # 模拟 SIGKILL 打断 finish：进入扫盘后先阻塞，再以取消异常终止收尾任务。
        observed_at_collect.append(db.get_subagent_run(run_id))
        collect_entered.set()
        if not release_collect.wait(3):
            raise RuntimeError('等待释放快照超时')
        raise asyncio.CancelledError('模拟强杀打断快照收集')

    monkeypatch.setattr(db, 'update_subagent_run', update_subagent_run)
    _install_fake_cli(monkeypatch, hang=True, started=started)
    monkeypatch.setattr(harness, '_stop_group', stop_group)
    monkeypatch.setattr(harness.snap_mod, 'collect_run_changes', collect_run_changes)

    async def scenario():
        task = asyncio.create_task(harness._run_harness_subagent_once(
            'codex', '运行中取消', str(work), db=db, subagent_depth=0, run_id=run_id))
        await asyncio.wait_for(started.wait(), 3)
        assert db.get_subagent_run(run_id)['status'] == 'running'
        task.cancel()
        # 快照仍阻塞时单独检查数据库，证明取消终态没有等待 finish 完成。
        entered = await asyncio.wait_for(asyncio.to_thread(collect_entered.wait), 3)
        assert entered
        release_collect.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())

    assert events[:3] == ['fast_cancel', 'stop_group', 'collect']
    # 首次取消与快照收尾再次取消都应能独立快速落库。
    assert events.count('fast_cancel') == 2
    assert fast_updates
    for fields in fast_updates:
        assert fields['status'] == 'cancelled'
        assert fields['error_text'] == '子任务已取消'
        assert fields['finished_at'] > 0
        assert isinstance(fields['duration_ms'], int) and fields['duration_ms'] >= 0
    assert observed_at_collect
    early = observed_at_collect[0]
    assert early['status'] == 'cancelled'
    assert early['finished_at'] > 0
    assert early['error_text'] == '子任务已取消'
    _assert_identity(early['stage_metrics'])
    assert db.get_subagent_run(run_id)['status'] == 'cancelled'


def test_cancel_signals_include_sigterm_sigint_and_sighup():
    assert signal.SIGTERM in harness._CANCEL_SIGNALS
    assert signal.SIGINT in harness._CANCEL_SIGNALS
    if hasattr(signal, 'SIGHUP'):
        assert signal.SIGHUP in harness._CANCEL_SIGNALS
