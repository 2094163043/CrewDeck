import pytest
from fastapi.testclient import TestClient
from modules.cli_runners import ThreadRunManager
from modules.context_bridge import prepare_turn_context
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


def test_branch_snapshot_and_resume(tmp_path):
    db = HubDatabase(tmp_path / 'branch.db')
    parent = db.create_thread(workspace_dir=str(tmp_path), preferred_engine='codex', permission_mode='plan')['id']
    db.update_thread(parent, engine_sessions={'codex': {'session_id': 'main-only'}})
    db.add_message(parent, 'user', '开头')
    anchor = db.add_message(parent, 'assistant', '分叉点', engine='codex')['id']
    db.update_message(anchor, output_tokens=25, cost_usd=0.01)
    db.add_message(parent, 'user', '仅在主线')
    before = db.query_usage_analytics()
    child = db.fork_thread(parent, anchor)
    messages = db.list_messages(child['id'])
    assert [m['content'] for m in messages] == ['开头', '分叉点']
    assert all(m['inherited'] for m in messages)
    assert child['engine_sessions'] == {} and child['turn_count'] == 0
    assert child['permission_mode'] == 'plan' and child['workspace_dir'] == str(tmp_path)
    assert child['parent_thread_id'] == parent and child['fork_message_id'] == anchor
    assert db.thread_reported_usage(child['id'])['turns'] == 0
    assert db.query_usage_analytics() == before
    plan = prepare_turn_context(messages, child['engine_sessions'], 'codex', '追问', str(tmp_path))
    assert not plan.resume_session_id and '分叉点' in plan.final_prompt and '仅在主线' not in plan.final_prompt
    db.add_message(child['id'], 'user', '仅在分支')
    assert '仅在分支' not in [m['content'] for m in db.list_messages(parent)]
    db.truncate_messages(parent, anchor)
    db.delete_thread(parent)
    db.close()
    restored = HubDatabase(tmp_path / 'branch.db')
    assert restored.get_thread(child['id'])['parent_thread_id'] is None
    assert [m['content'] for m in restored.list_messages(child['id'])] == ['开头', '分叉点', '仅在分支']


def test_fork_route(tmp_path):
    db = HubDatabase(tmp_path / 'api.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    parent = db.create_thread()['id']
    other = db.create_thread()['id']
    mid = db.add_message(parent, 'assistant', '进行中', status='streaming')['id']
    with TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': "100." + "125.125.108", 'Origin':'http://testserver'}) as client:
        def fork(tid):
            return client.post(f'/api/threads/{tid}/messages/{mid}/fork')
        assert fork(other).status_code == 404 and fork(parent).status_code == 409
        assert len(db.list_threads()) == 2
        db.update_message(mid, status='done')
        child = fork(parent).json()['thread']['id']
        with client.websocket_connect(f'/ws/threads/{child}?page=1') as ws:
            snap = ws.receive_json()
            assert snap['thread']['parent_thread_id'] == parent and snap['messages'][0]['inherited']


@pytest.mark.skip(reason='等待 O3 同步最新前端静态资产后启用')
def test_side_pane_interactions():
    import subprocess
    from pathlib import Path
    subprocess.run(['node', str(Path(__file__).with_name('side_branch.cjs'))], check=True, timeout=10)
