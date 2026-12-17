import asyncio
import gzip
import hashlib
import json
import os
import secrets
import socket
import subprocess
import sys
import time
from contextlib import ExitStack
from pathlib import Path

import httpx
import pytest
import websockets
from modules import drain_control
from fastapi.testclient import TestClient
from websockets.exceptions import ConnectionClosed

from modules.db import HubDatabase
from modules.edge_router import create_router


PROJECT = Path(__file__).resolve().parents[1]


def test_recovery_preserves_only_fresh_live_leases(tmp_path):
    db = HubDatabase(tmp_path / 'hub.db')
    for kind in ('live', 'own', 'expired', 'dead', 'absent'):
        tid = db.create_thread(title=kind)['id']
        db.add_message(tid, 'assistant', '部分输出', status='streaming')
        db.set_thread_run_state(tid, last_status='running')
        if kind == 'own':
            db.upsert_run_lease(tid)
        elif kind != 'absent':
            db.upsert_run_lease(tid, instance_id='上一槽', pid=2**31-1 if kind == 'dead' else os.getpid(),
                                updated_at=time.time() - (180 if kind == 'expired' else 0))
    db.recover_interrupted_runs()
    for thread in db.list_threads():
        live = thread['title'] in ('live', 'own')
        assert thread['last_status'] == ('running' if live else 'interrupted')
        msg, = db.list_messages(thread['id'])
        assert (msg['status'], msg['content']) == ('streaming' if live else 'interrupted', '部分输出')
        assert (thread['id'] in db.list_live_leased_thread_ids()) == live
    db.close()


@pytest.mark.parametrize('peer', ['127.0.0.1', '::1', '192.0.2.88'])
def test_router_control_direct_only(tmp_path, monkeypatch, peer):
    path = tmp_path / 'router.json'
    monkeypatch.setenv('HUB_ROUTER_STATE_PATH', str(path))
    # ASGI 虚拟客户端没有内核套接字，实际反查由下方三进程测试覆盖。
    monkeypatch.setattr(drain_control, 'direct_socket', lambda *_: True)
    with TestClient(create_router(), client=(peer, 22001)) as client:
        for headers in ({'X-TailAI-Admin-Node': ''}, {'X-Forwarded-For': '127.0.0.1'}, {'X-Real-IP': ''},
                        {'Sec-Fetch-Site': 'cross-site'}):
            for method, route in [('GET', 'status'), ('POST', 'clear-draining'), ('POST', 'switch'), ('GET', 'unknown')]:
                assert client.request(method, '/__router__/' + route, headers=headers).status_code == 403
        assert client.get('/__router__/status').status_code == (200 if peer in ('127.0.0.1', '::1') else 403)


@pytest.mark.parametrize('group,allowed', [('tailscaled.service', False), ('caddy.service', False),
                                          ('sshd.service', True), ('', False)])
def test_headerless_relay_cgroup(monkeypatch, group, allowed):
    output = 'cgroup:/system.slice/' + group if group else ''
    monkeypatch.setattr(subprocess, 'run', lambda *a, **kw: subprocess.CompletedProcess(a, 0, stdout=output))
    assert drain_control.direct_socket(('127.0.0.1', 23456), ('127.0.0.1', 23457)) is allowed


# 仅替换测试子进程中的模型执行和外网探测，真实请求与任务管理仍由 app.py 接管。
SLOT_MAIN = """
import asyncio, os, runpy
from pathlib import Path
from modules.cli_runners import ThreadRunManager, StreamTurnAccumulator
from modules.exit_proxy import LocalExitProxyRouter

async def execute(self, **args):
    root = Path(os.environ['HUB_APP_ROOT'])
    (root / 'started').touch()
    acc = args['acc']
    acc.input_tokens, acc.output_tokens, acc.cost_usd = 40, 5, .01
    run = self.db.create_subagent_run(thread_id=args['thread_id'], message_id=args['assistant_msg_id'],
                                      harness='agy', model='fixture', task='跨槽子代理进度')
    step = 0
    async with asyncio.timeout(35):
        while not (root / 'finish').exists():
            step += 1
            self.db.update_subagent_run(run['id'], input_tokens=60 + step, output_tokens=10 + step,
                                        cost_usd=.02 + step / 10000,
                                        stage_metrics={'usage_source': 'reported'})
            await asyncio.sleep(.5)
    acc.content = '排空前完整落盘'
    return acc, 0, ''

async def probe(self, exit_id):
    return {'ok': True, 'ip': '127.0.0.1'}

ThreadRunManager._execute_cli_once = execute
LocalExitProxyRouter.before_turn = probe
runpy.run_path('app.py', run_name='__main__')
"""


class Cluster:
    def __init__(self, root, stack):
        self.root = root
        self.stack = stack
        (root / 'static').symlink_to(PROJECT / 'static', target_is_directory=True)
        with ExitStack() as reserved:
            self.ports = {}
            for name in ('router', 'blue', 'green', 'blue_exit', 'green_exit'):
                sock = reserved.enter_context(socket.socket())
                sock.bind(('127.0.0.1', 0))
                port = sock.getsockname()[1]
                assert port not in (18880, 18881, 18882, 18891, 18892)
                self.ports[name] = port
        self.state = root / 'router.json'
        self.state.write_text(json.dumps(dict(active_slot='blue', active_upstream=self.url('blue'),
                                               draining_slot=None, draining_upstream=None)))
        self.runtime = root / 'runtime'
        self.runtime.mkdir()
        self.control_token = secrets.token_urlsafe(32)
        token_path = self.runtime / 'control.token'
        token_path.write_text(self.control_token)
        token_path.chmod(0o600)
        self.headers = {'X-TailAI-Control-Token': self.control_token}
        self.processes = {}

    def url(self, name):
        return f'http://127.0.0.1:{self.ports[name]}'

    def ws(self, path):
        return websockets.connect(self.url('router').replace('http:', 'ws:') + path, proxy=None, close_timeout=2)

    def start(self, name, program=None):
        env = dict(os.environ, HUB_APP_ROOT=str(self.root), HOME=str(self.root / 'home'),
                   HUB_RUNTIME_DIR=str(self.root / 'runtime'), HUB_HTTP_HOST='127.0.0.1',
                   HUB_ROUTER_HOST='127.0.0.1', HUB_ROUTER_PORT=str(self.ports['router']),
                   HUB_ROUTER_POLL_INTERVAL='.08', HUB_ROUTER_STATE_PATH=str(self.state),
                   HUB_BLUE_PORT=str(self.ports['blue']), HUB_GREEN_PORT=str(self.ports['green']))
        # 隔离线上鉴权配置，确保测试子进程使用临时库的初始管理员流程。
        env.pop('HUB_ACCESS_MODE', None)
        env.pop('HUB_TRUST_ADMIN_NODE_HEADER', None)
        if name == 'router':
            cmd = ['router.py']
        else:
            env.update(HUB_SLOT=name, HUB_HTTP_PORT=str(self.ports[name]),
                       HUB_EXIT_PROXY_PORT=str(self.ports[name + '_exit']))
            cmd = ['-c', program or SLOT_MAIN]
        log = self.stack.enter_context((self.root / (name + '.log')).open('ab'))
        proc = subprocess.Popen([sys.executable, *cmd], cwd=PROJECT, env=env, stdout=log, stderr=log)
        self.processes[name] = proc

        def cleanup():
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=3)
        self.stack.callback(cleanup)
        return proc

    async def ready(self, client, name):
        deadline = time.monotonic() + 12
        route = '/__router__/status' if name == 'router' else '/api/health'
        while time.monotonic() < deadline and self.processes[name].poll() is None:
            try:
                if (await client.get(self.url(name) + route)).status_code == 200:
                    return
            except httpx.TransportError:
                pass
            await asyncio.sleep(.05)
        pytest.fail((self.root / (name + '.log')).read_text()[-3500:])


@pytest.fixture
def cluster(tmp_path):
    with ExitStack() as stack:
        yield Cluster(tmp_path, stack)


async def receive_event(ws, predicate):
    async with asyncio.timeout(8):
        while True:
            event = json.loads(await ws.recv())
            if predicate(event):
                return event


@pytest.mark.anyio
async def test_real_bluegreen_drain(cluster):
    c = cluster
    async with httpx.AsyncClient(base_url=c.url('router'), trust_env=False, timeout=4) as client:
        blue = c.start('blue')
        await c.ready(client, 'blue')
        c.start('router')
        await c.ready(client, 'router')
        res = await client.post('/api/threads/new/send', json={'text': '排空长任务', 'engine': 'agy'})
        assert res.status_code == 200, res.text
        tid = res.json()['thread']['id']
        path = '/api/threads/' + tid
        async with c.ws('/ws/threads/' + tid + '?page=1') as original:
            assert json.loads(await original.recv())['thread']['running']
            c.start('green')
            await c.ready(client, 'green')
            fresh = (await client.get(c.url('green') + path)).json()
            assert fresh['messages'][-1]['status'] == 'streaming'
            switched = await client.post('/__router__/switch', headers=c.headers, json={'active_slot': 'green',
                                         'active_upstream': c.url('green'), 'expected_active_slot': 'blue'})
            assert switched.status_code == 200, switched.text
            assert switched.json()['draining_slot'] == 'blue'
            assert json.loads(c.state.read_text()) == switched.json()
            for headers in ({'X-Real-IP': '127.0.0.1'}, {'X-TailAI-Admin-Node': ''},
                            {'X-Forwarded-For': '192.0.2.1'}, {'Sec-Fetch-Site': 'cross-site'}):
                assert (await client.get(c.url('blue') + '/internal/runtime-status', headers=headers)).status_code == 403
                assert (await client.post(c.url('blue') + '/internal/drain', headers=headers)).status_code == 403
            status = (await client.post(c.url('blue') + '/internal/drain', headers=c.headers,
                                          json={'grace_sec': .25})).json()
            assert status['draining'] and tid in status['active_thread_ids']
            refused = await client.post(c.url('blue') + '/api/threads/new/send', json={'text': '新请求'})
            assert refused.status_code == 503 and refused.headers['x-tailai-draining'] == '1'
            refused_answer = await client.post(c.url('blue') + '/api/threads/unowned/question-response', json={})
            assert refused_answer.status_code == 503 and refused_answer.headers['x-tailai-draining'] == '1'
            # 已归属旧槽的实时提问仍进入补答处理器，由处理器校验提问编号。
            own_answer = await client.post(path + '/question-response', json={})
            assert own_answer.status_code == 400 and 'question_id' in own_answer.json()['detail']
            assert (await client.get('/api/health')).json()['slot'] == 'green'
            assert (await client.post('/api/threads', json={'title': '绿槽新会话'})).status_code == 200
            queued = (await client.post(path + '/send', json={'mode': 'queue', 'text': '测试队列'})).json()
            assert queued['queued'] and queued['queued_item']['text'] == '测试队列'
            assert (await client.delete(path + '/queue/' + queued['queued_item']['id'])).status_code == 200

            async with c.ws('/ws/events') as events, c.ws('/ws/threads/' + tid + '?page=1&slim=1') as sticky:
                initial = json.loads(await events.recv())
                assert next(t for t in initial['threads'] if t['id'] == tid)['running']
                assert json.loads(await sticky.recv())['thread']['running']
                (c.root / 'finish').touch()
                for ws in (original, sticky):
                    assert (await receive_event(ws, lambda ev: ev['type'] == 'turn_done'))['status'] == 'done'
                await receive_event(events, lambda ev: ev['type'] == 'events_snapshot' and any(
                    t['id'] == tid and t['last_status'] == 'done' and not t['running'] for t in ev['threads']))
            assert await asyncio.to_thread(blue.wait, 8) == 0
            async with asyncio.timeout(6):
                while (await client.get('/__router__/status')).json()['draining_slot'] is not None:
                    await asyncio.sleep(.08)
            saved = json.loads(c.state.read_text())
            assert saved['active_slot'] == 'green' and saved['draining_upstream'] is None
            final = (await client.get(path)).json()['messages'][-1]
            assert (final['status'], final['content']) == ('done', '排空前完整落盘')


@pytest.mark.anyio
async def test_cross_slot_snapshot_omits_foreign_turn_controls(cluster):
    c = cluster
    control_keys = {'active_turn_id', 'supports_steer', 'supports_interrupt', 'running_input_mode'}
    async with httpx.AsyncClient(base_url=c.url('router'), trust_env=False, timeout=4) as client:
        c.start('blue')
        await c.ready(client, 'blue')
        c.start('router')
        await c.ready(client, 'router')
        foreign_tid = (await client.post('/api/threads/new/send', json={'text': '蓝槽跨槽运行', 'engine': 'agy'})).json()['thread']['id']
        c.start('green')
        await c.ready(client, 'green')
        switched = await client.post('/__router__/switch', headers=c.headers, json={
            'active_slot': 'green', 'active_upstream': c.url('green'), 'expected_active_slot': 'blue'})
        assert switched.status_code == 200, switched.text
        local_tid = (await client.post('/api/threads/new/send', json={'text': '绿槽本地运行', 'engine': 'agy'})).json()['thread']['id']

        async def read_snapshots():
            response = await client.get('/api/threads')
            assert response.status_code == 200, response.text
            http_threads = {thread['id']: thread for thread in response.json()['threads']}
            async with c.ws('/ws/events') as events:
                initial = json.loads(await events.recv())
            assert initial['type'] == 'events_snapshot'
            ws_threads = {thread['id']: thread for thread in initial['threads']}
            return http_threads, ws_threads

        try:
            # 外部水位由后台轮询刷新，短暂等待快照观察到蓝槽真实租约。
            async with asyncio.timeout(2):
                while True:
                    snapshots = await read_snapshots()
                    foreign = snapshots[0].get(foreign_tid) or snapshots[1].get(foreign_tid)
                    if foreign and foreign.get('running') and (foreign.get('live_progress') or {}).get('subagent_count') == 1:
                        break
                    await asyncio.sleep(.05)
            for threads in snapshots:
                foreign = threads[foreign_tid]
                assert foreign['running'] is True
                assert control_keys.isdisjoint(foreign)
                progress = foreign['live_progress']
                assert progress['phase'] == 'tools'
                assert progress['subagent_count'] == 1
                assert progress['subagent_tokens'] >= 71
                assert progress['tokens'] == progress['main_tokens'] + progress['subagent_tokens']
                assert progress['cost_usd'] == pytest.approx(
                    progress['main_cost_usd'] + progress['subagent_cost_usd'])
                local = threads[local_tid]
                assert local['running'] is True
                assert control_keys <= local.keys()
                assert local['active_turn_id'] is not None
                assert local['supports_steer'] is True
                assert local['supports_interrupt'] is False
                assert local['running_input_mode'] == 'steer'
                assert local['live_progress']['subagent_tokens'] >= 71
            # 旧槽运行状态必须暴露合并进度；新槽再通过回环状态与全局 WS 持续同步。
            async with asyncio.timeout(3):
                while True:
                    status = await client.get(c.url('blue') + '/internal/runtime-status', headers=c.headers)
                    assert status.status_code == 200, status.text
                    old_progress = status.json()['thread_progress'].get(foreign_tid) or {}
                    if old_progress.get('main_tokens') == 45 and old_progress.get('subagent_count') == 1:
                        break
                    await asyncio.sleep(.05)
            assert old_progress['subagent_tokens'] >= 71
            assert old_progress['tokens'] == old_progress['main_tokens'] + old_progress['subagent_tokens']
            async with c.ws('/ws/events') as events:
                initial = json.loads(await events.recv())
                assert next(t for t in initial['threads'] if t['id'] == foreign_tid)['live_progress']['subagent_count'] == 1
                pushed = await receive_event(events, lambda ev: ev['type'] == 'thread_progress'
                                              and ev.get('thread_id') == foreign_tid)
                assert pushed['phase'] == 'tools' and pushed['subagent_count'] == 1
                assert pushed['tokens'] == pushed['main_tokens'] + pushed['subagent_tokens']
        finally:
            (c.root / 'finish').touch()


# 临时上游用握手、回显和两段 SSE 检查线路上的原始字节。
ECHO_MAIN = """
import asyncio, gzip, hashlib, json, os, uvicorn
from pathlib import Path
from starlette.requests import Request
from starlette.responses import JSONResponse, StreamingResponse
from starlette.websockets import WebSocket

async def app(scope, receive, send):
    slot = os.environ['HUB_SLOT']
    root = Path(os.environ['HUB_APP_ROOT'])
    if scope['type'] == 'websocket':
        ws = WebSocket(scope, receive, send)
        await ws.accept(subprotocol='demo')
        await ws.send_json(dict(slot=slot, query=scope['query_string'].decode(), headers=dict(ws.headers)))
        await ws.send_text(await ws.receive_text())
        await ws.send_bytes(await ws.receive_bytes())
        await ws.close(4101, '结束')
        return
    req = Request(scope, receive)
    path = scope['path']
    if path == '/internal/runtime-status':
        if req.headers.get('x-tailai-control-token') != Path(os.environ['HUB_RUNTIME_DIR'], 'control.token').read_text().strip():
            res = JSONResponse({'error': 'invalid control token'}, 403)
        else:
            res = JSONResponse(dict(slot=slot, active_thread_ids=['retry'], queued_thread_ids=['queued'],
                                active_pc_session_ids=['local']))
    elif path == '/stream':
        async def chunks():
            yield b'data: first\\n\\n'
            async with asyncio.timeout(6):
                while not (root / 'second').exists():
                    await asyncio.sleep(.02)
            yield b'data: last\\n\\n'
        res = StreamingResponse(chunks(), media_type='text/event-stream')
    elif path.endswith('/send'):
        digest = hashlib.sha256()
        async for part in req.stream():
            digest.update(part)
        if slot == 'blue':
            res = JSONResponse({}, 503, headers={'X-TailAI-Draining':'1'})
        else:
            res = JSONResponse(dict(digest=digest.hexdigest(), headers=dict(req.headers), query=scope['query_string'].decode()))
        res.raw_headers.extend([(b'set-cookie', b'a=1'), (b'set-cookie', b'b=2'),
                                (b'connection', b'x-remove'), (b'x-remove', b'drop')])
    elif path == '/gzip':
        from starlette.responses import Response
        res = Response(gzip.compress(b'original', mtime=0), headers={'Content-Encoding':'gzip'})
    else:
        res = JSONResponse(dict(slot=slot))
    await res(scope, receive, send)

uvicorn.run(app, host='127.0.0.1', port=int(os.environ['HUB_HTTP_PORT']), lifespan='off', proxy_headers=False)
"""


@pytest.mark.anyio
async def test_proxy_stream_headers_and_replay(cluster):
    c = cluster
    async with httpx.AsyncClient(base_url=c.url('router'), timeout=8, trust_env=False) as client:
        for name in ('blue', 'green', 'router'):
            c.start(name, ECHO_MAIN)
            await c.ready(client, name)
        payload = dict(active_slot='green', active_upstream=c.url('green'))
        assert (await client.post('/__router__/switch', headers=c.headers, json=payload)).status_code == 200
        assert (await client.get('/api/threads/queued')).json()['slot'] == 'blue'
        assert (await client.get('/api/pc/sessions/local')).json()['slot'] == 'blue'
        data = b'x' * (33 * 1024 * 1024 + 37)
        headers = {'Host': 'original.local', 'Cookie': 'c=3', 'X-TailAI-Admin-Node': 'node',
                   'Authorization': 'Bearer fixture', 'X-Real-IP': '100.127.255.255', 'X-Forwarded-For': '100.127.255.255',
                   'X-Forwarded-Proto': 'https', 'Connection': 'x-remove', 'X-Remove': 'drop'}
        path = '/api/threads/retry/send?tag=a%2Fb&tag=2'
        res = await client.post(path, content=data, headers=headers)
        assert res.status_code == 200, res.text
        echoed = res.json()
        assert echoed['digest'] == hashlib.sha256(data).hexdigest() and echoed['query'] == 'tag=a%2Fb&tag=2'
        assert res.headers.get_list('set-cookie') == ['a=1', 'b=2']
        for k, v in headers.items():
            if k not in ('Connection', 'X-Remove'):
                assert echoed['headers'][k.lower()] == v
        assert 'x-remove' not in echoed['headers'] and 'x-remove' not in res.headers

        async def streamed():
            yield b'one'
            yield b'two'
        assert (await client.post(path, content=streamed())).status_code == 503
        async with client.stream('GET', '/stream') as res:
            chunks = res.aiter_bytes()
            assert await anext(chunks) == b'data: first\n\n'
            (c.root / 'second').touch()
            assert await anext(chunks) == b'data: last\n\n'
        async with client.stream('GET', '/gzip') as res:
            assert b''.join([part async for part in res.aiter_raw()]) == gzip.compress(b'original', mtime=0)
        ws_headers = {k: v for k, v in headers.items() if k not in ('Host', 'Connection', 'X-Remove')}
        ws_headers.update({'Origin': 'https://original.local', 'X-TailAI-PC-Token': 'fixture'})
        async with websockets.connect(c.url('router').replace('http:', 'ws:') + '/ws/pc-sessions/local?q=%2F',
                                      proxy=None, additional_headers=ws_headers, subprotocols=['demo']) as ws:
            hello = json.loads(await ws.recv())
            assert hello['slot'] == 'blue' and hello['query'] == 'q=%2F' and ws.subprotocol == 'demo'
            assert all(hello['headers'][k.lower()] == v for k, v in ws_headers.items())
            await ws.send('中文')
            assert await ws.recv() == '中文'
            await ws.send(b'\x00\xff')
            assert await ws.recv() == b'\x00\xff'
            with pytest.raises(ConnectionClosed) as closed:
                await ws.recv()
            assert (closed.value.rcvd.code, closed.value.rcvd.reason) == (4101, '结束')
        cleared = await client.post('/__router__/clear-draining', headers=c.headers)
        assert cleared.json()['draining_slot'] is None
        assert (await client.get('/api/threads/queued')).json()['slot'] == 'green'


def test_paused_queue_remains_owned_until_resolved():
    from types import SimpleNamespace
    queued = {'paused', 'waiting'}
    runner = SimpleNamespace(active_thread_ids=lambda: {'active'}, queued_thread_ids=lambda: queued.copy(),
                             is_queue_paused=lambda tid: tid == 'paused')
    ctrl = drain_control.DrainControl(runner, SimpleNamespace(active_session_ids=set), None)
    ctrl.draining = True
    status = ctrl.status()
    assert status['paused_queue_thread_ids'] == ['paused']
    assert status['queued_thread_ids'] == ['paused', 'waiting']
    assert status['active_count'] == 3


def test_engine_extension_registry_lifecycle_and_disable(monkeypatch):
    from modules.engine_extensions import EngineExtensionRegistry

    events = []

    class Extension:
        def __init__(self, name, *, fail_stop=False):
            self.name, self.fail_stop = name, fail_stop

        def start(self):
            events.append(('start', self.name))

        async def stop(self):
            events.append(('stop', self.name))
            if self.fail_stop:
                raise RuntimeError('模拟停止失败')

    registry = EngineExtensionRegistry()
    first, second, broken = Extension('first'), Extension('second'), Extension('broken', fail_stop=True)
    assert registry.register('first', first) is first
    registry.register('second', second)
    registry.register('broken', broken)
    registry.register('bare', object())
    assert registry.get('first') is first and registry.get('missing') is None
    assert registry.names() == ['first', 'second', 'broken', 'bare']
    monkeypatch.setenv('HUB_DISABLED_EXTENSIONS', 'second, bare')
    registry.start_all()
    assert [event for event in events if event[0] == 'start'] == [('start', 'first'), ('start', 'broken')]
    # 单个扩展停止异常不得阻断后续扩展
    asyncio.run(registry.stop_all())
    assert [event for event in events if event[0] == 'stop'] == [
        ('stop', 'first'), ('stop', 'second'), ('stop', 'broken')]


def test_drain_stops_extensions_and_skips_duplicate_checkin():
    from types import SimpleNamespace
    from modules.engine_extensions import EngineExtensionRegistry

    stops = []

    class Extension:
        def __init__(self, name):
            self.name = name

        async def stop(self):
            stops.append(self.name)

    async def scenario():
        registry = EngineExtensionRegistry()
        registered_checkin, separate_checkin = Extension('checkin'), Extension('separate_checkin')
        dots = Extension('dots')
        registry.register('workbuddy_checkin', registered_checkin)
        runner = SimpleNamespace(active_thread_ids=lambda: set(), queued_thread_ids=lambda: set(),
                                 is_queue_paused=lambda tid: False)
        control = drain_control.DrainControl(runner, SimpleNamespace(active_session_ids=set),
                                             separate_checkin, dots=dots, extensions=registry)
        assert control.checkin is separate_checkin and control.dots is dots and control.extensions is registry
        status = await control.begin(drain_control.DrainOptions(grace_sec=0, max_wait_sec=0))
        assert status['draining'] is True
        await control.watch
        # 注册表内的 checkin 只停一次，未登记的 checkin 与 dots 仍按原逻辑停止
        assert stops == ['checkin', 'separate_checkin', 'dots']

    asyncio.run(scenario())


def test_context_catalog_merges_model_metadata_overrides(tmp_path, monkeypatch):
    from modules import usage_core

    monkeypatch.setattr(usage_core, 'HOME_DIR', tmp_path)
    monkeypatch.setitem(usage_core.MODEL_CONTEXT_WINDOWS, 'codex', {'gpt-builtin': 100_000})
    monkeypatch.setitem(usage_core.MODEL_CONTEXT_WINDOWS, 'muse', {'muse-flat': 120_000})
    db = HubDatabase(tmp_path / 'metadata.db')
    db.set_setting('model_metadata_overrides', {
        'codex': {'gpt-builtin': {'context_window': 400_000}},
        'claude': {'claude-custom': {'context_window': 500_000}},
        'muse-flat': {'context_window': 150_000},
    })
    db.set_setting('custom_providers', [
        {'id': 'custom_demo', 'model_metadata': {'demo-model': {'context_window': 123_000},
                                                  'bad': {'context_window': 0}}},
        {'id': '', 'model_metadata': {'ignored': {'context_window': 9_000}}},
    ])
    db.save_reported_window('codex', 'gpt-reported', 222_000)
    try:
        models = usage_core.context_catalog(db)['models']
    finally:
        db.close()
    assert models['codex']['gpt-builtin'] == dict(tokens=400_000, source='override')
    assert models['claude']['claude-custom'] == dict(tokens=500_000, source='override')
    assert models['muse']['muse-flat'] == dict(tokens=150_000, source='override')
    assert models['custom_demo'] == {'demo-model': dict(tokens=123_000, source='catalog')}
    assert models['codex']['gpt-reported'] == dict(tokens=222_000, source='reported')
    assert 'ignored' not in {model for entries in models.values() for model in entries}


@pytest.mark.parametrize('mode', ['success', 'enable-fails', 'switch-fails', 'paused'])
def test_deploy_commit_order_and_safe_wait(tmp_path, mode):
    # 在子 shell 中仅加载函数，所有系统与网络操作替换为记录桩。
    script = (PROJECT/'scripts/bluegreen_deploy.sh').read_text().split('(($# <= 1))')[0]
    stub = r'''
python="$PYTHON"
unit_state() { if [[ $1 == crewdeck-hub@green.service ]]; then echo inactive; else echo active; fi; }
ctl() { echo "$*" >> "$TRACE"; [[ "$MODE:$*" != 'enable-fails:enable crewdeck-hub@green.service' ]]; }
get() {
    if [[ $1 == */internal/runtime-status ]]; then echo '{"paused_queue_thread_ids":["blocked"]}';
    else echo '{"active_slot":"blue","draining_slot":null}'; fi
}
post() { echo "post $1" >> "$TRACE"; [[ "$MODE:$1" != 'switch-fails:'*/switch ]]; }
ready() { return 0; }
status() { :; }
sleep() { :; }
if [[ $MODE == paused ]]; then wait_old=1; drain_old blue; else deploy; fi
'''
    trace = tmp_path/'calls'
    result = subprocess.run(['bash', '-c', script + stub, str(PROJECT/'scripts/bluegreen_deploy.sh')],
                            env=dict(os.environ, PYTHON=sys.executable, TRACE=str(trace), MODE=mode),
                            capture_output=True, text=True, timeout=5)
    calls = trace.read_text().splitlines()
    switch = 'post http://127.0.0.1:18880/__router__/switch'
    enable = 'enable crewdeck-hub@green.service'
    if mode == 'success':
        assert result.returncode == 0, result.stderr
        assert calls.index(enable) < calls.index(switch) < calls.index('disable crewdeck-hub@blue.service')
    elif mode == 'paused':
        assert result.returncode == 2 and '暂停队列' in result.stderr and 'blocked' in result.stderr
        assert not any(c.startswith('stop') for c in calls)
    else:
        assert result.returncode != 0 and 'disable crewdeck-hub@blue.service' not in calls
        assert (switch in calls) == (mode == 'switch-fails')
        assert 'stop crewdeck-hub@green.service' in calls
