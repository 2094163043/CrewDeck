"""账号并发槽位均衡、排队削峰、429 短冷却与候选账号列表测试。"""
import asyncio
import json
import os
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from modules import account_concurrency as ac
from modules import account_failover as af
from modules import cli_runners as cli
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes as hr
from modules import subagent_harness as sh
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter

A1 = '1' * 32
A2 = '2' * 32
A3 = '3' * 32
A4 = '4' * 32
B1 = 'a' * 32
B2 = 'b' * 32
BASE_TS = 1_800_000_000.0


@pytest.fixture(autouse=True)
def isolate(tmp_path, monkeypatch):
    """隔离账号目录与内存冷却/快照表，避免测试间串扰。"""
    # 隔离验收进程继承的线上密码模式，临时测试库默认走无口令私有模式。
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(af, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    yield
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()


@pytest.fixture
def db(tmp_path):
    database = HubDatabase(tmp_path / 'hub.db')
    yield database
    database.close()


def set_accounts(db, engine, rows, active):
    db.set_setting(ea.INDEX, {engine: {'active': active, 'items': rows}})


def bind_accounts(db, engine, ids):
    db.set_setting(gb.BINDINGS, {engine: {ident: {'provider_id': 'gw_test'} for ident in ids}})


def login_workbuddy(ident, site='China'):
    home = ea.home('workbuddy', ident, af.HOME_DIR)
    home.mkdir(parents=True, exist_ok=True)
    domain = 'www.workbuddy.ai' if site == 'International' else 'copilot.tencent.com'
    (home / '.codebuddy.json').write_text(json.dumps({
        'accessToken': 'test-token-12345', 'account': {'uid': ident}, 'domain': domain,
    }), encoding='utf-8')


def credit_card(account_id, *, remain, expire_ts, site=''):
    card = {
        'account_id': account_id,
        'display_mode': 'credits',
        'credits_remaining': remain,
        'credit_expiries': [{'expires_at': expire_ts, 'remain': remain}],
    }
    if site:
        card['site'] = site
    return card


# ---- 并发槽位基础能力 ----


def test_clamp_and_default_slot_root_isolation(tmp_path):
    assert ac.clamp_account_max_concurrency(None) == ac.DEFAULT_ACCOUNT_MAX_CONCURRENCY
    assert ac.clamp_account_max_concurrency(-1) == ac.MIN_ACCOUNT_MAX_CONCURRENCY
    assert ac.clamp_account_max_concurrency(0) == 0
    assert ac.clamp_account_max_concurrency(3) == 3
    assert ac.clamp_account_max_concurrency(99) == ac.MAX_ACCOUNT_MAX_CONCURRENCY
    assert ac.clamp_account_max_concurrency('4') == 4
    assert ac.clamp_account_max_concurrency('bad') == ac.DEFAULT_ACCOUNT_MAX_CONCURRENCY

    db = HubDatabase(tmp_path / 'hub.db')
    try:
        assert ac.default_slot_root(db) == tmp_path / 'account_slots'
        assert ac.default_slot_root(db, tmp_path / 'custom') == tmp_path / 'custom'
        assert ac.default_slot_root(None) == ac.DATA_DIR / 'account_slots'
        assert ac.default_slot_root(str(tmp_path / 'other.db')) == tmp_path / 'account_slots'
    finally:
        db.close()


def test_prefer_primary_when_idle_and_spread_when_concurrent(db, tmp_path):
    set_accounts(db, 'claude', [
        {'id': 'main', 'name': '主号'}, {'id': 'backup', 'name': '备用号'},
    ], 'main')
    root = ac.default_slot_root(db)
    with ac.try_acquire_balanced_slot(
        'claude', ['main', 'backup'], max_per_account=2,
        prefer_account='main', run_id='r1', db=db,
    ) as first:
        assert first is not None
        assert first.account_id == 'main'
        assert first.mode == 'primary'
        assert first.inflight_before == 0
        assert ac.get_engine_inflight_counts('claude', db=db) == {'main': 1}

        # 主号已有 1 路在跑时，第二路自动打散到空闲备用号。
        second = ac.try_acquire_balanced_slot(
            'claude', ['main', 'backup'], max_per_account=2,
            prefer_account='main', run_id='r2', db=db,
        )
        assert second is not None
        assert second.account_id == 'backup'
        assert second.mode == 'balanced'
        assert second.inflight_before == 0

        # 两个账号都各有 1 路时，按候选顺序选主号。
        third = ac.try_acquire_balanced_slot(
            'claude', ['main', 'backup'], max_per_account=2,
            prefer_account='main', run_id='r3', db=db,
        )
        assert third is not None
        assert third.account_id == 'main'
        assert third.inflight_before == 1
        assert ac.get_engine_inflight_counts('claude', db=db) == {'main': 2, 'backup': 1}

        # 主号已满时第四路只能落到备用号，随后全部候选达到硬上限。
        fourth = ac.try_acquire_balanced_slot(
            'claude', ['main', 'backup'], max_per_account=2,
            prefer_account='main', run_id='r4', db=db,
        )
        assert fourth is not None
        assert fourth.account_id == 'backup'
        assert fourth.inflight_before == 1
        assert ac.try_acquire_balanced_slot(
            'claude', ['main', 'backup'], max_per_account=2,
            prefer_account='main', run_id='r5', db=db,
        ) is None

        # 释放幂等。
        second.release()
        second.release()
        third.release()
        fourth.release()
    assert ac.get_engine_inflight_counts('claude', db=db) == {}
    # 并发槽位不改变全局 active 账号。
    assert ea.active(db, 'claude') == 'main'
    assert root == tmp_path / 'account_slots'


def test_unlimited_mode_still_records_lease_and_prefers_idle_primary(tmp_path):
    root = tmp_path / 'slots'
    lease = ac.try_acquire_balanced_slot(
        'codex', ['main', 'backup'], max_per_account=0,
        prefer_account='main', slot_root=root,
    )
    assert lease is not None and lease.account_id == 'main'
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {'main': 1}
    # 主号非空闲时，即使不限并发也优先选在跑数更小的备用号。
    second = ac.try_acquire_balanced_slot(
        'codex', ['main', 'backup'], max_per_account=0,
        prefer_account='main', slot_root=root,
    )
    assert second is not None and second.account_id == 'backup'
    lease.release()
    second.release()
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {}


def test_queue_waits_until_lease_released(tmp_path):
    root = tmp_path / 'slots'
    first = ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='r1', slot_root=root,
    )
    assert first is not None
    waits = []
    result = {}

    def on_wait(waited_sec, inflight_map, max_per_account):
        waits.append((waited_sec, dict(inflight_map), max_per_account))

    def worker():
        result['lease'] = ac.acquire_account_slot_with_queue(
            'codex', lambda: ['a'], max_per_account=1, run_id='r2',
            wait_timeout_sec=3.0, poll_interval_sec=0.05,
            slot_root=root, on_wait=on_wait,
        )

    thread = threading.Thread(target=worker)
    thread.start()
    deadline = time.monotonic() + 2.0
    while not waits and time.monotonic() < deadline:
        time.sleep(0.02)
    assert waits, '排队回调未触发'
    assert waits[0][1].get('a') == 1
    assert waits[0][2] == 1
    time.sleep(0.1)
    first.release()
    thread.join(timeout=3.0)
    assert not thread.is_alive()
    lease = result.get('lease')
    assert lease is not None
    assert lease.account_id == 'a'
    assert lease.queued is True
    assert lease.waited_sec > 0
    assert lease.mode != 'overflow_timeout'
    lease.release()
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {}


def test_queue_timeout_overflow_and_cancel(tmp_path):
    root = tmp_path / 'slots'
    first = ac.try_acquire_balanced_slot(
        'claude', ['a', 'b'], max_per_account=1, run_id='r1', slot_root=root,
    )
    second = ac.try_acquire_balanced_slot(
        'claude', ['a', 'b'], max_per_account=1, run_id='r2', slot_root=root,
    )
    assert {first.account_id, second.account_id} == {'a', 'b'}

    # 超时兜底放行，避免任务永久死锁。
    lease = ac.acquire_account_slot_with_queue(
        'claude', lambda: ['a', 'b'], max_per_account=1, run_id='r3',
        wait_timeout_sec=0.15, poll_interval_sec=0.03, slot_root=root,
    )
    assert lease is not None
    assert lease.mode == 'overflow_timeout'
    assert lease.queued is True
    assert lease.waited_sec >= 0.1
    assert lease.inflight_before >= 1
    lease.release()

    # 取消回调立即中断排队并返回 None。
    cancelled = {'flag': False}

    def flip():
        time.sleep(0.1)
        cancelled['flag'] = True

    threading.Thread(target=flip, daemon=True).start()
    started = time.monotonic()
    result = ac.acquire_account_slot_with_queue(
        'claude', lambda: ['a', 'b'], max_per_account=1, run_id='r4',
        wait_timeout_sec=5.0, poll_interval_sec=0.03, slot_root=root,
        is_cancelled=lambda: cancelled['flag'],
    )
    elapsed = time.monotonic() - started
    assert result is None
    assert elapsed < 1.5
    first.release()
    second.release()


def test_async_acquire_waits_without_blocking(tmp_path):
    root = tmp_path / 'slots'
    first = ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='r1', slot_root=root,
    )

    async def runner():
        task = asyncio.create_task(ac.async_acquire_account_slot_with_queue(
            'codex', lambda: ['a'], max_per_account=1, run_id='r2',
            wait_timeout_sec=2.0, poll_interval_sec=0.05, slot_root=root,
        ))
        await asyncio.sleep(0.12)
        assert not task.done()
        first.release()
        return await asyncio.wait_for(task, timeout=2.0)

    lease = asyncio.run(runner())
    assert lease is not None
    assert lease.account_id == 'a' and lease.queued is True
    lease.release()


def test_crashed_subprocess_releases_slot_without_zombies(tmp_path):
    root = tmp_path / 'slots'
    project_root = Path(__file__).resolve().parents[1]
    script = (
        "import sys\n"
        "from modules import account_concurrency as ac\n"
        "lease = ac.try_acquire_balanced_slot('claude', ['a'], max_per_account=1, "
        "run_id='sub', slot_root=sys.argv[1])\n"
        "assert lease is not None\n"
        "print('READY', flush=True)\n"
        "sys.stdin.read()\n"
    )
    env = dict(os.environ, PYTHONPATH=str(project_root))
    proc = subprocess.Popen(
        [sys.executable, '-c', script, str(root)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, cwd=str(project_root), env=env,
    )
    try:
        line = proc.stdout.readline().strip()
        assert line == 'READY', proc.stderr.read() if line != 'READY' else line
        assert ac.get_engine_inflight_counts('claude', slot_root=root) == {'a': 1}
        # 模拟进程异常崩溃（kill -9），内核应自动释放文件锁。
        os.kill(proc.pid, signal.SIGKILL)
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
    assert ac.get_engine_inflight_counts('claude', slot_root=root) == {}
    assert list((root / 'claude').glob('*.lease')) == []
    lease = ac.try_acquire_balanced_slot(
        'claude', ['a'], max_per_account=1, slot_root=root,
    )
    assert lease is not None and lease.account_id == 'a'
    lease.release()


# ---- 错误分类与短冷却 ----


def test_classify_account_error():
    for text in (
        'insufficient_quota', 'quota exceeded', 'credits exhausted', 'out of credits',
        '余额不足', '积分不足', '额度已耗尽', 'usage limit reached',
        'weekly limit', '5-hour limit', 'billing hard limit',
    ):
        assert af.classify_account_error(text) == 'exhausted', text
    # 429 与硬性耗尽同时出现时优先判定 exhausted。
    assert af.classify_account_error('HTTP 429 额度已用尽') == 'exhausted'

    for text in (
        'HTTP 429 Too Many Requests', '429 Too Many Requests', 'rate_limit_exceeded',
        'too many concurrent requests', 'concurrent limit exceeded',
        'requests per minute exceeded',
    ):
        assert af.classify_account_error(text) == 'rate_limit', text
    assert af.classify_account_error('', '请求过于频繁，请稍后重试') == 'rate_limit'
    assert af.classify_account_error('', '并发超限') == 'rate_limit'
    assert af.classify_account_error('', '429 Too Many Requests') == 'rate_limit'
    assert af.is_rate_limit_429_error('HTTP 429 Too Many Requests') is True
    assert af.is_rate_limit_429_error('insufficient_quota') is False

    # 普通讨论、长正文与代码示例中的 429 不得误判。
    assert af.classify_account_error('', '刚才我们讨论了 HTTP 429 的处理方案') == 'none'
    code = '处理 429 的示例：\n```python\nif status == 429:\n    sleep(1)\n```'
    assert af.classify_account_error('', code) == 'none'
    assert af.classify_account_error('', '正文' * 301 + ' HTTP 429') == 'none'
    assert af.classify_account_error('') == 'none'
    assert af.classify_account_error('401 Unauthorized') == 'none'


def test_mark_account_rate_limited_short_cooldown_and_coexist(db):
    base = BASE_TS
    # 默认 45 秒短冷却。
    entry = af.mark_account_rate_limited(
        db, 'claude', A1, '', reason='429 Too Many Requests', now=base,
    )
    assert entry['kind'] == 'rate_limit'
    assert entry['until'] == pytest.approx(base + 45.0)
    hit = af.get_account_cooldown(db, 'claude', A1, '', now=base + 1)
    assert hit and hit['kind'] == 'rate_limit'
    assert af.get_account_cooldown(db, 'claude', A1, '', now=base + 46) is None

    # retry_after_sec 夹取到 [15, 120]。
    short = af.mark_account_rate_limited(
        db, 'claude', A2, '', reason='429', retry_after_sec=5, now=base,
    )
    assert short['until'] == pytest.approx(base + 15.0)
    long_entry = af.mark_account_rate_limited(
        db, 'claude', A3, '', reason='429', retry_after_sec=999, now=base,
    )
    assert long_entry['until'] == pytest.approx(base + 120.0)

    # 文本里解析出的 reset_at 同样夹取到 120 秒。
    parsed = af.mark_account_rate_limited(
        db, 'claude', A4, '', reason='429 rate limit, resets in 10m', now=base,
    )
    assert parsed['until'] == pytest.approx(base + 120.0)
    # 显式 reset_at 也夹取。
    clamped = af.mark_account_exhausted(
        db, 'claude', A4, '', reason='429', now=base,
        kind='rate_limit', reset_at=base + 5,
    )
    assert clamped['until'] == pytest.approx(base + 15.0)

    # 与原有额度耗尽冷却共存，到期各自恢复。
    af.clear_account_cooldown(db, 'claude', A1)
    exhausted = af.mark_account_exhausted(
        db, 'claude', A1, '', reason='额度已用尽', now=base,
    )
    assert exhausted['kind'] == 'exhausted'
    assert exhausted['until'] == pytest.approx(base + 300.0)
    af.mark_account_rate_limited(db, 'claude', A2, '', reason='429', now=base)
    assert af.get_account_cooldown(db, 'claude', A1, '', now=base + 46)['kind'] == 'exhausted'
    assert af.get_account_cooldown(db, 'claude', A2, '', now=base + 46) is None
    assert af.get_account_cooldown(db, 'claude', A1, '', now=base + 301) is None

    # 老数据缺少 kind 时补全为 exhausted，且保留原有键。
    old_key = f'claude:{A3}:all'
    old_until = base + 100
    db.set_setting(af.EXHAUSTED_SETTING_KEY, {
        old_key: {
            'engine': 'claude', 'account_id': A3, 'model': '', 'bucket': 'all',
            'until': old_until, 'marked_at': base, 'reason': 'quota exceeded',
        },
    })
    legacy = af.get_account_cooldown(db, 'claude', A3, '', now=base + 1)
    assert legacy and legacy['kind'] == 'exhausted'
    assert legacy['reason'] == 'quota exceeded' and legacy['until'] == old_until
    rows = af.list_active_cooldowns(db, engine='claude', account_id=A3)
    assert rows and rows[0]['kind'] == 'exhausted'
    assert rows[0]['is_429'] is False


# ---- 候选账号列表 ----


def test_list_eligible_accounts_workbuddy_isolation_cooldown_and_expiry(db):
    now = BASE_TS
    ids = [A1, A2, A3, A4]
    sites = {A1: 'China', A2: 'International', A3: 'China', A4: 'China'}
    set_accounts(db, 'workbuddy', [
        {'id': ident, 'name': f'账号{ident[:4]}', 'site': sites[ident]} for ident in ids
    ], A1)
    for ident in ids:
        login_workbuddy(ident, sites[ident])
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card(A1, remain=500, expire_ts=now + 10 * 86400, site='China'),
        credit_card(A2, remain=100, expire_ts=now + 3600, site='International'),
        credit_card(A3, remain=100, expire_ts=now + 2 * 86400, site='China'),
        credit_card(A4, remain=20, expire_ts=now + 86400, site='China'),
    ], now=now)

    # 默认优先消耗即将到期积分：A4(1d) < A3(2d) < A1(10d)，国际站 A2 严禁跨站。
    rows = af.list_eligible_accounts(db, 'workbuddy', A1, 'deepseek-v4.1-flash', now=now)
    assert [row['account_id'] for row in rows] == [A4, A3, A1]
    assert [row['is_current'] for row in rows] == [False, False, True]
    assert rows[0]['account_label'] == f'账号{A4[:4]}'
    assert rows[0]['billing_mode'] == 'credits'
    assert rows[0]['nearest_expire_at'] == now + 86400

    # 关闭到期偏好后退回高余额优先。
    db.set_setting('ui_prefs', {'prefer_expiring_credits': False})
    by_balance = af.list_eligible_accounts(db, 'workbuddy', A1, 'deepseek-v4.1-flash', now=now)
    assert [row['account_id'] for row in by_balance] == [A1, A3, A4]
    db.set_setting('ui_prefs', {})

    # 冷却中的账号（含 rate_limit 短冷却）被排除。
    af.mark_account_rate_limited(
        db, 'workbuddy', A4, 'deepseek-v4.1-flash', reason='429 Too Many Requests', now=now,
    )
    rows = af.list_eligible_accounts(db, 'workbuddy', A1, 'deepseek-v4.1-flash', now=now + 1)
    assert [row['account_id'] for row in rows] == [A3, A1]

    # 当前账号自身冷却/耗尽时同样排除。
    af.mark_account_exhausted(
        db, 'workbuddy', A1, 'deepseek-v4.1-flash', reason='积分已用尽', now=now,
    )
    rows = af.list_eligible_accounts(db, 'workbuddy', A1, 'deepseek-v4.1-flash', now=now + 1)
    assert [row['account_id'] for row in rows] == [A3]

    # include_current=False 与 exclude_accounts 生效。
    assert af.list_eligible_accounts(
        db, 'workbuddy', A3, 'deepseek-v4.1-flash', include_current=False, now=now + 1,
    ) == []
    assert [row['account_id'] for row in af.list_eligible_accounts(
        db, 'workbuddy', A3, 'deepseek-v4.1-flash',
        exclude_accounts={A4}, now=now + 1,
    )] == [A3]
    # 冷却到期后自动恢复候选。
    rows = af.list_eligible_accounts(db, 'workbuddy', A1, 'deepseek-v4.1-flash', now=now + 50)
    assert A4 in [row['account_id'] for row in rows]
    assert af.list_eligible_accounts(db, 'workbuddy', A1, 'deepseek-v4.1-flash', now=now + 1)[0]['account_id'] == A3


def test_list_eligible_accounts_workbuddy_bound_or_unknown_site_only_current(db):
    now = BASE_TS
    set_accounts(db, 'workbuddy', [
        {'id': B1, 'name': '绑定号'}, {'id': B2, 'name': '同站号', 'site': 'China'},
    ], B1)
    bind_accounts(db, 'workbuddy', [B1])
    rows = af.list_eligible_accounts(db, 'workbuddy', B1, '', now=now)
    assert [row['account_id'] for row in rows] == [B1]
    assert rows[0]['is_current'] is True
    # 站点未知/网关绑定时不返回任何其他账号。
    assert af.list_eligible_accounts(
        db, 'workbuddy', B1, '', include_current=False, now=now,
    ) == []


def test_zero_rate_free_accounts_balance_without_credit_sort(db, tmp_path, monkeypatch):
    """0x 限免模型下 0 积分账号也进入均衡池，候选不按积分/到期排序并可正常分槽。"""
    now = BASE_TS
    pkg = tmp_path / 'wb-cli'
    (pkg / 'bin').mkdir(parents=True)
    binary = pkg / 'bin' / 'workbuddy'
    (pkg / 'product.json').write_text(json.dumps({'models': [
        {'id': 'free-model', 'credits': 'x0.00'},
    ]}), encoding='utf-8')
    monkeypatch.setitem(af.ENGINE_SPECS['workbuddy'], 'binary', str(binary))
    ids = [A1, A2, A3]
    set_accounts(db, 'workbuddy', [
        {'id': ident, 'name': f'账号{ident[:4]}', 'site': 'China'} for ident in ids
    ], A1)
    for ident in ids:
        login_workbuddy(ident, 'China')
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card(A1, remain=0, expire_ts=now + 10 * 86400, site='China'),
        credit_card(A2, remain=500, expire_ts=now + 10 * 86400, site='China'),
        credit_card(A3, remain=20, expire_ts=now + 3600, site='China'),
    ], now=now)

    # 候选按原始槽位顺序返回，不按到期时间或积分余量重排。
    rows = af.list_eligible_accounts(db, 'workbuddy', A1, 'free-model', now=now)
    assert [row['account_id'] for row in rows] == [A1, A2, A3]
    assert all(row['billing_mode'] == 'free' for row in rows)

    # 并发均衡器按空闲槽位分流，0 积分账号同样参与打散。
    candidates = [row['account_id'] for row in rows]
    first = ac.try_acquire_balanced_slot(
        'workbuddy', candidates, max_per_account=1,
        prefer_account=A1, run_id='free-1', db=db,
    )
    assert first is not None and first.account_id == A1
    second = ac.try_acquire_balanced_slot(
        'workbuddy', candidates, max_per_account=1,
        prefer_account=A1, run_id='free-2', db=db,
    )
    assert second is not None and second.account_id == A2 and second.mode == 'balanced'
    third = ac.try_acquire_balanced_slot(
        'workbuddy', candidates, max_per_account=1,
        prefer_account=A1, run_id='free-3', db=db,
    )
    assert third is not None and third.account_id == A3 and third.mode == 'balanced'
    first.release()
    second.release()
    third.release()
    assert ac.get_engine_inflight_counts('workbuddy', db=db) == {}


# ---- 长周期 429 分类、子代理均衡/排队/429 短冷却与配置透传 ----

MAIN = 'default'
SPARE = A1
MODEL = 'deepseek-v4.1-flash'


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


class FakeProc:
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


@pytest.fixture
def harness_hub(tmp_path, monkeypatch, db):
    home = tmp_path / 'home'
    monkeypatch.setattr(sh, 'HOME_DIR', home)
    monkeypatch.setattr(cli, 'HOME_DIR', home)
    # 关闭 get_runner_user_env 通过系统账号 home 覆盖隔离 HOME 的分支。
    monkeypatch.setattr(cli, 'pwd', None)
    monkeypatch.setattr(sh, 'snap_mod', None)
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *args, **kwargs: True)
    ws = tmp_path / 'ws'
    ws.mkdir()
    return db, ws


def setup_harness_accounts(db, ids=(MAIN, SPARE), active=MAIN):
    set_accounts(db, 'workbuddy', [
        {'id': ident, 'name': '主号' if ident == MAIN else f'备用{ident[:2]}', 'site': 'China'}
        for ident in ids
    ], active)
    for ident in ids:
        login_workbuddy(ident, 'China')


def home_of(ident):
    return str(ea.home('workbuddy', ident, sh.HOME_DIR))


def test_classify_account_error_long_reset_is_exhausted():
    base = time.time()
    future_text = time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(base + 86400))
    long_msg = f'429 usage exceeds frequency limit, will reset at {future_text} UTC+0'
    assert af.classify_account_error('', long_msg, now=base) == 'exhausted'
    assert af.classify_account_error(long_msg, '', now=base) == 'exhausted'
    # 明确 ISO 重置时间但在短冷却窗口内仍按瞬时限流处理。
    short_iso = time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(base + 60))
    assert af.classify_account_error('', f'429 Too Many Requests, resets at {short_iso} UTC+0', now=base) == 'rate_limit'
    # 无长周期 reset_at 的瞬时 429 / 并发超限保持 rate_limit。
    for text in ('HTTP 429 Too Many Requests', 'too many concurrent requests', '并发超限'):
        assert af.classify_account_error(text) == 'rate_limit', text
    # 向后兼容旧调用方式：不传 now。
    old_msg = '429 usage exceeds frequency limit, will reset at 2026-12-08 12:10:03 UTC+8'
    assert af.classify_account_error(old_msg) == 'exhausted'


def test_resolve_account_max_concurrency_precedence(db, monkeypatch):
    monkeypatch.setenv('TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY', '5')
    assert sh.resolve_account_max_concurrency(db) == 5
    # 历史 ui_prefs 残留值不再生效，也不覆盖环境变量或自动耦合。
    db.set_setting('ui_prefs', {'subagent_account_max_concurrency': 3, 'delegate_max_parallel': 8})
    assert sh.resolve_account_max_concurrency(db) == 5
    assert sh.resolve_account_max_concurrency_override(db, 3) == 3
    assert sh.resolve_account_max_concurrency(db, 99) == 8
    assert sh.resolve_account_max_concurrency(db, 0) == 0
    assert sh.resolve_account_max_concurrency(db, 'auto') == 5
    monkeypatch.delenv('TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY', raising=False)
    # 无显式覆盖时按 ceil(并行拆分 / 可用账号数) 自动耦合。
    assert sh.resolve_account_max_concurrency(db) == 8
    assert sh.resolve_account_max_concurrency(db, account_count=2) == 4
    db.set_setting('ui_prefs', {})
    monkeypatch.setenv('TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY', 'bad')
    assert sh.resolve_account_max_concurrency(db) == 4


def test_subagent_parallel_balance_spreads_without_changing_active(harness_hub, monkeypatch):
    db, ws = harness_hub
    setup_harness_accounts(db)
    main_started, spare_started = asyncio.Event(), asyncio.Event()
    homes = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        home = str((env or {}).get('HOME', ''))
        homes.append(home)
        if home == home_of(SPARE):
            spare_started.set()
        else:
            main_started.set()
            await asyncio.wait_for(spare_started.wait(), 3)
        return FakeProc(stdout=b'done\n', rc=0)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)

    async def scenario():
        return await asyncio.gather(*[
            sh.run_harness_subagent('workbuddy', '任务', str(ws), permission_mode='plan',
                                    model=MODEL, db=db, explicit_account=False,
                                    run_id=f'bal{i}', lock_wait_sec=5)
            for i in (1, 2)
        ])

    results = asyncio.run(asyncio.wait_for(scenario(), 10))
    assert all(item['ok'] for item in results)
    assert sorted(homes) == sorted([home_of(MAIN), home_of(SPARE)])
    assert ea.active(db, 'workbuddy') == MAIN
    assert ac.get_engine_inflight_counts('workbuddy', db=db) == {}
    metrics = [db.get_subagent_run(item['run_id'])['stage_metrics'] for item in results]
    assert {row['account_id'] for row in metrics} == {MAIN, SPARE}
    assert any(row.get('account_balance_mode') == 'balanced' for row in metrics)


def test_subagent_single_account_queue_serializes(harness_hub, monkeypatch):
    monkeypatch.setenv('CREWDECK_READONLY_CONCURRENCY_BONUS', '0')
    # 旧单测聚焦写槽串行语义：关闭新增只读快车道额外配额后，仍应严格按单号并发上限排队。
    db, ws = harness_hub
    setup_harness_accounts(db, ids=(MAIN,))
    active = {'now': 0, 'peak': 0}
    started = asyncio.Event()
    release = asyncio.Event()
    order = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        run_id = (env or {}).get('TAILAI_SUBAGENT_RUN_ID', '')
        active['now'] += 1
        active['peak'] = max(active['peak'], active['now'])
        order.append(run_id)
        try:
            if len(order) == 1:
                started.set()
                await asyncio.wait_for(release.wait(), 3)
            return FakeProc(stdout=b'done\n', rc=0)
        finally:
            active['now'] -= 1

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)

    async def scenario():
        tasks = [
            asyncio.create_task(sh.run_harness_subagent(
                'workbuddy', '任务', str(ws), permission_mode='plan', model=MODEL,
                db=db, explicit_account=False, run_id=f'q{i}', lock_wait_sec=5,
                account_max_concurrency=1))
            for i in (1, 2)
        ]
        await asyncio.wait_for(started.wait(), 3)
        await asyncio.sleep(0.3)
        assert len(order) == 1 and active['peak'] == 1
        release.set()
        return await asyncio.gather(*tasks)

    results = asyncio.run(asyncio.wait_for(scenario(), 10))
    assert all(item['ok'] for item in results)
    assert active['peak'] == 1 and sorted(order) == ['q1', 'q2']
    assert ac.get_engine_inflight_counts('workbuddy', db=db) == {}
    queued_meta = [db.get_subagent_run(item['run_id'])['stage_metrics'] for item in results]
    assert any(row.get('account_queue_wait_ms', 0) > 0 for row in queued_meta)


def test_subagent_manual_lock_stays_sticky_and_queues(harness_hub, monkeypatch):
    monkeypatch.setenv('CREWDECK_READONLY_CONCURRENCY_BONUS', '0')
    # 旧单测聚焦写槽串行语义：关闭新增只读快车道额外配额后，仍应严格按单号并发上限排队。
    db, ws = harness_hub
    setup_harness_accounts(db)
    db.set_setting('ui_prefs', {
        'subagent_account_locks': {'workbuddy': MAIN},
    })
    active = {'now': 0, 'peak': 0}
    homes = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        homes.append(str((env or {}).get('HOME', '')))
        active['now'] += 1
        active['peak'] = max(active['peak'], active['now'])
        try:
            await asyncio.sleep(0.18)
            return FakeProc(stdout=b'done\n', rc=0)
        finally:
            active['now'] -= 1

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)

    async def scenario():
        return await asyncio.gather(*[
            sh.run_harness_subagent('workbuddy', '任务', str(ws), permission_mode='plan',
                                    model=MODEL, db=db, explicit_account=False,
                                    run_id=f'lock{i}', lock_wait_sec=5,
                                    account_max_concurrency=1)
            for i in (1, 2)
        ])

    results = asyncio.run(asyncio.wait_for(scenario(), 10))
    assert all(item['ok'] for item in results)
    assert homes == [home_of(MAIN), home_of(MAIN)]
    assert active['peak'] == 1
    assert ea.active(db, 'workbuddy') == MAIN
    assert ac.get_engine_inflight_counts('workbuddy', db=db) == {}


def test_subagent_resume_stays_sticky_and_queues(harness_hub, monkeypatch):
    monkeypatch.setenv('CREWDECK_READONLY_CONCURRENCY_BONUS', '0')
    # 旧单测聚焦写槽串行语义：关闭新增只读快车道额外配额后，仍应严格按单号并发上限排队。
    db, ws = harness_hub
    setup_harness_accounts(db)
    for idx in (1, 2):
        db.create_subagent_run(
            f'prev{idx}', harness='workbuddy', model=MODEL, workspace_dir=str(ws),
            stage_metrics={'account_id': MAIN},
        )
        db.update_subagent_run(f'prev{idx}', engine_session_id='sess-1')
    active = {'now': 0, 'peak': 0}
    homes = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        homes.append(str((env or {}).get('HOME', '')))
        active['now'] += 1
        active['peak'] = max(active['peak'], active['now'])
        try:
            await asyncio.sleep(0.18)
            return FakeProc(stdout=b'done\n', rc=0)
        finally:
            active['now'] -= 1

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)

    async def scenario():
        return await asyncio.gather(*[
            sh.run_harness_subagent(
                'workbuddy', '续跑任务', str(ws), permission_mode='plan', model=MODEL,
                db=db, explicit_account=False, resume_run_id=f'prev{i}', lock_wait_sec=5,
                account_max_concurrency=1)
            for i in (1, 2)
        ])

    results = asyncio.run(asyncio.wait_for(scenario(), 10))
    assert all(item['ok'] for item in results)
    assert homes == [home_of(MAIN), home_of(MAIN)]
    assert active['peak'] == 1
    assert ea.active(db, 'workbuddy') == MAIN
    assert ac.get_engine_inflight_counts('workbuddy', db=db) == {}


def test_subagent_transient_429_switches_without_global_active(harness_hub, monkeypatch):
    db, ws = harness_hub
    setup_harness_accounts(db)
    homes = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        home = str((env or {}).get('HOME', ''))
        homes.append(home)
        if home == home_of(MAIN):
            return FakeProc(stderr=b'HTTP 429 Too Many Requests\n', rc=1)
        return FakeProc(stdout=b'done_spare\n', rc=0)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent(
        'workbuddy', '修任务', str(ws), permission_mode='plan', model=MODEL,
        db=db, explicit_account=False, run_id='rl_multi', lock_wait_sec=5))
    assert result['ok'] is True
    assert homes == [home_of(MAIN), home_of(SPARE)]
    assert ea.active(db, 'workbuddy') == MAIN
    cooldown = af.get_account_cooldown(db, 'workbuddy', MAIN, MODEL)
    assert cooldown and cooldown['kind'] == 'rate_limit'
    row = db.get_subagent_run('rl_multi')
    assert row['stage_metrics']['account_id'] == SPARE
    assert any(item.get('trigger') == 'rate_limit' for item in row['stage_metrics']['account_switches'])
    assert ac.get_engine_inflight_counts('workbuddy', db=db) == {}


def test_subagent_transient_429_single_account_backoff_retries(harness_hub, monkeypatch):
    db, ws = harness_hub
    setup_harness_accounts(db, ids=(MAIN,))
    monkeypatch.setattr(sh, 'RATE_LIMIT_MAX_BACKOFF_SEC', 0.01)
    calls = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        calls.append(str((env or {}).get('HOME', '')))
        if len(calls) == 1:
            return FakeProc(stderr=b'HTTP 429 Too Many Requests\n', rc=1)
        return FakeProc(stdout=b'done\n', rc=0)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent(
        'workbuddy', '修任务', str(ws), permission_mode='plan', model=MODEL,
        db=db, explicit_account=False, run_id='rl_single', lock_wait_sec=5))
    assert result['ok'] is True
    assert len(calls) == 2
    assert ea.active(db, 'workbuddy') == MAIN
    cooldown = af.get_account_cooldown(db, 'workbuddy', MAIN, MODEL)
    assert cooldown and cooldown['kind'] == 'rate_limit'
    assert result['all_accounts_exhausted'] is False


def test_subagent_persistent_429_reports_rate_limit_not_channel_exhausted(harness_hub, monkeypatch):
    db, ws = harness_hub
    setup_harness_accounts(db, ids=(MAIN,))
    monkeypatch.setattr(sh, 'RATE_LIMIT_MAX_BACKOFF_SEC', 0.01)
    calls = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        calls.append(1)
        return FakeProc(stderr=b'HTTP 429 Too Many Requests\n', rc=1)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent(
        'workbuddy', '修任务', str(ws), permission_mode='plan', model=MODEL,
        db=db, explicit_account=False, run_id='rl_429', lock_wait_sec=5))
    assert result['ok'] is False
    assert len(calls) == 3
    assert result['all_accounts_exhausted'] is False
    assert '429' in result['error'] and '频率/并发限流' in result['error']
    assert '渠道额度已耗尽' not in result['formatted_report']
    assert ac.get_engine_inflight_counts('workbuddy', db=db) == {}


def test_http_ui_prefs_subagent_account_max_concurrency_roundtrip(db):
    router = LocalExitProxyRouter()
    app = hr.build_api_app(db, router, ThreadRunManager(db, router))
    with TestClient(app, headers={'X-Real-IP': '100.127.255.255'},
                    client=('127.0.0.1', 50002)) as client:
        resp = client.post('/api/ui-prefs', json={'subagent_account_max_concurrency': 4})
        assert resp.status_code == 200
        assert resp.json()['ui_prefs']['subagent_account_max_concurrency'] == 4
        assert client.get('/api/ui-prefs').json()['ui_prefs']['subagent_account_max_concurrency'] == 4
        resp = client.post('/api/ui-prefs', json={'subagent_account_max_concurrency': -1})
        assert resp.status_code == 200
        assert resp.json()['ui_prefs']['subagent_account_max_concurrency'] == 0
        resp = client.post('/api/ui-prefs', json={'subagent_account_max_concurrency': 99})
        assert resp.status_code == 200
        assert resp.json()['ui_prefs']['subagent_account_max_concurrency'] == 8
        assert db.get_setting('ui_prefs')['subagent_account_max_concurrency'] == 8
        for auto_value in ('auto', 'AUTO', '  auto  ', '', None):
            resp = client.post('/api/ui-prefs', json={'subagent_account_max_concurrency': auto_value})
            assert resp.status_code == 200
            assert resp.json()['ui_prefs'].get('subagent_account_max_concurrency') is None
            assert (db.get_setting('ui_prefs') or {}).get('subagent_account_max_concurrency') is None


def test_http_send_and_files_and_queue_accept_subagent_account_max_concurrency(db, tmp_path, monkeypatch):
    import base64 as _b64
    from unittest.mock import AsyncMock
    from modules import cli_runners as cr
    from modules.turn_control import TURN_CTX_ENV_KEYS
    assert 'TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY' in TURN_CTX_ENV_KEYS
    ws = tmp_path / 'ws_send_concurrency'
    ws.mkdir()
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db, router)
    monkeypatch.setattr(cr.af, 'maybe_pre_switch_account', AsyncMock(return_value=None))
    captured: list[dict] = []

    async def fake_run_turn_task(**kwargs):
        captured.append(kwargs)

    monkeypatch.setattr(runner, '_run_turn_task', fake_run_turn_task)
    app = hr.build_api_app(db, router, runner)
    with TestClient(app, headers={'X-Real-IP': '100.127.255.255'},
                    client=('127.0.0.1', 50002)) as client:
        res_new = client.post('/api/threads/new/send', json=dict(
            text='测试新建会话携带单号并发上限',
            engine='agy',
            model='gemini-4-neon-high',
            workspace_dir=str(ws),
            permission_mode='auto',
            default_subagent='agy',
            default_subagent_timeout=900,
            subagent_step_timeout=240,
            subagent_verify_rounds=1,
            delegate_review_rounds=2,
            delegate_max_parallel=4,
            subagent_lock_wait_sec=180,
            subagent_account_max_concurrency=3,
        ))
        assert res_new.status_code == 200, res_new.text
        tid = res_new.json()['thread']['id']
        assert captured[-1]['subagent_account_max_concurrency'] == 3

        res_files = client.post(
            f'/api/threads/{tid}/send-with-files',
            json={
                'text': '',
                'engine': 'agy',
                'model': 'gemini-4-neon-high',
                'workspace_dir': str(ws),
                'permission_mode': 'auto',
                'subagent_account_max_concurrency': 2,
                'subagent_step_timeout': 180,
                'subagent_verify_rounds': 1,
                'attachments': [{'name': 'image.png', 'data': _b64.b64encode(b'\x89PNG\r\n\x1a\nfake').decode()}],
            },
        )
        assert res_files.status_code == 200, res_files.text
        assert captured[-1]['subagent_account_max_concurrency'] == 2

        monkeypatch.setattr(runner, 'is_running', lambda thread_id: thread_id == tid)
        res_queue = client.post(f'/api/threads/{tid}/send', json=dict(
            text='测试排队消息单号并发上限',
            mode='queue',
            engine='agy',
            workspace_dir=str(ws),
            subagent_account_max_concurrency=5,
        ))
        assert res_queue.status_code == 200 and res_queue.json()['queued'] is True
        queued_opts = runner._turn_options(runner._queued_turns[tid][0])
        assert queued_opts['subagent_account_max_concurrency'] == 5


# ---- 自动耦合：ceil(并行拆分 / 可用账号数) 与实时重算 ----


def test_compute_coupled_account_concurrency_matrix():
    # 默认保底 4 路：账号再多每号也至少 4 路，单号 8 路仍放满 8 路。
    assert ac.compute_coupled_account_concurrency(8, 1) == 8
    assert ac.compute_coupled_account_concurrency(8, 2) == 4
    assert ac.compute_coupled_account_concurrency(8, 4) == 4
    assert ac.compute_coupled_account_concurrency(8, 10) == 4
    assert ac.compute_coupled_account_concurrency(4, 10) == 4
    # 串行模式固定返回 1，不叠加保底。
    assert ac.compute_coupled_account_concurrency(1, 10) == 1
    # 自定义保底 2 路：多账号时保底 2 路，单号仍放满 8 路。
    assert ac.compute_coupled_account_concurrency(8, 10, min_per_account=2) == 2
    assert ac.compute_coupled_account_concurrency(8, 1, min_per_account=2) == 8
    # 自定义保底 1 路：恢复按账号数均分的最小并发。
    assert ac.compute_coupled_account_concurrency(8, 10, min_per_account=1) == 1
    assert ac.compute_coupled_account_concurrency(8, 4, min_per_account=1) == 2
    # 非法总路数回退 4，非法/非正账号数回退 1。
    assert ac.compute_coupled_account_concurrency('bad', 2) == 4
    assert ac.compute_coupled_account_concurrency(8, 0) == 8
    assert ac.compute_coupled_account_concurrency(8, 'bad') == 8
    # 保底值夹取：0 夹到 1，99 夹到 8。
    assert ac.clamp_account_concurrency_floor(None) == 4
    assert ac.clamp_account_concurrency_floor(True) == 4
    assert ac.clamp_account_concurrency_floor('bad') == 4
    assert ac.clamp_account_concurrency_floor(0) == 1
    assert ac.clamp_account_concurrency_floor(99) == 8


def test_parse_and_resolve_env_account_max_concurrency():
    assert ac.parse_account_max_concurrency_override(None) is None
    assert ac.parse_account_max_concurrency_override(True) is None
    assert ac.parse_account_max_concurrency_override('') is None
    assert ac.parse_account_max_concurrency_override('  auto ') is None
    assert ac.parse_account_max_concurrency_override('bad') is None
    assert ac.parse_account_max_concurrency_override(99) == 8
    assert ac.parse_account_max_concurrency_override('3') == 3
    assert ac.resolve_env_account_max_concurrency({}) is None
    assert ac.resolve_env_account_max_concurrency(
        {'TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY': 'auto'}) is None
    assert ac.resolve_env_account_max_concurrency(
        {'TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY': '6'}) == 6


def test_queue_recalculates_limit_when_candidates_shrink(tmp_path):
    """排队中途候选账号从 2 个减至 1 个时应实时提额放行，无需等超时。"""
    root = tmp_path / 'slots'
    leases = []
    for run_id in ('h1', 'h2', 'h3', 'h4'):
        lease = ac.try_acquire_balanced_slot(
            'claude', ['a', 'b'], max_per_account=2, run_id=run_id, slot_root=root,
        )
        assert lease is not None
        leases.append(lease)
    assert ac.get_engine_inflight_counts('claude', slot_root=root) == {'a': 2, 'b': 2}

    current_candidates = {'ids': ['a', 'b']}
    result = {}

    def worker():
        result['lease'] = ac.acquire_account_slot_with_queue(
            'claude',
            lambda: list(current_candidates['ids']),
            max_per_account=lambda cands: ac.compute_coupled_account_concurrency(
                4, len(cands) or 1, min_per_account=1),
            run_id='wait', wait_timeout_sec=5.0, poll_interval_sec=0.03, slot_root=root,
        )

    thread = threading.Thread(target=worker)
    started = time.monotonic()
    thread.start()
    time.sleep(0.15)
    assert thread.is_alive()
    # 仅剩 1 个候选账号时上限自动变为 4，当前在跑 2 路，立即放行。
    current_candidates['ids'] = ['a']
    thread.join(timeout=3.0)
    assert not thread.is_alive()
    elapsed = time.monotonic() - started
    lease = result.get('lease')
    assert lease is not None and lease.account_id == 'a'
    assert lease.mode != 'overflow_timeout'
    assert lease.queued is True and lease.inflight_before == 2
    assert elapsed < 2.0
    lease.release()
    for item in leases:
        item.release()
    assert ac.get_engine_inflight_counts('claude', slot_root=root) == {}


def test_more_accounts_than_parallel_spreads_one_per_account(tmp_path):
    """账号数大于总路数时依然先均匀散落到不同账号，每号 1 路且允许叠加到保底上限。"""
    root = tmp_path / 'slots'
    accounts = [f'acc{i}' for i in range(6)]

    async def scenario():
        return await asyncio.gather(*[
            ac.async_acquire_account_slot_with_queue(
                'codex',
                lambda: list(accounts),
                max_per_account=lambda cands: ac.compute_coupled_account_concurrency(4, len(cands) or 1),
                run_id=f'task{i}', wait_timeout_sec=1.0, poll_interval_sec=0.03,
                slot_root=root,
            )
            for i in range(4)
        ])

    leases = asyncio.run(scenario())
    assert all(lease is not None for lease in leases)
    assert len({lease.account_id for lease in leases}) == 4
    for lease in leases:
        assert lease.inflight_before == 0
        lease.release()
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {}

    # 显式设置保底 1 路时，每号严格最多 1 路。
    async def scenario_floor_one():
        return await asyncio.gather(*[
            ac.async_acquire_account_slot_with_queue(
                'codex',
                lambda: list(accounts),
                max_per_account=lambda cands: ac.compute_coupled_account_concurrency(
                    4, len(cands) or 1, min_per_account=1),
                run_id=f'f1_{i}', wait_timeout_sec=0.25, poll_interval_sec=0.03,
                slot_root=root,
            )
            for i in range(4)
        ])

    leases_floor_one = asyncio.run(scenario_floor_one())
    assert all(lease is not None for lease in leases_floor_one)
    assert len({lease.account_id for lease in leases_floor_one}) == 4
    for lease in leases_floor_one:
        lease.release()
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {}


def test_historical_ui_prefs_does_not_lock_coupled_concurrency(harness_hub, monkeypatch):
    monkeypatch.setenv('CREWDECK_READONLY_CONCURRENCY_BONUS', '0')
    # 旧单测聚焦写槽串行语义：关闭新增只读快车道额外配额后，仍应严格按单号并发上限排队。
    db, ws = harness_hub
    monkeypatch.delenv('TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY', raising=False)
    setup_harness_accounts(db, ids=(MAIN,))
    db.set_setting('ui_prefs', {
        'delegate_max_parallel': 8,
        'subagent_account_max_concurrency': 2,
    })
    active = {'now': 0, 'peak': 0}
    full = asyncio.Event()
    child_envs = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        child_envs.append(dict(env or {}))
        active['now'] += 1
        active['peak'] = max(active['peak'], active['now'])
        if active['now'] >= 8:
            full.set()
        try:
            try:
                await asyncio.wait_for(full.wait(), 2.0)
            except asyncio.TimeoutError:
                pass
            return FakeProc(stdout=b'done\n', rc=0)
        finally:
            active['now'] -= 1

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)

    async def scenario():
        return await asyncio.gather(*[
            sh.run_harness_subagent(
                'workbuddy', '任务', str(ws), permission_mode='plan', model=MODEL,
                db=db, explicit_account=False, run_id=f'coupled{i}', lock_wait_sec=5)
            for i in range(8)
        ])

    results = asyncio.run(asyncio.wait_for(scenario(), 12))
    assert all(item['ok'] for item in results)
    # 历史 ui_prefs 残留 2 不生效：单号按 8/1=8 自动放满。
    assert active['peak'] == 8
    assert all('TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY' not in env for env in child_envs)
    assert ac.get_engine_inflight_counts('workbuddy', db=db) == {}

    # 环境变量显式覆盖为 1 时仍可限制为串行。
    monkeypatch.setenv('TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY', '1')
    active.update(now=0, peak=0)
    child_envs.clear()
    order = []

    async def fake_exec_serial(*cmd, env=None, **_kwargs):
        child_envs.append(dict(env or {}))
        order.append((env or {}).get('TAILAI_SUBAGENT_RUN_ID', ''))
        active['now'] += 1
        active['peak'] = max(active['peak'], active['now'])
        try:
            await asyncio.sleep(0.12)
            return FakeProc(stdout=b'done\n', rc=0)
        finally:
            active['now'] -= 1

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec_serial)

    async def scenario_serial():
        return await asyncio.gather(*[
            sh.run_harness_subagent(
                'workbuddy', '任务', str(ws), permission_mode='plan', model=MODEL,
                db=db, explicit_account=False, run_id=f'serial{i}', lock_wait_sec=5)
            for i in range(3)
        ])

    results = asyncio.run(asyncio.wait_for(scenario_serial(), 10))
    assert all(item['ok'] for item in results)
    assert active['peak'] == 1 and len(order) == 3
    assert all(env.get('TAILAI_SUBAGENT_ACCOUNT_MAX_CONCURRENCY') == '1' for env in child_envs)


def test_resolve_account_concurrency_floor_precedence(db, monkeypatch):
    """保底解析优先级：显式参数 > ui_prefs > 环境变量 > 默认 4。"""
    monkeypatch.delenv('TAILAI_SUBAGENT_ACCOUNT_CONCURRENCY_FLOOR', raising=False)
    assert sh.resolve_account_concurrency_floor(db) == 4
    monkeypatch.setenv('TAILAI_SUBAGENT_ACCOUNT_CONCURRENCY_FLOOR', '2')
    assert sh.resolve_account_concurrency_floor(db) == 2
    db.set_setting('ui_prefs', {'subagent_account_concurrency_floor': 6})
    assert sh.resolve_account_concurrency_floor(db) == 6
    assert sh.resolve_account_concurrency_floor(db, 1) == 1
    assert sh.resolve_account_concurrency_floor(db, 99) == 8
    assert sh.resolve_account_concurrency_floor(db, None) == 6
    # 进程内请求上下文覆盖（内置 Agent 透传路径）优先于数据库偏好，退出后恢复。
    with sh.account_concurrency_floor_override(7):
        assert sh.resolve_account_concurrency_floor(db) == 7
        assert sh.resolve_account_concurrency_floor(db, 3) == 3
    assert sh.resolve_account_concurrency_floor(db) == 6
    # ui_prefs 为空时回落到环境变量，再回落默认 4。
    db.set_setting('ui_prefs', {})
    assert sh.resolve_account_concurrency_floor(db) == 2
    monkeypatch.setenv('TAILAI_SUBAGENT_ACCOUNT_CONCURRENCY_FLOOR', 'bad')
    assert sh.resolve_account_concurrency_floor(db) == 4
    monkeypatch.delenv('TAILAI_SUBAGENT_ACCOUNT_CONCURRENCY_FLOOR', raising=False)
    assert sh.resolve_account_max_concurrency(db, account_count=10) == 4
    db.set_setting('ui_prefs', {'subagent_account_concurrency_floor': 6})
    assert sh.resolve_account_max_concurrency(db, account_count=10) == 6
    assert sh.resolve_account_max_concurrency(db, account_count=10, concurrency_floor=2) == 2


def test_http_and_runner_propagate_subagent_account_concurrency_floor(db, tmp_path, monkeypatch):
    """请求级保底参数经 HTTP 与 runner 调用链完整透传，不触发 TypeError 且注入子进程环境。"""
    from unittest.mock import AsyncMock
    from modules import cli_runners as cr
    from modules.turn_control import TurnControl

    monkeypatch.delenv('TAILAI_SUBAGENT_ACCOUNT_CONCURRENCY_FLOOR', raising=False)
    ws = tmp_path / 'ws_floor'
    ws.mkdir()
    router = LocalExitProxyRouter()
    runner = cr.ThreadRunManager(db, router)
    monkeypatch.setattr(cr.af, 'maybe_pre_switch_account', AsyncMock(return_value=None))
    captured: list[dict] = []

    async def fake_run_turn_task(**kwargs):
        captured.append(kwargs)

    monkeypatch.setattr(runner, '_run_turn_task', fake_run_turn_task)
    app = hr.build_api_app(db, router, runner)
    with TestClient(app, headers={'X-Real-IP': '100.127.255.255'},
                    client=('127.0.0.1', 50002)) as client:
        res = client.post('/api/threads/new/send', json=dict(
            text='测试携带单号并发保底',
            engine='agy',
            model='gemini-4-neon-high',
            workspace_dir=str(ws),
            permission_mode='auto',
            default_subagent='agy',
            default_subagent_timeout=900,
            subagent_step_timeout=240,
            subagent_verify_rounds=1,
            delegate_review_rounds=2,
            delegate_max_parallel=4,
            subagent_lock_wait_sec=180,
            subagent_account_concurrency_floor=6,
        ))
        assert res.status_code == 200, res.text
        assert captured[-1]['subagent_account_concurrency_floor'] == 6

    # 直接验证 _execute_cli_once 将显式保底写入子进程环境，且显式参数优先于数据库偏好。
    thread = db.create_thread(workspace_dir=str(ws))
    tid = thread['id']
    runner._controls[tid] = TurnControl(1, 'codex', lambda _: None)
    monkeypatch.setattr(router, 'build_cli_env', lambda env, *a, **kw: env)
    adapter = AsyncMock(return_value=(None, 0, ''))
    monkeypatch.setattr(cr, 'run_codex_server', adapter)
    db.set_setting('ui_prefs', {'subagent_account_concurrency_floor': 2})

    async def scenario():
        await runner._execute_cli_once(
            tid, None, 'codex', '检查', str(ws), '', '', 'auto', 'oracle_sg', None, '',
            progress=lambda: None, subagent_account_concurrency_floor=7)
        env = adapter.await_args.kwargs['env']
        assert env['TAILAI_SUBAGENT_ACCOUNT_CONCURRENCY_FLOOR'] == '7'
        await runner._execute_cli_once(
            tid, None, 'codex', '检查', str(ws), '', '', 'auto', 'oracle_sg', None, '',
            progress=lambda: None)
        env = adapter.await_args.kwargs['env']
        assert env['TAILAI_SUBAGENT_ACCOUNT_CONCURRENCY_FLOOR'] == '2'

    asyncio.run(scenario())


def test_http_ui_prefs_subagent_account_concurrency_floor_roundtrip(db):
    router = LocalExitProxyRouter()
    app = hr.build_api_app(db, router, ThreadRunManager(db, router))
    with TestClient(app, headers={'X-Real-IP': '100.127.255.255'},
                    client=('127.0.0.1', 50002)) as client:
        resp = client.post('/api/ui-prefs', json={'subagent_account_concurrency_floor': 4})
        assert resp.status_code == 200
        assert resp.json()['ui_prefs']['subagent_account_concurrency_floor'] == 4
        assert client.get('/api/ui-prefs').json()['ui_prefs']['subagent_account_concurrency_floor'] == 4
        resp = client.post('/api/ui-prefs', json={'subagent_account_concurrency_floor': 0})
        assert resp.status_code == 200
        assert resp.json()['ui_prefs']['subagent_account_concurrency_floor'] == 1
        resp = client.post('/api/ui-prefs', json={'subagent_account_concurrency_floor': 99})
        assert resp.status_code == 200
        assert resp.json()['ui_prefs']['subagent_account_concurrency_floor'] == 8
        assert db.get_setting('ui_prefs')['subagent_account_concurrency_floor'] == 8
        for empty_value in ('', None):
            resp = client.post('/api/ui-prefs', json={'subagent_account_concurrency_floor': empty_value})
            assert resp.status_code == 200
            assert resp.json()['ui_prefs'].get('subagent_account_concurrency_floor') is None
            assert (db.get_setting('ui_prefs') or {}).get('subagent_account_concurrency_floor') is None


def test_default_floor_spreads_first_then_stacks_to_four_per_account(tmp_path):
    """默认保底 4 路：前 N 个并发先均匀散落不同账号，超过 N 后平滑叠加到每号最多 4 路。"""
    for account_count in (10, 4):
        root = tmp_path / f'slots_{account_count}'
        accounts = [f'acc{i}' for i in range(account_count)]
        limit = lambda cands: ac.compute_coupled_account_concurrency(8, len(cands) or 1)

        # 前 N 个任务必须均匀散落到不同账号，每号仅 1 路。
        first = []
        for i in range(account_count):
            lease = ac.try_acquire_balanced_slot(
                'codex', accounts, max_per_account=limit(accounts),
                run_id=f'first{i}', slot_root=root,
            )
            assert lease is not None
            first.append(lease)
        counts = ac.get_engine_inflight_counts('codex', slot_root=root)
        assert counts == {aid: 1 for aid in accounts}
        assert all(lease.inflight_before == 0 for lease in first)

        # 继续叠加直到每号 4 路：总容量 account_count * 4。
        rest = []
        for i in range(account_count * 4 - account_count):
            lease = ac.try_acquire_balanced_slot(
                'codex', accounts, max_per_account=limit(accounts),
                run_id=f'rest{i}', slot_root=root,
            )
            assert lease is not None
            rest.append(lease)
        counts = ac.get_engine_inflight_counts('codex', slot_root=root)
        assert counts == {aid: 4 for aid in accounts}
        # 达到每号 4 路后不再放行新槽位。
        assert ac.try_acquire_balanced_slot(
            'codex', accounts, max_per_account=limit(accounts),
            run_id='overflow', slot_root=root,
        ) is None
        for lease in first + rest:
            lease.release()
        assert ac.get_engine_inflight_counts('codex', slot_root=root) == {}


# ---- 只读轻任务快车道与跨平台兼容 ----


def test_readonly_fast_lane_avoids_write_starvation(tmp_path):
    """写槽被长任务占满时写任务仍按原逻辑排队，只读快车道受控放行且不无上限涌入。"""
    root = tmp_path / 'slots'
    write1 = ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='w1', slot_root=root,
    )
    assert write1 is not None
    assert write1.account_id == 'a'
    assert write1.lane == 'write'

    # 普通写任务继续按既有 max_concurrency=1 排队，不因新通道被放行。
    assert ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='w2', slot_root=root,
    ) is None

    # 只读轻任务立即走快车道，默认每账号额外 1 个只读槽位。
    read1 = ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='r1', slot_root=root,
        lane='readonly',
    )
    assert read1 is not None
    assert read1.account_id == 'a'
    assert read1.lane == 'readonly'
    assert read1.mode != 'overflow_timeout'

    # 第 2 个只读任务受 readonly_bonus=1 限制，不会无上限涌入。
    assert ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='r2', slot_root=root,
        lane='readonly',
    ) is None
    # 总占用受 max_concurrency + readonly_bonus 上限约束，写任务仍不可越界。
    assert ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='w3', slot_root=root,
    ) is None
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {'a': 2}

    # 写任务在队列中等待期间，只读快车道无需等待即可拿到槽位。
    read1.release()
    waits = []
    result = {}

    def write_worker():
        result['write'] = ac.acquire_account_slot_with_queue(
            'codex', lambda: ['a'], max_per_account=1, run_id='wq',
            wait_timeout_sec=3.0, poll_interval_sec=0.05, slot_root=root,
            on_wait=lambda elapsed, inflight_map, limit: waits.append(elapsed),
        )

    thread = threading.Thread(target=write_worker)
    thread.start()
    deadline = time.monotonic() + 2.0
    while not waits and time.monotonic() < deadline:
        time.sleep(0.02)
    assert waits, '写任务未进入排队等待'
    assert thread.is_alive()

    started = time.monotonic()
    read2 = ac.acquire_account_slot_with_queue(
        'codex', lambda: ['a'], max_per_account=1, run_id='rq',
        wait_timeout_sec=1.0, poll_interval_sec=0.05, slot_root=root,
        lane='readonly', readonly_bonus=1,
    )
    elapsed = time.monotonic() - started
    assert read2 is not None
    assert read2.lane == 'readonly'
    assert read2.mode != 'overflow_timeout'
    assert elapsed < 0.8
    assert thread.is_alive()
    assert ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='r3', slot_root=root,
        lane='readonly', readonly_bonus=1,
    ) is None

    # 写槽释放后排队中的写任务按原逻辑正常获得槽位。
    write1.release()
    thread.join(timeout=3.0)
    assert not thread.is_alive()
    write_q = result.get('write')
    assert write_q is not None
    assert write_q.lane == 'write'
    assert write_q.mode != 'overflow_timeout'
    write_q.release()
    read2.release()
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {}


def test_readonly_bonus_env_override_and_disable(tmp_path, monkeypatch):
    """只读快车道配额支持环境变量覆盖与 0 关闭，显式参数优先。"""
    root = tmp_path / 'slots'
    write1 = ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='w1', slot_root=root,
    )
    assert write1 is not None

    monkeypatch.setenv('CREWDECK_READONLY_CONCURRENCY_BONUS', '0')
    assert ac.resolve_readonly_concurrency_bonus() == 0
    assert ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='r0', slot_root=root,
        lane='readonly',
    ) is None

    monkeypatch.setenv('CREWDECK_READONLY_CONCURRENCY_BONUS', '2')
    assert ac.resolve_readonly_concurrency_bonus() == 2
    r1 = ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='r1', slot_root=root,
        lane='readonly',
    )
    r2 = ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='r2', slot_root=root,
        lane='readonly',
    )
    assert r1 is not None and r2 is not None
    assert ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='r3', slot_root=root,
        lane='readonly',
    ) is None
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {'a': 3}

    # 显式 readonly_bonus=0 优先于环境变量，关闭快车道。
    assert ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='r4', slot_root=root,
        lane='readonly', readonly_bonus=0,
    ) is None
    r1.release()
    r2.release()
    write1.release()
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {}


def test_account_concurrency_without_fcntl_degrades_safely(tmp_path, monkeypatch):
    """无 fcntl/msvcrt 环境可安全导入运行，且模块不含裸 import fcntl / os.O_NOFOLLOW。"""
    text = (Path(__file__).resolve().parents[1] / 'modules' / 'account_concurrency.py').read_text(
        encoding='utf-8')
    assert 'import fcntl' not in text
    assert 'os.O_NOFOLLOW' not in text

    from modules import compat_posix
    monkeypatch.setattr(compat_posix, 'fcntl', None)
    monkeypatch.setattr(compat_posix, 'msvcrt', None)
    root = tmp_path / 'slots'
    first = ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='nf1', slot_root=root,
    )
    assert first is not None and first.account_id == 'a'
    assert ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='nf2', slot_root=root,
    ) is None
    readonly = ac.try_acquire_balanced_slot(
        'codex', ['a'], max_per_account=1, run_id='nf3', slot_root=root,
        lane='readonly',
    )
    assert readonly is not None and readonly.lane == 'readonly'
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {'a': 2}
    first.release()
    readonly.release()
    assert ac.get_engine_inflight_counts('codex', slot_root=root) == {}

    # 独立子进程禁止 import fcntl 时仍可导入模块并完成槽位申请与释放。
    project_root = Path(__file__).resolve().parents[1]
    script = (
        "import sys\n"
        "sys.modules['fcntl'] = None\n"
        "from modules import account_concurrency as ac\n"
        "lease = ac.try_acquire_balanced_slot('claude', ['a'], max_per_account=1, "
        "run_id='sub', slot_root=sys.argv[1])\n"
        "assert lease is not None and lease.lane == 'write'\n"
        "lease.release()\n"
        "print('OK')\n"
    )
    env = dict(os.environ, PYTHONPATH=str(project_root))
    proc = subprocess.run(
        [sys.executable, '-c', script, str(tmp_path / 'sub_slots')],
        capture_output=True, text=True, cwd=str(project_root), env=env, timeout=20,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == 'OK'
