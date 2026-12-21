"""账号固定出口泛化策略、全消费链路与 PTY 并发隔离测试。"""
from __future__ import annotations

import asyncio
import json
import os
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules import config as hub_config
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import http_routes
from modules import pty_manager, subagent_harness as sh, thread_titles, usage_core
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def hub(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *args, **kwargs: False)
    monkeypatch.setattr(ea, "_default_home", lambda engine: tmp_path)
    db = HubDatabase(tmp_path / "hub.db")
    router = LocalExitProxyRouter(port=0)
    try:
        yield SimpleNamespace(db=db, router=router, root=tmp_path)
    finally:
        db.close()


def _add(db, engine, name, **kwargs):
    return ea.change(db, engine, name=name, **kwargs)["items"][-1]["id"]


def test_policy_capacities_groups_and_compatibility_exports():
    """各引擎独立容量，WorkBuddy 双站共享五槽位组，旧常量保持导出。"""
    assert hub_config.WORKBUDDY_MAX_ACCOUNTS_PER_IP == 5
    assert hub_config.get_account_exit_policy("workbuddy")["group"] == "workbuddy"
    assert hub_config.get_account_exit_policy("workbuddy_intl")["group"] == "workbuddy"
    assert hub_config.get_account_exit_policy("codex")["capacity"] == 3
    assert hub_config.get_account_exit_policy("claude")["capacity"] == 3
    assert hub_config.get_account_exit_policy("kimi")["capacity"] == 4
    for engine in ("codex", "claude", "kimi", "agy", "glm", "pi", "deepseek"):
        policy = ea.account_exit_policy(engine)
        assert policy["enabled"] is False and policy["allow_bind"] is True
        assert policy["group"] == engine and policy["candidates"]
        assert "auto" not in policy["candidates"] and "home_att" not in policy["candidates"]
    for name in ("workbuddy_exit_counts", "pick_workbuddy_exit",
                 "validate_workbuddy_exit_assignment", "ensure_workbuddy_account_exits"):
        assert callable(getattr(ea, name))


def test_independent_engine_pools_do_not_share_codex_three_limit(hub, monkeypatch):
    """Codex 三槽位上限不影响 WorkBuddy 同 IP 五槽位池。"""
    db = hub.db
    codex_ids = [_add(db, "codex", f"codex-{i}", exit_id="oracle_sg") for i in range(3)]
    wb_ids = [_add(db, "workbuddy", f"wb-{i}") for i in range(5)]
    assert ea.engine_exit_counts(db, "codex") == {"oracle_sg": 3}
    assert ea.engine_exit_counts(db, "workbuddy") == {"oracle_sg": 5}
    assert ea.engine_exit_counts(db, "workbuddy_intl") == {"oracle_sg": 5}
    assert all(ea.account_exit_id(db, "codex", aid) == "oracle_sg" for aid in codex_ids)
    assert all(ea.account_exit_id(db, "workbuddy", aid) == "oracle_sg" for aid in wb_ids)
    with pytest.raises(ValueError, match="3/3.*codex"):
        _add(db, "codex", "overflow", exit_id="oracle_sg")
    # 修改 Codex 策略容量后按新值校验，证明配置可覆盖且未硬编码为五。
    monkeypatch.setitem(hub_config.get_account_exit_policy("codex"), "capacity", 4)
    assert _add(db, "codex", "fourth", exit_id="oracle_sg")
    with pytest.raises(ValueError, match="4/4.*codex"):
        _add(db, "codex", "fifth", exit_id="oracle_sg")


def test_workbuddy_domestic_and_intl_share_five_slot_group(hub):
    """国内自动分配与国际显式绑定共同占用 workbuddy 组五个槽位。"""
    db = hub.db
    ids = [_add(db, "workbuddy", f"cn-{i}") for i in range(3)]
    ids += [_add(db, "workbuddy_intl", f"intl-{i}", exit_id="oracle_sg") for i in range(2)]
    assert ea.engine_exit_counts(db, "workbuddy") == {"oracle_sg": 5}
    assert ea.workbuddy_exit_counts(db) == {"oracle_sg": 5}
    with pytest.raises(ValueError, match="5/5.*WorkBuddy"):
        overflow = _add(db, "workbuddy_intl", "overflow", exit_id="vmrack_us")
        ea.change(db, "workbuddy_intl", action="set_exit", account_id=overflow, exit_id="oracle_sg")
    with pytest.raises(ValueError, match="不能设为智能分流"):
        ea.change(db, "workbuddy", action="set_exit", account_id=ids[0], exit_id="auto")
    with pytest.raises(ValueError, match="不能设为智能分流"):
        ea.change(db, "workbuddy_intl", action="set_exit", account_id=ids[-1], exit_id="")


@pytest.mark.parametrize("engine,capacity", [("codex", 3), ("claude", 3), ("kimi", 4)])
def test_non_workbuddy_bind_full_unbind_and_legacy_unbound(hub, engine, capacity):
    """非强制引擎支持显式绑定、独立满额硬拦截与空串解绑，存量未绑定不改路由。"""
    db = hub.db
    legacy = _add(db, engine, "legacy")
    assert ea.account_exit_id(db, engine, legacy) == ""
    assert ea.accounts(db, engine)["items"][-1].get("exit_id", "") == ""
    for index in range(capacity):
        _add(db, engine, f"bound-{index}", exit_id="oracle_sg")
    assert ea.engine_exit_counts(db, engine) == {"oracle_sg": capacity}
    with pytest.raises(ValueError, match=f"{capacity}/{capacity}.*{engine}"):
        _add(db, engine, "overflow", exit_id="oracle_sg")
    target = _add(db, engine, "target")
    ea.change(db, engine, action="set_exit", account_id=target, exit_id="vmrack_us")
    assert ea.account_exit_id(db, engine, target) == "vmrack_us"
    ea.change(db, engine, action="set_exit", account_id=target, exit_id="")
    assert ea.account_exit_id(db, engine, target) == ""
    assert ea.account_exit_id(db, engine, legacy) == ""


def test_edit_and_rename_paths_validate_and_unbind_exit(hub):
    """编辑与改名写路径同样执行容量校验并支持非强制引擎解绑。"""
    db = hub.db
    first = _add(db, "codex", "first", exit_id="oracle_sg")
    second = _add(db, "codex", "second", exit_id="oracle_sg")
    ea.change(db, "codex", edit=(second, "renamed"), exit_id="jiaren_us")
    assert ea.account_exit_id(db, "codex", second) == "jiaren_us"
    ea.change(db, "codex", rename=(second, "renamed-again"), exit_id="")
    assert ea.account_exit_id(db, "codex", second) == ""
    # 同出口正在编辑自身时排除自身计数，不误判为满额。
    ea.change(db, "codex", rename=(first, "first-again"), exit_id="oracle_sg")
    assert ea.account_exit_id(db, "codex", first) == "oracle_sg"


def test_auto_is_rejected_in_all_write_paths_but_empty_unbinds(hub):
    """非强制引擎四条写路径均拒绝 auto 且不落盘，空串仍正常解绑。"""
    db = hub.db
    account = _add(db, "codex", "bound", exit_id="oracle_sg")
    before = json.loads(json.dumps(ea._raw_registry(db)))
    with pytest.raises(ValueError, match="不能设为智能分流"):
        ea.validate_account_exit_assignment(db, "codex", "auto", allow_empty=True)
    invalid_writes = (
        lambda: ea.change(db, "codex", name="invalid-create", exit_id="auto"),
        lambda: ea.change(db, "codex", action="set_exit", account_id=account, exit_id="auto"),
        lambda: ea.change(db, "codex", edit=(account, "invalid-edit"), exit_id="auto"),
        lambda: ea.change(db, "codex", rename=(account, "invalid-rename"), exit_id="auto"),
    )
    for write in invalid_writes:
        with pytest.raises(ValueError, match="不能设为智能分流"):
            write()
        # 校验失败不得改变账号行、备注或新增槽位。
        assert ea._raw_registry(db) == before
        assert ea.account_exit_id(db, "codex", account) == "oracle_sg"

    ea.change(db, "codex", action="set_exit", account_id=account, exit_id="")
    assert ea.account_exit_id(db, "codex", account) == ""
    ea.change(db, "codex", edit=(account, "edited"), exit_id="oracle_sg")
    ea.change(db, "codex", edit=(account, "edited-empty"), exit_id="")
    assert ea.account_exit_id(db, "codex", account) == ""
    ea.change(db, "codex", rename=(account, "renamed"), exit_id="oracle_sg")
    ea.change(db, "codex", rename=(account, "renamed-empty"), exit_id="")
    assert ea.account_exit_id(db, "codex", account) == ""
    created = _add(db, "codex", "created-empty", exit_id="")
    assert ea.account_exit_id(db, "codex", created) == ""


def test_ensure_only_persists_enabled_engines_idempotently(hub, monkeypatch):
    """启动补齐只处理强制引擎，重复执行不改变非强制账号或重复占用容量。"""
    db = hub.db
    legacy = _add(db, "kimi", "legacy")
    raw = ea._raw_registry(db)
    raw["kimi"]["items"][-1].pop("exit_id", None)
    db.set_setting(ea.INDEX, raw)
    # 临时开启一个引擎，验证幂等懒补齐使用独立容量。
    policy = hub_config.get_account_exit_policy("kimi")
    monkeypatch.setitem(policy, "enabled", True)
    ea.ensure_account_exits(db)
    ea.ensure_account_exits(db)
    assert ea.account_exit_id(db, "kimi", legacy) == "oracle_sg"
    assert ea.engine_exit_counts(db, "kimi") == {"oracle_sg": 1}


def test_gateway_subagent_quota_and_channel_priority(hub):
    """所有原生消费点复用固定出口，同时保持本机直连与渠道出口更高优先级。"""
    db = hub.db
    first = _add(db, "codex", "first", exit_id="oracle_sg")
    second = _add(db, "codex", "second", exit_id="vmrack_us")
    inspector = usage_core.QuotaInspector(hub.router, db=db)
    with ea.bound(db, "codex", first):
        assert gb.resolve_account_fixed_exit(db, "codex") == "oracle_sg"
        assert gb.resolve_exit_detail(db, "codex", "jiaren_us") == {
            "exit_id": "oracle_sg", "reason": "account_fixed_exit"}
        assert sh._resolve_subagent_exit(db, "codex", None, None, "") == "oracle_sg"
        assert inspector._probe_exit_id("codex") == "oracle_sg"
    with ea.bound(db, "codex", second):
        assert gb.effective_exit(db, "codex", "oracle_sg") == "vmrack_us"
        assert sh._resolve_subagent_exit(db, "codex", None, None, "") == "vmrack_us"
        assert inspector._probe_exit_id("codex") == "vmrack_us"
    # 配额显式账号参数不受当前活跃账号影响。
    assert inspector._probe_exit_id("codex", first) == "oracle_sg"
    assert inspector._probe_exit_id("codex", second) == "vmrack_us"
    provider = dict(id="custom_external", name="外部渠道", protocol="openai", source="custom",
                    base_url="https://example.test/v1", default_exit="jiaren_us")
    with ea.bound(db, "codex", second):
        assert gb.resolve_exit_detail(db, "codex", "auto", provider=provider) == {
            "exit_id": "jiaren_us", "reason": "provider_default_exit"}
        assert inspector._probe_exit_id("codex", second) == "vmrack_us"
    local = dict(provider, id="custom_local", source="local_gateway",
                 base_url="http://127.0.0.1:3430/v1", default_exit="")
    assert gb.resolve_exit_detail(db, "codex", "auto", provider=local)["reason"] == "local_gateway_direct"


def test_thread_title_uses_account_fixed_exit(hub, monkeypatch):
    """标题生成子进程携带指定账号固定出口，而非顶栏或引擎默认出口。"""
    db = hub.db
    account = _add(db, "codex", "title", exit_id="vmrack_us")
    seen = {}

    async def fake_exec(*args, **kwargs):
        seen["env"] = kwargs["env"]
        return SimpleNamespace(communicate=AsyncMock(return_value=("测试标题".encode(), b"")), returncode=0)

    monkeypatch.setattr(thread_titles.asyncio, "create_subprocess_exec", fake_exec)
    monkeypatch.setattr("modules.cli_runners.get_runner_user_env", lambda: ({"HOME": str(hub.root)}, None))
    title = asyncio.run(thread_titles._cli_title(
        db, hub.router, {"id": "codex", "account": account, "model": "gpt-test"}, "内容",
    ))
    assert title == "测试标题"
    assert "route_vmrack_us:" in seen["env"]["HTTPS_PROXY"]
    assert "pty_active" not in seen["env"]["HTTPS_PROXY"]


def test_pty_explicit_exit_isolation_and_legacy_pty_mode(hub):
    """并发不同账号 PTY 使用各自 route 认证，未指定出口仍走 pty_active。"""
    first = pty_manager.InteractivePtySession(hub.router, engine="codex", exit_id="oracle_sg")
    second = pty_manager.InteractivePtySession(hub.router, engine="claude", exit_id="vmrack_us")
    legacy = pty_manager.InteractivePtySession(hub.router, engine="kimi")

    async def build():
        return await asyncio.gather(
            asyncio.to_thread(first._build_cli_env, {}),
            asyncio.to_thread(second._build_cli_env, {}),
            asyncio.to_thread(legacy._build_cli_env, {}),
        )

    first_env, second_env, legacy_env = asyncio.run(build())
    assert "route_oracle_sg:" in first_env["HTTPS_PROXY"]
    assert "route_vmrack_us:" in second_env["HTTPS_PROXY"]
    assert "route_oracle_sg:" not in second_env["HTTP_PROXY"]
    assert "pty_active:" in legacy_env["HTTPS_PROXY"]



def _api_client(hub, monkeypatch):
    """构造带尾网身份的最小 API 客户端，并避免 WS 认证与出口探测依赖外网。"""
    runner = ThreadRunManager(hub.db, hub.router)
    app = http_routes.build_api_app(hub.db, hub.router, runner)
    monkeypatch.setattr(app.state.auth, "is_cookie_valid", lambda _token: True)
    monkeypatch.setattr(hub.router, "probe_exit", AsyncMock(return_value={"ok": True}))
    return TestClient(
        app, headers={"X-Real-IP": "100.127.255.255"}, client=("127.0.0.1", 50001),
    ), runner


def test_remote_channel_beats_account_fixed_and_temporary_exit(hub):
    """远程渠道绑定出口必须同时高于账号固定出口和线程临时出口。"""
    db = hub.db
    account = _add(db, "codex", "渠道账号", exit_id="vmrack_us")
    thread = db.create_thread(
        title="临时出口线程", workspace_dir=str(hub.root),
        preferred_engine="codex", preferred_exit="oracle_sg",
    )
    provider = dict(
        id="custom_remote", name="远程渠道", protocol="openai", source="custom",
        base_url="https://example.test/v1", default_exit="jiaren_us",
    )
    with ea.bound(db, "codex", account):
        assert gb.resolve_exit_detail(db, "codex", "oracle_sg", provider=provider) == {
            "exit_id": "jiaren_us", "reason": "provider_default_exit",
        }
        assert sh._resolve_subagent_exit(db, "codex", provider, None, thread["id"]) == "jiaren_us"
        local = dict(provider, id="custom_local", source="local_gateway",
                     base_url="http://127.0.0.1:3430/v1", default_exit="")
        assert gb.resolve_exit_detail(db, "codex", "oracle_sg", provider=local) == {
            "exit_id": "oracle_sg", "reason": "local_gateway_direct",
        }
        assert sh._resolve_subagent_exit(db, "codex", local, None, thread["id"]) == "oracle_sg"
        # 默认账号本地配置渠道同样必须优先本机直连，不能返回其配置的渠道出口。
        local_default = dict(local, default_exit="jiaren_us")
        assert sh._resolve_subagent_exit(db, "codex", None, local_default, thread["id"]) == "oracle_sg"
        # 远程 local_provider 仍走渠道出口，并高于账号固定出口和线程临时出口。
        remote_default = dict(provider, default_exit="jiaren_us")
        assert sh._resolve_subagent_exit(db, "codex", None, remote_default, thread["id"]) == "jiaren_us"


def test_engine_exit_counts_aggregates_policy_group_across_engines(hub, monkeypatch):
    """非 WorkBuddy 引擎只要共享 group，就必须合并计数且不重复读取底层存储。"""
    db = hub.db
    monkeypatch.setitem(hub_config.ACCOUNT_EXIT_POLICIES["codex"], "group", "shared_pool")
    monkeypatch.setitem(hub_config.ACCOUNT_EXIT_POLICIES["claude"], "group", "shared_pool")
    _add(db, "codex", "codex", exit_id="oracle_sg")
    _add(db, "claude", "claude", exit_id="oracle_sg")
    _add(db, "kimi", "kimi", exit_id="oracle_sg")
    assert ea.engine_exit_counts(db, "codex") == {"oracle_sg": 2}
    assert ea.engine_exit_counts(db, "claude") == {"oracle_sg": 2}
    assert ea.engine_exit_counts(db, "kimi") == {"oracle_sg": 1}


def test_build_api_app_runs_generic_exit_startup_backfill(hub, monkeypatch):
    """应用启动调用通用 ensure_account_exits，并持久化所有 enabled 引擎的存量出口。"""
    db = hub.db
    account = _add(db, "kimi", "待补齐")
    raw = ea._raw_registry(db)
    raw["kimi"]["items"][-1].pop("exit_id", None)
    db.set_setting(ea.INDEX, raw)
    monkeypatch.setitem(hub_config.get_account_exit_policy("kimi"), "enabled", True)
    called = []
    original = ea.ensure_account_exits

    def spy(*args, **kwargs):
        called.append(True)
        return original(*args, **kwargs)

    monkeypatch.setattr(ea, "ensure_account_exits", spy)
    _api_client(hub, monkeypatch)
    assert called == [True]
    assert ea._raw_registry(db)["kimi"]["items"][-1]["exit_id"] == "oracle_sg"
    assert ea.account_exit_id(db, "kimi", account) == "oracle_sg"


def test_http_exit_policy_set_create_rename_and_unbind(hub, monkeypatch):
    """账号列表和动作响应下发通用策略，HTTP 写路径按引擎独立容量校验。"""
    db = hub.db
    client, _runner = _api_client(hub, monkeypatch)
    response = client.get("/api/engine-accounts/codex")
    assert response.status_code == 200
    payload = response.json()
    assert payload["exit_policy"]["capacity"] == 3
    assert payload["exit_policy"]["allow_bind"] is True
    assert payload["exit_limit"] == 3 and payload["exit_usage"] == {}

    created = client.post("/api/engine-accounts/codex/create", json={"name": "新建", "exit_id": "oracle_sg"})
    assert created.status_code == 200, created.text
    account = created.json()["items"][-1]["id"]
    assert created.json()["exit_usage"] == {"oracle_sg": 1}
    changed = client.post("/api/engine-accounts/codex/set_exit", json={"account": account, "exit_id": "vmrack_us"})
    assert changed.status_code == 200, changed.text
    assert changed.json()["exit_usage"] == {"vmrack_us": 1}
    renamed = client.post("/api/engine-accounts/codex/rename", json={
        "account": account, "name": "改名", "exit_id": "jiaren_us",
    })
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["exit_usage"] == {"jiaren_us": 1}
    unbound = client.post("/api/engine-accounts/codex/set_exit", json={"account": account, "exit_id": ""})
    assert unbound.status_code == 200, unbound.text
    assert unbound.json()["exit_usage"] == {}

    for index in range(3):
        assert client.post("/api/engine-accounts/codex/create", json={
            "name": f"满额-{index}", "exit_id": "oracle_sg",
        }).status_code == 200
    overflow = client.post("/api/engine-accounts/codex/create", json={
        "name": "溢出", "exit_id": "oracle_sg",
    })
    assert overflow.status_code == 400

    wb = client.get("/api/engine-accounts/workbuddy").json()
    assert wb["exit_limit"] == wb["workbuddy_exit_limit"] == 5
    assert wb["exit_usage"] == wb["workbuddy_exit_usage"]


def test_ws_pty_concurrent_accounts_keep_independent_exit_routes(hub, monkeypatch):
    """两个并发账号 PTY 各自收到固定 route 出口，且不改写全局 pty_exit_id。"""
    db = hub.db
    first = _add(db, "codex", "PTY 一", exit_id="oracle_sg")
    second = _add(db, "codex", "PTY 二", exit_id="vmrack_us")
    hub.router.pty_exit_id = "jiaren_us"
    global_before = hub.router.pty_exit_id
    captured = {}

    class FakePty:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.master_fd = None
            self.write_fd = None
            captured[kwargs["account"]] = self

        def spawn(self):
            self.master_fd, self.write_fd = os.pipe()

        def write(self, _data):
            pass

        def resize(self, _rows, _cols):
            pass

        def extract_auth_hints(self, _text):
            return None

        def close(self):
            for name in ("master_fd", "write_fd"):
                fd = getattr(self, name)
                if fd is not None:
                    with suppress(OSError):
                        os.close(fd)
                    setattr(self, name, None)

    from contextlib import suppress
    from contextlib import suppress
    monkeypatch.setattr(http_routes, "InteractivePtySession", FakePty)
    client, _runner = _api_client(hub, monkeypatch)
    with client.websocket_connect(f"/ws/pty?engine=codex&account={first}") as first_ws, \
            client.websocket_connect(f"/ws/pty?engine=codex&account={second}") as second_ws:
        assert "oracle_sg" in first_ws.receive_json()["data"]
        assert "vmrack_us" in second_ws.receive_json()["data"]
    assert captured[first].kwargs["exit_id"] == "oracle_sg"
    assert captured[second].kwargs["exit_id"] == "vmrack_us"
    assert hub.router.pty_exit_id == global_before
