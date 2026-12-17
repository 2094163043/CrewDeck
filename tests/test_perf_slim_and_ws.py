import pytest
from fastapi.testclient import TestClient

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager


@pytest.fixture
def hub(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'batch-b.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    pc = PCBridgeManager(db, runner)

    async def empty(**kwargs):
        return []

    monkeypatch.setattr(runner, 'inspect_engines_status', empty)
    monkeypatch.setattr(router, 'list_exits_with_status', empty)
    with TestClient(build_api_app(db, router, runner, pc_bridge=pc), client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': '100.64.0.0', 'X-TailAI-Admin-Node': '1'}) as client:
        yield client, db, pc


def test_bootstrap_events(hub, monkeypatch):
    client, db, pc = hub
    sessions = [dict(engine='codex', native_session_id=str(idx), messages=[dict(role='user', content='样本')])
                for idx in range(83)]
    for batch in (sessions[:80], sessions[80:]):
        pc.upsert_synced_sessions('pc', 'pc', '', batch)
    pc.upsert_synced_sessions('pc', 'pc', '', [dict(engine='codex', native_session_id='empty', messages=[])])
    with db._connect() as conn:
        assert conn.execute('SELECT COUNT(*) FROM pc_sessions WHERE message_count=0').fetchone()[0] == 1
    assert len(pc.list_sessions()) == 83
    assert len(pc.get_public_summary(include_sessions=True)['sessions']) == 80
    monkeypatch.setattr(pc, 'list_sessions', lambda **kwargs: pytest.fail('启动接口不应读取会话列表'))
    boot = client.get('/api/bootstrap').json()
    assert boot['pc_status'] == dict(hosts=pc.list_hosts(), session_count=83, sessions=[], sessions_deferred=True)
    version = boot['threads_version']
    with client.websocket_connect('/ws/events?known_version='+version) as socket:
        assert socket.receive_json() == dict(type='events_snapshot', unchanged=True, version=version)
    thread = db.create_thread()
    with client.websocket_connect('/ws/events?known_version='+version) as socket:
        snapshot = socket.receive_json()
        assert snapshot['version'] != version and snapshot['threads'][0]['id'] == thread['id']
        assert snapshot['context_windows'] == boot['context_windows']


@pytest.mark.parametrize('local', [False, True], ids=['threads', 'pc_sessions'])
def test_detail_trace_and_handshake(hub, local):
    client, db, pc = hub
    plan = dict(title='Tool: TodoWrite', detail={'todos': ['检查']})
    tools = [plan, dict(kind='plan'), dict(title='shell', output='结果')]
    summary = dict(first_body_ms=90, total_tokens=32, pricing={'model': 'local'}, cost_usd=0.01)
    metrics = dict(summary, phases={'body': 80}, api_steps=[{'tokens': 32}], steps=['生成'])
    content = '<think>原文中的标签</think>保留正文'
    if local:
        pc.upsert_synced_sessions('pc', 'pc', '', [dict(engine='codex', native_session_id='test',
                                  messages=[dict(role='assistant', content=content)])])
        owner = pc.list_sessions()[0]['id']
        msg = pc.get_session_detail(owner)['messages'][0]

        def update(**fields):
            msg.update(fields)
            pc._save_session_messages(owner, [msg], 1000)

        api, ws = f'/api/pc/sessions/{owner}', f'/ws/pc-sessions/{owner}'
    else:
        owner = db.create_thread()['id']
        msg = db.add_message(owner, 'assistant', content)

        def update(**fields):
            db.update_message(msg['id'], **fields)

        api, ws = f'/api/threads/{owner}', f'/ws/threads/{owner}'

    update(thinking='原始思考', tool_events=tools, stage_metrics=metrics)
    full = client.get(api+'?page=1').json()
    assert full['messages'] == client.get(api).json()['messages']
    original = full['messages'][0]
    assert original['thinking'] == '原始思考' and original['tool_events'] == tools and 'trace_deferred' not in original
    slim = client.get(api+'?page=1&slim=1&known_version='+full['version']).json()
    version = slim['version']
    assert version != full['version']
    slim_summary = dict(summary, ctx_stats=[0, 1, None, None, None, None, None, None, None])
    expected = dict(original, thinking='', thinking_chars=4, tool_events=tools[:2], tool_count=1,
                    stage_metrics=slim_summary, has_stage_detail=True, trace_deferred=True, has_tools=True, has_thinking=True)
    assert slim['messages'] == [expected]
    with client.websocket_connect(ws+'?slim=1&page=1&known_version='+version) as socket:
        assert socket.receive_json() == dict(type='snapshot', unchanged=True, version=version)
    trace = f"/messages/{msg['id']}/trace"
    expected_trace = dict(ok=True, id=msg['id'], thinking='原始思考', tool_events=tools,
                          stage_metrics=metrics, **({} if local else {'subagent_runs': []}))
    assert client.get(api+trace).json() == expected_trace
    assert client.get(api+'-other'+trace).status_code == 404
    assert client.get(api+'/messages/999/trace').status_code == 404
    update(thinking='等长变化')
    assert client.get(api+'?slim=1&page=1').json()['version'] != version
    update(status='streaming')
    live = client.get(api+'?slim=1&known_version='+version).json()
    assert 'version' not in live and live['messages'][0]['thinking'] == '等长变化'
    assert live['messages'][0]['tool_events'] == tools
    assert live['messages'][0]['stage_metrics'] == metrics
    with client.websocket_connect(ws+'?slim=1') as socket:
        assert socket.receive_json()['messages'] == live['messages']

    for stage_metrics, deferred in ((metrics, True), (summary, False)):
        update(status='done', thinking='', tool_events=[], stage_metrics=stage_metrics)
        slim_msg = client.get(api+'?slim=1').json()['messages'][0]
        assert slim_msg['stage_metrics'] == (slim_summary if deferred else summary)
        assert slim_msg['trace_deferred'] is deferred and slim_msg['has_stage_detail'] is deferred
        assert client.get(api+trace).json()['stage_metrics'] == stage_metrics
