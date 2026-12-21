"""单账号按需实时额度探测的能力表、路由隔离、单飞保护与出口回退测试。"""
from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import engine_accounts as ea, http_routes, usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture(autouse=True)
def _private_auth_mode(monkeypatch):
    """本组路由测试按内网免登模式运行，避免宿主环境密码模式干扰。"""
    monkeypatch.setenv("HUB_ACCESS_MODE", "private")


@pytest.fixture
def hub(monkeypatch, tmp_path):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *args, **kwargs: False)
    db = HubDatabase(tmp_path / "db")
    inspector = usage_core.QuotaInspector(LocalExitProxyRouter(), db)
    yield db, inspector, tmp_path
    db.close()


def test_supports_live_quota_query_table():
    supported = {
        "agy", "codex", "claude", "kimi", "glm", "droid",
        "workbuddy", "workbuddy_intl", "muse",
    }
    assert usage_core.LIVE_QUOTA_ENGINES == frozenset(supported)
    for engine in supported:
        assert usage_core.supports_live_quota_query(engine) is True
    for engine in ("pi", "openclaw", "deepseek", "custom-provider", "", None):
        assert usage_core.supports_live_quota_query(engine) is False


def test_local_cards_mark_live_query_supported(hub):
    _, inspector, _ = hub
    assert inspector._local_card("codex")["live_query_supported"] is True
    assert inspector._local_card("workbuddy_intl")["live_query_supported"] is True
    assert inspector._local_card("pi")["live_query_supported"] is False
    assert inspector._local_card("openclaw")["live_query_supported"] is False
    assert inspector._local_card("deepseek")["live_query_supported"] is False


@pytest.mark.parametrize("engine,adapter", [
    ("codex", "_inspect_codex_quota"),
    ("claude", "_inspect_claude_quota"),
    ("kimi", "_inspect_kimi_quota"),
    ("workbuddy", "_inspect_workbuddy_quota"),
    ("workbuddy_intl", "_inspect_workbuddy_intl_quota"),
])
def test_engine_account_live_query_routes_with_bound_account(hub, monkeypatch, engine, adapter):
    db, inspector, _ = hub
    account = ea.change(db, engine, name="备用账号")["items"][-1]["id"]
    ea.change(db, engine, activate=account)
    seen: list[tuple[str, Path, bool | None]] = []

    if engine == "kimi":
        async def fake(home):
            seen.append((ea.active(db, engine), Path(home), None))
            return {
                "engine": engine, "logged_in": True, "windows": [{"label": "5 小时窗口", "used_pct": 12.0}],
                "source": "官方实时配额",
            }
    else:
        async def fake(home, force=False):
            seen.append((ea.active(db, engine), Path(home), force))
            return {
                "engine": engine, "logged_in": True, "windows": [{"label": "5 小时窗口", "used_pct": 12.0}],
                "source": "官方实时配额",
            }

    monkeypatch.setattr(inspector, adapter, fake)
    inspector.snapshot.updated = 123
    result = asyncio.run(inspector.inspect_engine_account(
        engine, account=account, force=True, model="test-model"))

    expected_home = ea.home(engine, account, ea._default_home(engine))
    assert seen == [(account, expected_home, None if engine == "kimi" else True)]
    assert result["ok"] is True
    assert result["engine"] == engine
    assert result["account"] == account
    assert result["error"] is None
    assert result["card"]["live_query_supported"] is True
    assert result["card"]["windows"][0]["label"] == "5 小时窗口"
    # 活跃账号探测完成后必须失效短快照，避免继续读取过期的 60 秒缓存。
    assert inspector.snapshot.updated == 0


def test_workbuddy_and_intl_site_homes_are_isolated(hub, monkeypatch):
    db, inspector, _ = hub
    china = ea.change(db, "workbuddy", name="国内站")["items"][-1]["id"]
    intl = ea.change(db, "workbuddy_intl", name="国际站")["items"][-1]["id"]
    assert china != intl
    seen: list[tuple[str, str, str]] = []

    async def fake(home, force=False):
        engine = "workbuddy_intl" if Path(home).name == intl else "workbuddy"
        seen.append((engine, ea.active(db, engine), Path(home).name))
        return {"engine": engine, "logged_in": True, "windows": [{"label": "周期额度", "used_pct": 5.0}]}

    monkeypatch.setattr(inspector, "_inspect_workbuddy_quota", fake)
    monkeypatch.setattr(inspector, "_inspect_workbuddy_intl_quota", fake)

    async def run():
        cn_result = await inspector.inspect_engine_account("workbuddy", account=china)
        intl_result = await inspector.inspect_engine_account("workbuddy_intl", account=intl)
        return cn_result, intl_result

    cn_result, intl_result = asyncio.run(run())
    assert cn_result["ok"] and cn_result["account"] == china
    assert intl_result["ok"] and intl_result["account"] == intl
    assert seen == [("workbuddy", china, china), ("workbuddy_intl", intl, intl)]
    assert cn_result["card"]["live_query_supported"] is True
    assert intl_result["card"]["live_query_supported"] is True


def test_agy_live_query_delegates_to_query_agy_quota_now(hub, monkeypatch):
    db, inspector, _ = hub
    account = ea.change(db, "agy", name="备用")["items"][-1]["id"]
    ea.change(db, "agy", activate=account)
    seen: list[tuple[str | None, str | None, str]] = []

    async def fake_query(model=None, account=None):
        seen.append((model, account, ea.active(db, "agy")))
        return {
            "ok": True, "error": None, "queried_model": model,
            "quota": {
                "engine": "agy", "logged_in": True, "updated_at": 1,
                "windows": [{"label": "5 小时窗口", "used_pct": 9.0}],
            },
        }

    monkeypatch.setattr(inspector, "query_agy_quota_now", fake_query)
    result = asyncio.run(inspector.inspect_engine_account(
        "agy", account=account, model="gemini-2.5-pro"))

    assert seen == [("gemini-2.5-pro", account, account)]
    assert result["ok"] is True
    assert result["engine"] == "agy"
    assert result["account"] == account
    assert result["card"]["live_query_supported"] is True
    assert result["card"]["windows"][0]["used_pct"] == 9.0


def test_inspect_engine_account_single_flight_same_account(hub, monkeypatch):
    db, inspector, _ = hub
    account = ea.change(db, "codex", name="单飞账号")["items"][-1]["id"]
    started = asyncio.Event()
    release = asyncio.Event()
    calls: list[str] = []

    async def fake(home, force=False):
        calls.append(ea.active(db, "codex"))
        started.set()
        await release.wait()
        return {"engine": "codex", "logged_in": True, "windows": [{"label": "5 小时窗口", "used_pct": 1.0}]}

    monkeypatch.setattr(inspector, "_inspect_codex_quota", fake)

    async def run():
        first = asyncio.create_task(inspector.inspect_engine_account("codex", account=account))
        await asyncio.wait_for(started.wait(), 2)
        second = asyncio.create_task(inspector.inspect_engine_account("codex", account=account))
        await asyncio.sleep(0.02)
        assert calls == [account]
        release.set()
        results = await asyncio.gather(first, second)
        assert len(calls) == 1
        assert all(item["ok"] and item["account"] == account for item in results)

    asyncio.run(run())


def test_inspect_engine_account_different_accounts_do_not_block(hub, monkeypatch):
    db, inspector, _ = hub
    first_account = ea.change(db, "codex", name="账号甲")["items"][-1]["id"]
    second_account = ea.change(db, "codex", name="账号乙")["items"][-1]["id"]
    assert first_account != second_account
    started = {first_account: asyncio.Event(), second_account: asyncio.Event()}
    release = asyncio.Event()
    seen: list[str] = []

    async def fake(home, force=False):
        account = ea.active(db, "codex")
        seen.append(account)
        started[account].set()
        await release.wait()
        return {"engine": "codex", "logged_in": True, "windows": [{"label": "5 小时窗口", "used_pct": 2.0}]}

    monkeypatch.setattr(inspector, "_inspect_codex_quota", fake)

    async def run():
        first = asyncio.create_task(inspector.inspect_engine_account("codex", account=first_account))
        second = asyncio.create_task(inspector.inspect_engine_account("codex", account=second_account))
        # 两个不同账号必须同时进入底层探测，互不阻塞。
        await asyncio.wait_for(asyncio.gather(
            started[first_account].wait(), started[second_account].wait()), 2)
        assert set(seen) == {first_account, second_account}
        release.set()
        results = await asyncio.gather(first, second)
        assert all(item["ok"] for item in results)
        assert {item["account"] for item in results} == {first_account, second_account}

    asyncio.run(run())


@pytest.mark.parametrize("engine", ["deepseek", "pi", "openclaw"])
def test_unsupported_engine_returns_chinese_error(hub, engine):
    _, inspector, _ = hub
    result = asyncio.run(inspector.inspect_engine_account(engine))
    assert result["ok"] is False
    assert result["engine"] == engine
    assert result["error"] == "该引擎不支持按需额度探测"
    assert "不支持" in result["error"]


def test_probe_exit_id_uses_account_and_default_fallback(hub, monkeypatch):
    db, inspector, _ = hub
    monkeypatch.setattr(usage_core.gb, "binding", lambda db, engine: None)
    seen: list[tuple[str, str]] = []

    def fake_account_exit(db, engine, account=""):
        seen.append((engine, account))
        return "acct_exit"

    monkeypatch.setattr(ea, "account_exit_id", fake_account_exit)
    assert inspector._probe_exit_id("workbuddy", "acct-1") == "acct_exit"
    assert seen == [("workbuddy", "acct-1")]

    monkeypatch.setattr(ea, "active", lambda db, engine: "active-x")
    assert inspector._probe_exit_id("workbuddy") == "acct_exit"
    assert seen[-1] == ("workbuddy", "active-x")
    # 非 WorkBuddy 且未绑定渠道时保持工具默认出口。
    assert inspector._probe_exit_id("kimi") == "oracle_sg"
    assert inspector._probe_exit_id("glm") == "oracle_sg"


def test_kimi_and_glm_quota_use_probe_exit_id(hub, monkeypatch):
    db, inspector, tmp_path = hub
    monkeypatch.setattr(usage_core, "inspect_kimi_local_auth", lambda home, db=None: {
        "logged_in": True, "mode": "oauth", "token": "tok", "account": "",
        "base_url": "https://api.kimi.com/coding/v1",
    })
    monkeypatch.setattr(usage_core, "get_glm_config", lambda db, include_secret=False: {
        "has_key": True, "api_key": "key", "masked_key": "key***", "site": "cn",
        "quota_url": "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
    })
    exits: list[str] = []

    async def fake_request(exit_id, method, url, **kwargs):
        exits.append(exit_id)
        if "kimi" in url:
            return httpx.Response(200, json={
                "limits": [{"name": "5 小时窗口", "detail": {"limit": 100, "used": 10}}],
            })
        return httpx.Response(200, json={
            "data": {"limits": [{"type": "TIME_LIMIT", "name": "5 小时窗口", "percentage": 10}]},
        })

    monkeypatch.setattr(inspector, "_quota_request", fake_request)

    # 未配置固定出口时回退默认 oracle_sg。
    assert inspector._probe_exit_id("kimi") == "oracle_sg"
    assert inspector._probe_exit_id("glm") == "oracle_sg"
    asyncio.run(inspector._inspect_kimi_quota(tmp_path))
    asyncio.run(inspector._inspect_glm_quota())
    assert exits == ["oracle_sg", "oracle_sg"]

    # 配置出口后必须尊重 _probe_exit_id 返回的出口。
    custom = iter(["exit_kimi", "exit_glm"])
    monkeypatch.setattr(inspector, "_probe_exit_id", lambda engine, account=None: next(custom))
    asyncio.run(inspector._inspect_kimi_quota(tmp_path))
    asyncio.run(inspector._inspect_glm_quota())
    assert exits[-2:] == ["exit_kimi", "exit_glm"]


def _api_client(hub, monkeypatch):
    """构造实时额度 HTTP 路由客户端，并返回可替换探测器的运行器。"""
    db, inspector, _tmp = hub
    runner = ThreadRunManager(db, inspector.exit_router)
    monkeypatch.setattr(runner, "inspect_engines_status", AsyncMock(return_value=[]))
    app = http_routes.build_api_app(db, inspector.exit_router, runner)
    client = TestClient(
        app, headers={"X-Real-IP": "100.127.255.255"}, client=("127.0.0.1", 50001),
    )
    return client, runner


@pytest.mark.parametrize("engine", ["codex", "claude", "kimi", "workbuddy", "workbuddy_intl", "agy"])
def test_live_quota_http_route_for_each_supported_engine(hub, monkeypatch, engine):
    """通用按需查额路由强制实时探测指定账号，并在该账号上下文补充预测。"""
    db, _inspector, _tmp = hub
    account = ea.change(db, engine, name="实时查额")["items"][-1]["id"]
    client, runner = _api_client(hub, monkeypatch)
    model = "gemini-2.5-pro" if engine == "agy" else "test-model"
    forecast_context = []
    expected_account = account

    async def fake_inspect(requested_engine, *, account=None, force=False, model=None):
        assert requested_engine == engine and account == expected_account
        assert force is True and model == ("gemini-2.5-pro" if engine == "agy" else "test-model")
        return {
            "ok": True, "engine": engine, "account": account, "error": None,
            "card": {"engine": engine, "logged_in": True, "windows": [{"label": "5h", "used_pct": 7.0}]},
        }

    def fake_forecasts(_db, cards):
        forecast_context.append(ea.active(db, engine))
        return [{**cards[0], "forecasts": [{"window": "5h", "method": "insufficient"}]}], None

    monkeypatch.setattr(runner.quota_inspector, "inspect_engine_account", fake_inspect)
    monkeypatch.setattr(http_routes, "attach_quota_forecasts", fake_forecasts)
    events = []
    monkeypatch.setattr(runner, "broadcast_global", events.append)
    response = client.post(f"/api/usage/{engine}/quota-query", json={"account": account, "model": model})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["ok"] is True and payload["engine"] == engine and payload["account"] == account
    assert payload["quota"] == payload["card"]
    assert payload["quota"]["forecasts"][0]["method"] == "insufficient"
    assert forecast_context == [account]
    assert events and events[-1]["type"] == "usage_quotas_refreshed"


def test_live_quota_http_rejects_unsupported_engine_and_missing_account(hub, monkeypatch):
    """不支持引擎与不存在账号均明确拒绝，不触发底层探测。"""
    db, _inspector, _tmp = hub
    client, runner = _api_client(hub, monkeypatch)
    probe = AsyncMock()
    monkeypatch.setattr(runner.quota_inspector, "inspect_engine_account", probe)
    unsupported = client.post("/api/usage/deepseek/quota-query", json={})
    assert unsupported.status_code == 400
    assert "不支持" in unsupported.text
    missing = client.post("/api/usage/codex/quota-query", json={"account": "missing"})
    assert missing.status_code == 400
    probe.assert_not_awaited()


def test_agy_live_quota_http_validates_model(hub, monkeypatch):
    """AGY 继续执行官方模型白名单校验。"""
    client, runner = _api_client(hub, monkeypatch)
    probe = AsyncMock()
    monkeypatch.setattr(runner.quota_inspector, "inspect_engine_account", probe)
    response = client.post("/api/usage/agy/quota-query", json={"model": "../bad model"})
    assert response.status_code == 422
    probe.assert_not_awaited()


def test_legacy_agy_query_alias_uses_generic_logic(hub, monkeypatch):
    """旧 AGY 路由转调通用逻辑，并保持 ok / quota / error 字段兼容。"""
    db, _inspector, _tmp = hub
    account = ea.change(db, "agy", name="AGY 兼容")["items"][-1]["id"]
    client, runner = _api_client(hub, monkeypatch)
    seen = {}

    async def fake_inspect(engine, *, account=None, force=False, model=None):
        seen.update(engine=engine, account=account, force=force, model=model)
        return {
            "ok": True, "engine": engine, "account": account, "error": None,
            "card": {"engine": "agy", "logged_in": True, "windows": []},
        }

    monkeypatch.setattr(runner.quota_inspector, "inspect_engine_account", fake_inspect)
    monkeypatch.setattr(http_routes, "attach_quota_forecasts", lambda _db, cards: (cards, None))
    response = client.post("/api/usage/agy-query", json={"account": account, "model": "gemini-2.5-pro"})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["ok"] is True and payload["error"] is None
    assert payload["quota"] == payload["card"]
    assert payload["account"] == account and payload["queried_model"] == "gemini-2.5-pro"
    assert seen == {"engine": "agy", "account": account, "force": True, "model": "gemini-2.5-pro"}


def test_agy_unbound_quota_ignores_account_west_exit(hub, monkeypatch):
    """AGY 未绑定渠道时固定 oracle_sg，不复用账号级 vmrack_us 慢出口。"""
    db, inspector, _ = hub
    monkeypatch.setattr(usage_core.gb, "binding", lambda _db, _engine: None)
    monkeypatch.setattr(ea, "account_exit_id", lambda *_args: "vmrack_us")
    seen = []

    async def fake_probe(_router, _home, *, model, db, exit_id):
        seen.append((model, exit_id))
        return {"ok": True, "windows": [{"window": "5h", "used_pct": 8.0}]}

    monkeypatch.setattr(usage_core, "probe_agy_quota_interactive", fake_probe)
    result = asyncio.run(inspector.query_agy_quota_now(model="gemini-test"))

    assert result["ok"] is True
    assert seen == [("gemini-test", "oracle_sg")]
    # 绑定渠道后仍使用渠道有效出口。
    monkeypatch.setattr(usage_core.gb, "binding", lambda _db, _engine: {"id": "binding"})
    monkeypatch.setattr(usage_core.gb, "effective_exit", lambda *_args: "channel_exit")
    assert inspector._probe_exit_id("agy") == "channel_exit"


def test_agy_single_account_query_has_twenty_second_timeout(hub, monkeypatch):
    """单账号实时查额整体超时后返回明确文案并记录账号失败时间。"""
    db, inspector, _ = hub
    monkeypatch.setattr(usage_core, "AGY_QUOTA_QUERY_TIMEOUT_SECONDS", 0.01)

    async def slow_probe(*_args, **_kwargs):
        await asyncio.sleep(1.0)
        return {"ok": True, "windows": []}

    monkeypatch.setattr(usage_core, "probe_agy_quota_interactive", slow_probe)
    result = asyncio.run(inspector.query_agy_quota_now())

    assert result["ok"] is False and result["error"] == "AGY 配额查询超时"
    assert ea.active(db, "agy") in inspector._agy_query_failed_at


def test_agy_manual_query_bypasses_failure_cooldown_and_success_clears_it(hub, monkeypatch):
    """失败冷却只抑制自动预刷，手动查额仍执行且成功后清除冷却。"""
    db, inspector, _ = hub
    account = ea.active(db, "agy")
    inspector._agy_query_failed_at[account] = usage_core.time.monotonic()
    probe = AsyncMock(return_value={"ok": True, "windows": [{"window": "5h", "used_pct": 3.0}]})
    monkeypatch.setattr(usage_core, "probe_agy_quota_interactive", probe)

    result = asyncio.run(inspector.query_agy_quota_now())

    assert result["ok"] is True
    probe.assert_awaited_once()
    assert account not in inspector._agy_query_failed_at
