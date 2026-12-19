"""阶段五桌面壳（clients/desktop Tauri v2 工程）结构、契约与脚本测试。"""

from __future__ import annotations

import json
import os
import re
import stat
import struct
import subprocess
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "clients" / "desktop"
SRC_TAURI = DESKTOP / "src-tauri"
SRC_DIR = SRC_TAURI / "src"
ICONS_DIR = SRC_TAURI / "icons"
DIST_DIR = DESKTOP / "dist"
SCRIPTS_DIR = DESKTOP / "scripts"

REQUIRED_RS = [
    "main.rs",
    "lib.rs",
    "backend.rs",
    "bridge.rs",
    "tray.rs",
    "keychain.rs",
    "tools.rs",
]


def _load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def _load_toml(path: Path):
    with path.open("rb") as handle:
        return tomllib.load(handle)


def _strip_rust_noise(source: str) -> str:
    """去掉 Rust 注释、字符串与字符字面量，仅保留可做括号平衡检查的代码。"""
    out: list[str] = []
    i = 0
    n = len(source)

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        # 行注释
        if ch == "/" and nxt == "/":
            i += 2
            while i < n and source[i] != "\n":
                i += 1
            continue

        # 块注释（支持嵌套）
        if ch == "/" and nxt == "*":
            depth = 1
            i += 2
            while i < n and depth > 0:
                if source.startswith("/*", i):
                    depth += 1
                    i += 2
                elif source.startswith("*/", i):
                    depth -= 1
                    i += 2
                else:
                    i += 1
            continue

        # 原始字符串 r#"..."# / br##"..."##
        if ch in ("r", "b"):
            j = i
            if source.startswith("br", i):
                j = i + 2
            elif ch == "r":
                j = i + 1
            if j < n and (source[j] == '"' or source[j] == "#"):
                k = j
                while k < n and source[k] == "#":
                    k += 1
                if k < n and source[k] == '"':
                    hashes = source[j:k]
                    closing = '"' + hashes
                    end = source.find(closing, k + 1)
                    i = n if end == -1 else end + len(closing)
                    continue

        # 普通字符串 / 字节字符串
        if ch == '"':
            i += 1
            while i < n:
                if source[i] == "\\":
                    i += 2
                    continue
                if source[i] == '"':
                    i += 1
                    break
                i += 1
            continue

        # 字符字面量（避免把生命周期 'a 当成字符）
        if ch == "'" and i + 2 < n:
            if source[i + 1] == "\\" and i + 3 < n and source[i + 3] == "'":
                i += 4
                continue
            if source[i + 2] == "'":
                i += 3
                continue

        out.append(ch)
        i += 1

    return "".join(out)


def _assert_balanced(source: str, name: str) -> None:
    cleaned = _strip_rust_noise(source)
    pairs = {"{": "}", "(": ")", "[": "]"}
    closing = set(pairs.values())
    stack: list[str] = []
    for ch in cleaned:
        if ch in pairs:
            stack.append(ch)
        elif ch in closing:
            assert stack, f"{name} 出现多余的闭合符号 {ch!r}"
            opener = stack.pop()
            assert pairs[opener] == ch, f"{name} 括号不匹配：{opener} vs {ch}"
    assert not stack, f"{name} 存在未闭合的括号：{''.join(stack)}"


def _dep_version(cfg) -> str:
    if isinstance(cfg, dict):
        return str(cfg.get("version", ""))
    return str(cfg)


def _dep_features(cfg) -> set[str]:
    if isinstance(cfg, dict):
        return set(cfg.get("features", []))
    return set()


def test_cargo_toml_valid_and_dependencies():
    cargo_path = SRC_TAURI / "Cargo.toml"
    assert cargo_path.is_file()
    cargo = _load_toml(cargo_path)

    assert cargo["package"]["name"] == "tailai-desktop"
    assert cargo["package"]["version"] == "0.1.0"
    assert cargo["package"]["edition"] == "2021"
    assert cargo["lib"]["name"] == "tailai_desktop_lib"
    assert "staticlib" in cargo["lib"]["crate-type"]

    build_deps = cargo["build-dependencies"]
    assert "tauri-build" in build_deps
    assert _dep_version(build_deps["tauri-build"]).startswith("2")

    deps = cargo["dependencies"]
    for name in [
        "tauri",
        "tauri-plugin-notification",
        "tauri-plugin-dialog",
        "keyring",
        "serde",
        "serde_json",
    ]:
        assert name in deps, f"Cargo.toml 缺少核心依赖 {name}"
    assert _dep_version(deps["tauri"]).startswith("2")
    tauri_features = _dep_features(deps["tauri"])
    assert {"tray-icon", "image-png"} <= tauri_features
    assert _dep_version(deps["tauri-plugin-notification"]).startswith("2")
    assert _dep_version(deps["tauri-plugin-dialog"]).startswith("2")
    keyring_cfg = deps["keyring"]
    assert _dep_version(keyring_cfg).startswith("3")
    keyring_features = _dep_features(keyring_cfg)
    assert {"apple-native", "windows-native", "sync-secret-service"} <= keyring_features
    assert "derive" in _dep_features(deps["serde"])


def test_tauri_conf_capabilities_and_package_json():
    tauri_conf = _load_json(SRC_TAURI / "tauri.conf.json")
    assert tauri_conf["productName"] == "TailAI Hub"
    assert tauri_conf["version"] == "0.1.0"
    assert tauri_conf["identifier"] == "com.tailai.hub.desktop"
    assert tauri_conf["build"]["frontendDist"] == "../dist"

    app_conf = tauri_conf["app"]
    assert app_conf["withGlobalTauri"] is True
    windows = app_conf["windows"]
    assert isinstance(windows, list) and windows
    main_window = next(item for item in windows if item.get("label") == "main")
    assert main_window["visible"] is False
    assert main_window["width"] > 0 and main_window["height"] > 0

    csp = app_conf["security"]["csp"]
    assert "default-src 'self'" in csp
    assert "http://127.0.0.1:*" in csp
    assert "connect-src" in csp

    bundle = tauri_conf["bundle"]
    assert bundle["active"] is True
    assert isinstance(bundle["icon"], list) and bundle["icon"]
    for icon_rel in bundle["icon"]:
        assert (SRC_TAURI / icon_rel).is_file(), f"缺少配置声明的图标 {icon_rel}"
    assert "resources" in bundle["resources"]

    capability = _load_json(SRC_TAURI / "capabilities" / "default.json")
    assert capability["identifier"] == "default"
    assert "main" in capability["windows"]
    assert capability["local"] is True
    remote_urls = capability["remote"]["urls"]
    assert any("127.0.0.1" in url for url in remote_urls)
    permissions = set(capability["permissions"])
    for expected in [
        "core:default",
        "core:window:allow-show",
        "core:window:allow-set-focus",
        "notification:default",
        "dialog:allow-open",
    ]:
        assert expected in permissions

    package = _load_json(DESKTOP / "package.json")
    assert package["name"] == "tailai-desktop"
    scripts = package["scripts"]
    assert scripts["dev"] == "tauri dev"
    assert scripts["build"] == "tauri build"
    assert scripts["tauri:dev"] == "tauri dev"
    assert scripts["tauri:build"] == "tauri build"
    assert "@tauri-apps/cli" in package["devDependencies"]


def _read_png_info(path: Path) -> tuple[int, int, int, int]:
    data = path.read_bytes()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", f"{path.name} 不是合法 PNG"
    length, chunk_type = struct.unpack(">I4s", data[8:16])
    assert chunk_type == b"IHDR" and length == 13
    width, height, bit_depth, color_type = struct.unpack(">IIBB", data[16:26])
    return width, height, bit_depth, color_type


def test_icons_are_valid_rgba_pngs():
    expected_sizes = {
        "32x32.png": 32,
        "128x128.png": 128,
        "128x128@2x.png": 256,
        "icon.png": 512,
        "tray-idle.png": 32,
        "tray-running.png": 32,
        "tray-pending.png": 32,
    }
    for name, expected in expected_sizes.items():
        path = ICONS_DIR / name
        assert path.is_file(), f"缺少图标 {name}"
        width, height, bit_depth, color_type = _read_png_info(path)
        assert (width, height) == (expected, expected)
        assert bit_depth == 8 and color_type == 6, f"{name} 必须是 8bit RGBA PNG"

    ico = (ICONS_DIR / "icon.ico").read_bytes()
    assert ico[:4] == b"\x00\x00\x01\x00"
    icns = (ICONS_DIR / "icon.icns").read_bytes()
    assert icns[:4] == b"icns"


def test_rust_sources_exist_and_braces_balanced():
    for name in REQUIRED_RS:
        path = SRC_DIR / name
        assert path.is_file(), f"缺少 Rust 源文件 {name}"
        source = path.read_text(encoding="utf-8")
        assert source.strip(), f"{name} 为空"
        assert "todo!()" not in source and "unimplemented!()" not in source
        _assert_balanced(source, name)

    build_rs = SRC_TAURI / "build.rs"
    assert build_rs.is_file()
    build_source = build_rs.read_text(encoding="utf-8")
    assert "tauri_build::build()" in build_source
    _assert_balanced(build_source, "build.rs")

    main_source = (SRC_DIR / "main.rs").read_text(encoding="utf-8")
    assert "tailai_desktop_lib::run()" in main_source
    assert "windows_subsystem" in main_source


def test_backend_env_health_and_cleanup_contract():
    source = (SRC_DIR / "backend.rs").read_text(encoding="utf-8")
    for pattern in [
        r'\.env\("HUB_RUNTIME_PROFILE",\s*"local"\)',
        r'\.env\("HUB_DESKTOP_SHELL",\s*"1"\)',
        r'\.env\("HUB_SLOT",\s*"single"\)',
        r'\.env\("HUB_HTTP_HOST",\s*"127\.0\.0\.1"\)',
    ]:
        assert re.search(pattern, source), f"backend.rs 缺少环境注入 {pattern}"
    assert "127.0.0.1" in source
    assert "/api/health" in source
    assert "TcpListener::bind" in source and "127.0.0.1\", 0" in source
    assert "TcpStream::connect_timeout" in source
    assert "wait_for_health" in source
    assert "BACKEND_HEALTH_TIMEOUT" in source
    assert "BACKEND_EXITED" in source
    assert "shutdown_backend" in source
    assert 'Command::new("kill")' in source or '"-TERM"' in source
    assert "try_wait" in source and "child.kill()" in source
    assert ".navigate(" in source and ".show()" in source
    assert "reveal_main_window" in source
    assert "restart_backend" in source
    assert "__tailaiBackendError" in source


def test_tray_status_menu_and_notification_contract():
    source = (SRC_DIR / "tray.rs").read_text(encoding="utf-8")
    for expected in [
        "TrayIconBuilder",
        "on_menu_event",
        "on_tray_icon_event",
        "打开主窗",
        "暂停通知",
        "退出",
        "STATUS_IDLE",
        "STATUS_RUNNING",
        "STATUS_PENDING",
        "空闲",
        "运行中",
        "待审批",
        "tray-idle.png",
        "tray-running.png",
        "tray-pending.png",
        "set_icon",
        "set_tooltip",
        "NotificationExt",
        "EVENT_ACTION_GATE",
        "EVENT_QUESTION",
        "EVENT_LONG_TASK_DONE",
        "action_gate",
        "long_task_done",
        "__tailaiOpenTask",
        "__tailaiNativeEvent",
        "window.eval",
        "set_tray_status",
        "notify_native",
        "push_native_event",
        "set_notifications_paused",
        "open_native_target",
        "tailai://notification-click",
        "open_main_window",
    ]:
        assert expected in source, f"tray.rs 缺少契约片段 {expected}"


def test_keychain_uses_keyring_without_plaintext_file_fallback():
    source = (SRC_DIR / "keychain.rs").read_text(encoding="utf-8")
    assert "keyring" in source
    assert "Entry::new" in source
    assert "KEYCHAIN_SERVICE" in source
    assert "keychain_get" in source and "keychain_set" in source and "keychain_delete" in source
    assert "delete_credential" in source
    assert "KEYCHAIN_UNAVAILABLE" in source
    assert "KEYCHAIN_WRITE_FAILED" in source
    assert "INVALID_KEYCHAIN_KEY" in source
    for forbidden in [
        "std::fs",
        "fs::write",
        "File::create",
        "OpenOptions",
        "std::io::Write",
        "write_all",
    ]:
        assert forbidden not in source, f"keychain.rs 不应包含明文落盘调用 {forbidden}"


def test_tools_path_validation_and_native_openers():
    source = (SRC_DIR / "tools.rs").read_text(encoding="utf-8")
    for expected in [
        "pick_directory",
        "blocking_pick_folder",
        "open_in_file_manager",
        "open_in_editor",
        "validate_existing_path",
        "canonicalize",
        "PATH_NOT_FOUND",
        "PATH_NOT_DIRECTORY",
        "xdg-open",
        "explorer.exe",
        'Command::new("open")',
        "VS Code",
        "Cursor",
        "EDITOR_NOT_FOUND",
        "contains_cmd_metacharacters",
        "Command::new",
    ]:
        assert expected in source, f"tools.rs 缺少 {expected}"
    assert "Command::new(\"sh\")" not in source
    assert "bash -c" not in source
    assert "format!(\"sh -c" not in source


def test_bridge_exposes_tailai_native_contract():
    source = (SRC_DIR / "bridge.rs").read_text(encoding="utf-8")
    for expected in [
        "window.TailAINative",
        "protocolVersion: 1",
        "window.__TAURI__.core.invoke",
        "Promise.reject",
        "readableError",
        "platform:",
        "arch:",
        "version:",
        "capabilities",
        "notify: true",
        "themeSync: true",
        "directoryPicker: true",
        "localTools: true",
        "keychain: true",
        "tray: true",
        "pickDirectory",
        "selectDirectory",
        "openInFileManager",
        "openInEditor",
        "keychainGet",
        "keychainSet",
        "keychainDelete",
        "setTrayStatus",
        "notify",
        "setNotificationsPaused",
        "setTheme",
        "pushNativeEvent",
        "openNativeTarget",
        "pick_directory",
        "open_in_file_manager",
        "open_in_editor",
        "keychain_get",
        "keychain_set",
        "keychain_delete",
        "set_tray_status",
        "notify_native",
        "set_notifications_paused",
        "push_native_event",
        "open_native_target",
        "js_init_script",
        "__tailaiOpenTask",
        "__tailaiNativeEvent",
    ]:
        assert expected in source, f"bridge.rs 缺少 {expected}"


def test_lib_registers_all_commands_and_plugins():
    lib_source = (SRC_DIR / "lib.rs").read_text(encoding="utf-8")
    for expected in [
        "tauri_plugin_dialog::init()",
        "tauri_plugin_notification::init()",
        "bridge::plugin()",
        "tray::setup_tray",
        "backend::bootstrap",
        "generate_handler!",
        "shutdown_backend",
        "RunEvent::Exit",
        "RunEvent::ExitRequested",
    ]:
        assert expected in lib_source, f"lib.rs 缺少 {expected}"

    command_names: set[str] = set()
    for rs_file in sorted(SRC_DIR.glob("*.rs")):
        text = rs_file.read_text(encoding="utf-8")
        command_names.update(
            re.findall(
                r"#\[tauri::command\]\s*pub\s+(?:async\s+)?fn\s+([a-zA-Z0-9_]+)",
                text,
            )
        )
    assert command_names, "未找到任何 tauri command"
    for name in sorted(command_names):
        assert f"{name}," in lib_source or f"{name}\n" in lib_source, (
            f"命令 {name} 未在 lib.rs generate_handler! 中注册"
        )


def test_dist_loading_and_retry_error_page():
    html = (DIST_DIR / "index.html").read_text(encoding="utf-8")
    for expected in [
        "正在启动 TailAI Hub",
        "本机后端启动失败",
        "重试启动",
        "restart_backend",
        "__tailaiBackendError",
        "__TAURI__",
        "tailai://backend-error",
    ]:
        assert expected in html, f"dist/index.html 缺少 {expected}"


def test_packaging_docs_and_python_runtime_script(tmp_path: Path):
    packaging = (DESKTOP / "PACKAGING.md").read_text(encoding="utf-8")
    for keyword in [
        "uv",
        "python-build-standalone",
        "ad-hoc",
        "Apple Developer ID",
        "SignPath",
        "notarytool",
        "stapler",
        "sidecar",
        "prepare_python_runtime.sh",
        "--dry-run",
        "HUB_RUNTIME_PROFILE=local",
        "HUB_DESKTOP_SHELL=1",
        "HUB_SLOT=single",
    ]:
        assert keyword in packaging, f"PACKAGING.md 缺少关键说明 {keyword}"

    script = SCRIPTS_DIR / "prepare_python_runtime.sh"
    assert script.is_file()
    mode = script.stat().st_mode
    assert mode & stat.S_IXUSR, "prepare_python_runtime.sh 必须具有可执行权限"
    assert os.access(script, os.X_OK)

    syntax = subprocess.run(
        ["bash", "-n", str(script)],
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert syntax.returncode == 0, syntax.stderr

    script_text = script.read_text(encoding="utf-8")
    for expected in [
        "--dry-run",
        "uv python install",
        "python-build-standalone",
        "UV_PYTHON_INSTALL_DIR",
        "PBS_DOWNLOAD_URL",
        "resources/python-runtime",
    ]:
        assert expected in script_text, f"脚本缺少 {expected}"

    output_dir = tmp_path / "runtime-should-not-exist"
    dry_run = subprocess.run(
        [
            "bash",
            str(script),
            "--dry-run",
            "--method",
            "standalone",
            "--output",
            str(output_dir),
            "--sync-hub",
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert dry_run.returncode == 0, dry_run.stderr
    assert "[dry-run]" in dry_run.stdout
    assert not output_dir.exists(), "dry-run 不应创建输出目录"

    uv_dry_run = subprocess.run(
        ["bash", str(script), "--dry-run", "--method", "uv", "--output", str(output_dir)],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert uv_dry_run.returncode == 0, uv_dry_run.stderr
    assert "uv python install" in uv_dry_run.stdout
