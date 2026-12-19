"""嵌入式引擎的原生参数、工作区边界和事件转换。"""
import json
import os
import re
from pathlib import Path
import subprocess
import uuid

from .config import ENGINE_SPECS
from . import cli_platform


# Pi 只读模式仅开放内置读取工具，避免禁用全部工具后无法查阅工作区。
PI_READONLY_TOOLS = 'read,grep,find,ls'

# OpenClaw 没有原生只读沙箱，plan/只读模式必须直接拒绝而不能只靠提示词。
OPENCLAW_READONLY_ERROR = 'OpenClaw 无原生只读沙箱，plan/只读模式禁止运行'


_TOOL_ARG_PRIORITY = (
    'path', 'file_path', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath',
    'directory_path', 'DirectoryPath', 'command', 'cmd', 'CommandLine',
    'pattern', 'query', 'Query', 'toolSummary', 'summary', 'description',
    'subject', 'title', 'skill', 'task', 'Prompt', 'offset', 'limit',
)


def _mapping(value):
    return value if isinstance(value, dict) else {}


def _read_config(path):
    try:
        if path.is_file():
            return _mapping(json.loads(path.read_text(encoding='utf-8')))
    except (OSError, ValueError, RecursionError):
        pass
    return {}


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _credential(entry):
    return any(_text(_mapping(entry).get(key)) for key in ('key', 'apiKey', 'access', 'token', 'refresh'))


def _local_state(engine, home):
    if engine == 'deepseek':
        # 委托 dsh_acp_server 判断 DSH_HOME 下的凭据状态；模块尚未落盘时退回文件探测。
        try:
            from . import dsh_acp_server
            state = dsh_acp_server.dsh_status(home, binary=ENGINE_SPECS['deepseek']['binary'])
            logged = bool(state.get('logged_in'))
            note = str(state.get('detail') or state.get('note') or '').strip()
            return logged, note or ('DeepSeek API Key 已配置' if logged else '尚未配置 DeepSeek API Key')
        except Exception:
            credential = Path(home) / '.dsh' / '.credentials.yaml'
            try:
                logged = credential.is_file() and credential.stat().st_size > 0
            except OSError:
                logged = False
            return logged, '检测到 DeepSeek 凭据' if logged else '尚未配置 DeepSeek API Key'
    directory = Path(home) / ('.pi/agent' if engine == 'pi' else '.openclaw')
    if not directory.is_dir():
        return False, '尚未检测到配置目录'
    if engine == 'pi':
        names = {name for name, entry in _read_config(directory / 'auth.json').items()
                 if name.strip() and (_text(entry) or _credential(entry))}
        providers = _mapping(_read_config(directory / 'models.json').get('providers'))
        names.update(name for name, entry in providers.items() if name.strip() and
                     any(_text(_mapping(entry).get(key)) for key in ('baseUrl', 'apiKey')))
        if names:
            visible = sorted(name for name in names if re.fullmatch(r'[\w.-]{1,64}', name))[:4]
            return True, '检测到本地提供方配置' + ('：' + '、'.join(visible) if visible else '')
    elif engine == 'openclaw':
        for path in (directory / 'auth-profiles.json', *directory.glob('agents/*/agent/auth-profiles.json')):
            config = _read_config(path)
            if _credential(config) or any(map(_credential, _mapping(config.get('profiles')).values())):
                return True, '检测到本地凭据配置'
        config = _read_config(directory / 'openclaw.json')
        if (_mapping(_mapping(config.get('models')).get('providers')) or
                _mapping(_mapping(config.get('auth')).get('profiles')) or
                any(key.endswith(('_API_KEY', '_TOKEN')) and _text(value)
                    for key, value in _mapping(config.get('env')).items())):
            return True, '检测到本地凭据/模型配置'
    return False, '检测到配置目录，但尚未检测到有效登录凭据'


def has_local_auth(engine, home):
    return _local_state(engine, home)[0]


def status(engine, home):
    logged, note = _local_state(engine, home)
    return dict(engine=engine, name=ENGINE_SPECS[engine]['name'], installed=os.access(ENGINE_SPECS[engine]['binary'], os.X_OK),
                logged_in=logged, windows=[], can_query_live=False, display_mode='status', note=note)


def parse_pi_models(output: str) -> list[dict[str, str]]:
    models = {}
    for line in output.splitlines():
        fields = line.split()
        if len(fields) != 6 or fields[-1] not in ('yes', 'no') or not re.fullmatch(r'[\w.-]+', fields[0]):
            continue
        provider, model = fields[:2]
        model_id = f'{provider}/{model}'
        models.setdefault(model_id, dict(id=model_id, label=model_id, tag=provider))
    return list(models.values())


def parse_openclaw_models(output: str) -> list[dict[str, str]]:
    try:
        rows = _mapping(json.loads(output)).get('models')
    except (ValueError, RecursionError):
        return []
    models = {}
    for row in rows if isinstance(rows, list) else ():
        model_id = _mapping(row).get('key') or _mapping(row).get('id')
        if _text(model_id):
            name = row.get('name')
            models.setdefault(model_id, dict(id=model_id, label=name if _text(name) else model_id,
                                             tag=model_id.partition('/')[0]))
    return list(models.values())


def check_workspace(binary, env, workspace):
    hint = f'OpenClaw 未执行：请在当前账号的原生配置中显式设置工作区并与 CrewDeck 对齐：{workspace}'
    def query(*args):
        spawn_env = cli_platform.ensure_runner_env(env, default_home=env.get('HOME'))
        result = subprocess.run(cli_platform.prepare_subprocess_command([binary, *args, '--json'], env=spawn_env),
                                cwd=workspace, env=spawn_env, timeout=15, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
                                **cli_platform.subprocess_kwargs())
        return json.loads(result.stdout)
    try:
        target = Path(workspace).resolve(strict=True)
        default = query('config', 'get', 'agents.defaults.workspace')
        rows = query('agents', 'list')
        paths = [default, *(row['workspace'] for row in rows)]
        if not target.is_dir() or not rows:
            raise ValueError
        for path in paths:
            if isinstance(path, str) and path.startswith('~/'):
                path = str(Path(env['HOME']) / path[2:])
            if not isinstance(path, str) or not Path(path).is_absolute() or Path(path).resolve(strict=True) != target:
                raise ValueError
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, TypeError, KeyError):
        raise ValueError(hint) from None


def command(engine, prompt, workspace, model, effort, mode, session, env):
    binary = ENGINE_SPECS[engine]['binary']
    session = session or str(uuid.uuid4())
    mode = str(mode or '').strip().lower()
    if engine == 'openclaw' and mode in ('plan', 'read_only', 'read-only'):
        raise ValueError(OPENCLAW_READONLY_ERROR)
    if mode == 'plan':
        prompt = '只读规划：仅可使用只读工具查阅并分析，不得修改文件、运行写命令或委派写入。\n' + prompt
    if engine == 'openclaw':
        check_workspace(binary, env, workspace)
        argv = [binary, 'agent', '--local', '--session-id', session]
    else:
        argv = [binary, '-p', '--mode', 'json', '--session-id', session]
        if mode == 'plan':
            argv += ['--tools', PI_READONLY_TOOLS, '--no-mcp']
    for flag, value in (('--model', model), ('--thinking', effort)):
        if value:
            argv.extend([flag, value])
    return argv + (['--json', '--message'] if engine == 'openclaw' else ['--']) + [prompt], None


def event(acc, frame):
    changed = set()
    def fail(value):
        if isinstance(value, dict):
            value = value.get('message') or value.get('type')
        acc.errors.append(str(value or '原生客户端执行失败')[:2000])
        changed.add('errors')

    def usage(data):
        if not isinstance(data, dict) or not data:
            return
        def count(key):
            value = data.get(key)
            return int(value) if isinstance(value, (int, float)) and value >= 0 else 0
        acc.input_tokens += count('input') + count('cacheRead') + count('cacheWrite')
        acc.cached_tokens += count('cacheRead')
        acc.output_tokens += count('output')
        acc.saw_exact_usage = True
        changed.add('usage')

    kind = frame.get('type')
    if acc.engine == 'pi' and kind == 'auto_retry_end':
        # Pi 的提供方错误只有在重试耗尽后才成为本轮错误；成功重试不得污染终态。
        if frame.get('success') is True:
            if getattr(acc, '_pi_pending_error', ''):
                acc._pi_pending_error = ''
                changed.add('errors')
        else:
            value = frame.get('finalError') or getattr(acc, '_pi_pending_error', '')
            if isinstance(value, dict):
                value = value.get('message') or value.get('type')
            acc._pi_pending_error = ''
            acc.errors.append(str(value or 'Pi 提供方重试失败')[:2000])
            changed.add('errors')
    elif frame.get('error') or kind == 'error':
        fail(frame.get('error') or frame.get('message'))
    if kind == 'session' and frame.get('id'):
        acc.session_id = frame['id']
        changed.add('session')
    if kind == 'message_start':
        acc._embedded_seen = set()
    if kind == 'message_update':
        update = frame.get('assistantMessageEvent') or {}
        field = {'text_delta': 'content', 'thinking_delta': 'thinking'}.get(update.get('type'))
        if field and isinstance(update.get('delta'), str):
            setattr(acc, field, getattr(acc, field) + update['delta'])
            acc._embedded_seen.add((field, update.get('contentIndex', 0)))
            changed.add(field)
    if kind == 'message_end':
        message = frame.get('message') or {}
        if message.get('role') == 'assistant':
            for index, block in enumerate(message.get('content') or []):
                if not isinstance(block, dict):
                    continue
                field = {'text':'content', 'thinking':'thinking'}.get(block.get('type'))
                if field and (field, index) not in acc._embedded_seen:
                    setattr(acc, field, getattr(acc, field) + (block.get(block['type']) or ''))
                    changed.add(field)
            usage(message.get('usage'))
            stop_reason = message.get('stopReason')
            if acc.engine == 'pi' and stop_reason in ('error', 'aborted'):
                value = message.get('errorMessage') or (
                    'Pi 请求已中止' if stop_reason == 'aborted' else 'Pi 提供方请求失败')
                if isinstance(value, dict):
                    value = value.get('message') or value.get('type')
                acc._pi_pending_error = str(value or 'Pi 提供方请求失败')[:2000]
                changed.add('errors')
            elif stop_reason in ('error', 'aborted'):
                fail(message.get('errorMessage'))
            elif acc.engine == 'pi' and getattr(acc, '_pi_pending_error', ''):
                # 即使没有 auto_retry_end，后续正常 assistant 终态也证明重试已恢复。
                acc._pi_pending_error = ''
                changed.add('errors')
        acc._embedded_seen.clear()
    if kind in ('tool_execution_start', 'tool_execution_update', 'tool_execution_end'):
        output = frame.get('result', frame.get('partialResult', ''))
        args = frame.get('args')
        if isinstance(args, dict):
            # 先放路径/命令等定位信息，避免 StreamTurnAccumulator 的 800 字符
            # detail 截断把 edit/write 的 path 挤到末尾。
            args = {key: args[key] for key in _TOOL_ARG_PRIORITY if key in args}
            args.update({key: value for key, value in frame['args'].items() if key not in args})
        acc.upsert_tool(frame.get('toolCallId'), frame.get('toolName') or '工具',
                        json.dumps(args, ensure_ascii=False) if 'args' in frame else '',
                        ('error' if frame.get('isError') else 'done') if kind.endswith('_end') else 'running',
                        json.dumps(output, ensure_ascii=False) if output else '')
        changed.add('tools')
    if acc.engine == 'openclaw':
        result = frame.get('result', frame)
        if isinstance(result, dict):
            meta = (result.get('meta') or {}).get('agentMeta') or {}
            if meta.get('sessionId'):
                acc.session_id = meta['sessionId']
                changed.add('session')
            usage(meta.get('usage'))
            for payload in result.get('payloads') or []:
                if payload.get('isError'):
                    fail(payload.get('text'))
                elif isinstance(payload.get('text'), str):
                    field = 'thinking' if payload.get('isReasoning') else 'content'
                    setattr(acc, field, getattr(acc, field) + payload['text'])
                    changed.add(field)
    return changed
