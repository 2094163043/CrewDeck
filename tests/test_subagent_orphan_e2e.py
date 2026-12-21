"""上游回合结束、主回合收口与 regenerate 的真进程端到端联调回归。"""

import asyncio
import contextlib
import json
import os
import signal
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from modules import cli_runners, subagent_harness as harness, turn_control as tc
from modules.cli_runners import ThreadRunManager
from modules.context_bridge import TurnContextPlan
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.turn_control import TurnContextFile, TurnControl


DONE_REAP_TEXT = '所属对话轮次已结束，未正常收口的子任务已标记为中断'
REPLAY_REAP_TEXT = '原回复已重新生成或编辑截断，后台子任务已终止'

# 场景一只启动一个真实长耗时进程； readiness 文件用于确认独立进程组已经就绪。
LONG_PROCESS_SCRIPT = r'''
import json
import os
import signal
import sys
import time
from pathlib import Path

signal.signal(signal.SIGTERM, signal.SIG_IGN)
ready = Path(sys.argv[1])
payload = {'pid': os.getpid(), 'pgid': os.getpgrp()}
temporary = ready.with_suffix('.tmp')
temporary.write_text(json.dumps(payload), encoding='utf-8')
os.replace(temporary, ready)
while True:
    time.sleep(1)
'''

# 场景二、三由独立进程模拟 CLI 子代理，并派生一个脱离原进程组的孙进程。
CLI_TREE_SCRIPT = r'''
import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

from modules import turn_control as tc
from modules.db import HubDatabase

db_path, thread_id, raw_message_id, run_id, ready_path, grandchild_ready_path = sys.argv[1:7]
message_id = int(raw_message_id)
ready = Path(ready_path)
grandchild_ready = Path(grandchild_ready_path)
signal.signal(signal.SIGTERM, signal.SIG_IGN)

grandchild_code = r"""
import json
import os
import signal
import sys
import time
from pathlib import Path

signal.signal(signal.SIGTERM, signal.SIG_IGN)
ready = Path(sys.argv[1])
temporary = ready.with_suffix('.tmp')
temporary.write_text(json.dumps({'pid': os.getpid(), 'pgid': os.getpgrp()}), encoding='utf-8')
os.replace(temporary, ready)
while True:
    time.sleep(1)
"""
grandchild = subprocess.Popen(
    [sys.executable, '-c', grandchild_code, str(grandchild_ready), 'subagent_harness-e2e-grandchild'],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    start_new_session=True,
)

def write_ready(payload):
    temporary = ready.with_suffix('.tmp')
    temporary.write_text(json.dumps(payload), encoding='utf-8')
    os.replace(temporary, ready)

try:
    deadline = time.monotonic() + 5
    while not grandchild_ready.exists():
        if grandchild.poll() is not None:
            raise RuntimeError('脱离进程组的孙进程提前退出')
        if time.monotonic() >= deadline:
            raise RuntimeError('等待脱离进程组的孙进程就绪超时')
        time.sleep(0.02)
    grandchild_payload = json.loads(grandchild_ready.read_text(encoding='utf-8'))
    grandchild_info = tc._read_linux_proc_stat(int(grandchild_payload['pid']))
    parent_info = tc._read_linux_proc_stat(os.getpid())
    if parent_info is None or grandchild_info is None:
        raise RuntimeError('无法读取真实进程身份')
    metrics = {
        'runner_pid': os.getpid(),
        'runner_host': socket.gethostname(),
        'runner_start_ticks': parent_info[3],
        'runner_mode': 'cli',
        'runner_pgid': os.getpgrp(),
        'turn_token': 'cli-e2e-token',
    }
    database = HubDatabase(Path(db_path))
    try:
        row = database.create_subagent_run(
            run_id,
            thread_id=thread_id,
            message_id=message_id,
            depth=1,
            harness='codex',
            harness_name='真进程联调夹具',
            model='gpt-test',
            workspace_dir=str(Path.cwd()),
            task='模拟独立 CLI 子代理长耗时运行',
            stage_metrics=metrics,
        )
        if row is None:
            raise RuntimeError('临时数据库拒绝创建子代理运行记录')
    finally:
        database.close()
    write_ready({
        'parent': {
            'pid': os.getpid(),
            'pgid': os.getpgrp(),
            'start_ticks': parent_info[3],
        },
        'grandchild': {
            'pid': int(grandchild_payload['pid']),
            'pgid': int(grandchild_payload['pgid']),
            'start_ticks': grandchild_info[3],
        },
    })
except BaseException:
    grandchild.kill()
    grandchild.wait(timeout=5)
    raise

while True:
    time.sleep(1)
'''


@pytest.fixture
def isolated_runtime(tmp_path, monkeypatch):
    """把运行时目录、HOME 与回合环境全部隔离到临时路径。"""
    runtime = tmp_path / 'runtime'
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(runtime))
    for key in (
        'TAILAI_TURN_CTX_FILE', 'TAILAI_TURN_TOKEN', 'TAILAI_TURN_ENDED',
        'TAILAI_THREAD_ID', 'TAILAI_MESSAGE_ID', 'TAILAI_PARENT_PERMISSION_MODE',
        'TAILAI_SUBAGENT_DEPTH', 'TAILAI_SUBAGENT_VERIFY_ROUNDS',
    ):
        monkeypatch.delenv(key, raising=False)
    return runtime, home


def _pid_is_running(pid: int, start_ticks: int | None = None) -> bool:
    info = tc._read_linux_proc_stat(pid)
    if info is None or info[0] == 'Z':
        return False
    return start_ticks is None or int(start_ticks) <= 0 or info[3] == int(start_ticks)


def _wait_pid_gone(pid: int, start_ticks: int, timeout: float = 4.0) -> None:
    deadline = time.monotonic() + timeout
    while _pid_is_running(pid, start_ticks) and time.monotonic() < deadline:
        time.sleep(0.02)
    assert not _pid_is_running(pid, start_ticks), f'进程仍未退出：{pid}'


def _kill_pid_tree(pid: int, start_ticks: int | None = None) -> None:
    """测试失败兜底按启动刻度杀进程树，避免误伤复用 PID。"""
    info = tc._read_linux_proc_stat(pid)
    if info is None or info[0] == 'Z':
        return
    if start_ticks is not None and int(start_ticks) > 0 and info[3] != int(start_ticks):
        return
    try:
        if info[2] > 1 and info[2] != os.getpgrp():
            os.killpg(info[2], signal.SIGKILL)
        else:
            os.kill(pid, signal.SIGKILL)
    except OSError:
        pass


def _cleanup_cli_tree(process: subprocess.Popen, ready_payload: dict | None) -> None:
    if ready_payload:
        for key in ('grandchild', 'parent'):
            item = ready_payload.get(key) or {}
            if item.get('pid'):
                _kill_pid_tree(int(item['pid']), int(item.get('start_ticks') or 0))
    else:
        _kill_pid_tree(process.pid)
    if process.poll() is None:
        try:
            process.kill()
        except OSError:
            pass
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def _wait_ready(path: Path, process: subprocess.Popen, timeout: float = 8.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists():
            return json.loads(path.read_text(encoding='utf-8'))
        if process.poll() is not None:
            raise AssertionError(f'真进程子代理提前退出：{process.returncode}')
        time.sleep(0.02)
    raise AssertionError(f'等待真进程子代理就绪超时：{path}')


def _start_cli_tree(db: HubDatabase, thread_id: str, message_id: int, run_id: str,
                    workspace: Path, runtime: Path, home: Path) -> tuple[subprocess.Popen, Path, Path]:
    ready = workspace / f'{run_id}-ready.json'
    grandchild_ready = workspace / f'{run_id}-grandchild-ready.json'
    env = os.environ.copy()
    env['HUB_RUNTIME_DIR'] = str(runtime)
    env['HOME'] = str(home)
    project_root = str(Path(__file__).resolve().parents[1])
    env['PYTHONPATH'] = project_root + (os.pathsep + env['PYTHONPATH'] if env.get('PYTHONPATH') else '')
    process = subprocess.Popen(
        [
            sys.executable, '-c', CLI_TREE_SCRIPT,
            str(db.db_path), thread_id, str(message_id), run_id,
            str(ready), str(grandchild_ready), 'subagent_harness-e2e',
        ],
        cwd=str(workspace),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    return process, ready, grandchild_ready


async def _wait_async_until(predicate, timeout: float = 6.0, task=None) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if task is not None and task.done():
            raise AssertionError(f'真进程子代理提前退出：{task.result()}')
        if predicate():
            return
        await asyncio.sleep(0.02)
    raise AssertionError('等待异步联调条件超时')


def test_turn_context_reuse_mark_ended_kills_real_group_and_blocks_acceptance(
        tmp_path, monkeypatch, isolated_runtime):
    """常驻连接复用旧环境变量时，新回合上下文结束必须杀掉真实进程组并跳过验收。"""
    runtime, home = isolated_runtime
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    ready = tmp_path / 'long-process-ready.json'
    spawned: dict[str, asyncio.subprocess.Process] = {}
    real_spawn = asyncio.create_subprocess_exec

    async def spawn_long_process(*_cmd, **kwargs):
        # 保留真实 start_new_session 与管道参数，只把原生 CLI 命令换成长耗时 Python 进程。
        assert kwargs.get('start_new_session') is True
        process = await real_spawn(
            sys.executable, '-c', LONG_PROCESS_SCRIPT, str(ready), 'subagent_harness-e2e',
            **kwargs,
        )
        spawned['process'] = process
        return process

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', spawn_long_process)
    monkeypatch.setattr(harness, '_IS_STANDALONE_CLI', False)
    monkeypatch.setattr(harness, '_RUNNER_IDENTITY_CACHE', None)
    monkeypatch.setattr(harness, '_CLI_TURN_CTX_FILE', '')
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args, **kwargs: 'oracle_sg')
    monkeypatch.setattr(harness.af, 'is_auto_switch_enabled', lambda *args, **kwargs: False)
    monkeypatch.setattr(harness, 'resolve_routed_subagent_config', lambda *args, **kwargs: {
        'harness': 'codex', 'model': 'gpt-test', 'effort': '', 'account': '',
        'routing_reason': '真进程联调夹具',
    })
    verify = AsyncMock(side_effect=AssertionError('上游结束后不得执行客观验收命令'))
    monkeypatch.setattr(harness, '_run_verify_commands', verify)

    ctx = TurnContextFile()
    try:
        with closing(HubDatabase(tmp_path / 'turn_context_e2e.db')) as db:
            thread = db.create_thread('回合上下文真进程联调', workspace_dir=str(workspace))
            message = db.add_message(thread['id'], 'assistant', '', engine='codex', status='running')
            message_id = message['id']
            ctx.write_from_env({
                'TAILAI_THREAD_ID': thread['id'],
                'TAILAI_MESSAGE_ID': str(message_id),
                'TAILAI_TURN_TOKEN': 'new-turn-token',
                'TAILAI_PARENT_PERMISSION_MODE': 'auto',
            })
            # 模拟常驻连接池进程仍保留旧 token，新回合事实只存在于上下文文件。
            monkeypatch.setenv(tc.TURN_TOKEN_ENV, 'old-turn-token')
            monkeypatch.setenv('TAILAI_MESSAGE_ID', '1')
            monkeypatch.setenv(tc.TURN_CTX_FILE_ENV, str(ctx.path))
            base_env = {
                'HOME': str(home),
                'PATH': os.environ.get('PATH', ''),
                tc.TURN_CTX_FILE_ENV: str(ctx.path),
                tc.TURN_TOKEN_ENV: 'old-turn-token',
            }
            monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: (dict(base_env), None))

            async def scenario():
                task = asyncio.create_task(harness.run_harness_subagent(
                    'codex', '长耗时真进程任务', str(workspace), 'auto', 'gpt-test', '', 30,
                    db=db,
                    thread_id=thread['id'],
                    message_id=message_id,
                    subagent_depth=0,
                    run_id='sa_turn_ctx_e2e',
                    verify_cmds=['echo must-not-run'],
                    acceptance='上游结束后必须零验收调用',
                    verify_rounds=1,
                    verify_cmd_timeout_sec=5,
                    origin_turn_ctx_file=str(ctx.path),
                    expected_turn_token='new-turn-token',
                ))
                try:
                    def running_and_ready():
                        row = db.get_subagent_run('sa_turn_ctx_e2e')
                        return ready.exists() and bool(row and row['status'] == 'running')

                    await _wait_async_until(running_and_ready, task=task)
                    payload = json.loads(ready.read_text(encoding='utf-8'))
                    parent_info = tc._read_linux_proc_stat(int(payload['pid']))
                    assert parent_info is not None
                    assert int(payload['pgid']) == int(payload['pid'])
                    assert int(payload['pgid']) != os.getpgrp()
                    assert _pid_is_running(int(payload['pid']), parent_info[3])
                    row = db.get_subagent_run('sa_turn_ctx_e2e')
                    assert row['stage_metrics']['turn_token'] == 'new-turn-token'

                    began = time.monotonic()
                    ctx.mark_ended()
                    result = await asyncio.wait_for(task, timeout=6)
                    elapsed = time.monotonic() - began
                    assert elapsed < 6
                    assert result['ok'] is False
                    assert result['status'] == 'cancelled'
                    assert result['upstream_end_reason'] == '上游回合已结束'
                    verify.assert_not_awaited()
                    _wait_pid_gone(int(payload['pid']), parent_info[3])
                    assert spawned['process'].returncode == -signal.SIGKILL

                    runs = db.list_subagent_runs_for_message(thread['id'], message_id)
                    assert len(runs) == 1
                    assert runs[0]['id'] == 'sa_turn_ctx_e2e'
                    assert runs[0]['status'] == 'cancelled'
                    assert runs[0]['task_kind'] == 'implement'
                    assert runs[0]['depth'] == 1
                    assert not any(run['task_kind'] == 'review' for run in runs)
                finally:
                    if not task.done():
                        task.cancel()
                        await asyncio.gather(task, return_exceptions=True)
                    process = spawned.get('process')
                    if process is not None and process.returncode is None:
                        _kill_pid_tree(process.pid)
                        with contextlib.suppress(Exception):
                            await asyncio.wait_for(process.wait(), timeout=2)
                        transport = getattr(process, '_transport', None)
                        if transport is not None:
                            transport.close()

            asyncio.run(asyncio.wait_for(scenario(), timeout=12))
    finally:
        ctx.close()


def test_main_turn_done_reaps_real_cli_tree_and_db_blocks_late_writes(
        tmp_path, monkeypatch, isolated_runtime):
    """主回合 done 收口必须终止独立 CLI 父子进程，并拦截终态回写与迟到派生。"""
    runtime, home = isolated_runtime
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    process = None
    ready_payload = None
    with closing(HubDatabase(tmp_path / 'main_done_e2e.db')) as db:
        try:
            thread = db.create_thread('主回合收口真进程联调', workspace_dir=str(workspace),
                                      preferred_engine='codex')
            message = db.add_message(thread['id'], 'assistant', '', engine='codex', status='streaming')
            message_id = message['id']
            run_id = 'sa_main_done_e2e'
            process, ready, _grandchild_ready = _start_cli_tree(
                db, thread['id'], message_id, run_id, workspace, runtime, home,
            )
            ready_payload = _wait_ready(ready, process)
            assert _pid_is_running(int(ready_payload['parent']['pid']),
                                   int(ready_payload['parent']['start_ticks']))
            assert _pid_is_running(int(ready_payload['grandchild']['pid']),
                                   int(ready_payload['grandchild']['start_ticks']))
            assert db.get_subagent_run(run_id)['status'] == 'running'

            router = LocalExitProxyRouter(port=0)
            runner = ThreadRunManager(db, router)
            monkeypatch.setattr(cli_runners.gb, 'local_gateway', lambda *args, **kwargs: False)
            monkeypatch.setattr(cli_runners, 'schedule_auto_title', lambda *args, **kwargs: None)

            async def before_turn(_):
                return {'ok': True, 'ip': '127.0.0.1'}

            monkeypatch.setattr(router, 'before_turn', before_turn)

            async def execute(**kwargs):
                kwargs['acc'].content = '主回合完成'
                return kwargs['acc'], 0, ''

            monkeypatch.setattr(runner, '_execute_cli_once', execute)
            runner._controls[thread['id']] = TurnControl(message_id, 'codex', lambda _: None)
            plan = TurnContextPlan(
                resume_session_id='', final_prompt='继续', handoff_from='', synced_msg_count=0,
            )

            async def run_main_turn():
                await runner._run_turn_task(
                    thread_id=thread['id'],
                    assistant_msg_id=message_id,
                    user_text='继续',
                    prior_messages=[],
                    plan=plan,
                    engine='codex',
                    model='gpt-test',
                    effort='',
                    effective_exit='auto',
                    permission_mode='auto',
                    workspace_dir=str(workspace),
                    suppress_push=True,
                )

            asyncio.run(asyncio.wait_for(run_main_turn(), timeout=12))
            assert process.wait(timeout=3) == -signal.SIGKILL
            _wait_pid_gone(int(ready_payload['parent']['pid']),
                           int(ready_payload['parent']['start_ticks']))
            _wait_pid_gone(int(ready_payload['grandchild']['pid']),
                           int(ready_payload['grandchild']['start_ticks']))

            interrupted = db.get_subagent_run(run_id)
            assert interrupted['status'] == 'interrupted'
            assert interrupted['error_text'] == DONE_REAP_TEXT
            assert interrupted['finished_at']
            before = dict(interrupted)
            late_update = db.update_subagent_run(
                run_id, status='done', content='迟到的终态回写', finished_at=time.time(),
            )
            assert late_update['status'] == 'interrupted'
            assert late_update['content'] == before['content']
            assert late_update['updated_at'] == before['updated_at']
            assert db.create_subagent_run(
                'sa_late_child_e2e',
                thread_id=thread['id'],
                message_id=message_id,
                parent_run_id=run_id,
                depth=2,
                task_kind='review',
                require_active_parent=True,
            ) is None
            assert db.get_subagent_run('sa_late_child_e2e') is None
        finally:
            if process is not None:
                _cleanup_cli_tree(process, ready_payload)


def test_regenerate_chain_kills_real_cli_tree_and_leaves_no_orphan(
        tmp_path, isolated_runtime):
    """regenerate 截断前必须杀真实进程树，截断后不得留下悬空运行或迟到建记录。"""
    runtime, home = isolated_runtime
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    process = None
    ready_payload = None
    with closing(HubDatabase(tmp_path / 'regenerate_e2e.db')) as db:
        try:
            thread = db.create_thread('regenerate 真进程联调', workspace_dir=str(workspace),
                                      preferred_engine='codex')
            old_user = db.add_message(thread['id'], 'user', '旧问题', engine='codex')
            old_assistant = db.add_message(
                thread['id'], 'assistant', '旧回复', engine='codex', status='done',
            )
            target_user = db.add_message(thread['id'], 'user', '新问题', engine='codex')
            target_assistant = db.add_message(
                thread['id'], 'assistant', '', engine='codex', status='running',
            )
            cutoff = int(target_user['id']) + 1
            assert cutoff == int(target_assistant['id'])
            run_id = 'sa_regenerate_e2e'
            process, ready, _grandchild_ready = _start_cli_tree(
                db, thread['id'], cutoff, run_id, workspace, runtime, home,
            )
            ready_payload = _wait_ready(ready, process)
            running = db.list_running_subagent_runs_from_message(thread['id'], cutoff)
            assert [row['id'] for row in running] == [run_id]

            async def terminate_before_truncate():
                return await tc.terminate_subagent_runs_async(
                    running,
                    reason=REPLAY_REAP_TEXT,
                    grace_seconds=2.0,
                    signal_dir=runtime / 'subagent_signals',
                )

            assert asyncio.run(asyncio.wait_for(terminate_before_truncate(), timeout=8)) == 1
            assert process.wait(timeout=3) == -signal.SIGKILL
            _wait_pid_gone(int(ready_payload['parent']['pid']),
                           int(ready_payload['parent']['start_ticks']))
            _wait_pid_gone(int(ready_payload['grandchild']['pid']),
                           int(ready_payload['grandchild']['start_ticks']))

            db.truncate_messages(thread['id'], cutoff)
            assert db.get_subagent_run(run_id) is None
            assert db.update_subagent_run(run_id, status='done') is None
            assert db.is_subagent_upstream_ended(thread['id'], cutoff, run_id) == (
                True, 'message_deleted',
            )
            assert db.create_subagent_run(
                'sa_late_after_regenerate_e2e',
                thread_id=thread['id'],
                message_id=cutoff,
                require_active_parent=True,
            ) is None
            assert db.get_subagent_run('sa_late_after_regenerate_e2e') is None
            remaining = db.list_messages(thread['id'])
            assert [row['id'] for row in remaining] == [
                int(old_user['id']), int(old_assistant['id']), int(target_user['id']),
            ]
        finally:
            if process is not None:
                _cleanup_cli_tree(process, ready_payload)
