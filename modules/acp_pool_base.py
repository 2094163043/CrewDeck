"""Droid / WorkBuddy 共用的 ACP 常驻池与会话辅助实现。

这里只沉淀两者完全一致的协议投影、配置同步、会话 runner 和池化流程；
启动参数、池键材料、权限选择等引擎差异仍由各适配器模块声明。
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
from pathlib import Path
from types import SimpleNamespace

from . import slash_commands
from .acp_runtime import (
    AcpSessionOptions,
    AcpSessionRunner,
    AcpTurnHooks,
    ProtocolError,
    StdioConnection,
    _error_text,
    _run_pooled,
    hash_pool_key,
    prewarm_with_spec,
)
from .attachments import image_paths

_TOOL_ARG_KEYS = (
    'CommandLine', 'command', 'Path', 'AbsolutePath', 'TargetFile',
    'DirectoryPath', 'Query', 'query', 'Url', 'file_path', 'path',
)


def new_acc():
    return SimpleNamespace(
        session_id='', content='', thinking='', tool_events=[], _tool_index={},
        input_tokens=0, cached_tokens=0, output_tokens=0, reasoning_tokens=0,
        context_window=0, agy_context_snapshot=None, agy_context_updated_at=None,
        plan_entries=[], notices=[], config_warnings=[],
    )


def text(value):
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False) if value else ''


def append_thinking(acc, value):
    if hasattr(acc, 'append_thinking'):
        acc.append_thinking(value)
    else:
        acc.thinking = (getattr(acc, 'thinking', '') or '') + value


def archive_content(acc):
    if hasattr(acc, 'archive_content'):
        acc.archive_content()


def upsert_tool(acc, key, title, detail, status, output):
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


def apply_usage(acc, usage, *, source='acp-usage', include_cache_write=False):
    """把 usage_update 投影到上下文快照与 token 字段，绝不伪造费用数据。"""
    if not isinstance(usage, dict):
        return False
    changed = False
    used = usage.get('used')
    size = usage.get('size')
    if used is not None or size is not None:
        if hasattr(acc, 'record_agy_context'):
            changed = bool(acc.record_agy_context(used, size)) or changed
        else:
            if type(size) is int and 0 < size < 2 ** 53:
                changed = getattr(acc, 'context_window', 0) != size or changed
                acc.context_window = size
    token_fields = [
        ('inputTokens', 'input_tokens'), ('outputTokens', 'output_tokens'),
        ('cachedReadTokens', 'cache_read_tokens'), ('thoughtTokens', 'thinking_tokens'),
        ('totalTokens', 'total_tokens'),
    ]
    if include_cache_write:
        token_fields.insert(3, ('cachedWriteTokens', 'cache_write_tokens'))
    tokens = {}
    for source_key, target in token_fields:
        value = usage.get(source_key)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            tokens[target] = value
    if tokens:
        if hasattr(acc, '_agy_usage'):
            acc._agy_usage(tokens, source)
        else:
            for key, value in tokens.items():
                setattr(acc, key, max(getattr(acc, key, 0), value))
        changed = True
    return changed


def config_entries(state):
    entries = state.get('configOptions') if isinstance(state, dict) else None
    if not isinstance(entries, list):
        return {}
    return {item['id']: item for item in entries
            if isinstance(item, dict) and isinstance(item.get('id'), str) and item['id']}


def activity_snapshot(acc):
    """捕获回合内容活动快照，用于识别无任何输出的空 end_turn。"""
    return (
        getattr(acc, 'content', '') or '',
        getattr(acc, 'thinking', '') or '',
        len(getattr(acc, 'tool_events', ()) or ()),
        len(getattr(acc, 'plan_entries', ()) or ()),
        len(getattr(acc, '_archived_parts', ()) or ()),
    )


def option_values(option):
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


def match_model_value(value, model):
    if value == model or value.endswith('/' + model):
        return True
    try:
        parsed = json.loads(value)
    except (ValueError, TypeError):
        return False
    return isinstance(parsed, list) and len(parsed) >= 2 and parsed[-1] == model


def feed_update(acc, update, *, usage_source='acp-usage', include_cache_write=False):
    """把一条 ACP session/update 投影到累加器，返回是否发生变化。"""
    if not isinstance(update, dict):
        return False
    kind = update.get('sessionUpdate')
    if kind in ('agent_message_chunk', 'agent_thought_chunk'):
        block = update.get('content') or {}
        value = block.get('text') if isinstance(block, dict) and block.get('type') == 'text' else None
        if value:
            if kind == 'agent_message_chunk':
                acc.content += value
            else:
                append_thinking(acc, value)
            return True
    elif kind in ('tool_call', 'tool_call_update'):
        key = update.get('toolCallId')
        if not key:
            return False
        index = getattr(acc, '_tool_index', {})
        if key not in index:
            archive_content(acc)
        args = update.get('rawInput') or update.get('args')
        detail = next((args[name] for name in _TOOL_ARG_KEYS
                       if isinstance(args, dict) and args.get(name)), args)
        status = {'pending': 'running', 'in_progress': 'running', 'completed': 'done',
                  'failed': 'error', 'cancelled': 'cancelled'}.get(update.get('status'), '')
        title = update.get('title') or update.get('name') or ''
        upsert_tool(acc, key, title, text(detail),
                    status or ('running' if kind == 'tool_call' else ''),
                    text(update.get('rawOutput') if update.get('rawOutput') is not None
                         else update.get('content')))
        return True
    elif kind in ('usage_update', 'usage'):
        return apply_usage(acc, update, source=usage_source,
                           include_cache_write=include_cache_write)
    elif kind == 'plan':
        entries = update.get('entries')
        entries = entries if isinstance(entries, list) else []
        acc.plan_entries = entries
        acc.plan = entries
        upsert_tool(acc, 'plan', 'update_plan', text(dict(steps=entries)), 'done', '')
        return True
    elif kind == 'notice':
        notice = {key: update.get(key) for key in ('severity', 'title', 'description') if key in update}
        notices = getattr(acc, 'notices', None)
        if notices is None:
            notices = acc.notices = []
        notices.append(notice)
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
            return True
        return False
    return False


def attachment_text(value, attachments, include_images=False):
    for item in attachments or ():
        if include_images or not item.get('is_image'):
            path = '.tailai_uploads/' + item['rel_path']
            if path not in value:
                value += '\n' + path
    return value


def image_blocks(workspace, attachments):
    for path, mime in image_paths(workspace, attachments):
        yield dict(type='image', mimeType=mime, data=base64.b64encode(path.read_bytes()).decode('ascii'))


def binary_identity(binary):
    """池键材料：二进制真实路径 + mtime/size，符号链接或升级都会改变池键。"""
    raw = str(binary or '')
    try:
        real = os.path.realpath(raw)
        stat = os.stat(real)
        return [real, int(stat.st_mtime_ns), int(stat.st_size)]
    except OSError:
        return [os.path.realpath(raw), None, None]


def digest_text(value):
    value = str(value or '')
    return hashlib.sha256(value.encode('utf-8')).hexdigest() if value else ''


def resolve_workspace(workspace):
    try:
        return str(Path(str(workspace)).expanduser().resolve())
    except (OSError, ValueError):
        return str(workspace)


def hash_pool_material(*, binary, workspace, permission, mode_id, account_key,
                       materials=(), thread_id=''):
    """统一生成纯 SHA-256 池键；具体隔离材料及顺序由适配器保留。"""
    mode = 'plan' if permission == 'plan' else 'auto'
    return hash_pool_key(
        binary_identity(binary), resolve_workspace(workspace), mode, mode_id,
        str(account_key or ''), *materials, str(thread_id or ''),
    )


class AcpPoolConnection(StdioConnection):
    """Droid / WorkBuddy 共用的连接状态与模型选择能力。"""

    def __init__(self, proc, permission='auto'):
        super().__init__(proc)
        self.permission = permission
        self.capabilities = {}
        self.session_id = None
        self.session_title = ''
        self.available_commands = []
        self.slash_key = None
        self.config_options = {}
        self.config_warnings = []
        self.runner = None
        self.acc = None

    def update_options(self, state):
        self.config_options.update(config_entries(state))

    def select_model(self, model):
        option = self.config_options.get('model')
        if not isinstance(option, dict):
            return ''
        return next((value for value in option_values(option) if match_model_value(value, model)), '')


class AcpPoolSessionRunner(AcpSessionRunner):
    """复用同一进程时跳过重复 resume，切换会话前按能力关闭旧会话。"""

    async def call(self, method, params=None, *, timeout=40.0):
        if method == 'initialize':
            timeout = min(timeout, 10.0)
        return await super().call(method, params, timeout=timeout)

    async def open_session(self, state=None):
        previous = self.conn.session_id
        if state is None and previous and previous == self.options.resume:
            state = {'sessionId': previous, 'configOptions': list(self.conn.config_options.values())}
        elif state is None:
            if previous:
                caps = self._caps()
                if 'close' in caps:
                    try:
                        await self.call('session/close', {'sessionId': previous})
                    except ProtocolError:
                        pass
                self.conn.session_id = None
                self.session_id = ''
            self.conn.config_options.clear()
        return await super().open_session(state)


class AcpPoolAdapter:
    """把两个适配器相同的会话配置、hooks、运行和预热流程集中为一处。"""

    adapter_id = ''
    display_name = 'ACP'
    handshake_error = RuntimeError
    usage_source = 'acp-usage'
    effort_source = 'acp'
    plan_mode_id = 'plan'
    auto_mode_id = 'default'
    include_cache_write_tokens = False
    # 默认不拒绝空回合，仅 WorkBuddy 等需要防止坏连接回池的适配器显式开启。
    reject_empty_borrowed_turn = False
    effort_aliases = {}

    def __init__(self, pool, connection_cls, runner_cls):
        self.pool = pool
        self.connection_cls = connection_cls
        self.runner_cls = runner_cls

    def session_options(self, workspace, resume, model, effort, permission, tail_drain_seconds):
        return AcpSessionOptions(
            workspace=str(workspace), resume=str(resume or ''), model=str(model or ''),
            effort=str(effort or ''), permission=permission,
            restore_strategy='resume_load_new', fallback_to_request_id=True,
            require_resume_id=False, set_mode=False, config_failure='raise',
            image_prompt=True, tail_drain_seconds=tail_drain_seconds,
            initialized_notification=False,
        )

    async def set_mode(self, runner, mode_id):
        await runner.set_mode(mode_id)

    def select_permission(self, runner, options):
        choices = {item.get('kind'): item['optionId'] for item in options}
        kinds = ('reject_once', 'reject_always') if runner.options.permission == 'plan' \
            else ('allow_once', 'allow_always')
        selected = next((choices[kind] for kind in kinds if kind in choices), None)
        return dict(outcome=dict(outcome='selected', optionId=selected)) if selected \
            else dict(outcome=dict(outcome='cancelled'))

    def warn_config(self, acc, message):
        logging.warning('%s ACP %s', self.display_name, message)
        warnings = getattr(acc, 'config_warnings', None)
        if isinstance(warnings, list):
            warnings.append(message)

    async def apply_config(self, runner, acc):
        """每轮同步权限模式、模型与思考档位；plan 模式失败必须中止。"""
        mode_id = self.plan_mode_id if runner.options.permission == 'plan' else self.auto_mode_id
        # plan 必须显式进入只读模式；失败由调用方回退到安全 one-shot。
        await self.set_mode(runner, mode_id)
        model = runner.options.model
        if model:
            value = runner.conn.select_model(model)
            try:
                if value:
                    await runner.set_config_option('model', value)
                else:
                    await runner.set_model(model)
            except ProtocolError as exc:
                if value:
                    try:
                        await runner.set_model(model)
                    except ProtocolError as fallback_exc:
                        self.warn_config(acc, f'模型 {model!r} 未生效：{_error_text(fallback_exc)}')
                else:
                    self.warn_config(acc, f'模型 {model!r} 未生效：{_error_text(exc)}')
        effort = runner.options.effort
        if effort:
            option = next((item for item in runner.conn.config_options.values()
                           if item.get('category') in ('thought_level', 'thoughtLevel')
                           or item.get('id') in ('reasoning_effort', 'thought_level', 'thinking')), None)
            if option is None:
                self.warn_config(acc, f'思考档位 {effort!r} 未生效：当前模型无对应配置项')
            else:
                values = option_values(option)
                requested = str(effort).strip().lower()
                value = requested if requested in values else self.effort_aliases.get(requested, '')
                if value not in values:
                    value = ''
                if not value:
                    self.warn_config(acc, f'思考档位 {effort!r} 未生效：候选值 {values!r}')
                else:
                    try:
                        state = await runner.set_config_option(option['id'], value)
                        current = next((item.get('currentValue') for item in state.get('configOptions') or []
                                        if isinstance(item, dict) and item.get('id') == option['id']), value)
                        if hasattr(acc, 'record_effective_effort'):
                            acc.record_effective_effort(str(current or ''), requested=requested,
                                                        source=self.effort_source)
                    except ProtocolError as exc:
                        self.warn_config(acc, f'思考档位 {effort!r} 未生效：{_error_text(exc)}')

    def sync_available_commands(self, conn):
        if conn.slash_key is not None:
            slash_commands.record_upstream(conn.slash_key, list(conn.available_commands or ()))

    def hooks(self, acc, progress):
        async def initialize_result(runner, result):
            runner.conn.capabilities = runner.capabilities

        async def apply_session_config(runner, state):
            await self.apply_config(runner, acc)

        async def build_prompt_blocks(runner, value, workspace, attachments):
            image = bool((runner.capabilities.get('promptCapabilities') or {}).get('image'))
            blocks = [dict(type='text', text=attachment_text(
                value, attachments, include_images=not image))]
            if image:
                blocks.extend(image_blocks(workspace, attachments))
            return blocks

        async def handle_permission(runner, params, frame):
            options = [item for item in params.get('options') or ()
                       if isinstance(item, dict) and item.get('optionId')]
            return self.select_permission(runner, options)

        async def handle_session_update(runner, update, params):
            kind = update.get('sessionUpdate')
            if kind == 'config_option_update':
                runner.conn.update_options(update)
                return
            if kind == 'available_commands_update':
                await AcpSessionRunner.handle_session_update(runner, update, params)
                return
            if feed_update(acc, update, usage_source=self.usage_source,
                           include_cache_write=self.include_cache_write_tokens):
                progress()

        async def on_available_commands(runner, values, update):
            runner.conn.available_commands = list(values)
            self.sync_available_commands(runner.conn)

        async def on_usage_update(runner, usage, update):
            if apply_usage(acc, usage, source=self.usage_source,
                           include_cache_write=self.include_cache_write_tokens):
                progress()

        async def on_steer_handoff(runner, item, old_key, new_key, prompt_result):
            # WorkBuddy 一旦发生 steer 移交，后台 IdleQueueDrain 可能继续占用旧连接。
            if self.reject_empty_borrowed_turn:
                runner.conn._steer_used = True

        return AcpTurnHooks(
            on_initialize_result=initialize_result,
            apply_session_config=apply_session_config,
            build_prompt_blocks=build_prompt_blocks,
            handle_permission=handle_permission,
            handle_session_update=handle_session_update,
            on_available_commands=on_available_commands,
            on_usage_update=on_usage_update,
            on_steer_handoff=on_steer_handoff,
        )

    def configure_connection(self, conn, env, workspace):
        conn.slash_key = (self.adapter_id, self.adapter_id, str(env.get('HOME') or ''), workspace)

    def new_runner(self, conn, options, acc, progress):
        runner = self.runner_cls(conn, options, self.hooks(acc, progress))
        conn.runner = runner
        return runner

    async def spawn_connection(self, argv, env, preexec, workspace, mode):
        try:
            conn = await self.connection_cls.spawn(argv, env, preexec, workspace, mode)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            raise self.handshake_error(_error_text(exc)) from exc
        self.configure_connection(conn, env, workspace)
        return conn

    async def run(self, *, argv, key, env, preexec, workspace, prompt, model='', effort='',
                  permission='auto', resume=None, attachments=None, control=None, acc=None,
                  progress=None, register=None, reuse_pool=True, stop_event=None,
                  tail_drain_seconds):
        mode = 'plan' if permission == 'plan' else 'auto'
        env = env or {}
        progress = progress or (lambda: None)
        register = register or (lambda proc: None)
        acc = acc if acc is not None else new_acc()

        async def open_connection():
            return await self.spawn_connection(argv, env, preexec, workspace, mode)

        async def run_turn(conn, borrowed):
            conn.permission = mode
            conn.acc = acc
            runner = conn.runner
            options = self.session_options(workspace, resume, model, effort, mode, tail_drain_seconds)
            if runner is None:
                runner = self.new_runner(conn, options, acc, progress)
            else:
                runner.options = options
                runner.hooks = self.hooks(acc, progress)
            try:
                if not borrowed:
                    await runner.initialize()
                await runner.open_session()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                conn.reusable = False
                raise self.handshake_error(_error_text(exc)) from exc
            acc.session_id = runner.session_id or ''
            progress()
            conn._steer_used = False
            before = activity_snapshot(acc)
            rc, error = await runner.run_turn(
                prompt, attachments, stop_event=stop_event, control=control)
            if self.reject_empty_borrowed_turn:
                if getattr(conn, '_steer_used', False):
                    # 本轮发生过 steer 尝试或移交：直接销毁连接，不重试也不回池。
                    conn.reusable = False
                    return rc, error
                stopped = bool(stop_event is not None and stop_event.is_set())
                empty = (rc == 0 and not stopped and activity_snapshot(acc) == before
                         and getattr(runner, '_failure', None) is None)
                if empty:
                    conn.reusable = False
                    if borrowed:
                        # 复用连接返回空回合：抛协议错误让 _run_pooled 换新连接重试一次。
                        raise ProtocolError('复用连接返回空回合，已销毁并换新连接重试')
            return rc, error

        return await _run_pooled(
            pool=self.pool, key=key, open_connection=open_connection, run=run_turn, acc=acc,
            control=control, register=register, reuse_pool=reuse_pool, stop_event=stop_event,
            env=env,
        )

    async def prewarm(self, *, argv, key, env, preexec, workspace, permission='auto',
                      tail_drain_seconds):
        mode = 'plan' if permission == 'plan' else 'auto'
        env = env or {}

        async def spawn_and_init():
            conn = None
            try:
                # 预热失败统一由 prewarm_with_spec 收敛为 failed，不改变公开异常语义。
                conn = await self.connection_cls.spawn(argv, env, preexec, workspace, mode)
                self.configure_connection(conn, env, workspace)
                runner = self.new_runner(
                    conn, self.session_options(workspace, '', '', '', mode, tail_drain_seconds),
                    new_acc(), lambda: None)
                await runner.initialize()
                return conn
            except BaseException:
                # 握手完成前连接尚未交接给协调器，由创建方负责关闭半初始化资源。
                if conn is not None:
                    try:
                        await conn.aclose()
                    except Exception:
                        pass
                raise

        return await prewarm_with_spec(pool=self.pool, key=key, spawn_and_init_fn=spawn_and_init)
