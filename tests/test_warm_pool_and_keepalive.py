"""验证白名单快照减负、旧快照回收与上游 TLS 长连接复用。"""

import asyncio
import json
import os
import ssl
import subprocess
import tempfile
import time
from pathlib import Path

import httpx
import pytest

from modules import subagent_snapshot as ss
from modules import upstream_keepalive_proxy as proxy_mod


def _git(root, *args):
    subprocess.run(['git', '-C', str(root), *args], check=True, capture_output=True)


@pytest.mark.parametrize('use_git', [False, True], ids=['non-git', 'git'])
def test_allowed_paths_write_only_target_snapshot(tmp_path, use_git):
    root = tmp_path / 'workspace'
    root.mkdir()
    for name in ['a.txt', 'b.txt'] + [f'f{i}.txt' for i in range(98)]:
        (root / name).write_text(f'原始内容 {name}\n', encoding='utf-8')
    if use_git:
        _git(root, 'init')
        _git(root, 'add', '.')
        _git(root, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', '基线')
    baseline = ss.capture_run_baseline(str(root), 'run', allowed_paths=['a.txt'],
                                       snap_root=tmp_path / 'snaps')
    snap_dir = Path(baseline['snap_dir'])
    assert len(list(snap_dir.glob('*.before'))) == 1
    assert baseline['files']['a.txt']['pre_snap_file']
    assert not baseline['files']['b.txt']['pre_snap_file']
    (root / 'a.txt').write_text('允许修改\n', encoding='utf-8')
    (root / 'b.txt').write_text('越界篡改\n', encoding='utf-8')
    result = ss.collect_run_changes(str(root), baseline, allowed_paths=['a.txt'])
    assert result['out_of_scope_files'] == ['b.txt']
    by_path = {item['path']: item for item in result['file_changes']}
    assert set(by_path) == {'a.txt', 'b.txt'}
    assert '-原始内容 a.txt' in by_path['a.txt']['diff_text']
    if use_git:
        assert '-原始内容 b.txt' in by_path['b.txt']['diff_text']
    else:
        assert by_path['b.txt']['diff_text'] == ''
    assert ss.revert_single_file(str(root), by_path['a.txt'])['ok']
    assert (root / 'a.txt').read_text(encoding='utf-8') == '原始内容 a.txt\n'
    # 已回滚的目标不重复报错，未授权文件仍然持续被监测。
    assert ss.collect_run_changes(str(root), baseline, allowed_paths=['a.txt'])['out_of_scope_files'] == ['b.txt']


def test_snapshot_prune_keeps_recent_count_and_min_age(tmp_path):
    root = tmp_path / 'snaps'
    root.mkdir()
    now = time.time()
    old = root / 'old'
    recent = root / 'recent'
    young = root / 'young'
    for directory in (old, recent, young):
        directory.mkdir()
    os.utime(old, (now - 9 * 86400, now - 9 * 86400))
    os.utime(recent, (now - 2 * 86400, now - 2 * 86400))
    os.utime(young, (now - 60, now - 60))
    # 保持旧 TTL 接口语义：过期清理，近期与活跃快照不动。
    assert ss.prune_expired_snapshots(root, max_age_sec=7 * 86400, force=True) == 1
    assert not old.exists() and recent.exists() and young.exists()


async def _read_http_request(reader):
    head = await reader.readuntil(b'\r\n\r\n')
    lines = head[:-4].split(b'\r\n')
    method, target, _ = lines[0].split(b' ', 2)
    headers = {}
    for line in lines[1:]:
        name, value = line.split(b':', 1)
        headers[name.lower()] = value.strip()
    body = b''
    if headers.get(b'transfer-encoding', b'').lower() == b'chunked':
        while True:
            size = int((await reader.readuntil(b'\r\n')).split(b';')[0], 16)
            if not size:
                await reader.readuntil(b'\r\n')
                break
            body += await reader.readexactly(size)
            await reader.readexactly(2)
    elif headers.get(b'content-length'):
        body = await reader.readexactly(int(headers[b'content-length']))
    return method, target, headers, body


async def _write_response(writer, status, body, *, headers=()):
    head = f'HTTP/1.1 {status} OK\r\n'.encode() + b''.join(
        name + b': ' + value + b'\r\n' for name, value in headers)
    writer.write(head + f'Content-Length: {len(body)}\r\n\r\n'.encode() + body)
    await writer.drain()


def test_proxy_json_streaming_sse_and_tls_connection_reuse(tmp_path):
    async def scenario():
        key = tmp_path / 'key.pem'
        cert = tmp_path / 'cert.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
                        '-keyout', str(key), '-out', str(cert), '-days', '1',
                        '-subj', '/CN=localhost', '-addext',
                        'subjectAltName=DNS:localhost,IP:127.0.0.1'],
                       check=True, capture_output=True)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        release_sse = asyncio.Event()
        first_chunk_sent = asyncio.Event()
        seen = []

        async def upstream(reader, writer):
            try:
                while True:
                    try:
                        method, target, headers, body = await _read_http_request(reader)
                    except asyncio.IncompleteReadError:
                        break
                    seen.append((method, target, headers, body))
                    # 预热请求同样复用到同一条上游连接。
                    if method == b'HEAD':
                        writer.write(b'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n')
                        await writer.drain()
                        continue
                    if b'/chat/completions' in target:
                        payload = json.dumps(dict(method=method.decode(), path=target.decode(),
                                                  query=headers.get(b'x-custom', b'').decode('utf-8'),
                                                  body=body.decode())).encode()
                        await _write_response(writer, 200, payload, headers=[
                            (b'Content-Type', b'application/json'), (b'X-Upstream', b'kept')])
                        continue
                    if b'/v1/responses' in target:
                        writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n'
                                     b'Transfer-Encoding: chunked\r\nX-Stream: yes\r\n\r\n')
                        writer.write(b'8\r\ndata: \n\n\r\n')
                        await writer.drain()
                        first_chunk_sent.set()
                        await release_sse.wait()
                        writer.write(b'A\r\ndata: ok\n\n\r\n0\r\n\r\n')
                        await writer.drain()
                        continue
            finally:
                writer.close()
                await writer.wait_closed()

        connections = 0

        async def on_connect(reader, writer):
            nonlocal connections
            connections += 1
            await upstream(reader, writer)

        server = await asyncio.start_server(on_connect, '127.0.0.1', 0, ssl=context)
        # 实际生产客户端强制证书校验；仅测试使用自签名本地 TLS 证书。
        original_factory = proxy_mod.httpx.AsyncClient
        proxy_mod.httpx.AsyncClient = lambda **kwargs: original_factory(**dict(kwargs, verify=False))
        proxy = proxy_mod.UpstreamKeepAliveProxy()
        try:
            local_url = await proxy.register_upstream(
                f'https://127.0.0.1:{server.sockets[0].getsockname()[1]}/prefix')
            await asyncio.gather(*proxy._warm_tasks)
            assert local_url.startswith('http://127.0.0.1:')
            async with httpx.AsyncClient(trust_env=False, timeout=5) as client:
                async with client.stream('POST', local_url + '/v1/chat/completions?q=1',
                                         json={'prompt': '你好'}, headers={'X-Custom': '原样保留'.encode('utf-8')}) as response:
                    assert response.status_code == 200
                    assert response.headers['x-upstream'] == 'kept'
                    payload = await response.aread()
                echo = json.loads(payload)
                assert echo['method'] == 'POST'
                assert echo['path'] == '/prefix/v1/chat/completions?q=1'
                assert echo['query'] == '原样保留'
                assert json.loads(echo['body']) == {'prompt': '你好'}
                async with client.stream('POST', local_url + '/v1/chat/completions?q=2',
                                         json={'prompt': '第二次复用'}, headers={'X-Custom': '再次保留'.encode('utf-8')}) as response:
                    assert response.status_code == 200
                    assert response.headers['x-upstream'] == 'kept'
                    second_payload = await response.aread()
                second_echo = json.loads(second_payload)
                assert second_echo['method'] == 'POST'
                assert second_echo['path'] == '/prefix/v1/chat/completions?q=2'
                assert second_echo['query'] == '再次保留'
                assert json.loads(second_echo['body']) == {'prompt': '第二次复用'}
                async with client.stream('GET', local_url + '/v1/responses') as response:
                    assert response.headers['x-stream'] == 'yes'
                    iterator = response.aiter_raw()
                    # 上游尚未放行后续事件时，首块必须已经到达客户端。
                    first = b''
                    while not first.endswith(b'\n\n'):
                        first += await asyncio.wait_for(anext(iterator), 1)
                    assert first == b'data: \n\n' and first_chunk_sent.is_set()
                    release_sse.set()
                    rest = b''.join([chunk async for chunk in iterator])
                    assert first + rest == b'data: \n\ndata: ok\n\n'
                # 预热 HEAD、两次 JSON、SSE 共四次请求仅握手 1~2 次，复用跨请求 TLS 连接。
                assert len(seen) == 4
                assert 1 <= connections <= 2
            assert [entry[1] for entry in seen][-1] == b'/prefix/v1/responses'
        finally:
            release_sse.set()
            proxy_mod.httpx.AsyncClient = original_factory
            await proxy.close()
            server.close()
            await server.wait_closed()

    asyncio.run(scenario())


def test_rewrite_env_respects_pytest_default_and_kill_switch(tmp_path, monkeypatch):
    async def scenario():
        env = {'OPENAI_BASE_URL': 'https://api.example.com/v1',
               'ANTHROPIC_BASE_URL': 'http://127.0.0.1:9000'}
        monkeypatch.setenv('PYTEST_CURRENT_TEST', '显式测试')
        assert await proxy_mod.rewrite_env_for_keepalive(env) == env
        monkeypatch.setenv('HUB_UPSTREAM_KEEPALIVE', '1')
        proxy = proxy_mod.UpstreamKeepAliveProxy()
        original = proxy_mod.get_or_start_keepalive_proxy
        proxy_mod.get_or_start_keepalive_proxy = lambda: _ready(proxy)
        try:
            rewritten = await proxy_mod.rewrite_env_for_keepalive(env)
            assert rewritten['OPENAI_BASE_URL'].startswith('http://127.0.0.1:')
            assert rewritten['ANTHROPIC_BASE_URL'] == env['ANTHROPIC_BASE_URL']
            assert '127.0.0.1' in rewritten['NO_PROXY']
            monkeypatch.setenv('HUB_UPSTREAM_KEEPALIVE', '0')
            assert await proxy_mod.rewrite_env_for_keepalive(env) == env
        finally:
            proxy_mod.get_or_start_keepalive_proxy = original
            await proxy.close()
    asyncio.run(scenario())


async def _ready(value):
    return value
