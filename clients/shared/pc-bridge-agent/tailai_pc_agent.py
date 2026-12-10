#!/usr/bin/env python3
"""TailAI 本机桥接伴随代理；仅使用 Python 标准库，不提供任意命令执行。"""

import argparse
import base64
import hashlib
import json
import os
import platform
import socket
import ssl
import struct
import sys
import threading
import time
import re
from datetime import datetime, timezone
from http.client import HTTPSConnection, HTTPConnection
from pathlib import Path
from urllib.parse import urljoin, urlsplit

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_FRAME_BYTES = 2 * 1024 * 1024
VERSION = "1.0.0"
USER_AGENT = "TailAI-PC-Agent/1.0.0"


class AgentError(Exception):
    """可向调用方展示的伴随代理错误。"""


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def normalize_server_url(value):
    value = (value or "").strip().rstrip("/")
    if not value:
        raise AgentError("服务器地址不能为空")
    parsed = urlsplit(value)
    if parsed.scheme not in ("http", "https", "ws", "wss") or not parsed.hostname:
        raise AgentError("服务器地址无效")
    if parsed.username or parsed.password:
        raise AgentError("服务器地址不得包含凭据")
    scheme = "https" if parsed.scheme in ("https", "wss") else "http"
    return "%s://%s%s" % (scheme, parsed.netloc, parsed.path)


def load_config(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        raise AgentError("无法读取配置文件：%s" % exc)
    if not isinstance(data, dict):
        raise AgentError("配置文件必须是 JSON 对象")
    return data


class HubClient:
    """负责带专用令牌的心跳与工作区同步。"""

    def __init__(self, server_url, token, timeout=10):
        self.server_url = normalize_server_url(server_url)
        self.token = token
        self.timeout = timeout

    def _connection(self):
        parsed = urlsplit(self.server_url)
        cls = HTTPSConnection if parsed.scheme == "https" else HTTPConnection
        kwargs = {"timeout": self.timeout}
        if parsed.scheme == "https":
            kwargs["context"] = ssl.create_default_context()
        return cls(parsed.hostname, parsed.port, **kwargs)

    def post(self, path, payload):
        if not self.token:
            raise AgentError("缺少本机桥接令牌")
        parsed = urlsplit(self.server_url)
        base_path = parsed.path.rstrip("/")
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        connection = self._connection()
        try:
            connection.request("POST", base_path + path, body=body, headers={
                "Content-Type": "application/json",
                "Content-Length": str(len(body)),
                "User-Agent": USER_AGENT,
                "x-tailai-pc-token": self.token,
            })
            response = connection.getresponse()
            raw = response.read(MAX_FRAME_BYTES + 1)
            if len(raw) > MAX_FRAME_BYTES:
                raise AgentError("服务端响应过大")
            if response.status < 200 or response.status >= 300:
                raise AgentError("Hub 返回 HTTP %d" % response.status)
            if not raw:
                return {}
            try:
                return json.loads(raw.decode("utf-8"))
            except ValueError:
                raise AgentError("Hub 返回了无效 JSON")
        except (OSError, socket.timeout) as exc:
            raise AgentError("无法连接 Hub：%s" % exc)
        finally:
            connection.close()

    def heartbeat(self, payload):
        return self.post("/api/pc/agent/heartbeat", payload)

    def sync(self, payload):
        return self.post("/api/pc/agent/sync", payload)


def list_workspaces(root, limit=50):
    """只枚举一层目录，不读取目录内容，避免意外暴露文件。"""
    path = Path(root).expanduser()
    if not path.is_dir():
        return []
    result = []
    try:
        children = sorted(path.iterdir(), key=lambda item: item.name.lower())[:limit]
    except OSError:
        return []
    for child in children:
        try:
            if child.is_dir() and not child.name.startswith("."):
                result.append({"name": child.name, "path": str(child.resolve())})
        except OSError:
            continue
    return result


def rpc_result(method, params, agent, workspaces):
    params = params if isinstance(params, dict) else {}
    if method == "heartbeat":
        return {"ok": True, "time": utc_now()}
    if method in ("list_workspaces", "workspace.list"):
        limit = params.get("limit", 50)
        if not isinstance(limit, int) or not 1 <= limit <= 200:
            raise AgentError("limit 须为 1~200 的整数")
        root = params.get("root") or agent.get("workspace_root") or str(Path.home())
        return {"items": list_workspaces(root, limit)}
    raise AgentError("不支持的 RPC：%s" % method)


def _opcode_name(opcode):
    return {0x0: "continuation", 0x1: "text", 0x2: "binary", 0x8: "close", 0x9: "ping"}.get(opcode, str(opcode))


def encode_frame(payload, opcode=0x1, fin=True):
    if opcode not in (0x0, 0x1, 0x2, 0x8, 0x9, 0xA):
        raise ValueError("非法 WebSocket 操作码")
    if isinstance(payload, str):
        payload = payload.encode("utf-8")
    if len(payload) > MAX_FRAME_BYTES:
        raise ValueError("WebSocket 消息过大")
    first = (0x80 if fin else 0) | opcode
    length = len(payload)
    if length < 126:
        header = struct.pack("!BB", first, 0x80 | length)
    elif length < 65536:
        header = struct.pack("!BBH", first, 0x80 | 126, length)
    else:
        header = struct.pack("!BBQ", first, 0x80 | 127, length)
    mask = os.urandom(4)
    masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
    return header + mask + masked


def read_exact(stream, size):
    chunks = []
    remaining = size
    while remaining:
        chunk = stream.read(remaining)
        if not chunk:
            raise AgentError("WebSocket 连接已关闭")
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def decode_frame(stream, require_mask=False):
    """读取一个 RFC 6455 帧；默认接受服务端下行明文帧，也可校验客户端掩码帧。"""
    first, second = struct.unpack("!BB", read_exact(stream, 2))
    masked = bool(second & 0x80)
    if require_mask and not masked:
        raise AgentError("客户端帧必须掩码编码")
    length = second & 0x7F
    if length == 126:
        length = struct.unpack("!H", read_exact(stream, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", read_exact(stream, 8))[0]
    if length > MAX_FRAME_BYTES:
        raise AgentError("WebSocket 帧过大")
    mask = read_exact(stream, 4) if masked else None
    payload = read_exact(stream, length)
    if mask is not None:
        payload = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
    return bool(first & 0x80), first & 0x0F, payload


class WebSocketClient:
    """内建 RFC6455 子集客户端，支持文本帧、分片、ping/pong 与关闭。"""

    def __init__(self, server_url, token, timeout=10):
        self.server_url = normalize_server_url(server_url)
        self.token = token
        self.timeout = timeout
        self.sock = None
        self.stream = None

    def connect(self):
        if not self.token:
            raise AgentError("缺少本机桥接令牌")
        parsed = urlsplit(self.server_url.replace("https://", "wss://").replace("http://", "ws://"))
        path = (parsed.path.rstrip("/") + "/ws/pc-agent") or "/ws/pc-agent"
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        expected = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        host = parsed.hostname
        if not host:
            raise AgentError("WebSocket 服务器地址缺少主机名")
        port = parsed.port or (443 if parsed.scheme == "wss" else 80)
        host_header = "[%s]" % host if ":" in host else host
        if port != (443 if parsed.scheme == "wss" else 80):
            host_header = "%s:%d" % (host_header, port)
        request = (
            "GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\nUser-Agent: %s\r\n"
            "x-tailai-pc-token: %s\r\n\r\n"
        ) % (path, host_header, key, USER_AGENT, self.token)
        raw_socket = None
        try:
            raw_socket = socket.create_connection((host, port), timeout=self.timeout)
            if parsed.scheme == "wss":
                raw_socket = ssl.create_default_context().wrap_socket(raw_socket, server_hostname=host)
            raw_socket.settimeout(self.timeout)
            raw_socket.sendall(request.encode("ascii"))
            response = bytearray()
            while b"\r\n\r\n" not in response:
                block = raw_socket.recv(4096)
                if not block:
                    raise AgentError("WebSocket 握手期间连接关闭")
                response.extend(block)
                if len(response) > 65536:
                    raise AgentError("WebSocket 握手响应过大")
            header_bytes, leftover = bytes(response).split(b"\r\n\r\n", 1)
            lines = header_bytes.decode("iso-8859-1").split("\r\n")
            parts = lines[0].split(" ", 2)
            if len(parts) < 2 or parts[1] != "101":
                raise AgentError("WebSocket 握手失败（%s）" % lines[0])
            headers = {}
            for line in lines[1:]:
                if ":" in line:
                    name, value = line.split(":", 1)
                    headers[name.strip().lower()] = value.strip()
            if headers.get("sec-websocket-accept") != expected:
                raise AgentError("WebSocket 握手校验失败")
            if headers.get("upgrade", "").lower() != "websocket":
                raise AgentError("WebSocket 升级响应无效")
            self.sock = raw_socket
            self.stream = self
            self._buffer = bytearray(leftover)
            return self
        except (OSError, socket.timeout) as exc:
            if raw_socket is not None:
                try:
                    raw_socket.close()
                except OSError:
                    pass
            raise AgentError("WebSocket 连接失败：%s" % exc)

    def read(self, size):
        while len(self._buffer) < size:
            block = self.sock.recv(max(4096, size - len(self._buffer)))
            if not block:
                raise AgentError("WebSocket 连接已关闭")
            self._buffer.extend(block)
        result = bytes(self._buffer[:size])
        del self._buffer[:size]
        return result

    def send_text(self, value):
        self.sock.sendall(encode_frame(value, 0x1))

    def send_json(self, value):
        self.send_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")))

    def receive_text(self):
        message = bytearray()
        message_opcode = None
        while True:
            fin, opcode, payload = decode_frame(self, require_mask=False)
            if opcode == 0x8:
                raise AgentError("Hub 关闭了 WebSocket")
            if opcode == 0x9:
                self.sock.sendall(encode_frame(payload, 0xA))
                continue
            if opcode == 0xA:
                continue
            if opcode in (0x1, 0x2):
                if message_opcode is not None:
                    raise AgentError("WebSocket 分片顺序无效")
                message_opcode = opcode
            elif opcode != 0x0:
                raise AgentError("收到不支持的 WebSocket 操作码 %s" % _opcode_name(opcode))
            if message_opcode == 0x2:
                raise AgentError("本机桥接仅接受文本消息")
            message.extend(payload)
            if len(message) > MAX_FRAME_BYTES:
                raise AgentError("WebSocket 消息过大")
            if fin:
                try:
                    return message.decode("utf-8")
                except UnicodeDecodeError:
                    raise AgentError("WebSocket 文本编码无效")

    def close(self):
        if self.sock:
            try:
                self.sock.sendall(encode_frame(b"", 0x8))
            except OSError:
                pass
        if self.stream and self.stream is not self:
            try:
                self.stream.close()
            except OSError:
                pass
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass
        self.stream = None
        self.sock = None


class PcAgent:
    def __init__(self, config):
        self.config = dict(config)
        self.server_url = normalize_server_url(config.get("server_url") or config.get("hub_url"))
        self.token = config.get("token") or ""
        self.agent_id = str(config.get("host_id") or config.get("agent_id") or "")
        if not self.agent_id:
            hostname = re.sub(r"[^A-Za-z0-9._-]", "-", socket.gethostname()).strip("-")
            self.agent_id = "pc-" + hostname[:48] if hostname else "pc-local"
        self.host_id = self.agent_id
        self.name = config.get("name") or socket.gethostname()
        self.workspace_root = str(Path(config.get("workspace_root") or Path.home()).expanduser())
        self.heartbeat_interval = max(5, int(config.get("heartbeat_interval", 15)))
        self.reconnect_interval = max(2, int(config.get("reconnect_interval", 5)))
        self.stop_event = threading.Event()
        self.client = HubClient(self.server_url, self.token)
        self.workspaces = []
        self._heartbeat_thread = None

    def base_payload(self):
        return {
            "host_id": self.host_id, "host_label": self.name,
            "mode": "A", "mode_b_expires_at": 0.0,
            "capabilities": {
                "heartbeat": True, "list_workspaces": True,
                "mode_a": True, "mode_b": False,
                "platform": platform.system().lower(), "arch": platform.machine().lower(),
                "version": VERSION, "workspaces": self.workspaces,
            },
            "sessions": [],
            "agent_id": self.agent_id, "name": self.name, "version": VERSION,
            "platform": platform.system().lower(), "arch": platform.machine().lower(),
            "time": utc_now(), "workspaces": self.workspaces,
        }

    def sync_workspaces(self):
        self.workspaces = list_workspaces(self.workspace_root, int(self.config.get("workspace_limit", 50)))
        try:
            self.client.sync(self.base_payload())
        except AgentError:
            # 同步失败不覆盖本地可用状态，下一次心跳会继续重试。
            pass
        return self.workspaces

    def heartbeat_loop(self):
        while not self.stop_event.wait(self.heartbeat_interval):
            try:
                self.client.heartbeat(self.base_payload())
            except AgentError:
                # 心跳失败由 WebSocket 重连与后续心跳恢复，不输出令牌。
                continue

    def handle_message(self, message):
        try:
            data = json.loads(message)
        except ValueError:
            return {"type": "error", "error": {"code": "invalid_json", "message": "消息不是有效 JSON"}}
        if not isinstance(data, dict):
            return {"type": "error", "error": {"code": "invalid_message", "message": "消息必须是对象"}}
        message_type = data.get("type")
        if message_type == "rpc_sync_now":
            self.sync_workspaces()
            return {"type": "rpc_reply", "req_id": data.get("req_id"), "ok": True,
                    "synced": 0, "workspaces": self.workspaces}
        if message_type == "rpc_lock_a":
            return {"type": "rpc_reply", "req_id": data.get("req_id"), "ok": True, "mode": "A"}
        if message_type in ("rpc_unlock_b", "rpc_exec_turn", "rpc_stop_turn"):
            return {"type": "rpc_reply", "req_id": data.get("req_id"), "ok": False,
                    "error": "桌面内置轻量桥接仅支持模式 A 在线同步，不支持远程命令执行"}
        if message_type == "ping":
            return {"type": "pong", "id": data.get("id"), "time": utc_now()}
        if message_type == "rpc":
            method = data.get("method")
            try:
                result = rpc_result(method, data.get("params"), self.config, self.workspaces)
                return {"type": "rpc_result", "id": data.get("id"), "ok": True, "result": result}
            except (AgentError, OSError, ValueError) as exc:
                return {"type": "rpc_result", "id": data.get("id"), "ok": False,
                        "error": {"code": "rpc_failed", "message": str(exc)}}
        if message_type == "hello_ack":
            return None
        return {"type": "error", "error": {"code": "unsupported_type", "message": "不支持的消息类型"}}

    def run_forever(self):
        self.sync_workspaces()
        self._heartbeat_thread = threading.Thread(target=self.heartbeat_loop, name="pc-heartbeat", daemon=True)
        self._heartbeat_thread.start()
        try:
            while not self.stop_event.is_set():
                ws = None
                try:
                    ws = WebSocketClient(self.server_url, self.token).connect()
                    ws.send_json({"type": "hello", **self.base_payload(), "agent": self.base_payload()})
                    while not self.stop_event.is_set():
                        raw = ws.receive_text()
                        reply = self.handle_message(raw)
                        if reply is not None:
                            ws.send_json(reply)
                except (AgentError, OSError):
                    if self.stop_event.is_set():
                        break
                finally:
                    if ws:
                        ws.close()
                self.stop_event.wait(self.reconnect_interval)
        finally:
            self.stop_event.set()
            if self._heartbeat_thread:
                self._heartbeat_thread.join(timeout=2)

    def stop(self):
        self.stop_event.set()


def main(argv=None):
    parser = argparse.ArgumentParser(description="TailAI 本机桥接伴随代理")
    parser.add_argument("--config", help="JSON 配置文件路径")
    parser.add_argument("--server", help="Hub 地址；也可使用 TAILAI_HUB_URL")
    parser.add_argument("--token", help="桥接令牌；建议使用 TAILAI_PC_TOKEN 环境变量")
    parser.add_argument("--workspace-root", help="允许枚举的工作区根目录")
    parser.add_argument("--heartbeat-interval", type=int, help="心跳间隔秒数，最小为 5")
    parser.add_argument("--host-id", help="稳定的本机标识；默认根据主机名生成")
    parser.add_argument("--check-config", action="store_true", help="仅校验配置后退出")
    args = parser.parse_args(argv)
    config = load_config(args.config) if args.config else {}
    token = args.token or os.environ.get("TAILAI_PC_TOKEN") or config.get("token") or ""
    server = args.server or os.environ.get("TAILAI_HUB_URL") or config.get("server_url")
    workspace = args.workspace_root or config.get("workspace_root") or str(Path.home())
    config.update({"server_url": server, "token": token, "workspace_root": workspace})
    if args.heartbeat_interval is not None:
        config["heartbeat_interval"] = args.heartbeat_interval
    if args.host_id is not None:
        config["host_id"] = args.host_id
    try:
        agent = PcAgent(config)
        if args.check_config:
            print(json.dumps({"ok": True, "agent_id": agent.agent_id, "server_url": agent.server_url}, ensure_ascii=False))
            return 0
        agent.run_forever()
    except KeyboardInterrupt:
        return 0
    except AgentError as exc:
        print("伴随代理错误：%s" % exc, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
