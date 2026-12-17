"""并行档位、写锁预算及主审工具调度的端到端回归。"""
import asyncio
import json
import sys
import time
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli, custom_providers as providers, subagent_harness as harness
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.turn_control import TURN_CTX_FILE_ENV, TurnControl, get_turn_env
from test_pool_turn_context import ENGINES, FAKE


PARALLEL = 'TAILAI_DELEGATE_MAX_PARALLEL'
LOCK_WAIT = 'TAILAI_SUBAGENT_LOCK_WAIT_SEC'


@pytest.fixture
def db(tmp_path, monkeypatch):
    for key in (PARALLEL, LOCK_WAIT, TURN_CTX_FILE_ENV):
        monkeypatch.delenv(key, raising=False)
    # 隔离验收进程继承的线上密码模式，临时测试库默认走无口令私有模式。
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')
    monkeypatch.setenv('HUB_UPSTREAM_PROXY', '')
    monkeypatch.setenv('HUB_EXITS_JSON', json.dumps({
        'test_backup': {'mode': 'socks5', 'upstream_host': '127.0.0.1', 'upstream_port': 19082},
    }))
    with closing(HubDatabase(tmp_path / 'hub.db')) as database:
        monkeypatch.setattr(harness, 'DB_PATH', database.db_path)
        yield database


@pytest.mark.parametrize('raw,parallel,wait', [
    (None, 4, 180), ('', 4, 180), ('错误', 4, 180), ([], 4, 180),
    (True, 4, 180), (False, 4, 180), (float('nan'), 4, 180), (float('inf'), 4, 180),
    (-9, 1, 30), (0, 1, 30), ('1', 1, 30), (2, 2, 30), (3, 4, 30), (4, 4, 30),
    (5, 6, 30), (6, 6, 30), (7, 8, 30), (8, 8, 30), (9, 8, 30), (99, 8, 99),
    (30, 8, 30), ('60', 8, 60), (120, 8, 120), (180, 8, 180), (300, 8, 300), (301, 8, 300),
])
def test_clamp(raw, parallel, wait):
    assert harness.clamp_delegate_max_parallel(raw) == parallel
    assert harness.clamp_lock_wait_sec(raw) == wait


@pytest.mark.parametrize('level', [4, 6, 8])
def test_parallel_strategy_uses_real_level(level):
    strategy = harness.delegate_parallel_strategy(level)
    assert '积极' not in strategy
    assert f'并行策略：{level} 路并行' in strategy
    assert f'最多同时派 {level} 个子代理' in strategy
    assert '--allowed-paths 精确指定互不重叠的文件/目录' in strategy
    assert '公共构建产物或 README 等汇总文件留到最后单步收口，避免撞锁' in strategy


def test_precedence(db, monkeypatch):
    def resolved(**explicit):
        return (harness.resolve_delegate_max_parallel(db, explicit.get('parallel')),
                harness.resolve_lock_wait_sec(db, explicit.get('wait')))

    assert resolved() == (4, 180)
    # 数据库实时偏好优先于陈旧环境变量，6/8 路同样遵守该优先级。
    for db_level, env_level in ((6, '4'), (8, '6')):
        db.set_setting('ui_prefs', dict(delegate_max_parallel=db_level, subagent_lock_wait_sec=120))
        monkeypatch.setenv(PARALLEL, env_level)
        monkeypatch.setenv(LOCK_WAIT, '65.9')
        assert resolved() == (db_level, 120)
        for empty in ('', '  '):
            monkeypatch.setenv(PARALLEL, empty)
            monkeypatch.setenv(LOCK_WAIT, empty)
            assert resolved() == (db_level, 120)
    # 即使旧数据库偏好尚未规范化，读取时也按 5->6、7/99->8 归一。
    for raw, expected in ((5, 6), (7, 8), (99, 8)):
        db.set_setting('ui_prefs', dict(delegate_max_parallel=raw, subagent_lock_wait_sec=120))
        monkeypatch.setenv(PARALLEL, '4')
        assert resolved() == (expected, 120)
    # 数据库未设偏好时环境变量兜底；显式参数最高。
    db.set_setting('ui_prefs', {})
    for raw_p, raw_w, expected in [
        ('1', '65.9', (1, 65)), ('5', '65.9', (6, 65)), ('6', '65.9', (6, 65)),
        ('7', '65.9', (8, 65)), ('8', '65.9', (8, 65)), ('99', '65.9', (8, 65)),
        ('', '0', (4, 30)), ('bad', 'bad', (4, 180)), ('3', 'bad', (4, 180)),
    ]:
        monkeypatch.setenv(PARALLEL, raw_p)
        monkeypatch.setenv(LOCK_WAIT, raw_w)
        assert resolved() == expected
    assert resolved(parallel=3, wait=400) == (4, 300)
    for raw, expected in ((5, 6), (6, 6), (7, 8), (8, 8), (99, 8)):
        assert resolved(parallel=raw, wait=400) == (expected, 300)
    assert resolved(parallel=False, wait=False) == (4, 180)


def test_ui_prefs(db, monkeypatch):
    router = LocalExitProxyRouter()
    runner = cli.ThreadRunManager(db, router)
    client = TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 1234))
    headers = {'X-Real-IP': '100.64.0.0'}
    db.set_setting('ui_prefs', dict(delegate_max_parallel=3, subagent_lock_wait_sec=-1))
    def saved():
        return client.get('/api/ui-prefs', headers=headers).json()['ui_prefs']
    assert saved() == dict(delegate_max_parallel=4, subagent_lock_wait_sec=30)
    for patch, parallel, wait in [
        (dict(delegate_max_parallel=2, subagent_lock_wait_sec='120'), 2, 120),
        (dict(delegate_max_parallel=6, subagent_lock_wait_sec=180), 6, 180),
        (dict(delegate_max_parallel=8, subagent_lock_wait_sec=240), 8, 240),
        (dict(delegate_max_parallel=5), 6, 240), (dict(delegate_max_parallel=7), 8, 240),
        (dict(delegate_max_parallel=99), 8, 240),
        (dict(subagent_lock_wait_sec=999), 8, 300), (dict(delegate_max_parallel=-2), 1, 300),
        (dict(delegate_max_parallel=False, subagent_lock_wait_sec='无效'), 4, 180),
    ]:
        expected = dict(delegate_max_parallel=parallel, subagent_lock_wait_sec=wait)
        result = client.post('/api/ui-prefs', headers=headers, json=patch)
        assert result.status_code == 200
        assert result.json()['ui_prefs'] == saved() == db.get_setting('ui_prefs') == expected
    thread = db.create_thread()
    enqueue = AsyncMock(return_value={'queued': True})
    monkeypatch.setattr(runner, 'enqueue_turn', enqueue)
    for raw, expected in ((0, 1), (5, 6), (6, 6), (7, 8), (8, 8), (99, 8)):
        response = client.post(f'/api/threads/{thread["id"]}/send', headers=headers,
                               json=dict(text='排队', mode='queue', delegate_max_parallel=raw,
                                         subagent_lock_wait_sec=999))
        assert response.json() == {'queued': True}
        assert enqueue.await_args.kwargs['delegate_max_parallel'] == expected
        assert enqueue.await_args.kwargs['subagent_lock_wait_sec'] == 300


def test_prompt_and_resume_fingerprint(db):
    runner = cli.ThreadRunManager(db, LocalExitProxyRouter())
    options = dict(engine='codex', resume_session_id='native', permission_mode='delegate', prompt_to_send='继续',
                   supplement='', default_subagent='codex', default_subagent_model='', default_subagent_effort='',
                   default_subagent_timeout=900, delegate_review_rounds=2)
    for level, policy in [(1, '串行单路'), (2, '适度并行'), (4, '4 路并行'),
                          (6, '6 路并行'), (8, '8 路并行'), (2, '适度并行')]:
        prefix = cli.build_subagent_prompt_prefix('delegate', 'codex', '', default_subagent_timeout=900,
                                                 delegate_max_parallel=level)
        assert f'并行策略：{policy}' in prefix and f'{level} 个子代理' in prefix
        if level >= 4:
            assert '积极' not in prefix and f'最多同时派 {level} 个子代理' in prefix
        if level > 1:
            assert '--allowed-paths 精确指定互不重叠的文件/目录' in prefix and '汇总文件留到最后单步收口' in prefix
        prompt, fingerprint, rules = runner._compose_prompt_with_rules(**options, delegate_max_parallel=level,
                                                                 return_system_rules=True)
        assert prompt == '继续' and fingerprint
        assert rules.startswith(prefix)
        acc = cli.StreamTurnAccumulator('codex')
        acc.session_id, acc.rule_fingerprint_pending = 'native', fingerprint
        runner._remember_rule_fingerprint(acc, 'codex')
        prompt, skipped, rules = runner._compose_prompt_with_rules(**options, delegate_max_parallel=level,
                                                                  return_system_rules=True)
        assert prompt == '继续' and skipped is None
        assert '并行策略' not in rules and rules == runner._RESUME_RULE_REMINDER


def test_queued_turn_and_native_environment(db, tmp_path, monkeypatch):
    router = LocalExitProxyRouter()
    runner = cli.ThreadRunManager(db, router)
    thread = db.create_thread(workspace_dir=str(tmp_path))
    tid = thread['id']
    runner._controls[tid] = TurnControl(1, 'codex', lambda _: None)
    monkeypatch.setattr(router, 'build_cli_env', lambda env, *a, **kw: env)
    adapter = AsyncMock(return_value=(None, 0, ''))
    monkeypatch.setattr(cli, 'run_codex_server', adapter)
    options = dict(delegate_max_parallel=2, subagent_lock_wait_sec=60)
    db.set_setting('ui_prefs', dict(delegate_max_parallel=1, subagent_lock_wait_sec=120))

    async def scenario():
        monkeypatch.setattr(runner, 'is_running', lambda _: True)
        pending = await runner.enqueue_turn(tid, '排队', 'codex', **options)
        monkeypatch.setattr(runner, 'is_running', lambda _: False)
        start = AsyncMock(return_value={})
        monkeypatch.setattr(runner, 'start_turn', start)
        await runner.promote_queued_turn(tid, pending['queued_item']['id'])
        assert all(start.await_args.kwargs[k] == v for k, v in options.items())
        ctx = tmp_path / 'parent.json'
        monkeypatch.setenv(TURN_CTX_FILE_ENV, str(ctx))
        for parent, overrides, expected in [({}, {}, ('1', '120')), ({PARALLEL: '4', LOCK_WAIT: '30'}, options, ('2', '60'))]:
            ctx.write_text(json.dumps(parent))
            await runner._execute_cli_once(tid, None, 'codex', '检查', str(tmp_path), '', '', 'delegate',
                                          'test_backup', None, '', progress=lambda: None, **overrides)
            env = adapter.await_args.kwargs['env']
            assert env[TURN_CTX_FILE_ENV] == env['CREWDECK_TURN_CTX_FILE'] == str(ctx)
            assert tuple(env[key] for key in (PARALLEL, LOCK_WAIT)) == expected
            assert tuple(get_turn_env(key, environ=env) for key in (PARALLEL, LOCK_WAIT)) == (
                parent.get(PARALLEL, expected[0]), parent.get(LOCK_WAIT, expected[1]))
    asyncio.run(scenario())


@pytest.mark.parametrize('pref,explicit,raw,expected', [
    (None, None, None, 180), (120, None, None, 120), (900, None, '  ', 300),
    (60, 6, None, 6), (60, 6, '0', 6), (120, 5, '0.95', 5),
    (180, None, '-1', 180), (180, None, 'NaN', 180), (180, None, 'inf', 180),
    (180, None, '无效', 180), (None, None, '-1', 30), (None, None, '无效', 180),
    (60, float('-inf'), None, None),
])
def test_harness_lock_budget(db, tmp_path, monkeypatch, pref, explicit, raw, expected):
    workspace = tmp_path / 'work'
    workspace.mkdir()
    if pref is not None:
        db.set_setting('ui_prefs', dict(subagent_lock_wait_sec=pref))
    if raw is not None:
        monkeypatch.setenv(LOCK_WAIT, raw)
    # 仅推进等锁时钟，模拟实际占锁到超时，不依赖数分钟的真实延迟。
    now = 0.
    async def sleep(seconds):
        nonlocal now
        now += seconds
    monkeypatch.setattr(harness, 'time', SimpleNamespace(monotonic=lambda: now, time=time.time))
    monkeypatch.setattr(asyncio, 'sleep', sleep)
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *_: 'test_backup')
    lock_root = harness.snap_mod.default_storage_root('subagent_locks', db, workspace)
    with harness.snap_mod.acquire_workspace_write_lock(workspace, 'holder', lock_root):
        result = asyncio.run(harness.run_harness_subagent('codex', '检查', str(workspace), db=db,
                                                           timeout_sec=900, lock_wait_sec=explicit))
    assert not result['ok']
    if expected is None:
        assert result['error'] == '工作区写锁等待上限必须为非负有限秒数' and now == 0
    else:
        assert '等待工作区写锁超时' in result['error'] and now == pytest.approx(expected)


@pytest.mark.parametrize('engine,run,close', ENGINES, ids=[item[0] for item in ENGINES])
def test_pool_switch_clears_old_values(tmp_path, monkeypatch, engine, run, close):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    binary = tmp_path / engine
    binary.write_text(f'#!{sys.executable}\n' + FAKE)
    binary.chmod(0o700)
    turns = [{PARALLEL: '1', LOCK_WAIT: '60'}, {PARALLEL: '4', LOCK_WAIT: '300'}, {}]
    async def scenario():
        try:
            for values in turns:
                _, rc, error = await run(binary=str(binary), env=dict(HOME=str(tmp_path), **values), preexec=None,
                    workspace=str(tmp_path), prompt='检查', model='', effort='', permission='auto', resume=None,
                    attachments=[], control=TurnControl('turn', engine, lambda _: None),
                    acc=cli.StreamTurnAccumulator(engine), progress=lambda: None, register=lambda _: None, reuse_pool=True)
                assert rc == 0, error
        finally:
            await close()
    asyncio.run(asyncio.wait_for(scenario(), 10))
    seen = [json.loads(line) for line in (tmp_path / 'turns.jsonl').read_text().splitlines()]
    assert len({row['pid'] for row in seen}) == 1
    assert [(row['ctx'][PARALLEL], row['ctx'][LOCK_WAIT]) for row in seen] == [('1', '60'), ('4', '300'), ('', '')]


def model_reply(protocol, calls=(), content=''):
    if protocol == 'openai':
        message = dict(content=content, tool_calls=calls)
        return httpx.Response(200, json=dict(choices=[dict(message=message)]))
    events = [dict(type='response.output_item.done', output_index=i,
                   item=dict(type='function_call', call_id=call['id'], **call['function']))
              for i, call in enumerate(calls)]
    if content:
        events.append(dict(type='response.output_text.delta', delta=content))
    events.append(dict(type='response.completed', response={}))
    return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                          text=''.join('data: ' + json.dumps(event) + '\n\n' for event in events))


@pytest.mark.parametrize('protocol', ['openai', 'responses'])
@pytest.mark.parametrize('limit', [1, 2, 4, 6, 8])
def test_parallel_tools_and_review(db, tmp_path, monkeypatch, limit, protocol):
    active = peak = 0
    full, second_done = asyncio.Event(), asyncio.Event()
    task_ids = list('0123456789')
    review_keys = [key for key in task_ids if key not in ('0', '2')]
    finished, requests, observed_progress = [], [], set()
    acc = cli.StreamTurnAccumulator('custom')

    async def child(_, task, *args, **kwargs):
        nonlocal active, peak
        active += 1
        peak = max(active, peak)
        try:
            assert kwargs['delegate_max_parallel'] == limit and kwargs['lock_wait_sec'] == 120
            kwargs['on_progress'](dict(harness_name=task, run_id=task, tool_count=1))
            if active == limit:
                full.set()
            await full.wait()
            if limit > 1 and task == '0':
                await second_done.wait()
            if task == '1':
                second_done.set()
            if task == '2':
                raise RuntimeError('单个子任务异常')
            (tmp_path / task).write_text('完成 ' + task)
            return dict(ok=True, run_id=task, changed_files=[task], formatted_report='完成 ' + task)
        finally:
            active -= 1
            finished.append(task)

    def tool(key, name, **args):
        return dict(id=key, type='function', function=dict(name=name, arguments=json.dumps(args)))

    def read(key):
        return tool('read' + key, 'read_file', path=key)

    first = [tool('child' + key, 'run_subagent', task=key, allowed_paths=[key]) for key in task_ids] + [read('0')]
    def upstream(request):
        body = json.loads(request.content)
        requests.append(body)
        if len(requests) == 1:
            prompt = body['instructions'] if protocol == 'responses' else body['messages'][0]['content']
            assert f'{limit} 个子代理' in prompt
            if limit > 1:
                assert 'allowed_paths 精确指定互不重叠' in prompt and '汇总文件留到最后单步收口' in prompt
            return model_reply(protocol, first)
        messages = body.get('input', body.get('messages'))
        if len(requests) == 2:
            if protocol == 'responses':
                results = [(m['call_id'], m['output']) for m in messages if m.get('type') == 'function_call_output']
            else:
                results = [(m['tool_call_id'], m['content']) for m in messages if m.get('role') == 'tool']
            assert [key for key, _ in results] == [call['id'] for call in first]
            assert results[2][1] == '单个子任务异常' and results[-1][1] == '1: 完成 0'
            for index in range(len(task_ids)):
                if index != 2:
                    assert results[index][1].startswith(f'完成 {task_ids[index]}\n[主审审查要求]')
            return model_reply(protocol, content='提前结束')
        if len(requests) == 3:
            assert '你尚未调用' in messages[-1]['content']
            return model_reply(protocol, [read(key) for key in review_keys])
        assert len(requests) == 4
        return model_reply(protocol, content='审查结论：通过')

    def progress():
        for event in acc.tool_events:
            if event['status'] == 'running' and '已使用 1 个工具' in event['detail']:
                observed_progress.add((event['id'], event['detail']))

    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    client = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kw: client)
    provider = dict(protocol=protocol, base_url='https://example.invalid', api_key='', default_model='test')
    turn = providers.run_openai_chat_agent_turn(provider, '', '', '执行并审查', str(tmp_path), 'delegate', None,
        acc, progress, lambda: False, db=db, default_subagent='codex', delegate_max_parallel=limit, subagent_lock_wait_sec=120)
    assert asyncio.run(asyncio.wait_for(turn, 5)) == (0, '')
    assert sorted(finished) == task_ids and peak == limit and active == 0
    if limit == 1:
        assert finished == task_ids
    else:
        assert finished.index('1') < finished.index('0')
    assert len(requests) == 4 and acc.content == '审查结论：通过'
    assert observed_progress == {('child' + key, f'会话：{key}｜已使用 1 个工具') for key in task_ids}
    assert {ev['id']: ev['status'] for ev in acc.tool_events} == {
        **{'child' + key: 'error' if key == '2' else 'done' for key in task_ids},
        **{'read' + key: 'done' for key in ['0', *review_keys]}}


def test_child_environment_is_per_run(db, tmp_path, monkeypatch):
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *_: 'test_backup')
    create = asyncio.create_subprocess_exec
    observed = {}
    async def spawn(*args, **options):
        env = options['env']
        observed[env['TAILAI_PARENT_SUBAGENT_ID']] = (env[PARALLEL], env[LOCK_WAIT], env['TAILAI_SUBAGENT_DEPTH'])
        assert TURN_CTX_FILE_ENV not in env
        return await create(sys.executable, '-c', 'import sys; sys.stdin.read(); print("完成")', **options)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', spawn)
    async def scenario():
        jobs = []
        for run, parallel, wait in [('first', 1, 60), ('second', 4, 120)]:
            workspace = tmp_path / run
            workspace.mkdir()
            jobs.append(harness.run_harness_subagent('codex', '只读核对', str(workspace), 'plan', db=db,
                        run_id=run, subagent_depth=1, lock_wait_sec=wait, delegate_max_parallel=parallel))
        results = await asyncio.gather(*jobs)
        assert all(result['ok'] for result in results), results
    asyncio.run(asyncio.wait_for(scenario(), 8))
    assert observed == {'first': ('1', '60', '2'), 'second': ('4', '120', '2')}
    assert not get_turn_env(PARALLEL) and not get_turn_env(LOCK_WAIT)


@pytest.mark.parametrize('stop', ['cancel', 'deadline'])
def test_waiting_tools_check_stop_before_start(db, tmp_path, monkeypatch, stop):
    acc = cli.StreamTurnAccumulator('custom')
    started, replies = [], []
    first_pair = asyncio.Event()
    stopped = False
    clock = SimpleNamespace(monotonic=lambda: 5 if stopped else 0,
                            perf_counter=time.perf_counter, time=time.time)
    monkeypatch.setattr(providers, 'time', clock)

    async def child(_, task, *args, **kwargs):
        nonlocal stopped
        started.append(task)
        if len(started) == 2:
            first_pair.set()
        await first_pair.wait()
        stopped = True
        return dict(ok=True, formatted_report='已执行')

    def upstream(request):
        replies.append(json.loads(request.content))
        if len(replies) == 1:
            calls = [dict(id=str(i), type='function', function=dict(name='run_subagent', arguments=json.dumps(dict(task=str(i)))))
                     for i in range(4)]
            return model_reply('openai', calls)
        assert stop == 'deadline' and len(replies) == 2
        result_ids = [msg['tool_call_id'] for msg in replies[-1]['messages'] if msg.get('role') == 'tool']
        assert result_ids == ['0', '1', '2', '3']
        return model_reply('openai', content='收尾')

    monkeypatch.setattr(harness, 'run_harness_subagent', child)
    client = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kw: client)
    provider = dict(base_url='https://example.invalid', api_key='', default_model='test')
    turn = providers.run_openai_compatible_agent(provider, '', '', '开始', str(tmp_path), 'delegate', None,
        acc, lambda: None, lambda: stop == 'cancel' and stopped, db=db, default_subagent='codex',
        delegate_max_parallel=2, soft_deadline_mono=2 if stop == 'deadline' else None)
    assert asyncio.run(asyncio.wait_for(turn, 5)) == (0, '')
    assert started == ['0', '1'] and len(acc.tool_events) == 4
    for event in acc.tool_events[2:]:
        if stop == 'cancel':
            assert event['output'] == '子任务已取消' and event['status'] == 'error'
        else:
            assert '跳过额外工具调用' in event['output'] and event['status'] == 'done'
