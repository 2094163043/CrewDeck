"""静态资源预压缩旁路与首页条件请求专项测试。"""
from __future__ import annotations

import asyncio
import os
from pathlib import Path

import pytest
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.testclient import TestClient
from starlette.datastructures import Headers, MutableHeaders

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.precompressed_static import PrecompressedStaticFiles


class _ImmutableQueryCache:
    """模拟生产中间件，为带版本参数的静态响应添加长缓存头。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        async def send_wrapper(message):
            if message["type"] == "http.response.start" and b"v" in {
                item.partition(b"=")[0] for item in scope.get("query_string", b"").split(b"&")
            }:
                headers = MutableHeaders(raw=list(message["headers"]))
                headers["Cache-Control"] = "public, max-age=31536000, immutable"
                message = {**message, "headers": headers.raw}
            await send(message)

        await self.app(scope, receive, send_wrapper)


async def _raw_request(app, *, method="GET", headers=None, query=b""):
    """直接捕获 ASGI 原始字节，避免 HTTP 客户端自动解压干扰旁路文件断言。"""
    raw_headers = [
        (name.lower().encode("latin-1"), value.encode("latin-1"))
        for name, value in (headers or {}).items()
    ]
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": "/app.js",
        "raw_path": b"/app.js",
        "query_string": query,
        "root_path": "",
        "headers": raw_headers,
        "client": ("127.0.0.1", 50000),
        "server": ("127.0.0.1", 18881),
    }
    messages = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        messages.append(message)

    await app(scope, receive, send)
    start = next(message for message in messages if message["type"] == "http.response.start")
    body = b"".join(
        message.get("body", b"") for message in messages if message["type"] == "http.response.body"
    )
    return start["status"], Headers(raw=start["headers"]), body


@pytest.fixture
def static_bundle(tmp_path):
    original = (b"console.log('precompressed-static');\n" * 4096)
    zstd_bytes = b"\x28\xb5\x2f\xfd-zstd-sidecar\x00\xff" * 256
    gzip_bytes = b"\x1f\x8b-gzip-sidecar\x00\xff" * 256
    original_path = tmp_path / "app.js"
    zstd_path = tmp_path / "app.js.zst"
    gzip_path = tmp_path / "app.js.gz"
    original_path.write_bytes(original)
    zstd_path.write_bytes(zstd_bytes)
    gzip_path.write_bytes(gzip_bytes)
    base_ns = 1_700_000_000_000_000_000
    for path in (original_path, zstd_path, gzip_path):
        os.utime(path, ns=(base_ns, base_ns))

    def build(*, with_gzip=False):
        app = PrecompressedStaticFiles(directory=str(tmp_path))
        if with_gzip:
            app = GZipMiddleware(app, minimum_size=500, compresslevel=1)
        return _ImmutableQueryCache(app)

    return {
        "original": original,
        "zstd": zstd_bytes,
        "gzip": gzip_bytes,
        "original_path": original_path,
        "zstd_path": zstd_path,
        "gzip_path": gzip_path,
        "base": build(),
        "gzip_app": build(with_gzip=True),
    }


def test_zstd_sidecar_is_sent_raw_without_double_gzip(static_bundle):
    status, headers, body = asyncio.run(
        _raw_request(
            static_bundle["gzip_app"],
            headers={"Accept-Encoding": "zstd, gzip"},
            query=b"v=test",
        )
    )
    assert status == 200
    assert headers["content-encoding"] == "zstd"
    assert "accept-encoding" in headers["vary"].lower()
    assert "immutable" in headers["cache-control"]
    assert headers["content-type"] in ("application/javascript", "text/javascript")
    assert headers["etag"].endswith('-zst"')
    assert body == static_bundle["zstd"]


def test_gzip_sidecar_has_distinct_etag(static_bundle):
    zstd_status, zstd_headers, zstd_body = asyncio.run(
        _raw_request(static_bundle["gzip_app"], headers={"Accept-Encoding": "zstd, gzip"})
    )
    gzip_status, gzip_headers, gzip_body = asyncio.run(
        _raw_request(static_bundle["gzip_app"], headers={"Accept-Encoding": "gzip"})
    )
    assert zstd_status == gzip_status == 200
    assert zstd_headers["content-encoding"] == "zstd"
    assert gzip_headers["content-encoding"] == "gzip"
    assert zstd_body == static_bundle["zstd"]
    assert gzip_body == static_bundle["gzip"]
    assert gzip_headers["etag"].endswith('-gz"')
    assert gzip_headers["etag"] != zstd_headers["etag"]


@pytest.mark.parametrize(
    "request_headers,expected_status",
    [
        ({"Accept-Encoding": "zstd;q=0, gzip;q=0"}, 200),
        ({"Accept-Encoding": "identity"}, 200),
        ({"Accept-Encoding": "*"}, 200),
        ({"Accept-Encoding": "zstd, gzip", "Range": "bytes=0-9"}, 206),
    ],
)
def test_rejected_identity_and_range_fall_back_to_original(
    static_bundle, request_headers, expected_status
):
    status, headers, body = asyncio.run(
        _raw_request(static_bundle["base"], headers=request_headers)
    )
    assert status == expected_status
    assert "content-encoding" not in headers
    assert "accept-encoding" in headers["vary"].lower()
    assert body == (static_bundle["original"][:10] if expected_status == 206 else static_bundle["original"])


def test_if_none_match_returns_304_for_selected_encoding(static_bundle):
    status, first_headers, _body = asyncio.run(
        _raw_request(static_bundle["gzip_app"], headers={"Accept-Encoding": "zstd"})
    )
    assert status == 200
    etag = first_headers["etag"]
    status, headers, body = asyncio.run(
        _raw_request(
            static_bundle["gzip_app"],
            headers={"Accept-Encoding": "zstd", "If-None-Match": f"W/{etag}"},
        )
    )
    assert status == 304
    assert headers["etag"] == etag
    assert "accept-encoding" in headers["vary"].lower()
    assert body == b""


@pytest.mark.parametrize("encoding,body_key", [("zstd", "zstd"), ("gzip", "gzip")])
def test_head_returns_headers_without_body(static_bundle, encoding, body_key):
    status, headers, body = asyncio.run(
        _raw_request(
            static_bundle["gzip_app"],
            method="HEAD",
            headers={"Accept-Encoding": encoding},
        )
    )
    assert status == 200
    assert headers["content-encoding"] == encoding
    assert int(headers["content-length"]) == len(static_bundle[body_key])
    assert body == b""


def test_stale_sidecar_falls_back_to_original(static_bundle):
    stale_ns = 1_600_000_000_000_000_000
    os.utime(static_bundle["zstd_path"], ns=(stale_ns, stale_ns))
    status, headers, body = asyncio.run(
        _raw_request(static_bundle["base"], headers={"Accept-Encoding": "zstd"})
    )
    assert status == 200
    assert "content-encoding" not in headers
    assert "accept-encoding" in headers["vary"].lower()
    assert body == static_bundle["original"]


def test_bootstrap_payload_and_spa_etag(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / "bootstrap.db")
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)

    async def empty_status(**kwargs):
        return []

    monkeypatch.setattr(runner, "inspect_engines_status", empty_status)
    monkeypatch.setattr(router, "list_exits_with_status", empty_status)
    try:
        with TestClient(
            build_api_app(db, router, runner),
            client=("127.0.0.1", 50000),
            headers={"X-TailAI-Admin-Node": "1"},
        ) as client:
            bootstrap = client.get("/api/bootstrap")
            assert bootstrap.status_code == 200
            payload = bootstrap.json()
            assert {
                "context_windows",
                "threads_version",
                "thread_history_enabled",
                "engines",
                "exits",
                "workspaces",
                "threads",
                "auth",
                "ui_prefs",
                "timezone",
            } <= payload.keys()

            index = client.get("/")
            assert index.status_code == 200
            etag = index.headers["etag"]
            not_modified = client.get("/", headers={"If-None-Match": etag})
            assert not_modified.status_code == 304
            assert not_modified.headers["etag"] == etag
            assert not_modified.content == b""
    finally:
        db.close()
