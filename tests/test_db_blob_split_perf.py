"""子代理大字段冷表迁移、生命周期兼容性与重会话读取性能回归。"""

import json
import sqlite3
import time
from contextlib import closing

from modules.db import HubDatabase, _decode_blob_text, _extract_last_tool_summary_json


def _legacy_run(db, run_id, tid, mid, *, status='done', thinking='', tools=None,
                files=None, resume=None, tokens=0):
    """直接模拟旧槽写入主表的存量记录，不经过新写路径。"""
    values = {
        'id': run_id, 'thread_id': tid, 'message_id': mid, 'task': f'任务-{run_id}',
        'status': status, 'thinking': thinking,
        'tool_events_json': json.dumps(tools or [], ensure_ascii=False),
        'file_changes_json': json.dumps(files or [], ensure_ascii=False),
        'resume_context_json': json.dumps(resume or [], ensure_ascii=False),
        'content': '', 'input_tokens': tokens, 'output_tokens': tokens,
        'created_at': time.time() - 10, 'updated_at': time.time() - 5,
    }
    with db._connect() as conn:
        names = ','.join(values)
        marks = ','.join('?' for _ in values)
        conn.execute(f'INSERT INTO subagent_runs ({names}) VALUES ({marks})', tuple(values.values()))


def _snapshot(db, tid, mid):
    """采集迁移前公开读取结果，供逐字段对比。"""
    with db._connect() as conn:
        ids = [row['id'] for row in conn.execute(
            'SELECT id FROM subagent_runs WHERE thread_id=? ORDER BY id', (tid,))]
        columns = [row['name'] for row in conn.execute('PRAGMA table_info(subagent_runs)')]
    return {
        'details': {run_id: db.get_subagent_run(run_id, include_internal=True) for run_id in ids},
        'public': {run_id: db.get_subagent_run(run_id) for run_id in ids},
        'messages': db.list_messages(tid),
        'summaries': db.list_subagent_runs_for_message(tid, mid),
        'usage': db.query_usage_analytics(),
        'columns': columns,
    }


def _without_run(snapshot, run_id):
    """排除双槽合并专项记录与迁移后元数据指纹变化，避免干扰标准记录快照比较。"""
    filtered = dict(snapshot)
    for section in ('details', 'public'):
        filtered[section] = {}
        for key, value in snapshot[section].items():
            if key == run_id:
                continue
            item = dict(value) if isinstance(value, dict) else value
            if isinstance(item, dict):
                # 冷表迁移会补齐 thinking_len 等元数据，派生 version 随之变化属预期行为。
                item.pop('version', None)
            filtered[section][key] = item
    filtered['summaries'] = [run for run in snapshot['summaries'] if run['id'] != run_id]
    filtered['messages'] = []
    for message in snapshot['messages']:
        if 'subagent_runs' in message:
            message = {**message, 'subagent_runs': [run for run in message['subagent_runs'] if run['id'] != run_id]}
        filtered['messages'].append(message)
    return filtered


def test_legacy_blob_migration_preserves_all_reads_and_usage(tmp_path):
    path = tmp_path / 'legacy.db'
    thinking = '**分析迁移**\n' + '思考' * 400
    tools = [
        {'title': 'read', 'status': 'done', 'detail': {'path': 'old.py'}, 'output': '旧输出'},
        {'title': 'bash', 'status': 'done', 'detail': {'command': 'pytest -q'},
         'output': '输出' * 3000},
    ]
    files = [{'path': 'old.py', 'pre_exists': True, 'pre_snap_file': 'snapshot-old',
              'reverted': False, 'diff': '差异' * 2000}]
    resume = [{'role': 'assistant', 'content': '上下文' * 2000}]
    with closing(HubDatabase(path)) as db:
        tid = db.create_thread(title='存量迁移')['id']
        mid = db.add_message(tid, 'assistant')['id']
        _legacy_run(db, 'legacy-main', tid, mid, thinking=thinking, tools=tools,
                    files=files, resume=resume)
        # 主表仅一项非空，其他项必须保留冷表已有值。
        with db._connect() as conn:
            conn.execute(
                'INSERT INTO subagent_run_blobs VALUES (?,?,?,?,?)',
                ('legacy-preserve', '冷表思考', '[{"title":"read","detail":{"path":"cold.py"}}]',
                 '[{"path":"cold.py","reverted":false}]', '[{"source":"cold"}]'))
        _legacy_run(db, 'legacy-preserve', tid, mid, files=[{'path': 'main.py', 'reverted': False}])
        # 运行态记录不能提前迁移，旧槽摘要仍回退主表 JSON。
        _legacy_run(db, 'legacy-running', tid, mid, status='running', thinking='运行中思考',
                    tools=[{'title': 'read', 'status': 'running', 'detail': {'path': 'live.py'}}])
        _legacy_run(db, 'legacy-reported', tid, mid, thinking='已计量思考',
                    tools=[{'title': 'read', 'detail': {'path': 'metered.py'}}], tokens=12)
        before = _snapshot(db, tid, mid)

    with closing(HubDatabase(path)) as db:
        after = _snapshot(db, tid, mid)
        assert _without_run(after, 'legacy-preserve') == _without_run(before, 'legacy-preserve')
        assert set(before['columns']).issubset(after['columns'])
        assert {'last_tool_summary_json', 'thinking_len', 'thinking_tail'}.issubset(after['columns'])
        with db._connect() as conn:
            rows = {row['id']: dict(row) for row in conn.execute(
                'SELECT * FROM subagent_runs WHERE thread_id=?', (tid,))}
            blobs = {row['run_id']: dict(row) for row in conn.execute(
                'SELECT * FROM subagent_run_blobs WHERE run_id IN (?,?,?,?)',
                ('legacy-main', 'legacy-preserve', 'legacy-running', 'legacy-reported'))}
        for run_id in ('legacy-main', 'legacy-preserve', 'legacy-reported'):
            assert rows[run_id]['thinking'] == ''
            assert rows[run_id]['tool_events_json'] == '[]'
            assert rows[run_id]['file_changes_json'] == '[]'
            assert rows[run_id]['resume_context_json'] == '[]'
            assert blobs[run_id]['thinking']
        main_blob = blobs['legacy-main']
        assert main_blob['thinking'] == thinking
        assert json.loads(_decode_blob_text(main_blob['tool_events_json'])) == tools
        assert json.loads(_decode_blob_text(main_blob['file_changes_json'])) == files
        assert json.loads(_decode_blob_text(main_blob['resume_context_json'])) == resume
        assert rows['legacy-main']['thinking_len'] == len(thinking)
        assert rows['legacy-main']['thinking_tail'] == thinking[-240:]
        assert rows['legacy-main']['last_tool_summary_json'] == _extract_last_tool_summary_json(tools)
        preserved = blobs['legacy-preserve']
        assert preserved['thinking'] == '冷表思考'
        assert json.loads(_decode_blob_text(preserved['tool_events_json']))[0]['detail']['path'] == 'cold.py'
        assert json.loads(_decode_blob_text(preserved['file_changes_json']))[0]['path'] == 'main.py'
        assert json.loads(_decode_blob_text(preserved['resume_context_json'])) == [{'source': 'cold'}]
        # 标准快照之外单独验收：迁移自愈冷表工具摘要，且不覆盖已有冷表字段。
        preserved_summary = next(run for run in after['summaries'] if run['id'] == 'legacy-preserve')
        assert (preserved_summary['activity_kind'], preserved_summary['activity_text']) == (
            'done', '最后操作：读取 cold.py')
        assert rows['legacy-running']['thinking'] == '运行中思考'
        assert json.loads(_decode_blob_text(rows['legacy-running']['tool_events_json']))[0]['detail']['path'] == 'live.py'
        assert 'legacy-running' not in blobs

        reverted = db.mark_subagent_file_reverted('legacy-main', 'old.py')
        assert reverted['file_changes'][0]['reverted'] is True
        assert reverted['file_changes'][0]['can_revert'] is False
        internal = db.get_subagent_run('legacy-main', include_internal=True)
        assert internal['file_changes'][0]['pre_snap_file'] == 'snapshot-old'
        assert internal['resume_context'] == resume
        with db._connect() as conn:
            assert conn.execute("SELECT file_changes_json FROM subagent_runs WHERE id='legacy-main'").fetchone()[0] == '[]'
            saved = json.loads(_decode_blob_text(conn.execute(
                "SELECT file_changes_json FROM subagent_run_blobs WHERE run_id='legacy-main'").fetchone()[0]))
            assert saved[0]['reverted'] is True

        # 重复初始化必须幂等，不能覆盖冷表或改变任何公开结果。
        stable = _snapshot(db, tid, mid)
    with closing(HubDatabase(path)) as db:
        assert _snapshot(db, tid, mid) == stable
        assert db.delete_thread(tid) is True
        assert db.get_subagent_run('legacy-main') is None
        with db._connect() as conn:
            assert conn.execute('SELECT count(*) FROM subagent_run_blobs').fetchone()[0] == 0


def test_incremental_running_lifecycle_and_summary(tmp_path):
    with closing(HubDatabase(tmp_path / 'lifecycle.db')) as db:
        tid = db.create_thread(title='增量生命周期')['id']
        mid = db.add_message(tid, 'assistant')['id']
        run_id = db.create_subagent_run('sa_lifecycle', thread_id=tid, message_id=mid,
                                        task='增量核验', harness='agy')['id']
        thinking = '**第一步**\n' + '持续思考' * 100
        first_tool = {'title': 'read', 'status': 'done', 'detail': {'path': 'a.py'}, 'output': '旧输出'}
        tools = [first_tool]
        files = [{'path': 'a.py', 'pre_exists': True, 'pre_snap_file': 'snap-a', 'reverted': False}]
        resume = [{'role': 'user', 'content': '恢复上下文'}]
        db.update_subagent_run(run_id, thinking=thinking)
        assert db.get_subagent_run(run_id, include_internal=True)['file_changes'] == []
        db.update_subagent_run(run_id, tool_events=tools, tool_count=1)
        db.update_subagent_run(run_id, file_changes=files, resume_context=resume)
        # 单字段增量更新不能覆盖冷表其他字段。
        detail = db.get_subagent_run(run_id, include_internal=True)
        assert detail['thinking'] == thinking and detail['tool_events'] == tools
        assert detail['file_changes'] == files and detail['resume_context'] == resume
        running_summary, = db.list_subagent_runs_for_message(tid, mid)
        assert running_summary['activity_kind'] == 'thinking'
        assert running_summary['activity_text'] == '正在分析下一步 · 刚完成：读取 a.py'
        with db._connect() as conn:
            assert conn.execute('SELECT thinking FROM subagent_runs WHERE id=?', (run_id,)).fetchone()[0] == thinking
            assert conn.execute('SELECT thinking_len FROM subagent_runs WHERE id=?', (run_id,)).fetchone()[0] == len(thinking)

        final_tool = {'title': 'read', 'status': 'done', 'detail': {'path': 'final.py'},
                      'output': '不应进入摘要' * 5000}
        done = db.update_subagent_run(run_id, status='done', content='', tool_events=[final_tool])
        assert done['activity_kind'] == 'done'
        assert done['activity_text'] == '最后操作：读取 final.py'
        summary, = db.list_subagent_runs_for_message(tid, mid)
        assert (summary['activity_kind'], summary['activity_text']) == (done['activity_kind'], done['activity_text'])
        assert db.list_messages(tid)[0]['subagent_runs'] == [summary]
        detail = db.get_subagent_run(run_id, include_internal=True)
        assert detail['thinking'] == thinking and detail['tool_events'] == [final_tool]
        assert detail['file_changes'] == files and detail['resume_context'] == resume
        with db._connect() as conn:
            main = conn.execute('SELECT * FROM subagent_runs WHERE id=?', (run_id,)).fetchone()
            blob = conn.execute('SELECT * FROM subagent_run_blobs WHERE run_id=?', (run_id,)).fetchone()
        assert (main['thinking'], main['tool_events_json'], main['file_changes_json'],
                main['resume_context_json']) == ('', '[]', '[]', '[]')
        assert json.loads(_decode_blob_text(blob['tool_events_json'])) == [final_tool]
        assert main['last_tool_summary_json'] == json.dumps(
            {'title': 'read', 'status': 'done', 'detail': {'path': 'final.py'}},
            ensure_ascii=False, separators=(',', ':'))


def test_sqlite_cache_and_mmap_defaults_and_overrides(monkeypatch, tmp_path):
    monkeypatch.delenv('PYTEST_CURRENT_TEST', raising=False)
    monkeypatch.delenv('HUB_SQLITE_CACHE_KB', raising=False)
    monkeypatch.delenv('HUB_SQLITE_MMAP_BYTES', raising=False)
    with closing(sqlite3.connect(tmp_path / 'pragmas.db')) as conn:
        HubDatabase._apply_pragmas(conn, read_only=True)
        assert conn.execute('PRAGMA cache_size').fetchone()[0] == -524288
        assert conn.execute('PRAGMA mmap_size').fetchone()[0] == 2147418112
        monkeypatch.setenv('HUB_SQLITE_CACHE_KB', '2048')
        monkeypatch.setenv('HUB_SQLITE_MMAP_BYTES', '1048576')
        HubDatabase._apply_pragmas(conn, read_only=True)
        assert conn.execute('PRAGMA cache_size').fetchone()[0] == -2048
        assert conn.execute('PRAGMA mmap_size').fetchone()[0] == 1048576


def test_sixty_heavy_subagents_list_messages_under_15ms(tmp_path):
    payload = 'x' * (200 * 1024)
    with closing(HubDatabase(tmp_path / 'heavy.db')) as db:
        tid = db.create_thread(title='六十条重度子代理')['id']
        mid = db.add_message(tid, 'assistant')['id']
        for index in range(60):
            run_id = db.create_subagent_run(f'sa_heavy_{index:02d}', thread_id=tid,
                                            message_id=mid, task=f'重度任务 {index}')['id']
            db.update_subagent_run(
                run_id, thinking='分析' * 100, tool_count=1,
                tool_events=[{'title': 'bash', 'status': 'done', 'detail': {'command': 'true'},
                              'output': payload}],
                resume_context=[{'payload': payload}])
            db.update_subagent_run(run_id, status='done')
        # 预热连接与代码路径，测量会话消息及轻量摘要的真实读取耗时。
        db.list_messages(tid)
        started = time.perf_counter_ns()
        messages = db.list_messages(tid)
        elapsed_ms = (time.perf_counter_ns() - started) / 1_000_000
        assert len(messages[0]['subagent_runs']) == 60
        assert all(run['activity_kind'] == 'done' for run in messages[0]['subagent_runs'])
        assert elapsed_ms < 15, f'60 条重度子代理 list_messages 耗时 {elapsed_ms:.3f}ms'
        print(f'60 条重度子代理 list_messages: {elapsed_ms:.3f}ms')
