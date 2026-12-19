"""仅按工作区内的跟踪文件计算补丁，真实暂存区不参与写入。"""
import hashlib
import json
import os
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


ERRORS = (OSError, ValueError, subprocess.SubprocessError, RuntimeError)
DIFF = ('--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv',
        '--ignore-submodules=all', '--src-prefix=a/', '--dst-prefix=b/')


def git(work, *args, data=None, index=None):
    env = dict(PATH=os.defpath, HOME='/nonexistent', GIT_CONFIG_NOSYSTEM='1', GIT_OPTIONAL_LOCKS='0',
               GIT_TERMINAL_PROMPT='0', GIT_LITERAL_PATHSPECS='1', LC_ALL='C')
    if index:
        env['GIT_INDEX_FILE'] = str(index)
    return subprocess.run(['git', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
                           '-c', 'core.splitIndex=false', *args], cwd=work, env=env, input=data or b'',
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8, check=True).stdout


def is_git_workspace(work) -> bool:
    """仅通过目录标记判断 Git 工作区，不启动 Git 子进程。"""
    try:
        work = Path(work).resolve(strict=True)
        return any((p / '.git').exists() for p in (work, *work.parents))
    except (OSError, RuntimeError, TypeError, ValueError):
        return False


def identity(work):
    work = Path(work).resolve(strict=True)
    # 非 Git 目录直接失败，避免每次发送都启动 git 子进程。
    if not is_git_workspace(work):
        raise ValueError('非 Git 工作区')
    root, git_dir, head = git(work, 'rev-parse', '--show-toplevel', '--absolute-git-dir', 'HEAD').decode().splitlines()
    work.relative_to(root)
    info = Path(git_dir).stat()
    return json.dumps([str(work), root, git_dir, info.st_dev, info.st_ino, head])


def tracked(work):
    entries = git(work, 'ls-files', '-v', '--stage', '-z', '--', '.').split(b'\0')[:-1]
    names = []
    for entry in entries:
        meta, path = entry.split(b'\t', 1)
        flag, mode, _, stage = meta.split()
        if flag != b'H' or stage != b'0' or mode not in (b'100644', b'100755', b'120000'):
            raise ValueError('特殊索引不支持还原')
        names.append(path)
    return hashlib.sha256(b'\0'.join(names)).hexdigest()


def capture(work):
    work = Path(work).resolve(strict=True)
    # 进入并行前先用纯文件系统判定拦截非 Git 工作区，避免 fork 任何 git 子进程。
    if not is_git_workspace(work):
        raise ValueError('非 Git 工作区')
    # 三个只读 git 子进程彼此独立，并行执行以压缩发送链路的同步等待。
    with ThreadPoolExecutor(max_workers=3) as pool:
        key_future = pool.submit(identity, work)
        names_future = pool.submit(tracked, work)
        patch_future = pool.submit(git, work, 'diff', *DIFF, 'HEAD', '--', '.')
        key = key_future.result()
        names = names_future.result()
        patch = patch_future.result()
    if len(patch) > 4 * 1024 * 1024:
        raise ValueError('补丁过大')
    return key, names, patch


def result(ok=False, files=(), note='未请求还原工作区'):
    return dict(workspace_restored=ok, restored_files=list(files), restore_note=note)


def restore(work, row):
    try:
        if not row or identity(work) != row['repo'] or tracked(work) != row['tracked']:
            return result(note='无可用检查点，或仓库、提交、跟踪路径已变化')
        root = json.loads(row['repo'])[1]
        current = git(work, 'diff', *DIFF, 'HEAD', '--', '.')
        with tempfile.TemporaryDirectory() as tmp:
            index = Path(tmp) / 'index'
            def tree(patch):
                git(root, 'read-tree', 'HEAD', index=index)
                if patch:
                    git(root, 'apply', '--cached', '--whitespace=nowarn', '-', data=patch, index=index)
                return git(root, 'write-tree', index=index).strip().decode()
            before, after = tree(current), tree(row['patch'])
            files = git(work, 'diff', '--relative', '--no-renames', '--name-only', '-z', before, after, '--', '.')
            paths = [path.decode() for path in files.split(b'\0') if path]
            if paths:
                allowed = set(git(work, 'ls-files', '-z', '--', '.').split(b'\0'))
                if any(path.encode() not in allowed for path in paths):
                    return result(note='包含当前未跟踪路径，已跳过还原')
                patch = git(work, 'diff', *DIFF, before, after, '--', '.')
                git(root, 'apply', '--check', '--whitespace=nowarn', '-', data=patch)
                git(root, 'apply', '--whitespace=nowarn', '-', data=patch)
            return result(True, paths, '已还原跟踪文件' if paths else '跟踪文件已与检查点一致')
    except ERRORS:
        return result(note='工作区无法安全还原，已跳过')
