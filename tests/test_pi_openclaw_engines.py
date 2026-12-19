import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from modules import cli_runners as cli, embedded_engines as engines, engine_accounts as accounts
from modules import subagent_harness as harness
from modules.config import ENGINE_SPECS
from modules.pty_manager import valid_embedded_login
from modules.usage_core import QuotaInspector


@pytest.mark.parametrize('engine,login', [('pi', 'pi'), ('openclaw', 'openclaw configure')])
def test_registration_and_account_isolation(tmp_path, monkeypatch, engine, login):
    spec = ENGINE_SPECS[engine]
    assert (spec['id'], Path(spec['binary']).name, spec['login_cmd']) == (engine, engine, login)
    monkeypatch.setattr(accounts, 'ROOT', tmp_path / 'accounts')
    for account in ('1' * 32, '2' * 32):
        home = accounts.ROOT / engine / account
        home.mkdir(parents=True)
        env = accounts.environment(dict(HOME=str(tmp_path), PI_CODING_AGENT_DIR='/old',
            OPENCLAW_STATE_DIR='/old', OPENCLAW_CONFIG_PATH='/old/config', EXAMPLE_TOKEN='旧账号'), engine, account)  # privacy-audit: ignore
        assert env['HOME'] == str(home) and 'EXAMPLE_TOKEN' not in env
        if engine == 'pi':
            assert env['PI_CODING_AGENT_DIR'] == str(home / '.pi/agent')
            assert 'OPENCLAW_STATE_DIR' not in env and 'OPENCLAW_CONFIG_PATH' not in env
        else:
            assert env['OPENCLAW_STATE_DIR'] == str(home / '.openclaw')
            assert env['OPENCLAW_CONFIG_PATH'] == str(home / '.openclaw/openclaw.json')
            assert 'PI_CODING_AGENT_DIR' not in env


@pytest.fixture
def native(tmp_path, monkeypatch):
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    binary = tmp_path / 'native'
    binary.write_text(f'#!{sys.executable}\n' + '''import json, os, sys
from pathlib import Path
home = Path(os.environ['HOME'])
args = sys.argv[1:]
if args == ['config', 'get', 'agents.defaults.workspace', '--json']:
    print((home / 'default').read_text())
elif args == ['agents', 'list', '--json']:
    print((home / 'agents').read_text())
else:
    (home / 'invocation').write_text(json.dumps(args))
    print('测试回答')
''')
    binary.chmod(0o700)
    for engine in ('pi', 'openclaw'):
        monkeypatch.setitem(ENGINE_SPECS[engine], 'binary', str(binary))
    (tmp_path / 'default').write_text(json.dumps('~/workspace'))
    (tmp_path / 'agents').write_text(json.dumps([{'workspace': str(workspace)}]))
    return str(binary), {'HOME': str(tmp_path)}, str(workspace)


@pytest.mark.parametrize('invalid', [None, '不同', '缺少配置', '缺少字段', '空列表', '符号链接越界', '相对路径'])
def test_workspace_boundary(native, tmp_path, invalid):
    binary, env, workspace = native
    if invalid is None:
        engines.check_workspace(binary, env, workspace)
        return
    link = Path(workspace) / 'link'
    link.symlink_to(tmp_path, target_is_directory=True)
    if invalid == '缺少配置':
        (tmp_path / 'default').unlink()
    else:
        rows = {'不同': [{'workspace': str(tmp_path)}], '缺少字段': [{}], '空列表': [],
                '符号链接越界': [{'workspace': str(link)}], '相对路径': [{'workspace': '.'}]}[invalid]
        (tmp_path / 'agents').write_text(json.dumps(rows))
    with pytest.raises(ValueError, match='OpenClaw 未执行.*工作区'):
        engines.check_workspace(binary, env, workspace)


@pytest.mark.parametrize('engine', ['pi', 'openclaw'])
@pytest.mark.parametrize('mode', ['plan', 'auto'])
def test_commands(native, engine, mode):
    binary, env, workspace = native
    prompt = '-测试 空格'
    expected = [binary] + (['-p', '--mode', 'json'] if engine == 'pi' else ['agent', '--local'])
    expected += ['--session-id', 'session']
    if mode == 'plan' and engine == 'pi':
        expected += ['--tools', 'read,grep,find,ls', '--no-mcp']
    expected += ['--model', 'model', '--thinking', 'high']
    expected += ['--'] if engine == 'pi' else ['--json', '--message']
    for build in (engines.command, cli.build_cli_command):
        argv, stdin = build(engine, prompt, workspace, 'model', 'high', mode, 'session', env=env)
        assert argv[:-1] == expected and stdin is None
        assert argv[-1].endswith(prompt) and ('只读规划' in argv[-1]) == (mode == 'plan')
        if engine == 'pi' and mode == 'plan':
            # 只读规划必须保留读取工具，且不得启用 bash/edit/write 等写工具。
            tools = argv[argv.index('--tools') + 1].split(',')
            assert tools == ['read', 'grep', 'find', 'ls']
            assert '--no-tools' not in argv and '--no-mcp' in argv
            assert not {'bash', 'edit', 'write'} & set(tools)
            assert argv[-1].startswith('只读规划：仅可使用只读工具查阅并分析，')


@pytest.mark.parametrize('engine', ['pi', 'openclaw'])
def test_native_events(engine):
    acc = cli.StreamTurnAccumulator(engine)

    def feed(kind, **fields):
        return acc.feed_line(json.dumps(dict(type=kind, **fields)))

    assert feed('session', id='sid') == {'session'} and acc.session_id == 'sid'
    feed('message_start')
    for index, (kind, text) in enumerate([('thinking', '思考'), ('text', '正文')]):
        feed('message_update', assistantMessageEvent=dict(type=kind+'_delta', delta=text, contentIndex=index))
    feed('message_end', message=dict(role='assistant', content=[dict(type='thinking', thinking='思考'),
        dict(type='text', text='正文')], usage=dict(input=10, cacheRead=2, cacheWrite=1, output=4)))
    assert (acc.content, acc.thinking) == ('正文', '思考')
    assert (acc.input_tokens, acc.cached_tokens, acc.output_tokens, acc.saw_exact_usage) == (13, 2, 4, True)
    tool = dict(toolName='读取', toolCallId='call')
    assert feed('tool_execution_start', **tool, args={'path': '文件'}) == {'tools'}
    feed('tool_execution_update', **tool, partialResult='部分')
    assert acc.tool_events[0]['status'] == 'running' and '部分' in acc.tool_events[0]['output']
    feed('tool_execution_end', **tool, result='完成')
    item, = acc.tool_events
    assert (item['id'], item['title'], item['status']) == ('call', '读取', 'done')
    assert '文件' in item['detail'] and '完成' in item['output']
    assert acc.feed_line('纯文本') == {'content'} and acc.content.endswith('纯文本\n')
    assert engines.event(acc, dict(type='error', error={'message': '失败'})) == {'errors'}
    assert acc.errors == ['失败']


def test_openclaw_pretty_result():
    acc = cli.StreamTurnAccumulator('openclaw')
    result = dict(payloads=[dict(text='回答'), dict(isReasoning=True, text='推理'), dict(isError=True, text='错误')],
                  meta=dict(agentMeta=dict(sessionId='native', usage=dict(input=4, cacheRead=1, output=3))))
    lines = json.dumps(dict(result=result), indent=2).splitlines()
    for line in lines[:-1]:
        assert not acc.feed_line(line)
    assert acc.feed_line(lines[-1]) == {'thinking', 'content', 'usage', 'session', 'errors'}
    assert (acc.content, acc.thinking, acc.errors, acc.session_id) == ('回答', '推理', ['错误'], 'native')
    assert (acc.input_tokens, acc.cached_tokens, acc.output_tokens) == (5, 1, 3)


@pytest.mark.parametrize('engine,blocked', [('pi', False), ('openclaw', False), ('openclaw', True)])
def test_harness_plan(native, tmp_path, monkeypatch, engine, blocked):
    _, env, workspace = native
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: (env.copy(), None))
    monkeypatch.setattr(harness, 'DB_PATH', tmp_path / 'unused.db')
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *_: 'direct')
    if blocked:
        (tmp_path / 'default').write_text(json.dumps(str(tmp_path)))
    report = asyncio.run(harness.run_harness_subagent(engine, '测试', workspace, 'plan', subagent_depth=0))
    invocation = tmp_path / 'invocation'
    if blocked:
        assert not report['ok'] and '工作区' in report['error'] and not invocation.exists()
    else:
        assert report['ok'] and '测试回答' in report['formatted_report']
        args = json.loads(invocation.read_text())
        assert args[args.index('--session-id') + 1] and '只读规划' in args[-1]
        if engine == 'pi':
            assert args[-5:-1] == ['--tools', 'read,grep,find,ls', '--no-mcp', '--']
            assert '--no-tools' not in args
            assert not {'bash', 'edit', 'write'} & set(args[args.index('--tools') + 1].split(','))
        else:
            assert args[-3:-1] == ['--json', '--message']


@pytest.mark.parametrize('engine,allowed,denied', [
    ('pi', ['pi', 'pi auth login provider-1'], ['pi; id', 'pi auth login -x', 'pi auth login x && id']),
    ('openclaw', ['openclaw configure'], ['openclaw configure; id', 'openclaw configure --extra'])])
def test_login(engine, allowed, denied):
    assert all(valid_embedded_login(engine, command) for command in allowed)
    assert not any(valid_embedded_login(engine, command) for command in denied)


@pytest.mark.parametrize('engine,directory', [('pi', '.pi/agent'), ('openclaw', '.openclaw')])
def test_quota_status_only(tmp_path, monkeypatch, engine, directory):
    inspector = QuotaInspector(None)
    monkeypatch.setattr(inspector, '_home', lambda _: tmp_path)
    binary = tmp_path / f'{engine}-test-binary'
    binary.write_text('#!/bin/sh\nexit 0\n')
    binary.chmod(0o700)
    monkeypatch.setitem(ENGINE_SPECS[engine], 'binary', str(binary))
    for expected in ('尚未检测到配置目录', '检测到配置目录，但尚未检测到有效登录凭据'):
        card = inspector._local_card(engine)
        assert card['engine'] == engine and expected in card['note']
        assert card['display_mode'] == 'status' and card['windows'] == []
        assert not card['logged_in'] and not card['can_query_live']
        assert not engines.has_local_auth(engine, tmp_path)
        (tmp_path / directory).mkdir(parents=True, exist_ok=True)


SECRET = 'unit-test-only-marker'


@pytest.mark.parametrize('engine,file,config,valid', [
    ('pi', '.pi/agent/auth.json', {'demo': {field: SECRET}}, True)
    for field in ('access', 'key', 'refresh', 'apiKey', 'token')
] + [
    ('pi', '.pi/agent/auth.json', {'demo': SECRET}, True),
    ('pi', '.pi/agent/models.json', {'providers': {'demo': {'baseUrl': SECRET}}}, True),
    ('pi', '.pi/agent/models.json', {'providers': {'demo': {'apiKey': SECRET}}}, True),
    ('pi', '.pi/agent/models.json', {'providers': {'demo': {}}}, False),
    ('pi', '.pi/agent/auth.json', {'demo': {'key': '  '}}, False),
    ('pi', '.pi/agent/auth.json', None, False),
    ('openclaw', '.openclaw/auth-profiles.json', {'token': SECRET}, True),
    ('openclaw', '.openclaw/agents/main/agent/auth-profiles.json', {'profiles': {'a': {'key': SECRET}}}, True),
    ('openclaw', '.openclaw/auth-profiles.json', {'profiles': {'a': {'type': 'oauth'}}}, False),
    ('openclaw', '.openclaw/openclaw.json', {'auth': {'profiles': {'a': {'provider': 'demo'}}}}, True),
    ('openclaw', '.openclaw/openclaw.json', {'models': {'providers': {'a': {'baseUrl': SECRET}}}}, True),
    ('openclaw', '.openclaw/openclaw.json', {'env': {'A_API_KEY': SECRET}}, True),
    ('openclaw', '.openclaw/openclaw.json', {'env': {'A_TOKEN': SECRET}}, True),
    ('openclaw', '.openclaw/openclaw.json', {'env': {'A_TOKEN': ' ', 'OTHER': SECRET}}, False),
    ('openclaw', '.openclaw/openclaw.json', None, False),
])
def test_auth_files(tmp_path, engine, file, config, valid):
    path = tmp_path / file
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(config) if config is not None else '{')
    state = engines.status(engine, tmp_path)
    assert engines.has_local_auth(engine, tmp_path) is cli.has_local_auth(tmp_path, engine) is valid
    assert state['logged_in'] is valid and SECRET not in json.dumps(state)
    if engine == 'pi' and valid:
        assert 'demo' in state['note']
    if not valid:
        assert state['note'] == '检测到配置目录，但尚未检测到有效登录凭据'


PI_ROW = 'local-demo  demo-model  128K  16.4K  no  no'
CLAW_ROW = {'key': 'local-demo/demo-model', 'name': 'Demo', 'tags': ['configured']}


def test_parse_models():
    table = '\n'.join(['Warning: ignored', 'provider model context max-out thinking images', PI_ROW, PI_ROW])
    model = dict(id=CLAW_ROW['key'], label=CLAW_ROW['key'], tag='local-demo')
    assert engines.parse_pi_models(table) == [model]
    assert engines.parse_openclaw_models(json.dumps({'models': [None, {}, CLAW_ROW, CLAW_ROW]})) == [dict(model, label='Demo')]
    for output in ('', 'warning', '{}', '[]', '{"models":{}}'):
        assert engines.parse_openclaw_models(output) == engines.parse_pi_models(output) == []


@pytest.mark.parametrize('command', ['pi --list-models', 'openclaw configure', 'openclaw onboard',
                                     'openclaw models status', 'openclaw models list'])
def test_exact_commands(command):
    engine = command.split()[0]
    assert valid_embedded_login(engine, command)
    for suffix in (' --extra', '; id', '\nid', '$(id)', ' | cat', ' && id', '>out'):
        assert not valid_embedded_login(engine, command + suffix)


def test_harness_local_state(tmp_path, monkeypatch):
    monkeypatch.setattr(harness, 'HOME_DIR', tmp_path)
    monkeypatch.setattr(accounts, 'HOME_DIR', tmp_path)
    monkeypatch.setattr(harness, 'DB_PATH', tmp_path / 'absent')
    for engine in ('pi', 'openclaw'):
        binary = tmp_path / f'{engine}-test-binary'
        binary.write_text('#!/bin/sh\nexit 0\n')
        binary.chmod(0o700)
        monkeypatch.setitem(ENGINE_SPECS[engine], 'binary', str(binary))
    assert {'.node24', '.node24-global'} <= harness._SKIP_DIRS
    for alias in ('claw', 'open-claw'):
        assert harness.resolve_harness_spec(alias)[0] == 'openclaw'
    for valid in (False, True):
        states = {row['id']: row for row in harness.list_available_harnesses()}
        assert all(states[engine]['logged_in'] is valid for engine in ('pi', 'openclaw'))
        if not valid:
            for file, data in [('.pi/agent/auth.json', {'demo': SECRET}), ('.openclaw/auth-profiles.json', {'key': SECRET})]:
                path = tmp_path / file
                path.parent.mkdir(parents=True)
                path.write_text(json.dumps(data))


def test_refresh_models(tmp_path, monkeypatch):
    settings = {}
    db = SimpleNamespace(get_setting=settings.get, set_setting=settings.__setitem__)
    manager = SimpleNamespace(db=db, exit_router=SimpleNamespace(build_cli_env=lambda env, *args, **kw: env))
    account = '1' * 32
    monkeypatch.setattr(accounts, 'ROOT', tmp_path)
    monkeypatch.setattr(accounts, 'active', lambda db, engine: account if engine in ('pi', 'openclaw') else accounts.DEFAULT)
    monkeypatch.setattr(cli, 'HOME_DIR', tmp_path)
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(tmp_path)}, None))
    calls = []
    success = True

    async def spawn(binary, *args, **options):
        engine = Path(binary).name
        assert options['stdin'] == asyncio.subprocess.DEVNULL
        output = ''
        if engine in ('pi', 'openclaw'):
            calls.append(engine)
            assert args == (('--list-models',) if engine == 'pi' else ('models', 'list', '--json'))
            assert options['env']['HOME'] == str(tmp_path / engine / account)
            output = PI_ROW if engine == 'pi' else json.dumps({'models': [CLAW_ROW]})

        async def communicate():
            return output.encode(), b''
        return SimpleNamespace(returncode=0 if success else 1, communicate=communicate)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', spawn)

    def refresh():
        rows = asyncio.run(cli.ThreadRunManager._refresh_engines(manager))
        return {row['id']: row for row in rows if row['id'] in ('pi', 'openclaw')}

    rows = refresh()
    assert not calls and not any(row['logged_in'] for row in rows.values())
    paths = []
    for engine, file, data in [('pi', '.pi/agent/auth.json', {'demo': SECRET}),
                               ('openclaw', '.openclaw/auth-profiles.json', {'key': SECRET})]:
        monkeypatch.setitem(ENGINE_SPECS[engine], 'binary', str(tmp_path / engine / 'bin' / engine))
        binary = Path(ENGINE_SPECS[engine]['binary'])
        binary.parent.mkdir(parents=True)
        binary.touch(mode=0o700)
        path = tmp_path / engine / account / file
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps(data))
        paths.append(path)
    for success in (True, False):
        calls.clear()
        rows = refresh()
        assert sorted(calls) == ['openclaw', 'pi']
        for engine, row in rows.items():
            preset_models = row['preset_models']
            preset_ids = [model['id'] for model in preset_models]
            default_id = ENGINE_SPECS[engine]['preset_models'][0]['id']
            assert row['logged_in']
            assert preset_ids[0] == default_id
            assert CLAW_ROW['key'] in preset_ids[1:]
            assert preset_ids.count(CLAW_ROW['key']) == 1
            key = f'{engine}_last_discovered_models'
            cached = settings[accounts.scoped(key, account)]
            assert len(cached) == 1 and cached[0]['id'] == CLAW_ROW['key'] and key not in settings
            assert ('缓存' in row['auth_detail']) is not success
    for path in paths:
        path.unlink()
    calls.clear()
    assert all(not row['logged_in'] and '缓存' in row['auth_detail'] for row in refresh().values())
    assert not calls
