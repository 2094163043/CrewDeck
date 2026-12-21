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

    # 双站积分/额度耗尽写入独立 credits 桶，覆盖全部付费模型但不占用整号 all 桶。
    af.mark_account_exhausted(
        db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash',
        reason='Insufficient credits. Please upgrade to Pro to continue.', now=BASE_TS,
    )
    all_hit = af.get_account_cooldown(db, 'workbuddy_intl', A2, 'glm-5.3-flash', now=BASE_TS + 1)
    assert all_hit and all_hit['bucket'] == '__credits__'
    af.mark_account_exhausted(
        db, 'workbuddy', A1, 'glm-5.3-flash',
        reason='积分已用尽', now=BASE_TS,
    )
    china_all = af.get_account_cooldown(db, 'workbuddy', A1, 'deepseek-v4.1-flash', now=BASE_TS + 1)
    assert china_all and china_all['bucket'] == '__credits__'

    # 单模型频控仍按完整模型名分桶，不影响其他模型。
    af.clear_account_cooldown(db, 'workbuddy', A1)
    af.mark_account_exhausted(
        db, 'workbuddy', A1, 'glm-5.3-flash',
        reason='429 您的使用量已超出频率限制', now=BASE_TS,
    )
    assert af.get_account_cooldown(db, 'workbuddy', A1, 'glm-5.3-flash', now=BASE_TS + 1)
    assert af.get_account_cooldown(db, 'workbuddy', A1, 'deepseek-v4.1-flash', now=BASE_TS + 1) is None


def test_workbuddy_intl_single_model_429_does_not_block_paid_model(db, monkeypatch):
    """国际站单模型 429 按模型独立冷却不连坐付费模型，并兼容历史误记入 all 桶的旧记录。"""
    monkeypatch.setattr(
        ea, 'accounts',
        lambda _db, eng: {'active': A2, 'items': [{'id': A2, 'name': '国际站账号', 'site': 'International'}]}
        if eng == 'workbuddy_intl' else {'active': '', 'items': []},
    )
    monkeypatch.setattr(
        usage_core, 'inspect_workbuddy_local_auth',
        lambda home: dict(logged_in=True, site='International') if home.name == A2 else dict(logged_in=False, site=''),
    )
    monkeypatch.setattr(
        workbuddy_models, 'catalog',
        lambda home, binary: [dict(id='deepseek-v4.1-flash'), dict(id='deepseek-v4.1-flash-sg')],
    )
    monkeypatch.setattr(af, 'is_account_ready', lambda _db, _eng, aid: aid == A2)
    monkeypatch.setattr(af, '_workbuddy_native_site', lambda _db, aid: 'International' if aid == A2 else '')

    # 1. 新写入的国际站单模型 429：只冷却原模型且解析上游重置时间，不连坐付费模型。
    rate_reason = (
        "429 usage exceeds frequency limit, but don't worry, your usage will reset at "
        "2026-12-22 11:17:20 UTC+8, alternatively, you can switch to the other models to continue using it."
    )
    now_ts = 1797826000.0  # 2026-12-21 12:06:40 UTC+8
    entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash', reason=rate_reason, now=now_ts,
    )
    assert entry['bucket'] == 'deepseek-v4.1-flash'
    assert entry['until'] > now_ts + 3600
    assert af.get_account_cooldown(db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash', now=now_ts + 1) is not None
    assert af.get_account_cooldown(db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash-sg', now=now_ts + 1) is None
    eligible_paid = af.list_eligible_accounts(
        db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash-sg', now=now_ts + 1,
    )
    assert [row['account_id'] for row in eligible_paid] == [A2]
    eligible_free = af.list_eligible_accounts(
        db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash', now=now_ts + 1,
    )
    assert eligible_free == []

    # 2. 兼容历史数据库里已写入的旧版 all 桶单模型频控记录：仅阻断原触发模型，不连坐付费模型。
    af.clear_account_cooldown(db, 'workbuddy_intl', A2)
    db.set_setting(af.EXHAUSTED_SETTING_KEY, {
        f'workbuddy_intl:{A2}:all': {
            'engine': 'workbuddy_intl',
            'account_id': A2,
            'model': 'deepseek-v4.1-flash',
            'bucket': 'all',
            'until': now_ts + 36000,
            'marked_at': now_ts,
            'reason': rate_reason,
            'kind': 'exhausted',
        },
    })
    assert af.get_account_cooldown(db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash', now=now_ts + 1) is not None
    assert af.get_account_cooldown(db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash-sg', now=now_ts + 1) is None
    # 读取路径已主动归位：历史 all 桶单模型 429 迁移到专属模型桶并删除原 :all 键。
    persisted = db.get_setting(af.EXHAUSTED_SETTING_KEY) or {}
    assert f'workbuddy_intl:{A2}:all' not in persisted
    migrated = persisted.get(f'workbuddy_intl:{A2}:deepseek-v4.1-flash')
    assert migrated and migrated['bucket'] == 'deepseek-v4.1-flash'
    assert migrated['scope'] == 'model'

    # 3. 真正积分/余额耗尽写入独立 credits 桶，对付费模型同样生效且不占用 all 桶。
    af.mark_account_exhausted(
        db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash',
        reason='Insufficient credits. Please upgrade to Pro to continue.', now=now_ts + 10,
    )
    paid_hit = af.get_account_cooldown(db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash-sg', now=now_ts + 11)
    assert paid_hit and paid_hit['bucket'] == '__credits__'


def _seed_all_bucket(db, engine, account, model, reason, *, scope=None):
    entry = {
        'engine': engine,
        'account_id': account,
        'model': model,
        'bucket': 'all',
        'until': BASE_TS + 36000,
        'marked_at': BASE_TS,
        'reason': reason,
        'kind': 'rate_limit',
    }
    if scope is not None:
        entry['scope'] = scope
    db.set_setting(af.EXHAUSTED_SETTING_KEY, {f'{engine}:{account}:all': entry})


def test_multimodel_engines_generic_all_bucket_isolation_and_escalation(db):
    """非 WorkBuddy 多模型引擎同样按策略隔离单模型误记 all 桶，并保留账户级升格。"""
    cases = [
        ('droid', 'claude-opus-4-6', 'gpt-5.4'),
        ('codex', 'gpt-5.4', 'o3'),
        ('pi', 'provider/model-a', 'provider/model-b'),
        ('claude', 'claude-opus-4-6', 'claude-sonnet-4-6'),
        ('agy', 'gemini-4-neon', 'claude-sonnet-4-6'),
    ]
    now = BASE_TS
    for engine, model_a, model_b in cases:
        policy = af.get_engine_cooldown_policy(engine)
        assert policy['bucket_mode'] != 'account'
        assert policy.get('account_wide_error_re') is not None
        assert af.model_bucket(engine, model_a) != af.model_bucket(engine, model_b)

        # 1. 历史误落入 all 桶的单模型频控：仅影响原模型/同模型桶，不连坐其他模型。
        _seed_all_bucket(db, engine, A3, model_a, 'HTTP 429 usage exceeds frequency limit')
        assert af.get_account_cooldown(db, engine, A3, model_a, now=now + 1) is not None
        assert af.get_account_cooldown(db, engine, A3, model_b, now=now + 1) is None

        # 2. 账户级余额/套餐耗尽：all 桶覆盖该账号全部模型。
        _seed_all_bucket(
            db, engine, A3, model_a, 'Insufficient credits. Please upgrade to Pro to continue.',
        )
        assert af.get_account_cooldown(db, engine, A3, model_a, now=now + 1) is not None
        assert af.get_account_cooldown(db, engine, A3, model_b, now=now + 1) is not None

        # 3. 显式 scope=='account' 的 all 桶同样覆盖全账号。
        _seed_all_bucket(db, engine, A3, model_a, 'HTTP 429 rate limit', scope='account')
        assert af.get_account_cooldown(db, engine, A3, model_a, now=now + 1) is not None
        assert af.get_account_cooldown(db, engine, A3, model_b, now=now + 1) is not None

        # 4. 新写入路径：普通 429 按模型分桶；账户级耗尽才升格为 all 桶。
        af.clear_account_cooldown(db, engine, A4)
        entry = af.mark_account_exhausted(
            db, engine, A4, model_a, reason='HTTP 429 rate limit', now=now,
        )
        assert entry['bucket'] == af.model_bucket(engine, model_a)
        assert af.get_account_cooldown(db, engine, A4, model_b, now=now + 1) is None

        af.clear_account_cooldown(db, engine, A4)
        entry = af.mark_account_exhausted(
            db, engine, A4, model_a,
            reason='Insufficient credits. Please upgrade to Pro to continue.', now=now,
        )
        assert entry['bucket'] == 'all'
        assert af.get_account_cooldown(db, engine, A4, model_b, now=now + 1) is not None


def test_claude_haiku_all_bucket_single_model_429_isolated(db):
    """Claude 落入 all 桶的普通模型（haiku）单模型 429 不连坐 opus/sonnet，账户级耗尽仍覆盖全账号。"""
    assert af.model_bucket('claude', 'claude-haiku-4-5') == 'all'
    entry = af.mark_account_exhausted(
        db, 'claude', A1, 'claude-haiku-4-5', reason='HTTP 429 rate limit', now=BASE_TS,
    )
    assert entry['bucket'] == 'all'
    assert entry['scope'] == 'model'
    assert af.get_account_cooldown(db, 'claude', A1, 'claude-haiku-4-5', now=BASE_TS + 1) is not None
    assert af.get_account_cooldown(db, 'claude', A1, 'claude-opus-4-6', now=BASE_TS + 1) is None
    assert af.get_account_cooldown(db, 'claude', A1, 'claude-sonnet-4-6', now=BASE_TS + 1) is None

    af.clear_account_cooldown(db, 'claude', A1)
    entry = af.mark_account_exhausted(
        db, 'claude', A1, 'claude-haiku-4-5',
        reason='Insufficient credits. Please upgrade to Pro to continue.', now=BASE_TS,
    )
    assert entry['bucket'] == 'all'
    assert entry['scope'] == 'account'
    for model in ('claude-haiku-4-5', 'claude-opus-4-6', 'claude-sonnet-4-6'):
        assert af.get_account_cooldown(db, 'claude', A1, model, now=BASE_TS + 1) is not None


def test_agy_ungrouped_model_all_bucket_single_model_429_isolated(db):
    """AGY 未命中双组的模型（qwen-max）落入 all 桶，单模型 429 不连坐 gemini/claude，账户级耗尽仍覆盖全账号。"""
    assert af.model_bucket('agy', 'qwen-max') == 'all'
    entry = af.mark_account_exhausted(
        db, 'agy', A2, 'qwen-max', reason='HTTP 429 rate limit', now=BASE_TS,
    )
    assert entry['bucket'] == 'all'
    assert entry['scope'] == 'model'
    assert af.get_account_cooldown(db, 'agy', A2, 'qwen-max', now=BASE_TS + 1) is not None
    assert af.get_account_cooldown(db, 'agy', A2, 'gemini-4-neon', now=BASE_TS + 1) is None
    assert af.get_account_cooldown(db, 'agy', A2, 'claude-sonnet-4-6', now=BASE_TS + 1) is None

    af.clear_account_cooldown(db, 'agy', A2)
    entry = af.mark_account_exhausted(
        db, 'agy', A2, 'qwen-max', reason='套餐已用尽，请升级套餐', now=BASE_TS,
    )
    assert entry['bucket'] == 'all'
    assert entry['scope'] == 'account'
    for model in ('qwen-max', 'gemini-4-neon', 'claude-sonnet-4-6'):
        assert af.get_account_cooldown(db, 'agy', A2, model, now=BASE_TS + 1) is not None


def test_multimodel_engines_parse_upstream_reset_without_workbuddy_special_case(db):
    """非 WorkBuddy 多模型引擎的非瞬时频控同样解析上游重置时间且不连坐其他模型。"""
    now_ts = 1797826000.0
    reason = (
        "429 usage exceeds frequency limit, but don't worry, your usage will reset at "
        "2026-12-22 11:17:20 UTC+8, alternatively, you can switch to the other models to continue using it."
    )
    cases = [
        ('droid', 'gpt-5.4', 'o3'),
        ('codex', 'gpt-5.4', 'o3'),
        ('claude', 'claude-sonnet-4-6', 'claude-opus-4-6'),
        ('agy', 'gemini-4-neon', 'claude-sonnet-4-6'),
        ('pi', 'provider/model-a', 'provider/model-b'),
    ]
    for engine, model, other in cases:
        af.clear_account_cooldown(db, engine, A1)
        entry = af.mark_account_exhausted(db, engine, A1, model, reason=reason, now=now_ts)
        assert entry['bucket'] == af.model_bucket(engine, model)
        assert entry['until'] > now_ts + 3600
        assert af.get_account_cooldown(db, engine, A1, model, now=now_ts + 1) is not None
        assert af.get_account_cooldown(db, engine, A1, other, now=now_ts + 1) is None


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


def test_workbuddy_credits_bucket_isolated_from_all_and_model_buckets(db, monkeypatch):
    """WorkBuddy 积分耗尽写入 __credits__ 桶，不覆盖 all 桶与模型桶，且付费阻断/限免放行/不透明为 429。"""
    now = BASE_TS
    # 账号 A1：预先存在整号 all 桶与模型桶 429，再写入积分耗尽，三者必须互不覆盖。
    db.set_setting(af.EXHAUSTED_SETTING_KEY, {
        f'workbuddy_intl:{A1}:all': {
            'engine': 'workbuddy_intl', 'account_id': A1, 'model': '',
            'bucket': 'all', 'scope': 'account',
            'until': now + 7200, 'marked_at': now,
            'reason': 'HTTP 429 rate limit', 'kind': 'exhausted',
        },
        f'workbuddy_intl:{A1}:glm-5.3-flash': {
            'engine': 'workbuddy_intl', 'account_id': A1, 'model': 'glm-5.3-flash',
            'bucket': 'glm-5.3-flash', 'scope': 'model',
            'until': now + 6000, 'marked_at': now,
            'reason': 'HTTP 429 rate limit', 'kind': 'exhausted',
        },
    })
    credits_entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash',
        reason='积分已用尽', reset_at=now + 1800, now=now + 10,
    )
    assert credits_entry['bucket'] == '__credits__'
    assert credits_entry['scope'] == 'credits'
    persisted = db.get_setting(af.EXHAUSTED_SETTING_KEY) or {}
    assert persisted[f'workbuddy_intl:{A1}:all']['until'] == pytest.approx(now + 7200)
    assert persisted[f'workbuddy_intl:{A1}:all']['bucket'] == 'all'
    assert persisted[f'workbuddy_intl:{A1}:glm-5.3-flash']['until'] == pytest.approx(now + 6000)
    assert persisted[f'workbuddy_intl:{A1}:__credits__']['bucket'] == '__credits__'
    assert persisted[f'workbuddy_intl:{A1}:__credits__']['scope'] == 'credits'

    # 账号 A2：模型桶 429 与积分耗尽共存，付费模型命中积分阻断、0x 限免模型放行、列表不透明。
    model_entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A2, 'model-x',
        reason='HTTP 429 rate limit', reset_at=now + 5000, now=now,
    )
    assert model_entry['bucket'] == 'model-x'
    credits_only = af.mark_account_exhausted(
        db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash',
        reason='积分已用尽', reset_at=now + 1000, now=now + 10,
    )
    assert credits_only['bucket'] == '__credits__'
    persisted_a2 = db.get_setting(af.EXHAUSTED_SETTING_KEY) or {}
    assert persisted_a2[f'workbuddy_intl:{A2}:model-x']['until'] == pytest.approx(now + 5000)
    assert persisted_a2[f'workbuddy_intl:{A2}:__credits__']['until'] == pytest.approx(now + 1000)
    monkeypatch.setattr(
        af, 'is_zero_rate_model',
        lambda _db, _eng, _aid, model: model == 'free-model',
    )
    assert af.get_account_cooldown(db, 'workbuddy_intl', A2, 'paid-model', now=now + 11) is not None
    assert af.get_account_cooldown(db, 'workbuddy_intl', A2, 'free-model', now=now + 11) is None
    rows = af.list_active_cooldowns(db, engine='workbuddy_intl', account_id=A2)
    assert [row['bucket'] for row in rows] == ['model-x']
    assert all(row['scope'] != 'credits' for row in rows)


def test_mark_account_exhausted_monotonic_until_and_kind_protection(db, monkeypatch):
    """同桶 until 单调不缩短，长周期 exhausted 不被 45s rate_limit 或 300s 默认冷却冲掉。"""
    monkeypatch.setattr(ea, 'account_identity', lambda *_args: ('account', 'a' * 64))
    long_entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'model-a',
        reason='HTTP 429 quota exhausted', reset_at=BASE_TS + 3600, now=BASE_TS,
    )
    assert long_entry['kind'] == 'exhausted'
    assert long_entry['until'] == pytest.approx(BASE_TS + 3600)

    # 45 秒瞬时 rate_limit 不得缩短 until，也不得把 exhausted 降级为 rate_limit。
    short = af.mark_account_rate_limited(
        db, 'workbuddy_intl', A1, 'model-a', reason='HTTP 429 rate limit', now=BASE_TS + 10,
    )
    assert short['until'] == pytest.approx(BASE_TS + 3600)
    assert short['kind'] == 'exhausted'
    hit = af.get_account_cooldown(db, 'workbuddy_intl', A1, 'model-a', now=BASE_TS + 11)
    assert hit and hit['until'] == pytest.approx(BASE_TS + 3600) and hit['kind'] == 'exhausted'

    # 300 秒无重置时间默认冷却同样不得缩短已有长周期 exhausted。
    default_cd = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'model-a', reason='upstream busy', now=BASE_TS + 20,
    )
    assert default_cd['until'] == pytest.approx(BASE_TS + 3600)
    assert default_cd['kind'] == 'exhausted'

    # 身份指纹明确变化后允许写入新的短冷却。
    monkeypatch.setattr(ea, 'account_identity', lambda *_args: ('account', 'b' * 64))
    changed = af.mark_account_rate_limited(
        db, 'workbuddy_intl', A1, 'model-a', reason='HTTP 429 rate limit', now=BASE_TS + 30,
    )
    assert changed['kind'] == 'rate_limit'
    assert changed['until'] == pytest.approx(BASE_TS + 30 + 45.0)

    # 无 DB 的进程内表同样遵守单调不缩短保护。
    af._MEM_EXHAUSTED.clear()
    mem_long = af.mark_account_exhausted(
        None, 'workbuddy_intl', A2, 'model-b',
        reason='HTTP 429 quota exhausted', reset_at=BASE_TS + 3600, now=BASE_TS,
    )
    assert mem_long['until'] == pytest.approx(BASE_TS + 3600)
    mem_short = af.mark_account_rate_limited(
        None, 'workbuddy_intl', A2, 'model-b', reason='HTTP 429 rate limit', now=BASE_TS + 10,
    )
    assert mem_short['until'] == pytest.approx(BASE_TS + 3600)
    assert mem_short['kind'] == 'exhausted'


def test_reconcile_persists_legacy_all_bucket_migration(db):
    """reconcile 将存量 all 桶单模型 429 与 WorkBuddy 积分耗尽分别迁回专属桶并删除原 :all 键。"""
    now = BASE_TS
    db.set_setting(af.EXHAUSTED_SETTING_KEY, {
        f'workbuddy_intl:{A1}:all': {
            'engine': 'workbuddy_intl', 'account_id': A1,
            'model': 'deepseek-v4.1-flash', 'bucket': 'all',
            'until': now + 36000, 'marked_at': now,
            'reason': 'HTTP 429 usage exceeds frequency limit', 'kind': 'exhausted',
        },
        f'workbuddy:{A2}:all': {
            'engine': 'workbuddy', 'account_id': A2,
            'model': 'glm-5.3-flash', 'bucket': 'all',
            'until': now + 18000, 'marked_at': now,
            'reason': '积分已用尽', 'kind': 'exhausted',
        },
    })
    af.reconcile_account_cooldowns(db, active_only=True)
    persisted = db.get_setting(af.EXHAUSTED_SETTING_KEY) or {}
    assert f'workbuddy_intl:{A1}:all' not in persisted
    migrated = persisted[f'workbuddy_intl:{A1}:deepseek-v4.1-flash']
    assert migrated['bucket'] == 'deepseek-v4.1-flash'
    assert migrated['scope'] == 'model'
    assert f'workbuddy:{A2}:all' not in persisted
    credits = persisted[f'workbuddy:{A2}:__credits__']
    assert credits['bucket'] == '__credits__'
    assert credits['scope'] == 'credits'
    rows = af.list_active_cooldowns(db, engine='workbuddy', account_id=A1)
    assert len(rows) == 1 and rows[0]['bucket'] == 'deepseek-v4.1-flash'
    assert af.list_active_cooldowns(db, engine='workbuddy', account_id=A2) == []


def test_workbuddy_dual_alias_read_write_merge_and_dedupe(db, monkeypatch):
    """workbuddy 与 workbuddy_intl 双别名互相读写命中、同桶合并保留最大 until 且列表零重复。"""
    monkeypatch.setattr(af, '_workbuddy_native_site', lambda _db, _aid: 'China')
    first = af.mark_account_exhausted(
        db, 'workbuddy', A1, 'glm-5.3-flash',
        reason='HTTP 429 rate limit', reset_at=BASE_TS + 1000, now=BASE_TS,
    )
    assert first['engine'] == 'workbuddy'
    # 用另一别名读取应同样命中。
    via_intl = af.get_account_cooldown(
        db, 'workbuddy_intl', A1, 'glm-5.3-flash', now=BASE_TS + 1,
    )
    assert via_intl and via_intl['until'] == pytest.approx(BASE_TS + 1000)

    # 另一别名写入更短 until：合并保留更大 until，并保留调用方传入的 engine。
    second = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'glm-5.3-flash',
        reason='HTTP 429 rate limit', reset_at=BASE_TS + 500, now=BASE_TS + 10,
    )
    assert second['engine'] == 'workbuddy_intl'
    assert second['until'] == pytest.approx(BASE_TS + 1000)
    persisted = db.get_setting(af.EXHAUSTED_SETTING_KEY) or {}
    bucket_keys = [
        key for key, entry in persisted.items()
        if isinstance(entry, dict)
        and entry.get('account_id') == A1
        and entry.get('bucket') == 'glm-5.3-flash'
    ]
    assert len(bucket_keys) == 1
    assert af.get_account_cooldown(db, 'workbuddy', A1, 'glm-5.3-flash', now=BASE_TS + 11) is not None
    rows_workbuddy = af.list_active_cooldowns(db, engine='workbuddy', account_id=A1)
    rows_intl = af.list_active_cooldowns(db, engine='workbuddy_intl', account_id=A1)
    assert len(rows_workbuddy) == 1
    assert len(rows_intl) == 1
    assert rows_workbuddy[0]['bucket'] == 'glm-5.3-flash'
