import asyncio
import json
import os
import signal
import sys
from contextlib import suppress
from pathlib import Path

import pytest

from modules import cli_runners as cli
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter


@pytest.fixture
def anyio_backend():
    return 'asyncio'


async def until(predicate):
    async with asyncio.timeout(2):
        while not predicate():
            await asyncio.sleep(0.01)


def child_state(pid):
    try:
        return Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[0]
    except FileNotFoundError:
        return None


@pytest.mark.anyio
@pytest.mark.parametrize('case', ['stopped', 'done', 'stop_after_exit', 'isolated'])
async def test_turn_stream_lifecycle(case, tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'db')
    tid = db.create_thread(workspace_dir=str(tmp_path))['id']
    router = LocalExitProxyRouter()
    manager = cli.ThreadRunManager(db, router)
    result = []
    execute = manager._execute_cli_once

    async def record(**kwargs):
        value = await execute(**kwargs)
        result.append(value)
        return value

    async def probe(_exit):
        return {'ok': True}

    events = [dict(type='delta', delta='思考'), dict(type='tool_use', id='a', name='read'),
              dict(type='tool_result', id='a', output='ok'), dict(type='message', role='assistant', text='完整答案')]
    payload = '\n'.join(json.dumps(event) for event in events)
    pid_file = tmp_path / 'child.pid'
    script = '''
import os, subprocess, sys, time
from pathlib import Path
child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(15)'], start_new_session=True)
Path('child.tmp').write_text(str(child.pid))
os.replace('child.tmp', 'child.pid')
print(sys.argv[1], flush=True)
print('stderr-end', file=sys.stderr, flush=True)
if sys.argv[2] == 'wait': time.sleep(15)
'''
    mode = 'exit' if case in ('done', 'stop_after_exit') else 'wait'
    monkeypatch.setattr(manager, '_execute_cli_once', record)
    monkeypatch.setattr(router, 'before_turn', probe)
    monkeypatch.setattr(cli, 'build_cli_command', lambda **kw: ([sys.executable, '-c', script, payload, mode], None))
    monkeypatch.setattr(cli, 'POST_EXIT_STREAM_DRAIN_SECONDS', 0.2 if case == 'done' else 10.0)
    unrelated = []
    try:
        await manager.start_turn(tid, '测试', 'droid')
        task = manager._active_tasks[tid]
        await until(pid_file.exists)
        child = int(pid_file.read_text())
        proc = manager._active_procs[tid]
        assert os.getpgid(child) == child != proc.pid
        if case == 'stopped':
            os.kill(child, signal.SIGSTOP)
            await until(lambda: child_state(child) == 'T')
        if case == 'isolated':
            env = os.environ.copy()
            env.pop(cli.TURN_TOKEN_ENV, None)
            for token in (None, manager._active_proc_meta[tid]['turn_token'] + '-other'):
                if token:
                    env[cli.TURN_TOKEN_ENV] = token
                unrelated.append(await asyncio.create_subprocess_exec(sys.executable, '-c', 'import time; time.sleep(15)', env=env))
        if case == 'stop_after_exit':
            await until(lambda: proc.returncode == 0)
            await asyncio.sleep(0.1)
            assert not task.done()
        async with asyncio.timeout(2):
            if case != 'done':
                await manager.stop_turn(tid)
            await asyncio.shield(task)
        status = manager.enrich_thread_state(db.get_thread(tid))
        assert status['running'] is False
        assert status['last_status'] == ('done' if case == 'done' else 'cancelled')
        assert tid not in manager._active_proc_meta and tid not in manager._active_procs
        if case == 'done':
            (acc, rc, err), = result
            assert (rc, err, acc.content, acc.thinking) == (0, 'stderr-end', '完整答案', '思考')
            assert acc.tool_events[0]['status'] == 'done'
            assert child_state(child) not in (None, 'Z')
        else:
            await until(lambda: child_state(child) in (None, 'Z'))
        assert all(other.returncode is None for other in unrelated)
    finally:
        if pid_file.exists() and child_state(int(pid_file.read_text())) not in (None, 'Z'):
            with suppress(ProcessLookupError):
                os.kill(int(pid_file.read_text()), signal.SIGKILL)
        for other in unrelated:
            if other.returncode is None:
                other.kill()
            await other.wait()
        await asyncio.wait_for(manager.stop_and_wait(tid), 4)
