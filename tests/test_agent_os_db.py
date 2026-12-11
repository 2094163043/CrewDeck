# -*- coding: utf-8 -*-
"""Dot/Muse 个人管家层 7 张独立表（user_memories/action_approvals/spaces/space_cards/
space_threads/event_triggers/event_runs）持久化层单测。

仅使用临时目录 SQLite，不触碰线上库。
"""
import re
import sqlite3
import time

import pytest

from modules.db import HubDatabase


def _make_db(tmp_path) -> HubDatabase:
    """在临时目录新建独立数据库实例。"""
    return HubDatabase(tmp_path / 'agent_os.db')


# ---------------- 建表幂等 ----------------

def test_schema_creation_is_idempotent(tmp_path):
    db_path = tmp_path / 'idempotent.db'
    db = HubDatabase(db_path)
    # 首次实例化已建表；显式再次执行 _init_schema 必须无异常（幂等）。
    db._init_schema()
    with db._connect() as conn:
        names = {r['name'] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        ).fetchall()}
    for table in ('user_memories', 'action_approvals', 'spaces', 'space_cards',
                  'space_threads', 'event_triggers', 'event_runs'):
        assert table in names
    db.close()
    # 第二次实例化同一库文件：CREATE TABLE IF NOT EXISTS 幂等不报错。
    db2 = HubDatabase(db_path)
    db2.create_space('再次初始化后仍可用')
    db2.close()


def test_new_tables_do_not_touch_legacy_tables(tmp_path):
    db = _make_db(tmp_path)
    with db._connect() as conn:
        # 既有核心表仍然存在且结构未被改动（抽查关键列）。
        thread_cols = {r['name'] for r in conn.execute('PRAGMA table_info(threads)')}
        msg_cols = {r['name'] for r in conn.execute('PRAGMA table_info(messages)')}
        relay_cols = {r['name'] for r in conn.execute('PRAGMA table_info(thread_relays)')}
    assert {'id', 'title', 'workspace_dir', 'pinned', 'created_at', 'updated_at'} <= thread_cols
    assert {'thread_id', 'role', 'content', 'created_at'} <= msg_cols
    assert {'id', 'target_thread_id', 'status', 'lease_until'} <= relay_cols
    db.close()


# ---------------- 长期记忆（user_memories） ----------------

def test_user_memory_crud_and_touch(tmp_path):
    db = _make_db(tmp_path)
    mem = db.create_user_memory('用户偏好深色主题', title='主题偏好', scope='global',
                                category='preference', pinned=True, memory_id='m1')
    assert mem['id'] == 'm1'
    assert mem['scope'] == 'global'
    assert mem['pinned'] is True
    assert mem['enabled'] is True
    assert mem['use_count'] == 0 and mem['last_used_at'] == 0
    with pytest.raises(ValueError):
        db.create_user_memory('   ')  # 空内容拒绝

    got = db.get_user_memory('m1')
    assert got is not None and got['content'] == '用户偏好深色主题'

    db.create_user_memory('项目 A 用 pnpm', scope='project', scope_id='pa', memory_id='m2')
    assert [m['id'] for m in db.list_user_memories()] == ['m1', 'm2']  # pinned 优先
    assert [m['id'] for m in db.list_user_memories(scope='project')] == ['m2']
    assert [m['id'] for m in db.list_user_memories(scope_id='pa')] == ['m2']
    assert [m['id'] for m in db.list_user_memories(category='preference')] == ['m1', 'm2']

    updated = db.update_user_memory('m1', title='主题偏好(改)', confidence=0.8, pinned=False)
    assert updated['title'] == '主题偏好(改)'
    assert updated['pinned'] is False and updated['confidence'] == pytest.approx(0.8)
    assert db.update_user_memory('missing', title='x') is None

    assert db.touch_user_memories(['m1', 'm2', 'm1', '']) == 2  # 去重且忽略空串
    touched = db.get_user_memory('m1')
    assert touched['use_count'] == 1 and touched['last_used_at'] > 0

    assert db.delete_user_memory('m2') is True
    assert db.delete_user_memory('m2') is False
    assert db.get_user_memory('m2') is None
    db.close()


# ---------------- 动作审批（action_approvals） ----------------

def test_action_approval_short_code_and_lookup(tmp_path):
    db = _make_db(tmp_path)
    rec = db.create_action_approval('send_email', '发送周报邮件', thread_id='tA',
                                    summary='给全员发送周报', payload={'to': ['a@b.c']},
                                    expires_at=time.time() + 3600, approval_id='ap1')
    assert re.fullmatch(r'A\d{4}', rec['short_code'])
    assert rec['status'] == 'pending'
    assert rec['payload'] == {'to': ['a@b.c']}
    # 短码唯一：两次自动生成不冲突。
    rec2 = db.create_action_approval('run_sql', '执行清理 SQL', approval_id='ap2')
    assert rec2['short_code'] != rec['short_code']
    # 自定义短码冲突被拒绝。
    with pytest.raises(ValueError):
        db.create_action_approval('x', 'y', short_code=rec['short_code'])

    # id 或不区分大小写短码均可查询。
    assert db.get_action_approval('ap1')['id'] == 'ap1'
    assert db.get_action_approval(rec['short_code'])['id'] == 'ap1'
    assert db.get_action_approval(rec['short_code'].lower())['id'] == 'ap1'
    assert db.get_action_approval(rec['short_code'].upper())['id'] == 'ap1'
    assert db.get_action_approval('nope') is None
    db.close()


def test_action_approval_decide_atomic_and_expire(tmp_path):
    db = _make_db(tmp_path)
    db.create_action_approval('deploy', '部署到生产', approval_id='ap1',
                              expires_at=1000.0)  # 早已过期
    db.create_action_approval('deploy2', '部署到预发', approval_id='ap2')
    db.create_action_approval('deploy3', '部署到灰度', approval_id='ap3', space_id='sp9')
    db.create_action_approval('deploy4', '部署到过期区', approval_id='ap4',
                              expires_at=1000.0)  # 早已过期且保持 pending

    assert db.count_pending_action_approvals() == 4
    assert db.count_pending_action_approvals(space_id='sp9') == 1
    assert [r['id'] for r in db.list_action_approvals(status='pending')] == \
        ['ap4', 'ap3', 'ap2', 'ap1']

    # 首次裁决成功变更。
    record, changed = db.decide_action_approval('ap1', 'APPROVED', decision_channel='chat',
                                                decision_note='同意')
    assert changed is True
    assert record['status'] == 'approved'
    assert record['decided_at'] > 0
    # 二次裁决防重入：状态已流转，changed=False 且记录保持 approved。
    record2, changed2 = db.decide_action_approval('ap1', 'rejected', decision_channel='dot')
    assert changed2 is False
    assert record2['status'] == 'approved'
    with pytest.raises(ValueError):
        db.decide_action_approval('ap2', 'maybe')

    executed = db.mark_action_approval_executed('ap1', result_summary='已上线')
    assert executed['executed_at'] > 0
    assert executed['result_summary'] == '已上线'
    assert db.mark_action_approval_executed('missing') is None

    # 过期清理：只影响 pending 且 expires_at 已到的记录。
    expired = db.expire_stale_action_approvals(now_ts=time.time() + 10)
    assert expired == 1
    assert db.get_action_approval('ap1')['status'] == 'approved'   # 已裁决不受影响
    assert db.get_action_approval('ap4')['status'] == 'expired'
    assert db.get_action_approval('ap2')['status'] == 'pending'    # 无过期时间不动
    assert db.get_action_approval('ap3')['status'] == 'pending'
    assert db.count_pending_action_approvals() == 2
    db.close()


# ---------------- 空间（spaces / space_cards / space_threads） ----------------

def test_space_and_card_crud_with_cascade(tmp_path):
    db = _make_db(tmp_path)
    sp = db.create_space('工作台', icon='rocket', goal='整理周报', pinned=True,
                         meta={'theme': 'dark'}, space_id='sp1')
    assert sp['name'] == '工作台' and sp['pinned'] is True
    assert sp['archived'] is False and sp['meta'] == {'theme': 'dark'}
    db.create_space('归档空间', space_id='sp2', sort_order=2)
    with pytest.raises(ValueError):
        db.create_space('   ')

    assert [s['id'] for s in db.list_spaces()] == ['sp1', 'sp2']
    upd = db.update_space('sp1', description='每日站会', archived=False, sort_order=-1)
    assert upd['description'] == '每日站会'
    assert db.update_space('missing', name='x') is None

    card = db.create_space_card('sp1', '本周进度', card_type='status',
                                data={'percent': 60}, pinned=True, card_id='c1')
    assert card['data'] == {'percent': 60} and card['pinned'] is True
    db.create_space_card('sp1', '待办', card_type='todo', card_id='c2')
    with pytest.raises(ValueError):
        db.create_space_card('', '无空间')
    assert [c['id'] for c in db.list_space_cards('sp1')] == ['c1', 'c2']  # pinned 优先
    upd_card = db.update_space_card('c2', subtitle='3 项', data={'items': 3}, sort_order=1)
    assert upd_card['data'] == {'items': 3}
    assert db.update_space_card('missing', title='x') is None
    assert db.delete_space_card('c2') is True
    assert db.list_space_cards('sp1') == [db.get_space_card('c1')]

    # 级联删除：空间连同卡片与绑定一起消失。
    db.bind_thread_to_space('sp2', 'tX')
    assert db.delete_space('sp2') is True
    assert db.get_space('sp2') is None
    assert db.list_space_cards('sp2') == []
    assert db.list_space_thread_ids('sp2') == []
    db.close()


def test_space_thread_binding_and_delete_thread_cleanup(tmp_path):
    db = _make_db(tmp_path)
    db.create_space('A', space_id='sp1')
    db.create_space('B', space_id='sp2')
    db.create_thread('绑定测试', workspace_dir='/tmp/w1', thread_id='a' * 12)
    db.create_thread('绑定测试2', workspace_dir='/tmp/w2', thread_id='b' * 12)

    assert db.bind_thread_to_space('sp1', 'a' * 12) is True
    assert db.bind_thread_to_space('sp1', 'a' * 12) is False          # 幂等
    assert db.bind_thread_to_space('sp2', 'a' * 12) is True
    assert db.bind_thread_to_space('sp1', 'b' * 12) is True
    with pytest.raises(ValueError):
        db.bind_thread_to_space('', 'a' * 12)

    assert db.list_space_thread_ids('sp1') == ['a' * 12, 'b' * 12]
    assert sorted(db.list_thread_space_ids('a' * 12)) == ['sp1', 'sp2']
    assert db.unbind_thread_from_space('sp2', 'a' * 12) is True
    assert db.unbind_thread_from_space('sp2', 'a' * 12) is False
    assert db.list_thread_space_ids('a' * 12) == ['sp1']

    # 删除会话联动清理 space_threads，但不动记忆与审批审计记录。
    db.create_user_memory('记忆保留验证', source_thread_id='a' * 12, memory_id='m1')
    db.create_action_approval('notify', '通知动作', thread_id='a' * 12, approval_id='ap1')
    assert db.delete_thread('a' * 12) is True
    assert db.list_space_thread_ids('sp1') == ['b' * 12]
    assert db.get_user_memory('m1') is not None
    assert db.get_action_approval('ap1') is not None
    db.close()


# ---------------- 事件触发器与执行记录 ----------------

def test_event_trigger_crud_and_cascade_runs(tmp_path):
    db = _make_db(tmp_path)
    trig = db.create_event_trigger('收件箱巡检', 'poll', space_id='sp1',
                                   config={'mailbox': 'work'}, prompt_template='检查新邮件',
                                   poll_interval_sec=60, trigger_id='ev1')
    assert trig['enabled'] is True
    assert trig['config'] == {'mailbox': 'work'}
    assert trig['require_approval_for_writes'] is True
    assert trig['lease_owner'] == '' and trig['last_status'] == 'idle'
    with pytest.raises(ValueError):
        db.create_event_trigger('', 'poll')
    with pytest.raises(ValueError):
        db.create_event_trigger('无名', '   ')

    upd = db.update_event_trigger('ev1', last_status='ok', last_checked_at=123.5,
                                  state={'cursor': 7}, enabled=True,
                                  require_approval_for_writes=False)
    assert upd['last_status'] == 'ok' and upd['last_checked_at'] == pytest.approx(123.5)
    assert upd['state'] == {'cursor': 7}
    assert upd['require_approval_for_writes'] is False
    assert db.update_event_trigger('missing', last_status='x') is None

    run = db.create_event_run('ev1', event_summary='发现 2 封新邮件',
                              payload_excerpt={'subject': '周报'}, run_id='r1')
    assert run['trigger_id'] == 'ev1' and run['status'] == 'triggered'
    upd_run = db.update_event_run('r1', status='done', duration_ms=1200, finished_at=456.0)
    assert upd_run['status'] == 'done' and upd_run['duration_ms'] == 1200
    assert [r['id'] for r in db.list_event_runs(trigger_id='ev1')] == ['r1']

    # 级联删除：触发器连同执行记录一起消失。
    assert db.delete_event_trigger('ev1') is True
    assert db.get_event_trigger('ev1') is None
    assert db.list_event_runs(trigger_id='ev1') == []
    db.close()


def test_claim_due_event_trigger_lease_mutex(tmp_path):
    db = _make_db(tmp_path)
    db.create_event_trigger('巡检A', 'poll', poll_interval_sec=1, trigger_id='ev1')
    db.create_event_trigger('巡检B', 'poll', poll_interval_sec=1, trigger_id='ev2')
    db.create_event_trigger('停用触发器', 'poll', enabled=False, poll_interval_sec=1,
                            trigger_id='ev3')
    now = 1000.0

    # 第一次领取：两个启用触发器均到期（last_checked_at=0），停用的领不到。
    claimed = db.claim_due_event_triggers('nodeA', now_ts=now, lease_sec=60)
    assert {t['id'] for t in claimed} == {'ev1', 'ev2'}
    assert all(t['lease_owner'] == 'nodeA' for t in claimed)

    # 租约未到期：其他实例领取不到（互斥）。
    assert db.claim_due_event_triggers('nodeB', now_ts=now + 10, lease_sec=60) == []
    # 持有者自身在租约期内也领不到（轮询触发器非重入设计，需先释放或等过期）。
    assert db.claim_due_event_triggers('nodeA', now_ts=now + 10, lease_sec=60) == []

    # 到期但禁用的触发器：重新启用并推进检查水位后，未到间隔同样领不到。
    db.update_event_trigger('ev3', enabled=True)
    db.update_event_trigger('ev3', last_checked_at=now + 10, poll_interval_sec=3600)
    assert db.claim_due_event_triggers('nodeB', now_ts=now + 20, lease_sec=60) == []

    # nodeA 的租约到期后，nodeB 可以接管。
    claimed_b = db.claim_due_event_triggers('nodeB', now_ts=now + 70, lease_sec=60)
    assert {t['id'] for t in claimed_b} == {'ev1', 'ev2'}
    assert all(t['lease_owner'] == 'nodeB' for t in claimed_b)
    with pytest.raises(ValueError):
        db.claim_due_event_triggers('', now_ts=now)

    # 释放租约：非持有者在租约有效期内释放失败；持有者与过期释放成功。
    assert db.release_event_trigger_lease('ev1', 'nodeA', now_ts=now + 75) is False
    assert db.release_event_trigger_lease('ev1', 'nodeB', now_ts=now + 75) is True
    freed = db.get_event_trigger('ev1')
    assert freed['lease_owner'] == '' and freed['lease_until'] == 0
    assert db.release_event_trigger_lease('ev2', 'nodeC', now_ts=now + 200) is True  # 租约已过期
    # 释放后未到轮询间隔（若刚检查过）不会立即到期；这里未推进 last_checked_at，仍可再领取。
    assert {t['id'] for t in db.claim_due_event_triggers('nodeA', now_ts=now + 210,
                                                         lease_sec=60)} == {'ev1', 'ev2'}
    db.close()


def test_event_run_list_filters(tmp_path):
    db = _make_db(tmp_path)
    db.create_event_trigger('巡检', 'poll', trigger_id='ev1')
    db.create_event_run('ev1', run_id='r1', thread_id='t1', approval_id='ap1')
    db.create_event_run('ev1', run_id='r2', status='failed')
    db.create_event_run('other', run_id='r3')
    assert [r['id'] for r in db.list_event_runs(trigger_id='ev1')] == ['r2', 'r1']
    assert [r['id'] for r in db.list_event_runs(status='failed')] == ['r2']
    assert len(db.list_event_runs()) == 3
    with pytest.raises(ValueError):
        db.create_event_run('  ')
    db.close()
