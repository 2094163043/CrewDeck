#!/usr/bin/env python3
"""将 CrewDeck Hub 打包为桌面客户端内置的独立后端引擎。"""

from __future__ import annotations

import argparse
import http.cookiejar
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ENGINE_NAME = "tailai-hub-engine"
# v1.4.0 新增的核心后端模块；发布构建必须携带，避免动态导入在冻结后缺失。
RELEASE_BACKEND_MODULES = (
    "account_concurrency",
    "account_keys",
    "acp_runtime",
    "pc_file_routes",
    "command_safety",
    "lan_pairing",
    "account_model_sync",
    "workspace_preview",
)
# 新增前端源码随 static 整目录打包，同时在构建后做存在性门禁。
RELEASE_STATIC_ASSETS = (
    "static/src/15_pc_local_files.js",
)
HIDDEN_IMPORTS = (
    "uvicorn",
    "fastapi",
    "sqlite3",
    "orjson",
    "websockets",
    "httpx",
    "tzdata",
    "socksio",
    # 后端存在条件导入或 __import__ 动态导入，不能只依赖静态分析。
    "PIL",
    "anyio",
    "cryptography.hazmat.primitives.asymmetric.utils",
    "h2",
    "lark_oapi",
    "pydantic",
    "pysqlite3",
    "segno",
    "starlette",
    "winpty",
    "yaml",
)


def add_data(source: Path, destination: str) -> str:
    """按 PyInstaller 当前平台规则拼接资源参数。"""
    separator = ";" if sys.platform == "win32" else ":"
    return separator.join((str(source), destination))


def executable_name() -> str:
    return ENGINE_NAME + (".exe" if sys.platform == "win32" else "")


def pyinstaller_command(hub_root: Path, stage: Path) -> list[str]:
    """构造独立目录模式命令，动态导入模块一并收集。"""
    spec_dir = stage / "spec"
    dist_dir = stage / "dist"
    work_dir = stage / "build"
    for directory in (spec_dir, dist_dir, work_dir):
        directory.mkdir(parents=True, exist_ok=True)
    command = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onedir",
        "--name",
        ENGINE_NAME,
        "--paths",
        str(hub_root),
        "--specpath",
        str(spec_dir),
        "--distpath",
        str(dist_dir),
        "--workpath",
        str(work_dir),
        "--collect-submodules",
        "modules",
    ]
    for module in HIDDEN_IMPORTS:
        command.extend(("--hidden-import", module))
    for module in RELEASE_BACKEND_MODULES:
        command.extend(("--hidden-import", "modules." + module))
    for package in ("uvicorn", "fastapi"):
        command.extend(("--collect-submodules", package))
    command.extend(("--collect-data", "tzdata"))
    command.extend(
        (
            "--add-data",
            add_data(hub_root / "modules", "modules"),
            "--add-data",
            add_data(hub_root / "static", "static"),
            str(hub_root / "app.py"),
        )
    )
    return command


def validate_source_contract(hub_root: Path) -> None:
    """拒绝构建缺少 v1.4.0 核心模块或前端资源的源码树。"""
    required = [hub_root / "modules" / (name + ".py") for name in RELEASE_BACKEND_MODULES]
    required.extend(hub_root / relative for relative in RELEASE_STATIC_ASSETS)
    missing = [str(path.relative_to(hub_root)) for path in required if not path.is_file()]
    if missing:
        raise FileNotFoundError("Hub 源码缺少 v1.4.0 发布必需资源：" + ", ".join(missing))


def validate_engine_resources(binary: Path) -> None:
    """校验冻结产物确实包含新增核心模块与本地文件前端资源。"""
    internal = binary.parent / "_internal"
    if not internal.is_dir():
        raise RuntimeError("内嵌后端缺少 _internal 目录")
    required = [internal / "modules" / (name + ".py") for name in RELEASE_BACKEND_MODULES]
    required.extend(internal / relative for relative in RELEASE_STATIC_ASSETS)
    missing = [str(path.relative_to(internal)) for path in required if not path.is_file()]
    if missing:
        raise RuntimeError("内嵌后端缺少发布必需资源：" + ", ".join(missing))


def flatten_engine(stage: Path, out_dir: Path) -> Path:
    """把 PyInstaller 产物扁平整理到客户端资源目录。"""
    source_dir = stage / "dist" / ENGINE_NAME
    binary = source_dir / executable_name()
    internal = source_dir / "_internal"
    if not binary.is_file() or not internal.is_dir():
        raise RuntimeError("PyInstaller 未生成完整的 onedir 产物")
    out_dir.mkdir(parents=True, exist_ok=True)
    target_binary = out_dir / executable_name()
    target_internal = out_dir / "_internal"
    for target in (target_binary, target_internal):
        if target.is_dir():
            shutil.rmtree(target)
        elif target.exists():
            target.unlink()
    shutil.copy2(binary, target_binary)
    shutil.copytree(internal, target_internal)
    return target_binary


def reserve_loopback_port() -> socket.socket:
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    return listener


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """保留 302 响应，供 bootstrap 冒烟测试检查重定向契约。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        return None


def _assert_status(path: str, expected: int, actual: int) -> None:
    """校验单个冒烟接口的 HTTP 状态码。"""
    if actual != expected:
        raise RuntimeError(f"冒烟接口 {path} 返回 {actual}，预期 {expected}")


def check_smoke_endpoints(
    base_url: str, opener: urllib.request.OpenerDirector, cookie_jar: http.cookiejar.CookieJar
) -> None:
    """依次校验健康、免密引导、静态前端与初始化接口。"""
    with opener.open(f"{base_url}/api/health", timeout=2) as response:
        _assert_status("/api/health", 200, response.status)

    bootstrap_url = f"{base_url}/api/auth/desktop-bootstrap?token=testtok"
    try:
        with opener.open(bootstrap_url, timeout=2) as response:
            _assert_status("/api/auth/desktop-bootstrap", 302, response.status)
    except urllib.error.HTTPError as error:
        if error.code != 302:
            raise RuntimeError(
                f"冒烟接口 /api/auth/desktop-bootstrap 返回 {error.code}，预期 302"
            ) from error

    if not any(cookie.name == "tailai_unlock" and cookie.value for cookie in cookie_jar):
        raise RuntimeError("免密引导未写入有效的 tailai_unlock 会话 Cookie")

    with opener.open(f"{base_url}/", timeout=3) as response:
        _assert_status("/", 200, response.status)
        html = response.read().decode("utf-8", errors="replace")
    # 兼容历史与新版页面品牌标识（大小写不敏感）。
    if "<html" not in html.lower() or (
        "tailai" not in html.lower() and "crewdeck" not in html.lower()
    ):
        raise RuntimeError("静态前端响应缺少 html 或 CrewDeck/TailAI 内容")

    with opener.open(f"{base_url}/api/bootstrap", timeout=5) as response:
        _assert_status("/api/bootstrap", 200, response.status)
        payload = response.read()
    try:
        bootstrap = json.loads(payload)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("/api/bootstrap 未返回合法 JSON") from error
    if not isinstance(bootstrap, dict):
        raise RuntimeError("/api/bootstrap 未返回 JSON 对象")


def smoke_test(binary: Path, timeout: float = 30.0) -> None:
    """在随机回环端口启动冻结引擎，完整检查免密引导与初始化链路。"""
    listeners = [reserve_loopback_port(), reserve_loopback_port()]
    try:
        http_port, exit_port = (listener.getsockname()[1] for listener in listeners)
    finally:
        for listener in listeners:
            listener.close()
    with tempfile.TemporaryDirectory(prefix="tailai-hub-smoke-") as temporary:
        root = Path(temporary)
        env = os.environ.copy()
        env.update(
            {
                "PYTHONDONTWRITEBYTECODE": "1",
                "HUB_USER_DATA_DIR": str(root / "user-data"),
                "HUB_HTTP_HOST": "127.0.0.1",
                "HUB_HTTP_PORT": str(http_port),
                "HUB_EXIT_PROXY_PORT": str(exit_port),
                "HUB_DESKTOP_BOOTSTRAP_TOKEN": "testtok",
                # 让全新数据库生成本次测试口令，确保引导接口实际写入会话 Cookie。
                "HUB_AUTH_PASSWORD": "smoke-test-password",
            }
        )
        creation_flags = 0x08000000 if sys.platform == "win32" else 0
        with (root / "engine.log").open("w+b") as log:
            process = subprocess.Popen(
                [str(binary)],
                cwd=root,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                creationflags=creation_flags,
            )
            try:
                cookie_jar = http.cookiejar.CookieJar()
                opener = urllib.request.build_opener(
                    NoRedirect, urllib.request.HTTPCookieProcessor(cookie_jar)
                )
                deadline = time.monotonic() + timeout
                last_error = ""
                while time.monotonic() < deadline:
                    if process.poll() is not None:
                        raise RuntimeError(f"冻结引擎提前退出，返回码 {process.returncode}")
                    try:
                        check_smoke_endpoints(
                            f"http://127.0.0.1:{http_port}", opener, cookie_jar
                        )
                    except (OSError, urllib.error.URLError) as error:
                        last_error = str(error)
                    else:
                        print(f"冒烟测试通过：{binary}")
                        return
                    time.sleep(0.15)
                raise RuntimeError(f"冒烟测试超时；最后错误：{last_error or '接口未就绪'}")
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=8)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
                log.flush()
                log.seek(0)
                output = log.read().decode("utf-8", errors="replace")
                if process.returncode not in (0, -15, 143):
                    print(output[-6000:], file=sys.stderr)


def build(hub_root: Path, out_dir: Path, run_smoke_test: bool = False) -> Path:
    hub_root = hub_root.expanduser().resolve()
    out_dir = out_dir.expanduser().resolve()
    for required in (hub_root / "app.py", hub_root / "modules", hub_root / "static"):
        if not required.exists():
            raise FileNotFoundError(f"Hub 源码缺少必要路径：{required}")
    validate_source_contract(hub_root)
    with tempfile.TemporaryDirectory(prefix="tailai-hub-pyinstaller-") as temporary:
        stage = Path(temporary)
        command = pyinstaller_command(hub_root, stage)
        print("执行 PyInstaller：" + " ".join(command), flush=True)
        subprocess.run(command, check=True, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
        binary = flatten_engine(stage, out_dir)
        validate_engine_resources(binary)
    print(f"内嵌引擎已生成：{binary}")
    if run_smoke_test:
        smoke_test(binary)
    return binary


def main() -> int:
    parser = argparse.ArgumentParser(description="构建 CrewDeck Hub 独立桌面后端")
    parser.add_argument("--hub-root", type=Path, required=True, help="CrewDeck Hub 源码目录")
    parser.add_argument("--out-dir", type=Path, default=Path("desktop/hub-engine"), help="引擎输出目录")
    parser.add_argument("--smoke-test", action="store_true", help="构建后启动冻结引擎检查免密引导与初始化链路")
    args = parser.parse_args()
    try:
        build(args.hub_root, args.out_dir, args.smoke_test)
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"构建失败：{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
