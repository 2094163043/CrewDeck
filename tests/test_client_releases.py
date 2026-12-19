"""客户端版本管理离线契约测试，不连接任何外部网络。"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules import cli_runners as cli, client_releases as cr
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


def artifact(filename="TailAI-setup.exe", *, version="1.2.3", signature="签名内容", **extra):
    data = "离线安装包内容".encode()
    item = {
        "id": filename, "version": version, "arch": "x86_64", "format": "exe",
        "filename": filename, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(),
        "signature": signature, "updater_url": "", "remote_url": f"https://github.com/o/r/releases/download/v{version}/{filename}",
        "local_cached": False, "tauri_target": "windows", "notes": f"版本 {version}",
        "pub_date": "2026-12-07T00:00:00Z",
    }
    item.update(extra)
    return item


def manifest(*, platforms=None):
    return {
        "version": "1.2.3", "pub_date": "2026-12-07T00:00:00Z", "notes": "统一说明",
        "min_supported_version": "1.1.0", "platforms": platforms or {
            "windows": {"version": "1.2.3", "artifacts": [artifact()]},
            "macos": {"version": "1.2.3", "artifacts": [artifact("TailAI.dmg", tauri_target="darwin", format="dmg", signature="")]},
            "android": {"version": "1.2.3", "artifacts": [artifact("tailai.apk", format="apk", signature="", tauri_target="", arch="aarch64")]},
            "ios": {"version": "1.2.3", "artifacts": [artifact("tailai.ipa", format="ipa", signature="", tauri_target="", arch="arm64")]},
            "harmony": {"version": "1.2.3", "artifacts": [artifact("tailai.hap", format="hap", signature="", tauri_target="", arch="arm64")]},
        },
    }


@pytest.fixture
def service(tmp_path):
    db = HubDatabase(tmp_path / "test.db")
    try:
        yield cr.ClientReleaseService(db, tmp_path / "releases")
    finally:
        db.close()


@pytest.fixture
def client(service, monkeypatch):
    monkeypatch.setenv("TAILAI_CLIENT_RELEASES_DIR", str(service.releases_dir))
    app = FastAPI()
    cr.register_client_release_routes(app, service.db, service.releases_dir)
    with TestClient(app) as test_client:
        yield test_client


@pytest.mark.parametrize("a,b,expected", [
    ("v1.2.3", "1.2.3", 0), ("1.2.3", "1.2.2", 1), ("1.2.3", "1.3.0", -1),
    ("1.2.3-beta.1", "1.2.3-beta.2", -1), ("1.2.3-beta.2", "1.2.3-beta.11", -1),
    ("1.2.3-beta", "1.2.3", -1), ("1.2.3-alpha.1", "1.2.3-alpha.beta", -1),
    ("1.2.3+abc", "1.2.3+def", 0), ("2.0.0", "10.0.0", -1),
])
def test_compare_versions(a, b, expected):
    assert cr.compare_versions(a, b) == expected
    assert cr.compare_versions(b, a) == -expected


@pytest.mark.parametrize("value", ["", "1.2", "1.2.3.4", "1.2.3-01", "1.2.3-", "../1.2.3", "1.2.3\n", None])
def test_compare_versions_rejects_invalid(value):
    with pytest.raises(ValueError):
        cr.compare_versions(value, "1.2.3")


def test_config_validation_and_persistence(service):
    assert service.get_config() == cr.DEFAULT_CONFIG
    saved = service.set_config({"github_repo": "owner/repo", "mirror_mode": "local",
                                "ios_testflight_url": "https://testflight.apple.com/x", "auto_sync_assets": False})
    assert saved["mirror_mode"] == "local"
    assert service.db.get_setting(cr.CONFIG_KEY) == saved
    for patch in ({"github_repo": "https://evil.example/o/r"}, {"github_repo": "a/b/c"},
                  {"mirror_mode": "proxy"}, {"auto_sync_assets": "true"},
                  {"ios_testflight_url": "http://evil.example"}, {"harmony_store_url": "file:///tmp/x"}):
        with pytest.raises(ValueError):
            service.set_config(patch)
    assert service.set_config({"github_repo": "", "ios_testflight_url": "", "harmony_store_url": ""})["github_repo"] == ""


def test_empty_release_query_has_six_platforms(client):
    response = client.get("/api/client/releases")
    assert response.status_code == 200
    assert tuple(response.json()["platforms"]) == cr.STANDARD_PLATFORMS
    assert all(p["version"] == "" and p["artifacts"] == [] for p in response.json()["platforms"].values())
    empty_update = client.get("/api/client/releases?platform=windows&current_version=1.0.0").json()["update"]
    assert empty_update == {"has_update": False, "force_update": False, "latest_version": "",
                            "artifact": None, "download_url": "", "pub_date": "",
                            "store_url": "", "notes": "", "notes_lines": []}
    empty_latest = client.get("/api/client/tauri-updater/latest.json")
    assert empty_latest.status_code == 200 and empty_latest.json()["platforms"] == {}


def test_releases_update_and_mobile_detection(client, service):
    service.save_manifest(manifest())
    response = client.get("/api/client/releases", params={"platform": "windows", "current_version": "v1.0.0", "arch": "x86_64"})
    assert response.status_code == 200
    update = response.json()["update"]
    assert update["has_update"] is True and update["force_update"] is True
    assert update["latest_version"] == "1.2.3"
    assert update["artifact"]["signature"] == "签名内容"
    for platform, field, url in (
        ("android", "store_url", "https://play.google.com/apps/test"),
        ("ios", "store_url", "https://testflight.apple.com/app"),
        ("harmony", "store_url", "https://appgallery.huawei.com/app"),
    ):
        service.save_manifest(manifest(platforms={platform: {
            "version": "2.0.0", field: url, "artifacts": [artifact(f"app.{platform}", version="2.0.0", signature="")],
        }}))
        body = client.get("/api/client/releases", params={"platform": platform, "current_version": "1.2.3"}).json()
        assert body["update"]["has_update"] is True
        assert body["update"]["store_url"] == url
    same = client.get("/api/client/releases", params={"platform": "windows", "current_version": "1.2.3"}).json()
    assert same["update"]["has_update"] is False and same["update"]["force_update"] is False
    assert client.get("/api/client/releases?platform=bad&current_version=1.0.0").status_code == 400
    assert client.get("/api/client/releases?platform=windows&current_version=../1").status_code == 400


def test_release_arch_aliases_use_enriched_local_update(client, service):
    data = "离线安装包内容".encode()
    path = service.releases_dir / "windows" / "TailAI-setup.exe"
    path.parent.mkdir(parents=True)
    path.write_bytes(data)
    service.save_manifest(manifest())

    response = client.get("/api/client/releases", params={
        "platform": "windows", "current_version": "1.0.0", "arch": "x64",
    })

    assert response.status_code == 200
    update = response.json()["update"]
    local_url = "http://testserver/api/client/download/windows/TailAI-setup.exe"
    assert update["has_update"] is True
    assert update["latest_version"] == "1.2.3"
    assert update["download_url"] == local_url
    assert update["pub_date"] == "2026-12-07T00:00:00Z"
    assert update["artifact"]["filename"] == "TailAI-setup.exe"
    assert update["artifact"]["download_url"] == local_url
    assert update["artifact"]["local_cached"] is True
    assert update["artifact"]["kind"] == "installer"


def test_release_macos_arm64_and_unknown_arch_detect_update(client, service):
    service.save_manifest(manifest(platforms={"macos": {"version": "1.2.3", "artifacts": [
        artifact("TailAI-arm64.dmg", arch="aarch64", format="dmg",
                 signature="", tauri_target="darwin"),
    ]}}))

    for arch in ("arm64", "unknown"):
        response = client.get("/api/client/releases", params={
            "platform": "macos", "current_version": "1.0.0", "arch": arch,
        })
        assert response.status_code == 200
        update = response.json()["update"]
        assert update["has_update"] is True
        assert update["artifact"]["filename"] == "TailAI-arm64.dmg"


def test_release_android_arm64_v8a_matches_universal_apk(client, service):
    service.save_manifest(manifest(platforms={"android": {"version": "1.2.3", "artifacts": [
        artifact("tailai-universal.apk", arch="universal", format="apk",
                 signature="", tauri_target=""),
    ]}}))

    response = client.get("/api/client/releases", params={
        "platform": "android", "current_version": "1.0.0", "arch": "arm64-v8a",
    })

    assert response.status_code == 200
    update = response.json()["update"]
    assert update["has_update"] is True
    assert update["artifact"]["filename"] == "tailai-universal.apk"


def test_release_ios_unknown_device_and_store_only_detect_update(client, service):
    service.save_manifest(manifest(platforms={"ios": {"version": "1.2.3", "artifacts": [
        artifact("tailai.ipa", arch="arm64", format="ipa", signature="", tauri_target=""),
    ]}}))
    response = client.get("/api/client/releases", params={
        "platform": "ios", "current_version": "1.0.0", "arch": "iPhone15,2",
    })
    assert response.status_code == 200
    assert response.json()["update"]["has_update"] is True
    assert response.json()["update"]["artifact"]["filename"] == "tailai.ipa"

    store_url = "https://testflight.apple.com/app"
    store_notes = "TestFlight 2.0.0 更新说明"
    store_pub_date = "2026-12-08T08:00:00Z"
    service.save_manifest(manifest(platforms={"ios": {
        "version": "2.0.0", "store_url": store_url, "artifacts": [],
        "notes": store_notes, "pub_date": store_pub_date,
    }}))
    response = client.get("/api/client/releases", params={
        "platform": "ios", "current_version": "1.2.3", "arch": "iPhone15,2",
    })
    assert response.status_code == 200
    body = response.json()
    assert body["platforms"]["ios"]["version"] == "2.0.0"
    assert body["platforms"]["ios"]["notes"] == store_notes
    assert body["platforms"]["ios"]["pub_date"] == store_pub_date
    assert body["update"]["has_update"] is True
    assert body["update"]["latest_version"] == "2.0.0"
    assert body["update"]["artifact"] is None
    assert body["update"]["download_url"] == ""
    assert body["update"]["pub_date"] == store_pub_date
    assert body["update"]["notes"] == store_notes
    assert body["update"]["store_url"] == store_url

    service.save_manifest(manifest(platforms={"ios": {"version": "2.0.0", "artifacts": []}}))
    body = client.get("/api/client/releases", params={
        "platform": "ios", "current_version": "1.2.3", "arch": "iPhone15,2",
    }).json()
    assert body["platforms"]["ios"]["version"] == ""
    assert body["update"]["has_update"] is False

    service.save_manifest(manifest(platforms={"ios": {"store_url": store_url, "artifacts": []}}))
    body = client.get("/api/client/releases", params={
        "platform": "ios", "current_version": "1.2.3", "arch": "iPhone15,2",
    }).json()
    assert body["platforms"]["ios"]["version"] == ""
    assert body["update"]["has_update"] is False


def test_release_same_or_higher_local_version_has_no_update(client, service):
    service.save_manifest(manifest())
    for current_version in ("1.2.3", "2.0.0"):
        response = client.get("/api/client/releases", params={
            "platform": "windows", "current_version": current_version, "arch": "x64",
        })
        assert response.status_code == 200
        update = response.json()["update"]
        assert update["has_update"] is False
        assert update["force_update"] is False


def test_tauri_updater_arch_aliases_and_invalid_arch(client, service):
    service.save_manifest(v101_manifest())

    windows = client.get("/api/client/tauri-updater/windows/x64/1.0.0")
    assert windows.status_code == 200
    assert windows.json()["signature"] == "win-signature"
    assert windows.json()["url"].endswith("TailAI_1.0.1_x64-setup.exe")

    macos = client.get("/api/client/tauri-updater/darwin/arm64/1.0.0")
    assert macos.status_code == 200
    assert macos.json()["signature"] == "mac-arm-signature"
    assert macos.json()["url"].endswith("TailAI_1.0.1_aarch64.app.tar.gz")

    assert client.get("/api/client/tauri-updater/windows/iPhone15,2/1.0.0").status_code == 400
    assert client.get("/api/client/tauri-updater/windows/universal/1.0.0").status_code == 400


def test_tauri_v2_200_204_and_signature(client, service):
    service.save_manifest(manifest())
    response = client.get("/api/client/tauri-updater/windows/x86_64/1.0.0")
    assert response.status_code == 200
    body = response.json()
    assert {"version", "notes", "pub_date", "url", "signature"} <= set(body)
    assert {"notes_lines", "channel", "auto_notify", "force_update",
            "min_supported_version", "min_supported_shell_version"} <= set(body)
    assert body["version"] == "1.2.3" and body["signature"] == "签名内容"
    assert body["url"] == "https://github.com/o/r/releases/download/v1.2.3/TailAI-setup.exe"
    assert client.get("/api/client/tauri-updater/windows/x86_64/1.2.3").status_code == 204
    assert client.get("/api/client/tauri-updater/windows/aarch64/1.0.0").status_code == 204
    assert client.get("/api/client/tauri-updater/darwin/x86_64/1.0.0").status_code == 204  # 无签名产物不参与更新。
    assert client.get("/api/client/tauri-updater/ios/arm64/1.0.0").status_code == 404
    assert client.get("/api/client/tauri-updater/windows/x86_64/bad").status_code == 400
    latest = client.get("/api/client/tauri-updater/latest.json")
    assert latest.status_code == 200 and latest.json()["version"] == "1.2.3"
    assert latest.json()["platforms"]["windows-x86_64"]["signature"] == "签名内容"
    assert latest.json()["platforms"]["windows-x86_64"]["url"].startswith("https://github.com/")


def test_tauri_uses_full_local_url(client, service):
    data = "离线安装包内容".encode()
    path = service.releases_dir / "windows" / "TailAI-setup.exe"
    path.parent.mkdir(parents=True)
    path.write_bytes(data)
    service.save_manifest(manifest())
    response = client.get("/api/client/tauri-updater/windows/x86_64/1.0.0").json()
    assert response["url"] == "http://testserver/api/client/download/windows/TailAI-setup.exe"


def test_download_cached_headers_redirect_local_and_404(client, service):
    data = "离线安装包内容".encode()
    path = service.releases_dir / "windows" / "TailAI-setup.exe"
    path.parent.mkdir(parents=True)
    path.write_bytes(data)
    service.save_manifest(manifest())
    response = client.get("/api/client/download/windows/TailAI-setup.exe")
    assert response.status_code == 200 and response.content == data
    assert response.headers["x-content-sha256"] == hashlib.sha256(data).hexdigest()
    assert response.headers["content-type"] == "application/octet-stream"
    assert client.head("/api/client/download/windows/TailAI-setup.exe").status_code == 200
    path.unlink()
    redirect = client.get("/api/client/download/windows/TailAI-setup.exe", follow_redirects=False)
    assert redirect.status_code == 302 and redirect.headers["location"].startswith("https://github.com/")
    service.set_config({"mirror_mode": "local"})
    assert client.get("/api/client/download/windows/TailAI-setup.exe", follow_redirects=False).status_code == 404
    assert client.get("/api/client/download/windows/not-found.exe").status_code == 404
    assert client.get("/api/client/download/android/TailAI-setup.exe").status_code == 404


@pytest.mark.parametrize("platform,filename", [
    ("../windows", "a.exe"), ("windows", "../manifest.json"), ("windows", "%2e%2e%2fmanifest.json"),
    ("windows", "sub%2fa.exe"), ("windows", "sub%5ca.exe"), ("windows", "..%5c..%5cmanifest.json"),
    ("windows", ""), ("bad", "a.exe"),
])
def test_path_traversal_blocked(client, platform, filename):
    response = client.get(f"/api/client/download/{platform}/{filename}")
    assert response.status_code in (400, 404)


def test_cached_file_with_bad_sha_is_not_served(client, service):
    path = service.releases_dir / "windows" / "TailAI-setup.exe"
    path.parent.mkdir(parents=True)
    path.write_bytes("被篡改".encode())
    service.save_manifest(manifest())
    assert client.get("/api/client/download/windows/TailAI-setup.exe").status_code == 404
    body = client.get("/api/client/releases?platform=windows&current_version=1.0.0").json()
    assert body["update"]["artifact"]["local_cached"] is False


def test_custom_manifest_write_and_read(client, service):
    response = client.post("/api/client/manifest", json=manifest())
    assert response.status_code == 200 and response.json()["ok"] is True
    assert json.loads(service.manifest_path.read_text())["version"] == "1.2.3"
    assert client.get("/api/client/releases").json()["version"] == "1.2.3"
    assert client.post("/api/client/manifest", json={"version": "bad", "platforms": {}}).status_code == 400
    assert client.post("/api/client/manifest", content=b"{", headers={"content-type": "application/json"}).status_code == 400


def test_mock_github_sync_and_local_mirror(tmp_path, service):
    binary = "模拟 Windows 安装包".encode()
    sig = "模拟 Tauri 签名\n"
    calls = []
    assets = [
        {"id": 1, "name": "TailAI-setup.exe", "size": len(binary), "digest": "sha256:" + hashlib.sha256(binary).hexdigest(),
         "browser_download_url": "https://github.com/o/r/releases/download/v1.2.3/TailAI-setup.exe"},
        {"id": 2, "name": "TailAI-setup.exe.sig", "size": len(sig),
         "browser_download_url": "https://github.com/o/r/releases/download/v1.2.3/TailAI-setup.exe.sig"},
    ]

    def fetcher(url, *, max_bytes):
        calls.append((url, max_bytes))
        assert urlsplit(url).hostname in ({"api.github.com"} | cr.GITHUB_ASSET_HOSTS)
        if url == "https://api.github.com/repos/o/r/releases/latest":
            return json.dumps({"tag_name": "v1.2.3", "body": "更新说明", "published_at": "2026-12-07T00:00:00Z", "assets": assets}).encode()
        if url.endswith(".sig"):
            return sig.encode()
        if url.endswith(".exe"):
            return binary
        raise AssertionError(f"未预期的网络请求: {url}")

    service.http_fetcher = fetcher
    app = FastAPI()
    cr.register_client_release_routes(app, service.db, service.releases_dir, fetcher)
    with TestClient(app) as client:
        response = client.post("/api/client/sync-github", json={"github_repo": "o/r"})
        assert response.status_code == 200, response.text
        synced = response.json()
        assert synced["github_repo"] == "o/r" and synced["synced_assets"] == 1
        assert calls[0][0] == "https://api.github.com/repos/o/r/releases/latest"
        local = service.releases_dir / "windows" / "TailAI-setup.exe"
        assert local.read_bytes() == binary
        item = synced["manifest"]["platforms"]["windows"]["artifacts"][0]
        assert item["sha256"] == hashlib.sha256(binary).hexdigest()
        assert item["size"] == len(binary) and item["signature"] == sig.strip()
        assert item["local_cached"] is True
        download = client.get("/api/client/download/windows/TailAI-setup.exe")
        assert download.content == binary
        assert download.headers["x-content-sha256"] == item["sha256"]
        updater = client.get("/api/client/tauri-updater/windows/x86_64/1.0.0").json()
        assert updater["url"].endswith("/api/client/download/windows/TailAI-setup.exe")
        assert updater["signature"] == sig.strip()


def test_github_sync_prefers_embedded_manifest_and_skips_cache(service):
    binary = "内嵌清单对应的安装包".encode()
    embedded = manifest()
    embedded["platforms"] = {"windows": embedded["platforms"]["windows"]}
    item = embedded["platforms"]["windows"]["artifacts"][0]
    item.update(filename="TailAI-setup.exe", sha256=hashlib.sha256(binary).hexdigest(), size=len(binary))
    embedded_bytes = json.dumps(embedded).encode()
    assets = [
        {"id": 1, "name": "releases-manifest.json", "size": len(embedded_bytes),
         "browser_download_url": "https://github.com/o/r/releases/download/v1.2.3/releases-manifest.json"},
        {"id": 2, "name": "TailAI-setup.exe", "size": len(binary),
         "browser_download_url": "https://github.com/o/r/releases/download/v1.2.3/TailAI-setup.exe"},
    ]

    def fetcher(url, *, max_bytes):
        if "api.github.com" in url:
            return json.dumps({"tag_name": "v1.2.3", "assets": assets}).encode()
        return embedded_bytes if url.endswith("releases-manifest.json") else binary

    service.http_fetcher = fetcher
    result = service.sync_github("o/r")
    assert result["synced_assets"] == 1
    assert (service.releases_dir / "windows" / "TailAI-setup.exe").read_bytes() == binary
    assert service.load_manifest()["version"] == "1.2.3"


def test_embedded_manifest_respects_auto_sync_false(service):
    service.set_config({"auto_sync_assets": False})
    embedded = manifest()
    embedded["platforms"] = {"windows": embedded["platforms"]["windows"]}
    binary = "仅记录元数据".encode()
    embedded["platforms"]["windows"]["artifacts"][0].update(
        sha256=hashlib.sha256(binary).hexdigest(), size=len(binary))
    assets = [{"name": "releases-manifest.json", "size": 1,
               "browser_download_url": "https://github.com/o/r/releases-manifest.json"},
              {"name": "TailAI-setup.exe", "size": len(binary),
               "browser_download_url": "https://github.com/o/r/TailAI-setup.exe"}]
    calls = []

    def fetcher(url, *, max_bytes):
        calls.append(url)
        if "api.github.com" in url:
            return json.dumps({"tag_name": "v1.2.3", "assets": assets}).encode()
        return json.dumps(embedded).encode()

    service.http_fetcher = fetcher
    result = service.sync_github("o/r")
    assert result["synced_assets"] == 0
    assert not (service.releases_dir / "windows" / "TailAI-setup.exe").exists()
    assert set(service.load_manifest()["platforms"]) == {"windows"}
    assert all("TailAI-setup.exe" not in url for url in calls)


def test_github_sync_rejects_non_official_asset_before_fetch(service):
    calls = []

    def fetcher(url, *, max_bytes):
        calls.append(url)
        if "api.github.com" in url:
            return json.dumps({"tag_name": "v1.2.3", "assets": [{
                "name": "app.apk", "size": 1, "browser_download_url": "https://evil.example/app.apk"}]}).encode()
        return b"x"

    service.http_fetcher = fetcher
    with pytest.raises(ValueError, match="非 GitHub 官方"):
        service.sync_github("o/r")
    assert calls == ["https://api.github.com/repos/o/r/releases/latest"]


def test_sha_failure_never_leaves_file_or_manifest(service):
    def fetcher(url, *, max_bytes):
        if "api.github.com" in url:
            return json.dumps({"tag_name": "v1.2.3", "assets": [{
                "name": "app.apk", "size": 4, "digest": "sha256:" + hashlib.sha256(b"good").hexdigest(),
                "browser_download_url": "https://github.com/o/r/app.apk"}]}).encode()
        return b"bad!"

    service.http_fetcher = fetcher
    with pytest.raises(ValueError, match="SHA256"):
        service.sync_github("o/r")
    assert not service.manifest_path.exists()
    assert not list(service.releases_dir.rglob("*")) if service.releases_dir.exists() else True


def test_github_sync_size_sha_and_repo_guards(service):
    def fetcher(url, *, max_bytes):
        if "api.github.com" in url:
            return json.dumps({"tag_name": "v1.2.3", "assets": [{
                "name": "TailAI-setup.exe", "size": 4, "digest": "sha256:" + hashlib.sha256(b"good").hexdigest(),
                 "browser_download_url": "https://github.com/o/r/a.exe"}]}).encode()
        return b"bad!"

    service.http_fetcher = fetcher
    with pytest.raises(ValueError, match="SHA256"):
        service.sync_github("o/r")
    for repo in ("https://evil.example/o/r", "o/r/extra", "..", ""):
        with pytest.raises(ValueError):
            service.sync_github(repo)

    def too_large(url, *, max_bytes):
        if "api.github.com" in url:
            return json.dumps({"tag_name": "v1.2.3", "assets": [{
                "name": "TailAI-setup.exe", "size": 0, "browser_download_url": "https://github.com/o/r/a.exe"}]}).encode()
        return b"x" * (cr.MAX_ASSET_BYTES + 1)

    service.http_fetcher = too_large
    with pytest.raises(cr.AssetTooLarge):
        service.sync_github("o/r")


def test_auto_sync_false_keeps_remote_only(service):
    service.set_config({"auto_sync_assets": False, "github_repo": "o/r"})

    def fetcher(url, *, max_bytes):
        if "api.github.com" in url:
            return json.dumps({"tag_name": "v1.2.3", "assets": [{
                "name": "app.apk", "size": 5, "browser_download_url": "https://github.com/o/r/app.apk"}]}).encode()
        return b"hello"

    service.http_fetcher = fetcher
    result = service.sync_github()
    assert result["synced_assets"] == 0
    assert not (service.releases_dir / "android" / "app.apk").exists()
    assert service.load_manifest()["platforms"]["android"]["artifacts"][0]["remote_url"].endswith("app.apk")


def test_environment_override(monkeypatch, tmp_path, service):
    monkeypatch.setenv("TAILAI_CLIENT_RELEASES_DIR", str(tmp_path / "env-releases"))
    assert cr.default_releases_dir() == tmp_path / "env-releases"
    assert cr.ClientReleaseService(service.db).releases_dir == tmp_path / "env-releases"


def test_full_app_auth_guard_and_read_paths(tmp_path, monkeypatch):
    # 真实中间件验证：公开读取免登录，所有写操作仍受 Cookie 与同源保护。
    monkeypatch.setenv("TAILAI_CLIENT_RELEASES_DIR", str(tmp_path / "releases"))
    db = HubDatabase(tmp_path / "auth.db")
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    app = build_api_app(db, router, runner)
    # 测试库默认无密码保护，先显式启用管理员密码以验证真实锁定状态。
    app.state.auth.update_credentials(username="admin", new_password="test-password-123456")
    try:
        with TestClient(app, client=("127.0.0.1", 50001)) as client:
            assert client.get("/api/client/releases").status_code == 200
            assert client.head("/api/client/releases").status_code == 200
            assert client.get("/api/client/tauri-updater/windows/x86_64/1.0.0").status_code == 204
            assert client.get("/api/client/tauri-updater/latest.json").status_code == 200
            assert client.get("/api/client/download/windows/missing.exe").status_code == 404
            assert client.head("/api/client/download/windows/missing.exe").status_code == 404
            assert client.get("/api/client/config").status_code == 401
            for path in ("/api/client/config", "/api/client/manifest", "/api/client/sync-github"):
                assert client.post(path, json={}).status_code == 401
            for method in ("POST", "DELETE", "PUT", "PATCH"):
                assert client.request(method, "/api/client/releases", json={}).status_code == 401
                assert client.request(method, "/api/client/tauri-updater/latest.json", json={}).status_code == 401
                assert client.request(method, "/api/client/download/windows/a.exe", json={}).status_code == 401
    finally:
        db.close()


def v101_artifact(filename, *, arch, fmt, signature="", tauri_target="", version="1.0.1"):
    return artifact(filename, version=version, arch=arch, format=fmt,
                    signature=signature, tauri_target=tauri_target, notes=f"版本 {version}")


def v101_manifest():
    """v1.0.1 四端多架构清单：Windows x64、macOS arm64/x64、Linux x64/arm64、Android。"""
    return {
        "version": "1.0.1", "pub_date": "2026-12-09T00:00:00Z", "notes": "v1.0.1 多端发布",
        "min_supported_version": "1.0.0", "platforms": {
            "windows": {"version": "1.0.1", "artifacts": [
                v101_artifact("TailAI_1.0.1_x64-setup.exe", arch="x86_64", fmt="exe",
                              signature="win-signature", tauri_target="windows"),
            ]},
            "macos": {"version": "1.0.1", "artifacts": [
                v101_artifact("TailAI_1.0.1_aarch64.app.tar.gz", arch="aarch64", fmt="app.tar.gz",
                              signature="mac-arm-signature", tauri_target="darwin"),
                v101_artifact("TailAI_1.0.1_aarch64.dmg", arch="aarch64", fmt="dmg", tauri_target="darwin"),
                v101_artifact("TailAI_1.0.1_x64.app.tar.gz", arch="x86_64", fmt="app.tar.gz",
                              signature="mac-x64-signature", tauri_target="darwin"),
                v101_artifact("TailAI_1.0.1_x64.dmg", arch="x86_64", fmt="dmg", tauri_target="darwin"),
            ]},
            "linux": {"version": "1.0.1", "artifacts": [
                v101_artifact("TailAI_1.0.1_amd64.AppImage", arch="x86_64", fmt="appimage",
                              signature="linux-x64-signature", tauri_target="linux"),
                v101_artifact("tailai_1.0.1_amd64.deb", arch="x86_64", fmt="deb", tauri_target="linux"),
                v101_artifact("TailAI_1.0.1_aarch64.AppImage", arch="aarch64", fmt="appimage",
                              signature="linux-arm-signature", tauri_target="linux"),
                v101_artifact("tailai_1.0.1_arm64.deb", arch="aarch64", fmt="deb", tauri_target="linux"),
            ]},
            "android": {"version": "1.0.1", "artifacts": [
                v101_artifact("tailai-1.0.1.apk", arch="aarch64", fmt="apk"),
            ]},
            "ios": {"version": "1.0.1", "artifacts": []},
            "harmony": {"version": "1.0.1", "artifacts": []},
        },
    }


@pytest.mark.parametrize("filename,expected", [
    ("macos-aarch64-TailAI.app.tar.gz", ("macos", "app.tar.gz")),
    ("linux-x86_64-TailAI.appimage.tar.gz", ("linux", "appimage.tar.gz")),
    ("windows-x64-TailAI_1.0.1_x64-setup.nsis.zip", ("windows", "nsis.zip")),
    ("macos-aarch64-TailAI.pkg", ("macos", "pkg")),
    ("linux-x86_64-tailai.rpm", ("linux", "rpm")),
    ("android-TailAI.aab", ("android", "aab")),
    ("harmony-TailAI.hsp", ("harmony", "hsp")),
    ("linux-x86_64-TailAI.tar.gz", ("linux", "tar.gz")),
    ("windows-x64-TailAI_1.0.1_x64-setup.exe", ("windows", "exe")),
])
def test_classify_multiplatform_suffixes(filename, expected):
    assert cr._classify(filename) == expected


def test_latest_priority_prefers_installer_then_format_tiers():
    def item(filename, fmt, *, arch="", version="1.0.1"):
        return {"filename": filename, "format": fmt, "arch": arch, "version": version}

    windows = {"version": "1.0.1", "artifacts": [
        item("TailAI.nsis.zip", "nsis.zip", arch="x86_64"),
        item("TailAI.msi", "msi", arch="x86_64"),
        item("TailAI.exe", "exe", arch="x86_64"),
    ]}
    assert cr.ClientReleaseService._latest(windows, "windows")["filename"] == "TailAI.exe"
    macos = {"version": "1.0.1", "artifacts": [
        item("TailAI.app.tar.gz", "app.tar.gz", arch="aarch64"),
        item("TailAI.pkg", "pkg", arch="x86_64"),
        item("TailAI.dmg", "dmg", arch="x86_64"),
    ]}
    assert cr.ClientReleaseService._latest(macos, "macos")["filename"] == "TailAI.dmg"


def test_v101_releases_default_downloads_and_kinds(client, service):
    service.save_manifest(v101_manifest())
    response = client.get("/api/client/releases")
    assert response.status_code == 200
    platforms = response.json()["platforms"]
    # macOS 同版本必须选 .dmg（优先 arm64），不能选 .app.tar.gz。
    assert platforms["macos"]["download_url"].endswith("TailAI_1.0.1_aarch64.dmg")
    # Linux 选 .AppImage（优先 x64），而不是 .deb。
    assert platforms["linux"]["download_url"].endswith("TailAI_1.0.1_amd64.AppImage")
    assert platforms["windows"]["download_url"].endswith("TailAI_1.0.1_x64-setup.exe")
    assert platforms["android"]["download_url"].endswith("tailai-1.0.1.apk")
    assert platforms["ios"]["download_url"] == "" and platforms["harmony"]["download_url"] == ""
    assert platforms["ios"]["artifacts"] == [] and platforms["harmony"]["artifacts"] == []
    for name in ("windows", "macos", "linux", "android"):
        for item in platforms[name]["artifacts"]:
            assert item["download_url"], item["filename"]
            assert item["kind"] in {"installer", "updater"}
    kinds = {item["filename"]: item["kind"] for item in platforms["macos"]["artifacts"]}
    assert kinds["TailAI_1.0.1_aarch64.dmg"] == "installer"
    assert kinds["TailAI_1.0.1_aarch64.app.tar.gz"] == "updater"
    linux_kinds = {item["filename"]: item["kind"] for item in platforms["linux"]["artifacts"]}
    assert linux_kinds["TailAI_1.0.1_amd64.AppImage"] == "installer"
    assert linux_kinds["tailai_1.0.1_amd64.deb"] == "installer"


def test_v101_tauri_updater_picks_signed_archives(client, service):
    service.save_manifest(v101_manifest())
    darwin_arm = client.get("/api/client/tauri-updater/darwin/aarch64/1.0.0")
    assert darwin_arm.status_code == 200
    assert darwin_arm.json()["url"].endswith("TailAI_1.0.1_aarch64.app.tar.gz")
    assert darwin_arm.json()["signature"] == "mac-arm-signature"
    darwin_x64 = client.get("/api/client/tauri-updater/darwin/x86_64/1.0.0").json()
    assert darwin_x64["url"].endswith("TailAI_1.0.1_x64.app.tar.gz")
    assert darwin_x64["signature"] == "mac-x64-signature"
    linux_x64 = client.get("/api/client/tauri-updater/linux/x86_64/1.0.0").json()
    assert linux_x64["url"].endswith("TailAI_1.0.1_amd64.AppImage")
    assert linux_x64["signature"] == "linux-x64-signature"
    linux_arm = client.get("/api/client/tauri-updater/linux/aarch64/1.0.0").json()
    assert linux_arm["url"].endswith("TailAI_1.0.1_aarch64.AppImage")
    assert linux_arm["signature"] == "linux-arm-signature"
    windows = client.get("/api/client/tauri-updater/windows/x86_64/1.0.0").json()
    assert windows["url"].endswith("TailAI_1.0.1_x64-setup.exe")
    latest = client.get("/api/client/tauri-updater/latest.json").json()["platforms"]
    assert latest["darwin-aarch64"]["url"].endswith("TailAI_1.0.1_aarch64.app.tar.gz")
    assert latest["darwin-x86_64"]["url"].endswith("TailAI_1.0.1_x64.app.tar.gz")
    assert latest["linux-x86_64"]["url"].endswith("TailAI_1.0.1_amd64.AppImage")
    assert latest["linux-aarch64"]["url"].endswith("TailAI_1.0.1_aarch64.AppImage")
    assert latest["windows-x86_64"]["url"].endswith("TailAI_1.0.1_x64-setup.exe")


def test_notes_lines_cleans_markdown_and_keeps_english_semicolon():
    # 真实 GitHub Release 说明：标题井号、粗体、反引号及括号内英文分号都需保留可读性。
    notes = (
        "### Usage analytics polish\n"
        "- **Per-model bill**: 统计各模型用量 (time, duration, tokens; phase columns)\n"
        "- 新增 `mirror_mode` 配置；修复下载校验"
    )
    lines = cr._notes_lines(notes)
    assert lines == [
        "【Usage analytics polish】",
        "Per-model bill: 统计各模型用量 (time, duration, tokens; phase columns)",
        "新增 mirror_mode 配置",
        "修复下载校验",
    ]
    assert all("###" not in line and "**" not in line and "`" not in line for line in lines)


def test_cached_supplied_notes_regenerated_without_markdown_or_broken_sentences():
    # 历史缓存 notes_lines 含裸标记且被旧版英文分号逻辑误拆，notes 原文存在时应重新生成。
    notes = (
        "### Usage analytics polish\n"
        "**Per-model bill**: 统计各模型用量 (time, duration, tokens; phase columns)"
    )
    stale_supplied = [
        "### Usage analytics polish",
        "**Per-model bill**: 统计各模型用量 (time, duration, tokens",
        "phase columns)",
    ]
    lines = cr._notes_lines(notes, stale_supplied)
    assert lines == [
        "【Usage analytics polish】",
        "Per-model bill: 统计各模型用量 (time, duration, tokens; phase columns)",
    ]
    assert all("###" not in line and "**" not in line for line in lines)


def test_pure_supplied_notes_are_cleaned_without_source_notes():
    # notes 为空时仍需清洗纯 supplied 列表中的裸 Markdown 标记与行内反引号。
    lines = cr._notes_lines("", [
        "### Usage analytics polish",
        "**Per-model bill**: 保留 `code` 示例 (a; b)",
    ])
    assert lines == [
        "【Usage analytics polish】",
        "Per-model bill: 保留 code 示例 (a; b)",
    ]


def test_manifest_notes_lines_clean_cached_markdown(service):
    # 从磁盘已缓存清单读取时，validate_manifest 应输出干净且不断句的 notes_lines。
    payload = manifest()
    payload["notes"] = "### Usage analytics polish\n**Per-model bill**: (time, duration; phase columns)"
    payload["notes_lines"] = [
        "### Usage analytics polish",
        "**Per-model bill**: (time, duration",
        "phase columns)",
    ]
    saved = service.save_manifest(payload)
    assert saved["notes_lines"] == [
        "【Usage analytics polish】",
        "Per-model bill: (time, duration; phase columns)",
    ]
