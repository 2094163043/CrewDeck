"""账号额度自动切换核心逻辑测试：全部使用临时目录、临时库与假探测器。"""
import asyncio
import datetime as dt
import json
import time

import pytest
from fastapi.testclient import TestClient

from modules import account_failover as af
from modules import cli_powertools
from modules import custom_providers as cp
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes as hr
from modules import workbuddy_models
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app

A5 = '1' * 32
B20 = '2' * 32
A1 = '3' * 32
A2 = '4' * 32
A3 = '5' * 32
A4 = '6' * 32
ACC_A = 'a' * 32
ACC_B = 'b' * 32
ACC_C = 'c' * 32


@pytest.fixture(autouse=True)
def isolate(tmp_path, monkeypatch):
    """隔离账号目录和内存冷却表，测试前后都清空共享状态。"""
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(af, 'HOME_DIR', home)
    monkeypatch.setattr(cli_powertools, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    # 验收进程可能继承线上 HUB_ACCESS_MODE=password，测试客户端统一按私网免登模式运行。
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')
    af._MEM_EXHAUSTED.clear()
    # 积分快照按库路径隔离，但跨测试仍可能残留同名临时库，前后都清空。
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


def build_app(db):
    router = LocalExitProxyRouter()
    return build_api_app(db, router, ThreadRunManager(db, router))


def build_client(db):
    # 测试客户端模拟 Tailscale 内网来源，绕过仅限内网的访问守卫。
    return TestClient(build_app(db), headers={'X-Real-IP': '100.127.255.255'},
                      client=('127.0.0.1', 50001))


def test_quota_error_and_soft_429_and_reset_parsing():
    for text in ('HTTP 429 Too Many Requests', 'RESOURCE_EXHAUSTED', 'quota reached',
                 'usage_limit_reached', 'insufficient_quota', '积分不足', '超出频率限制'):
        assert af.is_quota_exhausted_error(text) is True
    assert af.is_quota_exhausted_error('', provider_budget_stopped=True) is True
    # 纯鉴权失败不是额度耗尽。
    assert af.is_quota_exhausted_error('401 Unauthorized') is False
    assert af.is_quota_exhausted_error('not logged in') is False
    # 长正文里的普通 429 讨论不参与匹配。
    assert af.is_quota_exhausted_error('', '正文' * 301 + ' HTTP 429') is False

    real = ('429 您的使用量已超出频率限制，将在 2026-12-08 12:10:03 UTC+8 重置，'
            '您也可以切换其他模型继续使用。 (abc/def)')
    assert af.is_soft_quota_exhausted_content(real) is True
    assert af.is_soft_quota_exhausted_content('刚才我们讨论了 HTTP 429 的处理方案') is False
    code = '处理 429 的示例：\n```python\nif status == 429:\n    sleep(1)\n```'
    assert af.is_soft_quota_exhausted_content(code) is False

    base = 1_800_000_000.0
    assert af.parse_reset_timestamp('Resets in 2h 15m 30s', now=base) == base + 8130
    assert af.parse_reset_timestamp('Resets in 45m', now=base) == base + 2700
    utc = dt.timezone.utc
    now = dt.datetime(2026, 12, 7, tzinfo=utc).timestamp()
    assert af.parse_reset_timestamp('2026-12-07T02:00:00Z', now=now) == now + 7200
    # UTC+8 的正午十二点对应 UTC 凌晨四点，验证时区换算没有偏移。
    expected = dt.datetime(2026, 12, 8, 4, 10, 3, tzinfo=utc).timestamp()
    assert af.parse_reset_timestamp('将在 2026-12-08 12:10:03 UTC+8 重置', now=now) == expected


def test_cooldown_and_workbuddy_model_bucket(db):
    af.mark_account_exhausted(db, 'workbuddy', A1, 'deepseek-v4.1-flash', reason='HTTP 429 rate limit')
    # WorkBuddy 频率限制按模型分桶，不影响同账号的其它模型。
    assert af.get_account_cooldown(db, 'workbuddy', A1, 'claude-sonnet') is None
    hit = af.get_account_cooldown(db, 'workbuddy', A1, 'deepseek-v4.1-flash')
    assert hit and hit['bucket'] == 'deepseek-v4.1-flash'
    # 积分耗尽写入独立 credits 桶，不再占用整号 429 的 all 桶。
    af.mark_account_exhausted(db, 'workbuddy', A2, 'claude-sonnet', reason='积分已用尽')
    all_hit = af.get_account_cooldown(db, 'workbuddy', A2, 'deepseek-v4.1-flash')
    assert all_hit and all_hit['bucket'] == '__credits__'
    af.clear_account_cooldown(db, 'workbuddy', A1)
    assert af.get_account_cooldown(db, 'workbuddy', A1, 'deepseek-v4.1-flash') is None
    assert af.get_account_cooldown(db, 'workbuddy', A2, 'claude-sonnet') is not None


def test_workbuddy_plan_exhausted_all_bucket_and_rate_limit_isolation(db):
    # 套餐/总积分耗尽文案：软失败与硬失败判定均命中，冷却写入独立 credits 桶。
    exhausted_msg = ('429 额度已用尽，请访问以下链接，购买加量包以获取更多额度：'
                     'https://www.codebuddy.cn/profile/usage')
    assert af.is_soft_quota_exhausted_content(exhausted_msg) is True
    assert af.is_quota_exhausted_error(exhausted_msg) is True
    af.mark_account_exhausted(db, 'workbuddy', A1, 'deepseek-v4.1-flash', reason=exhausted_msg)
    hit = af.get_account_cooldown(db, 'workbuddy', A1, 'deepseek-v4.1-flash')
    assert hit and hit['bucket'] == '__credits__'
    # credits 桶对同账号的其它付费模型同样生效。
    other = af.get_account_cooldown(db, 'workbuddy', A1, 'glm-5.3-flash')
    assert other and other['bucket'] == '__credits__'

    # 单模型频控文案不含套餐耗尽特征，仍只冷却触发模型，不影响其它模型。
    af.clear_account_cooldown(db, 'workbuddy', A1)
    rate_msg = ('429 您的使用量已超出频率限制，将在 2026-12-08 12:10:03 UTC+8 重置，'
                '您也可以切换其他模型继续使用。')
    af.mark_account_exhausted(db, 'workbuddy', A2, 'deepseek-v4.1-flash', reason=rate_msg)
    rate_hit = af.get_account_cooldown(db, 'workbuddy', A2, 'deepseek-v4.1-flash')
    assert rate_hit and rate_hit['bucket'] == 'deepseek-v4.1-flash'
    assert af.get_account_cooldown(db, 'workbuddy', A2, 'glm-5.3-flash') is None

    # 无 429 前缀的套餐耗尽文案也能被软失败识别，普通讨论文本不误判。
    no_prefix = '额度已用尽，请访问以下链接，购买加量包以获取更多额度'
    assert af.is_soft_quota_exhausted_content(no_prefix) is True
    assert af.is_soft_quota_exhausted_content('刚才我们讨论了 HTTP 429 的处理方案') is False


def test_workbuddy_international_english_credits_exhaustion(db):
    for text in (
        'Insufficient credits. Please upgrade to Pro to continue.',
        'You have no credits remaining.',
        'Your credits are depleted.',
        'Credit depleted',
    ):
        assert af.is_soft_quota_exhausted_content(text) is True
        assert af.is_quota_exhausted_error(text) is True
        af.mark_account_exhausted(db, 'workbuddy', A1, 'deepseek-v4.1-flash', reason=text)
        hit = af.get_account_cooldown(db, 'workbuddy', A1, 'glm-5.3-flash')
        assert hit and hit['bucket'] == '__credits__'
    # 普通鉴权和网络错误不得被新增英文特征误判。
    for text in ('401 Unauthorized', 'Network connection failed', 'Please try again later'):
        assert af.is_soft_quota_exhausted_content(text) is False
        assert af.is_quota_exhausted_error(text) is False


def test_workbuddy_native_model_catalog_respects_site(db, monkeypatch):
    set_accounts(db, 'workbuddy', [{'id': A1, 'name': '中国站'}, {'id': A2, 'name': '国际站'}], A1)
    sites = {A1: 'China', A2: 'International'}
    catalogs = {A1: ['glm-5.3-flash'], A2: ['deepseek-v4.1-flash']}
    monkeypatch.setattr(usage_core, 'inspect_workbuddy_local_auth',
                        lambda home: dict(logged_in=True, site=sites[home.name]))
    monkeypatch.setattr(workbuddy_models, 'catalog',
                        lambda home, binary: [dict(id=model) for model in catalogs[home.name]])
    assert af.account_supports_model(db, 'workbuddy', A1, 'glm-5.3-flash') is True
    assert af.account_supports_model(db, 'workbuddy', A1, 'deepseek-v4.1-flash') is False
    assert af.account_supports_model(db, 'workbuddy', A2, 'deepseek-v4.1-flash') is True
    assert af.account_supports_model(db, 'workbuddy', A2, 'glm-5.3-flash') is False
    # 默认模型别名与空模型名不参与站点目录过滤。
    assert af.account_supports_model(db, 'workbuddy', A1, 'default') is True
    assert af.account_supports_model(db, 'workbuddy', A1, '') is True


@pytest.mark.parametrize('site,internal_models,public_models,expected', [
    ('China', ['cn-internal'], ['cn-public'], 'cn-internal'),
    ('China', None, ['cn-public'], 'cn-public'),
    ('International', ['cn-internal'], ['intl-model'], 'intl-model'),
])
def test_workbuddy_native_model_package_fallback(db, tmp_path, monkeypatch, site, internal_models, public_models, expected):
    set_accounts(db, 'workbuddy', [{'id': A1, 'name': '测试账号'}], A1)
    package = tmp_path / 'package'
    package.mkdir()
    for name, models in (('product.internal.json', internal_models), ('product.json', public_models)):
        if models is not None:
            (package / name).write_text(json.dumps({'models': [{'id': model} for model in models]}), encoding='utf-8')
    monkeypatch.setitem(af.ENGINE_SPECS['workbuddy'], 'binary', str(package / 'bin' / 'workbuddy'))
    monkeypatch.setattr(usage_core, 'inspect_workbuddy_local_auth', lambda home: dict(logged_in=True, site=site))
    monkeypatch.setattr(workbuddy_models, 'catalog', lambda home, binary: [])
    assert af.account_supports_model(db, 'workbuddy', A1, expected) is True
    assert af.account_supports_model(db, 'workbuddy', A1, 'other-model') is False


def test_workbuddy_native_model_mock_environment_compatible(db, monkeypatch):
    set_accounts(db, 'workbuddy', [{'id': A1, 'name': '测试账号'}], A1)
    monkeypatch.setattr(usage_core, 'inspect_workbuddy_local_auth', lambda home: dict(logged_in=True, site='International'))
    monkeypatch.setattr(workbuddy_models, 'catalog', lambda home, binary: [])
    monkeypatch.setitem(af.ENGINE_SPECS['workbuddy'], 'binary', '/missing/workbuddy/bin/workbuddy')
    assert af.account_supports_model(db, 'workbuddy', A1, 'mock-model') is True


@pytest.mark.parametrize('current,same_site', [(A1, A3), (A2, A4)])
def test_workbuddy_failover_never_crosses_sites(db, current, same_site):
    ids = [A1, A2, A3, A4]
    set_accounts(db, 'workbuddy', [{'id': ident, 'name': ident[:4]} for ident in ids], current)
    sites = {A1: 'China', A2: 'International', A3: 'China', A4: 'International'}
    for ident in ids:
        home = ea.home('workbuddy', ident, af.HOME_DIR)
        home.mkdir(parents=True)
        domain = 'www.workbuddy.ai' if sites[ident] == 'International' else 'copilot.tencent.com'
        (home / '.codebuddy.json').write_text(json.dumps({
            'accessToken': 'test-token-12345', 'account': {'uid': ident}, 'domain': domain,
        }), encoding='utf-8')

    class Inspector:
        async def inspect_engine_accounts(self, engine, *, force=False, live_agy=False):
            return [{'account_id': ident, 'display_mode': 'credits', 'credits_total': 100} for ident in ids]

    picked = asyncio.run(af.select_failover_account(db, 'workbuddy', current, quota_inspector=Inspector()))
    assert picked and picked['account_id'] == same_site


def test_agy_model_bucket_selection(db):
    set_accounts(db, 'agy', [{'id': A5, 'name': '5x'}, {'id': B20, 'name': '20X'}], A5)
    bind_accounts(db, 'agy', [A5, B20])
    now = time.time()

    def window(label, used):
        return {'label': label, 'used_pct': used, 'reset_at': now + 3600}

    db.set_setting(ea.scoped(usage_core.AGY_QUOTA_SETTING_KEY, A5), {
        'display_mode': 'windows', 'updated_at': now,
        'windows': [window('Gemini 5h', 100.0), window('Claude 5h', 0.0)]})
    db.set_setting(ea.scoped(usage_core.AGY_QUOTA_SETTING_KEY, B20), {
        'display_mode': 'windows', 'updated_at': now,
        'windows': [window('Gemini 5h', 15.0)]})

    switched = asyncio.run(af.maybe_pre_switch_account(db, 'agy', A5, 'gemini-4-neon-xhigh'))
    assert switched and switched['from_account'] == A5 and switched['to_account'] == B20
    assert ea.accounts(db, 'agy')['active'] == B20
    # Claude 窗口仍为 0%，5x 账号不应被误切。
    ea.change(db, 'agy', activate=A5)
    kept = asyncio.run(af.maybe_pre_switch_account(db, 'agy', A5, 'claude-sonnet-4-6'))
    assert kept is None
    assert ea.accounts(db, 'agy')['active'] == A5


def test_workbuddy_credits_selection(db):
    ids = [A1, A2, A3]
    # 故障转移同站 fail-closed：显式中国站账号且不绑定异构网关，验证同站积分择优。
    set_accounts(db, 'workbuddy', [{'id': ident, 'name': ident[:4], 'site': 'China'} for ident in ids], A1)
    for ident in ids:
        login_workbuddy(ident, 'China')

    class Inspector:
        async def inspect_engine_accounts(self, engine, *, force=False, live_agy=False):
            return [
                {'account_id': A1, 'display_mode': 'credits', 'credits_total': 0},
                {'account_id': A2, 'display_mode': 'credits', 'credits_total': 50},
                {'account_id': A3, 'display_mode': 'credits', 'credits_total': 200},
            ]

    picked = asyncio.run(af.select_failover_account(
        db, 'workbuddy', A1, 'deepseek-v4.1-flash', quota_inspector=Inspector()))
    assert picked and picked['account_id'] == A3
    assert picked['score'] == 100.0


def test_gateway_model_catalog_and_budget_guard(db, monkeypatch):
    set_accounts(db, 'codex', [{'id': ACC_A, 'name': 'A'}, {'id': ACC_B, 'name': 'B'},
                               {'id': ACC_C, 'name': 'C'}], ACC_A)
    bindings = {'codex': {
        ACC_B: {'provider_id': 'p_b', 'models': ['gpt-4o']},
        ACC_C: {'provider_id': 'p_c', 'models': ['gpt-5.4']}}}
    monkeypatch.setattr(gb, 'bindings', lambda database: bindings)
    monkeypatch.setattr(gb, 'provider_for_engine', lambda database, engine, include_secret=False: {
        'id': 'p_b' if ea.active(database, engine) == ACC_B else 'p_c',
        'name': '网关B' if ea.active(database, engine) == ACC_B else '网关C'})
    monkeypatch.setattr(gb, 'local_provider_for_default', lambda *args, **kwargs: None)
    budget = {'text': ''}
    monkeypatch.setattr(cp, 'provider_budget_error',
                        lambda database, pid, **kwargs: budget['text'] if pid == 'p_c' else '')

    # B 的渠道目录只有 gpt-4o，请求 gpt-5.4 时直接跳过并选中 C。
    picked = asyncio.run(af.select_failover_account(db, 'codex', ACC_A, 'gpt-5.4'))
    assert picked and picked['account_id'] == ACC_C
    # C 触发渠道预算硬限额后必须判为 exhausted，不再作为候选。
    budget['text'] = '网关C已达每日费用限额'
    verdict = af.evaluate_account_quota(db, 'codex', ACC_C, 'gpt-5.4')
    assert verdict['status'] == 'exhausted' and '限额' in verdict['reason']
    assert asyncio.run(af.select_failover_account(db, 'codex', ACC_A, 'gpt-5.4')) is None


def test_http_ui_prefs_auto_switch_roundtrip(db):
    with build_client(db) as client:
        resp = client.post('/api/ui-prefs', json={'auto_switch_account': False})
        assert resp.status_code == 200 and resp.json()['ui_prefs']['auto_switch_account'] is False
        assert client.get('/api/ui-prefs').json()['ui_prefs']['auto_switch_account'] is False
        resp = client.post('/api/ui-prefs', json={'auto_switch_account': True})
        assert resp.json()['ui_prefs']['auto_switch_account'] is True
        assert client.get('/api/ui-prefs').json()['ui_prefs']['auto_switch_account'] is True
    assert db.get_setting('ui_prefs')['auto_switch_account'] is True


def test_http_switch_next_with_model_filter_and_compat(db, monkeypatch):
    async def noop():
        return None

    monkeypatch.setattr(hr, 'close_cli_pools', noop)
    set_accounts(db, 'agy', [{'id': A5, 'name': '主号'}, {'id': B20, 'name': '备用1'},
                             {'id': A1, 'name': '备用2'}], A5)
    bind_accounts(db, 'agy', [A5, B20, A1])
    af.mark_account_exhausted(db, 'agy', B20, 'gemini-4-neon-xhigh', reason='额度已用尽')
    with build_client(db) as client:
        # 不传 body 的旧调用方保持兼容。
        first = client.post('/api/engine-accounts/agy/switch-next')
        assert first.status_code == 200
        body = first.json()
        assert body['switched'] is True and body['active_account'] == A1
        ea.change(db, 'agy', activate=A5)
        # 带模型筛选时同样跳过已耗尽的备用号。
        second = client.post('/api/engine-accounts/agy/switch-next',
                             json={'model': 'gemini-4-neon-xhigh'})
        assert second.status_code == 200
        body = second.json()
        assert body['switched'] is True and body['previous_account'] == A5
        assert body['active_account'] == A1


# ---- 方案 A：优先消耗即将到期积分 ----

BASE_TS = 1_800_000_000.0


def login_workbuddy(ident, site='China'):
    """在临时 HOME 下伪造 WorkBuddy 登录态，供站点隔离与就绪判定读取。"""
    home = ea.home('workbuddy', ident, af.HOME_DIR)
    home.mkdir(parents=True, exist_ok=True)
    domain = 'www.workbuddy.ai' if site == 'International' else 'copilot.tencent.com'
    (home / '.codebuddy.json').write_text(json.dumps({
        'accessToken': 'test-token-12345', 'account': {'uid': ident}, 'domain': domain,
    }), encoding='utf-8')


def credit_card(account_id, *, remain, expire_ts, site=''):
    """构造最小积分卡片：单批次到期，便于排序断言。"""
    card = {
        'account_id': account_id,
        'display_mode': 'credits',
        'credits_remaining': remain,
        'credit_expiries': [{'expires_at': expire_ts, 'remain': remain}],
    }
    if site:
        card['site'] = site
    return card


def test_extract_nearest_credit_expiry_batches_and_fallbacks():
    now = BASE_TS
    card = {
        'display_mode': 'credits',
        'credit_expiries': [
            {'expires_at': now - 86400, 'remain': 500},       # 已过期批次跳过
            {'expires_at': now + 7200, 'remain': 10},
            {'expires_at': now + 3600, 'remain': 20},
            {'expires_at': now + 3600, 'remain': 30},         # 同到期时间合并统计
            {'expires_at': now + 60, 'remain': 0},            # 已用尽批次跳过
        ],
    }
    ts, iso, remain = af.extract_nearest_credit_expiry(card, now=now)
    assert ts == now + 3600 and remain == 50
    assert iso and iso.endswith('Z')

    # 月结型积分 CLI 只有卡片级 ISO 单字段时回退读取。
    monthly = {'display_mode': 'credits', 'nearest_expire_at_iso': '2027-06-01T00:00:00Z'}
    ts, iso, remain = af.extract_nearest_credit_expiry(monthly, now=now)
    assert ts == dt.datetime(2027, 6, 1, tzinfo=dt.timezone.utc).timestamp()
    assert iso == '2027-06-01T00:00:00Z' and remain is None

    # 2000 年以前的占位到期时间一律忽略。
    placeholder = {
        'display_mode': 'credits',
        'nearest_expire_at': 946684799,
        'credit_expiries': [{'expires_at': '1970-01-01T00:00:00Z', 'remain': 5}],
    }
    assert af.extract_nearest_credit_expiry(placeholder, now=now) == (None, None, None)

    # 没有批次与卡片级字段时，回退到积分分组/窗口上的到期时间。
    grouped = {'display_mode': 'credits', 'credit_groups': [{'expires_at_iso': '2027-07-01T00:00:00Z'}]}
    ts, _, remain = af.extract_nearest_credit_expiry(grouped, now=now)
    assert ts == dt.datetime(2027, 7, 1, tzinfo=dt.timezone.utc).timestamp() and remain is None

    # 完全无到期信息时返回三个 None，不得抛异常。
    assert af.extract_nearest_credit_expiry({'display_mode': 'credits'}, now=now) == (None, None, None)


def test_credit_quota_snapshots_batch_prune_isolation_and_freshness(db, tmp_path):
    now = BASE_TS
    cards = [
        credit_card(A1, remain=100, expire_ts=now + 3600, site='China'),
        {'account_id': A2, 'display_mode': 'credits', 'credits_total': 50,
         'nearest_expire_at_iso': '2027-01-01T00:00:00Z'},
        {'account_id': ACC_C, 'display_mode': 'status'},  # 非积分卡不落快照
    ]
    assert af.record_credit_quota_snapshots(db, 'workbuddy', cards, now=now) == 2
    snap = af.get_credit_quota_snapshot(db, 'workbuddy', A1, now=now)
    assert snap['credits_remaining'] == 100
    assert snap['nearest_expire_at'] == now + 3600
    # 批量写盘只落精简字段，且整批一次写入。
    stored = db.get_setting(af.CREDIT_SNAPSHOT_SETTING_KEY)
    assert set(stored['workbuddy']) == {A1, A2}
    assert stored['workbuddy'][A1]['site'] == 'China'

    # 双 DB 实例按库路径隔离内存快照，互不串读。
    other = HubDatabase(tmp_path / 'other.db')
    try:
        af.record_credit_quota_snapshots(
            other, 'workbuddy', [credit_card(A1, remain=7, expire_ts=now + 60)], now=now,
        )
        assert af.get_credit_quota_snapshot(db, 'workbuddy', A1, now=now)['credits_remaining'] == 100
        assert af.get_credit_quota_snapshot(other, 'workbuddy', A1, now=now)['credits_remaining'] == 7
    finally:
        other.close()

    # 外部进程写入的持久化新快照必须压过本进程旧内存。
    table = db.get_setting(af.CREDIT_SNAPSHOT_SETTING_KEY)
    table['workbuddy'][A1] = {**table['workbuddy'][A1], 'credits_remaining': 33, 'observed_at': now + 5}
    db.set_setting(af.CREDIT_SNAPSHOT_SETTING_KEY, table)
    assert af.get_credit_quota_snapshot(db, 'workbuddy', A1, now=now + 10)['credits_remaining'] == 33

    # prune 以账号索引为准：账号已删除时持久化与内存快照同步清理。
    set_accounts(db, 'workbuddy', [{'id': A2, 'name': 'B'}], A2)
    af.record_credit_quota_snapshots(db, 'workbuddy', [credit_card(A2, remain=50, expire_ts=now + 60)],
                                     now=now + 20, prune=True)
    assert af.get_credit_quota_snapshot(db, 'workbuddy', A1, now=now + 20) is None
    assert af.get_credit_quota_snapshot(db, 'workbuddy', A2, now=now + 20) is not None
    assert f"{af._db_scope(db)}:workbuddy:{A1}" not in af._MEM_CREDIT_SNAPSHOTS
    # 超过有效期的快照视为不可信。
    assert af.get_credit_quota_snapshot(db, 'workbuddy', A2, now=now + 20 + 8 * 86400) is None


def test_select_failover_account_prefers_earliest_credit_expiry(db, monkeypatch):
    now = BASE_TS
    ids = [A1, A2, A3]
    set_accounts(db, 'workbuddy', [{'id': ident, 'name': ident[:4]} for ident in ids], A1)
    for ident in ids:
        login_workbuddy(ident)
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card(A1, remain=500, expire_ts=now + 10 * 86400),
        credit_card(A2, remain=40, expire_ts=now + 86400),
        credit_card(A3, remain=100, expire_ts=now + 2 * 86400),
    ], now=now)
    picked = asyncio.run(af.select_failover_account(db, 'workbuddy', A1))
    # 到期更早但余额更少的账号应优先于余额更高的账号。
    assert picked and picked['account_id'] == A2
    assert picked['billing_mode'] == 'credits'

    # 关闭偏好后完全退回原有高余分优先逻辑。
    db.set_setting('ui_prefs', {'prefer_expiring_credits': False})
    picked = asyncio.run(af.select_failover_account(db, 'workbuddy', A1))
    assert picked and picked['account_id'] == A3

    # 跨站隔离：国际站账号到期再早也不能被中国站当前账号选中。
    db.set_setting('ui_prefs', {})
    ids = [A1, A3, A4]
    set_accounts(db, 'workbuddy', [{'id': ident, 'name': ident[:4]} for ident in ids], A1)
    for ident in ids:
        login_workbuddy(ident, 'International' if ident == A4 else 'China')
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card(A1, remain=500, expire_ts=now + 10 * 86400),
        credit_card(A3, remain=100, expire_ts=now + 2 * 86400),
        credit_card(A4, remain=100, expire_ts=now + 3600),
    ], now=now)
    picked = asyncio.run(af.select_failover_account(db, 'workbuddy', A1))
    assert picked and picked['account_id'] == A3

    # 非 workbuddy 引擎同样复用通用 credits 卡片的最早到期排序。
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
    set_accounts(db, 'codex', [{'id': ACC_A, 'name': 'A'}, {'id': ACC_B, 'name': 'B'}], ACC_A)
    af.record_credit_quota_snapshots(db, 'codex', [
        credit_card(ACC_A, remain=500, expire_ts=now + 10 * 86400),
        credit_card(ACC_B, remain=20, expire_ts=now + 86400),
    ], now=now)
    picked = asyncio.run(af.select_failover_account(db, 'codex', ACC_A))
    assert picked and picked['account_id'] == ACC_B


def test_maybe_pre_switch_expiring_credits(db):
    now = BASE_TS
    ids = [A1, A2, A3]
    set_accounts(db, 'workbuddy', [{'id': ident, 'name': ident[:4]} for ident in ids], A1)
    for ident in ids:
        login_workbuddy(ident, 'International' if ident == A2 else 'China')

    def record(a1_exp, a2_exp, a3_exp):
        af.record_credit_quota_snapshots(db, 'workbuddy', [
            credit_card(A1, remain=500, expire_ts=a1_exp),
            credit_card(A2, remain=20, expire_ts=a2_exp),
            credit_card(A3, remain=100, expire_ts=a3_exp),
        ], now=now)

    # 当前账号未耗尽，但同站账号更早到期：返回 expiring_credits 并真实切号。
    record(now + 10 * 86400, now + 86400, now + 2 * 86400)
    switched = asyncio.run(af.maybe_pre_switch_account(db, 'workbuddy', A1, now=now))
    assert switched and switched['trigger'] == 'expiring_credits'
    assert switched['to_account'] == A3 and ea.active(db, 'workbuddy') == A3

    # 到期差距小于 60 秒阈值时保持原账号，避免抖动切换。
    ea.change(db, 'workbuddy', activate=A1)
    record(now + 100, now + 86400, now + 50)
    assert asyncio.run(af.maybe_pre_switch_account(db, 'workbuddy', A1, now=now)) is None
    assert ea.active(db, 'workbuddy') == A1
    # 差距超过阈值才切换。
    record(now + 100, now + 86400, now + 30)
    switched = asyncio.run(af.maybe_pre_switch_account(db, 'workbuddy', A1, now=now))
    assert switched and switched['to_account'] == A3
    ea.change(db, 'workbuddy', activate=A1)

    # 只有跨站账号更早到期时不切。
    record(now + 10 * 86400, now + 10, now + 10 * 86400)
    assert asyncio.run(af.maybe_pre_switch_account(db, 'workbuddy', A1, now=now)) is None
    assert ea.active(db, 'workbuddy') == A1

    # 关闭优先到期或关闭自动切号时都不切。
    record(now + 10 * 86400, now + 86400, now + 2 * 86400)
    db.set_setting('ui_prefs', {'prefer_expiring_credits': False})
    assert asyncio.run(af.maybe_pre_switch_account(db, 'workbuddy', A1, now=now)) is None
    db.set_setting('ui_prefs', {'auto_switch_account': False})
    assert asyncio.run(af.maybe_pre_switch_account(db, 'workbuddy', A1, now=now)) is None
    assert ea.active(db, 'workbuddy') == A1

    # 窗口制引擎（如 AGY）不走积分到期预切。
    db.set_setting('ui_prefs', {})
    set_accounts(db, 'agy', [{'id': A5, 'name': '5x'}, {'id': B20, 'name': '20X'}], A5)
    bind_accounts(db, 'agy', [A5, B20])
    assert asyncio.run(af.maybe_pre_switch_account(db, 'agy', A5, now=now)) is None


def test_http_ui_prefs_prefer_expiring_credits_roundtrip(db):
    with build_client(db) as client:
        # 默认不写入该键，读取时也不应被改写为 False。
        assert client.get('/api/ui-prefs').json()['ui_prefs'].get('prefer_expiring_credits') is not False
        resp = client.post('/api/ui-prefs', json={'prefer_expiring_credits': False})
        assert resp.status_code == 200 and resp.json()['ui_prefs']['prefer_expiring_credits'] is False
        assert client.get('/api/ui-prefs').json()['ui_prefs']['prefer_expiring_credits'] is False
        resp = client.post('/api/ui-prefs', json={'prefer_expiring_credits': True})
        assert resp.json()['ui_prefs']['prefer_expiring_credits'] is True
    assert db.get_setting('ui_prefs')['prefer_expiring_credits'] is True


def test_switch_next_available_account_prefers_earliest_credit(db):
    now = BASE_TS
    ids = ['default', A2, A3, A4]
    set_accounts(db, 'workbuddy', [{'id': ident, 'name': ident[:4]} for ident in ids], 'default')
    for ident in ids:
        login_workbuddy(ident, 'International' if ident == A4 else 'China')
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card('default', remain=500, expire_ts=now + 10 * 86400),
        credit_card(A2, remain=40, expire_ts=now + 86400),
        credit_card(A3, remain=100, expire_ts=now + 2 * 86400),
        credit_card(A4, remain=100, expire_ts=now + 3600),  # 国际站更早但不同域
    ], now=now)
    result = cli_powertools.switch_next_available_account(db, 'workbuddy')
    assert result['ok'] is True and result['switched'] is True
    # 同域内选最早到期账号，不因国际站到期更早而跨站。
    assert result['active_account'] == A2
    assert ea.active(db, 'workbuddy') == A2

    # 偏好关闭后沿用原有高余分优先逻辑。
    ea.change(db, 'workbuddy', activate='default')
    db.set_setting('ui_prefs', {'prefer_expiring_credits': False})
    result = cli_powertools.switch_next_available_account(db, 'workbuddy')
    assert result['switched'] is True and result['active_account'] == A3


def _write_wb_model_rates(tmp_path, monkeypatch, *, china=None, intl=None):
    """写入中国站/国际站临时模型倍率表，并替换 WorkBuddy CLI 二进制路径（零网络）。"""
    pkg = tmp_path / 'wb-cli'
    (pkg / 'bin').mkdir(parents=True, exist_ok=True)
    binary = pkg / 'bin' / 'workbuddy'
    (pkg / 'product.json').write_text(
        json.dumps({'models': intl or []}), encoding='utf-8')
    (pkg / 'product.internal.json').write_text(
        json.dumps({'models': china or []}), encoding='utf-8')
    monkeypatch.setitem(af.ENGINE_SPECS['workbuddy'], 'binary', str(binary))
    monkeypatch.setitem(af.ENGINE_SPECS['workbuddy_intl'], 'binary', str(binary))


def test_zero_rate_model_free_verdict_and_site_detection(db, tmp_path, monkeypatch):
    """0x 倍率模型按站点动态识别：0 积分不判耗尽，收费模型仍按积分判耗尽。"""
    now = BASE_TS
    _write_wb_model_rates(
        tmp_path, monkeypatch,
        china=[{'id': 'free-cn', 'credits': 'x0.00'}, {'id': 'paid-cn', 'credits': 'x0.11'}],
        intl=[{'id': 'free-cn', 'credits': 'x0.03'}, {'id': 'free-intl', 'credits': '0x 限免'}],
    )
    set_accounts(db, 'workbuddy', [
        {'id': A1, 'name': '国内号', 'site': 'China'},
        {'id': A2, 'name': '国际号', 'site': 'International'},
    ], A1)
    for ident in (A1, A2):
        login_workbuddy(ident, 'International' if ident == A2 else 'China')

    assert af.is_zero_rate_model(db, 'workbuddy', A1, 'free-cn') is True
    assert af.is_zero_rate_model(db, 'workbuddy', A1, 'paid-cn') is False
    # 同一模型在不同站点倍率不同：国际站 0.03 不属于 0x 限免。
    assert af.is_zero_rate_model(db, 'workbuddy_intl', A2, 'free-cn') is False
    assert af.is_zero_rate_model(db, 'workbuddy_intl', A2, 'free-intl') is True
    # 非 WorkBuddy 引擎、空模型名或网关绑定账号一律不生效。
    assert af.is_zero_rate_model(db, 'codex', A1, 'free-cn') is False
    assert af.is_zero_rate_model(db, 'workbuddy', A1, '') is False
    bind_accounts(db, 'workbuddy', [A1])
    assert af.is_zero_rate_model(db, 'workbuddy', A1, 'free-cn') is False
    db.set_setting(gb.BINDINGS, {})

    # 0 积分快照下：0x 模型仍可用且标记 free；收费模型按原逻辑判耗尽。
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card(A1, remain=0, expire_ts=now + 3600),
        credit_card(A2, remain=0, expire_ts=now + 3600),
    ], now=now)
    free_verdict = af.evaluate_account_quota(db, 'workbuddy', A1, 'free-cn', now=now)
    assert free_verdict['status'] == 'available'
    assert free_verdict['billing_mode'] == 'free'
    assert free_verdict['score'] == 100.0
    assert '0x 限免' in free_verdict['reason']
    paid_verdict = af.evaluate_account_quota(db, 'workbuddy', A1, 'paid-cn', now=now)
    assert paid_verdict['status'] == 'exhausted'
    assert paid_verdict['billing_mode'] == 'credits'
    intl_card = credit_card(A2, remain=0, expire_ts=now + 3600)
    intl_free = af.evaluate_account_quota(
        db, 'workbuddy_intl', A2, 'free-intl', card=intl_card, now=now)
    assert intl_free['status'] == 'available' and intl_free['billing_mode'] == 'free'
    intl_paid = af.evaluate_account_quota(
        db, 'workbuddy_intl', A2, 'free-cn', card=intl_card, now=now)
    assert intl_paid['status'] == 'exhausted'


def test_zero_rate_model_skips_expiring_credits_pre_switch(db, tmp_path, monkeypatch):
    """0x 限免模型绝不触发到期积分预切号，收费模型保持原到期优先行为。"""
    now = BASE_TS
    _write_wb_model_rates(
        tmp_path, monkeypatch,
        china=[{'id': 'free-cn', 'credits': 'x0.00'}, {'id': 'paid-cn', 'credits': 'x0.11'}],
    )
    ids = [A1, A2, A3]
    set_accounts(db, 'workbuddy', [
        {'id': ident, 'name': ident[:4], 'site': 'China'} for ident in ids
    ], A1)
    for ident in ids:
        login_workbuddy(ident, 'China')
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card(A1, remain=500, expire_ts=now + 10 * 86400),
        credit_card(A2, remain=40, expire_ts=now + 86400),
        credit_card(A3, remain=100, expire_ts=now + 2 * 86400),
    ], now=now)

    # 0x 模型：当前账号未耗尽但到期更晚，也不切号。
    assert asyncio.run(
        af.maybe_pre_switch_account(db, 'workbuddy', A1, 'free-cn', now=now)
    ) is None
    assert ea.active(db, 'workbuddy') == A1

    # 收费模型：仍按最早到期切换到 A2。
    switched = asyncio.run(
        af.maybe_pre_switch_account(db, 'workbuddy', A1, 'paid-cn', now=now)
    )
    assert switched and switched['trigger'] == 'expiring_credits'
    assert switched['to_account'] == A2 and ea.active(db, 'workbuddy') == A2


def test_zero_rate_model_candidates_rank_ignores_credits_and_keeps_429_failover(db, tmp_path, monkeypatch):
    """0x 模型候选按原始顺序返回（含 0 积分号），429 冷却仍剔除并正常 failover。"""
    now = BASE_TS
    _write_wb_model_rates(
        tmp_path, monkeypatch,
        china=[{'id': 'free-cn', 'credits': 'x0.00'}, {'id': 'paid-cn', 'credits': 'x0.11'}],
    )
    ids = [A1, A2, A3]
    set_accounts(db, 'workbuddy', [
        {'id': ident, 'name': ident[:4], 'site': 'China'} for ident in ids
    ], A1)
    for ident in ids:
        login_workbuddy(ident, 'China')
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card(A1, remain=500, expire_ts=now + 10 * 86400),
        credit_card(A2, remain=0, expire_ts=now + 10 * 86400),
        credit_card(A3, remain=100, expire_ts=now + 3600),
    ], now=now)

    # 列表与备用选择均不按积分余量/到期排序：A2 虽 0 积分且到期最晚，仍按原始顺序排在 A3 前。
    rows = af.list_eligible_accounts(db, 'workbuddy', A1, 'free-cn', now=now)
    assert [row['account_id'] for row in rows] == [A1, A2, A3]
    assert all(row['billing_mode'] == 'free' for row in rows)
    others = af.list_eligible_accounts(
        db, 'workbuddy', A1, 'free-cn', include_current=False, now=now)
    assert [row['account_id'] for row in others] == [A2, A3]
    picked = asyncio.run(af.select_failover_account(db, 'workbuddy', A1, 'free-cn'))
    assert picked and picked['account_id'] == A2 and picked['billing_mode'] == 'free'

    # 收费模型仍按最早到期/余量排序，0 积分号被剔除。
    paid_rows = af.list_eligible_accounts(db, 'workbuddy', A1, 'paid-cn', now=now)
    assert [row['account_id'] for row in paid_rows] == [A3, A1]

    # 0x 模型撞 429 短冷却：当前账号被剔除，并仍能触发预切故障转移。
    wall_now = time.time()
    af.mark_account_rate_limited(
        db, 'workbuddy', A1, 'free-cn', reason='429 Too Many Requests', now=wall_now,
    )
    cooled = af.list_eligible_accounts(
        db, 'workbuddy', A1, 'free-cn', now=wall_now + 1)
    assert [row['account_id'] for row in cooled] == [A2, A3]
    switched = asyncio.run(
        af.maybe_pre_switch_account(db, 'workbuddy', A1, 'free-cn', now=wall_now + 1)
    )
    assert switched and switched['trigger'] == 'precheck'
    assert switched['to_account'] == A2
    # 冷却中的账号作为备选同样被排除。
    af.mark_account_rate_limited(
        db, 'workbuddy', A2, 'free-cn', reason='429 Too Many Requests', now=wall_now + 1,
    )
    cooled_again = af.list_eligible_accounts(
        db, 'workbuddy', A2, 'free-cn', include_current=False, now=wall_now + 2)
    assert [row['account_id'] for row in cooled_again] == [A3]


def test_switch_next_available_account_zero_rate_skips_expiring_order(db, tmp_path, monkeypatch):
    """快捷切号在 0x 限免模型下跳过到期积分排序，按正常顺序选择；收费模型保持原行为。"""
    now = BASE_TS
    _write_wb_model_rates(
        tmp_path, monkeypatch,
        china=[{'id': 'free-cn', 'credits': 'x0.00'}, {'id': 'paid-cn', 'credits': 'x0.11'}],
    )
    ids = ['default', A2, A3]
    set_accounts(db, 'workbuddy', [
        {'id': ident, 'name': ident[:4], 'site': 'China'} for ident in ids
    ], 'default')
    for ident in ids:
        login_workbuddy(ident, 'China')
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        credit_card('default', remain=500, expire_ts=now + 10 * 86400),
        credit_card(A2, remain=0, expire_ts=now + 10 * 86400),
        credit_card(A3, remain=100, expire_ts=now + 3600),
    ], now=now)

    # 0x 模型：不按即将到期切向 A3，也不因 A2 为 0 积分剔除，按正常顺序落到 A2。
    result = cli_powertools.switch_next_available_account(db, 'workbuddy', model='free-cn')
    assert result['ok'] is True and result['switched'] is True
    assert result['active_account'] == A2 and ea.active(db, 'workbuddy') == A2

    # 收费模型：仍按最早到期优先选择 A3。
    ea.change(db, 'workbuddy', activate='default')
    result = cli_powertools.switch_next_available_account(db, 'workbuddy', model='paid-cn')
    assert result['switched'] is True and result['active_account'] == A3


def test_remote_quota_ok_field_drives_availability():
    # provider_remote_quota 返回的是 {'ok': True, ...}；旧代码只看 status 会让远端余额永远失效。
    def verdict(remote):
        card = {'display_mode': 'status', 'remote_quota': remote}
        return af.evaluate_account_quota(None, 'codex', ACC_A, 'gpt-5', card=card, now=BASE_TS)

    # 远端余额为 0 时必须判为耗尽。
    exhausted = verdict({'ok': True, 'remaining': 0})
    assert exhausted['status'] == 'exhausted' and exhausted['score'] == 0.0

    # 剩余余额充足时按 used_pct 折算分数。
    available = verdict({'ok': True, 'remaining': 12.5, 'used_pct': 20})
    assert available['status'] == 'available' and available['score'] == 80.0

    # 上游声明不限额度时直接可用，不落空回退到旧快照。
    unlimited = verdict({'ok': True, 'unlimited': True})
    assert unlimited['status'] == 'available' and '不限额度' in unlimited['reason']

    # 向后兼容历史快照里的 status='ok' 结构。
    legacy = verdict({'status': 'ok', 'remaining': 5})
    assert legacy['status'] == 'available' and legacy['score'] is None
