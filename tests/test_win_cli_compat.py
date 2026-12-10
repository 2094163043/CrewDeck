"""Windows 与桌面本机模式的命令行兼容回归测试。"""
from __future__ import annotations

import asyncio
import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from modules import cli_platform, config, engine_accounts as ea, pty_manager
from modules.cli_runners import ThreadRunManager
from modules.config import ENGINE_SPECS
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


PROJECT_ROOT = Path(__file__).resolve().parents[1]
WINDOWS_REQUIRED_ENV = (
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "SystemRoot", "SYSTEMROOT",
    "COMSPEC", "TEMP", "TMP", "WINDIR", "ProgramFiles", "ProgramData", "HOMEDRIVE", "HOMEPATH",
)


def _write_executable(path: Path, content: str = "#!/bin/sh\nexit 0\n") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(0o755)
    return path


def _npm_shim(entry: str, *, node_prefix: str = "%_prog%", flags: str = "") -> str:
    return (
        "@ECHO off\n"
        "SET dp0=%~dp0\n"
        f'"{node_prefix}" {flags} "{entry}" %*\n'
    )


@pytest.fixture
def windows_home(tmp_path, monkeypatch):
    user = tmp_path / "User"
    appdata = user / "AppData" / "Roaming"
    localappdata = user / "AppData" / "Local"
    npm_dir = appdata / "npm"
    local_bin = user / ".local" / "bin"
    programs = localappdata / "Programs"
    for directory in (npm_dir, local_bin, programs):
        directory.mkdir(parents=True)

    codex_entry = npm_dir / "node_modules" / "@openai" / "codex" / "bin" / "codex.js"
    codex_entry.parent.mkdir(parents=True)
    codex_entry.write_text("console.log('codex');\n", encoding="utf-8")
    codex_cmd = npm_dir / "codex.cmd"
    codex_cmd.write_text(_npm_shim(r"%~dp0\node_modules\@openai\codex\bin\codex.js"), encoding="utf-8")
    _write_executable(npm_dir / "node.exe")
    _write_executable(programs / "claude.exe")
    _write_executable(local_bin / "droid.exe")

    auth_files = {
        user / ".codex" / "auth.json": {"access_token": "test-only"},
        user / ".claude" / ".credentials.json": {"claudeAiOauth": {"accessToken": "test-only"}},
        user / ".factory" / "auth.json": {"token": "test-only"},
    }
    for path, payload in auth_files.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload), encoding="utf-8")

    windows_env = {
        "PATH": r"C:\Windows\System32;C:\Windows",
        "USERPROFILE": str(user),
        "APPDATA": str(appdata),
        "LOCALAPPDATA": str(localappdata),
        "SystemRoot": r"C:\Windows",
        "COMSPEC": r"C:\Windows\System32\cmd.exe",
    }
    real_windows_check = cli_platform.is_windows_platform
    monkeypatch.setattr(
        cli_platform, "is_windows_platform",
        lambda platform_name=None: True if platform_name is None else real_windows_check(platform_name),
    )
    monkeypatch.delenv("HOME", raising=False)
    for key, value in windows_env.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(config, "is_desktop_local_mode", lambda: True)
    monkeypatch.setattr(
        config, "get_default_cli_home",
        lambda: Path(os.environ.get("HUB_CLI_HOME_DIR") or os.environ["USERPROFILE"]),
    )
    return {
        "user": user,
        "appdata": appdata,
        "localappdata": localappdata,
        "npm_dir": npm_dir,
        "local_bin": local_bin,
        "programs": programs,
        "codex_cmd": codex_cmd,
        "codex_entry": codex_entry,
        "env": windows_env,
    }


def test_runner_env_keeps_windows_system_path_and_variables(windows_home):
    from modules.cli_runners import get_runner_user_env

    env, preexec = get_runner_user_env()
    assert preexec is None
    assert env["HOME"] == str(windows_home["user"])
    assert all(env.get(key) for key in WINDOWS_REQUIRED_ENV)
    assert env["PATH"].split(";")[:2] == [r"C:\Windows\System32", r"C:\Windows"]
    assert str(windows_home["appdata"] / "npm") in env["PATH"].split(";")
    assert str(windows_home["local_bin"]) in env["PATH"].split(";")
    assert str(windows_home["programs"]) in env["PATH"].split(";")
    assert "/usr/local/bin:/usr/bin:/bin" not in env["PATH"]


def test_windows_binary_resolution_prefers_native_exe(windows_home):
    env = windows_home["env"]
    assert cli_platform.resolve_cli_binary("codex", env=env, is_windows=True) == str(windows_home["codex_cmd"])
    assert cli_platform.resolve_cli_binary("droid", env=env, is_windows=True) == str(windows_home["local_bin"] / "droid.exe")
    assert cli_platform.resolve_cli_binary("claude", env=env, is_windows=True) == str(windows_home["programs"] / "claude.exe")
    (windows_home["programs"] / "claude.cmd").write_text("@echo off\n", encoding="utf-8")
    (windows_home["programs"] / "claude.bat").write_text("@echo off\n", encoding="utf-8")
    assert cli_platform.resolve_cli_binary("claude", env=env, is_windows=True).endswith("claude.exe")
    assert cli_platform.resolve_cli_binary("/definitely-missing/codex", env=env, is_windows=True) == str(windows_home["codex_cmd"])


@pytest.mark.parametrize("dp0", ["%dp0%", "%~dp0"])
def test_npm_cmd_shim_normalizes_node_entry(windows_home, dp0):
    entry = windows_home["codex_entry"]
    windows_home["codex_cmd"].write_text(
        _npm_shim(f"{dp0}\\node_modules\\@openai\\codex\\bin\\codex.js", flags="--no-warnings"),
        encoding="utf-8",
    )
    command = cli_platform.prepare_subprocess_command(
        [str(windows_home["codex_cmd"]), "login", "status"],
        env=windows_home["env"], is_windows=True,
    )
    assert command == [str(windows_home["npm_dir"] / "node.exe"), "--no-warnings", str(entry), "login", "status"]


def test_plain_cmd_fallback_and_creation_flags(windows_home):
    plain = windows_home["user"] / "plain.cmd"
    plain.write_text("@echo off\n", encoding="utf-8")
    command = cli_platform.prepare_subprocess_command([str(plain), "arg with space"], env=windows_home["env"], is_windows=True)
    assert command == [r"C:\Windows\System32\cmd.exe", "/d", "/s", "/c", str(plain), "arg with space"]
    assert cli_platform.subprocess_kwargs(is_windows=True) == {"creationflags": 0x08000000}
    assert cli_platform.subprocess_kwargs(interactive=True, is_windows=True) == {}
    assert cli_platform.prepare_subprocess_command(["git", "status"], is_windows=False) == ["git", "status"]


def test_refresh_preserves_custom_binary(windows_home, tmp_path):
    custom = _write_executable(tmp_path / "custom-claude")
    specs = {"claude": {"binary": str(custom), "login_cmd": "custom"}}
    cli_platform.refresh_engine_binaries(specs, env=windows_home["env"], home=windows_home["user"])
    assert specs["claude"]["binary"] == str(custom)


def test_refresh_upgrades_cmd_to_native_exe(windows_home, monkeypatch):
    codex_cmd = windows_home["codex_cmd"]
    specs = {"codex": {"binary": str(codex_cmd)}}
    monkeypatch.setattr(cli_platform, "_AUTO_RESOLVED_BINARIES", {"codex": str(codex_cmd)})
    codex_exe = _write_executable(windows_home["npm_dir"] / "codex.exe")
    cli_platform.refresh_engine_binaries(specs, env=windows_home["env"], home=windows_home["user"])
    assert specs["codex"]["binary"] == str(codex_exe)
    assert cli_platform._AUTO_RESOLVED_BINARIES["codex"] == str(codex_exe)


def test_engine_status_dynamic_discovery_and_subprocess_normalization(windows_home, monkeypatch):
    calls = []

    class FakeProcess:
        returncode = 0
        pid = 1234

        async def communicate(self):
            return b"", b""

    async def fake_exec(*command, **kwargs):
        calls.append((command, kwargs))
        if any("codex.js" in str(part) for part in command):
            output = b"Logged in"
        elif str(command[0]).endswith("claude.exe"):
            output = json.dumps({"loggedIn": True, "email": "test@example.com"}).encode()
        elif str(command[0]).endswith("droid.exe"):
            output = b"Available Models:\n  auto  Auto Model\n"
        else:
            output = b""
        process = FakeProcess()

        async def communicate():
            return output, b""

        process.communicate = communicate
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_exec)
    monkeypatch.setattr(cli_platform, "_AUTO_RESOLVED_BINARIES", {})
    for engine in ("droid", "codex", "claude", "kimi"):
        monkeypatch.setitem(ENGINE_SPECS, engine, {**ENGINE_SPECS[engine], "binary": engine})

    db = HubDatabase(windows_home["user"].parent / "status.db")
    runner = ThreadRunManager(db, LocalExitProxyRouter())
    try:
        statuses = asyncio.run(runner.inspect_engines_status(force=True))
        by_engine = {row["id"]: row for row in statuses}
        for engine in ("droid", "codex", "claude"):
            assert by_engine[engine]["installed"] is True
            assert by_engine[engine]["logged_in"] is True
        assert by_engine["codex"]["binary"] == str(windows_home["codex_cmd"])
        assert by_engine["droid"]["binary"].endswith("droid.exe")
        assert by_engine["claude"]["binary"].endswith("claude.exe")

        _write_executable(windows_home["user"] / "bin" / "kimi.exe")
        statuses = asyncio.run(runner.inspect_engines_status(force=True))
        assert next(row for row in statuses if row["id"] == "kimi")["installed"] is True
        refreshed = asyncio.run(runner._refresh_engines())
        assert {row["id"] for row in refreshed if row["id"] in {"droid", "codex", "claude"}} == {"droid", "codex", "claude"}

        assert calls
        for command, kwargs in calls:
            assert kwargs["env"]["HOME"] == str(windows_home["user"])
            assert kwargs["creationflags"] == 0x08000000
            assert "preexec_fn" not in kwargs
        assert any(any("codex.js" in str(part) for part in command) for command, _ in calls)
    finally:
        db.close()


def test_claude_json_oauth_account_is_valid_auth(windows_home):
    from modules import usage_core

    credentials = windows_home["user"] / ".claude" / ".credentials.json"
    credentials.unlink()
    assert usage_core.has_local_auth(windows_home["user"], "claude") is False
    (windows_home["user"] / ".claude.json").write_text('{"oauthAccount": {"email": "test@example.com"}}', encoding="utf-8")
    assert usage_core.has_local_auth(windows_home["user"], "claude") is True
    (windows_home["user"] / ".claude.json").write_text('{"oauthAccount": {}}', encoding="utf-8")
    assert usage_core.has_local_auth(windows_home["user"], "claude") is False


def test_desktop_runtime_root_and_cli_home_are_separate(tmp_path):
    app_root = tmp_path / "app"
    user_data = tmp_path / "user-data"
    user = tmp_path / "real-user"
    app_root.mkdir()
    user.mkdir()
    env = dict(os.environ, HUB_APP_ROOT=str(app_root), HUB_USER_DATA_DIR=str(user_data), USERPROFILE=str(user))
    env.pop("HUB_CLI_HOME_DIR", None)
    script = """
import datetime, ipaddress, json, os, re, secrets, shlex, shutil, socket, subprocess, sys
from pathlib import Path
from zoneinfo import ZoneInfo
sys.platform = 'win32'
from modules import config, engine_accounts as ea
assert config.DATA_DIR == Path(os.environ['HUB_USER_DATA_DIR']) / 'data'
assert ea.ROOT == Path(os.environ['HUB_USER_DATA_DIR']) / 'home' / '.engine-accounts'
assert config.get_default_cli_home() == Path(os.environ['USERPROFILE'])
override = Path(os.environ['USERPROFILE']) / 'override'
os.environ['HUB_CLI_HOME_DIR'] = str(override)
assert config.get_default_cli_home() == override.resolve()
"""
    result = subprocess.run([sys.executable, "-c", script], cwd=PROJECT_ROOT, env=env,
                            capture_output=True, text=True, timeout=20)
    assert result.returncode == 0, result.stderr


def test_linux_tailai_runtime_root_is_unchanged(tmp_path):
    app_root = tmp_path / "app"
    app_root.mkdir()
    env = dict(os.environ, HUB_APP_ROOT=str(app_root))
    env.pop("HUB_USER_DATA_DIR", None)
    env.pop("HUB_CLI_HOME_DIR", None)
    script = """
import os, sys
sys.platform = 'linux'
from modules import config
assert config.is_desktop_local_mode() is False
assert config.get_default_cli_home() == config.HOME_DIR
assert config._RUNTIME_ROOT == config.APP_ROOT
"""
    result = subprocess.run([sys.executable, "-c", script], cwd=PROJECT_ROOT, env=env,
                            capture_output=True, text=True, timeout=20)
    assert result.returncode == 0, result.stderr


def test_windows_pty_environment_and_shell_selection(windows_home, monkeypatch):
    router = LocalExitProxyRouter()
    session = pty_manager.InteractivePtySession(router, engine="codex")
    env = session._windows_environment()
    assert env["HOME"] == str(windows_home["user"])
    assert all(env.get(key) for key in WINDOWS_REQUIRED_ENV)

    pwsh = _write_executable(windows_home["user"] / "bin" / "pwsh.exe")
    assert session._windows_shell_command(env) == [str(pwsh), "-NoLogo"]
    pwsh.unlink()
    assert session._windows_shell_command(env) == [r"C:\Windows\System32\cmd.exe", "/d", "/q"]

    spawned = []
    monkeypatch.setattr(session, "_spawn_windows", lambda: spawned.append(True))
    session.spawn()
    assert spawned == [True]


def test_windows_pty_pipe_fallback_pumps_output(windows_home, monkeypatch):
    popen_calls = []

    class FakeProcess:
        def __init__(self):
            self.stdin = io.BytesIO()
            self.stdout = io.BytesIO(b"terminal-output")
            self.pid = 4321
            self.terminated = False

        def poll(self):
            return 0 if self.terminated else None

        def terminate(self):
            self.terminated = True

        def kill(self):
            self.terminated = True

        def wait(self, timeout=None):
            return 0

    def fake_popen(command, **kwargs):
        popen_calls.append((command, kwargs))
        return FakeProcess()

    monkeypatch.setitem(sys.modules, "winpty", None)
    monkeypatch.setattr(pty_manager.subprocess, "Popen", fake_popen)
    output = []
    session = pty_manager.InteractivePtySession(
        LocalExitProxyRouter(), engine="codex", output_callback=output.append,
    )

    async def scenario():
        env = session._windows_environment()
        expected_command = session._windows_shell_command(env)
        session._spawn_windows()
        await asyncio.wait_for(session._win_output_task, timeout=1)
        session.write("input\r")
        assert session._pipe_proc.stdin.getvalue() == b"input\r"
        session.close()
        return expected_command

    expected_command = asyncio.run(scenario())
    assert len(popen_calls) == 1
    command, kwargs = popen_calls[0]
    assert command == expected_command
    assert kwargs["env"]["HOME"] == str(windows_home["user"])
    assert all(kwargs["env"].get(key) for key in WINDOWS_REQUIRED_ENV)
    assert kwargs["creationflags"] != 0x08000000
    assert output == [b"terminal-output", b""]
