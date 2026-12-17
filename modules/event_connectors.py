"""事件触发与高频连接器引擎（webhook / IMAP 增量 / Web 盯守 / relay 钩子）。

设计要点：
- 外连一律先过 validate_safe_public_url 的严格 SSRF 防护（回环/私网/链路本地/
  保留段/Tailscale 100.64.0.0/10 全部拦截，支持注入 resolver 便于离线单测）；
- webhook 支持 HMAC-SHA256 或 Bearer Token 恒定时间验签；
- web_watch 支持无头 chromium 渲染回退（--dump-dom，20 秒硬超时）；
- IMAP 走只读模式（readonly=True）按 last_uid 增量拉新，绝不删改邮件；
- 外发邮件仅由审批闸门批准后调用的受控执行器完成，未审批不外发；
- EventTriggerManager 复刻 relay_engine.py 的 can_claim 防双槽重复轮询模式。
"""
from __future__ import annotations

import asyncio
import difflib
import hashlib
import hmac
import html as html_module
import json
import logging
import os
import re
import smtplib
import socket
import subprocess
import time
from email import message_from_bytes
from email.header import decode_header, make_header
from email.message import EmailMessage
from ipaddress import ip_address, ip_network
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from . import config

# 合法的触发器类型：webhook 即时回调，其余由后台 tick 轮询驱动。
VALID_TRIGGER_TYPES = ('webhook', 'email_imap', 'web_watch', 'relay_hook')

# SSRF 禁止网段：回环 / 私网 / 链路本地(含云元数据) / Tailscale CGNAT / 保留段。
_FORBIDDEN_V4_NETS = (
    ip_network('0.0.0.0/8'),        # 未指定地址
    ip_network('10.0.0.0/8'),       # 私网
    ip_network('100.64.0.0/10'),    # Tailscale CGNAT
    ip_network('127.0.0.0/8'),      # 回环
    ip_network('169.254.0.0/16'),   # 链路本地（含 169.254.169.254 云元数据）
    ip_network('172.16.0.0/12'),    # 私网
    ip_network('192.0.0.0/24'),     # IETF 保留
    ip_network('192.168.0.0/16'),   # 私网
    ip_network('198.18.0.0/15'),    # 基准测试保留
    ip_network('224.0.0.0/4'),      # 组播
    ip_network('240.0.0.0/4'),      # 保留段
)
_FORBIDDEN_V6_NETS = (
    ip_network('::1/128'),                 # IPv6 回环
    ip_network('::/128'),                  # 未指定地址
    ip_network('::ffff:0:0/96'),           # IPv4 映射地址
    ip_network('fe80::/10'),               # IPv6 链路本地
    ip_network('fc00::/7'),                # IPv6 私网
    ip_network('ff00::/8'),                # IPv6 组播
) + tuple(ip_network(value.strip(), strict=False) for value in
            (os.environ.get('HUB_EVENT_FORBIDDEN_NETWORKS') or '').split(',') if value.strip())

# webhook 验签允许的请求头（按顺序取第一个非空值）。
SIGNATURE_HEADERS = ('x-hub-signature-256', 'x-signature-256', 'signature')

# 无头渲染与网络请求的硬超时。
CHROMIUM_TIMEOUT_SEC = 20.0
HTTP_FETCH_TIMEOUT_SEC = 15.0

# 变化摘要与邮件摘录限长，防止超长内容撑爆卡片/运行记录。
DIFF_EXCERPT_MAX_CHARS = 300
EMAIL_EXCERPT_MAX_CHARS = 500
WEBHOOK_PAYLOAD_MAX_CHARS = 2000


# ---------------- SSRF 防护 ----------------

def _ip_is_forbidden(addr: Any) -> bool:
    """判断单个解析出的 IP 是否命中禁止网段（含 IPv4 映射地址还原）。"""
    if addr.version == 6 and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    nets = _FORBIDDEN_V6_NETS if addr.version == 6 else _FORBIDDEN_V4_NETS
    return any(addr in net for net in nets)


def _default_resolver(hostname: str) -> list[str]:
    """默认 DNS 解析：getaddrinfo 全记录展开，任一地址命中禁止段即整体拒绝。"""
    infos = socket.getaddrinfo(hostname, None)
    return [info[4][0] for info in infos]


def validate_safe_public_url(url: str, *, resolver: Any = None) -> tuple[bool, str]:
    """严格 SSRF 校验：仅放行解析到公网地址的 http/https URL。

    返回 (ok, reason)；resolver 可注入（返回 IP 字符串或其列表）便于纯离线单测。
    """
    text = str(url or '').strip()
    if not text:
        return False, 'URL 不能为空'
    try:
        parsed = urlsplit(text)
    except ValueError:
        return False, 'URL 解析失败'
    if parsed.scheme.lower() not in ('http', 'https'):
        return False, f'仅允许 http/https 协议，收到 {parsed.scheme or "(空)"}'
    host = (parsed.hostname or '').strip().rstrip('.')
    if not host:
        return False, 'URL 缺少主机名'
    lowered = host.lower()
    if lowered == 'localhost' or lowered.endswith('.localhost'):
        return False, '禁止访问本机地址'
    # 主机本身就是 IP 字面量时直接判定，无需解析。
    try:
        addr = ip_address(host)
    except ValueError:
        addr = None
    if addr is not None:
        if _ip_is_forbidden(addr):
            return False, f'禁止访问内网/保留地址：{host}'
        return True, ''
    resolve = resolver if resolver is not None else _default_resolver
    try:
        raw_ips = resolve(host)
        ip_texts = raw_ips if isinstance(raw_ips, (list, tuple)) else [raw_ips]
    except Exception:
        return False, f'域名解析失败：{host}'
    if not ip_texts:
        return False, f'域名无可用解析记录：{host}'
    for raw in ip_texts:
        try:
            resolved = ip_address(str(raw).strip().strip('[]'))
        except ValueError:
            return False, f'解析结果不是合法 IP：{raw}'
        if _ip_is_forbidden(resolved):
            return False, f'域名解析到内网/保留地址：{host} -> {raw}'
    return True, ''


# ---------------- Webhook 验签 ----------------

def verify_webhook_signature(secret: str, raw_body: bytes,
                             signature_header: str = '', bearer_token: str = '') -> bool:
    """HMAC-SHA256（sha256=<hex>）或 Bearer Token 恒定时间比对；二者都缺则拒绝。"""
    secret_bytes = str(secret or '').encode('utf-8')
    if not secret_bytes:
        return False
    body = raw_body if isinstance(raw_body, (bytes, bytearray)) else str(raw_body or '').encode('utf-8')
    sig = str(signature_header or '').strip()
    if sig:
        match = re.fullmatch(r'sha256=([0-9a-fA-F]{64})', sig, re.IGNORECASE)
        if not match:
            return False
        expected = hmac.new(secret_bytes, bytes(body), hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected, match.group(1).lower())
    token = str(bearer_token or '').strip()
    if token:
        return hmac.compare_digest(token, str(secret))
    return False


# ---------------- 文本规整与变化摘要 ----------------

_TAG_SCRIPT_RE = re.compile(r'<(script|style)\b[^>]*>.*?</\1\s*>', re.IGNORECASE | re.DOTALL)
_TAG_COMMENT_RE = re.compile(r'<!--.*?-->', re.DOTALL)
_TAG_ANY_RE = re.compile(r'<[^>]+>')
_WHITESPACE_RE = re.compile(r'\s+')


def extract_normalized_text(html_text: str) -> str:
    """去除 script/style/HTML 注释/标签并把空白压成单空格，得到规整文本。"""
    text = str(html_text or '')
    text = _TAG_COMMENT_RE.sub(' ', text)
    text = _TAG_SCRIPT_RE.sub(' ', text)
    text = _TAG_ANY_RE.sub(' ', text)
    text = html_module.unescape(text)
    return _WHITESPACE_RE.sub(' ', text).strip()


def compute_text_digest(text: str) -> str:
    """对规整文本计算 SHA-256 十六进制摘要（先折叠空白），作为盯守基线指纹。"""
    flat = _WHITESPACE_RE.sub(' ', str(text or '')).strip()
    return hashlib.sha256(flat.encode('utf-8')).hexdigest()


def build_diff_excerpt(prev_text: str, new_text: str, *, limit: int = DIFF_EXCERPT_MAX_CHARS) -> str:
    """基于 SequenceMatcher 提取新增/替换片段（带少量前文语境），拼成简短变化摘要。"""
    new = str(new_text or '')
    matcher = difflib.SequenceMatcher(None, str(prev_text or ''), new, autojunk=False)
    pieces: list[str] = []
    for tag, _i1, _i2, j1, j2 in matcher.get_opcodes():
        if tag in ('insert', 'replace'):
            # 往前带 20 字符语境，便于人工阅读时定位变化位置。
            start = max(0, j1 - 20)
            piece = new[start:j2].strip()
            if piece:
                pieces.append(piece)
    if not pieces:
        return '内容减少或结构变化'
    excerpt = ' … '.join(pieces)
    if len(excerpt) > limit:
        excerpt = excerpt[: limit - 1].rstrip() + '…'
    return excerpt


# ---------------- Web 盯守 ----------------

def _resolve_chromium_bin(explicit: Any = None) -> str:
    """无头渲染二进制解析：显式参数 > 固化路径 bin/chromium > /tmp/chromium。"""
    candidates: list[str] = []
    if explicit:
        candidates.append(str(explicit))
    candidates.append(str(Path(config.APP_ROOT) / 'bin' / 'chromium'))
    candidates.append('/tmp/chromium')
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return candidate
    return ''


def _fetch_via_chromium(chromium_bin: str, url: str) -> str:
    """调用无头 chromium --dump-dom 抓取渲染后 DOM，20 秒硬超时防挂死。"""
    cmd = [chromium_bin, '--headless', '--no-sandbox', '--disable-gpu',
           f'--timeout={int(CHROMIUM_TIMEOUT_SEC * 1000)}', '--dump-dom', url]
    proc = subprocess.run(cmd, capture_output=True, timeout=CHROMIUM_TIMEOUT_SEC)  # noqa: S603
    if proc.returncode != 0 and not proc.stdout:
        raise RuntimeError(f'chromium 渲染失败（exit={proc.returncode}）')
    return proc.stdout.decode('utf-8', errors='replace')


def _default_fetch(url: str) -> str:
    """默认 httpx 抓取（仅在 SSRF 校验通过后调用）。"""
    import httpx
    resp = httpx.get(url, timeout=HTTP_FETCH_TIMEOUT_SEC, follow_redirects=True,
                     headers={'user-agent': 'crewdeck-web-watch/1.0'})
    resp.raise_for_status()
    return resp.text


def check_web_watch(config_spec: dict, prev_state: Any, *, fetcher: Any = None,
                    chromium_bin: Any = None, resolver: Any = None) -> dict:
    """抓取目标页并与基线对比；首次仅记录基线（或按 trigger_on_first 立即触发）。

    返回 {'ok', 'changed', 'digest', 'diff_excerpt', 'new_state', 'error'}。
    """
    spec = config_spec if isinstance(config_spec, dict) else {}
    url = str(spec.get('url') or '').strip()
    ok, reason = validate_safe_public_url(url, resolver=resolver)
    if not ok:
        return {'ok': False, 'changed': False, 'error': f'SSRF 校验拒绝：{reason}'}
    use_browser = bool(spec.get('use_browser'))
    try:
        if use_browser:
            binary = _resolve_chromium_bin(chromium_bin or spec.get('chromium_bin'))
            if not binary:
                return {'ok': False, 'changed': False, 'error': '未找到可用的 chromium 二进制'}
            raw = _fetch_via_chromium(binary, url)
        else:
            fetch = fetcher if fetcher is not None else _default_fetch
            raw = fetch(url)
    except Exception as exc:
        return {'ok': False, 'changed': False, 'error': f'抓取失败：{exc}'}
    text = extract_normalized_text(raw)
    digest = compute_text_digest(text)
    prev = prev_state if isinstance(prev_state, dict) else {}
    prev_digest = str(prev.get('digest') or '')
    first_time = not prev_digest
    if first_time:
        changed = bool(spec.get('trigger_on_first'))
        diff_excerpt = ''
    else:
        changed = digest != prev_digest
        diff_excerpt = build_diff_excerpt(str(prev.get('text_excerpt') or ''), text) if changed else ''
    new_state = {'digest': digest, 'text_excerpt': text[:200], 'checked_at': time.time()}
    return {'ok': True, 'changed': changed, 'digest': digest,
            'diff_excerpt': diff_excerpt, 'is_baseline': first_time, 'new_state': new_state}


# ---------------- IMAP 增量拉新（只读，绝不删改邮件） ----------------

def _decode_mime_header(value: Any) -> str:
    """解码可能带 RFC2047 编码的邮件头（主题/发件人）。"""
    try:
        return str(make_header(decode_header(str(value or '')))).strip()
    except Exception:
        return str(value or '').strip()


def _extract_plain_excerpt(raw: bytes) -> str:
    """从原始邮件里取第一个 text/plain 非附件部分的纯文本摘录。"""
    try:
        msg = message_from_bytes(raw)
    except Exception:
        return ''
    for part in msg.walk():
        if part.is_multipart():
            continue
        if (part.get_content_type() or '').lower() != 'text/plain':
            continue
        if str(part.get('Content-Disposition') or '').lower().startswith('attachment'):
            continue
        try:
            payload = part.get_payload(decode=True)
            charset = part.get_content_charset() or 'utf-8'
            text = (payload or b'').decode(charset, errors='replace')
        except Exception:
            continue
        text = _WHITESPACE_RE.sub(' ', text).strip()
        if text:
            return text[:EMAIL_EXCERPT_MAX_CHARS]
    return ''


def poll_email_imap(config_spec: dict, secret: Any, prev_state: Any, *,
                    imap_factory: Any = None) -> dict:
    """只读增量拉新邮件：按 last_uid 断点续查，应用发件人/主题过滤后返回摘录。"""
    spec = config_spec if isinstance(config_spec, dict) else {}
    host = str(spec.get('host') or '').strip()
    user = str((secret or {}).get('username') or spec.get('username') or '').strip()
    password = str((secret or {}).get('password') or '')
    if not host or not user or not password:
        return {'ok': False, 'changed': False, 'new_emails': [],
                'error': 'IMAP 配置或凭据不完整（需要 host/username/password）'}
    port = int(spec.get('port') or 993)
    folder = str(spec.get('folder') or 'INBOX')
    prev = prev_state if isinstance(prev_state, dict) else {}
    last_uid = int(prev.get('last_uid') or 0)
    factory = imap_factory if imap_factory is not None else _default_imap_factory
    client = None
    try:
        client = factory(host, port)
        client.login(user, password)
        # 只读模式选中邮箱：服务器侧保证不会改动任何邮件状态（不置已读、不删除）。
        status, _data = client.select(folder, readonly=True)
        if str(status).upper() != 'OK':
            return {'ok': False, 'changed': False, 'new_emails': [],
                    'error': f'邮箱文件夹选择失败：{folder}'}
        search_after = max(1, last_uid + 1)
        status, data = client.uid('search', None, f'UID {search_after}:*'.encode())
        if str(status).upper() != 'OK':
            return {'ok': False, 'changed': False, 'new_emails': [], 'error': 'UID 检索失败'}
        raw_list = data[0] if data and data[0] else b''
        uid_list = sorted(int(x) for x in raw_list.split() if x.strip().isdigit())
        if not last_uid:
            # 首次建基线：只记录最高 UID，不把存量邮件当新邮件推送。
            max_uid = uid_list[-1] if uid_list else 0
            return {'ok': True, 'changed': False, 'new_emails': [], 'is_baseline': True,
                    'last_uid': max_uid, 'new_state': {'last_uid': max_uid}}
        # RFC 3501 规定 n:* 至少命中最后一条：把 <=last_uid 的旧邮件滤掉。
        fresh_uids = [u for u in uid_list if u > last_uid]
        emails: list[dict] = []
        max_seen = last_uid
        sender_filter = str(spec.get('sender_contains') or '').strip().lower()
        subject_filter = str(spec.get('subject_contains') or '').strip().lower()
        limit = int(spec.get('max_fetch') or 20)
        for uid in fresh_uids:
            max_seen = max(max_seen, uid)
            status, fetched = client.uid('fetch', str(uid).encode(), b'(RFC822)')
            if str(status).upper() != 'OK' or not fetched:
                continue
            raw = b''
            for item in fetched:
                if isinstance(item, tuple) and len(item) >= 2:
                    raw = item[1]
                    break
            if not raw:
                continue
            msg = message_from_bytes(raw)
            sender = _decode_mime_header(msg.get('From'))
            subject = _decode_mime_header(msg.get('Subject'))
            if sender_filter and sender_filter not in sender.lower():
                continue
            if subject_filter and subject_filter not in subject.lower():
                continue
            emails.append({'uid': uid, 'from': sender, 'subject': subject,
                           'date': _decode_mime_header(msg.get('Date')),
                           'excerpt': _extract_plain_excerpt(raw)})
            if len(emails) >= limit:
                break
        changed = bool(emails)
        return {'ok': True, 'changed': changed, 'new_emails': emails, 'last_uid': max_seen,
                'new_state': {'last_uid': max_seen}}
    except Exception as exc:
        return {'ok': False, 'changed': False, 'new_emails': [], 'error': f'IMAP 拉取失败：{exc}'}
    finally:
        if client is not None:
            try:
                client.logout()
            except Exception:
                pass


def _default_imap_factory(host: str, port: int):
    """默认 IMAP 工厂：标准库 imaplib 走 IMAP4_SSL。"""
    import imaplib
    return imaplib.IMAP4_SSL(host, port)


# ---------------- 审批后代发邮件执行器 ----------------

def _default_smtp_factory(host: str, port: int):
    """默认 SMTP 工厂：465 端口走 SSL，其余走明文连接后按需 STARTTLS。"""
    if port == 465:
        return smtplib.SMTP_SSL(host, port, timeout=20)
    return smtplib.SMTP(host, port, timeout=20)


def execute_approved_send_email(payload: dict, vault: Any, *,
                                smtp_factory: Any = None, http_client: Any = None) -> dict:
    """审批闸门批准后的受控代发执行器：仅按 credential_ref 从隔离库读取凭据。

    缺少凭据、凭据不完整或收件人为空时返回明确错误；绝不把密钥写日志。
    """
    data = payload if isinstance(payload, dict) else {}
    ref = str(data.get('credential_ref') or '').strip()
    if not ref:
        return {'ok': False, 'error': '缺少 credential_ref，无法定位发信凭据'}
    recipients_raw = data.get('to')
    if isinstance(recipients_raw, str):
        recipients = [recipients_raw.strip()]
    elif isinstance(recipients_raw, (list, tuple)):
        recipients = [str(x).strip() for x in recipients_raw if str(x or '').strip()]
    else:
        recipients = []
    recipients = [r for r in recipients if r]
    if not recipients:
        return {'ok': False, 'error': '缺少收件人（to）'}
    secret = None
    if vault is not None:
        try:
            secret = vault.get_secret(ref)
        except Exception:
            logging.exception('凭据读取失败 (credential_ref=%s)', ref)
    if not isinstance(secret, dict) or not secret:
        return {'ok': False, 'error': f'凭据 {ref} 未配置或已删除'}
    subject = str(data.get('subject') or '(无主题)')
    body = str(data.get('body') or data.get('text') or '')
    kind = str(secret.get('kind') or '').strip().lower()
    # Resend HTTP API 路径：按 kind 或 api_key 字段识别。
    api_key = str(secret.get('api_key') or secret.get('token') or '')
    if kind == 'resend' or (not kind and api_key and not secret.get('host')):
        if not api_key:
            return {'ok': False, 'error': 'Resend 凭据缺少 api_key'}
        url = str(secret.get('api_base') or 'https://api.resend.com/emails')
        from_address = str(secret.get('from_address') or data.get('from_address') or '').strip()
        if not from_address:
            return {'ok': False, 'error': 'Resend 凭据缺少 from_address'}
        client = http_client
        if client is None:
            import httpx
            client = httpx
        try:
            resp = client.post(url, json={'from': from_address, 'to': recipients,
                                          'subject': subject, 'text': body},
                               headers={'Authorization': f'Bearer {api_key}'})
        except Exception as exc:
            return {'ok': False, 'error': f'Resend 请求失败：{exc}'}
        status_code = int(getattr(resp, 'status_code', 0) or 0)
        return {'ok': 200 <= status_code < 300, 'provider': 'resend', 'status_code': status_code}
    # SMTP 路径。
    host = str(secret.get('host') or '').strip()
    if not host:
        return {'ok': False, 'error': 'SMTP 凭据缺少 host'}
    port = int(secret.get('port') or 465)
    username = str(secret.get('username') or '').strip()
    password = str(secret.get('password') or '')
    if not username or not password:
        return {'ok': False, 'error': 'SMTP 凭据缺少 username/password'}
    from_address = str(secret.get('from_address') or data.get('from_address') or username).strip()
    factory = smtp_factory if smtp_factory is not None else _default_smtp_factory
    msg = EmailMessage()
    msg['From'] = from_address
    msg['To'] = ', '.join(recipients)
    msg['Subject'] = subject
    msg.set_content(body)
    smtp = None
    try:
        smtp = factory(host, port)
        if port != 465 and hasattr(smtp, 'starttls'):
            smtp.starttls()
        smtp.login(username, password)
        smtp.send_message(msg)
        return {'ok': True, 'provider': 'smtp', 'host': host, 'recipients': recipients}
    except Exception as exc:
        return {'ok': False, 'error': f'SMTP 发送失败：{exc}'}
    finally:
        if smtp is not None:
            try:
                smtp.quit()
            except Exception:
                pass


# ---------------- 触发器管理器 ----------------

def _compact(text: Any, limit: int) -> str:
    """把任意文本压成单行并限长，防撑爆运行记录。"""
    flat = ' '.join(str(text or '').split())
    return flat[: limit - 1].rstrip() + '…' if len(flat) > limit else flat


def _lower_headers(headers: Any) -> dict[str, str]:
    """把任意头对象（dict / starlette Headers）折叠成小写键的普通字典。"""
    out: dict[str, str] = {}
    try:
        if hasattr(headers, 'items'):
            raw_items = headers.items()
        else:
            raw_items = headers
        for key, value in (raw_items or ()):
            out[str(key).lower()] = str(value)
    except Exception:
        pass
    return out


class EventTriggerManager:
    """事件触发器后台管理器：原子领取 + 轮询执行 + webhook 验签 + 审批执行器注册。

    can_claim 与 relay_engine.py 同款：single 直通，双槽读 router_state.json
    判定 active_slot == 本槽，读取失败一律返回 False 防双槽重复轮询。
    """

    def __init__(self, db: Any, vault: Any, *, runner: Any = None, action_gate: Any = None,
                 spaces_core: Any = None, push_hub: Any = None,
                 runtime_dir: Any = config.HUB_RUNTIME_DIR, slot: str = '',
                 poll_interval: float = 15.0, instance_id: str = '',
                 drain_control: Any = None, fetcher: Any = None, imap_factory: Any = None,
                 smtp_factory: Any = None, http_client: Any = None,
                 chromium_bin: Any = None, url_resolver: Any = None) -> None:
        self.db = db
        self.vault = vault
        self.runner = runner
        self.action_gate = action_gate
        self.spaces_core = spaces_core
        self.push_hub = push_hub
        self.drain_control = drain_control
        self.runtime_dir = Path(runtime_dir) if runtime_dir else None
        self.slot = str(slot or config.HUB_SLOT or 'single')
        try:
            self.poll_interval = max(1.0, float(poll_interval))
        except (TypeError, ValueError):
            self.poll_interval = 15.0
        self.instance_id = str(instance_id or config.HUB_INSTANCE_ID)
        # 依赖注入点：单测可传 fake 抓取/邮件/SMTP 客户端，绝不发起真实外连。
        self._fetcher = fetcher
        self._imap_factory = imap_factory
        self._smtp_factory = smtp_factory
        self._http_client = http_client
        self._chromium_bin = chromium_bin
        self._url_resolver = url_resolver
        # 默认可巡检；允许不经 start() 直接 tick()（兜底补漏入口）。
        self._stopped = False
        self._stop_event: asyncio.Event | None = None
        self._poll_task: asyncio.Task[None] | None = None
        # 把审批后代发执行器登记进闸门（闸门侧自行决定何时放行调用）。
        if action_gate is not None and hasattr(action_gate, 'register_executor'):
            try:
                action_gate.register_executor('send_email', execute_approved_send_email, vault=vault)
            except TypeError:
                # 真实 ActionGateManager 不收 vault 关键字：
                # 退化为闭包绑定凭据库后注册，保证审批后代发链路可用。
                try:
                    action_gate.register_executor(
                        'send_email',
                        lambda payload: execute_approved_send_email(payload, vault))
                except Exception:
                    logging.exception('审批执行器登记失败（send_email）')
            except Exception:
                logging.exception('审批执行器登记失败（send_email）')

    # ---------------- 生命周期 ----------------

    def start(self) -> None:
        """启动后台轮询循环（tick 内部再判 can_claim）。"""
        if self._poll_task is not None and not self._poll_task.done():
            return
        self._stopped = False
        self._stop_event = asyncio.Event()
        self._poll_task = asyncio.create_task(self._poll_loop(), name='event-trigger-loop')

    async def stop(self) -> None:
        """停止后台循环，兼容 DrainControl 排空停机。"""
        self._stopped = True
        if self._stop_event is not None:
            self._stop_event.set()
        task = self._poll_task
        self._poll_task = None
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)

    def _is_draining(self) -> bool:
        """兼容 DrainControl：排空中暂停 tick 但保持循环存活。"""
        dc = self.drain_control
        if dc is None:
            return False
        value = getattr(dc, 'draining', None)
        if callable(value):
            try:
                return bool(value())
            except Exception:
                return False
        return bool(value)

    def can_claim(self) -> bool:
        """仅主槽（single 或 router_state 指向的 blue/green）执行轮询。"""
        if self._stopped:
            return False
        slot = str(self.slot or 'single')
        if slot == 'single':
            return True
        base = self.runtime_dir if self.runtime_dir is not None else config.HUB_RUNTIME_DIR
        state_path = os.environ.get('HUB_ROUTER_STATE_PATH', '')
        path = Path(state_path) if state_path else Path(base) / 'router_state.json'
        try:
            state = json.loads(path.read_text())
            return slot in ('blue', 'green') and state['active_slot'] == slot
        except (OSError, ValueError, KeyError, TypeError):
            return False

    async def _poll_loop(self) -> None:
        """后台轮询循环：每 poll_interval 秒执行一次 tick()，排空中跳过。"""
        stop_event = self._stop_event
        while not self._stopped:
            if not self._is_draining():
                try:
                    await self.tick()
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logging.exception('事件触发器巡检 tick 执行异常')
            if self._stopped:
                break
            try:
                if stop_event is not None:
                    await asyncio.wait_for(stop_event.wait(), timeout=self.poll_interval)
                    break
                await asyncio.sleep(self.poll_interval)
            except asyncio.TimeoutError:
                continue
            except asyncio.CancelledError:
                raise

    # ---------------- 轮询执行 ----------------

    def _trigger_state(self, trigger: dict) -> dict:
        """读取触发器上次持久化的断点状态（web_watch digest / IMAP last_uid）。"""
        state = trigger.get('state')
        if isinstance(state, dict):
            return state
        raw = trigger.get('state_json')
        if isinstance(raw, str) and raw.strip():
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    return parsed
            except ValueError:
                pass
        return {}

    def _save_state(self, trigger_id: str, new_state: Any) -> None:
        """回写触发器断点状态；db 未实现该方法时静默降级（不阻断主流程）。"""
        if not isinstance(new_state, dict) or not new_state:
            return
        save = getattr(self.db, 'update_event_trigger', None)
        if not callable(save):
            return
        try:
            save(trigger_id, state=new_state)
        except Exception:
            logging.exception('触发器状态回写失败 (trigger_id=%s)', trigger_id)

    def _mark_trigger_status(self, trigger_id: str, status: str, *,
                             error: str = '') -> None:
        """回写触发器巡检状态（last_status / last_error）。

        走 update_event_trigger 白名单字段；db 未实现或异常时静默降级，
        不阻断主流程。
        """
        update = getattr(self.db, 'update_event_trigger', None)
        if not callable(update):
            return
        try:
            update(trigger_id, last_status=str(status or ''),
                   last_error=str(error or ''))
        except Exception:
            logging.exception('触发器巡检状态回写失败 (trigger_id=%s)', trigger_id)

    async def _run_polled_trigger(self, trigger: dict) -> dict:
        """执行单条轮询型触发器（web_watch / email_imap），返回检查结果。"""
        tid = str(trigger.get('id') or '')
        ttype = str(trigger.get('trigger_type') or trigger.get('type') or '').strip()
        if ttype not in VALID_TRIGGER_TYPES:
            return {'ok': False, 'error': f'未知触发器类型：{ttype or "(空)"}'}
        if ttype in ('webhook', 'relay_hook'):
            # 事件驱动型：由 handle_webhook 等外部回调触发，轮询中直接跳过。
            return {'ok': True, 'changed': False, 'skipped': True}
        spec = trigger.get('config') if isinstance(trigger.get('config'), dict) else {}
        prev_state = self._trigger_state(trigger)
        if ttype == 'web_watch':
            result = await asyncio.to_thread(
                check_web_watch, spec, prev_state,
                fetcher=self._fetcher, chromium_bin=self._chromium_bin,
                resolver=self._url_resolver)
        else:  # email_imap
            secret = None
            ref = str(spec.get('credential_ref') or f'email_imap:{tid}').strip()
            if self.vault is not None:
                try:
                    secret = self.vault.get_secret(ref)
                except Exception:
                    logging.exception('IMAP 凭据读取失败 (trigger_id=%s)', tid)
            result = await asyncio.to_thread(
                poll_email_imap, spec, secret, prev_state, imap_factory=self._imap_factory)
        return result

    # ---------------- 结果分发 ----------------

    async def _dispatch_trigger_outcome(self, trigger: dict, result: dict, ttype: str) -> None:
        """把触发结果按配置分发：刷新 Space 卡片 > 只读分析 > 推送通知。"""
        spec = trigger.get('config') if isinstance(trigger.get('config'), dict) else {}
        tid = str(trigger.get('id') or '')
        title = '盯守触发' if ttype == 'web_watch' else '新邮件'
        body = _compact(result.get('diff_excerpt') or
                        '；'.join(str(e.get('subject') or '(无主题)')
                                  for e in (result.get('new_emails') or [])) or
                        '检测到变化', 160)
        space_id = str(spec.get('space_id') or trigger.get('space_id') or '').strip()
        if space_id and self.spaces_core is not None:
            # 首选 spaces_core 的监控卡原位刷新契约（真实 SpacesManager）。
            upsert = getattr(self.spaces_core, 'update_or_upsert_watch_card', None)
            if callable(upsert):
                try:
                    upsert(space_id, tid, title, {
                        'url': str(spec.get('url') or ''),
                        'status': title,
                        'last_change': time.strftime('%H:%M'),
                        'excerpt': body,
                    })
                    return
                except Exception:
                    logging.exception('Space 监控卡刷新失败 (trigger_id=%s)', tid)
            # 兼容旧测试桩的 refresh_space_card 契约。
            refresh = getattr(self.spaces_core, 'refresh_space_card', None)
            if callable(refresh):
                try:
                    refresh(space_id, title=title, body=body, trigger_id=tid)
                    return
                except Exception:
                    logging.exception('Space 卡片刷新失败 (trigger_id=%s)', tid)
        target_thread = str(spec.get('target_thread_id') or trigger.get('target_thread_id') or '').strip()
        if target_thread and self.runner is not None and hasattr(self.runner, 'enqueue_turn'):
            prompt = (f'【{title}】触发器 {tid} 检测到新事件，请只读分析以下内容，'
                      f'不要修改任何文件：\n{body}')
            try:
                await self.runner.enqueue_turn(target_thread, prompt, permission_mode='readonly')
                return
            except Exception:
                logging.exception('只读分析触发失败 (trigger_id=%s)', tid)
        if self.push_hub is not None and hasattr(self.push_hub, 'notify_task_event'):
            try:
                self.push_hub.notify_task_event(
                    event_type='event_trigger', scope='cloud', target_id=tid,
                    title=title, body=body, status='triggered',
                    dedup_token=f'event_trigger:{tid}:{result.get("digest") or time.time()}',
                )
            except Exception:
                logging.exception('触发器推送失败 (trigger_id=%s)', tid)

    async def tick(self, now_ts: float | None = None) -> int:
        """主槽轮询：原子领取到期触发器并逐条执行，结束回写状态并释放租约。

        返回本轮处理的触发器条数。
        """
        if self._stopped or not self.can_claim():
            return 0
        claim = getattr(self.db, 'claim_due_event_triggers', None)
        if not callable(claim):
            return 0
        try:
            claimed = claim(self.instance_id)
        except Exception:
            logging.exception('领取到期事件触发器失败')
            return 0
        processed = 0
        for trigger in claimed or []:
            if not isinstance(trigger, dict):
                continue
            tid = str(trigger.get('id') or '')
            ttype = str(trigger.get('trigger_type') or trigger.get('type') or '').strip()
            try:
                result = await self._run_polled_trigger(trigger)
                if result.get('skipped'):
                    continue
                if result.get('ok'):
                    self._save_state(tid, result.get('new_state'))
                    if result.get('changed'):
                        summary = _compact(result.get('diff_excerpt') or
                                           f'{len(result.get("new_emails") or [])} 封新邮件', 300)
                        self._mark_trigger_status(tid, 'triggered')
                        run = self._create_run(tid, ttype, 'triggered', summary=summary)
                        await self._dispatch_trigger_outcome(trigger, result, ttype)
                        # 分发完成后把运行记录收口为 done（接口约定仍保留 update_event_run）。
                        self._update_run(str((run or {}).get('id') or ''), status='done')
                    else:
                        # 基线记录或无变化：只留一条 ok 运行痕迹，便于前端观察。
                        self._mark_trigger_status(tid, 'ok')
                        self._create_run(tid, ttype, 'ok',
                                         summary='基线已记录' if result.get('is_baseline') else '无变化')
                else:
                    self._mark_trigger_status(tid, 'error',
                                              error=str(result.get('error') or '执行失败'))
                    self._create_run(tid, ttype, 'error', summary=str(result.get('error') or '执行失败'))
            except Exception as exc:
                logging.exception('事件触发器执行异常 (trigger_id=%s)', tid)
                self._mark_trigger_status(tid, 'error', error=_compact(exc, 300))
                self._create_run(tid, ttype, 'error', summary=_compact(exc, 300))
            finally:
                release = getattr(self.db, 'release_event_trigger_lease', None)
                if callable(release):
                    try:
                        release(tid, self.instance_id)
                    except Exception:
                        logging.exception('释放触发器租约失败 (trigger_id=%s)', tid)
            processed += 1
        return processed

    def _create_run(self, trigger_id: str, run_type: str, status: str, *,
                    summary: str = '', payload: Any = None) -> dict | None:
        """写入一次触发运行记录；db 异常不阻断主流程。

        自适配两种签名：
        - 真实 db.py：create_event_run(trigger_id, *, status, event_summary,
          payload_excerpt)（无 run_type 列，payload 统一转摘录文本）；
        - 测试假桩：create_event_run(trigger_id, run_type, status, *,
          summary, payload)。
        """
        create = getattr(self.db, 'create_event_run', None)
        if not callable(create):
            return None
        excerpt = '' if payload is None else str(payload)
        try:
            return create(trigger_id, status=status, event_summary=summary,
                          payload_excerpt=excerpt)
        except TypeError:
            pass  # 假桩契约：回退 run_type 位置参数形态重试
        except Exception:
            logging.exception('运行记录写入失败 (trigger_id=%s)', trigger_id)
            return None
        try:
            return create(trigger_id, run_type, status, summary=summary, payload=payload)
        except Exception:
            logging.exception('运行记录写入失败 (trigger_id=%s)', trigger_id)
            return None

    def _update_run(self, run_id: str, **fields: Any) -> None:
        """更新运行记录；db 未实现或异常时静默降级。"""
        update = getattr(self.db, 'update_event_run', None)
        if not callable(update) or not run_id:
            return
        try:
            update(run_id, **fields)
        except Exception:
            logging.exception('运行记录更新失败 (run_id=%s)', run_id)

    # ---------------- Webhook 入口 ----------------

    async def handle_webhook(self, trigger_id: str, raw_body: bytes, headers: Any = None) -> dict:
        """webhook 回调入口：验签（凭据来自隔离库）→ 写运行记录 → 按配置分发。"""
        tid = str(trigger_id or '').strip()
        body = raw_body if isinstance(raw_body, (bytes, bytearray)) else str(raw_body or '').encode('utf-8')
        if not tid:
            return {'ok': False, 'error': '缺少 trigger_id'}
        try:
            trigger = self.db.get_event_trigger(tid)
        except Exception:
            logging.exception('读取 webhook 触发器失败 (trigger_id=%s)', tid)
            return {'ok': False, 'error': '读取触发器失败'}
        if not isinstance(trigger, dict) or not trigger:
            return {'ok': False, 'error': '触发器不存在'}
        spec = trigger.get('config') if isinstance(trigger.get('config'), dict) else {}
        header_map = _lower_headers(headers)
        signature_header = next((header_map.get(h) or '' for h in SIGNATURE_HEADERS if header_map.get(h)), '')
        auth_value = header_map.get('authorization') or ''
        bearer_token = auth_value[7:].strip() if auth_value.lower().startswith('bearer ') else ''
        ref = str(spec.get('credential_ref') or f'webhook:{tid}').strip()
        secret_value = ''
        if self.vault is not None:
            try:
                secret = self.vault.get_secret(ref)
            except Exception:
                logging.exception('webhook 凭据读取失败 (trigger_id=%s)', tid)
                secret = None
            if isinstance(secret, dict):
                secret_value = str(secret.get('webhook_secret') or secret.get('secret')
                                   or secret.get('bearer_token') or '')
        if secret_value:
            valid = verify_webhook_signature(secret_value, body, signature_header, bearer_token)
            if not valid:
                self._create_run(tid, 'webhook', 'rejected', summary='签名校验失败')
                return {'ok': False, 'error': '签名校验失败'}
        elif (str(spec.get('signature_mode') or '').strip().lower() in ('hmac', 'bearer', 'required')
              or config.get_access_mode() == 'password'):
            self._create_run(tid, 'webhook', 'rejected', summary='凭据缺失，强制验签被拒绝')
            return {'ok': False, 'error': '凭据缺失，无法完成强制验签'}
        payload_text = body.decode('utf-8', errors='replace')[:WEBHOOK_PAYLOAD_MAX_CHARS]
        summary = ''
        try:
            parsed = json.loads(payload_text) if payload_text.strip() else None
            if isinstance(parsed, dict):
                summary = _compact(parsed.get('title') or parsed.get('text')
                                   or parsed.get('action') or payload_text, 160)
        except ValueError:
            pass
        summary = summary or _compact(payload_text, 160)
        run = self._create_run(tid, 'webhook', 'ok', summary=summary, payload=payload_text)
        await self._dispatch_trigger_outcome(trigger, {'webhook_payload': payload_text}, 'webhook')
        return {'ok': True, 'trigger_id': tid, 'run_id': str((run or {}).get('id') or '')}

    # ---------------- 手动立即测试 ----------------

    async def run_trigger_now(self, trigger_id: str, *, dry_run: bool = False) -> dict:
        """前端「立即测试」：执行一次检查并返回结构化结果；dry_run 不落任何状态。"""
        tid = str(trigger_id or '').strip()
        try:
            trigger = self.db.get_event_trigger(tid)
        except Exception:
            logging.exception('读取触发器失败 (trigger_id=%s)', tid)
            return {'ok': False, 'error': '读取触发器失败'}
        if not isinstance(trigger, dict) or not trigger:
            return {'ok': False, 'error': '触发器不存在'}
        ttype = str(trigger.get('trigger_type') or trigger.get('type') or '').strip()
        spec = trigger.get('config') if isinstance(trigger.get('config'), dict) else {}
        checks: list[dict] = [{'item': 'trigger_type', 'ok': True, 'detail': ttype or '(空)'}]
        if ttype not in VALID_TRIGGER_TYPES:
            return {'ok': False, 'trigger_id': tid,
                    'checks': [{'item': 'trigger_type', 'ok': False, 'detail': f'未知类型：{ttype}'}]}
        url = str(spec.get('url') or '').strip()
        if url:
            url_ok, reason = validate_safe_public_url(url, resolver=self._url_resolver)
            checks.append({'item': 'ssrf_check', 'ok': url_ok, 'detail': reason or '通过'})
        if ttype == 'webhook':
            has_secret = False
            if self.vault is not None:
                try:
                    has_secret = bool(self.vault.get_secret(
                        str(spec.get('credential_ref') or f'webhook:{tid}')))
                except Exception:
                    has_secret = False
            checks.append({'item': 'credential', 'ok': True,
                           'detail': '已配置验签凭据' if has_secret else '未配置凭据（开放验签）'})
            checks.append({'item': 'mode', 'ok': True,
                           'detail': 'webhook 由外部 HTTP 回调驱动，可在配置的回调地址发送测试事件'})
            return {'ok': True, 'trigger_id': tid, 'dry_run': dry_run, 'checks': checks}
        result = await self._run_polled_trigger(trigger)
        checks.append({'item': ttype, 'ok': bool(result.get('ok')),
                       'detail': str(result.get('error') or
                                     ('检测到变化' if result.get('changed') else
                                      '基线已记录' if result.get('is_baseline') else '无变化'))})
        ok = bool(result.get('ok'))
        if ok and not dry_run:
            self._save_state(tid, result.get('new_state'))
            if result.get('changed'):
                summary = _compact(result.get('diff_excerpt') or
                                   f'{len(result.get("new_emails") or [])} 封新邮件', 300)
                run = self._create_run(tid, ttype, 'triggered', summary=summary)
                await self._dispatch_trigger_outcome(trigger, result, ttype)
                self._update_run(str((run or {}).get('id') or ''), status='done')
            else:
                self._create_run(tid, ttype, 'ok',
                                 summary='基线已记录' if result.get('is_baseline') else '无变化')
        return {'ok': ok, 'trigger_id': tid, 'dry_run': dry_run, 'checks': checks,
                'changed': bool(result.get('changed')), 'result': {
                    'digest': result.get('digest'), 'diff_excerpt': result.get('diff_excerpt'),
                    'new_emails': result.get('new_emails') or []}}
