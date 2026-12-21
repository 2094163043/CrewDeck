import asyncio
import json
import os
from pathlib import Path
from unittest.mock import AsyncMock

from fastapi.testclient import TestClient
import pytest

from modules import engine_accounts as ea, usage_core, pty_manager
from modules import workbuddy_checkin as wbmod
from modules.cli_runners import ThreadRunManager
from modules.custom_providers import get_glm_config, set_glm_config
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.workbuddy_checkin import WorkBuddyCheckinManager


@pytest.fixture(autouse=True)
def _clean_access_mode(monkeypatch):
    # 避免宿主进程注入的公网访问模式影响内网免登 HTTP 用例。
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)


@pytest.fixture
def hub(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    db = HubDatabase(tmp_path / 'db')
    runner = ThreadRunManager(db, LocalExitProxyRouter())
    yield db, runner
    db.close()


def add(db, engine):
    return ea.change(db, engine, name='第二个账号')['items'][-1]['id']


def _write_codex_auth(monkeypatch, tmp_path):
    """在隔离 HOME 中写入非空伪官方授权，供显式 default 选择或运行测试使用。"""
    from modules import gateway_bridge as gb

    home = tmp_path / 'native-home'
    auth = home / '.codex' / 'auth.json'
    auth.parent.mkdir(parents=True)
    auth.write_text('{"access_token":"fake-native-token"}', encoding='utf-8')
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: home)
    return auth


def test_devices_keys_and_terminal_target(hub, monkeypatch, tmp_path):
    from modules import gateway_bridge as gb

    clean_home = tmp_path / 'clean-home'
    clean_home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', clean_home)
    monkeypatch.setattr(gb, 'HOME_DIR', clean_home)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: clean_home)
    db, runner = hub
    app = build_api_app(db, runner.exit_router, runner)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    set_glm_config(db, 'test-default')
    headers = {'X-Real-IP': '100.127.255.255'}
    with TestClient(app, headers=headers, client=('127.0.0.1',50001)) as phone, TestClient(app, headers=headers, client=('127.0.0.1',50001)) as pc:
        path = '/api/engine-accounts/glm'
        response = phone.post(path+'/add', json={'name':'工作'})
        assert response.status_code == 200, response.text
        g = response.json()
        key = g['items'][-1]['id']
        assert g['active'] == 'default'
        listed = pc.get(path).json()
        for item in listed['items']:
            item.pop('token_usage', None)
            item.pop('cooldowns', None)
            item.pop('rate_limited', None)
        assert listed == g
        resp = phone.post('/api/providers/glm-key', json={'account':key,'api_key':'test-alternate'})
        assert resp.status_code == 200 and 'test-alternate' not in resp.text
        assert not pc.get(path+'/'+key+'/key-config').json().get('api_key')
        assert get_glm_config(db, True)['api_key'] == 'test-default'
        phone.post(path+'/switch', json={'account':key}).raise_for_status()
        assert pc.get(path).json()['active'] == key
        assert get_glm_config(db, True)['api_key'] == 'test-alternate'
        for engine, ident in [('glm','../x'),('codex',key),('custom_test','default')]:
            assert pc.post('/api/engine-accounts/'+engine+'/switch',json={'account':ident}).status_code == 400
        response = pc.get('/api/engine-accounts/codex').json()
        assert response['active'] == '' and response['items'] == []
        assert pc.post(path+'/add',json={'name':'工作'}).status_code == 400
        # 切回后旧表单仍只影响明确指定的账号。
        pc.post(path+'/switch', json={'account':'default'}).raise_for_status()
        phone.post('/api/providers/glm-key',json={'account':key,'api_key':'__CLEAR__'}).raise_for_status()
        assert get_glm_config(db, True)['api_key'] == 'test-default'
        assert not pc.get(path+'/'+key+'/key-config').json()['has_key']
    with ea.bound(db, 'glm', key):
        env = ea.environment({'HOME':'/legacy','CLAUDE_CONFIG_DIR':'/legacy/foo','XDG_CONFIG_HOME':'/old'}, 'glm', key)
        assert env['HOME'] == str(ea.ROOT/'glm'/key) and not {'CLAUDE_CONFIG_DIR','XDG_CONFIG_HOME'} & env.keys()
        assert Path(env['HOME']).stat().st_mode & 0o777 == 0o700
        ea.export_selection(env)
    with ea.inherited(db,env):
        assert ea.active(db,'glm') == key
    assert ea.active(db,'glm') == 'default'


def test_pty_and_default_home(hub, tmp_path):
    db, runner = hub
    key = add(db,'claude')
    assert ea.home('claude', 'default', tmp_path) == tmp_path
    sess = pty_manager.InteractivePtySession(runner.exit_router, cwd=str(tmp_path), engine='claude', account=key,
               initial_cmd='printf "account-home=%s\\n" "$HOME"; exit')
    import select
    import time
    sess.spawn()
    data = b''
    expected = ('account-home='+str(ea.ROOT/'claude'/key)).encode()
    try:
        deadline = time.monotonic()+3
        while time.monotonic()<deadline and expected not in data:
            if select.select([sess.master_fd], [], [], .2)[0]:
                data += os.read(sess.master_fd,8192)
        assert expected in data
    finally:
        sess.close()


def test_running_queue_and_session_isolation(hub, tmp_path, monkeypatch):
    _write_codex_auth(monkeypatch, tmp_path)
    db, runner = hub
    key = add(db,'codex')
    tid = db.create_thread(workspace_dir=str(tmp_path/'workspace'))['id']
    monkeypatch.setattr(runner.exit_router, 'before_turn', AsyncMock(return_value={'ok':True}))
    async def scenario():
        started, finish = asyncio.Event(), asyncio.Event()
        seen = []
        async def execute(**kw):
            if not seen:
                started.set(); await finish.wait()
            account = ea.active(db,'codex')
            seen.append((account, kw['resume_session_id'],kw['prompt_to_send']))
            acc=kw['acc'];acc.session_id='native-'+account;acc.content='完成';return acc,0,''
        monkeypatch.setattr(runner,'_execute_cli_once',execute)
        await runner.start_turn(tid,'第一轮','codex'); first=runner._active_tasks[tid]
        await started.wait()
        await runner.enqueue_turn(tid,'第二轮','codex')
        ea.change(db,'codex',activate=key)
        finish.set();await first
        if runner.is_running(tid):await runner._active_tasks[tid]
        assert [s[:2] for s in seen] == [('default',None),(key,None)]
        assert '第一轮' in seen[1][2]
        ea.change(db,'codex',activate='default')
        await runner.start_turn(tid,'第三轮','codex');await runner._active_tasks[tid]
        assert seen[-1][:2] == ('default','native-default') and '第二轮' in seen[-1][2]
        assert db.get_thread(tid)['engine_sessions'][ea.scoped('codex',key)]['session_id']=='native-'+key
    asyncio.run(asyncio.wait_for(scenario(),4))


def test_quota_and_schedules_separate(hub, monkeypatch, tmp_path):
    db, runner = hub
    key = add(db,'agy')
    inspector = usage_core.QuotaInspector(runner.exit_router,db)
    legacy = tmp_path / 'legacy'
    (legacy / '.gemini').mkdir(parents=True)
    (legacy / '.gemini' / 'oauth_creds.json').write_text('{"access_token":"tok"}')
    monkeypatch.setattr(usage_core,'_get_tailai_home',lambda:legacy)
    probe=AsyncMock(return_value={'ok':True, 'windows':[{'window':'5h','used_pct':10}]})
    monkeypatch.setattr(usage_core,'probe_agy_quota_interactive',probe)
    ea.change(db,'agy',activate=ea.DEFAULT)
    assert asyncio.run(inspector.query_agy_quota_now())['ok']
    ea.change(db,'agy',activate=key)
    assert not asyncio.run(inspector._inspect_agy_quota(inspector._home('agy')))['windows']
    assert asyncio.run(inspector.query_agy_quota_now())['ok']
    assert probe.await_args.args[1] == ea.ROOT/'agy'/key
    mgr=WorkBuddyCheckinManager(db,runner.exit_router)
    assert mgr.get_state()['auto_enabled']
    ext=add(db,'workbuddy')
    ea.change(db,'workbuddy',activate=ext)
    # 多账号默认均开启自动签到，不再因从未手动切换而误判为关闭
    assert mgr.get_state()['auto_enabled']


def test_quota_snapshots_persist_per_selection(hub, monkeypatch, tmp_path):
    _write_codex_auth(monkeypatch, tmp_path)
    db, runner = hub
    account = add(db, 'codex')
    default = [{'engine': 'codex', 'plan': '默认'}]
    alternate = [{'engine': 'codex', 'plan': '备用'}]
    refresh = AsyncMock(side_effect=[default, alternate])
    monkeypatch.setattr(usage_core.QuotaInspector, '_refresh_quotas', refresh)
    monkeypatch.setattr(usage_core.QuotaInspector, '_local_card', lambda self, engine: {'engine': engine})

    def _core(rows):
        return [{k: row.get(k) for k in ('engine', 'plan')} for row in rows]

    async def scenario():
        inspector = usage_core.QuotaInspector(runner.exit_router, db)
        assert _core(await inspector.get_all_quotas(True)) == default
        legacy = inspector.snapshot
        assert legacy.key == 'swr_quotas'
        ea.change(db, 'codex', activate=account)
        assert _core(await inspector.get_all_quotas(True)) == alternate
        other = inspector.snapshot
        assert other.key.startswith('swr_quotas:') and db.get_setting(other.key)['value'] == alternate
        restored = usage_core.QuotaInspector(runner.exit_router, db)
        assert _core(await restored.get_all_quotas()) == alternate and restored.snapshot.key == other.key
        ea.change(db, 'codex', activate='default')
        assert _core(await inspector.get_all_quotas()) == default and inspector.snapshot is legacy
        assert refresh.await_count == 2
        inspector.invalidate_cache()
        assert legacy.updated == other.updated == 0

    asyncio.run(scenario())


def test_web_account_rename_and_remove_preserve_archive(hub, monkeypatch, tmp_path):
    from modules import gateway_bridge as gb

    _write_codex_auth(monkeypatch, tmp_path)
    agy_cred = ea.HOME_DIR / '.gemini' / 'oauth_creds.json'
    agy_cred.parent.mkdir(parents=True)
    agy_cred.write_text('{"access_token":"fake-agy-token"}', encoding='utf-8')
    db, runner = hub
    key = add(db, 'codex')
    home = ea.ROOT / 'codex' / key
    (home / '模拟配置').write_text('需要归档')
    db.set_setting(gb.BINDINGS, {'codex': {key: {'name': '第二个账号', 'provider_id': 'custom_mock'}}})
    ea.change(db, 'codex', activate=key)
    client = TestClient(build_api_app(db, runner.exit_router, runner),
                        headers={'X-Real-IP': '100.127.255.255'}, client=('127.0.0.1', 50001))
    path = '/api/engine-accounts/codex/'
    agy_path = '/api/engine-accounts/agy/'
    # 尚未写入索引的引擎（如 agy）可直接改默认账号备注名并持久化
    solo = client.post(agy_path + 'rename', json={'account': 'default', 'name': '主力默认号'}).raise_for_status().json()
    assert solo['active'] == 'default' and [{k: item[k] for k in ('id', 'name')} for item in solo['items']] == [{'id': 'default', 'name': '主力默认号'}]
    assert ea.accounts(db, 'agy')['items'] == [{'id': 'default', 'name': '主力默认号'}]
    # 空名、超长名与非字符串仍返回 400
    for bad in ('', '   ', 'x' * 49, 123):
        assert client.post(agy_path + 'rename', json={'account': 'default', 'name': bad}).status_code == 400
    # 与同引擎其他账号重名时返回 400
    client.post(agy_path + 'add', json={'name': '第二号'}).raise_for_status()
    assert client.post(agy_path + 'rename', json={'account': 'default', 'name': '第二号'}).status_code == 400
    # codex 下默认账号同样可改名，且 home 仍指向默认目录
    renamed = client.post(path + 'rename', json={'account': 'default', 'name': '主力默认号'}).raise_for_status().json()
    assert renamed['active'] == key
    assert {'id': 'default', 'name': '主力默认号'} in [
        {k: item[k] for k in ('id', 'name')} for item in renamed['items']
    ]
    assert ea.home('codex', 'default', Path('/legacy-home')) == Path('/legacy-home')
    assert not (ea.ROOT / 'codex' / 'default').exists()
    renamed_item = client.post(path + 'rename', json={'account': key, 'name': '新备注'}).raise_for_status().json()['items'][-1]
    assert {k: renamed_item[k] for k in ('id', 'name')} == {'name': '新备注', 'id': key}
    removed = client.post(path + 'remove', json={'account': key}).raise_for_status().json()
    # 移除活跃扩展账号后回退默认，且保留默认账号已改的备注名
    assert removed['active'] == 'default' and len(removed['items']) == 1
    assert [{k: item[k] for k in ('id', 'name')} for item in removed['items']] == [{'id': 'default', 'name': '主力默认号'}]
    assert key not in removed['gateway_bindings']['codex'] and not home.exists()
    archived, = ea._trash_root().glob(f'codex-{key}-*')
    assert (archived / '模拟配置').read_text() == '需要归档'
    # 严禁移除默认账号，且缺失账号参数仍返回 400
    assert client.post(path + 'remove', json={'account': 'default'}).status_code == 400
    assert ea.accounts(db, 'codex')['items'] == [{'id': 'default', 'name': '主力默认号'}]
    for action in ('rename', 'remove'):
        assert client.post(path + action, json={'account': None}).status_code == 400


def test_workbuddy_multi_account_defaults_and_manual_toggle_isolation(hub):
    db, runner = hub
    ext = add(db, 'workbuddy')
    mgr = WorkBuddyCheckinManager(db, runner.exit_router)
    # 默认账号与扩展账号默认都开启自动签到
    assert mgr.get_state('default')['auto_enabled'] is True
    assert mgr.get_state(ext)['auto_enabled'] is True
    # 旧版未带 user_toggled 的关闭状态应自动恢复为开启
    db.set_setting(ea.scoped(wbmod.SETTING_KEY, ext), {'auto_enabled': False})
    assert mgr.get_state(ext)['auto_enabled'] is True
    # 用户手动关闭后写入 user_toggled，持久保持关闭且不波及其他账号
    mgr.set_auto_enabled(False, account_id=ext)
    closed = mgr.get_state(ext)
    assert closed['auto_enabled'] is False and closed['user_toggled'] is True
    assert mgr.get_state('default')['auto_enabled'] is True
    # 重新开启后清除暂停并恢复排期
    reopened = mgr.set_auto_enabled(True, account_id=ext)
    assert reopened['auto_enabled'] is True


def test_workbuddy_multi_account_same_day_stagger(hub):
    db, runner = hub
    ext1 = ea.change(db, 'workbuddy', name='第二账号')['items'][-1]['id']
    ext2 = ea.change(db, 'workbuddy', name='第三账号')['items'][-1]['id']
    mgr = WorkBuddyCheckinManager(db, runner.exit_router)
    now = 1796088000.0
    today = wbmod._today_cn_str(now)
    accounts = ['default', ext1, ext2]
    for acct in accounts:
        st = mgr.get_state(acct)
        st.update(auto_enabled=True, user_toggled=True, last_claim_date='', paused_reason='',
                  next_run_date='', next_run_ts=0)
        mgr.save_state(st, acct)
    scheduled = {acct: mgr.ensure_schedule(now, account_id=acct)['next_run_ts'] for acct in accounts}
    assert all(ts > 0 for ts in scheduled.values())
    ordered = sorted(scheduled.values())
    gaps = [later - earlier for earlier, later in zip(ordered, ordered[1:])]
    assert gaps and all(gap >= 300 for gap in gaps), (scheduled, gaps)
    # 同一账号重复读取不应再次改期
    assert mgr.ensure_schedule(now + 5, account_id=ext1)['next_run_ts'] == scheduled[ext1]


def _stub_workbuddy_auth(monkeypatch, tmp_path):
    monkeypatch.setattr(wbmod, '_get_tailai_home', lambda: tmp_path / 'legacy')
    monkeypatch.setattr(
        wbmod, 'inspect_workbuddy_local_auth',
        lambda home: {'logged_in': True, 'access_token': 'tok', 'site': 'China',
                      'account': str(home), 'endpoint': 'https://www.codebuddy.cn'},
    )
    monkeypatch.setattr(wbmod, 'build_workbuddy_headers', lambda auth: {'X-Test-Acct': str(auth['account'])})


def test_workbuddy_claim_isolated_per_account(hub, monkeypatch, tmp_path):
    db, runner = hub
    ext = add(db, 'workbuddy')
    mgr = WorkBuddyCheckinManager(db, runner.exit_router)
    _stub_workbuddy_auth(monkeypatch, tmp_path)

    class FakeResp:
        def __init__(self, status, payload):
            self.status_code = status
            self._payload = payload
            self.content = b'{}'

        def json(self):
            return self._payload

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, headers=None, json=None):
            acct = str((headers or {}).get('X-Test-Acct', ''))
            if 'legacy' in acct:
                if url.endswith('checkin-activity-status'):
                    return FakeResp(200, {'code': 0, 'data': {'today_checked_in': False, 'active': True, 'daily_credit': 100}})
                return FakeResp(200, {'code': 0, 'data': {'credit': 100}})
            # 扩展账号命中风控，只熔断自身
            return FakeResp(200, {'code': 11140, 'msg': 'risk'})

    monkeypatch.setattr(wbmod.httpx, 'AsyncClient', FakeClient)
    ok = asyncio.run(mgr.claim_daily_credit(trigger='manual', account_id='default'))
    bad = asyncio.run(mgr.claim_daily_credit(trigger='manual', account_id=ext))
    assert ok['ok'] and ok['credit'] == 100
    assert ok['checkin']['today_checked_in'] is True
    assert not bad['ok'] and '11140' in bad['checkin']['paused_reason']
    # 风控账号不影响默认账号的领取结果与状态
    assert mgr.public_summary(account_id='default')['today_checked_in'] is True
    assert mgr.get_state(ext)['paused_reason']


def test_workbuddy_loop_claims_each_account_independently(hub, monkeypatch, tmp_path):
    db, runner = hub
    ext = add(db, 'workbuddy')
    mgr = WorkBuddyCheckinManager(db, runner.exit_router)
    monkeypatch.setattr(wbmod, '_get_tailai_home', lambda: tmp_path / 'legacy')
    stub_auth = lambda home: {'logged_in': True, 'access_token': 'tok', 'site': 'China',
                              'account': str(home), 'endpoint': 'https://www.codebuddy.cn'}
    monkeypatch.setattr(wbmod, 'inspect_workbuddy_local_auth', stub_auth)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: tmp_path / 'legacy')
    monkeypatch.setattr(usage_core, 'inspect_workbuddy_local_auth', stub_auth)
    clock = {'now': 1796088000.0}
    monkeypatch.setattr(wbmod.time, 'time', lambda: clock['now'])
    real_sleep = asyncio.sleep

    async def fake_sleep(_delay):
        # 推进假时钟，越过跨账号 90~210 秒节流窗口
        clock['now'] += 1000.0
        await real_sleep(0)

    monkeypatch.setattr(wbmod.asyncio, 'sleep', fake_sleep)
    calls = []

    async def fake_claim(self, trigger='manual', account_id=None):
        acct = self._account_id(account_id)
        calls.append(acct)
        st = self.get_state(acct)
        st['today_checked_in'] = True
        st['last_claim_date'] = wbmod._today_cn_str(clock['now'])
        st['streak_days'] = int(st.get('streak_days') or 0) + 1
        st['last_credit'] = 100
        self.save_state(st, acct)
        return {'ok': True, 'credit': 100, 'checkin': self.public_summary(st, acct)}

    monkeypatch.setattr(WorkBuddyCheckinManager, 'claim_daily_credit', fake_claim)
    for acct in ['default', ext]:
        st = mgr.get_state(acct)
        st.update(auto_enabled=True, user_toggled=True, last_claim_date='', paused_reason='',
                  next_run_ts=clock['now'] - 1, next_run_date=wbmod._today_cn_str(clock['now']))
        mgr.save_state(st, acct)

    async def scenario():
        task = asyncio.create_task(mgr._loop())
        for _ in range(400):
            await real_sleep(0)
            if len(calls) >= 2:
                break
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    asyncio.run(scenario())
    assert set(calls) == {'default', ext}
    assert 90 <= mgr._auto_gap_sec <= 210
    assert mgr.get_state('default')['streak_days'] >= 1
    assert mgr.get_state(ext)['streak_days'] >= 1


def test_unlogged_default_account_pruned_and_first_account_becomes_sole_active(tmp_path, monkeypatch):
    """未登录的默认账号自动剔除；首个挂载、添加或登录的账号直接成为唯一并激活的账号。"""
    from modules import custom_providers as cp, gateway_bridge as gb
    from modules.proactive_dots import ProactiveDotsManager

    clean_home = tmp_path / 'clean-home'
    clean_home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', clean_home)
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', clean_home)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: clean_home)

    db = HubDatabase(tmp_path / 'clean.db')
    runner = ThreadRunManager(db, LocalExitProxyRouter())
    try:
        # 1. 全新未登录引擎不应预置占位默认账号
        for eng in ('pi', 'claude', 'kimi', 'glm', 'codex'):
            assert ea.accounts(db, eng) == {'active': '', 'items': []}

        # 2. 模拟线上历史数据：pi 里残留未登录 default + 网关账号 STEP，应自动剔除 default
        step_id = 'b5757f294b3a443e8933f3fc4eab7658'
        db.set_setting(ea.INDEX, {
            'pi': {
                'active': step_id,
                'items': [{'id': 'default', 'name': '默认账号'}, {'id': step_id, 'name': 'STEP'}],
            }
        })
        assert ea.accounts(db, 'pi') == {'active': step_id, 'items': [{'id': step_id, 'name': 'STEP'}]}
        pruned = ea.prune_unlogged_defaults(db)
        assert pruned['pi'] == {'active': step_id, 'items': [{'id': step_id, 'name': 'STEP'}]}
        assert ea.raw_registry(db)['pi'] == {'active': step_id, 'items': [{'id': step_id, 'name': 'STEP'}]}

        # 常驻任务选 pi 且未指定 account_id 时，自动采用当前唯一活跃账号 STEP
        dots = ProactiveDotsManager(db, runner)
        assert dots._validate_engine_account('pi', '') == step_id

        # 3. 未登录引擎首次挂载网关（即使未勾选 activate）也直接成为唯一并激活的首个账号
        db.set_setting(ea.INDEX, {})
        provider = cp.upsert_custom_provider(
            db, 'STEP', 'https://co.air-outer.com/v1', 'fake-step-key',
            'openai', 'oracle_sg', ['step-5'], 'step-5',
        )
        bound_id = gb.bind_cli(db, {'engine': 'pi', 'provider_id': provider['id'], 'name': 'STEP', 'model': 'step-5'})
        assert ea.accounts(db, 'pi') == {'active': bound_id, 'items': [{'id': bound_id, 'name': 'STEP'}]}
        assert ea.active(db, 'pi') == bound_id

        # 解绑最后一个账号后回到空列表，不再生出未登录默认账号；内部 active 安全回退 DEFAULT
        gb.unbind_cli(db, 'pi', bound_id)
        assert ea.accounts(db, 'pi') == {'active': '', 'items': []}
        assert ea.active(db, 'pi') == ea.DEFAULT

        # 4. 未登录引擎首次 + 添加账号，直接成为唯一并激活的账号
        first_claude = ea.change(db, 'claude', name='工作号')
        assert len(first_claude['items']) == 1 and first_claude['active'] == first_claude['items'][0]['id']

        # 5. 移除未登录默认账号不触碰共享 HOME_DIR，且不会报错
        marker = clean_home / 'keep.txt'
        marker.write_text('stay', encoding='utf-8')
        ea.change(db, 'pi', remove=ea.DEFAULT)
        assert marker.exists() and ea.accounts(db, 'pi') == {'active': '', 'items': []}

        # 6. 官方登录写入本地凭据后，default 自动作为首个账号出现且受保护不可直接移除
        claude_cred = clean_home / '.claude' / '.credentials.json'
        claude_cred.parent.mkdir(parents=True, exist_ok=True)
        claude_cred.write_text('{"access_token":"tok"}', encoding='utf-8')
        claude_after = ea.accounts(db, 'claude')
        assert claude_after['items'][0]['id'] == ea.DEFAULT
        with pytest.raises(ValueError, match='已登录'):
            ea.change(db, 'claude', remove=ea.DEFAULT)

        # 7. Codex 仅有本地 config.toml 时不算默认账号已登录；即使索引残留 default，也只保留并激活独立绑定账号
        codex_cfg = clean_home / '.codex' / 'config.toml'
        codex_cfg.parent.mkdir(parents=True, exist_ok=True)
        codex_cfg.write_text(
            'model = "gpt-6.2-astra"\nmodel_provider = "npu"\n[model_providers.npu]\nname = "NPU365"\nbase_url = "https://api.example.com/v1"\n',
            encoding='utf-8',
        )
        assert not (codex_cfg.with_name('auth.json')).exists()
        codex_provider = cp.upsert_custom_provider(
            db, 'OpenAI 官方 API', 'https://api.openai.com/v1', 'fake-codex-key',
            'openai', 'oracle_sg', ['gpt-6.2-astra'], 'gpt-6.2-astra',
        )
        codex_account = gb.bind_cli(db, {'engine': 'codex', 'provider_id': codex_provider['id'],
                                         'name': 'OpenAI 官方 API', 'model': 'gpt-6.2-astra'})
        expected_codex = {'active': codex_account, 'items': [{'id': codex_account, 'name': 'OpenAI 官方 API'}]}
        db.set_setting(ea.INDEX, {
            **ea.raw_registry(db),
            'codex': {'active': ea.DEFAULT, 'items': [
                {'id': ea.DEFAULT, 'name': '默认账号'},
                {'id': codex_account, 'name': 'OpenAI 官方 API'},
            ]},
        })
        assert ea.default_account_logged_in(db, 'codex') is False
        assert ea.accounts(db, 'codex') == expected_codex
        assert ea.prune_unlogged_defaults(db)['codex'] == expected_codex
        assert ea.raw_registry(db)['codex'] == expected_codex

        # 8. HTTP 账号与配额接口同样不返回未登录 default；官方非空 auth.json 写入后才恢复且禁止移除
        app = build_api_app(db, runner.exit_router, runner)
        monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))

        headers = {'X-Real-IP': '100.127.255.255'}
        with TestClient(app, headers=headers, client=('127.0.0.1', 50001)) as client:
            listed = client.get('/api/engine-accounts/codex').raise_for_status().json()
            assert listed['active'] == codex_account and [{k: item[k] for k in ('id', 'name')} for item in listed['items']] == [{'id': codex_account, 'name': 'OpenAI 官方 API'}]
            quotas = client.get('/api/engine-accounts/codex/quotas').raise_for_status().json()
            assert quotas['active'] == codex_account and [{k: item[k] for k in ('id', 'name')} for item in quotas['items']] == [{'id': codex_account, 'name': 'OpenAI 官方 API'}]
            assert len(quotas['accounts']) == 1
            assert quotas['accounts'][0]['account_id'] == codex_account
            assert quotas['accounts'][0]['logged_in'] is True
            assert quotas['accounts'][0]['is_active'] is True
            assert all(row['account_id'] != ea.DEFAULT for row in quotas['accounts'])

            # 0 字节 auth.json 仍不算登录
            codex_cfg.with_name('auth.json').write_text('', encoding='utf-8')
            assert ea.accounts(db, 'codex') == expected_codex
            codex_cfg.with_name('auth.json').write_text('{"access_token":"fake-native-token"}', encoding='utf-8')
            logged_codex = ea.accounts(db, 'codex')
            assert logged_codex == {'active': codex_account, 'items': [
                {'id': ea.DEFAULT, 'name': '默认账号'}, expected_codex['items'][0],
            ]}
            listed = client.get('/api/engine-accounts/codex').raise_for_status().json()
            assert listed['active'] == codex_account and [{k: item[k] for k in ('id', 'name')} for item in listed['items']] == logged_codex['items']
            with pytest.raises(ValueError, match='已登录'):
                ea.change(db, 'codex', remove=ea.DEFAULT)
            assert client.post('/api/engine-accounts/codex/remove', json={'account': ea.DEFAULT}).status_code == 400

            # 9. HTTP 接口：GLM 首次填 Key 生成默认账号，清除 Key 后自动移除未登录默认账号
            assert client.get('/api/engine-accounts/glm').json()['items'] == []
            assert client.get('/api/engine-accounts/glm/default/key-config').status_code == 200
            saved = client.post('/api/providers/glm-key', json={'account': 'default', 'api_key': 'test-glm-key', 'site': 'cn'}).raise_for_status().json()
            assert saved['engine_accounts']['glm'] == {'active': ea.DEFAULT, 'items': [{'id': ea.DEFAULT, 'name': '默认账号'}]}
            cleared = client.post('/api/providers/glm-key', json={'account': 'default', 'api_key': '__CLEAR__', 'site': 'cn'}).raise_for_status().json()
            assert cleared['engine_accounts']['glm'] == {'active': '', 'items': []}
    finally:
        db.close()


def test_kimi_environment_isolates_code_home_and_cleans_overrides(hub, monkeypatch, tmp_path):
    native_home = tmp_path / 'native-home'
    native_home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', native_home)
    account = 'a' * 32
    target = ea.ROOT / 'kimi' / account
    target.mkdir(parents=True)
    cleaned = {
        'KIMI_SHARE_DIR', 'KIMI_CONFIG_FILE', 'KIMI_API_KEY', 'KIMI_BASE_URL', 'MOONSHOT_API_KEY',
        'KIMI_CODE_BASE_URL', 'KIMI_CODE_OAUTH_HOST', 'KIMI_OAUTH_HOST', 'KIMI_MODEL_NAME',
        'KIMI_MODEL_API_KEY', 'KIMI_MODEL_PROVIDER_TYPE', 'KIMI_MODEL_BASE_URL',
        'KIMI_MODEL_MAX_CONTEXT_SIZE', 'KIMI_MODEL_THINKING_EFFORT',
        'KIMI_MODEL_ADAPTIVE_THINKING', 'KIMI_MODEL_CAPABILITIES', 'KIMI_MODEL_DISPLAY_NAME',
        'KIMI_MODEL_OUTPUT_FORMAT', 'KIMI_MODEL_REASONING_KEY',
    }
    source = {name: f'fake-{name.lower()}' for name in cleaned}
    source.update(HOME=str(native_home), KIMI_CODE_HOME='/stale', KIMI_CODE_TRUST_WORKSPACE='0')
    env = ea.environment(source, 'kimi', account)
    assert env['HOME'] == str(target)
    assert env['KIMI_CODE_HOME'] == str(target / '.kimi-code')
    assert env['KIMI_CODE_TRUST_WORKSPACE'] == '1'
    assert not cleaned & env.keys()

    default_env = ea.environment(
        {'HOME': str(native_home), 'KIMI_CODE_HOME': '/stale', 'KIMI_CODE_TRUST_WORKSPACE': '0'},
        'kimi', ea.DEFAULT,
    )
    assert default_env['KIMI_CODE_HOME'] == str(native_home / '.kimi-code')
    assert default_env['KIMI_CODE_TRUST_WORKSPACE'] == '1'


def test_kimi_local_auth_recognizes_new_credentials(tmp_path):
    code_home = tmp_path / '.kimi-code'
    credentials = code_home / 'credentials'
    credentials.mkdir(parents=True)
    (code_home / 'region').write_text('mainland-cn\n', encoding='utf-8')
    (credentials / 'kimi-code.json').write_text(json.dumps({
        'access_token': 'fake-kimi-oauth-token',
        'email': 'kimi@example.test',
    }), encoding='utf-8')

    state = usage_core.inspect_kimi_local_auth(tmp_path)
    assert {'logged_in', 'mode', 'token', 'account', 'detail'} <= state.keys()
    assert state['logged_in'] is True and state['mode'] == 'oauth'
    assert state['token'] == 'fake-kimi-oauth-token'
    assert state['account'] == 'kimi@example.test'
    assert state['region'] == 'mainland-cn'
    assert state['base_url'] == 'https://api.kimi.com/coding/v1'
    assert usage_core.has_local_auth(tmp_path, 'kimi') is True


def test_kimi_local_auth_global_region_prefers_environment_credentials(tmp_path):
    code_home = tmp_path / '.kimi-code'
    credentials = code_home / 'credentials'
    credentials.mkdir(parents=True)
    (code_home / 'region').write_text('global\n', encoding='utf-8')
    (credentials / 'kimi-code.json').write_text(json.dumps({
        'access_token': 'fake-mainland-token',
    }), encoding='utf-8')
    (credentials / 'kimi-code-env-personal.json').write_text(json.dumps({
        'access_token': 'fake-global-token',
        'revoked_reason_code': '',
    }), encoding='utf-8')

    state = usage_core.inspect_kimi_local_auth(tmp_path)
    assert state['logged_in'] is True
    assert state['token'] == 'fake-global-token'
    assert state['region'] == 'global'
    assert state['base_url'] == 'https://api.kimi.ai/coding/v1'


def test_inherited_removed_account_falls_back_to_active(hub):
    """长会话继承已删除账号时平滑跟随当前激活账号，未知引擎键直接忽略。"""
    db, _ = hub
    key = add(db, 'claude')
    other = 'f' * 32
    env = {'TAILAI_ENGINE_ACCOUNTS': json.dumps({'claude': other, 'unknown_cli': 'gone'})}
    with ea.bound(db, 'claude', key):
        with ea.inherited(db, env):
            assert ea.active(db, 'claude') == key
            exported = {}
            ea.export_selection(exported)
            assert exported == {'TAILAI_ENGINE_ACCOUNTS': '{"claude": "' + key + '"}'}


def test_inherited_removed_last_account_falls_back_to_default(hub):
    """当前引擎已无账号时回退初始默认项，不让子任务启动崩溃。"""
    db, _ = hub
    env = {'TAILAI_ENGINE_ACCOUNTS': json.dumps({'claude': 'deleted-account'})}
    with ea.inherited(db, env):
        assert ea.active(db, 'claude') == ea.DEFAULT


@pytest.mark.parametrize('raw', ['not-json', '[]'])
def test_inherited_rejects_invalid_selection(hub, raw):
    """非法 JSON 或非对象选择继续统一报错，不改变子任务启动契约。"""
    db, _ = hub
    with pytest.raises(ValueError, match='^子任务账号选择无效$'):
        with ea.inherited(db, {'TAILAI_ENGINE_ACCOUNTS': raw}):
            pass

def test_agy_unified_oauth_token_counts_as_logged_in(tmp_path):
    # AGY 1.5.30 起的统一 Google 登录只写 antigravity-oauth-token-unified，不再写旧文件名。
    cli_dir = tmp_path / '.gemini' / 'antigravity-cli'
    cli_dir.mkdir(parents=True)
    assert usage_core.has_local_auth(tmp_path, 'agy') is False
    (cli_dir / 'antigravity-oauth-token-unified-session').write_text('', encoding='utf-8')
    assert usage_core.has_local_auth(tmp_path, 'agy') is False
    unified = cli_dir / 'antigravity-oauth-token-unified'
    unified.write_text('', encoding='utf-8')
    assert usage_core.has_local_auth(tmp_path, 'agy') is False
    unified.write_text('{"token":"fake-unified"}', encoding='utf-8')
    assert usage_core.has_local_auth(tmp_path, 'agy') is True


def test_has_local_auth_unifies_workbuddy(tmp_path):
    # WorkBuddy 在 has_local_auth 中统一复用 inspect_*_local_auth 校验有效凭据。
    wb_home = tmp_path / 'wb'
    wb_home.mkdir()
    assert usage_core.has_local_auth(wb_home, 'workbuddy') is False
    (wb_home / '.codebuddy.json').write_text('{}', encoding='utf-8')
    assert usage_core.has_local_auth(wb_home, 'workbuddy') is False
    (wb_home / '.codebuddy.json').write_text('{"accessToken":"wb-token-12345678"}', encoding='utf-8')
    assert usage_core.has_local_auth(wb_home, 'workbuddy') is True


def test_isolated_environment_inherits_host_gh_and_git_config(tmp_path, monkeypatch):
    """隔离账号目录应默认透传宿主主目录的 gh 与全局 git 配置，且不覆盖显式设置或账号自有配置。"""
    host_home = tmp_path / 'host_home'
    gh_dir = host_home / '.config' / 'gh'
    gh_dir.mkdir(parents=True)
    (gh_dir / 'hosts.yml').write_text('github.com:\n  user: demo\n', encoding='utf-8')
    (host_home / '.gitconfig').write_text('[credential "https://github.com"]\n\thelper = !gh auth git-credential\n', encoding='utf-8')

    root = host_home / '.engine-accounts'
    agy_id = 'a' * 32
    pi_id = 'b' * 32
    own_id = 'c' * 32
    agy_slot = root / 'agy' / agy_id
    pi_slot = root / 'pi' / pi_id
    own_slot = root / 'codex' / own_id
    agy_slot.mkdir(parents=True)
    pi_slot.mkdir(parents=True)
    (own_slot / '.config' / 'gh').mkdir(parents=True)
    (own_slot / '.config' / 'gh' / 'hosts.yml').write_text('github.com:\n  user: own\n', encoding='utf-8')
    (own_slot / '.gitconfig').write_text('[user]\n\tname = own\n', encoding='utf-8')

    monkeypatch.setattr(ea, 'HOME_DIR', host_home)
    monkeypatch.setattr(ea, 'ROOT', root)

    # 1. 标准隔离账号（AGY）应继承宿主 GH_CONFIG_DIR 与 GIT_CONFIG_GLOBAL。
    agy_env = ea.environment({'HOME': str(host_home), 'XDG_CONFIG_HOME': '/stale'}, 'agy', agy_id)
    assert agy_env['HOME'] == str(agy_slot)
    assert 'XDG_CONFIG_HOME' not in agy_env
    assert agy_env['GH_CONFIG_DIR'] == str(gh_dir)
    assert agy_env['GIT_CONFIG_GLOBAL'] == str(host_home / '.gitconfig')

    # 2. Pi 隔离账号与嵌套子代理（原始 HOME 位于 ROOT 内）同样应回退继承宿主配置。
    pi_env = ea.environment({'HOME': str(agy_slot)}, 'pi', pi_id)
    assert pi_env['HOME'] == str(pi_slot)
    assert pi_env['GH_CONFIG_DIR'] == str(gh_dir)
    assert pi_env['GIT_CONFIG_GLOBAL'] == str(host_home / '.gitconfig')

    # 3. 隔离账号已有自有 gh / .gitconfig 时不应被宿主配置覆盖。
    own_env = ea.environment({'HOME': str(host_home)}, 'codex', own_id)
    assert own_env['HOME'] == str(own_slot)
    assert 'GH_CONFIG_DIR' not in own_env
    assert 'GIT_CONFIG_GLOBAL' not in own_env

    # 4. 调用方显式指定 GH_CONFIG_DIR / GIT_CONFIG_GLOBAL 时应保持原值。
    custom_env = ea.environment(
        {'HOME': str(host_home), 'GH_CONFIG_DIR': '/custom/gh', 'GIT_CONFIG_GLOBAL': '/custom/gitconfig'},
        'agy', agy_id,
    )
    assert custom_env['GH_CONFIG_DIR'] == '/custom/gh'
    assert custom_env['GIT_CONFIG_GLOBAL'] == '/custom/gitconfig'




# ---------- ext:* 外部引擎多账号隔离 ----------

def test_is_discovered_engine_and_storage_engine():
    assert ea.is_discovered_engine('ext:qoder') is True
    assert ea.is_discovered_engine('ext:cursor-agent') is True
    assert ea.is_discovered_engine('ext:qoder_2') is True
    for bad in ('ext:', 'ext:Qoder', 'ext:-bad', 'ext:../x', 'ext:a/b', 'ext:' + 'a' * 49, 'qoder', None):
        assert ea.is_discovered_engine(bad) is False
    assert ea._storage_engine('ext:qoder') == 'ext_qoder'
    assert ea._is_known_engine('ext:qoder') is True and ea._is_known_engine('ext:Bad') is False


def test_ext_multi_account_lifecycle_home_and_environment(hub, tmp_path):
    db, _ = hub
    engine = 'ext:qoder'
    created = ea.change(db, engine, name='工作号')
    assert len(created['items']) == 1 and created['active'] == created['items'][0]['id']
    first = created['active']
    second_group = ea.change(db, engine, name='备用号')
    second = second_group['items'][-1]['id']
    assert first != second and ea.active(db, engine) == first
    assert ea.home(engine, first, tmp_path) == ea.ROOT / 'ext_qoder' / first
    assert (ea.ROOT / 'ext_qoder' / first).is_dir()
    assert engine in ea.all_accounts(db) and 'ext_qoder' not in ea.all_accounts(db)
    # 切换与改名
    switched = ea.change(db, engine, activate=second)
    assert switched['active'] == second
    renamed = ea.change(db, engine, action='rename', account_id=second, rename=(second, '新备注'))
    assert next(r for r in renamed['items'] if r['id'] == second)['name'] == '新备注'
    # 环境隔离：独立 HOME 与 XDG_*，并清理串号认证变量
    env = ea.environment(
        {'HOME': str(tmp_path), 'XDG_CONFIG_HOME': '/stale', 'XDG_DATA_HOME': '/stale-data',
         'QODER_PERSONAL_ACCESS_TOKEN': 'leak', 'OPENAI_API_KEY': 'leak-key'},
        engine, second,
    )
    target = ea.ROOT / 'ext_qoder' / second
    assert env['HOME'] == str(target)
    assert env['XDG_CONFIG_HOME'] == str(target / '.config')
    assert env['XDG_DATA_HOME'] == str(target / '.local' / 'share')
    assert env['XDG_CACHE_HOME'] == str(target / '.cache')
    assert env['XDG_STATE_HOME'] == str(target / '.local' / 'state')
    assert 'QODER_PERSONAL_ACCESS_TOKEN' not in env and 'OPENAI_API_KEY' not in env
    # 退出登录归档隔离槽位内凭据
    cred = target / '.qoder' / 'auth.json'
    cred.parent.mkdir(parents=True)
    cred.write_text('{"token":"fake"}', encoding='utf-8')
    logout = ea.logout_engine_account(db, engine, second)
    assert logout['logged_out'] is True and not cred.exists()
    assert ea.accounts(db, engine)['active'] == second
    # 移除账号并回退到剩余账号
    removed = ea.change(db, engine, remove=second)
    assert removed['active'] == first and [r['id'] for r in removed['items']] == [first]
    assert not target.exists()
    # 默认槽位未登录时不会预置占位项
    assert ea.default_account_logged_in(db, engine) is False


def test_ext_inherited_selection_and_pty_login_whitelist(hub, tmp_path, monkeypatch):
    db, _ = hub
    engine = 'ext:qoder'
    account = ea.change(db, engine, name='隔离号')['active']
    env = {'TAILAI_ENGINE_ACCOUNTS': json.dumps({engine: account})}
    with ea.inherited(db, env):
        assert ea.active(db, engine) == account
    # 未登录默认探活：空目录返回 False，写入凭据后返回 True
    home = tmp_path / 'qwen-home'
    home.mkdir()
    monkeypatch.setattr(ea, '_default_home', lambda name: home)
    assert ea.default_account_logged_in(db, 'ext:qwen') is False
    cred = home / '.qwen' / 'auth.json'
    cred.parent.mkdir(parents=True)
    cred.write_text('{"token":"fake"}', encoding='utf-8')
    assert ea.default_account_logged_in(db, 'ext:qwen') is True
    # 内嵌登录白名单：仅允许已发现可执行文件 + login/status/--config-dir，拒绝注入
    assert pty_manager.valid_embedded_login(engine, 'qoder') is True
    assert pty_manager.valid_embedded_login(engine, 'qoder login') is True
    assert pty_manager.valid_embedded_login(engine, 'qoder status') is True
    assert pty_manager.valid_embedded_login(engine, 'qoder --config-dir /tmp/qoder login') is True
    for bad in ('qoder login; id', 'qoder | cat', 'qoder > /tmp/x', 'qoder && id',
                'qoder rm -rf /', 'bash -i', 'qoder --config-dir'):
        assert pty_manager.valid_embedded_login(engine, bad) is False, bad
