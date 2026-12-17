"""IM 通道从 app 装配、REST 路由到统一推送与蓝绿排空的端到端测试。"""

from __future__ import annotations

import asyncio
import importlib.util
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from modules import config as hub_config
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.drain_control import DrainOptions
from modules.engine_extensions import EngineExtensionRegistry
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.im_channels import IMChannelManager
from modules.push_hub import PushHubManager


class FakeAdapter:
    """记录出站消息，替代全部真实 IM 网络与长连接。"""

    def __init__(self):
        self.sent = []
        self.closed = False
        self.qr_confirmed = False

    async def send_message(self, *args, **kwargs):
        self.sent.append((args, kwargs))
        return {'ok': True}

    async def close(self):
        self.closed = True

    async def get_updates(self, *args, **kwargs):
        return [], ''

    async def start_qr_login(self, *, base_url):
        return {'qrcode': 'fake-qr', 'base_url': base_url, 'qrcode_svg': '<svg/>'}

    async def poll_qr_status(self, qrcode, *, base_url):
        if self.qr_confirmed:
            return {'status': 'confirmed', 'bot_token': 'qr-token', 'base_url': base_url,
                    'ilink_bot_id': 'qr-bot', 'ilink_user_id': 'qr-user'}
        return {'status': 'wait'}

    async def verify_app(self, app_id, app_secret, *, domain):
        return {'app_name': 'Fake Feishu'}

    async def get_me(self, bot_token, *, proxy_url):
        return {'username': 'fake_bot'}


@pytest.fixture()
def runtime(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'password')
    db = HubDatabase(tmp_path / 'integration.db')
    exit_router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, exit_router)
    adapters = {name: FakeAdapter() for name in ('wechat', 'feishu', 'telegram')}
    im_hub = IMChannelManager(db, runner, **{f'{name}_adapter': adapter
                                            for name, adapter in adapters.items()})
    push_hub = PushHubManager(db, im_hub=im_hub)
    yield db, runner, im_hub, push_hub, adapters
    db.close()


def _enable_im(im_hub):
    im_hub.update_config({
        'feishu': {'enabled': True, 'app_id': 'cli_test', 'app_secret': 'secret',
                   'push_target': 'ou_test'},
        'telegram': {'enabled': True, 'bot_token': '123:test', 'push_target': 'chat-test'},
    })


def test_build_api_app_mounts_legacy_and_instance_im_routes(runtime):
    db, runner, im_hub, _, adapters = runtime
    api = build_api_app(db, LocalExitProxyRouter(port=0), runner,
                        push_hub=PushHubManager(db, im_hub=im_hub), im_hub=im_hub)
    routes = {(route.path, method) for route in api.routes for method in getattr(route, 'methods', set())
              if route.path.startswith('/api/im/')}
    assert routes == {
        ('/api/im/config', 'GET'), ('/api/im/config', 'POST'),
        ('/api/im/pair-code', 'POST'), ('/api/im/verify', 'POST'), ('/api/im/test', 'POST'),
        ('/api/im/wechat/qr/start', 'POST'), ('/api/im/wechat/qr/status', 'GET'),
        ('/api/im/wechat/logout', 'POST'),
        ('/api/im/instances', 'POST'), ('/api/im/instances/{instance_id}', 'PATCH'),
        ('/api/im/instances/{instance_id}', 'POST'), ('/api/im/instances/{instance_id}', 'DELETE'),
        ('/api/im/instances/{instance_id}/verify', 'POST'), ('/api/im/instances/{instance_id}/test', 'POST'),
        ('/api/im/instances/{instance_id}/pair-code', 'POST'),
        ('/api/im/instances/{instance_id}/wechat/qr/start', 'POST'),
        ('/api/im/instances/{instance_id}/wechat/qr/status', 'GET'),
        ('/api/im/instances/{instance_id}/wechat/logout', 'POST'),
    }
    client_options = {'client': ('127.0.0.1', 50000), 'base_url': 'http://127.0.0.1',
                      'headers': {'X-Real-IP': '100.64.0.0', 'Origin': 'http://127.0.0.1'}}
    with TestClient(api, **client_options) as client:
        # 全局 API 登录守卫先于 IM 路由执行，使用一次性初始管理员凭据认证。
        password = (db.db_path.parent / 'initial_admin_password.txt').read_text(encoding='utf-8').strip()
        assert client.post('/api/auth/login', json={'username': 'admin', 'password': password}).status_code == 200

        response = client.get('/api/im/config')
        assert response.status_code == 200 and response.json()['ok'] is True
        assert all(not channel['enabled'] for channel in response.json()['channels'].values())

        response = client.post('/api/im/config', json={
            'defaults': {'model': 'test-model'},
            'feishu': {'enabled': True, 'app_id': 'cli_test', 'app_secret': 'secret',
                       'push_target': 'ou_test'},
            'telegram': {'enabled': True, 'bot_token': '123:test', 'push_target': 'chat-test'},
        })
        assert response.status_code == 200
        assert response.json()['defaults']['model'] == 'test-model'
        assert response.json()['channels']['feishu']['configured'] is True
        assert '"secret"' not in response.text and '123:test' not in response.text

        response = client.post('/api/im/instances', json={
            'id': 'telegram-second', 'type': 'telegram', 'name': 'Second Bot',
            'enabled': True, 'push_enabled': True, 'chat_enabled': True,
            'bot_token': '456:test', 'allow_users': ['user-1'], 'push_target': 'chat-second',
        })
        assert response.status_code == 200
        assert any(item['id'] == 'telegram-second' for item in response.json()['instances'])
        response = client.patch('/api/im/instances/telegram-second', json={'name': 'Renamed Bot'})
        assert response.status_code == 200
        assert next(item for item in response.json()['instances']
                    if item['id'] == 'telegram-second')['name'] == 'Renamed Bot'
        assert client.delete('/api/im/instances/telegram-second').status_code == 200

        response = client.post('/api/im/pair-code', json={'channel': 'telegram', 'ttl_sec': 60})
        assert response.status_code == 200
        assert response.json()['channel'] == 'telegram' and len(response.json()['code']) == 6

        response = client.post('/api/im/verify', json={'channel': 'feishu'})
        assert response.status_code == 200 and response.json()['bot_name'] == 'Fake Feishu'
        response = client.post('/api/im/verify', json={'channel': 'telegram'})
        assert response.status_code == 200 and response.json()['bot_username'] == 'fake_bot'

        response = client.post('/api/im/test', json={'channel': 'all'})
        assert response.status_code == 200 and response.json()['ok'] is True
        assert {item['channel'] for item in response.json()['results']} == {'feishu', 'telegram'}

        response = client.post('/api/im/wechat/qr/start', json={})
        assert response.status_code == 200 and response.json()['status'] == 'wait'
        qr_id = response.json()['qr_id']
        response = client.get('/api/im/wechat/qr/status', params={'qr_id': qr_id})
        assert response.status_code == 200 and response.json()['status'] == 'wait'
        adapters['wechat'].qr_confirmed = True
        response = client.get('/api/im/wechat/qr/status', params={'qr_id': qr_id})
        assert response.status_code == 200 and response.json()['status'] == 'confirmed'
        assert response.json()['config']['channels']['wechat']['configured'] is True

        response = client.post('/api/im/wechat/logout')
        assert response.status_code == 200
        assert response.json()['channels']['wechat']['configured'] is False


def _load_app_module(monkeypatch, tmp_path):
    """隔离模块级 create_app()，仅在临时目录创建数据库和工作区。"""
    monkeypatch.setattr(hub_config, 'DATA_DIR', tmp_path / 'data')
    monkeypatch.setattr(hub_config, 'HOME_DIR', tmp_path / 'home')
    monkeypatch.setattr(hub_config, 'LOG_DIR', tmp_path / 'logs')
    monkeypatch.setattr(hub_config, 'DB_PATH', tmp_path / 'data' / 'hub.db')
    monkeypatch.setattr(hub_config, 'merge_workspaces', lambda *args, **kwargs: [])
    path = Path(__file__).resolve().parents[1] / 'app.py'
    spec = importlib.util.spec_from_file_location('_im_integration_app', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_create_app_wires_im_hub_push_hub_and_extensions(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'password')
    app_module = _load_app_module(monkeypatch, tmp_path)
    api = app_module.create_app()
    try:
        assert isinstance(api.state.im_hub, IMChannelManager)
        assert api.state.push_hub.im_hub is api.state.im_hub
        assert api.state.extensions.get('im_channels') is api.state.im_hub
        assert api.state.im_hub.push_hub is api.state.push_hub
        assert api.state.im_hub.action_gate is api.state.action_gate
        assert api.state.reminder_service.question_lookup == api.state.im_hub.pending_question_items
        assert api.state.drain.extensions is api.state.extensions
        # 不进入 lifespan：仅验证装配，避免启动真实出口代理监听。
        client = TestClient(api, client=('127.0.0.1', 50000),
                            headers={'X-Real-IP': '192.0.2.77'})
        password = (api.state.db.db_path.parent / 'initial_admin_password.txt').read_text(
            encoding='utf-8').strip()
        assert client.post('/api/auth/login', json={
            'username': 'admin', 'password': password}).status_code == 200
        response = client.get('/api/im/config')
        assert response.status_code == 200 and response.json()['ok'] is True
    finally:
        api.state.db.close()


def test_push_dispatch_and_send_test_fanout_event_switch_and_60s_dedup(runtime):
    db, _, im_hub, hub, adapters = runtime
    _enable_im(im_hub)
    hub.update_config({'web_push_enabled': False, 'public_base_url': 'https://push.example.test',
                       'bark': {'enabled': True, 'url': 'https://api.day.app/key'}})

    async def exercise():
        async def bark_ok(event, config):
            return {'channel': 'bark', 'ok': True}
        hub._deliver_bark = bark_ok
        event = dict(event_type='done', scope='cloud', target_id='t1', title='完成', body='内容',
                     dedup_token='same')
        assert await hub.dispatch_task_event(**event) is True
        assert {args[2] for args, _ in adapters['feishu'].sent} == {'ou_test'}
        assert {args[1] for args, _ in adapters['telegram'].sent} == {'chat-test'}
        assert 'https://push.example.test/#thread=t1' in adapters['telegram'].sent[0][0][2]

        hub.update_config({'events': {'done': False}})
        assert await hub.dispatch_task_event(**event) is False
        assert hub.notify_task_event(**event) is False
        assert len(adapters['telegram'].sent) == 1
        hub.update_config({'events': {'done': True}})

        assert hub.notify_task_event(**event) is True
        assert hub.notify_task_event(**event) is False
        await asyncio.gather(*tuple(hub._pending_tasks))
        assert len(adapters['telegram'].sent) == 2

        # 同 token 超过 60 秒后重新允许调度。
        key = ('cloud', 't1', 'same')
        hub._dedup[key] = time.monotonic() - 61
        assert hub._is_duplicate(key) is False
        hub._dedup.pop(key)  # 验证 TTL 后，再经真实 notify 链路重新调度。
        assert hub.notify_task_event(**event) is True
        await asyncio.gather(*tuple(hub._pending_tasks))
        assert len(adapters['telegram'].sent) == 3

        result = await hub.send_test(channel='all')
        assert result['ok'] is False  # 无 Web Push 订阅，保留既有失败条目。
        assert {'bark', 'web_push', 'feishu', 'telegram'} == {item['channel'] for item in result['results']}
        assert len(adapters['telegram'].sent) == 4

        result = await hub.send_test(channel='im')
        assert result['ok'] is True
        assert {item['channel'] for item in result['results']} == {'feishu', 'telegram'}
        assert len(adapters['telegram'].sent) == 5

        result = await hub.send_test(channel='telegram')
        assert result['ok'] is True and result['results'][0]['channel'] == 'telegram'
        assert len(adapters['feishu'].sent) == 5
        assert len(adapters['telegram'].sent) == 6

        # IM 抛错时不得影响已成功的 Bark 结果。
        async def broken(*args, **kwargs):
            raise RuntimeError('IM unavailable')
        im_hub.deliver_push_event = broken
        assert await hub.dispatch_task_event(**event) is True
        await hub.stop()

    asyncio.run(exercise())


@pytest.mark.parametrize('channel', ['im', 'wechat', 'feishu', 'telegram'])
def test_send_test_im_channel_without_hub_returns_failure(runtime, channel):
    db = runtime[0]
    result = asyncio.run(PushHubManager(db).send_test(channel=channel))
    assert result['ok'] is False
    assert result['results'][0]['channel'] == channel
    assert result['results'][0]['error'] == 'IM 通道服务尚未配置'


def test_drain_begin_stops_registered_im_hub_and_releases_lease(runtime):
    db, runner, im_hub, push_hub, adapters = runtime
    extensions = EngineExtensionRegistry()
    extensions.register('im_channels', im_hub)
    api = build_api_app(db, LocalExitProxyRouter(port=0), runner,
                        push_hub=push_hub, im_hub=im_hub, extensions=extensions)

    async def exercise():
        extensions.start_all()
        deadline = time.monotonic() + 2
        while not db.get_setting('im_channels_leader_lease') and time.monotonic() < deadline:
            await asyncio.sleep(0.01)
        assert db.get_setting('im_channels_leader_lease')['instance_id'] == hub_config.HUB_INSTANCE_ID
        try:
            status = await api.state.drain.begin(DrainOptions(grace_sec=0))
            assert status['draining'] is True
            assert im_hub._stopped is True and im_hub._supervisor is None
            assert db.get_setting('im_channels_leader_lease') == {}
            assert all(adapter.closed for adapter in adapters.values())
        finally:
            await api.state.drain.close(db)

    asyncio.run(exercise())
    db.close()
