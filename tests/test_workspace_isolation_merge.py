"""双模式隔离沙箱与三方融合事务引擎测试。"""
import hashlib
import importlib.util
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

# 隔离副本中 modules 目录可能缺少 __init__.py，普通导入会命中主工作区同名包；
# 这里优先从与测试同级的 modules 目录加载待测模块，保证测试针对当前副本源码。
_LOCAL_WI_PATH = (
    Path(__file__).resolve().parent.parent / 'modules' / 'workspace_isolation.py')
if _LOCAL_WI_PATH.is_file():
    import modules as _modules_pkg

    _existing_wi = getattr(_modules_pkg, 'workspace_isolation', None)
    _existing_file = getattr(_existing_wi, '__file__', None)
    if not _existing_file or Path(_existing_file).resolve() != _LOCAL_WI_PATH.resolve():
        _spec = importlib.util.spec_from_file_location(
            'modules.workspace_isolation', _LOCAL_WI_PATH)
        _local_wi = importlib.util.module_from_spec(_spec)
        sys.modules['modules.workspace_isolation'] = _local_wi
        setattr(_modules_pkg, 'workspace_isolation', _local_wi)
        _spec.loader.exec_module(_local_wi)

from modules import workspace_isolation as wi
from modules import workspace_merge as wm


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return sha256_bytes(text.encode('utf-8'))


def run_git(ws: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ['git', '-C', str(ws), *args], check=True, capture_output=True)


def make_heavy_dirs(ws: Path) -> None:
    """在测试工作区创建重型与运行目录。"""
    heavy = {
        '.venv/lib/big.bin': b'venv-big',
        'node_modules/pkg/index.js': 'module.exports = 1\n',
        'data/runtime.db': b'sqlite-data',
        'logs/app.log': 'log\n',
        'backups/old.bak': b'backup',
        '.android-toolchain/tool.bin': b'tool',
    }
    for rel, content in heavy.items():
        path = ws / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, bytes):
            path.write_bytes(content)
        else:
            path.write_text(content, encoding='utf-8')


def test_non_git_isolation_copy_symlink_and_changes(tmp_path):
    ws = tmp_path / 'ws'
    (ws / 'src').mkdir(parents=True)
    (ws / 'src/a.py').write_text('a = 1\n', encoding='utf-8')
    (ws / 'src/b.py').write_text('b = 2\n', encoding='utf-8')
    (ws / 'docs').mkdir()
    (ws / 'docs/readme.md').write_text('hello\n', encoding='utf-8')
    make_heavy_dirs(ws)
    sandbox_root = tmp_path / 'sandboxes'

    ctx = wi.create_isolated_sandbox(ws, 'run-copy', sandbox_root=sandbox_root)
    assert ctx.isolation_mode == 'copy'
    assert ctx.is_git is False
    assert ctx.work_dir.is_dir()
    assert ctx.base_dir.is_dir()
    assert (ctx.work_dir / 'src/a.py').read_text(encoding='utf-8') == 'a = 1\n'
    assert (ctx.base_dir / 'src/a.py').read_text(encoding='utf-8') == 'a = 1\n'
    # 普通项目的重型缓存目录软链共享；data/logs 不再被误跳过，按普通源码拷贝。
    for name in ('.venv', 'node_modules', 'backups', '.android-toolchain'):
        link = ctx.work_dir / name
        assert link.is_symlink()
        assert link.resolve() == (ws / name).resolve()
        assert name not in ctx.base_manifest
    for name in ('data', 'logs'):
        copied_dir = ctx.work_dir / name
        assert copied_dir.is_dir() and not copied_dir.is_symlink()
        assert (ctx.base_dir / name).is_dir()
    assert 'data/runtime.db' in ctx.base_manifest
    assert 'logs/app.log' in ctx.base_manifest
    assert set(ctx.base_manifest) == {
        'src/a.py', 'src/b.py', 'docs/readme.md', 'data/runtime.db', 'logs/app.log'}
    assert not (ctx.base_dir / '.venv').exists()

    # 修改、新增、删除源码并制造噪音文件，变更采集应准确过滤。
    (ctx.work_dir / 'src/a.py').write_text('a = 10\n', encoding='utf-8')
    (ctx.work_dir / 'src/new.py').write_text('new = 3\n', encoding='utf-8')
    (ctx.work_dir / 'src/b.py').unlink()
    (ctx.work_dir / 'src/__pycache__').mkdir()
    (ctx.work_dir / 'src/__pycache__/noise.pyc').write_bytes(b'noise')
    (ctx.work_dir / '.cache').mkdir()
    (ctx.work_dir / '.cache/x.bin').write_bytes(b'noise')
    changes = wi.collect_sandbox_changes(ctx)
    assert changes['added'] == ['src/new.py']
    assert changes['modified'] == ['src/a.py']
    assert changes['deleted'] == ['src/b.py']
    assert changes['changed_files'] == ['src/a.py', 'src/b.py', 'src/new.py']

    # 保留基线模式只删除工作副本，完整清理模式删除整个沙箱目录。
    result = wi.cleanup_sandbox(ctx, keep_base=True)
    assert result['ok'] is True
    assert result['base_kept'] is True
    assert not ctx.work_dir.exists()
    assert (ctx.base_dir / 'src/a.py').is_file()
    result = wi.cleanup_sandbox(ctx)
    assert result['ok'] is True
    assert not ctx.sandbox_dir.exists()


def test_non_git_threshold_fallback_and_whitelist_scoped_copy(tmp_path):
    ws = tmp_path / 'ws'
    (ws / 'src').mkdir(parents=True)
    (ws / 'src/a.py').write_text('a\n', encoding='utf-8')
    (ws / 'src/b.py').write_text('b\n', encoding='utf-8')
    (ws / 'docs').mkdir()
    (ws / 'docs/d.md').write_text('doc\n', encoding='utf-8')
    make_heavy_dirs(ws)
    sandbox_root = tmp_path / 'sandboxes'

    # 全量 3 个源码文件超过 max_files=2，但白名单只含 1 个文件，允许裁剪拷贝。
    scoped = wi.create_isolated_sandbox(
        ws, 'scoped', allowed_paths=['src/a.py'], sandbox_root=sandbox_root, max_files=2)
    assert scoped.isolation_mode == 'copy'
    assert scoped.scoped_copy is True
    assert scoped.fallback_reason == ''
    assert set(scoped.base_manifest) == {'src/a.py'}
    assert (scoped.work_dir / 'src/a.py').is_file()
    assert not (scoped.work_dir / 'src/b.py').exists()
    assert (scoped.work_dir / 'docs').is_symlink()
    assert (scoped.work_dir / 'docs').resolve() == (ws / 'docs').resolve()
    assert (scoped.work_dir / '.venv').is_symlink()
    (scoped.work_dir / 'src/a.py').write_text('a2\n', encoding='utf-8')
    changes = wi.collect_sandbox_changes(scoped)
    assert changes['modified'] == ['src/a.py']
    assert changes['added'] == [] and changes['deleted'] == []
    wi.cleanup_sandbox(scoped)

    # 白名单范围本身也超阈值，必须降级为短锁模式。
    fallback = wi.create_isolated_sandbox(
        ws, 'fallback', allowed_paths=['src'], sandbox_root=sandbox_root, max_files=1)
    assert fallback.isolation_mode == 'fallback_lock'
    assert '超过阈值' in fallback.fallback_reason
    assert not fallback.sandbox_dir.exists()
    assert wi.collect_sandbox_changes(fallback)['changed_files'] == []

    # 无白名单且超阈值同样降级。
    fallback2 = wi.create_isolated_sandbox(
        ws, 'fallback2', sandbox_root=sandbox_root, max_bytes=1)
    assert fallback2.isolation_mode == 'fallback_lock'
    assert fallback2.fallback_reason


def test_git_isolation_worktree_sync_changes_and_cleanup(tmp_path):
    ws = tmp_path / 'repo'
    ws.mkdir()
    run_git(ws, 'init')
    (ws / 'src').mkdir()
    (ws / 'src/app.py').write_text('v1\n', encoding='utf-8')
    (ws / 'src/del.py').write_text('delete me\n', encoding='utf-8')
    run_git(ws, 'add', 'src')
    run_git(ws, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'init')

    # 制造未提交修改、未跟踪新增、已删除文件与重型目录。
    (ws / 'src/app.py').write_text('v1-uncommitted\n', encoding='utf-8')
    (ws / 'src/untracked.py').write_text('untracked\n', encoding='utf-8')
    (ws / 'src/del.py').unlink()
    make_heavy_dirs(ws)
    sandbox_root = tmp_path / 'sandboxes'

    ctx = wi.create_isolated_sandbox(ws, 'git-run', sandbox_root=sandbox_root)
    assert ctx.isolation_mode == 'git'
    assert ctx.is_git is True
    assert ctx.worktree_path
    assert (ctx.work_dir / '.git').is_file()
    assert (ctx.work_dir / 'src/app.py').read_text(encoding='utf-8') == 'v1-uncommitted\n'
    assert (ctx.work_dir / 'src/untracked.py').read_text(encoding='utf-8') == 'untracked\n'
    assert not (ctx.work_dir / 'src/del.py').exists()
    for name in ('.venv', 'node_modules', 'backups', '.android-toolchain'):
        link = ctx.work_dir / name
        assert link.is_symlink()
        assert link.resolve() == (ws / name).resolve()
        assert name not in ctx.base_manifest
    # 普通项目 data/logs 正常拷贝并进入基线清单。
    for name in ('data', 'logs'):
        copied_dir = ctx.work_dir / name
        assert copied_dir.is_dir() and not copied_dir.is_symlink()
    assert set(ctx.base_manifest) == {
        'src/app.py', 'src/untracked.py', 'data/runtime.db', 'logs/app.log'}
    assert ctx.base_manifest['src/app.py']['sha256'] == sha256_text('v1-uncommitted\n')
    assert (ctx.base_dir / 'src/app.py').read_text(encoding='utf-8') == 'v1-uncommitted\n'

    (ctx.work_dir / 'src/app.py').write_text('merged\n', encoding='utf-8')
    (ctx.work_dir / 'src/extra.py').write_text('extra\n', encoding='utf-8')
    (ctx.work_dir / 'src/untracked.py').unlink()
    changes = wi.collect_sandbox_changes(ctx)
    assert changes['added'] == ['src/extra.py']
    assert changes['modified'] == ['src/app.py']
    assert changes['deleted'] == ['src/untracked.py']

    wi.cleanup_sandbox(ctx)
    assert not ctx.sandbox_dir.exists()
    listing = run_git(ws, 'worktree', 'list', '--porcelain').stdout.decode('utf-8')
    assert 'git-run' not in listing
    assert listing.count('worktree ') == 1


def test_prune_expired_sandboxes_cleans_copy_and_git(tmp_path):
    ws = tmp_path / 'ws'
    (ws / 'src').mkdir(parents=True)
    (ws / 'src/a.py').write_text('a\n', encoding='utf-8')
    sandbox_root = tmp_path / 'sandboxes'
    old = wi.create_isolated_sandbox(ws, 'old', sandbox_root=sandbox_root)
    fresh = wi.create_isolated_sandbox(ws, 'fresh', sandbox_root=sandbox_root)
    past = time.time() - 1000
    os.utime(old.sandbox_dir, (past, past))
    removed = wi.prune_expired_sandboxes(sandbox_root, max_age_sec=10)
    assert removed == 1
    assert not old.sandbox_dir.exists()
    assert fresh.sandbox_dir.exists()

    # Git 沙箱过期时同时回收 worktree 注册。
    repo = tmp_path / 'repo'
    repo.mkdir()
    run_git(repo, 'init')
    (repo / 'a.py').write_text('a\n', encoding='utf-8')
    run_git(repo, 'add', 'a.py')
    run_git(repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'init')
    git_ctx = wi.create_isolated_sandbox(repo, 'gold', sandbox_root=sandbox_root)
    os.utime(git_ctx.sandbox_dir, (past, past))
    removed = wi.prune_expired_sandboxes(sandbox_root, max_age_sec=10)
    assert removed == 1
    assert not git_ctx.sandbox_dir.exists()
    listing = run_git(repo, 'worktree', 'list', '--porcelain').stdout.decode('utf-8')
    assert 'gold' not in listing


def test_three_way_merge_clean_conflict_and_stage(tmp_path):
    ws = tmp_path / 'ws'
    (ws / 'src').mkdir(parents=True)
    base_files = {
        'src/merge.txt': 'line1\nline2\nline3\nline4\nline5\n',
        'src/conflict.txt': 'a\nb\nc\n',
        'src/adopt.txt': 'orig\n',
        'src/delete_mod.txt': 'base\n',
        'src/same.txt': 'same\n',
        'src/del_by_theirs.txt': 'remove\n',
    }
    for rel, content in base_files.items():
        path = ws / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding='utf-8')
    (ws / 'src/binary.bin').write_bytes(b'\x00base\x01')
    make_heavy_dirs(ws)
    ctx = wi.create_isolated_sandbox(ws, 'merge-plan', sandbox_root=tmp_path / 'sandboxes')

    # 主工作区（Ours）改动。
    (ws / 'src/merge.txt').write_text('OURS1\nline2\nline3\nline4\nline5\n', encoding='utf-8')
    (ws / 'src/conflict.txt').write_text('a\nOURS2\nc\n', encoding='utf-8')
    (ws / 'src/delete_mod.txt').write_text('ours modified\n', encoding='utf-8')
    (ws / 'src/same.txt').write_text('both same\n', encoding='utf-8')
    (ws / 'src/binary.bin').write_bytes(b'\x00ours\x01')

    # 沙箱（Theirs）改动。
    work = ctx.work_dir
    (work / 'src/merge.txt').write_text('line1\nline2\nline3\nline4\nTHEIRS5\n', encoding='utf-8')
    (work / 'src/conflict.txt').write_text('a\nTHEIRS2\nc\n', encoding='utf-8')
    (work / 'src/adopt.txt').write_text('theirs adopt\n', encoding='utf-8')
    (work / 'src/delete_mod.txt').unlink()
    (work / 'src/same.txt').write_text('both same\n', encoding='utf-8')
    (work / 'src/del_by_theirs.txt').unlink()
    (work / 'src/binary.bin').write_bytes(b'\x00theirs\x01')
    (work / 'src/added.txt').write_text('added by theirs\n', encoding='utf-8')

    changes = wi.collect_sandbox_changes(ctx)
    assert 'src/added.txt' in changes['added']
    assert 'src/del_by_theirs.txt' in changes['deleted']
    plan = wm.plan_three_way_merge(ws, ctx, changes)
    clean = {entry['path']: entry for entry in plan['clean_entries']}
    conflicts = {entry['path']: entry for entry in plan['conflict_entries']}
    skipped = set(plan['skipped'])

    # 同文件不同行自动三方合并。
    assert clean['src/merge.txt']['status'] == 'merged'
    merged_text = clean['src/merge.txt']['content']
    assert 'OURS1' in merged_text and 'THEIRS5' in merged_text
    assert '<<<<<<<' not in merged_text
    # 主工作区未改直接采用 Theirs，以及沙箱删除主工作区未改文件。
    assert clean['src/adopt.txt']['content'] == 'theirs adopt\n'
    assert clean['src/added.txt']['content'] == 'added by theirs\n'
    assert clean['src/del_by_theirs.txt']['action'] == 'delete'
    assert 'src/same.txt' in skipped

    # 同行冲突附带标准冲突文本与 ours_sha256。
    conflict = conflicts['src/conflict.txt']
    assert conflict['conflict_kind'] == 'content'
    assert '<<<<<<<' in conflict['conflict_text']
    assert '=======' in conflict['conflict_text']
    assert '>>>>>>>' in conflict['conflict_text']
    assert 'OURS2' in conflict['conflict_text'] and 'THEIRS2' in conflict['conflict_text']
    assert conflict['ours_sha256'] == sha256_text('a\nOURS2\nc\n')
    # 删改冲突与二进制冲突。
    assert conflicts['src/delete_mod.txt']['conflict_kind'] == 'delete_modify'
    assert conflicts['src/binary.bin']['conflict_kind'] == 'binary'
    assert conflicts['src/binary.bin']['ours_sha256'] == sha256_bytes(b'\x00ours\x01')

    # 独立暂存沙箱不得提前改动主工作区。
    stage = wm.stage_merge_sandbox(
        ws, ctx, plan['clean_entries'], plan['conflict_entries'],
        stage_dir=tmp_path / 'stage')
    assert isinstance(stage, Path)
    assert (ws / 'src/merge.txt').read_text(encoding='utf-8').startswith('OURS1\n')
    assert '<<<<<<<' not in (ws / 'src/conflict.txt').read_text(encoding='utf-8')
    assert (stage / 'src/merge.txt').read_text(encoding='utf-8') == merged_text
    assert '<<<<<<<' in (stage / 'src/conflict.txt').read_text(encoding='utf-8')
    assert (stage / 'src/adopt.txt').read_text(encoding='utf-8') == 'theirs adopt\n'
    assert (stage / 'src/added.txt').is_file()
    assert not (stage / 'src/del_by_theirs.txt').exists()
    assert (stage / '.venv').is_symlink()
    wi.cleanup_sandbox(ctx)


def test_apply_transaction_stale_revert_switch_and_rollback(tmp_path, monkeypatch):
    ws = tmp_path / 'ws'
    ws.mkdir()
    (ws / 'a.py').write_text('a-orig\n', encoding='utf-8')
    (ws / 'b.py').write_text('b-orig\n', encoding='utf-8')
    (ws / 'c.py').write_text('c-orig\n', encoding='utf-8')
    snap_root = tmp_path / 'snaps'

    final_files = [
        {'path': 'a.py', 'content': 'a-merged\n'},
        {'path': 'b.py', 'action': 'delete'},
        {'path': 'new.py', 'content': 'new-content\n'},
    ]
    theirs_files = [
        {'path': 'a.py', 'content': 'a-theirs\n'},
        {'path': 'b.py', 'content': 'b-theirs\n'},
        {'path': 'new.py', 'content': 'new-theirs\n'},
    ]
    expected = {
        'a.py': sha256_text('a-orig\n'),
        'b.py': sha256_text('b-orig\n'),
        'new.py': None,
    }
    result = wm.apply_merge_atomically(
        ws, 'm1', final_files, expected_ours_hashes=expected,
        snap_root=snap_root, theirs_files=theirs_files, run_id='run-m1')
    assert result['ok'] is True
    assert result['stale'] is False
    assert (ws / 'a.py').read_text(encoding='utf-8') == 'a-merged\n'
    assert not (ws / 'b.py').exists()
    assert (ws / 'new.py').read_text(encoding='utf-8') == 'new-content\n'
    pre_dir = Path(result['pre_merge_snap_dir'])
    theirs_dir = Path(result['theirs_snap_dir'])
    assert pre_dir == snap_root / 'merges' / 'm1' / 'pre_merge'
    assert (pre_dir / 'a.py').read_text(encoding='utf-8') == 'a-orig\n'
    assert (pre_dir / 'b.py').read_text(encoding='utf-8') == 'b-orig\n'
    assert (theirs_dir / 'a.py').read_text(encoding='utf-8') == 'a-theirs\n'
    assert (theirs_dir / 'b.py').read_text(encoding='utf-8') == 'b-theirs\n'
    merged_by_path = {item['path']: item for item in result['merged_files']}
    assert merged_by_path['a.py']['status'] == 'modified'
    assert merged_by_path['a.py']['pre_exists'] is True
    assert merged_by_path['a.py']['after_sha256'] == sha256_text('a-merged\n')
    assert merged_by_path['b.py']['status'] == 'deleted'
    assert merged_by_path['new.py']['status'] == 'added'

    # 乐观锁漂移：期望哈希不匹配时立即拒绝且不改动主工作区。
    stale = wm.apply_merge_atomically(
        ws, 'm-stale', [{'path': 'a.py', 'content': 'should-not-write\n'}],
        expected_ours_hashes={'a.py': 'deadbeef'}, snap_root=snap_root)
    assert stale['ok'] is False
    assert stale['stale'] is True
    assert stale['drifted_paths'] == ['a.py']
    assert (ws / 'a.py').read_text(encoding='utf-8') == 'a-merged\n'
    assert not (snap_root / 'merges' / 'm-stale').exists()

    # 合并后被外部修改，回滚必须拒绝并返回冲突列表。
    (ws / 'a.py').write_text('external-change\n', encoding='utf-8')
    refused = wm.revert_merge_transaction(ws, result)
    assert refused['ok'] is False
    assert refused['conflict'] is True
    assert refused['conflicting_paths'] == ['a.py']
    assert (ws / 'a.py').read_text(encoding='utf-8') == 'external-change\n'

    # 恢复合并后状态，再执行完整回滚。
    (ws / 'a.py').write_text('a-merged\n', encoding='utf-8')
    reverted = wm.revert_merge_transaction(ws, result)
    assert reverted['ok'] is True
    assert (ws / 'a.py').read_text(encoding='utf-8') == 'a-orig\n'
    assert (ws / 'b.py').read_text(encoding='utf-8') == 'b-orig\n'
    assert not (ws / 'new.py').exists()

    # 再次合入并一键切换 theirs / ours。
    applied = wm.apply_merge_atomically(
        ws, 'm2', final_files, expected_ours_hashes=expected,
        snap_root=snap_root, theirs_files=theirs_files, run_id='run-m2')
    assert applied['ok'] is True
    switched = wm.switch_merge_side(ws, applied, 'theirs')
    assert switched['ok'] is True
    assert switched['side'] == 'theirs'
    assert (ws / 'a.py').read_text(encoding='utf-8') == 'a-theirs\n'
    assert (ws / 'b.py').read_text(encoding='utf-8') == 'b-theirs\n'
    assert (ws / 'new.py').read_text(encoding='utf-8') == 'new-theirs\n'
    switched_paths = {item['path']: item for item in switched['merged_files']}
    assert switched_paths['a.py']['after_sha256'] == sha256_text('a-theirs\n')

    # 切换后的漂移校验与切回 ours。
    (ws / 'a.py').write_text('drift-after-switch\n', encoding='utf-8')
    drift = wm.switch_merge_side(ws, switched, 'ours')
    assert drift['ok'] is False
    assert drift['stale'] is True
    assert drift['drifted_paths'] == ['a.py']
    (ws / 'a.py').write_text('a-theirs\n', encoding='utf-8')
    back = wm.switch_merge_side(ws, switched, 'ours')
    assert back['ok'] is True
    assert (ws / 'a.py').read_text(encoding='utf-8') == 'a-orig\n'
    assert (ws / 'b.py').read_text(encoding='utf-8') == 'b-orig\n'
    assert not (ws / 'new.py').exists()
    with pytest.raises(ValueError):
        wm.switch_merge_side(ws, back, 'invalid')

    # 故障注入：第二个文件落盘失败时必须按 pre_merge 全量回滚。
    ws2 = tmp_path / 'ws2'
    ws2.mkdir()
    for name in ('r1.py', 'r2.py', 'r3.py'):
        (ws2 / name).write_text(f'{name}-orig\n', encoding='utf-8')
    calls = {'count': 0}
    real_replace = wm._atomic_replace

    def flaky_replace(src, dst):
        calls['count'] += 1
        if calls['count'] == 2:
            raise RuntimeError('injected replace failure')
        return real_replace(src, dst)

    monkeypatch.setattr(wm, '_atomic_replace', flaky_replace)
    failed = wm.apply_merge_atomically(
        ws2, 'm-fail',
        [
            {'path': 'r1.py', 'content': 'r1-new\n'},
            {'path': 'r2.py', 'content': 'r2-new\n'},
            {'path': 'r3.py', 'content': 'r3-new\n'},
            {'path': 'new.py', 'content': 'new\n'},
        ],
        expected_ours_hashes={
            'r1.py': sha256_text('r1.py-orig\n'),
            'r2.py': sha256_text('r2.py-orig\n'),
            'r3.py': sha256_text('r3.py-orig\n'),
            'new.py': None,
        },
        snap_root=snap_root,
    )
    assert failed['ok'] is False
    assert failed['rolled_back'] is True
    assert 'injected replace failure' in failed['error']
    assert (ws2 / 'r1.py').read_text(encoding='utf-8') == 'r1.py-orig\n'
    assert (ws2 / 'r2.py').read_text(encoding='utf-8') == 'r2.py-orig\n'
    assert (ws2 / 'r3.py').read_text(encoding='utf-8') == 'r3.py-orig\n'
    assert not (ws2 / 'new.py').exists()


def test_detect_high_risk_conflicts():
    high, reasons = wm.detect_high_risk_conflicts(['src/a.py'])
    assert high is False and reasons == []

    high, reasons = wm.detect_high_risk_conflicts(['migrations/0001_init.py'])
    assert high is True and any('数据库' in reason for reason in reasons)

    high, reasons = wm.detect_high_risk_conflicts(['modules/auth_core.py'])
    assert high is True and any('鉴权' in reason for reason in reasons)

    high, reasons = wm.detect_high_risk_conflicts(['deploy/systemd/hub.service'])
    assert high is True and any('基础设施' in reason for reason in reasons)

    high, reasons = wm.detect_high_risk_conflicts(['Caddyfile'])
    assert high is True

    high, reasons = wm.detect_high_risk_conflicts(['config/.env.production'])
    assert high is True and any('凭据' in reason or '.env' in reason for reason in reasons)

    high, reasons = wm.detect_high_risk_conflicts([], deleted_paths=['a.py', 'b.py', 'c.py'])
    assert high is False
    high, reasons = wm.detect_high_risk_conflicts(
        [], deleted_paths=['a.py', 'b.py', 'c.py', 'd.py'])
    assert high is True and any('删除' in reason for reason in reasons)


def test_non_git_large_file_symlink_and_merge(tmp_path):
    """非 Git 工作区大文件以软链共享，不触发降级且常规源码可三方融合。"""
    ws = tmp_path / 'ws'
    (ws / 'models').mkdir(parents=True)
    large_file = ws / 'models/model.bin'
    large_file.write_bytes(b'\x00' * (2 * 1024 * 1024))
    (ws / 'src').mkdir()
    (ws / 'src/app.py').write_text('line1\nline2\nline3\nline4\nline5\n', encoding='utf-8')
    make_heavy_dirs(ws)
    sandbox_root = tmp_path / 'sandboxes'

    # 自定义 1MB 阈值，并把源码配额设得远小于大文件体积，验证大文件不占配额也不降级。
    ctx = wi.create_isolated_sandbox(
        ws, 'large-link', sandbox_root=sandbox_root,
        max_bytes=64 * 1024, large_file_link_bytes=1024 * 1024)
    assert ctx.isolation_mode == 'copy'
    assert ctx.fallback_reason == ''
    assert 'models/model.bin' in ctx.symlinked_entries
    link = ctx.work_dir / 'models/model.bin'
    assert link.is_symlink()
    assert link.resolve() == large_file.resolve()
    assert 'models/model.bin' not in ctx.base_manifest
    assert not (ctx.base_dir / 'models/model.bin').exists()
    # 重型/运行目录共享逻辑保持不变。
    assert (ctx.work_dir / '.venv').is_symlink()

    # 未改动的大文件软链不应计入变更。
    changes = wi.collect_sandbox_changes(ctx)
    assert changes['changed_files'] == []

    # 常规源码可独立修改并完成三方融合。
    (ws / 'src/app.py').write_text('OURS1\nline2\nline3\nline4\nline5\n', encoding='utf-8')
    (ctx.work_dir / 'src/app.py').write_text(
        'line1\nline2\nline3\nline4\nTHEIRS5\n', encoding='utf-8')
    changes = wi.collect_sandbox_changes(ctx)
    assert changes['modified'] == ['src/app.py']
    plan = wm.plan_three_way_merge(ws, ctx, changes)
    clean = {entry['path']: entry for entry in plan['clean_entries']}
    assert clean['src/app.py']['status'] == 'merged'
    merged_text = clean['src/app.py']['content']
    assert 'OURS1' in merged_text and 'THEIRS5' in merged_text
    assert '<<<<<<<' not in merged_text

    # 删除软链后写入新常规文件，应按修改识别。
    link.unlink()
    link.write_bytes(b'\x00replacement')
    changes = wi.collect_sandbox_changes(ctx)
    assert 'models/model.bin' in changes['modified']
    assert 'models/model.bin' not in changes['added']
    wi.cleanup_sandbox(ctx)

    # 白名单精确指定的大文件仍需深拷贝，不作为软链共享。
    allowed_ctx = wi.create_isolated_sandbox(
        ws, 'large-allowed', sandbox_root=sandbox_root,
        allowed_paths=['models/model.bin'], max_bytes=4 * 1024 * 1024,
        large_file_link_bytes=1024 * 1024)
    assert allowed_ctx.isolation_mode == 'copy'
    assert allowed_ctx.symlinked_entries == []
    copied = allowed_ctx.work_dir / 'models/model.bin'
    assert copied.is_file() and not copied.is_symlink()
    assert 'models/model.bin' in allowed_ctx.base_manifest
    wi.cleanup_sandbox(allowed_ctx)


def test_scoped_copy_preserves_package_imports_without_false_changes(tmp_path):
    """裁剪型隔离副本补齐祖先包 __init__.py 与兄弟模块软链，且变更采集不误报支撑文件。"""
    ws = tmp_path / 'ws'
    (ws / 'pkg').mkdir(parents=True)
    (ws / 'pkg/__init__.py').write_text('PACKAGE = "pkg"\n', encoding='utf-8')
    (ws / 'pkg/mod_a.py').write_text('VALUE = "main-a"\n', encoding='utf-8')
    (ws / 'pkg/mod_b.py').write_text('SIBLING = "main-b"\n', encoding='utf-8')
    (ws / 'docs').mkdir()
    (ws / 'docs/readme.md').write_text('doc\n', encoding='utf-8')
    sandbox_root = tmp_path / 'sandboxes'

    # 全量 4 个源码文件超过 max_files=2，白名单仅 1 个文件，触发裁剪型深拷贝副本。
    ctx = wi.create_isolated_sandbox(
        ws, 'pkg-scoped', allowed_paths=['pkg/mod_a.py'], sandbox_root=sandbox_root, max_files=2)
    assert ctx.isolation_mode == 'copy'
    assert ctx.scoped_copy is True
    assert set(ctx.base_manifest) == {'pkg/mod_a.py'}

    # 祖先包的 __init__.py 必须真实复制到沙箱，兄弟模块以指向主目录的软链共享。
    init_copy = ctx.work_dir / 'pkg/__init__.py'
    assert init_copy.is_file() and not init_copy.is_symlink()
    assert init_copy.read_text(encoding='utf-8') == 'PACKAGE = "pkg"\n'
    sibling_link = ctx.work_dir / 'pkg/mod_b.py'
    assert sibling_link.is_symlink()
    assert sibling_link.resolve() == (ws / 'pkg/mod_b.py').resolve()

    # 修改白名单文件后，即使 PYTHONPATH 指向原始主工作区，沙箱内导入也应读到新值。
    (ctx.work_dir / 'pkg/mod_a.py').write_text('VALUE = "sandbox-a"\n', encoding='utf-8')
    env = dict(os.environ)
    env['PYTHONPATH'] = str(ws)
    env['PYTHONDONTWRITEBYTECODE'] = '1'
    probe = subprocess.run(
        [sys.executable, '-c',
         'import pkg.mod_a, pkg.mod_b; print(pkg.mod_a.VALUE); print(pkg.mod_b.SIBLING)'],
        cwd=ctx.work_dir, env=env, capture_output=True, text=True, check=True)
    assert probe.stdout.splitlines() == ['sandbox-a', 'main-b']

    # 变更采集仅上报白名单文件，不误报补齐的 __init__.py 与兄弟模块软链。
    changes = wi.collect_sandbox_changes(ctx)
    assert changes['modified'] == ['pkg/mod_a.py']
    assert changes['added'] == []
    assert changes['deleted'] == []
    assert changes['changed_files'] == ['pkg/mod_a.py']
    wi.cleanup_sandbox(ctx)


def test_ordinary_project_data_dir_copied_and_merged(tmp_path):
    """普通项目的 data/config.json 正常拷贝并参与三方融合，不会被误跳过。"""
    ws = tmp_path / 'ordinary'
    (ws / 'data').mkdir(parents=True)
    (ws / 'data/config.json').write_text(
        '{\n  "name": "demo",\n  "port": 8080,\n  "mode": "prod"\n}\n', encoding='utf-8')
    sandbox_root = tmp_path / 'sandboxes'

    ctx = wi.create_isolated_sandbox(ws, 'ordinary-data', sandbox_root=sandbox_root)
    assert ctx.policy['is_hub_root'] is False
    assert (ctx.work_dir / 'data').is_dir()
    assert not (ctx.work_dir / 'data').is_symlink()
    assert (ctx.work_dir / 'data/config.json').is_file()
    assert not (ctx.work_dir / 'data/config.json').is_symlink()
    assert 'data/config.json' in ctx.base_manifest

    # 主工作区修改首行，沙箱修改末行，应自动三方融合。
    (ws / 'data/config.json').write_text(
        '{\n  "name": "main",\n  "port": 8080,\n  "mode": "prod"\n}\n', encoding='utf-8')
    (ctx.work_dir / 'data/config.json').write_text(
        '{\n  "name": "demo",\n  "port": 8080,\n  "mode": "sandbox"\n}\n', encoding='utf-8')
    changes = wi.collect_sandbox_changes(ctx)
    assert changes['modified'] == ['data/config.json']
    assert changes['added'] == [] and changes['deleted'] == []
    plan = wm.plan_three_way_merge(ws, ctx, changes)
    clean = {entry['path']: entry for entry in plan['clean_entries']}
    assert clean['data/config.json']['status'] == 'merged'
    merged = clean['data/config.json']['content']
    assert '"name": "main"' in merged and '"mode": "sandbox"' in merged
    assert '<<<<<<<' not in merged
    wi.cleanup_sandbox(ctx)


def test_hub_service_root_still_skips_runtime_data(tmp_path):
    """同时含 app.py、router.py、modules/ 的 Hub 根目录仍跳过并软链共享 data/。"""
    hub = tmp_path / 'hub'
    (hub / 'modules').mkdir(parents=True)
    (hub / 'app.py').write_text('app = True\n', encoding='utf-8')
    (hub / 'router.py').write_text('router = True\n', encoding='utf-8')
    (hub / 'modules/__init__.py').write_text('', encoding='utf-8')
    (hub / 'data').mkdir()
    (hub / 'data/config.json').write_text('{"runtime": true}\n', encoding='utf-8')
    (hub / 'src').mkdir()
    (hub / 'src/a.py').write_text('a = 1\n', encoding='utf-8')
    sandbox_root = tmp_path / 'sandboxes'

    ctx = wi.create_isolated_sandbox(hub, 'hub-root', sandbox_root=sandbox_root)
    assert ctx.policy['is_hub_root'] is True
    assert (ctx.work_dir / 'data').is_symlink()
    assert (ctx.work_dir / 'data').resolve() == (hub / 'data').resolve()
    assert 'data/config.json' not in ctx.base_manifest
    assert (ctx.work_dir / 'src/a.py').is_file()
    assert 'src/a.py' in ctx.base_manifest
    wi.cleanup_sandbox(ctx)


@pytest.mark.parametrize(
    'manifest,heavy_dir,heavy_file,src_suffix',
    [
        ('package.json', 'node_modules', 'node_modules/pkg/index.js', '.js'),
        ('Cargo.toml', 'target', 'target/debug/app', '.rs'),
        ('go.mod', 'vendor', 'vendor/dep/dep.go', '.go'),
    ],
)
def test_multilang_heavy_dirs_symlink_and_scoped_manifests(
        tmp_path, manifest, heavy_dir, heavy_file, src_suffix):
    """多语言工程重型目录自动软链共享，裁剪模式自动带入根清单且不误报变更。"""
    ws = tmp_path / f'proj-{heavy_dir}'
    (ws / 'src').mkdir(parents=True)
    (ws / manifest).write_text('{}\n', encoding='utf-8')
    heavy_path = ws / heavy_file
    heavy_path.parent.mkdir(parents=True)
    heavy_path.write_text('heavy\n', encoding='utf-8')
    (ws / f'src/a{src_suffix}').write_text('a\n', encoding='utf-8')
    (ws / f'src/b{src_suffix}').write_text('b\n', encoding='utf-8')
    sandbox_root = tmp_path / 'sandboxes'

    # 全量副本：重型目录软链共享，根清单作为普通源码拷贝并纳入基线。
    full = wi.create_isolated_sandbox(ws, f'full-{heavy_dir}', sandbox_root=sandbox_root)
    assert full.isolation_mode == 'copy'
    assert (full.work_dir / heavy_dir).is_symlink()
    assert (full.work_dir / heavy_dir).resolve() == (ws / heavy_dir).resolve()
    assert heavy_dir in full.policy['shared_dirs']
    assert manifest in full.policy['manifest_files']
    assert (full.work_dir / manifest).is_file()
    assert not (full.work_dir / manifest).is_symlink()
    assert manifest in full.base_manifest
    wi.cleanup_sandbox(full)

    # 裁剪副本：3 个源码文件超过 max_files=2，仅白名单 src/a* 深拷贝。
    scoped = wi.create_isolated_sandbox(
        ws, f'scoped-{heavy_dir}', sandbox_root=sandbox_root,
        allowed_paths=[f'src/a{src_suffix}'], max_files=2)
    assert scoped.isolation_mode == 'copy'
    assert scoped.scoped_copy is True
    assert (scoped.work_dir / heavy_dir).is_symlink()
    manifest_target = scoped.work_dir / manifest
    assert manifest_target.is_symlink()
    assert manifest_target.resolve() == (ws / manifest).resolve()
    assert manifest in scoped.support_files
    assert manifest not in scoped.base_manifest
    assert set(scoped.base_manifest) == {f'src/a{src_suffix}'}

    # 修改白名单文件后只上报该文件，支撑清单文件不产生误报变更。
    (scoped.work_dir / f'src/a{src_suffix}').write_text('changed\n', encoding='utf-8')
    changes = wi.collect_sandbox_changes(scoped)
    assert changes['modified'] == [f'src/a{src_suffix}']
    assert changes['added'] == [] and changes['deleted'] == []
    wi.cleanup_sandbox(scoped)


def test_extra_skip_dirs_and_include_dirs_policy_override(tmp_path):
    """项目策略 extra_skip_dirs 追加软链共享，include_dirs 强制解除跳过并纳入源码。"""
    ws = tmp_path / 'policy-proj'
    (ws / 'src').mkdir(parents=True)
    (ws / 'src/main.py').write_text('main = 1\n', encoding='utf-8')
    (ws / 'generated').mkdir()
    (ws / 'generated/output.txt').write_text('generated\n', encoding='utf-8')
    (ws / 'node_modules').mkdir()
    (ws / 'node_modules/pkg.js').write_text('module.exports = 1\n', encoding='utf-8')
    (ws / '.crewdeck-merge.json').write_text(
        '{"extra_skip_dirs": ["generated"], "include_dirs": ["node_modules"]}',
        encoding='utf-8')
    sandbox_root = tmp_path / 'sandboxes'

    ctx = wi.create_isolated_sandbox(ws, 'policy-dirs', sandbox_root=sandbox_root)
    assert ctx.policy['extra_skip_dirs'] == ['generated']
    assert ctx.policy['include_dirs'] == ['node_modules']
    # extra_skip_dirs 追加软链共享，不进入源码基线。
    assert (ctx.work_dir / 'generated').is_symlink()
    assert 'generated/output.txt' not in ctx.base_manifest
    # include_dirs 覆盖默认重型目录跳过逻辑，node_modules 被强制拷贝并纳入三方融合。
    copied_modules = ctx.work_dir / 'node_modules'
    assert copied_modules.is_dir() and not copied_modules.is_symlink()
    assert (copied_modules / 'pkg.js').is_file()
    assert 'node_modules/pkg.js' in ctx.base_manifest
    wi.cleanup_sandbox(ctx)


def test_detect_high_risk_conflicts_with_custom_patterns():
    """自定义高风险模式支持通配符、前缀、子串，非法模式安全忽略。"""
    high, reasons = wm.detect_high_risk_conflicts(['src/a.py'])
    assert high is False and reasons == []

    high, reasons = wm.detect_high_risk_conflicts(
        ['billing/invoice.py'], extra_patterns=['billing/*'])
    assert high is True and any('billing/*' in reason for reason in reasons)

    high, reasons = wm.detect_high_risk_conflicts(
        ['db/migrations/001.sql'], extra_patterns=['*.sql'])
    assert high is True and any('*.sql' in reason for reason in reasons)

    high, reasons = wm.detect_high_risk_conflicts(
        ['config/prod/settings.yaml'], extra_patterns=['config/'])
    assert high is True and any('config/' in reason for reason in reasons)

    high, reasons = wm.detect_high_risk_conflicts(
        ['src/payment_ledger.py'], extra_patterns=['payment'])
    assert high is True and any('payment' in reason for reason in reasons)

    # 删除路径同样参与自定义模式判定。
    high, reasons = wm.detect_high_risk_conflicts(
        [], deleted_paths=['billing/tax.py'], extra_patterns=['billing/*'])
    assert high is True

    # 非法/空模式不抛异常且不误命中。
    high, reasons = wm.detect_high_risk_conflicts(
        ['src/a.py'], extra_patterns=[None, 123, '', '   ', '[', 'normal/path'])
    assert high is False and reasons == []
