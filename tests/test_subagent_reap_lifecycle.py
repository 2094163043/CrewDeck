"""本机子代理进程活性校验与死亡回收生命周期回归。"""

import os
import socket
import subprocess
import sys
from contextlib import closing
from pathlib import Path

import pytest

from modules import db as db_module
from modules.db import HubDatabase, _is_local_runner_alive, _read_proc_stat_info
from modules.subagent_harness import _current_runner_identity


DEFAULT_REAP_ERROR = '子代理进程已提前退出或被外部终止，未完成收口'


@pytest.fixture
def db(tmp_path):
    with closing(HubDatabase(tmp_path / 'subagent_reap.db')) as database:
        yield database


def _current_runner_metrics(**updates):
    """构造携带当前进程真实启动节拍的本机 runner 指标。"""
    info = _read_proc_stat_info(os.getpid())
    assert info is not None
    state, start_ticks = info
    assert state != 'Z'
    metrics = {
        'runner_pid': os.getpid(),
        'runner_host': socket.gethostname(),
        'runner_start_ticks': start_ticks,
    }
    metrics.update(updates)
    return metrics


def _dead_runner_metrics(**updates):
    """构造本机不存在进程的 runner 指标。"""
    metrics = {
        'runner_pid': 2 ** 30,
        'runner_host': socket.gethostname(),
    }
    metrics.update(updates)
    return metrics


def _forbid_write_hooks(monkeypatch, db):
    """让任何写事务或写后缓存失效在测试中立即失败。"""
    def unexpected_write(*args, **kwargs):
        pytest.fail('无明确死亡证据时不应触发写事务或缓存失效')

    monkeypatch.setattr(db, '_before_write', unexpected_write)
    monkeypatch.setattr(db, '_after_write', unexpected_write)


def _proc_stat_raw(*, state='S', starttime=12345):
    """生成含括号和空格进程名的 proc stat 文本。"""
    fields = [state, *[str(index) for index in range(1, 19)], str(starttime)]
    return f"4321 (worker (odd) name) {' '.join(fields)}"


def test_read_proc_stat_info_uses_last_closing_parenthesis(monkeypatch):
    raw = _proc_stat_raw()
    monkeypatch.setattr(Path, 'exists', lambda self: True)
    monkeypatch.setattr(Path, 'read_text', lambda self, **kwargs: raw)

    assert _read_proc_stat_info(4321) == ('S', 12345)


@pytest.mark.parametrize('raw', [
    '4321 (worker) S 1 2',
    '4321 worker S 1 2 3',
    _proc_stat_raw(starttime='非法节拍'),
    _proc_stat_raw(starttime=0),
])
def test_read_proc_stat_info_rejects_malformed_content(monkeypatch, raw):
    monkeypatch.setattr(Path, 'exists', lambda self: True)
    monkeypatch.setattr(Path, 'read_text', lambda self, **kwargs: raw)

    assert _read_proc_stat_info(4321) is None


def test_read_proc_stat_info_returns_none_when_missing_or_unreadable(monkeypatch):
    monkeypatch.setattr(Path, 'exists', lambda self: False)
    assert _read_proc_stat_info(4321) is None

    def denied(*args, **kwargs):
        raise PermissionError('拒绝读取')

    monkeypatch.setattr(Path, 'exists', lambda self: True)
    monkeypatch.setattr(Path, 'read_text', denied)
    assert _read_proc_stat_info(4321) is None


@pytest.mark.parametrize('metrics', [None, [], 'runner', 1])
def test_runner_check_requires_dict(metrics):
    assert _is_local_runner_alive(metrics) is None


@pytest.mark.parametrize('pid', [None, True, False, 0, -1, '123', 1.5])
def test_runner_check_rejects_invalid_pid_without_signalling(monkeypatch, pid):
    def unexpected_kill(*args, **kwargs):
        pytest.fail('无效 PID 不应发送进程信号')

    monkeypatch.setattr(db_module.os, 'kill', unexpected_kill)
    assert _is_local_runner_alive({'runner_pid': pid}) is None


def test_runner_check_skips_remote_host_without_signalling(monkeypatch):
    def unexpected_kill(*args, **kwargs):
        pytest.fail('跨主机记录不应探测本机进程')

    monkeypatch.setattr(db_module.os, 'kill', unexpected_kill)
    assert _is_local_runner_alive({
        'runner_pid': os.getpid(),
        'runner_host': 'other-host',
    }) is None


def test_runner_check_process_lookup_means_dead(monkeypatch):
    def missing(*args, **kwargs):
        raise ProcessLookupError('进程不存在')

    monkeypatch.setattr(db_module.os, 'kill', missing)
    assert _is_local_runner_alive({'runner_pid': 123}) is False


def test_runner_check_permission_error_still_uses_proc(monkeypatch):
    def denied(*args, **kwargs):
        raise PermissionError('无权限发送信号')

    monkeypatch.setattr(db_module.os, 'kill', denied)
    assert _is_local_runner_alive(_current_runner_metrics()) is True


def test_runner_check_other_oserror_is_unknown(monkeypatch):
    def failed(*args, **kwargs):
        raise OSError('探测失败')

    monkeypatch.setattr(db_module.os, 'kill', failed)
    assert _is_local_runner_alive({'runner_pid': 123}) is None


def test_runner_check_zombie_is_dead(monkeypatch):
    metrics = _current_runner_metrics()
    monkeypatch.setattr(
        db_module,
        '_read_proc_stat_info',
        lambda pid: ('Z', metrics['runner_start_ticks']),
    )

    assert _is_local_runner_alive(metrics) is False


def test_runner_check_empty_cmdline_without_start_ticks_is_dead(monkeypatch):
    metrics = _current_runner_metrics()
    metrics.pop('runner_start_ticks')
    monkeypatch.setattr(db_module, '_read_proc_stat_info', lambda pid: ('S', 12345))
    monkeypatch.setattr(Path, 'read_bytes', lambda self: b'')

    assert _is_local_runner_alive(metrics) is False


@pytest.mark.parametrize('metrics', [
    {},
    {'runner_start_ticks': 12345},
    {'runner_pid': True},
])
def test_reap_skips_running_without_valid_pid(db, monkeypatch, metrics):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='done')['id']
    run = db.create_subagent_run(
        'legacy-runner',
        thread_id=thread_id,
        message_id=message_id,
        stage_metrics=metrics,
    )
    before = db.get_subagent_run(run['id'])
    _forbid_write_hooks(monkeypatch, db)

    assert db.reap_dead_subagent_runs(thread_id, message_id) == 0

    after = db.get_subagent_run(run['id'])
    assert after['status'] == 'running'
    assert after['updated_at'] == before['updated_at']
    assert after['finished_at'] == 0


def test_reap_keeps_current_process_with_matching_start_ticks(db, monkeypatch):
    thread_id = db.create_thread()['id']
    run = db.create_subagent_run(
        'live-runner',
        thread_id=thread_id,
        stage_metrics=_current_runner_metrics(),
    )
    before = db.get_subagent_run(run['id'])
    _forbid_write_hooks(monkeypatch, db)

    assert db.reap_dead_subagent_runs(thread_id) == 0

    after = db.get_subagent_run(run['id'])
    assert after['status'] == 'running'
    assert after['updated_at'] == before['updated_at']
    assert after['finished_at'] == 0


def test_reap_marks_missing_pid_and_preserves_existing_error(db):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='done')['id']
    db.create_subagent_run(
        'missing-runner',
        thread_id=thread_id,
        message_id=message_id,
        stage_metrics=_dead_runner_metrics(),
    )
    db.create_subagent_run(
        'missing-with-error',
        thread_id=thread_id,
        message_id=message_id,
        stage_metrics=_dead_runner_metrics(),
    )
    db.update_subagent_run('missing-with-error', error_text='原有错误')

    assert db.reap_dead_subagent_runs(thread_id, message_id) == 2

    first = db.get_subagent_run('missing-runner')
    second = db.get_subagent_run('missing-with-error')
    assert first['status'] == 'interrupted'
    assert first['finished_at'] > 0
    assert first['error_text'] == DEFAULT_REAP_ERROR
    assert second['status'] == 'interrupted'
    assert second['finished_at'] > 0
    assert second['error_text'] == '原有错误'


def test_reap_marks_zombie_process(db, monkeypatch):
    thread_id = db.create_thread()['id']
    metrics = _current_runner_metrics()
    db.create_subagent_run('zombie-runner', thread_id=thread_id, stage_metrics=metrics)
    monkeypatch.setattr(
        db_module,
        '_read_proc_stat_info',
        lambda pid: ('Z', metrics['runner_start_ticks']),
    )

    assert db.reap_dead_subagent_runs(thread_id) == 1

    run = db.get_subagent_run('zombie-runner')
    assert run['status'] == 'interrupted'
    assert run['finished_at'] > 0
    assert run['error_text'] == DEFAULT_REAP_ERROR


def test_reap_detects_pid_reuse_and_keeps_live_runner(db):
    thread_id = db.create_thread()['id']
    live_metrics = _current_runner_metrics()
    reused_metrics = _current_runner_metrics(
        runner_start_ticks=live_metrics['runner_start_ticks'] + 1,
    )
    db.create_subagent_run('live-runner', thread_id=thread_id, stage_metrics=live_metrics)
    db.create_subagent_run('reused-runner', thread_id=thread_id, stage_metrics=reused_metrics)

    assert db.reap_dead_subagent_runs(thread_id) == 1

    live = db.get_subagent_run('live-runner')
    reused = db.get_subagent_run('reused-runner')
    assert live['status'] == 'running' and live['finished_at'] == 0
    assert reused['status'] == 'interrupted'
    assert reused['finished_at'] > 0
    assert reused['error_text'] == DEFAULT_REAP_ERROR


def test_reap_skips_remote_host_even_when_pid_is_missing(db, monkeypatch):
    thread_id = db.create_thread()['id']
    run = db.create_subagent_run(
        'remote-runner',
        thread_id=thread_id,
        stage_metrics=_dead_runner_metrics(runner_host='other-host'),
    )
    before = db.get_subagent_run(run['id'])
    _forbid_write_hooks(monkeypatch, db)

    assert db.reap_dead_subagent_runs(thread_id) == 0

    after = db.get_subagent_run(run['id'])
    assert after['status'] == 'running'
    assert after['updated_at'] == before['updated_at']
    assert after['finished_at'] == 0


def test_reap_message_id_only_affects_target_message(db):
    thread_id = db.create_thread()['id']
    first_message = db.add_message(thread_id, 'assistant', status='done')['id']
    second_message = db.add_message(thread_id, 'assistant', status='done')['id']
    db.create_subagent_run(
        'first-dead',
        thread_id=thread_id,
        message_id=first_message,
        stage_metrics=_dead_runner_metrics(),
    )
    db.create_subagent_run(
        'first-live',
        thread_id=thread_id,
        message_id=first_message,
        stage_metrics=_current_runner_metrics(),
    )
    db.create_subagent_run(
        'second-dead',
        thread_id=thread_id,
        message_id=second_message,
        stage_metrics=_dead_runner_metrics(),
    )
    other_thread = db.create_thread()['id']
    db.create_subagent_run(
        'other-thread-dead',
        thread_id=other_thread,
        message_id=first_message,
        stage_metrics=_dead_runner_metrics(),
    )

    assert db.reap_dead_subagent_runs(thread_id, first_message) == 1

    assert db.get_subagent_run('first-dead')['status'] == 'interrupted'
    assert db.get_subagent_run('first-live')['status'] == 'running'
    assert db.get_subagent_run('second-dead')['status'] == 'running'
    assert db.get_subagent_run('other-thread-dead')['status'] == 'running'


def test_reap_uses_custom_error_text_and_empty_result_is_read_only(db, monkeypatch):
    thread_id = db.create_thread()['id']
    db.create_subagent_run(
        'custom-error-runner',
        thread_id=thread_id,
        stage_metrics=_dead_runner_metrics(),
    )

    assert db.reap_dead_subagent_runs(thread_id, error_text='自定义收口原因') == 1
    run = db.get_subagent_run('custom-error-runner')
    assert run['status'] == 'interrupted'
    assert run['finished_at'] > 0
    assert run['error_text'] == '自定义收口原因'

    _forbid_write_hooks(monkeypatch, db)
    assert db.reap_dead_subagent_runs(thread_id) == 0
    assert db.get_subagent_run('custom-error-runner')['updated_at'] == run['updated_at']


def test_reap_harness_identity_keeps_live_and_reaps_real_exited_child(db):
    """联调真实 runner 标识与已退出子进程，验证存活不误伤、死亡精准回收。"""
    thread_id = db.create_thread()['id']
    identity = _current_runner_identity()
    live_run = db.create_subagent_run(
        'harness-live-runner',
        thread_id=thread_id,
        stage_metrics=identity,
    )
    with subprocess.Popen([sys.executable, '-c', 'pass']) as process:
        process.wait(timeout=5)
        dead_pid = process.pid
        assert process.returncode == 0
    dead_run = db.create_subagent_run(
        'harness-dead-runner',
        thread_id=thread_id,
        stage_metrics={
            'runner_pid': dead_pid,
            'runner_host': identity['runner_host'],
        },
    )

    assert db.reap_dead_subagent_runs(thread_id) == 1

    live = db.get_subagent_run(live_run['id'])
    dead = db.get_subagent_run(dead_run['id'])
    assert live['status'] == 'running'
    assert live['finished_at'] == 0
    assert dead['status'] == 'interrupted'
    assert dead['finished_at'] > 0
    assert dead['error_text'] == DEFAULT_REAP_ERROR
