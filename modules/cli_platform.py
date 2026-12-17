"""桌面端与服务器端共用的命令行环境兼容工具。"""
from __future__ import annotations

import ntpath
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path
from typing import Any, Iterable, Mapping


ENGINE_BINARY_NAMES = {
    "glm": "claude",
    "deepseek": "dsh",
    "workbuddy_intl": "workbuddy",
}
_AUTO_RESOLVED_BINARIES: dict[str, str] = {}
_WINDOWS_ENV_DEFAULTS = {
    "PATHEXT": ".COM;.EXE;.BAT;.CMD",
    "SystemRoot": r"C:\Windows",
    "SYSTEMROOT": r"C:\Windows",
    "COMSPEC": r"C:\Windows\System32\cmd.exe",
    "WINDIR": r"C:\Windows",
    "ProgramFiles": r"C:\Program Files",
    "ProgramData": r"C:\ProgramData",
}


def is_windows_platform(platform_name: str | None = None) -> bool:
    """判断当前是否按 Windows 平台处理，允许测试显式注入平台名。"""
    if platform_name is not None:
        return str(platform_name).lower() in {"win32", "windows", "nt"}
    return sys.platform == "win32" or os.name == "nt"


def is_macos_platform(platform_name: str | None = None) -> bool:
    """判断当前是否按 macOS 平台处理。"""
    name = sys.platform if platform_name is None else platform_name
    return str(name).lower() in {"darwin", "macos"}


def _dedupe_paths(parts: Iterable[os.PathLike[str] | str]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for part in parts:
        text = os.fspath(part).strip().strip('"')
        if not text:
            continue
        key = os.path.normcase(os.path.normpath(text))
        if key in seen:
            continue
        seen.add(key)
        result.append(text)
    return result


def _windows_path(root: str, *parts: str) -> str:
    if os.name != "nt" and root.startswith("/") and "\\" not in root:
        return os.path.join(root, *(part.replace("\\", "/") for part in parts))
    return ntpath.join(root, *parts)


def _is_file(path: Path) -> bool:
    """文件探测统一把无权限或失效路径视为不存在。"""
    try:
        return path.is_file()
    except OSError:
        return False


def build_cli_search_path(
    base_path: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
    home: str | os.PathLike[str] | None = None,
    is_windows: bool | None = None,
    is_macos: bool | None = None,
) -> str:
    """保留原 PATH 顺序，仅去重并补齐桌面端常用 CLI 目录。"""
    source = os.environ if env is None else env
    windows = is_windows_platform() if is_windows is None else bool(is_windows)
    macos = is_macos_platform() if is_macos is None else bool(is_macos)
    original = source.get("PATH", "") if base_path is None else base_path
    home_text = os.fspath(home) if home is not None else str(source.get("HOME") or source.get("USERPROFILE") or Path.home())
    extras: list[str] = []
    if windows:
        for key, suffix in (
            ("APPDATA", "npm"),
            ("USERPROFILE", None),
            ("LOCALAPPDATA", "Programs"),
            ("LOCALAPPDATA", "pnpm"),
            ("LOCALAPPDATA", r"Microsoft\WinGet\Links"),
        ):
            root = source.get(key) or (home_text if key == "USERPROFILE" else "")
            if root:
                extras.append(_windows_path(root, suffix) if suffix else root)
        user_profile = source.get("USERPROFILE") or home_text
        for suffix in (
            r".local\bin",
            "bin",
            r".cargo\bin",
            r".bun\bin",
            r"scoop\shims",
        ):
            extras.append(_windows_path(user_profile, suffix))
    else:
        extras.extend((
            Path(home_text) / ".local" / "bin",
            Path(home_text) / "bin",
        ))
        if macos:
            extras.extend((r"/opt/homebrew/bin", r"/opt/homebrew/sbin"))
        extras.append(r"/usr/local/bin")
        extras.extend((r"/usr/bin", r"/bin"))
    separator = ";" if windows else os.pathsep
    return separator.join(_dedupe_paths((*original.split(separator), *extras)))


def resolve_cli_binary(
    command_or_path: str | os.PathLike[str],
    *,
    env: Mapping[str, str] | None = None,
    home: str | os.PathLike[str] | None = None,
    extra_dirs: Iterable[str | os.PathLike[str]] = (),
    is_windows: bool | None = None,
) -> str | None:
    """按平台规则查找 CLI；不存在的绝对路径会退化为按文件名查找。"""
    source = os.environ if env is None else env
    windows = is_windows_platform() if is_windows is None else bool(is_windows)
    command = os.fspath(command_or_path)
    if not command:
        return None
    direct = Path(command)
    if _is_file(direct):
        return str(direct)

    name = ntpath.basename(command.replace("/", "\\")) if windows else Path(command).name
    if not name or name in {".", ".."}:
        return None
    separator = ";" if windows else os.pathsep
    search_path = build_cli_search_path(source.get("PATH", ""), env=source, home=home, is_windows=windows)
    directories = [*(os.fspath(path) for path in extra_dirs), *search_path.split(separator)]
    directories = _dedupe_paths(directories)

    def candidate(directory: str, suffix: str = "") -> Path:
        filename = name + suffix
        return Path(_windows_path(directory, filename) if windows else os.path.join(directory, filename))

    suffixes = ("",) if Path(name).suffix else ((".exe", ".com", ".cmd", ".bat") if windows else ("",))
    if windows and not Path(name).suffix:
        suffixes = (".exe", ".com", ".cmd", ".bat")
    for directory in directories:
        for suffix in suffixes:
            path = candidate(directory, suffix)
            if _is_file(path) and (windows or os.access(path, os.X_OK)):
                return str(path)
    return None


def resolve_engine_binary(engine_id: str, **kwargs: Any) -> str | None:
    """按引擎二进制别名解析命令。"""
    command = ENGINE_BINARY_NAMES.get(engine_id, engine_id)
    resolved = resolve_cli_binary(command, **kwargs)
    if resolved:
        _AUTO_RESOLVED_BINARIES[engine_id] = resolved
    return resolved


def refresh_engine_binaries(
    engine_specs: dict[str, dict[str, Any]],
    *,
    env: Mapping[str, str] | None = None,
    home: str | os.PathLike[str] | None = None,
) -> dict[str, str]:
    """动态刷新自动发现的引擎路径，同时保留测试或用户注入的真实路径。"""
    if home is None:
        from . import config
        home = config.get_default_cli_home()
    from . import config
    extra_dirs = (config.HOME_DIR / ".local" / "bin",)
    resolved_specs: dict[str, str] = {}
    for engine_id, spec in engine_specs.items():
        current = str(spec.get("binary") or "")
        previous = _AUTO_RESOLVED_BINARIES.get(engine_id)
        if current and _is_file(Path(current)) and current != previous:
            continue
        command = ENGINE_BINARY_NAMES.get(engine_id, engine_id)
        resolved = resolve_cli_binary(command, env=env, home=home, extra_dirs=extra_dirs)
        if not resolved and current and Path(current).name != current:
            resolved = resolve_cli_binary(Path(current).name, env=env, home=home, extra_dirs=extra_dirs)
        if resolved:
            spec["binary"] = resolved
            _AUTO_RESOLVED_BINARIES[engine_id] = resolved
            if engine_id == "droid":
                spec["login_cmd"] = subprocess.list2cmdline([resolved]) if is_windows_platform() else shlex.quote(resolved)
            resolved_specs[engine_id] = resolved
    return resolved_specs


def _windows_home(env: dict[str, str], default_home: str | None) -> str:
    drive = env.get("HOMEDRIVE", "")
    tail = env.get("HOMEPATH", "")
    candidates = (
        env.get("HOME"),
        default_home,
        env.get("USERPROFILE"),
        ntpath.join(drive, tail) if drive and tail else "",
        str(Path.home()),
    )
    return next((str(value) for value in candidates if value and str(value).strip()), "")


def ensure_runner_env(
    env: Mapping[str, str] | None,
    *,
    default_home: str | os.PathLike[str] | None = None,
    is_windows: bool | None = None,
    inherit_system_env: bool = True,
) -> dict[str, str]:
    """补全合法 HOME、Windows 必需变量及跨平台 CLI 搜索 PATH。"""
    result = {str(key): str(value) for key, value in (env or {}).items()}
    windows = is_windows_platform() if is_windows is None else bool(is_windows)

    def system_value(key: str) -> str:
        return os.environ.get(key, "") if inherit_system_env else ""

    if windows:
        for key in _WINDOWS_ENV_DEFAULTS:
            result.setdefault(key, system_value(key))
        result["HOME"] = _windows_home(result, os.fspath(default_home) if default_home is not None else None)
        result["USERPROFILE"] = result.get("USERPROFILE") or result["HOME"]
        profile = result["USERPROFILE"]
        result.setdefault("APPDATA", system_value("APPDATA") or _windows_path(profile, r"AppData\Roaming"))
        result.setdefault("LOCALAPPDATA", system_value("LOCALAPPDATA") or _windows_path(profile, r"AppData\Local"))
        drive, tail = ntpath.splitdrive(profile)
        result.setdefault("HOMEDRIVE", system_value("HOMEDRIVE") or drive or "C:")
        result.setdefault("HOMEPATH", system_value("HOMEPATH") or tail or profile)
        temp_root = result["LOCALAPPDATA"] or profile
        result.setdefault("TEMP", system_value("TEMP") or _windows_path(temp_root, "Temp"))
        result.setdefault("TMP", system_value("TMP") or result["TEMP"])
        for key, fallback in _WINDOWS_ENV_DEFAULTS.items():
            result[key] = result.get(key) or system_value(key) or fallback
    else:
        result["HOME"] = str(default_home or result.get("HOME") or Path.home())
    result["PATH"] = build_cli_search_path(
        result.get("PATH", ""), env=result, home=result["HOME"], is_windows=windows,
    )
    app_bin = "" if windows else _app_bin_dir()
    if app_bin:
        # 主审提示词按裸命令名调用 tailai-subagent，源码部署时它只在仓库 bin/ 下；
        # 追加在末尾，避免遮蔽系统里已安装的同名命令。
        result["PATH"] = os.pathsep.join(_dedupe_paths((*result["PATH"].split(os.pathsep), app_bin)))
    return result


def _app_bin_dir() -> str:
    """返回应用自带命令目录；打包环境未携带该目录时返回空串。"""
    from . import config
    path = config.APP_ROOT / "bin"
    return str(path) if path.is_dir() else ""


def _shim_entry_path(cmd_path: Path, relative: str, windows: bool) -> Path:
    cleaned = relative.replace("%dp0%", "").replace("%~dp0%", "").lstrip("\\/")
    if windows:
        return cmd_path.parent / Path(cleaned.replace("\\", os.sep).replace("/", os.sep))
    return cmd_path.parent / Path(cleaned.replace("\\", os.sep))


def resolve_npm_cmd_shim(
    cmd_path: str | os.PathLike[str],
    *,
    env: Mapping[str, str] | None = None,
    is_windows: bool | None = None,
) -> list[str] | None:
    """把 npm/pnpm 的批处理入口还原为 node 与 JavaScript 入口，避免 cmd.exe 破坏参数。"""
    windows = is_windows_platform() if is_windows is None else bool(is_windows)
    path = Path(cmd_path)
    if not windows or path.suffix.lower() not in {".cmd", ".bat"} or not _is_file(path):
        return None
    try:
        content = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    match = re.search(
        r'(?:%_prog%|node(?:\.exe)?)"?(?P<flags>[^\r\n]*?)\s+"?(?:%dp0%|%~dp0)[\\/]?(?P<entry>[^"\r\n]+?\.(?:js|mjs|cjs))"?',
        content,
        flags=re.IGNORECASE,
    )
    if not match:
        return None
    entry = _shim_entry_path(path, match.group("entry"), True)
    if not _is_file(entry):
        return None
    source = os.environ if env is None else env
    node = next((candidate for candidate in (path.parent / "node.exe",) if _is_file(candidate)), None)
    if node is None:
        resolved = resolve_cli_binary("node", env=source, is_windows=True)
        node = Path(resolved) if resolved else None
    if node is None or not _is_file(node):
        return None
    raw_flags = match.group("flags").strip()
    flags = [token.strip('"') for token in shlex.split(raw_flags, posix=False) if token.strip('"')] if raw_flags else []
    return [str(node), *flags, str(entry)]


def prepare_subprocess_command(
    cmd: Iterable[str | os.PathLike[str]],
    *,
    env: Mapping[str, str] | None = None,
    is_windows: bool | None = None,
) -> list[str]:
    """归一化 Windows 批处理入口，其他平台仅转换为字符串参数数组。"""
    parts = [str(value) for value in cmd]
    windows = is_windows_platform() if is_windows is None else bool(is_windows)
    if not windows or not parts:
        return parts
    if Path(parts[0]).suffix.lower() in {".cmd", ".bat"}:
        source = os.environ if env is None else env
        shim = resolve_npm_cmd_shim(parts[0], env=source, is_windows=True)
        if shim:
            return [*shim, *parts[1:]]
        comspec = source.get("COMSPEC") or os.environ.get("COMSPEC") or "cmd.exe"
        return [comspec, "/d", "/s", "/c", parts[0], *parts[1:]]
    return parts


def subprocess_creation_flags(*, interactive: bool = False, is_windows: bool | None = None) -> int:
    """Windows 后台进程不弹黑窗；交互终端保留 ConPTY 默认行为。"""
    windows = is_windows_platform() if is_windows is None else bool(is_windows)
    return 0x08000000 if windows and not interactive else 0


def subprocess_kwargs(*, interactive: bool = False, is_windows: bool | None = None) -> dict[str, Any]:
    """返回平台相关的子进程附加参数。"""
    flags = subprocess_creation_flags(interactive=interactive, is_windows=is_windows)
    return {"creationflags": flags} if flags else {}
