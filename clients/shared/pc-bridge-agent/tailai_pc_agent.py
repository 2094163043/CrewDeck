#!/usr/bin/env python3
"""CrewDeck 本机桥接伴随代理；仅使用 Python 标准库，不提供任意命令执行。"""

import argparse
import base64
import hashlib
import json
import os
import platform
import posixpath
import stat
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
MAX_READ_FILE_BYTES = 20971520
MAX_READ_CHUNK_BYTES = 524288
VERSION = "1.0.0"
USER_AGENT = "CrewDeck-PC-Agent/1.0.0"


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


def _parse_timestamp(value):
    """把秒/毫秒时间戳或 ISO 文本统一转换为秒级浮点时间。"""
    if isinstance(value, bool):
        return 0.0
    if isinstance(value, (int, float)):
        number = float(value)
        if number > 10000000000:
            number = number / 1000.0
        return number if number > 0 else 0.0
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return 0.0
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(text)
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed.timestamp()
        except (ValueError, OverflowError, OSError):
            return 0.0
    return 0.0


def _safe_regular_file(base, parts):
    """逐级检查路径分量，拒绝符号链接并确认最终为普通文件。"""
    current = Path(base)
    for part in parts:
        current = current / part
        try:
            info = os.lstat(current)
        except OSError:
            return None
        if stat.S_ISLNK(info.st_mode):
            return None
    try:
        info = os.lstat(current)
    except OSError:
        return None
    return current if stat.S_ISREG(info.st_mode) else None


def _read_regular_bytes(path, max_bytes):
    """读取普通文件字节；符号链接、非普通文件或超限文件一律拒绝。"""
    try:
        info = os.lstat(path)
    except OSError as exc:
        raise OSError("文件不可访问") from exc
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise OSError("不是普通文件")
    if info.st_size > max_bytes:
        raise ValueError("文件超过字节上限")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    if nofollow:
        flags |= nofollow
    fd = os.open(str(path), flags)
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or opened.st_size > max_bytes:
            raise OSError("文件状态不符合读取要求")
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, min(65536, max_bytes - total + 1))
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError("文件超过字节上限")
            chunks.append(chunk)
        return b"".join(chunks), opened
    finally:
        os.close(fd)


def _iter_jsonl_tail(path, window_bytes=4 * 1024 * 1024):
    """流式解析 JSONL 尾部窗口，容忍损坏行与非 UTF-8 字节。"""
    try:
        info = os.lstat(path)
    except OSError:
        return
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        return
    try:
        with open(path, "rb") as handle:
            size = info.st_size
            if size > window_bytes:
                handle.seek(size - window_bytes)
                if handle.read(1) not in (b"\n", b""):
                    handle.readline()
            while True:
                line = handle.readline()
                if not line:
                    break
                if len(line) > 1024 * 1024:
                    continue
                try:
                    row = json.loads(line.decode("utf-8", errors="replace"))
                except (ValueError, RecursionError):
                    continue
                if isinstance(row, dict):
                    yield row
    except OSError:
        return


_PATH_TOKEN_RE = re.compile(
    r'(?<![A-Za-z0-9_.\-/\\:])'
    r'(?:[A-Za-z]:[\\/][^\s"\'`<>()\[\]{}，。；：、]+'
    r'|/[^\s"\'`<>()\[\]{}，。；：、]+'
    r'|(?:[A-Za-z0-9_.@+\-]+[\\/])*[A-Za-z0-9_.@+\-]+\.[A-Za-z0-9]{1,12})'
    r'(?![A-Za-z0-9_])'
)
_SESSION_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,128}$')
_ENGINE_ALIASES = {
    'agy': 'agy',
    'antigravity': 'agy',
    'antigravity-cli': 'agy',
    'codex': 'codex',
    'claude': 'claude',
}


def _to_slash_path(value):
    return str(value or '').replace("\\", "/")


def _normalize_reference_path(raw, workspace_dir):
    """把引用路径脱敏为工作区相对路径或纯文件名，绝不输出含用户名的绝对路径。"""
    text = str(raw or '').strip().strip('"\'`')
    text = text.rstrip('.,;:，。；：、)]}>')
    if not text or len(text) > 400:
        return None
    lowered = text.lower()
    if lowered.startswith(('http://', 'https://', 'file://', 'data:', 'mailto:')):
        return None
    text = _to_slash_path(text)
    while '//' in text and not re.match(r'^[A-Za-z]:/', text):
        text = text.replace('//', '/')
    workspace = _to_slash_path(workspace_dir).strip().rstrip('/') if workspace_dir else ''
    is_windows_drive = bool(re.match(r'^[A-Za-z]:/', text))
    is_absolute = text.startswith('/') or is_windows_drive
    if is_absolute:
        if workspace:
            ws_cmp = workspace.lower() if re.match(r'^[A-Za-z]:/', workspace) else workspace
            text_cmp = text.lower() if is_windows_drive else text
            if text_cmp == ws_cmp:
                return None
            prefix = ws_cmp.rstrip('/') + '/'
            if text_cmp.startswith(prefix):
                relative = text[len(ws_cmp.rstrip('/')) + 1:]
                relative = posixpath.normpath(relative)
                if (relative and relative != '.' and relative != '..'
                        and not relative.startswith('../')
                        and not relative.startswith('/')
                        and not re.match(r'^[A-Za-z]:', relative)):
                    return relative
        return posixpath.basename(text.rstrip('/')) or None
    relative = posixpath.normpath(text)
    if (not relative or relative in ('.', '..')
            or relative.startswith('../') or relative.startswith('/')
            or re.match(r'^[A-Za-z]:', relative)):
        return posixpath.basename(text.rstrip('/')) or None
    return relative


def _looks_like_reference_path(candidate):
    base = posixpath.basename(_to_slash_path(candidate).rstrip('/'))
    if not base or '.' not in base:
        return False
    extension = base.rsplit('.', 1)[-1]
    return bool(extension) and len(extension) <= 12 and any(ch.isalpha() for ch in extension)


def _reference_kind(path):
    base = posixpath.basename(_to_slash_path(path))
    if '.' in base:
        extension = base.rsplit('.', 1)[-1].lower()
        if re.fullmatch(r'[a-z0-9]{1,12}', extension):
            return extension
    return 'file'


def _collect_reference_strings(value, bucket):
    """递归收集消息文本与工具参数中的字符串，供后续路径抽取。"""
    if len(bucket) >= 400:
        return
    if isinstance(value, str):
        if value.strip():
            bucket.append(value)
        return
    if isinstance(value, dict):
        for key, item in value.items():
            if isinstance(item, str) and str(key) in (
                    'file_path', 'path', 'file', 'filename', 'target_file', 'notebook_path', 'image_path'):
                if item.strip():
                    bucket.append(item)
            else:
                _collect_reference_strings(item, bucket)
        return
    if isinstance(value, list):
        for item in value[:200]:
            _collect_reference_strings(item, bucket)


def _build_referenced_files(sources, workspace_dir):
    """从来源列表中提取去重后的脱敏引用文件清单。"""
    candidates = []
    seen = set()
    for reason, value in sources:
        strings = []
        _collect_reference_strings(value, strings)
        for text in strings:
            raw = text.strip()
            if raw and len(raw) <= 300 and not re.search(r'\s', raw) and ('/' in raw or '\\' in raw or '.' in raw):
                candidates.append((reason, raw))
            for match in _PATH_TOKEN_RE.finditer(text):
                candidates.append((reason, match.group(0)))
    result = []
    for reason, raw in candidates:
        if not _looks_like_reference_path(raw):
            continue
        normalized = _normalize_reference_path(raw, workspace_dir)
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        result.append({
            'path': normalized,
            'kind': _reference_kind(normalized),
            'reason': reason,
        })
        if len(result) >= 40:
            break
    result.sort(key=lambda item: item['path'])
    return result


def _row_workspace(row):
    """从会话记录中读取工作区目录（兼容不同 CLI 的字段命名）。"""
    if not isinstance(row, dict):
        return ''
    for key in ('workspace_dir', 'cwd', 'workspace'):
        value = row.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    payload = row.get('payload')
    if isinstance(payload, dict):
        for key in ('workspace_dir', 'cwd', 'workspace'):
            value = payload.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return ''


def _extract_text_content(value):
    """把 Codex/Claude 的 content 数组或字符串统一拼成纯文本。"""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, list):
        parts = []
        for item in value:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                kind = item.get('type')
                if kind in ('text', 'input_text', 'output_text'):
                    text = item.get('text')
                    if isinstance(text, str):
                        parts.append(text)
        return '\n'.join(part for part in parts if part.strip()).strip()
    return ''


def _tool_event(name, args):
    """生成轻量工具标题，便于前端展示工具步骤而不携带大段参数。"""
    tool_name = str(name or 'tool').strip()[:60] or 'tool'
    title = tool_name
    parsed = args
    if isinstance(args, str):
        try:
            parsed = json.loads(args)
        except ValueError:
            parsed = args
    if isinstance(parsed, dict):
        for key in ('toolSummary', 'summary', 'title', 'description', 'command', 'cmd',
                    'CommandLine', 'path', 'file_path', 'file'):
            value = parsed.get(key)
            if isinstance(value, str) and value.strip():
                title = value.strip().replace('\n', ' ')[:160]
                break
    elif isinstance(parsed, str) and parsed.strip():
        title = parsed.strip().replace('\n', ' ')[:160]
    return {'name': tool_name, 'title': title.strip('"\'')}


def _derive_title(text):
    """从首条用户消息提炼简短标题。"""
    for line in str(text or '').splitlines():
        cleaned = re.sub(r'\s+', ' ', line).strip()
        if cleaned:
            return cleaned[:60] + ('…' if len(cleaned) > 60 else '')
    return '本机对话'


def _append_message(messages, message, max_messages):
    messages.append(message)
    if len(messages) > max_messages:
        del messages[:len(messages) - max_messages]


def _clean_agy_user_text(raw):
    content = raw if isinstance(raw, str) else str(raw or '')
    if '<USER_REQUEST>' in content:
        content = content.split('<USER_REQUEST>', 1)[1].split('</USER_REQUEST>', 1)[0]
    content = content.strip()
    return '' if content == '/compact' else content


def _sanitize_native_id(value):
    cleaned = re.sub(r'[^A-Za-z0-9_-]', '-', str(value or '').strip()).strip('-_')
    return cleaned[:128]


class LocalSessionScanner:
    """只读扫描白名单 CLI 本机会话与会话自身顶层纯文本产物胶囊。"""

    MAX_SESSIONS = 80
    MAX_MESSAGES = 160
    MAX_ARTIFACT_BYTES = 131072
    MAX_SESSION_ARTIFACT_BYTES = 131072
    MAX_SESSION_ARTIFACTS = 12

    def __init__(self, home=None, roots=None, max_sessions=MAX_SESSIONS,
                 max_messages=MAX_MESSAGES, max_artifact_bytes=MAX_ARTIFACT_BYTES,
                 max_session_artifact_bytes=MAX_SESSION_ARTIFACT_BYTES):
        self.home = Path(home).expanduser() if home else Path.home()
        self.roots = self._normalize_roots(self.home, roots)
        self.max_sessions = max(1, int(max_sessions))
        self.max_messages = max(1, int(max_messages))
        self.max_artifact_bytes = max(1, int(max_artifact_bytes))
        self.max_session_artifact_bytes = max(1, int(max_session_artifact_bytes))

    @staticmethod
    def _normalize_roots(home, roots):
        if roots is None:
            return {
                'agy': [
                    home / '.gemini' / 'antigravity-cli' / 'brain',
                    home / '.gemini' / 'antigravity' / 'brain',
                ],
                'codex': [home / '.codex' / 'sessions'],
                'claude': [home / '.claude' / 'projects'],
            }
        result = {'agy': [], 'codex': [], 'claude': []}
        pairs = []
        if isinstance(roots, dict):
            for engine, value in roots.items():
                values = value if isinstance(value, (list, tuple)) else [value]
                for item in values:
                    pairs.append((engine, item))
        else:
            values = roots if isinstance(roots, (list, tuple)) else [roots]
            for item in values:
                if isinstance(item, dict):
                    pairs.append((item.get('engine') or item.get('name') or '',
                                  item.get('path') or item.get('root') or ''))
                elif isinstance(item, (list, tuple)) and len(item) == 2:
                    pairs.append((item[0], item[1]))
                else:
                    pairs.append(('', item))
        for engine, value in pairs:
            if not value:
                continue
            path = Path(value).expanduser()
            key = _ENGINE_ALIASES.get(str(engine).strip().lower(), '')
            if not key:
                text = path.as_posix().lower()
                if 'antigravity' in text or 'gemini' in text:
                    key = 'agy'
                elif 'codex' in text:
                    key = 'codex'
                elif 'claude' in text:
                    key = 'claude'
            if key:
                result[key].append(path)
        return result

    def scan(self):
        """扫描最近活跃会话，返回标准会话列表（含产物与脱敏引用文件）。"""
        candidates = []
        for root in self.roots.get('agy', []):
            self._collect_agy_candidates(root, candidates)
        for root in self.roots.get('codex', []):
            self._collect_jsonl_candidates(root, 'codex', candidates)
        for root in self.roots.get('claude', []):
            self._collect_jsonl_candidates(root, 'claude', candidates)
        candidates.sort(key=lambda item: (-item['mtime'], str(item['path'])))
        sessions = []
        for candidate in candidates[:self.max_sessions]:
            session = self._parse_candidate(candidate)
            if session is not None and session.get('messages'):
                sessions.append(session)
        return sessions

    def _collect_agy_candidates(self, root, candidates):
        try:
            entries = list(os.scandir(root))
        except OSError:
            return
        for entry in entries:
            name = entry.name
            if not _SESSION_ID_RE.fullmatch(name):
                continue
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
                continue
            session_dir = Path(entry.path)
            transcript = _safe_regular_file(
                session_dir, ['.system_generated', 'logs', 'transcript.jsonl'])
            if transcript is None:
                continue
            try:
                transcript_info = os.lstat(transcript)
            except OSError:
                continue
            candidates.append({
                'engine': 'agy',
                'path': transcript,
                'session_dir': session_dir,
                'session_id': name,
                'mtime': float(transcript_info.st_mtime),
            })

    def _collect_jsonl_candidates(self, root, engine, candidates):
        if not root.is_dir():
            return
        for directory, dirs, files in os.walk(str(root), followlinks=False):
            dirs[:] = [name for name in dirs if not os.path.islink(os.path.join(directory, name))]
            for filename in files:
                if not filename.endswith('.jsonl'):
                    continue
                path = Path(directory) / filename
                try:
                    info = os.lstat(path)
                except OSError:
                    continue
                if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
                    continue
                fallback = filename[:-6] if filename.endswith('.jsonl') else filename
                if engine == 'codex':
                    match = re.search(
                        r'([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$',
                        filename)
                    if match:
                        fallback = match.group(1)
                candidates.append({
                    'engine': engine,
                    'path': path,
                    'session_dir': None,
                    'session_id': fallback,
                    'mtime': float(info.st_mtime),
                })

    def _parse_candidate(self, candidate):
        engine = candidate['engine']
        path = candidate['path']
        if engine == 'agy':
            session = self._parse_agy_session(candidate)
        elif engine == 'codex':
            session = self._parse_codex_session(candidate)
        else:
            session = self._parse_claude_session(candidate)
        if session is None:
            return None
        session['source_updated_at'] = candidate['mtime']
        return session

    def _parse_agy_session(self, candidate):
        session_dir = candidate['session_dir']
        session_id = candidate['session_id']
        if not _SESSION_ID_RE.fullmatch(session_id):
            return None
        messages = []
        ref_sources = []
        workspace_dir = ''
        model = ''
        title = ''
        transcript = candidate['path']
        for row in _iter_jsonl_tail(transcript):
            if not workspace_dir:
                workspace_dir = _row_workspace(row)
            kind = row.get('type')
            if kind == 'USER_INPUT':
                content = _clean_agy_user_text(row.get('content'))
                if content:
                    message = {
                        'role': 'user',
                        'content': content,
                        'created_at': _parse_timestamp(row.get('created_at') or row.get('timestamp')),
                    }
                    _append_message(messages, message, self.max_messages)
                    ref_sources.append(('text', content))
                    if not title:
                        title = _derive_title(content)
            elif kind == 'PLANNER_RESPONSE':
                content = str(row.get('content') or '').strip()
                thinking = str(row.get('thinking') or '').strip()
                tool_events = []
                calls = row.get('tool_calls') if isinstance(row.get('tool_calls'), list) else []
                for call in calls[:40]:
                    if not isinstance(call, dict):
                        continue
                    args = call.get('args') if 'args' in call else call.get('arguments')
                    tool_events.append(_tool_event(call.get('name'), args))
                    ref_sources.append(('tool', args if isinstance(args, str)
                                        else json.dumps(args or {}, ensure_ascii=False)))
                if content or thinking or tool_events:
                    message = {
                        'role': 'assistant',
                        'content': content,
                        'created_at': _parse_timestamp(row.get('created_at') or row.get('timestamp')),
                    }
                    if thinking:
                        message['thinking'] = thinking[:24000]
                    if tool_events:
                        message['tool_events'] = tool_events
                    if row.get('model'):
                        message['model'] = str(row.get('model') or '')[:80]
                    _append_message(messages, message, self.max_messages)
                    if content:
                        ref_sources.append(('text', content))
                if row.get('model'):
                    model = str(row.get('model') or '')[:80]
        artifacts, artifacts_meta, omitted = self._scan_artifacts(session_dir, session_id)
        referenced_files = _build_referenced_files(ref_sources, workspace_dir)
        return {
            'engine': 'agy',
            'native_session_id': session_id,
            'title': title or '本机对话',
            'workspace_dir': workspace_dir,
            'model': model,
            'messages': messages,
            'artifacts': artifacts,
            'artifacts_omitted': omitted,
            'artifact_count': len(artifacts),
            'artifacts_meta': artifacts_meta,
            'referenced_files': referenced_files,
        }

    def _parse_codex_session(self, candidate):
        messages = []
        ref_sources = []
        workspace_dir = ''
        model = ''
        title = ''
        session_id = candidate['session_id']
        for row in _iter_jsonl_tail(candidate['path']):
            if not workspace_dir:
                workspace_dir = _row_workspace(row)
            kind = row.get('type')
            payload = row.get('payload') if isinstance(row.get('payload'), dict) else {}
            if kind == 'session_meta':
                raw_id = str(payload.get('id') or row.get('session_id') or '').strip()
                if raw_id:
                    session_id = raw_id
                cwd = payload.get('cwd')
                if isinstance(cwd, str) and cwd.strip():
                    workspace_dir = cwd.strip()
                if payload.get('model'):
                    model = str(payload.get('model') or '')[:80]
            elif kind == 'turn_context':
                cwd = payload.get('cwd')
                if isinstance(cwd, str) and cwd.strip():
                    workspace_dir = cwd.strip()
                if payload.get('model'):
                    model = str(payload.get('model') or '')[:80]
            elif kind == 'event_msg':
                ptype = payload.get('type')
                if ptype in ('user_message', 'agent_message'):
                    text = str(payload.get('message') or payload.get('text') or '').strip()
                    if text:
                        role = 'user' if ptype == 'user_message' else 'assistant'
                        message = {
                            'role': role,
                            'content': text,
                            'created_at': _parse_timestamp(row.get('timestamp') or payload.get('timestamp')),
                        }
                        _append_message(messages, message, self.max_messages)
                        ref_sources.append(('text', text))
                        if role == 'user' and not title:
                            title = _derive_title(text)
            elif kind == 'response_item':
                ptype = payload.get('type')
                if ptype == 'message':
                    role = str(payload.get('role') or '')
                    if role in ('user', 'assistant'):
                        text = _extract_text_content(payload.get('content'))
                        if not text:
                            continue
                        if role == 'user' and (
                                text.startswith('# AGENTS.md instructions')
                                or text.startswith('<permissions instructions>')
                                or text.startswith('<environment_context>')
                                or text.startswith('<user_instructions>')):
                            continue
                        previous = messages[-1] if messages else None
                        if previous and previous.get('role') == role and previous.get('content') == text:
                            continue
                        message = {
                            'role': role,
                            'content': text,
                            'created_at': _parse_timestamp(row.get('timestamp')),
                        }
                        _append_message(messages, message, self.max_messages)
                        ref_sources.append(('text', text))
                        if role == 'user' and not title:
                            title = _derive_title(text)
                elif ptype in ('function_call', 'custom_tool_call'):
                    args = payload.get('arguments') if 'arguments' in payload else payload.get('input')
                    tool = _tool_event(payload.get('name'), args)
                    if messages and messages[-1].get('role') == 'assistant' and not messages[-1].get('content'):
                        messages[-1].setdefault('tool_events', []).append(tool)
                    else:
                        _append_message(messages, {
                            'role': 'assistant',
                            'content': '',
                            'tool_events': [tool],
                            'created_at': _parse_timestamp(row.get('timestamp')),
                        }, self.max_messages)
                    ref_sources.append(('tool', args if isinstance(args, str)
                                        else json.dumps(args or {}, ensure_ascii=False)))
        native_id = _sanitize_native_id(session_id)
        if not native_id or not messages:
            return None
        referenced_files = _build_referenced_files(ref_sources, workspace_dir)
        return {
            'engine': 'codex',
            'native_session_id': native_id,
            'title': title or '本机对话',
            'workspace_dir': workspace_dir,
            'model': model,
            'messages': messages,
            'artifacts': [],
            'artifacts_omitted': 0,
            'artifact_count': 0,
            'artifacts_meta': [],
            'referenced_files': referenced_files,
        }

    def _parse_claude_session(self, candidate):
        messages = []
        ref_sources = []
        workspace_dir = ''
        model = ''
        title = ''
        session_id = candidate['session_id']
        for row in _iter_jsonl_tail(candidate['path']):
            if not workspace_dir:
                workspace_dir = _row_workspace(row)
            raw_sid = str(row.get('sessionId') or row.get('session_id') or '').strip()
            if raw_sid:
                session_id = raw_sid
            kind = row.get('type')
            if kind not in ('user', 'assistant'):
                continue
            if row.get('isMeta') or row.get('isCompactSummary') or row.get('isSidechain'):
                continue
            message = row.get('message') if isinstance(row.get('message'), dict) else {}
            if kind == 'assistant' and str(message.get('model') or '') == '<synthetic>':
                continue
            content = message.get('content')
            text = ''
            tool_events = []
            if isinstance(content, str):
                text = content.strip()
            elif isinstance(content, list):
                text_parts = []
                for part in content:
                    if not isinstance(part, dict):
                        continue
                    ptype = part.get('type')
                    if ptype in ('text', 'input_text', 'output_text'):
                        piece = part.get('text')
                        if isinstance(piece, str):
                            text_parts.append(piece)
                    elif ptype == 'tool_use':
                        args = part.get('input') if 'input' in part else part.get('arguments')
                        tool_events.append(_tool_event(part.get('name'), args))
                        ref_sources.append(('tool', args if isinstance(args, str)
                                            else json.dumps(args or {}, ensure_ascii=False)))
                text = '\n'.join(part for part in text_parts if part.strip()).strip()
            if not text and not tool_events:
                continue
            role = kind
            if role == 'assistant' and message.get('model'):
                model = str(message.get('model') or '')[:80]
            entry = {
                'role': role,
                'content': text,
                'created_at': _parse_timestamp(row.get('timestamp')),
            }
            if tool_events:
                entry['tool_events'] = tool_events
            if role == 'assistant' and message.get('model'):
                entry['model'] = str(message.get('model') or '')[:80]
            _append_message(messages, entry, self.max_messages)
            if text:
                ref_sources.append(('text', text))
                if role == 'user' and not title:
                    title = _derive_title(text)
        native_id = _sanitize_native_id(session_id)
        if not native_id or not messages:
            return None
        referenced_files = _build_referenced_files(ref_sources, workspace_dir)
        return {
            'engine': 'claude',
            'native_session_id': native_id,
            'title': title or '本机对话',
            'workspace_dir': workspace_dir,
            'model': model,
            'messages': messages,
            'artifacts': [],
            'artifacts_omitted': 0,
            'artifact_count': 0,
            'artifacts_meta': [],
            'referenced_files': referenced_files,
        }

    def _scan_artifacts(self, session_dir, session_id):
        """仅扫描 brain/<session_id>/ 顶层普通 .md，严格限制字节并拒绝软链与二进制伪装。"""
        if not _SESSION_ID_RE.fullmatch(str(session_id or '')):
            return [], [], 0
        try:
            info = os.lstat(session_dir)
        except OSError:
            return [], [], 0
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            return [], [], 0
        try:
            entries = sorted(os.scandir(session_dir), key=lambda item: item.name.lower())
        except OSError:
            return [], [], 0
        artifacts = []
        meta = []
        omitted = 0
        total_bytes = 0
        for entry in entries:
            name = entry.name
            if not name.lower().endswith('.md'):
                continue
            if name.lower() in ('scratch', '.system_generated'):
                continue
            if len(artifacts) >= self.MAX_SESSION_ARTIFACTS:
                omitted += 1
                continue
            try:
                file_info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISLNK(file_info.st_mode) or not stat.S_ISREG(file_info.st_mode):
                continue
            if file_info.st_size > self.max_artifact_bytes:
                omitted += 1
                continue
            remaining = self.max_session_artifact_bytes - total_bytes
            if remaining <= 0 or file_info.st_size > remaining:
                omitted += 1
                continue
            path = Path(entry.path)
            try:
                raw, opened = _read_regular_bytes(path, min(self.max_artifact_bytes, remaining))
            except ValueError:
                omitted += 1
                continue
            except OSError:
                omitted += 1
                continue
            if b'\x00' in raw:
                omitted += 1
                continue
            try:
                text = raw.decode('utf-8')
            except UnicodeDecodeError:
                omitted += 1
                continue
            total_bytes += len(raw)
            artifact = {
                'name': name,
                'text': text,
                'bytes': len(raw),
                'mtime': float(opened.st_mtime),
            }
            artifacts.append(artifact)
            meta.append({'name': name, 'bytes': len(raw), 'mtime': float(opened.st_mtime)})
        return artifacts, meta, omitted



_DENIED_DIR_NAMES = {
    '.ssh', '.gnupg', '.aws', '.codex', '.claude', 'appdata',
}
_LIST_SKIP_NAMES = {
    '.git', 'node_modules', '__pycache__', '.venv', '.tailai_uploads',
}


def _is_reparse_point(info):
    """判断 Windows 重解析点属性，避免符号链接或挂载点逃逸。"""
    return bool(getattr(info, 'st_file_attributes', 0) & 0x400)


def _is_sensitive_file_name(name):
    """判断敏感文件名（环境变量文件与私钥/证书容器）。"""
    lowered = str(name or '').lower()
    if lowered == '.env' or lowered.startswith('.env.'):
        return True
    if lowered in ('id_rsa', 'id_ed25519'):
        return True
    return lowered.endswith(('.pem', '.key', '.pfx', '.p12'))


def _is_within_path(child, parent):
    try:
        Path(child).relative_to(Path(parent))
        return True
    except ValueError:
        return False


def _add_root_values(bucket, value):
    if isinstance(value, str):
        text = value.strip()
        if text:
            bucket.append(text)
    elif isinstance(value, dict):
        for item in value.values():
            _add_root_values(bucket, item)
    elif isinstance(value, (list, tuple, set)):
        for item in value:
            _add_root_values(bucket, item)


def _allowed_roots_from_config(config, workspaces, extra_workspace_dirs=None):
    roots = []
    if isinstance(config, dict):
        for key in ('workspace_root', 'allowed_roots', 'allowed_workspaces',
                    'discovered_workspace_dirs'):
            _add_root_values(roots, config.get(key))
    for item in workspaces or []:
        if isinstance(item, dict):
            _add_root_values(roots, item.get('path'))
    _add_root_values(roots, extra_workspace_dirs)
    return roots


def _resolve_workspace_dir(workspace_dir, config, workspaces=None, extra_workspace_dirs=None):
    """校验 workspace_dir 为真实目录且落在白名单根目录内。"""
    if not isinstance(workspace_dir, str) or not workspace_dir.strip() or '\x00' in workspace_dir:
        raise AgentError("workspace_dir 无效")
    path = Path(workspace_dir).expanduser()
    try:
        if not path.is_dir():
            raise AgentError("工作区目录不存在")
        resolved = path.resolve(strict=True)
    except OSError as exc:
        raise AgentError("工作区目录不可访问") from exc
    if _is_reparse_point(os.lstat(resolved)):
        raise AgentError("拒绝重解析点工作区")
    if resolved.parent == resolved:
        raise AgentError("拒绝访问磁盘根目录")
    for part in resolved.parts:
        if part.lower() in _DENIED_DIR_NAMES:
            raise AgentError("拒绝访问敏感目录")
    allowed = _allowed_roots_from_config(config, workspaces, extra_workspace_dirs)
    for root in allowed:
        try:
            root_resolved = Path(root).expanduser().resolve(strict=False)
        except OSError:
            continue
        if _is_within_path(resolved, root_resolved):
            return resolved
    raise AgentError("工作区目录不在允许的白名单内")


def _clean_relative_path(raw, allow_empty=False):
    """规范化并严格校验相对路径分量，拒绝盘符、反斜杠、空路径与 ..。"""
    if raw is None:
        raw = ''
    if not isinstance(raw, str):
        raise AgentError("相对路径无效")
    if len(raw) > 1024 or '\x00' in raw or '\\' in raw:
        raise AgentError("相对路径包含非法字符")
    if raw == '':
        if allow_empty:
            return ''
        raise AgentError("相对路径不能为空")
    if raw.startswith('/') or re.match(r'^[A-Za-z]:', raw):
        raise AgentError("相对路径不得为绝对路径或包含盘符")
    if allow_empty and raw == '.':
        return ''
    parts = raw.split('/')
    for part in parts:
        if part in ('', '.', '..'):
            raise AgentError("相对路径包含非法分量")
        if ':' in part:
            raise AgentError("相对路径不得包含盘符或冒号")
    return '/'.join(parts)


def _safe_entry_path(base, parts):
    """逐级 lstat 校验路径分量，拒绝符号链接、重解析点与越界。"""
    current = Path(base)
    info = None
    for index, part in enumerate(parts):
        if part.lower() in _DENIED_DIR_NAMES:
            raise AgentError("拒绝访问敏感目录")
        current = current / part
        try:
            info = os.lstat(current)
        except OSError as exc:
            raise AgentError("路径不存在") from exc
        if stat.S_ISLNK(info.st_mode) or _is_reparse_point(info):
            raise AgentError("拒绝符号链接或重解析点")
        if index < len(parts) - 1 and not stat.S_ISDIR(info.st_mode):
            raise AgentError("路径分量不是目录")
    base_resolved = Path(base).resolve()
    try:
        resolved = current.resolve(strict=True)
    except OSError as exc:
        raise AgentError("路径不可访问") from exc
    if resolved == base_resolved or not _is_within_path(resolved, base_resolved):
        raise AgentError("路径越界")
    if info is None:
        raise AgentError("路径无效")
    return current, info


def rpc_list_files(agent, params, workspaces=None, extra_workspace_dirs=None):
    """单层列出白名单工作区内的直接子项，目录在前、文件在后。"""
    params = params if isinstance(params, dict) else {}
    workspace = _resolve_workspace_dir(
        params.get('workspace_dir'), agent, workspaces, extra_workspace_dirs)
    subpath = _clean_relative_path(params.get('subpath', ''), allow_empty=True)
    if subpath:
        target, info = _safe_entry_path(workspace, subpath.split('/'))
        if not stat.S_ISDIR(info.st_mode):
            raise AgentError("子路径不是目录")
    else:
        target = workspace
    limit = params.get('limit', 200)
    if isinstance(limit, bool) or not isinstance(limit, int):
        raise AgentError("limit 须为整数")
    limit = max(1, min(200, limit))
    try:
        entries = list(os.scandir(target))
    except OSError as exc:
        raise AgentError("无法读取目录") from exc
    dirs = []
    files = []
    for entry in entries:
        name = entry.name
        lowered = name.lower()
        if lowered in _LIST_SKIP_NAMES or lowered in _DENIED_DIR_NAMES:
            continue
        try:
            entry_info = entry.stat(follow_symlinks=False)
        except OSError:
            continue
        if stat.S_ISLNK(entry_info.st_mode) or _is_reparse_point(entry_info):
            continue
        rel_path = (subpath + '/' + name) if subpath else name
        item = {
            'name': name,
            'rel_path': rel_path,
            'kind': '',
            'size': 0,
            'mtime': float(entry_info.st_mtime),
        }
        if stat.S_ISDIR(entry_info.st_mode):
            item['kind'] = 'dir'
            dirs.append(item)
        elif stat.S_ISREG(entry_info.st_mode):
            if _is_sensitive_file_name(name):
                continue
            item['kind'] = 'file'
            item['size'] = int(entry_info.st_size)
            files.append(item)
    dirs.sort(key=lambda item: (item['name'].lower(), item['name']))
    files.sort(key=lambda item: (item['name'].lower(), item['name']))
    combined = dirs + files
    return {
        'subpath': subpath,
        'entries': combined[:limit],
        'truncated': len(combined) > limit,
    }


def rpc_read_file_chunk(agent, params, workspaces=None, extra_workspace_dirs=None):
    """按偏移分块读取白名单工作区内的普通文件，单块最大 512 KiB。"""
    params = params if isinstance(params, dict) else {}
    workspace = _resolve_workspace_dir(
        params.get('workspace_dir'), agent, workspaces, extra_workspace_dirs)
    rel_path = _clean_relative_path(params.get('rel_path'), allow_empty=False)
    parts = rel_path.split('/')
    for part in parts:
        if _is_sensitive_file_name(part):
            raise AgentError("拒绝读取敏感文件")
    target, info = _safe_entry_path(workspace, parts)
    if not stat.S_ISREG(info.st_mode):
        raise AgentError("目标不是普通文件")
    offset = params.get('offset', 0)
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise AgentError("offset 须为非负整数")
    length = params.get('length', MAX_READ_CHUNK_BYTES)
    if isinstance(length, bool) or not isinstance(length, int) or length <= 0:
        raise AgentError("length 须为正整数")
    length = min(length, MAX_READ_CHUNK_BYTES)
    max_bytes = params.get('max_bytes', MAX_READ_FILE_BYTES)
    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int):
        raise AgentError("max_bytes 须为整数")
    max_bytes = min(max_bytes, MAX_READ_FILE_BYTES)
    if max_bytes <= 0:
        raise AgentError("max_bytes 无效")
    if info.st_size > max_bytes:
        raise AgentError("文件超过读取上限")
    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0)
    nofollow = getattr(os, 'O_NOFOLLOW', 0)
    if nofollow:
        flags |= nofollow
    try:
        fd = os.open(str(target), flags)
    except OSError as exc:
        raise AgentError("文件无法打开") from exc
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or opened.st_size > max_bytes:
            raise AgentError("文件状态不符合读取要求")
        try:
            os.lseek(fd, offset, os.SEEK_SET)
        except OSError as exc:
            raise AgentError("无法定位读取偏移") from exc
        chunks = []
        remaining = length
        while remaining > 0:
            piece = os.read(fd, min(65536, remaining))
            if not piece:
                break
            chunks.append(piece)
            remaining -= len(piece)
        data = b''.join(chunks)
        total_size = int(opened.st_size)
        mtime = float(opened.st_mtime)
    finally:
        os.close(fd)
    return {
        'name': target.name,
        'rel_path': rel_path,
        'total_size': total_size,
        'mtime': mtime,
        'offset': offset,
        'eof': offset + len(data) >= total_size,
        'data_b64': base64.b64encode(data).decode('ascii'),
    }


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
    if method in ("rpc_list_files", "list_files"):
        return rpc_list_files(agent, params)
    if method in ("rpc_read_file_chunk", "read_file_chunk"):
        return rpc_read_file_chunk(agent, params)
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
        self.sessions = []
        scanner = config.get("session_scanner")
        if scanner is not None:
            self.scanner = scanner
        else:
            self.scanner = LocalSessionScanner(
                home=config.get("session_home"),
                roots=config.get("session_roots"),
                max_sessions=int(config.get("session_limit", LocalSessionScanner.MAX_SESSIONS)),
                max_messages=int(config.get("session_message_limit", LocalSessionScanner.MAX_MESSAGES)),
            )
        self._heartbeat_thread = None

    def scan_sessions(self):
        """只读扫描本机白名单会话；扫描异常时回退空列表，避免阻断心跳与工作区同步。"""
        try:
            self.sessions = self.scanner.scan()
        except Exception:
            self.sessions = []
        return self.sessions

    def base_payload(self):
        sessions = self.scan_sessions()
        return {
            "host_id": self.host_id, "host_label": self.name,
            "mode": "A", "mode_b_expires_at": 0.0,
            "capabilities": {
                "heartbeat": True, "list_workspaces": True,
                "read_local_file": True, "max_read_file_bytes": MAX_READ_FILE_BYTES,
                "mode_a": True, "mode_b": False,
                "platform": platform.system().lower(), "arch": platform.machine().lower(),
                "version": VERSION, "workspaces": self.workspaces,
            },
            "sessions": sessions,
            "agent_id": self.agent_id, "name": self.name, "version": VERSION,
            "platform": platform.system().lower(), "arch": platform.machine().lower(),
            "time": utc_now(), "workspaces": self.workspaces,
        }

    def sync_workspaces(self):
        self.workspaces = list_workspaces(self.workspace_root, int(self.config.get("workspace_limit", 50)))
        try:
            # base_payload 会触发 LocalSessionScanner 扫描，使 sync / heartbeat 带出真实本机会话。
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

    def _file_rpc_config(self):
        """汇总工作区根、已发现工作区与会话工作区白名单供只读取件 RPC 使用。"""
        config = dict(self.config)
        discovered = []
        if not self.sessions:
            self.scan_sessions()
        for session in self.sessions or []:
            if isinstance(session, dict):
                ws = session.get('workspace_dir')
                if isinstance(ws, str) and ws.strip():
                    discovered.append(ws.strip())
        for item in self.workspaces or []:
            if isinstance(item, dict):
                ws = item.get('path')
                if isinstance(ws, str) and ws.strip():
                    discovered.append(ws.strip())
        config['discovered_workspace_dirs'] = discovered
        return config

    def _handle_file_rpc(self, data):
        req_id = data.get('req_id')
        message_type = data.get('type')
        try:
            config = self._file_rpc_config()
            if message_type == 'rpc_list_files':
                result = rpc_list_files(config, data, self.workspaces)
            else:
                result = rpc_read_file_chunk(config, data, self.workspaces)
            reply = {'type': 'rpc_reply', 'req_id': req_id, 'ok': True}
            reply.update(result)
            return reply
        except (AgentError, OSError, ValueError) as exc:
            return {'type': 'rpc_reply', 'req_id': req_id, 'ok': False, 'error': str(exc)}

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
        if message_type in ("rpc_list_files", "rpc_read_file_chunk"):
            return self._handle_file_rpc(data)
        if message_type == "ping":
            return {"type": "pong", "id": data.get("id"), "time": utc_now()}
        if message_type == "rpc":
            method = data.get("method")
            try:
                config = (self._file_rpc_config()
                          if method in ("rpc_list_files", "list_files",
                                        "rpc_read_file_chunk", "read_file_chunk")
                          else self.config)
                result = rpc_result(method, data.get("params"), config, self.workspaces)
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
                    hello_payload = self.base_payload()
                    try:
                        ws.send_json({"type": "hello", **hello_payload, "agent": hello_payload})
                    except ValueError:
                        # 会话载荷超出单帧上限时仅握手降级，完整 sessions 仍走 HTTP 同步与心跳。
                        light_payload = dict(hello_payload)
                        light_payload["sessions"] = []
                        ws.send_json({"type": "hello", **light_payload, "agent": light_payload})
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
    parser = argparse.ArgumentParser(description="CrewDeck 本机桥接伴随代理")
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
