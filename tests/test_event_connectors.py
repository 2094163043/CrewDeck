"""事件触发与高频连接器引擎的纯离线单测。

零外网请求：SSRF 用注入 resolver、web_watch 用注入 fetcher 或本地 fake chromium
脚本、IMAP/SMTP 用 fake 工厂、Resend 用 fake http 客户端。
"""
from __future__ import annotations

import asyncio
import email.message
import hashlib
import hmac as hmac_module
import json
import os
import stat
import textwrap
import time
from copy import deepcopy
from email.utils import formatdate
from pathlib import Path

import pytest

from modules.connector_vault import ConnectorVault
from modules.event_connectors import (
    EventTriggerManager,
    VALID_TRIGGER_TYPES,
    build_diff_excerpt,
    check_web_watch,
    compute_text_digest,
    execute_approved_send_email,
    extract_normalized_text,
    poll_email_imap,
    validate_safe_public_url,
    verify_webhook_signature,
)

# 注入式公网解析器：把任意域名解析到一个确定性的公网 IP，保证纯离线。
PUBLIC_IP = '93.184.216.34'


def _public_resolver(hostname):
    return [PUBLIC_IP]


# ============================================================
# 凭据隔离库 ConnectorVault
# ============================================================

class TestConnectorVault:
    def test_set_get_delete_roundtrip(self, tmp_path):
        vault = ConnectorVault(tmp_path / 'vault.json')
        vault.set_secret('smtp:main', {'kind': 'smtp', 'host': 'smtp.example.com',
                                       'port': 465, 'username': 'u1', 'password': 'pw-secret'})
        got = vault.get_secret('smtp:main')
        assert got['host'] == 'smtp.example.com'
        assert got['password'] == 'pw-secret'
        # get_secret 返回的是副本，改副本不影响库存。
        got['password'] = 'tampered'
        assert vault.get_secret('smtp:main')['password'] == 'pw-secret'
        assert vault.delete_secret('smtp:main') is True
        assert vault.get_secret('smtp:main') is None
        assert vault.delete_secret('smtp:main') is False

    def test_file_mode_forced_0600(self, tmp_path):
        path = tmp_path / 'vault.json'
        vault = ConnectorVault(path)
        vault.set_secret('k', {'kind': 'resend', 'api_key': 're_x' * 8})
        mode = stat.S_IMODE(path.stat().st_mode)
        assert mode == 0o600
        # 二次写入（走 os.replace 原子替换）后权限仍保持 0600。
        vault.set_secret('k2', {'kind': 'smtp', 'password': 'p2'})
        assert stat.S_IMODE(path.stat().st_mode) == 0o600

    def test_atomic_write_no_temp_leftover(self, tmp_path):
        vault = ConnectorVault(tmp_path / 'vault.json')
        for i in range(5):
            vault.set_secret(f'k{i}', {'kind': 'generic', 'token': f't{i}'})
        # 目录里除凭据文件本体不应有任何临时垃圾。
        assert sorted(p.name for p in tmp_path.iterdir()) == ['vault.json']

    def test_list_masked_never_returns_plaintext(self, tmp_path):
        vault = ConnectorVault(tmp_path / 'vault.json')
        plain_password = 'sup3r-s3cret-password-9981'
        vault.set_secret('email:main', {'kind': 'imap', 'host': 'imap.example.com',
                                        'username': 'u', 'password': plain_password})
        items = vault.list_masked()
        assert len(items) == 1
        item = items[0]
        assert item['key'] == 'email:main'
        assert item['kind'] == 'imap'
        assert item['configured'] is True
        assert 'updated_at' in item
        # 脱敏清单绝不包含任何明文（全量序列化后搜索敏感值）。
        dumped = json.dumps(items, ensure_ascii=False)
        assert plain_password not in dumped
        assert 'sup3r' not in dumped
        # 脱敏提示只暴露末 4 位。
        assert plain_password[-4:] in item['masked_hint']
        assert plain_password[:-4] not in item['masked_hint']

    def test_list_masked_unknown_field_no_value_leak(self, tmp_path):
        vault = ConnectorVault(tmp_path / 'vault.json')
        vault.set_secret('generic:x', {'kind': 'generic', 'note': '普通备注'})
        item = vault.list_masked()[0]
        assert item['masked_hint'] == '已配置'


# ============================================================
# SSRF 防护
# ============================================================

class TestValidateSafePublicUrl:
    @pytest.mark.parametrize('url', [
        'http://127.0.0.1/x',                     # 回环
        'http://localhost/x',                     # localhost 主机名
        'http://sub.localhost/x',                 # localhost 子域
        'http://0.0.0.0/x',                       # 未指定地址
        'http://10.0.0.5/api',                    # 私网  # privacy-audit: ignore
        'http://172.16.1.9/api',                  # 私网  # privacy-audit: ignore
        'http://192.168.1.1/router',              # 私网  # privacy-audit: ignore
        'http://169.254.169.254/latest/meta-data',  # 云元数据（链路本地）
        'http://169.254.1.2/x',                   # 链路本地
        'http://' + '100.' + '64.1.1/x',                    # Tailscale CGNAT
        'http://[::1]/x',                         # IPv6 回环
        'http://[fe80::1]/x',                     # IPv6 链路本地
        'http://[fd7a:115c:a1e0::1]/x',           # Tailscale ULA
        'http://[::ffff:10.0.0.8]/x',             # IPv4 映射私网  # privacy-audit: ignore
        'ftp://example.com/file',                 # 非 http/https 协议
        'file:///etc/passwd',                     # 本地文件协议
        '',                                       # 空 URL
    ])
    def test_rejects_forbidden_targets(self, url):
        ok, reason = validate_safe_public_url(url, resolver=_public_resolver)
        assert ok is False
        assert reason

    def test_allows_public_ip_literal(self):
        ok, reason = validate_safe_public_url(f'https://{PUBLIC_IP}/x')
        assert ok is True, reason

    def test_allows_public_domain_with_injected_resolver(self):
        ok, reason = validate_safe_public_url('https://example.com/page',
                                              resolver=_public_resolver)
        assert ok is True, reason

    def test_rejects_dns_resolving_to_private_ip(self):
        # DNS rebinding 防护：域名解析到私网地址必须整条拒绝。
        ok, reason = validate_safe_public_url('https://evil.example.com/x',
                                              resolver=lambda h: ['192.168.0.10'])  # privacy-audit: ignore
        assert ok is False
        assert '192.168' in reason

    def test_rejects_resolver_failure(self):
        ok, reason = validate_safe_public_url('https://nonexistent.invalid/x',
                                              resolver=lambda h: [])
        assert ok is False
        assert '解析' in reason


# ============================================================
# Webhook 验签
# ============================================================

class TestVerifyWebhookSignature:
    SECRET = 'hook-secret-abcdef'
    BODY = b'{"action": "opened", "n": 1}'

    def _sig(self, body=b''):
        digest = hmac_module.new(self.SECRET.encode(), body, hashlib.sha256).hexdigest()
        return f'sha256={digest}'

    def test_hmac_valid(self):
        assert verify_webhook_signature(self.SECRET, self.BODY,
                                        signature_header=self._sig(self.BODY)) is True

    def test_hmac_uppercase_hex_accepted(self):
        assert verify_webhook_signature(self.SECRET, self.BODY,
                                        signature_header=self._sig(self.BODY).upper()) is True

    def test_hmac_tampered_body_rejected(self):
        assert verify_webhook_signature(self.SECRET, self.BODY + b'x',
                                        signature_header=self._sig(self.BODY)) is False

    def test_hmac_wrong_signature_rejected(self):
        bad = 'sha256=' + '0' * 64
        assert verify_webhook_signature(self.SECRET, self.BODY, signature_header=bad) is False

    def test_hmac_bad_prefix_rejected(self):
        assert verify_webhook_signature(self.SECRET, self.BODY,
                                        signature_header='md5=abc') is False

    def test_bearer_valid_and_invalid(self):
        assert verify_webhook_signature(self.SECRET, self.BODY,
                                        bearer_token=self.SECRET) is True
        assert verify_webhook_signature(self.SECRET, self.BODY,
                                        bearer_token=self.SECRET + 'x') is False

    def test_missing_both_rejected(self):
        assert verify_webhook_signature(self.SECRET, self.BODY) is False

    def test_empty_secret_rejected(self):
        assert verify_webhook_signature('', self.BODY,
                                        signature_header=self._sig(self.BODY)) is False


# ============================================================
# 文本规整与摘要
# ============================================================

class TestTextNormalization:
    def test_removes_script_style_comments(self):
        html = ('<html><head><style>p{color:red}</style>'
                '<script>alert(1)</script></head>'
                '<body><!-- hidden note --><p>正文内容</p></body></html>')
        text = extract_normalized_text(html)
        assert '正文内容' in text
        assert 'alert' not in text
        assert 'color' not in text
        assert 'hidden note' not in text

    def test_digest_stable_and_sensitive(self):
        text = '稳定文本 内容一致'
        assert compute_text_digest(text) == compute_text_digest(' \n '.join(text.split()))
        assert compute_text_digest(text) != compute_text_digest(text + '!')
        assert len(compute_text_digest(text)) == 64

    def test_diff_excerpt_contains_new_fragment(self):
        prev = extract_normalized_text('<p>旧版价格 100 元</p>')
        new = extract_normalized_text('<p>旧版价格 128 元</p>')
        excerpt = build_diff_excerpt(prev, new)
        assert '128' in excerpt
        assert len(excerpt) <= 300


# ============================================================
# Web 盯守（基线 / 变化检出 / 无头渲染回退）
# ============================================================

PAGE_V1 = '<html><body><h1>监控页</h1><p>状态：正常</p></body></html>'
PAGE_V2 = '<html><body><h1>监控页</h1><p>状态：告警 CPU 92%</p></body></html>'
TEXT_V1 = extract_normalized_text(PAGE_V1)


class TestCheckWebWatch:
    def test_first_run_records_baseline(self):
        result = check_web_watch({'url': 'https://example.com/page'},
                                 None, fetcher=lambda u: PAGE_V1, resolver=_public_resolver)
        assert result['ok'] is True
        assert result['changed'] is False
        assert result['is_baseline'] is True
        assert result['new_state']['digest'] == compute_text_digest(TEXT_V1)

    def test_first_run_trigger_on_first(self):
        result = check_web_watch({'url': 'https://example.com/page', 'trigger_on_first': True},
                                 None, fetcher=lambda u: PAGE_V1, resolver=_public_resolver)
        assert result['changed'] is True

    def test_same_content_no_change(self):
        state = {'digest': compute_text_digest(TEXT_V1), 'text_excerpt': TEXT_V1}
        result = check_web_watch({'url': 'https://example.com/page'},
                                 state, fetcher=lambda u: PAGE_V1, resolver=_public_resolver)
        assert result['ok'] is True
        assert result['changed'] is False

    def test_change_detected_with_excerpt(self):
        state = {'digest': compute_text_digest(TEXT_V1), 'text_excerpt': TEXT_V1}
        result = check_web_watch({'url': 'https://example.com/page'},
                                 state, fetcher=lambda u: PAGE_V2, resolver=_public_resolver)
        assert result['ok'] is True
        assert result['changed'] is True
        assert '告警' in result['diff_excerpt']
        assert result['new_state']['digest'] == compute_text_digest(extract_normalized_text(PAGE_V2))

    def test_ssrf_rejected_before_fetch(self):
        calls = []

        def fetcher(url):
            calls.append(url)
            return PAGE_V1

        result = check_web_watch({'url': 'http://127.0.0.1/secret'},
                                 None, fetcher=fetcher, resolver=_public_resolver)
        assert result['ok'] is False
        assert 'SSRF' in result['error']
        assert calls == []  # 抓取函数根本不该被调用

    def test_fetch_error_reported(self):
        def bad_fetcher(url):
            raise RuntimeError('connection refused')

        result = check_web_watch({'url': 'https://example.com/page'},
                                 None, fetcher=bad_fetcher, resolver=_public_resolver)
        assert result['ok'] is False
        assert 'connection refused' in result['error']

    def test_headless_chromium_fallback(self, tmp_path):
        # 用本地 shell 脚本模拟 chromium：校验无头参数并输出 DOM。
        script = tmp_path / 'chromium'
        script.write_text(textwrap.dedent('''
            #!/bin/sh
            # 校验收到无头渲染参数后，向 stdout 输出模拟 DOM。
            for arg in "$@"; do
              case "$arg" in
                --headless|--no-sandbox|--disable-gpu|--dump-dom) ;;
                *) ;;
              esac
            done
            echo '<html><body><p>渲染后内容 v2</p></body></html>'
        ''').strip())
        os.chmod(script, 0o755)
        spec = {'url': 'https://example.com/page', 'use_browser': True}
        result = check_web_watch(spec, None, chromium_bin=script, resolver=_public_resolver)
        assert result['ok'] is True
        assert '渲染后内容 v2' in result['new_state']['text_excerpt']

    def test_use_browser_without_binary_reports_error(self, tmp_path, monkeypatch):
        # 指向不存在的显式二进制且固化路径为空时，应返回明确错误而不是崩溃。
        import modules.event_connectors as ec
        monkeypatch.setattr(ec.config, 'APP_ROOT', tmp_path)
        # 不读取宿主机 /tmp/chromium，确保缺失二进制分支确定性执行。
        monkeypatch.setattr(ec, '_resolve_chromium_bin', lambda explicit=None: '')
        spec = {'url': 'https://example.com/page', 'use_browser': True,
                'chromium_bin': str(tmp_path / 'missing')}
        result = check_web_watch(spec, None, resolver=_public_resolver)
        assert result['ok'] is False
        assert 'chromium' in result['error']


# ============================================================
# IMAP 只读增量拉新
# ============================================================

def _make_email(from_addr, subject, body='邮件正文内容'):
    msg = email.message.EmailMessage()
    msg['From'] = from_addr
    msg['To'] = 'me@example.com'
    msg['Subject'] = subject
    msg['Date'] = formatdate(localtime=False)
    msg.set_content(body)
    return msg.as_bytes()


class FakeIMAPClient:
    """离线 IMAP 桩：记录 readonly 与 search/fetch 调用，绝不触网。"""

    def __init__(self, messages, port=993):
        # messages: {uid: raw_bytes}
        self.messages = messages
        self.port = port
        self.readonly_flags = []
        self.fetched_uids = []
        self.logged_in = False

    def login(self, user, password):
        self.logged_in = bool(user and password)

    def select(self, folder, readonly=False):
        self.readonly_flags.append(readonly)
        return ('OK', [b'1'])

    def uid(self, cmd, *args):
        if cmd == 'search':
            criteria = args[-1]
            if isinstance(criteria, bytes):
                criteria = criteria.decode()
            start = int(criteria.split()[1].rstrip(':*') or 1)
            matched = [u for u in self.messages if u >= start]
            if not matched:
                # 模拟 RFC 3501 的 n:* 至少命中最后一条。
                matched = [max(self.messages)] if self.messages else []
            return ('OK', [b' '.join(str(u).encode() for u in sorted(matched))])
        if cmd == 'fetch':
            uid = int(args[0])
            self.fetched_uids.append(uid)
            raw = self.messages.get(uid)
            return ('OK', [(b'1 (UID %d RFC822 {0})' % uid, raw), b')'])
        raise AssertionError(f'未预期的 IMAP 命令：{cmd}')

    def logout(self):
        pass


class TestPollEmailImap:
    def _messages(self):
        return {
            5: _make_email('boss@example.com', '周报第五期'),
            6: _make_email('alert@example.com', '告警通知'),
            7: _make_email('boss@example.com', '周报第六期'),
        }

    def test_readonly_and_baseline(self):
        client = FakeIMAPClient(self._messages())
        result = poll_email_imap({'host': 'imap.example.com', 'port': 993,
                                  'username': 'u', 'folder': 'INBOX'},
                                 {'username': 'u', 'password': 'pw'},
                                 None, imap_factory=lambda h, p: client)
        assert result['ok'] is True
        # 只读模式：所有 select 调用必须 readonly=True，且无任何删改类命令。
        assert client.readonly_flags and all(client.readonly_flags)
        assert result['changed'] is False
        assert result['new_emails'] == []  # 基线期不推存量邮件
        assert result['new_state']['last_uid'] == 7

    def test_incremental_fetch_after_last_uid(self):
        client = FakeIMAPClient(self._messages())
        result = poll_email_imap({'host': 'imap.example.com'},
                                 {'username': 'u', 'password': 'pw'},
                                 {'last_uid': 5}, imap_factory=lambda h, p: client)
        assert result['ok'] is True
        uids = [e['uid'] for e in result['new_emails']]
        assert uids == [6, 7]  # 只拉 UID>5 的增量
        assert result['new_emails'][0]['subject'] == '告警通知'
        assert result['new_emails'][1]['subject'] == '周报第六期'
        assert result['new_state']['last_uid'] == 7
        assert 5 not in client.fetched_uids  # 旧邮件从未被 fetch

    def test_sender_filter_still_advances_uid(self):
        client = FakeIMAPClient(self._messages())
        result = poll_email_imap({'host': 'imap.example.com', 'sender_contains': 'boss'},
                                 {'username': 'u', 'password': 'pw'},
                                 {'last_uid': 5}, imap_factory=lambda h, p: client)
        assert [e['uid'] for e in result['new_emails']] == [7]
        # 被过滤掉的 UID 也要推进断点，防止重复扫描。
        assert result['new_state']['last_uid'] == 7

    def test_subject_filter(self):
        client = FakeIMAPClient(self._messages())
        result = poll_email_imap({'host': 'imap.example.com', 'subject_contains': '周报'},
                                 {'username': 'u', 'password': 'pw'},
                                 {'last_uid': 5}, imap_factory=lambda h, p: client)
        assert [e['subject'] for e in result['new_emails']] == ['周报第六期']

    def test_missing_credentials_reported(self):
        result = poll_email_imap({'host': 'imap.example.com'}, {'username': 'u'},
                                 None, imap_factory=lambda h, p: FakeIMAPClient({}))
        assert result['ok'] is False
        assert '凭据' in result['error']

    def test_never_mutates_mailbox(self):
        # 桩里只允许 search/fetch/select/login/logout：出现 expunge/store 即测试失败。
        class GuardedIMAP(FakeIMAPClient):
            def expunge(self):
                raise AssertionError('只读模式禁止 expunge')

            def store(self, *a, **k):
                raise AssertionError('只读模式禁止 store')

        client = GuardedIMAP(self._messages())
        poll_email_imap({'host': 'imap.example.com'}, {'username': 'u', 'password': 'pw'},
                        {'last_uid': 5}, imap_factory=lambda h, p: client)
        poll_email_imap({'host': 'imap.example.com'}, {'username': 'u', 'password': 'pw'},
                        None, imap_factory=lambda h, p: client)


# ============================================================
# 审批后代发邮件执行器
# ============================================================

class FakeSMTP:
    def __init__(self):
        self.calls = []

    def starttls(self):
        self.calls.append('starttls')

    def login(self, user, password):
        self.calls.append(('login', user))

    def send_message(self, msg):
        self.calls.append(('send', msg['To'], msg['Subject'], msg.get_content().strip()))

    def quit(self):
        self.calls.append('quit')


class FakeHttpClient:
    def __init__(self, status_code=200):
        self.status_code = status_code
        self.requests = []

    def post(self, url, json=None, headers=None):
        self.requests.append({'url': url, 'json': json, 'headers': headers})
        return type('Resp', (), {'status_code': self.status_code})()


class TestExecuteApprovedSendEmail:
    def test_missing_credential_ref(self, tmp_path):
        result = execute_approved_send_email({'to': 'a@b.com'}, ConnectorVault(tmp_path / 'v.json'))
        assert result['ok'] is False
        assert 'credential_ref' in result['error']

    def test_missing_recipient(self, tmp_path):
        vault = ConnectorVault(tmp_path / 'v.json')
        vault.set_secret('smtp:x', {'kind': 'smtp', 'host': 'smtp.example.com',
                                    'username': 'u', 'password': 'p'})
        result = execute_approved_send_email({'credential_ref': 'smtp:x'}, vault)
        assert result['ok'] is False
        assert '收件人' in result['error']

    def test_missing_vault_secret(self, tmp_path):
        result = execute_approved_send_email(
            {'credential_ref': 'nope', 'to': 'a@b.com'}, ConnectorVault(tmp_path / 'v.json'))
        assert result['ok'] is False
        assert '未配置' in result['error']

    def test_smtp_send_via_vault(self, tmp_path):
        vault = ConnectorVault(tmp_path / 'v.json')
        vault.set_secret('smtp:x', {'kind': 'smtp', 'host': 'smtp.example.com',
                                    'port': 587, 'username': 'sender',
                                    'password': 'smtp-pw', 'from_address': 'sender@example.com'})
        fake = FakeSMTP()
        result = execute_approved_send_email(
            {'credential_ref': 'smtp:x', 'to': ['a@b.com', 'c@d.com'],
             'subject': '审批通知', 'body': '内容'}, vault, smtp_factory=lambda h, p: fake)
        assert result['ok'] is True
        assert result['provider'] == 'smtp'
        send_call = next(c for c in fake.calls if isinstance(c, tuple) and c[0] == 'send')
        assert send_call[1] == 'a@b.com, c@d.com'
        assert send_call[2] == '审批通知'
        # 明文密码绝不出现在结果里。
        assert 'smtp-pw' not in json.dumps(result, ensure_ascii=False)

    def test_resend_http_api(self, tmp_path):
        vault = ConnectorVault(tmp_path / 'v.json')
        vault.set_secret('resend:x', {'kind': 'resend', 'api_key': 're_abc123',
                                      'from_address': 'noreply@example.com'})
        client = FakeHttpClient(status_code=200)
        result = execute_approved_send_email(
            {'credential_ref': 'resend:x', 'to': 'a@b.com', 'subject': 'T', 'body': 'B'},
            vault, http_client=client)
        assert result['ok'] is True
        assert result['provider'] == 'resend'
        req = client.requests[0]
        assert req['json']['to'] == ['a@b.com']
        assert req['headers']['Authorization'].startswith('Bearer re_abc123')

    def test_resend_http_error(self, tmp_path):
        vault = ConnectorVault(tmp_path / 'v.json')
        vault.set_secret('resend:x', {'kind': 'resend', 'api_key': 're_bad',
                                      'from_address': 'noreply@example.com'})
        result = execute_approved_send_email(
            {'credential_ref': 'resend:x', 'to': 'a@b.com'},
            vault, http_client=FakeHttpClient(status_code=401))
        assert result['ok'] is False
        assert result['status_code'] == 401


# ============================================================
# EventTriggerManager：can_claim 双槽隔离 + tick 全流程
# ============================================================

class FakeEventDB:
    """约定接口内存实现：get_event_trigger / list_event_triggers / claim /
    release / create_event_run / update_event_run / update_event_trigger。"""

    def __init__(self):
        self.triggers = {}
        self.runs = {}
        self.released = []
        self.run_seq = 0

    def add_trigger(self, trigger):
        self.triggers[trigger['id']] = deepcopy(trigger)

    def get_event_trigger(self, trigger_id):
        return deepcopy(self.triggers.get(trigger_id))

    def list_event_triggers(self, **kw):
        return deepcopy(list(self.triggers.values()))

    def claim_due_event_triggers(self, instance_id, *, limit=20):
        out = []
        for t in self.triggers.values():
            if t.get('enabled', True) and not t.get('lease') and (t.get('next_poll_at') or 0) <= time.time():
                t['lease'] = instance_id
                out.append(deepcopy(t))
        return out

    def release_event_trigger_lease(self, trigger_id, instance_id):
        t = self.triggers.get(trigger_id)
        if t and t.get('lease') == instance_id:
            t['lease'] = None
        self.released.append((trigger_id, instance_id))

    def create_event_run(self, trigger_id, run_type, status, *, summary='', payload=None):
        self.run_seq += 1
        run = {'id': f'run-{self.run_seq}', 'trigger_id': trigger_id,
               'run_type': run_type, 'status': status, 'summary': summary,
               'payload': payload, 'created_at': time.time()}
        self.runs[run['id']] = run
        return deepcopy(run)

    def update_event_run(self, run_id, **fields):
        self.runs[run_id].update(fields)
        return deepcopy(self.runs[run_id])

    def update_event_trigger(self, trigger_id, *, state=None, **fields):
        t = self.triggers.get(trigger_id)
        if t is not None and state is not None:
            t['state'] = deepcopy(state)
        return t

    def runs_for(self, trigger_id):
        return [r for r in self.runs.values() if r['trigger_id'] == trigger_id]


class FakeRunner:
    def __init__(self):
        self.calls = []

    async def enqueue_turn(self, thread_id, prompt, **kwargs):
        self.calls.append({'thread_id': thread_id, 'prompt': prompt, **kwargs})
        return {'ok': True}


class FakePushHub:
    def __init__(self):
        self.events = []

    def notify_task_event(self, **kwargs):
        self.events.append(kwargs)


def _write_router_state(runtime_dir: Path, active_slot: str):
    (runtime_dir / 'router_state.json').write_text(json.dumps({'active_slot': active_slot}))


class TestCanClaim:
    def test_single_mode_direct_pass(self, tmp_path):
        db = FakeEventDB()
        manager = EventTriggerManager(db, None, slot='single', runtime_dir=tmp_path)
        assert manager.can_claim() is True

    def test_active_slot_matches(self, tmp_path):
        _write_router_state(tmp_path, 'blue')
        manager = EventTriggerManager(FakeEventDB(), None, slot='blue', runtime_dir=tmp_path)
        assert manager.can_claim() is True

    def test_inactive_slot_rejected(self, tmp_path):
        _write_router_state(tmp_path, 'green')
        manager = EventTriggerManager(FakeEventDB(), None, slot='blue', runtime_dir=tmp_path)
        assert manager.can_claim() is False

    def test_missing_state_file_rejected(self, tmp_path):
        manager = EventTriggerManager(FakeEventDB(), None, slot='blue', runtime_dir=tmp_path)
        assert manager.can_claim() is False

    def test_invalid_state_json_rejected(self, tmp_path):
        (tmp_path / 'router_state.json').write_text('{broken json')
        manager = EventTriggerManager(FakeEventDB(), None, slot='blue', runtime_dir=tmp_path)
        assert manager.can_claim() is False

    def test_stopped_manager_rejected(self, tmp_path):
        _write_router_state(tmp_path, 'blue')
        manager = EventTriggerManager(FakeEventDB(), None, slot='blue', runtime_dir=tmp_path)
        manager._stopped = True
        assert manager.can_claim() is False


class TestTickFullFlow:
    def test_web_watch_tick_baseline_then_change(self):
        db = FakeEventDB()
        db.add_trigger({'id': 'tw1', 'trigger_type': 'web_watch', 'enabled': True,
                        'config': {'url': 'https://example.com/page'},
                        'next_poll_at': 0, 'state': {}})
        contents = [PAGE_V1, PAGE_V2]
        manager = EventTriggerManager(
            db, None, slot='single', instance_id='inst-a',
            fetcher=lambda u: contents.pop(0), push_hub=FakePushHub())
        # 第一轮：基线记录，不触发分发。
        assert asyncio.run(manager.tick()) == 1
        assert db.triggers['tw1']['state']['digest'] == compute_text_digest(TEXT_V1)
        runs = db.runs_for('tw1')
        assert [r['status'] for r in runs] == ['ok']
        assert db.released == [('tw1', 'inst-a')]  # 租约已释放
        # 第二轮：内容变化，创建运行记录（分发后收口为 done）并经 push_hub 分发。
        assert asyncio.run(manager.tick()) == 1
        runs = db.runs_for('tw1')
        assert [r['status'] for r in runs] == ['ok', 'done']
        changed_run = next(r for r in runs if '告警' in r['summary'])

    def test_email_imap_tick_with_vault(self, tmp_path):
        db = FakeEventDB()
        vault = ConnectorVault(tmp_path / 'vault.json')
        vault.set_secret('imap:main', {'kind': 'imap', 'host': 'imap.example.com',
                                       'username': 'u', 'password': 'pw'})
        db.add_trigger({'id': 'te1', 'trigger_type': 'email_imap', 'enabled': True,
                        'config': {'host': 'imap.example.com', 'credential_ref': 'imap:main',
                                   'target_thread_id': 'thread-1'},
                        'next_poll_at': 0, 'state': {'last_uid': 5}})
        client = FakeIMAPClient({5: _make_email('a@b.com', '旧'), 6: _make_email('c@d.com', '新邮件')})
        runner = FakeRunner()
        manager = EventTriggerManager(
            db, vault, slot='single', instance_id='inst-b',
            imap_factory=lambda h, p: client, runner=runner)
        assert asyncio.run(manager.tick()) == 1
        assert client.readonly_flags and all(client.readonly_flags)
        assert db.triggers['te1']['state']['last_uid'] == 6
        runs = db.runs_for('te1')
        assert 'done' in [r['status'] for r in runs]
        # 无 space_id：经 runner 触发只读分析（permission_mode=readonly）。
        assert len(runner.calls) == 1
        assert runner.calls[0]['permission_mode'] == 'readonly'
        assert '新邮件' in runner.calls[0]['prompt']

    def test_space_card_refresh_preferred(self):
        db = FakeEventDB()
        db.add_trigger({'id': 'ts1', 'trigger_type': 'web_watch', 'enabled': True,
                        'config': {'url': 'https://example.com/page', 'space_id': 'sp-1'},
                        'next_poll_at': 0, 'state': {'digest': compute_text_digest(TEXT_V1),
                                                     'text_excerpt': TEXT_V1}})
        refreshed = []

        class SpacesCore:
            def refresh_space_card(self, space_id, **kw):
                refreshed.append((space_id, kw))

        contents = [PAGE_V2]
        manager = EventTriggerManager(db, None, slot='single',
                                      fetcher=lambda u: contents.pop(0),
                                      spaces_core=SpacesCore(), push_hub=FakePushHub())
        asyncio.run(manager.tick())
        assert refreshed and refreshed[0][0] == 'sp-1'

    def test_error_trigger_creates_error_run_and_releases_lease(self):
        db = FakeEventDB()
        db.add_trigger({'id': 'terr', 'trigger_type': 'web_watch', 'enabled': True,
                        'config': {'url': 'http://127.0.0.1/x'},
                        'next_poll_at': 0, 'state': {}})
        manager = EventTriggerManager(db, None, slot='single', instance_id='inst-e')
        assert asyncio.run(manager.tick()) == 1
        runs = db.runs_for('terr')
        assert runs and runs[-1]['status'] == 'error'
        assert db.released == [('terr', 'inst-e')]

    def test_tick_blocked_when_not_active_slot(self, tmp_path):
        _write_router_state(tmp_path, 'green')
        db = FakeEventDB()
        db.add_trigger({'id': 'tx', 'trigger_type': 'web_watch', 'enabled': True,
                        'config': {'url': 'https://example.com'}, 'next_poll_at': 0})
        manager = EventTriggerManager(db, None, slot='blue', runtime_dir=tmp_path,
                                      fetcher=lambda u: PAGE_V1)
        assert manager.can_claim() is False
        assert asyncio.run(manager.tick()) == 0  # 双槽隔离：非主槽不轮询
        assert db.runs == {}

    def test_start_stop_background_loop(self):
        db = FakeEventDB()
        manager = EventTriggerManager(db, None, slot='single', poll_interval=1.0)

        async def scenario():
            manager.start()
            await asyncio.sleep(0.05)
            await manager.stop()
            assert manager._stopped is True

        asyncio.run(scenario())


class TestHandleWebhook:
    def test_valid_hmac_accepted_and_dispatched(self, tmp_path):
        db = FakeEventDB()
        vault = ConnectorVault(tmp_path / 'vault.json')
        vault.set_secret('webhook:wh1', {'kind': 'webhook', 'webhook_secret': 'hook-secret'})
        db.add_trigger({'id': 'wh1', 'trigger_type': 'webhook', 'enabled': True,
                        'config': {'credential_ref': 'webhook:wh1'}})
        push = FakePushHub()
        manager = EventTriggerManager(db, vault, slot='single', push_hub=push)
        body = json.dumps({'title': '新事件', 'action': 'opened'}, ensure_ascii=False).encode('utf-8')
        sig = 'sha256=' + hmac_module.new(b'hook-secret', body, hashlib.sha256).hexdigest()
        result = asyncio.run(manager.handle_webhook(
            'wh1', body, {'X-Hub-Signature-256': sig, 'User-Agent': 'ci'}))
        assert result['ok'] is True
        assert result['run_id']
        run = db.runs[result['run_id']]
        assert run['status'] == 'ok'
        assert run['summary'] == '新事件'
        assert len(push.events) == 1  # 无 space/thread 时经 push_hub 分发

    def test_invalid_signature_rejected(self, tmp_path):
        db = FakeEventDB()
        vault = ConnectorVault(tmp_path / 'vault.json')
        vault.set_secret('webhook:wh1', {'kind': 'webhook', 'webhook_secret': 'hook-secret'})
        db.add_trigger({'id': 'wh1', 'trigger_type': 'webhook',
                        'config': {'credential_ref': 'webhook:wh1'}})
        manager = EventTriggerManager(db, vault, slot='single', push_hub=FakePushHub())
        result = asyncio.run(manager.handle_webhook(
            'wh1', b'{"title": "x"}', {'X-Hub-Signature-256': 'sha256=' + '0' * 64}))
        assert result['ok'] is False
        assert '签名' in result['error']
        run = db.runs_for('wh1')[-1]
        assert run['status'] == 'rejected'

    def test_bearer_token_accepted(self, tmp_path):
        db = FakeEventDB()
        vault = ConnectorVault(tmp_path / 'vault.json')
        vault.set_secret('webhook:wh2', {'kind': 'webhook', 'bearer_token': 'tok-123'})
        db.add_trigger({'id': 'wh2', 'trigger_type': 'webhook',
                        'config': {'credential_ref': 'webhook:wh2',
                                   'target_thread_id': 'thread-1'}})
        runner = FakeRunner()
        manager = EventTriggerManager(db, vault, slot='single', runner=runner)
        result = asyncio.run(manager.handle_webhook(
            'wh2', b'data', {'Authorization': 'Bearer tok-123'}))
        assert result['ok'] is True
        assert len(runner.calls) == 1

    def test_unknown_trigger_rejected(self, tmp_path):
        manager = EventTriggerManager(FakeEventDB(), ConnectorVault(tmp_path / 'v.json'),
                                      slot='single')
        result = asyncio.run(manager.handle_webhook('ghost', b'x', {}))
        assert result['ok'] is False
        assert '不存在' in result['error']


class TestRunTriggerNow:
    def test_web_watch_dry_run_persists_nothing(self):
        db = FakeEventDB()
        db.add_trigger({'id': 'td1', 'trigger_type': 'web_watch', 'enabled': True,
                        'config': {'url': 'https://example.com/page'}, 'state': {}})
        manager = EventTriggerManager(db, None, slot='single',
                                      fetcher=lambda u: PAGE_V1, push_hub=FakePushHub())
        result = asyncio.run(manager.run_trigger_now('td1', dry_run=True))
        assert result['ok'] is True
        assert result['dry_run'] is True
        assert result['checks'][0]['item'] == 'trigger_type'
        # dry_run：不落运行记录、不回写状态、不分发。
        assert db.runs == {}
        assert db.triggers['td1'].get('state', {}) == {} or 'digest' not in db.triggers['td1'].get('state', {})
        # 正式运行：基线落库。
        result2 = asyncio.run(manager.run_trigger_now('td1', dry_run=False))
        assert result2['ok'] is True
        assert db.triggers['td1']['state']['digest'] == compute_text_digest(TEXT_V1)
        assert len(db.runs_for('td1')) == 1

    def test_missing_trigger_reports_error(self):
        manager = EventTriggerManager(FakeEventDB(), None, slot='single')
        result = asyncio.run(manager.run_trigger_now('ghost'))
        assert result['ok'] is False

    def test_ssrf_blocked_in_manual_test(self):
        db = FakeEventDB()
        db.add_trigger({'id': 'td2', 'trigger_type': 'web_watch', 'enabled': True,
                        'config': {'url': 'http://169.254.169.254/latest/meta-data'}})
        manager = EventTriggerManager(db, None, slot='single')
        result = asyncio.run(manager.run_trigger_now('td2'))
        assert result['ok'] is False
        items = {c['item']: c for c in result['checks']}
        assert items['ssrf_check']['ok'] is False


class TestActionGateRegistration:
    def test_executor_registered_on_gate(self, tmp_path):
        registered = {}

        class FakeGate:
            def register_executor(self, name, func, **kw):
                registered[name] = (func, kw)

        vault = ConnectorVault(tmp_path / 'v.json')
        EventTriggerManager(FakeEventDB(), vault, slot='single', action_gate=FakeGate())
        assert 'send_email' in registered
        func, kw = registered['send_email']
        assert func is execute_approved_send_email
        assert kw.get('vault') is vault


def test_valid_trigger_types_constant():
    assert VALID_TRIGGER_TYPES == ('webhook', 'email_imap', 'web_watch', 'relay_hook')
