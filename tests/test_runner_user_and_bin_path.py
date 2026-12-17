"""运行用户可配置（HUB_RUN_AS_USER）与应用 bin/ 目录加入引擎 PATH 的回归测试。"""
import os
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest

from modules import cli_platform, cli_runners
from modules import config as hub_config

pytestmark = pytest.mark.skipif(os.name == 'nt', reason='仅覆盖 POSIX 服务器模式')
REPO_ROOT = Path(__file__).resolve().parents[1]


def _fake_pw(name, home):
    return SimpleNamespace(pw_name=name, pw_dir=str(home), pw_uid=os.getuid(), pw_gid=os.getgid())


def test_runner_user_defaults_to_crewdeck(monkeypatch):
    monkeypatch.delenv('HUB_RUN_AS_USER', raising=False)
    assert hub_config.get_runner_user_name() == hub_config.DEFAULT_RUNNER_USER == 'crewdeck'


def test_runner_user_follows_env_and_blank_disables(monkeypatch, tmp_path):
    monkeypatch.setattr(hub_config.pwd, 'getpwnam',
                        lambda name: _fake_pw(name, tmp_path) if name == 'crewdeck' else (_ for _ in ()).throw(KeyError(name)))
    monkeypatch.setenv('HUB_RUN_AS_USER', ' crewdeck ')
    assert hub_config.get_runner_pw().pw_name == 'crewdeck'
    monkeypatch.setenv('HUB_RUN_AS_USER', 'nobody-here')
    assert hub_config.get_runner_pw() is None
    monkeypatch.setenv('HUB_RUN_AS_USER', '')
    assert hub_config.get_runner_user_name() == '' and hub_config.get_runner_pw() is None


def test_runner_env_uses_configured_user(monkeypatch, tmp_path):
    monkeypatch.setenv('HUB_RUN_AS_USER', 'crewdeck')
    monkeypatch.setattr(hub_config, 'is_desktop_local_mode', lambda: False)
    monkeypatch.setattr(hub_config.pwd, 'getpwnam', lambda name: _fake_pw(name, tmp_path))
    env, preexec = cli_runners.get_runner_user_env()
    assert env['USER'] == env['LOGNAME'] == 'crewdeck'
    assert env['HOME'] == str(tmp_path)
    assert preexec is not None


def test_runner_env_appends_app_bin_after_system_dirs(monkeypatch):
    monkeypatch.setattr(hub_config, 'APP_ROOT', REPO_ROOT)
    app_bin = str(REPO_ROOT / 'bin')
    env = cli_platform.ensure_runner_env({'PATH': '/opt/first/bin'}, default_home='/tmp')
    parts = env['PATH'].split(os.pathsep)
    assert parts[0] == '/opt/first/bin'
    assert parts[-1] == app_bin and parts.count(app_bin) == 1
    # 二次补全不重复追加。
    again = cli_platform.ensure_runner_env(env, default_home='/tmp')['PATH'].split(os.pathsep)
    assert again.count(app_bin) == 1


def test_subagent_command_resolvable_without_system_install(monkeypatch):
    monkeypatch.setattr(hub_config, 'APP_ROOT', REPO_ROOT)
    env = cli_platform.ensure_runner_env({'PATH': ''}, default_home='/tmp')
    # 去掉系统目录，模拟从 GitHub 下载、未把 tailai-subagent 装进系统路径的机器。
    path = os.pathsep.join(p for p in env['PATH'].split(os.pathsep) if p == str(REPO_ROOT / 'bin'))
    assert shutil.which('tailai-subagent', path=path) == str(REPO_ROOT / 'bin' / 'tailai-subagent')


def test_missing_app_bin_is_skipped(monkeypatch, tmp_path):
    monkeypatch.setattr(hub_config, 'APP_ROOT', tmp_path)
    env = cli_platform.ensure_runner_env({'PATH': '/opt/first/bin'}, default_home='/tmp')
    assert str(tmp_path / 'bin') not in env['PATH'].split(os.pathsep)
