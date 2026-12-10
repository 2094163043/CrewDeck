"""Telegram、个人微信 iLink 与飞书协议适配；网络错误均转换为中文协议异常。"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import inspect
import json
import logging
import re
import secrets
import threading
import time
from dataclasses import dataclass, field
from io import BytesIO
from typing import Any, Callable
from urllib.parse import quote, urlencode, urlsplit
from uuid import uuid4

import httpx
import lark_oapi.ws.client as lark_ws
import segno
from lark_oapi.event.dispatcher_handler import EventDispatcherHandlerBuilder

logger = logging.getLogger(__name__)


@dataclass
class InboundIMMessage:
    channel: str
    message_id: str
    sender_id: str
    chat_id: str
    text: str
    reply_to_id: str = ''
    context_token: str = ''
    chat_type: str = 'private'
    raw: dict[str, Any] = field(default_factory=dict)

class IMProtocolError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message

    def __str__(self) -> str:
        return self.message


def chunk_text(text: str, limit: int = 3500) -> list[str]:
    """优先按空行、段落、换行切片；单行超限时再按长度硬切。"""
    if limit <= 0:
        raise ValueError('分片长度必须为正整数')
    chunks: list[str] = []
    for paragraph in text.split('\n\n'):
        if not paragraph.strip():
            continue
        while len(paragraph) > limit:
            cut = paragraph.rfind('\n', 0, limit + 1)
            cut = cut if cut > 0 else limit
            chunks.append(paragraph[:cut])
            paragraph = paragraph[cut:].lstrip('\n')
        if paragraph:
            chunks.append(paragraph)
    return chunks


def mask_secret(value: str) -> str:
    if not value:
        return ''
    if len(value) <= 8:
        return '***'
    return value[:4] + '***' + value[-4:]


def make_qr_svg_data_uri(content: str) -> str:
    buffer = BytesIO()
    segno.make(content).save(buffer, kind='svg')
    return 'data:image/svg+xml;base64,' + base64.b64encode(buffer.getvalue()).decode('ascii')


def validate_http_url(url: str, *, https_only: bool = False) -> str:
    if not isinstance(url, str) or not url or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in url):
        raise IMProtocolError('invalid_url', 'URL 为空或含有空白、控制字符')
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError as exc:
        raise IMProtocolError('invalid_url', 'URL 格式或端口无效') from exc
    schemes = {'https'} if https_only else {'http', 'https'}
    if parsed.scheme not in schemes or not parsed.hostname:
        raise IMProtocolError('invalid_url', 'URL 必须包含有效协议与主机地址')
    if parsed.username is not None or parsed.password is not None:
        raise IMProtocolError('invalid_url', 'URL 禁止内嵌用户名或密码')
    if port is not None and not 1 <= port <= 65535:
        raise IMProtocolError('invalid_url', 'URL 端口无效')
    return url


def _error(code: str, message: str) -> IMProtocolError:
    return IMProtocolError(code, f'{message}（协议错误码：{code}）')


async def _response_json(response: httpx.Response) -> dict[str, Any]:
    try:
        data = response.json()
    except ValueError as exc:
        raise _error('invalid_response', '服务返回的不是有效 JSON') from exc
    if not isinstance(data, dict):
        raise _error('invalid_response', '服务返回的 JSON 结构无效')
    return data


def _check_http(response: httpx.Response) -> None:
    if response.status_code < 400:
        return
    if response.status_code in (401, 403):
        raise _error('auth_error', '认证失败，请检查凭据')
    if response.status_code == 409:
        raise _error('conflict', 'Telegram 更新冲突，请检查是否重复运行')
    raise _error('http_error', f'服务请求失败，HTTP 状态码 {response.status_code}')


class _HTTPAdapter:
    def __init__(self, http_client_factory=None):
        self._factory = http_client_factory or httpx.AsyncClient
        self._clients: dict[str, httpx.AsyncClient] = {}
        self._client: httpx.AsyncClient | None = None

    def _new_client(self, proxy_url: str = '') -> httpx.AsyncClient:
        if proxy_url:
            validate_http_url(proxy_url)
        kwargs: dict[str, Any] = {'timeout': 30.0, 'follow_redirects': False}
        if proxy_url:
            kwargs['proxy'] = proxy_url
        return self._factory(**kwargs)

    def client(self, proxy_url: str = '') -> httpx.AsyncClient:
        if not proxy_url:
            if self._client is None:
                self._client = self._new_client('')
            return self._client
        if proxy_url not in self._clients:
            self._clients[proxy_url] = self._new_client(proxy_url)
        return self._clients[proxy_url]

    async def close(self) -> None:
        clients = [client for client in [self._client, *self._clients.values()] if client is not None]
        self._client = None
        self._clients.clear()
        await asyncio.gather(*(client.aclose() for client in clients), return_exceptions=True)

class TelegramAdapter(_HTTPAdapter):
    async def _call(self, method: str, bot_token: str, proxy_url: str, **kwargs) -> dict[str, Any]:
        if not bot_token or any(c in bot_token for c in '/?#\r\n\t '):
            raise _error('auth_error', 'Telegram 机器人令牌格式无效')
        try:
            http_method = 'GET' if method in ('getMe', 'getUpdates') else 'POST'
            response = await self.client(proxy_url).request(
                http_method, f'https://api.telegram.org/bot{bot_token}/{method}', **kwargs)
        except httpx.HTTPError as exc:
            raise _error('network_error', 'Telegram 网络请求失败') from exc
        _check_http(response)
        data = await _response_json(response)
        if not data.get('ok'):
            description = str(data.get('description') or '请求被拒绝')
            code = 'auth_error' if response.status_code in (401, 403) else 'api_error'
            raise _error(code, f'Telegram 请求失败：{description}')
        return data
    async def get_me(self, bot_token: str, *, proxy_url: str = '') -> dict:
        data = await self._call('getMe', bot_token, proxy_url)
        return data.get('result') or {}
    async def get_updates(self, bot_token: str, *, offset: int = 0, timeout: int = 25,
                          proxy_url: str = '') -> tuple[list[InboundIMMessage], int]:
        data = await self._call('getUpdates', bot_token, proxy_url, params={
            'offset': offset, 'timeout': timeout, 'allowed_updates': json.dumps(['message', 'edited_message'])},
            timeout=max(35.0, timeout + 10.0))
        messages: list[InboundIMMessage] = []
        new_offset = offset
        for update in data.get('result') or []:
            new_offset = max(new_offset, int(update.get('update_id', 0)) + 1)
            for kind in ('message', 'edited_message'):
                msg = update.get(kind)
                if not isinstance(msg, dict):
                    continue
                sender, chat = msg.get('from') or {}, msg.get('chat') or {}
                text = msg.get('text') or msg.get('caption')
                if sender.get('is_bot') or not text:
                    continue
                messages.append(InboundIMMessage(
                    'telegram', str(msg.get('message_id', '')), str(sender.get('id', '')),
                    str(chat.get('id', '')), text, reply_to_id=str((msg.get('reply_to_message') or {}).get('message_id', '')),
                    chat_type=chat.get('type', 'private'), raw=msg))
        return messages, new_offset
    async def send_message(self, bot_token: str, chat_id: str, text: str, *,
                           reply_to_message_id: str = '', proxy_url: str = '') -> dict:
        result: dict[str, Any] = {}
        for index, part in enumerate(chunk_text(text, 4000)):
            payload: dict[str, Any] = {'chat_id': chat_id, 'text': part}
            if index == 0 and isinstance(reply_to_message_id, str) and reply_to_message_id.isascii() and reply_to_message_id.isdigit():
                payload['reply_to_message_id'] = int(reply_to_message_id)
            data = await self._call('sendMessage', bot_token, proxy_url, json=payload)
            result = data.get('result') or {}
        return result
    async def send_chat_action(self, bot_token: str, chat_id: str, *, action: str = 'typing',
                               proxy_url: str = '') -> None:
        try:
            await self._call('sendChatAction', bot_token, proxy_url, json={'chat_id': chat_id, 'action': action})
        except Exception:
            logger.debug('Telegram 聊天状态发送失败，已忽略', exc_info=True)

class WeChatILinkAdapter(_HTTPAdapter):
    DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
    def build_headers(self, bot_token: str = '') -> dict[str, str]:
        headers = {'Content-Type': 'application/json',
                   'X-WECHAT-UIN': base64.b64encode(str(secrets.randbelow(2 ** 32)).encode()).decode()}
        if bot_token:
            headers.update({'AuthorizationType': 'ilink_bot_token', 'Authorization': f'Bearer {bot_token}'})
        return headers
    def _url(self, path: str, base_url: str, query: dict[str, str]) -> str:
        base = validate_http_url(base_url or self.DEFAULT_BASE_URL, https_only=True).rstrip('/')
        return f'{base}{path}?{urlencode(query)}'
    @staticmethod
    def _check_ret(data: dict[str, Any]) -> None:
        ret, errcode = data.get('ret'), data.get('errcode', 0)
        try:
            failed = int(ret or 0) != 0 or int(errcode or 0) != 0
        except (TypeError, ValueError):
            failed = True
        if not failed:
            return
        combined = f'{ret} {errcode} {data.get("errmsg", "")} {data.get("message", "")}'.lower()
        if str(ret) == '-14' or str(errcode) == '-14':
            raise _error('session_expired', '微信登录会话已过期，请重新扫码')
        if str(ret) == '-2' or str(errcode) == '-2' or 'context' in combined or 'expire' in combined:
            raise _error('context_token_expired', '微信上下文令牌缺失或已过期，请在微信中向机器人发送任意消息刷新')
        raise _error('api_error', f'微信接口请求失败：{data.get("errmsg") or data.get("message") or errcode}')
    async def _request(self, method: str, url: str, **kwargs) -> dict[str, Any]:
        try:
            response = await self.client().request(method, url, **kwargs)
        except httpx.HTTPError as exc:
            raise _error('network_error', '微信网络请求失败') from exc
        _check_http(response)
        return await _response_json(response)
    async def start_qr_login(self, *, base_url: str = '', bot_type: str = '3') -> dict:
        url = self._url('/ilink/bot/get_bot_qrcode', base_url, {'bot_type': bot_type})
        data = await self._request('GET', url, headers=self.build_headers())
        self._check_ret(data)
        payload = data.get('data') if isinstance(data.get('data'), dict) else data
        qrcode = str(payload.get('qrcode') or '')
        if not qrcode:
            raise _error('invalid_response', '微信扫码登录响应缺少二维码内容')
        image = payload.get('qrcode_img_content') or qrcode
        return {'qrcode': qrcode, 'qrcode_img_content': image,
                'qrcode_svg': make_qr_svg_data_uri(image), 'base_url': base_url or self.DEFAULT_BASE_URL}
    async def poll_qr_status(self, qrcode: str, *, base_url: str = '') -> dict:
        url = self._url('/ilink/bot/get_qrcode_status', base_url, {'qrcode': qrcode})
        data = await self._request('GET', url, headers=self.build_headers())
        self._check_ret(data)
        payload = data.get('data') if isinstance(data.get('data'), dict) else data
        status = str(payload.get('status', 'wait'))
        status = {'0': 'wait', '1': 'scaned', '2': 'confirmed', '3': 'expired',
                  'scanned': 'scaned', 'timeout': 'expired', 'cancel': 'expired'}.get(status, status)
        if status not in ('wait', 'scaned', 'confirmed', 'expired'):
            status = 'wait'
        returned_base_url = base_url or self.DEFAULT_BASE_URL
        if status == 'confirmed':
            returned_base_url = payload.get('baseurl') or payload.get('base_url') or returned_base_url
        return {'status': status, 'bot_token': payload.get('bot_token') or payload.get('bot_token_str') or '',
                'base_url': returned_base_url,
                'ilink_bot_id': payload.get('ilink_bot_id', ''),
                'ilink_user_id': payload.get('ilink_user_id', '')}

    async def get_updates(self, bot_token: str, *, base_url: str = '', get_updates_buf: str = '',
                          timeout: float = 40.0) -> tuple[list[InboundIMMessage], str]:
        url = validate_http_url(base_url or self.DEFAULT_BASE_URL, https_only=True).rstrip('/') + '/ilink/bot/getupdates'
        data = await self._request('POST', url, headers=self.build_headers(bot_token), json={
            'get_updates_buf': get_updates_buf, 'base_info': {'channel_version': '1.0.0'}}, timeout=max(5.0, timeout + 10.0))
        self._check_ret(data)
        payload = data.get('data') if isinstance(data.get('data'), dict) else data
        messages: list[InboundIMMessage] = []
        for wrapper in payload.get('msgs') or []:
            msg = wrapper.get('msg', wrapper) if isinstance(wrapper, dict) else {}
            if not isinstance(msg, dict) or not msg.get('from_user_id') or msg.get('message_type') in (2, '2'):
                continue
            texts = [item.get('text_item', {}).get('text', '') for item in msg.get('item_list') or []
                     if isinstance(item, dict) and item.get('type') == 1]
            text = ''.join(filter(None, texts))
            if not text:
                continue
            sender = str(msg['from_user_id'])
            messages.append(InboundIMMessage(
                'wechat', str(msg.get('message_id') or msg.get('client_id') or ''), sender, sender, text,
                context_token=msg.get('context_token', ''),
                chat_type=msg.get('chat_type') or msg.get('message_type_name') or 'private', raw=msg))
        return messages, str(payload.get('get_updates_buf') or data.get('get_updates_buf') or get_updates_buf)
    async def send_message(self, bot_token: str, to_user_id: str, text: str, *, context_token: str,
                           base_url: str = '') -> dict:
        if not context_token:
            raise IMProtocolError('context_token_expired', '微信上下文令牌缺失或已过期，请在微信中向机器人发送任意消息刷新')
        url = validate_http_url(base_url or self.DEFAULT_BASE_URL, https_only=True).rstrip('/') + '/ilink/bot/sendmessage'
        result: dict[str, Any] = {}
        for part in chunk_text(text, 1800):
            body = {'msg': {'from_user_id': '', 'to_user_id': to_user_id, 'client_id': uuid4().hex,
                            'message_type': 2, 'message_state': 2, 'context_token': context_token,
                            'item_list': [{'type': 1, 'text_item': {'text': part}}]},
                    'base_info': {'channel_version': '1.0.0'}}
            data = await self._request('POST', url, headers=self.build_headers(bot_token), json=body)
            self._check_ret(data)
            result = data
        return result

class FeishuAdapter(_HTTPAdapter):
    DOMAINS = {'feishu': 'https://open.feishu.cn', 'lark': 'https://open.larksuite.com'}
    def __init__(self, http_client_factory=None):
        super().__init__(http_client_factory)
        self._tokens: dict[tuple[str, str, str], tuple[str, float]] = {}
    @staticmethod
    def _base_url(domain: str) -> str:
        if domain not in FeishuAdapter.DOMAINS:
            raise IMProtocolError('invalid_domain', '飞书域必须为 feishu 或 lark')
        return FeishuAdapter.DOMAINS[domain]
    async def _call(self, method: str, path: str, *, domain: str = 'feishu', **kwargs) -> dict[str, Any]:
        try:
            response = await self.client().request(method, self._base_url(domain) + path, **kwargs)
        except httpx.HTTPError as exc:
            raise _error('network_error', '飞书网络请求失败') from exc
        _check_http(response)
        data = await _response_json(response)
        if data.get('code') != 0:
            raise _error('api_error', f'飞书接口请求失败：{data.get("msg") or data.get("code")}')
        return data
    async def get_tenant_access_token(self, app_id: str, app_secret: str, *, domain: str = 'feishu') -> str:
        self._base_url(domain)
        secret_hash = hashlib.sha256(app_secret.encode('utf-8')).hexdigest()
        key = (domain, app_id, secret_hash)
        cached = self._tokens.get(key)
        if cached and cached[1] > time.time() + 120:
            return cached[0]
        data = await self._call('POST', '/open-apis/auth/v3/tenant_access_token/internal', domain=domain,
                                json={'app_id': app_id, 'app_secret': app_secret})
        token = data.get('tenant_access_token')
        if not token:
            raise _error('invalid_response', '飞书响应缺少租户访问令牌')
        self._tokens[key] = (token, time.time() + int(data.get('expire') or 7200))
        return token
    async def verify_app(self, app_id: str, app_secret: str, *, domain: str = 'feishu') -> dict:
        token = await self.get_tenant_access_token(app_id, app_secret, domain=domain)
        data = await self._call('GET', '/open-apis/bot/v3/info', domain=domain,
                                headers={'Authorization': f'Bearer {token}'})
        return data.get('bot') or data.get('data') or data
    async def send_message(self, app_id: str, app_secret: str, receive_id: str, text: str, *,
                           receive_id_type: str = 'open_id', reply_to_message_id: str = '',
                           domain: str = 'feishu') -> dict:
        token = await self.get_tenant_access_token(app_id, app_secret, domain=domain)
        headers = {'Authorization': f'Bearer {token}', 'Content-Type': 'application/json; charset=utf-8'}
        result: dict[str, Any] = {}
        for index, part in enumerate(chunk_text(text, 3500)):
            content = json.dumps({'text': part}, ensure_ascii=False)
            if reply_to_message_id and (index == 0 or not receive_id):
                path = f'/open-apis/im/v1/messages/{quote(reply_to_message_id, safe="")}/reply'
                body = {'msg_type': 'text', 'content': content}
            else:
                path = f'/open-apis/im/v1/messages?receive_id_type={quote(receive_id_type, safe="")}'
                body = {'receive_id': receive_id, 'msg_type': 'text', 'content': content}
            data = await self._call('POST', path, domain=domain, headers=headers, json=body)
            result = data.get('data') or {}
        return result
    @staticmethod
    def parse_message_event(payload: dict[str, Any]) -> InboundIMMessage | None:
        event = payload.get('event') or payload
        sender = event.get('sender') or {}
        if sender.get('sender_type') == 'app':
            return None
        sender_id = sender.get('sender_id') or sender
        msg = event.get('message') or {}
        content = msg.get('content')
        if isinstance(content, str):
            try:
                content = json.loads(content)
            except ValueError:
                content = {'text': content}
        text = re.sub(r'@_user_\d+', '', (content or {}).get('text', '')).strip()
        if not text:
            return None
        return InboundIMMessage(
            'feishu', str(msg.get('message_id') or event.get('message_id') or ''),
            str(sender_id.get('open_id') or event.get('open_id') or ''),
            str(msg.get('chat_id') or event.get('chat_id') or ''),
            text, reply_to_id=str(msg.get('root_id') or msg.get('parent_id') or ''),
            chat_type=msg.get('chat_type', event.get('chat_type', 'private')), raw=payload)

class FeishuWSRunner:
    """在独立线程运行飞书 WebSocket，业务回调统一投递到主事件循环。"""
    def __init__(self, app_id: str, app_secret: str, on_message: Callable[[InboundIMMessage], Any], *,
                 domain: str = 'feishu', on_status: Callable[[bool, str], Any] | None = None, main_loop=None):
        if domain not in FeishuAdapter.DOMAINS:
            raise _error('invalid_domain', '飞书域必须为 feishu 或 lark')
        if not app_id or not app_secret:
            raise _error('auth_error', '飞书应用 ID 或密钥不能为空')
        if main_loop is None:
            try:
                main_loop = asyncio.get_running_loop()
            except RuntimeError as exc:
                raise _error('invalid_loop', '未提供主事件循环且当前不在异步上下文中') from exc
        self.app_id, self.app_secret, self.on_message = app_id, app_secret, on_message
        self.domain, self.on_status, self.main_loop = domain, on_status, main_loop
        self._stop_requested = threading.Event()
        self._ws_stop_event: asyncio.Event | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._client: Any = None
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
    def _notify(self, connected: bool, error: str = '') -> None:
        if self.on_status is None:
            return
        try:
            self.main_loop.call_soon_threadsafe(self._dispatch_status, connected, error)
        except RuntimeError:
            logger.debug('飞书状态投递失败，主事件循环可能已关闭')
    def _dispatch_status(self, connected: bool, error: str = '') -> None:
        try:
            self.on_status(connected, error)
        except Exception:
            logger.warning('飞书连接状态回调执行失败', exc_info=True)
    def _on_event(self, event) -> None:
        try:
            payload = json.loads(lark_ws.JSON.marshal(event))
            message = FeishuAdapter.parse_message_event(payload)
            if message is not None:
                self.main_loop.call_soon_threadsafe(self._dispatch, message)
        except Exception:
            logger.warning('飞书消息事件解析或投递失败', exc_info=True)
    def _dispatch(self, message: InboundIMMessage) -> None:
        try:
            result = self.on_message(message)
            if inspect.isawaitable(result):
                asyncio.ensure_future(result)
        except Exception:
            logger.exception('飞书消息回调执行失败')
    def _thread_main(self) -> None:
        ws_loop = asyncio.new_event_loop()
        asyncio.set_event_loop(ws_loop)
        self._loop = ws_loop
        self._ws_stop_event = asyncio.Event()
        try:
            if self._stop_requested.is_set():
                self._notify(False, '运行已停止')
                return
            lark_ws.loop = ws_loop
            handler = EventDispatcherHandlerBuilder('', '').register_p2_im_message_receive_v1(self._on_event).build()
            self._client = lark_ws.Client(self.app_id, self.app_secret, event_handler=handler,
                                          domain=FeishuAdapter.DOMAINS[self.domain], auto_reconnect=True)
            self._client.on_reconnecting = lambda: self._notify(False, '连接断开，正在重连')
            self._client.on_reconnected = lambda: self._notify(True)
            ws_loop.run_until_complete(self._serve())
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            logger.exception('飞书 WebSocket 运行异常')
            self._notify(False, str(exc))
        finally:
            pending = asyncio.all_tasks(ws_loop)
            for task in pending:
                task.cancel()
            if pending:
                ws_loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            ws_loop.run_until_complete(ws_loop.shutdown_asyncgens())
            ws_loop.close()
    async def _ping_loop(self) -> None:
        stop_event = self._ws_stop_event
        if stop_event is None:
            return
        while not self._stop_requested.is_set() and not stop_event.is_set():
            try:
                if self._client._conn is not None:
                    from lark_oapi.ws.client import _new_ping_frame
                    frame = _new_ping_frame(int(self._client._service_id))
                    await self._client._write_message(frame.SerializeToString())
            except Exception:
                logger.debug('飞书心跳失败', exc_info=True)
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=max(10, self._client._ping_interval))
            except TimeoutError:
                pass
    async def _serve(self) -> None:
        stop_event = self._ws_stop_event
        if stop_event is None:
            return
        ping_task = asyncio.create_task(self._ping_loop())
        try:
            while not self._stop_requested.is_set() and not stop_event.is_set():
                try:
                    await self._client._connect()
                    if not self._stop_requested.is_set() and not stop_event.is_set():
                        self._notify(True)
                    break
                except Exception as exc:
                    self._notify(False, str(exc))
                    try:
                        await asyncio.wait_for(stop_event.wait(), timeout=5)
                    except TimeoutError:
                        pass
            if not self._stop_requested.is_set() and not stop_event.is_set():
                await stop_event.wait()
        finally:
            self._stop_requested.set()
            stop_event.set()
            self._client._auto_reconnect = False
            try:
                await self._client._disconnect()
            finally:
                ping_task.cancel()
                await asyncio.gather(ping_task, return_exceptions=True)
                self._notify(False, '连接已关闭')
    def start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_requested.clear()
            self._ws_stop_event = None
            self._loop = None
            self._client = None
            self._thread = threading.Thread(target=self._thread_main, name='feishu-ws', daemon=True)
            self._thread.start()
    async def stop(self) -> None:
        self._stop_requested.set()
        with self._lock:
            thread = self._thread
            loop = self._loop
            stop_event = self._ws_stop_event
        if loop is not None and loop.is_running() and not loop.is_closed() and stop_event is not None:
            try:
                loop.call_soon_threadsafe(stop_event.set)
            except RuntimeError:
                pass
        if thread is not None and thread is not threading.current_thread():
            await asyncio.to_thread(thread.join, 3.0)
        if thread is not None and thread.is_alive():
            logger.warning('飞书 WebSocket 线程未在 3 秒内退出')
