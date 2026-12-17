"""IM 多实例通道调度核心：配置、配对、会话归属、命令与统一推送。

配置以 instances 为唯一事实来源，channels 仅保留旧版 API 视图。所有跨槽共享
状态均持久化到 settings；领导租约、配置版本、扫码与去重均使用原子读改写。
"""
from __future__ import annotations

import asyncio
import copy
import functools
import inspect
import json
import logging
import os
import re
import secrets
import time
from collections import OrderedDict
from typing import Any
from urllib.parse import quote

from .config import DEFAULT_WORKSPACES, ENGINE_SPECS, HUB_INSTANCE_ID, HUB_SLOT, merge_workspaces
from .im_protocols import (IMProtocolError, InboundIMMessage, chunk_text,
                           format_markdown_for_im, mask_secret, parse_im_command,
                           validate_http_url)

logger = logging.getLogger(__name__)
_CHANNELS = ('wechat', 'feishu', 'telegram')
_CONFIG_KEY = 'im_channels_config'
_STATE_KEY = 'im_channels_state'
_LEASE_KEY = 'im_channels_leader_lease'
_QR_KEY = 'im_channels_qr_sessions'
_LEASE_TTL = 25.0
_CONTEXT_TTL = 24 * 3600.0
_PUBLIC_BASE = (os.environ.get('HUB_PUBLIC_BASE_URL') or 'http://127.0.0.1:18880').rstrip('/')
_COMMANDS = {'help', 'new', 'threads', 'use', 'link', 'unlink', 'status', 'engine',
             'model', 'effort', 'mode', 'workspace', 'queue', 'resume', 'clear',
             'stop', 'approve', 'reject', 'pair'}


def _defaults() -> dict:
    return {'engine': 'auto', 'model': '', 'effort': '', 'workspace_dir': '',
            'permission_mode': 'auto'}


def _route_defaults() -> dict:
    return dict(_defaults(), account_mode='auto', account='', preferred_exit='auto',
                subagent_override={})


def _channel_defaults() -> dict:
    return {
        'wechat': {'enabled': False, 'push_enabled': True, 'chat_enabled': True,
                   'push_scope': 'all', 'base_url': 'https://ilinkai.weixin.qq.com',
                   'token': '', 'ilink_bot_id': '', 'ilink_user_id': '',
                   'allow_users': [], 'push_target': '', 'route_defaults': _route_defaults()},
        'feishu': {'enabled': False, 'push_enabled': True, 'chat_enabled': True,
                   'push_scope': 'all', 'domain': 'feishu', 'app_id': '',
                   'app_secret': '', 'bot_name': '', 'allow_users': [],
                   'push_target': '', 'push_target_type': 'open_id',
                   'route_defaults': _route_defaults()},
        'telegram': {'enabled': False, 'push_enabled': True, 'chat_enabled': True,
                     'push_scope': 'all', 'bot_token': '', 'bot_username': '',
                     'proxy_url': '', 'allow_users': [], 'push_target': '',
                     'route_defaults': _route_defaults()},
    }


def _instance(channel: str, name: str, instance_id: str, saved: dict | None = None) -> dict:
    item = _channel_defaults()[channel]
    item.update(id=instance_id, type=channel, name=name)
    if isinstance(saved, dict):
        item.update(copy.deepcopy(saved))
    item['id'], item['type'] = instance_id, channel
    item.setdefault('name', name)
    item.setdefault('route_defaults', _route_defaults())
    if isinstance(item['route_defaults'], dict):
        route = _route_defaults()
        route.update({k: copy.deepcopy(v) for k, v in item['route_defaults'].items()
                      if k in route})
        item['route_defaults'] = route
    return item


def _runtime() -> dict:
    return {'status': 'stopped', 'connected': False, 'last_ok_at': 0.0,
            'last_error_at': 0.0, 'last_error': '', 'inbound_count': 0,
            'outbound_count': 0, 'rejected_count': 0, 'started_at': 0.0}


def _safe_float(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError, OverflowError):
        return default


def _thread_label(thread: dict | None) -> str:
    thread = thread or {}
    return f'《{str(thread.get("title") or "未命名").strip()[:80]}》(#{str(thread.get("id") or "")[:12]})'


def render_question_for_im(payload: dict, thread_title: str = '', thread_id: str = '',
                           base_url: str = _PUBLIC_BASE) -> str:
    """完整渲染主线程/子代理统一提问，IM 与网页推送共用。"""
    if not isinstance(payload, dict):
        payload = {}
    if payload.get('question') and not payload.get('questions'):
        payload = dict(payload, questions=[payload['question']])
    questions = payload.get('questions') if isinstance(payload.get('questions'), list) else []
    if not questions and payload.get('question'):
        questions = [payload]
    label = _thread_label({'title': thread_title, 'id': thread_id})
    lines = [f'❓ {label}｜需要你的回答']
    title = str(payload.get('title') or '').strip()
    message = str(payload.get('message') or '').strip()
    if title:
        lines.append(title)
    if message and message != title:
        lines.append(message)
    for index, raw in enumerate(questions, 1):
        if not isinstance(raw, dict):
            continue
        question = str(raw.get('question') or raw.get('title') or raw.get('label') or f'问题 {index}').strip()
        header = str(raw.get('header') or '').strip()
        lines.append('')
        lines.append(f'{index}. {question}' + (f'（{header}）' if header else ''))
        options = raw.get('options') if isinstance(raw.get('options'), list) else []
        for option_index, option in enumerate(options, 1):
            if isinstance(option, dict):
                option_label = option.get('label') or option.get('title') or option.get('value')
                option_id = option.get('value', option.get('id', option_label))
                description = str(option.get('description') or '').strip()
                suffix = f' — {description}' if description else ''
                recommended = '（推荐）' if option.get('recommended') else ''
                lines.append(f'  {option_index}. {option_label} [{option_id}]{recommended}{suffix}')
            else:
                lines.append(f'  {option_index}. {option}')
        multi = bool(raw.get('multi_select'))
        kind = str(raw.get('input_kind') or '').lower()
        lines.append('  ' + ('【多选】可用逗号分隔，如 1,3；' if multi else '【单选】') +
                     ('也可直接输入自定义文字。' if raw.get('allow_other') or kind not in ('select', 'single_select') else ''))
    lines.append('')
    lines.append('请直接回复：数字、选项文字或多题逐行回答；跨会话请用「#短ID 答案」。')
    if thread_id:
        base = str(base_url or _PUBLIC_BASE).rstrip('/')
        lines.append(f'直达：{base}/#thread={quote(str(thread_id))}')
    return '\n'.join(lines)


def _merge_dict(base: dict, patch: dict) -> dict:
    result = copy.deepcopy(base)
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _merge_dict(result[key], value)
        else:
            result[key] = copy.deepcopy(value)
    return result


class IMChannelManager:
    """任意数量 IM 实例共享一个单主调度器，凭据、游标与路由彼此隔离。"""

    def __init__(self, db, runner, *, telegram_adapter=None, wechat_adapter=None,
                 feishu_adapter=None, ws_runner_factory=None, action_gate=None,
                 push_hub=None):
        self.db, self.runner = db, runner
        self.action_gate, self.push_hub = action_gate, push_hub
        self._gate_fallback = None
        from .im_protocols import FeishuAdapter, TelegramAdapter, WeChatILinkAdapter
        self.adapters = {'telegram': telegram_adapter or TelegramAdapter(),
                         'wechat': wechat_adapter or WeChatILinkAdapter(),
                         'feishu': feishu_adapter or FeishuAdapter()}
        self.ws_runner_factory = ws_runner_factory or __import__(
            'modules.im_protocols', fromlist=['FeishuWSRunner']).FeishuWSRunner
        self._config_updated_at = 0.0
        self._state_updated_at = 0.0
        self._config = self._merge(self.db.get_setting(_CONFIG_KEY, {}))
        self._state = self._merge_state(self.db.get_setting(_STATE_KEY, {}))
        # 部分旧版本把游标/令牌放在配置键中，按默认实例一次性迁移。
        legacy = self.db.get_setting(_CONFIG_KEY, {})
        if isinstance(legacy, dict):
            if 'telegram_offset' in legacy:
                cursors = self._state.setdefault('telegram_offset', {})
                if not cursors.get('telegram-default'):
                    cursors['telegram-default'] = legacy.get('telegram_offset') or 0
            if 'wechat_buf' in legacy:
                cursors = self._state.setdefault('wechat_buf', {})
                if not cursors.get('wechat-default'):
                    cursors['wechat-default'] = str(legacy.get('wechat_buf') or '')
            if legacy.get('wechat_context_token'):
                tokens = self._state.setdefault('context_tokens', {}).setdefault('wechat-default', {})
                if not (tokens.get('') or {}).get('token'):
                    tokens[''] = {
                        'token': str(legacy['wechat_context_token']),
                        'updated_at': _safe_float(legacy.get('wechat_context_token_updated_at')),
                        'expired': bool(legacy.get('wechat_context_token_expired')),
                    }
        for cfg in self._config['instances']:
            self._state['runtime'].setdefault(cfg['id'], _runtime())
            if cfg['type'] == 'wechat':
                self._state.setdefault('context_tokens', {}).setdefault(cfg['id'], {})
        self._stopped = False
        self._supervisor: asyncio.Task | None = None
        self._workers: dict[str, asyncio.Task] = {}
        self._worker_fingerprints: dict[str, tuple] = {}
        self._reconcile_tasks: set[asyncio.Task] = set()
        self._question_tasks: dict[str, asyncio.Task] = {}
        self._ws_runners: dict[str, Any] = {}
        self._leader = False
        self._last_lease = 0.0
        self._seen: OrderedDict[tuple[str, str, str, str], None] = OrderedDict()
        saved_seen = self._state.get('seen_messages') or []
        for encoded in saved_seen if isinstance(saved_seen, list) else []:
            try:
                key = tuple(json.loads(encoded)) if isinstance(encoded, str) else tuple(encoded)
                if len(key) == 4:
                    self._seen[tuple(str(part) for part in key)] = None
            except (ValueError, TypeError):
                continue
        self._qr_sessions: dict[str, dict] = {}
        # 记录状态删除条件，防止原子合并时把已消费配对码/已回答提问从旧快照复活。
        self._state_tombstones: dict[tuple[str, str], Any] = {}
        self._load_qr_sessions()
        self._save_config()
        self._save_state()

    # ------------------------------------------------------------------
    # 配置与共享状态
    # ------------------------------------------------------------------
    @staticmethod
    def _merge(saved: Any) -> dict:
        saved = saved if isinstance(saved, dict) else {}
        config = {'defaults': _defaults(), 'instances': [], 'channels': {},
                  'config_version': max(0, int(saved.get('config_version') or 0)),
                  'default_workspace': str(saved.get('default_workspace') or '')}
        if isinstance(saved.get('defaults'), dict):
            config['defaults'].update(copy.deepcopy(saved['defaults']))
        raw_instances = saved.get('instances')
        if not isinstance(raw_instances, list):
            channels = saved.get('channels') if isinstance(saved.get('channels'), dict) else {}
            raw_instances = [_instance(name, name, f'{name}-default', channels.get(name))
                             for name in _CHANNELS]
        used: set[str] = set()
        for index, raw in enumerate(raw_instances):
            if not isinstance(raw, dict) or raw.get('type') not in _CHANNELS:
                continue
            name = raw['type']
            instance_id = str(raw.get('id') or f'{name}-{index + 1}')
            if instance_id in used:
                raise ValueError(f'IM 实例 ID 重复：{instance_id}')
            used.add(instance_id)
            config['instances'].append(_instance(name, str(raw.get('name') or f'{name} {index + 1}'),
                                                 instance_id, raw))
        IMChannelManager._sync_channels(config)
        return config

    @staticmethod
    def _sync_channels(config: dict) -> None:
        # 兼容层始终优先固定 default ID；default 被删除后才回退同类型首个实例。
        channels = _channel_defaults()
        for name in _CHANNELS:
            candidates = [item for item in config.get('instances', []) if item.get('type') == name]
            primary = next((item for item in candidates if item.get('id') == f'{name}-default'), None)
            if primary is None and candidates:
                primary = candidates[0]
            if primary is not None:
                channels[name] = primary
        config['channels'] = channels

    @staticmethod
    def _merge_state(saved: Any) -> dict:
        # 使用独立默认模板，避免历史字段类型异常时递归重建或污染默认值。
        defaults = {'active_threads': {}, 'telegram_offset': {}, 'wechat_buf': {},
                    'wechat_context_token': '', 'wechat_context_token_updated_at': 0.0,
                    'wechat_context_token_expired': False, 'context_tokens': {},
                    'pairing': {'code': '', 'channel': 'any', 'instance_id': '', 'expires_at': 0.0},
                    'pairings': {}, 'runtime': {}, 'seen_messages': [], 'push_messages': {},
                    'recent_push': {}, 'pending_questions': {}, 'route_overrides': {},
                    'last_new_at': {}, 'rejection_notices': {}}
        state = copy.deepcopy(defaults)
        saved = saved if isinstance(saved, dict) else {}
        state.update(copy.deepcopy(saved))
        # 已知字段只按默认模板校验，未知字段原样保留。
        for key, default_value in defaults.items():
            if not isinstance(state[key], type(default_value)):
                state[key] = copy.deepcopy(default_value)
        # 平滑迁移旧版全局游标、令牌、配对与运行状态到默认实例。
        for name in _CHANNELS:
            iid = f'{name}-default'
            state['runtime'].setdefault(iid, _runtime())
            old_runtime = saved.get('runtime', {})
            if isinstance(old_runtime, dict) and isinstance(old_runtime.get(name), dict):
                state['runtime'][iid] = _merge_dict(_runtime(), old_runtime[name])
            if name == 'telegram':
                offsets = {key: value for key, value in state['telegram_offset'].items()
                           if isinstance(value, int) and not isinstance(value, bool)}
                old_offset = saved.get('telegram_offset')
                if isinstance(old_offset, dict):
                    # 新版空游标字典仍保留默认实例零值，兼容既有轮询语义。
                    offsets.setdefault(iid, 0)
                elif isinstance(old_offset, int) and not isinstance(old_offset, bool):
                    offsets.setdefault(iid, old_offset)
                state['telegram_offset'] = offsets
            if name == 'wechat':
                buffers = dict(state['wechat_buf'])
                old_buffer = saved.get('wechat_buf')
                if isinstance(old_buffer, str):
                    buffers.setdefault(iid, old_buffer)
                state['wechat_buf'] = buffers
                token = str(saved.get('wechat_context_token') or '')
                if token:
                    # 旧版令牌写入前同时保证外层与默认实例容器均为字典。
                    if not isinstance(state['context_tokens'], dict):
                        state['context_tokens'] = {}
                    if not isinstance(state['context_tokens'].get(iid), dict):
                        state['context_tokens'][iid] = {}
                    state['context_tokens'][iid][''] = {
                        'token': token,
                        'updated_at': _safe_float(saved.get('wechat_context_token_updated_at')),
                        'expired': bool(saved.get('wechat_context_token_expired')),
                    }
        old_active = saved.get('active_threads')
        if isinstance(old_active, dict):
            for peer, tid in old_active.items():
                state['active_threads'].setdefault(peer, tid)
        return state

    def _save_config(self, expected_version: int | None = None) -> None:
        def mutate(old):
            old_version = int((old or {}).get('config_version') or 0) if isinstance(old, dict) else 0
            if expected_version is not None and old_version != expected_version:
                raise ValueError(f'IM 配置版本冲突（当前 {old_version}），请刷新后重试')
            value = copy.deepcopy(self._config)
            value['config_version'] = old_version + 1
            return value
        atomic = getattr(self.db, 'update_setting_atomic', None)
        if callable(atomic):
            value, updated = atomic(_CONFIG_KEY, mutate, {})
            self._config = self._merge(value)
            self._config_updated_at = updated
        else:
            self._config['config_version'] += 1
            self.db.set_setting(_CONFIG_KEY, self._config)

    def _pop_state(self, section: str, key: str) -> Any:
        mapping = self._state.setdefault(section, {})
        if not isinstance(mapping, dict):
            return None
        if key in mapping:
            self._state_tombstones[(section, str(key))] = copy.deepcopy(mapping[key])
        return mapping.pop(key, None)

    def _save_state(self) -> None:
        self._state['seen_messages'] = list(self._seen.keys())[-512:]
        atomic = getattr(self.db, 'update_setting_atomic', None)
        if callable(atomic):
            # 与内存快照合并，保留另一槽刚写入且本槽未涉及的设置键。
            def mutate(old):
                base = self._merge_state(old if isinstance(old, dict) else {})
                merged = _merge_dict(base, self._state)
                for (section, key), previous in self._state_tombstones.items():
                    target = merged.setdefault(section, {})
                    if isinstance(target, dict) and target.get(key) == previous:
                        target.pop(key, None)
                return merged
            value, updated = atomic(_STATE_KEY, mutate, {})
            self._state = self._merge_state(value)
            self._state_tombstones.clear()
            self._state_updated_at = updated
        else:
            self.db.set_setting(_STATE_KEY, self._state)
            self._state_tombstones.clear()

    def _load_qr_sessions(self) -> None:
        saved = self.db.get_setting(_QR_KEY, {})
        if isinstance(saved, dict):
            self._qr_sessions = {str(k): v for k, v in saved.items() if isinstance(v, dict)}

    def _save_qr_sessions(self) -> None:
        self._clean_qr()
        atomic = getattr(self.db, 'update_setting_atomic', None)
        if callable(atomic):
            def mutate(old):
                merged = dict(old) if isinstance(old, dict) else {}
                for qr_id in self._qr_sessions:
                    if qr_id in merged:
                        merged.pop(qr_id, None)
                merged.update(copy.deepcopy(self._qr_sessions))
                return merged
            self._qr_sessions, _ = atomic(_QR_KEY, mutate, {})
        else:
            self.db.set_setting(_QR_KEY, self._qr_sessions)

    def _reload_external_config(self) -> bool:
        getter = getattr(self.db, 'get_setting_with_meta', None)
        if not callable(getter):
            return False
        saved, updated = getter(_CONFIG_KEY, {})
        if updated <= self._config_updated_at:
            return False
        self._config = self._merge(saved)
        self._config_updated_at = updated
        return True

    def _workspaces(self) -> list[dict]:
        custom = self.db.get_setting('custom_workspaces')
        try:
            return merge_workspaces(custom if isinstance(custom, list) else None)
        except ValueError:
            return [dict(ws) for ws in DEFAULT_WORKSPACES]

    def _workspace(self, requested: str = '') -> str:
        paths = [str(item.get('path') or '') for item in self._workspaces()]
        return requested if requested in paths else (paths[0] if paths else str(DEFAULT_WORKSPACES[0]['path']))

    def _primary(self, name: str) -> dict:
        return self._config['channels'][name]

    def _instance_by_id(self, instance_id: str) -> dict | None:
        return next((i for i in self._config['instances'] if i['id'] == instance_id), None)

    def _resolve_instance(self, msg: InboundIMMessage) -> dict:
        if msg.instance_id:
            found = self._instance_by_id(msg.instance_id)
            if found is None or found['type'] != msg.channel:
                raise ValueError('入站消息实例不存在或通道不匹配')
            cfg = found
        else:
            cfg = self._primary(msg.channel)
        if cfg['type'] == 'wechat':
            self._state.setdefault('context_tokens', {}).setdefault(cfg['id'], {})
        return cfg

    def _runtime_for(self, instance_id: str) -> dict:
        return self._state['runtime'].setdefault(instance_id, _runtime())

    def _configured(self, name: str, cfg: dict | None = None) -> bool:
        cfg = cfg or self._primary(name)
        name = cfg.get('type', name)
        if name == 'wechat':
            return bool(cfg.get('token') and cfg.get('ilink_bot_id') and cfg.get('ilink_user_id'))
        if name == 'feishu':
            return bool(cfg.get('app_id') and cfg.get('app_secret'))
        return bool(cfg.get('bot_token'))

    @staticmethod
    def _text(value: Any, label: str, limit: int = 2048, required: bool = False) -> str:
        if not isinstance(value, str):
            raise ValueError(f'{label}必须是字符串')
        value = value.strip()
        if required and not value:
            raise ValueError(f'{label}不能为空')
        if len(value) > limit or any(ord(c) < 32 for c in value):
            raise ValueError(f'{label}含有非法字符或长度超限')
        return value

    def _validate_route(self, target: dict, patch: dict) -> None:
        for key in ('model', 'effort', 'account', 'preferred_exit'):
            if key in patch:
                target[key] = self._text(patch[key], key, 300)
        for key, choices in (('engine', set(ENGINE_SPECS) | {'auto'}),
                             ('permission_mode', {'auto', 'plan', 'delegate'}),
                             ('account_mode', {'auto', 'fixed'})):
            if key in patch:
                value = self._text(patch[key], key, 80, required=True)
                if value not in choices:
                    raise ValueError(f'{key} 不在允许的枚举范围内')
                target[key] = value
        if 'workspace_dir' in patch:
            value = self._text(patch['workspace_dir'], '工作区', 2048, required=True)
            if value not in {str(w['path']) for w in self._workspaces()}:
                raise ValueError('工作区不在允许的工作区列表内')
            target['workspace_dir'] = value
        if 'subagent_override' in patch:
            value = patch['subagent_override']
            if value is not None and not isinstance(value, dict):
                raise ValueError('subagent_override 必须是对象')
            target['subagent_override'] = copy.deepcopy(value or {})

    def _apply_instance_patch(self, cfg: dict, patch: dict) -> None:
        for key in ('enabled', 'push_enabled', 'chat_enabled', 'clear_secret', 'clear_token'):
            if key in patch and not isinstance(patch[key], bool):
                raise ValueError(f'{cfg["type"]}.{key} 必须是布尔值')
        for key in ('enabled', 'push_enabled', 'chat_enabled'):
            if key in patch:
                if not isinstance(patch[key], bool):
                    raise ValueError(f'{cfg["type"]}.{key} 必须是布尔值')
                cfg[key] = patch[key]
        if 'name' in patch:
            cfg['name'] = self._text(patch['name'], '实例名称', 80, required=True)
        if 'push_scope' in patch:
            if patch['push_scope'] not in ('bound_only', 'all', 'off'):
                raise ValueError('push_scope 仅支持 bound_only/all/off')
            cfg['push_scope'] = patch['push_scope']
        if 'allow_users' in patch:
            users = patch['allow_users']
            if not isinstance(users, list) or any(not isinstance(u, str) for u in users):
                raise ValueError('白名单必须是字符串数组')
            cfg['allow_users'] = list(dict.fromkeys(u.strip() for u in users if u.strip()))
        if 'push_target' in patch:
            cfg['push_target'] = self._text(patch['push_target'], '推送目标', 300)
        if isinstance(patch.get('route_defaults'), dict):
            self._validate_route(cfg.setdefault('route_defaults', _route_defaults()), patch['route_defaults'])
        name = cfg['type']
        if name == 'wechat':
            if 'base_url' in patch:
                cfg['base_url'] = self._text(patch['base_url'], 'iLink 服务地址', 2048, required=True)
                try:
                    validate_http_url(cfg['base_url'], https_only=True)
                except IMProtocolError as exc:
                    raise ValueError(str(exc)) from exc
            for key in ('token', 'ilink_bot_id', 'ilink_user_id'):
                if key in patch:
                    value = self._text(patch[key], key, 4096)
                    # 微信 token 留空保留原值；其他标识允许显式清空。
                    if key != 'token' or value:
                        if key == 'ilink_user_id' and value != cfg.get(key):
                            self._clear_wechat_bindings(cfg['id'])
                        cfg[key] = value
        elif name == 'feishu':
            for key, choices in (('domain', ('feishu', 'lark')),
                                 ('push_target_type', ('open_id', 'chat_id'))):
                if key in patch and patch[key] not in choices:
                    raise ValueError(f'飞书 {key} 无效')
            for key in ('domain', 'push_target_type', 'app_id', 'bot_name'):
                if key in patch:
                    cfg[key] = self._text(patch[key], key, 4096)
            if 'app_secret' in patch:
                value = self._text(patch['app_secret'], 'app_secret', 4096)
                if value:
                    cfg['app_secret'] = value
            if patch.get('clear_secret'):
                cfg['app_secret'] = ''
        else:
            if 'proxy_url' in patch:
                cfg['proxy_url'] = self._text(patch['proxy_url'], '代理地址', 2048)
                if cfg['proxy_url']:
                    try:
                        validate_http_url(cfg['proxy_url'])
                    except IMProtocolError as exc:
                        raise ValueError(str(exc)) from exc
            if 'bot_token' in patch:
                value = self._text(patch['bot_token'], 'bot_token', 4096)
                if value:
                    cfg['bot_token'] = value
            if patch.get('clear_token'):
                cfg['bot_token'] = ''
            if 'bot_username' in patch:
                cfg['bot_username'] = self._text(patch['bot_username'], 'bot_username', 200)

    def _atomic_config_update(self, mutate, *, expected_version: int | None = None) -> dict:
        atomic = getattr(self.db, 'update_setting_atomic', None)
        if callable(atomic):
            def wrapped(old):
                if expected_version is not None:
                    version = int((old or {}).get('config_version') or 0) if isinstance(old, dict) else 0
                    if version != expected_version:
                        raise ValueError(f'IM 配置版本冲突（当前 {version}），请刷新后重试')
                config = self._merge(old)
                mutate(config)
                self._sync_channels(config)
                config['config_version'] = int((old or {}).get('config_version') or 0) + 1 if isinstance(old, dict) else 1
                return config
            value, updated = atomic(_CONFIG_KEY, wrapped, {})
            self._config = self._merge(value)
            self._config_updated_at = updated
        else:
            mutate(self._config)
            self._sync_channels(self._config)
            self._save_config(expected_version=expected_version)
        return self._config

    def update_config(self, payload: dict, *, expected_version: int | None = None) -> dict:
        if not isinstance(payload, dict):
            raise ValueError('配置必须是对象')
        if expected_version is None and payload.get('expected_version') is not None:
            expected_version = payload['expected_version']
        if expected_version is None:
            self._reload_external_config()
        if expected_version is not None and (isinstance(expected_version, bool) or
                                             not isinstance(expected_version, int)):
            raise ValueError('expected_version 必须是整数')

        def apply(config: dict) -> None:
            if isinstance(payload.get('defaults'), dict):
                self._validate_route(config['defaults'], payload['defaults'])
            elif 'defaults' in payload:
                raise ValueError('默认路由配置必须是对象')
            if 'default_workspace' in payload:
                value = self._text(payload['default_workspace'], '默认工作区', 2048, required=True)
                if value not in {str(w['path']) for w in self._workspaces()}:
                    raise ValueError('默认工作区不在允许的工作区列表内')
                config['default_workspace'] = value
            # 旧 channels 表单写入主实例，不再维护第二份凭据。
            for name in _CHANNELS:
                if name in payload:
                    if not isinstance(payload[name], dict):
                        raise ValueError(f'{name} 配置必须是对象')
                    self._apply_instance_patch(config['channels'][name], payload[name])
            if 'instances' in payload:
                if not isinstance(payload['instances'], list):
                    raise ValueError('instances 必须是数组')
                for raw in payload['instances']:
                    if not isinstance(raw, dict):
                        raise ValueError('实例必须是对象')
                    iid = str(raw.get('id') or '')
                    target = next((i for i in config['instances'] if i['id'] == iid), None)
                    if target is None:
                        raise ValueError(f'实例不存在：{iid}')
                    self._apply_instance_patch(target, raw)

        self._atomic_config_update(apply, expected_version=expected_version)
        self._save_state()
        self._schedule_reconcile()
        return self.get_public_config()

    def create_instance(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError('实例必须是对象')
        self._reload_external_config()
        name = payload.get('type')
        if name not in _CHANNELS:
            raise ValueError('实例类型必须是 wechat/feishu/telegram')
        iid = self._text(payload.get('id') or f'{name}-{secrets.token_hex(4)}', '实例 ID', 100, True)
        if not re.fullmatch(r'[A-Za-z0-9_-]+', iid):
            raise ValueError('实例 ID 仅支持字母、数字、下划线与连字符')
        if self._instance_by_id(iid):
            raise ValueError('实例 ID 已存在')
        cfg = _instance(name, str(payload.get('name') or f'{name} 新实例'), iid)
        self._apply_instance_patch(cfg, payload)
        def apply(config):
            if any(i['id'] == iid for i in config['instances']):
                raise ValueError('实例 ID 已存在')
            config['instances'].append(copy.deepcopy(cfg))
            if name == 'wechat':
                self._state.setdefault('context_tokens', {}).setdefault(iid, {})
        self._atomic_config_update(apply)
        self._save_state()
        self._schedule_reconcile()
        return self.get_public_config()

    def patch_instance(self, instance_id: str, payload: dict, *, expected_version: int | None = None) -> dict:
        if expected_version is not None and (isinstance(expected_version, bool) or not isinstance(expected_version, int)):
            raise ValueError('expected_version 必须是整数')
        self._reload_external_config()
        if not isinstance(payload, dict):
            raise ValueError('实例配置必须是对象')
        def apply(config):
            cfg = next((i for i in config['instances'] if i['id'] == instance_id), None)
            if cfg is None:
                raise ValueError('实例不存在')
            self._apply_instance_patch(cfg, payload)
        self._atomic_config_update(apply, expected_version=expected_version)
        self._schedule_reconcile()
        return self.get_public_config()

    def delete_instance(self, instance_id: str) -> dict:
        self._reload_external_config()
        def apply(config):
            if not any(i['id'] == instance_id for i in config['instances']):
                raise ValueError('实例不存在')
            config['instances'] = [i for i in config['instances'] if i['id'] != instance_id]
        self._atomic_config_update(apply)
        self._save_state()
        self._schedule_reconcile()
        return self.get_public_config()

    def unbind_thread(self, thread_id: str) -> bool:
        clearer = getattr(self.db, 'clear_thread_im_source', None)
        return bool(clearer(thread_id)) if callable(clearer) else False

    def get_public_config(self) -> dict:
        lease = self.db.get_setting(_LEASE_KEY, {})
        leader = bool(self._leader or (isinstance(lease, dict) and
                         lease.get('instance_id') == HUB_INSTANCE_ID and
                         _safe_float(lease.get('expires_at')) > time.time()))
        pairing = self._state.get('pairing') or {}
        active = bool(pairing.get('code') and _safe_float(pairing.get('expires_at')) > time.time())
        defaults = copy.deepcopy(self._config['defaults'])
        defaults['workspace_dir'] = self._workspace(defaults.get('workspace_dir') or
                                                     self._config.get('default_workspace'))
        result = {'ok': True, 'leader': leader,
                  'leader_slot': str((lease or {}).get('slot') or HUB_SLOT) if isinstance(lease, dict) else HUB_SLOT,
                  'defaults': defaults, 'config_version': self._config['config_version'],
                  'pairing': {'active': active, 'code': pairing.get('code', '') if active else '',
                              'channel': pairing.get('channel', 'any') if active else 'any',
                              'instance_id': pairing.get('instance_id', '') if active else '',
                              'expires_at': _safe_float(pairing.get('expires_at'))},
                  'instances': [], 'channels': {}}
        for cfg in self._config['instances']:
            name, iid = cfg['type'], cfg['id']
            runtime = self._runtime_for(iid)
            item = {key: copy.deepcopy(cfg.get(key)) for key in
                    ('id', 'type', 'name', 'enabled', 'push_enabled', 'chat_enabled',
                     'push_scope', 'allow_users', 'push_target', 'route_defaults')}
            item.update(configured=self._configured(name, cfg), runtime=copy.deepcopy(runtime))
            if name == 'wechat':
                tokens = self._state['context_tokens'].get(iid, {})
                ready = [v for v in tokens.values() if isinstance(v, dict) and v.get('token') and
                         not v.get('expired') and time.time() - _safe_float(v.get('updated_at')) < _CONTEXT_TTL]
                primary = tokens.get('') or (next(iter(tokens.values())) if tokens else {})
                item.update(base_url=cfg.get('base_url'), ilink_bot_id=cfg.get('ilink_bot_id'),
                            ilink_user_id=cfg.get('ilink_user_id'), token_masked=mask_secret(cfg.get('token', '')),
                            context_token_ready=bool(ready), context_token_updated_at=_safe_float(primary.get('updated_at')),
                            context_token_expired=not bool(ready), context_token_count=len(tokens))
            elif name == 'feishu':
                item.update(domain=cfg.get('domain'), app_id=cfg.get('app_id'),
                            app_secret_configured=bool(cfg.get('app_secret')),
                            app_secret_masked=mask_secret(cfg.get('app_secret', '')),
                            bot_name=cfg.get('bot_name'), push_target_type=cfg.get('push_target_type'))
            else:
                item.update(bot_token_configured=bool(cfg.get('bot_token')),
                            bot_token_masked=mask_secret(cfg.get('bot_token', '')),
                            bot_username=cfg.get('bot_username'), proxy_url=cfg.get('proxy_url'))
            result['instances'].append(item)
            if cfg is self._config['channels'][name]:
                result['channels'][name] = item
        return result

    # ------------------------------------------------------------------
    # 配对、微信令牌与扫码
    # ------------------------------------------------------------------
    def generate_pair_code(self, channel: str = 'any', ttl_sec: int = 600,
                           instance_id: str = '') -> dict:
        if channel not in ('any', *_CHANNELS):
            raise ValueError('配对通道无效')
        if isinstance(ttl_sec, bool) or not isinstance(ttl_sec, int) or not 30 <= ttl_sec <= 3600:
            raise ValueError('配对码有效期必须在 30 到 3600 秒之间')
        if instance_id:
            cfg = self._instance_by_id(instance_id)
            if not cfg or (channel != 'any' and cfg['type'] != channel):
                raise ValueError('配对实例不存在或通道不匹配')
        alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
        code = ''.join(secrets.choice(alphabet) for _ in range(6))
        expires = time.time() + ttl_sec
        slot = instance_id or 'any'
        pair = {'code': code, 'channel': channel, 'instance_id': instance_id, 'expires_at': expires}
        self._state.setdefault('pairings', {})[slot] = pair
        self._state['pairing'] = pair
        self._save_state()
        return {'ok': True, 'code': code, 'channel': channel, 'instance_id': instance_id,
                'expires_at': expires, 'ttl_sec': ttl_sec}

    async def handle_inbound_message(self, msg: InboundIMMessage) -> bool:
        if not isinstance(msg, InboundIMMessage) or msg.channel not in _CHANNELS:
            raise ValueError('入站消息通道无效')
        cfg = self._resolve_instance(msg)
        iid = cfg['id']
        runtime = self._runtime_for(iid)
        key = (iid, msg.channel, msg.chat_id or msg.sender_id, msg.message_id or '')
        if msg.message_id and key in self._seen:
            return True
        runtime['inbound_count'] = int(runtime.get('inbound_count') or 0) + 1
        self._save_state()
        text = msg.text.strip()
        command, argument = parse_im_command(text)
        if command == 'pair':
            await self._pair_message(msg, cfg)
        else:
            allowed = {str(u) for u in cfg.get('allow_users', [])}
            if msg.sender_id not in allowed and msg.chat_id not in allowed:
                runtime['rejected_count'] = int(self._runtime_for(iid).get('rejected_count') or 0) + 1
                self._runtime_for(iid)['rejected_count'] = runtime['rejected_count']
                await self._maybe_rejection_notice(msg, cfg)
                self._save_state()
            else:
                # 令牌只能在白名单校验（或成功配对）通过后更新。
                if msg.channel == 'wechat' and msg.context_token:
                    self._remember_context(cfg, msg.chat_id or msg.sender_id, msg.context_token)
                if command in ('stop', 'approve', 'reject'):
                    await self._dispatch_command(msg, cfg, command, argument)
                elif not cfg.get('chat_enabled', True):
                    pass
                elif not text and not msg.attachments:
                    await self._send(msg.chat_id or msg.sender_id, '消息为空，请发送文字或附件。', msg)
                elif not text and msg.attachments:
                    await self._send(msg.chat_id or msg.sender_id,
                                     '已收到附件，但目前仅支持文字对话；请同时附上想让我处理的问题。', msg)
                elif command:
                    if command not in _COMMANDS:
                        await self._send(msg.chat_id or msg.sender_id,
                                         f'未知命令 /{command}，发送 /help 查看可用命令。', msg)
                    else:
                        await self._dispatch_command(msg, cfg, command, argument)
                else:
                    await self._dispatch_conversation(msg, cfg, text)
        # 只有完整处理成功才推进去重；失败由轮询层保留游标并重试。
        if msg.message_id:
            self._seen[key] = None
            self._seen.move_to_end(key)
            while len(self._seen) > 512:
                self._seen.popitem(last=False)
        self._save_state()
        return True

    async def _maybe_rejection_notice(self, msg: InboundIMMessage, cfg: dict) -> None:
        peer = msg.chat_id or msg.sender_id
        key = f'{cfg["id"]}:{msg.channel}:{peer}'
        now = time.time()
        notices = self._state.setdefault('rejection_notices', {})
        if now - _safe_float(notices.get(key)) < 300:
            return
        notices[key] = now
        try:
            await self._send(peer, '你尚未绑定此机器人。请向管理员获取配对码后发送 /pair 配对码；'
                             '此提示 5 分钟内最多发送一次。', msg)
        except Exception:
            logger.warning('IM 白名单提示发送失败（instance=%s）', cfg['id'])

    def _remember_context(self, cfg: dict, peer: str, token: str) -> None:
        iid = cfg['id']
        self._state.setdefault('context_tokens', {}).setdefault(iid, {})[peer] = {
            'token': token, 'updated_at': time.time(), 'expired': False,
        }
        if iid == f'{cfg["type"]}-default' or cfg is self._primary(cfg['type']):
            self._state.update(wechat_context_token=token, wechat_context_token_updated_at=time.time(),
                               wechat_context_token_expired=False)

    def _clear_wechat_bindings(self, instance_id: str) -> None:
        cfg = self._instance_by_id(instance_id)
        if not cfg:
            return
        cfg.update(allow_users=[], push_target='', token='', ilink_bot_id='', ilink_user_id='')
        self._state.setdefault('context_tokens', {})[instance_id] = {}
        if instance_id == 'wechat-default':
            self._state.update(wechat_context_token='', wechat_context_token_updated_at=0.0,
                               wechat_context_token_expired=False)

    async def _pair_message(self, msg: InboundIMMessage, cfg: dict) -> None:
        _, argument = parse_im_command(msg.text.strip())
        code = argument.strip().upper()
        slot = cfg['id']
        pair = self._state.setdefault('pairings', {}).get(slot)
        if not pair or _safe_float(pair.get('expires_at')) <= time.time() or pair.get('channel') not in ('any', msg.channel):
            pair = self._state.get('pairing') or {}
        if (not code or _safe_float(pair.get('expires_at')) <= time.time()
                or pair.get('channel') not in ('any', msg.channel)
                or (pair.get('instance_id') and pair['instance_id'] != slot)
                or code != str(pair.get('code') or '')):
            await self._send(msg.chat_id or msg.sender_id, '配对码无效或已过期，请重新生成。', msg, msg.message_id)
            return
        uid = msg.chat_id or msg.sender_id
        if msg.channel == 'feishu':
            private = msg.sender_id.startswith('ou_') and msg.chat_type not in ('group', 'chat')
            uid = msg.sender_id if private else msg.chat_id
            cfg['push_target_type'] = 'open_id' if private else 'chat_id'
        cfg['allow_users'] = list(dict.fromkeys([*(cfg.get('allow_users') or []), uid]))
        old_target = cfg.get('push_target') or ''
        if not old_target:
            cfg['push_target'] = uid
        self._pop_state('pairings', slot)
        if (self._state.get('pairing') or {}).get('code') == code:
            self._state['pairing'] = {'code': '', 'channel': 'any', 'instance_id': '', 'expires_at': 0.0}
        self._save_config()
        self._save_state()
        if msg.channel == 'wechat' and msg.context_token:
            self._remember_context(cfg, uid, msg.context_token)
            self._save_state()
        target_note = (f'绑定成功，已加入白名单（默认推送目标保持不变：{old_target}）' if old_target
                       else '绑定成功，已加入白名单并设置默认推送目标。')
        await self._send(msg.chat_id or msg.sender_id, target_note, msg, msg.message_id)

    async def start_wechat_qr(self, base_url: str = '', instance_id: str = '') -> dict:
        self._load_qr_sessions()
        self._clean_qr()
        cfg = self._instance_by_id(instance_id) if instance_id else self._primary('wechat')
        if not cfg or cfg['type'] != 'wechat':
            raise ValueError('微信实例不存在')
        base = self._text(base_url or cfg['base_url'], 'iLink 服务地址', 2048)
        try:
            validate_http_url(base, https_only=True)
        except IMProtocolError as exc:
            raise ValueError(str(exc)) from exc
        data = await self.adapters['wechat'].start_qr_login(base_url=base)
        qr_id = secrets.token_urlsafe(18)
        self._qr_sessions[qr_id] = {'instance_id': cfg['id'], 'qrcode': data['qrcode'],
                                    'base_url': data.get('base_url') or base, 'created_at': time.time()}
        self._save_qr_sessions()
        return {'ok': True, 'qr_id': qr_id, 'instance_id': cfg['id'], 'qrcode_svg': data.get('qrcode_svg', ''),
                'status': 'wait', 'message': '请使用个人微信扫码，并在手机上确认登录。'}

    def _clean_qr(self) -> None:
        now = time.time()
        self._qr_sessions = {k: v for k, v in self._qr_sessions.items()
                             if now - _safe_float(v.get('created_at')) <= 900 and
                             _safe_float(v.get('expires_at'), now + 1) > now}

    async def poll_wechat_qr(self, qr_id: str) -> dict:
        self._load_qr_sessions()
        self._clean_qr()
        session = self._qr_sessions.get(str(qr_id or ''))
        if not session:
            return {'ok': True, 'qr_id': qr_id, 'status': 'expired', 'message': '二维码已过期，请重新扫码。'}
        data = await self.adapters['wechat'].poll_qr_status(session['qrcode'], base_url=session['base_url'])
        status = data.get('status', 'wait')
        result = {'ok': True, 'qr_id': qr_id, 'instance_id': session.get('instance_id'), 'status': status,
                  'message': {'wait': '请使用个人微信扫码，并在手机上确认登录。',
                              'scaned': '已扫码，请在手机上确认登录。',
                              'confirmed': '微信登录已确认。',
                              'expired': '二维码已过期，请重新扫码。'}.get(status, '正在等待扫码确认。')}
        cfg = self._instance_by_id(session.get('instance_id', ''))
        if status == 'confirmed' and cfg:
            new_uid = str(data.get('ilink_user_id') or '')
            if new_uid != cfg.get('ilink_user_id'):
                self._clear_wechat_bindings(cfg['id'])
            cfg.update(token=str(data.get('bot_token') or ''), base_url=data.get('base_url') or session['base_url'],
                       ilink_bot_id=str(data.get('ilink_bot_id') or ''), ilink_user_id=new_uid)
            if new_uid:
                cfg['allow_users'] = list(dict.fromkeys([*(cfg.get('allow_users') or []), new_uid]))
                if not cfg.get('push_target'):
                    cfg['push_target'] = new_uid
            self._state.setdefault('context_tokens', {})[cfg['id']] = {}
            self._save_config()
            self._save_state()
            self._qr_sessions.pop(qr_id, None)
            self._save_qr_sessions()
            await self._reconcile_workers()
            result['config'] = self.get_public_config()
        elif status == 'expired':
            self._qr_sessions.pop(qr_id, None)
            self._save_qr_sessions()
        return result

    async def logout_wechat(self, instance_id: str = '', *, clear_bindings: bool = True) -> dict:
        cfg = self._instance_by_id(instance_id) if instance_id else self._primary('wechat')
        if not cfg or cfg['type'] != 'wechat':
            raise ValueError('微信实例不存在')
        if clear_bindings:
            self._clear_wechat_bindings(cfg['id'])
        else:
            cfg.update(token='', ilink_bot_id='', ilink_user_id='')
            self._state.setdefault('context_tokens', {})[cfg['id']] = {}
        for qr_id, session in list(self._qr_sessions.items()):
            if session.get('instance_id') == cfg['id']:
                self._qr_sessions.pop(qr_id, None)
        self._save_config()
        self._save_state()
        self._save_qr_sessions()
        await self._reconcile_workers()
        return self.get_public_config()

    # ------------------------------------------------------------------
    # 命令与对话路由
    # ------------------------------------------------------------------
    def _peer(self, msg: InboundIMMessage, instance_id: str = '') -> str:
        iid = instance_id or msg.instance_id or self._primary(msg.channel)['id']
        return f'{iid}:{msg.channel}:{msg.chat_id or msg.sender_id}'

    def _active_thread(self, msg: InboundIMMessage) -> str:
        tid = self._state['active_threads'].get(self._peer(msg), '')
        return tid if tid and self.db.get_thread(tid) else ''

    def _im_source(self, msg: InboundIMMessage, cfg: dict) -> dict:
        return {'instance_id': cfg['id'], 'channel': msg.channel, 'instance_name': cfg.get('name', ''),
                'peer': msg.chat_id or msg.sender_id}

    def _visible_threads(self, msg: InboundIMMessage, cfg: dict) -> list[dict]:
        lister = getattr(self.db, 'list_threads_by_im_peer', None)
        threads = lister(cfg['id'], msg.chat_id or msg.sender_id, limit=50) if callable(lister) else []
        known = {t['id']: t for t in threads}
        recent = self._state.get('recent_push', {}).get(self._peer(msg, cfg['id']), [])
        for tid in recent if isinstance(recent, list) else []:
            thread = self.db.get_thread(tid)
            if thread:
                known[tid] = thread
        return sorted(known.values(), key=lambda t: _safe_float(t.get('updated_at')), reverse=True)

    def _find_thread(self, msg: InboundIMMessage, cfg: dict, choice: str) -> dict | None:
        threads = self._visible_threads(msg, cfg)
        choice = choice.strip().lstrip('#')
        return next((t for i, t in enumerate(threads, 1)
                     if choice in (str(i), t['id'], t['id'][:12], t['id'][:8])), None)

    def _new_thread(self, title: str, msg: InboundIMMessage, cfg: dict) -> dict:
        route = cfg.get('route_defaults') or {}
        defaults = dict(_defaults(), **{k: v for k, v in self._config['defaults'].items() if k in _route_defaults()})
        defaults.update({k: v for k, v in route.items() if v not in ('', None)})
        kwargs = dict(title=title[:80], workspace_dir=self._workspace(defaults.get('workspace_dir')),
                      preferred_engine=self._engine(defaults.get('engine')), preferred_model=defaults.get('model', ''),
                      preferred_effort=defaults.get('effort', ''), preferred_exit=defaults.get('preferred_exit', 'auto'),
                      permission_mode=defaults.get('permission_mode', 'auto'),
                      preferred_account_mode=defaults.get('account_mode', 'auto'),
                      preferred_account=defaults.get('account', '') if defaults.get('account_mode') == 'fixed' else '',
                      subagent_override=copy.deepcopy(defaults.get('subagent_override') or {}),
                      im_source=self._im_source(msg, cfg))
        create = self.db.create_thread
        try:
            params = inspect.signature(create).parameters
            if not any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
                kwargs = {k: v for k, v in kwargs.items() if k in params}
        except (TypeError, ValueError):
            pass
        thread = create(**kwargs)
        self._state['active_threads'][self._peer(msg, cfg['id'])] = thread['id']
        self._save_state()
        return thread

    def _engine(self, configured: str) -> str:
        if configured and configured != 'auto':
            return configured if configured in ENGINE_SPECS else configured
        prefs = self.db.get_setting('ui_prefs', {})
        prefs = prefs if isinstance(prefs, dict) else {}
        candidates = [prefs.get('last_engine'), prefs.get('main_engine'), prefs.get('default_engine')]
        # 最近活跃会话优先反映用户真实主力，而不是静态配置里的空值。
        for thread in self.db.list_threads(limit=20):
            candidates.append(thread.get('preferred_engine'))
        for key in ('default_engine', 'main_engine'):
            candidates.append(self.db.get_setting(key, ''))
        for engine in candidates:
            if isinstance(engine, str) and engine in ENGINE_SPECS and engine != 'auto':
                return engine
        for name in ENGINE_SPECS:
            try:
                from .engine_accounts import default_account_logged_in
                if default_account_logged_in(self.db, name):
                    return name
            except Exception:
                continue
        return 'agy' if 'agy' in ENGINE_SPECS else next(iter(ENGINE_SPECS), 'agy')

    def _route_overrides(self, msg: InboundIMMessage, cfg: dict) -> dict:
        return self._state.setdefault('route_overrides', {}).setdefault(self._peer(msg, cfg['id']), {})

    def _turn_options(self, tid: str, msg: InboundIMMessage, cfg: dict,
                      *, preserve: bool = True) -> dict:
        thread = self.db.get_thread(tid) or {}
        route = cfg.get('route_defaults') or {}
        base = {k: v for k, v in self._config['defaults'].items() if k in _route_defaults()}
        base.update({k: v for k, v in route.items() if v not in ('', None)})
        base.update(self._route_overrides(msg, cfg))
        if preserve:
            mapping = {'engine': 'preferred_engine', 'model': 'preferred_model', 'effort': 'preferred_effort',
                       'workspace_dir': 'workspace_dir', 'permission_mode': 'permission_mode',
                       'preferred_exit': 'preferred_exit', 'account_mode': 'preferred_account_mode',
                       'account': 'preferred_account', 'subagent_override': 'subagent_override'}
            for key, field in mapping.items():
                value = thread.get(field)
                if value not in (None, '', {}):
                    base[key] = copy.deepcopy(value)
        engine = self._engine(str(base.get('engine') or 'auto'))
        options = dict(engine=engine, model=str(base.get('model') or ''),
                       effort=str(base.get('effort') or ''),
                       permission_mode=str(base.get('permission_mode') or 'auto'),
                       workspace_dir=self._workspace(str(base.get('workspace_dir') or '')),
                       exit_choice=str(base.get('preferred_exit') or 'auto'),
                       account_mode=str(base.get('account_mode') or 'auto'),
                       account=str(base.get('account') or '') if base.get('account_mode') == 'fixed' else '',
                       default_subagent_account=str(base.get('account') or '') if base.get('account_mode') == 'fixed' else '')
        override = base.get('subagent_override')
        if isinstance(override, dict):
            for key in ('default_subagent', 'default_subagent_model', 'default_subagent_effort',
                        'default_subagent_timeout', 'delegate_review_rounds', 'delegate_max_parallel',
                        'default_subagent_account', 'subagent_lock_wait_sec'):
                if key in override:
                    options[key] = copy.deepcopy(override[key])
        if base.get('permission_mode') == 'delegate' and 'default_subagent' not in options:
            prefs = self.db.get_setting('ui_prefs', {})
            if isinstance(prefs, dict) and prefs.get('default_subagent'):
                options['default_subagent'] = prefs['default_subagent']
        return options

    @staticmethod
    def _accepted_kwargs(fn, kwargs: dict) -> dict:
        try:
            params = inspect.signature(fn).parameters
        except (TypeError, ValueError):
            return dict(kwargs)
        if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
            return dict(kwargs)
        return {k: v for k, v in kwargs.items() if k in params}

    async def _call_runner(self, method: str, *args, **kwargs):
        fn = getattr(self.runner, method, None)
        if not callable(fn):
            raise RuntimeError(f'运行器不支持 {method}')
        return await self._maybe_await(fn(*args, **self._accepted_kwargs(fn, kwargs)))

    def _queue_items(self, tid: str) -> list[dict]:
        getter = getattr(self.runner, 'get_queue_items', None) or getattr(self.runner, 'list_queued_turns', None)
        if not callable(getter):
            return []
        try:
            value = getter(tid)
            return list(value) if isinstance(value, (list, tuple)) else []
        except Exception:
            return []

    def _pending_question(self, tid: str) -> dict | None:
        getter = getattr(self.runner, 'get_pending_question', None)
        if callable(getter):
            try:
                value = getter(tid)
                if isinstance(value, dict) and value:
                    return value
            except Exception:
                pass
        getter = getattr(self.runner, 'get_pending_questions_map', None)
        if callable(getter):
            try:
                value = getter(tid) if inspect.signature(getter).bind(tid) else getter()
                if isinstance(value, dict):
                    if value.get('questions') or value.get('question'):
                        return value
                    value = value.get(tid)
                    if isinstance(value, dict):
                        return value.get('question', value)
            except (TypeError, ValueError):
                try:
                    value = getter()
                    if isinstance(value, dict) and isinstance(value.get(tid), dict):
                        return value[tid].get('question', value[tid])
                except Exception:
                    pass
            except Exception:
                pass
        return self._state.get('pending_questions', {}).get(tid)

    def pending_question_items(self) -> list[dict]:
        """供 ReminderEngine 合并网页与 IM 子代理待回答问题。"""
        items: dict[str, dict] = {}
        for tid in list(self._state.get('pending_questions', {})):
            question = self._pending_question(tid)
            if question:
                items[tid] = {'thread_id': tid, 'question': question}
        return list(items.values())

    async def _dispatch_command(self, msg: InboundIMMessage, cfg: dict, command: str, argument: str) -> None:
        target = msg.chat_id or msg.sender_id
        tid = self._active_thread(msg)
        if command == 'help':
            await self._send(target, '可用命令：\n/help 命令帮助\n/new [标题] 新建会话\n/threads 可见会话\n'
                             '/use <编号或短ID> 切换\n/link <短ID> 绑定会话\n/unlink 解绑当前会话\n'
                             '/status 会话与运行状态\n/engine [引擎]\n/model [模型]\n/effort [思考强度]\n'
                             '/mode <auto|plan|delegate>\n/workspace [工作区]\n/queue 排队消息\n'
                             '/resume 恢复队列\n/clear 清空队列\n/stop 停止任务\n'
                             '/approve <审批码> 批准\n/reject <审批码> 拒绝\n直接回复即可回答提问。', msg, msg.message_id)
        elif command == 'new':
            peer_key = self._peer(msg, cfg['id'])
            now = time.time()
            if now - _safe_float(self._state.setdefault('last_new_at', {}).get(peer_key)) < 3:
                await self._send(target, '新建会话过于频繁，请稍后再试。', msg, msg.message_id)
                return
            self._state['last_new_at'][peer_key] = now
            thread = self._new_thread(argument.strip()[:80] or 'IM 新对话', msg, cfg)
            opts = self._turn_options(thread['id'], msg, cfg, preserve=False)
            await self._send(target, f'🆕 已新建对话{_thread_label(thread)}｜{opts["engine"]} · '
                             f'{opts["model"] or "默认模型"} · {opts["permission_mode"]}\n发送消息开始处理，或 /status 查看详情。',
                             msg, msg.message_id)
        elif command == 'status':
            thread = self.db.get_thread(tid) if tid else None
            if not thread:
                await self._send(target, '当前没有绑定会话；发送消息将自动新建。', msg, msg.message_id)
                return
            opts = self._turn_options(tid, msg, cfg)
            running = bool(self.runner.is_running(tid))
            queue = self._queue_items(tid)
            pending = self._pending_question(tid)
            state = '待回答' if pending else '运行中' if running else f'队列 {len(queue)} 条' if queue else '空闲'
            await self._send(target, f'💬 {_thread_label(thread)}\n状态：{state}\n引擎：{opts["engine"]}\n'
                             f'模型：{opts["model"] or "默认"}\n思考：{opts["effort"] or "默认"}\n'
                             f'干活方式：{opts["permission_mode"]}\n工作区：{opts["workspace_dir"]}', msg, msg.message_id)
        elif command == 'threads':
            threads = self._visible_threads(msg, cfg)
            if not threads:
                await self._send(target, '暂无可见会话；发送消息自动新建。', msg, msg.message_id)
                return
            lines = []
            for index, thread in enumerate(threads[:20], 1):
                flags = []
                if thread['id'] == tid:
                    flags.append('当前会话')
                if self._pending_question(thread['id']):
                    flags.append('待回答')
                if self._queue_items(thread['id']):
                    flags.append('有排队')
                lines.append(f'{index}. {_thread_label(thread)}' + (f'｜{", ".join(flags)}' if flags else ''))
            await self._send(target, '本实例可见会话：\n' + '\n'.join(lines), msg, msg.message_id)
        elif command == 'use':
            thread = self._find_thread(msg, cfg, argument)
            if not thread:
                await self._send(target, '未找到可见会话，请使用 /threads 中的编号或短ID。', msg, msg.message_id)
                return
            self._state['active_threads'][self._peer(msg, cfg['id'])] = thread['id']
            self._save_state()
            await self._send(target, f'已切换会话：{_thread_label(thread)}', msg, msg.message_id)
        elif command in ('link', 'unlink'):
            if not tid:
                await self._send(target, '当前没有绑定会话。', msg, msg.message_id)
                return
            if command == 'link':
                thread = self._find_thread(msg, cfg, argument)
                if not thread:
                    await self._send(target, '未找到可绑定的可见会话。', msg, msg.message_id)
                    return
                setter = getattr(self.db, 'set_thread_im_source', None)
                if not callable(setter) or not setter(thread['id'], self._im_source(msg, cfg)):
                    raise ValueError('会话不存在，无法绑定')
                tid = thread['id']
                self._state['active_threads'][self._peer(msg, cfg['id'])] = tid
                self._save_state()
                await self._send(target, f'已绑定会话：{_thread_label(self.db.get_thread(tid))}', msg, msg.message_id)
            else:
                self.unbind_thread(tid)
                self._pop_state('active_threads', self._peer(msg, cfg['id']))
                self._save_state()
                await self._send(target, f'已解绑会话：{_thread_label(self.db.get_thread(tid))}', msg, msg.message_id)
        elif command in ('engine', 'model', 'effort', 'mode', 'workspace'):
            await self._set_route_command(msg, cfg, command, argument, tid)
        elif command == 'queue':
            queue = self._queue_items(tid) if tid else []
            lines = [f'{i}. {item.get("id", "")}｜{str(item.get("text") or "")[:100]}'
                     for i, item in enumerate(queue, 1)]
            await self._send(target, f'💬 {_thread_label(self.db.get_thread(tid))}\n排队消息：\n' +
                             ('\n'.join(lines) or '队列为空'), msg, msg.message_id)
        elif command == 'resume':
            if not tid:
                await self._send(target, '当前没有绑定会话。', msg, msg.message_id)
                return
            fn = getattr(self.runner, 'resume_queue', None)
            if not callable(fn):
                await self._send(target, '当前运行器不支持恢复队列。', msg, msg.message_id)
                return
            result = await self._maybe_await(fn(tid))
            await self._send(target, f'已请求恢复队列：{_thread_label(self.db.get_thread(tid))}｜{result or "完成"}',
                             msg, msg.message_id)
        elif command == 'clear':
            if not tid:
                await self._send(target, '当前没有绑定会话。', msg, msg.message_id)
                return
            fn = getattr(self.runner, 'clear_queue', None) or getattr(self.runner, 'clear_queued_turns', None)
            count = await self._maybe_await(fn(tid)) if callable(fn) else 0
            await self._send(target, f'已清空 {count or 0} 条排队消息。', msg, msg.message_id)
        elif command == 'stop':
            if not tid:
                await self._send(target, '当前没有绑定会话。', msg, msg.message_id)
                return
            fn = getattr(self.runner, 'stop_turn', None) or getattr(self.runner, 'stop_thread', None)
            if not callable(fn):
                await self._send(target, '当前运行器不支持停止任务。', msg, msg.message_id)
                return
            try:
                result = await self._maybe_await(fn(tid))
                ok = result is not False and not (isinstance(result, dict) and result.get('ok') is False)
                await self._send(target, f'{"⏹ 已停止" if ok else "⚠️ 未能停止"}：{_thread_label(self.db.get_thread(tid))}',
                                 msg, msg.message_id)
            except Exception as exc:
                await self._send(target, f'⚠️ 停止失败：{self._error_text(exc)}', msg, msg.message_id)
        elif command in ('approve', 'reject'):
            reply = self._approval_reply(msg.text, msg.channel, cfg, msg)
            await self._send(target, reply, msg, msg.message_id)

    async def _set_route_command(self, msg: InboundIMMessage, cfg: dict, command: str,
                                 argument: str, tid: str) -> None:
        target = msg.chat_id or msg.sender_id
        value = argument.strip()
        if command == 'engine':
            if value and value not in ENGINE_SPECS and value != 'auto':
                await self._send(target, '不支持的引擎。', msg, msg.message_id)
                return
            field, patch = 'preferred_engine', {'engine': value}
        elif command == 'mode':
            if value and value not in ('auto', 'plan', 'delegate'):
                await self._send(target, '干活方式仅支持 auto / plan / delegate。', msg, msg.message_id)
                return
            field, patch = 'permission_mode', {'permission_mode': value}
        elif command == 'workspace':
            paths = [str(w['path']) for w in self._workspaces()]
            if value and value not in paths:
                await self._send(target, '工作区不在允许列表内。\n' + '\n'.join(paths), msg, msg.message_id)
                return
            field, patch = 'workspace_dir', {'workspace_dir': value}
        else:
            field = {'model': 'preferred_model', 'effort': 'preferred_effort'}[command]
            patch = {command: value}
        self._validate_route(patch, patch)
        route_key = {'mode': 'permission_mode', 'workspace': 'workspace_dir'}.get(command, command)
        if value and tid:
            self.db.update_thread(tid, **{field: patch[route_key]})
        elif tid:
            # 查看时不覆盖网页既有偏好。
            opts = self._turn_options(tid, msg, cfg)
            current = {'engine': opts['engine'], 'model': opts['model'], 'effort': opts['effort'],
                       'permission_mode': opts['permission_mode'], 'workspace_dir': opts['workspace_dir']}[command]
            await self._send(target, f'当前 {command}：{current or "默认"}', msg, msg.message_id)
            return
        elif value:
            self._route_overrides(msg, cfg).update(patch)
            self._save_state()
        else:
            current = self._route_overrides(msg, cfg).get(command) or (cfg.get('route_defaults') or {}).get(command) or '默认'
            await self._send(target, f'当前 {command}：{current}', msg, msg.message_id)
            return
        await self._send(target, f'已更新当前会话 {command}：{value or "默认"}（不影响全局配置）',
                         msg, msg.message_id)

    async def _dispatch_conversation(self, msg: InboundIMMessage, cfg: dict, text: str) -> None:
        target = msg.chat_id or msg.sender_id
        routed_tid = ''
        prefix = re.match(r'^\s*#([0-9a-fA-F]{6,12})\s+([\s\S]+)$', text)
        if prefix:
            routed_tid = self._find_thread(msg, cfg, prefix.group(1))['id']
            text = prefix.group(2).strip()
        elif msg.reply_to_id:
            mapped = self._state.get('push_messages', {}).get(f'{cfg["id"]}:{msg.reply_to_id}', '')
            thread = self.db.get_thread(mapped) if mapped else None
            if thread:
                routed_tid = mapped
        routed = bool(routed_tid)
        if routed_tid:
            tid = routed_tid
        else:
            tid = self._active_thread(msg)
        pending = self._pending_question(tid) if tid else None
        if not pending and not routed:
            recent = self._state.get('recent_push', {}).get(self._peer(msg, cfg['id']), [])
            candidates = [candidate for candidate in recent if self._pending_question(candidate)]
            if len(candidates) == 1:
                tid = candidates[0]
                pending = self._pending_question(tid)
            elif len(candidates) > 1:
                lines = [f'{i}. {_thread_label(self.db.get_thread(candidate))}（待回答）'
                         for i, candidate in enumerate(candidates, 1)]
                await self._send(target, '检测到多个会话都在等待回答，请用「#短ID 答案」明确回复：\n' +
                                 '\n'.join(lines), msg, msg.message_id)
                return
        if pending:
            if not await self._answer_question(msg, cfg, tid, pending, text):
                return
            return
        new_thread = not tid
        if new_thread:
            title = next((line.strip() for line in text.splitlines() if line.strip()), 'IM 新对话')
            thread = self._new_thread(title[:40], msg, cfg)
            tid = thread['id']
        else:
            thread = self.db.get_thread(tid)
        attachment_note = ''
        if msg.attachments:
            kinds = [str(a.get('kind') or a.get('type') or '附件') if isinstance(a, dict) else '附件'
                     for a in msg.attachments]
            attachment_note = '\n\n[附件摘要] 共 ' + str(len(kinds)) + ' 个：' + '、'.join(kinds)
        prompt = text + attachment_note
        options = self._turn_options(tid, msg, cfg)
        callback = functools.partial(self._on_done, thread_id=tid, target=target, channel=msg.channel,
                                     reply_id=msg.message_id, instance_id=cfg['id'])
        question_cb = functools.partial(self._on_question_opened, thread_id=tid, target=target,
                                        channel=msg.channel, reply_id=msg.message_id, instance_id=cfg['id'])
        self._watch_questions(tid, cfg['id'])
        try:
            if self.runner.is_running(tid) or self._queue_items(tid):
                result = await self._call_runner('enqueue_turn', tid, prompt, on_turn_finished=callback,
                                                 on_question_opened=question_cb, preserve_thread_prefs=True,
                                                 **options)
                started = isinstance(result, dict) and result.get('started_immediately')
                if isinstance(result, dict) and result.get('queued'):
                    body = f'⏳ 已加入《{thread.get("title") or "未命名"}》(#{tid[:12]}) 队列，完成当前任务后自动处理…'
                else:
                    body = f'⏳ 已启动《{thread.get("title") or "未命名"}》(#{tid[:12]})，正在处理中…'
                if started:
                    body = f'⏳ 已收到并立即启动《{thread.get("title") or "未命名"}》(#{tid[:12]})，正在处理中…'
                await self._send(target, body, msg, msg.message_id)
                return
            if msg.channel == 'telegram':
                await self.adapters['telegram'].send_chat_action(
                    cfg['bot_token'], msg.chat_id, proxy_url=cfg.get('proxy_url', ''))
            if new_thread:
                opts = self._turn_options(tid, msg, cfg, preserve=False)
                await self._send(target, f'🆕 已新建对话{_thread_label(thread)}｜{opts["engine"]} · '
                                 f'{opts["model"] or "默认模型"} · {opts["permission_mode"]}，正在处理中…',
                                 msg, msg.message_id)
            elif _safe_float(thread.get('last_started_at')) and time.time() - _safe_float(thread.get('last_started_at')) < 30:
                await self._send(target, f'⏳ 已收到，正在{_thread_label(thread)}中处理…', msg, msg.message_id)
            await self._call_runner('start_turn', tid, prompt, on_turn_finished=callback,
                                    on_question_opened=question_cb, preserve_thread_prefs=True,
                                    suppress_push=True, is_new_thread=new_thread, **options)
        except Exception as exc:
            label = f'⚠️ 任务启动失败：{_thread_label(thread)}\n{self._error_text(exc)}'
            await self._send(target, label, msg, msg.message_id)

    def _watch_questions(self, tid: str, instance_id: str) -> None:
        task = self._question_tasks.get(tid)
        if task and not task.done():
            return
        subscribe = getattr(self.runner, 'subscribe', None)
        unsubscribe = getattr(self.runner, 'unsubscribe', None)
        if not callable(subscribe):
            return
        try:
            queue = subscribe(tid)
        except Exception:
            return
        # 从订阅点读取一次，避免订阅与 start_turn 之间的提问窗口。
        pending = self._pending_question(tid)
        if pending:
            self._on_question_opened_sync(tid, instance_id, pending)
        async def watch():
            try:
                while True:
                    event = await queue.get()
                    if not isinstance(event, dict):
                        continue
                    if event.get('type') == 'turn_question':
                        pending = event.get('pending_question')
                        if pending and event.get('event') == 'opened':
                            self._on_question_opened_sync(tid, instance_id, pending)
                        elif event.get('awaiting_input') is False:
                            self._pop_state('pending_questions', tid)
                            self._save_state()
                    if event.get('type') == 'turn_done':
                        break
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning('IM 提问订阅异常（thread=%s）', tid, exc_info=True)
            finally:
                try:
                    if callable(unsubscribe):
                        unsubscribe(tid, queue)
                except Exception:
                    pass
                if self._question_tasks.get(tid) is asyncio.current_task():
                    self._question_tasks.pop(tid, None)
        self._question_tasks[tid] = asyncio.create_task(watch(), name=f'im-question-{tid}')

    async def _on_question_opened(self, payload: dict, *, thread_id: str, target: str,
                                  channel: str, reply_id: str = '', instance_id: str = '') -> None:
        # runner 新回调若直接传入 pending payload；旧签名 event_kind 仅作为兼容。
        if not isinstance(payload, dict) or not (payload.get('questions') or payload.get('question')):
            return
        await self._on_question_opened_sync(thread_id, instance_id, payload, target, channel, reply_id)

    async def _on_question_opened_sync(self, tid: str, instance_id: str, payload: dict,
                                       target: str = '', channel: str = '', reply_id: str = '') -> None:
        thread = self.db.get_thread(tid) or {'id': tid, 'title': '未命名'}
        self._state.setdefault('pending_questions', {})[tid] = copy.deepcopy(payload)
        self._save_state()
        # 有目标则直接回执；无目标（事件订阅）时查找该实例最近推送目标。
        if not target:
            cfg = self._instance_by_id(instance_id) or {}
            target = str(cfg.get('push_target') or '')
            channel = cfg.get('type', '')
            if not target or channel == 'wechat':
                return
        text = render_question_for_im(payload, thread.get('title', ''), tid, self._public_base_url())
        try:
            await self._send(target, text, thread_id=tid, channel=channel, reply_id=reply_id,
                             instance_id=instance_id)
        except Exception:
            logger.warning('IM 提问发送失败（instance=%s）', instance_id, exc_info=True)

    async def _answer_question(self, msg: InboundIMMessage, cfg: dict, tid: str,
                               pending: dict, text: str) -> bool:
        answers = self._parse_question_answers(pending, text)
        thread = self.db.get_thread(tid) or {'id': tid, 'title': '未命名'}
        qid = str(pending.get('id') or '')
        unified = getattr(self.runner, 'respond_question_unified', None)
        legacy = getattr(self.runner, 'respond_pending_question', None)
        try:
            if callable(unified):
                result = await self._maybe_await(unified(tid, qid, 'submit', answers=answers))
            elif callable(legacy):
                result = await self._maybe_await(legacy(tid, qid, 'submit', answers=answers))
            else:
                raise RuntimeError('当前运行器不支持提交提问回答')
            if isinstance(result, dict) and result.get('ok') is False:
                raise ValueError(result.get('error') or '提交失败')
        except (LookupError, KeyError, ValueError) as exc:
            # 网页历史兜底提问没有实时 control，转成自然语言继续任务并结案。
            if str(pending.get('mode') or pending.get('source_method') or '') in ('followup', 'tool_fallback'):
                from .interactive_questions import format_followup_answer_text
                followup = format_followup_answer_text(pending, answers, text)
                options = self._turn_options(tid, msg, cfg)
                await self._call_runner('start_turn', tid, followup, suppress_push=True,
                                        on_turn_finished=functools.partial(
                                            self._on_done, thread_id=tid, target=msg.chat_id or msg.sender_id,
                                            channel=msg.channel, reply_id=msg.message_id, instance_id=cfg['id']),
                                        **options)
            else:
                await self._send(msg.chat_id or msg.sender_id,
                                 f'⚠️ 回答未提交：{self._error_text(exc) if isinstance(exc, Exception) else exc}\n'
                                 '请按题目编号回复，如 1、1,2 或自定义文字；多题请逐行回答。', msg, msg.message_id)
                return False
        self._pop_state('pending_questions', tid)
        self._save_state()
        await self._send(msg.chat_id or msg.sender_id,
                         f'✅ 已提交回答给{_thread_label(thread)}，任务继续执行中…', msg, msg.message_id)
        return True

    @staticmethod
    def _parse_question_answers(pending: dict, text: str) -> dict:
        questions = pending.get('questions') if isinstance(pending.get('questions'), list) else []
        if not questions:
            questions = [pending]
        questions = [item for item in questions if isinstance(item, dict)]
        parts = [part.strip() for part in re.split(r'[\n；;]', text.strip()) if part.strip()]
        if len(parts) == 1 and len(questions) > 1:
            separated = [part.strip() for part in re.split(r'[,，、]', parts[0]) if part.strip()]
            # 多题可用 "1 2"；只有每个词都像答案时才按空白拆分，自定义文字仍整体保留。
            if len(separated) == 1:
                words = parts[0].split()
                option_tokens = set()
                for item in questions:
                    for option in item.get('options') or []:
                        if isinstance(option, dict):
                            option_tokens.update(str(option.get(key) or '').casefold()
                                                 for key in ('id', 'value', 'label'))
                if len(words) > 1 and all(word.isdigit() or word.casefold() in option_tokens
                                          for word in words):
                    separated = words
            parts = separated

        def option_match(question: dict, token: str):
            options = question.get('options') if isinstance(question.get('options'), list) else []
            if token.isdigit() and 1 <= int(token) <= len(options):
                option = options[int(token) - 1]
                return option if isinstance(option, dict) else {'value': token, 'label': str(option)}
            folded = token.casefold()
            for option in options:
                if not isinstance(option, dict):
                    if folded == str(option).casefold():
                        return {'value': option, 'label': str(option)}
                    continue
                if any(folded == str(option.get(key) or '').casefold()
                       for key in ('id', 'value', 'label')):
                    return option
            return None

        answers: dict[str, dict] = {}
        for index, question in enumerate(questions):
            qid = str(question.get('id') or question.get('key') or index)
            raw = parts[index] if index < len(parts) else ''
            if not raw:
                continue
            selected: list[Any] = []
            other = ''
            # 先匹配完整选项原文，避免 “方案 A” 这类带空格的标签被拆散。
            whole = option_match(question, raw)
            if whole is not None:
                selected.append(whole.get('value', whole.get('id', whole.get('label'))))
            else:
                for token in re.split(r'[,，、\s]+', raw):
                    if not token:
                        continue
                    match = option_match(question, token)
                    if match is not None:
                        value = match.get('value', match.get('id', match.get('label')))
                        if value not in selected:
                            selected.append(value)
                    else:
                        other = (other + ' ' + token).strip()
                if not selected and not other:
                    other = raw
            if not question.get('multi_select') and len(selected) > 1:
                selected = selected[:1]
            answers[qid] = {'selected': selected, 'other_text': other}
        return answers

    def _action_gate(self):
        if self.action_gate is not None:
            return self.action_gate
        if self._gate_fallback is None:
            from .action_gate import ActionGateManager
            self._gate_fallback = ActionGateManager(self.db, push_hub=self.push_hub)
        return self._gate_fallback

    def _approval_reply(self, text: str, channel: str, cfg: dict | None = None,
                        msg: InboundIMMessage | None = None) -> str | None:
        try:
            parsed = self._action_gate().parse_im_approval_command(text)
        except Exception:
            return None
        if parsed is None:
            return None
        action, code, note = parsed
        # 中文快捷审批同样限制在当前实例可见会话内。
        visible = self._visible_threads(msg, cfg) if msg and cfg else []
        allowed = [t['id'] for t in visible]
        record = None
        getter = getattr(self.db, 'get_action_approval', None)
        if callable(getter):
            try:
                record = getter(code)
            except Exception:
                pass
        expected = self._active_thread(msg) if msg else ''
        if not expected and record:
            expected = str(record.get('thread_id') or '')
        kwargs = dict(channel=channel, note=note, allowed_thread_ids=allowed or None)
        if expected:
            kwargs['expected_thread_id'] = expected
        try:
            fn = self._action_gate().approve if action == 'approve' else self._action_gate().reject
            result = fn(code, **self._accepted_kwargs(fn, kwargs))
        except Exception as exc:
            return f'审批 {code} 处理失败：{self._error_text(exc)}'
        if not result.get('ok'):
            return f'审批 {code} 处理失败：{result.get("error") or "审批单不存在"}'
        approval = result.get('approval') or record or {}
        title = str(approval.get('title') or '').strip()
        title_part = f'（{title}）' if title else ''
        if result.get('already_decided'):
            return f'审批 {code}{title_part} 已处理过（{result.get("status") or approval.get("status") or "已办结"}），本次未变更。'
        verb = '已批准' if action == 'approve' else '已拒绝'
        if result.get('executed'):
            return f'审批 {code}{title_part}{verb}并已执行。'
        return f'审批 {code}{title_part}{verb}，执行结果将另行回传。'

    async def on_action_execution_result(self, event: dict) -> None:
        """ActionGate 异步执行结果回传对应 IM 实例/peer。"""
        if not isinstance(event, dict):
            return
        record = event.get('approval') or {}
        tid = str(event.get('thread_id') or record.get('thread_id') or '')
        thread = self.db.get_thread(tid) if tid else None
        source = (thread or {}).get('im_source') or {}
        cfg = self._instance_by_id(str(source.get('instance_id') or ''))
        if not cfg:
            return
        target = str(source.get('peer') or cfg.get('push_target') or '')
        ok = bool(event.get('ok'))
        text = (f'{"✅" if ok else "⚠️"} 动作执行回执 {_thread_label(thread)}｜'
                f'{str(record.get("code") or record.get("id") or "")} '
                f'{"已完成" if ok else "失败"}：{str(event.get("result_summary") or "")}')
        try:
            await self._send(target, text, thread_id=tid, channel=cfg['type'], instance_id=cfg['id'])
        except Exception:
            logger.warning('IM 动作执行回执发送失败（instance=%s）', cfg['id'], exc_info=True)

    # ------------------------------------------------------------------
    # 出站、回调与推送
    # ------------------------------------------------------------------
    def _public_base_url(self) -> str:
        getter = getattr(self.push_hub, 'get_public_base_url', None)
        if callable(getter):
            try:
                return str(getter() or _PUBLIC_BASE).rstrip('/')
            except Exception:
                pass
        return _PUBLIC_BASE

    @staticmethod
    def _error_text(exc: Exception) -> str:
        return exc.message if isinstance(exc, IMProtocolError) else str(exc) or '未知错误'

    @staticmethod
    async def _maybe_await(value):
        return await value if inspect.isawaitable(value) else value

    def _context_for(self, cfg: dict, peer: str, fallback: str = '') -> tuple[str, bool]:
        tokens = self._state.setdefault('context_tokens', {}).setdefault(cfg['id'], {})
        entry = tokens.get(peer) or tokens.get('')
        token = str((entry or {}).get('token') or fallback or '')
        expired = bool((entry or {}).get('expired')) or (
            bool(entry) and time.time() - _safe_float(entry.get('updated_at')) >= _CONTEXT_TTL)
        return token, expired

    def _expire_wechat(self, instance_id: str = '') -> None:
        iid = instance_id or self._primary('wechat')['id']
        for entry in self._state.setdefault('context_tokens', {}).setdefault(iid, {}).values():
            if isinstance(entry, dict):
                entry['expired'] = True
        if iid == 'wechat-default':
            self._state['wechat_context_token_expired'] = True
        self._save_state()

    def _set_runtime(self, instance_id: str, **fields) -> None:
        runtime = self._runtime_for(instance_id)
        if fields.get('last_error'):
            fields.setdefault('last_error_at', time.time())
        runtime.update(fields)
        self._save_state()

    async def _send(self, target: str, text: str, msg: InboundIMMessage | None = None,
                    reply_id: str = '', *, thread_id: str = '', channel: str = '',
                    receive_id_type: str = '', instance_id: str = '') -> dict:
        channel = channel or (msg.channel if msg else '')
        target = target or (msg.chat_id if msg else '')
        reply_id = reply_id or (msg.message_id if msg else '')
        cfg = self._instance_by_id(instance_id) if instance_id else self._primary(channel)
        if not cfg:
            raise ValueError('IM 实例不存在')
        try:
            if channel == 'wechat':
                token, expired = self._context_for(cfg, target, msg.context_token if msg else '')
                if not token or expired:
                    self._expire_wechat(cfg['id'])
                    raise IMProtocolError('context_token_expired',
                        '微信上下文令牌缺失或已过期，请在微信中向机器人发送任意消息刷新')
                result = await self.adapters['wechat'].send_message(
                    cfg['token'], target, text, context_token=token, base_url=cfg['base_url'])
            elif channel == 'feishu':
                id_type = receive_id_type or ('chat_id' if target.startswith('oc_') else
                                              'open_id' if target.startswith('ou_') else cfg['push_target_type'])
                result = await self.adapters['feishu'].send_message(
                    cfg['app_id'], cfg['app_secret'], target, text, receive_id_type=id_type,
                    reply_to_message_id=reply_id, domain=cfg['domain'])
            else:
                result = await self.adapters['telegram'].send_message(
                    cfg['bot_token'], target, text, reply_to_message_id=reply_id,
                    proxy_url=cfg.get('proxy_url', ''))
            runtime = self._runtime_for(cfg['id'])
            runtime['outbound_count'] = int(runtime.get('outbound_count') or 0) + 1
            runtime.update(last_ok_at=time.time(), last_error='', connected=True)
            self._save_state()
            return result
        except IMProtocolError as exc:
            self._set_runtime(cfg['id'], status='error', last_error=self._error_text(exc),
                              last_error_at=time.time())
            if channel == 'wechat' and exc.code == 'context_token_expired':
                self._expire_wechat(cfg['id'])
            raise

    async def _send_reply(self, target: str, text: str, msg: InboundIMMessage | None = None,
                          reply_id: str = '', *, thread_id: str = '', channel: str = '',
                          instance_id: str = '', status: str = '') -> None:
        thread = self.db.get_thread(thread_id) if thread_id else None
        prefix = f'💬 {_thread_label(thread)}' if thread else '💬 CrewDeck'
        if status:
            prefix += f'｜{status}'
        formatted = format_markdown_for_im(text, channel)
        chunks = chunk_text(formatted, 3200) or ['']
        total = len(chunks)
        for index, chunk in enumerate(chunks, 1):
            suffix = f'（{index}/{total}）' if total > 1 else ''
            link = f'\n{self._public_base_url()}/#thread={quote(str(thread_id))}' if thread_id else ''
            await self._send(target, prefix + '\n' + chunk + suffix + link, msg, reply_id,
                             thread_id=thread_id, channel=channel, instance_id=instance_id)

    async def _on_done(self, result: dict, *, thread_id: str, target: str, channel: str,
                       reply_id: str, instance_id: str = '') -> None:
        result = result if isinstance(result, dict) else {}
        status = str(result.get('status') or 'done')
        text = str(result.get('content') or result.get('error_text') or '').strip()
        if not text:
            text = '任务已结束。' if status in ('done', 'completed') else f'任务结束（{status}），暂无正文。'
            if status in ('error', 'failed', 'interrupted', 'cancelled', 'stopped'):
                text = f'任务{status}：{text}'
        try:
            await self._send_reply(target, text, reply_id=reply_id, thread_id=thread_id,
                                   channel=channel, instance_id=instance_id, status=status)
        except Exception:
            logger.warning('IM 任务回复发送失败（instance=%s）', instance_id, exc_info=True)

    def has_enabled_push_channel(self) -> bool:
        return any(i['enabled'] and i['push_enabled'] and i.get('push_scope') != 'off' and
                   self._configured(i['type'], i) and i.get('push_target')
                   for i in self._config['instances'])

    @staticmethod
    def _event_thread_id(event: dict) -> str:
        return str(event.get('thread_id') or (event.get('target_id') if event.get('scope') == 'cloud' else '') or '')

    def _push_allowed(self, cfg: dict, event: dict) -> bool:
        scope = cfg.get('push_scope', 'all')
        if scope == 'off':
            return False
        tid = self._event_thread_id(event)
        if scope == 'all':
            return True
        thread = self.db.get_thread(tid) if tid else None
        source = (thread or {}).get('im_source') or {}
        return bool(source.get('instance_id') == cfg['id'] or
                    event.get('im_instance_id') == cfg['id'])

    async def deliver_push_event(self, event: dict, public_base_url: str = '', *,
                                 channel_filter: str = 'all', instance_id: str = '',
                                 _ignore_enabled: bool = False) -> list[dict]:
        if channel_filter not in ('all', *_CHANNELS):
            raise ValueError('不支持的推送通道')
        base = str(public_base_url or self._public_base_url()).rstrip('/')
        tid = self._event_thread_id(event)
        thread = self.db.get_thread(tid) if tid else None
        title = str(event.get('title') or (thread or {}).get('title') or 'CrewDeck 任务提醒')
        kind = str(event.get('event_type') or event.get('type') or '事件')
        summary = str(event.get('body') or event.get('summary') or '')
        if event.get('event_type') == 'needs_confirm' or event.get('questions'):
            text = render_question_for_im(event, (thread or {}).get('title') or title, tid, base)
        else:
            header = f'🔔 {_thread_label(thread) if thread else title}｜{kind}'
            url = f'{base}/#thread={quote(tid)}' if tid else base + '/'
            text = f'{header}\n{summary}\n{url}\n回复此消息或发送「#{tid[:12]} 内容」继续对话。'
        results = []
        for cfg in self._config['instances']:
            name = cfg['type']
            if channel_filter not in ('all', name) or (instance_id and cfg['id'] != instance_id):
                continue
            ready = self._configured(name, cfg) and bool(cfg.get('push_target')) and self._push_allowed(cfg, event)
            bypass_enabled = _ignore_enabled and (channel_filter != 'all' or bool(instance_id))
            if not bypass_enabled:
                ready = ready and cfg['enabled'] and cfg['push_enabled'] and cfg.get('push_scope') != 'off'
            if not ready:
                continue
            item = {'instance_id': cfg['id'], 'channel': name, 'ok': False}
            try:
                if name == 'wechat':
                    token, expired = self._context_for(cfg, cfg['push_target'])
                    if not token or expired:
                        self._expire_wechat(cfg['id'])
                        hint = ('个人微信尚未启用且上下文令牌缺失，请先开启实例开关，再在微信中发送消息刷新'
                                if not cfg['enabled'] else
                                '微信上下文令牌缺失或已过期，请在微信中向机器人发送任意消息刷新')
                        raise IMProtocolError('context_token_expired', hint)
                result = await self._send(cfg['push_target'], text, channel=name, instance_id=cfg['id'])
                item['ok'] = True
                sent_id = ''
                if isinstance(result, dict):
                    sent_id = str(result.get('message_id') or result.get('id') or
                                  (result.get('data') or {}).get('message_id') if isinstance(result.get('data'), dict)
                                  else result.get('message_id') or result.get('id') or '')
                if sent_id and tid:
                    self._state.setdefault('push_messages', {})[f'{cfg["id"]}:{sent_id}'] = tid
                    recent = self._state.setdefault('recent_push', {}).setdefault(
                        f'{cfg["id"]}:{name}:{cfg["push_target"]}', [])
                    recent[:] = [candidate for candidate in recent if candidate != tid]
                    recent.insert(0, tid)
                    del recent[20:]
                    if event.get('questions') or event.get('event_type') == 'needs_confirm':
                        self._state.setdefault('pending_questions', {})[tid] = copy.deepcopy(event)
                self._set_runtime(cfg['id'], status='connected', connected=True, last_error='', last_ok_at=time.time())
            except Exception as exc:
                item['error'] = self._error_text(exc)
                self._set_runtime(cfg['id'], status='error', connected=False,
                                  last_error=item['error'], last_error_at=time.time())
            results.append(item)
        self._save_state()
        return results

    async def send_test(self, channel: str = 'all', instance_id: str = '', force: bool = False) -> dict:
        event = {'title': 'CrewDeck IM 测试', 'body': '这是一条 IM 通道测试消息。', 'scope': 'test'}
        results = await self.deliver_push_event(event, channel_filter=channel, instance_id=instance_id,
                                                 _ignore_enabled=force or channel != 'all')
        if not results:
            cfg = self._instance_by_id(instance_id) if instance_id else None
            error = '实例不存在'
            if not instance_id or cfg:
                error = '通道未配置、未设置推送目标或未启用推送'
            results = [{'instance_id': instance_id, 'channel': channel, 'ok': False, 'error': error}]
        if force and all(r['ok'] for r in results):
            for result in results:
                result['warning'] = '强制试发已绕过 enabled/push_enabled 检查，请确认这是你的预期。'
        ok = all(r['ok'] for r in results)
        result = {'ok': ok, 'results': results}
        if not ok:
            result['error'] = '；'.join(r.get('error') or '发送失败' for r in results if not r['ok'])
        return result

    async def verify_instance(self, instance_id: str, payload: dict | None = None) -> dict:
        cfg = self._instance_by_id(instance_id)
        if not cfg:
            raise ValueError('实例不存在')
        payload = payload if isinstance(payload, dict) else {}
        if cfg['type'] == 'feishu':
            temporary = dict(cfg)
            for key in ('domain', 'app_id', 'app_secret'):
                if payload.get(key):
                    temporary[key] = self._text(payload[key], key, 4096)
            if temporary['domain'] not in ('feishu', 'lark'):
                raise ValueError('飞书域无效')
            bot = await self.adapters['feishu'].verify_app(temporary['app_id'], temporary['app_secret'],
                                                           domain=temporary['domain'])
            secret_changed = bool(payload.get('app_secret')) and temporary['app_secret'] != cfg['app_secret']
            bot_name = str(bot.get('app_name') or bot.get('name') or bot.get('bot_name') or '')
            if not secret_changed:
                cfg['bot_name'] = bot_name
                self._save_config()
            return {'ok': True, 'instance_id': instance_id, 'channel': 'feishu', 'info': bot,
                    'bot_name': bot_name, 'message': '飞书凭据验证通过。'}
        if cfg['type'] == 'telegram':
            temporary = dict(cfg)
            for key in ('bot_token', 'proxy_url'):
                if payload.get(key):
                    temporary[key] = self._text(payload[key], key, 4096)
            bot = await self.adapters['telegram'].get_me(temporary['bot_token'], proxy_url=temporary.get('proxy_url', ''))
            token_changed = bool(payload.get('bot_token')) and temporary['bot_token'] != cfg['bot_token']
            username = str(bot.get('username') or '')
            if not token_changed:
                cfg['bot_username'] = username
                self._save_config()
            return {'ok': True, 'instance_id': instance_id, 'channel': 'telegram', 'info': bot,
                    'bot_username': username, 'message': 'Telegram 凭据验证通过。'}
        raise ValueError('仅支持验证 feishu 或 telegram 实例')

    async def verify_channel(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError('验证参数必须是对象')
        channel = payload.get('channel')
        if channel not in _CHANNELS:
            raise ValueError('仅支持验证 feishu 或 telegram')
        instance_id = str(payload.get('instance_id') or '')
        cfg = self._instance_by_id(instance_id) if instance_id else self._primary(channel)
        return await self.verify_instance(cfg['id'], payload)

    # ------------------------------------------------------------------
    # 单主调度、原子租约与轮询
    # ------------------------------------------------------------------
    def _schedule_reconcile(self) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if self._stopped or any(not task.done() for task in self._reconcile_tasks):
            return
        task = loop.create_task(self._reconcile_workers(), name='im-reconcile')
        self._reconcile_tasks.add(task)
        task.add_done_callback(self._reconcile_tasks.discard)

    def start(self) -> None:
        if self._supervisor and not self._supervisor.done():
            return
        self._stopped = False
        self._supervisor = asyncio.create_task(self._supervisor_loop(), name='im-supervisor')

    async def _supervisor_loop(self) -> None:
        while not self._stopped:
            try:
                if self._reload_external_config():
                    self._sync_channels(self._config)
                if not self._leader or time.time() - self._last_lease >= 10:
                    self._last_lease = time.time()
                    self._acquire_or_renew()
                await self._reconcile_workers()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception('IM 调度循环异常')
            await asyncio.sleep(1)

    def _acquire_or_renew(self) -> None:
        acquire = getattr(self.db, 'acquire_setting_lease_atomic', None)
        if callable(acquire):
            acquired, lease = acquire(_LEASE_KEY, HUB_INSTANCE_ID, HUB_SLOT, os.getpid(), _LEASE_TTL)
            self._leader = acquired
            return
        # 旧 db 兼容路径；真实数据库始终走上面的原子租约。
        now = time.time()
        lease = self.db.get_setting(_LEASE_KEY, {})
        lease = lease if isinstance(lease, dict) else {}
        mine = lease.get('instance_id') == HUB_INSTANCE_ID
        alive = _safe_float(lease.get('expires_at')) > now
        if alive and not mine:
            try:
                os.kill(int(lease.get('pid') or 0), 0)
            except (ValueError, TypeError, ProcessLookupError, PermissionError):
                alive = False
        self._leader = mine or not alive
        if self._leader:
            self.db.set_setting(_LEASE_KEY, {'instance_id': HUB_INSTANCE_ID, 'pid': os.getpid(),
                'slot': HUB_SLOT, 'acquired_at': lease.get('acquired_at') if mine else now, 'expires_at': now + _LEASE_TTL})

    def _worker_fingerprint(self, instance_id: str) -> tuple:
        cfg = self._instance_by_id(instance_id) or {}
        keys = {'wechat': ('token', 'base_url', 'ilink_bot_id', 'ilink_user_id'),
                'feishu': ('app_id', 'app_secret', 'domain'),
                'telegram': ('bot_token', 'proxy_url')}[cfg.get('type', '')]
        return tuple(str(cfg.get(key) or '') for key in keys)

    async def _reconcile_workers(self) -> None:
        if not self._leader or self._stopped:
            await self._stop_workers()
            return
        enabled = {i['id'] for i in self._config['instances'] if i['enabled'] and self._configured(i['type'], i)}
        for iid, task in list(self._workers.items()):
            if iid not in enabled:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                self._workers.pop(iid, None)
                self._worker_fingerprints.pop(iid, None)
        for cfg in self._config['instances']:
            iid, name = cfg['id'], cfg['type']
            if iid not in enabled:
                continue
            task = self._workers.get(iid)
            fingerprint = self._worker_fingerprint(iid)
            if task and not task.done() and self._worker_fingerprints.get(iid) != fingerprint:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                self._workers.pop(iid, None)
                self._worker_fingerprints.pop(iid, None)
                task = None
            if task is None or task.done():
                self._set_runtime(iid, status='connecting', connected=False, last_error='', started_at=time.time())
                coro = self._run_feishu(cfg['id']) if name == 'feishu' else self._poll(cfg['id'])
                self._workers[iid] = asyncio.create_task(coro, name=f'im-{iid}')
                self._worker_fingerprints[iid] = fingerprint

    async def _poll(self, instance_id: str) -> None:
        backoff = 1
        while not self._stopped and self._leader:
            cfg = self._instance_by_id(instance_id)
            if not cfg or not cfg['enabled'] or not self._configured(cfg['type'], cfg):
                return
            channel = cfg['type']
            try:
                adapter = self.adapters[channel]
                next_cursor: Any = None
                if channel == 'telegram':
                    offset = int(self._state.setdefault('telegram_offset', {}).get(instance_id, 0) or 0)
                    messages, next_cursor = await adapter.get_updates(cfg['bot_token'], offset=offset,
                                                                       proxy_url=cfg.get('proxy_url', ''))
                else:
                    buf = self._state.setdefault('wechat_buf', {}).get(instance_id, '')
                    messages, next_cursor = await adapter.get_updates(cfg['token'], base_url=cfg['base_url'],
                                                                       get_updates_buf=buf)
                all_ok = True
                for message in messages:
                    try:
                        await self.handle_inbound_message(message)
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        all_ok = False
                        logger.warning('IM 单条消息处理失败（instance=%s）', instance_id, exc_info=True)
                if all_ok:
                    if channel == 'telegram':
                        self._state['telegram_offset'][instance_id] = next_cursor
                    else:
                        self._state['wechat_buf'][instance_id] = next_cursor
                self._set_runtime(instance_id, connected=True, status='connected', last_error='', last_ok_at=time.time())
                backoff = 1
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._set_runtime(instance_id, connected=False, status='error',
                                  last_error=self._error_text(exc), last_error_at=time.time())
                backoff = min(backoff * 2, 60)
                await asyncio.sleep(backoff)

    async def _run_feishu(self, instance_id: str) -> None:
        while not self._stopped and self._leader:
            cfg = self._instance_by_id(instance_id)
            if not cfg or not cfg['enabled'] or not self._configured('feishu', cfg):
                return
            runner = None
            try:
                async def on_message(message):
                    message.instance_id = instance_id
                    return await self.handle_inbound_message(message)
                runner = self.ws_runner_factory(cfg['app_id'], cfg['app_secret'], on_message,
                    domain=cfg['domain'], on_status=lambda ok, error='': self._set_runtime(
                        instance_id, connected=ok, status='connected' if ok else 'reconnecting',
                        last_error=error, **({'last_error_at': time.time()} if error else {})))
                self._ws_runners[instance_id] = runner
                runner.start()
                while not self._stopped and self._leader and cfg['enabled']:
                    await asyncio.sleep(1)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._set_runtime(instance_id, connected=False, status='error',
                                  last_error=self._error_text(exc), last_error_at=time.time())
                await asyncio.sleep(5)
            finally:
                if runner is not None:
                    try:
                        await self._maybe_await(runner.stop())
                    except Exception:
                        pass
                self._ws_runners.pop(instance_id, None)

    async def _stop_workers(self) -> None:
        tasks = [task for task in self._workers.values() if not task.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._workers.clear()
        self._worker_fingerprints.clear()
        runners = list(self._ws_runners.values())
        self._ws_runners.clear()
        for runner in runners:
            try:
                await self._maybe_await(runner.stop())
            except Exception:
                pass
        for cfg in self._config['instances']:
            self._set_runtime(cfg['id'], connected=False, status='stopped')

    async def stop(self) -> None:
        if self._stopped and (self._supervisor is None or self._supervisor.done()):
            release = getattr(self.db, 'release_setting_lease_atomic', None)
            if callable(release):
                release(_LEASE_KEY, HUB_INSTANCE_ID)
            elif (self.db.get_setting(_LEASE_KEY, {}) or {}).get('instance_id') == HUB_INSTANCE_ID:
                self.db.set_setting(_LEASE_KEY, {})
            return
        self._stopped = True
        self._leader = False
        pending = list(self._reconcile_tasks) + list(self._question_tasks.values())
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        self._reconcile_tasks.clear()
        self._question_tasks.clear()
        if self._supervisor:
            self._supervisor.cancel()
            await asyncio.gather(self._supervisor, return_exceptions=True)
            self._supervisor = None
        await self._stop_workers()
        await asyncio.gather(*(adapter.close() for adapter in self.adapters.values()), return_exceptions=True)
        release = getattr(self.db, 'release_setting_lease_atomic', None)
        if callable(release):
            release(_LEASE_KEY, HUB_INSTANCE_ID)
        elif (self.db.get_setting(_LEASE_KEY, {}) or {}).get('instance_id') == HUB_INSTANCE_ID:
            self.db.set_setting(_LEASE_KEY, {})
