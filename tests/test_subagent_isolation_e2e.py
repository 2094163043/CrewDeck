"""隔离并行写、短锁三方融合、独立新 AI 冲突裁决与一键回退端到端测试。"""

from __future__ import annotations

import asyncio
import base64
import json
import os
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from modules import account_failover as af
from modules import cli_runners as cli
from modules import engine_accounts as ea
from modules import subagent_harness as harness
from modules import subagent_snapshot as snapshot
from modules import workspace_merge
from modules.db import HubDatabase

_VERDICT_TEMPLATE = (
    '已完成冲突融合。\n```json\n'
    '{"decision": "%s", "rationale": "%s", "confidence": "%s"}\n```'
)


def _verdict(decision: str, rationale: str, confidence: str = 'high') -> str:
    """生成独立新 AI 裁判的标准裁决 JSON 文本。"""
    return _VERDICT_TEMPLATE % (decision, rationale, confidence)


def _fake_proc(text: str) -> SimpleNamespace:
    """构造 codex JSON 事件流的伪造子进程句柄。"""
    stdout = asyncio.StreamReader()
    frames = [{'type': 'item.completed', 'item': {'type': 'agent_message', 'text': text}}]
    for frame in frames:
        stdout.feed_data((json.dumps(frame, ensure_ascii=False) + '\n').encode('utf-8'))
    stdout.feed_eof()
    stderr = asyncio.StreamReader()
    stderr.feed_eof()
    return SimpleNamespace(
        stdin=Mock(drain=AsyncMock()),
        stdout=stdout,
        stderr=stderr,
        wait=AsyncMock(return_value=0),
        returncode=None,
        pid=0,
    )


def _prompt_from_cmd(cmd) -> str:
    """从伪造命令行参数还原完整提示词，便于测试按任务路由。"""
    for arg in cmd:
        if isinstance(arg, str) and arg.startswith('--test-prompt='):
            token = arg.split('=', 1)[1]
            return base64.urlsafe_b64decode(token.encode('ascii')).decode('utf-8')
    return ''


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """隔离账号、环境变量与数据库，使用真实隔离/融合模块与伪造子进程。"""
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_PARENT_', 'TAILAI_SUBAGENT_', 'TAILAI_DEFAULT_SUBAGENT',
                            'TAILAI_DELEGATE_')):
            monkeypatch.delenv(key)
    monkeypatch.delenv('TAILAI_THREAD_ID', raising=False)
    monkeypatch.delenv('TAILAI_MESSAGE_ID', raising=False)
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
    ws = tmp_path / 'work'
    ws.mkdir()
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *args, **kwargs: True)
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
    monkeypatch.setattr(af, 'maybe_pre_switch_account', AsyncMock(return_value=None))
    monkeypatch.setattr(harness, 'keepalive_mod', None, raising=False)
    monkeypatch.setattr(harness, '_stop_group', AsyncMock())
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args, **kwargs: 'oracle_sg')
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    monkeypatch.setattr(harness.cli, 'local_rules_text', lambda *args, **kwargs: '')
    monkeypatch.setattr(harness.wb, 'turn_credits', lambda *args, **kwargs: None)
    original_build = cli.build_cli_command

    def wrapped_build(engine, prompt, workspace_dir, *args, **kwargs):
        cmd, payload = original_build(engine, prompt, workspace_dir, *args, **kwargs)
        token = base64.urlsafe_b64encode(prompt.encode('utf-8')).decode('ascii')
        return [*cmd, f'--test-prompt={token}'], payload

    monkeypatch.setattr(cli, 'build_cli_command', wrapped_build)
    with closing(HubDatabase(tmp_path / 'data' / 'hub.db')) as db:
        monkeypatch.setattr(harness, 'DB_PATH', db.db_path)
        yield SimpleNamespace(ws=ws, db=db, home=home, tmp=tmp_path)


def _install_spawner(monkeypatch, handler):
    """安装可路由提示词的伪造子进程启动器，并记录每次启动信息。"""
    calls: list[dict] = []

    async def spawn(*cmd, cwd=None, env=None, **_kwargs):
        prompt = _prompt_from_cmd(cmd)
        cwd_path = Path(str(cwd)).resolve()
        entry = dict(prompt=prompt, cwd=str(cwd_path), env=dict(env or {}))
        calls.append(entry)
        text = await handler(prompt, cwd_path, entry)
        return _fake_proc(text)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', spawn)
    return calls


def _run(hub, task: str, **kwargs):
    """同步执行一次写模式子代理。"""
    options = dict(db=hub.db, subagent_depth=0, timeout_sec=20)
    options.update(kwargs)
    return asyncio.run(harness.run_harness_subagent(
        'codex', task, str(hub.ws), permission_mode='auto', **options))


def _write_shared(ws: Path, text: str) -> None:
    (ws / 'shared.txt').write_text(text, encoding='utf-8')


def test_parallel_isolated_writes_clean_merge_without_lock_wait(hub, monkeypatch):
    """两个并行写子任务在非 Git 目录修改同一文件不同区域，零等锁无损自动融合。"""
    _write_shared(hub.ws, 'line1\nline2\nline3\nline4\nline5\n')
    barrier = asyncio.Event()
    arrived = []

    async def handler(prompt, cwd, entry):
        if 'TASK-A' in prompt:
            arrived.append('A')
            if len(arrived) >= 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), 3)
            target = cwd / 'shared.txt'
            target.write_text(target.read_text(encoding='utf-8').replace('line1', 'line1-A'),
                              encoding='utf-8')
            return '甲任务完成'
        if 'TASK-B' in prompt:
            arrived.append('B')
            if len(arrived) >= 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), 3)
            target = cwd / 'shared.txt'
            target.write_text(target.read_text(encoding='utf-8').replace('line5', 'line5-B'),
                              encoding='utf-8')
            return '乙任务完成'
        raise AssertionError(f'未预期的子进程提示词：{prompt[:120]}')

    calls = _install_spawner(monkeypatch, handler)

    async def run_both():
        return await asyncio.gather(
            harness.run_harness_subagent(
                'codex', 'TASK-A 修改 shared.txt 第一行', str(hub.ws), permission_mode='auto',
                db=hub.db, subagent_depth=0, timeout_sec=20, run_id='sa_iso_a'),
            harness.run_harness_subagent(
                'codex', 'TASK-B 修改 shared.txt 最后一行', str(hub.ws), permission_mode='auto',
                db=hub.db, subagent_depth=0, timeout_sec=20, run_id='sa_iso_b'),
        )

    result_a, result_b = asyncio.run(run_both())
    assert result_a['ok'] and result_b['ok'], (result_a.get('error'), result_b.get('error'))
    assert result_a['isolation_mode'] == 'copy' and result_b['isolation_mode'] == 'copy'
    assert result_a['merge_status'] == 'clean_merged'
    assert result_b['merge_status'] == 'clean_merged'
    assert result_a['merge_id'] and result_b['merge_id'] and result_a['merge_id'] != result_b['merge_id']
    assert '排队等锁' not in result_a['routing_reason']
    assert '排队等锁' not in result_b['routing_reason']
    assert '隔离副本' in result_a['routing_reason']
    assert len(calls) == 2
    sandbox_dirs = {entry['cwd'] for entry in calls}
    assert len(sandbox_dirs) == 2 and str(hub.ws.resolve()) not in sandbox_dirs
    merged_text = (hub.ws / 'shared.txt').read_text(encoding='utf-8')
    assert 'line1-A' in merged_text and 'line5-B' in merged_text
    for run_id in ('sa_iso_a', 'sa_iso_b'):
        record = hub.db.get_latest_merge_for_run(run_id)
        assert record and record['status'] == 'clean_merged'
        assert record['merged_files'] and record['merged_files'][0]['path'] == 'shared.txt'
        assert '排队等锁' not in (hub.db.get_subagent_run(run_id) or {}).get('routing_reason', '')
    assert snapshot.inspect_workspace_lock_conflicts(
        str(hub.ws), snapshot.default_storage_root('subagent_locks', hub.db, str(hub.ws))) == []


def test_same_line_conflict_ai_arbiter_merge_revert_and_switch(hub, monkeypatch):
    """同文件同行冲突触发独立新 AI 裁决并原子合入，随后可一键改选与回滚。"""
    _write_shared(hub.ws, 'alpha\nbeta\ngamma\n')
    barrier = asyncio.Event()
    arrived = []

    async def handler(prompt, cwd, entry):
        if '独立合并裁判' in prompt:
            # 裁判在临时合并沙箱里解决冲突标记，并返回标准裁决 JSON。
            assert cwd != hub.ws.resolve()
            target = cwd / 'shared.txt'
            content = target.read_text(encoding='utf-8')
            assert '<<<<<<<' in content and '>>>>>>>' in content
            target.write_text('alpha\nbeta-合并\ngamma\n', encoding='utf-8')
            return _verdict('merged_both', '双方改动同一行，按独立裁判结论融合为 beta-合并')
        if 'TASK-C1' in prompt:
            arrived.append('C1')
            if len(arrived) >= 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), 3)
            (cwd / 'shared.txt').write_text('alpha\nbeta-甲\ngamma\n', encoding='utf-8')
            return '甲完成'
        if 'TASK-C2' in prompt:
            arrived.append('C2')
            if len(arrived) >= 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), 3)
            # 等先完成方合入主目录后再结束，确保形成真实三方冲突。
            main_file = hub.ws / 'shared.txt'
            for _ in range(600):
                if 'beta-甲' in main_file.read_text(encoding='utf-8'):
                    break
                await asyncio.sleep(0.01)
            else:
                raise AssertionError('先完成方未及时合入主目录')
            (cwd / 'shared.txt').write_text('alpha\nbeta-乙\ngamma\n', encoding='utf-8')
            return '乙完成'
        raise AssertionError(f'未预期的子进程提示词：{prompt[:120]}')

    calls = _install_spawner(monkeypatch, handler)

    async def run_both():
        return await asyncio.gather(
            harness.run_harness_subagent(
                'codex', 'TASK-C1 修改 shared.txt 第二行', str(hub.ws), permission_mode='auto',
                db=hub.db, subagent_depth=0, timeout_sec=20, run_id='sa_conflict_1'),
            harness.run_harness_subagent(
                'codex', 'TASK-C2 修改 shared.txt 第二行', str(hub.ws), permission_mode='auto',
                db=hub.db, subagent_depth=0, timeout_sec=20, run_id='sa_conflict_2'),
        )

    result_1, result_2 = asyncio.run(run_both())
    results = {result_1['run_id']: result_1, result_2['run_id']: result_2}
    merged_result = results['sa_conflict_1'] if results['sa_conflict_1']['merge_status'] == 'arbiter_merged' \
        else results['sa_conflict_2']
    assert merged_result['merge_status'] == 'arbiter_merged'
    assert merged_result['arbiter_decision'] == 'merged_both'
    assert '独立裁判结论' in merged_result['arbiter_rationale']
    assert merged_result['merge_id']
    assert '【隔离融合】' in merged_result['formatted_report']
    assert (hub.ws / 'shared.txt').read_text(encoding='utf-8') == 'alpha\nbeta-合并\ngamma\n'
    arbiter_calls = [entry for entry in calls if '独立合并裁判' in entry['prompt']]
    assert len(arbiter_calls) == 1
    record = hub.db.get_subagent_merge_record(merged_result['merge_id'])
    assert record and record['status'] == 'arbiter_merged'
    assert record['arbiter_decision'] == 'merged_both'
    assert record['arbiter_model']
    assert record['verify_passed'] is True
    assert record['conflict_files'] == []
    assert record['merged_files'][0]['path'] == 'shared.txt'
    # 内存记录带完整清单，可直接驱动改选与回滚事务。
    full_record = merged_result['merge_record']
    assert full_record['theirs_manifest'] and full_record['pre_manifest']

    switched = workspace_merge.switch_merge_side(str(hub.ws), full_record, 'theirs')
    assert switched['ok'] is True and switched['side'] == 'theirs'
    assert (hub.ws / 'shared.txt').read_text(encoding='utf-8') == 'alpha\nbeta-乙\ngamma\n'
    switched_record = dict(full_record, merged_files=switched['merged_files'],
                           post_merge_hashes=switched['post_merge_hashes'])
    reverted = workspace_merge.revert_merge_transaction(str(hub.ws), switched_record)
    assert reverted['ok'] is True and reverted['reverted'] is True
    assert (hub.ws / 'shared.txt').read_text(encoding='utf-8') == 'alpha\nbeta-甲\ngamma\n'


def _run_high_risk_conflict(hub, monkeypatch, *, tag: str):
    """构造高风险迁移文件同行冲突并返回（子任务结果、合并记录、子进程调用列表）。"""
    (hub.ws / 'migrations').mkdir(exist_ok=True)
    sql_path = hub.ws / 'migrations' / '001.sql'
    sql_path.write_text('CREATE TABLE t (id INT);\n', encoding='utf-8')
    barrier = asyncio.Event()
    arrived = []

    async def handler(prompt, cwd, entry):
        if '独立合并裁判' in prompt:
            raise AssertionError('高风险冲突不得拉起自动裁决 AI')
        if f'{tag}-A' in prompt:
            arrived.append('A')
            if len(arrived) >= 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), 3)
            (cwd / 'migrations' / '001.sql').write_text(
                'CREATE TABLE t (id INT, a TEXT);\n', encoding='utf-8')
            return '迁移甲完成'
        if f'{tag}-B' in prompt:
            arrived.append('B')
            if len(arrived) >= 2:
                barrier.set()
            await asyncio.wait_for(barrier.wait(), 3)
            main_sql = sql_path
            for _ in range(600):
                if 'a TEXT' in main_sql.read_text(encoding='utf-8'):
                    break
                await asyncio.sleep(0.01)
            else:
                raise AssertionError('先完成方未及时合入迁移文件')
            (cwd / 'migrations' / '001.sql').write_text(
                'CREATE TABLE t (id INT, b TEXT);\n', encoding='utf-8')
            return '迁移乙完成'
        raise AssertionError(f'未预期的子进程提示词：{prompt[:120]}')

    calls = _install_spawner(monkeypatch, handler)

    async def run_both():
        return await asyncio.gather(
            harness.run_harness_subagent(
                'codex', f'{tag}-A 修改迁移文件', str(hub.ws), permission_mode='auto',
                db=hub.db, subagent_depth=0, timeout_sec=20, run_id=f'sa_{tag}_a'),
            harness.run_harness_subagent(
                'codex', f'{tag}-B 修改迁移文件', str(hub.ws), permission_mode='auto',
                db=hub.db, subagent_depth=0, timeout_sec=20, run_id=f'sa_{tag}_b'),
        )

    result_a, result_b = asyncio.run(run_both())
    results = [result_a, result_b]
    pending = next(item for item in results if item.get('merge_status') == 'conflict_pending')
    return pending, calls, sql_path


def test_high_risk_conflict_auto_stop_loss_keeps_main_workspace_clean(hub, monkeypatch):
    """高风险迁移文件冲突自动止损为 conflict_pending，绝不污染主目录。"""
    pending, calls, sql_path = _run_high_risk_conflict(hub, monkeypatch, tag='RISK')
    assert pending['merge_status'] == 'conflict_pending'
    assert pending['merge_id']
    assert pending['merge_high_risk_reasons']
    assert '【隔离融合】' in pending['formatted_report']
    assert '状态=conflict_pending' in pending['formatted_report']
    # 主目录仍保持先合入方内容，未写入冲突标记或后合入方改动。
    assert sql_path.read_text(encoding='utf-8') == 'CREATE TABLE t (id INT, a TEXT);\n'
    record = hub.db.get_subagent_merge_record(pending['merge_id'])
    assert record and record['status'] == 'conflict_pending'
    assert record['conflict_files'] == ['migrations/001.sql']
    assert record['high_risk_reasons']
    assert record['verify_passed'] is False
    assert record['pre_merge_snap_dir'] and record['theirs_snap_dir'] and record['base_snap_dir']
    assert Path(record['theirs_snap_dir']).is_dir()
    assert all('独立合并裁判' not in entry['prompt'] for entry in calls)
    run_record = hub.db.get_subagent_run(pending['run_id'])
    assert run_record and run_record.get('merge_record', {}).get('status') == 'conflict_pending'


def test_retry_merge_with_arbiter_user_instruction_remerges_successfully(hub, monkeypatch):
    """待人工裁决记录携带用户补充指令重试，由新 AI 重新裁决并原子合入主目录。"""
    pending, _calls, sql_path = _run_high_risk_conflict(hub, monkeypatch, tag='RETRY')
    merge_id = pending['merge_id']
    record = hub.db.get_subagent_merge_record(merge_id)
    assert record['status'] == 'conflict_pending'

    async def mock_ai(prompt: str, cwd=None):
        target = Path(str(cwd)) / 'migrations' / '001.sql'
        content = target.read_text(encoding='utf-8')
        assert '<<<<<<<' in content and '>>>>>>>' in content
        target.write_text('CREATE TABLE t (id INT, a TEXT, b TEXT);\n', encoding='utf-8')
        return _verdict('merged_both', '按用户补充指令同时保留 a 与 b 两个字段')

    result = asyncio.run(harness.retry_merge_with_arbiter(
        hub.db, merge_id, instruction='保留双方新增字段，不要覆盖', invoke_ai_fn=mock_ai))
    assert result['ok'] is True and result['status'] == 'arbiter_merged'
    assert result['merge_id'] == merge_id
    assert result['arbiter_decision'] == 'merged_both'
    assert sql_path.read_text(encoding='utf-8') == 'CREATE TABLE t (id INT, a TEXT, b TEXT);\n'
    fresh = hub.db.get_subagent_merge_record(merge_id)
    assert fresh['status'] == 'arbiter_merged'
    assert fresh['arbiter_decision'] == 'merged_both'
    assert '保留 a 与 b' in fresh['arbiter_rationale']
    assert fresh['verify_passed'] is True
    assert fresh['merged_files'] and fresh['merged_files'][0]['path'] == 'migrations/001.sql'


def test_isolation_off_falls_back_to_original_write_lock_path(hub, monkeypatch):
    """isolation_mode='off' 时退回原有排队写锁路径且不生成隔离融合记录。"""
    _write_shared(hub.ws, 'orig\n')
    lock_root = snapshot.default_storage_root('subagent_locks', hub.db, str(hub.ws))
    observed = {}

    async def handler(prompt, cwd, entry):
        if 'TASK-OFF' not in prompt:
            raise AssertionError(f'未预期的子进程提示词：{prompt[:120]}')
        observed['cwd'] = str(cwd)
        locks = snapshot.inspect_workspace_lock_conflicts(
            str(hub.ws), lock_root, target_paths=['shared.txt'])
        observed['locks'] = locks
        (cwd / 'shared.txt').write_text('changed-by-off\n', encoding='utf-8')
        return '关闭隔离任务完成'

    _install_spawner(monkeypatch, handler)
    result = _run(hub, 'TASK-OFF 关闭隔离直接写主目录', run_id='sa_off_mode',
                  isolation_mode='off', allowed_paths=['shared.txt'])
    assert result['ok'] is True, result.get('error')
    assert result['isolation_mode'] == 'off'
    assert result['merge_id'] == '' and result['merge_status'] == ''
    assert '隔离副本' not in result['routing_reason']
    assert '隔离降级' not in result['routing_reason']
    assert observed['cwd'] == str(hub.ws.resolve())
    assert any(lock.get('run_id') == 'sa_off_mode' for lock in observed['locks'])
    assert (hub.ws / 'shared.txt').read_text(encoding='utf-8') == 'changed-by-off\n'
    assert hub.db.list_subagent_merge_records_for_run('sa_off_mode') == []
    assert snapshot.inspect_workspace_lock_conflicts(str(hub.ws), lock_root) == []
    run_record = hub.db.get_subagent_run('sa_off_mode')
    assert run_record and run_record['status'] == 'done' and run_record.get('merge_record') is None


def test_verify_cmd_runs_in_sandbox_before_deferred_merge(hub, monkeypatch):
    """配置 --verify-cmd 时验收命令在隔离副本内执行，主目录在验收通过前不被提前写入。"""
    _write_shared(hub.ws, 'orig\n')
    main_file = hub.ws / 'shared.txt'
    observed = {}

    async def handler(prompt, cwd, entry):
        if 'TASK-VERIFY' not in prompt:
            raise AssertionError(f'未预期的子进程提示词：{prompt[:120]}')
        observed['cwd'] = str(cwd)
        (cwd / 'shared.txt').write_text('verified\n', encoding='utf-8')
        return '隔离副本改动完成'

    _install_spawner(monkeypatch, handler)
    # 验收命令在隔离副本目录执行，此时通过绝对路径断言主目录仍是旧内容，验证延迟融合生效。
    verify_cmd = f"grep -q '^orig$' '{main_file}'"
    result = _run(hub, 'TASK-VERIFY 修改 shared.txt', run_id='sa_verify_iso',
                  verify_cmds=[verify_cmd])
    assert result['ok'] is True, result.get('error')
    assert result['acceptance_gate']['passed'] is True
    assert result['merge_status'] == 'clean_merged'
    assert observed['cwd'] != str(hub.ws.resolve())
    assert main_file.read_text(encoding='utf-8') == 'verified\n'
    record = hub.db.get_latest_merge_for_run('sa_verify_iso')
    assert record and record['status'] == 'clean_merged' and record['verify_passed'] is True
