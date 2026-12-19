"""阶段二 / 阶段四 / 阶段六 统一总装配端到端回归测试。"""
from __future__ import annotations

import asyncio
import base64
import json
import threading
import time
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import config, custom_providers as cp, drain_control, http_routes
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app

TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEA"
    "aXc5WQAAAABJRU5ErkJggg=="
)

ENV_KEYS = (
    "HUB_RUNTIME_PROFILE",
    "HUB_DESKTOP_SHELL",
    "HUB_SLOT",
    "HUB_ACCESS_MODE",
    "HUB_ALLOWED_CIDRS",
    "HUB_TRUST_PROXY_IPS",
    "HUB_AUTH_USERNAME",
    "HUB_AUTH_PASSWORD",
    "HUB_AUTH_PASSWORD_HASH",
    "HUB_TRUST_ADMIN_NODE_HEADER",
    "HUB_ADMIN_NODE_TOKEN",
    "HUB_ADMIN_PANEL_URL",
    "HUB_EXITS_JSON",
    "HUB_WORKSPACES_JSON",
    "HUB_UPSTREAM_PROXY",
)


@pytest.fixture(autouse=True)
def _isolate_env(monkeypatch):
    for key in ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(config, "IS_FROZEN", False)
    monkeypatch.setattr(config, "HUB_SLOT", "single")
    monkeypatch.setattr(drain_control, "HUB_SLOT", "single")


@pytest.fixture
def app_factory(tmp_path, monkeypatch):
    created: list[HubDatabase] = []

    def make():
        db = HubDatabase(tmp_path / f"stage-{len(created)}.db")
        router = LocalExitProxyRouter(host="127.0.0.1", port=0)
        runner = ThreadRunManager(db=db, exit_router=router)
        monkeypatch.setattr(runner, "inspect_engines_status", AsyncMock(return_value=[]))
        monkeypatch.setattr(router, "list_exits_with_status", AsyncMock(return_value=[]))
        app = build_api_app(db=db, exit_router=router, runner=runner)
        created.append(db)
        return app, db, runner, router

    yield make
    for db in created:
        db.close()


def _sse_stream(events: list[dict]) -> str:
    payload = "".join(
        "data: " + json.dumps(event, ensure_ascii=False) + "\n\n" for event in events
    )
    return payload + "data: [DONE]\n\n"


def _install_risky_touch_stream(monkeypatch, command: str) -> None:
    first = {
        "choices": [
            {
                "delta": {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": "call_1",
                            "function": {
                                "name": "run_command",
                                "arguments": json.dumps({"command": command}, ensure_ascii=False),
                            },
                        }
                    ]
                }
            }
        ]
    }
    second = {"choices": [{"delta": {"content": "done"}}]}

    def handler(request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content.decode("utf-8"))
        has_tool_result = any(
            message.get("role") == "tool" for message in (payload.get("messages") or [])
        )
        events = [second] if has_tool_result else [first]
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text=_sse_stream(events),
        )

    client_cls = httpx.AsyncClient
    monkeypatch.setattr(
        cp.httpx,
        "AsyncClient",
        lambda **_: client_cls(transport=httpx.MockTransport(handler)),
    )


def _start_managed_turn(runner, workspace, thread_id):
    box: dict = {}

    def worker() -> None:
        async def scenario():
            acc = StreamTurnAccumulator("custom_test")
            return await cp.run_openai_chat_agent_turn(
                {"protocol": "openai", "base_url": "https://example.test/v1", "api_key": ""},
                "model",
                "",
                "执行命令",
                str(workspace),
                "managed_auto",
                None,
                acc,
                lambda: None,
                lambda: False,
                default_subagent="claude",
                thread_id=thread_id,
                action_gate=runner._resolve_action_gate(),
                workspace_root=str(workspace),
            )

        try:
            box["result"] = asyncio.run(scenario())
        except BaseException as exc:  # pragma: no cover - 失败时回传给断言
            box["error"] = exc

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()
    return thread, box


def test_stage2_shared_action_gate_approve_resumes_and_grants_session(
    app_factory, tmp_path, monkeypatch,
):
    monkeypatch.setenv("HUB_RUNTIME_PROFILE", "local")
    monkeypatch.setenv("HUB_AUTH_PASSWORD", "StagePass12345")
    app, db, runner, _router = app_factory()
    gate = app.state.action_gate
    assert gate is not None
    assert runner.action_gate is gate
    assert http_routes._permission_mode("managed_auto") == "managed_auto"

    workspace = tmp_path / "managed-ws"
    workspace.mkdir()
    command = "touch managed-auto-ok.txt"
    _install_risky_touch_stream(monkeypatch, command)
    thread_id = "thread-managed-stage"

    first_thread, first_box = _start_managed_turn(runner, workspace, thread_id)
    deadline = time.time() + 5.0
    pending: list[dict] = []
    while time.time() < deadline:
        pending = db.list_action_approvals(status="pending", thread_id=thread_id)
        if pending:
            break
        time.sleep(0.02)
    assert pending, "managed_auto 应挂起并生成待审批单"
    approval = pending[0]
    assert approval["action_type"] == "shell_exec"
    assert approval["payload"]["allow_session_grant"] is True
    rule_key = str(approval["payload"]["session_rule_key"])
    assert rule_key

    with TestClient(app, base_url="http://testserver", client=("127.0.0.1", 50000)) as client:
        started = time.monotonic()
        res = client.post(
            f"/api/approvals/{approval['id']}/approve",
            json={"grant_session": True, "execute": False},
        )
        elapsed = time.monotonic() - started
        assert res.status_code == 200, res.text
        assert res.json()["grant_session"] is True

    first_thread.join(timeout=5.0)
    assert not first_thread.is_alive(), "审批通过后应即时唤醒挂起的 managed_auto 轮次"
    assert "error" not in first_box, first_box.get("error")
    assert first_box["result"] == (0, "")
    assert elapsed < 2.0
    assert gate.has_session_grant(thread_id, rule_key) is True
    assert (workspace / "managed-auto-ok.txt").is_file()

    # 二次同规则执行：命中会话白名单自动放行，不再生成审批单。
    (workspace / "managed-auto-ok.txt").unlink()
    second_thread, second_box = _start_managed_turn(runner, workspace, thread_id)
    second_thread.join(timeout=5.0)
    assert not second_thread.is_alive()
    assert "error" not in second_box, second_box.get("error")
    assert second_box["result"] == (0, "")
    assert db.list_action_approvals(status="pending", thread_id=thread_id) == []
    assert (workspace / "managed-auto-ok.txt").is_file()

    # 删除会话时同步清理该会话的进程内白名单。
    created = db.create_thread(
        title="stage2-delete",
        workspace_dir=str(workspace),
        permission_mode="managed_auto",
    )
    assert gate.grant_session_rule(created["id"], "shell:touch") is True
    with TestClient(app, base_url="http://testserver", client=("127.0.0.1", 50000)) as client:
        res = client.delete(f"/api/threads/{created['id']}")
        assert res.status_code == 200
    assert gate.has_session_grant(created["id"], "shell:touch") is False


def test_stage4_lan_pairing_local_flow_revoke_and_vps_zero_relax(
    app_factory, monkeypatch,
):
    monkeypatch.setenv("HUB_RUNTIME_PROFILE", "local")
    monkeypatch.setenv("HUB_AUTH_PASSWORD", "StagePass12345")
    app, _db, _runner, _router = app_factory()
    manager = app.state.lan_pairing
    assert manager is not None

    with TestClient(
        app, base_url="http://testserver", client=("127.0.0.1", 50000), follow_redirects=False
    ) as local:
        enable = local.post(
            "/api/lan-pairing/enable",
            json={"port": 18880, "host_override": "192.168.1.50"},  # privacy-audit: ignore
        )
        assert enable.status_code == 200, enable.text
        enable_data = enable.json()
        assert enable_data["enabled"] is True
        token = parse_qs(urlsplit(enable_data["pairing_url"]).query)["token"][0]

        with TestClient(
            app,
            base_url="http://testserver",
            client=("192.168.1.50", 50001),  # privacy-audit: ignore
            follow_redirects=False,
        ) as phone:
            pair = phone.get(f"/api/lan-pairing/pair?token={token}")
            assert pair.status_code == 302, pair.text
            assert "tailai_lan_pair=" in pair.headers.get("set-cookie", "")
            assert phone.get("/api/ui-prefs").status_code == 200

            disable = local.post("/api/lan-pairing/disable")
            assert disable.status_code == 200, disable.text
            assert disable.json()["revoked_sessions"] == 1
            assert manager.enabled is False
            # 吊销后原配对 Cookie 立即失效：受保护接口返回 401。
            assert phone.get("/api/ui-prefs").status_code == 401

    # vps 模式严禁开启局域网配对。
    monkeypatch.setenv("HUB_RUNTIME_PROFILE", "vps")
    vps_app, _vps_db, _vps_runner, _vps_router = app_factory()
    with TestClient(
        vps_app, base_url="http://testserver", client=("127.0.0.1", 50000)
    ) as client:
        login = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "StagePass12345"},
        )
        assert login.status_code == 200, login.text
        enable_vps = client.post("/api/lan-pairing/enable", json={"port": 18880})
        assert enable_vps.status_code == 403, enable_vps.text
        assert vps_app.state.lan_pairing.enabled is False
        # 未授权来源不可读取浏览器观察窗快照。
        client.cookies.clear()
        assert client.get("/api/browser-preview/thread-private").status_code == 401


def test_stage6_browser_preview_snapshot_broadcast_and_read(
    app_factory, tmp_path, monkeypatch,
):
    monkeypatch.setenv("HUB_RUNTIME_PROFILE", "local")
    monkeypatch.setenv("HUB_AUTH_PASSWORD", "StagePass12345")
    app, _db, runner, _router = app_factory()
    store = app.state.browser_preview_store
    assert store is not None
    store.root_dir = (tmp_path / "browser_preview").resolve()

    thread_id = "stage6-preview"
    queue = runner.subscribe(thread_id)
    try:
        payload = {
            "url": "https://demo.local",
            "title": "Stage6",
            "viewport": {"width": 820, "height": 1180},
            "image_base64": "data:image/png;base64," + base64.b64encode(TINY_PNG).decode("ascii"),
            "console_errors": [{"level": "error", "message": "x", "source": "a.js", "ts": 1}],
            "ts": 1700000001,
        }
        with TestClient(
            app, base_url="http://testserver", client=("127.0.0.1", 50000)
        ) as client:
            res = client.post(f"/api/browser-preview/{thread_id}/snapshot", json=payload)
            assert res.status_code == 200, res.text
            meta = res.json()
            assert meta["thread_id"] == thread_id
            assert meta["image_url"].startswith(f"/api/browser-preview/{thread_id}/image/")
            assert "image_base64" not in res.text

            event = queue.get_nowait()
            assert event["type"] == "browser_preview_update"
            assert event["thread_id"] == thread_id
            snapshot = event["snapshot"]
            assert snapshot["snapshot_id"] == meta["snapshot_id"]
            for forbidden in ("image_base64", "image_bytes", "image_path", "data_url"):
                assert forbidden not in snapshot
            serialized = json.dumps(event, ensure_ascii=False)
            assert "base64" not in serialized.lower()
            assert base64.b64encode(TINY_PNG).decode("ascii") not in serialized

            query = client.get(f"/api/browser-preview/{thread_id}")
            assert query.status_code == 200, query.text
            data = query.json()
            assert data["latest"]["snapshot_id"] == meta["snapshot_id"]
            assert len(data["history"]) == 1

            image = client.get(meta["image_url"])
            assert image.status_code == 200, image.text
            assert image.headers["content-type"].startswith("image/png")
            assert image.content == TINY_PNG
    finally:
        runner.unsubscribe(thread_id, queue)
