"""WorkBuddy 国内/国际双引擎拆分与单 IP ≤ 5 固定出口防风控测试。"""
import asyncio
import json
from pathlib import Path

import pytest
from starlette.testclient import TestClient

from modules import account_failover as af
from modules import cli_runners as cli
from modules import config as hub_config
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import subagent_harness as sh
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.usage_core import QuotaInspector
from modules.workbuddy_checkin import WorkBuddyCheckinManager


@pytest.fixture(autouse=True)
def _neutral_workbuddy_exits(monkeypatch):
    """用四个中性出口验证容量均衡，不依赖开源版默认单一直连出口。"""
    exits = {
        "cloud_us": {"mode": "direct"},
        "cloud_eu": {"mode": "direct"},
        "cloud_ap": {"mode": "direct"},
        "cloud_au": {"mode": "direct"},
        "home_proxy": {"mode": "socks5", "upstream_host": "127.0.0.1", "upstream_port": 1080},
    }
    monkeypatch.setenv("HUB_EXITS_JSON", json.dumps(exits))
    monkeypatch.setattr(ea, "WORKBUDDY_POOL_EXCLUDED_EXITS", frozenset({"auto", "home_proxy"}))
    site_order = {
        "China": ("cloud_us", "cloud_eu", "cloud_ap", "cloud_au"),
        "International": ("cloud_ap", "cloud_au", "cloud_eu", "cloud_us"),
    }
    monkeypatch.setattr(ea, "WORKBUDDY_SITE_EXIT_ORDER", site_order)
    for engine in ("workbuddy", "workbuddy_intl"):
        policy = dict(ea.ACCOUNT_EXIT_POLICIES[engine])
        policy.update(pool_order=site_order, exclude=("auto", "home_proxy"))
        monkeypatch.setitem(ea.ACCOUNT_EXIT_POLICIES, engine, policy)
    from modules import auth_core
    monkeypatch.setattr(auth_core.AuthManager, "is_cookie_valid", lambda self, token: True)


def _write_wb_auth(home: Path, domain: str, uid: str = "u-1") -> None:
    home.mkdir(parents=True, exist_ok=True)
    (home / ".codebuddy.json").write_text(
        json.dumps({
            "accessToken": "tok-test-123",
            "domain": domain,
            "account": {"uid": uid, "nickname": uid},
        }),
        encoding="utf-8",
    )


def test_split_engines_independent_active_and_shared_home(tmp_path, monkeypatch):
    """国内与国际拆为独立逻辑引擎，各自独立激活、互不干扰，物理目录共享 .engine-accounts/workbuddy/。"""
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    try:
        cn1 = ea.change(db, "workbuddy", name="国内一")["items"][-1]["id"]
        cn2 = ea.change(db, "workbuddy", name="国内二")["items"][-1]["id"]
        in1 = ea.change(db, "workbuddy_intl", name="国际一")["items"][-1]["id"]
        in2 = ea.change(db, "workbuddy_intl", name="国际二")["items"][-1]["id"]

        # 物理目录零迁移：均位于 ROOT/workbuddy/<id>
        assert ea.home("workbuddy_intl", in1, tmp_path) == tmp_path / "accounts" / "workbuddy" / in1
        assert ea.home("workbuddy_intl", in1, tmp_path).is_dir()

        # 视图彻底隔离
        cn_group = ea.accounts(db, "workbuddy")
        in_group = ea.accounts(db, "workbuddy_intl")
        assert [r["id"] for r in cn_group["items"]] == [cn1, cn2]
        assert [r["id"] for r in in_group["items"]] == [in1, in2]

        # 切国际激活不影响国内激活，反之亦然
        ea.change(db, "workbuddy", activate=cn2)
        ea.change(db, "workbuddy_intl", activate=in2)
        assert ea.active(db, "workbuddy") == cn2
        assert ea.active(db, "workbuddy_intl") == in2

        ea.change(db, "workbuddy", activate=cn1)
        assert ea.active(db, "workbuddy") == cn1
        assert ea.active(db, "workbuddy_intl") == in2
    finally:
        db.close()


def test_single_ip_max_five_auto_distribution_and_hard_limit(tmp_path, monkeypatch):
    """默认单出口双站共享容量；新增中性出口后自动均衡，历史缺失出口平滑兜底。"""
    # 本用例显式恢复开源版出厂配置，不依赖服务器多 IP 出口或私有代理名称。
    monkeypatch.setenv("HUB_EXITS_JSON", "")
    monkeypatch.delenv("HUB_UPSTREAM_PROXY", raising=False)
    monkeypatch.setattr(ea, "WORKBUDDY_POOL_EXCLUDED_EXITS", hub_config.WORKBUDDY_POOL_EXCLUDED_EXITS)
    monkeypatch.setattr(ea, "WORKBUDDY_SITE_EXIT_ORDER", hub_config.WORKBUDDY_SITE_EXIT_ORDER)
    for engine in ("workbuddy", "workbuddy_intl"):
        policy = dict(hub_config.ACCOUNT_EXIT_POLICIES[engine])
        policy.update(pool_order=hub_config.WORKBUDDY_SITE_EXIT_ORDER, exclude=("auto",))
        monkeypatch.setitem(ea.ACCOUNT_EXIT_POLICIES, engine, policy)

    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    try:
        assert ea.account_exit_policy("workbuddy", db)["candidates"] == ["direct"]
        cn_ids = [ea.change(db, "workbuddy", name=f"cn-{i}")["items"][-1]["id"] for i in range(3)]
        in_ids = [ea.change(db, "workbuddy_intl", name=f"intl-{i}")["items"][-1]["id"] for i in range(2)]

        # 双站共享底层容量：默认直连合计占满 5 个后，不再自动接纳第 6 个新账号。
        assert [ea.account_exit_id(db, "workbuddy", aid) for aid in cn_ids] == ["direct"] * 3
        assert [ea.account_exit_id(db, "workbuddy_intl", aid) for aid in in_ids] == ["direct"] * 2
        with pytest.raises(ValueError, match="所有可用服务器出口均已达到单 IP 最多 5 个 WorkBuddy 账号上限"):
            ea.change(db, "workbuddy_intl", name="sixth")

        # 显式指定已满出口与设为 auto 都不能绕过固定出口约束。
        with pytest.raises(ValueError, match="已达单 IP 防风控上限"):
            ea.change(db, "workbuddy", name="overflow-direct", exit_id="direct")
        with pytest.raises(ValueError, match="不能设为智能分流"):
            ea.change(db, "workbuddy_intl", action="set_exit", account_id=in_ids[0], exit_id="auto")

        # 注入一个中性第二出口后，新账号自动进入新出口；第二出口满员后同样硬拦截。
        monkeypatch.setenv("HUB_EXITS_JSON", json.dumps({"cloud_us": {"mode": "direct"}}))
        assert ea.account_exit_policy("workbuddy", db)["candidates"] == ["direct", "cloud_us"]
        extra_ids = []
        for i in range(5):
            engine = "workbuddy" if i % 2 == 0 else "workbuddy_intl"
            extra_ids.append(ea.change(db, engine, name=f"extra-{i}")["items"][-1]["id"])
        assert [ea.account_exit_id(db, "workbuddy" if i % 2 == 0 else "workbuddy_intl", aid)
                for i, aid in enumerate(extra_ids)] == ["cloud_us"] * 5
        assert ea.workbuddy_exit_counts(db) == {"direct": 5, "cloud_us": 5}
        with pytest.raises(ValueError, match="所有可用服务器出口均已达到单 IP 最多 5 个 WorkBuddy 账号上限"):
            ea.change(db, "workbuddy_intl", name="eleventh")

        # 历史存量可能已超过新建上限；读取时按最少占用候选平滑补足，不能因此崩溃。
        raw = ea._raw_registry(db)
        raw["workbuddy"]["items"].extend([
            {"id": "legacy-missing", "name": "legacy-missing", "site": "China"},
            {"id": "legacy-invalid", "name": "legacy-invalid", "site": "International", "exit_id": "removed-exit"},
        ])
        db.set_setting(ea.INDEX, raw)
        normalized = ea.all_workbuddy_accounts(db)
        exits_by_id = {row["id"]: row["exit_id"] for row in normalized["items"]}
        assert len(normalized["items"]) == 12
        assert exits_by_id["legacy-missing"] == "direct"
        assert exits_by_id["legacy-invalid"] == "cloud_us"
        assert ea.workbuddy_exit_counts(db) == {"direct": 6, "cloud_us": 6}
    finally:
        db.close()


def test_china_site_exit_order_covers_all_four_server_exits(tmp_path, monkeypatch):
    """中国站自动分配顺序覆盖 cloud_us -> cloud_eu -> cloud_ap -> cloud_au。"""
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    try:
        ids = [ea.change(db, "workbuddy", name=f"cn-{i}")["items"][-1]["id"] for i in range(20)]
        exits = [ea.account_exit_id(db, "workbuddy", aid) for aid in ids]
        assert exits[:5] == ["cloud_us"] * 5
        assert exits[5:10] == ["cloud_eu"] * 5
        assert exits[10:15] == ["cloud_ap"] * 5
        assert exits[15:20] == ["cloud_au"] * 5
    finally:
        db.close()


def test_all_five_paths_stick_to_account_exit(tmp_path, monkeypatch):
    """主对话、出口明细、子代理、配额探测、签到/账号读取五条后端路径均严格绑定账号固定出口，不随顶栏临时出口漂移。"""
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    router = LocalExitProxyRouter(port=0)
    try:
        cn_ids = [ea.change(db, "workbuddy", name=f"cn-{i}")["items"][-1]["id"] for i in range(6)]
        in_ids = [ea.change(db, "workbuddy_intl", name=f"intl-{i}")["items"][-1]["id"] for i in range(6)]
        sixth_cn = cn_ids[5]  # 分配在 cloud_eu
        sixth_intl = in_ids[5]  # 分配在 cloud_au

        # 1) 主对话 gateway_bridge.effective_exit（即使传入顶栏临时出口 cloud_us，仍锁定账号出口）
        with ea.bound(db, "workbuddy", sixth_cn):
            assert gb.effective_exit(db, "workbuddy", "cloud_us") == "cloud_eu"
        with ea.bound(db, "workbuddy_intl", sixth_intl):
            assert gb.effective_exit(db, "workbuddy_intl", "cloud_us") == "cloud_au"

        # 2) 出口解析明细 resolve_exit_detail
        with ea.bound(db, "workbuddy_intl", sixth_intl):
            assert gb.resolve_exit_detail(db, "workbuddy_intl", "cloud_us") == {
                "exit_id": "cloud_au", "reason": "workbuddy_account_exit"}

        # 3) 子代理 _resolve_subagent_exit
        with ea.bound(db, "workbuddy", sixth_cn):
            assert sh._resolve_subagent_exit(db, "workbuddy", None, None, "") == "cloud_eu"
        with ea.bound(db, "workbuddy_intl", sixth_intl):
            assert sh._resolve_subagent_exit(db, "workbuddy_intl", None, None, "") == "cloud_au"

        # 4) 配额探测 QuotaInspector._probe_exit_id
        inspector = QuotaInspector(router, db=db)
        with ea.bound(db, "workbuddy", sixth_cn):
            assert inspector._probe_exit_id("workbuddy") == "cloud_eu"
        with ea.bound(db, "workbuddy_intl", sixth_intl):
            assert inspector._probe_exit_id("workbuddy_intl") == "cloud_au"

        # 5) 每日签到 WorkBuddyCheckinManager._checkin_exit_id 与账号固定出口读取
        checkin = WorkBuddyCheckinManager(db, router)
        assert checkin._checkin_exit_id(cn_ids[0]) == "cloud_us"
        assert checkin._checkin_exit_id(sixth_cn) == "cloud_eu"
        with ea.bound(db, "workbuddy_intl", sixth_intl):
            assert ea.account_exit_id(db, "workbuddy_intl") == "cloud_au"
    finally:
        db.close()


def test_subagent_harness_intl_aliases_and_http_set_exit(tmp_path, monkeypatch):
    """子代理支持 workbuddy-intl/wb-intl 别名并独立解析国际账号，HTTP set_exit 路由正常校验与更新。"""
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    router = LocalExitProxyRouter(port=0)
    client = TestClient(build_api_app(db, router, cli.ThreadRunManager(db, router)),
                        client=("127.0.0.1", 50011))
    headers = {"X-Real-IP": "100.64.0.0"}
    try:
        cn_resp = client.post("/api/engine-accounts/workbuddy/add",
                              json={"name": "国内主号"}, headers=headers)
        assert cn_resp.status_code == 200
        cn_id = cn_resp.json()["items"][-1]["id"]

        in_resp = client.post("/api/engine-accounts/workbuddy_intl/add",
                              json={"name": "国际主号"}, headers=headers)
        assert in_resp.status_code == 200
        in_body = in_resp.json()
        in_id = in_body["items"][-1]["id"]
        assert in_body["items"][-1]["exit_id"] == "cloud_ap"
        assert in_body["workbuddy_exit_limit"] == 5
        assert in_body["workbuddy_exit_usage"] == {"cloud_us": 1, "cloud_ap": 1}

        # 子代理别名独立解析
        cfg_intl = sh.resolve_default_subagent_config(db, harness="workbuddy-intl")
        assert cfg_intl["harness"] == "workbuddy_intl"
        assert ea.active(db, "workbuddy_intl") == in_id
        cfg_wb_intl = sh.resolve_default_subagent_config(db, harness="wb-intl")
        assert cfg_wb_intl["harness"] == "workbuddy_intl"
        cfg_cn = sh.resolve_default_subagent_config(db, harness="workbuddy")
        assert cfg_cn["harness"] == "workbuddy"
        assert ea.active(db, "workbuddy") == cn_id

        # HTTP 改绑出口
        set_res = client.post("/api/engine-accounts/workbuddy_intl/set_exit",
                              json={"account_id": in_id, "exit_id": "cloud_eu"},
                              headers=headers)
        assert set_res.status_code == 200
        assert set_res.json()["items"][-1]["exit_id"] == "cloud_eu"
        assert set_res.json()["workbuddy_exit_usage"] == {"cloud_us": 1, "cloud_eu": 1}

        # 国际站独立故障切号（仅在 workbuddy_intl 账号池内轮换）
        in2_id = client.post("/api/engine-accounts/workbuddy_intl/add",
                             json={"name": "国际备号"}, headers=headers).json()["items"][-1]["id"]
        _write_wb_auth(ea.home("workbuddy_intl", in_id, tmp_path), "www.workbuddy.ai", "intl-u1")
        _write_wb_auth(ea.home("workbuddy_intl", in2_id, tmp_path), "www.workbuddy.ai", "intl-u2")
        picked = asyncio.run(af.select_failover_account(db, "workbuddy_intl", in_id, allow_live_probe=False))
        assert picked and picked["account_id"] == in2_id
    finally:
        client.close()
        db.close()


def _setup_wb_site_homes(tmp_path, monkeypatch):
    from modules import workbuddy_models as wb
    from modules.config import ENGINE_SPECS
    monkeypatch.setattr(ea, "ROOT", tmp_path / "accounts")
    monkeypatch.setattr(ea, "default_account_logged_in", lambda *a, **k: False)
    db = HubDatabase(tmp_path / "hub.db")
    cn = ea.change(db, "workbuddy", name="国内主号")["items"][-1]["id"]
    intl = ea.change(db, "workbuddy_intl", name="国际主号")["items"][-1]["id"]
    cn_home = ea.home("workbuddy", cn, tmp_path)
    intl_home = ea.home("workbuddy_intl", intl, tmp_path)
    _write_wb_auth(cn_home, "copilot.tencent.com", "cn-u")
    _write_wb_auth(intl_home, "www.workbuddy.ai", "intl-u")
    for home, models in (
        (cn_home, [{"id": "cn-only", "credits": "x0.69 credits"}]),
        (intl_home, [
            {"id": "gpt-5.4", "credits": "x0.5 credits"},
            {"id": "grok-4", "credits": "x1.2 credits"},
        ]),
    ):
        cache = home / wb.CACHE
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(json.dumps([{
            "domain": "copilot.tencent.com" if home == cn_home else "www.workbuddy.ai",
            "data": {
                "models": models,
                "agents": [{"name": "cli", "models": [m["id"] for m in models]}],
            },
        }]), encoding="utf-8")
    binary = tmp_path / "bin" / "workbuddy"
    binary.parent.mkdir(parents=True, exist_ok=True)
    binary.touch()
    (tmp_path / "product.json").write_text(json.dumps({"models": []}), encoding="utf-8")
    monkeypatch.setitem(ENGINE_SPECS["workbuddy"], "binary", str(binary))
    monkeypatch.setitem(ENGINE_SPECS["workbuddy_intl"], "binary", str(binary))
    return db, ENGINE_SPECS["workbuddy"], cn_home, intl_home


def test_workbuddy_site_models_map_strict_help_isolation(tmp_path, monkeypatch):
    db, spec, _, _ = _setup_wb_site_homes(tmp_path, monkeypatch)
    try:
        china_help = "--model <model>   Currently supported: (cn-only)"
        intl_help = "--model <model>   Currently supported: (gpt-5.4, grok-4)"
        site_map = cli._workbuddy_site_models_map(
            db, spec, help_by_site={"China": china_help, "International": intl_help})
        assert [m["id"] for m in site_map["China"]] == ["", "cn-only"]
        assert [m["tag"] for m in site_map["China"][1:]] == ["0.69×"]
        assert [m["id"] for m in site_map["International"]] == ["", "gpt-5.4", "grok-4"]
        assert [m["tag"] for m in site_map["International"][1:]] == ["0.5×", "1.2×"]

        # 仅传旧版 help_text 时只作用于中国站，绝不串给国际站。
        legacy = cli._workbuddy_site_models_map(db, spec, china_help)
        assert [m["id"] for m in legacy["China"]] == ["", "cn-only"]
        assert [m["id"] for m in legacy["International"]] == ["", "gpt-5.4", "grok-4"]
        assert [m["tag"] for m in legacy["International"][1:]] == ["0.5×", "1.2×"]

        # 国际站 help 为空时回退国际站本地缓存完整目录，不混入中国站模型。
        intl_only = cli._workbuddy_site_models_map(
            db, spec, help_by_site={"China": "", "International": ""})
        assert [m["id"] for m in intl_only["International"]] == ["", "gpt-5.4", "grok-4"]
        assert "cn-only" not in [m["id"] for m in intl_only["International"]]
    finally:
        db.close()


def test_workbuddy_refresh_probes_sites_separately(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from modules.config import ENGINE_SPECS
    db, _, cn_home, intl_home = _setup_wb_site_homes(tmp_path, monkeypatch)
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    monkeypatch.setattr(cli, "get_runner_user_env", lambda: ({"HOME": str(tmp_path / "base")}, None))
    china_help = "--model <model>   Currently supported: (cn-only)"
    intl_help = "--model <model>   Currently supported: (gpt-5.4, grok-4)"

    async def spawn(binary, *args, **kwargs):
        env_home = str((kwargs.get("env") or {}).get("HOME") or "")
        output = b""
        rc = 1
        if Path(str(binary)) == Path(ENGINE_SPECS["workbuddy"]["binary"]) and args == ("--help",):
            if env_home == str(cn_home):
                output, rc = china_help.encode(), 0
            elif env_home == str(intl_home):
                output, rc = intl_help.encode(), 0

        async def communicate():
            return output, b""

        return SimpleNamespace(returncode=rc, communicate=communicate)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    try:
        rows = asyncio.run(cli.ThreadRunManager._refresh_engines(runner))
        by_id = {row["id"]: row for row in rows}
        cn_ids = [m["id"] for m in by_id["workbuddy"]["preset_models"]]
        intl_ids = [m["id"] for m in by_id["workbuddy_intl"]["preset_models"]]
        assert cn_ids == ["", "cn-only"]
        assert intl_ids == ["", "gpt-5.4", "grok-4"]
        assert [m["tag"] for m in by_id["workbuddy"]["preset_models"][1:]] == ["0.69×"]
        assert [m["tag"] for m in by_id["workbuddy_intl"]["preset_models"][1:]] == ["0.5×", "1.2×"]
        assert [m["id"] for m in by_id["workbuddy"]["site_models"]["International"]] == ["", "gpt-5.4", "grok-4"]
        assert [m["id"] for m in by_id["workbuddy_intl"]["site_models"]["China"]] == ["", "cn-only"]
    finally:
        db.close()
