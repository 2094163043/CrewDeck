"""DeepSeek Harness（dsh）ACP v1 标准输入输出适配器。"""
import asyncio
import base64
import hashlib
import json
import os
import re
from pathlib import Path
from types import SimpleNamespace

from . import slash_commands
from . import cli_platform
from .attachments import image_paths
from .turn_control import TURN_CTX_FILE_ENV, TurnContextFile

_POOL_MAX_IDLE = 3
_POOL_IDLE_SECONDS = 180.0
_POOL_ENV_KEYS = (
    'HOME', 'DSH_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
)
_MISSING_AUTH_NOTE = '尚未配置 DeepSeek API Key，请打开终端运行配 Key 向导'
_CRED_KEY_RE = re.compile(
    r'''^[ \t]*(?:-[ \t]*)?["']?DEEPSEEK_API_KEY["']?[ \t]*:[ \t]*(?P<value>.*)$''', re.M)
_RECORD_TOKEN_RE = re.compile(
    r'''^[ \t]+(?:key|token|access|access_token|accessToken|refresh|refresh_token|refreshToken|api_key|apiKey)'''
    r'''[ \t]*:[ \t]*(?P<value>.*)$''', re.M)
_TOOL_ARG_KEYS = (
    'CommandLine', 'command', 'Path', 'AbsolutePath', 'TargetFile',
    'DirectoryPath', 'Query', 'query', 'Url',
)


class _SetupFailed(Exception):
    """会话绑定失败时，借用方可以换一条新连接重试。"""


class _ProtocolError(RuntimeError):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


_IO_ERRORS = (OSError, ValueError, RuntimeError, KeyError, TypeError)


def _error_text(error):
    return str(getattr(error, 'detail', '') or error or '原生协议连接异常')


def _pool_key(binary, workspace, permission, env, keys):
    # 代理地址可能含凭据，池中只保存指纹。
    data = json.dumps([env.get(key) for key in keys], ensure_ascii=False)
    return str(binary), str(workspace), permission, hashlib.sha256(data.encode()).digest()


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


def _dsh_home(home, env=None):
    """按 DSH_HOME 优先、~/.dsh 兜底的顺序解析 Harness 主目录。"""
    environ = os.environ if env is None else env
    configured = str(environ.get('DSH_HOME') or '').strip()
    if configured:
        return Path(configured).expanduser()
    return Path(home or Path.home()).expanduser() / '.dsh'


def _read_text(path):
    try:
        return path.read_text(encoding='utf-8', errors='ignore')
    except (OSError, UnicodeError):
        return ''


def _scalar_value(raw):
    """读取 YAML 标量，支持引号和行内注释；空值和 null 视为未配置。"""
    value = str(raw or '').strip()
    if not value:
        return ''
    if value[0] in ('"', "'"):
        quote = value[0]
        end = value.find(quote, 1)
        return value[1:end].strip() if end > 0 else value[1:].strip()
    for marker in (' #', '\t#'):
        if marker in value:
            value = value.split(marker, 1)[0]
    value = value.strip()
    return '' if value in ('null', 'Null', 'NULL', '~', '{}', '[]') else value


def _credentials_configured(text):
    """判断凭据文件里是否存在非空的 API Key 或账号令牌记录。"""
    if not text or not text.strip():
        return False
    for match in _CRED_KEY_RE.finditer(text):
        if _scalar_value(match.group('value')):
            return True
    # records 区块里的 api-key / grant 记录同样视为已配置账号凭据。
    if re.search(r'^records[ \t]*:', text, re.M):
        for match in _RECORD_TOKEN_RE.finditer(text):
            if _scalar_value(match.group('value')):
                return True
    return False


def _dotenv_value(text):
    """从 .env 文本中读取非空的 DEEPSEEK_API_KEY。"""
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        if line.startswith('export '):
            line = line[len('export '):].lstrip()
        name, separator, value = line.partition('=')
        if not separator or name.strip() != 'DEEPSEEK_API_KEY':
            continue
        value = value.strip()
        if value[:1] in ('"', "'"):
            quote = value[0]
            end = value.find(quote, 1)
            value = value[1:end] if end > 0 else value[1:]
        else:
            value = value.split(' #', 1)[0].strip()
        if value:
            return value
    return ''


def has_dsh_auth(home, env=None):
    """按 dsh-credentials-local 的顺序检查 DeepSeek 凭据，不输出明文。"""
    environ = os.environ if env is None else env
    dsh_home = _dsh_home(home, environ)
    credentials = dsh_home / '.credentials.yaml'
    if credentials.is_file() and _credentials_configured(_read_text(credentials)):
        return True, '已配置 DeepSeek 凭据（.credentials.yaml）'
    if env is not None:
        inherited = str(env.get('DEEPSEEK_API_KEY') or '').strip()
    else:
        inherited = str(os.environ.get('DEEPSEEK_API_KEY') or '').strip()
    if inherited:
        return True, '已配置 DeepSeek 凭据（环境变量 DEEPSEEK_API_KEY）'
    env_file = dsh_home / '.env'
    if env_file.is_file() and _dotenv_value(_read_text(env_file)):
        return True, '已配置 DeepSeek 凭据（.env）'
    return False, _MISSING_AUTH_NOTE


def dsh_status(home, binary='dsh', name='DeepSeek Harness'):
    """返回与 TailAI 引擎状态卡一致的 DeepSeek Harness 状态。"""
    logged, note = has_dsh_auth(home)
    return dict(engine='deepseek', name=name, installed=os.access(binary, os.X_OK),
                logged_in=logged, windows=[], can_query_live=False, display_mode='status', note=note)


def _new_acc():
    """未传入累加器时，提供一份最小可用的本地状态。"""
    return SimpleNamespace(
        session_id='', content='', thinking='', tool_events=[], _tool_index={},
        input_tokens=0, cached_tokens=0, output_tokens=0, reasoning_tokens=0,
        context_window=0, agy_context_snapshot=None, agy_context_updated_at=None,
    )


def _text(value):
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False) if value else ''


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
        if title:
            item['title'] = title
        if detail:
            item['detail'] = detail
        if status:
            item['status'] = status
        if output:
            item['output'] = output
        return
    index[key] = len(acc.tool_events)
    acc.tool_events.append(dict(id=key, title=title or '工具调用', detail=detail,
                                status=status, output=output))


def _apply_usage(acc, usage):
    """把 usage_update 或 prompt 响应中的用量写入累加器。"""
    if not isinstance(usage, dict):
        return False
    changed = False
    if 'used' in usage or 'size' in usage:
        if hasattr(acc, 'record_agy_context'):
            changed = bool(acc.record_agy_context(usage.get('used'), usage.get('size'))) or changed
        else:
            size = usage.get('size')
            if type(size) is int and 0 < size < 2 ** 53:
                changed = getattr(acc, 'context_window', 0) != size or changed
                acc.context_window = size
    tokens = {}
    for source, target in (('inputTokens', 'input_tokens'), ('outputTokens', 'output_tokens'),
                           ('cachedReadTokens', 'cache_read_tokens'), ('thoughtTokens', 'thinking_tokens'),
                           ('totalTokens', 'total_tokens')):
        value = usage.get(source)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            tokens[target] = value
    if tokens:
        if hasattr(acc, '_agy_usage'):
            acc._agy_usage(tokens, 'dsh-usage')
        else:
            for key, value in tokens.items():
                setattr(acc, key, max(getattr(acc, key, 0), value))
        changed = True
    return changed


def _feed_update(acc, update):
    """把一条 session/update 投影到累加器，返回是否发生变化。"""
    kind = update.get('sessionUpdate')
    if kind in ('agent_message_chunk', 'agent_thought_chunk'):
        block = update.get('content') or {}
        text = block.get('text') if isinstance(block, dict) and block.get('type') == 'text' else None
        if text:
            if kind == 'agent_message_chunk':
                acc.content += text
            else:
                _append_thinking(acc, text)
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
        status = {'pending': 'running', 'in_progress': 'running', 'completed': 'done', 'failed': 'error',
                  'cancelled': 'error'}.get(update.get('status'), '')
        name = update.get('name') or update.get('title')
        _upsert_tool(acc, key, f'Tool: {name}' if name else '', _text(detail),
                     status or ('running' if kind == 'tool_call' else ''),
                     _text(update.get('rawOutput') or update.get('content')))
        return True
    elif kind == 'usage_update':
        return _apply_usage(acc, update)
    return False


def _config_entries(state):
    entries = state.get('configOptions')
    if not isinstance(entries, list):
        return {}
    return {item['id']: item for item in entries
            if isinstance(item, dict) and isinstance(item.get('id'), str) and item['id']}


def _option_values(option):
    """展开 ACP 配置项的候选值，兼容分组和扁平两种 options 结构。"""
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
    """匹配模型候选值：精确值、provider/model 后缀或 [provider, model] 编码。"""
    if value == model or value.endswith('/' + model):
        return True
    try:
        parsed = json.loads(value)
    except (ValueError, TypeError):
        return False
    return isinstance(parsed, list) and len(parsed) >= 2 and parsed[-1] == model


# ACP 与 RPC 共用行传输、取消竞态和空闲回收。协议请求和会话状态由各自的连接处理。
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
            proc = await asyncio.create_subprocess_exec(
                *cli_platform.prepare_subprocess_command(argv, env=spawn_env), cwd=workspace, env=spawn_env,
                **({} if cli_platform.is_windows_platform() else {'preexec_fn': preexec}),
                limit=16 * 1024 * 1024, **cli_platform.subprocess_kwargs(),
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

    @property
    def reusable(self):
        return not self._closed and self._write_error is None and self.proc.returncode is None

    def write(self, frame):
        if not self.reusable or self.proc.stdin.is_closing():
            raise _ProtocolError('原生协议连接已关闭')
        self.proc.stdin.write(json.dumps(frame, ensure_ascii=False).encode() + b'\n')
        if self._flush_task is None:
            self._flush_task = asyncio.create_task(self._flush())

    async def _flush(self):
        # 追加可以在等待下一条通知时送达。所有写入共用一个背压等待任务。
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
            raise _ProtocolError('原生协议连接已关闭')
        frame = json.loads(line)
        if not isinstance(frame, dict):
            raise _ProtocolError('原生协议返回了非对象数据')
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
            await self._close_process()
        finally:
            if self.turn_ctx is not None:
                self.turn_ctx.close()

    async def _close_process(self):
        if not self.proc.stdin.is_closing():
            self.proc.stdin.close()
        stdout = asyncio.create_task(self._drain(self.proc.stdout))
        try:
            await asyncio.wait_for(self.proc.wait(), 2)
        except TimeoutError:
            try:
                self.proc.kill()
            except ProcessLookupError:
                pass
            await asyncio.wait_for(self.proc.wait(), 2)
        finally:
            tasks = [stdout, self._stderr]
            if self._flush_task is not None:
                tasks.append(self._flush_task)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


class _IdlePool:
    def __init__(self, max_idle, idle_seconds):
        self.max_idle = max_idle
        self.idle_seconds = idle_seconds
        self.entries = {}

    async def take(self, key):
        loop = asyncio.get_running_loop()
        for conn, (entry_key, entry_loop, _) in reversed(list(self.entries.items())):
            if entry_key != key or entry_loop is not loop:
                continue
            entry = self.entries.pop(conn, None)
            if entry is None:
                continue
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
        if entry is None:
            return
        _, _, timer = entry
        timer.cancel()
        await conn.aclose()

    async def close(self):
        loop = asyncio.get_running_loop()
        connections = [conn for conn, (_, entry_loop, _) in self.entries.items() if entry_loop is loop]
        await asyncio.gather(*(self.discard(conn) for conn in connections))


class _DshConnection(_StdioConnection):
    def __init__(self, proc, permission):
        super().__init__(proc)
        self.permission = permission
        self.capabilities = {}
        self.session_id = None
        self.available_commands: list[dict] = []
        self.slash_key = None
        self.config_options = {}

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
            raise _ProtocolError(error.get('message') or 'DeepSeek Harness 请求失败', error.get('code'))
        return frame['result'] or {}

    async def read(self):
        frame = await super().read()
        if 'id' in frame and 'method' in frame:
            if frame['method'] == 'session/request_permission':
                params = frame.get('params') or {}
                kinds = ('reject_once', 'reject_always') if self.permission == 'plan' else ('allow_once', 'allow_always')
                options = {item['kind']: item['optionId'] for item in params.get('options') or ()
                           if isinstance(item, dict) and item.get('kind') in kinds and item.get('optionId')}
                selected = next((options[kind] for kind in kinds if kind in options), None)
                outcome = dict(outcome='selected', optionId=selected) if selected else dict(outcome='cancelled')
                self.write(dict(jsonrpc='2.0', id=frame['id'], result=dict(outcome=outcome)))
            else:
                self.write(dict(jsonrpc='2.0', id=frame['id'],
                                error=dict(code=-32601, message='工作台不支持此交互请求')))
        if frame.get('method') == 'session/update':
            params = frame.get('params')
            if not isinstance(params, dict):
                return frame
            update = params.get('update') or {}
            # 命令更新可能早于 session/new 回执，不能依赖当前 session_id。
            if isinstance(update, dict) and update.get('sessionUpdate') == 'available_commands_update':
                commands = update.get('availableCommands')
                self.available_commands = commands if isinstance(commands, list) else []
                if self.slash_key is not None:
                    slash_commands.record_upstream(self.slash_key, self.available_commands)
            elif (params.get('sessionId') == self.session_id and isinstance(update, dict)
                    and update.get('sessionUpdate') == 'config_option_update'):
                self.update_options(update)
        return frame

    def cancel(self):
        if self.session_id:
            self.write(dict(jsonrpc='2.0', method='session/cancel', params=dict(sessionId=self.session_id)))

    def update_options(self, state):
        self.config_options.update(_config_entries(state))

    def select_model(self, model):
        """在配置项候选中找到与请求模型对应的服务端值。"""
        option = self.config_options.get('model')
        if not isinstance(option, dict):
            return ''
        return next((value for value in _option_values(option) if _match_model_value(value, model)), '')

    async def bind(self, workspace, resume, model, effort):
        caps = self.capabilities.get('sessionCapabilities') or {}
        # 同一进程已绑定目标会话时直接沿用，避免重复恢复及服务端拒绝重复激活。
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
                    self.session_id = state.get('sessionId') or resume
                except _ProtocolError:
                    state = await self.call('session/new', **params)
                    self.session_id = state.get('sessionId')
            else:
                state = await self.call('session/new', **params)
                self.session_id = state.get('sessionId')
            if not isinstance(state, dict) or not self.session_id:
                raise _ProtocolError('DeepSeek Harness 未返回会话标识')
            self.config_options.clear()
            self.update_options(state)
        if self.slash_key is not None:
            slash_commands.record_upstream(self.slash_key, self.available_commands)
        if model:
            value = self.select_model(model)
            if value:
                state = await self.call('session/set_config_option', sessionId=self.session_id,
                                        configId='model', value=value)
                self.update_options(state)
        if effort and 'reasoning_effort' in self.config_options:
            state = await self.call('session/set_config_option', sessionId=self.session_id,
                                    configId='reasoning_effort', value=effort)
            self.update_options(state)

    def prompt(self, text, workspace, attachments):
        image = self.capabilities.get('promptCapabilities', {}).get('image', False)
        blocks = [dict(type='text', text=_attachment_text(text, attachments, include_images=not image))]
        if image:
            blocks.extend(_image_blocks(workspace, attachments))
        return self.request('session/prompt', sessionId=self.session_id, prompt=blocks)


_POOL = _IdlePool(_POOL_MAX_IDLE, _POOL_IDLE_SECONDS)


async def close_dsh_pool():
    """关闭当前事件循环中的空闲 ACP 连接。"""
    await _POOL.close()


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
                        # 归还温热连接前封口本轮上下文，标记失败不得影响连接复用。
                        turn_ctx = getattr(conn, 'turn_ctx', None)
                        if turn_ctx is not None:
                            try:
                                turn_ctx.mark_ended()
                            except Exception:
                                pass
                        await pool.put(key, conn)
                    else:
                        await conn.aclose()
            borrowed, conn = False, None
    finally:
        if control is not None:
            control.close()


async def _run_prompt(conn, workspace, prompt, attachments, acc, progress):
    active = conn.prompt(prompt, workspace, attachments)
    while True:
        frame = await conn.read()
        if frame.get('method') == 'session/update':
            params = frame.get('params')
            if not isinstance(params, dict):
                continue
            update = params.get('update')
            if params.get('sessionId') == conn.session_id and isinstance(update, dict):
                if update.get('sessionUpdate') == 'config_option_update':
                    conn.update_options(update)
                elif _feed_update(acc, update):
                    progress()
            continue
        if not conn.is_response(frame) or frame.get('id') != active:
            continue
        result = conn.result(frame)
        _apply_usage(acc, result.get('usage'))
        reason = result.get('stopReason')
        if reason in (None, 'end_turn'):
            return 0, ''
        if reason == 'cancelled':
            return 130, '本轮已取消'
        return 1, f'DeepSeek Harness 停止原因：{reason}'


async def run_dsh_acp_server(*, binary, env, preexec, workspace, prompt, model='', effort='', permission='auto',
                             resume=None, attachments=None, control=None, acc=None, progress=None, register=None,
                             reuse_pool=True, stop_event=None):
    """执行一轮 DeepSeek Harness ACP 会话，支持恢复和进程复用。"""
    mode = 'plan' if permission == 'plan' else 'auto'
    env = env or {}
    # 沙箱变量只影响本次启动，不能原地污染调用方环境。
    spawn_env = dict(env)
    if mode == 'plan':
        spawn_env['DSH_PERMISSION_MODE'] = 'read-only'
    elif spawn_env.get('DSH_PERMISSION_MODE') == 'read-only':
        spawn_env.pop('DSH_PERMISSION_MODE', None)
    workspace = str(workspace)
    resume = str(resume or '')
    progress = progress or (lambda: None)
    register = register or (lambda proc: None)
    acc = acc if acc is not None else _new_acc()

    async def open_connection():
        conn = await _DshConnection.spawn([binary, '--profile', 'acp'], spawn_env, preexec, workspace, mode)
        conn.slash_key = ('deepseek', 'deepseek', str(env.get('HOME') or ''), str(workspace))
        return conn

    async def run(conn, borrowed):
        conn.permission = mode
        try:
            if not borrowed:
                reply = await conn.call('initialize', protocolVersion=1, clientCapabilities={},
                                        clientInfo=dict(name='tailai', version='1.0'))
                if reply.get('protocolVersion') != 1:
                    raise _ProtocolError('DeepSeek Harness ACP 协议版本不兼容')
                conn.capabilities = reply.get('agentCapabilities') or {}
            await conn.bind(workspace, resume, model, effort)
        except _IO_ERRORS as exc:
            raise _SetupFailed(_error_text(exc)) from exc
        acc.session_id = conn.session_id or ''
        progress()
        return await _run_prompt(conn, workspace, prompt, attachments, acc, progress)

    # mode 已隔离只读与写模式连接，沙箱变量无需参与池 key，同模式连接仍可复用。
    return await _run_pooled(pool=_POOL, key=_pool_key(binary, workspace, mode, env, _POOL_ENV_KEYS),
                             open_connection=open_connection, run=run, acc=acc, control=control,
                             register=register, reuse_pool=reuse_pool, stop_event=stop_event, env=env)
