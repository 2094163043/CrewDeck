"""IM 通道调度核心：配置、配对、会话、单主轮询与统一推送。"""
from __future__ import annotations

import asyncio
import copy
import functools
import inspect
import logging
import os
import secrets
import string
import time
from collections import OrderedDict
from typing import Any
from urllib.parse import quote

from .config import DEFAULT_WORKSPACES, ENGINE_SPECS, HUB_INSTANCE_ID, HUB_SLOT, merge_workspaces
from .im_protocols import (FeishuWSRunner, IMProtocolError, InboundIMMessage,
                           mask_secret, validate_http_url)

logger = logging.getLogger(__name__)
_CHANNELS = ('wechat', 'feishu', 'telegram')
_CONFIG_KEY = 'im_channels_config'
_STATE_KEY = 'im_channels_state'
_LEASE_KEY = 'im_channels_leader_lease'
_LEASE_TTL = 25.0
_PUBLIC_BASE = os.environ.get('HUB_PUBLIC_BASE_URL', '').rstrip('/')


def _defaults() -> dict:
    return {'engine': 'auto', 'model': '', 'effort': '', 'workspace_dir': '',
            'permission_mode': 'auto'}


def _channel_defaults() -> dict:
    return {
        'wechat': {'enabled': False, 'push_enabled': True, 'chat_enabled': True,
                   'base_url': 'https://ilinkai.weixin.qq.com', 'token': '', 'ilink_bot_id': '',
                   'ilink_user_id': '', 'allow_users': [], 'push_target': ''},
        'feishu': {'enabled': False, 'push_enabled': True, 'chat_enabled': True,
                   'domain': 'feishu', 'app_id': '', 'app_secret': '', 'bot_name': '',
                   'allow_users': [], 'push_target': '', 'push_target_type': 'open_id'},
        'telegram': {'enabled': False, 'push_enabled': True, 'chat_enabled': True,
                     'bot_token': '', 'bot_username': '', 'proxy_url': '',
                     'allow_users': [], 'push_target': ''},
    }


def _runtime() -> dict:
    return {'status': 'stopped', 'connected': False, 'last_ok_at': 0.0, 'last_error': '',
            'inbound_count': 0, 'outbound_count': 0, 'rejected_count': 0, 'started_at': 0.0}


class IMChannelManager:
    """所有配置和运行状态均保存在 settings 表，不新增数据库结构。"""

    def __init__(self, db, runner, *, telegram_adapter=None, wechat_adapter=None,
                 feishu_adapter=None, ws_runner_factory=None, action_gate=None):
        self.db, self.runner = db, runner
        # 动作审批闸门：显式注入优先；未注入时按需经 db 兜底构造（见 _action_gate）。
        self.action_gate = action_gate
        self._gate_fallback = None
        # 延迟导入，避免无 IM 适配器依赖时影响核心模块导入。
        from .im_protocols import FeishuAdapter, TelegramAdapter, WeChatILinkAdapter
        self.adapters = {'telegram': telegram_adapter or TelegramAdapter(),
                         'wechat': wechat_adapter or WeChatILinkAdapter(),
                         'feishu': feishu_adapter or FeishuAdapter()}
        self.ws_runner_factory = ws_runner_factory or FeishuWSRunner
        self._config = self._merge(self.db.get_setting(_CONFIG_KEY, {}))
        self._state = self._merge_state(self.db.get_setting(_STATE_KEY, {}))
        self._stopped = False
        self._supervisor: asyncio.Task | None = None
        self._workers: dict[str, asyncio.Task] = {}
        self._worker_fingerprints: dict[str, tuple] = {}
        self._reconcile_tasks: set[asyncio.Task] = set()
        self._ws_runner: Any = None
        self._leader = False
        self._last_lease = 0.0
        self._seen: OrderedDict[tuple[str, str], None] = OrderedDict()
        self._qr_sessions: dict[str, dict] = {}
        self._save_config()
        self._save_state()

    @staticmethod
    def _merge(saved: Any) -> dict:
        config = {'defaults': _defaults(), 'channels': _channel_defaults()}
        if isinstance(saved, dict):
            if isinstance(saved.get('defaults'), dict):
                config['defaults'].update(copy.deepcopy(saved['defaults']))
            channels = saved.get('channels')
            if isinstance(channels, dict):
                for name in _CHANNELS:
                    if isinstance(channels.get(name), dict):
                        config['channels'][name].update(copy.deepcopy(channels[name]))
            config['default_workspace'] = str(saved.get('default_workspace') or '')
        return config

    @staticmethod
    def _merge_state(saved: Any) -> dict:
        state = {'active_threads': {}, 'telegram_offset': 0, 'wechat_buf': '',
                 'wechat_context_token': '', 'wechat_context_token_updated_at': 0.0,
                 'wechat_context_token_expired': False,
                 'pairing': {'code': '', 'channel': 'any', 'expires_at': 0.0},
                 'runtime': {name: _runtime() for name in _CHANNELS}}
        if isinstance(saved, dict):
            for key, value in saved.items():
                if key in state and key != 'runtime':
                    state[key] = copy.deepcopy(value)
            if not isinstance(state['active_threads'], dict):
                state['active_threads'] = {}
            old_runtime = saved.get('runtime')
            if isinstance(old_runtime, dict):
                for name in _CHANNELS:
                    if isinstance(old_runtime.get(name), dict):
                        state['runtime'][name].update(copy.deepcopy(old_runtime[name]))
        return state

    def _save_config(self) -> None:
        self.db.set_setting(_CONFIG_KEY, self._config)

    def _save_state(self) -> None:
        self.db.set_setting(_STATE_KEY, self._state)

    def _workspaces(self) -> list[dict]:
        custom = self.db.get_setting('custom_workspaces')
        try:
            return merge_workspaces(custom if isinstance(custom, list) else None)
        except ValueError:
            return [dict(ws) for ws in DEFAULT_WORKSPACES]

    def _configured(self, name: str, cfg: dict | None = None) -> bool:
        cfg = cfg or self._config['channels'][name]
        if name == 'wechat':
            return bool(cfg.get('token') and cfg.get('ilink_bot_id') and cfg.get('ilink_user_id'))
        if name == 'feishu':
            return bool(cfg.get('app_id') and cfg.get('app_secret'))
        return bool(cfg.get('bot_token'))

    def get_public_config(self) -> dict:
        lease = self.db.get_setting(_LEASE_KEY, {})
        leader = bool(self._leader or (isinstance(lease, dict) and
                         lease.get('instance_id') == HUB_INSTANCE_ID and
                         float(lease.get('expires_at') or 0) > time.time()))
        pairing = self._state.get('pairing') or {}
        active = bool(pairing.get('code') and float(pairing.get('expires_at') or 0) > time.time())
        defaults = copy.deepcopy(self._config['defaults'])
        defaults['workspace_dir'] = self._workspace(defaults.get('workspace_dir') or
                                                     self._config.get('default_workspace'))
        result = {'ok': True, 'leader': leader,
                  'leader_slot': str((lease or {}).get('slot') or HUB_SLOT) if isinstance(lease, dict) else HUB_SLOT,
                  'defaults': defaults,
                  'pairing': {'active': active, 'code': pairing.get('code', '') if active else '',
                              'channel': pairing.get('channel', 'any') if active else 'any',
                              'expires_at': float(pairing.get('expires_at') or 0)},
                  'channels': {}}
        for name in _CHANNELS:
            cfg, runtime = self._config['channels'][name], self._state['runtime'][name]
            item = {key: copy.deepcopy(cfg.get(key)) for key in
                    ('enabled', 'push_enabled', 'chat_enabled', 'allow_users', 'push_target')}
            item.update(configured=self._configured(name, cfg), runtime=copy.deepcopy(runtime))
            if name == 'wechat':
                item.update(base_url=cfg.get('base_url'), ilink_bot_id=cfg.get('ilink_bot_id'),
                            ilink_user_id=cfg.get('ilink_user_id'), token_masked=mask_secret(cfg.get('token', '')),
                            context_token_ready=bool(self._state.get('wechat_context_token')) and
                                                not self._state.get('wechat_context_token_expired'),
                            context_token_updated_at=float(self._state.get('wechat_context_token_updated_at') or 0),
                            context_token_expired=bool(self._state.get('wechat_context_token_expired')))
            elif name == 'feishu':
                item.update(domain=cfg.get('domain'), app_id=cfg.get('app_id'),
                            app_secret_configured=bool(cfg.get('app_secret')),
                            app_secret_masked=mask_secret(cfg.get('app_secret', '')),
                            bot_name=cfg.get('bot_name'), push_target_type=cfg.get('push_target_type'))
            else:
                item.update(bot_token_configured=bool(cfg.get('bot_token')),
                            bot_token_masked=mask_secret(cfg.get('bot_token', '')),
                            bot_username=cfg.get('bot_username'), proxy_url=cfg.get('proxy_url'))
            result['channels'][name] = item
        return result

    def _workspace(self, requested: str = '') -> str:
        items = self._workspaces()
        paths = [str(item.get('path') or '') for item in items]
        return requested if requested in paths else (paths[0] if paths else str(DEFAULT_WORKSPACES[0]['path']))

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

    def update_config(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError('配置必须是对象')
        config = copy.deepcopy(self._config)
        if 'defaults' in payload:
            patch = payload['defaults']
            if not isinstance(patch, dict):
                raise ValueError('默认路由配置必须是对象')
            for key in ('model', 'effort'):
                if key in patch:
                    config['defaults'][key] = self._text(patch[key], key, 300)
            for key, choices in (('engine', set(ENGINE_SPECS) | {'auto'}), ('permission_mode', {'auto', 'plan'})):
                if key in patch:
                    value = self._text(patch[key], key, 80, required=True)
                    if value not in choices:
                        raise ValueError(f'{key} 不在允许的枚举范围内')
                    config['defaults'][key] = value
            if 'workspace_dir' in patch:
                workspace = self._text(patch['workspace_dir'], '默认工作区', 2048, required=True)
                if workspace not in {str(w['path']) for w in self._workspaces()}:
                    raise ValueError('默认工作区不在允许的工作区列表内')
                config['defaults']['workspace_dir'] = workspace
        if 'default_workspace' in payload:
            value = self._text(payload['default_workspace'], '默认工作区', 2048, required=True)
            if value not in {str(w['path']) for w in self._workspaces()}:
                raise ValueError('默认工作区不在允许的工作区列表内')
            config['default_workspace'] = value
        for name in _CHANNELS:
            if name not in payload:
                continue
            patch = payload[name]
            if not isinstance(patch, dict):
                raise ValueError(f'{name} 配置必须是对象')
            target = config['channels'][name]
            for key in ('enabled', 'push_enabled', 'chat_enabled', 'clear_secret', 'clear_token'):
                if key in patch:
                    if not isinstance(patch[key], bool):
                        raise ValueError(f'{name}.{key} 必须是布尔值')
                    if not key.startswith('clear_'):
                        target[key] = patch[key]
            if 'allow_users' in patch:
                users = patch['allow_users']
                if not isinstance(users, list) or any(not isinstance(u, str) for u in users):
                    raise ValueError('白名单必须是字符串数组')
                target['allow_users'] = list(dict.fromkeys(u.strip() for u in users if u.strip()))
            if 'push_target' in patch:
                target['push_target'] = self._text(patch['push_target'], '推送目标', 300)
            if name == 'wechat':
                if 'base_url' in patch:
                    target['base_url'] = self._text(patch['base_url'], 'iLink 服务地址', 2048, required=True)
                    try:
                        validate_http_url(target['base_url'], https_only=True)
                    except IMProtocolError as exc:
                        raise ValueError(str(exc)) from exc
                if patch.get('clear_token'):
                    target['token'] = ''
                    self._state.update(wechat_context_token='', wechat_context_token_updated_at=0.0,
                                       wechat_context_token_expired=False)
            elif name == 'feishu':
                if 'domain' in patch and patch['domain'] not in ('feishu', 'lark'):
                    raise ValueError('飞书域仅支持 feishu 或 lark')
                if 'push_target_type' in patch and patch['push_target_type'] not in ('open_id', 'chat_id'):
                    raise ValueError('飞书推送目标类型仅支持 open_id 或 chat_id')
                for key in ('domain', 'push_target_type'):
                    if key in patch:
                        target[key] = patch[key]
                for key in ('app_id', 'app_secret'):
                    if key in patch:
                        value = self._text(patch[key], key, 4096)
                        # 留空表示保留原密钥，只有 clear_secret 才显式清空。
                        if value:
                            target[key] = value
                if patch.get('clear_secret'):
                    target['app_secret'] = ''
            else:
                if 'proxy_url' in patch:
                    target['proxy_url'] = self._text(patch['proxy_url'], '代理地址', 2048)
                    if target['proxy_url']:
                        try:
                            validate_http_url(target['proxy_url'])
                        except IMProtocolError as exc:
                            raise ValueError(str(exc)) from exc
                if 'bot_token' in patch:
                    value = self._text(patch['bot_token'], '机器人令牌', 4096)
                    # 留空表示保留原令牌，只有 clear_token 才显式清空。
                    if value:
                        target['bot_token'] = value
                if patch.get('clear_token'):
                    target['bot_token'] = ''
        self._config = config
        self._save_config()
        self._save_state()
        self._schedule_reconcile()
        return self.get_public_config()

    def _schedule_reconcile(self) -> None:
        """在运行中的事件循环安排受追踪的同步任务，无循环时留给 supervisor。"""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if self._stopped or any(not task.done() for task in self._reconcile_tasks):
            return
        task = loop.create_task(self._reconcile_workers(), name='im-reconcile')
        self._reconcile_tasks.add(task)
        task.add_done_callback(self._reconcile_tasks.discard)

    def generate_pair_code(self, channel: str = 'any', ttl_sec: int = 600) -> dict:
        if channel not in ('any', *_CHANNELS):
            raise ValueError('配对通道无效')
        if isinstance(ttl_sec, bool) or not isinstance(ttl_sec, int) or not 30 <= ttl_sec <= 3600:
            raise ValueError('配对码有效期必须在 30 到 3600 秒之间')
        alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
        code = ''.join(secrets.choice(alphabet) for _ in range(6))
        expires = time.time() + ttl_sec
        self._state['pairing'] = {'code': code, 'channel': channel, 'expires_at': expires}
        self._save_state()
        return {'ok': True, 'code': code, 'channel': channel, 'expires_at': expires, 'ttl_sec': ttl_sec}

    async def handle_inbound_message(self, msg: InboundIMMessage) -> None:
        if not isinstance(msg, InboundIMMessage) or msg.channel not in _CHANNELS:
            raise ValueError('入站消息通道无效')
        if msg.message_id:
            key = (msg.channel, msg.message_id)
            if key in self._seen:
                return
            self._seen[key] = None
            while len(self._seen) > 512:
                self._seen.popitem(last=False)
        runtime = self._state['runtime'][msg.channel]
        runtime['inbound_count'] = int(runtime.get('inbound_count') or 0) + 1
        self._save_state()
        if msg.channel == 'wechat' and msg.context_token:
            self._state.update(wechat_context_token=msg.context_token,
                               wechat_context_token_updated_at=time.time(),
                               wechat_context_token_expired=False)
            self._save_state()
        cfg = self._config['channels'][msg.channel]
        text = msg.text.strip()
        if text.startswith('/pair'):
            await self._pair_message(msg, cfg)
            return
        allowed = {str(u) for u in cfg.get('allow_users', [])}
        if msg.sender_id not in allowed and msg.chat_id not in allowed:
            runtime['rejected_count'] = int(runtime.get('rejected_count') or 0) + 1
            self._save_state()
            return
        if not cfg.get('chat_enabled'):
            return
        reply_id = msg.message_id
        if text.startswith('/help'):
            await self._send(msg.chat_id or msg.sender_id,
                             '可用命令：\n/help 命令帮助\n/new [标题] 新建会话\n/status 查看状态\n'
                             '/threads 最近会话\n/use <编号或会话ID> 切换会话\n'
                             '/engine [引擎名] 查看或切换引擎\n/stop 停止当前任务\n'
                             '/approve <审批码> 批准动作审批\n/reject <审批码> 拒绝动作审批\n'
                             '（也可直接发送：批准 <审批码> / 拒绝 <审批码>）', msg, reply_id)
            return
        if text.startswith('/new'):
            title = text[4:].strip()[:80] or 'IM 新对话'
            thread = self._new_thread(title, msg=msg)
            await self._send(msg.chat_id or msg.sender_id, f'已新建并切换会话：{title}', msg, reply_id)
            return
        if text.startswith('/status'):
            await self._send(msg.chat_id or msg.sender_id, self._status_text(), msg, reply_id)
            return
        if text.startswith('/threads'):
            lines = [f'{i}. {t["id"][:12]} · {t.get("title") or "未命名"}' for i, t in
                     enumerate(self.db.list_threads(limit=8), 1)]
            await self._send(msg.chat_id or msg.sender_id, '最近会话：\n' + ('\n'.join(lines) or '暂无会话'), msg, reply_id)
            return
        if text.startswith('/use'):
            choice = text[4:].strip()
            threads = self.db.list_threads(limit=8)
            chosen = next((t for i, t in enumerate(threads, 1) if choice in (str(i), t['id'], t['id'][:12])), None)
            if not chosen and choice.isdigit():
                chosen = self.db.get_thread(choice)
            if not chosen:
                await self._send(msg.chat_id or msg.sender_id, '未找到指定会话。', msg, reply_id)
                return
            self._state['active_threads'][self._peer(msg)] = chosen['id']
            self._save_state()
            await self._send(msg.chat_id or msg.sender_id, f'已切换会话：{chosen["id"][:12]}', msg, reply_id)
            return
        if text.startswith('/engine'):
            engine = text[7:].strip()
            if engine:
                if engine not in ENGINE_SPECS:
                    await self._send(msg.chat_id or msg.sender_id, '不支持的引擎。', msg, reply_id)
                    return
                self._config['defaults']['engine'] = engine
                self._save_config()
            await self._send(msg.chat_id or msg.sender_id,
                             f'默认引擎：{self._config["defaults"]["engine"]}', msg, reply_id)
            return
        if text.startswith('/stop'):
            tid = self._active_thread(msg)
            if not tid:
                await self._send(msg.chat_id or msg.sender_id, '当前没有绑定会话。', msg, reply_id)
                return
            stop = getattr(self.runner, 'stop_turn', None) or getattr(self.runner, 'stop_thread', None)
            await self._maybe_await(stop(tid))
            await self._send(msg.chat_id or msg.sender_id, '已请求停止当前会话任务。', msg, reply_id)
            return
        # 薄接入动作审批快捷指令：/stop 之后、落入普通对话之前解析
        # /approve <审批码> / /reject <审批码> 与中文 批准/拒绝，命中即回执不触发对话。
        approval_reply = self._approval_reply(text, msg.channel)
        if approval_reply is not None:
            await self._send(msg.chat_id or msg.sender_id, approval_reply, msg, reply_id)
            return
        tid = self._active_thread(msg)
        if not tid:
            first_line = next((line.strip() for line in text.splitlines() if line.strip()), 'IM 新对话')
            tid = self._new_thread(first_line[:40], msg=msg)['id']
        defaults = self._config['defaults']
        engine = self._engine(defaults.get('engine'))
        options = dict(engine=engine, model=defaults.get('model', ''), effort=defaults.get('effort', ''),
                       permission_mode=defaults.get('permission_mode', 'auto'),
                       workspace_dir=self._workspace(defaults.get('workspace_dir') or self._config.get('default_workspace')))
        if self.runner.is_running(tid):
            await self.runner.enqueue_turn(tid, text, **options)
            await self._send(msg.chat_id or msg.sender_id, '当前会话正在运行，消息已加入队列。', msg, reply_id)
            return
        if msg.channel == 'telegram':
            await self.adapters['telegram'].send_chat_action(self._config['channels']['telegram']['bot_token'],
                                                             msg.chat_id, proxy_url=self._config['channels']['telegram']['proxy_url'])
        callback = functools.partial(self._on_done, thread_id=tid, target=msg.chat_id or msg.sender_id,
                                     channel=msg.channel, reply_id=reply_id)
        try:
            await self.runner.start_turn(tid, text, on_turn_finished=callback, suppress_push=True, **options)
        except Exception as exc:
            await self._send(msg.chat_id or msg.sender_id, f'任务启动失败：{self._error_text(exc)}', msg, reply_id)

    def _action_gate(self):
        """按需获取动作审批闸门：显式注入优先，否则基于 db 兜底构造并缓存。"""
        if self.action_gate is not None:
            return self.action_gate
        if self._gate_fallback is None:
            from .action_gate import ActionGateManager
            self._gate_fallback = ActionGateManager(self.db)
        return self._gate_fallback

    def _approval_reply(self, text: str, channel: str) -> str | None:
        """解析并执行 IM 审批指令，返回简明中文回执；非审批指令返回 None。

        命中 /approve /reject 或中文 批准/拒绝 后直接拍板对应审批单；
        解析与执行任何异常都收敛为回执文本，绝不把异常抛回消息循环。
        """
        try:
            parsed = self._action_gate().parse_im_approval_command(text)
        except Exception:
            return None
        if parsed is None:
            return None
        action, code, note = parsed
        try:
            if action == 'approve':
                result = self._action_gate().approve(code, channel=channel, note=note)
            else:
                result = self._action_gate().reject(code, channel=channel, note=note)
        except Exception as exc:
            return f'审批 {code} 处理失败：{exc}'
        if not result.get('ok'):
            return f'审批 {code} 处理失败：{result.get("error") or "审批单不存在"}'
        approval = result.get('approval') or {}
        title = str(approval.get('title') or '').strip()
        title_part = f'（{title}）' if title else ''
        if result.get('already_decided'):
            status = str(result.get('status') or approval.get('status') or '')
            return f'审批 {code}{title_part} 已处理过（{status or "已办结"}），本次未变更。'
        verb = '已批准' if action == 'approve' else '已拒绝'
        if result.get('executed'):
            return f'审批 {code}{title_part}{verb}并已执行。'
        return f'审批 {code}{title_part}{verb}。'

    def _peer(self, msg: InboundIMMessage) -> str:
        return f'{msg.channel}:{msg.chat_id or msg.sender_id}'

    def _active_thread(self, msg: InboundIMMessage) -> str:
        tid = self._state['active_threads'].get(self._peer(msg), '')
        return tid if tid and self.db.get_thread(tid) else ''

    def _new_thread(self, title: str, msg: InboundIMMessage | None = None) -> dict:
        defaults = self._config['defaults']
        thread = self.db.create_thread(title=title[:80], workspace_dir=self._workspace(
            defaults.get('workspace_dir') or self._config.get('default_workspace')),
            preferred_engine=self._engine(defaults.get('engine')), preferred_model=defaults.get('model', ''),
            preferred_effort=defaults.get('effort', ''), permission_mode=defaults.get('permission_mode', 'auto'))
        if msg is not None:
            self._state['active_threads'][self._peer(msg)] = thread['id']
            self._save_state()
        return thread

    def _engine(self, configured: str) -> str:
        if configured and configured != 'auto':
            return configured
        for key in ('default_engine', 'main_engine'):
            saved = self.db.get_setting(key, '')
            if isinstance(saved, str) and saved in ENGINE_SPECS:
                return saved
        # 按引擎表顺序选择首个具有默认登录态的引擎，最后回退 AGY。
        for name in ENGINE_SPECS:
            try:
                from .engine_accounts import default_account_logged_in
                if default_account_logged_in(self.db, name):
                    return name
            except Exception:
                continue
        return 'agy' if 'agy' in ENGINE_SPECS else next(iter(ENGINE_SPECS), 'agy')

    async def _pair_message(self, msg: InboundIMMessage, cfg: dict) -> None:
        parts = msg.text.strip().split()
        pair = self._state.get('pairing') or {}
        code = parts[1].upper() if len(parts) == 2 else ''
        if not code or float(pair.get('expires_at') or 0) <= time.time() or pair.get('channel') not in ('any', msg.channel):
            await self._send(msg.chat_id or msg.sender_id, '配对码无效或已过期，请重新生成。', msg, msg.message_id)
            return
        if code != str(pair.get('code') or ''):
            await self._send(msg.chat_id or msg.sender_id, '配对码无效或已过期，请重新生成。', msg, msg.message_id)
            return
        uid = msg.chat_id or msg.sender_id
        if msg.channel == 'feishu':
            private = msg.sender_id.startswith('ou_') and msg.chat_type not in ('group', 'chat')
            uid = msg.sender_id if private else msg.chat_id
            if private:
                cfg['push_target_type'] = 'open_id'
            elif msg.chat_id:
                cfg['push_target_type'] = 'chat_id'
        cfg['allow_users'] = list(dict.fromkeys([*(cfg.get('allow_users') or []), uid]))
        if not cfg.get('push_target'):
            cfg['push_target'] = uid
        self._state['pairing'] = {'code': '', 'channel': 'any', 'expires_at': 0.0}
        self._save_config()
        self._save_state()
        await self._send(msg.chat_id or msg.sender_id, '绑定成功，已加入白名单并设置默认推送目标。', msg, msg.message_id)

    def _status_text(self) -> str:
        defaults = self._config['defaults']
        lines = [f'引擎：{defaults.get("engine")}', f'工作区：{self._workspace(defaults.get("workspace_dir"))}']
        for name in _CHANNELS:
            runtime = self._state['runtime'][name]
            lines.append(f'{name}：{"已连接" if runtime.get("connected") else "未连接"}')
        return '\n'.join(lines)

    @staticmethod
    def _error_text(exc: Exception) -> str:
        if isinstance(exc, IMProtocolError):
            return exc.message
        return str(exc) or '未知错误'

    @staticmethod
    async def _maybe_await(value):
        return await value if inspect.isawaitable(value) else value

    def _expire_wechat(self) -> None:
        self._state['wechat_context_token_expired'] = True
        self._save_state()

    async def _send(self, target: str, text: str, msg: InboundIMMessage | None = None,
                    reply_id: str = '', *, thread_id: str = '', channel: str = '',
                    receive_id_type: str = '') -> dict:
        channel = channel or (msg.channel if msg else '')
        target = target or (msg.chat_id if msg else '')
        reply_id = reply_id or (msg.message_id if msg else '')
        try:
            if channel == 'wechat':
                token = self._state.get('wechat_context_token') or (msg.context_token if msg else '')
                if not token:
                    self._expire_wechat()
                    raise IMProtocolError('context_token_expired', '微信上下文令牌缺失或已过期，请在微信中向机器人发送任意消息刷新')
                cfg = self._config['channels']['wechat']
                result = await self.adapters['wechat'].send_message(cfg['token'], target, text, context_token=token,
                                                                    base_url=cfg['base_url'])
            elif channel == 'feishu':
                cfg = self._config['channels']['feishu']
                id_type = receive_id_type or ('chat_id' if target.startswith('oc_') else
                                              'open_id' if target.startswith('ou_') else cfg['push_target_type'])
                result = await self.adapters['feishu'].send_message(
                    cfg['app_id'], cfg['app_secret'], target, text, receive_id_type=id_type,
                    reply_to_message_id=reply_id, domain=cfg['domain'])
            else:
                cfg = self._config['channels']['telegram']
                result = await self.adapters['telegram'].send_message(
                    cfg['bot_token'], target, text, reply_to_message_id=reply_id, proxy_url=cfg['proxy_url'])
            runtime = self._state['runtime'][channel]
            runtime['outbound_count'] = int(runtime.get('outbound_count') or 0) + 1
            runtime.update(last_ok_at=time.time(), last_error='')
            self._save_state()
            return result
        except IMProtocolError as exc:
            if channel == 'wechat' and exc.code == 'context_token_expired':
                self._expire_wechat()
            raise

    async def _on_done(self, result: dict, *, thread_id: str, target: str, channel: str, reply_id: str) -> None:
        text = str(result.get('content') or result.get('error_text') or '').strip()
        if not text:
            return
        if len(text) > 1200:
            text = text[:1200] + f'\n\n完整回复：{_PUBLIC_BASE}/#thread={quote(thread_id)}'
        try:
            await self._send(target, text, thread_id=thread_id, channel=channel, reply_id=reply_id)
        except Exception:
            logger.warning('IM 任务回复发送失败，通道=%s', channel, exc_info=True)

    def has_enabled_push_channel(self) -> bool:
        return any(c['enabled'] and c['push_enabled'] and self._configured(n) and c.get('push_target')
                   for n in _CHANNELS for c in [self._config['channels'][n]])

    @staticmethod
    def _push_text(event: dict, base: str) -> str:
        title = str(event.get('title') or 'TailAI 任务提醒')
        summary = str(event.get('body') or event.get('summary') or '')
        tid = str(event.get('thread_id') or event.get('target_id') or '')
        url = base.rstrip('/') + '/#thread=' + quote(tid) if event.get('scope') == 'cloud' and tid else base
        return f'{title}\n{summary}\n{url}'.strip()

    async def deliver_push_event(self, event: dict, public_base_url: str = _PUBLIC_BASE, *,
                                 channel_filter: str = 'all', _ignore_enabled: bool = False) -> list[dict]:
        if channel_filter not in ('all', *_CHANNELS):
            raise ValueError('不支持的推送通道')
        results = []
        for name in _CHANNELS:
            if channel_filter not in ('all', name):
                continue
            cfg = self._config['channels'][name]
            ready = self._configured(name) and bool(cfg.get('push_target'))
            if _ignore_enabled and channel_filter != 'all':
                ready = ready and channel_filter == name
            elif not (cfg['enabled'] and cfg['push_enabled']):
                ready = False
            if not ready:
                continue
            item = {'channel': name, 'ok': False}
            try:
                if name == 'wechat' and not self._state.get('wechat_context_token'):
                    self._expire_wechat()
                    raise IMProtocolError('context_token_expired', '微信上下文令牌缺失或已过期，请在微信中向机器人发送任意消息刷新')
                await self._send(cfg['push_target'], self._push_text(event, public_base_url), channel=name)
                item['ok'] = True
                self._state['runtime'][name].update(last_ok_at=time.time(), last_error='')
            except Exception as exc:
                item['error'] = self._error_text(exc)
                self._state['runtime'][name].update(status='error', last_error=item['error'])
            results.append(item)
        self._save_state()
        return results

    async def send_test(self, channel: str = 'all') -> dict:
        results = await self.deliver_push_event({'title': 'TailAI IM 测试', 'body': '这是一条 IM 通道测试消息。',
                                                 'scope': 'test'}, channel_filter=channel,
                                                 _ignore_enabled=channel != 'all')
        if not results:
            return {'ok': False, 'results': [{'channel': channel, 'ok': False,
                                              'error': '通道未配置、未设置推送目标或未启用推送'}]}
        return {'ok': all(r['ok'] for r in results), 'results': results}

    async def verify_channel(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValueError('验证参数必须是对象')
        channel = payload.get('channel')
        if channel == 'feishu':
            cfg = dict(self._config['channels']['feishu'])
            for key in ('domain', 'app_id', 'app_secret'):
                if payload.get(key):
                    cfg[key] = self._text(payload[key], key, 4096)
            if cfg['domain'] not in ('feishu', 'lark'):
                raise ValueError('飞书域无效')
            secret_changed = bool(payload.get('app_secret')) and cfg['app_secret'] != self._config['channels']['feishu']['app_secret']
            bot = await self.adapters['feishu'].verify_app(cfg['app_id'], cfg['app_secret'], domain=cfg['domain'])
            cfg['bot_name'] = str(bot.get('app_name') or bot.get('name') or bot.get('bot_name') or '')
            if not secret_changed:
                self._config['channels']['feishu'].update(bot_name=cfg['bot_name'])
                self._save_config()
            return {'ok': True, 'channel': channel, 'info': bot, 'bot_name': cfg['bot_name'],
                    'message': '飞书凭据验证通过。'}
        if channel == 'telegram':
            cfg = dict(self._config['channels']['telegram'])
            for key in ('bot_token', 'proxy_url'):
                if payload.get(key):
                    cfg[key] = self._text(payload[key], key, 4096)
            token_changed = bool(payload.get('bot_token')) and cfg['bot_token'] != self._config['channels']['telegram']['bot_token']
            bot = await self.adapters['telegram'].get_me(cfg['bot_token'], proxy_url=cfg['proxy_url'])
            cfg['bot_username'] = str(bot.get('username') or '')
            if not token_changed:
                self._config['channels']['telegram'].update(bot_username=cfg['bot_username'])
                self._save_config()
            return {'ok': True, 'channel': channel, 'info': bot, 'bot_username': cfg['bot_username'],
                    'message': 'Telegram 凭据验证通过。'}
        raise ValueError('仅支持验证 feishu 或 telegram')

    async def start_wechat_qr(self, base_url: str = '') -> dict:
        self._clean_qr()
        base = self._text(base_url or self._config['channels']['wechat']['base_url'], 'iLink 服务地址', 2048)
        try:
            validate_http_url(base, https_only=True)
        except IMProtocolError as exc:
            raise ValueError(str(exc)) from exc
        data = await self.adapters['wechat'].start_qr_login(base_url=base)
        qr_id = secrets.token_urlsafe(18)
        self._qr_sessions[qr_id] = {'qrcode': data['qrcode'], 'base_url': data.get('base_url') or base,
                                    'created_at': time.time()}
        return {'ok': True, 'qr_id': qr_id, 'qrcode_svg': data.get('qrcode_svg', ''), 'status': 'wait',
                'message': '请使用个人微信扫码，并在手机上确认登录。'}

    def _clean_qr(self) -> None:
        now = time.time()
        for qr_id in [k for k, v in self._qr_sessions.items() if now - v['created_at'] > 900]:
            self._qr_sessions.pop(qr_id, None)

    async def poll_wechat_qr(self, qr_id: str) -> dict:
        self._clean_qr()
        session = self._qr_sessions.get(str(qr_id or ''))
        if not session:
            return {'ok': True, 'qr_id': qr_id, 'status': 'expired', 'message': '二维码已过期，请重新扫码。'}
        data = await self.adapters['wechat'].poll_qr_status(session['qrcode'], base_url=session['base_url'])
        status = data.get('status', 'wait')
        result = {'ok': True, 'qr_id': qr_id, 'status': status,
                  'message': {'wait': '请使用个人微信扫码，并在手机上确认登录。',
                              'scaned': '已扫码，请在手机上确认登录。',
                              'confirmed': '微信登录已确认。',
                              'expired': '二维码已过期，请重新扫码。'}.get(status, '正在等待扫码确认。')}
        if status == 'confirmed':
            cfg = self._config['channels']['wechat']
            cfg.update(token=str(data.get('bot_token') or ''), base_url=data.get('base_url') or session['base_url'],
                       ilink_bot_id=str(data.get('ilink_bot_id') or ''), ilink_user_id=str(data.get('ilink_user_id') or ''))
            uid = cfg['ilink_user_id']
            if uid:
                cfg['allow_users'] = list(dict.fromkeys([*(cfg.get('allow_users') or []), uid]))
                if not cfg.get('push_target'):
                    cfg['push_target'] = uid
            self._state.update(wechat_context_token='', wechat_context_token_updated_at=0.0,
                               wechat_context_token_expired=False)
            self._save_config()
            self._save_state()
            self._qr_sessions.pop(qr_id, None)
            await self._reconcile_workers()
            result['config'] = self.get_public_config()
        elif status == 'expired':
            self._qr_sessions.pop(qr_id, None)
        return result

    async def logout_wechat(self) -> dict:
        self._qr_sessions.clear()
        cfg = self._config['channels']['wechat']
        cfg.update(token='', ilink_bot_id='', ilink_user_id='')
        self._state.update(wechat_context_token='', wechat_context_token_updated_at=0.0,
                           wechat_context_token_expired=False)
        self._save_config()
        self._save_state()
        await self._reconcile_workers()
        return self.get_public_config()

    def _set_runtime(self, channel: str, **fields) -> None:
        self._state['runtime'][channel].update(fields)
        self._save_state()

    def start(self) -> None:
        if self._supervisor and not self._supervisor.done():
            return
        self._stopped = False
        self._supervisor = asyncio.create_task(self._supervisor_loop(), name='im-supervisor')

    async def _supervisor_loop(self) -> None:
        while not self._stopped:
            try:
                if not self._leader or time.time() - self._last_lease >= 10:
                    self._last_lease = time.time()
                    self._acquire_or_renew()
                await self._reconcile_workers()
            except Exception:
                logger.exception('IM 调度循环异常')
            try:
                await asyncio.wait_for(asyncio.sleep(1), timeout=1)
            except TimeoutError:
                pass

    def _acquire_or_renew(self) -> None:
        now = time.time()
        lease = self.db.get_setting(_LEASE_KEY, {})
        if not isinstance(lease, dict):
            lease = {}
        mine = lease.get('instance_id') == HUB_INSTANCE_ID
        alive = lease.get('expires_at', 0) > now
        if alive and not mine:
            try:
                os.kill(int(lease.get('pid') or 0), 0)
            except (ValueError, TypeError, ProcessLookupError, PermissionError):
                alive = False
        if mine or not alive:
            self._leader = True
            self.db.set_setting(_LEASE_KEY, {'instance_id': HUB_INSTANCE_ID, 'pid': os.getpid(),
                'slot': HUB_SLOT, 'acquired_at': lease.get('acquired_at') if mine else now, 'expires_at': now + _LEASE_TTL})
        else:
            self._leader = False

    def _worker_fingerprint(self, name: str) -> tuple:
        """仅用于识别运行中 worker 的凭据版本，不写入配置或公开响应。"""
        cfg = self._config['channels'][name]
        keys = {'wechat': ('token', 'base_url', 'ilink_bot_id', 'ilink_user_id'),
                'feishu': ('app_id', 'app_secret', 'domain'),
                'telegram': ('bot_token', 'proxy_url')}[name]
        return tuple(str(cfg.get(key) or '') for key in keys)

    async def _reconcile_workers(self) -> None:
        if not self._leader or self._stopped:
            await self._stop_workers()
            return
        for name in _CHANNELS:
            cfg = self._config['channels'][name]
            task = self._workers.get(name)
            fingerprint = self._worker_fingerprint(name)
            changed = name in self._worker_fingerprints and self._worker_fingerprints[name] != fingerprint
            if changed and task and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                self._workers.pop(name, None)
                self._worker_fingerprints.pop(name, None)
                task = None
            if cfg['enabled'] and self._configured(name):
                if task is None or task.done():
                    self._set_runtime(name, status='connecting', connected=False, last_error='', started_at=time.time())
                    coro = self._run_feishu() if name == 'feishu' else self._poll(name)
                    self._workers[name] = asyncio.create_task(coro, name=f'im-{name}')
                    self._worker_fingerprints[name] = fingerprint
            elif task and not task.done():
                task.cancel()
        if self._ws_runner and not self._config['channels']['feishu']['enabled']:
            await self._ws_runner.stop()
            self._ws_runner = None

    async def _poll(self, channel: str) -> None:
        backoff = 1
        while not self._stopped and self._leader:
            cfg = self._config['channels'][channel]
            if not cfg['enabled'] or not self._configured(channel):
                return
            try:
                adapter = self.adapters[channel]
                if channel == 'telegram':
                    messages, offset = await adapter.get_updates(cfg['bot_token'], offset=int(self._state.get('telegram_offset') or 0),
                                                                  proxy_url=cfg['proxy_url'])
                    self._state['telegram_offset'] = offset
                else:
                    messages, buf = await adapter.get_updates(cfg['token'], base_url=cfg['base_url'],
                                                              get_updates_buf=self._state.get('wechat_buf', ''))
                    self._state['wechat_buf'] = buf
                self._save_state()
                for msg in messages:
                    await self.handle_inbound_message(msg)
                self._set_runtime(channel, connected=True, status='connected', last_error='', last_ok_at=time.time())
                backoff = 1
            except asyncio.CancelledError:
                raise
            except IMProtocolError as exc:
                if channel == 'wechat' and exc.code == 'context_token_expired':
                    self._expire_wechat()
                self._set_runtime(channel, connected=False, status='error', last_error=self._error_text(exc))
                backoff = min(backoff * 2, 60)
                await asyncio.sleep(backoff)
            except Exception as exc:
                self._set_runtime(channel, connected=False, status='error', last_error=self._error_text(exc))
                backoff = min(backoff * 2, 60)
                await asyncio.sleep(backoff)

    async def _run_feishu(self) -> None:
        while not self._stopped and self._leader:
            cfg = self._config['channels']['feishu']
            if not cfg['enabled'] or not self._configured('feishu'):
                return
            try:
                runner = self.ws_runner_factory(cfg['app_id'], cfg['app_secret'], self.handle_inbound_message,
                    domain=cfg['domain'], on_status=lambda ok, error='': self._set_runtime(
                        'feishu', connected=ok, status='connected' if ok else 'reconnecting', last_error=error))
                self._ws_runner = runner
                runner.start()
                while not self._stopped and self._leader and self._config['channels']['feishu']['enabled']:
                    await asyncio.sleep(1)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._set_runtime('feishu', connected=False, status='error', last_error=self._error_text(exc))
                await asyncio.sleep(5)
            finally:
                if self._ws_runner is not None:
                    await self._ws_runner.stop()
                    self._ws_runner = None

    async def _stop_workers(self) -> None:
        tasks = [task for task in self._workers.values() if not task.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._workers.clear()
        self._worker_fingerprints.clear()
        if self._ws_runner is not None:
            await self._ws_runner.stop()
            self._ws_runner = None
        for name in _CHANNELS:
            self._set_runtime(name, connected=False, status='stopped')

    async def stop(self) -> None:
        if self._stopped and (self._supervisor is None or self._supervisor.done()):
            lease = self.db.get_setting(_LEASE_KEY, {})
            if isinstance(lease, dict) and lease.get('instance_id') == HUB_INSTANCE_ID:
                self.db.set_setting(_LEASE_KEY, {})
            return
        self._stopped = True
        self._leader = False
        pending_reconcile = list(self._reconcile_tasks)
        for task in pending_reconcile:
            task.cancel()
        if pending_reconcile:
            await asyncio.gather(*pending_reconcile, return_exceptions=True)
        self._reconcile_tasks.clear()
        if self._supervisor:
            self._supervisor.cancel()
            await asyncio.gather(self._supervisor, return_exceptions=True)
            self._supervisor = None
        await self._stop_workers()
        await asyncio.gather(*(adapter.close() for adapter in self.adapters.values()), return_exceptions=True)
        lease = self.db.get_setting(_LEASE_KEY, {})
        if isinstance(lease, dict) and lease.get('instance_id') == HUB_INSTANCE_ID:
            self.db.set_setting(_LEASE_KEY, {})
