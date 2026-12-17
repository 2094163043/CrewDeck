# -*- coding: utf-8 -*-
"""W2-C Agent OS 薄接入集成测试（真实 tmp_path HubDatabase，零适配器）。

覆盖四个白名单模块的接入行为：
- cli_runners：记忆指纹空串与旧逻辑一致、有记忆时注入块与指纹变化、
  空间上下文前缀注入、显式记忆捕获且拒存密钥；
- im_channels：/approve、/reject、中文 批准/拒绝 快捷审批、防重复拍板与 /help 文案；
- push_hub：action_approval / event_trigger 新事件类型通过且旧事件不受影响；
- inbox_core：build_approval_inbox_items 输出结构且旧 KINDS 完整不变。

全程离线：不发起任何网络请求，不启动真实 CLI 进程。
"""
from __future__ import annotations

import asyncio

from modules import inbox_core
from modules.action_gate import ActionGateManager
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.im_channels import IMChannelManager
from modules.im_protocols import InboundIMMessage
from modules.memory_core import capture_explicit_memories
from modules.push_hub import PushHubManager
from modules.spaces_core import SpacesManager


def run(coro):
    return asyncio.run(coro)


# ---------------------------------------------------------------------------
# cli_runners：记忆指纹 / 记忆块注入 / 空间前缀 / 显式记忆捕获
# ---------------------------------------------------------------------------

def _stub_runner(db) -> ThreadRunManager:
    """最小化 runner 桩：只装配指纹表与 db，用于直接调用薄接入方法。"""
    manager = ThreadRunManager.__new__(ThreadRunManager)
    manager.db = db
    manager._session_rule_fingerprints = {}
    return manager


def _compose_kwargs(prompt: str) -> dict:
    return dict(engine='agy', resume_session_id=None, permission_mode='auto',
                prompt_to_send=prompt, supplement='', default_subagent='',
                default_subagent_model='', default_subagent_effort='',
                default_subagent_timeout=300, delegate_review_rounds=2)


def test_rule_fingerprint_empty_memory_fp_matches_legacy(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    runner = _stub_runner(db)
    base_args = dict(supplement='规则A', permission_mode='auto', default_subagent='',
                     default_subagent_model='', default_subagent_effort='',
                     delegate_review_rounds=2)
    # 不传 memory_fp 与显式传空串：指纹逐字节一致（无记忆零影响）。
    legacy = runner._session_rule_fingerprint(**base_args)
    empty = runner._session_rule_fingerprint(memory_fp='', **base_args)
    assert legacy == empty
    # 带记忆指纹时指纹变化。
    with_memory = runner._session_rule_fingerprint(memory_fp='abcdef0123456789', **base_args)
    assert with_memory != legacy
    # 其它可选位（advisor 等）缺省仍保持旧指纹：记忆为空时不引入任何扰动。
    assert runner._session_rule_fingerprint(**base_args) == legacy
    db.close()


def test_compose_prompt_injects_memory_block_and_fingerprint_changes(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    runner = _stub_runner(db)
    thread = db.create_thread('记忆会话')
    # 真实库捕获一条全局长期记忆。
    captured = capture_explicit_memories(db, '记住：以后都先跑单测再改配置', thread_id=thread['id'])
    assert len(captured) == 1
    # 会话未绑空间 → space_id 为空，全局记忆仍然可见。
    memory_block, memory_fp = runner._session_memory_context(thread['id'], '单测', '')
    assert '先跑单测' in memory_block and memory_fp
    # 有记忆：记忆块注入最终提示词，且待登记指纹稳定可复现。
    final, pending = runner._compose_prompt_with_rules(
        **_compose_kwargs('怎么跑单测？'), memory_fp=memory_fp, memory_block=memory_block)
    assert '先跑单测' in final and final.endswith('怎么跑单测？')
    final_again, pending_again = runner._compose_prompt_with_rules(
        **_compose_kwargs('怎么跑单测？'), memory_fp=memory_fp, memory_block=memory_block)
    assert pending_again == pending
    # 无记忆：不注入记忆块，且指纹与带记忆时不同。
    final_empty, pending_empty = runner._compose_prompt_with_rules(**_compose_kwargs('怎么跑单测？'))
    assert '先跑单测' not in final_empty and '怎么跑单测？' in final_empty
    assert pending_empty != pending
    # 续聊且指纹未变：走既有跳过路径，记忆块不重复注入。
    runner._session_rule_fingerprints[('agy', 'sess-1')] = pending
    resume_kwargs = _compose_kwargs('继续')
    resume_kwargs['resume_session_id'] = 'sess-1'
    final_resume, pending_resume = runner._compose_prompt_with_rules(
        **resume_kwargs, memory_fp=memory_fp, memory_block=memory_block)
    assert final_resume == '继续' and pending_resume is None
    db.close()


def test_space_context_prefix_injection_and_fault_tolerance(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    runner = _stub_runner(db)
    spaces = SpacesManager(db)
    space = spaces.create_space_from_goal('竞品雷达', '监控竞品价格变化')
    bound = db.create_thread('空间内会话')
    assert db.bind_thread_to_space(space['id'], bound['id']) is True
    # 归属空间：前缀包含空间名称与目标，长度受 600 字上限约束。
    prefix = runner._session_space_prefix(bound['id'])
    assert '竞品雷达' in prefix and '监控竞品价格变化' in prefix
    assert len(prefix) <= 600
    # 未归属空间：空串零注入。
    loose = db.create_thread('无空间会话')
    assert runner._session_space_prefix(loose['id']) == ''
    # 容错：db 异常时返回空串，绝不阻断主对话。
    runner_broken = _stub_runner(object())
    assert runner_broken._session_space_prefix(bound['id']) == ''
    assert runner_broken._session_memory_space_id(bound['id']) == ''
    assert runner_broken._session_memory_context(bound['id'], '任意', '') == ('', '')
    db.close()


def test_explicit_memory_capture_and_secret_guard(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    runner = _stub_runner(db)
    thread = db.create_thread('捕获会话')
    space_id = runner._session_memory_space_id(thread['id'])
    assert space_id == ''
    # 正常显式记忆捕获落库。
    captured = capture_explicit_memories(
        db, '记住：回复要简短直接', thread_id=thread['id'],
        space_id=space_id, workspace_dir='')
    assert len(captured) == 1 and captured[0]['action'] == 'created'
    rows = db.list_user_memories()
    assert len(rows) == 1 and '回复要简短' in rows[0]['content']
    # 疑似凭据（明文密码 / API Key）被硬护栏拒绝，绝不写入长期记忆。
    secret_captured = capture_explicit_memories(
        db, '记住：密码=' + 'demo-placeholder\n记住：密钥 sk-' + 'abcdefghijklmnop1234',
        thread_id=thread['id'], space_id=space_id, workspace_dir='')
    assert secret_captured == []
    assert len(db.list_user_memories()) == 1
    assert not any('密码' in row['content'] or ('sk-' + 'abcdefghijklmnop1234') in row['content']
                   for row in db.list_user_memories(enabled_only=False))
    db.close()


# ---------------------------------------------------------------------------
# im_channels：IM 快捷审批指令
# ---------------------------------------------------------------------------

class FakeRunner:
    def __init__(self):
        self.start_calls = []

    def is_running(self, thread_id):
        return False

    async def start_turn(self, thread_id, text, **kwargs):
        self.start_calls.append((thread_id, text, kwargs))


class FakeTelegramAdapter:
    def __init__(self):
        self.sent = []

    async def send_message(self, *args, **kwargs):
        self.sent.append(args)
        return {'message_id': len(self.sent)}

    async def send_chat_action(self, *args, **kwargs):
        return None

    async def get_updates(self, *args, **kwargs):
        await asyncio.sleep(0.01)
        return ([], 0)

    async def close(self):
        return None


class FakeWeChatAdapter:
    def __init__(self):
        self.sent = []

    async def send_message(self, *args, **kwargs):
        self.sent.append(args)
        return {'ret': 0}

    async def get_updates(self, *args, **kwargs):
        await asyncio.sleep(0.01)
        return ([], '')

    async def close(self):
        return None


class FakeFeishuAdapter:
    def __init__(self):
        self.sent = []

    async def send_message(self, *args, **kwargs):
        self.sent.append(args)
        return {'code': 0}

    async def close(self):
        return None


class FakeWSRunner:
    def __init__(self, *args, **kwargs):
        pass

    def start(self):
        return None

    async def stop(self):
        return None


def _make_manager(db, runner, *, action_gate=None) -> IMChannelManager:
    manager = IMChannelManager(
        db, runner, telegram_adapter=FakeTelegramAdapter(),
        wechat_adapter=FakeWeChatAdapter(), feishu_adapter=FakeFeishuAdapter(),
        ws_runner_factory=FakeWSRunner, action_gate=action_gate)
    manager.update_config({'defaults': {'engine': 'agy'}})
    manager.update_config({'telegram': {'allow_users': ['user-1']}})
    return manager


def _inbound(text, message_id='m1'):
    return InboundIMMessage('telegram', message_id, 'user-1', 'chat-1', text)


def _last_reply(manager):
    return manager.adapters['telegram'].sent[-1][2]


def test_im_action_gate_injection_and_fallback(tmp_path):
    db = HubDatabase(tmp_path / 'im.db')
    injected = ActionGateManager(db, broadcast_fn=lambda event: None)
    manager = _make_manager(db, FakeRunner(), action_gate=injected)
    # 显式注入的闸门优先。
    assert manager._action_gate() is injected
    # 未注入时按需兜底构造并缓存。
    manager.action_gate = None
    fallback = manager._action_gate()
    assert isinstance(fallback, ActionGateManager)
    assert manager._action_gate() is fallback
    db.close()


def test_im_approve_reject_and_plain_chinese_text(tmp_path):
    db = HubDatabase(tmp_path / 'im.db')
    runner = FakeRunner()
    manager = _make_manager(db, runner)
    gate = manager._action_gate()
    rec = gate.request_approval('send_email', '发送周报',
                                payload={'to': 'boss@x.com'}, summary='给老板发本周进展')
    # /approve 批准：简明中文回执 + 真实库落 approved。
    run(manager.handle_inbound_message(_inbound(f"/approve {rec['short_code']}")))
    assert rec['short_code'] in _last_reply(manager)
    assert '已批准' in _last_reply(manager) and '发送周报' in _last_reply(manager)
    assert db.get_action_approval(rec['id'])['status'] == 'approved'
    assert runner.start_calls == []  # 审批指令不触发普通对话
    # /reject 带备注：回执 + decision_note 落库。
    rec2 = gate.request_approval('webhook_write', '写外链', payload={'url': 'https://x'})
    run(manager.handle_inbound_message(_inbound(f"/reject {rec2['short_code']} 先不要", 'm2')))
    assert '已拒绝' in _last_reply(manager) and rec2['short_code'] in _last_reply(manager)
    stored2 = db.get_action_approval(rec2['id'])
    assert stored2['status'] == 'rejected' and stored2['decision_note'] == '先不要'
    # 中文动词按开源 IM 契约作为普通消息处理，审批仅接受 /approve 与 /reject。
    rec3 = gate.request_approval('send_email', '中文指令', payload={'to': 'a@b.c'})
    run(manager.handle_inbound_message(_inbound(f"批准 {rec3['short_code']}", 'm3')))
    assert runner.start_calls[-1][1] == f"批准 {rec3['short_code']}"
    assert db.get_action_approval(rec3['id'])['status'] == 'pending'
    rec4 = gate.request_approval('send_email', '中文拒绝', payload={'to': 'a@b.c'})
    run(manager.handle_inbound_message(_inbound(f"拒绝 {rec4['short_code']} 风险太高", 'm4')))
    assert runner.start_calls[-1][1] == f"拒绝 {rec4['short_code']} 风险太高"
    assert db.get_action_approval(rec4['id'])['status'] == 'pending'
    db.close()


def test_im_duplicate_decision_and_unknown_code(tmp_path):
    db = HubDatabase(tmp_path / 'im.db')
    manager = _make_manager(db, FakeRunner())
    gate = manager._action_gate()
    rec = gate.request_approval('send_email', '防重放', payload={'to': 'x@y.z'})
    run(manager.handle_inbound_message(_inbound(f"/approve {rec['short_code']}", 'm1')))
    assert '已批准' in _last_reply(manager)
    # 防重复拍板：二次批准幂等回执，绝不二次变更。
    run(manager.handle_inbound_message(_inbound(f"/approve {rec['short_code']}", 'm2')))
    assert '已处理过' in _last_reply(manager)
    assert db.get_action_approval(rec['id'])['status'] == 'approved'
    # 不存在的审批码：失败回执而非异常。
    run(manager.handle_inbound_message(_inbound('/approve Z9999', 'm3')))
    assert '处理失败' in _last_reply(manager)
    # 非审批文本不受影响，落入普通对话。
    run(manager.handle_inbound_message(_inbound('批准一下这个新方案', 'm4')))
    assert '批准一下这个新方案' in manager.runner.start_calls[0][1]
    db.close()


def test_im_help_text_lists_approval_commands(tmp_path):
    db = HubDatabase(tmp_path / 'im.db')
    manager = _make_manager(db, FakeRunner())
    run(manager.handle_inbound_message(_inbound('/help')))
    help_text = _last_reply(manager)
    assert '/approve <审批码>' in help_text and '/reject <审批码>' in help_text
    assert '/approve <审批码> 批准' in help_text
    db.close()


# ---------------------------------------------------------------------------
# push_hub：新增事件类型
# ---------------------------------------------------------------------------

def test_push_hub_new_event_types_accepted_and_legacy_untouched(tmp_path):
    db = HubDatabase(tmp_path / 'push.db')
    hub = PushHubManager(db)
    # 新事件类型通过字段校验。
    for event_type in ('action_approval', 'event_trigger'):
        fields = hub._event_fields(event_type, 'action_approval', 'A1', '标题', '内容', '', 0, '')
        assert fields['event_type'] == event_type
        assert fields['target_id'] == 'A1'
    # 旧事件类型不受影响。
    legacy = hub._event_fields('done', 'cloud', 't1', '标题', '内容', '', 0, '')
    assert legacy['event_type'] == 'done'
    # 默认配置自动启用新事件开关。
    config = hub._config()
    assert config['events']['action_approval'] is True
    assert config['events']['event_trigger'] is True
    # update_config 可关闭新事件开关，旧事件开关保持。
    hub.update_config({'events': {'action_approval': False}})
    updated = hub._config()
    assert updated['events']['action_approval'] is False
    assert updated['events']['event_trigger'] is True
    db.close()


def test_push_hub_new_events_dispatch_offline_without_channels(tmp_path):
    db = HubDatabase(tmp_path / 'push.db')
    hub = PushHubManager(db)
    # 无任何通道：新事件分发安全返回 False，不抛"不支持的事件类型"。
    for event_type in ('action_approval', 'event_trigger'):
        dispatched = run(hub.dispatch_task_event(
            event_type=event_type, scope='action_approval' if event_type == 'action_approval' else 'event_trigger',
            target_id='T1', title='标题', body='内容'))
        assert dispatched is False
    # 无事件循环时 notify_task_event 同样安全返回 False。
    assert hub.notify_task_event(event_type='action_approval', scope='action_approval',
                                 target_id='A1', title='标题', body='内容') is False
    db.close()


# ---------------------------------------------------------------------------
# inbox_core：审批摘要辅助函数与 KINDS 保护
# ---------------------------------------------------------------------------

def test_inbox_approval_items_structure_and_kinds_unchanged(tmp_path):
    # 既有 KINDS 元组与归类行为完全不动。
    assert inbox_core.KINDS == ('needs_confirm', 'interrupted', 'unread_done')
    db = HubDatabase(tmp_path / 'inbox.db')
    rec = db.create_action_approval('send_email', '发送周报', summary='给老板发本周进展',
                                    thread_id='t-1', space_id='sp-1', risk_level='high')
    rejected = db.create_action_approval('webhook_write', '写外链')
    db.decide_action_approval(rejected['id'], 'rejected')
    items = inbox_core.build_approval_inbox_items(db.list_action_approvals())
    # 已拒绝的审批不再出现在待办摘要里。
    assert len(items) == 1
    item = items[0]
    assert item['kind'] == 'approval'
    assert item['approval_id'] == rec['id']
    assert item['code'] == rec['short_code']
    assert item['title'] == '发送周报'
    assert item['excerpt'] == '给老板发本周进展'
    assert item['action_type'] == 'send_email' and item['risk_level'] == 'high'
    assert item['thread_id'] == 't-1' and item['space_id'] == 'sp-1'
    assert item['status'] == 'pending'
    # 摘要为空时给兜底文案。
    fallback = inbox_core.build_approval_inbox_items([
        {'id': 'x1', 'short_code': 'A9', 'action_type': 'custom'}])
    assert fallback[0]['title'] == '未命名审批'
    assert '等待批准或拒绝' in fallback[0]['excerpt']
    assert fallback[0]['code'] == 'A9'
    # 非法输入安全跳过，绝不抛异常。
    assert inbox_core.build_approval_inbox_items(None) == []
    assert inbox_core.build_approval_inbox_items([None, 'bad', 42]) == []
    db.close()
