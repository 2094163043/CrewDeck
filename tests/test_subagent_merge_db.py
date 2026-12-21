# -*- coding: utf-8 -*-
"""并行隔离融合与新 AI 裁决记录表（subagent_merge_records）持久化层单测。

仅使用临时目录 SQLite，不触碰线上库。
"""
import sqlite3

import pytest

from modules.db import HubDatabase, _merge_record


def _make_db(tmp_path) -> HubDatabase:
    return HubDatabase(tmp_path / 'merge_records.db')


def test_schema_creation_is_idempotent_and_indexes_exist(tmp_path):
    db_path = tmp_path / 'idempotent.db'
    db = HubDatabase(db_path)
    # 重复执行建表逻辑必须幂等且不报错。
    db._init_schema()
    db._init_schema()
    with db._connect() as conn:
        tables = {r['name'] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        ).fetchall()}
        indexes = {r['name'] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='index'"
        ).fetchall()}
        cols = {r['name']: r for r in conn.execute(
            'PRAGMA table_info(subagent_merge_records)'
        ).fetchall()}
    assert 'subagent_merge_records' in tables
    assert {
        'idx_subagent_merge_records_run',
        'idx_subagent_merge_records_thread',
        'idx_subagent_merge_records_ws',
    } <= indexes
    expected_columns = {
        'id', 'run_id', 'thread_id', 'message_id', 'workspace_dir', 'isolation_mode',
        'policy', 'status', 'ours_refs_json', 'conflict_files_json', 'merged_files_json',
        'arbiter_model', 'arbiter_decision', 'arbiter_rationale', 'high_risk_reasons_json',
        'verify_passed', 'verify_summary', 'pre_merge_snap_dir', 'theirs_snap_dir',
        'base_snap_dir', 'error_text', 'created_at', 'updated_at', 'reverted_at',
    }
    assert expected_columns == set(cols)
    # 关键约束：主键与非空列定义正确。
    assert cols['id']['pk'] == 1
    assert cols['run_id']['notnull'] == 1
    assert cols['verify_passed']['notnull'] == 0
    assert cols['reverted_at']['notnull'] == 0
    assert cols['message_id']['notnull'] == 0
    db.close()
    # 二次打开同一库文件仍可正常读写。
    db2 = HubDatabase(db_path)
    rec = db2.create_subagent_merge_record('m-reopen', 'run-reopen')
    assert rec['id'] == 'm-reopen'
    db2.close()


def test_create_get_update_and_json_roundtrip(tmp_path):
    db = _make_db(tmp_path)
    created = db.create_subagent_merge_record(
        'm1',
        'run-1',
        thread_id='th-1',
        message_id=42,
        workspace_dir='/tmp/ws-a',
        isolation_mode='worktree',
        policy='arbiter',
        status='pending',
        ours_refs=[{'run_id': 'run-0', 'ref': 'HEAD'}],
        conflict_files=['a.py', 'b.py'],
        merged_files=['c.py'],
        arbiter_model='model-x',
        arbiter_decision='merge',
        arbiter_rationale='保留双方意图',
        high_risk_reasons=['schema_change'],
        verify_passed=False,
        verify_summary='测试未通过',
        pre_merge_snap_dir='/tmp/pre',
        theirs_snap_dir='/tmp/theirs',
        base_snap_dir='/tmp/base',
        error_text='',
    )
    assert created['id'] == 'm1'
    assert created['run_id'] == 'run-1'
    assert created['thread_id'] == 'th-1'
    assert created['message_id'] == 42
    assert created['workspace_dir'] == '/tmp/ws-a'
    assert created['isolation_mode'] == 'worktree'
    assert created['policy'] == 'arbiter'
    assert created['status'] == 'pending'
    assert created['ours_refs'] == [{'run_id': 'run-0', 'ref': 'HEAD'}]
    assert created['conflict_files'] == ['a.py', 'b.py']
    assert created['merged_files'] == ['c.py']
    assert created['high_risk_reasons'] == ['schema_change']
    assert created['verify_passed'] is False
    assert created['reverted_at'] is None
    assert created['created_at'] > 0 and created['updated_at'] == created['created_at']

    # 默认值路径：未传 JSON/可空字段时落空列表与 NULL。
    defaulted = db.create_subagent_merge_record('m-default', 'run-default')
    assert defaulted['policy'] == 'auto_last_intent'
    assert defaulted['status'] == 'pending'
    assert defaulted['ours_refs'] == []
    assert defaulted['conflict_files'] == []
    assert defaulted['merged_files'] == []
    assert defaulted['high_risk_reasons'] == []
    assert defaulted['verify_passed'] is None
    assert defaulted['message_id'] is None

    got = db.get_subagent_merge_record('m1')
    assert got == created
    assert db.get_subagent_merge_record('not-exist') is None

    updated = db.update_subagent_merge_record(
        'm1',
        status='clean_merged',
        ours_refs=[{'run_id': 'run-0'}],
        conflict_files=[],
        merged_files=['c.py', 'd.py'],
        high_risk_reasons=[],
        verify_passed=True,
        verify_summary='验证通过',
        reverted_at=123.5,
        arbiter_decision='theirs',
        unknown_field='应被忽略',
        id='不应被修改',
    )
    assert updated is not None
    assert updated['status'] == 'clean_merged'
    assert updated['ours_refs'] == [{'run_id': 'run-0'}]
    assert updated['conflict_files'] == []
    assert updated['merged_files'] == ['c.py', 'd.py']
    assert updated['high_risk_reasons'] == []
    assert updated['verify_passed'] is True
    assert updated['verify_summary'] == '验证通过'
    assert updated['reverted_at'] == pytest.approx(123.5)
    assert updated['arbiter_decision'] == 'theirs'
    assert updated['id'] == 'm1'
    assert 'unknown_field' not in updated
    assert updated['updated_at'] >= created['updated_at']

    # verify_passed 可显式清空为 None；不存在记录更新返回 None。
    cleared = db.update_subagent_merge_record('m1', verify_passed=None, message_id=None)
    assert cleared['verify_passed'] is None
    assert cleared['message_id'] is None
    assert db.update_subagent_merge_record('not-exist', status='x') is None

    # 底层 JSON 列确实以合法 JSON 文本落库。
    with db._connect() as conn:
        raw = conn.execute(
            'SELECT ours_refs_json, merged_files_json, high_risk_reasons_json '
            'FROM subagent_merge_records WHERE id=?', ('m1',)
        ).fetchone()
    assert raw['ours_refs_json'] == '[{"run_id": "run-0"}]'
    assert raw['merged_files_json'] == '["c.py", "d.py"]'
    assert raw['high_risk_reasons_json'] == '[]'

    # _merge_record 对损坏 JSON 与异常行具备容错。
    normalized = _merge_record({
        'id': 'x', 'ours_refs_json': 'bad-json', 'conflict_files_json': '{}',
        'merged_files_json': '', 'high_risk_reasons_json': 'null', 'verify_passed': 0,
    })
    assert normalized['ours_refs'] == []
    assert normalized['conflict_files'] == []
    assert normalized['merged_files'] == []
    assert normalized['high_risk_reasons'] == []
    assert normalized['verify_passed'] is False
    db.close()


def test_list_for_run_latest_and_thread_limit(tmp_path):
    db = _make_db(tmp_path)
    db.create_subagent_merge_record('m-old', 'run-1', thread_id='th-1', status='pending')
    db.create_subagent_merge_record('m-new', 'run-1', thread_id='th-1', status='clean_merged')
    db.create_subagent_merge_record('m-other-run', 'run-2', thread_id='th-1')
    db.create_subagent_merge_record('m-other-thread', 'run-3', thread_id='th-2')
    # 显式写入 created_at 保证排序断言稳定。
    with db._connect() as conn:
        conn.execute("UPDATE subagent_merge_records SET created_at=100 WHERE id='m-old'")
        conn.execute("UPDATE subagent_merge_records SET created_at=200 WHERE id='m-new'")
        conn.execute("UPDATE subagent_merge_records SET created_at=150 WHERE id='m-other-run'")
        conn.execute("UPDATE subagent_merge_records SET created_at=300 WHERE id='m-other-thread'")
        conn.commit()

    latest = db.get_latest_merge_for_run('run-1')
    assert latest['id'] == 'm-new'
    assert db.get_latest_merge_for_run('run-missing') is None

    run_records = db.list_subagent_merge_records_for_run('run-1')
    assert [r['id'] for r in run_records] == ['m-new', 'm-old']
    assert db.list_subagent_merge_records_for_run('run-missing') == []

    thread_records = db.list_subagent_merge_records_for_thread('th-1')
    assert [r['id'] for r in thread_records] == ['m-new', 'm-other-run', 'm-old']
    assert [r['id'] for r in db.list_subagent_merge_records_for_thread('th-1', limit=2)] == [
        'm-new', 'm-other-run',
    ]
    assert db.list_subagent_merge_records_for_thread('th-missing') == []
    db.close()


def test_list_recent_merged_runs_for_workspace_joins_runs(tmp_path):
    db = _make_db(tmp_path)
    run_a = db.create_subagent_run(
        run_id='run-a', thread_id='th-a', message_id=0, workspace_dir='/tmp/ws',
        task='先合入方原始指令 A',
    )
    db.update_subagent_run(
        'run-a', change_summary='完成 A 功能', changed_files=['a.py', 'shared.py'],
    )
    run_b = db.create_subagent_run(
        run_id='run-b', thread_id='th-b', message_id=0, workspace_dir='/tmp/ws',
        task='先合入方原始指令 B',
    )
    db.update_subagent_run('run-b', change_summary='完成 B 功能', changed_files=['b.py'])
    db.create_subagent_run(
        run_id='run-pending', thread_id='th-c', message_id=0, workspace_dir='/tmp/ws',
        task='未合入任务',
    )
    db.create_subagent_run(
        run_id='run-other-ws', thread_id='th-d', message_id=0, workspace_dir='/tmp/other',
        task='其他工作区任务',
    )

    db.create_subagent_merge_record(
        'm-a', 'run-a', thread_id='th-a', workspace_dir='/tmp/ws', status='clean_merged',
    )
    db.create_subagent_merge_record(
        'm-b', 'run-b', thread_id='th-b', workspace_dir='/tmp/ws', status='arbiter_merged',
    )
    db.create_subagent_merge_record(
        'm-pending', 'run-pending', thread_id='th-c', workspace_dir='/tmp/ws', status='pending',
    )
    db.create_subagent_merge_record(
        'm-switched', 'run-other-ws', thread_id='th-d', workspace_dir='/tmp/other',
        status='switched',
    )
    with db._connect() as conn:
        conn.execute("UPDATE subagent_merge_records SET created_at=1000 WHERE id='m-a'")
        conn.execute("UPDATE subagent_merge_records SET created_at=2000 WHERE id='m-b'")
        conn.execute("UPDATE subagent_merge_records SET created_at=1500 WHERE id='m-pending'")
        conn.execute("UPDATE subagent_merge_records SET created_at=2500 WHERE id='m-switched'")
        conn.commit()

    recent = db.list_recent_merged_runs_for_workspace('/tmp/ws')
    assert [r['id'] for r in recent] == ['m-b', 'm-a']
    first = recent[0]
    assert first['run_id'] == 'run-b'
    assert first['task'] == '先合入方原始指令 B'
    assert first['run_created_at'] == pytest.approx(run_b['created_at'])
    assert first['change_summary'] == '完成 B 功能'
    assert first['changed_files'] == ['b.py']
    assert first['status'] == 'arbiter_merged'

    # since_ts 过滤旧记录。
    assert [r['id'] for r in db.list_recent_merged_runs_for_workspace('/tmp/ws', since_ts=1000)] == [
        'm-b', 'm-a',
    ]
    assert [r['id'] for r in db.list_recent_merged_runs_for_workspace('/tmp/ws', since_ts=1500)] == [
        'm-b',
    ]
    # exclude_run_id 排除当前待裁决运行，limit 生效。
    assert [
        r['id'] for r in db.list_recent_merged_runs_for_workspace('/tmp/ws', exclude_run_id='run-b')
    ] == ['m-a']
    assert [
        r['id'] for r in db.list_recent_merged_runs_for_workspace('/tmp/ws', limit=1)
    ] == ['m-b']
    # 其他工作区只返回 switched 记录。
    other = db.list_recent_merged_runs_for_workspace('/tmp/other')
    assert [r['id'] for r in other] == ['m-switched']
    assert other[0]['task'] == '其他工作区任务'
    assert other[0]['run_created_at'] == pytest.approx(
        db.get_subagent_run('run-other-ws')['created_at']
    )
    assert db.list_recent_merged_runs_for_workspace('') == []
    db.close()


def test_subagent_run_detail_mounts_latest_merge_record(tmp_path):
    db = _make_db(tmp_path)
    db.create_subagent_run(
        run_id='run-no-merge', thread_id='th-1', message_id=10, workspace_dir='/tmp/ws',
        task='无合并记录',
    )
    db.create_subagent_run(
        run_id='run-with-merge', thread_id='th-1', message_id=10, workspace_dir='/tmp/ws',
        task='有合并记录',
    )
    db.create_subagent_merge_record(
        'm-first', 'run-with-merge', thread_id='th-1', message_id=10,
        workspace_dir='/tmp/ws', status='pending',
    )
    db.create_subagent_merge_record(
        'm-second', 'run-with-merge', thread_id='th-1', message_id=10,
        workspace_dir='/tmp/ws', status='clean_merged', merged_files=['x.py'],
        verify_passed=True,
    )
    with db._connect() as conn:
        conn.execute("UPDATE subagent_merge_records SET created_at=100 WHERE id='m-first'")
        conn.execute("UPDATE subagent_merge_records SET created_at=200 WHERE id='m-second'")
        conn.commit()

    run = db.get_subagent_run('run-with-merge')
    assert run is not None
    assert run['merge_record'] is not None
    assert run['merge_record']['id'] == 'm-second'
    assert run['merge_record']['status'] == 'clean_merged'
    assert run['merge_record']['merged_files'] == ['x.py']
    assert run['merge_record']['verify_passed'] is True

    run_without = db.get_subagent_run('run-no-merge')
    assert run_without is not None
    assert 'merge_record' in run_without
    assert run_without['merge_record'] is None

    details = db.list_subagent_run_details_for_message('th-1', 10)
    assert len(details) == 2
    by_id = {item['id']: item for item in details}
    assert by_id['run-no-merge']['merge_record'] is None
    assert by_id['run-with-merge']['merge_record']['id'] == 'm-second'
    # 既有字段保持兼容。
    assert by_id['run-with-merge']['task'] == '有合并记录'
    assert 'children' in by_id['run-with-merge']
    assert 'version' in by_id['run-with-merge']

    # 列表详情批量挂载仅使用单条 IN 查询：通过 SQL trace 断言未逐运行查询合并表。
    db._reader()
    ro_conn = db._local.ro_conns[db._resolved_path]
    statements: list[str] = []
    ro_conn.set_trace_callback(statements.append)
    try:
        db.list_subagent_run_details_for_message('th-1', 10)
    finally:
        ro_conn.set_trace_callback(None)
    merge_queries = [
        sql for sql in statements
        if 'FROM subagent_merge_records' in sql and ' IN (' in sql
    ]
    assert len(merge_queries) == 1
    single_queries = [
        sql for sql in statements
        if 'FROM subagent_merge_records' in sql and ' IN (' not in sql
    ]
    assert single_queries == []
    db.close()


def test_update_calls_after_write_and_bumps_thread_revisions(tmp_path):
    db = _make_db(tmp_path)
    calls: list[dict] = []
    original_after_write = db._after_write

    def spy_after_write(**kwargs):
        calls.append(kwargs)
        return original_after_write(**kwargs)

    db._after_write = spy_after_write
    try:
        # 1) thread_id 为空时创建与更新都必须调用 _after_write。
        db.create_subagent_merge_record('m-empty-thread', 'run-e', thread_id='')
        assert calls and calls[-1].get('thread_id') is None
        calls.clear()

        updated = db.update_subagent_merge_record('m-empty-thread', status='clean_merged')
        assert updated is not None and updated['thread_id'] == ''
        assert len(calls) == 1
        assert calls[-1].get('thread_id') is None
        calls.clear()

        # 2) 创建/修改带 thread_id 的记录时递增对应会话修订号。
        rev_a_before = db._thread_revs.get('th-a', 0)
        db.create_subagent_merge_record('m-th-a', 'run-a', thread_id='th-a')
        assert calls[-1].get('thread_id') == 'th-a'
        assert db._thread_revs.get('th-a', 0) == rev_a_before + 1
        calls.clear()

        rev_a_before = db._thread_revs.get('th-a', 0)
        db.update_subagent_merge_record('m-th-a', status='arbiter_merged')
        assert calls[-1].get('thread_id') == 'th-a'
        assert db._thread_revs.get('th-a', 0) == rev_a_before + 1
        calls.clear()

        # 3) thread_id 变更时新旧两个会话修订号均递增。
        rev_a_before = db._thread_revs.get('th-a', 0)
        rev_b_before = db._thread_revs.get('th-b', 0)
        changed = db.update_subagent_merge_record('m-th-a', thread_id='th-b')
        assert changed is not None and changed['thread_id'] == 'th-b'
        assert [c.get('thread_id') for c in calls] == ['th-b', 'th-a']
        assert db._thread_revs.get('th-b', 0) == rev_b_before + 1
        assert db._thread_revs.get('th-a', 0) == rev_a_before + 1
    finally:
        db._after_write = original_after_write
    db.close()


def test_create_requires_run_id_and_does_not_break_legacy_schema(tmp_path):
    db = _make_db(tmp_path)
    with pytest.raises(ValueError):
        db.create_subagent_merge_record('m-empty', '   ')
    with db._connect() as conn:
        run_cols = {r['name'] for r in conn.execute('PRAGMA table_info(subagent_runs)')}
        msg_cols = {r['name'] for r in conn.execute('PRAGMA table_info(messages)')}
    assert {'id', 'thread_id', 'message_id', 'task', 'status'} <= run_cols
    assert {'id', 'thread_id', 'role', 'content'} <= msg_cols
    db.close()
