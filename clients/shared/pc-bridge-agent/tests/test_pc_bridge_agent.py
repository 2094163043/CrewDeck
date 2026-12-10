import base64
import hashlib
import io
import json
import os
import struct
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import tailai_pc_agent as agent


class FrameTests(unittest.TestCase):
    def test_masked_text_roundtrip(self):
        payload = "你好，TailAI".encode("utf-8")
        frame = agent.encode_frame(payload)
        self.assertEqual(struct.unpack("!B", frame[:1])[0], 0x81)
        self.assertEqual(agent.decode_frame(io.BytesIO(frame)), (True, 1, payload))

    def test_extended_length_and_fragment_header(self):
        payload = b"x" * 300
        self.assertEqual(agent.decode_frame(io.BytesIO(agent.encode_frame(payload))), (True, 1, payload))
        frame = agent.encode_frame(b"a", fin=False)
        self.assertEqual(agent.decode_frame(io.BytesIO(frame)), (False, 1, b"a"))

    def test_reject_unmasked_frame(self):
        frame = b"\x81\x01a"
        with self.assertRaisesRegex(agent.AgentError, "客户端帧必须掩码编码"):
            agent.decode_frame(io.BytesIO(frame), require_mask=True)
        self.assertEqual(agent.decode_frame(io.BytesIO(frame), require_mask=False), (True, 1, b"a"))

    def test_rpc_allowlist(self):
        with tempfile.TemporaryDirectory() as root:
            Path(root, "alpha").mkdir()
            Path(root, ".hidden").mkdir()
            workspaces = agent.list_workspaces(root)
            self.assertEqual([item["name"] for item in workspaces], ["alpha"])
            config = {"workspace_root": root}
            self.assertEqual(agent.rpc_result("heartbeat", {}, config, workspaces)["ok"], True)
            self.assertEqual(len(agent.rpc_result("list_workspaces", {}, config, workspaces)["items"]), 1)
            with self.assertRaises(agent.AgentError):
                agent.rpc_result("execute_shell", {}, config, workspaces)


class AgentProtocolTests(unittest.TestCase):
    def make_agent(self, config=None):
        values = {"server_url": "http://127.0.0.1:1", "workspace_root": "/tmp"}
        values.update(config or {})
        return agent.PcAgent(values)

    def test_default_host_id_is_stable(self):
        with patch.object(agent.socket, "gethostname", return_value="My PC/测试"):
            first = self.make_agent()
            second = self.make_agent()
        self.assertEqual(first.host_id, "pc-My-PC")
        self.assertEqual(first.host_id, second.host_id)
        self.assertEqual(first.host_id, first.agent_id)
        self.assertRegex(first.host_id, r"^pc-[A-Za-z0-9._-]+$")

    def test_default_host_id_falls_back_when_hostname_is_empty(self):
        with patch.object(agent.socket, "gethostname", return_value=""):
            self.assertEqual(self.make_agent().host_id, "pc-local")

    def test_explicit_host_id_takes_precedence(self):
        configured = self.make_agent({"host_id": "host-explicit", "agent_id": "agent-legacy"})
        legacy = self.make_agent({"agent_id": "agent-legacy"})
        self.assertEqual(configured.host_id, "host-explicit")
        self.assertEqual(configured.agent_id, "host-explicit")
        self.assertEqual(legacy.host_id, "agent-legacy")

    def test_payload_protocol_fields_and_legacy_fields(self):
        pc_agent = self.make_agent()
        payload = pc_agent.base_payload()
        for key in ("host_id", "host_label", "mode", "capabilities", "agent_id", "name",
                    "version", "platform", "arch", "time", "workspaces", "sessions", "mode_b_expires_at"):
            self.assertIn(key, payload)
        self.assertEqual(payload["host_id"], pc_agent.host_id)
        self.assertEqual(payload["host_label"], pc_agent.name)
        self.assertEqual(payload["mode"], "A")
        self.assertEqual(payload["mode_b_expires_at"], 0.0)
        self.assertEqual(payload["sessions"], [])
        self.assertEqual(payload["version"], "1.0.0")
        self.assertEqual(agent.USER_AGENT, "TailAI-PC-Agent/1.0.0")
        self.assertIsInstance(payload["capabilities"], dict)
        self.assertEqual(payload["capabilities"]["version"], "1.0.0")
        self.assertTrue(payload["capabilities"]["heartbeat"])
        self.assertFalse(payload["capabilities"]["mode_b"])

    def test_rpc_replies(self):
        pc_agent = self.make_agent()
        with patch.object(pc_agent, "sync_workspaces") as sync:
            reply = pc_agent.handle_message(json.dumps({"type": "rpc_sync_now", "req_id": "sync-1"}))
            sync.assert_called_once_with()
        self.assertEqual(reply, {"type": "rpc_reply", "req_id": "sync-1", "ok": True,
                                  "synced": 0, "workspaces": pc_agent.workspaces})
        self.assertEqual(pc_agent.handle_message(json.dumps({"type": "rpc_lock_a", "req_id": "lock-1"})),
                         {"type": "rpc_reply", "req_id": "lock-1", "ok": True, "mode": "A"})
        for message_type in ("rpc_unlock_b", "rpc_exec_turn", "rpc_stop_turn"):
            reply = pc_agent.handle_message(json.dumps({"type": message_type, "req_id": "denied-1"}))
            self.assertEqual(reply["type"], "rpc_reply")
            self.assertEqual(reply["req_id"], "denied-1")
            self.assertFalse(reply["ok"])
            self.assertEqual(reply["error"], "桌面内置轻量桥接仅支持模式 A 在线同步，不支持远程命令执行")

    def test_cli_overrides_and_minimum_heartbeat_interval(self):
        output = io.StringIO()
        with patch.object(sys, "stdout", output):
            result = agent.main([
                "--server", "http://127.0.0.1:1", "--token", "test-token",
                "--host-id", "cli-host", "--heartbeat-interval", "1", "--check-config",
            ])
        self.assertEqual(result, 0)
        config = json.loads(output.getvalue())
        self.assertEqual(config["agent_id"], "cli-host")
        pc_agent = self.make_agent({"heartbeat_interval": 1})
        self.assertEqual(pc_agent.heartbeat_interval, 5)


class IntegrationTests(unittest.TestCase):
    @staticmethod
    def encode_server_frame(value):
        """按 RFC 6455 生成服务端下行无掩码帧。"""
        payload = value.encode("utf-8")
        length = len(payload)
        if length < 126:
            header = struct.pack("!BB", 0x81, length)
        elif length < 65536:
            header = struct.pack("!BBH", 0x81, 126, length)
        else:
            header = struct.pack("!BBQ", 0x81, 127, length)
        return header + payload

    def setUp(self):
        self.requests = []
        self.ws_messages = []
        self.messages_ready = threading.Event()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                owner.requests.append((self.path, self.headers.get("x-tailai-pc-token"), json.loads(body)))
                payload = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self):
                if self.path.endswith("/ws/pc-agent"):
                    key = self.headers["Sec-WebSocket-Key"]
                    accept = base64.b64encode(hashlib.sha1((key + agent.WS_GUID).encode()).digest()).decode()
                    owner.requests.append((self.path, self.headers.get("x-tailai-pc-token"), None))
                    self.send_response(101)
                    self.send_header("Upgrade", "websocket")
                    self.send_header("Connection", "Upgrade")
                    self.send_header("Sec-WebSocket-Accept", accept)
                    self.end_headers()
                    messages = [
                        {"type": "hello_ack"},
                        {"type": "rpc_sync_now", "req_id": "sync-1"},
                        {"type": "rpc_unlock_b", "req_id": "unlock-1"},
                        {"type": "rpc", "id": "rpc-1", "method": "heartbeat"},
                    ]
                    for message in messages:
                        self.wfile.write(owner.encode_server_frame(json.dumps(message)))
                        self.wfile.flush()
                        owner.ws_messages.append(agent.decode_frame(self.rfile, require_mask=True))
                    owner.messages_ready.set()
                    return
                self.send_error(404)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def test_heartbeat_and_sync_use_private_header(self):
        client = agent.HubClient("http://127.0.0.1:%d" % self.server.server_port, "test-token")
        client.heartbeat({"agent_id": "test"})
        client.sync({"workspaces": []})
        self.assertEqual([item[0] for item in self.requests], ["/api/pc/agent/heartbeat", "/api/pc/agent/sync"])
        self.assertTrue(all(item[1] == "test-token" for item in self.requests))

    def test_heartbeat_and_sync_protocol_fields(self):
        client = agent.HubClient("http://127.0.0.1:%d" % self.server.server_port, "test-token")
        pc_agent = agent.PcAgent({"server_url": "http://127.0.0.1:%d" % self.server.server_port,
                                  "token": "test-token", "host_id": "test-host", "name": "测试电脑"})
        payload = pc_agent.base_payload()
        client.heartbeat(payload)
        client.sync(payload)
        for _, _, sent in self.requests:
            self.assertEqual(sent["host_id"], "test-host")
            self.assertEqual(sent["host_label"], "测试电脑")
            self.assertIsInstance(sent["capabilities"], dict)

    def test_websocket_hello_and_rpc(self):
        url = "http://127.0.0.1:%d" % self.server.server_port
        ws = agent.WebSocketClient(url, "test-token").connect()
        try:
            self.assertEqual(json.loads(ws.receive_text())["type"], "hello_ack")
            pc_agent = agent.PcAgent({"server_url": url, "token": "test-token", "host_id": "test-host", "name": "测试电脑"})
            ws.send_json({"type": "hello", **pc_agent.base_payload(), "agent": pc_agent.base_payload()})
            for _ in range(3):
                raw = ws.receive_text()
                reply = pc_agent.handle_message(raw)
                ws.send_json(reply)
            self.assertTrue(self.messages_ready.wait(timeout=2), "服务端未在超时前接收 RPC 回复")
        finally:
            ws.close()
        replies = [json.loads(frame[2]) for frame in self.ws_messages]
        self.assertEqual([reply["type"] for reply in replies],
                         ["hello", "rpc_reply", "rpc_reply", "rpc_result"])
        self.assertEqual(replies[0]["host_id"], "test-host")
        self.assertEqual(replies[0]["host_label"], "测试电脑")
        self.assertIsInstance(replies[0]["capabilities"], dict)
        self.assertEqual(replies[0]["agent"]["host_id"], "test-host")
        self.assertEqual(replies[0]["agent"]["host_label"], "测试电脑")
        self.assertEqual(replies[1]["req_id"], "sync-1")
        self.assertTrue(replies[1]["ok"])
        self.assertEqual(replies[2]["req_id"], "unlock-1")
        self.assertFalse(replies[2]["ok"])
        self.assertEqual(replies[3]["id"], "rpc-1")
        self.assertTrue(replies[3]["ok"])
        self.assertEqual(len(self.ws_messages), 4)

    def test_url_validation(self):
        self.assertEqual(agent.normalize_server_url("https://example.com/"), "https://example.com")
        with self.assertRaises(agent.AgentError):
            agent.normalize_server_url("https://user:pass@example.com")


if __name__ == "__main__":
    unittest.main()
