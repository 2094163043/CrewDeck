# -*- coding: utf-8 -*-
"""跨会话零耗接力（thread_relays）与长任务精细提醒（thread_reminders）持久化层单测。

仅使用临时目录 SQLite，不触碰线上库。
"""
import json
import sqlite3
import time

import pytest

from modules.db import HubDatabase


def _make_db(tmp_path) -> HubDatabase:
    """在临时目录新建独立数据库实例。"""
    return HubDatabase(tmp_path / 'relay_remind.db')


def _relay(db: HubDatabase, target, watch, **kwargs) -> dict:
    """快捷创建接力规则。"""
    return db.create_thread_relay(target, watch, kwargs.pop('prompt', '接力提示'), **kwargs)


# ---------------- 接力附件持久化 ----------------

def test_relay_attachments_crud_and_waiting_summary(tmp_path):
    """附件创建、读取、更新与等待摘要均返回解码后的元数据。"""
    db = _make_db(tmp_path)
    attachments = [{'name': 'a.txt', 'rel_path': 'tailai-files-abc/a.txt', 'size': 3}]
    relay = db.create_thread_relay('target', ['upstream'], '看附件', attachments=attachments)
    assert relay['attachments'] == attachments
    assert relay['attachment_count'] == 1
    assert 'attachments_json' not in relay
    assert db.get_thread_relay(relay['id'])['attachments'] == attachments
    assert db.list_thread_relays()[0]['attachments'] == attachments
    summary = db.list_waiting_relay_summary_map()['target']
    assert summary['attachments'] == attachments and summary['attachment_count'] == 1
    assert db.update_thread_relay(relay['id'], prompt='只改文字')['attachments'] == attachments
    assert db.update_thread_relay(relay['id'], attachments=[])['attachments'] == []
    summary = db.list_waiting_relay_summary_map()['target']
    assert summary['attachments'] == [] and summary['attachment_count'] == 0
    db.close()


def test_relay_attachments_old_table_migration_and_dirty_json(tmp_path):
    """旧表缺列启动时幂等补列，历史行默认空附件，脏 JSON 安全回落。"""
    path = tmp_path / 'old-relay.db'
    db = HubDatabase(path)
    relay_id = db.create_thread_relay('target', ['upstream'], '旧接力')['id']
    db.close()
    with sqlite3.connect(path) as conn:
        # 当前环境的 SQLite 不支持 DROP COLUMN，按旧版建表 SQL 重建造表以模拟升级。
        old_sql = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='thread_relays'"
        ).fetchone()[0]
        conn.execute('DROP TABLE thread_relays')
        conn.execute(old_sql.replace("\n                    attachments_json TEXT NOT NULL DEFAULT '[]',", ''))
        conn.execute(
            "INSERT INTO thread_relays (id, target_thread_id, watch_thread_ids_json, prompt, created_at, updated_at) "
            "VALUES (?, 'target', '[\"upstream\"]', '旧接力', 1, 1)", (relay_id,))
    db = HubDatabase(path)
    assert db.get_thread_relay(relay_id)['attachments'] == []
    with db._connect() as conn:
        columns = {row['name'] for row in conn.execute('PRAGMA table_info(thread_relays)')}
        assert 'attachments_json' in columns
        for raw in ('not-json', '{}', '[1, null, {"name": "ok"}]'):
            conn.execute('UPDATE thread_relays SET attachments_json = ? WHERE id = ?', (raw, relay_id))
            expected = [{'name': 'ok'}] if raw.startswith('[1') else []
            assert db.get_thread_relay(relay_id)['attachments'] == expected
            assert db.list_waiting_relay_summary_map()['target']['attachments'] == expected
    # 重复启动不重复加列，也不影响已有附件。
    db.close()
    db = HubDatabase(path)
    assert db.get_thread_relay(relay_id)['attachments'] == [{'name': 'ok'}]
    db.close()


# ---------------- 创建校验与环检测 ----------------

def test_create_relay_validation_errors(tmp_path):
    db = _make_db(tmp_path)
    with pytest.raises(ValueError):
        _relay(db, '', ['b'])                      # 目标会话为空
    with pytest.raises(ValueError):
        _relay(db, 'a', [])                        # 盯守列表为空
    with pytest.raises(ValueError):
        _relay(db, 'a', ['   '])                   # 清洗后盯守列表为空
    with pytest.raises(ValueError):
        _relay(db, 'a', ['b'], trigger_on='bad')   # 非法触发时机
    with pytest.raises(ValueError):
        _relay(db, 'a', ['b'], handoff_mode='bad')  # 非法交接模式
    assert db.list_thread_relays() == []
    db.close()


def test_create_relay_dedupes_watch_ids(tmp_path):
    db = _make_db(tmp_path)
    relay = _relay(db, 'tA', ['tB', ' tB ', 'tC', 'tB'], relay_id='r1')
    assert relay['watch_thread_ids'] == ['tB', 'tC']   # 保序去重
    assert relay['completed_ids'] == []
    assert relay['failed_ids'] == []
    assert relay['status'] == 'waiting'
    assert relay['trigger_on'] == 'done'
    assert relay['auto_accept_recommended'] is False
    assert relay['prompt'] == '接力提示'
    assert relay['handoff_mode'] == 'none'                 # 新库与缺省创建均仅发指令
    assert relay['id'] == 'r1'                          # 自定义主键
    assert relay['lease_until'] == 0 and relay['triggered_at'] == 0
    db.close()


def test_create_relay_handoff_modes_and_empty_fallback(tmp_path):
    """默认与空值均回退 none，显式模式完整保留历史兼容值。"""
    db = _make_db(tmp_path)
    assert _relay(db, 'tA', ['tB'])['handoff_mode'] == 'none'
    assert _relay(db, 'tA', ['tB'], handoff_mode='')['handoff_mode'] == 'none'
    assert _relay(db, 'tA', ['tB'], handoff_mode=None)['handoff_mode'] == 'none'
    assert _relay(db, 'tA', ['tB'], handoff_mode='   ')['handoff_mode'] == 'none'
    assert _relay(db, 'tA', ['tB'], handoff_mode='links')['handoff_mode'] == 'links'
    for mode in ('summary', 'diff_only', 'minimal'):
        assert _relay(db, 'tA', ['tB'], handoff_mode=mode)['handoff_mode'] == mode
    assert db.RELAY_HANDOFF_MODE_VALUES == ('none', 'links', 'summary', 'diff_only', 'minimal')
    db.close()


def test_relay_cycle_detection(tmp_path):
    db = _make_db(tmp_path)
    # 无任何规则时：直接等自己即环（A 等 A）。
    assert db.has_relay_cycle('tA', ['tA']) is True
    assert db.has_relay_cycle('tA', ['tB']) is False
    _relay(db, 'tA', ['tB'])
    # 反向等待形成两跳环。
    assert db.has_relay_cycle('tB', ['tA']) is True
    with pytest.raises(ValueError):
        _relay(db, 'tB', ['tA'])
    # 三跳链式环：t1 等 t2，t2 等 t3，再让 t3 等 t1 应被拒绝。
    _relay(db, 'tB', ['tC'])
    assert db.has_relay_cycle('tC', ['tA']) is True
    with pytest.raises(ValueError):
        _relay(db, 'tC', ['tA'])
    db.close()


def test_relay_update_watch_cycle_rejected(tmp_path):
    db = _make_db(tmp_path)
    _relay(db, 'tA', ['tB'])
    relay2 = _relay(db, 'tB', ['tC'])
    # 把 tB 规则的盯守对象改回 tA 会形成 tA→tB→tA 环，应拒绝。
    with pytest.raises(ValueError):
        db.update_thread_relay(relay2['id'], watch_thread_ids=['tA'])
    # 合法更新不受影响。
    updated = db.update_thread_relay(relay2['id'], watch_thread_ids=['tC', 'tD'])
    assert updated['watch_thread_ids'] == ['tC', 'tD']
    db.close()


# ---------------- CRUD / 过滤 / 取消 ----------------

def test_relay_get_list_filters_and_update_whitelist(tmp_path):
    db = _make_db(tmp_path)
    r1 = _relay(db, 'tA', ['tB'])
    time.sleep(0.002)
    r2 = _relay(db, 'tC', ['tB', 'tD'], trigger_on='any_end', auto_accept_recommended=True)
    assert db.get_thread_relay('missing') is None
    assert db.get_thread_relay(r1['id'])['target_thread_id'] == 'tA'
    assert [r['id'] for r in db.list_thread_relays()] == [r2['id'], r1['id']]  # 按更新时间倒序
    assert [r['id'] for r in db.list_thread_relays(status='waiting')] == [r2['id'], r1['id']]
    assert [r['id'] for r in db.list_thread_relays(target_thread_id='tA')] == [r1['id']]
    assert [r['id'] for r in db.list_thread_relays(watch_thread_id='tD')] == [r2['id']]
    assert [r['id'] for r in db.list_thread_relays(watch_thread_id='tB')] == [r2['id'], r1['id']]
    assert db.list_thread_relays(limit=1)[0]['id'] == r2['id']  # limit 截断
    # 白名单外字段（含非法列名）被忽略，不影响落库内容。
    updated = db.update_thread_relay(r1['id'], target_thread_id='X', bogus_field=1, prompt='新提示')
    assert updated['target_thread_id'] == 'tA'
    assert updated['prompt'] == '新提示'
    assert db.update_thread_relay('missing', prompt='x') is None
    db.close()


def test_relay_update_validates_enum_fields(tmp_path):
    db = _make_db(tmp_path)
    relay = _relay(db, 'tA', ['tB'])
    with pytest.raises(ValueError):
        db.update_thread_relay(relay['id'], trigger_on='bad')
    with pytest.raises(ValueError):
        db.update_thread_relay(relay['id'], handoff_mode='bad')
    with pytest.raises(ValueError):
        db.update_thread_relay(relay['id'], watch_thread_ids=[])  # 清洗后为空
    updated = db.update_thread_relay(
        relay['id'], trigger_on='any_end', handoff_mode='diff_only',
        auto_accept_recommended=True, status='blocked', last_error='上游挂了',
    )
    assert updated['trigger_on'] == 'any_end'
    assert updated['handoff_mode'] == 'diff_only'
    assert updated['auto_accept_recommended'] is True
    assert updated['status'] == 'blocked'
    assert updated['last_error'] == '上游挂了'
    db.close()


def test_relay_update_switches_none_and_links(tmp_path):
    """等待中的规则可在仅发指令与仅附链接之间切换。"""
    db = _make_db(tmp_path)
    relay = _relay(db, 'tA', ['tB'])
    assert db.update_thread_relay(relay['id'], handoff_mode='links')['handoff_mode'] == 'links'
    assert db.update_thread_relay(relay['id'], handoff_mode='none')['handoff_mode'] == 'none'
    with pytest.raises(ValueError):
        db.update_thread_relay(relay['id'], handoff_mode='bad')
    assert db.get_thread_relay(relay['id'])['handoff_mode'] == 'none'
    db.close()


def test_relay_cancel_semantics(tmp_path):
    db = _make_db(tmp_path)
    relay = _relay(db, 'tA', ['tB'])
    assert db.cancel_thread_relay('missing') is None
    cancelled = db.cancel_thread_relay(relay['id'])
    assert cancelled['status'] == 'cancelled'
    assert cancelled['lease_instance_id'] == ''
    # 已取消的规则再次取消返回 None（不可重复取消）。
    assert db.cancel_thread_relay(relay['id']) is None
    # blocked 状态允许取消。
    blocked = _relay(db, 'tC', ['tD'], trigger_on='done')
    db.record_relay_upstream_outcome('tD', 'error')
    assert db.get_thread_relay(blocked['id'])['status'] == 'blocked'
    assert db.cancel_thread_relay(blocked['id'])['status'] == 'cancelled'
    db.close()


# ---------------- 上游结果登记：Fan-in 与 trigger_on 分支 ----------------

def test_single_upstream_fan_in_done(tmp_path):
    db = _make_db(tmp_path)
    relay = _relay(db, 'tA', ['tB'])
    results = db.record_relay_upstream_outcome('tB', 'done')
    # 单路上游 done 即齐活：保持 waiting 返回，等原子领取。
    assert len(results) == 1 and results[0]['id'] == relay['id']
    assert results[0]['status'] == 'waiting'
    assert results[0]['completed_ids'] == ['tB']
    assert results[0]['failed_ids'] == []
    db.close()


def test_multi_upstream_fan_in_requires_all(tmp_path):
    db = _make_db(tmp_path)
    relay = _relay(db, 'tA', ['tB', 'tC'])
    # 仅一路完成：未齐活，不返回。
    assert db.record_relay_upstream_outcome('tB', 'done') == []
    mid = db.get_thread_relay(relay['id'])
    assert mid['status'] == 'waiting' and mid['completed_ids'] == ['tB']
    # 重复登记同一上游应幂等，不产生重复项。
    db.record_relay_upstream_outcome('tB', 'done')
    assert db.get_thread_relay(relay['id'])['completed_ids'] == ['tB']
    # 第二路完成：齐活并返回。
    results = db.record_relay_upstream_outcome('tC', 'done')
    assert [r['id'] for r in results] == [relay['id']]
    assert results[0]['completed_ids'] == ['tB', 'tC']
    db.close()


def test_trigger_on_any_end_tolerates_failure(tmp_path):
    db = _make_db(tmp_path)
    relay = _relay(db, 'tA', ['tB', 'tC'], trigger_on='any_end')
    # any_end：失败上游仅计入 failed_ids，规则不阻塞。
    assert db.record_relay_upstream_outcome('tB', 'error') == []
    failed_view = db.get_thread_relay(relay['id'])
    assert failed_view['status'] == 'waiting' and failed_view['failed_ids'] == ['tB']
    assert failed_view['last_error'] == ''
    # 最后一游结束即齐活。
    results = db.record_relay_upstream_outcome('tC', 'done')
    assert [r['id'] for r in results] == [relay['id']]
    assert results[0]['failed_ids'] == ['tB'] and results[0]['completed_ids'] == ['tC']
    db.close()


def test_trigger_on_done_blocks_on_failure(tmp_path):
    db = _make_db(tmp_path)
    relay = _relay(db, 'tA', ['tB', 'tC'], trigger_on='done')
    # done 触发：一旦出现失败上游立即 blocked 并记录 last_error。
    assert db.record_relay_upstream_outcome('tB', 'interrupted') == []
    blocked = db.get_thread_relay(relay['id'])
    assert blocked['status'] == 'blocked'
    assert 'tB' in blocked['last_error'] and blocked['failed_ids'] == ['tB']
    # blocked 规则不再参与扫描，后续上游结束不返回、状态不变。
    assert db.record_relay_upstream_outcome('tC', 'done') == []
    assert db.get_thread_relay(relay['id'])['status'] == 'blocked'
    assert db.claim_due_thread_relay(relay['id'], 'slot-a') is None  # blocked 不可领取
    # 人工复位为 waiting 后：failed_ids 仍含 tB，done 触发规则再次登记上游结果时依旧阻塞。
    reset = db.update_thread_relay(relay['id'], status='waiting')
    assert reset['status'] == 'waiting'
    assert db.record_relay_upstream_outcome('tC', 'done') == []
    reblocked = db.get_thread_relay(relay['id'])
    assert reblocked['status'] == 'blocked'
    assert reblocked['completed_ids'] == ['tC'] and reblocked['failed_ids'] == ['tB']
    # 非盯守上游的结果不影响规则。
    assert db.record_relay_upstream_outcome('tZZ', 'error') == []
    db.close()


# ---------------- 原子领取与蓝绿双槽互斥 ----------------

def test_claim_mutual_exclusion_between_slots(tmp_path):
    db = _make_db(tmp_path)
    relay = _relay(db, 'tA', ['tB'])
    # 领取前必须先齐活；旧测试直接领取未完成规则不再合法。
    db.record_relay_upstream_outcome('tB', 'done')
    now = 1_000_000.0
    first = db.claim_due_thread_relay(relay['id'], 'slot-blue', now_ts=now)
    assert first is not None and first['lease_instance_id'] == 'slot-blue'
    assert abs(first['lease_until'] - (now + 120.0)) < 1e-6
    # 租约未到期时另一槽领取失败（双槽互斥）。
    assert db.claim_due_thread_relay(relay['id'], 'slot-green', now_ts=now) is None
    # 同一实例在租约未到期时也不得再次抢占，否则异步入队窗口会重复触发。
    assert db.claim_due_thread_relay(relay['id'], 'slot-blue', now_ts=now + 10) is None
    unchanged = db.get_thread_relay(relay['id'])
    assert unchanged['lease_instance_id'] == 'slot-blue'
    assert unchanged['lease_until'] == first['lease_until']
    # 租约到期后另一槽可抢占。
    stolen = db.claim_due_thread_relay(relay['id'], 'slot-green', now_ts=now + 500)
    assert stolen is not None and stolen['lease_instance_id'] == 'slot-green'
    # 非 waiting 状态与未知 ID 均不可领取。
    db.update_thread_relay(relay['id'], status='triggered')
    assert db.claim_due_thread_relay(relay['id'], 'slot-blue', now_ts=now + 600) is None
    assert db.claim_due_thread_relay('missing', 'slot-blue', now_ts=now + 600) is None
    db.close()


# ---------------- 幂等冷启：重启后状态延续且重复事件无副作用 ----------------

def test_idempotent_cold_restart(tmp_path):
    db1 = _make_db(tmp_path)
    relay = _relay(db1, 'tA', ['tB', 'tC'], trigger_on='any_end', auto_accept_recommended=True)
    assert db1.record_relay_upstream_outcome('tB', 'done') == []
    db1.close()
    # 重启新实例：进度已持久化。
    db2 = HubDatabase(tmp_path / 'relay_remind.db')
    persisted = db2.get_thread_relay(relay['id'])
    assert persisted['completed_ids'] == ['tB'] and persisted['status'] == 'waiting'
    # 冷启后重复消费同一事件仍幂等。
    assert db2.record_relay_upstream_outcome('tB', 'done') == []
    assert db2.get_thread_relay(relay['id'])['completed_ids'] == ['tB']
    # 补齐最后一游：齐活返回并保持 waiting，可被原子领取。
    results = db2.record_relay_upstream_outcome('tC', 'done')
    assert [r['id'] for r in results] == [relay['id']]
    claimed = db2.claim_due_thread_relay(relay['id'], 'slot-blue')
    assert claimed is not None and claimed['status'] == 'waiting'
    assert claimed['lease_instance_id'] == 'slot-blue'
    db2.close()


# ---------------- 侧栏徽标汇总与自动接受集合 ----------------

def test_list_waiting_relay_summary_map(tmp_path):
    db = _make_db(tmp_path)
    old = _relay(db, 'tA', ['tB'], prompt='旧' * 90)
    time.sleep(0.002)
    new = _relay(db, 'tA', ['tC'], auto_accept_recommended=True, prompt='新' * 90)
    _relay(db, 'tE', ['tF'], trigger_on='done')
    db.record_relay_upstream_outcome('tF', 'error')  # tE 规则转 blocked
    summary = db.list_waiting_relay_summary_map()
    # 每个目标仅保留最新一条规则；blocked 也纳入汇总。
    assert set(summary) == {'tA', 'tE'}
    assert summary['tA']['relay_id'] == new['id']
    assert summary['tA']['watch_thread_ids'] == ['tC']
    assert summary['tA']['completed_ids'] == [] and summary['tA']['failed_ids'] == []
    assert summary['tA']['trigger_on'] == 'done'
    assert summary['tA']['auto_accept_recommended'] is True
    assert summary['tA']['status'] == 'waiting'
    assert len(summary['tA']['prompt_preview']) == 80  # 超长提示截断
    assert summary['tE']['status'] == 'blocked'
    assert summary['tE']['failed_ids'] == ['tF']
    # 已取消规则不进入汇总。
    db.cancel_thread_relay(new['id'])
    time.sleep(0.002)
    _relay(db, 'tA', ['tD'])
    summary2 = db.list_waiting_relay_summary_map()
    assert summary2['tA']['watch_thread_ids'] == ['tD']
    db.close()


def test_list_watched_auto_accept_thread_ids(tmp_path):
    db = _make_db(tmp_path)
    r1 = _relay(db, 'tA', ['tB', 'tC'], auto_accept_recommended=True)
    _relay(db, 'tD', ['tE'], auto_accept_recommended=False)   # 未开自动接受
    auto_blocked = _relay(db, 'tF', ['tG'], auto_accept_recommended=True)
    db.record_relay_upstream_outcome('tG', 'error')           # blocked 后不再计入
    assert db.list_watched_auto_accept_thread_ids() == {'tB', 'tC'}
    db.cancel_thread_relay(r1['id'])
    assert db.list_watched_auto_accept_thread_ids() == set()  # 取消后为空
    db.close()


# ---------------- 长任务精细提醒 ----------------

def test_thread_reminder_upsert_and_consume(tmp_path):
    db = _make_db(tmp_path)
    tid = 'rem-1'
    assert db.get_thread_reminder(tid) is None
    # 首次仅设置部分字段：其余字段落默认值。
    saved = db.set_thread_reminder(tid, push_when_done=True)
    assert saved['push_when_done'] is True
    assert saved['long_task_threshold_min'] == 0 and saved['question_timeout_min'] == 0
    # 再次设置未提及字段保持原值。
    saved2 = db.set_thread_reminder(tid, long_task_threshold_min=15, question_timeout_min=3)
    assert saved2['push_when_done'] is True
    assert saved2['long_task_threshold_min'] == 15 and saved2['question_timeout_min'] == 3
    # 非整数阈值被拒绝；负数被钳制为 0。
    with pytest.raises(ValueError):
        db.set_thread_reminder(tid, long_task_threshold_min='abc')
    assert db.set_thread_reminder(tid, question_timeout_min=-5)['question_timeout_min'] == 0
    with pytest.raises(ValueError):
        db.set_thread_reminder('', push_when_done=True)
    # 列表与过滤。
    other = db.set_thread_reminder('rem-2', push_when_done=False, long_task_threshold_min=30)
    assert other['push_when_done'] is False
    assert {r['thread_id'] for r in db.list_thread_reminders()} == {tid, 'rem-2'}
    assert [r['thread_id'] for r in db.list_thread_reminders(push_when_done_only=True)] == [tid]
    # 单次消费：首次 True 并归零，二次 False。
    assert db.consume_thread_push_when_done(tid) is True
    assert db.get_thread_reminder(tid)['push_when_done'] is False
    assert db.consume_thread_push_when_done(tid) is False
    assert db.consume_thread_push_when_done('missing') is False
    db.close()


def test_thread_reminder_notified_watermarks(tmp_path):
    db = _make_db(tmp_path)
    # 配置行不存在时也可直接记水位（自动落默认行）。
    db.mark_thread_reminder_notified('rem-x', long_msg_id=42, question_key='q1')
    row = db.get_thread_reminder('rem-x')
    assert row['last_long_notified_msg_id'] == 42
    assert row['last_question_notified_key'] == 'q1'
    assert row['push_when_done'] is False
    # 单独更新某一水位不影响另一水位。
    db.mark_thread_reminder_notified('rem-x', question_key='q2')
    row2 = db.get_thread_reminder('rem-x')
    assert row2['last_long_notified_msg_id'] == 42
    assert row2['last_question_notified_key'] == 'q2'
    db.mark_thread_reminder_notified('rem-x', long_msg_id=99)
    row3 = db.get_thread_reminder('rem-x')
    assert row3['last_long_notified_msg_id'] == 99
    assert row3['last_question_notified_key'] == 'q2'
    db.close()


# ---------------- 列表首句工作摘要（first_user_head） ----------------

def test_first_user_head_three_states(tmp_path):
    """列表查询零模型开销输出首句需求摘要：有用户首句 / 无消息 / 仅助手消息三态。"""
    db = _make_db(tmp_path)
    no_msg = db.create_thread(title='无消息会话')['id']
    only_assistant = db.create_thread(title='仅助手会话')['id']
    db.add_message(only_assistant, 'assistant', '助手先开口，不算用户首句')
    with_user = db.create_thread(title='有用户首句会话')['id']
    db.add_message(with_user, 'assistant', '早前的助手消息不参与摘要')
    db.add_message(with_user, 'user', '  # 修复登录超时\n\n请排查会话保持逻辑  ')
    db.add_message(with_user, 'user', '第二条用户消息不参与')
    long_user = db.create_thread(title='超长首句会话')['id']
    db.add_message(long_user, 'user', '长' * 300)
    threads = {t['id']: t for t in db.list_threads_with_last_messages(limit=100)[0]}
    # 三态：无消息 / 仅助手消息 → 空串；有用户首句 → 折叠空白并去装饰前缀。
    assert threads[no_msg]['first_user_head'] == ''
    assert threads[only_assistant]['first_user_head'] == ''
    assert threads[with_user]['first_user_head'] == '修复登录超时 请排查会话保持逻辑'
    # 超长截断 150 字并附省略号。
    assert threads[long_user]['first_user_head'] == '长' * 150 + '…'
    # 状态与耗时字段照常保留。
    assert 'last_status' in threads[long_user] and 'last_duration_ms' in threads[long_user]
    db.close()


# ---------------- 会话删除联动清理 ----------------

def test_delete_thread_cleans_waiting_relay_and_reminder(tmp_path):
    db = _make_db(tmp_path)
    target = db.create_thread(title='目标会话')['id']
    watched = db.create_thread(title='上游会话')['id']
    other = db.create_thread(title='无关会话')['id']
    dying_relay = _relay(db, target, [watched])
    db.set_thread_reminder(target, push_when_done=True)
    # 目标会话为 blocked 的接力不在清理范围（仅清 waiting）。
    blocked_relay = _relay(db, target, ['tW2'], trigger_on='done')
    db.record_relay_upstream_outcome('tW2', 'error')
    # 其他会话盯守 target 的接力不清理（仅清 target_thread_id 指向的规则）。
    surviving = _relay(db, other, [target])
    assert db.delete_thread(target) is True
    assert db.get_thread_relay(dying_relay['id']) is None       # waiting 接力已清
    assert db.get_thread_relay(blocked_relay['id']) is not None  # blocked 接力保留
    assert db.get_thread_relay(surviving['id']) is not None      # 他会话的接力保留
    assert db.get_thread_reminder(target) is None                # 提醒配置已清
    assert db.get_thread_reminder(other) is None                 # 未配置的会话本就无行
    db.close()


def test_delete_thread_without_relay_rows(tmp_path):
    db = _make_db(tmp_path)
    tid = db.create_thread(title='普通会话')['id']
    # 无接力/提醒数据时删除仍正常，不破坏既有删除逻辑。
    assert db.delete_thread(tid) is True
    assert db.get_thread_reminder(tid) is None
    assert db.list_thread_relays() == []
    db.close()


# ---------------- 上游续聊回退与领取实时状态护栏 ----------------

def test_reset_upstream_progress_rolls_back_and_invalidates_target(tmp_path):
    db = _make_db(tmp_path)
    target = db.create_thread(title='目标')['id']
    relay = _relay(db, target, ['up', 'other'])
    db.record_relay_upstream_outcome('up', 'done')
    before_rev = db.thread_revision(target)
    affected = db.reset_relay_upstream_progress('up')
    assert [item['id'] for item in affected] == [relay['id']]
    fresh = affected[0]
    assert fresh['status'] == 'waiting' and fresh['completed_ids'] == []
    assert fresh['failed_ids'] == [] and fresh['last_error'] == ''
    assert db.thread_revision(target) != before_rev
    # 未登记的重复回退不写库、不返回假变化。
    assert db.reset_relay_upstream_progress('up') == []


def test_blocked_upstream_reset_restores_waiting_only_when_last_failure_clears(tmp_path):
    db = _make_db(tmp_path)
    single = _relay(db, 't1', ['up'])
    db.record_relay_upstream_outcome('up', 'error')
    db.update_thread_relay(single['id'], lease_instance_id='old', lease_until=9999999999)
    restored = db.reset_relay_upstream_progress('up')[0]
    assert restored['status'] == 'waiting' and restored['failed_ids'] == []
    assert restored['last_error'] == '' and restored['lease_instance_id'] == ''
    assert restored['lease_until'] == 0

    multi = _relay(db, 't2', ['up', 'other'])
    db.record_relay_upstream_outcome('up', 'error')
    db.record_relay_upstream_outcome('other', 'error')
    still_blocked = db.reset_relay_upstream_progress('up')[0]
    assert still_blocked['id'] == multi['id'] and still_blocked['status'] == 'blocked'
    assert still_blocked['failed_ids'] == ['other']


def test_outcome_buckets_stay_exclusive_and_blocked_success_can_trigger(tmp_path):
    db = _make_db(tmp_path)
    relay = _relay(db, 'target', ['up'])
    assert db.record_relay_upstream_outcome('up', 'error') == []
    assert db.get_thread_relay(relay['id'])['failed_ids'] == ['up']
    results = db.record_relay_upstream_outcome('up', 'done')
    assert len(results) == 1
    assert results[0]['completed_ids'] == ['up'] and results[0]['failed_ids'] == []
    assert results[0]['status'] == 'waiting' and results[0]['last_error'] == ''
    assert db.claim_due_thread_relay(relay['id'], 'slot-a') is not None

    reverse = _relay(db, 'target2', ['up2'])
    db.record_relay_upstream_outcome('up2', 'done')
    assert db.record_relay_upstream_outcome('up2', 'error') == []
    assert db.get_thread_relay(reverse['id'])['completed_ids'] == []
    assert db.get_thread_relay(reverse['id'])['failed_ids'] == ['up2']


def test_claim_rejects_unready_and_running_upstreams(tmp_path):
    db = _make_db(tmp_path)
    relay = _relay(db, 'target', ['up'])
    assert db.claim_due_thread_relay(relay['id'], 'slot') is None
    db.record_relay_upstream_outcome('up', 'done')
    up = db.create_thread(title='运行上游')['id']
    db.update_thread_relay(relay['id'], watch_thread_ids=[up, 'late'])
    db.record_relay_upstream_outcome('late', 'done')
    db.set_thread_run_state(up, last_status='running')
    assert db.claim_due_thread_relay(relay['id'], 'slot') is None
    db.set_thread_run_state(up, last_status='done')
    db.record_relay_upstream_outcome(up, 'done')
    db.upsert_run_lease(up)
    assert db.claim_due_thread_relay(relay['id'], 'slot') is None
    db.delete_run_lease(up)
    assert db.claim_due_thread_relay(relay['id'], 'slot') is not None
