"""子代理运行态查询与上游终态回写防线回归。"""

from contextlib import closing

import pytest

from modules.db import HubDatabase


@pytest.fixture
def db(tmp_path):
    with closing(HubDatabase(tmp_path / 'subagent_guard.db')) as database:
        yield database


def _forbid_write_hooks(monkeypatch, db):
    """拒绝路径不得触发写前同步或写后缓存失效。"""
    def unexpected_write(*args, **kwargs):
        pytest.fail('被防线拒绝的操作不应触发写事务钩子')

    monkeypatch.setattr(db, '_before_write', unexpected_write)
    monkeypatch.setattr(db, '_after_write', unexpected_write)


def _running_ids(rows):
    return {row['id'] for row in rows}


def test_running_queries_filter_scope_and_deserialize_stage_metrics(db):
    thread_id = db.create_thread()['id']
    other_thread_id = db.create_thread()['id']
    first_message = db.add_message(thread_id, 'assistant', status='streaming')['id']
    second_message = db.add_message(thread_id, 'assistant', status='streaming')['id']

    first = db.create_subagent_run(
        'running-first', thread_id=thread_id, message_id=first_message,
        stage_metrics={'marker': 'first'},
    )
    second = db.create_subagent_run(
        'running-second', thread_id=thread_id, message_id=second_message,
        stage_metrics={'marker': 'second'},
    )
    done = db.create_subagent_run(
        'already-done', thread_id=thread_id, message_id=first_message,
        stage_metrics={'marker': 'done'},
    )
    db.update_subagent_run(done['id'], status='done')
    db.create_subagent_run(
        'other-thread', thread_id=other_thread_id, message_id=first_message,
        stage_metrics={'marker': 'other'},
    )

    by_message = db.list_running_subagent_runs_for_message(thread_id, first_message)
    by_thread = db.list_running_subagent_runs_for_thread(thread_id)
    from_message = db.list_running_subagent_runs_from_message(thread_id, second_message)

    assert _running_ids(by_message) == {first['id']}
    assert _running_ids(by_thread) == {first['id'], second['id']}
    assert _running_ids(from_message) == {second['id']}
    for rows in (by_message, by_thread, from_message):
        assert all(isinstance(row['stage_metrics'], dict) for row in rows)
    assert by_message[0]['stage_metrics'] == {'marker': 'first'}
    assert {row['id']: row['stage_metrics']['marker'] for row in by_thread} == {
        first['id']: 'first', second['id']: 'second',
    }


@pytest.mark.parametrize('status', ['done', 'error', 'cancelled', 'interrupted', 'failed'])
def test_is_subagent_upstream_ended_detects_terminal_message(db, status):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status=status)['id']

    assert db.is_subagent_upstream_ended(thread_id, message_id) == (True, f'message_{status}')


def test_is_subagent_upstream_ended_checks_message_and_run_deletion(db):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    run = db.create_subagent_run('active-run', thread_id=thread_id, message_id=message_id)

    assert db.is_subagent_upstream_ended(thread_id, message_id, run['id']) == (False, '')
    assert db.is_subagent_upstream_ended(thread_id, message_id, 'missing-run') == (True, 'run_deleted')
    assert db.is_subagent_upstream_ended('', 0, 'missing-run') == (False, '')
    assert db.is_subagent_upstream_ended(thread_id, 0) == (False, '')


@pytest.mark.parametrize('status', ['cancelled', 'interrupted'])
def test_is_subagent_upstream_ended_detects_interrupted_run(db, status):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    run = db.create_subagent_run('parent-run', thread_id=thread_id, message_id=message_id)
    db.update_subagent_run(run['id'], status=status)

    assert db.is_subagent_upstream_ended(thread_id, message_id, run['id']) == (True, f'run_{status}')


def test_is_subagent_upstream_ended_detects_truncated_message(db):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    db.create_subagent_run('truncated-run', thread_id=thread_id, message_id=message_id)

    db.truncate_messages(thread_id, message_id)

    assert db.is_subagent_upstream_ended(thread_id, message_id) == (True, 'message_deleted')


def test_strict_create_rejects_done_message_without_write_or_orphan(db, monkeypatch):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='done')['id']
    # 默认路径继续兼容历史夹具：先建终态消息再补建子代理。
    legacy = db.create_subagent_run('legacy-run', thread_id=thread_id, message_id=message_id)
    assert legacy is not None
    _forbid_write_hooks(monkeypatch, db)

    assert db.create_subagent_run(
        'strict-run', thread_id=thread_id, message_id=message_id,
        require_active_parent=True,
    ) is None
    assert db.get_subagent_run('strict-run') is None
    assert _running_ids(db.list_subagent_runs_for_message(thread_id, message_id)) == {'legacy-run'}


def test_strict_create_rejects_deleted_message_without_orphan(db, monkeypatch):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    db.truncate_messages(thread_id, message_id)
    _forbid_write_hooks(monkeypatch, db)

    assert db.create_subagent_run(
        'orphan-run', thread_id=thread_id, message_id=message_id,
        require_active_parent=True,
    ) is None
    assert db.get_subagent_run('orphan-run') is None


@pytest.mark.parametrize('parent_status', ['cancelled', 'interrupted'])
def test_strict_create_rejects_interrupted_parent(db, monkeypatch, parent_status):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    parent = db.create_subagent_run('parent-run', thread_id=thread_id, message_id=message_id)
    db.update_subagent_run(parent['id'], status=parent_status)
    _forbid_write_hooks(monkeypatch, db)

    assert db.create_subagent_run(
        'child-run', thread_id=thread_id, message_id=message_id,
        parent_run_id=parent['id'], depth=2, require_active_parent=True,
    ) is None
    assert db.get_subagent_run('child-run') is None


def test_strict_create_rejects_missing_parent(db, monkeypatch):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    _forbid_write_hooks(monkeypatch, db)

    assert db.create_subagent_run(
        'child-run', thread_id=thread_id, message_id=message_id,
        parent_run_id='missing-parent', depth=2, require_active_parent=True,
    ) is None
    assert db.get_subagent_run('child-run') is None


def test_strict_create_allows_done_parent_for_second_level_review(db):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    parent = db.create_subagent_run('parent-run', thread_id=thread_id, message_id=message_id)
    db.update_subagent_run(parent['id'], status='done')

    child = db.create_subagent_run(
        'review-child', thread_id=thread_id, message_id=message_id,
        parent_run_id=parent['id'], depth=2, task_kind='review',
        require_active_parent=True,
    )

    assert child is not None
    assert child['parent_run_id'] == parent['id']
    assert child['status'] == 'running'


@pytest.mark.parametrize(('thread_id', 'message_id'), [('', 0), ('', 123), ('independent-thread', 0)])
def test_strict_create_keeps_independent_calls_compatible(db, thread_id, message_id):
    run = db.create_subagent_run(
        'independent-run', thread_id=thread_id, message_id=message_id,
        parent_run_id='missing-parent', require_active_parent=True,
    )

    assert run is not None
    assert run['thread_id'] == thread_id
    assert run['message_id'] == message_id


@pytest.mark.parametrize('fields', [
    {'status': 'running'},
    {'status': 'done'},
    {'status': 'error'},
    {'status': 'failed'},
    {'content': '不应续写的正文'},
    {'thinking': '不应续写的思考'},
    {'tool_events': [{'title': 'bash', 'status': 'running'}]},
])
def test_interrupted_run_rejects_runtime_overwrite(db, monkeypatch, fields):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    run = db.create_subagent_run(
        'interrupted-run', thread_id=thread_id, message_id=message_id,
        stage_metrics={'marker': 'kept'},
    )
    assert db.interrupt_message_subagent_runs(thread_id, message_id) == 1
    before = db.get_subagent_run(run['id'])
    _forbid_write_hooks(monkeypatch, db)

    result = db.update_subagent_run(run['id'], **fields)

    assert result is not None
    assert result['status'] == 'interrupted'
    assert result['stage_metrics'] == {'marker': 'kept'}
    after = db.get_subagent_run(run['id'])
    assert after['status'] == before['status'] == 'interrupted'
    assert after['updated_at'] == before['updated_at']
    assert after['content'] == before['content']
    assert after['thinking'] == before['thinking']
    assert after['tool_events'] == before['tool_events']


def test_cancelled_run_rejects_resume_to_running(db, monkeypatch):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    run = db.create_subagent_run('cancelled-run', thread_id=thread_id, message_id=message_id)
    db.update_subagent_run(run['id'], status='cancelled')
    before = db.get_subagent_run(run['id'])
    _forbid_write_hooks(monkeypatch, db)

    result = db.update_subagent_run(run['id'], status='running')

    assert result['status'] == 'cancelled'
    assert db.get_subagent_run(run['id'])['updated_at'] == before['updated_at']


def test_deleted_message_blocks_run_resume_and_heartbeat(db, monkeypatch):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    run = db.create_subagent_run('orphan-run', thread_id=thread_id, message_id=message_id)
    db.update_subagent_run(run['id'], status='queued')
    # 直接删除消息但保留运行行，模拟外部清理或旧数据中的悬空关系。
    with db._lock, db._connect() as conn:
        conn.execute('DELETE FROM messages WHERE id=? AND thread_id=?', (message_id, thread_id))
    before = db.get_subagent_run(run['id'])
    _forbid_write_hooks(monkeypatch, db)

    assert db.update_subagent_run(run['id'], status='running') is None
    assert db.update_subagent_run(run['id'], content='心跳正文') is None
    after = db.get_subagent_run(run['id'])
    assert after['status'] == before['status'] == 'queued'
    assert after['content'] == before['content']
    assert after['updated_at'] == before['updated_at']


def test_deleted_message_still_allows_explicit_terminal_cleanup(db):
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', status='streaming')['id']
    run = db.create_subagent_run('orphan-run', thread_id=thread_id, message_id=message_id)
    with db._lock, db._connect() as conn:
        conn.execute('DELETE FROM messages WHERE id=? AND thread_id=?', (message_id, thread_id))

    result = db.update_subagent_run(run['id'], status='done', content='最终收口')

    assert result['status'] == 'done'
    assert result['content'] == '最终收口'
