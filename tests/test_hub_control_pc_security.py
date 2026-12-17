import asyncio
import json
import os
import subprocess
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules import drain_control
from modules.db import HubDatabase
from modules.drain_control import DrainControl, mount_control
from modules.edge_router import Slots, create_router
from modules.pc_bridge import PCBridgeManager


@pytest.mark.parametrize('group', [
    'tailscaled.service', 'example-caddy.service', 'caddy.service', 'podman-abc.scope',
    'libpod-abc.scope', 'app-panel.service', 'roundcube.service',
    'schematic-review-next.service', 'magpie.service', 'sub2api-worker.service',  # privacy-audit: ignore
])
def test_direct_socket_rejects_proxy_and_business_cgroups(monkeypatch, group):
    output = f'uid:{os.getuid()} cgroup:/system.slice/{group} <-> cgroup:/system.slice/{group}'
    monkeypatch.setattr(subprocess, 'run', lambda *a, **kw: subprocess.CompletedProcess(a, 0, stdout=output))
    assert drain_control.direct_socket(('127.0.0.1', 23456), ('127.0.0.1', 23457)) is False


@pytest.mark.parametrize('uid,allowed', [(0, True), (os.getuid(), True), (os.getuid() + 1000, False)])
def test_direct_socket_enforces_operational_uid(monkeypatch, uid, allowed):
    output = f'uid:{uid} ino:1 sk:2 cgroup:/system.slice/sshd.service <-> cgroup:/system.slice/sshd.service'
    monkeypatch.setattr(subprocess, 'run', lambda *a, **kw: subprocess.CompletedProcess(a, 0, stdout=output))
    assert drain_control.direct_socket(('127.0.0.1', 23456), ('127.0.0.1', 23457)) is allowed


def test_direct_socket_requests_extended_ss_output_and_keeps_uidless_mock(monkeypatch):
    calls = []

    def run(args, **kwargs):
        calls.append(args)
        return subprocess.CompletedProcess(args, 0, stdout='cgroup:/system.slice/sshd.service')

    monkeypatch.setattr(subprocess, 'run', run)
    assert drain_control.direct_socket(('127.0.0.1', 23456), ('127.0.0.1', 23457)) is True
    assert '-Htne' in calls[0]


def test_control_token_is_private_stable_and_dynamic_runtime(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    first = drain_control.ensure_control_token()
    second = drain_control.ensure_control_token()
    path = tmp_path / 'control.token'
    assert first == second and len(first) >= 32
    assert path.stat().st_mode & 0o777 == 0o600
    assert drain_control.verify_control_token({'x-tailai-control-token': first}) is True
    assert drain_control.verify_control_token({'x-tailai-control-token': 'wrong'}) is False
    assert drain_control.verify_control_token({}) is False


@pytest.fixture
def control_app(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path / 'runtime'))
    monkeypatch.setenv('HUB_BLUE_PORT', '28881')
    monkeypatch.setenv('HUB_GREEN_PORT', '28882')
    monkeypatch.setenv('HUB_ROUTER_STATE_PATH', str(tmp_path / 'router.json'))
    monkeypatch.setattr(drain_control, 'direct_socket', lambda *_: True)
    token = drain_control.ensure_control_token()

    app = FastAPI()
    runner = SimpleNamespace(active_thread_ids=set, queued_thread_ids=set, is_queue_paused=lambda _: False)
    control = DrainControl(runner, SimpleNamespace(active_session_ids=set))

    @app.middleware('http')
    async def admit(request, call_next):
        return await control.admit(request, call_next)

    mount_control(app, control)
    return TestClient(create_router(), client=('127.0.0.1', 22001)), TestClient(app, client=('127.0.0.1', 22002)), token


def test_router_rejects_non_bluegreen_upstream_with_422(control_app):
    router, _, token = control_app
    response = router.post('/__router__/switch', headers={'X-TailAI-Control-Token': token}, json={
        'active_slot': 'blue', 'active_upstream': 'http://127.0.0.1:29999',
    })
    assert response.status_code == 422, response.text


def test_switch_and_drain_require_correct_control_token(control_app):
    router, internal, token = control_app
    switch = {'active_slot': 'blue', 'active_upstream': 'http://127.0.0.1:28881'}
    for headers in ({}, {'X-TailAI-Control-Token': 'wrong'}):
        assert router.post('/__router__/switch', headers=headers, json=switch).status_code == 403
        assert router.post('/__router__/clear-draining', headers=headers).status_code == 403
        assert internal.post('/internal/drain', headers=headers, json={}).status_code == 403
    # 状态读取保持兼容；一旦携带令牌就必须正确。
    assert router.get('/__router__/status').status_code == 200
    assert internal.get('/internal/runtime-status').status_code == 200
    assert router.get('/__router__/status', headers={'X-TailAI-Control-Token': 'wrong'}).status_code == 403
    assert internal.get('/internal/runtime-status', headers={'X-TailAI-Control-Token': 'wrong'}).status_code == 403
    assert router.post('/__router__/switch', headers={'X-TailAI-Control-Token': token}, json=switch).status_code == 200


def test_slots_ports_follow_runtime_environment(monkeypatch):
    monkeypatch.setenv('HUB_BLUE_PORT', '38881')
    monkeypatch.setenv('HUB_GREEN_PORT', '38882')
    assert Slots().active_upstream == 'http://127.0.0.1:38881'
    assert Slots('green', 'http://127.0.0.1:38882').active_upstream.endswith(':38882')
    with pytest.raises(ValueError):
        Slots('blue', 'http://127.0.0.1:18881')


class AgentSocket:
    def __init__(self):
        self.incoming = asyncio.Queue()
        self.outgoing = asyncio.Queue()
        self.closed = []

    async def accept(self):
        pass

    async def receive_text(self):
        return json.dumps(await self.incoming.get())

    async def send_json(self, message):
        await self.outgoing.put(message)

    async def close(self, code=1000, reason=''):
        self.closed.append((code, reason))


async def _hello(socket, host_id):
    socket.incoming.put_nowait({'type': 'hello', 'host_id': host_id})
    assert (await asyncio.wait_for(socket.outgoing.get(), 1))['type'] == 'hello_ack'


def test_pc_device_tokens_bind_revoke_and_legacy_first_device(tmp_path):
    db = HubDatabase(tmp_path / 'pc.db')
    try:
        bridge = PCBridgeManager(db, None)
        token_a = bridge.issue_device_token('A', '电脑 A')
        token_b = bridge.issue_device_token('B', '电脑 B')
        assert bridge.authenticate_sync_token(token_a, 'A') == {'ok': True, 'host_id': 'A', 'is_legacy': False}
        assert bridge.authenticate_sync_token(token_a, 'B') == {'ok': False, 'host_id': 'A', 'is_legacy': False}
        assert bridge.verify_sync_token(token_a) is True
        assert bridge.authenticate_sync_token(token_b)['host_id'] == 'B'
        assert bridge.revoke_device_token('A') is True
        assert bridge.verify_sync_token(token_a) is False

        legacy = bridge.get_or_create_sync_token()
        assert bridge.authenticate_sync_token(legacy, 'A') == {'ok': True, 'host_id': 'A', 'is_legacy': True}
        assert bridge.authenticate_sync_token(legacy, 'B') == {'ok': False, 'host_id': 'A', 'is_legacy': True}
        assert bridge.verify_sync_token(legacy) is True
    finally:
        db.close()


def test_pc_ws_rejects_impersonation_switch_and_mapping_takeover(tmp_path):
    async def scenario():
        db = HubDatabase(tmp_path / 'ws.db')
        try:
            bridge = PCBridgeManager(db, None)
            token_a = bridge.issue_device_token('A')
            token_b = bridge.issue_device_token('B')
            auth_a = bridge.authenticate_sync_token(token_a)
            auth_b = bridge.authenticate_sync_token(token_b)
            socket_b = AgentSocket()
            task_b = asyncio.create_task(bridge.handle_agent_ws(socket_b, '100.127.255.255', auth_b['host_id']))
            await _hello(socket_b, 'B')
            original_mapping = bridge._ws_by_host['B']

            attacker = AgentSocket()
            task_attacker = asyncio.create_task(bridge.handle_agent_ws(attacker, '100.64.0.0', auth_a['host_id']))
            attacker.incoming.put_nowait({'type': 'hello', 'host_id': 'B'})
            await asyncio.wait_for(task_attacker, 1)
            assert attacker.closed[0][0] == 4403
            assert bridge._ws_by_host['B'] is original_mapping

            socket_a = AgentSocket()
            task_a = asyncio.create_task(bridge.handle_agent_ws(socket_a, '100.64.0.0', auth_a['host_id']))
            await _hello(socket_a, 'A')
            socket_a.incoming.put_nowait({'type': 'heartbeat', 'host_id': 'B'})
            await asyncio.wait_for(task_a, 1)
            assert socket_a.closed[0][0] == 4403
            assert bridge._ws_by_host['B'] is original_mapping and 'A' not in bridge._ws_by_host

            task_b.cancel()
            await asyncio.gather(task_b, return_exceptions=True)
        finally:
            db.close()

    asyncio.run(scenario())


def test_pc_legacy_handshake_binds_first_device_and_rejects_second(tmp_path):
    async def scenario():
        db = HubDatabase(tmp_path / 'legacy.db')
        try:
            bridge = PCBridgeManager(db, None)
            bridge.get_or_create_sync_token()
            first = AgentSocket()
            task = asyncio.create_task(bridge.handle_agent_ws(first, '100.64.0.0'))
            await _hello(first, 'A')
            second = AgentSocket()
            second_task = asyncio.create_task(bridge.handle_agent_ws(second, '100.127.255.255'))
            second.incoming.put_nowait({'type': 'hello', 'host_id': 'B'})
            await asyncio.wait_for(second_task, 1)
            assert second.closed[0][0] == 4403
            assert bridge._ws_by_host['A'] is first
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        finally:
            db.close()

    asyncio.run(scenario())
