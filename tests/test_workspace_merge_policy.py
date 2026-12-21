"""项目级隔离与融合策略中心单测。"""
import copy
import importlib.util
import json
import sys
from pathlib import Path

import pytest

# 隔离副本中优先加载与测试同级的 modules 源码，避免误命中主工作区同名包。
_MODULES_DIR = Path(__file__).resolve().parent.parent / 'modules'


def _ensure_local_module(name: str):
    import modules as _modules_pkg

    path = _MODULES_DIR / f'{name}.py'
    existing = getattr(_modules_pkg, name, None)
    existing_file = getattr(existing, '__file__', None)
    if existing_file and Path(existing_file).resolve() == path.resolve():
        return existing
    spec = importlib.util.spec_from_file_location(f'modules.{name}', path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[f'modules.{name}'] = module
    setattr(_modules_pkg, name, module)
    spec.loader.exec_module(module)
    return module


policy = _ensure_local_module('workspace_merge_policy')
wi = _ensure_local_module('workspace_isolation')
wm = _ensure_local_module('workspace_merge')
from modules.db import HubDatabase


class RecordingDB:
    """记录原子写入次数的轻量设置存储，用于验证 save/delete 走原子接口。"""

    def __init__(self):
        self.settings = {}
        self.atomic_calls = 0

    def get_setting(self, key, default=None):
        return copy.deepcopy(self.settings.get(key, default))

    def set_setting(self, key, value):
        self.settings[key] = copy.deepcopy(value)

    def update_setting_atomic(self, key, mutator, default=None):
        self.atomic_calls += 1
        current = copy.deepcopy(self.settings.get(key, default))
        value = mutator(current)
        self.settings[key] = copy.deepcopy(value)
        return value, 1.0


def test_policy_constants_and_hub_root_detection(tmp_path):
    assert policy.WORKSPACE_MERGE_POLICIES_KEY == 'workspace_merge_policies'
    assert policy.PROJECT_POLICY_FILENAME == '.crewdeck-merge.json'

    ordinary = tmp_path / 'ordinary'
    (ordinary / 'data').mkdir(parents=True)
    (ordinary / 'data/config.json').write_text('{}\n', encoding='utf-8')
    assert policy.is_hub_service_root(ordinary) is False

    partial = tmp_path / 'partial'
    partial.mkdir()
    (partial / 'app.py').write_text('', encoding='utf-8')
    (partial / 'router.py').write_text('', encoding='utf-8')
    assert policy.is_hub_service_root(partial) is False

    hub = tmp_path / 'hub'
    (hub / 'modules').mkdir(parents=True)
    (hub / 'app.py').write_text('', encoding='utf-8')
    (hub / 'router.py').write_text('', encoding='utf-8')
    assert policy.is_hub_service_root(hub) is True

    assert policy.is_hub_service_root(tmp_path / 'missing') is False
    assert policy.is_hub_service_root(None) is False


def test_detect_project_ecosystems_multilang(tmp_path):
    # Node/JS/TS 工程特征与通用清单。
    node = tmp_path / 'node'
    for rel in (
        'package.json', 'tsconfig.json', 'vite.config.ts', 'next.config.mjs',
        'Makefile', '.editorconfig',
        'node_modules/pkg/index.js', '.next/cache/x', 'dist/app.js', 'build/out.js',
    ):
        path = node / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('{}\n', encoding='utf-8')
    info = policy.detect_project_ecosystems(node)
    assert 'node' in info['ecosystems']
    for name in ('node_modules', '.next', 'dist', 'build'):
        assert name in info['shared_dirs']
    for name in (
        'package.json', 'tsconfig.json', 'vite.config.ts', 'next.config.mjs',
        'Makefile', '.editorconfig',
    ):
        assert name in info['manifest_files']

    # Python 工程特征。
    py = tmp_path / 'python'
    for rel in (
        'pyproject.toml', 'setup.cfg', '__pycache__/x.pyc',
        '.pytest_cache/v', '.mypy_cache/x', '.ruff_cache/y',
    ):
        path = py / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('{}\n', encoding='utf-8')
    info = policy.detect_project_ecosystems(py)
    assert 'python' in info['ecosystems']
    for name in ('__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache'):
        assert name in info['shared_dirs']
    assert 'pyproject.toml' in info['manifest_files']
    assert 'setup.cfg' in info['manifest_files']

    # Go / Rust / Java-Gradle 工程特征。
    mixed = tmp_path / 'mixed'
    for rel in (
        'go.mod', 'go.sum', 'vendor/dep/x.go',
        'Cargo.toml', 'Cargo.lock', 'target/debug/app',
        'build.gradle.kts', 'settings.gradle', 'gradle.properties',
        '.gradle/cache/x', 'gradle-home/x', 'build/classes/Main.class', 'CMakeLists.txt',
    ):
        path = mixed / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('{}\n', encoding='utf-8')
    info = policy.detect_project_ecosystems(mixed)
    assert {'go', 'rust', 'java-gradle'} <= set(info['ecosystems'])
    for name in ('vendor', 'target', '.gradle', 'gradle-home', 'build'):
        assert name in info['shared_dirs']
    for name in (
        'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock',
        'build.gradle.kts', 'settings.gradle', 'gradle.properties', 'CMakeLists.txt',
    ):
        assert name in info['manifest_files']

    empty = tmp_path / 'empty'
    empty.mkdir()
    assert policy.detect_project_ecosystems(empty) == {
        'ecosystems': [], 'shared_dirs': [], 'manifest_files': []}


def test_load_project_merge_file_normalization_and_safety(tmp_path):
    ws = tmp_path / 'ws'
    ws.mkdir()
    raw = {
        'isolation_mode': ' OFF ',
        'conflict_policy': 'MANUAL',
        'isolate_main_turns': 'false',
        'extra_skip_dirs': [' tmp/ ', 'tmp', '../escape', '/abs/path'],
        'include_dirs': 'data',
        'extra_high_risk_patterns': ['billing/*', ' billing/* ', ''],
        'verify_cmds': 'pytest -q',
        'unknown_field': 'ignored',
    }
    (ws / policy.PROJECT_POLICY_FILENAME).write_text(
        json.dumps(raw), encoding='utf-8')
    loaded = policy.load_project_merge_file(ws)
    assert loaded == {
        'isolation_mode': 'off',
        'conflict_policy': 'manual',
        'isolate_main_turns': False,
        'extra_skip_dirs': ['tmp'],
        'include_dirs': ['data'],
        'extra_high_risk_patterns': ['billing/*'],
        'verify_cmds': ['pytest -q'],
    }

    # 缺失文件返回 None。
    missing = tmp_path / 'missing'
    missing.mkdir()
    assert policy.load_project_merge_file(missing) is None

    # 非法 JSON 与非对象 JSON 安全返回 None。
    bad = tmp_path / 'bad'
    bad.mkdir()
    (bad / policy.PROJECT_POLICY_FILENAME).write_text('{bad json', encoding='utf-8')
    assert policy.load_project_merge_file(bad) is None
    (bad / policy.PROJECT_POLICY_FILENAME).write_text('[1, 2, 3]', encoding='utf-8')
    assert policy.load_project_merge_file(bad) is None

    # 超过 64KB 的策略文件直接忽略。
    oversize = tmp_path / 'oversize'
    oversize.mkdir()
    (oversize / policy.PROJECT_POLICY_FILENAME).write_text(
        json.dumps({'verify_cmds': ['x' * (66 * 1024)]}), encoding='utf-8')
    assert policy.load_project_merge_file(oversize) is None

    # 符号链接策略文件必须拒绝。
    link_ws = tmp_path / 'link-ws'
    link_ws.mkdir()
    outside = tmp_path / 'outside.json'
    outside.write_text('{"isolation_mode": "off"}', encoding='utf-8')
    (link_ws / policy.PROJECT_POLICY_FILENAME).symlink_to(outside)
    assert policy.load_project_merge_file(link_ws) is None


def test_normalize_workspace_policy_patch_and_limits():
    assert policy.normalize_workspace_policy_patch(None) == {}
    assert policy.normalize_workspace_policy_patch('bad') == {}
    patch = policy.normalize_workspace_policy_patch({
        'isolation_mode': 'auto',
        'conflict_policy': 'nonsense',
        'isolate_main_turns': 'yes',
        'extra_skip_dirs': ['a', 'a/', './b'],
        'include_dirs': ['c'],
        'extra_high_risk_patterns': ['billing/*'],
        'verify_cmds': ['pytest -q'],
    })
    assert patch == {
        'isolation_mode': 'auto_merge',
        'isolate_main_turns': True,
        'extra_skip_dirs': ['a', 'b'],
        'include_dirs': ['c'],
        'extra_high_risk_patterns': ['billing/*'],
        'verify_cmds': ['pytest -q'],
    }
    big = policy.normalize_workspace_policy_patch({
        'verify_cmds': [f'cmd {i}' for i in range(50)],
        'extra_high_risk_patterns': [f'p{i}/*' for i in range(150)],
        'extra_skip_dirs': [f'd{i}' for i in range(100)],
    })
    assert len(big['verify_cmds']) == policy.MAX_POLICY_VERIFY_CMDS
    assert len(big['extra_high_risk_patterns']) == policy.MAX_POLICY_HIGH_RISK_PATTERNS
    assert len(big['extra_skip_dirs']) == policy.MAX_POLICY_DIRS


def test_resolve_workspace_merge_policy_full_priority(tmp_path):
    ws = tmp_path / 'ws'
    ws.mkdir()
    resolved_ws = str(ws.resolve())

    # 1）默认值。
    default = policy.resolve_workspace_merge_policy(ws)
    assert default['workspace_dir'] == resolved_ws
    assert default['isolation_mode'] == 'auto_merge'
    assert default['conflict_policy'] == 'auto_last_intent'
    assert default['isolate_main_turns'] is True
    assert default['extra_skip_dirs'] == []
    assert default['include_dirs'] == []
    assert default['extra_high_risk_patterns'] == []
    assert default['verify_cmds'] == []
    assert default['source'] == 'default'
    assert default['has_db_override'] is False
    assert default['has_project_file'] is False
    assert default['is_hub_root'] is False

    # 2）ui_prefs 显式传入与从数据库读取均生效。
    prefs = {
        'subagent_isolation_mode': 'off',
        'subagent_conflict_policy': 'manual',
        'subagent_isolate_main_turns': False,
        'extra_skip_dirs': ['pref-tmp'],
    }
    from_prefs = policy.resolve_workspace_merge_policy(ws, ui_prefs=prefs)
    assert from_prefs['isolation_mode'] == 'off'
    assert from_prefs['conflict_policy'] == 'manual'
    assert from_prefs['isolate_main_turns'] is False
    assert from_prefs['extra_skip_dirs'] == ['pref-tmp']
    assert from_prefs['source'] == 'ui_prefs'

    db = RecordingDB()
    db.set_setting('ui_prefs', prefs)
    from_db_prefs = policy.resolve_workspace_merge_policy(ws, db=db)
    assert from_db_prefs['isolation_mode'] == 'off'
    assert from_db_prefs['source'] == 'ui_prefs'

    # 3）DB 项目覆盖优先于 ui_prefs。
    saved = policy.save_workspace_merge_policy(db, ws, {
        'isolation_mode': 'off',
        'conflict_policy': 'auto_compat_only',
        'extra_skip_dirs': ['db-tmp'],
        'verify_cmds': ['pytest -q'],
    })
    assert saved['isolation_mode'] == 'off'
    from_db = policy.resolve_workspace_merge_policy(ws, db=db, ui_prefs=prefs)
    assert from_db['isolation_mode'] == 'off'
    assert from_db['conflict_policy'] == 'auto_compat_only'
    assert from_db['extra_skip_dirs'] == ['db-tmp']
    assert from_db['verify_cmds'] == ['pytest -q']
    assert from_db['source'] == 'db'
    assert from_db['has_db_override'] is True
    assert from_db['has_project_file'] is False

    # 4）.crewdeck-merge.json 优先于 DB 覆盖与 ui_prefs。
    (ws / policy.PROJECT_POLICY_FILENAME).write_text(json.dumps({
        'isolation_mode': 'auto_merge',
        'conflict_policy': 'manual',
        'isolate_main_turns': False,
        'extra_skip_dirs': ['proj-tmp'],
        'extra_high_risk_patterns': ['billing/*'],
        'verify_cmds': ['make test'],
    }), encoding='utf-8')
    from_project = policy.resolve_workspace_merge_policy(ws, db=db, ui_prefs=prefs)
    assert from_project['isolation_mode'] == 'auto_merge'
    assert from_project['conflict_policy'] == 'manual'
    assert from_project['isolate_main_turns'] is False
    assert from_project['extra_skip_dirs'] == ['proj-tmp']
    assert from_project['extra_high_risk_patterns'] == ['billing/*']
    assert from_project['verify_cmds'] == ['make test']
    assert from_project['source'] == 'project_file'
    assert from_project['has_project_file'] is True
    assert from_project['has_db_override'] is True

    # 项目自定义高风险模式可直接叠加到冲突红线判定。
    high, reasons = wm.detect_high_risk_conflicts(
        ['billing/invoice.py'],
        extra_patterns=from_project['extra_high_risk_patterns'])
    assert high is True and any('billing/*' in reason for reason in reasons)

    # 5）显式参数优先于项目文件，其余字段仍沿用项目文件。
    explicit = policy.resolve_workspace_merge_policy(
        ws, db=db, ui_prefs=prefs,
        explicit_isolation_mode='off', explicit_conflict_policy='auto_compat_only')
    assert explicit['isolation_mode'] == 'off'
    assert explicit['conflict_policy'] == 'auto_compat_only'
    assert explicit['extra_skip_dirs'] == ['proj-tmp']
    assert explicit['verify_cmds'] == ['make test']
    assert explicit['source'] == 'explicit'

    # 6）DB 仅保存部分字段时，其余字段继续回落到 ui_prefs。
    ws2 = tmp_path / 'ws2'
    ws2.mkdir()
    policy.save_workspace_merge_policy(db, ws2, {'isolation_mode': 'off'})
    partial = policy.resolve_workspace_merge_policy(ws2, db=db, ui_prefs=prefs)
    assert partial['isolation_mode'] == 'off'
    assert partial['conflict_policy'] == 'manual'
    assert partial['extra_skip_dirs'] == ['pref-tmp']
    assert partial['source'] == 'db'


def test_save_list_delete_workspace_merge_policy_atomic_and_validation(tmp_path):
    db = RecordingDB()
    ws = tmp_path / 'ws'
    ws.mkdir()
    resolved_ws = str(ws.resolve())

    saved = policy.save_workspace_merge_policy(db, ws, {
        'isolation_mode': 'off',
        'conflict_policy': 'manual',
        'extra_skip_dirs': ['tmp/', 'tmp'],
        'extra_high_risk_patterns': ['billing/*'],
        'verify_cmds': ['pytest -q'],
    })
    assert db.atomic_calls == 1
    assert saved['workspace_dir'] == resolved_ws
    assert saved['isolation_mode'] == 'off'
    assert saved['conflict_policy'] == 'manual'
    assert saved['isolate_main_turns'] is True
    assert saved['extra_skip_dirs'] == ['tmp']
    assert saved['include_dirs'] == []
    assert saved['extra_high_risk_patterns'] == ['billing/*']
    assert saved['verify_cmds'] == ['pytest -q']

    listed = policy.list_workspace_merge_policies(db)
    assert set(listed) == {resolved_ws}
    assert listed[resolved_ws] == saved

    # 二次保存按补丁合并，旧字段保留并继续走原子写入。
    saved2 = policy.save_workspace_merge_policy(db, ws, {'include_dirs': ['data']})
    assert db.atomic_calls == 2
    assert saved2['isolation_mode'] == 'off'
    assert saved2['conflict_policy'] == 'manual'
    assert saved2['extra_skip_dirs'] == ['tmp']
    assert saved2['include_dirs'] == ['data']

    # 数量上限防止滥用。
    limited = policy.save_workspace_merge_policy(db, ws, {
        'verify_cmds': [f'cmd {i}' for i in range(50)],
        'extra_high_risk_patterns': [f'p{i}/*' for i in range(150)],
        'extra_skip_dirs': [f'd{i}' for i in range(100)],
    })
    assert len(limited['verify_cmds']) == policy.MAX_POLICY_VERIFY_CMDS
    assert len(limited['extra_high_risk_patterns']) == policy.MAX_POLICY_HIGH_RISK_PATTERNS
    assert len(limited['extra_skip_dirs']) == policy.MAX_POLICY_DIRS

    # 路径与字段校验：相对路径、越界目录、非法枚举均拒绝。
    with pytest.raises(ValueError):
        policy.save_workspace_merge_policy(db, 'relative/ws', {})
    with pytest.raises(ValueError):
        policy.save_workspace_merge_policy(db, '/', {})
    with pytest.raises(ValueError):
        policy.save_workspace_merge_policy(db, ws, {'isolation_mode': 'bad'})
    with pytest.raises(ValueError):
        policy.save_workspace_merge_policy(db, ws, {'conflict_policy': 'bad'})
    with pytest.raises(ValueError):
        policy.save_workspace_merge_policy(db, ws, {'extra_skip_dirs': ['../escape']})
    with pytest.raises(ValueError):
        policy.save_workspace_merge_policy(db, ws, {'extra_skip_dirs': ['/abs']})
    with pytest.raises(ValueError):
        policy.save_workspace_merge_policy(db, ws, {'verify_cmds': [123]})

    # 删除：首次命中返回 True，重复删除返回 False。
    assert policy.delete_workspace_merge_policy(db, ws) is True
    assert db.atomic_calls == 4
    assert policy.list_workspace_merge_policies(db) == {}
    assert policy.delete_workspace_merge_policy(db, ws) is False


def test_policy_persistence_with_real_database(tmp_path):
    """真实 SQLite 设置表上的原子保存、列表与删除闭环。"""
    db = HubDatabase(tmp_path / 'policy.db')
    try:
        ws = tmp_path / 'ws'
        ws.mkdir()
        resolved_ws = str(ws.resolve())
        policy.save_workspace_merge_policy(db, ws, {
            'isolation_mode': 'off',
            'conflict_policy': 'auto_compat_only',
            'isolate_main_turns': False,
            'extra_skip_dirs': ['generated'],
            'extra_high_risk_patterns': ['billing/*'],
            'verify_cmds': ['pytest -q'],
        })
        stored = db.get_setting(policy.WORKSPACE_MERGE_POLICIES_KEY)
        assert isinstance(stored, dict)
        assert resolved_ws in stored
        assert stored[resolved_ws]['isolation_mode'] == 'off'
        listed = policy.list_workspace_merge_policies(db)
        assert listed[resolved_ws]['conflict_policy'] == 'auto_compat_only'
        assert listed[resolved_ws]['extra_skip_dirs'] == ['generated']

        resolved = policy.resolve_workspace_merge_policy(ws, db=db)
        assert resolved['isolation_mode'] == 'off'
        assert resolved['conflict_policy'] == 'auto_compat_only'
        assert resolved['isolate_main_turns'] is False
        assert resolved['extra_high_risk_patterns'] == ['billing/*']
        assert resolved['has_db_override'] is True
        assert resolved['source'] == 'db'

        assert policy.delete_workspace_merge_policy(db, ws) is True
        assert policy.list_workspace_merge_policies(db) == {}
        assert policy.delete_workspace_merge_policy(db, ws) is False
    finally:
        db.close()
