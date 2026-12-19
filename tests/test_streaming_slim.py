import json

import pytest
from fastapi.testclient import TestClient

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import _slim_message, build_api_app
from modules.pc_bridge import PCBridgeManager
from modules.streaming_slim import compact_streaming_stage_metrics, compact_streaming_tools


@pytest.fixture
def hub(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'streaming-slim.db')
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
        yield client, db, runner


def test_compact_streaming_tools_keeps_short_plans_running_and_recent():
    short = [{'title': 'Tool: run_command', 'status': 'done', 'detail': 'x' * 600, 'output': 'y' * 2000}]
    assert compact_streaming_tools(short) is short

    plan = {'title': 'Tool: update_steps', 'status': 'done', 'detail': {'steps': [{'title': 'S1', 'status': 'done'}]}, 'output': 'ok'}
    running_old = {'title': 'Tool: run_command', 'status': 'running', 'detail': 'd' * 800, 'output': 'o' * 1500}
    tools = [plan, running_old]
    for idx in range(30):
        detail = json.dumps({
            'CommandLine': f'echo step-{idx} && ' + ('a' * 500),
            'toolSummary': f'步骤 {idx}',
            'Path': f'/tmp/file_{idx}.py',
            'huge_blob': 'z' * 800,
        }, ensure_ascii=False)
        tools.append({
            'id': f'step-{idx}',
            'title': 'Tool: run_command',
            'status': 'done',
            'duration_ms': 120,
            'detail': detail,
            'output': f'Command exited with code 0.\n' + ('日志行\n' * 400),
        })

    raw_bytes = len(json.dumps(tools, ensure_ascii=False))
    slim = compact_streaming_tools(tools)
    slim_bytes = len(json.dumps(slim, ensure_ascii=False))

    assert len(slim) == len(tools)
    assert slim[0] is plan
    assert slim[1] is running_old
    # 最近 8 步保持原样
    for item_orig, item_slim in zip(tools[-8:], slim[-8:]):
        assert item_slim is item_orig
    # 较早已完成项被显著精简，但保留合法 JSON 元数据与截断标记
    older = slim[2]
    assert older['output_truncated'] is True
    assert older['output'].startswith('Command exited with code 0.')
    parsed_detail = json.loads(older['detail'])
    assert parsed_detail['toolSummary'] == '步骤 0'
    assert parsed_detail['Path'] == '/tmp/file_0.py'
    assert 'huge_blob' not in parsed_detail
    # 原始列表未被就地修改，且 30 步样本下体积缩减超过一半
    assert 'output_truncated' not in tools[2]
    assert slim_bytes < raw_bytes * 0.5


def test_compact_streaming_stage_metrics_preserves_summary_and_ctx_stats():
    small = {
        'total_tokens': 100,
        'api_steps': [{'input_tokens': 80, 'output_tokens': 20}],
        'phases': {'tools': {'duration_ms': 10, 'steps': [{'name': 't1'}]}},
    }
    assert compact_streaming_stage_metrics(small) is small

    big = {
        'exact_usage': True,
        'total_tokens': 95000,
        'input_tokens': 90000,
        'output_tokens': 5000,
        'cost_usd': 0.42,
        'api_steps': [
            {'input_tokens': 1000 + i, 'output_tokens': 50, 'cached_tokens': 500, 'cache_reported': True, 'pad': 'x' * 200}
            for i in range(40)
        ],
        'phases': {
            'context_input': {'tokens': 12000},
            'thinking': {'tokens': 3000},
            'tools': {
                'tokens': 5000,
                'duration_ms': 9876,
                'step_count': 40,
                'steps': [{'name': f't{i}', 'detail': 'd' * 200} for i in range(40)],
            },
            'answer': {'tokens': 1500},
        },
    }
    raw_bytes = len(json.dumps(big, ensure_ascii=False))
    slim = compact_streaming_stage_metrics(big)
    slim_bytes = len(json.dumps(slim, ensure_ascii=False))

    assert len(slim['api_steps']) == 1
    assert slim['api_steps'][0]['input_tokens'] == 1039
    assert slim['ctx_stats'][:5] == [9876, 40, 1039, 50, 500]
    assert len(slim['phases']['tools']['steps']) == 8
    assert slim['phases']['tools']['step_count'] == 40
    assert slim['total_tokens'] == 95000
    assert slim_bytes < raw_bytes * 0.25


def test_compact_streaming_stage_metrics_keeps_question_brief_full_text():
    brief_text = '提问前说明' * 200
    trace = [{'kind': 'commentary', 'id': 'c_brief', 'text': brief_text,
              'ts_ms': 1, 'question_brief': True}]
    trace += [{'kind': 'commentary', 'id': f'c_{i}', 'text': '普通说明' * 200, 'ts_ms': 10 + i}
              for i in range(30)]
    metrics = {
        'api_steps': [{'input_tokens': 1000 + i, 'output_tokens': 20} for i in range(12)],
        'trace_stream': trace,
    }
    slim = compact_streaming_stage_metrics(metrics)
    # 触发裁剪后，打标条目完整保留原文与标记，不被截成 300 字
    slim_brief = slim['trace_stream'][0]
    assert slim_brief['question_brief'] is True
    assert slim_brief['text'] == brief_text
    # 普通说明条目仍按 300 字截断
    slim_plain = slim['trace_stream'][1]
    assert 'question_brief' not in slim_plain
    assert slim_plain['text'] == ('普通说明' * 200)[:300]
    assert slim_plain.get('truncated') is True


def test_slim_message_trace_skeleton_keeps_question_id():
    trace = [{'kind': 'question', 'id': 'q_1', 'question_id': 'q_1', 'ts_ms': 12, 'text': '题目'}]
    msg = dict(role='assistant', status='done', thinking='', tool_events=[],
               instructions=[{'id': 'i1'}],
               stage_metrics=dict(trace_stream=trace))
    slim = _slim_message(msg)
    assert slim['stage_metrics']['trace_skeleton'] == [
        {'kind': 'question', 'ts_ms': 12, 'question_id': 'q_1'}
    ]


def test_slim_message_preserves_pending_question_trace_and_tool_events():
    tool = {'id': 'call_q', 'title': 'Tool: ask_question', 'status': 'done',
            'detail': '{}', 'output': '等待用户回答'}
    trace = [
        {'kind': 'commentary', 'id': 'c_1', 'text': '判断说明', 'question_brief': True, 'ts_ms': 1},
        {'kind': 'thinking', 'id': 'th_1', 'text': '思考', 'ts_ms': 2},
    ]
    msg = dict(role='assistant', status='done', thinking='完整思考', content='最终',
               tool_events=[tool],
               stage_metrics=dict(trace_stream=trace, thinking_ms=5))
    slim = _slim_message(msg)
    assert slim['trace_deferred'] is False
    assert slim['stage_metrics']['trace_stream'] == trace
    assert any(item.get('id') == 'call_q' for item in slim['tool_events'])
    assert slim['has_stage_detail'] is True


def test_slim_message_preserves_trace_when_pending_flag_marked():
    trace = [{'kind': 'commentary', 'id': 'c_1', 'text': '判断说明',
              'question_brief': True, 'ts_ms': 1}]
    msg = dict(role='assistant', status='done', thinking='', content='正文',
               tool_events=[], stage_metrics=dict(trace_stream=trace))
    slim = _slim_message(msg, preserve_pending=True)
    assert slim['trace_deferred'] is False
    assert slim['stage_metrics']['trace_stream'] == trace


def test_streaming_slim_http_and_ws_live_stamp_handshake(hub):
    client, db, _runner = hub
    tid = db.create_thread()['id']
    msg = db.add_message(tid, 'assistant', '正在输出', status='streaming')
    tools = [
        {
            'id': f't-{i}',
            'title': 'Tool: run_command',
            'status': 'done',
            'duration_ms': 50,
            'detail': json.dumps({'CommandLine': f'cmd {i} ' + ('a' * 400), 'toolSummary': f'命令 {i}'}),
            'output': f'Command exited with code 0.\n' + ('输出内容' * 400),
        }
        for i in range(25)
    ]
    metrics = {
        'total_tokens': 12345,
        'api_steps': [{'input_tokens': 1000 + i, 'output_tokens': 10, 'pad': 'p' * 150} for i in range(20)],
        'phases': {
            'context_input': {'tokens': 1000},
            'thinking': {'tokens': 500},
            'tools': {'tokens': 800, 'duration_ms': 2500, 'step_count': 20, 'steps': [{'name': f's{i}'} for i in range(20)]},
            'answer': {'tokens': 200},
        },
    }
    db.update_message(msg['id'], tool_events=tools, stage_metrics=metrics)

    # 非 slim 接口保留全量原文，同时下发 X-TailAI-Live-Stamp
    full_resp = client.get(f'/api/threads/{tid}?page=1')
    assert full_resp.status_code == 200
    full_json = full_resp.json()
    assert 'version' not in full_json
    assert 'output_truncated' not in full_json['messages'][0]['tool_events'][0]

    # slim=1 显著瘦身，不破坏无 version 契约，且下发 X-TailAI-Live-Stamp
    slim_resp = client.get(f'/api/threads/{tid}?page=1&slim=1')
    assert slim_resp.status_code == 200
    live_stamp = slim_resp.headers.get('X-TailAI-Live-Stamp')
    assert live_stamp and len(live_stamp) == 64
    slim_json = slim_resp.json()
    assert 'version' not in slim_json
    assert len(slim_resp.content) < len(full_resp.content) * 0.5
    assert slim_json['messages'][0]['tool_events'][0]['output_truncated'] is True
    assert len(slim_json['messages'][0]['stage_metrics']['api_steps']) == 1
    assert slim_json['messages'][0]['stage_metrics']['ctx_stats'][1] == 20

    # /trace 仍保留 100% 完整工具与遥测数据
    trace_json = client.get(f'/api/threads/{tid}/messages/{msg["id"]}/trace').json()
    assert 'output_truncated' not in trace_json['tool_events'][0]
    assert len(trace_json['stage_metrics']['api_steps']) == 20

    # 携带刚拿到的 live_stamp 建 WS，后端直接返回轻量 unchanged，跳过重复全量快照
    with client.websocket_connect(f'/ws/threads/{tid}?page=1&slim=1&live_stamp={live_stamp}') as ws:
        snap = ws.receive_json()
        assert snap == {'type': 'snapshot', 'unchanged': True, 'live_stamp': live_stamp}

    # 一旦数据库有新进度落盘，旧 live_stamp 自动失效并返回最新快照
    db.update_message_progress(msg['id'], content='正在输出·追加')
    with client.websocket_connect(f'/ws/threads/{tid}?page=1&slim=1&live_stamp={live_stamp}') as ws:
        snap = ws.receive_json()
        assert snap['type'] == 'snapshot' and not snap.get('unchanged')
        assert snap['messages'][0]['content'] == '正在输出·追加'

    # 对话被删除后，即便带旧 live_stamp 也应正常按 4404 关闭
    db.delete_thread(tid)
    with pytest.raises(Exception):
        with client.websocket_connect(f'/ws/threads/{tid}?page=1&slim=1&live_stamp={live_stamp}') as ws:
            ws.receive_json()
