import asyncio
import json
from unittest.mock import AsyncMock

import pytest

from modules import agy_quota_probe, usage_core
from modules.agy_quota_probe import parse_agy_usage_output


def test_official_buckets():
    buckets = [dict(window='weekly', remaining_fraction=1, reset_time='1970-01-01T00:00:00Z'),
               dict(window='5h', remaining_fraction=.956, reset_time='2026-12-01T21:42:21Z')]
    payload = {'command': {'data': {'groups': [{'name': 'Gemini Models', 'buckets': buckets}]}}}
    weekly, short = parse_agy_usage_output(json.dumps(payload))['windows']
    assert weekly['used_pct'] == 0 and 'reset_at_iso' not in weekly
    assert (short['window'], short['used_pct'], short['reset_at_iso']) == ('5h', 4.4, buckets[1]['reset_time'])


def test_failed_query_keeps_snapshot(monkeypatch):
    inspector = usage_core.QuotaInspector(None)
    wins = [{'window': '5h', 'label': 'Gemini 5h', 'used_pct': 4.4}]
    monkeypatch.setattr(usage_core, 'probe_agy_quota_interactive', AsyncMock(side_effect=[
        {'ok': True, 'windows': wins}, {'ok': True, 'windows': []}]))
    good = asyncio.run(inspector.query_agy_quota_now())
    failed = asyncio.run(inspector.query_agy_quota_now())
    assert good['ok'] and not failed['ok'] and failed['quota']['stale']
    assert failed['quota']['windows'] == wins
    assert failed['quota']['updated_at'] == good['quota']['updated_at']


class _FakeAgyProc:
    """替代真实 AGY 子进程，按预设返回码、输出和耗时。"""

    def __init__(self, returncode, output, delay=0.0):
        self.returncode = returncode
        self.output = output
        self.delay = delay
        self.pid = 999999

    async def communicate(self):
        if self.delay:
            await asyncio.sleep(self.delay)
        return self.output.encode('utf-8'), None

    async def wait(self):
        return self.returncode


class _FakeExitRouter:
    def build_cli_env(self, env, _exit_id, *, pty_mode=False):
        return dict(env)


def _install_fake_agy_cli(monkeypatch, outputs):
    """安装假 CLI 子进程并记录每次实际执行的命令。"""
    calls = []

    async def fake_create(*command, **kwargs):
        index = len(calls)
        calls.append(command)
        returncode, output, delay = outputs[index]
        return _FakeAgyProc(returncode, output, delay)

    monkeypatch.setattr(agy_quota_probe.cli_platform, 'resolve_cli_binary', lambda _name: '/fake/agy')
    monkeypatch.setattr(agy_quota_probe.cli_platform, 'prepare_subprocess_command', lambda command, env=None: list(command))
    monkeypatch.setattr(agy_quota_probe.cli_platform, 'ensure_runner_env', lambda env, default_home=None: dict(env))
    monkeypatch.setattr(agy_quota_probe.asyncio, 'create_subprocess_exec', fake_create)
    monkeypatch.setattr(agy_quota_probe, 'pwd', None)
    return calls


def _run_probe_in_directory(tmp_path):
    return agy_quota_probe._probe_in_directory(
        _FakeExitRouter(), tmp_path / 'home', 'gemini-test-model', str(tmp_path / 'probe-cwd'),
        exit_id='oracle_sg',
    )


def test_native_usage_json_preferred_and_legacy_fallback(tmp_path, monkeypatch):
    payload = {
        'conversation_id': '',
        'command': {'data': {'groups': [{'name': 'Gemini', 'buckets': [
            {'window': '5h', 'remaining_fraction': 0.9, 'reset_time': '2026-12-16T23:00:00Z'},
        ]}]}},
        'response': 'Gemini 5h quota: 90% remaining',
    }
    calls = _install_fake_agy_cli(monkeypatch, [
        (1, 'Error: unknown command "usage"', 0.0),
        (0, json.dumps(payload), 0.0),
    ])

    result = asyncio.run(_run_probe_in_directory(tmp_path))

    assert result['ok'] is True and result['windows'][0]['used_pct'] == 10.0
    assert calls[0] == ('/fake/agy', 'usage', '--json')
    assert '--model' not in calls[0]
    assert calls[1][:2] == ('/fake/agy', '-p')
    assert '/usage' in calls[1] and '--output-format' in calls[1] and 'json' in calls[1]
    assert '--print-timeout' in calls[1] and '16s' in calls[1]


def test_native_usage_json_response_and_empty_conversation_id():
    parsed = parse_agy_usage_output(json.dumps({'conversation_id': '', 'response': 'AI Credits: 88'}))
    assert parsed['ok'] is True and parsed['credits'] == '88'


def test_headless_timeout_returns_fast_without_pty(tmp_path, monkeypatch):
    calls = _install_fake_agy_cli(monkeypatch, [(None, '', 1.0)])
    reap = AsyncMock()
    monkeypatch.setattr(agy_quota_probe, '_reap', reap)
    monkeypatch.setattr(agy_quota_probe, 'AGY_HEADLESS_TIMEOUT_SECONDS', 0.01)
    monkeypatch.setattr(agy_quota_probe.pty, 'openpty', lambda: (_ for _ in ()).throw(AssertionError('不应进入 PTY')))

    result = asyncio.run(_run_probe_in_directory(tmp_path))

    assert result['ok'] is False and result['error'] == 'AGY 配额查询超时'
    assert len(calls) == 1
    reap.assert_awaited_once()


@pytest.mark.parametrize('error_text,auth_required', [
    ('unauthorized: login required', True),
    ('rate limit exceeded', False),
    ('upstream service unavailable', False),
])
def test_headless_explicit_error_returns_fast_without_pty(tmp_path, monkeypatch, error_text, auth_required):
    payload = {'status': 'ERROR', 'error': error_text}
    calls = _install_fake_agy_cli(monkeypatch, [(0, json.dumps(payload), 0.0)])
    monkeypatch.setattr(agy_quota_probe.pty, 'openpty', lambda: (_ for _ in ()).throw(AssertionError('不应进入 PTY')))

    result = asyncio.run(_run_probe_in_directory(tmp_path))

    assert result['ok'] is False
    assert bool(result.get('auth_required')) is auth_required
    assert len(calls) == 1


def test_same_account_different_model_reuses_single_flight(tmp_path, monkeypatch):
    calls = []

    async def fake_probe(_router, _home, model, *, exit_id=''):
        calls.append((model, exit_id))
        await asyncio.sleep(0.03)
        return {'ok': True, 'queried_model': model}

    monkeypatch.setattr(agy_quota_probe, '_inflight', {})
    monkeypatch.setattr(agy_quota_probe, '_agy_semaphores', {})
    monkeypatch.setattr(agy_quota_probe, '_probe', fake_probe)
    router = _FakeExitRouter()

    async def run():
        return await asyncio.gather(
            agy_quota_probe.probe_agy_quota_interactive(router, tmp_path, 'model-a'),
            agy_quota_probe.probe_agy_quota_interactive(router, tmp_path, 'model-b'),
        )

    results = asyncio.run(run())
    assert calls == [('model-a', 'oracle_sg')]
    assert results[0] == results[1]


def test_agy_probe_semaphore_limits_cold_starts_to_two(tmp_path, monkeypatch):
    active = 0
    max_active = 0
    calls = 0

    async def fake_probe(_router, _home, _model, *, exit_id=''):
        nonlocal active, max_active, calls
        active += 1
        calls += 1
        max_active = max(max_active, active)
        await asyncio.sleep(0.03)
        active -= 1
        return {'ok': True}

    monkeypatch.setattr(agy_quota_probe, '_inflight', {})
    monkeypatch.setattr(agy_quota_probe, '_agy_semaphores', {})
    monkeypatch.setattr(agy_quota_probe, '_probe', fake_probe)
    router = _FakeExitRouter()

    async def run():
        return await asyncio.gather(*(
            agy_quota_probe.probe_agy_quota_interactive(router, tmp_path / str(index), f'model-{index}')
            for index in range(5)
        ))

    results = asyncio.run(run())
    assert all(item['ok'] for item in results)
    assert calls == 5 and max_active == 2
