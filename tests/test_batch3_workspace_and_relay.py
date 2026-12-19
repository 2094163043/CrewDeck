"""批次 3：会话工作区安全边界与接力原子触发回归。"""

import asyncio
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from modules import config
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager
from modules.relay_engine import ThreadRelayService
from modules.workbench_ops import authorize_remote_workspace, authorize_workspace


@pytest.fixture(scope="module")
def hub(tmp_path_factory):
    root = tmp_path_factory.mktemp("batch3-security")
    db = HubDatabase(root / "hub.db")
    router = LocalExitProxyRouter(host="127.0.0.1", port=0)
    runner = ThreadRunManager(db, router)

    async def empty(*args, **kwargs):
        return []

    async def start(*args, **kwargs):
        thread_id = args[0] if args else kwargs["thread_id"]
        runner.started_calls.append(kwargs)
        return {"thread_id": thread_id, "instruction": {"attachments": []}}

    runner.inspect_engines_status = empty
    router.list_exits_with_status = empty
    runner.start_turn = start
    runner.started_calls = []
    pc_bridge = PCBridgeManager(db=db, runner=runner)
    app = build_api_app(db, router, runner, pc_bridge=pc_bridge)
    try:
        with TestClient(app, client=("127.0.0.1", 50000)) as client:
            yield {"client": client, "db": db, "runner": runner, "root": root,
                   "pc_bridge": pc_bridge}
    finally:
        db.close()


def forbidden_path(label):
    return {
        "root": "/",
        "etc": "/etc",
        "data": str(config.DATA_DIR),
        "home": str(config.HOME_DIR),
        "ssh": str(config.HOME_DIR / ".ssh"),
        "db": str(config.DATA_DIR / "hub.db"),
    }[label]


FORBIDDEN = ("root", "etc", "data", "home", "ssh", "db")


@pytest.mark.parametrize("label", FORBIDDEN)
def test_authorize_workspace_rejects_sensitive_paths(label):
    raw = forbidden_path(label)
    with pytest.raises(ValueError):
        authorize_workspace(raw, [{"path": raw}])


def _pc_source(hub):
    hub["pc_bridge"].upsert_synced_sessions(
        "pc3", "测试电脑", "127.0.0.1",
        [{"engine": "agy", "native_session_id": "source", "title": "PC 上游",
          "workspace_dir": "C:/repo",
          "messages": [{"role": "user", "content": "PC 消息"}]}],
    )
    return "pc:pc3:agy:source"


def test_authorize_workspace_compatibility_and_symlink(tmp_path):
    legal = tmp_path / "project"
    legal.mkdir()
    assert authorize_workspace(str(legal)) == str(legal.resolve())
    assert authorize_workspace(None) is None
    assert authorize_workspace("  ") is None
    registered = tmp_path / "registered"
    registered.mkdir()
    assert authorize_workspace(str(registered), [{"path": str(registered)}]) == str(registered)
    default_child = config.WORKSPACES_ROOT / "batch3-test-child"
    assert authorize_workspace(str(default_child)) == str(default_child.resolve())
    link = tmp_path / "escape"
    link.symlink_to(config.DATA_DIR, target_is_directory=True)
    with pytest.raises(ValueError):
        authorize_workspace(str(link))
    data_parent_escape = config.DATA_DIR.parent / "x" / ".." / config.DATA_DIR.name / "hub.db"
    data_double_slash = "/" + str(config.DATA_DIR)
    home_double_slash = "/" + str(config.HOME_DIR)
    data_mixed_separators = "/" + str(config.DATA_DIR).replace("/", "\\")
    for raw in (
        "/", "/etc", "/proc", "/sys", "/tmp/..", "C:\\", "C:/Users/me/.ssh",  # privacy-audit: ignore
        str(config.DATA_DIR), str(config.DATA_DIR / "child"), str(data_parent_escape),
        str(config.HOME_DIR), str(config.HOME_DIR / "project"),
        data_double_slash, data_double_slash + "/child",
        home_double_slash, home_double_slash + "/project", data_mixed_separators,
    ):
        with pytest.raises(ValueError):
            authorize_remote_workspace(raw)
    for raw in ("C:/repo", r"\\server\share\repo", "/tmp/project", "/tmp/project/../repo", ""):
        assert authorize_remote_workspace(raw) == raw


@pytest.mark.parametrize("label", FORBIDDEN)
def test_http_entries_reject_sensitive_workspace(hub, label, monkeypatch):
    raw = forbidden_path(label)
    client = hub["client"]
    response = client.post("/api/threads", json={"workspace_dir": raw})
    assert response.status_code == 403, response.text
    thread = hub["db"].create_thread(workspace_dir=str(hub["root"]))
    response = client.patch(f"/api/threads/{thread['id']}", json={"workspace_dir": raw})
    assert response.status_code == 403, response.text
    assert hub["db"].get_thread(thread["id"])["workspace_dir"] == str(hub["root"])

    # 复用历史目录的追问与编辑/重发：脏目录必须在启动前被拒绝。
    user = hub["db"].add_message(thread_id=thread["id"], role="user", content="历史消息")
    hub["db"].update_thread(thread["id"], workspace_dir=raw)
    monkeypatch.setattr(hub["runner"], "followup_question_for_thread",
                        lambda *args, **kwargs: {"id": "q", "message_id": user["id"], "questions": []})
    started_before = len(hub["runner"].started_calls)
    response = client.post(f"/api/threads/{thread['id']}/question-response", json={
        "question_id": "q", "action": "submit", "note": "继续"})
    assert response.status_code == 403, response.text
    for action in ("edit", "regenerate"):
        response = client.post(f"/api/threads/{thread['id']}/messages/{user['id']}/{action}",
                               json={"content": "重发"})
        assert response.status_code == 403, response.text
    assert len(hub["runner"].started_calls) == started_before
    assert any(msg["id"] == user["id"] for msg in hub["db"].list_messages(thread["id"]))


@pytest.mark.parametrize("label", FORBIDDEN)
def test_send_and_attachment_reject_sensitive_workspace(hub, label):
    raw = forbidden_path(label)
    client = hub["client"]
    thread = hub["db"].create_thread(workspace_dir=str(hub["root"]))
    for suffix in ("send", "send-with-files"):
        response = client.post(f"/api/threads/{thread['id']}/{suffix}", json={
            "text": "安全测试", "workspace_dir": raw,
            "attachments": [{"name": "x.txt", "data": "eA=="}],
        })
        assert response.status_code == 403, response.text
    response = client.post("/api/threads/new/send-with-files", json={
        "workspace_dir": raw, "attachments": [{"name": "x.txt", "data": "eA=="}],
    })
    assert response.status_code == 403, response.text


@pytest.mark.parametrize("label", FORBIDDEN)
def test_new_target_relay_and_pc_reject_sensitive_workspace(hub, label, monkeypatch):
    raw = forbidden_path(label)
    client, db = hub["client"], hub["db"]
    upstream = db.create_thread(workspace_dir=str(hub["root"]))
    before = len(db.list_threads())
    for url in ("/api/relays", f"/api/threads/{upstream['id']}/relays"):
        response = client.post(url, json={
            "create_target": True, "watch_thread_ids": [upstream["id"]],
            "prompt": "接力安全测试", "workspace_dir": raw,
        })
        assert response.status_code == 403, response.text
    assert len(db.list_threads()) == before

    pc_sid = _pc_source(hub)
    rpc_calls = []

    async def fake_rpc(**kwargs):
        rpc_calls.append(kwargs)
        return {"ok": True}

    monkeypatch.setattr(hub["pc_bridge"], "send_pc_turn", fake_rpc)
    started_before = len(hub["runner"].started_calls)
    response = client.post(f"/api/pc/sessions/{pc_sid}/handoff",
                           json={"text": "接力", "workspace_dir": raw})
    assert response.status_code == 403, response.text
    response = client.post(f"/api/pc/sessions/{pc_sid}/exec",
                           json={"text": "执行", "workspace_dir": raw})
    assert response.status_code == 403, response.text
    assert len(db.list_threads()) == before
    assert len(hub["runner"].started_calls) == started_before
    assert rpc_calls == []


def test_legal_workspace_allowed_at_all_http_entries(hub, monkeypatch):
    client, db = hub["client"], hub["db"]
    ws = hub["root"] / "legal-project"
    ws.mkdir()
    created = client.post("/api/threads", json={"workspace_dir": str(ws)})
    assert created.status_code == 200, created.text
    tid = created.json()["thread"]["id"]
    assert client.patch(f"/api/threads/{tid}", json={"workspace_dir": str(ws)}).status_code == 200
    sent = client.post(f"/api/threads/{tid}/send-with-files", json={
        "text": "合法附件", "workspace_dir": str(ws),
        "attachments": [{"name": "x.txt", "data": "eA=="}],
    })
    assert sent.status_code == 200, sent.text
    new_attachment = client.post("/api/threads/new/send-with-files", json={
        "attachments": [{"name": "new.txt", "data": "eA=="}],
    })
    assert new_attachment.status_code == 200, new_attachment.text
    assert db.get_thread(new_attachment.json()["thread_id"])["workspace_dir"]
    relay = client.post("/api/relays", json={
        "create_target": True, "watch_thread_ids": [tid], "prompt": "合法接力",
        "workspace_dir": str(ws),
    })
    assert relay.status_code == 200, relay.text
    assert relay.json()["target_thread"]["workspace_dir"] == str(ws.resolve())

    # 历史会话追问与编辑/重发复用合法目录时正常放行。
    user = db.add_message(thread_id=tid, role="user", content="合法历史消息")
    monkeypatch.setattr(hub["runner"], "followup_question_for_thread",
                        lambda *args, **kwargs: {"id": "legal-q", "message_id": user["id"], "questions": []})
    followup = client.post(f"/api/threads/{tid}/question-response", json={
        "question_id": "legal-q", "action": "submit", "note": "继续"})
    assert followup.status_code == 200, followup.text
    replay = client.post(f"/api/threads/{tid}/messages/{user['id']}/edit",
                         json={"content": "合法重发"})
    assert replay.status_code == 200, replay.text

    # PC 接力使用云端合法目录；真机执行使用独立远端路径授权。
    pc_sid = _pc_source(hub)
    handoff = client.post(f"/api/pc/sessions/{pc_sid}/handoff", json={
        "text": "云端继续", "workspace_dir": str(ws)})
    assert handoff.status_code == 200, handoff.text
    assert handoff.json()["thread"]["workspace_dir"] == str(ws.resolve())
    rpc_calls = []

    async def fake_rpc(**kwargs):
        rpc_calls.append(kwargs)
        return {"ok": True}

    monkeypatch.setattr(hub["pc_bridge"], "send_pc_turn", fake_rpc)
    executed = client.post(f"/api/pc/sessions/{pc_sid}/exec", json={
        "text": "真机执行", "workspace_dir": str(ws)})
    assert executed.status_code == 200, executed.text
    assert rpc_calls[0]["workspace_dir"] == str(ws.resolve())


class BlockingRunner:
    def __init__(self):
        self.entered = threading.Event()
        self.release = threading.Event()
        self.calls = []

    async def enqueue_turn(self, target_id, handoff, **kwargs):
        self.calls.append((target_id, handoff, kwargs))
        self.entered.set()
        await asyncio.to_thread(self.release.wait, 5)
        return {"ok": True}

    def broadcast_global(self, payload):
        pass


@pytest.mark.parametrize("blocked", (False, True))
def test_force_concurrent_triggers_enqueue_once(tmp_path, blocked):
    db = HubDatabase(tmp_path / "relay.db")
    try:
        target = db.create_thread(workspace_dir=str(tmp_path))
        upstream = db.create_thread(workspace_dir=str(tmp_path))
        relay = db.create_thread_relay(target["id"], [upstream["id"]], "立即触发")
        if blocked:
            db.record_relay_upstream_outcome(upstream["id"], "error")
        else:
            db.set_thread_run_state(upstream["id"], last_status="running")
        runner = BlockingRunner()
        services = [ThreadRelayService(db, runner, instance_id=f"slot-{i}") for i in range(2)]

        async def scenario():
            first = asyncio.create_task(services[0].trigger_relay_now(relay["id"]))
            assert await asyncio.to_thread(runner.entered.wait, 2)
            second = await services[1].trigger_relay_now(relay["id"])
            assert second == {"triggered": False, "reason": "lease_busy"}
            runner.release.set()
            return await first, second

        first, second = asyncio.run(scenario())
        assert first["triggered"] is True
        assert len(runner.calls) == 1
        assert db.get_thread_relay(relay["id"])["status"] == "triggered"
    finally:
        db.close()


def test_enqueue_success_state_failure_does_not_redispatch(tmp_path, monkeypatch, caplog):
    db = HubDatabase(tmp_path / "relay.db")
    try:
        target = db.create_thread(workspace_dir=str(tmp_path))
        upstream = db.create_thread(workspace_dir=str(tmp_path))
        relay = db.create_thread_relay(target["id"], [upstream["id"]], "写库失败防重发")
        runner = BlockingRunner()
        runner.release.set()
        service = ThreadRelayService(db, runner, instance_id="slot-state")
        original = db.update_thread_relay
        calls = 0

        def fail_triggered(relay_id, **fields):
            nonlocal calls
            if fields.get("status") == "triggered":
                calls += 1
                raise RuntimeError("simulated state write failure")
            return original(relay_id, **fields)

        monkeypatch.setattr(db, "update_thread_relay", fail_triggered)
        first = asyncio.run(service.trigger_relay_now(relay["id"]))
        assert first["triggered"] is True
        assert calls == 1
        assert "触发终态写库失败" in caplog.text
        assert db.get_thread_relay(relay["id"])["status"] == "failed"
        second = asyncio.run(service.trigger_relay_now(relay["id"]))
        assert second == {"triggered": False, "reason": "already_triggered"}
        assert len(runner.calls) == 1
    finally:
        db.close()
