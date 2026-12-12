"""双通道客户端发布契约测试：全部使用 tmp_path 与 mock HTTP，零生产副作用。"""
from __future__ import annotations

import hashlib
import hmac
import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules import client_releases as cr


class MemoryDB:
    def __init__(self):
        self.settings = {}

    def get_setting(self, key, default=None):
        return self.settings.get(key, default)

    def set_setting(self, key, value):
        self.settings[key] = value


def make_manifest(version="1.2.0", *, channel="stable", filename=None, notes=None, **extra):
    filename = filename or f"TailAI-{version}-{channel}.exe"
    data = f"installer-{version}-{channel}".encode()
    payload = {
        "version": version, "channel": channel, "auto_notify": True,
        "notes": notes if notes is not None else "第一行\r\n第二行\r第三行",
        "pub_date": "2026-12-12T00:00:00Z", "min_supported_version": "1.0.0",
        "platforms": {"windows": {"version": version, "artifacts": [{
            "version": version, "version_code": 10200, "filename": filename,
            "arch": "x86_64", "format": "exe", "size": len(data),
            "sha256": hashlib.sha256(data).hexdigest(), "signature": "signed-update",
            "remote_url": f"https://github.com/o/r/releases/download/v{version}/{filename}",
            "tauri_target": "windows",
        }]}},
    }
    payload.update(extra)
    return payload


@pytest.fixture
def service(tmp_path):
    return cr.ClientReleaseService(MemoryDB(), tmp_path / "releases")


@pytest.fixture
def client(service):
    app = FastAPI()
    cr.register_client_release_routes(app, service.db, service.releases_dir)
    with TestClient(app) as test_client:
        yield test_client


def test_dual_manifests_are_isolated_and_legacy_mirror_is_stable(service):
    stable = service.save_manifest(make_manifest("1.2.0"))
    beta = service.save_manifest(make_manifest("1.3.0-beta.1", channel="beta"))
    assert stable["channel"] == "stable" and stable["auto_notify"] is True
    assert beta["channel"] == "beta" and beta["auto_notify"] is False
    assert service.stable_manifest_path.is_file() and service.beta_manifest_path.is_file()
    assert json.loads(service.manifest_path.read_text())["version"] == "1.2.0"
    assert service.load_manifest("stable")["version"] == "1.2.0"
    assert service.load_manifest("beta")["version"] == "1.3.0-beta.1"
    with pytest.raises(ValueError):
        service.save_manifest(make_manifest(channel="nightly"))


def test_beta_auto_notify_is_defensively_forced_off(service):
    manifest = service.save_manifest(make_manifest(channel="beta", auto_notify=True))
    assert manifest["auto_notify"] is False
    on_disk = json.loads(service.beta_manifest_path.read_text())
    assert on_disk["auto_notify"] is False


def test_multiline_notes_and_structured_lines_are_preserved(service):
    notes = "1. 新增双通道\r\n- 修复下载；优化校验\r* 第三项\r\n\r\n保留空行"
    saved = service.save_manifest(make_manifest(notes=notes))
    assert saved["notes"] == "1. 新增双通道\n- 修复下载；优化校验\n* 第三项\n\n保留空行"
    assert saved["notes_lines"] == ["新增双通道", "修复下载", "优化校验", "第三项", "保留空行"]


@pytest.mark.parametrize("beta,expected", [
    ("1.2.0-beta.1", "stable"),
    ("1.2.0", "beta"),
    ("1.3.0-beta.1", "beta"),
    ("1.1.1", "stable"),
])
def test_channel_selection_uses_semver(service, beta, expected):
    service.save_manifest(make_manifest("1.2.0", version_code=120))
    service.save_manifest(make_manifest(beta, channel="beta", version_code=999999))
    assert service.release_query(type("Req", (), {"base_url": "http://test/"})(), channel="beta")["channel"] == expected


def test_channel_selection_uses_version_code_for_equal_semver(service):
    service.save_manifest(make_manifest("1.2.0", version_code=120))
    service.save_manifest(make_manifest("1.2.0-beta.1", channel="beta", version_code=120))
    # 同 core 的正式版始终高于 prerelease，即使 Android version_code 更大。
    assert service._select_channel("beta") == "stable"
    service.save_manifest(make_manifest("1.3.0-beta.1", channel="beta", version_code=121))
    service.save_manifest(make_manifest("1.3.0-beta.1", channel="beta", version_code=122))
    assert service._select_channel("beta") == "beta"


def test_release_api_default_stable_include_beta_and_channel_summaries(client, service):
    service.save_manifest(make_manifest("1.2.0"))
    service.save_manifest(make_manifest("1.3.0-beta.1", channel="beta"))
    default = client.get("/api/client/releases").json()
    assert default["channel"] == "stable" and default["version"] == "1.2.0"
    assert default["channels"]["stable"]["version"] == "1.2.0"
    assert default["channels"]["beta"]["version"] == "1.3.0-beta.1"
    manual = client.get("/api/client/releases", params={"include_beta": "1"}).json()
    assert manual["channel"] == "beta" and manual["auto_notify"] is False
    beta = client.get("/api/client-releases", params={"channel": "beta"}).json()
    assert beta["channel"] == "beta" and "\n" in beta["notes"]
    assert client.get("/api/client/releases", params={"channel": "bad"}).status_code == 400


def test_tauri_endpoint_channels_notes_and_compatibility_fields(client, service):
    service.save_manifest(make_manifest("1.2.0", force_update=True, min_supported_version="1.1.0"))
    service.save_manifest(make_manifest("1.3.0-beta.1", channel="beta", min_supported_shell_version="0.9.0"))
    stable = client.get("/api/client/tauri-updater/windows/x86_64/1.0.0", params={"channel": "stable"})
    assert stable.status_code == 200
    body = stable.json()
    assert {"version", "notes", "pub_date", "url", "signature"} <= body.keys()
    assert body["channel"] == "stable" and body["force_update"] is True
    assert body["min_supported_version"] == "1.1.0"
    beta = client.get("/api/client/tauri-updater/windows/x86_64/1.0.0", params={"channel": "beta"}).json()
    assert beta["channel"] == "beta" and beta["auto_notify"] is False
    assert "\n" in beta["notes"] and beta["notes_lines"]
    assert beta["min_supported_shell_version"] == "0.9.0"
    path_beta = client.get("/api/client-releases/tauri/windows/x86_64/1.0.0", params={"channel": "beta"})
    assert path_beta.status_code == 200 and path_beta.json()["channel"] == "beta"


def github_release(tag, *, prerelease=False, body="第一行\n第二行"):
    data = f"binary-{tag}".encode()
    filename = f"TailAI-{tag}-{'beta' if prerelease else 'stable'}.exe"
    url = f"https://github.com/o/r/releases/download/{tag}/{filename}"
    return {
        "tag_name": tag, "prerelease": prerelease, "body": body,
        "published_at": "2026-12-12T00:00:00Z",
        "assets": [
            {"name": filename, "size": len(data), "digest": "sha256:" + hashlib.sha256(data).hexdigest(), "browser_download_url": url},
            {"name": "SHA256SUMS.txt", "size": 100, "browser_download_url": f"https://github.com/o/r/{tag}/SHA256SUMS.txt"},
        ],
    }, data


def test_github_sync_all_channels_streams_and_cross_checks_sha256(service):
    stable, stable_data = github_release("v1.2.0")
    beta, beta_data = github_release("v1.3.0-beta.1", prerelease=True)
    checksums = (f"{hashlib.sha256(stable_data).hexdigest()}  TailAI-v1.2.0-stable.exe\n"
                 f"{hashlib.sha256(beta_data).hexdigest()}  TailAI-v1.3.0-beta.1-beta.exe\n")
    calls = []
    streams = []

    def fetcher(url, *, max_bytes):
        calls.append(url)
        if url.endswith("/releases/latest"):
            return json.dumps(stable).encode()
        if url.endswith("/releases?per_page=20"):
            return json.dumps([beta, stable]).encode()
        if url.endswith("SHA256SUMS.txt"):
            return checksums.encode()
        raise AssertionError(url)

    def streamer(url, path, max_bytes):
        streams.append((url, path, max_bytes))
        path.write_bytes(beta_data if "1.3.0" in url else stable_data)

    service.http_fetcher = fetcher
    service.http_streamer = streamer
    result = service.sync_github("o/r", channel="all", prune=False)
    assert set(result["manifests"]) == {"stable", "beta"}
    assert result["manifests"]["stable"]["notes"] == "第一行\n第二行"
    assert result["manifests"]["beta"]["auto_notify"] is False
    assert len(streams) == 2 and streams[0][2] == cr.MAX_ASSET_BYTES
    assert (service.releases_dir / "windows" / "TailAI-v1.2.0-stable.exe").read_bytes() == stable_data
    assert not list(service.releases_dir.rglob("*.part"))


def test_stream_download_sha_failure_removes_part(service):
    release, _ = github_release("v1.2.0")
    release["assets"] = release["assets"][:1]
    service.http_fetcher = lambda url, *, max_bytes: json.dumps(release).encode()
    service.http_streamer = lambda url, path, max_bytes: path.write_bytes(b"tampered")
    with pytest.raises(ValueError, match="SHA256"):
        service.sync_github("o/r", prune=False)
    assert not list(service.releases_dir.rglob("*.part"))
    assert not (service.releases_dir / "windows" / "TailAI-v1.2.0-stable.exe").exists()
    assert not service.manifest_path.exists()


def test_github_api_and_repo_ssrf_guards(service):
    service.set_config({"github_repo": "o/r"})
    for url in ("https://evil.example/repos/o/r/releases?per_page=20",
                "https://api.github.com/repos/evil/r/releases?per_page=20",
                "https://api.github.com/repos/o/r/releases?per_page=100"):
        with pytest.raises(ValueError):
            service._fetch(url)
    # 合法 tag 路由仍受当前仓库约束。
    service.http_fetcher = lambda url, *, max_bytes: b"{}"
    assert service._fetch("https://api.github.com/repos/o/r/releases/tags/v1.2.3") == b"{}"


def test_prune_orphans_dry_run_and_real_cleanup_keep_rollback(service):
    files = []
    for version in ("1.0.0", "1.1.0", "1.2.0"):
        service.save_manifest(make_manifest(version))
        path = service.releases_dir / "windows" / f"TailAI-{version}-stable.exe"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(version.encode())
        files.append(path)
    service.save_manifest(make_manifest("1.3.0-beta.1", channel="beta"))
    beta_path = service.releases_dir / "windows" / "TailAI-1.3.0-beta.1-beta.exe"
    beta_path.write_bytes(b"beta")
    orphan = service.releases_dir / "android" / "orphan.apk"
    orphan.parent.mkdir(parents=True)
    orphan.write_bytes(b"orphan")
    manifests_before = {p.name for p in service.releases_dir.glob("manifest*.json")}

    dry = service.prune_orphan_releases(keep_prev_stable=1, dry_run=True)
    assert orphan.exists() and files[0].exists() and dry["deleted"] == []
    assert dry["candidates"] == ["android/orphan.apk", "windows/TailAI-1.0.0-stable.exe"]
    real = service.prune_orphan_releases(keep_prev_stable=1, dry_run=False)
    assert not orphan.exists() and not files[0].exists()
    assert files[1].exists() and files[2].exists() and beta_path.exists()
    assert {p.name for p in service.releases_dir.glob("manifest*.json")} == manifests_before
    assert len(real["deleted"]) == 2


def test_prune_endpoint_dry_run(client, service):
    orphan = service.releases_dir / "android" / "old.apk"
    orphan.parent.mkdir(parents=True)
    orphan.write_bytes(b"old")
    response = client.post("/api/client-releases/prune", json={"dry_run": True})
    assert response.status_code == 200 and response.json()["candidates"] == ["android/old.apk"]
    assert orphan.exists()


def test_webhook_hmac_accepts_and_rejects_forgery(service, monkeypatch):
    secret = "test-only-webhook-secret"
    monkeypatch.setenv("TAILAI_CLIENT_RELEASE_WEBHOOK_SECRET", secret)
    service.set_config({"github_repo": "o/r"})
    monkeypatch.setattr(service, "sync_github", lambda *args, **kwargs: {"ok": True})
    app = FastAPI()
    cr.register_client_release_routes(app, service.db, service.releases_dir)
    payload = json.dumps({"action": "published", "release": {"tag_name": "v1.2.1", "prerelease": False}}).encode()
    signature = hmac.new(secret.encode(), payload, hashlib.sha256).hexdigest()
    with TestClient(app) as client:
        assert client.post("/api/client-releases/webhook", content=payload,
                           headers={"X-GitHub-Event": "release", "X-TailAI-Signature": signature}).status_code == 200
        assert client.post("/api/client-releases/webhook", content=payload,
                           headers={"X-GitHub-Event": "release", "X-TailAI-Signature": "0" * 64}).status_code == 403
        assert client.post("/api/client-releases/webhook", content=payload,
                           headers={"X-GitHub-Event": "release"}).status_code == 403
        duplicate = client.post("/api/client-releases/webhook", content=payload,
                                headers={"X-GitHub-Event": "release", "X-TailAI-Signature": "sha256=" + signature})
        assert duplicate.status_code == 200 and duplicate.json().get("duplicate") is True
    monkeypatch.delenv("TAILAI_CLIENT_RELEASE_WEBHOOK_SECRET")
    with TestClient(app) as client:
        assert client.post("/api/client-releases/webhook", content=payload).status_code == 503
