"""WorkBuddy（codebuddy --acp）常驻适配器。

传输、连接池、握手与回合循环复用 acp_runtime / acp_pool_base；本模块只保留
WorkBuddy 协议差异：`codebuddy --acp` 启动参数、权限模式映射、模型/思考档位、
`session/request_permission` 的 plan 拒写以及 S4 哈希池键。
"""
from __future__ import annotations

from pathlib import Path

from . import config as hub_config
from .acp_pool_base import (
    AcpPoolAdapter,
    AcpPoolConnection,
    AcpPoolSessionRunner,
    AcpSessionOptions,
    AcpSessionRunner,
    AcpTurnHooks,
    append_thinking as _append_thinking,
    apply_usage,
    archive_content as _archive_content,
    attachment_text as _attachment_text,
    binary_identity as _binary_identity,
    config_entries as _config_entries,
    digest_text as _digest_text,
    feed_update,
    image_blocks as _image_blocks,
    match_model_value as _match_model_value,
    new_acc as _new_acc,
    option_values as _option_values,
    text as _text,
    upsert_tool as _upsert_tool,
)
from .acp_runtime import (
    IdlePool as _IdlePool,
    PoolAdapterSpec,
    ProtocolError as _ProtocolError,
    SetupFailed as _SetupFailed,
    StdioConnection as _StdioConnection,
    _IO_ERRORS,
    _error_text,
    _run_pooled,
    _run_with_stop,
    hash_pool_key,
    is_pool_draining,
    register_pool_adapter,
)

_POOL_MAX_IDLE = 3
_POOL_IDLE_SECONDS = hub_config.CLI_POOL_IDLE_SECONDS
_TAIL_DRAIN_SECONDS = 1.0
_PLAN_MODE_ID = 'plan'
_AUTO_MODE_ID = 'bypassPermissions'
# S4：所有可能改变 WorkBuddy/Claude 进程账号、配置、出口或密钥的环境变量都参与池键哈希。
_POOL_ENV_KEYS = (
    'HOME',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    'TAILAI_ENGINE_ACCOUNTS', 'TAILAI_DEFAULT_SUBAGENT_ACCOUNT', 'TAILAI_GATEWAY_REV',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    'CODEBUDDY_CONFIG_DIR', 'WORKBUDDY_CONFIG_DIR', 'CODEBUDDY_HOME', 'WORKBUDDY_HOME',
    'CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_IS_SANDBOX',
    'CODEBUDDY_ACP_SERVER_BIN', 'CODEBUDDY_GATEWAY_BASE_PATH',
    'TAILAI_GATEWAY_API_KEY',
)
_FORBIDDEN_PLAN_ARGS = (
    '-y', '--dangerously-skip-permissions', '--auto',
)
_TOOL_ARG_KEYS = (
    'CommandLine', 'command', 'Path', 'AbsolutePath', 'TargetFile',
    'DirectoryPath', 'Query', 'query', 'Url', 'file_path', 'path',
)


class WorkBuddyAcpHandshakeError(Exception):
    """WorkBuddy ACP 握手/会话绑定失败，调用方应回退到一次性 codebuddy CLI。"""


def _apply_usage(acc, usage):
    return apply_usage(acc, usage, source=_ADAPTER.usage_source,
                       include_cache_write=_ADAPTER.include_cache_write_tokens)


def _feed_update(acc, update):
    return feed_update(acc, update, usage_source=_ADAPTER.usage_source,
                       include_cache_write=_ADAPTER.include_cache_write_tokens)


def _pool_key(binary, workspace, permission='auto', account_key='', env=None,
              thread_id='', site='', argv=None, **aliases):
    """S4：把全部运行隔离字段归一化后生成纯 SHA-256 哈希，绝不保留原文。"""
    if isinstance(account_key, dict) and env is None:
        env, account_key = account_key, ''
    if env is None and isinstance(aliases.get('env'), dict):
        env = aliases['env']
    account_key = account_key or aliases.get('account') or aliases.get('account_id') or ''
    if not thread_id:
        thread_id = aliases.get('thread') or aliases.get('thread_id') or ''
    if not site:
        site = aliases.get('site_name') or aliases.get('workbuddy_site') or ''
    env = env or {}
    mode = 'plan' if permission == 'plan' else 'auto'
    mode_id = _PLAN_MODE_ID if mode == 'plan' else _AUTO_MODE_ID
    try:
        resolved_workspace = str(Path(str(workspace)).expanduser().resolve())
    except (OSError, ValueError):
        resolved_workspace = str(workspace)
    env_digest = hash_pool_key({key: env.get(key) for key in _POOL_ENV_KEYS})
    argv_digest = hash_pool_key([str(item) for item in (argv or ())])
    return hash_pool_key(
        _binary_identity(binary), resolved_workspace, mode, mode_id,
        str(account_key or ''), str(site or ''), env_digest, argv_digest, str(thread_id or ''),
    )


def _build_argv(binary, workspace, mode='auto'):
    """WorkBuddy ACP 启动参数；plan 模式永不携带任何跳过权限的参数。"""
    argv = [str(binary), '--acp']
    if mode == 'plan':
        argv.extend(['--permission-mode', 'plan'])
    else:
        # 非 plan 显式跳过权限确认，避免 Bash 等工具反复弹出 Approval required。
        argv.extend(['--permission-mode', 'bypassPermissions'])
    for index, item in enumerate(argv):
        if item in _FORBIDDEN_PLAN_ARGS:
            raise WorkBuddyAcpHandshakeError(f'禁止的权限参数：{item}')
        # 仅在 plan 模式禁止 bypassPermissions，防止只读保护被绕过。
        if (mode == 'plan' and item == '--permission-mode'
                and index + 1 < len(argv) and argv[index + 1] == 'bypassPermissions'):
            raise WorkBuddyAcpHandshakeError('plan 模式禁止 --permission-mode bypassPermissions')
    return argv


def _warn_config(acc, message):
    _ADAPTER.warn_config(acc, message)


class _WorkBuddyConnection(AcpPoolConnection):
    """保留 WorkBuddy 连接状态；传输、JSON-RPC 与进程回收由公共运行时负责。"""


class _WorkBuddySessionRunner(AcpPoolSessionRunner):
    """复用同一进程时跳过重复 resume，切换会话前按能力关闭旧会话。"""


_POOL = _IdlePool(_POOL_MAX_IDLE, _POOL_IDLE_SECONDS)


async def close_workbuddy_pool():
    """关闭当前事件循环中的空闲 WorkBuddy ACP 连接。"""
    await _POOL.close()


def _session_options(workspace, resume, model, effort, permission):
    return _ADAPTER.session_options(workspace, resume, model, effort, permission, _TAIL_DRAIN_SECONDS)


async def _set_mode(runner, mode_id):
    """WorkBuddy 优先用 mode 配置项落位，缺失时回退 session/set_mode。"""
    await _ADAPTER.set_mode(runner, mode_id)


async def _apply_workbuddy_config(runner, acc):
    await _ADAPTER.apply_config(runner, acc)


def _sync_available_commands(conn):
    _ADAPTER.sync_available_commands(conn)


def _workbuddy_hooks(acc, progress, slash_key):
    return _ADAPTER.hooks(acc, progress)


class _WorkBuddyAdapter(AcpPoolAdapter):
    adapter_id = 'workbuddy'
    display_name = 'WorkBuddy'
    handshake_error = WorkBuddyAcpHandshakeError
    usage_source = 'workbuddy-usage'
    effort_source = 'workbuddy-acp'
    plan_mode_id = _PLAN_MODE_ID
    auto_mode_id = _AUTO_MODE_ID
    include_cache_write_tokens = True
    # 复用连接出现无内容空回合或发生过 steer 时不得回池，避免后台队列污染连接池。
    reject_empty_borrowed_turn = True
    effort_aliases = {
        'off': 'disabled', 'none': 'disabled', 'disabled': 'disabled',
        'auto': 'enabled', 'default': 'enabled', 'enabled': 'enabled',
    }

    async def set_mode(self, runner, mode_id):
        option = runner.conn.config_options.get('mode')
        if isinstance(option, dict):
            values = _option_values(option)
            if mode_id in values:
                await runner.set_config_option('mode', mode_id)
            elif mode_id == 'bypassPermissions':
                # 旧夹具或特殊账号未暴露 bypassPermissions 时直接跳过，
                # 避免回退成 default 把启动参数 --permission-mode bypassPermissions 冲掉。
                return
            else:
                # plan 缺失候选值时仍按原逻辑调用，触发失败并回退到安全 one-shot。
                await runner.set_config_option('mode', mode_id)
        else:
            await runner.set_mode(mode_id)

    def select_permission(self, runner, options):
        if runner.options.permission != 'plan':
            return super().select_permission(runner, options)
        # plan 优先纯 reject，避免选择退出计划或仍可能放行的选项。
        rejects = [item for item in options if item.get('kind') in ('reject_once', 'reject_always')]
        pure = [item for item in rejects
                if 'exit' not in str(item.get('optionId') or '').lower()
                and 'plan' not in str(item.get('optionId') or '').lower()]
        selected = next((item['optionId'] for item in pure), None) or next(
            (item['optionId'] for item in rejects), None)
        return dict(outcome=dict(outcome='selected', optionId=selected)) if selected \
            else dict(outcome=dict(outcome='cancelled'))


_ADAPTER = _WorkBuddyAdapter(_POOL, _WorkBuddyConnection, _WorkBuddySessionRunner)


async def run_workbuddy_acp_server(*, binary, env, preexec, workspace, prompt, model='', effort='',
                                   permission='auto', resume=None, attachments=None, control=None,
                                   acc=None, progress=None, register=None, reuse_pool=True,
                                   stop_event=None, account_key='', site='', thread_id=None,
                                   system_rules=''):
    """执行一轮 WorkBuddy ACP 会话，支持恢复和同对话进程复用。"""
    mode = 'plan' if permission == 'plan' else 'auto'
    env = env or {}
    workspace = str(workspace)
    resume = str(resume or '')
    thread_id = str(thread_id if thread_id is not None else env.get('TAILAI_THREAD_ID') or '')
    acc = acc if acc is not None else _new_acc()
    if site in ('China', 'International') and hasattr(acc, 'workbuddy_site'):
        acc.workbuddy_site = site
    argv = _build_argv(binary, workspace, mode)
    key = _pool_key(binary, workspace, mode, account_key, env,
                    thread_id=thread_id, site=site, argv=argv)
    return await _ADAPTER.run(
        argv=argv, key=key, env=env, preexec=preexec, workspace=workspace, prompt=prompt,
        model=model, effort=effort, permission=permission, resume=resume, attachments=attachments,
        control=control, acc=acc, progress=progress, register=register, reuse_pool=reuse_pool,
        stop_event=stop_event, tail_drain_seconds=_TAIL_DRAIN_SECONDS)


async def prewarm_workbuddy_acp_server(*, binary, env, preexec, workspace, permission='auto',
                                       account_key='', site='', thread_id=None,
                                       system_rules='') -> dict:
    """S3：按真实运行完全一致的池键预热 WorkBuddy 常驻连接。"""
    mode = 'plan' if permission == 'plan' else 'auto'
    env = env or {}
    workspace = str(workspace)
    thread_id = str(thread_id if thread_id is not None else env.get('TAILAI_THREAD_ID') or '')
    if is_pool_draining():
        return {'ok': True, 'prewarmed': False, 'reason': 'draining'}
    argv = _build_argv(binary, workspace, mode)
    key = _pool_key(binary, workspace, mode, account_key, env,
                    thread_id=thread_id, site=site, argv=argv)
    return await _ADAPTER.prewarm(
        argv=argv, key=key, env=env, preexec=preexec, workspace=workspace,
        permission=permission, tail_drain_seconds=_TAIL_DRAIN_SECONDS)


register_pool_adapter(PoolAdapterSpec(
    adapter_id='workbuddy', engines=('workbuddy',), run_fn=run_workbuddy_acp_server,
    prewarm_fn=prewarm_workbuddy_acp_server, close_fn=close_workbuddy_pool, supports_pool=True,
))
