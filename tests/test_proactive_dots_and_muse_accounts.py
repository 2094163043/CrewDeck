from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import datetime
import json
from pathlib import Path
import threading
import time
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import (
    config as hub_config,
    engine_accounts as ea,
    http_routes,
    proactive_dots,
    usage_core,
)
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.drain_control import DrainControl, DrainOptions
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app, inspect_muse_account_config
from modules.pc_bridge import PCBridgeManager
from modules.proactive_dots import ProactiveDotsManager, validate_and_compute_next_run
from modules.pty_manager import InteractivePtySession
from modules.usage_core import inspect_muse_local_auth, parse_muse_usage_payload
from modules.workbuddy_checkin import WorkBuddyCheckinManager


TAILNET_HEADERS = {"X-Real-IP": "100." + "125.125.108"}


@pytest.fixture
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """构造完全隔离于生产环境的临时 SQLite、HOME_DIR、ea.ROOT 与工作区。"""
    monkeypatch.delenv("TAILAI_ENGINE_ACCOUNTS", raising=False)
    monkeypatch.setattr(proactive_dots, "HUB_SLOT", "single")

    home_dir = tmp_path / "home"
    home_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
    accounts_root = home_dir / ".engine-accounts"
    accounts_root.mkdir(parents=True, mode=0o700, exist_ok=True)

    ws_root = tmp_path / "workspaces"
    default_ws = ws_root / "default"
    default_ws.mkdir(parents=True, exist_ok=True)
    isolated_workspaces = [
        {
            "id": "default",
            "name": "隔离测试工作区",
            "path": str(default_ws),
            "description": "单测专用隔离目录",
        }
    ]

    monkeypatch.setattr(hub_config, "HOME_DIR", home_dir)
    monkeypatch.setattr(hub_config, "WORKSPACES_ROOT", ws_root)
    monkeypatch.setattr(hub_config, "DEFAULT_WORKSPACES", isolated_workspaces)

    monkeypatch.setattr(ea, "HOME_DIR", home_dir)
    monkeypatch.setattr(ea, "ROOT", accounts_root)
    monkeypatch.setattr(ea, "_default_home", lambda engine: home_dir)

    monkeypatch.setattr(usage_core, "HOME_DIR", home_dir)
    monkeypatch.setattr(usage_core, "_get_tailai_home", lambda: home_dir)

    monkeypatch.setattr(http_routes, "HOME_DIR", home_dir)
    monkeypatch.setattr(http_routes, "DEFAULT_WORKSPACES", isolated_workspaces)
    monkeypatch.setattr(proactive_dots, "DEFAULT_WORKSPACES", isolated_workspaces)

    db_path = tmp_path / "data" / "hub.db"
    db = HubDatabase(db_path)
    exit_router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, exit_router)
    monkeypatch.setattr(runner, "inspect_engines_status", AsyncMock(return_value=[]))
    monkeypatch.setattr(exit_router, "before_turn", AsyncMock(return_value={"ok": True, "ip": "127.0.0.1"}))
    monkeypatch.setattr(exit_router, "list_exits_with_status", AsyncMock(return_value=[]))

    try:
        yield {
            "tmp_path": tmp_path,
            "db_path": db_path,
            "db": db,
            "home_dir": home_dir,
            "accounts_root": accounts_root,
            "workspace_dir": default_ws,
            "exit_router": exit_router,
            "runner": runner,
        }
    finally:
        db.close()


# ============================================================================
# 测试 1：Muse 真实 SubscriptionUsageSnapshot 解析与本地凭据无明文泄露校验
# ============================================================================


def test_muse_subscription_usage_snapshot_parsing() -> None:
    """验证 SubscriptionUsageSnapshot 窗口映射、毫秒级 resetsAtMs 转换与各无窗口状态说明。"""
    win_reset_ms = 1796337600_750
    wk_reset_ms = 1796856000_900
    snapshot = {
        "subsTierName": "Muse Pro",
        "userEmail": "researcher@meta.com",
        "allowance": {
            "window": {
                "windowDurationMins": 300,
                "usedPercent": 32.44,
                "resetsAtMs": win_reset_ms,
            },
            "weekly": {
                "usedPercent": 61.86,
                "resetsAtMs": wk_reset_ms,
            },
        },
    }
    parsed = parse_muse_usage_payload(snapshot, {"logged_in": True, "auth_mode": "oauth"}, returncode=0)
    assert parsed["logged_in"] is True
    assert parsed["plan"] == "Muse Pro"
    assert parsed["account"] == "researcher@meta.com"
    assert parsed["source"] == "官方 muse usage"
    assert parsed["note"] == ""
    assert parsed["windows"] == [
        {
            "label": "5 小时窗口",
            "window": "5h",
            "used_pct": 32.4,
            "reset_at": 1796337600,
        },
        {
            "label": "7 天周限额",
            "window": "weekly",
            "used_pct": 61.9,
            "reset_at": 1796856000,
        },
    ]

    # server_sent_no_usage 与 no_allowance 状态说明
    no_usage_res = parse_muse_usage_payload(
        {"status": "server_sent_no_usage"},
        {"logged_in": True, "auth_mode": "oauth", "plan": "Muse Plus", "account": "idle@meta.com"},
        raw_txt="The server sent no usage data",
        returncode=0,
    )
    assert no_usage_res["logged_in"] is True
    assert no_usage_res["plan"] == "Muse Plus"
    assert no_usage_res["windows"] == []
    assert no_usage_res["source"] == "CLI 已授权"
    assert no_usage_res["note"] == "已授权就绪，当前周期尚未产生订阅消耗记录"

    no_allowance_res = parse_muse_usage_payload(
        {"allowance": None, "status": "no_allowance"},
        {"logged_in": True, "auth_mode": "oauth"},
        returncode=0,
    )
    assert no_allowance_res["logged_in"] is True
    assert no_allowance_res["windows"] == []
    assert no_allowance_res["source"] == "CLI 已授权"
    assert no_allowance_res["note"] == "已授权就绪，当前周期尚未产生订阅消耗记录"

    # API Key 模式状态说明
    api_key_res = parse_muse_usage_payload(
        None,
        {"logged_in": True, "auth_mode": "api_key"},
        raw_txt="",
    )
    assert api_key_res["logged_in"] is True
    assert api_key_res["plan"] == "API Key"
    assert api_key_res["windows"] == []
    assert api_key_res["source"] == "API Key"
    assert api_key_res["note"] == "API Key 模式已就绪（无订阅限额窗口）"


def test_inspect_muse_local_auth_modes_and_no_secret_leak(isolated_env: dict[str, Any]) -> None:
    """验证 inspect_muse_local_auth 对 oauth / api_key / MintedKey 的解析，并确保绝不泄露任何明文密钥。"""
    db = isolated_env["db"]
    tmp_path = isolated_env["tmp_path"]

    # 1) providers.meta.oauth + subs_usage 内嵌敏感字段清洗校验
    oauth_home = tmp_path / "muse_oauth_home"
    oauth_file = oauth_home / ".config" / "muse" / "auth.json"
    oauth_file.parent.mkdir(parents=True, exist_ok=True)
    oauth_secret_access = "meta_oauth_access_tok_SECRET_111"
    oauth_secret_refresh = "meta_oauth_refresh_tok_SECRET_222"
    nested_secret_key = "nested_subs_secret_KEY_333"
    oauth_file.write_text(
        json.dumps(
            {
                "providers": {
                    "meta": {
                        "mechanism": "oauth",
                        "access_token": oauth_secret_access,
                        "refresh_token": oauth_secret_refresh,
                        "user_email": "oauth-dev@meta.com",
                        "subs_tier_name": "Muse Max",
                        "subs_usage": {
                            "access_token": oauth_secret_access,
                            "api_key": nested_secret_key,
                            "key": nested_secret_key,
                            "allowance": {
                                "window": {"windowDurationMins": 300, "usedPercent": 12.5, "resetsAtMs": 1796337600000}
                            },
                        },
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    oauth_info = inspect_muse_local_auth(oauth_home)
    assert oauth_info["logged_in"] is True
    assert oauth_info["auth_mode"] == "oauth"
    assert oauth_info["account"] == "oauth-dev@meta.com"
    assert oauth_info["plan"] == "Muse Max"
    assert oauth_info["subs_usage"] == {
        "allowance": {
            "window": {"windowDurationMins": 300, "usedPercent": 12.5, "resetsAtMs": 1796337600000}
        }
    }
    dumped_oauth = json.dumps(oauth_info, ensure_ascii=False)
    for secret in (oauth_secret_access, oauth_secret_refresh, nested_secret_key):
        assert secret not in dumped_oauth

    # 2) providers.meta.api_key 模式与 inspect_muse_account_config 脱敏校验
    default_home = isolated_env["home_dir"]
    key_file = default_home / ".config" / "muse" / "auth.json"
    key_file.parent.mkdir(parents=True, exist_ok=True)
    plain_api_key = 'sk-' + 'muse-fixture-plaintext-99887766'
    key_file.write_text(
        json.dumps({"providers": {"meta": {"mechanism": "api_key", "api_key": plain_api_key}}}),
        encoding="utf-8",
    )
    key_info = inspect_muse_local_auth(default_home)
    assert key_info["logged_in"] is True
    assert key_info["auth_mode"] == "api_key"
    assert plain_api_key not in json.dumps(key_info, ensure_ascii=False)

    cfg_info = inspect_muse_account_config(db, "default")
    assert cfg_info["has_auth"] is True
    assert cfg_info["has_key"] is True
    assert cfg_info["logged_in"] is True
    assert cfg_info["auth_mode"] == "api_key"
    assert plain_api_key not in json.dumps(cfg_info, ensure_ascii=False)

    # 3) MintedKey 结构解析与无明文泄露校验
    minted_home = tmp_path / "muse_minted_home"
    minted_file = minted_home / ".muse" / "auth.json"
    minted_file.parent.mkdir(parents=True, exist_ok=True)
    minted_secret = "minted_raw_secret_TOKEN_777"
    minted_file.write_text(
        json.dumps(
            {
                "providers": {
                    "meta": {
                        "MintedKey": {
                            "key": minted_secret,
                            "userEmail": "minted-user@meta.com",
                            "subsTierName": "Muse Enterprise",
                        }
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    minted_info = inspect_muse_local_auth(minted_home)
    assert minted_info["logged_in"] is True
    assert minted_info["auth_mode"] == "api_key"
    assert minted_info["account"] == "minted-user@meta.com"
    assert minted_info["plan"] == "Muse Enterprise"
    assert minted_secret not in json.dumps(minted_info, ensure_ascii=False)


# ============================================================================
# 测试 2：Muse 多账号生命周期、__CLEAR__ 归档与分账号配额/容量预测接口
# ============================================================================


def test_muse_multi_account_lifecycle_key_archive_and_quotas(
    isolated_env: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """全链路验证 Muse 多账号 add/rename/switch、muse-key 写入与 __CLEAR__ 归档、分账号 quotas/forecasts 与 remove 回退。"""
    db: HubDatabase = isolated_env["db"]
    runner: ThreadRunManager = isolated_env["runner"]
    home_dir: Path = isolated_env["home_dir"]
    accounts_root: Path = isolated_env["accounts_root"]

    now_ts = time.time()
    reset_5h_ms = int((now_ts + 7200) * 1000)
    reset_wk_ms = int((now_ts + 3 * 86400) * 1000)

    # 为 default 账号预置 OAuth 登录凭据，并在数据库中写入本窗口内 50,000 Token 的 Muse 消耗记录以供 forecasts 推算
    default_auth = home_dir / ".config" / "muse" / "auth.json"
    default_auth.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    default_auth.write_text(
        json.dumps(
            {
                "providers": {
                    "meta": {
                        "mechanism": "oauth",
                        "access_token": "tok_default_oauth_secret",
                        "user_email": "default@meta.com",
                        "subs_tier_name": "Muse Pro",
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    usage_tid = db.create_thread(
        title="Muse 用量采样会话",
        workspace_dir=str(isolated_env["workspace_dir"]),
        preferred_engine="muse",
    )["id"]
    usage_msg = db.add_message(
        thread_id=usage_tid,
        role="assistant",
        content="已完成代码重构",
        engine="muse",
        model="muse-spark-1.3",
        exit_id="home_proxy",
        status="done",
    )
    db.update_message(
        int(usage_msg["id"]),
        input_tokens=40_000,
        output_tokens=10_000,
        cached_tokens=0,
        cost_usd=0.25,
        status="done",
    )

    usage_payloads_by_home: dict[str, tuple[int, str]] = {
        str(home_dir): (
            0,
            json.dumps(
                {
                    "subsTierName": "Muse Pro",
                    "userEmail": "default@meta.com",
                    "allowance": {
                        "window": {"windowDurationMins": 300, "usedPercent": 25.0, "resetsAtMs": reset_5h_ms},
                        "weekly": {"usedPercent": 10.0, "resetsAtMs": reset_wk_ms},
                    },
                }
            ),
        ),
    }

    class _FakeProc:
        def __init__(self, returncode: int, stdout_bytes: bytes = b"") -> None:
            self.returncode = returncode
            self._stdout = stdout_bytes

        async def communicate(self, input_bytes: bytes | None = None) -> tuple[bytes, bytes]:
            return self._stdout, b""

        def kill(self) -> None:
            self.returncode = -9

        async def wait(self) -> int:
            return self.returncode

    async def _fake_subprocess_exec(*cmd: str, **kwargs: Any) -> _FakeProc:
        # muse auth set 模拟离线回退，以检验 http_routes 原生 0600 原子落盘逻辑
        if len(cmd) >= 3 and cmd[1:3] == ("auth", "set"):
            return _FakeProc(returncode=1)
        if len(cmd) >= 2 and cmd[1] == "usage":
            sub_home = str((kwargs.get("env") or {}).get("HOME") or "")
            rc, out_str = usage_payloads_by_home.get(sub_home, (1, "Not logged in"))
            return _FakeProc(returncode=rc, stdout_bytes=out_str.encode("utf-8"))
        return _FakeProc(returncode=1)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", _fake_subprocess_exec)
    monkeypatch.setattr(usage_core.QuotaInspector, '_engine_installed', staticmethod(lambda engine: True))
    app = build_api_app(db, runner.exit_router, runner)

    async def _scenario() -> None:
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50001))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers=TAILNET_HEADERS,
        ) as client:
            # 1) add 新增两个子账号（acct2 与 acct3）
            r_add2 = await client.post("/api/engine-accounts/muse/add", json={"name": "测试二号"})
            assert r_add2.status_code == 200, r_add2.text
            acct2 = r_add2.json()["items"][-1]["id"]
            acct2_home = accounts_root / "muse" / acct2
            assert acct2_home.is_dir()

            r_add3 = await client.post("/api/engine-accounts/muse/add", json={"name": "团队三号"})
            assert r_add3.status_code == 200, r_add3.text
            acct3 = r_add3.json()["items"][-1]["id"]
            acct3_home = accounts_root / "muse" / acct3
            assert acct3_home.is_dir()

            # 2) rename 改名 acct2
            r_ren = await client.post(
                "/api/engine-accounts/muse/rename",
                json={"account": acct2, "name": "主力 API 账号"},
            )
            assert r_ren.status_code == 200, r_ren.text
            assert any(it["id"] == acct2 and it["name"] == "主力 API 账号" for it in r_ren.json()["items"])

            # 3) switch 切换当前活跃账号为 acct2
            r_sw = await client.post("/api/engine-accounts/muse/switch", json={"account": acct2})
            assert r_sw.status_code == 200
            assert r_sw.json()["active"] == acct2

            # 4) POST /api/providers/muse-key 写入密钥
            secret_key = 'sk-' + 'muse-fixture-account2-9911'
            r_save = await client.post(
                "/api/providers/muse-key",
                json={"account": acct2, "api_key": secret_key},
            )
            assert r_save.status_code == 200, r_save.text
            save_json = r_save.json()
            assert secret_key not in r_save.text
            assert save_json["ok"] is True
            assert save_json["account"] == acct2
            assert save_json["muse_auth"]["logged_in"] is True
            assert save_json["muse_auth"]["auth_mode"] == "api_key"
            assert save_json["muse_config"]["account"] == acct2
            assert save_json["muse_config"]["has_auth"] is True
            assert save_json["muse_config"]["has_key"] is True
            assert save_json["muse_config"]["logged_in"] is True
            assert save_json["muse_config"]["auth_mode"] == "api_key"

            acct2_auth_file = acct2_home / ".config" / "muse" / "auth.json"
            assert acct2_auth_file.is_file()
            assert (acct2_auth_file.stat().st_mode & 0o777) == 0o600
            saved_disk = json.loads(acct2_auth_file.read_text(encoding="utf-8"))
            assert saved_disk["providers"]["meta"]["api_key"] == secret_key

            # key-config 亦严禁泄露明文
            r_kcfg = await client.get(f"/api/engine-accounts/muse/{acct2}/key-config")
            assert r_kcfg.status_code == 200
            assert r_kcfg.json()["has_key"] is True
            assert secret_key not in r_kcfg.text

            # 5) POST /api/providers/muse-key 发送 "__CLEAR__" 清除密钥并安全归档至 .engine-accounts-trash/muse
            r_clear = await client.post(
                "/api/providers/muse-key",
                json={"account": acct2, "api_key": "__CLEAR__"},
            )
            assert r_clear.status_code == 200, r_clear.text
            clear_json = r_clear.json()
            assert not acct2_auth_file.exists(), "清除后原路径不应残留 auth.json 或将 __CLEAR__ 落盘"
            assert clear_json["muse_auth"]["logged_in"] is False
            assert clear_json["muse_auth"]["auth_mode"] == ""
            assert clear_json["muse_config"]["account"] == acct2
            assert clear_json["muse_config"]["has_auth"] is False
            assert clear_json["muse_config"]["has_key"] is False
            assert clear_json["muse_config"]["logged_in"] is False
            assert clear_json["muse_config"]["auth_mode"] == ""

            key_trash_dir = home_dir / ".engine-accounts-trash" / "muse"
            archived_keys = list(key_trash_dir.glob(f"{acct2}-*-auth.json"))
            assert len(archived_keys) == 1
            archived_payload = json.loads(archived_keys[0].read_text(encoding="utf-8"))
            assert archived_payload["providers"]["meta"]["api_key"] == secret_key
            assert "__CLEAR__" not in archived_keys[0].read_text(encoding="utf-8")

            # 6) 为 acct3 写入独立 OAuth 凭据并配置不同窗口百分比，验证 /api/engine-accounts/muse/quotas
            acct3_auth = acct3_home / ".config" / "muse" / "auth.json"
            acct3_auth.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            acct3_auth.write_text(
                json.dumps(
                    {
                        "providers": {
                            "meta": {
                                "mechanism": "oauth",
                                "access_token": "tok_acct3_oauth_secret",
                                "user_email": "team3@meta.com",
                                "subs_tier_name": "Muse Team",
                            }
                        }
                    }
                ),
                encoding="utf-8",
            )
            usage_payloads_by_home[str(acct3_home)] = (
                0,
                json.dumps(
                    {
                        "subsTierName": "Muse Team",
                        "userEmail": "team3@meta.com",
                        "allowance": {
                            "window": {"windowDurationMins": 300, "usedPercent": 50.0, "resetsAtMs": reset_5h_ms},
                            "weekly": {"usedPercent": 20.0, "resetsAtMs": reset_wk_ms},
                        },
                    }
                ),
            )

            r_quotas = await client.get("/api/engine-accounts/muse/quotas?force=true")
            assert r_quotas.status_code == 200, r_quotas.text
            q_data = r_quotas.json()
            assert q_data["ok"] is True
            assert q_data["engine"] == "muse"
            assert q_data["active"] == acct2
            cards_by_id = {c["account_id"]: c for c in q_data["accounts"]}
            assert set(cards_by_id.keys()) == {"default", acct2, acct3}

            # default: 已登录，5h 已用 25%；单条消耗样本覆盖不足，按新门槛拒绝外推上限
            c_def = cards_by_id["default"]
            assert c_def["logged_in"] is True
            assert c_def["is_active"] is False
            assert c_def["account"] == "default@meta.com"
            assert [w["used_pct"] for w in c_def["windows"]] == [25.0, 10.0]
            def_5h_fc = next(f for f in c_def["forecasts"] if f["window"] == "5h")
            assert def_5h_fc["account_id"] == "default"
            assert def_5h_fc["method"] == "insufficient"
            assert def_5h_fc["est_limit_tokens"] is None
            assert def_5h_fc["sample_coverage"] < def_5h_fc["min_sample_coverage"]
            assert "样本不足" in def_5h_fc["note"]

            # acct2: 已清除密钥处于未登录态，且当前为 active
            c_acct2 = cards_by_id[acct2]
            assert c_acct2["logged_in"] is False
            assert c_acct2["is_active"] is True
            assert c_acct2["account_label"] == "主力 API 账号"
            assert c_acct2["windows"] == []
            assert c_acct2["forecasts"] == []

            # acct3: 已登录，5h 已用 50%；同样因样本覆盖不足不外推上限
            c_acct3 = cards_by_id[acct3]
            assert c_acct3["logged_in"] is True
            assert c_acct3["is_active"] is False
            assert c_acct3["account"] == "team3@meta.com"
            assert [w["used_pct"] for w in c_acct3["windows"]] == [50.0, 20.0]
            acct3_5h_fc = next(f for f in c_acct3["forecasts"] if f["window"] == "5h")
            assert acct3_5h_fc["account_id"] == acct3
            assert acct3_5h_fc["method"] == "insufficient"
            assert acct3_5h_fc["est_limit_tokens"] is None

            # 7) remove 移除当前活跃的 acct2：安全归档目录至 .engine-accounts-trash 并自动回退 active='default'
            (acct2_home / "marker.txt").write_text("keep-safe-in-trash", encoding="utf-8")
            r_rm = await client.post("/api/engine-accounts/muse/remove", json={"account": acct2})
            assert r_rm.status_code == 200, r_rm.text
            rm_json = r_rm.json()
            assert rm_json["active"] == "default"
            assert all(it["id"] != acct2 for it in rm_json["items"])
            assert not acct2_home.exists()

            archived_dirs = list((home_dir / ".engine-accounts-trash").glob(f"muse-{acct2}-*"))
            assert len(archived_dirs) == 1
            assert (archived_dirs[0] / "marker.txt").read_text(encoding="utf-8") == "keep-safe-in-trash"

    asyncio.run(_scenario())


# ============================================================================
# 测试 3：pty_manager 提取 muse login 授权链接与设备码（含 tput sgr0 \x1b(B）
# ============================================================================


def test_pty_manager_extracts_muse_login_url_and_device_codes(isolated_env: dict[str, Any]) -> None:
    """验证 muse login 输出的 auth.meta.com 授权链接与无连字符/有连字符设备码提取（含 \\x1b(B 转义序列）。"""
    exit_router = isolated_env["exit_router"]

    # 1) 单行提示 + 无连字符 8 位设备码 + tput bold (\x1b[1m) 与 tput sgr0 (\x1b(B\x1b[m)
    sess_inline = InteractivePtySession(exit_router, cwd=str(isolated_env["workspace_dir"]), engine="muse")
    muse_url_1 = "https://auth.meta.com/oidc/device/?user_code=ABCD1234"
    pty_out_1 = (
        f"\r\nOpen this page to sign in:\r\n"
        f"  {muse_url_1}\r\n"
        f"Confirm this code matches: \x1b[1mABCD1234\x1b(B\x1b[m\r\n"
    )
    hints_1 = sess_inline.extract_auth_hints(pty_out_1)
    assert hints_1 == {"url": muse_url_1, "code": "ABCD1234"}

    # 2) 真实启动器双行输出（Confirm this code matches:\n  <bold>CODE<sgr0>）且跨 PTY 分片读取
    sess_multiline = InteractivePtySession(exit_router, cwd=str(isolated_env["workspace_dir"]), engine="muse")
    muse_url_2 = "https://auth.meta.com/device/verify?client_id=1031625952748946"
    h_url = sess_multiline.extract_auth_hints(f"Open this page to sign in:\r\n  {muse_url_2}\r\nConfirm this code matches:\r\n")
    assert h_url == {"url": muse_url_2}
    h_code = sess_multiline.extract_auth_hints("  \x1b[1mMUSE9876\x1b(B\x1b[m\r\nWaiting for approval... ")
    assert h_code == {"url": muse_url_2, "code": "MUSE9876"}

    # 3) 带连字符设备码 + tput sgr0 \x1b(B\x1b[m
    sess_hyphen = InteractivePtySession(exit_router, cwd=str(isolated_env["workspace_dir"]), engine="muse")
    muse_url_3 = "https://auth.meta.com/oidc/device/?code=WXYZ-5678"
    pty_out_3 = (
        f"Open this page to sign in:\r\n  {muse_url_3}\r\n"
        f"Confirm this code matches:\r\n  \x1b[1mWXYZ-5678\x1b(B\x1b[m\r\n"
    )
    hints_3 = sess_hyphen.extract_auth_hints(pty_out_3)
    assert hints_3 == {"url": muse_url_3, "code": "WXYZ-5678"}


# ============================================================================
# 测试 4：ProactiveDotsManager 与 /api/dots 全链路验证
# ============================================================================


def test_dots_schedule_calculations_and_once_auto_disable(
    isolated_env: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证 interval / daily / cron（含周日 0 与 7）/ once (+15m) 四种调度计算，以及 once 单次触发后自动停用。"""
    db: HubDatabase = isolated_env["db"]
    runner: ThreadRunManager = isolated_env["runner"]
    ws_dir = str(isolated_env["workspace_dir"])

    # 基准时间：2026-12-05 22:10:00（周六），次日 2026-12-06 为周日
    base_dt = datetime.datetime(2026, 12, 5, 22, 10, 0)
    base_ts = base_dt.timestamp()

    # 1) interval
    assert validate_and_compute_next_run("interval", "30m", base_ts=base_ts) == base_ts + 1800.0
    assert validate_and_compute_next_run("interval", "60", base_ts=base_ts) == base_ts + 3600.0

    # 2) daily（当天未过点 vs 当天已过点顺延次日）
    assert validate_and_compute_next_run("daily", "23:05", base_ts=base_ts) == datetime.datetime(
        2026, 12, 5, 23, 5, 0
    ).timestamp()
    assert validate_and_compute_next_run("daily", "09:30", base_ts=base_ts) == datetime.datetime(
        2026, 12, 6, 9, 30, 0
    ).timestamp()

    # 3) cron（含周日 0 与 7 等价映射）
    expected_sunday_ts = datetime.datetime(2026, 12, 6, 8, 15, 0).timestamp()
    assert validate_and_compute_next_run("cron", "15 8 * * 0", base_ts=base_ts) == expected_sunday_ts
    assert validate_and_compute_next_run("cron", "15 8 * * 7", base_ts=base_ts) == expected_sunday_ts
    assert validate_and_compute_next_run("cron", "15 8 * * 0,7", base_ts=base_ts) == expected_sunday_ts

    # 4) once (+15m) 计算与到期抢占后自动停用闭环
    assert validate_and_compute_next_run("once", "+15m", base_ts=base_ts) == base_ts + 900.0

    async def _fake_exec(**kw: Any):
        acc = kw["acc"]
        acc.content = "[静默巡检正常] 单次延迟任务已完成。"
        return acc, 0, ""

    monkeypatch.setattr(runner, "_execute_cli_once", _fake_exec)
    dots_mgr = ProactiveDotsManager(db, runner)
    app = build_api_app(db, runner.exit_router, runner, dots=dots_mgr)

    async def _once_lifecycle() -> None:
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50001))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers=TAILNET_HEADERS,
        ) as client:
            before = time.time()
            r_create = await client.post(
                "/api/dots",
                json={
                    "title": "15 分钟后单次复查",
                    "goal_prompt": "检查临时构建产物是否清理完成",
                    "workspace_dir": ws_dir,
                    "schedule_kind": "once",
                    "schedule_expr": "+15m",
                    "engine": "codex",
                },
            )
            assert r_create.status_code == 200, r_create.text
            created = r_create.json()["task"]
            assert created["enabled"] is True
            assert before + 895.0 <= created["next_run_at"] <= time.time() + 905.0

            # 推进时钟触发一次到期调度
            launched = await dots_mgr.tick(now_ts=created["next_run_at"] + 1.0)
            assert launched == 1
            if runner._active_tasks:
                await asyncio.gather(*list(runner._active_tasks.values()))

            after_task = dots_mgr.get_task(created["id"])
            assert after_task is not None
            assert after_task["enabled"] is False
            assert after_task["next_run_at"] == 0.0
            assert after_task["run_count"] == 1

            # 再次 tick 绝不会重复触发
            launched_again = await dots_mgr.tick(now_ts=created["next_run_at"] + 3600.0)
            assert launched_again == 0

    asyncio.run(_once_lifecycle())


def test_dots_dual_instance_atomic_claim_and_drain_stop(isolated_env: dict[str, Any]) -> None:
    """验证蓝绿双实例并发调用 claim_due_dots_tasks 仅唯一实例抢占成功，以及 DrainControl.begin 停止旧槽抢占。"""
    db_path: Path = isolated_env["db_path"]
    db_blue: HubDatabase = isolated_env["db"]
    runner: ThreadRunManager = isolated_env["runner"]
    ws_dir = str(isolated_env["workspace_dir"])

    now_ts = time.time()
    due_task = db_blue.create_dots_task(
        title="双槽防重并发巡检",
        goal_prompt="检查核心服务存活状态",
        workspace_dir=ws_dir,
        schedule_kind="interval",
        schedule_expr="30m",
        engine="codex",
        enabled=True,
        next_run_at=now_ts - 5.0,
    )

    with closing(HubDatabase(db_path)) as db_green:
        barrier = threading.Barrier(2)

        def _claim_worker(db_inst: HubDatabase, inst_id: str) -> list[dict[str, Any]]:
            barrier.wait(timeout=5.0)
            return db_inst.claim_due_dots_tasks(
                now_ts,
                inst_id,
                ProactiveDotsManager._next_schedule_for_claim,
                lease_sec=900.0,
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            fut_blue = pool.submit(_claim_worker, db_blue, "hub-blue-slot")
            fut_green = pool.submit(_claim_worker, db_green, "hub-green-slot")
            claimed_blue = fut_blue.result(timeout=5.0)
            claimed_green = fut_green.result(timeout=5.0)

        total_claimed = len(claimed_blue) + len(claimed_green)
        assert total_claimed == 1, f"双实例并发抢占只能成功 1 个，实际 blue={len(claimed_blue)}, green={len(claimed_green)}"
        winner_id = "hub-blue-slot" if claimed_blue else "hub-green-slot"
        persisted = db_blue.get_dots_task(due_task["id"])
        assert persisted is not None
        assert persisted["lease_instance_id"].startswith(winner_id + ":")
        assert persisted["last_status"] == "running"
        assert persisted["next_run_at"] == pytest.approx(now_ts + 1800.0)

    # 验证 DrainControl.begin() 立即调用 dots.stop() 停止旧槽后台轮询抢占
    async def _drain_stops_dots() -> None:
        dots_mgr = ProactiveDotsManager(db_blue, runner)
        checkin_mgr = WorkBuddyCheckinManager(db=db_blue, exit_router=runner.exit_router)
        bridge_mgr = PCBridgeManager(db=db_blue, runner=runner)
        control = DrainControl(runner, bridge_mgr, checkin_mgr, dots=dots_mgr)

        dots_mgr.start()
        assert dots_mgr._stopped is False
        assert dots_mgr._poll_task is not None and not dots_mgr._poll_task.done()

        try:
            st = await control.begin(DrainOptions(grace_sec=0.05, max_wait_sec=0.2))
            assert st["draining"] is True
            assert dots_mgr._stopped is True
            assert dots_mgr._poll_task is None
        finally:
            await dots_mgr.stop()
            await control.close(db_blue)

    asyncio.run(_drain_stops_dots())


def test_dots_three_outcomes_and_non_default_account_isolation(
    isolated_env: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证三态结果闭环（silent 消红点、notified 保未读、needs_confirm 入待办收件箱）及绑定非默认账号不污染全局活跃账号。"""
    db: HubDatabase = isolated_env["db"]
    runner: ThreadRunManager = isolated_env["runner"]
    ws_dir = str(isolated_env["workspace_dir"])

    # 先让 muse 默认账号处于已登录状态，再添加非默认账号，验证不会覆盖全局活跃账号 'default'
    muse_auth_dir = isolated_env["home_dir"] / ".config" / "muse"
    muse_auth_dir.mkdir(parents=True, exist_ok=True)
    (muse_auth_dir / "auth.json").write_text(
        '{"providers":{"meta":{"mechanism":"api_key","api_key":"test-default-key"}}}\n',
        encoding="utf-8",
    )
    alt_acct = ea.change(db, "muse", name="常驻后台巡检专用号")["items"][-1]["id"]
    assert ea.active(db, "muse") == "default"

    scripted_reply = ""
    observed_turn_accounts: list[tuple[str, str]] = []

    async def _scripted_execute(**kw: Any):
        eng = kw["engine"]
        observed_turn_accounts.append((eng, ea.active(db, eng)))
        acc = kw["acc"]
        acc.content = scripted_reply
        return acc, 0, ""

    monkeypatch.setattr(runner, "_execute_cli_once", _scripted_execute)
    dots_mgr = ProactiveDotsManager(db, runner)
    app = build_api_app(db, runner.exit_router, runner, dots=dots_mgr)

    async def _scenario() -> None:
        nonlocal scripted_reply
        transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50001))
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers=TAILNET_HEADERS,
        ) as client:
            # 创建绑定非默认 Muse 账号 alt_acct 的常驻任务
            r_create = await client.post(
                "/api/dots",
                json={
                    "title": "网关与磁盘巡检任务",
                    "goal_prompt": "检查磁盘余量、反向隧道与后台队列健康状态",
                    "workspace_dir": ws_dir,
                    "schedule_kind": "interval",
                    "schedule_expr": "60m",
                    "engine": "muse",
                    "account_id": alt_acct,
                    "permission_mode": "delegate",
                    "notify_policy": "important",
                    "thread_mode": "new_each",
                },
            )
            assert r_create.status_code == 200, r_create.text
            task_id = r_create.json()["task"]["id"]
            assert ea.active(db, "muse") == "default"

            # --- 状态 1：[静默巡检正常] -> 自动 mark_thread_read (unread_done == 0)，outcome == 'silent' ---
            scripted_reply = "[静默巡检正常] 所有磁盘分区使用率低于 55%，隧道延迟稳定。"
            r_run1 = await client.post(f"/api/dots/{task_id}/run-now")
            assert r_run1.status_code == 200, r_run1.text
            tid_silent = r_run1.json()["thread_id"]
            await asyncio.gather(*list(runner._active_tasks.values()))

            t_silent = db.get_thread(tid_silent)
            assert t_silent is not None
            assert t_silent["unread_done"] == 0
            runs_1 = (await client.get(f"/api/dots/{task_id}/runs")).json()["runs"]
            assert runs_1[0]["outcome"] == "silent"
            assert runs_1[0]["status"] == "ok_silent"
            inbox_1 = (await client.get("/api/inbox")).json()
            assert all(it["thread_id"] != tid_silent for it in inbox_1["items"])

            # --- 状态 2：普通重要发现 -> 保留 unread_done == 1，outcome == 'notified' ---
            scripted_reply = "巡检发现：/var/log 在过去 1 小时新增 1.8GB 归档日志，当前空间充足但建议关注。"
            r_run2 = await client.post(f"/api/dots/{task_id}/run-now")
            assert r_run2.status_code == 200, r_run2.text
            tid_notified = r_run2.json()["thread_id"]
            await asyncio.gather(*list(runner._active_tasks.values()))

            t_notified = db.get_thread(tid_notified)
            assert t_notified is not None
            assert t_notified["unread_done"] == 1
            runs_2 = (await client.get(f"/api/dots/{task_id}/runs")).json()["runs"]
            assert runs_2[0]["outcome"] == "notified"
            assert runs_2[0]["status"] == "notified"

            # --- 状态 3：末尾带确认问句 -> 自动归类 outcome == 'needs_confirm' 并进入 GET /api/inbox ---
            scripted_reply = (
                "巡检发现备用隧道出现连续握手超时，恢复需重拉转发守护进程。\n"
                "请确认是否执行重启备用隧道守护进程？"
            )
            r_run3 = await client.post(f"/api/dots/{task_id}/run-now")
            assert r_run3.status_code == 200, r_run3.text
            tid_confirm = r_run3.json()["thread_id"]
            await asyncio.gather(*list(runner._active_tasks.values()))

            t_confirm = db.get_thread(tid_confirm)
            assert t_confirm is not None
            runs_3 = (await client.get(f"/api/dots/{task_id}/runs")).json()["runs"]
            assert runs_3[0]["outcome"] == "needs_confirm"
            assert runs_3[0]["status"] == "needs_confirm"

            dots_list = (await client.get("/api/dots")).json()
            assert dots_list["summary"]["needs_confirm"] == 1
            assert dots_list["summary"]["notified_today"] >= 1
            assert dots_list["summary"]["silent_today"] >= 1

            inbox_3 = (await client.get("/api/inbox")).json()
            confirm_items = [it for it in inbox_3["items"] if it["thread_id"] == tid_confirm]
            assert len(confirm_items) == 1
            assert confirm_items[0]["kind"] == "needs_confirm"
            assert "请确认是否执行" in confirm_items[0]["excerpt"]
            assert inbox_3["counts"]["needs_confirm"] >= 1

            # --- 验证非默认 account_id 隔离性：三轮执行内部均为 alt_acct，而全局默认账号始终保持 'default' ---
            assert observed_turn_accounts == [
                ("muse", alt_acct),
                ("muse", alt_acct),
                ("muse", alt_acct),
            ]
            assert ea.active(db, "muse") == "default"
            r_accts = await client.get("/api/engine-accounts/muse")
            assert r_accts.status_code == 200
            assert r_accts.json()["active"] == "default"

    asyncio.run(_scenario())


def test_dots_late_callback_and_draining_heartbeat(isolated_env, monkeypatch):
    db, runner = isolated_env['db'], isolated_env['runner']
    task = db.create_dots_task(workspace_dir=str(isolated_env['workspace_dir']), thread_mode='new_each',
                               enabled=True, next_run_at=1, schedule_expr='1m')
    tid = task['id']
    callbacks = []
    async def start_turn(**kwargs):
        callbacks.append(kwargs['on_turn_finished'])
    monkeypatch.setattr(runner, 'start_turn', start_turn)
    async def scenario():
        mgr = ProactiveDotsManager(db, runner)
        old = await mgr.trigger_task_now(tid)
        with pytest.raises(RuntimeError, match='运行中'):
            await mgr.trigger_task_now(tid)
        token = db.get_dots_task(tid)['lease_instance_id']
        await mgr.stop()
        db.update_dots_task(tid, lease_until=time.time()+1)
        mgr.renew_leases()
        assert db.get_dots_task(tid)['lease_until'] > time.time()+850
        peer = ProactiveDotsManager(db, runner)
        assert await peer.tick(now_ts=time.time()+100) == 0
        # 模拟心跳丢失后重新领取；两轮即便归属同一实例也须分开。
        db.update_dots_task(tid, lease_until=1)
        assert await peer.tick() == 1
        newer = db.get_dots_task(tid)
        assert newer['lease_instance_id'] != token
        mgr.renew_leases()
        assert db.get_dots_task(tid)['lease_until'] == newer['lease_until']
        for _ in range(2):
            callbacks[0]({'status':'done', 'content':'旧轮完成'})
        row = db.get_dots_task(tid)
        assert (row['lease_instance_id'], row['last_status'], row['run_count']) == (newer['lease_instance_id'], 'running', 1)
        runs = {r['id']: r for r in db.list_dots_runs(tid)}
        assert runs[old['run_id']]['status'] == 'notified'
        assert sum(r['status'] == 'running' for r in runs.values()) == 1
        callbacks[1]({'status':'done', 'content':'新轮完成'})
        row = db.get_dots_task(tid)
        assert (row['lease_instance_id'], row['last_status'], row['run_count']) == ('', 'notified', 2)
    asyncio.run(scenario())


def test_dots_only_active_slot_claims(isolated_env, monkeypatch, tmp_path):
    db, runner = isolated_env['db'], isolated_env['runner']
    mgr = ProactiveDotsManager(db, runner)
    task = db.create_dots_task(enabled=True, next_run_at=1, schedule_expr='5m',
                               workspace_dir=str(isolated_env['workspace_dir']))
    path = tmp_path / 'router.json'
    monkeypatch.setattr(proactive_dots, 'HUB_SLOT', 'blue')
    monkeypatch.setenv('HUB_ROUTER_STATE_PATH', str(path))
    start = AsyncMock()
    monkeypatch.setattr(runner, 'start_turn', start)
    async def scenario():
        for state in (None, 'broken', '[]', '{"active_slot":"green"}'):
            if state is not None:
                path.write_text(state)
            assert await mgr.tick() == 0
            with pytest.raises(RuntimeError, match='不是主槽'):
                await mgr.trigger_task_now(task['id'])
            assert db.get_dots_task(task['id'])['next_run_at'] == 1
        path.write_text('{"active_slot":"blue"}')
        assert await mgr.tick() == 1
        start.assert_awaited_once()
    asyncio.run(scenario())
