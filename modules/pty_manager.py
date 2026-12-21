from __future__ import annotations

import asyncio
import codecs
import logging
import os
import re
import secrets
import shlex
import signal
import subprocess
import struct
import time
from collections import deque
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit, urlunsplit

from .cli_runners import strip_ansi
from . import engine_accounts as ea
from . import cli_platform
from .config import ENGINE_SPECS, WORKSPACES_ROOT
from .exit_proxy import LocalExitProxyRouter

try:
    import fcntl
    import pty
    import pwd
    import termios
except ImportError:
    fcntl = pty = pwd = termios = None

URL_RE = re.compile(r"https://[^\s<>\"'\x00-\x1f\x7f]+")
DEVICE_CODE_RE = re.compile(r"\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b")
# 内置受信任的登录授权域名，与历史白名单保持 100% 兼容。
_BUILTIN_AUTH_DOMAINS = (
    "openai.com",
    "anthropic.com",
    "claude.ai",
    "google.com",
    "antigravity.google",
    "accounts.google",
    "copilot.tencent.com",
    "codebuddy.cn",
    "workbuddy.cn",
    "workbuddy.ai",
    "codebuddy.ai",
    "copilot.qq.com",
    "kimi.com",
    "moonshot.cn",
    "moonshot.ai",
    "meta.com",
    "facebook.com",
    "wps.cn",
    "kdocs.cn",
)
# 运行时通过 set_extra_auth_domains() 追加的授权域名。
_EXTRA_AUTH_DOMAINS: set[str] = set()
# 单个域名标签：字母数字开头结尾，中间允许连字符，最长 63 字符。
_AUTH_LABEL_RE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\Z")
# 顶级域至少两个字母，拒绝数字、连字符与过短顶级域。
_AUTH_TLD_RE = re.compile(r"[a-z]{2,63}\Z")


def normalize_auth_domain(value: object) -> str:
    """校验并规范化扩展授权域名；拒绝协议、路径、通配符、空白与非法标签，非法输入返回空串。"""
    if not isinstance(value, str):
        return ""
    domain = value.strip().lower()
    if not domain or len(domain) > 253:
        return ""
    # 只允许域名标签字符，顺带拒绝协议（:）、路径（/）、通配符（*）与端口。
    if any(char not in "abcdefghijklmnopqrstuvwxyz0123456789.-" for char in domain):
        return ""
    labels = domain.split(".")
    if len(labels) < 2 or any(not _AUTH_LABEL_RE.fullmatch(label) for label in labels):
        return ""
    if not _AUTH_TLD_RE.fullmatch(labels[-1]):
        return ""
    return domain


def set_extra_auth_domains(domains) -> tuple[str, ...]:
    """覆盖运行时追加的授权域名；兼容逗号分隔字符串或字符串集合，任一非法条目都会拒绝整个设置。"""
    if isinstance(domains, str):
        items = domains.split(",")
    else:
        try:
            items = list(domains or ())
        except TypeError as exc:
            raise ValueError("授权域名必须是逗号分隔字符串或字符串集合") from exc
    normalized: set[str] = set()
    for item in items:
        text = str(item).strip()
        if not text:
            continue
        domain = normalize_auth_domain(text)
        if not domain:
            raise ValueError(f"非法的授权域名：{text}")
        normalized.add(domain)
    _EXTRA_AUTH_DOMAINS.clear()
    _EXTRA_AUTH_DOMAINS.update(normalized)
    return get_extra_auth_domains()


def get_extra_auth_domains() -> tuple[str, ...]:
    """返回当前生效的扩展授权域名（环境变量 HUB_AUTH_URL_DOMAINS + 运行时注册，去重排序）。"""
    domains = set(_EXTRA_AUTH_DOMAINS)
    for part in os.environ.get("HUB_AUTH_URL_DOMAINS", "").split(","):
        domain = normalize_auth_domain(part)
        if domain:
            domains.add(domain)
    return tuple(sorted(domains))


# 匹配 muse login 输出的设备授权提示行后跟随的 6~12 位大写字母数字验证码（兼容有无连字符）
MUSE_PROMPT_CODE_RE = re.compile(
    r"(?i:Confirm this code matches|Enter this code)\s*:\s*([A-Z0-9]+(?:-[A-Z0-9]+)*)(?=[\s.,);\]\r\n])"
)
CHARSET_ESC_RE = re.compile(r"\x1b\([0-9A-Za-z]")
OSC_END = re.compile(r"\x07|\x1b\\")
AUTH_WINDOW = 16384


# 国际站 WorkBuddy 授权链接改写：仅替换被污染的两个主机名，其余部分原样保留。
_WORKBUDDY_INTL_HOSTS = ("www.codebuddy.ai", "codebuddy.ai")
_WORKBUDDY_INTL_TARGET_HOST = "www.workbuddy.ai"


def rewrite_workbuddy_auth_url(url: str, engine: str = "") -> str:
    """将国际站 WorkBuddy 授权链接主机改为 www.workbuddy.ai，完整保留协议、路径与查询参数。"""
    # 仅在明确为 WorkBuddy 引擎时重写，空引擎或其他引擎一律原样返回。
    if str(engine or "").strip().lower() not in ("workbuddy", "workbuddy_intl", "workbuddy-intl", "wb", "wb-intl"):
        return url
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower().rstrip(".")
    except ValueError:
        return url
    if host not in _WORKBUDDY_INTL_HOSTS:
        return url
    netloc = _WORKBUDDY_INTL_TARGET_HOST
    if parts.port:
        netloc += f":{parts.port}"
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))


def _ext_login_policy(engine: str) -> dict[str, Any]:
    """读取 ext:<slug> 外部 CLI 的已发现可执行文件与登录白名单元数据。"""
    cli_id = engine.split(':', 1)[1]
    row: dict[str, Any] | None = None
    try:
        from . import cli_discovery as cd
        try:
            result = cd.scan_discovered_clis(None)
            for item in result.get("items", []) + result.get("custom_clis", []):
                if item.get("id") == cli_id:
                    row = dict(item)
                    break
        except Exception:
            row = None
        if row is None:
            row = next((dict(item) for item in cd.CLI_CATALOG if item.get("id") == cli_id), None)
            if row is not None:
                for name in row.get("binaries") or []:
                    resolved = cd._resolve_binary(name, cd._search_dirs(None))
                    if resolved:
                        row["binary_path"] = resolved
                        break
    except Exception:
        row = None
    if row is None:
        return {}
    raw_login = row.get("login_args", row.get("login_cmd"))
    if isinstance(raw_login, (list, tuple)):
        login_args = [str(x) for x in raw_login]
    elif isinstance(raw_login, str) and raw_login.strip():
        try:
            tokens = shlex.split(raw_login)
        except ValueError:
            return {}
        login_args = tokens[1:] if len(tokens) > 1 else []
    else:
        login_args = []
    raw_status = row.get("status_args", row.get("status_cmd"))
    if isinstance(raw_status, (list, tuple)):
        status_args = [str(x) for x in raw_status]
    elif isinstance(raw_status, str) and raw_status.strip():
        try:
            status_args = shlex.split(raw_status)
        except ValueError:
            status_args = raw_status.split()
    else:
        status_args = []
    names: set[str] = set()
    binary = str(row.get("binary_path") or row.get("binary") or "").strip()
    if binary:
        names.add(binary)
        names.add(os.path.basename(binary))
        try:
            real = os.path.realpath(binary)
            names.add(real)
            names.add(os.path.basename(real))
        except OSError:
            pass
    for candidate in row.get("binaries") or []:
        text = str(candidate or "").strip()
        if text:
            names.add(text)
            names.add(os.path.basename(text))
    return {
        "names": names,
        "login_args": login_args,
        "status_args": status_args,
        "config_dir_flag": str(row.get("config_dir_flag") or "").strip(),
    }


def _ext_command_args_allowed(args: list[str], policy: dict[str, Any]) -> bool:
    """校验外部 CLI 登录参数仅命中声明的 login/status/--config-dir 白名单。"""
    if not args:
        return True
    login_args = policy.get("login_args") or []
    status_args = policy.get("status_args") or []
    if login_args and args == login_args:
        return True
    if status_args and args == status_args:
        return True
    flag = str(policy.get("config_dir_flag") or "").strip()
    if flag:
        if args[0] == flag and len(args) >= 2:
            value = args[1]
            rest = args[2:]
            if value and not value.startswith("-") and (
                not rest or (login_args and rest == login_args) or (status_args and rest == status_args)
            ):
                return True
        if args[0].startswith(flag + "="):
            value = args[0][len(flag) + 1:]
            rest = args[1:]
            if value and (
                not rest or (login_args and rest == login_args) or (status_args and rest == status_args)
            ):
                return True
    return False


def valid_embedded_login(engine, command):
    """校验内嵌终端初始命令：放行各引擎声明的登录与查额度命令，拒绝任意注入。"""
    command = str(command or '').strip()
    if engine == 'deepseek':
        # DeepSeek Harness 仅放行专用凭据配置脚本与只读诊断命令。
        return command in ('/data/apps/crewdeck-hub/bin/dsh-auth', '/data/apps/tail-ai-hub/bin/dsh-auth', 'dsh --version', 'dsh web --no-open')
    if engine == 'pi':
        return command in ('pi', 'pi --list-models') or bool(re.fullmatch(r'pi auth login [a-zA-Z0-9][a-zA-Z0-9._-]*', command))
    if isinstance(engine, str) and engine.startswith('ext:'):
        if not ea.is_discovered_engine(engine):
            return False
        # 拒绝管道、分号、重定向、命令替换等 shell 元字符。
        if re.search(r"[|;&><`\n\r\x00]", command) or '$(' in command or '${' in command:
            return False
        try:
            tokens = shlex.split(command)
        except ValueError:
            return False
        if not tokens:
            return True
        policy = _ext_login_policy(engine)
        names = policy.get("names") or set()
        first = tokens[0]
        if first not in names and os.path.basename(first) not in names:
            return False
        return _ext_command_args_allowed(tokens[1:], policy)
    spec = ENGINE_SPECS.get(engine)
    if not isinstance(spec, dict):
        # 未指定引擎保持原有宽松放行，避免破坏通用终端与自定义入口。
        return True
    if not command:
        return True
    allowed: set[str] = set()
    login_cmd = str(spec.get('login_cmd') or '').strip()
    if login_cmd:
        allowed.add(login_cmd)
    usage_tui = spec.get('usage_tui')
    if isinstance(usage_tui, dict):
        template = str(usage_tui.get('cmd') or '').strip()
        if template:
            binary = str(spec.get('binary') or '').strip()
            binary_variants = {binary} if binary else set()
            if binary:
                binary_variants.add(shlex.quote(binary))
            if login_cmd:
                binary_variants.add(login_cmd)
            for variant in binary_variants:
                allowed.add(template.replace('{binary}', variant).replace('{login_cmd}', login_cmd).strip())
            if login_cmd:
                allowed.add(template.replace('{binary}', login_cmd).replace('{login_cmd}', login_cmd).strip())
    return command in allowed


class InteractivePtySession:
    """Single interactive PTY session attached to a WebSocket for CLI login & live TUI."""

    def __init__(
        self,
        exit_router: LocalExitProxyRouter,
        initial_cmd: str = "",
        cwd: str | None = None,
        cols: int = 100,
        rows: int = 28,
        engine: str = "", account: str = ea.DEFAULT,
        output_callback: Callable[[bytes], None] | None = None,
        exit_id: str | None = None,
    ) -> None:
        self.engine, self.account = engine, account
        self.exit_id = str(exit_id or '').strip() or None
        self.exit_router = exit_router
        self.initial_cmd = initial_cmd.strip()
        self.cwd = cwd or str(WORKSPACES_ROOT / "default")
        self.cols = max(40, min(cols, 300))
        self.rows = max(12, min(rows, 120))
        self.master_fd: int | None = None
        self.pid: int | None = None
        self.output_callback = output_callback
        self._win_pty = None
        self._pipe_proc: subprocess.Popen | None = None
        self._win_output_task: asyncio.Task | None = None
        self._closed = False
        self._auth_tail = ""
        self._auth_code_ctx = ""
        self._auth_osc: str | None = None
        self._auth_skip_osc = False
        self._auth_label = False
        self._auth_escape = ""
        self._auth_last: dict[str, str] = {}

    def _build_cli_env(self, env: dict[str, str]) -> dict[str, str]:
        """显式账号出口走独立代理认证；未指定时保持原 pty_active 兼容路径。"""
        if self.exit_id:
            return self.exit_router.build_cli_env(env, self.exit_id, pty_mode=False)
        return self.exit_router.build_cli_env(env, self.exit_router.pty_exit_id, pty_mode=True)

    @staticmethod
    def _reap_zombies() -> None:
        if pty is None:
            return
        while True:
            try:
                wpid, _ = os.waitpid(-1, os.WNOHANG)
                if wpid <= 0:
                    break
            except ChildProcessError:
                break
            except Exception:
                break

    def spawn(self) -> None:
        if cli_platform.is_windows_platform():
            self._spawn_windows()
            return
        self._reap_zombies()
        master_fd, slave_fd = pty.openpty()
        self._set_winsize(slave_fd, self.rows, self.cols)

        env = cli_platform.ensure_runner_env(os.environ.copy(), default_home=ea._default_home(self.engine))
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env["LANG"] = "en_US.UTF-8"
        env.setdefault("BROWSER", "/bin/true")
        env = self._build_cli_env(env)

        target_uid: int | None = None
        target_gid: int | None = None
        try:
            pw = pwd.getpwnam("tailai")
            env["HOME"] = pw.pw_dir
            env["USER"] = pw.pw_name
            env["LOGNAME"] = pw.pw_name
            if os.geteuid() == 0:
                target_uid, target_gid = pw.pw_uid, pw.pw_gid
        except KeyError:
            env["HOME"] = str(ea._default_home(self.engine))

        env = cli_platform.ensure_runner_env(env, default_home=env.get('HOME'))

        ea.environment(env, self.engine, self.account)
        os.makedirs(self.cwd, exist_ok=True)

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
                os.chdir(self.cwd)
                env.setdefault("PS1", "bash-5.1$ ")
                os.execvpe("/bin/bash", ["/bin/bash", "--noprofile", "--norc", "-i"], env)
            except Exception:
                os._exit(1)

        os.close(slave_fd)
        fl = fcntl.fcntl(master_fd, fcntl.F_GETFL)
        fcntl.fcntl(master_fd, fcntl.F_SETFL, fl | getattr(os, 'O_NONBLOCK', 0))
        self.master_fd = master_fd
        self.pid = pid

        if self.initial_cmd:
            os.write(master_fd, (self.initial_cmd + "\n").encode("utf-8"))

    @staticmethod
    def _windows_shell_command(env: dict[str, str]) -> list[str]:
        """优先使用 PowerShell，其次回退到系统命令解释器。"""
        for name, args in (("pwsh", ["-NoLogo"]), ("powershell.exe", ["-NoLogo"])):
            resolved = cli_platform.resolve_cli_binary(name, env=env)
            if resolved:
                return [resolved, *args]
        return [env.get("COMSPEC") or os.environ.get("COMSPEC") or "cmd.exe", "/d", "/q"]

    def _windows_environment(self) -> dict[str, str]:
        """构造 Windows 交互终端环境，确保账号槽位与系统变量完整。"""
        env = cli_platform.ensure_runner_env(
            os.environ.copy(), default_home=ea._default_home(self.engine),
        )
        env.update(TERM="xterm-256color", COLORTERM="truecolor")
        env = self._build_cli_env(env)
        return ea.environment(env, self.engine, self.account)

    def _spawn_windows(self) -> None:
        """优先使用 winpty，缺失或启动失败时回退到普通管道。"""
        env = self._windows_environment()
        os.makedirs(self.cwd, exist_ok=True)
        command = self._windows_shell_command(env)
        try:
            from winpty import PtyProcess
        except ImportError:
            PtyProcess = None
        if PtyProcess is not None:
            try:
                self._win_pty = PtyProcess.spawn(
                    command, dimensions=(self.rows, self.cols), cwd=self.cwd, env=env,
                )
            except Exception:
                self._win_pty = None
        if self._win_pty is None:
            self._pipe_proc = subprocess.Popen(
                command, cwd=self.cwd, env=env, stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
            )
            self.pid = self._pipe_proc.pid
        else:
            self.pid = getattr(self._win_pty, "pid", None)
        if self.initial_cmd:
            self.write(self.initial_cmd + "\n")
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            pass
        else:
            self._win_output_task = loop.create_task(self._pump_windows_output())

    async def _pump_windows_output(self) -> None:
        """后台读取 Windows 终端输出，避免 Proactor 使用 add_reader。"""
        try:
            while not self._closed:
                if self._win_pty is not None:
                    chunk = await asyncio.to_thread(self._win_pty.read, 4096)
                    if isinstance(chunk, str):
                        chunk = chunk.encode("utf-8", errors="replace")
                elif self._pipe_proc is not None and self._pipe_proc.stdout is not None:
                    chunk = await asyncio.to_thread(self._pipe_proc.stdout.read, 4096)
                else:
                    break
                if not chunk:
                    break
                if self.output_callback is not None:
                    self.output_callback(chunk)
        except (OSError, ValueError, EOFError):
            pass
        finally:
            if self.output_callback is not None and not self._closed:
                self.output_callback(b"")
    @staticmethod
    def _set_winsize(fd: int, rows: int, cols: int) -> None:
        if termios is None:
            return
        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)

    def resize(self, rows: int, cols: int) -> None:
        if (self.master_fd is not None or self._win_pty is not None or self._pipe_proc is not None) and not self._closed:
            self.rows = max(10, min(int(rows), 150))
            self.cols = max(30, min(int(cols), 320))
            if self._win_pty is not None:
                try:
                    self._win_pty.setwinsize(self.rows, self.cols)
                except Exception:
                    pass
                return
            if self._pipe_proc is not None:
                return
            try:
                self._set_winsize(self.master_fd, self.rows, self.cols)
            except Exception:
                pass

    def write(self, data: str | bytes) -> None:
        if (self.master_fd is None and self._win_pty is None and self._pipe_proc is None) or self._closed:
            return
        raw = data.encode("utf-8") if isinstance(data, str) else data
        try:
            if self._win_pty is not None:
                self._win_pty.write(raw.decode("utf-8", errors="replace"))
            elif self._pipe_proc is not None and self._pipe_proc.stdin is not None:
                self._pipe_proc.stdin.write(raw)
                self._pipe_proc.stdin.flush()
            else:
                os.write(self.master_fd, raw)
        except Exception:
            pass

    @staticmethod
    def _valid_auth_url(url: str) -> bool:
        # 核心内置域名 + 环境变量与运行时扩展的域名。
        allowed_domains = _BUILTIN_AUTH_DOMAINS + get_extra_auth_domains()
        blocked_substrings = ("/docs", "/help", "/changelog", "/privacy", "/terms", "moonshotai.github.io")

        try:
            parts = urlsplit(url)
            host = parts.hostname or ""
        except ValueError:
            return False
        if any(word in url.lower() for word in blocked_substrings):
            return False
        if host == "accounts.google.com" and parts.path.startswith("/o/oauth2/"):
            params = parse_qs(parts.query)
            if not {"client_id", "redirect_uri", "response_type"} <= params.keys():
                return False
        return any(host == domain or host.endswith("." + domain) for domain in allowed_domains) or (
            host == "github.com" and parts.path.startswith("/login")
        )

    def _auth_plain(self, text: str, hints: dict[str, str]) -> None:
        raw_new = text
        text = self._auth_tail + text
        clean = CHARSET_ESC_RE.sub("", strip_ansi(text))
        for match in URL_RE.finditer(clean):
            url = match[0].rstrip(".,);]")
            # 分片末尾的句点也可能在域名中间，等下一片确认链接边界。
            if match.end() == len(clean):
                continue
            if self._valid_auth_url(url):
                hints["url"] = rewrite_workbuddy_auth_url(url, self.engine)
        for match in DEVICE_CODE_RE.finditer(clean):
            if match.end() < len(clean) and not match[0].startswith(("HTTP", "UTF")):
                hints["code"] = match[0]
        # 独立维护跨分片的短上下文窗口，支持识别 muse login 换行输出的 6~12 位无连字符/有连字符设备码
        code_window = (self._auth_code_ctx + CHARSET_ESC_RE.sub("", strip_ansi(raw_new)))[-320:]
        for match in MUSE_PROMPT_CODE_RE.finditer(code_window):
            cand = match.group(1)
            alnum_len = len(cand.replace("-", ""))
            if 6 <= alnum_len <= 12 and not cand.startswith(("HTTP", "UTF")):
                hints["code"] = cand
        self._auth_code_ctx = code_window[-192:]
        tail = text[-AUTH_WINDOW:]
        self._auth_tail = tail.rsplit(None, 1)[-1] if tail and not tail[-1].isspace() else ""

    def extract_auth_hints(self, chunk_text: str) -> dict[str, str] | None:
        text = self._auth_escape + chunk_text
        self._auth_escape = ""
        hints: dict[str, str] = {}
        osc_url = ""
        while text:
            if self._auth_osc is not None:
                # OSC 8 的目标和结束符都可能跨片，收齐后再解析，不取显示文字。
                end = OSC_END.search(text)
                if not end and text.endswith("\x1b"):
                    text, self._auth_escape = text[:-1], "\x1b"
                payload = text[:end.start()] if end else text
                if len(self._auth_osc) + len(payload) > AUTH_WINDOW:
                    self._auth_skip_osc = True
                if not self._auth_skip_osc:
                    self._auth_osc += payload
                if not end:
                    break
                if not self._auth_skip_osc:
                    fields = self._auth_osc.split(";", 2)
                    if len(fields) == 3 and fields[0] == "8":
                        target = fields[2]
                        self._auth_label = bool(target)
                        if URL_RE.fullmatch(target) and self._valid_auth_url(target):
                            osc_url = rewrite_workbuddy_auth_url(target, self.engine)
                self._auth_osc, self._auth_skip_osc = None, False
                text = text[end.end():]
            else:
                plain, opener, text = text.partition("\x1b]")
                if not opener and plain.endswith("\x1b"):
                    plain, self._auth_escape = plain[:-1], "\x1b"
                if not self._auth_label:
                    self._auth_plain(plain + (" " if opener else ""), hints)
                if opener:
                    self._auth_osc = ""
        if osc_url:
            hints["url"] = osc_url
        if "url" in hints and self._auth_last.get("url", "").startswith(hints["url"]):
            del hints["url"]
        updated = self._auth_last | hints
        if updated != self._auth_last:
            self._auth_last = updated
            return updated.copy()
        return None

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._win_output_task is not None:
            self._win_output_task.cancel()
            self._win_output_task = None
        if self._win_pty is not None:
            try:
                self._win_pty.close()
            except Exception:
                pass
            self._win_pty = None
            self.pid = None
        if self._pipe_proc is not None:
            try:
                if self._pipe_proc.stdin is not None:
                    self._pipe_proc.stdin.close()
            except Exception:
                pass
            try:
                if self._pipe_proc.poll() is None:
                    self._pipe_proc.terminate()
                self._pipe_proc.wait(timeout=0.5)
            except Exception:
                try:
                    self._pipe_proc.kill()
                    self._pipe_proc.wait(timeout=0.5)
                except Exception:
                    pass
            try:
                if self._pipe_proc.stdout is not None:
                    self._pipe_proc.stdout.close()
            except Exception:
                pass
            self._pipe_proc = None
            self.pid = None
        if self.master_fd is not None:
            try:
                os.close(self.master_fd)
            except Exception:
                pass
            self.master_fd = None
        if self.pid is not None:
            try:
                os.killpg(os.getpgid(self.pid), signal.SIGTERM)
            except Exception:
                try:
                    os.kill(self.pid, signal.SIGTERM)
                except Exception:
                    pass
            try:
                os.waitpid(self.pid, os.WNOHANG)
            except Exception:
                pass
            self.pid = None
        self._reap_zombies()
        try:
            loop = asyncio.get_running_loop()
            loop.call_later(0.25, self._reap_zombies)
        except RuntimeError:
            pass


# 持久化多终端 PTY 会话池默认配置（支持环境变量覆盖）。
DEFAULT_PTY_MAX_SESSIONS = 6
MIN_PTY_MAX_SESSIONS = 1
MAX_PTY_MAX_SESSIONS = 20
DEFAULT_PTY_DETACHED_TTL_SECONDS = 1800.0
DEFAULT_PTY_EXITED_TTL_SECONDS = 300.0
DEFAULT_PTY_SCROLLBACK_BYTES = 256 * 1024
DEFAULT_PTY_SUBSCRIBER_QUEUE_SIZE = 512
DEFAULT_PTY_JANITOR_INTERVAL_SECONDS = 60.0
DEFAULT_PTY_TITLE_MAX_LEN = 32


class PtyCapacityError(RuntimeError):
    """持久化终端数量已达到池容量上限。"""


def _read_env_int(name: str, default: int, *, minimum: int, maximum: int) -> int:
    """读取整型环境变量并钳制在安全范围内；空值或非法值回退默认。"""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return max(minimum, min(default, maximum))
    try:
        value = int(raw)
    except ValueError:
        logging.warning("%s=%r 非法，回退默认值 %d", name, raw, default)
        value = default
    return max(minimum, min(value, maximum))


def _read_env_float(name: str, default: float, *, minimum: float = 0.0) -> float:
    """读取浮点型环境变量并校验下限；空值或非法值回退默认。"""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return max(minimum, default)
    try:
        value = float(raw)
    except ValueError:
        logging.warning("%s=%r 非法，回退默认值 %.0f", name, raw, default)
        return max(minimum, default)
    if value < minimum:
        logging.warning("%s=%r 小于下限 %.0f，回退默认值 %.0f", name, raw, minimum, default)
        return max(minimum, default)
    return value


def sanitize_pty_title(title: str | None, *, max_len: int = DEFAULT_PTY_TITLE_MAX_LEN) -> str:
    """规范化终端标题：去除控制字符与首尾空白，并按上限截断。"""
    if not isinstance(title, str):
        return ""
    cleaned = "".join(ch if ch.isprintable() else " " for ch in title)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned[:max_len].strip()


def _enqueue_drop_oldest(
    queue: asyncio.Queue[dict[str, Any] | None],
    item: dict[str, Any] | None,
) -> None:
    """向有界订阅队列写入事件；队列满时丢弃最旧块，绝不阻塞 PTY 读取循环。"""
    while queue.full():
        try:
            queue.get_nowait()
        except asyncio.QueueEmpty:
            break
    try:
        queue.put_nowait(item)
    except asyncio.QueueFull:
        pass


class ManagedPtySession:
    """对单个持久化 InteractivePtySession 的托管封装：持续读取、环形缓冲、多路广播与状态快照。"""

    def __init__(
        self,
        session_id: str,
        session: InteractivePtySession,
        *,
        title: str = "",
        cwd: str = "",
        engine: str = "",
        account: str = ea.DEFAULT,
        exit_id: str = "",
        cols: int = 100,
        rows: int = 28,
        scrollback_bytes: int = DEFAULT_PTY_SCROLLBACK_BYTES,
        subscriber_queue_size: int = DEFAULT_PTY_SUBSCRIBER_QUEUE_SIZE,
    ) -> None:
        now = time.time()
        self.session_id = session_id
        self.session = session
        self.title = sanitize_pty_title(title) or session_id
        self.cwd = str(cwd or getattr(session, "cwd", "") or str(WORKSPACES_ROOT / "default"))
        self.engine = str(engine or "")
        self.account = str(account or ea.DEFAULT)
        self.exit_id = str(exit_id or "")
        self._cols = int(getattr(session, "cols", cols))
        self._rows = int(getattr(session, "rows", rows))
        self.scrollback_limit = max(0, int(scrollback_bytes))
        self.subscriber_queue_size = max(1, int(subscriber_queue_size))

        self.alive = True
        self.created_at = now
        self.last_active_at = now
        self.detached_at: float | None = now
        self.exited_at: float | None = None
        self.seq = 0
        self.auth_hints: dict[str, str] = {}

        self._decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self._scrollback: deque[tuple[str, int]] = deque()
        self._scrollback_bytes = 0
        self._subscribers: set[asyncio.Queue[dict[str, Any] | None]] = set()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._reader_fd: int | None = None
        self._exit_emitted = False
        self._destroyed = False

    @property
    def attached_count(self) -> int:
        return len(self._subscribers)

    @property
    def is_destroyed(self) -> bool:
        return self._destroyed

    @property
    def cols(self) -> int:
        return int(getattr(self.session, "cols", self._cols))

    @property
    def rows(self) -> int:
        return int(getattr(self.session, "rows", self._rows))

    @property
    def scrollback_bytes(self) -> int:
        return self._scrollback_bytes

    def get_scrollback(self) -> str:
        """返回当前环形缓冲中保留的完整 UTF-8 历史输出文本。"""
        if not self._scrollback:
            return ""
        return "".join(chunk for chunk, _ in self._scrollback)

    def to_summary(self) -> dict[str, Any]:
        """返回供 REST API 与 WebSocket 握手使用的会话摘要字典。"""
        return {
            "session_id": self.session_id,
            "title": self.title,
            "cwd": self.cwd,
            "engine": self.engine,
            "account": self.account,
            "exit_id": self.exit_id,
            "cols": self.cols,
            "rows": self.rows,
            "alive": self.alive,
            "attached_count": self.attached_count,
            "created_at": self.created_at,
            "last_active_at": self.last_active_at,
            "detached_at": self.detached_at,
            "seq": self.seq,
            "auth_hints": dict(self.auth_hints),
        }

    def start(self) -> None:
        """在当前事件循环上注册 PTY master_fd 持续读取（Windows 由 output_callback 驱动）。"""
        self._remove_reader()
        if cli_platform.is_windows_platform():
            return
        fd = getattr(self.session, "master_fd", None)
        if fd is None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._loop = loop
        self._reader_fd = fd
        loop.add_reader(fd, self._on_pty_readable)

    def _remove_reader(self) -> None:
        loop = self._loop
        fd = self._reader_fd
        self._loop = None
        self._reader_fd = None
        if loop is not None and fd is not None:
            try:
                loop.remove_reader(fd)
            except Exception:
                pass

    def _broadcast(self, event: dict[str, Any] | None) -> None:
        for queue in tuple(self._subscribers):
            _enqueue_drop_oldest(queue, event)

    def _append_text(
        self,
        text: str,
        *,
        extract_hints: bool,
        broadcast: bool,
    ) -> dict[str, str] | None:
        if not text:
            return None
        encoded = text.encode("utf-8")
        encoded_len = len(encoded)
        if self.scrollback_limit > 0:
            if encoded_len > self.scrollback_limit:
                # 单个输出块即超过上限时，保留尾部并按 UTF-8 边界对齐，防止清空或损坏字符。
                text = encoded[-self.scrollback_limit:].decode("utf-8", errors="ignore")
                if not text:
                    return None
                encoded_len = len(text.encode("utf-8"))
                self._scrollback.clear()
                self._scrollback_bytes = 0
            self._scrollback.append((text, encoded_len))
            self._scrollback_bytes += encoded_len
            while self._scrollback_bytes > self.scrollback_limit and self._scrollback:
                _, oldest_len = self._scrollback.popleft()
                self._scrollback_bytes -= oldest_len
        self.seq += 1
        self.last_active_at = time.time()
        if broadcast:
            self._broadcast({"type": "output", "data": text, "seq": self.seq})
        if not extract_hints:
            return None
        try:
            hints = self.session.extract_auth_hints(text)
        except Exception:
            hints = None
        if hints:
            self.auth_hints = dict(hints)
            if broadcast:
                self._broadcast({"type": "auth_helper", **self.auth_hints})
        return hints

    def append_system_text(self, text: str, *, broadcast: bool = True) -> None:
        """写入系统提示文本（如欢迎 banner 或出口探测告警），不触发授权提示解析。"""
        if not text:
            return
        self._append_text(text, extract_hints=False, broadcast=broadcast)

    def feed_output_bytes(self, chunk: bytes) -> None:
        """消费原始 PTY 输出字节流（供 Linux reader 与 Windows output_callback 复用）。"""
        if self._destroyed:
            return
        if not chunk:
            self._handle_eof()
            return
        text = self._decoder.decode(chunk)
        if text:
            self._append_text(text, extract_hints=True, broadcast=True)

    def _on_pty_readable(self) -> None:
        if self._destroyed:
            self._remove_reader()
            return
        fd = getattr(self.session, "master_fd", None)
        if fd is None:
            self._handle_eof()
            return
        try:
            chunk = os.read(fd, 16384)
        except BlockingIOError:
            return
        except OSError:
            self._handle_eof()
            return
        if not chunk:
            self._handle_eof()
            return
        self.feed_output_bytes(chunk)

    def _handle_eof(self) -> None:
        """子进程退出或管道 EOF：冲刷解码尾部、标记已退出并释放底层 fd，但保留会话供回放。"""
        self._remove_reader()
        if not self.alive:
            return
        tail = self._decoder.decode(b"", final=True)
        if tail:
            self._append_text(tail, extract_hints=True, broadcast=True)
        now = time.time()
        self.alive = False
        self.exited_at = now
        self.last_active_at = now
        try:
            self.session.close()
        except Exception:
            pass
        if not self._exit_emitted:
            self._exit_emitted = True
            self._broadcast({"type": "exit"})

    def attach(self) -> tuple[asyncio.Queue[dict[str, Any] | None], dict[str, Any]]:
        """同步登记新订阅队列并返回一致快照，确保历史回放与实时输出零丢失、零重复。"""
        queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue(maxsize=self.subscriber_queue_size)
        now = time.time()
        if self._destroyed:
            # 会话已彻底销毁时不再登记订阅者，立即投递结束哨兵避免调用方挂起。
            _enqueue_drop_oldest(queue, None)
        else:
            self._subscribers.add(queue)
            self.detached_at = None
            self.last_active_at = now
        snapshot = {
            "session": self.to_summary(),
            "scrollback": self.get_scrollback(),
            "seq": self.seq,
            "auth_hints": dict(self.auth_hints),
            "alive": self.alive,
        }
        return queue, snapshot

    def detach(self, queue: asyncio.Queue[dict[str, Any] | None]) -> None:
        """分离一个订阅队列；若无人附着则记录 detached_at 以启动空闲回收计时。"""
        if queue not in self._subscribers:
            return
        self._subscribers.discard(queue)
        now = time.time()
        self.last_active_at = now
        if not self._subscribers:
            self.detached_at = now

    def write(self, data: str | bytes) -> None:
        if self._destroyed or not self.alive:
            return
        self.last_active_at = time.time()
        self.session.write(data)

    def resize(self, rows: int, cols: int) -> None:
        if self._destroyed or not self.alive:
            return
        clamped_rows = max(10, min(int(rows), 150))
        clamped_cols = max(30, min(int(cols), 320))
        self._rows = clamped_rows
        self._cols = clamped_cols
        self.last_active_at = time.time()
        self.session.resize(clamped_rows, clamped_cols)

    def close(self) -> bool:
        """彻底销毁该持久化会话并通知所有仍附着的 WebSocket 结束循环。"""
        if self._destroyed:
            return False
        self._destroyed = True
        self._remove_reader()
        now = time.time()
        if self.alive:
            self.alive = False
            self.exited_at = self.exited_at or now
        self.last_active_at = now
        try:
            self.session.close()
        except Exception:
            pass
        if not self._exit_emitted:
            self._exit_emitted = True
            self._broadcast({"type": "exit"})
        # 发送 None 哨兵唤醒仍在监听的订阅者退出循环（不会再有新输出）。
        self._broadcast(None)
        return True


class PersistentPtyPool:
    """跨刷新保活的多终端 PTY 会话池：容量限制、优先淘汰已退出会话、空闲巡检与优雅关闭。"""

    def __init__(
        self,
        exit_router: LocalExitProxyRouter | None = None,
        *,
        max_sessions: int | None = None,
        detached_ttl_seconds: float | None = None,
        exited_ttl_seconds: float | None = None,
        scrollback_bytes: int = DEFAULT_PTY_SCROLLBACK_BYTES,
        subscriber_queue_size: int = DEFAULT_PTY_SUBSCRIBER_QUEUE_SIZE,
        janitor_interval_seconds: float = DEFAULT_PTY_JANITOR_INTERVAL_SECONDS,
        session_factory: Callable[..., Any] | None = None,
    ) -> None:
        self.exit_router = exit_router
        if max_sessions is None:
            self.max_sessions = _read_env_int(
                "HUB_PTY_MAX_SESSIONS",
                DEFAULT_PTY_MAX_SESSIONS,
                minimum=MIN_PTY_MAX_SESSIONS,
                maximum=MAX_PTY_MAX_SESSIONS,
            )
        else:
            self.max_sessions = max(MIN_PTY_MAX_SESSIONS, min(int(max_sessions), MAX_PTY_MAX_SESSIONS))
        if detached_ttl_seconds is None:
            self.detached_ttl_seconds = _read_env_float(
                "HUB_PTY_DETACHED_TTL",
                DEFAULT_PTY_DETACHED_TTL_SECONDS,
                minimum=0.0,
            )
        else:
            self.detached_ttl_seconds = max(0.0, float(detached_ttl_seconds))
        if exited_ttl_seconds is None:
            self.exited_ttl_seconds = _read_env_float(
                "HUB_PTY_EXITED_TTL",
                DEFAULT_PTY_EXITED_TTL_SECONDS,
                minimum=0.0,
            )
        else:
            self.exited_ttl_seconds = max(0.0, float(exited_ttl_seconds))
        self.scrollback_bytes = max(0, int(scrollback_bytes))
        self.subscriber_queue_size = max(1, int(subscriber_queue_size))
        self.janitor_interval_seconds = max(0.05, float(janitor_interval_seconds))
        self._session_factory = session_factory
        self._sessions: dict[str, ManagedPtySession] = {}
        self._counter = 0
        self._janitor_task: asyncio.Task[None] | None = None

    def _evict_oldest_exited_detached(self) -> list[str]:
        """当池达到容量上限时，优先清理已退出且无附着的最旧会话以腾出槽位。"""
        evicted: list[str] = []
        while len(self._sessions) >= self.max_sessions:
            candidates = [
                item for item in self._sessions.values()
                if not item.alive and item.attached_count == 0
            ]
            if not candidates:
                break
            oldest = min(candidates, key=lambda item: (item.exited_at or item.created_at, item.created_at))
            self._sessions.pop(oldest.session_id, None)
            oldest.close()
            evicted.append(oldest.session_id)
        return evicted

    def _default_title(self, engine: str, account: str) -> str:
        if engine:
            if account and account != ea.DEFAULT:
                return sanitize_pty_title(f"{engine} · {account}")
            return sanitize_pty_title(engine)
        return sanitize_pty_title(f"终端 {self._counter}")

    def create_session(
        self,
        *,
        title: str = "",
        initial_cmd: str = "",
        cwd: str | None = None,
        cols: int = 100,
        rows: int = 28,
        engine: str = "",
        account: str = ea.DEFAULT,
        exit_id: str | None = None,
        display_exit_id: str | None = None,
        banner: str = "",
    ) -> ManagedPtySession:
        """创建并启动一个新的持久化 PTY 会话；满额时先清理已退出无附着会话。"""
        if len(self._sessions) >= self.max_sessions:
            self._evict_oldest_exited_detached()
        if len(self._sessions) >= self.max_sessions:
            raise PtyCapacityError(f"最多同时打开 {self.max_sessions} 个终端，请先关闭不需要的终端")

        self._counter += 1
        session_id = f"pty_{secrets.token_hex(6)}"
        while session_id in self._sessions:
            session_id = f"pty_{secrets.token_hex(6)}"

        clean_title = sanitize_pty_title(title) or self._default_title(engine, account)
        resolved_display_exit = str(display_exit_id or exit_id or "").strip()
        if not resolved_display_exit and self.exit_router is not None:
            resolved_display_exit = str(getattr(self.exit_router, "pty_exit_id", "") or "").strip()

        holder: dict[str, ManagedPtySession] = {}

        def _on_windows_output(chunk: bytes) -> None:
            managed_ref = holder.get("managed")
            if managed_ref is not None:
                managed_ref.feed_output_bytes(chunk)

        windows_pty = cli_platform.is_windows_platform()
        factory = self._session_factory or InteractivePtySession
        raw_session = factory(
            exit_router=self.exit_router,
            initial_cmd=initial_cmd,
            cwd=cwd,
            cols=cols,
            rows=rows,
            engine=engine,
            account=account,
            output_callback=_on_windows_output if windows_pty else None,
            exit_id=exit_id,
        )
        managed = ManagedPtySession(
            session_id=session_id,
            session=raw_session,
            title=clean_title,
            cwd=str(getattr(raw_session, "cwd", "") or cwd or str(WORKSPACES_ROOT / "default")),
            engine=engine,
            account=account,
            exit_id=resolved_display_exit,
            cols=cols,
            rows=rows,
            scrollback_bytes=self.scrollback_bytes,
            subscriber_queue_size=self.subscriber_queue_size,
        )
        holder["managed"] = managed
        try:
            raw_session.spawn()
            managed.start()
        except Exception:
            managed.close()
            raise
        if banner:
            managed.append_system_text(banner, broadcast=False)
        self._sessions[session_id] = managed
        return managed

    def get(self, session_id: str) -> ManagedPtySession | None:
        return self._sessions.get(session_id)

    def list_sessions(self) -> list[dict[str, Any]]:
        return [item.to_summary() for item in self._sessions.values()]

    def rename_session(self, session_id: str, title: str) -> ManagedPtySession | None:
        """修改指定会话标题；不存在返回 None，清洗后为空则抛出 ValueError。"""
        managed = self._sessions.get(session_id)
        if managed is None:
            return None
        cleaned = sanitize_pty_title(title)
        if not cleaned:
            raise ValueError("终端标题不能为空")
        managed.title = cleaned
        managed.last_active_at = time.time()
        return managed

    def close_session(self, session_id: str) -> ManagedPtySession | None:
        """从池中移除并彻底销毁指定会话；不存在返回 None。"""
        managed = self._sessions.pop(session_id, None)
        if managed is None:
            return None
        managed.close()
        return managed

    def sweep_expired(self, now: float | None = None) -> list[str]:
        """巡检并回收达到 detached_ttl 或 exited_ttl 的无附着会话。"""
        current = time.time() if now is None else float(now)
        removed: list[str] = []
        for session_id, managed in list(self._sessions.items()):
            if managed.attached_count > 0:
                continue
            if not managed.alive:
                # 已退出且无连接：以两者较晚时刻作为倒计时起点。
                idle_since = max(managed.exited_at or managed.created_at, managed.detached_at or managed.created_at)
                if current - idle_since >= self.exited_ttl_seconds:
                    self._sessions.pop(session_id, None)
                    managed.close()
                    removed.append(session_id)
            else:
                detached_since = managed.detached_at if managed.detached_at is not None else managed.created_at
                if current - detached_since >= self.detached_ttl_seconds:
                    self._sessions.pop(session_id, None)
                    managed.close()
                    removed.append(session_id)
        return removed

    async def _janitor_loop(self) -> None:
        while True:
            await asyncio.sleep(self.janitor_interval_seconds)
            try:
                self.sweep_expired()
            except asyncio.CancelledError:
                raise
            except Exception:
                logging.exception("持久化 PTY 会话池巡检异常")

    def start_janitor(self) -> None:
        """幂等启动后台定时回收巡检任务（默认每 60 秒一次）。"""
        if self._janitor_task is not None and not self._janitor_task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._janitor_task = loop.create_task(self._janitor_loop(), name="pty-pool-janitor")

    async def stop_janitor(self) -> None:
        """停止并等待后台巡检任务收尾。"""
        task = self._janitor_task
        self._janitor_task = None
        if task is None:
            return
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    async def close_all(self) -> int:
        """停止巡检并销毁池内所有持久化 PTY 会话，供 lifespan 优雅停机调用。"""
        await self.stop_janitor()
        sessions = list(self._sessions.values())
        self._sessions.clear()
        for managed in sessions:
            try:
                managed.close()
            except Exception:
                logging.exception("关闭持久化 PTY 会话失败: %s", managed.session_id)
        return len(sessions)
