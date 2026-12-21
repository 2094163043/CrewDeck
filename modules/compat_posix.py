"""跨平台 POSIX 兼容辅助模块。

统一封装 Windows 缺失的 POSIX 能力：安全打开标志、文件锁与符号链接降级，
供 mcp_skills_hub、subagent_snapshot 与 workspace_isolation 共用。
Linux 下保持原有行为（直接使用 fcntl.flock、os.O_* 与 os.symlink）。
"""
from __future__ import annotations

import errno
import os
import shutil
import threading
from pathlib import Path

try:
    import fcntl
except ImportError:  # Windows 等平台没有 fcntl
    fcntl = None

try:
    import msvcrt
except ImportError:  # 非 Windows 平台没有 msvcrt
    msvcrt = None

# 安全打开标志：Windows 缺少 O_NOFOLLOW / O_DIRECTORY / O_NONBLOCK 等常量，
# 统一用 getattr 回退为 0，避免模块导入或打开文件时抛 AttributeError。
SAFE_O_NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)
SAFE_O_DIRECTORY = getattr(os, 'O_DIRECTORY', 0)
SAFE_O_NONBLOCK = getattr(os, 'O_NONBLOCK', 0)
SAFE_O_CLOEXEC = getattr(os, 'O_CLOEXEC', 0)

# 无 fcntl 且无 msvcrt 时的进程内降级锁状态。
# 使用条件变量记录文件身份（st_dev, st_ino）与持有线程，支持同线程重入与跨线程等待。
_FALLBACK_COND = threading.Condition(threading.RLock())
# 身份 -> [持有线程标识, 重入计数]
_FALLBACK_HELD: dict[tuple[int, int], list] = {}


def _file_identity(fd: int) -> tuple[int, int]:
    """获取文件描述符对应的设备号与 inode，作为进程内锁的唯一身份。"""
    info = os.fstat(fd)
    return info.st_dev, info.st_ino


def lock_file(fd: int, exclusive: bool = True, nonblocking: bool = False) -> bool:
    """对文件描述符加锁。

    优先使用 fcntl.flock；缺少 fcntl 时在 Windows 尝试 msvcrt.locking；
    两者都不可用时安全降级为进程内线程锁。
    nonblocking=True 且锁被占用时返回 False，否则成功返回 True。
    """
    if fcntl is not None:
        operation = fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH
        if nonblocking:
            operation |= fcntl.LOCK_NB
        try:
            fcntl.flock(fd, operation)
        except OSError as exc:
            if nonblocking and exc.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                return False
            raise
        return True

    if msvcrt is not None:
        mode = msvcrt.LK_NBLCK if nonblocking else msvcrt.LK_LOCK
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, mode, 1)
        except OSError as exc:
            if nonblocking and exc.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                return False
            raise
        return True

    # 既无 fcntl 也无 msvcrt：仅协调本进程内线程。
    identity = _file_identity(fd)
    owner = threading.get_ident()
    with _FALLBACK_COND:
        if identity in _FALLBACK_HELD:
            held_owner, count = _FALLBACK_HELD[identity]
            if nonblocking:
                return False
            if held_owner != owner:
                while identity in _FALLBACK_HELD:
                    _FALLBACK_COND.wait()
                held_owner, count = _FALLBACK_HELD.get(identity, (owner, 0))
            if identity in _FALLBACK_HELD:
                _FALLBACK_HELD[identity] = [held_owner, count + 1]
            else:
                _FALLBACK_HELD[identity] = [owner, 1]
        else:
            _FALLBACK_HELD[identity] = [owner, 1]
    return True


def unlock_file(fd: int) -> None:
    """释放文件描述符上的锁，与 lock_file 配对使用。"""
    if fcntl is not None:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            # 描述符已关闭或本身未持锁时忽略，避免清理路径二次抛错。
            pass
        return

    if msvcrt is not None:
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
        return

    identity = _file_identity(fd)
    with _FALLBACK_COND:
        entry = _FALLBACK_HELD.get(identity)
        if entry is None:
            return
        if entry[1] > 1:
            entry[1] -= 1
        else:
            del _FALLBACK_HELD[identity]
            _FALLBACK_COND.notify_all()


def symlink_or_copy(src: Path, dst: Path, *, is_dir: bool | None = None,
                    allow_copy_fallback: bool = True) -> bool:
    """优先创建符号链接；平台不支持或无权限时按文件/目录安全降级复制。

    返回 True 表示成功建立符号链接，False 表示降级为复制。
    """
    src_path = Path(src)
    dst_path = Path(dst)
    if is_dir is None:
        is_dir = src_path.is_dir()
    try:
        os.symlink(src_path, dst_path, target_is_directory=bool(is_dir))
        return True
    except (OSError, NotImplementedError):
        if not allow_copy_fallback:
            raise
    # 降级复制：先确保父目录存在，目录复制保留内部符号链接避免展开大目录。
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    if is_dir:
        shutil.copytree(src_path, dst_path, symlinks=True)
    else:
        shutil.copy2(src_path, dst_path)
    return False
