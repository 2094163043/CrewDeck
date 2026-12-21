"""并行写任务的双模式隔离沙箱。

Git 工作区使用独立 worktree，非 Git 工作区使用源码副本；
重型与运行目录统一通过符号链接共享，避免复制海量数据。
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path

from .compat_posix import symlink_or_copy
from .subagent_snapshot import (
    _RUNTIME_DIRS,
    _SKIP_DIRS,
    _is_noise_path,
    _is_skip_dir,
    _relative,
    default_storage_root,
    is_path_allowed,
    normalize_allowed_paths,
)
from .workspace_checkpoint import is_git_workspace
from .workspace_merge_policy import (
    detect_project_ecosystems as detect_project_ecosystems_local,
    is_hub_service_root,
    resolve_workspace_merge_policy,
)

# 允许软链共享的重型/缓存目录名称；.git 不允许共享，防止污染仓库元数据。
# 运行目录 data、home、logs、workspaces 仅对 Hub 服务根目录默认共享，普通项目正常拷贝。
_BASE_SHARED_DIR_NAMES = {
    '.venv', 'node_modules', '.node24', '.node24-global',
    '.android-toolchain', 'gradle-home', '.gradle', '.cache', '.tmp',
    'backups', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
    '.next', '.nuxt', '.turbo',
}
# 保留旧常量视图，兼容可能存在的内部引用。
_SHARED_DIR_NAMES = set(_RUNTIME_DIRS) | _BASE_SHARED_DIR_NAMES

# 默认沙箱过期时间：7 天。
_DEFAULT_SANDBOX_TTL_SECONDS = 7 * 86400

# 单个大文件软链阈值：超过 10MB 的普通文件在非 Git 影子副本中以符号链接共享，
# 避免大模型/二进制文件导致整仓隔离触发体积阈值降级为排他写锁。
_LARGE_FILE_LINK_BYTES = 10 * 1024 * 1024


@dataclass
class SandboxContext:
    """隔离沙箱上下文，记录工作副本、基线快照与隔离模式。"""

    run_id: str
    workspace_dir: Path
    sandbox_root: Path
    sandbox_dir: Path
    work_dir: Path
    base_dir: Path
    isolation_mode: str = 'copy'
    is_git: bool = False
    base_manifest: dict[str, dict] = field(default_factory=dict)
    allowed_paths: list[str] = field(default_factory=list)
    shared_links: list[str] = field(default_factory=list)
    symlinked_entries: list[str] = field(default_factory=list)
    # 裁剪副本中为保持包导入语义而补齐的只读支撑文件（__init__.py 与兄弟软链），不参与变更采集。
    support_files: list[str] = field(default_factory=list)
    fallback_reason: str = ''
    repo_root: str = ''
    worktree_path: str = ''
    scoped_copy: bool = False
    created_at: float = 0.0
    # 解析后的项目级隔离与融合策略摘要，供调用方透出与变更采集复用。
    policy: dict = field(default_factory=dict)

    @property
    def resolved_policy(self) -> dict:
        """透出解析后的策略摘要，兼容按属性名读取的调用方。"""
        return self.policy


def _is_shared_link_dir(name: str, *, hub_root: bool = False) -> bool:
    """判断目录名是否为可软链共享的重型或运行目录。"""
    if name == '.git':
        return False
    if hub_root and name in _RUNTIME_DIRS:
        return True
    return name in _BASE_SHARED_DIR_NAMES or 'venv' in str(name).lower()


def _is_source_skip_dir(name: str, *, hub_root: bool = False) -> bool:
    """判断源码遍历时是否应跳过的目录。"""
    if name == '.git':
        return True
    if hub_root and name in _RUNTIME_DIRS:
        return True
    return name in _SKIP_DIRS or _is_skip_dir(name)


class _IsolationRules:
    """按解析后的项目策略统一计算目录跳过、共享与纳入规则。"""

    def __init__(self, policy: dict | None = None):
        policy = policy if isinstance(policy, dict) else {}
        self.policy = policy
        self.hub_root = bool(policy.get('is_hub_root'))
        self.include_dirs = tuple(
            item for item in (policy.get('include_dirs') or [])
            if isinstance(item, str) and item.strip())
        self.extra_skip_dirs = tuple(
            item for item in (policy.get('extra_skip_dirs') or [])
            if isinstance(item, str) and item.strip())
        self.ecosystem_shared_dirs = tuple(
            item for item in (policy.get('shared_dirs') or [])
            if isinstance(item, str) and item.strip())

    @classmethod
    def from_workspace(cls, root, policy: dict | None = None) -> '_IsolationRules':
        """未显式传入策略时按工作区自动解析一次。"""
        if policy is None:
            try:
                policy = resolve_workspace_merge_policy(root)
            except Exception:
                policy = {}
        return cls(policy)

    def is_included(self, rel: str) -> bool:
        """判断相对路径是否位于 include_dirs 强制纳入范围内。"""
        rel = str(rel).strip('/')
        for item in self.include_dirs:
            if rel == item or rel.startswith(item + '/'):
                return True
        return False

    def _matches_dir_rule(self, rel: str, name: str, items) -> bool:
        """匹配目录规则：带斜杠按相对路径，单段名称按任意层级目录名。"""
        for item in items:
            if '/' in item:
                if rel == item or rel.startswith(item + '/'):
                    return True
            elif name == item:
                return True
        return False

    def is_shared(self, rel: str, name: str) -> bool:
        """判断目录是否应建立软链共享而非拷贝。"""
        if name == '.git':
            return False
        if self.is_included(rel):
            return False
        if self.hub_root and name in _RUNTIME_DIRS:
            return True
        if name in _BASE_SHARED_DIR_NAMES or 'venv' in str(name).lower():
            return True
        if self._matches_dir_rule(rel, name, self.extra_skip_dirs):
            return True
        if self._matches_dir_rule(rel, name, self.ecosystem_shared_dirs):
            return True
        return False

    def is_source_skip(self, rel: str, name: str) -> bool:
        """判断目录是否应从源码遍历中跳过。"""
        if name == '.git':
            return True
        if self.is_included(rel):
            return False
        if self.hub_root and name in _RUNTIME_DIRS:
            return True
        return name in _SKIP_DIRS or _is_skip_dir(name)

    def is_noise(self, rel: str) -> bool:
        """判断文件路径是否属于噪音路径，include_dirs 内强制不视为噪音。"""
        if self.is_included(rel):
            return False
        return _is_noise_path(rel)


def _sha256_file(path: Path) -> str:
    """计算文件 sha256 摘要。"""
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _manifest_entry(path: Path) -> dict:
    """构建单个源码文件的基线清单条目。"""
    info = path.stat()
    return dict(
        sha256=_sha256_file(path),
        size=info.st_size,
        mode=stat.S_IMODE(info.st_mode),
    )


def _copy_file_preserve(src: Path, dst: Path) -> None:
    """复制文件并保留权限位。"""
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    os.chmod(dst, stat.S_IMODE(src.stat().st_mode))


def _resolve_large_file_threshold(value: int | None) -> int:
    """解析大文件软链阈值，未显式传入时使用模块默认值。"""
    if value is None:
        return _LARGE_FILE_LINK_BYTES
    return int(value)


def _is_large_link_candidate(rel: str, path: Path, threshold: int,
                             allowed_exact: set[str]) -> bool:
    """判断普通文件是否应软链共享：超过阈值且未被白名单精确指定。"""
    if rel in allowed_exact:
        return False
    try:
        return path.stat().st_size > threshold
    except OSError:
        return False


def _link_file_shared(source_file: Path, link_path: Path) -> bool:
    """在目标位置创建指向原文件的符号链接，并清理同路径旧条目。

    无软链权限时由 compat_posix 降级为复制，返回是否成功建立软链。
    """
    link_path.parent.mkdir(parents=True, exist_ok=True)
    if link_path.is_symlink() or link_path.is_file():
        link_path.unlink(missing_ok=True)
    elif link_path.is_dir():
        shutil.rmtree(link_path, ignore_errors=True)
    return symlink_or_copy(source_file.resolve(), link_path, is_dir=False)


def _iter_source_files(root: Path, *, policy: dict | None = None,
                       rules: '_IsolationRules | None' = None):
    """遍历工作区源码文件，跳过噪音、重型、运行与符号链接。"""
    root = Path(root)
    rules = rules or _IsolationRules.from_workspace(root, policy)
    for parent, dirs, files in os.walk(root, followlinks=False):
        parent_path = Path(parent)
        keep_dirs = []
        for name in sorted(dirs):
            candidate = parent_path / name
            if candidate.is_symlink():
                continue
            rel_dir = candidate.relative_to(root).as_posix()
            if rules.is_shared(rel_dir, name) or rules.is_source_skip(rel_dir, name):
                continue
            if rules.is_noise(rel_dir + '/_'):
                continue
            keep_dirs.append(name)
        dirs[:] = keep_dirs
        for name in sorted(files):
            if name == '.git':
                continue
            path = parent_path / name
            if path.is_symlink() or not path.is_file():
                continue
            rel = path.relative_to(root).as_posix()
            if rel == '.git' or '.git' in Path(rel).parts:
                continue
            if rules.is_noise(rel):
                continue
            try:
                rel = _relative(root, rel)
            except ValueError:
                continue
            yield rel, path


def _iter_shared_dirs(root: Path, *, policy: dict | None = None,
                      rules: '_IsolationRules | None' = None):
    """遍历工作区内需要软链共享的重型/运行目录，不深入其内部。"""
    root = Path(root)
    rules = rules or _IsolationRules.from_workspace(root, policy)
    for parent, dirs, _files in os.walk(root, followlinks=False):
        parent_path = Path(parent)
        keep_dirs = []
        for name in sorted(dirs):
            candidate = parent_path / name
            if candidate.is_symlink():
                continue
            rel = candidate.relative_to(root).as_posix()
            if rules.is_shared(rel, name):
                yield rel, candidate
                continue
            if rules.is_source_skip(rel, name):
                continue
            if rules.is_noise(rel + '/_'):
                continue
            keep_dirs.append(name)
        dirs[:] = keep_dirs


def _remove_path(path: Path) -> None:
    """安全移除文件、符号链接或目录。"""
    if path.is_symlink() or path.is_file():
        path.unlink(missing_ok=True)
    elif path.is_dir():
        shutil.rmtree(path, ignore_errors=True)


def _link_package_siblings(root: Path, work_dir: Path, allowed: list[str],
                           copied_files: set[str], support_out: list[str]) -> None:
    """裁剪副本中补齐白名单路径祖先包的 __init__.py 与同级只读模块软链。

    仅当祖先目录在原始工作区中确实存在 __init__.py（真实 Python 包）时才补齐，
    避免改变普通目录原有的裁剪语义；所有支撑文件均记录到 support_out 以跳过变更采集。
    """
    root = Path(root)
    work_dir = Path(work_dir)
    ancestor_dirs: list[str] = []
    seen: set[str] = set()
    for rel in allowed:
        parts = Path(rel).parts
        for depth in range(1, len(parts)):
            ancestor = Path(*parts[:depth]).as_posix()
            if ancestor not in seen:
                seen.add(ancestor)
                ancestor_dirs.append(ancestor)
    for ancestor in sorted(ancestor_dirs, key=lambda item: (item.count('/'), item)):
        source_dir = root / ancestor
        if source_dir.is_symlink() or not source_dir.is_dir():
            continue
        init_source = source_dir / '__init__.py'
        if init_source.is_symlink() or not init_source.is_file():
            continue
        init_rel = f'{ancestor}/__init__.py'
        if init_rel not in copied_files and not is_path_allowed(init_rel, allowed):
            target_init = work_dir / init_rel
            if not target_init.exists() and not target_init.is_symlink():
                _copy_file_preserve(init_source, target_init)
            support_out.append(init_rel)
        for sibling in sorted(source_dir.iterdir(), key=lambda item: item.name):
            if sibling.is_symlink() or not sibling.is_file():
                continue
            if sibling.suffix != '.py' or sibling.name == '__init__.py':
                continue
            sibling_rel = f'{ancestor}/{sibling.name}'
            if sibling_rel in copied_files or is_path_allowed(sibling_rel, allowed):
                continue
            target_link = work_dir / sibling_rel
            if target_link.is_symlink() or target_link.exists():
                continue
            _link_file_shared(sibling, target_link)
            support_out.append(sibling_rel)


def _link_manifest_support_files(source_root: Path, work_dir: Path, manifest_rels: list[str],
                                 allowed: list[str], copied_files: set[str],
                                 support_out: list[str]) -> None:
    """裁剪副本中把根目录工程清单文件以只读软链带入并登记为支撑文件。"""
    source_root = Path(source_root)
    work_dir = Path(work_dir)
    for rel in manifest_rels:
        if not isinstance(rel, str) or not rel or rel in copied_files:
            continue
        if is_path_allowed(rel, allowed):
            continue
        source = source_root / rel
        if source.is_symlink() or not source.is_file():
            continue
        target = work_dir / rel
        if not target.is_symlink() and not target.exists():
            _link_file_shared(source, target)
        if rel not in support_out:
            support_out.append(rel)


def _populate_source_copy(source_root: Path, target_root: Path, *,
                          large_file_link_bytes: int | None = None,
                          allowed_paths: list[str] | None = None,
                          symlinked_out: list[str] | None = None,
                          policy: dict | None = None,
                          rules: '_IsolationRules | None' = None) -> list[str]:
    """把源码树复制到目标目录，在重型/运行目录及大文件位置建立软链。"""
    source_root = Path(source_root)
    target_root = Path(target_root)
    target_root.mkdir(parents=True, exist_ok=True)
    threshold = _resolve_large_file_threshold(large_file_link_bytes)
    allowed_exact = set(allowed_paths or [])
    rules = rules or _IsolationRules.from_workspace(source_root, policy)
    linked: list[str] = []
    for parent, dirs, files in os.walk(source_root, followlinks=False):
        parent_path = Path(parent)
        rel_parent = parent_path.relative_to(source_root)
        target_parent = target_root / rel_parent
        target_parent.mkdir(parents=True, exist_ok=True)
        keep_dirs = []
        for name in sorted(dirs):
            source_dir = parent_path / name
            if source_dir.is_symlink():
                continue
            rel_dir = (rel_parent / name).as_posix()
            if rules.is_shared(rel_dir, name):
                link_path = target_parent / name
                if link_path.is_symlink() or link_path.is_file():
                    link_path.unlink(missing_ok=True)
                elif link_path.is_dir():
                    shutil.rmtree(link_path, ignore_errors=True)
                if symlink_or_copy(source_dir.resolve(), link_path, is_dir=True):
                    linked.append(rel_dir)
                continue
            if rules.is_source_skip(rel_dir, name):
                continue
            if rules.is_noise(rel_dir + '/_'):
                continue
            keep_dirs.append(name)
        dirs[:] = keep_dirs
        for name in sorted(files):
            if name == '.git':
                continue
            source_file = parent_path / name
            if source_file.is_symlink() or not source_file.is_file():
                continue
            rel = (rel_parent / name).as_posix()
            if rel == '.git' or '.git' in Path(rel).parts:
                continue
            if rules.is_noise(rel):
                continue
            try:
                rel = _relative(source_root, rel)
            except ValueError:
                continue
            if _is_large_link_candidate(rel, source_file, threshold, allowed_exact):
                # 大文件不深拷贝，直接软链到主目录原文件并记录以便变更采集识别；
                # 无法建软链时已降级复制，按普通源码文件纳入后续基线清单。
                if _link_file_shared(source_file, target_root / rel):
                    if symlinked_out is not None:
                        symlinked_out.append(rel)
                continue
            _copy_file_preserve(source_file, target_root / rel)
    return linked


def copy_workspace_source_tree(workspace_dir: str | Path, target_dir: str | Path, *,
                               large_file_link_bytes: int | None = None,
                               allowed_paths: list[str] | None = None,
                               policy: dict | None = None) -> list[str]:
    """供合并沙箱复用：复制主目录源码并为重型目录与大文件建立软链。"""
    source = Path(workspace_dir).resolve()
    target = Path(target_dir)
    if target.is_symlink() or target.exists():
        _remove_path(target)
    target.mkdir(parents=True, exist_ok=True)
    if policy is None:
        try:
            policy = resolve_workspace_merge_policy(source)
        except Exception:
            policy = {}
    return _populate_source_copy(
        source, target, large_file_link_bytes=large_file_link_bytes,
        allowed_paths=allowed_paths, policy=policy)


def _validate_run_id(run_id: str) -> str:
    """校验执行编号，禁止路径穿越和空值。"""
    if not isinstance(run_id, str) or not run_id:
        raise ValueError('无效的执行编号')
    if Path(run_id).name != run_id or run_id in ('.', '..') or '\x00' in run_id:
        raise ValueError('无效的执行编号')
    return run_id


def _resolve_sandbox_root(workspace_root: Path, db=None, sandbox_root=None) -> Path:
    """解析沙箱根目录，并确保其位于工作区之外。"""
    if sandbox_root is None:
        base = default_storage_root('subagent_snaps', db=db, workspace_dir=workspace_root).parent
        root = base / 'subagent_sandboxes'
    else:
        root = Path(sandbox_root)
    root = root.resolve()
    if root.is_relative_to(workspace_root):
        raise ValueError('沙箱必须存储在工作区之外')
    return root


def _write_metadata(ctx: SandboxContext) -> None:
    """写入沙箱元数据，供过期清理时回收 Git worktree。"""
    metadata = dict(
        run_id=ctx.run_id,
        workspace_dir=str(ctx.workspace_dir),
        sandbox_dir=str(ctx.sandbox_dir),
        work_dir=str(ctx.work_dir),
        base_dir=str(ctx.base_dir),
        isolation_mode=ctx.isolation_mode,
        is_git=ctx.is_git,
        repo_root=ctx.repo_root,
        worktree_path=ctx.worktree_path,
        shared_links=list(ctx.shared_links),
        symlinked_entries=list(ctx.symlinked_entries),
        support_files=list(ctx.support_files),
        policy=dict(getattr(ctx, 'policy', {}) or {}),
        created_at=ctx.created_at,
    )
    try:
        (ctx.sandbox_dir / 'sandbox.json').write_text(
            json.dumps(metadata, ensure_ascii=False), encoding='utf-8')
    except OSError:
        pass


def _git_capture(repo_root: Path, *args: str) -> subprocess.CompletedProcess:
    """执行只读 Git 命令并返回完整结果。"""
    return subprocess.run(
        ['git', '--no-optional-locks', '-C', str(repo_root), *args],
        capture_output=True,
    )


def _create_git_sandbox(root: Path, run_id: str, sandbox_base: Path, allowed: list[str],
                        repo_root: Path, *, policy: dict | None = None) -> SandboxContext:
    """创建 Git worktree 模式沙箱并同步主工作区未提交/未跟踪源码。"""
    rules = _IsolationRules.from_workspace(root, policy)
    policy = dict(rules.policy or {})
    sandbox_dir = sandbox_base / run_id
    if sandbox_dir.is_symlink():
        sandbox_dir.unlink()
    elif sandbox_dir.exists():
        shutil.rmtree(sandbox_dir, ignore_errors=True)
    sandbox_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    worktree_root = sandbox_dir / 'work'
    base_dir = sandbox_dir / 'base'
    base_dir.mkdir(parents=True, exist_ok=True)

    # 清理可能残留的 worktree 注册后再创建独立工作树。
    _git_capture(repo_root, 'worktree', 'prune')
    result = _git_capture(repo_root, 'worktree', 'add', '--detach', str(worktree_root), 'HEAD')
    if result.returncode != 0:
        shutil.rmtree(sandbox_dir, ignore_errors=True)
        detail = result.stderr.decode('utf-8', 'replace').strip()
        raise RuntimeError(f'创建 Git worktree 失败：{detail}')

    try:
        prefix = root.relative_to(repo_root)
    except ValueError:
        prefix = Path('.')
    work_dir = worktree_root / prefix if prefix != Path('.') else worktree_root
    work_dir.mkdir(parents=True, exist_ok=True)

    # 同步主工作区当前源码状态：未提交修改与未跟踪文件覆盖到 worktree，缺失文件同步删除。
    main_files = dict(_iter_source_files(root, rules=rules))
    for rel, source_file in main_files.items():
        target = work_dir / rel
        if target.is_symlink():
            target.unlink()
        elif target.is_dir():
            shutil.rmtree(target, ignore_errors=True)
        _copy_file_preserve(source_file, target)
    for rel, _path in list(_iter_source_files(work_dir, rules=rules)):
        if rel not in main_files:
            try:
                (work_dir / rel).unlink(missing_ok=True)
            except OSError:
                pass

    # 将 worktree 中的重型/运行目录替换为指向主工作区的软链。
    linked: list[str] = []
    for rel, source_dir in _iter_shared_dirs(root, rules=rules):
        link_path = work_dir / rel
        if link_path.is_symlink() or link_path.is_file():
            link_path.unlink(missing_ok=True)
        elif link_path.is_dir():
            shutil.rmtree(link_path, ignore_errors=True)
        link_path.parent.mkdir(parents=True, exist_ok=True)
        if symlink_or_copy(source_dir.resolve(), link_path, is_dir=True):
            linked.append(rel)

    manifest: dict[str, dict] = {}
    for rel, path in _iter_source_files(work_dir, rules=rules):
        entry = _manifest_entry(path)
        manifest[rel] = entry
        _copy_file_preserve(path, base_dir / rel)

    ctx = SandboxContext(
        run_id=run_id,
        workspace_dir=root,
        sandbox_root=sandbox_base,
        sandbox_dir=sandbox_dir,
        work_dir=work_dir,
        base_dir=base_dir,
        isolation_mode='git',
        is_git=True,
        base_manifest=manifest,
        allowed_paths=allowed,
        shared_links=linked,
        repo_root=str(repo_root),
        worktree_path=str(worktree_root),
        created_at=time.time(),
        policy=policy,
    )
    _write_metadata(ctx)
    return ctx


def _make_fallback_context(root: Path, run_id: str, sandbox_base: Path, allowed: list[str],
                           reason: str, *, policy: dict | None = None) -> SandboxContext:
    """构建降级为短锁模式的上下文，不保留任何沙箱副本。"""
    sandbox_dir = sandbox_base / run_id
    if sandbox_dir.is_symlink():
        sandbox_dir.unlink()
    elif sandbox_dir.exists():
        shutil.rmtree(sandbox_dir, ignore_errors=True)
    return SandboxContext(
        run_id=run_id,
        workspace_dir=root,
        sandbox_root=sandbox_base,
        sandbox_dir=sandbox_dir,
        work_dir=sandbox_dir / 'work',
        base_dir=sandbox_dir / 'base',
        isolation_mode='fallback_lock',
        is_git=False,
        base_manifest={},
        allowed_paths=allowed,
        fallback_reason=reason,
        created_at=time.time(),
        policy=dict(policy or {}),
    )


def _create_copy_sandbox(root: Path, run_id: str, sandbox_base: Path, allowed: list[str],
                         max_files: int, max_bytes: int,
                         large_file_link_bytes: int | None = None,
                         *, policy: dict | None = None) -> SandboxContext:
    """创建非 Git 模式沙箱，超阈值时按白名单裁剪或降级短锁。"""
    rules = _IsolationRules.from_workspace(root, policy)
    policy = dict(rules.policy or {})
    sandbox_dir = sandbox_base / run_id
    if sandbox_dir.is_symlink():
        sandbox_dir.unlink()
    elif sandbox_dir.exists():
        shutil.rmtree(sandbox_dir, ignore_errors=True)
    sandbox_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    work_dir = sandbox_dir / 'work'
    base_dir = sandbox_dir / 'base'
    work_dir.mkdir(parents=True, exist_ok=True)
    base_dir.mkdir(parents=True, exist_ok=True)

    threshold = _resolve_large_file_threshold(large_file_link_bytes)
    allowed_exact = set(allowed)
    all_files = list(_iter_source_files(root, rules=rules))
    # 未在白名单中精确指定的大文件改为软链共享，不深拷贝也不占用配额。
    copy_files = []
    large_link_files: list[tuple[str, Path]] = []
    for rel, path in all_files:
        if _is_large_link_candidate(rel, path, threshold, allowed_exact):
            large_link_files.append((rel, path))
        else:
            copy_files.append((rel, path))
    total_bytes = sum(path.stat().st_size for _rel, path in copy_files)
    over_limit = len(copy_files) > max_files or total_bytes > max_bytes
    if over_limit:
        scoped_files = None
        scoped_symlinks: list[tuple[str, Path]] = []
        if allowed:
            # include_dirs 显式解除跳过，裁剪副本也必须强制纳入。
            scoped_allowed = list(allowed)
            for include_dir in rules.include_dirs:
                if include_dir not in scoped_allowed:
                    scoped_allowed.append(include_dir)
            allowed_files = [
                (rel, path) for rel, path in all_files
                if is_path_allowed(rel, scoped_allowed)
            ]
            scoped_files = []
            for rel, path in allowed_files:
                if _is_large_link_candidate(rel, path, threshold, allowed_exact):
                    scoped_symlinks.append((rel, path))
                else:
                    scoped_files.append((rel, path))
            scoped_bytes = sum(path.stat().st_size for _rel, path in scoped_files)
            if len(scoped_files) > max_files or scoped_bytes > max_bytes:
                scoped_files = None
        if scoped_files is None:
            reason = (
                f'源码文件数 {len(all_files)}（上限 {max_files}）或总体积 {total_bytes} 字节'
                f'（上限 {max_bytes} 字节）超过阈值，且白名单范围不可裁剪'
            )
            return _make_fallback_context(
                root, run_id, sandbox_base, allowed, reason, policy=policy)

        # 白名单范围未超阈值：仅深拷贝白名单文件，其余顶层条目软链共享。
        allowed_tops = {rel.split('/', 1)[0] for rel in scoped_allowed}
        linked: list[str] = []
        for entry in sorted(root.iterdir(), key=lambda item: item.name):
            if entry.name in allowed_tops:
                continue
            link_path = work_dir / entry.name
            if link_path.is_symlink() or link_path.is_file():
                link_path.unlink(missing_ok=True)
            elif link_path.is_dir():
                shutil.rmtree(link_path, ignore_errors=True)
            if symlink_or_copy(entry.resolve(), link_path, is_dir=entry.is_dir()):
                linked.append(entry.name)
        symlinked: list[str] = []
        manifest: dict[str, dict] = {}
        for rel, source_file in scoped_symlinks:
            if _link_file_shared(source_file, work_dir / rel):
                symlinked.append(rel)
            else:
                # 无软链权限时降级复制，按普通源码文件登记基线与副本。
                _copy_file_preserve(source_file, base_dir / rel)
                manifest[rel] = _manifest_entry(source_file)
        for rel, source_file in scoped_files:
            _copy_file_preserve(source_file, work_dir / rel)
            entry = _manifest_entry(source_file)
            manifest[rel] = entry
            _copy_file_preserve(source_file, base_dir / rel)
        # 补齐白名单文件祖先包的 __init__.py 与同级只读模块软链，保证沙箱内包导入行为与主目录一致。
        support_files: list[str] = []
        copied_rels = {rel for rel, _path in scoped_files}
        _link_package_siblings(
            root, work_dir, scoped_allowed, copied_rels, support_files)
        # 自动带入项目根目录工程清单文件（如 package.json/Cargo.toml/go.mod），
        # 以只读软链作为支撑文件并登记到 support_files，变更采集不误报。
        manifest_rels = list(policy.get('manifest_files') or [])
        try:
            detected = detect_project_ecosystems_local(root)
        except Exception:
            detected = {}
        for rel in (detected.get('manifest_files') or []):
            if rel not in manifest_rels:
                manifest_rels.append(rel)
        _link_manifest_support_files(
            root, work_dir, manifest_rels, scoped_allowed, copied_rels, support_files)
        ctx = SandboxContext(
            run_id=run_id,
            workspace_dir=root,
            sandbox_root=sandbox_base,
            sandbox_dir=sandbox_dir,
            work_dir=work_dir,
            base_dir=base_dir,
            isolation_mode='copy',
            is_git=False,
            base_manifest=manifest,
            allowed_paths=allowed,
            shared_links=linked,
            symlinked_entries=symlinked,
            support_files=support_files,
            scoped_copy=True,
            created_at=time.time(),
            policy=policy,
        )
        _write_metadata(ctx)
        return ctx

    symlinked = []
    linked = _populate_source_copy(
        root, work_dir, large_file_link_bytes=threshold,
        allowed_paths=allowed, symlinked_out=symlinked, rules=rules)
    manifest = {}
    for rel, path in _iter_source_files(work_dir, rules=rules):
        entry = _manifest_entry(path)
        manifest[rel] = entry
        _copy_file_preserve(path, base_dir / rel)
    ctx = SandboxContext(
        run_id=run_id,
        workspace_dir=root,
        sandbox_root=sandbox_base,
        sandbox_dir=sandbox_dir,
        work_dir=work_dir,
        base_dir=base_dir,
        isolation_mode='copy',
        is_git=False,
        base_manifest=manifest,
        allowed_paths=allowed,
        shared_links=linked,
        symlinked_entries=symlinked,
        created_at=time.time(),
        policy=policy,
    )
    _write_metadata(ctx)
    return ctx


def create_isolated_sandbox(workspace_dir, run_id, *, allowed_paths=None, db=None,
                            sandbox_root=None, max_files=5000,
                            max_bytes=300 * 1024 * 1024,
                            large_file_link_bytes=None) -> SandboxContext:
    """为并行写任务创建隔离沙箱，自动选择 Git worktree 或源码副本模式。"""
    root = Path(workspace_dir).resolve()
    if not root.is_dir():
        raise ValueError('工作区目录不存在')
    run_id = _validate_run_id(run_id)
    sandbox_base = _resolve_sandbox_root(root, db=db, sandbox_root=sandbox_root)
    sandbox_base.mkdir(mode=0o700, parents=True, exist_ok=True)
    allowed = normalize_allowed_paths(str(root), allowed_paths) if allowed_paths else []
    # 创建沙箱前一次性解析项目级策略，后续所有遍历与支撑文件逻辑共用同一份摘要。
    try:
        resolved_policy = resolve_workspace_merge_policy(root, db=db)
    except Exception:
        resolved_policy = {}

    git_mode = False
    repo_root = None
    if is_git_workspace(root):
        probe = _git_capture(root, 'rev-parse', '--show-toplevel')
        if probe.returncode == 0 and probe.stdout.strip():
            git_mode = True
            repo_root = Path(probe.stdout.decode('utf-8', 'replace').strip()).resolve()
    if git_mode:
        return _create_git_sandbox(
            root, run_id, sandbox_base, allowed, repo_root, policy=resolved_policy)
    return _create_copy_sandbox(
        root, run_id, sandbox_base, allowed, max_files, max_bytes,
        large_file_link_bytes=large_file_link_bytes, policy=resolved_policy)


def collect_sandbox_changes(sandbox_ctx) -> dict:
    """对比沙箱工作副本与基线清单，返回新增/修改/删除文件清单。"""
    work_dir = Path(sandbox_ctx.work_dir)
    manifest = dict(getattr(sandbox_ctx, 'base_manifest', {}) or {})
    result = dict(
        added=[], modified=[], deleted=[], changed_files=[],
        isolation_mode=getattr(sandbox_ctx, 'isolation_mode', ''),
        work_dir=str(work_dir),
        base_dir=str(getattr(sandbox_ctx, 'base_dir', '')),
    )
    if getattr(sandbox_ctx, 'isolation_mode', '') == 'fallback_lock' or not work_dir.is_dir():
        return result
    symlinked_entries = set(getattr(sandbox_ctx, 'symlinked_entries', []) or [])
    support_files = set(getattr(sandbox_ctx, 'support_files', []) or [])
    rules = _IsolationRules(getattr(sandbox_ctx, 'policy', None) or {})
    current: dict[str, dict] = {}
    for rel, path in _iter_source_files(work_dir, rules=rules):
        try:
            rel = _relative(work_dir, rel)
        except ValueError:
            continue
        if _is_noise_path(rel) or rel in support_files:
            continue
        # 跳过指向主目录的符号链接，防止只读支撑软链被误报为新增或修改。
        if path.is_symlink():
            continue
        current[rel] = _manifest_entry(path)
    # 原本为软链的大文件：仍指向原目标时不在 current 中，直接忽略；
    # 若软链被删除并写入新常规文件，则按修改识别而非新增。
    replaced_symlinks = {rel for rel in symlinked_entries if rel in current}
    added = sorted(
        rel for rel in current
        if rel not in manifest and rel not in symlinked_entries
    )
    modified = sorted(
        replaced_symlinks | {
            rel for rel in current
            if rel in manifest and current[rel].get('sha256') != manifest[rel].get('sha256')
        }
    )
    deleted = sorted(rel for rel in manifest if rel not in current)
    result.update(
        added=added,
        modified=modified,
        deleted=deleted,
        changed_files=sorted(set(added) | set(modified) | set(deleted)),
    )
    return result


def _remove_git_worktree(repo_root: str, worktree_path: str) -> None:
    """安全移除 Git worktree 并清理注册信息。"""
    if not repo_root or not worktree_path:
        return
    worktree = Path(worktree_path)
    if worktree.exists() or worktree.is_symlink():
        subprocess.run(
            ['git', '--no-optional-locks', '-C', str(repo_root),
             'worktree', 'remove', '--force', str(worktree)],
            capture_output=True,
        )
    if worktree.is_symlink():
        worktree.unlink(missing_ok=True)
    elif worktree.exists():
        shutil.rmtree(worktree, ignore_errors=True)
    subprocess.run(
        ['git', '--no-optional-locks', '-C', str(repo_root), 'worktree', 'prune'],
        capture_output=True,
    )


def cleanup_sandbox(sandbox_ctx, *, keep_base=False) -> dict:
    """清理沙箱工作副本与 Git worktree，可选择保留基线快照目录。"""
    sandbox_dir = Path(sandbox_ctx.sandbox_dir)
    base_dir = Path(getattr(sandbox_ctx, 'base_dir', sandbox_dir / 'base'))
    if getattr(sandbox_ctx, 'isolation_mode', '') == 'git' and getattr(sandbox_ctx, 'repo_root', ''):
        _remove_git_worktree(
            getattr(sandbox_ctx, 'repo_root', ''),
            getattr(sandbox_ctx, 'worktree_path', '') or str(sandbox_ctx.work_dir),
        )
    if keep_base:
        if sandbox_dir.is_dir() and not sandbox_dir.is_symlink():
            for entry in list(sandbox_dir.iterdir()):
                if entry.name == 'base' and entry.is_dir() and not entry.is_symlink():
                    continue
                _remove_path(entry)
        return dict(
            ok=True,
            sandbox_dir=str(sandbox_dir),
            base_kept=base_dir.is_dir(),
        )
    _remove_path(sandbox_dir)
    return dict(ok=True, sandbox_dir=str(sandbox_dir), base_kept=False)


def prune_expired_sandboxes(sandbox_root, max_age_sec=_DEFAULT_SANDBOX_TTL_SECONDS) -> int:
    """清理超过最大存活时间的沙箱目录，并回收其 Git worktree。"""
    root = Path(sandbox_root)
    if not root.is_dir():
        return 0
    cutoff = time.time() - max(0.0, float(max_age_sec))
    removed = 0
    try:
        entries = list(root.iterdir())
    except OSError:
        return 0
    for entry in entries:
        if entry.is_symlink() or not entry.is_dir():
            continue
        try:
            if entry.stat().st_mtime >= cutoff:
                continue
        except OSError:
            continue
        metadata = {}
        try:
            metadata = json.loads((entry / 'sandbox.json').read_text(encoding='utf-8'))
        except (OSError, ValueError, RecursionError):
            metadata = {}
        if isinstance(metadata, dict) and metadata.get('isolation_mode') == 'git':
            _remove_git_worktree(
                str(metadata.get('repo_root') or ''),
                str(metadata.get('worktree_path') or ''),
            )
        shutil.rmtree(entry, ignore_errors=True)
        if not entry.exists():
            removed += 1
    return removed
