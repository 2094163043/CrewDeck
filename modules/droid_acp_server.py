"""Factory Droid ACP 常驻适配器。

传输、连接池、握手与回合循环复用 acp_runtime / acp_pool_base；本模块只保留
Droid 协议差异：`droid acp` 启动参数、`session/set_mode` 权限映射、模型/思考
档位配置、`session/request_permission` 的 plan 拒写以及 S4 哈希池键。
"""
from __future__ import annotations

import hashlib
import json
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
_PLAN_MODE_ID = 'spec'
_AUTO_MODE_ID = 'auto-high'
# S4：所有可能改变 Droid 进程账号/配置/出口的环境变量都参与池键哈希。
_POOL_ENV_KEYS = (
    'HOME',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
    'FACTORY_HOME_OVERRIDE', 'FACTORY_SESSIONS_HOME', 'FACTORY_PROFILE_DIR',
    'FACTORY_MACHINE_HOME', 'FACTORY_RUNTIME_SETTINGS_PATH',
    'FACTORY_MANAGED_SETTINGS_CACHE', 'FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH',
    'FACTORY_KEYTAR_PATH', 'FACTORY_DISABLE_DYNAMIC_CONFIG',
    'FACTORY_REQUIRE_FOLDER_TRUST', 'DROID_PROFILE', 'DROID_ROOT',
    'TAILAI_ENGINE_ACCOUNTS', 'TAILAI_DEFAULT_SUBAGENT_ACCOUNT', 'TAILAI_GATEWAY_REV',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
)
_TOOL_ARG_KEYS = (
    'CommandLine', 'command', 'Path', 'AbsolutePath', 'TargetFile',
    'DirectoryPath', 'Query', 'query', 'Url', 'file_path', 'path',
)


class DroidAcpHandshakeError(Exception):
    """Droid ACP 握手/会话绑定失败，调用方应回退到一次性 droid exec。"""


def _apply_usage(acc, usage):
    return apply_usage(acc, usage, source=_ADAPTER.usage_source,
                       include_cache_write=_ADAPTER.include_cache_write_tokens)


def _feed_update(acc, update):
    return feed_update(acc, update, usage_source=_ADAPTER.usage_source,
                       include_cache_write=_ADAPTER.include_cache_write_tokens)


def _factory_dir(env):
    override = str((env or {}).get('FACTORY_HOME_OVERRIDE') or '').strip()
    if override:
        return Path(override).expanduser() / '.factory'
    home = str((env or {}).get('HOME') or '').strip() or str(Path.home())
    return Path(home).expanduser() / '.factory'


def _folder_trust_state(workspace, env):
    """只读解析 ~/.factory/settings.json 的 folder-trust 状态，供池键哈希。"""
    factory_dir = _factory_dir(env)
    trusted_paths = []
    require = None
    try:
        raw = (factory_dir / 'settings.json').read_text(encoding='utf-8')
        data = json.loads(raw)
        if isinstance(data, dict):
            folders = data.get('trustedFolders')
            if isinstance(folders, dict):
                for folder in folders:
                    try:
                        trusted_paths.append(str(Path(str(folder)).expanduser().resolve()))
                    except (OSError, ValueError):
                        trusted_paths.append(str(folder))
            require = data.get('requireFolderTrust')
    except (OSError, ValueError, UnicodeError):
        pass
    try:
        resolved = str(Path(str(workspace)).expanduser().resolve())
    except (OSError, ValueError):
        resolved = str(workspace)
    env_require = str((env or {}).get('FACTORY_REQUIRE_FOLDER_TRUST') or '').strip()
    return {
        'trustedFolders': sorted(set(trusted_paths)),
        'requireFolderTrust': require,
        'envRequireFolderTrust': env_require,
        'workspaceTrusted': resolved in set(trusted_paths),
    }


def _pool_key(binary, workspace, permission='auto', account_key='', env=None,
              settings_path='', append_system_prompt='', thread_id='', **aliases):
    """S4：把全部运行隔离字段归一化后生成纯 SHA-256 哈希，绝不保留原文。"""
    if isinstance(account_key, dict) and env is None:
        env, account_key = account_key, ''
    if env is None and isinstance(aliases.get('env'), dict):
        env = aliases['env']
    account_key = account_key or aliases.get('account') or aliases.get('account_id') or ''
    if not settings_path:
        settings_path = aliases.get('settings') or aliases.get('settings_path') or ''
    if not append_system_prompt:
        append_system_prompt = (aliases.get('append_prompt') or aliases.get('system_rules') or '')
    if not thread_id:
        thread_id = aliases.get('thread') or aliases.get('thread_id') or ''
    env = env or {}
    mode = 'plan' if permission == 'plan' else 'auto'
    mode_id = _PLAN_MODE_ID if mode == 'plan' else _AUTO_MODE_ID
    try:
        resolved_workspace = str(Path(str(workspace)).expanduser().resolve())
    except (OSError, ValueError):
        resolved_workspace = str(workspace)
    env_digest = hash_pool_key({key: env.get(key) for key in _POOL_ENV_KEYS})
    settings_digest = ''
    if settings_path:
        try:
            content = Path(str(settings_path)).expanduser().read_bytes()
        except OSError:
            content = b''
        settings_digest = hashlib.sha256(str(settings_path).encode('utf-8') + b'\0' + content).hexdigest()
    prompt_digest = _digest_text(append_system_prompt)
    trust_digest = hash_pool_key(_folder_trust_state(resolved_workspace, env))
    return hash_pool_key(
        _binary_identity(binary), resolved_workspace, mode, mode_id, str(account_key or ''),
        env_digest, settings_digest, prompt_digest, trust_digest, str(thread_id or ''),
    )


def _build_argv(binary, workspace, settings_path='', append_system_prompt='', mode='auto'):
    """Droid ACP 启动参数；plan 模式永不携带任何跳过权限的参数。"""
    argv = [str(binary), 'acp', '--cwd', str(workspace)]
    if settings_path:
        argv.extend(['--settings', str(settings_path)])
    if append_system_prompt:
        argv.extend(['--append-system-prompt', str(append_system_prompt)])
    if mode == 'plan' and '--skip-permissions-unsafe' in argv:
        raise DroidAcpHandshakeError('plan 模式禁止 --skip-permissions-unsafe')
    return argv


def _warn_config(acc, message):
    _ADAPTER.warn_config(acc, message)


class _DroidConnection(AcpPoolConnection):
    """保留 Droid 连接状态；传输、JSON-RPC 与进程回收由公共运行时负责。"""


class _DroidSessionRunner(AcpPoolSessionRunner):
    """复用同一进程时跳过重复 resume，切换会话前按能力关闭旧会话。"""


_POOL = _IdlePool(_POOL_MAX_IDLE, _POOL_IDLE_SECONDS)


async def close_droid_pool():
    """关闭当前事件循环中的空闲 Droid ACP 连接。"""
    await _POOL.close()


def _session_options(workspace, resume, model, effort, permission):
    return _ADAPTER.session_options(workspace, resume, model, effort, permission, _TAIL_DRAIN_SECONDS)


async def _apply_droid_config(runner, acc):
    await _ADAPTER.apply_config(runner, acc)


def _sync_available_commands(conn):
    _ADAPTER.sync_available_commands(conn)


def _droid_hooks(acc, progress, slash_key):
    return _ADAPTER.hooks(acc, progress)


class _DroidAdapter(AcpPoolAdapter):
    adapter_id = 'droid'
    display_name = 'Droid'
    handshake_error = DroidAcpHandshakeError
    usage_source = 'droid-usage'
    effort_source = 'droid-acp'
    plan_mode_id = _PLAN_MODE_ID
    auto_mode_id = _AUTO_MODE_ID
    effort_aliases = {'off': 'off', 'none': 'off'}


_ADAPTER = _DroidAdapter(_POOL, _DroidConnection, _DroidSessionRunner)


async def run_droid_acp_server(*, binary, env, preexec, workspace, prompt, model='', effort='',
                               permission='auto', resume=None, attachments=None, control=None,
                               acc=None, progress=None, register=None, reuse_pool=True,
                               stop_event=None, account_key='', settings_path='',
                               append_system_prompt='', thread_id=None, system_rules='',
                               settings=''):
    """执行一轮 Factory Droid ACP 会话，支持恢复和同对话进程复用。"""
    mode = 'plan' if permission == 'plan' else 'auto'
    env = env or {}
    settings_path = settings_path or settings or ''
    append_system_prompt = append_system_prompt or system_rules or ''
    workspace = str(workspace)
    resume = str(resume or '')
    thread_id = str(thread_id if thread_id is not None else env.get('TAILAI_THREAD_ID') or '')
    argv = _build_argv(binary, workspace, settings_path, append_system_prompt, mode)
    key = _pool_key(binary, workspace, mode, account_key, env,
                    settings_path=settings_path, append_system_prompt=append_system_prompt,
                    thread_id=thread_id)
    return await _ADAPTER.run(
        argv=argv, key=key, env=env, preexec=preexec, workspace=workspace, prompt=prompt,
        model=model, effort=effort, permission=permission, resume=resume, attachments=attachments,
        control=control, acc=acc, progress=progress, register=register, reuse_pool=reuse_pool,
        stop_event=stop_event, tail_drain_seconds=_TAIL_DRAIN_SECONDS)


async def prewarm_droid_acp_server(*, binary, env, preexec, workspace, permission='auto',
                                   account_key='', settings_path='', append_system_prompt='',
                                   thread_id=None, system_rules='', settings='') -> dict:
    """S3：按真实运行完全一致的池键预热 Factory Droid 常驻连接。"""
    mode = 'plan' if permission == 'plan' else 'auto'
    env = env or {}
    settings_path = settings_path or settings or ''
    append_system_prompt = append_system_prompt or system_rules or ''
    workspace = str(workspace)
    thread_id = str(thread_id if thread_id is not None else env.get('TAILAI_THREAD_ID') or '')
    if is_pool_draining():
        return {'ok': True, 'prewarmed': False, 'reason': 'draining'}
    key = _pool_key(binary, workspace, mode, account_key, env,
                    settings_path=settings_path, append_system_prompt=append_system_prompt,
                    thread_id=thread_id)
    argv = _build_argv(binary, workspace, settings_path, append_system_prompt, mode)
    return await _ADAPTER.prewarm(
        argv=argv, key=key, env=env, preexec=preexec, workspace=workspace,
        permission=permission, tail_drain_seconds=_TAIL_DRAIN_SECONDS)


register_pool_adapter(PoolAdapterSpec(
    adapter_id='droid', engines=('droid',), run_fn=run_droid_acp_server,
    prewarm_fn=prewarm_droid_acp_server, close_fn=close_droid_pool, supports_pool=True,
))
