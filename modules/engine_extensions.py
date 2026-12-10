"""引擎扩展生命周期注册表：统一启停、按名称禁用与异常隔离。"""
from __future__ import annotations

import inspect
import logging
import os
from typing import Any


def _disabled_extensions() -> set[str]:
    """读取 HUB_DISABLED_EXTENSIONS（逗号分隔）中的禁用扩展名。"""
    return {name.strip() for name in os.environ.get('HUB_DISABLED_EXTENSIONS', '').split(',') if name.strip()}


class EngineExtensionRegistry:
    """轻量扩展注册表，扩展只需提供可选的 start() 和异步 stop()。"""

    def __init__(self) -> None:
        self._extensions: dict[str, Any] = {}

    def register(self, name: str, ext: Any) -> Any:
        self._extensions[name] = ext
        return ext

    def get(self, name: str) -> Any | None:
        return self._extensions.get(name)

    def names(self) -> list[str]:
        return list(self._extensions)

    def start_all(self) -> None:
        """逐个启动扩展；被环境变量禁用的扩展跳过，单个失败不阻断其余扩展。"""
        disabled = _disabled_extensions()
        for name, ext in self._extensions.items():
            if name in disabled:
                continue
            start = getattr(ext, 'start', None)
            if callable(start):
                try:
                    start()
                except Exception:
                    logging.exception('启动引擎扩展 %s 失败', name)

    async def stop_all(self) -> None:
        """逐个停止扩展；异常隔离，保证其他扩展仍能停止。"""
        for name, ext in self._extensions.items():
            stop = getattr(ext, 'stop', None)
            if not callable(stop):
                continue
            try:
                result = stop()
                if inspect.isawaitable(result):
                    await result
            except Exception:
                logging.exception('停止引擎扩展 %s 失败', name)
