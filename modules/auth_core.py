"""CrewDeck Hub 管理员账号密码认证、初始密码引导与防爆破限速核心模块。"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import re
import secrets
import sys
import tempfile
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, TextIO

try:
    import sqlite3
except ImportError:  # pragma: no cover - 与 db.py 保持相同的嵌入式 Python 兼容性
    import pysqlite3 as sqlite3  # type: ignore

from . import config as hub_config

DEFAULT_ADMIN_USERNAME = "admin"
MIN_PASSWORD_LEN = 8
MAX_PASSWORD_LEN = 128
PBKDF2_PREFIX = "pbkdf2_sha256"
PBKDF2_ITERATIONS = 260_000
AUTH_COOKIE_NAME = "tailai_unlock"
AUTH_COOKIE_MAX_AGE = 30 * 86400

# 仅允许常见的安全用户名字符，避免空格与控制字符。
USERNAME_RE = re.compile(r"^[A-Za-z0-9._-]{2,32}$")
LEGACY_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

# 随机初始密码字符集：剔除易混淆字符 0/O/1/I/l，兼顾可读性与熵值。
_UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ"
_LOWER = "abcdefghijkmnopqrstuvwxyz"
_DIGITS = "23456789"
_ALL_CHARS = _UPPER + _LOWER + _DIGITS


def normalize_username(raw: str | None, *, default: str = DEFAULT_ADMIN_USERNAME) -> str:
    """校验并规范化管理员用户名。"""
    text = str(raw or "").strip()
    if not text:
        return default
    if not USERNAME_RE.fullmatch(text):
        raise ValueError("用户名需为 2~32 位字母、数字、点、下划线或短横线")
    return text


def validate_password(password: str, *, min_len: int = MIN_PASSWORD_LEN) -> str:
    """校验新密码长度并禁止首尾为空或含换行控制字符。"""
    if not isinstance(password, str):
        raise ValueError("密码格式无效")
    if len(password) < min_len:
        raise ValueError(f"密码长度至少 {min_len} 位")
    if len(password) > MAX_PASSWORD_LEN:
        raise ValueError(f"密码长度不能超过 {MAX_PASSWORD_LEN} 位")
    if any(ord(ch) < 32 for ch in password):
        raise ValueError("密码不能包含控制字符")
    return password


def generate_initial_password(length: int = 12) -> str:
    """生成高熵且易辨认的随机初始密码（参考 AionUi 风格）。"""
    size = max(12, int(length))
    rng = secrets.SystemRandom()
    chars = [
        secrets.choice(_UPPER),
        secrets.choice(_UPPER),
        secrets.choice(_LOWER),
        secrets.choice(_LOWER),
        secrets.choice(_DIGITS),
        secrets.choice(_DIGITS),
    ]
    chars.extend(secrets.choice(_ALL_CHARS) for _ in range(size - len(chars)))
    rng.shuffle(chars)
    return "".join(chars)


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64u_decode(text: str) -> bytes:
    pad = "=" * ((4 - len(text) % 4) % 4)
    return base64.urlsafe_b64decode((text + pad).encode("ascii"))


def hash_password(password: str, *, iterations: int = PBKDF2_ITERATIONS) -> str:
    """使用标准库 PBKDF2-SHA256 生成加盐散列。"""
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return f"{PBKDF2_PREFIX}${iterations}${_b64u_encode(salt)}${_b64u_encode(digest)}"


def is_pbkdf2_hash(stored: str) -> bool:
    """判断字符串是否为合法的 PBKDF2-SHA256 散列。"""
    parts = str(stored or "").split("$")
    if len(parts) != 4 or parts[0] != PBKDF2_PREFIX:
        return False
    try:
        iters = int(parts[1])
        salt = _b64u_decode(parts[2])
        digest = _b64u_decode(parts[3])
    except Exception:
        return False
    return iters >= 10_000 and len(salt) >= 8 and len(digest) == 32


def is_legacy_sha256_hash(stored: str) -> bool:
    """判断是否为旧版无盐 64 位十六进制 SHA-256 口令散列。"""
    return bool(LEGACY_SHA256_RE.fullmatch(str(stored or "").strip()))


def verify_password(password: str, stored_hash: str) -> tuple[bool, bool]:
    """核验密码与存库散列，返回 (是否匹配, 是否需要平滑升级为加盐散列)。"""
    raw_hash = str(stored_hash or "").strip()
    if not raw_hash or not isinstance(password, str):
        return False, False
    if is_pbkdf2_hash(raw_hash):
        parts = raw_hash.split("$")
        iters = int(parts[1])
        salt = _b64u_decode(parts[2])
        expected = _b64u_decode(parts[3])
        given = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iters)
        return hmac.compare_digest(given, expected), False
    if is_legacy_sha256_hash(raw_hash):
        given = hashlib.sha256(password.encode("utf-8")).hexdigest()
        return hmac.compare_digest(given, raw_hash), True
    return False, False


class LoginRateLimiter:
    """按客户端真实 IP 做滑动窗口防爆破限速。"""

    def __init__(self, *, window_seconds: int = 900, max_attempts: int = 8, max_keys: int = 4096) -> None:
        self.window_seconds = max(30, int(window_seconds))
        self.max_attempts = max(3, int(max_attempts))
        self.max_keys = max(64, int(max_keys))
        self._lock = threading.Lock()
        self._buckets: dict[str, deque[float]] = {}

    def _prune_locked(self, now: float, key: str | None = None) -> None:
        cutoff = now - self.window_seconds
        if key is not None:
            q = self._buckets.get(key)
            if q is not None:
                while q and q[0] <= cutoff:
                    q.popleft()
                if not q:
                    self._buckets.pop(key, None)
            return
        stale = []
        for k, q in self._buckets.items():
            while q and q[0] <= cutoff:
                q.popleft()
            if not q:
                stale.append(k)
        for k in stale:
            self._buckets.pop(k, None)
        while len(self._buckets) > self.max_keys:
            oldest_key = min(self._buckets.items(), key=lambda item: item[1][-1])[0]
            self._buckets.pop(oldest_key, None)

    def retry_after(self, ip: str) -> int:
        """返回剩余锁定秒数，未触发限速时返回 0。"""
        key = (ip or "unknown").strip() or "unknown"
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now, key)
            q = self._buckets.get(key)
            if not q or len(q) < self.max_attempts:
                return 0
            remain = int(max(1.0, (q[0] + self.window_seconds) - now))
            return remain

    def record_failure(self, ip: str) -> int:
        """记录一次失败尝试，返回新的锁定秒数（未达阈值返回 0）。"""
        key = (ip or "unknown").strip() or "unknown"
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now, key)
            if key not in self._buckets and len(self._buckets) >= self.max_keys:
                self._prune_locked(now)
            q = self._buckets.setdefault(key, deque())
            q.append(now)
            if len(q) >= self.max_attempts:
                return int(max(1.0, (q[0] + self.window_seconds) - now))
            return 0

    def record_success(self, ip: str) -> None:
        """登录成功后立即清空该 IP 的失败记录。"""
        key = (ip or "unknown").strip() or "unknown"
        with self._lock:
            self._buckets.pop(key, None)


def format_initial_password_banner(
    username: str,
    password: str,
    *,
    reason: str = "首次启动已自动生成初始管理员凭据（仅本次显示，请登录后及时修改）：",
) -> str:
    """构造终端醒目提示框，便于自托管用户首次登录。"""
    line = "=" * 62
    return (
        f"\n{line}\n"
        f"[CrewDeck Hub] 管理员登录凭据\n"
        f"{reason}\n"
        f"  用户名:   {username}\n"
        f"  初始密码: {password}\n"
        f"提示: 如忘记密码，可在项目目录运行以下命令重置：\n"
        f"  python app.py --reset-password\n"
        f"{line}\n"
    )


def format_initial_password_file_banner(password_file: Path) -> str:
    """构造不泄露明文的初始密码文件提示。"""
    line = "=" * 62
    return (
        f"\n{line}\n"
        "[CrewDeck Hub] 已生成初始管理员凭据\n"
        f"  密码文件: {password_file}\n"
        "提示: 请立即从该文件读取初始密码并登录修改；文件权限为 0600，首次成功认证后自动销毁。\n"
        f"{line}\n"
    )


class AuthManager:
    """集中管理管理员凭据、访问模式、会话 Cookie 与初始密码引导。"""

    def __init__(self, db: Any, *, limiter: LoginRateLimiter | None = None) -> None:
        self.db = db
        self.limiter = limiter or LoginRateLimiter()
        self._cache_lock = threading.Lock()
        self._cache_rev: Any = None
        self._cache_state: dict[str, Any] = {}
        # 同一 auth_revision 下缓存独立会话行，避免每个 HTTP 请求重复加写锁读盘。
        self._session_cache_lock = threading.Lock()
        self._session_cache_rev: Any = None
        self._session_cache: dict[str, Any] = {}
        secret = db.get_setting("cookie_secret")
        if not secret:
            secret = secrets.token_hex(32)
            db.set_setting("cookie_secret", secret)
        self._cookie_secret = str(secret)
        self._ensure_auth_sessions_table()

    def _ensure_auth_sessions_table(self) -> None:
        """在共享 SQLite 中建立独立会话表，供蓝绿双槽实时吊销。"""
        with self.db._lock, self.db._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS auth_sessions (
                    session_id_hash TEXT PRIMARY KEY,
                    username TEXT NOT NULL,
                    auth_version INTEGER NOT NULL,
                    created_at REAL NOT NULL,
                    expires_at REAL NOT NULL,
                    revoked_at REAL
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_auth_sessions_active "
                "ON auth_sessions(auth_version, expires_at, revoked_at)"
            )

    def _revision_stamp(self) -> Any:
        """读取认证相关跨进程版本戳，供状态与会话缓存共同失效。"""
        return self.db.auth_revision() if hasattr(self.db, "auth_revision") else self.db.revision()

    def _load_state(self, stamp: Any = None) -> dict[str, Any]:
        if stamp is None:
            stamp = self._revision_stamp()
        with self._cache_lock:
            if self._cache_rev == stamp and self._cache_state:
                return dict(self._cache_state)
        raw_hash = str(self.db.get_setting("access_pass_hash", "") or "").strip()
        raw_user = str(self.db.get_setting("access_username", "") or "").strip()
        raw_ver = self.db.get_setting("access_auth_version", None)
        try:
            auth_ver = int(raw_ver) if raw_ver is not None else 1
        except (TypeError, ValueError):
            auth_ver = 1
        username = raw_user if USERNAME_RE.fullmatch(raw_user) else DEFAULT_ADMIN_USERNAME
        state = {
            "username": username,
            "pass_hash": raw_hash,
            "auth_version": max(1, auth_ver),
            "has_explicit_version": raw_ver is not None,
        }
        with self._cache_lock:
            self._cache_rev = stamp
            self._cache_state = state
        return dict(state)

    def _invalidate_session_cache(self) -> None:
        with self._session_cache_lock:
            self._session_cache_rev = None
            self._session_cache.clear()

    def _invalidate_cache(self) -> None:
        with self._cache_lock:
            self._cache_rev = None
            self._cache_state = {}
        self._invalidate_session_cache()

    def _session_cache_stamp(self, auth_stamp: Any) -> Any:
        """会话缓存戳叠加原始 data_version，确保跨进程吊销立即可见。"""
        revision_fn = getattr(self.db, "revision", None)
        if callable(revision_fn):
            try:
                return (auth_stamp, revision_fn())
            except Exception:
                return (auth_stamp, None)
        return (auth_stamp, None)

    def _load_session_row(self, sid_hash: str, stamp: Any) -> tuple[str, int, float, Any] | None:
        """按认证版本缓存 auth_sessions 行；吊销/登出与跨进程写入立即失效。"""
        stamp = self._session_cache_stamp(stamp)
        with self._session_cache_lock:
            if self._session_cache_rev != stamp:
                self._session_cache_rev = stamp
                self._session_cache.clear()
            if sid_hash in self._session_cache:
                return self._session_cache[sid_hash]
        with self.db._lock, self.db._connect() as conn:
            row = conn.execute(
                "SELECT username, auth_version, expires_at, revoked_at "
                "FROM auth_sessions WHERE session_id_hash = ?",
                (sid_hash,),
            ).fetchone()
        value = None
        if row:
            value = (
                row["username"],
                int(row["auth_version"] or 0),
                float(row["expires_at"] or 0.0),
                row["revoked_at"],
            )
        with self._session_cache_lock:
            if self._session_cache_rev == stamp:
                if len(self._session_cache) >= 1024 and sid_hash not in self._session_cache:
                    self._session_cache.pop(next(iter(self._session_cache)))
                self._session_cache[sid_hash] = value
        return value

    def access_mode(self) -> str:
        return hub_config.get_access_mode()

    def is_password_required(self) -> bool:
        """判断是否要求登录：password 模式始终要求；private 模式仅在已设密码时要求。"""
        state = self._load_state()
        return self.access_mode() == "password" or bool(state["pass_hash"])

    def _verified_session_id(self, token: str, state: dict[str, Any] | None = None) -> str:
        """校验 v3 Cookie 签名并返回明文 session id；失败返回空串。"""
        parts = str(token or "").split(":")
        if len(parts) != 3 or parts[0] != "v3":
            return ""
        sid = parts[1]
        if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", sid):
            return ""
        cur = state or self._load_state()
        payload = f"v3:{sid}:{cur['username']}:{cur['auth_version']}"
        expected = hmac.new(self._cookie_secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
        return sid if hmac.compare_digest(parts[2], expected) else ""

    def _prune_expired_sessions(self) -> None:
        now = time.time()
        with self.db._lock, self.db._connect() as conn:
            conn.execute("DELETE FROM auth_sessions WHERE expires_at <= ?", (now,))

    def _revoke_active_session_rows(self) -> None:
        now = time.time()
        with self.db._lock, self.db._connect() as conn:
            conn.execute(
                "UPDATE auth_sessions SET revoked_at = ? "
                "WHERE revoked_at IS NULL AND expires_at > ?",
                (now, now),
            )

    def create_session_token(self, state: dict[str, Any] | None = None) -> str:
        """签发带独立服务端 session id 的 v3 Cookie。"""
        cur = state or self._load_state()
        if not cur.get("pass_hash"):
            return ""
        self._prune_expired_sessions()
        sid = secrets.token_urlsafe(32)
        now = time.time()
        sid_hash = hashlib.sha256(sid.encode("utf-8")).hexdigest()
        with self.db._lock, self.db._connect() as conn:
            conn.execute(
                "INSERT INTO auth_sessions "
                "(session_id_hash, username, auth_version, created_at, expires_at, revoked_at) "
                "VALUES (?, ?, ?, ?, ?, NULL)",
                (sid_hash, cur["username"], int(cur["auth_version"]), now, now + AUTH_COOKIE_MAX_AGE),
            )
        payload = f"v3:{sid}:{cur['username']}:{cur['auth_version']}"
        sig = hmac.new(self._cookie_secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
        return f"v3:{sid}:{sig}"

    def revoke_session(self, token: str | None) -> bool:
        """吊销单个设备会话；旧 v2 Cookie 通过版本升级安全失效。"""
        tok = str(token or "").strip()
        if not tok:
            return False
        if tok.startswith("v3:"):
            cur = self._load_state()
            sid = self._verified_session_id(tok, cur)
            if not sid:
                return False
            sid_hash = hashlib.sha256(sid.encode("utf-8")).hexdigest()
            now = time.time()
            with self.db._lock, self.db._connect() as conn:
                cursor = conn.execute(
                    "UPDATE auth_sessions SET revoked_at = ? "
                    "WHERE session_id_hash = ? AND revoked_at IS NULL AND expires_at > ?",
                    (now, sid_hash, now),
                )
            self._invalidate_session_cache()
            return cursor.rowcount > 0
        if tok.startswith("v2:") and self.is_cookie_valid(tok):
            self.revoke_all_sessions()
            return True
        return False

    def make_cookie_token(self, state: dict[str, Any] | None = None) -> str:
        cur = state or self._load_state()
        pass_hash = str(cur.get("pass_hash") or "")
        if not pass_hash:
            return ""
        payload = f"v2:{cur['auth_version']}:{cur['username']}:{pass_hash}"
        sig = hmac.new(self._cookie_secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
        return f"v2:{sig}"

    def _legacy_cookie_token(self, pass_hash: str) -> str:
        return hmac.new(self._cookie_secret.encode("utf-8"), pass_hash.encode("utf-8"), hashlib.sha256).hexdigest()

    def is_cookie_valid(self, token: str | None) -> bool:
        """校验浏览器会话 Cookie 是否有效。"""
        stamp = self._revision_stamp()
        cur = self._load_state(stamp)
        pass_hash = cur["pass_hash"]
        if not pass_hash:
            # password 模式下若尚未有有效散列，保守拒绝未认证访问。
            return self.access_mode() != "password"
        tok = str(token or "").strip()
        if not tok:
            return False
        if tok.startswith("v3:"):
            sid = self._verified_session_id(tok, cur)
            if not sid:
                return False
            sid_hash = hashlib.sha256(sid.encode("utf-8")).hexdigest()
            now = time.time()
            row = self._load_session_row(sid_hash, stamp)
            return bool(
                row
                and row[3] is None
                and row[2] > now
                and row[0] == cur["username"]
                and int(row[1] or 0) == int(cur["auth_version"])
            )
        expected_v2 = self.make_cookie_token(cur)
        if hmac.compare_digest(tok, expected_v2):
            return True
        # 向下兼容升级前使用旧版无盐口令签发的浏览器 Cookie，直至首次改密或登出。
        if not cur["has_explicit_version"] and is_legacy_sha256_hash(pass_hash):
            return hmac.compare_digest(tok, self._legacy_cookie_token(pass_hash))
        return False

    def bootstrap_initial_credentials(
        self,
        *,
        emit_banner: bool = True,
        stream: TextIO | None = None,
    ) -> dict[str, Any]:
        """启动时按环境变量或 password 模式自动初始化管理员凭据。"""
        cur = self._load_state()
        if cur["pass_hash"]:
            return {"initialized": False, "source": "existing", "username": cur["username"], "generated_password": "", "password_file": ""}

        env_user_raw = (os.environ.get("HUB_AUTH_USERNAME") or "").strip()
        try:
            username = normalize_username(env_user_raw, default=DEFAULT_ADMIN_USERNAME)
        except ValueError:
            username = DEFAULT_ADMIN_USERNAME

        env_hash = (os.environ.get("HUB_AUTH_PASSWORD_HASH") or "").strip()
        env_pass = os.environ.get("HUB_AUTH_PASSWORD") or ""
        mode = self.access_mode()

        source = ""
        new_hash = ""
        generated_password = ""

        if env_hash and is_pbkdf2_hash(env_hash):
            new_hash = env_hash
            source = "env_hash"
        elif env_pass.strip():
            # 环境变量直传密码允许在私有脚本里灵活配置，至少 4 位防止空字符误配。
            validate_password(env_pass, min_len=4)
            new_hash = hash_password(env_pass)
            source = "env_password"
        elif mode == "password":
            generated_password = generate_initial_password(12)
            new_hash = hash_password(generated_password)
            source = "generated"
        else:
            # 默认 private 模式且未配置密码：保持开箱内网免登。
            return {"initialized": False, "source": "none", "username": username, "generated_password": "", "password_file": ""}

        # 原子写入：防止蓝绿双槽同时冷启时互相覆盖刚生成的初始密码。
        if hasattr(self.db, "set_auth_if_absent"):
            created = bool(self.db.set_auth_if_absent(username, new_hash))
        else:
            if not str(self.db.get_setting("access_pass_hash", "") or "").strip():
                self.db.set_setting("access_username", username)
                self.db.set_setting("access_pass_hash", new_hash)
                self.db.set_setting("access_auth_version", 1)
                created = True
            else:
                created = False
        self._invalidate_cache()

        if not created:
            latest = self._load_state()
            return {"initialized": False, "source": "existing", "username": latest["username"], "generated_password": "", "password_file": ""}

        password_file = ""
        if generated_password:
            db_path = Path(getattr(self.db, "path", getattr(self.db, "db_path", "hub.db")))
            password_path = db_path.parent / "initial_admin_password.txt"
            fd, temp_name = tempfile.mkstemp(prefix=".initial_admin_password.", dir=str(password_path.parent))
            fd_open = False
            try:
                os.fchmod(fd, 0o600)
                handle = os.fdopen(fd, "w", encoding="utf-8")
                fd_open = True
                with handle:
                    handle.write(generated_password + "\n")
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temp_name, password_path)
                os.chmod(password_path, 0o600)
            except Exception:
                if not fd_open:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                try:
                    os.unlink(temp_name)
                except OSError:
                    pass
                raise
            password_file = str(password_path)
            if emit_banner:
                out = stream or sys.stderr
                out.write(format_initial_password_file_banner(password_path))
                out.flush()
        return {
            "initialized": True,
            "source": source,
            "username": username,
            "generated_password": generated_password,
            "password_file": password_file,
        }

    def _destroy_initial_password_file(self) -> None:
        db_path = Path(getattr(self.db, "path", getattr(self.db, "db_path", "hub.db")))
        try:
            (db_path.parent / "initial_admin_password.txt").unlink()
        except FileNotFoundError:
            pass

    def authenticate(
        self,
        username: str | None,
        password: str | None,
        *,
        client_ip: str = "",
        legacy_passcode_only: bool = False,
    ) -> dict[str, Any]:
        """校验登录凭据并执行防爆破限速与旧散列平滑升级。"""
        retry = self.limiter.retry_after(client_ip)
        if retry > 0:
            return {"ok": False, "status_code": 429, "retry_after": retry, "detail": f"尝试次数过多，请 {retry} 秒后再试"}

        cur = self._load_state()
        saved_hash = cur["pass_hash"]
        if not saved_hash:
            if self.access_mode() == "password":
                return {"ok": False, "status_code": 503, "detail": "尚未初始化管理员密码，请重启服务或执行 --reset-password"}
            return {"ok": True, "cookie_token": "", "username": cur["username"]}

        saved_user = cur["username"]
        given_user = str(username or "").strip()
        if legacy_passcode_only and not given_user:
            given_user = saved_user
        user_ok = hmac.compare_digest(given_user, saved_user)
        pass_ok, needs_upgrade = verify_password(str(password or ""), saved_hash)

        if not (user_ok and pass_ok):
            lock_sec = self.limiter.record_failure(client_ip)
            if lock_sec > 0:
                return {
                    "ok": False,
                    "status_code": 429,
                    "retry_after": lock_sec,
                    "detail": f"连续登录失败次数过多，请 {lock_sec} 秒后再试",
                }
            return {"ok": False, "status_code": 403, "detail": "用户名或密码不正确"}

        self.limiter.record_success(client_ip)
        if needs_upgrade:
            # 将历史无盐 SHA-256 口令无缝升级为加盐 PBKDF2 散列。
            upgraded_hash = hash_password(str(password or ""))
            self.db.set_setting("access_username", saved_user)
            self.db.set_setting("access_pass_hash", upgraded_hash)
            self.db.set_setting("access_auth_version", cur["auth_version"])
            self._invalidate_cache()
            cur = self._load_state()

        self._destroy_initial_password_file()
        return {"ok": True, "cookie_token": self.create_session_token(cur), "username": cur["username"]}

    def update_credentials(
        self,
        *,
        username: str | None = None,
        new_password: str | None = None,
        current_password: str | None = None,
        disable_password: bool = False,
        require_current_when_set: bool = False,
    ) -> dict[str, Any]:
        """更新管理员用户名/密码，或在 private 模式下关闭密码保护。"""
        cur = self._load_state()
        has_existing = bool(cur["pass_hash"])
        mode = self.access_mode()

        if require_current_when_set and has_existing:
            matched, _ = verify_password(str(current_password or ""), cur["pass_hash"])
            if not matched:
                raise PermissionError("当前密码不正确")

        if disable_password:
            if mode == "password":
                raise ValueError("当前为公网密码模式（HUB_ACCESS_MODE=password），不允许关闭密码保护")
            next_ver = cur["auth_version"] + 1
            self.db.set_setting("access_pass_hash", "")
            self.db.set_setting("access_auth_version", next_ver)
            self._revoke_active_session_rows()
            self._destroy_initial_password_file()
            self._invalidate_cache()
            return {"has_password": False, "username": cur["username"], "cookie_token": ""}

        target_user = normalize_username(username, default=cur["username"])
        raw_new = str(new_password or "")

        if not raw_new:
            # 仅修改用户名（要求已启用密码保护）。
            if not has_existing:
                raise ValueError(f"请设置至少 {MIN_PASSWORD_LEN} 位管理员密码")
            next_ver = cur["auth_version"] + 1
            self.db.set_setting("access_username", target_user)
            self.db.set_setting("access_auth_version", next_ver)
            self._revoke_active_session_rows()
            self._destroy_initial_password_file()
            self._invalidate_cache()
            updated = self._load_state()
            return {
                "has_password": True,
                "username": updated["username"],
                "cookie_token": self.create_session_token(updated),
            }

        validate_password(raw_new, min_len=MIN_PASSWORD_LEN)
        new_hash = hash_password(raw_new)
        next_ver = cur["auth_version"] + 1
        self.db.set_setting("access_username", target_user)
        self.db.set_setting("access_pass_hash", new_hash)
        self.db.set_setting("access_auth_version", next_ver)
        self._revoke_active_session_rows()
        self._destroy_initial_password_file()
        self._invalidate_cache()
        updated = self._load_state()
        return {
            "has_password": True,
            "username": updated["username"],
            "cookie_token": self.create_session_token(updated),
        }

    def revoke_all_sessions(self) -> int:
        """递增会话版本号并吊销全部活跃独立会话。"""
        cur = self._load_state()
        next_ver = cur["auth_version"] + 1
        self.db.set_setting("access_auth_version", next_ver)
        self._revoke_active_session_rows()
        self._invalidate_cache()
        return next_ver

    def reset_password(
        self,
        *,
        username: str | None = None,
        password: str | None = None,
    ) -> tuple[str, str]:
        """CLI 重置管理员密码并作废全部旧会话。"""
        cur = self._load_state()
        target_user = normalize_username(username, default=cur["username"])
        raw_pass = str(password or "").strip()
        if raw_pass:
            validate_password(raw_pass, min_len=MIN_PASSWORD_LEN)
        else:
            raw_pass = generate_initial_password(12)
        new_hash = hash_password(raw_pass)
        next_ver = cur["auth_version"] + 1
        self.db.set_setting("access_username", target_user)
        self.db.set_setting("access_pass_hash", new_hash)
        self.db.set_setting("access_auth_version", next_ver)
        self._revoke_active_session_rows()
        self._invalidate_cache()
        return target_user, raw_pass

    def status_payload(
        self,
        *,
        unlocked: bool,
        client_ip: str = "",
        admin_node_bypass: bool = False,
        local_bypass: bool = False,
    ) -> dict[str, Any]:
        """构造给前端与状态查询接口的脱敏认证状态。"""
        cur = self._load_state()
        mode = self.access_mode()
        has_password = bool(cur["pass_hash"])
        # 本机 local 回环免口令直进时，不向前端声明需要登录口令。
        auth_required = False if local_bypass else (mode == "password" or has_password)
        retry = self.limiter.retry_after(client_ip) if not unlocked else 0
        return {
            "access_mode": mode,
            "auth_required": auth_required,
            "has_password": has_password,
            "has_passcode": has_password,
            "unlocked": bool(unlocked),
            "admin_node_bypass": bool(admin_node_bypass),
            # 未登录时不泄露自定义用户名，避免暴露管理账号名。
            "username": cur["username"] if unlocked else "",
            "can_disable_password": mode != "password",
            "min_password_len": MIN_PASSWORD_LEN,
            "retry_after": retry,
        }
