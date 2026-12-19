"""WorkBuddy 站点识别指纹缓存与账号变更失效专项测试。"""

from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from modules import engine_accounts as ea
from modules import usage_core
from modules import workbuddy_checkin as wb
from modules.db import HubDatabase
from modules.usage_core import inspect_workbuddy_local_auth as _REAL_INSPECT


@pytest.fixture(autouse=True)
def _clear_workbuddy_site_cache():
    ea.invalidate_workbuddy_site_cache()
    yield
    ea.invalidate_workbuddy_site_cache()


@pytest.fixture
def sandbox(tmp_path, monkeypatch):
    accounts_root = tmp_path / "accounts"
    legacy_home = tmp_path / "legacy-home"
    legacy_home.mkdir()
    monkeypatch.setattr(ea, "ROOT", accounts_root)
    monkeypatch.setattr(ea, "HOME_DIR", legacy_home)
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    calls: list[Path] = []

    def spy(home_path):
        calls.append(Path(home_path))
        return _REAL_INSPECT(Path(home_path))

    monkeypatch.setattr(usage_core, "inspect_workbuddy_local_auth", spy)
    try:
        yield SimpleNamespace(
            db=db,
            calls=calls,
            root=accounts_root,
            legacy_home=legacy_home,
        )
    finally:
        db.close()


def _add_account(db, name: str = "缓存测试账号") -> str:
    return ea.change(db, "workbuddy", name=name)["items"][-1]["id"]


def _write_auth_json(path: Path, domain: str, token: str = "wb_test_token_123456") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({
            "accessToken": token,
            "domain": domain,
            "account": {"uid": "u-cache-1", "nickname": "缓存用户"},
        }),
        encoding="utf-8",
    )


def _write_slot_auth(home: Path, domain: str) -> Path:
    path = home / ".codebuddy" / "auth.json"
    _write_auth_json(path, domain)
    return path


def _expected_detected(home: Path) -> str:
    auth = _REAL_INSPECT(home)
    if auth.get("logged_in") is True and auth.get("site") in ea.SITES:
        return str(auth["site"])
    return ""


def test_same_fingerprint_reuses_cached_site(sandbox):
    aid = _add_account(sandbox.db)
    home = ea.home("workbuddy", aid, sandbox.legacy_home)
    _write_slot_auth(home, "www.workbuddy.ai")
    sandbox.calls.clear()

    assert ea._detect_workbuddy_site(sandbox.db, aid) == "International"
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "International"
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "International"

    assert len(sandbox.calls) == 1


def test_cache_re_detects_after_ttl_upper_bound(sandbox, monkeypatch):
    now = [1_000_000.0]
    monkeypatch.setattr(ea.time, "time", lambda: now[0])
    aid = _add_account(sandbox.db)
    home = ea.home("workbuddy", aid, sandbox.legacy_home)
    _write_slot_auth(home, "copilot.tencent.com")
    sandbox.calls.clear()

    assert ea._detect_workbuddy_site(sandbox.db, aid) == "China"
    assert len(sandbox.calls) == 1

    now[0] += 59.0
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "China"
    assert len(sandbox.calls) == 1

    now[0] += 1.0
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "China"
    assert len(sandbox.calls) == 2


def test_fingerprint_tracks_candidate_add_modify_delete(sandbox):
    aid = _add_account(sandbox.db)
    home = ea.home("workbuddy", aid, sandbox.legacy_home)
    sandbox.calls.clear()

    assert ea._detect_workbuddy_site(sandbox.db, aid) == ""
    assert len(sandbox.calls) == 1
    assert _expected_detected(home) == ""

    root_json = home / ".codebuddy.json"
    _write_auth_json(root_json, "copilot.tencent.com")
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "China"
    assert ea._detect_workbuddy_site(sandbox.db, aid) == _expected_detected(home)
    assert len(sandbox.calls) == 2

    # 修改凭据内容并推进 mtime，同 TTL 内也必须立即重新识别。
    _write_auth_json(root_json, "www.codebuddy.ai")
    next_ns = root_json.stat().st_mtime_ns + 1_000_000_000
    os.utime(root_json, ns=(next_ns, next_ns))
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "International"
    assert ea._detect_workbuddy_site(sandbox.db, aid) == _expected_detected(home)
    assert len(sandbox.calls) == 3

    # 仅 mtime 变化也会使指纹失效并重新检测。
    next_ns += 1_000_000_000
    os.utime(root_json, ns=(next_ns, next_ns))
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "International"
    assert ea._detect_workbuddy_site(sandbox.db, aid) == _expected_detected(home)
    assert len(sandbox.calls) == 4

    root_json.unlink()
    assert ea._detect_workbuddy_site(sandbox.db, aid) == ""
    assert ea._detect_workbuddy_site(sandbox.db, aid) == _expected_detected(home)
    assert len(sandbox.calls) == 5


def test_fingerprint_covers_extension_and_workbuddy_candidates(sandbox):
    aid = _add_account(sandbox.db)
    home = ea.home("workbuddy", aid, sandbox.legacy_home)
    sandbox.calls.clear()

    ext_dir = home / ".local" / "share" / "CodeBuddyExtension" / "Data" / "Public" / "auth"
    ext_dir.mkdir(parents=True)
    assert ea._detect_workbuddy_site(sandbox.db, aid) == ""
    assert len(sandbox.calls) == 1

    ext_auth = ext_dir / "ext.json"
    _write_auth_json(ext_auth, "www.codebuddy.cn")
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "China"
    assert ea._detect_workbuddy_site(sandbox.db, aid) == _expected_detected(home)
    assert len(sandbox.calls) == 2

    # 新增 .workbuddy/settings.json 候选即使不改变当前站点，也会刷新指纹重检。
    workbuddy_settings = home / ".workbuddy" / "settings.json"
    _write_auth_json(workbuddy_settings, "www.workbuddy.ai")
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "China"
    assert ea._detect_workbuddy_site(sandbox.db, aid) == _expected_detected(home)
    assert len(sandbox.calls) == 3

    ext_auth.unlink()
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "International"
    assert ea._detect_workbuddy_site(sandbox.db, aid) == _expected_detected(home)
    assert len(sandbox.calls) == 4


def test_invalidate_specific_account_keeps_other_cache_entries(sandbox):
    aid_a = _add_account(sandbox.db, "账号A")
    aid_b = _add_account(sandbox.db, "账号B")
    home_a = ea.home("workbuddy", aid_a, sandbox.legacy_home)
    home_b = ea.home("workbuddy", aid_b, sandbox.legacy_home)
    _write_slot_auth(home_a, "copilot.tencent.com")
    _write_slot_auth(home_b, "www.workbuddy.ai")
    sandbox.calls.clear()

    assert ea._detect_workbuddy_site(sandbox.db, aid_a) == "China"
    assert ea._detect_workbuddy_site(sandbox.db, aid_b) == "International"
    assert len(sandbox.calls) == 2

    ea.invalidate_workbuddy_site_cache(aid_a)
    assert ea._detect_workbuddy_site(sandbox.db, aid_b) == "International"
    assert len(sandbox.calls) == 2
    assert ea._detect_workbuddy_site(sandbox.db, aid_a) == "China"
    assert len(sandbox.calls) == 3

    ea.invalidate_workbuddy_site_cache()
    assert ea._WORKBUDDY_SITE_CACHE == {}


def test_change_paths_invalidate_cache(sandbox):
    aid = _add_account(sandbox.db, "原始账号")
    home = ea.home("workbuddy", aid, sandbox.legacy_home)
    _write_slot_auth(home, "copilot.tencent.com")

    def _prime() -> None:
        ea.invalidate_workbuddy_site_cache()
        assert ea._detect_workbuddy_site(sandbox.db, aid) == "China"
        assert ea._WORKBUDDY_SITE_CACHE

    # 新增账号
    _prime()
    ea.change(sandbox.db, "workbuddy", name="新增账号")
    assert ea._WORKBUDDY_SITE_CACHE == {}

    # 改名
    _prime()
    ea.change(sandbox.db, "workbuddy", rename=(aid, "改名账号"))
    assert ea._WORKBUDDY_SITE_CACHE == {}

    # 改站
    _prime()
    ea.change(sandbox.db, "workbuddy", action="set_site", account_id=aid, site="International")
    assert ea._WORKBUDDY_SITE_CACHE == {}

    # 切换激活
    _prime()
    ea.change(sandbox.db, "workbuddy", activate=aid)
    assert ea._WORKBUDDY_SITE_CACHE == {}

    # 删除账号
    _prime()
    ea.change(sandbox.db, "workbuddy", remove=aid)
    assert ea._WORKBUDDY_SITE_CACHE == {}
    assert ea._detect_workbuddy_site(sandbox.db, aid) == ""


def test_archive_rebind_logout_sync_invalidate_cache(sandbox):
    aid = _add_account(sandbox.db, "凭据账号")
    home = ea.home("workbuddy", aid, sandbox.legacy_home)

    # 归档
    _write_slot_auth(home, "www.workbuddy.ai")
    ea.invalidate_workbuddy_site_cache()
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "International"
    assert ea._WORKBUDDY_SITE_CACHE
    archived = ea.archive_workbuddy_account_auth(sandbox.db, aid)
    assert archived["archived"] is True
    assert ea._WORKBUDDY_SITE_CACHE == {}
    assert ea._detect_workbuddy_site(sandbox.db, aid) == ""

    # 换绑
    _write_slot_auth(home, "copilot.tencent.com")
    ea.invalidate_workbuddy_site_cache()
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "China"
    assert ea._WORKBUDDY_SITE_CACHE
    rebound = ea.rebind_engine_account(sandbox.db, "workbuddy", aid)
    assert rebound["archived"] is True
    assert ea._WORKBUDDY_SITE_CACHE == {}
    assert ea._detect_workbuddy_site(sandbox.db, aid) == ""

    # 登出
    _write_slot_auth(home, "copilot.tencent.com")
    ea.invalidate_workbuddy_site_cache()
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "China"
    assert ea._WORKBUDDY_SITE_CACHE
    logged_out = ea.logout_engine_account(sandbox.db, "workbuddy", aid)
    assert logged_out["logged_out"] is True
    assert ea._WORKBUDDY_SITE_CACHE == {}
    assert ea._detect_workbuddy_site(sandbox.db, aid) == ""

    # 站点同步
    _write_slot_auth(home, "www.codebuddy.ai")
    ea.invalidate_workbuddy_site_cache()
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "International"
    assert ea._WORKBUDDY_SITE_CACHE
    synced = ea.sync_workbuddy_account_sites(sandbox.db)
    assert synced is not None
    assert ea._WORKBUDDY_SITE_CACHE == {}


def _assert_plain_cache_payload(value) -> None:
    """缓存载荷只能是元组/字符串/数字/布尔/None，禁止出现 auth 字典等容器。"""
    assert not isinstance(value, (dict, list, set))
    if isinstance(value, tuple):
        for item in value:
            _assert_plain_cache_payload(item)
    else:
        assert isinstance(value, (str, int, float, bool, type(None)))


def test_site_cache_only_stores_site_strings_without_db_write(sandbox, monkeypatch):
    aid = _add_account(sandbox.db, "S7账号")
    home = ea.home("workbuddy", aid, sandbox.legacy_home)
    _write_slot_auth(home, "www.workbuddy.ai")
    db_writes: list[tuple] = []

    def _forbidden_set_setting(*args, **kwargs):
        db_writes.append((args, kwargs))
        raise AssertionError("站点识别缓存不得写入数据库")

    monkeypatch.setattr(sandbox.db, "set_setting", _forbidden_set_setting)
    sandbox.calls.clear()

    assert ea._detect_workbuddy_site(sandbox.db, aid) == "International"
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "International"
    assert len(sandbox.calls) == 1
    assert db_writes == []
    assert ea._WORKBUDDY_SITE_CACHE

    cached_repr = repr(ea._WORKBUDDY_SITE_CACHE)
    assert "wb_test_token_123456" not in cached_repr
    assert "access_token" not in cached_repr
    assert "accessToken" not in cached_repr
    assert "logged_in" not in cached_repr
    assert "endpoint" not in cached_repr
    for key, entry in ea._WORKBUDDY_SITE_CACHE.items():
        assert isinstance(key, tuple) and len(key) == 2
        assert all(isinstance(part, str) for part in key)
        assert isinstance(entry, tuple) and len(entry) == 3
        _assert_plain_cache_payload(entry)
        fingerprint, _ts, site = entry
        assert isinstance(fingerprint, tuple)
        assert isinstance(site, str)
        assert site in ea._WORKBUDDY_SITE_CACHE_SITE_VALUES == ("", "China", "International")

    # 切换凭据站点后缓存仍只保存规范化站点字符串，不保存 auth 字典。
    _write_slot_auth(home, "copilot.tencent.com")
    assert ea._detect_workbuddy_site(sandbox.db, aid) == "China"
    assert all(entry[2] in ("", "China", "International") for entry in ea._WORKBUDDY_SITE_CACHE.values())
    assert db_writes == []


def test_invalidate_by_home_targets_only_matching_slot(sandbox):
    aid_a = _add_account(sandbox.db, "槽位A")
    aid_b = _add_account(sandbox.db, "槽位B")
    home_a = ea.home("workbuddy", aid_a, sandbox.legacy_home)
    home_b = ea.home("workbuddy", aid_b, sandbox.legacy_home)
    _write_slot_auth(home_a, "copilot.tencent.com")
    _write_slot_auth(home_b, "www.workbuddy.ai")
    sandbox.calls.clear()

    assert ea._detect_workbuddy_site(sandbox.db, aid_a) == "China"
    assert ea._detect_workbuddy_site(sandbox.db, aid_b) == "International"
    assert len(sandbox.calls) == 2
    assert {key_home for _acct, key_home in ea._WORKBUDDY_SITE_CACHE} == {
        str(home_a), str(home_b),
    }

    # 关键字传入槽位 home 只失效对应槽位，其他槽位继续命中缓存。
    ea.invalidate_workbuddy_site_cache(home=home_a)
    assert {key_home for _acct, key_home in ea._WORKBUDDY_SITE_CACHE} == {str(home_b)}
    assert ea._detect_workbuddy_site(sandbox.db, aid_b) == "International"
    assert len(sandbox.calls) == 2
    assert ea._detect_workbuddy_site(sandbox.db, aid_a) == "China"
    assert len(sandbox.calls) == 3

    # 位置参数传入 str 路径同样精准失效。
    ea.invalidate_workbuddy_site_cache(str(home_b))
    assert {key_home for _acct, key_home in ea._WORKBUDDY_SITE_CACHE} == {str(home_a)}
    assert ea._detect_workbuddy_site(sandbox.db, aid_a) == "China"
    assert len(sandbox.calls) == 3
    assert ea._detect_workbuddy_site(sandbox.db, aid_b) == "International"
    assert len(sandbox.calls) == 4

    # account_id 关键字参数兼容失效对应账号（含非法/纯账号 ID 键）。
    ea.invalidate_workbuddy_site_cache(account_id=aid_b)
    assert all(key_account != aid_b for key_account, _ in ea._WORKBUDDY_SITE_CACHE)
    assert ea._detect_workbuddy_site(sandbox.db, aid_a) == "China"
    assert len(sandbox.calls) == 4
    assert ea._detect_workbuddy_site(sandbox.db, aid_b) == "International"
    assert len(sandbox.calls) == 5

    # 纯账号 ID（非 32 位十六进制槽位）也可按 key_account 精准失效。
    ea._WORKBUDDY_SITE_CACHE[("acc1", str(home_a))] = (((),), 0.0, "China")
    ea._WORKBUDDY_SITE_CACHE[("acc2", str(home_b))] = (((),), 0.0, "International")
    ea.invalidate_workbuddy_site_cache(account_id="acc1")
    assert ("acc1", str(home_a)) not in ea._WORKBUDDY_SITE_CACHE
    assert ("acc2", str(home_b)) in ea._WORKBUDDY_SITE_CACHE
    assert (aid_a, str(home_a)) in ea._WORKBUDDY_SITE_CACHE
    assert (aid_b, str(home_b)) in ea._WORKBUDDY_SITE_CACHE

    # home=None 关键字与无参调用等价，清空全部缓存。
    ea.invalidate_workbuddy_site_cache(home=None)
    assert ea._WORKBUDDY_SITE_CACHE == {}


def test_workbuddy_checkin_tailai_home_memoizes(monkeypatch, tmp_path):
    calls: list[str] = []
    desktop_calls: list[bool] = []
    cli_home_calls: list[int] = []

    class FakePwd:
        @staticmethod
        def getpwnam(name):
            calls.append(name)
            return SimpleNamespace(pw_dir=str(tmp_path / "tailai-home"))

    desktop = [False]

    def fake_is_desktop_local_mode():
        desktop_calls.append(desktop[0])
        return desktop[0]

    def fake_get_default_cli_home():
        cli_home_calls.append(1)
        return Path(os.environ.get("HUB_CLI_HOME_DIR") or (tmp_path / "desktop-home"))

    monkeypatch.setattr(wb, "pwd", FakePwd)
    monkeypatch.setattr(wb.hub_config, "is_desktop_local_mode", fake_is_desktop_local_mode)
    monkeypatch.setattr(wb.hub_config, "get_default_cli_home", fake_get_default_cli_home)
    monkeypatch.delenv("CREWDECK_DESKTOP_MODE", raising=False)
    monkeypatch.delenv("HUB_CLI_HOME_DIR", raising=False)
    wb._TAILAI_HOME_CACHE.clear()
    try:
        first = wb._get_tailai_home()
        second = wb._get_tailai_home()
        third = wb._get_tailai_home()
        assert first == second == third == tmp_path / "tailai-home"
        assert calls == ["tailai"]
        assert cli_home_calls == []

        # 切到桌面模式后重新解析并记忆化，不再查询 pwd.getpwnam。
        desktop[0] = True
        assert wb._get_tailai_home() == tmp_path / "desktop-home"
        assert wb._get_tailai_home() == tmp_path / "desktop-home"
        assert calls == ["tailai"]
        assert len(cli_home_calls) == 1

        # 环境变量变化时自动失效并重新解析。
        monkeypatch.setenv("HUB_CLI_HOME_DIR", str(tmp_path / "env-home-a"))
        assert wb._get_tailai_home() == tmp_path / "env-home-a"
        assert wb._get_tailai_home() == tmp_path / "env-home-a"
        assert len(cli_home_calls) == 2

        # CREWDECK_DESKTOP_MODE 等桌面开关变化同样触发缓存键失效。
        monkeypatch.setenv("CREWDECK_DESKTOP_MODE", "1")
        assert wb._get_tailai_home() == tmp_path / "env-home-a"
        assert len(cli_home_calls) == 3
        assert calls == ["tailai"]
    finally:
        wb._TAILAI_HOME_CACHE.clear()
