"""多引擎通用自动压缩阈值架构与原生注入回归测试。"""
import asyncio

import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cr
from modules import slash_commands
from modules import usage_core
from modules.cli_runners import (
    StreamTurnAccumulator, ThreadRunManager, _apply_agy_auto_compact_env,
    _apply_claude_auto_compact_env, _codex_auto_compact_cli_args,
    _extract_turn_context_tokens, build_cli_command,
)
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager


def _api_client(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'api.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    pc = PCBridgeManager(db, runner)

    async def empty(**kwargs):
        return []

    monkeypatch.setattr(runner, 'inspect_engines_status', empty)
    monkeypatch.setattr(router, 'list_exits_with_status', empty)
    client = TestClient(
        build_api_app(db, router, runner, pc_bridge=pc),
        client=('127.0.0.1', 50123),
        headers={'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'},
    )
    return client, db, runner


def test_parse_auto_compact_threshold_pct_valid_and_invalid():
    assert usage_core.AUTO_COMPACT_DEFAULT_PCT == 0
    assert usage_core.AUTO_COMPACT_MIN_PCT == 25
    assert usage_core.AUTO_COMPACT_MAX_PCT == 100
    assert usage_core.AUTO_COMPACT_PRESET_PCTS == (0, 50, 75, 85, 95)
    for value in (None, '', ' ', 0, 0.0, '0', 'default', 'DEFAULT', ' auto '):
        assert usage_core.parse_auto_compact_threshold_pct(value) == 0, value
    for value, expected in (
        (25, 25), (50, 50), ('75', 75), ('85%', 85), (95.4, 95),
        (99.6, 100), ('100%', 100), ('66.6', 67), (25.0, 25),
    ):
        assert usage_core.parse_auto_compact_threshold_pct(value) == expected, value
    for value in (True, False, {}, [], '乱码', '0%', 24, 24.9, 100.1, 101, -1,
                  float('nan'), float('inf'), '-1%', '25%%', 'abc%'):
        assert usage_core.parse_auto_compact_threshold_pct(value) is None, value


def test_get_threshold_and_resolve_model_window_tokens(tmp_path):
    db = HubDatabase(tmp_path / 'window.db')
    try:
        assert usage_core.get_auto_compact_threshold_pct(None) == 0
        assert usage_core.get_auto_compact_threshold_pct(db) == 0
        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': '85%'})
        assert usage_core.get_auto_compact_threshold_pct(db) == 85
        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': 10})
        assert usage_core.get_auto_compact_threshold_pct(db) == 0

        assert usage_core.resolve_model_window_tokens(db, 'agy', 'unknown-model') == \
            usage_core.AGY_THEORETICAL_MAX_TOKENS
        assert usage_core.resolve_model_window_tokens(None, 'agy') == \
            usage_core.AGY_THEORETICAL_MAX_TOKENS
        assert usage_core.resolve_model_window_tokens(db, 'codex', 'gpt-5.4') == 272_000
        assert usage_core.resolve_model_window_tokens(None, 'codex') == 272_000
        assert usage_core.resolve_model_window_tokens(db, 'claude', 'unknown') == 200_000
        assert usage_core.resolve_model_window_tokens(db, 'custom_x', 'unknown') == 200_000

        db.set_setting('model_metadata_overrides', {
            'codex': {'gpt-5.4': {'context_window': 400_000}},
            'agy': {'gemini-small': {'context_window': 300_000}},
        })
        assert usage_core.resolve_model_window_tokens(db, 'codex', 'gpt-5.4') == 400_000
        assert usage_core.resolve_model_window_tokens(db, 'agy', 'gemini-small-xhigh') == 300_000

        db.set_setting('model_metadata_overrides', {})
        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': 50})
        db.save_reported_window('agy', 'gemini-small-high', 200_000)
        assert usage_core.resolve_model_window_tokens(db, 'agy', 'gemini-small-xhigh') == 200_000

        assert usage_core.compute_auto_compact_token_limit(272_000, 50) == 136_000
        assert usage_core.compute_auto_compact_token_limit(272_000, 0) == 0
        assert usage_core.compute_auto_compact_token_limit(100_000, 25) == 25_000
        assert usage_core.compute_auto_compact_token_limit(0, 50) == 0
    finally:
        db.close()


def test_context_catalog_pct_regression_and_agy_compat(tmp_path):
    db = HubDatabase(tmp_path / 'catalog.db')
    try:
        model = 'gemini-4-neon-xhigh'
        db.save_reported_window('agy', model, 1_048_576)
        legacy = usage_core.context_catalog(db)
        assert legacy['auto_compact_threshold_pct'] == 0
        assert legacy['defaults']['agy'] == legacy['agy_auto_compact_tokens'] == 512_000
        assert legacy['models']['agy'][model] == dict(
            tokens=512_000, theoretical_tokens=1_048_576, source='reported')

        # 旧版 token 字段在无百分比时完全保持原有行为。
        db.set_setting('ui_prefs', {'agy_auto_compact_tokens': 900_000})
        legacy = usage_core.context_catalog(db)
        assert legacy['auto_compact_threshold_pct'] == 0
        assert legacy['models']['agy'][model]['tokens'] == 900_000
        assert usage_core.build_agy_auto_compact_override_env(db, model) == '900000'

        # 通用百分比接管后，AGY 档位与目录生效窗口同步换算并保留理论容量。
        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': 50})
        data = usage_core.context_catalog(db)
        assert data['auto_compact_threshold_pct'] == 50
        assert data['agy_auto_compact_tokens'] == 524_288
        assert data['defaults']['agy'] == 524_288
        assert data['models']['agy'][model] == dict(
            tokens=524_288, theoretical_tokens=1_048_576, source='reported')

        db.save_reported_window('agy', 'gemini-small-high', 200_000)
        data = usage_core.context_catalog(db)
        assert data['models']['agy']['gemini-small-high'] == dict(
            tokens=100_000, theoretical_tokens=200_000, source='reported')
        assert usage_core.build_agy_auto_compact_override_env(db, 'gemini-small-xhigh') == '100000'
        assert usage_core.build_agy_auto_compact_override_env(db, 'unknown') == '524288'

        # 小窗口模型：目录折算与 override 环境变量共用 32_000 下限，结果必须一致。
        db.save_reported_window('agy', 'gemini-tiny-high', 50_000)
        tiny = usage_core.context_catalog(db)['models']['agy']['gemini-tiny-high']
        assert tiny == dict(tokens=32_000, theoretical_tokens=50_000, source='reported')
        assert usage_core.build_agy_auto_compact_override_env(db, 'gemini-tiny-xhigh') == '32000'

        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': 100})
        assert usage_core.get_agy_auto_compact_tokens(db) == 1_048_576
        full = usage_core.context_catalog(db)
        assert full['auto_compact_threshold_pct'] == 100
        assert full['models']['agy'][model]['tokens'] == 1_048_576
        assert usage_core.build_agy_auto_compact_override_env(db, model) == '1048576'

        # 模型元数据 override 仍优先于百分比折算，同时保留理论容量。
        db.set_setting('model_metadata_overrides', {'agy': {model: {'context_window': 300_000}}})
        override = usage_core.context_catalog(db)['models']['agy'][model]
        assert override == dict(tokens=300_000, theoretical_tokens=1_048_576, source='override')
    finally:
        db.close()


def test_ui_prefs_dual_field_compat(tmp_path, monkeypatch):
    client, db, _runner = _api_client(tmp_path, monkeypatch)
    try:
        saved = client.post('/api/ui-prefs', json={'auto_compact_threshold_pct': 75})
        assert saved.status_code == 200, saved.text
        prefs = saved.json()['ui_prefs']
        assert prefs['auto_compact_threshold_pct'] == 75
        assert prefs['agy_auto_compact_tokens'] == 786_432
        assert client.get('/api/ui-prefs').json()['ui_prefs']['auto_compact_threshold_pct'] == 75

        saved = client.post('/api/ui-prefs', json={'auto_compact_threshold_pct': '85%'})
        prefs = saved.json()['ui_prefs']
        assert prefs['auto_compact_threshold_pct'] == 85
        assert prefs['agy_auto_compact_tokens'] == 891_290

        # 关闭百分比时同步恢复 AGY 默认压缩档位。
        saved = client.post('/api/ui-prefs', json={'auto_compact_threshold_pct': 0})
        prefs = saved.json()['ui_prefs']
        assert prefs['auto_compact_threshold_pct'] == 0
        assert prefs['agy_auto_compact_tokens'] == usage_core.AGY_DEFAULT_AUTO_COMPACT_TOKENS

        # 旧接口只传 token 档位时显式把百分比置 0，避免历史百分比遮蔽新档位。
        saved = client.post('/api/ui-prefs', json={'auto_compact_threshold_pct': 50})
        assert saved.json()['ui_prefs']['auto_compact_threshold_pct'] == 50
        saved = client.post('/api/ui-prefs', json={'agy_auto_compact_tokens': '768k'})
        prefs = saved.json()['ui_prefs']
        assert prefs['agy_auto_compact_tokens'] == 768_000
        assert prefs['auto_compact_threshold_pct'] == 0

        # 非法百分比不得覆盖已有设置。
        for invalid in (True, '乱码', 10, 101):
            response = client.post('/api/ui-prefs', json={'auto_compact_threshold_pct': invalid})
            assert response.status_code == 200, response.text
            assert response.json()['ui_prefs']['agy_auto_compact_tokens'] == 768_000
            assert response.json()['ui_prefs']['auto_compact_threshold_pct'] == 0

        # 同次同时传入两字段时各自按显式值保存。
        saved = client.post('/api/ui-prefs', json={
            'auto_compact_threshold_pct': 50,
            'agy_auto_compact_tokens': 900_000,
        })
        prefs = saved.json()['ui_prefs']
        assert prefs['auto_compact_threshold_pct'] == 50
        assert prefs['agy_auto_compact_tokens'] == 900_000
    finally:
        client.close()
        db.close()


def test_native_env_and_codex_cli_args_injection(tmp_path):
    db = HubDatabase(tmp_path / 'native.db')
    try:
        env = {'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE': '残留'}
        _apply_claude_auto_compact_env(env, db)
        assert 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE' not in env
        assert _codex_auto_compact_cli_args(db, 'gpt-5.4') == []

        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': 80})
        _apply_claude_auto_compact_env(env, db)
        assert env['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE'] == '80'
        assert _codex_auto_compact_cli_args(db, 'gpt-5.4') == [
            '-c', 'model_auto_compact_token_limit=217600']

        # 极小窗口按 32k 下限兜底。
        db.set_setting('model_metadata_overrides', {'codex': {'tiny': {'context_window': 30_000}}})
        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': 50})
        assert _codex_auto_compact_cli_args(db, 'tiny') == [
            '-c', 'model_auto_compact_token_limit=32000']

        cmd, payload = build_cli_command('codex', 'hello', str(tmp_path), model='gpt-5.4', db=db)
        assert cmd[cmd.index('-c', cmd.index('-m')):cmd.index('-c', cmd.index('-m')) + 2] == [
            '-c', 'model_auto_compact_token_limit=136000']
        assert payload == b'hello'
        resume_cmd, _ = build_cli_command(
            'codex', 'hello', str(tmp_path), model='gpt-5.4', db=db, resume_session_id='sid-1')
        assert 'model_auto_compact_token_limit=136000' in resume_cmd
        # compact_only 与原生斜杠直通不得被阈值参数污染。
        slash_cmd, _ = build_cli_command(
            'codex', '/compact', str(tmp_path), model='gpt-5.4', db=db, native_slash=True)
        compact_cmd, _ = build_cli_command(
            'codex', '/compact', str(tmp_path), model='gpt-5.4', db=db, compact_only=True)
        assert 'model_auto_compact_token_limit=136000' not in slash_cmd
        assert 'model_auto_compact_token_limit=136000' not in compact_cmd

        # AGY 环境变量在百分比模式下按模型窗口夹紧，关闭时清除残留。
        agy_env = {'AGY_CLI_AUTO_COMPACT_OVERRIDE': '残留'}
        db.save_reported_window('agy', 'gemini-small-high', 200_000)
        _apply_agy_auto_compact_env(agy_env, db, 'gemini-small-xhigh')
        assert agy_env['AGY_CLI_AUTO_COMPACT_OVERRIDE'] == '100000'
        _apply_agy_auto_compact_env(agy_env, db, 'unknown')
        assert agy_env['AGY_CLI_AUTO_COMPACT_OVERRIDE'] == '524288'
        db.set_setting('ui_prefs', {})
        _apply_agy_auto_compact_env(agy_env, db, 'unknown')
        assert 'AGY_CLI_AUTO_COMPACT_OVERRIDE' not in agy_env
    finally:
        db.close()


def test_extract_turn_context_tokens_uses_last_step_not_sum():
    acc = StreamTurnAccumulator('claude', model='claude-test')
    acc.api_steps = [
        {'index': 1, 'input_tokens': 40_000, 'output_tokens': 10},
        {'index': 2, 'input_tokens': 60_000, 'output_tokens': 20},
    ]
    acc.input_tokens = 100_000
    terminal = {'stage_metrics': {'api_steps': acc.api_steps}}
    # 只能取最后一步的 60000，绝不能把多步累计 input_tokens=100000 当作窗口占用。
    assert _extract_turn_context_tokens(terminal, acc) == 60_000
    assert _extract_turn_context_tokens({'stage_metrics': {}}, acc) == 60_000

    # 最新 context_snapshot 优先于 API step。
    assert _extract_turn_context_tokens({
        'stage_metrics': {'context_snapshot': {'used': 88_000}, 'api_steps': acc.api_steps},
    }, acc) == 88_000
    # 瘦身后的 last_api_step 与 ctx_stats 回退。
    assert _extract_turn_context_tokens({
        'stage_metrics': {'last_api_step': {'input_tokens': 77_000}},
    }, acc) == 77_000
    assert _extract_turn_context_tokens({
        'stage_metrics': {'ctx_stats': [0, 12, 66_000, 10, None]},
    }, acc) == 66_000
    # ACP 适配器写入累加器的快照作为兜底。
    acc.api_steps = []
    acc.agy_context_snapshot = {'used': 91_000, 'size': 200_000}
    assert _extract_turn_context_tokens({'stage_metrics': {}}, acc) == 91_000


def test_should_schedule_threshold_auto_compact_gating(tmp_path):
    db = HubDatabase(tmp_path / 'gate.db')
    runner = ThreadRunManager(db, LocalExitProxyRouter(port=0))
    try:
        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': 50})
        acc = StreamTurnAccumulator('claude', model='claude-test')
        acc.api_steps = [{'input_tokens': 40_000}, {'input_tokens': 90_000}]
        acc.input_tokens = 130_000
        terminal = {'stage_metrics': {'api_steps': acc.api_steps}}
        # 最后一步 90000 未达到 claude 200k*50%=100000 阈值，累计值不能误触发。
        assert runner._should_schedule_threshold_auto_compact(
            't1', 'claude', acc, terminal, 'claude-test') is False
        acc.api_steps = [{'input_tokens': 40_000}, {'input_tokens': 120_000}]
        terminal = {'stage_metrics': {'api_steps': acc.api_steps}}
        assert runner._should_schedule_threshold_auto_compact(
            't1', 'claude', acc, terminal, 'claude-test') is True
        # AGY 不走通用回合后压缩，本轮已压缩或已取消也不触发。
        assert runner._should_schedule_threshold_auto_compact(
            't1', 'agy', acc, terminal, 'gemini-4-neon') is False
        acc.compact_phase = '已压缩上下文'
        assert runner._should_schedule_threshold_auto_compact(
            't1', 'claude', acc, terminal, 'claude-test') is False
        acc.compact_phase = ''
        runner._cancelled_threads.add('t1')
        assert runner._should_schedule_threshold_auto_compact(
            't1', 'claude', acc, terminal, 'claude-test') is False
        runner._cancelled_threads.discard('t1')
        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': 0})
        assert runner._should_schedule_threshold_auto_compact(
            't1', 'claude', acc, terminal, 'claude-test') is False
    finally:
        db.close()


def test_threshold_auto_compact_holds_slot_and_resumes_queue(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'queue.db')
    runner = ThreadRunManager(db, LocalExitProxyRouter(port=0))
    try:
        tid = 'thread-auto'
        started = asyncio.Event()
        release = asyncio.Event()
        calls = []
        unbound = []

        async def fake_compact(compact_db, compact_runner, thread_id, options):
            # 入口必须看到线程空闲，随后由 compact 自己重新占位。
            calls.append((compact_db, compact_runner, thread_id, options, compact_runner.is_running(thread_id)))
            compact_runner._compacting.add(thread_id)
            started.set()
            await release.wait()
            return {'mode': 'native'}

        monkeypatch.setattr(slash_commands, 'compact', fake_compact)
        monkeypatch.setattr(runner, '_unbind_engine_session',
                            lambda thread_id, engine: unbound.append((thread_id, engine)))

        queued_started = []

        async def fake_start_next(thread_id):
            queued_started.append(thread_id)
            runner._queued_turns.pop(thread_id, None)
            return True

        monkeypatch.setattr(runner, '_start_next_queued', fake_start_next)

        async def scenario():
            runner._queued_turns[tid] = [{'text': '排队消息'}]
            runner._schedule_threshold_auto_compact(tid, 'claude')
            # 同步占住运行位，排队消息此时无法抢跑。
            assert tid in runner._compacting and runner.is_running(tid)
            task = runner._auto_compact_tasks[tid]
            await started.wait()
            # 压缩进行中仍占位且尚未启动队列。
            assert tid in runner._compacting and runner.is_running(tid)
            assert queued_started == []
            release.set()
            await task
            assert calls and calls[0][0] is db and calls[0][1] is runner
            assert calls[0][2] == tid and calls[0][3] == {'engine': 'claude'}
            assert calls[0][4] is False
            # 压缩完成后释放占位并自动续跑未暂停队列，且不解绑原生 engine_session。
            assert tid not in runner._compacting
            assert queued_started == [tid]
            assert unbound == []

        asyncio.run(scenario())
    finally:
        db.close()


def test_threshold_auto_compact_keeps_paused_queue_paused(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'paused.db')
    runner = ThreadRunManager(db, LocalExitProxyRouter(port=0))
    try:
        tid = 'thread-paused'
        calls = []

        async def fake_compact(compact_db, compact_runner, thread_id, options):
            calls.append(thread_id)
            return {'mode': 'native'}

        monkeypatch.setattr(slash_commands, 'compact', fake_compact)
        queued_started = []

        async def fake_start_next(thread_id):
            queued_started.append(thread_id)
            return True

        monkeypatch.setattr(runner, '_start_next_queued', fake_start_next)

        async def scenario():
            runner._queued_turns[tid] = [{'text': '已暂停消息'}]
            runner._queue_paused[tid] = True
            runner._schedule_threshold_auto_compact(tid, 'workbuddy')
            task = runner._auto_compact_tasks[tid]
            await task
            assert calls == [tid]
            assert queued_started == []
            assert runner._queue_paused[tid] is True

        asyncio.run(scenario())
    finally:
        db.close()


FAKE_CODEX_APP_SERVER = r'''
import json, os, sys
from pathlib import Path

Path(os.environ['TRACE_FILE']).write_text(json.dumps(sys.argv, ensure_ascii=False))

def emit(**frame):
    print(json.dumps(frame), flush=True)

session = 0
for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get('method')
    if method is None:
        continue
    if method == 'initialized':
        continue
    key = frame.get('id')
    if method == 'initialize':
        emit(id=key, result=dict(protocolVersion=1))
    elif method == 'thread/start':
        session += 1
        emit(id=key, result=dict(thread=dict(id='thread-%s' % session)))
    elif method == 'turn/start':
        turn = dict(id='turn-1', status='completed')
        emit(id=key, result=dict(turn=turn))
        emit(method='turn/completed', params=dict(threadId=frame['params']['threadId'], turn=turn))
    else:
        emit(id=key, error=dict(code=-32601, message='unknown method'))
'''


def test_codex_app_server_wrapper_injects_limit_on_real_spawn(tmp_path, monkeypatch):
    """主对话 Codex 走 app-server 时，真实启动参数必须带上原生压缩阈值。"""
    import json
    import sys
    from pathlib import Path
    from modules.turn_control import TurnControl

    db = HubDatabase(tmp_path / 'wrapper.db')
    try:
        monkeypatch.setenv('HUB_RUNTIME_DIR', str(tmp_path / 'runtime'))
        fake = tmp_path / 'fake-codex'
        fake.write_text(f'#!{sys.executable}\n' + FAKE_CODEX_APP_SERVER, encoding='utf-8')
        fake.chmod(0o700)
        trace = tmp_path / 'argv.json'
        env = {'HOME': str(tmp_path), 'TRACE_FILE': str(trace)}

        # 关闭阈值时沿用原二进制，不额外创建包装脚本。
        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': 0})
        assert cr._codex_app_server_binary(db, 'gpt-5.4', str(fake)) == str(fake)

        db.set_setting('ui_prefs', {'auto_compact_threshold_pct': 80})
        wrapper = cr._codex_app_server_binary(db, 'gpt-5.4', str(fake))
        assert wrapper != str(fake) and Path(wrapper).is_file()

        async def scenario():
            acc = StreamTurnAccumulator('codex')
            return await cr.run_codex_server(
                binary=wrapper, env=env, preexec=None, workspace=str(tmp_path),
                prompt='hi', model='gpt-5.4', effort='', permission='auto', resume=None,
                attachments=[], control=TurnControl('turn-1', 'app-server', lambda _: None),
                acc=acc, progress=lambda: None, register=lambda _proc: None, reuse_pool=False)

        _acc, rc, error = asyncio.run(scenario())
        assert rc == 0, error
        argv = json.loads(trace.read_text(encoding='utf-8'))
        assert argv[0] == str(fake)
        assert '-c' in argv and 'model_auto_compact_token_limit=217600' in argv
        assert 'app-server' in argv and argv[-2:] == ['--listen', 'stdio://']
    finally:
        db.close()
