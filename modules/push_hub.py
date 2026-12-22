"""统一推送底座：VAPID、RFC 8291 加密及 Web Push / Bark / Webhook 投递。"""

from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import json
import logging
import os
import re
import time
import uuid
from collections import OrderedDict
from email.header import Header
from typing import Any
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

# remind：长任务运行中/完工提醒；question_remind：待回答催办；relay：跨会话接力流转通知；
# action_approval：高危动作待审批；event_trigger：事件触发器巡检通知。
_EVENT_TYPES = ('done', 'needs_confirm', 'error', 'dots', 'pc_done', 'remind', 'question_remind', 'relay',
                'action_approval', 'event_trigger')
_LEVELS = ('timeSensitive', 'active', 'passive')
_FORMATS = ('generic', 'ntfy', 'feishu')
_DEFAULT_BASE = 'https://ai.example.com'
_DEDUP_TTL = 600.0
_DEDUP_CAPACITY = 1024
_KEYS_SETTING = 'push_vapid_keys'
_SUBS_SETTING = 'push_subscriptions'
_CONFIG_SETTING = 'push_config'
# 长任务默认阈值：30 分钟（半小时），写入时夹紧到 5..240。
_LONG_TASK_THRESHOLD_DEFAULT = 30
_LONG_TASK_THRESHOLD_RANGE = (5, 240)
# 待回答催办默认超时：10 分钟，0 表示关闭；写入时夹紧到 0..120。
_QUESTION_TIMEOUT_DEFAULT = 10
_QUESTION_TIMEOUT_RANGE = (0, 120)
# 待回答重复催办间隔：0 保持历史单次提醒，> 0 时最多再提醒 3 次。
_QUESTION_REPEAT_DEFAULT = 0
_QUESTION_REPEAT_RANGE = (0, 1440)
_QUESTION_REPEAT_MAX = 3


def get_public_base_url(config: dict | None = None) -> str:
    """统一读取公网地址；配置缺失、空白或非法时回退默认域名。

    PushHubManager 与 IM 通道均应复用此函数，避免各自维护硬编码地址。
    """
    value = config.get('public_base_url') if isinstance(config, dict) else None
    value = value.strip() if isinstance(value, str) else ''
    if value:
        try:
            return _validate_url(value).rstrip('/')
        except ValueError:
            pass
    return _DEFAULT_BASE


def _b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b'=').decode('ascii')


def _unb64u(value: str) -> bytes:
    """严格解码 base64url，兼容浏览器常见的末尾等号。"""
    if not isinstance(value, str) or not value or any(c not in
            'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_=' for c in value):
        raise ValueError('base64url 编码不合法')
    try:
        return base64.b64decode(value + '=' * (-len(value) % 4), altchars=b'-_', validate=True)
    except Exception as exc:
        raise ValueError('base64url 编码不合法') from exc


def _public_bytes(public_b64: str) -> bytes:
    raw = _unb64u(public_b64)
    if len(raw) != 65 or raw[0] != 4:
        raise ValueError('公钥必须是 65 字节未压缩 P-256 公钥')
    return raw


def generate_vapid_keypair() -> dict[str, str]:
    """生成 P-256 VAPID 密钥，私钥采用无口令 PKCS#8 PEM 保存。"""
    key = ec.generate_private_key(ec.SECP256R1())
    public = key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    private = key.private_bytes(serialization.Encoding.PEM,
                                serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption()).decode('ascii')
    return {'public_key': _b64u(public), 'private_pem': private,
            'subject': 'mailto:notify@example.com'}


def build_vapid_headers(endpoint: str, vapid_private_pem: str,
                        vapid_public_b64: str, subject: str, *, now: int | None = None) -> dict:
    """构造 RFC 8292 ES256 JWT Authorization 与 TTL 响应头。"""
    endpoint = _validate_url(endpoint, https_only=True)
    parsed = urlsplit(endpoint)
    public = _public_bytes(vapid_public_b64)
    if not isinstance(vapid_private_pem, str) or 'PRIVATE KEY' not in vapid_private_pem:
        raise ValueError('VAPID 私钥格式不合法')
    if not subject:
        raise ValueError('VAPID subject 不能为空')
    try:
        key = serialization.load_pem_private_key(vapid_private_pem.encode('ascii'), password=None)
    except Exception as exc:
        raise ValueError('VAPID 私钥格式不合法') from exc
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise ValueError('VAPID 私钥必须为 P-256')
    actual = key.public_key().public_bytes(serialization.Encoding.X962,
                                           serialization.PublicFormat.UncompressedPoint)
    if actual != public:
        raise ValueError('VAPID 公私钥不匹配')
    issued = int(time.time() if now is None else now)
    header = {'typ': 'JWT', 'alg': 'ES256'}
    claims = {'aud': f'{parsed.scheme}://{parsed.netloc}', 'exp': issued + 43200, 'sub': subject}
    signing_input = (_b64u(json.dumps(header, separators=(',', ':')).encode()) + '.' +
                     _b64u(json.dumps(claims, separators=(',', ':')).encode()))
    der = key.sign(signing_input.encode('ascii'), ec.ECDSA(hashes.SHA256()))
    r, s = __import__('cryptography.hazmat.primitives.asymmetric.utils', fromlist=['decode_dss_signature']).decode_dss_signature(der)
    jwt = signing_input + '.' + _b64u(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))
    return {'Authorization': f'vapid t={jwt}, k={vapid_public_b64}', 'TTL': '86400'}


def _ecdh_material(p256dh_b64: str, auth_b64: str, as_private_key=None):
    ua_public = _public_bytes(p256dh_b64)
    auth = _unb64u(auth_b64)
    if len(auth) != 16:
        raise ValueError('Web Push auth 密钥必须为 16 字节')
    try:
        ua_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_public)
        as_key = as_private_key or ec.generate_private_key(ec.SECP256R1())
    except Exception as exc:
        raise ValueError('Web Push 订阅公钥不合法') from exc
    if not isinstance(as_key, ec.EllipticCurvePrivateKey) or not isinstance(as_key.curve, ec.SECP256R1):
        raise ValueError('加密私钥必须为 P-256')
    return ua_public, auth, ua_key, as_key


def _webpush_keys(shared: bytes, ua_public: bytes, as_public: bytes, auth: bytes,
                   salt: bytes) -> tuple[bytes, bytes]:
    """按 RFC 8291 第 3.3/3.4 节执行两级 HKDF 派生内容密钥与 nonce。"""
    ikm = HKDF(algorithm=hashes.SHA256(), length=32, salt=auth,
               info=b'WebPush: info\x00' + ua_public + as_public).derive(shared)
    cek = HKDF(algorithm=hashes.SHA256(), length=16, salt=salt,
               info=b'Content-Encoding: aes128gcm\x00').derive(ikm)
    nonce = HKDF(algorithm=hashes.SHA256(), length=12, salt=salt,
                 info=b'Content-Encoding: nonce\x00').derive(ikm)
    return cek, nonce


def encrypt_webpush_payload(plaintext: bytes, p256dh_b64: str, auth_b64: str, *,
                            salt: bytes | None = None, as_private_key=None) -> bytes:
    """按 RFC 8291 生成 aes128gcm 记录，AEAD 使用空 AAD。"""
    if not isinstance(plaintext, bytes):
        raise ValueError('明文必须为字节')
    if salt is None:
        salt = os.urandom(16)
    if not isinstance(salt, bytes) or len(salt) != 16:
        raise ValueError('盐必须为 16 字节')
    ua_public, auth, ua_key, as_key = _ecdh_material(p256dh_b64, auth_b64, as_private_key)
    as_public = as_key.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    shared = as_key.exchange(ec.ECDH(), ua_key)
    cek, nonce = _webpush_keys(shared, ua_public, as_public, auth, salt)
    header = salt + (4096).to_bytes(4, 'big') + bytes([len(as_public)]) + as_public
    return header + AESGCM(cek).encrypt(nonce, plaintext + b'\x02', b'')


def decrypt_webpush_payload_for_test(encrypted: bytes, p256dh_b64: str, auth_b64: str, *,
                                     as_private_key=None) -> bytes:
    """RFC 8291 解密实现；as_private_key 为接收方私钥，供双向测试和本地诊断使用。"""
    if not isinstance(encrypted, bytes) or len(encrypted) < 16 + 4 + 1 + 65 + 16:
        raise ValueError('Web Push 密文长度不合法')
    salt = encrypted[:16]
    if int.from_bytes(encrypted[16:20], 'big') != 4096 or encrypted[20] != 65:
        raise ValueError('Web Push 密文头不合法')
    ua_public, auth, ua_key, as_key = _ecdh_material(p256dh_b64, auth_b64, as_private_key)
    as_public = encrypted[21:86]
    try:
        as_public_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_public)
    except ValueError as exc:
        raise ValueError('Web Push 发送方公钥不合法') from exc
    shared = as_key.exchange(ec.ECDH(), as_public_key)
    cek, nonce = _webpush_keys(shared, ua_public, as_public, auth, salt)
    padded = AESGCM(cek).decrypt(nonce, encrypted[86:], b'')
    if not padded or padded[-1] != 2:
        raise ValueError('Web Push 明文字节无效')
    return padded[:-1]


def _validate_url(value: str, *, https_only: bool = False) -> str:
    if not isinstance(value, str):
        raise ValueError('URL 必须是字符串')
    value = value.strip()
    try:
        parsed = urlsplit(value)
        _ = parsed.port
    except ValueError as exc:
        raise ValueError('URL 格式不合法') from exc
    if parsed.scheme not in (('https',) if https_only else ('http', 'https')):
        raise ValueError('URL 仅允许 https' if https_only else 'URL 仅允许 http/https')
    if not parsed.netloc or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('URL 必须包含有效主机且不能包含凭据')
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise ValueError('URL 不能包含控制字符')
    return value


def _mask_url(value: str) -> str:
    try:
        parsed = urlsplit(value)
        suffix = '/push' if parsed.path.rstrip('/').endswith('/push') else ''
        return f'{parsed.scheme}://{parsed.netloc}/***{suffix}'
    except Exception:
        return '***'


def _default_config() -> dict:
    return {'web_push_enabled': True, 'public_base_url': _DEFAULT_BASE,
            'events': {event: True for event in _EVENT_TYPES},
            'long_task_threshold_min': _LONG_TASK_THRESHOLD_DEFAULT,
            'question_timeout_min': _QUESTION_TIMEOUT_DEFAULT,
            'question_repeat_min': _QUESTION_REPEAT_DEFAULT,
            'bark': {'enabled': False, 'url': '', 'group': 'CrewDeck', 'sound': '', 'level': 'timeSensitive'},
            'webhook': {'enabled': False, 'url': '', 'secret': '', 'format': 'generic'}}


class PushHubManager:
    """使用数据库设置持久化配置、密钥和订阅，并向启用的通道派发任务事件。"""

    def __init__(self, db, http_client_factory=None, im_hub=None):
        self.db = db
        self._http_client_factory = http_client_factory or httpx.AsyncClient
        self.im_hub = im_hub
        self._pending_tasks: set[asyncio.Task] = set()
        self._dedup: OrderedDict[tuple, float] = OrderedDict()
        self._key_lock = asyncio.Lock()

    def _load(self, key: str, default):
        value = self.db.get_setting(key, default)
        return copy.deepcopy(value) if isinstance(value, type(default)) else copy.deepcopy(default)

    def _config(self) -> dict:
        config = _default_config()
        saved = self._load(_CONFIG_SETTING, {})
        for key in ('web_push_enabled', 'public_base_url'):
            if key in saved:
                config[key] = saved[key]
        config['public_base_url'] = get_public_base_url(config)
        # 重复催办为新增配置，旧配置缺省时保持单次提醒兼容。
        config['question_repeat_min'] = self._clamp_int_setting(
            saved.get('question_repeat_min'),
            _QUESTION_REPEAT_DEFAULT, *_QUESTION_REPEAT_RANGE)
        # 长任务提醒阈值：读取路径安全钳位，存量脏数据回退默认值而非报错。
        config['long_task_threshold_min'] = self._clamp_int_setting(
            saved.get('long_task_threshold_min'),
            _LONG_TASK_THRESHOLD_DEFAULT, *_LONG_TASK_THRESHOLD_RANGE)
        config['question_timeout_min'] = self._clamp_int_setting(
            saved.get('question_timeout_min'),
            _QUESTION_TIMEOUT_DEFAULT, *_QUESTION_TIMEOUT_RANGE)
        if isinstance(saved.get('events'), dict):
            config['events'].update({k: v for k, v in saved['events'].items() if k in _EVENT_TYPES})
            # 旧配置只有合并的 remind 开关：拆出 question_remind 时沿用原开关值。
            if 'question_remind' not in saved['events'] and isinstance(saved['events'].get('remind'), bool):
                config['events']['question_remind'] = saved['events']['remind']
        for channel in ('bark', 'webhook'):
            if isinstance(saved.get(channel), dict):
                config[channel].update({k: v for k, v in saved[channel].items()
                                        if k in config[channel]})
        return config

    def _subscriptions(self) -> list[dict]:
        value = self.db.get_setting(_SUBS_SETTING, [])
        return copy.deepcopy(value) if isinstance(value, list) else []

    def _save_subscriptions(self, subscriptions: list[dict]) -> None:
        self.db.set_setting(_SUBS_SETTING, subscriptions)

    @staticmethod
    def _mask_subscription(sub: dict) -> dict:
        endpoint = str(sub.get('endpoint') or '')
        try:
            host = urlsplit(endpoint).netloc
        except Exception:
            host = '***'
        masked = {'id': sub.get('id', ''), 'label': str(sub.get('label') or ''),
                  'platform': str(sub.get('platform') or ''), 'endpoint_host': host,
                  'endpoint_hash': hashlib.sha256(endpoint.encode('utf-8')).hexdigest()[:16],
                  'endpoint_masked': _mask_url(endpoint),
                  'created_at': sub.get('created_at'), 'last_ok_at': sub.get('last_ok_at'),
                  'last_error': str(sub.get('last_error') or ''), 'fail_count': int(sub.get('fail_count') or 0)}
        # 仅在携带设备标识时追加字段，未携带时保持既有返回键集合完全兼容。
        if sub.get('device_id'):
            masked['device_id'] = str(sub.get('device_id'))
        return masked

    def ensure_vapid_keys(self) -> dict:
        saved = self.db.get_setting(_KEYS_SETTING)
        if isinstance(saved, dict) and saved.get('public_key') and saved.get('private_pem'):
            # 保存时验证完整性，但任何情况下都不回传私钥。
            build_vapid_headers(_DEFAULT_BASE, saved['private_pem'], saved['public_key'],
                                saved.get('subject') or 'mailto:notify@example.com', now=0)
            return {'public_key': saved['public_key'],
                    'subject': saved.get('subject') or 'mailto:notify@example.com'}
        keys = generate_vapid_keypair()
        self.db.set_setting(_KEYS_SETTING, keys)
        return {'public_key': keys['public_key'], 'subject': keys['subject']}

    def get_public_base_url(self) -> str:
        """返回持久化配置的公网地址，供推送与 IM 通道共同复用。"""
        return get_public_base_url(self._config())

    def get_public_config(self) -> dict:
        config = self._config()
        subscriptions = [self._mask_subscription(s) for s in self._subscriptions()]
        keys = self.ensure_vapid_keys()
        enabled = bool(config['web_push_enabled'])
        bark = config['bark']
        webhook = config['webhook']
        return {'ok': True, 'web_push_ready': bool(keys.get('public_key')),
                'vapid_public_key': keys['public_key'], 'web_push_enabled': enabled,
                'public_base_url': self.get_public_base_url(), 'events': dict(config['events']),
                'long_task_threshold_min': int(config['long_task_threshold_min']),
                'question_timeout_min': int(config['question_timeout_min']),
                'question_repeat_min': int(config['question_repeat_min']),
                'bark': {'enabled': bool(bark['enabled']), 'configured': bool(bark['url']),
                         'url_masked': _mask_url(bark['url']) if bark['url'] else '',
                         'group': str(bark['group'] or ''), 'sound': str(bark['sound'] or ''),
                         'level': str(bark['level'] or 'timeSensitive')},
                'webhook': {'enabled': bool(webhook['enabled']), 'configured': bool(webhook['url']),
                            'url_masked': _mask_url(webhook['url']) if webhook['url'] else '',
                            'secret_configured': bool(webhook['secret']),
                            'format': str(webhook['format'] or 'generic')},
                'subscriptions': subscriptions}

    @staticmethod
    def _text(value: Any, name: str, maximum: int = 2000, *, required: bool = False) -> str:
        if value is None:
            value = ''
        if not isinstance(value, str):
            raise ValueError(f'{name} 必须是字符串')
        value = value.strip()
        if required and not value:
            raise ValueError(f'{name} 不能为空')
        if len(value) > maximum:
            raise ValueError(f'{name} 长度超出限制')
        if any(ord(c) < 32 and c not in '\n\r\t' for c in value):
            raise ValueError(f'{name} 包含非法控制字符')
        return value

    @staticmethod
    def _clamp_int_setting(value: Any, default: int, low: int, high: int) -> int:
        """读取路径的整数钳位：非法或越界的存量值回退默认/边界，不抛错。"""
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return default
        return max(low, min(high, int(value)))

    @staticmethod
    def _validated_int_setting(value: Any, name: str, low: int, high: int) -> int:
        """写入路径的整数校验：必须为整数（布尔除外），越界值夹紧到合法区间。"""
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError(f'{name} 必须是整数')
        return max(low, min(high, value))

    def get_reminder_settings(self) -> dict:
        """返回长任务提醒与待回答催办的全局默认阈值（分钟）。"""
        config = self._config()
        return {'long_task_threshold_min': int(config['long_task_threshold_min']),
                'question_timeout_min': int(config['question_timeout_min']),
                'question_repeat_min': int(config['question_repeat_min'])}

    def update_reminder_settings(self, payload: dict) -> dict:
        """更新长任务提醒全局阈值；复用 update_config 的校验、钳位与持久化。"""
        if not isinstance(payload, dict):
            raise ValueError('配置必须是对象')
        self.update_config({key: payload[key]
                            for key in ('long_task_threshold_min', 'question_timeout_min',
                                        'question_repeat_min')
                            if key in payload})
        return self.get_reminder_settings()

    def update_config(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError('配置必须是对象')
        config = self._config()
        if 'web_push_enabled' in payload:
            if not isinstance(payload['web_push_enabled'], bool):
                raise ValueError('推送开关必须为布尔值')
            config['web_push_enabled'] = payload['web_push_enabled']
        if 'public_base_url' in payload:
            base = self._text(payload['public_base_url'], '公网地址', 2048, required=True)
            config['public_base_url'] = _validate_url(base).rstrip('/')
        if 'events' in payload:
            if not isinstance(payload['events'], dict):
                raise ValueError('事件配置必须是对象')
            for event in _EVENT_TYPES:
                if event in payload['events']:
                    if not isinstance(payload['events'][event], bool):
                        raise ValueError('事件开关必须为布尔值')
                    config['events'][event] = payload['events'][event]
        if 'long_task_threshold_min' in payload:
            config['long_task_threshold_min'] = self._validated_int_setting(
                payload['long_task_threshold_min'], '长任务提醒阈值（分钟）', *_LONG_TASK_THRESHOLD_RANGE)
        if 'question_timeout_min' in payload:
            config['question_timeout_min'] = self._validated_int_setting(
                payload['question_timeout_min'], '待回答催办超时（分钟）', *_QUESTION_TIMEOUT_RANGE)
        if 'question_repeat_min' in payload:
            config['question_repeat_min'] = self._validated_int_setting(
                payload['question_repeat_min'], '待回答重复催办间隔（分钟）',
                *_QUESTION_REPEAT_RANGE)
        for channel in ('bark', 'webhook'):
            if channel not in payload:
                continue
            incoming = payload[channel]
            if not isinstance(incoming, dict):
                raise ValueError(f'{channel} 配置必须是对象')
            target = config[channel]
            if 'enabled' in incoming:
                if not isinstance(incoming['enabled'], bool):
                    raise ValueError('通道开关必须为布尔值')
                target['enabled'] = incoming['enabled']
            if incoming.get('clear_url'):
                target['url'] = ''
            elif 'url' in incoming and str(incoming['url'] or '').strip():
                target['url'] = _validate_url(incoming['url'])
            if 'clear_secret' in incoming:
                if not isinstance(incoming['clear_secret'], bool):
                    raise ValueError('清空标记必须为布尔值')
                if incoming['clear_secret']:
                    target['secret'] = ''
            if 'secret' in incoming and str(incoming['secret'] or '').strip():
                target['secret'] = self._text(incoming['secret'], 'Webhook secret', 4096)
            for field in ('group', 'sound'):
                if field in incoming:
                    target[field] = self._text(incoming[field], field, 200)
            if 'level' in incoming and incoming['level'] not in _LEVELS:
                raise ValueError('Bark level 仅支持 timeSensitive/active/passive')
            if 'level' in incoming:
                target['level'] = incoming['level']
            if 'format' in incoming and incoming['format'] not in _FORMATS:
                raise ValueError('Webhook format 仅支持 generic/ntfy/feishu')
            if 'format' in incoming:
                target['format'] = incoming['format']
        self.db.set_setting(_CONFIG_SETTING, config)
        return self.get_public_config()

    def upsert_subscription(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError('订阅必须是对象')
        endpoint = _validate_url(payload.get('endpoint'), https_only=True)
        keys = payload.get('keys')
        if not isinstance(keys, dict):
            raise ValueError('订阅 keys 必须是对象')
        _public_bytes(keys.get('p256dh'))
        if len(_unb64u(keys.get('auth'))) != 16:
            raise ValueError('订阅 auth 必须为 16 字节')
        device_id = str(payload.get('device_id') or '').strip()[:64]
        replace_id = str(payload.get('replace_id') or '').strip()[:64]
        subscriptions = self._subscriptions()
        # 同设备换新订阅地址时清理旧残留，避免同一设备收到多份重复推送。
        if device_id or replace_id:
            subscriptions = [
                s for s in subscriptions
                if not (s.get('endpoint') != endpoint and (
                    (device_id and s.get('device_id') == device_id)
                    or (replace_id and s.get('id') == replace_id)))
            ]
        existing = next((s for s in subscriptions if s.get('endpoint') == endpoint), None)
        label = self._text(payload.get('label') or payload.get('device_label'), '名称', 120)
        now = time.time()
        if existing:
            existing['keys'] = {'p256dh': keys['p256dh'], 'auth': keys['auth']}
            existing['label'] = label
            existing['platform'] = self._text(payload.get('platform'), '平台', 80)
            existing['last_error'] = ''
            existing['fail_count'] = 0
            if device_id:
                existing['device_id'] = device_id
            subscription = existing
        else:
            subscription = {'id': uuid.uuid4().hex, 'endpoint': endpoint,
                            'keys': {'p256dh': keys['p256dh'], 'auth': keys['auth']},
                            'label': label,
                            'platform': self._text(payload.get('platform'), '平台', 80),
                            'created_at': now, 'last_ok_at': None, 'last_error': '', 'fail_count': 0}
            if device_id:
                subscription['device_id'] = device_id
            subscriptions.append(subscription)
        self._save_subscriptions(subscriptions)
        return {'ok': True, 'subscription': self._mask_subscription(subscription),
                'subscriptions': [self._mask_subscription(s) for s in subscriptions]}

    def remove_subscription(self, sub_id: str = '', endpoint: str = '') -> dict:
        sub_id, endpoint = str(sub_id or '').strip(), str(endpoint or '').strip()
        if not sub_id and not endpoint:
            raise ValueError('请提供订阅 ID 或 endpoint')
        if endpoint:
            endpoint = _validate_url(endpoint, https_only=True)
        subscriptions = self._subscriptions()
        kept = [s for s in subscriptions if not ((sub_id and s.get('id') == sub_id) or
                                                 (endpoint and s.get('endpoint') == endpoint))]
        removed = len(subscriptions) - len(kept)
        self._save_subscriptions(kept)
        return {'ok': True, 'removed': removed,
                'subscriptions': [self._mask_subscription(s) for s in kept]}

    @staticmethod
    def _parse_message_id(message_id: Any, tag: str) -> int | None:
        """解析消息编号：优先显式 message_id，其次从通知 tag 的 :msg:<id>: 段提取。"""
        if message_id is not None and not isinstance(message_id, bool):
            try:
                text = str(message_id).strip()
                if text:
                    return int(text)
            except (TypeError, ValueError):
                pass
        matched = re.search(r':msg:(\d+):', str(tag or ''))
        if matched:
            try:
                return int(matched.group(1))
            except (TypeError, ValueError):
                return None
        return None

    def _question_viewed_state(self, target_id: str, question_id: str = '', tag: str = '') -> bool:
        """读取提问查看水位；仅当前提问的 viewed 为真时才视为已查看。"""
        stored = None
        try:
            row = self.db.get_thread_reminder(target_id)
            if isinstance(row, dict):
                stored = row.get('last_question_notified_key')
        except Exception:
            stored = None
        if not isinstance(stored, str) or not stored:
            return False
        try:
            parsed = json.loads(stored)
        except (TypeError, ValueError):
            return False
        if not isinstance(parsed, dict) or not bool(parsed.get('viewed')):
            return False
        stored_qid = str(parsed.get('question_id') or '')
        if question_id:
            return not stored_qid or stored_qid == str(question_id)
        if stored_qid and stored_qid not in str(tag or ''):
            return False
        return True

    def should_display_notification(self, *, scope: str = 'cloud', target_id: str = '',
                                    tag: str = '', message_id: Any = None,
                                    event_type: str = '', status: str = '',
                                    dedup_token: str = '', question_id: str = '',
                                    has_pending_question: bool | None = None) -> dict:
        """判断某条通知在当前已读/确认状态下是否仍需展示，并返回未读会话角标数。"""
        try:
            unread = sum(1 for t in self.db.list_threads(limit=1000000)
                         if int(t.get('unread_done') or 0) > 0)
        except Exception:
            unread = 0
        if scope != 'cloud' or not target_id:
            return {'ok': True, 'display': True, 'reason': 'non_cloud_or_test', 'badge': unread}
        get_thread = getattr(self.db, 'get_thread', None)
        if not callable(get_thread):
            return {'ok': True, 'display': True, 'reason': 'unknown_thread', 'badge': unread}
        try:
            thread = get_thread(target_id)
        except Exception:
            thread = None
        if thread is None:
            return {'ok': True, 'display': True, 'reason': 'unknown_thread', 'badge': unread}
        if bool(thread.get('archived')):
            return {'ok': True, 'display': False, 'reason': 'archived', 'badge': unread}
        mid_int = self._parse_message_id(message_id, tag)
        try:
            acks = self.db.get_setting('inbox_acks') or {}
        except Exception:
            acks = {}
        if isinstance(acks, dict) and target_id in acks:
            ack = acks[target_id]
            ack_raw = ack.get('mid') if isinstance(ack, dict) else ack
            try:
                ack_mid = None if isinstance(ack_raw, bool) else int(str(ack_raw).strip())
            except (TypeError, ValueError):
                ack_mid = None
            if mid_int is not None and ack_mid == mid_int:
                return {'ok': True, 'display': False, 'reason': 'acked', 'badge': unread}
        last_msg_id = thread.get('last_msg_id')
        if mid_int is not None and last_msg_id is not None:
            try:
                if int(last_msg_id) > mid_int:
                    return {'ok': True, 'display': False, 'reason': 'superseded', 'badge': unread}
            except (TypeError, ValueError):
                pass
        tag_text = str(tag or '')
        token_text = str(dedup_token or '')
        type_text = str(event_type or '')
        status_text = str(status or '')
        # 提问类通知（待回答催办、运行中实时提问）：只按 viewed 水位判断，不依赖未落库字段。
        is_question_notice = (
            type_text == 'question_remind'
            or status_text == 'awaiting_input'
            or ':remind:q:' in tag_text
            or token_text.startswith('remind:q:')
            # 实时提问推送使用 question:<id> 令牌，仅凭 tag 查询时也需识别为提问类。
            or ':question:' in tag_text
            or token_text.startswith('question:'))
        if is_question_notice:
            if self._question_viewed_state(target_id, str(question_id or ''), tag_text):
                return {'ok': True, 'display': False, 'reason': 'already_read', 'badge': unread}
            if has_pending_question is False:
                return {'ok': True, 'display': False, 'reason': 'already_read', 'badge': unread}
            return {'ok': True, 'display': True, 'reason': 'unread', 'badge': unread}
        # 运行中长任务提醒与轮末完成通知不同，不能因 unread_done=0 被当作已读跳过。
        is_running_remind = (
            status_text == 'running'
            or token_text.startswith('remind:long:')
            or ':remind:long:' in tag_text
            or bool(thread.get('running')))
        if is_running_remind:
            return {'ok': True, 'display': True, 'reason': 'unread', 'badge': unread}
        try:
            unread_done = int(thread.get('unread_done') or 0)
        except (TypeError, ValueError):
            unread_done = 0
        if unread_done == 0:
            try:
                manual = self.db.get_setting('inbox_manual_confirms') or {}
            except Exception:
                manual = {}
            manual_pending = isinstance(manual, dict) and target_id in manual
            if not manual_pending:
                return {'ok': True, 'display': False, 'reason': 'already_read', 'badge': unread}
        return {'ok': True, 'display': True, 'reason': 'unread', 'badge': unread}

    def _has_channel(self, config: dict) -> bool:
        return bool((config['web_push_enabled'] and self._subscriptions()) or
                    (config['bark']['enabled'] and config['bark']['url']) or
                    (config['webhook']['enabled'] and config['webhook']['url']) or
                    (self.im_hub is not None and self.im_hub.has_enabled_push_channel()))

    def _is_duplicate(self, key: tuple) -> bool:
        now = time.monotonic()
        while self._dedup and (now - next(iter(self._dedup.values())) > _DEDUP_TTL or
                               len(self._dedup) > _DEDUP_CAPACITY):
            self._dedup.popitem(last=False)
        previous = self._dedup.get(key)
        if previous is not None and now - previous <= _DEDUP_TTL:
            self._dedup.move_to_end(key)
            return True
        self._dedup[key] = now
        self._dedup.move_to_end(key)
        return False

    @staticmethod
    def _event_fields(event_type, scope, target_id, title, body, status, duration_ms, dedup_token,
                      structured_fields: dict | None = None):
        if event_type not in _EVENT_TYPES:
            raise ValueError('不支持的事件类型')
        for value, name in ((scope, 'scope'), (title, '标题'), (body, '内容')):
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f'{name} 不能为空')
        if not isinstance(target_id, (str, int)):
            raise ValueError('目标 ID 不合法')
        try:
            duration_ms = int(duration_ms or 0)
        except (TypeError, ValueError) as exc:
            raise ValueError('耗时必须是整数') from exc
        if duration_ms < 0:
            raise ValueError('耗时不能为负数')
        event = {'event_type': event_type, 'scope': str(scope), 'id': str(target_id),
                 'target_id': str(target_id), 'title': title, 'body': body,
                 'status': str(status or ''), 'duration_ms': duration_ms,
                 'dedup_token': str(dedup_token or '')}
        # 结构化字段原样透传；仅省略 None，False/0/空列表等均有语义。
        if isinstance(structured_fields, dict):
            event.update({key: copy.deepcopy(value) for key, value in structured_fields.items()
                          if key not in ('id', 'event_type', 'scope', 'target_id', 'title', 'body',
                                         'status', 'duration_ms', 'dedup_token') and value is not None})
        return event

    def notify_task_event(self, *, event_type, scope, target_id, title, body,
                          status='', duration_ms=0, dedup_token='',
                          _on_delivered=None, **structured_fields) -> bool:
        event = self._event_fields(event_type, scope, target_id, title, body, status,
                                   duration_ms, dedup_token, structured_fields)
        config = self._config()
        if not config['events'].get(event_type) or not self._has_channel(config):
            return False
        key = (event['scope'], event['target_id'], event['dedup_token'])
        if self._is_duplicate(key):
            return False
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return False
        if loop.is_closed():
            return False
        task = loop.create_task(self.dispatch_task_event(**{k: v for k, v in event.items() if k != 'id'}),
                                name='push-hub-dispatch')
        self._pending_tasks.add(task)
        def _delivered(task):
            self._pending_tasks.discard(task)
            if callable(_on_delivered) and not task.cancelled() and task.exception() is None:
                try:
                    _on_delivered(bool(task.result()))
                except Exception:
                    logging.exception('任务事件投递完成回调异常')

        task.add_done_callback(_delivered)
        return True

    async def dispatch_task_event(self, *, event_type, scope, target_id, title, body,
                                  status='', duration_ms=0, dedup_token='',
                                  **structured_fields) -> bool:
        event = self._event_fields(event_type, scope, target_id, title, body, status,
                                   duration_ms, dedup_token, structured_fields)
        config = self._config()
        if not config['events'].get(event_type) or not self._has_channel(config):
            return False
        results = []
        if config['web_push_enabled'] and self._subscriptions():
            results.extend(await self._deliver_web_push(event, config))
        if config['bark']['enabled'] and config['bark']['url']:
            results.append(await self._deliver_bark(event, config))
        if config['webhook']['enabled'] and config['webhook']['url']:
            results.append(await self._deliver_webhook(event, config))
        if self.im_hub is not None and self.im_hub.has_enabled_push_channel():
            try:
                results.extend(await self.im_hub.deliver_push_event(
                    event, self.get_public_base_url()))
            except Exception:
                # IM 通道故障不得回滚或掩盖其它通道的投递结果。
                logging.exception('IM 通道任务事件投递异常')
        return bool(results) and all(result['ok'] for result in results)

    @staticmethod
    def _jump_url(config: dict, scope: str, target_id: str) -> str:
        if scope == 'cloud' and target_id:
            return config['public_base_url'] + '/#thread=' + target_id
        return config['public_base_url'] + '/'

    @staticmethod
    def _safe_error(exc: Exception) -> str:
        if isinstance(exc, httpx.HTTPStatusError):
            return f'投递失败（HTTP {exc.response.status_code}）'
        if isinstance(exc, httpx.TimeoutException):
            return '投递超时'
        if isinstance(exc, httpx.RequestError):
            return '投递网络请求失败'
        return '投递失败（内部错误）'

    async def _post(self, url: str, **kwargs) -> httpx.Response:
        # 禁止跟随重定向，避免 Bark key 或 Webhook secret 被转发至其他主机。
        kwargs.setdefault('follow_redirects', False)
        async with self._http_client_factory() as client:
            response = await client.post(url, **kwargs)
        try:
            response.raise_for_status()
        except httpx.HTTPStatusError:
            raise
        return response

    async def _deliver_web_push(self, event: dict, config: dict, subscriptions: list[dict] | None = None) -> list[dict]:
        subscriptions = self._subscriptions() if subscriptions is None else subscriptions
        try:
            unread = sum(1 for t in self.db.list_threads(limit=1000000) if int(t.get('unread_done') or 0) > 0)
        except Exception:
            unread = 0
        tag = f"tailai:{event['scope']}:{event['target_id']}:{event['dedup_token']}"
        # 测试推送保持既有 payload 结构；真实业务推送先校验是否已被其他设备读掉或确认。
        is_test_push = event.get('event_type') == 'test' or not event.get('target_id')
        if (not is_test_push and event.get('scope') == 'cloud'
                and event.get('event_type') in ('done', 'needs_confirm', 'error', 'remind', 'question_remind')):
            check = self.should_display_notification(
                scope='cloud', target_id=str(event.get('target_id') or ''),
                tag=tag, message_id=event.get('message_id'),
                event_type=str(event.get('event_type') or ''),
                status=str(event.get('status') or ''),
                dedup_token=str(event.get('dedup_token') or ''),
                question_id=str(event.get('question_id') or ''))
            if not check.get('display'):
                return []
        keys = self.ensure_vapid_keys()
        stored_keys = self.db.get_setting(_KEYS_SETTING)
        results = []
        data = {'scope': event['scope'], 'id': event['target_id'],
                'url': ('/#thread=' + event['target_id']
                        if event['scope'] == 'cloud' and event['target_id'] else '/')}
        if not is_test_push:
            data['tag'] = tag
            if event.get('message_id') is not None:
                data['mid'] = event['message_id']
        payload = {'title': event['title'], 'body': event['body'], 'tag': tag,
                   'icon': '/static/apple-touch-icon.png', 'badge': unread,
                   'data': data}
        if not is_test_push:
            # 真实业务推送携带发送时刻，供前端区分实时新鲜推送与离线积压旧推送。
            payload['sent_at'] = time.time()
        body = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        for sub in subscriptions:
            result = {'channel': 'web_push', 'subscription_id': sub['id'], 'ok': False}
            try:
                encrypted = encrypt_webpush_payload(body, sub['keys']['p256dh'], sub['keys']['auth'])
                headers = build_vapid_headers(sub['endpoint'], stored_keys['private_pem'],
                                              stored_keys['public_key'], stored_keys.get('subject') or keys['subject'])
                headers.update({'Urgency': 'high', 'Content-Type': 'application/octet-stream',
                                'Content-Encoding': 'aes128gcm'})
                response = await self._post(sub['endpoint'], content=encrypted, headers=headers, timeout=15.0)
                if response.status_code in (404, 410):
                    self.remove_subscription(sub_id=sub['id'])
                    result.update(removed=True, error='订阅已失效并已自动清理，请重新开启')
                else:
                    self._update_subscription_result(sub['id'], True)
                    result['ok'] = True
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code in (404, 410):
                    self.remove_subscription(sub_id=sub['id'])
                    result.update(removed=True, error='订阅已失效并已自动清理，请重新开启')
                else:
                    error = self._safe_error(exc)
                    self._update_subscription_result(sub['id'], False, error)
                    result['error'] = error
            except Exception as exc:
                error = self._safe_error(exc)
                self._update_subscription_result(sub['id'], False, error)
                result['error'] = error
            results.append(result)
        return results

    def _update_subscription_result(self, sub_id: str, ok: bool, error: str = '') -> None:
        subscriptions = self._subscriptions()
        for sub in subscriptions:
            if sub.get('id') == sub_id:
                sub['last_ok_at'] = time.time() if ok else sub.get('last_ok_at')
                sub['last_error'] = '' if ok else error
                sub['fail_count'] = 0 if ok else int(sub.get('fail_count') or 0) + 1
                self._save_subscriptions(subscriptions)
                return

    async def _deliver_bark(self, event: dict, config: dict) -> dict:
        settings = config['bark']
        result = {'channel': 'bark', 'ok': False}
        try:
            url = settings['url'].rstrip('/')
            payload = {'title': event['title'], 'body': event['body'], 'group': settings['group'],
                       'level': settings['level'], 'url': self._jump_url(config, event['scope'], event['target_id']),
                       'icon': config['public_base_url'] + '/static/apple-touch-icon.png', 'isArchive': 1}
            if settings['sound']:
                payload['sound'] = settings['sound']
            await self._post(url, json=payload, timeout=15.0)
            result['ok'] = True
        except Exception as exc:
            result['error'] = self._safe_error(exc)
        return result

    async def _deliver_webhook(self, event: dict, config: dict) -> dict:
        settings = config['webhook']
        result = {'channel': 'webhook', 'ok': False}
        try:
            headers = {}
            payload = dict(event, timestamp=time.time(),
                          jump_url=self._jump_url(config, event['scope'], event['target_id']))
            fmt = settings['format']
            if fmt == 'generic':
                headers['Content-Type'] = 'application/json'
                if settings['secret']:
                    headers['X-TailAI-Webhook-Secret'] = settings['secret']
                await self._post(settings['url'], json=payload, headers=headers, timeout=15.0)
            elif fmt == 'ntfy':
                title = event['title'] if event['title'].isascii() else Header(event['title'], 'utf-8').encode()
                headers.update({'Title': title, 'Click': self._jump_url(config, event['scope'], event['target_id']),
                                'Tags': ','.join(t for t in ('crewdeck', event['event_type']) if t)})
                if settings['secret']:
                    headers['Authorization'] = 'Bearer ' + settings['secret']
                await self._post(settings['url'], content=event['body'].encode('utf-8'),
                                 headers=headers, timeout=15.0)
            else:
                text = f"{event['title']}\n{event['body']}\n{self._jump_url(config, event['scope'], event['target_id'])}"
                if settings['secret']:
                    headers['X-TailAI-Webhook-Secret'] = settings['secret']
                await self._post(settings['url'], json={'msg_type': 'text',
                                 'content': {'text': text}}, headers=headers, timeout=15.0)
            result['ok'] = True
        except Exception as exc:
            result['error'] = self._safe_error(exc)
        return result

    async def send_test(self, *, channel: str = 'all', subscription_id: str = '') -> dict:
        if channel not in ('all', 'web_push', 'bark', 'webhook', 'im', 'wechat', 'feishu', 'telegram'):
            raise ValueError('不支持的测试通道')
        if channel in ('im', 'wechat', 'feishu', 'telegram'):
            if self.im_hub is None:
                return {'ok': False, 'results': [{'channel': channel, 'ok': False,
                                                  'error': 'IM 通道服务尚未配置'}]}
            return await self.im_hub.send_test('all' if channel == 'im' else channel)
        config = self._config()
        event = self._event_fields('done', 'test', '', '推送测试', '这是一条 CrewDeck 推送测试消息。', '', 0, '')
        results = []
        if channel in ('all', 'web_push'):
            subscriptions = self._subscriptions()
            if subscription_id:
                subscriptions = [s for s in subscriptions if s.get('id') == subscription_id]
                if not subscriptions:
                    raise ValueError('订阅不存在')
            if subscriptions:
                results.extend(await self._deliver_web_push(event, config, subscriptions))
            else:
                results.append({'channel': 'web_push', 'ok': False, 'error': '没有可用订阅'})
        if channel in ('all', 'bark'):
            if config['bark']['url']:
                results.append(await self._deliver_bark(event, config))
            elif channel == 'bark':
                results.append({'channel': 'bark', 'ok': False, 'error': 'Bark 尚未配置'})
        if channel in ('all', 'webhook'):
            if config['webhook']['url']:
                results.append(await self._deliver_webhook(event, config))
            elif channel == 'webhook':
                results.append({'channel': 'webhook', 'ok': False, 'error': 'Webhook 尚未配置'})
        if channel == 'all' and self.im_hub is not None and self.im_hub.has_enabled_push_channel():
            results.extend(await self.im_hub.deliver_push_event(
                event, self.get_public_base_url()))
        return {'ok': bool(results) and all(r['ok'] for r in results), 'results': results}

    async def stop(self) -> None:
        """取消并等待全部后台投递任务，重复调用保持安全。"""
        tasks = [task for task in self._pending_tasks if not task.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._pending_tasks.clear()
