"""阶段三：AGY Google Workspace / Team 配额识别与预测适配单测。"""
from __future__ import annotations

import asyncio
import datetime
import json

from modules import agy_quota_probe, usage_core
from modules.agy_quota_probe import (
    classify_agy_account_tier,
    parse_agy_acp_usage_markdown,
    parse_agy_usage_output,
)
from modules.db import HubDatabase
from modules.quota_forecast import attach_quota_forecasts, classify_window


def test_classify_agy_account_tier_variants():
    standard = classify_agy_account_tier("Google Workspace Team Standard")
    assert standard["tier"] == "workspace"
    assert "Team Standard" in standard["plan_name"]

    premium = classify_agy_account_tier("Google Workspace Team Premium")
    assert premium["tier"] == "workspace"
    assert "Team Premium" in premium["plan_name"]

    business = classify_agy_account_tier("Gemini for Business")
    assert business["tier"] == "workspace"

    enterprise = classify_agy_account_tier("Gemini Enterprise")
    assert enterprise["tier"] == "enterprise"
    assert "Enterprise" in enterprise["plan_name"]

    corporate = classify_agy_account_tier(None, {"organization": "Acme Corporate"})
    assert corporate["tier"] == "enterprise"

    teams_key = classify_agy_account_tier(None, {"teams_quota": {"remaining_pct": 80}})
    assert teams_key["tier"] == "workspace"

    personal_pro = classify_agy_account_tier("Google AI Pro")
    assert personal_pro["tier"] == "personal"
    assert "Pro" in personal_pro["plan_name"]

    personal_ultra = classify_agy_account_tier("Google AI Ultra")
    assert personal_ultra["tier"] == "personal"
    assert "Ultra" in personal_ultra["plan_name"]

    default = classify_agy_account_tier()
    assert default["tier"] == "personal" and default["plan_name"] == ""


def test_personal_json_5h_and_weekly_unchanged():
    payload = {
        "command": {
            "data": {
                "groups": [{
                    "name": "Gemini Models",
                    "buckets": [
                        {"window": "weekly", "remaining_fraction": 0.7, "reset_time": "2026-12-25T00:00:00Z"},
                        {"window": "5h", "remaining_fraction": 0.9, "reset_time": "2026-12-19T20:00:00Z"},
                    ],
                }],
            },
        },
    }
    parsed = parse_agy_usage_output(json.dumps(payload))
    assert parsed["ok"] is True
    assert parsed["tier"] == "personal"
    assert parsed["bucketless"] is False
    assert parsed["teams_quota"] is None and parsed["ai_credits"] is None
    by_window = {row["window"]: row for row in parsed["windows"]}
    assert by_window["5h"]["used_pct"] == 10.0
    assert by_window["weekly"]["used_pct"] == 30.0


def test_workspace_team_standard_json_bucketless_summary():
    payload = {
        "command": {
            "data": {
                "plan": "Google Workspace Team Standard",
                "bucketless": True,
                "summary": {"remaining": 800, "used": 200, "total": 1000},
                "teams_quota": {"remaining": 800, "used": 200, "total": 1000},
                "workspace_ai_credits": {"remaining": 750, "used": 250, "total": 1000},
            },
        },
    }
    parsed = parse_agy_usage_output(json.dumps(payload))
    assert parsed["ok"] is True
    assert parsed["tier"] == "workspace"
    assert parsed["plan_name"] == "Google Workspace Team Standard"
    assert parsed["bucketless"] is True
    assert parsed["teams_quota"]["remaining_pct"] == 80.0
    assert parsed["teams_quota"]["used_pct"] == 20.0
    assert parsed["ai_credits"]["remaining"] == 750.0
    assert parsed["ai_credits"]["remaining_pct"] == 75.0
    assert parsed["credits"] == "750"

    by_window = {row["window"]: row for row in parsed["windows"]}
    assert by_window["teams_quota"]["label"] == "Teams Quota"
    assert by_window["teams_quota"]["used_pct"] == 20.0
    assert by_window["teams_quota"]["remaining_pct"] == 80.0
    assert by_window["ai_credits"]["used_pct"] == 25.0
    assert by_window["ai_credits"]["remaining_pct"] == 75.0
    assert not any(row["window"] == "5h" for row in parsed["windows"])


def test_workspace_team_premium_json_summary_only_bucketless():
    payload = {
        "status": "SUCCESS",
        "command": {
            "data": {
                "subscription": "Google Workspace Team Premium",
                "summary": {
                    "remaining_pct": 65,
                    "used_pct": 35,
                    "remaining": 650,
                    "total": 1000,
                },
                "ai_credits": {"remaining": 88},
            },
        },
        "response": "",
    }
    parsed = parse_agy_usage_output(json.dumps(payload))
    assert parsed["ok"] is True
    assert parsed["tier"] == "workspace"
    assert parsed["plan_name"] == "Google Workspace Team Premium"
    assert parsed["bucketless"] is True
    pool = next(row for row in parsed["windows"] if row["window"] == "workspace_pool")
    assert pool["used_pct"] == 35.0 and pool["remaining_pct"] == 65.0
    assert parsed["ai_credits"]["remaining"] == 88.0
    assert parsed["credits"] == "88"


def test_enterprise_acp_usage_markdown():
    markdown = """# Usage

Plan: Gemini Enterprise

## Teams Quota
- Used: 25% | Remaining: 75%

| Window | Used | Remaining |
| --- | --- | --- |
| 5h window | 12% | 88% |
| Weekly window | 30% | 70% |

**Workspace AI Credits**: 750 remaining / 1000 total (25% used)
"""
    parsed = parse_agy_acp_usage_markdown(markdown)
    assert parsed["ok"] is True
    assert parsed["tier"] == "enterprise"
    assert parsed["plan_name"] == "Gemini Enterprise"
    assert parsed["teams_quota"]["used_pct"] == 25.0
    assert parsed["teams_quota"]["remaining_pct"] == 75.0
    assert parsed["ai_credits"]["remaining"] == 750.0
    assert parsed["ai_credits"]["total"] == 1000.0
    assert parsed["credits"] == "750"
    assert parsed["bucketless"] is False

    by_window = {row["window"]: row for row in parsed["windows"]}
    assert by_window["5h"]["used_pct"] == 12.0
    assert by_window["5h"]["remaining_pct"] == 88.0
    assert by_window["weekly"]["used_pct"] == 30.0
    assert by_window["teams_quota"]["remaining_pct"] == 75.0
    assert by_window["ai_credits"]["remaining_pct"] == 75.0

    # parse_agy_usage_output 对 Markdown 文本无缝回退
    via_main = parse_agy_usage_output(markdown)
    assert via_main["tier"] == "enterprise"
    assert {row["window"] for row in via_main["windows"]} >= {
        "5h", "weekly", "teams_quota", "ai_credits",
    }


def test_enterprise_markdown_bucketless_progress():
    markdown = """# Google Workspace Enterprise

Teams Quota
80% remaining

Workspace AI Credits: 1200 remaining / 1500 total
"""
    parsed = parse_agy_acp_usage_markdown(markdown)
    assert parsed["ok"] is True
    assert parsed["tier"] == "enterprise"
    assert parsed["bucketless"] is True
    assert parsed["teams_quota"]["used_pct"] == 20.0
    assert parsed["teams_quota"]["remaining_pct"] == 80.0
    assert parsed["ai_credits"]["remaining"] == 1200.0
    assert parsed["ai_credits"]["remaining_pct"] == 80.0


def test_usage_core_workspace_card_hides_personal_ultra_and_keeps_quota(tmp_path, monkeypatch):
    parsed = parse_agy_usage_output(json.dumps({
        "command": {
            "data": {
                "plan": "Google Workspace Team Standard",
                "bucketless": True,
                "teams_quota": {"remaining": 800, "used": 200, "total": 1000},
                "workspace_ai_credits": {"remaining": 750, "used": 250, "total": 1000},
            },
        },
    }))
    inspector = usage_core.QuotaInspector(None)
    inspector._agy_live_cache["default"] = {
        **parsed,
        "updated_at": 1_796_226_000.0,
        "stale": False,
        "error": None,
    }
    card = asyncio.run(inspector._inspect_agy_quota(tmp_path))
    assert card["tier"] == "workspace"
    assert card["plan"] == "Google Workspace Team Standard"
    assert card["plan_name"] == "Google Workspace Team Standard"
    assert card["plan"] != "Antigravity"
    assert card["multiplier"] is None and card["quota_multiplier"] == 1.0
    assert card["personal_ultra_assumption"] is False
    assert "ultra" not in card["plan"].lower()
    assert card["teams_quota"]["remaining"] == 800.0
    assert card["ai_credits"]["remaining"] == 750.0
    by_window = {row["window"]: row for row in card["windows"]}
    assert by_window["teams_quota"]["remaining_pct"] == 80.0
    assert by_window["ai_credits"]["remaining_pct"] == 75.0
    assert all(row["used_pct"] < 100.0 for row in card["windows"])


def test_usage_core_persists_workspace_snapshot_fields(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / "hub.db")
    try:
        parsed = parse_agy_usage_output(json.dumps({
            "command": {
                "data": {
                    "plan": "Google Workspace Team Premium",
                    "bucketless": True,
                    "teams_quota": {"remaining": 900, "used": 100, "total": 1000},
                    "workspace_ai_credits": {"remaining": 500, "used": 100, "total": 600},
                },
            },
        }))

        async def fake_probe(*_args, **_kwargs):
            return dict(parsed)

        monkeypatch.setattr(usage_core, "probe_agy_quota_interactive", fake_probe)
        inspector = usage_core.QuotaInspector(None, db)
        account = usage_core.ea.active(db, "agy")
        result = asyncio.run(inspector._query_agy_quota_bound_once("gemini-test", account, tmp_path))
        assert result["ok"] is True
        snap = db.get_setting(usage_core.ea.scoped(usage_core.AGY_QUOTA_SETTING_KEY, account))
        assert snap["tier"] == "workspace"
        assert snap["plan_name"] == "Google Workspace Team Premium"
        assert snap["bucketless"] is True
        assert snap["teams_quota"]["remaining"] == 900.0
        assert snap["ai_credits"]["remaining"] == 500.0
        assert snap["multiplier"] is None and snap["quota_multiplier"] == 1.0
        assert result["quota"]["plan"] == "Google Workspace Team Premium"
    finally:
        db.close()


def test_quota_forecast_workspace_shields_ultra_multiplier(tmp_path):
    db = HubDatabase(tmp_path / "hub.db")
    try:
        now = 1_796_226_000.0
        quota = {
            "engine": "agy",
            "name": "AGY (Gemini)",
            "logged_in": True,
            "updated_at": now,
            "plan": "Google Workspace Team Standard",
            "plan_name": "Google Workspace Team Standard",
            "tier": "workspace",
            "multiplier": 20,
            "quota_multiplier": 20,
            "bucketless": True,
            "teams_quota": {"remaining": 800, "used": 200, "total": 1000},
            "ai_credits": {"remaining": 750, "used": 250, "total": 1000},
            "windows": [
                {"label": "Teams Quota", "window": "teams_quota", "used_pct": 20.0, "remaining_pct": 80.0},
                {"label": "Workspace AI Credits", "window": "ai_credits", "used_pct": 25.0, "remaining_pct": 75.0},
            ],
        }
        enriched, summary = attach_quota_forecasts(db, [quota], now_ts=now)
        assert "forecasts" not in quota
        card = enriched[0]
        assert card["multiplier"] is None and card["quota_multiplier"] == 1.0
        rows = {row["window"]: row for row in card["forecasts"]}
        assert set(rows) == {"teams_quota", "ai_credits"}
        assert all(row["method"] == "direct" for row in rows.values())
        assert all(row["confidence"] == "high" for row in rows.values())
        assert all(row["multiplier"] is None and row["quota_multiplier"] == 1.0 for row in rows.values())
        assert all(row["personal_ultra_assumption"] is False for row in rows.values())
        assert all(row["est_limit_tokens"] is None and row["window_tokens"] == 0 for row in rows.values())
        assert all(row["window_start"] == round(now, 1) for row in rows.values())
        assert "Workspace Teams Quota" in rows["teams_quota"]["note"]
        assert "Workspace AI Credits" in rows["ai_credits"]["note"]
        assert rows["teams_quota"]["remaining_pct"] == 80.0
        assert rows["ai_credits"]["remaining_pct"] == 75.0
        assert all("ultra" not in row["note"].lower() for row in rows.values())
        assert {row["window"] for row in summary} == {"teams_quota", "ai_credits"}
    finally:
        db.close()


def test_quota_forecast_enterprise_markdown_bucketless(tmp_path):
    db = HubDatabase(tmp_path / "hub.db")
    try:
        now = 1_796_226_000.0
        parsed = parse_agy_acp_usage_markdown("""# Usage
Plan: Gemini Enterprise

## Teams Quota
- Used: 40% | Remaining: 60%

Workspace AI Credits: 300 remaining / 500 total
""")
        quota = {
            "engine": "agy",
            "name": "AGY (Gemini)",
            "logged_in": True,
            "updated_at": now,
            "plan": "Gemini Enterprise",
            "plan_name": parsed["plan_name"],
            "tier": parsed["tier"],
            "bucketless": parsed["bucketless"],
            "teams_quota": parsed["teams_quota"],
            "ai_credits": parsed["ai_credits"],
            "windows": parsed["windows"],
        }
        enriched, _ = attach_quota_forecasts(db, [quota], now_ts=now)
        rows = {row["window"]: row for row in enriched[0]["forecasts"]}
        assert enriched[0]["tier"] == "enterprise"
        assert rows["teams_quota"]["used_pct"] == 40.0
        assert rows["teams_quota"]["remaining_pct"] == 60.0
        assert rows["ai_credits"]["remaining_pct"] == 60.0
        assert "Workspace Teams Quota" in rows["teams_quota"]["note"]
        assert "Workspace AI Credits" in rows["ai_credits"]["note"]
        assert all(row["window"] != "5h" for row in rows.values())
        assert all(row["multiplier"] is None for row in rows.values())
    finally:
        db.close()


def test_quota_forecast_workspace_synthesizes_windows_when_missing(tmp_path):
    db = HubDatabase(tmp_path / "hub.db")
    try:
        now = 1_796_226_000.0
        quota = {
            "engine": "agy",
            "name": "AGY (Gemini)",
            "logged_in": True,
            "updated_at": now,
            "plan": "Google Workspace Team Premium",
            "tier": "workspace",
            "display_mode": "credits",
            "teams_quota": {"remaining": 700, "used": 300, "total": 1000},
            "ai_credits": {"remaining": 450, "used": 50, "total": 500},
            "windows": [],
        }
        enriched, _ = attach_quota_forecasts(db, [quota], now_ts=now)
        rows = {row["window"]: row for row in enriched[0]["forecasts"]}
        assert set(rows) == {"teams_quota", "ai_credits"}
        assert rows["teams_quota"]["remaining_pct"] == 70.0
        assert rows["ai_credits"]["remaining_pct"] == 90.0
    finally:
        db.close()


def test_quota_forecast_personal_unchanged_and_non_workspace_kinds_skipped(tmp_path):
    db = HubDatabase(tmp_path / "hub.db")
    try:
        now = 1_796_226_000.0
        reset_iso = datetime.datetime.fromtimestamp(now + 3600, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        quota = {
            "engine": "agy",
            "name": "AGY (Gemini)",
            "logged_in": True,
            "updated_at": now,
            "plan": "Google AI Ultra",
            "tier": "personal",
            "windows": [
                {"label": "Gemini Models 5h", "window": "5h", "used_pct": 10.0, "reset_at_iso": reset_iso},
                {"label": "AI Credits", "window": "ai_credits", "used_pct": 0.0},
            ],
        }
        enriched, _ = attach_quota_forecasts(db, [quota], now_ts=now)
        rows = enriched[0]["forecasts"]
        assert [row["window"] for row in rows] == ["5h"]
        assert "tier" not in rows[0]
        assert "multiplier" not in rows[0]
    finally:
        db.close()


def test_classify_window_workspace_kinds():
    assert classify_window({"window": "teams_quota", "label": "Teams Quota"}) == "teams_quota"
    assert classify_window({"window": "workspace_pool", "label": "Workspace Teams Quota"}) == "workspace_pool"
    assert classify_window({"window": "ai_credits", "label": "Workspace AI Credits"}) == "ai_credits"
    assert classify_window({"label": "Teams Quota"}) == "teams_quota"
    assert classify_window({"label": "Workspace AI Credits"}) == "ai_credits"
    assert classify_window({"label": "Gemini Models 5h"}) == "5h"
    assert classify_window({"label": "Gemini Models weekly"}) == "weekly"
