# -*- coding: utf-8 -*-
"""跨会话零耗接力引擎（Wait-Then-Run）与独立路由全面单测。

使用临时 HubDatabase + fake runner + FastAPI TestClient，全部数据落在 tmp_path，
不触碰线上库、真实引擎与 db.py / cli_runners.py / http_routes.py。
"""
from __future__ import annotations

# 仅过滤第三方 lark_oapi 在导入时的已知 Python 3.12 弃用噪音，不掩盖本模块警告。
import warnings

warnings.filterwarnings(
    'ignore', category=DeprecationWarning,
    message=r'datetime\.datetime\.utcfromtimestamp\(\) is deprecated.*',
    module=r'lark_oapi(\.|$)')
warnings.filterwarnings(
    'ignore', category=DeprecationWarning,
    message='There is no current event loop', module=r'lark_oapi(\.|$)')

import asyncio
import json
import logging
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules import config
from modules import relay_engine
from modules.agy_quota_probe import (
    _agy_discovered_models,
    agy_model_has_thought_suffix,
    is_placeholder_agy_model,
    list_known_agy_models,
    resolve_safe_model_choice,
)
from modules.db import HubDatabase
from modules.relay_engine import (
    HANDOFF_HEADER_MAX_CHARS,
    MULTI_UPSTREAM_SUMMARY_MAX_CHARS,
    PROMPT_MAX_CHARS,
    SUMMARY_MAX_CHARS,
    ThreadRelayService,
    _clamp_handoff_header,
    _is_noise_changed_path,
    _normalize_prompt,
    build_handoff_context,
    extract_recommended_answers,
)
from modules.relay_routes import register_relay_routes


# ---------------- 测试替身 ----------------

class FakeRunner:
    """假运行器：记录 enqueue_turn / respond_pending_question / broadcast_global 调用。"""

    def __init__(self, *, enqueue_error: Exception | None = None, enqueue_delay: float = 0.0):
        self.enqueued: list[dict] = []
        self.answers: list[dict] = []
        self.events: list[dict] = []
        self.enqueue_error = enqueue_error
        self.enqueue_delay = enqueue_delay
        self.running: set[str] = set()
        self.bumped: list[str] = []

    def is_running(self, thread_id):
        return thread_id in self.running

    def bump_thread_state(self, thread_id):
        self.bumped.append(thread_id)

    async def enqueue_turn(self, thread_id, user_text, **kwargs):
        if self.enqueue_delay:
            await asyncio.sleep(self.enqueue_delay)
        if self.enqueue_error is not None:
            raise self.enqueue_error
        self.enqueued.append({'thread_id': thread_id, 'text': user_text, **kwargs})
        return {'queued': False, 'thread_id': thread_id}

    def respond_pending_question(self, thread_id, question_id, action='submit', answers=None, note=''):
        self.answers.append({'thread_id': thread_id, 'question_id': question_id,
                             'action': action, 'answers': answers})
        return {'ok': True}

    def broadcast_global(self, event):
        self.events.append(event)


class FakePush:
    """假推送底座：记录 notify_task_event 调用。"""

    def __init__(self):
        self.notified: list[dict] = []

    def notify_task_event(self, **kwargs):
        self.notified.append(kwargs)
        return True


class FakeReminder:
    """假提醒服务：记录接力触发 / 阻塞回调。"""

    def __init__(self):
        self.triggered: list[dict] = []
        self.blocked: list[dict] = []

    def notify_relay_triggered(self, relay):
        self.triggered.append(relay)

    def notify_relay_blocked(self, relay):
        self.blocked.append(relay)


# ---------------- 公共工具 ----------------

@pytest.fixture
def db(tmp_path) -> HubDatabase:
    database = HubDatabase(tmp_path / 'relay_engine.db')
    yield database
    database.close()


@pytest.fixture(autouse=True)
def default_main_slot(monkeypatch):
    """普通回调用例默认按主槽运行，蓝绿用例再显式切换槽位与路由状态。"""
    monkeypatch.setattr(config, 'HUB_SLOT', 'single')
    monkeypatch.delenv('HUB_ROUTER_STATE_PATH', raising=False)


def make_service(db: HubDatabase, runner: FakeRunner, **kwargs) -> ThreadRelayService:
    kwargs.setdefault('push_hub', FakePush())
    kwargs.setdefault('reminder_service', FakeReminder())
    kwargs.setdefault('instance_id', 'slot-a')
    return ThreadRelayService(db, runner, **kwargs)


def make_client(db: HubDatabase, service: ThreadRelayService) -> TestClient:
    app = FastAPI()
    register_relay_routes(app, db, service)
    return TestClient(app)


def run(coro):
    return asyncio.run(coro)


def finish_thread(db: HubDatabase, thread_id: str, *, status: str = 'done', duration_ms: int = 65000,
                  content: str = '上游本轮结论', changed_files: list[str] | None = None) -> None:
    """把上游会话推进到终态：写入助手消息、运行状态与可选变更文件。"""
    db.add_message(thread_id, role='assistant', content=content, status=status)
    db.set_thread_run_state(thread_id, last_status=status, last_duration_ms=duration_ms)
    if changed_files:
        db.save_thread_turn_changed_files(thread_id, changed_files)


# ---------------- 续聊回退与广播完整性 ----------------

_RELAY_PAYLOAD_FIELDS = {
    'id', 'relay_id', 'target_thread_id', 'watch_thread_ids', 'watch_titles',
    'completed_ids', 'failed_ids', 'trigger_on', 'auto_accept_recommended',
    'status', 'prompt_preview', 'last_error',
}


def test_restarted_upstream_rolls_back_and_other_completion_does_not_trigger(db):
    target = db.create_thread(title='目标')['id']
    u1 = db.create_thread(title='上游一')['id']
    u2 = db.create_thread(title='上游二')['id']
    relay = db.create_thread_relay(target, [u1, u2], '两路汇合')
    runner = FakeRunner()
    service = make_service(db, runner)
    assert run(service.handle_upstream_finished(u1, 'done')) == []
    assert db.get_thread_relay(relay['id'])['completed_ids'] == [u1]

    runner.events.clear()
    db.set_thread_run_state(u1, last_status='running')
    affected = service.handle_upstream_started(u1)
    assert affected[0]['completed_ids'] == []
    event = runner.events[-1]
    assert event['reason'] == 'upstream_started'
    assert _RELAY_PAYLOAD_FIELDS <= set(event['relays'][0])
    assert event['relays'][0]['watch_titles'] == ['上游一', '上游二']
    assert runner.bumped[-1] == target

    runner.events.clear()
    assert run(service.handle_upstream_finished(u2, 'done')) == []
    assert not runner.enqueued
    progress = [e for e in runner.events if e['reason'] == 'progress']
    assert progress and _RELAY_PAYLOAD_FIELDS <= set(progress[0]['relays'][0])
    db.set_thread_run_state(u1, last_status='done')
    assert run(service.handle_upstream_finished(u1, 'done'))[0]['triggered'] is True


def test_blocked_upstream_restart_and_success_restores_then_triggers(db):
    target = db.create_thread(title='目标')['id']
    upstream = db.create_thread(title='阻塞上游')['id']
    relay = db.create_thread_relay(target, [upstream], '重跑后接力')
    runner = FakeRunner()
    service = make_service(db, runner)
    assert run(service.handle_upstream_finished(upstream, 'error')) == []
    assert db.get_thread_relay(relay['id'])['status'] == 'blocked'
    db.set_thread_run_state(upstream, last_status='running')
    service.handle_upstream_started(upstream)
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'waiting' and fresh['last_error'] == ''
    db.set_thread_run_state(upstream, last_status='done')
    assert run(service.handle_upstream_finished(upstream, 'done'))[0]['triggered'] is True
    assert db.get_thread_relay(relay['id'])['failed_ids'] == []


def test_execute_relay_rejects_running_upstream_and_resets_stale_progress(db):
    target = db.create_thread(title='目标')['id']
    upstream = db.create_thread(title='运行上游')['id']
    relay = db.create_thread_relay(target, [upstream], '不可误触发')
    db.record_relay_upstream_outcome(upstream, 'done')
    runner = FakeRunner()
    runner.running.add(upstream)
    service = make_service(db, runner)
    result = run(service._execute_relay(relay))
    assert result == {'triggered': False, 'reason': 'upstream_running'}
    assert db.get_thread_relay(relay['id'])['completed_ids'] == []
    assert not runner.enqueued
    runner.running.clear()
    db.set_thread_run_state(upstream, last_status='running')
    stale = db.record_relay_upstream_outcome(upstream, 'done')[0]
    assert run(service._execute_relay(stale))['reason'] == 'upstream_running'
    assert db.get_thread_relay(relay['id'])['completed_ids'] == []


def test_execute_relay_rejects_unpaused_queued_upstream(db):
    target = db.create_thread(title='目标')['id']
    upstream = db.create_thread(title='排队上游')['id']
    relay = db.create_thread_relay(target, [upstream], '队列未停不接力')
    db.record_relay_upstream_outcome(upstream, 'done')
    runner = FakeRunner()
    runner._queued_turns = {upstream: [{'text': '继续'}]}
    runner._queue_paused = {}
    runner.is_queue_paused = lambda tid: False
    service = make_service(db, runner)
    assert run(service._execute_relay(relay))['reason'] == 'upstream_running'
    assert db.get_thread_relay(relay['id'])['completed_ids'] == []
    assert not runner.enqueued


def test_tick_corrects_stale_completed_and_failed_markers(db, monkeypatch):
    monkeypatch.setattr(config, 'HUB_SLOT', 'single')
    target = db.create_thread(title='目标')['id']
    upstream = db.create_thread(title='巡检上游')['id']
    done_relay = db.create_thread_relay(target, [upstream], '完成回退')
    db.record_relay_upstream_outcome(upstream, 'done')
    db.set_thread_run_state(upstream, last_status='running')
    runner = FakeRunner()
    service = make_service(db, runner)
    assert run(service.tick()) == 0
    assert db.get_thread_relay(done_relay['id'])['completed_ids'] == []
    assert any(e['reason'] == 'upstream_started' for e in runner.events)

    failed_relay = db.create_thread_relay(target, [upstream], '失败回退')
    db.record_relay_upstream_outcome(upstream, 'error')
    assert db.get_thread_relay(failed_relay['id'])['status'] == 'blocked'
    assert run(service.tick()) == 0
    fresh = db.get_thread_relay(failed_relay['id'])
    assert fresh['status'] == 'waiting' and fresh['failed_ids'] == []
    assert not runner.enqueued


def test_route_changes_broadcast_full_payloads_and_bump(db):
    upstream = db.create_thread(title='路由上游')['id']
    target = db.create_thread(title='路由目标')['id']
    runner = FakeRunner()
    service = make_service(db, runner)
    client = make_client(db, service)
    created = client.post(f'/api/threads/{target}/relays',
                          json={'watch_thread_ids': [upstream], 'prompt': '路由接力'}).json()['relay']
    client.patch(f'/api/threads/{target}/relays/{created["id"]}',
                 json={'prompt': '编辑后的接力'})
    cancelled = client.delete(f'/api/threads/{target}/relays/{created["id"]}').json()['relay']
    assert [e['reason'] for e in runner.events] == ['created', 'updated', 'cancelled']
    for event in runner.events:
        assert _RELAY_PAYLOAD_FIELDS <= set(event['relays'][0])
        assert event['relays'][0]['watch_titles'] == ['路由上游']
    assert runner.events[-1]['relays'][0]['status'] == cancelled['status'] == 'cancelled'
    assert runner.bumped == [target, target, target]


# ---------------- 交接包组装 ----------------

class _NoHandoffReadDB:
    """禁止任何上游读取的测试替身，用于验证 none 模式真实短路。"""

    def _reject(self, *args, **kwargs):
        raise AssertionError('none 模式不应读取上游会话、摘要或文件')

    get_thread = _reject
    list_messages = _reject
    list_threads_last_messages = _reject
    get_thread_turn_changed_files = _reject


class _LinksOnlyDB:
    """仅允许读取标题与终态的测试替身，记录实际查询顺序。"""

    def __init__(self, threads: dict[str, dict]):
        self.threads = threads
        self.read_ids: list[str] = []

    def get_thread(self, thread_id: str) -> dict:
        self.read_ids.append(thread_id)
        return self.threads.get(thread_id, {})

    def _reject(self, *args, **kwargs):
        raise AssertionError('links 模式不应读取摘要、消息或变更文件')

    list_messages = _reject
    list_threads_last_messages = _reject
    get_thread_turn_changed_files = _reject


@pytest.mark.parametrize('mode', [None, 'none'])
def test_handoff_none_returns_only_normalized_prompt_without_reads(mode):
    """缺省与显式 none 都只发规范化指令，保换行且不读取任何上游数据。"""
    relay = {
        'watch_thread_ids': ['u1'],
        'failed_ids': [],
        'prompt': '第一步：分析\r\n\r\n第二步：实现  \n\n\n\n第三步：回归\r\n',
    }
    if mode is not None:
        relay['handoff_mode'] = mode
    context = build_handoff_context(_NoHandoffReadDB(), relay)
    assert context == '第一步：分析\n\n第二步：实现\n\n第三步：回归'
    assert '【跨会话接力交接包】' not in context
    assert '【接力任务指令】' not in context
    assert 'conversation://' not in context


def test_handoff_none_empty_prompt_returns_empty_without_reads():
    """none 模式空指令直接返回空串，不产生任何占位文本。"""
    assert build_handoff_context(
        _NoHandoffReadDB(), {'handoff_mode': 'none', 'prompt': '  \r\n ', 'watch_thread_ids': ['u1']}
    ) == ''


def test_handoff_links_single_success_reads_only_title_and_status():
    """单路成功只输出一行链接，空一行后接原始多行指令。"""
    fake_db = _LinksOnlyDB({
        'u1': {'title': '调研会话', 'last_status': 'done', 'last_duration_ms': 65000},
    })
    context = build_handoff_context(fake_db, {
        'handoff_mode': 'links',
        'watch_thread_ids': ['u1'],
        'failed_ids': [],
        'prompt': '继续实现\n\n完成验证',
    })
    assert context == f'前置会话：[调研会话](conversation://u1)\n\n继续实现\n\n完成验证'
    assert fake_db.read_ids == ['u1']
    assert '【跨会话接力交接包】' not in context and '【接力任务指令】' not in context
    assert '耗时' not in context and '末条摘要' not in context and '变更文件' not in context


def test_handoff_links_multi_upstream_marks_failed_and_terminal_non_done():
    """多路链接按顺序用顿号连接，失败登记与失败终态均紧跟失败标注。"""
    fake_db = _LinksOnlyDB({
        'u1': {'title': '成功上游', 'last_status': 'done'},
        'u2': {'title': '登记失败', 'last_status': 'done'},
        'u3': {'title': '异常终止', 'last_status': 'error'},
    })
    context = build_handoff_context(fake_db, {
        'handoff_mode': 'links',
        'watch_thread_ids': ['u1', 'u2', 'u3'],
        'failed_ids': ['u2'],
        'prompt': '接管',
    })
    assert context == (
        '前置会话：[成功上游](conversation://u1)、'
        '[登记失败](conversation://u2)（失败）、'
        '[异常终止](conversation://u3)（失败）\n\n接管'
    )
    assert fake_db.read_ids == ['u1', 'u2', 'u3']


def test_handoff_links_header_budget_and_empty_watch(monkeypatch):
    """链接头部受总预算保护并附省略号；无盯守对象时只回原始指令。"""
    fake_db = _LinksOnlyDB({'u1': {'title': '超' * 300, 'last_status': 'done'}})
    monkeypatch.setattr(relay_engine, 'HANDOFF_HEADER_MAX_CHARS', 80)
    context = build_handoff_context(fake_db, {
        'handoff_mode': 'links', 'watch_thread_ids': ['u1'], 'prompt': '原指令\n\n第二段',
    })
    header, prompt = context.split('\n\n', 1)
    assert len(header) <= 80
    assert header.startswith('前置会话：') and header.endswith('…')
    assert '\n' not in header
    assert prompt == '原指令\n\n第二段'
    assert build_handoff_context(
        _NoHandoffReadDB(), {'handoff_mode': 'links', 'watch_thread_ids': [], 'prompt': '  仅指令  '}
    ) == '仅指令'


def test_handoff_context_summary_mode_contains_links_summary_and_files(db):
    upstream = db.create_thread(title='调研会话')
    finish_thread(db, upstream['id'], content='调研结论：方案 A 可行',
                  changed_files=['docs/plan.md', 'src/main.py'])
    relay = db.create_thread_relay(
        'tTarget', [upstream['id']], '按调研结论落地实现', handoff_mode='summary')
    context = build_handoff_context(db, relay)
    # 会话标题链接、终态与耗时
    assert f'[调研会话](conversation://{upstream["id"]})' in context
    assert '状态：done（已完成）' in context
    assert '耗时' in context
    # 末条摘要（限长）与变更文件清单
    assert '调研结论：方案 A 可行' in context
    assert 'docs/plan.md' in context and 'src/main.py' in context
    # 衔接用户原定的接力提示词
    assert '【接力任务指令】' in context and '按调研结论落地实现' in context


def test_handoff_context_modes_and_length_guard(db):
    upstream = db.create_thread(title='超长会话')
    finish_thread(db, upstream['id'], content='很长的结论' * 300,
                  changed_files=[f'f{i}.py' for i in range(40)])
    relay = db.create_thread_relay('tT', [upstream['id']], '指令', handoff_mode='summary')
    summary_ctx = build_handoff_context(db, relay)
    assert '末条摘要' in summary_ctx and '变更文件' in summary_ctx
    # 摘要限长防撑爆：140 字 + 省略号
    summary_line = next(line for line in summary_ctx.splitlines() if '末条摘要' in line)
    assert len(summary_line.replace('  末条摘要：', '')) <= 141
    # 变更文件最多展示 5 个，超限附「等共 N 个文件」总览
    files_line = next(line for line in summary_ctx.splitlines() if '变更文件' in line)
    assert files_line.count('.py') == 5
    assert '等共 40 个文件' in files_line
    # 单条文件列表的字符预算（不含「等共」后缀）不超 CHANGED_FILES_MAX_CHARS
    assert files_line.count('、') == 4

    diff_relay = db.create_thread_relay('tT2', [upstream['id']], '指令', handoff_mode='diff_only')
    diff_ctx = build_handoff_context(db, diff_relay)
    assert '变更文件' in diff_ctx and '末条摘要' not in diff_ctx

    minimal_relay = db.create_thread_relay('tT3', [upstream['id']], '指令', handoff_mode='minimal')
    minimal_ctx = build_handoff_context(db, minimal_relay)
    assert f'conversation://{upstream["id"]}' in minimal_ctx
    assert '末条摘要' not in minimal_ctx and '变更文件' not in minimal_ctx


# ---------------- 推荐项解析（绝不盲猜） ----------------

def test_extract_recommended_answers_all_recommended():
    payload = {'id': 'q1', 'questions': [
        {'id': 'qa', 'input_kind': 'choice', 'options': [
            {'id': 'o1', 'value': 'yes', 'label': '方案 A', 'recommended': True},
            {'id': 'o2', 'value': 'no', 'label': '方案 B'},
        ]},
        {'id': 'qb', 'input_kind': 'choice', 'options': [
            {'id': 'o3', 'value': 'fast', 'label': '（推荐）快路径'},
            {'id': 'o4', 'value': 'slow', 'label': '慢路径'},
        ]},
    ]}
    answers = extract_recommended_answers(payload)
    assert answers == {
        'qa': {'selected': ['yes'], 'other_text': ''},
        'qb': {'selected': ['fast'], 'other_text': ''},
    }


def test_extract_recommended_answers_is_recommended_and_single_question_payload():
    # is_recommended 字段兼容
    payload = {'questions': [{'id': 'q', 'options': [
        {'value': 'v1', 'label': 'A', 'is_recommended': True},
        {'value': 'v2', 'label': 'B'},
    ]}]}
    assert extract_recommended_answers(payload) == {'q': {'selected': ['v1'], 'other_text': ''}}
    # 单题 confirm/select 结构：payload 自身即问题定义
    single = {'id': 's1', 'input_kind': 'choice',
              'options': [{'value': 'go', 'label': '继续', 'recommended': True},
                          {'value': 'stop', 'label': '停止'}]}
    assert extract_recommended_answers(single) == {'s1': {'selected': ['go'], 'other_text': ''}}
    # 单题 confirm：recommended=True 明确放行
    confirm = {'id': 'c1', 'input_kind': 'confirm', 'recommended': True}
    assert extract_recommended_answers(confirm) == {'c1': {'selected': [True], 'other_text': ''}}


def test_extract_recommended_answers_never_guesses_when_missing():
    # 任意一题缺推荐项 → 整体返回 None
    partial = {'questions': [
        {'id': 'a', 'options': [{'value': 'x', 'label': 'A', 'recommended': True}]},
        {'id': 'b', 'options': [{'value': 'y', 'label': 'B'}, {'value': 'z', 'label': 'C'}]},
    ]}
    assert extract_recommended_answers(partial) is None
    # 全部无推荐 → None
    none_marked = {'questions': [{'id': 'q', 'options': [{'value': 'x', 'label': 'A'}]}]}
    assert extract_recommended_answers(none_marked) is None
    # 文本题 / 无选项题 → None
    assert extract_recommended_answers({'questions': [{'id': 't', 'input_kind': 'text'}]}) is None
    # confirm 缺 recommended → None
    assert extract_recommended_answers({'questions': [{'id': 'c', 'input_kind': 'confirm'}]}) is None
    # 单选出现多个推荐项无法唯一确定 → None
    ambiguous = {'questions': [{'id': 'm', 'options': [
        {'value': 'a', 'label': 'A', 'recommended': True},
        {'value': 'b', 'label': 'B', 'recommended': True},
    ]}]}
    assert extract_recommended_answers(ambiguous) is None
    # 多选题：两个推荐项都选
    multi = {'questions': [{'id': 'ms', 'multi_select': True, 'options': [
        {'value': 'a', 'label': 'A', 'recommended': True},
        {'value': 'b', 'label': 'B', 'recommended': True},
        {'value': 'c', 'label': 'C'},
    ]}]}
    assert extract_recommended_answers(multi) == {'ms': {'selected': ['a', 'b'], 'other_text': ''}}
    # 空 payload → None
    assert extract_recommended_answers({}) is None


# ---------------- 单路与多路 Fan-in 接力 ----------------

def test_default_none_relay_enqueues_only_normalized_prompt(db):
    """默认接力触发下游时只发规范化指令，不夹带历史交接内容。"""
    upstream = db.create_thread(title='默认模式上游')
    target = db.create_thread(title='默认模式下游')
    prompt = '第一步：继续处理\n\n第二步：回归验证'
    relay = db.create_thread_relay(target['id'], [upstream['id']], prompt)
    runner = FakeRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'], content='不应夹带的摘要', changed_files=['不应夹带.py'])

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert results[0]['triggered'] is True
    assert db.get_thread_relay(relay['id'])['handoff_mode'] == 'none'
    assert runner.enqueued[0]['text'] == prompt


def test_single_relay_triggers_downstream_with_full_handoff(db):
    upstream = db.create_thread(title='调研上游')
    target = db.create_thread(title='执行下游')
    relay = db.create_thread_relay(
        target['id'], [upstream['id']], '继续完成实现', handoff_mode='summary')
    runner = FakeRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'], content='调研结论已就绪', changed_files=['docs/plan.md'])

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'triggered' and fresh['triggered_at'] > 0 and fresh['last_error'] == ''
    assert len(runner.enqueued) == 1
    call = runner.enqueued[0]
    assert call['thread_id'] == target['id']
    assert '继续完成实现' in call['text']
    assert f'[调研上游](conversation://{upstream["id"]})' in call['text']
    assert 'docs/plan.md' in call['text']
    # 读取目标会话偏好唤醒下游
    assert call['engine'] == target['preferred_engine']
    assert call['workspace_dir'] == target['workspace_dir']
    # 触发通知：reminder 回调 + push + relay_updated 广播
    assert len(service.reminder_service.triggered) == 1
    assert any(n.get('status') == 'triggered' for n in service.push_hub.notified)
    assert any(e.get('type') == 'relay_updated' and e.get('reason') == 'triggered' for e in runner.events)


def test_fan_in_requires_all_upstreams_before_trigger(db):
    target = db.create_thread(title='汇合下游')
    u1 = db.create_thread(title='上游一')
    u2 = db.create_thread(title='上游二')
    relay = db.create_thread_relay(
        target['id'], [u1['id'], u2['id']], '两路齐活再开工', handoff_mode='summary')
    runner = FakeRunner()
    service = make_service(db, runner)
    finish_thread(db, u1['id'])

    # 仅一路完成：未齐活，不触发。
    first = run(service.handle_upstream_finished(u1['id'], 'done'))
    assert first == [] and runner.enqueued == []
    mid = db.get_thread_relay(relay['id'])
    assert mid['status'] == 'waiting' and mid['completed_ids'] == [u1['id']]

    # 第二路完成：齐活触发，交接包包含两路上游。
    second = run(service.handle_upstream_finished(u2['id'], 'done'))
    assert len(second) == 1 and second[0]['triggered'] is True
    assert len(runner.enqueued) == 1
    text = runner.enqueued[0]['text']
    assert f'conversation://{u1["id"]}' in text and f'conversation://{u2["id"]}' in text
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'


def test_trigger_on_done_blocks_on_upstream_failure_with_notifications(db):
    target = db.create_thread(title='目标')
    u1 = db.create_thread(title='上游一')
    u2 = db.create_thread(title='上游二')
    relay = db.create_thread_relay(target['id'], [u1['id'], u2['id']], '要求全绿')
    runner = FakeRunner()
    service = make_service(db, runner)

    executed = run(service.handle_upstream_finished(u1['id'], 'error'))
    # done 触发遇失败转 blocked：不触发、不唤醒下游，但发阻塞通知并广播。
    assert executed == [] and runner.enqueued == []
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'blocked' and u1['id'] in fresh['last_error']
    assert len(service.reminder_service.blocked) == 1
    assert any(n.get('status') == 'blocked' for n in service.push_hub.notified)
    assert any(e.get('type') == 'relay_updated' and e.get('reason') == 'blocked' for e in runner.events)
    # blocked 后另一路结束不再推进。
    assert run(service.handle_upstream_finished(u2['id'], 'done')) == []
    assert len(runner.enqueued) == 0


def test_trigger_on_any_end_tolerates_failure_and_takes_over(db):
    target = db.create_thread(title='接管下游')
    u1 = db.create_thread(title='失败上游')
    u2 = db.create_thread(title='成功上游')
    relay = db.create_thread_relay(target['id'], [u1['id'], u2['id']], 'any_end 照常接管',
                                   trigger_on='any_end', handoff_mode='summary')
    runner = FakeRunner()
    service = make_service(db, runner)

    assert run(service.handle_upstream_finished(u1['id'], 'interrupted')) == []
    assert db.get_thread_relay(relay['id'])['status'] == 'waiting'
    results = run(service.handle_upstream_finished(u2['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'triggered'
    assert fresh['failed_ids'] == [u1['id']] and fresh['completed_ids'] == [u2['id']]
    # 交接包把失败上游标注出来。
    text = runner.enqueued[0]['text']
    assert f'conversation://{u1["id"]}' in text and '失败' in text


def test_execute_relay_error_marks_failed(db):
    target = db.create_thread(title='目标')
    upstream = db.create_thread(title='上游')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '指令')
    runner = FakeRunner(enqueue_error=RuntimeError('引擎不可用'))
    service = make_service(db, runner)
    finish_thread(db, upstream['id'])
    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1
    assert results[0]['triggered'] is False and results[0]['reason'] == 'error'
    assert '引擎不可用' in results[0]['error']
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'failed' and '引擎不可用' in fresh['last_error']
    assert fresh['lease_instance_id'] == '' and fresh['lease_until'] == 0
    assert relay['id'] not in service._dispatching_relay_ids
    assert any(e.get('type') == 'relay_updated' and e.get('reason') == 'failed' for e in runner.events)


# ---------------- 自动采纳推荐项 ----------------

def test_auto_accept_submits_only_when_all_recommended(db):
    upstream = db.create_thread(title='会提问的上游')
    target = db.create_thread(title='等待的下游')
    db.create_thread_relay(target['id'], [upstream['id']], '自动放行', auto_accept_recommended=True)
    runner = FakeRunner()
    service = make_service(db, runner)

    good_payload = {'id': 'q_live_1', 'questions': [
        {'id': 'qa', 'input_kind': 'choice', 'options': [
            {'value': 'yes', 'label': '方案 A', 'recommended': True},
            {'value': 'no', 'label': '方案 B'},
        ]},
        {'id': 'qb', 'input_kind': 'confirm', 'recommended': True},
    ]}
    assert service.maybe_auto_accept_question(upstream['id'], good_payload) is True
    assert len(runner.answers) == 1
    submitted = runner.answers[0]
    assert submitted['thread_id'] == upstream['id']
    assert submitted['question_id'] == 'q_live_1'
    assert submitted['action'] == 'submit'
    assert submitted['answers'] == {
        'qa': {'selected': ['yes'], 'other_text': ''},
        'qb': {'selected': [True], 'other_text': ''},
    }

    # 第二题缺推荐项：绝不瞎猜，不放行。
    bad_payload = {'id': 'q_live_2', 'questions': [
        {'id': 'qa', 'options': [{'value': 'x', 'label': 'A', 'recommended': True}]},
        {'id': 'qb', 'options': [{'value': 'y', 'label': 'B'}]},
    ]}
    assert service.maybe_auto_accept_question(upstream['id'], bad_payload) is False
    assert len(runner.answers) == 1

    # 未被盯守的会话不放行。
    stranger = db.create_thread(title='无关会话')
    assert service.maybe_auto_accept_question(stranger['id'], good_payload) is False
    assert len(runner.answers) == 1


def test_auto_accept_disabled_relay_not_watched(db):
    upstream = db.create_thread(title='上游')
    target = db.create_thread(title='下游')
    # 未开启 auto_accept_recommended：盯守集合为空，不放行。
    db.create_thread_relay(target['id'], [upstream['id']], '不开自动采纳')
    runner = FakeRunner()
    service = make_service(db, runner)
    payload = {'id': 'q1', 'questions': [
        {'id': 'qa', 'options': [{'value': 'x', 'label': 'A', 'recommended': True}]}]}
    assert service.maybe_auto_accept_question(upstream['id'], payload) is False
    assert runner.answers == []


# ---------------- 兜底巡检补漏（跨槽重启） ----------------

def test_tick_recovers_missed_terminal_upstream(db, monkeypatch):
    # 钉住主槽判定，避免宿主环境注入 HUB_SLOT 使测试依赖真实路由状态文件。
    monkeypatch.setattr(config, 'HUB_SLOT', 'single')
    target = db.create_thread(title='目标')
    upstream = db.create_thread(title='上游')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '补漏触发')
    runner = FakeRunner()
    service = make_service(db, runner)
    # 模拟重启丢事件：上游已到终态但从未经过 handle_upstream_finished。
    finish_thread(db, upstream['id'], status='done', changed_files=['a.py'])
    assert run(service.tick()) == 1
    assert len(runner.enqueued) == 1 and '补漏触发' in runner.enqueued[0]['text']
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'
    # 幂等：齐活规则已推进，二次 tick 不再触发。
    assert run(service.tick()) == 0
    assert len(runner.enqueued) == 1


def test_tick_ignores_idle_upstream_and_non_main_slot(db, tmp_path, monkeypatch):
    # 先钉住 single 主槽，保证 idle 上游判定不依赖宿主环境。
    monkeypatch.setattr(config, 'HUB_SLOT', 'single')
    target = db.create_thread(title='目标')
    upstream = db.create_thread(title='从未运行的上游')
    db.create_thread_relay(target['id'], [upstream['id']], '不应触发')
    runner = FakeRunner()
    service = make_service(db, runner)
    # last_status='idle'（从未运行）不是终态，不补记不触发。
    db.set_thread_run_state(upstream['id'], last_status='idle')
    assert run(service.tick()) == 0
    assert runner.enqueued == []

    # 非主槽（router_state 缺失或指向别槽）不执行兜底巡检。
    finish_thread(db, upstream['id'], status='done')
    monkeypatch.setattr(config, 'HUB_SLOT', 'green')
    empty_dir = tmp_path / 'runtime_empty'
    empty_dir.mkdir()
    non_main = ThreadRelayService(db, FakeRunner(), instance_id='slot-green-1', runtime_dir=empty_dir)
    assert run(non_main.tick()) == 0

    # router_state 指向本槽（green）时恢复巡检并补漏触发。
    state_dir = tmp_path / 'runtime_green'
    state_dir.mkdir()
    (state_dir / 'router_state.json').write_text(json.dumps({'active_slot': 'green'}))
    main_green = ThreadRelayService(db, runner, instance_id='slot-green-2', runtime_dir=state_dir)
    assert main_green.can_claim() is True
    assert run(main_green.tick()) == 1
    assert len(runner.enqueued) == 1


@pytest.mark.parametrize('trigger_on,outcomes', [
    ('done', ['done', 'done']),
    ('any_end', ['error', 'done']),
])
def test_tick_recovers_waiting_relay_blocked_by_upstream_lease(
        db, monkeypatch, trigger_on, outcomes):
    """齐活进度已落库但被上游自身租约挡住时，租约释放后巡检仍能补触发。"""
    monkeypatch.setattr(config, 'HUB_SLOT', 'single')
    target = db.create_thread(title='补触发下游')['id']
    upstreams = [db.create_thread(title=f'补触发上游 {i}')['id'] for i in range(2)]
    relay = db.create_thread_relay(
        target, upstreams, '租约释放后接力', trigger_on=trigger_on)
    runner = FakeRunner()
    service = make_service(db, runner)
    for upstream, outcome in zip(upstreams, outcomes):
        finish_thread(db, upstream, status=outcome)
        db.record_relay_upstream_outcome(upstream, outcome)
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'waiting'
    assert set(fresh['completed_ids']) | set(fresh['failed_ids']) == set(upstreams)

    # 模拟最后一棒已结束但心跳租约仍在：原子领取必须继续拒绝，不能绕过保护。
    db.upsert_run_lease(upstreams[0])
    assert run(service.tick()) == 0
    assert db.get_thread_relay(relay['id'])['status'] == 'waiting'
    assert runner.enqueued == []

    # 运行租约释放后，同一 waiting 规则由下一次巡检补触发，且后续巡检幂等。
    db.delete_run_lease(upstreams[0])
    assert run(service.tick()) == 1
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'
    assert len(runner.enqueued) == 1
    assert run(service.tick()) == 0
    assert len(runner.enqueued) == 1


def test_drained_slot_only_records_progress_then_new_main_tick_triggers_once(
        db, tmp_path, monkeypatch):
    """蓝绿排空旧槽不得本地启动下游，新主槽巡检接手且不会重复触发。"""
    monkeypatch.delenv('HUB_ROUTER_STATE_PATH', raising=False)
    monkeypatch.setattr(config, 'HUB_SLOT', 'blue')
    old_runtime = tmp_path / 'old_blue_runtime'
    old_runtime.mkdir()
    target = db.create_thread(title='切槽下游')['id']
    upstream = db.create_thread(title='切槽上游')['id']
    relay = db.create_thread_relay(target, [upstream], '新主槽接手')
    finish_thread(db, upstream)
    old_runner = FakeRunner()
    old_slot = ThreadRelayService(
        db, old_runner, instance_id='old-blue', runtime_dir=old_runtime)
    assert old_slot.can_claim() is False
    assert run(old_slot.handle_upstream_finished(upstream, 'done')) == []
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'waiting' and fresh['completed_ids'] == [upstream]
    assert old_runner.enqueued == []
    assert any(e.get('type') == 'relay_updated' and e.get('reason') == 'progress'
               for e in old_runner.events)

    # 路由切到新主槽后，由新槽 tick 原子领取旧槽落库的齐活规则。
    monkeypatch.setattr(config, 'HUB_SLOT', 'green')
    new_runtime = tmp_path / 'new_green_runtime'
    new_runtime.mkdir()
    (new_runtime / 'router_state.json').write_text(json.dumps({'active_slot': 'green'}))
    new_runner = FakeRunner()
    new_slot = ThreadRelayService(
        db, new_runner, instance_id='new-green', runtime_dir=new_runtime)
    assert new_slot.can_claim() is True
    assert run(new_slot.tick()) == 1
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'
    assert old_runner.enqueued == [] and len(new_runner.enqueued) == 1
    assert run(new_slot.tick()) == 0
    assert len(new_runner.enqueued) == 1


# ---------------- 静默看门狗假完成防护 ----------------

WATCHDOG_NOTE = '因静默超时（疑似残留后台进程）已自动结束本轮挂起'


def finish_watchdog_thread(db: HubDatabase, thread_id: str, *, marker: str) -> None:
    """模拟看门狗以 rc=0 收尾：消息与线程状态仍是 done，但指标或尾注暴露真相。"""
    msg = db.add_message(
        thread_id, role='assistant', status='done',
        content='已保留的部分结论\n\n' + (WATCHDOG_NOTE if marker == 'note' else ''))
    if marker == 'metrics':
        db.update_message(msg['id'], stage_metrics={
            'silence_watchdog': {'state': 'auto_ended', 'draining': False}})
    db.set_thread_run_state(thread_id, last_status='done')


@pytest.mark.parametrize('marker', ['metrics', 'note'])
@pytest.mark.parametrize('entry', ['callback', 'tick'])
def test_silence_auto_ended_done_blocks_done_relay(db, monkeypatch, marker, entry):
    """回调与重启兜底巡检都不得把看门狗自动收尾的 done 放行为正常完成。"""
    monkeypatch.setattr(config, 'HUB_SLOT', 'single')
    target = db.create_thread(title='下游')
    upstream = db.create_thread(title='看门狗上游')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '完成后才接力')
    runner = FakeRunner()
    service = make_service(db, runner)
    finish_watchdog_thread(db, upstream['id'], marker=marker)

    # 即使传入 done、DB last_status=done，命中指标或尾注也应按 interrupted 登记。
    result = (run(service.handle_upstream_finished(upstream['id'], 'done'))
              if entry == 'callback' else run(service.tick()))
    assert result in ([], 0)
    assert runner.enqueued == []
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'blocked' and fresh['failed_ids'] == [upstream['id']]
    assert fresh['completed_ids'] == []
    # 两条推进路径都必须发送阻塞提醒、推送与 relay_updated 广播。
    assert len(service.reminder_service.blocked) == 1
    assert any(n.get('status') == 'blocked' for n in service.push_hub.notified)
    assert any(e.get('type') == 'relay_updated' and e.get('reason') == 'blocked'
               for e in runner.events)
    # 单轴修复不篡改普通会话状态，历史假完成仍保持原值。
    assert db.get_thread(upstream['id'])['last_status'] == 'done'


def test_silence_auto_ended_then_normal_done_allows_new_relay(db):
    """只检查最新助手消息：后续用户续聊正常完成后，新接力可正常触发。"""
    target = db.create_thread(title='下游')
    upstream = db.create_thread(title='续聊上游')
    finish_watchdog_thread(db, upstream['id'], marker='metrics')
    db.add_message(upstream['id'], role='user', content='继续处理', status='done')
    finish_thread(db, upstream['id'], content='续聊已正常完成')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '续聊后接力')
    runner = FakeRunner()
    service = make_service(db, runner)

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'
    assert db.get_thread_relay(relay['id'])['failed_ids'] == []
    assert len(runner.enqueued) == 1


def test_silence_auto_ended_any_end_records_failure_and_triggers(db):
    """any_end 接力可接管失败上游，但必须把看门狗轮次记入 failed_ids。"""
    target = db.create_thread(title='接管下游')
    upstream = db.create_thread(title='看门狗上游')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '无论成败都接管',
                                   trigger_on='any_end')
    runner = FakeRunner()
    service = make_service(db, runner)
    finish_watchdog_thread(db, upstream['id'], marker='metrics')

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'triggered'
    assert fresh['failed_ids'] == [upstream['id']] and fresh['completed_ids'] == []
    assert len(runner.enqueued) == 1


def test_silence_status_resolution_handles_mock_db_variants():
    """旧 mock 无 slim 参数、缺列表方法或空消息时均安全降级不抛错。"""
    class LegacyMockDB:
        def list_messages(self, thread_id):
            return [{'role': 'assistant', 'content': WATCHDOG_NOTE}]

    service = ThreadRelayService.__new__(ThreadRelayService)
    service.db = LegacyMockDB()
    assert service._resolve_upstream_relay_status('wid', 'done') == 'interrupted'
    service.db = object()
    assert service._resolve_upstream_relay_status('wid', 'done') == 'done'
    service.db = SimpleNamespace(list_messages=lambda *args, **kwargs: [])
    assert service._resolve_upstream_relay_status('wid', 'done') == 'done'


# ---------------- 原子租约防双槽双发 ----------------

def test_claim_lease_mutex_prevents_double_send(db):
    target = db.create_thread(title='目标')
    upstream = db.create_thread(title='上游')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '只能发一次')
    runner_a = FakeRunner(enqueue_delay=0.05)
    runner_b = FakeRunner()
    service_a = ThreadRelayService(db, runner_a, instance_id='slot-blue')
    service_b = ThreadRelayService(db, runner_b, instance_id='slot-green')
    relay_dict = db.get_thread_relay(relay['id'])
    finish_thread(db, upstream['id'])
    # 模拟已登记齐活后的陈旧快照被蓝绿双槽并发消费。
    relay_dict = db.record_relay_upstream_outcome(upstream['id'], 'done')[0]

    # 模拟同一齐活事件被蓝绿双槽并发消费。
    async def both():
        return await asyncio.gather(
            service_a._execute_relay(relay_dict), service_b._execute_relay(relay_dict))

    result_a, result_b = asyncio.run(both())
    triggered = [r for r in (result_a, result_b) if r.get('triggered')]
    busy = [r for r in (result_a, result_b) if r.get('reason') == 'lease_busy']
    assert len(triggered) == 1 and len(busy) == 1
    assert len(runner_a.enqueued) + len(runner_b.enqueued) == 1
    # 先抢到租约的槽是 blue。
    fresh = db.get_thread_relay(relay['id'])
    assert fresh['status'] == 'triggered'
    assert triggered[0]['relay']['lease_instance_id'] == 'slot-blue'


# ---------------- 立即强制触发 ----------------

def test_trigger_relay_now_forces_waiting_and_blocked(db):
    target = db.create_thread(title='目标')
    upstream = db.create_thread(title='上游')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '不等了')
    runner = FakeRunner()
    service = make_service(db, runner)
    # 上游仍在运行中也允许强制触发。
    db.set_thread_run_state(upstream['id'], last_status='running')
    result = run(service.trigger_relay_now(relay['id']))
    assert result['triggered'] is True
    assert len(runner.enqueued) == 1 and '不等了' in runner.enqueued[0]['text']
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'

    # blocked 规则同样可以立即强制触发。
    blocked_relay = db.create_thread_relay(target['id'], [upstream['id']], '阻塞后手动放行')
    db.record_relay_upstream_outcome(upstream['id'], 'error')
    assert db.get_thread_relay(blocked_relay['id'])['status'] == 'blocked'
    result2 = run(service.trigger_relay_now(blocked_relay['id']))
    assert result2['triggered'] is True
    assert len(runner.enqueued) == 2

    # 已触发的规则不可重复立即触发；不存在的规则报 KeyError。
    with pytest.raises(ValueError):
        run(service.trigger_relay_now(relay['id']))
    with pytest.raises(KeyError):
        run(service.trigger_relay_now('missing'))


# ---------------- REST API 闭环 ----------------

def test_api_create_list_and_thread_scope(db):
    upstream = db.create_thread(title='上游 A')
    target = db.create_thread(title='下游 B')
    runner = FakeRunner()
    service = make_service(db, runner)
    client = make_client(db, service)

    resp = client.post(f'/api/threads/{target["id"]}/relays',
                       json={'watch_thread_ids': [upstream['id']], 'prompt': '接力指令'})
    assert resp.status_code == 200
    body = resp.json()
    relay = body['relay']
    assert relay['status'] == 'waiting'
    assert relay['handoff_mode'] == 'none'
    assert relay['watch_thread_ids'] == [upstream['id']]
    assert body['target_thread']['id'] == target['id']

    # GET /api/relays：列表 + 标题映射 + 过滤
    listing = client.get('/api/relays').json()
    assert [r['id'] for r in listing['relays']] == [relay['id']]
    assert listing['titles'][upstream['id']] == '上游 A'
    assert listing['titles'][target['id']] == '下游 B'
    assert client.get('/api/relays', params={'status': 'triggered'}).json()['relays'] == []
    assert len(client.get('/api/relays', params={'status': 'waiting'}).json()['relays']) == 1
    assert len(client.get('/api/relays', params={'watch_thread_id': upstream['id']}).json()['relays']) == 1
    assert client.get('/api/relays', params={'target_thread_id': upstream['id']}).json()['relays'] == []

    # GET 会话维度：目标视角与上游视角都能看到这条规则。
    as_target = client.get(f'/api/threads/{target["id"]}/relays').json()
    as_watch = client.get(f'/api/threads/{upstream["id"]}/relays').json()
    assert [r['id'] for r in as_target['relays']] == [relay['id']]
    assert [r['id'] for r in as_watch['relays']] == [relay['id']]


def test_api_handoff_mode_defaults_links_and_invalid_values(db):
    """两类创建接口均默认 none，显式 links 生效，非法模式返回 400。"""
    upstream = db.create_thread(title='模式上游')
    target = db.create_thread(title='模式目标')
    runner = FakeRunner()
    service = make_service(db, runner)
    client = make_client(db, service)

    default_relay = client.post(
        f'/api/threads/{target["id"]}/relays',
        json={'watch_thread_ids': [upstream['id']], 'prompt': '默认仅指令'})
    assert default_relay.status_code == 200
    assert default_relay.json()['relay']['handoff_mode'] == 'none'

    empty_relay = client.post(
        f'/api/threads/{target["id"]}/relays',
        json={'watch_thread_ids': [upstream['id']], 'prompt': '空值回退', 'handoff_mode': ''})
    assert empty_relay.status_code == 200
    assert empty_relay.json()['relay']['handoff_mode'] == 'none'

    links_relay = client.post(
        f'/api/threads/{target["id"]}/relays',
        json={'watch_thread_ids': [upstream['id']], 'prompt': '附链接', 'handoff_mode': 'links'})
    assert links_relay.status_code == 200
    assert links_relay.json()['relay']['handoff_mode'] == 'links'
    assert client.post(
        f'/api/threads/{target["id"]}/relays',
        json={'watch_thread_ids': [upstream['id']], 'prompt': '非法', 'handoff_mode': 'bad'}
    ).status_code == 400

    quick_default = client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [upstream['id']], 'prompt': '快捷默认'})
    assert quick_default.status_code == 200
    assert quick_default.json()['relay']['handoff_mode'] == 'none'
    quick_links = client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [upstream['id']], 'prompt': '快捷链接',
        'handoff_mode': 'links'})
    assert quick_links.status_code == 200
    assert quick_links.json()['relay']['handoff_mode'] == 'links'
    assert client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [upstream['id']], 'prompt': '快捷非法',
        'handoff_mode': 'bad'}).status_code == 400


def test_api_create_target_quick_relay_inherits_prefs(db, tmp_path):
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    upstream = db.create_thread(title='源会话', workspace_dir=str(workspace), preferred_engine='codex',
                                preferred_model='m-1', preferred_effort='high',
                                permission_mode='plan')
    runner = FakeRunner()
    service = make_service(db, runner)
    client = make_client(db, service)

    resp = client.post(f'/api/threads/{upstream["id"]}/relays',
                       json={'prompt': '接着上游继续', 'create_target': True})
    assert resp.status_code == 200
    body = resp.json()
    target_thread = body['target_thread']
    relay = body['relay']
    # 中文标题『接力 · <上游标题>』并继承工作区与偏好。
    assert target_thread['title'] == '接力 · 源会话'
    assert target_thread['workspace_dir'] == str(workspace)
    assert target_thread['preferred_engine'] == 'codex'
    assert target_thread['preferred_model'] == 'm-1'
    assert target_thread['preferred_effort'] == 'high'
    assert target_thread['permission_mode'] == 'plan'
    # 绑定 waiting 接力规则，上游 = thread_id（合并额外盯守需存在）。
    assert relay['target_thread_id'] == target_thread['id']
    assert relay['watch_thread_ids'] == [upstream['id']]
    assert relay['status'] == 'waiting'
    assert relay['handoff_mode'] == 'none'

    # 额外盯守对象合并去重。
    extra = db.create_thread(title='额外上游')
    resp2 = client.post(f'/api/threads/{upstream["id"]}/relays',
                        json={'prompt': 'x', 'create_target': True,
                              'watch_thread_ids': [extra['id'], upstream['id']]})
    relay2 = resp2.json()['relay']
    assert relay2['watch_thread_ids'] == [upstream['id'], extra['id']]

    # 快捷创建的下游立即被接力唤醒（API 全闭环）。
    finish_thread(db, upstream['id'], content='上游完成')
    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    assert runner.enqueued[0]['thread_id'] == target_thread['id']


def test_api_validation_cycle_and_not_found(db):
    a = db.create_thread(title='A')
    b = db.create_thread(title='B')
    runner = FakeRunner()
    service = make_service(db, runner)
    client = make_client(db, service)

    # 必填项缺失 / 会话不存在
    assert client.post(f'/api/threads/{b["id"]}/relays',
                       json={'watch_thread_ids': [a['id']], 'prompt': ''}).status_code == 400
    assert client.post(f'/api/threads/{b["id"]}/relays',
                       json={'watch_thread_ids': [], 'prompt': 'x'}).status_code == 400
    assert client.post('/api/threads/ghost/relays',
                       json={'watch_thread_ids': [a['id']], 'prompt': 'x'}).status_code == 404
    assert client.post(f'/api/threads/{b["id"]}/relays',
                       json={'watch_thread_ids': ['ghost'], 'prompt': 'x'}).status_code == 404

    # 环校验：A 等 B 已建立后，再让 B 等 A → 400
    first = client.post(f'/api/threads/{a["id"]}/relays',
                        json={'watch_thread_ids': [b['id']], 'prompt': 'A 等 B'})
    assert first.status_code == 200
    cycle = client.post(f'/api/threads/{b["id"]}/relays',
                        json={'watch_thread_ids': [a['id']], 'prompt': 'B 等 A'})
    assert cycle.status_code == 400
    relay = first.json()['relay']

    # PATCH：等待中可编辑
    patched = client.patch(f'/api/threads/{a["id"]}/relays/{relay["id"]}',
                           json={'prompt': '新指令', 'handoff_mode': 'diff_only',
                                 'trigger_on': 'any_end', 'auto_accept_recommended': True})
    assert patched.status_code == 200
    updated = patched.json()['relay']
    assert updated['prompt'] == '新指令' and updated['handoff_mode'] == 'diff_only'
    assert updated['trigger_on'] == 'any_end' and updated['auto_accept_recommended'] is True
    # PATCH 可在 none / links 之间切换，且非法枚举仍被拒绝。
    switched_links = client.patch(
        f'/api/threads/{a["id"]}/relays/{relay["id"]}', json={'handoff_mode': 'links'})
    assert switched_links.status_code == 200
    assert switched_links.json()['relay']['handoff_mode'] == 'links'
    switched_none = client.patch(
        f'/api/threads/{a["id"]}/relays/{relay["id"]}', json={'handoff_mode': 'none'})
    assert switched_none.status_code == 200
    assert switched_none.json()['relay']['handoff_mode'] == 'none'
    # PATCH 非法枚举 → 400；上游不存在 → 404；规则不存在 → 404
    assert client.patch(f'/api/threads/{a["id"]}/relays/{relay["id"]}',
                        json={'handoff_mode': 'bad'}).status_code == 400
    assert client.patch(f'/api/threads/{a["id"]}/relays/{relay["id"]}',
                        json={'watch_thread_ids': ['ghost']}).status_code == 404
    assert client.patch(f'/api/threads/{a["id"]}/relays/ghost',
                        json={'prompt': 'x'}).status_code == 404

    # 转 blocked 后 PATCH 拒绝编辑（仅等待中的接力可编辑）。
    # 注意上面 PATCH 已把原规则 trigger_on 改为 any_end（失败不阻塞），
    # 因此这里另建一条 trigger_on='done' 的规则制造 blocked 场景。
    blocked_relay = db.create_thread_relay(a['id'], [b['id']], '要求全绿')
    db.record_relay_upstream_outcome(b['id'], 'error')
    assert db.get_thread_relay(blocked_relay['id'])['status'] == 'blocked'
    assert client.patch(f'/api/threads/{a["id"]}/relays/{blocked_relay["id"]}',
                        json={'prompt': 'x'}).status_code == 400

    # DELETE：取消等待 → ok；再次取消 → 404
    deleted = client.delete(f'/api/threads/{a["id"]}/relays/{relay["id"]}')
    assert deleted.status_code == 200 and deleted.json()['ok'] is True
    assert deleted.json()['relay']['status'] == 'cancelled'
    assert client.delete(f'/api/threads/{a["id"]}/relays/{relay["id"]}').status_code == 404
    assert client.delete(f'/api/threads/{a["id"]}/relays/ghost').status_code == 404


def test_api_trigger_now_endpoint(db):
    upstream = db.create_thread(title='上游')
    target = db.create_thread(title='目标')
    runner = FakeRunner()
    service = make_service(db, runner)
    client = make_client(db, service)

    relay = db.create_thread_relay(target['id'], [upstream['id']], '立即触发')
    db.set_thread_run_state(upstream['id'], last_status='running')  # 上游未结束

    resp = client.post(f'/api/threads/{target["id"]}/relays/{relay["id"]}/trigger-now')
    assert resp.status_code == 200
    assert resp.json()['triggered'] is True
    assert len(runner.enqueued) == 1 and runner.enqueued[0]['thread_id'] == target['id']
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'

    # 已触发规则再触发 → 400；不存在 → 404；目标不匹配 → 404
    assert client.post(f'/api/threads/{target["id"]}/relays/{relay["id"]}/trigger-now').status_code == 400
    assert client.post(f'/api/threads/{target["id"]}/relays/ghost/trigger-now').status_code == 404
    assert client.post(f'/api/threads/{upstream["id"]}/relays/{relay["id"]}/trigger-now').status_code == 404


def test_api_closure_create_then_auto_trigger(db):
    """API 创建 → 上游结束 → 引擎自动触发下游的端到端闭环。"""
    upstream = db.create_thread(title='端到端上游')
    target = db.create_thread(title='端到端下游')
    runner = FakeRunner()
    service = make_service(db, runner)
    client = make_client(db, service)

    resp = client.post(f'/api/threads/{target["id"]}/relays',
                       json={'watch_thread_ids': [upstream['id']], 'prompt': '端到端接力',
                             'handoff_mode': 'summary'})
    assert resp.status_code == 200
    finish_thread(db, upstream['id'], content='端到端结论', changed_files=['main.py'])
    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert results[0]['triggered'] is True
    # API 视角看到规则已触发
    listing = client.get('/api/relays', params={'status': 'triggered'}).json()
    assert len(listing['relays']) == 1
    text = runner.enqueued[0]['text']
    assert '端到端接力' in text and 'main.py' in text
    assert f'conversation://{upstream["id"]}' in text


# ---------------- 服务生命周期 ----------------

def test_service_stop_prevents_tick(db):
    target = db.create_thread(title='目标')
    upstream = db.create_thread(title='上游')
    db.create_thread_relay(target['id'], [upstream['id']], '停止后不巡检')
    runner = FakeRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'], status='done')
    run(service.stop())
    # 停止后 can_claim 为 False，tick 不再触发。
    assert service.can_claim() is False
    assert run(service.tick()) == 0
    assert runner.enqueued == []


# ---------------- AGY 模型校验与安全回退 ----------------

def test_is_placeholder_agy_model_recognizes_internal_ids():
    assert is_placeholder_agy_model('MODEL_PLACEHOLDER_M26') is True
    assert is_placeholder_agy_model('model_placeholder_x9') is True
    assert is_placeholder_agy_model(' Model_Placeholder_M1 ') is True
    assert is_placeholder_agy_model('gemini-4-neon-xhigh') is False
    assert is_placeholder_agy_model('') is False
    assert is_placeholder_agy_model(None) is False


def test_agy_model_has_thought_suffix_detection():
    assert agy_model_has_thought_suffix('gemini-4-neon-xhigh') is True
    assert agy_model_has_thought_suffix('Gemini-4-Neon-HIGH') is True
    assert agy_model_has_thought_suffix('gemini-pro-orchestrator-neon') is True
    assert agy_model_has_thought_suffix('gemini-2.5-pro') is False
    assert agy_model_has_thought_suffix('claude-sonnet-4-6') is False
    assert agy_model_has_thought_suffix('') is False


def test_resolve_safe_model_falls_back_to_ui_prefs_last_model(db):
    # 占位模型触发回退，优先采纳 ui_prefs.last_model（last_engine 为 agy）。
    db.set_setting('ui_prefs', {'last_engine': 'agy', 'last_model': 'gemini-2.5-flash'})
    safe_model, safe_effort, changed = resolve_safe_model_choice(db, 'agy', 'MODEL_PLACEHOLDER_M26', 'xhigh')
    assert safe_model == 'gemini-2.5-flash'
    # 占位符回退后冗余 effort 一并清空。
    assert safe_effort == '' and changed is True


def test_resolve_safe_model_falls_back_to_first_discovered_model(db):
    # 无 ui_prefs 时回退到 agy_last_discovered_models 首项。
    db.set_setting('agy_last_discovered_models', ['gemini-4-neon-xhigh', 'gemini-2.5-pro'])
    safe_model, safe_effort, changed = resolve_safe_model_choice(db, 'agy', 'MODEL_PLACEHOLDER_M26', 'xhigh')
    assert safe_model == 'gemini-4-neon-xhigh'
    # 回退后的模型自带 -xhigh 思考档位，冗余 effort 清空。
    assert safe_effort == '' and changed is True


def test_resolve_safe_model_keeps_custom_model_when_cache_empty(db):
    # 缓存为空：仅拦截占位符，不误杀用户手工填写的未知自定义模型。
    safe_model, safe_effort, changed = resolve_safe_model_choice(db, 'agy', 'my-custom-model', 'high')
    assert (safe_model, safe_effort, changed) == ('my-custom-model', 'high', False)
    # 非占位但缓存非空时的未知模型 → 回退已知首项。
    db.set_setting('agy_last_discovered_models', ['gemini-2.5-pro'])
    safe_model, _, changed = resolve_safe_model_choice(db, 'agy', 'totally-unknown-model', '')
    assert safe_model == 'gemini-2.5-pro' and changed is True


def test_resolve_safe_model_clears_effort_for_thought_suffix_models(db):
    # 模型自带思考档位后缀时，即使模型本身合法也清空冗余 effort。
    safe_model, safe_effort, changed = resolve_safe_model_choice(db, 'agy', 'gemini-4-neon-xhigh', 'high')
    assert safe_model == 'gemini-4-neon-xhigh' and safe_effort == '' and changed is True


def test_resolve_safe_model_passthrough_non_agy_and_prefs_guards(db):
    # 非 agy 引擎原样放行，占位模型也不清洗（各引擎模型空间独立）。
    assert resolve_safe_model_choice(db, 'codex', 'MODEL_PLACEHOLDER_M26', 'xhigh') == \
        ('MODEL_PLACEHOLDER_M26', 'xhigh', False)
    # ui_prefs.last_model 是占位符 → 跳过①，回退已知首项。
    db.set_setting('ui_prefs', {'last_engine': 'agy', 'last_model': 'MODEL_PLACEHOLDER_M26'})
    db.set_setting('agy_last_discovered_models', ['gemini-2.5-pro'])
    assert resolve_safe_model_choice(db, 'agy', 'MODEL_PLACEHOLDER_M26', 'xhigh')[0] == 'gemini-2.5-pro'
    # ui_prefs.last_engine 不是 agy → 跳过①。
    db.set_setting('ui_prefs', {'last_engine': 'codex', 'last_model': 'm-1'})
    assert resolve_safe_model_choice(db, 'agy', 'MODEL_PLACEHOLDER_M26', 'xhigh')[0] == 'gemini-2.5-pro'
    # 合法已知模型不带思考后缀：原样放行。
    assert resolve_safe_model_choice(db, 'agy', 'gemini-2.5-pro', 'high') == ('gemini-2.5-pro', 'high', False)


def test_list_known_agy_models_merges_cache_and_presets(db):
    db.set_setting('agy_last_discovered_models', ['MODEL_PLACEHOLDER_M26', 'gemini-4-neon-xhigh'])
    known = list_known_agy_models(db)
    # 已发现缓存优先、过滤占位符，出厂预设去重保序排在后面。
    assert known[0] == 'gemini-4-neon-xhigh'
    assert 'MODEL_PLACEHOLDER_M26' not in known
    assert 'gemini-2.5-pro' in known and known.index('gemini-4-neon-xhigh') < known.index('gemini-2.5-pro')


def test_discovered_cache_dict_items_and_ui_prefs_fallback(db):
    # 真实 hub.db 中缓存是对象数组（[{"id": ...}, ...]），必须兼容而非整表丢弃。
    db.set_setting('agy_last_discovered_models', [
        {'id': 'gemini-4-neon-high', 'label': 'Gemini 4 Neon (High)'},
        {'id': 'gemini-4-neon-xhigh', 'label': 'Gemini 4 Neon (XHigh)'},
        {'id': 'MODEL_PLACEHOLDER_M26', 'label': '内部占位'},
    ])
    discovered = _agy_discovered_models(db)
    assert discovered == ['gemini-4-neon-high', 'gemini-4-neon-xhigh']
    # 缓存非空时占位模型不在已知集合 → 回退 ui_prefs.last_model（对象数组形态）。
    db.set_setting('ui_prefs', {'last_engine': 'agy', 'last_model': 'gemini-4-neon-xhigh'})
    safe_model, safe_effort, changed = resolve_safe_model_choice(db, 'agy', 'MODEL_PLACEHOLDER_M26', 'xhigh')
    assert safe_model == 'gemini-4-neon-xhigh'
    assert safe_effort == '' and changed is True
    # 混合形态（dict + str 混排）同样兼容。
    db.set_setting('ui_prefs', {})
    db.set_setting('agy_last_discovered_models', [
        {'id': 'gemini-4-neon-high'}, 'gemini-4-carbon-low'])
    assert _agy_discovered_models(db) == ['gemini-4-neon-high', 'gemini-4-carbon-low']


# ---------------- 接力路由：create_target 继承前清洗脏模型 ----------------

def test_api_create_target_cleans_placeholder_model(db):
    upstream = db.create_thread(title='脏模型上游', preferred_engine='agy',
                                preferred_model='MODEL_PLACEHOLDER_M26', preferred_effort='xhigh')
    runner = FakeRunner()
    service = make_service(db, runner)
    client = make_client(db, service)

    resp = client.post(f'/api/threads/{upstream["id"]}/relays',
                       json={'prompt': '接力', 'create_target': True})
    assert resp.status_code == 200
    target_thread = resp.json()['target_thread']
    # 占位模型在创建下游会话前被清洗为已知合法模型，冗余 effort 同步清空。
    assert target_thread['preferred_model'] == 'gemini-2.5-pro'
    assert target_thread['preferred_effort'] == ''
    assert target_thread['preferred_engine'] == 'agy'


# ---------------- 接力引擎：触发时兜底回退脏模型 ----------------

def test_execute_relay_self_heals_placeholder_model(db, caplog):
    target = db.create_thread(title='目标', preferred_engine='agy',
                              preferred_model='MODEL_PLACEHOLDER_M26', preferred_effort='xhigh',
                              preferred_account_mode='fixed', preferred_account='acc-vip')
    upstream = db.create_thread(title='上游')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '指令')
    runner = FakeRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'])

    with caplog.at_level(logging.WARNING):
        results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    # 入队参数已回退为合法模型并清空冗余 effort。
    assert len(runner.enqueued) == 1
    call = runner.enqueued[0]
    assert call['engine'] == 'agy' and call['model'] == 'gemini-2.5-pro' and call['effort'] == ''
    # 目标线程被回写自愈，下次触发不再重复报错。
    healed = db.get_thread(target['id'])
    assert healed['preferred_model'] == 'gemini-2.5-pro' and healed['preferred_effort'] == ''
    # 模型安全回写仅更新模型与档位，账号锁偏好及入队透传均保持不变。
    assert healed['preferred_account_mode'] == 'fixed'
    assert healed['preferred_account'] == 'acc-vip'
    assert call['account_mode'] == 'fixed' and call['account'] == 'acc-vip'
    # 触发记录包含 relay_id / target_id 与旧模型信息。
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING and '回退' in r.getMessage()]
    assert any('MODEL_PLACEHOLDER_M26' in msg and relay['target_thread_id'] in msg for msg in warnings)


# ---------------- 接力引擎：目标会话账号锁显式透传 ----------------

@pytest.mark.parametrize('mode,account,expected_mode,expected_account', [
    ('  FiXeD  ', '  acc-vip  ', 'fixed', 'acc-vip'),
    ('  AUTO  ', '  acc-stale  ', 'auto', None),
    (None, None, None, None),
    ('', '', None, None),
    ('unknown', 'acc-stale', None, None),
    ('fixed', '   ', None, None),
])
def test_execute_relay_passes_normalized_account_lock(
        db, mode, account, expected_mode, expected_account):
    """固定/自动/无账号锁及脏偏好均按规则透传，自动模式不得误锁残留账号。"""
    target = db.create_thread(
        title='账号锁目标', preferred_account_mode=mode, preferred_account=account)
    upstream = db.create_thread(title='账号锁上游')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '按目标账号执行')
    runner = FakeRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'])

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'
    assert len(runner.enqueued) == 1
    call = runner.enqueued[0]
    assert call['thread_id'] == target['id']
    assert call['account_mode'] == expected_mode
    assert call['account'] == expected_account


def test_execute_relay_supports_legacy_runner_without_account_parameters(db):
    """旧精简 runner 没有账号参数及 **kwargs 时仍能正常触发，不得抛 TypeError。"""
    class LegacyRunner(FakeRunner):
        async def enqueue_turn(self, thread_id, user_text, engine, model='', effort='',
                               exit_choice='auto', permission_mode='auto', workspace_dir=None):
            self.enqueued.append({
                'thread_id': thread_id, 'text': user_text, 'engine': engine,
                'model': model, 'effort': effort, 'exit_choice': exit_choice,
                'permission_mode': permission_mode, 'workspace_dir': workspace_dir,
            })
            return {'queued': False, 'thread_id': thread_id}

    target = db.create_thread(
        title='旧签名目标', preferred_account_mode='fixed', preferred_account='acc-vip')
    upstream = db.create_thread(title='旧签名上游')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '兼容旧运行器')
    runner = LegacyRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'])

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'
    assert len(runner.enqueued) == 1
    assert runner.enqueued[0]['thread_id'] == target['id']
    assert 'account_mode' not in runner.enqueued[0] and 'account' not in runner.enqueued[0]


# ---------------- 接力引擎：目标会话执行模式归一化 ----------------

@pytest.mark.parametrize('stored_mode,expected', [
    ('auto', 'auto'), ('plan', 'plan'), ('delegate', 'delegate'),
    ('  PLAN  ', 'plan'), (' DeLeGaTe ', 'delegate'),
    ('suggest', 'auto'), ('', 'auto'), (123, 'auto'),
])
def test_execute_relay_normalizes_permission_mode(db, stored_mode, expected):
    """触发接力按目标会话偏好执行，三种合法模式保留，异常脏模式回落 auto。"""
    target = db.create_thread(title='执行模式目标', permission_mode=stored_mode)
    upstream = db.create_thread(title='执行模式上游')
    relay = db.create_thread_relay(target['id'], [upstream['id']], '按目标模式执行')
    runner = FakeRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'])

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    assert db.get_thread_relay(relay['id'])['status'] == 'triggered'
    assert len(runner.enqueued) == 1
    assert runner.enqueued[0]['permission_mode'] == expected


# ---------------- 接力引擎：目标会话子代理覆盖透传 ----------------

def test_execute_relay_passes_subagent_override_to_kwargs_runner(db):
    """目标会话子代理覆盖映射为真实运行器参数名，经 **kwargs 完整透传。"""
    override = {'harness': 'codex', 'model': 'gpt-5.4', 'effort': 'high',
                'account': 'sub-acc', 'account_locked': True}
    target = db.create_thread(title='子代理目标', subagent_override=override)
    upstream = db.create_thread(title='子代理上游')
    db.create_thread_relay(target['id'], [upstream['id']], '主审子做')
    runner = FakeRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'])

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    assert len(runner.enqueued) == 1
    call = runner.enqueued[0]
    assert call['default_subagent'] == 'codex'
    assert call['default_subagent_model'] == 'gpt-5.4'
    assert call['default_subagent_effort'] == 'high'
    assert call['default_subagent_account'] == 'sub-acc'
    assert call['default_subagent_account_locked'] is True


def test_execute_relay_passes_subagent_override_to_explicit_parameters(db):
    """无 **kwargs 但显式支持五个子代理参数的运行器也能收到完整覆盖。"""
    class ExplicitRunner(FakeRunner):
        async def enqueue_turn(
                self, thread_id, user_text, engine, model='', effort='',
                exit_choice='auto', permission_mode='auto', workspace_dir=None,
                account_mode=None, account=None, default_subagent='',
                default_subagent_model='', default_subagent_effort='',
                default_subagent_account='', default_subagent_account_locked=None):
            self.enqueued.append({
                'thread_id': thread_id, 'text': user_text, 'engine': engine,
                'model': model, 'effort': effort, 'exit_choice': exit_choice,
                'permission_mode': permission_mode, 'workspace_dir': workspace_dir,
                'account_mode': account_mode, 'account': account,
                'default_subagent': default_subagent,
                'default_subagent_model': default_subagent_model,
                'default_subagent_effort': default_subagent_effort,
                'default_subagent_account': default_subagent_account,
                'default_subagent_account_locked': default_subagent_account_locked,
            })
            return {'queued': False, 'thread_id': thread_id}

    target = db.create_thread(title='显式子代理目标', subagent_override={
        'harness': 'claude', 'model': 'sonnet', 'effort': 'low',
        'account': 'sub-acc', 'account_locked': False})
    upstream = db.create_thread(title='显式子代理上游')
    db.create_thread_relay(target['id'], [upstream['id']], '显式参数接力')
    runner = ExplicitRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'])

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    call = runner.enqueued[0]
    assert (call['default_subagent'], call['default_subagent_model'],
            call['default_subagent_effort'], call['default_subagent_account'],
            call['default_subagent_account_locked']) == ('claude', 'sonnet', 'low', 'sub-acc', False)


def test_execute_relay_filters_subagent_options_for_partial_signature(db):
    """旧运行器仅支持部分子代理参数时，按签名逐项透传且不注入其余参数。"""
    class PartialRunner(FakeRunner):
        async def enqueue_turn(
                self, thread_id, user_text, engine, model='', effort='',
                exit_choice='auto', permission_mode='auto', workspace_dir=None,
                default_subagent='', default_subagent_account=''):
            self.enqueued.append({
                'thread_id': thread_id, 'text': user_text, 'engine': engine,
                'model': model, 'effort': effort, 'exit_choice': exit_choice,
                'permission_mode': permission_mode, 'workspace_dir': workspace_dir,
                'default_subagent': default_subagent,
                'default_subagent_account': default_subagent_account,
            })
            return {'queued': False, 'thread_id': thread_id}

    target = db.create_thread(title='部分签样子代理目标', subagent_override={
        'harness': 'codex', 'model': 'gpt-5.4', 'effort': 'high',
        'account': 'sub-acc', 'account_locked': True})
    upstream = db.create_thread(title='部分签样子代理上游')
    db.create_thread_relay(target['id'], [upstream['id']], '部分签名接力')
    runner = PartialRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'])

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    assert len(runner.enqueued) == 1
    call = runner.enqueued[0]
    assert call['default_subagent'] == 'codex'
    assert call['default_subagent_account'] == 'sub-acc'
    assert 'default_subagent_model' not in call
    assert 'default_subagent_effort' not in call
    assert 'default_subagent_account_locked' not in call


def test_execute_relay_passes_legacy_override_without_account_locked(db):
    """旧覆盖缺少 account_locked 时仍透传其余四项，不传锁定参数。"""
    class ExplicitRunner(FakeRunner):
        async def enqueue_turn(
                self, thread_id, user_text, engine, model='', effort='',
                exit_choice='auto', permission_mode='auto', workspace_dir=None,
                default_subagent='', default_subagent_model='',
                default_subagent_effort='', default_subagent_account='',
                default_subagent_account_locked='未传参'):
            self.enqueued.append({
                'thread_id': thread_id, 'text': user_text, 'engine': engine,
                'default_subagent': default_subagent,
                'default_subagent_model': default_subagent_model,
                'default_subagent_effort': default_subagent_effort,
                'default_subagent_account': default_subagent_account,
                'default_subagent_account_locked': default_subagent_account_locked,
            })
            return {'queued': False, 'thread_id': thread_id}

    target = db.create_thread(title='旧覆盖目标', subagent_override={
        'harness': 'claude', 'model': 'sonnet', 'effort': 'low', 'account': 'sub-acc'})
    upstream = db.create_thread(title='旧覆盖上游')
    db.create_thread_relay(target['id'], [upstream['id']], '旧覆盖接力')
    runner = ExplicitRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'])

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    assert len(runner.enqueued) == 1
    call = runner.enqueued[0]
    assert (call['default_subagent'], call['default_subagent_model'],
            call['default_subagent_effort'], call['default_subagent_account']) == (
                'claude', 'sonnet', 'low', 'sub-acc')
    assert call['default_subagent_account_locked'] == '未传参'


def test_execute_relay_keeps_legacy_signature_with_subagent_override(db):
    """旧精简运行器无账号/子代理参数及 **kwargs 时，不透传新参数仍正常触发。"""
    class LegacyRunner(FakeRunner):
        async def enqueue_turn(self, thread_id, user_text, engine, model='', effort='',
                               exit_choice='auto', permission_mode='auto', workspace_dir=None):
            self.enqueued.append({
                'thread_id': thread_id, 'text': user_text, 'engine': engine,
                'model': model, 'effort': effort, 'exit_choice': exit_choice,
                'permission_mode': permission_mode, 'workspace_dir': workspace_dir,
            })
            return {'queued': False, 'thread_id': thread_id}

    target = db.create_thread(title='旧签样子代理目标', subagent_override={
        'harness': 'codex', 'model': 'gpt-5.4', 'effort': 'high',
        'account': 'sub-acc', 'account_locked': True})
    upstream = db.create_thread(title='旧签样子代理上游')
    db.create_thread_relay(target['id'], [upstream['id']], '旧签名接力')
    runner = LegacyRunner()
    service = make_service(db, runner)
    finish_thread(db, upstream['id'])

    results = run(service.handle_upstream_finished(upstream['id'], 'done'))
    assert len(results) == 1 and results[0]['triggered'] is True
    assert len(runner.enqueued) == 1
    assert runner.enqueued[0]['thread_id'] == target['id']
    assert 'default_subagent' not in runner.enqueued[0]


# ---------------- 交接包瘦身：噪音过滤 / 预算护栏 / 摘要与指令排版 ----------------

def test_changed_files_noise_filter_and_budget(db):
    upstream = db.create_thread(title='带噪音上游')
    finish_thread(db, upstream['id'], content='结论', changed_files=[
        '.android-toolchain/gradle-home/.tmp/infra-20261209.json.gz',
        'docs/plan.md',
        'src/__pycache__/cache.pyc',
        'logs/build.log',
        'subagent_snaps/run-1.json',
        'node_modules/left-pad/index.js',
        'backups/db-2026.zst',
        'src/main.py',
        'a/b/c.bin',
        '.cache/tmp/x.tmp',
        '.kotlin/sessions/session.kotlin',
        'build/output.salive',
        'src/Main.KOTLIN',
    ])
    relay = db.create_thread_relay('tT', [upstream['id']], '指令', handoff_mode='summary')
    context = build_handoff_context(db, relay)
    files_line = next(line for line in context.splitlines() if '变更文件' in line)
    # 噪音路径全部剔除，只保留有效文件。
    assert 'docs/plan.md、src/main.py' in files_line
    assert 'gradle-home' not in files_line and '__pycache__' not in files_line
    assert 'node_modules' not in files_line and 'subagent_snaps' not in files_line
    assert 'backups' not in files_line and '.cache' not in files_line
    assert '.kotlin/' not in files_line and '.salive' not in files_line
    # .kotlin 仅作为噪音目录段过滤，不作为普通源文件后缀过滤。
    assert 'src/Main.KOTLIN' in files_line
    # 单元级噪音判定：目录段与文件名后缀均按大小写兼容检查。
    assert _is_noise_changed_path('.android-toolchain/gradle-home/.tmp/x.json.gz') is True
    assert _is_noise_changed_path('SubAgent_Snaps/run.json') is True
    assert _is_noise_changed_path('.kotlin/sessions/session.kotlin') is True
    assert _is_noise_changed_path('Src/.KOTLIN/session.bin') is True
    assert _is_noise_changed_path('build/output.SALIVE') is True
    assert _is_noise_changed_path('src/main.PY') is False
    assert _is_noise_changed_path('docs/plan.md') is False
    assert _is_noise_changed_path('') is True


def _assert_summary_follows_header(header: str, title_prefixes: list[str]) -> None:
    """行序断言：每条上游的「末条摘要：」必须紧跟在其标题行的下一行。"""
    lines = header.split('\n')
    for idx, line in enumerate(lines):
        if line.startswith('- [') and any(line.startswith(p) for p in title_prefixes):
            assert lines[idx + 1].startswith('  末条摘要：'), \
                f'摘要未紧跟对应标题行: {line!r} -> {lines[idx + 1]!r}'


def test_handoff_multi_upstream_header_budget(db):
    # 5 个上游各带超长摘要与大量文件：总头部严控在 1200 字预算内。
    watch_ids = []
    for i in range(5):
        upstream = db.create_thread(title=f'上游 {i}')
        finish_thread(db, upstream['id'], content='很长的结论' * 100,
                      changed_files=[f'dir{i}/file-{j}.py' for j in range(10)])
        watch_ids.append(upstream['id'])
    relay = db.create_thread_relay('tT', watch_ids, '指令', handoff_mode='summary')
    context = build_handoff_context(db, relay)
    # 去掉与【接力任务指令】之间的空行分隔后再量预算（分隔符不计入交接包头）。
    header = context.split('【接力任务指令】')[0].rstrip('\n')
    assert header.startswith('【跨会话接力交接包】')
    assert len(header) <= HANDOFF_HEADER_MAX_CHARS
    # 行序：每条上游的摘要紧跟其标题行，不脱节。
    _assert_summary_follows_header(header, ['- [上游 '])
    # 多上游时摘要采用更紧的预算。
    assert MULTI_UPSTREAM_SUMMARY_MAX_CHARS == 90
    for line in context.splitlines():
        if '末条摘要' in line:
            assert len(line.replace('  末条摘要：', '')) <= MULTI_UPSTREAM_SUMMARY_MAX_CHARS + 1
        if '变更文件' in line:
            assert len(line) <= 200 and line.count('、') <= 4


def test_clamp_handoff_header_truncates_at_line_boundary():
    long_header = '\n'.join(['【跨会话接力交接包】'] + [f'- 上游 {i} ' + 'x' * 200 for i in range(20)])
    clamped = _clamp_handoff_header(long_header)
    assert len(clamped) <= HANDOFF_HEADER_MAX_CHARS
    assert clamped.endswith('已截断）')
    # 未超预算时原样返回。
    short = '【跨会话接力交接包】\n- 上游'
    assert _clamp_handoff_header(short) == short


def test_handoff_five_upstreams_keeps_all_headers_within_budget(db):
    """5 路上游汇合（含预览目录变更与 **粗体**/### 标题摘要）的真实形态回归。"""
    watch_ids = []
    for i in range(5):
        upstream = db.create_thread(title=f'主审上游 {i}')
        finish_thread(db, upstream['id'],
                      content=f'**审查结论：通过**\n\n### 改动摘要 {i}\n\n核心结论 {i}：' + '细节' * 60,
                      changed_files=[
                          '.tailai_previews/preview-shot-1.png',
                          '.tailai_previews/preview-shot-2.png',
                          f'src/module_{i}.py',
                          f'docs/plan-{i}.md',
                      ])
        watch_ids.append(upstream['id'])
    relay = db.create_thread_relay('tT', watch_ids, '按各上游结论落地', handoff_mode='summary')
    context = build_handoff_context(db, relay)
    header = context.split('【接力任务指令】')[0].rstrip('\n')
    # 总预算严控在 1200 字内。
    assert len(header) <= HANDOFF_HEADER_MAX_CHARS
    # 5 条上游的标题链接与状态行全部完整露出，绝不整条截丢。
    for i, wid in enumerate(watch_ids):
        assert f'[主审上游 {i}](conversation://{wid})' in header
        assert f'状态：done（已完成）' in header
    # .tailai_previews 预览目录被过滤，不挤占核心源码变更列表。
    assert '.tailai_previews' not in header
    assert 'src/module_0.py' in header and 'docs/plan-4.md' in header
    # 摘要不残余孤立的 '**' 粗体标记或 '###' 标题井号。
    assert '**' not in header
    assert '###' not in header
    assert '审查结论：通过' in header and '改动摘要 4' in header
    # 行序：每条上游的摘要紧跟其标题行，不脱节。
    _assert_summary_follows_header(header, ['- [主审上游 '])


def test_handoff_degrades_before_dropping_any_upstream_header(db):
    """超预算时先降级摘要/文件行，全部上游标题状态行依然完整（8 路极端场景）。"""
    watch_ids = []
    for i in range(8):
        upstream = db.create_thread(title=f'汇合上游 {i}')
        finish_thread(db, upstream['id'], content='很长的结论' * 100,
                      changed_files=[f'dir{i}/file-{j}.py' for j in range(10)])
        watch_ids.append(upstream['id'])
    relay = db.create_thread_relay('tT', watch_ids, '指令', handoff_mode='summary')
    context = build_handoff_context(db, relay)
    header = context.split('【接力任务指令】')[0].rstrip('\n')
    assert len(header) <= HANDOFF_HEADER_MAX_CHARS
    for i, wid in enumerate(watch_ids):
        assert f'[汇合上游 {i}](conversation://{wid})' in header
    # 降级后（丢文件行、收紧摘要）摘要行仍紧跟各自标题行，不脱节。
    assert '末条摘要' in header and '变更文件' not in header
    _assert_summary_follows_header(header, ['- [汇合上游 '])
    # 极端兜底行级截断标记只允许出现在真正放不下标题行时（此处不应触发）。
    assert '已截断' not in header


def test_handoff_summary_prefers_content_head_and_strips_junk(db):
    # content_head 优先：摘要从完整句首开始，而非尾巴半句。
    upstream = db.create_thread(title='长结论上游')
    finish_thread(db, upstream['id'], content='完整结论开头句子。' + '细节' * 300)
    relay = db.create_thread_relay('tT', [upstream['id']], '指令', handoff_mode='summary')
    context = build_handoff_context(db, relay)
    summary_line = next(line for line in context.splitlines() if '末条摘要' in line)
    assert '完整结论开头句子' in summary_line

    # 残缺 Markdown 开头（'**：对截图…'）被清理后再截断。
    junk = db.create_thread(title='残缺开头上游')
    finish_thread(db, junk['id'], content='**：对截图的补充说明 ' + '内容' * 200)
    relay2 = db.create_thread_relay('tT2', [junk['id']], '指令', handoff_mode='summary')
    context2 = build_handoff_context(db, relay2)
    summary_line2 = next(line for line in context2.splitlines() if '末条摘要' in line)
    assert summary_line2.startswith('  末条摘要：对截图的补充说明')


def test_normalize_prompt_keeps_multiline_structure():
    prompt = '第一步：分析现状\r\n\r\n第二步：实现方案\r\n\r\n\r\n\r\n第三步：回归验证\r\n'
    normalized = _normalize_prompt(prompt, PROMPT_MAX_CHARS)
    lines = normalized.split('\n')
    assert lines[0] == '第一步：分析现状'
    assert lines[1] == '' and lines[2] == '第二步：实现方案'
    # 3 个及以上连续空行折叠为 2 个换行（保留 1 个空行）。
    assert lines[3] == '' and lines[4] == '第三步：回归验证'
    assert '\n\n\n' not in normalized
    # 超限截断加省略号。
    long_prompt = '段落' * (PROMPT_MAX_CHARS + 10)
    clamped = _normalize_prompt(long_prompt, PROMPT_MAX_CHARS)
    assert len(clamped) <= PROMPT_MAX_CHARS and clamped.endswith('…')


def test_handoff_prompt_keeps_multiline_in_context(db):
    upstream = db.create_thread(title='上游')
    finish_thread(db, upstream['id'])
    relay = db.create_thread_relay(
        'tT', [upstream['id']], '第一步：核对结论\n\n第二步：落地实现\n\n第三步：回归验证',
        handoff_mode='summary')
    context = build_handoff_context(db, relay)
    prompt_part = context.split('【接力任务指令】\n', 1)[1]
    # 多行结构与分段空行完整保留，不再被压成单行。
    assert prompt_part.split('\n') == [
        '第一步：核对结论', '', '第二步：落地实现', '', '第三步：回归验证']


# ---------------- 接力附件触发透传 ----------------

def _relay_attachment_files(db, tmp_path, monkeypatch):
    """在临时工作区保存真实附件，并限制保存后的清理范围。"""
    from modules import attachments as attachment_io
    monkeypatch.setattr(attachment_io, 'all_configured_workspace_paths',
                        lambda *args, **kwargs: [tmp_path])
    workspace = tmp_path / 'trigger-ws'
    _, attachments = attachment_io.save_attachments(workspace, [
        {'name': 'a.txt', 'data': 'YQ=='}, {'name': 'b.txt', 'data': 'Yg=='}])
    return workspace, attachments


def test_execute_relay_passes_valid_attachments_to_kwargs_runner(db, tmp_path, monkeypatch):
    """触发时完整附件元数据与目录保护参数透传给 enqueue_turn。"""
    workspace, attachments = _relay_attachment_files(db, tmp_path, monkeypatch)
    upstream = db.create_thread(title='附件触发上游')['id']
    target = db.create_thread(title='附件触发目标', workspace_dir=str(workspace))['id']
    relay = db.create_thread_relay(target, [upstream], '查看附件', attachments=attachments)
    runner = FakeRunner()
    result = run(make_service(db, runner).trigger_relay_now(relay['id']))
    assert result['triggered'] is True
    sent = runner.enqueued[0]
    assert sent['attachments'] == attachments
    expected_folders = [str((workspace / '.tailai_uploads' / a['rel_path'].split('/', 1)[0]).resolve())
                         for a in attachments]
    assert sent['attachment_folders'] == list(dict.fromkeys(expected_folders))


def test_execute_relay_skips_missing_attachment_without_blocking(db, tmp_path, monkeypatch, caplog):
    """个别附件缺失只记录 warning，其余有效附件仍完整传入。"""
    workspace, attachments = _relay_attachment_files(db, tmp_path, monkeypatch)
    missing = {**attachments[0], 'rel_path': 'tailai-files-missing/gone.txt'}
    upstream = db.create_thread(title='缺失附件上游')['id']
    target = db.create_thread(title='缺失附件目标', workspace_dir=str(workspace))['id']
    relay = db.create_thread_relay(target, [upstream], '查看附件', attachments=[missing, attachments[1]])
    runner = FakeRunner()
    with caplog.at_level(logging.WARNING):
        result = run(make_service(db, runner).trigger_relay_now(relay['id']))
    assert result['triggered'] is True
    assert runner.enqueued[0]['attachments'] == [attachments[1]]
    assert '接力附件文件缺失或无效' in caplog.text


def test_execute_relay_all_attachments_missing_still_triggers(db, tmp_path, monkeypatch):
    """全部附件缺失时不阻塞触发，也不向不支持的运行器传空附件参数。"""
    workspace, attachments = _relay_attachment_files(db, tmp_path, monkeypatch)
    for attachment in attachments:
        (workspace / '.tailai_uploads' / attachment['rel_path']).unlink()
    upstream = db.create_thread(title='全缺失上游')['id']
    target = db.create_thread(title='全缺失目标', workspace_dir=str(workspace))['id']
    relay = db.create_thread_relay(target, [upstream], '查看附件', attachments=attachments)
    runner = FakeRunner()
    result = run(make_service(db, runner).trigger_relay_now(relay['id']))
    assert result['triggered'] is True
    assert 'attachments' not in runner.enqueued[0]


def test_execute_relay_attachment_legacy_and_explicit_signatures(db, tmp_path, monkeypatch):
    """显式附件签名可接收附件，旧精简签名与部分签名均保持兼容。"""
    workspace, attachments = _relay_attachment_files(db, tmp_path, monkeypatch)
    upstream = db.create_thread(title='签名上游')['id']
    target = db.create_thread(title='签名目标', workspace_dir=str(workspace))['id']
    relay = db.create_thread_relay(target, [upstream], '查看附件', attachments=[attachments[0]])

    class ExplicitRunner(FakeRunner):
        async def enqueue_turn(self, thread_id, user_text, engine, model='', effort='',
                               exit_choice='auto', permission_mode='auto', workspace_dir=None,
                               attachments=None):
            self.enqueued.append({'thread_id': thread_id, 'text': user_text, 'attachments': attachments})
            return {'queued': True}

    class LegacyRunner(FakeRunner):
        async def enqueue_turn(self, thread_id, user_text, engine, model='', effort='',
                               exit_choice='auto', permission_mode='auto', workspace_dir=None):
            self.enqueued.append({'thread_id': thread_id, 'text': user_text})
            return {'queued': True}

    explicit = ExplicitRunner()
    assert run(make_service(db, explicit).trigger_relay_now(relay['id']))['triggered'] is True
    assert explicit.enqueued[0]['attachments'] == [attachments[0]]
    legacy_relay = db.create_thread_relay(target, [upstream], '旧签名附件', attachments=[attachments[0]])
    legacy = LegacyRunner()
    assert run(make_service(db, legacy).trigger_relay_now(legacy_relay['id']))['triggered'] is True
    assert legacy.enqueued[0]['text'] == '旧签名附件'
