"""Offline acceptance tests for multi-instance modules.im_channels / im_routes."""
from __future__ import annotations

import asyncio
import copy
import json
import os
import sqlite3
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules import im_channels
from modules.db import HubDatabase
from modules.im_channels import IMChannelManager, render_question_for_im
from modules.im_protocols import IMProtocolError, InboundIMMessage
from modules.im_routes import register_im_routes

WECHAT_SECRET = ''.join(('wechat-secre', 't-1234567890'))
FEISHU_SECRET = ''.join(('feishu-secre', 't-1234567890'))
TELEGRAM_SECRET = ''.join(('123456:telegram-', 'secret-1234567890'))


def run(coro):
    return asyncio.run(coro)


async def wait_until(predicate, timeout=1.5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.02)
    assert predicate()


class FakeRunner:
    def __init__(self):
        self.running = set()
        self.start_calls, self.enqueue_calls, self.stop_calls = [], [], []
        self.questions = {}
        self.answers = []
        self.queue = {}
        self.start_error = None
        self.enqueue_result = None

    def is_running(self, tid):
        return tid in self.running

    def get_pending_question(self, tid):
        return self.questions.get(tid)

    def get_pending_questions_map(self):
        return dict(self.questions)

    def get_queue_items(self, tid):
        return list(self.queue.get(tid, []))

    async def start_turn(self, tid, text, **kwargs):
        # 真实 runner 在触发 on_question_opened 前已登记 live pending；测试替身保持同一时序。
        opened = kwargs.get('on_question_opened')
        if callable(opened):
            async def opened_with_pending(payload, *args, **callback_kwargs):
                if isinstance(payload, dict) and (payload.get('questions') or payload.get('question')):
                    self.questions[tid] = copy.deepcopy(payload)
                result = opened(payload, *args, **callback_kwargs)
                if asyncio.iscoroutine(result):
                    return await result
                return result
            kwargs['on_question_opened'] = opened_with_pending
        self.start_calls.append((tid, text, kwargs))
        if self.start_error:
            raise self.start_error
        return {'ok': True, 'thread': {'id': tid}}

    async def enqueue_turn(self, tid, text, **kwargs):
        self.enqueue_calls.append((tid, text, kwargs))
        self.queue.setdefault(tid, []).append({'id': f'q{len(self.queue[tid]) + 1}', 'text': text})
        return self.enqueue_result or {'queued': True}

    async def stop_turn(self, tid, **kwargs):
        self.stop_calls.append(tid)
        return True

    def respond_pending_question(self, tid, qid, action, answers=None, note=''):
        pending = self.questions.get(tid)
        if not pending or pending.get('id') != qid:
            raise KeyError('当前没有等待回答的提问')
        self.answers.append((tid, qid, action, answers, note))
        self.questions.pop(tid, None)
        return {'ok': True}

    def subscribe(self, tid):
        return asyncio.Queue()

    def unsubscribe(self, tid, queue):
        pass

    async def clear_queue(self, tid):
        return len(self.queue.pop(tid, []))

    async def resume_queue(self, tid):
        return {'ok': True}

    def get_action_approval(self, ref):
        return {'id': ref, 'code': ref, 'thread_id': self.approval_thread, 'title': '测试审批'}


class FakeTelegramAdapter:
    def __init__(self):
        self.sent, self.actions, self.me_calls = [], [], []
        self.me_result = {'id': 42, 'username': 'offline_bot', 'is_bot': True}
        self.me_error = None
        self.updates = ([], 0)
        self.closed = False

    async def send_message(self, *args, **kwargs):
        self.sent.append((args, kwargs))
        return {'message_id': str(len(self.sent))}

    async def send_chat_action(self, *args, **kwargs):
        self.actions.append((args, kwargs))

    async def get_me(self, *args, **kwargs):
        self.me_calls.append((args, kwargs))
        if self.me_error:
            raise self.me_error
        return dict(self.me_result)

    async def get_updates(self, *args, **kwargs):
        await asyncio.sleep(0.01)
        return self.updates

    async def close(self):
        self.closed = True


class FakeWeChatAdapter:
    def __init__(self):
        self.sent, self.start_calls, self.poll_calls = [], [], []
        self.statuses = []
        self.qr_result = {'qrcode': 'offline-qr', 'qrcode_svg': '<svg/>',
                          'base_url': 'https://ilink.example.test'}
        self.send_error = None
        self.updates = ([], '')
        self.closed = False

    async def send_message(self, *args, **kwargs):
        self.sent.append((args, kwargs))
        if self.send_error:
            raise self.send_error
        return {'ret': 0}

    async def start_qr_login(self, **kwargs):
        self.start_calls.append(kwargs)
        return dict(self.qr_result)

    async def poll_qr_status(self, *args, **kwargs):
        self.poll_calls.append((args, kwargs))
        return dict(self.statuses.pop(0)) if self.statuses else {'status': 'wait'}

    async def get_updates(self, *args, **kwargs):
        await asyncio.sleep(0.01)
        return self.updates

    async def close(self):
        self.closed = True


class FakeFeishuAdapter:
    def __init__(self):
        self.sent, self.verify_calls = [], []
        self.verify_result = {'app_name': 'Offline Bot', 'bot_name': 'Offline Bot'}
        self.verify_error = None
        self.closed = False

    async def send_message(self, *args, **kwargs):
        self.sent.append((args, kwargs))
        return {'code': 0, 'data': {'message_id': f'fs{len(self.sent)}'}}

    async def verify_app(self, *args, **kwargs):
        self.verify_calls.append((args, kwargs))
        if self.verify_error:
            raise self.verify_error
        return dict(self.verify_result)

    async def close(self):
        self.closed = True


class FakeWSRunner:
    def __init__(self, *args, **kwargs):
        self.started = self.stopped = False

    def start(self):
        self.started = True

    async def stop(self):
        self.stopped = True


class FakeGate:
    def __init__(self):
        self.calls = []

    def parse_im_approval_command(self, text):
        parts = text.split()
        if len(parts) == 2 and parts[0] in ('/approve', '/reject'):
            return ('approve' if parts[0] == '/approve' else 'reject', parts[1], '')
        return None

    def approve(self, code, **kwargs):
        self.calls.append(('approve', code, kwargs))
        return {'ok': True, 'already_decided': False, 'approval': {'title': 'T', 'thread_id': 't1'}}

    def reject(self, code, **kwargs):
        self.calls.append(('reject', code, kwargs))
        return {'ok': True, 'already_decided': False, 'approval': {'title': 'T', 'thread_id': 't1'}}


@pytest.fixture()
def env(tmp_path):
    database = HubDatabase(tmp_path / 'im.db')
    managers = []

    def make(*, runner=None, telegram=None, wechat=None, feishu=None, ws_factory=None, gate=None):
        runner = runner or FakeRunner()
        adapters = {'telegram': telegram or FakeTelegramAdapter(),
                    'wechat': wechat or FakeWeChatAdapter(), 'feishu': feishu or FakeFeishuAdapter()}
        manager = IMChannelManager(database, runner, telegram_adapter=adapters['telegram'],
            wechat_adapter=adapters['wechat'], feishu_adapter=adapters['feishu'],
            ws_runner_factory=ws_factory or FakeWSRunner, action_gate=gate)
        manager.update_config({'defaults': {'engine': 'agy'}})
        managers.append(manager)
        return SimpleNamespace(manager=manager, db=database, runner=runner, **adapters)

    yield SimpleNamespace(make=make, db=database, managers=managers)
    database.close()


def inbound(channel='telegram', text='hello', *, message_id='m1', sender='user-1',
            chat='chat-1', context_token='', chat_type='private', instance_id='',
            attachments=None, reply_to_id=''):
    return InboundIMMessage(channel, message_id, sender, chat, text,
        context_token=context_token, chat_type=chat_type, instance_id=instance_id,
        attachments=attachments or [], reply_to_id=reply_to_id)


def allow(manager, channel='telegram', user='user-1', instance_id=''):
    key = instance_id or manager._primary(channel)['id']
    return manager.patch_instance(key, {'allow_users': [user]})


def configure_telegram(manager, **extra):
    patch = {'enabled': True, 'bot_token': TELEGRAM_SECRET, 'push_target': 'chat-1',
             'push_scope': 'all', 'allow_users': ['user-1']}
    patch.update(extra)
    return manager.update_config({'telegram': patch})


def seed_config(db, config):
    db.set_setting(im_channels._CONFIG_KEY, config)
    return config


def sent_text(channel, call):
    return call[0][3] if channel == 'feishu' else call[0][2]


def wechat_cfg(iid='wechat-default', **extra):
    value = dict(id=iid, type='wechat', name=iid, enabled=True, push_enabled=True,
                 chat_enabled=True, token=WECHAT_SECRET, ilink_bot_id=f'bot-{iid}',
                 ilink_user_id=f'wx-{iid}', base_url='https://ilink.example.test',
                 allow_users=[f'wx-{iid}'], push_target=f'wx-{iid}')
    value.update(extra)
    return value


def telegram_cfg(iid='telegram-default', **extra):
    value = dict(id=iid, type='telegram', name=iid, enabled=True, push_enabled=True,
                 chat_enabled=True, bot_token=TELEGRAM_SECRET, allow_users=['user-1'],
                 push_target='chat-1')
    value.update(extra)
    return value


def question(qid='q1', *, multi=False):
    return {'id': qid, 'mode': 'live', 'title': '请选择', 'message': '完整题干：要采用哪种方案？',
            'questions': [{'id': 'a', 'question': '选择方案', 'multi_select': multi,
                           'allow_other': True, 'options': [
                               {'id': '1', 'value': 'plan', 'label': '方案A', 'description': '稳健'},
                               {'id': '2', 'value': 'fast', 'label': '方案B'}]}]}


# ---------------------------------------------------------------------------
# 多实例、迁移、版本与共享状态
# ---------------------------------------------------------------------------

def test_legacy_config_migrates_to_three_instances_and_masks_secrets(env):
    seed_config(env.db, {'channels': {'wechat': wechat_cfg(), 'feishu': {'app_id': 'a', 'app_secret': FEISHU_SECRET},
                                    'telegram': {'bot_token': TELEGRAM_SECRET}},
                         'telegram_offset': 42, 'wechat_buf': 'cursor',
                         'wechat_context_token': 'ctx', 'wechat_context_token_updated_at': time.time(),
                         'active_threads': {'telegram:chat-1': 'abc'}})
    manager = env.make().manager
    public = manager.get_public_config()
    assert [i['id'] for i in public['instances']] == ['wechat-default', 'feishu-default', 'telegram-default']
    assert public['config_version'] >= 1
    assert set(public['channels']) == {'wechat', 'feishu', 'telegram'}
    assert manager._state['telegram_offset']['telegram-default'] == 42
    assert manager._state['wechat_buf']['wechat-default'] == 'cursor'
    assert manager._state['context_tokens']['wechat-default']['']['token'] == 'ctx'
    encoded = json.dumps(public)
    assert WECHAT_SECRET not in encoded and FEISHU_SECRET not in encoded and TELEGRAM_SECRET not in encoded


def test_merge_state_migrates_legacy_scalar_cursors_and_token():
    saved = {'telegram_offset': 123, 'wechat_buf': 'cursor-abc',
             'wechat_context_token': 'tok-1',
             'wechat_context_token_updated_at': 123.5,
             'wechat_context_token_expired': True,
             'runtime': {'wechat': {'connected': True}}}

    state = IMChannelManager._merge_state(saved)

    assert state['telegram_offset'] == {'telegram-default': 123}
    assert state['wechat_buf'] == {'wechat-default': 'cursor-abc'}
    assert state['context_tokens']['wechat-default'][''] == {
        'token': 'tok-1', 'updated_at': 123.5, 'expired': True}
    assert state['runtime']['wechat-default']['connected'] is True


@pytest.mark.parametrize('context_tokens', ['invalid', {'wechat-default': 'invalid'}])
def test_merge_state_repairs_context_token_containers_before_legacy_write(context_tokens):
    saved = {'wechat_context_token': 'tok-1', 'context_tokens': context_tokens}

    state = IMChannelManager._merge_state(saved)

    assert state['context_tokens']['wechat-default'][''] == {
        'token': 'tok-1', 'updated_at': 0.0, 'expired': False}


def test_merge_state_preserves_new_cursor_dicts_without_nested_defaults():
    saved = {'telegram_offset': {'telegram-default': 9, 'bad-offset': '9',
                                 'bool-offset': True},
             'wechat_buf': {'wechat-default': 'cur-9'}}

    state = IMChannelManager._merge_state(saved)

    assert state['telegram_offset'] == {'telegram-default': 9}
    assert state['wechat_buf'] == {'wechat-default': 'cur-9'}


def test_merge_state_restores_invalid_known_fields_from_default_template():
    saved = {'active_threads': [], 'telegram_offset': 'invalid',
             'wechat_buf': 123, 'context_tokens': [], 'runtime': 'invalid',
             'seen_messages': {}, 'wechat_context_token_updated_at': 'invalid',
             'wechat_context_token_expired': 'invalid', 'custom_field': 'kept'}

    state = IMChannelManager._merge_state(saved)

    assert state['active_threads'] == {}
    assert state['telegram_offset'] == {}
    assert state['wechat_buf'] == {}
    assert state['context_tokens'] == {}
    assert isinstance(state['runtime'], dict)
    assert state['seen_messages'] == []
    assert state['wechat_context_token_updated_at'] == 0.0
    assert state['wechat_context_token_expired'] is False
    assert state['custom_field'] == 'kept'


def test_current_hub_state_merges_through_readonly_connection(tmp_path):
    db_path = tmp_path / 'hub.db'
    database = HubDatabase(db_path)
    try:
        database.set_setting(im_channels._STATE_KEY, {
            'telegram_offset': 'legacy', 'wechat_buf': 'legacy', 'custom_field': 'kept'})
    finally:
        database.close()
    # 只读连接与查询保护确保临时当前库不会在兼容性校验中被写入。
    connection = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True)
    try:
        connection.execute('PRAGMA query_only=ON')
        if connection.execute('PRAGMA query_only').fetchone()[0] != 1:
            pytest.fail('当前数据库只读查询保护未生效')
        row = connection.execute(
            "SELECT value_json FROM settings WHERE key = ?",
            (im_channels._STATE_KEY,)).fetchone()
    finally:
        connection.close()
    if row is None:
        pytest.fail('当前数据库缺少 IM 共享状态')
    saved = json.loads(row[0])
    if not isinstance(saved, dict):
        pytest.fail('当前数据库 IM 共享状态不是字典')

    state = IMChannelManager._merge_state(saved)

    assert state['custom_field'] == 'kept'
    if not isinstance(state.get('wechat_buf'), dict):
        pytest.fail('当前数据库 IM 共享状态迁移后的 wechat_buf 不是字典')
    if not isinstance(state.get('telegram_offset'), dict):
        pytest.fail('当前数据库 IM 共享状态迁移后的 telegram_offset 不是字典')


def test_multiple_wechat_instances_have_independent_credentials_route_and_worker_keys(env):
    manager = env.make().manager
    manager.create_instance(wechat_cfg('wechat-second', token='another-secret', push_target='wx-second'))
    public = manager.get_public_config()
    wechat = [i for i in public['instances'] if i['type'] == 'wechat']
    assert len(wechat) == 2
    assert {i['id'] for i in wechat} == {'wechat-default', 'wechat-second'}
    assert public['channels']['wechat']['id'] == 'wechat-default'
    assert manager._worker_fingerprint('wechat-default') != manager._worker_fingerprint('wechat-second')
    assert 'another-secret' not in json.dumps(public)


def test_instance_route_defaults_validate_delegate_and_account(env):
    manager = env.make().manager
    data = manager.create_instance(dict(id='delegate-bot', type='telegram', name='Delegate',
        route_defaults={'engine': 'codex', 'model': 'm', 'effort': 'high', 'permission_mode': 'delegate',
                        'account_mode': 'fixed', 'account': 'acc', 'preferred_exit': 'relay',
                        'subagent_override': {'default_subagent': 'agy'}}))
    item = next(i for i in data['instances'] if i['id'] == 'delegate-bot')
    assert item['route_defaults']['permission_mode'] == 'delegate'
    assert item['route_defaults']['account'] == 'acc'
    assert item['route_defaults']['subagent_override']['default_subagent'] == 'agy'
    with pytest.raises(ValueError):
        manager.patch_instance('delegate-bot', {'route_defaults': {'permission_mode': 'unsafe'}})
    with pytest.raises(ValueError):
        manager.patch_instance('delegate-bot', {'route_defaults': {'account_mode': 'bad'}})


def test_atomic_version_conflict_and_external_reload(env):
    first, second = env.make().manager, env.make().manager
    version = first.get_public_config()['config_version']
    second.update_config({'defaults': {'model': 'external'}})
    with pytest.raises(ValueError, match='版本冲突'):
        first.update_config({'defaults': {'effort': 'high'}}, expected_version=version)
    assert first._reload_external_config() is True
    assert first._config['defaults']['model'] == 'external'
    first.update_config({'defaults': {'effort': 'high'}})
    assert second._config['defaults']['model'] == 'external'


def test_concurrent_atomic_patches_preserve_unrelated_instance_fields(env):
    first, second = env.make().manager, env.make().manager
    first.create_instance(telegram_cfg('other-bot', push_target='other'))
    first.update_config({'defaults': {'model': 'kept'}})
    second.update_config({'telegram': {'enabled': True, 'bot_token': TELEGRAM_SECRET, 'push_target': 'chat-1'}})
    assert first._config['defaults']['model'] == 'kept'
    assert second._instance_by_id('other-bot')['push_target'] == 'other'
    # 显式按 instance_id 的补丁也只修改请求字段，不能覆盖另一个实例的目标。
    second.patch_instance('telegram-default', {'bot_username': 'renamed'})
    assert second._instance_by_id('other-bot')['push_target'] == 'other'
    assert second._instance_by_id('telegram-default')['push_target'] == 'chat-1'


def test_qr_session_survives_manager_reload_and_is_instance_bound(env):
    case = env.make()
    case.manager.create_instance(wechat_cfg('wechat-qr'))
    started = run(case.manager.start_wechat_qr(instance_id='wechat-qr'))
    reloaded = env.make().manager
    assert started['qr_id'] in reloaded.db.get_setting(im_channels._QR_KEY)
    result = run(reloaded.poll_wechat_qr(started['qr_id']))
    assert result['instance_id'] == 'wechat-qr'
    assert reloaded._instance_by_id('wechat-default')['ilink_user_id'] != 'qr-user'


def test_rescan_different_user_and_logout_clear_old_bindings(env):
    case = env.make()
    manager = case.manager
    manager.create_instance(wechat_cfg('wechat-change', allow_users=['old'], push_target='old'))
    case.wechat.statuses = [{'status': 'confirmed', 'bot_token': WECHAT_SECRET,
        'base_url': 'https://ilink.example.test', 'ilink_bot_id': 'b', 'ilink_user_id': 'new'}]
    async def scenario():
        started = await manager.start_wechat_qr(instance_id='wechat-change')
        assert (await manager.poll_wechat_qr(started['qr_id']))['status'] == 'confirmed'
        cfg = manager._instance_by_id('wechat-change')
        assert cfg['allow_users'] == ['new'] and cfg['push_target'] == 'new'
        await manager.logout_wechat('wechat-change')
        cfg = manager._instance_by_id('wechat-change')
        assert cfg['allow_users'] == [] and cfg['push_target'] == '' and cfg['token'] == ''
    run(scenario())


def test_context_tokens_are_isolated_and_only_saved_after_whitelist(env):
    case = env.make()
    manager = case.manager
    manager.create_instance(wechat_cfg('wechat-a', allow_users=['a']))
    manager.create_instance(wechat_cfg('wechat-b', allow_users=['b']))
    async def scenario():
        await manager.handle_inbound_message(inbound('wechat', 'no', instance_id='wechat-a',
            sender='outsider', chat='', context_token='bad-token'))
        assert manager._state['context_tokens']['wechat-a'] == {}
        assert manager._state['context_tokens']['wechat-b'] == {}
        await manager.handle_inbound_message(inbound('wechat', 'ok', instance_id='wechat-a',
            sender='a', chat='', context_token='token-a'))
        await manager.handle_inbound_message(inbound('wechat', 'ok', instance_id='wechat-b',
            sender='b', chat='', context_token='token-b'))
        tokens = manager._state['context_tokens']
        assert tokens['wechat-a']['a']['token'] == 'token-a'
        assert tokens['wechat-b']['b']['token'] == 'token-b'
        manager._state['context_tokens']['wechat-a']['a']['updated_at'] = time.time() - 90000
        public = manager.get_public_config()
        assert next(i for i in public['instances'] if i['id'] == 'wechat-a')['context_token_expired'] is True
        assert next(i for i in public['instances'] if i['id'] == 'wechat-b')['context_token_expired'] is False
    run(scenario())


def test_pair_slots_are_independent_and_receipt_reports_target_change(env):
    case = env.make()
    manager = case.manager
    manager.create_instance(telegram_cfg('tg-a', allow_users=[], push_target='old-target'))
    manager.create_instance(telegram_cfg('tg-b', allow_users=[]))
    a = manager.generate_pair_code('telegram', instance_id='tg-a')
    b = manager.generate_pair_code('telegram', instance_id='tg-b')
    async def scenario():
        await manager.handle_inbound_message(inbound(text=f'/pair {a["code"]}', instance_id='tg-a', message_id='a'))
        assert '绑定成功，已加入白名单（默认推送目标保持不变：old-target）' == sent_text('telegram', case.telegram.sent[-1])
        await manager.handle_inbound_message(inbound(text=f'/pair {a["code"]}', instance_id='tg-b', message_id='b'))
        assert '无效' in sent_text('telegram', case.telegram.sent[-1])
        await manager.handle_inbound_message(inbound(text=f'/pair {b["code"]}', instance_id='tg-b', message_id='c'))
        assert manager._instance_by_id('tg-b')['push_target'] == 'chat-1'
        await manager.handle_inbound_message(inbound(text=f'/pair {b["code"]}', instance_id='tg-b', message_id='d'))
        assert '无效' in sent_text('telegram', case.telegram.sent[-1])
        assert manager._instance_by_id('tg-b')['allow_users'] == ['chat-1']
    run(scenario())


def test_rejection_notice_is_throttled_and_never_starts_ai(env):
    case = env.make()
    manager = case.manager
    async def scenario():
        for index in range(3):
            await manager.handle_inbound_message(inbound(text='hello', sender='stranger', message_id=str(index)))
        assert len(case.telegram.sent) == 1
        assert '配对码' in sent_text('telegram', case.telegram.sent[0])
        runtime = manager.get_public_config()['channels']['telegram']['runtime']
        assert runtime['inbound_count'] == 3 and runtime['rejected_count'] == 3
        assert case.runner.start_calls == []
    run(scenario())


# ---------------------------------------------------------------------------
# 入站、命令与对话抬头
# ---------------------------------------------------------------------------

def test_blank_and_attachment_only_messages_are_rejected_without_ai(env):
    case = env.make()
    allow(case.manager)
    async def scenario():
        await case.manager.handle_inbound_message(inbound(text='   ', message_id='blank'))
        assert '消息为空' in sent_text('telegram', case.telegram.sent[-1])
        await case.manager.handle_inbound_message(inbound(text='', message_id='attach',
            attachments=[{'kind': 'image', 'name': 'x.png'}]))
        assert '仅支持文字' in sent_text('telegram', case.telegram.sent[-1])
        await case.manager.handle_inbound_message(inbound(text='看看', message_id='both',
            attachments=[{'kind': 'image'}, {'kind': 'file'}]))
        assert '附件摘要' in case.runner.start_calls[-1][1]
        assert len(case.runner.start_calls) == 1
    run(scenario())


def test_command_word_boundary_and_bot_suffix(env):
    case = env.make()
    manager = case.manager
    allow(manager)
    thread = case.db.create_thread(title='bound', im_source={'instance_id': 'telegram-default', 'peer': 'chat-1'})
    manager._state['active_threads']['telegram-default:telegram:chat-1'] = thread['id']
    manager._save_state()
    async def scenario():
        await case.manager.handle_inbound_message(inbound(text='/helpful is not a command', message_id='1'))
        assert '未知命令 /helpful' in sent_text('telegram', case.telegram.sent[-1])
        assert case.runner.start_calls == []
        await case.manager.handle_inbound_message(inbound(text='/newer is not /new', message_id='1b'))
        assert '未知命令 /newer' in sent_text('telegram', case.telegram.sent[-1])
        assert case.runner.start_calls == []
        await case.manager.handle_inbound_message(inbound(text='/help@offline_bot', message_id='2'))
        assert '可用命令' in sent_text('telegram', case.telegram.sent[-1])
        manager.update_config({'telegram': {'chat_enabled': False}})
        await case.manager.handle_inbound_message(inbound(text='/stop@offline_bot', message_id='3'))
        assert case.runner.stop_calls == [thread['id']]
    run(scenario())


def test_stop_and_approval_work_when_chat_disabled_and_ownership_is_passed(env):
    gate = FakeGate()
    case = env.make(gate=gate)
    manager = case.manager
    allow(manager)
    thread = case.db.create_thread(title='bound', im_source={'instance_id': 'telegram-default', 'peer': 'chat-1'})
    manager._state['active_threads']['telegram-default:telegram:chat-1'] = thread['id']
    manager.update_config({'telegram': {'chat_enabled': False}})
    case.runner.approval_thread = thread['id']
    async def scenario():
        await manager.handle_inbound_message(inbound(text='/stop', message_id='stop'))
        assert case.runner.stop_calls == [thread['id']]
        await manager.handle_inbound_message(inbound(text='/approve A1', message_id='approve'))
        assert gate.calls[-1][2]['expected_thread_id'] == thread['id']
        assert thread['id'] in gate.calls[-1][2]['allowed_thread_ids']
        assert case.runner.start_calls == []
    run(scenario())


def test_new_and_automatic_headers_plus_smart_chunking_and_public_base(env):
    case = env.make()
    allow(case.manager)
    class Push:
        def get_public_base_url(self):
            return 'https://public.example.test/'
    case.manager.push_hub = Push()
    async def scenario():
        await case.manager.handle_inbound_message(inbound(text='first question', message_id='1'))
        assert '🆕 已新建对话《first question》(#' in sent_text('telegram', case.telegram.sent[-1])
        tid, _, kwargs = case.runner.start_calls[0]
        await kwargs['on_turn_finished']({'content': 'x' * 8000, 'status': 'done'})
        assert len(case.telegram.sent) >= 4
        assert all('💬 《first question»(#' not in call[0][2] for call in case.telegram.sent)
        assert all('💬 《first question》(#' in call[0][2] for call in case.telegram.sent[1:])
        assert any('1/3' in call[0][2] or '2/3' in call[0][2] for call in case.telegram.sent)
        await kwargs['on_turn_finished']({'content': '', 'status': 'interrupted'})
        assert 'interrupted' in sent_text('telegram', case.telegram.sent[-1])
        assert case.db.get_thread(tid)['id'] == tid
    run(scenario())


def test_new_rate_limit_and_route_commands_do_not_mutate_global_defaults(env):
    case = env.make()
    manager = case.manager
    allow(manager)
    before = dict(manager._config['defaults'])
    async def scenario():
        await manager.handle_inbound_message(inbound(text='/new A', message_id='1'))
        first = manager._active_thread(inbound())
        await manager.handle_inbound_message(inbound(text='/new B', message_id='2'))
        assert '频繁' in sent_text('telegram', case.telegram.sent[-1])
        await manager.handle_inbound_message(inbound(text='/engine codex', message_id='3'))
        await manager.handle_inbound_message(inbound(text='/model model-x', message_id='4'))
        await manager.handle_inbound_message(inbound(text='/mode delegate', message_id='5'))
        assert manager._config['defaults'] == before
        thread = case.db.get_thread(first)
        assert thread['preferred_engine'] == 'codex'
        assert thread['preferred_model'] == 'model-x'
        assert thread['permission_mode'] == 'delegate'
        assert manager._route_overrides(inbound(), manager._primary('telegram')) == {}
        # 无活跃会话时才记录 peer 覆盖，仍不污染全局默认。
        await manager.handle_inbound_message(inbound(text='/unlink', message_id='unlink'))
        await manager.handle_inbound_message(inbound(text='/engine agy', message_id='6'))
        await manager.handle_inbound_message(inbound(text='/mode plan', message_id='7'))
        overrides = manager._route_overrides(inbound(), manager._primary('telegram'))
        assert overrides['engine'] == 'agy' and overrides['permission_mode'] == 'plan'
        assert manager._config['defaults'] == before
    run(scenario())


def test_short_id_routes_to_existing_thread_instead_of_creating(env):
    case = env.make()
    manager = case.manager
    allow(manager)
    thread = case.db.create_thread(title='web', im_source={'instance_id': 'telegram-default', 'peer': 'chat-1'})
    async def scenario():
        await manager.handle_inbound_message(inbound(text=f'#{thread["id"][:8]} 精确回帖', message_id='1'))
        assert len(case.runner.start_calls) == 1
        assert case.runner.start_calls[0][0] == thread['id']
        assert case.runner.start_calls[0][1] == '精确回帖'
        assert len(case.db.list_threads()) == 1
    run(scenario())


def test_thread_preferences_override_route_defaults_and_auto_follows_last_engine(env):
    case = env.make()
    manager = case.manager
    allow(manager)
    case.db.set_setting('ui_prefs', {'last_engine': 'codex', 'default_subagent': 'agy'})
    manager.patch_instance('telegram-default', {'route_defaults': {'engine': 'agy', 'model': 'route-model',
        'permission_mode': 'delegate', 'subagent_override': {'default_subagent': 'agy'}}})
    thread = case.db.create_thread(title='web', preferred_engine='agy', preferred_model='web-model',
        preferred_effort='low', workspace_dir=manager._workspace(), permission_mode='plan',
        preferred_account_mode='fixed', preferred_account='web-acc',
        im_source={'instance_id': 'telegram-default', 'peer': 'chat-1'})
    manager._state['active_threads']['telegram-default:telegram:chat-1'] = thread['id']
    async def scenario():
        await manager.handle_inbound_message(inbound(text='go', message_id='1'))
        _, _, kwargs = case.runner.start_calls[0]
        assert kwargs['engine'] == 'agy' and kwargs['model'] == 'web-model'
        assert kwargs['permission_mode'] == 'plan' and kwargs['account'] == 'web-acc'
        assert kwargs['preserve_thread_prefs'] is True
        # 未绑定网页偏好的新实例 auto 应跟随真实主力 codex。
        other = manager.create_instance(telegram_cfg('auto-bot', route_defaults={'engine': 'auto'}))
        opts = manager._turn_options(thread['id'], inbound(instance_id='auto-bot'), manager._instance_by_id('auto-bot'), preserve=False)
        assert opts['engine'] == 'codex'
        assert opts['permission_mode'] == 'auto'
    run(scenario())


def test_queue_turn_gets_same_callbacks_and_immediate_start_receipt(env):
    case = env.make()
    manager = case.manager
    allow(manager)
    thread = case.db.create_thread(title='queued', im_source={'instance_id': 'telegram-default', 'peer': 'chat-1'})
    case.runner.running.add(thread['id'])
    manager._state['active_threads']['telegram-default:telegram:chat-1'] = thread['id']
    case.runner.enqueue_result = {'started_immediately': True}
    async def scenario():
        await manager.handle_inbound_message(inbound(text='queued', message_id='1'))
        _, _, kwargs = case.runner.enqueue_calls[0]
        assert callable(kwargs['on_turn_finished']) and callable(kwargs['on_question_opened'])
        assert '立即启动' in sent_text('telegram', case.telegram.sent[-1])
        await kwargs['on_turn_finished']({'content': 'done'})
        assert '💬 《queued»(#' not in sent_text('telegram', case.telegram.sent[-1])
    run(scenario())


def test_dedupe_persists_across_reload_and_poll_retries_failed_batch_cursor(env):
    case = env.make()
    manager = case.manager
    allow(manager)
    configure_telegram(manager)
    async def scenario():
        await manager.handle_inbound_message(inbound(text='once', message_id='same'))
        reloaded = IMChannelManager(
            case.db, case.runner, telegram_adapter=case.telegram, wechat_adapter=case.wechat,
            feishu_adapter=case.feishu, ws_runner_factory=FakeWSRunner)
        await reloaded.handle_inbound_message(inbound(text='once', message_id='same'))
        assert len(case.runner.start_calls) == 1
        assert reloaded._state['runtime']['telegram-default']['inbound_count'] == 1
        # 单条异常不拖丢其它消息，也不推进游标。
        good = inbound(text='good', message_id='good')
        bad = inbound(text='bad', message_id='bad')
        original_handler = reloaded.handle_inbound_message
        async def selective(message):
            if message.message_id == 'bad':
                raise RuntimeError('one bad message')
            await original_handler(message)
        reloaded.handle_inbound_message = selective
        reloaded._leader = True
        case.telegram.updates = ([bad, good], 99)
        task = asyncio.create_task(reloaded._poll('telegram-default'))
        await wait_until(lambda: len(case.runner.start_calls) == 2)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        assert reloaded._state['telegram_offset']['telegram-default'] == 0
        assert any(call[1] == 'good' for call in case.runner.start_calls)
    run(scenario())


# ---------------------------------------------------------------------------
# 提问闭环与推送回帖
# ---------------------------------------------------------------------------

def test_render_question_has_full_prompt_options_modes_and_direct_link():
    text = render_question_for_im(question(multi=True), '网页会话', 'abc123', 'https://pub.test/')
    assert '完整题干' in text and '选择方案' in text
    assert '1. 方案A [plan]' in text and '2. 方案B [fast]' in text
    assert '【多选】' in text and '1,3' in text and '自定义' in text
    assert '《网页会话》(#abc123)' in text
    assert 'https://pub.test/#thread=abc123' in text


def test_direct_question_callback_renders_full_question(env):
    case = env.make()
    allow(case.manager)
    async def scenario():
        await case.manager.handle_inbound_message(inbound(text='go', message_id='1'))
        tid, _, kwargs = case.runner.start_calls[0]
        await kwargs['on_question_opened'](question())
        text = sent_text('telegram', case.telegram.sent[-1])
        assert '完整题干' in text and '1. 方案A [plan]' in text and '【单选】' in text
        assert f'#{tid[:12]}' in text
    run(scenario())


def test_numeric_multiselect_and_custom_answers_submit_without_new_thread(env):
    case = env.make()
    allow(case.manager)
    async def scenario():
        await case.manager.handle_inbound_message(inbound(text='go', message_id='1'))
        tid, _, kwargs = case.runner.start_calls[0]
        for index, (answer, selected, other) in enumerate((
                ('1,2', ['plan', 'fast'], ''),
                ('1、2', ['plan', 'fast'], ''),
                ('1 2', ['plan', 'fast'], ''),
                ('方案B', ['fast'], ''),
                ('other', [], 'other'))):
            await kwargs['on_question_opened'](question(multi=True))
            await case.manager.handle_inbound_message(inbound(text=answer, message_id=f'answer{index}'))
            submitted = case.runner.answers[-1][3]['a']
            assert submitted['selected'] == selected
            assert submitted['other_text'] == other
            assert case.runner.answers[-1][0] == tid
            assert tid not in case.manager._state['pending_questions']
            assert '✅ 已提交回答给' in sent_text('telegram', case.telegram.sent[-1])
        assert len(case.runner.start_calls) == 1
        assert len(case.db.list_threads()) == 1
    run(scenario())


def test_question_parser_supports_spaced_labels_and_multi_question_lines():
    payload = {'questions': [
        {'id': 'a', 'multi_select': False, 'options': [{'value': 'plan', 'label': '方案 A'}]},
        {'id': 'b', 'multi_select': True, 'options': [{'value': 'x', 'label': 'X'}, {'value': 'y', 'label': 'Y'}]},
    ]}
    answers = IMChannelManager._parse_question_answers(payload, '方案 A\n1 2')
    assert answers['a']['selected'] == ['plan']
    assert answers['b']['selected'] == ['x', 'y']
    assert IMChannelManager._parse_question_answers(payload, '1 2')['b']['selected'] == ['y']


def test_unified_question_responder_is_preferred(env):
    case = env.make()
    allow(case.manager)
    case.runner.respond_question_unified = AsyncMock(return_value={'ok': True})
    case.runner.respond_pending_question = AsyncMock(side_effect=AssertionError('legacy must not run'))
    async def scenario():
        await case.manager.handle_inbound_message(inbound(text='go', message_id='1'))
        tid, _, kwargs = case.runner.start_calls[0]
        await kwargs['on_question_opened'](question())
        await case.manager.handle_inbound_message(inbound(text='1', message_id='answer'))
        case.runner.respond_question_unified.assert_awaited_once()
        args, answer_kwargs = case.runner.respond_question_unified.await_args
        assert args[:3] == (tid, 'q1', 'submit')
        assert answer_kwargs['answers']['a']['selected'] == ['plan']
        case.runner.respond_pending_question.assert_not_awaited()
    run(scenario())


def test_recent_pending_question_routes_web_thread_and_multiple_pending_never_creates(env):
    case = env.make()
    manager = case.manager
    allow(manager)
    t1 = case.db.create_thread(title='web one', im_source={'instance_id': 'telegram-default', 'peer': 'chat-1'})
    t2 = case.db.create_thread(title='web two', im_source={'instance_id': 'telegram-default', 'peer': 'chat-1'})
    manager._state['recent_push']['telegram-default:telegram:chat-1'] = [t1['id']]
    case.runner.questions[t1['id']] = question()
    async def scenario():
        await manager.handle_inbound_message(inbound(text='1', message_id='1'))
        assert case.runner.answers[-1][0] == t1['id']
        assert len(case.db.list_threads()) == 2
        case.runner.questions[t1['id']] = question()
        case.runner.questions[t2['id']] = question('q2')
        manager._state['recent_push']['telegram-default:telegram:chat-1'] = [t1['id'], t2['id']]
        manager._state['active_threads'].pop('telegram-default:telegram:chat-1', None)
        await manager.handle_inbound_message(inbound(text='1', message_id='2'))
        assert '多个会话' in sent_text('telegram', case.telegram.sent[-1])
        assert len(case.runner.start_calls) == 0 and len(case.db.list_threads()) == 2
        await manager.handle_inbound_message(inbound(text=f'#{t2["id"][:8]} 2', message_id='3'))
        assert case.runner.answers[-1][0] == t2['id']
        assert case.runner.answers[-1][3]['a']['selected'] == ['fast']
    run(scenario())


def test_invalid_question_format_does_not_fall_through_to_queue(env):
    case = env.make()
    manager = case.manager
    allow(manager)
    thread = case.db.create_thread(title='q', im_source={'instance_id': 'telegram-default', 'peer': 'chat-1'})
    manager._state['active_threads']['telegram-default:telegram:chat-1'] = thread['id']
    case.runner.questions[thread['id']] = question()
    original = case.runner.respond_pending_question
    case.runner.respond_pending_question = lambda *a, **k: (_ for _ in ()).throw(ValueError('格式错误'))
    async def scenario():
        await manager.handle_inbound_message(inbound(text='???', message_id='1'))
        assert '回答未提交' in sent_text('telegram', case.telegram.sent[-1])
        assert case.runner.start_calls == [] and case.runner.enqueue_calls == []
    run(scenario())


def test_push_reply_id_and_short_id_map_to_thread_and_question_push_renders(env):
    case = env.make()
    manager = case.manager
    configure_telegram(manager)
    thread = case.db.create_thread(title='pushed', im_source={'instance_id': 'telegram-default', 'peer': 'chat-1'})
    async def scenario():
        case.runner.questions[thread['id']] = question()
        result = await manager.deliver_push_event({'event_type': 'needs_confirm', 'scope': 'cloud',
            'target_id': thread['id'], 'title': '提问', **question()})
        assert result[0]['ok'] is True
        assert '完整题干' in sent_text('telegram', case.telegram.sent[-1])
        question_reply_id = str(len(case.telegram.sent))
        assert manager._state['push_messages'][
            f'telegram-default:{question_reply_id}'] == thread['id']
        await manager.handle_inbound_message(inbound(text='1', reply_to_id=question_reply_id,
                                                      message_id='answer-reply'))
        assert len(case.runner.answers) == 1
        assert case.runner.answers[-1][0] == thread['id']
        assert case.runner.answers[-1][1] == 'q1'
        assert case.runner.answers[-1][3]['a']['selected'] == ['plan']
        assert case.runner.start_calls == []

        results = await manager.deliver_push_event({'event_type': 'done', 'scope': 'cloud',
            'target_id': thread['id'], 'title': '完成', 'body': '内容'})
        assert results[0]['ok'] is True
        sent_id = case.telegram.sent[-1][1].get('reply_to_message_id')
        assert not sent_id
        text = sent_text('telegram', case.telegram.sent[-1])
        assert '🔔 《pushed»(#' not in text and f'🔔 《pushed》(#{thread["id"][:12]})' in text
        assert f'#{thread["id"][:12]} 内容' in text
        reply_id = str(len(case.telegram.sent))
        assert manager._state['push_messages'][f'telegram-default:{reply_id}'] == thread['id']
        await manager.handle_inbound_message(inbound(text='继续', reply_to_id=reply_id, message_id='reply'))
        assert len(case.runner.start_calls) == 1
        assert case.runner.start_calls[-1][0] == thread['id']
        assert case.runner.start_calls[-1][1] == '继续'
        assert len(case.db.list_threads()) == 1
    run(scenario())


def test_push_scope_bound_only_all_off_and_test_requires_enablement(env):
    case = env.make()
    manager = case.manager
    configure_telegram(manager, push_scope='bound_only')
    linked = case.db.create_thread(title='linked', im_source={'instance_id': 'telegram-default', 'peer': 'chat-1'})
    other = case.db.create_thread(title='other')
    manager.patch_instance('telegram-default', {'push_scope': 'bound_only'})
    async def scenario():
        result = await manager.deliver_push_event({'scope': 'cloud', 'target_id': linked['id'], 'title': 'L'})
        assert len(result) == 1
        assert await manager.deliver_push_event({'scope': 'cloud', 'target_id': other['id'], 'title': 'O'}) == []
        manager.patch_instance('telegram-default', {'push_scope': 'off'})
        assert await manager.deliver_push_event({'scope': 'cloud', 'target_id': linked['id']}) == []
        manager.patch_instance('telegram-default', {'enabled': False, 'push_scope': 'all'})
        assert (await manager.send_test(instance_id='telegram-default'))['ok'] is False
        forced = await manager.send_test(instance_id='telegram-default', force=True)
        assert forced['ok'] is True and 'warning' in forced['results'][0]
    run(scenario())


def test_single_instance_push_fanout_does_not_cross_credentials(env):
    case = env.make()
    manager = case.manager
    configure_telegram(manager)
    manager.create_instance(telegram_cfg('tg-2', bot_token='second-token', push_target='target-2'))
    thread = case.db.create_thread(title='all')
    async def scenario():
        results = await manager.deliver_push_event({'scope': 'cloud', 'target_id': thread['id'], 'title': 'both'})
        assert {r['instance_id'] for r in results} == {'telegram-default', 'tg-2'}
        assert {call[0][0] for call in case.telegram.sent} == {TELEGRAM_SECRET, 'second-token'}
        assert {call[0][1] for call in case.telegram.sent} == {'chat-1', 'target-2'}
    run(scenario())


# ---------------------------------------------------------------------------
# 验证、租约与 REST
# ---------------------------------------------------------------------------

def test_verify_instance_does_not_persist_temporary_credentials(env):
    case = env.make()
    manager = case.manager
    manager.create_instance(telegram_cfg('verify-bot', bot_username='stored'))
    async def scenario():
        temporary = await manager.verify_instance('verify-bot', {'bot_token': 'temporary'})
        assert temporary['bot_username'] == 'offline_bot'
        assert manager._instance_by_id('verify-bot')['bot_token'] == TELEGRAM_SECRET
        assert manager._instance_by_id('verify-bot')['bot_username'] == 'stored'
        await manager.verify_instance('verify-bot')
        assert manager._instance_by_id('verify-bot')['bot_username'] == 'offline_bot'
    run(scenario())


def test_atomic_leader_lease_and_stop_release(env, monkeypatch):
    monkeypatch.setattr(im_channels, 'HUB_INSTANCE_ID', 'lease-test')
    case = env.make()
    manager = case.manager
    env.db.set_setting(im_channels._LEASE_KEY, {'instance_id': 'external', 'pid': os.getpid(),
        'slot': 'blue', 'expires_at': time.time() + 60})
    manager._acquire_or_renew()
    assert manager._leader is False
    env.db.set_setting(im_channels._LEASE_KEY, {})
    manager._acquire_or_renew()
    assert manager._leader is True
    run(manager.stop())
    assert env.db.get_setting(im_channels._LEASE_KEY) == {}


def make_app(hub):
    app = FastAPI()
    register_im_routes(app, hub)
    return app


def test_all_legacy_and_instance_rest_routes_work_offline(env):
    case = env.make()
    manager = case.manager
    with TestClient(make_app(manager)) as client:
        response = client.post('/api/im/instances', json=telegram_cfg('rest-bot'))
        assert response.status_code == 200
        assert response.json()['config_version'] >= 1
        response = client.patch('/api/im/instances/rest-bot', json={'name': 'Renamed'})
        assert response.status_code == 200
        assert client.post('/api/im/instances/rest-bot', json={'chat_enabled': False}).status_code == 200
        assert client.post('/api/im/instances/rest-bot/verify', json={}).status_code == 200
        assert client.post('/api/im/instances/rest-bot/test', json={}).json()['ok'] is True
        assert client.post('/api/im/instances/rest-bot/pair-code', json={}).status_code == 200
        assert client.post('/api/im/instances/rest-bot/wechat/qr/start', json={}).status_code == 400
        wechat = client.post('/api/im/instances', json=wechat_cfg('rest-wechat'))
        assert wechat.status_code == 200
        started = client.post('/api/im/instances/rest-wechat/wechat/qr/start', json={})
        assert started.status_code == 200
        assert client.get('/api/im/instances/rest-wechat/wechat/qr/status',
                          params={'qr_id': started.json()['qr_id']}).status_code == 200
        assert client.post('/api/im/instances/rest-wechat/wechat/logout', json={}).status_code == 200
        assert client.delete('/api/im/instances/rest-bot').status_code == 200
        # 旧 8 路由完全保留。
        assert client.get('/api/im/config').status_code == 200
        assert client.post('/api/im/config', json={'defaults': {'model': 'legacy'}}).status_code == 200
        assert client.post('/api/im/pair-code', json={}).status_code == 200
        assert client.post('/api/im/verify', json={'channel': 'telegram'}).status_code == 200
        assert client.post('/api/im/test', json={'channel': 'all'}).status_code == 200
        assert client.post('/api/im/wechat/qr/start', json={}).status_code == 200
        qr = client.post('/api/im/wechat/qr/start', json={}).json()['qr_id']
        assert client.get('/api/im/wechat/qr/status', params={'qr_id': qr}).status_code == 200
        assert client.post('/api/im/wechat/logout').status_code == 200


def test_rest_version_conflict_and_missing_instance(env):
    with TestClient(make_app(env.make().manager)) as client:
        version = client.get('/api/im/config').json()['config_version']
        assert client.post('/api/im/config', json={'defaults': {'model': 'a'},
                              'expected_version': version}).status_code == 200
        assert client.post('/api/im/config', json={'defaults': {'model': 'b'},
                              'expected_version': version}).status_code == 400
        assert client.patch('/api/im/instances/missing', json={}).status_code == 400
        assert client.delete('/api/im/instances/missing').status_code == 400


@pytest.mark.parametrize('method,path', [
    ('POST', '/api/im/instances'), ('PATCH', '/api/im/instances/x'),
    ('POST', '/api/im/instances/x'), ('DELETE', '/api/im/instances/x'),
    ('POST', '/api/im/instances/x/verify'), ('POST', '/api/im/instances/x/test'),
    ('POST', '/api/im/instances/x/pair-code'), ('POST', '/api/im/instances/x/wechat/qr/start'),
    ('GET', '/api/im/instances/x/wechat/qr/status?qr_id=x'), ('POST', '/api/im/instances/x/wechat/logout'),
])
def test_new_routes_without_hub_return_503(method, path):
    with TestClient(make_app(None)) as client:
        response = client.request(method, path, json={} if method != 'GET' else None)
        assert response.status_code == 503
