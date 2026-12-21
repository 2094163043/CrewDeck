"""短锁三方融合与事务回滚引擎。

提供基于 git merge-file 的无 Git 依赖三方文本合并、乐观锁漂移校验、
合并前/Their 双快照备份、原子落盘回滚以及一键改选 ours/theirs 能力。
"""
from __future__ import annotations

import fnmatch
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import uuid
from pathlib import Path

from . import workspace_isolation as wi
from .subagent_snapshot import _BINARY, _relative, acquire_workspace_write_lock

# 记录模块导入时的 os.replace，确保回滚过程不受测试故障注入影响。
_REAL_REPLACE = os.replace


def _atomic_replace(src, dst):
    """常规原子替换入口，便于单测注入故障。"""
    os.replace(src, dst)


def _force_replace(src, dst):
    """回滚专用替换入口，始终使用真实 os.replace。"""
    _REAL_REPLACE(src, dst)


def _sha256_bytes(data: bytes | None) -> str | None:
    """计算字节内容摘要，None 表示文件不存在。"""
    if data is None:
        return None
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str | None:
    """计算常规文件摘要，不存在或非普通文件返回 None。"""
    try:
        if path.is_symlink() or not path.is_file():
            return None
        with path.open('rb') as stream:
            return hashlib.file_digest(stream, 'sha256').hexdigest()
    except OSError:
        return None


def _read_regular(path: Path) -> bytes | None:
    """读取常规文件字节，不存在或符号链接返回 None。"""
    try:
        if path.is_symlink() or not path.is_file():
            return None
        return path.read_bytes()
    except OSError:
        return None


def _is_binary_content(rel_path: str, data: bytes | None) -> bool:
    """判断内容是否为二进制文件。"""
    if Path(rel_path).suffix.lower() in _BINARY:
        return True
    if data is None:
        return False
    return b'\x00' in data[:8192]


def _normalize_rel(root: Path, value) -> str:
    """校验并规范化工作区相对路径。"""
    if not isinstance(value, str) or not value.strip():
        raise ValueError('文件路径不能为空')
    rel = _relative(root, value.strip().replace('\\', '/'), no_links=True)
    if rel == '.':
        raise ValueError('文件路径不能为空')
    return rel


def _file_mode(path: Path) -> int | None:
    """读取常规文件权限位。"""
    try:
        if path.is_symlink() or not path.is_file():
            return None
        return stat.S_IMODE(path.stat().st_mode)
    except OSError:
        return None


def _entry_bytes(entry: dict) -> bytes:
    """从文件条目中提取写入字节。"""
    for key in ('content_bytes', 'bytes'):
        if key in entry and entry[key] is not None:
            value = entry[key]
            return value if isinstance(value, bytes) else str(value).encode('utf-8')
    for key in ('content', 'text', 'conflict_text'):
        if key in entry and entry[key] is not None:
            value = entry[key]
            return value if isinstance(value, bytes) else str(value).encode('utf-8')
    return b''


def _entry_mode(entry: dict) -> int | None:
    """提取条目权限位。"""
    value = entry.get('mode')
    if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
        return stat.S_IMODE(value)
    return None


def _entry_is_delete(entry: dict) -> bool:
    """判断条目是否表示删除动作。"""
    if entry.get('deleted') or entry.get('delete'):
        return True
    action = entry.get('action') or entry.get('status') or entry.get('change_type')
    return str(action or '').lower() in ('delete', 'deleted', 'remove')


def plan_three_way_merge(workspace_dir, sandbox_ctx, sandbox_changes) -> dict:
    """对沙箱变更文件执行三方融合规划，产出无冲突与冲突条目。"""
    root = Path(workspace_dir).resolve()
    base_dir = Path(sandbox_ctx.base_dir)
    work_dir = Path(sandbox_ctx.work_dir)
    changes = sandbox_changes or {}
    paths = set(changes.get('added') or []) | set(changes.get('modified') or []) | set(
        changes.get('deleted') or [])
    clean_entries: list[dict] = []
    conflict_entries: list[dict] = []
    skipped: list[str] = []

    for raw_rel in sorted(paths):
        rel = _normalize_rel(root, raw_rel)
        base = _read_regular(base_dir / rel)
        ours = _read_regular(root / rel)
        theirs = _read_regular(work_dir / rel)
        base_sha = _sha256_bytes(base)
        ours_sha = _sha256_bytes(ours)
        theirs_sha = _sha256_bytes(theirs)
        common = dict(
            path=rel,
            base_sha256=base_sha,
            ours_sha256=ours_sha,
            theirs_sha256=theirs_sha,
            base_exists=base is not None,
            ours_exists=ours is not None,
            theirs_exists=theirs is not None,
            ours_content_bytes=ours,
            theirs_content_bytes=theirs,
            base_content_bytes=base,
        )
        # 双边结果一致，无需合并。
        if ours_sha == theirs_sha:
            skipped.append(rel)
            continue
        # 沙箱侧与基线一致，说明仅主工作区有改动，保留现状。
        if theirs_sha == base_sha:
            skipped.append(rel)
            continue
        # 主工作区与基线一致，直接无冲突采用沙箱侧。
        if ours_sha == base_sha:
            if theirs is None:
                clean_entries.append(dict(
                    common, action='delete', status='adopted_delete', conflict=False))
            else:
                binary = _is_binary_content(rel, theirs)
                mode = _file_mode(work_dir / rel) or _file_mode(base_dir / rel) or 0o644
                entry = dict(
                    common,
                    action='write',
                    status='adopted_theirs',
                    conflict=False,
                    mode=mode,
                    content_bytes=theirs,
                    content=(theirs if binary else theirs.decode('utf-8', 'replace')),
                )
                clean_entries.append(entry)
            continue
        # 基线存在且一方删除另一方修改，归为删改冲突。
        if base is not None and ((ours is None) != (theirs is None)):
            if _is_binary_content(rel, ours) or _is_binary_content(rel, theirs):
                marker = '<<<<<<< OURS\n[二进制文件删改冲突]\n=======\n[二进制文件删改冲突]\n>>>>>>> THEIRS\n'
            else:
                ours_text = ours.decode('utf-8', 'replace') if ours is not None else '[已删除]\n'
                theirs_text = theirs.decode('utf-8', 'replace') if theirs is not None else '[已删除]\n'
                ours_gap = '\n' if ours_text and not ours_text.endswith('\n') else ''
                theirs_gap = '\n' if theirs_text and not theirs_text.endswith('\n') else ''
                marker = (
                    f'<<<<<<< OURS\n{ours_text}{ours_gap}'
                    f'=======\n{theirs_text}{theirs_gap}'
                    f'>>>>>>> THEIRS\n'
                )
            conflict_entries.append(dict(
                common,
                action='write',
                status='conflict',
                conflict_kind='delete_modify',
                conflict_text=marker,
                content_bytes=marker.encode('utf-8'),
                content=marker,
                mode=_file_mode(root / rel) or _file_mode(work_dir / rel) or 0o644,
            ))
            continue
        # 双方均有改动：二进制直接冲突，文本调用系统 git merge-file。
        if _is_binary_content(rel, base) or _is_binary_content(rel, ours) or _is_binary_content(rel, theirs):
            marker = '[二进制文件双边修改冲突]\n'
            conflict_entries.append(dict(
                common,
                action='write',
                status='conflict',
                conflict_kind='binary',
                conflict_text=marker,
                content_bytes=ours if ours is not None else (theirs if theirs is not None else b''),
                content=marker,
                mode=_file_mode(root / rel) or _file_mode(work_dir / rel) or 0o644,
            ))
            continue
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            ours_tmp = tmp_dir / 'ours'
            base_tmp = tmp_dir / 'base'
            theirs_tmp = tmp_dir / 'theirs'
            ours_tmp.write_bytes(ours if ours is not None else b'')
            base_tmp.write_bytes(base if base is not None else b'')
            theirs_tmp.write_bytes(theirs if theirs is not None else b'')
            proc = subprocess.run(
                ['git', 'merge-file', '-p', str(ours_tmp), str(base_tmp), str(theirs_tmp)],
                capture_output=True,
            )
        if proc.returncode < 0:
            detail = proc.stderr.decode('utf-8', 'replace').strip()
            raise RuntimeError(f'git merge-file 执行失败：{detail}')
        mode = _file_mode(root / rel) or _file_mode(work_dir / rel) or 0o644
        if proc.returncode == 0:
            merged_bytes = proc.stdout
            clean_entries.append(dict(
                common,
                action='write',
                status='merged',
                conflict=False,
                mode=mode,
                content_bytes=merged_bytes,
                content=merged_bytes.decode('utf-8', 'replace'),
            ))
        else:
            conflict_text = proc.stdout.decode('utf-8', 'replace')
            conflict_entries.append(dict(
                common,
                action='write',
                status='conflict',
                conflict_kind='content',
                conflict_text=conflict_text,
                content_bytes=proc.stdout,
                content=conflict_text,
                mode=mode,
                merge_returncode=proc.returncode,
            ))

    return dict(
        workspace_dir=str(root),
        clean_entries=clean_entries,
        conflict_entries=conflict_entries,
        skipped=skipped,
        has_conflicts=bool(conflict_entries),
        clean_count=len(clean_entries),
        conflict_count=len(conflict_entries),
    )


def _write_stage_entry(stage_root: Path, entry: dict, *, conflict: bool = False) -> None:
    """把合并或冲突条目写入独立暂存沙箱。"""
    rel = _normalize_rel(stage_root, entry.get('path'))
    target = stage_root / rel
    if not conflict and _entry_is_delete(entry):
        if target.is_symlink() or target.is_file():
            target.unlink(missing_ok=True)
        return
    data = _entry_bytes(entry)
    mode = _entry_mode(entry) or 0o644
    _write_bytes_atomic(target, data, mode)


def stage_merge_sandbox(workspace_dir, sandbox_ctx, clean_entries, conflict_entries, *,
                        stage_dir=None) -> Path:
    """构建独立临时合并沙箱，绝不改动主工作区。"""
    root = Path(workspace_dir).resolve()
    if stage_dir is None:
        stage = Path(sandbox_ctx.sandbox_dir) / 'merge_stage'
    else:
        stage = Path(stage_dir)
    stage_resolved = stage.resolve() if stage.exists() else stage.absolute()
    if stage_resolved == root or stage_resolved.is_relative_to(root):
        raise ValueError('合并沙箱不能位于主工作区中')
    if stage.is_symlink() or stage.exists():
        wi._remove_path(stage)
    wi.copy_workspace_source_tree(root, stage)
    for entry in clean_entries or []:
        _write_stage_entry(stage, entry, conflict=False)
    for entry in conflict_entries or []:
        _write_stage_entry(stage, entry, conflict=True)
    return stage


def _normalize_specs(specs, root: Path) -> list[dict]:
    """把多种文件描述形态规范化为带 path/action 的条目列表。"""
    if specs is None:
        return []
    if isinstance(specs, dict):
        if 'path' in specs:
            items = [specs]
        else:
            items = []
            for key, value in specs.items():
                if isinstance(value, dict):
                    item = dict(value)
                    item['path'] = key
                elif value is None:
                    item = {'path': key, 'action': 'delete'}
                else:
                    item = {'path': key, 'content': value}
                items.append(item)
    elif isinstance(specs, (list, tuple)):
        items = list(specs)
    else:
        items = [specs]
    result = []
    for item in items:
        if isinstance(item, dict):
            entry = dict(item)
            path = entry.get('path')
        elif isinstance(item, (list, tuple)) and len(item) == 2:
            entry = {'path': item[0], 'content': item[1]}
            path = entry.get('path')
        elif isinstance(item, str):
            entry = {'path': item}
            path = item
        else:
            continue
        if not isinstance(path, str) or not path.strip():
            continue
        rel = _normalize_rel(root, path)
        entry['path'] = rel
        entry['action'] = 'delete' if _entry_is_delete(entry) else 'write'
        result.append(entry)
    return result


def _write_bytes_atomic(path: Path, data: bytes, mode: int = 0o644, *,
                        force_replace: bool = False) -> None:
    """使用临时文件 + os.replace 原子写入目标路径。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f'.merge-tmp-{uuid.uuid4().hex}'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, stat.S_IMODE(mode))
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
            os.fchmod(stream.fileno(), stat.S_IMODE(mode))
        replacer = _force_replace if force_replace else _atomic_replace
        replacer(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _delete_target(path: Path, *, missing_ok: bool = True) -> None:
    """安全删除目标文件，目录拒绝删除。"""
    if path.is_symlink() or path.is_file():
        path.unlink(missing_ok=missing_ok)
        return
    if path.exists():
        raise IsADirectoryError(f'目标路径是目录，拒绝删除：{path}')


def _restore_from_backup(backup: Path, target: Path, mode: int | None, *,
                         force_replace: bool = False) -> None:
    """从快照备份原子恢复文件。"""
    if not backup.is_file() or backup.is_symlink():
        raise FileNotFoundError(f'快照文件缺失：{backup}')
    data = backup.read_bytes()
    _write_bytes_atomic(target, data, mode or stat.S_IMODE(backup.stat().st_mode),
                        force_replace=force_replace)


def _current_sha(root: Path, rel: str) -> str | None:
    """读取主工作区指定路径的实时摘要。"""
    return _sha256_file(root / rel)


def _backup_theirs_entry(theirs_dir: Path, rel: str, entry: dict | None, pre_info: dict,
                         pre_dir: Path) -> dict:
    """备份 Theirs 原始产物，返回其清单信息。"""
    if entry is not None:
        if entry.get('action') == 'delete':
            return dict(exists=False, sha256=None, mode=None, size=None)
        data = _entry_bytes(entry)
        mode = _entry_mode(entry)
        if mode is None and pre_info.get('pre_exists'):
            mode = pre_info.get('mode')
        mode = mode or 0o644
        target = theirs_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        os.chmod(target, stat.S_IMODE(mode))
        return dict(exists=True, sha256=_sha256_bytes(data), mode=stat.S_IMODE(mode), size=len(data))
    # 未显式提供 Theirs 时沿用主工作区合并前状态，避免一键切换意外丢失文件。
    if pre_info.get('pre_exists'):
        backup = pre_dir / rel
        target = theirs_dir / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(backup, target)
        os.chmod(target, pre_info.get('mode') or stat.S_IMODE(backup.stat().st_mode))
        return dict(
            exists=True,
            sha256=pre_info.get('sha256'),
            mode=pre_info.get('mode'),
            size=pre_info.get('size'),
        )
    return dict(exists=False, sha256=None, mode=None, size=None)


def apply_merge_atomically(workspace_dir, merge_id, final_files, *, expected_ours_hashes,
                           snap_root, theirs_files=None, lock_root=None, run_id='',
                           thread_id='', holder_kind='merge') -> dict:
    """持短锁校验乐观并发后，备份并原子落盘合并结果。"""
    root = Path(workspace_dir).resolve()
    if not isinstance(merge_id, str) or not merge_id or Path(merge_id).name != merge_id or merge_id in ('.', '..'):
        raise ValueError('无效的合并编号')
    snap_base = Path(snap_root).resolve()
    if snap_base.is_relative_to(root):
        raise ValueError('合并快照必须存储在工作区之外')

    final_specs = _normalize_specs(final_files, root)
    theirs_specs = _normalize_specs(theirs_files, root)
    final_map = {item['path']: item for item in final_specs}
    theirs_map = {item['path']: item for item in theirs_specs}

    expected_norm: dict[str, str | None] = {}
    for key, value in (expected_ours_hashes or {}).items():
        rel = _normalize_rel(root, key)
        expected_norm[rel] = value
    affected = sorted(set(final_map) | set(theirs_map) | set(expected_norm))
    allowed_paths = affected

    with acquire_workspace_write_lock(
            str(root), run_id or merge_id, lock_root, allowed_paths=allowed_paths,
            thread_id=thread_id, holder_kind=holder_kind):
        # 乐观并发校验：任何受影响文件漂移都立即拒绝，绝不强行覆盖。
        drifted = []
        for rel in sorted(set(expected_norm) | set(final_map)):
            if rel not in expected_norm:
                continue
            current = _current_sha(root, rel)
            if current != expected_norm[rel]:
                drifted.append(rel)
        if drifted:
            return dict(
                ok=False,
                stale=True,
                drifted_paths=drifted,
                merge_id=merge_id,
                message='主工作区文件已发生漂移，已拒绝合并写入',
            )

        merge_dir = snap_base / 'merges' / merge_id
        if merge_dir.is_symlink():
            merge_dir.unlink()
        elif merge_dir.exists():
            shutil.rmtree(merge_dir, ignore_errors=True)
        pre_dir = merge_dir / 'pre_merge'
        theirs_dir = merge_dir / 'theirs'
        pre_dir.mkdir(parents=True, exist_ok=True)
        theirs_dir.mkdir(parents=True, exist_ok=True)

        # 事务备份：完整保存受影响文件合并前原状。
        pre_manifest: dict[str, dict] = {}
        for rel in affected:
            target = root / rel
            if target.is_symlink() or not target.is_file():
                pre_manifest[rel] = dict(
                    pre_exists=False, mode=None, sha256=None, size=None)
                continue
            info = target.stat()
            mode = stat.S_IMODE(info.st_mode)
            digest = _sha256_file(target)
            backup = pre_dir / rel
            backup.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, backup)
            os.chmod(backup, mode)
            pre_manifest[rel] = dict(
                pre_exists=True, mode=mode, sha256=digest, size=info.st_size)

        # 备份 Theirs 原始产物，供后续一键改选。
        theirs_manifest: dict[str, dict] = {}
        theirs_provided = theirs_files is not None
        for rel in affected:
            if rel in theirs_map:
                spec = theirs_map[rel]
            elif not theirs_provided and rel in final_map:
                spec = final_map[rel]
            elif rel in final_map and any(
                    key in final_map[rel] for key in
                    ('theirs_content_bytes', 'theirs_content', 'theirs_text', 'theirs_deleted')):
                fe = final_map[rel]
                if fe.get('theirs_deleted'):
                    spec = {'path': rel, 'action': 'delete'}
                elif 'theirs_content_bytes' in fe:
                    value = fe.get('theirs_content_bytes')
                    spec = ({'path': rel, 'action': 'delete'} if value is None
                            else {'path': rel, 'action': 'write', 'content_bytes': value})
                elif 'theirs_content' in fe:
                    spec = {'path': rel, 'action': 'write', 'content': fe.get('theirs_content')}
                else:
                    spec = {'path': rel, 'action': 'write', 'content': fe.get('theirs_text')}
            else:
                spec = None
            theirs_manifest[rel] = _backup_theirs_entry(
                theirs_dir, rel, spec, pre_manifest[rel], pre_dir)

        (merge_dir / 'pre_manifest.json').write_text(
            json.dumps(pre_manifest, ensure_ascii=False), encoding='utf-8')
        (merge_dir / 'theirs_manifest.json').write_text(
            json.dumps(theirs_manifest, ensure_ascii=False), encoding='utf-8')

        merged_map: dict[str, dict] = {}
        merged_order: list[str] = []
        try:
            # 原子落盘：逐文件临时文件 + os.replace，失败则按 pre_merge 全量回滚。
            for spec in final_specs:
                rel = spec['path']
                target = root / rel
                pre_info = pre_manifest.get(rel) or dict(
                    pre_exists=False, mode=None, sha256=None, size=None)
                if spec.get('action') == 'delete':
                    _delete_target(target)
                    status = 'deleted'
                    after_sha = None
                    mode = None
                else:
                    data = _entry_bytes(spec)
                    mode = _entry_mode(spec)
                    if mode is None:
                        mode = pre_info.get('mode') if pre_info.get('pre_exists') else 0o644
                    _write_bytes_atomic(target, data, mode or 0o644)
                    after_sha = _sha256_bytes(data)
                    status = 'modified' if pre_info.get('pre_exists') else 'added'
                theirs_info = theirs_manifest.get(rel) or {}
                merged_map[rel] = dict(
                    path=rel,
                    status=status,
                    pre_exists=bool(pre_info.get('pre_exists')),
                    pre_mode=pre_info.get('mode'),
                    pre_sha256=pre_info.get('sha256'),
                    after_sha256=after_sha,
                    mode=mode,
                    theirs_exists=bool(theirs_info.get('exists')),
                    theirs_sha256=theirs_info.get('sha256'),
                )
                if rel not in merged_order:
                    merged_order.append(rel)
        except BaseException as exc:
            rollback_errors = []
            for rel in affected:
                pre_info = pre_manifest.get(rel) or {}
                target = root / rel
                try:
                    if pre_info.get('pre_exists'):
                        _restore_from_backup(
                            pre_dir / rel, target, pre_info.get('mode'), force_replace=True)
                    else:
                        if target.is_symlink() or target.is_file():
                            target.unlink(missing_ok=True)
                except Exception as rollback_exc:
                    # 捕获回滚异常并继续恢复其余文件，最后统一报告。
                    rollback_errors.append(f'{rel}: {rollback_exc}')
            return dict(
                ok=False,
                stale=False,
                merge_id=merge_id,
                error=str(exc),
                rolled_back=not rollback_errors,
                rollback_errors=rollback_errors,
            )

        merged_files = [merged_map[rel] for rel in merged_order]
        post_hashes = {}
        for rel in affected:
            if rel in merged_map:
                post_hashes[rel] = merged_map[rel]['after_sha256']
            else:
                post_hashes[rel] = pre_manifest[rel].get('sha256')
        return dict(
            ok=True,
            stale=False,
            merge_id=merge_id,
            pre_merge_snap_dir=str(pre_dir),
            theirs_snap_dir=str(theirs_dir),
            merged_files=merged_files,
            pre_manifest=pre_manifest,
            theirs_manifest=theirs_manifest,
            post_merge_hashes=post_hashes,
            run_id=run_id,
            workspace_dir=str(root),
        )


def _resolve_record_paths(root: Path, record: dict) -> tuple[list[dict], list[str]]:
    """规范化合并记录中的 merged_files 与路径清单。"""
    merged = []
    for item in record.get('merged_files') or []:
        if not isinstance(item, dict):
            continue
        entry = dict(item)
        entry['path'] = _normalize_rel(root, entry.get('path'))
        merged.append(entry)
    paths = sorted({entry['path'] for entry in merged})
    return merged, paths


def _verify_no_drift(root: Path, entries: list[dict]) -> list[dict]:
    """校验当前主工作区是否仍等于合并落盘后的状态。"""
    conflicts = []
    for entry in entries:
        rel = entry['path']
        expected = entry.get('after_sha256')
        status = entry.get('status')
        current = _current_sha(root, rel)
        if expected is None or status == 'deleted':
            if current is not None:
                conflicts.append(dict(
                    path=rel,
                    expected_sha256=None,
                    current_sha256=current,
                    reason='文件在合并后已被重新创建或修改',
                ))
        elif current != expected:
            conflicts.append(dict(
                path=rel,
                expected_sha256=expected,
                current_sha256=current,
                reason='文件在合并后已被修改' if current is not None else '文件在合并后已被删除',
            ))
    return conflicts


def revert_merge_transaction(workspace_dir, merge_record, *, lock_root=None) -> dict:
    """校验无后续漂移后，按合并前快照原子回滚事务。"""
    root = Path(workspace_dir).resolve()
    merged_files, paths = _resolve_record_paths(root, merge_record or {})
    pre_dir_raw = (merge_record or {}).get('pre_merge_snap_dir')
    if not paths:
        return dict(ok=True, reverted=True, reverted_files=[], restored=[], deleted=[])
    if not pre_dir_raw:
        return dict(ok=False, error='缺少合并前快照目录')
    pre_dir = Path(pre_dir_raw)

    with acquire_workspace_write_lock(
            str(root), (merge_record or {}).get('run_id') or 'revert', lock_root,
            allowed_paths=paths, holder_kind='revert'):
        conflicts = _verify_no_drift(root, merged_files)
        if conflicts:
            return dict(
                ok=False,
                conflict=True,
                conflicts=conflicts,
                conflicting_paths=[item['path'] for item in conflicts],
                message='检测到合并后的后续修改，已拒绝回滚',
            )
        # 先确认所有需要的备份存在，再开始恢复，避免半途失败。
        for entry in merged_files:
            rel = entry['path']
            if entry.get('pre_exists') and not (pre_dir / rel).is_file():
                return dict(ok=False, error=f'合并前快照缺失：{rel}')
        restored = []
        deleted = []
        try:
            for entry in merged_files:
                rel = entry['path']
                target = root / rel
                if entry.get('pre_exists'):
                    mode = entry.get('pre_mode')
                    _restore_from_backup(pre_dir / rel, target, mode)
                    restored.append(rel)
                else:
                    _delete_target(target)
                    deleted.append(rel)
        except BaseException as exc:
            return dict(ok=False, error=str(exc), restored=restored, deleted=deleted)
        return dict(
            ok=True,
            reverted=True,
            reverted_files=sorted(restored + deleted),
            restored=restored,
            deleted=deleted,
        )


def switch_merge_side(workspace_dir, merge_record, side, *, lock_root=None) -> dict:
    """持锁防漂移校验后，将事务结果一键切换为 ours 或 theirs。"""
    if side not in ('ours', 'theirs'):
        raise ValueError("side 仅允许 'ours' 或 'theirs'")
    root = Path(workspace_dir).resolve()
    record = merge_record or {}
    merged_files, paths = _resolve_record_paths(root, record)
    theirs_manifest = record.get('theirs_manifest') or {}
    pre_manifest = record.get('pre_manifest') or {}
    for rel in theirs_manifest:
        try:
            norm = _normalize_rel(root, rel)
        except ValueError:
            continue
        if norm not in paths:
            paths.append(norm)
    paths = sorted(set(paths))
    if not paths:
        return dict(ok=True, side=side, merged_files=[])

    # 构造完整的事后摘要表，优先使用当前 merged_files 的实时状态。
    post_hashes = dict(record.get('post_merge_hashes') or {})
    merged_by_path = {item['path']: item for item in merged_files}
    check_entries = []
    for rel in paths:
        if rel in merged_by_path:
            expected = merged_by_path[rel].get('after_sha256')
        else:
            expected = post_hashes.get(rel)
        check_entries.append(dict(path=rel, after_sha256=expected, status='deleted' if expected is None else 'modified'))

    with acquire_workspace_write_lock(
            str(root), record.get('run_id') or f'switch-{side}', lock_root,
            allowed_paths=paths, holder_kind='switch'):
        conflicts = _verify_no_drift(root, check_entries)
        if conflicts:
            return dict(
                ok=False,
                stale=True,
                side=side,
                drifted_paths=[item['path'] for item in conflicts],
                conflicts=conflicts,
                message='检测到合并后的后续修改，已拒绝切换',
            )
        pre_snap_dir_raw = record.get('pre_merge_snap_dir')
        theirs_snap_dir_raw = record.get('theirs_snap_dir')
        if side == 'ours':
            if not pre_snap_dir_raw:
                return dict(ok=False, error='缺少合并前快照目录')
            snap_dir = Path(pre_snap_dir_raw)
            desired = {}
            for rel in paths:
                info = pre_manifest.get(rel)
                if info is None:
                    match = next((item for item in merged_files if item['path'] == rel), {})
                    info = dict(
                        pre_exists=bool(match.get('pre_exists')),
                        mode=match.get('pre_mode'),
                        sha256=match.get('pre_sha256'),
                    )
                desired[rel] = dict(
                    exists=bool(info.get('pre_exists')),
                    mode=info.get('mode'),
                    sha256=info.get('sha256'),
                )
        else:
            if not theirs_snap_dir_raw:
                return dict(ok=False, error='缺少 Theirs 快照目录')
            snap_dir = Path(theirs_snap_dir_raw)
            desired = {}
            for rel in paths:
                info = theirs_manifest.get(rel)
                if info is None:
                    # 记录中缺失 Theirs 清单时按删除处理，避免残留主工作区版本。
                    desired[rel] = dict(exists=False, mode=None, sha256=None)
                else:
                    desired[rel] = dict(
                        exists=bool(info.get('exists')),
                        mode=info.get('mode'),
                        sha256=info.get('sha256'),
                    )
        # 先校验所有待恢复备份存在。
        for rel in paths:
            if desired[rel]['exists'] and not (snap_dir / rel).is_file():
                return dict(ok=False, error=f'目标侧快照缺失：{rel}')
        new_merged_files = []
        new_post_hashes = {}
        try:
            for rel in paths:
                target = root / rel
                state = desired[rel]
                if state['exists']:
                    _restore_from_backup(snap_dir / rel, target, state.get('mode'))
                    status = 'restored'
                else:
                    _delete_target(target)
                    status = 'deleted'
                pre_info = pre_manifest.get(rel) or {}
                new_merged_files.append(dict(
                    path=rel,
                    status=status,
                    pre_exists=bool(pre_info.get('pre_exists', False)),
                    pre_mode=pre_info.get('mode'),
                    pre_sha256=pre_info.get('sha256'),
                    after_sha256=state.get('sha256'),
                    mode=state.get('mode'),
                ))
                new_post_hashes[rel] = state.get('sha256')
        except BaseException as exc:
            return dict(ok=False, error=str(exc), side=side)
        return dict(
            ok=True,
            side=side,
            merge_id=record.get('merge_id', ''),
            run_id=record.get('run_id', ''),
            workspace_dir=str(root),
            merged_files=new_merged_files,
            post_merge_hashes=new_post_hashes,
            pre_merge_snap_dir=pre_snap_dir_raw,
            theirs_snap_dir=theirs_snap_dir_raw,
            pre_manifest=pre_manifest,
            theirs_manifest=theirs_manifest,
        )


# 高风险路径特征：数据库迁移/schema、鉴权安全策略、基础设施配置与凭据文件。
_DB_RISK = re.compile(r'(^|/)(migrations?|alembic|schemas?)(/|$)|(^|/)[^/]*migration[^/]*$|\.sql$')
_AUTH_RISK = re.compile(
    r'(^|/)[^/]*(auth|security|permission|rbac|acl|policy|policies|oauth|jwt|passwd|password|login)[^/]*($|/)')
_INFRA_RISK = re.compile(
    r'(^|/)(systemd|caddy|firewall|ufw|iptables|nftables|fail2ban|nginx)(/|$)|'
    r'(^|/)caddyfile[^/]*$|\.(service|socket)$|(^|/)[^/]*firewall[^/]*$')
_SECRET_RISK = re.compile(
    r'(^|/)(\.env(\.[^/]*)?|credentials?(\.json)?|secrets?(\.json)?|id_rsa|id_ed25519|'
    r'authorized_keys|\.netrc|htpasswd)$|\.(pem|key|p12|pfx)$|(^|/)[^/]*(secret|credential)[^/]*$')


def _normalize_extra_risk_patterns(extra_patterns) -> list[str]:
    """规范化项目自定义高风险路径模式，非法条目安全忽略。"""
    if extra_patterns is None:
        return []
    if isinstance(extra_patterns, str):
        items = [extra_patterns]
    elif isinstance(extra_patterns, (list, tuple, set)):
        items = list(extra_patterns)
    else:
        return []
    result: list[str] = []
    for item in items:
        if not isinstance(item, str):
            continue
        text = item.strip().replace('\\', '/').lower()
        while text.startswith('./'):
            text = text[2:]
        if not text or len(text) > 512:
            continue
        if any(ord(char) < 32 for char in text):
            continue
        if text not in result:
            result.append(text)
    return result


def _match_extra_risk_pattern(path: str, pattern: str) -> bool:
    """判断路径是否命中自定义模式：支持 fnmatch 通配符、前缀与子串匹配。"""
    if not pattern:
        return False
    try:
        if any(char in pattern for char in '*?['):
            if fnmatch.fnmatchcase(path, pattern):
                return True
            # 通配符模式同时尝试匹配文件名，兼容 *.sql 等只写后缀的写法。
            basename = path.rsplit('/', 1)[-1]
            if fnmatch.fnmatchcase(basename, pattern):
                return True
        else:
            prefix = pattern.rstrip('/')
            if path == prefix or path.startswith(prefix + '/') or path.startswith(prefix):
                return True
            if prefix and prefix in path:
                return True
            # 保留原始模式尾部斜杠语义：billing/ 也视为目录前缀。
            if pattern.endswith('/') and path.startswith(pattern):
                return True
    except (TypeError, ValueError, re.error):
        # 非法模式按未命中处理，绝不让自定义规则导致合并流程异常。
        return False
    return False


def detect_high_risk_conflicts(conflict_paths, deleted_paths=None, *,
                               extra_patterns=None) -> tuple[bool, list[str]]:
    """识别高风险冲突路径，返回是否命中红线及原因列表。

    除内置红线外，可叠加项目自定义 extra_high_risk_patterns（支持 fnmatch 通配符、
    前缀与子串匹配）；非法模式会被安全忽略，不抛出异常。
    """
    conflicts = conflict_paths or []
    if isinstance(conflicts, str):
        conflicts = [conflicts]
    deletions = deleted_paths or []
    if isinstance(deletions, str):
        deletions = [deletions]
    patterns = _normalize_extra_risk_patterns(extra_patterns)
    reasons: list[str] = []
    checked = list(dict.fromkeys([str(p) for p in list(conflicts) + list(deletions) if str(p).strip()]))
    for raw in checked:
        path = raw.replace('\\', '/').strip().lower()
        if _DB_RISK.search(path):
            reasons.append(f'涉及数据库迁移或 schema：{raw}')
        if _AUTH_RISK.search(path):
            reasons.append(f'涉及鉴权或安全策略：{raw}')
        if _INFRA_RISK.search(path):
            reasons.append(f'涉及 systemd/Caddy/防火墙等基础设施配置：{raw}')
        if _SECRET_RISK.search(path):
            reasons.append(f'涉及 .env 或凭据文件：{raw}')
        for pattern in patterns:
            if _match_extra_risk_pattern(path, pattern):
                reasons.append(f'命中项目自定义高风险路径模式 {pattern}：{raw}')
    deleted_list = [str(p) for p in deletions if str(p).strip()]
    if len(deleted_list) > 3:
        reasons.append(f'单次删除 {len(deleted_list)} 个核心文件，超过 3 个上限')
    reasons = list(dict.fromkeys(reasons))
    return bool(reasons), reasons
