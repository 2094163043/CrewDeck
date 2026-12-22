"""账号 429 作用域透出、汇总口径与周期统计规格回归测试。"""
from __future__ import annotations

import asyncio
import time
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import account_failover as af
from modules import engine_accounts as ea
from modules import http_routes as hr
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter

A1 = '1' * 32
A2 = '2' * 32


@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


@pytest.fixture(autouse=True)
def _isolate(monkeypatch):
    # 测试账号不写真实登录凭据，关闭身份核对避免冷却被自愈清理。
    monkeypatch.setattr(af, 'reconcile_account_cooldowns', lambda *_a, **_kw: {})
    af._MEM_EXHAUSTED.clear()
    yield
    af._MEM_EXHAUSTED.clear()


@pytest.fixture
def db(tmp_path):
    database = HubDatabase(tmp_path / 'scope.db')
    yield database
    database.close()


def test_workbuddy_single_model_429_is_partial_scope(db):
    now = time.time()
    entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash',
        reset_at=now + 3600, now=now, reason='HTTP 429 rate limit',
    )
    assert entry['scope'] == 'model'
    rows = af.list_active_cooldowns(db, engine='workbuddy_intl')
    assert len(rows) == 1
    row = rows[0]
    assert row['scope'] == 'model'
    assert row['bucket'] == 'deepseek-v4.1-flash'
    assert row['is_429'] is True
    summary = af.summarize_account_cooldowns(rows, 'workbuddy_intl')
    assert summary == {
        'account_rate_limited': False,
        'partial_rate_limited': True,
        'cooldown_scope': 'model',
        'cooldown_models': ['deepseek-v4.1-flash'],
    }


def test_workbuddy_account_credits_exhausted_is_credits_scope_not_429(db, monkeypatch):
    now = time.time()
    entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash-sg',
        reset_at=now + 3600, now=now, reason='积分已用尽',
    )
    assert entry['bucket'] == '__credits__'
    assert entry['scope'] == 'credits'
    # 积分耗尽不是 429 频控，不作为活跃 429 冷却透出。
    rows = af.list_active_cooldowns(db, engine='workbuddy_intl')
    assert rows == []
    summary = af.summarize_account_cooldowns([entry], 'workbuddy_intl')
    assert summary == {
        'account_rate_limited': False,
        'partial_rate_limited': False,
        'cooldown_scope': 'none',
        'cooldown_models': [],
    }
    # 付费积分模型仍被积分耗尽冷却阻断，但 0x 限免模型不受阻断。
    monkeypatch.setattr(
        af, 'is_zero_rate_model',
        lambda _db, _eng, _aid, m: m in ('deepseek-v4.1-flash', 'hy3'),
    )
    assert af.get_account_cooldown(db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash-sg', now=now + 1) is not None
    assert af.get_account_cooldown(db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash', now=now + 1) is None
    assert af.get_account_cooldown(db, 'workbuddy_intl', A1, 'hy3', now=now + 1) is None

    # 账号积分为 0 快照下付费模型触发无重置时间的通用 429/quota 报错，同样识别为 credits 而非整号 429。
    af.clear_account_cooldown(db, 'workbuddy_intl', A1)
    af.record_credit_quota_snapshot(db, 'workbuddy_intl', A1, {
        'logged_in': True, 'display_mode': 'credits',
        'credits_remaining': 0.0, 'credits_capacity': 2000.0, 'site': 'International',
    }, now=now)
    zero_entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash-sg',
        now=now, reason='HTTP 429 quota exceeded',
    )
    assert zero_entry['scope'] == 'credits'
    assert af.list_active_cooldowns(db, engine='workbuddy_intl') == []
    assert af.get_account_cooldown(db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash-sg', now=now + 1) is not None
    assert af.get_account_cooldown(db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash', now=now + 1) is None


def test_claude_haiku_all_bucket_scope_model_kept_in_summary_and_cycle_spec(db):
    now = time.time()
    entry = af.mark_account_exhausted(
        db, 'claude', A2, 'claude-haiku-4-5',
        reset_at=now + 3600, now=now, reason='HTTP 429 rate limit',
    )
    assert entry['bucket'] == 'all'
    assert entry['scope'] == 'model'

    rows = af.list_active_cooldowns(db, engine='claude')
    assert len(rows) == 1
    row = rows[0]
    assert row['bucket'] == 'all'
    assert row['scope'] == 'model'
    summary = af.summarize_account_cooldowns(rows, 'claude')
    assert summary['account_rate_limited'] is False
    assert summary['partial_rate_limited'] is True
    assert summary['cooldown_scope'] == 'model'
    assert summary['cooldown_models'] == ['claude-haiku-4-5']

    target = {'logged_in': True, 'windows': []}
    spec = hr._build_cooldown_cycle_spec('claude', target, row, row['until'])
    assert spec['scope'] == 'model'
    assert spec['model'] == 'claude-haiku-4-5'
    assert spec['bucket'] == 'all'
    matcher = spec['model_matcher']
    assert matcher('claude-haiku-4-5') is True
    assert matcher('claude-opus-4-6') is False
    assert matcher('claude-sonnet-4-6') is False

    resolved = hr._resolve_account_cycle_spec('claude', target, rows, None, now)
    assert resolved['source'] == 'cooldown'
    assert resolved['scope'] == 'model'
    assert resolved['bucket'] == 'all'
    assert resolved['model'] == 'claude-haiku-4-5'

    # 同账号再出现整号冷却时，优先选择整号桶而非 all 桶的模型级冷却。
    account_cd = {
        'bucket': 'all', 'scope': 'account', 'model': '', 'until': now + 600,
        'is_429': True, 'kind': 'exhausted',
    }
    resolved_account = hr._resolve_account_cycle_spec(
        'claude', target, rows + [account_cd], None, now,
    )
    assert resolved_account['scope'] == 'account'
    assert resolved_account['bucket'] == 'all'


def test_legacy_cooldown_without_scope_falls_back_by_engine_policy(db):
    now = time.time()
    db.set_setting(af.EXHAUSTED_SETTING_KEY, {
        'claude:legacy:all': {
            'engine': 'claude', 'account_id': 'legacy', 'model': 'claude-haiku-4-5',
            'bucket': 'all', 'until': now + 3600, 'marked_at': now,
            'reason': 'HTTP 429 rate limit', 'kind': 'exhausted',
        },
        'claude:legacy:all-account': {
            'engine': 'claude', 'account_id': 'legacy', 'model': 'claude-haiku-4-5',
            'bucket': 'all', 'until': now + 3600, 'marked_at': now,
            'reason': 'Insufficient credits. Please upgrade to Pro.', 'kind': 'exhausted',
        },
    })
    rows = af.list_active_cooldowns(db, engine='claude')
    by_reason = {row['reason']: row for row in rows}
    assert by_reason['HTTP 429 rate limit']['scope'] == 'model'
    assert by_reason['Insufficient credits. Please upgrade to Pro.']['scope'] == 'account'


def test_is_429_true_for_rate_limit_kind_without_429_text(db):
    now = time.time()
    entry = af.mark_account_rate_limited(
        db, 'codex', A1, 'gpt-5.4', reason='upstream busy', now=now,
    )
    assert entry['kind'] == 'rate_limit'
    assert '429' not in entry['reason']
    rows = af.list_active_cooldowns(db, engine='codex')
    assert len(rows) == 1
    assert rows[0]['kind'] == 'rate_limit'
    assert rows[0]['is_429'] is True


def _build_app(monkeypatch, db, tmp_path):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(hr, 'list_custom_providers', lambda *_a, **_kw: [])
    monkeypatch.setattr(hr, 'with_provider_budgets', lambda _db, providers: providers)
    monkeypatch.setattr(hr, 'attach_quota_forecasts', lambda _db, quotas: (quotas, []))
    monkeypatch.setattr(usage_core.QuotaInspector, 'get_all_quotas', AsyncMock(return_value=[]))
    monkeypatch.setattr(usage_core.QuotaInspector, 'fetch_custom_provider_remote_quotas',
                        AsyncMock(return_value={}))
    router = LocalExitProxyRouter()
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    return hr.build_api_app(db, router, ThreadRunManager(db, router))


def _get(app, path):
    async def run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
            return await client.get(path)
    return asyncio.run(run())


def test_attach_account_activity_exposes_scope_fields_and_keeps_rate_limited(
        db, tmp_path, monkeypatch):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    ea.change(db, 'workbuddy_intl', name='国际一号')
    second = ea.change(db, 'workbuddy_intl', name='国际二号')['items'][-1]['id']
    group = ea.accounts(db, 'workbuddy_intl')
    items = list(group['items'])
    first_id = str(items[0]['id'])
    second_id = str(second)
    now = time.time()
    af.mark_account_exhausted(
        db, 'workbuddy_intl', first_id, 'deepseek-v4.1-flash',
        reset_at=now + 3600, now=now, reason='HTTP 429 rate limit',
    )
    af.mark_account_exhausted(
        db, 'workbuddy_intl', second_id, 'deepseek-v4.1-flash-sg',
        reset_at=now + 3600, now=now, reason='积分已用尽',
    )
    cards = [
        {
            'engine': 'workbuddy_intl',
            'account_id': str(item['id']),
            'account_label': str(item.get('name') or item['id']),
            'is_active': str(item['id']) == str(group['active']),
            'updated_at': 1,
            'logged_in': True,
            'windows': [],
            'credits_total': 0 if str(item['id']) == second_id else 200,
        }
        for item in items
    ]
    monkeypatch.setattr(usage_core.QuotaInspector, 'inspect_engine_accounts',
                        AsyncMock(return_value=cards))
    app = _build_app(monkeypatch, db, tmp_path)
    try:
        response = _get(app, '/api/engine-accounts/workbuddy_intl/quotas')
        assert response.status_code == 200, response.text
        cards_by_id = {str(card['account_id']): card for card in response.json()['accounts']}
        partial = cards_by_id[first_id]
        assert partial['rate_limited'] is True
        assert partial['account_rate_limited'] is False
        assert partial['partial_rate_limited'] is True
        assert partial['cooldown_scope'] == 'model'
        assert partial['cooldown_models'] == ['deepseek-v4.1-flash']
        exhausted_only = cards_by_id[second_id]
        assert exhausted_only['rate_limited'] is False
        assert exhausted_only['account_rate_limited'] is False
        assert exhausted_only['partial_rate_limited'] is False
        assert exhausted_only['cooldown_scope'] == 'none'
        assert exhausted_only['cooldown_models'] == []
    finally:
        asyncio.run(app.state.stop_quota_prefetch())


def test_legacy_all_bucket_model_429_read_path_normalizes_when_reconcile_stubbed(db):
    """reconcile 被 stub 时，读路径仍在内存归位历史 all 桶单模型 429 且不破坏落盘数据。"""
    now = time.time()
    original = {
        f'workbuddy_intl:{A1}:all': {
            'engine': 'workbuddy_intl',
            'account_id': A1,
            'model': 'deepseek-v4.1-flash',
            'bucket': 'all',
            'until': now + 3600,
            'marked_at': now,
            'reason': 'HTTP 429 rate limit',
            'kind': 'exhausted',
        },
    }
    db.set_setting(af.EXHAUSTED_SETTING_KEY, original)
    hit = af.get_account_cooldown(db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash', now=now + 1)
    assert hit and hit['bucket'] == 'deepseek-v4.1-flash'
    assert hit['scope'] == 'model'
    assert af.get_account_cooldown(
        db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash-sg', now=now + 1,
    ) is None
    rows = af.list_active_cooldowns(db, engine='workbuddy_intl', account_id=A1)
    assert len(rows) == 1
    assert rows[0]['bucket'] == 'deepseek-v4.1-flash'
    assert rows[0]['scope'] == 'model'
    # 内存级归位不写回 DB，原 :all 键保持不变。
    persisted = db.get_setting(af.EXHAUSTED_SETTING_KEY) or {}
    assert f'workbuddy_intl:{A1}:all' in persisted
    assert persisted[f'workbuddy_intl:{A1}:all']['bucket'] == 'all'


def test_workbuddy_credits_bucket_does_not_override_all_and_model_buckets(db, monkeypatch):
    """积分耗尽独立桶与 all/模型桶并存，仅阻断付费模型且不作为 429 冷却透出。"""
    now = time.time()
    monkeypatch.setattr(
        af, 'is_zero_rate_model',
        lambda _db, _eng, _aid, model: model == 'free-model',
    )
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
    entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'paid-model',
        reason='积分已用尽', reset_at=now + 1800, now=now + 10,
    )
    assert entry['bucket'] == '__credits__'
    assert entry['scope'] == 'credits'
    persisted = db.get_setting(af.EXHAUSTED_SETTING_KEY) or {}
    assert persisted[f'workbuddy_intl:{A1}:all']['until'] == pytest.approx(now + 7200)
    assert persisted[f'workbuddy_intl:{A1}:glm-5.3-flash']['until'] == pytest.approx(now + 6000)
    # 单独账号验证积分耗尽对免费/付费模型的不同处理。
    af.mark_account_exhausted(
        db, 'workbuddy_intl', A2, 'paid-model',
        reason='积分已用尽', reset_at=now + 1800, now=now,
    )
    assert af.get_account_cooldown(db, 'workbuddy_intl', A2, 'paid-model', now=now + 1) is not None
    assert af.get_account_cooldown(db, 'workbuddy_intl', A2, 'free-model', now=now + 1) is None
    assert af.list_active_cooldowns(db, engine='workbuddy_intl', account_id=A2) == []


def test_same_bucket_until_monotonic_and_kind_not_downgraded(db, monkeypatch):
    """同身份同桶 until 单调不缩短，长周期 exhausted 不被 rate_limit 或默认 300s 降级。"""
    now = time.time()
    long_entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'model-a',
        reason='HTTP 429 quota exhausted', reset_at=now + 3600, now=now,
    )
    assert long_entry['until'] == pytest.approx(now + 3600)
    short = af.mark_account_rate_limited(
        db, 'workbuddy_intl', A1, 'model-a', reason='HTTP 429 rate limit', now=now + 10,
    )
    assert short['until'] == pytest.approx(now + 3600)
    assert short['kind'] == 'exhausted'
    default_cd = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'model-a', reason='upstream busy', now=now + 20,
    )
    assert default_cd['until'] == pytest.approx(now + 3600)
    assert default_cd['kind'] == 'exhausted'


def test_workbuddy_zero_rate_model_credits_exhausted_becomes_model_429_until_cn_0015(db, monkeypatch):
    """0x 限免模型触发 429 Credits exhausted 时按单模型 429 透出、阻断选号并冷却至东八区次日 00:15。"""
    import datetime as dt

    tz8 = dt.timezone(dt.timedelta(hours=8))
    # 模拟 2026-12-21 23:55:28 UTC+8 触发 0x 模型积分耗尽报错。
    now_ts = dt.datetime(2026, 12, 21, 23, 55, 28, tzinfo=tz8).timestamp()
    expected_until = dt.datetime(2026, 12, 22, 0, 15, 0, tzinfo=tz8).timestamp()

    monkeypatch.setattr(af.time, 'time', lambda: now_ts + 5)
    monkeypatch.setattr(
        af, 'is_zero_rate_model',
        lambda _db, _eng, _aid, model: model in ('deepseek-v4.1-flash', 'hy4flash-free'),
    )
    af.record_credit_quota_snapshot(db, 'workbuddy_intl', A1, {
        'logged_in': True, 'display_mode': 'credits',
        'credits_remaining': 0.0, 'credits_capacity': 550.0, 'site': 'International',
    }, now=now_ts - 10)

    entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash',
        now=now_ts,
        reason='Quota exceeded: 429 Credits exhausted. Please visit https://www.codebuddy.ai/profile/usage',
    )
    assert entry['bucket'] == 'deepseek-v4.1-flash'
    assert entry['scope'] == 'model'
    assert entry['credits_blocked'] is True
    assert entry['until'] == pytest.approx(expected_until)

    # 用量面板冷却汇总应透出单模型 429（partial_rate_limited=True），而非隐藏。
    rows = af.list_active_cooldowns(db, engine='workbuddy_intl', account_id=A1)
    assert len(rows) == 1
    assert rows[0]['scope'] == 'model'
    assert rows[0]['bucket'] == 'deepseek-v4.1-flash'
    assert rows[0]['is_429'] is True
    assert rows[0]['until_cn'] == '2026-12-22 00:15:00'
    summary = af.summarize_account_cooldowns(rows, 'workbuddy_intl')
    assert summary == {
        'account_rate_limited': False,
        'partial_rate_limited': True,
        'cooldown_scope': 'model',
        'cooldown_models': ['deepseek-v4.1-flash'],
    }

    # 该 0x 模型选号评估立即变为 exhausted，不再死循环命中；同账号其他未报错 0x 模型仍可用。
    verdict = af.evaluate_account_quota(
        db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash', now=now_ts + 5,
    )
    assert verdict['status'] == 'exhausted'
    other_free = af.evaluate_account_quota(
        db, 'workbuddy_intl', A1, 'hy4flash-free', now=now_ts + 5,
    )
    assert other_free['status'] == 'available'

    # 付费模型触发 Credits exhausted 保持原有 scope=credits（不在面板标 429）。
    paid_entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A2, 'deepseek-v4.1-flash-sg',
        now=now_ts,
        reason='Quota exceeded: 429 Credits exhausted.',
    )
    assert paid_entry['bucket'] == '__credits__'
    assert paid_entry['scope'] == 'credits'
    assert af.list_active_cooldowns(db, engine='workbuddy_intl', account_id=A2) == []


def test_workbuddy_zero_rate_credits_cooldown_auto_clears_when_credits_recover(db, monkeypatch):
    """期间积分恢复 > 0 时，自动解除 0x 模型的 Credits exhausted 冷却，但保留真实频率限制冷却。"""
    import datetime as dt

    tz8 = dt.timezone(dt.timedelta(hours=8))
    now_ts = dt.datetime(2026, 12, 22, 0, 20, 0, tzinfo=tz8).timestamp()
    expected_next_day = dt.datetime(2026, 12, 23, 0, 15, 0, tzinfo=tz8).timestamp()

    current_clock = [now_ts + 1]
    monkeypatch.setattr(af.time, 'time', lambda: current_clock[0])
    monkeypatch.setattr(
        af, 'is_zero_rate_model',
        lambda _db, _eng, _aid, model: model in ('deepseek-v4.1-flash', 'glm-5.3-flash'),
    )

    # 1) deepseek-v4.1-flash 触发 Credits exhausted（冷却至次日 00:15），glm-5.3-flash 触发真实频率限制 429。
    c_entry = af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash',
        now=now_ts, reason='429 Credits exhausted.',
    )
    assert c_entry['until'] == pytest.approx(expected_next_day)
    af.mark_account_exhausted(
        db, 'workbuddy_intl', A1, 'glm-5.3-flash',
        now=now_ts, reset_at=now_ts + 7200,
        reason="429 usage exceeds frequency limit, your usage will reset at 2026-12-22 02:20:00 UTC+8",
    )
    assert len(af.list_active_cooldowns(db, engine='workbuddy_intl', account_id=A1)) == 2

    # 2) 实时卡片传入 credits_remaining > 0（尚未落库）时，evaluate_account_quota 即时放行积分受限模型。
    live_verdict = af.evaluate_account_quota(
        db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash',
        card={'logged_in': True, 'display_mode': 'credits', 'credits_remaining': 50.0, 'observed_at': now_ts + 30},
        now=now_ts + 30,
    )
    assert live_verdict['status'] == 'available'

    # 3) 快照落库记录积分回血 > 0 后，deepseek-v4.1-flash 冷却自动提前清除，glm-5.3-flash 真实频控仍保留。
    current_clock[0] = now_ts + 60
    af.record_credit_quota_snapshot(db, 'workbuddy_intl', A1, {
        'logged_in': True, 'display_mode': 'credits',
        'credits_remaining': 50.0, 'credits_capacity': 550.0, 'site': 'International',
    }, now=now_ts + 60)

    rows = af.list_active_cooldowns(db, engine='workbuddy_intl', account_id=A1)
    assert [r['bucket'] for r in rows] == ['glm-5.3-flash']
    assert af.get_account_cooldown(db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash', now=now_ts + 61) is None
    assert af.evaluate_account_quota(
        db, 'workbuddy_intl', A1, 'deepseek-v4.1-flash', now=now_ts + 61,
    )['status'] == 'available'
    assert af.evaluate_account_quota(
        db, 'workbuddy_intl', A1, 'glm-5.3-flash', now=now_ts + 61,
    )['status'] == 'exhausted'
