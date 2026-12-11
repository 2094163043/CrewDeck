from fastapi.testclient import TestClient
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


def test_detail_handshake(tmp_path):
    db = HubDatabase(tmp_path / 'switch.db')
    tid = db.create_thread()['id']
    msg = db.add_message(tid, 'assistant', '原文')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    headers = {'X-Real-IP': "100." + "125.125.108"}
    with TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000), headers=headers) as client:
        api = f'/api/threads/{tid}'
        ws = f'/ws/threads/{tid}'
        query = '?known_version=' + client.get(api).json()['version']
        assert client.get(api + query).json()['unchanged']
        with client.websocket_connect(ws + query) as socket:
            assert socket.receive_json()['unchanged']
        with client.websocket_connect(ws) as socket:
            assert socket.receive_json()['messages'][0]['content'] == '原文'
        db.update_message(msg['id'], content='新文')
        with client.websocket_connect(ws + query) as socket:
            assert socket.receive_json()['messages'][0]['content'] == '新文'
        db.update_message(msg['id'], status='streaming')
        assert 'version' not in client.get(api).json()
