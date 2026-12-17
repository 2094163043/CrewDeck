"""Kimi Code CLI 2.10.0 的 ACP 策略适配层。

传输、连接池、握手和回合循环统一复用 acp_runtime；本模块只保留 Kimi
协议差异与流式累加逻辑。resume/load 回执没有 sessionId 时沿用请求 ID。
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import inspect
import json
from types import SimpleNamespace

from .acp_runtime import (
    AcpSessionOptions,
    AcpSessionRunner,
    AcpTurnHooks,
    IdlePool,
    ProtocolError as _ProtocolError,
    SetupFailed as _SetupFailed,
    StdioConnection as _StdioConnection,
    _IO_ERRORS,
    run_pooled as _run_pooled,
)
from .attachments import image_paths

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
_TOOL_ARG_KEYS = (
    'CommandLine', 'command', 'file_path', 'path', 'Path', 'AbsolutePath',
    'TargetFile', 'DirectoryPath', 'Query', 'query', 'Url',
)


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


class KimiAcpPool(IdlePool):
    """Kimi 常驻连接池；跨循环隔离、TTL、显式结束与关闭均复用公共实现。"""


class _KimiConnection(_StdioConnection):
    """保留旧连接类型导出，仅补充 Kimi 模型配置值匹配。"""

    def __init__(self, proc, permission):
        super().__init__(proc)
        self.permission = permission
        self.capabilities = {}
        self.session_id = None
        self.session_title = ''
        self.config_options = {}
        self.available_commands = []
        self.config_warnings = []

    def update_options(self, state):
        self.config_options.update(_config_entries(state))

    def select_model(self, model):
        option = self.config_options.get('model')
        if not isinstance(option, dict):
            return ''
        return next((value for value in _option_values(option) if _match_model_value(value, model)), '')


class _KimiNotifications(asyncio.Queue):
    """记录本轮全部通知，用于补齐公共排空循环与通知任务的消费竞争。"""

    def __init__(self):
        super().__init__()
        self.frames = []
        self.usage_arrived = asyncio.Event()

    def put_nowait(self, frame):
        if frame is not None:
            self.frames.append(frame)
            update = (frame.get('params') or {}).get('update') or {}
            if update.get('sessionUpdate') in ('usage_update', 'usage'):
                self.usage_arrived.set()
        return super().put_nowait(frame)


class _KimiSessionRunner(AcpSessionRunner):
    async def run_turn(self, *args, on_frame=None, **kwargs):
        notifications = _KimiNotifications()
        self.notifications = notifications
        processed = set()
        self._kimi_processed = processed

        async def record_frame(frame):
            processed.add(id(frame))
            if on_frame is not None:
                value = on_frame(frame)
                if inspect.isawaitable(value):
                    await value

        result = await super().run_turn(*args, on_frame=record_frame, **kwargs)
        # 尾帧可能唤醒旧通知任务后被其取走；补处理未分发的帧。
        for frame in notifications.frames:
            if id(frame) not in processed:
                processed.add(id(frame))
                if on_frame is not None:
                    value = on_frame(frame)
                    if inspect.isawaitable(value):
                        await value
                await self._dispatch(frame)
        return result

    async def on_turn_end_drain(self, drained, result):
        # 公共循环只等 30ms 空闲，且预备通知任务可能取走尾帧；响应未带
        # 完整用量时继续有界等待，避免高负载下漏掉 Kimi 迟到的用量更新。
        if isinstance(result.get('usage'), dict) or isinstance(result.get('tokenUsage'), dict):
            return
        if any(((frame.get('params') or {}).get('update') or {}).get('sessionUpdate')
               in ('usage_update', 'usage') for frame in drained):
            return
        # 早先用量也会置位事件；先清除，再检查是否已有帧被通知任务取走。
        self.notifications.usage_arrived.clear()
        if any(((frame.get('params') or {}).get('update') or {}).get('sessionUpdate')
               in ('usage_update', 'usage') and id(frame) not in self._kimi_processed
               for frame in self.notifications.frames):
            return  # 已被取走的帧交由 run_turn 统一补分发。
        try:
            await asyncio.wait_for(self.notifications.usage_arrived.wait(), _TAIL_DRAIN_SECONDS)
        except TimeoutError:
            pass  # 上游确实没有尾帧时按上限放行，不拖慢后续回合。

    async def open_session(self, state=None):
        # 同一进程重复恢复会被 Kimi 拒绝；绑定新会话前先关闭旧会话。
        previous = self.conn.session_id
        if state is None and previous and previous != self.options.resume:
            caps = self._caps()
            if 'close' in caps:
                try:
                    await self.call('session/close', {'sessionId': previous})
                except _ProtocolError:
                    pass
            self.conn.session_id = None
        if state is None:
            self.conn.config_options.clear()
        return await super().open_session(state)


_POOL = KimiAcpPool(_POOL_MAX_IDLE, _POOL_IDLE_SECONDS)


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


def _record_config_warning(runner, requested, error):
    warning = f'Kimi 配置 {requested!r} 未生效，已安全降级：{_error_text(error)}'
    runner.conn.config_warnings.append(warning)
    _callback(runner._kimi_callbacks, 'on_warning', warning)


async def _set_thinking(runner, effort):
    option = runner.conn.config_options.get('thinking')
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
        _record_config_warning(runner, effort, '模型没有匹配的思考档位')
        return
    try:
        state = await runner.set_config_option('thinking', value)
        if value != requested:
            acc = getattr(runner.conn, 'acc', None)
            if acc is not None and hasattr(acc, 'record_effective_effort'):
                current = next((item.get('currentValue') for item in state.get('configOptions') or []
                                if isinstance(item, dict) and item.get('id') == 'thinking'), value)
                acc.record_effective_effort(current, requested=requested, source='kimi-acp')
    except _ProtocolError as exc:
        _record_config_warning(runner, effort, exc)


async def _apply_session_config(runner, state):
    # 每轮显式同步模式；plan 设置失败必须中止，绝不带未知权限继续执行。
    await runner.set_mode(runner.options.permission)
    model = runner.options.model
    if model:
        value = runner.conn.select_model(model)
        try:
            if value:
                await runner.set_config_option('model', value)
            else:
                await runner.set_model(model)
        except _ProtocolError as exc:
            if value:
                try:
                    await runner.set_model(model)
                except _ProtocolError as fallback_exc:
                    _record_config_warning(runner, model, fallback_exc)
            else:
                _record_config_warning(runner, model, exc)
    if runner.options.effort:
        await _set_thinking(runner, runner.options.effort)


async def _build_prompt_blocks(runner, text, workspace, attachments):
    image = runner.capabilities.get('promptCapabilities', {}).get('image', False)
    blocks = [dict(type='text', text=_attachment_text(text, attachments, include_images=not image))]
    if image:
        blocks.extend(_image_blocks(workspace, attachments))
    return blocks


async def _handle_permission(runner, params, frame):
    options = params.get('options') or ()
    kinds = ('reject_once',) if runner.options.permission == 'plan' else ('allow_once', 'allow_always')
    # plan_review 在只读模式优先选择“修改计划”，绝不批准写操作。
    choices = {item.get('kind'): item.get('optionId') for item in options
               if isinstance(item, dict) and item.get('kind') in kinds and item.get('optionId')}
    selected = next((choices[kind] for kind in kinds if kind in choices), None)
    if runner.options.permission == 'plan' and selected and 'revise' in str(selected).lower():
        return dict(outcome=dict(outcome='selected', optionId=selected))
    return dict(outcome=dict(outcome='selected', optionId=selected)) if selected else dict(outcome=dict(outcome='cancelled'))


async def _handle_session_update(runner, update, params):
    if update.get('sessionUpdate') == 'config_option_update':
        runner.conn.update_options(update)
        return
    if _feed_update(runner.conn.acc, update, runner._kimi_callbacks):
        runner._kimi_progress()


async def _on_usage_update(runner, usage, update):
    _apply_usage(runner.conn.acc, usage, runner._kimi_callbacks)


async def _on_session_info_update(runner, update):
    # 公共运行时已同步连接标题，这里保留累加器的原生标题回写语义。
    return None


async def run_kimi_acp_turn(
        *, binary, env, preexec, workspace, prompt, model='', effort='', permission='auto',
        resume=None, attachments=None, control=None, acc=None, progress=None, register=None,
        reuse_pool=True, stop_event=None, account_key='', env_sig=None, callbacks=None,
        on_delta=None, on_thinking=None, on_tool=None, on_usage=None, on_session=None,
        on_plan=None, on_notice=None, on_warning=None, on_title=None):
    """执行一轮 Kimi ACP 会话；调用签名与旧适配器保持一致。"""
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
    options = AcpSessionOptions(
        workspace=workspace, resume=resume, model=model, effort=effort, permission=mode,
        initialize_params={'clientCapabilities': {'session': {'notices': {}}}},
        restore_strategy='resume_load_new', fallback_to_request_id=True, set_mode=False,
        config_failure='raise', image_prompt=True, tail_drain_seconds=_TAIL_DRAIN_SECONDS,
        initialized_notification=False,
    )

    async def open_connection():
        return await _KimiConnection.spawn([binary, 'acp'], env, preexec, workspace, mode)

    async def run(conn, borrowed):
        conn.permission = mode
        conn.acc = acc
        conn.config_warnings = []
        runner = getattr(conn, '_kimi_runner', None)
        if runner is None:
            hooks = AcpTurnHooks(
                apply_session_config=_apply_session_config,
                build_prompt_blocks=_build_prompt_blocks,
                handle_permission=_handle_permission,
                handle_session_update=_handle_session_update,
                on_session_info_update=_on_session_info_update,
                on_usage_update=_on_usage_update,
            )
            runner = _KimiSessionRunner(conn, options, hooks)
            conn._kimi_runner = runner
        else:
            # 一条连接只保留一个后台读取循环，后续回合复用会话运行时。
            runner.options = options
        runner._kimi_callbacks = callbacks
        runner._kimi_progress = progress
        if not borrowed:
            await runner.initialize()
        await runner.open_session()
        acc.session_id = runner.session_id
        for warning in conn.config_warnings:
            if not hasattr(acc, 'config_warnings'):
                acc.config_warnings = []
            acc.config_warnings.append(warning)
        _callback(callbacks, 'on_session', acc.session_id)
        if getattr(acc, 'session_title', ''):
            acc.native_title = acc.session_title
            acc.native_title_received = True
            _callback(callbacks, 'on_title', acc.session_title)
        progress()
        rc, error = await runner.run_turn(prompt, attachments, stop_event=stop_event, control=control)
        if error.startswith('ACP 停止原因：'):
            error = 'Kimi ' + error
        return rc, error

    return await _run_pooled(
        pool=_POOL, key=_pool_key(binary, workspace, mode, account_key, env, env_sig),
        open_connection=open_connection, run=run, acc=acc, control=control,
        register=register, reuse_pool=reuse_pool, stop_event=stop_event, env=env,
    )
