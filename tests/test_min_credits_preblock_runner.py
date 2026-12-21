"""发前最低可用积分水线硬拦截：主审提示词、主对话与子代理零 CLI 停机回归测试。"""
import asyncio
import inspect

import pytest

from modules import account_concurrency as ac
from modules import account_failover as af
from modules import cli_runners
from modules import engine_accounts as ea
from modules import subagent_harness as sh
from modules.cli_runners import ThreadRunManager, build_subagent_prompt_prefix
from modules.context_bridge import TurnContextPlan
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter

ACC2 = 'a' * 32
MODEL = 'gemini-4-neon-xhigh'


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """隔离账号 HOME、索引与出口，避免读写真实账号数据。"""
    home = tmp_path / 'home'
    (home / '.engine-accounts' / 'agy' / ACC2).mkdir(parents=True)
    for mod in (ea, af, cli_runners, sh):
        monkeypatch.setattr(mod, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(af, 'is_account_ready', lambda *a, **k: True)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: True)
    monkeypatch.setattr(cli_runners, 'schedule_auto_title', lambda *a, **k: None)
    monkeypatch.setattr(sh, 'snap_mod', None)
    db = HubDatabase(tmp_path / 'hub.db')
    db.set_setting(ea.INDEX, {'agy': {'active': 'default', 'items': [
        {'id': 'default', 'name': '5x'}, {'id': ACC2, 'name': '20X'}]},
        'workbuddy': {'active': 'default', 'items': [
            {'id': 'default', 'name': 'htw'}, {'id': ACC2, 'name': 'zyd'}]}})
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


# ---------------------------------------------------------------------------
# 1. 主审规则提示词：最低积分水线文案与签名兼容
# ---------------------------------------------------------------------------

def test_prompt_prefix_min_credits_boundary_and_signature_compat(monkeypatch):
    # 优先展示分渠道 + 倍率缩放水线摘要。
    monkeypatch.setattr(
        af, 'format_min_usable_credits_summary',
        lambda _db=None: 'WB国际 10@0.03× / WB国内 36@0.11×（按模型倍率缩放，总容量 20% 封顶）/ Qoder 15 / 其他 15 积分',
        raising=False,
    )
    prefix = build_subagent_prompt_prefix(
        'delegate', 'workbuddy', '测试任务', default_subagent_model='deepseek-v4.1-flash')
    assert '最低可用积分水线' in prefix
    assert 'WB国际 10@0.03×' in prefix
    assert 'WB国内 36@0.11×' in prefix
    assert '按模型倍率缩放，总容量 20% 封顶' in prefix
    assert '不同渠道与模型倍率按各自积分价值独立计算水线' in prefix
    assert '0× 限免模型豁免' in prefix
    assert '剩余积分低于水线的账号一律视同耗尽' in prefix
    assert '严禁继续强跑残血账号' in prefix
    assert '严禁自行查询或擅自改派其他渠道' in prefix

    # 无分渠道摘要函数时回退单值读取。
    monkeypatch.delattr(af, 'format_min_usable_credits_summary', raising=False)
    monkeypatch.setattr(af, 'get_min_usable_credits', lambda _db=None: 35.0, raising=False)
    fallback_single = build_subagent_prompt_prefix(
        'delegate', 'workbuddy', '测试任务', default_subagent_model='deepseek-v4.1-flash')
    assert '35 积分' in fallback_single

    # 账号模块未提供读取函数时回退默认 15 积分，且显式传参可覆盖。
    monkeypatch.delattr(af, 'get_min_usable_credits', raising=False)
    fallback = build_subagent_prompt_prefix('delegate', 'workbuddy', '测试任务')
    assert '15 积分' in fallback
    explicit = build_subagent_prompt_prefix(
        'delegate', 'workbuddy', '测试任务', min_usable_credits=12.5)
    assert '12.5 积分' in explicit

    # 原有调用方只传位置参数与既有关键字参数仍保持兼容。
    params = inspect.signature(build_subagent_prompt_prefix).parameters
    assert params['db'].default is None
    assert params['min_usable_credits'].default is None
    assert build_subagent_prompt_prefix('auto', 'agy', '请用子代理')
    reminder = ThreadRunManager._RESUME_RULE_REMINDER
    assert '最低积分水线' in reminder
    assert '渠道额度已耗尽' in reminder
    assert '残血号' in reminder
    assert '严禁擅自改派其他渠道' in reminder
    assert '询问用户' in reminder


# ---------------------------------------------------------------------------
# 2. 主对话 _run_turn_task 发前硬拦截
# ---------------------------------------------------------------------------

def _main_plan():
    return TurnContextPlan(resume_session_id=None, final_prompt='做任务', handoff_from='', synced_msg_count=0)


def _main_setup(db, ws, router, monkeypatch):
    tid = db.create_thread(workspace_dir=str(ws), preferred_engine='agy', preferred_model=MODEL)['id']
    msg = db.add_message(tid, 'assistant', '', engine='agy', status='streaming')
    runner = ThreadRunManager(db, router)
    calls = []

    async def fake_exec(**kwargs):
        calls.append({'acct': ea.active(db, kwargs['engine']), 'model': kwargs['model']})
        acc = kwargs['acc']
        acc.content = 'OK'
        acc.session_id = 's-ok'
        return acc, 0, ''

    monkeypatch.setattr(runner, '_execute_cli_once', fake_exec)
    return tid, msg['id'], runner, calls


def _assistant_message(db, tid):
    return [m for m in db.list_messages(tid) if m['role'] == 'assistant'][-1]


def test_main_preblock_blocks_before_cli_and_persists_error(hub, monkeypatch):
    db, ws, router = hub
    tid, msg_id, runner, calls = _main_setup(db, ws, router, monkeypatch)
    checked = []

    async def fake_check(db_arg, engine, account_id, model='', **kwargs):
        checked.append((engine, account_id, model, kwargs.get('scope')))
        return {
            'blocked': True,
            'all_accounts_exhausted': True,
            'account_id': account_id,
            'account_label': '5x',
            'credits_remaining': 8.0,
            'min_usable_credits': 20.0,
            'reason': 'below_min_usable_credits',
            'message': '当前账号剩余积分 8 低于最低可用积分水线 20，已发前停机',
        }

    monkeypatch.setattr(af, 'check_pre_turn_min_credits_block', fake_check, raising=False)
    asyncio.run(runner._run_turn_task(
        thread_id=tid, assistant_msg_id=msg_id, user_text='做任务', prior_messages=[],
        plan=_main_plan(), engine='agy', model=MODEL, effort='xhigh', effective_exit='oracle_sg',
        permission_mode='auto', workspace_dir=str(ws), allow_auto_switch=True))

    assert calls == []
    assert checked and checked[0][3] == 'main'
    msg = _assistant_message(db, tid)
    assert msg['status'] == 'error'
    assert '最低可用积分水线' in msg['error_text']
    assert '发前停机' in msg['error_text']


def test_main_native_slash_bypasses_preblock(hub, monkeypatch):
    db, ws, router = hub
    tid, msg_id, runner, calls = _main_setup(db, ws, router, monkeypatch)
    checked = []

    async def fake_check(*args, **kwargs):
        checked.append(1)
        return {'blocked': True, 'message': '不应拦截原生斜杠命令'}

    monkeypatch.setattr(af, 'check_pre_turn_min_credits_block', fake_check, raising=False)
    asyncio.run(runner._run_turn_task(
        thread_id=tid, assistant_msg_id=msg_id, user_text='/usage', prior_messages=[],
        plan=_main_plan(), engine='agy', model=MODEL, effort='xhigh', effective_exit='oracle_sg',
        permission_mode='auto', workspace_dir=str(ws), allow_auto_switch=True, native_slash=True))

    assert checked == []
    assert len(calls) == 1
    assert _assistant_message(db, tid)['status'] == 'done'


def test_main_preblock_switch_to_then_executes(hub, monkeypatch):
    db, ws, router = hub
    tid, msg_id, runner, calls = _main_setup(db, ws, router, monkeypatch)
    responses = [
        {'blocked': False, 'switch_to': ACC2, 'switch_to_label': '20X',
         'reason': '当前账号低于水线，切换至充足账号'},
        None,
    ]

    async def fake_check(*args, **kwargs):
        return responses.pop(0) if responses else None

    monkeypatch.setattr(af, 'check_pre_turn_min_credits_block', fake_check, raising=False)
    queue = runner.subscribe(tid)
    asyncio.run(runner._run_turn_task(
        thread_id=tid, assistant_msg_id=msg_id, user_text='做任务', prior_messages=[],
        plan=_main_plan(), engine='agy', model=MODEL, effort='xhigh', effective_exit='oracle_sg',
        permission_mode='auto', workspace_dir=str(ws), allow_auto_switch=True))

    assert [(c['acct'], c['model']) for c in calls] == [(ACC2, MODEL)]
    assert ea.active(db, 'agy') == ACC2
    msg = _assistant_message(db, tid)
    assert msg['status'] == 'done'
    assert msg['stage_metrics']['account_id'] == ACC2
    assert msg['stage_metrics']['account_switches'][0]['trigger'] == 'min_credits_preblock'
    events = []
    while not queue.empty():
        events.append(queue.get_nowait())
    assert any(e.get('type') == 'turn_account_switched' and e.get('to_account') == ACC2 for e in events)


# ---------------------------------------------------------------------------
# 3. 子代理发前硬拦截：零 CLI、释放槽位、不触发自动验收重试
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('exhausted', [True, False])
def test_subagent_preblock_zero_cli_releases_slot_and_skips_rework(hub, monkeypatch, exhausted):
    db, ws, _router = hub
    calls = []

    async def fake_exec(*cmd, env=None, **kwargs):
        calls.append(list(cmd))
        raise AssertionError('发前拦截命中后不得启动任何子进程')

    monkeypatch.setattr(sh.asyncio, 'create_subprocess_exec', fake_exec)

    async def no_pre_switch(*args, **kwargs):
        return None

    monkeypatch.setattr(af, 'maybe_pre_switch_account', no_pre_switch)
    checked = []

    async def fake_check(db_arg, engine, account_id, model='', **kwargs):
        checked.append((engine, account_id, model, kwargs.get('scope'), kwargs.get('explicit_account')))
        return {
            'blocked': True,
            'all_accounts_exhausted': exhausted,
            'account_id': account_id,
            'account_label': 'htw',
            'credits_remaining': 5.0,
            'min_usable_credits': 20.0,
            'reason': 'below_min_usable_credits',
            'message': '当前账号剩余积分 5 低于最低可用积分水线 20，已发前停机',
        }

    monkeypatch.setattr(af, 'check_pre_turn_min_credits_block', fake_check, raising=False)
    result = asyncio.run(sh.run_harness_subagent(
        'workbuddy', '修任务', str(ws), permission_mode='auto', model='deepseek-v4.1-flash',
        db=db, account='default', explicit_account=True,
        verify_cmds=['echo should-not-run'], acceptance='不得执行验收'))

    assert calls == []
    assert checked == [('workbuddy', 'default', 'deepseek-v4.1-flash', 'subagent', True)]
    assert result['ok'] is False
    assert result['status'] == 'error'
    assert result['all_accounts_exhausted'] is exhausted
    assert result['min_credits_preblocked'] is True
    assert '最低可用积分水线' in result['error']
    assert '发前停机' in result['error']
    assert '发前积分水线停机' in result['formatted_report']
    assert '最低可用积分水线' in result['formatted_report']
    row = db.get_subagent_run(result['run_id'])
    assert row['status'] == 'error'
    assert row['error_text'] == result['error']
    assert row['stage_metrics']['all_accounts_exhausted'] is exhausted
    assert row['stage_metrics']['min_credits_preblocked'] is True
    # 并发槽位必须零泄漏。
    assert ac.get_engine_inflight_counts('workbuddy', db=db) == {}
