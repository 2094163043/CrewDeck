"""用真实标准输入输出子进程验证跨轮上下文与下级代理隔离。"""
import asyncio
import json
import os
import stat
import sys
from pathlib import Path

import pytest

from modules import subagent_harness as harness
from modules.agy_acp_server import close_agy_pool, run_agy_acp_server
from modules.cli_runners import StreamTurnAccumulator
from modules.codex_server import close_codex_pool, run_codex_server
from modules.pi_rpc_server import close_pi_pool, run_pi_rpc_server
from modules.turn_control import (
    TURN_CTX_ENV_KEYS, TURN_CTX_FILE_ENV, TurnContextFile, TurnControl,
    apply_turn_context_to_env, get_turn_env, read_turn_context_env,
)


FAKE = '''
import json
import os
import sys
from pathlib import Path

def emit(**frame):
    print(json.dumps(frame), flush=True)

def record():
    path = Path(os.environ['TAILAI_TURN_CTX_FILE'])
    with Path('turns.jsonl').open('a') as stream:
        print(json.dumps(dict(pid=os.getpid(), path=str(path), ctx=json.loads(path.read_text()))), file=stream)

session = 1
for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get('method') or frame.get('type')
    if method == 'initialized':
        continue
    key = frame['id']
    if method == 'initialize':
        emit(id=key, result=dict(protocolVersion=1))
    elif method == 'session/new':
        session += 1
        emit(id=key, result=dict(sessionId=str(session)))
    elif method == 'session/set_mode':
        emit(id=key, result={})
    elif method == 'session/prompt':
        record()
        emit(id=key, result=dict(stopReason='end_turn'))
    elif method == 'thread/start':
        session += 1
        emit(id=key, result=dict(thread=dict(id=str(session))))
    elif method == 'turn/start':
        record()
        turn = dict(id='turn', status='completed')
        emit(id=key, result=dict(turn=turn))
        emit(method='turn/completed', params=dict(threadId=str(session), turn=turn))
    elif method in ('get_state', 'new_session', 'prompt'):
        if method == 'new_session':
            session += 1
        if method == 'prompt':
            record()
        emit(type='response', command=method, id=key, success=True,
             data=dict(sessionId=str(session), disposition='handled'))
    else:
        raise ValueError(method)
'''


ENGINES = [
    ('agy', run_agy_acp_server, close_agy_pool),
    ('codex', run_codex_server, close_codex_pool),
    ('pi', run_pi_rpc_server, close_pi_pool),
]


@pytest.mark.parametrize('engine,run,close', ENGINES, ids=[item[0] for item in ENGINES])
def test_pool_turn_context(tmp_path, monkeypatch, engine, run, close):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    binary = tmp_path / engine
    binary.write_text(f'#!{sys.executable}\n' + FAKE)
    binary.chmod(0o700)
    if engine == 'codex':
        turns = [
            dict(TAILAI_THREAD_ID='first', TAILAI_MESSAGE_ID='101', TAILAI_PARENT_PERMISSION_MODE='auto',
                 TAILAI_DEFAULT_SUBAGENT_MODEL='old-model'),
            dict(TAILAI_THREAD_ID='second', TAILAI_MESSAGE_ID='202', TAILAI_PARENT_PERMISSION_MODE='auto'),
            dict(TAILAI_THREAD_ID='third', TAILAI_MESSAGE_ID='303', TAILAI_PARENT_PERMISSION_MODE='plan'),
        ]
    else:
        turns = [
            dict(TAILAI_THREAD_ID='first', TAILAI_MESSAGE_ID='101', TAILAI_PARENT_PERMISSION_MODE='auto',
                 TAILAI_DEFAULT_SUBAGENT_MODEL='old-model'),
            dict(TAILAI_THREAD_ID='second', TAILAI_MESSAGE_ID='202', TAILAI_PARENT_PERMISSION_MODE='plan'),
        ]
    sessions, pids = [], []

    async def scenario():
        try:
            for values in turns:
                env = dict(HOME=str(tmp_path), **values)
                permission = values['TAILAI_PARENT_PERMISSION_MODE'] if engine == 'codex' else 'auto'
                acc, rc, error = await run(
                    binary=str(binary), env=env, preexec=None, workspace=str(tmp_path), prompt='检查上下文',
                    model='', effort='', permission=permission, resume=None, attachments=[],
                    control=TurnControl(values['TAILAI_MESSAGE_ID'], engine, lambda _: None),
                    acc=StreamTurnAccumulator(engine), progress=lambda: None,
                    register=lambda proc: pids.append(proc.pid), reuse_pool=True)
                assert rc == 0, error
                assert TURN_CTX_FILE_ENV not in env
                sessions.append(acc.session_id)
            assert sessions[0] != sessions[1]
            rows = [json.loads(line) for line in (tmp_path / 'turns.jsonl').read_text().splitlines()]
            if engine == 'codex':
                # S4：同权限复用同一进程；权限模式变化必须换新进程。
                first, second, third = rows
                assert first['pid'] == second['pid'] == pids[0] == pids[1]
                assert third['pid'] != first['pid'] and third['pid'] == pids[2]
                assert first['path'] == second['path']
            else:
                first, second = rows
                assert first['pid'] == second['pid'] == pids[0] == pids[1]
                assert first['path'] == second['path']
            path = Path(first['path'])
            assert path.parent == tmp_path / 'turn_ctx'
            assert stat.S_IMODE(path.stat().st_mode) == 0o600
            for observed, values in zip(rows, turns):
                assert observed['ctx'] == {key: values.get(key, '') for key in TURN_CTX_ENV_KEYS}
        finally:
            await close()
        assert list((tmp_path / 'turn_ctx').iterdir()) == []

    asyncio.run(asyncio.wait_for(scenario(), 10))


@pytest.mark.parametrize('engine,run,close', ENGINES, ids=[item[0] for item in ENGINES])
def test_spawn_failure_removes_context(tmp_path, monkeypatch, engine, run, close):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    _, rc, _ = asyncio.run(run(
        binary=str(tmp_path / 'missing'), env={}, preexec=None, workspace=str(tmp_path), prompt='检查',
        model='', effort='', permission='auto', resume=None, attachments=[],
        control=TurnControl('turn', engine, lambda _: None), acc=StreamTurnAccumulator(engine),
        progress=lambda: None, register=lambda proc: None, reuse_pool=True))
    assert rc != 0
    assert list((tmp_path / 'turn_ctx').iterdir()) == []


@pytest.mark.parametrize('content', [None, b'{', b'\xff', b'[]'])
def test_unreadable_context_falls_back(tmp_path, monkeypatch, content):
    path = tmp_path / 'ctx.json'
    if content is not None:
        path.write_bytes(content)
    monkeypatch.setenv(TURN_CTX_FILE_ENV, str(path))
    monkeypatch.setenv('TAILAI_THREAD_ID', 'static')
    assert get_turn_env('TAILAI_THREAD_ID') == 'static'
    assert get_turn_env('TAILAI_MESSAGE_ID', 'fallback', {TURN_CTX_FILE_ENV: str(path)}) == 'fallback'
    assert read_turn_context_env() == {}


def test_filter_and_apply(tmp_path):
    path = tmp_path / 'ctx.json'
    path.write_text(json.dumps(dict(TAILAI_THREAD_ID='', TAILAI_MESSAGE_ID=123, PATH='ignore')))
    env = {TURN_CTX_FILE_ENV: str(path), 'TAILAI_THREAD_ID': 'old', 'PATH': 'original'}
    assert read_turn_context_env(env) == {'TAILAI_THREAD_ID': ''}
    assert get_turn_env('TAILAI_THREAD_ID', 'fallback', env) == ''
    apply_turn_context_to_env(env)
    assert env == {TURN_CTX_FILE_ENV: str(path), 'TAILAI_THREAD_ID': '', 'PATH': 'original'}


@pytest.mark.parametrize('mode,static', [('plan', 'auto'), ('auto', 'plan')])
def test_main_uses_current_mode(tmp_path, monkeypatch, mode, static):
    path = tmp_path / 'ctx.json'
    path.write_text(json.dumps(dict(TAILAI_PARENT_PERMISSION_MODE=mode, TAILAI_DEFAULT_SUBAGENT_MODEL='')))
    monkeypatch.setenv(TURN_CTX_FILE_ENV, str(path))
    monkeypatch.setenv('TAILAI_PARENT_PERMISSION_MODE', static)
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT_MODEL', 'old')
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '检查'])
    monkeypatch.setattr(harness, '_main', lambda args, parser, db: args.mode)
    assert harness.main() == mode
    assert os.environ['TAILAI_DEFAULT_SUBAGENT_MODEL'] == ''


def test_grandchild_environment(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    ctx = TurnContextFile()
    ctx.write_from_env(dict(TAILAI_THREAD_ID='current', TAILAI_MESSAGE_ID='202',
                            TAILAI_SUBAGENT_DEPTH='1', TAILAI_PARENT_PERMISSION_MODE='plan',
                            TAILAI_PARENT_SUBAGENT_ID='ancestor', TAILAI_DEFAULT_SUBAGENT='codex'))
    monkeypatch.setenv(TURN_CTX_FILE_ENV, str(ctx.path))
    monkeypatch.setenv('TAILAI_SUBAGENT_DEPTH', '2')
    monkeypatch.setenv('TAILAI_DEFAULT_SUBAGENT_MODEL', 'stale')
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *_: 'oracle_sg')
    spawn = asyncio.create_subprocess_exec
    captured = []

    async def fake(*cmd, **kwargs):
        captured.append(kwargs['env'])
        return await spawn(sys.executable, '-c', 'import sys; sys.stdin.read(); print("完成")', **kwargs)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', fake)
    try:
        assert harness.resolve_default_subagent_config()['model'] != 'stale'
        result = asyncio.run(harness.run_harness_subagent('codex', '检查', str(tmp_path), run_id='child-run'))
        assert result['ok'], result['error']
        child, = captured
        assert TURN_CTX_FILE_ENV not in child
        assert child['TAILAI_THREAD_ID'] == 'current' and child['TAILAI_MESSAGE_ID'] == '202'
        assert child['TAILAI_PARENT_SUBAGENT_ID'] == 'child-run' and child['TAILAI_SUBAGENT_DEPTH'] == '2'
        assert child['TAILAI_PARENT_PERMISSION_MODE'] == 'plan' and child['TAILAI_DEFAULT_SUBAGENT_MODEL'] == ''
        assert ctx.path.is_file()
    finally:
        ctx.close()


def test_failed_replace_keeps_previous_snapshot(tmp_path, monkeypatch):
    monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path))
    ctx = TurnContextFile()
    try:
        ctx.write_from_env({'TAILAI_THREAD_ID': 'first'})
        def fail_replace(*args):
            raise OSError('模拟替换失败')
        monkeypatch.setattr(os, 'replace', fail_replace)
        with pytest.raises(OSError, match='模拟替换失败'):
            ctx.write_from_env({'TAILAI_THREAD_ID': 'second'})
        assert json.loads(ctx.path.read_text())['TAILAI_THREAD_ID'] == 'first'
        assert list(ctx.path.parent.iterdir()) == [ctx.path]
    finally:
        ctx.close()
