import asyncio
import json
from collections import deque
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient
from modules import cli_runners, custom_providers as providers, slash_commands, subagent_harness, subagent_snapshot
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.codex_server import compact_codex_thread, run_codex_server
from modules.turn_control import TurnControl
from modules.context_bridge import apply_checkpoint, prepare_turn_context
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


def test_compact_and_usage(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'slash.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    tid = db.create_thread(preferred_engine='codex')['id']
    monkeypatch.setattr(runner, 'native_compact', AsyncMock(side_effect=RuntimeError('不可用')))
    url = f'/api/threads/{tid}'
    with TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': '100.64.0.0'}) as c:
        assert '没有需要压缩' in c.post(url+'/compact').json()['message']
        for i, source in enumerate(['reported', 'mixed', 'estimated']):
            db.add_message(tid, 'user', '问题'+str(i))
            mid = db.add_message(tid, 'assistant', 'a'*300+'旧正文中段'+'z'*300)['id']
            db.update_message(mid, input_tokens=10, output_tokens=3, stage_metrics={'usage_source': source})
        assert c.get(url+'/usage').json() == dict(turns=3, reported_turns=1, reported_tokens=13)
        original = db.list_messages(tid)
        db.update_thread(tid, engine_sessions={'codex': {'session_id': 'old', 'synced_msg_id': mid}})
        assert c.post(url+'/compact').status_code == 200
        runner.native_compact.assert_awaited_once()
        checkpoint = db.compact_checkpoint(tid)
        event, = c.get(url).json()['compact_events']
        assert event['after_msg_id'] == mid and event['mode'] == 'web_fallback' and event['summary']
        assert db.get_thread(tid)['engine_sessions'] == {}
        assert db.list_messages(tid) == original
        context = apply_checkpoint(original, checkpoint)
        assert context[1:] == original[2:]
        plan = prepare_turn_context(context, {}, 'codex', '继续', '/tmp')
        assert plan.final_prompt.count('旧正文中段') == 2 and '摘录摘要' in plan.final_prompt
        assert '没有需要压缩' in c.post(url+'/compact').json()['message']
        monkeypatch.setattr(runner, 'is_running', lambda _: True)
        assert c.post(url+'/compact').status_code == 409
        db.truncate_messages(tid, original[1]['id'])
        assert not db.compact_checkpoint(tid)
        assert not db.list_compact_events(tid)


@pytest.mark.parametrize('outcome', ['done','cancelled','deleted'])
def test_compact_lifecycle(hub, monkeypatch, outcome):
    db, runner, client = hub
    tid = db.create_thread(preferred_engine='codex')['id']
    db.update_thread(tid, engine_sessions={'codex':{'session_id':'sid'}})
    broadcasts, global_events = [], []
    monkeypatch.setattr(runner, '_broadcast', lambda target, event: broadcasts.append((target,event)))
    monkeypatch.setattr(runner, 'broadcast_global', global_events.append)
    monkeypatch.setattr(db, 'save_compact_checkpoint', Mock(side_effect=AssertionError('不应写入网页摘录')))
    if outcome != 'done':
        monkeypatch.setattr(db, 'add_compact_event', Mock(side_effect=AssertionError('不应写入压缩事件')))

    async def native(thread, engine, sid, instructions):
        runner.report_compact_progress(tid, '原生工具处理中')
        if outcome == 'cancelled':
            runner._cancelled_threads.add(tid)
            raise RuntimeError('用户取消')
        if outcome == 'deleted':
            db.delete_thread(tid)
        return sid, '已整理摘要'

    monkeypatch.setattr(runner, 'native_compact', native)
    response = client.post(f'/api/threads/{tid}/compact')
    assert response.status_code == 200 and not runner.is_running(tid) and tid not in runner._compacting_meta
    result = response.json()
    assert all(target == tid for target, _ in broadcasts)
    started, progress, *done = [event for _, event in broadcasts]
    meta = started['compacting_meta']
    assert meta == dict(engine='codex', phase='正在准备压缩', started_at=result['started_at'])
    assert started == dict(type='compact_started', thread_id=tid, compacting_meta=meta)
    assert progress == dict(type='compact_progress', thread_id=tid, compacting_meta=dict(meta,phase='原生工具处理中'))
    if outcome == 'deleted':
        assert not done and len(global_events)==1 and db.get_thread(tid) is None
        return
    final, = done
    assert final['type']=='compact_done' and final['thread']['id']==tid and not final['thread']['compacting']
    assert final['result']==result and final['event']==result['event'] and final['compact_events']==result['compact_events']
    if outcome == 'cancelled':
        assert result['mode']=='cancelled' and result['compacted'] is False
        assert not db.compact_checkpoint(tid) and not db.list_compact_events(tid)
    else:
        assert result['event']['summary']=='已整理摘要' and result['compact_events']==[result['event']]


@pytest.mark.parametrize('kind', ['CHECKPOINT','compaction','context_compaction'])
@pytest.mark.parametrize('state,status', [('RUNNING','running'),('DONE','done'),('ERROR','error'),('FAILED','error'),('CANCELLED','error')])
def test_agy_compaction_step(kind, state, status):
    acc = StreamTurnAccumulator('agy')
    summary = '摘'*150+'\n详细说明'
    acc.feed_line(json.dumps(dict(type='step_update',step_update=dict(step_type=kind,state=state,summary=summary))))
    tool, = acc.tool_events
    assert tool['status']==status and tool['detail']==summary[:120] and tool['output']==acc.compact_summary==summary
    if status=='error':
        assert tool['title']=='上下文压缩失败'


def test_claude_and_codex_compaction():
    acc = StreamTurnAccumulator('claude')
    acc.feed_line(json.dumps(dict(type='system',status='compacting',compact_metadata='无元数据')))
    assert acc.tool_events[0]['status']=='running'
    acc.feed_line(json.dumps(dict(type='system',subtype='compact_boundary',summary='摘要',compact_metadata=dict(trigger='auto',pre_tokens=185000))))
    tool, = acc.tool_events
    assert tool['detail']=='触发：auto · 压缩前 185,000 Token' and tool['output']=='摘要' and tool['status']=='done'
    acc = StreamTurnAccumulator('codex')
    acc.feed_line(json.dumps(dict(type='context_compaction',summary='第一行\n第二行')))
    tool, = acc.tool_events
    assert tool['detail']=='第一行' and tool['output']=='第一行\n第二行' and tool['title']=='已压缩上下文'


def test_slash_engine_frontend(tmp_path):
    import subprocess
    from pathlib import Path
    script = Path(__file__).with_name('slash_engines.cjs')
    # 脚本在 Node vm 中模拟浏览器，需显式提供该环境已有的微任务全局。
    source = script.read_text(encoding='utf-8').replace(
        'const ctx={performance,', 'const ctx={queueMicrotask,performance,').replace(
        'body:{appendChild(){}}', 'body:{dataset:{},classList:{toggle(){},add(){},remove(){}},appendChild(){}}')
    source = f'const __dirname={json.dumps(str(script.parent))};\n' + source
    subprocess.run(['node', '-e', source], check=True, timeout=10)


@pytest.fixture
def hub(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path/'db')
    db.set_setting('custom_workspaces', [{'path': str(tmp_path)}])
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True}))
    monkeypatch.setattr(router, 'build_cli_env', lambda env, *args, **kw: env)
    monkeypatch.setattr(cli_runners, 'get_runner_user_env', lambda: ({'HOME':str(tmp_path)}, None))
    with TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000),
                    headers={'X-Real-IP':'100.64.0.0'}) as client:
        yield db, runner, client


def test_catalog_and_discovery(hub, tmp_path, monkeypatch):
    db, _, client = hub
    home = tmp_path/'home'
    monkeypatch.setattr(slash_commands, 'HOME_DIR', home)
    for path in ['.agents/skills/local/SKILL.md', '.agents/skills/swarm_monitor/SKILL.md',
                 '.local/share/kdocs-skill/SKILL.md', '.claude/commands/nested/check.md']:
        dest = home/path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text('# 测试')
    (home/'.agents/skills/kdocs').symlink_to(home/'.local/share/kdocs-skill')
    (home/'.agents/skills/unknown').symlink_to(home/'.local/share/kdocs-skill')
    outside = tmp_path/'outside.md'
    outside.write_text('---\nname: escaped-command\n---\n')
    (home/'.claude/commands/link.md').symlink_to(outside)
    key = slash_commands.scope(db, 'claude', tmp_path)
    StreamTurnAccumulator('claude', scope_key=key).feed_line(json.dumps(dict(type='system', subtype='init',
        slash_commands=['remote','../escape'], skills=['live-skill'])))
    response = client.get('/api/slash-commands', params=dict(engine='claude', workspace_dir=str(tmp_path))).json()
    sources = {row['name']:row['source'] for row in response['commands']}
    assert response['discovery']['runtime']
    assert {name:sources[name] for name in ['/local','/nested:check','/remote','/live-skill']} == {
        '/local':'skill','/nested:check':'skill','/remote':'native','/live-skill':'skill'}
    # 目录只包含上游原生命令与技能，不再混入 Hub 自造网页或终端命令。
    assert not {'/diff', '/login', '/logout', '/new', '/help', '/model', '/usage'} & sources.keys()
    assert all(row['source'] in ('native', 'skill') and row['execution'] != 'terminal_only'
               for row in response['commands'])
    assert not {'/unknown', '/../escape', '/escaped-command', '/link'} & sources.keys()
    assert '/swarm_monitor' in sources
    agy = client.get('/api/slash-commands', params=dict(engine='agy', workspace_dir=str(tmp_path)))
    assert agy.status_code == 200
    assert '/swarm_monitor' not in {row['name'] for row in agy.json()['commands']}
    for driver in ['claude','codex','kimi','agy']:
        account_home = tmp_path/'account' if driver=='agy' else home
        rows = slash_commands.catalog((driver,driver,str(account_home),str(tmp_path)))['commands']
        assert '/kdocs' in {row['name'] for row in rows}
        if driver == 'agy':
            assert '/swarm_monitor' not in {row['name'] for row in rows}
    assert client.get('/api/slash-commands', params=dict(engine='claude', workspace_dir='/etc')).status_code == 400


@pytest.mark.parametrize('engine', ['codex','agy'])
def test_native_compact_route(hub, tmp_path, monkeypatch, engine):
    db, runner, client = hub
    tid = db.create_thread(workspace_dir=str(tmp_path), preferred_engine=engine)['id']
    db.save_compact_checkpoint(tid, 5, '旧摘要')
    sessions = {engine:{'session_id':'old','synced_msg_id':6}}
    db.update_thread(tid, engine_sessions=sessions)
    async def compact(*args):
        assert args[1:] == (engine,'old','保留结论') and runner.is_running(tid)
        return 'old','新摘要'
    monkeypatch.setattr(runner,'native_compact',compact)
    url = f'/api/threads/{tid}/compact'
    response = client.post(url,json={'instructions':'保留结论'})
    assert response.status_code == 200 and response.json()['mode'] == 'native'
    assert not db.compact_checkpoint(tid) and db.get_thread(tid)['engine_sessions'] == sessions
    monkeypatch.setattr(runner,'native_compact', AsyncMock(side_effect=RuntimeError('未完成')))
    response = client.post(url)
    assert 'content-type' not in response.request.headers and response.status_code == 200
    result = response.json()
    assert result['mode']=='web_fallback' and result['reason']
    assert client.post(url,json={'fallback_web':False}).status_code==409 and not runner.is_running(tid)


@pytest.mark.parametrize('prompt', ['/compact','/compact-new','/review','/review 关注并发安全'])
def test_codex_stdio(tmp_path, prompt, monkeypatch):
    requests, frames = [], deque()

    def emit(**message):
        frames.append(json.dumps(message).encode() + b'\n')

    def write(line):
        msg = json.loads(line)
        requests.append(msg)
        method = msg['method']
        if method == 'initialized':
            return
        result = {}
        if method == 'thread/resume':
            result = {'thread': {'id': 'sid'}}
        elif method == 'thread/compact/start':
            if prompt == '/compact-new':
                for phase in ('started','completed'):
                    emit(method='item/'+phase,params={'threadId':'sid','item':{'type':'contextCompaction','summary':'摘要'}})
            else:
                emit(method='thread/compacted', params={'threadId':'sid','summary':'摘要'})
        elif method == 'review/start':
            result = {'turn': {'id': 'turn'}, 'reviewThreadId': 'sid'}
            if prompt=='/review':
                emit(method='thread/compacted', params={'threadId':'sid','summary':'旧协议摘要'})
            else:
                for phase in ('started','completed'):
                    emit(method='item/'+phase,params={'threadId':'sid','turnId':'turn','item':{'type':'contextCompaction','summary':'摘要'}})
            emit(method='item/completed',params={'threadId':'sid','turnId':'turn','item':{'id':'i','type':'exitedReviewMode','review':'审查结果'}})
            emit(method='turn/completed',params={'threadId':'sid','turn':{'id':'turn','status':'completed'}})
        emit(id=msg['id'], result=result)

    proc = Mock()
    proc.pid = None
    proc.returncode = None
    proc.stdin.write.side_effect = write
    proc.stdout.readline = AsyncMock(side_effect=frames.popleft)
    proc.stderr.read = AsyncMock(return_value=b'')
    proc.wait = AsyncMock(return_value=0)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(return_value=proc))
    registered = []
    opts = dict(binary='fake-cli',env={},workspace=str(tmp_path),preexec=None,register=registered.append)
    if prompt.startswith('/compact'):
        phases = []
        assert asyncio.run(compact_codex_thread(session_id='sid',on_status=phases.append,**opts))==('sid','摘要')
        assert phases == (['正在压缩上下文'] if prompt=='/compact-new' else [])
        final = 'thread/compact/start'
    else:
        acc, rc, err = asyncio.run(run_codex_server(prompt=prompt,model='',effort='',permission='plan',resume='sid',
            attachments=[],control=TurnControl(1,'app-server',lambda _:None),acc=StreamTurnAccumulator('codex'),progress=lambda:None,**opts))
        assert not rc and not err and acc.content=='审查结果'
        assert acc.compact_summary and acc.tool_events[0]['title']=='已压缩上下文'
        final = 'review/start'
    assert [req['method'] for req in requests]==['initialize','initialized','thread/resume',final]
    assert requests[2]['params']['cwd'] == str(tmp_path) and requests[2]['params']['threadId'] == 'sid'
    assert requests[-1]['params']['threadId']=='sid' and registered == [proc] and not frames
    proc.wait.assert_awaited_once()
    if final=='review/start':
        assert requests[-1]['params']['target']==(dict(type='uncommittedChanges') if prompt=='/review' else dict(type='custom',instructions='关注并发安全'))


@pytest.mark.parametrize('command',['/review','/goal','/local-skill','/explicit'])
def test_native_prompt(hub, tmp_path, monkeypatch, command):
    db, runner, _ = hub
    skill = tmp_path/'.codex/skills/local-skill'
    skill.mkdir(parents=True)
    (skill/'SKILL.md').write_text('# 临时技能')
    tid = db.create_thread(workspace_dir=str(tmp_path))['id']
    db.add_message(tid,'assistant','旧引擎上下文',engine='agy')
    rpc = AsyncMock(return_value=(StreamTurnAccumulator('codex'),0,''))
    monkeypatch.setattr(cli_runners,'run_codex_server',rpc)
    for attr in ['local_rules_text','build_subagent_prompt_prefix']:
        monkeypatch.setattr(cli_runners,attr,lambda *args, **kw: pytest.fail('原生命令不得拼接前缀'))
    async def run():
        await runner.start_turn(tid,command,'codex',permission_mode='delegate',native_slash=command=='/explicit')
        await runner._active_tasks[tid]
    asyncio.run(run())
    assert rpc.await_args.kwargs['prompt']==command and rpc.await_args.kwargs['native_slash']==(command=='/review')


def test_record_upstream_agy_order_descriptions_and_filtering(tmp_path, monkeypatch):
    """AGY 命令保持上游顺序，使用官方中文释义并保留自定义技能说明。"""
    monkeypatch.setattr(slash_commands, 'HOME_DIR', tmp_path / 'home')
    key = ('agy', 'agy', str(tmp_path / 'home'), str(tmp_path))
    commands = [dict(name=name, description='', source=source) for name, source in slash_commands.UPSTREAM_COMMANDS['agy']]
    commands[0]['description'] = 'Keep working until the goal is fully achieved.'
    commands.insert(3, dict(name='swarm_monitor', description='内部工作进程', source='skill'))
    commands.extend([
        dict(name='my-skill', description='团队自定义英文说明 Custom workflow details.', source='skill'),
        dict(name='../invalid', description='非法名称'),
        dict(name='compact', description='自定义压缩说明'),
    ])
    slash_commands.record_upstream(key, commands)
    rows = {row['name']: row for row in slash_commands.catalog(key)['commands']}
    assert [row['name'] for row in slash_commands.catalog(key)['commands']][:13] == [
        '/' + name for name, _ in slash_commands.UPSTREAM_COMMANDS['agy']]
    for name, source in slash_commands.UPSTREAM_COMMANDS['agy'][:-1]:
        if name == 'compact':
            continue
        assert rows['/' + name]['description'] == slash_commands.UPSTREAM_ZH_DESCRIPTIONS[name]
        assert rows['/' + name]['source'] == source
    assert rows['/compact']['description'] == '自定义压缩说明'
    assert rows['/compact']['execution'] == 'native_compact'
    assert rows['/goal']['execution'] == rows['/swarm']['execution'] == 'native_passthrough'
    assert rows['/agy-customizations']['source'] == rows['/antigravity-guide']['source'] == 'skill'
    assert rows['/my-skill']['description'] == '团队自定义英文说明 Custom workflow details.'
    assert not {'/swarm_monitor', '/swarm_pane', '/../invalid'} & rows.keys()
    assert slash_commands.passthrough(key, '/plugin list')
    assert slash_commands.passthrough(key, '/swarm')
    assert not slash_commands.passthrough(key, '/diff')
    # 后续更新完整替换旧菜单，空更新也不会回退到旧基线。
    slash_commands.record_upstream(key, [dict(name='only-live', description='实时技能', source='skill')])
    assert [row['name'] for row in slash_commands.catalog(key)['commands']] == ['/only-live']
    slash_commands.record_upstream(key, [])
    assert slash_commands.catalog(key)['commands'] == []


def test_pure_upstream_catalog_and_adapter(tmp_path, monkeypatch):
    """基线目录只含官方命令，自定义渠道为空，AGY 原生斜杠统一走一次性通道。"""
    monkeypatch.setattr(slash_commands, 'HOME_DIR', tmp_path / 'empty-home')
    key = ('agy', 'agy', str(tmp_path / 'empty-home'), str(tmp_path))
    rows = slash_commands.catalog(key)['commands']
    assert [row['name'] for row in rows] == ['/' + name for name, _ in slash_commands.UPSTREAM_COMMANDS['agy']]
    assert all(row['source'] in ('native', 'skill') for row in rows)
    assert '/plugin' not in {row['name'] for row in rows}
    assert slash_commands.catalog(('custom_demo', 'custom_demo', str(tmp_path), str(tmp_path)))['commands'] == []
    for prompt in ('/goal', '/plan', '/grill-me', '/schedule', '/browser', '/teamwork', '/learn', '/boost', '/swarm', '/antigravity-guide',
                   '/plugin list', '/changelog', '/credits'):
        assert cli_runners._cli_adapter('agy', native_slash=True) == 'one-shot'
    assert cli_runners._cli_adapter('agy', compact_only=True) == 'one-shot'
    assert cli_runners._cli_adapter('agy') == 'agy-acp'


def test_kimi_code_210_catalog_and_legacy_skill_discovery(tmp_path, monkeypatch):
    """Kimi 2.10.0 基线来自本机 dist/main.mjs，Skills 同时兼容新旧目录。"""
    home = tmp_path / 'home'
    monkeypatch.setattr(slash_commands, 'HOME_DIR', home)
    monkeypatch.setattr(slash_commands, '_runtime', {})
    slash_commands.clear_slash_cache()
    for relative, name in (
        ('.kimi-code/skills/current', 'kimi-current-skill'),
        ('.kimi/skills/legacy', 'kimi-legacy-skill'),
    ):
        directory = home / relative
        directory.mkdir(parents=True)
        (directory / 'SKILL.md').write_text(f'---\nname: {name}\ndescription: Kimi 技能\n---\n', encoding='utf-8')

    rows = slash_commands.catalog(('kimi', 'kimi', str(home), str(tmp_path)))['commands']
    names = [row['name'] for row in rows]
    assert names[:len(slash_commands.UPSTREAM_COMMANDS['kimi'])] == [
        '/' + name for name, _ in slash_commands.UPSTREAM_COMMANDS['kimi']]
    assert {'/compact', '/usage', '/clear', '/model', '/plan', '/init'} <= set(names)
    assert not {'/afk', '/vis', '/upgrade', '/hooks', '/reset'} & set(names)
    assert next(row for row in rows if row['name'] == '/compact')['execution'] == 'native_compact'
    assert {'/kimi-current-skill', '/kimi-legacy-skill'} <= set(names)


def test_kimi_api_key_keeps_native_driver(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'kimi.db')
    monkeypatch.setattr(slash_commands.ea, 'active', lambda _db, _engine: 'default')
    monkeypatch.setattr(slash_commands.ea, 'home', lambda _engine, _account, _home: str(tmp_path / 'home'))
    def forbidden_key_lookup(_db):
        raise AssertionError('Kimi slash driver 不得依赖 API Key 或 Claude')
    monkeypatch.setattr(providers, 'get_kimi_config', forbidden_key_lookup)
    assert slash_commands.scope(db, 'kimi', tmp_path)[:2] == ('kimi', 'kimi')


def test_extra_skill_dirs_mapping(monkeypatch):
    """外部技能目录映射：默认保留 kdocs，环境变量与运行时设置可扩展，非法条目严格拒绝。"""
    monkeypatch.setattr(slash_commands, '_extra_skill_dirs_runtime', {})
    monkeypatch.delenv('HUB_EXTRA_SKILL_DIRS', raising=False)
    assert slash_commands.get_extra_skill_dirs() == {'kdocs': '.local/share/kdocs-skill'}
    monkeypatch.setenv('HUB_EXTRA_SKILL_DIRS', json.dumps({'wps': 'vendor/wps-skill'}))
    assert slash_commands.get_extra_skill_dirs()['wps'] == 'vendor/wps-skill'
    # 逗号分隔格式中，绝对路径、非法技能名与空值必须被忽略
    monkeypatch.setenv('HUB_EXTRA_SKILL_DIRS', 'wps=vendor/wps-skill, broken=/etc/passwd, bad name=x, empty=')
    assert slash_commands.get_extra_skill_dirs() == {'kdocs': '.local/share/kdocs-skill', 'wps': 'vendor/wps-skill'}
    monkeypatch.setenv('HUB_EXTRA_SKILL_DIRS', '不是 JSON')
    assert slash_commands.get_extra_skill_dirs() == {'kdocs': '.local/share/kdocs-skill'}
    monkeypatch.delenv('HUB_EXTRA_SKILL_DIRS')
    monkeypatch.setattr(slash_commands, '_extra_skill_dirs_runtime', {})
    assert slash_commands.set_extra_skill_dirs({'tool': 'vendor/tool'})['tool'] == 'vendor/tool'
    before = slash_commands.get_extra_skill_dirs()
    for bad in ({'bad name': 'vendor/x'}, {'x': '../outside'}, {'x': '/etc'}, {'x': 'a/../../b'},
                {'x': ''}, {'a' * 65: 'vendor/x'}, ['x']):
        with pytest.raises(ValueError):
            slash_commands.set_extra_skill_dirs(bad)
    assert slash_commands.get_extra_skill_dirs() == before


def _external_skill(path, text='# 外部技能'):
    path.mkdir(parents=True, exist_ok=True)
    (path / 'SKILL.md').write_text(text)
    (path / 'other.md').write_text('---\nname: leaked-command\n---\n')
    return path


def test_extra_skill_dirs_catalog_and_trust_boundary(tmp_path, monkeypatch):
    """受信任软链目录可被发现；越权目标、未登记软链与非 SKILL.md 内容一律拒绝。"""
    home = tmp_path / 'home'
    monkeypatch.setattr(slash_commands, 'HOME_DIR', home)
    monkeypatch.setattr(slash_commands, '_extra_skill_dirs_runtime', {})
    monkeypatch.delenv('HUB_EXTRA_SKILL_DIRS', raising=False)
    shared = home / '.agents/skills'
    shared.mkdir(parents=True)
    _external_skill(home / '.local/share/kdocs-skill')
    (shared / 'kdocs').symlink_to(home / '.local/share/kdocs-skill')
    external = _external_skill(home / 'vendor/wps-skill', '# WPS 技能')
    (shared / 'wps').symlink_to(external)
    # 映射存在但软链解析到 HOME 之外，必须拒绝；未登记软链同样不跟随。
    (home / 'outside-link').symlink_to(_external_skill(tmp_path / 'outside-skill'))
    (shared / 'escape').symlink_to(home / 'outside-link')
    (shared / 'unknown').symlink_to(external)
    slash_commands.set_extra_skill_dirs({'wps': 'vendor/wps-skill', 'escape': 'outside-link'})
    rows = {row['name']: row for row in slash_commands.catalog(('claude', 'claude', str(home), str(tmp_path)))['commands']}
    assert rows['/wps']['source'] == 'skill' and rows['/wps']['description'] == 'WPS 技能'
    assert '/kdocs' in rows
    assert not {'/escape', '/unknown', '/leaked-command'} & rows.keys()


def test_any_venv_dir_is_skipped(tmp_path):
    """任意包含 venv 的目录名与基础名单统一跳过，_SKIP_DIRS 仍可导出引用。"""
    for module in (subagent_harness, subagent_snapshot):
        assert '.git' in module._SKIP_DIRS and 'kimi-venv' not in module._SKIP_DIRS
        for name in ('.venv', '.thesis-venv', '.kimi-venv', 'venv', 'my_venv', 'VENV-old'):
            assert module._is_skip_dir(name)
        for name in ('.git', 'node_modules', '.node24', '.node24-global', '__pycache__', 'backups', '.tailai_uploads'):
            assert module._is_skip_dir(name)
        for name in ('src', 'vendor', 'environment', 'models'):
            assert not module._is_skip_dir(name)
    ws = tmp_path / 'ws'
    for rel in ('.thesis-venv/lib', 'my_venv/lib', 'src'):
        (ws / rel).mkdir(parents=True)
        (ws / rel / 'file.txt').write_text(rel)
    base = subagent_snapshot.capture_run_baseline(str(ws), 'run-venv', snap_root=tmp_path / 'snaps')
    assert set(base['files']) == {'src/file.txt'}


def test_custom_subagent_aliases(tmp_path, monkeypatch):
    """自定义子代理别名支持环境变量、db setting 与运行时设置，内置别名保持不变。"""
    db = HubDatabase(tmp_path / 'aliases.db')
    monkeypatch.setattr(subagent_harness, '_CUSTOM_ALIASES_RUNTIME', {})
    monkeypatch.delenv('HUB_SUBAGENT_ALIASES_JSON', raising=False)
    with pytest.raises(ValueError):
        subagent_harness.resolve_harness_spec('reviewer', db=db)
    assert subagent_harness.resolve_harness_spec('62astra') == ('codex', 'gpt-6.2-astra', '')
    monkeypatch.setenv('HUB_SUBAGENT_ALIASES_JSON', json.dumps({'reviewer': 'claude:opus', 'fast': 'codex'}))
    assert subagent_harness.get_custom_subagent_aliases(db) == {'reviewer': 'claude:opus', 'fast': 'codex'}
    assert subagent_harness.resolve_harness_spec('reviewer', db=db) == ('claude', 'opus', '')
    assert subagent_harness.resolve_harness_spec('Reviewer', '显式', 'high', db=db) == ('claude', '显式', 'high')
    db.set_setting('workbench_customization', {'subagent_aliases': {'reviewer': 'droid:gpt-5', 'wb2': 'workbuddy'}})
    assert subagent_harness.resolve_harness_spec('reviewer', db=db) == ('droid', 'gpt-5', '')
    assert subagent_harness.resolve_harness_spec('wb2', db=db) == ('workbuddy', '', '')
    assert subagent_harness.set_custom_subagent_aliases({'deep': 'codex:gpt-6.2-astra'})['deep'] == 'codex:gpt-6.2-astra'
    assert subagent_harness.resolve_harness_spec('deep', db=db) == ('codex', 'gpt-6.2-astra', '')
    before = subagent_harness.get_custom_subagent_aliases(db)
    for bad in ({'bad alias': 'codex'}, {'x': ''}, {'x': ':model'}, ['x']):
        with pytest.raises(ValueError):
            subagent_harness.set_custom_subagent_aliases(bad)
    assert subagent_harness.get_custom_subagent_aliases(db) == before


def test_subagent_alias_resolves_custom_model(tmp_path, monkeypatch):
    """名称精确命中自定义渠道模型时，反查到渠道 id 与该模型，显式模型参数优先。"""
    db = HubDatabase(tmp_path / 'models.db')
    monkeypatch.setattr(subagent_harness, '_CUSTOM_ALIASES_RUNTIME', {})
    monkeypatch.delenv('HUB_SUBAGENT_ALIASES_JSON', raising=False)
    pid = providers.upsert_custom_provider(
        db, '聚合渠道', 'https://example.test', 'test', 'openai', 'direct',
        ['直连模型-X', '备份模型'], '直连模型-X', 'custom_demo_alias')['id']
    assert pid == 'custom_demo_alias'
    assert subagent_harness.resolve_harness_spec('直连模型-X', db=db) == (pid, '直连模型-X', '')
    assert subagent_harness.resolve_harness_spec('备份模型', '显式模型', 'low', db=db) == (pid, '显式模型', 'low')
    with pytest.raises(ValueError):
        subagent_harness.resolve_harness_spec('未配置模型', db=db)
