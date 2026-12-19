"""子代理账号自动切号精简测试：stderr 硬 429、正文软 429、显式账号不切号。"""
import asyncio
import json
import time

import pytest

from modules import account_failover as af
from modules import engine_accounts as ea
from modules import subagent_harness as sh
from modules.db import HubDatabase

# 非默认账号必须是 32 位十六进制，才能映射到独立 HOME。
ACC2 = 'a' * 32
MODEL = 'deepseek-v4.1-flash'


class _FakeStream:
    """同一条字节流同时支持 stdout 异步迭代与 stderr.read() 排空。"""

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


class _FakeStdin:
    def write(self, data):
        pass

    async def drain(self):
        pass

    def close(self):
        pass


class FakeProc:
    """假异步子进程：按预设输出与退出码结束。"""

    def __init__(self, stdout: bytes = b'', stderr: bytes = b'', rc: int = 0):
        self.stdout = _FakeStream(stdout)
        self.stderr = _FakeStream(stderr)
        self.stdin = _FakeStdin()
        self.returncode = None
        self._rc = rc

    @property
    def pid(self):
        # 让 _stop_group 的 os.killpg 直接抛 ProcessLookupError，避免误杀真实进程。
        raise ProcessLookupError

    async def wait(self):
        self.returncode = self._rc
        return self._rc


@pytest.fixture
def hub(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    (home / '.engine-accounts' / 'workbuddy' / ACC2).mkdir(parents=True)
    # 账号 HOME 与索引根全部指向临时目录，避免污染真实账号。
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(af, 'HOME_DIR', home)
    monkeypatch.setattr(sh, 'HOME_DIR', home)
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
    # 默认槽位视为已登录，账号组才会保留 default 项。
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *args, **kwargs: True)
    monkeypatch.setattr(sh, 'snap_mod', None)
    db = HubDatabase(tmp_path / 'hub.db')
    db.set_setting(ea.INDEX, {'workbuddy': {'active': 'default', 'items': [
        {'id': 'default', 'name': 'htw'}, {'id': ACC2, 'name': 'zyd'}]}})
    ws = tmp_path / 'ws'
    ws.mkdir()
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    yield db, ws
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    db.close()


def _install_proc(monkeypatch, calls, *, htw_stdout=b'', htw_stderr=b'', htw_rc=0,
                  zyd_stdout=b'done_by_zyd\n'):
    """按 env['HOME'] 分流：命中 ACC2 目录返回成功账号，否则返回首个账号。"""

    async def fake_exec(*cmd, env=None, **_kwargs):
        calls.append(list(cmd))
        if ACC2 in str((env or {}).get('HOME', '')):
            return FakeProc(stdout=zyd_stdout, rc=0)
        return FakeProc(stdout=htw_stdout, stderr=htw_stderr, rc=htw_rc)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)


def test_subagent_stderr_429_failover_preserves_model(hub, monkeypatch):
    db, ws = hub
    calls = []
    _install_proc(monkeypatch, calls, htw_stderr=b'HTTP 429 RESOURCE_EXHAUSTED\n', htw_rc=1)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False))
    assert result['ok'] is True
    assert len(calls) == 2
    # 切号后仍需沿用显式模型与思考深度。
    assert all(MODEL in cmd and 'max' in cmd for cmd in calls)
    assert ea.active(db, 'workbuddy') == ACC2
    row = db.get_subagent_run(result['run_id'])
    assert '自动切至' in row['routing_reason']
    assert row['stage_metrics']['account_switches']


def test_subagent_soft_429_rc0_failover(hub, monkeypatch):
    db, ws = hub
    calls = []
    soft_429 = '429 您的使用量已超出频率限制，将在 2026-12-08 12:10:03 UTC+8 重置，您也可以切换其他模型继续使用。\n'
    _install_proc(monkeypatch, calls, htw_stdout=soft_429.encode(), htw_rc=0)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False))
    assert result['ok'] is True
    assert len(calls) == 2
    assert 'done_by_zyd' in result['content']
    assert ea.active(db, 'workbuddy') == ACC2


def test_subagent_stderr_429_failover_marks_exhausted_once(hub, monkeypatch):
    """子代理允许自动切号时，耗尽落库只调用一次 mark_account_exhausted。"""
    db, ws = hub
    calls = []
    _install_proc(monkeypatch, calls, htw_stderr=b'HTTP 429 RESOURCE_EXHAUSTED\n', htw_rc=1)
    recorded = []
    original = af.mark_account_exhausted

    def spy(*args, **kwargs):
        recorded.append(args)
        return original(*args, **kwargs)

    monkeypatch.setattr(af, 'mark_account_exhausted', spy)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False))
    assert result['ok'] is True
    assert len(calls) == 2
    assert ea.active(db, 'workbuddy') == ACC2
    assert [args[2] for args in recorded] == ['default']


def test_subagent_stderr_429_failover_marks_and_broadcasts_once(hub, monkeypatch):
    """子代理允许自动切号时，耗尽落库只调用一次统一通知入口并广播。"""
    db, ws = hub
    calls = []
    _install_proc(monkeypatch, calls, htw_stderr=b'HTTP 429 RESOURCE_EXHAUSTED\n', htw_rc=1)
    recorded = []
    events = []
    original = af.record_cooldown_and_notify

    def spy(*args, **kwargs):
        recorded.append((args, kwargs))
        return original(*args, **kwargs)

    class ProgressOwner:
        def broadcast_global(self, event):
            events.append(event)

        def on_progress(self, event):
            pass

    monkeypatch.setattr(af, 'record_cooldown_and_notify', spy)
    owner = ProgressOwner()
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False, on_progress=owner.on_progress))
    assert result['ok'] is True
    assert len(calls) == 2
    assert ea.active(db, 'workbuddy') == ACC2
    assert len(recorded) == 1
    args, kwargs = recorded[0]
    assert args == (db, 'workbuddy', 'default', MODEL)
    assert kwargs['kind'] == 'exhausted'
    assert kwargs['broadcaster'] == owner.broadcast_global
    assert events == [{
        'type': 'usage_updated', 'engine': 'workbuddy', 'account': 'default',
        'model': MODEL, 'cooldowns_changed': True,
    }]


@pytest.mark.parametrize('lock_kind', ['locked', 'explicit'])
def test_subagent_single_account_429_records_and_broadcasts_once(hub, monkeypatch, lock_kind):
    """锁定或显式账号不切号，但仍只落库一次并发送用量更新广播。"""
    db, ws = hub
    if lock_kind == 'locked':
        db.set_setting('ui_prefs', {'subagent_account_locks': {'workbuddy': 'default'}})
    calls = []
    _install_proc(monkeypatch, calls, htw_stderr=b'HTTP 429 RESOURCE_EXHAUSTED\n', htw_rc=1)
    recorded = []
    events = []
    original = af.record_cooldown_and_notify

    def spy(*args, **kwargs):
        recorded.append((args, kwargs))
        return original(*args, **kwargs)

    class ProgressOwner:
        def broadcast_global(self, event):
            events.append(event)

        def on_progress(self, event):
            pass

    monkeypatch.setattr(af, 'record_cooldown_and_notify', spy)
    owner = ProgressOwner()
    explicit = {'account': 'default', 'explicit_account': True} if lock_kind == 'explicit' else {}
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, on_progress=owner.on_progress, **explicit))
    assert result['ok'] is False
    assert len(calls) == 1
    assert ea.active(db, 'workbuddy') == 'default'
    assert len(recorded) == 1
    assert recorded[0][0] == (db, 'workbuddy', 'default', MODEL)
    assert events == [{
        'type': 'usage_updated', 'engine': 'workbuddy', 'account': 'default',
        'model': MODEL, 'cooldowns_changed': True,
    }]


def test_subagent_429_broadcast_failure_does_not_break_failover(hub, monkeypatch):
    db, ws = hub
    calls = []
    _install_proc(monkeypatch, calls, htw_stderr=b'HTTP 429 RESOURCE_EXHAUSTED\n', htw_rc=1)

    class ProgressOwner:
        def broadcast_global(self, event):
            raise RuntimeError('frontend unavailable')

        def on_progress(self, event):
            pass

    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False, on_progress=ProgressOwner().on_progress))
    assert result['ok'] is True
    assert len(calls) == 2


def test_subagent_429_broadcasts_through_nested_progress_closures(hub, monkeypatch):
    """复现生产回调链：update_child -> _on_progress -> 闭包捕获 runner 实例。"""
    db, ws = hub
    calls = []
    _install_proc(monkeypatch, calls, htw_stderr=b'HTTP 429 RESOURCE_EXHAUSTED\n', htw_rc=1)

    class Runner:
        def __init__(self):
            self.events = []
            self.progress_calls = 0

        def broadcast_global(self, event):
            self.events.append(event)

    runner = Runner()

    def make_progress_callback():
        def _on_progress():
            runner.progress_calls += 1

        def update_child(event):
            _on_progress()

        return update_child

    callback = make_progress_callback()

    async def scenario():
        assert sh._get_usage_broadcaster(callback) == runner.broadcast_global
        return await sh.run_harness_subagent(
            'workbuddy', '修任务', str(ws), permission_mode='plan', model=MODEL,
            db=db, account='default', explicit_account=True, on_progress=callback,
        )

    result = asyncio.run(scenario())
    assert result['ok'] is False
    assert len(calls) == 1
    assert runner.progress_calls > 0
    assert runner.events == [{
        'type': 'usage_updated', 'engine': 'workbuddy', 'account': 'default',
        'model': MODEL, 'cooldowns_changed': True,
    }]


def test_subagent_transient_429_uses_unified_rate_limit_notification(hub, monkeypatch):
    db, ws = hub
    monkeypatch.setattr(sh, 'RATE_LIMIT_MAX_WAIT_RETRIES', 0)
    _install_proc(monkeypatch, [], htw_stderr=b'HTTP 429 Too Many Requests\n', htw_rc=1)
    recorded = []
    events = []
    original = af.record_cooldown_and_notify

    def spy(*args, **kwargs):
        recorded.append((args, kwargs))
        return original(*args, **kwargs)

    class ProgressOwner:
        def broadcast_global(self, event):
            events.append(event)

        def on_progress(self, event):
            pass

    monkeypatch.setattr(af, 'record_cooldown_and_notify', spy)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, db=db, account='default', explicit_account=True,
        on_progress=ProgressOwner().on_progress))
    assert result['ok'] is False
    assert len(recorded) == 1
    assert recorded[0][1]['kind'] == 'rate_limit'
    assert events == [{
        'type': 'usage_updated', 'engine': 'workbuddy', 'account': 'default',
        'model': MODEL, 'cooldowns_changed': True,
    }]


def test_usage_broadcaster_lookup_is_optional():
    assert sh._get_usage_broadcaster(None) is None

    async def scenario():
        assert sh._get_usage_broadcaster(None) is None
        assert sh._get_usage_broadcaster(lambda event: None) is None

    asyncio.run(scenario())


def test_subagent_explicit_account_no_failover(hub, monkeypatch):
    db, ws = hub
    calls = []
    _install_proc(monkeypatch, calls, htw_stderr=b'HTTP 429 RESOURCE_EXHAUSTED\n', htw_rc=1)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, account='default', explicit_account=True))
    # 显式指定账号时只跑一次，绝不自动切号。
    assert result['ok'] is False
    assert len(calls) == 1
    assert ea.active(db, 'workbuddy') == 'default'


def test_subagent_all_accounts_exhausted_stops_without_cross_channel(hub, monkeypatch):
    db, ws = hub
    calls = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        calls.append(list(cmd))
        # 所有账号统一返回硬 429，模拟该渠道额度整体耗尽。
        return FakeProc(stderr=b'HTTP 429 RESOURCE_EXHAUSTED\n', rc=1)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False))
    assert result['ok'] is False
    assert len(calls) == 2
    assert result['all_accounts_exhausted'] is True
    assert result['replan_needed'] is True
    assert '已尝试该渠道全部已登录可用账号' in result['error']
    assert '渠道额度已耗尽' in result['formatted_report']
    assert '严禁擅自改派其他渠道' in result['formatted_report']
    assert db.get_subagent_run(result['run_id'])['stage_metrics']['all_accounts_exhausted'] is True


def test_subagent_all_accounts_exhausted_when_backup_already_in_cooldown(hub, monkeypatch):
    db, ws = hub
    calls = []
    # 备用账号先进入冷却，主账号软 429 后已无处可切。
    af.mark_account_exhausted(db, 'workbuddy', ACC2, MODEL, reason='429 额度已用尽')
    soft_429 = '429 您的使用量已超出频率限制，将在 2026-12-08 12:10:03 UTC+8 重置，您也可以切换其他模型继续使用。\n'

    async def fake_exec(*cmd, env=None, **_kwargs):
        calls.append(list(cmd))
        return FakeProc(stdout=soft_429.encode(), rc=0)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False))
    assert len(calls) == 1
    assert result['ok'] is False
    assert result['all_accounts_exhausted'] is True
    assert result['replan_needed'] is True
    assert result['content'] == ''
    assert '已尝试该渠道全部已登录可用账号' in result['error']
    assert '严禁擅自改派其他渠道' in result['formatted_report']


def test_subagent_non_quota_codex_json_error_exposed(hub, monkeypatch):
    db, ws = hub
    db.set_setting(ea.INDEX, {'codex': {'active': 'default', 'items': [
        {'id': 'default', 'name': 'OpenAI 官方 API'}]}})
    # 单行 JSON 的 turn.failed 事件，内层 message 字段仍是 JSON 编码。
    payload = json.dumps({'type': 'turn.failed', 'error': {'message': json.dumps(
        {'error': {'code': 'codex_byok_restricted_by_api_credit_promo',
                   'message': 'This organization cannot be used for Codex usage'}})}}) + '\n'

    async def fake_exec(*cmd, env=None, **_kwargs):
        return FakeProc(stdout=payload.encode(), rc=1)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent('codex', '修任务', str(ws), permission_mode='plan',
        model='gpt-6.2-astra', db=db, explicit_account=False))
    assert result['ok'] is False
    # 非配额错误不触发切号，也不标记账号耗尽。
    assert result['all_accounts_exhausted'] is False
    assert '原生客户端执行失败（退出码 1）' in result['error']
    assert 'codex_byok_restricted_by_api_credit_promo' in result['error']
    assert 'This organization cannot be used for Codex usage' in result['error']
    assert 'codex_byok_restricted_by_api_credit_promo' in db.get_subagent_run(result['run_id'])['error_text']
    assert 'codex_byok_restricted_by_api_credit_promo' in result['formatted_report']


def _record_expiring_snapshots(db):
    """记录两条 WorkBuddy 积分快照：默认号 10 天后到期，ACC2 明天到期。"""
    now = time.time()
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        {'account_id': 'default', 'display_mode': 'credits', 'credits_remaining': 500,
         'credit_expiries': [{'expires_at': now + 10 * 86400, 'remain': 500}]},
        {'account_id': ACC2, 'display_mode': 'credits', 'credits_remaining': 20,
         'credit_expiries': [{'expires_at': now + 86400, 'remain': 20}]},
    ], now=now)


def test_subagent_workbuddy_expiring_credits_pre_switch(hub, monkeypatch):
    """当前账号未耗尽但同站有更早到期账号时，发前直接预切，只跑一次子进程。"""
    db, ws = hub
    _record_expiring_snapshots(db)
    calls = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        # 账号目录通过 HOME 传递，记录 HOME 才能确认子进程实际落在哪个账号。
        calls.append({'cmd': list(cmd), 'home': str((env or {}).get('HOME', ''))})
        return FakeProc(stdout=b'done_by_zyd\n', rc=0)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False))
    assert result['ok'] is True
    # 预切发生在首轮执行前，因此只会拉起一次子进程，且直接落在 ACC2 目录。
    assert len(calls) == 1
    assert ACC2 in calls[0]['home']
    assert 'done_by_zyd' in result['content']
    assert ea.active(db, 'workbuddy') == ACC2
    row = db.get_subagent_run(result['run_id'])
    assert '优先消耗即将到期积分' in row['routing_reason']
    assert row['stage_metrics']['account_switches'][0]['trigger'] == 'expiring_credits'


def test_subagent_workbuddy_expiring_credits_respects_explicit_account(hub, monkeypatch):
    """显式指定账号时不因积分到期预切，仍在 default 执行并保持 active 不变。"""
    db, ws = hub
    _record_expiring_snapshots(db)
    calls = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        calls.append({'cmd': list(cmd), 'home': str((env or {}).get('HOME', ''))})
        return FakeProc(stdout=b'done_by_htw\n', rc=0)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, account='default', explicit_account=True))
    assert result['ok'] is True
    assert len(calls) == 1
    assert ACC2 not in calls[0]['home']
    assert 'done_by_htw' in result['content']
    assert ea.active(db, 'workbuddy') == 'default'
    row = db.get_subagent_run(result['run_id'])
    assert '优先消耗即将到期积分' not in row['routing_reason']
    assert not row['stage_metrics'].get('account_switches')

