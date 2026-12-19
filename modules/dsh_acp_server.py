"""DeepSeek Harness（dsh）ACP 适配器与凭据探测薄壳。"""
import base64
import hashlib
import json
import os
import re
from pathlib import Path
from types import SimpleNamespace

from . import slash_commands
from . import config as hub_config
from .acp_runtime import (
    AcpSessionOptions,
    AcpSessionRunner,
    AcpTurnHooks,
    IdlePool as _IdlePool,
    PoolAdapterSpec,
    PoolCapacityError,
    PoolDrainingError,
    ProtocolError as _ProtocolError,
    SetupFailed as _SetupFailed,
    StdioConnection,
    StdioConnection as _StdioConnection,
    _IO_ERRORS,
    _error_text,
    _run_pooled,
    _run_with_stop,
    hash_pool_key,
    is_pool_draining,
    prewarm_with_spec,
    register_pool_adapter,
)
from .attachments import image_paths

_POOL_MAX_IDLE = 3
_POOL_IDLE_SECONDS = hub_config.CLI_POOL_IDLE_SECONDS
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


def _pool_key(binary, workspace, permission, env, keys):
    # S4：代理地址可能含凭据，池中只保存 SHA-256 哈希。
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
    """返回与 CrewDeck 引擎状态卡一致的 DeepSeek Harness 状态。"""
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


class _DshConnection(StdioConnection):
    """仅保留 DSH 连接状态；传输、JSON-RPC 与进程回收均由公共运行时负责。"""

    def __init__(self, proc, permission):
        super().__init__(proc)
        self.permission = permission
        self.capabilities = {}
        self.session_id = None
        self.available_commands: list[dict] = []
        self.slash_key = None
        self.config_options = {}
        self.runner = None

    def update_options(self, state):
        self.config_options.update(_config_entries(state))

    def select_model(self, model):
        """在配置项候选中找到与请求模型对应的服务端值。"""
        option = self.config_options.get('model')
        if not isinstance(option, dict):
            return ''
        return next((value for value in _option_values(option) if _match_model_value(value, model)), '')


_POOL = _IdlePool(_POOL_MAX_IDLE, _POOL_IDLE_SECONDS)


async def close_dsh_pool():
    """关闭当前事件循环中的空闲 ACP 连接。"""
    await _POOL.close()


async def _apply_dsh_config(runner, state=None):
    """同步 DSH 的分组模型候选与 reasoning_effort 配置。"""
    conn = runner.conn
    model = runner.options.model
    if model:
        value = conn.select_model(model)
        if value:
            state = await runner.set_config_option('model', value)
            conn.update_options(state)
    effort = runner.options.effort
    if effort and 'reasoning_effort' in conn.config_options:
        state = await runner.set_config_option('reasoning_effort', effort)
        conn.update_options(state)


def _sync_available_commands(runner):
    """把连接当前持有的上游命令同步到斜杠命令缓存。"""
    conn = runner.conn
    if conn.slash_key is not None:
        slash_commands.record_upstream(conn.slash_key, conn.available_commands)


def _dsh_hooks(acc, progress, slash_key):
    """把 DSH 专属投影、命令同步和配置策略交给公共会话运行时。"""
    async def initialize_result(runner, result):
        runner.conn.capabilities = runner.capabilities

    async def apply_session_config(runner, state):
        await _apply_dsh_config(runner, state)

    async def build_prompt_blocks(runner, text, workspace, attachments):
        image = bool((runner.capabilities.get('promptCapabilities') or {}).get('image'))
        blocks = [dict(type='text', text=_attachment_text(text, attachments, include_images=not image))]
        if image:
            blocks.extend(_image_blocks(workspace, attachments))
        return blocks

    async def handle_elicitation(runner, params, frame):
        # DSH 未声明 elicitation 能力，保持原先“不支持此交互请求”的应答。
        return None

    async def handle_session_update(runner, update, params):
        kind = update.get('sessionUpdate')
        if kind == 'config_option_update':
            runner.conn.update_options(update)
        elif kind == 'available_commands_update':
            # 自定义投影不能吞掉命令更新；委托公共处理器以触发同步钩子。
            await AcpSessionRunner.handle_session_update(runner, update, params)
        elif _feed_update(acc, update):
            progress()

    async def on_available_commands(runner, values, update):
        runner.conn.available_commands = list(values)
        _sync_available_commands(runner)

    async def on_usage_update(runner, usage, update):
        _apply_usage(acc, usage)

    return AcpTurnHooks(
        on_initialize_result=initialize_result,
        apply_session_config=apply_session_config,
        build_prompt_blocks=build_prompt_blocks,
        handle_elicitation=handle_elicitation,
        handle_session_update=handle_session_update,
        on_available_commands=on_available_commands,
        on_usage_update=on_usage_update,
    )


def _session_options(workspace, resume, model, effort, permission):
    # DSH 通过环境变量表达权限，不发送 session/set_mode，也不发送 initialized 通知。
    return AcpSessionOptions(
        workspace=workspace, resume=resume, model=model, effort=effort,
        permission=permission, restore_strategy='resume_new', set_mode=False,
        initialized_notification=False,
    )


async def _bind_runner(runner):
    """恢复或新建会话；同一目标已激活时沿用，旧会话按能力主动关闭。"""
    conn = runner.conn
    resume = runner.options.resume
    if resume and runner.session_id == resume:
        await _apply_dsh_config(runner, {'sessionId': resume})
        _sync_available_commands(runner)
        return
    caps = conn.capabilities.get('sessionCapabilities') or {}
    if conn.session_id and 'close' in caps:
        try:
            await runner.call('session/close', {'sessionId': conn.session_id})
        except _ProtocolError:
            pass
    conn.session_id = None
    # 绑定新会话时清掉旧会话标识，允许先于回执到达的命令更新通过公共运行时过滤。
    runner.session_id = ''
    conn.config_options.clear()
    await runner.open_session()
    _sync_available_commands(runner)


async def _run_prompt(conn, workspace, prompt, attachments, acc, progress):
    """保留旧内部入口，实际回合调度复用公共 ACP 运行时。"""
    options = _session_options(workspace, '', '', '', conn.permission)
    runner = AcpSessionRunner(conn, options, _dsh_hooks(acc, progress, conn.slash_key))
    return await runner.run_turn(prompt, attachments)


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
        runner = conn.runner
        if runner is None:
            runner = AcpSessionRunner(
                conn, _session_options(workspace, resume, model, effort, mode),
                _dsh_hooks(acc, progress, conn.slash_key))
            conn.runner = runner
        else:
            runner.options = _session_options(workspace, resume, model, effort, mode)
            runner.hooks = _dsh_hooks(acc, progress, conn.slash_key)
        if not borrowed:
            await runner.initialize()
        await _bind_runner(runner)
        acc.session_id = runner.session_id or ''
        progress()
        return await runner.run_turn(prompt, attachments, control=control)

    # mode 已隔离只读与写模式连接，沙箱变量无需参与池 key，同模式连接仍可复用。
    return await _run_pooled(pool=_POOL, key=_pool_key(binary, workspace, mode, env, _POOL_ENV_KEYS),
                             open_connection=open_connection, run=run, acc=acc, control=control,
                             register=register, reuse_pool=reuse_pool, stop_event=stop_event, env=env)


async def prewarm_dsh_acp_server(*, binary, env, preexec, workspace, permission='auto') -> dict:
    """S3：按真实运行完全一致的池键预热 DeepSeek Harness 常驻连接。"""
    mode = 'plan' if permission == 'plan' else 'auto'
    env = env or {}
    spawn_env = dict(env)
    if mode == 'plan':
        spawn_env['DSH_PERMISSION_MODE'] = 'read-only'
    elif spawn_env.get('DSH_PERMISSION_MODE') == 'read-only':
        spawn_env.pop('DSH_PERMISSION_MODE', None)
    workspace = str(workspace)
    key = _pool_key(binary, workspace, mode, env, _POOL_ENV_KEYS)

    async def spawn_and_init():
        conn = None
        try:
            conn = await _DshConnection.spawn(
                [binary, '--profile', 'acp'], spawn_env, preexec, workspace, mode)
            conn.slash_key = ('deepseek', 'deepseek', str(env.get('HOME') or ''), workspace)
            runner = AcpSessionRunner(
                conn, _session_options(workspace, '', '', '', mode),
                _dsh_hooks(_new_acc(), lambda: None, conn.slash_key))
            conn.runner = runner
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

    return await prewarm_with_spec(pool=_POOL, key=key, spawn_and_init_fn=spawn_and_init)


register_pool_adapter(PoolAdapterSpec(
    adapter_id='dsh-acp', engines=('deepseek',), run_fn=run_dsh_acp_server,
    prewarm_fn=prewarm_dsh_acp_server, close_fn=close_dsh_pool, supports_pool=True,
))
