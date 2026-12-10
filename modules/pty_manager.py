from __future__ import annotations

import asyncio
import os
import re
import signal
import subprocess
import struct
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit

from .cli_runners import strip_ansi
from . import engine_accounts as ea
from . import cli_platform
from .config import APP_ROOT, WORKSPACES_ROOT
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


def valid_embedded_login(engine, command):
    if engine == 'deepseek':
        # DeepSeek Harness 仅放行专用凭据配置脚本与只读诊断命令。
        return command in (str(Path(__file__).resolve().parents[1] / 'bin/dsh-auth'),
                           str(APP_ROOT / 'bin/dsh-auth'), './bin/dsh-auth', 'bin/dsh-auth',
                           'dsh --version', 'dsh web --no-open')
    if engine == 'pi':
        return command in ('pi', 'pi --list-models') or bool(re.fullmatch(r'pi auth login [a-zA-Z0-9][a-zA-Z0-9._-]*', command))
    return engine != 'openclaw' or command in ('openclaw configure', 'openclaw onboard',
                                              'openclaw models status', 'openclaw models list')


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
    ) -> None:
        self.engine, self.account = engine, account
        self.exit_router = exit_router
        self.initial_cmd = initial_cmd.strip()
        self.cwd = cwd or str(WORKSPACES_ROOT / "default")
        self.cols = max(40, min(cols, 300))
        self.rows = max(12, min(rows, 120))
        self.master_fd: int | None = None
        self._win_pty: Any = None
        self._pipe_proc: subprocess.Popen[bytes] | None = None
        self._read_task: asyncio.Task[None] | None = None
        self.output_callback: Any = None
        self.on_exit: Any = None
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
        env["MUSE_NO_AUTO_UPDATE"] = "1"
        # 无桌面服务器环境下阻止 muse login 按回车尝试调用本地浏览器报错
        env.setdefault("BROWSER", "/bin/true")
        env = self.exit_router.build_cli_env(env, self.exit_router.pty_exit_id, pty_mode=True)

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
        if os.name == 'nt' or pty is None:
            self._spawn_windows(env)
            return

        master_fd, slave_fd = pty.openpty()
        self._set_winsize(slave_fd, self.rows, self.cols)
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
        fcntl.fcntl(master_fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)
        self.master_fd = master_fd
        self.pid = pid

        if self.initial_cmd:
            os.write(master_fd, (self.initial_cmd + "\n").encode("utf-8"))

    def _spawn_windows(self, env: dict[str, str]) -> None:
        """优先使用 ConPTY，未安装 pywinpty 时退回可读写的子进程管道。"""
        shell = os.environ.get('COMSPEC', 'cmd.exe')
        command = [shell, '/Q']
        try:
            from winpty import PtyProcess  # type: ignore
        except ImportError:
            PtyProcess = None
        if PtyProcess is not None:
            try:
                terminal = PtyProcess.spawn(command, dimensions=(self.rows, self.cols), cwd=self.cwd, env=env)
                self._win_pty = terminal
                self.pid = terminal.pid
                self._read_task = asyncio.create_task(self._pump_windows_output())
                if self.initial_cmd:
                    terminal.write(self.initial_cmd + '\r')
                return
            except Exception:
                self._win_pty = None
        creationflags = getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0)
        self._pipe_proc = subprocess.Popen(command, cwd=self.cwd, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            creationflags=creationflags)
        self.pid = self._pipe_proc.pid
        self.master_fd = self._pipe_proc.stdout.fileno() if self._pipe_proc.stdout else None
        self._read_task = asyncio.create_task(self._pump_windows_output())
        if self.initial_cmd:
            self.write(self.initial_cmd + '\r')

    async def _pump_windows_output(self) -> None:
        try:
            while not self._closed:
                if self._win_pty is not None:
                    data = await asyncio.to_thread(self._win_pty.read, 16384)
                elif self.master_fd is not None:
                    data = await asyncio.to_thread(os.read, self.master_fd, 16384)
                else:
                    break
                if not data:
                    break
                await self._emit_output(data)
        except (OSError, EOFError):
            pass
        finally:
            if self.on_exit:
                self.on_exit()

    async def _emit_output(self, data: bytes) -> None:
        if self.output_callback is not None:
            result = self.output_callback(data)
            if result is not None:
                await result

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
        env.update(TERM="xterm-256color", COLORTERM="truecolor", MUSE_NO_AUTO_UPDATE="1")
        env = self.exit_router.build_cli_env(env, self.exit_router.pty_exit_id, pty_mode=True)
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
                hints["url"] = url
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
                            osc_url = target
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
            if os.name == 'posix' and hasattr(os, 'killpg') and hasattr(os, 'getpgid'):
                try:
                    os.killpg(os.getpgid(self.pid), signal.SIGTERM)
                except Exception:
                    try:
                        os.kill(self.pid, signal.SIGTERM)
                    except Exception:
                        pass
            else:
                try:
                    os.kill(self.pid, signal.SIGTERM)
                except OSError:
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
