"""高性能 JSON 序列化工具：优先使用 orjson，缺失时回退标准库。

orjson 原生编码 NaN/Infinity 为 RFC 8259 合法的 ``null``，且热路径无需任何
Python 层预遍历；仅在 orjson 缺失或遇到不支持的类型（自定义对象、超大整数
等）时才回退标准库，并保持旧实现紧凑、不转义中文的输出格式。
"""
from __future__ import annotations

import json
from typing import Any

from fastapi.responses import JSONResponse

try:
    import orjson
except ImportError:  # 环境缺少 orjson 时保持纯标准库路径，功能不受影响
    orjson = None  # type: ignore[assignment]


def _build_orjson_option() -> int:
    """构造 orjson 选项：兼容数字 key 与 numpy 标量/数组。"""
    option = orjson.OPT_NON_STR_KEYS
    # 旧版 orjson 可能没有 numpy 选项，缺失时静默忽略。
    option |= int(getattr(orjson, "OPT_SERIALIZE_NUMPY", 0))
    return option


_ORJSON_OPTION = _build_orjson_option() if orjson is not None else 0


def _stdlib_dumps_bytes(obj: Any) -> bytes:
    """标准库回退路径：优先拒绝 NaN，极端情况下再放开以保证不崩。"""
    try:
        payload = json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    except ValueError:
        # 标准库遇到 NaN/Infinity 时以 allow_nan=True 兜底，避免编码失败。
        payload = json.dumps(obj, ensure_ascii=False, allow_nan=True, separators=(",", ":"))
    return payload.encode("utf-8")


def fast_dumps_bytes(obj: Any) -> bytes:
    """将对象编码为 UTF-8 JSON 字节串，热路径不做任何 Python 层遍历。"""
    if orjson is not None:
        try:
            return orjson.dumps(obj, option=_ORJSON_OPTION)
        except TypeError:
            # 自定义类型、超大整数等 orjson 不支持的情况交由标准库处理，
            # 保持与旧实现相同的编码结果或异常语义。
            pass
    return _stdlib_dumps_bytes(obj)


def fast_dumps_str(obj: Any) -> str:
    """将对象编码为 JSON 文本（UTF-8 直出，不转义中文）。"""
    return fast_dumps_bytes(obj).decode("utf-8")


class FastORJSONResponse(JSONResponse):
    """基于 fast_dumps_bytes 的 JSONResponse，避免纯 Python 编码开销。"""

    media_type = "application/json"

    def render(self, content: Any) -> bytes:
        return fast_dumps_bytes(content)
