"""并发加速相关回归：临时目录选择、环境清理与蓝绿脚本快速编译。"""
import os
import shutil
import subprocess
import tempfile
from configparser import ConfigParser
from pathlib import Path

import conftest


def _script_path():
    return conftest.project / 'scripts' / 'bluegreen_deploy.sh'


def test_default_uses_system_tmpdir(monkeypatch):
    """未显式配置时默认使用系统临时目录，兼容 local_media 的 /tmp 白名单。"""
    monkeypatch.delenv('TAILAI_TEST_TMPDIR', raising=False)
    assert conftest._pick_test_tmp_base() == tempfile.gettempdir()


def test_explicit_tmpdir_and_pid_isolation(monkeypatch, tmp_path):
    """显式 TAILAI_TEST_TMPDIR 优先生效，缺失父目录会自动创建且目录名带 PID 前缀。"""
    explicit = tmp_path / 'missing' / 'nested'
    monkeypatch.setenv('TAILAI_TEST_TMPDIR', str(explicit))
    assert conftest._pick_test_tmp_base() == str(explicit)
    root = Path(conftest._make_isolated_root(explicit))
    try:
        assert root.parent == explicit
        assert root.name.startswith(f'tailai-tests-{os.getpid()}-')
        assert root.is_dir()
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_clean_env_covers_turn_and_delegate(monkeypatch):
    """清理列表必须覆盖 TAILAI_TURN_ 与 TAILAI_DELEGATE_ 前缀注入变量。"""
    assert 'TAILAI_TURN_' in conftest._CLEAN_PREFIXES
    assert 'TAILAI_DELEGATE_' in conftest._CLEAN_PREFIXES
    monkeypatch.setenv('TAILAI_TURN_CTX_FILE', '/tmp/ctx.json')
    monkeypatch.setenv('TAILAI_TURN_TOKEN', 'token')
    monkeypatch.setenv('TAILAI_DELEGATE_QUEUE', 'queue')
    monkeypatch.setenv('TAILAI_KEEP_ME', 'keep')
    conftest._clean_env()
    assert 'TAILAI_TURN_CTX_FILE' not in os.environ
    assert 'TAILAI_TURN_TOKEN' not in os.environ
    assert 'TAILAI_DELEGATE_QUEUE' not in os.environ
    # 不在前缀列表中的变量必须保留，避免误删。
    assert os.environ['TAILAI_KEEP_ME'] == 'keep'


def test_pytest_ini_keeps_portable_defaults():
    """开源仓不强制本机并行参数，保留标准 testpaths 配置。"""
    cfg = ConfigParser()
    cfg.read(conftest.project / 'pytest.ini', encoding='utf-8')
    assert cfg['pytest']['testpaths'].strip() == 'tests'


def test_bluegreen_compile_uses_all_cores():
    """蓝绿脚本的 compileall 必须带 -j 0 以吃满全部 CPU 核。"""
    text = _script_path().read_text(encoding='utf-8')
    assert 'compileall -q -j 0 app.py router.py modules/' in text


def test_bluegreen_script_syntax_ok():
    """蓝绿脚本必须通过 bash -n 语法检查。"""
    proc = subprocess.run(
        ['bash', '-n', str(_script_path())],
        capture_output=True, text=True,
    )
    assert proc.returncode == 0, proc.stderr
