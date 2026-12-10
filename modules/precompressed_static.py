"""静态资源预压缩旁路文件直发。"""
from __future__ import annotations

import mimetypes
import os
import re
import stat
from pathlib import Path

import anyio
from starlette.datastructures import Headers
from starlette.responses import FileResponse
from starlette.staticfiles import NotModifiedResponse, StaticFiles


_QVALUE_RE = re.compile(r"(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\Z")
_ENCODINGS = (
    ("zstd", ".zst", "-zst"),
    ("gzip", ".gz", "-gz"),
)


def _parse_accept_encoding(value: str) -> dict[str, float]:
    """按 RFC 7231 解析内容协商权重，非法权重按不接受处理。"""
    qualities: dict[str, float] = {}
    for item in value.split(","):
        parts = [part.strip() for part in item.split(";")]
        coding = parts[0].lower()
        if not coding:
            continue
        quality = 1.0
        for parameter in parts[1:]:
            name, separator, raw_value = parameter.partition("=")
            if separator and name.strip().lower() == "q":
                raw_value = raw_value.strip()
                quality = float(raw_value) if _QVALUE_RE.fullmatch(raw_value) else 0.0
                break
        # 重复声明时取最保守权重，确保显式 q=0 不会被后续声明覆盖。
        qualities[coding] = min(quality, qualities.get(coding, 1.0))
    return qualities


def _accepted_encodings(value: str) -> list[tuple[str, str, str]]:
    """仅返回显式声明且权重大于零的编码，通配符不主动启用预压缩。"""
    qualities = _parse_accept_encoding(value)
    return [entry for entry in _ENCODINGS if qualities.get(entry[0], 0.0) > 0.0]


def _inspect_precompressed(
    full_path: str,
    orig_stat: os.stat_result,
    accepted: list[tuple[str, str, str]],
) -> tuple[Path | None, os.stat_result | None, bool]:
    """检查旁路文件的新鲜度、类型与大小，并报告是否存在任意旁路文件。"""
    has_sidecar = False
    accepted_exts = {ext for _encoding, ext, _suffix in accepted}
    for _encoding, ext, _suffix in _ENCODINGS:
        comp_path = Path(full_path + ext)
        try:
            comp_stat = comp_path.stat()
        except OSError:
            continue
        if not stat.S_ISREG(comp_stat.st_mode):
            continue
        has_sidecar = True
        if (
            ext in accepted_exts
            and comp_stat.st_size > 0
            and comp_stat.st_mtime_ns >= orig_stat.st_mtime_ns
        ):
            return comp_path, comp_stat, True
    return None, None, has_sidecar


def _add_vary_accept_encoding(response) -> None:
    """合并 Vary 字段，避免覆盖已有的协商维度。"""
    values = {value.strip().lower() for value in response.headers.getlist("vary")}
    if not any("accept-encoding" in {item.strip() for item in value.split(",")} for value in values):
        response.headers.add_vary_header("Accept-Encoding")


class PrecompressedStaticFiles(StaticFiles):
    """优先直发同目录预压缩文件，否则完整回退到 Starlette 静态文件逻辑。"""

    async def get_response(self, path: str, scope) -> FileResponse:
        request_headers = Headers(scope=scope)
        method = scope.get("method", "").upper()
        full_path = ""
        orig_stat = None
        has_sidecar = False

        if method in ("GET", "HEAD"):
            accepted = [] if "range" in request_headers else _accepted_encodings(
                request_headers.get("accept-encoding", "")
            )
            try:
                full_path, orig_stat = await anyio.to_thread.run_sync(super().lookup_path, path)
            except (OSError, ValueError):
                # 保留 StaticFiles 对权限、路径和文件系统异常的原有处理。
                full_path, orig_stat = "", None
            if full_path and orig_stat is not None and stat.S_ISREG(orig_stat.st_mode):
                comp_path, comp_stat, has_sidecar = await anyio.to_thread.run_sync(
                    _inspect_precompressed, full_path, orig_stat, accepted
                )
                if comp_path is not None and comp_stat is not None:
                    encoding, _ext, etag_suffix = next(
                        entry for entry in accepted if entry[1] == comp_path.suffix
                    )
                    media_type = mimetypes.guess_type(full_path)[0] or "application/octet-stream"
                    if Path(full_path).suffix.lower() == ".js" and media_type not in (
                        "application/javascript",
                        "text/javascript",
                    ):
                        media_type = "application/javascript"
                    response = FileResponse(
                        comp_path,
                        stat_result=comp_stat,
                        media_type=media_type,
                        headers={"Content-Encoding": encoding, "Vary": "Accept-Encoding"},
                    )
                    etag = response.headers["etag"]
                    response.headers["etag"] = etag[:-1] + etag_suffix + etag[-1:]
                    if self.is_not_modified(response.headers, request_headers):
                        return NotModifiedResponse(response.headers)
                    return response

        response = await super().get_response(path, scope)
        if has_sidecar:
            _add_vary_accept_encoding(response)
        return response
