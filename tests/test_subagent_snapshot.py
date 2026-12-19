import hashlib
import json
import multiprocessing
import os
import subprocess
import tempfile
import time
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace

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
    subprocess.run(['git', '-C', ws, *args], check=True, capture_output=True)


def test_paths(ws):
    assert ss.normalize_allowed_paths(str(ws), ['./lib/', 'lib', '', str(ws / 'safe/a'), 'b\\c']) == ['lib', 'safe/a', 'b/c']
    assert ss.normalize_allowed_paths(str(ws), ' , ./a, a, ./b/') == ['a', 'b']
    assert ss.is_path_allowed('lib', ['lib']) and ss.is_path_allowed('lib/a', ['lib'])
    assert not ss.is_path_allowed('library/a', ['lib'])
    assert ss.is_path_allowed('library/a', [])
    (ws / 'link').symlink_to(ws.parent, target_is_directory=True)
    (ws / 'meta').symlink_to(ws / '.git')
    for unsafe in ('a/../a', '../x', str(ws.parent), '.git', './.git/config', 'link/x', 'link/workspace', 'meta/config', 'C:\\tmp\\file'):
        with pytest.raises(ValueError):
            ss.normalize_allowed_paths(str(ws), unsafe)


def test_storage(ws, tmp_path, monkeypatch):
    db = SimpleNamespace(db_path=tmp_path / 'fake.db')
    assert ss.default_storage_root('subagent_snaps', db) == tmp_path / 'subagent_snaps'
    monkeypatch.setenv('PYTEST_CURRENT_TEST', '')
    assert ss.default_storage_root('subagent_locks') == Path(tempfile.gettempdir()) / 'tailai_subagent_locks'
    monkeypatch.delenv('PYTEST_CURRENT_TEST')
    assert ss.default_storage_root('subagent_locks') == ss.DATA_DIR / 'subagent_locks'
    with pytest.raises(ValueError):
        ss.capture_run_baseline(str(ws), 'run', snap_root=ws / 'snaps')
    with pytest.raises(ValueError):
        with ss.acquire_workspace_write_lock(str(ws), lock_root=ws):
            pass
    with pytest.raises(ValueError):
        ss.capture_run_baseline(str(ws), '../escape', snap_root=tmp_path)
    assert not list(ws.iterdir())


def test_lock_holder_labels_and_structured_wait_payload(ws, tmp_path):
    long_title = '这是一个超过二十四个字符的子代理宿主对话标题'
    assert ss.format_lock_holder_label(dict(holder_label='已解析标签', run_id='sa_x')) == '已解析标签'
    assert ss.format_lock_holder_label(dict(holder_kind='main_turn', thread_title=long_title)) == f'会话「{long_title[:24]}」'
    assert ss.format_lock_holder_label(dict(holder_kind='subagent', thread_title=long_title, subagent_index=3)) == f'「{long_title[:24]}」子代理3'
    assert ss.format_lock_holder_label(dict(holder_kind='subagent', title='对话')) == '「对话」子代理'
    assert ss.format_lock_holder_label(dict(holder_kind='subagent', subagent_index=2)) == '子代理2'
    assert ss.format_lock_holder_label(dict(run_id='sa_fallback')) == 'sa_fallback'
    assert ss.format_lock_holder_label(dict(pid=42)) == 'PID 42'
    assert ss.format_lock_holder_label({}) == '未知任务'

    conflicts = [dict(run_id='sa_holder', holder_kind='subagent', thread_id='thread-1',
                      thread_title='对话标题', subagent_index=3, overlap_paths=['src/a', 'src/b'])]
    assert ss.build_lock_wait_payload(conflicts) == {
        'holders': [dict(run_id='sa_holder', holder_kind='subagent', thread_id='thread-1',
                         thread_title='对话标题', subagent_index=3, label='「对话标题」子代理3',
                         overlap_paths=['src/a', 'src/b'])],
        'summary': '「对话标题」子代理3',
    }
    assert ss.format_lock_conflict_summary(conflicts) == ('「对话标题」子代理3', 'src/a、src/b')


def test_acquire_persists_display_metadata_and_reads_legacy_lock(ws, tmp_path):
    storage = tmp_path / 'locks'
    with ss.acquire_workspace_write_lock(
            str(ws), 'sa_holder', storage, allowed_paths=['src'], thread_id='thread-1',
            title='兼容旧标题', thread_title='对话标题', subagent_index=3):
        lock_dir = ss._lock_dir(str(ws), storage)
        active, = [path for path in lock_dir.glob('*.lock') if path.name != '.coord.lock']
        meta = json.loads(active.read_text(encoding='utf-8'))
        assert meta['title'] == '兼容旧标题'
        assert meta['thread_title'] == '对话标题' and meta['subagent_index'] == 3
        conflict, = ss.inspect_workspace_lock_conflicts(str(ws), storage, target_paths=['src/a'])
        assert conflict['thread_title'] == '对话标题' and conflict['subagent_index'] == 3
        assert ss.format_lock_holder_label(conflict) == '「对话标题」子代理3'

        # 模拟前序版本写出的旧锁文件：没有 thread_title/subagent_index/holder_label。
        for key in ('thread_title', 'subagent_index', 'holder_label'):
            meta.pop(key, None)
        active.write_text(json.dumps(meta, ensure_ascii=False), encoding='utf-8')
        legacy, = ss.inspect_workspace_lock_conflicts(str(ws), storage, target_paths=['src/a'])
        assert legacy['thread_title'] == '' and legacy['subagent_index'] is None
        assert ss.format_lock_holder_label(legacy) == '「兼容旧标题」子代理'


def test_service_root_storage_and_runtime_dirs(ws, tmp_path, monkeypatch):
    monkeypatch.setattr(ss, 'DATA_DIR', ws / 'data')
    monkeypatch.setattr(tempfile, 'tempdir', str(tmp_path))
    monkeypatch.delenv('PYTEST_CURRENT_TEST')
    git(ws, 'init')
    for rel in ('data', 'home', 'logs', 'workspaces', 'src/data'):
        (ws / rel).mkdir(parents=True)
        (ws / rel / 'file').touch()
    (ws / 'alias').symlink_to(ws / 'data/file')
    db = SimpleNamespace(db_path=ws / 'data/test.db')
    for kind in ('subagent_snaps', 'subagent_locks'):
        assert ss.default_storage_root(kind, db, ws) == tmp_path / f'tailai_{kind}'
    with ss.acquire_workspace_write_lock(str(ws)):
        assert ss.is_workspace_write_locked(str(ws), tmp_path / 'tailai_subagent_locks')
        base = ss.capture_run_baseline(str(ws), 'example', allowed_paths=['home', 'data/file'])
    assert Path(base['snap_dir']) == tmp_path / 'tailai_subagent_snaps/example'
    assert set(base['files']) == {'src/data/file'}
    # workspaces 作为独立工作区时，不应被服务根目录的运行时目录规则误排除。
    monkeypatch.setattr(ss, 'DATA_DIR', ws / 'src/data')
    child_base = ss.capture_run_baseline(str(ws / 'workspaces'), 'child', snap_root=ws.parent / 'child-snapshots')
    assert set(child_base['files']) == {'file'}


def test_concurrent_live_locks_and_self_touched_guard(ws, tmp_path):
    storage = tmp_path / 'locks'
    (ws / 'allowed').mkdir()
    (ws / 'allowed/file').write_text('before')
    base = capture(ws, allowed_paths=['allowed'])
    assert base['captured_at'] > 0
    with ss.acquire_workspace_write_lock(str(ws), 'current', storage, allowed_paths=['allowed']):
        with ss.acquire_workspace_write_lock(str(ws), 'peer', storage, allowed_paths=['peer', 'peer-dir']):
            assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='current') == ['peer', 'peer-dir']
            assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='current',
                                                       ignore_run_ids={'peer'}) == []
            assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='peer') == ['allowed']
            (ws / 'allowed/file').write_text('after')
            (ws / 'peer').write_text('peer changed')
            (ws / 'peer-dir').mkdir()
            (ws / 'peer-dir/file').write_text('peer changed')
            (ws / 'true-outside').write_text('true outside')
            result = ss.collect_run_changes(str(ws), base, allowed_paths=['allowed'],
                                            concurrent_allowed_paths=['peer', 'peer-dir'])
            assert result['changed_files'] == ['allowed/file', 'true-outside']
            assert result['out_of_scope_files'] == ['true-outside']
            assert result['concurrent_external_files'] == ['peer', 'peer-dir/file']
            assert '已排除 2 项同期并发任务文件' in result['summary']
            assert [item['path'] for item in result['file_changes']] == result['changed_files']
    # 本任务写工具实际触达的路径（含整目录），不得因同期并发锁而漏报为外部文件。
    guarded = ss.collect_run_changes(str(ws), base, allowed_paths=['allowed'],
                                     concurrent_allowed_paths=['peer', 'peer-dir'],
                                     self_touched_paths={'./peer', str(ws / 'peer-dir')})
    assert guarded['changed_files'] == ['allowed/file', 'peer', 'peer-dir/file', 'true-outside']
    assert guarded['out_of_scope_files'] == ['peer', 'peer-dir/file', 'true-outside']
    assert 'concurrent_external_files' not in guarded


def test_concurrent_released_lock_ledger_and_legacy_out_of_scope(ws, tmp_path):
    storage = tmp_path / 'locks'
    (ws / 'allowed').mkdir()
    base = capture(ws, allowed_paths=['allowed'])
    with ss.acquire_workspace_write_lock(str(ws), 'released-peer', storage, allowed_paths=['./peer', 'peer']):
        pass
    assert not ss.is_workspace_write_locked(str(ws), storage)
    lock_dir = ss._lock_dir(str(ws), storage)
    records = json.loads((lock_dir / '.recent_locks.json').read_text(encoding='utf-8'))
    assert len(records) == 1
    record = records[0]
    assert record['run_id'] == 'released-peer' and record['allowed_paths'] == ['peer']
    assert record['workspace_dir'] == str(ws.resolve())
    assert record['started_ts'] <= record['ended_ts']
    assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='released-peer') == []
    assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='current',
                                               ignore_run_ids={'released-peer'}) == []
    assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='current',
                                               since_ts=record['ended_ts'] + 1) == []
    assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='current',
                                               until_ts=record['started_ts'] - 1) == []
    (ws / 'peer').write_text('released peer changed')
    assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='current', since_ts=base['captured_at']) == ['peer']
    result = ss.collect_run_changes(str(ws), base, allowed_paths=['allowed'], concurrent_allowed_paths=['peer'])
    assert result['changed_files'] == [] and result['out_of_scope_files'] == []
    assert result['concurrent_external_files'] == ['peer']
    # 无并发锁时保持旧行为，白名单外文件仍如实报告为越界。
    legacy = ss.collect_run_changes(str(ws), base, allowed_paths=['allowed'])
    assert legacy['changed_files'] == legacy['out_of_scope_files'] == ['peer']
    assert 'concurrent_external_files' not in legacy


@pytest.mark.parametrize('released', [False, True])
@pytest.mark.parametrize('child_paths, expected', [(['src'], ['nested/src']), ([], ['nested'])])
def test_nested_child_workspace_locks_are_translated(ws, tmp_path, released, child_paths, expected):
    storage = tmp_path / 'locks'
    child = ws / 'nested'
    child.mkdir()
    if released:
        with ss.acquire_workspace_write_lock(str(child), 'child-peer', storage, allowed_paths=child_paths):
            pass
    context = nullcontext() if released else ss.acquire_workspace_write_lock(
        str(child), 'child-peer', storage, allowed_paths=child_paths)
    with context:
        assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='parent-current') == expected
        assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='child-peer') == []
        assert ss.collect_concurrent_locked_paths(str(ws), storage, run_id='parent-current',
                                                   ignore_run_ids={'child-peer'}) == []
        if not released:
            lock_dir = ss._lock_dir(str(child), storage)
            active, = lock_dir.glob('[!.]*.lock')
            assert json.loads(active.read_text(encoding='utf-8'))['workspace_dir'] == str(child.resolve())
    lock_dir = ss._lock_dir(str(child), storage)
    records = json.loads((lock_dir / '.recent_locks.json').read_text(encoding='utf-8'))
    assert records[-1]['workspace_dir'] == str(child.resolve())
    assert records[-1]['allowed_paths'] == child_paths


@pytest.mark.parametrize('released', [False, True])
def test_nested_parent_workspace_lock_paths_are_translated(ws, tmp_path, released):
    storage = tmp_path / 'locks'
    child = ws / 'nested'
    child.mkdir()
    parent_paths = ['nested/src', 'outside']
    if released:
        with ss.acquire_workspace_write_lock(str(ws), 'parent-peer', storage, allowed_paths=parent_paths):
            pass
    context = nullcontext() if released else ss.acquire_workspace_write_lock(
        str(ws), 'parent-peer', storage, allowed_paths=parent_paths)
    with context:
        assert ss.collect_concurrent_locked_paths(str(child), storage, run_id='child-current') == ['src']
        assert ss.collect_concurrent_locked_paths(str(child), storage, run_id='parent-peer') == []


@pytest.mark.parametrize('released', [False, True])
def test_nested_parent_whole_workspace_lock_is_not_translated(ws, tmp_path, released):
    storage = tmp_path / 'locks'
    child = ws / 'nested'
    child.mkdir()
    if released:
        with ss.acquire_workspace_write_lock(str(ws), 'parent-whole', storage):
            pass
    context = nullcontext() if released else ss.acquire_workspace_write_lock(str(ws), 'parent-whole', storage)
    with context:
        assert ss.collect_concurrent_locked_paths(str(child), storage, run_id='child-current') == []


def test_same_workspace_recent_whole_lock_does_not_hide_scope_violation(ws, tmp_path):
    storage = tmp_path / 'locks'
    (ws / 'allowed').mkdir()
    base = capture(ws, allowed_paths=['allowed'])
    with ss.acquire_workspace_write_lock(str(ws), 'whole-peer', storage):
        pass
    lock_dir = ss._lock_dir(str(ws), storage)
    record, = json.loads((lock_dir / '.recent_locks.json').read_text(encoding='utf-8'))
    assert record['workspace_dir'] == str(ws.resolve()) and record['allowed_paths'] == []
    (ws / 'true-outside').write_text('真实越界修改', encoding='utf-8')
    concurrent = ss.collect_concurrent_locked_paths(str(ws), storage, run_id='current',
                                                     since_ts=base['captured_at'])
    assert concurrent == []
    result = ss.collect_run_changes(str(ws), base, allowed_paths=['allowed'],
                                    concurrent_allowed_paths=concurrent)
    assert result['changed_files'] == result['out_of_scope_files'] == ['true-outside']
    assert result['runtime_noise_files'] == []


def test_recent_lock_ledger_ttl_limit_and_safe_io(ws, tmp_path, monkeypatch):
    storage = tmp_path / 'locks'
    with ss.acquire_workspace_write_lock(str(ws), 'initial', storage, allowed_paths=['initial']):
        pass
    lock_dir = ss._lock_dir(str(ws), storage)
    ledger = lock_dir / '.recent_locks.json'
    now = time.time()
    records = [dict(run_id=f'old-{index}', started_ts=now - 3 * 3600, ended_ts=now - 3 * 3600,
                    allowed_paths=[f'old-{index}']) for index in range(5)]
    records += [dict(run_id=f'recent-{index}', started_ts=now - 100, ended_ts=now - index,
                     allowed_paths=[f'recent-{index}']) for index in range(205)]
    ledger.write_text(json.dumps(records), encoding='utf-8')
    with ss.acquire_workspace_write_lock(str(ws), 'latest', storage, allowed_paths=['latest']):
        pass
    saved = json.loads(ledger.read_text(encoding='utf-8'))
    assert len(saved) == 200 and saved[-1]['run_id'] == 'latest'
    assert all(item['ended_ts'] >= saved[-1]['ended_ts'] - 2 * 3600 for item in saved)
    assert not list(lock_dir.glob('*.tmp'))
    # 账本写入失败不得让锁无法释放。
    def fail_replace(*args):
        raise OSError('模拟账本写入失败')
    monkeypatch.setattr(ss.os, 'replace', fail_replace)
    with ss.acquire_workspace_write_lock(str(ws), 'io-failure', storage, allowed_paths=['io-failure']):
        pass
    assert not ss.is_workspace_write_locked(str(ws), storage)
    assert not list(lock_dir.glob('*.tmp'))


def _check_lock(ws, lock_root, pipe):
    busy = ss.is_workspace_write_locked(ws, lock_root)
    try:
        with ss.acquire_workspace_write_lock(ws, 'child', lock_root):
            pass
    except ValueError as exc:
        pipe.send((busy, str(exc)))
    else:
        pipe.send((busy, ''))


def test_interprocess_lock(ws, tmp_path):
    storage = tmp_path / 'locks'
    assert not ss.is_workspace_write_locked(str(ws), storage)
    alias = tmp_path / 'alias'
    alias.symlink_to(ws)
    with pytest.raises(RuntimeError):
        with ss.acquire_workspace_write_lock(str(ws), 'round1', storage):
            ctx = multiprocessing.get_context('spawn')
            reader, writer = ctx.Pipe(False)
            worker = ctx.Process(target=_check_lock, args=(str(alias), storage, writer))
            worker.start()
            worker.join(10)
            assert worker.exitcode == 0
            assert reader.recv() == (True, '当前工作区已有写模式子代理正在执行，请等待完成或改用只读模式')
            name = hashlib.sha256(os.fsencode(ws)).hexdigest() + '.locks'
            active, = (storage / name).glob('[!.]*.lock')
            meta = json.loads(active.read_text())
            assert meta['allowed_paths'] == []
            assert meta['run_id'] == 'round1' and meta['pid'] == os.getpid() and meta['ts'] > 0
            raise RuntimeError
    assert not ss.is_workspace_write_locked(str(alias), storage)
    with ss.acquire_workspace_write_lock(str(ws), lock_root=storage):
        assert ss.is_workspace_write_locked(str(ws), storage)


def _hold_scoped_lock(ws, storage, scope, ready, release):
    with ss.acquire_workspace_write_lock(ws, scope, storage, allowed_paths=[scope]):
        ready.set()
        assert release.wait(30)


def test_disjoint_interprocess_locks(ws, tmp_path):
    storage = tmp_path / 'locks'
    ctx = multiprocessing.get_context('spawn')
    release = ctx.Event()
    workers = []
    try:
        for scope in ('dir_a', 'dir_b'):
            ready = ctx.Event()
            worker = ctx.Process(target=_hold_scoped_lock, args=(str(ws), storage, scope, ready, release))
            worker.start()
            workers.append(worker)
            assert ready.wait(10)
        for targets in (['dir_a/sub'], 'dir_b', None):
            assert ss.is_workspace_write_locked(str(ws), storage, target_paths=targets)
            with pytest.raises(ValueError, match='已有写模式子代理'):
                with ss.acquire_workspace_write_lock(str(ws), lock_root=storage, allowed_paths=targets):
                    pytest.fail('重叠的写锁不应获取成功')
        assert not ss.is_workspace_write_locked(str(ws), storage, target_paths='dir_ab')
    finally:
        release.set()
        for worker in workers:
            worker.join(10)
    assert all(worker.exitcode == 0 for worker in workers)
    assert not ss.is_workspace_write_locked(str(ws), storage)


def test_git_net_changes(ws):
    git(ws, 'init')
    for name in ('prior', 'changed'):
        (ws / name).write_text('committed\n')
    git(ws, 'add', '.')
    git(ws, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'first')
    for name in ('prior', 'changed'):
        (ws / name).write_text('before run\n')
    base = capture(ws)
    assert base['is_git'] and base['head']
    (ws / 'changed').write_text('after run\n')
    git(ws, 'add', 'changed')
    git(ws, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-m', 'second')
    result = ss.collect_run_changes(str(ws), base)
    assert result['changed_files'] == ['changed']
    assert result['head_changed'] and 'HEAD' in result['summary']
    diff = result['diff_excerpt']
    assert '--- a/changed' in diff and '+++ b/changed' in diff
    assert '-before run\n+after run' in diff and 'committed' not in diff


@pytest.mark.parametrize('secret', ['sk-' + 'A' * 20, 'AIza' + 'b' * 35, 'ghp_' + 'c' * 36, 'REDACTED KEY'])
def test_non_git_diff_and_warnings(ws, secret):
    (ws / 'allowed').mkdir()
    (ws / 'allowed/key').write_text(secret + '\n')
    base = capture(ws, allowed_paths=['allowed'])
    (ws / 'allowed/key').write_text('removed key\n')
    (ws / 'other').write_text(secret + '\n')
    result = ss.collect_run_changes(str(ws), base, allowed_paths=['allowed'])
    assert result['changed_files'] == ['allowed/key', 'other']
    assert result['out_of_scope_files'] == result['secret_warning_files'] == ['other']
    assert result['diff_excerpt'] == '' and '警告' in result['summary']
    ok, bad = result['file_changes']
    assert ok['added_lines'] == ok['removed_lines'] == 1 and not ok['warnings']
    assert bad['added_lines'] == 1 and bad['removed_lines'] == 0
    assert bad['warnings'] == ['超出允许修改路径', '疑似硬编码密钥或私钥']
    assert '+' + secret in bad['diff_text']
    assert '-'+secret not in ss.inspect_run_change([ok, bad], './other')
    assert ss.inspect_run_change([ok, bad], max_chars=17) == ok['diff_text'][:17]
    assert '未找到' in ss.inspect_run_change([ok, bad], 'missing')


def test_runtime_db_noise_suffixes():
    for suffix in ss._RUNTIME_DB_SUFFIXES:
        assert ss._is_runtime_db_noise('state/app' + suffix)
        assert ss._is_runtime_db_noise('state/app' + suffix.upper())
        assert not ss._is_runtime_db_noise('state/app' + suffix + '.txt')


def test_runtime_db_bypass_writes_are_reported_as_noise(ws):
    (ws / 'allowed').mkdir()
    base = capture(ws, allowed_paths=['allowed'])
    noise = ['app.db', 'app.db-wal', 'app.db-shm', 'app.db-journal', 'app.sqlite', 'app.sqlite3',
             'app.sqlite-wal', 'app.sqlite-shm', 'app.sqlite3-wal', 'app.sqlite3-shm', 'STATE.DB']
    for name in noise:
        (ws / name).write_bytes(b'runtime state\n')
    (ws / 'true-outside.txt').write_text('真实越界修改', encoding='utf-8')
    result = ss.collect_run_changes(str(ws), base, allowed_paths=['allowed'])
    assert result['runtime_noise_files'] == sorted(noise)
    assert result['changed_files'] == ['true-outside.txt']
    assert result['out_of_scope_files'] == ['true-outside.txt']
    assert [item['path'] for item in result['file_changes']] == ['true-outside.txt']
    assert '警告：超出允许修改路径' in result['summary']


def test_runtime_db_changes_remain_visible_when_allowed_or_self_touched(ws):
    (ws / 'allowed').mkdir()
    (ws / 'runtime').mkdir()
    base = capture(ws, allowed_paths=['allowed'])
    allowed_db = 'allowed/app.db'
    touched_file = 'side.db'
    touched_directory_file = 'runtime/state.sqlite'
    for rel in (allowed_db, touched_file, touched_directory_file):
        (ws / rel).write_bytes(b'runtime state\n')
    result = ss.collect_run_changes(str(ws), base, allowed_paths=['allowed'],
                                    self_touched_paths={'./side.db', str(ws / 'runtime')})
    assert result['changed_files'] == sorted([allowed_db, touched_file, touched_directory_file])
    assert result['out_of_scope_files'] == sorted([touched_file, touched_directory_file])
    assert result['runtime_noise_files'] == []
    assert [item['path'] for item in result['file_changes']] == result['changed_files']
    assert [item['path'] for item in result['file_changes'] if item['out_of_scope']] == result['out_of_scope_files']
    unscoped = ss.collect_run_changes(str(ws), base)
    assert unscoped['changed_files'] == result['changed_files']
    assert unscoped['out_of_scope_files'] == unscoped['runtime_noise_files'] == []


def test_read_only(ws, monkeypatch):
    monkeypatch.setattr(ss, '_candidates', lambda *args: pytest.fail('不应扫描工作区'))
    base = capture(ws, read_only=True)
    assert base == dict(read_only=True, is_git=False, head='', snap_dir='', files={})
    assert not (ws.parent / 'snapshots').exists()
    for baseline in (base, {}):
        result = ss.collect_run_changes(str(ws), baseline)
        assert not any(result.values())


def test_safe_rollback(ws):
    (ws / 'edit').write_bytes(b'old\r\n')
    (ws / 'del.png').write_bytes(b'\x00\xff')
    base = capture(ws)
    (ws / 'del.png').unlink()
    (ws / 'edit').write_bytes(b'new')
    (ws / 'add').touch()
    added, deleted, modified = ss.collect_run_changes(str(ws), base)['file_changes']
    assert [item['change_type'] for item in (added, deleted, modified)] == ['added', 'deleted', 'modified']
    assert deleted['diff_text'] == '[二进制文件变更]' and deleted['after_sha256'] == ''
    for item in (added, deleted, modified):
        path = ws / item['path']
        previous = path.read_bytes() if path.exists() else None
        path.write_bytes(b'human')
        assert ss.revert_single_file(str(ws), item) == dict(ok=False, path=item['path'], error='文件在本轮结束后已被修改，已拒绝覆盖以保护新改动')
        assert path.read_bytes() == b'human'
        if previous is None:
            path.unlink()
        else:
            path.write_bytes(previous)
        res = ss.revert_single_file(str(ws), item)
        assert res['ok'] and res['action'] == ('restored' if item['pre_exists'] else 'deleted')
        assert ss.revert_single_file(str(ws), dict(item, reverted=True))['already_reverted']
    assert (ws / 'del.png').read_bytes() == b'\x00\xff' and (ws / 'edit').read_bytes() == b'old\r\n'
    assert not (ws / 'add').exists()


def test_limits_and_links(ws):
    outside = ws.parent / 'outside'
    outside.write_text('private')
    (ws / 'link').symlink_to(outside)
    (ws / 'big').write_bytes(b'x' * (1024 * 1024 + 1))
    base = capture(ws)
    assert set(base['files']) == {'big'} and not base['files']['big']['pre_snap_file']
    (ws / 'big').write_text('new')
    item, = ss.collect_run_changes(str(ws), base)['file_changes']
    assert not ss.revert_single_file(str(ws), item)['ok'] and (ws / 'big').read_text() == 'new'
    for path in ('link', '../outside', str(outside), '.git/config'):
        assert not ss.revert_single_file(str(ws), dict(item, path=path, reverted=True))['ok']
    assert outside.read_text() == 'private'
    for i in range(32):
        (ws / f'f-{i:02d}').touch()
    result = ss.collect_run_changes(str(ws), base)
    assert result['changed_files'] == ['big'] + [f'f-{i:02d}' for i in range(29)]
    assert '33' in result['summary']


def test_depth_size_and_display_boundaries(ws):
    deep = ws / 'a/b/c/d/e/f'
    deep.mkdir(parents=True)
    (deep / 'outside_depth').touch()
    (deep / 'specified').touch()
    skipped = ws / 'node_modules'
    skipped.mkdir()
    (skipped / 'ignored').touch()
    (ws / 'font.WOFF2').write_bytes(b'x' * (1024 * 1024))
    rules = ['a/b/c/d/e/f/specified']
    base = capture(ws, allowed_paths=rules)
    assert sorted(base['files']) == rules + ['font.WOFF2']
    font = base['files']['font.WOFF2']
    assert font['is_binary'] and Path(font['pre_snap_file']).stat().st_size == font['size'] == 1024 * 1024
    (deep / 'specified').write_text('line\n' * 6000 + 'ghp_' + 'x' * 36 + '\n')
    result = ss.collect_run_changes(str(ws), base, allowed_paths=rules)
    item, = result['file_changes']
    assert item['added_lines'] == 6001 and len(item['diff_text']) == 24000
    assert item['secret_warning'] and not item['out_of_scope']


def test_saturated_scan_does_not_offer_to_delete_existing_file(ws, monkeypatch):
    monkeypatch.setattr(ss, '_LIMIT', 2)
    for name in ('a', 'b', 'c'):
        (ws / name).touch()
    base = capture(ws)
    (ws / 'a').unlink()
    result = ss.collect_run_changes(str(ws), base)
    assert result['changed_files'] == ['a'] and '上限' in result['summary']


def test_tmp_snapshot_uses_compact_ttl(tmp_path, monkeypatch):
    tmp_root = tmp_path / 'tmp'
    tmp_root.mkdir()
    monkeypatch.setattr(tempfile, 'tempdir', str(tmp_root))
    monkeypatch.setenv('HUB_SUBAGENT_SNAP_TTL_SEC', '1000')
    monkeypatch.setenv('HUB_TMP_SUBAGENT_SNAP_TTL_SEC', '100')
    snap_root = tmp_root / 'snapshots'
    expired = snap_root / 'expired'
    recent = snap_root / 'recent'
    persistent = tmp_path / 'persistent'
    persistent_expired = persistent / 'expired'
    for directory in (expired, recent, persistent_expired):
        directory.mkdir(parents=True)
    old_time = time.time() - 500
    os.utime(expired, (old_time, old_time))
    os.utime(persistent_expired, (old_time, old_time))
    assert ss.prune_expired_snapshots(snap_root, force=True) == 1
    assert not expired.exists() and recent.exists()
    assert ss.prune_expired_snapshots(persistent, force=True) == 0
    assert persistent_expired.exists()


def test_snapshot_ttl_env_overrides(tmp_path, monkeypatch):
    tmp_root = tmp_path / 'tmp'
    tmp_root.mkdir()
    monkeypatch.setattr(tempfile, 'tempdir', str(tmp_root))
    monkeypatch.setenv('HUB_SUBAGENT_SNAP_TTL_SEC', '100')
    monkeypatch.setenv('HUB_TMP_SUBAGENT_SNAP_TTL_SEC', '1000')
    snap_root = tmp_root / 'snapshots'
    tmp_expired = snap_root / 'expired'
    persistent = tmp_path / 'persistent'
    persistent_expired = persistent / 'expired'
    tmp_expired.mkdir(parents=True)
    persistent_expired.mkdir(parents=True)
    old_time = time.time() - 500
    os.utime(tmp_expired, (old_time, old_time))
    os.utime(persistent_expired, (old_time, old_time))
    assert ss.prune_expired_snapshots(snap_root, force=True) == 0
    assert tmp_expired.exists()
    assert ss.prune_expired_snapshots(persistent, force=True) == 1
    assert not persistent_expired.exists()


def test_collect_without_changes_removes_empty_snapshot_dir(ws):
    (ws / 'same').write_text('unchanged\n')
    base = capture(ws)
    snap_dir = Path(base['snap_dir'])
    assert snap_dir.is_dir() and any(snap_dir.iterdir())
    result = ss.collect_run_changes(str(ws), base)
    assert result['changed_files'] == []
    assert not snap_dir.exists()
    assert base['files']['same']['pre_snap_file'] == ''


def test_unreadable_file_permission_scope(ws, monkeypatch):
    # 白名单外的无读权限文件应跳过，命中白名单时则向上抛出。
    blocked = ws / 'blocked'
    blocked.write_text('private\n')
    fingerprint = ss._fingerprint

    def deny_blocked(path, *args, **kwargs):
        if Path(path) == blocked:
            raise PermissionError('denied')
        return fingerprint(path, *args, **kwargs)

    monkeypatch.setattr(ss, '_fingerprint', deny_blocked)
    base = ss.capture_run_baseline(str(ws), 'outside', allowed_paths=['allowed'],
                                   snap_root=ws.parent / 'snapshots-outside')
    assert 'blocked' not in base['files']
    assert ss.collect_run_changes(str(ws), base, allowed_paths=['allowed'])['changed_files'] == []
    with pytest.raises(PermissionError):
        ss.capture_run_baseline(str(ws), 'blocked', allowed_paths=['blocked'],
                                snap_root=ws.parent / 'snapshots-blocked')
    with pytest.raises(PermissionError):
        ss.collect_run_changes(str(ws), base, allowed_paths=['blocked'])
