from fastapi.testclient import TestClient
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager


def test_pages_match_full_snapshot_and_handshake(tmp_path):
    db = HubDatabase(tmp_path / 'history.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    pc = PCBridgeManager(db, runner)
    tid = db.create_thread()['id']
    for i in range(39):
        db.add_message(tid, 'user', str(i))
    pc.upsert_synced_sessions('pc', 'pc', '', [dict(engine='codex', native_session_id='demo',
        messages=[dict(role='user', content=str(i)) for i in range(39)])])
    sid = pc.list_sessions()[0]['id']
    with TestClient(build_api_app(db, router, runner, pc_bridge=pc), client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': "100." + "125.125.108"}) as client:
        for url, ws in [(f'/api/threads/{tid}', f'/ws/threads/{tid}'),
                        (f'/api/pc/sessions/{sid}', f'/ws/pc-sessions/{sid}')]:
            full = client.get(url).json()['messages']
            page = client.get(url+'?page=1').json()
            got = page['messages']; assert got == full[-16:]
            with client.websocket_connect(ws+'?page=1&known_version='+page['version']) as sock:
                assert sock.receive_json()['unchanged']
            with client.websocket_connect(ws+'?page=1') as sock:
                assert sock.receive_json()['messages'] == got
            if 'thread' in page:
                db.add_message(tid, 'user', '翻页期间追加')
            while page['before'] is not None:
                page = client.get(url+'?page=1&peek=1&before='+str(page['before'])).json()
                assert 0 < len(page['messages']) <= 16
                got = page['messages'] + got
            assert got == full
