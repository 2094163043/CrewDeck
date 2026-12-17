"""副屏只读监工模块单元测试：守卫拦截、脱敏截断、快照契约与优雅降级。"""

from __future__ import annotations

import re
import time

import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from starlette.testclient import TestClient

from modules import monitor_routes as mr
from modules.monitor_routes import (
    MONITOR_RO_COOKIE,
    MONITOR_RO_HEADER,
    build_monitor_snapshot,
    is_monitor_readonly_request,
    mask_email_or_account,
    monitor_readonly_guard_response,
    register_monitor_routes,
    truncate_text,
    _thread_status,
)

# ---------------------------------------------------------------------------
# 造数工具
# ---------------------------------------------------------------------------

LONG_TASK = '这是一个超长子代理任务描述，' * 20   # 远超 90 字
LONG_PROMPT = '接力提示词超长内容，' * 20        # 远超 80 字


def _make_thread(tid, *, title='', running=False, awaiting=False, confirm=False,
                 updated_at=None, queued=0, engine='codex', model='gpt-x',
                 last_status=None, last_started_at=0, last_done_at=0, last_duration_ms=0):
    """构造一条线程快照行，字段名与真实 db 输出对齐。"""
    return {
        'id': tid,
        'title': title or f'会话-{tid}',
        'running': running,
        'awaiting_input': awaiting,
        'inbox_kind': 'needs_confirm' if confirm else '',
        'last_status': last_status or ('running' if running else ('needs_confirm' if confirm else 'idle')),
        'engine': engine,
        'last_engine': engine,
        'model': model,
        'last_model': model,
        'queued_count': queued,
        'updated_at': updated_at if updated_at is not None else time.time(),
        'last_started_at': last_started_at,
        'last_done_at': last_done_at,
        'last_duration_ms': last_duration_ms,
    }


class FakeDb:
    """最小化只读假 db：方法名与真实 db 对齐，便于校验适配逻辑。"""

    def __init__(self, *, threads=None, subagents=None, relays=None,
                 waiting_map=None, approvals=None):
        self.threads = threads or []
        self.subagents = subagents or {}
        self.relays = relays or []
        self.waiting_map = waiting_map or {}
        self.approvals = approvals or []

    def list_threads_with_last_messages(self, limit=100):
        # 真实 db 返回 (threads, last_messages) 元组，保持一致
        return list(self.threads), {}

    def list_running_subagent_runs_for_thread(self, thread_id):
        return list(self.subagents.get(thread_id, []))

    def list_thread_relays(self, *, limit=200):
        return list(self.relays[:limit])

    def list_waiting_relay_summary_map(self):
        return dict(self.waiting_map)

    def list_action_approvals(self, *, status=None, thread_id=None,
                              space_id=None, limit=200):
        if status:
            return [a for a in self.approvals if a.get('status') == status][:limit]
        return list(self.approvals[:limit])


def _make_app(db, static_dir, **register_kwargs):
    """构造与 http_routes 等效的测试应用：只读守卫中间件 + 监工路由 + 写探针。"""
    static_dir = _static_dir(static_dir)  # 确保 monitor.html 存在
    app = FastAPI()

    # 等效只读中间件：写请求先过守卫
    @app.middleware('http')
    async def readonly_guard(request, call_next):
        blocked = monitor_readonly_guard_response(request)
        if blocked is not None:
            return blocked
        return await call_next(request)

    register_monitor_routes(
        app,
        db=db,
        static_dir=static_dir or _static_dir(),
        **register_kwargs,
    )

    # 写操作探针端点：用于验证守卫拦截与主站零误伤
    @app.post('/api/probe-write')
    @app.put('/api/probe-write')
    @app.delete('/api/probe-write')
    async def probe_write():
        return {'ok': True, 'written': True}

    return app


def _static_dir(tmp_path):
    """生成带 monitor.html 的静态目录。"""
    monitor = tmp_path / 'monitor.html'
    monitor.write_text('<html>monitor</html>', encoding='utf-8')
    return tmp_path


@pytest.fixture(autouse=True)
def _clean_lan_env(monkeypatch):
    # 隔离局域网只读环境变量，防止宿主环境串扰用例
    monkeypatch.delenv('TAILAI_MONITOR_READONLY_LAN', raising=False)


@pytest.fixture()
def ro_db():
    """默认只读假 db：一运行线程 + 一待输入线程。"""
    now = time.time()
    return FakeDb(threads=[
        _make_thread('t-run', title='主审会话', running=True, updated_at=now - 30),
        _make_thread('t-wait', title='等待输入', awaiting=True, updated_at=now - 60),
    ])


@pytest.fixture()
def ro_client(ro_db, tmp_path):
    """默认测试客户端（非回环地址，模拟局域网设备）。"""
    app = _make_app(ro_db, static_dir=tmp_path)
    return TestClient(app, client=('192.0.2.77', 50000))


# ---------------------------------------------------------------------------
# 脱敏与截断纯函数
# ---------------------------------------------------------------------------

class TestMaskAndTruncate:
    def test_email_masked(self):
        assert mask_email_or_account('alice.wang@example.com') == 'al***@example.com'

    def test_email_short_local_keeps_one_char(self):
        assert mask_email_or_account('ab@corp.io') == 'a***@corp.io'

    def test_account_keeps_head_tail(self):
        assert mask_email_or_account('zhangsan123') == 'zh***23'

    def test_short_account(self):
        assert mask_email_or_account('abc') == 'a***'

    def test_empty(self):
        assert mask_email_or_account('') == ''
        assert mask_email_or_account(None) == ''

    def test_truncate_flattens_whitespace(self):
        assert truncate_text('a\n  b\tc', 50) == 'a b c'

    def test_truncate_adds_ellipsis(self):
        out = truncate_text('x' * 200, 50)
        assert len(out) <= 50
        assert out.endswith('…')
        assert out.startswith('x' * 49)

    def test_truncate_within_limit_untouched(self):
        assert truncate_text('短文本', 50) == '短文本'

    def test_service_names_match_main_site(self):
        expected = {
            'agy': 'AGY (Gemini)',
            'codex': 'Codex',
            'claude': 'Claude',
            'kimi': 'Kimi Code',
            'glm': 'GLM Coding',
            'workbuddy': 'WorkBuddy 国内',
            'droid': 'Factory Droid',
            'pi': 'Pi Coding Agent',
            'muse': 'Meta Muse',
            'deepseek': 'DeepSeek',
            'openclaw': 'OpenClaw',
            'local': '本地服务',
        }
        for key, label in expected.items():
            assert mr._SERVICE_NAMES[key] == label
            assert mr._service_name(key) == label


# ---------------------------------------------------------------------------
# 只读守卫：5 类只读来源 + 主站零误伤
# ---------------------------------------------------------------------------

def _ro_request(method='POST', *, headers=None, cookies=None, query='',
                client=('192.0.2.77', 50000)):
    """直接构造 starlette Request 作用域，供纯函数级守卫测试。"""
    from starlette.requests import Request
    scope = {
        'type': 'http',
        'method': method,
        'path': '/api/probe-write',
        'query_string': query.encode(),
        'headers': [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()],
        'client': client,
    }
    request = Request(scope)
    if cookies:
        # 通过 Cookie 请求头注入，贴近真实传输形态
        merged = dict(headers or {})
        merged.setdefault('Cookie', '; '.join(f'{k}={v}' for k, v in cookies.items()))
        scope['headers'] = [(k.lower().encode(), v.encode()) for k, v in merged.items()]
        request = Request(scope)
    return request


class TestGuardPureFunction:
    def test_safe_methods_always_pass(self, monkeypatch):
        monkeypatch.delenv('TAILAI_MONITOR_READONLY_LAN', raising=False)
        request = _ro_request('GET', headers={MONITOR_RO_HEADER: '1'})
        assert is_monitor_readonly_request(request) is False
        request = _ro_request('HEAD', cookies={MONITOR_RO_COOKIE: '1'})
        assert is_monitor_readonly_request(request) is False
        request = _ro_request('OPTIONS', query='readonly=1')
        assert is_monitor_readonly_request(request) is False

    def test_header_source(self):
        for value in ('1', 'True', 'YES'):
            assert is_monitor_readonly_request(
                _ro_request(headers={MONITOR_RO_HEADER: value})) is True

    def test_referer_monitor_paths(self):
        assert is_monitor_readonly_request(
            _ro_request(headers={'Referer': 'http://hub.local/monitor'})) is True
        assert is_monitor_readonly_request(
            _ro_request(headers={'Referer': 'http://hub.local/monitor?view=orbit'})) is True
        assert is_monitor_readonly_request(
            _ro_request(headers={'Referer': 'http://hub.local/monitor/sub/page'})) is True

    def test_referer_main_site_not_blocked(self):
        assert is_monitor_readonly_request(
            _ro_request(headers={'Referer': 'http://hub.local/'})) is False
        assert is_monitor_readonly_request(
            _ro_request(headers={'Referer': 'http://hub.local/threads?id=1'})) is False

    def test_query_sources(self):
        assert is_monitor_readonly_request(_ro_request(query='readonly=1')) is True
        assert is_monitor_readonly_request(_ro_request(query='monitor_readonly=1')) is True
        assert is_monitor_readonly_request(_ro_request(query='readonly=0')) is False

    def test_cookie_source(self):
        assert is_monitor_readonly_request(
            _ro_request(cookies={MONITOR_RO_COOKIE: '1'})) is True
        assert is_monitor_readonly_request(
            _ro_request(cookies={MONITOR_RO_COOKIE: '0'})) is False

    def test_lan_env_non_loopback(self, monkeypatch):
        monkeypatch.setenv('TAILAI_MONITOR_READONLY_LAN', '1')
        assert is_monitor_readonly_request(
            _ro_request(client=('192.0.2.77', 50000))) is True

    def test_lan_env_loopback_not_blocked(self, monkeypatch):
        monkeypatch.setenv('TAILAI_MONITOR_READONLY_LAN', '1')
        for host in ('127.0.0.1', '::1', 'localhost'):
            assert is_monitor_readonly_request(
                _ro_request(client=(host, 50000))) is False

    def test_lan_env_disabled(self, monkeypatch):
        monkeypatch.delenv('TAILAI_MONITOR_READONLY_LAN', raising=False)
        assert is_monitor_readonly_request(
            _ro_request(client=('192.0.2.77', 50000))) is False

    def test_guard_response_shape(self):
        blocked = monitor_readonly_guard_response(
            _ro_request(headers={MONITOR_RO_HEADER: '1'}))
        assert blocked is not None
        assert blocked.status_code == 403
        assert blocked.body is not None
        import json as _json
        data = _json.loads(bytes(blocked.body))
        assert data['ok'] is False
        assert data['error'] == 'monitor_readonly'
        assert data['detail'] == '副屏只读监工模式已拦截写操作'
        assert monitor_readonly_guard_response(_ro_request()) is None


class TestGuardViaHttp:
    @pytest.mark.parametrize('method', ['POST', 'PUT', 'DELETE'])
    def test_header_blocked(self, ro_client, method):
        resp = ro_client.request(method, '/api/probe-write',
                                 headers={MONITOR_RO_HEADER: '1'})
        assert resp.status_code == 403
        assert resp.json()['error'] == 'monitor_readonly'

    @pytest.mark.parametrize('method', ['POST', 'PUT', 'DELETE'])
    def test_referer_monitor_blocked(self, ro_client, method):
        resp = ro_client.request(method, '/api/probe-write',
                                 headers={'Referer': 'http://testserver/monitor'})
        assert resp.status_code == 403
        assert resp.json()['error'] == 'monitor_readonly'

    @pytest.mark.parametrize('method', ['POST', 'PUT', 'DELETE'])
    def test_query_blocked(self, ro_client, method):
        resp = ro_client.request(method, '/api/probe-write?readonly=1')
        assert resp.status_code == 403
        resp = ro_client.request(method, '/api/probe-write?monitor_readonly=1')
        assert resp.status_code == 403

    @pytest.mark.parametrize('method', ['POST', 'PUT', 'DELETE'])
    def test_cookie_blocked(self, ro_client, method):
        resp = ro_client.request(method, '/api/probe-write',
                                 cookies={MONITOR_RO_COOKIE: '1'})
        assert resp.status_code == 403
        assert resp.json()['error'] == 'monitor_readonly'

    def test_lan_env_blocked_via_http(self, tmp_path, monkeypatch):
        monkeypatch.setenv('TAILAI_MONITOR_READONLY_LAN', '1')
        app = _make_app(FakeDb(), static_dir=tmp_path)
        client = TestClient(app, client=('10.1.2.3', 50000))  # privacy-audit: ignore
        for method in ('POST', 'PUT', 'DELETE'):
            resp = client.request(method, '/api/probe-write')
            assert resp.status_code == 403
            assert resp.json()['error'] == 'monitor_readonly'

    def test_main_site_write_not_blocked(self, ro_client):
        # 主站 Referer '/' 无任何只读标记：正常写请求零误伤
        resp = ro_client.post('/api/probe-write',
                              headers={'Referer': 'http://testserver/'})
        assert resp.status_code == 200
        assert resp.json() == {'ok': True, 'written': True}

    def test_no_marks_write_not_blocked(self, ro_client):
        resp = ro_client.post('/api/probe-write')
        assert resp.status_code == 200

    def test_get_never_blocked_even_with_marks(self, ro_client):
        resp = ro_client.get('/api/monitor/snapshot',
                             headers={MONITOR_RO_HEADER: '1',
                                      'Referer': 'http://testserver/monitor'},
                             params={'readonly': '1'},
                             cookies={MONITOR_RO_COOKIE: '1'})
        assert resp.status_code == 200


# ---------------------------------------------------------------------------
# GET /monitor 页面与设备锁定 Cookie
# ---------------------------------------------------------------------------

class TestMonitorPage:
    def test_page_returns_html(self, ro_client):
        resp = ro_client.get('/monitor')
        assert resp.status_code == 200
        assert 'text/html' in resp.headers['content-type']
        assert resp.headers['cache-control'] == 'no-cache'
        assert 'monitor' in resp.text

    def test_page_missing_returns_404(self, tmp_path, ro_db):
        app = _make_app(ro_db, static_dir=tmp_path)
        (tmp_path / 'monitor.html').unlink()
        client = TestClient(app)
        assert client.get('/monitor').status_code == 404

    def test_lock_device_sets_readonly_cookie(self, tmp_path, ro_db):
        app = _make_app(ro_db, static_dir=tmp_path)
        client = TestClient(app, client=('192.0.2.77', 50000))
        resp = client.get('/monitor?lock_device=1')
        assert resp.status_code == 200
        set_cookie = resp.headers.get('set-cookie', '')
        assert MONITOR_RO_COOKIE in set_cookie
        assert 'httponly' in set_cookie.lower()
        # 携带被种下的 Cookie 发起写请求 → 403
        blocked = client.post('/api/probe-write')
        assert blocked.status_code == 403
        assert blocked.json()['error'] == 'monitor_readonly'

    def test_lock_device_zero_clears_cookie(self, tmp_path, ro_db):
        app = _make_app(ro_db, static_dir=tmp_path)
        client = TestClient(app, client=('192.0.2.77', 50000),
                            cookies={MONITOR_RO_COOKIE: '1'})
        resp = client.get('/monitor?lock_device=0')
        assert resp.status_code == 200
        set_cookie = resp.headers.get('set-cookie', '')
        assert MONITOR_RO_COOKIE in set_cookie
        # 删除 Cookie 的标志：Max-Age=0 或过期时间
        assert 'max-age=0' in set_cookie.lower() or 'expires=' in set_cookie.lower()


# ---------------------------------------------------------------------------
# 快照契约：字段完整性、脱敏、截断、排序与过滤
# ---------------------------------------------------------------------------

def _rich_db():
    """构造覆盖全部数据源形态的假 db（含敏感值与超长文本）。"""
    now = time.time()
    subagent = {
        'id': 'run-1', 'thread_id': 't-run', 'harness': 'claude',
        'harness_name': 'Claude', 'model': 'glm-4.7', 'status': 'running',
        'round_index': 2, 'max_rounds': 5, 'task': LONG_TASK,
        'task_preview': LONG_TASK[:160], 'tool_count': 7, 'duration_ms': 65000,
        'updated_at': now - 5,
    }
    threads = [
        _make_thread('t-run', title='主审会话', running=True, queued=2, updated_at=now - 30,
                     last_started_at=now - 30, last_duration_ms=1200),
        _make_thread('t-wait', title='等待输入', awaiting=True, updated_at=now - 60),
        _make_thread('t-confirm', title='待确认', confirm=True, updated_at=now - 90),
        _make_thread('t-old', title='陈旧会话', updated_at=now - 8 * 3600,
                     last_status='done', last_done_at=now - 8 * 3600),
    ]
    relays = [
        {   # waiting：恒保留
            'id': 'r-wait', 'status': 'waiting', 'trigger_on': 'done',
            'handoff_mode': 'summary', 'prompt': LONG_PROMPT,
            'watch_thread_ids_json': '["t-run","t-wait"]',
            'completed_ids_json': '[]', 'target_thread_id': 't-confirm',
            'updated_at': now - 120, 'created_at': now - 3600,
        },
        {   # 刚 triggered：保留
            'id': 'r-triggered', 'status': 'triggered', 'trigger_on': 'done',
            'handoff_mode': 'full', 'prompt': '短提示',
            'watch_thread_ids_json': '["t-run"]', 'completed_ids_json': '["t-run"]',
            'target_thread_id': 't-wait',
            'updated_at': now - 300, 'created_at': now - 7200,
        },
        {   # 3 小时前 triggered：超出窗口，应被过滤
            'id': 'r-stale', 'status': 'triggered', 'trigger_on': 'done',
            'handoff_mode': 'summary', 'prompt': '过期',
            'watch_thread_ids_json': '[]', 'completed_ids_json': '[]',
            'target_thread_id': 't-old',
            'updated_at': now - 3 * 3600, 'created_at': now - 4 * 3600,
        },
    ]
    approvals = [{
        'id': 'ap-1', 'short_code': 'A7X3', 'thread_id': 't-run',
        'action_type': 'shell_exec', 'risk_level': 'high',
        'title': '高危命令审批', 'summary': '准备执行 rm -rf /tmp/build',
        'payload_json': '{"secret_marker":"APPROVAL_PAYLOAD_SECRET"}',
        'status': 'pending', 'created_at': now - 45,
    }]
    return FakeDb(threads=threads,
                  subagents={'t-run': [subagent]},
                  relays=relays, waiting_map={'t-confirm': relays[0]},
                  approvals=approvals)


def _rich_quota_inspector():
    """假配额源：含明文邮箱与绝对不该透传的敏感字段。"""
    class QuotaInspector:
        async def get_all_quotas(self, force=False):
            return [
                {
                    'engine': 'codex', 'name': 'Codex 主力', 'plan': 'Pro',
                    'account': 'secret.user@company.com', 'logged_in': True,
                    'credits_text': '剩余 1200 / 2000 Credits',
                    'source': '本地探测',
                    'windows': [
                        {'label': '5 小时窗口', 'used_pct': 82.5,
                         'reset_at': '2026-12-11 18:00:00'},
                        {'label': '周窗口', 'used_pct': 35.0,
                         'reset_at_iso': '2026-12-15 00:00:00'},
                        {'label': '日窗口', 'used_pct': 95.0,
                         'reset_at_iso': '2026-12-12 00:00:00'},
                    ],
                    # 以下敏感字段绝不允许出现在快照响应中
                    'token': 'sk-super-' + 'secret-token-value',
                    'api_key': 'ak-plain-secret-key',
                    'credentials': {'refresh_token': 'rt-secret'},
                    'gateways': [{'host': 'secret-gateway.internal'}],
                    'custom_providers': [{'base_url': 'https://secret.example'}],
                },
            ]
    return QuotaInspector()


class TestSnapshotContract:
    @pytest.fixture()
    def snapshot_client(self, tmp_path):
        app = _make_app(_rich_db(), static_dir=tmp_path,
                        quota_inspector=_rich_quota_inspector(),
                        active_slot_fn=lambda: 'primary')
        return TestClient(app, client=('192.0.2.77', 50000))

    def test_top_level_fields(self, snapshot_client):
        data = snapshot_client.get('/api/monitor/snapshot').json()
        for key in ('ok', 'server_ts', 'server_time_utc8', 'slot', 'readonly_mode',
                    'summary', 'active_threads', 'relays', 'alerts', 'quotas',
                    'recent_events', 'orbit'):
            assert key in data, f'缺少顶层字段 {key}'
        assert data['ok'] is True
        assert isinstance(data['server_ts'], float)
        assert re.match(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$', data['server_time_utc8'])
        assert data['slot'] == 'primary'
        assert data['readonly_mode'] == {
            'enforced': True, 'device_locked': False, 'lan_readonly': False}
        assert snapshot_client.get('/api/monitor/snapshot').headers[
            'cache-control'] == 'no-store'

    def test_summary_counts(self, snapshot_client):
        data = snapshot_client.get('/api/monitor/snapshot').json()
        summary = data['summary']
        for key in ('running_threads', 'running_subagents', 'waiting_relays',
                    'awaiting_input', 'needs_confirm', 'pending_approvals',
                    'total_alerts'):
            assert key in summary
        assert summary['running_threads'] == 1
        assert summary['running_subagents'] == 1
        assert summary['awaiting_input'] == 1
        assert summary['needs_confirm'] == 1
        assert summary['pending_approvals'] == 1
        assert summary['waiting_relays'] == 1

    def test_active_threads_fields_and_filtering(self, snapshot_client):
        data = snapshot_client.get('/api/monitor/snapshot').json()
        threads = data['active_threads']
        ids = [t['id'] for t in threads]
        # 陈旧会话被过滤；running 排最前
        assert 't-old' not in ids
        assert ids[0] == 't-run'
        assert len(threads) <= 24
        first = threads[0]
        for key in ('id', 'title', 'engine', 'model', 'status', 'running',
                    'awaiting_input', 'needs_confirm', 'pending_question_title',
                    'queued_count', 'updated_at', 'elapsed_sec', 'current_tool',
                    'is_live', 'last_started_at', 'last_done_at', 'last_duration_ms',
                    'subagents'):
            assert key in first, f'活跃线程缺少字段 {key}'
        assert first['running'] is True
        assert first['queued_count'] == 2
        assert first['elapsed_sec'] >= 0
        assert first['is_live'] is True
        assert first['last_started_at'] > 0
        assert first['last_done_at'] == 0
        assert first['last_duration_ms'] == 1200
        by_id = {thread['id']: thread for thread in threads}
        assert by_id['t-wait']['is_live'] is True
        assert by_id['t-wait']['elapsed_sec'] == 0
        assert by_id['t-confirm']['is_live'] is True
        assert by_id['t-confirm']['elapsed_sec'] == 0
        # 子代理字段契约
        sub = first['subagents'][0]
        for key in ('id', 'harness', 'model', 'status', 'round_index',
                    'max_rounds', 'task_preview', 'tool_count', 'duration_ms',
                    'updated_at'):
            assert key in sub, f'子代理缺少字段 {key}'

    def test_subagent_task_truncated(self, snapshot_client):
        data = snapshot_client.get('/api/monitor/snapshot').json()
        sub = data['active_threads'][0]['subagents'][0]
        assert len(sub['task_preview']) <= 90
        assert sub['task_preview'].endswith('…')
        assert LONG_TASK not in sub['task_preview']

    def test_relays_fields_and_window_filtering(self, snapshot_client):
        data = snapshot_client.get('/api/monitor/snapshot').json()
        relays = data['relays']
        relay_ids = [r['id'] for r in relays]
        assert 'r-wait' in relay_ids
        assert 'r-triggered' in relay_ids
        assert 'r-stale' not in relay_ids  # 超过 2 小时窗口被过滤
        relay = next(r for r in relays if r['id'] == 'r-wait')
        for key in ('id', 'status', 'trigger_on', 'handoff_mode', 'upstream',
                    'downstream', 'prompt_preview', 'updated_at'):
            assert key in relay, f'接力缺少字段 {key}'
        # 上游映射到线程标题与完成态：r-wait 的上游仍在运行/等待，均未完成
        upstream_ids = {u['id']: u for u in relay['upstream']}
        assert upstream_ids['t-run']['title'] == '主审会话'
        assert upstream_ids['t-run']['done'] is False  # running 线程未完成
        assert upstream_ids['t-wait']['done'] is False
        assert relay['downstream']['id'] == 't-confirm'
        assert relay['downstream']['title'] == '待确认'
        # prompt 截断 <= 80
        assert len(relay['prompt_preview']) <= 80
        assert relay['prompt_preview'].endswith('…')
        # r-triggered 的上游已标记 completed_ids，done 应为 True
        done_relay = next(r for r in relays if r['id'] == 'r-triggered')
        assert {u['id'] for u in done_relay['upstream']} == {'t-run'}
        assert done_relay['upstream'][0]['done'] is True

    def test_alerts_and_recent_events(self, snapshot_client):
        data = snapshot_client.get('/api/monitor/snapshot').json()
        alerts = data['alerts']
        kinds = {a['kind'] for a in alerts}
        assert kinds == {'approval', 'awaiting_input', 'needs_confirm'}
        approval = next(a for a in alerts if a['kind'] == 'approval')
        for key in ('id', 'kind', 'severity', 'thread_id', 'title', 'summary',
                    'short_code', 'risk_level', 'created_at'):
            assert key in approval, f'告警缺少字段 {key}'
        assert approval['severity'] == 'high'
        assert approval['short_code'] == 'A7X3'
        assert approval['risk_level'] == 'high'
        # 审批 payload 原文绝不出现
        assert 'APPROVAL_PAYLOAD_SECRET' not in str(alerts)
        events = data['recent_events']
        assert events, '最近事件不应为空'
        for event in events:
            for key in ('id', 'kind', 'title', 'detail', 'ts', 'thread_id'):
                assert key in event
        ts_list = [e['ts'] for e in events]
        assert ts_list == sorted(ts_list, reverse=True)

    def test_quotas_masked_and_whitelisted(self, snapshot_client):
        data = snapshot_client.get('/api/monitor/snapshot').json()
        quotas = data['quotas']
        assert len(quotas) == 1
        quota = quotas[0]
        for key in ('engine', 'name', 'plan', 'account_masked', 'logged_in',
                    'lowest_remaining_pct', 'credits_text', 'source', 'windows'):
            assert key in quota, f'配额缺少字段 {key}'
        # 明文邮箱绝不出现，脱敏字段生效
        assert 'secret.user@company.com' not in str(data)
        assert quota['account_masked'] == 'se***@company.com'
        # 敏感值绝不透传
        assert ('sk-super-' + 'secret-token-value') not in str(data)
        assert 'ak-plain-secret-key' not in str(data)
        assert 'rt-secret' not in str(data)
        assert 'secret-gateway.internal' not in str(data)
        assert 'secret.example' not in str(data)
        assert 'token' not in quota and 'credentials' not in quota
        # 窗口字段契约与水位
        windows = quota['windows']
        assert len(windows) == 3
        for win in windows:
            for key in ('label', 'used_pct', 'remaining_pct', 'reset_at', 'level'):
                assert key in win, f'配额窗口缺少字段 {key}'
            assert win['level'] in ('ok', 'warn', 'danger')
        assert windows[0]['level'] == 'warn'    # used 82.5
        assert windows[1]['level'] == 'ok'      # used 35
        assert windows[2]['level'] == 'danger'  # used 95
        assert quota['lowest_remaining_pct'] == 5   # min(18, 65, 5)

    def test_orbit_contract(self, snapshot_client):
        data = snapshot_client.get('/api/monitor/snapshot').json()
        orbit = data['orbit']
        for key in ('core', 'workers', 'relay_links', 'sentinels'):
            assert key in orbit, f'星盘缺少字段 {key}'
        core = orbit['core']
        assert core['label'] == 'CrewDeck 主审'
        assert core['active_count'] == 1
        assert core['alert_count'] == data['summary']['total_alerts']
        assert core['state'] in ('active', 'alert', 'idle')
        assert core['state'] == 'alert'
        # workers 覆盖线程与子代理
        kinds = {w['kind'] for w in orbit['workers']}
        assert kinds == {'thread', 'subagent'}
        for worker in orbit['workers']:
            for key in ('id', 'label', 'sublabel', 'engine', 'status', 'kind',
                        'thread_id', 'alert', 'elapsed_sec'):
                assert key in worker, f'星盘节点缺少字段 {key}'
        # relay_links
        assert orbit['relay_links'], '星盘接力链路不应为空'
        for link in orbit['relay_links']:
            for key in ('id', 'from_id', 'from_label', 'to_id', 'to_label', 'status'):
                assert key in link, f'接力链路缺少字段 {key}'
        # 3 枚稳定哨兵
        sentinels = orbit['sentinels']
        assert [s['role'] for s in sentinels] == ['advisor', 'keeper', 'approval']
        for sentinel in sentinels:
            for key in ('role', 'label', 'status', 'count', 'alert'):
                assert key in sentinel, f'哨兵缺少字段 {key}'
        approval_sentinel = sentinels[2]
        assert approval_sentinel['label'] == '审批与待答'
        # pending 审批与 needs_confirm 均计入「审批与待答」哨兵。
        assert approval_sentinel['count'] == 2
        assert approval_sentinel['status'] == 'alert'
        assert approval_sentinel['alert'] is True

    def test_threads_snapshot_fn_preferred_over_db(self, tmp_path):
        # 快照函数返回 dict {'threads': [...]} 形态也应兼容，且优先于 db
        db = _rich_db()
        fn_threads = [_make_thread('t-fn', title='快照函数线程', running=True)]
        app = _make_app(db, static_dir=tmp_path,
                        threads_snapshot_fn=lambda: {'threads': fn_threads})
        client = TestClient(app)
        data = client.get('/api/monitor/snapshot').json()
        assert [t['id'] for t in data['active_threads']] == ['t-fn']

    def test_threads_snapshot_fn_tuple_shape(self, tmp_path):
        # 元组形态 (threads, last_messages) 兼容
        fn_threads = [_make_thread('t-tuple', running=True)]
        app = _make_app(FakeDb(), static_dir=tmp_path,
                        threads_snapshot_fn=lambda: (fn_threads, {}))
        client = TestClient(app)
        data = client.get('/api/monitor/snapshot').json()
        assert [t['id'] for t in data['active_threads']] == ['t-tuple']

    def test_needs_confirm_alone_alerts_approval_sentinel(self, tmp_path):
        db = FakeDb(threads=[_make_thread('t-confirm', confirm=True)])
        app = _make_app(db, static_dir=tmp_path)
        data = TestClient(app).get('/api/monitor/snapshot').json()
        sentinel = data['orbit']['sentinels'][2]
        assert sentinel['count'] == 1
        assert sentinel['alert'] is True
        assert sentinel['status'] == 'alert'
        assert data['summary']['pending_approvals'] == 0
        assert data['orbit']['core']['state'] == 'alert'
        assert data['orbit']['core']['alert_count'] == 1

    def test_active_thread_metadata_defaults_and_recent_done(self, tmp_path):
        now = time.time()
        db = FakeDb(threads=[
            _make_thread('t-done', title='已完成会话', last_status='done',
                         updated_at=now - 60, last_done_at=now - 60, last_duration_ms=84000),
            _make_thread('t-idle', title='较早完成会话', last_status='done',
                         updated_at=now - 5 * 3600, last_started_at=now - 6 * 3600,
                         last_done_at=now - 5 * 3600, last_duration_ms=1000),
        ])
        app = _make_app(db, static_dir=tmp_path)
        data = TestClient(app).get('/api/monitor/snapshot').json()
        by_id = {thread['id']: thread for thread in data['active_threads']}
        done = by_id['t-done']
        assert done['is_live'] is False
        assert done['last_started_at'] == 0
        assert done['last_done_at'] == now - 60
        assert done['last_duration_ms'] == 84000
        assert done['elapsed_sec'] == 0
        events = data['recent_events']
        done_event = next(event for event in events if event['id'].startswith('thread_done:t-done:'))
        assert done_event['kind'] == 'thread_done'
        assert done_event['level'] == 'ok'
        assert done_event['ts'] == now - 60
        assert done_event['detail'] == 'Codex · 上一轮已完成 · 耗时 1m 24s'
        # 超出 2 小时活跃窗口、但在 24 小时事件窗口内的完成记录仍可进入事件流。
        idle_event = next(event for event in events if event['id'].startswith('thread_done:t-idle:'))
        assert idle_event['ts'] == now - 5 * 3600

    def test_recent_events_include_safe_thread_and_subagent_activity(self, tmp_path):
        now = time.time()
        secret_task = '子代理任务原文_SECRET_TASK'
        secret_message = '消息正文_SECRET_MESSAGE'
        relay_prompt = '接力提示词原文_SECRET_PROMPT'
        db = FakeDb(threads=[
            _make_thread('t-run', title='运行中的引擎会话', running=True, engine='kimi',
                         updated_at=now - 20, last_started_at=now - 20),
            _make_thread('t-done', title='已完成会话', last_status='done', engine='codex',
                         updated_at=now - 25, last_done_at=now - 25, last_duration_ms=1000),
            _make_thread('t-error', title='异常会话', last_status='error', engine='claude',
                         updated_at=now - 30, last_done_at=now - 30),
            _make_thread('t-interrupted', title='中断会话', last_status='interrupted',
                         updated_at=now - 40, last_done_at=now - 40),
        ], subagents={'t-run': [{
            'id': 'sub-safe', 'harness': 'claude', 'model': 'model-x', 'status': 'running',
            'duration_ms': 65000, 'updated_at': now - 10,
            'task': secret_task, 'task_preview': secret_task,
            'content': secret_message, 'thinking': secret_message, 'error_text': secret_message,
        }]}, relays=[{
            'id': 'relay-safe', 'status': 'triggered', 'trigger_on': 'done',
            'handoff_mode': 'full', 'prompt': relay_prompt,
            'watch_thread_ids_json': '["t-error"]', 'completed_ids_json': '[]',
            'target_thread_id': 't-run', 'updated_at': now - 50,
        }])
        app = _make_app(db, static_dir=tmp_path)
        data = TestClient(app).get('/api/monitor/snapshot').json()
        events = data['recent_events']
        by_kind = {event['kind']: event for event in events}
        assert {'thread_running', 'thread_done', 'thread_error', 'thread_interrupted',
                'subagent_running', 'relay_triggered'} <= set(by_kind)
        assert by_kind['thread_running']['level'] == 'info'
        assert by_kind['thread_running']['ts'] == now - 20
        assert by_kind['thread_done']['level'] == 'ok'
        assert by_kind['thread_error']['level'] == 'danger'
        assert by_kind['thread_interrupted']['level'] == 'warn'
        relay_event = by_kind['relay_triggered']
        assert relay_event['detail'] == '接力已触发 · 目标：运行中的服务会话'
        for event in events:
            assert event['level'] in ('info', 'ok', 'warn', 'danger')
            assert '引擎' not in event['title'] + event['detail']
        serialized = str(events)
        for secret in (secret_task, secret_message, relay_prompt, 'prompt_preview',
                       'payload', 'decision_note', 'token', 'api_key'):
            assert secret not in serialized
        # 去重、倒序、上限 20 均保持。
        assert len({event['id'] for event in events}) == len(events)
        assert [event['ts'] for event in events] == sorted(
            [event['ts'] for event in events], reverse=True)
        assert len(events) <= 20

    def test_no_window_quotas_remain_cards_with_none_lowest(self, tmp_path):
        class Inspector:
            async def get_all_quotas(self, force=False):
                return [
                    {'engine': 'codex', 'name': '未登录服务', 'logged_in': False, 'windows': []},
                    {'engine': 'kimi', 'name': '已就绪服务', 'logged_in': True, 'windows': []},
                    {'engine': 'agy', 'name': '无有效窗口服务', 'logged_in': True,
                     'windows': [None, {'label': '无数据'}]},
                ]

        app = _make_app(FakeDb(), static_dir=tmp_path, quota_inspector=Inspector())
        data = TestClient(app).get('/api/monitor/snapshot').json()
        assert len(data['quotas']) == 3
        assert [card['logged_in'] for card in data['quotas']] == [False, True, True]
        assert all(card['lowest_remaining_pct'] is None for card in data['quotas'])
        assert all(card['windows'] == [] for card in data['quotas'])

    def test_max_24_active_threads(self, tmp_path):
        now = time.time()
        threads = [_make_thread(f't{i}', running=True, updated_at=now - i)
                   for i in range(30)]
        app = _make_app(FakeDb(threads=threads), static_dir=tmp_path)
        client = TestClient(app)
        data = client.get('/api/monitor/snapshot').json()
        assert len(data['active_threads']) == 24


# ---------------------------------------------------------------------------
# 优雅降级：配额异常/超时、单数据源异常
# ---------------------------------------------------------------------------

class TestGracefulDegradation:
    def test_quota_inspector_raises(self, tmp_path):
        class BrokenInspector:
            async def get_all_quotas(self, force=False):
                raise RuntimeError('配额服务爆炸')

        app = _make_app(FakeDb(), static_dir=tmp_path,
                        quota_inspector=BrokenInspector())
        client = TestClient(app)
        resp = client.get('/api/monitor/snapshot')
        assert resp.status_code == 200
        assert resp.json()['quotas'] == []

    def test_quota_inspector_timeout(self, tmp_path, monkeypatch):
        import asyncio

        class SlowInspector:
            async def get_all_quotas(self, force=False):
                await asyncio.sleep(30)

        # 收紧超时阈值验证 wait_for 生效，避免测试空耗
        monkeypatch.setattr(mr, 'MONITOR_QUOTA_TIMEOUT', 0.2)
        app = _make_app(FakeDb(), static_dir=tmp_path,
                        quota_inspector=SlowInspector())
        client = TestClient(app)
        resp = client.get('/api/monitor/snapshot')
        assert resp.status_code == 200
        assert resp.json()['quotas'] == []

    def test_sync_quota_inspector_supported(self, tmp_path):
        class SyncInspector:
            def get_all_quotas(self, force=False):
                return [{'engine': 'pi', 'name': 'Pi', 'account': 'bob@example.com',
                         'logged_in': True, 'windows': []}]

        app = _make_app(FakeDb(), static_dir=tmp_path,
                        quota_inspector=SyncInspector())
        client = TestClient(app)
        data = client.get('/api/monitor/snapshot').json()
        assert data['quotas'][0]['account_masked'] == 'bo***@example.com'

    def test_db_source_exceptions_degrade(self, tmp_path):
        class ExplodingDb:
            def list_threads_with_last_messages(self, limit=100):
                raise RuntimeError('db 断连')

            def list_running_subagent_runs_for_thread(self, thread_id):
                raise RuntimeError('db 断连')

            def list_thread_relays(self, *, limit=200):
                raise RuntimeError('db 断连')

            def list_waiting_relay_summary_map(self):
                raise RuntimeError('db 断连')

            def list_action_approvals(self, *, status=None, limit=200):
                raise RuntimeError('db 断连')

        app = _make_app(ExplodingDb(), static_dir=tmp_path,
                        active_slot_fn=lambda: 'slot-a')
        client = TestClient(app)
        resp = client.get('/api/monitor/snapshot')
        assert resp.status_code == 200
        data = resp.json()
        assert data['ok'] is True
        assert data['active_threads'] == []
        assert data['relays'] == []
        assert data['alerts'] == []
        assert data['slot'] == 'slot-a'

    def test_active_slot_fn_exception_falls_back(self, tmp_path):
        app = _make_app(FakeDb(), static_dir=tmp_path,
                        active_slot_fn=lambda: (_ for _ in ()).throw(RuntimeError('槽位异常')))
        client = TestClient(app)
        data = client.get('/api/monitor/snapshot').json()
        assert data['slot'] == 'single'


# ---------------------------------------------------------------------------
# 多账号全池配额：加权/均值/无窗口/异常降级与脱敏
# ---------------------------------------------------------------------------

class _AccountsInspector:
    def __init__(self, cards):
        self.cards = cards

    async def get_all_quotas(self, force=False):
        assert force is False
        return self.cards


def _accounts_snapshot(tmp_path, cards, **kwargs):
    app = _make_app(FakeDb(), static_dir=tmp_path,
                    quota_inspector=_AccountsInspector(cards), **kwargs)
    response = TestClient(app).get('/api/monitor/snapshot')
    assert response.status_code == 200
    return response.json()


def _window(label, remaining):
    return {'label': label, 'remaining_pct': remaining, 'used_pct': 100 - remaining}


class TestMultiAccountPool:
    def test_workbuddy_credit_pool_weighted_masked_and_sorted(self, tmp_path):
        def account(index, remaining, *, active=False, logged_in=True):
            return {
                'engine': 'workbuddy', 'account_id': f'wb-{index}',
                'account_label': f'htw{index}@private.example', 'account': f'raw{index}@private.example',
                'is_active': active, 'logged_in': logged_in, 'plan': '中国站 · 体验版',
                'credits_total': remaining, 'credits_capacity': 1000,
                'windows': [_window('套餐基础额度', 0)] if active else [],
                'source': '官方实时积分', 'token': f'TOKEN-SECRET-{index}',
                'api_key': f'API-SECRET-{index}',
                'gateway_binding': {'provider_id': f'GATEWAY-SECRET-{index}'},
            }

        active = account(0, 60, active=True)
        backups = [account(index, 1000) for index in range(1, 6)]
        offline = account(6, 1000, logged_in=False)
        data = _accounts_snapshot(tmp_path, [{
            'engine': 'workbuddy', 'name': 'WorkBuddy', 'plan': '中国站',
            'account': active['account'], 'logged_in': True,
            'credits_total': 60, 'credits_capacity': 1000,
            'windows': active['windows'], 'accounts_quotas': [offline, *reversed(backups), active],
        }])
        card = data['quotas'][0]
        assert card['account_count'] == 6
        assert len(card['accounts']) == 6
        assert card['accounts'][0]['is_active'] is True
        assert card['accounts'][0]['primary_remaining_pct'] == 6
        assert card['accounts'][0]['lowest_remaining_pct'] == 0
        assert card['accounts'][0]['level'] == 'danger'
        assert card['accounts'][0]['remaining_text'] == '60/1k'
        assert card['pool_remaining_pct'] == 84  # (60 + 5 * 1000) / 6000
        assert card['pool_available_count'] == 6
        assert card['active_account_label'] == 'ht***@private.example'
        assert card['pool_summary'] == '活跃 ht***@private.example · 共剩 5,060 积分'
        labels = [item['label'] for item in card['accounts'][1:]]
        assert labels == sorted(labels)
        assert all(len(item['label']) <= 24 for item in card['accounts'])
        assert all(set(item) == {
            'label', 'is_active', 'logged_in', 'plan', 'primary_remaining_pct',
            'lowest_remaining_pct', 'remaining_text', 'source', 'level',
        } for item in card['accounts'])
        serialized = str(data)
        for secret in ('raw0@private.example', 'htw1@private.example', 'TOKEN-SECRET',
                       'API-SECRET', 'GATEWAY-SECRET', 'gateway_binding'):
            assert secret not in serialized
        assert '引擎' not in card['pool_summary']
        # 原有单号字段完整保留。
        for key in ('engine', 'name', 'plan', 'account_masked', 'logged_in',
                    'lowest_remaining_pct', 'credits_text', 'source', 'windows'):
            assert key in card

    def test_agy_window_pool_average_and_callback(self, tmp_path):
        calls = []

        async def multi(engine):
            calls.append(engine)
            return [
                {'account_label': 'AGY 主号', 'account': 'agy.main@example.com',
                 'is_active': True, 'logged_in': True, 'windows': [_window('5 小时', 26)]},
                {'account_label': 'agy.backup@example.com', 'is_active': False,
                 'logged_in': True, 'windows': [_window('5 小时', 14)]},
            ]

        data = _accounts_snapshot(tmp_path, [{
            'engine': 'agy', 'name': 'AGY', 'logged_in': True, 'windows': [],
        }], multi_account_quotas_fn=multi)
        card = data['quotas'][0]
        assert calls == ['agy']
        assert card['pool_remaining_pct'] == 20
        assert card['account_count'] == 2
        assert [item['primary_remaining_pct'] for item in card['accounts']] == [26, 14]
        assert card['accounts'][1]['label'] == 'ag***@example.com'
        assert card['pool_summary'] == '活跃 AGY 主号 · 2 号池 · 均余 20%'
        assert 'agy.main@example.com' not in str(data)
        assert 'agy.backup@example.com' not in str(data)

    def test_pi_mixed_pool_ignores_unknown_account_percentage(self, tmp_path):
        data = _accounts_snapshot(tmp_path, [{
            'engine': 'pi', 'name': 'Pi', 'logged_in': True, 'windows': [],
            'accounts_quotas': [
                {'account_label': '默认账号', 'is_active': False, 'logged_in': True, 'windows': []},
                {'account_label': 'STEP', 'is_active': True, 'logged_in': True,
                 'windows': [_window('账户总额度', 69)]},
            ],
        }])
        card = data['quotas'][0]
        default = next(item for item in card['accounts'] if item['label'] == '默认账号')
        assert default['primary_remaining_pct'] is None
        assert default['lowest_remaining_pct'] is None
        assert default['level'] == 'none'
        assert default['source'] == '已就绪'
        assert card['pool_remaining_pct'] == 69
        assert card['pool_available_count'] == 2
        assert card['pool_summary'] == '活跃 STEP · 2 号池 · 均余 69%'

    def test_all_accounts_logged_out_has_empty_pool(self, tmp_path):
        data = _accounts_snapshot(tmp_path, [{
            'engine': 'pi', 'logged_in': True, 'windows': [_window('总额度', 50)],
            'accounts_quotas': [
                {'account_label': '离线 1', 'logged_in': False, 'windows': [_window('总额度', 80)]},
                {'account_label': '离线 2', 'logged_in': False, 'windows': []},
            ],
        }])
        card = data['quotas'][0]
        assert card['accounts'] == []
        assert card['account_count'] == 0
        assert card['pool_remaining_pct'] is None
        assert card['pool_available_count'] == 0
        assert card['pool_summary'] == ''

    def test_single_card_pool_defaults_and_credit_fallback(self, tmp_path):
        data = _accounts_snapshot(tmp_path, [
            {'engine': 'codex', 'logged_in': True, 'windows': [_window('5 小时', 18)]},
            {'engine': 'kimi', 'logged_in': False, 'windows': []},
        ])
        ready, offline = data['quotas']
        assert ready['account_count'] == 1
        assert ready['accounts'] == []
        assert ready['active_account_label'] == ''
        assert ready['pool_remaining_pct'] == 18
        assert ready['pool_available_count'] == 1
        assert ready['pool_summary'] == ''
        assert offline['account_count'] == 0
        assert offline['pool_remaining_pct'] is None
        assert offline['pool_available_count'] == 0

    @pytest.mark.parametrize('mode', ['raise', 'timeout'])
    def test_multi_account_failure_degrades(self, tmp_path, monkeypatch, mode):
        import asyncio

        async def multi(engine):
            if mode == 'raise':
                raise RuntimeError('SECRET-ERROR')
            await asyncio.sleep(30)

        monkeypatch.setattr(mr, 'MONITOR_MULTI_ACCOUNT_TIMEOUT', 0.05)
        data = _accounts_snapshot(tmp_path, [{
            'engine': 'codex', 'logged_in': True, 'windows': [_window('5 小时', 18)],
        }], multi_account_quotas_fn=multi)
        assert data['ok'] is True
        card = data['quotas'][0]
        assert card['pool_remaining_pct'] == 18
        assert card['account_count'] == 1
        assert card['accounts'] == []
        assert 'SECRET-ERROR' not in str(data)

    def test_sync_multi_account_failure_degrades(self, tmp_path):
        def broken(engine):
            raise ValueError('secret')

        data = _accounts_snapshot(tmp_path, [{
            'engine': 'pi', 'logged_in': True, 'windows': [],
        }], multi_account_quotas_fn=broken)
        assert data['ok'] is True
        assert data['quotas'][0]['pool_remaining_pct'] is None


class TestCreditParsing:
    @pytest.mark.parametrize('raw,expected', [
        ({'credits_remaining': '1,200.5', 'credits_total': '2,000'}, (1200.5, 2000.0)),
        ({'credits_total': '189', 'credits_capacity': '3,400'}, (189.0, 3400.0)),
        ({'credits_text': '剩余 1,200.5 / 2,000 Credits'}, (1200.5, 2000.0)),
        ({'credits_text': '¥1,200.5 / $2,000'}, (1200.5, 2000.0)),
        ({'windows': [{'value_text': '剩余 188.9 / 3.4k 积分'}]}, (188.9, 3400.0)),
        ({'credits_text': '$18.20'}, None),
        ({'credits_text': '没有配额'}, None),
    ])
    def test_extract_pair(self, raw, expected):
        assert mr._extract_credit_pair(raw) == expected

    def test_primary_prefers_total_window_then_minimum(self):
        raw = {'credits_text': '剩余 188.9 / 3,400 积分'}
        windows = [_window('5 小时', 5), _window('总可用积分', 6)]
        assert mr._account_primary_pct(raw, windows) == 6
        assert mr._account_primary_pct({}, windows) == 6
        assert mr._account_primary_pct({}, [_window('5 小时', 5)]) == 5
        assert mr._account_primary_pct({}, []) is None

    def test_currency_and_plain_remaining_text(self):
        assert mr._credit_remaining_text({'credits_text': '¥3,450'}, None) == '¥3,450'
        assert mr._credit_remaining_text({'credits_text': '$18.20'}, None) == '$18.2'
        assert mr._credit_remaining_text({'credits_text': '剩 188.9'}, None) == '剩 188.9'


# ---------------------------------------------------------------------------
# 异步直调快照函数（不走 HTTP）
# ---------------------------------------------------------------------------

class TestSnapshotDirectCall:
    def test_direct_call_contract(self, ro_db):
        import anyio

        async def run():
            return await build_monitor_snapshot(
                db=ro_db, threads_snapshot_fn=lambda: list(ro_db.threads),
                active_slot_fn=lambda: 'single')

        data = anyio.run(run)
        assert data['ok'] is True
        assert 'summary' in data and 'orbit' in data


# ---------------------------------------------------------------------------
# 动态多 CLI 星系：主星、卫星、双向光流与安全边界
# ---------------------------------------------------------------------------

class GalaxyDb(FakeDb):
    """提供可选的只读终态查询，同时保留会话树降级路径。"""

    def __init__(self, *, recent=None, **kwargs):
        super().__init__(**kwargs)
        self.recent = recent or []

    def list_recent_terminal_subagent_runs(self, *, since, limit=200):
        assert since <= time.time()
        return [r for r in self.recent if r.get('finished_at', 0) >= since][:limit]

    def list_thread_subagent_tree(self, thread_id):
        runs = [*self.subagents.get(thread_id, []), *self.recent]
        return {'nodes': {r['id']: r for r in runs if r.get('thread_id') == thread_id}}


def _quota_inspector(cards):
    class Inspector:
        async def get_all_quotas(self, force=False):
            return cards
    return Inspector()


def _galaxy_run(run_id, thread_id, harness='claude', **kwargs):
    now = time.time()
    run = {
        'id': run_id, 'thread_id': thread_id, 'harness': harness, 'harness_name': harness,
        'model': 'model-short', 'status': 'running', 'round_index': 1, 'max_rounds': 3,
        'task_kind': 'execute', 'task_preview': '安全任务摘要', 'tool_count': 2,
        'duration_ms': 12000, 'created_at': now - 20, 'updated_at': now - 3,
        'finished_at': 0, 'activity_text': '正在读取文件', 'changed_files_count': 1,
    }
    run.update(kwargs)
    return run


class TestDynamicGalaxy:
    @pytest.mark.parametrize('raw, expected', [
        ('pi_agent', 'pi'), ('pi-coding-agent', 'pi'), ('6.2astra', 'codex'),
        ('claude-code', 'claude'), ('WorkBuddy', 'workbuddy'), ('factory-droid', 'droid'),
        ('agy-sdk', 'agy'), ('openclaw-cli', 'openclaw'), ('moonshot', 'kimi'),
        ('zhipu', 'glm'), ('deepseek-coder', 'deepseek'), ('meta-muse', 'muse'),
        (None, 'hub'), ('unregistered-service', 'hub'),
    ])
    def test_normalize_cli_key(self, raw, expected):
        assert mr._normalize_cli_key(raw) == expected

    def test_preview_redacts_secrets_email_and_path(self):
        raw = ('Bearer abc.def-123 sk-secretKEY123 api_key=topsecret '
               'alice.wang@example.com /home/alice/private.txt')
        clean = mr._sanitize_preview(raw, 200)
        for secret in ('abc.def-123', 'sk-secretKEY123', 'topsecret',
                       'alice.wang@example.com', '/home/alice/private.txt'):
            assert secret not in clean
        assert len(clean) <= 200

    def test_more_than_three_planets_logged_in_filter_and_stable_order(self):
        threads = [_make_thread(f't-{key}', title=key, running=True, engine=key)
                   for key in ('codex', 'claude', 'pi')]
        cards = [
            {'engine': 'agy', 'logged_in': True, 'credits_remaining': 80, 'credits_total': 100},
            {'engine': 'kimi', 'logged_in': True, 'credits_remaining': 20, 'credits_total': 100},
            {'engine': 'glm', 'logged_in': False},
            {'engine': 'droid', 'logged_in': True},
            {'engine': 'workbuddy', 'logged_in': True},
        ]
        db = GalaxyDb(threads=threads)

        async def run():
            return await build_monitor_snapshot(db=db, quota_inspector=_quota_inspector(cards))

        first = anyio_run(run)['orbit']
        second = anyio_run(run)['orbit']
        assert len(first['planets']) == 6
        engines = [p['engine'] for p in first['planets']]
        assert engines[:3] == ['pi', 'codex', 'claude']
        assert engines[3:] == ['agy', 'workbuddy', 'kimi']
        assert 'glm' not in engines and 'droid' not in engines
        assert [p['id'] for p in first['planets']] == [p['id'] for p in second['planets']]
        agy = next(p for p in first['planets'] if p['engine'] == 'agy')
        assert agy['quota_pct'] == 80 and agy['quota_level'] == 'ok'
        assert agy['account_count'] == 1

    def test_empty_snapshot_has_hub_fallback(self):
        async def run():
            return await build_monitor_snapshot(db=GalaxyDb())

        orbit = anyio_run(run)['orbit']
        assert len(orbit['planets']) == 1
        assert orbit['planets'][0]['engine'] == 'hub'
        assert orbit['satellites'] == [] and orbit['streams'] == []
        assert orbit['core']['state'] == 'idle'
        assert orbit['workers'] == [] and orbit['relay_links'] == []

    def test_cross_cli_dispatch_review_rework_return_failed_and_alert(self):
        now = time.time()
        threads = [
            _make_thread('main', title='主审', running=True, engine='pi_agent', updated_at=now - 2),
            _make_thread('reviewer', title='盲审', running=True, engine='claude', updated_at=now - 2),
        ]
        running = {
            'main': [
                _galaxy_run('dispatch', 'main', 'codex', parent_run_id='', root_run_id='',
                            task_preview='Bearer dispatchSECRET /home/alice/task.txt',
                            activity_text='sk-activeSECRET alice@example.com'),
                _galaxy_run('review', 'main', harness_name='claude', task_kind='review'),
                _galaxy_run('rework', 'main', 'glm', round_index=2, resumed_from_run_id='old'),
            ],
            'reviewer': [],
        }
        recent = [
            _galaxy_run('done', 'main', 'codex', status='done', finished_at=now - 5,
                        task_preview='sk-leakSECRET123 alice@example.com'),
            _galaxy_run('failed', 'main', 'kimi', status='error', finished_at=now - 10),
            _galaxy_run('cancelled', 'main', 'droid', status='cancelled', finished_at=now - 12),
            _galaxy_run('done', 'main', 'codex', status='done', finished_at=now - 5),
            _galaxy_run('old', 'main', 'kimi', status='done', finished_at=now - 61),
        ]
        db = GalaxyDb(threads=threads, subagents=running, recent=recent)

        async def run():
            return await build_monitor_snapshot(db=db)

        data = anyio_run(run)
        orbit = data['orbit']
        by_run = {s['run_id']: s for s in orbit['satellites'] if s['run_id']}
        assert 'old' not in by_run
        assert by_run['review']['kind'] == 'review_subagent'
        assert by_run['rework']['is_rework'] is True
        assert by_run['done']['is_recent_terminal'] is True
        assert by_run['done']['parent_planet_id'] == 'planet:pi'
        assert by_run['done']['parent_sat_id'] == 'sat:thread:main'
        streams = {s['run_id']: s for s in orbit['streams'] if s['run_id']}
        assert streams['dispatch']['kind'] == 'dispatch' and streams['dispatch']['active'] is True
        assert streams['dispatch']['from_id'] == 'planet:pi' and streams['dispatch']['to_id'] == 'planet:codex'
        assert streams['dispatch']['same_planet'] is False
        assert streams['review']['kind'] == 'review'
        assert streams['rework']['kind'] == 'rework' and streams['rework']['round_index'] == 2
        assert streams['done']['kind'] == 'return' and streams['done']['active'] is False
        assert streams['done']['from_id'] == 'planet:codex' and streams['done']['to_id'] == 'planet:pi'
        assert 'old' not in by_run
        assert len([s for s in orbit['satellites'] if s['run_id'] == 'done']) == 1
        assert streams['failed']['kind'] == 'failed'
        assert streams['cancelled']['kind'] == 'failed'
        # 运行中列表与汇总绝不混入终态记录，旧字段保持存在。
        assert data['summary']['running_subagents'] == 3
        main = next(t for t in data['active_threads'] if t['id'] == 'main')
        assert [s['id'] for s in main['subagents']] == ['dispatch', 'review', 'rework']
        for sub in main['subagents']:
            assert {'parent_run_id', 'root_run_id', 'resumed_from_run_id', 'task_kind',
                    'created_at', 'finished_at', 'changed_files_count', 'activity_text',
                    'engine_key', 'id', 'harness', 'model', 'status', 'round_index',
                    'max_rounds', 'task_preview', 'tool_count', 'duration_ms', 'updated_at'} <= set(sub)
        safe = str(by_run['done']) + str(orbit['streams']) + str(main['subagents'])
        for secret in ('sk-leakSECRET123', 'alice@example.com', 'dispatchSECRET',
                       '/home/alice/task.txt', 'sk-activeSECRET'):
            assert secret not in safe

    @pytest.mark.parametrize('status, kind', [('done', 'return'), ('error', 'failed')])
    def test_global_terminal_receipt_keeps_inactive_parent_planet_without_dangling_satellite(self, status, kind):
        now = time.time()
        # 父会话超过活跃窗口；仅凭全局终态查询与线程映射恢复父主星。
        parent = _make_thread('inactive-parent', title='已结束父会话', running=False,
                              engine='pi_agent', updated_at=now - 3 * 3600,
                              last_status='done', last_done_at=now - 3 * 3600)
        terminal = _galaxy_run('global-terminal', parent['id'], 'codex', status=status,
                               finished_at=now - 5)
        db = GalaxyDb(threads=[parent], recent=[terminal])

        async def run():
            return await build_monitor_snapshot(db=db)

        data = anyio_run(run)
        orbit = data['orbit']
        assert data['active_threads'] == []
        assert data['summary']['running_subagents'] == 0
        planets = {p['engine']: p for p in orbit['planets']}
        assert set(planets) == {'pi', 'codex'}
        sat = next(s for s in orbit['satellites'] if s['run_id'] == 'global-terminal')
        assert sat['planet_id'] == 'planet:codex'
        assert sat['parent_planet_id'] == 'planet:pi'
        assert sat['parent_sat_id'] == ''
        satellite_ids = {s['id'] for s in orbit['satellites']}
        assert all(not s['parent_sat_id'] or s['parent_sat_id'] in satellite_ids
                   for s in orbit['satellites'])
        edge = next(s for s in orbit['streams'] if s['kind'] == kind)
        assert edge['from_id'] == 'planet:codex' and edge['to_id'] == 'planet:pi'
        assert edge['run_id'] == 'global-terminal' and edge['active'] is False
        assert edge['same_planet'] is False

    @pytest.mark.parametrize('status, kind', [('done', 'return'), ('error', 'failed')])
    def test_real_tree_shape_without_thread_id_routes_receipt_to_active_parent(self, status, kind):
        now = time.time()
        parent = _make_thread('tree-parent', title='真实谱系父会话', running=True,
                              engine='pi_agent', updated_at=now - 2)
        terminal = _galaxy_run('tree-terminal', parent['id'], 'codex', status=status,
                               finished_at=now - 5)

        class RealTreeDb(FakeDb):
            # 与生产一致：没有专用终态查询；谱系 nodes 不带 thread_id。
            def list_thread_subagent_tree(self, thread_id):
                assert thread_id == parent['id']
                node = {key: value for key, value in terminal.items() if key != 'thread_id'}
                return {'nodes': {terminal['id']: node}}

        db = RealTreeDb(threads=[parent])
        assert not hasattr(db, 'list_recent_terminal_subagent_runs')

        async def run():
            return await build_monitor_snapshot(db=db)

        data = anyio_run(run)
        orbit = data['orbit']
        assert {p['engine'] for p in orbit['planets']} == {'pi', 'codex'}
        sat = next(s for s in orbit['satellites'] if s['run_id'] == 'tree-terminal')
        assert sat['thread_id'] == parent['id']
        assert sat['planet_id'] == 'planet:codex'
        assert sat['parent_planet_id'] == 'planet:pi'
        assert sat['parent_sat_id'] == 'sat:thread:tree-parent'
        assert sat['is_recent_terminal'] is True
        assert data['summary']['running_subagents'] == 0
        edge = next(s for s in orbit['streams'] if s['kind'] == kind)
        assert edge['from_id'] == 'planet:codex' and edge['to_id'] == 'planet:pi'
        assert edge['run_id'] == 'tree-terminal' and edge['thread_id'] == parent['id']
        assert edge['active'] is False and edge['same_planet'] is False

    def test_same_cli_self_dispatch_and_return_use_star_satellite_edges(self):
        now = time.time()
        thread = _make_thread('same', running=True, engine='pi', updated_at=now - 1)
        running = [_galaxy_run('self-run', 'same', 'pi_agent')]
        recent = [_galaxy_run('self-done', 'same', 'pi', status='done', finished_at=now - 2)]
        db = GalaxyDb(threads=[thread], subagents={'same': running}, recent=recent)

        async def run():
            return await build_monitor_snapshot(db=db)

        orbit = anyio_run(run)['orbit']
        assert [p['engine'] for p in orbit['planets']] == ['pi']
        dispatch = next(s for s in orbit['streams'] if s['kind'] == 'dispatch')
        returned = next(s for s in orbit['streams'] if s['kind'] == 'return')
        assert dispatch['from_id'] == 'planet:pi' and dispatch['to_id'] == 'sat:sub:self-run'
        assert dispatch['same_planet'] is True and dispatch['via_sat_id'] == 'sat:sub:self-run'
        assert returned['from_id'] == 'sat:sub:self-done' and returned['to_id'] == 'planet:pi'
        assert returned['same_planet'] is True

    def test_cross_cli_and_same_cli_relays_and_alert(self):
        threads = [
            _make_thread('up', title='上游', running=True, engine='codex'),
            _make_thread('down', title='下游', running=True, engine='claude'),
            _make_thread('peer', title='同服务', running=True, engine='codex'),
        ]
        relays = [
            {'id': 'cross', 'status': 'triggered', 'watch_thread_ids_json': '["up"]',
             'completed_ids_json': '[]', 'target_thread_id': 'down', 'updated_at': time.time() - 10},
            {'id': 'local', 'status': 'waiting', 'watch_thread_ids_json': '["up"]',
             'completed_ids_json': '[]', 'target_thread_id': 'peer', 'updated_at': time.time() - 10},
        ]
        approvals = [{'id': 'alert', 'status': 'pending', 'thread_id': 'up',
                      'title': '待审批', 'summary': '', 'risk_level': 'low', 'created_at': time.time()}]
        db = GalaxyDb(threads=threads, relays=relays, approvals=approvals)

        async def run():
            return await build_monitor_snapshot(db=db)

        streams = anyio_run(run)['orbit']['streams']
        cross = next(s for s in streams if s['kind'] == 'relay' and s['id'].startswith('stream:relay:cross'))
        local = next(s for s in streams if s['kind'] == 'relay' and s['id'].startswith('stream:relay:local'))
        alert = next(s for s in streams if s['kind'] == 'alert')
        assert cross['from_id'] == 'planet:codex' and cross['to_id'] == 'planet:claude'
        assert cross['active'] is True and cross['same_planet'] is False
        assert local['from_id'] == 'sat:thread:up' and local['to_id'] == 'sat:thread:peer'
        assert local['same_planet'] is True and local['active'] is False
        assert alert['from_id'] == 'sat:thread:up' and alert['to_id'] == 'planet:codex'
        assert alert['active'] is True

    def test_galaxy_hard_caps_and_deduped_terminal_receipts(self):
        now = time.time()
        threads = [_make_thread(f't-{i}', running=True, engine='pi', updated_at=now - 1)
                   for i in range(4)]
        subagents = {t['id']: [_galaxy_run(f'r-{t["id"]}-{i}', t['id'], 'pi') for i in range(6)]
                     for t in threads}
        recent = [_galaxy_run(f'done-{i}', 't-0', 'pi', status='done', finished_at=now - 2)
                  for i in range(40)]
        db = GalaxyDb(threads=threads, subagents=subagents, recent=recent)

        async def run():
            return await build_monitor_snapshot(db=db)

        orbit = anyio_run(run)['orbit']
        assert len(orbit['planets']) <= 6
        assert len(orbit['satellites']) <= 24
        assert len(orbit['streams']) <= 32
        assert len({s['id'] for s in orbit['satellites']}) == len(orbit['satellites'])
        assert len({s['id'] for s in orbit['streams']}) == len(orbit['streams'])
        assert orbit['streams'], '运行中派单应保留光流'

    def test_missing_optional_db_methods_degrade_and_legacy_orbit_is_unchanged(self):
        class MinimalDb:
            def list_threads_with_last_messages(self, limit=100):
                return ([_make_thread('t', running=True, engine='codex')], {})

            def list_running_subagent_runs_for_thread(self, thread_id):
                return []

        async def run():
            return await build_monitor_snapshot(db=MinimalDb())

        orbit = anyio_run(run)['orbit']
        assert {'core', 'workers', 'relay_links', 'sentinels', 'planets', 'satellites', 'streams'} <= set(orbit)
        assert len(orbit['sentinels']) == 3
        assert orbit['planets'][0]['engine'] == 'codex'
        assert orbit['satellites'][0]['kind'] == 'thread'


def anyio_run(awaitable):
    import anyio
    return anyio.run(awaitable)


def test_monitor_interrupted_inbox_kind_overrides_done_status_and_event(tmp_path):
    now = time.time()
    thread = _make_thread('t-derived', title='派生中断会话', last_status='done',
                          updated_at=now - 60, last_done_at=now - 60)
    thread['inbox_kind'] = 'interrupted'
    assert _thread_status(thread) == 'interrupted'
    app = _make_app(FakeDb(threads=[thread]), static_dir=tmp_path)
    data = TestClient(app).get('/api/monitor/snapshot').json()
    active = next(item for item in data['active_threads'] if item['id'] == 't-derived')
    assert active['status'] == 'interrupted'
    events = data['recent_events']
    assert any(event['kind'] == 'thread_interrupted' and event['thread_id'] == 't-derived'
               for event in events)
    assert not any(event['kind'] == 'thread_done' and event['thread_id'] == 't-derived'
                   for event in events)


def test_monitor_db_fallback_derives_interrupted_without_done_display(tmp_path):
    from modules.db import HubDatabase

    database = HubDatabase(tmp_path / 'monitor.db')
    try:
        thread = database.create_thread(title='看门狗自动收尾', preferred_engine='codex')
        tid = thread['id']
        message = database.add_message(tid, 'assistant', '已保留的部分结论。', status='done')
        database.update_message(message['id'], stage_metrics={
            'silence_watchdog': {'state': 'auto_ended', 'draining': False},
        })
        database.set_thread_run_state(tid, last_status='done', unread_done=1)
        app = _make_app(database, static_dir=tmp_path)
        data = TestClient(app).get('/api/monitor/snapshot').json()
        active = next(item for item in data['active_threads'] if item['id'] == tid)
        assert active['status'] == 'interrupted'
        assert any(event['kind'] == 'thread_interrupted' and event['thread_id'] == tid
                   for event in data['recent_events'])
        assert not any(event['kind'] == 'thread_done' and event['thread_id'] == tid
                       for event in data['recent_events'])
    finally:
        database.close()


@pytest.mark.parametrize('signal', ['watchdog', 'plan_failed', 'plan_unfinished'])
def test_monitor_raw_effective_outcome_overrides_persisted_done(tmp_path, signal):
    now = time.time()
    thread = _make_thread('t-effective', title='有效终态覆盖', last_status='done',
                          updated_at=now - 60, last_done_at=now - 60)
    if signal == 'watchdog':
        thread['stage_metrics'] = {'silence_watchdog': {'state': 'auto_ended'}}
    else:
        status = 'failed' if signal == 'plan_failed' else 'pending'
        thread['stored_plans'] = [{
            'name': 'update_plan',
            'detail': {'steps': [{'status': status, 'title': '步骤 1'}]},
        }]

    assert _thread_status(thread) == 'interrupted'
    app = _make_app(FakeDb(threads=[thread]), static_dir=tmp_path)
    data = TestClient(app).get('/api/monitor/snapshot').json()
    active = next(item for item in data['active_threads'] if item['id'] == 't-effective')
    assert active['status'] == 'interrupted'
    assert any(event['kind'] == 'thread_interrupted' and event['thread_id'] == 't-effective'
               for event in data['recent_events'])
    assert not any(event['kind'] == 'thread_done' and event['thread_id'] == 't-effective'
                   for event in data['recent_events'])

