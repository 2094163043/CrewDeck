"""自动切号模型分组冷却与原生模型目录可用性校验测试。"""
import time

import pytest

from modules import account_failover as af
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import usage_core
from modules import workbuddy_models
from modules.db import HubDatabase

A1 = '1' * 32
A2 = '2' * 32
A3 = '3' * 32
A4 = '4' * 32
BASE_TS = 1_800_000_000.0


@pytest.fixture(autouse=True)
def isolate(tmp_path, monkeypatch):
    """隔离账号目录、数据库与共享内存冷却状态。"""
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(af, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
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


def _window(label, used, **extra):
    return {'label': label, 'used_pct': used, 'reset_at': BASE_TS + 3600, **extra}


def test_claude_opus_and_sonnet_cooldown_and_window_isolation(db):
    # 模型分桶：Opus / Sonnet 各自独立，其他模型归入 all。
    assert af.model_bucket('claude', 'claude-opus-4-6') == 'opus'
    assert af.model_bucket('claude', 'Claude-Sonnet-4-6') == 'sonnet'
    assert af.model_bucket('claude', 'claude-haiku-4-5') == 'all'
    assert af.model_bucket('claude', '') == 'all'

    # Sonnet 冷却不得污染 Opus，反之亦然。
    af.mark_account_exhausted(
        db, 'claude', A1, 'claude-sonnet-4-6', reason='rate limit', now=BASE_TS,
    )
    assert af.get_account_cooldown(db, 'claude', A1, 'claude-sonnet-4-6', now=BASE_TS + 1)
    assert af.get_account_cooldown(db, 'claude', A1, 'claude-opus-4-6', now=BASE_TS + 1) is None
    af.mark_account_exhausted(
        db, 'claude', A1, 'claude-opus-4-6', reason='rate limit', now=BASE_TS + 2,
    )
    opus_hit = af.get_account_cooldown(db, 'claude', A1, 'claude-opus-4-6', now=BASE_TS + 3)
    sonnet_hit = af.get_account_cooldown(db, 'claude', A1, 'claude-sonnet-4-6', now=BASE_TS + 3)
    assert opus_hit and opus_hit['bucket'] == 'opus'
    assert sonnet_hit and sonnet_hit['bucket'] == 'sonnet'

    # 窗口筛选：Sonnet 专属窗口耗尽不得误伤 Opus，反之亦然。
    windows = [
        _window('5h', 10.0),
        _window('Opus 5h', 100.0),
        _window('Sonnet 5h', 20.0),
    ]
    assert [w['label'] for w in af.select_model_windows('claude', 'claude-opus-4-6', windows)] == [
        '5h', 'Opus 5h',
    ]
    assert [w['label'] for w in af.select_model_windows('claude', 'claude-sonnet-4-6', windows)] == [
        '5h', 'Sonnet 5h',
    ]
    assert [w['label'] for w in af.select_model_windows('claude', 'claude-haiku-4-5', windows)] == [
        '5h',
    ]

    opus_verdict = af._evaluate_windows(windows, 'claude', 'claude-opus-4-6', BASE_TS)
    assert opus_verdict and opus_verdict['status'] == 'exhausted'
    sonnet_verdict = af._evaluate_windows(windows, 'claude', 'claude-sonnet-4-6', BASE_TS)
    assert sonnet_verdict and sonnet_verdict['status'] == 'available'
    assert sonnet_verdict['score'] == 80.0
    other_verdict = af._evaluate_windows(windows, 'claude', 'claude-haiku-4-5', BASE_TS)
    assert other_verdict and other_verdict['status'] == 'available'
    assert other_verdict['score'] == 90.0

    # 反过来：Sonnet 专属窗口耗尽时 Opus 仍可用。
    sonnet_windows = [
        _window('5h', 10.0),
        _window('Opus 5h', 20.0),
        _window('Sonnet 5h', 100.0),
    ]
    opus_verdict = af._evaluate_windows(sonnet_windows, 'claude', 'claude-opus-4-6', BASE_TS)
    assert opus_verdict and opus_verdict['status'] == 'available'
    assert opus_verdict['score'] == 80.0
    sonnet_verdict = af._evaluate_windows(sonnet_windows, 'claude', 'claude-sonnet-4-6', BASE_TS)
    assert sonnet_verdict and sonnet_verdict['status'] == 'exhausted'


def test_evaluate_account_quota_recovers_from_local_snapshot_without_card(db):
    af.mark_account_exhausted(
        db, 'claude', A2, 'claude-opus-4-6', reason='quota exceeded', now=BASE_TS,
    )
    # 冷却期内没有更晚观测时应保持 exhausted。
    before = af.evaluate_account_quota(
        db, 'claude', A2, 'claude-opus-4-6', now=BASE_TS + 5,
    )
    assert before['status'] == 'exhausted'

    # 仅落本地积分快照（不传 card 参数），观测时间晚于冷却标记即允许恢复。
    af.record_credit_quota_snapshot(
        db, 'claude', A2,
        {'display_mode': 'credits', 'credits_remaining': 80, 'credits_capacity': 100},
        now=BASE_TS + 10,
    )
    after = af.evaluate_account_quota(
        db, 'claude', A2, 'claude-opus-4-6', now=BASE_TS + 20,
    )
    assert after['status'] == 'available'
    assert after['billing_mode'] == 'credits'
    assert after['observed_at'] == pytest.approx(BASE_TS + 10)


def test_agy_candidate_scoped_model_catalog_and_fail_open(db, monkeypatch):
    # 多槽位各自读取自身 scoped 目录，不串用 active 账号目录。
    db.set_setting(
        ea.INDEX,
        {'agy': {'active': A1, 'items': [{'id': A1, 'name': '主号'}, {'id': A2, 'name': '备用'}]}},
    )
    db.set_setting(ea.scoped('agy_last_discovered_models', A1), ['gemini-4-neon'])
    db.set_setting(
        ea.scoped('agy_last_discovered_models', A2),
        [{'id': 'claude-sonnet-4-6'}, {'id': 'MODEL_PLACEHOLDER_M26'}],
    )
    assert af.account_supports_model(db, 'agy', A1, 'gemini-4-neon') is True
    assert af.account_supports_model(db, 'agy', A1, 'claude-sonnet-4-6') is False
    assert af.account_supports_model(db, 'agy', A2, 'claude-sonnet-4-6') is True
    assert af.account_supports_model(db, 'agy', A2, 'gemini-4-neon') is False
    # 占位符被过滤：目录只剩占位符时按空目录 fail-open。
    db.set_setting(ea.scoped('agy_last_discovered_models', A3), ['MODEL_PLACEHOLDER_M26'])
    assert af.account_supports_model(db, 'agy', A3, 'any-model') is True

    # 候选账号 scoped 缺失时回退全局缓存。
    db.set_setting('agy_last_discovered_models', ['gemini-4-neon'])
    assert af.account_supports_model(db, 'agy', A4, 'gemini-4-neon') is True
    assert af.account_supports_model(db, 'agy', A4, 'claude-sonnet-4-6') is False

    # 带时间戳且明显过期的缓存视为不可用，严格 fail-open。
    now = time.time()
    db.set_setting(
        ea.scoped('agy_last_discovered_models', A3),
        {'models': ['gemini-4-neon'], 'updated_at': now - 30 * 86400.0},
    )
    db.set_setting('agy_last_discovered_models', None)
    assert af.account_supports_model(db, 'agy', A3, 'claude-sonnet-4-6') is True

    # 空目录、缺失、异常与 default 别名均 fail-open。
    db.set_setting(ea.scoped('agy_last_discovered_models', A3), [])
    assert af.account_supports_model(db, 'agy', A3, 'claude-sonnet-4-6') is True
    db.set_setting(ea.scoped('agy_last_discovered_models', A3), ['gemini-4-neon'])
    assert af.account_supports_model(db, 'agy', A3, 'default') is True
    assert af.account_supports_model(db, 'agy', A3, 'default-model') is True
    monkeypatch.setattr(af, '_native_account_models', lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError('boom')))
    assert af.account_supports_model(db, 'agy', A3, 'claude-sonnet-4-6') is True


def test_native_engine_model_catalog_filtering_and_fail_open(db):
    # Codex：候选账号 scoped 目录，支持对象数组与规范化大小写/前缀匹配。
    db.set_setting(
        ea.scoped('codex_last_discovered_models', A1),
        [{'id': 'openai/GPT-5.4'}, {'id': 'gpt-4o'}],
    )
    assert af.account_supports_model(db, 'codex', A1, 'gpt-5.4') is True
    assert af.account_supports_model(db, 'codex', A1, 'gpt-4o') is True
    assert af.account_supports_model(db, 'codex', A1, 'claude-sonnet-4-6') is False
    # 目录缺失时 fail-open。
    assert af.account_supports_model(db, 'codex', A2, 'claude-sonnet-4-6') is True
    # 空目录同样 fail-open。
    db.set_setting(ea.scoped('codex_last_discovered_models', A3), [])
    assert af.account_supports_model(db, 'codex', A3, 'claude-sonnet-4-6') is True

    # Droid：读取全局目录。
    db.set_setting('droid_last_discovered_models', ['claude-opus-4-6'])
    assert af.account_supports_model(db, 'droid', A1, 'claude-opus-4-6') is True
    assert af.account_supports_model(db, 'droid', A1, 'gpt-5.4') is False
    assert af.account_supports_model(db, 'droid', A1, 'default') is True
    assert af.account_supports_model(db, 'droid', A1, 'default-model') is True

    # Pi / OpenClaw：候选账号 scoped 目录。
    db.set_setting(ea.scoped('pi_last_discovered_models', A1), ['step-5'])
    assert af.account_supports_model(db, 'pi', A1, 'step-5') is True
    assert af.account_supports_model(db, 'pi', A1, 'other-model') is False
    assert af.account_supports_model(db, 'pi', A2, 'other-model') is True

    db.set_setting(ea.scoped('openclaw_last_discovered_models', A1), ['openclaw-v1'])
    assert af.account_supports_model(db, 'openclaw', A1, 'openclaw-v1') is True
    assert af.account_supports_model(db, 'openclaw', A1, 'other-model') is False
    assert af.account_supports_model(db, 'openclaw', A2, 'other-model') is True

    # 其他引擎无原生目录校验，保持放行。
    assert af.account_supports_model(db, 'kimi', A1, 'any-model') is True


def test_workbuddy_site_isolation_and_credits_all_bucket(db, monkeypatch):
    db.set_setting(
        ea.INDEX,
        {'workbuddy': {'active': A1, 'items': [
            {'id': A1, 'name': '中国站'}, {'id': A2, 'name': '国际站'},
        ]}},
    )
    sites = {A1: 'China', A2: 'International'}
    catalogs = {A1: ['glm-5.3-flash'], A2: ['deepseek-v4.1-flash']}
    monkeypatch.setattr(
        usage_core, 'inspect_workbuddy_local_auth',
        # 双站归一化还会探测 default/别名槽位：仅测试桩中显式登记的两个账号有登录态。
        lambda home: (dict(logged_in=True, site=sites[home.name]) if home.name in sites
                      else dict(logged_in=False, site='')),
    )
    monkeypatch.setattr(
        workbuddy_models, 'catalog',
        lambda home, binary: [dict(id=model) for model in catalogs[home.name]],
    )
    assert af.account_supports_model(db, 'workbuddy', A1, 'glm-5.3-flash') is True
    assert af.account_supports_model(db, 'workbuddy', A1, 'deepseek-v4.1-flash') is False
    assert af.account_supports_model(db, 'workbuddy', A2, 'deepseek-v4.1-flash') is True
    assert af.account_supports_model(db, 'workbuddy', A2, 'glm-5.3-flash') is False
    assert af.account_supports_model(db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash') is True
    assert af.account_supports_model(db, 'workbuddy_intl', A2, 'glm-5.3-flash') is False
    assert af.account_supports_model(db, 'workbuddy', A1, 'default') is True
    assert af.account_supports_model(db, 'workbuddy', A1, '') is True

    # 双站积分/额度耗尽仍强制 all 桶，覆盖全部模型。
    af.mark_account_exhausted(
        db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash',
        reason='Insufficient credits. Please upgrade to Pro to continue.', now=BASE_TS,
    )
    all_hit = af.get_account_cooldown(db, 'workbuddy_intl', A2, 'glm-5.3-flash', now=BASE_TS + 1)
    assert all_hit and all_hit['bucket'] == 'all'
    af.mark_account_exhausted(
        db, 'workbuddy', A1, 'glm-5.3-flash',
        reason='积分已用尽', now=BASE_TS,
    )
    china_all = af.get_account_cooldown(db, 'workbuddy', A1, 'deepseek-v4.1-flash', now=BASE_TS + 1)
    assert china_all and china_all['bucket'] == 'all'

    # 单模型频控仍按完整模型名分桶，不影响其他模型。
    af.clear_account_cooldown(db, 'workbuddy', A1)
    af.mark_account_exhausted(
        db, 'workbuddy', A1, 'glm-5.3-flash',
        reason='429 您的使用量已超出频率限制', now=BASE_TS,
    )
    assert af.get_account_cooldown(db, 'workbuddy', A1, 'glm-5.3-flash', now=BASE_TS + 1)
    assert af.get_account_cooldown(db, 'workbuddy', A1, 'deepseek-v4.1-flash', now=BASE_TS + 1) is None


def test_generic_catalog_billing_policy_is_explicit_and_fail_closed(db):
    catalog = {'models': {'codex': {
        'free-mode': {'billing_mode': 'free'},
        'zero-mode': {'billing_mode': 'zero_rate'},
        'zero-flag': {'zero_rate': True},
        'free-rate': {'multiplier': 0},
        'paid': {'multiplier': 1.5},
        'unknown': {'context_window': 1000},
    }}}
    expected = {
        'free-mode': True,
        'zero-mode': True,
        'zero-flag': True,
        'free-rate': True,
        'paid': False,
        'unknown': False,
        'missing': False,
    }
    for model, is_free in expected.items():
        policy = af.get_model_billing_policy('codex', model, catalog=catalog)
        assert policy['zero_rate'] is is_free
        assert af.is_catalog_zero_rate_model('codex', model, catalog) is is_free
        assert af.is_zero_rate_model(db, 'codex', A1, model, catalog=catalog) is is_free

    # 空模型、空目录与用户可编辑的发现列表都不能把模型标成免费。
    assert af.get_model_billing_policy('codex', '', catalog=catalog)['zero_rate'] is False
    assert af.is_catalog_zero_rate_model('codex', 'free-mode', {}) is False
    db.set_setting(ea.scoped('codex_last_discovered_models', A1), [
        {'id': 'user-free', 'billing_mode': 'free'},
    ])
    assert af.is_zero_rate_model(db, 'codex', A1, 'user-free') is False


def test_registered_catalog_source_and_workbuddy_default_billing(db, monkeypatch):
    monkeypatch.setitem(
        af.MODEL_BILLING_CATALOG_SOURCES,
        'codex',
        lambda **_kwargs: [
            {'id': 'catalog-free', 'billing_mode': 'free'},
            {'id': 'catalog-paid', 'credits': 'x2'},
        ],
    )
    assert af.is_zero_rate_model(db, 'codex', A1, 'catalog-free') is True
    assert af.is_zero_rate_model(db, 'codex', A1, 'catalog-paid') is False
    assert af.get_model_billing_policy('codex', 'catalog-free', db=db, account_id=A1)[
        'source'
    ] == 'registry:codex'

    monkeypatch.setattr(af, '_workbuddy_native_site', lambda *_args: 'China')
    rates = {'native-free': 0.0, 'native-paid': 0.25}
    monkeypatch.setattr(
        workbuddy_models, 'model_rate',
        lambda _home, _binary, model, **_kwargs: rates.get(model),
    )
    assert af.is_zero_rate_model(db, 'workbuddy', A1, 'native-free') is True
    assert af.is_zero_rate_model(db, 'workbuddy', A1, 'native-paid') is False
    policy = af.get_model_billing_policy('workbuddy', 'native-free', db=db, account_id=A1)
    assert policy['billing_mode'] == 'free' and policy['source'] == 'workbuddy-native'


def test_cli_switch_reuses_generic_catalog_billing_policy(db, monkeypatch):
    from modules import cli_powertools

    account_ids = [
        ea.change(db, 'codex', name=name)['items'][-1]['id']
        for name in ('当前号', '高分号', '早到期号')
    ]

    def quota_verdict(_db, _engine, account, _model):
        if account == account_ids[1]:
            return {'status': 'available', 'score': 90.0, 'billing_mode': 'credits',
                    'nearest_expire_at': BASE_TS + 10 * 86400}
        return {'status': 'available', 'score': 80.0, 'billing_mode': 'credits',
                'nearest_expire_at': BASE_TS + 3600}

    monkeypatch.setattr(af, 'evaluate_account_quota', quota_verdict)
    monkeypatch.setitem(
        af.MODEL_BILLING_CATALOG_SOURCES,
        'codex',
        lambda **_kwargs: [{'id': 'generic-free', 'billing_mode': 'zero_rate'}],
    )
    result = cli_powertools.switch_next_available_account(db, 'codex', model='generic-free')
    assert result['ok'] is True and result['switched'] is True
    # 通用免费模型跳过到期积分排序，按正常分数选择高分号。
    assert result['active_account'] == account_ids[1]
