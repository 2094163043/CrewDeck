"""中途切号分段封账测试：覆盖子代理与主对话两条链路。

验证切号前旧账号非零消耗按段封账到 stage_metrics['account_usage_segments']，
顶层五项计费字段始终等于「历史封账段之和 + 当前累加器实时值」，
零消耗不写空段，连续多次切号不重复累加。
"""
import asyncio
import importlib.util
import sys
from pathlib import Path

import pytest

# 隔离副本的 modules/ 仅包含被改动文件且没有 __init__.py，Python 会优先导入主工作区的同名包；
# 此时先把副本中的两个被测模块装入 modules 命名空间，确保测试验证的是本次隔离副本的改动。
_PROJECT_ROOT = Path(__file__).resolve().parents[1]
_MODULES_DIR = _PROJECT_ROOT / 'modules'
if ((_MODULES_DIR / 'subagent_harness.py').is_file()
        and (_MODULES_DIR / 'cli_runners.py').is_file()
        and not (_MODULES_DIR / '__init__.py').exists()):
    import modules as _modules_pkg

    def _load_isolated_module(name: str) -> None:
        spec = importlib.util.spec_from_file_location(f'modules.{name}', _MODULES_DIR / f'{name}.py')
        module = importlib.util.module_from_spec(spec)
        sys.modules[f'modules.{name}'] = module
        setattr(_modules_pkg, name, module)
        spec.loader.exec_module(module)

    # subagent_harness 顶层依赖 cli_runners，先装载 cli_runners。
    _load_isolated_module('cli_runners')
    _load_isolated_module('subagent_harness')

from modules import account_failover as af
from modules import cli_runners
from modules import engine_accounts as ea
from modules import subagent_harness as sh
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.telemetry_core import estimate_turn_cost_usd

# 非默认账号必须是 32 位十六进制，才能映射到独立 HOME。
ACC2 = 'a' * 32
ACC3 = 'b' * 32
SUB_MODEL = 'deepseek-v4.1-flash'
MAIN_MODEL = 'gemini-4-neon-xhigh'
USAGE_FIELDS = ('input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd')


class _FakeStream:
    """同一条字节流同时支持 stdout 异步迭代与 stderr.read() 排空。"""

    def __init__(self, data: bytes):
        self._data, self._pos = data, 0

    def __aiter__(self):
        return self

    async def __anext__(self):
        if self._pos >= len(self._data):
            raise StopAsyncIteration
        end = self._data.find(b'\n', self._pos)
        end = len(self._data) if end < 0 else end + 1
        chunk = self._data[self._pos:end]
        self._pos = end
        return chunk

    async def read(self, size: int = -1):
        chunk = self._data[self._pos:self._pos + size] if size > 0 else self._data[self._pos:]
        self._pos += len(chunk)
        return chunk


class _FakeStdin:
    def write(self, data):
        pass

    async def drain(self):
        pass

    def close(self):
        pass


class FakeProc:
    """假异步子进程：按预设输出与退出码结束。"""

    def __init__(self, stdout: bytes = b'', stderr: bytes = b'', rc: int = 0):
        self.stdout = _FakeStream(stdout)
        self.stderr = _FakeStream(stderr)
        self.stdin = _FakeStdin()
        self.returncode = None
        self._rc = rc

    @property
    def pid(self):
        # 让 _stop_group 的 os.killpg 直接抛 ProcessLookupError，避免误杀真实进程。
        raise ProcessLookupError

    async def wait(self):
        self.returncode = self._rc
        return self._rc


def _expected_cost(engine: str, model: str, usage: dict) -> float:
    """按遥测同口径估算单账号本段费用。"""
    return estimate_turn_cost_usd(
        engine, model,
        int(usage.get('input_tokens', 0)),
        int(usage.get('cached_tokens', 0)),
        int(usage.get('output_tokens', 0)),
        1.0,
    )


def _assert_totals(metrics: dict, segments: list[dict], current_usage: dict, *, engine: str, model: str) -> None:
    """断言顶层五项 = 历史封账段之和 + 当前累加器实时值，且 stage_metrics 同名字段一致。"""
    expected = {key: 0 for key in USAGE_FIELDS}
    for segment in segments:
        for key in USAGE_FIELDS:
            expected[key] += segment.get(key, 0)
    for key in USAGE_FIELDS:
        expected[key] += current_usage.get(key, 0)
    for key in ('input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens'):
        assert metrics[key] == expected[key]
        assert metrics['stage_metrics'][key] == expected[key]
    current_cost = current_usage.get('cost_usd')
    if current_cost is None:
        current_cost = _expected_cost(engine, model, current_usage)
    expected_cost = expected['cost_usd'] + current_cost
    assert metrics['cost_usd'] == pytest.approx(round(expected_cost, 6), abs=1e-6)
    assert metrics['stage_metrics']['cost_usd'] == pytest.approx(round(expected_cost, 6), abs=1e-6)


# ---------------------------------------------------------------------------
# 子代理链路（subagent_harness.py）
# ---------------------------------------------------------------------------

@pytest.fixture
def sub_hub(tmp_path, monkeypatch):
    """隔离子代理账号 HOME、索引与数据库，避免读写真实账号。"""
    home = tmp_path / 'home'
    for acct in (ACC2, ACC3):
        (home / '.engine-accounts' / 'workbuddy' / acct).mkdir(parents=True)
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(af, 'HOME_DIR', home)
    monkeypatch.setattr(sh, 'HOME_DIR', home)
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *args, **kwargs: True)
    monkeypatch.setattr(sh, 'snap_mod', None)
    db = HubDatabase(tmp_path / 'hub.db')
    db.set_setting(ea.INDEX, {'workbuddy': {'active': 'default', 'items': [
        {'id': 'default', 'name': 'htw'},
        {'id': ACC2, 'name': 'zyd'},
        {'id': ACC3, 'name': 'lq'},
    ]}})
    ws = tmp_path / 'ws'
    ws.mkdir()
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    yield db, ws
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    db.close()


def _install_subagent_proc(monkeypatch, replies: dict, usage: dict) -> list[str]:
    """安装假子进程并按账号向当前累加器注入 token 用量，返回账号调用顺序。"""
    calls: list[str] = []
    created: list[object] = []
    original_acc = sh.cli.StreamTurnAccumulator

    def tracked_acc(*args, **kwargs):
        inst = original_acc(*args, **kwargs)
        created.append(inst)
        return inst

    monkeypatch.setattr(sh.cli, 'StreamTurnAccumulator', tracked_acc)

    async def fake_exec(*cmd, env=None, **_kwargs):
        home = str((env or {}).get('HOME', ''))
        if ACC3 in home:
            acct = ACC3
        elif ACC2 in home:
            acct = ACC2
        else:
            acct = 'default'
        calls.append(acct)
        if created:
            # 累加器刚创建即注入本账号的净增量，模拟 CLI 已上报的 token 与费用。
            spec = usage.get(acct, {})
            for key in USAGE_FIELDS:
                setattr(created[-1], key, spec.get(key, 0))
        reply = replies.get(acct, {})
        return FakeProc(stdout=reply.get('stdout', b''), stderr=reply.get('stderr', b''),
                        rc=reply.get('rc', 0))

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    return calls


def _run_subagent(db, ws, **kwargs):
    return asyncio.run(sh.run_harness_subagent(
        'workbuddy', '修任务', str(ws), permission_mode='plan',
        model=SUB_MODEL, effort='max', db=db, explicit_account=False, **kwargs))


def test_subagent_single_failover_seals_old_account_usage(sub_hub, monkeypatch):
    """单次切号 A->B：A 的非零消耗封成一段，顶层为 A 段 + B 实时值。"""
    db, ws = sub_hub
    usage_a = {'input_tokens': 1000, 'cached_tokens': 100, 'output_tokens': 500, 'reasoning_tokens': 100}
    usage_b = {'input_tokens': 2000, 'cached_tokens': 200, 'output_tokens': 800, 'reasoning_tokens': 50}
    calls = _install_subagent_proc(monkeypatch, {
        'default': {'stderr': b'HTTP 429 RESOURCE_EXHAUSTED\n', 'rc': 1},
        ACC2: {'stdout': b'done_by_zyd\n', 'rc': 0},
    }, {'default': usage_a, ACC2: usage_b})
    result = _run_subagent(db, ws)
    assert result['ok'] is True
    assert calls == ['default', ACC2]
    row = db.get_subagent_run(result['run_id'])
    metrics = row['stage_metrics']
    segments = metrics.get('account_usage_segments') or []
    assert len(segments) == 1
    seg = segments[0]
    assert seg['account_id'] == 'default'
    assert seg['account_label'] == 'htw'
    assert seg['model'] == SUB_MODEL
    assert (seg['input_tokens'], seg['cached_tokens'], seg['output_tokens'], seg['reasoning_tokens']) == (
        1000, 100, 500, 100)
    expected_a_cost = _expected_cost('workbuddy', SUB_MODEL, usage_a)
    expected_b_cost = _expected_cost('workbuddy', SUB_MODEL, usage_b)
    assert seg['cost_usd'] == pytest.approx(expected_a_cost, abs=1e-9)
    assert seg['started_at'] <= seg['ended_at']
    # 顶层与 stage_metrics 同名字段都应等于旧段 + 新账号实时值，不丢旧账号费用。
    assert row['input_tokens'] == 3000
    assert row['cached_tokens'] == 300
    assert row['output_tokens'] == 1300
    assert row['reasoning_tokens'] == 150
    assert row['cost_usd'] == pytest.approx(round(expected_a_cost + expected_b_cost, 6), abs=1e-6)
    for key in USAGE_FIELDS:
        assert metrics[key] == pytest.approx(row[key], abs=1e-6)


def test_subagent_consecutive_failovers_keep_each_segment_net(sub_hub, monkeypatch):
    """连续切号 A->B->C：每段只封当次账号净增量，不把前段重复累加到新段。"""
    db, ws = sub_hub
    usage_a = {'input_tokens': 1000, 'cached_tokens': 100, 'output_tokens': 400, 'reasoning_tokens': 40}
    usage_b = {'input_tokens': 2000, 'cached_tokens': 200, 'output_tokens': 600, 'reasoning_tokens': 60}
    usage_c = {'input_tokens': 3000, 'cached_tokens': 300, 'output_tokens': 900, 'reasoning_tokens': 90}
    calls = _install_subagent_proc(monkeypatch, {
        'default': {'stderr': b'HTTP 429 RESOURCE_EXHAUSTED\n', 'rc': 1},
        ACC2: {'stderr': b'HTTP 429 RESOURCE_EXHAUSTED\n', 'rc': 1},
        ACC3: {'stdout': b'done_by_lq\n', 'rc': 0},
    }, {'default': usage_a, ACC2: usage_b, ACC3: usage_c})
    result = _run_subagent(db, ws)
    assert result['ok'] is True
    assert calls == ['default', ACC2, ACC3]
    row = db.get_subagent_run(result['run_id'])
    metrics = row['stage_metrics']
    segments = metrics.get('account_usage_segments') or []
    assert [seg['account_id'] for seg in segments] == ['default', ACC2]
    assert segments[0]['input_tokens'] == 1000
    # B 段必须是 B 自己的净增量，不能把 A 段再次叠进来。
    assert segments[1]['input_tokens'] == 2000
    assert segments[1]['output_tokens'] == 600
    assert segments[1]['reasoning_tokens'] == 60
    expected_cost = sum(_expected_cost('workbuddy', SUB_MODEL, u) for u in (usage_a, usage_b, usage_c))
    assert row['input_tokens'] == 6000
    assert row['cached_tokens'] == 600
    assert row['output_tokens'] == 1900
    assert row['reasoning_tokens'] == 190
    assert row['cost_usd'] == pytest.approx(round(expected_cost, 6), abs=1e-6)
    _assert_totals(row, segments, usage_c, engine='workbuddy', model=SUB_MODEL)


def test_subagent_zero_usage_old_account_writes_no_empty_segment(sub_hub, monkeypatch):
    """旧账号 0 消耗切号：即使正文是 429 报错也不得写空段或估算出脏消耗。"""
    db, ws = sub_hub
    soft_429 = '429 您的使用量已超出频率限制，将在 2026-12-08 12:10:03 UTC+8 重置，您也可以切换其他模型继续使用。\n'
    usage_b = {'input_tokens': 2000, 'cached_tokens': 200, 'output_tokens': 800, 'reasoning_tokens': 50}
    calls = _install_subagent_proc(monkeypatch, {
        'default': {'stdout': soft_429.encode(), 'rc': 0},
        ACC2: {'stdout': b'done_by_zyd\n', 'rc': 0},
    }, {'default': {}, ACC2: usage_b})
    result = _run_subagent(db, ws)
    assert result['ok'] is True
    assert calls == ['default', ACC2]
    row = db.get_subagent_run(result['run_id'])
    metrics = row['stage_metrics']
    assert (metrics.get('account_usage_segments') or []) == []
    expected_b_cost = _expected_cost('workbuddy', SUB_MODEL, usage_b)
    assert row['input_tokens'] == 2000
    assert row['output_tokens'] == 800
    assert row['cost_usd'] == pytest.approx(round(expected_b_cost, 6), abs=1e-6)


def test_subagent_switch_moment_new_acc_zero_keeps_old_segment_total(sub_hub, monkeypatch):
    """切号后新账号仍为 0 token 时落库，顶层五项仍保留旧账号封账段之和。"""
    db, ws = sub_hub
    # 本场景只保留两个账号：A 有消耗，B 切号后 0 消耗且直接耗尽，验证顶层不归零。
    db.set_setting(ea.INDEX, {'workbuddy': {'active': 'default', 'items': [
        {'id': 'default', 'name': 'htw'},
        {'id': ACC2, 'name': 'zyd'},
    ]}})
    usage_a = {'input_tokens': 1200, 'cached_tokens': 120, 'output_tokens': 450, 'reasoning_tokens': 30}
    calls = _install_subagent_proc(monkeypatch, {
        'default': {'stderr': b'HTTP 429 RESOURCE_EXHAUSTED\n', 'rc': 1},
        ACC2: {'stderr': b'HTTP 429 RESOURCE_EXHAUSTED\n', 'rc': 1},
    }, {'default': usage_a, ACC2: {}})
    result = _run_subagent(db, ws)
    assert result['ok'] is False
    assert calls == ['default', ACC2]
    row = db.get_subagent_run(result['run_id'])
    metrics = row['stage_metrics']
    segments = metrics.get('account_usage_segments') or []
    assert len(segments) == 1
    assert segments[0]['account_id'] == 'default'
    expected_a_cost = _expected_cost('workbuddy', SUB_MODEL, usage_a)
    assert row['input_tokens'] == 1200
    assert row['cached_tokens'] == 120
    assert row['output_tokens'] == 450
    assert row['reasoning_tokens'] == 30
    assert row['cost_usd'] == pytest.approx(round(expected_a_cost, 6), abs=1e-6)
    _assert_totals(row, segments, {}, engine='workbuddy', model=SUB_MODEL)


# ---------------------------------------------------------------------------
# 主对话链路（cli_runners.py）
# ---------------------------------------------------------------------------

@pytest.fixture
def main_hub(tmp_path, monkeypatch):
    """隔离主对话账号 HOME、索引与出口，避免读写真实账号数据。"""
    home = tmp_path / 'home'
    for acct in (ACC2, ACC3):
        (home / '.engine-accounts' / 'agy' / acct).mkdir(parents=True)
    for mod in (ea, af, cli_runners):
        monkeypatch.setattr(mod, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(af, 'is_account_ready', lambda *a, **k: True)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: True)
    monkeypatch.setattr(cli_runners, 'schedule_auto_title', lambda *a, **k: None)
    db = HubDatabase(tmp_path / 'hub.db')
    db.set_setting(ea.INDEX, {'agy': {'active': 'default', 'items': [
        {'id': 'default', 'name': '5x'},
        {'id': ACC2, 'name': '20X'},
        {'id': ACC3, 'name': '30X'},
    ]}})
    ws = tmp_path / 'ws'
    ws.mkdir()
    router = LocalExitProxyRouter()

    async def fake_before_turn(_exit):
        return {'ok': True, 'ip': '1.2.3.4'}

    monkeypatch.setattr(router, 'before_turn', fake_before_turn)
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    yield db, ws, router
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    db.close()


def _setup_main(db, ws, router, monkeypatch, replies: dict):
    """建线程并替换主执行入口，按账号注入回复与 token 用量。"""
    tid = db.create_thread(workspace_dir=str(ws), preferred_engine='agy',
                           preferred_model=MAIN_MODEL)['id']
    calls: list[str] = []
    runner = ThreadRunManager(db, router)

    async def fake_exec(*, acc, progress, engine, prompt_to_send, model, effort,
                        effective_exit, resume_session_id, **kw):
        acct = ea.active(db, engine)
        calls.append(acct)
        reply = replies.get(acct, {})
        for key in USAGE_FIELDS:
            setattr(acc, key, reply.get(key, 0))
        acc.content = reply.get('content', '')
        acc.session_id = reply.get('session_id', '')
        acc.tool_events = list(reply.get('tool_events') or [])
        acc.agy_verification_required = bool(reply.get('agy_verification_required', False))
        return acc, reply.get('rc', 0), reply.get('stderr', '')

    monkeypatch.setattr(runner, '_execute_cli_once', fake_exec)
    return tid, calls, runner


def _drain(queue):
    items = []
    while not queue.empty():
        items.append(queue.get_nowait())
    return items


def _assistant(db, tid):
    return [m for m in db.list_messages(tid) if m['role'] == 'assistant'][-1]


async def _run_main_turn(runner, ws, tid):
    await runner.start_turn(
        tid, '你好', 'agy', model=MAIN_MODEL, effort='xhigh',
        exit_choice='oracle_sg', permission_mode='auto', workspace_dir=str(ws))
    task = runner._active_tasks.get(tid)
    if task is not None:
        await task


def test_main_single_failover_seals_old_account_usage(main_hub, monkeypatch):
    """主对话单次切号 A->B：旧账号消耗封段，顶层等于旧段 + 新账号实时值。"""
    db, ws, router = main_hub
    usage_a = {'input_tokens': 1000, 'cached_tokens': 100, 'output_tokens': 500, 'reasoning_tokens': 100}
    usage_b = {'input_tokens': 2000, 'cached_tokens': 200, 'output_tokens': 800, 'reasoning_tokens': 50}
    tid, calls, runner = _setup_main(db, ws, router, monkeypatch, {
        'default': {'rc': 1, 'stderr': 'RESOURCE_EXHAUSTED: individual quota reached', **usage_a},
        ACC2: {'content': 'OK20X', **usage_b},
    })
    asyncio.run(_run_main_turn(runner, ws, tid))
    assert calls == ['default', ACC2]
    msg = _assistant(db, tid)
    assert msg['status'] == 'done'
    segments = msg['stage_metrics'].get('account_usage_segments') or []
    assert len(segments) == 1
    seg = segments[0]
    assert seg['account_id'] == 'default'
    assert seg['account_label'] == '5x'
    assert seg['model'] == MAIN_MODEL
    assert (seg['input_tokens'], seg['cached_tokens'], seg['output_tokens'], seg['reasoning_tokens']) == (
        1000, 100, 500, 100)
    expected_a_cost = _expected_cost('agy', MAIN_MODEL, usage_a)
    expected_b_cost = _expected_cost('agy', MAIN_MODEL, usage_b)
    assert seg['cost_usd'] == pytest.approx(expected_a_cost, abs=1e-9)
    assert seg['started_at'] <= seg['ended_at']
    assert msg['input_tokens'] == 3000
    assert msg['cached_tokens'] == 300
    assert msg['output_tokens'] == 1300
    assert msg['reasoning_tokens'] == 150
    assert msg['cost_usd'] == pytest.approx(round(expected_a_cost + expected_b_cost, 6), abs=1e-6)
    for key in USAGE_FIELDS:
        assert msg['stage_metrics'][key] == pytest.approx(msg[key], abs=1e-6)


def test_main_consecutive_failovers_keep_each_segment_net(main_hub, monkeypatch):
    """主对话连续切号 A->B->C：每段只封本账号净增量，最终汇总三段。"""
    db, ws, router = main_hub
    usage_a = {'input_tokens': 1000, 'cached_tokens': 100, 'output_tokens': 400, 'reasoning_tokens': 40}
    usage_b = {'input_tokens': 2000, 'cached_tokens': 200, 'output_tokens': 600, 'reasoning_tokens': 60}
    usage_c = {'input_tokens': 3000, 'cached_tokens': 300, 'output_tokens': 900, 'reasoning_tokens': 90}
    tid, calls, runner = _setup_main(db, ws, router, monkeypatch, {
        'default': {'rc': 1, 'stderr': 'RESOURCE_EXHAUSTED: individual quota reached', **usage_a},
        ACC2: {'rc': 1, 'stderr': 'RESOURCE_EXHAUSTED: individual quota reached', **usage_b},
        ACC3: {'content': 'OK30X', **usage_c},
    })
    asyncio.run(_run_main_turn(runner, ws, tid))
    assert calls == ['default', ACC2, ACC3]
    msg = _assistant(db, tid)
    assert msg['status'] == 'done'
    segments = msg['stage_metrics'].get('account_usage_segments') or []
    assert [seg['account_id'] for seg in segments] == ['default', ACC2]
    assert segments[0]['input_tokens'] == 1000
    # B 段不得包含 A 段，防止连续切号重复累加。
    assert segments[1]['input_tokens'] == 2000
    assert segments[1]['output_tokens'] == 600
    assert segments[1]['reasoning_tokens'] == 60
    expected_cost = sum(_expected_cost('agy', MAIN_MODEL, u) for u in (usage_a, usage_b, usage_c))
    assert msg['input_tokens'] == 6000
    assert msg['cached_tokens'] == 600
    assert msg['output_tokens'] == 1900
    assert msg['reasoning_tokens'] == 190
    assert msg['cost_usd'] == pytest.approx(round(expected_cost, 6), abs=1e-6)
    _assert_totals(msg, segments, usage_c, engine='agy', model=MAIN_MODEL)


def test_main_zero_usage_old_account_writes_no_empty_segment(main_hub, monkeypatch):
    """主对话旧账号 0 消耗切号：429 报错正文不得被估算成消耗或写出空段。"""
    db, ws, router = main_hub
    soft = ('429 您的使用量已超出频率限制，将在 2026-12-08 12:10:03 UTC+8 重置，'
            '您也可以切换其他模型继续使用。')
    usage_b = {'input_tokens': 2000, 'cached_tokens': 200, 'output_tokens': 800, 'reasoning_tokens': 50}
    tid, calls, runner = _setup_main(db, ws, router, monkeypatch, {
        'default': {'rc': 0, 'content': soft, 'tool_events': [{'title': '读配置', 'status': 'done'}]},
        ACC2: {'content': '续跑完成', **usage_b},
    })
    asyncio.run(_run_main_turn(runner, ws, tid))
    assert calls == ['default', ACC2]
    msg = _assistant(db, tid)
    assert msg['status'] == 'done'
    metrics = msg['stage_metrics']
    assert (metrics.get('account_usage_segments') or []) == []
    expected_b_cost = _expected_cost('agy', MAIN_MODEL, usage_b)
    assert msg['input_tokens'] == 2000
    assert msg['cached_tokens'] == 200
    assert msg['output_tokens'] == 800
    assert msg['reasoning_tokens'] == 50
    assert msg['cost_usd'] == pytest.approx(round(expected_b_cost, 6), abs=1e-6)
    assert metrics['input_tokens'] == 2000
    assert metrics['cost_usd'] == pytest.approx(round(expected_b_cost, 6), abs=1e-6)


def test_main_switch_moment_new_acc_zero_keeps_old_segment_total(main_hub, monkeypatch):
    """主对话切号瞬间新 acc=0：progress 广播与最终落库均保留旧账号封账段之和。"""
    db, ws, router = main_hub
    # 本场景只保留两个账号：A 有消耗，B 切号后 0 消耗且直接耗尽，验证顶层不归零。
    db.set_setting(ea.INDEX, {'agy': {'active': 'default', 'items': [
        {'id': 'default', 'name': '5x'},
        {'id': ACC2, 'name': '20X'},
    ]}})
    usage_a = {'input_tokens': 1200, 'cached_tokens': 120, 'output_tokens': 450, 'reasoning_tokens': 30}
    tid, calls, runner = _setup_main(db, ws, router, monkeypatch, {
        'default': {'rc': 1, 'stderr': 'RESOURCE_EXHAUSTED: individual quota reached', **usage_a},
        ACC2: {'rc': 1, 'stderr': 'RESOURCE_EXHAUSTED: individual quota reached'},
    })
    thread_q = runner.subscribe(tid)
    asyncio.run(_run_main_turn(runner, ws, tid))
    assert calls == ['default', ACC2]
    # 切号后立即 progress()：新累加器为 0，但广播顶层仍应等于旧账号封账段。
    switch_events = []
    for event in _drain(thread_q):
        if event.get('type') != 'turn_update':
            continue
        telemetry = event.get('telemetry') or {}
        stage_metrics = telemetry.get('stage_metrics') or {}
        segments = stage_metrics.get('account_usage_segments') or []
        if len(segments) == 1 and segments[0].get('account_id') == 'default':
            switch_events.append(telemetry)
    assert switch_events, '切号后应立即广播携带封账段的遥测'
    expected_a_cost = _expected_cost('agy', MAIN_MODEL, usage_a)
    for telemetry in switch_events:
        assert telemetry['input_tokens'] == 1200
        assert telemetry['cached_tokens'] == 120
        assert telemetry['output_tokens'] == 450
        assert telemetry['reasoning_tokens'] == 30
        assert telemetry['cost_usd'] == pytest.approx(round(expected_a_cost, 6), abs=1e-6)
        assert telemetry['stage_metrics']['input_tokens'] == 1200
        assert telemetry['stage_metrics']['cost_usd'] == pytest.approx(round(expected_a_cost, 6), abs=1e-6)
    msg = _assistant(db, tid)
    assert msg['status'] == 'error'
    segments = msg['stage_metrics'].get('account_usage_segments') or []
    assert len(segments) == 1
    assert segments[0]['account_id'] == 'default'
    assert msg['input_tokens'] == 1200
    assert msg['cached_tokens'] == 120
    assert msg['output_tokens'] == 450
    assert msg['reasoning_tokens'] == 30
    assert msg['cost_usd'] == pytest.approx(round(expected_a_cost, 6), abs=1e-6)
    _assert_totals(msg, segments, {}, engine='agy', model=MAIN_MODEL)
