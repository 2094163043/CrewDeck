"""最低可用积分水线测试：覆盖评估、切号排序、发前停机与界面偏好读写。"""
import asyncio
import json
import time

import pytest
from fastapi.testclient import TestClient

from modules import account_failover as af
from modules import cli_powertools
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes as hr
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app

A1 = '1' * 32
A2 = '2' * 32
A3 = '3' * 32
BASE_TS = 1_800_000_000.0


@pytest.fixture(autouse=True)
def isolate(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(af, 'HOME_DIR', home)
    # 验收进程可能继承线上 HUB_ACCESS_MODE=password，测试客户端统一按私网免登模式运行。
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')
    monkeypatch.setattr(cli_powertools, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    yield
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()


@pytest.fixture
def db(tmp_path):
    database = HubDatabase(tmp_path / 'hub-test.db')
    yield database
    database.close()


def set_accounts(db, engine, rows, active):
    db.set_setting(ea.INDEX, {engine: {'active': active, 'items': rows}})


def bind_accounts(db, engine, ids):
    db.set_setting(gb.BINDINGS, {engine: {ident: {'provider_id': 'gw_test'} for ident in ids}})


def credit_card(account_id, *, remain, expire_ts, site='', capacity=None):
    card = {
        'account_id': account_id,
        'display_mode': 'credits',
        'credits_remaining': remain,
        'credit_expiries': [{'expires_at': expire_ts, 'remain': remain}],
    }
    if site:
        card['site'] = site
    if capacity is not None:
        card['credits_capacity'] = capacity
    return card


def build_client(db):
    router = LocalExitProxyRouter()
    return TestClient(build_api_app(db, router, ThreadRunManager(db, router)),
                      headers={'X-Real-IP': '100.127.255.255'},
                      client=('127.0.0.1', 50001))


def test_normalize_and_get_min_usable_credits(db):
    assert af.MIN_USABLE_CREDITS_PREF_KEY == 'min_usable_credits'
    assert af.MIN_USABLE_CREDITS_BY_CHANNEL_PREF_KEY == 'min_usable_credits_by_channel'
    assert af.CREDIT_CHANNEL_KEYS == ('workbuddy_intl', 'workbuddy', 'qoder', 'other')
    assert af.DEFAULT_MIN_USABLE_CREDITS == 15.0
    assert af.DEFAULT_MIN_USABLE_CREDITS_BY_CHANNEL == {
        'workbuddy_intl': 10.0, 'workbuddy': 36.0, 'qoder': 15.0, 'other': 15.0,
    }
    assert af.WORKBUDDY_RATE_ANCHORS == {'workbuddy_intl': 0.03, 'workbuddy': 0.11}
    assert af.MIN_USABLE_CREDITS_CAPACITY_CAP_RATIO == 0.20
    assert af.MIN_USABLE_CREDITS_MIN == 0.0
    assert af.MIN_USABLE_CREDITS_MAX == 1000.0

    # 非法值、空值与布尔一律回退默认值。
    for bad in (None, '', 'abc', True, False, float('nan'), float('inf')):
        assert af.normalize_min_usable_credits(bad) == 15.0
    assert af.normalize_min_usable_credits(None, default=5) == 5.0
    # 合法数值夹取在 0~1000 并保留两位小数。
    assert af.normalize_min_usable_credits(0) == 0.0
    assert af.normalize_min_usable_credits('15.556') == 15.56
    assert af.normalize_min_usable_credits(-10) == 0.0
    assert af.normalize_min_usable_credits(5000) == 1000.0

    # 分渠道映射始终返回四渠道完整字典，显式 0 必须保留。
    defaults = dict(af.DEFAULT_MIN_USABLE_CREDITS_BY_CHANNEL)
    assert af.normalize_min_usable_credits_map(None) == defaults
    assert af.normalize_min_usable_credits_map({'workbuddy_intl': 0, 'qoder': '22.556', 'other': 5000}) == {
        'workbuddy_intl': 0.0, 'workbuddy': 36.0, 'qoder': 22.56, 'other': 1000.0,
    }
    assert af.normalize_min_usable_credits_map({'workbuddy': None, 'bad': 99}) == defaults
    assert af.normalize_min_usable_credits_map(None, legacy_single=0) == {
        k: 0.0 for k in af.CREDIT_CHANNEL_KEYS
    }
    assert af.normalize_min_usable_credits_map(None, legacy_single=35.5) == {
        k: 35.5 for k in af.CREDIT_CHANNEL_KEYS
    }

    # 未配置、空值、异常库返回默认渠道基准，旧单值调用回退 other=15。
    assert af.get_min_usable_credits(None) == 15.0
    assert af.get_min_usable_credits(db) == 15.0
    assert af.get_min_usable_credits_map(db) == defaults
    db.set_setting('ui_prefs', {'min_usable_credits': None})
    assert af.get_min_usable_credits(db) == 15.0
    assert af.get_min_usable_credits_map(db) == defaults
    # 旧单值显式 0 兼容关闭四渠道水线。
    db.set_setting('ui_prefs', {'min_usable_credits': 0})
    assert af.get_min_usable_credits(db) == 0.0
    assert af.get_min_usable_credits_map(db) == {k: 0.0 for k in af.CREDIT_CHANNEL_KEYS}
    # 旧单值显式正值覆盖四渠道回退值。
    db.set_setting('ui_prefs', {'min_usable_credits': '35.5'})
    assert af.get_min_usable_credits(db) == 35.5
    assert af.get_min_usable_credits_map(db) == {k: 35.5 for k in af.CREDIT_CHANNEL_KEYS}
    db.set_setting('ui_prefs', {'min_usable_credits': 99999})
    assert af.get_min_usable_credits(db) == 1000.0

    # 分渠道字段存在时优先，缺失/None 渠道回退默认基准。
    db.set_setting('ui_prefs', {
        'min_usable_credits': 88,
        'min_usable_credits_by_channel': {'workbuddy': 0, 'qoder': None, 'workbuddy_intl': '12.5'},
    })
    assert af.get_min_usable_credits_map(db) == {
        'workbuddy_intl': 12.5, 'workbuddy': 0.0, 'qoder': 15.0, 'other': 15.0,
    }
    # 显式重置为 None 恢复默认渠道基准。
    db.set_setting('ui_prefs', {'min_usable_credits_by_channel': None})
    assert af.get_min_usable_credits_map(db) == defaults

    class BrokenDb:
        def get_setting(self, key):
            raise RuntimeError('boom')

    assert af.get_min_usable_credits(BrokenDb()) == 15.0
    assert af.get_min_usable_credits_map(BrokenDb()) == defaults


def test_evaluate_credits_threshold_and_legacy_default():
    now = BASE_TS
    card = credit_card(A1, remain=10, expire_ts=now + 3600)
    # 直接调用底层函数默认不启用额外水线，兼容既有单测。
    legacy = af._evaluate_credits(card, now=now)
    assert legacy['status'] == 'available' and legacy['score'] == 10.0

    blocked = af._evaluate_credits(card, now=now, min_usable_credits=20.0)
    assert blocked['status'] == 'exhausted' and blocked['score'] == 0.0
    assert blocked['low_credits_blocked'] is True
    assert blocked['min_usable_credits'] == 20.0
    assert '最低可用积分水线' in blocked['reason']

    exact = af._evaluate_credits(card, now=now, min_usable_credits=10.0)
    assert exact['status'] == 'available' and exact['score'] == 10.0

    zero = af._evaluate_credits(
        credit_card(A1, remain=0, expire_ts=now + 3600), now=now, min_usable_credits=20.0,
    )
    assert zero['status'] == 'exhausted' and zero['reason'] == '账号积分已用尽'
    assert zero['low_credits_blocked'] is False and zero['min_usable_credits'] == 20.0

    # 水线设为 0 时恢复仅 <=0 耗尽。
    disabled = af._evaluate_credits(card, now=now, min_usable_credits=0.0)
    assert disabled['status'] == 'available'


def test_evaluate_account_quota_applies_waterline(db):
    now = BASE_TS
    set_accounts(db, 'codex', [{'id': A1, 'name': 'A'}], A1)
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(A1, remain=10, expire_ts=now + 3600),
    ], now=now)
    verdict = af.evaluate_account_quota(db, 'codex', A1, 'gpt-5', now=now)
    assert verdict['status'] == 'exhausted' and verdict['low_credits_blocked'] is True
    assert verdict['credits_remaining'] == 10

    # 达到水线即视为可用（other 渠道默认 15）。
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(A1, remain=15, expire_ts=now + 3600),
    ], now=now + 1)
    assert af.evaluate_account_quota(db, 'codex', A1, 'gpt-5', now=now + 1)['status'] == 'available'

    # 用户设为 0 时关闭额外水线，10 积分恢复可用。
    db.set_setting('ui_prefs', {'min_usable_credits': 0})
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(A1, remain=10, expire_ts=now + 3600),
    ], now=now + 2)
    assert af.evaluate_account_quota(db, 'codex', A1, 'gpt-5', now=now + 2)['status'] == 'available'

    # 无积分快照时保持 fail-open 的 unknown。
    db.set_setting('ui_prefs', {})
    set_accounts(db, 'codex', [{'id': A2, 'name': 'B'}], A2)
    unknown = af.evaluate_account_quota(db, 'codex', A2, 'gpt-5', now=now)
    assert unknown['status'] == 'unknown'


def test_waterline_filters_all_selection_paths(db, monkeypatch):
    now = BASE_TS
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
    ids = [A1, A2, A3]
    set_accounts(db, 'codex', [{'id': ident, 'name': ident[:4]} for ident in ids], A1)
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(A1, remain=500, expire_ts=now + 10 * 86400),
        credit_card(A2, remain=10, expire_ts=now + 3600),   # 早到期但低于水线
        credit_card(A3, remain=100, expire_ts=now + 2 * 86400),
    ], now=now)

    eligible = af.list_eligible_accounts(db, 'codex', A1, 'gpt-5', now=now)
    assert {row['account_id'] for row in eligible} == {A1, A3}
    picked = af.pick_best_eligible_account(db, 'codex', A1, 'gpt-5', now=now)
    assert picked and picked['account_id'] in (A1, A3)

    selected = asyncio.run(af.select_failover_account(db, 'codex', A1))
    assert selected and selected['account_id'] == A3
    assert selected['account_id'] != A2

    # 即将到期优先路径同样排除低于水线的早到期账号。
    switched = asyncio.run(af.maybe_pre_switch_account(db, 'codex', A1, 'gpt-5', now=now))
    assert switched and switched['to_account'] == A3
    ea.change(db, 'codex', activate=A1)

    # 快捷切号跳过残血号，切到 A3。
    result = cli_powertools.switch_next_available_account(db, 'codex', model='gpt-5')
    assert result['ok'] is True and result['switched'] is True
    assert result['active_account'] == A3

    # 当前号残血且无充足备用号时，预切号不切换到 A2。
    ea.change(db, 'codex', activate=A1)
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(A3, remain=10, expire_ts=now + 2 * 86400),
    ], now=now + 1)
    assert asyncio.run(af.maybe_pre_switch_account(db, 'codex', A1, 'gpt-5', now=now + 1)) is None


def test_zero_rate_model_waterline_exempt(db, tmp_path, monkeypatch):
    now = BASE_TS
    pkg = tmp_path / 'wb-cli'
    (pkg / 'bin').mkdir(parents=True, exist_ok=True)
    binary = pkg / 'bin' / 'workbuddy'
    (pkg / 'product.json').write_text(json.dumps({'models': [
        {'id': 'free-cn', 'credits': 'x0.00'}, {'id': 'paid-cn', 'credits': 'x0.11'},
    ]}), encoding='utf-8')
    (pkg / 'product.internal.json').write_text(json.dumps({'models': [
        {'id': 'free-cn', 'credits': 'x0.00'}, {'id': 'paid-cn', 'credits': 'x0.11'},
    ]}), encoding='utf-8')
    monkeypatch.setitem(af.ENGINE_SPECS['workbuddy'], 'binary', str(binary))
    monkeypatch.setitem(af.ENGINE_SPECS['workbuddy_intl'], 'binary', str(binary))
    set_accounts(db, 'workbuddy', [{'id': A1, 'name': '国内号', 'site': 'China'}], A1)
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card(A1, remain=5, expire_ts=now + 3600),
    ], now=now)
    free_verdict = af.evaluate_account_quota(db, 'workbuddy', A1, 'free-cn', now=now)
    assert free_verdict['status'] == 'available' and free_verdict['billing_mode'] == 'free'
    paid_verdict = af.evaluate_account_quota(db, 'workbuddy', A1, 'paid-cn', now=now)
    assert paid_verdict['status'] == 'exhausted' and paid_verdict['low_credits_blocked'] is True


def test_check_pre_turn_min_credits_block_conditions(db, monkeypatch):
    now = time.time()
    set_accounts(db, 'codex', [{'id': A1, 'name': 'A'}, {'id': A2, 'name': 'B'}], A1)
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(A1, remain=10, expire_ts=now + 3600),
        credit_card(A2, remain=100, expire_ts=now + 7200),
    ])
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)

    # 基础拦截参数校验。
    assert asyncio.run(af.check_pre_turn_min_credits_block(None, 'codex', A1)) is None
    assert asyncio.run(af.check_pre_turn_min_credits_block(db, 'unknown', A1)) is None
    assert asyncio.run(af.check_pre_turn_min_credits_block(db, 'codex', '')) is None
    assert asyncio.run(af.check_pre_turn_min_credits_block(db, 'codex', A3)) is None

    # 关闭水线后不拦截。
    db.set_setting('ui_prefs', {'min_usable_credits': 0})
    assert asyncio.run(af.check_pre_turn_min_credits_block(db, 'codex', A1)) is None
    db.set_setting('ui_prefs', {})

    # 有充足备用号时返回切号指令。
    switch = asyncio.run(af.check_pre_turn_min_credits_block(db, 'codex', A1, 'gpt-5'))
    assert switch == {
        'blocked': False, 'switch_to': A2, 'switch_to_label': 'B',
        'reason': switch['reason'],
    }
    assert '最低可用积分水线' in switch['reason']

    # 无充足备用号时硬停机，并明确提示渠道额度耗尽。
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(A2, remain=5, expire_ts=now + 7200),
    ])
    blocked = asyncio.run(af.check_pre_turn_min_credits_block(db, 'codex', A1, 'gpt-5'))
    assert blocked['blocked'] is True and blocked['all_accounts_exhausted'] is True
    assert blocked['account_id'] == A1 and blocked['account_label'] == 'A'
    assert blocked['credits_remaining'] == 10 and blocked['min_usable_credits'] == 15.0
    assert blocked['message'].startswith('【渠道额度已耗尽】')

    # 锁定、显式指定或关闭自动切号时保持当前号停机但不标记全渠道耗尽。
    for kwargs in (
        {'account_locked': True},
        {'explicit_account': True},
        {'allow_auto_switch': False},
    ):
        af.record_credit_quota_snapshots(db, 'codex', [
            credit_card(A2, remain=100, expire_ts=now + 7200),
        ])
        locked = asyncio.run(af.check_pre_turn_min_credits_block(db, 'codex', A1, 'gpt-5', **kwargs))
        assert locked['blocked'] is True and locked['all_accounts_exhausted'] is False
        assert '未自动切换' in locked['message']

    # 网关绑定账号不参与拦截。
    bind_accounts(db, 'codex', [A1])
    assert asyncio.run(af.check_pre_turn_min_credits_block(db, 'codex', A1)) is None
    db.set_setting(gb.BINDINGS, {})


def test_check_pre_turn_min_credits_block_live_refresh(db, monkeypatch):
    now = time.time()
    set_accounts(db, 'codex', [{'id': A1, 'name': 'A'}, {'id': A2, 'name': 'B'}], A1)
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(A1, remain=5, expire_ts=now + 3600),
        credit_card(A2, remain=5, expire_ts=now + 7200),
    ])
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)

    class Inspector:
        def __init__(self, cards):
            self.cards = cards
            self.calls = []

        async def inspect_engine_accounts(self, engine, *, force=False, live_agy=False):
            self.calls.append((engine, force, live_agy))
            return {'cards': self.cards}

    # 实时刷新发现当前号其实已恢复充足积分，直接放行。
    recovered = Inspector([
        credit_card(A1, remain=60, expire_ts=now + 3600),
        credit_card(A2, remain=5, expire_ts=now + 7200),
    ])
    assert asyncio.run(af.check_pre_turn_min_credits_block(
        db, 'codex', A1, 'gpt-5', quota_inspector=recovered,
    )) is None
    assert recovered.calls == [('codex', True, False)]
    assert af.get_credit_quota_snapshot(db, 'codex', A1)['credits_remaining'] == 60

    # 刷新后仍低于水线，则继续走切号判定（先还原当前号旧快照）。
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(A1, remain=5, expire_ts=now + 3600),
    ])
    still_low = Inspector([
        credit_card(A1, remain=8, expire_ts=now + 3600),
        credit_card(A2, remain=100, expire_ts=now + 7200),
    ])
    result = asyncio.run(af.check_pre_turn_min_credits_block(
        db, 'codex', A1, 'gpt-5', quota_inspector=still_low,
    ))
    assert result['blocked'] is False and result['switch_to'] == A2

    # 关闭实时刷新时直接使用旧快照判定。
    assert asyncio.run(af.check_pre_turn_min_credits_block(
        db, 'codex', A1, 'gpt-5', quota_inspector=recovered, allow_live_refresh=False,
        explicit_account=True,
    ))['blocked'] is True

    # 探测抛异常时保持旧快照判定，不误放行。
    class BrokenInspector:
        async def inspect_engine_accounts(self, engine, *, force=False, live_agy=False):
            raise RuntimeError('timeout')

    failed = asyncio.run(af.check_pre_turn_min_credits_block(
        db, 'codex', A1, 'gpt-5', quota_inspector=BrokenInspector(), explicit_account=True,
    ))
    assert failed['blocked'] is True


def test_http_ui_prefs_min_usable_credits_roundtrip(db):
    # 模块级清洗函数与路由内清洗函数都支持该字段。
    assert hr._sanitize_ui_prefs({'min_usable_credits': '12.345'})['min_usable_credits'] == 12.35
    assert hr._sanitize_ui_prefs({'min_usable_credits': None})['min_usable_credits'] is None
    assert 'min_usable_credits' not in hr._sanitize_ui_prefs({'min_usable_credits': True})
    assert 'min_usable_credits' not in hr._sanitize_ui_prefs({'min_usable_credits': 'abc'})

    with build_client(db) as client:
        assert client.get('/api/ui-prefs').json()['ui_prefs'].get('min_usable_credits') is None
        resp = client.post('/api/ui-prefs', json={'min_usable_credits': 35})
        assert resp.status_code == 200 and resp.json()['ui_prefs']['min_usable_credits'] == 35.0
        assert af.get_min_usable_credits(db) == 35.0
        assert client.get('/api/ui-prefs').json()['ui_prefs']['min_usable_credits'] == 35.0

        resp = client.post('/api/ui-prefs', json={'min_usable_credits': ' 12.5 '})
        assert resp.json()['ui_prefs']['min_usable_credits'] == 12.5
        resp = client.post('/api/ui-prefs', json={'min_usable_credits': 5000})
        assert resp.json()['ui_prefs']['min_usable_credits'] == 1000.0
        resp = client.post('/api/ui-prefs', json={'min_usable_credits': -10})
        assert resp.json()['ui_prefs']['min_usable_credits'] == 0.0
        assert af.get_min_usable_credits(db) == 0.0

        # 非法值与布尔不覆盖已有值。
        resp = client.post('/api/ui-prefs', json={'min_usable_credits': 'abc'})
        assert resp.json()['ui_prefs']['min_usable_credits'] == 0.0
        resp = client.post('/api/ui-prefs', json={'min_usable_credits': True})
        assert resp.json()['ui_prefs']['min_usable_credits'] == 0.0

        # 显式 null 删除覆盖，恢复默认 20。
        resp = client.post('/api/ui-prefs', json={'min_usable_credits': None})
        assert resp.status_code == 200
        assert resp.json()['ui_prefs'].get('min_usable_credits') is None
        assert af.get_min_usable_credits(db) == 15.0
    assert 'min_usable_credits' not in db.get_setting('ui_prefs')


def _install_wb_rate_catalog(monkeypatch, rates):
    """注册可信 WorkBuddy 倍率目录，覆盖测试所需模型倍率。"""
    def resolver(**_kwargs):
        return [{'id': name, 'credits': f'x{rate}'} for name, rate in rates.items()]

    monkeypatch.setitem(af.MODEL_BILLING_CATALOG_SOURCES, 'workbuddy_intl', resolver)
    monkeypatch.setitem(af.MODEL_BILLING_CATALOG_SOURCES, 'workbuddy', resolver)


def test_credit_channel_resolution_and_effective_thresholds(db, monkeypatch):
    # 渠道归类：Qoder 含 ext: 前缀；WB 站点按卡片/原生/快照/引擎默认依次识别。
    assert af.resolve_credit_channel_key(db, 'qoder') == 'qoder'
    assert af.resolve_credit_channel_key(db, ' ext:Qoder ') == 'qoder'
    assert af.resolve_credit_channel_key(db, 'codex') == 'other'
    assert af.resolve_credit_channel_key(db, 'workbuddy_intl') == 'workbuddy_intl'
    assert af.resolve_credit_channel_key(db, 'workbuddy') == 'workbuddy'
    assert af.resolve_credit_channel_key(
        db, 'workbuddy', A1, card={'site': 'International'}) == 'workbuddy_intl'
    assert af.resolve_credit_channel_key(
        db, 'workbuddy_intl', A1, card={'site': 'China'}) == 'workbuddy'

    _install_wb_rate_catalog(monkeypatch, {
        'intl-003': 0.03, 'intl-008': 0.08, 'intl-high': 6.67,
        'cn-011': 0.11, 'cn-003': 0.03, 'cn-035': 0.35, 'free-model': 0.0,
    })

    # 默认四渠道基准与倍率缩放。
    assert af.resolve_effective_min_usable_credits(db, 'workbuddy_intl', A1, 'intl-003') == 10.0
    assert af.resolve_effective_min_usable_credits(db, 'workbuddy_intl', A1, 'intl-008') == 27.0
    assert af.resolve_effective_min_usable_credits(db, 'workbuddy', A1, 'cn-011') == 36.0
    assert af.resolve_effective_min_usable_credits(db, 'workbuddy', A1, 'cn-003') == 10.0
    assert af.resolve_effective_min_usable_credits(db, 'workbuddy', A1, 'cn-035') == 115.0
    assert af.resolve_effective_min_usable_credits(db, 'qoder', A1, 'qwen3-coder') == 15.0
    assert af.resolve_effective_min_usable_credits(db, 'ext:qoder', A1, 'qwen3-coder') == 15.0
    assert af.resolve_effective_min_usable_credits(db, 'codex', A1, 'gpt-5') == 15.0
    # 0× 限免模型保持 0 门槛豁免。
    assert af.resolve_effective_min_usable_credits(db, 'workbuddy', A1, 'free-model') == 0.0
    assert af.resolve_effective_min_usable_credits(db, 'workbuddy_intl', A1, 'free-model') == 0.0
    # get_min_usable_credits 传引擎时走折算，未传引擎回退 other。
    assert af.get_min_usable_credits(db, 'workbuddy', A1, 'cn-035') == 115.0
    assert af.get_min_usable_credits(db) == 15.0

    # 高倍率模型：容量 550 时 6.67× 折算 2224 被 20% 封顶为 110，满血账号可用、剩 90 被拦。
    assert af.resolve_effective_min_usable_credits(
        db, 'workbuddy_intl', A1, 'intl-high',
        card={'credits_capacity': 550},
    ) == 110.0
    now = BASE_TS
    af.record_credit_quota_snapshots(db, 'workbuddy_intl', [
        credit_card(A1, remain=550, expire_ts=now + 3600, site='International', capacity=550),
    ], now=now)
    assert af.evaluate_account_quota(db, 'workbuddy_intl', A1, 'intl-high', now=now)['status'] == 'available'
    af.record_credit_quota_snapshots(db, 'workbuddy_intl', [
        credit_card(A1, remain=90, expire_ts=now + 3600, site='International', capacity=550),
    ], now=now + 1)
    capped = af.evaluate_account_quota(db, 'workbuddy_intl', A1, 'intl-high', now=now + 1)
    assert capped['status'] == 'exhausted' and capped['low_credits_blocked'] is True
    assert capped['min_usable_credits'] == 110.0

    # 单渠道设为 0 仅关闭该渠道水线，不影响其他渠道。
    db.set_setting('ui_prefs', {'min_usable_credits_by_channel': {'workbuddy': 0}})
    assert af.resolve_effective_min_usable_credits(db, 'workbuddy', A1, 'cn-011') == 0.0
    assert af.resolve_effective_min_usable_credits(db, 'workbuddy_intl', A1, 'intl-003') == 10.0
    assert af.resolve_effective_min_usable_credits(db, 'qoder', A1) == 15.0
    assert af.resolve_effective_min_usable_credits(db, 'codex', A1) == 15.0
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card(A1, remain=1, expire_ts=now + 3600, site='China'),
    ], now=now)
    assert af.evaluate_account_quota(db, 'workbuddy', A1, 'cn-011', now=now)['status'] == 'available'


def test_format_min_usable_credits_summary(db):
    summary = af.format_min_usable_credits_summary(db)
    assert 'WB国际 10@0.03×' in summary
    assert 'WB国内 36@0.11×' in summary
    assert '按模型倍率缩放，总容量 20% 封顶' in summary
    assert 'Qoder 15' in summary and '其他 15 积分' in summary
    db.set_setting('ui_prefs', {'min_usable_credits_by_channel': {
        'workbuddy_intl': 0, 'qoder': 0,
    }})
    closed = af.format_min_usable_credits_summary(db)
    assert 'WB国际 已关闭' in closed and 'Qoder 已关闭' in closed
    assert 'WB国内 36@0.11×' in closed and '其他 15 积分' in closed


def test_preblock_locked_no_backup_and_qoder_external_engine(db, monkeypatch):
    now = time.time()
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
    # 锁定账号且同渠道无其他充足备用号：准确标记全渠道耗尽。
    set_accounts(db, 'codex', [{'id': A1, 'name': 'A'}, {'id': A2, 'name': 'B'}], A1)
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(A1, remain=10, expire_ts=now + 3600),
        credit_card(A2, remain=5, expire_ts=now + 7200),
    ])
    blocked = asyncio.run(af.check_pre_turn_min_credits_block(
        db, 'codex', A1, 'gpt-5', account_locked=True,
    ))
    assert blocked['blocked'] is True and blocked['all_accounts_exhausted'] is True
    assert blocked['message'].startswith('【渠道额度已耗尽】')
    assert '剩余积分 10' in blocked['message'] and '15' in blocked['message']

    # Qoder 外部引擎（含 ext: 前缀）低积分快照同样发前停机。
    for engine in ('qoder', 'ext:qoder'):
        af.record_credit_quota_snapshots(db, engine, [
            credit_card(A1, remain=5, expire_ts=now + 3600),
        ])
        result = asyncio.run(af.check_pre_turn_min_credits_block(
            db, engine, A1, 'qwen3-coder',
        ))
        assert result['blocked'] is True
        assert result['all_accounts_exhausted'] is True
        assert result['min_usable_credits'] == 15.0
        assert result['message'].startswith('【渠道额度已耗尽】')


def test_http_ui_prefs_min_usable_credits_by_channel_roundtrip(db):
    assert hr._sanitize_ui_prefs({'min_usable_credits_by_channel': None})[
        'min_usable_credits_by_channel'] is None
    cleaned = hr._sanitize_ui_prefs({'min_usable_credits_by_channel': {
        'workbuddy_intl': ' 12.345 ', 'workbuddy': 0, 'qoder': None,
        'other': True, 'bad': 5,
    }})
    assert cleaned['min_usable_credits_by_channel'] == {
        'workbuddy_intl': 12.35, 'workbuddy': 0.0, 'qoder': None,
    }
    assert 'min_usable_credits_by_channel' not in hr._sanitize_ui_prefs({
        'min_usable_credits_by_channel': {'bad': 5, 'other': 'abc'},
    })

    with build_client(db) as client:
        resp = client.post('/api/ui-prefs', json={'min_usable_credits_by_channel': {
            'workbuddy_intl': 20, 'workbuddy': '50.556', 'other': 5000,
        }})
        assert resp.status_code == 200
        saved = resp.json()['ui_prefs']['min_usable_credits_by_channel']
        assert saved == {'workbuddy_intl': 20.0, 'workbuddy': 50.56, 'other': 1000.0}
        assert af.get_min_usable_credits_map(db) == {
            'workbuddy_intl': 20.0, 'workbuddy': 50.56, 'qoder': 15.0, 'other': 1000.0,
        }
        # 增量更新：None 删除单渠道覆盖，其他渠道保留；非法值与布尔不覆盖。
        resp = client.post('/api/ui-prefs', json={'min_usable_credits_by_channel': {
            'workbuddy': None, 'qoder': '18.5', 'workbuddy_intl': True,
        }})
        saved = resp.json()['ui_prefs']['min_usable_credits_by_channel']
        assert saved == {'workbuddy_intl': 20.0, 'qoder': 18.5, 'other': 1000.0}
        assert af.get_min_usable_credits_map(db)['workbuddy'] == 36.0
        # 整值 null 重置恢复默认四渠道基准。
        resp = client.post('/api/ui-prefs', json={'min_usable_credits_by_channel': None})
        assert resp.status_code == 200
        assert resp.json()['ui_prefs'].get('min_usable_credits_by_channel') is None
        assert af.get_min_usable_credits_map(db) == dict(af.DEFAULT_MIN_USABLE_CREDITS_BY_CHANNEL)
        assert db.get_setting('ui_prefs').get('min_usable_credits_by_channel') is None
