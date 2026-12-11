"""发送入口惰性用量水位与外部写入检测专项回归测试。"""
from __future__ import annotations

import sqlite3
import time

import pytest

from modules.db import HubDatabase


def _exec(db: HubDatabase, sql: str, args=()) -> None:
    """通过独立连接提交写入，模拟其他进程或槽位的真实落库。"""
    conn = sqlite3.connect(str(db.db_path), timeout=10)
    try:
        conn.execute(sql, args)
        conn.commit()
    finally:
        conn.close()


def _count_watermark_reads(db: HubDatabase, monkeypatch) -> list[int]:
    """包装全表用量水位读取，精确记录惰性扫描次数。"""
    calls = [0]
    original = db._read_usage_watermark_locked

    def counted():
        calls[0] += 1
        return original()

    monkeypatch.setattr(db, '_read_usage_watermark_locked', counted)
    return calls


def test_send_setup_and_peer_polling_never_scan_usage(tmp_path, monkeypatch):
    """建会话、写用户消息、写空流式占位及轮询租约列表均不得扫描用量大表。"""
    db = HubDatabase(tmp_path / 'send.db')
    try:
        calls = _count_watermark_reads(db, monkeypatch)
        thread = db.create_thread('发送延迟')
        tid = thread['id']
        db.add_message(tid, 'user', '问题')
        db.add_message(tid, 'assistant', '', status='streaming')
        run = db.create_subagent_run('run-streaming', thread_id=tid, task='执行中')
        db.update_subagent_run(run['id'], thinking='流式思考', content='流式正文', input_tokens=100)
        db.poll_peer_state()
        db.lease_revision()
        db.list_revision()
        assert calls[0] == 0
    finally:
        db.close()


@pytest.mark.parametrize('write_kind', ['subagent', 'lease'])
def test_external_non_usage_writes_defer_watermark_scan(tmp_path, monkeypatch, write_kind):
    """外部运行中子代理或租约写入只登记待核对，随后惰性比对不得增加版本。"""
    db = HubDatabase(tmp_path / f'{write_kind}.db')
    try:
        tid = db.create_thread('惰性比对')['id']
        msg_id = db.add_message(tid, 'assistant', '', status='streaming')['id']
        rev0 = db.usage_revision()
        calls = _count_watermark_reads(db, monkeypatch)
        now = time.time()
        if write_kind == 'subagent':
            _exec(db, "INSERT INTO subagent_runs (id,thread_id,message_id,status,task,created_at,updated_at) "
                      "VALUES ('run-running',?,?,'running','执行中',?,?)", (tid, msg_id, now, now))
        else:
            _exec(db, 'INSERT OR REPLACE INTO active_run_leases VALUES (?,?,?,?,?,?)',
                  (tid, 'slot-peer', 12345, 'peer', 18881, now))
        db.poll_peer_state()
        db.lease_revision()
        db.list_revision()
        assert calls[0] == 0
        assert db.usage_revision() == rev0
        assert calls[0] == 1
    finally:
        db.close()


@pytest.mark.parametrize('usage_kind', ['subagent', 'message'])
def test_external_terminal_usage_write_changes_revision_lazily(tmp_path, monkeypatch, usage_kind):
    """外部终态子代理或计费消息落库后，下一次用量版本查询必须立即发现变化。"""
    db = HubDatabase(tmp_path / f'{usage_kind}-terminal.db')
    try:
        tid = db.create_thread('终态用量')['id']
        msg_id = db.add_message(tid, 'assistant', '', status='streaming')['id']
        if usage_kind == 'subagent':
            db.create_subagent_run('run-terminal', thread_id=tid, message_id=msg_id, task='终态任务')
        rev0 = db.usage_revision()
        calls = _count_watermark_reads(db, monkeypatch)
        now = time.time()
        if usage_kind == 'subagent':
            _exec(db, "UPDATE subagent_runs SET status='done', input_tokens=100, output_tokens=20, "
                      "cost_usd=0.5, finished_at=? WHERE id='run-terminal'", (now,))
        else:
            _exec(db, "UPDATE messages SET status='done', input_tokens=100, output_tokens=20, "
                      "cost_usd=0.5 WHERE id=?", (msg_id,))
        db.poll_peer_state()
        db.lease_revision()
        assert calls[0] == 0
        assert db.usage_revision() != rev0
        assert calls[0] == 1
    finally:
        db.close()


def test_internal_billing_update_rebaselines_before_unrelated_external_write(tmp_path, monkeypatch):
    """内部计费更新建立新基线后，外部无关表写入不得误增外部用量版本。"""
    db = HubDatabase(tmp_path / 'rebaseline.db')
    try:
        tid = db.create_thread('基线重建')['id']
        msg_id = db.add_message(tid, 'assistant', '', status='streaming')['id']
        db.update_message(msg_id, status='done', input_tokens=100, output_tokens=20)
        rev0 = db.usage_revision()
        calls = _count_watermark_reads(db, monkeypatch)
        _exec(db, "INSERT OR REPLACE INTO settings(key,value_json,updated_at) VALUES('swr_quotas','{}',?)",
              (time.time(),))
        db.poll_peer_state()
        assert calls[0] == 0
        assert db.usage_revision() == rev0
        assert db._external_usage_rev == rev0[0]
        assert calls[0] == 1
    finally:
        db.close()
