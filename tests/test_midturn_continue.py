import asyncio
import json
import os
import signal
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import agy_acp_server, cli_runners as cli, codex_server, custom_providers as cp
from modules import dsh_acp_server, engine_accounts as ea, gateway_bridge as gb, kimi_acp_server, pi_rpc_server
from modules.config import ENGINE_SPECS, get_engine_ui_meta
from modules.db import HubDatabase
from modules.drain_control import DrainOptions
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.turn_control import TurnControl, adapter_for, close_cli_pools


ADAPTERS = {
    'codex': 'app-server', 'agy': 'agy-acp', 'pi': 'pi-rpc',
    'claude': 'one-shot', 'droid': 'one-shot', 'glm': 'one-shot', 'kimi': 'kimi-acp',
    'muse': 'one-shot', 'openclaw': 'one-shot', 'workbuddy': 'one-shot',
    'workbuddy_intl': 'one-shot', 'deepseek': 'dsh-acp',
}


EXPECTED_ENGINE_UI_META = {
    'agy': {'display_label': 'AGY (Gemini)', 'short_label': 'Gemini', 'workbuddy_family': False, 'is_workbuddy_intl': False, 'checkin_supported': False, 'strip_depth_suffix': True, 'quota_family_mode': 'agy_split'},
    'codex': {'display_label': 'Codex', 'short_label': 'Codex', 'workbuddy_family': False, 'is_workbuddy_intl': False, 'checkin_supported': False, 'strip_depth_suffix': False, 'quota_family_mode': ''},
    'claude': {'display_label': 'Claude', 'short_label': 'Claude', 'workbuddy_family': False, 'is_workbuddy_intl': False, 'checkin_supported': False, 'strip_depth_suffix': False, 'quota_family_mode': 'claude_opus'},
    'kimi': {'display_label': 'Kimi Code', 'short_label': 'Kimi', 'workbuddy_family': False, 'is_workbuddy_intl': False, 'checkin_supported': False, 'strip_depth_suffix': False, 'quota_family_mode': ''},
    'glm': {'display_label': 'GLM Coding', 'short_label': 'GLM', 'workbuddy_family': False, 'is_workbuddy_intl': False, 'checkin_supported': False, 'strip_depth_suffix': False, 'quota_family_mode': ''},
    'muse': {'display_label': 'Meta Muse', 'short_label': 'Muse', 'workbuddy_family': False, 'is_workbuddy_intl': False, 'checkin_supported': False, 'strip_depth_suffix': False, 'quota_family_mode': ''},
    'workbuddy': {'display_label': 'WorkBuddy 国内', 'short_label': 'WB国内', 'workbuddy_family': True, 'is_workbuddy_intl': False, 'checkin_supported': True, 'strip_depth_suffix': False, 'quota_family_mode': ''},
    'workbuddy_intl': {'display_label': 'WorkBuddy 国际', 'short_label': 'WB国际', 'workbuddy_family': True, 'is_workbuddy_intl': True, 'checkin_supported': False, 'strip_depth_suffix': False, 'quota_family_mode': ''},
    'droid': {'display_label': 'Factory Droid', 'short_label': 'Droid', 'workbuddy_family': False, 'is_workbuddy_intl': False, 'checkin_supported': False, 'strip_depth_suffix': False, 'quota_family_mode': ''},
    'pi': {'display_label': 'Pi', 'short_label': 'Pi', 'workbuddy_family': False, 'is_workbuddy_intl': False, 'checkin_supported': False, 'strip_depth_suffix': False, 'quota_family_mode': ''},
    'openclaw': {'display_label': 'OpenClaw', 'short_label': 'OpenClaw', 'workbuddy_family': False, 'is_workbuddy_intl': False, 'checkin_supported': False, 'strip_depth_suffix': False, 'quota_family_mode': ''},
    'deepseek': {'display_label': 'DeepSeek', 'short_label': 'DS', 'workbuddy_family': False, 'is_workbuddy_intl': False, 'checkin_supported': False, 'strip_depth_suffix': False, 'quota_family_mode': ''},
}


@pytest.mark.parametrize('engine,adapter', ADAPTERS.items())
def test_running_input_mode(engine, adapter):
    assert ENGINE_SPECS.keys() == ADAPTERS.keys()
    spec = ENGINE_SPECS[engine]
    # runtime_adapter 负责公共运行能力；Kimi 的一次性运行入口仍由 turn_adapter 提升为原生 ACP。
    assert adapter_for(engine) == ('one-shot' if engine == 'kimi' else adapter)
    assert spec['runtime_adapter'] == adapter_for(engine)
    assert spec['turn_adapter'] == adapter
    assert spec['slash_fallback_one_shot'] == (engine in {'agy', 'pi', 'deepseek', 'kimi'})
    assert cli._cli_adapter(engine) == adapter
    fallback = 'one-shot' if spec['slash_fallback_one_shot'] else adapter
    assert cli._cli_adapter(engine, native_slash=True) == fallback
    assert cli._cli_adapter(engine, compact_only=True) == fallback
    control = TurnControl(1, adapter, lambda _: None)
    assert control.supports_steer == (adapter != 'one-shot')
    assert control.supports_interrupt == (adapter == 'one-shot')
    assert control.running_input_mode == ('interrupt' if control.supports_interrupt else 'steer')
    control.close()
    assert not control.supports_interrupt and control.running_input_mode is None


def test_engine_capability_declarations_and_ui_meta():
    assert get_engine_ui_meta() == EXPECTED_ENGINE_UI_META
    # 返回值为独立副本，前端修改展示元数据不能污染后端能力声明。
    meta = get_engine_ui_meta()
    meta['agy']['display_label'] = '已修改'
    meta['agy']['quota_family_mode'] = ''
    assert get_engine_ui_meta() == EXPECTED_ENGINE_UI_META
    assert adapter_for('ext:fixture') == cli._cli_adapter('ext:fixture') == 'one-shot'
    assert adapter_for('unknown') == cli._cli_adapter('unknown') == 'one-shot'


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture
async def hub(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(home), 'PATH': os.defpath}, os.setsid))
    db = HubDatabase(tmp_path / 'hub.db')
    ws = tmp_path / 'work'
    tid = db.create_thread(workspace_dir=str(ws))['id']
    router = LocalExitProxyRouter(port=0)
    monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True}))
    runner = cli.ThreadRunManager(db, router)
    app = build_api_app(db, router, runner)
    url = f'/api/threads/{tid}'
    headers = {'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://localhost',
                                headers=headers, timeout=5) as client:
        async def post(path='/send', *, status=200, **body):
            async with asyncio.timeout(5):
                response = await client.post(url + path, json=body)
            assert response.status_code == status, response.text
            return response.json()

        try:
            yield SimpleNamespace(db=db, ws=ws, tid=tid, runner=runner, app=app, router=router, client=client, post=post)
        finally:
            runner.clear_queued_turns(tid)
            async with asyncio.timeout(5):
                await runner.stop_and_wait(tid)
            db.close()


@pytest.mark.anyio
@pytest.mark.parametrize('main_engine', ['agy', 'pi'])
async def test_saved_model_and_subagent_reach_each_queued_turn(hub, monkeypatch, main_engine):
    """同一云端会话在另一个客户端打开后，两轮执行都沿用原来的账号和模型。"""
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda db, engine, **kwargs: engine == 'pi')
    hub.db.set_setting(ea.INDEX, {'pi': {'active': ea.DEFAULT, 'items': [{'id': ea.DEFAULT, 'name': '原生'}]}})
    provider = cp.upsert_custom_provider(hub.db, 'STEP', 'https://example.test/v1', 'fixture', 'openai',
                                         'oracle_sg', ['step-5'], 'step-5', provider_id='fixture-step')
    step = gb.bind_cli(hub.db, dict(engine='pi', provider_id=provider['id'], name='STEP', model='step-5', activate=True))
    model = 'tailai_gateway/step-5' if main_engine == 'pi' else 'gemini-4-neon-xhigh'
    choice = dict(harness='pi', model='tailai_gateway/step-5', effort='max', account=step, account_locked=True)
    saved = dict(preferred_engine=main_engine, preferred_model=model, preferred_effort='',
                 preferred_account_mode='fixed' if main_engine == 'pi' else 'auto',
                 preferred_account=step if main_engine == 'pi' else '', subagent_override=choice,
                 permission_mode='delegate')
    url = f'/api/threads/{hub.tid}'
    response = await hub.client.patch(url, json=saved)
    assert response.status_code == 200, response.text
    ea.change(hub.db, 'pi', activate=ea.DEFAULT)

    calls = asyncio.Queue()
    release = asyncio.Event()

    async def execute(**args):
        calls.put_nowait((args['engine'], args['model'], ea.active(hub.db, 'pi'),
                          args['default_subagent'], args['default_subagent_account'],
                          args['default_subagent_model'], args['default_subagent_effort']))
        await release.wait()
        args['acc'].content = '轮次完成'
        return args['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=hub.app), base_url='http://localhost',
                                headers=hub.client.headers) as reopened:
        detail = (await reopened.get(url)).json()['thread']
        assert {key: detail[key] for key in saved} == saved
        # 第二个客户端只有从云端详情读到的主模型；子代理选项应由服务端补齐。
        options = dict(engine=detail['preferred_engine'], model=detail['preferred_model'],
                       effort=detail['preferred_effort'], permission_mode=detail['permission_mode'])
        first = await reopened.post(url + '/send', json=dict(text='第一轮', **options))
        assert first.status_code == 200, first.text
        expected = (main_engine, model, step if main_engine == 'pi' else ea.DEFAULT,
                    'pi', step, 'tailai_gateway/step-5', 'max')
        try:
            assert await asyncio.wait_for(calls.get(), 5) == expected
            queued = await reopened.post(url + '/send', json=dict(text='排队轮次', mode='queue', **options))
            assert queued.status_code == 200 and queued.json()['queued'], queued.text
        finally:
            release.set()
        assert await asyncio.wait_for(calls.get(), 5) == expected
        task = hub.runner._active_tasks.get(hub.tid)
        if task:
            await asyncio.wait_for(task, 5)


@pytest.mark.anyio
async def test_turn_started_websocket_includes_thread_control_state(hub, monkeypatch):
    release = asyncio.Event()

    async def execute(**kwargs):
        await release.wait()
        return kwargs['acc'], 0, ''

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    q = hub.runner.subscribe(hub.tid)
    try:
        started = await hub.post(text='检查启动事件控制态', engine='agy')
        async with asyncio.timeout(5):
            while True:
                raw = await q.get()
                event = json.loads(raw.text) if hasattr(raw, 'text') else raw
                if event['type'] == 'turn_started':
                    break
        thread = event['thread']
        assert thread['id'] == hub.tid
        assert thread['running'] is True
        assert thread['active_turn_id'] == started['thread']['active_turn_id']
        assert thread['active_turn_id'] is not None
        assert thread['supports_steer'] is True
        assert thread['supports_interrupt'] is False
        assert thread['running_input_mode'] == 'steer'
        release.set()
        await asyncio.wait_for(hub.runner._active_tasks[hub.tid], 3)
    finally:
        release.set()
        hub.runner.unsubscribe(hub.tid, q)


@pytest.mark.anyio
@pytest.mark.parametrize('waiting', ['question', 'permission'])
async def test_steer_turn_rejects_interaction_wait_without_dispatch(hub, waiting):
    control = TurnControl('turn-wait', 'agy-acp', lambda _: None)
    sent = []
    control.send_native = sent.append
    if waiting == 'question':
        control.open_question(dict(id='q1', title='请选择', message='请选择', questions=[]))
    else:
        control.begin_request('session/request_permission')
    hub.runner._controls[hub.tid] = control
    try:
        with pytest.raises(RuntimeError, match='等待问题回答或权限审批'):
            hub.runner.steer_turn(hub.tid, control.id, 'blocked-steer', '不应发送', [])
        assert not control.items and not sent
    finally:
        control.cancel_pending_question('测试结束')
        control.close()
        hub.runner._controls.pop(hub.tid, None)


@pytest.mark.anyio
@pytest.mark.parametrize('engine', ['agy', 'pi', 'kimi'])
@pytest.mark.parametrize('local', [False, True])
async def test_pooled_main_dispatch_and_command_fallback(hub, monkeypatch, engine, local):
    monkeypatch.setattr(gb, 'local_gateway', lambda *_: local)
    if engine == 'kimi':
        monkeypatch.setattr(cli, 'inspect_kimi_local_auth', lambda *_: {
            'logged_in': True, 'mode': 'api_key', 'token': 'sk-kimi-main', 'base_url': '',
        })
    routed_env = hub.router.build_cli_env
    routed = []

    def build_env(*args, **kwargs):
        routed.append(args[1])
        return routed_env(*args, **kwargs)

    calls = asyncio.Queue()

    async def run(**kwargs):
        proc = SimpleNamespace(pid=2**31 - 1, returncode=0)
        kwargs['register'](proc)
        assert hub.runner._active_procs[hub.tid] is proc
        calls.put_nowait(kwargs)
        raise cp.ProviderBudgetStopped('测试预算拦截')

    commands = []

    def build_command(engine, prompt, workspace_dir, model, effort, permission_mode, resume_session_id, **kwargs):
        commands.append((prompt, resume_session_id))
        return [sys.executable, '-c', 'pass', '--session-id', 'native-session'], None

    monkeypatch.setattr(hub.router, 'build_cli_env', build_env)
    run_name = {'agy': 'agy_acp', 'pi': 'pi_rpc', 'kimi': 'kimi_acp'}[engine]
    if engine == 'kimi':
        monkeypatch.setattr(kimi_acp_server, 'run_kimi_acp_turn', run)
    else:
        monkeypatch.setattr(cli, f'run_{run_name}_server', run)
    monkeypatch.setattr(cli, 'build_cli_command', build_command)
    started = await hub.runner.start_turn(hub.tid, '主调度', engine)
    assert started['thread']['running_input_mode'] == 'steer'
    await asyncio.wait_for(hub.runner._active_tasks[hub.tid], 3)
    kwargs = calls.get_nowait()
    assert kwargs['reuse_pool'] and kwargs['control'].adapter == ADAPTERS[engine]
    assert isinstance(kwargs['stop_event'], asyncio.Event)
    if engine == 'kimi':
        assert kwargs['permission'] == 'auto'
        assert kwargs['account_key'] == ea.DEFAULT
        assert kwargs['env']['KIMI_MODEL_API_KEY'] == 'sk-kimi-main'
        assert kwargs['env']['KIMI_MODEL_PROVIDER_TYPE'] == 'kimi'
        assert kwargs['env']['KIMI_MODEL_NAME'] == 'kimi-for-coding'
        assert 'ANTHROPIC_AUTH_TOKEN' not in kwargs['env']
    assert bool(routed) == (not local)
    assert hub.tid not in hub.runner._active_proc_meta and not commands
    assert '测试预算拦截' in hub.db.list_messages(hub.tid)[-1]['error_text']

    started = await hub.runner.start_turn(hub.tid, '/fixture', engine, native_slash=True)
    assert started['thread']['running_input_mode'] == 'interrupt'
    assert not started['thread']['supports_steer']
    await asyncio.wait_for(hub.runner._active_tasks[hub.tid], 3)
    _, rc, error = await asyncio.wait_for(hub.runner._execute_cli_once(
        thread_id=hub.tid, assistant_msg_id=None, engine=engine, prompt_to_send='/compact',
        workspace_dir=str(hub.ws), model='', effort='', permission_mode='plan', effective_exit='home_att',
        resume_session_id='compact-session', exit_ip='', native_slash=True, compact_only=True), 3)
    assert (rc, error) == (0, '') and calls.empty()
    assert commands == [('/fixture', None), ('/compact', 'compact-session')]
    assert hub.runner.enrich_thread_state({'id': hub.tid})['running_input_mode'] is None


ONE_SHOT = '''
import json, signal, sys, time
from pathlib import Path

def event(kind, **fields):
    print(json.dumps(dict(type=kind, **fields)), flush=True)

def interrupted(*_):
    time.sleep(.65)
    event('tool_result', id='read', output='工具已保存')
    event('delta', delta='，还有 SIGINT 后的内容')
    sys.exit(0)

mode = sys.argv[1]
if mode == 'old':
    signal.signal(signal.SIGINT, interrupted)
    event('tool_use', id='read', name='读取')
    event('delta', delta='已生成部分')
    Path('ready').touch()
    time.sleep(15)
elif mode == 'continue':
    while not Path('continue').exists():
        time.sleep(.01)
event('message', role='assistant', text='测试完成')
'''


async def wait_for_file(path):
    async with asyncio.timeout(3):
        while not path.exists():
            await asyncio.sleep(.01)


@pytest.mark.anyio
@pytest.mark.parametrize('has_session', [True, False])
async def test_http_soft_interrupt_continue_with_context_queue_and_files(hub, monkeypatch, has_session):
    if has_session:
        hub.db.add_message(hub.tid, 'user', '已同步的旧历史', status='done')
        synced = hub.db.add_message(hub.tid, 'assistant', '旧回复', engine='droid', status='done')
        hub.db.update_thread(hub.tid, engine_sessions={'droid': {'session_id': 'native-session', 'synced_msg_id': synced['id']}})

    commands = asyncio.Queue()
    modes = iter(('old', 'continue', 'queued'))

    def build_command(**kwargs):
        commands.put_nowait(kwargs)
        return [sys.executable, '-c', ONE_SHOT, next(modes)], None

    monkeypatch.setattr(cli, 'build_cli_command', build_command)
    started = await hub.post(text='旧轮的请求', engine='droid')
    old_id = started['thread']['active_turn_id']
    await wait_for_file(hub.ws / 'ready')
    await asyncio.wait_for(commands.get(), 2)
    item = (await hub.post(mode='queue', text='原本的待发消息', engine='droid'))['queued_item']
    attachment = dict(name='例子.txt', data='YQ==')
    await hub.post('/send-with-files', status=409, mode='interrupt', turn_id=old_id + 1,
                   text='旧轮次标识不匹配', engine='droid', attachments=[attachment])
    assert not list((hub.ws / '.tailai_uploads').iterdir())
    assert hub.runner._active_procs[hub.tid].returncode is None

    continued = await hub.post('/send-with-files', mode='interrupt', turn_id=old_id,
                               text='继续处理', engine='droid', attachments=[attachment])
    assert continued['interrupted'] and continued['interrupted_turn_id'] == old_id
    assert continued['thread']['queued_turns'] == [item] and not continued['thread']['queue_paused']
    assert hub.tid not in hub.runner._cancelled_threads and hub.tid not in hub.runner._suppress_auto_dequeue
    old = next(msg for msg in hub.db.list_messages(hub.tid) if msg['id'] == old_id)
    assert (old['status'], old['content']) == ('cancelled', '已生成部分，还有 SIGINT 后的内容')
    assert old['tool_events'][0]['output'] == '工具已保存'

    command = await asyncio.wait_for(commands.get(), 2)
    rel_path = continued['user_message']['attachments'][0]['rel_path']
    prompt = command['prompt']
    assert command['resume_session_id'] == ('native-session' if has_session else None)
    assert ('增量历史上下文' if has_session else '完整历史上下文') in prompt
    assert all(text in prompt for text in ('本轮由用户停止', 'SIGINT 后的内容', '读取', '继续处理', rel_path))
    assert '已同步的旧历史' not in prompt
    assert (hub.ws / '.tailai_uploads' / rel_path).read_bytes() == b'a'
    assert commands.empty()

    continuation = hub.runner._active_tasks[hub.tid]
    (hub.ws / 'continue').touch()
    await asyncio.wait_for(continuation, 3)
    queued_command = await asyncio.wait_for(commands.get(), 2)
    assert '原本的待发消息' in queued_command['prompt']
    await asyncio.wait_for(hub.runner._active_tasks[hub.tid], 3)


@pytest.mark.anyio
async def test_interrupt_serialization_and_finished_turn_fallback(hub, monkeypatch):
    completions = asyncio.Queue()

    async def execute(**kwargs):
        complete = asyncio.Event()
        completions.put_nowait(complete)
        await complete.wait()
        return kwargs['acc'], 0, ''

    waiting, release = asyncio.Event(), asyncio.Event()
    stop_calls = []
    original_stop = hub.runner.stop_and_wait

    async def stop(tid, *, soft=False):
        stop_calls.append(soft)
        waiting.set()
        await release.wait()
        if soft:
            old_completion.set()
        await original_stop(tid, soft=soft)

    monkeypatch.setattr(hub.runner, '_execute_cli_once', execute)
    monkeypatch.setattr(hub.runner, 'stop_and_wait', stop)
    first = await hub.post(text='起始', engine='droid')
    old_id = first['thread']['active_turn_id']
    old_completion = await asyncio.wait_for(completions.get(), 2)
    first_request = asyncio.create_task(hub.post(mode='interrupt', text='续聊', engine='droid', turn_id=old_id))
    try:
        await asyncio.wait_for(waiting.wait(), 2)
        second_request = asyncio.create_task(hub.post(status=409, mode='interrupt', text='并发旧请求', engine='droid', turn_id=old_id))
        await asyncio.sleep(0)
        assert not second_request.done()
    finally:
        release.set()
    continued = await first_request
    await second_request
    assert continued['interrupted_turn_id'] == old_id and stop_calls == [True]

    completion = await asyncio.wait_for(completions.get(), 2)
    task = hub.runner._active_tasks[hub.tid]
    completion.set()
    await asyncio.wait_for(task, 2)
    fallback = await hub.post(mode='interrupt', text='原轮刚结束', engine='droid', turn_id=continued['thread']['active_turn_id'])
    assert not fallback['interrupted'] and fallback['interrupted_turn_id'] is None
    assert stop_calls == [True]
    completion = await asyncio.wait_for(completions.get(), 2)
    task = hub.runner._active_tasks[hub.tid]
    completion.set()
    await asyncio.wait_for(task, 2)

    pooled = await hub.post(text='常驻能力检查', engine='agy')
    await hub.post(status=409, mode='interrupt', text='应当拒绝', engine='agy', turn_id=pooled['thread']['active_turn_id'])
    assert stop_calls == [True]
    with pytest.raises(ValueError, match='不可直接作为主引擎'):
        await hub.runner.interrupt_and_continue(hub.tid, None, '自定义渠道', engine='custom_fixture')
    response = await hub.client.post('/api/threads/new/send', json=dict(mode='interrupt', text='新会话', engine='droid'))
    assert response.status_code == 409


@pytest.mark.anyio
async def test_interrupt_escalates_signals(monkeypatch):
    signals = []

    def kill(pid, sig):
        assert pid == -2**31
        if sig:
            signals.append(sig)

    monkeypatch.setattr(cli.os, 'kill', kill)
    await cli._terminate_pids_and_pgid(2**31, (), grace_seconds=0, first_signal=signal.SIGINT)
    assert signals == [signal.SIGCONT, signal.SIGINT, signal.SIGTERM, signal.SIGKILL]


@pytest.mark.anyio
async def test_runner_close_reaps_kimi_acp_pool(hub, monkeypatch):
    close_kimi = AsyncMock()
    monkeypatch.setattr(kimi_acp_server, 'close_kimi_pool', close_kimi)
    await hub.runner.close()
    close_kimi.assert_awaited_once_with()


@pytest.mark.anyio
async def test_bootstrap_exposes_engine_ui_meta(hub, monkeypatch):
    monkeypatch.setattr(hub.runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    response = await hub.client.get('/api/bootstrap')
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload['engine_ui_meta'] == get_engine_ui_meta()
    assert {'engines', 'threads', 'engine_accounts', 'slash_capabilities'} <= payload.keys()
    assert payload['engines'] == []


@pytest.mark.anyio
async def test_account_gateway_and_drain_close_all_pools(hub, monkeypatch):
    closures = [AsyncMock() for _ in range(5)]
    for module, name, close in zip(
        (codex_server, agy_acp_server, pi_rpc_server, kimi_acp_server, dsh_acp_server),
        ('close_codex_pool', 'close_agy_pool', 'close_pi_pool', 'close_kimi_pool', 'close_dsh_pool'),
        closures,
    ):
        monkeypatch.setattr(module, name, close)
    monkeypatch.setattr(hub.runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *a, **kw: [])

    account = ea.change(hub.db, 'agy', name='备用账号')['items'][-1]['id']
    switched = await hub.client.post('/api/engine-accounts/agy/switch', json={'account': account})
    assert switched.status_code == 200 and switched.json()['active'] == account
    assert [close.await_count for close in closures] == [1, 1, 1, 1, 1]

    provider = cp.upsert_custom_provider(hub.db, '测试渠道', 'https://example.test/v1',
                                         'test-only', 'openai', 'oracle_sg', ['test-model'], provider_id='fixture')
    changed = await hub.client.post('/api/gateways/bind-cli', json={'engine': 'pi', 'provider_id': provider['id']})
    assert changed.status_code == 200, changed.text
    assert [close.await_count for close in closures] == [2, 2, 2, 2, 2]

    drain = hub.app.state.drain
    try:
        assert (await drain.begin(DrainOptions()))['draining']
        assert [close.await_count for close in closures] == [3, 3, 3, 3, 3]
    finally:
        await drain.close(hub.db)
    assert [close.await_count for close in closures] == [4, 4, 4, 4, 4]


@pytest.mark.anyio
async def test_close_cli_pools_attempts_all_before_raising(monkeypatch):
    closures = [AsyncMock() for _ in range(5)]
    closures[2].side_effect = RuntimeError('关闭连接池失败')
    for module, name, close in zip(
        (codex_server, agy_acp_server, pi_rpc_server, kimi_acp_server, dsh_acp_server),
        ('close_codex_pool', 'close_agy_pool', 'close_pi_pool', 'close_kimi_pool', 'close_dsh_pool'),
        closures,
    ):
        monkeypatch.setattr(module, name, close)
    with pytest.raises(RuntimeError, match='关闭连接池失败'):
        await close_cli_pools()
    assert [close.await_count for close in closures] == [1, 1, 1, 1, 1]
