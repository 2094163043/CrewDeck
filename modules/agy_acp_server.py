"""AGY ACP 标准输入输出适配器。"""
import asyncio
import base64
import hashlib
import json
import re
import sqlite3
import time
from collections import deque
from pathlib import Path

from fastapi import HTTPException

from . import account_failover as af, slash_commands
from . import cli_platform
from .attachments import image_paths
from .interactive_questions import (
    build_agy_elicitation_result, normalize_agy_elicitation,
)
from .turn_control import TURN_CTX_FILE_ENV, TurnContextFile

_POOL_MAX_IDLE = 8
_POOL_IDLE_SECONDS = 300.0
_POOL_ENV_KEYS = (
    'HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'TAILAI_ENGINE_ACCOUNTS',
    'TAILAI_DEFAULT_SUBAGENT_ACCOUNT', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
    'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'AGY_CLI_AUTO_COMPACT_OVERRIDE',
)


class _SetupFailed(Exception):
    """会话绑定失败时，借用方可以换一条新连接重试。"""


class _ProtocolError(RuntimeError):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


_IO_ERRORS = (OSError, ValueError, RuntimeError, KeyError, TypeError, HTTPException)
# 上游重试耗尽时 AGY 会把告警当普通正文下发，只认行首标记，避免误伤正文里的同名引用。
_PROVIDER_STOP_MARK = re.compile(r'^⚠ agent executor error:', re.M)
_VERIFICATION_STOP_MARK = re.compile(r"(?:^|\n)⚠ Verification Required[ \t]*(?::[^\n]*)?\s*\Z")
_VERIFY_RETRY_DELAYS = (2.5, 5.0)
_VERIFY_CONTINUE_PROMPT = "请紧接上一步中断处继续完成当前任务，不要重复已输出的内容。"
_VALIDATION_URL_RE = re.compile(r"https://accounts\.google\.com/[^\s\"\\<>]+")
_AGY_THOUGHT_LEVELS = frozenset({'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'})
_AGY_FIXED_MODEL_RE = re.compile(r'-(?:minimal|low|medium|high|xhigh|max|ultra)$|orchestrator', re.I)
# 上游 ACP 最近一次回传的思考档位可选值，仅进程内轻量缓存；
# cli_runners 刷新引擎时优先用它构造 AGY efforts，未捕获时回退静态配置。
_UPSTREAM_THOUGHT_LEVELS: list[str] = []


def agy_upstream_efforts():
    """返回上游实报的思考档位列表（不含空档），尚未捕获时为空列表。"""
    return list(_UPSTREAM_THOUGHT_LEVELS)


def _error_text(error):
    return str(getattr(error, 'detail', '') or error or '原生协议连接异常')


def _extract_validation_url(home_dir, session_id) -> str:
    """从 AGY 会话数据库中只读提取最新 Google 二次核验链接。"""
    if not home_dir or not session_id:
        return ''
    conn = None
    try:
        db_path = Path(home_dir) / '.gemini/antigravity-cli/conversations' / f'{session_id}.db'
        if not db_path.exists():
            return ''
        conn = sqlite3.connect(f'file:{db_path}?mode=ro', uri=True, timeout=1.0)
        rows = conn.execute('SELECT step_payload, error_details FROM steps ORDER BY idx DESC LIMIT 6').fetchall()
        for row in rows:
            for value in row:
                if isinstance(value, bytes):
                    text = value.decode('utf-8', errors='replace')
                elif isinstance(value, str):
                    text = value
                else:
                    continue
                match = _VALIDATION_URL_RE.search(text.replace(r'\u0026', '&'))
                if match:
                    return match.group(0).rstrip('.,;:)]}>\'"')
    except Exception:
        return ''
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
    return ''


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


# ACP 与 RPC 共用行传输、取消竞态和空闲回收。协议请求和会话状态由各自的连接处理。
class _StdioConnection:
    def __init__(self, proc):
        self.turn_ctx: TurnContextFile | None = None
        self.proc = proc
        self.serial = 0
        self._closed = False
        # 看门狗等收尾路径可显式禁止归还连接池；None 表示按底层状态判定。
        self._reusable_override: bool | None = None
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
        if self._reusable_override is not None:
            return self._reusable_override
        return not self._closed and self._write_error is None and self.proc.returncode is None

    @reusable.setter
    def reusable(self, value):
        # 只允许收紧复用资格（标记失联/残留连接），不允许把坏连接放宽为可复用。
        if not value:
            self._reusable_override = False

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
                control.send_native = None
                if conn is not None:
                    if (healthy and getattr(conn, 'reusable', True) and reuse_pool
                            and (stop_event is None or not stop_event.is_set())):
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
        control.close()


class _AgyConnection(_StdioConnection):
    # 类级默认值兼容测试或旧调用方绕过 __init__ 构造的连接对象。
    permission = 'auto'
    allow_elicitation = False
    capabilities = {}
    session_id = None
    session_title = ''
    system_rules_native = False
    system_prompt_append_supported = False
    applied_system_rules = ''
    _pending_system_rules = ''
    available_commands = ()
    slash_key = None
    config_options = {}
    _applied_mode = None
    _applied_model = None
    _applied_effort = None

    def __init__(self, proc, permission):
        super().__init__(proc)
        self.permission = permission
        self.allow_elicitation = False
        self.capabilities = {}
        self.session_id = None
        self.session_title = ''
        self.system_rules_native = False
        self.applied_system_rules = ''
        self._pending_system_rules = ''
        self.available_commands: list[dict] = []
        self.slash_key = None
        self.config_options = {}
        # 已成功应用的服务端状态用于跳过同配置续聊的重复 RPC。
        self._applied_mode: str | None = None
        self._applied_model: str | None = None
        self._applied_effort: tuple[str, str] | None = None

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
            raise _ProtocolError(error.get('message') or 'AGY 请求失败', error.get('code'))
        return frame['result'] or {}

    async def read(self):
        frame = await super().read()
        if 'id' in frame and 'method' in frame:
            if frame['method'] == 'elicitation/create' and self.allow_elicitation:
                # 实时提问交给主循环挂起，不能提前按未知方法拒绝。
                return frame
            if frame['method'] == 'session/request_permission':
                params = frame.get('params') or {}
                kinds = ('reject_once', 'reject_always') if self.permission == 'plan' else ('allow_once', 'allow_always')
                options = {item['kind']: item['optionId'] for item in params.get('options') or ()}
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
                if getattr(self, 'slash_key', None) is not None:
                    slash_commands.record_upstream(self.slash_key, getattr(self, 'available_commands', ()))
            elif (params.get('sessionId') == self.session_id and isinstance(update, dict)
                    and update.get('sessionUpdate') == 'config_option_update'):
                self.update_options(update)
        return frame

    def cancel(self):
        if self.session_id:
            self.write(dict(jsonrpc='2.0', method='session/cancel', params=dict(sessionId=self.session_id)))

    def update_options(self, state):
        self.config_options.update(_config_entries(state))
        # session/new、set_config_option 与 config_option_update 都会汇聚到这里，
        # 顺带记录上游实报的思考档位，不改变原有 ACP 调用链路。
        _remember_thought_levels(self.config_options)

    async def bind(self, workspace, resume, model, effort, system_rules=''):
        # 同一进程已绑定会话时直接沿用，避免重复加载历史及重设服务端状态。
        if not resume or self.session_id != resume:
            caps = self.capabilities.get('sessionCapabilities') or {}
            if self.session_id and 'close' in caps:
                await self.call('session/close', sessionId=self.session_id)
            params = dict(cwd=workspace, mcpServers=[])
            native_append = bool(system_rules and (getattr(self, 'system_prompt_append_supported', False)
                or (self.capabilities.get('_meta') or {}).get('antigravity', {}).get('systemPrompt', {}).get('append')))
            if native_append:
                params['_meta'] = {'antigravity': {'systemPrompt': {'append': system_rules}}}

            async def bind_call(method, **values):
                nonlocal native_append
                try:
                    return await self.call(method, **values)
                except _ProtocolError:
                    if not native_append:
                        raise
                    # 能力声明可能来自不同版本；失败时安全退回用户消息前的独立规则段。
                    native_append = False
                    self.system_rules_native = False
                    values.pop('_meta', None)
                    return await self.call(method, **values)

            if resume:
                try:
                    state = await bind_call('session/resume', sessionId=resume, **params)
                except _ProtocolError as exc:
                    if exc.code is None or not (self.capabilities.get('loadSession') or 'load' in caps):
                        raise
                    state = await bind_call('session/load', sessionId=resume, **params)
            else:
                state = await bind_call('session/new', **params)
            self.system_rules_native = native_append
            self.applied_system_rules = system_rules if native_append else ''
            self.session_id = state.get('sessionId') or resume
            if not self.session_id or (resume and self.session_id != resume):
                raise _ProtocolError('AGY 返回的会话与本轮不一致')
            self.config_options.clear()
            self.update_options(state)
            # 新会话不继承上一会话的已应用状态缓存。
            self._applied_mode = None
            self._applied_model = None
            self._applied_effort = None
        if self.session_id == resume and resume and system_rules:
            native_append = bool(getattr(self, 'system_prompt_append_supported', False)
                or (self.capabilities.get('_meta') or {}).get('antigravity', {}).get('systemPrompt', {}).get('append'))
            self.system_rules_native = native_append
            if native_append:
                # 同会话规则变化按协议在 prompt 上追加，避免重新加载历史。
                self.applied_system_rules = ''
        if getattr(self, 'slash_key', None) is not None:
            slash_commands.record_upstream(self.slash_key, getattr(self, 'available_commands', ()))
        # 既有契约要求每轮绑定都显式同步权限模式，不能按缓存跳过。
        await self.call('session/set_mode', sessionId=self.session_id, modeId=self.permission)
        self._applied_mode = self.permission
        options = self.config_options
        choices = options.get('model', {}).get('options')
        model_options = {item['value'] for item in choices
                         if isinstance(item, dict) and isinstance(item.get('value'), str)} if isinstance(choices, list) else set()
        if model and self._applied_model != model:
            if model in model_options:
                switched = await self.call('session/set_config_option', sessionId=self.session_id, configId='model', value=model)
                self.update_options(switched)
            else:
                await self.call('session/set_model', sessionId=self.session_id, modelId=model)
            self._applied_model = model
            # 切换模型后思考档位需重新对齐，不能沿用旧模型的档位缓存。
            self._applied_effort = None
        # 显式档位模型和编排器沿用其固定深度，与一次性 CLI 的选择规则一致。
        if model and _AGY_FIXED_MODEL_RE.search(model):
            effort = ''
        thinking = _thought_level_option(options)
        if effort and thinking and self._applied_effort != (thinking['id'], effort):
            self.update_options(await self.call('session/set_config_option', sessionId=self.session_id,
                                                configId=thinking['id'], value=effort))
            self._applied_effort = (thinking['id'], effort)

    def prompt(self, text, workspace, attachments):
        image = self.capabilities.get('promptCapabilities', {}).get('image', False)
        blocks = [dict(type='text', text=_attachment_text(text, attachments, include_images=not image))]
        if image:
            blocks.extend(_image_blocks(workspace, attachments))
        values = dict(sessionId=self.session_id, prompt=blocks)
        if (self.system_rules_native and self.applied_system_rules != self._pending_system_rules
                and self._pending_system_rules):
            values['_meta'] = {'antigravity': {'systemPrompt': {
                'append': self._pending_system_rules}}}
        return self.request('session/prompt', **values)


_POOL = _IdlePool(_POOL_MAX_IDLE, _POOL_IDLE_SECONDS)


async def close_agy_pool():
    """关闭当前事件循环中的空闲 ACP 连接。"""
    await _POOL.close()


def _usage(acc, usage, prompt_id):
    if not isinstance(usage, dict):
        return
    fields = dict(inputTokens='input_tokens', outputTokens='output_tokens', cachedReadTokens='cache_read_tokens',
                  thoughtTokens='thinking_tokens', totalTokens='total_tokens')
    acc._agy_usage({dest: usage[src] for src, dest in fields.items() if src in usage}, prompt_id)


def _config_entries(state):
    entries = state.get('configOptions')
    if not isinstance(entries, list):
        return {}
    return {item['id']: item for item in entries
            if isinstance(item, dict) and isinstance(item.get('id'), str) and item['id']}


def _thought_level_option(options):
    """从 ACP 配置项中查找思考档位，兼容两种 category 命名。"""
    return next((item for item in options.values()
                 if item.get('category') in ('thought_level', 'thoughtLevel')
                 or item.get('id') == 'thought_level'), None)


def _remember_thought_levels(options):
    """记录 configOptions 中 thought_level 的上游可选值，供引擎刷新对齐。"""
    global _UPSTREAM_THOUGHT_LEVELS
    item = _thought_level_option(options or {})
    choices = item.get('options') if isinstance(item, dict) else None
    values = [choice['value'] for choice in choices
              if isinstance(choice, dict) and isinstance(choice.get('value'), str) and choice['value']] \
        if isinstance(choices, list) else []
    if values and values != _UPSTREAM_THOUGHT_LEVELS:
        _UPSTREAM_THOUGHT_LEVELS = values


def _text(value):
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False) if value else ''


_AGY_TOOL_METADATA_KEYS = (
    'toolSummary', 'description', 'StartLine', 'EndLine', 'offset', 'limit',
    'Edits', 'Target', 'Replacement', 'old_string', 'new_string', 'pattern',
)


def _feed_update(acc, update, on_title=None):
    kind = update.get('sessionUpdate')
    if kind == 'session_info_update':
        from .thread_titles import is_polluted_native_title
        raw = update.get('title')
        if isinstance(raw, str) and raw.strip() and not is_polluted_native_title(raw):
            acc.native_title = raw.strip()
            acc.native_title_received = True
            if callable(on_title):
                on_title(raw)
            return True
        return False
    if kind in ('agent_message_chunk', 'agent_thought_chunk'):
        block = update.get('content') or {}
        text = block.get('text') if block.get('type') == 'text' else None
        if text:
            if kind == 'agent_message_chunk':
                acc.content += text
            else:
                acc.append_thinking(text)
            return True
    elif kind in ('tool_call', 'tool_call_update'):
        key = update.get('toolCallId')
        if not key:
            return False
        if key not in acc._tool_index:
            acc.archive_content()
        args = update.get('rawInput') or update.get('args')
        payload = args
        title_added = False
        if isinstance(args, dict):
            name = update.get('name')
            title = update.get('title')
            if name and title and title != name:
                # 附加标题参与完整 JSON 透传，原有工具参数键保持不变。
                payload = {**args, '_title': title}
                title_added = True
        structured = (isinstance(payload, dict) and
                      (len(payload) > 1 or title_added or
                       any(key in payload for key in _AGY_TOOL_METADATA_KEYS)))
        if structured:
            detail = payload
        elif isinstance(payload, dict):
            detail = next((payload[k] for k in ('CommandLine', 'command', 'Path', 'AbsolutePath', 'TargetFile',
                                               'DirectoryPath', 'Query', 'query', 'Url') if payload.get(k)), payload)
        else:
            detail = payload
        status = {'pending': 'running', 'in_progress': 'running', 'completed': 'done', 'failed': 'error',
                  'cancelled': 'cancelled'}.get(update.get('status'), '')
        name = update.get('name') or update.get('title')
        acc.upsert_tool(key, f'Tool: {name}' if name else '', _text(detail), status or ('running' if kind == 'tool_call' else ''),
                        _text(update.get('rawOutput') or update.get('content')))
        return True
    elif kind == 'plan':
        acc.upsert_tool('plan', 'update_plan', detail=_text(dict(steps=update.get('entries', []))), status='done')
        return True
    elif kind == 'usage_update':
        return acc.record_agy_context(update.get('used'), update.get('size'))
    return False


_SCHEDULE_TOOL_RE = re.compile(r'schedule|cron|timer', re.IGNORECASE)
# 看门狗自动收尾时追加在正文末尾的中文尾注，明确说明正文完整保留。
_SILENCE_TAIL_NOTE = ('\n\n> [系统提示] 正文已完整保留；因静默超时（疑似残留后台进程）'
                      '已自动结束本轮挂起。')


def _has_running_schedule_tool(acc):
    """检查是否存在仍处于运行状态的 schedule/cron/timer 等待类工具，看门狗须豁免。"""
    for tool in acc.tool_events:
        if tool.get('status') != 'running':
            continue
        text = f"{tool.get('title', '')} {tool.get('detail', '')}"
        if _SCHEDULE_TOOL_RE.search(text):
            return True
    return False


def _callable_flag(callback):
    """安全调用注入的布尔回调；缺失或抛异常一律按 False 处理，不影响主流程。"""
    if not callable(callback):
        return False
    try:
        return bool(callback())
    except Exception:
        return False


async def _run_prompt(conn, workspace, prompt, attachments, control, acc, progress, *, stop_event=None, home_dir=None, on_title=None,
                      silence_warn_sec=300.0, silence_cancel_sec=900.0, silence_drain_cancel_sec=300.0,
                      silence_poll_sec=5.0, has_active_subagents=None, is_draining=None):
    # 只有显式提供提问回调且控制对象支持挂起时，才启用原生表单交互。
    interactive = callable(getattr(control, 'on_question', None)) and hasattr(control, 'open_question')
    pending_questions: set[asyncio.Task] = set()

    async def handle_elicitation(frame):
        payload, wire_meta = normalize_agy_elicitation(
            frame.get('params') or {}, turn_id=control.id, message_id=control.id,
        )
        answer_event = await control.open_question(payload)
        result = build_agy_elicitation_result(
            wire_meta, action=answer_event.get('action', 'cancel'),
            answers=answer_event.get('answers'), note=answer_event.get('note', ''),
        )
        if conn.reusable:
            try:
                conn.write(dict(jsonrpc='2.0', id=frame['id'], result=result))
            except _IO_ERRORS:
                # 用户作答时连接可能已中断，交由主循环统一处理错误。
                pass

    def start_question(frame):
        if not interactive or frame.get('method') != 'elicitation/create' or 'id' not in frame:
            return
        task = asyncio.create_task(handle_elicitation(frame))
        pending_questions.add(task)
        task.add_done_callback(pending_questions.discard)

    conn.allow_elicitation = interactive
    try:
        return await _run_prompt_loop(
            conn, workspace, prompt, attachments, control, acc, progress,
            stop_event=stop_event, home_dir=home_dir, start_question=start_question, on_title=on_title,
            pending_questions=pending_questions,
            silence_warn_sec=silence_warn_sec, silence_cancel_sec=silence_cancel_sec,
            silence_drain_cancel_sec=silence_drain_cancel_sec, silence_poll_sec=silence_poll_sec,
            has_active_subagents=has_active_subagents, is_draining=is_draining,
        )
    finally:
        try:
            # 先解除用户等待，再取消任务，确保停止或异常时不会留下悬挂提问。
            control.cancel_pending_question('本轮已结束')
        finally:
            conn.allow_elicitation = False
            tasks = list(pending_questions)
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


async def _run_prompt_loop(conn, workspace, prompt, attachments, control, acc, progress, *,
                           stop_event, home_dir, start_question, pending_questions=(),
                           silence_warn_sec=300.0, silence_cancel_sec=900.0, silence_drain_cancel_sec=300.0,
                           silence_poll_sec=5.0, has_active_subagents=None, is_draining=None, on_title=None):
    loop = asyncio.get_running_loop()
    active_prompt_id = conn.prompt(prompt, workspace, attachments)
    superseded_ids, steer_items = {}, {}
    pending_steers = deque()
    completed = None
    verify_retries = 0
    # 分层静默看门狗状态：最近一次收到上游帧的时刻与已预警时的静默时长。
    last_activity = loop.time()
    warned_at_idle: float | None = None

    def _silence_exempt() -> bool:
        # 豁免条件：尚无实质正文、有待回答提问、子代理仍在跑、或存在等待类定时任务工具。
        # 正文可能已被工具事件归档（acc.content 被清空），需连同归档段一起判定。
        if (acc.content or '').strip() or any(str(part or '').strip() for part in getattr(acc, '_archived_parts', ())):
            pass
        else:
            return True
        if pending_questions:
            return True
        if _callable_flag(has_active_subagents):
            return True
        return _has_running_schedule_tool(acc)

    def _clear_silence_warning():
        # 收到新进展即撤销预警，避免前端残留过期的静默提示。
        if acc.stage_metrics.pop('silence_watchdog', None) is not None:
            progress()

    def mark_activity():
        nonlocal warned_at_idle, last_activity
        last_activity = loop.time()
        if warned_at_idle is not None:
            warned_at_idle = None
            _clear_silence_warning()

    def apply_title(update):
        from .thread_titles import is_polluted_native_title
        raw = update.get('title')
        if isinstance(raw, str) and raw.strip() and not is_polluted_native_title(raw):
            conn.session_title = raw.strip()
            acc.native_title = raw.strip()
            acc.native_title_received = True
            if callable(on_title):
                on_title(raw)

    async def _drain_terminal_frames(deadline):
        # 自动收尾前短暂排空结束帧：读到本 prompt 的响应或到时即停，绝不死等。
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                return
            try:
                frame = await asyncio.wait_for(conn.read(), timeout=min(remaining, 0.5))
            except (TimeoutError, *_IO_ERRORS):
                return
            if conn.is_response(frame) and frame.get('id') in ({active_prompt_id, *superseded_ids}):
                return
            if frame.get('method') == 'session/update':
                params = frame.get('params')
                update = params.get('update') if isinstance(params, dict) else None
                if isinstance(update, dict):
                    if update.get('sessionUpdate') == 'session_info_update':
                        apply_title(update)
                    _feed_update(acc, update)

    def dispatch():
        nonlocal active_prompt_id
        # 上一个移交确认后才发送下一条，服务端的通知不带 prompt ID。
        while pending_steers and not superseded_ids and completed is None:
            item = pending_steers.popleft()
            try:
                next_id = conn.prompt(item['text'], workspace, item['attachments'])
            except _IO_ERRORS as exc:
                control.resolve(item, _error_text(exc))
                continue
            superseded_ids[active_prompt_id] = next_id
            steer_items[next_id] = item
            active_prompt_id = next_id

    def steer(item):
        if len(pending_steers) >= 32:
            raise _ProtocolError('等待移交的追加过多')
        # 必须在移交旧 prompt 前记录，确保锚点位于旧工具/思考与新文本之间。
        acc.record_steer(item)
        pending_steers.append(item)
        dispatch()

    def fail_steer(item, error):
        if item['status'] == 'accepted':
            # 旧请求可能已经结束，随后到达的新请求拒绝仍应更新回执。
            item.update(status='failed', error=error)
            control.changed()
        else:
            control.resolve(item, error)

    control.send_native = steer
    control.flush_native()
    while True:
        try:
            frame = await asyncio.wait_for(conn.read(), timeout=max(silence_poll_sec, 0.05))
        except TimeoutError:
            # 豁免期间每轮都刷新静默起点并清除旧预警，避免长耗时任务刚结束时被瞬间误杀。
            if _silence_exempt():
                mark_activity()
                continue
            # 分层静默看门狗：正文已产出且无豁免条件时，先预警再自动收尾，防止孤儿进程拖死整轮。
            idle = loop.time() - last_activity
            draining = _callable_flag(is_draining)
            cancel_limit = (min(silence_cancel_sec, silence_drain_cancel_sec) if draining
                            else silence_cancel_sec)
            if idle >= cancel_limit:
                # 仍有工具在运行时属于强行中断，不能沿用正文完整保留的自动收尾语义。
                has_running_tool = any(t.get('status') == 'running' for t in acc.tool_events)
                try:
                    conn.cancel()
                except _IO_ERRORS:
                    pass
                # 收尾后禁止归还连接池：疑似残留后台进程的连接不可复用。
                conn.reusable = False
                await _drain_terminal_frames(loop.time() + 3.0)
                acc.stage_metrics['silence_watchdog'] = dict(
                    state='auto_ended', idle_sec=int(idle), draining=draining,
                    unfinished_tools=has_running_tool)
                if has_running_tool:
                    acc.agy_cli_error = True
                    progress()
                    return 1, f'因静默超时（仍有未结束的工具调用，已静默 {max(1, int(idle // 60))} 分钟）已自动中断本轮，请检查后继续'
                acc.content = (acc.content or '').rstrip() + _SILENCE_TAIL_NOTE
                progress()
                return 0, ''
            if idle >= silence_warn_sec and (warned_at_idle is None or idle - warned_at_idle >= 30):
                warned_at_idle = idle
                acc.stage_metrics['silence_watchdog'] = dict(
                    state='warning', idle_sec=int(idle), draining=draining, warned_at=time.time(),
                    message=f'正文已输出，已静默 {max(1, int(idle // 60))} 分钟，疑似遗留后台进程')
                progress()
            continue
        mark_activity()
        start_question(frame)
        if frame.get('method') == 'session/update':
            params = frame.get('params')
            if not isinstance(params, dict):
                continue
            update = params.get('update')
            if params.get('sessionId') == conn.session_id and isinstance(update, dict):
                if update.get('sessionUpdate') == 'session_info_update':
                    apply_title(update)
                if update.get('sessionUpdate') == 'config_option_update':
                    entries = _config_entries(update)
                    thinking = _thought_level_option(entries)
                    thought_value = thinking.get('currentValue') if thinking else ''
                    if acc.set_agy_acp_model(entries.get('model', {}).get('currentValue'),
                                             thought_level=thought_value):
                        progress()
                elif _feed_update(acc, update):
                    progress()
            continue
        key = frame.get('id')
        if not conn.is_response(frame) or (key != active_prompt_id and key not in superseded_ids):
            continue
        try:
            result = conn.result(frame)
        except _ProtocolError as exc:
            if key == active_prompt_id and key in steer_items:
                fail_steer(steer_items.pop(key), str(exc))
                if superseded_ids:
                    active_prompt_id, _ = superseded_ids.popitem()
                    dispatch()
                    continue
            raise
        _usage(acc, result.get('usage'), key)
        reason = result.get('stopReason')
        if key in superseded_ids:
            next_id = superseded_ids.pop(key)
            steer_items.pop(key, None)
            if reason != 'end_turn':
                raise _ProtocolError(f'AGY 未完成追加移交（{reason or "未知状态"}）')
            acc.archive_content()
            control.resolve(steer_items[next_id])
            progress()
            dispatch()
        else:
            completed = reason or '未知状态'
        if completed is not None and not superseded_ids:
            if completed == 'end_turn':
                verified_stop = _VERIFICATION_STOP_MARK.search(acc.content)
                if verified_stop:
                    acc.content = acc.content[:verified_stop.start()].rstrip()
                    progress()
                    if verify_retries < len(_VERIFY_RETRY_DELAYS) and getattr(conn, 'reusable', True):
                        delay = _VERIFY_RETRY_DELAYS[verify_retries]
                        if stop_event is not None:
                            if stop_event.is_set():
                                try:
                                    conn.cancel()
                                except _IO_ERRORS:
                                    pass
                                return 130, '本轮已取消'
                            try:
                                await asyncio.wait_for(stop_event.wait(), timeout=delay)
                            except TimeoutError:
                                pass
                            else:
                                try:
                                    conn.cancel()
                                except _IO_ERRORS:
                                    pass
                                return 130, '本轮已取消'
                        elif delay > 0:
                            await asyncio.sleep(delay)
                        if getattr(conn, 'reusable', True):
                            if acc.content:
                                acc.content = acc.content.rstrip() + '\n\n'
                            try:
                                active_prompt_id = conn.prompt(_VERIFY_CONTINUE_PROMPT, workspace, ())
                            except _IO_ERRORS:
                                pass
                            else:
                                verify_retries += 1
                                completed = None
                                dispatch()
                                continue
                    acc.agy_verification_required = True
                    url = _extract_validation_url(home_dir, getattr(conn, 'session_id', None))
                    if url:
                        return 1, ('AGY 上游触发 Google 账号二次核验拦截（HTTP 403: Verification Required，'
                                   '已自动退避重试仍被拦截），已保留本轮进度。\n'
                                   '请在已登录对应 Google 账号的浏览器中打开以下最新核验链接完成验证后重试：\n'
                                   f'{url}')
                    return 1, ('AGY 上游触发 Google 账号二次核验拦截（HTTP 403: Verification Required，'
                               '已自动退避重试仍被拦截），已保留本轮进度。\n'
                               '请在浏览器完成对应 Google 账号的安全活动确认，或切换非数据中心出口 / 备用 AGY 账号后重试。')
                stopped = _PROVIDER_STOP_MARK.search(acc.content)
                if stopped:
                    detail = acc.content[stopped.end():].strip()
                    acc.content = acc.content[:stopped.start()].rstrip()
                    acc.agy_provider_stop = True
                    return 1, ('上游模型流式输出中断（AGY 内置重试已耗尽），已保留本轮进度：'
                               f'{detail[:300] or "（未提供错误详情）"}')
                cleaned, err_kind, err_detail = af.strip_agy_terminal_error(acc.content)
                if err_kind:
                    acc.content = cleaned
                    progress()
                    acc.agy_cli_error = True
                    return 1, f'AGY 上游请求异常，已保留本轮进度：{err_detail[:400] or "（未提供错误详情）"}'
                return 0, ''
            return (130, '本轮已取消') if completed == 'cancelled' else (1, f'AGY 停止原因：{completed}')


async def run_agy_acp_server(*, binary, env, preexec, workspace, prompt, model, effort, permission,
                             resume, attachments, control, acc, progress, register, reuse_pool=False,
                             stop_event=None, silence_warn_sec=300.0, silence_cancel_sec=900.0,
                             silence_drain_cancel_sec=300.0, silence_poll_sec=5.0,
                             has_active_subagents=None, is_draining=None, system_rules='', on_title=None):
    """执行一轮 AGY ACP 会话，支持原生移交、恢复和进程复用。"""
    mode = 'plan' if permission == 'plan' else 'auto'

    async def open_connection():
        argv = [binary, 'acp'] + ([] if mode == 'plan' else ['--dangerously-skip-permissions'])
        conn = await _AgyConnection.spawn(argv, env, preexec, workspace, mode)
        conn.slash_key = ('agy', 'agy', str(env.get('HOME') or ''), str(workspace))
        return conn

    async def run(conn, borrowed):
        nonlocal prompt
        try:
            if not borrowed:
                reply = await conn.call('initialize', protocolVersion=1,
                                        clientCapabilities={'elicitation': {'form': {}}},
                                        clientInfo=dict(name='tailai', title='TailAI', version='1.0'))
                if reply.get('protocolVersion') != 1:
                    raise _ProtocolError('AGY ACP 协议版本不兼容')
                conn.capabilities = reply.get('agentCapabilities') or {}
                # 兼容 append 能力放在 initialize 顶层 _meta 的 CLI 版本。
                if isinstance(reply.get('_meta'), dict):
                    conn.system_prompt_append_supported = bool((reply.get('_meta') or {}).get(
                        'antigravity', {}).get('systemPrompt', {}).get('append'))
                    conn.capabilities = {**conn.capabilities, '_meta': reply['_meta']}
            conn._pending_system_rules = system_rules
            if system_rules:
                await conn.bind(str(workspace), resume, model, effort, system_rules=system_rules)
            else:
                await conn.bind(str(workspace), resume, model, effort)
            conn.applied_system_rules = system_rules if conn.system_rules_native else ''
        except _IO_ERRORS as exc:
            raise _SetupFailed(_error_text(exc)) from exc
        acc.session_id = conn.session_id
        if conn.session_title:
            acc.native_title = conn.session_title
            acc.native_title_received = True
            if callable(on_title):
                on_title(conn.session_title)
        if system_rules and not conn.system_rules_native:
            # 未声明 append 能力或上游拒绝时，规则仍以独立段包裹，不散落在用户首句各处。
            prompt = f'<workspace-rules>\n{system_rules}\n</workspace-rules>\n\n' + prompt
        active_model = model or conn.config_options.get('model', {}).get('currentValue')
        if not model:
            thinking = _thought_level_option(conn.config_options)
            thought_value = thinking.get('currentValue') if thinking else ''
            # 未显式传模型时，用服务端当前模型与合法档位还原完整模型名。
            if (isinstance(active_model, str) and active_model and isinstance(thought_value, str)
                    and thought_value.casefold() in _AGY_THOUGHT_LEVELS
                    and not _AGY_FIXED_MODEL_RE.search(active_model)):
                active_model = f'{active_model}-{thought_value.casefold()}'
        acc.begin_agy_acp(active_model, env.get('HOME'))
        if hasattr(acc, 'mark_prompt_dispatched'):
            acc.mark_prompt_dispatched()
        progress()
        return await _run_prompt(conn, workspace, prompt, attachments, control, acc, progress,
                                 stop_event=stop_event, home_dir=env.get('HOME'), on_title=on_title,
                                 silence_warn_sec=silence_warn_sec, silence_cancel_sec=silence_cancel_sec,
                                 silence_drain_cancel_sec=silence_drain_cancel_sec,
                                 silence_poll_sec=silence_poll_sec,
                                 has_active_subagents=has_active_subagents, is_draining=is_draining)

    return await _run_pooled(pool=_POOL, key=_pool_key(binary, workspace, mode, env, _POOL_ENV_KEYS),
                             open_connection=open_connection, run=run, acc=acc, control=control,
                             register=register, reuse_pool=reuse_pool, stop_event=stop_event, env=env)
