"""顾问位提示注入与接力/提醒钩子接线的单元测试。

覆盖：
- build_subagent_prompt_prefix 的四段单轴派单提示、顾问位三关口开关文案与正常态零增量；
- _session_rule_fingerprint 随顾问位开关刷新；
- _compose_prompt_with_rules 的规则注入与续聊指纹跳过/重注入；
- enqueue_turn / start_turn / _run_turn_task / run_openai_chat_agent_turn 全量新参数透传不抛 TypeError；
- on_question 挂起时 relay_service.maybe_auto_accept_question 自动采纳触发与推送跳过；
- _run_turn_task 终态收口触发 reminder_service.on_turn_finished 与 relay_service.handle_upstream_finished，
  且回调抛异常不破坏主轮次完成。
"""
import asyncio
import inspect
import json
import os
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

import modules.gateway_bridge as gb
import modules.subagent_harness as harness
import modules.usage_core as usage_core
from modules import custom_providers as providers, engine_accounts as ea
from modules.cli_runners import (
    ThreadRunManager,
    build_subagent_prompt_prefix,
    prepare_turn_context,
)
from modules.custom_providers import run_openai_chat_agent_turn
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.relay_engine import ThreadRelayService
from modules.turn_control import TurnControl


@pytest.fixture
def work(tmp_path):
    path = tmp_path / 'workspace'
    path.mkdir()
    return path


@pytest.fixture
def db(tmp_path, monkeypatch):
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_DEFAULT_SUBAGENT', 'TAILAI_PARENT_', 'TAILAI_DELEGATE_', 'TAILAI_SUBAGENT_')):
            monkeypatch.delenv(key)
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'oracle_sg')
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: home)
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    with closing(HubDatabase(tmp_path / 'data/hub.db')) as database:
        monkeypatch.setattr(harness, 'DB_PATH', database.db_path)
        yield database


def make_manager(db):
    return ThreadRunManager(db, LocalExitProxyRouter())


# ==================== 1) 四段单轴派单提示与顾问位开关文案 ====================

def test_four_segment_axis_and_advisor_gate_toggle():
    base = dict(permission_mode='delegate', default_subagent='codex', prompt_text='任务')
    prefix = build_subagent_prompt_prefix(**base)
    # 四段单轴派单提示始终存在于委托契约：四段结构 + Non-goals + 机检/目视拆分。
    assert '单轴派单四段提示' in prefix
    for seg in ('目标与约束', '改动步骤', '验收命令', '回交条件'):
        assert seg in prefix
    assert 'Non-goals' in prefix and '保留用户原话' in prefix
    assert '机检命令' in prefix and '人工目视项' in prefix
    # 顾问位默认关闭：不出现 advisor-gate 文案。
    assert 'advisor-gate' not in prefix
    # 开启顾问位：三关口白名单与 3KB 简报约束齐备，且带上顾问引擎标注。
    with_advisor = build_subagent_prompt_prefix(advisor_enabled=True, advisor_harness='claude', **base)
    assert 'advisor-gate' in with_advisor and '高门槛顾问位' in with_advisor
    for gate in ('visual_or_tone', 'major_plan_fork', 'rework_arbitration'):
        assert gate in with_advisor
    assert '3KB' in with_advisor and 'claude' in with_advisor


# ==================== 2) 续聊指纹随顾问位开关刷新 ====================

def test_session_rule_fingerprint_changes_with_advisor(db):
    fp = make_manager(db)._session_rule_fingerprint
    common = dict(supplement='', permission_mode='delegate', default_subagent='codex',
                  default_subagent_model='', default_subagent_effort='', delegate_review_rounds=2)
    base = fp(**common)
    # 同参同指纹。
    assert fp(**common) == base
    # 顾问位开关与引擎变化 → 指纹不同。
    assert fp(**common, advisor_enabled=True) != base
    assert fp(**common, advisor_enabled=True, advisor_harness='claude') != fp(**common, advisor_enabled=True)


def test_compose_prompt_rules_injects_contract_and_skips_on_resume(db):
    manager = make_manager(db)
    kwargs = dict(engine='codex', permission_mode='delegate', prompt_to_send='重构任务',
                  supplement='', default_subagent='codex', default_subagent_model='',
                  default_subagent_effort='', default_subagent_timeout=600, delegate_review_rounds=2)
    # 正常态：注入完整委托契约与四段派单提示。
    prompt, fp = manager._compose_prompt_with_rules(resume_session_id=None, **kwargs)
    assert '主审子做四步硬契约' in prompt and '单轴派单四段提示' in prompt
    # 同指纹续聊：跳过完整契约，仅返回续聊提醒（不重复四段派单文案）。
    manager._session_rule_fingerprints[('codex', 'sess-resume')] = fp
    resumed, pending = manager._compose_prompt_with_rules(resume_session_id='sess-resume', **kwargs)
    assert pending is None and '单轴派单四段提示' not in resumed
    assert resumed.startswith('【续聊提醒】')


def test_compose_prompt_rules_advisor_hint_and_fingerprint(db):
    manager = make_manager(db)
    kwargs = dict(engine='codex', permission_mode='delegate', prompt_to_send='任务',
                  supplement='', default_subagent='codex', default_subagent_model='',
                  default_subagent_effort='', default_subagent_timeout=600, delegate_review_rounds=2)
    prompt, fp_advisor = manager._compose_prompt_with_rules(
        resume_session_id=None, advisor_enabled=True, advisor_harness='claude', **kwargs)
    assert '高门槛顾问位' in prompt and 'advisor-gate' in prompt and 'visual_or_tone' in prompt
    prompt_off, fp_off = manager._compose_prompt_with_rules(resume_session_id=None, **kwargs)
    assert 'advisor-gate' not in prompt_off
    assert fp_advisor != fp_off


# ==================== 3) 入口全量新参数透传不抛 TypeError ====================

def test_entry_signatures_accept_full_new_kwargs():
    # 入口签名必须显式接收 4 个新关键字参数且默认值向后兼容（历史第 89 节教训）。
    expected_defaults = {
        'advisor_enabled': False, 'advisor_harness': '',
        'advisor_gate_limit': 3, 'advisor_breaker_pct': 30,
    }
    for func in (ThreadRunManager.enqueue_turn, ThreadRunManager.start_turn,
                 ThreadRunManager._run_turn_task, ThreadRunManager._execute_cli_once,
                 run_openai_chat_agent_turn):
        params = inspect.signature(func).parameters
        for name, default in expected_defaults.items():
            assert name in params, f'{func.__name__} 缺少参数 {name}'
            assert params[name].default == default, f'{func.__name__}.{name} 默认值不符'
    # build_subagent_prompt_prefix 的顾问位接线参数。
    prefix_params = inspect.signature(build_subagent_prompt_prefix).parameters
    assert prefix_params['advisor_enabled'].default is False
    assert prefix_params['advisor_harness'].default == ''


def test_enqueue_turn_forwards_full_new_kwargs(db, tmp_path):
    manager = make_manager(db)
    thread = db.create_thread(title='队列透传', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    captured = {}

    async def fake_start_turn(thread_id, user_text, **options):
        captured.update(options, thread_id=thread_id)
        return {'thread': db.get_thread(thread_id), 'user_message': {}, 'assistant_message': {},
                'effective_exit': 'oracle_sg', 'handoff_from': ''}

    manager.start_turn = fake_start_turn
    result = asyncio.run(manager.enqueue_turn(
        tid, '派单任务', 'codex', permission_mode='delegate',
        advisor_enabled=True, advisor_harness='claude',
        advisor_gate_limit=3, advisor_breaker_pct=30))
    assert result['queued'] is False
    assert (captured['advisor_enabled'], captured['advisor_harness'],
            captured['advisor_gate_limit'], captured['advisor_breaker_pct']) == (True, 'claude', 3, 30)


def test_start_turn_forwards_full_new_kwargs(db, tmp_path, monkeypatch):
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: False)
    thread = db.create_thread(title='启动透传', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    manager = make_manager(db)
    captured = {}

    async def fake_run_turn_task(self, **kwargs):
        captured.update(kwargs)

    monkeypatch.setattr(ThreadRunManager, '_run_turn_task', fake_run_turn_task)
    result = asyncio.run(manager.start_turn(
        tid, '委托任务', 'codex', permission_mode='delegate',
        advisor_enabled=True, advisor_harness='agy',
        advisor_gate_limit=3, advisor_breaker_pct=30))
    assert result['thread']['id'] == tid
    assert (captured.get('advisor_enabled'), captured.get('advisor_harness'),
            captured.get('advisor_gate_limit'), captured.get('advisor_breaker_pct')) == (True, 'agy', 3, 30)


# ==================== 4) on_question 自动采纳推荐项触发路径 ====================

class FakeRelayService:
    """接力服务替身：可配置采纳结果与异常，记录调用轨迹。"""

    def __init__(self, accept=True, raise_error=False):
        self.accept = accept
        self.raise_error = raise_error
        self.calls = []

    def maybe_auto_accept_question(self, thread_id, payload):
        self.calls.append((thread_id, payload))
        if self.raise_error:
            raise RuntimeError('自动采纳内部故障')
        return self.accept


QUESTION = {'id': 'qreq_1', 'title': '请确认', 'message': '选择方案',
            'questions': [{'id': 'q1', 'input_kind': 'choice',
                           'options': [{'label': '方案A', 'value': 'a', 'recommended': True},
                                       {'label': '方案B', 'value': 'b'}]}]}


def test_on_question_auto_accept_wired_through_real_start_turn(db, tmp_path, monkeypatch):
    """真实 start_turn 构造的 on_question 闭包：自动采纳命中时跳过 needs_confirm 推送。"""
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: False)
    thread = db.create_thread(title='自动采纳闭环', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    manager = make_manager(db)
    relay = FakeRelayService(accept=True)
    manager.relay_service = relay
    manager.push_hub = Mock()

    async def fake_run_turn_task(self, **kwargs):
        # 轮次任务替身：真实提问回调由本测试直接驱动 control.open_question 触发。
        await asyncio.sleep(3600)

    monkeypatch.setattr(ThreadRunManager, '_run_turn_task', fake_run_turn_task)

    async def scenario():
        await manager.start_turn(tid, '委托任务', 'codex', permission_mode='delegate')
        control = manager._controls.get(tid)
        assert control is not None

        # 1) 自动采纳命中：maybe_auto_accept_question 收到 (thread_id, 提问载荷)，
        #    且不再发送 needs_confirm 待回答推送，避免误报。
        future = control.open_question(dict(QUESTION))
        assert relay.calls and relay.calls[0][0] == tid
        assert relay.calls[0][1]['id'] == QUESTION['id']
        manager.push_hub.notify_task_event.assert_not_called()
        control.cancel_pending_question('测试收尾')
        assert future.done()

        # 2) 未命中推荐项（返回 False）：回退为正常 needs_confirm 推送。
        relay2 = FakeRelayService(accept=False)
        manager.relay_service = relay2
        manager.push_hub = Mock()
        control.open_question(dict(QUESTION, id='qreq_2'))
        assert len(relay2.calls) == 1
        manager.push_hub.notify_task_event.assert_called_once()
        assert manager.push_hub.notify_task_event.call_args.kwargs['event_type'] == 'needs_confirm'
        control.cancel_pending_question('测试收尾')

        # 3) 自动采纳抛异常：旁路失败只影响采纳本身，提问链路与推送不受影响。
        relay3 = FakeRelayService(raise_error=True)
        manager.relay_service = relay3
        manager.push_hub = Mock()
        control.open_question(dict(QUESTION, id='qreq_3'))
        assert len(relay3.calls) == 1
        manager.push_hub.notify_task_event.assert_called_once()
        control.cancel_pending_question('测试收尾')

    asyncio.run(scenario())


# ==================== 5) 终态收口触发 reminder / relay 回调 ====================

def test_start_turn_notifies_relay_after_running_state_persisted(db, tmp_path, monkeypatch):
    thread = db.create_thread(title='续聊回退', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    db.set_thread_run_state(tid, last_status='done')
    manager = make_manager(db)
    relay = FakeAsyncRelayService()
    manager.relay_service = relay

    async def fake_run_turn_task(self, **kwargs):
        return None

    monkeypatch.setattr(ThreadRunManager, '_run_turn_task', fake_run_turn_task)
    asyncio.run(manager.start_turn(tid, '继续处理', 'codex'))
    assert relay.started == [tid]
    assert db.get_thread(tid)['last_status'] == 'running'


class FakeReminderService:
    def __init__(self, raise_error=False):
        self.raise_error = raise_error
        self.calls = []

    def on_turn_finished(self, payload):
        self.calls.append(payload)
        if self.raise_error:
            raise RuntimeError('提醒回调内部故障')
        return True


class FakeAsyncRelayService:
    def __init__(self, raise_error=False):
        self.raise_error = raise_error
        self.calls = []
        self.started = []

    def handle_upstream_started(self, thread_id):
        self.started.append(thread_id)
        if self.raise_error:
            raise RuntimeError('接力开始回调内部故障')
        return []

    async def handle_upstream_finished(self, thread_id, status):
        self.calls.append((thread_id, status))
        if self.raise_error:
            raise RuntimeError('接力回调内部故障')
        return []


def _prepare_turn(db, tid, work_path):
    user = db.add_message(thread_id=tid, role='user', content='派单任务', engine='codex', status='done')
    assistant = db.add_message(thread_id=tid, role='assistant', content='', engine='codex', status='streaming')
    plan = prepare_turn_context(prior_messages=[], engine_sessions={}, target_engine='codex',
                                user_prompt='派单任务', workspace_dir=str(work_path))
    return user['id'], assistant['id'], plan


def _run_terminal_turn(db, work_path, manager, tid, assistant_msg_id, plan, recorder):
    # 出口探测固定失败：_run_turn_task 走到 finally 终态收口（status=error）。
    manager._controls[tid] = TurnControl('turn-fin', 'app-server', lambda _: None)
    asyncio.run(manager._run_turn_task(
        thread_id=tid, assistant_msg_id=assistant_msg_id, user_text='派单任务',
        prior_messages=[], plan=plan, engine='codex', model='', effort='',
        effective_exit='oracle_sg', permission_mode='plan', workspace_dir=str(work_path),
        on_turn_finished=recorder))


def test_run_turn_task_triggers_reminder_and_relay_callbacks(db, tmp_path, monkeypatch):
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: False)
    thread = db.create_thread(title='终态收口', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    user_id, assistant_id, plan = _prepare_turn(db, tid, tmp_path / 'ws')
    manager = make_manager(db)
    reminder = FakeReminderService()
    relay = FakeAsyncRelayService()
    manager.reminder_service = reminder
    manager.relay_service = relay
    recorder = Mock()
    _run_terminal_turn(db, tmp_path / 'ws', manager, tid, assistant_id, plan, recorder)

    # 终态回调与结束回调都被触发，主轮次正常完成。
    assert relay.calls == [(tid, 'error')]
    assert len(reminder.calls) == 1
    payload = reminder.calls[0]
    assert payload['thread_id'] == tid and payload['message_id'] == assistant_id
    assert payload['status'] == 'error' and 'changed_files' in payload
    assert payload['duration_ms'] >= 0 and 'content' in payload and 'error_text' in payload
    assert recorder.call_count == 1
    assert recorder.call_args.args[0]['status'] == 'error'
    # 终态落库：会话 last_status 已收口为 error。
    assert db.get_thread(tid)['last_status'] == 'error'


@pytest.mark.parametrize('auto_ended', [True, False])
def test_run_turn_task_downgrades_only_silence_auto_ended_relay_result(db, tmp_path, monkeypatch, auto_ended):
    """看门狗自动收尾即使 rc=0 也只向接力传 interrupted，正常轮次仍传 done。"""
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: True)
    thread = db.create_thread(title='看门狗接力回调', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    _, assistant_id, plan = _prepare_turn(db, tid, tmp_path / 'ws')
    manager = make_manager(db)
    relay = FakeAsyncRelayService()
    manager.relay_service = relay

    async def fake_execute_cli_once(*, acc, **kwargs):
        acc.content = '已保留的部分结论'
        if auto_ended:
            acc.stage_metrics['silence_watchdog'] = {'state': 'auto_ended', 'draining': False}
        return acc, 0, ''

    manager._execute_cli_once = fake_execute_cli_once
    recorder = Mock()
    manager._controls[tid] = TurnControl('turn-watchdog', 'app-server', lambda _: None)
    asyncio.run(manager._run_turn_task(
        thread_id=tid, assistant_msg_id=assistant_id, user_text='派单任务',
        prior_messages=[], plan=plan, engine='codex', model='', effort='',
        effective_exit='oracle_sg', permission_mode='plan', workspace_dir=str(tmp_path / 'ws'),
        on_turn_finished=recorder))

    assert relay.calls == [(tid, 'interrupted' if auto_ended else 'done')]
    # 回调状态降级不得改变普通会话和消息的原有终态展示。
    assert db.get_thread(tid)['last_status'] == 'done'
    messages = db.list_messages(tid, slim=True)
    assert next(m for m in messages if m['id'] == assistant_id)['status'] == 'done'
    assert recorder.call_args.args[0]['status'] == 'done'


def test_run_turn_task_survives_raising_reminder_and_relay(db, tmp_path, monkeypatch):
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: False)
    thread = db.create_thread(title='回调异常兜底', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    user_id, assistant_id, plan = _prepare_turn(db, tid, tmp_path / 'ws')
    manager = make_manager(db)
    manager.reminder_service = FakeReminderService(raise_error=True)
    manager.relay_service = FakeAsyncRelayService(raise_error=True)
    recorder = Mock()
    # 回调抛异常不得向外传播，也不得破坏主轮次终态收口与队列收尾。
    _run_terminal_turn(db, tmp_path / 'ws', manager, tid, assistant_id, plan, recorder)
    assert recorder.call_count == 1
    assert db.get_thread(tid)['last_status'] == 'error'
    assert manager._controls.get(tid) is None


def test_run_turn_task_survives_raising_start_hook(db, tmp_path, monkeypatch):
    thread = db.create_thread(title='开始回调容错', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    manager = make_manager(db)
    manager.relay_service = FakeAsyncRelayService(raise_error=True)

    async def fake_run_turn_task(self, **kwargs):
        return None

    monkeypatch.setattr(ThreadRunManager, '_run_turn_task', fake_run_turn_task)
    result = asyncio.run(manager.start_turn(thread['id'], '继续', 'codex'))
    assert result['thread']['id'] == thread['id']


def test_intermediate_turn_with_unpaused_queue_skips_relay_completion(db, tmp_path, monkeypatch):
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: True)
    thread = db.create_thread(title='连续队列', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    _, assistant_id, plan = _prepare_turn(db, tid, tmp_path / 'ws')
    manager = make_manager(db)
    relay = FakeAsyncRelayService()
    manager.relay_service = relay
    manager._queued_turns[tid] = [{'text': '下一条'}]
    manager._queue_paused[tid] = False

    async def fake_execute_cli_once(*, acc, **kwargs):
        acc.content = '中间轮完成'
        return acc, 0, ''

    manager._execute_cli_once = fake_execute_cli_once
    manager._controls[tid] = TurnControl('turn-queue', 'app-server', lambda _: None)
    # 阻止测试真实启动下一轮，只验证本轮不应误登记接力结束。
    async def no_next(_tid):
        return None

    manager._start_next_queued = no_next
    asyncio.run(manager._run_turn_task(
        thread_id=tid, assistant_msg_id=assistant_id, user_text='派单任务',
        prior_messages=[], plan=plan, engine='codex', model='', effort='',
        effective_exit='oracle_sg', permission_mode='plan', workspace_dir=str(tmp_path / 'ws')))
    assert relay.calls == []
    assert relay.started == []
    assert db.get_thread(tid)['last_status'] == 'done'


class FakeRelayRunner:
    """接力下游运行器替身：只记录唤醒与广播，不启动真实引擎。"""

    def __init__(self):
        self.enqueued = []
        self.events = []

    def is_running(self, thread_id):
        return False

    async def enqueue_turn(self, thread_id, user_text, **kwargs):
        self.enqueued.append((thread_id, user_text))
        return {'queued': False}

    def broadcast_global(self, event):
        self.events.append(event)


def test_run_turn_task_releases_lease_before_real_relay_claim(db, tmp_path, monkeypatch):
    """正常最后一棒必须在接力回调前释放自身租约，真实原子领取可一次成功。"""
    monkeypatch.setattr('modules.relay_engine.config.HUB_SLOT', 'single')
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: True)
    thread = db.create_thread(title='接力收尾', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    target = db.create_thread(title='接力下游')['id']
    relay = db.create_thread_relay(target, [tid], '接力收尾后启动')
    _, assistant_id, plan = _prepare_turn(db, tid, tmp_path / 'ws')
    manager = make_manager(db)
    runner = FakeRelayRunner()
    service = ThreadRelayService(db, runner)
    manager.relay_service = service

    async def fake_execute_cli_once(*, acc, **kwargs):
        acc.content = '最后一棒已完成'
        return acc, 0, ''

    async def checked_finish(thread_id, status):
        # 回调入口看到的正是已保存变更文件且移出活跃任务后的状态。
        assert tid not in manager._active_tasks
        assert tid not in db.list_live_leased_thread_ids()
        return await original_finish(thread_id, status)

    original_finish = service.handle_upstream_finished
    service.handle_upstream_finished = checked_finish
    manager._execute_cli_once = fake_execute_cli_once

    async def scenario():
        # 模拟 start_turn 已登记运行任务与活跃租约，收尾时由任务自身弹出。
        manager._controls[tid] = TurnControl('turn-relay-lease', 'app-server', lambda _: None)
        db.upsert_run_lease(tid)
        manager._active_tasks[tid] = asyncio.current_task()
        assert tid in db.list_live_leased_thread_ids()
        await manager._run_turn_task(
            thread_id=tid, assistant_msg_id=assistant_id, user_text='派单任务',
            prior_messages=[], plan=plan, engine='codex', model='', effort='',
            effective_exit='oracle_sg', permission_mode='plan', workspace_dir=str(tmp_path / 'ws'))

    asyncio.run(scenario())
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'
    assert len(runner.enqueued) == 1 and runner.enqueued[0][0] == target
    assert tid not in db.list_live_leased_thread_ids()


def test_run_turn_task_keeps_lease_and_delays_relay_with_unpaused_queue(db, tmp_path, monkeypatch):
    """未暂停排队消息时保留运行租约，且不得提前登记上游完成。"""
    monkeypatch.setattr('modules.relay_engine.config.HUB_SLOT', 'single')
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: True)
    thread = db.create_thread(title='队列接力收尾', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    target = db.create_thread(title='队列接力下游')['id']
    relay = db.create_thread_relay(target, [tid], '整段队列结束后再接力')
    _, assistant_id, plan = _prepare_turn(db, tid, tmp_path / 'ws')
    manager = make_manager(db)
    runner = FakeRelayRunner()
    manager.relay_service = ThreadRelayService(db, runner)
    manager._queued_turns[tid] = [{'text': '下一条'}]
    manager._queue_paused[tid] = False

    async def fake_execute_cli_once(*, acc, **kwargs):
        acc.content = '中间轮完成'
        return acc, 0, ''

    async def no_next(_tid):
        return None

    manager._execute_cli_once = fake_execute_cli_once
    manager._start_next_queued = no_next

    async def scenario():
        manager._controls[tid] = TurnControl('turn-queue-lease', 'app-server', lambda _: None)
        db.upsert_run_lease(tid)
        manager._active_tasks[tid] = asyncio.current_task()
        await manager._run_turn_task(
            thread_id=tid, assistant_msg_id=assistant_id, user_text='派单任务',
            prior_messages=[], plan=plan, engine='codex', model='', effort='',
            effective_exit='oracle_sg', permission_mode='plan', workspace_dir=str(tmp_path / 'ws'))

    asyncio.run(scenario())
    assert tid in db.list_live_leased_thread_ids()
    assert runner.enqueued == []
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'waiting' and fresh['completed_ids'] == []


def test_run_turn_task_without_services_still_finishes(db, tmp_path, monkeypatch):
    """未注入 relay/reminder 服务（缺省 None）时轮次收口不受影响。"""
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: False)
    thread = db.create_thread(title='缺省服务', workspace_dir=str(tmp_path / 'ws'), preferred_engine='codex')
    tid = thread['id']
    user_id, assistant_id, plan = _prepare_turn(db, tid, tmp_path / 'ws')
    manager = make_manager(db)
    assert manager.relay_service is None and manager.reminder_service is None
    recorder = Mock()
    _run_terminal_turn(db, tmp_path / 'ws', manager, tid, assistant_id, plan, recorder)
    assert recorder.call_count == 1 and db.get_thread(tid)['last_status'] == 'error'


# ==================== 6) run_openai_chat_agent_turn 顾问位与全量新参数 ====================

def mock_http(monkeypatch, handler):
    factory = httpx.AsyncClient
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kwargs: factory(transport=httpx.MockTransport(handler)))


def test_run_openai_chat_agent_turn_advisor_kwargs(db, work, monkeypatch):
    provider = dict(id='custom_advisortest', protocol='openai', base_url='https://example.test',
                    api_key='test', models=['test-model'], default_model='test-model')
    sys_prompts = []

    def handler(request):
        body = json.loads(request.content)
        sys_prompts.append(body['messages'][0]['content'])
        return httpx.Response(200, json=dict(choices=[dict(message=dict(content='审查结论：通过'))]))

    mock_http(monkeypatch, handler)
    common = dict(provider=provider, model='test-model', effort='', prompt_to_send='主审任务',
                  workspace_dir=str(work), permission_mode='delegate', proxy_url=None,
                  acc=harness.cli.StreamTurnAccumulator('custom_advisortest'), on_progress=lambda: None,
                  is_cancelled=lambda: False, db=db, default_subagent='codex', subagent_depth=2)

    # 全量 4 个顾问位新参数透传：不抛 TypeError，正常完成。
    rc, err = asyncio.run(run_openai_chat_agent_turn(
        advisor_enabled=True, advisor_harness='claude',
        advisor_gate_limit=3, advisor_breaker_pct=30, **common))
    assert rc == 0, err
    # 委托契约与四段派单提示齐备；顾问位条款随 advisor_enabled 出现。
    assert '单轴派单四段提示' in sys_prompts[-1] and 'Non-goals' in sys_prompts[-1]
    assert 'advisor-gate' in sys_prompts[-1] and 'visual_or_tone' in sys_prompts[-1]

    # 未启用顾问位：不出现 advisor-gate 文案。
    rc, err = asyncio.run(run_openai_chat_agent_turn(
        advisor_enabled=False, advisor_harness='',
        advisor_gate_limit=3, advisor_breaker_pct=30, **common))
    assert rc == 0, err
    assert 'advisor-gate' not in sys_prompts[-1]
