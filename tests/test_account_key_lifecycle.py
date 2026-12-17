from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules import account_keys, cli_platform
from modules import config as hub_config
from modules import engine_accounts as ea
from modules import http_routes
from modules import usage_core
from modules.account_keys import (
    ACCOUNT_KEY_ADAPTERS,
    account_has_stored_key,
    clear_account_key,
    describe_account_key,
    is_key_engine_supported,
    legacy_key_config,
    legacy_save_payload,
    list_supported_key_engines,
    set_account_key,
)
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """构造完全隔离的临时 HOME、账号根目录与 SQLite 数据库。"""
    monkeypatch.delenv("TAILAI_ENGINE_ACCOUNTS", raising=False)
    home_dir = tmp_path / "home"
    home_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
    accounts_root = home_dir / ".engine-accounts"
    accounts_root.mkdir(parents=True, mode=0o700, exist_ok=True)

    monkeypatch.setattr(ea, "HOME_DIR", home_dir)
    monkeypatch.setattr(ea, "ROOT", accounts_root)
    monkeypatch.setattr(hub_config, "HOME_DIR", home_dir)
    monkeypatch.setattr(usage_core, "HOME_DIR", home_dir)
    monkeypatch.setattr(usage_core, "_get_tailai_home", lambda: home_dir)
    # 开源版启用了全局登录守卫；Key 生命周期测试统一使用已认证请求。
    from modules import auth_core
    monkeypatch.setattr(auth_core.AuthManager, "is_cookie_valid", lambda self, token: True)

    db = HubDatabase(tmp_path / "data" / "hub.db")
    try:
        yield {
            "tmp_path": tmp_path,
            "home_dir": home_dir,
            "accounts_root": accounts_root,
            "db": db,
        }
    finally:
        db.close()


def _add_account(db: HubDatabase, engine: str, name: str = "第二账号") -> str:
    return ea.change(db, engine, name=name)["items"][-1]["id"]


def _assert_no_secret(payload: Any, secret: str) -> None:
    assert secret not in json.dumps(payload, ensure_ascii=False)


def test_registry_and_unsupported_engine(env: dict[str, Any]) -> None:
    """验证注册表、对外辅助函数以及不支持引擎的明确返回。"""
    db = env["db"]
    assert set(list_supported_key_engines()) == {"glm", "kimi", "muse"}
    assert is_key_engine_supported("glm") is True
    assert is_key_engine_supported("kimi") is True
    assert is_key_engine_supported("muse") is True
    assert is_key_engine_supported("codex") is False
    assert set(ACCOUNT_KEY_ADAPTERS.keys()) == {"glm", "kimi", "muse"}

    state = describe_account_key(db, "codex", "default")
    assert state["supported"] is False
    assert state["engine"] == "codex"
    assert state["account"] == "default"
    assert state["has_key"] is False
    assert state["masked_key"] == ""
    assert state["logged_in"] is False
    assert state["auth_mode"] == "none"
    assert state["can_clear"] is False
    assert state["supports_oauth"] is False
    assert state["options"] == {}
    assert state["option_schema"] == []
    assert state["hint"] == ""

    with pytest.raises(ValueError, match="不支持"):
        set_account_key(db, "codex", "default", "sk-anything-123456")
    with pytest.raises(ValueError, match="不支持"):
        clear_account_key(db, "codex", "default")
    assert account_has_stored_key(db, "codex", "default") is False


def test_glm_lifecycle_isolation_validation_and_legacy(env: dict[str, Any]) -> None:
    """验证 GLM 适配器描述、写入、清除、站点校验、账号隔离与旧语义兼容。"""
    db = env["db"]
    default_key = "fixture-glm-default-1234567890"

    initial = describe_account_key(db, "glm", "default")
    assert initial["supported"] is True
    assert initial["engine"] == "glm"
    assert initial["account"] == "default"
    assert initial["has_key"] is False
    assert initial["logged_in"] is False
    assert initial["auth_mode"] == "none"
    assert initial["can_clear"] is False
    assert initial["supports_oauth"] is False
    assert initial["options"] == {"site": "cn"}
    schema = initial["option_schema"]
    assert len(schema) == 1
    assert schema[0]["key"] == "site"
    assert schema[0]["label"] == "站点"
    assert schema[0]["type"] == "select"
    assert {item["value"] for item in schema[0]["options"]} == {"cn", "intl"}
    assert initial["hint"]

    saved = set_account_key(db, "glm", "default", default_key, options={"site": "intl"})
    assert saved["has_key"] is True
    assert saved["logged_in"] is True
    assert saved["auth_mode"] == "api_key"
    assert saved["can_clear"] is True
    assert saved["masked_key"] and saved["masked_key"] != default_key
    assert saved["options"]["site"] == "intl"
    _assert_no_secret(saved, default_key)
    assert account_has_stored_key(db, "glm", "default") is True

    # 新接口拒绝清除哨兵、空值、控制字符与非法站点。
    with pytest.raises(ValueError):
        set_account_key(db, "glm", "default", "__CLEAR__")
    with pytest.raises(ValueError):
        set_account_key(db, "glm", "default", "")
    with pytest.raises(ValueError):
        set_account_key(db, "glm", "default", "sk-bad\nkey-123456")
    with pytest.raises(ValueError):
        set_account_key(db, "glm", "default", "sk-valid-key-123456", options={"site": "mars"})

    # 旧兼容语义：空值保留原 Key，仅更新站点；非法站点回退 cn。
    kept = set_account_key(db, "glm", "default", "", options={"site": "cn"}, legacy_compat=True)
    assert kept["has_key"] is True
    assert kept["options"]["site"] == "cn"
    assert kept["masked_key"] == saved["masked_key"]
    fallback = set_account_key(
        db, "glm", "default", "", options={"site": "bogus"}, legacy_compat=True
    )
    assert fallback["has_key"] is True
    assert fallback["options"]["site"] == "cn"

    # 默认账号与非默认账号严格隔离。
    other = _add_account(db, "glm", "二号 GLM")
    assert describe_account_key(db, "glm", other)["has_key"] is False
    other_key = "fixture-glm-other-0987654321"
    other_state = set_account_key(db, "glm", other, other_key, options={"site": "intl"})
    assert other_state["account"] == other
    assert other_state["has_key"] is True
    assert other_state["options"]["site"] == "intl"
    _assert_no_secret(other_state, other_key)
    assert other_key not in json.dumps(other_state, ensure_ascii=False)

    default_again = describe_account_key(db, "glm", "default")
    assert default_again["has_key"] is True
    assert default_again["options"]["site"] == "cn"
    assert default_again["masked_key"] == saved["masked_key"]
    _assert_no_secret(default_again, default_key)
    _assert_no_secret(default_again, other_key)

    cleared_other = clear_account_key(db, "glm", other)
    assert cleared_other["has_key"] is False
    assert cleared_other["can_clear"] is False
    assert cleared_other["auth_mode"] == "none"
    assert account_has_stored_key(db, "glm", other) is False
    assert account_has_stored_key(db, "glm", "default") is True

    # 旧兼容哨兵清除。
    cleared_default = set_account_key(
        db, "glm", "default", "__CLEAR__", legacy_compat=True
    )
    assert cleared_default["has_key"] is False
    assert account_has_stored_key(db, "glm", "default") is False

    # 旧格式投影。
    save_payload = legacy_save_payload(
        db, "glm", "default", {"api_key": default_key, "site": "intl"}
    )
    assert save_payload["ok"] is True
    assert save_payload["glm_config"]["has_key"] is True
    assert save_payload["glm_config"]["site"] == "intl"
    assert save_payload["glm_config"]["account"] == "default"
    _assert_no_secret(save_payload, default_key)

    legacy_cfg = legacy_key_config(db, "glm", "default")
    assert legacy_cfg["has_key"] is True
    assert legacy_cfg["site"] == "intl"
    assert legacy_cfg["masked_key"]
    _assert_no_secret(legacy_cfg, default_key)

    legacy_keep = legacy_save_payload(
        db, "glm", "default", {"api_key": "", "site": "cn"}
    )
    assert legacy_keep["glm_config"]["has_key"] is True
    assert legacy_keep["glm_config"]["site"] == "cn"
    _assert_no_secret(legacy_keep, default_key)


def test_kimi_dual_mode_and_isolation(env: dict[str, Any]) -> None:
    """验证 Kimi OAuth+Key 双模状态、Key 优先与账号隔离。"""
    db = env["db"]
    home_dir: Path = env["home_dir"]
    oauth_secret = "tok-kimi-oauth-SECRET-11223344"
    oauth_file = home_dir / ".kimi-code" / "credentials" / "main.json"
    oauth_file.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    oauth_file.write_text(
        json.dumps({"access_token": oauth_secret, "email": "kimi@example.invalid"}),
        encoding="utf-8",
    )

    oauth_state = describe_account_key(db, "kimi", "default")
    assert oauth_state["supported"] is True
    assert oauth_state["has_key"] is False
    assert oauth_state["masked_key"] == ""
    assert oauth_state["logged_in"] is True
    assert oauth_state["auth_mode"] == "oauth"
    assert oauth_state["can_clear"] is False
    assert oauth_state["supports_oauth"] is True
    assert "优先使用 API Key" in oauth_state["hint"]
    assert oauth_state["options"] == {}
    assert oauth_state["option_schema"] == []
    _assert_no_secret(oauth_state, oauth_secret)

    default_key = "fixture-kimi-default-55667788"
    key_state = set_account_key(db, "kimi", "default", default_key)
    assert key_state["has_key"] is True
    assert key_state["logged_in"] is True
    assert key_state["auth_mode"] == "api_key"
    assert key_state["masked_key"] and key_state["masked_key"] != default_key
    assert key_state["can_clear"] is True
    _assert_no_secret(key_state, default_key)
    _assert_no_secret(key_state, oauth_secret)
    assert oauth_file.is_file(), "写入 API Key 不应破坏本地 OAuth 凭据"

    other = _add_account(db, "kimi", "二号 Kimi")
    other_initial = describe_account_key(db, "kimi", other)
    assert other_initial["account"] == other
    assert other_initial["has_key"] is False
    assert other_initial["logged_in"] is False
    assert other_initial["auth_mode"] == "none"

    other_key = "fixture-kimi-other-99001122"
    other_state = set_account_key(db, "kimi", other, other_key)
    assert other_state["has_key"] is True
    assert other_state["auth_mode"] == "api_key"
    _assert_no_secret(other_state, other_key)
    assert other_key not in json.dumps(other_state, ensure_ascii=False)

    default_again = describe_account_key(db, "kimi", "default")
    assert default_again["has_key"] is True
    assert default_again["masked_key"] == key_state["masked_key"]
    _assert_no_secret(default_again, default_key)
    _assert_no_secret(default_again, other_key)

    cleared_other = clear_account_key(db, "kimi", other)
    assert cleared_other["has_key"] is False
    assert cleared_other["logged_in"] is False
    assert cleared_other["auth_mode"] == "none"
    assert account_has_stored_key(db, "kimi", other) is False
    assert account_has_stored_key(db, "kimi", "default") is True

    # 清除默认账号 Key 后回退到本地 OAuth 双模态。
    cleared_default = clear_account_key(db, "kimi", "default")
    assert cleared_default["has_key"] is False
    assert cleared_default["logged_in"] is True
    assert cleared_default["auth_mode"] == "oauth"
    assert account_has_stored_key(db, "kimi", "default") is False

    # 新接口校验。
    with pytest.raises(ValueError):
        set_account_key(db, "kimi", "default", "__CLEAR__")
    with pytest.raises(ValueError):
        set_account_key(db, "kimi", "default", "")
    with pytest.raises(ValueError):
        set_account_key(db, "kimi", "default", "sk-kimi\x00bad-key")

    # 旧兼容语义：空值与哨兵均清除 DB Key。
    legacy_set = legacy_save_payload(db, "kimi", "default", {"api_key": default_key})
    assert legacy_set["ok"] is True
    assert legacy_set["kimi_config"]["has_key"] is True
    assert legacy_set["kimi_config"]["account"] == "default"
    _assert_no_secret(legacy_set, default_key)
    legacy_cfg = legacy_key_config(db, "kimi", "default")
    assert legacy_cfg["has_key"] is True
    assert legacy_cfg["masked_key"]
    _assert_no_secret(legacy_cfg, default_key)
    legacy_empty = set_account_key(db, "kimi", "default", "", legacy_compat=True)
    assert legacy_empty["has_key"] is False
    assert legacy_empty["auth_mode"] == "oauth"
    set_account_key(db, "kimi", "default", default_key)
    legacy_clear = set_account_key(db, "kimi", "default", "__CLEAR__", legacy_compat=True)
    assert legacy_clear["has_key"] is False
    assert legacy_clear["auth_mode"] == "oauth"


def test_muse_file_key_write_clear_archive_and_modes(env: dict[str, Any]) -> None:
    """验证 Muse 文件态 Key 写入、0600 权限、归档清除、双模状态与账号隔离。"""
    db = env["db"]
    home_dir: Path = env["home_dir"]
    accounts_root: Path = env["accounts_root"]

    initial = describe_account_key(db, "muse", "default")
    assert initial["supported"] is True
    assert initial["has_key"] is False
    assert initial["masked_key"] == ""
    assert initial["logged_in"] is False
    assert initial["auth_mode"] == "none"
    assert initial["can_clear"] is False
    assert initial["supports_oauth"] is True
    assert "优先使用 API Key" in initial["hint"]
    assert initial["options"] == {}
    assert initial["option_schema"] == []
    assert account_has_stored_key(db, "muse", "default") is False

    default_key = "fixture-muse-default-33445566"
    saved = set_account_key(db, "muse", "default", default_key)
    assert saved["has_key"] is True
    assert saved["logged_in"] is True
    assert saved["auth_mode"] == "api_key"
    assert saved["can_clear"] is True
    assert saved["masked_key"] and saved["masked_key"] != default_key
    _assert_no_secret(saved, default_key)
    assert account_has_stored_key(db, "muse", "default") is True

    default_auth_file = home_dir / ".config" / "muse" / "auth.json"
    assert default_auth_file.is_file()
    assert (default_auth_file.stat().st_mode & 0o777) == 0o600
    saved_disk = json.loads(default_auth_file.read_text(encoding="utf-8"))
    assert saved_disk["providers"]["meta"]["api_key"] == default_key

    # 新接口校验：非空、字符串、无控制字符、≤4096、无空白、拒绝清除哨兵。
    for bad_value in (
        "__CLEAR__",
        "",
        "   ",
        "sk-muse with space",
        " sk-muse-leading-space",
        "sk-muse\nnewline",
        "sk-muse\x00null",
        "x" * 4097,
        12345,
    ):
        with pytest.raises(ValueError):
            set_account_key(db, "muse", "default", bad_value)

    other = _add_account(db, "muse", "二号 Muse")
    other_home = accounts_root / "muse" / other
    assert describe_account_key(db, "muse", other)["has_key"] is False
    other_key = "fixture-muse-other-77889900"
    other_state = set_account_key(db, "muse", other, other_key)
    assert other_state["account"] == other
    assert other_state["has_key"] is True
    assert other_state["auth_mode"] == "api_key"
    _assert_no_secret(other_state, other_key)
    assert other_key not in json.dumps(other_state, ensure_ascii=False)

    default_again = describe_account_key(db, "muse", "default")
    assert default_again["has_key"] is True
    assert default_again["masked_key"] == saved["masked_key"]
    _assert_no_secret(default_again, default_key)
    _assert_no_secret(default_again, other_key)
    assert default_auth_file.is_file()
    assert json.loads(default_auth_file.read_text(encoding="utf-8"))["providers"]["meta"]["api_key"] == default_key

    other_auth_file = other_home / ".config" / "muse" / "auth.json"
    assert other_auth_file.is_file()
    cleared_other = clear_account_key(db, "muse", other)
    assert cleared_other["has_key"] is False
    assert cleared_other["logged_in"] is False
    assert cleared_other["auth_mode"] == "none"
    assert not other_auth_file.exists()
    trash_dir = home_dir / ".engine-accounts-trash" / "muse"
    archived = list(trash_dir.glob(f"{other}-*-auth.json"))
    assert len(archived) == 1
    assert (archived[0].stat().st_mode & 0o777) == 0o600
    assert json.loads(archived[0].read_text(encoding="utf-8"))["providers"]["meta"]["api_key"] == other_key
    assert account_has_stored_key(db, "muse", other) is False
    assert account_has_stored_key(db, "muse", "default") is True

    # OAuth 双模文件：无 API Key 时 has_key=False，logged_in=True，auth_mode=oauth。
    oauth_secret = "tok-muse-oauth-SECRET-ABCDEF"
    oauth_file = other_home / ".muse" / "auth.json"
    oauth_file.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    oauth_file.write_text(
        json.dumps(
            {
                "providers": {
                    "meta": {
                        "mechanism": "oauth",
                        "access_token": oauth_secret,
                        "user_email": "muse-oauth@example.invalid",
                        "subs_tier_name": "Muse Pro",
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    oauth_state = describe_account_key(db, "muse", other)
    assert oauth_state["has_key"] is False
    assert oauth_state["masked_key"] == ""
    assert oauth_state["logged_in"] is True
    assert oauth_state["auth_mode"] == "oauth"
    assert oauth_state["can_clear"] is False
    assert account_has_stored_key(db, "muse", other) is False
    _assert_no_secret(oauth_state, oauth_secret)

    legacy_cfg = legacy_key_config(db, "muse", other)
    assert legacy_cfg["has_key"] is False
    assert legacy_cfg["logged_in"] is True
    assert legacy_cfg["auth_mode"] == "oauth"
    assert legacy_cfg["account"] == other
    assert legacy_cfg["account_email"] == "muse-oauth@example.invalid"
    assert legacy_cfg["plan"] == "Muse Pro"
    _assert_no_secret(legacy_cfg, oauth_secret)

    # 旧兼容哨兵清除会归档 OAuth 授权文件。
    legacy_clear = set_account_key(db, "muse", other, "__CLEAR__", legacy_compat=True)
    assert legacy_clear["has_key"] is False
    assert legacy_clear["logged_in"] is False
    assert legacy_clear["auth_mode"] == "none"
    assert not oauth_file.exists()
    archived_oauth = list(trash_dir.glob(f"{other}-*-auth.json"))
    assert len(archived_oauth) == 2

    # 旧兼容空值同样归档清除默认账号 Key。
    legacy_empty = set_account_key(db, "muse", "default", "", legacy_compat=True)
    assert legacy_empty["has_key"] is False
    assert not default_auth_file.exists()
    assert list(trash_dir.glob("default-*-auth.json"))

    # 旧格式保存投影。
    save_payload = legacy_save_payload(
        db, "muse", "default", {"api_key": default_key}
    )
    assert save_payload["ok"] is True
    assert save_payload["account"] == "default"
    assert save_payload["muse_auth"]["logged_in"] is True
    assert save_payload["muse_auth"]["auth_mode"] == "api_key"
    assert save_payload["muse_config"]["has_key"] is True
    assert save_payload["muse_config"]["has_auth"] is True
    assert save_payload["muse_config"]["account"] == "default"
    _assert_no_secret(save_payload, default_key)


def test_muse_cli_stdin_has_no_plaintext_in_argv(
    env: dict[str, Any], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """验证 Muse 优先走 muse auth set --api-key-stdin，且明文 Key 不进入命令行参数。"""
    db = env["db"]
    argv_log = tmp_path / "argv.json"
    stdin_log = tmp_path / "stdin.txt"
    monkeypatch.setenv("FAKE_MUSE_ARGV_LOG", str(argv_log))
    monkeypatch.setenv("FAKE_MUSE_STDIN_LOG", str(stdin_log))

    script = tmp_path / "fake_muse.py"
    script.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "from pathlib import Path\n"
        "key = sys.stdin.read().strip()\n"
        "Path(os.environ['FAKE_MUSE_ARGV_LOG']).write_text(json.dumps(sys.argv), encoding='utf-8')\n"
        "Path(os.environ['FAKE_MUSE_STDIN_LOG']).write_text(key, encoding='utf-8')\n"
        "home = Path(os.environ['HOME'])\n"
        "target = home / '.config' / 'muse' / 'auth.json'\n"
        "target.parent.mkdir(parents=True, exist_ok=True)\n"
        "target.write_text(json.dumps({'providers': {'meta': {'mechanism': 'api_key', 'api_key': key}}}), encoding='utf-8')\n",
        encoding="utf-8",
    )
    script.chmod(0o700)
    monkeypatch.setattr(cli_platform, "resolve_cli_binary", lambda *args, **kwargs: str(script))

    secret = "fixture-muse-cli-12345678"
    state = set_account_key(db, "muse", "default", secret)
    assert state["has_key"] is True
    assert state["auth_mode"] == "api_key"
    _assert_no_secret(state, secret)
    assert argv_log.is_file()
    argv_text = argv_log.read_text(encoding="utf-8")
    assert "--api-key-stdin" in argv_text
    assert secret not in argv_text
    assert stdin_log.read_text(encoding="utf-8") == secret


def _api_client(env, monkeypatch):
    """为统一 Key 路由构造隔离 API 客户端与确定性引擎状态。"""
    runner = ThreadRunManager(env["db"], LocalExitProxyRouter())
    monkeypatch.setattr(runner, "inspect_engines_status", AsyncMock(return_value=[]))
    app = http_routes.build_api_app(env["db"], runner.exit_router, runner)
    return TestClient(
        app, headers={"X-Real-IP": "100.64.0.0"}, client=("127.0.0.1", 50001),
    ), runner


@pytest.mark.parametrize("engine", ["glm", "kimi", "muse"])
def test_unified_api_key_http_lifecycle_and_no_plaintext(env, monkeypatch, engine):
    """GET/PUT/DELETE 统一路由完成账号 Key 生命周期且任何响应都不含明文。"""
    db = env["db"]
    account = _add_account(db, engine, f"{engine} 统一路由账号")
    client, runner = _api_client(env, monkeypatch)
    secret = f"sk-{engine}-http-SECRET-1234567890"

    initial = client.get(f"/api/engine-accounts/{engine}/{account}/api-key")
    assert initial.status_code == 200, initial.text
    assert initial.json()["supported"] is True
    assert initial.json()["has_key"] is False

    body = {"api_key": secret}
    if engine == "glm":
        body["options"] = {"site": "intl"}
    saved = client.put(f"/api/engine-accounts/{engine}/{account}/api-key", json=body)
    assert saved.status_code == 200, saved.text
    saved_json = saved.json()
    assert saved_json["ok"] is True and saved_json["has_key"] is True
    assert saved_json["logged_in"] is True and saved_json["can_clear"] is True
    assert set(("engine_accounts", "default_account_meta", "engines")) <= set(saved_json)
    assert secret not in saved.text
    if engine == "glm":
        assert saved_json["options"] == {"site": "intl"}

    rejected = client.put(f"/api/engine-accounts/{engine}/{account}/api-key", json={"api_key": "__CLEAR__"})
    assert rejected.status_code == 400
    assert secret not in rejected.text
    assert client.get(f"/api/engine-accounts/{engine}/{account}/api-key").json()["has_key"] is True

    cleared = client.delete(f"/api/engine-accounts/{engine}/{account}/api-key")
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["has_key"] is False
    assert secret not in cleared.text
    assert runner.inspect_engines_status.await_count == 2


@pytest.mark.parametrize("engine,endpoint,config_key", [
    ("glm", "/api/providers/glm-key", "glm_config"),
    ("kimi", "/api/providers/kimi-key", "kimi_config"),
    ("muse", "/api/providers/muse-key", "muse_config"),
])
def test_legacy_key_routes_match_adapter_payloads(env, monkeypatch, engine, endpoint, config_key):
    """旧保存与 key-config 路由等价于统一适配器投影，并保留 __CLEAR__ 语义。"""
    db = env["db"]
    account = _add_account(db, engine, f"{engine} 旧路由账号")
    client, _runner = _api_client(env, monkeypatch)
    secret = f"sk-{engine}-legacy-SECRET-99887766"
    request_body = {"account": account, "api_key": secret}
    if engine == "glm":
        request_body["site"] = "intl"

    saved = client.post(endpoint, json=request_body)
    assert saved.status_code == 200, saved.text
    saved_json = saved.json()
    assert saved_json["ok"] is True
    assert saved_json[config_key]["account"] == account
    assert saved_json[config_key]["has_key"] is True
    assert secret not in saved.text

    config = client.get(f"/api/engine-accounts/{engine}/{account}/key-config")
    assert config.status_code == 200, config.text
    assert config.json() == account_keys.legacy_key_config(db, engine, account)
    assert config.json()["has_key"] is True
    assert secret not in config.text

    cleared = client.post(endpoint, json={"account": account, "api_key": "__CLEAR__"})
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()[config_key]["has_key"] is False
    assert secret not in cleared.text
    assert account_keys.account_has_stored_key(db, engine, account) is False


def test_unified_api_key_rejects_unsupported_engine_without_secret(env, monkeypatch):
    """未注册 Key 适配器的写入返回 400，且错误响应不回显输入。"""
    client, _runner = _api_client(env, monkeypatch)
    secret = "fixture-unsupported-123456"
    response = client.put("/api/engine-accounts/codex/default/api-key", json={"api_key": secret})
    assert response.status_code == 400
    assert secret not in response.text
