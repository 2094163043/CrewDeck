"""AGY ACP 薄适配器：公共协议运行时只负责收发，本模块保留 AGY 专属策略。"""
import asyncio
import hashlib
import json
import logging
import re
import sqlite3
import time
from pathlib import Path

from . import account_failover as af, readonly_policy, slash_commands
from . import config as hub_config
from .acp_runtime import (
    AcpSessionOptions, AcpSessionRunner, AcpTurnHooks, IdlePool,
    PoolAdapterSpec, ProtocolError,
    SetupFailed, StdioConnection, TitleConnectionRegistry, _IdlePool, _IO_ERRORS,
    _ProtocolError, _StdioConnection as _RuntimeStdioConnection, _run_pooled, _run_with_stop,
    _SetupFailed, _handle_managed_auto_permission, hash_pool_key, prewarm_with_spec,
    register_pool_adapter, register_title_connection, terminate_process_group,
    unregister_title_connection,
)
from .interactive_questions import build_agy_elicitation_result, normalize_agy_elicitation

_POOL_MAX_IDLE = 8
_POOL_IDLE_SECONDS = hub_config.CLI_POOL_IDLE_SECONDS
_POOL_ENV_KEYS = (
    'HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'TAILAI_ENGINE_ACCOUNTS',
    'TAILAI_DEFAULT_SUBAGENT_ACCOUNT', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
    'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'AGY_CLI_AUTO_COMPACT_OVERRIDE',
)
_PROVIDER_STOP_MARK = re.compile(r'^⚠ agent executor error:', re.M)
_VERIFICATION_STOP_MARK = re.compile(r"(?:^|\n)⚠ Verification Required[ \t]*(?::[^\n]*)?\s*\Z")
_VERIFY_RETRY_DELAYS = (2.5, 5.0)
_VERIFY_CONTINUE_PROMPT = '请紧接上一步中断处继续完成当前任务，不要重复已输出的内容。'
_VALIDATION_URL_RE = re.compile(r"https://accounts\.google\.com/[^\s\"\\<>]+")
_AGY_THOUGHT_LEVELS = frozenset({'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'})
_AGY_FIXED_MODEL_RE = re.compile(r'-(?:minimal|low|medium|high|xhigh|max|ultra)$|orchestrator', re.I)
_UPSTREAM_THOUGHT_LEVELS: list[str] = []
_SCHEDULE_TOOL_RE = re.compile(r'schedule|cron|timer', re.I)
_ASK_QUESTION_TOOL_RE = re.compile(r'ask_question', re.I)

# plan/只读模式权限回调的只读识别：统一委托 readonly_policy，未知工具与命令默认拒绝。
# 旧私有符号保留为别名或薄包装，避免既有调用方与测试导入失效。
_READONLY_TOOL_TOKENS = readonly_policy.ACP_READONLY_TOOL_TOKENS
_WRITE_TOOL_TOKENS = readonly_policy.ACP_WRITE_TOOL_TOKENS
_EXEC_TOOL_TOKENS = readonly_policy.ACP_EXEC_TOOL_TOKENS
_READONLY_COMMANDS = readonly_policy.READONLY_COMMANDS
_GIT_READONLY_SUBCOMMANDS = readonly_policy.GIT_READONLY_SUBCOMMANDS
_SHELL_META_RE = readonly_policy._SHELL_META_RE


def _permission_tool_info(params):
    return readonly_policy._permission_tool_info(params)


def _token_set(text):
    return readonly_policy._token_set(text)


def _is_readonly_shell_command(command):
    return readonly_policy.is_readonly_shell_command(command, allow_readonly_pipe=False)


def _is_readonly_permission_request(params):
    return readonly_policy.is_acp_readonly_tool_call(params)


def _select_permission_option(params, permission, *, plan_review=False):
    options = [item for item in ((params or {}).get('options') or ())
               if isinstance(item, dict) and item.get('optionId')]
    by_kind = {}
    for item in options:
        by_kind.setdefault(item.get('kind'), item.get('optionId'))
    if permission != 'plan':
        kinds = ('allow_once', 'allow_always')
    elif plan_review:
        kinds = ('reject_once', 'reject_always')
    elif _is_readonly_permission_request(params):
        kinds = ('allow_once', 'allow_always')
    else:
        kinds = ('reject_once', 'reject_always')
    selected = next((by_kind[kind] for kind in kinds if kind in by_kind), None)
    if permission == 'plan' and plan_review and selected:
        revise = next((item.get('optionId') for item in options
                       if 'revise' in str(item.get('optionId') or '').lower()), None)
        if revise:
            selected = revise
    return selected
_ELICITATION_ORPHAN_SEC = 25.0
_EMPTY_BODY_TIMEOUT_SEC = 900.0
_SILENCE_DRAIN_CANCEL_SEC = 900.0
_AUTO_ENDED = 'agy-silence-auto-ended'
_AGY_TOOL_METADATA_KEYS = (
    'toolSummary', 'description', 'StartLine', 'EndLine', 'offset', 'limit',
    'Edits', 'Target', 'Replacement', 'old_string', 'new_string', 'pattern',
)


def agy_upstream_efforts():
    """返回上游实报的思考档位；尚未捕获时为空列表。"""
    return list(_UPSTREAM_THOUGHT_LEVELS)


def _error_text(error):
    return str(getattr(error, 'detail', '') or error or '原生协议连接异常')


def _pool_key(binary, workspace, permission, env, keys):
    """S4：连接池只保存 SHA-256 哈希，不保留可能含凭据的代理地址。"""
    env_values = [env.get(key) for key in keys]
    return hash_pool_key(binary, workspace, permission, env_values)


def _attachment_text(text, attachments, include_images=False):
    for item in attachments or ():
        if include_images or not item.get('is_image'):
            path = '.tailai_uploads/' + item['rel_path']
            if path not in text:
                text += '\n' + path
    return text


def _image_blocks(workspace, attachments):
    # 图片由公共 prompt 钩子编码，此处仅保留旧辅助函数导出。
    from .attachments import image_paths
    import base64
    for path, mime in image_paths(workspace, attachments):
        yield dict(type='image', mimeType=mime, data=base64.b64encode(path.read_bytes()).decode('ascii'))


def _extract_validation_url(home_dir, session_id) -> str:
    """从 AGY 会话数据库只读提取最新 Google 二次核验链接。"""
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
            conn.close()
    return ''


def _config_entries(state):
    entries = state.get('configOptions')
    if not isinstance(entries, list):
        return {}
    return {item['id']: item for item in entries
            if isinstance(item, dict) and isinstance(item.get('id'), str) and item['id']}


def _thought_level_option(options):
    return next((item for item in options.values()
                 if item.get('category') in ('thought_level', 'thoughtLevel')
                 or item.get('id') == 'thought_level'), None)


def _remember_thought_levels(options):
    """缓存上游实报档位，供引擎刷新 efforts 使用。"""
    global _UPSTREAM_THOUGHT_LEVELS
    item = _thought_level_option(options or {})
    choices = item.get('options') if isinstance(item, dict) else None
    values = [choice['value'] for choice in choices
              if isinstance(choice, dict) and isinstance(choice.get('value'), str) and choice['value']] \
        if isinstance(choices, list) else []
    if values and values != _UPSTREAM_THOUGHT_LEVELS:
        _UPSTREAM_THOUGHT_LEVELS = values


_USAGE_TOKEN_FIELDS = (
    'inputTokens', 'outputTokens', 'cachedReadTokens', 'thoughtTokens', 'totalTokens',
    'input_tokens', 'output_tokens', 'cache_read_tokens', 'thinking_tokens', 'total_tokens',
)


def _usage(acc, usage, prompt_id):
    if not isinstance(usage, dict):
        return
    fields = dict(
        inputTokens='input_tokens', outputTokens='output_tokens', cachedReadTokens='cache_read_tokens',
        thoughtTokens='thinking_tokens', totalTokens='total_tokens',
        input_tokens='input_tokens', output_tokens='output_tokens', cache_read_tokens='cache_read_tokens',
        thinking_tokens='thinking_tokens', total_tokens='total_tokens',
    )
    acc._agy_usage({dest: usage[src] for src, dest in fields.items() if src in usage}, prompt_id)


def _usage_tokens(update):
    """提取 usage_update 的 token 字段：优先 usage/tokenUsage 子字典，否则取顶层平铺字段。"""
    for key in ('usage', 'tokenUsage'):
        value = update.get(key)
        if isinstance(value, dict):
            return value
    return {key: update[key] for key in _USAGE_TOKEN_FIELDS if key in update}


def _text(value):
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False) if value else ''


def _feed_update(acc, update, on_title=None, prompt_key=None):
    """把 AGY 通知映射为累加器事件，保留结构化工具 Diff 与上下文统计。"""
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
        payload, title_added = args, False
        if isinstance(args, dict):
            name, title = update.get('name'), update.get('title')
            if name and title and title != name:
                payload, title_added = {**args, '_title': title}, True
        structured = (isinstance(payload, dict) and
                      (len(payload) > 1 or title_added or any(k in payload for k in _AGY_TOOL_METADATA_KEYS)))
        detail = payload if structured or not isinstance(payload, dict) else next(
            (payload[k] for k in ('CommandLine', 'command', 'Path', 'AbsolutePath', 'TargetFile',
                                  'DirectoryPath', 'Query', 'query', 'Url') if payload.get(k)), payload)
        status = {'pending': 'running', 'in_progress': 'running', 'completed': 'done', 'failed': 'error',
                  'cancelled': 'cancelled'}.get(update.get('status'), '')
        name = update.get('name') or update.get('title')
        acc.upsert_tool(key, f'Tool: {name}' if name else '', _text(detail),
                        status or ('running' if kind == 'tool_call' else ''),
                        _text(update.get('rawOutput') or update.get('content')))
        return True
    elif kind == 'plan':
        acc.upsert_tool('plan', 'update_plan', detail=_text(dict(steps=update.get('entries', []))), status='done')
        return True
    elif kind in ('usage_update', 'usage'):
        changed = acc.record_agy_context(update.get('used'), update.get('size'))
        tokens = _usage_tokens(update)
        if tokens:
            _usage(acc, tokens, prompt_key if prompt_key is not None else 'agy-acp')
        return bool(changed or tokens)
    return False


def _silence_tail_note(idle, draining):
    scope = '蓝绿排空期间' if draining else '本轮'
    return (f'\n\n> [系统提示] 正文已完整保留；{scope}已连续 {max(1, int(idle))} 秒未收到上游进展，'
            '因静默超时且未收到正常的 end_turn 回执，已自动结束本轮挂起。'
            '这不是正常完成，请直接回复继续。')


def _has_running_tool(acc):
    return any(tool.get('status') == 'running' for tool in acc.tool_events)


def _has_running_schedule_tool(acc):
    return any(tool.get('status') == 'running' and _SCHEDULE_TOOL_RE.search(
        f"{tool.get('title', '')} {tool.get('detail', '')}") for tool in acc.tool_events)


def _callable_flag(callback):
    try:
        return bool(callback()) if callable(callback) else False
    except Exception:
        return False


def _native_append(capabilities):
    return bool((capabilities.get('_meta') or {}).get('antigravity', {}).get('systemPrompt', {}).get('append'))


class _StdioConnection(_RuntimeStdioConnection):
    """公共传输的旧私有字段兼容层，不重复实现任何收发逻辑。"""

    def __init__(self, proc, *args, **kwargs):
        super().__init__(proc, *args, **kwargs)
        # 旧测试把 _stderr 当后台任务；公共排空逻辑改用独立的有界缓冲。
        self._stderr_buffer = self._stderr
        self._stderr = self._stderr_task

    async def _drain(self, stream):
        while True:
            chunk = await stream.read(4096)
            if not chunk:
                return
            if isinstance(chunk, str):
                chunk = chunk.encode('utf-8', errors='replace')
            self._stderr_buffer.extend(chunk)
            if len(self._stderr_buffer) > self.stderr_limit:
                del self._stderr_buffer[:len(self._stderr_buffer) - self.stderr_limit]

    @property
    def stderr(self):
        return self._stderr_buffer

    def stderr_tail(self, limit=800):
        return bytes(self._stderr_buffer).decode('utf-8', errors='replace').strip()[-limit:]


class _AgyConnection(_StdioConnection):
    """仅保留 AGY 会话配置、规则通道与通知差异。"""

    serial = 0
    slash_key = None
    config_options = {}
    available_commands = ()
    session_id = None
    session_title = ''
    capabilities = {}
    system_rules_native = False
    applied_system_rules = ''
    _pending_system_rules = ''
    permission = 'auto'
    managed_auto = False
    action_gate = None
    _applied_mode = _applied_model = _applied_effort = None
    on_activity = None

    def __init__(self, proc, permission='auto'):
        super().__init__(proc)
        self.permission = permission
        self.managed_auto = False
        self.action_gate = None
        self.allow_elicitation = False
        self.capabilities = {}
        self.session_id = None
        self.session_title = ''
        self.system_rules_native = False
        self.system_prompt_append_supported = False
        self.applied_system_rules = ''
        self._pending_system_rules = ''
        self.available_commands = []
        self.slash_key = None
        self.config_options = {}
        self._applied_mode = self._applied_model = self._applied_effort = None
        register_title_connection(self)

    async def aclose(self):
        unregister_title_connection(self)
        await super().aclose()

    async def read(self):
        try:
            frame = await super().read()
        except ProtocolError as exc:
            if str(exc) != 'ACP 连接已关闭':
                raise
            rc = getattr(self.proc, 'returncode', None)
            stderr_tail = self.stderr_tail(300)
            thread_id = getattr(self, 'agy_thread_id', '') or getattr(self, 'thread_id', '') or self.session_id or 'unknown'
            detail = (f'AGY ACP 标准输出提前关闭（stdout EOF，thread_id={thread_id}，'
                      f'session_id={self.session_id or "unknown"}，rc={rc if rc is not None else "unknown"}）')
            if stderr_tail:
                detail += f'；stderr: {stderr_tail}'
            logging.warning('AGY ACP abnormal EOF thread_id=%s session_id=%s rc=%s stderr=%s',
                            thread_id, self.session_id or 'unknown', rc, stderr_tail)
            raise ProtocolError(detail) from exc
        if callable(self.on_activity):
            self.on_activity()
        if 'id' in frame and 'method' in frame:
            # runner 已显式接管时只交帧，由 _serve_request 统一钩子分发并回执。
            if self.request_dispatcher is not None:
                return frame
            method = frame['method']
            if method == 'elicitation/create' and self.allow_elicitation:
                # 兼容不经 runner 的旧调用：保留提问帧，由调用方现有回调处理。
                return frame
            if method == 'session/request_permission':
                params = frame.get('params') or {}
                selected = _select_permission_option(params, self.permission)
                outcome = dict(outcome='selected', optionId=selected) if selected else dict(outcome='cancelled')
                self.write(dict(jsonrpc='2.0', id=frame['id'], result=dict(outcome=outcome)))
            else:
                self.write(dict(jsonrpc='2.0', id=frame['id'],
                                error=dict(code=-32601, message='工作台不支持此交互请求')))
        if frame.get('method') == 'session/update':
            params = frame.get('params')
            update = params.get('update') if isinstance(params, dict) else None
            if isinstance(update, dict) and update.get('sessionUpdate') == 'available_commands_update':
                commands = update.get('availableCommands')
                self.available_commands = commands if isinstance(commands, list) else []
                if self.slash_key is not None:
                    slash_commands.record_upstream(self.slash_key, self.available_commands)
            elif (isinstance(update, dict) and params.get('sessionId') == self.session_id
                  and update.get('sessionUpdate') == 'config_option_update'):
                self.update_options(update)
        return frame

    def update_options(self, state):
        self.config_options.update(_config_entries(state))
        _remember_thought_levels(self.config_options)

    async def _open_session(self, workspace, resume, system_rules='', call=None):
        """执行 ACP 恢复策略；原生规则不被支持时安全退回普通会话。"""
        call = call or self.call
        if self.session_id and 'close' in (self.capabilities.get('sessionCapabilities') or {}):
            await call('session/close', sessionId=self.session_id)
        params = dict(cwd=str(workspace), mcpServers=[])
        native = bool(system_rules and _native_append(self.capabilities))
        if native:
            params['_meta'] = {'antigravity': {'systemPrompt': {'append': system_rules}}}

        async def bind_call(method, **values):
            nonlocal native
            try:
                return await call(method, **values)
            except _ProtocolError:
                if not native:
                    raise
                native = False
                values.pop('_meta', None)
                return await call(method, **values)

        caps = self.capabilities.get('sessionCapabilities') or {}
        if resume:
            try:
                state = await bind_call('session/resume', sessionId=resume, **params)
            except _ProtocolError as exc:
                if exc.code is None or not (self.capabilities.get('loadSession') or 'load' in caps):
                    raise
                state = await bind_call('session/load', sessionId=resume, **params)
        else:
            state = await bind_call('session/new', **params)
        self.system_rules_native = native
        self.applied_system_rules = system_rules if native else ''
        self.session_id = state.get('sessionId') or resume
        if not self.session_id or (resume and self.session_id != resume):
            raise _ProtocolError('AGY 返回的会话与本轮不一致')
        self.config_options.clear()
        self.update_options(state)
        self._applied_mode = self._applied_model = self._applied_effort = None
        register_title_connection(self, self.session_id)
        return state

    async def _configure(self, resume, model, effort, system_rules='', call=None):
        call = call or self.call
        if self.session_id == resume and resume and system_rules:
            self.system_rules_native = _native_append(self.capabilities)
            if self.system_rules_native:
                self.applied_system_rules = ''
        if self.slash_key is not None:
            slash_commands.record_upstream(self.slash_key, self.available_commands)
        await call('session/set_mode', sessionId=self.session_id, modeId=self.permission)
        self._applied_mode = self.permission
        choices = self.config_options.get('model', {}).get('options')
        model_options = {item['value'] for item in choices
                         if isinstance(item, dict) and isinstance(item.get('value'), str)} if isinstance(choices, list) else set()
        if model and self._applied_model != model:
            if model in model_options:
                self.update_options(await call('session/set_config_option', sessionId=self.session_id,
                                                 configId='model', value=model))
            else:
                await call('session/set_model', sessionId=self.session_id, modelId=model)
            self._applied_model, self._applied_effort = model, None
        if model and _AGY_FIXED_MODEL_RE.search(model):
            effort = ''
        thinking = _thought_level_option(self.config_options)
        if effort and thinking and self._applied_effort != (thinking['id'], effort):
            self.update_options(await call('session/set_config_option', sessionId=self.session_id,
                                            configId=thinking['id'], value=effort))
            self._applied_effort = (thinking['id'], effort)

    async def bind(self, workspace, resume, model, effort, system_rules=''):
        """兼容旧调用与探测入口；生产回合由公共 runner 调用同一组策略。"""
        if not resume or self.session_id != resume:
            await self._open_session(workspace, resume, system_rules)
        await self._configure(resume, model, effort, system_rules)
        return self.session_id

    def prompt(self, text, workspace, attachments):
        image = self.capabilities.get('promptCapabilities', {}).get('image', False)
        blocks = [dict(type='text', text=_attachment_text(text, attachments, include_images=not image))]
        if image:
            blocks.extend(_image_blocks(workspace, attachments))
        values = dict(sessionId=self.session_id, prompt=blocks)
        if (self.system_rules_native and self.applied_system_rules != self._pending_system_rules
                and self._pending_system_rules):
            values['_meta'] = {'antigravity': {'systemPrompt': {'append': self._pending_system_rules}}}
        return self.request('session/prompt', **values)


_POOL = _IdlePool(_POOL_MAX_IDLE, _POOL_IDLE_SECONDS)


async def close_agy_pool():
    """关闭当前事件循环中的空闲 ACP 连接。"""
    await _POOL.close()


class _AgySessionRunner(AcpSessionRunner):
    """把 AGY 追加移交、Google 核验续跑与静默豁免挂到公共回合循环。"""

    def __init__(self, conn, options, context):
        super().__init__(conn, options)
        self.context = context
        self.pending_steers = []
        self.warned_at_idle = None
        self.verify_retries = 0
        self.terminal = None
        self.auto_ended = False
        self.finished = False
        self.verify_pending = False
        self._warning_suppressed_until = 0.0
        self._elicitation_orphan_since = None
        self._elicitation_orphan_warned = False
        self._silence_was_exempt = False

    async def run_turn(self, *args, **kwargs):
        self.conn.on_activity = self._mark_activity
        try:
            try:
                result = await super().run_turn(*args, **kwargs)
            except _ProtocolError as exc:
                self.conn.reusable = False
                self.context['acc'].agy_cli_error = True
                self.context['acc'].stage_metrics['acp_transport_error'] = dict(
                    state='failed', thread_id=self._thread_id(), session_id=self.session_id,
                    error=str(exc))
                self.context['progress']()
                logging.error('AGY ACP turn transport failure thread_id=%s session_id=%s error=%s',
                              self._thread_id(), self.session_id, exc)
                raise
            # 公共运行时把缺失 stopReason 也视作成功；AGY 必须收到明确 end_turn，
            # 否则 stdout EOF / 队列异常排空会被误报为 rc=0。
            if result == (0, '') and not self.finished and not self.auto_ended:
                self.conn.reusable = False
                self.context['acc'].agy_cli_error = True
                detail = 'AGY ACP 未收到明确的 end_turn 回执（stdout 提前关闭或队列异常排空），不能按正常结束处理'
                self.context['acc'].stage_metrics['acp_transport_error'] = dict(
                    state='failed', thread_id=self._thread_id(), session_id=self.session_id, error=detail)
                self.context['progress']()
                logging.error('AGY ACP turn ended without end_turn thread_id=%s session_id=%s',
                              self._thread_id(), self.session_id)
                return 1, detail
            return result
        finally:
            if getattr(self.conn, 'on_activity', None) == self._mark_activity:
                self.conn.on_activity = None

    def _mark_activity(self):
        # 任一上游帧都属于新进展：撤销旧预警并从当前帧重新计算静默时长。
        self._last_activity = time.monotonic()
        self.warned_at_idle = None
        self._clear_warning()
        self._clear_elicitation_orphan()

    def _clear_elicitation_orphan(self):
        # 新进展或提问打开后重新观察，不把历史孤儿诊断残留到后续回合。
        self._elicitation_orphan_since = None
        self._elicitation_orphan_warned = False
        if self.context['acc'].stage_metrics.pop('elicitation_orphan', None) is not None:
            self.context['progress']()

    def _has_pending_questions(self):
        """只把真实未完成的提问任务视为无限期等待。"""
        for question in self.context.get('pending_questions', ()):
            if not isinstance(question, asyncio.Future) or not question.done():
                return True
        return False

    def _has_pending_interaction(self):
        control = self._control
        return bool(self._has_pending_questions()
                    or getattr(control, 'awaiting_input', False)
                    or getattr(control, 'awaiting_permission', False)
                    or getattr(control, 'has_pending_requests', False))

    def _has_content(self):
        acc = self.context['acc']
        return bool((acc.content or '').strip() or any(
            str(part or '').strip() for part in getattr(acc, '_archived_parts', ())))

    async def _check_elicitation_orphan(self):
        ctx = self.context
        running = [tool for tool in ctx['acc'].tool_events
                   if tool.get('status') == 'running' and _ASK_QUESTION_TOOL_RE.search(
                       f"{tool.get('name', '')} {tool.get('title', '')}")]
        if not running or self._has_pending_questions():
            self._clear_elicitation_orphan()
            return
        now = time.monotonic()
        if self._elicitation_orphan_since is None:
            self._elicitation_orphan_since = now
        running_sec = now - self._elicitation_orphan_since
        if running_sec <= _ELICITATION_ORPHAN_SEC or self._elicitation_orphan_warned:
            return
        self._elicitation_orphan_warned = True
        detail = dict(state='auto_ended', running_sec=round(running_sec, 3),
                      tool_ids=[tool.get('id') for tool in running],
                      message=f'ask_question 持续运行超过 {_ELICITATION_ORPHAN_SEC:g} 秒，'
                              '但未收到 elicitation/create 反向请求')
        ctx['acc'].stage_metrics['elicitation_orphan'] = detail
        logging.warning('AGY ACP %s（running_sec=%.1f, tool_ids=%s）',
                        detail['message'], running_sec, detail['tool_ids'])
        self.auto_ended = True
        self.conn.reusable = False
        ctx['acc'].agy_cli_error = True
        await self.cancel()
        ctx['progress']()
        raise _ProtocolError('底层交互选择栏未送达，已自动结束卡死等待，请直接回复或重试')

    async def call(self, method, params=None, *, timeout=40.0):
        result = await super().call(method, params, timeout=timeout)
        if method == 'initialize' and result.get('protocolVersion') != 1:
            raise _ProtocolError('AGY ACP 协议版本不兼容')
        return result

    async def on_initialize_result(self, result):
        if result.get('protocolVersion') != 1:
            raise _ProtocolError('AGY ACP 协议版本不兼容')
        self.conn.capabilities = {**(result.get('agentCapabilities') or {}), '_meta': result.get('_meta') or {}}

    async def _restore(self):
        if self.options.resume and self.conn.session_id == self.options.resume:
            # 同一温热连接已绑定目标会话，不重复加载历史。
            return {'sessionId': self.conn.session_id,
                    'configOptions': list(self.conn.config_options.values())}
        async def call(method, **params):
            return await self.call(method, params)
        return await self.conn._open_session(self.options.workspace, self.options.resume,
                                             self.context['system_rules'], call=call)

    async def apply_session_config(self, state):
        async def call(method, **params):
            return await self.call(method, params)
        await self.conn._configure(self.options.resume, self.options.model, self.options.effort,
                                   self.context['system_rules'], call=call)

    async def handle_permission(self, params, frame):
        if self.options.permission == 'managed_auto' or getattr(self.conn, 'managed_auto', False):
            return await _handle_managed_auto_permission(self, params, frame)
        selected = _select_permission_option(params, self.options.permission)
        outcome = dict(outcome='selected', optionId=selected) if selected else dict(outcome='cancelled')
        return {'outcome': outcome}

    def steer(self, item):
        old = self._ensure_steer_available()
        if self._has_pending_questions():
            raise RuntimeError('当前正在等待问题回答，请先提交选项或按 Tab 排队发送')
        self.context['acc'].record_steer(item)
        # AGY 连接支持同步投递；Future 先登记，reader 在下一拍分发回执。
        key = self.conn.prompt(item['text'], self.options.workspace, item.get('attachments') or [])
        future = asyncio.get_running_loop().create_future()
        self.pending[key] = future
        self._prompt_futures[key] = future
        self._register_steer(old, key, item)
        return key

    async def on_steer_handoff(self, item, old, new, previous_result):
        if previous_result.get('stopReason') != 'end_turn':
            raise _ProtocolError(f"AGY 未完成追加移交（{previous_result.get('stopReason') or '未知状态'}）")
        _usage(self.context['acc'], previous_result.get('usage'), old)
        self.context['acc'].archive_content()

    async def handle_elicitation(self, params, frame):
        if not self.context.get('interactive', True):
            # 无头控制对象没有提问界面，保持旧契约：明确返回方法不存在，不能挂起。
            return None
        self._clear_elicitation_orphan()
        task = asyncio.current_task()
        self.context['pending_questions'].add(task)
        try:
            return await self.context['answer'](frame)
        finally:
            self.context['pending_questions'].discard(task)

    async def handle_session_update(self, update, params):
        # 传输层已在 read 时刷新；分发层再兜底，确保思考/状态/进度/工具更新都不会漏刷。
        self._mark_activity()
        ctx = self.context
        kind = update.get('sessionUpdate')
        if kind == 'session_info_update':
            self.session_title = update.get('title') if isinstance(update.get('title'), str) else ''
            if self.session_title.strip():
                self.conn.session_title = self.session_title.strip()
            if _feed_update(ctx['acc'], update, ctx['on_title']):
                ctx['progress']()
        elif kind == 'config_option_update':
            entries = _config_entries(update)
            thinking = _thought_level_option(entries)
            if ctx['acc'].set_agy_acp_model(entries.get('model', {}).get('currentValue'),
                                            thought_level=thinking.get('currentValue') if thinking else ''):
                ctx['progress']()
        elif _feed_update(ctx['acc'], update, prompt_key=self._usage_prompt_key()):
            ctx['progress']()

    def _usage_prompt_key(self):
        return self.current_usage_prompt() or 'agy-acp'

    async def on_usage_update(self, usage, update):
        _usage(self.context['acc'], usage, self._usage_prompt_key())

    def _thread_id(self):
        return str(self.context.get('thread_id') or getattr(self.context['acc'], 'scope_key', '')
                   or getattr(self.conn, 'thread_id', '') or 'unknown')

    def _running_tools(self):
        return [tool for tool in self.context['acc'].tool_events if tool.get('status') == 'running']

    def _watchdog_fields(self, idle, draining):
        running = self._running_tools()
        return dict(
            thread_id=self._thread_id(), session_id=self.session_id or getattr(self.conn, 'session_id', ''),
            turn_id=getattr(self._control, 'id', ''), idle_sec=round(idle, 3), draining=bool(draining),
            running_tools=len(running), running_tool_ids=[tool.get('id') for tool in running],
            pending_questions=self._has_pending_questions(),
            pending_interactions=self._has_pending_interaction(),
            active_subagents=_callable_flag(self.context.get('has_active_subagents')))

    def _silence_exempt(self):
        ctx = self.context
        # 未结束工具（含长耗时命令）、活跃子代理和定时任务都可能长时间没有正文输出；
        # 它们不是静默残留，不能套用普通正文的静默取消阈值。
        return bool(_has_running_tool(ctx['acc']) or _callable_flag(ctx.get('has_active_subagents')))

    def _clear_warning(self):
        if self.context['acc'].stage_metrics.pop('silence_watchdog', None) is not None:
            self.context['progress']()

    async def on_idle_tick(self, idle, draining=False):
        await self._check_elicitation_orphan()
        now = time.monotonic()
        pending_questions = self._has_pending_interaction()
        has_content = self._has_content()
        active_exempt = pending_questions or self._silence_exempt()
        if active_exempt:
            # 提问、工具执行或子代理运行期间持续刷新，旧静默时长不得累计。
            self._last_activity = now
            self.warned_at_idle = None
            self._clear_warning()
            self._warning_suppressed_until = now + max(0.3, self.options.idle_poll_seconds * 2)
            self._silence_was_exempt = True
            return False
        if not has_content:
            # 空正文只重置一次起点，保留硬超时能力，不能每轮刷新成永久等待。
            if not self._silence_was_exempt:
                self._last_activity = now
                self.warned_at_idle = None
                self._clear_warning()
            self._silence_was_exempt = True
            return False
        if self._silence_was_exempt:
            # 豁免解除时重新计时，避免结束帧与预警竞态。
            self._last_activity = now
            self._warning_suppressed_until = now + max(0.3, self.options.idle_poll_seconds * 2)
            self._silence_was_exempt = False
        return False

    async def _cancel_safely(self):
        if not self.auto_ended:
            await super()._cancel_safely()

    async def _auto_end(self, idle, draining, *, empty=False, limit=None):
        """取消卡死回合并保留诊断；空正文超时不得伪装成功。"""
        ctx = self.context
        running = self._running_tools()
        reason = 'empty_body_timeout' if empty else 'silence_timeout'
        fields = self._watchdog_fields(idle, draining)
        # 必须在 cancel 前留下可追踪告警，避免前端只看到回合突然消失。
        logging.warning(
            'AGY silence watchdog auto_end thread_id=%s session_id=%s turn_id=%s '
            'idle_sec=%.1f draining=%s running_tools=%s running_tool_ids=%s reason=%s limit_sec=%s',
            fields['thread_id'], fields['session_id'], fields['turn_id'], idle, draining,
            fields['running_tools'], fields['running_tool_ids'], reason, limit)
        self.auto_ended = True
        await self.cancel()
        # 公共 reader 仍在排空终止通知；最多等待三秒，绝不无限挂起。
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            try:
                frame = await asyncio.wait_for(self.notifications.get(), min(0.5, deadline - time.monotonic()))
            except asyncio.TimeoutError:
                break
            if frame is None:
                break
            await self._dispatch(frame)
        self.conn.reusable = False
        ctx['acc'].stage_metrics['silence_watchdog'] = dict(
            state='auto_ended', idle_sec=int(idle), draining=draining, unfinished_tools=bool(running),
            running_tools=len(running), running_tool_ids=[tool.get('id') for tool in running],
            thread_id=fields['thread_id'], session_id=fields['session_id'], turn_id=fields['turn_id'],
            cancel_limit_sec=limit, reason=reason,
            message=f'已静默 {max(1, int(idle // 60))} 分钟，未收到 end_turn，已自动结束本轮挂起')
        if running:
            ctx['acc'].agy_cli_error = True
            ctx['progress']()
            return f'因静默超时（仍有未结束的工具调用，已静默 {max(1, int(idle // 60))} 分钟）已自动中断本轮，请检查后继续'
        if empty:
            ctx['acc'].agy_cli_error = True
            ctx['progress']()
            return 'ACP 空正文长时间无进展，已自动中断本轮，请重试'
        ctx['acc'].content = (ctx['acc'].content or '').rstrip() + _silence_tail_note(idle, draining)
        ctx['progress']()
        return _AUTO_ENDED

    async def on_watchdog(self, idle):
        ctx = self.context
        # 显式回执到达前，活跃工作始终豁免；即使探活回调抖动或直接调用本钩子也不能误杀。
        if self._has_pending_interaction() or self._silence_exempt():
            return None
        has_content = self._has_content()
        if not has_content:
            if idle < _EMPTY_BODY_TIMEOUT_SEC:
                return None
            return await self._auto_end(idle, _callable_flag(ctx.get('is_draining')),
                                        empty=True, limit=_EMPTY_BODY_TIMEOUT_SEC)
        draining = _callable_flag(ctx.get('is_draining'))
        limit = min(ctx['silence_cancel_sec'], ctx['silence_drain_cancel_sec']) if draining else ctx['silence_cancel_sec']
        if idle < limit:
            if (time.monotonic() >= self._warning_suppressed_until and idle >= ctx['silence_warn_sec']
                    and (self.warned_at_idle is None or idle - self.warned_at_idle >= 30)):
                self.warned_at_idle = idle
                fields = self._watchdog_fields(idle, draining)
                message = (f'正文已输出，已静默 {max(1, int(idle // 60))} 分钟，'
                           f'未收到 end_turn；达到 {limit:g} 秒阈值将自动结束本轮')
                ctx['acc'].stage_metrics['silence_watchdog'] = dict(
                    state='warning', idle_sec=int(idle), draining=draining, warned_at=time.time(),
                    running_tools=fields['running_tools'], running_tool_ids=fields['running_tool_ids'],
                    thread_id=fields['thread_id'], session_id=fields['session_id'], turn_id=fields['turn_id'],
                    cancel_limit_sec=limit, message=message)
                logging.warning(
                    'AGY silence watchdog warning thread_id=%s session_id=%s turn_id=%s '
                    'idle_sec=%.1f draining=%s running_tools=%s running_tool_ids=%s limit_sec=%s',
                    fields['thread_id'], fields['session_id'], fields['turn_id'], idle, draining,
                    fields['running_tools'], fields['running_tool_ids'], limit)
                ctx['progress']()
            return None
        return await self._auto_end(idle, draining, limit=limit)

    async def on_turn_end(self, result, rc, error):
        ctx = self.context
        self.finished = bool(result and result.get('stopReason') == 'end_turn')
        self.terminal = None
        self.verify_pending = False
        if not self.finished or self.auto_ended:
            return
        content = ctx['acc'].content
        verified = _VERIFICATION_STOP_MARK.search(content)
        if verified:
            ctx['acc'].content = content[:verified.start()].rstrip()
            ctx['progress']()
            if self.verify_retries < len(_VERIFY_RETRY_DELAYS) and getattr(self.conn, 'reusable', True):
                self.verify_pending = True
                return
            ctx['acc'].agy_verification_required = True
            url = _extract_validation_url(ctx['home_dir'], self.conn.session_id)
            detail = (f'请在已登录对应 Google 账号的浏览器中打开以下最新核验链接完成验证后重试：\n{url}'
                      if url else '请在浏览器完成对应 Google 账号的安全活动确认，或切换非数据中心出口 / 备用 AGY 账号后重试。')
            self.terminal = (1, 'AGY 上游触发 Google 账号二次核验拦截（HTTP 403: Verification Required，'
                              '已自动退避重试仍被拦截），已保留本轮进度。\n' + detail)
            return
        stopped = _PROVIDER_STOP_MARK.search(content)
        if stopped:
            detail = content[stopped.end():].strip()
            ctx['acc'].content = content[:stopped.start()].rstrip()
            ctx['acc'].agy_provider_stop = True
            self.terminal = (1, '上游模型流式输出中断（AGY 内置重试已耗尽），已保留本轮进度：'
                              f'{detail[:300] or "（未提供错误详情）"}')
            return
        cleaned, kind, detail = af.strip_agy_terminal_error(content)
        if kind:
            ctx['acc'].content = cleaned
            ctx['progress']()
            ctx['acc'].agy_cli_error = True
            self.terminal = (1, f'AGY 上游请求异常，已保留本轮进度：{detail[:400] or "（未提供错误详情）"}')


class _LegacyTurnConnection:
    """让脚本化旧测试连接接入 runner，生产连接始终直接使用公共传输。"""

    def __init__(self, conn):
        self._conn = conn
        self.session_id = conn.session_id
        self.serial = 0
        self._keys = {}
        self._pause_after_response = False

    def __getattr__(self, name):
        return getattr(self._conn, name)

    async def send(self, frame):
        # 旧替身的 prompt() 已自行投递；这里只把私有请求号映射到替身回执。
        if frame.get('method') == 'session/prompt':
            self._pause_after_response = False
            blocks = (frame.get('params') or {}).get('prompt') or []
            text = blocks[0].get('text', '') if blocks and blocks[0].get('type') == 'text' else ''
            actual = self._conn.prompt(text, '/tmp', [])
            self._keys[actual] = frame['id']

    @property
    def reusable(self):
        return self._conn.reusable

    @reusable.setter
    def reusable(self, value):
        self._conn.reusable = value

    async def read(self, timeout=None):
        while self._pause_after_response:
            # 上一轮回执后不得预读下一轮续跑内容，避免串轮。
            await asyncio.sleep(0.01)
        while True:
            try:
                frame = await self._conn.read()
                break
            except IndexError:
                # 有限脚本回放完后等待下一轮续跑帧，不能误判为连接失败。
                await asyncio.sleep(0.01)
        if 'id' in frame and 'method' not in frame:
            key = self._keys.pop(frame['id'], frame['id'])
            frame = {**frame, 'id': key}
            self._pause_after_response = True
        callback = getattr(self, 'on_activity', None)
        if callable(callback):
            callback()
        return frame


async def _run_prompt(conn, workspace, prompt, attachments, control, acc, progress, *, stop_event=None, home_dir=None,
                      on_title=None, silence_warn_sec=300.0, silence_cancel_sec=900.0,
                      silence_drain_cancel_sec=_SILENCE_DRAIN_CANCEL_SEC, silence_poll_sec=5.0,
                      has_active_subagents=None, is_draining=None, _pending_questions=None, thread_id=None,
                      action_gate=None):
    interactive = callable(getattr(control, 'on_question', None)) and hasattr(control, 'open_question')
    pending_questions = set()

    async def answer(frame):
        payload, wire_meta = normalize_agy_elicitation(
            frame.get('params') or {}, turn_id=control.id, message_id=control.id)
        event = await control.open_question(payload)
        result = build_agy_elicitation_result(wire_meta, action=event.get('action', 'cancel'),
                                              answers=event.get('answers'), note=event.get('note', ''))
        return result

    def start_question(frame):
        if interactive and frame.get('method') == 'elicitation/create' and 'id' in frame:
            task = asyncio.create_task(answer(frame))
            pending_questions.add(task)
            task.add_done_callback(pending_questions.discard)

    conn.allow_elicitation = interactive
    ctx = dict(acc=acc, progress=progress, on_title=on_title, home_dir=home_dir,
               pending_questions=pending_questions if _pending_questions is None else _pending_questions,
               has_active_subagents=has_active_subagents,
               is_draining=is_draining, silence_warn_sec=silence_warn_sec, silence_cancel_sec=silence_cancel_sec,
               silence_drain_cancel_sec=silence_drain_cancel_sec, silence_poll_sec=silence_poll_sec, system_rules='',
               interactive=interactive, answer=answer, thread_id=thread_id)
    turn_permission = ('managed_auto' if getattr(conn, 'managed_auto', False)
                       else getattr(conn, 'permission', 'auto'))
    runner = _AgySessionRunner(conn if isinstance(conn, _StdioConnection) else _LegacyTurnConnection(conn),
                               AcpSessionOptions(workspace=str(workspace), resume=conn.session_id or '',
                                                 permission=turn_permission,
                                                 idle_poll_seconds=max(0.05, silence_poll_sec),
                                                 cancel_grace_seconds=0.2, tail_drain_seconds=0.05,
                                                 action_gate=action_gate, thread_id=thread_id or '',
                                                 workspace_root=str(workspace)), ctx)
    # 回池校验必须看到真实连接上的 runner，旧测试替身也保留同一引用。
    conn._turn_runner = runner
    runner.session_id = conn.session_id or ''
    runner.hooks = AcpTurnHooks()
    try:
        while True:
            result = await runner.run_turn(prompt, attachments, stop_event=stop_event, control=control,
                                           on_frame=start_question)
            if result == (1, _AUTO_ENDED):
                return 0, ''
            if runner.terminal is not None:
                return runner.terminal
            if not (runner.verify_pending and runner.verify_retries < len(_VERIFY_RETRY_DELAYS)
                    and getattr(conn, 'reusable', True)):
                return result
            delay = _VERIFY_RETRY_DELAYS[runner.verify_retries]
            runner.verify_retries += 1
            if acc.content:
                acc.content = acc.content.rstrip() + '\n\n'
            prompt = _VERIFY_CONTINUE_PROMPT
            try:
                if stop_event is not None:
                    try:
                        await asyncio.wait_for(stop_event.wait(), timeout=delay)
                    except asyncio.TimeoutError:
                        pass
                    else:
                        conn.cancel()
                        return 130, '本轮已取消'
                else:
                    await asyncio.sleep(delay)
                if not getattr(conn, 'reusable', True):
                    break
            except _IO_ERRORS:
                break
        return result
    finally:
        try:
            control.cancel_pending_question('本轮已结束')
        finally:
            conn.allow_elicitation = False
            tasks = list(pending_questions)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            if runner._reader_task is not None:
                runner._reader_task.cancel()
                await asyncio.gather(runner._reader_task, return_exceptions=True)
                # 回合 reader 结束后显式释放分发归属，连接回池后不再引用本 runner。
                if getattr(conn, 'request_dispatcher', None) is runner:
                    conn.request_dispatcher = None


async def _run_prompt_loop(conn, workspace, prompt, attachments, control, acc, progress, *, stop_event,
                           home_dir, start_question, pending_questions=(), silence_warn_sec=300.0,
                           silence_cancel_sec=900.0, silence_drain_cancel_sec=_SILENCE_DRAIN_CANCEL_SEC,
                           silence_poll_sec=5.0, has_active_subagents=None, is_draining=None, on_title=None,
                           thread_id=None, action_gate=None):
    """保留旧测试入口；通知、反向请求、steer 与取消均由公共会话循环处理。"""
    # 旧入口把提问任务集合交给循环，生产入口仍在 _run_prompt 内统一创建。
    original = start_question

    def start(frame):
        original(frame)

    result = await _run_prompt(
        conn, workspace, prompt, attachments, control, acc, progress, stop_event=stop_event, home_dir=home_dir,
        on_title=on_title, silence_warn_sec=silence_warn_sec, silence_cancel_sec=silence_cancel_sec,
        silence_drain_cancel_sec=silence_drain_cancel_sec, silence_poll_sec=silence_poll_sec,
        has_active_subagents=has_active_subagents, is_draining=is_draining,
        _pending_questions=pending_questions, thread_id=thread_id, action_gate=action_gate)
    return result


async def run_agy_acp_server(*, binary, env, preexec, workspace, prompt, model, effort, permission,
                             resume, attachments, control, acc, progress, register, reuse_pool=False,
                             stop_event=None, silence_warn_sec=300.0, silence_cancel_sec=900.0,
                             silence_drain_cancel_sec=_SILENCE_DRAIN_CANCEL_SEC, silence_poll_sec=5.0,
                             has_active_subagents=None, is_draining=None, system_rules='', on_title=None,
                             action_gate=None, thread_id=None, workspace_root=None):
    """执行一轮 AGY ACP 会话，公共运行时负责握手、读取循环、连接复用与取消竞态。"""
    mode = ('plan' if permission == 'plan'
            else ('managed_auto' if permission == 'managed_auto' else 'auto'))
    effective_thread_id = str(thread_id or env.get('TAILAI_THREAD_ID') or '')

    async def open_connection():
        if mode == 'managed_auto':
            # 托管 Auto：底层保持 AGY default 权限模式，由工作台权限回调统一决策。
            argv = [binary, 'acp']
            conn_mode = 'default'
        elif mode == 'plan':
            argv = [binary, 'acp']
            conn_mode = 'plan'
        else:
            argv = [binary, 'acp', '--dangerously-skip-permissions']
            conn_mode = 'auto'
        conn = await _AgyConnection.spawn(argv, env, preexec, workspace, conn_mode)
        conn.managed_auto = mode == 'managed_auto'
        conn.action_gate = action_gate
        conn.agy_thread_id = str(env.get('TAILAI_THREAD_ID') or effective_thread_id or '')
        conn.slash_key = ('agy', 'agy', str(env.get('HOME') or ''), str(workspace))
        return conn

    async def run(conn, borrowed):
        nonlocal prompt
        conn._pending_system_rules = system_rules
        if not hasattr(conn, '_loop'):
            # 绕过真实传输构造的旧测试替身仍走兼容 bind，生产连接使用公共握手。
            if not borrowed:
                reply = await conn.call('initialize', protocolVersion=1,
                                        clientCapabilities={'elicitation': {'form': {}}},
                                        clientInfo=dict(name='tailai', title='CrewDeck', version='1.0'))
                conn.capabilities = {**(reply.get('agentCapabilities') or {}), '_meta': reply.get('_meta') or {}}
            await conn.bind(str(workspace), resume, model, effort, system_rules=system_rules)
        else:
            runner = _AgySessionRunner(conn, AcpSessionOptions(
                workspace=str(workspace), resume=resume or '', model=model, effort=effort, permission=mode,
                initialize_params={'clientCapabilities': {'elicitation': {'form': {}}},
                                   'clientInfo': {'name': 'tailai', 'title': 'CrewDeck', 'version': '1.0'}},
                action_gate=action_gate, thread_id=effective_thread_id,
                workspace_root=str(workspace_root or workspace),
            ), {'system_rules': system_rules})
            try:
                if not borrowed:
                    await runner.initialize()
                else:
                    # 温热连接跳过 initialize，但仍需公共 reader 与恢复/配置策略。
                    await runner._start_reader()
                await runner.open_session()
            except _IO_ERRORS as exc:
                raise _SetupFailed(_error_text(exc)) from exc
        acc.session_id = conn.session_id
        if conn.session_title:
            acc.native_title, acc.native_title_received = conn.session_title, True
            if callable(on_title):
                on_title(conn.session_title)
        active_model = model or conn.config_options.get('model', {}).get('currentValue')
        if not model:
            thinking = _thought_level_option(conn.config_options)
            thought = thinking.get('currentValue') if thinking else ''
            if (isinstance(active_model, str) and active_model and isinstance(thought, str)
                    and thought.casefold() in _AGY_THOUGHT_LEVELS and not _AGY_FIXED_MODEL_RE.search(active_model)):
                active_model = f'{active_model}-{thought.casefold()}'
        acc.begin_agy_acp(active_model, env.get('HOME'))
        if hasattr(acc, 'mark_prompt_dispatched'):
            acc.mark_prompt_dispatched()
        progress()
        if system_rules and not conn.system_rules_native:
            prompt = f'<workspace-rules>\n{system_rules}\n</workspace-rules>\n\n' + prompt
        # 绑定用的 reader 交还回合循环，避免双读。
        if hasattr(conn, '_loop'):
            runner._reader_task.cancel()
            await asyncio.gather(runner._reader_task, return_exceptions=True)
            # 握手 reader 已结束，归还归属后再交给回合 reader，避免空闲池残留悬空引用。
            if getattr(conn, 'request_dispatcher', None) is runner:
                conn.request_dispatcher = None
        return await _run_prompt(
            conn, workspace, prompt, attachments, control, acc, progress, stop_event=stop_event,
            home_dir=env.get('HOME'), on_title=on_title, silence_warn_sec=silence_warn_sec,
            silence_cancel_sec=silence_cancel_sec, silence_drain_cancel_sec=silence_drain_cancel_sec,
            silence_poll_sec=silence_poll_sec, has_active_subagents=has_active_subagents, is_draining=is_draining,
            thread_id=effective_thread_id, action_gate=action_gate)

    return await _run_pooled(pool=_POOL, key=_pool_key(binary, workspace, mode, env, _POOL_ENV_KEYS),
                             open_connection=open_connection, run=run, acc=acc, control=control,
                             register=register, reuse_pool=reuse_pool, stop_event=stop_event, env=env)


async def prewarm_agy_acp_server(*, binary, env, preexec, workspace, permission='auto') -> dict:
    """S3：按真实运行完全一致的池键预热 AGY 常驻连接。"""
    mode = ('plan' if permission == 'plan'
            else ('managed_auto' if permission == 'managed_auto' else 'auto'))
    workspace = str(workspace)
    key = _pool_key(binary, workspace, mode, env, _POOL_ENV_KEYS)

    async def spawn_and_init():
        conn = None
        try:
            if mode == 'managed_auto':
                argv = [binary, 'acp']
                conn_mode = 'default'
            elif mode == 'plan':
                argv = [binary, 'acp']
                conn_mode = 'plan'
            else:
                argv = [binary, 'acp', '--dangerously-skip-permissions']
                conn_mode = 'auto'
            conn = await _AgyConnection.spawn(argv, env, preexec, workspace, conn_mode)
            conn.managed_auto = mode == 'managed_auto'
            conn.agy_thread_id = str(env.get('TAILAI_THREAD_ID') or '')
            conn.slash_key = ('agy', 'agy', str(env.get('HOME') or ''), workspace)
            options = AcpSessionOptions(
                workspace=workspace, resume='', model='', effort='', permission=mode,
                initialize_params={'clientCapabilities': {'elicitation': {'form': {}}},
                                   'clientInfo': {'name': 'tailai', 'title': 'CrewDeck', 'version': '1.0'}},
            )
            runner = _AgySessionRunner(conn, options, {'system_rules': ''})
            await runner.initialize()
            if runner._reader_task is not None:
                runner._reader_task.cancel()
                await asyncio.gather(runner._reader_task, return_exceptions=True)
                if getattr(conn, 'request_dispatcher', None) is runner:
                    conn.request_dispatcher = None
            return conn
        except BaseException:
            # 握手完成前连接尚未交接给协调器，由创建方负责关闭半初始化资源。
            if conn is not None:
                try:
                    await conn.aclose()
                except Exception:
                    pass
            raise

    return await prewarm_with_spec(pool=_POOL, key=key, spawn_and_init_fn=spawn_and_init)


register_pool_adapter(PoolAdapterSpec(
    adapter_id='agy-acp', engines=('agy',), run_fn=run_agy_acp_server,
    prewarm_fn=prewarm_agy_acp_server, close_fn=close_agy_pool, supports_pool=True,
))
