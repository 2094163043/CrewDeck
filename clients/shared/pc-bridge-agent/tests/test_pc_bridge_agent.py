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
    def setUp(self):
        # 隔离真实用户主目录，避免验收环境存在本机会话时污染协议断言。
        self._isolated_home = tempfile.TemporaryDirectory()
        self.addCleanup(self._isolated_home.cleanup)

    def make_agent(self, config=None):
        values = {
            "server_url": "http://127.0.0.1:1",
            "workspace_root": "/tmp",
            "session_home": self._isolated_home.name,
        }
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
        self.assertEqual(agent.USER_AGENT, "CrewDeck-PC-Agent/1.0.0")
        self.assertIsInstance(payload["capabilities"], dict)
        self.assertEqual(payload["capabilities"]["version"], "1.0.0")
        self.assertTrue(payload["capabilities"]["heartbeat"])
        self.assertTrue(payload["capabilities"]["read_local_file"])
        self.assertEqual(payload["capabilities"]["max_read_file_bytes"], 20971520)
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
        self._isolated_home = tempfile.TemporaryDirectory()
        self.addCleanup(self._isolated_home.cleanup)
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
                                  "token": "test-token", "host_id": "test-host", "name": "测试电脑",
                                  "session_home": self._isolated_home.name})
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
            pc_agent = agent.PcAgent({"server_url": url, "token": "test-token", "host_id": "test-host",
                                      "name": "测试电脑", "session_home": self._isolated_home.name})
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


def _write_jsonl_file(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, 'w', encoding='utf-8') as handle:
        for row in rows:
            handle.write(json.dumps(row, ensure_ascii=False) + '\n')


class LocalSessionScannerTests(unittest.TestCase):
    def test_agy_scanner_artifacts_and_reference_redaction(self):
        with tempfile.TemporaryDirectory() as root, \
                tempfile.TemporaryDirectory() as workspace, \
                tempfile.TemporaryDirectory() as outside:
            base = Path(root)
            ws = Path(workspace)
            out = Path(outside)
            brain = base / '.gemini' / 'antigravity-cli' / 'brain'
            sid = 'agy_safe-01'
            session_dir = brain / sid
            transcript = session_dir / '.system_generated' / 'logs' / 'transcript.jsonl'
            secret_file = ws / 'secret.txt'
            secret_file.write_text('TOP_SECRET_MARKER', encoding='utf-8')
            external_file = out / 'external-note.pdf'
            external_file.write_text('outside', encoding='utf-8')
            rows = [
                {'type': 'SYSTEM_MESSAGE', 'workspace_dir': str(ws)},
                {
                    'type': 'USER_INPUT',
                    'content': f'请核对 {ws}/docs/a.pdf、{ws}/notes/b.doc 和 {out}/external-note.pdf',
                    'created_at': 100,
                },
                {
                    'type': 'PLANNER_RESPONSE',
                    'content': '已查看',
                    'created_at': 101,
                    'model': 'gemini-x',
                    'tool_calls': [{
                        'name': 'read_file',
                        'args': {'file_path': f'{ws}/src/code.py', 'toolSummary': '读取源码'},
                    }],
                },
            ]
            _write_jsonl_file(transcript, rows)
            (session_dir / 'plan.md').write_text('# 计划\n', encoding='utf-8')
            (session_dir / 'handbook.md').write_text('# 手册\n', encoding='utf-8')
            (session_dir / 'big.md').write_bytes(b'a' * 131073)
            (session_dir / 'fake.md').write_bytes(b'abc\x00def')
            (session_dir / 'scratch').mkdir()
            (session_dir / 'scratch' / 'ignored.md').write_text('scratch', encoding='utf-8')
            (session_dir / '.system_generated' / 'ignored.md').write_text('sys', encoding='utf-8')
            link = session_dir / 'link.md'
            try:
                link.symlink_to(secret_file)
            except OSError:
                pass
            # 非法会话编号目录必须被完整跳过。
            bad_dir = brain / 'bad.id'
            _write_jsonl_file(bad_dir / '.system_generated' / 'logs' / 'transcript.jsonl', [
                {'type': 'USER_INPUT', 'content': '非法编号会话'},
            ])

            reads = []
            original = agent._read_regular_bytes

            def tracked(path, max_bytes):
                reads.append(str(path))
                return original(path, max_bytes)

            with patch.object(agent, '_read_regular_bytes', side_effect=tracked):
                sessions = agent.LocalSessionScanner(home=base).scan()

            by_id = {item['native_session_id']: item for item in sessions}
            self.assertEqual(set(by_id), {sid})
            session = by_id[sid]
            self.assertEqual(session['engine'], 'agy')
            self.assertEqual(session['workspace_dir'], str(ws))
            self.assertEqual([m['role'] for m in session['messages']], ['user', 'assistant'])
            self.assertEqual(session['messages'][1]['tool_events'][0]['title'], '读取源码')
            self.assertEqual([item['name'] for item in session['artifacts']], ['handbook.md', 'plan.md'])
            self.assertEqual(session['artifacts_omitted'], 2)
            self.assertEqual(session['artifact_count'], 2)
            self.assertEqual([item['name'] for item in session['artifacts_meta']], ['handbook.md', 'plan.md'])
            # 所有产物读取均落在会话顶层 brain/<sid>/ 内，未触碰工作区原文件与软链接目标。
            self.assertTrue(reads)
            self.assertTrue(all(str(session_dir) in path for path in reads))
            self.assertFalse(any(str(secret_file) in path for path in reads))
            self.assertFalse(any(str(ws) in path for path in reads))
            serialized = json.dumps(session, ensure_ascii=False)
            self.assertNotIn('TOP_SECRET_MARKER', serialized)
            refs = {item['path']: item for item in session['referenced_files']}
            self.assertEqual(set(refs), {'docs/a.pdf', 'notes/b.doc', 'src/code.py', 'external-note.pdf'})
            self.assertEqual(refs['docs/a.pdf']['reason'], 'text')
            self.assertEqual(refs['docs/a.pdf']['kind'], 'pdf')
            self.assertEqual(refs['src/code.py']['reason'], 'tool')
            refs_json = json.dumps(session['referenced_files'], ensure_ascii=False)
            self.assertNotIn(str(ws), refs_json)
            self.assertNotIn(str(out), refs_json)

    def test_agy_artifact_budget_is_cumulative_and_exact_limit_allowed(self):
        with tempfile.TemporaryDirectory() as root:
            base = Path(root)
            brain = base / '.gemini' / 'antigravity-cli' / 'brain'
            budget_dir = brain / 'agy-budget'
            _write_jsonl_file(budget_dir / '.system_generated' / 'logs' / 'transcript.jsonl', [
                {'type': 'USER_INPUT', 'content': '检查产物'},
            ])
            (budget_dir / 'a.md').write_bytes(b'a' * 100000)
            (budget_dir / 'b.md').write_bytes(b'b' * 40000)
            exact_dir = brain / 'agy-exact'
            _write_jsonl_file(exact_dir / '.system_generated' / 'logs' / 'transcript.jsonl', [
                {'type': 'USER_INPUT', 'content': '边界文件'},
            ])
            (exact_dir / 'exact.md').write_bytes(b'x' * 131072)

            by_id = {item['native_session_id']: item
                     for item in agent.LocalSessionScanner(home=base).scan()}
            budget = by_id['agy-budget']
            self.assertEqual([item['name'] for item in budget['artifacts']], ['a.md'])
            self.assertEqual(budget['artifacts_omitted'], 1)
            self.assertEqual(budget['artifacts'][0]['bytes'], 100000)
            exact = by_id['agy-exact']
            self.assertEqual([item['name'] for item in exact['artifacts']], ['exact.md'])
            self.assertEqual(exact['artifacts'][0]['bytes'], 131072)
            self.assertEqual(exact['artifacts_omitted'], 0)

    def test_codex_and_claude_jsonl_scan(self):
        with tempfile.TemporaryDirectory() as root, \
                tempfile.TemporaryDirectory() as workspace, \
                tempfile.TemporaryDirectory() as outside:
            base = Path(root)
            ws = Path(workspace)
            out = Path(outside)
            codex_path = (base / '.codex' / 'sessions' / '2026' / '12' / '15'
                          / 'rollout-2026-12-15T00-00-00-codex-sid.jsonl')
            _write_jsonl_file(codex_path, [
                {'type': 'session_meta', 'payload': {
                    'id': 'codex-sid-1', 'cwd': str(ws), 'model': 'gpt-x'}},
                {'type': 'turn_context', 'payload': {'cwd': str(ws), 'model': 'gpt-x'}},
                {'type': 'event_msg', 'payload': {
                    'type': 'user_message', 'message': f'查看 {ws}/docs/spec.md'}},
                {'type': 'response_item', 'payload': {
                    'type': 'function_call', 'name': 'read_file',
                    'arguments': json.dumps({'path': f'{ws}/src/main.py'})}},
                {'type': 'event_msg', 'payload': {'type': 'agent_message', 'message': '已完成检查'}},
            ])
            claude_path = base / '.claude' / 'projects' / 'demo' / 'claude-sid-1.jsonl'
            _write_jsonl_file(claude_path, [
                {
                    'type': 'user', 'cwd': str(ws), 'sessionId': 'claude-sid-1',
                    'message': {'role': 'user', 'content': [
                        {'type': 'text', 'text': f'检查 {out}/outside.txt 与 {ws}/README.md'},
                    ]},
                },
                {
                    'type': 'user', 'cwd': str(ws), 'sessionId': 'claude-sid-1',
                    'message': {'role': 'user', 'content': [{'type': 'tool_result', 'content': '忽略'}]},
                },
                {
                    'type': 'assistant', 'cwd': str(ws), 'sessionId': 'claude-sid-1',
                    'message': {
                        'role': 'assistant', 'model': 'claude-x',
                        'content': [
                            {'type': 'text', 'text': '好的'},
                            {'type': 'tool_use', 'name': 'Read',
                             'input': {'file_path': f'{ws}/notes/todo.txt'}},
                        ],
                    },
                },
            ])

            by_engine = {item['engine']: item
                         for item in agent.LocalSessionScanner(home=base).scan()}
            self.assertEqual(set(by_engine), {'codex', 'claude'})

            codex = by_engine['codex']
            self.assertEqual(codex['native_session_id'], 'codex-sid-1')
            self.assertEqual(codex['workspace_dir'], str(ws))
            self.assertEqual(codex['messages'][0]['role'], 'user')
            self.assertIn('docs/spec.md', codex['messages'][0]['content'])
            tool_msgs = [m for m in codex['messages'] if m.get('tool_events')]
            self.assertEqual(tool_msgs[0]['tool_events'][0]['name'], 'read_file')
            codex_refs = {item['path'] for item in codex['referenced_files']}
            self.assertEqual(codex_refs, {'docs/spec.md', 'src/main.py'})

            claude = by_engine['claude']
            self.assertEqual(claude['native_session_id'], 'claude-sid-1')
            self.assertEqual([m['role'] for m in claude['messages']], ['user', 'assistant'])
            self.assertEqual(claude['messages'][1]['tool_events'][0]['name'], 'Read')
            claude_refs = {item['path'] for item in claude['referenced_files']}
            self.assertEqual(claude_refs, {'outside.txt', 'README.md', 'notes/todo.txt'})
            refs_json = json.dumps(claude['referenced_files'], ensure_ascii=False)
            self.assertNotIn(str(ws), refs_json)
            self.assertNotIn(str(out), refs_json)

    def test_agent_sync_payload_contains_scanned_sessions(self):
        with tempfile.TemporaryDirectory() as root:
            base = Path(root)
            workspace = base / 'alpha'
            workspace.mkdir()
            session_dir = base / '.gemini' / 'antigravity-cli' / 'brain' / 'sess-agent'
            _write_jsonl_file(session_dir / '.system_generated' / 'logs' / 'transcript.jsonl', [
                {'type': 'USER_INPUT', 'content': '你好'},
            ])
            (session_dir / 'plan.md').write_text('计划', encoding='utf-8')
            pc_agent = agent.PcAgent({
                'server_url': 'http://127.0.0.1:1',
                'workspace_root': root,
                'host_id': 'host-scan',
                'session_home': base,
            })
            payload = pc_agent.base_payload()
            self.assertEqual([s['native_session_id'] for s in payload['sessions']], ['sess-agent'])
            self.assertEqual(payload['sessions'][0]['artifact_count'], 1)
            self.assertEqual(payload['sessions'][0]['artifacts_meta'][0]['name'], 'plan.md')
            self.assertIn('referenced_files', payload['sessions'][0])

            synced = []
            with patch.object(pc_agent.client, 'sync', side_effect=lambda data: synced.append(data)):
                reply = pc_agent.handle_message(json.dumps({
                    'type': 'rpc_sync_now', 'req_id': 'sync-scan',
                }))
            self.assertTrue(reply['ok'])
            self.assertEqual(set(reply), {'type', 'req_id', 'ok', 'synced', 'workspaces'})
            self.assertEqual(len(synced), 1)
            self.assertEqual(synced[0]['sessions'][0]['native_session_id'], 'sess-agent')
            self.assertEqual(synced[0]['sessions'][0]['artifacts_omitted'], 0)


class FileRpcTests(unittest.TestCase):
    def setUp(self):
        self._root_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._root_dir.cleanup)
        self._outside_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._outside_dir.cleanup)
        self.root = Path(self._root_dir.name)
        self.outside = Path(self._outside_dir.name)
        self.ws = self.root / "ws"
        self.ws.mkdir()
        self.config = {"workspace_root": str(self.root)}

    def make_agent(self):
        return agent.PcAgent({
            "server_url": "http://127.0.0.1:1",
            "workspace_root": str(self.root),
            "host_id": "host-file",
            "session_home": str(self.root / "empty-home"),
        })

    def test_list_files_single_layer_order_and_filters(self):
        (self.ws / "beta").mkdir()
        (self.ws / "alpha").mkdir()
        (self.ws / ".git").mkdir()
        (self.ws / "node_modules").mkdir()
        (self.ws / "__pycache__").mkdir()
        (self.ws / ".venv").mkdir()
        (self.ws / ".tailai_uploads").mkdir()
        (self.ws / "b.txt").write_text("b", encoding="utf-8")
        (self.ws / "a.txt").write_text("aa", encoding="utf-8")
        (self.ws / ".env").write_text("SECRET=1", encoding="utf-8")
        (self.ws / "id_rsa").write_text("key", encoding="utf-8")
        secret = self.outside / "secret.txt"
        secret.write_text("secret", encoding="utf-8")
        link = self.ws / "link.txt"
        try:
            link.symlink_to(secret)
        except OSError:
            pass
        (self.ws / "alpha" / "nested.md").write_text("nested", encoding="utf-8")
        pc_agent = self.make_agent()
        reply = pc_agent.handle_message(json.dumps({
            "type": "rpc_list_files", "req_id": "list-1",
            "workspace_dir": str(self.ws), "subpath": "", "limit": 200,
        }))
        self.assertEqual(reply["type"], "rpc_reply")
        self.assertEqual(reply["req_id"], "list-1")
        self.assertTrue(reply["ok"])
        self.assertEqual(reply["subpath"], "")
        self.assertFalse(reply["truncated"])
        names = [item["name"] for item in reply["entries"]]
        self.assertEqual(names, ["alpha", "beta", "a.txt", "b.txt"])
        self.assertEqual([item["kind"] for item in reply["entries"]],
                         ["dir", "dir", "file", "file"])
        self.assertEqual(reply["entries"][2]["rel_path"], "a.txt")
        self.assertEqual(reply["entries"][2]["size"], 2)
        limited = pc_agent.handle_message(json.dumps({
            "type": "rpc_list_files", "req_id": "list-2",
            "workspace_dir": str(self.ws), "limit": 2,
        }))
        self.assertTrue(limited["truncated"])
        self.assertEqual([item["name"] for item in limited["entries"]], ["alpha", "beta"])
        capped = pc_agent.handle_message(json.dumps({
            "type": "rpc_list_files", "req_id": "list-3",
            "workspace_dir": str(self.ws), "limit": 9999,
        }))
        self.assertTrue(capped["ok"])
        sub = pc_agent.handle_message(json.dumps({
            "type": "rpc_list_files", "req_id": "list-4",
            "workspace_dir": str(self.ws), "subpath": "alpha",
        }))
        self.assertEqual(sub["subpath"], "alpha")
        self.assertEqual([item["rel_path"] for item in sub["entries"]], ["alpha/nested.md"])

    def test_read_file_chunk_multi_block_and_caps(self):
        data = b"0123456789" * 60000
        target = self.ws / "big.bin"
        target.write_bytes(data)
        pc_agent = self.make_agent()
        first = pc_agent.handle_message(json.dumps({
            "type": "rpc_read_file_chunk", "req_id": "read-1",
            "workspace_dir": str(self.ws), "rel_path": "big.bin",
            "offset": 0, "length": 1048576, "max_bytes": 20971520,
        }))
        self.assertTrue(first["ok"])
        self.assertEqual(first["total_size"], len(data))
        self.assertEqual(first["offset"], 0)
        self.assertFalse(first["eof"])
        chunk1 = base64.b64decode(first["data_b64"])
        self.assertEqual(len(chunk1), 524288)
        second = pc_agent.handle_message(json.dumps({
            "type": "rpc_read_file_chunk", "req_id": "read-2",
            "workspace_dir": str(self.ws), "rel_path": "big.bin",
            "offset": len(chunk1), "length": 524288, "max_bytes": 20971520,
        }))
        self.assertTrue(second["ok"])
        chunk2 = base64.b64decode(second["data_b64"])
        self.assertTrue(second["eof"])
        self.assertEqual(chunk1 + chunk2, data)
        too_small = pc_agent.handle_message(json.dumps({
            "type": "rpc_read_file_chunk", "req_id": "read-3",
            "workspace_dir": str(self.ws), "rel_path": "big.bin",
            "offset": 0, "length": 10, "max_bytes": 100,
        }))
        self.assertFalse(too_small["ok"])
        self.assertEqual(too_small["type"], "rpc_reply")
        self.assertIn("上限", too_small["error"])

    def test_read_rejects_escape_symlink_sensitive_and_drive_injection(self):
        (self.ws / "safe.txt").write_text("safe", encoding="utf-8")
        (self.ws / ".env").write_text("SECRET=1", encoding="utf-8")
        (self.ws / ".env.local").write_text("SECRET=2", encoding="utf-8")
        (self.ws / "id_rsa").write_text("KEY", encoding="utf-8")
        (self.ws / "id_ed25519").write_text("KEY", encoding="utf-8")
        (self.ws / "cert.pem").write_text("PEM", encoding="utf-8")
        (self.ws / "tls.key").write_text("KEY", encoding="utf-8")
        (self.ws / "store.pfx").write_text("PFX", encoding="utf-8")
        (self.ws / "bundle.p12").write_text("P12", encoding="utf-8")
        outside_file = self.outside / "outside.txt"
        outside_file.write_text("outside", encoding="utf-8")
        link_file = self.ws / "link.txt"
        link_dir = self.ws / "linkdir"
        try:
            link_file.symlink_to(outside_file)
            link_dir.symlink_to(self.outside)
        except OSError:
            pass
        pc_agent = self.make_agent()
        bad_requests = [
            {"workspace_dir": str(self.ws), "rel_path": "../outside.txt"},
            {"workspace_dir": str(self.ws), "rel_path": "/etc/passwd"},
            {"workspace_dir": str(self.ws), "rel_path": "C:/Windows/win.ini"},
            {"workspace_dir": str(self.ws), "rel_path": "sub\\file.txt"},
            {"workspace_dir": str(self.ws), "rel_path": ".env"},
            {"workspace_dir": str(self.ws), "rel_path": ".env.local"},
            {"workspace_dir": str(self.ws), "rel_path": "id_rsa"},
            {"workspace_dir": str(self.ws), "rel_path": "id_ed25519"},
            {"workspace_dir": str(self.ws), "rel_path": "cert.pem"},
            {"workspace_dir": str(self.ws), "rel_path": "tls.key"},
            {"workspace_dir": str(self.ws), "rel_path": "store.pfx"},
            {"workspace_dir": str(self.ws), "rel_path": "bundle.p12"},
            {"workspace_dir": str(self.ws), "rel_path": "link.txt"},
            {"workspace_dir": str(self.ws), "rel_path": "linkdir/outside.txt"},
            {"workspace_dir": str(self.outside), "rel_path": "outside.txt"},
            {"workspace_dir": "/", "rel_path": "etc/passwd"},
        ]
        for index, request in enumerate(bad_requests):
            payload = {"type": "rpc_read_file_chunk", "req_id": "bad-%d" % index}
            payload.update(request)
            reply = pc_agent.handle_message(json.dumps(payload))
            self.assertEqual(reply["type"], "rpc_reply")
            self.assertEqual(reply["req_id"], "bad-%d" % index)
            self.assertFalse(reply["ok"], request)
            self.assertTrue(reply["error"])
        good = pc_agent.handle_message(json.dumps({
            "type": "rpc_read_file_chunk", "req_id": "good-1",
            "workspace_dir": str(self.ws), "rel_path": "safe.txt",
            "offset": 0, "length": 100,
        }))
        self.assertTrue(good["ok"])
        self.assertEqual(base64.b64decode(good["data_b64"]), b"safe")
        self.assertTrue(good["eof"])
        rpc_style = pc_agent.handle_message(json.dumps({
            "type": "rpc", "id": "rpc-list-1", "method": "rpc_list_files",
            "params": {"workspace_dir": str(self.ws)},
        }))
        self.assertEqual(rpc_style["type"], "rpc_result")
        self.assertTrue(rpc_style["ok"])
        self.assertEqual(rpc_style["result"]["subpath"], "")

    def test_session_workspace_is_allowed_for_file_rpc(self):
        session_ws = self.root / "session-ws"
        session_ws.mkdir()
        (session_ws / "note.md").write_text("hello", encoding="utf-8")
        session_dir = self.root / "home" / ".gemini" / "antigravity" / "brain" / "sess-ws"
        _write_jsonl_file(session_dir / ".system_generated" / "logs" / "transcript.jsonl", [
            {"type": "SYSTEM_MESSAGE", "workspace_dir": str(session_ws)},
            {"type": "USER_INPUT", "content": "你好"},
        ])
        (session_dir / "plan.md").write_text("# 计划", encoding="utf-8")
        pc_agent = agent.PcAgent({
            "server_url": "http://127.0.0.1:1",
            "workspace_root": str(self.outside),
            "host_id": "host-session-ws",
            "session_home": str(self.root / "home"),
        })
        payload = pc_agent.base_payload()
        self.assertEqual(payload["sessions"][0]["workspace_dir"], str(session_ws))
        reply = pc_agent.handle_message(json.dumps({
            "type": "rpc_read_file_chunk", "req_id": "sess-read",
            "workspace_dir": str(session_ws), "rel_path": "note.md",
        }))
        self.assertTrue(reply["ok"])
        self.assertEqual(base64.b64decode(reply["data_b64"]), b"hello")

    def test_agy_dual_brain_paths_collect_top_level_markdown_only(self):
        with tempfile.TemporaryDirectory() as root:
            base = Path(root)
            for brain_name, sid, filename in (
                ("antigravity", "sid-legacy", "legacy.md"),
                ("antigravity-cli", "sid-cli", "cli.md"),
            ):
                session_dir = base / ".gemini" / brain_name / "brain" / sid
                _write_jsonl_file(session_dir / ".system_generated" / "logs" / "transcript.jsonl", [
                    {"type": "USER_INPUT", "content": "检查 " + sid},
                ])
                (session_dir / filename).write_text("# " + sid, encoding="utf-8")
                (session_dir / "scratch.md").write_text("scratch", encoding="utf-8")
                (session_dir / "scratch").mkdir(exist_ok=True)
                (session_dir / "scratch" / "ignored.md").write_text("ignored", encoding="utf-8")
                (session_dir / ".system_generated" / "ignored.md").write_text("ignored", encoding="utf-8")
            sessions = agent.LocalSessionScanner(home=base).scan()
            by_id = {item["native_session_id"]: item for item in sessions}
            self.assertEqual(set(by_id), {"sid-legacy", "sid-cli"})
            self.assertEqual([item["name"] for item in by_id["sid-legacy"]["artifacts"]],
                             ["legacy.md", "scratch.md"])
            self.assertEqual([item["name"] for item in by_id["sid-cli"]["artifacts"]],
                             ["cli.md", "scratch.md"])
            self.assertEqual(by_id["sid-cli"]["artifact_count"], 2)


if __name__ == "__main__":
    unittest.main()
