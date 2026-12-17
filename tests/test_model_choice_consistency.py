"""模型、账号及子代理选择在真实入口和实际绑定之间保持一致。"""
from contextlib import closing
from unittest.mock import AsyncMock

import pytest

from modules import cli_discovery as cd, gateway_bridge as gb
from modules.db import HubDatabase
from test_interactive_question_routes import _add_followup, anyio_backend, hub, paths
from test_pi_account_and_400_recovery import hub as pi_hub


def test_legacy_gateway_choice_and_fixed_account(pi_hub):
    db = pi_hub.db
    model = 'tailai_gateway/step-5'
    assert gb.resolve_main_account(db, 'pi', model) == pi_hub.step
    with pytest.raises(ValueError, match='不支持'):
        gb.resolve_main_account(db, 'pi', model, 'fixed', 'default')
    provider = gb.bindings(db)['pi'][pi_hub.step]['provider_id']
    other = gb.bind_cli(db, dict(engine='pi', provider_id=provider, name='另一渠道账号',
                                 model='step-5', activate=False))
    with pytest.raises(ValueError, match='多个账号'):
        gb.resolve_main_account(db, 'pi', model)
    assert gb.resolve_main_account(db, 'pi', model, 'fixed', other) == other
    assert gb.resolve_main_account(db, 'pi', model, 'auto') in (pi_hub.step, other)


def test_droid_binding_ordinal_matches_installed_order(monkeypatch):
    binding = dict(name='测试', provider_id='p', model='A', models=['A','B','C'], protocol='openai')
    monkeypatch.setattr(gb, 'binding', lambda *a: binding)
    monkeypatch.setattr(gb, 'provider_for_engine', lambda *a: {'models':['A','C','B']})
    monkeypatch.setattr(gb, 'effective_exit', lambda *a, **k: 'auto')
    monkeypatch.setattr(gb, '_native_preset_models', lambda *a: [])
    monkeypatch.setattr(gb, 'account_note', lambda *a: '')
    monkeypatch.setattr(gb.ea, 'active', lambda *a: '测试账号')
    catalog = gb.engine_status(None, 'droid')['preset_models']
    assert [(row['id'],row['label']) for row in catalog] == [('A','A'),('B','B'),('C','C')]
    assert gb.resolve_raw_model(None, 'droid', 'custom:TailAI-Gateway-1') == 'B'
    assert gb.cli_model('droid', binding, gb.resolve_raw_model(None, 'droid', 'C')) == 'custom:CrewDeck-Gateway-2'


@pytest.mark.anyio
async def test_model_preferences_validate_as_one_choice(hub, monkeypatch):
    monkeypatch.setattr(cd, 'get_enabled_discovered_engines', lambda db: [{'engine_id':'ext:local-test'}])
    for engine in ('codex', 'ext:local-test', cd.BUILTIN_AGENT_ID):
        body = dict(last_engine=engine, last_model='selected', last_effort='high', last_account_mode='auto')
        resp = await hub.client.post('/api/ui-prefs', json=body)
        assert resp.status_code == 200
        assert all(resp.json()['ui_prefs'][k] == v for k,v in body.items())
    failed = await hub.client.post('/api/ui-prefs', json={'last_engine':'ext:disabled', 'last_model':'wrong'})
    assert failed.status_code == 400
    stored = hub.db.get_setting('ui_prefs')
    assert (stored['last_engine'], stored['last_model']) == (cd.BUILTIN_AGENT_ID, 'selected')


@pytest.mark.anyio
async def test_thread_override_shared_across_connections_forks_and_followup_retry(hub, monkeypatch):
    override = dict(harness='pi', model='tailai_gateway/step-5', effort='high',
                    account='step-test', account_locked=True)
    choice = dict(subagent_override=override, preferred_account_mode='auto', preferred_account='')
    with closing(HubDatabase(hub.db.db_path)) as peer:
        before = peer.poll_peer_state()
        resp = await hub.client.patch(hub.url, json=choice)
        assert resp.status_code == 200, resp.text
        assert all(resp.json()['thread'][k] == v for k,v in choice.items())
        assert peer.poll_peer_state()[0] != before[0]
        listed = next(row for row in peer.list_threads() if row['id'] == hub.tid)
        assert listed['subagent_override'] == peer.get_thread(hub.tid)['subagent_override'] == override
        assistant = _add_followup(hub)
        fork = peer.fork_thread(hub.tid, assistant['id'])
        assert fork['preferred_account_mode'] == 'auto' and fork['subagent_override'] == override
        peer.delete_thread(fork['id'])
        assert peer.get_setting('thread_model_choice:' + fork['id']) is None
    body = {'question_id':f'followup_{hub.tid}_{assistant["id"]}', 'answers':{'database':{'selected':['postgres']}}}
    start = AsyncMock(side_effect=[RuntimeError('暂时冲突'), {}])
    monkeypatch.setattr(hub.runner, 'start_turn', start)
    response = await hub.client.post(hub.url + '/question-response', json=body)
    assert response.status_code == 409 and hub.runner.get_dismissed_followup_questions() == {}
    response = await hub.client.post(hub.url + '/question-response', json=body)
    assert response.status_code == 200, response.text
    assert start.call_args.kwargs['default_subagent_model'] == override['model']
    assert start.call_args.kwargs['default_subagent_account'] == override['account']
    assert (await hub.client.patch(hub.url, json={'subagent_override':None})).json()['thread']['subagent_override'] is None


@pytest.mark.anyio
async def test_pc_handoff_validates_account_before_takeover(hub, monkeypatch):
    from modules.pc_bridge import PCBridgeManager

    bridge = PCBridgeManager(hub.db, hub.runner)
    bridge.upsert_synced_sessions('test-pc', '测试电脑', '', [
        {'engine':'pi', 'native_session_id':'original', 'model':'tailai_gateway/step-5', 'title':'本地会话',
         'messages':[{'role':'user', 'content':'测试历史'}]}])
    takeover = AsyncMock(side_effect=AssertionError('无效请求不得停止原任务'))
    handoff = AsyncMock(side_effect=AssertionError('无效请求不得导入历史'))
    monkeypatch.setattr(PCBridgeManager, 'takeover_running_session', takeover)
    monkeypatch.setattr(PCBridgeManager, 'handoff_to_cloud_thread', handoff)
    baseline = len(hub.db.list_threads())
    uri = '/api/pc/sessions/pc:test-pc:pi:original/handoff'
    payload = {'takeover_running':True, 'account_mode':'fixed', 'account':'missing'}
    assert (await hub.client.post(uri, json=payload)).status_code == 400
    assert (await hub.client.post(uri.replace(':original', ':deleted'), json=payload)).status_code == 404
    assert len(hub.db.list_threads()) == baseline
    takeover.assert_not_awaited()
    handoff.assert_not_awaited()
