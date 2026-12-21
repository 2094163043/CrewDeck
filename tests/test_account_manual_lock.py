"""全引擎通用：默认自动选号 + 按需手动锁定账号 的后端专项测试。

全部用例使用临时目录与隔离 SQLite HubDatabase，不触碰生产库、真实账号或外部进程。
覆盖：锁读取/校验/子代理回退、预检门控与显式绕过、主对话锁定执行、
子代理提示词与执行锁定、HTTP 偏好与账号路由的空锁表广播闭环。
"""
import asyncio
import datetime
import time

import pytest
from fastapi.testclient import TestClient

from modules import account_failover as af
from modules import cli_runners
from modules import engine_accounts as ea
from modules import http_routes as hr
from modules import subagent_harness as sh
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app

# 非默认账号必须是 32 位十六进制，才能映射到独立 HOME。
ACC1 = '1' * 32
ACC2 = '2' * 32
ACC3 = '3' * 32
MODEL = 'deepseek-v4.1-flash'
HEADERS = {'X-Real-IP': '100.127.255.255'}


@pytest.fixture(autouse=True)
def _isolate_access_mode(monkeypatch):
    """隔离临时 TestClient 鉴权：验收进程可能继承线上 HUB_ACCESS_MODE=password。"""
    monkeypatch.setenv('HUB_ACCESS_MODE', 'private')


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """隔离账号目录、默认登录态、台账路径与外部副作用。"""
    home = tmp_path / 'home'
    home.mkdir()
    for mod in (ea, af, cli_runners, sh):
        monkeypatch.setattr(mod, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    # 预建隔离账号目录，子代理进程拉起前会校验目录存在。
    for ident in (ACC1, ACC2, ACC3):
        (ea.ROOT / 'workbuddy' / ident).mkdir(parents=True, exist_ok=True)
    # 就绪判定与默认槽位登录态统一放行，聚焦锁定与切号主流程。
    monkeypatch.setattr(af, 'is_account_ready', lambda *a, **k: True)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: True)
    monkeypatch.setattr(cli_runners, 'schedule_auto_title', lambda *a, **k: None)
    # 关闭工作区快照与真实连接池清理，避免触碰外部进程。
    monkeypatch.setattr(sh, 'snap_mod', None)

    async def _noop_close():
        return None

    monkeypatch.setattr(hr, 'close_cli_pools', _noop_close)

    db = HubDatabase(tmp_path / 'hub.db')
    ws = tmp_path / 'ws'
    ws.mkdir()
    router = LocalExitProxyRouter()

    async def fake_before_turn(_exit):
        return {'ok': True, 'ip': '1.2.3.4'}

    monkeypatch.setattr(router, 'before_turn', fake_before_turn)
    runner = ThreadRunManager(db, router)
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    yield db, ws, runner
    af._MEM_EXHAUSTED.clear()
    af._MEM_CREDIT_SNAPSHOTS.clear()
    db.close()


def _seed(db, engine, rows, active):
    """按 (账号 id, 备注名) 增量写入账号索引，避免多引擎互相覆盖。"""
    existing = db.get_setting(ea.INDEX)
    existing = dict(existing) if isinstance(existing, dict) else {}
    existing[engine] = {'active': active, 'items': [{'id': ident, 'name': name} for ident, name in rows]}
    db.set_setting(ea.INDEX, existing)


def _credit_snapshot(db, engine, rows, now=None):
    """写入积分快照：rows 为 (账号 id, 剩余积分, 到期时间戳)。"""
    now = time.time() if now is None else now
    af.record_credit_quota_snapshots(db, engine, [
        {
            'account_id': ident,
            'display_mode': 'credits',
            'credits_remaining': remain,
            'credit_expiries': [{'expires_at': expire, 'remain': remain}],
        }
        for ident, remain, expire in rows
    ], now=now)
    return now


def _assistant(db, tid):
    return [m for m in db.list_messages(tid) if m['role'] == 'assistant'][-1]


def _new_thread(db, ws, engine='workbuddy'):
    return db.create_thread(workspace_dir=str(ws), preferred_engine=engine, preferred_model=MODEL)['id']


async def _run_turn(runner, ws, tid, engine='workbuddy', account=''):
    """启动一轮并等待后台任务收尾。"""
    extra = {'account': account} if account else {}
    await runner.start_turn(
        tid, '你好', engine, model=MODEL, effort='xhigh',
        exit_choice='oracle_sg', permission_mode='auto', workspace_dir=str(ws), **extra)
    task = runner._active_tasks.get(tid)
    if task is not None:
        await task


class _FrozenTimeModule:
    """仅冻结 account_failover 的 time.time，保证固定 reset 文案测试不随真实时钟漂移。"""

    def __init__(self, now):
        self._now = float(now)

    def time(self):
        return self._now

    def __getattr__(self, name):
        return getattr(time, name)


# WorkBuddy 国际站频率/额度限流文案：带 UTC+8 reset at，用于验证冷却落库与 reset_at 解析。
INTL_429_TEXT = ('429 usage exceeds frequency limit, please retry later; '
                 'your usage will reset at 2026-12-19 18:26:33 UTC+8')
_TZ8 = datetime.timezone(datetime.timedelta(hours=8))
INTL_FIXED_NOW = datetime.datetime(2026, 12, 19, 10, 0, 0, tzinfo=_TZ8).timestamp()
INTL_RESET_TS = datetime.datetime(2026, 12, 19, 18, 26, 33, tzinfo=_TZ8).timestamp()


def _prep_intl_accounts(db, engine, rows, active):
    """准备 WorkBuddy 国际站隔离账号目录与统一索引（底层共享 workbuddy 键）。"""
    existing = db.get_setting(ea.INDEX)
    existing = dict(existing) if isinstance(existing, dict) else {}
    existing['workbuddy'] = {
        'active': active,
        'items': [{'id': ident, 'name': name, 'site': 'International'} for ident, name in rows],
    }
    db.set_setting(ea.INDEX, existing)
    for ident, _name in rows:
        if ident != 'default':
            (ea.ROOT / 'workbuddy' / ident).mkdir(parents=True, exist_ok=True)


def _assert_intl_cooldown(db, engine, account, model=MODEL):
    """断言 account_exhausted_v1 已落库该账号，且 reset_at 解析为 2026-12-19 18:26:33 UTC+8。"""
    entries = db.get_setting(af.EXHAUSTED_SETTING_KEY) or {}
    matched = [entry for entry in entries.values()
               if isinstance(entry, dict)
               and entry.get('engine') == engine
               and entry.get('account_id') == account]
    assert matched, entries
    entry = matched[-1]
    assert entry['model'] == model
    assert entry['until'] == pytest.approx(INTL_RESET_TS, abs=1e-6)
    hit = af.get_account_cooldown(db, engine, account, model, now=INTL_FIXED_NOW + 1)
    assert hit and hit['until'] == pytest.approx(INTL_RESET_TS, abs=1e-6)
    return entry


def _install_main_exec(monkeypatch, runner, db, calls, replies):
    """用假执行替换真实 CLI，按当前绑定账号返回预设回复。"""

    async def fake_exec(*, acc, progress, engine, prompt_to_send, model, effort,
                        effective_exit, resume_session_id, **kw):
        acct = ea.active(db, engine)
        calls.append({'acct': acct, 'model': model, 'effort': effort, 'prompt': prompt_to_send})
        reply = replies.get(acct) or {}
        acc.content = reply.get('content', '')
        acc.session_id = reply.get('session_id', '')
        acc.tool_events = list(reply.get('tool_events') or [])
        return acc, reply.get('rc', 0), reply.get('stderr', '')

    monkeypatch.setattr(runner, '_execute_cli_once', fake_exec)


# ---- 1. 锁读取、校验与子代理回退 ----

def test_lock_read_validate_and_subagent_fallback(hub):
    db, _, _ = hub
    engine = 'workbuddy'
    _seed(db, engine, [('default', '默认'), (ACC1, 'A'), (ACC2, 'B')], ACC2)

    # 无锁：主审与子代理均返回空串，且不视为锁定。
    assert af.get_locked_account(db, engine) == ''
    assert af.get_subagent_locked_account(db, engine) == ''
    assert af.is_account_locked(db, engine) is False
    assert af.is_account_locked(db, engine, scope='subagent') is False
    before = ea.accounts(db, engine)
    assert {'active', 'items'} <= set(before)
    assert before['active'] == ACC2

    # 主审锁：子代理无独立锁时回退到主审锁。
    db.set_setting('ui_prefs', {'account_locks': {engine: ACC1}})
    assert af.get_locked_account(db, engine) == ACC1
    assert af.get_subagent_locked_account(db, engine) == ACC1
    assert af.is_account_locked(db, engine) is True
    # 读锁不得改变账号组结构。
    after = ea.accounts(db, engine)
    assert {'active', 'items'} <= set(after) and after == before

    # 子代理独立锁优先于主审锁；子代理锁不反向影响主审域。
    db.set_setting('ui_prefs', {
        'account_locks': {engine: ACC1},
        'subagent_account_locks': {engine: ACC2},
    })
    assert af.get_locked_account(db, engine) == ACC1
    assert af.get_subagent_locked_account(db, engine) == ACC2
    assert af.is_account_locked(db, engine, scope='main') is True
    assert af.is_account_locked(db, engine, scope='subagent') is True

    # 仅子代理锁时主审域不受影响。
    db.set_setting('ui_prefs', {'subagent_account_locks': {engine: ACC1}})
    assert af.is_account_locked(db, engine, scope='main') is False
    assert af.is_account_locked(db, engine, scope='subagent') is True

    # 锁定不存在账号：视为无锁。
    db.set_setting('ui_prefs', {'account_locks': {engine: ACC3}})
    assert af.get_locked_account(db, engine) == ''
    assert af.get_subagent_locked_account(db, engine) == ''
    assert af.is_account_locked(db, engine) is False

    # 账号被删除后旧锁自动失效。
    db.set_setting('ui_prefs', {'account_locks': {engine: ACC2}})
    ea.change(db, engine, remove=ACC2)
    assert af.get_locked_account(db, engine) == ''
    assert af.is_account_locked(db, engine) is False
    group = ea.accounts(db, engine)
    assert {'active', 'items'} <= set(group)
    assert group['active'] == 'default'
    assert [row['id'] for row in group['items']] == ['default', ACC1]


# ---- 2. 预检门控：锁定阻断与显式绕过 ----

def test_pre_switch_expiring_and_exhausted_gate_by_locks(hub):
    db, _, _ = hub
    engine = 'workbuddy'
    _seed(db, engine, [('default', '默认'), (ACC1, 'A'), (ACC2, 'B')], 'default')
    now = _credit_snapshot(db, engine, [
        ('default', 500, time.time() + 10 * 86400),
        (ACC1, 20, time.time() + 86400),
        (ACC2, 100, time.time() + 2 * 86400),
    ])

    # 未锁定：积分制多账号按最早到期优先预切。
    switched = asyncio.run(af.maybe_pre_switch_account(db, engine, 'default', now=now))
    assert switched and switched['trigger'] == 'expiring_credits'
    assert switched['to_account'] == ACC1
    assert ea.active(db, engine) == ACC1

    # 主审锁：即将到期优先预切被阻断，当前账号保持不变。
    ea.change(db, engine, activate='default')
    db.set_setting('ui_prefs', {'account_locks': {engine: ACC2}})
    assert asyncio.run(af.maybe_pre_switch_account(db, engine, 'default', now=now)) is None
    assert ea.active(db, engine) == 'default'

    # 子代理锁：只在子代理作用域阻断，主审作用域仍可正常预切。
    db.set_setting('ui_prefs', {'subagent_account_locks': {engine: ACC2}})
    assert asyncio.run(af.maybe_pre_switch_account(
        db, engine, 'default', now=now, lock_scope='subagent')) is None
    assert ea.active(db, engine) == 'default'
    switched = asyncio.run(af.maybe_pre_switch_account(
        db, engine, 'default', now=now, lock_scope='main'))
    assert switched and switched['to_account'] == ACC1

    # 耗尽预切：未锁定时仍按预检正常切号。
    ea.change(db, engine, activate='default')
    db.set_setting('ui_prefs', {})
    af.mark_account_exhausted(db, engine, 'default', MODEL, reason='HTTP 429 quota exceeded')
    switched = asyncio.run(af.maybe_pre_switch_account(
        db, engine, 'default', MODEL, now=now))
    assert switched and switched['trigger'] == 'precheck'
    assert switched['to_account'] == ACC1
    assert ea.active(db, engine) == ACC1

    # 主审锁与子代理锁分别阻断耗尽预切。
    ea.change(db, engine, activate='default')
    db.set_setting('ui_prefs', {'account_locks': {engine: ACC2}})
    assert asyncio.run(af.maybe_pre_switch_account(
        db, engine, 'default', MODEL, now=now)) is None
    assert ea.active(db, engine) == 'default'
    db.set_setting('ui_prefs', {'subagent_account_locks': {engine: ACC2}})
    assert asyncio.run(af.maybe_pre_switch_account(
        db, engine, 'default', MODEL, now=now, lock_scope='subagent')) is None
    assert ea.active(db, engine) == 'default'


def test_pre_switch_respect_lock_false_bypasses_lock(hub):
    db, _, _ = hub
    engine = 'workbuddy'
    _seed(db, engine, [('default', '默认'), (ACC1, 'A')], 'default')
    db.set_setting('ui_prefs', {'account_locks': {engine: 'default'}})
    af.mark_account_exhausted(db, engine, 'default', MODEL, reason='HTTP 429 quota exceeded')

    # 默认尊重锁：直接返回 None。
    assert asyncio.run(af.maybe_pre_switch_account(db, engine, 'default', MODEL)) is None
    assert ea.active(db, engine) == 'default'

    # 显式 respect_lock=False：允许绕过锁闸门执行耗尽预切。
    switched = asyncio.run(af.maybe_pre_switch_account(
        db, engine, 'default', MODEL, respect_lock=False))
    assert switched and switched['trigger'] == 'precheck'
    assert switched['to_account'] == ACC1
    assert ea.active(db, engine) == ACC1


# ---- 3. 主对话锁定执行 ----

def test_main_unlocked_precheck_and_runtime_failover(hub, monkeypatch):
    db, ws, runner = hub
    engine = 'agy'
    _seed(db, engine, [('default', '5x'), (ACC1, '20X')], 'default')

    # 未锁定：发前预检发现当前账号耗尽，自动切换到备用号。
    af.mark_account_exhausted(db, engine, 'default', MODEL, reason='HTTP 429 quota exceeded')
    tid = _new_thread(db, ws, engine)
    calls = []
    _install_main_exec(monkeypatch, runner, db, calls, {ACC1: {'content': 'OK_PRE'}})
    asyncio.run(_run_turn(runner, ws, tid, engine))
    assert [c['acct'] for c in calls] == [ACC1]
    assert ea.active(db, engine) == ACC1
    msg = _assistant(db, tid)
    assert msg['status'] == 'done'
    assert msg['stage_metrics']['account_id'] == ACC1
    assert msg['stage_metrics']['account_switches'][0]['trigger'] == 'precheck'

    # 新起一轮：运行中硬 429 仍允许自动切号并保留原模型。
    ea.change(db, engine, activate='default')
    af.clear_account_cooldown(db, engine, 'default')
    tid2 = _new_thread(db, ws, engine)
    calls2 = []
    _install_main_exec(monkeypatch, runner, db, calls2, {
        'default': {'rc': 1, 'stderr': 'HTTP 429 RESOURCE_EXHAUSTED'},
        ACC1: {'content': 'OK_SWITCH', 'session_id': 's-acc1'},
    })
    asyncio.run(_run_turn(runner, ws, tid2, engine))
    assert [(c['acct'], c['model']) for c in calls2] == [('default', MODEL), (ACC1, MODEL)]
    assert ea.active(db, engine) == ACC1
    msg2 = _assistant(db, tid2)
    assert msg2['status'] == 'done'
    assert msg2['stage_metrics']['account_id'] == ACC1
    assert msg2['stage_metrics']['account_switches']


def test_main_locked_account_forced_and_precheck_skipped(hub, monkeypatch):
    db, ws, runner = hub
    engine = 'agy'
    _seed(db, engine, [('default', '5x'), (ACC1, '20X')], ACC1)
    # 主审锁指向 default，即使全局 active 已是 ACC1 也必须强制走 default。
    db.set_setting('ui_prefs', {'account_locks': {engine: 'default'}})
    # 锁定账号已耗尽也不得触发预切，本轮直接以锁定账号执行。
    af.mark_account_exhausted(db, engine, 'default', MODEL, reason='HTTP 429 quota exceeded')
    tid = _new_thread(db, ws, engine)
    calls = []
    _install_main_exec(monkeypatch, runner, db, calls, {
        'default': {'content': 'LOCKED_RUN'},
        ACC1: {'content': 'SHOULD_NOT_RUN'},
    })
    asyncio.run(_run_turn(runner, ws, tid, engine))
    assert [c['acct'] for c in calls] == ['default']
    assert calls[0]['model'] == MODEL
    # 全局 active 保持原值，不被锁定轮次改写。
    assert ea.active(db, engine) == ACC1
    msg = _assistant(db, tid)
    assert msg['status'] == 'done'
    assert msg['stage_metrics']['account_id'] == 'default'
    # 预切被跳过时不应产生切号轨迹。
    assert not msg['stage_metrics'].get('account_switches')


def test_main_locked_hard_and_soft_429_never_switch(hub, monkeypatch):
    db, ws, runner = hub
    engine = 'agy'
    _seed(db, engine, [('default', '5x'), (ACC1, '20X')], ACC1)
    db.set_setting('ui_prefs', {'account_locks': {engine: 'default'}})

    # 硬 429：只跑锁定账号一次，绝不自动切号，也不误标全渠道耗尽。
    tid = _new_thread(db, ws, engine)
    calls = []
    _install_main_exec(monkeypatch, runner, db, calls, {
        'default': {'rc': 1, 'stderr': 'HTTP 429 RESOURCE_EXHAUSTED'},
        ACC1: {'content': 'SHOULD_NOT_RUN'},
    })
    asyncio.run(_run_turn(runner, ws, tid, engine))
    assert [c['acct'] for c in calls] == ['default']
    assert ea.active(db, engine) == ACC1
    msg = _assistant(db, tid)
    assert msg['status'] == 'error'
    assert '当前账号已手动锁定' in msg['error_text']
    assert '已尝试该渠道全部已登录可用账号' not in msg['error_text']

    # 软 429（退出码 0 的报错正文）：同样转成真实失败且不切号。
    soft = ('429 您的使用量已超出频率限制，将在 2026-12-08 12:10:03 UTC+8 重置，'
            '您也可以切换其他模型继续使用。')
    tid2 = _new_thread(db, ws, engine)
    calls2 = []
    _install_main_exec(monkeypatch, runner, db, calls2, {
        'default': {'rc': 0, 'content': soft},
        ACC1: {'content': 'SHOULD_NOT_RUN'},
    })
    asyncio.run(_run_turn(runner, ws, tid2, engine))
    assert [c['acct'] for c in calls2] == ['default']
    assert ea.active(db, engine) == ACC1
    msg2 = _assistant(db, tid2)
    assert msg2['status'] == 'error'
    assert '当前账号已手动锁定' in msg2['error_text']
    assert '已尝试该渠道全部已登录可用账号' not in msg2['error_text']


@pytest.mark.parametrize('kind', ['soft', 'hard'])
def test_main_locked_workbuddy_intl_429_records_cooldown(hub, monkeypatch, kind):
    """主会话手动锁定账号撞 WorkBuddy 国际站 429：不切号但必须落库冷却与 reset_at。"""
    db, ws, runner = hub
    monkeypatch.setattr(af, 'time', _FrozenTimeModule(INTL_FIXED_NOW))
    engine = 'workbuddy_intl'
    _prep_intl_accounts(db, engine, [('default', '5wb'), (ACC1, '5wb2')], ACC1)
    db.set_setting('ui_prefs', {'account_locks': {engine: 'default'}})
    tid = _new_thread(db, ws, engine)
    calls = []
    reply = ({'rc': 0, 'content': INTL_429_TEXT} if kind == 'soft'
             else {'rc': 1, 'stderr': INTL_429_TEXT})
    _install_main_exec(monkeypatch, runner, db, calls, {
        'default': reply,
        ACC1: {'content': 'SHOULD_NOT_RUN'},
    })
    asyncio.run(_run_turn(runner, ws, tid, engine))
    assert [c['acct'] for c in calls] == ['default']
    assert ea.active(db, engine) == ACC1
    msg = _assistant(db, tid)
    assert msg['status'] == 'error'
    assert '当前账号已手动锁定' in msg['error_text']
    assert '已尝试该渠道全部已登录可用账号' not in msg['error_text']
    _assert_intl_cooldown(db, engine, 'default')


@pytest.mark.parametrize('kind', ['soft', 'hard'])
def test_main_explicit_account_workbuddy_intl_429_records_cooldown(hub, monkeypatch, kind):
    """主会话显式指定账号撞 WorkBuddy 国际站 429：不切号但必须落库冷却与 reset_at。"""
    db, ws, runner = hub
    monkeypatch.setattr(af, 'time', _FrozenTimeModule(INTL_FIXED_NOW))
    engine = 'workbuddy_intl'
    _prep_intl_accounts(db, engine, [('default', '5wb'), (ACC1, '5wb2')], ACC1)
    tid = _new_thread(db, ws, engine)
    calls = []
    reply = ({'rc': 0, 'content': INTL_429_TEXT} if kind == 'soft'
             else {'rc': 1, 'stderr': INTL_429_TEXT})
    _install_main_exec(monkeypatch, runner, db, calls, {
        'default': reply,
        ACC1: {'content': 'SHOULD_NOT_RUN'},
    })
    asyncio.run(_run_turn(runner, ws, tid, engine, account='default'))
    assert [c['acct'] for c in calls] == ['default']
    assert ea.active(db, engine) == ACC1
    msg = _assistant(db, tid)
    assert msg['status'] == 'error'
    assert '本轮已显式指定账号' in msg['error_text']
    assert '已尝试该渠道全部已登录可用账号' not in msg['error_text']
    _assert_intl_cooldown(db, engine, 'default')


# ---- 4. 子代理提示词与执行锁定 ----

def test_subagent_prompt_prefix_lock_modes():
    common = dict(
        default_subagent_model=MODEL,
        default_subagent_effort='max',
        subagent_label='',
        default_subagent_account='default',
    )
    # 自动模式：命令行绝不含 --account。
    auto = cli_runners.build_subagent_prompt_prefix('delegate', 'workbuddy', '请委派子代理执行', **common)
    assert '--account' not in auto
    # 锁 default：即使锁定默认账号也要显式拼接 --account default，并带锁定描述。
    locked = cli_runners.build_subagent_prompt_prefix(
        'delegate', 'workbuddy', '请委派子代理执行',
        **dict(common, default_subagent_account_locked=True))
    assert '--account default' in locked
    assert '账号已锁定' in locked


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


class _FakeProc:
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


def _install_subagent_proc(monkeypatch, calls, *, default_reply, alt_reply):
    """按 HOME 分流：命中 ACC1 目录返回备用号回复，否则返回默认号回复。"""

    async def fake_exec(*cmd, env=None, **_kwargs):
        home = str((env or {}).get('HOME', ''))
        calls.append({'cmd': list(cmd), 'home': home})
        reply = alt_reply if ACC1 in home else default_reply
        return _FakeProc(
            stdout=reply.get('stdout', b''),
            stderr=reply.get('stderr', b''),
            rc=reply.get('rc', 0),
        )

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)


def _run_subagent(db, ws):
    return asyncio.run(sh.run_harness_subagent(
        'workbuddy', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, explicit_account=False))


def test_subagent_lock_forces_account_without_any_switch(hub, monkeypatch):
    db, ws, _ = hub
    _seed(db, 'workbuddy', [('default', '默认'), (ACC1, 'A')], 'default')
    # 历史偏好指向 ACC1，但子代理锁指向 default：必须强制走 default。
    db.set_setting('ui_prefs', {
        'default_subagent_account': ACC1,
        'subagent_account_locks': {'workbuddy': 'default'},
    })
    # 记录“ACC1 积分更早到期”，验证锁定后连预切都不会发生。
    _credit_snapshot(db, 'workbuddy', [
        ('default', 500, time.time() + 10 * 86400),
        (ACC1, 20, time.time() + 86400),
    ])
    calls = []
    _install_subagent_proc(
        monkeypatch, calls,
        default_reply={'stderr': b'HTTP 429 RESOURCE_EXHAUSTED\n', 'rc': 1},
        alt_reply={'stdout': b'done_by_acc1\n', 'rc': 0},
    )
    result = _run_subagent(db, ws)
    assert result['ok'] is False
    assert len(calls) == 1
    assert ACC1 not in calls[0]['home']
    assert ea.active(db, 'workbuddy') == 'default'
    assert '当前账号已手动锁定' in result['error']
    assert result['all_accounts_exhausted'] is False
    assert '已尝试该渠道全部已登录可用账号' not in result['error']
    row = db.get_subagent_run(result['run_id'])
    assert not row['stage_metrics'].get('all_accounts_exhausted')
    assert not row['stage_metrics'].get('account_switches')


def test_subagent_main_lock_fallback_forces_account(hub, monkeypatch):
    db, ws, _ = hub
    _seed(db, 'workbuddy', [('default', '默认'), (ACC1, 'A')], 'default')
    # 只有主审锁、没有独立子代理锁：子代理回退使用主审锁账号。
    db.set_setting('ui_prefs', {'account_locks': {'workbuddy': ACC1}})
    calls = []
    _install_subagent_proc(
        monkeypatch, calls,
        default_reply={'stdout': b'done_by_default\n', 'rc': 0},
        alt_reply={'stderr': b'HTTP 429 RESOURCE_EXHAUSTED\n', 'rc': 1},
    )
    result = _run_subagent(db, ws)
    assert result['ok'] is False
    assert len(calls) == 1
    assert ACC1 in calls[0]['home']
    assert ea.active(db, 'workbuddy') == 'default'
    assert '当前账号已手动锁定' in result['error']
    assert result['all_accounts_exhausted'] is False


def test_subagent_unlocked_auto_switch(hub, monkeypatch):
    db, ws, _ = hub
    _seed(db, 'workbuddy', [('default', '默认'), (ACC1, 'A')], 'default')
    calls = []
    _install_subagent_proc(
        monkeypatch, calls,
        default_reply={'stderr': b'HTTP 429 RESOURCE_EXHAUSTED\n', 'rc': 1},
        alt_reply={'stdout': b'done_by_acc1\n', 'rc': 0},
    )
    result = _run_subagent(db, ws)
    assert result['ok'] is True
    assert len(calls) == 2
    assert ACC1 in calls[1]['home']
    assert ea.active(db, 'workbuddy') == ACC1
    row = db.get_subagent_run(result['run_id'])
    assert row['stage_metrics'].get('account_switches')


def _run_intl_subagent(db, ws, **kwargs):
    return asyncio.run(sh.run_harness_subagent(
        'workbuddy_intl', '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', db=db, **kwargs))


def test_subagent_locked_workbuddy_intl_429_records_cooldown(hub, monkeypatch):
    """子代理账号锁定撞 WorkBuddy 国际站 429：不切号但必须落库冷却与 reset_at。"""
    db, ws, _ = hub
    monkeypatch.setattr(af, 'time', _FrozenTimeModule(INTL_FIXED_NOW))
    engine = 'workbuddy_intl'
    _prep_intl_accounts(db, engine, [('default', '5wb'), (ACC1, '5wb2')], 'default')
    db.set_setting('ui_prefs', {'subagent_account_locks': {engine: 'default'}})
    calls = []
    _install_subagent_proc(
        monkeypatch, calls,
        default_reply={'stdout': INTL_429_TEXT.encode(), 'rc': 0},
        alt_reply={'stdout': b'done_by_acc1\n', 'rc': 0},
    )
    result = _run_intl_subagent(db, ws, explicit_account=False)
    assert result['ok'] is False
    assert len(calls) == 1
    assert ACC1 not in calls[0]['home']
    assert ea.active(db, engine) == 'default'
    assert '当前账号已手动锁定' in result['error']
    assert result['all_accounts_exhausted'] is False
    _assert_intl_cooldown(db, engine, 'default')


def test_subagent_explicit_account_workbuddy_intl_429_records_cooldown(hub, monkeypatch):
    """子代理显式指定账号撞 WorkBuddy 国际站 429：不切号但必须落库冷却与 reset_at。"""
    db, ws, _ = hub
    monkeypatch.setattr(af, 'time', _FrozenTimeModule(INTL_FIXED_NOW))
    engine = 'workbuddy_intl'
    _prep_intl_accounts(db, engine, [('default', '5wb'), (ACC1, '5wb2')], 'default')
    calls = []
    _install_subagent_proc(
        monkeypatch, calls,
        default_reply={'stderr': (INTL_429_TEXT + '\n').encode(), 'rc': 1},
        alt_reply={'stdout': b'done_by_acc1\n', 'rc': 0},
    )
    result = _run_intl_subagent(db, ws, account='default', explicit_account=True)
    assert result['ok'] is False
    assert len(calls) == 1
    assert ACC1 not in calls[0]['home']
    assert ea.active(db, engine) == 'default'
    assert '本轮已显式指定账号' in result['error']
    assert result['all_accounts_exhausted'] is False
    _assert_intl_cooldown(db, engine, 'default')


def test_subagent_insufficient_time_workbuddy_intl_429_records_cooldown(hub, monkeypatch):
    """子代理剩余时间不足（time_left <= 15）不切号，但仍需落库 429 冷却与 reset_at。"""
    db, ws, _ = hub
    monkeypatch.setattr(af, 'time', _FrozenTimeModule(INTL_FIXED_NOW))
    engine = 'workbuddy_intl'
    _prep_intl_accounts(db, engine, [('default', '5wb'), (ACC1, '5wb2')], 'default')
    calls = []
    _install_subagent_proc(
        monkeypatch, calls,
        default_reply={'stdout': INTL_429_TEXT.encode(), 'rc': 0},
        alt_reply={'stdout': b'done_by_acc1\n', 'rc': 0},
    )
    result = asyncio.run(sh.run_harness_subagent(
        engine, '修任务', str(ws), permission_mode='plan',
        model=MODEL, effort='max', timeout_sec=15.0, db=db, explicit_account=False))
    assert result['ok'] is False
    assert len(calls) == 1
    assert ACC1 not in calls[0]['home']
    assert ea.active(db, engine) == 'default'
    assert '429 usage exceeds frequency limit' in result['error']
    assert result['all_accounts_exhausted'] is False
    _assert_intl_cooldown(db, engine, 'default')


# ---- 5. HTTP 路由闭环 ----

def _client(db, runner):
    return TestClient(build_api_app(db, runner.exit_router, runner),
                      headers=HEADERS, client=('127.0.0.1', 50001))


def _record_broadcasts(monkeypatch, runner):
    events = []
    monkeypatch.setattr(runner, 'broadcast_global', lambda event: events.append(event))
    return events


def _pref_events(events):
    return [event for event in events if event.get('type') == 'ui_prefs_updated']


def test_http_ui_prefs_lock_merge_unlock_and_empty_broadcast(hub, monkeypatch):
    db, _, runner = hub
    events = _record_broadcasts(monkeypatch, runner)
    with _client(db, runner) as client:
        # 首次写入主审锁。
        body = client.post('/api/ui-prefs', json={'account_locks': {'codex': ACC1}}).raise_for_status().json()
        assert body['ui_prefs']['account_locks'] == {'codex': ACC1}
        # 子代理锁独立写入，不覆盖已有主审锁。
        body = client.post('/api/ui-prefs',
                           json={'subagent_account_locks': {'workbuddy': ACC2}}).raise_for_status().json()
        assert body['ui_prefs']['account_locks'] == {'codex': ACC1}
        assert body['ui_prefs']['subagent_account_locks'] == {'workbuddy': ACC2}
        # 再写另一个引擎的主审锁：按引擎增量合并，互不覆盖。
        body = client.post('/api/ui-prefs',
                           json={'account_locks': {'agy': ACC3}}).raise_for_status().json()
        assert body['ui_prefs']['account_locks'] == {'codex': ACC1, 'agy': ACC3}
        assert body['ui_prefs']['subagent_account_locks'] == {'workbuddy': ACC2}
        # 空串解锁单个引擎，保留其它引擎锁。
        body = client.post('/api/ui-prefs',
                           json={'account_locks': {'codex': ''}}).raise_for_status().json()
        assert body['ui_prefs']['account_locks'] == {'agy': ACC3}
        # 解锁最后一枚主审锁：保留空字典而非删除键，供跨端广播清理旧锁。
        body = client.post('/api/ui-prefs',
                           json={'account_locks': {'agy': ''}}).raise_for_status().json()
        assert body['ui_prefs']['account_locks'] == {}
        # 子代理锁同样支持空串解锁并保留 {}。
        body = client.post('/api/ui-prefs',
                           json={'subagent_account_locks': {'workbuddy': ''}}).raise_for_status().json()
        assert body['ui_prefs']['subagent_account_locks'] == {}

    stored = db.get_setting('ui_prefs')
    assert stored['account_locks'] == {}
    assert stored['subagent_account_locks'] == {}
    # 广播必须明确下发空锁表，其他标签页才能清掉本地旧锁。
    pushed = _pref_events(events)
    assert pushed and pushed[-1]['ui_prefs']['account_locks'] == {}
    assert pushed[-1]['ui_prefs']['subagent_account_locks'] == {}


def test_http_switch_lock_unlock_and_stale_lock_clear(hub, monkeypatch):
    db, _, runner = hub
    _seed(db, 'workbuddy', [('default', '默认'), (ACC1, 'A'), (ACC2, 'B')], 'default')
    events = _record_broadcasts(monkeypatch, runner)
    with _client(db, runner) as client:
        # lock=true：切号同时上锁。
        body = client.post('/api/engine-accounts/workbuddy/switch',
                           json={'account': ACC1, 'lock': True}).raise_for_status().json()
        assert body['active'] == ACC1
        assert body['ui_prefs']['account_locks'] == {'workbuddy': ACC1}
        assert af.get_locked_account(db, 'workbuddy') == ACC1

        # lock=false：切号并解锁，广播携带空锁表 {}。
        body = client.post('/api/engine-accounts/workbuddy/switch',
                           json={'account': ACC2, 'lock': False}).raise_for_status().json()
        assert body['active'] == ACC2
        assert body['ui_prefs']['account_locks'] == {}
        assert af.get_locked_account(db, 'workbuddy') == ''
        assert any(event['ui_prefs'].get('account_locks') == {} for event in _pref_events(events))

        # 重新上锁后执行普通切号：与目标不一致的旧锁自动清除。
        client.post('/api/engine-accounts/workbuddy/switch',
                    json={'account': ACC1, 'lock': True}).raise_for_status()
        body = client.post('/api/engine-accounts/workbuddy/switch',
                           json={'account': ACC2}).raise_for_status().json()
        assert body['active'] == ACC2
        assert body['ui_prefs']['account_locks'] == {}
        assert af.get_locked_account(db, 'workbuddy') == ''

    assert db.get_setting('ui_prefs')['account_locks'] == {}


def test_http_remove_locked_account_clears_lock(hub, monkeypatch):
    db, _, runner = hub
    _seed(db, 'workbuddy', [('default', '默认'), (ACC1, 'A')], ACC1)
    db.set_setting('ui_prefs', {
        'account_locks': {'workbuddy': ACC1},
        'subagent_account_locks': {'workbuddy': ACC1},
    })
    events = _record_broadcasts(monkeypatch, runner)
    with _client(db, runner) as client:
        body = client.post('/api/engine-accounts/workbuddy/remove',
                           json={'account': ACC1}).raise_for_status().json()
    # 删除当前激活账号后回落到默认账号。
    assert body['active'] == 'default'
    assert body['ui_prefs']['account_locks'] == {}
    assert body['ui_prefs']['subagent_account_locks'] == {}
    stored = db.get_setting('ui_prefs')
    assert stored['account_locks'] == {}
    assert stored['subagent_account_locks'] == {}
    assert any(event['ui_prefs'].get('account_locks') == {} for event in _pref_events(events))


def test_http_switch_next_clears_lock_and_broadcasts_empty(hub, monkeypatch):
    db, _, runner = hub
    _seed(db, 'workbuddy', [('default', '默认'), (ACC1, 'A')], 'default')
    db.set_setting('ui_prefs', {'account_locks': {'workbuddy': 'default'}})
    events = _record_broadcasts(monkeypatch, runner)
    with _client(db, runner) as client:
        body = client.post('/api/engine-accounts/workbuddy/switch-next',
                           json={}).raise_for_status().json()
    assert body['switched'] is True
    assert body['active_account'] == ACC1
    assert body['ui_prefs']['account_locks'] == {}
    assert ea.active(db, 'workbuddy') == ACC1
    assert db.get_setting('ui_prefs')['account_locks'] == {}
    # 响应与广播都必须携带空锁表，避免前端残留旧锁。
    assert any(event['ui_prefs'].get('account_locks') == {} for event in _pref_events(events))
