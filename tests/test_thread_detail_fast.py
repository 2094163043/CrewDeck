"""会话详情 slim=1 子代理裁剪与服务端 LRU 详情缓存专项回归测试。"""
from __future__ import annotations

import copy
import json
import sqlite3

import pytest
from fastapi.testclient import TestClient

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import _slim_message, _slim_subagent_run, build_api_app
from modules.pc_bridge import PCBridgeManager


@pytest.fixture
def hub(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'detail-fast.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    pc = PCBridgeManager(db, runner)

    async def empty(**kwargs):
        return []

    monkeypatch.setattr(runner, 'inspect_engines_status', empty)
    monkeypatch.setattr(router, 'list_exits_with_status', empty)
    with TestClient(
        build_api_app(db, router, runner, pc_bridge=pc),
        client=('127.0.0.1', 50000),
        headers={'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'},
    ) as client:
        yield client, db, runner, pc
    db.close()


def _make_heavy_stage_metrics() -> dict:
    """构造包含巨型遥测数组与卡片必需字段的子代理 stage_metrics 样本。"""
    return {
        'cost_known': True,
        'cost_usd': 0.1234,
        'total_tokens': 88400,
        'replan': {'needed': True, 'reason': '接口字段不符，请主审重规划', 'raw_trace': 'R' * 4000},
        'checkpoint': {'stopped': True, 'steer_note': '先保留已有改动并收口', 'history': ['H' * 1000]},
        'api_steps': [
            {'input_tokens': 2000 + i, 'output_tokens': 120, 'payload': 'A' * 300}
            for i in range(40)
        ],
        'phases': {
            'tools': {'duration_ms': 9200, 'steps': [{'name': f'tool_{i}', 'blob': 'B' * 200} for i in range(30)]},
            'thinking': {'tokens': 4500},
        },
        'steps': [{'idx': i, 'raw': 'S' * 200} for i in range(25)],
        'tool_calls': [{'id': f'tc_{i}', 'args': 'C' * 200} for i in range(20)],
        'pricing': {'source': 'catalog', 'in_per_1m': 1.25, 'out_per_1m': 10.0},
        'events': [{'type': 'delta', 'chunk': 'E' * 200} for i in range(20)],
    }


def test_slim_subagent_run_and_message_immutability():
    """验证 _slim_subagent_run 与 _slim_message 对完成态与流式态均瘦身，且不原地修改入参。"""
    heavy_metrics = _make_heavy_stage_metrics()
    long_task = '核验长任务正文：' + ('任务细节' * 200)
    raw_run_with_preview = {
        'id': 'sa_unit_1',
        'thread_id': 't1',
        'message_id': 10,
        'parent_run_id': '',
        'root_run_id': 'sa_unit_1',
        'resumed_from_run_id': '',
        'depth': 1,
        'harness': 'codex',
        'harness_name': 'Codex',
        'model': 'gpt-5',
        'effort': 'high',
        'permission_mode': 'auto',
        'exit_id': 'oracle_sg',
        'status': 'done',
        'round_index': 2,
        'max_rounds': 3,
        'task_kind': 'review',
        'routing_reason': '自动路由',
        'task': long_task,
        'task_preview': long_task[:160],
        'error_text': '',
        'duration_ms': 4200,
        'tool_count': 6,
        'changed_files_count': 2,
        'input_tokens': 50000,
        'cached_tokens': 30000,
        'output_tokens': 8400,
        'reasoning_tokens': 1200,
        'cost_usd': 0.1234,
        'child_count': 1,
        'activity_kind': 'done',
        'activity_text': '已变更 2 个文件',
        'created_at': 1700000000.0,
        'updated_at': 1700000004.2,
        'finished_at': 1700000004.2,
        'stage_metrics': heavy_metrics,
        'thinking': '不应透传到 slim 列表的原始思考',
        'content': '不应透传到 slim 列表的原始正文',
    }
    raw_run_no_preview = {
        'id': 'sa_unit_2',
        'status': 'running',
        'task': 'X' * 500,
        'task_preview': '',
        'stage_metrics': {'cost_known': False, 'api_steps': [{'input_tokens': 100}]},
    }
    snapshot_run = copy.deepcopy(raw_run_with_preview)

    slim_run = _slim_subagent_run(raw_run_with_preview)
    # 原字典及嵌套 stage_metrics 绝对未被原地修改
    assert raw_run_with_preview == snapshot_run
    assert slim_run['task'] == raw_run_with_preview['task_preview']
    assert slim_run['activity_text'] == '已变更 2 个文件'
    assert slim_run['cost_usd'] == 0.1234
    assert 'thinking' not in slim_run and 'content' not in slim_run
    assert slim_run['stage_metrics'] == {
        'cost_known': True,
        'cost_usd': 0.1234,
        'total_tokens': 88400,
        'replan': {'needed': True, 'reason': '接口字段不符，请主审重规划'},
        'checkpoint': {'stopped': True, 'steer_note': '先保留已有改动并收口'},
    }

    # 无 task_preview 时按 240 字符截断 task
    slim_no_prev = _slim_subagent_run(raw_run_no_preview)
    assert len(slim_no_prev['task']) == 240
    assert slim_no_prev['stage_metrics'] == {'cost_known': False}

    # streaming 消息进入 _slim_message 同样瘦身 subagent_runs，且不原地修改入参 msg
    stream_msg = {
        'id': 11,
        'role': 'assistant',
        'status': 'streaming',
        'thinking': '实时思考',
        'tool_events': [{'title': 'Tool: bash', 'status': 'running'}],
        'stage_metrics': {'total_tokens': 100},
        'subagent_runs': [raw_run_with_preview],
    }
    stream_before = copy.deepcopy(stream_msg)
    slim_stream = _slim_message(stream_msg)
    assert stream_msg == stream_before
    assert slim_stream is not stream_msg
    assert 'api_steps' not in slim_stream['subagent_runs'][0]['stage_metrics']
    assert slim_stream['subagent_runs'][0]['stage_metrics']['checkpoint']['steer_note'] == '先保留已有改动并收口'


def test_slim_trims_subagent_runs_while_drilldown_endpoints_stay_full(hub):
    """slim=1 裁剪 subagent_runs 巨型遥测与超长任务；/subagents 与详情保留全量，/trace 复用轻量裁剪。"""
    client, db, _runner, _pc = hub
    tid = db.create_thread('子代理瘦身测试')['id']
    mid = db.add_message(tid, 'assistant', '主回复已完成', status='done')['id']
    long_task = '请逐项核验后端会话详情优化：' + ('详细背景与验收项。' * 120)
    heavy_metrics = _make_heavy_stage_metrics()

    run = db.create_subagent_run(
        thread_id=tid,
        message_id=mid,
        harness='codex',
        harness_name='Codex',
        model='gpt-5',
        effort='high',
        task=long_task,
        task_kind='review',
        round_index=2,
        max_rounds=3,
        routing_reason='主审复核',
    )
    db.update_subagent_run(
        run['id'],
        status='done',
        thinking='子代理推理',
        content='子代理完整结论',
        tool_events=[{'title': 'read_file', 'detail': {'path': 'modules/http_routes.py'}, 'status': 'done'}],
        tool_count=4,
        changed_files=['modules/http_routes.py'],
        duration_ms=3500,
        input_tokens=60000,
        cached_tokens=40000,
        output_tokens=2400,
        cost_usd=0.1234,
        stage_metrics=heavy_metrics,
        finished_at=run['created_at'] + 3.5,
    )

    # 再补一条未早停的常规完成态子代理，顺带验证其 activity_kind == 'done'
    normal_run = db.create_subagent_run(
        thread_id=tid,
        message_id=mid,
        harness='codex',
        harness_name='Codex',
        model='gpt-5',
        effort='medium',
        task='常规完成态核验',
    )
    db.update_subagent_run(
        normal_run['id'],
        status='done',
        content='常规完成',
        changed_files=['modules/http_routes.py'],
        duration_ms=1200,
        stage_metrics={'cost_known': True, 'cost_usd': 0.01, 'api_steps': [{'input_tokens': 500}]},
        finished_at=normal_run['created_at'] + 1.2,
    )

    full_resp = client.get(f'/api/threads/{tid}?page=1')
    slim_resp = client.get(f'/api/threads/{tid}?page=1&slim=1')
    assert full_resp.status_code == 200 and slim_resp.status_code == 200
    # 剔除巨型 stage_metrics 与超长 task 后，slim 响应体显著小于全量响应
    assert len(slim_resp.content) < len(full_resp.content) * 0.3

    slim_runs_by_id = {item['id']: item for item in slim_resp.json()['messages'][0]['subagent_runs']}
    slim_run = slim_runs_by_id[run['id']]
    assert slim_run['id'] == run['id']
    assert slim_run['task'] == slim_run['task_preview']
    assert len(slim_run['task']) <= 240
    assert slim_run['task_preview'] == long_task[:160]
    # checkpoint.stopped=True 时 subagent_activity 优先回报中途收口状态
    assert slim_run['activity_kind'] == 'step'
    assert '已中途收口交主审' in slim_run['activity_text']
    assert slim_run['cost_usd'] == pytest.approx(0.1234)
    assert slim_run['round_index'] == 2 and slim_run['task_kind'] == 'review'

    sm = slim_run['stage_metrics']
    assert sm['cost_known'] is True
    assert sm['cost_usd'] == pytest.approx(0.1234)
    assert sm['total_tokens'] == 88400
    assert sm['replan'] == {'needed': True, 'reason': '接口字段不符，请主审重规划'}
    assert sm['checkpoint'] == {'stopped': True, 'steer_note': '先保留已有改动并收口'}
    for dropped in ('api_steps', 'phases', 'steps', 'tool_calls', 'pricing', 'events'):
        assert dropped not in sm

    slim_normal = slim_runs_by_id[normal_run['id']]
    assert slim_normal['activity_kind'] == 'done'
    assert slim_normal['activity_text']
    assert slim_normal['task'] == '常规完成态核验'
    assert 'api_steps' not in slim_normal['stage_metrics']

    # /subagents 与详情接口保持完整字段与原始长任务
    subagents_run = next(r for r in client.get(f'/api/threads/{tid}/messages/{mid}/subagents').json()['runs'] if r['id'] == run['id'])
    detail_run = client.get(f'/api/subagents/runs/{run["id"]}').json()['run']
    for full_item in (subagents_run, detail_run):
        assert full_item['task'] == long_task
        full_sm = full_item['stage_metrics']
        assert len(full_sm['api_steps']) == 40
        assert len(full_sm['phases']['tools']['steps']) == 30
        assert len(full_sm['steps']) == 25
        assert len(full_sm['tool_calls']) == 20
        assert full_sm['pricing']['source'] == 'catalog'
        assert len(full_sm['events']) == 20
    # /trace 按既有性能契约复用 _slim_subagent_run，仅返回长任务预览与卡片必需遥测字段。
    trace_run = next(r for r in client.get(f'/api/threads/{tid}/messages/{mid}/trace').json()['subagent_runs'] if r['id'] == run['id'])
    assert trace_run['task'] == long_task[:160]
    assert len(trace_run['task']) <= 240
    assert trace_run['stage_metrics']['cost_known'] is True
    for dropped in ('api_steps', 'phases', 'steps', 'tool_calls', 'pricing', 'events'):
        assert dropped not in trace_run['stage_metrics']


def test_detail_payload_cache_hit_and_invalidation(hub, monkeypatch):
    """无 known_version 二次请求命中 detail_payloads 缓存；同进程或跨进程写库后立即失效。"""
    client, db, _runner, _pc = hub
    tid = db.create_thread('详情缓存测试')['id']
    db.add_message(tid, 'user', '你好')
    mid = db.add_message(tid, 'assistant', '首版回复', status='done')['id']

    page_calls = 0
    orig_page = db.message_page

    def counting_page(*args, **kwargs):
        nonlocal page_calls
        page_calls += 1
        return orig_page(*args, **kwargs)

    monkeypatch.setattr(db, 'message_page', counting_page)

    url = f'/api/threads/{tid}?page=1&slim=1'
    # 首次冷请求：查库并填充缓存
    first = client.get(url).json()
    ver1 = first['version']
    assert ver1 and page_calls == 1
    assert first['messages'][-1]['content'] == '首版回复'

    # 无 known_version 的二次冷请求：直接命中 detail_payloads，不重复查 db.message_page
    second = client.get(url).json()
    assert page_calls == 1
    assert second['version'] == ver1
    assert second['messages'][-1]['content'] == '首版回复'

    # 携带过期/不同 known_version 同样命中 detail_payloads
    stale_known = client.get(f'{url}&known_version=stale-ver').json()
    assert page_calls == 1
    assert stale_known['version'] == ver1
    assert not stale_known.get('unchanged')

    # WS 无 known_version 首帧复用同一稳定缓存
    with client.websocket_connect(f'/ws/threads/{tid}?page=1&slim=1') as ws:
        snap = ws.receive_json()
        assert snap['type'] == 'snapshot' and snap['version'] == ver1
        assert snap['messages'][-1]['content'] == '首版回复'
    assert page_calls == 1

    # 携带相同 known_version 仍返回轻量 unchanged
    unchanged = client.get(f'{url}&known_version={ver1}').json()
    assert unchanged == {'unchanged': True, 'version': ver1}
    assert page_calls == 1

    # 同进程消息更新后立即失效，重建缓存并返回最新正文
    db.update_message(mid, content='同进程更新回复')
    updated = client.get(url).json()
    assert page_calls == 2
    assert updated['version'] != ver1
    assert updated['messages'][-1]['content'] == '同进程更新回复'

    # 再次冷请求命中更新后的缓存
    updated_hit = client.get(url).json()
    assert page_calls == 2
    assert updated_hit['version'] == updated['version']

    # 外部独立连接直接写 SQLite（模拟跨进程写入）后立即失效
    ext = sqlite3.connect(str(db.db_path))
    try:
        ext.execute('UPDATE messages SET content=? WHERE id=?', ('跨进程写入回复', mid))
        ext.commit()
    finally:
        ext.close()
    cross = client.get(url).json()
    assert page_calls == 3
    assert cross['version'] != updated['version']
    assert cross['messages'][-1]['content'] == '跨进程写入回复'

    # 存在 streaming 消息时不得缓存，避免后续读到过期流式态
    stream_id = db.add_message(tid, 'assistant', '流式输出-1', status='streaming')['id']
    s1 = client.get(url).json()
    assert 'version' not in s1 and page_calls == 4
    s2 = client.get(url).json()
    assert 'version' not in s2 and page_calls == 5
    db.update_message(stream_id, content='流式结束', status='done')


def test_unread_done_peek_cache_and_mark_read_invalidation(hub, monkeypatch):
    """unread_done=1 时 peek=1 可命中服务端缓存，但 peek=0 必须清除未读并返回已读态。"""
    client, db, _runner, _pc = hub
    tid = db.create_thread('未读缓存测试')['id']
    db.add_message(tid, 'assistant', '任务已完成', status='done')
    db.set_thread_run_state(tid, unread_done=1)

    page_calls = 0
    orig_page = db.message_page

    def counting_page(*args, **kwargs):
        nonlocal page_calls
        page_calls += 1
        return orig_page(*args, **kwargs)

    monkeypatch.setattr(db, 'message_page', counting_page)

    # peek=1 首次读取保持 unread_done=1 并写入缓存
    p1 = client.get(f'/api/threads/{tid}?page=1&slim=1&peek=1').json()
    assert page_calls == 1
    assert p1['thread']['unread_done'] == 1
    ver_unread = p1['version']
    assert ver_unread

    # peek=1 再次无 known_version 读取命中 detail_payloads，不重复查库，仍为未读
    p2 = client.get(f'/api/threads/{tid}?page=1&slim=1&peek=1').json()
    assert page_calls == 1
    assert p2['version'] == ver_unread
    assert p2['thread']['unread_done'] == 1
    assert db.get_thread(tid)['unread_done'] == 1

    # peek=0（用户实际打开会话）必须穿透缓存、标记已读并返回已读态
    opened = client.get(f'/api/threads/{tid}?page=1&slim=1&peek=0').json()
    assert page_calls == 2
    assert opened['thread']['unread_done'] == 0
    assert opened['version'] != ver_unread
    assert db.get_thread(tid)['unread_done'] == 0

    # 已读后的无 known_version 再次 peek=0 读取可安全命中最新已读缓存
    opened_again = client.get(f'/api/threads/{tid}?page=1&slim=1&peek=0').json()
    assert page_calls == 2
    assert opened_again['thread']['unread_done'] == 0
    assert opened_again['version'] == opened['version']


def test_detail_payload_cache_lru_eviction_bound(hub, monkeypatch):
    """验证 detail_payloads 有界 LRU 上限（64 条）生效，超限时淘汰最久未使用条目。"""
    client, db, _runner, _pc = hub
    tids = []
    for i in range(66):
        tid = db.create_thread(f'LRU-{i}')['id']
        db.add_message(tid, 'assistant', f'回复-{i}', status='done')
        tids.append(tid)

    page_calls: dict[str, int] = {}
    orig_page = db.message_page

    def counting_page(thread_id, *args, **kwargs):
        page_calls[thread_id] = page_calls.get(thread_id, 0) + 1
        return orig_page(thread_id, *args, **kwargs)

    monkeypatch.setattr(db, 'message_page', counting_page)

    # 先访问 0..63 填满 64 条缓存
    for tid in tids[:64]:
        assert client.get(f'/api/threads/{tid}?page=1&slim=1').status_code == 200
    assert page_calls[tids[0]] == 1 and page_calls[tids[1]] == 1

    # 重新访问 tid[0] 使其移至 LRU 末尾（变热），随后写入 tid[64] 应淘汰 tid[1] 而保留 tid[0]
    assert client.get(f'/api/threads/{tids[0]}?page=1&slim=1').status_code == 200
    assert page_calls[tids[0]] == 1

    assert client.get(f'/api/threads/{tids[64]}?page=1&slim=1').status_code == 200
    assert client.get(f'/api/threads/{tids[65]}?page=1&slim=1').status_code == 200

    # tid[0] 仍在缓存内，tid[1] 已被 LRU 淘汰需重新查库
    assert client.get(f'/api/threads/{tids[0]}?page=1&slim=1').status_code == 200
    assert page_calls[tids[0]] == 1

    assert client.get(f'/api/threads/{tids[1]}?page=1&slim=1').status_code == 200
    assert page_calls[tids[1]] == 2
