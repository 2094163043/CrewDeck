"""真实 App Server 与临时回环模型端；不使用生产账号或外部模型。"""
import asyncio
import json
import os
import shutil

import pytest

from modules.cli_runners import StreamTurnAccumulator
from modules.codex_server import run_codex_server
from modules.turn_control import TurnControl


def test_native_steer(tmp_path):
    binary = shutil.which('codex')
    if not binary:
        pytest.skip('未安装 Codex')

    async def scenario():
        release = asyncio.Event()
        request_seen = asyncio.Event()
        requests = []

        async def serve(reader, writer):
            try:
                head = (await reader.readuntil(b'\r\n\r\n')).decode()
                length = next((int(h.split(':',1)[1]) for h in head.splitlines() if h.lower().startswith('content-length:')), 0)
                body = await reader.readexactly(length)
                if not head.startswith('POST /v1/responses '):
                    writer.write(b'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n'); return
                requests.append(body)
                writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n')
                def event(kind, **kw):
                    writer.write(('data: '+json.dumps(dict(type=kind,**kw))+'\n\n').encode())
                event('response.created',response=dict(id='resp',status='in_progress'))
                await writer.drain()
                request_seen.set()
                await release.wait()
                item = dict(type='message',id='m',role='assistant',content=[dict(type='output_text',text='完成')])
                event('response.output_item.added',item=dict(item,content=[]),output_index=0)
                event('response.output_text.delta',delta='完成',item_id='m',output_index=0,content_index=0)
                event('response.output_item.done',item=item,output_index=0)
                event('response.completed',response=dict(id='resp',status='completed',output=[item]))
                await writer.drain()
            finally:
                writer.close()

        server = await asyncio.start_server(serve,'127.0.0.1',0)
        port = server.sockets[0].getsockname()[1]
        home = tmp_path/'home'; home.mkdir()
        (home/'config.toml').write_text(f'''model_provider = "fixture"
model = "gpt-5.4"
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:{port}/v1"
wire_api = "responses"
''')
        env = dict(HOME=str(home),CODEX_HOME=str(home), PATH=os.environ['PATH'],
                   NO_PROXY='127.0.0.1',HTTPS_PROXY='http://127.0.0.1:1',HTTP_PROXY='http://127.0.0.1:1')
        control = TurnControl(123,'app-server',lambda items:None)
        acc = StreamTurnAccumulator('codex')
        async with server:
            task = asyncio.create_task(run_codex_server(binary=binary,workspace=str(tmp_path),env=env,preexec=None,
                prompt='测试', model='gpt-5.4',effort='low',permission='plan',resume=None,attachments=[],
                control=control,acc=acc,progress=lambda:None,register=lambda proc:None))
            try:
                async with asyncio.timeout(18):
                    while not request_seen.is_set():
                        if task.done(): pytest.fail(str(task.result()[1:]))
                        await asyncio.sleep(.02)
                    for key in ('first','second'):
                        control.submit(key,key,[])
                    while any(i['status']=='waiting' for i in control.items.values()):
                        if task.done(): pytest.fail(str(task.result()[1:]))
                        await asyncio.sleep(.02)
                    assert [i['status'] for i in control.items.values()] == ['accepted','accepted']
                    assert not task.done() and len(requests)==1
                    release.set()
                    _, rc, error = await task
                    assert rc==0, error
                    assert acc.content and acc.session_id
            finally:
                release.set()
                if not task.done(): task.cancel()
                await asyncio.gather(task,return_exceptions=True)
    asyncio.run(scenario())
