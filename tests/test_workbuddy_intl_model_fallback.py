"""WorkBuddy 国际站免费模型自动降级到 -sg 付费模型测试。"""
import asyncio
import json
import time

import pytest

from modules import account_failover as af
from modules import cli_runners
from modules import engine_accounts as ea
from modules import subagent_harness as sh
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter

FREE_MODEL = 'deepseek-v4.1-flash'
SG_MODEL = 'deepseek-v4.1-flash-sg'


def _policy(billing_mode, zero_rate, rate):
    return {
        'billing_mode': billing_mode,
        'zero_rate': zero_rate,
        'rate': rate,
    }


def test_workbuddy_intl_fallback_model_mapping(monkeypatch):
    """只有可信目录中的 0×限免模型且存在付费 -sg 变体时才返回降级模型。"""
    policies = {
        FREE_MODEL: _policy('free', True, 0.0),
        SG_MODEL: _policy('credits', False, 0.03),
        'hy3': _policy('free', True, 0.0),
        'glm-5.3': _policy('credits', False, 0.69),
    }

    def fake_policy(engine, model, *, db=None, account_id='', catalog=None):
        return policies.get(model, _policy('unknown', False, None))

    monkeypatch.setattr(af, 'get_model_billing_policy', fake_policy)
    monkeypatch.setattr(ea, 'account_site', lambda db, engine, acct: 'International')

    assert af.workbuddy_intl_fallback_model(
        None, 'workbuddy_intl', FREE_MODEL, account_id='a' * 32) == SG_MODEL
    assert af.workbuddy_intl_fallback_model(
        None, 'workbuddy', FREE_MODEL, account_id='a' * 32) == SG_MODEL
    assert af.workbuddy_intl_fallback_model(
        None, 'workbuddy_intl', SG_MODEL, account_id='a' * 32) == ''
    # 无同名 -sg 变体的免费模型不降级。
    assert af.workbuddy_intl_fallback_model(
        None, 'workbuddy_intl', 'hy3', account_id='a' * 32) == ''
    # 付费模型与非国际引擎不参与降级。
    assert af.workbuddy_intl_fallback_model(
        None, 'workbuddy_intl', 'glm-5.3', account_id='a' * 32) == ''
    assert af.workbuddy_intl_fallback_model(
        None, 'agy', FREE_MODEL, account_id='a' * 32) == ''

    monkeypatch.setattr(ea, 'account_site', lambda db, engine, acct: 'China')
    assert af.workbuddy_intl_fallback_model(
        None, 'workbuddy', FREE_MODEL, account_id='a' * 32) == ''


@pytest.fixture
def intl_hub(tmp_path, monkeypatch):
    """隔离 WorkBuddy 国际站账号目录、数据库与出口，避免污染真实账号。"""
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(af, 'HOME_DIR', home)
    monkeypatch.setattr(cli_runners, 'HOME_DIR', home)
    monkeypatch.setattr(sh, 'HOME_DIR', home)
    monkeypatch.setattr(af, 'is_account_ready', lambda *a, **k: True)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: False)
    monkeypatch.setattr(cli_runners, 'schedule_auto_title', lambda *a, **k: None)
    monkeypatch.setattr(sh, 'snap_mod', None)
    db = HubDatabase(tmp_path / 'hub.db')
    acc1 = ea.change(db, 'workbuddy_intl', name='intl-1')['items'][-1]['id']
    acc2 = ea.change(db, 'workbuddy_intl', name='intl-2')['items'][-1]['id']
    ea.change(db, 'workbuddy_intl', activate=acc1)
    ws = tmp_path / 'ws'
    ws.mkdir()
    router = LocalExitProxyRouter(port=0)

    async def fake_before_turn(_exit):
        return {'ok': True, 'ip': '1.2.3.4'}

    monkeypatch.setattr(router, 'before_turn', fake_before_turn)
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    yield db, ws, router, acc1, acc2
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    db.close()


def test_main_turn_falls_back_from_free_to_sg_after_accounts_exhausted(intl_hub, monkeypatch):
    """免费模型轮完国际站账号仍 429 时，自动降级到 -sg 付费模型并保留原首选模型。"""
    db, ws, router, acc1, acc2 = intl_hub
    calls = []
    tid = db.create_thread(workspace_dir=str(ws), preferred_engine='workbuddy_intl',
                           preferred_model=FREE_MODEL)['id']
    runner = ThreadRunManager(db, router)

    async def fake_exec(*, acc, progress, engine, prompt_to_send, model, effort,
                        effective_exit, resume_session_id, **kw):
        acct = ea.active(db, engine)
        calls.append((acct, model))
        if model == FREE_MODEL:
            acc.errors.append('HTTP 429 RESOURCE_EXHAUSTED')
            return acc, 1, ''
        acc.content = 'OK_SG'
        return acc, 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', fake_exec)
    monkeypatch.setattr(
        af, 'workbuddy_intl_fallback_model',
        lambda db, engine, model, *, account_id='': SG_MODEL if model == FREE_MODEL else '',
    )

    async def run():
        await runner.start_turn(
            tid, '你好', 'workbuddy_intl', model=FREE_MODEL, effort='high',
            exit_choice='vmrack_us', permission_mode='auto', workspace_dir=str(ws))
        task = runner._active_tasks.get(tid)
        if task is not None:
            await task

    asyncio.run(run())
    assert calls == [(acc1, FREE_MODEL), (acc2, FREE_MODEL), (acc2, SG_MODEL)]
    msg = [m for m in db.list_messages(tid) if m['role'] == 'assistant'][-1]
    assert msg['status'] == 'done'
    assert msg['content'] == 'OK_SG'
    assert msg['model'] == SG_MODEL
    fallbacks = msg['stage_metrics']['model_fallbacks']
    assert fallbacks and fallbacks[0]['from_model'] == FREE_MODEL
    assert fallbacks[0]['to_model'] == SG_MODEL
    # 会话首选模型保持免费模型，下一轮免费恢复后自然切回。
    assert db.get_thread(tid)['preferred_model'] == FREE_MODEL


class _FakeStream:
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


class _FakeProc:
    def __init__(self, stdout: bytes = b'', stderr: bytes = b'', rc: int = 0):
        self.stdout = _FakeStream(stdout)
        self.stderr = _FakeStream(stderr)
        self.stdin = _FakeStdin()
        self.returncode = None
        self._rc = rc

    @property
    def pid(self):
        raise ProcessLookupError

    async def wait(self):
        self.returncode = self._rc
        return self._rc


def test_subagent_falls_back_from_free_to_sg_on_429(intl_hub, monkeypatch):
    """子代理免费模型 429 且无其他可用账号时，自动降级到 -sg 并记录路由说明。"""
    db, ws, _router, acc1, _acc2 = intl_hub
    calls = []

    async def fake_exec(*cmd, env=None, **kwargs):
        calls.append(list(cmd))
        if SG_MODEL in cmd:
            return _FakeProc(stdout=b'done_by_sg\n', rc=0)
        return _FakeProc(stderr=b'HTTP 429 RESOURCE_EXHAUSTED\n', rc=1)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    monkeypatch.setattr(
        af, 'workbuddy_intl_fallback_model',
        lambda db, engine, model, *, account_id='': SG_MODEL if model == FREE_MODEL else '',
    )
    result = asyncio.run(sh.run_harness_subagent(
        'workbuddy_intl', '修任务', str(ws), permission_mode='plan',
        model=FREE_MODEL, effort='max', db=db, explicit_account=False))
    assert result['ok'] is True
    assert len(calls) == 3
    assert FREE_MODEL in calls[0] and FREE_MODEL in calls[1] and SG_MODEL in calls[2]
    assert result['model'] == SG_MODEL
    assert '自动降级' in result['routing_reason']
    row = db.get_subagent_run(result['run_id'])
    assert row['model'] == SG_MODEL
    assert row['stage_metrics']['model_fallbacks'][0]['from_model'] == FREE_MODEL
    assert row['stage_metrics']['model_fallbacks'][0]['to_model'] == SG_MODEL


def test_main_turn_pre_fallbacks_when_all_free_cooled_and_recovers(intl_hub, monkeypatch):
    """全部国际站账号的免费模型已在冷却期时，发前直接预降级到 -sg 最优积分号，免费恢复后自动切回。"""
    db, ws, router, acc1, acc2 = intl_hub
    af.record_credit_quota_snapshot(db, 'workbuddy_intl', acc1, {
        'display_mode': 'credits', 'credits_remaining': 10.0,
        'credits_capacity': 100.0, 'site': 'International',
    })
    af.record_credit_quota_snapshot(db, 'workbuddy_intl', acc2, {
        'display_mode': 'credits', 'credits_remaining': 85.0,
        'credits_capacity': 100.0, 'site': 'International',
    })
    monkeypatch.setattr(
        af, 'workbuddy_intl_fallback_model',
        lambda db, engine, model, *, account_id='': SG_MODEL if model == FREE_MODEL else '',
    )
    monkeypatch.setattr(
        af, 'is_zero_rate_model',
        lambda db, engine, acct, model='', **kw: model == FREE_MODEL,
    )
    # 两个账号的免费模型均处于冷却期。
    af.mark_account_exhausted(db, 'workbuddy_intl', acc1, FREE_MODEL, reason='HTTP 429', cooldown_sec=600)
    af.mark_account_exhausted(db, 'workbuddy_intl', acc2, FREE_MODEL, reason='HTTP 429', cooldown_sec=600)

    calls = []
    tid = db.create_thread(workspace_dir=str(ws), preferred_engine='workbuddy_intl',
                           preferred_model=FREE_MODEL)['id']
    runner = ThreadRunManager(db, router)

    async def fake_exec(*, acc, progress, engine, prompt_to_send, model, effort,
                        effective_exit, resume_session_id, **kw):
        acct = ea.active(db, engine)
        calls.append((acct, model))
        acc.content = f'OK_{model}_{acct[:4]}'
        return acc, 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', fake_exec)

    async def run_turn():
        await runner.start_turn(
            tid, '继续执行', 'workbuddy_intl', model=FREE_MODEL, effort='high',
            exit_choice='vmrack_us', permission_mode='auto', workspace_dir=str(ws))
        task = runner._active_tasks.get(tid)
        if task is not None:
            await task

    # 第 1 轮：零失败 CLI 拉起，直接预降级至 SG_MODEL 并切到高积分 acc2。
    asyncio.run(run_turn())
    assert calls == [(acc2, SG_MODEL)]
    assistant_msgs = [m for m in db.list_messages(tid) if m['role'] == 'assistant']
    assert assistant_msgs[-1]['model'] == SG_MODEL
    assert assistant_msgs[-1]['stage_metrics']['model_fallbacks'][0]['trigger'] == 'precheck'
    assert db.get_thread(tid)['preferred_model'] == FREE_MODEL

    # 第 2 轮：acc1 免费模型冷却恢复后，自动预切回 acc1 跑免费模型，不再走付费 -sg。
    af.clear_account_cooldown(db, 'workbuddy_intl', acc1, FREE_MODEL)
    calls.clear()
    asyncio.run(run_turn())
    assert calls == [(acc1, FREE_MODEL)]
    assistant_msgs = [m for m in db.list_messages(tid) if m['role'] == 'assistant']
    assert assistant_msgs[-1]['model'] == FREE_MODEL


def test_midturn_fallback_reselects_higher_credit_account_for_sg(intl_hub, monkeypatch):
    """运行时免费模型轮换停在低积分末尾账号时，降级到 -sg 会自动切回高积分账号执行。"""
    db, ws, router, acc1, acc2 = intl_hub
    # acc1 积分远高于末尾 acc2。
    af.record_credit_quota_snapshot(db, 'workbuddy_intl', acc1, {
        'display_mode': 'credits', 'credits_remaining': 90.0,
        'credits_capacity': 100.0, 'site': 'International',
    })
    af.record_credit_quota_snapshot(db, 'workbuddy_intl', acc2, {
        'display_mode': 'credits', 'credits_remaining': 5.0,
        'credits_capacity': 100.0, 'site': 'International',
    })
    monkeypatch.setattr(
        af, 'workbuddy_intl_fallback_model',
        lambda db, engine, model, *, account_id='': SG_MODEL if model == FREE_MODEL else '',
    )
    monkeypatch.setattr(
        af, 'is_zero_rate_model',
        lambda db, engine, acct, model='', **kw: model == FREE_MODEL,
    )

    calls = []
    tid = db.create_thread(workspace_dir=str(ws), preferred_engine='workbuddy_intl',
                           preferred_model=FREE_MODEL)['id']
    runner = ThreadRunManager(db, router)

    async def fake_exec(*, acc, progress, engine, prompt_to_send, model, effort,
                        effective_exit, resume_session_id, **kw):
        acct = ea.active(db, engine)
        calls.append((acct, model))
        if model == FREE_MODEL:
            acc.errors.append('HTTP 429 RESOURCE_EXHAUSTED')
            return acc, 1, ''
        acc.content = 'OK_HIGH_CREDIT_SG'
        return acc, 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', fake_exec)

    async def run():
        await runner.start_turn(
            tid, '测试高积分回选', 'workbuddy_intl', model=FREE_MODEL, effort='high',
            exit_choice='vmrack_us', permission_mode='auto', workspace_dir=str(ws))
        task = runner._active_tasks.get(tid)
        if task is not None:
            await task

    asyncio.run(run())
    assert calls == [(acc1, FREE_MODEL), (acc2, FREE_MODEL), (acc1, SG_MODEL)]
    msg = [m for m in db.list_messages(tid) if m['role'] == 'assistant'][-1]
    assert msg['status'] == 'done'
    assert msg['model'] == SG_MODEL
    assert msg['stage_metrics']['model_fallbacks'][0]['account_id'] == acc1


def test_subagent_pre_fallbacks_without_mutating_global_active_and_budget(intl_hub, monkeypatch):
    """子代理发前预降级到高积分账号不篡改全局激活账号，且切号预算兼容旧 workbuddy 国际站入口。"""
    db, ws, _router, acc1, acc2 = intl_hub
    af.record_credit_quota_snapshot(db, 'workbuddy_intl', acc1, {
        'display_mode': 'credits', 'credits_remaining': 8.0,
        'credits_capacity': 100.0, 'site': 'International',
    })
    af.record_credit_quota_snapshot(db, 'workbuddy_intl', acc2, {
        'display_mode': 'credits', 'credits_remaining': 92.0,
        'credits_capacity': 100.0, 'site': 'International',
    })
    monkeypatch.setattr(
        af, 'workbuddy_intl_fallback_model',
        lambda db, engine, model, *, account_id='': SG_MODEL if model == FREE_MODEL else '',
    )
    monkeypatch.setattr(
        af, 'is_zero_rate_model',
        lambda db, engine, acct, model='', **kw: model == FREE_MODEL,
    )
    af.mark_account_exhausted(db, 'workbuddy_intl', acc1, FREE_MODEL, reason='HTTP 429', cooldown_sec=600)
    af.mark_account_exhausted(db, 'workbuddy_intl', acc2, FREE_MODEL, reason='HTTP 429', cooldown_sec=600)

    calls = []

    async def fake_exec(*cmd, env=None, **kwargs):
        calls.append((list(cmd), dict(env or {})))
        return _FakeProc(stdout=b'precheck_sg_ok\n', rc=0)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent(
        'workbuddy_intl', '只读核查', str(ws), permission_mode='plan',
        model=FREE_MODEL, effort='max', db=db, explicit_account=False))
    assert result['ok'] is True
    assert len(calls) == 1
    assert SG_MODEL in calls[0][0]
    assert result['model'] == SG_MODEL
    assert result['account'] == acc2
    assert '发前自动降级' in result['routing_reason']
    # 子代理仅在本次运行作用域内使用 acc2，不改写全局主账号 acc1。
    assert ea.active(db, 'workbuddy_intl') == acc1
    # 旧 workbuddy 国际站入口与动态账号池预算均不低于 16，非国际站保持 8。
    assert af.failover_switch_budget(db, 'workbuddy_intl', acc1) >= 16
    assert af.failover_switch_budget(db, 'workbuddy', acc1, has_model_fallback=True) >= 16
    assert af.failover_switch_budget(db, 'agy', 'default') == 8
