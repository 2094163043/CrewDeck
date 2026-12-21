"""阶段二子单 A：CLI 常驻全局池策略、S4 池键哈希、S5 安全停止、S1/S3 预启动与 S8 清池。"""
import asyncio
import hashlib
import json
import os
import signal
import subprocess
import sys
import time
import uuid
from functools import wraps
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import acp_runtime as runtime
from modules import agy_acp_server, cli_runners, codex_server, config as hub_config
from modules import dsh_acp_server, gateway_bridge, http_routes, kimi_acp_server, pi_rpc_server
from modules import auth_core, custom_providers as cp, drain_control, engine_accounts as ea
from modules import turn_control
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.turn_control import TurnControl

PROJECT = Path(__file__).resolve().parents[1]
TAILNET_HEADERS = {'X-Real-IP': '100.127.255.255'}


def async_test(test):
    @wraps(test)
    def run(*args, **kwargs):
        async def scenario():
            async with asyncio.timeout(25):
                await test(*args, **kwargs)
        asyncio.run(scenario())
    return run


def _fake_conn(*, reusable=True):
    class Conn:
        def __init__(self):
            self.reusable = reusable
            self.closed = False
            self.proc = SimpleNamespace(pid=12345, returncode=None)

        def mark_ended(self):
            self.reusable = False

        async def aclose(self):
            self.closed = True
            self.reusable = False

    return Conn()


async def _close_engine_pools():
    for fn in (codex_server.close_codex_pool, agy_acp_server.close_agy_pool,
               kimi_acp_server.close_kimi_pool, dsh_acp_server.close_dsh_pool,
               pi_rpc_server.close_pi_pool):
        try:
            await fn()
        except Exception:
            pass
    runtime.POOL_COORDINATOR.reset()


@pytest.fixture(autouse=True)
def _reset_global_pool_state():
    runtime.set_pool_draining(False)
    runtime.POOL_COORDINATOR.reset()
    yield
    runtime.set_pool_draining(False)
    runtime.POOL_COORDINATOR.reset()


@pytest.fixture
def hub(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')
    monkeypatch.delenv('HUB_AUTH_PASSWORD', raising=False)
    monkeypatch.delenv('HUB_AUTH_PASSWORD_HASH', raising=False)
    monkeypatch.delenv('HUB_TRUST_ADMIN_NODE_HEADER', raising=False)
    for key in ('HUB_PANEL_URL', 'HUB_PANEL_HOST', 'HUB_MAGPIE_URL', 'HUB_SUB2API_LOCAL_URL',
                'HUB_SUB2API_PUBLIC_URL', 'HUB_SUB2API_ADMIN_USER', 'HUB_LOCAL_GATEWAYS',
                'TAILAI_ENGINE_ACCOUNTS'):
        monkeypatch.delenv(key, raising=False)
    home = tmp_path / 'home'
    home.mkdir()
    runtime_dir = tmp_path / 'runtime'
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(runtime_dir))
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(gateway_bridge, 'HOME_DIR', home)
    monkeypatch.setattr(cli_runners, 'HOME_DIR', home)
    monkeypatch.setattr(cp, '_trusted_local_gateway_netlocs', (), raising=False)
    monkeypatch.setattr(cli_runners, 'get_runner_user_env', lambda: (
        {'HOME': str(home), 'HUB_RUNTIME_DIR': str(runtime_dir),
         'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'LANG': 'C.UTF-8'}, None))
    db = HubDatabase(tmp_path / 'hub.db')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    try:
        yield SimpleNamespace(db=db, router=router, runner=runner, home=home, root=tmp_path)
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 配置项：20 分钟 TTL 与每槽上限 12（可配置）
# ---------------------------------------------------------------------------

def test_config_defaults_and_env_overrides():
    def read_config(extra):
        env = dict(os.environ)
        env.pop('HUB_CLI_POOL_IDLE_SECONDS', None)
        env.pop('HUB_CLI_POOL_MAX_TOTAL', None)
        env.update(extra)
        output = subprocess.check_output(
            [sys.executable, '-c',
             'import json; from modules import config; '
             'print(json.dumps([config.CLI_POOL_IDLE_SECONDS, config.CLI_POOL_MAX_TOTAL]))'],
            cwd=PROJECT, env=env, text=True,
        )
        return json.loads(output.strip().splitlines()[-1])

    assert read_config({}) == [1200.0, 12]
    assert read_config({'HUB_CLI_POOL_IDLE_SECONDS': '45.5', 'HUB_CLI_POOL_MAX_TOTAL': '5'}) == [45.5, 5]
    # 非法/非正数回落默认值。
    assert read_config({'HUB_CLI_POOL_IDLE_SECONDS': '0', 'HUB_CLI_POOL_MAX_TOTAL': '-3'}) == [1200.0, 12]


@async_test
async def test_idle_pool_ttl_default_and_expiry():
    default_pool = runtime.IdlePool(max_idle=1)
    try:
        assert default_pool.idle_seconds == 1200.0
    finally:
        await default_pool.close()
        runtime.POOL_COORDINATOR.unregister_pool(default_pool)

    pool = runtime.IdlePool(max_idle=2, idle_seconds=0.08)
    conn = _fake_conn()
    try:
        await pool.put('key', conn)
        assert pool.idle_count == 1 and not conn.closed
        await asyncio.sleep(0.25)
        await asyncio.sleep(0.05)
        assert pool.idle_count == 0 and conn.closed
    finally:
        await pool.close()
        runtime.POOL_COORDINATOR.unregister_pool(pool)


@async_test
async def test_global_pool_cap_counts_starting_and_evicts_cross_pool_lru():
    pool_a = runtime.IdlePool(max_idle=8, idle_seconds=120)
    pool_b = runtime.IdlePool(max_idle=8, idle_seconds=120)
    try:
        loop = asyncio.get_running_loop()
        conns_a = [_fake_conn() for _ in range(6)]
        conns_b = [_fake_conn() for _ in range(6)]
        for index, conn in enumerate(conns_a):
            await pool_a.put(f'a-{index}', conn)
            key, pool_loop, timer, _ = pool_a.entries[conn]
            pool_a.entries[conn] = (key, pool_loop, timer, 200.0 + index)
        for index, conn in enumerate(conns_b):
            await pool_b.put(f'b-{index}', conn)
            key, pool_loop, timer, _ = pool_b.entries[conn]
            pool_b.entries[conn] = (key, pool_loop, timer, 100.0 + index)
        # 跨池合计 12 个空闲常驻进程。
        assert runtime.POOL_COORDINATOR.total_processes() == 12
        # 借出的连接也计入常驻总数。
        borrowed = await pool_b.take('b-5')
        assert borrowed is conns_b[5]
        assert pool_b.process_count() == 6
        assert runtime.POOL_COORDINATOR.total_processes() == 12
        # 超过上限先淘汰最久未用的空闲进程（跨池选择 b-0）。
        token = await runtime.POOL_COORDINATOR.reserve_starting(kind='run')
        assert conns_b[0].closed is True
        assert conns_a[0].closed is False
        assert runtime.POOL_COORDINATOR.starting_count() == 1
        assert runtime.POOL_COORDINATOR.total_processes() == 12
        runtime.POOL_COORDINATOR.release_starting(token)
        # 释放启动名额后（11 空闲 + 1 借出 = 12），把剩余空闲全部换成启动中名额。
        tokens = []
        for _ in range(11):
            tokens.append(await runtime.POOL_COORDINATOR.reserve_starting(kind='run'))
        assert runtime.POOL_COORDINATOR.starting_count() == 11
        assert runtime.POOL_COORDINATOR.total_processes() == 12
        assert pool_a.idle_count == 0 and pool_b.idle_count == 0
        # 全是启动中/借出进程时无法再启动，也不能淘汰借出连接。
        with pytest.raises(runtime.PoolCapacityError):
            await runtime.POOL_COORDINATOR.reserve_starting(kind='run')
        runtime.POOL_COORDINATOR.release_starting(tokens.pop())
        extra = await runtime.POOL_COORDINATOR.reserve_starting(kind='run')
        runtime.POOL_COORDINATOR.release_starting(extra)
        for item in tokens:
            runtime.POOL_COORDINATOR.release_starting(item)
    finally:
        await pool_a.close()
        await pool_b.close()
        runtime.POOL_COORDINATOR.unregister_pool(pool_a)
        runtime.POOL_COORDINATOR.unregister_pool(pool_b)


@async_test
async def test_draining_rejects_prewarm_and_blocks_pool_return():
    pool = runtime.IdlePool(max_idle=2, idle_seconds=120)
    try:
        runtime.set_pool_draining(True)
        assert runtime.is_pool_draining() is True
        with pytest.raises(runtime.PoolDrainingError):
            await runtime.POOL_COORDINATOR.reserve_starting(kind='prewarm')
        conn = _fake_conn()
        await pool.put('key', conn)
        assert conn.closed is True and pool.idle_count == 0
        result = await codex_server.prewarm_codex_server(
            binary='/missing', env={}, preexec=None, workspace='/tmp', permission='auto')
        assert result == {'ok': True, 'prewarmed': False, 'reason': 'draining'}
        result = await agy_acp_server.prewarm_agy_acp_server(
            binary='/missing', env={}, preexec=None, workspace='/tmp', permission='auto')
        assert result == {'ok': True, 'prewarmed': False, 'reason': 'draining'}
        # run_pooled 在 draining 时运行结束也不回池。
        opened = []
        async def open_conn():
            item = _fake_conn()
            opened.append(item)
            return item
        async def run(conn, borrowed):
            return 0, ''
        acc = StreamTurnAccumulator('codex')
        control = TurnControl('turn', 'codex', lambda _: None)
        result_acc, rc, error = await runtime.run_pooled(
            pool=pool, key='drain-key', open_connection=open_conn, run=run, acc=acc,
            control=control, register=lambda proc: None, reuse_pool=True, stop_event=None)
        assert rc == 0 and error == '' and pool.idle_count == 0
        assert opened and opened[0].closed is True
    finally:
        runtime.set_pool_draining(False)
        await pool.close()
        runtime.POOL_COORDINATOR.unregister_pool(pool)


def test_drain_control_begin_sets_pool_draining_and_closes_pools(monkeypatch):
    async def scenario():
        calls = []

        async def fake_close():
            calls.append('close')

        monkeypatch.setattr(drain_control, 'close_cli_pools', fake_close)
        runner = SimpleNamespace(
            active_count=lambda: 0,
            active_thread_ids=lambda: set(),
            queued_thread_ids=lambda: set(),
            is_queue_paused=lambda _tid: False,
            get_live_progress_map=lambda: {},
            get_pending_questions_map=lambda: {},
        )
        bridge = SimpleNamespace(active_session_ids=lambda: set())
        control = drain_control.DrainControl(runner, bridge)
        options = drain_control.DrainOptions(grace_sec=0, max_wait_sec=0)
        status = await control.begin(options)
        try:
            assert status['draining'] is True
            assert runtime.is_pool_draining() is True
            assert calls == ['close']
        finally:
            if control.watch is not None:
                control.watch.cancel()
                await asyncio.gather(control.watch, return_exceptions=True)
            runtime.set_pool_draining(False)

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# S4：池键哈希化且不泄露 env / 代理 URL / 密钥
# ---------------------------------------------------------------------------

def test_pool_keys_are_hashed_and_codex_includes_permission():
    secret_proxy = 'http://route_user:proxy-secret-pw@127.0.0.1:18891'
    secret_key = 'sk-REDACTED'
    env = {
        'HOME': '/tmp/pool-home', 'HTTP_PROXY': secret_proxy, 'HTTPS_PROXY': secret_proxy,
        'ALL_PROXY': secret_proxy, 'KIMI_MODEL_API_KEY': secret_key,
        'KIMI_MODEL_BASE_URL': 'https://kimi.example/v1', 'TAILAI_GATEWAY_REV': 'rev-secret-1',
    }
    keys = {
        'codex': codex_server._pool_key('/bin/codex', '/ws/secret-path', env, 'auto'),
        'agy': agy_acp_server._pool_key('/bin/agy', '/ws/secret-path', 'auto', env, agy_acp_server._POOL_ENV_KEYS),
        'kimi': kimi_acp_server._pool_key('/bin/kimi', '/ws/secret-path', 'auto', 'acct', env, 'sig'),
        'dsh': dsh_acp_server._pool_key('/bin/dsh', '/ws/secret-path', 'auto', env, dsh_acp_server._POOL_ENV_KEYS),
        'pi': pi_rpc_server._pool_key('/bin/pi', '/ws/secret-path', 'auto', env, pi_rpc_server._POOL_ENV_KEYS),
    }
    for name, key in keys.items():
        assert isinstance(key, str) and len(key) == 64, name
        assert all(char in '0123456789abcdef' for char in key), name
        for leaked in (secret_proxy, 'proxy-secret-pw', secret_key, '/ws/secret-path', '/tmp/pool-home', 'rev-secret-1'):
            assert leaked not in key, (name, leaked)
    # codex 池键必须包含权限模式。
    auto_key = codex_server._pool_key('/bin/codex', '/ws', env, 'auto')
    plan_key = codex_server._pool_key('/bin/codex', '/ws', env, 'plan')
    assert auto_key != plan_key
    # 环境指纹变化也必须改变池键。
    changed = dict(env, HTTPS_PROXY='http://route_user:other-secret@127.0.0.1:18891')
    assert codex_server._pool_key('/bin/codex', '/ws', changed, 'auto') != auto_key
    # kimi 的 API Key 必须参与池键与指纹。
    assert 'KIMI_MODEL_API_KEY' in kimi_acp_server._POOL_ENV_KEYS
    kimi_other = dict(env, KIMI_MODEL_API_KEY='sk-kimi-other-secret')
    assert kimi_acp_server._pool_key('/bin/kimi', '/ws', 'auto', 'acct', kimi_other, 'sig') != keys['kimi']
    # 通用哈希辅助稳定且不返回原文。
    digest = runtime.hash_pool_key('a', {'b': 'secret-value'}, ['c'])
    assert digest == hashlib.sha256(
        json.dumps(['a', {'b': 'secret-value'}, ['c']], ensure_ascii=False, sort_keys=True,
                   separators=(',', ':')).encode('utf-8')).hexdigest()
    assert 'secret-value' not in digest


# ---------------------------------------------------------------------------
# S5：安全停止流程、/proc 后代枚举与历史 turn token 扫描
# ---------------------------------------------------------------------------

async def _spawn_sleeper(*, env=None, start_new_session=True):
    return await asyncio.create_subprocess_exec(
        sys.executable, '-c', 'import time; time.sleep(60)',
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        start_new_session=start_new_session, env=env)


async def _wait_gone(pid, timeout=3.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            return False
        await asyncio.sleep(0.03)
    return False


@async_test
async def test_find_descendant_pids_verified_and_unverified(monkeypatch, tmp_path):
    root = await _spawn_sleeper()
    try:
        verified, descendants = runtime.find_descendant_pids(root.pid)
        assert verified is True and descendants == set()
        assert runtime.find_descendant_pids(0) == (False, set())
    finally:
        root.kill()
        await root.wait()

    script = (
        'import subprocess, sys, time\n'
        'child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])\n'
        'print(child.pid, flush=True)\n'
        'time.sleep(60)\n'
    )
    root = await asyncio.create_subprocess_exec(
        sys.executable, '-c', script, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, start_new_session=True)
    child_pid = None
    try:
        line = await asyncio.wait_for(root.stdout.readline(), 5)
        child_pid = int(line.strip())
        verified, descendants = runtime.find_descendant_pids(root.pid)
        assert verified is True and child_pid in descendants
    finally:
        if child_pid:
            try:
                os.kill(child_pid, signal.SIGKILL)
            except OSError:
                pass
        root.kill()
        await root.wait()

    # /proc 解析异常时必须返回无法确认，而不是假装没有后代。
    def broken(_pid):
        raise ValueError('unreadable proc stat')

    monkeypatch.setattr(runtime, '_read_proc_stat_fields', broken)
    assert runtime.find_descendant_pids(os.getpid()) == (False, set())


class _StopConn:
    def __init__(self, proc, tokens):
        self.proc = proc
        self.alive = True
        self.used_turn_tokens = set(tokens)
        self.reusable = False
        self._stop_reusable = False
        self.cancelled = 0

    def cancel(self):
        self.cancelled += 1
        self._cancel_event.set()


def _stop_conn(proc, tokens):
    conn = _StopConn(proc, tokens)
    conn._cancel_event = asyncio.Event()
    return conn


@async_test
async def test_stop_safe_cancel_without_descendants_is_reusable():
    token = 'tok-safe-' + uuid.uuid4().hex
    proc = await _spawn_sleeper()
    conn = _stop_conn(proc, {token})
    stop_event = asyncio.Event()

    async def run():
        await conn._cancel_event.wait()
        return 0, ''

    task = asyncio.create_task(runtime._run_with_stop(conn, run, stop_event))
    try:
        await asyncio.sleep(0.05)
        stop_event.set()
        rc, error = await asyncio.wait_for(task, 5)
        assert (rc, error) == (130, '本轮已取消')
        assert conn.cancelled == 1
        assert conn._stop_reusable is True and conn.reusable is True
        # 无残留时保留常驻进程本体。
        assert proc.returncode is None
        assert runtime.find_descendant_pids(proc.pid) == (True, set())
        assert runtime.scan_turn_token_pids({token}, exclude={proc.pid}) == set()
    finally:
        if not task.done():
            task.cancel()
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.wait()


@async_test
async def test_stop_residual_descendant_kills_group_and_marks_unreusable():
    token = 'tok-desc-' + uuid.uuid4().hex
    script = (
        'import subprocess, sys, time\n'
        'child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])\n'
        'print(child.pid, flush=True)\n'
        'time.sleep(60)\n'
    )
    root = await asyncio.create_subprocess_exec(
        sys.executable, '-c', script, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, start_new_session=True)
    child_pid = None
    conn = _stop_conn(root, {token})
    stop_event = asyncio.Event()

    async def run():
        await conn._cancel_event.wait()
        return 0, ''

    task = asyncio.create_task(runtime._run_with_stop(conn, run, stop_event))
    try:
        line = await asyncio.wait_for(root.stdout.readline(), 5)
        child_pid = int(line.strip())
        stop_event.set()
        rc, _ = await asyncio.wait_for(task, 8)
        assert rc == 130
        assert conn._stop_reusable is False and conn.reusable is False
        await asyncio.wait_for(root.wait(), 3)
        assert root.returncode is not None
        assert await _wait_gone(child_pid)
    finally:
        if not task.done():
            task.cancel()
        if child_pid:
            try:
                os.kill(child_pid, signal.SIGKILL)
            except OSError:
                pass
        if root.returncode is None:
            root.kill()
            await root.wait()


@async_test
async def test_stop_unverified_proc_kills_group_and_marks_unreusable(monkeypatch):
    token = 'tok-unverified-' + uuid.uuid4().hex
    proc = await _spawn_sleeper()
    conn = _stop_conn(proc, {token})
    stop_event = asyncio.Event()

    async def run():
        await conn._cancel_event.wait()
        return 0, ''

    monkeypatch.setattr(runtime, 'find_descendant_pids', lambda *args, **kwargs: (False, set()))
    task = asyncio.create_task(runtime._run_with_stop(conn, run, stop_event))
    try:
        await asyncio.sleep(0.05)
        stop_event.set()
        rc, _ = await asyncio.wait_for(task, 8)
        assert rc == 130
        assert conn._stop_reusable is False and conn.reusable is False
        await asyncio.wait_for(proc.wait(), 3)
        assert proc.returncode is not None
    finally:
        if not task.done():
            task.cancel()
        if proc.returncode is None:
            proc.kill()
            await proc.wait()


@async_test
async def test_stop_scans_all_historical_turn_tokens():
    old_token = 'tok-history-old-' + uuid.uuid4().hex
    new_token = 'tok-history-new-' + uuid.uuid4().hex
    residual_env = dict(os.environ, TAILAI_TURN_TOKEN=old_token)
    residual = await _spawn_sleeper(env=residual_env)
    proc = await _spawn_sleeper()
    conn = _stop_conn(proc, {old_token, new_token})
    stop_event = asyncio.Event()

    async def run():
        await conn._cancel_event.wait()
        return 0, ''

    task = asyncio.create_task(runtime._run_with_stop(conn, run, stop_event))
    try:
        await asyncio.sleep(0.05)
        assert residual.pid in runtime.scan_turn_token_pids(conn.used_turn_tokens, exclude={proc.pid})
        stop_event.set()
        rc, _ = await asyncio.wait_for(task, 8)
        assert rc == 130
        assert conn._stop_reusable is False and conn.reusable is False
        # 历史第一轮的 token 残留同样被强杀。
        await asyncio.wait_for(residual.wait(), 3)
        assert residual.returncode is not None
    finally:
        if not task.done():
            task.cancel()
        for item in (residual, proc):
            if item.returncode is None:
                item.kill()
                await item.wait()


@async_test
async def test_connection_records_all_historical_turn_tokens(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    token1 = 'tok-record-1-' + uuid.uuid4().hex
    token2 = 'tok-record-2-' + uuid.uuid4().hex
    env1 = {'HOME': str(tmp_path), 'TAILAI_TURN_TOKEN': token1,
            'CREWDECK_TURN_TOKEN': 'crew-' + token1}
    conn = await runtime.StdioConnection.spawn(
        [sys.executable, '-c', 'import sys; sys.stdin.read()'], env1, None, str(tmp_path))
    try:
        assert token1 in conn.used_turn_tokens
        assert 'crew-' + token1 in conn.used_turn_tokens
        conn.refresh_turn_context({'HOME': str(tmp_path), 'TAILAI_TURN_TOKEN': token2})
        assert {token1, token2} <= conn.used_turn_tokens
    finally:
        await conn.aclose()


# ---------------------------------------------------------------------------
# 预启动与真实运行池键命中（Codex 假 app-server）
# ---------------------------------------------------------------------------

FAKE_CODEX = r'''
import json, os, sys
from pathlib import Path

def emit(**frame):
    print(json.dumps(frame), flush=True)

TRACE_PATH = Path(__file__).with_name('codex-trace.jsonl')

def trace(**record):
    with TRACE_PATH.open('a') as stream:
        print(json.dumps(dict(pid=os.getpid(), **record)), file=stream, flush=True)

trace(event='start')
session = 0
for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get('method')
    if method is None:
        continue
    if method == 'initialized':
        continue
    key = frame.get('id')
    if method == 'initialize':
        emit(id=key, result=dict(protocolVersion=1))
    elif method == 'thread/start':
        session += 1
        emit(id=key, result=dict(thread=dict(id='thread-%s' % session)))
    elif method == 'turn/start':
        trace(event='turn', thread=frame['params']['threadId'])
        turn = dict(id='turn-1', status='completed')
        emit(id=key, result=dict(turn=turn))
        emit(method='turn/completed', params=dict(threadId=frame['params']['threadId'], turn=turn))
    elif method == 'turn/interrupt':
        emit(id=key, result={})
    else:
        emit(id=key, error=dict(code=-32601, message='unknown method'))
'''


def _install_fake_codex(tmp_path, monkeypatch):
    binary = tmp_path / 'fake-codex'
    binary.write_text(f'#!{sys.executable}\n' + FAKE_CODEX)
    binary.chmod(0o700)
    trace = tmp_path / 'codex-trace.jsonl'
    monkeypatch.setitem(hub_config.ENGINE_SPECS['codex'], 'binary', str(binary))
    return binary, trace


def _read_trace(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


@async_test
async def test_prewarm_codex_key_matches_real_run_and_reuses_process(tmp_path, monkeypatch):
    await _close_engine_pools()
    binary, trace = _install_fake_codex(tmp_path, monkeypatch)
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    env = {'HOME': str(tmp_path), 'CODEX_TRACE': str(trace)}
    workspace = str(tmp_path)
    try:
        prewarm = await codex_server.prewarm_codex_server(
            binary=str(binary), env=env, preexec=None, workspace=workspace, permission='auto')
        assert prewarm == {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
        assert codex_server._POOL.idle_count == 1
        conn, = list(codex_server._POOL.entries)
        prewarmed_pid = conn.proc.pid
        assert runtime.POOL_COORDINATOR.total_processes() == 1
        # 同一池键再次预启动不会新建进程。
        again = await codex_server.prewarm_codex_server(
            binary=str(binary), env=env, preexec=None, workspace=workspace, permission='auto')
        assert again == {'ok': True, 'prewarmed': False, 'reason': 'already_warm'}
        assert len(_read_trace(trace)) == 1
        # 不同权限模式池键不同，不会命中已预热的 auto 进程。
        plan_key = codex_server._pool_key(binary, workspace, env, 'plan')
        auto_key = codex_server._pool_key(binary, workspace, env, 'auto')
        assert plan_key != auto_key and codex_server._POOL.has_idle(auto_key)
        assert not codex_server._POOL.has_idle(plan_key)
        # 真实运行使用同一套 env/workspace/permission，必须复用预启动进程。
        registered = []
        acc = StreamTurnAccumulator('codex')
        result_acc, rc, error = await codex_server.run_codex_server(
            binary=str(binary), env=env, preexec=None, workspace=workspace, prompt='你好',
            model='', effort='', permission='auto', resume=None, attachments=[],
            control=TurnControl('turn-1', 'codex', lambda _: None), acc=acc,
            progress=lambda: None, register=lambda proc: registered.append(proc.pid), reuse_pool=True)
        assert rc == 0, error
        rows = _read_trace(trace)
        starts = [row for row in rows if row['event'] == 'start']
        turns = [row for row in rows if row['event'] == 'turn']
        assert len(starts) == 1, rows
        assert turns and turns[-1]['pid'] == prewarmed_pid == registered[0]
        assert codex_server._POOL.idle_count == 1
    finally:
        await _close_engine_pools()


async def _run_fixture_codex(binary, env, workspace, *, register, reuse_pool, permission='auto'):
    acc = StreamTurnAccumulator('codex')
    return await codex_server.run_codex_server(
        binary=str(binary), env=env, preexec=None, workspace=workspace, prompt='你好',
        model='', effort='', permission=permission, resume=None, attachments=[],
        control=TurnControl('turn-policy', 'codex', lambda _: None), acc=acc,
        progress=lambda: None, register=register, reuse_pool=reuse_pool)


@pytest.mark.parametrize('source', ['fresh', 'fresh_pooled', 'prewarmed'])
@async_test
async def test_codex_run_counts_new_and_reused_connections_as_borrowed(tmp_path, monkeypatch, source):
    await _close_engine_pools()
    binary, trace = _install_fake_codex(tmp_path, monkeypatch)
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    env = {'HOME': str(tmp_path), 'CODEX_TRACE': str(trace)}
    workspace = str(tmp_path)
    reuse_pool = source != 'fresh'
    try:
        if source == 'prewarmed':
            prewarm = await codex_server.prewarm_codex_server(
                binary=str(binary), env=env, preexec=None, workspace=workspace, permission='auto')
            assert prewarm['prewarmed'] is True
            conn, = list(codex_server._POOL.entries)
        else:
            conn = None

        def register(_proc):
            # 打开成功后 starting 已清零，运行中的新建/复用连接均占 borrowed。
            assert runtime.POOL_COORDINATOR.starting_count() == 0
            assert runtime.POOL_COORDINATOR.total_processes() == 1
            assert codex_server._POOL.process_count() == 1
            assert len(codex_server._POOL._borrowed) == 1
            assert codex_server._POOL.idle_count == 0
            if conn is not None:
                assert next(iter(codex_server._POOL._borrowed)) is conn

        _, rc, error = await _run_fixture_codex(
            binary, env, workspace, register=register, reuse_pool=reuse_pool)
        assert rc == 0, error
        assert len(_read_trace(trace)) == 2  # start + turn，复用预热时不新增进程。
        assert runtime.POOL_COORDINATOR.starting_count() == 0
        assert not codex_server._POOL._borrowed
        assert runtime.POOL_COORDINATOR.total_processes() == (1 if reuse_pool else 0)
        assert codex_server._POOL.idle_count == (1 if reuse_pool else 0)
    finally:
        await _close_engine_pools()
    assert runtime.POOL_COORDINATOR.starting_count() == 0
    assert runtime.POOL_COORDINATOR.total_processes() == 0


@async_test
async def test_codex_global_cap_intercepts_concurrent_run_and_evicts_idle(tmp_path, monkeypatch):
    await _close_engine_pools()
    binary, trace = _install_fake_codex(tmp_path, monkeypatch)
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    monkeypatch.setattr(hub_config, 'CLI_POOL_MAX_TOTAL', 2)
    env = {'HOME': str(tmp_path), 'CODEX_TRACE': str(trace)}
    workspace = str(tmp_path)
    entered = 0
    two_running = asyncio.Event()
    release = asyncio.Event()
    original_run_with_stop = codex_server._run_with_stop

    async def gated_run(conn, run, stop_event):
        nonlocal entered
        entered += 1
        if entered == 2:
            two_running.set()
        await release.wait()
        return await original_run_with_stop(conn, run, stop_event)

    monkeypatch.setattr(codex_server, '_run_with_stop', gated_run)
    tasks = [asyncio.create_task(_run_fixture_codex(
        binary, env, workspace, register=lambda _proc: None, reuse_pool=True,
        permission='auto' if index < 2 else 'plan')) for index in range(3)]
    try:
        await asyncio.wait_for(two_running.wait(), 5)
        done, _ = await asyncio.wait(tasks, timeout=2, return_when=asyncio.FIRST_COMPLETED)
        assert len(done) == 1, '第三个并发运行应在全局满额时被拦截，而不是继续启动'
        _, rc, error = done.pop().result()
        assert rc == 1 and error == '常驻进程已达上限'
        assert entered == 2
        assert len([row for row in _read_trace(trace) if row['event'] == 'start']) == 2
        assert runtime.POOL_COORDINATOR.starting_count() == 0
        assert len(codex_server._POOL._borrowed) == 2
        assert runtime.POOL_COORDINATOR.total_processes() == 2
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)

    assert runtime.POOL_COORDINATOR.total_processes() == 2
    assert codex_server._POOL.idle_count == 2
    assert not codex_server._POOL._borrowed
    old_idle = set(codex_server._POOL.entries)
    # 新池键未命中空闲连接时必须先淘汰最久未使用的空闲进程，再复用释放出的槽位。
    _, rc, error = await _run_fixture_codex(
        binary, env, workspace, register=lambda _proc: None, reuse_pool=True, permission='plan')
    assert rc == 0, error
    assert len([row for row in _read_trace(trace) if row['event'] == 'start']) == 3
    assert len(old_idle & set(codex_server._POOL.entries)) == 1
    assert codex_server._POOL.idle_count == 2
    assert not codex_server._POOL._borrowed
    assert runtime.POOL_COORDINATOR.starting_count() == 0
    assert runtime.POOL_COORDINATOR.total_processes() == 2
    await _close_engine_pools()
    assert runtime.POOL_COORDINATOR.total_processes() == 0


@pytest.mark.parametrize('reuse_pool', [False, True])
@async_test
async def test_codex_open_failure_releases_starting(tmp_path, monkeypatch, reuse_pool):
    await _close_engine_pools()
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    try:
        _, rc, error = await _run_fixture_codex(
            tmp_path / 'missing-codex', {'HOME': str(tmp_path)}, str(tmp_path),
            register=lambda _proc: None, reuse_pool=reuse_pool)
        assert rc == 1 and error
        assert runtime.POOL_COORDINATOR.starting_count() == 0
        assert not codex_server._POOL._borrowed
        assert runtime.POOL_COORDINATOR.total_processes() == 0
    finally:
        await _close_engine_pools()


@async_test
async def test_codex_handshake_failure_releases_borrowed_on_retry(tmp_path, monkeypatch):
    await _close_engine_pools()
    binary = tmp_path / 'failing-codex'
    source = FAKE_CODEX.replace(
        "emit(id=key, result=dict(thread=dict(id='thread-%s' % session)))",
        "emit(id=key, error=dict(code=-1, message='fixture handshake failed'))")
    binary.write_text(f'#!{sys.executable}\n' + source)
    binary.chmod(0o700)
    trace = tmp_path / 'codex-trace.jsonl'
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    env = {'HOME': str(tmp_path), 'CODEX_TRACE': str(trace)}
    try:
        _, rc, error = await _run_fixture_codex(
            binary, env, str(tmp_path), register=lambda _proc: None, reuse_pool=True)
        assert rc == 1 and 'fixture handshake failed' in error
        assert len([row for row in _read_trace(trace) if row['event'] == 'start']) == 2
        assert runtime.POOL_COORDINATOR.starting_count() == 0
        assert not codex_server._POOL._borrowed
        assert codex_server._POOL.idle_count == 0
        assert runtime.POOL_COORDINATOR.total_processes() == 0
    finally:
        await _close_engine_pools()


@async_test
async def test_codex_cancelled_run_releases_borrowed(tmp_path, monkeypatch):
    await _close_engine_pools()
    binary, trace = _install_fake_codex(tmp_path, monkeypatch)
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    env = {'HOME': str(tmp_path), 'CODEX_TRACE': str(trace)}
    entered = asyncio.Event()

    async def blocked_run(conn, run, stop_event):
        entered.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(codex_server, '_run_with_stop', blocked_run)
    task = asyncio.create_task(_run_fixture_codex(
        binary, env, str(tmp_path), register=lambda _proc: None, reuse_pool=True))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        assert runtime.POOL_COORDINATOR.total_processes() == 1
        assert len(codex_server._POOL._borrowed) == 1
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert runtime.POOL_COORDINATOR.starting_count() == 0
        assert not codex_server._POOL._borrowed
        assert runtime.POOL_COORDINATOR.total_processes() == 0
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await _close_engine_pools()


def test_prewarm_route_hits_real_run_key_and_does_not_leak_env(hub, tmp_path, monkeypatch):
    binary, trace = _install_fake_codex(tmp_path, monkeypatch)
    auth = hub.home / '.codex' / 'auth.json'
    auth.parent.mkdir(parents=True)
    auth.write_text('{"access_token":"fake-token"}', encoding='utf-8')
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    thread = hub.db.create_thread(
        title='预热会话', workspace_dir=str(workspace), preferred_engine='codex',
        preferred_model='', preferred_effort='', preferred_exit='auto', permission_mode='auto')
    tid = thread['id']
    hub.db.add_message(tid, 'assistant', '最近用过', engine='codex', status='done')
    captured = {}
    original = codex_server.prewarm_codex_server

    async def wrapper(**kwargs):
        captured.update(kwargs)
        return await original(**kwargs)

    monkeypatch.setattr(codex_server, 'prewarm_codex_server', wrapper)
    app = build_api_app(hub.db, hub.router, hub.runner)

    async def scenario():
        transport = httpx.ASGITransport(app=app)
        try:
            async with httpx.AsyncClient(transport=transport, base_url='http://testserver',
                                         headers=TAILNET_HEADERS) as client:
                response = await client.post(f'/api/threads/{tid}/prewarm')
                assert response.status_code == 200, response.text
                assert response.json() == {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}
                assert hub.router.secret not in response.text
                assert 'HTTP_PROXY' not in response.text and 'pool_key' not in response.text
                # S3：路由仅解析会话配置并传入同一套函数结果，不接受请求体启动参数。
                assert captured['binary'] == str(binary)
                assert captured['workspace'] == str(workspace.resolve())
                assert captured['permission'] == 'auto'
                assert codex_server._POOL.idle_count == 1
                conn, = list(codex_server._POOL.entries)
                prewarmed_pid = conn.proc.pid
                registered = []
                acc = StreamTurnAccumulator('codex')
                _, rc, error = await codex_server.run_codex_server(
                    binary=captured['binary'], env=captured['env'], preexec=None,
                    workspace=captured['workspace'], prompt='真实运行', model='', effort='',
                    permission=captured['permission'], resume=None, attachments=[],
                    control=TurnControl('turn-route', 'codex', lambda _: None), acc=acc,
                    progress=lambda: None, register=lambda proc: registered.append(proc.pid),
                    reuse_pool=True)
                assert rc == 0, error
                rows = _read_trace(trace)
                assert len([row for row in rows if row['event'] == 'start']) == 1
                turns = [row for row in rows if row['event'] == 'turn']
                assert turns[-1]['pid'] == prewarmed_pid == registered[0]
        finally:
            await _close_engine_pools()

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# S1 & S3：POST /api/threads/{thread_id}/prewarm 安全边界与条件预启动
# ---------------------------------------------------------------------------

def test_prewarm_route_auth_origin_method_and_body_validation(hub, monkeypatch):
    monkeypatch.setattr(hub.runner, 'prewarm_thread', AsyncMock(
        return_value={'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}))
    app = build_api_app(hub.db, hub.router, hub.runner)
    path = '/api/threads/missing/prewarm'
    with TestClient(app, client=('127.0.0.1', 50000)) as client:
        # 仅 POST；GET 不可用（SPA catch-all 对 /api 返回 404）。
        assert client.get(path, headers=TAILNET_HEADERS).status_code in (404, 405)
        # 跨站写请求被同源写校验拦截。
        assert client.post(path, headers={**TAILNET_HEADERS, 'Sec-Fetch-Site': 'cross-site'}).status_code == 403
        assert client.post(path, headers={**TAILNET_HEADERS, 'Origin': 'https://evil.example'}).status_code == 403
        # 非 Tailnet 来源直接 403。
        assert client.post(path, headers={'X-Real-IP': '8.8.8.8'}).status_code == 403
        # 请求体携带启动参数一律 400。
        for field, value in [('binary', '/bin/sh'), ('args', ['-c', 'id']), ('env', {'A': 'B'}),
                             ('workspace', '/tmp'), ('workspace_dir', '/tmp')]:
            response = client.post(path, headers=TAILNET_HEADERS, json={field: value})
            assert response.status_code == 400, (field, response.text)
        # 不存在的会话返回 404。
        assert client.post(path, headers=TAILNET_HEADERS).status_code == 404
        # 路由只挂在 /api/ 下且仅 POST。
        prewarm_routes = [route for route in app.routes
                          if getattr(route, 'path', '') == '/api/threads/{thread_id}/prewarm']
        assert prewarm_routes and prewarm_routes[0].methods == {'POST'}

    # 设置密码后未登录返回 401；有效会话 Cookie 可访问。
    secured_db = HubDatabase(hub.root / 'secured.db')
    try:
        secured_db.set_setting('access_pass_hash', auth_core.hash_password('Passw0rd!123'))
        secured_router = LocalExitProxyRouter(port=0)
        secured_runner = ThreadRunManager(secured_db, secured_router)
        secured_runner.inspect_engines_status = AsyncMock(return_value=[])
        secured_runner.prewarm_thread = AsyncMock(return_value={'ok': True, 'prewarmed': False, 'reason': 'unused_24h'})
        secured_app = build_api_app(secured_db, secured_router, secured_runner)
        with TestClient(secured_app, client=('127.0.0.1', 50000)) as client:
            locked = client.post(path, headers=TAILNET_HEADERS)
            assert locked.status_code == 401 and locked.json().get('locked') is True
            token = secured_app.state.auth.make_cookie_token()
            client.cookies.set(auth_core.AUTH_COOKIE_NAME, token)
            assert client.post(path, headers=TAILNET_HEADERS).status_code == 404
    finally:
        secured_db.close()


def test_prewarm_route_rejects_draining(hub, monkeypatch):
    thread = hub.db.create_thread(workspace_dir=str(hub.root), preferred_engine='codex')
    prewarm = AsyncMock(return_value={'ok': True, 'prewarmed': True, 'reason': 'prewarmed'})
    monkeypatch.setattr(hub.runner, 'prewarm_thread', prewarm)
    app = build_api_app(hub.db, hub.router, hub.runner)
    runtime.set_pool_draining(True)
    try:
        with TestClient(app, client=('127.0.0.1', 50000)) as client:
            response = client.post(f'/api/threads/{thread["id"]}/prewarm', headers=TAILNET_HEADERS)
            assert response.status_code == 503
            assert response.json() == {'ok': False, 'reason': 'draining'}
        prewarm.assert_not_awaited()
    finally:
        runtime.set_pool_draining(False)


def test_prewarm_route_single_flight_per_thread(hub, monkeypatch):
    thread = hub.db.create_thread(workspace_dir=str(hub.root), preferred_engine='codex')
    tid = thread['id']
    calls = []
    started = asyncio.Event()
    release = asyncio.Event()

    async def slow_prewarm(*args, **kwargs):
        calls.append((args, kwargs))
        started.set()
        await release.wait()
        return {'ok': True, 'prewarmed': True, 'reason': 'prewarmed'}

    monkeypatch.setattr(hub.runner, 'prewarm_thread', slow_prewarm)
    app = build_api_app(hub.db, hub.router, hub.runner)

    async def scenario():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url='http://testserver',
                                     headers=TAILNET_HEADERS) as client:
            first = asyncio.create_task(client.post(f'/api/threads/{tid}/prewarm'))
            await asyncio.wait_for(started.wait(), 5)
            second = await client.post(f'/api/threads/{tid}/prewarm')
            assert second.status_code == 200
            assert second.json() == {'ok': True, 'prewarmed': False, 'reason': 'already_prewarming'}
            release.set()
            done = await asyncio.wait_for(first, 5)
            assert done.status_code == 200 and done.json()['prewarmed'] is True
        assert len(calls) == 1
        args, kwargs = calls[0]
        assert args == (tid,)
        assert kwargs['engine'] == 'codex'
        assert kwargs['workspace_dir'] == str(hub.root.resolve())
        assert 'binary' not in kwargs and 'args' not in kwargs and 'env' not in kwargs

    asyncio.run(scenario())


def test_prewarm_zero_processes_for_unused_or_unlogged_engine(hub, tmp_path, monkeypatch):
    prewarm_called = []

    async def forbidden_prewarm(**kwargs):
        prewarm_called.append(kwargs)
        raise AssertionError('未登录或 24h 未用引擎不应启动常驻进程')

    monkeypatch.setattr(codex_server, 'prewarm_codex_server', forbidden_prewarm)
    # 未用过：没有任何 codex 消息。
    thread = hub.db.create_thread(workspace_dir=str(tmp_path), preferred_engine='codex')
    unused = asyncio.run(hub.runner.prewarm_thread(
        thread['id'], workspace_dir=str(tmp_path), engine='codex', model='', effort='',
        exit_choice='auto', permission_mode='auto', chosen_account=''))
    assert unused == {'ok': True, 'prewarmed': False, 'reason': 'unused_24h'}
    assert prewarm_called == []
    assert runtime.POOL_COORDINATOR.total_processes() == 0

    # 超过 24 小时未用同样不启动。
    hub.db.add_message(thread['id'], 'assistant', '旧消息', engine='codex', status='done')
    with hub.db._connect() as conn:
        conn.execute('UPDATE messages SET created_at=? WHERE thread_id=?', (time.time() - 90000, thread['id']))
        conn.commit()
    stale = asyncio.run(hub.runner.prewarm_thread(
        thread['id'], workspace_dir=str(tmp_path), engine='codex', model='', effort='',
        exit_choice='auto', permission_mode='auto', chosen_account=''))
    assert stale == {'ok': True, 'prewarmed': False, 'reason': 'unused_24h'}
    assert prewarm_called == []

    # 最近用过但未登录：零进程。
    hub.db.add_message(thread['id'], 'assistant', '新消息', engine='codex', status='done')
    unlogged = asyncio.run(hub.runner.prewarm_thread(
        thread['id'], workspace_dir=str(tmp_path), engine='codex', model='', effort='',
        exit_choice='auto', permission_mode='auto', chosen_account=''))
    assert unlogged == {'ok': True, 'prewarmed': False, 'reason': 'not_logged_in'}
    assert prewarm_called == []
    assert runtime.POOL_COORDINATOR.total_processes() == 0
    for module in (codex_server, agy_acp_server, kimi_acp_server, dsh_acp_server, pi_rpc_server):
        assert module._POOL.idle_count == 0


# ---------------------------------------------------------------------------
# S8：GLM key / 出口表 / gateway 变更关闭常驻池
# ---------------------------------------------------------------------------

def test_s8_glm_key_change_closes_cli_pools(hub, monkeypatch):
    calls = []

    async def fake_close():
        calls.append('close')

    monkeypatch.setattr(http_routes, 'close_cli_pools', fake_close)
    monkeypatch.setattr(hub.runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    app = build_api_app(hub.db, hub.router, hub.runner)
    secret = 'sk-REDACTED'
    with TestClient(app, headers=TAILNET_HEADERS, client=('127.0.0.1', 50000)) as client:
        response = client.post('/api/providers/glm-key',
                               json={'account': 'default', 'api_key': secret, 'site': 'cn'})
        assert response.status_code == 200, response.text
        assert calls, 'GLM key 变更必须触发 close_cli_pools'
        assert secret not in response.text


def test_s8_exit_table_change_closes_cli_pools(hub, monkeypatch):
    calls = []

    async def fake_close():
        calls.append('close')

    monkeypatch.setattr(http_routes, 'close_cli_pools', fake_close)
    app = build_api_app(hub.db, hub.router, hub.runner)

    async def scenario():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url='http://testserver',
                                     headers=TAILNET_HEADERS) as client:
            response = await client.post('/api/settings/exits', json={
                'custom_exits': {'s8_test_exit': {'mode': 'direct', 'name': 'S8 测试出口'}}})
            assert response.status_code == 200, response.text
            for _ in range(30):
                if calls:
                    break
                await asyncio.sleep(0.02)
            assert calls, '出口表变更必须触发 close_cli_pools'

    asyncio.run(scenario())


def test_s8_gateway_change_closes_cli_pools(hub, monkeypatch):
    calls = []

    async def fake_close():
        calls.append('close')

    monkeypatch.setattr(gateway_bridge, 'close_cli_pools', fake_close)
    monkeypatch.setattr(hub.runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    provider = cp.upsert_custom_provider(
        hub.db, 'S8 Gateway', 'https://example.invalid/v1', 'fake-s8-gateway-key',
        'openai', 'oracle_sg', ['gpt-5.4'], 'gpt-5.4', provider_id='s8_gateway')
    app = build_api_app(hub.db, hub.router, hub.runner)
    with TestClient(app, headers=TAILNET_HEADERS, client=('127.0.0.1', 50000)) as client:
        response = client.post('/api/gateways/bind-cli', json={
            'engine': 'codex', 'provider_id': provider['id'], 'name': 'S8 网关账号', 'model': 'gpt-5.4'})
        assert response.status_code == 200, response.text
        assert calls, 'gateway 变更必须触发 close_cli_pools'
        assert 'fake-s8-gateway-key' not in response.text


@async_test
async def test_close_cli_pools_closes_engine_idle_entries():
    await _close_engine_pools()
    conn = _fake_conn()
    try:
        await codex_server._POOL.put('k', conn)
        assert codex_server._POOL.idle_count == 1
        await turn_control.close_cli_pools()
        assert conn.closed is True
        assert codex_server._POOL.idle_count == 0
    finally:
        await _close_engine_pools()


# ---------------------------------------------------------------------------
# 子代理 kimi / deepseek 路径不受负面影响
# ---------------------------------------------------------------------------

FAKE_SUBAGENT = r'''
import json, os, sys
from pathlib import Path

def emit(**frame):
    print(json.dumps(dict(jsonrpc='2.0', **frame)), flush=True)

def trace(**record):
    with Path(os.environ['SUBAGENT_TRACE']).open('a') as stream:
        print(json.dumps(dict(pid=os.getpid(), **record)), file=stream, flush=True)

session = ''
def config():
    return dict(sessionId=session, configOptions=[
        dict(id='model', type='select', category='model', currentValue='kimi-for-coding',
             options=[dict(value='kimi-for-coding', name='Kimi for Coding')]),
        dict(id='thinking', type='select', category='thought_level', currentValue='medium',
             options=[dict(value='off', name='Off'), dict(value='medium', name='Medium')]),
        dict(id='reasoning_effort', type='select', category='thought_level', currentValue='medium',
             options=[dict(value='low', name='Low'), dict(value='medium', name='Medium')]),
        dict(id='mode', type='select', category='mode', currentValue='auto',
             options=[dict(value='auto', name='Auto')]),
    ])

for line in sys.stdin:
    frame = json.loads(line)
    key, method = frame.get('id'), frame.get('method')
    p = frame.get('params') or {}
    if method is None:
        continue
    trace(method=method)
    if method == 'initialize':
        emit(id=key, result=dict(protocolVersion=1, agentCapabilities=dict(
            promptCapabilities=dict(image=True), loadSession=True,
            sessionCapabilities=dict(close={}, resume={}, load={}))))
    elif method == 'session/new':
        session = 'sub-session'
        emit(id=key, result=config())
    elif method in ('session/resume', 'session/load'):
        session = p.get('sessionId') or 'sub-session'
        emit(id=key, result=config())
    elif method in ('session/set_mode', 'session/set_model', 'session/set_config_option'):
        emit(id=key, result=config())
    elif method == 'session/close':
        emit(id=key, result={})
    elif method == 'session/prompt':
        trace(event='prompt', text=(p.get('prompt') or [{}])[0].get('text', ''))
        emit(method='session/update', params=dict(
            sessionId=session,
            update=dict(sessionUpdate='agent_message_chunk', content=dict(type='text', text='子代理路径正常'))))
        emit(id=key, result=dict(stopReason='end_turn', usage=dict(
            inputTokens=3, outputTokens=2, cachedReadTokens=1, thoughtTokens=0, totalTokens=5)))
'''


@async_test
async def test_kimi_and_deepseek_subagent_paths_unaffected(tmp_path, monkeypatch):
    await _close_engine_pools()
    binary = tmp_path / 'fake-subagent'
    binary.write_text(f'#!{sys.executable}\n' + FAKE_SUBAGENT)
    binary.chmod(0o700)
    trace = tmp_path / 'subagent-trace.jsonl'
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    env = {'HOME': str(tmp_path), 'SUBAGENT_TRACE': str(trace)}
    try:
        # kimi ACP 路径：两轮复用同一进程。
        kimi_pids = []
        for index in range(2):
            acc = StreamTurnAccumulator('kimi', resumed=index > 0)
            result_acc, rc, error = await kimi_acp_server.run_kimi_acp_turn(
                binary=str(binary), env=env, preexec=None, workspace=str(tmp_path),
                prompt=f'kimi 第 {index + 1} 轮', model='', effort='', permission='auto',
                resume=None, attachments=[], control=TurnControl(f'k-{index}', 'kimi', lambda _: None),
                acc=acc, progress=lambda: None,
                register=lambda proc: kimi_pids.append(proc.pid), reuse_pool=True,
                account_key='', env_sig=None)
            assert rc == 0, error
            assert result_acc.content == '子代理路径正常'
        assert kimi_pids and len(set(kimi_pids)) == 1

        # deepseek（dsh）ACP 路径：两轮复用同一进程。
        dsh_pids = []
        for index in range(2):
            acc = StreamTurnAccumulator('deepseek', resumed=index > 0)
            result_acc, rc, error = await dsh_acp_server.run_dsh_acp_server(
                binary=str(binary), env=env, preexec=None, workspace=str(tmp_path),
                prompt=f'deepseek 第 {index + 1} 轮', model='', effort='', permission='auto',
                resume=None, attachments=[], control=TurnControl(f'd-{index}', 'deepseek', lambda _: None),
                acc=acc, progress=lambda: None,
                register=lambda proc: dsh_pids.append(proc.pid), reuse_pool=True)
            assert rc == 0, error
            assert result_acc.content == '子代理路径正常'
        assert dsh_pids and len(set(dsh_pids)) == 1
        assert kimi_pids[0] != dsh_pids[0]
        assert len([row for row in _read_trace(trace) if row.get('event') == 'prompt']) == 4
    finally:
        await _close_engine_pools()
