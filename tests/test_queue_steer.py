import asyncio
from types import SimpleNamespace

import httpx
import pytest

from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.context_bridge import _format_message_for_handoff
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture
async def hub(tmp_path, monkeypatch):
    # HTTP 用例验证业务链路，不应继承运维进程的强制密码模式。
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')
    ws = tmp_path / 'work'
    db = HubDatabase(tmp_path / 'db')
    tid = db.create_thread(workspace_dir=str(ws))['id']
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    calls = asyncio.Queue()

    async def probe(_exit):
        return {'ok': True}

    async def execute(**args):
        completion = asyncio.get_running_loop().create_future()
        calls.put_nowait((args, completion))
        return StreamTurnAccumulator(args['engine']), await completion, ''

    monkeypatch.setattr(router, 'before_turn', probe)
    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    app = build_api_app(db, router, runner)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://localhost',
                                headers={'X-Real-IP': '100.127.255.255'}) as client:
        url = f'/api/threads/{tid}'

        async def post(path, **body):
            response = await client.post(url + path, json=body)
            assert response.status_code == 200, response.text
            return response.json()

        async def next_call():
            return await asyncio.wait_for(calls.get(), 2)

        events = runner.subscribe(tid)
        try:
            yield SimpleNamespace(**locals())
        finally:
            runner.clear_queued_turns(tid)
            await runner.stop_and_wait(tid)


async def test_queue_fifo_and_broadcasts(hub):
    started = await hub.post('/send', mode='queue', text='开始')
    assert not started['queued'] and started['thread']['running']
    _, completion = await hub.next_call()
    for text in ('第一条', '第二条'):
        result = await hub.post('/send', mode='queue', text=text, model=text)
        assert result['queued'] and result['queued_item']['text'] == text
    completion.set_result(0)
    first, finish_first = await hub.next_call()
    assert first['model'] == '第一条'
    assert [m['content'] for m in hub.db.list_messages(hub.tid) if m['role']=='user'] == ['开始', '第一条']
    finish_first.set_result(0)
    second, _ = await hub.next_call()
    assert second['model'] == '第二条' and second['assistant_msg_id'] != first['assistant_msg_id']
    assert [m['content'] for m in hub.db.list_messages(hub.tid) if m['role']=='user'] == ['开始', '第一条', '第二条']
    events = []
    while not hub.events.empty():
        events.append(hub.events.get_nowait())
    assert [len(e['queued_turns']) for e in events if e['type']=='queue_updated'] == [1,2,1,0]


async def test_remove_attachment(hub):
    await hub.post('/send', text='开始')
    result = await hub.post('/send-with-files', mode='queue', attachments=[dict(name='文件.txt', data='YQ==')])
    item = result['queued_item']
    assert item['text'] == '请查看附件。' and 'attachment_folders' not in item
    path = hub.ws / '.tailai_uploads' / item['attachments'][0]['rel_path']
    assert path.read_bytes() == b'a'
    response = await hub.client.delete(hub.url + '/queue/' + item['id'])
    assert response.json()['removed'] == item and not path.parent.exists()


async def test_unsupported_and_stale_turn_never_interrupt(hub):
    start = await hub.post('/send', text='开始', engine='claude')
    first_id = start['assistant_message']['id']
    assert not start['thread']['supports_steer']
    assert start['thread']['supports_interrupt'] and start['thread']['running_input_mode'] == 'interrupt'
    _, done = await hub.next_call()
    item = (await hub.post('/send', text='稍后', mode='queue', engine='codex'))['queued_item']
    payload = dict(text='修正', mode='steer', turn_id=first_id, request_id='a')
    assert (await hub.client.post(hub.url+'/send', json=payload)).status_code == 409
    assert (await hub.client.post(hub.url+'/queue/'+item['id']+'/promote')).status_code == 409
    assert not done.done() and hub.calls.empty()
    done.set_result(0)
    second, finish = await hub.next_call()
    assert second['assistant_msg_id'] != first_id
    assert (await hub.client.post(hub.url+'/send', json=payload)).status_code == 409
    assert (await hub.client.post(hub.url+'/stop', json={'turn_id':first_id})).status_code == 409
    assert not finish.done() and len(hub.db.list_messages(hub.tid)) == 4


async def test_pending_ended_and_rejected_are_preserved(hub):
    start = await hub.post('/send', text='开始', engine='codex')
    first_id = start['thread']['active_turn_id']
    _, done = await hub.next_call()
    payload = dict(text='修正', mode='steer', turn_id=first_id, request_id='a')
    receipt = (await hub.post('/send', **payload))['instruction']
    assert receipt['status'] == 'waiting' and receipt == (await hub.post('/send', **payload))['instruction']
    control = hub.runner._controls[hub.tid]
    control.resolve(control.take()[0], '引擎拒绝')
    await hub.post('/send', **dict(payload,request_id='b',text='再补充'))
    task = hub.runner._active_tasks[hub.tid]
    done.set_result(0)
    await task
    original, reply = hub.db.list_messages(hub.tid)
    assert reply['id'] == first_id and reply['status'] == 'done'
    assert [(i['text'],i['status']) for i in reply['instructions']] == [('修正','failed'),('再补充','failed')]
    assert hub.calls.empty() and (await hub.client.post(hub.url+'/send', json=payload)).status_code == 409


@pytest.mark.parametrize('stop', [True, False])
async def test_pause_on_stop_or_error(hub, stop):
    await hub.post('/send', text='开始')
    _, completion = await hub.next_call()
    await hub.post('/send', text='稍后', mode='queue')
    task = hub.runner._active_tasks[hub.tid]
    if stop:
        await hub.post('/stop')
    completion.set_result(0 if stop else 1)
    await asyncio.wait_for(task, 2)
    snapshot = (await hub.client.get(hub.url)).json()
    assert snapshot['messages'][-1]['status'] == ('cancelled' if stop else 'error')
    assert snapshot['thread']['queue_paused'] and not snapshot['thread']['running']
    result = await hub.post('/send', text='仍然等待', mode='queue')
    assert result['queued'] and result['thread']['queued_count'] == 2
    assert (await hub.client.delete(hub.url + '/queue')).json()['cleared'] == 2


async def test_legacy_conflict_and_capacity(hub):
    await hub.post('/send', text='开始')
    assert (await hub.client.post(hub.url + '/send', json={'text': '不排队'})).status_code == 409
    for index in range(10):
        await hub.post('/send', mode='queue', text=str(index))
    full = await hub.client.post(hub.url + '/send', json=dict(mode='queue', text='超限'))
    assert full.status_code == 400 and '最多 10 条' in full.json()['detail']


@pytest.mark.parametrize('reject', [False, True])
async def test_model_loop_steer_during_tool(hub, monkeypatch, reject):
    import json
    from modules import custom_providers as cp
    engine = 'custom_fixture'
    hub.db.set_setting(cp.CUSTOM_PROVIDERS_KEY,[dict(id=engine, name='测试渠道', base_url='https://fixture.invalid/v1',
        api_key='test-only', protocol='openai', models=['test'], default_model='test')])
    tool_started, tool_done, receiving, respond = (asyncio.Event() for _ in range(4))
    calls = []

    async def tool(*args):
        tool_started.set()
        await tool_done.wait()
        return '工具结果', False

    async def upstream(req):
        calls.append(json.loads(req.content)['messages'])
        if len(calls) == 1:
            msg = dict(content='已有输出',tool_calls=[dict(id='tool',type='function',function=dict(name='list_dir',arguments='{}'))])
        else:
            receiving.set()
            await respond.wait()
            if reject:
                return httpx.Response(403, text='fixture rejected')
            msg = dict(content='完成')
        return httpx.Response(200,json=dict(choices=[dict(message=msg)]))

    monkeypatch.setattr(cp, '_exec_local_tool', tool)
    client = httpx.AsyncClient
    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **kw: client(transport=httpx.MockTransport(upstream)))
    async with asyncio.timeout(5):
        from modules.turn_control import TurnControl
        control = TurnControl(1, 'model-loop', lambda _: None)
        acc = StreamTurnAccumulator(engine)
        task = asyncio.create_task(cp.run_openai_chat_agent_turn(
            cp.get_custom_provider(hub.db, engine), '', '', '开始', str(hub.db.db_path.parent),
            'auto', None, acc, lambda: None, lambda: False, turn_control=control))
        await tool_started.wait()
        for key in ('first', 'second'):
            item = control.submit(key, key, [])
            assert control.submit(key, key, []) is item and item['status'] == 'waiting'
        tool_done.set()
        await receiving.wait()
        assert [m['content'] for m in calls[1][-3:]] == ['工具结果', 'first', 'second']
        respond.set()
        rc, _ = await task
        assert bool(rc) is reject
        control.close()
        assert [i['status'] for i in control.items.values()] == (['failed'] if reject else ['accepted']) * 2
