"""Kimi Code CLI 2.10.0 ACP v1 标准输入输出适配器。

协议核对基于 @moonshot-ai/kimi-code@2.10.0 dist/main.mjs：
resume/load 回执没有 sessionId（沿用请求 ID），set_mode 参数为 modeId，
set_config_option 支持 model/mode/thinking，set_model 参数为 modelId。
"""
import asyncio
import base64
import hashlib
import json
import os
import signal
from pathlib import Path
from types import SimpleNamespace

from . import cli_platform
from .attachments import image_paths
from .turn_control import TURN_CTX_FILE_ENV, TurnContextFile

_POOL_MAX_IDLE = 3
_POOL_IDLE_SECONDS = 180.0
# 上游先完成 prompt，再异步发送 usage_update；留出有界窗口排空尾帧。
_TAIL_DRAIN_SECONDS = 1.0
# 账号、模型、代理和 CLI 主目录都必须参与指纹，防止常驻进程串号。
_POOL_ENV_KEYS = (
    'HOME', 'KIMI_CODE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
    'KIMI_MODEL_API_KEY', 'KIMI_MODEL_BASE_URL', 'KIMI_MODEL_NAME',
    'KIMI_MODEL_THINKING_EFFORT', 'KIMI_THINKING_EFFORT', 'KIMI_MODEL',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
)
_MISSING_AUTH_NOTE = '尚未配置 Kimi 登录凭据或 KIMI_MODEL_API_KEY'
_IO_ERRORS = (OSError, ValueError, RuntimeError, KeyError, TypeError)
_TOOL_ARG_KEYS = (
    'CommandLine', 'command', 'file_path', 'path', 'Path', 'AbsolutePath',
    'TargetFile', 'DirectoryPath', 'Query', 'query', 'Url',
)


class _SetupFailed(Exception):
    """会话绑定失败时，借用方可以换一条新连接重试。"""


class _ProtocolError(RuntimeError):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


def _error_text(error):
    return str(getattr(error, 'detail', '') or error or 'Kimi ACP 连接异常')


def _new_acc():
    return SimpleNamespace(
        session_id='', content='', thinking='', tool_events=[], _tool_index={},
        input_tokens=0, cached_tokens=0, output_tokens=0, reasoning_tokens=0,
        context_window=0, agy_context_snapshot=None, agy_context_updated_at=None,
        plan_entries=[], notices=[], config_warnings=[],
    )


def _text(value):
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False) if value else ''


def _callback(callbacks, name, *args):
    function = callbacks.get(name) if callbacks else None
    if callable(function):
        function(*args)


def _append_thinking(acc, text):
    if hasattr(acc, 'append_thinking'):
        acc.append_thinking(text)
    else:
        acc.thinking = (getattr(acc, 'thinking', '') or '') + text


def _archive_content(acc):
    if hasattr(acc, 'archive_content'):
        acc.archive_content()


def _upsert_tool(acc, key, title, detail, status, output):
    if hasattr(acc, 'upsert_tool'):
        acc.upsert_tool(key, title, detail, status, output)
        return
    index = getattr(acc, '_tool_index', None)
    if index is None:
        index = acc._tool_index = {}
    if key in index:
        item = acc.tool_events[index[key]]
        for field, value in (('title', title), ('detail', detail), ('status', status), ('output', output)):
            if value:
                item[field] = value
        return
    index[key] = len(acc.tool_events)
    acc.tool_events.append(dict(id=key, title=title or '工具调用', detail=detail,
                                status=status, output=output))


def _tool_content(value):
    """Kimi 的 content 是 ACP content/diff 数组，而非普通文本。"""
    if not value:
        return ''
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = []
        for item in value:
            if not isinstance(item, dict):
                parts.append(_text(item))
            elif item.get('type') == 'content':
                parts.append(_text((item.get('content') or {}).get('text')))
            elif item.get('type') == 'diff':
                parts.append(_text(item.get('path') or item.get('newText')))
            else:
                parts.append(_text(item.get('text') or item))
        return '\n'.join(filter(None, parts))
    return _text(value)


def _apply_usage(acc, usage, callbacks=None):
    if not isinstance(usage, dict):
        return False
    changed = False
    used = usage.get('used', usage.get('tokenCount'))
    size = usage.get('size')
    if used is not None or size is not None:
        if hasattr(acc, 'record_agy_context'):
            changed = bool(acc.record_agy_context(used, size)) or changed
        else:
            if type(size) is int and 0 < size < 2 ** 53:
                changed = getattr(acc, 'context_window', 0) != size or changed
                acc.context_window = size
            if type(used) is int and 0 <= used < 2 ** 53:
                acc.agy_context_snapshot = dict(used=used, size=size)
    tokens = {}
    for source, target in (('inputTokens', 'input_tokens'), ('outputTokens', 'output_tokens'),
                           ('cachedReadTokens', 'cache_read_tokens'), ('cachedWriteTokens', 'cache_write_tokens'),
                           ('thoughtTokens', 'thinking_tokens'), ('totalTokens', 'total_tokens')):
        value = usage.get(source)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            tokens[target] = value
    if tokens:
        if hasattr(acc, '_agy_usage'):
            acc._agy_usage(tokens, 'kimi-usage')
        else:
            for key, value in tokens.items():
                setattr(acc, key, max(getattr(acc, key, 0), value))
        changed = True
    if changed:
        _callback(callbacks, 'on_usage', dict(usage))
    return changed


def _config_entries(state):
    entries = state.get('configOptions') if isinstance(state, dict) else None
    if not isinstance(entries, list):
        return {}
    return {item['id']: item for item in entries
            if isinstance(item, dict) and isinstance(item.get('id'), str) and item['id']}


def _option_values(option):
    values = []
    for item in option.get('options') or ():
        if not isinstance(item, dict):
            continue
        if isinstance(item.get('value'), str):
            values.append(item['value'])
        for child in item.get('options') or ():
            if isinstance(child, dict) and isinstance(child.get('value'), str):
                values.append(child['value'])
    return values


def _match_model_value(value, model):
    if value == model or value.endswith('/' + model):
        return True
    try:
        parsed = json.loads(value)
    except (ValueError, TypeError):
        return False
    return isinstance(parsed, list) and len(parsed) >= 2 and parsed[-1] == model


def _feed_update(acc, update, callbacks=None):
    """把 session/update 投影到累加器和可选实时回调。"""
    if not isinstance(update, dict):
        return False
    kind = update.get('sessionUpdate')
    if kind in ('agent_message_chunk', 'agent_thought_chunk'):
        block = update.get('content') or {}
        text = block.get('text') if isinstance(block, dict) and block.get('type') == 'text' else None
        if text:
            if kind == 'agent_message_chunk':
                acc.content += text
                _callback(callbacks, 'on_delta', text)
            else:
                _append_thinking(acc, text)
                _callback(callbacks, 'on_thinking', text)
            return True
    elif kind in ('tool_call', 'tool_call_update'):
        key = update.get('toolCallId')
        if not key:
            return False
        index = getattr(acc, '_tool_index', {})
        if key not in index:
            _archive_content(acc)
        args = update.get('rawInput') or update.get('args')
        detail = next((args[name] for name in _TOOL_ARG_KEYS
                       if isinstance(args, dict) and args.get(name)), args)
        status = {'pending': 'running', 'in_progress': 'running', 'completed': 'done',
                  'failed': 'error', 'cancelled': 'error'}.get(update.get('status'), '')
        title = update.get('title') or update.get('name') or ''
        output = update.get('rawOutput')
        output = output if output is not None else update.get('content')
        _upsert_tool(acc, key, title, _text(detail), status or ('running' if kind == 'tool_call' else ''),
                     _tool_content(output))
        _callback(callbacks, 'on_tool', dict(update))
        return True
    elif kind in ('usage_update', 'usage'):
        return _apply_usage(acc, update, callbacks)
    elif kind == 'plan':
        entries = update.get('entries')
        acc.plan_entries = entries if isinstance(entries, list) else []
        acc.plan = acc.plan_entries
        _callback(callbacks, 'on_plan', acc.plan_entries)
        return True
    elif kind == 'notice':
        notice = {key: update.get(key) for key in ('severity', 'title', 'description') if key in update}
        if not hasattr(acc, 'notices'):
            acc.notices = []
        acc.notices.append(notice)
        _callback(callbacks, 'on_notice', notice)
        return True
    elif kind == 'current_mode_update':
        acc.current_mode = update.get('currentModeId') or ''
        return True
    elif kind == 'session_info_update':
        from .thread_titles import is_polluted_native_title
        raw = update.get('title')
        if isinstance(raw, str) and raw.strip() and not is_polluted_native_title(raw):
            acc.session_title = raw.strip()
            acc.native_title = raw.strip()
            acc.native_title_received = True
            _callback(callbacks, 'on_title', raw)
            return True
        return False
    return False


def _attachment_text(text, attachments, include_images=False):
    for item in attachments or ():
        if include_images or not item.get('is_image'):
            path = '.tailai_uploads/' + item['rel_path']
            if path not in text:
                text += '\n' + path
    return text


def _image_blocks(workspace, attachments):
    for path, mime in image_paths(workspace, attachments):
        yield dict(type='image', mimeType=mime, data=base64.b64encode(path.read_bytes()).decode('ascii'))


# 与 dsh_acp_server 一致：行传输、取消竞态和空闲回收共用，协议状态由连接持有。
class _StdioConnection:
    def __init__(self, proc):
        self.turn_ctx = None
        self.proc = proc
        self.serial = 0
        self._closed = False
        self._flush_task = None
        self._write_error = None
        self._stderr = asyncio.create_task(self._drain(proc.stderr))

    @staticmethod
    async def _drain(stream):
        while await stream.read(65536):
            pass

    @classmethod
    async def spawn(cls, argv, env, preexec, workspace, *args):
        turn_ctx = TurnContextFile()
        try:
            turn_ctx.write_from_env(env)
            spawn_env = {**env, TURN_CTX_FILE_ENV: str(turn_ctx.path)}
            if cli_platform.is_windows_platform():
                process_options = {}
            elif preexec is None or preexec is getattr(os, 'setsid', None):
                # 独立会话确保崩溃/取消时按进程组回收，且避免与 get_runner_user_env() 的 os.setsid 重复调用触发 EPERM。
                process_options = dict(start_new_session=True)
            else:
                def process_session():
                    # 先执行调用方 preexec（如 root 降权钩子内部自带 os.setsid）；若仍未独立成组再补建会话。
                    preexec()
                    if os.getpgrp() != os.getpid():
                        os.setsid()
                process_options = dict(preexec_fn=process_session)
            proc = await asyncio.create_subprocess_exec(
                *cli_platform.prepare_subprocess_command(argv, env=spawn_env), cwd=workspace, env=spawn_env,
                limit=16 * 1024 * 1024, **cli_platform.subprocess_kwargs(), **process_options,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            conn = cls(proc, *args)
            conn.turn_ctx = turn_ctx
            return conn
        except BaseException:
            turn_ctx.close()
            raise

    def refresh_turn_context(self, env):
        if self.turn_ctx is not None:
            self.turn_ctx.write_from_env(env)

    def mark_ended(self):
        if self.turn_ctx is not None:
            self.turn_ctx.mark_ended()

    @property
    def reusable(self):
        return not self._closed and self._write_error is None and self.proc.returncode is None

    def write(self, frame):
        if not self.reusable or self.proc.stdin.is_closing():
            raise _ProtocolError('Kimi ACP 连接已关闭')
        self.proc.stdin.write(json.dumps(frame, ensure_ascii=False).encode() + b'\n')
        if self._flush_task is None:
            self._flush_task = asyncio.create_task(self._flush())

    async def _flush(self):
        try:
            await self.proc.stdin.drain()
        except (OSError, RuntimeError) as exc:
            self._write_error = exc
            if not self.proc.stdin.is_closing():
                self.proc.stdin.close()
        finally:
            self._flush_task = None

    async def read(self):
        line = await self.proc.stdout.readline()
        if not line:
            raise _ProtocolError('Kimi ACP 连接已关闭')
        try:
            frame = json.loads(line)
        except (ValueError, UnicodeError) as exc:
            raise _ProtocolError('Kimi ACP 返回了无效 NDJSON') from exc
        if not isinstance(frame, dict):
            raise _ProtocolError('Kimi ACP 返回了非对象数据')
        return frame

    async def call(self, method, **params):
        key = self.request(method, **params)
        async with asyncio.timeout(40):
            while True:
                frame = await self.read()
                if self.is_response(frame) and frame.get('id') == key:
                    return self.result(frame)

    async def aclose(self):
        if self._closed:
            return
        self._closed = True
        try:
            self.mark_ended()
            await self._close_process()
        finally:
            if self.turn_ctx is not None:
                self.turn_ctx.close()

    async def _close_process(self):
        if not self.proc.stdin.is_closing():
            self.proc.stdin.close()
        stdout = asyncio.create_task(self._drain(self.proc.stdout))
        tasks = [stdout, self._stderr]
        try:
            try:
                await asyncio.wait_for(self.proc.wait(), 1)
                return
            except TimeoutError:
                pass
            if cli_platform.is_windows_platform():
                try:
                    self.proc.kill()
                except ProcessLookupError:
                    pass
            else:
                try:
                    os.killpg(self.proc.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
            try:
                await asyncio.wait_for(self.proc.wait(), 1)
                return
            except TimeoutError:
                pass
            if not cli_platform.is_windows_platform():
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                try:
                    self.proc.kill()
                except ProcessLookupError:
                    pass
            await asyncio.wait_for(self.proc.wait(), 2)
        finally:
            # 直接子进程退出不等于进程组空：补杀仍存活的工具/终端后代，防孤儿。
            if not cli_platform.is_windows_platform():
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if self._flush_task is not None:
                tasks.append(self._flush_task)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


class KimiAcpPool:
    """按进程隔离的常驻连接池；跨事件循环的旧连接也会被丢弃。"""

    def __init__(self, max_idle=_POOL_MAX_IDLE, idle_seconds=_POOL_IDLE_SECONDS):
        self.max_idle = max_idle
        self.idle_seconds = idle_seconds
        self.entries = {}

    async def take(self, key):
        loop = asyncio.get_running_loop()
        for conn, (entry_key, entry_loop, _) in reversed(list(self.entries.items())):
            if entry_key != key or entry_loop is not loop:
                continue
            entry = self.entries.pop(conn)
            _, _, timer = entry
            timer.cancel()
            if conn.reusable:
                return conn
            await conn.aclose()
        return None

    async def put(self, key, conn):
        if not conn.reusable:
            await conn.aclose()
            return
        loop = asyncio.get_running_loop()
        self.entries[conn] = key, loop, loop.call_later(self.idle_seconds, self.expire, conn)
        matching = [item for item, (entry_key, entry_loop, _) in self.entries.items()
                    if entry_key == key and entry_loop is loop]
        if len(matching) > self.max_idle:
            await self.discard(matching[0])

    def expire(self, conn):
        if self.entries.pop(conn, None) is not None:
            asyncio.create_task(conn.aclose())

    async def discard(self, conn):
        entry = self.entries.pop(conn, None)
        if entry is not None:
            entry[2].cancel()
        await conn.aclose()

    async def stop(self):
        connections = list(self.entries)
        await asyncio.gather(*(self.discard(conn) for conn in connections), return_exceptions=True)

    async def shutdown_all(self):
        await self.stop()

    async def close(self):
        await self.stop()


class _KimiConnection(_StdioConnection):
    def __init__(self, proc, permission):
        super().__init__(proc)
        self.permission = permission
        self.capabilities = {}
        self.session_id = None
        self.config_options = {}
        self.available_commands = []

    def request(self, method, **params):
        self.serial += 1
        self.write(dict(jsonrpc='2.0', id=self.serial, method=method, params=params))
        return self.serial

    @staticmethod
    def is_response(frame):
        return 'id' in frame and 'method' not in frame

    @staticmethod
    def result(frame):
        if error := frame.get('error'):
            raise _ProtocolError(error.get('message') or 'Kimi ACP 请求失败', error.get('code'))
        return frame['result'] or {}

    def _permission_outcome(self, params):
        options = params.get('options') or ()
        kinds = ('reject_once',) if self.permission == 'plan' else ('allow_once', 'allow_always')
        # plan_review 在只读模式优先选择“修改计划”，绝不批准写操作。
        if self.permission == 'plan':
            kinds = ('reject_once',)
        choices = {item.get('kind'): item.get('optionId') for item in options
                   if isinstance(item, dict) and item.get('kind') in kinds and item.get('optionId')}
        selected = next((choices[kind] for kind in kinds if kind in choices), None)
        if self.permission == 'plan' and selected and 'revise' in str(selected).lower():
            return dict(outcome='selected', optionId=selected)
        return dict(outcome='selected', optionId=selected) if selected else dict(outcome='cancelled')

    def _client_request(self, frame):
        """所有 client 请求都必须立即应答，避免会话永久挂起。"""
        method = frame.get('method')
        params = frame.get('params') or {}
        if method == 'session/request_permission':
            result = dict(outcome=self._permission_outcome(params))
        elif method == 'elicitation/create':
            result = dict(action='cancel', content=None)
        elif method == 'fs/write_text_file':
            # 当前不声明 fs 能力；不伪造成功，也不在 auto 模式下越权写文件。
            self.write(dict(jsonrpc='2.0', id=frame['id'],
                            error=dict(code=-32601, message='工作台不支持写文件请求')))
            return
        else:
            self.write(dict(jsonrpc='2.0', id=frame['id'],
                            error=dict(code=-32601, message='工作台不支持此交互请求')))
            return
        self.write(dict(jsonrpc='2.0', id=frame['id'], result=result))

    async def read(self):
        frame = await super().read()
        if 'id' in frame and 'method' in frame:
            self._client_request(frame)
        return frame

    def cancel(self):
        if self.session_id:
            self.write(dict(jsonrpc='2.0', method='session/cancel', params=dict(sessionId=self.session_id)))

    def update_options(self, state):
        self.config_options.update(_config_entries(state))

    def select_model(self, model):
        option = self.config_options.get('model')
        if not isinstance(option, dict):
            return ''
        return next((value for value in _option_values(option) if _match_model_value(value, model)), '')

    async def bind(self, workspace, resume, model, effort):
        caps = self.capabilities.get('sessionCapabilities') or {}
        # 同进程重复恢复会遭服务端拒绝；目标会话已激活时直接沿用。
        if not resume or self.session_id != resume:
            if self.session_id and 'close' in caps:
                try:
                    await self.call('session/close', sessionId=self.session_id)
                except _ProtocolError:
                    pass
                self.session_id = None
            params = dict(cwd=workspace, mcpServers=[])
            if resume:
                try:
                    state = await self.call('session/resume', sessionId=resume, **params)
                except _ProtocolError:
                    # 旧版/兼容实现可能只暴露 load；load 也失败才创建新会话。
                    try:
                        state = await self.call('session/load', sessionId=resume, **params)
                    except _ProtocolError:
                        state = await self.call('session/new', **params)
                        resume = ''
            else:
                state = await self.call('session/new', **params)
            # 2.10.0 的 resume/load 回执不含 sessionId，必须沿用请求 ID。
            self.session_id = state.get('sessionId') or resume
            if not self.session_id:
                raise _ProtocolError('Kimi ACP 未返回会话标识')
            self.config_options.clear()
            self.update_options(state)
        # 每轮显式同步模式，plan 失败时 fail closed，绝不带着未知权限继续执行。
        await self.call('session/set_mode', sessionId=self.session_id, modeId=self.permission)
        if model:
            value = self.select_model(model)
            try:
                if value:
                    state = await self.call('session/set_config_option', sessionId=self.session_id,
                                            configId='model', value=value)
                    self.update_options(state)
                else:
                    await self.call('session/set_model', sessionId=self.session_id, modelId=model)
            except _ProtocolError as exc:
                if value:
                    try:
                        await self.call('session/set_model', sessionId=self.session_id, modelId=model)
                    except _ProtocolError as fallback_exc:
                        self._record_config_warning(model, fallback_exc)
                else:
                    self._record_config_warning(model, exc)
        if effort:
            await self._set_thinking(effort)

    def _record_config_warning(self, requested, error):
        warning = f'Kimi 配置 {requested!r} 未生效，已安全降级：{_error_text(error)}'
        if not hasattr(self, 'config_warnings'):
            self.config_warnings = []
        self.config_warnings.append(warning)

    async def _set_thinking(self, effort):
        option = self.config_options.get('thinking')
        if not isinstance(option, dict):
            return  # 当前模型不支持 thinking 是正常情况。
        values = _option_values(option)
        requested = str(effort).strip().lower()
        value = requested if requested in values else ''
        if not value and requested in ('off', 'none', 'disabled') and 'off' in values:
            value = 'off'
        elif not value and 'on' in values:
            # 2.10.0 会把 on 映射到模型默认 effort，从而兼容 low/medium/high。
            value = 'on'
        if not value:
            self._record_config_warning(effort, '模型没有匹配的思考档位')
            return
        try:
            state = await self.call('session/set_config_option', sessionId=self.session_id,
                                    configId='thinking', value=value)
            self.update_options(state)
            if value != requested:
                acc = getattr(self, 'acc', None)
                if acc is not None and hasattr(acc, 'record_effective_effort'):
                    effective = state.get('configOptions') or []
                    current = next((item.get('currentValue') for item in effective
                                    if isinstance(item, dict) and item.get('id') == 'thinking'), value)
                    acc.record_effective_effort(current, requested=requested, source='kimi-acp')
        except _ProtocolError as exc:
            self._record_config_warning(effort, exc)

    def prompt(self, text, workspace, attachments):
        image = self.capabilities.get('promptCapabilities', {}).get('image', False)
        blocks = [dict(type='text', text=_attachment_text(text, attachments, include_images=not image))]
        if image:
            blocks.extend(_image_blocks(workspace, attachments))
        return self.request('session/prompt', sessionId=self.session_id, prompt=blocks)


_POOL = KimiAcpPool()


def _pool_key(binary, workspace, permission, account_key, env, env_sig):
    # 即使调用方提供 env_sig，也再核对真实环境，防止错误签名造成串号。
    data = json.dumps([env.get(key) for key in _POOL_ENV_KEYS], ensure_ascii=False)
    actual = hashlib.sha256(data.encode()).digest()
    return str(binary), str(workspace), permission, str(account_key or ''), str(env_sig or ''), actual


async def close_kimi_pool():
    """关闭当前事件循环中的空闲 Kimi ACP 连接。"""
    await _POOL.stop()


async def shutdown_kimi_acp_pool():
    """应用退出时关闭全部空闲连接；运行中的连接由各自回合回收。"""
    await close_kimi_pool()


async def _run_with_stop(conn, run, stop_event):
    if stop_event is None:
        return await run()
    active = asyncio.create_task(run())
    stop = asyncio.create_task(stop_event.wait())
    try:
        await asyncio.wait((active, stop), return_when=asyncio.FIRST_COMPLETED)
        if not stop_event.is_set():
            return active.result()
        try:
            conn.cancel()
        except _IO_ERRORS:
            pass
        return 130, '本轮已取消'
    finally:
        for task in (active, stop):
            if not task.done():
                task.cancel()
        await asyncio.gather(active, stop, return_exceptions=True)


async def _run_pooled(*, pool, key, open_connection, run, acc, control, register, reuse_pool, stop_event, env=None):
    try:
        if stop_event is not None and stop_event.is_set():
            return acc, 130, '本轮已取消'
        conn = await pool.take(key) if reuse_pool else None
        borrowed = conn is not None
        while True:
            healthy = False
            try:
                if conn is None:
                    conn = await open_connection()
                elif env is not None:
                    conn.refresh_turn_context(env)
                register(conn.proc)
                rc, error = await _run_with_stop(conn, lambda: run(conn, borrowed), stop_event)
                healthy = rc == 0
                return acc, rc, error
            except _SetupFailed as exc:
                if not borrowed:
                    return acc, 1, _error_text(exc)
            except _IO_ERRORS as exc:
                return acc, 1, _error_text(exc)
            finally:
                if control is not None:
                    control.send_native = None
                if conn is not None:
                    if healthy and reuse_pool and (stop_event is None or not stop_event.is_set()):
                        # 归还温热连接前必须封口本轮上下文。
                        conn.mark_ended()
                        await pool.put(key, conn)
                    else:
                        await conn.aclose()
            borrowed, conn = False, None
    finally:
        if control is not None:
            control.close()


async def _dispatch_update(conn, frame, acc, progress, callbacks):
    """分发当前会话的通知；非本会话或非更新帧直接忽略。"""
    if frame.get('method') != 'session/update':
        return
    params = frame.get('params')
    if not isinstance(params, dict) or params.get('sessionId') != conn.session_id:
        return
    update = params.get('update')
    if not isinstance(update, dict):
        return
    if update.get('sessionUpdate') == 'config_option_update':
        conn.update_options(update)
    elif _feed_update(acc, update, callbacks):
        progress()


async def _drain_prompt_tail(conn, acc, progress, callbacks):
    """有界排空响应后的异步通知，避免用量/通知在下一会话绑定后串会话。"""
    try:
        async with asyncio.timeout(_TAIL_DRAIN_SECONDS):
            while True:
                await _dispatch_update(conn, await conn.read(), acc, progress, callbacks)
    except TimeoutError:
        pass


async def _run_prompt(conn, workspace, prompt, attachments, acc, progress, callbacks):
    active = conn.prompt(prompt, workspace, attachments)
    while True:
        frame = await conn.read()
        if frame.get('method') == 'session/update':
            await _dispatch_update(conn, frame, acc, progress, callbacks)
            continue
        if not conn.is_response(frame) or frame.get('id') != active:
            continue
        result = conn.result(frame)
        _apply_usage(acc, result.get('usage'), callbacks)
        await _drain_prompt_tail(conn, acc, progress, callbacks)
        _callback(callbacks, 'on_session', conn.session_id or '')
        reason = result.get('stopReason')
        if reason in (None, 'end_turn'):
            return 0, ''
        if reason == 'cancelled':
            return 130, '本轮已取消'
        return 1, f'Kimi ACP 停止原因：{reason}'


async def run_kimi_acp_turn(
        *, binary, env, preexec, workspace, prompt, model='', effort='', permission='auto',
        resume=None, attachments=None, control=None, acc=None, progress=None, register=None,
        reuse_pool=True, stop_event=None, account_key='', env_sig=None, callbacks=None,
        on_delta=None, on_thinking=None, on_tool=None, on_usage=None, on_session=None,
        on_plan=None, on_notice=None, on_warning=None, on_title=None):
    """执行一轮 Kimi ACP 会话；调用签名与 run_dsh_acp_server 兼容。

    account_key/env_sig 可显式细分连接池；默认环境指纹已覆盖 Kimi 凭据、
    模型出口与代理。所有会话创建/恢复失败均可安全回退，不影响主对话。
    """
    mode = 'plan' if permission == 'plan' else 'auto'
    env = env or {}
    workspace = str(workspace)
    resume = str(resume or '')
    progress = progress or (lambda: None)
    register = register or (lambda proc: None)
    acc = acc if acc is not None else _new_acc()
    callbacks = dict(callbacks or {})
    callbacks.update({key: value for key, value in dict(
        on_delta=on_delta, on_thinking=on_thinking, on_tool=on_tool, on_usage=on_usage,
        on_session=on_session, on_plan=on_plan, on_notice=on_notice, on_warning=on_warning, on_title=on_title,
    ).items() if value is not None})

    async def open_connection():
        return await _KimiConnection.spawn([binary, 'acp'], env, preexec, workspace, mode)

    async def run(conn, borrowed):
        conn.permission = mode
        conn.acc = acc
        conn.config_warnings = []
        try:
            if not borrowed:
                reply = await conn.call('initialize', protocolVersion=1,
                                        clientCapabilities=dict(session=dict(notices={})),
                                        clientInfo=dict(name='tailai', version='1.0'))
                if reply.get('protocolVersion') != 1:
                    raise _ProtocolError('Kimi ACP 协议版本不兼容')
                conn.capabilities = reply.get('agentCapabilities') or {}
            await conn.bind(workspace, resume, model, effort)
        except _IO_ERRORS as exc:
            raise _SetupFailed(_error_text(exc)) from exc
        acc.session_id = conn.session_id or ''
        for warning in conn.config_warnings:
            if not hasattr(acc, 'config_warnings'):
                acc.config_warnings = []
            acc.config_warnings.append(warning)
            _callback(callbacks, 'on_warning', warning)
        _callback(callbacks, 'on_session', acc.session_id)
        if getattr(acc, 'session_title', ''):
            acc.native_title = acc.session_title
            acc.native_title_received = True
            _callback(callbacks, 'on_title', acc.session_title)
        progress()
        return await _run_prompt(conn, workspace, prompt, attachments, acc, progress, callbacks)

    return await _run_pooled(
        pool=_POOL, key=_pool_key(binary, workspace, mode, account_key, env, env_sig),
        open_connection=open_connection, run=run, acc=acc, control=control,
        register=register, reuse_pool=reuse_pool, stop_event=stop_event, env=env,
    )
