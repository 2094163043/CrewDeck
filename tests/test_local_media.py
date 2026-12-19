"""本地图片只读代理与 /tmp 易失图片快照固化专项测试。"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from modules import config as hub_config
from modules import local_media as lm
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
SVG_BYTES = b'<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>'


def _write(path: Path, data: bytes = PNG_BYTES) -> Path:
    """创建父目录并写入测试文件。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def _make_png(path: Path, width: int = 2000, height: int = 1200) -> Path:
    """生成尺寸大且压缩率低的 PNG，用于验证缩略图确实缩小。"""
    image = Image.frombytes("RGB", (width, height), os.urandom(width * height * 3))
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, format="PNG")
    return path


def _ws(path: Path) -> list[dict]:
    """构造单工作区白名单。"""
    return [{"id": "test", "path": str(path)}]


def _make_app(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """构建启用密码模式的完整应用，用于端到端鉴权与响应头校验。"""
    monkeypatch.setenv("HUB_ACCESS_MODE", "password")
    monkeypatch.setenv("HUB_AUTH_USERNAME", "admin")
    monkeypatch.setenv("HUB_AUTH_PASSWORD", "TestPass1234")
    db = HubDatabase(tmp_path / "hub.db")
    exit_router = LocalExitProxyRouter(host="127.0.0.1", port=0)
    runner = ThreadRunManager(db=db, exit_router=exit_router)
    pc_bridge = PCBridgeManager(db=db, runner=runner)
    app = build_api_app(db=db, exit_router=exit_router, runner=runner, pc_bridge=pc_bridge)
    return app, db


def test_workspace_relative_and_absolute(tmp_path):
    """工作区内的相对路径与绝对路径都应放行。"""
    ws = hub_config.WORKSPACES_ROOT / "demo"
    pic = _write(ws / "pic.png")
    rel_path, rel_mime = lm.resolve_local_image("pic.png", _ws(ws))
    assert rel_path == pic.resolve()
    assert rel_mime == "image/png"
    abs_path, _ = lm.resolve_local_image(str(pic), _ws(ws))
    assert abs_path == pic.resolve()


def test_agy_brain_and_multi_account_brain(tmp_path):
    """AGY 单账号与多账号 brain 目录均在白名单内。"""
    single = _write(hub_config.HOME_DIR / ".gemini" / "antigravity-cli" / "brain" / "a.png")
    assert lm.resolve_local_image(str(single), [])[0] == single.resolve()

    multi = _write(
        hub_config.HOME_DIR / ".engine-accounts" / "agy" / "acct1"
        / ".gemini" / "antigravity-cli" / "brain" / "b.png"
    )
    assert lm.resolve_local_image(str(multi), [])[0] == multi.resolve()


def test_tmp_path_allowed(tmp_path):
    """APP_ROOT 之外的 /tmp 图片允许读取。"""
    pic = _write(tmp_path / "tmp.png")
    assert lm.resolve_local_image(str(pic), [])[0] == pic.resolve()


def test_non_image_extension_rejected(tmp_path):
    """非图片扩展名直接拒绝。"""
    txt = _write(tmp_path / "note.txt", b"hello")
    with pytest.raises(PermissionError):
        lm.resolve_local_image(str(txt), [])


def test_sensitive_home_file_rejected(tmp_path):
    """HOME_DIR 下的 oauth-token 等敏感文件拒绝访问。"""
    token = _write(hub_config.HOME_DIR / "oauth-token", b"token")
    with pytest.raises(PermissionError):
        lm.resolve_local_image(str(token), [])
    token_png = _write(hub_config.HOME_DIR / "oauth-token.png")
    with pytest.raises(PermissionError):
        lm.resolve_local_image(str(token_png), [])


def test_app_root_data_disguised_png_rejected(tmp_path):
    """APP_ROOT/data 下伪装成 png 的文件不属于允许子目录。"""
    evil = _write(hub_config.DATA_DIR / "evil.png")
    with pytest.raises(PermissionError):
        lm.resolve_local_image(str(evil), [])


def test_app_root_backups_real_image_allowed_but_non_image_or_sensitive_rejected(tmp_path):
    """备份目录中的合法图片放行，非图片、敏感名称与伪装图片仍被拦截。"""
    preview_dir = hub_config.APP_ROOT / "backups" / f"pytest-preview-{tmp_path.name}"
    preview_dir.mkdir(parents=True, exist_ok=False)
    try:
        shot = _write(preview_dir / "shot.png")
        source = _write(preview_dir / "source.py", b"print('not an image')")
        secret_shot = _write(preview_dir / "secret_shot.png")
        fake = _write(preview_dir / "fake.png", b"not a real image" * 8)

        assert lm.resolve_local_image(str(shot), []) == (shot.resolve(), "image/png")
        with pytest.raises(PermissionError):
            lm.resolve_local_image(str(source), [])
        with pytest.raises(PermissionError):
            lm.resolve_local_image(str(secret_shot), [])
        with pytest.raises(lm.LocalImageUnsupportedError):
            lm.resolve_local_image(str(fake), [])
    finally:
        shutil.rmtree(preview_dir)


def test_symlink_escape_rejected(tmp_path):
    """工作区内软链指向白名单外应被解析后拦截。"""
    ws = hub_config.WORKSPACES_ROOT / "demo-link"
    ws.mkdir(parents=True, exist_ok=True)
    outside = _write(hub_config.HOME_DIR / "hidden.png")
    link = ws / "leak.png"
    link.symlink_to(outside)
    with pytest.raises(PermissionError):
        lm.resolve_local_image(str(link), _ws(ws))


def test_symlink_to_sensitive_name_rejected(tmp_path):
    """普通文件名软链指向同白名单目录内敏感文件或目录仍须 403。"""
    ws = hub_config.WORKSPACES_ROOT / "demo-sensitive-link"
    ws.mkdir(parents=True, exist_ok=True)

    secret = _write(ws / "secret.png")
    alias = ws / "alias.png"
    alias.symlink_to(secret)
    with pytest.raises(PermissionError):
        lm.resolve_local_image(str(alias), _ws(ws))

    git_file = _write(ws / ".git" / "x.png")
    git_alias = ws / "gitlink.png"
    git_alias.symlink_to(git_file)
    with pytest.raises(PermissionError):
        lm.resolve_local_image(str(git_alias), _ws(ws))


def test_windows_drive_rejected(tmp_path):
    """Windows 盘符路径返回参数错误。"""
    with pytest.raises(ValueError, match="Windows"):
        lm.resolve_local_image(r"C:\Users\me\a.png", [])  # privacy-audit: ignore
    with pytest.raises(ValueError, match="Windows"):
        lm.resolve_local_image(r"/C:/Users/me/a.png", [])  # privacy-audit: ignore


def test_fake_png_magic_rejected(tmp_path):
    """扩展名为 png 但魔数不符应抛不支持异常。"""
    fake = _write(tmp_path / "fake.png", b"not a real image" * 8)
    with pytest.raises(lm.LocalImageUnsupportedError):
        lm.resolve_local_image(str(fake), [])


def test_oversized_image_rejected(tmp_path):
    """超过 20MiB 的图片应抛超大异常。"""
    big = tmp_path / "big.png"
    with big.open("wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\n")
        fh.write(b"\x00" * (lm.MAX_LOCAL_IMAGE_BYTES + 1))
    with pytest.raises(lm.LocalImageTooLargeError):
        lm.resolve_local_image(str(big), [])


def test_secret_name_rejected(tmp_path):
    """文件名含 secret 的图片拒绝访问。"""
    secret = _write(hub_config.WORKSPACES_ROOT / "demo-secret" / "secret.png")
    with pytest.raises(PermissionError):
        lm.resolve_local_image(str(secret), _ws(secret.parent))


def test_snapshot_then_resolve_after_delete(tmp_path):
    """快照固化后删除 /tmp 原图，仍能通过快照解析。"""
    pic = _write(tmp_path / "eph.png")
    cache = tmp_path / "cache"
    assert lm.snapshot_ephemeral_images(f"![x](file://{pic})", media_cache_dir=cache) == 1
    pic.unlink()
    resolved, mime = lm.resolve_local_image(str(pic), [], media_cache_dir=cache)
    assert resolved.parent == cache
    assert mime == "image/png"
    assert resolved.read_bytes() == PNG_BYTES


def test_endpoint_auth_and_svg_csp(tmp_path, monkeypatch):
    """未登录 401；登录后沙箱响应头正确，且快照可兜底已删除的 /tmp 原图。"""
    app, _db = _make_app(tmp_path, monkeypatch)
    svg = _write(tmp_path / "sandbox.svg", SVG_BYTES)
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000)) as client:
        # 未登录时业务接口返回 401
        assert client.get("/api/local-image", params={"path": str(svg)}).status_code == 401

        origin = {"Origin": "http://127.0.0.1"}
        login = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "TestPass1234"},
            headers=origin,
        )
        assert login.status_code == 200

        res = client.get("/api/local-image", params={"path": str(svg)})
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("image/svg+xml")
        assert res.headers["Content-Security-Policy"] == "sandbox; default-src 'none'"
        assert res.headers["X-Content-Type-Options"] == "nosniff"

        # /tmp 图片先快照，再删除原图，仍应 200 返回缓存副本
        eph = _write(tmp_path / "ephemeral.png")
        assert lm.snapshot_ephemeral_images(f"![x](file://{eph})") == 1
        eph.unlink()
        res2 = client.get("/api/local-image", params={"path": str(eph)})
        assert res2.status_code == 200
        assert res2.headers["content-type"].startswith("image/png")


@pytest.mark.parametrize(("width", "bucket"), [(480, 480), (960, 960), (1600, 1600)])
def test_thumb_buckets_shrink_and_cache(tmp_path, width, bucket):
    """大尺寸 PNG 按档位转码为 WebP：体积缩小、尺寸受限，首次 miss 二次 hit。"""
    pic = _make_png(tmp_path / "big.png")
    cache = tmp_path / "thumbs"
    src_size = pic.stat().st_size

    first_path, first_mime, first_headers = lm.maybe_make_thumbnail(
        pic, None, width, thumb_cache_dir=cache,
    )
    assert first_mime == "image/webp"
    assert first_headers["X-TailAI-Image-Mode"] == "thumb"
    assert first_headers["X-TailAI-Thumb-Cache"] == "miss"
    assert first_headers["X-TailAI-Thumb-Width"] == str(bucket)
    assert first_path.is_file() and first_path.suffix == ".webp"
    assert first_path.stat().st_size < src_size
    with Image.open(first_path) as im:
        assert max(im.size) <= bucket

    second_path, second_mime, second_headers = lm.maybe_make_thumbnail(
        pic, None, width, thumb_cache_dir=cache,
    )
    assert second_mime == "image/webp"
    assert second_headers["X-TailAI-Thumb-Cache"] == "hit"
    assert second_path == first_path


def test_thumb_width_normalization_and_custom(tmp_path):
    """任意宽度参数都归档到固定档位，避免枚举刷爆缓存。"""
    assert lm.normalize_thumb_width(None) is None
    assert lm.normalize_thumb_width(0) is None
    assert lm.normalize_thumb_width(-10) is None
    assert lm.normalize_thumb_width(1) == 480
    assert lm.normalize_thumb_width(480) == 480
    assert lm.normalize_thumb_width(500) == 960
    assert lm.normalize_thumb_width(960) == 960
    assert lm.normalize_thumb_width(961) == 1600
    assert lm.normalize_thumb_width(9999) == 1600

    pic = _make_png(tmp_path / "custom.png")
    cache = tmp_path / "thumbs-custom"
    _p1, mime1, headers1 = lm.maybe_make_thumbnail(pic, None, 500, thumb_cache_dir=cache)
    assert mime1 == "image/webp"
    assert headers1["X-TailAI-Thumb-Width"] == "960"
    _p2, mime2, headers2 = lm.maybe_make_thumbnail(pic, None, 9999, thumb_cache_dir=cache)
    assert mime2 == "image/webp"
    assert headers2["X-TailAI-Thumb-Width"] == "1600"


def test_svg_and_gif_keep_original(tmp_path):
    """SVG 与 GIF 转码收益低，带 w 时仍返回原图。"""
    cache = tmp_path / "thumbs-skip"
    svg = _write(tmp_path / "vector.svg", SVG_BYTES)
    svg_path, svg_mime, svg_headers = lm.maybe_make_thumbnail(
        svg, None, 480, thumb_cache_dir=cache,
    )
    assert svg_path == svg
    assert svg_mime == "image/svg+xml"
    assert svg_headers == {"X-TailAI-Image-Mode": "original"}

    gif = tmp_path / "anim.gif"
    Image.new("P", (320, 240)).save(gif, format="GIF")
    gif_path, gif_mime, gif_headers = lm.maybe_make_thumbnail(
        gif, None, 480, thumb_cache_dir=cache,
    )
    assert gif_path == gif
    assert gif_mime == "image/gif"
    assert gif_headers == {"X-TailAI-Image-Mode": "original"}


def test_no_width_keeps_lossless_original(tmp_path):
    """不传 w 时保持无损原图与 original 标记。"""
    pic = _make_png(tmp_path / "plain.png", 800, 600)
    path, mime, headers = lm.maybe_make_thumbnail(
        pic, None, None, thumb_cache_dir=tmp_path / "thumbs-none",
    )
    assert path == pic
    assert mime == "image/png"
    assert headers == {"X-TailAI-Image-Mode": "original"}


def test_thumb_endpoints_and_auth(tmp_path, monkeypatch):
    """三条图片接口带 w 均返回 WebP 与安全头，未登录仍是 401。"""
    app, db = _make_app(tmp_path, monkeypatch)
    ws = hub_config.WORKSPACES_ROOT / "thumb-endpoints"
    pic = _make_png(ws / "big.png")
    upload = _make_png(ws / ".tailai_uploads" / "up.png", 1000, 700)
    assert upload.is_file()
    thread = db.create_thread(title="thumb", workspace_dir=str(ws))

    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000)) as client:
        # 未登录时三条接口都应拒绝
        assert client.get(
            "/api/local-image", params={"path": str(pic), "w": 480},
        ).status_code == 401
        assert client.get(
            "/api/preview/raw", params={"workspace": str(ws), "path": "big.png", "w": 960},
        ).status_code == 401
        assert client.get(
            f"/api/threads/{thread['id']}/uploads/up.png", params={"w": 480},
        ).status_code == 401

        login = client.post(
            "/api/auth/login",
            json={"username": "admin", "password": "TestPass1234"},
            headers={"Origin": "http://127.0.0.1"},
        )
        assert login.status_code == 200

        res = client.get("/api/local-image", params={"path": str(pic), "w": 480})
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("image/webp")
        assert res.headers["X-TailAI-Image-Mode"] == "thumb"
        assert res.headers["X-TailAI-Thumb-Width"] == "480"
        assert res.headers["X-Content-Type-Options"] == "nosniff"
        assert res.headers["Content-Security-Policy"] == "sandbox; default-src 'none'"
        assert res.headers["Cache-Control"] == "private, max-age=86400"

        res = client.get(
            "/api/preview/raw",
            params={"workspace": str(ws), "path": "big.png", "w": 960},
        )
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("image/webp")
        assert res.headers["X-TailAI-Thumb-Width"] == "960"
        assert res.headers["X-Content-Type-Options"] == "nosniff"
        assert res.headers["Content-Security-Policy"] == "sandbox; default-src 'none'"
        assert res.headers["Cache-Control"] == "private, max-age=86400"

        res = client.get(f"/api/threads/{thread['id']}/uploads/up.png", params={"w": 480})
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("image/webp")
        assert res.headers["X-TailAI-Image-Mode"] == "thumb"
        assert res.headers["X-Content-Type-Options"] == "nosniff"
        assert res.headers["Content-Security-Policy"] == "sandbox; default-src 'none'"
        assert res.headers["Cache-Control"] == "private, max-age=86400"


def _make_cache_entry(cache: Path, name: str, size: int, mtime: float) -> Path:
    """在快照缓存目录内创建指定大小与修改时间的普通文件。"""
    item = _write(cache / name, b"x" * size)
    os.utime(item, (mtime, mtime))
    return item


def test_media_cache_trim_evicts_oldest_and_keeps_protected(tmp_path, monkeypatch):
    """超过上限时按 mtime 从旧到新淘汰，最旧被删，较新与本轮写入的保留。"""
    monkeypatch.setattr(lm, "MEDIA_CACHE_MAX_BYTES", 350)
    monkeypatch.setattr(lm, "MEDIA_CACHE_TRIM_TARGET", 250)
    cache = tmp_path / "media-cache"
    cache.mkdir()
    oldest = _make_cache_entry(cache, "oldest.png", 100, 1000)
    older = _make_cache_entry(cache, "older.png", 100, 2000)
    newer = _make_cache_entry(cache, "newer.png", 100, 3000)
    newest = _make_cache_entry(cache, "newest.png", 100, 4000)

    lm._trim_media_cache(cache, protect={newest.resolve()})

    # 总 400 字节：删到 200 字节才回落到目标以下，最旧两个被删
    assert not oldest.exists()
    assert not older.exists()
    assert newer.exists()
    assert newest.exists()


def test_media_cache_trim_keeps_all_under_limit(tmp_path, monkeypatch):
    """未超过上限时不做任何删除。"""
    monkeypatch.setattr(lm, "MEDIA_CACHE_MAX_BYTES", 1000)
    monkeypatch.setattr(lm, "MEDIA_CACHE_TRIM_TARGET", 500)
    cache = tmp_path / "media-cache"
    cache.mkdir()
    first = _make_cache_entry(cache, "first.png", 100, 1000)
    second = _make_cache_entry(cache, "second.png", 100, 2000)

    lm._trim_media_cache(cache)

    assert first.exists()
    assert second.exists()


def test_media_cache_trim_skips_snap_temp_files(tmp_path, monkeypatch):
    """.snap- 开头的原子写入临时文件不参与统计，也不会被误删。"""
    monkeypatch.setattr(lm, "MEDIA_CACHE_MAX_BYTES", 150)
    monkeypatch.setattr(lm, "MEDIA_CACHE_TRIM_TARGET", 100)
    cache = tmp_path / "media-cache"
    cache.mkdir()
    oldest = _make_cache_entry(cache, "oldest.png", 100, 1000)
    newest = _make_cache_entry(cache, "newest.png", 100, 2000)
    temp = _make_cache_entry(cache, ".snap-tmpfile", 500, 500)

    lm._trim_media_cache(cache)

    # 仅统计两个正式快照（共 200 字节），删掉最旧一个后即达标
    assert not oldest.exists()
    assert newest.exists()
    assert temp.exists()


def test_snapshot_triggers_media_cache_trim(tmp_path, monkeypatch):
    """端到端：快照写入后自动清理旧缓存，且本轮刚写入的快照被保留。"""
    monkeypatch.setattr(lm, "MEDIA_CACHE_MAX_BYTES", 250)
    monkeypatch.setattr(lm, "MEDIA_CACHE_TRIM_TARGET", 200)
    monkeypatch.setattr(lm, "_MEDIA_NEXT_TRIM_AT", {})
    cache = tmp_path / "media-cache"
    cache.mkdir()
    stale = _make_cache_entry(cache, "stale.png", 100, 1000)
    keep = _make_cache_entry(cache, "keep.png", 100, 2000)
    pic = _write(tmp_path / "eph-trim.png")

    count = lm.snapshot_ephemeral_images(f"![x](file://{pic})", media_cache_dir=cache)

    assert count == 1
    snapshot = lm._snapshot_path(cache, pic.resolve(), ".png")
    # 写入后总量 100 + 100 + 72 > 250，最旧的被清理，本轮快照与较新的保留
    assert not stale.exists()
    assert keep.exists()
    assert snapshot.exists()


def test_snapshot_trim_failure_keeps_count(tmp_path, monkeypatch):
    """清理过程抛异常时被兜底，不影响快照返回数量。"""
    monkeypatch.setattr(lm, "_MEDIA_NEXT_TRIM_AT", {})

    def _boom(cache_dir, *, protect=None):
        raise RuntimeError("trim boom")

    monkeypatch.setattr(lm, "_trim_media_cache", _boom)
    cache = tmp_path / "media-cache"
    pic = _write(tmp_path / "eph-boom.png")

    assert lm.snapshot_ephemeral_images(f"![x](file://{pic})", media_cache_dir=cache) == 1
    assert lm._snapshot_path(cache, pic.resolve(), ".png").exists()


@pytest.mark.parametrize("subdir", ["tests", "docs", "artifacts", "screenshots"])
def test_app_root_additional_artifact_dirs_allowed(tmp_path, subdir):
    """APP_ROOT 新增的四个显式产物目录允许合法图片。"""
    root = hub_config.APP_ROOT / subdir / f"pytest-local-image-{tmp_path.name}"
    try:
        pic = _write(root / "nested" / "shot.png")
        assert lm.resolve_local_image(str(pic), []) == (pic.resolve(), "image/png")
    finally:
        shutil.rmtree(root, ignore_errors=True)


@pytest.mark.parametrize("relative", [
    ".engine-accounts/codex/acct1/.codex/visualizations/shot.png",
    ".codex-custom_foo/visualizations/shot.png",
    ".engine-accounts/claude/acct1/artifacts/shot.png",
    ".engine-accounts/agy/acct1/screenshots/shot.png",
])
def test_home_multiple_engine_artifact_dirs_allowed(tmp_path, relative):
    """多引擎账号与自定义引擎的固定产物子目录允许合法图片。"""
    parts = Path(relative).parts
    acct_dir: Path | None = None
    cust_dir: Path | None = None
    if parts[0] == ".engine-accounts":
        # 只替换账号层级，真实引擎父目录必须原样保留
        acct_dir = hub_config.HOME_DIR / ".engine-accounts" / parts[1] / f"pytest-acct-{tmp_path.name}"
        target = acct_dir / Path(*parts[3:])
    else:
        cust_dir = hub_config.HOME_DIR / f".codex-custom_pytest_{tmp_path.name}"
        target = cust_dir / Path(*parts[1:])
    try:
        pic = _write(target)
        assert lm.resolve_local_image(str(pic), []) == (pic.resolve(), "image/png")
    finally:
        # 仅清理本次创建的账号或自定义目录，绝不删除引擎生产父目录
        if acct_dir is not None:
            shutil.rmtree(acct_dir, ignore_errors=True)
        if cust_dir is not None:
            shutil.rmtree(cust_dir, ignore_errors=True)


def test_home_hidden_and_data_evil_still_rejected(tmp_path):
    """新增产物白名单不得放开 HOME 根目录或 DATA 其余路径。"""
    hidden_root = hub_config.HOME_DIR / f"pytest-hidden-{tmp_path.name}"
    hidden = _write(hidden_root / "hidden.png")
    data_root = hub_config.DATA_DIR / f"pytest-evil-{tmp_path.name}"
    try:
        evil = _write(data_root / "evil.png")
        with pytest.raises(PermissionError):
            lm.resolve_local_image(str(hidden), [])
        with pytest.raises(PermissionError):
            lm.resolve_local_image(str(evil), [])
    finally:
        shutil.rmtree(hidden_root, ignore_errors=True)
        shutil.rmtree(data_root, ignore_errors=True)


def test_iter_referenced_paths_filters_and_normalizes():
    """候选路径去重，剔除行号、远程协议和接口地址并去掉查询与片段。"""
    pic = "/tmp/a b.png"
    content = (
        f"![图](<{pic}>)"
        f"[图](/tmp/a%20b.png?download=1#预览)"
        "[代码](https://example.com/a.png#L12)"
        "![远程](https://example.com/a.png)"
        "![接口](/api/a.png)"
        "![静态](/static/a.png)"
        "[数据](data:image/png;base64,AAAA)"
        "[会话](conversation://a.png)"
        "[邮件](mailto:a@example.com)"
        "[脚本](javascript:a.png)"
        "[脚本二](vbscript:a.png)"
    )
    assert lm._iter_referenced_paths(content) == [pic]


def test_snapshot_same_size_hit_refreshes_without_copy(tmp_path, monkeypatch):
    """同尺寸快照命中只刷新时间并计数，不重复复制大文件。"""
    pic = _write(tmp_path / "repeat.png")
    cache = tmp_path / "cache"
    content = f"![图]({pic}) [重复]({pic})"
    assert lm.snapshot_ephemeral_images(content, media_cache_dir=cache) == 1
    snapshot = lm._snapshot_path(cache, pic.resolve(), ".png")
    os.utime(snapshot, (1000, 1000))

    def _no_copy(*args, **kwargs):
        raise AssertionError("同尺寸命中不应复制")

    monkeypatch.setattr(lm, "_atomic_copy", _no_copy)
    assert lm.snapshot_ephemeral_images(content, media_cache_dir=cache) == 1
    assert snapshot.stat().st_mtime > 1000


def test_snapshot_relative_path_uses_thread_workspace(tmp_path):
    """兼容旧调用：仅传线程工作区时，相对图片路径也可固化。"""
    pic = _write(tmp_path / "screenshots" / "relative.png")
    cache = tmp_path / "cache"
    assert lm.snapshot_ephemeral_images(
        "![图](screenshots/relative.png)", thread_workspace=str(tmp_path), media_cache_dir=cache,
    ) == 1
    pic.unlink()
    assert lm.resolve_local_image(
        str(tmp_path / "screenshots" / "relative.png"), [], media_cache_dir=cache,
    )[0] == lm._snapshot_path(cache, (tmp_path / "screenshots" / "relative.png").resolve(), ".png")


def test_non_tmp_backup_snapshot_survives_endpoint(tmp_path, monkeypatch):
    """备份验证目录图片固化并删除后，直接解析与图片接口均从快照返回。"""
    root = hub_config.APP_ROOT / "backups" / f"pytest-local-image-{tmp_path.name}"
    cache = lm._resolve_root(hub_config.DATA_DIR / "media-cache")
    try:
        pic = _write(root / "nested" / "shot.png")
        assert lm.snapshot_ephemeral_images(f"![图]({pic})") == 1
        pic.unlink()
        snapshot = lm._snapshot_path(cache, pic.resolve(), ".png")
        resolved, mime = lm.resolve_local_image(str(pic), [])
        assert resolved == snapshot
        assert mime == "image/png"

        app, _db = _make_app(tmp_path, monkeypatch)
        with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000)) as client:
            login = client.post(
                "/api/auth/login",
                json={"username": "admin", "password": "TestPass1234"},
                headers={"Origin": "http://127.0.0.1"},
            )
            assert login.status_code == 200
            res = client.get("/api/local-image", params={"path": str(pic)})
            assert res.status_code == 200
            assert res.headers["content-type"].startswith("image/png")
            assert res.content == PNG_BYTES
    finally:
        shutil.rmtree(root, ignore_errors=True)
        snapshot = lm._snapshot_path(cache, (root / "nested" / "shot.png").resolve(), ".png")
        snapshot.unlink(missing_ok=True)


def test_unauthorized_missing_path_stays_403(tmp_path):
    """未授权路径即使不存在也先抛权限错误，不能借快照逻辑绕过白名单。"""
    root = hub_config.APP_ROOT / f"pytest-denied-{tmp_path.name}"
    missing = root / "nested" / "missing.png"
    try:
        with pytest.raises(PermissionError):
            lm.resolve_local_image(str(missing), [])
        assert lm.snapshot_ephemeral_images(f"![图]({missing})") == 0
        assert not lm._snapshot_path(
            lm._resolve_root(hub_config.DATA_DIR / "media-cache"), missing.resolve(), ".png",
        ).exists()
    finally:
        shutil.rmtree(root, ignore_errors=True)
