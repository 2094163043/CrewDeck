"""推荐设置弹窗后端契约：白名单、双向持久化与快照精准回滚。"""

import pytest
from fastapi.testclient import TestClient

from modules import subagent_harness as harness
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


NOTIFY_BOOLS = ("task_popup_notify", "browser_notify")
OTHER_BOOLS = (
    "subagent_escalate_effort",
    "auto_title_enabled",
    "auto_switch_account",
    "prefer_expiring_credits",
)
ENUMS = {
    "client_update_channel": ("stable", "beta"),
    "default_relay_handoff_mode": ("none", "links", "summary"),
}
RUNTIME_LIMITS = harness.SUBAGENT_RUNTIME_LIMITS


@pytest.fixture(scope="module")
def hub(tmp_path_factory):
    # 隔离验收进程继承的线上密码模式，避免临时测试库被要求登录。
    with pytest.MonkeyPatch.context() as monkeypatch:
        monkeypatch.setenv("HUB_ACCESS_MODE", "private")
        db = HubDatabase(tmp_path_factory.mktemp("recommended-settings") / "prefs.db")
        router = LocalExitProxyRouter(host="127.0.0.1", port=0)
        runner = ThreadRunManager(db, router)

        async def empty(*args, **kwargs):
            return []

        runner.inspect_engines_status = empty
        router.list_exits_with_status = empty
        app = build_api_app(db, router, runner)
        try:
            with TestClient(app, client=("127.0.0.1", 50000)) as client:
                yield {"client": client, "db": db}
        finally:
            db.close()


@pytest.fixture(autouse=True)
def clean_prefs(hub):
    hub["db"].set_setting("ui_prefs", {})


def save(hub, patch):
    response = hub["client"].post("/api/ui-prefs", json=patch)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    # POST 必须返回最新规范化快照，且与随后 GET、数据库读取完全一致。
    assert body["ui_prefs"] == hub["client"].get("/api/ui-prefs").json()["ui_prefs"]
    assert body["ui_prefs"] == hub["db"].get_setting("ui_prefs")
    return body["ui_prefs"]


@pytest.mark.parametrize("key", NOTIFY_BOOLS + OTHER_BOOLS)
@pytest.mark.parametrize("value", (True, False))
def test_boolean_values_round_trip_including_false(hub, key, value):
    saved = save(hub, {key: value})
    assert key in saved
    assert saved[key] is value
    assert hub["client"].get("/api/ui-prefs").json()["ui_prefs"][key] is value


@pytest.mark.parametrize("key", NOTIFY_BOOLS)
@pytest.mark.parametrize("value", ("false", "true", 0, 1, [], {}))
def test_notification_booleans_reject_non_boolean_values(hub, key, value):
    assert key not in save(hub, {key: value})


@pytest.mark.parametrize("key", NOTIFY_BOOLS + OTHER_BOOLS)
def test_boolean_null_removes_override(hub, key):
    for value in (True, False):
        assert save(hub, {key: value})[key] is value
        saved = save(hub, {key: None})
        assert key not in saved
        assert key not in hub["db"].get_setting("ui_prefs")


@pytest.mark.parametrize("key,values", ENUMS.items())
def test_enum_values_round_trip(hub, key, values):
    for value in values:
        assert save(hub, {key: value})[key] == value
        assert hub["client"].get("/api/ui-prefs").json()["ui_prefs"][key] == value


@pytest.mark.parametrize("key,values", ENUMS.items())
@pytest.mark.parametrize("invalid", ("nightly", "BETA", "", 1, True, [], {}))
def test_invalid_enum_does_not_overwrite_saved_value(hub, key, values, invalid):
    original = values[-1]
    assert save(hub, {key: original})[key] == original
    assert save(hub, {key: invalid})[key] == original
    assert hub["db"].get_setting("ui_prefs")[key] == original


@pytest.mark.parametrize("key,values", ENUMS.items())
def test_invalid_enum_is_not_stored_and_update_channel_defaults_to_stable(hub, key, values):
    assert key not in save(hub, {key: "invalid"})
    if key == "client_update_channel":
        # 缺省即稳定版，不强制写入一个用户从未选择过的覆盖值。
        assert hub["client"].get("/api/ui-prefs").json()["ui_prefs"].get(key, "stable") == "stable"


@pytest.mark.parametrize("key", ENUMS)
def test_enum_null_removes_override(hub, key):
    save(hub, {key: ENUMS[key][-1]})
    assert key not in save(hub, {key: None})


@pytest.mark.parametrize("key", RUNTIME_LIMITS)
def test_runtime_limits_clamp_and_valid_values_persist(hub, key):
    low, high = RUNTIME_LIMITS[key]
    for raw, expected in (
        (low - 100, low),
        (low, low),
        (str((low + high) // 2), (low + high) // 2),
        (high, high),
        (high + 100, high),
        ("invalid", harness.SUBAGENT_RUNTIME_DEFAULTS[key]),
        (True, harness.SUBAGENT_RUNTIME_DEFAULTS[key]),
    ):
        assert save(hub, {key: raw})[key] == expected


@pytest.mark.parametrize("key", harness.SUBAGENT_RUNTIME_DEFAULTS)
def test_runtime_null_removes_override_and_restores_factory_default(hub, key):
    save(hub, {key: RUNTIME_LIMITS[key][1]})
    saved = save(hub, {key: None})
    assert key not in saved
    assert key not in hub["db"].get_setting("ui_prefs")
    assert harness.resolve_subagent_runtime(hub["db"])[key] == harness.SUBAGENT_RUNTIME_DEFAULTS[key]


@pytest.mark.parametrize(
    "raw,expected",
    ((-2, 1), (1, 1), (2, 2), (3, 4), (4, 4), (5, 6), (6, 6),
     (7, 8), (8, 8), (9, 8), (99, 8), (999, 8), (False, 4), ("invalid", 4)),
)
def test_delegate_parallel_range_and_valid_values(hub, raw, expected):
    assert save(hub, {"delegate_max_parallel": raw})["delegate_max_parallel"] == expected


@pytest.mark.parametrize(
    "raw,expected",
    ((-1, 30), (30, 30), ("120", 120), (300, 300), (999, 300), (False, 180), ("invalid", 180)),
)
def test_lock_wait_range_and_valid_values(hub, raw, expected):
    assert save(hub, {"subagent_lock_wait_sec": raw})["subagent_lock_wait_sec"] == expected


def test_parallel_and_lock_wait_null_restore_defaults(hub):
    save(hub, {"delegate_max_parallel": 1, "subagent_lock_wait_sec": 300})
    saved = save(hub, {"delegate_max_parallel": None, "subagent_lock_wait_sec": None})
    assert "delegate_max_parallel" not in saved
    assert "subagent_lock_wait_sec" not in saved
    assert harness.resolve_delegate_max_parallel(hub["db"]) == 4
    assert harness.resolve_lock_wait_sec(hub["db"]) == 180


@pytest.mark.parametrize(
    "patch",
    (
        {"auto_title_engine": "local"},
        {"auto_title_engine": "custom_title"},
        {"auto_title_model": "local-light-model"},
        {"auto_title_engine": "agy", "auto_title_model": "gemini-flash"},
    ),
)
def test_title_light_model_values_round_trip(hub, patch):
    saved = save(hub, patch)
    for key, value in patch.items():
        assert saved[key] == value
        assert hub["client"].get("/api/ui-prefs").json()["ui_prefs"][key] == value


@pytest.mark.parametrize("key", ("auto_title_engine", "auto_title_model"))
def test_title_light_model_remove_keys_deletes_override(hub, key):
    save(hub, {"auto_title_engine": "local", "auto_title_model": "local-light-model"})
    saved = save(hub, {"remove_keys": [key]})
    assert key not in saved
    assert key not in hub["db"].get_setting("ui_prefs")


@pytest.mark.parametrize("key", ("auto_title_engine", "auto_title_model"))
def test_title_light_model_null_keeps_legacy_empty_string_contract(hub, key):
    save(hub, {"auto_title_engine": "local", "auto_title_model": "local-light-model"})
    assert save(hub, {key: None})[key] == ""


def test_snapshot_rollback_restores_values_and_deletes_previously_missing_keys(hub):
    original = {
        "task_popup_notify": False,
        "subagent_step_timeout": 60,
        "delegate_max_parallel": 1,
        "auto_title_enabled": False,
        "client_update_channel": "beta",
    }
    snapshot = save(hub, original)
    changed = {
        "task_popup_notify": True,
        "browser_notify": True,
        "subagent_step_timeout": 600,
        "default_subagent_timeout": 1800,
        "subagent_verify_rounds": 3,
        "delegate_review_rounds": 3,
        "delegate_direct_max_files": 3,
        "delegate_max_parallel": 4,
        "subagent_lock_wait_sec": 300,
        "subagent_escalate_effort": True,
        "auto_title_enabled": True,
        "auto_title_engine": "local",
        "auto_title_model": "local-light-model",
        "auto_switch_account": True,
        "prefer_expiring_credits": True,
        "client_update_channel": "stable",
        "default_relay_handoff_mode": "summary",
    }
    assert save(hub, changed) != snapshot
    # 原本存在的键还原旧值；原本不存在的普通偏好传 null，标题偏好用 remove_keys，
    # 恢复后必须真正缺省，同时保留旧调用方对标题 null 的空串语义。
    restore = {key: snapshot.get(key) for key in changed}
    restore["remove_keys"] = [key for key in changed
        if key not in snapshot and key in ("auto_title_engine", "auto_title_model")]
    restored = save(hub, restore)
    assert restored == snapshot
    assert hub["db"].get_setting("ui_prefs") == snapshot
    assert "browser_notify" not in restored
    assert "default_relay_handoff_mode" not in restored


@pytest.mark.parametrize("level", (6, 8))
def test_snapshot_rollback_restores_delegate_parallel_level(hub, level):
    snapshot = save(hub, {"delegate_max_parallel": level})
    assert snapshot["delegate_max_parallel"] == level
    assert hub["client"].get("/api/ui-prefs").json()["ui_prefs"]["delegate_max_parallel"] == level
    changed_level = 8 if level == 6 else 6
    assert save(hub, {"delegate_max_parallel": changed_level})["delegate_max_parallel"] == changed_level
    restored = save(hub, {"delegate_max_parallel": snapshot["delegate_max_parallel"]})
    assert restored == snapshot
    assert hub["db"].get_setting("ui_prefs") == snapshot


def test_null_for_originally_missing_key_keeps_it_absent(hub):
    for key in (*NOTIFY_BOOLS, *OTHER_BOOLS, *ENUMS, *RUNTIME_LIMITS,
                "delegate_max_parallel", "subagent_lock_wait_sec"):
        assert key not in save(hub, {key: None})
        assert key not in hub["db"].get_setting("ui_prefs")


def test_remove_keys_for_originally_missing_title_keys_keeps_them_absent(hub):
    for key in ("auto_title_engine", "auto_title_model"):
        assert key not in save(hub, {"remove_keys": [key]})
        assert key not in hub["db"].get_setting("ui_prefs")


def test_remove_keys_ignores_unknown_and_sensitive_keys(hub):
    assert save(hub, {"remove_keys": ["password", "api_key", "proxy", "unknown"],
                      "browser_notify": False}) == {"browser_notify": False}


@pytest.mark.parametrize(
    "key",
    (
        "password",
        "api_key",
        "API_KEY",
        "proxy",
        "http_proxy",
        "agents_md",
        "webhook_secret",
        "oauth_token",
        "access_token",
        "authorization",
    ),
)
def test_sensitive_top_level_keys_are_never_persisted(hub, key):
    saved = save(hub, {key: "synthetic-secret-sentinel", "task_popup_notify": False})
    assert saved == {"task_popup_notify": False}
    assert hub["client"].get("/api/ui-prefs").json()["ui_prefs"] == {"task_popup_notify": False}
    assert key not in hub["db"].get_setting("ui_prefs")


def test_sensitive_nested_fields_are_filtered(hub):
    saved = save(hub, {
        "subagent_models": {"codex": {"model": "safe-model", "api_key": "sentinel", "password": "sentinel"}},
        "engine_models": {"codex": {"model": "safe-model", "proxy": "sentinel", "webhook_secret": "sentinel"}},
    })
    assert saved["subagent_models"] == {"codex": {"model": "safe-model", "effort": ""}}
    assert saved["engine_models"] == {"codex": {"model": "safe-model", "effort": ""}}


def test_preexisting_sensitive_keys_are_stripped_on_read(hub):
    hub["db"].set_setting("ui_prefs", {
        "password": "sentinel",
        "api_key": "sentinel",
        "proxy": "sentinel",
        "agents_md": "sentinel",
        "webhook_secret": "sentinel",
        "browser_notify": False,
    })
    assert hub["client"].get("/api/ui-prefs").json()["ui_prefs"] == {"browser_notify": False}
    # 下一次普通偏好保存也不会把历史敏感字段重新带回数据库。
    assert save(hub, {"task_popup_notify": False}) == {
        "browser_notify": False,
        "task_popup_notify": False,
    }
