import asyncio
import base64
import json
import os
import socket
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import config as hub_config
from modules import custom_providers as providers, subagent_harness as harness, workbench_ops as ops
from modules.cli_runners import StreamTurnAccumulator, build_cli_command
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    root = tmp_path / 'workspaces'
    default = root / 'default'
    default.mkdir(parents=True)
    home = tmp_path / 'home'
    source = home / '.agents/AGENTS.md'
    source.parent.mkdir(parents=True)
    source.write_text('全局原文')
    for key, value in dict(HOME_DIR=home, WORKSPACES_ROOT=root, GLOBAL_AGENTS_PATH=source,
                           RULES_BACKUP_DIR=tmp_path / 'backups/rules-history').items():
        monkeypatch.setattr(ops, key, value)
    return default


def test_rules_lifecycle(workspace):
    args = (str(workspace), [{'name': '测试', 'path': str(workspace)}])
    assert ops.inspect_rules_bundle(*args)['workspace']['mode'] == 'missing'
    info = ops.save_rules_content('workspace', '补充', *args)['workspace']
    assert info['name'] == '测试' and info['mode'] == 'inherited' and info['content'] == ''
    assert info['is_symlink_to_global'] and info['local_supplement'] == '补充'
    for name in ('GEMINI.md', 'CLAUDE.md'):
        (workspace / name).symlink_to(ops.GLOBAL_AGENTS_PATH)
    result = ops.save_rules_content('workspace', '独立', *args, 'dedicated')
    assert result['workspace']['content'] == '独立' and ops.GLOBAL_AGENTS_PATH.read_text() == '全局原文'
    assert os.readlink(workspace / 'CLAUDE.md') == 'AGENTS.md'
    result = ops.save_rules_content('workspace', '', *args, 'inherit_global')
    assert Path(result['backup_path']).read_text() == '独立'
    assert (workspace / 'GEMINI.md').read_text() == '全局原文'
    assert ops.save_rules_content('global', '新全局', *args)['global_rules']['content'] == '新全局'
    assert all((ops.HOME_DIR / name).resolve() == ops.GLOBAL_AGENTS_PATH for name in ops._ALIASES)
    for number in range(32):
        ops.save_rules_content('workspace', str(number), *args, 'supplement')
    assert len(list(ops.RULES_BACKUP_DIR.iterdir())) == 30


def test_rules_protection(workspace):
    thesis = workspace.parent / 'thesis'
    thesis.mkdir()
    (thesis / 'own').write_text('论文')
    (thesis / 'AGENTS.md').symlink_to('own')
    assert ops.inspect_rules_bundle(thesis, [])['workspace']['content'] == '论文'
    with pytest.raises(ValueError, match='硕士论文'):
        ops.save_rules_content('workspace', '', thesis, [], 'inherit_global')
    with pytest.raises(ValueError):
        ops.save_rules_content('global', '字'*128001, None, [])
    bad = workspace / 'AGENTS.local.md'
    bad.symlink_to(ops.GLOBAL_AGENTS_PATH)
    assert ops.local_rules_text(workspace) == ''
    with pytest.raises(ValueError):
        ops.save_rules_content('workspace', '不可写', workspace, [], 'supplement')
    (workspace / 'AGENTS.md').symlink_to('/etc/hostname')
    with pytest.raises(ValueError):
        ops.inspect_rules_bundle(workspace, [])


def test_workspace_boundaries(workspace, tmp_path):
    outside = tmp_path / 'external'
    (workspace / 'escape').symlink_to(outside)
    assert ops.resolve_allowed_workspace(None, []) == workspace
    assert ops.resolve_allowed_workspace(outside, [{'path': str(outside)}]) == outside
    for path in ('/', '/etc', '/proc/self', '/sys', '/dev/null', '/boot', ops.HOME_DIR / '.ssh', ops.HOME_DIR / '.config', ops.HOME_DIR / '.codex'):
        with pytest.raises(ValueError, match='未授权'):
            ops.resolve_allowed_workspace(path, [{'path': str(path)}])
    for path in (outside, workspace / 'escape', outside / 'nested'):
        with pytest.raises(ValueError, match='未授权'):
            asyncio.run(ops.search_workspace_files(path, []))


@pytest.mark.parametrize('fallback', [True, False])
def test_file_search(workspace, monkeypatch, fallback):
    if fallback:
        monkeypatch.setenv('PATH', '/nonexistent')
    for name in ('ALpha.md', 'xalpha.md', 'alpha-dir/one', 'nested/a-l-p-h-a.md', '.git/alpha', 'node_modules/alpha'):
        path = workspace / name
        path.parent.mkdir(exist_ok=True)
        path.write_text('示例')
    (workspace / 'link').symlink_to(workspace / 'alpha-dir')
    rows = asyncio.run(ops.search_workspace_files(None, [], 'aLpHa'))
    assert [row['path'] for row in rows] == ['ALpha.md', 'xalpha.md', 'alpha-dir/one', 'nested/a-l-p-h-a.md']
    assert len(asyncio.run(ops.search_workspace_files(None, [], limit=2))) == 2


def git(ws, *args):
    return subprocess.run(['git', '-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', '-C', str(ws), *args],
                          capture_output=True, check=True, timeout=5)


def test_git_review_and_worktree(workspace):
    assert not ops.inspect_workspace_git(None, [])['is_git']
    git(workspace, 'init', '-q')
    (workspace / 'tracked').write_text('之前\n')
    git(workspace, 'add', 'tracked')
    assert '+之前' in ops.inspect_workspace_git(None, [])['diff']
    with pytest.raises(ValueError):
        ops.create_git_worktree(None, [])
    git(workspace, 'commit', '-qm', '初始')
    (workspace / 'tracked').write_text('之后\n')
    (workspace / '新 文件').write_text('新增\n')
    (workspace / 'bin').write_bytes(b'a\0b')
    info = ops.inspect_workspace_git(None, [])
    assert info['summary'] == dict(changed=3, insertions=2, deletions=1)
    assert all(text in info['diff'] for text in ('-之前', '+之后', '+++ b/新 文件', '+新增'))
    assert '新增' not in ops.inspect_workspace_git(None, [], 'tracked')['diff']
    assert ops.inspect_workspace_git(None, [], max_diff_chars=5)['truncated']
    for path in ('--output=x', '../secret', '/etc/passwd'):
        with pytest.raises(ValueError):
            ops.inspect_workspace_git(None, [], path)
    (workspace / 'AGENTS.md').symlink_to(ops.GLOBAL_AGENTS_PATH)
    (workspace / 'AGENTS.local.md').write_text('额外')
    created = ops.create_git_worktree(None, [], '../fix:task')
    wt = Path(created['worktree_path'])
    assert wt.parent == workspace.parent / '.worktrees' and created['branch'].startswith('tailai/fix-task-')
    assert (wt / 'AGENTS.md').resolve() == ops.GLOBAL_AGENTS_PATH and (wt / 'AGENTS.local.md').read_text() == '额外'
    assert (wt / 'tracked').read_text() == '之前\n'


@pytest.mark.parametrize('alias,engine,model', [('62astra','codex','gpt-6.2-astra'), ('6.2Astra','codex','gpt-6.2-astra'),
    ('sonnet','claude','sonnet'), ('wb','workbuddy',''), ('factory','droid',''), ('gemini','agy','')])
def test_harness_alias(alias, engine, model):
    assert harness.resolve_harness_spec(alias) == (engine, model, '')
    assert harness.resolve_harness_spec(alias, '显式', 'high') == (engine, '显式', 'high')


class Router:
    def __init__(self, ok=True):
        self.ok = ok

    async def before_turn(self, exit_id):
        return {'ok': self.ok}

    def build_cli_env(self, env, exit_id, pty_mode):
        return dict(env, TEST_EXIT=exit_id)


@pytest.mark.parametrize('parent,requested,expected', [('plan', 'auto', 'plan'), ('delegate', 'auto', 'auto'), ('delegate', 'delegate', 'auto')])
@pytest.mark.parametrize('agent', ['codex', 'astra', 'claude'])
def test_subagent_native_stream_and_permission(workspace, monkeypatch, parent, requested, expected, agent):
    monkeypatch.setenv('TAILAI_SUBAGENT_DEPTH', '0')
    monkeypatch.setenv('TAILAI_PARENT_PERMISSION_MODE', parent)
    proxy_keys = ('http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY')
    for key in proxy_keys:
        monkeypatch.setenv(key, 'http://127.0.0.1:1')
    spawn = asyncio.create_subprocess_exec
    async def fake(*cmd, **kwargs):
        env = kwargs['env']
        assert env['TAILAI_SUBAGENT_DEPTH'] == '1'
        if agent == 'claude':
            assert cmd[0] == '/usr/local/bin/claude'
            assert env['TEST_EXIT'] == 'residential'
        else:
            assert cmd[:2] == ('/usr/local/bin/codex', 'exec')
            if agent == 'astra':
                assert 'gpt-6.2-astra' in cmd
            assert ('read-only' in cmd) == (expected == 'plan')
            assert 'TEST_EXIT' not in env and all(key not in env for key in proxy_keys)
        return await spawn(sys.executable, '-c', 'import sys;sys.stdin.read();print("子任务结果")', **kwargs)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', fake)
    events = []
    report = asyncio.run(harness.run_harness_subagent(agent, '检查', str(workspace), requested,
                          exit_router=Router(agent == 'claude'), on_progress=events.append))
    assert report['exit_id'] == ('residential' if agent == 'claude' else 'direct')
    assert report['ok'] and report['permission_mode'] == expected and '子任务结果' in report['formatted_report'] and events
    if agent == 'claude':
        blocked = asyncio.run(harness.run_harness_subagent(agent, '检查', str(workspace), exit_router=Router(False)))
        assert not blocked['ok'] and '指定出口不可用，已阻断子任务' in blocked['error']
    monkeypatch.setenv('TAILAI_SUBAGENT_DEPTH', '2')
    assert '嵌套深度' in asyncio.run(harness.run_harness_subagent('astra', '', ''))['error']


@pytest.mark.parametrize('is_git', [False, True])
def test_subagent_change_evidence(workspace, monkeypatch, is_git):
    target = workspace / 'tracked.txt'
    target.write_text('initial')
    if is_git:
        git(workspace, 'init', '-q')
        git(workspace, 'add', '.')
        git(workspace, 'commit', '-qm', '初始')
    target.write_text('before')
    (workspace / 'unrelated').write_text('原有未跟踪文件')
    spawn = asyncio.create_subprocess_exec
    code = 'from pathlib import Path;Path("tracked.txt").write_text("change");print("完成")'
    async def fake(*args, **kwargs):
        return await spawn(sys.executable, '-c', code, **kwargs)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', fake)
    def run():
        return asyncio.run(harness.run_harness_subagent('astra', '测试', str(workspace), exit_router=Router(), subagent_depth=0))
    report = run()
    assert report['ok'] and report['changed_files'] == ['tracked.txt'] and report['change_summary']
    assert '【工作区客观变更】共 1 个文件：tracked.txt' in report['formatted_report']
    assert '【子代理自述】' in report['formatted_report']
    assert '+change' in report['diff_excerpt'] if is_git else report['diff_excerpt'] == ''
    code = 'print("完成")'
    report = run()
    assert report['changed_files'] == [] and '本次未检测到工作区文件变更' in report['formatted_report']


def test_inspect_diff_tool(workspace):
    def inspect(path=''):
        return asyncio.run(providers._exec_local_tool('inspect_diff', {'path': path}, str(workspace), False))
    assert '不是 Git 仓库' in inspect()[0]
    git(workspace, 'init', '-q')
    (workspace / 'demo').write_text('hello')
    text, error = inspect('demo')
    assert not error and '+hello' in json.loads(text)['diff']
    (workspace / 'outside').symlink_to(workspace.parent)
    for bad in ('../demo', '/etc', '-p', 'outside/demo', ['demo']):
        assert inspect(bad)[1]


@pytest.mark.parametrize('protocol', ['openai', 'responses'])
def test_delegate_requires_review(workspace, monkeypatch, protocol):
    git(workspace, 'init', '-q')
    async def child(*args, **kwargs):
        (workspace / 'demo').write_text('actual change')
        return dict(ok=True, changed_files=['demo'], formatted_report='【工作区客观变更】demo')
    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    count = 0
    def handle(request):
        nonlocal count
        count += 1
        body = json.loads(request.content)
        history = body.get('input', body.get('messages'))
        last = history[-1].get('output') or history[-1].get('content')
        if count == 1:
            prompt = body.get('instructions') or body['messages'][0]['content']
            for required in ('小单直做豁免', '系统硬性限制最多直接修改', '前置摸底外包', 'read_only=True',
                             '严禁后台轮询', 'manage_task / sleep', '收口外包', 'README.txt',
                             'verify_cmds', 'edit_file/write_file'):
                assert required in prompt
        if count == 2:
            assert '[主审审查要求]' in last
        if count == 3:
            assert '尚未调用' in last and history[-2]['content'] == '跳过核查'
        if count == 4:
            assert '+actual change' in last
        if count in (1, 3):
            name, args = ('run_subagent', {'task': '测试'}) if count == 1 else ('inspect_diff', {'path': 'demo'})
            function = dict(name=name, arguments=json.dumps(args))
            message = dict(tool_calls=[dict(id=str(count), function=function)])
            event = dict(type='response.output_item.done', item=dict(type='function_call', call_id=str(count), **function))
        else:
            text = '跳过核查' if count == 2 else '审查结论：通过'
            message = dict(content=text)
            event = dict(type='response.output_text.delta', delta=text)
        if protocol == 'openai':
            return httpx.Response(200, json={'choices': [{'message': message}]})
        events = [event, dict(type='response.completed', response={})]
        return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                              text=''.join('data: ' + json.dumps(item) + '\n\n' for item in events))
    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kwargs: client)
    acc = StreamTurnAccumulator('custom')
    result = asyncio.run(providers.run_openai_chat_agent_turn(dict(protocol=protocol, base_url='https://example.test', api_key=''),
        'model', '', '检查', str(workspace), 'delegate', None, acc, lambda: None, lambda: False))
    assert result == (0, '') and count == 4 and acc.content == '审查结论：通过'


def test_subagent_cli_and_glm():
    with pytest.raises(ValueError):
        harness.resolve_harness_spec('不存在')
    script = Path(__file__).resolve().parents[1] / 'bin/tailai-subagent'
    output = subprocess.check_output([script, '--list'], timeout=8)
    assert {item['id'] for item in json.loads(output)} == set(harness.ALIASES)
    for effort in ('low', 'medium', 'high', 'max'):
        cmd, _ = build_cli_command('glm', '检查', '.', effort=effort)
        assert cmd[cmd.index('--effort')+1] == effort


def test_delegate_defaults(workspace, monkeypatch):
    from modules.cli_runners import _resolve_default_subagent, build_subagent_prompt_prefix
    from unittest.mock import AsyncMock
    db = HubDatabase(workspace / 'prefs.sqlite')
    monkeypatch.setattr(harness, 'DB_PATH', workspace / 'prefs.sqlite')
    db.set_setting('ui_prefs', {'default_subagent': 'factory'})
    monkeypatch.delenv('TAILAI_DEFAULT_SUBAGENT', raising=False)
    assert harness.resolve_default_subagent(db=db) == 'droid'
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT', 'anthropic')
    # 数据库实时偏好优先于陈旧环境变量；偏好未设置时环境变量仍兜底。
    assert harness.resolve_default_subagent(db=db) == 'droid'
    db.set_setting('ui_prefs', {})
    assert harness.resolve_default_subagent(db=db) == 'claude'
    db.set_setting('ui_prefs', {'default_subagent': 'factory'})
    assert harness.resolve_default_subagent('astra', db) == 'codex'
    assert _resolve_default_subagent(db) == 'droid' and _resolve_default_subagent(db, 'gemini') == 'agy'
    monkeypatch.setenv('TAILAI_PARENT_PERMISSION_MODE', 'delegate')
    child = AsyncMock(return_value={'ok': True, 'formatted_report': '完成'})
    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '测试'])
    assert harness.main() == 0 and child.await_args.args[:4] == ('droid', '测试', os.getcwd(), 'auto')
    prefix = build_subagent_prompt_prefix('delegate', 'claude', '检查')
    assert '主审官' in prefix and 'Claude Code (claude)' in prefix and 'crewdeck-subagent --cwd "$PWD" --mode auto "' in prefix
    assert '--harness' not in prefix and '无需手写' in prefix
    contract = build_subagent_prompt_prefix('delegate', 'claude', '检查', delegate_review_rounds=3)
    cost_requirements = ('前置摸底外包', '--mode plan --read-only', '严禁后台轮询',
                         'manage_task / sleep', '收口外包', 'README.txt', 'edit_file/write_file')
    for required in ('派单执行', '客观核验', '严禁盲信', '审查结论：通过', '审查结论：不通过，打回重做',
                     '打回 3 轮', '验收通过后', *cost_requirements):
        assert required in contract
    strict = build_subagent_prompt_prefix('delegate', 'claude', '检查', delegate_direct_max_files=0)
    assert '小单直做' not in strict and '严禁自行修改项目文件' in strict
    for required in cost_requirements:
        assert required in strict
    assert not build_subagent_prompt_prefix('auto', 'agy', '检查')
    hint = build_subagent_prompt_prefix('auto', 'agy', '请用子代理')
    assert 'crewdeck-subagent --cwd "$PWD" --mode auto "' in hint and '默认引擎为' in hint and '--harness 换其他引擎' in hint
    db.close()


@pytest.mark.parametrize('mode,options,expected', [
    ('delegate', {}, 'auto'), ('delegate', {'read_only': True}, 'plan'), ('plan', {}, 'plan'),
    ('delegate', {'harness': 'agy'}, 'auto'), ('delegate', {'harness': None}, 'auto'), ('delegate', {'model': None, 'effort': None}, 'auto'),
])
def test_custom_delegate_tools(workspace, monkeypatch, mode, options, expected):
    from unittest.mock import AsyncMock
    child = AsyncMock(return_value={'ok': True, 'formatted_report': '子任务通过'})
    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    monkeypatch.setattr(harness, 'DB_PATH', workspace / 'missing.db')
    # 委派模式按出厂默认开放小单直做写工具，只读规划保持只读。
    direct = {'write_file', 'edit_file', 'run_command'} if mode == 'delegate' else set()
    def handle(request):
        body = json.loads(request.content)
        tools = {tool['function']['name']: tool['function'] for tool in body['tools']}
        assert set(tools) == {'run_subagent', 'read_file', 'list_dir', 'search_files', 'inspect_diff'} | direct
        assert tools['run_subagent']['parameters']['required'] == ['task']
        if mode == 'delegate':
            assert '主审子做' in body['messages'][0]['content'] and 'claude' in body['messages'][0]['content']
        if child.await_count:
            assert '子任务通过' in body['messages'][-1]['content']
            msg = {'content': '完成'}
        else:
            msg = {'tool_calls': [{'id': 'child', 'function': {'name': 'run_subagent', 'arguments': json.dumps({'task': '测试', **options})}}]}
        return httpx.Response(200, json={'choices': [{'message': msg}]})
    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kwargs: client)
    result = asyncio.run(providers.run_openai_chat_agent_turn(dict(base_url='https://example.test', api_key=''),
        'model', '', '检查', str(workspace), mode, None, StreamTurnAccumulator('custom'), lambda: None, lambda: False, default_subagent='claude',
        default_subagent_model='opus', default_subagent_effort='high', default_subagent_timeout=600))
    other = options.get('harness') == 'agy'
    assert result[0] == 0 and child.await_args.args[:6] == ('agy' if other else 'claude', '测试', str(workspace), expected, '' if other else 'opus', '' if other else 'high')
    assert child.await_args.kwargs['timeout_sec'] == 600


@pytest.mark.parametrize('protocol', ['openai', 'responses'])
def test_custom_effort_retries(workspace, monkeypatch, protocol):
    (workspace / 'AGENTS.local.md').write_text('一条补充')
    calls = []
    def handle(request):
        body = json.loads(request.content)
        assert '一条补充' in (body['instructions'] if protocol == 'responses' else body['messages'][0]['content'])
        calls.append(body.get('reasoning', {}).get('effort') or body.get('reasoning_effort'))
        if len(calls) <= 2:
            return httpx.Response(422 if len(calls) == 1 else 400, text='unsupported effort')
        if protocol == 'responses':
            events = [{'type': 'response.output_text.delta', 'delta': '完成'}, {'type': 'response.completed', 'response': {}}]
            return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                                  text=''.join('data: ' + json.dumps(event) + '\n\n' for event in events))
        return httpx.Response(200, json={'choices': [{'message': {'content': '完成'}}]})
    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kwargs: client)
    rc, _ = asyncio.run(providers.run_openai_chat_agent_turn(dict(protocol=protocol, base_url='https://example.test', api_key=''),
        'model', 'xhigh', '检查', str(workspace), 'plan', None, StreamTurnAccumulator('custom'), lambda: None, lambda: False))
    assert rc == 0 and calls == ['xhigh', 'high', None]


def test_nested_delegate_tool_blocked(workspace, monkeypatch):
    from unittest.mock import AsyncMock
    child = AsyncMock()
    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    def handle(request):
        body = json.loads(request.content)
        assert all(tool['function']['name'] != 'run_subagent' for tool in body['tools'])
        if body['messages'][-1]['role'] == 'tool':
            assert '最大嵌套深度' in body['messages'][-1]['content']
            message = {'content': '完成'}
        else:
            message = {'tool_calls': [{'id': 'nested', 'function': {'name': 'run_subagent', 'arguments': '{"task":"检查"}'}}]}
        return httpx.Response(200, json={'choices': [{'message': message}]})
    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kwargs: client)
    rc, _ = asyncio.run(providers.run_openai_chat_agent_turn(dict(base_url='https://example.test', api_key=''),
        'model', '', '检查', str(workspace), 'delegate', None, StreamTurnAccumulator('custom'), lambda: None,
        lambda: False, subagent_depth=2))
    assert rc == 0
    child.assert_not_awaited()


def test_api_boundaries(workspace, tmp_path):
    from modules.http_routes import build_api_app
    from modules.cli_runners import ThreadRunManager
    from modules.exit_proxy import LocalExitProxyRouter
    db = HubDatabase(tmp_path / 'db.sqlite')
    router = LocalExitProxyRouter()
    client = TestClient(build_api_app(db, router, ThreadRunManager(db, router)), client=('127.0.0.1', 1234))
    headers = {'X-Real-IP': '100.127.255.255'}
    # 失效渠道或未知引擎保留原值，由派单入口显式报错，禁止静默换成 codex。
    for raw, expected in [('unknown', 'unknown'), ('anthropic', 'claude')]:
        assert client.post('/api/ui-prefs', headers=headers, json={'default_subagent': raw}).json()['ui_prefs']['default_subagent'] == expected
        assert client.get('/api/ui-prefs', headers=headers).json()['ui_prefs']['default_subagent'] == expected
        assert db.get_setting('ui_prefs')['default_subagent'] == expected
    provider = providers.upsert_custom_provider(db, 'Example', 'https://example.test', 'test')['id']
    raw = dict(default_subagent=provider, default_subagent_model=' remote ', default_subagent_effort='xhigh',
               default_subagent_timeout=9999, subagent_models={provider: dict(model=' local ', effort='invalid')})
    expected = dict(raw, default_subagent_model='remote', default_subagent_timeout=1800, subagent_models={provider: dict(model='local', effort='')})
    stored = client.post('/api/ui-prefs', headers=headers, json=raw).json()['ui_prefs']
    for key, value in expected.items():
        assert stored[key] == db.get_setting('ui_prefs')[key] == value
    for value, expected_rounds in ((0, 1), (9, 3), ('错误', 2)):
        saved = client.post('/api/ui-prefs', headers=headers, json={'delegate_review_rounds': value}).json()
        assert saved['ui_prefs']['delegate_review_rounds'] == db.get_setting('ui_prefs')['delegate_review_rounds'] == expected_rounds
    providers.delete_custom_provider(db, provider)
    thread = client.post('/api/threads', headers=headers, json={'permission_mode': 'delegate'}).json()['thread']
    assert thread['permission_mode'] == db.get_thread(thread['id'])['permission_mode'] == 'delegate'
    for route in ('/api/rules', '/api/workspaces/files', '/api/workspaces/git-diff'):
        assert client.get(route, headers=headers, params={'workspace_dir': '/etc'}).status_code == 400
        assert client.get(route, headers=headers).status_code == 200
        assert client.get(route, headers={'X-Real-IP': '8.8.8.8'}).status_code == 403
    harnesses = client.get('/api/subagents/harnesses', headers=headers).json()['harnesses']
    assert len(harnesses) == 11
    assert {'pi', 'openclaw', 'deepseek'} <= {row['id'] for row in harnesses}
    assert client.post('/api/rules', headers=headers, json=dict(scope='workspace', content='补充')).status_code == 200
    git(workspace, 'init', '-q')
    git(workspace, 'commit', '--allow-empty', '-qm', '初始')
    result = client.post('/api/workspaces/worktree', headers=headers, json={}).json()
    assert result['worktree_path'] in [item['path'] for item in db.get_setting('custom_workspaces')]
    db.close()


@pytest.mark.parametrize('protocol', ['openai', 'responses', 'anthropic'])
def test_custom_harness_lifecycle(workspace, monkeypatch, protocol):
    from unittest.mock import AsyncMock, Mock
    db = HubDatabase(workspace / 'prefs.db')
    monkeypatch.delenv('TAILAI_DEFAULT_SUBAGENT', raising=False)
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(workspace)}, None))
    def save(exit_id):
        return providers.upsert_custom_provider(db, 'Example', 'https://example.test', 'test', protocol, exit_id,
                                               ['remote'], 'remote', 'custom_demo')['id']
    pid = save('direct')
    assert pid not in {row['id'] for row in harness.list_available_harnesses(db)}
    for name in (pid, 'example'):
        assert harness.resolve_harness_spec(name, db=db) == (pid, 'remote', '')
    result = asyncio.run(harness.run_harness_subagent(pid, '检查', str(workspace), db=db))
    assert not result['ok'] and '尚未挂载' in result['error']
    db.set_setting('ui_prefs', {'default_subagent': pid})
    assert harness.resolve_default_subagent(db=db) == pid
    providers.delete_custom_provider(db, pid)
    assert harness.resolve_default_subagent(db=db) == 'codex'


def test_subagent_options_and_cli(workspace, monkeypatch):
    from unittest.mock import AsyncMock
    db = HubDatabase(workspace / 'prefs.db');monkeypatch.setattr(harness, 'DB_PATH', workspace / 'prefs.db')
    for key in ('', '_MODEL', '_EFFORT', '_TIMEOUT'):
        monkeypatch.delenv('TAILAI_DEFAULT_SUBAGENT' + key, raising=False)
    monkeypatch.delenv('TAILAI_DELEGATE_REVIEW_ROUNDS', raising=False)
    prefs = dict(default_subagent='codex', default_subagent_model='main', default_subagent_effort='high', default_subagent_timeout=600)
    db.set_setting('ui_prefs', prefs)
    custom = providers.upsert_custom_provider(db, 'Example', 'https://example.test', 'test', models=['remote'])
    for target, model, seconds, clamped in [('agy', '', 1, 180), (custom['id'], 'remote', 2000, 1800)]:
        assert harness.resolve_default_subagent_config(db, harness=target, timeout=seconds) == dict(harness=target, model=model, effort='', timeout=clamped, review_rounds=2)
    child = AsyncMock(return_value={'ok': True, 'formatted_report': '完成'})
    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '--mode', 'delegate', '测试'])
    assert harness.main() == 0 and child.await_args.args[3:] == ('delegate', 'main', 'high', 600)
    prefix = harness.cli.build_subagent_prompt_prefix('delegate', 'codex', '测试', **{k:v for k,v in prefs.items() if k!='default_subagent'})
    assert '--model' not in prefix and '--timeout' not in prefix and '模型：main，思考深度：high，单步超时：180 秒，整单上限：600 秒）' in prefix
    db.close()


def test_exit_config_merge_and_env(monkeypatch):
    """出口表按默认 -> 环境变量 -> 数据库合并，并支持删除标记。"""
    for key in ('HUB_EXITS_JSON', 'HUB_UPSTREAM_PROXY'):
        monkeypatch.delenv(key, raising=False)
    assert set(hub_config.merge_exits()) == set(hub_config.DEFAULT_EXITS)
    assert hub_config.get_default_direct_exit_id() == 'direct'
    assert hub_config.get_default_direct_exit_id({'lan': {'mode': 'direct'}}) == 'lan'
    assert hub_config.get_default_direct_exit_id({'lan': {'mode': 'socks5'}}) == 'direct'

    monkeypatch.setenv('HUB_EXITS_JSON', json.dumps({
        'corp_http': {'mode': 'http', 'upstream_host': '127.0.0.1', 'upstream_port': 3128},
        'residential': {'upstream_port': 1082},
    }))
    monkeypatch.setenv('HUB_UPSTREAM_PROXY', 'socks5://127.0.0.1:1080')
    merged = hub_config.merge_exits({
        'residential': {'upstream_port': 1081},
        'proxy_c': {'deleted': True},
        'direct': {'deleted': True},
        'auto': {'deleted': True},
        'lan_direct': {'mode': 'direct', 'name': '局域网直连'},
    })
    assert merged['corp_http']['mode'] == 'http' and merged['corp_http']['fail_closed'] is True
    assert merged['residential']['upstream_port'] == 1081 and merged['residential']['mode'] == 'socks5'
    assert merged['upstream']['mode'] == 'socks5' and merged['upstream']['upstream_port'] == 1080
    assert 'proxy_c' not in merged and 'direct' in merged and 'auto' in merged
    assert merged['lan_direct']['mode'] == 'direct' and merged['lan_direct']['upstream_port'] == 0
    # 默认出口表不被合并结果污染
    assert 'lan_direct' not in hub_config.DEFAULT_EXITS


def test_exit_config_validation(monkeypatch):
    """非法出口 ID、模式、上游地址与环境变量内容必须显式报错。"""
    monkeypatch.delenv('HUB_UPSTREAM_PROXY', raising=False)
    for spec in (
        {'bad id': {'mode': 'direct'}},
        {'x': {'mode': 'ftp'}},
        {'x': {'mode': 'http', 'upstream_host': '', 'upstream_port': 3128}},
        {'x': {'mode': 'socks5', 'upstream_host': '127.0.0.1', 'upstream_port': 70000}},
        {'x': 'not-a-dict'},
    ):
        with pytest.raises(ValueError):
            hub_config.merge_exits(spec)
    for raw in ('不是 JSON', '[]', '{"auto": {"mode": "direct"}}'):
        monkeypatch.setenv('HUB_EXITS_JSON', raw)
        with pytest.raises(ValueError):
            hub_config.merge_exits()
    monkeypatch.delenv('HUB_EXITS_JSON', raising=False)
    for raw in ('ftp://127.0.0.1:21', 'http://user:pass@127.0.0.1:3128', 'http://'):
        monkeypatch.setenv('HUB_UPSTREAM_PROXY', raw)
        with pytest.raises(ValueError):
            hub_config.merge_exits()


def test_dynamic_exit_resolution():
    """resolve_effective_exit_id 支持动态出口表与 direct 别名。"""
    table = {
        'lan': {'mode': 'direct'},
        'corp': {'mode': 'http', 'upstream_host': '10.0.0.2', 'upstream_port': 3128},  # privacy-audit: ignore
    }
    assert hub_config.resolve_effective_exit_id('direct', 'claude') == 'direct'
    assert hub_config.resolve_effective_exit_id(None, 'codex', None, exits=table) == 'lan'
    assert hub_config.resolve_effective_exit_id('direct', 'claude', exits=table) == 'lan'
    assert hub_config.resolve_effective_exit_id('corp', 'claude', exits=table) == 'corp'
    assert hub_config.resolve_effective_exit_id('auto', 'claude', exits=table) == 'lan'
    assert hub_config.resolve_effective_exit_id('auto', 'custom_abc', 'corp', exits=table) == 'corp'
    assert hub_config.resolve_effective_exit_id('auto', 'custom_abc', None, exits=table) == 'lan'
    official = hub_config.resolve_effective_exit_id('auto', 'custom_openai_official', exits=table)
    assert official == 'lan'


class _FakeSettingsDB:
    """仅提供 get_setting 的轻量设置库桩，用于管理工作台地址解析。"""

    def __init__(self, value=None):
        self.value = value

    def get_setting(self, key, default=None):
        return self.value if key == 'workbench_customization' else default


def test_admin_panel_url_and_node_name(monkeypatch):
    """管理面板地址按数据库 -> 环境变量 -> 空串回退，节点名支持环境变量覆盖。"""
    monkeypatch.delenv('HUB_ADMIN_PANEL_URL', raising=False)
    assert hub_config.DEFAULT_ADMIN_PANEL_URL == ''
    assert hub_config.get_admin_panel_url() == ''
    assert hub_config.get_admin_panel_url(_FakeSettingsDB()) == ''
    monkeypatch.setenv('HUB_ADMIN_PANEL_URL', '')
    assert hub_config.get_admin_panel_url() == ''
    monkeypatch.setenv('HUB_ADMIN_PANEL_URL', 'https://admin.example.test/console')
    assert hub_config.get_admin_panel_url() == 'https://admin.example.test/console'
    assert hub_config.get_admin_panel_url(_FakeSettingsDB({'admin_panel_url': ''})) == ''
    assert hub_config.get_admin_panel_url(_FakeSettingsDB({'admin_panel_url': 'http://10.0.0.2:9443/'})) == 'http://10.0.0.2:9443/'  # privacy-audit: ignore
    with pytest.raises(ValueError):
        hub_config.get_admin_panel_url(_FakeSettingsDB({'admin_panel_url': 'ftp://panel.test'}))
    monkeypatch.setenv('HUB_ADMIN_PANEL_URL', 'panel.example.test')
    with pytest.raises(ValueError):
        hub_config.get_admin_panel_url()

    monkeypatch.delenv('HUB_NODE_NAME', raising=False)
    assert hub_config.get_node_display_name() == socket.gethostname() + ' (local)'
    monkeypatch.setenv('HUB_NODE_NAME', '新加坡节点')
    assert hub_config.get_node_display_name() == '新加坡节点'


def test_merge_workspaces_env_and_db(monkeypatch):
    """工作区列表保留内置项，支持环境变量与数据库覆盖/扩展，并默认锁定论文工作区。"""
    monkeypatch.delenv('HUB_WORKSPACES_JSON', raising=False)
    base = hub_config.merge_workspaces()
    assert [row['id'] for row in base] == [row['id'] for row in hub_config.DEFAULT_WORKSPACES]
    thesis = next(row for row in base if row['id'] == 'thesis')
    assert thesis['rule_lock'] is True and thesis['name'] == hub_config.DEFAULT_WORKSPACES[1]['name']

    monkeypatch.setenv('HUB_WORKSPACES_JSON', json.dumps([
        {'id': 'thesis', 'path': '/tmp/thesis', 'name': '论文'},
        {'id': 'lab', 'path': '/tmp/lab', 'description': '实验室'},
    ]))
    merged = hub_config.merge_workspaces([
        {'id': 'lab', 'path': '/tmp/lab', 'name': '实验室 2', 'rule_lock': True},
    ])
    thesis = next(row for row in merged if row['id'] == 'thesis')
    lab = next(row for row in merged if row['id'] == 'lab')
    assert thesis['name'] == '论文' and thesis['path'] == '/tmp/thesis' and thesis['rule_lock'] is True
    assert lab['name'] == '实验室 2' and lab['description'] == '实验室' and lab['rule_lock'] is True

    monkeypatch.setenv('HUB_WORKSPACES_JSON', json.dumps([
        {'id': 'thesis', 'path': '/tmp/thesis', 'rule_lock': False},
    ]))
    assert next(row for row in hub_config.merge_workspaces() if row['id'] == 'thesis')['rule_lock'] is False
    for raw in ('不是 JSON', '{}', json.dumps([{'id': '坏 id', 'path': '/tmp/x'}])):
        monkeypatch.setenv('HUB_WORKSPACES_JSON', raw)
        with pytest.raises(ValueError):
            hub_config.merge_workspaces()


def test_rule_lock_marker_lifecycle(workspace):
    """通用规则锁：标记文件生效、补充不补软链、继承被拒绝、可安全解除。"""
    info = ops.set_workspace_rule_lock(str(workspace), [], True)['workspace']
    assert info['rule_locked'] is True and info['is_protected_thesis'] is False
    marker = workspace / ops.RULE_LOCK_MARKER
    assert marker.is_file() and not marker.is_symlink()

    saved = ops.save_rules_content('workspace', '锁定补充', str(workspace), [])['workspace']
    assert saved['mode'] == 'missing' and saved['local_supplement'] == '锁定补充'
    assert not (workspace / 'AGENTS.md').exists()
    with pytest.raises(ValueError, match='该工作区已锁定独立规则'):
        ops.save_rules_content('workspace', '', str(workspace), [], 'inherit_global')

    assert ops.set_workspace_rule_lock(str(workspace), [], False)['workspace']['rule_locked'] is False
    assert not marker.exists()

    allowed = [{'name': '锁定区', 'path': str(workspace), 'rule_lock': True}]
    assert ops.inspect_rules_bundle(str(workspace), allowed)['workspace']['rule_locked'] is True
    marker.symlink_to(ops.GLOBAL_AGENTS_PATH)
    with pytest.raises(ValueError, match='软链'):
        ops.set_workspace_rule_lock(str(workspace), [], False)


def test_thesis_rule_lock_override(workspace):
    """allowed_workspaces 显式 rule_lock=False 可解除旧 thesis 路径的默认锁定。"""
    thesis = workspace.parent / 'thesis'
    thesis.mkdir()
    (thesis / 'own').write_text('论文')
    (thesis / 'AGENTS.md').symlink_to('own')
    default_info = ops.inspect_rules_bundle(thesis, [])['workspace']
    assert default_info['rule_locked'] is True and default_info['is_protected_thesis'] is True
    allowed = [{'name': '论文', 'path': str(thesis), 'rule_lock': False}]
    assert ops.inspect_rules_bundle(thesis, allowed)['workspace']['rule_locked'] is False
    result = ops.save_rules_content('workspace', '', thesis, allowed, 'inherit_global')
    assert result['workspace']['mode'] == 'inherited'
    assert (thesis / 'AGENTS.md').resolve() == ops.GLOBAL_AGENTS_PATH


def test_exit_router_reload_and_direct_fallback():
    """reload_exits 热更新出口并保留统计，默认直连出口随表变化。"""
    base = {
        'direct': {'id': 'direct', 'name': '直出', 'mode': 'direct'},
        'dead': {'id': 'dead', 'name': 'Dead', 'mode': 'socks5', 'upstream_host': '127.0.0.1', 'upstream_port': 19998},
    }
    router = LocalExitProxyRouter(port=0, exits=base)
    assert router.pty_exit_id == 'direct'
    router._stats['dead']['tx_bytes'] = 42
    router.pty_exit_id = 'dead'
    router.snapshot.value = [{'id': 'direct'}]

    router.reload_exits({'dead': dict(base['dead']), 'lan': {'id': 'lan', 'name': '局域网', 'mode': 'direct'}})
    assert set(router.exits) == {'dead', 'lan'} and router.pty_exit_id == 'dead'
    assert router._stats['dead']['tx_bytes'] == 42 and router._stats['lan']['tx_bytes'] == 0
    assert router.snapshot.value is None

    router.reload_exits({'lan': {'id': 'lan', 'name': '局域网', 'mode': 'direct'}})
    assert set(router.exits) == {'lan'} and router.pty_exit_id == 'lan'
    assert 'dead' not in router._stats
    with pytest.raises(ValueError):
        router.reload_exits({})


def test_http_upstream_proxy_exit():
    """mode='http' 出口通过上游 HTTP CONNECT 代理转发，失效时保持 fail-closed。"""
    async def _run():
        seen = {}

        async def echo(reader, writer):
            data = await reader.read(1024)
            writer.write(b'echo:' + data)
            await writer.drain()
            writer.close()

        async def proxy(reader, writer):
            head = await reader.readuntil(b'\r\n\r\n')
            line = head.split(b'\r\n', 1)[0].decode('latin-1')
            seen['line'] = line
            method, authority, _ver = line.split(' ', 2)
            if method != 'CONNECT':
                writer.write(b'HTTP/1.1 405 Method Not Allowed\r\n\r\n')
                await writer.drain()
                writer.close()
                return
            host, port = authority.rsplit(':', 1)
            up_reader, up_writer = await asyncio.open_connection(host, int(port))
            writer.write(b'HTTP/1.1 200 Connection Established\r\n\r\n')
            await writer.drain()

            async def pipe(src, dst):
                try:
                    while chunk := await src.read(4096):
                        dst.write(chunk)
                        await dst.drain()
                except Exception:
                    pass
                finally:
                    try:
                        dst.close()
                    except Exception:
                        pass

            await asyncio.gather(pipe(reader, up_writer), pipe(up_reader, writer))

        echo_server = await asyncio.start_server(echo, '127.0.0.1', 0)
        proxy_server = await asyncio.start_server(proxy, '127.0.0.1', 0)
        echo_port = echo_server.sockets[0].getsockname()[1]
        proxy_port = proxy_server.sockets[0].getsockname()[1]
        router = LocalExitProxyRouter(port=0, exits={
            'corp': {'id': 'corp', 'name': 'Corp', 'mode': 'http',
                     'upstream_host': '127.0.0.1', 'upstream_port': proxy_port, 'fail_closed': True},
        })
        await router.start()
        try:
            reader, writer = await asyncio.open_connection('127.0.0.1', router.port)
            auth = base64.b64encode(f'route_corp:{router.secret}'.encode()).decode()
            writer.write((
                f'CONNECT 127.0.0.1:{echo_port} HTTP/1.1\r\n'
                f'Host: 127.0.0.1:{echo_port}\r\n'
                f'Proxy-Authorization: Basic {auth}\r\n\r\n'
            ).encode())
            await writer.drain()
            head = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), timeout=5)
            assert b'200 Connection Established' in head
            writer.write(b'ping')
            await writer.drain()
            assert await asyncio.wait_for(reader.read(64), timeout=5) == b'echo:ping'
            writer.close()
        finally:
            await router.stop()
            echo_server.close()
            proxy_server.close()

        assert seen['line'] == f'CONNECT 127.0.0.1:{echo_port} HTTP/1.1'

        dead = LocalExitProxyRouter(port=0, exits={
            'dead_http': {'id': 'dead_http', 'name': 'Dead', 'mode': 'http',
                          'upstream_host': '127.0.0.1', 'upstream_port': 19997, 'fail_closed': True},
        })
        await dead.start()
        try:
            async with httpx.AsyncClient(proxy=dead.proxy_url_for('dead_http'), trust_env=False, timeout=3.0) as client:
                with pytest.raises(Exception):
                    await client.get('https://example.com')
            assert dead._stats['dead_http']['blocked_conns'] >= 1
        finally:
            await dead.stop()

    asyncio.run(_run())


def _seed_override_accounts(db, tmp_path, monkeypatch):
    """隔离账号目录与索引，用于验证会话级 subagent_override 的账号锁定语义。"""
    from modules import account_failover as af
    from modules import engine_accounts as ea

    home = tmp_path / 'override_home'
    home.mkdir(parents=True, exist_ok=True)
    for mod in (ea, af, harness, harness.cli):
        monkeypatch.setattr(mod, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(af, 'is_account_ready', lambda *a, **k: True)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: True)
    monkeypatch.setattr(harness, 'snap_mod', None)
    codex_a, codex_b = 'a' * 32, 'b' * 32
    wb_intl_a, wb_intl_b = 'c' * 32, 'd' * 32
    for eng, ids in (('codex', (codex_a, codex_b)), ('workbuddy', (wb_intl_a, wb_intl_b))):
        for ident in ids:
            (ea.ROOT / eng / ident).mkdir(parents=True, exist_ok=True)
    db.set_setting(ea.INDEX, {
        'codex': {
            'active': codex_a,
            'items': [{'id': codex_a, 'name': 'Codex A'}, {'id': codex_b, 'name': 'Codex B'}],
        },
        'workbuddy': {
            'active': wb_intl_a,
            'items': [
                {'id': wb_intl_a, 'name': 'WB Intl A', 'site': 'International'},
                {'id': wb_intl_b, 'name': 'WB Intl B', 'site': 'International'},
            ],
        },
    })
    return codex_a, codex_b, wb_intl_a, wb_intl_b


def test_thread_subagent_override_routing_and_cli(workspace, tmp_path, monkeypatch):
    """全局默认 agy 且存在陈旧环境变量时，会话 subagent_override 在全入口生效。"""
    from unittest.mock import AsyncMock

    db_path = tmp_path / 'override_route.sqlite'
    db = HubDatabase(db_path)
    monkeypatch.setattr(harness, 'DB_PATH', db_path)
    db.set_setting('ui_prefs', {
        'default_subagent': 'agy',
        'default_subagent_model': 'gemini-global',
        'default_subagent_effort': 'low',
    })
    db.set_setting('thread_model_choice:t_wb', {
        'subagent_override': {
            'harness': 'workbuddy_intl',
            'model': 'deepseek-v4.1-flash-sg',
            'effort': 'high',
            'account': '',
            'account_locked': False,
        },
    })
    monkeypatch.setenv('TAILAI_THREAD_ID', 't_wb')
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT', 'claude')
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT_MODEL', 'opus')
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT_EFFORT', 'max')
    monkeypatch.delenv('TAILAI_DEFAULT_SUBAGENT_ACCOUNT', raising=False)

    assert harness.resolve_default_subagent(db=db) == 'workbuddy_intl'
    assert harness.resolve_default_subagent(db=db, thread_id='t_other') == 'agy'
    assert harness.resolve_default_subagent('codex', db=db) == 'codex'

    cfg = harness.resolve_default_subagent_config(db)
    assert cfg == {
        'harness': 'workbuddy_intl',
        'model': 'deepseek-v4.1-flash-sg',
        'effort': 'high',
        'timeout': harness.SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout'],
        'review_rounds': 2,
    }
    routed = harness.resolve_routed_subagent_config(db)
    assert routed == dict(cfg, routing_reason='会话子代理覆盖')

    # 无覆盖会话仍优先全局 ui_prefs，不被陈旧 TAILAI_DEFAULT_SUBAGENT 覆盖。
    monkeypatch.setenv('TAILAI_THREAD_ID', 't_empty')
    assert harness.resolve_default_subagent(db=db) == 'agy'
    assert harness.resolve_routed_subagent_config(db)['routing_reason'] == '主力子代理默认路由'

    # 切回命中覆盖的会话验证 CLI main() 透传语义。
    monkeypatch.setenv('TAILAI_THREAD_ID', 't_wb')
    child = AsyncMock(return_value={'ok': True, 'formatted_report': '完成'})
    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '--cwd', str(workspace), '检查'])
    assert harness.main() == 0
    assert child.await_args.args[:5] == ('workbuddy_intl', '检查', str(workspace), 'auto', 'deepseek-v4.1-flash-sg')
    assert child.await_args.args[5] == 'high'
    assert child.await_args.kwargs['routing_reason'] == '会话子代理覆盖'
    assert child.await_args.kwargs['explicit_account'] is False
    assert child.await_args.kwargs['ignore_global_account_lock'] is True

    # 辅助函数兼容轻量桩、异常与畸形数据，不抛未捕获错误。
    class _BrokenDB:
        def get_setting(self, _key):
            raise RuntimeError('db busy')

    class _RawDB:
        def __init__(self, payload):
            self.payload = payload

        def get_setting(self, _key):
            return self.payload

    assert harness._resolve_thread_subagent_override(object(), 't_wb') == {}
    assert harness._resolve_thread_subagent_override(_BrokenDB(), 't_wb') == {}
    assert harness._resolve_thread_subagent_override(_RawDB({'subagent_override': {'harness': '  '}}), 't_wb') == {}
    assert harness._resolve_thread_subagent_override(_RawDB({'subagent_override': {'harness': 123}}), 't_wb') == {}
    assert harness._resolve_thread_subagent_override(_RawDB({'subagent_override': None}), 't_wb') == {}
    assert harness._resolve_thread_subagent_override(_RawDB('bad'), 't_wb') == {}
    db.close()


def test_thread_subagent_override_live_switch_and_clear(tmp_path, monkeypatch):
    """运行中途修改或清空 thread_model_choice:<tid> 后，下次解析立即实时生效。"""
    db_path = tmp_path / 'override_live.sqlite'
    db = HubDatabase(db_path)
    monkeypatch.setattr(harness, 'DB_PATH', db_path)
    db.set_setting('ui_prefs', {'default_subagent': 'agy'})
    monkeypatch.setenv('TAILAI_THREAD_ID', 't_live')
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT', 'claude')

    db.set_setting('thread_model_choice:t_live', {
        'subagent_override': {'harness': 'workbuddy_intl', 'model': 'm-wb', 'effort': 'high', 'account': '', 'account_locked': False},
    })
    first = harness.resolve_routed_subagent_config(db)
    assert first['harness'] == 'workbuddy_intl' and first['model'] == 'm-wb' and first['routing_reason'] == '会话子代理覆盖'

    db.set_setting('thread_model_choice:t_live', {
        'subagent_override': {'harness': 'droid', 'model': 'm-droid', 'effort': 'medium', 'account': '', 'account_locked': False},
    })
    second = harness.resolve_routed_subagent_config(db)
    assert second['harness'] == 'droid' and second['model'] == 'm-droid' and second['effort'] == 'medium'
    assert second['routing_reason'] == '会话子代理覆盖'

    # 清空会话覆盖后回落全局 ui_prefs，而非陈旧环境变量。
    db.set_setting('thread_model_choice:t_live', {'subagent_override': None})
    cleared = harness.resolve_routed_subagent_config(db)
    assert cleared['harness'] == 'agy' and cleared['routing_reason'] == '主力子代理默认路由'

    # 全局 ui_prefs 亦为空时，才回落 TAILAI_DEFAULT_SUBAGENT 环境变量兜底。
    db.set_setting('ui_prefs', {})
    assert harness.resolve_default_subagent(db=db) == 'claude'

    # strict=True 下无效会话引擎必须显式抛 ValueError，不静默回退。
    db.set_setting('thread_model_choice:t_live', {
        'subagent_override': {'harness': 'deleted_custom_engine', 'model': '', 'effort': '', 'account': '', 'account_locked': False},
    })
    with pytest.raises(ValueError):
        harness.resolve_default_subagent(db=db, strict=True)
    with pytest.raises(ValueError):
        harness.resolve_default_subagent_config(db, strict=True)
    with pytest.raises(ValueError):
        harness.resolve_routed_subagent_config(db, strict=True)
    assert harness.resolve_routed_subagent_config(db, strict=False)['routing_reason'] == '主力子代理默认路由'
    db.close()


def test_thread_subagent_override_account_lock_semantics(workspace, tmp_path, monkeypatch):
    """验证会话 override 中 account_locked=False / True / 缺省三种账号锁定语义与执行期行为。"""
    from unittest.mock import AsyncMock
    from modules import account_failover as af

    db_path = tmp_path / 'override_lock.sqlite'
    db = HubDatabase(db_path)
    monkeypatch.setattr(harness, 'DB_PATH', db_path)
    codex_a, codex_b, wb_intl_a, wb_intl_b = _seed_override_accounts(db, tmp_path, monkeypatch)
    monkeypatch.setenv('TAILAI_THREAD_ID', 't_lock')
    monkeypatch.delenv('TAILAI_DEFAULT_SUBAGENT', raising=False)
    monkeypatch.delenv('TAILAI_DEFAULT_SUBAGENT_ACCOUNT', raising=False)
    db.set_setting('ui_prefs', {
        'default_subagent': 'codex',
        'default_subagent_account': codex_b,
        'subagent_account_locks': {'codex': codex_b, 'workbuddy_intl': wb_intl_b},
        'subagent_auto_switch': True,
    })

    # 1) account_locked=False：跳过全局锁定与默认账号，Codex 不带锁定账号，CLI 与执行期均不被锁死。
    db.set_setting('thread_model_choice:t_lock', {
        'subagent_override': {'harness': 'codex', 'model': 'm-auto', 'effort': 'high', 'account': '', 'account_locked': False},
    })
    auto_cfg = harness.resolve_default_subagent_config(db)
    assert auto_cfg['harness'] == 'codex' and 'account' not in auto_cfg

    cli_child = AsyncMock(return_value={'ok': True, 'formatted_report': '完成'})
    monkeypatch.setattr(harness, 'run_harness_subagent', cli_child)
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '--cwd', str(workspace), '检查'])
    assert harness.main() == 0
    assert 'account' not in cli_child.await_args.kwargs
    assert cli_child.await_args.kwargs['explicit_account'] is False
    assert cli_child.await_args.kwargs['ignore_global_account_lock'] is True

    # 执行期真实走 _run_harness_subagent_once，确认未再被全局 get_subagent_locked_account 覆盖。
    lock_calls = []
    orig_lock_getter = af.get_subagent_locked_account

    def _spy_lock_getter(*args, **kwargs):
        lock_calls.append((args, kwargs))
        return orig_lock_getter(*args, **kwargs)

    monkeypatch.setattr(af, 'get_subagent_locked_account', _spy_lock_getter)
    spawn = asyncio.create_subprocess_exec

    async def fake_exec(*cmd, **kwargs):
        return await spawn(sys.executable, '-c', 'import sys;sys.stdin.read();print("完成")', **kwargs)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', fake_exec)
    auto_res = asyncio.run(harness._run_harness_subagent_once(
        'codex', '测试自动账号', str(workspace), 'auto', 'm-auto', 'high',
        db=db, exit_router=Router(), subagent_depth=0, explicit_account=False,
        ignore_global_account_lock=True,
    ))
    assert auto_res['ok'] is True and lock_calls == []
    assert auto_res.get('account', '') != codex_b

    # WorkBuddy 国际版在 account_locked=False 时跳过全局锁 wb_intl_b，自动按站点选活跃国际账号 wb_intl_a。
    monkeypatch.setattr(harness.ea, 'workbuddy_model_site', lambda _db, model: 'International' if model == 'deepseek-v4.1-flash-sg' else '')
    db.set_setting('thread_model_choice:t_lock', {
        'subagent_override': {'harness': 'workbuddy_intl', 'model': 'deepseek-v4.1-flash-sg', 'effort': 'high', 'account': '', 'account_locked': False},
    })
    wb_cfg = harness.resolve_default_subagent_config(db)
    assert wb_cfg['harness'] == 'workbuddy_intl' and wb_cfg['account'] == wb_intl_a

    # 2) account_locked=True + 非空 account：锁定该账号，不被全局锁定覆盖且关闭自动切号。
    db.set_setting('thread_model_choice:t_lock', {
        'subagent_override': {'harness': 'codex', 'model': 'm-lock', 'effort': 'high', 'account': codex_a, 'account_locked': True},
    })
    locked_cfg = harness.resolve_default_subagent_config(db)
    assert locked_cfg['account'] == codex_a

    cli_child.reset_mock()
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '--cwd', str(workspace), '锁定检查'])
    assert harness.main() == 0
    assert cli_child.await_args.kwargs['account'] == codex_a
    assert cli_child.await_args.kwargs['explicit_account'] is True
    assert 'ignore_global_account_lock' not in cli_child.await_args.kwargs
    assert cli_child.await_args.kwargs['routing_reason'] == '会话子代理覆盖'

    # 直接以空 harness 调 _run_harness_subagent_once：保持 codex_a 且禁用自动切号。
    switch_checks = []
    orig_auto_switch = af.is_auto_switch_enabled

    def _spy_auto_switch(*args, **kwargs):
        switch_checks.append(True)
        return orig_auto_switch(*args, **kwargs)

    monkeypatch.setattr(af, 'is_auto_switch_enabled', _spy_auto_switch)
    lock_calls.clear()
    locked_res = asyncio.run(harness._run_harness_subagent_once(
        '', '测试锁定账号', str(workspace), 'auto',
        db=db, exit_router=Router(), subagent_depth=0,
    ))
    assert locked_res['ok'] is True and locked_res.get('account') == codex_a
    assert lock_calls == [] and switch_checks == []

    # 3) 兼容旧覆盖数据（未显式设 account_locked）：非空 account 作为优先候选。
    db.set_setting('thread_model_choice:t_lock', {
        'subagent_override': {'harness': 'codex', 'account': codex_a},
    })
    assert harness.resolve_default_subagent_config(db)['account'] == codex_a
    db.close()


def test_thread_subagent_override_explicit_harness_and_priority(workspace, tmp_path, monkeypatch):
    """显式传 --harness 不受会话覆盖污染，且 model/effort 严格遵守五级优先级。"""
    from unittest.mock import AsyncMock

    db_path = tmp_path / 'override_priority.sqlite'
    db = HubDatabase(db_path)
    monkeypatch.setattr(harness, 'DB_PATH', db_path)
    _codex_a, _codex_b, _wb_intl_a, wb_intl_b = _seed_override_accounts(db, tmp_path, monkeypatch)
    monkeypatch.setenv('TAILAI_THREAD_ID', 't_prio')
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT', 'claude')
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT_MODEL', 'env-model')
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT_EFFORT', 'max')
    monkeypatch.delenv('TAILAI_DEFAULT_SUBAGENT_ACCOUNT', raising=False)

    db.set_setting('ui_prefs', {
        'default_subagent': 'agy',
        'default_subagent_model': 'gemini-default',
        'default_subagent_effort': 'low',
        'subagent_models': {
            'codex': {'model': 'gpt-codex', 'effort': 'medium'},
        },
    })
    db.set_setting('thread_model_choice:t_prio', {
        'subagent_override': {
            'harness': 'workbuddy_intl',
            'model': 'deepseek-v4.1-flash-sg',
            'effort': 'high',
            'account': wb_intl_b,
            'account_locked': True,
        },
    })

    # 显式传入 harness=codex：完全隔离会话 workbuddy_intl 覆盖的模型/深度/账号。
    explicit_cfg = harness.resolve_default_subagent_config(db, harness='codex')
    assert explicit_cfg == {
        'harness': 'codex',
        'model': 'gpt-codex',
        'effort': 'medium',
        'timeout': harness.SUBAGENT_RUNTIME_DEFAULTS['default_subagent_timeout'],
        'review_rounds': 2,
    }
    explicit_routed = harness.resolve_routed_subagent_config(db, harness='codex')
    assert explicit_routed['routing_reason'] == '显式指定模型参数'

    child = AsyncMock(return_value={'ok': True, 'formatted_report': '完成'})
    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '--cwd', str(workspace), '--harness', 'codex', '显式检查'])
    assert harness.main() == 0
    assert child.await_args.args[:6] == ('codex', '显式检查', str(workspace), 'auto', 'gpt-codex', 'medium')
    assert child.await_args.kwargs['routing_reason'] == '显式指定模型参数'
    assert child.await_args.kwargs['explicit_account'] is False
    assert 'account' not in child.await_args.kwargs
    assert 'ignore_global_account_lock' not in child.await_args.kwargs

    # 五级优先级验证：显式 > override > saved > global default（仅同引擎） > env。
    db.set_setting('thread_model_choice:t_prio', {
        'subagent_override': {'harness': 'workbuddy_intl', 'model': '', 'effort': '', 'account': '', 'account_locked': False},
    })
    cross = harness.resolve_default_subagent_config(db)
    assert cross['model'] == '' and cross['effort'] == ''

    prefs = db.get_setting('ui_prefs')
    prefs['subagent_models']['workbuddy_intl'] = {'model': 'wb-saved', 'effort': 'medium'}
    db.set_setting('ui_prefs', prefs)
    saved_hit = harness.resolve_default_subagent_config(db)
    assert saved_hit['model'] == 'wb-saved' and saved_hit['effort'] == 'medium'

    db.set_setting('thread_model_choice:t_prio', {
        'subagent_override': {'harness': 'workbuddy_intl', 'model': 'wb-override', 'effort': 'high', 'account': '', 'account_locked': False},
    })
    ov_hit = harness.resolve_default_subagent_config(db)
    assert ov_hit['model'] == 'wb-override' and ov_hit['effort'] == 'high'

    ex_hit = harness.resolve_default_subagent_config(db, model='wb-explicit', effort='xhigh')
    assert ex_hit['model'] == 'wb-explicit' and ex_hit['effort'] == 'xhigh'

    # 同引擎（override.harness == global_default == agy）时回落全局默认与环境变量兜底。
    db.set_setting('thread_model_choice:t_prio', {
        'subagent_override': {'harness': 'agy', 'model': '', 'effort': '', 'account': '', 'account_locked': False},
    })
    same_global = harness.resolve_default_subagent_config(db)
    assert same_global['model'] == 'gemini-default' and same_global['effort'] == 'low'

    db.set_setting('ui_prefs', {'default_subagent': 'agy'})
    same_env = harness.resolve_default_subagent_config(db)
    assert same_env['model'] == 'env-model' and same_env['effort'] == 'max'
    db.close()
