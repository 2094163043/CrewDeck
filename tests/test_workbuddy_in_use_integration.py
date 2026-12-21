"""WorkBuddy 使用中自动签到接入的专项集成测试。

覆盖主对话运行器、独立子代理执行器与 API 装配三处接入点：
仅替换子进程边界与签到写入函数，不发起任何真实外网请求。
"""

from __future__ import annotations

import asyncio
import json
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from modules import cli_runners as cli
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import subagent_harness as harness
from modules import workbuddy_checkin
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.workbuddy_checkin import WorkBuddyCheckinManager

# 扩展账号使用 32 位十六进制，符合账号目录的严格校验规则。
ACCOUNT_ID = 'a' * 32


@pytest.fixture
def sandbox(tmp_path, monkeypatch):
    """隔离数据库、账号根目录与 HOME，保证测试不触碰真实环境。"""
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    # 子代理出口统一解析为直连，避免构造期探测外部出口。
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args, **kwargs: 'oracle_sg')
    work = tmp_path / 'workspace'
    work.mkdir()
    database = HubDatabase(tmp_path / 'data' / 'hub.db')
    try:
        yield SimpleNamespace(db=database, home=home, work=work, tmp=tmp_path)
    finally:
        database.close()


def _use_extension_account(db: HubDatabase, *, site: str = 'China') -> None:
    """登记一个非 default 的 WorkBuddy 扩展账号，并创建其账号目录。"""
    db.set_setting(ea.INDEX, {
        'workbuddy': {
            'active': ACCOUNT_ID,
            'items': [{'id': ACCOUNT_ID, 'name': '扩展账号', 'site': site}],
        },
    })
    (ea.ROOT / 'workbuddy' / ACCOUNT_ID).mkdir(parents=True, exist_ok=True)


def _fake_process(rc: int = 0):
    """构造轻量假进程：输出合法空流并立即以指定退出码结束。"""
    stdout = asyncio.StreamReader()
    stdout.feed_eof()
    stderr = asyncio.StreamReader()
    stderr.feed_eof()
    stdin = SimpleNamespace(
        write=lambda payload: None,
        drain=AsyncMock(),
        close=lambda: None,
        is_closing=lambda: False,
    )
    return SimpleNamespace(stdin=stdin, stdout=stdout, stderr=stderr,
                           wait=AsyncMock(return_value=rc), returncode=rc, pid=987654)


def _patch_main_runner(sandbox, monkeypatch, *, hook):
    """装配主对话运行器测试环境，只保留官方 WorkBuddy 直连路径。"""
    manager = cli.ThreadRunManager(sandbox.db, LocalExitProxyRouter())
    manager.on_engine_used_hook = hook
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(sandbox.home)}, None))
    monkeypatch.setattr(manager.exit_router, 'build_cli_env', lambda env, *args, **kwargs: env)
    monkeypatch.setattr(cli.gb, 'provider_for_engine', lambda *args, **kwargs: None)
    monkeypatch.setattr(cli.gb, 'local_provider_for_default', lambda *args, **kwargs: None)
    monkeypatch.setattr(cli.gb, 'local_gateway', lambda *args, **kwargs: False)
    monkeypatch.setattr(cli.gb, 'configure_env', lambda db, engine, env, model: model)
    # 假进程需在事件循环内构造 StreamReader，避免跨循环复用已关闭的 loop。
    monkeypatch.setattr(asyncio, 'create_subprocess_exec',
                        AsyncMock(side_effect=lambda *args, **kwargs: _fake_process()))
    return manager


def _run_main_once(manager, sandbox, *, engine: str = 'workbuddy'):
    """执行一次主对话 CLI 调用，事件循环内完成整个流程。"""
    return asyncio.run(manager._execute_cli_once(
        thread_id='thread-wb-in-use', assistant_msg_id=None, engine=engine,
        prompt_to_send='核对 WorkBuddy 使用中签到接入', workspace_dir=str(sandbox.work),
        model='', effort='', permission_mode='auto', effective_exit='oracle_sg',
        resume_session_id=None, exit_ip='', progress=lambda: None,
    ))


@pytest.mark.parametrize('extended', [False, True], ids=['default', 'extended'])
def test_main_runner_notifies_actual_bound_account(sandbox, monkeypatch, extended):
    """官方 WorkBuddy 启动后按实际绑定账号触发一次使用中签到钩子。"""
    if extended:
        _use_extension_account(sandbox.db)
    hook = Mock()
    manager = _patch_main_runner(sandbox, monkeypatch, hook=hook)

    acc, rc, error = _run_main_once(manager, sandbox)

    assert rc == 0 and error == ''
    expected = ACCOUNT_ID if extended else ea.DEFAULT
    hook.assert_called_once_with('workbuddy', expected)


def test_main_runner_international_notifies_engine_used_hook(sandbox, monkeypatch):
    """国际站官方主对话拉起后同样按实际账号触发使用中签到钩子。"""
    _use_extension_account(sandbox.db, site='International')
    hook = Mock()
    manager = _patch_main_runner(sandbox, monkeypatch, hook=hook)

    acc, rc, error = _run_main_once(manager, sandbox, engine='workbuddy_intl')

    assert rc == 0 and error == ''
    hook.assert_called_once_with('workbuddy_intl', ACCOUNT_ID)


@pytest.mark.parametrize('mode', ['gateway', 'local'], ids=['custom_gateway', 'local_gateway'])
def test_main_runner_skips_notify_when_gateway_bound(sandbox, monkeypatch, mode):
    """绑定自定义网关或本地网关时不得触发官方账号签到钩子。"""
    _use_extension_account(sandbox.db)
    hook = Mock()
    manager = _patch_main_runner(sandbox, monkeypatch, hook=hook)
    if mode == 'gateway':
        provider = {'id': 'prov-test', 'name': '测试网关', 'cost_multiplier': 1.0,
                    'base_url': 'https://gateway.example', 'models': []}
        monkeypatch.setattr(cli.gb, 'provider_for_engine', lambda *args, **kwargs: provider)
        monkeypatch.setattr(cli.gb, 'resolve_raw_model', lambda db, engine, model: model)
        monkeypatch.setattr(cli.gb, 'billing_fields', lambda *args, **kwargs: {'billing_provider_id': 'prov-test'})
        monkeypatch.setattr(cli, 'provider_budget_error', lambda *args, **kwargs: '')
        monkeypatch.setattr(cli, 'LiveBudgetGuard', lambda *args, **kwargs: SimpleNamespace(check=lambda **kw: ''))
    else:
        monkeypatch.setattr(cli.gb, 'local_gateway', lambda *args, **kwargs: True)

    acc, rc, error = _run_main_once(manager, sandbox)

    assert rc == 0 and error == ''
    hook.assert_not_called()


def test_main_runner_hook_error_does_not_block_turn(sandbox, monkeypatch):
    """签到钩子抛出异常时必须被静默吞掉，主对话仍以成功结束。"""
    _use_extension_account(sandbox.db)
    hook = Mock(side_effect=RuntimeError('签到钩子故障'))
    manager = _patch_main_runner(sandbox, monkeypatch, hook=hook)

    acc, rc, error = _run_main_once(manager, sandbox)

    assert rc == 0 and error == ''
    hook.assert_called_once_with('workbuddy', ACCOUNT_ID)


def test_notify_engine_used_falls_back_to_local_record(sandbox, monkeypatch):
    """未注入钩子时回退调用签到模块的账号使用登记函数。"""
    manager = cli.ThreadRunManager(sandbox.db, LocalExitProxyRouter())
    assert manager.on_engine_used_hook is None
    record = Mock(return_value=True)
    monkeypatch.setattr(workbuddy_checkin, 'record_workbuddy_account_usage', record)

    manager._notify_engine_used('workbuddy', ACCOUNT_ID)

    record.assert_called_once_with(sandbox.db, ACCOUNT_ID, engine='workbuddy')

    record.reset_mock()
    manager._notify_engine_used('workbuddy_intl', ACCOUNT_ID)
    record.assert_called_once_with(sandbox.db, ACCOUNT_ID, engine='workbuddy_intl')

    record.reset_mock()
    manager._notify_engine_used('codex', ACCOUNT_ID)
    record.assert_not_called()


def _patch_subagent_base(sandbox, monkeypatch):
    """装配独立子代理执行环境，保留真实落库与快照逻辑。"""
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(sandbox.home)}, None))
    monkeypatch.setattr(harness.cli, 'build_cli_command',
                        lambda *args, **kwargs: ([sys.executable, '-c', 'pass'], None))
    monkeypatch.setattr(harness.gb, 'provider_for_engine', lambda *args, **kwargs: None)
    monkeypatch.setattr(harness.gb, 'local_provider_for_default', lambda *args, **kwargs: None)
    monkeypatch.setattr(harness.gb, 'local_gateway', lambda *args, **kwargs: False)
    monkeypatch.setattr(harness.gb, 'configure_env', lambda db, engine, env, model: model)
    monkeypatch.setattr(harness.providers, 'provider_budget_error', lambda *args, **kwargs: '')
    # 同上：假进程必须在事件循环内构造。
    monkeypatch.setattr(asyncio, 'create_subprocess_exec',
                        AsyncMock(side_effect=lambda *args, **kwargs: _fake_process()))
    record = Mock(return_value=True)
    monkeypatch.setattr(workbuddy_checkin, 'record_workbuddy_account_usage', record)
    return record


def _run_subagent(sandbox, *, run_id: str, engine: str = 'workbuddy'):
    """以只读核验模式执行一次独立子代理，避免写锁与工作区写入。"""
    return asyncio.run(harness.run_harness_subagent(
        engine, '核对使用中签到接入', str(sandbox.work), db=sandbox.db,
        timeout_sec=60, run_id=run_id, account=ACCOUNT_ID, read_only=True,
    ))


@pytest.mark.parametrize('engine', ['workbuddy', 'workbuddy_intl'])
def test_subagent_records_usage_with_writable_db_and_account(sandbox, monkeypatch, engine):
    """官方 WorkBuddy 双站子代理拉起进程后按最终生效账号与引擎登记使用信号。"""
    _use_extension_account(sandbox.db, site='International' if engine == 'workbuddy_intl' else 'China')
    record = _patch_subagent_base(sandbox, monkeypatch)

    result = _run_subagent(sandbox, run_id=f'sa_wb_in_use_{engine}', engine=engine)

    assert result['ok'] is True, result
    assert result['harness'] == engine
    record.assert_called_once_with(sandbox.db, ACCOUNT_ID, engine=engine)
    # 传入的必须是可写主库，账号为最终生效的扩展账号。
    assert getattr(sandbox.db, 'read_only', False) is False


@pytest.mark.parametrize('mode', ['gateway', 'local', 'local_provider'],
                         ids=['custom_gateway', 'local_gateway', 'local_provider'])
def test_subagent_skips_usage_record_when_gateway_bound(sandbox, monkeypatch, mode):
    """子代理绑定自定义网关、本地网关或本地渠道时跳过官方账号使用登记。"""
    _use_extension_account(sandbox.db)
    record = _patch_subagent_base(sandbox, monkeypatch)
    if mode == 'gateway':
        provider = {'id': 'prov-test', 'name': '测试网关', 'cost_multiplier': 1.0,
                    'base_url': 'https://gateway.example', 'models': []}
        monkeypatch.setattr(harness.gb, 'provider_for_engine', lambda *args, **kwargs: provider)
        monkeypatch.setattr(harness.gb, 'resolve_raw_model', lambda db, engine, model: model)
        monkeypatch.setattr(harness.gb, 'cli_model', lambda engine, row, raw: raw)
        monkeypatch.setattr(harness.gb, 'binding', lambda *args, **kwargs: {'name': '测试网关'})
        monkeypatch.setattr(harness.gb, 'billing_fields', lambda *args, **kwargs: {'billing_provider_id': 'prov-test'})
        monkeypatch.setattr(harness.gb, 'effective_exit', lambda *args, **kwargs: 'oracle_sg')
    elif mode == 'local':
        monkeypatch.setattr(harness.gb, 'local_gateway', lambda *args, **kwargs: True)
    else:
        provider = {'id': 'local-provider', 'name': '本机渠道', 'cost_multiplier': 1.0,
                    'local_model': 'workbuddy-local'}
        monkeypatch.setattr(harness.gb, 'local_provider_for_default', lambda *args, **kwargs: provider)
        monkeypatch.setattr(harness.gb, 'local_billing_fields',
                            lambda *args, **kwargs: {'billing_provider_id': 'local-provider'})

    result = _run_subagent(sandbox, run_id=f'sa_wb_skip_{mode}')

    assert result['ok'] is True, result
    record.assert_not_called()


def test_build_api_app_binds_engine_used_hook_when_missing(sandbox):
    """未显式绑定钩子时，构建 API 应用应自动接到签到管理器的使用钩子。"""
    runner = cli.ThreadRunManager(sandbox.db, LocalExitProxyRouter())
    assert runner.on_engine_used_hook is None
    checkin_mgr = WorkBuddyCheckinManager(sandbox.db, runner.exit_router)

    build_api_app(sandbox.db, runner.exit_router, runner, wb_checkin=checkin_mgr)

    assert runner.on_engine_used_hook == checkin_mgr.on_engine_used
    assert runner.on_engine_used_hook.__self__ is checkin_mgr
    assert runner.on_engine_used_hook.__func__ is WorkBuddyCheckinManager.on_engine_used


def test_build_api_app_keeps_explicit_engine_used_hook(sandbox):
    """已显式绑定的使用钩子不得被装配流程覆盖。"""
    runner = cli.ThreadRunManager(sandbox.db, LocalExitProxyRouter())
    sentinel = Mock()
    runner.on_engine_used_hook = sentinel
    checkin_mgr = WorkBuddyCheckinManager(sandbox.db, runner.exit_router)

    build_api_app(sandbox.db, runner.exit_router, runner, wb_checkin=checkin_mgr)

    assert runner.on_engine_used_hook is sentinel


def _closure_value(fn, name: str):
    """按自由变量名取出闭包单元的值，用于观察装配内部缓存。"""
    pairs = zip(fn.__code__.co_freevars, fn.__closure__ or ())
    for var_name, cell in pairs:
        if var_name == name:
            return cell.cell_contents
    raise AssertionError(f'未找到闭包变量：{name}')


@pytest.mark.parametrize('explicit_engine', [False, True], ids=['inferred_site', 'explicit_engine'])
def test_checkin_claimed_wraps_chain_and_invalidates_quota_caches(sandbox, monkeypatch, explicit_engine):
    """国际站签到成功需保留原回调链，并定向失效国际站配额缓存。"""
    _use_extension_account(sandbox.db, site='International')
    auth_dir = ea.home('workbuddy', ACCOUNT_ID, sandbox.home) / '.codebuddy'
    auth_dir.mkdir(parents=True, exist_ok=True)
    (auth_dir / 'auth.json').write_text(json.dumps({
        'auth': {'accessToken': 'test-token', 'domain': 'www.codebuddy.ai'},
        'account': {'uid': 'u-intl'},
    }), encoding='utf-8')
    runner = cli.ThreadRunManager(sandbox.db, LocalExitProxyRouter())
    checkin_mgr = WorkBuddyCheckinManager(sandbox.db, runner.exit_router)
    original = Mock()
    checkin_mgr.on_checkin_claimed = original

    build_api_app(sandbox.db, runner.exit_router, runner, wb_checkin=checkin_mgr)

    wrapper = checkin_mgr.on_checkin_claimed
    assert callable(wrapper) and wrapper is not original
    inspector = runner.quota_inspector
    invalidate = Mock()
    monkeypatch.setattr(inspector, 'invalidate_cache', invalidate)
    # 通过闭包拿到装配内部的多账号配额缓存，验证按引擎定向失效。
    invalidate_cache_fn = _closure_value(wrapper, 'invalidate_account_quota_cache')
    quota_cache = _closure_value(invalidate_cache_fn, 'multi_account_quotas_cache')
    quota_cache[('workbuddy', (), 'default')] = (0.0, [])
    quota_cache[('workbuddy_intl', (), 'default')] = (0.0, [])
    quota_cache[('agy', (), 'default')] = (0.0, [])

    args = (ACCOUNT_ID, 'workbuddy_intl') if explicit_engine else (ACCOUNT_ID,)
    wrapper(*args)

    original.assert_called_once_with(*args)
    invalidate.assert_called_once_with()
    assert ('workbuddy_intl', (), 'default') not in quota_cache
    assert ('workbuddy', (), 'default') in quota_cache
    assert ('agy', (), 'default') in quota_cache
