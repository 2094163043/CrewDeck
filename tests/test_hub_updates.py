"""Hub 服务端更新检测、配置路由与 upgrade.sh 的离线契约测试。"""
from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import urllib.error
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules import hub_updates as hu
from modules.db import HubDatabase

PROJECT = Path(__file__).resolve().parents[1]
SCRIPT = PROJECT / "scripts" / "upgrade.sh"


@pytest.fixture(autouse=True)
def _not_in_container(monkeypatch):
    """默认固定为非容器环境，需要验证 docker 模式的用例再单独覆盖。"""
    monkeypatch.setattr(hu, "_is_container_environment", lambda: False)


@pytest.fixture
def db(tmp_path):
    database = HubDatabase(tmp_path / "hub.db")
    try:
        yield database
    finally:
        database.close()


@pytest.fixture
def root(tmp_path):
    app_root = tmp_path / "app"
    app_root.mkdir()
    (app_root / "VERSION").write_text("1.4.3\n", encoding="utf-8")
    return app_root


def release_payload(tag: str = "v1.5.0", **overrides):
    payload = {
        "tag_name": tag,
        "html_url": f"https://github.com/2094163043/CrewDeck/releases/tag/{tag}",
        "name": f"CrewDeck {tag}",
        "published_at": "2026-12-20T00:00:00Z",
        "body": "\n".join(f"- 变更 {index}" for index in range(20)),
        "draft": False,
        "prerelease": False,
    }
    payload.update(overrides)
    return payload


class FakeFetcher:
    """按顺序返回预设响应或抛出异常，并记录请求的仓库。"""

    def __init__(self, responses):
        self.responses = list(responses)
        self.calls: list[str] = []

    def __call__(self, repo: str):
        self.calls.append(repo)
        item = self.responses.pop(0) if len(self.responses) > 1 else self.responses[0]
        if isinstance(item, BaseException):
            raise item
        return item


def http_error(code: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(
        "https://api.github.com/repos/2094163043/CrewDeck/releases/latest",
        code,
        "error",
        {},
        None,
    )


def make_client(db, root, *, fetcher=None, clock=None, auth_guard=None):
    app = FastAPI()
    hu.register_hub_update_routes(
        app,
        db,
        auth_guard=auth_guard,
        root_dir=root,
        http_fetcher=fetcher,
        clock=clock,
    )
    return TestClient(app)


# ---------- 本地版本与运行模式 ----------


def test_get_local_hub_version_reads_version_file(tmp_path):
    (tmp_path / "VERSION").write_text(" v1.4.3 \n", encoding="utf-8")
    assert hu.get_local_hub_version(tmp_path) == "1.4.3"
    (tmp_path / "VERSION").write_text("2.0.0\n", encoding="utf-8")
    assert hu.get_local_hub_version(tmp_path) == "2.0.0"


def test_get_local_hub_version_git_fallback_and_default(tmp_path, monkeypatch):
    calls = {}

    class Result:
        returncode = 0
        stdout = "v2.3.4\n"

    def fake_run(cmd, **kwargs):
        calls["cmd"] = cmd
        calls["kwargs"] = kwargs
        return Result()

    monkeypatch.setattr(hu.subprocess, "run", fake_run)
    assert hu.get_local_hub_version(tmp_path) == "2.3.4"
    assert calls["cmd"] == ["git", "describe", "--tags", "--abbrev=0"]
    assert calls["kwargs"]["timeout"] == 3
    assert calls["kwargs"]["cwd"] == str(tmp_path)

    def timeout_run(cmd, **kwargs):
        raise subprocess.TimeoutExpired(cmd="git", timeout=3)

    monkeypatch.setattr(hu.subprocess, "run", timeout_run)
    assert hu.get_local_hub_version(tmp_path) == "0.0.0"


def test_get_local_hub_version_project_version_file():
    expected = (PROJECT / "VERSION").read_text(encoding="utf-8").strip()
    assert hu.get_local_hub_version(PROJECT) == expected


def test_detect_deploy_mode(tmp_path, monkeypatch):
    monkeypatch.setattr(hu, "_is_container_environment", lambda: False)
    assert hu.detect_deploy_mode(tmp_path) == "archive"
    (tmp_path / ".git").mkdir()
    assert hu.detect_deploy_mode(tmp_path) == "git"
    monkeypatch.setattr(hu, "_is_container_environment", lambda: True)
    assert hu.detect_deploy_mode(tmp_path) == "docker"


# ---------- 远端检测与缓存 ----------


def test_update_available_cache_and_force(db, root):
    fetcher = FakeFetcher([release_payload()])
    with make_client(db, root, fetcher=fetcher, clock=lambda: 1000) as client:
        first = client.get("/api/hub/update")
        assert first.status_code == 200
        body = first.json()
        assert body["ok"] is True
        assert body["status"] == "update_available"
        assert body["has_update"] is True
        assert body["current_version"] == "1.4.3"
        assert body["latest_version"] == "1.5.0"
        assert body["cached"] is False
        assert body["checked_at"] == 1000
        assert body["error"] == ""
        assert body["github_repo"] == hu.DEFAULT_HUB_UPDATE_REPO
        assert body["enabled"] is True
        assert body["deploy_mode"] == "archive"
        assert body["release_url"].startswith("https://github.com/")
        assert body["release_name"] == "CrewDeck v1.5.0"
        assert body["published_at"] == "2026-12-20T00:00:00Z"
        assert len(body["notes_lines"]) == 12
        assert body["upgrade_commands"] == {
            "script": "bash scripts/upgrade.sh",
            "git": "git pull --ff-only && .venv/bin/pip install -r requirements.txt",
            "docker": "docker compose pull && docker compose up -d",
        }
        assert fetcher.calls == [hu.DEFAULT_HUB_UPDATE_REPO]

        second = client.get("/api/hub/update").json()
        assert second["cached"] is True
        assert second["checked_at"] == 1000
        assert second["latest_version"] == "1.5.0"
        assert len(fetcher.calls) == 1

        forced = client.get("/api/hub/update", params={"force": 1}).json()
        assert forced["cached"] is False
        assert len(fetcher.calls) == 2


def test_default_fetcher_uses_official_api_and_headers(db, root, monkeypatch):
    captured = {}

    class FakeResponse:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def geturl(self):
            return captured["url"]

        def read(self, limit):
            assert limit > 0
            return json.dumps(release_payload("v1.5.0")).encode("utf-8")

    def fake_urlopen(request, timeout):
        captured["url"] = request.full_url
        captured["headers"] = {key.lower(): value for key, value in request.header_items()}
        captured["timeout"] = timeout
        return FakeResponse()

    monkeypatch.setattr(hu.urllib.request, "urlopen", fake_urlopen)
    app = FastAPI()
    hu.register_hub_update_routes(app, db, root_dir=root)
    with TestClient(app) as client:
        body = client.get("/api/hub/update").json()
    assert body["status"] == "update_available"
    assert body["latest_version"] == "1.5.0"
    assert captured["url"] == "https://api.github.com/repos/2094163043/CrewDeck/releases/latest"
    assert captured["timeout"] == 8
    assert captured["headers"]["accept"] == "application/vnd.github+json"
    assert captured["headers"]["user-agent"] == "CrewDeck-Hub-Updater"


def test_release_url_falls_back_when_html_url_untrusted(db, root):
    fetcher = FakeFetcher([release_payload("v1.5.0", html_url="http://evil.example/release")])
    with make_client(db, root, fetcher=fetcher, clock=lambda: 1500) as client:
        body = client.get("/api/hub/update").json()
        assert body["release_url"] == (
            f"https://github.com/{hu.DEFAULT_HUB_UPDATE_REPO}/releases/latest"
        )


def test_up_to_date_when_remote_not_newer(db, root):
    fetcher = FakeFetcher([release_payload("v1.4.3")])
    with make_client(db, root, fetcher=fetcher, clock=lambda: 2000) as client:
        body = client.get("/api/hub/update").json()
        assert body["status"] == "up_to_date"
        assert body["has_update"] is False
        assert body["latest_version"] == "1.4.3"


def test_cache_expires_after_six_hours(db, root):
    now = [1000]
    fetcher = FakeFetcher([release_payload("v1.5.0"), release_payload("v1.6.0")])
    with make_client(db, root, fetcher=fetcher, clock=lambda: now[0]) as client:
        assert client.get("/api/hub/update").json()["latest_version"] == "1.5.0"
        now[0] += hu.DEFAULT_CHECK_INTERVAL_SEC - 1
        cached = client.get("/api/hub/update").json()
        assert cached["cached"] is True
        assert cached["latest_version"] == "1.5.0"
        assert len(fetcher.calls) == 1
        now[0] += 1
        refreshed = client.get("/api/hub/update").json()
        assert refreshed["cached"] is False
        assert refreshed["latest_version"] == "1.6.0"
        assert len(fetcher.calls) == 2


@pytest.mark.parametrize("overrides", [{"prerelease": True}, {"draft": True}])
def test_prerelease_and_draft_filtered(db, root, overrides):
    fetcher = FakeFetcher([release_payload("v9.9.9", **overrides)])
    with make_client(db, root, fetcher=fetcher, clock=lambda: 3000) as client:
        body = client.get("/api/hub/update").json()
        assert body["status"] == "not_found"
        assert body["has_update"] is False
        assert body["latest_version"] == ""
        assert "预发布" in body["error"] or "草稿" in body["error"]


@pytest.mark.parametrize(
    "error,expected_status",
    [
        (http_error(403), "rate_limited"),
        (http_error(404), "not_found"),
        (urllib.error.URLError(socket.timeout("timed out")), "offline"),
        (TimeoutError("timed out"), "offline"),
        (urllib.error.URLError("network unreachable"), "offline"),
    ],
)
def test_network_errors_degrade_gracefully(db, root, error, expected_status):
    fetcher = FakeFetcher([error])
    with make_client(db, root, fetcher=fetcher, clock=lambda: 4000) as client:
        response = client.get("/api/hub/update")
        assert response.status_code == 200
        body = response.json()
        assert body["ok"] is True
        assert body["status"] == expected_status
        assert body["has_update"] is False
        assert body["latest_version"] == ""
        assert body["error"]


def test_error_preserves_previously_cached_version(db, root):
    fetcher = FakeFetcher([release_payload("v1.5.0"), http_error(403)])
    with make_client(db, root, fetcher=fetcher, clock=lambda: 5000) as client:
        first = client.get("/api/hub/update").json()
        assert first["latest_version"] == "1.5.0"
        failed = client.get("/api/hub/update", params={"force": "1"})
        assert failed.status_code == 200
        body = failed.json()
        assert body["status"] == "rate_limited"
        assert body["latest_version"] == "1.5.0"
        assert body["release_url"] == first["release_url"]
        assert body["cached"] is False
        assert body["error"]


def test_disabled_skips_network_but_force_refreshes(db, root):
    fetcher = FakeFetcher([release_payload("v1.5.0")])
    with make_client(db, root, fetcher=fetcher, clock=lambda: 6000) as client:
        saved = client.put("/api/hub/update/config", json={"enabled": False})
        assert saved.status_code == 200
        disabled = client.get("/api/hub/update").json()
        assert disabled["status"] == "disabled"
        assert disabled["enabled"] is False
        assert disabled["latest_version"] == ""
        assert fetcher.calls == []

        forced = client.get("/api/hub/update", params={"force": "true"}).json()
        assert forced["status"] == "update_available"
        assert forced["enabled"] is False
        assert forced["has_update"] is True
        assert forced["error"] == ""
        assert forced["cached"] is False
        assert fetcher.calls == [hu.DEFAULT_HUB_UPDATE_REPO]


def test_disabled_force_error_returns_real_status(db, root):
    """禁用态收到 force=1 时仍返回真实检查结果（离线/错误不被改写成 disabled）。"""
    fetcher = FakeFetcher([urllib.error.URLError("offline")])
    with make_client(db, root, fetcher=fetcher, clock=lambda: 6500) as client:
        assert client.put("/api/hub/update/config", json={"enabled": False}).status_code == 200
        body = client.get("/api/hub/update", params={"force": "1"}).json()
        assert body["enabled"] is False
        assert body["status"] == "offline"
        assert body["has_update"] is False
        assert body["error"]
        assert fetcher.calls == [hu.DEFAULT_HUB_UPDATE_REPO]


# ---------- 配置接口 ----------


def test_response_field_contract_across_states(db, root):
    """GET /api/hub/update 在各状态下字段集合稳定，PUT config 响应字段与前端一致。"""
    expected_update_fields = {
        "ok", "current_version", "latest_version", "has_update", "status", "error",
        "github_repo", "enabled", "deploy_mode", "release_url", "release_name",
        "published_at", "notes", "notes_lines", "checked_at", "cached", "upgrade_commands",
    }
    with make_client(db, root, fetcher=FakeFetcher([release_payload("v1.5.0")]), clock=lambda: 8000) as client:
        body = client.get("/api/hub/update").json()
        assert set(body) == expected_update_fields
        assert isinstance(body["notes"], str)
        assert isinstance(body["notes_lines"], list)
        assert isinstance(body["checked_at"], int)
        assert isinstance(body["cached"], bool)
        assert set(body["upgrade_commands"]) == {"script", "git", "docker"}

        saved = client.put("/api/hub/update/config", json={"enabled": False}).json()
        assert set(saved) == {"ok", "enabled", "github_repo", "config", "cache_cleared", "cache"}
        assert saved["config"] == {"enabled": False, "github_repo": hu.DEFAULT_HUB_UPDATE_REPO}

        disabled = client.get("/api/hub/update").json()
        assert set(disabled) == expected_update_fields
        assert disabled["status"] == "disabled"
        assert disabled["enabled"] is False
        assert disabled["has_update"] is False

    with make_client(db, root, fetcher=FakeFetcher([urllib.error.URLError("offline")]), clock=lambda: 9000) as client:
        offline = client.get("/api/hub/update", params={"force": "1"}).json()
        assert set(offline) == expected_update_fields
        assert offline["status"] == "offline"
        assert offline["has_update"] is False
        assert offline["error"]


def test_put_config_validates_and_persists(db, root):
    fetcher = FakeFetcher([release_payload()])
    with make_client(db, root, fetcher=fetcher, clock=lambda: 7000) as client:
        # 先建立缓存，验证保存配置会清理缓存。
        assert client.get("/api/hub/update").json()["cached"] is False
        assert len(fetcher.calls) == 1

        response = client.put(
            "/api/hub/update/config",
            json={"enabled": False, "github_repo": "owner/repo"},
        )
        assert response.status_code == 200
        body = response.json()
        assert body["ok"] is True
        assert body["enabled"] is False
        assert body["github_repo"] == "owner/repo"
        assert body["config"] == {"enabled": False, "github_repo": "owner/repo"}
        assert body["cache_cleared"] is True
        assert body["cache"]["cleared"] is True
        assert db.get_setting(hu.SETTING_KEY) == {"enabled": False, "github_repo": "owner/repo"}

        for bad in (
            {"github_repo": "https://evil.example/owner/repo"},
            {"github_repo": "a/b/c"},
            {"github_repo": "../secret"},
            {"github_repo": "owner/.."},
            {"enabled": "yes"},
            {"github_repo": 123},
        ):
            assert client.put("/api/hub/update/config", json=bad).status_code == 400

        reset = client.put(
            "/api/hub/update/config",
            json={"enabled": True, "github_repo": "   "},
        )
        assert reset.status_code == 200
        assert reset.json()["github_repo"] == hu.DEFAULT_HUB_UPDATE_REPO
        assert reset.json()["config"]["enabled"] is True

        # 配置保存清理缓存后，下一次查询必须重新请求远端。
        assert client.get("/api/hub/update").json()["cached"] is False
        assert len(fetcher.calls) == 2


def test_invalid_json_body_returns_400(db, root):
    with make_client(db, root, fetcher=FakeFetcher([release_payload()])) as client:
        assert client.put("/api/hub/update/config", content=b"{bad", headers={"content-type": "application/json"}).status_code == 400
        assert client.put("/api/hub/update/config", json=[]).status_code == 400


def test_config_environment_defaults(db, root, monkeypatch):
    monkeypatch.setenv("HUB_UPDATE_CHECK_ENABLED", "0")
    monkeypatch.setenv("HUB_UPDATE_REPO", "env-owner/env-repo")
    assert hu.get_hub_update_config(db) == {"enabled": False, "github_repo": "env-owner/env-repo"}
    monkeypatch.setenv("HUB_UPDATE_REPO", "bad repo")
    assert hu.get_hub_update_config(db)["github_repo"] == hu.DEFAULT_HUB_UPDATE_REPO


# ---------- 路由鉴权 ----------


def test_route_auth_guard(db, root):
    fetcher = FakeFetcher([release_payload()])
    with make_client(db, root, fetcher=fetcher, auth_guard=lambda request: False) as client:
        assert client.get("/api/hub/update").status_code == 401
        assert client.put("/api/hub/update/config", json={"enabled": False}).status_code == 401
        assert fetcher.calls == []

    with make_client(db, root, fetcher=fetcher, auth_guard=lambda request: True) as client:
        assert client.get("/api/hub/update").status_code == 200
        assert client.put("/api/hub/update/config", json={"enabled": True}).status_code == 200


def test_full_app_middleware_protects_hub_update_routes(tmp_path, monkeypatch):
    from modules import cli_runners as cli
    from modules import http_routes
    from modules.exit_proxy import LocalExitProxyRouter

    # 测试客户端主机名不是 IP，放行网络层守卫以便验证真实认证中间件返回 401。
    monkeypatch.setattr(http_routes, "is_network_access_allowed", lambda *args, **kwargs: True)
    database = HubDatabase(tmp_path / "auth.db")
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(database, router)
    app = http_routes.build_api_app(database, router, runner)
    app.state.auth.update_credentials(username="admin", new_password="test-password-123456")
    try:
        with TestClient(app) as client:
            assert client.get("/api/hub/update").status_code == 401
            assert client.put("/api/hub/update/config", json={"enabled": False}).status_code == 401
    finally:
        database.close()


# ---------- upgrade.sh 契约 ----------


def test_upgrade_script_syntax_and_executable():
    assert SCRIPT.is_file()
    assert os.access(SCRIPT, os.X_OK)
    result = subprocess.run(["bash", "-n", str(SCRIPT)], capture_output=True, text=True, timeout=20)
    assert result.returncode == 0, result.stderr


def test_upgrade_script_help():
    result = subprocess.run(["bash", str(SCRIPT), "--help"], capture_output=True, text=True, timeout=20)
    assert result.returncode == 0, result.stderr
    for flag in ("--check", "--yes", "--ref", "--no-restart", "--repo", "--help"):
        assert flag in result.stdout


def _make_fake_curl(tmp_path: Path, *, payload: dict | None, code: str) -> tuple[Path, Path]:
    bin_dir = tmp_path / "fake-bin"
    bin_dir.mkdir(exist_ok=True)
    log_file = tmp_path / "curl.log"
    body = json.dumps(payload, ensure_ascii=False) if payload is not None else ""
    script = bin_dir / "curl"
    script.write_text(
        "#!/usr/bin/env bash\n"
        "if [[ -n \"${FAKE_CURL_LOG:-}\" ]]; then printf '%s\\n' \"$@\" >> \"${FAKE_CURL_LOG}\"; fi\n"
        "out=\"\"\nprev=\"\"\n"
        "for arg in \"$@\"; do\n"
        "  if [[ \"$prev\" == \"-o\" ]]; then out=\"$arg\"; fi\n"
        "  prev=\"$arg\"\n"
        "done\n"
        "if [[ -n \"$out\" ]]; then\n"
        "  cat > \"$out\" <<'FAKE_BODY'\n"
        f"{body}\n"
        "FAKE_BODY\n"
        "fi\n"
        f"printf '%s' '{code}'\n",
        encoding="utf-8",
    )
    script.chmod(0o755)
    return bin_dir, log_file


def _script_env(bin_dir: Path, log_file: Path | None = None) -> dict[str, str]:
    env = dict(os.environ)
    env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
    if log_file is not None:
        env["FAKE_CURL_LOG"] = str(log_file)
    return env


def test_upgrade_script_check_with_mock_github(tmp_path):
    bin_dir, log_file = _make_fake_curl(tmp_path, payload=release_payload("v9.9.9"), code="200")
    result = subprocess.run(
        ["bash", str(SCRIPT), "--check", "--repo", "owner/repo"],
        capture_output=True,
        text=True,
        timeout=30,
        env=_script_env(bin_dir, log_file),
    )
    assert result.returncode == 0, result.stderr
    expected = (PROJECT / "VERSION").read_text(encoding="utf-8").strip()
    assert f"本地版本：{expected}" in result.stdout
    assert "远端最新版本：9.9.9" in result.stdout
    assert "发现新版本" in result.stdout
    args = log_file.read_text(encoding="utf-8").splitlines()
    assert "https://api.github.com/repos/owner/repo/releases/latest" in args
    assert "Accept: application/vnd.github+json" in args
    assert "User-Agent: CrewDeck-Hub-Updater" in args


def test_upgrade_script_check_offline_is_graceful(tmp_path):
    bin_dir, _ = _make_fake_curl(tmp_path, payload=None, code="000")
    result = subprocess.run(
        ["bash", str(SCRIPT), "--check"],
        capture_output=True,
        text=True,
        timeout=30,
        env=_script_env(bin_dir),
    )
    assert result.returncode == 0, result.stderr
    expected = (PROJECT / "VERSION").read_text(encoding="utf-8").strip()
    assert f"本地版本：{expected}" in result.stdout
    assert "无法连接 GitHub" in result.stdout


def test_upgrade_script_dirty_git_workspace_aborts(tmp_path):
    repo = tmp_path / "repo"
    (repo / "scripts").mkdir(parents=True)
    shutil.copy2(SCRIPT, repo / "scripts" / "upgrade.sh")
    (repo / "VERSION").write_text("1.4.3\n", encoding="utf-8")
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Tester"], cwd=repo, check=True)
    subprocess.run(["git", "add", "."], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-qm", "init"], cwd=repo, check=True)
    (repo / "dirty.txt").write_text("未提交改动", encoding="utf-8")

    result = subprocess.run(
        ["bash", str(repo / "scripts" / "upgrade.sh"), "--yes"],
        cwd=repo,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode != 0
    assert "未提交修改" in result.stderr
    assert "dirty.txt" in result.stderr
    assert (repo / "dirty.txt").exists()
    status = subprocess.run(
        ["git", "status", "--porcelain"], cwd=repo, capture_output=True, text=True, check=True
    ).stdout
    assert "dirty.txt" in status


def test_upgrade_script_archive_mode_prints_manual_guide(tmp_path):
    archive = tmp_path / "archive"
    (archive / "scripts").mkdir(parents=True)
    shutil.copy2(SCRIPT, archive / "scripts" / "upgrade.sh")
    (archive / "VERSION").write_text("1.4.3\n", encoding="utf-8")
    bin_dir, _ = _make_fake_curl(tmp_path, payload=release_payload("v9.9.9"), code="200")

    result = subprocess.run(
        ["bash", str(archive / "scripts" / "upgrade.sh"), "--yes"],
        cwd=archive,
        capture_output=True,
        text=True,
        timeout=30,
        env=_script_env(bin_dir),
    )
    assert result.returncode == 0, result.stderr
    assert "压缩包" in result.stdout
    assert "最新 Release 下载地址" in result.stdout
    assert ".env" in result.stdout
    assert "data/" in result.stdout
    assert (archive / "VERSION").read_text(encoding="utf-8") == "1.4.3\n"


def test_upgrade_script_warns_bluegreen_environment(tmp_path):
    bg_root = tmp_path / "bg_hub"
    (bg_root / "scripts").mkdir(parents=True)
    shutil.copy2(SCRIPT, bg_root / "scripts" / "upgrade.sh")
    (bg_root / "scripts" / "bluegreen_deploy.sh").write_text("#!/usr/bin/env bash\n", encoding="utf-8")
    (bg_root / "VERSION").write_text("1.4.4\n", encoding="utf-8")
    bin_dir, _ = _make_fake_curl(tmp_path, payload=release_payload("v1.4.4"), code="200")
    fake_systemctl = bin_dir / "systemctl"
    fake_systemctl.write_text(
        "#!/usr/bin/env bash\n"
        "if [[ \"$1\" == \"is-active\" && \"$*\" == *crewdeck-hub-router.service* ]]; then exit 0; fi\n"
        "exit 1\n",
        encoding="utf-8",
    )
    fake_systemctl.chmod(0o755)
    result = subprocess.run(
        ["bash", str(bg_root / "scripts" / "upgrade.sh"), "--check"],
        capture_output=True,
        text=True,
        timeout=30,
        env=_script_env(bin_dir),
    )
    assert result.returncode == 0, result.stderr
    assert "双槽蓝绿" in result.stderr
    assert "bluegreen_deploy.sh" in result.stderr
