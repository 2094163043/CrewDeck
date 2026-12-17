"""上游配额与签到事实优先原则的单元测试。

覆盖 AGY 新周期桶透传、各引擎动态窗口解析/去截断、HTTP 或 CLI 失败透出，
以及 WorkBuddy 远端 today_checked_in=False 清除本地同日领取日期。
"""

from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import agy_quota_probe as agy
from modules import engine_accounts as ea
from modules import usage_core
from modules import workbuddy_checkin as wbmod
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.workbuddy_checkin import WorkBuddyCheckinManager


# ---------------------------------------------------------------------------
# AGY：未知周期桶透传 + 无 5h 窗口仍采信上游
# ---------------------------------------------------------------------------


def test_agy_unknown_buckets_pass_through():
    payload = {'command': {'data': {'groups': [{
        'name': 'Gemini Models',
        'buckets': [
            {'window': 'daily', 'name': '每日上限', 'remaining_fraction': 0.7,
             'reset_time': '2026-12-10T00:00:00Z', 'reset_text': 'in 3 hours'},
            {'window': 'monthly', 'used_pct': 12.5},
        ],
    }]}}}
    parsed = agy.parse_agy_usage_output(json.dumps(payload))
    assert parsed['ok'] is True
    daily, monthly = parsed['windows']
    assert (daily['window'], daily['name'], daily['label']) == ('daily', '每日上限', '每日上限')
    assert daily['used_pct'] == 30.0
    assert daily['reset_at_iso'] == '2026-12-10T00:00:00Z'
    assert daily['reset_text'] == 'in 3 hours'
    assert (monthly['window'], monthly['used_pct']) == ('monthly', 12.5)


def test_agy_credits_only_is_success():
    parsed = agy.parse_agy_usage_output(json.dumps({'response': 'Credits: 88'}))
    assert parsed['ok'] is True and parsed['credits'] == '88'


def test_agy_query_accepts_windows_without_5h(monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    monkeypatch.setattr(
        usage_core, 'probe_agy_quota_interactive',
        AsyncMock(return_value={'ok': True, 'windows': [
            {'window': 'daily', 'label': '每日上限', 'used_pct': 30.0}]}),
    )
    data = asyncio.run(inspector.query_agy_quota_now())
    assert data['ok'] is True
    assert data['quota']['windows'][0]['label'] == '每日上限'


# ---------------------------------------------------------------------------
# Codex：动态窗口名、附加限额与失败回退
# ---------------------------------------------------------------------------


def _codex_auth(home):
    auth = home / '.codex' / 'auth.json'
    auth.parent.mkdir(parents=True, exist_ok=True)
    auth.write_text(json.dumps({'tokens': {'access_token': 'tok'}}), encoding='utf-8')


def test_codex_dynamic_window_labels_and_additional_limits(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    _codex_auth(tmp_path)
    body = {
        'plan_type': 'plus',
        'rate_limit': {
            'primary_window': {'used_percent': 10, 'limit_window_seconds': 18000, 'reset_at': 111},
            'secondary_window': {'used_percent': 20, 'limit_window_seconds': 604800, 'reset_at': 222},
        },
        'additional_rate_limits': {
            'codex-mini': {'used_percent': 30, 'limit_window_seconds': 3600, 'reset_at': 333},
        },
        'credits': {'balance': 42},
    }
    monkeypatch.setattr(inspector, '_quota_request',
                        AsyncMock(return_value=httpx.Response(200, json=body)))
    card = asyncio.run(inspector._inspect_codex_quota(tmp_path))
    assert [w['label'] for w in card['windows']] == ['5 小时窗口', '7 天周限额', 'codex-mini']
    assert [w['used_pct'] for w in card['windows']] == [10.0, 20.0, 30.0]
    assert card['credits'] == '42'
    assert card['source'] == '官方实时配额'


def test_codex_http_failure_marks_stale_snapshot(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    _codex_auth(tmp_path)
    session = tmp_path / '.codex' / 'sessions' / '2026' / '12' / '09' / 'roll.jsonl'
    session.parent.mkdir(parents=True)
    session.write_text(json.dumps({'payload': {'rate_limits': {
        'primary': {'used_percent': 55, 'resets_at': 123}}}}) + '\n', encoding='utf-8')
    monkeypatch.setattr(inspector, '_quota_request',
                        AsyncMock(return_value=httpx.Response(503, json={'error': 'x'})))
    card = asyncio.run(inspector._inspect_codex_quota(tmp_path))
    assert card['source'] == '最近会话快照'
    assert card['stale'] is True
    assert card['windows'][0]['used_pct'] == 55
    assert '503' in card['note'] and '503' in card['error']


# ---------------------------------------------------------------------------
# Claude：动态遍历所有 utilization 窗口
# ---------------------------------------------------------------------------


async def _fake_spawn(*args, **kwargs):
    return SimpleNamespace(returncode=0)


def _claude_auth(home):
    cred = home / '.claude' / '.credentials.json'
    cred.parent.mkdir(parents=True, exist_ok=True)
    cred.write_text(json.dumps({'claudeAiOauth': {
        'accessToken': 'tok', 'subscriptionType': 'max'}}), encoding='utf-8')
    (home / '.claude.json').write_text('{}', encoding='utf-8')


def test_claude_dynamic_utilization_windows(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    _claude_auth(tmp_path)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', _fake_spawn)

    async def fake_probe(proc, timeout):
        return json.dumps({'loggedIn': True, 'email': 'a@b.c', 'subscriptionType': 'max'}).encode()

    monkeypatch.setattr(usage_core, '_probe_output', fake_probe)
    body = {
        'five_hour': {'utilization': 11, 'resets_at': 'r1'},
        'seven_day': {'utilization': 22},
        'seven_day_opus': {'utilization': 33},
        'seven_day_sonnet': {'utilization': 44},
        'seven_day_newmodel': {'utilization': 55},
        'ignored': {'utilization': None},
        'note': 'hello',
    }
    monkeypatch.setattr(inspector, '_quota_request',
                        AsyncMock(return_value=httpx.Response(200, json=body)))
    card = asyncio.run(inspector._inspect_claude_quota(tmp_path))
    assert [w['label'] for w in card['windows']] == [
        '5 小时窗口', '7 天周限额', 'Opus 周限额', 'Sonnet 周限额', 'seven_day_newmodel']
    assert [w['used_pct'] for w in card['windows']] == [11.0, 22.0, 33.0, 44.0, 55.0]


def test_claude_http_error_exposes_status(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    _claude_auth(tmp_path)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', _fake_spawn)

    async def fake_probe(proc, timeout):
        return json.dumps({'loggedIn': True}).encode()

    monkeypatch.setattr(usage_core, '_probe_output', fake_probe)
    monkeypatch.setattr(inspector, '_quota_request',
                        AsyncMock(return_value=httpx.Response(429, json={})))
    card = asyncio.run(inspector._inspect_claude_quota(tmp_path))
    assert card['stale'] is True
    assert '429' in card['note'] and '429' in card['error']


# ---------------------------------------------------------------------------
# Droid：动态遍历分组与周期
# ---------------------------------------------------------------------------


def test_droid_dynamic_groups_and_periods():
    payload = {'limits': {
        'standard': {'fiveHour': {'usedPercent': 10}, 'weekly': {'usedPercent': 20}},
        'newtier': {'biweekly': {'usedPercent': 30, 'windowEnd': '2026-12-10T00:00:00Z'}},
    }}
    rows = usage_core._droid_windows(payload)
    assert [(row['label'], row['used_pct']) for row in rows] == [
        ('Standard · 5 小时窗口', 10), ('Standard · 7 天周限额', 20), ('newtier · biweekly', 30)]
    assert rows[2]['reset_at_iso'] == '2026-12-10T00:00:00Z'


# ---------------------------------------------------------------------------
# Kimi / GLM：去截断 + 上游名称优先 + 失败透出
# ---------------------------------------------------------------------------


def test_kimi_keeps_all_windows_and_upstream_names(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    monkeypatch.setattr(usage_core, 'inspect_kimi_local_auth', lambda home, db=None: {
        'logged_in': True, 'mode': 'oauth', 'token': 'tok', 'account': ''})
    limits = [{'name': f'窗口{i}', 'detail': {'limit': 100, 'used': i + 1}} for i in range(6)]
    # 无名称时按上游周期动态生成，不再写死 7 天周限额。
    limits.append({'window': {'duration': 3, 'timeUnit': 'DAY'}, 'detail': {'limit': 100, 'used': 50}})
    monkeypatch.setattr(inspector, '_quota_request',
                        AsyncMock(return_value=httpx.Response(200, json={'limits': limits})))
    card = asyncio.run(inspector._inspect_kimi_quota(tmp_path))
    assert len(card['windows']) == 7
    assert card['windows'][0]['label'] == '窗口0'
    assert card['windows'][-1]['label'] == '3 天窗口'


def test_kimi_http_error_exposed(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    monkeypatch.setattr(usage_core, 'inspect_kimi_local_auth', lambda home, db=None: {
        'logged_in': True, 'mode': 'oauth', 'token': 'tok', 'account': ''})
    monkeypatch.setattr(inspector, '_quota_request',
                        AsyncMock(return_value=httpx.Response(400, json={})))
    card = asyncio.run(inspector._inspect_kimi_quota(tmp_path))
    assert card['stale'] is True and '400' in card['note'] and '400' in card['error']


def test_kimi_210_usage_ratios_and_reset_times(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    monkeypatch.setattr(usage_core, 'inspect_kimi_local_auth', lambda home, db=None: {
        'logged_in': True, 'mode': 'oauth', 'token': 'tok', 'account': ''})
    body = {'usages': {
        'limit_5h': {'used_ratio': 0.125, 'reset_time': '2026-12-11T05:00:00Z'},
        'limit_7d': {'used_ratio': 25, 'reset_time': '2026-12-17T00:00:00Z'},
        'limit_month_total': {'used_ratio': 50},
        'limit_month_code': {'used_ratio': 75},
    }}
    request = AsyncMock(return_value=httpx.Response(200, json=body))
    monkeypatch.setattr(inspector, '_quota_request', request)

    card = asyncio.run(inspector._inspect_kimi_quota(tmp_path))
    assert [row['label'] for row in card['windows']] == [
        '5 小时窗口', '7 天周限额', '月度总限额', '月度代码限额']
    assert [row['used_pct'] for row in card['windows']] == [12.5, 25.0, 50.0, 75.0]
    assert card['windows'][0]['reset_at_iso'] == '2026-12-11T05:00:00Z'
    assert card['windows'][1]['reset_at_iso'] == '2026-12-17T00:00:00Z'
    assert request.await_args.args[2] == 'https://api.kimi.com/coding/v1/usages'
    assert request.await_args.kwargs['headers']['User-Agent'] == 'kimi-code-cli/2.10.0'


def test_kimi_global_usage_endpoint_and_ratio_normalization(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    monkeypatch.setattr(usage_core, 'inspect_kimi_local_auth', lambda home, db=None: {
        'logged_in': True, 'mode': 'oauth', 'token': 'tok', 'account': '',
        'region': 'global', 'base_url': 'https://api.kimi.ai/coding/v1'})
    body = {'usages': {
        'limit_5h': {'used_ratio': 1, 'reset_time': 'r5h'},
        'limit_7d': {'used_ratio': 100, 'reset_time': 'r7d'},
    }}
    request = AsyncMock(return_value=httpx.Response(200, json=body))
    monkeypatch.setattr(inspector, '_quota_request', request)

    card = asyncio.run(inspector._inspect_kimi_quota(tmp_path))
    assert request.await_args.args[2] == 'https://api.kimi.ai/coding/v1/usages'
    assert [row['used_pct'] for row in card['windows']] == [100.0, 100.0]
    assert [row['reset_at_iso'] for row in card['windows']] == ['r5h', 'r7d']


def test_glm_keeps_all_windows_and_upstream_names(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'glm.db')
    try:
        inspector = usage_core.QuotaInspector(None, db)
        monkeypatch.setattr(usage_core, 'get_glm_config', lambda db, include_secret=False: {
            'has_key': True, 'api_key': 'k', 'site': 'cn', 'masked_key': '***'})
        limits = [{'name': f'窗口{i}', 'percentage': i * 10 + 1} for i in range(6)]
        monkeypatch.setattr(inspector, '_quota_request', AsyncMock(
            return_value=httpx.Response(200, json={'data': {'limits': limits, 'level': 'pro'}})))
        card = asyncio.run(inspector._inspect_glm_quota())
        assert len(card['windows']) == 6
        assert card['windows'][0]['label'] == '窗口0'
        assert card['windows'][-1]['used_pct'] == 51.0
    finally:
        db.close()


def test_glm_http_error_exposed(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'glm.db')
    try:
        inspector = usage_core.QuotaInspector(None, db)
        monkeypatch.setattr(usage_core, 'get_glm_config', lambda db, include_secret=False: {
            'has_key': True, 'api_key': 'k', 'site': 'cn', 'masked_key': '***'})
        monkeypatch.setattr(inspector, '_quota_request',
                            AsyncMock(return_value=httpx.Response(502, json={})))
        card = asyncio.run(inspector._inspect_glm_quota())
        assert card['stale'] is True and '502' in card['note'] and '502' in card['error']
    finally:
        db.close()


# ---------------------------------------------------------------------------
# WorkBuddy 配额：保留全部积分分组 + 失败透出
# ---------------------------------------------------------------------------


def _workbuddy_auth(home):
    return {'logged_in': True, 'access_token': 'tok', 'site': 'China',
            'account': 'acct', 'endpoint': 'https://www.codebuddy.cn'}


def test_workbuddy_keeps_all_credit_groups(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    monkeypatch.setattr(usage_core, 'inspect_workbuddy_local_auth', _workbuddy_auth)
    groups = [{'GroupName': f'积分组{i}', 'CycleTotalCapacity': 100,
               'CycleRemainCapacity': 50, 'CycleUsedCapacity': 50} for i in range(6)]
    monkeypatch.setattr(inspector, '_quota_request', AsyncMock(
        return_value=httpx.Response(200, json={'data': {'CreditGroups': groups}})))
    card = asyncio.run(inspector._inspect_workbuddy_quota(tmp_path))
    assert len(card['credit_groups']) == 6
    # 总积分卡 + 6 个分组窗口，不再截断为 5 个。
    assert len(card['windows']) == 7


def test_workbuddy_billing_error_exposed(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    monkeypatch.setattr(usage_core, 'inspect_workbuddy_local_auth', _workbuddy_auth)
    monkeypatch.setattr(inspector, '_quota_request',
                        AsyncMock(return_value=httpx.Response(500, json={})))
    card = asyncio.run(inspector._inspect_workbuddy_quota(tmp_path))
    assert card['stale'] is True
    assert 'HTTP 500' in card['note'] and 'HTTP 500' in card['error']


# ---------------------------------------------------------------------------
# Muse：缺失时长不伪造 300 分钟、去截断、CLI 失败回退标注 stale
# ---------------------------------------------------------------------------


def test_muse_missing_duration_uses_upstream_name():
    snapshot = {'allowance': {'window': {'name': '自定义窗口', 'usedPercent': 12}}}
    parsed = usage_core.parse_muse_usage_payload(
        snapshot, {'logged_in': True, 'auth_mode': 'oauth'}, returncode=0)
    first = parsed['windows'][0]
    assert first['label'] == '自定义窗口'
    assert 'window' not in first and '5 小时窗口' not in first['label']


def test_muse_raw_windows_not_truncated():
    snapshot = {'windows': [{'name': f'额外{i}', 'usedPercent': float(i)} for i in range(6)]}
    parsed = usage_core.parse_muse_usage_payload(
        snapshot, {'logged_in': True, 'auth_mode': 'oauth'}, returncode=0)
    assert len(parsed['windows']) == 6
    assert parsed['windows'][-1]['label'] == '额外5'


def test_muse_cli_failure_falls_back_with_stale(tmp_path, monkeypatch):
    inspector = usage_core.QuotaInspector(SimpleNamespace(build_cli_env=lambda base, *a, **kw: base))
    auth_file = tmp_path / '.muse' / 'auth.json'
    auth_file.parent.mkdir(parents=True)
    auth_file.write_text('{}', encoding='utf-8')
    monkeypatch.setattr(usage_core, 'inspect_muse_local_auth', lambda home: {
        'logged_in': True, 'auth_mode': 'oauth', 'account': '', 'plan': '',
        'subs_usage': {'window': {'windowDurationMins': 300, 'usedPercent': 10}}})

    async def boom(*args, **kwargs):
        raise OSError('muse boom')

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', boom)
    card = asyncio.run(inspector._inspect_muse_quota(tmp_path, force=True))
    assert card['stale'] is True
    assert 'OSError' in card['note'] and 'OSError' in card['error']
    assert card['windows'] and card['windows'][0]['used_pct'] == 10.0


# ---------------------------------------------------------------------------
# WorkBuddy 签到：远端事实优先
# ---------------------------------------------------------------------------


@pytest.fixture
def wb_sandbox(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(wbmod, '_get_tailai_home', lambda: home)
    auth_dir = home / '.codebuddy'
    auth_dir.mkdir(parents=True)
    (auth_dir / 'auth.json').write_text(json.dumps({
        'auth': {'accessToken': 'wb_test_token_123456', 'domain': 'www.codebuddy.cn'},
        'account': {'uid': 'u-wb-1', 'nickname': '签到测试账号'},
    }), encoding='utf-8')
    db = HubDatabase(tmp_path / 'data' / 'hub.db')
    try:
        yield SimpleNamespace(db=db, home=home)
    finally:
        db.close()


def test_workbuddy_remote_false_clears_local_same_day_claim(wb_sandbox, monkeypatch):
    mgr = WorkBuddyCheckinManager(wb_sandbox.db, LocalExitProxyRouter(port=0))
    today = wbmod._today_cn_str(time.time())
    st = mgr.get_state('default')
    st.update(auto_enabled=True, user_toggled=True, last_claim_date=today,
              today_checked_in=True, daily_credit=100)
    mgr.save_state(st, 'default')

    async def fake_post(url, *, headers, timeout, account_id=None):
        return httpx.Response(200, json={'code': 0, 'data': {
            'active': True, 'today_checked_in': False, 'today_credit': 0}})

    monkeypatch.setattr(mgr, '_post_checkin', fake_post)
    summary = asyncio.run(mgr.query_remote_status(force=True))
    after = mgr.get_state('default')
    assert after['last_claim_date'] == ''
    assert after['today_checked_in'] is False
    assert after['daily_credit'] == 0
    assert summary['today_checked_in'] is False
    assert summary['daily_credit'] == 0


def test_workbuddy_remote_failure_exposed_and_not_cached(wb_sandbox, monkeypatch):
    mgr = WorkBuddyCheckinManager(wb_sandbox.db, LocalExitProxyRouter(port=0))

    async def broken_post(url, *, headers, timeout, account_id=None):
        raise httpx.ConnectError('模拟远端不可达')

    monkeypatch.setattr(mgr, '_post_checkin', broken_post)
    summary = asyncio.run(mgr.query_remote_status(force=True))
    assert summary['stale'] is True
    assert 'ConnectError' in summary['remote_error']
    assert '远端签到状态查询失败' in summary['last_message']
    # 失败态不得写入 5 分钟成功缓存。
    assert 'default' not in mgr._status_cache
