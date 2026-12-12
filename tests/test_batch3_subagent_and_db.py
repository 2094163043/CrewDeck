"""批次 3：inspect 全文、深度跳过盲审诚实验收、租约与 WAL 加固回归。"""
import asyncio
import contextlib
import os
import sys
import time
from unittest.mock import AsyncMock

import pytest

from modules import db as db_mod
from modules import subagent_harness as harness
from modules.db import HubDatabase


@pytest.fixture
def db(tmp_path):
    with contextlib.closing(HubDatabase(tmp_path / 'hub.db')) as database:
        yield database


@pytest.fixture
def cli_db(db, monkeypatch):
    @contextlib.contextmanager
    def settings_db(_):
        yield db

    monkeypatch.setattr(harness, '_settings_db', settings_db)
    monkeypatch.setattr(harness.ea, 'inherited', lambda *args, **kwargs: contextlib.nullcontext())


def _create_run(db, run_id, content, *, files=(), diff='', workspace=None):
    workspace = str(workspace or db.db_path.parent)
    db.create_subagent_run(
        run_id, workspace_dir=workspace, permission_mode='plan', task_kind='review',
    )
    db.update_subagent_run(
        run_id, status='done', content=content, changed_files=[item['path'] for item in files],
        file_changes=list(files), diff_excerpt=diff,
    )


def _run_cli(monkeypatch, *args):
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', *args])
    assert harness.main() == 0


def test_inspect_full_prints_untruncated_long_content(db, cli_db, monkeypatch, capsys):
    content = '完整正文开头\n' + '很长的审查细节\n' * 2000 + '完整正文结尾'
    _create_run(db, 'sa_long', content)

    _run_cli(monkeypatch, '--inspect', 'sa_long', '--full')

    assert capsys.readouterr().out == content + '\n'
    assert harness.inspect_run_output(db, 'sa_long')['content'] == content


def test_inspect_without_diff_prints_complete_readonly_content(db, cli_db, monkeypatch, capsys):
    content = '只读审查完整结论\n' + '证据与边界说明\n' * 1000
    _create_run(db, 'sa_readonly', content)

    _run_cli(monkeypatch, '--inspect', 'sa_readonly')

    output = capsys.readouterr().out
    assert '无文件变更' in output and '完整输出' in output
    assert content in output
    assert '本轮没有可查看的差异' not in output


def test_inspect_with_diff_keeps_diff_and_prints_full_hint(db, cli_db, monkeypatch, capsys):
    content = '实现完成的完整自述'
    diff = 'diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-old\n+new'
    files = [dict(path='a.py', change_type='modified', added_lines=1, removed_lines=1, diff_text=diff)]
    _create_run(db, 'sa_diff', content, files=files, diff=diff)

    _run_cli(monkeypatch, '--inspect', 'sa_diff')

    output = capsys.readouterr().out
    assert diff in output
    assert 'tailai-subagent --inspect sa_diff --full' in output
    assert content not in output


def test_trim_report_body_hint_uses_full_not_diff_command():
    body = '甲' * 1000 + '乙' * 1000
    trimmed = harness._trim_report_body(body, max_chars=200, run_id='sa_trim')
    assert len(trimmed) <= 200
    assert 'tailai-subagent --inspect sa_trim --full' in trimmed
    diff_hint = harness._trim_report_diff(body, max_chars=200, run_id='sa_trim')
    assert 'tailai-subagent --inspect sa_trim 查看全量 Diff' in diff_hint
    assert '--full' not in diff_hint


def _exec_result(run_id):
    return dict(
        ok=True, run_id=run_id, harness='codex', model='m', effort='high',
        content='实现已完成', changed_files=[], change_summary='无文件变更', diff_excerpt='',
        tool_count=0, duration_ms=1, formatted_report=f'报告 {run_id}', error='',
    )


def test_depth_skipped_blind_review_is_partially_verified_not_passed(db, tmp_path, monkeypatch):
    work = tmp_path / 'workspace'
    work.mkdir()
    db.create_subagent_run('sa_depth', workspace_dir=str(work))
    once = AsyncMock(return_value=_exec_result('sa_depth'))
    monkeypatch.setattr(harness, '_run_harness_subagent_once', once)

    result = asyncio.run(harness.run_harness_subagent(
        'codex', '嵌套写任务', str(work), db=db, subagent_depth=1,
        verify_cmds=[f'{sys.executable} -c "print(1)"'], acceptance='语义边界必须完整', verify_rounds=2,
    ))

    assert once.await_count == 1  # 深度已满，不再无效派生或盲目整改。
    assert result['ok'] is True  # 执行成功不等于完整验收通过。
    assert result['blind_review_skipped_depth'] is True
    assert result['verification_status'] == 'partially_verified'
    gate = result['acceptance_gate']
    assert gate['passed'] is False
    assert gate['blind_review_skipped_depth'] is True
    assert gate['verification_status'] == 'partially_verified'
    assert gate['history'][0]['blind_review_skipped_depth'] is True
    assert gate['history'][0]['verification_status'] == 'partially_verified'
    assert '子代理侧验收通过' not in result['formatted_report']
    assert '【客观命令通过 · 语义盲审因深度上限跳过】' in result['formatted_report']
    assert 'partially_verified' in result['formatted_report']
    assert '主审需人工复核语义验收条件' in result['formatted_report']


def _lease_row(*, pid=4321, instance_id='blue-4321-old', updated_at=None):
    return dict(pid=pid, instance_id=instance_id, updated_at=time.time() if updated_at is None else updated_at)


def test_connections_set_64_mib_wal_journal_size_limit(db):
    assert db._connect().execute('PRAGMA journal_size_limit').fetchone()[0] == 67108864
    with contextlib.closing(db._reader()) as conn:
        assert conn.execute('PRAGMA journal_size_limit').fetchone()[0] == 67108864


def test_lease_live_rejects_pid_reuse_using_proc_start_identity(monkeypatch):
    monkeypatch.setattr(db_mod.os, 'kill', lambda *args: None)
    monkeypatch.setattr(db_mod, '_proc_start_time', lambda pid: 123456)
    now = time.time()
    monkeypatch.setattr(db_mod, '_proc_start_wall_time', lambda ticks: now - 10)
    assert HubDatabase._lease_live(_lease_row(updated_at=now), now, 120)

    # 同一 PID 的进程在旧租约最后心跳之后才启动：旧租约不能阻塞新槽恢复。
    monkeypatch.setattr(db_mod, '_proc_start_wall_time', lambda ticks: now + 10)
    assert not HubDatabase._lease_live(_lease_row(updated_at=now), now, 120)


def test_lease_live_supports_explicit_start_ticks_and_fails_closed(monkeypatch):
    monkeypatch.setattr(db_mod.os, 'kill', lambda *args: None)
    monkeypatch.setattr(db_mod, '_proc_start_time', lambda pid: 123456)
    row = _lease_row(instance_id='green-4321-token|start=123456')
    assert HubDatabase._lease_live(row, time.time(), 120)
    row['instance_id'] = 'green-4321-token|start=123455'
    assert not HubDatabase._lease_live(row, time.time(), 120)
    monkeypatch.setattr(db_mod, '_proc_start_time', lambda pid: None)
    assert not HubDatabase._lease_live(row, time.time(), 120)


def test_lease_live_legacy_format_and_expiry_remain_compatible(monkeypatch):
    monkeypatch.setattr(db_mod.os, 'kill', lambda *args: None)
    monkeypatch.setattr(db_mod, '_proc_start_time', lambda pid: None)
    now = time.time()
    assert HubDatabase._lease_live(_lease_row(instance_id='上一槽', updated_at=now), now, 120)
    assert not HubDatabase._lease_live(_lease_row(instance_id='上一槽', updated_at=now - 121), now, 120)
    assert not HubDatabase._lease_live(_lease_row(pid=0), now, 120)


def test_lease_live_real_current_process_is_alive():
    now = time.time()
    row = _lease_row(pid=os.getpid(), instance_id=db_mod.HUB_INSTANCE_ID, updated_at=now)
    assert HubDatabase._lease_live(row, now, 120)
