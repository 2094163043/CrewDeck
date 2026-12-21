"""跨平台兼容模块与隔离沙箱降级行为测试。"""
import errno
import importlib
import os
from pathlib import Path

import pytest

from modules import compat_posix
from modules import subagent_snapshot as ss
from modules import workspace_isolation as wi


def _deny_symlink(*_args, **_kwargs):
    """模拟无权限或平台不支持创建符号链接。"""
    raise OSError(errno.EPERM, 'symlink not permitted')


def test_fallback_lock_without_fcntl(tmp_path, monkeypatch):
    """缺少 fcntl 与 msvcrt 时应降级为进程内线程锁并正确互斥。"""
    monkeypatch.setattr(compat_posix, 'fcntl', None)
    monkeypatch.setattr(compat_posix, 'msvcrt', None)
    lock_path = tmp_path / 'fallback.lock'
    fd1 = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    fd2 = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        assert compat_posix.lock_file(fd1, exclusive=True, nonblocking=True) is True
        assert compat_posix.lock_file(fd2, exclusive=True, nonblocking=True) is False
        compat_posix.unlock_file(fd1)
        assert compat_posix.lock_file(fd2, exclusive=True, nonblocking=True) is True
        compat_posix.unlock_file(fd2)
    finally:
        os.close(fd1)
        os.close(fd2)


def test_subagent_snapshot_lock_without_fcntl(tmp_path, monkeypatch):
    """subagent_snapshot 在无 fcntl 环境仍可加锁并检测并发占用。"""
    monkeypatch.setattr(compat_posix, 'fcntl', None)
    monkeypatch.setattr(compat_posix, 'msvcrt', None)
    workspace = tmp_path / 'ws'
    workspace.mkdir()
    lock_root = tmp_path / 'locks'
    with ss.acquire_workspace_write_lock(str(workspace), 'run-a', lock_root=lock_root):
        with pytest.raises(ValueError):
            with ss.acquire_workspace_write_lock(str(workspace), 'run-b', lock_root=lock_root):
                pass
    # 释放后应能重新获取同一工作区写锁。
    with ss.acquire_workspace_write_lock(str(workspace), 'run-c', lock_root=lock_root):
        pass


def test_safe_flags_fallback_without_o_nofollow():
    """平台缺少 O_NOFOLLOW 时兼容常量应回退为 0 而不抛 AttributeError。"""
    had_nofollow = hasattr(os, 'O_NOFOLLOW')
    saved_nofollow = getattr(os, 'O_NOFOLLOW', 0)
    try:
        if had_nofollow:
            delattr(os, 'O_NOFOLLOW')
        reloaded = importlib.reload(compat_posix)
        assert reloaded.SAFE_O_NOFOLLOW == 0
        assert reloaded.SAFE_O_DIRECTORY == getattr(os, 'O_DIRECTORY', 0)
        assert reloaded.SAFE_O_NONBLOCK == getattr(os, 'O_NONBLOCK', 0)
        assert reloaded.SAFE_O_CLOEXEC == getattr(os, 'O_CLOEXEC', 0)
        # 组合后的打开标志仍应是合法整数。
        flags = os.O_RDONLY | reloaded.SAFE_O_DIRECTORY | reloaded.SAFE_O_NOFOLLOW | reloaded.SAFE_O_CLOEXEC
        assert isinstance(flags, int)
    finally:
        if had_nofollow:
            setattr(os, 'O_NOFOLLOW', saved_nofollow)
        importlib.reload(compat_posix)


def test_symlink_or_copy_falls_back_on_eperm(tmp_path, monkeypatch):
    """os.symlink 抛 EPERM 时文件与目录均应安全降级复制。"""
    monkeypatch.setattr(os, 'symlink', _deny_symlink)

    src_file = tmp_path / 'source.txt'
    src_file.write_text('hello', encoding='utf-8')
    dst_file = tmp_path / 'nested' / 'target.txt'
    assert compat_posix.symlink_or_copy(src_file, dst_file) is False
    assert dst_file.read_text(encoding='utf-8') == 'hello'

    src_dir = tmp_path / 'source_dir'
    (src_dir / 'sub').mkdir(parents=True)
    (src_dir / 'sub' / 'data.txt').write_text('dir-data', encoding='utf-8')
    dst_dir = tmp_path / 'target_dir'
    assert compat_posix.symlink_or_copy(src_dir, dst_dir, is_dir=True) is False
    assert (dst_dir / 'sub' / 'data.txt').read_text(encoding='utf-8') == 'dir-data'

    with pytest.raises(OSError):
        compat_posix.symlink_or_copy(src_file, tmp_path / 'no_fallback.txt',
                                     allow_copy_fallback=False)


def test_workspace_isolation_degrades_when_symlink_denied(tmp_path, monkeypatch):
    """无软链权限时隔离沙箱应降级复制重型目录与大文件且不崩溃。"""
    ws = tmp_path / 'ws'
    (ws / 'src').mkdir(parents=True)
    (ws / 'src' / 'a.py').write_text('a = 1\n', encoding='utf-8')
    (ws / '.venv' / 'lib').mkdir(parents=True)
    (ws / '.venv' / 'lib' / 'big.bin').write_bytes(b'venv-big')
    (ws / 'models').mkdir()
    payload = b'x' * 64
    (ws / 'models' / 'model.bin').write_bytes(payload)

    monkeypatch.setattr(os, 'symlink', _deny_symlink)
    sandbox_root = tmp_path / 'sandboxes'
    ctx = wi.create_isolated_sandbox(
        ws, 'run-no-symlink', sandbox_root=sandbox_root, large_file_link_bytes=16)

    assert ctx.work_dir.is_dir()
    assert (ctx.work_dir / 'src' / 'a.py').read_text(encoding='utf-8') == 'a = 1\n'
    venv = ctx.work_dir / '.venv'
    assert venv.is_dir() and not venv.is_symlink()
    assert (venv / 'lib' / 'big.bin').read_bytes() == b'venv-big'
    big = ctx.work_dir / 'models' / 'model.bin'
    assert big.is_file() and not big.is_symlink()
    assert big.read_bytes() == payload
    assert 'models/model.bin' in ctx.base_manifest


def test_target_modules_have_no_bare_fcntl_or_posix_flags():
    """三个目标模块不得保留未保护的裸 import fcntl 或裸 os.O_* 标志。"""
    root = Path(__file__).resolve().parent.parent
    for name in ('mcp_skills_hub.py', 'subagent_snapshot.py', 'workspace_isolation.py'):
        text = (root / 'modules' / name).read_text(encoding='utf-8')
        assert 'import fcntl' not in text, f'{name} 仍存在裸 import fcntl'
        for flag in ('os.O_NOFOLLOW', 'os.O_DIRECTORY', 'os.O_NONBLOCK', 'os.O_CLOEXEC'):
            assert flag not in text, f'{name} 仍存在裸 {flag}'
