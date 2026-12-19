# -*- coding: utf-8 -*-
"""IM 会话来源与设置原子读写单测；仅使用临时 SQLite，不触碰线上库。"""
from concurrent.futures import ThreadPoolExecutor
import json
import re
import sqlite3
import threading
import time

from modules.db import HubDatabase


def _make_db(tmp_path, name='im-source.db'):
    return HubDatabase(tmp_path / name)


def _source(instance='wx-1', peer='alice', **extra):
    return {
        'instance_id': instance,
        'instance_name': '微信一号',
        'channel': 'wechat',
        'peer': peer,
        **extra,
    }


def test_legacy_threads_add_im_source_column_and_read_none(tmp_path):
    """旧 threads 表启动时幂等补列，历史会话与重复启动均安全。"""
    path = tmp_path / 'legacy.db'
    db = _make_db(tmp_path, 'legacy.db')
    thread_id = db.create_thread('旧会话')['id']
    db.close()
    with sqlite3.connect(path) as conn:
        old_sql = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='threads'"
        ).fetchone()[0]
        conn.execute('DROP TABLE threads')
        old_sql, count = re.subn(
            r",\s*im_source_json TEXT NOT NULL DEFAULT ''", '', old_sql,
        )
        assert count == 1
        conn.execute(old_sql)
        conn.execute(
            'INSERT INTO threads (id,title,workspace_dir,created_at,updated_at) VALUES (?,?,?,?,?)',
            (thread_id, '旧会话', '/tmp', 1, 1),
        )
    for _ in range(2):
        db = _make_db(tmp_path, 'legacy.db')
        assert db.get_thread(thread_id)['im_source'] is None
        assert db.list_threads()[0]['im_source'] is None
        assert db.list_threads_with_last_messages()[0][0]['im_source'] is None
        assert db.list_threads_by_im_peer('wx-1', 'alice') == []
        db.close()
    with sqlite3.connect(path) as conn:
        row = conn.execute(
            "SELECT type, \"notnull\", dflt_value FROM pragma_table_info('threads') WHERE name='im_source_json'"
        ).fetchone()
        assert row == ('TEXT', 1, "''")


def test_thread_im_source_crud_and_peer_filtering(tmp_path):
    db = _make_db(tmp_path)
    first_source = _source()
    created = db.create_thread('来源会话', im_source=first_source)
    assert created['im_source'] == first_source
    assert 'im_source_json' not in created
    assert db.get_thread(created['id'])['im_source'] == first_source
    assert [t['id'] for t in db.list_threads()] == [created['id']]
    assert db.list_threads()[0]['im_source'] == first_source
    assert db.list_threads_by_im_peer('wx-1', 'alice')[0]['id'] == created['id']
    assert db.list_threads_by_im_peer('wx-2', 'alice') == []
    assert db.list_threads_by_im_peer('wx-1', 'bob') == []
    assert db.list_threads_by_im_peer('wx-1', 'alice', limit=1)[0]['id'] == created['id']

    second = db.create_thread('另一个用户', im_source=_source(peer='bob'))
    third = db.create_thread('另一个实例', im_source=_source(instance='wx-2'))
    other_channel = db.create_thread('飞书', im_source=_source(instance='fs-1', channel='feishu'))
    assert db.create_thread('网页会话')['im_source'] is None
    assert {t['id'] for t in db.list_threads_by_im_peer('wx-1', 'alice')} == {created['id']}

    changed = _source(peer='carol', extra='保留')
    assert db.set_thread_im_source(second['id'], changed) is True
    assert db.get_thread(second['id'])['im_source'] == changed
    assert db.list_threads_by_im_peer('wx-1', 'carol')[0]['id'] == second['id']
    assert db.clear_thread_im_source(third['id']) is True
    assert db.get_thread(third['id'])['im_source'] is None
    assert db.list_threads_by_im_peer('wx-2', 'alice') == []
    assert db.set_thread_im_source('missing', changed) is False
    assert db.clear_thread_im_source('missing') is False

    with db._connect() as conn:
        # 非对象 JSON 与损坏 JSON 都不能成为来源元数据或导致查询崩溃。
        conn.execute('UPDATE threads SET im_source_json=? WHERE id=?', ('[1,2]', created['id']))
        conn.execute('UPDATE threads SET im_source_json=? WHERE id=?', ('not-json', other_channel['id']))
    assert db.get_thread(created['id'])['im_source'] is None
    assert db.get_thread(other_channel['id'])['im_source'] is None
    assert db.list_threads_by_im_peer('wx-1', 'carol')[0]['id'] == second['id']
    db.close()


def test_get_setting_with_meta_and_atomic_initialization(tmp_path):
    db = _make_db(tmp_path)
    assert db.get_setting_with_meta('missing', {'default': True}) == ({'default': True}, 0.0)
    value, updated_at = db.update_setting_atomic('config', lambda _: {'a': 1})
    assert value == {'a': 1} and updated_at > 0
    assert db.get_setting_with_meta('config') == ({'a': 1}, updated_at)
    time.sleep(0.001)
    value, new_updated_at = db.update_setting_atomic('config', lambda old: {**old, 'b': 2})
    assert value == {'a': 1, 'b': 2} and new_updated_at > updated_at
    with db._connect() as conn:
        conn.execute("INSERT INTO settings VALUES ('dirty', 'not-json', 123)")
    assert db.get_setting_with_meta('dirty', 'fallback') == ('fallback', 123.0)
    value, updated_at = db.update_setting_atomic('dirty', lambda old: old, default='fallback')
    assert value == 'fallback' and updated_at > 123
    db.close()


def test_update_setting_atomic_concurrent_read_modify_write(tmp_path):
    """多个独立连接/实例并发读改写，所有字段均不得丢失。"""
    path = tmp_path / 'concurrent.db'
    setup = _make_db(tmp_path, 'concurrent.db')
    setup.update_setting_atomic('config', lambda _: {'seed': True})
    setup.close()
    barrier = threading.Barrier(4)

    def worker(prefix):
        db = HubDatabase(path)
        barrier.wait()
        for i in range(30):
            def mutate(old):
                old[f'{prefix}:{i}'] = i
                return old
            db.update_setting_atomic('config', mutate, default={})
        db.close()

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(worker, ('a', 'b', 'c', 'd')))
    reader = HubDatabase(path)
    value, _ = reader.get_setting_with_meta('config')
    assert value['seed'] is True
    assert len(value) == 121
    for prefix in ('a', 'b', 'c', 'd'):
        for i in range(30):
            assert value[f'{prefix}:{i}'] == i
    reader.close()


def test_setting_lease_single_winner_renewal_and_release(tmp_path):
    db = _make_db(tmp_path)
    key = 'im_channels_leader_lease'
    acquired, lease = db.acquire_setting_lease_atomic(key, 'blue', 'blue', 101, 60)
    assert acquired is True
    assert lease['instance_id'] == 'blue' and lease['slot'] == 'blue' and lease['pid'] == 101
    assert lease['expires_at'] > time.time() + 59
    original_acquired_at = lease['acquired_at']
    time.sleep(0.001)
    acquired, renewed = db.acquire_setting_lease_atomic(key, 'blue', 'blue', 101, 120)
    assert acquired is True and renewed['expires_at'] > lease['expires_at']
    assert renewed['acquired_at'] == original_acquired_at
    denied, current = db.acquire_setting_lease_atomic(key, 'green', 'green', 202, 60)
    assert denied is False and current == renewed
    assert db.release_setting_lease_atomic(key, 'green') is False
    assert db.get_setting(key) == renewed
    assert db.release_setting_lease_atomic(key, 'blue') is True
    assert db.get_setting(key) == {}
    assert db.release_setting_lease_atomic(key, 'blue') is False
    db.close()


def test_setting_lease_concurrent_takeover_and_expiry(tmp_path):
    """并发抢占同一时刻仅一个赢家，过期后可由新实例原子接管。"""
    path = tmp_path / 'lease-race.db'
    setup = _make_db(tmp_path, 'lease-race.db')
    setup.close()
    barrier = threading.Barrier(8)

    def contender(index):
        db = HubDatabase(path)
        barrier.wait()
        acquired, lease = db.acquire_setting_lease_atomic(
            'lease', f'instance-{index}', f'slot-{index}', 1000 + index, 60,
        )
        db.close()
        return acquired, lease

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(contender, range(8)))
    winners = [lease for acquired, lease in results if acquired]
    assert len(winners) == 1
    assert all((not acquired) or lease == winners[0] for acquired, lease in results)

    db = HubDatabase(path)
    winner_id = winners[0]['instance_id']
    db.update_setting_atomic('lease', lambda lease: {**lease, 'expires_at': time.time() - 1})
    taken_over, successor = db.acquire_setting_lease_atomic('lease', 'expired-owner', 'blue', 1, 60)
    assert taken_over is True and successor['instance_id'] == 'expired-owner'
    db.update_setting_atomic('lease', lambda lease: {**lease, 'expires_at': time.time() - 1})
    acquired, replacement = db.acquire_setting_lease_atomic('lease', 'new-owner', 'green', 2, 60)
    assert acquired is True and replacement['instance_id'] == 'new-owner'
    assert replacement['acquired_at'] > winners[0]['acquired_at']
    assert db.release_setting_lease_atomic('lease', winner_id) is False
    assert db.release_setting_lease_atomic('lease', 'expired-owner') is False
    assert db.get_setting('lease') == replacement
    assert db.release_setting_lease_atomic('lease', 'new-owner') is True
    db.close()
