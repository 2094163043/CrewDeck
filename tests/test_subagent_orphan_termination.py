"""常驻引擎回合结束标记与孤儿子代理进程树终止回归。"""

import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

from modules import turn_control as tc


def _wait_for_file(path: Path, process: subprocess.Popen | None = None, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.is_file():
            return
        if process is not None and process.poll() is not None:
            raise AssertionError(f'子进程提前退出：{process.returncode}')
        time.sleep(0.02)
    raise AssertionError(f'等待文件超时：{path}')


def _pid_is_running(pid: int, start_ticks: int | None = None) -> bool:
    info = tc._read_linux_proc_stat(pid)
    if info is None or info[0] == 'Z':
        return False
    return start_ticks is None or start_ticks <= 0 or info[3] == start_ticks


def _force_cleanup(process: subprocess.Popen, descendant_pids: dict[int, int]) -> None:
    for pid, start_ticks in descendant_pids.items():
        if _pid_is_running(pid, start_ticks):
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
    if process.poll() is None:
        try:
            process.kill()
        except OSError:
            pass
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def test_turn_context_write_mark_and_reactivate(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    ctx = tc.TurnContextFile()
    try:
        ctx.write_from_env({
            tc.TURN_TOKEN_ENV: 'token-1',
            'TAILAI_THREAD_ID': 'thread-1',
            'TAILAI_MESSAGE_ID': '41',
            tc.TURN_ENDED_ENV: '1',
        })
        active = json.loads(ctx.path.read_text(encoding='utf-8'))
        assert active[tc.TURN_TOKEN_ENV] == 'token-1'
        assert active['TAILAI_THREAD_ID'] == 'thread-1'
        assert active['TAILAI_MESSAGE_ID'] == '41'
        assert tc.TURN_ENDED_ENV not in active
        assert tc.TURN_TOKEN_ENV in tc.TURN_CTX_ENV_KEYS

        replace_calls = []
        original_replace = tc.os.replace

        def record_replace(source, destination):
            replace_calls.append((Path(source), Path(destination)))
            return original_replace(source, destination)

        monkeypatch.setattr(tc.os, 'replace', record_replace)
        ctx.mark_ended()
        ended = json.loads(ctx.path.read_text(encoding='utf-8'))
        assert ended == {**active, tc.TURN_ENDED_ENV: '1'}
        assert replace_calls and replace_calls[-1][1] == ctx.path
        assert list(ctx.path.parent.iterdir()) == [ctx.path]

        ctx.write_from_env({
            tc.TURN_TOKEN_ENV: 'token-2',
            'TAILAI_THREAD_ID': 'thread-2',
            'TAILAI_MESSAGE_ID': '42',
            tc.TURN_ENDED_ENV: '1',
        })
        reactivated = json.loads(ctx.path.read_text(encoding='utf-8'))
        assert reactivated[tc.TURN_TOKEN_ENV] == 'token-2'
        assert reactivated['TAILAI_THREAD_ID'] == 'thread-2'
        assert reactivated['TAILAI_MESSAGE_ID'] == '42'
        assert tc.TURN_ENDED_ENV not in reactivated
    finally:
        ctx.close()


def test_turn_context_mark_ended_reads_existing_and_silences_errors(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    ctx = tc.TurnContextFile()
    try:
        ctx.write_from_env({tc.TURN_TOKEN_ENV: 'cached', 'TAILAI_THREAD_ID': 'thread'})
        existing = {tc.TURN_TOKEN_ENV: 'disk', 'TAILAI_MESSAGE_ID': '99', 'extra': ['保留']}
        ctx.path.write_text(json.dumps(existing), encoding='utf-8')
        ctx._last_payload = None
        ctx.mark_ended()
        assert json.loads(ctx.path.read_text(encoding='utf-8')) == {
            **existing, tc.TURN_ENDED_ENV: '1',
        }

        before = ctx.path.read_bytes()

        def fail_replace(*args):
            raise OSError('模拟替换失败')

        monkeypatch.setattr(tc.os, 'replace', fail_replace)
        ctx.mark_ended()
        assert ctx.path.read_bytes() == before
        assert list(ctx.path.parent.iterdir()) == [ctx.path]
        ctx.path.unlink()
        ctx.mark_ended()
    finally:
        ctx.close()


def test_subagent_signal_path_and_merge(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    default_path = tc.subagent_signal_file_path('run_1')
    assert default_path == tmp_path / 'subagent_signals' / 'run_1.json'
    assert tc.subagent_signal_file_path('../bad', tmp_path) is None
    assert tc.subagent_signal_file_path('a' * 65, tmp_path) is None
    assert not tc.write_subagent_abort_signal('../bad', '忽略', tmp_path)

    custom_dir = tmp_path / 'signals'
    path = tc.subagent_signal_file_path('run_1', custom_dir)
    assert path is not None
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({'action': 'checkpoint_stop', 'keep': 42}), encoding='utf-8')
    assert tc.write_subagent_abort_signal('run_1', '停止原因', custom_dir)
    payload = json.loads(path.read_text(encoding='utf-8'))
    assert payload['action'] == 'checkpoint_stop'
    assert payload['keep'] == 42
    assert payload['abort_turn'] is True
    assert payload['checkpoint_stop'] is True
    assert payload['stop_note'] == '停止原因'
    assert payload['abort_reason'] == '停止原因'
    assert isinstance(payload['updated_at'], float)
    assert list(path.parent.iterdir()) == [path]


@pytest.mark.skipif(not sys.platform.startswith('linux'), reason='进程身份校验依赖 Linux proc')
def test_standalone_pid_rejects_unsafe_or_reused_process(monkeypatch):
    monkeypatch.setattr(tc.socket, 'gethostname', lambda: 'host-a')
    monkeypatch.setattr(tc, '_read_linux_proc_stat', lambda pid: ('S', 1, 700, 12345))
    monkeypatch.setattr(tc, '_read_linux_proc_cmdline', lambda pid: 'python -c subagent_harness --run')

    assert not tc.is_standalone_subagent_pid(os.getpid())
    assert not tc.is_standalone_subagent_pid(4321, runner_mode='in_process')
    assert not tc.is_standalone_subagent_pid(4321, expected_host='host-b')
    assert not tc.is_standalone_subagent_pid(4321, expected_start_ticks=12346)
    assert tc.is_standalone_subagent_pid(
        4321, expected_start_ticks=12345, expected_host='host-a', runner_mode='standalone')

    monkeypatch.setattr(tc, '_read_linux_proc_cmdline', lambda pid: 'python worker.py --serve')
    assert not tc.is_standalone_subagent_pid(4321)
    monkeypatch.setattr(tc, '_read_linux_proc_cmdline', lambda pid: 'python app.py --slot 1')
    assert not tc.is_standalone_subagent_pid(4321)
    monkeypatch.setattr(tc, '_read_linux_proc_cmdline', lambda pid: 'python router.py --port 8000')
    assert not tc.is_standalone_subagent_pid(4321)
    monkeypatch.setattr(tc, '_read_linux_proc_stat', lambda pid: ('Z', 1, 700, 12345))
    assert not tc.is_standalone_subagent_pid(4321)


@pytest.mark.skipif(not sys.platform.startswith('linux'), reason='真实进程树测试依赖 Linux proc')
def test_terminate_kills_sigterm_ignoring_tree_and_writes_signal(tmp_path):
    run_id = 'tree_run-1'
    signal_dir = tmp_path / 'signals'
    pid_file = tmp_path / 'grandchild.json'
    script = r'''
import json
import signal
import subprocess
import sys
import time

signal.signal(signal.SIGTERM, signal.SIG_IGN)
child = subprocess.Popen(
    [sys.executable, '-c', 'import time; time.sleep(120)', 'tailai-test-grandchild'],
    start_new_session=True,
)
with open(sys.argv[1], 'w', encoding='utf-8') as stream:
    json.dump({'grandchild_pid': child.pid}, stream)
while True:
    time.sleep(1)
'''
    process = subprocess.Popen(
        [sys.executable, '-c', script, str(pid_file), 'tailai-test-subagent'],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    descendant_ticks: dict[int, int] = {}
    try:
        _wait_for_file(pid_file, process)
        grandchild_pid = json.loads(pid_file.read_text(encoding='utf-8'))['grandchild_pid']
        parent_info = tc._read_linux_proc_stat(process.pid)
        grandchild_info = tc._read_linux_proc_stat(grandchild_pid)
        assert parent_info is not None and grandchild_info is not None
        assert grandchild_pid in tc.collect_descendant_pids({process.pid})
        assert grandchild_info[2] == grandchild_pid
        descendant_ticks[grandchild_pid] = grandchild_info[3]

        signal_path = tc.subagent_signal_file_path(run_id, signal_dir)
        assert signal_path is not None
        signal_path.parent.mkdir(parents=True)
        signal_path.write_text(json.dumps({'action': 'checkpoint_stop', 'keep': 7}), encoding='utf-8')
        metrics = {
            'runner_pid': process.pid,
            'runner_host': socket.gethostname(),
            'runner_start_ticks': parent_info[3],
            'runner_mode': 'standalone',
        }
        started = time.monotonic()
        count = tc.terminate_subagent_runs_sync(
            [{'id': run_id, 'stage_metrics_json': json.dumps(metrics)}],
            reason='测试清理', grace_seconds=0.25, signal_dir=signal_dir,
            allow_cmdline_tokens=('tailai-test-subagent',),
        )
        elapsed = time.monotonic() - started
        assert count == 1
        assert elapsed >= 0.2
        assert process.wait(timeout=5) == -signal.SIGKILL

        payload = json.loads(signal_path.read_text(encoding='utf-8'))
        assert payload['keep'] == 7
        assert payload['abort_turn'] is True
        assert payload['checkpoint_stop'] is True
        assert payload['stop_note'] == '测试清理'
        assert payload['abort_reason'] == '测试清理'

        deadline = time.monotonic() + 3
        while _pid_is_running(grandchild_pid, grandchild_info[3]) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert not _pid_is_running(grandchild_pid, grandchild_info[3])
        assert tc.is_standalone_subagent_pid(os.getpid()) is False
        os.kill(os.getpid(), 0)
    finally:
        _force_cleanup(process, descendant_ticks)


@pytest.mark.skipif(not sys.platform.startswith('linux'), reason='真实进程测试依赖 Linux proc')
def test_terminate_honors_sigterm_and_returns_before_grace(tmp_path):
    pid_file = tmp_path / 'ready.json'
    script = r'''
import signal
import sys
import time
from pathlib import Path

def stop(signum, frame):
    raise SystemExit(0)

signal.signal(signal.SIGTERM, stop)
Path(sys.argv[1]).write_text('ready', encoding='utf-8')
while True:
    time.sleep(1)
'''
    process = subprocess.Popen(
        [sys.executable, '-c', script, str(pid_file), 'tailai-test-subagent'],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        _wait_for_file(pid_file, process)
        info = tc._read_linux_proc_stat(process.pid)
        assert info is not None
        metrics = {
            'runner_pid': process.pid,
            'runner_host': socket.gethostname(),
            'runner_start_ticks': info[3],
            'runner_mode': 'standalone',
        }
        started = time.monotonic()
        count = tc.terminate_subagent_runs_sync(
            [{'id': 'responsive_run', 'stage_metrics': metrics}],
            reason='正常停止', grace_seconds=2.0, signal_dir=tmp_path / 'signals',
            allow_cmdline_tokens=('tailai-test-subagent',),
        )
        elapsed = time.monotonic() - started
        assert count == 1
        assert elapsed < 1.0
        assert process.wait(timeout=5) == 0
    finally:
        _force_cleanup(process, {})
