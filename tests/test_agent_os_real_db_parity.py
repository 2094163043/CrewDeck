# -*- coding: utf-8 -*-
"""四大引擎 × 真实 HubDatabase 零适配端到端验收测试。

不使用任何适配器/假桩 DB：memory_core / action_gate / spaces_core /
event_connectors 直接挂在真实 HubDatabase（tmp_path SQLite）与真实
ConnectorVault（tmp_path JSON）上跑通完整闭环：

- memory_core：显式记忆捕获（workspace/space/global 三作用域）+ 上下文记忆块
  构建（作用域过滤 / 置信检索 / touch 命中统计 / 指纹稳定）+ 相似内容去重；
- action_gate：审批创建（payload 落库脱敏）+ 短码批准受控执行（成功/失败
  双路径）+ 重复批准防重放 + 拒绝 + pending 计数；
- spaces_core：一句话目标建空间（含监控卡）+ 会话绑定 + 清单勾选 +
  监控卡原位刷新 + 聚合详情 + 会话上下文前缀；
- event_connectors：事件触发器真实 claim/update/release 轮询 + Space 监控卡
  刷新 + webhook HMAC 验签 + 立即测试 + 审批后代发邮件完整链路。

全程零外网请求：web_watch 用注入 fetcher、代发邮件用 monkeypatch 的 httpx.post。
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json

from modules.action_gate import ActionGateManager, MASKED_VALUE
from modules.connector_vault import ConnectorVault
from modules.db import HubDatabase
from modules.event_connectors import EventTriggerManager
from modules.memory_core import (
    build_memory_context_block,
    capture_explicit_memories,
)
from modules.spaces_core import SpacesManager

# 注入式盯守页面内容：两轮 tick 分别命中基线与变化。
PAGE_V1 = '<html><body><p>状态：正常</p></body></html>'
PAGE_V2 = '<html><body><p>状态：告警 CPU 92%</p></body></html>'


class _FakePushHub:
    """推送中心桩：仅记录通知调用，供断言分发路径。"""

    def __init__(self):
        self.events = []

    def notify_task_event(self, **kwargs):
        self.events.append(kwargs)
        return True


# ---------------------------------------------------------------------------
# memory_core × 真实库
# ---------------------------------------------------------------------------

def test_memory_core_zero_adapter_on_real_db(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    # 显式记忆捕获：workspace / space / global 三种作用域全部落库。
    res_ws = capture_explicit_memories(
        db, '记住：以后都先跑单测再改配置', thread_id='t-1', workspace_dir='/w1')
    res_sp = capture_explicit_memories(db, '记住：回复要简短直接', space_id='sp-mem')
    res_g = capture_explicit_memories(db, '记住：我的名字叫小明')
    assert len(res_ws) == 1 and res_ws[0]['action'] == 'created'
    assert len(res_sp) == 1 and len(res_g) == 1
    # 真实库行只有 scope_id 列：作用域归属正确折叠。
    rows = db.list_user_memories()
    by_scope = {r['scope']: r for r in rows}
    assert by_scope['workspace']['scope_id'] == '/w1'
    assert by_scope['space']['scope_id'] == 'sp-mem'
    assert by_scope['global']['scope_id'] == ''
    # enabled_only 兼容参数：True 等价 enabled=True，False 不过滤。
    assert db.list_user_memories(enabled_only=True)
    assert len(db.list_user_memories(enabled_only=False)) == 3
    # query 模糊过滤。
    hits = db.list_user_memories(query='单测')
    assert len(hits) == 1 and '单测' in hits[0]['content']
    # 上下文记忆块：workspace 作用域过滤 + 关键词检索。
    block_ws, fp_ws = build_memory_context_block(db, '单测', workspace_dir='/w1')
    assert '先跑单测' in block_ws
    assert '回复要简短' not in block_ws  # space 作用域记忆不可见
    # space 作用域：匹配时可见，不匹配时该 space 记忆不可见（global 仍可见）。
    block_sp, _ = build_memory_context_block(db, '回复', space_id='sp-mem')
    assert '回复要简短' in block_sp
    block_other, _ = build_memory_context_block(db, '回复', space_id='sp-other')
    assert '回复要简短' not in block_other
    # global 记忆任何作用域都可见。
    block_g, _ = build_memory_context_block(db, '名字')
    assert '我的名字叫小明' in block_g
    # 指纹稳定可复现。
    block_ws2, fp_ws2 = build_memory_context_block(db, '单测', workspace_dir='/w1')
    assert fp_ws == fp_ws2 and block_ws == block_ws2
    # touch=True 更新真实库命中统计（use_count）。
    _, _ = build_memory_context_block(db, '单测', workspace_dir='/w1', touch=True)
    row = db.get_user_memory(res_ws[0]['id'])
    assert row['use_count'] >= 1 and row['last_used_at'] > 0
    # 相似内容去重：更新既有记忆而非新建。
    res_dup = capture_explicit_memories(
        db, '记住：以后都先跑单测再改配置哦', workspace_dir='/w1')
    assert len(res_dup) == 1 and res_dup[0]['action'] == 'updated'
    ws_rows = db.list_user_memories(scope='workspace', scope_id='/w1')
    assert len(ws_rows) == 1
    db.close()


# ---------------------------------------------------------------------------
# action_gate × 真实库
# ---------------------------------------------------------------------------

def test_action_gate_zero_adapter_on_real_db(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    gate = ActionGateManager(db, broadcast_fn=lambda event: None)
    calls = []
    gate.register_executor('send_email', lambda p: calls.append(p) or {'sent': True})
    # 创建审批单：payload 落库前脱敏，真实库持久化 pending 状态。
    rec = gate.request_approval(
        'send_email', '发送周报',
        payload={'to': 'boss@x.com', 'password': 'plain-pw'}, space_id='sp-gate')
    assert rec['status'] == 'pending'
    assert rec['payload']['password'] == MASKED_VALUE
    assert rec['short_code']
    assert db.count_pending_action_approvals(space_id='sp-gate') == 1
    # 用短码批准：受控执行器收到脱敏 payload，真实库落 executed 状态。
    result = gate.approve(rec['short_code'], channel='web', note='ok')
    assert result['ok'] is True and result['already_decided'] is False
    assert result['status'] == 'executed'
    assert calls == [{'to': 'boss@x.com', 'password': MASKED_VALUE}]
    stored = db.get_action_approval(rec['id'])
    assert stored['status'] == 'executed'
    assert stored['executed_at'] > 0
    assert 'sent' in stored['result_summary']
    # 防重放：重复批准（短码/ID 等价）绝不二次触发执行器。
    again = gate.approve(rec['short_code'])
    assert again['already_decided'] is True and again['executed'] is False
    assert len(calls) == 1
    # 执行失败路径：执行器抛错 → 真实库落 failed 状态与摘要。
    def boom(payload):
        raise ValueError('smtp down')

    gate.register_executor('send_email', boom)
    rec2 = gate.request_approval('send_email', '失败路径', payload={'to': 'x@y.z'})
    r2 = gate.approve(rec2['id'])
    assert r2['status'] == 'failed'
    stored2 = db.get_action_approval(rec2['id'])
    assert stored2['status'] == 'failed'
    assert 'smtp down' in stored2['result_summary']
    # 拒绝流程 + pending 计数归零。
    rec3 = gate.request_approval(
        'webhook_write', '写外链', payload={'url': 'https://x'}, space_id='sp-gate')
    r3 = gate.reject(rec3['short_code'], channel='im', note='先不要')
    assert r3['status'] == 'rejected'
    assert db.get_action_approval(rec3['id'])['status'] == 'rejected'
    assert db.count_pending_action_approvals(space_id='sp-gate') == 0
    db.close()


# ---------------------------------------------------------------------------
# spaces_core × 真实库
# ---------------------------------------------------------------------------

def test_spaces_core_zero_adapter_on_real_db(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    spaces = SpacesManager(db)
    # 目标命中监控关键词 → 第三张初始卡为 web_watch 监控卡。
    space = spaces.create_space_from_goal('竞品雷达', '监控竞品价格变化')
    cards = db.list_space_cards(space['id'])
    assert {c['card_type'] for c in cards} == {'status', 'checklist', 'web_watch'}
    # 清单勾选：真实库 JSON 往返后结构保持。
    checklist = next(c for c in cards if c['card_type'] == 'checklist')
    item_id = checklist['data']['items'][0]['id']
    updated = spaces.toggle_checklist_item(checklist['id'], item_id, True)
    assert updated['data']['items'][0]['done'] is True
    assert updated['data']['items'][1]['done'] is False
    # 监控卡：首次新建 + 二次原位刷新（不新增卡片）。
    card1 = spaces.update_or_upsert_watch_card(
        space['id'], 'trig-p', '价格监控',
        {'url': 'https://p.com', 'status': '初查', 'excerpt': '降了 5%'})
    assert card1['refresh_source'] == 'trigger' and card1['refresh_ref_id'] == 'trig-p'
    card2 = spaces.update_or_upsert_watch_card(
        space['id'], 'trig-p', '价格监控', {'status': '再查'})
    assert card2['id'] == card1['id']
    assert card2['data']['status'] == '再查'
    # 会话绑定 + 聚合详情全部来自真实库。
    thread = db.create_thread('空间内会话')
    assert db.bind_thread_to_space(space['id'], thread['id']) is True
    db.create_user_memory('空间记忆验证', scope='space', scope_id=space['id'])
    detail = spaces.get_space_detail(space['id'])
    assert detail['space']['id'] == space['id']
    assert len(detail['cards']) == 4
    assert detail['threads'][0]['title'] == '空间内会话'
    assert len(detail['memories']) == 1
    assert detail['pending_approvals'] == 0
    # 会话上下文前缀：绑定关系来自真实 space_threads 表。
    prefix = spaces.build_space_context_prefix(thread['id'])
    assert '竞品雷达' in prefix and '监控竞品价格变化' in prefix
    assert len(prefix) <= 600
    loose = db.create_thread('无空间会话')
    assert spaces.build_space_context_prefix(loose['id']) == ''
    db.close()


# ---------------------------------------------------------------------------
# event_connectors × 真实库（tick 轮询闭环 + webhook + 立即测试）
# ---------------------------------------------------------------------------

def test_event_connectors_zero_adapter_on_real_db(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    vault = ConnectorVault(tmp_path / 'vault.json')
    spaces = SpacesManager(db)
    space = spaces.create_space_from_goal('页面盯守', '监控页面变化')
    sid = space['id']
    trig = db.create_event_trigger(
        '页面盯守', 'web_watch', space_id=sid,
        config={'url': 'https://example.com/page'})
    contents = [PAGE_V1, PAGE_V2]
    push = _FakePushHub()

    def fetcher(url):
        # 两轮分别返回 v1 / v2，之后稳定在 v2，保证测试可重复触发。
        return contents.pop(0) if contents else PAGE_V2

    manager = EventTriggerManager(
        db, vault, slot='single', instance_id='parity-node',
        runtime_dir=tmp_path, fetcher=fetcher, spaces_core=spaces, push_hub=push)
    # 第一轮 tick：真实 claim 领取 → 基线记录 → 状态回写 → 释放租约。
    assert asyncio.run(manager.tick()) == 1
    fresh = db.get_event_trigger(trig['id'])
    assert fresh['state'].get('digest')
    assert fresh['lease_owner'] == '' and fresh['lease_until'] == 0
    assert fresh['last_status'] == 'ok'
    runs = db.list_event_runs(trigger_id=trig['id'])
    assert [r['status'] for r in runs] == ['ok']
    # 第二轮 tick：页面变化 → triggered 运行记录 + 监控卡刷新 + 收口 done。
    assert asyncio.run(manager.tick()) == 1
    fresh2 = db.get_event_trigger(trig['id'])
    assert fresh2['last_status'] == 'triggered'
    runs2 = db.list_event_runs(trigger_id=trig['id'])
    assert [r['status'] for r in runs2] == ['done', 'ok']
    assert '告警' in runs2[0]['event_summary']
    watch_cards = [c for c in db.list_space_cards(sid)
                   if c.get('refresh_ref_id') == trig['id']]
    assert len(watch_cards) == 1
    assert watch_cards[0]['card_type'] == 'web_watch'
    assert '告警' in watch_cards[0]['data'].get('excerpt', '')
    # webhook：HMAC 验签通过 → 运行记录 + 经 push_hub 分发。
    hook = db.create_event_trigger(
        '外部回调', 'webhook', config={'credential_ref': 'webhook:wh-parity'})
    vault.set_secret('webhook:wh-parity',
                     {'kind': 'webhook', 'webhook_secret': 'hook-secret'})
    body = json.dumps({'title': '新事件'}, ensure_ascii=False).encode('utf-8')
    sig = 'sha256=' + hmac.new(b'hook-secret', body, hashlib.sha256).hexdigest()
    hook_result = asyncio.run(manager.handle_webhook(
        hook['id'], body, {'X-Hub-Signature-256': sig}))
    assert hook_result['ok'] is True and hook_result['run_id']
    hook_runs = db.list_event_runs(trigger_id=hook['id'])
    assert hook_runs[0]['status'] == 'ok'
    assert '新事件' in hook_runs[0]['event_summary']
    assert len(push.events) == 1  # 无空间归属时经 push_hub 分发
    # 错误签名被拒并落 rejected 运行记录。
    bad = asyncio.run(manager.handle_webhook(
        hook['id'], body, {'X-Hub-Signature-256': 'sha256=' + '0' * 64}))
    assert bad['ok'] is False
    assert any(r['status'] == 'rejected'
               for r in db.list_event_runs(trigger_id=hook['id']))
    # 立即测试：webhook 自检通过；web_watch dry_run 不落运行记录。
    now_hook = asyncio.run(manager.run_trigger_now(hook['id']))
    assert now_hook['ok'] is True
    runs_before = len(db.list_event_runs(trigger_id=trig['id']))
    now_watch = asyncio.run(manager.run_trigger_now(trig['id'], dry_run=True))
    assert now_watch['ok'] is True and now_watch['dry_run'] is True
    assert len(db.list_event_runs(trigger_id=trig['id'])) == runs_before
    db.close()


# ---------------------------------------------------------------------------
# 审批后代发邮件完整链路（真实闸门 + 真实库 + 隔离凭据库）
# ---------------------------------------------------------------------------

def test_approval_email_flow_zero_adapter_on_real_db(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'hub.db')
    vault = ConnectorVault(tmp_path / 'vault.json')
    vault.set_secret('resend:parity', {
        'kind': 'resend', 'api_key': 're_parity_key_123456',
        'from_address': 'noreply@example.com'})
    gate = ActionGateManager(db, broadcast_fn=lambda event: None)
    # 引擎挂接真实闸门：闸门不收 vault 关键字 → 退化为闭包绑定后注册。
    manager = EventTriggerManager(db, vault, slot='single', action_gate=gate)
    # 离线注入：替换 httpx.post，捕获 Resend 请求。
    sent = []

    def fake_post(url, json=None, headers=None):
        sent.append({'url': url, 'json': json, 'headers': headers})
        return type('Resp', (), {'status_code': 200})()

    monkeypatch.setattr('httpx.post', fake_post)
    # 创建审批单 → 批准 → 受控执行器按 credential_ref 从隔离库取凭据代发。
    rec = gate.request_approval(
        'send_email', '审批后代发周报',
        payload={'credential_ref': 'resend:parity', 'to': 'boss@x.com',
                 'subject': '周报', 'body': '本周进展如下'})
    assert rec['status'] == 'pending'
    result = gate.approve(rec['short_code'], channel='web', note='ok')
    assert result['ok'] is True and result['status'] == 'executed'
    assert len(sent) == 1
    assert sent[0]['json']['to'] == ['boss@x.com']
    assert sent[0]['json']['subject'] == '周报'
    assert sent[0]['headers']['Authorization'].startswith('Bearer re_parity_key_123456')
    stored = db.get_action_approval(rec['id'])
    assert stored['status'] == 'executed'
    assert stored['executed_at'] > 0
    assert 'resend' in stored['result_summary']
    db.close()
