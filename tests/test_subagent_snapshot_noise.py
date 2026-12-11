"""子代理快照噪音路径过滤测试。

验证工具链、构建缓存与临时目录（.android-toolchain/gradle-home/.gradle/.tmp/.cache 等）
无论出现在非 git 目录遍历还是 git 仓库变更采集中，都不会进入快照基线或 changed_files，
同时正常源码文件的变更仍能被准确采集。
"""
import subprocess

import pytest

from modules import subagent_snapshot as ss


@pytest.fixture
def ws(tmp_path):
    root = tmp_path / 'workspace'
    root.mkdir()
    return root


def capture(ws, **kwargs):
    return ss.capture_run_baseline(str(ws), 'run-1', snap_root=ws.parent / 'snapshots', **kwargs)


def git(ws, *args):
    subprocess.run(['git', '-C', str(ws), *args], check=True, capture_output=True)


# 覆盖任务要求的全部噪音目录形态，含深层嵌套（.android-toolchain/gradle-home/.tmp）。
NOISE_FILES = [
    '.android-toolchain/gradle-home/.tmp/gradle-worker.bin',
    'nested/.tmp/a.txt',
    '.gradle/caches/x.bin',
    '.cache/y.bin',
    'backups/z.bin',
]


def make_noise(ws):
    """在工作区中批量创建噪音缓存文件。"""
    for rel in NOISE_FILES:
        path = ws / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b'noise\n')


def test_non_git_noise_paths_are_filtered(ws):
    # 非 git 工作区：噪音路径不进入基线快照，正常源码文件仍被采集。
    (ws / 'src').mkdir()
    (ws / 'src/main.py').write_text('print(1)\n', encoding='utf-8')
    make_noise(ws)
    base = capture(ws)
    assert set(base['files']) == {'src/main.py'}
    # 修改正常源码文件，并在基线之后新产生噪音文件。
    (ws / 'src/main.py').write_text('print(2)\n', encoding='utf-8')
    (ws / '.tmp').mkdir(exist_ok=True)
    (ws / '.tmp/late.bin').write_bytes(b'late noise\n')
    (ws / 'nested/.tmp/late.txt').write_text('late noise', encoding='utf-8')
    result = ss.collect_run_changes(str(ws), base)
    assert result['changed_files'] == ['src/main.py']
    assert all(rel not in result['changed_files'] for rel in NOISE_FILES)
    assert all(rel not in result['changed_files'] for rel in ('.tmp/late.bin', 'nested/.tmp/late.txt'))
    assert [item['path'] for item in result['file_changes']] == ['src/main.py']


def test_git_noise_paths_are_filtered(ws):
    # git 仓库：未跟踪的噪音文件（git status -uall 可见）同样被过滤，正常源码文件保留。
    git(ws, 'init')
    (ws / 'src').mkdir()
    (ws / 'src/main.py').write_text('v1\n', encoding='utf-8')
    make_noise(ws)
    git(ws, 'add', 'src')
    git(ws, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'init')
    base = capture(ws)
    assert base['is_git']
    assert set(base['files']) == {'src/main.py'}
    # 修改已跟踪源码文件，并在基线之后新增未跟踪噪音文件。
    (ws / 'src/main.py').write_text('v2\n', encoding='utf-8')
    (ws / '.gradle').mkdir(exist_ok=True)
    (ws / '.gradle/caches/late.bin').write_bytes(b'late noise\n')
    (ws / '.android-toolchain/gradle-home/.tmp/late.txt').write_text('late noise', encoding='utf-8')
    result = ss.collect_run_changes(str(ws), base)
    assert result['changed_files'] == ['src/main.py']
    assert all(rel not in result['changed_files'] for rel in NOISE_FILES)
    assert all(rel not in result['changed_files']
               for rel in ('.gradle/caches/late.bin', '.android-toolchain/gradle-home/.tmp/late.txt'))
    assert [item['path'] for item in result['file_changes']] == ['src/main.py']
