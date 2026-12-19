"""动作审批闸门（action_gate）与动态项目空间（spaces_core）单测。

覆盖：
- 审批 payload 脱敏（敏感字段掩码、超长截断、结构收敛）；
- 高危策略判定（只读放行、危险命令升格 critical、写操作硬挂起）；
- 原子审批防重放（重复批准不二次执行）；
- 批准后受控执行的成功/失败态与执行器未注册态；
- IM 审批指令解析（/approve、/reject、批准、拒绝）；
- Space 一句话目标自动生成初始卡片、清单勾选、聚合详情、上下文前缀；
- 基于 tmp_path 真实 SQLite（HubDatabase）的端到端集成测试：
  Spaces + ActionGate + Memory + EventTrigger 在真实库上全部跑通。
"""
import asyncio
import time

import pytest

from modules.action_gate import (
    ActionGateManager,
    MASKED_VALUE,
    evaluate_action_policy,
    sanitize_action_payload,
)
from modules.db import HubDatabase
from modules.spaces_core import (
    ALLOWED_CARD_TYPES,
    SpacesManager,
    normalize_card_data,
)


# ---------------------------------------------------------------------------
# 假 DB 桩：审批闸门契约
# ---------------------------------------------------------------------------
class FakeApprovalDB:
    """内存版审批契约桩：实现 action_gate 依赖的四个 db 方法。"""

    def __init__(self):
        self.records = {}        # id -> 审批单
        self.code_index = {}     # code -> id
        self._seq = 0
        # 时间基准与真实时钟一致，便于模拟“审批单过期”。
        self.now = time.time()
        self.expire_calls = 0

    def create_action_approval(self, action_type, *, title, summary='',
                               payload=None, risk_level='medium',
                               source_kind='chat', thread_id='',
                               space_id='', expires_at=0.0):
        self._seq += 1
        rec_id = f'ap-{self._seq}'
        code = f'A{100 + self._seq}'
        rec = {
            'id': rec_id, 'code': code, 'action_type': action_type,
            'title': title, 'summary': summary, 'payload': payload,
            'risk_level': risk_level, 'source_kind': source_kind,
            'thread_id': thread_id, 'space_id': space_id,
            'status': 'pending', 'channel': '', 'note': '',
            'result_summary': '', 'expires_at': expires_at,
            'created_at': self.now,
        }
        self.records[rec_id] = rec
        self.code_index[code] = rec_id
        return dict(rec)

    def _resolve(self, id_or_code):
        rec_id = self.code_index.get(id_or_code, id_or_code)
        return self.records.get(rec_id)

    def decide_action_approval(self, id_or_code, *, status, channel='', note=''):
        rec = self._resolve(id_or_code)
        if rec is None:
            return None
        if rec['status'] != 'pending':
            # 非本次变更：返回现状，changed=False（防重放语义）。
            return {'changed': False, 'approval': dict(rec)}
        rec['status'] = status
        rec['channel'] = channel
        rec['note'] = note
        rec['decided_at'] = self.now
        return {'changed': True, 'approval': dict(rec)}

    def mark_action_approval_executed(self, approval_id, *, status,
                                      result_summary=''):
        rec = self.records[approval_id]
        rec['status'] = status
        rec['result_summary'] = result_summary
        return dict(rec)

    def expire_stale_action_approvals(self, now_ts=None):
        self.expire_calls += 1
        now = self.now if now_ts is None else now_ts
        count = 0
        for rec in self.records.values():
            if rec['status'] == 'pending' and rec['expires_at'] < now:
                rec['status'] = 'expired'
                count += 1
        return count


# ---------------------------------------------------------------------------
# 假 DB 桩：动态项目空间契约
# ---------------------------------------------------------------------------
class FakeSpacesDB:
    """内存版空间契约桩：实现 spaces_core 依赖的 db 方法。"""

    def __init__(self):
        self.spaces = {}
        self.cards = {}          # card_id -> card
        self.threads = {}        # thread_id -> thread
        self.memories = []
        self.triggers = []
        self.pending_approvals = 0
        self._seq = 0

    # -- 空间与卡片 -----------------------------------------------------
    def create_space(self, *, name, goal, icon, color_token, description,
                     workspace_dir, default_engine, default_model):
        self._seq += 1
        space = {
            'id': f'sp-{self._seq}', 'name': name, 'goal': goal,
            'icon': icon, 'color_token': color_token,
            'description': description, 'workspace_dir': workspace_dir,
            'default_engine': default_engine, 'default_model': default_model,
        }
        self.spaces[space['id']] = space
        return dict(space)

    def get_space(self, space_id):
        space = self.spaces.get(space_id)
        return dict(space) if space else None

    def list_spaces(self, *, include_archived=False, limit=500):
        return [dict(s) for s in self.spaces.values()]

    # 与真实 db.create_space_card 契约一致：title 位置参数 + 关键字白名单。
    def create_space_card(self, space_id, title, *, card_type='status',
                          subtitle='', data=None, refresh_source='manual',
                          refresh_ref_id='', sort_order=0, pinned=False,
                          card_id=None):
        self._seq += 1
        card = {
            'id': card_id or f'card-{self._seq}', 'space_id': space_id,
            'card_type': card_type, 'title': title, 'subtitle': subtitle,
            'data': data if isinstance(data, dict) else {},
            'refresh_source': refresh_source,
            'refresh_ref_id': refresh_ref_id,
            'pinned': pinned, 'sort_order': sort_order,
        }
        self.cards[card['id']] = card
        return dict(card)

    def list_space_cards(self, space_id):
        cards = [c for c in self.cards.values() if c['space_id'] == space_id]
        return [dict(c) for c in sorted(cards, key=lambda c: c['sort_order'])]

    def get_space_card(self, card_id):
        card = self.cards.get(card_id)
        return dict(card) if card else None

    # 与真实 db.update_space_card 契约一致：白名单字段 + None 值跳过。
    def update_space_card(self, card_id, **fields):
        card = self.cards.get(card_id)
        if card is None:
            return None
        allowed = {'title', 'subtitle', 'data', 'refresh_source',
                   'refresh_ref_id', 'sort_order', 'pinned',
                   'last_refreshed_at'}
        for key, value in fields.items():
            if key in allowed and value is not None:
                card[key] = value
        return dict(card)

    # -- 会话与聚合 -----------------------------------------------------
    def list_space_thread_ids(self, space_id):
        return [tid for tid, t in self.threads.items()
                if t.get('space_id') == space_id]

    def list_thread_space_ids(self, thread_id):
        # 真实库中绑定关系在 space_threads 表；桩内以 thread.space_id 模拟。
        thread = self.threads.get(thread_id)
        return [thread['space_id']] if thread and thread.get('space_id') else []

    def get_thread(self, thread_id):
        thread = self.threads.get(thread_id)
        return dict(thread) if thread else None

    def list_user_memories(self, *, scope, scope_id):
        return [m for m in self.memories
                if m.get('scope') == scope and m.get('scope_id') == scope_id]

    def list_event_triggers(self, *, space_id=None):
        return [t for t in self.triggers if t.get('space_id') == space_id]

    def count_pending_action_approvals(self, *, space_id=None):
        return self.pending_approvals


# ---------------------------------------------------------------------------
# sanitize_action_payload 脱敏
# ---------------------------------------------------------------------------
class TestSanitizeActionPayload:
    def test_masks_sensitive_keys(self):
        payload = {
            'password': 'p@ss',
            'api_key': 'sk-123',
            'Authorization': 'Bearer x',
            'session-token': 'abc',
            'cookie': 'sid=1',
            'normal': 'ok',
        }
        safe = sanitize_action_payload(payload)
        for key in ('password', 'api_key', 'Authorization',
                    'session-token', 'cookie'):
            assert safe[key] == MASKED_VALUE
        assert safe['normal'] == 'ok'

    def test_masks_nested_and_truncates_long_values(self):
        payload = {
            'db': {'secret': 'top', 'host': 'h' * 800},
            'list': [{'token': 't'}, 'plain'],
        }
        safe = sanitize_action_payload(payload)
        assert safe['db']['secret'] == MASKED_VALUE
        # 超长字符串被截断且带标注，不保留原文。
        assert len(safe['db']['host']) < 800
        assert '截断' in safe['db']['host']
        assert safe['list'][0]['token'] == MASKED_VALUE
        assert safe['list'][1] == 'plain'

    def test_caps_depth_and_items(self):
        # 深层嵌套被折叠。
        deep = current = {}
        for _ in range(20):
            current['next'] = {}
            current = current['next']
        safe = sanitize_action_payload({'deep': deep})
        assert '已折叠' in str(safe)
        # 条目数超限被裁剪并标注。
        big = {f'k{i}': i for i in range(100)}
        safe_big = sanitize_action_payload(big)
        assert len([k for k in safe_big if k != '…']) <= 50
        assert '已省略' in safe_big.get('…', '')

    def test_invalid_input_returns_empty(self):
        assert sanitize_action_payload(None) == {}
        assert sanitize_action_payload('not-a-dict') == {}


# ---------------------------------------------------------------------------
# evaluate_action_policy 高危策略判定
# ---------------------------------------------------------------------------
class TestEvaluateActionPolicy:
    def test_read_only_passes(self):
        policy = evaluate_action_policy('custom', {'q': 'x'}, read_only=True)
        assert policy['requires_approval'] is False

    def test_send_email_requires_approval(self):
        policy = evaluate_action_policy('send_email', {'to': 'a@b.c'})
        assert policy['requires_approval'] is True
        assert policy['risk_level'] == 'medium'

    def test_webhook_write_is_high(self):
        policy = evaluate_action_policy('webhook_write', {'url': 'https://x'})
        assert policy['requires_approval'] is True
        assert policy['risk_level'] == 'high'

    def test_browser_submit_requires_approval(self):
        policy = evaluate_action_policy('browser_submit', {'form': 'signup'})
        assert policy['requires_approval'] is True

    def test_critical_command_patterns(self):
        for cmd in ('rm -rf /', 'DROP TABLE users;', 'systemctl restart nginx',
                    'iptables -F'):
            policy = evaluate_action_policy(
                'shell_high_risk', {'command': cmd})
            assert policy['risk_level'] == 'critical'
            assert policy['matched_patterns']
            assert policy['requires_approval'] is True

    def test_unknown_type_failsafe(self):
        policy = evaluate_action_policy('mystery_op', {})
        assert policy['requires_approval'] is True
        assert policy['risk_level'] == 'critical'
        assert policy['valid'] is False


# ---------------------------------------------------------------------------
# ActionGateManager：创建 / 批准 / 拒绝 / 执行
# ---------------------------------------------------------------------------
class TestActionGateManager:
    def _make(self):
        db = FakeApprovalDB()
        broadcasts = []
        gate = ActionGateManager(
            db, broadcast_fn=broadcasts.append, default_ttl_sec=3600)
        return db, gate, broadcasts

    def test_request_approval_sanitizes_and_broadcasts(self):
        db, gate, broadcasts = self._make()
        pushes = []

        class Push:
            def notify_task_event(self, **kwargs):
                pushes.append(kwargs)
                return True

        gate.push_hub = Push()
        record = gate.request_approval(
            'send_email', '发周报', payload={
                'to': 'boss@x.com', 'password': 'plain-pw', 'body': 'hi'})
        assert record['status'] == 'pending'
        assert record['payload']['password'] == MASKED_VALUE
        assert record['payload']['to'] == 'boss@x.com'
        assert record['risk_level'] == 'medium'
        assert record['expires_at'] > 0
        assert len(broadcasts) == 1
        assert broadcasts[0]['type'] == 'action_approval_update'
        assert pushes and pushes[0]['event_type'] == 'action_approval'

    def test_request_approval_critical_escalation(self):
        db, gate, _ = self._make()
        record = gate.request_approval(
            'custom', '清理', payload={'command': 'rm -rf /tmp/x'})
        assert record['risk_level'] == 'critical'

    def test_push_failure_does_not_block(self):
        db, gate, _ = self._make()

        class BadPush:
            def notify_task_event(self, **kwargs):
                raise RuntimeError('push down')

        gate.push_hub = BadPush()
        record = gate.request_approval('send_email', 't', payload={})
        assert record['status'] == 'pending'

    def test_approve_executes_registered_executor(self):
        db, gate, broadcasts = self._make()
        calls = []
        gate.register_executor('send_email', lambda p: calls.append(p) or {'sent': True})
        record = gate.request_approval(
            'send_email', '发周报', payload={'to': 'a@b.c'})
        result = gate.approve(record['id'], channel='web', note='ok')
        assert result['ok'] is True
        assert result['already_decided'] is False
        assert result['status'] == 'executed'
        assert calls == [{'to': 'a@b.c'}]
        stored = db.records[record['id']]
        assert stored['status'] == 'executed'
        assert 'sent' in stored['result_summary']
        # 执行落库后再次广播 WS。
        assert broadcasts[-1]['type'] == 'action_approval_update'

    def test_approve_idempotent_no_replay(self):
        db, gate, _ = self._make()
        calls = []
        gate.register_executor('send_email', lambda p: calls.append(p))
        record = gate.request_approval('send_email', 't', payload={'x': 1})
        first = gate.approve(record['id'])
        second = gate.approve(record['code'])  # 用审批码再次批准
        assert first['executed'] is True
        assert second['already_decided'] is True
        assert second['executed'] is False
        assert len(calls) == 1  # 防重放：执行器只跑一次

    def test_approve_executor_failure_marks_failed(self):
        db, gate, _ = self._make()

        def boom(payload):
            raise ValueError('smtp down')

        gate.register_executor('send_email', boom)
        record = gate.request_approval('send_email', 't', payload={})
        result = gate.approve(record['id'])
        assert result['status'] == 'failed'
        assert result['executed'] is False
        assert result['ok'] is False
        assert 'smtp down' in result['error']
        stored = db.records[record['id']]
        assert stored['status'] == 'failed'
        assert 'smtp down' in stored['result_summary']

    def test_approve_without_executor_stays_approved(self):
        db, gate, _ = self._make()
        record = gate.request_approval('webhook_write', 't', payload={})
        result = gate.approve(record['id'])
        assert result['ok'] is True
        assert result['status'] == 'approved'
        assert result['executed'] is False

    def test_approve_async_executor(self):
        db, gate, _ = self._make()
        ran = []

        async def async_send(payload):
            await asyncio.sleep(0)
            ran.append(payload)
            return {'sent': True}

        gate.register_executor('send_email', async_send)
        record = gate.request_approval('send_email', 't', payload={'k': 1})
        result = gate.approve(record['id'])
        assert result['status'] == 'executed'
        assert ran == [{'k': 1}]

    def test_reject_and_duplicate_reject(self):
        db, gate, broadcasts = self._make()
        record = gate.request_approval('send_email', 't', payload={})
        result = gate.reject(record['id'], channel='im', note='先不要')
        assert result['ok'] is True
        assert result['status'] == 'rejected'
        again = gate.reject(record['id'], note='重复')
        assert again['already_decided'] is True
        stored = db.records[record['id']]
        assert stored['status'] == 'rejected'
        assert stored['channel'] == 'im'

    def test_approve_missing_record(self):
        db, gate, _ = self._make()
        result = gate.approve('nope')
        assert result['ok'] is False

    def test_expire_called_before_decide(self):
        db, gate, _ = self._make()
        record = gate.request_approval('send_email', 't', payload={},
                                       ttl_sec=60)
        db.now += 7200  # 时间前移，审批单过期
        result = gate.approve(record['id'])
        assert db.expire_calls == 1
        assert result['already_decided'] is True
        assert result['status'] == 'expired'


# ---------------------------------------------------------------------------
# parse_im_approval_command
# ---------------------------------------------------------------------------
class TestParseImApprovalCommand:
    def _make_gate(self):
        return ActionGateManager(FakeApprovalDB())

    def test_slash_commands(self):
        gate = self._make_gate()
        assert gate.parse_im_approval_command('/approve A102 ok') == \
            ('approve', 'A102', 'ok')
        assert gate.parse_im_approval_command('/reject A102 no') == \
            ('reject', 'A102', 'no')
        assert gate.parse_im_approval_command('/approve B7') == \
            ('approve', 'B7', '')

    def test_chinese_commands(self):
        gate = self._make_gate()
        assert gate.parse_im_approval_command('批准 A102') == \
            ('approve', 'A102', '')
        assert gate.parse_im_approval_command('拒绝 A102 太贵了') == \
            ('reject', 'A102', '太贵了')
        assert gate.parse_im_approval_command('批准 B7，尽快') == \
            ('approve', 'B7', '尽快')

    def test_non_commands(self):
        gate = self._make_gate()
        assert gate.parse_im_approval_command('hello') is None
        assert gate.parse_im_approval_command('/approve') is None
        assert gate.parse_im_approval_command('批准 一下') is None
        assert gate.parse_im_approval_command('') is None
        assert gate.parse_im_approval_command(None) is None


# ---------------------------------------------------------------------------
# normalize_card_data 白名单规范化
# ---------------------------------------------------------------------------
class TestNormalizeCardData:
    def test_strips_html_injection(self):
        data = normalize_card_data('status', {
            'state': '进行中',
            'summary': '好<script>alert(1)</script>的进度',
            'next_step': '<iframe src="x"></iframe>做下一步',
        })
        assert '<script' not in data['summary']
        assert 'alert' in data['summary']  # 文字保留，标签剥离
        assert '<iframe' not in data['next_step']

    def test_checklist_items(self):
        data = normalize_card_data('checklist', {'items': [
            {'id': 'c1', 'text': '写<b>文档</b>', 'done': True},
            {'id': 'c2', 'text': 'x' * 400, 'done': 'yes'},
            'dirty-item',
        ]})
        assert data['items'][0]['text'] == '写文档'
        assert data['items'][0]['done'] is True
        assert len(data['items'][1]['text']) == 200
        assert data['items'][1]['done'] is True  # 真值转 bool
        assert len(data['items']) == 2  # 脏条目被丢弃

    def test_metrics_items_coerce_numbers(self):
        data = normalize_card_data('metrics', {'items': [
            {'label': '营收', 'value': '123.5', 'delta': 0.1},
            {'label': '访问 <b>x</b>', 'value': 'abc', 'delta': None},
        ]})
        assert data['items'][0]['value'] == 123.5
        assert data['items'][1]['value'] == 'abc'
        assert data['items'][1]['label'] == '访问 x'

    def test_feed_level_whitelist(self):
        data = normalize_card_data('feed', {'items': [
            {'time': '12:00', 'title': 't', 'detail': 'd', 'level': 'warn'},
            {'time': '', 'title': 't2', 'detail': 'd2', 'level': '<script>x</script>'},
        ]})
        assert data['items'][0]['level'] == 'warn'
        assert data['items'][1]['level'] == 'info'  # 非法级别回退

    def test_digest_and_web_watch(self):
        digest = normalize_card_data('digest', {
            'summary': '摘要<script>x</script>', 'highlights': ['a', '', 'b']})
        assert digest['summary'] == '摘要x'
        assert digest['highlights'] == ['a', 'b']
        watch = normalize_card_data('web_watch', {
            'url': 'https://example.com', 'status': 'ok',
            'last_change': '今天', 'excerpt': '内容'})
        assert watch['url'] == 'https://example.com'
        assert watch['status'] == 'ok'

    def test_none_and_unknown_type(self):
        # None 数据按空结构处理。
        assert normalize_card_data('status', None)['state'] == '进行中'
        # 非白名单类型直接拒绝。
        for bad in ('html', 'iframe', 'script', ''):
            with pytest.raises(ValueError):
                normalize_card_data(bad, {})


# ---------------------------------------------------------------------------
# SpacesManager：空间创建 / 聚合 / 卡片 / 上下文
# ---------------------------------------------------------------------------
class TestSpacesManager:
    def _make(self):
        db = FakeSpacesDB()
        broadcasts = []
        manager = SpacesManager(db, broadcast_fn=broadcasts.append)
        return db, manager, broadcasts

    def test_create_space_from_goal_default_cards(self):
        db, manager, broadcasts = self._make()
        space = manager.create_space_from_goal('官网改版', '推进官网视觉改版上线')
        assert space['id'] in db.spaces
        assert space['icon'] == 'compass' and space['color_token'] == 'blue'
        cards = db.list_space_cards(space['id'])
        types = {c['card_type'] for c in cards}
        assert types == {'status', 'checklist', 'feed'}
        assert len(cards) == 3
        # 状态卡置顶且结构合法。
        status = next(c for c in cards if c['card_type'] == 'status')
        assert status['pinned'] is True
        assert status['data']['state'] == '进行中'
        assert broadcasts and broadcasts[0]['type'] == 'space_update'

    def test_create_space_watch_keyword_uses_web_watch(self):
        db, manager, _ = self._make()
        space = manager.create_space_from_goal('价格雷达', '监控竞品价格变化')
        cards = db.list_space_cards(space['id'])
        assert 'web_watch' in {c['card_type'] for c in cards}
        assert 'feed' not in {c['card_type'] for c in cards}

    def test_create_space_invalid_icon_color_fallback(self):
        db, manager, _ = self._make()
        space = manager.create_space_from_goal(
            'x', 'y', icon='<script>', color_token='rainbow')
        assert space['icon'] == 'compass'
        assert space['color_token'] == 'blue'

    def test_get_space_detail_aggregates(self):
        db, manager, _ = self._make()
        space = manager.create_space_from_goal('s', '推进目标')
        db.threads['t-1'] = {'space_id': space['id'], 'title': '首会话',
                             'updated_at': '2026-12-11'}
        db.memories.append({'scope': 'space', 'scope_id': space['id'],
                            'content': '偏好深色'})
        db.triggers.append({'space_id': space['id'], 'kind': 'web_watch'})
        db.pending_approvals = 2
        detail = manager.get_space_detail(space['id'])
        assert detail['space']['id'] == space['id']
        assert len(detail['cards']) == 3
        assert detail['threads'][0]['title'] == '首会话'
        assert len(detail['memories']) == 1
        assert len(detail['triggers']) == 1
        assert detail['pending_approvals'] == 2
        assert manager.get_space_detail('missing') is None

    def test_toggle_checklist_item(self):
        db, manager, broadcasts = self._make()
        space = manager.create_space_from_goal('s', 'g')
        card = next(c for c in db.list_space_cards(space['id'])
                    if c['card_type'] == 'checklist')
        item_id = card['data']['items'][1]['id']
        updated = manager.toggle_checklist_item(card['id'], item_id, True)
        assert updated is not None
        assert updated['data']['items'][1]['done'] is True
        assert updated['data']['items'][0]['done'] is False
        assert broadcasts[-1]['type'] == 'space_card_update'
        # 取消勾选与非法输入。
        undone = manager.toggle_checklist_item(card['id'], item_id, False)
        assert undone['data']['items'][1]['done'] is False
        assert manager.toggle_checklist_item(card['id'], 'ghost', True) is None
        assert manager.toggle_checklist_item('no-card', 'x', True) is None

    def test_update_or_upsert_watch_card(self):
        db, manager, broadcasts = self._make()
        space = manager.create_space_from_goal('s', '监控价格变化')
        card = manager.update_or_upsert_watch_card(
            space['id'], 'trig-1', '价格监控',
            {'url': 'https://p.com', 'status': '变化',
             'last_change': '12:00', 'excerpt': '降了 5%<script>x</script>'})
        assert card['card_type'] == 'web_watch'
        assert card['data']['trigger_id'] == 'trig-1'
        assert card['data']['status'] == '变化'
        assert '<script' not in card['data']['excerpt']
        # 再次刷新：按 trigger_id 原位更新，不新增卡片。
        card2 = manager.update_or_upsert_watch_card(
            space['id'], 'trig-1', '价格监控', {'status': '再变化'})
        assert card2['id'] == card['id']
        assert card2['data']['status'] == '再变化'
        # trigger_id='trig-1' 的监控卡只有一张（原位更新，不新增）。
        assert len([c for c in db.list_space_cards(space['id'])
                    if c.get('data', {}).get('trigger_id') == 'trig-1']) == 1
        assert broadcasts[-1]['type'] == 'space_card_update'

    def test_build_space_context_prefix(self):
        db, manager, _ = self._make()
        space = manager.create_space_from_goal('官网改版', '推进官网视觉改版上线')
        db.threads['t-1'] = {'space_id': space['id'], 'title': '首会话'}
        prefix = manager.build_space_context_prefix('t-1')
        assert '官网改版' in prefix
        assert '推进官网视觉改版上线' in prefix
        assert '下一步' in prefix
        assert len(prefix) <= 600
        # 未归属空间 / 空间缺失返回空串。
        db.threads['t-2'] = {'title': '无空间会话'}
        assert manager.build_space_context_prefix('t-2') == ''
        assert manager.build_space_context_prefix('ghost-thread') == ''

    def test_card_types_whitelist_constant(self):
        # 白名单常量与规范化行为一致：全部可规范化，非法被拒。
        for card_type in ALLOWED_CARD_TYPES:
            assert isinstance(normalize_card_data(card_type, None), dict)


# ---------------------------------------------------------------------------
# 真实 SQLite（HubDatabase + tmp_path）端到端集成测试
# ---------------------------------------------------------------------------
class _RealDbActionGateAdapter:
    """把 action_gate 期望的审批契约适配到真实 HubDatabase 方法签名。

    真实库的 decide_action_approval 为 (ref, decision, *, decision_channel,
    decision_note) 且返回 (record, changed) 元组、mark_action_approval_executed
    不带 status 形参；本适配器只做参数/返回形态映射，全部数据仍落在真实 SQLite。
    """

    def __init__(self, db: HubDatabase):
        self._db = db

    def create_action_approval(self, action_type, *, title, summary='',
                               payload=None, risk_level='medium',
                               source_kind='chat', thread_id='',
                               space_id='', expires_at=0.0):
        return self._db.create_action_approval(
            action_type, title, summary=summary, payload=payload,
            risk_level=risk_level, source_kind=source_kind,
            thread_id=thread_id, space_id=space_id, expires_at=expires_at)

    def decide_action_approval(self, ref, *, status, channel='', note=''):
        record, changed = self._db.decide_action_approval(
            ref, status, decision_channel=channel, decision_note=note)
        if record is None:
            return None
        return {'changed': changed, 'approval': record}

    def mark_action_approval_executed(self, approval_id, *, status,
                                      result_summary=''):
        # 真实库语义：只落 executed_at 与 result_summary，status 保持 approved。
        return self._db.mark_action_approval_executed(
            approval_id, result_summary=result_summary)

    def expire_stale_action_approvals(self, now_ts=None):
        if now_ts is None:
            return self._db.expire_stale_action_approvals()
        return self._db.expire_stale_action_approvals(now_ts=now_ts)


class TestSpacesRealDbIntegration:
    """使用真实 HubDatabase（tmp_path SQLite）的端到端集成测试。"""

    def _make_db(self, tmp_path) -> HubDatabase:
        return HubDatabase(tmp_path / 'hub.db')

    def test_spaces_full_flow_on_real_db(self, tmp_path):
        db = self._make_db(tmp_path)
        broadcasts = []
        manager = SpacesManager(db, broadcast_fn=broadcasts.append)
        # 目标命中监控关键词 → 第三张初始卡为 web_watch 监控卡。
        space = manager.create_space_from_goal('竞品雷达', '监控竞品价格变化')
        assert space['id']
        cards = db.list_space_cards(space['id'])
        assert {c['card_type'] for c in cards} == \
            {'status', 'checklist', 'web_watch'}
        status_card = next(c for c in cards if c['card_type'] == 'status')
        assert status_card['pinned'] is True
        assert status_card['data']['state'] == '进行中'
        assert broadcasts[-1]['type'] == 'space_update'
        # 清单勾选：真实库 JSON 往返后仍保持结构。
        checklist = next(c for c in cards if c['card_type'] == 'checklist')
        item_id = checklist['data']['items'][0]['id']
        updated = manager.toggle_checklist_item(checklist['id'], item_id, True)
        assert updated['data']['items'][0]['done'] is True
        assert updated['data']['items'][1]['done'] is False
        assert broadcasts[-1]['type'] == 'space_card_update'
        # 监控卡：首次巡检新建（refresh_source/refresh_ref_id 记录归属）。
        card1 = manager.update_or_upsert_watch_card(
            space['id'], 'trig-1', '价格监控',
            {'url': 'https://p.com', 'status': '初查',
             'last_change': '10:00', 'excerpt': '降了 5%<script>x</script>'})
        assert card1['card_type'] == 'web_watch'
        assert card1['refresh_source'] == 'trigger'
        assert card1['refresh_ref_id'] == 'trig-1'
        assert '<script' not in card1['data']['excerpt']
        # 二次巡检按 trigger 原位更新，不新增卡片。
        card2 = manager.update_or_upsert_watch_card(
            space['id'], 'trig-1', '价格监控', {'status': '再查'})
        assert card2['id'] == card1['id']
        assert card2['data']['status'] == '再查'
        assert card2['last_refreshed_at'] > 0
        assert len([c for c in db.list_space_cards(space['id'])
                    if c.get('refresh_ref_id') == 'trig-1']) == 1
        # 会话绑定 + 记忆 + 触发器 + 待审批，聚合详情全部来自真实库。
        thread = db.create_thread('空间内会话')
        assert db.bind_thread_to_space(space['id'], thread['id']) is True
        db.create_user_memory('偏好深色主题', scope='space', scope_id=space['id'])
        db.create_event_trigger('价格雷达', 'web_watch', space_id=space['id'],
                                config={'url': 'https://p.com'})
        db.create_action_approval('send_email', '发周报邮件', space_id=space['id'])
        detail = manager.get_space_detail(space['id'])
        assert detail['space']['id'] == space['id']
        assert len(detail['cards']) == 4
        assert detail['threads'][0]['thread_id'] == thread['id']
        assert detail['threads'][0]['title'] == '空间内会话'
        assert len(detail['memories']) == 1
        assert len(detail['triggers']) == 1
        assert detail['pending_approvals'] == 1
        assert manager.get_space_detail('missing') is None
        # 上下文前缀：绑定关系来自 space_threads 表（list_thread_space_ids）。
        prefix = manager.build_space_context_prefix(thread['id'])
        assert '竞品雷达' in prefix
        assert '监控竞品价格变化' in prefix
        assert '下一步' in prefix
        assert len(prefix) <= 600
        # 未绑定空间的会话返回空串。
        loose = db.create_thread('无空间会话')
        assert manager.build_space_context_prefix(loose['id']) == ''
        # 侧栏聚合计数便捷方法。
        summary = manager.list_spaces_with_summary()
        row = next(s for s in summary if s['id'] == space['id'])
        assert row['card_count'] == 4
        assert row['thread_count'] == 1
        assert row['pending_approvals'] == 1
        db.close()

    def test_action_gate_full_flow_on_real_db(self, tmp_path):
        db = self._make_db(tmp_path)
        gate = ActionGateManager(
            _RealDbActionGateAdapter(db), broadcast_fn=lambda event: None)
        calls = []
        gate.register_executor(
            'send_email', lambda p: calls.append(p) or {'sent': True})
        # 创建审批单：payload 落库前脱敏，真实库持久化 pending 状态。
        record = gate.request_approval(
            'send_email', '发送周报',
            payload={'to': 'boss@x.com', 'password': 'plain-pw'},
            space_id='sp-int')
        assert record['status'] == 'pending'
        assert record['payload']['password'] == MASKED_VALUE
        assert record['short_code']
        assert db.count_pending_action_approvals(space_id='sp-int') == 1
        # 用短码批准：受控执行器拿到的是脱敏后的 payload。
        result = gate.approve(record['short_code'], channel='web', note='ok')
        assert result['ok'] is True
        assert result['already_decided'] is False
        assert result['status'] == 'executed'
        assert calls == [{'to': 'boss@x.com', 'password': MASKED_VALUE}]
        stored = db.get_action_approval(record['id'])
        assert stored['status'] == 'approved'  # 真实库语义：执行后状态仍为 approved
        assert stored['executed_at'] > 0
        assert 'sent' in stored['result_summary']
        # 防重放：重复批准（短码/ID 等价）不二次执行。
        again = gate.approve(record['id'])
        assert again['already_decided'] is True
        assert again['executed'] is False
        assert len(calls) == 1
        # 拒绝流程：真实库落 rejected，pending 计数归零。
        rec2 = gate.request_approval(
            'webhook_write', '写 webhook', payload={'url': 'https://x'},
            space_id='sp-int')
        rejected = gate.reject(rec2['short_code'], channel='im', note='先不要')
        assert rejected['ok'] is True
        assert rejected['status'] == 'rejected'
        assert db.get_action_approval(rec2['id'])['status'] == 'rejected'
        assert db.count_pending_action_approvals(space_id='sp-int') == 0
        db.close()


def test_approve_and_reject_enforce_thread_ownership_before_mutation():
    db = FakeApprovalDB()
    gate = ActionGateManager(db)
    calls = []
    gate.register_executor('send_email', lambda payload: calls.append(payload))
    record = gate.request_approval('send_email', '会话内审批', thread_id='thread-a')
    denied = gate.approve(record['id'], expected_thread_id='thread-b', execute=True)
    assert denied['ok'] is False and denied['executed'] is False
    assert '归属会话不匹配' in denied['error']
    assert db.records[record['id']]['status'] == 'pending' and calls == []
    denied = gate.reject(record['id'], allowed_thread_ids=['thread-b'])
    assert denied['ok'] is False and '越权' in denied['error']
    assert db.records[record['id']]['status'] == 'pending'
    allowed = gate.approve(record['id'], expected_thread_id='thread-a',
                           allowed_thread_ids=['thread-a', 'thread-b'])
    assert allowed['ok'] is True and allowed['executed'] is True and len(calls) == 1


def test_actor_id_is_checked_when_approval_has_owner():
    db = FakeApprovalDB()
    gate = ActionGateManager(db)
    record = gate.request_approval('send_email', '本人审批')
    db.records[record['id']]['actor_id'] = 'alice'
    denied = gate.approve(record['id'], actor_id='bob')
    assert denied['ok'] is False and '越权' in denied['error']
    assert db.records[record['id']]['status'] == 'pending'
    assert gate.reject(record['id'], actor_id='alice')['status'] == 'rejected'


def test_execution_result_callback_reports_success_and_failure():
    results = []
    db = FakeApprovalDB()
    gate = ActionGateManager(db, on_execution_result=results.append)
    gate.register_executor('send_email', lambda payload: {'sent': True})
    record = gate.request_approval('send_email', '成功回执', thread_id='thread-a')
    assert gate.approve(record['id'])['executed'] is True
    assert results[-1]['status'] == 'executed' and results[-1]['ok'] is True
    assert results[-1]['thread_id'] == 'thread-a'
    assert 'sent' in results[-1]['result_summary']

    def fail(payload):
        raise RuntimeError('async failure')

    gate.register_executor('webhook_write', fail)
    failed = gate.request_approval('webhook_write', '失败回执')
    assert gate.approve(failed['id'])['executed'] is False
    assert results[-1]['status'] == 'failed' and results[-1]['ok'] is False
    assert 'async failure' in results[-1]['result_summary']


def test_async_execution_result_callback_runs_after_background_completion():
    db = FakeApprovalDB()
    gate = ActionGateManager(db)
    results = []

    async def on_result(event):
        await asyncio.sleep(0)
        results.append(event)

    gate.register_execution_result_callback(on_result)
    gate.register_executor('send_email', lambda payload: {'sent': True})
    record = gate.request_approval('send_email', '异步回执')

    async def scenario():
        gate.approve(record['id'])
        assert results == []
        await asyncio.sleep(0.01)

    asyncio.run(scenario())
    assert results[-1]['status'] == 'executed'


def test_succeeded_executor_status_is_reported_as_executed():
    db = FakeApprovalDB()
    gate = ActionGateManager(db)
    gate.register_executor('send_email', lambda payload: 'ok')
    record = gate.request_approval('send_email', '兼容成功态')
    original_mark = db.mark_action_approval_executed

    def mark(approval_id, *, status, result_summary=''):
        original_mark(approval_id, status=status, result_summary=result_summary)
        db.records[approval_id]['status'] = 'succeeded'
        return dict(db.records[approval_id])

    db.mark_action_approval_executed = mark
    result = gate.approve(record['id'])
    assert result['status'] == 'executed' and result['executed'] is True
