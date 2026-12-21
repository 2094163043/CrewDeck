"""主对话账号自动切号：运行时切号、软 429 续跑、预检、全耗尽与开关关闭。"""
import asyncio
import json
import time

import pytest

from modules import account_failover as af, cli_runners, engine_accounts as ea
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter

# 非默认账号必须是 32 位十六进制，才能映射到独立 HOME。
ACC2 = 'a' * 32
MODEL = 'gemini-4-neon-xhigh'


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """隔离账号 HOME、索引与出口，避免读写真实账号数据。"""
    home = tmp_path / 'home'
    (home / '.engine-accounts' / 'agy' / ACC2).mkdir(parents=True)
    for mod in (ea, af, cli_runners):
        monkeypatch.setattr(mod, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    # 账号可用性与默认槽位登录态都视为就绪，聚焦切号主流程。
    monkeypatch.setattr(af, 'is_account_ready', lambda *a, **k: True)
    monkeypatch.setattr(ea, 'default_account_logged_in', lambda *a, **k: True)
    monkeypatch.setattr(cli_runners, 'schedule_auto_title', lambda *a, **k: None)
    db = HubDatabase(tmp_path / 'hub.db')
    db.set_setting(ea.INDEX, {'agy': {'active': 'default', 'items': [
        {'id': 'default', 'name': '5x'}, {'id': ACC2, 'name': '20X'}]}})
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


def _setup(db, ws, router, monkeypatch, replies, *, engine='agy'):
    """建线程并装上假执行，返回线程 id、调用记录与运行管理器。"""
    tid = db.create_thread(workspace_dir=str(ws), preferred_engine=engine,
                           preferred_model=MODEL)['id']
    calls = []
    runner = ThreadRunManager(db, router)

    async def fake_exec(*, acc, progress, engine, prompt_to_send, model, effort,
                        effective_exit, resume_session_id, **kw):
        acct = ea.active(db, engine)  # 当前绑定的账号
        calls.append({'acct': acct, 'model': model, 'effort': effort, 'prompt': prompt_to_send})
        reply = replies[acct]
        acc.content = reply.get('content', '')
        acc.session_id = reply.get('session_id', '')
        acc.tool_events = list(reply.get('tool_events') or [])
        acc.agy_verification_required = bool(reply.get('agy_verification_required', False))
        return acc, reply.get('rc', 0), reply.get('stderr', '')

    monkeypatch.setattr(runner, '_execute_cli_once', fake_exec)
    return tid, calls, runner


def _drain(queue):
    """取出队列中的全部事件，避免断言受广播时序影响。"""
    items = []
    while not queue.empty():
        items.append(queue.get_nowait())
    return items


def _assistant(db, tid):
    return [m for m in db.list_messages(tid) if m['role'] == 'assistant'][-1]


async def _run_turn(runner, ws, tid, *, engine='agy', model=MODEL):
    """启动一轮并等待后台任务收尾；任务可能先于 start_turn 返回即完成并自行移除句柄。"""
    await runner.start_turn(
        tid, '你好', engine, model=model, effort='xhigh',
        exit_choice='oracle_sg', permission_mode='auto', workspace_dir=str(ws))
    task = runner._active_tasks.get(tid)
    if task is not None:
        await task


def test_runtime_failover_preserves_model_and_session(hub, monkeypatch):
    db, ws, router = hub
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {
        'default': {'rc': 1, 'stderr': 'RESOURCE_EXHAUSTED: individual quota reached'},
        ACC2: {'content': 'OK20X', 'session_id': 's20x'}})
    global_q, thread_q = runner.subscribe_global(), runner.subscribe(tid)
    asyncio.run(_run_turn(runner, ws, tid))
    # 切号后必须严格沿用原模型与原思考深度，并落到第二个账号。
    assert [(c['acct'], c['model'], c['effort']) for c in calls] == [
        ('default', MODEL, 'xhigh'), (ACC2, MODEL, 'xhigh')]
    assert ea.active(db, 'agy') == ACC2
    changed = [e for e in _drain(global_q) if e.get('type') == 'engine_account_changed']
    assert changed and changed[-1]['auto_switched'] and changed[-1]['preserve_model']
    assert any(e.get('type') == 'turn_account_switched' for e in _drain(thread_q))
    msg = _assistant(db, tid)
    assert msg['status'] == 'done' and msg['stage_metrics']['account_id'] == ACC2
    assert msg['stage_metrics']['account_switches']
    assert db.get_thread(tid)['engine_sessions'][ea.scoped('agy', ACC2)]['session_id'] == 's20x'


def test_soft_429_rc0_and_midturn_continuation(hub, monkeypatch):
    db, ws, router = hub
    soft = ('429 您的使用量已超出频率限制，将在 2026-12-08 12:10:03 UTC+8 重置，'
            '您也可以切换其他模型继续使用。')
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {
        'default': {'rc': 0, 'content': soft, 'tool_events': [{'title': '读配置', 'status': 'done'}]},
        ACC2: {'content': '续跑完成'}})
    asyncio.run(_run_turn(runner, ws, tid))
    assert len(calls) == 2
    # 新账号要拿到已完成步骤，但绝不能把 429 报错正文当成产出喂回去。
    assert '<account_failover_continuation>' in calls[1]['prompt']
    assert '读配置' in calls[1]['prompt']
    assert '超出频率限制' not in calls[1]['prompt']
    assert _assistant(db, tid)['status'] == 'done'


def test_precheck_skips_exhausted_account(hub, monkeypatch):
    db, ws, router = hub
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {ACC2: {'content': 'OK20X'}})
    af.mark_account_exhausted(db, 'agy', 'default', MODEL, reason='quota')
    asyncio.run(_run_turn(runner, ws, tid))
    assert len(calls) == 1 and calls[0]['acct'] == ACC2
    msg = _assistant(db, tid)
    assert msg['status'] == 'done'
    assert msg['stage_metrics']['account_switches'][0]['trigger'] == 'precheck'


def test_all_accounts_exhausted_clear_error(hub, monkeypatch):
    db, ws, router = hub
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {
        'default': {'rc': 1, 'stderr': 'HTTP 429 quota exceeded'},
        ACC2: {'rc': 1, 'stderr': 'HTTP 429 quota exceeded'}})
    asyncio.run(_run_turn(runner, ws, tid))
    assert len(calls) == 2
    msg = _assistant(db, tid)
    assert msg['status'] == 'error'
    assert '已尝试该渠道全部已登录可用账号' in msg['error_text']


def test_disabled_pref_no_failover(hub, monkeypatch):
    db, ws, router = hub
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {'default': {'rc': 1, 'stderr': 'HTTP 429'}})
    db.set_setting('ui_prefs', {'auto_switch_account': False})
    asyncio.run(_run_turn(runner, ws, tid))
    # 开关显式关闭时只跑当前账号，绝不自动切换。
    assert len(calls) == 1
    assert ea.active(db, 'agy') == 'default'
    assert _assistant(db, tid)['status'] == 'error'


def test_runtime_failover_records_cooldown_once_and_broadcasts(hub, monkeypatch):
    """允许自动切号时，冷却落库与 usage_updated 广播都只触发一次。"""
    db, ws, router = hub
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {
        'default': {'rc': 1, 'stderr': 'RESOURCE_EXHAUSTED: individual quota reached'},
        ACC2: {'content': 'OK20X'}})
    global_q = runner.subscribe_global()
    recorded = []
    marked = []
    original_record = af.record_cooldown_and_notify
    original_mark = af.mark_account_exhausted

    def record_spy(*args, **kwargs):
        recorded.append((args, kwargs))
        return original_record(*args, **kwargs)

    def mark_spy(*args, **kwargs):
        marked.append(args)
        return original_mark(*args, **kwargs)

    monkeypatch.setattr(af, 'record_cooldown_and_notify', record_spy)
    monkeypatch.setattr(af, 'mark_account_exhausted', mark_spy)
    asyncio.run(_run_turn(runner, ws, tid))
    assert len(calls) == 2
    assert ea.active(db, 'agy') == ACC2
    assert len(recorded) == 1 and recorded[0][0][2] == 'default'
    assert callable(recorded[0][1]['broadcaster'])
    assert [args[2] for args in marked] == ['default']
    usage_events = [e for e in _drain(global_q) if e.get('type') == 'usage_updated']
    assert len(usage_events) == 1
    assert usage_events[0]['engine'] == 'agy'
    assert usage_events[0]['account'] == 'default'
    assert usage_events[0]['cooldowns_changed'] is True


def test_all_accounts_exhausted_when_backup_already_in_cooldown(hub, monkeypatch):
    db, ws, router = hub
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {
        'default': {'rc': 1, 'stderr': 'HTTP 429 quota exceeded'}})
    # 预先把备号置为冷却态：唯一可用账号 429 后应直接报全耗尽错误，不再尝试任何账号。
    af.mark_account_exhausted(db, 'agy', ACC2, MODEL, reason='cooldown')
    asyncio.run(_run_turn(runner, ws, tid))
    assert len(calls) == 1
    msg = _assistant(db, tid)
    assert msg['status'] == 'error'
    assert '已尝试该渠道全部已登录可用账号' in msg['error_text']
    # 全耗尽错误必须明示未自动跨渠道改派，切渠道只能由用户决定。
    assert '未自动切换其他渠道' in msg['error_text']


def test_workbuddy_expiring_credits_pre_switch(hub, monkeypatch):
    """方案 A：WorkBuddy 积分快照未耗尽但同站有更早到期账号时，发前直接切号。"""
    db, ws, router = hub
    wb_model = 'deepseek-v4.1-flash'
    db.set_setting(ea.INDEX, {'workbuddy': {'active': 'default', 'items': [
        {'id': 'default', 'name': 'htw'}, {'id': ACC2, 'name': 'zyd'}]}})
    now = time.time()
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        {'account_id': 'default', 'display_mode': 'credits', 'credits_remaining': 500,
         'credit_expiries': [{'expires_at': now + 10 * 86400, 'remain': 500}]},
        {'account_id': ACC2, 'display_mode': 'credits', 'credits_remaining': 20,
         'credit_expiries': [{'expires_at': now + 86400, 'remain': 20}]},
    ], now=now)
    tid, calls, runner = _setup(db, ws, router, monkeypatch,
                                {ACC2: {'content': 'OK_WB'}}, engine='workbuddy')
    global_q = runner.subscribe_global()
    asyncio.run(_run_turn(runner, ws, tid, engine='workbuddy', model=wb_model))
    # 当前账号未耗尽，首轮就应直接落到最早到期账号，且只执行一次。
    assert [(c['acct'], c['model']) for c in calls] == [(ACC2, wb_model)]
    changed = [e for e in _drain(global_q) if e.get('type') == 'engine_account_changed']
    assert changed and changed[-1].get('trigger') == 'expiring_credits'
    assert '即将到期' in changed[-1].get('reason', '')
    msg = _assistant(db, tid)
    assert msg['status'] == 'done'
    assert msg['stage_metrics']['account_switches'][0]['trigger'] == 'expiring_credits'
    assert msg['stage_metrics']['account_id'] == ACC2


def test_workbuddy_zero_rate_model_skips_expiring_pre_switch(hub, monkeypatch, tmp_path):
    """0x 限免模型免积分：0 积分账号不耗尽，且发前不触发即将到期积分切号。"""
    db, ws, router = hub
    pkg = tmp_path / 'wb-cli'
    (pkg / 'bin').mkdir(parents=True)
    binary = pkg / 'bin' / 'workbuddy'
    (pkg / 'product.json').write_text(json.dumps({'models': [
        {'id': 'free-model', 'credits': 'x0.00'},
    ]}), encoding='utf-8')
    monkeypatch.setitem(af.ENGINE_SPECS['workbuddy'], 'binary', str(binary))
    db.set_setting(ea.INDEX, {'workbuddy': {'active': 'default', 'items': [
        {'id': 'default', 'name': 'htw', 'site': 'China'},
        {'id': ACC2, 'name': 'zyd', 'site': 'China'}]}})
    now = time.time()
    af.record_credit_quota_snapshots(db, 'workbuddy', [
        {'account_id': 'default', 'display_mode': 'credits', 'credits_remaining': 500,
         'credit_expiries': [{'expires_at': now + 10 * 86400, 'remain': 500}]},
        {'account_id': ACC2, 'display_mode': 'credits', 'credits_remaining': 0,
         'credit_expiries': [{'expires_at': now + 86400, 'remain': 0}]},
    ], now=now)
    # 当前账号 0x 模型评估为免费可用，不因备号更早到期而预切。
    verdict = af.evaluate_account_quota(db, 'workbuddy', 'default', 'free-model', now=now)
    assert verdict['status'] == 'available' and verdict['billing_mode'] == 'free'
    assert asyncio.run(
        af.maybe_pre_switch_account(db, 'workbuddy', 'default', 'free-model', now=now)
    ) is None
    assert ea.active(db, 'workbuddy') == 'default'
    # 0 积分备号在候选池中仍可用，且不按到期/积分排序。
    rows = af.list_eligible_accounts(db, 'workbuddy', 'default', 'free-model', now=now)
    assert [row['account_id'] for row in rows] == ['default', ACC2]
    tid, calls, runner = _setup(db, ws, router, monkeypatch,
                                {'default': {'content': 'OK_FREE'}}, engine='workbuddy')
    asyncio.run(_run_turn(runner, ws, tid, engine='workbuddy', model='free-model'))
    assert [(c['acct'], c['model']) for c in calls] == [('default', 'free-model')]
    assert _assistant(db, tid)['status'] == 'done'


def test_agy_resource_exhausted_rc0_switches_account(hub, monkeypatch):
    """软 429 终端告警必须切同渠道备号，不能作为成功正文落库。"""
    db, ws, router = hub
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {
        'default': {'rc': 0, 'content': '⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded'},
        ACC2: {'content': '备用账号完成'},
    })
    asyncio.run(_run_turn(runner, ws, tid))
    assert [c['acct'] for c in calls] == ['default', ACC2]
    msg = _assistant(db, tid)
    assert msg['status'] == 'done' and msg['content'] == '备用账号完成'
    assert msg['stage_metrics']['account_switches'][0]['trigger'] == 'runtime'


def test_repair_false_done_records_is_idempotent(hub):
    """历史假成功只纠偏一次，正常完成消息和子代理保持原样。"""
    db, _, _ = hub
    tid = db.create_thread()['id']
    normal = db.add_message(tid, 'assistant', '正常完成', engine='agy', status='done')
    db.set_thread_run_state(tid, last_status='done', last_done_at=77.7)
    fake = db.add_message(tid, 'assistant', '进度\n⚠ NOT_FOUND (code 404)', engine='agy', status='done')
    db.update_message(fake['id'], stage_metrics={'current_phase': 'done'})
    soft_tid = db.create_thread()['id']
    db.set_thread_run_state(soft_tid, last_status='done', last_done_at=88.8)
    soft = db.add_message(soft_tid, 'assistant', 'Error: HTTP 502 Bad Gateway', engine='codex', status='done')
    db.update_message(soft['id'], stage_metrics={'current_phase': 'done'})
    sa = db.create_subagent_run('false-429', thread_id=tid, message_id=fake['id'])
    db.update_subagent_run(sa['id'], status='done', tool_count=0, changed_files=[],
                           content='429 您的使用量已超出频率限制')
    normal_sa = db.create_subagent_run('normal-sa', thread_id=tid, message_id=normal['id'])
    db.update_subagent_run(normal_sa['id'], status='done', tool_count=0, changed_files=[], content='完成')

    assert db.repair_false_done_error_records() == {'messages': 2, 'threads': 2, 'subagent_runs': 1}
    assert db.get_thread(tid)['last_status'] == 'error' and db.get_thread(tid)['last_done_at'] == 77.7
    assert db.get_thread(soft_tid)['last_status'] == 'error' and db.get_thread(soft_tid)['last_done_at'] == 0
    fixed = next(m for m in db.list_messages(tid) if m['id'] == fake['id'])
    assert fixed['status'] == 'error' and fixed['content'] == '进度'
    assert fixed['stage_metrics']['current_phase'] == 'error'
    assert next(m for m in db.list_messages(soft_tid) if m['id'] == soft['id'])['status'] == 'error'
    assert db.get_subagent_run(sa['id'])['status'] == 'error'
    assert db.get_subagent_run(sa['id'])['content'] == ''
    assert db.get_subagent_run(normal_sa['id'])['status'] == 'done'
    assert next(m for m in db.list_messages(tid) if m['id'] == normal['id'])['status'] == 'done'
    assert db.repair_false_done_error_records() == {'messages': 0, 'threads': 0, 'subagent_runs': 0}


def test_agy_verification_required_failover_and_continuation(hub, monkeypatch):
    """AGY 尾行核验告警应切同渠道备号，并携带干净进展续跑。"""
    db, ws, router = hub
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {
        'default': {
            'rc': 0,
            'content': '阶段进展\n⚠ Verification Required',
            'tool_events': [{'title': '跑脚本', 'status': 'done'}],
        },
        ACC2: {'content': '备用账号续跑完成'},
    })
    asyncio.run(_run_turn(runner, ws, tid))
    # 账号级核验拦截必须影响全部模型桶，切号仍保持原模型与思考深度。
    cooldown = af.get_account_cooldown(db, 'agy', 'default', 'claude-4-sonnet')
    assert cooldown and cooldown['bucket'] == 'all'
    assert [(c['acct'], c['model'], c['effort']) for c in calls] == [
        ('default', MODEL, 'xhigh'), (ACC2, MODEL, 'xhigh')]
    assert '阶段进展' in calls[1]['prompt']
    assert '跑脚本' in calls[1]['prompt']
    assert 'Verification Required' not in calls[1]['prompt']
    assert _assistant(db, tid)['status'] == 'done'


def test_agy_verification_no_backup_preserves_validation_url_without_auth_override(hub, monkeypatch):
    """无同渠道备号时保留核验链接，不得误报授权失败或额度耗尽。"""
    db, ws, router = hub
    validation_url = ('https://accounts.google.com/v3/signin/continue?plt=abc&continue='
                      'https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&authuser')
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {
        'default': {
            'rc': 1,
            'agy_verification_required': True,
            'stderr': f'HTTP 403: Verification Required\n{validation_url}',
        },
    })
    # 唯一备用号预先冷却，确保触发“同渠道暂无备用账号”分支。
    af.mark_account_exhausted(db, 'agy', ACC2, MODEL, reason='cooldown')
    asyncio.run(_run_turn(runner, ws, tid))
    msg = _assistant(db, tid)
    assert len(calls) == 1
    assert msg['status'] == 'error'
    assert validation_url in msg['error_text']
    assert '同渠道暂无其他可用备用账号' in msg['error_text']
    assert '尚未完成授权' not in msg['error_text']
    assert '均暂无可用额度' not in msg['error_text']
    assert '进程退出码' not in msg['error_text']
    assert tid not in runner._auto_compact_tasks


def test_agy_verification_locked_account_no_failover(hub, monkeypatch):
    """手动锁定账号触发核验拦截时只报错并提示解锁，不得自动切号。"""
    db, ws, router = hub
    validation_url = ('https://accounts.google.com/v3/signin/continue?plt=abc&continue='
                      'https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&authuser')
    db.set_setting('ui_prefs', {
        'auto_switch_account': True,
        'account_locks': {'agy': 'default'},
    })
    tid, calls, runner = _setup(db, ws, router, monkeypatch, {
        'default': {
            'rc': 1,
            'agy_verification_required': True,
            'stderr': f'HTTP 403: Verification Required\n{validation_url}',
        },
    })
    asyncio.run(_run_turn(runner, ws, tid))
    msg = _assistant(db, tid)
    assert len(calls) == 1 and calls[0]['acct'] == 'default'
    assert msg['status'] == 'error'
    assert validation_url in msg['error_text']
    assert '当前账号已手动锁定' in msg['error_text']
