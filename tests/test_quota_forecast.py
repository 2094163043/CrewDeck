"""5h / 周限额容量预测后端单测。"""
from __future__ import annotations

import datetime
import time

from modules.db import HubDatabase
from modules.quota_forecast import attach_quota_forecasts


def _insert_assistant(
    db: HubDatabase,
    thread_id: str,
    *,
    engine: str,
    model: str,
    input_tokens: int,
    cached_tokens: int,
    output_tokens: int,
    cost_usd: float,
    created_at: float,
) -> None:
    with db._lock, db._connect() as conn:
        conn.execute(
            """
            INSERT INTO messages (
                thread_id, role, engine, model, content, status,
                input_tokens, cached_tokens, output_tokens, cost_usd, created_at
            ) VALUES (?, 'assistant', ?, ?, 'ok', 'done', ?, ?, ?, ?, ?)
            """,
            (thread_id, engine, model, input_tokens, cached_tokens, output_tokens, cost_usd, created_at),
        )


def test_workbuddy_international_period_quota_label_and_modes(tmp_path):
    db = HubDatabase(tmp_path / "hub.db")
    try:
        quota = {
            "engine": "workbuddy_intl", "name": "WorkBuddy 国际", "logged_in": True,
            "account_id": "d" * 32, "account": "国际号",
            "site": "International", "display_mode": "free_quota",
            "billing_mode": "free_quota", "quota_known": True,
            "limit_used_pct": 40.0, "reset_at_iso": "2026-12-20T00:00:00Z",
            "windows": [{
                "label": "Free", "kind": "free_quota", "used_pct": 40.0,
                "reset_at_iso": "2026-12-20T00:00:00Z",
            }],
        }
        enriched, summary = attach_quota_forecasts(db, [quota], now_ts=1_797_000_000.0)
        assert enriched[0]["display_mode"] == "free_quota"
        assert enriched[0]["billing_mode"] == "free_quota"
        row = enriched[0]["forecasts"][0]
        assert row["label"] == "周期额度" and row["raw_label"] == "周期额度"
        assert row["display_mode"] == "free_quota" and row["kind"] == "free_quota"
        assert "\u7528\u91cf\u514d\u8d39" not in str(row) and "\u514d\u8d39\u9650\u989d" not in str(row)
        assert summary and summary[0]["label"] == "周期额度"
    finally:
        db.close()


def test_workbuddy_international_credits_mode_skips_period_forecast(tmp_path):
    db = HubDatabase(tmp_path / "hub.db")
    try:
        credits = {
            "engine": "workbuddy_intl", "name": "WorkBuddy 国际", "logged_in": True,
            "account_id": "e" * 32, "account": "国际积分号",
            "site": "International", "display_mode": "credits", "billing_mode": "credits",
            "credits_total": 350.0, "quota_known": True,
            "credit_groups": [
                {"name": "套餐基础积分", "kind": "plan_base", "remain": "100", "total": "100"},
                {"name": "平台奖励积分", "kind": "benefit", "remain": "250", "total": "250"},
            ],
            "credit_expiries": [
                {"expires_at_iso": "2026-12-30T08:10:48Z", "group": "平台奖励积分", "package": "奖励积分包", "remain": 250.0},
            ],
            "windows": [{"label": "总可用积分 (Credits)", "used_pct": 0.0, "is_primary": True}],
        }
        enriched, summary = attach_quota_forecasts(db, [credits], now_ts=1_797_000_000.0)
        assert enriched[0]["display_mode"] == "credits"
        assert enriched[0]["billing_mode"] == "credits"
        assert enriched[0]["forecasts"] == []
        assert summary == []
    finally:
        db.close()


def test_window_and_delta_forecast_with_model_group(tmp_path):
    db = HubDatabase(tmp_path / "hub.db")
    t = db.create_thread("测试会话", str(tmp_path), "agy", "gemini-4-neon-xhigh")
    now = 1_796_226_000.0  # 固定基准时间戳
    reset_5h = now + 4 * 3600
    reset_week = now + 5 * 86400
    iso_5h = datetime.datetime.fromtimestamp(reset_5h, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    iso_week = datetime.datetime.fromtimestamp(reset_week, datetime.timezone.utc).isoformat().replace("+00:00", "Z")

    # 在 5h 窗口内写入 2 笔 Gemini 消耗：合计 100M tokens，按最新费率计算为 $91.50
    # 两笔跨度需覆盖 5h 窗口的 25% 以上（样本覆盖度门槛），否则不推算上限
    _insert_assistant(
        db, t["id"], engine="agy", model="gemini-4-neon-xhigh",
        input_tokens=48_000_000, cached_tokens=45_000_000, output_tokens=2_000_000,
        cost_usd=20.0, created_at=now - 3600,
    )
    _insert_assistant(
        db, t["id"], engine="agy", model="gemini-4-neon-xhigh",
        input_tokens=48_000_000, cached_tokens=45_000_000, output_tokens=2_000_000,
        cost_usd=20.0, created_at=now - 60,
    )    # 在 5h 窗口外、7d 窗口内写入 1 笔历史消耗：50M tokens，按最新费率计算为 $64
    _insert_assistant(
        db, t["id"], engine="agy", model="gemini-4-carbon-high",
        input_tokens=49_000_000, cached_tokens=40_000_000, output_tokens=1_000_000,
        cost_usd=20.0, created_at=now - 2 * 86400,
    )

    quotas = [
        {
            "engine": "agy",
            "name": "AGY (Gemini)",
            "logged_in": True,
            "updated_at": now,
            "windows": [
                {"label": "Gemini Models 5h", "window": "5h", "used_pct": 10.0, "reset_at_iso": iso_5h},
                {"label": "Gemini Models weekly", "window": "weekly", "used_pct": 15.0, "reset_at_iso": iso_week},
                {"label": "Claude and GPT models 5h", "window": "5h", "used_pct": 0.0},
            ],
        },
        {
            "engine": "workbuddy",
            "name": "WorkBuddy",
            "display_mode": "credits",
            "logged_in": True,
            "windows": [{"label": "套餐积分", "used_pct": 20.0}],
        },
    ]

    enriched, summary = attach_quota_forecasts(db, quotas, now_ts=now)
    # 不污染原输入 dict
    assert "forecasts" not in quotas[0]
    agy_forecasts = {f["window"]: f for f in enriched[0]["forecasts"] if f["model_group"] == "gemini"}
    assert enriched[1]["forecasts"] == []

    # 首次采样按本周期累计推算：5h -> 100M / 10% = 1B, $91.50 / 10% = $915
    f5 = agy_forecasts["5h"]
    assert f5["method"] == "window"
    assert f5["window_tokens"] == 100_000_000
    assert f5["window_cost_usd"] == 91.5
    assert f5["est_limit_tokens"] == 1_000_000_000
    assert f5["est_limit_cost_usd"] == 915.0
    assert f5["est_remaining_tokens"] == 900_000_000
    assert f5["est_remaining_cost_usd"] == 823.5

    # 锚点早于本窗口最早消耗时必须排除，否则整段历史消耗会被当成增量
    stale_samples = {"agy:default:gemini:5h": [{"ts": now - 7200, "pct": 5.0, "reset_bucket": int(round((now + 4 * 3600) / 600.0) * 600)}]}
    db.set_setting("quota_forecast_samples_v1", stale_samples)
    enriched_stale, _ = attach_quota_forecasts(db, quotas, now_ts=now)
    stale = next(f for f in enriched_stale[0]["forecasts"] if f["window"] == "5h" and f["model_group"] == "gemini")
    assert stale["method"] == "window", "锚点早于最早消耗时不应走增量校准"
    db.set_setting("quota_forecast_samples_v1", {})

    # 周限额 -> (100M + 50M) / 15% = 1B, $155.50 / 15% ≈ $1036.67
    fw = agy_forecasts["weekly"]
    assert fw["method"] == "window"
    assert fw["window_tokens"] == 150_000_000
    assert fw["est_limit_tokens"] == 1_000_000_000
    assert fw["est_limit_cost_usd"] == 1036.67

    # 顶部汇总过滤掉同引擎全 0 占位组 Claude and GPT
    assert all(row["model_group"] != "claude_gpt" for row in summary)

    # 额度从 10% 涨到 15% (+5%)，校准段需满足样本覆盖度门槛
    # 锚点须晚于窗口内最早消耗（now-3600），且校准段跨度覆盖 25% 以上
    t2 = now + 7200
    _insert_assistant(
        db, t["id"], engine="agy", model="gemini-4-neon-xhigh",
        input_tokens=58_000_000, cached_tokens=50_000_000, output_tokens=2_000_000,
        cost_usd=30.0, created_at=now + 3000,
    )
    bucket = int(round((now + 4 * 3600) / 600.0) * 600)
    db.set_setting("quota_forecast_samples_v1", {"agy:default:gemini:5h": [{"ts": now + 600, "pct": 10.0, "reset_bucket": bucket}]})
    # 校准段内需至少两笔消耗，覆盖锚点之后 25% 以上的跨度
    _insert_assistant(
        db, t["id"], engine="agy", model="gemini-4-neon-xhigh",
        input_tokens=1_000, cached_tokens=0, output_tokens=0,
        cost_usd=0.0, created_at=now + 900,
    )
    quotas2 = [
        {
            "engine": "agy",
            "name": "AGY (Gemini)",
            "logged_in": True,
            "updated_at": t2,
            "windows": [
                {"label": "Gemini Models 5h", "window": "5h", "used_pct": 15.0, "reset_at_iso": iso_5h},
            ],
        }
    ]
    enriched2, _ = attach_quota_forecasts(db, quotas2, now_ts=t2)
    f5_delta = enriched2[0]["forecasts"][0]
    # 增量校准：+5% 对应 60.001M / $61.50 -> 100% 约 1.2B / $1230
    assert f5_delta["method"] == "delta"
    assert f5_delta["sample_pct"] == 5.0
    assert f5_delta["sample_tokens"] == 60_001_000
    assert f5_delta["sample_cost_usd"] == 61.503
    assert f5_delta["est_limit_tokens"] == 1_200_020_000
    assert f5_delta["est_limit_cost_usd"] == 1230.06
    assert f5_delta["window_tokens"] == 160_001_000


def test_today_cost_usd_and_insufficient_quota(tmp_path):
    db = HubDatabase(tmp_path / "hub.db")
    t = db.create_thread("今日统计", str(tmp_path), "codex", "gpt-5.4")
    now = time.time()
    _insert_assistant(
        db, t["id"], engine="codex", model="gpt-5.4",
        input_tokens=1_000_000, cached_tokens=0, output_tokens=100_000,
        cost_usd=3.5, created_at=now - 60,
    )
    an = db.query_usage_analytics(days=7)
    codex_row = next(r for r in an["by_engine"] if r["engine"] == "codex")
    assert codex_row["today_cost_usd"] == 4.0

    # 已消耗百分比为 0 时不除零，返回 insufficient；月配额窗口同样参与预测
    quotas = [
        {
            "engine": "codex",
            "name": "Codex",
            "logged_in": True,
            "windows": [
                {"label": "5 小时窗口", "used_pct": 0.0, "reset_at": int(now + 10_000)},
                {"label": "MCP / 工具月配额", "used_pct": 12.0},
            ],
        }
    ]
    enriched, _ = attach_quota_forecasts(db, quotas, now_ts=now)
    forecasts = enriched[0]["forecasts"]
    assert len(forecasts) == 2
    by_window = {f["window"]: f for f in forecasts}
    assert by_window["5h"]["method"] == "insufficient"
    assert by_window["5h"]["est_limit_tokens"] is None
    assert by_window["monthly"]["label"] == "MCP / 工具月配额 · 月限额"
    # 仅 1 分钟样本远不足以覆盖 30 天月窗口，必须拒绝外推而非给出虚高上限
    assert by_window["monthly"]["method"] == "insufficient"
    assert by_window["monthly"]["est_limit_tokens"] is None
    assert by_window["monthly"]["sample_coverage"] < by_window["monthly"]["min_sample_coverage"]
    assert "样本不足" in by_window["monthly"]["note"]


def test_per_model_pricing_breakdown_and_reprice_history(tmp_path):
    """验证按对应模型单价分别算费、重算存量费用及多模型分别折算等效限额。"""
    from modules.telemetry_core import estimate_model_usage_cost_usd, resolve_model_rates

    # 剥离厂商前缀、日期与思考深度后缀
    r1 = resolve_model_rates("agy", "google/gemini-4-carbon-high")
    assert (r1["matched_model"], r1["in_per_1m"], r1["out_per_1m"]) == ("gemini-4-carbon-high", 4.0, 20.0)
    r2 = resolve_model_rates("claude", "anthropic/claude-opus-4-6-20260205")
    assert (r2["matched_model"], r2["in_per_1m"], r2["out_per_1m"]) == ("claude-opus-4-6", 5.0, 25.0)
    r3 = resolve_model_rates("custom", "gpt-6.2-astra-xhigh")
    assert (r3["matched_model"], r3["in_per_1m"], r3["out_per_1m"]) == ("gpt-6.2-astra", 8.0, 40.0)

    # 多模型 modelUsage 分别按各自价格求和
    mu_cost, mu_known, mu_rows = estimate_model_usage_cost_usd(
        "agy",
        {
            "gemini-4-neon": {"inputTokens": 1_000_000, "cachedInputTokens": 0, "outputTokens": 100_000},
            "gemini-4-carbon": {"inputTokens": 1_000_000, "cachedInputTokens": 0, "outputTokens": 100_000},
        },
    )
    assert mu_known is True and len(mu_rows) == 2
    # neon: 3 + 1.5 = 4.5；carbon: 4 + 2 = 6.0，合计 10.5
    assert mu_cost == 10.5

    db = HubDatabase(tmp_path / "hub.db")
    t = db.create_thread("多模型计费", str(tmp_path), "agy", "gemini-4-neon-xhigh")
    now = 1_796_226_000.0
    iso_5h = datetime.datetime.fromtimestamp(now + 7200, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    # 写入 3 条：neon （零费用按 3/0.15/15 重算）、carbon（非零历史费用按 4/0.2/20 重算）、空模型 (未知单价)
    # 最早一笔需距 5h 窗口起点足够远，以满足样本覆盖度门槛
    _insert_assistant(
        db, t["id"], engine="agy", model="gemini-4-neon-xhigh",
        input_tokens=1_000_000, cached_tokens=0, output_tokens=0, cost_usd=0.0, created_at=now - 9600,
    )
    _insert_assistant(
        db, t["id"], engine="agy", model="gemini-4-carbon-high",
        input_tokens=1_000_000, cached_tokens=0, output_tokens=0, cost_usd=99.0, created_at=now - 300,
    )
    _insert_assistant(
        db, t["id"], engine="agy", model="",
        input_tokens=500_000, cached_tokens=0, output_tokens=0, cost_usd=0.0, created_at=now - 100,
    )
    quotas = [
        {
            "engine": "agy",
            "name": "AGY (Gemini)",
            "logged_in": True,
            "updated_at": now,
            "windows": [{"label": "Gemini Models 5h", "window": "5h", "used_pct": 10.0, "reset_at_iso": iso_5h}],
        }
    ]
    enriched, _ = attach_quota_forecasts(db, quotas, now_ts=now)
    f = enriched[0]["forecasts"][0]
    # 总美元 = neon $3 + carbon $4 = $7，按 10% 推算总限额 $70
    assert f["window_cost_usd"] == 7.0
    assert f["est_limit_cost_usd"] == 70.0
    assert f["window_unpriced_tokens"] == 500_000
    assert f["mixed_models"] is True
    by_m = {row["model"]: row for row in f["model_breakdown"]}
    # $70 按 neon（$3/M）等效约 23.33M tokens，按 carbon（$4/M）等效 17.5M tokens
    assert by_m["gemini-4-neon-xhigh"]["est_limit_tokens"] == 23_333_333
    assert by_m["gemini-4-carbon-high"]["est_limit_tokens"] == 17_500_000
    assert by_m[""]["cost_known"] is False and by_m[""]["est_limit_tokens"] is None


def test_droid_monthly_window_forecast(tmp_path):
    """验证 Droid 月度限额窗口参与预测，并按组名与窗口类型去重排序。"""
    db = HubDatabase(tmp_path / "hub.db")
    t = db.create_thread("月度预测", str(tmp_path), "droid", "claude-opus-4-6")
    now = 1_796_226_000.0
    iso_month = datetime.datetime.fromtimestamp(now + 20 * 86400, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    # 月窗口回溯 30 天，需样本跨度覆盖 25% 以上才允许外推
    _insert_assistant(
        db, t["id"], engine="droid", model="claude-opus-4-6",
        input_tokens=500_000, cached_tokens=0, output_tokens=50_000,
        cost_usd=5.0, created_at=now - 9 * 86400,
    )
    _insert_assistant(
        db, t["id"], engine="droid", model="claude-opus-4-6",
        input_tokens=1_000_000, cached_tokens=0, output_tokens=100_000,
        cost_usd=10.0, created_at=now - 3600,
    )
    quotas = [
        {
            "engine": "droid",
            "name": "Factory Droid",
            "logged_in": True,
            "windows": [
                {"label": "Standard · 5 小时窗口", "used_pct": 10.0},
                {"label": "Standard · 7 天周限额", "used_pct": 20.0},
                {"label": "Standard · 月度限额", "used_pct": 25.0, "reset_at_iso": iso_month},
                {"label": "Core · 月度限额", "used_pct": 0.0},
            ],
        }
    ]
    enriched, summary = attach_quota_forecasts(db, quotas, now_ts=now)
    rows = enriched[0]["forecasts"]
    # 组名剥离窗口后缀；样本不足的窗口排在后面
    assert {(r["group"], r["window"]) for r in rows} == {
        ("Standard", "5h"), ("Standard", "weekly"), ("Standard", "monthly"), ("Core", "monthly"),
    }
    monthly = next(r for r in rows if r["group"] == "Standard" and r["window"] == "monthly")
    assert monthly["method"] == "window"
    assert monthly["label"] == "Standard · 月限额"
    # 月窗口按 30 天回溯，1.65M / 25% = 6.6M
    assert monthly["est_limit_tokens"] == 6_600_000
    # 5h 窗口内无覆盖样本，必须拒绝外推
    five = next(r for r in rows if r["group"] == "Standard" and r["window"] == "5h")
    assert five["method"] == "insufficient" and five["est_limit_tokens"] is None
    assert "样本不足" in five["note"]
    # 全 0 占位组保留在卡片内，但不产生上限估算
    core = next(r for r in rows if r["group"] == "Core")
    assert core["method"] == "insufficient" and core["est_limit_tokens"] is None
    assert any(row["window"] == "monthly" and row["group"] == "Standard" for row in summary)


def test_droid_quota_auto_refresh_on_401(tmp_path, monkeypatch):
    """验证 Droid 在配额接口返回 401 且存在 refresh_token 时自动续期并重试成功。"""
    import asyncio
    import httpx
    from types import SimpleNamespace
    from modules import usage_core

    folder = tmp_path / ".factory"
    folder.mkdir()
    (folder / "auth.v2.file").write_text("stub", encoding="utf-8")
    (folder / "auth.v2.key").write_text("stub", encoding="utf-8")

    tokens = iter([("old-tok", True, None), ("new-tok", True, None)])
    monkeypatch.setattr(usage_core, "_droid_auth_info", lambda _home: next(tokens))

    seen_auth = []
    def serve(request):
        seen_auth.append(request.headers["Authorization"])
        if request.headers["Authorization"] == "Bearer old-tok":
            return httpx.Response(401, json={"error": "expired"})
        return httpx.Response(200, json={"limits": {"standard": {"fiveHour": {"usedPercent": 5}, "weekly": {"usedPercent": 10}}}})

    real_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_client(transport=httpx.MockTransport(serve)))
    inspector = usage_core.QuotaInspector(SimpleNamespace(proxy_url_for=lambda _: None))
    refreshed = []
    async def fake_refresh(_home):
        refreshed.append(True)
        return True
    monkeypatch.setattr(inspector, "_refresh_droid_auth", fake_refresh)

    card = asyncio.run(inspector._inspect_droid_quota(tmp_path))
    assert refreshed == [True]
    assert seen_auth == ["Bearer old-tok", "Bearer new-tok"]
    assert card["can_query_live"] is True and len(card["windows"]) == 2

