import asyncio
import json
import time
from pathlib import Path

from starlette.testclient import TestClient

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager
from modules.workbuddy_checkin import WorkBuddyCheckinManager


class _FakeRunner(ThreadRunManager):
    """记录 start_turn 参数并写入占位助手消息，避免测试拉起真实外部 CLI。"""

    def __init__(self, db: HubDatabase, exit_router: LocalExitProxyRouter):
        super().__init__(db=db, exit_router=exit_router)
        self.started_calls: list[dict] = []

    async def start_turn(
        self,
        thread_id: str,
        user_text: str,
        engine: str,
        model: str = "",
        effort: str = "",
        exit_choice: str = "auto",
        permission_mode: str = "auto",
        workspace_dir: str | None = None,
        attachments: list | None = None,
        reuse_user: dict | None = None,
        **kwargs,
    ):
        self.started_calls.append(
            {
                "thread_id": thread_id,
                "user_text": user_text,
                "engine": engine,
                "model": model,
                "reuse_user": dict(reuse_user) if reuse_user else None,
                "workspace_dir": workspace_dir,
            }
        )
        user_msg = reuse_user or self.db.add_message(
            thread_id=thread_id,
            role="user",
            content=user_text,
            engine=engine,
            model=model,
            effort=effort,
            exit_id=exit_choice,
            status="done",
        )
        asst_msg = self.db.add_message(
            thread_id=thread_id,
            role="assistant",
            content="",
            engine=engine,
            model=model,
            effort=effort,
            exit_id=exit_choice,
            status="streaming",
        )
        return {"ok": True, "user_message": user_msg, "assistant_message": asst_msg}


def _build_env(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("HUB_APP_ROOT", str(tmp_path))
    db = HubDatabase(tmp_path / "handoff_test.db")
    exit_r = LocalExitProxyRouter(port=0)
    runner = _FakeRunner(db=db, exit_router=exit_r)
    wb_mgr = WorkBuddyCheckinManager(db=db, exit_router=exit_r)
    pc_mgr = PCBridgeManager(db=db, runner=runner)
    app = build_api_app(db, exit_r, runner, wb_checkin=wb_mgr, pc_bridge=pc_mgr)
    client = TestClient(app, client=("127.0.0.1", 50000))
    return db, runner, pc_mgr, client


def test_immediate_handoff_idle_and_pending_user_and_tool_in_progress(tmp_path: Path, monkeypatch):
    db, runner, pc_mgr, client = _build_env(tmp_path, monkeypatch)
    hdr = {"X-Real-IP": "100." + "125.125.108"}

    # 1. 已完成对话：一键接力只导入，不重复开跑
    pc_mgr.upsert_synced_sessions(
        "pc1",
        "Windows 本机",
        "100." + "125.125.108",
        [
            {
                "engine": "agy",
                "native_session_id": "idle-1",
                "title": "已完成会话",
                "workspace_dir": "C:/repo",
                "messages": [
                    {"role": "user", "content": "介绍一下架构"},
                    {"role": "assistant", "engine": "agy", "content": "这是完整答复。"},
                ],
            },
            # 2. 末尾是未回复的用户消息（模拟截图场景）
            {
                "engine": "agy",
                "native_session_id": "pending-user-1",
                "title": "待回复会话",
                "workspace_dir": "C:/repo",
                "messages": [
                    {"role": "user", "content": "请给方案"},
                    {"role": "assistant", "engine": "agy", "content": "建议方向 1/2/3"},
                    {"role": "user", "content": "这几个全部做一下"},
                ],
            },
            # 3. 本机 AGY 正在跑工具但尚未输出正文
            {
                "engine": "agy",
                "native_session_id": "tool-running-1",
                "title": "工具进行中会话",
                "workspace_dir": "C:/repo",
                "messages": [
                    {"role": "user", "content": "帮我全量落地"},
                    {"role": "assistant", "engine": "agy", "content": "先检查环境。"},
                    {
                        "role": "assistant",
                        "engine": "agy",
                        "content": "",
                        "thinking": "正在执行扫描",
                        "tool_events": [{"name": "run_command", "title": "扫描目录"}],
                        "status": "done",
                    },
                ],
            },
        ],
    )

    # 场景 1 验证
    r1 = client.post(
        "/api/pc/sessions/pc:pc1:agy:idle-1/handoff",
        headers=hdr,
        json={"text": "", "resume_pending": True, "takeover_running": True, "engine": "agy"},
    )
    assert r1.status_code == 200
    d1 = r1.json()
    assert d1["handoff_action"] == "imported"
    assert d1["handoff_handled_takeover"] is True
    assert d1["started"] is None
    assert len(d1["messages"]) == 2
    assert len(runner.started_calls) == 0

    # 场景 2 验证：复用末条 user 消息，不产生重复用户气泡
    r2 = client.post(
        "/api/pc/sessions/pc:pc1:agy:pending-user-1/handoff",
        headers=hdr,
        json={"text": "", "resume_pending": True, "takeover_running": True, "engine": "codex"},
    )
    assert r2.status_code == 200
    d2 = r2.json()
    assert d2["handoff_action"] == "resumed_pending"
    assert d2["started"] is not None
    assert len(runner.started_calls) == 1
    call2 = runner.started_calls[0]
    assert call2["user_text"] == "这几个全部做一下"
    assert call2["reuse_user"] is not None
    assert call2["reuse_user"]["content"] == "这几个全部做一下"
    user_msgs_2 = [m for m in d2["messages"] if m["role"] == "user"]
    assert [m["content"] for m in user_msgs_2] == ["请给方案", "这几个全部做一下"]
    assert d2["messages"][-1]["role"] == "assistant" and d2["messages"][-1]["status"] == "streaming"

    # 场景 3 验证：保留工具进展并自动续跑
    r3 = client.post(
        "/api/pc/sessions/pc:pc1:agy:tool-running-1/handoff",
        headers=hdr,
        json={"text": "", "resume_pending": True, "takeover_running": True, "engine": "agy"},
    )
    assert r3.status_code == 200
    d3 = r3.json()
    assert d3["handoff_action"] == "resumed_pending"
    assert d3["started"] is not None
    assert len(runner.started_calls) == 2
    call3 = runner.started_calls[1]
    assert call3["reuse_user"] is None
    assert "转至云端接力" in call3["user_text"]
    assert any(m.get("tool_events") for m in d3["messages"] if m["role"] == "assistant")


def test_takeover_running_mode_b_empty_and_partial_and_unconfirmed_stop(tmp_path: Path):
    async def scenario():
        db = HubDatabase(tmp_path / "mode_b_handoff.db")
        exit_r = LocalExitProxyRouter(port=0)
        runner = _FakeRunner(db=db, exit_router=exit_r)
        bridge = PCBridgeManager(db=db, runner=runner)

        bridge.upsert_synced_sessions(
            "pc",
            "电脑",
            "100." + "125.125.108",
            [
                {"engine": "codex", "native_session_id": "run-empty", "title": "运行中空输出", "messages": []},
                {"engine": "codex", "native_session_id": "run-partial", "title": "运行中已有进展", "messages": []},
                {"engine": "codex", "native_session_id": "run-timeout", "title": "停止超时兜底", "messages": []},
            ],
        )

        incoming: asyncio.Queue = asyncio.Queue()
        outgoing: asyncio.Queue = asyncio.Queue()
        stop_reply_mode = {"mode": "ok"}

        class Agent:
            async def accept(self):
                pass

            async def receive_text(self):
                return json.dumps(await incoming.get())

            async def send_json(self, msg):
                await outgoing.put(msg)
                if "req_id" in msg:
                    if msg.get("type") == "rpc_stop_turn":
                        if stop_reply_mode["mode"] == "ok":
                            incoming.put_nowait({"type": "rpc_reply", "req_id": msg["req_id"], "ok": True})
                        elif stop_reply_mode["mode"] == "fail":
                            incoming.put_nowait({"type": "rpc_reply", "req_id": msg["req_id"], "ok": False})
                    else:
                        incoming.put_nowait({"type": "rpc_reply", "req_id": msg["req_id"], "ok": True})

        task = asyncio.create_task(bridge.handle_agent_ws(Agent(), "100." + "125.125.108"))
        try:
            async with asyncio.timeout(6):
                incoming.put_nowait({"type": "hello", "host_id": "pc", "mode": "B", "mode_b_expires_at": time.time() + 120})
                assert (await outgoing.get())["type"] == "hello_ack"

                # 4a: 运行中但未输出任何内容 + 存在本地排队项
                sid_empty = "pc:pc:codex:run-empty"
                sub_q = bridge.subscribe_session(sid_empty)
                await bridge.send_pc_turn(sid_empty, "start", user_text="修复构建脚本")
                exec_msg = await outgoing.get()
                assert exec_msg["type"] == "rpc_exec_turn"
                await bridge.send_pc_turn(sid_empty, "queue", user_text="后续再补文档")
                assert bridge.queue_state(sid_empty)["active_turn_id"]

                tk_empty = await bridge.takeover_running_session(sid_empty, timeout=1.0)
                stop_rpc = await outgoing.get()
                assert stop_rpc["type"] == "rpc_stop_turn"
                assert tk_empty["was_running"] is True
                assert tk_empty["pc_stopped"] is True
                assert tk_empty["stop_warning"] == ""
                assert sid_empty not in bridge._active_runs
                assert bridge.queue_state(sid_empty)["queue_paused"] is True
                # 验证接管广播的 turn_done 带 status=cancelled，避免误报异常弹窗
                broadcasts = []
                while not sub_q.empty():
                    ev = sub_q.get_nowait()
                    broadcasts.append(json.loads(ev.text) if hasattr(ev, "text") else ev)
                bridge.unsubscribe_session(sid_empty, sub_q)
                assert any(b.get("type") == "turn_done" and b.get("status") == "cancelled" for b in broadcasts)

                ho_empty = await bridge.handoff_to_cloud_thread(
                    sid_empty, resume_pending=True, takeover_info=tk_empty
                )
                assert ho_empty["handoff_action"] == "took_over_running"
                assert ho_empty["started"] is not None
                # 应剥离本机空占位助手气泡，直接复用 user("修复构建脚本")
                assert runner.started_calls[-1]["reuse_user"] is not None
                assert runner.started_calls[-1]["user_text"] == "修复构建脚本"
                assert [m["role"] for m in ho_empty["messages"]] == ["user", "assistant"]

                # 4b: 运行中且内存缓冲已有部分正文与工具调用（尚未落盘）
                sid_partial = "pc:pc:codex:run-partial"
                await bridge.send_pc_turn(sid_partial, "start", user_text="重构整个接口")
                exec_partial = await outgoing.get()
                incoming.put_nowait(
                    {
                        "type": "pc_turn_update",
                        "session_id": sid_partial,
                        "run_id": exec_partial["run_id"],
                        "content": "我已完成第一步路由拆分。",
                        "thinking": "正在继续第二步",
                        "tool_events": [{"name": "edit_file", "title": "修改路由"}],
                    }
                )
                await asyncio.sleep(0.05)

                tk_partial = await bridge.takeover_running_session(sid_partial, timeout=1.0)
                assert (await outgoing.get())["type"] == "rpc_stop_turn"
                assert tk_partial["was_running"] is True and tk_partial["pc_stopped"] is True

                ho_partial = await bridge.handoff_to_cloud_thread(
                    sid_partial, resume_pending=True, takeover_info=tk_partial
                )
                assert ho_partial["handoff_action"] == "took_over_running"
                assert ho_partial["started"] is not None
                imported_asst = [
                    m for m in ho_partial["messages"] if m["role"] == "assistant" and m.get("exit_id") == "pc_imported"
                ]
                assert len(imported_asst) == 1
                assert imported_asst[0]["content"] == "我已完成第一步路由拆分。"
                assert imported_asst[0]["status"] == "cancelled"
                assert imported_asst[0]["tool_events"] == [{"name": "edit_file", "title": "修改路由"}]
                assert runner.started_calls[-1]["reuse_user"] is None
                assert "转至云端接力" in runner.started_calls[-1]["user_text"]

                # 4c: 本机停止 RPC 失败时，绝不阻塞转云端且返回警告提示
                sid_timeout = "pc:pc:codex:run-timeout"
                await bridge.send_pc_turn(sid_timeout, "start", user_text="后台长耗时任务")
                await outgoing.get()
                stop_reply_mode["mode"] = "fail"
                tk_fail = await bridge.takeover_running_session(sid_timeout, timeout=0.5)
                assert (await outgoing.get())["type"] == "rpc_stop_turn"
                assert tk_fail["was_running"] is True
                assert tk_fail["pc_stopped"] is False
                assert "未确认停止" in tk_fail["stop_warning"]
                assert sid_timeout not in bridge._active_runs

                ho_fail = await bridge.handoff_to_cloud_thread(
                    sid_timeout, resume_pending=True, takeover_info=tk_fail
                )
                assert ho_fail["handoff_action"] == "took_over_running"
                assert ho_fail["pc_stopped"] is False
                assert "未确认停止" in ho_fail["stop_warning"]
                assert ho_fail["started"] is not None
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(scenario())
