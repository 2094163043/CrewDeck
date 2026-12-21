"""长任务精细提醒引擎与路由测试：30 分钟门槛过滤、跑完推我、待回答催办、
去重不重推、非主槽不误发、relay 事件送达 IM 适配层与 HTTP 路由读写。"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import time

import httpx
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

from modules.db import HubDatabase
from modules.push_hub import PushHubManager
from modules.reminder_engine import LongTaskReminderService
from modules.reminder_routes import register_reminder_routes

WEBHOOK_URL = 'https://hook.example.test/reminder'


# ===================== 测试替身 =====================

class FakeRunner:
    """模拟 ThreadRunManager：只暴露提醒引擎依赖的活跃会话接口。"""

    def __init__(self):
        self.active = set()

    def active_thread_ids(self):
        return set(self.active)


class FakeControl:
    """模拟 TurnControl：提供实时提问与等待状态。"""

    def __init__(self, question=None):
        self._question = question

    @property
    def pending_question(self):
        return dict(self._question) if self._question else None

    @property
    def awaiting_input(self):
        return self._question is not None


class FakeAdapter:
    """记录出站消息，替代真实 Telegram 网络与长连接。"""

    def __init__(self):
        self.sent = []

    async def send_message(self, *args, **kwargs):
        self.sent.append((args, kwargs))
        return {'ok': True}

    async def close(self):
        pass

    async def get_updates(self, *args, **kwargs):
        return [], ''


# ===================== 公共夹具与工具 =====================

@pytest.fixture()
def db(tmp_path):
    database = HubDatabase(tmp_path / 'reminder.db')
    yield database
    database.close()


@pytest.fixture()
def runner():
    return FakeRunner()


@pytest.fixture()
def requests():
    """记录 mock HTTP 通道收到的出站请求。"""
    return []


def _client_factory(requests, status=200):
    def handler(request):
        requests.append(request)
        return httpx.Response(status, json={'ok': True})

    return lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))


def webhook_hub(db, requests):
    """配置了通用 Webhook 通道的推送底座：notify_task_event 可真实调度并送达。"""
    hub = PushHubManager(db, http_client_factory=_client_factory(requests))
    hub.update_config({'webhook': {'enabled': True, 'url': WEBHOOK_URL}})
    return hub


def make_running_thread(db, *, started_min_ago: float = 0.0, with_streaming: bool = True):
    """创建一个运行中会话（含可选的 assistant streaming 消息），返回 (tid, mid)。"""
    thread = db.create_thread(title='重构推送引擎')
    tid = thread['id']
    mid = 0
    if with_streaming:
        message = db.add_message(tid, 'assistant', '正在执行重构，请稍候…', status='streaming')
        mid = int(message['id'])
        backdate_message(db, mid, started_min_ago)
    db.set_thread_run_state(tid, last_status='running',
                            last_started_at=time.time() - started_min_ago * 60)
    return tid, mid


def backdate_message(db, message_id, minutes: float):
    """HubDatabase 无时间回写接口，测试用独立连接回溯消息创建时间。"""
    conn = sqlite3.connect(db.db_path)
    try:
        conn.execute('UPDATE messages SET created_at=? WHERE id=?',
                     (time.time() - minutes * 60, message_id))
        conn.commit()
    finally:
        conn.close()


async def _flush(hub):
    """等待 push_hub 后台投递任务全部完成，保证请求断言稳定。"""
    await asyncio.gather(*tuple(hub._pending_tasks))


async def _tick(service, hub, **kwargs):
    """巡检一次并冲刷后台投递，返回发送数。"""
    sent = await service.tick(**kwargs)
    await _flush(hub)
    return sent


async def _finish(service, hub, payload):
    """触发轮次终态回调并冲刷后台投递，返回回调结果。"""
    result = service.on_turn_finished(payload)
    await _flush(hub)
    return result


# ===================== push_hub 扩展 =====================

def test_push_hub_remind_relay_events_and_settings_defaults(db, requests):
    hub = webhook_hub(db, requests)
    config = hub.get_public_config()
    assert config['events']['remind'] is True and config['events']['relay'] is True
    assert config['long_task_threshold_min'] == 30 and config['question_timeout_min'] == 10
    # remind 事件走完整 dispatch 链路（Webhook）真实送达。
    async def scenario():
        return await hub.dispatch_task_event(event_type='remind', scope='thread',
                                             target_id='t-remind', title='提醒', body='内容')
    assert asyncio.run(scenario()) is True
    assert len(requests) == 1
    assert json.loads(requests[0].content)['event_type'] == 'remind'
    # 未知事件类型仍被拒绝（既有单测契约）。
    with pytest.raises(ValueError, match='事件类型'):
        asyncio.run(hub.dispatch_task_event(event_type='unknown', scope='thread',
                                            target_id='t', title='x', body='y'))


def test_push_hub_reminder_settings_validation_and_clamp(db):
    hub = PushHubManager(db)
    # 越界值夹紧：长任务 5..240，待回答催办 0..120。
    settings = hub.update_reminder_settings({'long_task_threshold_min': 999, 'question_timeout_min': -5})
    assert settings == {'long_task_threshold_min': 240, 'question_timeout_min': 0,
                        'question_repeat_min': 0}
    assert hub.update_reminder_settings({'long_task_threshold_min': 2})['long_task_threshold_min'] == 5
    with pytest.raises(ValueError):
        hub.update_reminder_settings({'long_task_threshold_min': 'many'})
    with pytest.raises(ValueError):
        hub.update_reminder_settings({'question_timeout_min': True})
    with pytest.raises(ValueError):
        hub.update_reminder_settings('bad')
    # 持久化后读取仍保持钳位结果。
    assert hub.get_reminder_settings() == {'long_task_threshold_min': 5, 'question_timeout_min': 0,
                                           'question_repeat_min': 0}


# ===================== 巡检：运行中长任务 =====================

def test_running_under_30min_does_not_push(db, runner, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, runner, hub, slot='single')
    tid, mid = make_running_thread(db, started_min_ago=20)
    runner.active = {tid}
    assert asyncio.run(_tick(service, hub)) == 0
    assert requests == []
    assert db.get_thread_reminder(tid) is None


def test_running_over_30min_pushes_once_not_repeated(db, runner, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, runner, hub, slot='single')
    tid, mid = make_running_thread(db, started_min_ago=31)
    runner.active = {tid}
    assert asyncio.run(_tick(service, hub)) == 1
    assert len(requests) == 1
    payload = json.loads(requests[0].content)
    assert payload['event_type'] == 'remind' and payload['status'] == 'running'
    assert payload['thread_id'] == tid and payload['scope'] == 'cloud'
    assert payload['title'].startswith('长任务已运行 31 分钟：重构推送引擎')
    assert payload['dedup_token'] == f'remind:long:{tid}:{mid}'
    # 落库水位指向当前流式消息。
    row = db.get_thread_reminder(tid)
    assert int(row['last_long_notified_msg_id']) == mid
    # 第二次巡检同一消息不再提醒。
    assert asyncio.run(_tick(service, hub)) == 0
    assert len(requests) == 1


def test_new_streaming_message_re_arms_threshold(db, runner, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, runner, hub, slot='single')
    tid, _ = make_running_thread(db, started_min_ago=40)
    runner.active = {tid}
    assert asyncio.run(_tick(service, hub)) == 1
    # 同会话开启新一轮长任务：新消息 id 解除水位，满足阈值再次提醒。
    second = db.add_message(tid, 'assistant', '继续第二轮重构', status='streaming')
    backdate_message(db, int(second['id']), 35)
    db.set_thread_run_state(tid, last_status='running', last_started_at=time.time() - 35 * 60)
    assert asyncio.run(_tick(service, hub)) == 1
    assert len(requests) == 2
    assert json.loads(requests[1].content)['dedup_token'] == f'remind:long:{tid}:{second["id"]}'


def test_start_stop_poll_loop_runs_tick_and_stops(db, runner, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, runner, hub, slot='single', poll_interval=0.05)
    tid, mid = make_running_thread(db, started_min_ago=31)
    runner.active = {tid}

    async def scenario():
        await service.start()
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            row = db.get_thread_reminder(tid)
            if row and int(row.get('last_long_notified_msg_id') or 0) == mid:
                break
            await asyncio.sleep(0.02)
        await _flush(hub)
        await service.stop()
        await service.stop()  # 幂等。

    asyncio.run(scenario())
    assert int(db.get_thread_reminder(tid)['last_long_notified_msg_id']) == mid
    assert len(requests) == 1


# ===================== 轮次终态：完工摘要与跑完推我 =====================

def test_turn_finished_over_threshold_pushes_summary(db, runner, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, runner, hub, slot='single')
    tid, mid = make_running_thread(db, started_min_ago=40)
    db.save_thread_turn_changed_files(tid, ['modules/push_hub.py', 'modules/db.py'])
    payload = {'thread_id': tid, 'message_id': mid, 'status': 'done',
               'content': '重构完成\n推送底座已支持 remind/relay\n全部测试通过\n附加说明行',
               'error_text': '', 'duration_ms': 40 * 60_000}
    assert asyncio.run(_finish(service, hub, payload)) is True
    assert len(requests) == 1
    body = json.loads(requests[0].content)
    assert body['event_type'] == 'remind' and body['status'] == 'done'
    assert body['thread_id'] == tid and body['scope'] == 'cloud'
    assert body['thread_title'] == '重构推送引擎'
    assert body['title'] == f'任务已完成：重构推送引擎'
    assert body['dedup_token'] == f'remind:done:{tid}:{mid}:done'
    assert '耗时约 40 分钟' in body['body']
    assert '变更文件 2 个' in body['body']
    # 摘要仅保留前 3 行正文。
    assert '重构完成' in body['body'] and '附加说明行' not in body['body']


def test_turn_finished_watch_flag_consumed_once(db, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, None, hub, slot='single')
    tid, _ = make_running_thread(db, started_min_ago=5)
    db.set_thread_reminder(tid, push_when_done=True)
    payload = {'thread_id': tid, 'message_id': 9, 'status': 'done',
               'content': '快速任务完成', 'error_text': '', 'duration_ms': 5 * 60_000}
    # 不足 30 分钟但开了『跑完推我』：消费一次即推。
    assert asyncio.run(_finish(service, hub, payload)) is True
    assert len(requests) == 1
    assert json.loads(requests[0].content)['dedup_token'] == f'remind:done:{tid}:9:done'
    assert db.get_thread_reminder(tid)['push_when_done'] is False
    # 开关已消费且时长不足：再次结束不再推送。
    assert asyncio.run(_finish(service, hub, payload)) is False
    assert len(requests) == 1


def test_turn_finished_error_uses_error_text(db, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, None, hub, slot='single')
    tid, _ = make_running_thread(db, started_min_ago=45)
    payload = {'thread_id': tid, 'message_id': 7, 'status': 'error',
               'content': '', 'error_text': '引擎进程异常退出', 'duration_ms': 45 * 60_000}
    assert asyncio.run(_finish(service, hub, payload)) is True
    body = json.loads(requests[0].content)
    assert '报错：引擎进程异常退出' in body['body']
    assert body['title'].startswith('任务已结束（error）')


# ===================== 巡检：待回答催办 =====================

def _pending_question(created_min_ago: float, qid: str = 'qreq_1') -> dict:
    return {'thread_id': 'PLACEHOLDER',
            'question': {'id': qid, 'title': '确认发布方案', 'message': '请选择发布方式',
                         'created_at': time.time() - created_min_ago * 60,
                         'questions': [{'question': '使用哪种发布方式？',
                                        'options': [{'label': '灰度发布'}, {'label': '全量发布'}]}]}}


def test_pending_question_notifies_immediately_once(db, runner, requests):
    hub = webhook_hub(db, requests)
    tid, _ = make_running_thread(db, started_min_ago=1, with_streaming=False)
    # 刚出现的提问（0 分钟）就应立即催办，无需等待超时。
    item = _pending_question(0)
    item['thread_id'] = tid
    service = LongTaskReminderService(db, runner, hub, slot='single',
                                      question_lookup=lambda: [item])
    assert asyncio.run(_tick(service, hub)) == 1
    assert len(requests) == 1
    payload = json.loads(requests[0].content)
    assert payload['event_type'] == 'question_remind' and payload['status'] == 'awaiting_input'
    assert payload['thread_id'] == tid and payload['scope'] == 'cloud'
    assert payload['question_id'] == 'qreq_1'
    assert payload['questions'] == item['question']['questions']
    assert payload['dedup_token'] == f'remind:q:{tid}:qreq_1'
    assert payload['title'].startswith('提问待回答：')
    assert '灰度发布' in payload['body'] and '全量发布' in payload['body']
    assert db.get_thread_reminder(tid)['last_question_notified_key'] == 'qreq_1'
    # 同一问题不重复催办。
    assert asyncio.run(_tick(service, hub)) == 0
    assert len(requests) == 1


def test_pending_question_respects_event_toggle_disable(db, runner, requests):
    hub = webhook_hub(db, requests)
    hub.update_config({'events': {'question_remind': False}})
    tid, _ = make_running_thread(db, with_streaming=False)
    item = _pending_question(0)
    item['thread_id'] = tid
    service = LongTaskReminderService(db, runner, hub, slot='single',
                                      question_lookup=lambda: [item])
    # 关闭「待回答催办」事件开关后不提醒。
    assert asyncio.run(_tick(service, hub)) == 0
    assert requests == []


def test_pending_question_via_runner_controls(db, runner, requests):
    hub = webhook_hub(db, requests)
    tid, _ = make_running_thread(db, with_streaming=False)
    runner.active = {tid}
    runner._controls = {tid: FakeControl({'id': 'qreq_live', 'created_at': time.time() - 15 * 60,
                                          'questions': [{'question': '是否继续？',
                                                         'options': ['继续', '中止']}]})}
    service = LongTaskReminderService(db, runner, hub, slot='single')
    assert asyncio.run(_tick(service, hub)) == 1
    payload = json.loads(requests[0].content)
    assert payload['dedup_token'] == f'remind:q:{tid}:qreq_live'
    assert '继续' in payload['body'] and '中止' in payload['body']


# ===================== 主槽判定 =====================

def test_non_primary_slot_skips_tick(db, runner, requests, tmp_path):
    (tmp_path / 'router_state.json').write_text(json.dumps({'active_slot': 'blue'}))
    tid, _ = make_running_thread(db, started_min_ago=60)
    runner.active = {tid}
    # 绿槽非当前主槽：不巡检、不误发。
    service = LongTaskReminderService(db, runner, webhook_hub(db, requests),
                                      runtime_dir=tmp_path, slot='green')
    assert service.can_claim() is False
    assert asyncio.run(service.tick()) == 0
    assert requests == []
    # 蓝槽为当前主槽：恢复巡检并发送提醒。
    service2 = LongTaskReminderService(db, runner, webhook_hub(db, requests),
                                       runtime_dir=tmp_path, slot='blue')
    assert service2.can_claim() is True
    hub2 = service2.push_hub
    assert asyncio.run(_tick(service2, hub2)) == 1
    assert len(requests) == 1


def test_router_state_missing_disclaims_claim_in_blue_green(db, runner, requests, tmp_path):
    # 蓝绿模式下路由状态缺失时保守拒绝，避免双槽双推。
    service = LongTaskReminderService(db, runner, webhook_hub(db, requests),
                                      runtime_dir=tmp_path, slot='blue')
    assert service.can_claim() is False


def test_single_slot_claims_without_router_state(db, runner, requests):
    service = LongTaskReminderService(db, runner, webhook_hub(db, requests), slot='single')
    assert service.can_claim() is True


# ===================== relay 接力事件 =====================

def test_relay_event_reaches_telegram_adapter(db, tmp_path):
    from modules.im_channels import IMChannelManager
    adapter = FakeAdapter()
    im_hub = IMChannelManager(db, None, telegram_adapter=adapter)
    im_hub.update_config({'telegram': {'enabled': True, 'bot_token': '123:test',
                                       'push_target': 'chat-reminder'}})
    hub = PushHubManager(db, im_hub=im_hub)
    service = LongTaskReminderService(db, None, hub, slot='single')
    relay = {'id': 'relay-1', 'target_thread_id': 't-target',
             'prompt': '请接力继续修复流水线', 'watch_thread_ids': ['a', 'b']}

    async def scenario():
        ok_first = service.notify_relay_event(relay, phase='triggered', target_title='目标会话')
        await _flush(hub)
        ok_repeat = service.notify_relay_event(relay, phase='triggered', target_title='目标会话')
        await _flush(hub)
        ok_blocked = service.notify_relay_event(relay, phase='blocked', detail='上游失败，接力阻塞')
        await _flush(hub)
        return ok_first, ok_repeat, ok_blocked

    first, repeat, blocked = asyncio.run(scenario())
    assert (first, repeat, blocked) == (True, False, True)
    # 触发与阻塞分别送达 Telegram 适配层（不同 phase 不同去重令牌）。
    assert len(adapter.sent) == 2
    blob = json.dumps(adapter.sent, ensure_ascii=False, default=str)
    assert '接力已触发：目标会话' in blob and '请接力继续修复流水线' in blob
    assert '接力已阻塞' in blob and '上游失败，接力阻塞' in blob
    assert 'relay-1' not in blob  # 内部 relay_id 不外泄到 IM 文本。


def test_relay_event_rejects_invalid_input(db, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, None, hub, slot='single')
    assert service.notify_relay_event({}, phase='triggered') is False
    assert service.notify_relay_event({'id': 'r1'}, phase='triggered') is False
    assert service.notify_relay_event({'id': 'r1', 'target_thread_id': 't'}, phase='') is False
    assert service.notify_relay_event('bad', phase='triggered') is False
    assert requests == []


# ===================== HTTP 路由 =====================

def make_app(db, hub, service=None):
    app = FastAPI()
    register_reminder_routes(app, db, hub, reminder_service=service)
    return app


def test_thread_reminder_routes_crud_and_404(db, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, None, hub, slot='single')
    app = make_app(db, hub, service)
    with TestClient(app) as client:
        # 会话不存在返回 404。
        assert client.get('/api/threads/missing/reminder').status_code == 404
        assert client.post('/api/threads/missing/reminder',
                           json={'push_when_done': True}).status_code == 404
        tid, _ = make_running_thread(db, with_streaming=False)
        # GET 返回默认配置与全局默认值。
        response = client.get(f'/api/threads/{tid}/reminder')
        assert response.status_code == 200
        data = response.json()
        assert data['ok'] is True and data['thread_id'] == tid
        assert data['reminder'] == {'push_when_done': False, 'long_task_threshold_min': 0,
                                    'question_timeout_min': 0}
        assert data['global'] == {'long_task_threshold_min': 30, 'question_timeout_min': 10,
                                  'question_repeat_min': 0}
        # POST 更新三项配置并返回最新状态。
        response = client.post(f'/api/threads/{tid}/reminder', json={
            'push_when_done': True, 'long_task_threshold_min': 45, 'question_timeout_min': 15})
        assert response.status_code == 200
        assert response.json()['reminder'] == {'push_when_done': True, 'long_task_threshold_min': 45,
                                               'question_timeout_min': 15}
        row = db.get_thread_reminder(tid)
        assert row['push_when_done'] is True and row['long_task_threshold_min'] == 45
        # 参数校验失败返回中文 400。
        assert client.post(f'/api/threads/{tid}/reminder',
                           json={'push_when_done': 'yes'}).status_code == 400
        assert client.post(f'/api/threads/{tid}/reminder',
                           json={'long_task_threshold_min': 'x'}).status_code == 400
        assert client.post(f'/api/threads/{tid}/reminder',
                           json={'question_timeout_min': True}).status_code == 400
        # 越界值夹紧到 0..240 / 0..120。
        data = client.post(f'/api/threads/{tid}/reminder',
                           json={'long_task_threshold_min': 999, 'question_timeout_min': -5}).json()
        assert data['reminder']['long_task_threshold_min'] == 240
        assert data['reminder']['question_timeout_min'] == 0


def test_global_settings_routes_crud(db):
    hub = PushHubManager(db)
    app = make_app(db, hub)
    with TestClient(app) as client:
        assert client.get('/api/reminders/settings').json() == {
            'ok': True, 'long_task_threshold_min': 30, 'question_timeout_min': 10,
            'question_repeat_min': 0}
        data = client.post('/api/reminders/settings',
                           json={'long_task_threshold_min': 60, 'question_timeout_min': 5}).json()
        assert data['long_task_threshold_min'] == 60 and data['question_timeout_min'] == 5
        assert client.get('/api/reminders/settings').json()['long_task_threshold_min'] == 60
        # 非整数回 400，非法 JSON 体回 400。
        assert client.post('/api/reminders/settings',
                           json={'long_task_threshold_min': 'bad'}).status_code == 400
        assert client.post('/api/reminders/settings',
                           content='{', headers={'Content-Type': 'application/json'}).status_code == 400
        assert client.post('/api/reminders/settings', json='bad').status_code == 400


def test_settings_routes_503_without_hub(db):
    app = make_app(db, None)
    with TestClient(app) as client:
        assert client.get('/api/reminders/settings').status_code == 503
        assert client.post('/api/reminders/settings', json={}).status_code == 503


def test_zombie_running_thread_without_live_lease_is_skipped(db, runner, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, runner, hub, slot='single')
    tid, _ = make_running_thread(db, started_min_ago=90)
    # 数据库残留 running，但 runner 不活跃且没有租约。
    assert asyncio.run(_tick(service, hub)) == 0
    assert requests == []
    # 过期租约同样不算活跃。
    db.upsert_run_lease(tid, updated_at=time.time() - 3600)
    assert asyncio.run(_tick(service, hub)) == 0
    assert requests == []


def test_running_thread_with_live_lease_is_reminded(db, runner, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, runner, hub, slot='single')
    tid, _ = make_running_thread(db, started_min_ago=45)
    db.upsert_run_lease(tid)
    assert asyncio.run(_tick(service, hub)) == 1
    payload = json.loads(requests[0].content)
    assert payload['thread_id'] == tid and payload['scope'] == 'cloud'


def test_pending_questions_merge_runner_subagent_and_control_sources(db, runner, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, runner, hub, slot='single')
    child = _pending_question(15, 'q-child')
    parent = _pending_question(15, 'q-parent')
    child_tid, _ = make_running_thread(db, with_streaming=False)
    parent_tid, _ = make_running_thread(db, with_streaming=False)
    child['thread_id'] = child_tid
    parent['thread_id'] = parent_tid
    runner._controls = {parent_tid: FakeControl(parent['question'])}
    runner.get_pending_questions_map = lambda: {child_tid: child['question']}
    assert asyncio.run(_tick(service, hub)) == 2
    payloads = [json.loads(request.content) for request in requests]
    assert {payload['question_id'] for payload in payloads} == {'q-child', 'q-parent'}
    assert all(payload['scope'] == 'cloud' and payload['thread_id'] for payload in payloads)


def test_question_lookup_tid_overrides_fallback_without_duplicates(db, runner, requests):
    hub = webhook_hub(db, requests)
    tid, _ = make_running_thread(db, with_streaming=False)
    item = _pending_question(15, 'q-live')
    item['thread_id'] = tid
    item['question']['im_instance_id'] = 'wechat-main'
    item['question']['im_target'] = 'chat-1'
    runner._controls = {tid: FakeControl(_pending_question(15, 'q-old')['question'])}
    service = LongTaskReminderService(db, runner, hub, slot='single',
                                      question_lookup=lambda thread_id: [item])
    assert asyncio.run(_tick(service, hub)) == 1
    payload = json.loads(requests[0].content)
    assert payload['question_id'] == 'q-live'
    assert payload['im_instance_id'] == 'wechat-main' and payload['im_target'] == 'chat-1'


def test_pending_question_repeats_at_interval_at_most_three_times(db, runner, requests):
    hub = webhook_hub(db, requests)
    hub.update_reminder_settings({'question_repeat_min': 2})
    tid, _ = make_running_thread(db, with_streaming=False)
    item = _pending_question(15, 'q-repeat')
    item['thread_id'] = tid
    service = LongTaskReminderService(db, runner, hub, slot='single',
                                      question_lookup=lambda: [item])
    opened = time.time()
    assert asyncio.run(_tick(service, hub, now_ts=opened)) == 1
    assert asyncio.run(_tick(service, hub, now_ts=opened + 119)) == 0
    for offset in (120, 240, 360):
        assert asyncio.run(_tick(service, hub, now_ts=opened + offset)) == 1
    assert len(requests) == 4  # 首次 + 最多三次温和催办。
    state = json.loads(db.get_thread_reminder(tid)['last_question_notified_key'])
    assert state == {'question_id': 'q-repeat', 'count': 4, 'notified_at': opened + 360}


def test_watch_flag_consumed_only_after_actual_delivery_success(db, runner, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, runner, hub, slot='single')
    tid, _ = make_running_thread(db, started_min_ago=1, with_streaming=False)
    db.set_thread_reminder(tid, push_when_done=True)
    payload = {'thread_id': tid, 'message_id': 9, 'status': 'done',
               'content': '完成', 'duration_ms': 60_000}

    async def scenario():
        assert service.on_turn_finished(payload) is True
        assert db.get_thread_reminder(tid)['push_when_done'] is True
        await _flush(hub)
        assert db.get_thread_reminder(tid)['push_when_done'] is False

    asyncio.run(scenario())
    assert len(requests) == 1


def test_failed_delivery_preserves_watch_flag_for_retry(db, runner, requests):
    hub = PushHubManager(db, http_client_factory=_client_factory(requests, status=500))
    hub.update_config({'webhook': {'enabled': True, 'url': WEBHOOK_URL}})
    service = LongTaskReminderService(db, runner, hub, slot='single')
    tid, _ = make_running_thread(db, started_min_ago=1, with_streaming=False)
    db.set_thread_reminder(tid, push_when_done=True)
    payload = {'thread_id': tid, 'message_id': 9, 'status': 'done',
               'content': '完成', 'duration_ms': 60_000}
    assert asyncio.run(_finish(service, hub, payload)) is True
    assert db.get_thread_reminder(tid)['push_when_done'] is True
    # 新消息重试且通道恢复后，才消费标记。
    retry_hub = webhook_hub(db, requests)
    retry_service = LongTaskReminderService(db, runner, retry_hub, slot='single')
    payload['message_id'] = 10
    assert asyncio.run(_finish(retry_service, retry_hub, payload)) is True
    assert db.get_thread_reminder(tid)['push_when_done'] is False


def test_turn_finished_duplicate_suppression_metadata(db, runner, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, runner, hub, slot='single')
    tid, _ = make_running_thread(db, started_min_ago=40, with_streaming=False)
    db.set_thread_reminder(tid, push_when_done=True)
    payload = {'thread_id': tid, 'message_id': 11, 'status': 'done',
               'duration_ms': 40 * 60_000, 'already_notified_im': True}
    assert asyncio.run(_finish(service, hub, payload)) is False
    assert requests == []
    assert db.get_thread_reminder(tid)['push_when_done'] is False
    payload['already_notified_im'] = False
    payload['suppress_im_duplicate'] = True
    assert asyncio.run(_finish(service, hub, payload)) is False
    assert requests == []


def test_relay_event_has_cloud_direct_link_fields(db, requests):
    hub = webhook_hub(db, requests)
    service = LongTaskReminderService(db, None, hub, slot='single')
    relay = {'id': 'relay-link', 'target_thread_id': 't-target', 'prompt': '继续'}

    async def scenario():
        assert service.notify_relay_event(relay, phase='triggered', target_title='目标')
        await _flush(hub)

    asyncio.run(scenario())
    payload = json.loads(requests[0].content)
    assert payload['thread_id'] == 't-target' and payload['thread_title'] == '目标'
    assert payload['scope'] == 'cloud'
    assert payload['jump_url'].endswith('/#thread=t-target')
