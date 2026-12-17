import asyncio
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import custom_providers as providers
from modules.attachments import save_attachments
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager, build_cli_command
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


def test_agy_steps_and_result():
    acc = StreamTurnAccumulator('agy')

    def feed(index, kind, state, **fields):
        acc.feed_line(json.dumps(dict(event='step_update', step_update=dict(step_index=index, state=state, step_type=kind, **fields))))

    feed(1, 'agent_response', 'ACTIVE', text_delta='先查', reasoning='理由')
    feed(1, 'agent_response', 'DONE', text_delta='日志')
    feed(1, 'agent_response', 'DONE', text_delta='日志')
    assert acc.content == '先查日志'
    feed(2, 'tool', 'ACTIVE')
    feed(3, 'agent_response', 'ACTIVE', text_delta='再查')
    feed(3, 'agent_response', 'DONE', text_delta='再查')
    feed(4, 'tool', 'DONE')
    feed(5, 'agent_response', 'ACTIVE', text_delta='结')
    acc.feed_line(json.dumps(dict(event='result', result=dict(status='SUCCESS', response='结论全文。'))))
    assert (acc.content, acc.thinking) == ('结论全文。', '理由\n\n先查日志\n\n再查')


def test_agy_result_strips_archived_steps():
    acc = StreamTurnAccumulator('agy')
    for index, text in enumerate(('先查日志', None, '再查', None, '结论')):
        step = dict(step_index=index, step_type='tool' if text is None else 'agent_response', state='DONE')
        if text:
            step['text_delta'] = text
        acc.feed_line(json.dumps(dict(event='step_update', step_update=step)))
    for result in ('先查日志\n\n再查\n\n结论全文。', '先查日志\n\n再查', '结'):
        acc.feed_line(json.dumps(dict(event='result', result=dict(response=result))))
        assert acc.content == '结论全文。'
        assert acc.thinking == '先查日志\n\n再查'


def _agy_sequence(*texts):
    acc = StreamTurnAccumulator('agy')
    for index, text in enumerate(texts):
        step = dict(step_index=index, step_type='tool' if text is None else 'agent_response',
                    state='DONE', text_delta=text)
        acc.feed_line(json.dumps(dict(event='step_update', step_update=step)))
    return acc


@pytest.mark.parametrize('texts', [
    (None, '核查中\n', '等待回调', None, '结'),
    ('核查中\n', None, '等待回调', '结'),
])
def test_agy_consecutive_responses(texts):
    acc = _agy_sequence(*texts)
    assert acc._archived_parts == ['核查中', '等待回调']
    assert (acc.thinking, acc.content) == ('核查中\n\n等待回调', '结')
    acc.feed_line(json.dumps(dict(event='result', result=dict(response='核查中\n等待回调\n结论全文。'))))
    assert acc.content == '结论全文。'


@pytest.mark.parametrize(('current', 'response', 'expected'), [
    ('结', '第一 项\n改写第二项\n结论', '结'),
    ('结', '改写第一项\n第二项\n结论', '结'),
    ('结', '结论全文。', '结论全文。'),
    ('结', '第一 项\n第二项', '结'),
    ('结', '第一 项\n第二项\n结论\n\n    保持缩进', '结论\n\n    保持缩进'),
    ('', '前言\n第一 项\n结论', ''),
    ('', '独立正文', '独立正文'),
])
def test_agy_result_reconciliation(current, response, expected):
    acc = _agy_sequence('第一\n\n项', None, '第二项', None, current)
    acc.feed_line(json.dumps(dict(event='result', result=dict(response=response))))
    assert acc.content == expected


def test_agy_model_effort_flags():
    for model in ('gemini-4-neon-xhigh', 'gemini-pro-orchestrator-neon', 'gemini-2.5-pro'):
        cmd, _ = build_cli_command('agy', 'hi', '/tmp', model=model, effort='high')
        if model == 'gemini-2.5-pro':
            assert cmd[cmd.index('--effort') + 1] == 'high'
        else:
            assert '--effort' not in cmd


def test_droid_stream_and_resume():
    cmd, stdin = build_cli_command('droid', 'hello', '/tmp', 'custom-model', 'medium', 'plan', 'session')
    assert cmd[1:11] == ['exec','-o','stream-json','--cwd','/tmp','--use-spec','-m','custom-model','-r','medium']
    assert cmd[11:13] == ['-s','session'] and cmd[-1] == 'hello' and stdin is None
    acc = StreamTurnAccumulator('droid')
    for event in [dict(type='system', session_id='abc'), dict(type='delta', delta='先读取'),
                  dict(type='tool_use', id='one', name='read'), dict(type='tool_result', id='one', output='ok'),
                  dict(type='message', role='assistant', text='答案', usage=dict(input_tokens=44))]:
        acc.feed_line(json.dumps(event))
    assert (acc.session_id, acc.thinking, acc.content, acc.input_tokens) == ('abc','先读取','答案',44)
    assert acc.tool_events[0]['status'] == 'done'


def test_file_tools(tmp_path):
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    target = workspace / 'sample'
    target.write_text('first\nsecond')
    outside = tmp_path / 'outside'
    outside.write_text('secret needle')
    (workspace / 'link').symlink_to(outside)

    def tool(name, args, writes=False):
        return asyncio.run(providers._exec_local_tool(name, args, str(workspace), writes))

    edit = dict(path='sample', old_text='first', new_text='third')
    assert tool('edit_file', edit)[1]
    assert not tool('edit_file', edit, True)[1] and target.read_text() == 'third\nsecond'
    assert tool('edit_file', edit, True)[1]
    assert 'sample:1' in tool('search_files', dict(pattern='third'))[0]
    assert 'needle' not in tool('search_files', dict(pattern='needle'))[0]
    assert tool('search_files', dict(pattern='needle',path='../outside'))[1]
    assert tool('edit_file', dict(edit,path='link',old_text='needle'), True)[1]


@pytest.mark.parametrize('protocol', ['openai', 'openai-responses'])
def test_multimodal_stream_and_limit(tmp_path, monkeypatch, protocol):
    _, attachments = save_attachments(tmp_path, [dict(name='a.png', data='YQ==')])
    requests = []

    def handle(request):
        payload = json.loads(request.content)
        requests.append(payload)
        number = len(requests)
        if protocol == 'openai':
            message = dict(content='总结') if number == 36 else dict(content='读取',tool_calls=[dict(id=str(number),function=dict(name='list_dir',arguments='{}'))])
            return httpx.Response(200,json=dict(choices=[dict(message=message)]))
        item = dict(type='function_call', call_id='c1', name='list_dir', arguments='{}')
        chunks = [dict(type='response.function_call_arguments.delta',output_index=0,delta='{}'),
                  dict(type='response.output_item.done',output_index=0,item=item)] if number == 1 else [
                      dict(type='response.reasoning_summary_text.delta',delta='理由'),dict(type='response.output_text.delta',delta='总结')]
        chunks.append(dict(type='response.completed', response=dict(usage=dict(input_tokens=5))))
        return httpx.Response(200,headers={'content-type':'text/event-stream'},text=''.join('data: '+json.dumps(event)+'\n\n' for event in chunks))

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kwargs: client)
    acc = StreamTurnAccumulator('custom_test')
    rc, _ = asyncio.run(providers.run_openai_chat_agent_turn(dict(protocol=protocol, base_url='https://example.test', api_key=''),
                'model','','看看',str(tmp_path),'plan',None,acc,lambda:None,lambda:False,attachments))
    assert rc == 0 and acc.content == '总结'
    if protocol == 'openai':
        assert requests[0]['messages'][1]['content'][1]['image_url']['url'] == 'data:image/png;base64,YQ=='
        assert len(requests) == 36 and 'tools' not in requests[-1] and acc.thinking.count('读取') == 35
    else:
        assert requests[0]['input'][0]['content'][1]['image_url'] == 'data:image/png;base64,YQ=='
        assert requests[-1]['input'][-1]['type'] == 'function_call_output'
        assert len(requests) == 2 and acc.input_tokens == 10


def test_turn_exit_error(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    monkeypatch.setattr(router, 'probe_exit', AsyncMock(return_value=dict(ok=True)))
    acc = StreamTurnAccumulator('agy')
    acc.content = '半句'
    monkeypatch.setattr(runner, '_execute_cli_once', AsyncMock(return_value=(acc, 19, '断开')))
    tid = db.create_thread(workspace_dir=str(tmp_path))['id']

    async def run():
        await runner.start_turn(tid, '问题', 'agy', exit_choice='direct')
        await runner._active_tasks[tid]

    asyncio.run(run())
    msg = db.list_messages(tid)[-1]
    assert (msg['status'], msg['content']) == ('error','半句') and '19' in msg['error_text']


@pytest.mark.parametrize('saved', [False,True])
def test_bootstrap_swr(tmp_path, monkeypatch, saved):
    db = HubDatabase(tmp_path / 'db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    if saved:
        db.set_setting('swr_engines', dict(ts=1,value=[dict(id='snapshot')]))
    refresh_started = threading.Event()
    release_refresh = threading.Event()

    async def slow():
        refresh_started.set()
        await asyncio.to_thread(release_refresh.wait)
        return []

    monkeypatch.setattr(runner, '_refresh_engines', slow)
    monkeypatch.setattr(router, '_refresh_exits', slow)
    with TestClient(build_api_app(db,router,runner), client=('127.0.0.1',50000)) as client:
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(client.get, '/api/bootstrap', headers={'X-Real-IP':"100." + "64.0.9"})
            try:
                assert refresh_started.wait(2), '后台刷新未启动'
                if saved:
                    # 已保存快照必须立即返回，不能被缓慢的后台刷新阻塞。
                    response = future.result(timeout=2)
                else:
                    release_refresh.set()
                    response = future.result(timeout=5)
            finally:
                release_refresh.set()
        assert response.status_code == 200
        assert (response.json()['engines'][0]['id'] == 'snapshot') == saved


def test_replay_and_attachments(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db,router)
    monkeypatch.setattr(runner, '_run_turn_task', AsyncMock())
    with TestClient(build_api_app(db,router,runner),client=('127.0.0.1',50000),headers={'X-Real-IP':"100." + "64.0.9"}) as client:
        def post(url, **payload):
            response = client.post('/api/threads/'+url,json=payload)
            assert response.status_code == 200, response.text
            return response.json()
        first = post('new/send',text='hello',workspace_dir=str(tmp_path),engine='droid')
        tid = first['thread']['id']
        response = client.patch('/api/threads/'+tid,json=dict(title='renamed',pinned=1))
        assert response.json()['thread']['pinned'] and db.get_thread(tid)['title'] == 'renamed'
        sent = post(tid+'/send-with-files',text='图片',attachments=[dict(name='test.png',data='YQ==')])
        user = sent['user_message']
        assistant = sent['assistant_message']
        preview = client.get('/api/threads/'+tid+'/uploads/'+user['attachments'][0]['rel_path'])
        assert preview.content == b'a' and preview.headers['cache-control'] == 'private, max-age=86400'
        historic = dict(session_id='old',synced_msg_id=first['assistant_message']['id'])
        db.update_thread(tid, engine_sessions=dict(droid=historic,agy=dict(session_id='bad',synced_msg_id=assistant['id'])))
        again = post(f"{tid}/messages/{assistant['id']}/regenerate")
        assert again['user_message'] == user and again['assistant_message']['id'] > assistant['id']
        assert db.get_thread(tid)['engine_sessions'] == dict(droid=historic)
        edited = post(f"{tid}/messages/{user['id']}/edit",content='新问题',engine='droid')
        assert edited['user_message']['attachments'] == user['attachments']
        assert edited['user_message']['content'] == '新问题'
        assert len(db.list_messages(tid)) == 4
