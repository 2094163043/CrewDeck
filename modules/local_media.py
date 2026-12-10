"""云端对话本地图片只读安全代理与易失图片快照固化。

本模块只做两件事：
1) 把对话里出现的本机图片路径安全解析为服务端可读文件（严格白名单 + 魔数校验）；
2) 在回复落库前，把白名单内的易失图片复制到持久缓存，避免清理后图片失效。

所有校验失败都抛出具名异常，路由层据此映射为 400/403/404/413/415。
"""

from __future__ import annotations

import hashlib
import io
import logging
import os
import re
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import unquote

# 缩略图引擎依赖 Pillow；缺失或缺少 WebP 支持时自动降级为原图
try:
    from PIL import Image, ImageOps, features as pil_features

    _PIL_AVAILABLE = bool(pil_features.check("webp"))
except Exception:  # noqa: BLE001 - 环境缺少 Pillow 时安全降级
    Image = None  # type: ignore[assignment]
    ImageOps = None  # type: ignore[assignment]
    _PIL_AVAILABLE = False

from . import config as hub_config

LOGGER = logging.getLogger(__name__)

# 允许代理的图片扩展名与对应 MIME
IMAGE_EXT_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".avif": "image/avif",
}

# 单张本地图片上限 20MiB；快照上限 15MiB（避免把超大文件复制进数据盘）
MAX_LOCAL_IMAGE_BYTES = 20 * 1024 * 1024
MAX_SNAPSHOT_BYTES = 15 * 1024 * 1024

# 快照缓存总量上限与回收目标（按修改时间从旧到新淘汰）
MEDIA_CACHE_MAX_BYTES = 512 * 1024 * 1024
MEDIA_CACHE_TRIM_TARGET = 384 * 1024 * 1024
# 快照缓存回收的时间闸门：按缓存目录分别节流，避免每次快照都全目录扫描
_MEDIA_TRIM_INTERVAL = 60.0
_MEDIA_NEXT_TRIM_AT: dict[str, float] = {}
_MEDIA_TRIM_GUARD = threading.Lock()

# WebP 缩略图：固定三档宽度，避免任意参数枚举刷爆磁盘缓存
THUMB_WIDTH_BUCKETS = (480, 960, 1600)
THUMB_QUALITY_BY_WIDTH = {480: 76, 960: 80, 1600: 84}
# 缩略图缓存总量上限与回收目标（按修改时间从旧到新淘汰）
THUMB_CACHE_MAX_BYTES = 200 * 1024 * 1024
THUMB_CACHE_TRIM_TARGET = 150 * 1024 * 1024
# 这些格式转码收益低或会丢失语义，直接返回原图
_THUMB_SKIP_MIMES = frozenset({"image/svg+xml", "image/gif", "image/x-icon"})
# 小图且尺寸已不超过目标档位时，直接返回原图，省掉一次转码
_THUMB_MIN_SOURCE_BYTES = 32 * 1024

# 同图并发转码锁：按 cache_key 分桶，防止重复计算
_THUMB_LOCKS: dict[str, threading.Lock] = {}
_THUMB_LOCKS_GUARD = threading.Lock()
# 缓存回收的时间闸门，避免每次未命中都全目录扫描
_THUMB_TRIM_INTERVAL = 60.0
_THUMB_NEXT_TRIM = 0.0
_THUMB_TRIM_GUARD = threading.Lock()

# 路径任意分段命中的敏感目录
_FORBIDDEN_SEGMENTS = {
    ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".git", "client-signing",
}

# 文件名中必须拦截的敏感片段
_FORBIDDEN_NAME_PARTS = (
    "secret", "oauth-token", "credentials.json", "auth.json",
    "id_rsa", "id_ed25519", ".pem", ".key", ".p12",
)

# 绝对路径首段黑名单
_FORBIDDEN_ROOTS = (
    Path("/etc"), Path("/proc"), Path("/sys"), Path("/dev"),
    Path("/boot"), Path("/root"), Path("/var/lib"),
)

# Windows 盘符与 UNC 前缀
_WIN_DRIVE_RE = re.compile(r"^(?:/[A-Za-z]:[\\/]|[A-Za-z]:[\\/])")
_UNC_RE = re.compile(r"^\\\\")
_CONTROL_RE = re.compile(r"[\x00-\x1f]")

# 匹配 ![...](...) 与 [...](...) 中的链接目标
_MD_IMAGE_RE = re.compile(r"!\[[^\]]*\]\((<[^>\r\n]+>|[^)\s]+)")
_MD_LINK_RE = re.compile(r"\[[^\]]*\]\((<[^>\r\n]+>|[^)\s]+)")
# 代码行链接带有 #L 行号，不应被误认为普通图片引用
_CODE_LINE_RE = re.compile(r"#L\d+", re.IGNORECASE)
# 对话中常见的非本地协议与接口前缀
_REMOTE_URI_PREFIXES = (
    "http://", "https://", "conversation://", "mailto:",
    "javascript:", "data:", "vbscript:", "/api/", "/static/",
)
# 未显式传入工作区时，允许作为相对图片路径基站的易失目录
_SNAPSHOT_BASE_ROOTS = (
    hub_config.WORKSPACES_ROOT,
    hub_config.APP_ROOT,
    Path(tempfile.gettempdir()).resolve(),
)


def _extra_media_roots() -> list[Path]:
    """按系统路径分隔符解析可选额外媒体目录。"""
    roots: list[Path] = []
    for raw in os.environ.get('HUB_MEDIA_EXTRA_ROOTS', '').split(os.pathsep):
        raw = raw.strip()
        if not raw:
            continue
        try:
            root = _resolve_root(raw)
        except (OSError, RuntimeError):
            continue
        if root not in roots:
            roots.append(root)
    return roots


def _media_base_roots() -> tuple[Path, ...]:
    """返回快照与外部路径校验共用的基础目录。"""
    return (*_SNAPSHOT_BASE_ROOTS, *_extra_media_roots())

_READ_CHUNK = 4096


class LocalImageUnsupportedError(ValueError):
    """图片内容与扩展名不符（路由层映射 415）。"""


class LocalImageTooLargeError(ValueError):
    """图片超出允许大小（路由层映射 413）。"""


def _is_under(path: Path, root: Path) -> bool:
    """判断 path 是否等于 root 或位于其下，全程按已解析路径比较。"""
    try:
        return path == root or path.is_relative_to(root)
    except (OSError, ValueError):
        return False


def _resolve_root(path: str | Path) -> Path:
    """统一按绝对路径解析，容忍不存在与软链。"""
    return Path(path).expanduser().resolve()


def _workspace_paths(allowed_workspaces: list[dict]) -> list[Path]:
    """提取白名单工作区路径（去重后保序）。"""
    out: list[Path] = []
    for item in allowed_workspaces or []:
        if isinstance(item, dict):
            raw = item.get("path")
        else:
            raw = item
        if not raw:
            continue
        resolved = _resolve_root(str(raw))
        if resolved not in out:
            out.append(resolved)
    return out


def _snapshot_path(cache_dir: Path, abs_path: Path, suffix: str) -> Path:
    """按绝对路径哈希生成稳定的快照文件名。"""
    digest = hashlib.sha256(str(abs_path).encode("utf-8")).hexdigest()[:24]
    return cache_dir / f"{digest}{suffix.lower()}"


def verify_image_magic(path: Path, suffix: str) -> bool:
    """读取文件头校验真实图片类型，防止伪造扩展名。"""
    try:
        with path.open("rb") as fh:
            head = fh.read(_READ_CHUNK)
    except OSError:
        return False
    suffix = (suffix or "").lower()
    if suffix == ".png":
        return head.startswith(b"\x89PNG\r\n\x1a\n")
    if suffix in (".jpg", ".jpeg"):
        return head.startswith(b"\xff\xd8\xff")
    if suffix == ".gif":
        return head.startswith(b"GIF87a") or head.startswith(b"GIF89a")
    if suffix == ".webp":
        return len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP"
    if suffix == ".bmp":
        return head.startswith(b"BM")
    if suffix == ".ico":
        return head.startswith(b"\x00\x00\x01\x00") or head.startswith(b"\x00\x00\x02\x00")
    if suffix == ".avif":
        # ISO BMFF: 第 4-8 字节为 ftyp，紧随其后的 brand 需为 avif/avis/mif1
        if len(head) < 12 or head[4:8] != b"ftyp":
            return False
        return head[8:12] in (b"avif", b"avis", b"mif1")
    if suffix == ".svg":
        try:
            text = head.decode("utf-8", errors="ignore")
        except (UnicodeDecodeError, LookupError):
            return False
        text = text.lstrip("\ufeff").strip().lower()
        return (text.startswith("<svg") or text.startswith("<?xml")) and "<svg" in text
    return False


def _check_name_safety(raw: str) -> None:
    """路径分段与文件名黑名单校验。"""
    parts = [seg.lower() for seg in Path(raw).parts if seg not in ("", os.sep)]
    for seg in parts:
        if seg in _FORBIDDEN_SEGMENTS:
            raise PermissionError("路径包含禁止访问的敏感目录")
    name = Path(raw).name.lower()
    if name.startswith(".env"):
        raise PermissionError("禁止读取环境变量文件")
    for token in _FORBIDDEN_NAME_PARTS:
        if token in name:
            raise PermissionError("文件名命中敏感信息规则")


def _check_forbidden_roots(target: Path) -> None:
    """拒绝系统关键目录，避免被路径穿越命中。"""
    for root in _FORBIDDEN_ROOTS:
        if _is_under(target, root):
            raise PermissionError(f"禁止访问系统目录：{root}")


def _app_root_allowed(
    target: Path,
    *,
    workspace_paths: list[Path],
    cache_dir: Path,
) -> bool:
    """校验 APP_ROOT 内部路径是否命中允许子目录。"""
    app_root = _resolve_root(hub_config.APP_ROOT)
    home_dir = _resolve_root(hub_config.HOME_DIR)
    static_dir = _resolve_root(hub_config.STATIC_DIR)
    workspaces_root = _resolve_root(hub_config.WORKSPACES_ROOT)

    allowed_dirs = [
        workspaces_root, static_dir, cache_dir, app_root / "backups", *workspace_paths,
        app_root / "tests", app_root / "docs", app_root / "artifacts",
        app_root / "screenshots",
    ]
    allowed_dirs.extend([
        home_dir / ".gemini" / "antigravity-cli" / "brain",
        home_dir / ".codex" / "visualizations",
        *_extra_media_roots(),
    ])
    if any(_is_under(target, d) for d in allowed_dirs):
        return True

    # CODEX 多账号：HOME/.engine-accounts/codex/<单级账号>/.codex/visualizations
    codex_root = home_dir / ".engine-accounts" / "codex"
    if _is_under(target, codex_root) and target != codex_root:
        rel = target.relative_to(codex_root)
        if len(rel.parts) >= 4 and rel.parts[1:3] == (".codex", "visualizations"):
            return True

    # 自定义 CODEX 引擎：HOME/.codex-custom_<单级目录>/visualizations
    if _is_under(target, home_dir) and target != home_dir:
        rel = target.relative_to(home_dir)
        if (len(rel.parts) >= 3 and rel.parts[0].startswith(".codex-custom_")
                and rel.parts[1] == "visualizations"):
            return True

        # 多引擎账号产物：HOME/.engine-accounts/<单级引擎>/<单级账号>/<显式产物目录>
        engine_root = home_dir / ".engine-accounts"
        if _is_under(target, engine_root) and target != engine_root:
            rel = target.relative_to(engine_root)
            if len(rel.parts) >= 4 and rel.parts[2] in ("artifacts", "screenshots"):
                return True

    # AGY 多账号：HOME/.engine-accounts/agy/<单级账号>/.gemini/antigravity-cli/brain
    agy_root = home_dir / ".engine-accounts" / "agy"
    if _is_under(target, agy_root) and target != agy_root:
        rel = target.relative_to(agy_root)
        if len(rel.parts) >= 5 and rel.parts[1:4] == (".gemini", "antigravity-cli", "brain"):
            return True

    # 显式落在 APP_ROOT 下但不在任何允许子目录，一律拒绝（含 HOME/DATA 其余位置）
    return False


def _outside_allowed(target: Path, *, workspace_paths: list[Path]) -> bool:
    """校验 APP_ROOT 外部路径：仅允许工作区、应用目录、临时目录与显式扩展目录。"""
    allowed_dirs = [*workspace_paths, *_media_base_roots()]
    return any(_is_under(target, _resolve_root(d)) for d in allowed_dirs)


def _validate_file(target: Path, *, max_bytes: int) -> None:
    """文件存在性、大小与魔数校验。"""
    if not target.exists():
        raise FileNotFoundError(f"图片不存在：{target}")
    if not target.is_file():
        raise FileNotFoundError(f"不是普通文件：{target}")
    size = target.stat().st_size
    if size <= 0 or size > max_bytes:
        raise LocalImageTooLargeError(f"图片大小超出限制（上限 {max_bytes} 字节）")
    if not verify_image_magic(target, target.suffix):
        raise LocalImageUnsupportedError("图片内容与扩展名不符或暂不支持该格式")


def resolve_local_image(
    raw_path: str,
    allowed_workspaces: list[dict],
    thread_workspace: str | None = None,
    media_cache_dir: Path | None = None,
) -> tuple[Path, str]:
    """解析并校验本地图片，返回 (真实路径, MIME)。

    raw_path 支持纯路径、file:// URI、带 <> 包裹以及 #fragment 的写法。
    """
    raw = (raw_path or "").strip().strip("<>").strip()
    if raw.lower().startswith("file://"):
        raw = unquote(raw[len("file://"):])
    raw = raw.split("#", 1)[0]
    if not raw:
        raise ValueError("缺少图片路径")
    if _CONTROL_RE.search(raw):
        raise ValueError("路径包含非法控制字符")
    if _WIN_DRIVE_RE.match(raw) or _UNC_RE.match(raw):
        raise ValueError("本机 Windows 路径未同步至服务端")

    suffix = Path(raw).suffix.lower()
    if suffix not in IMAGE_EXT_MIME:
        raise PermissionError("仅允许读取图片文件")

    _check_name_safety(raw)

    workspace_paths = _workspace_paths(allowed_workspaces)
    cache_dir = (
        Path(media_cache_dir).expanduser().resolve()
        if media_cache_dir is not None
        else _resolve_root(hub_config.DATA_DIR / "media-cache")
    )

    target: Path
    if Path(raw).is_absolute():
        target = Path(raw).resolve()
    else:
        if any(seg == ".." for seg in Path(raw).parts):
            raise PermissionError("相对路径不允许包含上级目录")
        base: Path | None = None
        if thread_workspace:
            candidate = _resolve_root(thread_workspace)
            if any(_is_under(candidate, ws) for ws in workspace_paths):
                base = candidate
        if base is None and workspace_paths:
            base = workspace_paths[0]
        if base is None:
            base = _resolve_root(hub_config.WORKSPACES_ROOT)
        target = (base / raw).resolve()

    # 软链可能改变扩展名，或让普通文件名指向敏感文件/目录，解析后必须再次核对
    _check_name_safety(str(target))
    if target.suffix.lower() not in IMAGE_EXT_MIME:
        raise PermissionError("仅允许读取图片文件")

    _check_forbidden_roots(target)

    app_root = _resolve_root(hub_config.APP_ROOT)
    if _is_under(target, app_root):
        if not _app_root_allowed(target, workspace_paths=workspace_paths, cache_dir=cache_dir):
            raise PermissionError(f"不允许访问该路径：{target}")
    else:
        if not _outside_allowed(target, workspace_paths=workspace_paths):
            raise PermissionError(f"不允许访问该路径：{target}")

    # 白名单内的原图被清理后，统一回退读取按原路径键定的快照
    if not target.exists():
        snapshot = _snapshot_path(cache_dir, target, target.suffix.lower())
        if snapshot.is_file():
            target = snapshot
        else:
            raise FileNotFoundError(f"图片不存在：{target}")

    _validate_file(target, max_bytes=MAX_LOCAL_IMAGE_BYTES)
    return target, IMAGE_EXT_MIME[target.suffix.lower()]


def _iter_referenced_paths(content: str) -> list[str]:
    """从 Markdown 图片/链接提取本地图片候选路径，去重并剔除行号链接。"""
    found: list[str] = []
    for pattern in (_MD_IMAGE_RE, _MD_LINK_RE):
        for match in pattern.finditer(content or ""):
            raw = match.group(1).strip().strip("<>")
            # 代码审查链接不是图片展示引用，保留其行号语义但不生成快照
            if _CODE_LINE_RE.search(raw):
                continue
            url = unquote(raw)
            if url.lower().startswith(_REMOTE_URI_PREFIXES):
                continue
            # 查询参数与片段不属于本机路径；file:// 前缀交由解析层统一处理
            url = url.split("?", 1)[0].split("#", 1)[0]
            if Path(url).suffix.lower() not in IMAGE_EXT_MIME:
                continue
            if url not in found:
                found.append(url)
    return found


def _atomic_copy(src: Path, dst: Path, data: bytes) -> None:
    """在缓存目录内原子写入快照文件。"""
    dst.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".snap-", dir=str(dst.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(tmp_name, dst)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _trim_media_cache(cache_dir: Path, *, protect: set[Path] | None = None) -> None:
    """快照缓存总量超限时按修改时间从旧到新删除，直到回落到目标以下。

    protect 中的已解析路径（本轮刚写入的快照）一律保留；任何 OSError 都只记
    日志并继续，绝不向上抛出阻断主流程。
    """
    protected = set(protect or set())
    try:
        entries: list[tuple[float, int, Path]] = []
        total = 0
        for item in cache_dir.iterdir():
            try:
                if not item.is_file():
                    continue
                # 跳过原子写入过程中的临时文件，避免误删正在落盘的数据
                if item.name.startswith(".snap-"):
                    continue
                info = item.stat()
            except OSError:
                LOGGER.warning("快照缓存条目扫描失败：%s", item, exc_info=True)
                continue
            total += info.st_size
            entries.append((info.st_mtime, info.st_size, item))
        if total <= MEDIA_CACHE_MAX_BYTES:
            return
        entries.sort(key=lambda entry: entry[0])
        for _mtime, size, item in entries:
            if total <= MEDIA_CACHE_TRIM_TARGET:
                break
            try:
                if item.resolve() in protected:
                    continue
                item.unlink()
                total -= size
            except OSError:
                LOGGER.warning("快照缓存文件清理失败：%s", item, exc_info=True)
                continue
    except OSError:
        LOGGER.warning("快照缓存清理失败", exc_info=True)


def _maybe_trim_media_cache(cache_dir: Path, *, protect: set[Path] | None = None) -> None:
    """按缓存目录维度做时间闸门节流，低频触发快照缓存回收。"""
    key = str(cache_dir.resolve())
    now = time.monotonic()
    with _MEDIA_TRIM_GUARD:
        if now < _MEDIA_NEXT_TRIM_AT.get(key, 0.0):
            return
        _MEDIA_NEXT_TRIM_AT[key] = now + _MEDIA_TRIM_INTERVAL
    _trim_media_cache(cache_dir, protect=protect)


def snapshot_ephemeral_images(
    content: str,
    *,
    allowed_workspaces: list[dict] | None = None,
    thread_workspace: str | None = None,
    media_cache_dir: Path | None = None,
) -> int:
    """把回复引用的白名单图片固化到持久缓存，返回成功快照数量。

    未显式指定工作区时，允许从已知易录目录下的线程工作区解析相对路径。
    任何异常都在内部吞掉并记日志，绝不影响回复落库。
    """
    count = 0
    # 记录本轮成功写入或命中的快照目标（已解析路径），清理时优先保留
    written: set[Path] = set()
    try:
        workspace_paths = _workspace_paths(allowed_workspaces or [])
        cache_dir = (
            Path(media_cache_dir).expanduser().resolve()
            if media_cache_dir is not None
            else _resolve_root(hub_config.DATA_DIR / "media-cache")
        )
        # 相对路径基站优先匹配显式工作区，其次才使用线程工作区的隐式回退
        thread_base = _resolve_root(thread_workspace) if thread_workspace else None
        relative_base: Path | None = None
        if workspace_paths:
            if thread_base and any(_is_under(thread_base, ws) for ws in workspace_paths):
                relative_base = thread_base
            else:
                relative_base = workspace_paths[0]
        elif thread_base and any(
            _is_under(thread_base, _resolve_root(root))
            for root in _media_base_roots()
        ):
            relative_base = thread_base
        for raw in _iter_referenced_paths(content):
            try:
                candidate = raw
                if candidate.lower().startswith("file://"):
                    candidate = unquote(candidate[len("file://"):])
                if not candidate or _CONTROL_RE.search(candidate):
                    continue
                if _WIN_DRIVE_RE.match(candidate) or _UNC_RE.match(candidate):
                    continue
                # 与代理解析一致：原始路径和软链真实路径均须通过名称与后缀安全校验
                _check_name_safety(candidate)
                if Path(candidate).is_absolute():
                    target = Path(candidate).resolve()
                else:
                    if any(seg == ".." for seg in Path(candidate).parts):
                        continue
                    base = relative_base
                    if base is None:
                        continue
                    target = (base / candidate).resolve()
                _check_name_safety(str(target))
                suffix = target.suffix.lower()
                if suffix not in IMAGE_EXT_MIME:
                    continue
                _check_forbidden_roots(target)
                app_root = _resolve_root(hub_config.APP_ROOT)
                if _is_under(target, app_root):
                    if not _app_root_allowed(target, workspace_paths=workspace_paths, cache_dir=cache_dir):
                        continue
                elif not _outside_allowed(target, workspace_paths=workspace_paths):
                    continue
                # 已有持久缓存或静态资源无需重复复制
                if _is_under(target, cache_dir) or _is_under(target, _resolve_root(hub_config.STATIC_DIR)):
                    continue
                if not target.is_file():
                    continue
                size = target.stat().st_size
                if size <= 0 or size > MAX_SNAPSHOT_BYTES:
                    continue
                if not verify_image_magic(target, suffix):
                    continue
                snapshot = _snapshot_path(cache_dir, target, suffix)
                if snapshot.is_file() and snapshot.stat().st_size == size:
                    # 同尺寸命中只刷新时间，避免重复读写大图片
                    os.utime(snapshot, None)
                else:
                    data = target.read_bytes()
                    _atomic_copy(target, snapshot, data)
                written.add(snapshot.resolve())
                count += 1
            except Exception:  # noqa: BLE001 - 单张失败不影响其余图片
                LOGGER.warning("本地图片快照失败：%s", raw, exc_info=True)
        # 本轮有成功固化才触发清理，并把本轮快照排除在淘汰范围外
        if count > 0:
            _maybe_trim_media_cache(cache_dir, protect=written)
    except Exception:  # noqa: BLE001 - 绝不阻断回复落库
        LOGGER.warning("本地图片快照流程异常", exc_info=True)
    return count


def normalize_thumb_width(raw_w: int | None) -> int | None:
    """把任意宽度参数归档到固定档位，None 表示不启用缩略图。"""
    if raw_w is None:
        return None
    try:
        width = int(raw_w)
    except (TypeError, ValueError):
        return None
    if width <= 0:
        return None
    if width <= 480:
        return 480
    if width <= 960:
        return 960
    # 单档上限 1600，防止任意参数枚举刷爆磁盘缓存
    return 1600


def _thumb_lock(cache_key: str) -> threading.Lock:
    """获取按缓存键分桶的转码锁，避免同图并发重复转码。"""
    with _THUMB_LOCKS_GUARD:
        lock = _THUMB_LOCKS.get(cache_key)
        if lock is None:
            lock = threading.Lock()
            _THUMB_LOCKS[cache_key] = lock
        return lock


def _trim_thumb_cache(cache_dir: Path) -> None:
    """缓存总量超限时按修改时间从旧到新删除，直到回落到目标以下。"""
    try:
        entries: list[tuple[float, int, Path]] = []
        total = 0
        for item in cache_dir.iterdir():
            try:
                if not item.is_file():
                    continue
                info = item.stat()
            except OSError:
                # 并发删除导致的状态变化直接跳过
                continue
            total += info.st_size
            entries.append((info.st_mtime, info.st_size, item))
        if total <= THUMB_CACHE_MAX_BYTES:
            return
        entries.sort(key=lambda entry: entry[0])
        for _mtime, size, item in entries:
            if total <= THUMB_CACHE_TRIM_TARGET:
                break
            try:
                item.unlink()
                total -= size
            except OSError:
                # 并发删除或文件被占用时忽略，下一轮再处理
                continue
    except OSError:
        LOGGER.warning("缩略图缓存清理失败", exc_info=True)


def _maybe_trim_thumb_cache(cache_dir: Path) -> None:
    """按时间闸门低频触发缓存回收，避免拖慢每一次转码。"""
    global _THUMB_NEXT_TRIM
    now = time.monotonic()
    with _THUMB_TRIM_GUARD:
        if now < _THUMB_NEXT_TRIM:
            return
        _THUMB_NEXT_TRIM = now + _THUMB_TRIM_INTERVAL
    _trim_thumb_cache(cache_dir)


def _atomic_write_thumb(dst: Path, data: bytes) -> None:
    """在缓存目录内原子写入 WebP 缩略图。"""
    fd, tmp_name = tempfile.mkstemp(prefix=".thumb-", dir=str(dst.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(tmp_name, dst)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def maybe_make_thumbnail(
    target: Path,
    media_type: str | None,
    width: int | None,
    *,
    thumb_cache_dir: Path | None = None,
) -> tuple[Path, str, dict[str, str]]:
    """按需生成 WebP 缩略图并落盘缓存，任何异常都安全回退原图。

    返回 (待返回路径, MIME, 附加响应头)；X-TailAI-Image-Mode 标识是否走了缩略图。
    """
    resolved_type = (media_type or "").strip().lower()
    if not resolved_type:
        resolved_type = IMAGE_EXT_MIME.get(target.suffix.lower(), "")
    original_headers = {"X-TailAI-Image-Mode": "original"}
    if not resolved_type.startswith("image/"):
        return target, resolved_type or "application/octet-stream", original_headers

    bucket = normalize_thumb_width(width)
    # 未指定宽度、跳过格式或 Pillow 不可用时，一律返回原图
    if bucket is None or resolved_type in _THUMB_SKIP_MIMES:
        return target, resolved_type, original_headers
    if not _PIL_AVAILABLE or Image is None or ImageOps is None:
        return target, resolved_type, original_headers

    try:
        st = target.stat()
        cache_dir = (
            Path(thumb_cache_dir).expanduser().resolve()
            if thumb_cache_dir is not None
            else _resolve_root(hub_config.DATA_DIR / "thumb-cache")
        )
        cache_dir.mkdir(parents=True, exist_ok=True)
        # 缓存键绑定源文件真实路径、大小、纳秒级 mtime 与档位，源文件变更自动失效
        cache_key = hashlib.sha256(
            f"{target.resolve()}|{st.st_size}|{st.st_mtime_ns}|{bucket}".encode("utf-8")
        ).hexdigest()[:24]
        cache_file = cache_dir / f"{cache_key}.webp"
    except OSError:
        LOGGER.warning("缩略图缓存准备失败：%s", target, exc_info=True)
        return target, resolved_type, original_headers

    hit_headers = {
        "X-TailAI-Image-Mode": "thumb",
        "X-TailAI-Thumb-Cache": "hit",
        "X-TailAI-Thumb-Width": str(bucket),
    }
    if cache_file.is_file():
        return cache_file, "image/webp", hit_headers

    with _thumb_lock(cache_key):
        # 二次检查：并发请求可能已经生成好了
        if cache_file.is_file():
            return cache_file, "image/webp", hit_headers
        try:
            with Image.open(target) as src:
                im = ImageOps.exif_transpose(src)
                orig_w, orig_h = im.size
                # 尺寸已不超档位且体积很小，直出原图更省资源
                if max(orig_w, orig_h) <= bucket and st.st_size <= _THUMB_MIN_SOURCE_BYTES:
                    if im is not src:
                        im.close()
                    return target, resolved_type, original_headers
                if max(orig_w, orig_h) > bucket:
                    im.thumbnail((bucket, bucket), Image.Resampling.LANCZOS)
                # 保留透明通道，其余统一转 RGB 以获得更好的压缩率
                if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
                    im = im.convert("RGBA")
                elif im.mode != "RGB":
                    im = im.convert("RGB")
                buf = io.BytesIO()
                im.save(
                    buf,
                    format="WEBP",
                    quality=THUMB_QUALITY_BY_WIDTH[bucket],
                    method=4,
                )
                data = buf.getvalue()
                if im is not src:
                    im.close()
            # 转码后体积没有变小，返回原图避免退化
            if not data or len(data) >= st.st_size:
                return target, resolved_type, original_headers
            _atomic_write_thumb(cache_file, data)
        except Exception:  # noqa: BLE001 - 绝不让接口 500
            LOGGER.warning("缩略图生成失败，回退原图：%s", target, exc_info=True)
            return target, resolved_type, original_headers

    _maybe_trim_thumb_cache(cache_dir)
    return cache_file, "image/webp", {
        "X-TailAI-Image-Mode": "thumb",
        "X-TailAI-Thumb-Cache": "miss",
        "X-TailAI-Thumb-Width": str(bucket),
    }
