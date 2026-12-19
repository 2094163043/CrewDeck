"""单引擎单飞额度刷新、只读缓存与事件循环去阻塞回归测试。"""
from __future__ import annotations

import asyncio
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.swr import Snapshot


@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


def _build_app(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    monkeypatch.setattr(router, 'list_exits_with_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(gb, 'usage_gateways_snapshot', AsyncMock(return_value={}))
    app = build_api_app(db, router, runner)
    return db, app, router, runner


def test_get_tailai_home_memoizes_and_tracks_env(monkeypatch, tmp_path):
    calls: list[str] = []

    class FakePwd:
        @staticmethod
        def getpwnam(name):
            calls.append(name)
            return SimpleNamespace(pw_dir='/tmp/tailai-home')

    monkeypatch.setattr(usage_core, 'pwd', FakePwd)
    monkeypatch.setattr(usage_core.hub_config, 'is_desktop_local_mode', lambda: False)
    usage_core._TAILAI_HOME_CACHE.clear()
    try:
        first = usage_core._get_tailai_home()
        second = usage_core._get_tailai_home()
        assert first == second == Path('/tmp/tailai-home')
        assert calls == ['tailai']
    finally:
        usage_core._TAILAI_HOME_CACHE.clear()

    monkeypatch.setattr(usage_core.hub_config, 'is_desktop_local_mode', lambda: True)
    monkeypatch.setenv('HUB_CLI_HOME_DIR', str(tmp_path / 'home-a'))
    assert usage_core._get_tailai_home() == (tmp_path / 'home-a').resolve()
    monkeypatch.setenv('HUB_CLI_HOME_DIR', str(tmp_path / 'home-b'))
    assert usage_core._get_tailai_home() == (tmp_path / 'home-b').resolve()
    usage_core._TAILAI_HOME_CACHE.clear()


def test_cards_carry_updated_at_and_last_used_at_with_billing_index(tmp_path):
    db = HubDatabase(tmp_path / 'db')
    try:
        thread = db.create_thread('时间戳', str(tmp_path), 'agy', 'gemini-test')
        with db._lock, db._connect() as conn:
            rows = [
                ('assistant', 'agy', 'ok', 100.0, 0, ''),
                ('assistant', 'agy', 'ok', 200.0, 0, ''),
                ('assistant', 'codex', 'ok', 50.0, 0, ''),
                ('assistant', 'agy', 'ok', 999.0, 1, ''),
                ('user', 'agy', 'ok', 888.0, 0, ''),
                ('assistant', 'agy', 'ok', 777.0, 0, 'pc_imported'),
            ]
            for role, engine, status, created_at, inherited, exit_id in rows:
                conn.execute(
                    "INSERT INTO messages (thread_id, role, engine, model, content, status, "
                    "created_at, inherited, exit_id) VALUES (?, ?, ?, ?, 'ok', ?, ?, ?, ?)",
                    (thread['id'], role, engine, 'm', status, created_at, inherited, exit_id),
                )
        inspector = usage_core.QuotaInspector(None, db)
        usage = inspector._last_used_at_by_engine()
        assert usage['agy'] == 200.0
        assert usage['codex'] == 50.0

        with db._lock, db._connect() as conn:
            plan = ' '.join(
                str(row[3]) for row in conn.execute(
                    "EXPLAIN QUERY PLAN SELECT engine, MAX(created_at) AS last_used_at "
                    "FROM messages WHERE inherited=0 AND role='assistant' "
                    "AND exit_id!='pc_imported' GROUP BY engine"
                ).fetchall()
            )
        assert 'idx_messages_billing' in plan

        cards = inspector._attach_quota_timestamps([
            {'engine': 'agy', 'windows': []},
            {'engine': 'codex', 'updated_at': 123, 'windows': []},
        ])
        assert isinstance(cards[0]['updated_at'], float) and cards[0]['updated_at'] > 0
        assert cards[0]['last_used_at'] == 200.0
        assert cards[1]['updated_at'] == 123.0
        assert cards[1]['last_used_at'] == 50.0
    finally:
        db.close()


def test_refresh_engine_quota_single_flight_merges_snapshot(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'db')
    try:
        inspector = usage_core.QuotaInspector(LocalExitProxyRouter(), db)
        started, release = asyncio.Event(), asyncio.Event()
        calls: list[tuple] = []

        async def fake_inspect(engine, account=None, *, force=True, model=None):
            calls.append((engine, account, bool(force), model))
            started.set()
            await release.wait()
            return {
                'ok': True,
                'engine': engine,
                'account': account,
                'card': {
                    'engine': engine,
                    'windows': [{'label': '5 小时窗口', 'used_pct': 3.0}],
                    'updated_at': 111.0,
                },
            }

        monkeypatch.setattr(inspector, 'inspect_engine_account', fake_inspect)

        async def run():
            first = asyncio.create_task(inspector.refresh_engine_quota('agy', model='gemini-test'))
            await asyncio.wait_for(started.wait(), 2)
            second = asyncio.create_task(inspector.refresh_engine_quota('agy', model='gemini-test'))
            await asyncio.sleep(0.02)
            assert len(calls) == 1
            release.set()
            return await asyncio.gather(first, second)

        first_card, second_card = asyncio.run(run())
        assert len(calls) == 1
        assert calls[0][0] == 'agy' and calls[0][2] is True and calls[0][3] == 'gemini-test'
        assert first_card['updated_at'] == second_card['updated_at'] == 111.0
        assert 'last_used_at' in first_card

        snapshot = inspector.snapshot
        assert isinstance(snapshot.value, list)
        merged = next(card for card in snapshot.value if card.get('engine') == 'agy')
        assert merged['updated_at'] == 111.0
        assert merged['windows'][0]['used_pct'] == 3.0
        persisted = db.get_setting('swr_quotas')
        persisted_card = next(card for card in persisted['value'] if card.get('engine') == 'agy')
        assert persisted_card['updated_at'] == 111.0

        # WorkBuddy 等多账号引擎传入 account 时只刷新该账号。
        second_account = ea.change(db, 'workbuddy', name='拍档乙')['items'][-1]['id']
        seen: list[tuple] = []

        async def fake_inspect_account(engine, account=None, *, force=True, model=None):
            seen.append((engine, account, bool(force), model))
            return {
                'ok': True,
                'engine': engine,
                'account': account,
                'card': {'engine': engine, 'windows': [], 'updated_at': 222.0},
            }

        monkeypatch.setattr(inspector, 'inspect_engine_account', fake_inspect_account)
        before_refresh = time.time()
        card = asyncio.run(inspector.refresh_engine_quota('workbuddy', account=second_account))
        assert seen == [('workbuddy', second_account, True, None)]
        assert card['account_id'] == second_account
        assert card['updated_at'] >= before_refresh
    finally:
        db.close()


def test_refresh_engine_quota_cooldown_and_global_concurrency(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'db')
    try:
        inspector = usage_core.QuotaInspector(None, db)
        active = 0
        peak = 0
        calls: list[tuple] = []
        started, release = asyncio.Event(), asyncio.Event()

        async def fake_inspect(engine, account=None, *, force=True, model=None):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            calls.append((engine, account, model))
            if len(calls) >= 2:
                started.set()
            try:
                await release.wait()
            finally:
                active -= 1
            return {
                'ok': True,
                'engine': engine,
                'account': account,
                'card': {'engine': engine, 'windows': [], 'updated_at': 1.0},
            }

        monkeypatch.setattr(inspector, 'inspect_engine_account', fake_inspect)

        async def run():
            tasks = [
                asyncio.create_task(inspector.refresh_engine_quota('agy', model=f'gemini-m{i}'))
                for i in range(4)
            ]
            await asyncio.wait_for(started.wait(), 2)
            await asyncio.sleep(0.05)
            assert peak <= 2
            assert len(calls) == 2
            release.set()
            cards = await asyncio.gather(*tasks)
            assert peak <= 2
            assert len(calls) == 4
            cached = await inspector.refresh_engine_quota('agy', model='gemini-m0')
            assert cached['updated_at'] == cards[0]['updated_at']
            assert len(calls) == 4

        asyncio.run(run())
    finally:
        db.close()


def test_read_cached_snapshot_never_triggers_background_refresh(monkeypatch, tmp_path):
    async def run_snapshot():
        calls: list[int] = []

        async def refresh():
            calls.append(1)
            return ['fresh']

        snap = Snapshot('read_cache', 60)
        snap.value = ['cached']
        snap.updated = time.time() - 999
        got = await snap.get(lambda: ['placeholder'], refresh, auto_refresh=False)
        assert got == ['cached']
        assert calls == []
        assert snap.task is None

        cold = Snapshot('cold_start', 60)
        got_cold = await cold.get(lambda: ['placeholder'], refresh, auto_refresh=False)
        assert got_cold == ['fresh']
        assert calls == [1]

    asyncio.run(run_snapshot())

    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'db')
    try:
        inspector = usage_core.QuotaInspector(None, db)
        refresh_calls: list[bool] = []

        async def fake_refresh(force):
            refresh_calls.append(bool(force))
            return [dict(engine='agy', windows=[], updated_at=55.0)]

        monkeypatch.setattr(inspector, '_refresh_quotas', fake_refresh)

        async def run_quotas():
            first = await inspector.get_all_quotas(force=False)
            assert len(refresh_calls) == 1
            assert first[0]['updated_at'] == 55.0
            assert 'last_used_at' in first[0]
            inspector.snapshot.updated = time.time() - 999
            second = await inspector.get_all_quotas(force=False)
            assert len(refresh_calls) == 1
            assert second[0]['updated_at'] == 55.0
            cached = await inspector.get_cached_quotas()
            assert len(refresh_calls) == 1
            assert cached[0]['updated_at'] == 55.0
            assert inspector.snapshot.task is None or inspector.snapshot.task.done()

        asyncio.run(run_quotas())
    finally:
        db.close()


def test_prefetch_quotas_only_refreshes_current_engine_and_broadcasts(monkeypatch, tmp_path):
    db, app, _router, runner = _build_app(monkeypatch, tmp_path)
    try:
        calls: list[tuple] = []
        broadcasts: list[dict] = []
        done = asyncio.Event()

        async def fake_refresh(engine, *, model=None, account=None):
            calls.append((engine, model, account))
            return {
                'engine': engine,
                'account_id': account,
                'windows': [],
                'updated_at': 321.0,
                'last_used_at': None,
            }

        monkeypatch.setattr(runner.quota_inspector, 'refresh_engine_quota', fake_refresh)
        all_quotas = AsyncMock(side_effect=AssertionError('prefetch 不得触发全引擎强刷'))
        monkeypatch.setattr(runner.quota_inspector, 'get_all_quotas', all_quotas)

        def capture(event):
            broadcasts.append(dict(event))
            if event.get('type') == 'usage_quota_updated':
                done.set()

        monkeypatch.setattr(runner, 'broadcast_global', capture)
        runner.on_turn_done_hook = app.state.schedule_quota_prefetch
        expected_account = ea.active(db, 'agy')

        async def run():
            runner.on_turn_done_hook('agy', 'gemini-2.5-pro')
            await asyncio.wait_for(done.wait(), 3)
            await app.state.stop_quota_prefetch()

        asyncio.run(run())
        assert calls == [('agy', 'gemini-2.5-pro', expected_account)]
        assert any(
            event.get('type') == 'usage_quota_updated'
            and event.get('engine') == 'agy'
            and event.get('card', {}).get('updated_at') == 321.0
            for event in broadcasts
        )
        all_quotas.assert_not_awaited()
    finally:
        db.close()


def test_post_usage_quotas_refresh_contract(monkeypatch, tmp_path):
    db, app, _router, runner = _build_app(monkeypatch, tmp_path)
    try:
        second_account = ea.change(db, 'codex', name='第二号')['items'][-1]['id']
        seen: list[tuple] = []
        broadcasts: list[dict] = []

        async def fake_refresh(engine, *, model=None, account=None):
            seen.append((engine, model, account))
            return {
                'engine': engine,
                'account_id': account or ea.active(db, engine),
                'windows': [],
                'updated_at': 456.0,
                'last_used_at': 12.0,
            }

        monkeypatch.setattr(runner.quota_inspector, 'refresh_engine_quota', fake_refresh)
        monkeypatch.setattr(runner, 'broadcast_global', lambda event: broadcasts.append(dict(event)))

        async def run():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://localhost') as client:
                response = await client.post(
                    '/api/usage/quotas/refresh',
                    json={'engine': 'codex', 'account': second_account, 'model': 'gpt-5'},
                )
                assert response.status_code == 200, response.text
                payload = response.json()
                assert payload['ok'] is True
                assert payload['engine'] == 'codex'
                assert payload['card']['updated_at'] == 456.0
                assert payload['updated_at'] == 456.0
                assert payload['last_used_at'] == 12.0
                assert seen == [('codex', 'gpt-5', second_account)]
                assert broadcasts[-1] == {
                    'type': 'usage_quota_updated',
                    'engine': 'codex',
                    'card': payload['card'],
                }
                bad = await client.post('/api/usage/quotas/refresh', json={'engine': 'nope'})
                assert bad.status_code == 400
                bad_model = await client.post(
                    '/api/usage/quotas/refresh',
                    json={'engine': 'agy', 'model': 'bad-model-xyz'},
                )
                assert bad_model.status_code == 400
                assert seen == [('codex', 'gpt-5', second_account)]
                good_model = await client.post(
                    '/api/usage/quotas/refresh',
                    json={'engine': 'agy', 'model': 'gemini-2.5-pro'},
                )
                assert good_model.status_code == 200, good_model.text
                assert seen[-1] == ('agy', 'gemini-2.5-pro', None)

        asyncio.run(run())
    finally:
        db.close()


def test_cached_detail_runs_db_reads_off_event_loop(monkeypatch, tmp_path):
    db, app, _router, _runner = _build_app(monkeypatch, tmp_path)
    try:
        thread = db.create_thread('详情去阻塞', str(tmp_path), 'agy', 'gemini-test')
        main_thread = threading.get_ident()
        seen: dict[str, int] = {}
        entered, release = threading.Event(), threading.Event()
        original = db.thread_revision

        def blocking_thread_revision(thread_id):
            seen['thread'] = threading.get_ident()
            entered.set()
            release.wait(2)
            return original(thread_id)

        monkeypatch.setattr(db, 'thread_revision', blocking_thread_revision)
        beats = {'count': 0}

        async def heartbeat():
            while not release.is_set():
                await asyncio.sleep(0.01)
                beats['count'] += 1

        async def run():
            beat_task = asyncio.create_task(heartbeat())
            try:
                async with httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=app), base_url='http://localhost',
                ) as client:
                    request_task = asyncio.create_task(client.get(f'/api/threads/{thread["id"]}'))
                    await asyncio.wait_for(asyncio.to_thread(entered.wait), 2)
                    await asyncio.sleep(0.08)
                    release.set()
                    return await asyncio.wait_for(request_task, 3)
            finally:
                release.set()
                beat_task.cancel()
                await asyncio.gather(beat_task, return_exceptions=True)

        response = asyncio.run(run())
        assert response.status_code == 200, response.text
        assert seen['thread'] != main_thread
        assert beats['count'] >= 2
    finally:
        db.close()
