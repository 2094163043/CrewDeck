from __future__ import annotations

import asyncio
try:
    import fcntl
except ImportError:  # Windows 无 fcntl
    fcntl = None
import json
import os
try:
    import pty
except ImportError:  # Windows 无 pty
    pty = None
try:
    import pwd
except ImportError:  # Windows 无 pwd
    pwd = None
import re
import signal
import struct
import tempfile
import time
from pathlib import Path
from typing import Any

from . import engine_accounts as ea
from . import cli_platform
from .config import ENGINE_SPECS
from .exit_proxy import LocalExitProxyRouter

try:
    import fcntl
    import pty
    import pwd
    import termios
except ImportError:
    fcntl = pty = pwd = termios = None

ANSI_ESCAPE_RE = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))")
FIVE_HOUR_RE = re.compile(r"(?<!\d)(?:5[\s-]*(?:hours?|hrs?|h|小时)|five[\s-]*hours?)|rolling\s+window|滚动窗口", re.I)
WEEK_RE = re.compile(r"week|周|星期|7[\s-]*(?:days?|d|天)", re.I)
PERCENT_RE = re.compile(r"(?<![\d.\-])(\d+(?:\.\d+)?)\s*[%％]")
BAR_RE = re.compile(r"[█▓░▪▫●○■□▰▱]{2,}")


def _window_kind(label: str) -> str:
    if WEEK_RE.search(label):
        return "weekly"
    return "5h" if FIVE_HOUR_RE.search(label) else ""


def has_agy_five_hour(windows: list) -> bool:
    return any(isinstance(row, dict) and (row.get('window') or _window_kind(str(row.get('label')))) == '5h'
               and type(row.get('used_pct')) in (int, float) and 0 <= row['used_pct'] <= 100 for row in windows)


def _bucket_row(group_name: str, bucket: dict[str, Any]) -> dict[str, Any] | None:
    """把上游 bucket 转为展示行；未命中已知周期时保留原始标签与百分比。

    5h/weekly 命中时仍规范化为便于前端归类的 window 值；其他周期桶不再丢弃，
    直接透传上游 window/name/label、used_pct/remaining_pct 与重置信息。
    """
    raw_window = str(bucket.get("window") or bucket.get("name") or "").strip()
    label_raw = str(bucket.get("label") or "").strip()
    kind = _window_kind(raw_window) or _window_kind(label_raw)
    used = bucket.get("used_pct")
    if type(used) not in (int, float) or not 0 <= used <= 100:
        remain_pct = bucket.get("remaining_pct")
        if type(remain_pct) in (int, float) and 0 <= remain_pct <= 100:
            used = 100 - remain_pct
        else:
            fraction = bucket.get("remaining_fraction")
            used = (1 - fraction) * 100 if type(fraction) in (float, int) and 0 <= fraction <= 1 else None
    if used is None:
        return None
    used_pct = min(100.0, max(0.0, round(float(used), 1)))
    if kind:
        row: dict[str, Any] = {"label": f"{group_name} {kind}".strip(), "window": kind, "used_pct": used_pct}
    else:
        row = {
            "label": label_raw or str(bucket.get("name") or raw_window or f"{group_name} 配额").strip(),
            "used_pct": used_pct,
        }
        if raw_window:
            row["window"] = raw_window
        if bucket.get("name"):
            row["name"] = str(bucket["name"])
        if type(bucket.get("remaining_pct")) in (int, float):
            row["remaining_pct"] = bucket["remaining_pct"]
    reset = bucket.get("reset_at") or bucket.get("reset_time")
    # 满额时 CLI 可能返回 Unix 纪元占位值，不应显示为即将重置。
    if isinstance(reset, str) and reset and not reset.startswith("1970-01-01"):
        row["reset_at_iso"] = reset
        row["reset_at"] = reset
    elif type(reset) in (int, float) and reset > 0:
        row['reset_at'] = reset
    if bucket.get('reset_text'):
        row['reset_text'] = bucket['reset_text']
    return row


def _clean_tui_text(raw: str) -> str:
    txt = ANSI_ESCAPE_RE.sub(" ", re.sub(r"\x1b\[[\d;]*[HfE]", "\n", raw or ""))
    # Remove box drawing characters
    txt = re.sub(r"[─━│┃┌┍┎┏┐┑┒┓└┕┖┗┘┙┚┛├┝┞┟┠┣┤┥┦┧┨┫┬┭┮┯┰┱┲┳┴┵┶┷┸┹┺┻┼┽┾┿╀╁╂╃╄╅╆╇╈╉╊╋╭╮╯╰]", " ", txt)
    lines = []
    for ln in txt.splitlines():
        s = re.sub(r"\s+", " ", ln).strip()
        if s:
            lines.append(s)
    return "\n".join(lines)


def parse_agy_usage_output(raw_text: str) -> dict[str, Any]:
    """Extract structured quota windows and readable summary lines from AGY /usage output."""
    windows: list[dict[str, Any]] = []
    credits_val: str | None = None
    summary_lines: list[str] = []

    # Try JSON envelope first (from agy -p /usage --output-format json)
    stripped = (raw_text or "").strip()
    if stripped.startswith("{"):
        try:
            obj = json.loads(stripped)
            if isinstance(obj, dict):
                if obj.get("status") == "ERROR" or obj.get("error"):
                    err = str(obj.get("error") or "")
                    if "auth" in err.lower() or "login" in err.lower():
                        return {"ok": False, "auth_required": True, "error": "AGY CLI 尚未完成登录授权"}
                    return {"ok": False, "error": "AGY CLI 返回查询错误"}
                raw_text = str(obj.get("response") or "")
                groups = (obj.get("command") or {}).get("data", {}).get("groups", [])
                for group in groups:
                    if not isinstance(group, dict):
                        continue
                    for bucket in group.get("buckets", []):
                        if isinstance(bucket, dict) and (row := _bucket_row(str(group.get("name", "")), bucket)):
                            windows.append(row)
        except (ValueError, TypeError, AttributeError):
            if raw_text == stripped or raw_text.strip() == stripped:
                return {"ok": False, "error": "AGY CLI 输出不是有效的额度 JSON"}

    cleaned = _clean_tui_text(raw_text)
    low = cleaned.lower()
    if "authentication required" in low or "authentication failed" in low or "sign in with google" in low:
        return {"ok": False, "auth_required": True, "error": "AGY CLI 尚未登录，请先点击「一键登录」完成授权"}

    structured = bool(windows)
    pending_label = ""
    for ln in cleaned.splitlines():
        low_ln = ln.lower()
        # Extract credits if mentioned
        m_cred = re.search(r"(?:credits?|点数|余额)\s*[:：]?\s*([0-9][0-9,.]*)", ln, re.IGNORECASE)
        if m_cred and not credits_val:
            credits_val = m_cred.group(1)

        pct = PERCENT_RE.search(ln)
        bar = BAR_RE.search(ln)
        metric = bar or pct
        if not structured and metric:
            label = ln[:metric.start()].strip(" -|:：[/") or pending_label
            kind = _window_kind(label)
            remaining = bool(re.search(r"remain|left|剩余|可用", label + ' ' + ln, re.I))
            if not kind and remaining and re.fullmatch(r"[\w ./()+-]+", label) and not m_cred:
                kind = 'model'
            if label and kind:
                value = float(pct[1]) if pct else 100 * sum(c in '█▓▪●■▰' for c in bar[0]) / len(bar[0])
                if 0 <= value <= 100:
                    used = 100 - value if remaining or (bar and not pct and not re.search('used|已用', label + ln, re.I)) else value
                    row = {"label": label, "window": kind, "used_pct": round(used, 1)}
                    if row not in windows:
                        windows.append(row)
        reset = re.search(r'(?:resets?|刷新|重置)\s*[:：]?\s*(.+)', ln, re.I)
        if not structured and windows and reset and (metric or reset.start() == 0):
            windows[-1]['reset_text'] = reset[1].strip()
        pending_label = ln if not metric and _window_kind(ln) else ""

        if any(k in low_ln for k in ("gemini", "claude", "gpt", "quota", "limit", "reset", "credit", "weekly", "hour", "%")):
            if len(ln) <= 120 and ln not in summary_lines:
                summary_lines.append(ln)

    return {
        "ok": bool(windows or credits_val),
        "windows": windows,
        "credits": credits_val,
        "summary": " / ".join(summary_lines[:3]) if summary_lines else "",
    }


def valid_agy_model(model):
    value = model.strip() if isinstance(model, str) else ''
    return value if re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', value) else None


def _agy_command(model, *, headless):
    flags = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '10s'] if headless else []
    binary = cli_platform.resolve_cli_binary(ENGINE_SPECS['agy']['binary']) or ENGINE_SPECS['agy']['binary']
    return [binary, *flags, *(['--model', model] if model else [])]


_inflight = {}


async def probe_agy_quota_interactive(exit_router: LocalExitProxyRouter, home: Path, model: str | None = None) -> dict[str, Any]:
    key = (asyncio.get_running_loop(), home, valid_agy_model(model), id(exit_router))
    if key not in _inflight:
        task = asyncio.create_task(_probe(exit_router, home, model))
        _inflight[key] = task

        def finished(done):
            _inflight.pop(key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(finished)
    return await asyncio.shield(_inflight[key])


async def cancel_agy_quota_probes(exit_router: LocalExitProxyRouter) -> None:
    loop = asyncio.get_running_loop()
    tasks = [task for (owner_loop, _, _, router_id), task in _inflight.items()
             if owner_loop is loop and router_id == id(exit_router) and not task.done()]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def _reap(proc):
    if proc.returncode is not None:
        return
    for sig in (signal.SIGTERM, getattr(signal, 'SIGKILL', signal.SIGTERM)):
        try:
            if os.name == 'posix' and hasattr(os, 'killpg'):
                os.killpg(proc.pid, sig)
            else:
                proc.terminate() if sig == signal.SIGTERM else proc.kill()
        except ProcessLookupError:
            break
        except PermissionError:
            try:
                proc.terminate() if sig == signal.SIGTERM else proc.kill()
            except ProcessLookupError:
                break
        if sig == signal.SIGTERM:
            try:
                await asyncio.wait_for(proc.wait(), 0.35)
                return
            except asyncio.TimeoutError:
                pass
    try:
        await asyncio.wait_for(proc.wait(), 1.0)
    except asyncio.TimeoutError:
        pass


async def _reap_pty(pid):
    def signal_child(sig):
        try:
            if os.name == 'posix' and hasattr(os, 'killpg'):
                os.killpg(pid, sig)
            else:
                os.kill(pid, sig)
        except ProcessLookupError:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass

    try:
        signal_child(signal.SIGTERM)
        for _ in range(7):
            if os.waitpid(pid, os.WNOHANG)[0]:
                return
            await asyncio.sleep(0.05)
        signal_child(getattr(signal, 'SIGKILL', signal.SIGTERM))
        await asyncio.to_thread(os.waitpid, pid, 0)
    except ChildProcessError:
        pass


async def _probe(exit_router, home, model):
    # 使用仅探测进程可访问的临时空目录，避免扫描服务工作区与备份。
    uid = os.geteuid() if hasattr(os, 'geteuid') else os.getpid()
    with tempfile.TemporaryDirectory(prefix=f'tailai-agy-probe-{uid}-') as probe_cwd:
        return await _probe_in_directory(exit_router, home, model, probe_cwd)


async def _probe_in_directory(exit_router, home, model, probe_cwd):
    model = valid_agy_model(model)
    base_env = cli_platform.ensure_runner_env(os.environ.copy(), default_home=home)
    if home.parent == ea.ROOT / 'agy':
        ea.environment(base_env, 'agy', home.name)
    base_env["HOME"] = str(home)
    base_env["NO_COLOR"] = "1"
    env = exit_router.build_cli_env(base_env, ENGINE_SPECS["agy"]["default_exit"], pty_mode=False)

    preexec = None
    target_uid = target_gid = None
    try:
        if pwd is None:
            raise KeyError
        pw = pwd.getpwnam("tailai")
        env["USER"] = pw.pw_name
        env["LOGNAME"] = pw.pw_name
        if hasattr(os, 'geteuid') and os.geteuid() == 0:
            target_uid, target_gid = pw.pw_uid, pw.pw_gid
            os.chown(probe_cwd, target_uid, target_gid)

            def _drop() -> None:
                os.setgid(pw.pw_gid)
                os.setuid(pw.pw_uid)

            preexec = _drop
    except KeyError:
        pass

    # 第一步：优先用非交互模式查询 /usage。
    try:
        command = cli_platform.prepare_subprocess_command(_agy_command(model, headless=True), env=env)
        proc = await asyncio.create_subprocess_exec(
            *command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            env=env,
            cwd=probe_cwd,
            **({} if cli_platform.is_windows_platform() else {'preexec_fn': preexec, 'start_new_session': True}),
            **cli_platform.subprocess_kwargs(),
        )
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=11.5)
        except BaseException:
            await _reap(proc)
            raise
        raw_out = out.decode("utf-8", errors="replace")
        parsed = dict(parse_agy_usage_output(raw_out), queried_model=model)
        if parsed.get("auth_required"):
            return parsed
        # 上游返回码为 0 且解析出任意有效窗口或点数即采信，不再强制要求存在 5h 窗口。
        if proc.returncode == 0 and parsed.get("ok"):
            return parsed
    except Exception:
        pass

    if cli_platform.is_windows_platform():
        return dict(parse_agy_usage_output(''), queried_model=model)

    # 第二步：退回伪终端，捕获 /usage 面板。
    pty_env = exit_router.build_cli_env(base_env, ENGINE_SPECS["agy"]["default_exit"], pty_mode=False)
    pty_env["TERM"] = "xterm-256color"
    if pty is None or fcntl is None or termios is None or not hasattr(os, 'fork'):
        return {"ok": False, "auth_required": False, "queried_model": model,
                "error": "当前平台不支持 AGY 伪终端配额探测"}
    master_fd, slave_fd = pty.openpty()
    winsize = struct.pack("HHHH", 34, 110, 0, 0)
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, winsize)

    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            if master_fd > 2:
                os.close(master_fd)
            if target_gid is not None and target_uid is not None:
                os.setgid(target_gid)
                os.setuid(target_uid)
            os.chdir(probe_cwd)
            os.execvpe(_agy_command(model, headless=False)[0], _agy_command(model, headless=False), pty_env)
        except Exception:
            os._exit(1)

    os.close(slave_fd)
    fl = fcntl.fcntl(master_fd, fcntl.F_GETFL)
    fcntl.fcntl(master_fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)

    chunks: list[str] = []

    def _drain() -> None:
        while True:
            try:
                b = os.read(master_fd, 16384)
                if not b:
                    break
                chunks.append(b.decode("utf-8", errors="replace"))
            except BlockingIOError:
                break
            except OSError:
                break

    try:
        await asyncio.sleep(1.8)
        _drain()
        early = "".join(chunks).lower()
        if "sign in" in early or "accounts.google" in early or "authorization code" in early:
            return {"ok": False, "auth_required": True, "queried_model": model, "error": "AGY CLI 尚未完成登录，请先点击「一键登录」完成 Google 授权"}

        os.write(master_fd, b"/usage\r")
        await asyncio.sleep(2.4)
        _drain()
        os.write(master_fd, b"q\x1b/exit\r\x04\x04")
        await asyncio.sleep(0.4)
        _drain()
    finally:
        try:
            os.close(master_fd)
        except Exception:
            pass
        await _reap_pty(pid)

    full_txt = "".join(chunks)
    return dict(parse_agy_usage_output(full_txt), queried_model=model)
