import base64
import hashlib
import json
import os
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / 'scripts'
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))
import pc_agent_file_addon as addon


def _write_jsonl_file(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, 'w', encoding='utf-8') as handle:
        for row in rows:
            handle.write(json.dumps(row, ensure_ascii=False) + '\n')


class AddonModuleTests(unittest.TestCase):
    def test_collect_agy_brain_artifacts_dual_paths_and_budget(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root)
            non_md = home / '.gemini' / 'antigravity' / 'brain' / 'sid-dual' / 'note.txt'
            non_md.parent.mkdir(parents=True)
            non_md.write_text('ignored', encoding='utf-8')
            (non_md.parent / '.system_generated').mkdir()
            (non_md.parent / '.system_generated' / 'hidden.md').write_text('hidden', encoding='utf-8')
            (non_md.parent / 'scratch').mkdir()
            (non_md.parent / 'scratch' / 'scratch.md').write_text('scratch', encoding='utf-8')
            for index in range(8):
                (non_md.parent / ('a%02d.md' % index)).write_text('A' * 100, encoding='utf-8')
            cli_dir = home / '.gemini' / 'antigravity-cli' / 'brain' / 'sid-dual'
            cli_dir.mkdir(parents=True)
            for index in range(8):
                (cli_dir / ('b%02d.md' % index)).write_text('B' * 100, encoding='utf-8')
            artifacts, meta, omitted = addon.collect_agy_brain_artifacts('sid-dual', home=home)
            self.assertEqual(len(artifacts), 12)
            self.assertEqual(len(meta), 12)
            self.assertEqual(omitted, 4)
            self.assertEqual(sum(item['bytes'] for item in artifacts), 1200)
            self.assertTrue(all(item['name'].endswith('.md') for item in artifacts))

            budget_home = Path(root) / 'budget'
            session = budget_home / '.gemini' / 'antigravity' / 'brain' / 'sid-budget'
            session.mkdir(parents=True)
            (session / 'a.md').write_bytes(b'a' * 100000)
            (session / 'b.md').write_bytes(b'b' * 40000)
            artifacts, meta, omitted = addon.collect_agy_brain_artifacts('sid-budget', home=budget_home)
            self.assertEqual([item['name'] for item in artifacts], ['a.md'])
            self.assertEqual(omitted, 1)
            self.assertEqual(artifacts, addon.collect_agy_brain_artifacts(
                'sid-budget', home=budget_home)[0])

    def test_enrich_sync_payload_adds_capabilities_workspace_and_artifacts(self):
        with tempfile.TemporaryDirectory() as root:
            base = Path(root)
            home = base / 'home'
            workspace = base / 'workspace'
            workspace.mkdir()
            (workspace / 'hello.txt').write_text('hello addon', encoding='utf-8')
            session_dir = home / '.gemini' / 'antigravity-cli' / 'brain' / 'sid-enrich'
            session_dir.mkdir(parents=True)
            (session_dir / 'plan.md').write_text('# 计划\n', encoding='utf-8')
            payload = {
                'host_id': 'host-1',
                'capabilities': {'mode_b': True},
                'sessions': [{
                    'engine': 'agy',
                    'native_session_id': 'sid-enrich',
                    'workspace_dir': str(workspace),
                    'messages': [{'role': 'user', 'content': '你好'}],
                }],
            }
            enriched = addon.enrich_sync_payload(payload, home=home)
            self.assertTrue(enriched['capabilities']['read_local_file'])
            self.assertEqual(enriched['capabilities']['max_read_file_bytes'], 20971520)
            self.assertTrue(enriched['capabilities']['mode_b'])
            session = enriched['sessions'][0]
            self.assertEqual([item['name'] for item in session['artifacts']], ['plan.md'])
            self.assertEqual(session['artifact_count'], 1)
            self.assertEqual(session['artifacts_meta'][0]['name'], 'plan.md')
            self.assertEqual(session['artifacts_omitted'], 0)
            # 原始载荷不被就地篡改
            self.assertNotIn('artifacts', payload['sessions'][0])
            list_reply = addon.handle_file_rpc_message({
                'type': 'rpc_list_files', 'req_id': 'list-1',
                'workspace_dir': str(workspace), 'limit': 100,
            })
            self.assertTrue(list_reply['ok'])
            self.assertEqual([item['name'] for item in list_reply['entries']], ['hello.txt'])
            read_reply = addon.handle_file_rpc_message({
                'type': 'rpc_read_file_chunk', 'req_id': 'read-1',
                'workspace_dir': str(workspace), 'rel_path': 'hello.txt',
                'offset': 0, 'length': 100,
            })
            self.assertTrue(read_reply['ok'])
            self.assertEqual(base64.b64decode(read_reply['data_b64']), b'hello addon')
            self.assertTrue(read_reply['eof'])

    def test_file_rpc_security_boundaries_and_rpc_style(self):
        with tempfile.TemporaryDirectory() as root, \
                tempfile.TemporaryDirectory() as outside_root, \
                tempfile.TemporaryDirectory() as extra_root:
            workspace = Path(root)
            outside = Path(outside_root)
            extra = Path(extra_root)
            (workspace / 'ok.txt').write_text('ok', encoding='utf-8')
            (workspace / '.env').write_text('SECRET=1', encoding='utf-8')
            (workspace / 'id_rsa').write_text('KEY', encoding='utf-8')
            (workspace / 'cert.pem').write_text('PEM', encoding='utf-8')
            outside_file = outside / 'outside.txt'
            outside_file.write_text('outside', encoding='utf-8')
            extra_file = extra / 'extra.txt'
            extra_file.write_text('extra', encoding='utf-8')
            link = workspace / 'link.txt'
            try:
                link.symlink_to(outside_file)
            except OSError:
                pass
            with patch.dict(os.environ, {'TAILAI_ALLOWED_ROOTS': str(extra)}, clear=False):
                allowed = addon.handle_file_rpc_message(json.dumps({
                    'type': 'rpc_read_file_chunk', 'req_id': 'extra-1',
                    'workspace_dir': str(extra), 'rel_path': 'extra.txt',
                }))
                self.assertTrue(allowed['ok'])
                self.assertEqual(base64.b64decode(allowed['data_b64']), b'extra')
            self.assertIsNone(addon.handle_file_rpc_message({'type': 'rpc_unlock_b'}))
            self.assertIsNone(addon.handle_file_rpc_message('not json'))
            bad_cases = [
                {'workspace_dir': str(workspace), 'rel_path': '../outside.txt'},
                {'workspace_dir': str(workspace), 'rel_path': '/etc/passwd'},
                {'workspace_dir': str(workspace), 'rel_path': 'C:/Windows/win.ini'},
                {'workspace_dir': str(workspace), 'rel_path': 'a\\b.txt'},
                {'workspace_dir': str(workspace), 'rel_path': '.env'},
                {'workspace_dir': str(workspace), 'rel_path': 'id_rsa'},
                {'workspace_dir': str(workspace), 'rel_path': 'cert.pem'},
                {'workspace_dir': str(workspace), 'rel_path': 'link.txt'},
                {'workspace_dir': str(outside), 'rel_path': 'outside.txt'},
                {'workspace_dir': '/', 'rel_path': 'etc/passwd'},
            ]
            for index, item in enumerate(bad_cases):
                payload = {'type': 'rpc_read_file_chunk', 'req_id': 'bad-%d' % index}
                payload.update(item)
                reply = addon.handle_file_rpc_message(
                    payload, allowed_roots=[str(workspace), str(extra)])
                self.assertEqual(reply['type'], 'rpc_reply')
                self.assertEqual(reply['req_id'], 'bad-%d' % index)
                self.assertFalse(reply['ok'], item)
                self.assertTrue(reply['error'])
            rpc_style = addon.handle_file_rpc_message({
                'type': 'rpc', 'id': 'rpc-1', 'method': 'rpc_list_files',
                'params': {'workspace_dir': str(workspace)},
            }, allowed_roots=[str(workspace)])
            self.assertEqual(rpc_style['type'], 'rpc_reply')
            self.assertTrue(rpc_style['ok'])
            self.assertEqual([item['name'] for item in rpc_style['entries']], ['ok.txt'])


def _client_frame(payload_bytes, opcode=0x1):
    first = 0x80 | opcode
    length = len(payload_bytes)
    if length < 126:
        header = struct.pack('!BB', first, 0x80 | length)
    elif length < 65536:
        header = struct.pack('!BBH', first, 0x80 | 126, length)
    else:
        header = struct.pack('!BBQ', first, 0x80 | 127, length)
    mask = os.urandom(4)
    masked = bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload_bytes))
    return header + mask + masked


def _server_frame(payload_bytes, opcode=0x1):
    first = 0x80 | opcode
    length = len(payload_bytes)
    if length < 126:
        header = struct.pack('!BB', first, length)
    elif length < 65536:
        header = struct.pack('!BBH', first, 126, length)
    else:
        header = struct.pack('!BBQ', first, 127, length)
    return header + payload_bytes


class _DaemonHTTPServer(ThreadingHTTPServer):
    daemon_threads = True


class FakeHub:
    """本地 Hub：记录 HTTP sync 载荷并通过 WebSocket 下发式 RPC。"""

    def __init__(self, messages, expected_replies=5):
        self.messages = list(messages)
        self.expected_replies = expected_replies
        self.sync_payloads = []
        self.ws_replies = []
        self.done = threading.Event()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
                owner.sync_payloads.append(json.loads(body.decode('utf-8')))
                payload = b'{"ok":true}'
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.send_header('Connection', 'close')
                self.end_headers()
                self.wfile.write(payload)
                self.close_connection = True

            def _read_exact(self, size):
                chunks = []
                remaining = size
                while remaining > 0:
                    chunk = self.rfile.read(remaining)
                    if not chunk:
                        raise EOFError
                    chunks.append(chunk)
                    remaining -= len(chunk)
                return b''.join(chunks)

            def _read_frame(self):
                first, second = struct.unpack('!BB', self._read_exact(2))
                masked = bool(second & 0x80)
                length = second & 0x7F
                if length == 126:
                    length = struct.unpack('!H', self._read_exact(2))[0]
                elif length == 127:
                    length = struct.unpack('!Q', self._read_exact(8))[0]
                mask = self._read_exact(4) if masked else None
                payload = self._read_exact(length)
                if mask:
                    payload = bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload))
                return first & 0x0F, payload

            def do_GET(self):
                if not self.path.endswith('/ws/pc-agent'):
                    self.send_error(404)
                    return
                key = self.headers['Sec-WebSocket-Key']
                accept = base64.b64encode(
                    hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()
                ).decode()
                self.send_response(101)
                self.send_header('Upgrade', 'websocket')
                self.send_header('Connection', 'Upgrade')
                self.send_header('Sec-WebSocket-Accept', accept)
                self.end_headers()
                for message in owner.messages:
                    self.wfile.write(_server_frame(json.dumps(message).encode('utf-8')))
                    self.wfile.flush()
                self.connection.settimeout(15)
                try:
                    while len(owner.ws_replies) < owner.expected_replies:
                        opcode, payload = self._read_frame()
                        if opcode == 0x8:
                            break
                        if opcode == 0x9:
                            self.wfile.write(_server_frame(payload, opcode=0xA))
                            self.wfile.flush()
                            continue
                        if opcode != 0x1:
                            continue
                        owner.ws_replies.append(json.loads(payload.decode('utf-8')))
                except Exception:
                    pass
                try:
                    self.wfile.write(_server_frame(b'', opcode=0x8))
                    self.wfile.flush()
                except Exception:
                    pass
                self.close_connection = True
                owner.done.set()

        self.server = _DaemonHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def url(self):
        return 'http://127.0.0.1:%d' % self.server.server_port

    def start(self):
        self.thread.start()
        return self

    def stop(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


ASYNC_FAKE_DAEMON = '''#!/usr/bin/env python3
"""模拟 Windows 本机带 Mode B 的异步 websockets 守护脚本。"""
import asyncio
import json
import os
import urllib.request

HUB = os.environ.get("FAKE_HUB_URL", "")
HOME = __HOME__
WORKSPACE = __WORKSPACE__


def sync_once():
    payload = {
        "host_id": "fake-async-host",
        "capabilities": {"mode_b": True, "heartbeat": True},
        "sessions": [{
            "engine": "agy",
            "native_session_id": "sid-fake",
            "workspace_dir": WORKSPACE,
            "messages": [{"role": "user", "content": "你好"}],
        }],
    }
    request = urllib.request.Request(
        HUB + "/api/pc/agent/sync",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    urllib.request.urlopen(request, timeout=10).read()


async def main():
    import websockets
    sync_once()
    uri = HUB.replace("http://", "ws://") + "/ws/pc-agent"
    async with websockets.connect(uri) as ws:
        while True:
            try:
                raw = await ws.recv()
            except Exception:
                break
            data = json.loads(raw)
            if data.get("type") == "rpc_exec_turn":
                await ws.send(json.dumps({
                    "type": "rpc_reply",
                    "req_id": data.get("req_id"),
                    "ok": True,
                    "mode_b": "executed:" + str(data.get("command")),
                }))


if __name__ == "__main__":
    asyncio.run(main())
'''

SYNC_FAKE_DAEMON = '''#!/usr/bin/env python3
"""模拟 Windows 本机带 Mode B 的标准库同步 WebSocket 守护脚本。"""
import base64
import hashlib
import json
import os
import socket
import struct
import urllib.request
from urllib.parse import urlsplit

HUB = os.environ.get("FAKE_HUB_URL", "")
HOME = __HOME__
WORKSPACE = __WORKSPACE__


def encode_client_frame(payload, opcode=0x1):
    first = 0x80 | opcode
    length = len(payload)
    if length < 126:
        header = struct.pack("!BB", first, 0x80 | length)
    elif length < 65536:
        header = struct.pack("!BBH", first, 0x80 | 126, length)
    else:
        header = struct.pack("!BBQ", first, 0x80 | 127, length)
    mask = os.urandom(4)
    masked = bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload))
    return header + mask + masked


class SyncWebSocket:
    def __init__(self, url):
        self.url = url
        self.sock = None
        self.stream = None

    def connect(self):
        parsed = urlsplit(self.url.replace("http://", "ws://"))
        host = parsed.hostname
        port = parsed.port or 80
        path = parsed.path.rstrip("/") + "/ws/pc-agent"
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        self.sock = socket.create_connection((host, port), timeout=10)
        self.stream = self.sock.makefile("rb")
        request = (
            "GET %s HTTP/1.1\\r\\nHost: %s:%d\\r\\nUpgrade: websocket\\r\\n"
            "Connection: Upgrade\\r\\nSec-WebSocket-Key: %s\\r\\n"
            "Sec-WebSocket-Version: 13\\r\\n\\r\\n"
        ) % (path, host, port, key)
        self.sock.sendall(request.encode("ascii"))
        status = self.stream.readline()
        while True:
            line = self.stream.readline()
            if not line or line in (b"\\r\\n", b"\\n"):
                break
        if b"101" not in status:
            raise RuntimeError("握手失败")

    def _read_exact(self, size):
        chunks = []
        while size > 0:
            chunk = self.stream.read(size)
            if not chunk:
                raise EOFError("连接关闭")
            chunks.append(chunk)
            size -= len(chunk)
        return b"".join(chunks)

    def receive_text(self):
        while True:
            first, second = struct.unpack("!BB", self._read_exact(2))
            opcode = first & 0x0F
            length = second & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            payload = self._read_exact(length)
            if opcode == 0x8:
                raise EOFError("连接关闭")
            if opcode == 0x1:
                return payload.decode("utf-8")

    def send_json(self, value):
        data = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.sock.sendall(encode_client_frame(data))

    def close(self):
        if self.sock:
            self.sock.close()


def sync_once():
    payload = {
        "host_id": "fake-sync-host",
        "capabilities": {"mode_b": True, "heartbeat": True},
        "sessions": [{
            "engine": "agy",
            "native_session_id": "sid-fake",
            "workspace_dir": WORKSPACE,
            "messages": [{"role": "user", "content": "你好"}],
        }],
    }
    request = urllib.request.Request(
        HUB + "/api/pc/agent/sync",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    urllib.request.urlopen(request, timeout=10).read()


def main():
    sync_once()
    ws = SyncWebSocket(HUB)
    ws.connect()
    try:
        while True:
            try:
                raw = ws.receive_text()
            except Exception:
                break
            data = json.loads(raw)
            if data.get("type") == "rpc_exec_turn":
                ws.send_json({
                    "type": "rpc_reply",
                    "req_id": data.get("req_id"),
                    "ok": True,
                    "mode_b": "executed:" + str(data.get("command")),
                })
    finally:
        ws.close()


if __name__ == "__main__":
    main()
'''


class InstallWrapperEndToEndTests(unittest.TestCase):
    def _build_fixture(self, daemon_template):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name)
        home = base / 'home'
        workspace = base / 'workspace'
        outside = base / 'outside'
        workspace.mkdir()
        outside.mkdir()
        home.mkdir()
        (workspace / 'hello.txt').write_text('你好世界', encoding='utf-8')
        (workspace / '.env').write_text('SECRET=1', encoding='utf-8')
        (outside / 'outside.txt').write_text('outside', encoding='utf-8')
        brain = home / '.gemini' / 'antigravity' / 'brain' / 'sid-fake'
        brain.mkdir(parents=True)
        (brain / 'plan.md').write_text('# AGY 计划\n', encoding='utf-8')
        (brain / 'scratch').mkdir()
        (brain / 'scratch' / 'ignored.md').write_text('ignored', encoding='utf-8')

        target_dir = base / 'agent'
        target_dir.mkdir()
        target = target_dir / 'tailai_pc_agent.py'
        script = (daemon_template
                  .replace('__HOME__', repr(str(home)))
                  .replace('__WORKSPACE__', repr(str(workspace))))
        target.write_text(script, encoding='utf-8')
        original_bytes = target.read_bytes()
        return base, home, workspace, outside, target, original_bytes

    def _messages(self, workspace, outside):
        return [
            {'type': 'rpc_exec_turn', 'req_id': 'exec-1', 'command': 'echo mode-b'},
            {'type': 'rpc_list_files', 'req_id': 'list-1',
             'workspace_dir': str(workspace), 'subpath': '', 'limit': 200},
            {'type': 'rpc_read_file_chunk', 'req_id': 'read-1',
             'workspace_dir': str(workspace), 'rel_path': 'hello.txt',
             'offset': 0, 'length': 1024},
            {'type': 'rpc_read_file_chunk', 'req_id': 'escape-1',
             'workspace_dir': str(workspace), 'rel_path': '../outside.txt'},
            {'type': 'rpc_read_file_chunk', 'req_id': 'outside-1',
             'workspace_dir': str(outside), 'rel_path': 'outside.txt'},
        ]

    def _run_daemon(self, target, home, expected_replies, messages):
        hub = FakeHub(messages, expected_replies=expected_replies).start()
        self.addCleanup(hub.stop)
        env = dict(os.environ)
        env['HOME'] = str(home)
        env['USERPROFILE'] = str(home)
        env['TAILAI_ALLOWED_ROOTS'] = ''
        env['FAKE_HUB_URL'] = hub.url
        result = subprocess.run(
            [sys.executable, str(target)], capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertTrue(hub.done.wait(timeout=10), "未收到全部 WebSocket 回复")
        return hub

    def _assert_hub_replies(self, hub, workspace):
        self.assertEqual(len(hub.sync_payloads), 1)
        payload = hub.sync_payloads[0]
        self.assertTrue(payload['capabilities']['read_local_file'])
        self.assertEqual(payload['capabilities']['max_read_file_bytes'], 20971520)
        self.assertTrue(payload['capabilities']['mode_b'])
        artifacts = payload['sessions'][0]['artifacts']
        self.assertEqual([item['name'] for item in artifacts], ['plan.md'])
        replies = {item.get('req_id'): item for item in hub.ws_replies}
        self.assertEqual(set(replies), {
            'exec-1', 'list-1', 'read-1', 'escape-1', 'outside-1'})
        self.assertTrue(replies['exec-1']['ok'])
        self.assertEqual(replies['exec-1']['mode_b'], 'executed:echo mode-b')
        self.assertTrue(replies['list-1']['ok'])
        names = [item['name'] for item in replies['list-1']['entries']]
        self.assertEqual(names, ['hello.txt'])
        self.assertTrue(replies['read-1']['ok'])
        self.assertEqual(base64.b64decode(replies['read-1']['data_b64']).decode('utf-8'), '你好世界')
        self.assertTrue(replies['read-1']['eof'])
        self.assertFalse(replies['escape-1']['ok'])
        self.assertTrue(replies['escape-1']['error'])
        self.assertFalse(replies['outside-1']['ok'])

    def test_install_wrapper_with_async_websockets_daemon_cli_roundtrip(self):
        base, home, workspace, outside, target, original = self._build_fixture(ASYNC_FAKE_DAEMON)
        addon_script = SCRIPTS_DIR / 'pc_agent_file_addon.py'
        installed = subprocess.run(
            [sys.executable, str(addon_script), '--install', str(target)],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(installed.returncode, 0, installed.stdout + installed.stderr)
        core = target.with_name('tailai_pc_agent_core.py')
        self.assertTrue(core.is_file())
        self.assertEqual(core.read_bytes(), original)
        self.assertIn(addon.WRAPPER_MARKER, target.read_text(encoding='utf-8'))
        self.assertTrue(target.with_name('pc_agent_file_addon.py').is_file())
        backups = list(target.parent.glob('tailai_pc_agent.py.bak-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), original)
        # 幂等安装不重复备份也不改写核心文件。
        again = subprocess.run(
            [sys.executable, str(addon_script), '--install', str(target)],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
        self.assertEqual(core.read_bytes(), original)
        self.assertEqual(len(list(target.parent.glob('tailai_pc_agent.py.bak-*'))), 1)

        hub = self._run_daemon(target, home, 5, self._messages(workspace, outside))
        self._assert_hub_replies(hub, workspace)

        removed = subprocess.run(
            [sys.executable, str(addon_script), '--uninstall', str(target)],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(removed.returncode, 0, removed.stdout + removed.stderr)
        self.assertEqual(target.read_bytes(), original)

    def test_install_wrapper_with_stdlib_sync_daemon_module_roundtrip(self):
        base, home, workspace, outside, target, original = self._build_fixture(SYNC_FAKE_DAEMON)
        self.assertTrue(addon.install_wrapper(target))
        hub = self._run_daemon(target, home, 5, self._messages(workspace, outside))
        self._assert_hub_replies(hub, workspace)
        self.assertTrue(addon.uninstall_wrapper(target))
        self.assertEqual(target.read_bytes(), original)


if __name__ == '__main__':
    unittest.main()
