"""跨设备通知去重专项测试：同设备订阅去重、展示判定、已读跳过 Web Push、
轮末单条推送归并与跨设备已读/确认后停止重复催办。"""

from __future__ import annotations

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
import time

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI
from starlette.testclient import TestClient

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
import modules.gateway_bridge as gb
from modules.http_routes import build_api_app
from modules.push_hub import PushHubManager, _b64u, decrypt_webpush_payload_for_test
from modules.push_routes import register_push_routes
from modules.reminder_engine import LongTaskReminderService


WEBHOOK_URL = 'https://hook.example.test/dedup'


class FakeDedupDB:
    """只实现推送去重与展示判定所需的最小数据库接口。"""

    def __init__(self):
        self.settings = {}
        self.threads = []
        self.thread_map = {}
        self.reminders = {}

    def get_setting(self, key, default=None):
        return self.settings.get(key, default)

    def set_setting(self, key, value):
        self.settings[key] = json.loads(json.dumps(value, ensure_ascii=False))

    def list_threads(self, limit=100):
        return self.threads

    def get_thread(self, thread_id):
        return self.thread_map.get(thread_id)

    def get_thread_reminder(self, thread_id):
        return self.reminders.get(thread_id)


def _receiver_key():
    return ec.generate_private_key(ec.SECP256R1())


def _public_b64(key):
    return _b64u(key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint))


def _subscription(endpoint, receiver_key, **extra):
    payload = {'endpoint': endpoint, 'label': '测试设备', 'platform': 'android',
               'keys': {'p256dh': _public_b64(receiver_key), 'auth': _b64u(b'a' * 16)}}
    payload.update(extra)
    return payload


def _client_factory(requests, status=200):
    def handler(request):
        requests.append(request)
        return httpx.Response(status, json={'ok': True})

    return lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _make_push_app(hub):
    app = FastAPI()
    register_push_routes(app, hub)
    return app


# ===================== 同设备订阅去重 =====================

def test_subscription_device_id_and_replace_id_dedup():
    """同 device_id 换 endpoint 或按 replace_id 替换时自动清理旧残留订阅。"""
    db = FakeDedupDB()
    hub = PushHubManager(db)
    key = _receiver_key()
    first = hub.upsert_subscription(_subscription(
        'https://push.example.test/device/old', key, device_id=' dev-1 '))
    assert len(db.get_setting('push_subscriptions')) == 1
    assert first['subscription']['device_id'] == 'dev-1'
    # 同设备新 endpoint：旧订阅被清理，只保留最新一条。
    second = hub.upsert_subscription(_subscription(
        'https://push.example.test/device/new', key, device_id='dev-1'))
    subs = db.get_setting('push_subscriptions')
    assert len(subs) == 1 and subs[0]['endpoint'].endswith('/device/new')
    assert second['subscription']['device_id'] == 'dev-1'
    assert second['subscription']['id'] != first['subscription']['id']
    # 按 replace_id 替换且不携带 device_id：旧订阅移除，脱敏字段保持旧键集合。
    third = hub.upsert_subscription(_subscription(
        'https://push.example.test/device/replaced', key,
        replace_id=second['subscription']['id']))
    subs = db.get_setting('push_subscriptions')
    assert len(subs) == 1 and subs[0]['endpoint'].endswith('/device/replaced')
    assert set(third['subscription']) == {
        'id', 'label', 'platform', 'endpoint_host', 'endpoint_hash', 'endpoint_masked',
        'created_at', 'last_ok_at', 'last_error', 'fail_count'}
    # 同 endpoint 再次上报可补写 device_id。
    updated = hub.upsert_subscription(_subscription(
        'https://push.example.test/device/replaced', key, device_id='dev-2'))
    assert updated['subscription']['device_id'] == 'dev-2'
    assert len(db.get_setting('push_subscriptions')) == 1


# ===================== 展示判定与路由 =====================

def test_should_display_reasons_and_route():
    """覆盖 unread/already_read/acked/superseded/archived 与测试/未知会话分支。"""
    db = FakeDedupDB()
    db.threads = [
        {'id': 't-unread', 'unread_done': 1},
        {'id': 't-read', 'unread_done': 0},
        {'id': 't-acked', 'unread_done': 1},
        {'id': 't-super', 'unread_done': 1},
        {'id': 't-arch', 'unread_done': 1},
    ]
    db.thread_map = {
        't-unread': {'id': 't-unread', 'unread_done': 1, 'last_msg_id': 10, 'archived': 0},
        't-read': {'id': 't-read', 'unread_done': 0, 'last_msg_id': 10, 'archived': 0},
        't-acked': {'id': 't-acked', 'unread_done': 1, 'last_msg_id': 7, 'archived': 0},
        't-super': {'id': 't-super', 'unread_done': 1, 'last_msg_id': 20, 'archived': 0},
        't-arch': {'id': 't-arch', 'unread_done': 1, 'last_msg_id': 10, 'archived': 1},
    }
    db.settings['inbox_acks'] = {'t-acked': {'mid': 7}}
    hub = PushHubManager(db)

    assert hub.should_display_notification(scope='cloud', target_id='t-unread') == {
        'ok': True, 'display': True, 'reason': 'unread', 'badge': 4}
    assert hub.should_display_notification(scope='cloud', target_id='t-read')['reason'] == 'already_read'
    assert hub.should_display_notification(
        scope='cloud', target_id='t-acked', message_id=7)['reason'] == 'acked'
    assert hub.should_display_notification(
        scope='cloud', target_id='t-acked', message_id=8)['display'] is True
    assert hub.should_display_notification(
        scope='cloud', target_id='t-super', message_id=15)['reason'] == 'superseded'
    assert hub.should_display_notification(
        scope='cloud', target_id='t-super',
        tag='tailai:cloud:t-super:msg:15:done')['reason'] == 'superseded'
    assert hub.should_display_notification(
        scope='cloud', target_id='t-arch')['reason'] == 'archived'
    assert hub.should_display_notification(
        scope='cloud', target_id='ghost')['reason'] == 'unknown_thread'
    assert hub.should_display_notification(
        scope='test', target_id='t-read')['reason'] == 'non_cloud_or_test'
    assert hub.should_display_notification(
        scope='cloud', target_id='')['reason'] == 'non_cloud_or_test'

    with TestClient(_make_push_app(hub)) as client:
        response = client.get('/api/push/should-display', params={
            'scope': 'cloud', 'id': 't-unread'})
        assert response.status_code == 200
        assert response.json()['display'] is True
        response = client.get('/api/push/should-display', params={
            'scope': 'cloud', 'id': 't-acked', 'mid': '7'})
        assert response.json()['display'] is False and response.json()['reason'] == 'acked'
        response = client.get('/api/push/should-display', params={
            'scope': 'cloud', 'id': 't-read'})
        assert response.json()['reason'] == 'already_read'


def test_question_remind_skips_after_viewed_watermark():
    """提问催办仅在当前提问 viewed 为真时静默跳过。"""
    db = FakeDedupDB()
    db.threads = [{'id': 't-q', 'unread_done': 0}]
    db.thread_map = {'t-q': {'id': 't-q', 'unread_done': 0}}
    db.reminders = {'t-q': {'last_question_notified_key': json.dumps({
        'question_id': 'q-1', 'count': 1, 'notified_at': 1, 'viewed': True})}}
    hub = PushHubManager(db)
    result = hub.should_display_notification(
        scope='cloud', target_id='t-q', tag='tailai:cloud:t-q:remind:q:t-q:q-1')
    assert result['display'] is False and result['reason'] == 'already_read'


def test_real_database_question_remind_delivers_before_viewed_and_skips_after(tmp_path):
    """真实 HubDatabase：unread_done=0 且未查看的提问催办应正向投递，查看后即使未读也跳过。"""
    db = HubDatabase(tmp_path / 'question-real.db')
    try:
        requests = []
        hub = PushHubManager(db, http_client_factory=_client_factory(requests))
        key = _receiver_key()
        sub = _subscription('https://push.example.test/device/question', key)
        hub.upsert_subscription(sub)
        hub.update_config({'web_push_enabled': True})
        tid = db.create_thread(title='真实提问会话')['id']
        mid = int(db.add_message(tid, 'assistant', '等待回答', status='streaming')['id'])
        # 运行中的会话轮次开始时 unread_done 为 0，且真实 get_thread 不含 pending_question 字段。
        db.set_thread_run_state(tid, last_status='running', unread_done=0)
        item = _question_item(tid, 'q-real')
        service = LongTaskReminderService(
            db, _FakeRunner(), hub, slot='single', question_lookup=lambda: [item])
        db.mark_thread_reminder_notified(tid, question_key=json.dumps({
            'question_id': 'q-real', 'count': 1, 'notified_at': time.time(), 'viewed': False}))
        tag = f'tailai:cloud:{tid}:remind:q:{tid}:q-real'
        # 未查看：即使 unread_done=0 也必须允许展示并真实投递 Web Push。
        decision = hub.should_display_notification(
            scope='cloud', target_id=tid, tag=tag, event_type='question_remind',
            status='awaiting_input', question_id='q-real')
        assert decision['display'] is True and decision['reason'] == 'unread'
        event = {'event_type': 'question_remind', 'scope': 'cloud', 'target_id': tid,
                 'title': '提问待回答：真实提问会话', 'body': '请选择方案',
                 'status': 'awaiting_input', 'dedup_token': f'remind:q:{tid}:q-real',
                 'question_id': 'q-real'}
        delivered = asyncio.run(hub._deliver_web_push(event, hub._config()))
        assert len(delivered) == 1 and delivered[0]['ok'] is True and len(requests) == 1
        payload = json.loads(decrypt_webpush_payload_for_test(
            requests[0].content, sub['keys']['p256dh'], sub['keys']['auth'],
            as_private_key=key))
        assert 'remind:q:' in payload['data']['tag']
        # 查看后写入 viewed=True；即使随后 unread_done 仍大于 0（ack mark_read=False），也必须跳过。
        assert service.mark_question_viewed(tid) is True
        state = json.loads(db.get_thread_reminder(tid)['last_question_notified_key'])
        assert state['viewed'] is True and state['question_id'] == 'q-real'
        db.set_thread_run_state(tid, unread_done=1)
        decision = hub.should_display_notification(
            scope='cloud', target_id=tid, tag=tag, event_type='question_remind',
            status='awaiting_input', question_id='q-real')
        assert decision['display'] is False and decision['reason'] == 'already_read'
        assert asyncio.run(hub._deliver_web_push(event, hub._config())) == []
        assert len(requests) == 1
        # 新提问 id 不受旧提问 viewed 水位影响，仍应允许展示。
        new_tag = f'tailai:cloud:{tid}:remind:q:{tid}:q-new'
        decision = hub.should_display_notification(
            scope='cloud', target_id=tid, tag=new_tag, event_type='question_remind',
            status='awaiting_input', question_id='q-new')
        assert decision['display'] is True
    finally:
        db.close()


def test_real_database_running_long_task_remind_not_suppressed(tmp_path):
    """真实 HubDatabase：运行中长任务提醒在 unread_done=0 时仍应投递 Web Push。"""
    db = HubDatabase(tmp_path / 'long-real.db')
    try:
        requests = []
        hub = PushHubManager(db, http_client_factory=_client_factory(requests))
        key = _receiver_key()
        sub = _subscription('https://push.example.test/device/long', key)
        hub.upsert_subscription(sub)
        hub.update_config({'web_push_enabled': True})
        tid = db.create_thread(title='长任务真实会话')['id']
        mid = int(db.add_message(tid, 'assistant', '仍在执行', status='streaming')['id'])
        db.set_thread_run_state(tid, last_status='running', unread_done=0)
        event = {'event_type': 'remind', 'scope': 'cloud', 'target_id': tid,
                 'title': '长任务已运行 31 分钟：长任务真实会话', 'body': '仍在执行',
                 'status': 'running', 'dedup_token': f'remind:long:{tid}:{mid}'}
        decision = hub.should_display_notification(
            scope='cloud', target_id=tid,
            tag=f'tailai:cloud:{tid}:remind:long:{tid}:{mid}',
            event_type='remind', status='running',
            dedup_token=f'remind:long:{tid}:{mid}')
        assert decision['display'] is True
        delivered = asyncio.run(hub._deliver_web_push(event, hub._config()))
        assert len(delivered) == 1 and delivered[0]['ok'] is True and len(requests) == 1
        payload = json.loads(decrypt_webpush_payload_for_test(
            requests[0].content, sub['keys']['p256dh'], sub['keys']['auth'],
            as_private_key=key))
        assert 'remind:long:' in payload['data']['tag']
        # 轮末完成提醒仍按已读会话跳过，避免把运行中提醒的放行误用于完成通知。
        done_decision = hub.should_display_notification(
            scope='cloud', target_id=tid,
            tag=f'tailai:cloud:{tid}:remind:done:{tid}:{mid}:done',
            event_type='remind', status='done',
            dedup_token=f'remind:done:{tid}:{mid}:done')
        assert done_decision['display'] is False and done_decision['reason'] == 'already_read'
    finally:
        db.close()


# ===================== Web Push 跳过已读并携带 tag/mid =====================

def test_web_push_skips_read_thread_and_business_data_has_tag_mid():
    """已读会话不投递 Web Push；未读业务推送 data 携带 tag 与 mid。"""
    db = FakeDedupDB()
    db.threads = [{'id': 't1', 'unread_done': 1}]
    db.thread_map = {'t1': {'id': 't1', 'unread_done': 1, 'last_msg_id': 5}}
    requests = []
    hub = PushHubManager(db, http_client_factory=_client_factory(requests))
    key = _receiver_key()
    sub = _subscription('https://push.example.test/device/1', key)
    hub.upsert_subscription(sub)
    event = {'event_type': 'done', 'scope': 'cloud', 'target_id': 't1',
             'title': '完成', 'body': '内容', 'dedup_token': 'msg:5:done', 'message_id': 5}

    result = asyncio.run(hub._deliver_web_push(event, hub._config()))
    assert len(result) == 1 and result[0]['ok'] is True and len(requests) == 1
    raw = decrypt_webpush_payload_for_test(
        requests[0].content, sub['keys']['p256dh'], sub['keys']['auth'],
        as_private_key=key)
    payload = json.loads(raw)
    assert payload['data']['tag'] == 'tailai:cloud:t1:msg:5:done'
    assert payload['data']['mid'] == 5

    # 另一设备已读后 unread_done 归零：同一业务推送静默跳过，不再发网络请求。
    db.thread_map['t1']['unread_done'] = 0
    skipped = asyncio.run(hub._deliver_web_push(event, hub._config()))
    assert skipped == [] and len(requests) == 1

    # 测试推送仍保持原有 data 结构，不附加 tag/mid。
    test_event = {'event_type': 'done', 'scope': 'test', 'target_id': '',
                  'title': '推送测试', 'body': '测试', 'dedup_token': ''}
    test_result = asyncio.run(hub._deliver_web_push(test_event, hub._config()))
    assert test_result and len(requests) == 2
    test_payload = json.loads(decrypt_webpush_payload_for_test(
        requests[1].content, sub['keys']['p256dh'], sub['keys']['auth'],
        as_private_key=key))
    assert test_payload['data'] == {'scope': 'test', 'id': '', 'url': '/'}


# ===================== 轮末单条推送归并 =====================

def test_long_task_unified_token_single_push_and_skip_gate(tmp_path):
    """长任务/跑完推我使用统一 msg 令牌只投递一条富摘要，并验证接管判定。"""
    db = HubDatabase(tmp_path / 'dedup.db')
    try:
        requests = []
        hub = PushHubManager(db, http_client_factory=_client_factory(requests))
        hub.update_config({'webhook': {'enabled': True, 'url': WEBHOOK_URL}})
        service = LongTaskReminderService(db, None, hub, slot='single')
        thread = db.create_thread(title='长任务会话')
        tid = thread['id']
        message = db.add_message(tid, 'assistant', '完成摘要正文', status='done')
        mid = int(message['id'])
        db.set_thread_run_state(tid, last_status='done', unread_done=1)

        # 未开启跑完推我且耗时不足阈值：提醒引擎不接管。
        assert service.will_handle_turn_finished(tid, 5 * 60_000) is False
        db.set_thread_reminder(tid, push_when_done=True)
        assert service.will_handle_turn_finished(tid, 5 * 60_000) is True
        hub.update_config({'events': {'remind': False}})
        assert service.will_handle_turn_finished(tid, 5 * 60_000) is False
        hub.update_config({'events': {'remind': True}})
        db.set_thread_reminder(tid, push_when_done=False)
        assert service.will_handle_turn_finished(tid, 40 * 60_000) is True

        payload = {'thread_id': tid, 'message_id': mid, 'status': 'done',
                   'content': '长任务完成正文', 'duration_ms': 40 * 60_000,
                   'unified_dedup_token': f'msg:{mid}:done'}

        async def scenario():
            first = service.on_turn_finished(payload)
            # 同轮简版 done 与富摘要共用 msg 令牌，底座去重保证不会双发。
            duplicate = hub.notify_task_event(
                event_type='done', scope='cloud', target_id=tid,
                title='简版完成', body='简版', dedup_token=f'msg:{mid}:done',
                message_id=mid)
            await asyncio.gather(*tuple(hub._pending_tasks))
            return first, duplicate

        first, duplicate = asyncio.run(scenario())
        assert first is True and duplicate is False
        assert len(requests) == 1
        body = json.loads(requests[0].content)
        assert body['event_type'] == 'remind' and body['status'] == 'done'
        assert body['dedup_token'] == f'msg:{mid}:done'
        assert body['message_id'] == mid and body['thread_id'] == tid
        assert '耗时约 40 分钟' in body['body']
    finally:
        db.close()


# ===================== 已读/确认后停止重复催办 =====================

class _FakeRunner:
    """提醒引擎巡检所需的活跃会话替身。"""

    def active_thread_ids(self):
        return set()


def _question_item(tid, qid):
    return {'thread_id': tid,
            'question': {'id': qid, 'title': '确认方案', 'message': '请选择方案',
                         'questions': [{'question': '选哪个？',
                                        'options': [{'label': '方案一'}, {'label': '方案二'}]}]}}


async def _tick(service, hub, now_ts=None):
    sent = await service.tick(now_ts=now_ts)
    await asyncio.gather(*tuple(hub._pending_tasks))
    return sent


def test_read_route_marks_question_viewed_and_stops_repeat(tmp_path):
    """任意设备调用 /read 后写入 viewed 水位，同一提问不再重复催办；新提问恢复提醒。"""
    db = HubDatabase(tmp_path / 'read.db')
    try:
        requests = []
        hub = PushHubManager(db, http_client_factory=_client_factory(requests))
        hub.update_config({'webhook': {'enabled': True, 'url': WEBHOOK_URL}})
        hub.update_reminder_settings({'question_repeat_min': 2})
        tid = db.create_thread(title='提问会话')['id']
        holder = {'item': _question_item(tid, 'q-read')}
        service = LongTaskReminderService(
            db, _FakeRunner(), hub, slot='single',
            question_lookup=lambda: [holder['item']] if holder['item'] else [])
        # 用真实 HTTP 路由验证 /read 接线。
        router = LocalExitProxyRouter(port=0)
        runner = ThreadRunManager(db, router)
        runner.reminder_service = service
        api_app = build_api_app(db, router, runner, push_hub=hub, reminder_service=service)
        opened = time.time()
        assert asyncio.run(_tick(service, hub, now_ts=opened)) == 1
        assert len(requests) == 1
        with TestClient(api_app, client=('127.0.0.1', 50000), headers={
                'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}) as client:
            response = client.post(f'/api/threads/{tid}/read')
            assert response.status_code == 200, response.text
        state = json.loads(db.get_thread_reminder(tid)['last_question_notified_key'])
        assert state['question_id'] == 'q-read' and state['viewed'] is True
        # 超过重复间隔也不再催办同一提问。
        assert asyncio.run(_tick(service, hub, now_ts=opened + 3600)) == 0
        assert len(requests) == 1
        # 新提问 id 变化后自动恢复首次提醒。
        holder['item'] = _question_item(tid, 'q-new')
        assert asyncio.run(_tick(service, hub, now_ts=opened + 3700)) == 1
        assert len(requests) == 2
    finally:
        db.close()


def test_inbox_ack_marks_question_viewed_and_broadcasts(tmp_path, monkeypatch):
    """任意设备 /inbox/ack 后停止重复催办，并广播 inbox_ack 让在线设备静默旧通知。"""
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')
    db = HubDatabase(tmp_path / 'ack.db')
    try:
        requests = []
        hub = PushHubManager(db, http_client_factory=_client_factory(requests))
        hub.update_config({'webhook': {'enabled': True, 'url': WEBHOOK_URL}})
        hub.update_reminder_settings({'question_repeat_min': 2})
        tid = db.create_thread(title='待确认会话')['id']
        mid = int(db.add_message(tid, 'assistant', '请确认方案', status='done')['id'])
        db.set_thread_run_state(tid, last_status='done', unread_done=1)
        holder = {'item': _question_item(tid, 'q-ack')}
        service = LongTaskReminderService(
            db, _FakeRunner(), hub, slot='single',
            question_lookup=lambda: [holder['item']] if holder['item'] else [])
        router = LocalExitProxyRouter(port=0)
        runner = ThreadRunManager(db, router)
        runner.reminder_service = service
        broadcasts = []
        original_broadcast = runner.broadcast_global

        def spy_broadcast(event):
            broadcasts.append(event)
            return original_broadcast(event)

        monkeypatch.setattr(runner, 'broadcast_global', spy_broadcast)
        api_app = build_api_app(db, router, runner, push_hub=hub, reminder_service=service)
        opened = time.time()
        assert asyncio.run(_tick(service, hub, now_ts=opened)) == 1
        assert len(requests) == 1
        with TestClient(api_app, client=('127.0.0.1', 50000), headers={
                'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}) as client:
            response = client.post('/api/inbox/ack', json={'thread_id': tid, 'message_id': mid})
            assert response.status_code == 200, response.text
        state = json.loads(db.get_thread_reminder(tid)['last_question_notified_key'])
        assert state['question_id'] == 'q-ack' and state['viewed'] is True
        assert any(event.get('type') == 'inbox_ack'
                   and (event.get('acks') or {}).get(tid) == mid for event in broadcasts)
        assert asyncio.run(_tick(service, hub, now_ts=opened + 3600)) == 0
        assert len(requests) == 1
    finally:
        db.close()


# ===================== 仅凭 tag 的展示判定回归 =====================

def test_should_display_question_tag_only_before_and_after_read_route(tmp_path):
    """仅传 tag 查询实时提问推送：未查看时运行中 unread_done=0 仍展示，/read 后跳过。"""
    db = HubDatabase(tmp_path / 'question-tag.db')
    try:
        hub = PushHubManager(db)
        tid = db.create_thread(title='实时提问会话')['id']
        # 会话运行中且未读完成数为 0，模拟 cli_runners 发送的实时提问推送场景。
        db.set_thread_run_state(tid, last_status='running', unread_done=0)
        db.mark_thread_reminder_notified(tid, question_key=json.dumps({
            'question_id': 'q1', 'count': 1, 'notified_at': time.time(), 'viewed': False}))
        item = _question_item(tid, 'q1')
        service = LongTaskReminderService(
            db, _FakeRunner(), hub, slot='single', question_lookup=lambda: [item])
        router = LocalExitProxyRouter(port=0)
        runner = ThreadRunManager(db, router)
        runner.reminder_service = service
        api_app = build_api_app(db, router, runner, push_hub=hub, reminder_service=service)
        tag = f'tailai:cloud:{tid}:question:q1'
        with TestClient(api_app, client=('127.0.0.1', 50000), headers={
                'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}) as client:
            response = client.get('/api/push/should-display', params={
                'scope': 'cloud', 'id': tid, 'tag': tag})
            assert response.status_code == 200
            assert response.json()['display'] is True
            response = client.post(f'/api/threads/{tid}/read')
            assert response.status_code == 200, response.text
            response = client.get('/api/push/should-display', params={
                'scope': 'cloud', 'id': tid, 'tag': tag})
            assert response.status_code == 200
            assert response.json()['display'] is False
        state = json.loads(db.get_thread_reminder(tid)['last_question_notified_key'])
        assert state['viewed'] is True and state['question_id'] == 'q1'
    finally:
        db.close()


def test_should_display_running_long_remind_tag_only_and_thread_running():
    """仅凭 remind:long tag 或 thread.running 判定运行中长任务，不因 unread_done=0 误判已读。"""
    db = FakeDedupDB()
    db.threads = [
        {'id': 't-long', 'unread_done': 0},
        {'id': 't-run', 'unread_done': 0},
    ]
    db.thread_map = {
        't-long': {'id': 't-long', 'unread_done': 0, 'archived': 0},
        't-run': {'id': 't-run', 'unread_done': 0, 'archived': 0, 'running': 1},
    }
    hub = PushHubManager(db)
    with TestClient(_make_push_app(hub)) as client:
        response = client.get('/api/push/should-display', params={
            'scope': 'cloud', 'id': 't-long',
            'tag': 'tailai:cloud:t-long:remind:long:42'})
        assert response.status_code == 200
        assert response.json()['display'] is True
        response = client.get('/api/push/should-display', params={
            'scope': 'cloud', 'id': 't-run'})
        assert response.status_code == 200
        assert response.json()['display'] is True
    assert hub.should_display_notification(
        scope='cloud', target_id='t-long',
        tag='tailai:cloud:t-long:remind:long:42')['display'] is True
    assert hub.should_display_notification(
        scope='cloud', target_id='t-run')['display'] is True


def test_web_push_business_payload_has_sent_at_and_test_push_omits():
    """真实业务 Web Push 顶层带数值型 sent_at，测试推送保持原结构不附加。"""
    db = FakeDedupDB()
    db.threads = [{'id': 't1', 'unread_done': 1}]
    db.thread_map = {'t1': {'id': 't1', 'unread_done': 1, 'last_msg_id': 5}}
    requests = []
    hub = PushHubManager(db, http_client_factory=_client_factory(requests))
    key = _receiver_key()
    sub = _subscription('https://push.example.test/device/sent-at', key)
    hub.upsert_subscription(sub)
    event = {'event_type': 'done', 'scope': 'cloud', 'target_id': 't1',
             'title': '完成', 'body': '内容', 'dedup_token': 'msg:5:done', 'message_id': 5}
    before = time.time()
    result = asyncio.run(hub._deliver_web_push(event, hub._config()))
    after = time.time()
    assert len(result) == 1 and result[0]['ok'] is True and len(requests) == 1
    payload = json.loads(decrypt_webpush_payload_for_test(
        requests[0].content, sub['keys']['p256dh'], sub['keys']['auth'],
        as_private_key=key))
    assert isinstance(payload['sent_at'], float)
    assert before <= payload['sent_at'] <= after
    test_event = {'event_type': 'done', 'scope': 'test', 'target_id': '',
                  'title': '推送测试', 'body': '测试', 'dedup_token': ''}
    test_result = asyncio.run(hub._deliver_web_push(test_event, hub._config()))
    assert test_result and len(requests) == 2
    test_payload = json.loads(decrypt_webpush_payload_for_test(
        requests[1].content, sub['keys']['p256dh'], sub['keys']['auth'],
        as_private_key=key))
    assert 'sent_at' not in test_payload
    assert test_payload['data'] == {'scope': 'test', 'id': '', 'url': '/'}


# ===================== 实时提问推送与巡检去重 =====================

def _open_question_via_runner(db, hub, tmp_path, monkeypatch, payload):
    """驱动真实 start_turn 的 opened 提问回调，返回打开后的提问键。"""
    monkeypatch.setattr(gb, 'local_gateway', lambda db_, engine, row=None: False)
    tid = db.create_thread(
        title='实时提问去重', workspace_dir=str(tmp_path / 'ws'),
        preferred_engine='codex')['id']
    manager = ThreadRunManager(db, LocalExitProxyRouter())
    manager.push_hub = hub

    async def fake_run_turn_task(self, **kwargs):
        # 轮次任务替身：提问打开回调由测试直接驱动。
        await asyncio.sleep(3600)

    monkeypatch.setattr(ThreadRunManager, '_run_turn_task', fake_run_turn_task)

    async def scenario():
        await manager.start_turn(tid, '委托任务', 'codex', permission_mode='delegate')
        control = manager._controls.get(tid)
        assert control is not None
        control.open_question(dict(payload))
        await asyncio.gather(*tuple(hub._pending_tasks))
        control.cancel_pending_question('测试收尾')

    asyncio.run(scenario())
    return tid


def test_question_opened_push_marks_watermark_and_blocks_duplicate_reminder(tmp_path, monkeypatch):
    """实时提问推送入队后写入首次水位：单次模式下 4 秒后与更晚巡检都不再重复催办。"""
    db = HubDatabase(tmp_path / 'q-open-single.db')
    try:
        requests = []
        hub = PushHubManager(db, http_client_factory=_client_factory(requests))
        hub.update_config({'webhook': {'enabled': True, 'url': WEBHOOK_URL}})
        # 拉高长任务阈值，避免较晚巡检命中长任务提醒干扰提问去重断言。
        hub.update_reminder_settings({'long_task_threshold_min': 240})
        payload = {'id': 'q-open-1', 'title': '请确认', 'message': '选择方案',
                   'questions': [{'question': '选哪个？',
                                  'options': [{'label': '方案一'}, {'label': '方案二'}]}]}
        tid = _open_question_via_runner(db, hub, tmp_path, monkeypatch, payload)
        # 首次实时提问推送已发出，并同步记录了 count=1、viewed=False 的水位。
        assert len(requests) == 1
        state = json.loads(db.get_thread_reminder(tid)['last_question_notified_key'])
        assert state['question_id'] == 'q-open-1'
        assert state['count'] == 1 and state['viewed'] is False
        item = _question_item(tid, 'q-open-1')
        service = LongTaskReminderService(
            db, _FakeRunner(), hub, slot='single', question_lookup=lambda: [item])
        opened = time.time()
        # 4 秒后的巡检因 count>=1 直接跳过；单次模式即使很久以后也不会重发。
        assert asyncio.run(_tick(service, hub, now_ts=opened + 4)) == 0
        assert asyncio.run(_tick(service, hub, now_ts=opened + 3600)) == 0
        assert len(requests) == 1
    finally:
        db.close()


def test_question_opened_push_watermark_keeps_repeat_reminder_schedule(tmp_path, monkeypatch):
    """开启周期催办后：4 秒后跳过，满间隔且未查看时正常发送第 2 次催办。"""
    db = HubDatabase(tmp_path / 'q-open-repeat.db')
    try:
        requests = []
        hub = PushHubManager(db, http_client_factory=_client_factory(requests))
        hub.update_config({'webhook': {'enabled': True, 'url': WEBHOOK_URL}})
        # 拉高长任务阈值，避免巡检顺带触发长任务提醒影响计数断言。
        hub.update_reminder_settings({'question_repeat_min': 10, 'long_task_threshold_min': 240})
        payload = {'id': 'q-open-2', 'title': '请确认', 'message': '选择方案',
                   'questions': [{'question': '选哪个？',
                                  'options': [{'label': '方案一'}, {'label': '方案二'}]}]}
        tid = _open_question_via_runner(db, hub, tmp_path, monkeypatch, payload)
        assert len(requests) == 1
        item = _question_item(tid, 'q-open-2')
        service = LongTaskReminderService(
            db, _FakeRunner(), hub, slot='single', question_lookup=lambda: [item])
        opened = time.time()
        # 4 秒后尚未达到 10 分钟间隔，不重复催办。
        assert asyncio.run(_tick(service, hub, now_ts=opened + 4)) == 0
        assert len(requests) == 1
        # 满 11 分钟且用户仍未查看，正常发送第 2 次催办。
        assert asyncio.run(_tick(service, hub, now_ts=opened + 11 * 60)) == 1
        assert len(requests) == 2
        state = json.loads(db.get_thread_reminder(tid)['last_question_notified_key'])
        assert state['question_id'] == 'q-open-2' and state['count'] == 2
    finally:
        db.close()
