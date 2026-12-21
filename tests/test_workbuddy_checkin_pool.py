from __future__ import annotations

import asyncio

import httpx
import pytest

from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.workbuddy_checkin import WorkBuddyCheckinManager


class _FakePooledClient:
    """模拟连接池客户端，按顺序抛出异常或返回响应。"""

    def __init__(self, outcomes: list[httpx.Response | Exception]) -> None:
        self.outcomes = list(outcomes)
        self.posts: list[tuple[str, dict]] = []
        self.closed = False

    async def post(self, url: str, **kwargs) -> httpx.Response:
        self.posts.append((url, kwargs))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    async def aclose(self) -> None:
        self.closed = True


def _manager(tmp_path) -> tuple[HubDatabase, WorkBuddyCheckinManager]:
    db = HubDatabase(tmp_path / "hub.db")
    return db, WorkBuddyCheckinManager(db, LocalExitProxyRouter(port=0))


def _use_mock_transport(client: httpx.AsyncClient, handler) -> None:
    """把客户端底层传输替换为 MockTransport，测试中不触发真实网络。"""
    transport = httpx.MockTransport(handler)
    if client._mounts:
        # 配置了代理时请求走挂载表，逐个替换为模拟传输。
        client._mounts = {pattern: transport for pattern in client._mounts}
    else:
        client._transport = transport


def _set_cookie_handler(request: httpx.Request) -> httpx.Response:
    return httpx.Response(
        200,
        headers=[
            ("set-cookie", "sid=acc_cookie; Domain=.codebuddy.cn; Path=/"),
            ("set-cookie", "token=acc_token; Path=/"),
        ],
        json={"code": 0},
    )


def test_checkin_client_reuses_one_client_per_loop(tmp_path):
    db, manager = _manager(tmp_path)

    async def scenario():
        async def grab():
            return manager._checkin_client()

        clients = await asyncio.gather(*(grab() for _ in range(8)))
        # 循环存续期间只应存在一个客户端与一个守护任务。
        return clients, len(manager._clients), len(manager._pool_keepers)

    clients, pooled_count, keeper_count = asyncio.run(scenario())

    assert all(client is clients[0] for client in clients)
    assert pooled_count == 1
    assert keeper_count == 1
    db.close()


def test_pooled_client_never_stores_upstream_cookies(tmp_path):
    db, manager = _manager(tmp_path)

    async def scenario():
        client = manager._checkin_client()
        _use_mock_transport(client, _set_cookie_handler)
        resp = await client.get("https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status")
        assert resp.headers.get_list("set-cookie")
        pooled_cookies = list(client.cookies.jar)

        # 对照组：普通 CookieJar 会保存服务端下发的 Cookie。
        control = httpx.AsyncClient(trust_env=False)
        _use_mock_transport(control, _set_cookie_handler)
        await control.get("https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status")
        control_cookies = list(control.cookies.jar)
        await control.aclose()
        return pooled_cookies, control_cookies

    pooled_cookies, control_cookies = asyncio.run(scenario())

    assert pooled_cookies == []
    assert control_cookies != []
    db.close()


@pytest.mark.parametrize("error_cls", [httpx.ReadError, httpx.RemoteProtocolError])
def test_post_checkin_rebuilds_pool_and_retries_once(tmp_path, monkeypatch, error_cls):
    db, manager = _manager(tmp_path)
    ok = httpx.Response(200, json={"code": 0, "data": {}})

    async def scenario():
        loop = asyncio.get_running_loop()
        proxy = manager.exit_router.proxy_url_for("oracle_sg")
        first = _FakePooledClient([error_cls("上游连接已失效"), ok])
        second = _FakePooledClient([ok])
        manager._clients[(loop, proxy)] = first
        clients = iter([first, second])
        monkeypatch.setattr(manager, "_checkin_client", lambda: next(clients))

        resp = await manager._post_checkin(
            "https://www.codebuddy.cn/v2/billing/meter/daily-checkin",
            headers={"Authorization": "Bearer test"},
            timeout=httpx.Timeout(8.0, connect=4.0),
        )
        return resp, first, second, dict(manager._clients)

    resp, first, second, pooled = asyncio.run(scenario())

    assert resp.status_code == 200
    # 失效客户端被移出连接池并安全关闭，随后用新客户端重试一次。
    assert first.closed is True
    assert pooled == {}
    assert len(first.posts) == 1
    assert len(second.posts) == 1
    assert second.posts[0][0] == "https://www.codebuddy.cn/v2/billing/meter/daily-checkin"
    assert "timeout" in second.posts[0][1]
    db.close()


def test_stop_closes_pooled_clients(tmp_path):
    db, manager = _manager(tmp_path)

    async def scenario():
        client = manager._checkin_client()
        assert client.is_closed is False
        await manager.stop()
        return client

    client = asyncio.run(scenario())

    assert client.is_closed is True
    assert manager._clients == {}
    assert manager._pool_keepers == {}
    db.close()


def test_post_checkin_honors_monkeypatched_async_client(tmp_path, monkeypatch):
    db, manager = _manager(tmp_path)
    created: list["_PatchedClient"] = []

    class _PatchedClient:
        def __init__(self, **kwargs) -> None:
            self.kwargs = kwargs
            self.posts: list[tuple[str, dict]] = []
            self.entered = False
            self.closed = False
            created.append(self)

        async def __aenter__(self):
            self.entered = True
            return self

        async def __aexit__(self, *exc_info):
            self.closed = True

        async def post(self, url: str, **kwargs) -> httpx.Response:
            self.posts.append((url, kwargs))
            return httpx.Response(200, json={"code": 0})

    monkeypatch.setattr(httpx, "AsyncClient", _PatchedClient)

    async def scenario():
        return await manager._post_checkin(
            "https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status",
            headers={"Authorization": "Bearer test"},
            timeout=httpx.Timeout(6.0, connect=3.5),
        )

    resp = asyncio.run(scenario())

    assert resp.status_code == 200
    assert len(created) == 1
    patched = created[0]
    assert patched.entered is True and patched.closed is True
    assert patched.kwargs["trust_env"] is False
    assert patched.kwargs["timeout"] == httpx.Timeout(6.0, connect=3.5)
    assert patched.posts[0][1]["json"] == {}
    # 替换构造器时不得写入或复用共享连接池。
    assert manager._clients == {}
    db.close()
