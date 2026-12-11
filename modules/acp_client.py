"""通用 ACP（Agent Client Protocol）stdio 客户端。

仅实现公开的 JSON-RPC 2.0 / NDJSON 协议，不依赖任何具体代理源码。
每次调用启动一个独立子进程，回合结束后完整回收进程及其进程组。
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import signal
from typing import Any, AsyncIterator

from . import cli_platform

_READ_LIMIT = 4 << 20
_STDERR_LIMIT = 16 << 10
_CANCEL_GRACE_SECONDS = 1.5
_WRITE_TOOL_KINDS = {'edit', 'write', 'delete', 'execute', 'move', 'shell', 'command'}
_READONLY_TOOL_KINDS = {'read', 'search', 'fetch', 'think'}
_WRITE_NAME_WORDS = {
    'write', 'edit', 'patch', 'delete', 'remove', 'exec', 'execute', 'run', 'bash',
    'shell', 'command', 'apply', 'create', 'mkdir', 'rm', 'mv',
}
_READONLY_TOOL_NAMES = {
    'read', 'list', 'ls', 'cat', 'grep', 'glob', 'search', 'find', 'fetch',
    'view', 'stat', 'diff', 'status', 'log', 'think',
}


class _RpcError(RuntimeError):
    """带 JSON-RPC 错误码的代理错误。"""

    def __init__(self, code: Any, message: str, data: Any = None):
        super().__init__(message)
        self.code = code
        self.data = data


class _TurnCancelled(Exception):
    """取消宽限期已到，主动结束本回合。"""


class _Connection:
    """单一读取循环分发响应、通知和反向请求，避免代理与客户端互相等待。"""

    def __init__(self, process: asyncio.subprocess.Process, permission_mode: str,
                 cancel_event: asyncio.Event | None):
        self.process = process
        self.permission_mode = permission_mode
        self.cancel_event = cancel_event
        self.serial = 0
        self.session_id = ''
        self.capabilities: dict[str, Any] = {}
        self.auth_methods: list[Any] = []
        self.events: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self.pending: dict[Any, asyncio.Future[Any]] = {}
        self.write_lock = asyncio.Lock()
        self.stderr = bytearray()
        self.own_process_group = os.name != 'nt'

    async def drain_stderr(self) -> None:
        """持续排空 stderr，只保留末尾 16KB，防止管道填满造成死锁。"""
        while True:
            chunk = await self.process.stderr.read(4096)
            if not chunk:
                return
            self.stderr.extend(chunk)
            if len(self.stderr) > _STDERR_LIMIT:
                del self.stderr[:len(self.stderr) - _STDERR_LIMIT]

    def stderr_tail(self) -> str:
        return self.stderr.decode('utf-8', errors='replace').strip()[-800:]

    async def send(self, frame: dict[str, Any]) -> None:
        payload = json.dumps(frame, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n'
        async with self.write_lock:
            self.process.stdin.write(payload)
            await self.process.stdin.drain()

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        await self.send({'jsonrpc': '2.0', 'method': method, 'params': params})

    async def call(self, method: str, params: dict[str, Any]) -> Any:
        self.serial += 1
        request_id = self.serial
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        try:
            await self.send({'jsonrpc': '2.0', 'id': request_id, 'method': method, 'params': params})
            return await future
        finally:
            self.pending.pop(request_id, None)

    async def read_loop(self) -> None:
        try:
            while True:
                line = await self.process.stdout.readline()
                if not line:
                    raise _RpcError(-32000, 'ACP 代理关闭了标准输出')
                try:
                    frame = json.loads(line)
                except (ValueError, UnicodeError) as exc:
                    raise _RpcError(-32700, 'ACP 代理返回了无效的 NDJSON JSON') from exc
                if not isinstance(frame, dict):
                    raise _RpcError(-32600, 'ACP 代理返回了非对象 JSON-RPC 帧')
                if 'id' in frame and 'method' in frame:
                    await self.handle_client_request(frame)
                elif 'id' in frame:
                    future = self.pending.pop(frame['id'], None)
                    if future is not None and not future.done():
                        if frame.get('error') is not None:
                            error = frame['error']
                            if not isinstance(error, dict):
                                error = {'message': str(error)}
                            future.set_exception(_RpcError(
                                error.get('code', -32603),
                                str(error.get('message') or 'ACP 请求失败'), error.get('data'),
                            ))
                        else:
                            future.set_result(frame.get('result') or {})
                elif frame.get('method') == 'session/update':
                    event = _project_update(frame.get('params'))
                    if event is not None:
                        self.events.put_nowait(event)
                # 其余通知没有需要投影的状态，读取后直接丢弃。
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(exc)
            self.pending.clear()
            self.events.put_nowait(None)
        finally:
            self.events.put_nowait(None)

    async def handle_client_request(self, frame: dict[str, Any]) -> None:
        """所有 agent → client 请求都必须立即得到确定答复。"""
        method = frame.get('method')
        if method == 'session/request_permission':
            option_id = _permission_option(frame.get('params'), self.permission_mode)
            if option_id is None:
                result: dict[str, Any] = {'outcome': {'outcome': 'cancelled'}}
            else:
                result = {'outcome': {'outcome': 'selected', 'optionId': option_id}}
            await self.send({'jsonrpc': '2.0', 'id': frame['id'], 'result': result})
            tool = frame.get('params', {}).get('toolCall') or {}
            self.events.put_nowait({
                'type': 'tool', 'call_id': tool.get('toolCallId') or '',
                'name': tool.get('title') or tool.get('kind') or 'permission',
                'status': 'permission', 'input': tool.get('rawInput'),
                'output': result['outcome'],
            })
        else:
            await self.send({
                'jsonrpc': '2.0', 'id': frame['id'],
                'error': {'code': -32601, 'message': 'Method not supported by client'},
            })

    async def watch_cancel(self) -> None:
        if self.cancel_event is None:
            return
        await self.cancel_event.wait()
        if self.session_id:
            await self.notify('session/cancel', {'sessionId': self.session_id})
        try:
            await asyncio.wait_for(self.process.wait(), _CANCEL_GRACE_SECONDS)
        except TimeoutError:
            pass
        raise _TurnCancelled('已请求 ACP 代理取消，等待取消宽限期结束')

    async def wait_prompt(self, future: asyncio.Future[Any], cancel_task: asyncio.Task[None] | None) -> None:
        """等待 prompt 回执，同时把流式事件交给调用方。"""
        pending_event: asyncio.Task[dict[str, Any] | None] | None = asyncio.create_task(self.events.get())
        try:
            while not future.done():
                if pending_event is None:
                    pending_event = asyncio.create_task(self.events.get())
                watched = [future, pending_event]
                if cancel_task is not None:
                    watched.append(cancel_task)
                done, _ = await asyncio.wait(watched, return_when=asyncio.FIRST_COMPLETED)
                if pending_event in done:
                    event = pending_event.result()
                    pending_event = None
                    if event is not None:
                        yield event
                    elif not future.done():
                        if cancel_task is not None and cancel_task.done():
                            await cancel_task
                            raise _TurnCancelled('已请求 ACP 代理取消')
                        raise _RpcError(-32000, 'ACP 代理在 prompt 完成前关闭了标准输出')
                if not future.done() and cancel_task is not None and cancel_task in done:
                    # 监听任务在代理退出或 1.5 秒宽限期结束后才结束。
                    await cancel_task
                    raise _TurnCancelled('已请求 ACP 代理取消')
            # 先接管已完成的 get 任务，避免它和下面的排空竞争同一个队列项。
            if pending_event is not None:
                # get 可能已被队列唤醒但任务尚未恢复；直接 cancel 会丢掉它取走的尾事件。
                await asyncio.wait({pending_event}, timeout=0.02)
                if pending_event.done():
                    event = pending_event.result()
                    if event is not None:
                        yield event
                pending_event.cancel()
                await asyncio.gather(pending_event, return_exceptions=True)
                pending_event = None
            # 回执与尾通知可能在同一读取批次：给读取循环一个短暂空闲窗口，
            # 不能 future 一完成就取消尚未投递的 text/thinking/tool/usage。
            deadline = asyncio.get_running_loop().time() + 0.05
            while True:
                try:
                    event = await asyncio.wait_for(
                        self.events.get(), max(0.001, min(0.02, deadline - asyncio.get_running_loop().time())))
                except TimeoutError:
                    break
                if event is None:
                    break
                yield event
                if asyncio.get_running_loop().time() >= deadline:
                    break
        finally:
            if pending_event is not None:
                pending_event.cancel()
                await asyncio.gather(pending_event, return_exceptions=True)


def _text_content(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        block = value.get('content') if value.get('type') == 'content_block' else value
        if isinstance(block, dict) and block.get('type') == 'text':
            return str(block.get('text') or '')
        if isinstance(value.get('text'), str):
            return value['text']
    return ''


def _project_update(params: Any) -> dict[str, Any] | None:
    """把 ACP session/update 投影成前端使用的精简事件。"""
    if not isinstance(params, dict):
        return None
    update = params.get('update')
    if not isinstance(update, dict):
        return None
    kind = update.get('sessionUpdate')
    if kind in ('agent_message_chunk', 'agent_message'):
        text = _text_content(update.get('content')) or _text_content(update)
        return {'type': 'text', 'text': text} if text else None
    if kind in ('agent_thought_chunk', 'agent_thought'):
        text = _text_content(update.get('content')) or _text_content(update)
        return {'type': 'thinking', 'text': text} if text else None
    if kind in ('tool_call', 'tool_call_update'):
        return {
            'type': 'tool',
            'call_id': str(update.get('toolCallId') or update.get('id') or ''),
            'name': str(update.get('title') or update.get('name') or update.get('kind') or 'tool'),
            'status': str(update.get('status') or ('pending' if kind == 'tool_call' else '')),
            'input': update.get('rawInput', update.get('args')),
            'output': update.get('rawOutput') if update.get('rawOutput') is not None else update.get('content'),
        }
    if kind == 'plan':
        entries = update.get('entries')
        if not isinstance(entries, list) or not entries:
            return None
        lines = []
        for entry in entries:
            if isinstance(entry, dict):
                lines.append('- [{}] {}'.format(entry.get('status') or 'pending', entry.get('content') or entry.get('title') or ''))
            else:
                lines.append('- {}'.format(entry))
        return {'type': 'thinking', 'text': '计划：\n' + '\n'.join(lines)}
    if kind in ('usage_update', 'usage'):
        usage = update.get('usage') or update.get('tokenUsage')
        if not isinstance(usage, dict):
            usage = {key: update[key] for key in ('used', 'size', 'tokenUsage') if key in update}
        return {'type': 'usage', 'usage': usage} if usage else None
    return None


def _is_readonly_tool_call(tool: Any) -> bool:
    """plan 模式只依据 kind 和标题/名称放行，绝不扫描 rawInput 参数内容。"""
    if not isinstance(tool, dict):
        return False
    kind = str(tool.get('kind') or '').strip().lower()
    # 标题和工具名可能使用 camelCase、下划线或连字符，统一分词后精确匹配。
    label = ' '.join(str(tool.get(key) or '') for key in ('title', 'name', 'toolName'))
    label = re.sub(r'([a-z0-9])([A-Z])', r'\1 \2', label).lower()
    words = set(re.findall(r'[a-z0-9]+', label))
    if kind in _WRITE_TOOL_KINDS or words & _WRITE_NAME_WORDS:
        return False
    if kind in _READONLY_TOOL_KINDS:
        return True
    # 未知 kind 只有在工具名含明确只读动词时才放行，其余一律拒绝。
    return bool(words & _READONLY_TOOL_NAMES)


def _permission_option(params: Any, mode: str) -> str | None:
    if not isinstance(params, dict):
        return None
    options = [item for item in (params.get('options') or [])
               if isinstance(item, dict) and isinstance(item.get('optionId'), str) and item['optionId']]
    kinds = {item.get('kind'): item['optionId'] for item in options}
    if mode == 'plan':
        tool = params.get('toolCall') or {}
        if _is_readonly_tool_call(tool) and 'allow_once' in kinds:
            return kinds['allow_once']
        return kinds.get('reject_once') or kinds.get('reject_always')
    if mode in ('auto', 'delegate'):
        if 'allow_once' in kinds:
            return kinds['allow_once']
        if 'allow_always' in kinds:
            return kinds['allow_always']
        return next((item['optionId'] for item in options if 'reject' not in str(item.get('kind', '')).lower()), None)
    return kinds.get('reject_once') or kinds.get('reject_always')


def _is_auth_error(exc: _RpcError) -> bool:
    text = '{} {} {}'.format(exc.code, exc, exc.data).lower()
    markers = ('auth', 'credential', 'login', 'log in', 'unauthorized', 'forbidden',
               'token', 'api key', 'apikey', '授权', '登录', '凭据', '令牌')
    return any(marker in text for marker in markers)


async def _close_process(connection: _Connection | None) -> tuple[int, bool]:
    """关闭管道并 terminate → wait → kill；返回真实退出码及是否由客户端强杀。"""
    if connection is None:
        return -1, False
    process = connection.process
    terminated_by_client = False
    # 回执后代理可能自行退出，先给极短窗口，避免把正常退出误报成 -15。
    if process.returncode is None:
        try:
            await asyncio.wait_for(process.wait(), 0.1)
        except TimeoutError:
            pass
    if connection.own_process_group and process.returncode is None:
        terminated_by_client = True
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
    if process.returncode is None:
        terminated_by_client = True
        try:
            process.terminate()
        except ProcessLookupError:
            pass
    try:
        await asyncio.wait_for(process.wait(), 1.0)
    except TimeoutError:
        terminated_by_client = True
        try:
            process.kill()
        except ProcessLookupError:
            pass
        if connection.own_process_group:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        await asyncio.wait_for(process.wait(), 1.0)
    if connection.own_process_group:
        # 主进程退出后仍可能有后代占着管道，补发 SIGKILL 清理整组。
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    if not process.stdin.is_closing():
        process.stdin.close()
        try:
            await process.stdin.wait_closed()
        except (OSError, RuntimeError):
            pass
    return process.returncode if process.returncode is not None else -1, terminated_by_client


async def _close_stdin(process: asyncio.subprocess.Process) -> None:
    """正常回执后发送 EOF，让一次性代理自行退出；BrokenPipe 无需再处理。"""
    try:
        if not process.stdin.is_closing():
            process.stdin.close()
            await process.stdin.wait_closed()
    except (AttributeError, OSError, RuntimeError):
        pass


async def run_acp_turn(
    command: list[str],
    prompt: str,
    workspace_dir: str,
    *,
    env: dict[str, str] | None = None,
    permission_mode: str = 'auto',
    resume_session_id: str = '',
    timeout: float = 300.0,
    cancel_event: asyncio.Event | None = None,
    client_name: str = 'tail-ai-hub',
    client_version: str = '1.0',
) -> AsyncIterator[dict[str, Any]]:
    """运行一个 ACP 回合，依次产出 session/text/thinking/tool/usage/error/done 事件。

    command 是参数数组且绝不经过 shell；workspace_dir 同时作为 cwd 和会话目录。
    resume_session_id 优先恢复会话，代理报错或能力不足时安全降级为新会话。
    """
    connection: _Connection | None = None
    reader: asyncio.Task[None] | None = None
    stderr_task: asyncio.Task[None] | None = None
    cancel_task: asyncio.Task[None] | None = None
    session_id = ''
    had_output = False
    returncode = -1
    error: Exception | None = None
    cancelled = False
    prompt_completed = False
    try:
        if not command:
            raise ValueError('ACP 启动命令不能为空')
        if timeout <= 0:
            raise ValueError('ACP 回合超时时间必须大于 0')
        workspace = os.path.abspath(os.path.expanduser(workspace_dir))
        if not os.path.isdir(workspace):
            raise ValueError(f'ACP 工作目录不存在或不是目录：{workspace}')
        async with asyncio.timeout(timeout):
            spawn_env = cli_platform.ensure_runner_env({**os.environ, **(env or {})})
            process = await asyncio.create_subprocess_exec(
                *cli_platform.prepare_subprocess_command(command, env=spawn_env),
                cwd=workspace, env=spawn_env,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE, limit=_READ_LIMIT,
                **({'start_new_session': True} if os.name != 'nt' else {}),
                **cli_platform.subprocess_kwargs(),
            )
            connection = _Connection(process, permission_mode, cancel_event)
            reader = asyncio.create_task(connection.read_loop())
            stderr_task = asyncio.create_task(connection.drain_stderr())
            initialized = await connection.call('initialize', {
                'protocolVersion': 1, 'clientCapabilities': {},
                'clientInfo': {'name': client_name, 'version': client_version},
            })
            connection.capabilities = initialized.get('agentCapabilities') or {}
            connection.auth_methods = initialized.get('authMethods') or []
            base_params = {'cwd': workspace, 'mcpServers': []}
            state: dict[str, Any] | None = None
            if resume_session_id:
                session_caps = connection.capabilities.get('sessionCapabilities') or {}
                if connection.capabilities.get('loadSession'):
                    method = 'session/load'
                elif isinstance(session_caps, dict) and session_caps.get('resume'):
                    method = 'session/resume'
                else:
                    method = ''
                if method:
                    try:
                        state = await connection.call(method, {**base_params, 'sessionId': resume_session_id})
                    except _RpcError:
                        state = None
            if not state:
                state = await connection.call('session/new', base_params)
            session_id = str(state.get('sessionId') or '')
            if not session_id:
                raise _RpcError(-32603, 'ACP 代理未返回 sessionId')
            connection.session_id = session_id
            yield {'type': 'session', 'session_id': session_id}
            if cancel_event is not None:
                cancel_task = asyncio.create_task(connection.watch_cancel())
            prompt_future = asyncio.create_task(connection.call('session/prompt', {
                'sessionId': session_id, 'prompt': [{'type': 'text', 'text': prompt}],
            }))
            try:
                async for event in connection.wait_prompt(prompt_future, cancel_task):
                    if event['type'] in ('text', 'thinking', 'tool'):
                        had_output = True
                    yield event
                result = await prompt_future
                # 只有完整取得无 error 的 prompt 回执才标记成功，后续清理不得误报。
                prompt_completed = True
            finally:
                if not prompt_future.done():
                    prompt_future.cancel()
                await asyncio.gather(prompt_future, return_exceptions=True)
            # 常驻 ACP 代理收到 prompt 回执后不会自杀：先 EOF + <=1 秒优雅窗口。
            await _close_stdin(process)
            try:
                await asyncio.wait_for(process.wait(), 0.6)
            except TimeoutError:
                pass
            usage = result.get('usage') or result.get('tokenUsage')
            if isinstance(usage, dict):
                yield {'type': 'usage', 'usage': usage}
    except asyncio.TimeoutError:
        error = TimeoutError(f'ACP 回合超时（{timeout:g} 秒）')
    except asyncio.CancelledError:
        error = RuntimeError('ACP 回合被调用方取消')
    except _TurnCancelled:
        # 用户主动取消是正常收尾，不把预期的进程终止再报成错误。
        cancelled = True
    except _RpcError as exc:
        if _is_auth_error(exc):
            error = RuntimeError(
                f'ACP 代理需要登录或授权（{exc}）。请在终端手动启动并运行该 CLI，'
                '完成登录/授权后重试；本客户端不会代存凭据。'
            )
        else:
            error = exc
    except Exception as exc:
        error = exc
    finally:
        # 先停止读取和取消监听，再终止进程；stderr 需在进程退出后排空。
        tasks = [task for task in (reader, cancel_task) if task is not None]
        for task in tasks:
            if not task.done():
                task.cancel()
        returncode, terminated_by_client = await _close_process(connection)
        # 已完成正常回执的常驻代理由客户端收场时，-15/-9 不代表本轮失败。
        # 未取得回执、崩溃、超时、取消均保持真实退出码与 error。
        if prompt_completed and terminated_by_client and error is None and not cancelled:
            returncode = 0
        if stderr_task is not None:
            try:
                await asyncio.wait_for(asyncio.shield(stderr_task), 1.0)
            except (TimeoutError, asyncio.CancelledError):
                stderr_task.cancel()
            tasks.append(stderr_task)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
    if error is not None:
        text = str(error) or error.__class__.__name__
        # EOF/协议异常时 _close_process 已等待并取得真实退出码，附在错误中便于排查。
        if connection is not None and returncode != -1:
            text += f'\nACP 进程退出码：returncode={returncode}'
        tail = connection.stderr_tail() if connection is not None else ''
        if tail:
            text += f'\nACP stderr 尾部：{tail}'
        yield {'type': 'error', 'text': text}
    elif returncode != 0 and not had_output and not cancelled:
        text = f'ACP 代理异常退出（returncode={returncode}），且未返回正文'
        tail = connection.stderr_tail() if connection is not None else ''
        if tail:
            text += f'\nACP stderr 尾部：{tail}'
        yield {'type': 'error', 'text': text}
    yield {'type': 'done', 'returncode': returncode, 'session_id': session_id}
