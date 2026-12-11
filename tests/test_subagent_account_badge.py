"""子代理账号徽标专项测试：落库读写、摘要瘦身、账号元信息解析与端到端落库。"""
import asyncio
import sqlite3

import pytest

from modules import account_failover as af
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules import subagent_harness as sh
from modules.db import HubDatabase
from modules.http_routes import _slim_subagent_run

# 非默认账号必须是 32 位十六进制，才能映射到独立 HOME。
ACC2 = 'a' * 32
AGY_5X = 'b' * 32
AGY_20X = 'c' * 32
BOUND_A = 'd' * 32
BOUND_B = 'e' * 32
MODEL = 'deepseek-v4.1-flash'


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


@pytest.fixture
def hub(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    (home / '.engine-accounts' / 'workbuddy' / ACC2).mkdir(parents=True)
    # 账号 HOME 与索引根全部指向临时目录，避免污染真实账号。
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(af, 'HOME_DIR', home)
    monkeypatch.setattr(sh, 'HOME_DIR', home)
    monkeypatch.setattr(af, 'is_account_ready', lambda *args, **kwargs: True)
    # 默认槽位视为已登录，账号组才会保留 default 项。
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *args, **kwargs: True)
    monkeypatch.setattr(sh, 'snap_mod', None)
    db = HubDatabase(tmp_path / 'hub.db')
    db.set_setting(ea.INDEX, {
        'workbuddy': {'active': 'default', 'items': [
            {'id': 'default', 'name': '主账号'}, {'id': ACC2, 'name': '备用账号'}]},
        'agy': {'active': 'default', 'items': [
            {'id': 'default', 'name': '默认账号'},
            {'id': AGY_5X, 'name': '5x'}, {'id': AGY_20X, 'name': '20X'}]},
        'codex': {'active': 'default', 'items': [{'id': 'default', 'name': '默认账号'}]},
        'droid': {'active': 'default', 'items': [{'id': 'default', 'name': '默认账号'}]},
    })
    ws = tmp_path / 'ws'
    ws.mkdir()
    af._MEM_EXHAUSTED.clear()
    yield db, ws
    af._MEM_EXHAUSTED.clear()
    db.close()


# ---------------------------------------------------------------- 数据库读写

def test_create_subagent_run_round_trips_account_meta(tmp_path):
    """创建记录时写入的账号字段，详情与列表查询都应原样读回。"""
    db = HubDatabase(tmp_path / 'badge.db')
    try:
        db.create_subagent_run('sa_meta', thread_id='th_meta', message_id=7,
                               stage_metrics={'account_id': 'acc1', 'account_label': '备用账号'})
        row = db.get_subagent_run('sa_meta')
        assert row['stage_metrics']['account_id'] == 'acc1'
        assert row['stage_metrics']['account_label'] == '备用账号'
        listed = db.list_subagent_runs_for_message('th_meta', 7)
        assert len(listed) == 1
        assert listed[0]['stage_metrics']['account_id'] == 'acc1'
        assert listed[0]['stage_metrics']['account_label'] == '备用账号'
    finally:
        db.close()


def test_create_subagent_run_defaults_stage_metrics_to_empty_object(tmp_path):
    """不传或传非 dict 时统一落空对象字符串 '{}'，避免非法 JSON。"""
    db = HubDatabase(tmp_path / 'badge.db')
    try:
        db.create_subagent_run('sa_none', thread_id='th_empty', message_id=1)
        db.create_subagent_run('sa_bad', thread_id='th_empty', message_id=1, stage_metrics='not-a-dict')
        assert db.get_subagent_run('sa_none')['stage_metrics'] == {}
        assert db.get_subagent_run('sa_bad')['stage_metrics'] == {}
        with sqlite3.connect(db.db_path) as conn:
            raw = dict(conn.execute(
                'SELECT id, stage_metrics_json FROM subagent_runs WHERE id IN (?, ?)',
                ('sa_none', 'sa_bad')).fetchall())
        assert raw == {'sa_none': '{}', 'sa_bad': '{}'}
    finally:
        db.close()


# ---------------------------------------------------------------- 摘要瘦身

def test_slim_subagent_run_keeps_account_meta_drops_heavy_payload():
    """瘦身结果保留账号徽标字段，同时剔除 api_steps、phases 等大对象且不原地改入参。"""
    run = {
        'id': 'sa_slim', 'task': '短任务', 'status': 'done',
        'stage_metrics': {
            'account_id': 'acc1', 'account_label': '备用账号',
            'cost_known': True, 'cost_usd': 0.01,
            'api_steps': [{'input_tokens': 1, 'blob': 'x' * 5000}],
            'phases': {'tools': {'duration_ms': 12}},
            'steps': [{'title': '步骤'}],
            'tool_calls': [{'name': 'read'}],
            'pricing': {'multiplier': 1.0},
            'events': [{'kind': 'delta'}],
        },
    }
    slim = _slim_subagent_run(run)
    assert slim is not run
    metrics = slim['stage_metrics']
    assert metrics['account_id'] == 'acc1'
    assert metrics['account_label'] == '备用账号'
    assert metrics['cost_known'] is True
    assert metrics['cost_usd'] == 0.01
    for key in ('api_steps', 'phases', 'steps', 'tool_calls', 'pricing', 'events'):
        assert key not in metrics
    # 入参保持完整，供详情抽屉继续读取原始大对象。
    assert 'api_steps' in run['stage_metrics']
    assert 'phases' in run['stage_metrics']
    # 非 dict 的 stage_metrics 原样透传，非 dict 的入参直接返回。
    assert _slim_subagent_run({'stage_metrics': None})['stage_metrics'] is None
    assert _slim_subagent_run(None) is None


# ---------------------------------------------------------------- 账号元信息解析

def test_resolve_run_account_meta_named_accounts(hub):
    """WorkBuddy 具名子号与 default 槽位具名、AGY 具名账号都按账号 id 取备注名。"""
    db, _ = hub
    assert sh._resolve_run_account_meta(db, 'workbuddy', 'default') == ('default', '主账号')
    assert sh._resolve_run_account_meta(db, 'workbuddy', ACC2) == (ACC2, '备用账号')
    assert sh._resolve_run_account_meta(db, 'agy', AGY_5X) == (AGY_5X, '5x')
    assert sh._resolve_run_account_meta(db, 'agy', AGY_20X) == (AGY_20X, '20X')


def test_resolve_run_account_meta_default_accounts(hub):
    """Codex 与 Droid 的 default 槽位统一展示为「默认账号」。"""
    db, _ = hub
    assert sh._resolve_run_account_meta(db, 'codex', 'default') == ('default', '默认账号')
    assert sh._resolve_run_account_meta(db, 'droid', 'default') == ('default', '默认账号')


def test_resolve_run_account_meta_gateway_binding_uses_account_id(hub):
    """网关绑定名按传入账号 id 精确读取，不因当前激活账号不同而串号。"""
    db, _ = hub
    # 当前激活仍是 default，但本次运行账号是另一个绑定账号。
    db.set_setting(gb.BINDINGS, {'codex': {
        BOUND_A: {'name': '渠道甲', 'provider_id': 'p1'},
        BOUND_B: {'name': '渠道乙', 'provider_id': 'p2'},
    }})
    assert sh._resolve_run_account_meta(db, 'codex', BOUND_A, {'id': 'p1'}) == (BOUND_A, '渠道甲')
    assert sh._resolve_run_account_meta(db, 'codex', BOUND_B, {'id': 'p2'}) == (BOUND_B, '渠道乙')
    # 两个绑定账号互不串名，也不会误用 default 的展示名。
    assert ea.active(db, 'codex') == 'default'


# ---------------------------------------------------------------- 端到端落库

def test_run_harness_records_initial_and_final_account_meta(hub, monkeypatch):
    """普通完成：建记录即带初始账号，最终落库仍保留同一账号。"""
    db, ws = hub
    captured = {}
    original_create = HubDatabase.create_subagent_run

    def spy_create(self, run_id='', **kwargs):
        captured.setdefault('stage_metrics', kwargs.get('stage_metrics'))
        return original_create(self, run_id, **kwargs)

    monkeypatch.setattr(HubDatabase, 'create_subagent_run', spy_create)

    async def fake_exec(*cmd, env=None, **_kwargs):
        return FakeProc(stdout=b'done\n', rc=0)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False))
    assert result['ok'] is True
    # 建记录时已写入当前生效账号，卡片首屏无需等待首次 persist。
    assert captured['stage_metrics']['account_id'] == 'default'
    assert captured['stage_metrics']['account_label'] == '主账号'
    assert {'runner_pid', 'runner_pgid', 'runner_host', 'runner_mode'} <= set(captured['stage_metrics'])
    row = db.get_subagent_run(result['run_id'])
    assert row['stage_metrics']['account_id'] == 'default'
    assert row['stage_metrics']['account_label'] == '主账号'


def test_run_harness_failover_refreshes_account_meta(hub, monkeypatch):
    """自动切号：备用账号触发 429 后切至 main，落库账号字段实时更新为新账号。"""
    db, ws = hub
    # 初始激活为具名子号「备用账号」，备用账号为 default 槽位的「main」。
    db.set_setting(ea.INDEX, {'workbuddy': {'active': ACC2, 'items': [
        {'id': 'default', 'name': '主账号'}, {'id': ACC2, 'name': '备用账号'}]}})
    calls = []

    async def fake_exec(*cmd, env=None, **_kwargs):
        calls.append(list(cmd))
        if ACC2 in str((env or {}).get('HOME', '')):
            return FakeProc(stderr=b'HTTP 429 RESOURCE_EXHAUSTED\n', rc=1)
        return FakeProc(stdout=b'done_by_main\n', rc=0)

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)
    result = asyncio.run(sh.run_harness_subagent('workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False))
    assert result['ok'] is True
    assert len(calls) == 2
    assert ea.active(db, 'workbuddy') == 'default'
    row = db.get_subagent_run(result['run_id'])
    # 切号后账号 id 与展示名都必须同步为新账号，不能停留在备用账号。
    assert row['stage_metrics']['account_id'] == 'default'
    assert row['stage_metrics']['account_label'] == '主账号'
    switch = row['stage_metrics']['account_switches'][0]
    assert (switch['from_account'], switch['from_label']) == (ACC2, '备用账号')
    assert (switch['to_account'], switch['to_label']) == ('default', '主账号')
