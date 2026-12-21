"""P0-3 共享实时用量落库、429 冷却与 settings 缓存写后失效单测。"""
from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from modules import account_failover
from modules import custom_providers as cp
from modules.cli_runners import StreamTurnAccumulator
from modules.db import HubDatabase
from modules.live_usage_sink import (
    ThrottledLiveUsageSink,
    record_provider_or_engine_429,
    record_rate_limit_cooldown,
)


@pytest.fixture
def db(tmp_path):
    """每个用例使用独立临时 SQLite 库，绝不触碰线上 hub.db。"""
    database = HubDatabase(tmp_path / 'live_usage_fixture.db')
    try:
        yield database
    finally:
        database.close()


def test_throttled_live_usage_sink_throttle_dedupe_and_force_flush():
    """首帧立即落库，窗口内合并待写，重复签名去重，force_flush 强制补写。"""
    clock = [100.0]
    flushed = []
    events = []
    sink = ThrottledLiveUsageSink(
        flushed.append, broadcast_fn=events.append, interval_sec=1.0, clock=lambda: clock[0])

    # 零用量不得触发落库或广播。
    assert sink.update({'input_tokens': 0, 'output_tokens': 0, 'cost_usd': 0}) is False
    assert not flushed and not events

    first = {'input_tokens': 10, 'cached_tokens': 2, 'output_tokens': 5, 'cost_usd': 0.001}
    assert sink.update(first) is True
    assert len(flushed) == 1
    assert flushed[0]['input_tokens'] == 10 and flushed[0]['cost_usd'] == 0.001
    assert events == [{'type': 'usage_updated'}]

    # 相同签名必须去重，即使仍在节流窗口内也不得重复写库。
    assert sink.update(dict(first)) is False
    assert len(flushed) == 1 and len(events) == 1

    # 窗口内签名变化只记录待写，不立即落库。
    clock[0] = 100.4
    assert sink.update({'input_tokens': 20, 'output_tokens': 8, 'cost_usd': 0.002}) is False
    assert len(flushed) == 1
    assert sink.has_pending is True

    # force_flush 忽略间隔强制补写最后一次待写快照。
    assert sink.force_flush() is True
    assert len(flushed) == 2
    assert flushed[-1]['input_tokens'] == 20 and flushed[-1]['output_tokens'] == 8
    assert len(events) == 2 and events[-1] == {'type': 'usage_updated'}
    assert sink.has_pending is False

    # 无待写变化时 force_flush 不重复落库。
    assert sink.force_flush() is False
    assert len(flushed) == 2

    # 超过节流间隔后新签名恢复立即落库。
    clock[0] = 101.6
    assert sink.update({'input_tokens': 30, 'output_tokens': 9, 'cost_usd': 0.003}) is True
    assert len(flushed) == 3 and flushed[-1]['input_tokens'] == 30


def test_live_usage_sink_message_and_subagent_run_callbacks(db):
    """ThrottledLiveUsageSink 支持主会话 message 与子代理 subagent_run 两种落库回调。"""
    clock = [200.0]
    events = []
    thread = db.create_thread(title='实时用量回调')
    tid = thread['id']
    msg = db.add_message(tid, 'assistant', '', engine='custom_demo', model='gpt-test')
    run = db.create_subagent_run(
        thread_id=tid, message_id=msg['id'], task='子任务', harness='custom_demo', model='gpt-test')

    msg_sink = ThrottledLiveUsageSink.for_message(
        db, msg['id'], thread_id=tid, broadcast_fn=events.append,
        interval_sec=1.0, clock=lambda: clock[0])
    assert msg_sink.update({
        'input_tokens': 120, 'cached_tokens': 20, 'output_tokens': 30,
        'reasoning_tokens': 5, 'cost_usd': 0.012,
    }) is True
    stored_msg = next(item for item in db.list_messages(tid) if item['id'] == msg['id'])
    assert (stored_msg['input_tokens'], stored_msg['cached_tokens'], stored_msg['output_tokens']) == (120, 20, 30)
    assert stored_msg['reasoning_tokens'] == 5 and stored_msg['cost_usd'] == pytest.approx(0.012)

    run_sink = ThrottledLiveUsageSink.for_subagent_run(
        db, run['id'], broadcast_fn=events.append, interval_sec=1.0, clock=lambda: clock[0])
    assert run_sink.update({
        'input_tokens': 60, 'output_tokens': 10, 'cost_usd': 0.004,
    }) is True
    stored_run = db.get_subagent_run(run['id'])
    assert (stored_run['input_tokens'], stored_run['output_tokens']) == (60, 10)
    assert stored_run['cost_usd'] == pytest.approx(0.004)
    assert events == [{'type': 'usage_updated'}, {'type': 'usage_updated'}]


def test_record_rate_limit_cooldown_persists_and_broadcasts(db):
    """统一 429 冷却辅助落库 rate_limit 冷却并广播 cooldowns_changed。"""
    events = []
    entry = record_rate_limit_cooldown(
        db, 'custom:demo_provider', 'default', 'gpt-test',
        'HTTP 429 Too Many Requests: rate limit exceeded', broadcast_fn=events.append)
    assert entry is not None and entry['kind'] == 'rate_limit'
    assert entry['engine'] == 'custom:demo_provider'
    stored = db.get_setting(account_failover.EXHAUSTED_SETTING_KEY)
    assert isinstance(stored, dict)
    matched = [value for key, value in stored.items() if key.startswith('custom:demo_provider:default:')]
    assert matched and matched[0]['kind'] == 'rate_limit'
    assert events == [{'type': 'usage_updated', 'engine': 'custom:demo_provider', 'cooldowns_changed': True}]

    # 别名入口与容错广播：广播异常不得向调用方抛出。
    events.clear()
    entry2 = record_provider_or_engine_429(
        db, 'custom:demo_provider', 'default', 'gpt-test', '429 rate limit',
        broadcast_fn=lambda payload: (_ for _ in ()).throw(RuntimeError('boom')))
    assert entry2 is not None and entry2['kind'] == 'rate_limit'
    # db 为空时不落库也不广播。
    called = []
    assert record_rate_limit_cooldown(
        None, 'custom:demo_provider', 'default', 'gpt-test', '429',
        broadcast_fn=called.append) is None
    assert called == []


def test_custom_provider_http_429_records_cooldown_without_changing_error(db, tmp_path, monkeypatch):
    """自定义渠道命中 HTTP 429 时落库冷却，并保持原有错误返回文案不变。"""
    provider = {
        'id': 'custom_429_fixture',
        'name': '429 渠道',
        'base_url': 'https://example.test/v1',
        'api_key': 'fixture-key',
        'models': ['gpt-test'],
        'default_model': 'gpt-test',
    }
    events = []

    class Progress:
        def broadcast_global(self, event):
            events.append(event)

        def __call__(self):
            pass

    original_client = httpx.AsyncClient

    def upstream(request):
        return httpx.Response(
            429, headers={'content-type': 'application/json'},
            text='{"error":{"message":"Too Many Requests, rate limit exceeded"}}')

    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **_: original_client(
        transport=httpx.MockTransport(upstream)))
    acc = StreamTurnAccumulator('custom_429_fixture', model='gpt-test')
    rc, error = asyncio.run(cp.run_openai_chat_agent_turn(
        provider, 'gpt-test', '', '测试限流', str(tmp_path), 'plan', None,
        acc, Progress(), lambda: False, db=db))
    assert (rc, error) == (1, '自定义 API 返回 HTTP 429')

    stored = db.get_setting(account_failover.EXHAUSTED_SETTING_KEY)
    assert isinstance(stored, dict)
    matched = [value for key, value in stored.items() if key.startswith('custom:custom_429_fixture:default:')]
    assert matched and matched[0]['kind'] == 'rate_limit'
    assert matched[0]['model'] == 'gpt-test'
    assert any(event.get('type') == 'usage_updated' and event.get('cooldowns_changed')
               and event.get('engine') == 'custom:custom_429_fixture' for event in events)


def test_custom_provider_live_usage_persists_and_broadcasts(db, tmp_path, monkeypatch):
    """自定义渠道流式收到上游 usage 时按节流实时落库 message 并广播 usage_updated。"""
    provider = {
        'id': 'custom_live_fixture',
        'name': '实时用量渠道',
        'base_url': 'https://example.test/v1',
        'api_key': 'fixture-key',
        'models': ['gpt-4.1-mini'],
        'default_model': 'gpt-4.1-mini',
    }
    events = []

    class Progress:
        def broadcast_global(self, event):
            events.append(event)

        def __call__(self):
            pass

    original_client = httpx.AsyncClient

    def upstream(request):
        chunks = [
            {'choices': [{'delta': {'content': '你好'}}]},
            {'choices': [], 'usage': {'prompt_tokens': 100, 'completion_tokens': 20}},
        ]
        body = ''.join(f'data: {json.dumps(chunk, ensure_ascii=False)}\n\n' for chunk in chunks)
        body += 'data: [DONE]\n\n'
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=body)

    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **_: original_client(
        transport=httpx.MockTransport(upstream)))
    tid = db.create_thread(title='自定义实时用量')['id']
    mid = db.add_message(tid, 'assistant', '', engine='custom_live_fixture', model='gpt-4.1-mini')['id']
    acc = StreamTurnAccumulator('custom_live_fixture', model='gpt-4.1-mini')
    rc, error = asyncio.run(cp.run_openai_chat_agent_turn(
        provider, 'gpt-4.1-mini', '', '你好', str(tmp_path), 'plan', None,
        acc, Progress(), lambda: False, db=db, thread_id=tid, message_id=mid))
    assert (rc, error) == (0, '')
    stored = next(item for item in db.list_messages(tid) if item['id'] == mid)
    assert (stored['input_tokens'], stored['output_tokens']) == (100, 20)
    assert stored['cost_usd'] > 0
    assert any(event.get('type') == 'usage_updated' for event in events)


def test_db_write_thread_choice_auto_invalidates_settings_cache_without_flag(db):
    """即使 _after_write 不传 affects_settings=True，旁路写 thread_model_choice 也会失效缓存。"""
    key = 'thread_model_choice:thread-cache-guard'
    db.set_setting(key, {'preferred_account': 'old-account'})
    assert db.get_setting(key) == {'preferred_account': 'old-account'}
    assert key in db._settings_cache

    with db._lock:
        with db._connect() as conn:
            db._write_thread_choice_for_conn(conn, 'thread-cache-guard', {'preferred_account': 'new-account'})
        # 模拟调用方遗漏 affects_settings=True 的旁路调用。
        db._after_write()

    assert db._settings_cache == {}
    assert db.get_setting(key) == {'preferred_account': 'new-account'}

    # 原有静态方法签名保持向后兼容，仍可直接写 settings 表。
    with db._connect() as conn:
        HubDatabase._write_thread_choice(conn, 'thread-cache-guard', {'preferred_account': 'static-account'})
        row = conn.execute('SELECT value_json FROM settings WHERE key=?', (key,)).fetchone()
    assert json.loads(row['value_json']) == {'preferred_account': 'static-account'}


def test_cli_runners_builtin_agent_passes_db_message_and_broadcast_to_custom_providers(
        db, tmp_path, monkeypatch):
    """cli_runners 调用 custom_providers 时透传 db/message_id 并挂载全局广播。"""
    from modules import cli_discovery as cd
    from modules import cli_runners as cr
    from modules.exit_proxy import LocalExitProxyRouter
    from modules.live_usage_sink import resolve_usage_broadcaster

    db.set_setting(cp.CUSTOM_PROVIDERS_KEY, [dict(
        id='custom_builtin_agent', name='内置 Agent', base_url='https://example.test/v1',
        api_key='fixture-key', protocol='openai', models=['gpt-test'],
        default_model='gpt-test', default_exit='oracle_sg')])
    db.set_setting('ui_prefs', {'auto_title_enabled': False})
    tid = db.create_thread(workspace_dir=str(tmp_path))['id']
    mid = db.add_message(tid, 'assistant', '', engine=cd.BUILTIN_AGENT_ID, model='gpt-test')['id']
    runner = cr.ThreadRunManager(db, LocalExitProxyRouter(port=0))
    captured = {}

    async def fake_turn(provider, model, effort, prompt, workspace_dir, permission_mode,
                        proxy_url, acc, on_progress, is_cancelled, **kwargs):
        captured.update(provider=provider, kwargs=kwargs, on_progress=on_progress)
        return 0, ''

    monkeypatch.setattr(cr, 'run_openai_chat_agent_turn', fake_turn)
    monkeypatch.setattr(cr, 'get_runner_user_env', lambda: ({'HOME': str(tmp_path)}, None))
    monkeypatch.setattr(runner.exit_router, 'build_cli_env', lambda env, *a, **kw: env)
    acc, rc, err = asyncio.run(runner._execute_cli_once(
        thread_id=tid, assistant_msg_id=mid, engine=cd.BUILTIN_AGENT_ID,
        prompt_to_send='测试透传', workspace_dir=str(tmp_path), model='', effort='',
        permission_mode='plan', effective_exit='oracle_sg', resume_session_id=None,
        exit_ip='', progress=lambda: None))
    assert (rc, err) == (0, '')
    assert captured['provider']['id'] == 'custom_builtin_agent'
    assert captured['kwargs']['db'] is db
    assert captured['kwargs']['message_id'] == mid
    assert captured['kwargs']['thread_id'] == tid
    assert callable(resolve_usage_broadcaster(captured['on_progress']))


@pytest.mark.parametrize('case,lane', [
    ({'read_only': True}, 'readonly'),
    ({'permission_mode': 'plan'}, 'readonly'),
    ({'task_kind': 'review'}, 'readonly'),
    ({}, 'write'),
])
def test_subagent_streaming_live_usage_lane_and_force_flush(
        db, tmp_path, monkeypatch, case, lane):
    """子代理流式期间实时落库并在 finally 强制补写；只读模式走 readonly 快车道。"""
    from modules import account_concurrency as ac
    from modules import account_failover as af
    from modules import engine_accounts as ea
    from modules import subagent_harness as sh

    ws = tmp_path / 'ws'
    ws.mkdir()
    db.set_setting('ui_prefs', {'auto_switch_account': False, 'auto_title_enabled': False})
    monkeypatch.setattr(sh, 'snap_mod', None)
    monkeypatch.setattr(sh.cli, 'get_runner_user_env', lambda: ({'HOME': str(tmp_path)}, None))
    monkeypatch.setattr(af, 'is_account_ready', lambda *a, **k: True)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: True)

    lanes = []

    class FakeLease:
        account_id = 'default'
        mode = 'primary'
        waited_sec = 0.0

        def release(self):
            pass

    async def fake_acquire(engine, candidate_accounts, **kwargs):
        lanes.append(kwargs.get('lane'))
        return FakeLease()

    monkeypatch.setattr(ac, 'async_acquire_account_slot_with_queue', fake_acquire)

    class FakeStream:
        def __init__(self, data: bytes):
            self._data, self._pos = data, 0

        def __aiter__(self):
            return self

        async def __anext__(self):
            if self._pos >= len(self._data):
                raise StopAsyncIteration
            end = self._data.find(b'\n', self._pos)
            end = len(self._data) if end < 0 else end + 1
            chunk = self._data[self._pos:end]
            self._pos = end
            return chunk

        async def read(self, size: int = -1):
            chunk = self._data[self._pos:self._pos + size] if size > 0 else self._data[self._pos:]
            self._pos += len(chunk)
            return chunk

    class FakeStdin:
        def write(self, data):
            pass

        async def drain(self):
            pass

        def close(self):
            pass

    class FakeProc:
        def __init__(self, stdout: bytes, rc: int = 0):
            self.stdout = FakeStream(stdout)
            self.stderr = FakeStream(b'')
            self.stdin = FakeStdin()
            self.returncode = None
            self._rc = rc

        @property
        def pid(self):
            raise ProcessLookupError

        async def wait(self):
            self.returncode = self._rc
            return self._rc

    stdout = (json.dumps({'type': 'thread.started', 'thread_id': 'sess-live'}) + '\n'
              + json.dumps({'type': 'turn.completed', 'usage': {'input_tokens': 100, 'output_tokens': 20}}) + '\n'
              + json.dumps({'type': 'item.completed', 'item': {
                  'id': 'm1', 'type': 'agent_message', 'text': '完成'}}) + '\n').encode()

    async def fake_exec(*cmd, env=None, **_kwargs):
        return FakeProc(stdout)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)

    real_sink_cls = sh.ThrottledLiveUsageSink
    created = []

    class SpySink(real_sink_cls):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self.records = []
            self.force_flush_calls = 0
            created.append(self)

        def record(self, usage, *, force=False):
            self.records.append(dict(usage))
            return super().record(usage, force=force)

        def force_flush(self, usage=None):
            self.force_flush_calls += 1
            return super().force_flush(usage)

    monkeypatch.setattr(sh, 'ThrottledLiveUsageSink', SpySink)
    params = dict(permission_mode='auto', task_kind='implement', read_only=False)
    params.update(case)
    result = asyncio.run(sh._run_harness_subagent_once(
        'codex', '流式用量测试', str(ws), model='gpt-5.3-codex', db=db,
        account='default', run_id='sa_live_usage', isolation_mode='off', **params))
    assert result['ok'], result
    assert lanes == [lane]
    assert created and created[0].records
    assert any(rec['input_tokens'] >= 100 and rec['output_tokens'] >= 20 for rec in created[0].records)
    assert created[0].force_flush_calls >= 1
    row = db.get_subagent_run('sa_live_usage')
    assert (row['input_tokens'], row['output_tokens']) == (100, 20)
