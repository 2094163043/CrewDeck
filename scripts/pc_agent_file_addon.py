#!/usr/bin/env python3
"""CrewDeck 本机代理按需只读取件增量插件（纯 Python 标准库）。

本文件既可作为模块被调用（采集 AGY brain 产物、补齐同步载荷、处理只读取件 RPC），
也可作为命令行包装器无损安装到既有的 Windows tailai_pc_agent.py：
原脚本备份为 tailai_pc_agent_core.py，入口脚本仅做透明拦截，其余 Mode B 能力原样交给核心脚本。
"""

import argparse
import base64
import copy
import json
import os
import re
import shutil
import stat
import sys
import threading
import time
from pathlib import Path

MAX_READ_FILE_BYTES = 20971520
MAX_READ_CHUNK_BYTES = 524288
MAX_AGY_ARTIFACTS = 12
MAX_AGY_ARTIFACT_BYTES = 131072
MAX_AGY_SESSION_ARTIFACT_BYTES = 131072

WRAPPER_MARKER = "TAILAI_PC_AGENT_FILE_ADDON_WRAPPER"

_DENIED_DIR_NAMES = {
    '.ssh', '.gnupg', '.aws', '.codex', '.claude', 'appdata',
}
_LIST_SKIP_NAMES = {
    '.git', 'node_modules', '__pycache__', '.venv', '.tailai_uploads',
}
_SESSION_ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,128}$')

_SYNCED_WORKSPACES = set()
_CAPABILITY_ALLOWED_ROOTS = []
_STATE_LOCK = threading.Lock()


class FileRpcError(Exception):
    """可向 Hub 返回的只读取件错误。"""


def _is_reparse_point(info):
    """判断 Windows 重解析点属性。"""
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


def _read_regular_bytes(path, max_bytes):
    """安全读取普通文件，拒绝软链/重解析点/超限文件。"""
    try:
        info = os.lstat(path)
    except OSError as exc:
        raise FileRpcError("文件不可访问") from exc
    if stat.S_ISLNK(info.st_mode) or _is_reparse_point(info) or not stat.S_ISREG(info.st_mode):
        raise FileRpcError("不是普通文件")
    if info.st_size > max_bytes:
        raise FileRpcError("文件超过字节上限")
    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0)
    nofollow = getattr(os, 'O_NOFOLLOW', 0)
    if nofollow:
        flags |= nofollow
    try:
        fd = os.open(str(path), flags)
    except OSError as exc:
        raise FileRpcError("文件无法打开") from exc
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or opened.st_size > max_bytes:
            raise FileRpcError("文件状态不符合读取要求")
        chunks = []
        total = 0
        while True:
            piece = os.read(fd, min(65536, max_bytes - total + 1))
            if not piece:
                break
            total += len(piece)
            if total > max_bytes:
                raise FileRpcError("文件超过字节上限")
            chunks.append(piece)
        return b''.join(chunks), opened
    finally:
        os.close(fd)


def collect_agy_brain_artifacts(native_session_id, home=None):
    """采集 AGY 双 brain 目录下一层 *.md 产物，最多 12 份、总计不超过 128 KiB。

    返回 (artifacts, artifacts_meta, artifacts_omitted) 三元组，与共享代理扫描字段一致。
    """
    session_id = str(native_session_id or '')
    if not _SESSION_ID_RE.fullmatch(session_id):
        return [], [], 0
    home_path = Path(home).expanduser() if home else Path.home()
    roots = [
        home_path / '.gemini' / 'antigravity' / 'brain' / session_id,
        home_path / '.gemini' / 'antigravity-cli' / 'brain' / session_id,
    ]
    artifacts = []
    meta = []
    omitted = 0
    total_bytes = 0
    for root in roots:
        try:
            info = os.lstat(root)
        except OSError:
            continue
        if stat.S_ISLNK(info.st_mode) or _is_reparse_point(info) or not stat.S_ISDIR(info.st_mode):
            continue
        try:
            entries = sorted(os.scandir(root), key=lambda item: (item.name.lower(), item.name))
        except OSError:
            continue
        for entry in entries:
            name = entry.name
            if not name.lower().endswith('.md'):
                continue
            if name.lower() in ('scratch', '.system_generated'):
                continue
            try:
                file_info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if (stat.S_ISLNK(file_info.st_mode) or _is_reparse_point(file_info)
                    or not stat.S_ISREG(file_info.st_mode)):
                continue
            if len(artifacts) >= MAX_AGY_ARTIFACTS:
                omitted += 1
                continue
            if file_info.st_size > MAX_AGY_ARTIFACT_BYTES:
                omitted += 1
                continue
            remaining = MAX_AGY_SESSION_ARTIFACT_BYTES - total_bytes
            if remaining <= 0 or file_info.st_size > remaining:
                omitted += 1
                continue
            try:
                raw, opened = _read_regular_bytes(
                    entry.path, min(MAX_AGY_ARTIFACT_BYTES, remaining))
            except (FileRpcError, OSError):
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
            mtime = float(opened.st_mtime)
            artifacts.append({
                'name': name,
                'text': text,
                'bytes': len(raw),
                'mtime': mtime,
            })
            meta.append({'name': name, 'bytes': len(raw), 'mtime': mtime})
    return artifacts, meta, omitted


def _register_synced_workspace(value):
    if isinstance(value, str):
        text = value.strip()
        if text and '\x00' not in text:
            with _STATE_LOCK:
                _SYNCED_WORKSPACES.add(text)


def _register_capability_roots(capabilities):
    roots = capabilities.get('allowed_roots')
    if isinstance(roots, str):
        roots = [roots]
    if isinstance(roots, (list, tuple, set)):
        with _STATE_LOCK:
            for item in roots:
                if isinstance(item, str) and item.strip() and '\x00' not in item:
                    _CAPABILITY_ALLOWED_ROOTS.append(item.strip())


def enrich_sync_payload(payload, home=None):
    """为同步载荷补齐只读取件能力声明、工作区白名单与 AGY 会话产物胶囊。"""
    if not isinstance(payload, dict):
        return payload
    try:
        result = copy.deepcopy(payload)
    except Exception:
        result = dict(payload)
    capabilities = result.get('capabilities')
    if not isinstance(capabilities, dict):
        capabilities = {}
        result['capabilities'] = capabilities
    capabilities['read_local_file'] = True
    capabilities['max_read_file_bytes'] = MAX_READ_FILE_BYTES
    _register_capability_roots(capabilities)
    sessions = result.get('sessions')
    if isinstance(sessions, list):
        for session in sessions:
            if not isinstance(session, dict):
                continue
            workspace_dir = session.get('workspace_dir')
            if isinstance(workspace_dir, str) and workspace_dir.strip():
                _register_synced_workspace(workspace_dir)
            engine = str(session.get('engine') or '').strip().lower()
            if engine not in ('agy', 'antigravity', 'antigravity-cli'):
                continue
            if session.get('artifacts'):
                continue
            session_id = session.get('native_session_id') or session.get('session_id')
            artifacts, meta, omitted = collect_agy_brain_artifacts(session_id, home=home)
            if artifacts or 'artifacts' not in session:
                session['artifacts'] = artifacts
                session['artifacts_meta'] = meta
                session['artifacts_omitted'] = omitted
                session['artifact_count'] = len(artifacts)
    return result


def _collection_allowed_roots(allowed_roots):
    roots = []
    if allowed_roots:
        if isinstance(allowed_roots, str):
            roots.append(allowed_roots)
        elif isinstance(allowed_roots, (list, tuple, set)):
            roots.extend(item for item in allowed_roots if isinstance(item, str))
    env_value = os.environ.get('CREWDECK_ALLOWED_ROOTS') or os.environ.get('TAILAI_ALLOWED_ROOTS', '')
    if env_value:
        roots.extend(item for item in env_value.split(os.pathsep) if item.strip())
    with _STATE_LOCK:
        roots.extend(_CAPABILITY_ALLOWED_ROOTS)
        roots.extend(_SYNCED_WORKSPACES)
    roots.append(str(Path.home()))
    return roots


def _resolve_workspace_dir(workspace_dir, allowed_roots=None):
    """校验 workspace_dir 为白名单根目录内的真实普通目录，拒绝磁盘根与敏感目录。"""
    if not isinstance(workspace_dir, str) or not workspace_dir.strip() or '\x00' in workspace_dir:
        raise FileRpcError("workspace_dir 无效")
    path = Path(workspace_dir).expanduser()
    try:
        if not path.is_dir():
            raise FileRpcError("工作区目录不存在")
        resolved = path.resolve(strict=True)
    except OSError as exc:
        raise FileRpcError("工作区目录不可访问") from exc
    if _is_reparse_point(os.lstat(resolved)):
        raise FileRpcError("拒绝重解析点工作区")
    if resolved.parent == resolved:
        raise FileRpcError("拒绝访问磁盘根目录")
    for part in resolved.parts:
        if part.lower() in _DENIED_DIR_NAMES:
            raise FileRpcError("拒绝访问敏感目录")
    for root in _collection_allowed_roots(allowed_roots):
        try:
            root_resolved = Path(root).expanduser().resolve(strict=False)
        except OSError:
            continue
        if _is_within_path(resolved, root_resolved):
            return resolved
    raise FileRpcError("工作区目录不在允许的白名单内")


def _clean_relative_path(raw, allow_empty=False):
    """严格校验相对路径，拒绝盘符、前导斜杠、反斜杠、NUL 与 ..。"""
    if raw is None:
        raw = ''
    if not isinstance(raw, str):
        raise FileRpcError("相对路径无效")
    if len(raw) > 1024 or '\x00' in raw or '\\' in raw:
        raise FileRpcError("相对路径包含非法字符")
    if raw == '':
        if allow_empty:
            return ''
        raise FileRpcError("相对路径不能为空")
    if raw.startswith('/') or re.match(r'^[A-Za-z]:', raw):
        raise FileRpcError("相对路径不得为绝对路径或包含盘符")
    if allow_empty and raw == '.':
        return ''
    parts = raw.split('/')
    for part in parts:
        if part in ('', '.', '..'):
            raise FileRpcError("相对路径包含非法分量")
        if ':' in part:
            raise FileRpcError("相对路径不得包含盘符或冒号")
    return '/'.join(parts)


def _safe_entry_path(base, parts):
    """逐级 lstat 校验路径分量，拒绝符号链接、重解析点与目录逃逸。"""
    current = Path(base)
    info = None
    for index, part in enumerate(parts):
        if part.lower() in _DENIED_DIR_NAMES:
            raise FileRpcError("拒绝访问敏感目录")
        current = current / part
        try:
            info = os.lstat(current)
        except OSError as exc:
            raise FileRpcError("路径不存在") from exc
        if stat.S_ISLNK(info.st_mode) or _is_reparse_point(info):
            raise FileRpcError("拒绝符号链接或重解析点")
        if index < len(parts) - 1 and not stat.S_ISDIR(info.st_mode):
            raise FileRpcError("路径分量不是目录")
    base_resolved = Path(base).resolve()
    try:
        resolved = current.resolve(strict=True)
    except OSError as exc:
        raise FileRpcError("路径不可访问") from exc
    if resolved == base_resolved or not _is_within_path(resolved, base_resolved):
        raise FileRpcError("路径越界")
    if info is None:
        raise FileRpcError("路径无效")
    return current, info


def _handle_list_files(params, allowed_roots):
    workspace = _resolve_workspace_dir(params.get('workspace_dir'), allowed_roots)
    subpath = _clean_relative_path(params.get('subpath', ''), allow_empty=True)
    if subpath:
        target, info = _safe_entry_path(workspace, subpath.split('/'))
        if not stat.S_ISDIR(info.st_mode):
            raise FileRpcError("子路径不是目录")
    else:
        target = workspace
    limit = params.get('limit', 200)
    if isinstance(limit, bool) or not isinstance(limit, int):
        raise FileRpcError("limit 须为整数")
    limit = max(1, min(200, limit))
    try:
        entries = list(os.scandir(target))
    except OSError as exc:
        raise FileRpcError("无法读取目录") from exc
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


def _handle_read_file_chunk(params, allowed_roots):
    workspace = _resolve_workspace_dir(params.get('workspace_dir'), allowed_roots)
    rel_path = _clean_relative_path(params.get('rel_path'), allow_empty=False)
    parts = rel_path.split('/')
    for part in parts:
        if _is_sensitive_file_name(part):
            raise FileRpcError("拒绝读取敏感文件")
    target, info = _safe_entry_path(workspace, parts)
    if not stat.S_ISREG(info.st_mode):
        raise FileRpcError("目标不是普通文件")
    offset = params.get('offset', 0)
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise FileRpcError("offset 须为非负整数")
    length = params.get('length', MAX_READ_CHUNK_BYTES)
    if isinstance(length, bool) or not isinstance(length, int) or length <= 0:
        raise FileRpcError("length 须为正整数")
    length = min(length, MAX_READ_CHUNK_BYTES)
    max_bytes = params.get('max_bytes', MAX_READ_FILE_BYTES)
    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int):
        raise FileRpcError("max_bytes 须为整数")
    max_bytes = min(max_bytes, MAX_READ_FILE_BYTES)
    if max_bytes <= 0:
        raise FileRpcError("max_bytes 无效")
    if info.st_size > max_bytes:
        raise FileRpcError("文件超过读取上限")
    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0)
    nofollow = getattr(os, 'O_NOFOLLOW', 0)
    if nofollow:
        flags |= nofollow
    try:
        fd = os.open(str(target), flags)
    except OSError as exc:
        raise FileRpcError("文件无法打开") from exc
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or opened.st_size > max_bytes:
            raise FileRpcError("文件状态不符合读取要求")
        try:
            os.lseek(fd, offset, os.SEEK_SET)
        except OSError as exc:
            raise FileRpcError("无法定位读取偏移") from exc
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


def handle_file_rpc_message(raw_or_dict, allowed_roots=None):
    """处理只读取件 RPC；非相关消息返回 None，交由核心脚本原样处理。"""
    data = raw_or_dict
    if isinstance(data, (bytes, bytearray)):
        try:
            data = bytes(data).decode('utf-8')
        except UnicodeDecodeError:
            return None
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except ValueError:
            return None
    if not isinstance(data, dict):
        return None
    message_type = data.get('type')
    params = data
    req_id = data.get('req_id', data.get('id'))
    if message_type == 'rpc_list_files':
        action = 'list'
    elif message_type == 'rpc_read_file_chunk':
        action = 'read'
    elif message_type == 'rpc' and data.get('method') in (
            'rpc_list_files', 'list_files', 'rpc_read_file_chunk', 'read_file_chunk'):
        method = data.get('method')
        action = 'list' if method in ('rpc_list_files', 'list_files') else 'read'
        params = data.get('params') if isinstance(data.get('params'), dict) else {}
        req_id = data.get('id', data.get('req_id'))
    else:
        return None
    try:
        if action == 'list':
            result = _handle_list_files(params, allowed_roots)
        else:
            result = _handle_read_file_chunk(params, allowed_roots)
        reply = {'type': 'rpc_reply', 'req_id': req_id, 'ok': True}
        reply.update(result)
        return reply
    except (FileRpcError, OSError, ValueError) as exc:
        return {'type': 'rpc_reply', 'req_id': req_id, 'ok': False, 'error': str(exc)}


def _maybe_enrich_json_value(value):
    """对疑似同步载荷的 JSON 字典执行 enrich_sync_payload。"""
    if not isinstance(value, dict):
        return value
    if not ('capabilities' in value or 'sessions' in value or 'host_id' in value):
        return value
    return enrich_sync_payload(value)


def _maybe_enrich_http_body(body):
    if body is None:
        return body
    is_text = False
    if isinstance(body, str):
        raw = body.encode('utf-8')
        is_text = True
    elif isinstance(body, (bytes, bytearray)):
        raw = bytes(body)
    else:
        return body
    if not raw or len(raw) > 64 * 1024 * 1024:
        return body
    try:
        parsed = json.loads(raw.decode('utf-8'))
    except (ValueError, UnicodeDecodeError):
        return body
    enriched = _maybe_enrich_json_value(parsed)
    if enriched is parsed:
        return body
    try:
        if enriched == parsed:
            return body
    except Exception:
        pass
    out = json.dumps(enriched, ensure_ascii=False).encode('utf-8')
    return out.decode('utf-8') if is_text else out


def _maybe_enrich_ws_payload(message):
    if isinstance(message, str):
        try:
            parsed = json.loads(message)
        except ValueError:
            return message
        enriched = _maybe_enrich_json_value(parsed)
        if enriched is parsed:
            return message
        try:
            if enriched == parsed:
                return message
        except Exception:
            pass
        return json.dumps(enriched, ensure_ascii=False, separators=(',', ':'))
    if isinstance(message, (bytes, bytearray)):
        try:
            parsed = json.loads(bytes(message).decode('utf-8'))
        except (ValueError, UnicodeDecodeError):
            return message
        enriched = _maybe_enrich_json_value(parsed)
        if enriched is parsed:
            return message
        try:
            if enriched == parsed:
                return message
        except Exception:
            pass
        return json.dumps(enriched, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    return message


def _update_content_length(headers, length):
    if headers is None:
        return headers
    if isinstance(headers, dict):
        updated = dict(headers)
        found = False
        for key in list(updated.keys()):
            if str(key).lower() == 'content-length':
                updated[key] = str(length)
                found = True
        if not found:
            updated['Content-Length'] = str(length)
        return updated
    if isinstance(headers, (list, tuple)):
        items = []
        found = False
        for key, value in headers:
            if str(key).lower() == 'content-length':
                items.append((key, str(length)))
                found = True
            else:
                items.append((key, value))
        if not found:
            items.append(('Content-Length', str(length)))
        return items
    return headers


_HTTP_PATCHED = False


def _install_http_hooks():
    global _HTTP_PATCHED
    if _HTTP_PATCHED:
        return
    import http.client

    original_request = http.client.HTTPConnection.request

    def patched_request(self, method, url, body=None, headers=None, *args, **kwargs):
        enriched = _maybe_enrich_http_body(body)
        if enriched is not body:
            body = enriched
            if headers is not None:
                raw_len = len(body.encode('utf-8')) if isinstance(body, str) else len(body)
                headers = _update_content_length(headers, raw_len)
        if headers is None:
            return original_request(self, method, url, body, *args, **kwargs)
        return original_request(self, method, url, body, headers, *args, **kwargs)

    patched_request._tailai_original = original_request
    http.client.HTTPConnection.request = patched_request
    _HTTP_PATCHED = True


def _install_websockets_hooks():
    """兼容 websockets 异步客户端（新老协议类）的收发拦截。"""
    try:
        import websockets  # noqa: F401
    except Exception:
        return
    classes = []
    try:
        from websockets.asyncio.connection import Connection as AsyncConnection
        classes.append(AsyncConnection)
    except Exception:
        pass
    try:
        from websockets.legacy.client import WebSocketClientProtocol
        classes.append(WebSocketClientProtocol)
    except Exception:
        pass
    seen = set()
    for cls in classes:
        if cls in seen:
            continue
        seen.add(cls)
        recv_func = getattr(cls, 'recv', None)
        if callable(recv_func) and not getattr(recv_func, '_tailai_file_patched', False):
            original_recv = recv_func

            async def patched_recv(self, *args, __orig=original_recv, **kwargs):
                while True:
                    message = await __orig(self, *args, **kwargs)
                    reply = handle_file_rpc_message(message)
                    if reply is None:
                        return message
                    payload = json.dumps(reply, ensure_ascii=False, separators=(',', ':'))
                    await self.send(payload)

            patched_recv._tailai_file_patched = True
            cls.recv = patched_recv
        send_func = getattr(cls, 'send', None)
        if callable(send_func) and not getattr(send_func, '_tailai_file_patched', False):
            original_send = send_func

            async def patched_send(self, message, *args, __orig=original_send, **kwargs):
                message = _maybe_enrich_ws_payload(message)
                return await __orig(self, message, *args, **kwargs)

            patched_send._tailai_file_patched = True
            cls.send = patched_send


def install_runtime_hooks():
    """安装运行期透明拦截钩子（幂等）。"""
    _install_http_hooks()
    _install_websockets_hooks()


def _send_sync_reply(connection, reply):
    payload = json.dumps(reply, ensure_ascii=False, separators=(',', ':'))
    for method_name in ('send_json', 'send'):
        method = getattr(connection, method_name, None)
        if callable(method):
            try:
                if method_name == 'send_json':
                    method(reply)
                else:
                    method(payload)
                return
            except Exception:
                continue
    for method_name in ('send_text',):
        method = getattr(connection, method_name, None)
        if callable(method):
            try:
                method(payload)
                return
            except Exception:
                continue


def attach_core_module(module):
    """包装核心脚本中的同步 WebSocket 接收、消息分发与同步载荷构造方法。"""
    for value in list(vars(module).values()):
        if not isinstance(value, type) or getattr(value, '__module__', '') != module.__name__:
            continue
        handle = value.__dict__.get('handle_message')
        if callable(handle) and not getattr(handle, '_tailai_file_patched', False):
            original_handle = handle

            def patched_handle(self, message, *args, __orig=original_handle, **kwargs):
                reply = handle_file_rpc_message(message)
                if reply is not None:
                    return reply
                return __orig(self, message, *args, **kwargs)

            patched_handle._tailai_file_patched = True
            value.handle_message = patched_handle
        base_payload = value.__dict__.get('base_payload')
        if callable(base_payload) and not getattr(base_payload, '_tailai_file_patched', False):
            original_base = base_payload

            def patched_base_payload(self, *args, __orig=original_base, **kwargs):
                return enrich_sync_payload(__orig(self, *args, **kwargs))

            patched_base_payload._tailai_file_patched = True
            value.base_payload = patched_base_payload
        for method_name in ('receive_text', 'recv'):
            method = value.__dict__.get(method_name)
            if not callable(method) or getattr(method, '_tailai_file_patched', False):
                continue
            if getattr(method, '__code__', None) and method.__code__.co_flags & 0x80:
                continue

            def patched_receive(self, *args, __orig=method, **kwargs):
                while True:
                    message = __orig(self, *args, **kwargs)
                    reply = handle_file_rpc_message(message)
                    if reply is None:
                        return message
                    _send_sync_reply(self, reply)

            patched_receive._tailai_file_patched = True
            setattr(value, method_name, patched_receive)


WRAPPER_TEMPLATE = '''#!/usr/bin/env python3
"""CrewDeck 本机代理包装入口：由 pc_agent_file_addon.py 生成，仅做透明增量拦截。"""

# TAILAI_PC_AGENT_FILE_ADDON_WRAPPER
import asyncio
import importlib.util
import inspect
import os
import runpy
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import pc_agent_file_addon as _tailai_addon


def _main():
    _tailai_addon.install_runtime_hooks()
    core_path = os.path.join(HERE, "tailai_pc_agent_core.py")
    spec = importlib.util.spec_from_file_location("tailai_pc_agent_core", core_path)
    if spec is None or spec.loader is None:
        raise SystemExit(2)
    core = importlib.util.module_from_spec(spec)
    sys.modules["tailai_pc_agent_core"] = core
    spec.loader.exec_module(core)
    _tailai_addon.attach_core_module(core)
    if hasattr(core, "main"):
        result = core.main()
        if inspect.isawaitable(result):
            result = asyncio.run(result)
        if isinstance(result, int):
            sys.exit(result)
        sys.exit(0)
    runpy.run_path(core_path, run_name="__main__")


if __name__ == "__main__":
    _main()
'''


def install_wrapper(target_path):
    """幂等安装包装器：备份原脚本、复制插件并生成透明入口。"""
    target = Path(target_path).expanduser().resolve()
    if not target.is_file():
        raise FileRpcError("目标脚本不存在：%s" % target)
    content = target.read_text(encoding='utf-8', errors='replace')
    core = target.with_name('tailai_pc_agent_core.py')
    addon_copy = target.with_name('pc_agent_file_addon.py')
    if WRAPPER_MARKER in content:
        if not core.exists():
            raise FileRpcError("检测到包装入口但缺少 tailai_pc_agent_core.py，请手动检查")
        shutil.copy2(Path(__file__).resolve(), addon_copy)
        target.write_text(WRAPPER_TEMPLATE, encoding='utf-8')
        return False
    if not core.exists():
        shutil.copy2(target, core)
    else:
        shutil.copy2(target, core)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    backup = target.with_name('%s.bak-%s' % (target.name, stamp))
    if backup.exists():
        backup = target.with_name('%s.bak-%s-%d' % (target.name, stamp, os.getpid()))
    shutil.copy2(target, backup)
    shutil.copy2(Path(__file__).resolve(), addon_copy)
    target.write_text(WRAPPER_TEMPLATE, encoding='utf-8')
    try:
        os.chmod(target, os.stat(core).st_mode)
    except OSError:
        pass
    return True


def uninstall_wrapper(target_path):
    """卸载包装器并从 tailai_pc_agent_core.py 字节级原样恢复入口脚本。"""
    target = Path(target_path).expanduser().resolve()
    if not target.exists():
        raise FileRpcError("目标脚本不存在：%s" % target)
    core = target.with_name('tailai_pc_agent_core.py')
    content = target.read_text(encoding='utf-8', errors='replace')
    if WRAPPER_MARKER not in content:
        if core.exists():
            return False
        raise FileRpcError("未检测到插件包装入口")
    if not core.exists():
        raise FileRpcError("缺少核心备份文件 tailai_pc_agent_core.py，无法恢复")
    shutil.copy2(core, target)
    return True


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="CrewDeck 本机代理按需只读取件插件安装/卸载器")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--install', metavar='AGENT_PATH', help='安装包装器到既有 tailai_pc_agent.py')
    group.add_argument('--uninstall', metavar='AGENT_PATH', help='卸载包装器并恢复原脚本')
    args = parser.parse_args(argv)
    try:
        if args.install:
            changed = install_wrapper(args.install)
            if changed:
                print("安装完成：已生成包装入口与 tailai_pc_agent_core.py 备份")
            else:
                print("已处于安装状态：已刷新插件副本与包装入口")
            return 0
        changed = uninstall_wrapper(args.uninstall)
        if changed:
            print("卸载完成：已从 tailai_pc_agent_core.py 恢复原脚本")
        else:
            print("未检测到已安装的包装器，无需卸载")
        return 0
    except (FileRpcError, OSError) as exc:
        print("操作失败：%s" % exc, file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
