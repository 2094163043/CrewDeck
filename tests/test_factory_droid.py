import asyncio
import base64
import json
import shlex
import subprocess
from types import SimpleNamespace

import httpx
import pytest

from modules import usage_core
from modules.cli_runners import StreamTurnAccumulator, parse_droid_models
from modules.config import ENGINE_SPECS


def test_keyfile_pair(tmp_path):
    folder = tmp_path / '.factory'
    folder.mkdir()
    key = folder / 'auth.v2.key'
    key.touch()
    assert not usage_core.has_local_auth(tmp_path, 'droid')
    (folder / 'auth.v2.file').touch()
    assert usage_core.has_local_auth(tmp_path, 'droid')
    key.unlink()
    assert not usage_core.has_local_auth(tmp_path, 'droid')


@pytest.mark.parametrize('encoded', [False, True], ids=['raw-key', 'base64-key'])
def test_billing_limits(tmp_path, monkeypatch, encoded):
    folder = tmp_path / '.factory'
    folder.mkdir()
    subprocess.run(['node', '-e', '''
        const fs = require('node:fs'), crypto = require('node:crypto');
        const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
        const aes = crypto.createCipheriv('aes-256-gcm', key, iv);
        const cipher = Buffer.concat([aes.update(JSON.stringify({access_token:'test-only'})), aes.final()]);
        fs.writeFileSync('auth.v2.key', key);
        fs.writeFileSync('auth.v2.file', [iv, aes.getAuthTag(), cipher].map(x => x.toString('base64')).join(':'));
    '''], cwd=folder, check=True, timeout=3)
    if encoded:
        key = folder / 'auth.v2.key'
        key.write_bytes(base64.b64encode(key.read_bytes()) + b'\n')
    payload = dict(plan='pro_plus', five_hour=dict(used_percent=0, window_end='2026-12-01T12:00:00Z'),
                   weekly=dict(usedPercent=23.5, windowEnd='2026-12-07T00:00:00Z'), monthly=dict(usedPercent=100))
    responses = iter([(200, payload), (401, {'error': 'test-only'}), (200, {'limits': None})])

    def serve(request):
        assert request.method == 'GET' and str(request.url) == 'https://api.factory.ai/api/billing/limits'
        assert request.headers['Authorization'] == 'Bearer test-only'
        assert request.headers['User-Agent'].startswith('droid')
        status, body = next(responses)
        return httpx.Response(status, json=body)

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kwargs: client(transport=httpx.MockTransport(serve)))
    inspector = usage_core.QuotaInspector(SimpleNamespace(proxy_url_for=lambda _: None))
    card = asyncio.run(inspector._inspect_droid_quota(tmp_path))
    assert card['logged_in'] and card['can_query_live'] and card['plan'] == 'pro_plus'
    assert [win['used_pct'] for win in card['windows']] == [0, 23.5, 100]
    assert card['windows'][0]['reset_at_iso'] == payload['five_hour']['window_end']
    assert card['windows'][1]['reset_at_iso'] == payload['weekly']['windowEnd']
    for reason in ('401', '响应格式', 'keyfile-v2'):
        if reason == 'keyfile-v2':
            (folder / 'auth.v2.key').write_bytes(bytes(32))
        fallback = asyncio.run(inspector._inspect_droid_quota(tmp_path))
        assert fallback['logged_in'] and not fallback['can_query_live'] and not fallback['windows']
        assert reason in fallback['note'] and 'test-only' not in json.dumps(fallback)


def test_grouped_billing_limits():
    group = {'fiveHour': {'usedPercent': 0, 'windowEnd': None},
             'weekly': {'usedPercent': 15}, 'monthly': {'usedPercent': 23}}
    wins = usage_core._droid_windows({'limits': {'standard': group, 'core': group}})
    assert [w['label'].split(' · ')[0] for w in wins] == ['Standard'] * 3 + ['Core'] * 3
    assert [w['used_pct'] for w in wins] == [0, 15, 23] * 2
    assert wins[0]['reset_at_iso'] == ''


@pytest.mark.parametrize('session_field', ['session_id', 'sessionId', 'conversation_id', 'conversationId'])
def test_droid_stream_usage(session_field):
    acc = StreamTurnAccumulator('droid')
    acc.feed_line(json.dumps({'type': 'system', session_field: 'resume-me'}))
    for usage in [dict(inputTokens=1, outputTokens=2), dict(input_tokens=31, output_tokens=8, factory_credits=3)]:
        acc.feed_line(json.dumps(dict(type='result', usage=usage)))
    assert (acc.input_tokens, acc.output_tokens, acc.session_id) == (31, 8, 'resume-me')


def test_droid_presets_and_login():
    spec = ENGINE_SPECS['droid']
    assert shlex.split(spec['login_cmd']) == [spec['binary']] and spec['binary'].startswith('/')
    assert spec['preset_models'][0]['id'] == ''


def test_droid_models_section():
    text = ('  -m --model ID\nAvailable Models:\n  auto   Auto Model\n'
            '  custom:local-1   Local Model [Deprecated]\n  auto   Duplicate\n'
            'Model details:\n  example   Not a model\n')
    assert parse_droid_models(text) == [dict(id='auto', label='Auto Model'),
                                       dict(id='custom:local-1', label='Local Model [Deprecated]')]
    assert parse_droid_models('Examples:\n  droid exec --model example') == []


def test_droid_digest_cache_and_equal_size_replacement(tmp_path, monkeypatch):
    folder = tmp_path / '.factory'
    folder.mkdir()
    key, file = (folder / ('auth.v2.' + suffix) for suffix in ('key', 'file'))
    key.write_bytes(b'fixture-A'); file.write_bytes(b'fixture-B')
    calls = []

    def decrypt(*args, **kwargs):
        calls.append(1)
        return SimpleNamespace(stdout=json.dumps(dict(token=f'fixture-{len(calls)}')).encode())

    monkeypatch.setattr(usage_core.subprocess, 'run', decrypt)
    monkeypatch.setattr(usage_core, '_droid_auth_cache', {})
    first = usage_core._droid_auth_info(tmp_path)
    assert usage_core._droid_auth_info(tmp_path) is first
    file.write_bytes(b'fixture-C')
    assert usage_core._droid_auth_info(tmp_path) != first
    key.write_bytes(b'fixture-D')
    assert usage_core._droid_auth_info(tmp_path)[0] == 'fixture-3'
    assert len(calls) == 3
    for i in range(20):
        file.write_bytes(str(i).encode())
        usage_core._droid_auth_info(tmp_path)
    assert len(usage_core._droid_auth_cache) <= 16


def test_quota_pool_identity_and_loop_cleanup(monkeypatch):
    inspector = usage_core.QuotaInspector(SimpleNamespace(proxy_url_for=lambda name: name))
    factory = httpx.AsyncClient
    made = []

    def create(**kwargs):
        client = factory(transport=httpx.MockTransport(lambda r: httpx.Response(200)))
        made.append(client)
        return client

    async def exercise():
        monkeypatch.setattr(httpx, 'AsyncClient', create)
        a = inspector._quota_client('a')
        assert inspector._quota_client('a') is a and inspector._quota_client('b') is not a
        monkeypatch.setattr(httpx, 'AsyncClient', lambda **kwargs: create(**kwargs))
        b = inspector._quota_client('a')
        assert b is not a
        await b.aclose()
        assert inspector._quota_client('a') is not b

    for _ in range(2):
        asyncio.run(exercise())
        assert not inspector._clients and all(c.is_closed for c in made)
    assert len(made) == 8


def test_cli_status_pruning(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(SimpleNamespace(build_cli_env=lambda base, *a, **kw: base))
    calls = []

    async def spawn(path, *args, **kwargs):
        calls.append(path)

        async def communicate():
            return (b'not logged in' if path.endswith('muse') else b'{"loggedIn":false}', b'')

        return SimpleNamespace(communicate=communicate, returncode=1)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', spawn)

    async def exercise():
        await inspector._inspect_claude_quota(tmp_path)
        await inspector._inspect_muse_quota(tmp_path)
        assert not calls
        config = tmp_path / '.claude.json'
        config.touch()
        for _ in range(2):
            assert not (await inspector._inspect_claude_quota(tmp_path))['logged_in']
        config.write_text('{}')
        await inspector._inspect_claude_quota(tmp_path)
        assert len(calls) == 2
        folder = tmp_path / '.config/muse'
        folder.mkdir(parents=True)
        for _ in range(2):
            assert not (await inspector._inspect_muse_quota(tmp_path))['logged_in']
        (folder / 'auth.json').touch()
        await inspector._inspect_muse_quota(tmp_path)
        assert len(calls) == 4
        sig, _ = inspector._muse_signed_out[str(tmp_path)]
        inspector._muse_signed_out[str(tmp_path)] = sig, 0
        await inspector._inspect_muse_quota(tmp_path)
        assert len(calls) == 5

    asyncio.run(exercise())


@pytest.mark.parametrize('error_type', [httpx.RemoteProtocolError, httpx.ReadError])
@pytest.mark.parametrize('retry_ok', [True, False])
def test_quota_request_reconnects_once(monkeypatch, error_type, retry_ok):
    inspector = usage_core.QuotaInspector(SimpleNamespace(proxy_url_for=lambda _: None))
    factory = httpx.AsyncClient
    clients, calls = [], []
    url = 'https://quota.test.invalid/usage'

    def create(**kwargs):
        index = len(clients)
        if index:
            assert clients[0].is_closed
        assert kwargs['limits'].keepalive_expiry == 180
        assert kwargs['limits'].max_keepalive_connections == 12

        def serve(request):
            calls.append((request.method, str(request.url), request.content))
            if index == 0 or not retry_ok:
                raise error_type('模拟空闲连接已关闭', request=request)
            return httpx.Response(200, json={'ok': True})

        client = factory(transport=httpx.MockTransport(serve))
        clients.append(client)
        return client

    monkeypatch.setattr(httpx, 'AsyncClient', create)

    async def exercise():
        if retry_ok:
            result = await inspector._quota_request('test', 'POST', url, json={})
            assert result.json() == {'ok': True}
        else:
            with pytest.raises(error_type):
                await inspector._quota_request('test', 'POST', url, json={})
        assert list(inspector._clients.values()) == clients[1:]

    asyncio.run(exercise())
    assert len(clients) == 2 and all(client.is_closed for client in clients)
    assert calls == [('POST', url, b'{}')] * 2
