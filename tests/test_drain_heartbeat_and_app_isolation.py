import asyncio
import importlib.util
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from modules import drain_control


PROJECT = Path(__file__).resolve().parents[1]


def _runner(*, active=0):
    return SimpleNamespace(
        active_count=lambda: active,
        active_thread_ids=lambda: set(),
        queued_thread_ids=lambda: set(),
        is_queue_paused=lambda _tid: False,
        _global_subscribers={object()},
        broadcast_global=lambda _event: None,
    )


def _bridge():
    async def close_idle_agent_sockets():
        return None

    return SimpleNamespace(
        active_session_ids=lambda: set(),
        close_idle_agent_sockets=close_idle_agent_sockets,
    )


def test_lease_heartbeat_survives_snapshot_and_ui_prefs_failures(monkeypatch):
    async def scenario():
        touches = []
        snapshot_calls = 0
        prefs_calls = 0
        dots_calls = 0
        revision = 0

        class DB:
            def poll_peer_state(self):
                nonlocal revision
                revision += 1
                return revision, revision, 0

            def touch_instance_leases(self):
                touches.append(time.monotonic())

            def clear_instance_leases(self):
                pass

        class Dots:
            def renew_leases(self):
                nonlocal dots_calls
                dots_calls += 1
                raise RuntimeError('模拟 Dots 续租失败')

        def snapshot():
            nonlocal snapshot_calls
            snapshot_calls += 1
            raise RuntimeError('模拟会话快照持续失败')

        def ui_prefs_snapshot():
            nonlocal prefs_calls
            prefs_calls += 1
            raise RuntimeError('模拟界面偏好持续失败')

        async def close_cli_pools():
            return None

        monkeypatch.setattr(drain_control, 'LEASE_HEARTBEAT_INTERVAL_SEC', 0.01)
        monkeypatch.setattr(drain_control, 'close_cli_pools', close_cli_pools)
        control = drain_control.DrainControl(_runner(active=1), _bridge(), dots=Dots())
        control.start(DB(), snapshot, ui_prefs_snapshot)
        try:
            async with asyncio.timeout(3):
                while len(touches) < 3 or snapshot_calls < 1 or prefs_calls < 2:
                    await asyncio.sleep(0.01)
            # 快照和偏好各自失败，但均持续执行；Dots 异常也不能阻断主任务续租。
            assert snapshot_calls >= 1
            assert prefs_calls >= 2
            assert dots_calls >= 3
            assert not control.maintenance.done()
            assert not control.lease_heartbeat.done()
        finally:
            await control.close(DB())
        assert control.lease_heartbeat.cancelled()

    asyncio.run(scenario())


@pytest.mark.parametrize('failure', ['extensions', 'cli_pools'])
def test_begin_starts_watch_even_when_stopping_component_fails(monkeypatch, failure):
    async def scenario():
        class BrokenExtensions:
            async def stop_all(self):
                raise RuntimeError('模拟扩展停止失败')

        async def close_cli_pools():
            if failure == 'cli_pools':
                raise RuntimeError('模拟 CLI 连接池关闭失败')

        monkeypatch.setattr(drain_control, 'close_cli_pools', close_cli_pools)
        control = drain_control.DrainControl(
            _runner(),
            _bridge(),
            extensions=BrokenExtensions() if failure == 'extensions' else None,
        )
        exits = []
        control.request_exit = lambda: exits.append(True)
        options = drain_control.DrainOptions(grace_sec=0, max_wait_sec=0)

        status = await control.begin(options)
        assert status['draining'] is True
        watch = control.watch
        assert watch is not None

        # 重复触发不能覆盖已经创建的排空监听。
        await control.begin(options)
        assert control.watch is watch
        await asyncio.wait_for(watch, timeout=1)
        assert exits == [True]

    asyncio.run(scenario())


@pytest.mark.parametrize('path', [
    '/api/threads/thread-1/relays/relay-1/trigger-now',
    '/api/threads/thread-1/bypass-lock',
    '/api/threads/thread-1/reminder',
    '/api/threads/thread-1/pc-files/fetch',
])
def test_task_request_recognizes_thread_write_endpoints(path):
    assert drain_control.task_request('POST', path) is True
    assert drain_control.task_request('GET', path) is False


def _load_isolated_app_module(monkeypatch, tmp_path):
    from modules import config as hub_config

    monkeypatch.setattr(hub_config, 'DATA_DIR', tmp_path / 'data')
    monkeypatch.setattr(hub_config, 'HOME_DIR', tmp_path / 'home')
    monkeypatch.setattr(hub_config, 'LOG_DIR', tmp_path / 'logs')
    monkeypatch.setattr(hub_config, 'DB_PATH', tmp_path / 'data' / 'hub.db')
    monkeypatch.setattr(hub_config, 'merge_workspaces', lambda *args, **kwargs: [])
    path = PROJECT / 'app.py'
    spec = importlib.util.spec_from_file_location('_drain_isolation_app', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_create_app_survives_im_manager_constructor_failure(monkeypatch, tmp_path):
    app_module = _load_isolated_app_module(monkeypatch, tmp_path)
    # app.py 的模块级实例仅用于加载；本用例随后构造故障注入实例。
    app_module.app.state.db.close()

    class BrokenIMChannelManager:
        def __init__(self, *args, **kwargs):
            raise AttributeError('模拟旧 IM 设置缺少字段')

    monkeypatch.setattr(app_module, 'IMChannelManager', BrokenIMChannelManager)
    api = app_module.create_app()
    try:
        assert api.state.im_hub is None
        assert api.state.im_channels is None
        assert api.state.extensions.get('im_channels') is None
        assert api.state.db is not None
        assert api.state.runner is not None
        assert api.state.pc_bridge is not None
        # 不进入 lifespan，避免启动真实出口代理；仍验证主应用路由可正常构建和响应。
        client = TestClient(api, client=('127.0.0.1', 50000))
        assert client.get('/api/health').status_code == 200
    finally:
        api.state.db.close()
