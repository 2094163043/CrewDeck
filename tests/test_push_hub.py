"""统一推送底座单元测试：密码学、投递协议、持久化、去重和路由集成。"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import time
from email.header import decode_header, make_header
from unittest.mock import AsyncMock

import httpx
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi import FastAPI
from starlette.testclient import TestClient

from modules.push_hub import (
    PushHubManager, _b64u, _unb64u, build_vapid_headers, decrypt_webpush_payload_for_test,
    encrypt_webpush_payload, generate_vapid_keypair, get_public_base_url,
)
from modules.push_routes import register_push_routes


class FakeDB:
    """只实现底座依赖的设置接口和未读计数接口。"""

    def __init__(self):
        self.settings = {}
        self.threads = [{'id': 't1', 'unread_done': 1}, {'id': 't2', 'unread_done': 2},
                        {'id': 't3', 'unread_done': 0}]

    def get_setting(self, key, default=None):
        return self.settings.get(key, default)

    def set_setting(self, key, value):
        self.settings[key] = json.loads(json.dumps(value, ensure_ascii=False))

    def list_threads(self, limit=100):
        return self.threads


@pytest.fixture()
def db():
    return FakeDB()


@pytest.fixture()
def manager(db):
    return PushHubManager(db)


@pytest.fixture()
def receiver_key():
    return ec.generate_private_key(ec.SECP256R1())


def public_b64(key):
    return _b64u(key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint))


def subscription(endpoint='https://push.example.test/device/1', receiver_key=None):
    return {'endpoint': endpoint, 'label': '我的手机', 'platform': 'android',
            'keys': {'p256dh': public_b64(receiver_key), 'auth': _b64u(b'a' * 16)}}


def client_factory(requests, status=201, response=None):
    def handler(request):
        requests.append(request)
        return httpx.Response(status, json=response or {'ok': True})

    return lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))


def run(coro):
    return asyncio.run(coro)


def test_generate_keypair_and_persistence(manager, db):
    pair = generate_vapid_keypair()
    assert len(_unb64u(pair['public_key'])) == 65
    assert pair['public_key'][0] in 'B'  # 未压缩点首字节为 04。
    assert pair['private_pem'].startswith('-----BEGIN ' + 'PRIVATE KEY-----')
    assert pair['subject'] == 'mailto:notify@example.com'
    first = manager.ensure_vapid_keys()
    second = manager.ensure_vapid_keys()
    assert first == second
    assert set(first) == {'public_key', 'subject'}
    assert 'private_pem' in db.get_setting('push_vapid_keys')


def test_vapid_jwt_format_and_independent_signature_verification():
    pair = generate_vapid_keypair()
    headers = build_vapid_headers('https://push.example.test/send', pair['private_pem'],
                                  pair['public_key'], pair['subject'], now=1700000000)
    assert headers['TTL'] == '86400'
    assert headers['Authorization'].startswith('vapid t=')
    token, key_parameter = headers['Authorization'][8:].rsplit(', k=', 1)
    assert key_parameter == pair['public_key']
    encoded_header, encoded_claims, encoded_sig = token.split('.')
    assert json.loads(_unb64u(encoded_header)) == {'alg': 'ES256', 'typ': 'JWT'}
    claims = json.loads(_unb64u(encoded_claims))
    assert claims == {'aud': 'https://push.example.test', 'exp': 1700043200, 'sub': pair['subject']}
    assert len(_unb64u(encoded_sig)) == 64
    key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), _unb64u(pair['public_key']))
    signature = _unb64u(encoded_sig)
    der = utils.encode_dss_signature(int.from_bytes(signature[:32], 'big'), int.from_bytes(signature[32:], 'big'))
    key.verify(der, token.rsplit('.', 1)[0].encode('ascii'), ec.ECDSA(hashes.SHA256()))


def test_vapid_rejects_mismatched_keys_and_insecure_endpoint():
    pair = generate_vapid_keypair()
    other = generate_vapid_keypair()
    with pytest.raises(ValueError, match='不匹配'):
        build_vapid_headers('https://push.example.test', pair['private_pem'], other['public_key'], pair['subject'])
    with pytest.raises(ValueError, match='https'):
        build_vapid_headers('http://push.example.test', pair['private_pem'], pair['public_key'], pair['subject'])


def test_rfc8291_section5_official_vector_byte_for_byte():
    """RFC 8291 第 5 节官方向量：两级 HKDF、空 AAD、144 字节密文完全一致。"""
    plaintext = b'When I grow up, I want to be a watermelon'
    auth_b64 = 'BTBZMqHH6r4Tts7J_aSIgg'
    ua_private_b64 = 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'
    ua_public_b64 = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'
    as_private_b64 = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'
    salt_b64 = 'DGv6ra1nlYgDCS1FRnbzlw'
    expected_b64 = ('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg'
                    'Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwX'
                    'PXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN')
    as_private = ec.derive_private_key(int.from_bytes(_unb64u(as_private_b64), 'big'), ec.SECP256R1())
    ua_private = ec.derive_private_key(int.from_bytes(_unb64u(ua_private_b64), 'big'), ec.SECP256R1())
    salt = _unb64u(salt_b64)
    expected = _unb64u(expected_b64)
    assert len(expected) == 144
    encrypted = encrypt_webpush_payload(plaintext, ua_public_b64, auth_b64,
                                        salt=salt, as_private_key=as_private)
    assert encrypted == expected
    assert decrypt_webpush_payload_for_test(expected, ua_public_b64, auth_b64,
                                           as_private_key=ua_private) == plaintext


def test_rfc8291_roundtrip_and_independent_decrypt(receiver_key):
    sender = ec.generate_private_key(ec.SECP256R1())
    salt = bytes(range(16))
    auth = _b64u(bytes(range(16)))
    plaintext = '你好，Web Push 🚀'.encode()
    encrypted = encrypt_webpush_payload(plaintext, public_b64(receiver_key), auth,
                                        salt=salt, as_private_key=sender)
    assert encrypted[:16] == salt
    assert int.from_bytes(encrypted[16:20], 'big') == 4096
    assert encrypted[20] == 65
    assert decrypt_webpush_payload_for_test(encrypted, public_b64(receiver_key), auth,
                                           as_private_key=receiver_key) == plaintext
    # 独立推导密钥并解密，避免仅依赖被测解密函数形成循环校验。
    ua = _unb64u(public_b64(receiver_key))
    sa = sender.public_key().public_bytes(serialization.Encoding.X962,
                                          serialization.PublicFormat.UncompressedPoint)
    shared = receiver_key.exchange(ec.ECDH(), sender.public_key())
    ikm = HKDF(algorithm=hashes.SHA256(), length=32, salt=bytes(range(16)),
               info=b'WebPush: info\x00' + ua + sa).derive(shared)
    cek = HKDF(algorithm=hashes.SHA256(), length=16, salt=bytes(range(16)),
               info=b'Content-Encoding: aes128gcm\x00').derive(ikm)
    nonce = HKDF(algorithm=hashes.SHA256(), length=12, salt=bytes(range(16)),
                 info=b'Content-Encoding: nonce\x00').derive(ikm)
    assert AESGCM(cek).decrypt(nonce, encrypted[86:], b'') == plaintext + b'\x02'


def test_encryption_rejects_bad_subscription_material(receiver_key):
    with pytest.raises(ValueError, match='auth'):
        encrypt_webpush_payload(b'x', public_b64(receiver_key), _b64u(b'short'))
    with pytest.raises(ValueError, match='公钥'):
        encrypt_webpush_payload(b'x', _b64u(b'\x04' + b'x' * 64), _b64u(b'a' * 16))
    with pytest.raises(ValueError, match='盐'):
        encrypt_webpush_payload(b'x', public_b64(receiver_key), _b64u(b'a' * 16), salt=b'x')


def test_upsert_deduplicates_and_masks_sensitive_data(manager, db, receiver_key):
    payload = subscription(receiver_key=receiver_key)
    first = manager.upsert_subscription(payload)
    second = manager.upsert_subscription(payload)
    assert len(db.get_setting('push_subscriptions')) == 1
    assert first['subscription']['id'] == second['subscription']['id']
    masked = second['subscription']
    assert set(masked) == {'id', 'label', 'platform', 'endpoint_host', 'endpoint_hash',
                           'endpoint_masked', 'created_at', 'last_ok_at', 'last_error', 'fail_count'}
    assert masked['endpoint_host'] == 'push.example.test'
    assert masked['endpoint_hash'] == hashlib.sha256(payload['endpoint'].encode()).hexdigest()[:16]
    assert len(masked['endpoint_hash']) == 16
    assert masked['endpoint_masked'] == 'https://push.example.test/***'
    serialized = json.dumps(second, ensure_ascii=False)
    assert payload['endpoint'] not in serialized
    assert payload['keys']['p256dh'] not in serialized
    assert payload['keys']['auth'] not in serialized
    assert second['subscriptions'] == [masked]


def test_subscription_accepts_device_label_alias(manager, receiver_key):
    payload = subscription(receiver_key=receiver_key)
    payload['device_label'] = '备用苹果设备'
    del payload['label']
    assert manager.upsert_subscription(payload)['subscription']['label'] == '备用苹果设备'


def test_remove_subscription_by_id_and_endpoint(manager, receiver_key):
    first = subscription('https://a.example.test/one', receiver_key)
    second = subscription('https://b.example.test/two', receiver_key)
    a = manager.upsert_subscription(first)['subscription']
    b = manager.upsert_subscription(second)['subscription']
    assert manager.remove_subscription(endpoint=first['endpoint'])['removed'] == 1
    assert manager.remove_subscription(sub_id=a['id'])['removed'] == 0
    assert manager.remove_subscription(sub_id=b['id'])['removed'] == 1
    with pytest.raises(ValueError):
        manager.remove_subscription()


@pytest.mark.parametrize('change', [
    {'endpoint': 'http://push.example.test/x'},
    {'endpoint': 'ftp://push.example.test/x'},
    {'keys': {'p256dh': _b64u(b'\x05' + b'x' * 64), 'auth': _b64u(b'a' * 16)}},
    {'keys': {'p256dh': _b64u(b'\x04' + b'x' * 64), 'auth': _b64u(b'short')}},
])
def test_subscription_validation(manager, receiver_key, change):
    payload = subscription(receiver_key=receiver_key)
    payload.update(change)
    with pytest.raises(ValueError):
        manager.upsert_subscription(payload)


def test_default_config_web_push_enabled_and_ready(manager):
    config = manager.get_public_config()
    assert config['web_push_enabled'] is True
    assert config['web_push_ready'] is True
    assert config['subscriptions'] == []


def test_public_config_masks_urls_and_secrets(manager):
    manager.update_config({'bark': {'enabled': True, 'url': 'https://api.day.app/SECRETKEY',
                                    'level': 'active'},
                           'webhook': {'enabled': True, 'url': 'https://hook.example.test/SECRETPATH',
                                       'secret': 'SUPERSECRET', 'format': 'ntfy'}})
    text = json.dumps(manager.get_public_config())
    assert 'SECRETKEY' not in text and 'SECRETPATH' not in text and 'SUPERSECRET' not in text
    config = manager.get_public_config()
    assert config['web_push_ready'] is True
    assert config['bark']['configured'] and config['bark']['url_masked'].endswith('/***')
    assert config['webhook']['secret_configured'] is True
    assert config['public_base_url'] == 'http://127.0.0.1:18880'


def test_update_config_blank_keeps_old_and_clear_flags(manager, db):
    manager.update_config({'public_base_url': 'https://tail.example.test/',
                           'bark': {'url': 'https://api.day.app/key', 'sound': 'bell'},
                           'webhook': {'url': 'http://localhost:8080/hook', 'secret': 'secret'}})
    manager.update_config({'bark': {'url': ''}, 'webhook': {'url': '', 'secret': ''}})
    saved = db.get_setting('push_config')
    assert saved['public_base_url'] == 'https://tail.example.test'
    assert saved['bark']['url'] == 'https://api.day.app/key'
    assert saved['bark']['sound'] == 'bell'
    assert saved['webhook']['secret'] == 'secret'
    manager.update_config({'bark': {'clear_url': True}, 'webhook': {'clear_secret': True}})
    saved = db.get_setting('push_config')
    assert saved['bark']['url'] == '' and saved['webhook']['secret'] == ''


@pytest.mark.parametrize('payload', [
    {'public_base_url': 'file:///tmp/x'}, {'public_base_url': 'https://user:pass@example.test'},
    {'bark': {'url': 'ftp://example.test'}}, {'bark': {'level': 'loud'}},
    {'webhook': {'format': 'slack'}}, {'events': {'done': 'yes'}},
])
def test_config_validation(manager, payload):
    with pytest.raises(ValueError):
        manager.update_config(payload)


@pytest.mark.parametrize('status', [404, 410])
def test_web_push_gone_removes_subscription_and_reports_failure(db, receiver_key, status):
    requests = []
    hub = PushHubManager(db, client_factory(requests, status=status))
    sub = subscription(receiver_key=receiver_key)
    created = hub.upsert_subscription(sub)
    config = hub.update_config({'web_push_enabled': True})
    assert config['web_push_ready'] is True
    result = run(hub.send_test(channel='web_push'))
    delivery = result['results'][0]
    assert result['ok'] is False
    assert delivery == {'channel': 'web_push', 'subscription_id': created['subscription']['id'],
                        'ok': False, 'removed': True, 'error': '订阅已失效并已自动清理，请重新开启'}
    assert db.get_setting('push_subscriptions') == []
    assert hub.get_public_config()['web_push_ready'] is True
    assert len(requests) == 1


def test_web_push_payload_headers_badge_and_success_state(db, receiver_key):
    requests = []
    hub = PushHubManager(db, client_factory(requests))
    hub.upsert_subscription(subscription(receiver_key=receiver_key))
    hub.update_config({'web_push_enabled': True})
    result = run(hub.send_test(channel='web_push'))
    assert result['ok'] is True
    request = requests[0]
    assert request.headers['TTL'] == '86400' and request.headers['Urgency'] == 'high'
    assert request.headers['Content-Type'] == 'application/octet-stream'
    assert request.headers['Content-Encoding'] == 'aes128gcm'
    assert request.headers['Authorization'].startswith('vapid t=')
    assert request.headers['Authorization'].endswith(', k=' + db.get_setting('push_vapid_keys')['public_key'])
    assert int(request.headers['Content-Length']) == len(request.content)
    # 解密真实发送内容，验证应用层 JSON 和 data 相对路径。
    saved = db.get_setting('push_subscriptions')[0]
    raw = decrypt_webpush_payload_for_test(request.content, saved['keys']['p256dh'], saved['keys']['auth'],
                                          as_private_key=receiver_key)
    payload = json.loads(raw)
    assert payload['title'] == '推送测试' and payload['badge'] == 2
    assert payload['icon'] == '/static/apple-touch-icon.png'
    assert payload['data'] == {'scope': 'test', 'id': '', 'url': '/'}
    stored = db.get_setting('push_subscriptions')[0]
    assert stored['fail_count'] == 0 and stored['last_ok_at'] and not stored['last_error']


def test_web_push_failure_increments_and_redacts(db, receiver_key):
    requests = []
    hub = PushHubManager(db, client_factory(requests, status=500))
    hub.upsert_subscription(subscription(receiver_key=receiver_key))
    result = run(hub.send_test(channel='web_push'))
    assert result['ok'] is False
    stored = db.get_setting('push_subscriptions')[0]
    assert stored['fail_count'] == 1 and stored['last_error'] == '投递失败（HTTP 500）'
    assert 'push.example.test' not in json.dumps(result)


@pytest.mark.parametrize('suffix', ['', '/', '/push'])
def test_bark_endpoint_and_payload_variants(db, suffix):
    requests = []
    hub = PushHubManager(db, client_factory(requests))
    hub.update_config({'bark': {'enabled': True, 'url': 'https://api.day.app/device-key' + suffix,
                                'group': 'CrewDeck', 'sound': 'bell', 'level': 'active'},
                       'public_base_url': 'https://tail.example.test'})
    result = run(hub.send_test(channel='bark'))
    assert result['ok'] is True
    request = requests[0]
    assert str(request.url) == 'https://api.day.app/device-key' + ('/push' if suffix == '/push' else '')
    payload = json.loads(request.content)
    assert payload['title'] == '推送测试' and payload['body']
    assert payload['group'] == 'CrewDeck' and payload['level'] == 'active' and payload['sound'] == 'bell'
    assert payload['url'] == 'https://tail.example.test/' and payload['isArchive'] == 1
    assert payload['icon'] == 'https://tail.example.test/static/apple-touch-icon.png'


def test_bark_self_hosted_url_is_not_rewritten(db):
    requests = []
    hub = PushHubManager(db, client_factory(requests))
    hub.update_config({'bark': {'url': 'https://bark.example.test/device-key/'}})
    assert run(hub.send_test(channel='bark'))['ok']
    assert str(requests[0].url) == 'https://bark.example.test/device-key'


def test_bark_omits_empty_sound(db):
    requests = []
    hub = PushHubManager(db, client_factory(requests))
    hub.update_config({'bark': {'url': 'https://api.day.app/key'}})
    assert run(hub.send_test(channel='bark'))['ok']
    assert 'sound' not in json.loads(requests[0].content)


def test_generic_webhook_json_and_secret_header(db):
    requests = []
    hub = PushHubManager(db, client_factory(requests))
    hub.update_config({'webhook': {'url': 'https://hook.example.test/generic', 'secret': 'top-secret'}})
    assert run(hub.send_test(channel='webhook'))['ok']
    request = requests[0]
    assert request.headers['X-TailAI-Webhook-Secret'] == 'top-secret'
    payload = json.loads(request.content)
    assert payload['event_type'] == 'done' and payload['scope'] == 'test'
    assert payload['title'] == '推送测试' and payload['jump_url'] == 'http://127.0.0.1:18880/'


def test_ntfy_webhook_plain_body_and_headers(db):
    requests = []
    hub = PushHubManager(db, client_factory(requests))
    hub.update_config({'webhook': {'url': 'https://ntfy.example.test/topic', 'format': 'ntfy',
                                   'secret': 'bearer-secret'}})
    assert run(hub.send_test(channel='webhook'))['ok']
    request = requests[0]
    assert request.content.decode() == '这是一条 CrewDeck 推送测试消息。'
    assert str(make_header(decode_header(request.headers['Title']))) == '推送测试'
    assert request.headers['Click'] == 'http://127.0.0.1:18880/'
    assert request.headers['Tags'] == 'crewdeck,done'
    assert request.headers['Authorization'] == 'Bearer bearer-secret'


def test_ntfy_ascii_title_is_not_encoded(db):
    requests = []
    hub = PushHubManager(db, client_factory(requests))
    hub.update_config({'webhook': {'url': 'https://ntfy.example.test/topic', 'format': 'ntfy', 'enabled': True}})
    assert run(hub.dispatch_task_event(event_type='done', scope='test', target_id='',
                                       title='TailAI test', body='body')) is True
    assert requests[0].headers['Title'] == 'TailAI test'


@pytest.mark.parametrize('scope,target_id,expected', [
    ('cloud', 'thread-123', '/#thread=thread-123'),
    ('thread', 'thread-123', '/'), ('pc', 'device-1', '/'), ('cloud', '', '/'),
])
def test_jump_url_only_links_cloud_threads(manager, scope, target_id, expected):
    config = manager.get_public_config()
    assert manager._jump_url(config, scope, target_id) == config['public_base_url'] + expected


@pytest.mark.parametrize('scope,target_id,expected', [
    ('cloud', 'thread-123', '/#thread=thread-123'), ('pc', 'device-1', '/'),
])
def test_web_push_data_url_respects_scope(db, receiver_key, scope, target_id, expected):
    requests = []
    hub = PushHubManager(db, client_factory(requests))
    sub = subscription(receiver_key=receiver_key)
    hub.upsert_subscription(sub)
    assert run(hub.dispatch_task_event(event_type='done', scope=scope, target_id=target_id,
                                       title='完成', body='内容')) is True
    raw = decrypt_webpush_payload_for_test(requests[0].content, sub['keys']['p256dh'],
                                          sub['keys']['auth'], as_private_key=receiver_key)
    assert json.loads(raw)['data']['url'] == expected


def test_feishu_webhook_text_with_jump_link(db):
    requests = []
    hub = PushHubManager(db, client_factory(requests))
    hub.update_config({'webhook': {'url': 'https://open.feishu.cn/open-apis/bot/v2/hook/id',
                                   'format': 'feishu', 'secret': 'feishu-secret'}})
    assert run(hub.send_test(channel='webhook'))['ok']
    request = requests[0]
    payload = json.loads(request.content)
    assert payload['msg_type'] == 'text'
    assert '推送测试' in payload['content']['text']
    assert 'http://127.0.0.1:18880/' in payload['content']['text']
    assert request.headers['X-TailAI-Webhook-Secret'] == 'feishu-secret'


def test_event_filter_and_dedup_token(db):
    hub = PushHubManager(db)
    hub.update_config({'webhook': {'url': 'https://hook.example.test', 'enabled': True}})
    hub.dispatch_task_event = AsyncMock(return_value=True)

    async def scenario():
        assert hub.notify_task_event(event_type='done', scope='thread', target_id='t1',
                                     title='完成', body='内容', dedup_token='same') is True
        assert hub.notify_task_event(event_type='done', scope='thread', target_id='t1',
                                     title='完成', body='内容', dedup_token='same') is False
        await asyncio.sleep(0)
        assert hub.dispatch_task_event.await_count == 1
        assert hub.notify_task_event(event_type='done', scope='thread', target_id='t1',
                                     title='完成', body='内容', dedup_token='other') is True
        await asyncio.sleep(0)
        assert hub.dispatch_task_event.await_count == 2
        await hub.stop()

    run(scenario())
    hub.update_config({'events': {'done': False}})
    assert hub.notify_task_event(event_type='done', scope='thread', target_id='t1',
                                 title='完成', body='内容', dedup_token='new') is False
    with pytest.raises(ValueError, match='事件类型'):
        hub.notify_task_event(event_type='unknown', scope='thread', target_id='t1', title='x', body='x')


def test_notify_without_running_loop_is_safe(db):
    hub = PushHubManager(db)
    hub.update_config({'bark': {'url': 'https://api.day.app/key', 'enabled': True}})
    assert hub.notify_task_event(event_type='error', scope='thread', target_id='t1',
                                 title='失败', body='内容') is False


def test_no_configured_channel_does_not_schedule(db):
    hub = PushHubManager(db)
    hub.dispatch_task_event = AsyncMock(return_value=False)

    async def scenario():
        assert not hub.notify_task_event(event_type='done', scope='thread', target_id='t1',
                                         title='完成', body='内容')
        await asyncio.sleep(0)
        hub.dispatch_task_event.assert_not_awaited()

    run(scenario())


def test_stop_cancels_pending_task_and_is_idempotent(db):
    hub = PushHubManager(db)
    started = asyncio.Event()
    hub.update_config({'bark': {'url': 'https://api.day.app/key', 'enabled': True}})

    async def scenario():
        async def blocked(**kwargs):
            started.set()
            await asyncio.Event().wait()
        hub.dispatch_task_event = blocked
        hub._dedup.clear()
        assert hub.notify_task_event(event_type='done', scope='thread', target_id='t1',
                                     title='完成', body='内容')
        await started.wait()
        await hub.stop()
        assert not hub._pending_tasks
        await hub.stop()

    run(scenario())


def test_send_test_channel_selection_and_unknown_subscription(db):
    hub = PushHubManager(db)
    result = run(hub.send_test(channel='webhook'))
    assert result['ok'] is False and result['results'][0]['error'] == 'Webhook 尚未配置'
    with pytest.raises(ValueError, match='测试通道'):
        run(hub.send_test(channel='email'))
    with pytest.raises(ValueError, match='订阅不存在'):
        run(hub.send_test(channel='web_push', subscription_id='missing'))


def make_app(hub):
    app = FastAPI()
    register_push_routes(app, hub)
    return app


def test_build_api_app_mounts_push_routes_and_requires_hub(tmp_path, monkeypatch):
    from modules.cli_runners import ThreadRunManager
    from modules.db import HubDatabase
    from modules.exit_proxy import LocalExitProxyRouter
    from modules.http_routes import build_api_app

    db = HubDatabase(tmp_path / 'push-api.db')
    monkeypatch.setenv('HUB_ACCESS_MODE', 'password')
    exit_router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, exit_router)
    push_hub = PushHubManager(db)
    app = build_api_app(db, exit_router, runner, push_hub=push_hub)
    client_kwargs = {'client': ('127.0.0.1', 50000),
                     'headers': {'X-Real-IP': '100.64.0.0', 'Origin': 'http://127.0.0.1'}}

    with TestClient(app, base_url='http://127.0.0.1', **client_kwargs) as client:
        # 全局 API 登录守卫已启用；使用一次性初始管理员凭据登录，不改变路由断言语义。
        password = (tmp_path / 'initial_admin_password.txt').read_text(encoding='utf-8').strip()
        assert client.post('/api/auth/login', json={'username': 'admin', 'password': password}).status_code == 200
        response = client.get('/api/push/config')
        assert response.status_code == 200
        payload = response.json()
        assert payload['web_push_ready'] is True
        assert payload['vapid_public_key']

    app_without_hub = build_api_app(db, exit_router, runner)
    with TestClient(app_without_hub, base_url='http://127.0.0.1',
                    cookies=client.cookies, **client_kwargs) as client:
        assert client.get('/api/push/config').status_code == 503


def test_fastapi_six_routes_end_to_end(db, receiver_key):
    requests = []
    hub = PushHubManager(db, client_factory(requests))
    app = make_app(hub)
    with TestClient(app) as client:
        # 1. 读取配置并懒初始化 VAPID 公钥。
        response = client.get('/api/push/config')
        assert response.status_code == 200
        assert response.json()['vapid_public_key']
        # 2. 写入配置。
        response = client.post('/api/push/config', json={
            'webhook': {'url': 'https://hook.example.test/hook', 'format': 'generic', 'secret': 'secret'},
            'bark': {'url': 'https://api.day.app/key'}, 'public_base_url': 'https://tail.example.test'})
        assert response.status_code == 200
        assert response.json()['public_base_url'] == 'https://tail.example.test'
        assert '"secret":"secret"' not in response.text and 'api.day.app/key' not in response.text
        # 3. 创建订阅。
        response = client.post('/api/push/subscriptions', json=subscription(receiver_key=receiver_key))
        assert response.status_code == 200
        sub_id = response.json()['subscription']['id']
        assert 'p256dh' not in response.text and 'auth' not in response.text
        # 4. 指定订阅实测 Web Push。
        response = client.post('/api/push/test', json={'channel': 'web_push', 'subscription_id': sub_id})
        assert response.status_code == 200 and response.json()['ok'] is True
        # 5. 按 endpoint 退订。
        response = client.post('/api/push/unsubscribe', json={'endpoint': 'https://push.example.test/device/1'})
        assert response.status_code == 200 and response.json()['removed'] == 1
        # 6. 再创建并通过路径 ID 删除。
        sub_id = client.post('/api/push/subscriptions', json=subscription(receiver_key=receiver_key)).json()['subscription']['id']
        response = client.delete('/api/push/subscriptions/' + sub_id)
        assert response.status_code == 200 and response.json()['removed'] == 1
        assert len(requests) == 1


def test_routes_return_chinese_400_for_invalid_payloads(manager):
    with TestClient(make_app(manager)) as client:
        cases = [
            ('post', '/api/push/config', {'bark': {'level': 'bad'}}),
            ('post', '/api/push/subscriptions', {'endpoint': 'http://example.test'}),
            ('post', '/api/push/unsubscribe', {}),
            ('post', '/api/push/test', {'channel': 'email'}),
        ]
        for method, path, body in cases:
            response = getattr(client, method)(path, json=body)
            assert response.status_code == 400
            assert response.json()['detail']
        assert client.post('/api/push/config', content='{', headers={'Content-Type': 'application/json'}).status_code == 400
        assert client.post('/api/push/config', json=[]).status_code == 400
        assert client.delete('/api/push/subscriptions/not-there').json()['removed'] == 0


def test_routes_none_hub_return_503_for_every_route(receiver_key):
    app = make_app(None)
    payload = subscription(receiver_key=receiver_key)
    with TestClient(app) as client:
        requests = [('get', '/api/push/config', None), ('post', '/api/push/config', {}),
                    ('post', '/api/push/subscriptions', payload), ('post', '/api/push/unsubscribe', {}),
                    ('delete', '/api/push/subscriptions/x', None), ('post', '/api/push/test', {})]
        for method, path, body in requests:
            response = getattr(client, method)(path, **({'json': body} if body is not None else {}))
            assert response.status_code == 503
            assert response.json() == {'detail': '推送服务尚未配置'}


def test_public_results_never_expose_any_private_material(manager, receiver_key):
    manager.update_config({'webhook': {'url': 'https://hook.example.test/path', 'secret': 'webhook-plaintext'},
                           'bark': {'url': 'https://api.day.app/bark-plaintext'}})
    manager.upsert_subscription(subscription(receiver_key=receiver_key))
    manager.ensure_vapid_keys()
    public = json.dumps(manager.get_public_config(), ensure_ascii=False)
    forbidden = ['private_pem', 'BEGIN PRIVATE KEY', 'bark-plaintext', 'webhook-plaintext',
                 'push_subscriptions', 'p256dh', '"auth"']
    assert all(value not in public for value in forbidden)
    assert _unb64u(manager.get_public_config()['vapid_public_key'])[0] == 4


def test_public_base_url_helper_and_all_event_defaults(manager, db):
    expected_events = {'done', 'needs_confirm', 'error', 'dots', 'pc_done', 'remind',
                       'relay', 'action_approval', 'event_trigger'}
    assert manager.get_public_config()['events'] == {event: True for event in expected_events}
    assert manager.get_public_base_url() == 'http://127.0.0.1:18880'
    assert get_public_base_url() == 'http://127.0.0.1:18880'
    manager.update_config({'public_base_url': 'https://tail.example.test/'})
    assert manager.get_public_base_url() == 'https://tail.example.test'
    assert get_public_base_url({'public_base_url': ' https://other.example.test/ '}) == \
        'https://other.example.test'
    db.settings['push_config'] = {'public_base_url': 'file:///invalid'}
    assert manager.get_public_base_url() == 'http://127.0.0.1:18880'


def test_structured_event_fields_reach_im_unchanged(db):
    im_hub = AsyncMock()
    im_hub.has_enabled_push_channel = lambda: True
    im_hub.deliver_push_event.return_value = [{'channel': 'wechat', 'ok': True}]
    hub = PushHubManager(db, im_hub=im_hub)
    structured = {
        'thread_id': 'thread-1', 'thread_title': '完整会话', 'event_type': 'remind',
        'status': 'awaiting_input', 'scope': 'cloud', 'question_id': 'q-1',
        'questions': [{'question': '选择引擎', 'options': ['A', 'B']}],
        'input_kind': 'single_select', 'multi_select': False,
        'im_instance_id': 'wechat-main', 'im_target': 'chat-1',
    }
    assert run(hub.dispatch_task_event(target_id='thread-1', title='待回答',
                                       body='请选择', **structured)) is True
    event = im_hub.deliver_push_event.await_args.args[0]
    for key, value in structured.items():
        assert event[key] == value
    assert im_hub.deliver_push_event.await_args.args[1] == 'http://127.0.0.1:18880'


def test_notify_task_event_forwards_structured_fields(db):
    hub = PushHubManager(db)
    hub.update_config({'bark': {'enabled': True, 'url': 'https://api.day.app/key'}})
    hub.dispatch_task_event = AsyncMock(return_value=True)

    async def scenario():
        assert hub.notify_task_event(
            event_type='remind', scope='cloud', target_id='thread-1', title='待回答',
            body='问题', thread_id='thread-1', thread_title='标题', question_id='q-1',
            questions=[{'question': '完整问题'}], im_instance_id='wechat-1', im_target='u-1')
        await asyncio.sleep(0)
        await hub.stop()

    run(scenario())
    forwarded = hub.dispatch_task_event.await_args.kwargs
    assert forwarded['thread_id'] == 'thread-1' and forwarded['thread_title'] == '标题'
    assert forwarded['questions'] == [{'question': '完整问题'}]
    assert forwarded['question_id'] == 'q-1'
    assert forwarded['im_instance_id'] == 'wechat-1' and forwarded['im_target'] == 'u-1'


def test_question_repeat_setting_is_public_and_validated(manager):
    assert manager.get_public_config()['question_repeat_min'] == 0
    settings = manager.update_reminder_settings({'question_repeat_min': 9999})
    assert settings['question_repeat_min'] == 1440
    with pytest.raises(ValueError, match='整数'):
        manager.update_reminder_settings({'question_repeat_min': True})
