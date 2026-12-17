"""验证思考、阶段汇报与工具步骤的真实时间线及瘦身契约。"""
import asyncio
from copy import deepcopy

import pytest
from fastapi.testclient import TestClient

from modules import agy_acp_server, cli_runners as cli
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.codex_server import _TurnText
from modules.context_bridge import TurnContextPlan
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import _slim_message, _slim_subagent_run, build_api_app
from modules.pc_bridge import PCBridgeManager
from modules.streaming_slim import compact_streaming_stage_metrics
from modules.turn_control import TurnControl


@pytest.fixture
def clock(monkeypatch):
    now = [100.0]
    monkeypatch.setattr(cli.time, 'perf_counter', lambda: now[0])
    return now


def telemetry(acc, *, finished=False):
    return acc.build_telemetry(model='', user_prompt='', final_prompt='', duration_ms=1000, finished=finished)


def agy_update(acc, kind, text='', **fields):
    update = dict(sessionUpdate=kind, **fields)
    if text:
        update['content'] = dict(type='text', text=text)
    assert agy_acp_server._feed_update(acc, update) is True


def test_accumulator_initializes_timeline_state(clock):
    acc = StreamTurnAccumulator('codex', turn_start=0)
    assert acc._turn_start_mono == 100.0
    assert acc.trace_stream == [] and acc._trace_seq == 0
    assert acc._active_think_entry is None and acc._active_think_start is None


@pytest.mark.parametrize(('text', 'expected'), [
    ('', ''),
    ('   \n  ', ''),
    ('**旧标题**\n分析\n**最后标题。**', '最后标题'),
    ('**短**\n## 章节标题 ##\n# 最后标题', '最后标题'),
    ('第一行\n第二行\n最后短句。', '最后短句'),
    ('第一行\n' + '长' * 65, '第一行'),
    ('**x**\n## 甲', '甲'),
    ('---\n***\n```', ''),
    ('**' + '标' * 80 + '**', '标' * 80),
    ('**' + '标' * 81 + '**', ''),
])
def test_thinking_headline_priority_and_boundaries(text, expected):
    assert cli._extract_thinking_headline(text) == expected
    assert StreamTurnAccumulator._extract_thinking_headline(text) == expected


def test_append_thinking_preserves_text_and_merges_only_active_segment(clock):
    acc = StreamTurnAccumulator('codex')
    acc.append_thinking('分析。')
    clock[0] += 0.125
    acc.append_thinking('继续')
    first = acc.trace_stream[0]
    assert acc.thinking == '分析。\n\n继续'
    assert first == dict(kind='thinking', id='th_1', text='分析。继续', ts_ms=0, duration_ms=125)
    assert acc._active_think_entry is first and acc._active_think_start == 100.0
    clock[0] += 0.25
    acc.record_commentary('正在检查')
    assert first['duration_ms'] == 375
    assert acc._active_think_entry is None and acc._active_think_start is None
    clock[0] += 0.5
    acc.append_thinking('复核')
    assert [item['kind'] for item in acc.trace_stream] == ['thinking', 'commentary', 'thinking']
    assert acc.trace_stream[-1]['ts_ms'] == 875
    assert acc.trace_stream[-1]['text'] == '复核'
    before = deepcopy(acc.trace_stream)
    acc.append_thinking('')
    assert acc.trace_stream == before


def test_streaming_thinking_updates_keep_trace_in_same_generation(tmp_path, clock, monkeypatch):
    """50ms 连续思考不能等待 250ms 用量窗口，轨迹必须随每帧 thinking 同步。"""
    db = HubDatabase(tmp_path / 'thinking-stream.db')
    try:
        runner = ThreadRunManager(db, LocalExitProxyRouter())
        thread = db.create_thread(preferred_engine='codex')
        message = db.add_message(thread['id'], 'assistant', '', engine='codex', status='streaming')
        queue = runner.subscribe(thread['id'])
        runner._controls[thread['id']] = TurnControl(thread['id'], 'one-shot', lambda payload: None)

        async def probe(exit_id):
            return {'ok': True, 'ip': '1.2.3.4'}

        monkeypatch.setattr(runner.exit_router, 'before_turn', probe)
        chunks = ['先分析', '当前约束', '再核对', '遥测契约', '最后', '汇总']

        async def fake_execute(**kwargs):
            acc, progress = kwargs['acc'], kwargs['progress']
            for chunk in chunks:
                clock[0] += 0.05
                acc.append_thinking(chunk)
                progress()
            return acc, 0, ''

        monkeypatch.setattr(runner, '_execute_cli_once', fake_execute)
        plan = TurnContextPlan(resume_session_id=None, final_prompt='做任务', handoff_from='', synced_msg_count=0)
        asyncio.run(runner._run_turn_task(
            thread_id=thread['id'], assistant_msg_id=message['id'], user_text='做任务', prior_messages=[],
            plan=plan, engine='codex', model='gpt-5.4', effort='', effective_exit='auto',
            permission_mode='auto', workspace_dir='',
        ))

        events = []
        while not queue.empty():
            events.append(queue.get_nowait())
        updates = [event for event in events if event.get('type') == 'turn_update' and event.get('thinking')]
        assert len(updates) == len(chunks)
        expected = ''
        for event, chunk in zip(updates, chunks):
            expected += chunk
            assert event['thinking'] == expected
            telemetry = event['telemetry']
            trace = telemetry['stage_metrics']['trace_stream']
            assert telemetry['trace_stream'] == trace
            assert trace[-1]['kind'] == 'thinking'
            assert trace[-1]['text'] == expected
            assert telemetry['stage_metrics']['thinking_segments'] == 1
    finally:
        db.close()


def test_commentary_updates_in_place_and_ignores_empty_text(clock):
    acc = StreamTurnAccumulator('codex')
    acc.append_thinking('思考')
    clock[0] += 0.2
    acc.record_commentary('  正在检查  ', item_id='m1')
    entry = acc.trace_stream[-1]
    clock[0] += 0.3
    acc.record_commentary('检查完成', item_id='m1')
    assert acc.trace_stream[-1] is entry
    assert entry['kind'] == 'commentary' and entry['text'] == '检查完成'
    assert entry['ts_ms'] == 200 and entry['item_id'] == 'm1'
    assert acc.trace_stream[0]['duration_ms'] == 200
    snapshot = deepcopy(acc.trace_stream)
    acc.record_commentary('  \n ', item_id='m1')
    assert acc.trace_stream == snapshot


def test_archive_content_preserves_all_existing_contracts(clock):
    acc = StreamTurnAccumulator('codex')
    acc.append_thinking('推理')
    acc.content = '阶段正文'
    acc._codex_thoughts = ['旧思考']
    acc._codex_thought_index = {('agent_message', 'm'): 0}
    acc._codex_body = {'m': '阶段正文'}
    acc._codex_partial_answers = {'m'}
    clock[0] += 0.4
    acc.archive_content()
    assert acc.content == '' and acc._codex_body == {} and acc._codex_partial_answers == set()
    assert acc._archived_parts == ['阶段正文']
    assert acc.thinking == '推理\n\n阶段正文'
    assert acc._codex_thoughts == ['旧思考', '阶段正文']
    assert acc._codex_thought_index == {}
    assert [item['kind'] for item in acc.trace_stream] == ['thinking', 'commentary']
    assert acc.trace_stream[0]['duration_ms'] == 0
    assert acc._active_think_entry is None
    assert acc.trace_stream[1]['text'] == '阶段正文'
    acc.archive_content()
    assert len(acc.trace_stream) == 2 and acc._archived_parts == ['阶段正文']


def test_content_setter_settles_thinking_only_for_new_nonempty_content(clock):
    acc = StreamTurnAccumulator('codex')
    acc.append_thinking('推理')
    clock[0] += 0.15
    acc.content = '正文'
    assert acc.trace_stream[0]['duration_ms'] == 150
    acc.append_thinking('第二段')
    clock[0] += 0.05
    acc.content = '正文'
    assert acc._active_think_entry is not None
    acc.content = '正文更新'
    assert acc.trace_stream[-1]['duration_ms'] in (49, 50)
    acc.append_thinking('第三段')
    acc.content = ''
    assert acc._active_think_entry is not None


def test_tools_settle_thinking_skip_plan_and_deduplicate_updates(clock):
    acc = StreamTurnAccumulator('codex')
    acc.append_thinking('推理')
    think_entry = acc._active_think_entry
    clock[0] += 0.12
    acc.upsert_tool('plan', 'update_plan', status='done')
    acc.upsert_tool('steps', 'Tool: update_steps', status='done')
    acc.upsert_tool('todo', 'TodoWrite', status='done')
    assert acc._active_think_entry is think_entry
    assert acc._active_think_start == 100.0
    assert [item['id'] for item in acc.tool_events] == ['plan', 'steps', 'todo']
    assert [item['title'] for item in acc.tool_events] == ['update_plan', 'Tool: update_steps', 'TodoWrite']
    assert [item['kind'] for item in acc.trace_stream] == ['thinking']
    clock[0] += 0.08
    acc.upsert_tool('t1', '读取', status='running')
    entry = acc.trace_stream[-1]
    assert entry == dict(kind='tool', tool_id='t1', ts_ms=200)
    assert acc.trace_stream[0]['duration_ms'] == 200
    acc.append_thinking('再次推理')
    acc.upsert_tool('t1', '读取', status='done', output='结果')
    assert len(acc.trace_stream) == 3
    assert acc.trace_stream[1] is entry
    assert acc.tool_events[-1]['status'] == 'done'


def test_tool_run_time_is_excluded_from_thinking_ms(clock):
    """思考 → 工具执行 → 再思考：工具耗时不得计入思考时长，前后两段思考正常累加。"""
    acc = StreamTurnAccumulator('codex')
    acc.append_thinking('第一段思考')
    clock[0] += 0.25
    acc.upsert_tool('t1', '读取', status='running')
    # 工具启动即暂停思考计时器：已累计 250ms，计时锚点被清空。
    assert acc.thinking_duration_ms == 250
    assert acc._think_start_mono is None
    clock[0] += 0.75
    acc.upsert_tool('t1', '读取', status='done', output='结果')
    # 工具执行期间思考时长保持不变。
    assert acc.thinking_duration_ms == 250
    clock[0] += 0.25
    acc.append_thinking('第二段思考')
    # thinking.setter 在计时器清空后自动重启新锚点。
    assert acc._think_start_mono == clock[0] == 101.25
    clock[0] += 0.125
    metrics = telemetry(acc, finished=True)
    assert metrics['thinking_ms'] == 375
    assert [item['duration_ms'] for item in acc.trace_stream if item['kind'] == 'thinking'] == [250, 125]


def test_plan_tool_running_keeps_thinking_timer(clock):
    """规划类工具不打断思考：运行态下思考计时器照常累计。"""
    acc = StreamTurnAccumulator('codex')
    acc.append_thinking('推理')
    clock[0] += 0.25
    acc.upsert_tool('plan', 'update_plan', status='running')
    assert acc._think_start_mono == 100.0
    clock[0] += 0.25
    acc.upsert_tool('plan', 'update_plan', status='done')
    assert acc._think_start_mono == 100.0
    assert telemetry(acc, finished=True)['thinking_ms'] == 500


@pytest.mark.parametrize(('title', 'expected'), [
    ('update_plan', True),
    ('Tool: update_steps', True),
    ('TodoWrite', True),
    ('Tool: TodoWrite', True),
    ('Tool: read_file', False),
    ('run_command', False),
])
def test_is_plan_tool_title_boundaries(title, expected):
    assert cli._is_plan_tool_title(title) is expected


def test_current_phase_priority():
    acc = StreamTurnAccumulator('codex')
    assert acc.current_phase() == 'connecting'
    acc.thinking = '思考'
    assert acc.current_phase() == 'thinking'
    acc.content = '  '
    assert acc.current_phase() == 'thinking'
    acc.content = '正文'
    assert acc.current_phase() == 'answer'
    acc.upsert_tool('t', '工具', status='running')
    assert acc.current_phase() == 'tools'
    acc.upsert_tool('t', '工具', status='done')
    assert acc.current_phase() == 'answer'


def test_cancelled_tool_is_finished_and_stops_tool_clock(clock):
    acc = StreamTurnAccumulator('agy')
    acc.content = '已有正文'
    acc.upsert_tool('t', '工具', status='running')
    assert acc.current_phase() == 'tools'
    clock[0] += 0.25
    acc.upsert_tool('t', '工具', status='cancelled')
    assert acc.current_phase() == 'answer'
    assert acc.tool_events[0]['status'] == 'cancelled'
    assert acc.tool_events[0]['duration_ms'] == 250
    assert 't' not in acc._tool_start_monos


def test_turn_control_records_idempotent_steer_between_segments(clock, monkeypatch):
    acc = StreamTurnAccumulator('agy')
    snapshots = []
    monkeypatch.setattr('modules.turn_control.time.time', lambda: 1234.56789)
    control = TurnControl('turn', 'agy-acp', snapshots.append, on_steer=acc.record_steer)
    acc.append_thinking('插话前思考')
    clock[0] += 0.1
    acc.upsert_tool('before', '插话前工具', status='running')
    clock[0] += 0.1
    item = control.submit('s1', '补充说明', [])
    assert item['created_at'] == 1234.568 and item['ts_ms'] in (199, 200)
    assert snapshots[-1][0] is not item and snapshots[-1][0]['ts_ms'] == item['ts_ms']
    steer = acc.trace_stream[-1]
    assert steer == dict(kind='steer', id='st_s1', instruction_id='s1', ts_ms=item['ts_ms'])
    assert acc.trace_stream[0]['duration_ms'] in (99, 100)
    assert control.submit('s1', '补充说明', []) is item
    assert acc.record_steer(item) is steer
    assert sum(entry.get('kind') == 'steer' for entry in acc.trace_stream) == 1
    clock[0] += 0.1
    acc.append_thinking('插话后思考')
    acc.upsert_tool('after', '插话后工具', status='running')
    assert [entry['kind'] for entry in acc.trace_stream] == [
        'thinking', 'tool', 'steer', 'thinking', 'tool']


def test_record_steer_archives_content_before_anchor(clock):
    acc = StreamTurnAccumulator('agy')
    acc.append_thinking('前置思考')
    acc.content = '插话前中间正文'
    clock[0] += 0.2
    item = {'id': 'early', 'text': '补充', 'attachments': [], 'status': 'waiting'}
    entry = acc.record_steer(item)
    assert item['ts_ms'] == entry['ts_ms'] == 200
    assert acc.content == '' and acc._archived_parts == ['插话前中间正文']
    assert [part['kind'] for part in acc.trace_stream] == ['thinking', 'commentary', 'steer']
    # 正文 setter 按既有契约在正文到达时（同一时刻）结算前置思考段。
    assert acc.trace_stream[0]['duration_ms'] == 0


def test_codex_text_after_steer_is_strictly_later(clock):
    acc = StreamTurnAccumulator('codex')
    turn = _TurnText(acc)
    turn.update('r1', 'reasoning', '插话前推理', append=True)
    acc.upsert_tool('before', '插话前工具', status='running')
    clock[0] += 0.1
    acc.record_steer({'id': 's1'})
    clock[0] += 0.1
    turn.update('r2', 'reasoning', '插话后推理', append=True)
    turn.update('c1', 'commentary', '插话后汇报', append=True)
    turn.update('r1', 'reasoning', '插话前推理完成', append=False)
    assert [entry['kind'] for entry in acc.trace_stream] == [
        'thinking', 'tool', 'steer', 'thinking', 'commentary']
    steer_index = next(index for index, entry in enumerate(acc.trace_stream) if entry['kind'] == 'steer')
    assert acc.trace_stream[steer_index]['instruction_id'] == 's1'
    assert turn.trace_positions['r2'] > steer_index and turn.trace_positions['c1'] > steer_index
    assert acc.trace_stream[0]['text'] == '插话前推理完成'
    assert acc.trace_stream[steer_index + 1]['text'] == '插话后推理'


def test_telemetry_finishes_segment_and_returns_safe_bounded_trace(clock):
    acc = StreamTurnAccumulator('codex')
    acc.append_thinking('**真实标题**\n' + '思' * 17000)
    clock[0] += 0.25
    acc.record_commentary('阶段')
    for index in range(125):
        acc.trace_stream.append(dict(kind='commentary', id=f'c_{index}', text='汇报', ts_ms=index))
    acc.trace_stream.append(dict(kind='thinking', id='long', text='思' * 17000, ts_ms=998))
    acc.trace_stream.append(dict(kind='thinking', id='extra', text='尾部', ts_ms=999))
    metrics = telemetry(acc, finished=True)
    assert metrics['thinking_ms'] == 250
    assert metrics['thinking_headline'] == '真实标题'
    assert metrics['thinking_segments'] == 3 and metrics['commentary_count'] == 126
    assert len(metrics['trace_stream']) == 120
    assert metrics['trace_stream'][-1]['id'] == 'extra'
    long_copy = next(item for item in metrics['trace_stream'] if item['id'] == 'long')
    assert long_copy['text'] == '思' * 16000
    assert len(acc.trace_stream[0]['text']) == len(acc.thinking)
    metrics['trace_stream'][-1]['text'] = '改写安全副本'
    assert acc.trace_stream[-1]['text'] == '尾部'
    assert telemetry(acc, finished=True)['thinking_ms'] == 250


def test_telemetry_without_trace_has_duration_but_no_trace_keys():
    metrics = telemetry(StreamTurnAccumulator('codex'))
    assert metrics['thinking_ms'] == 0
    assert not {'trace_stream', 'thinking_segments', 'commentary_count', 'thinking_headline'} & metrics.keys()


def test_turn_text_updates_reasoning_and_commentary_in_original_positions(clock):
    acc = StreamTurnAccumulator('codex')
    turn = _TurnText(acc)
    turn.update('r1', 'reasoning', '分析', append=True)
    clock[0] += 0.1
    turn.update('c1', 'commentary', '正在检查', append=True)
    acc.upsert_tool('t1', '读取', status='running')
    clock[0] += 0.2
    turn.update('r1', 'reasoning', '分析完成', append=False)
    turn.update('r2', 'reasoning', '复核', append=True)
    turn.update('c1', 'commentary', '检查完成', append=False)
    assert [item['kind'] for item in acc.trace_stream] == ['thinking', 'commentary', 'tool', 'thinking']
    assert [item.get('item_id') for item in acc.trace_stream] == ['r1', 'c1', None, 'r2']
    assert [item.get('text') for item in acc.trace_stream] == ['分析完成', '检查完成', None, '复核']
    assert turn.trace_positions == {'r1': 0, 'c1': 1, 'r2': 3}
    assert acc.thinking == '分析完成\n\n检查完成\n\n复核'
    assert acc._archived_parts == []
    assert acc.trace_stream[0]['duration_ms'] in (99, 100)
    assert acc.content == '' and acc._first_body_ms is None


def test_turn_text_late_commentary_keeps_first_appearance_before_tool():
    acc = StreamTurnAccumulator('codex')
    turn = _TurnText(acc)
    turn.update('legacy', None, '准备', append=True)
    acc.upsert_tool('tool', '读取', status='running')
    turn.update('late', 'commentary', '迟到阶段', append=True)
    turn.update('legacy', 'commentary', '准备完成', append=False)
    assert [item['kind'] for item in acc.trace_stream] == ['commentary', 'tool', 'commentary']
    assert [item.get('item_id') for item in acc.trace_stream] == ['legacy', None, 'late']
    assert [item.get('text') for item in acc.trace_stream] == ['准备完成', None, '迟到阶段']
    assert acc._archived_parts == ['准备完成']
    assert turn.trace_positions == {'legacy': 0, 'late': 2}


def test_turn_text_archived_legacy_body_is_not_duplicated():
    acc = StreamTurnAccumulator('codex')
    turn = _TurnText(acc)
    turn.update('a', None, '准备', append=True)
    turn.archive_legacy()
    turn.publish()
    turn.update('a', 'commentary', '准备完成', append=False)
    assert len(acc.trace_stream) == 1
    assert acc.trace_stream[0]['text'] == '准备完成'
    assert acc._archived_parts == ['准备完成']


def test_agy_multistep_thinking_commentary_tool_interleaving(clock):
    acc = StreamTurnAccumulator('agy')
    agy_update(acc, 'agent_thought_chunk', '第一步')
    clock[0] += 0.1
    agy_update(acc, 'agent_message_chunk', '准备')
    clock[0] += 0.1
    agy_update(acc, 'tool_call', toolCallId='t1', title='读取', status='in_progress')
    clock[0] += 0.1
    agy_update(acc, 'agent_thought_chunk', '第二步')
    clock[0] += 0.1
    agy_update(acc, 'agent_message_chunk', '检查中')
    agy_update(acc, 'tool_call', toolCallId='t2', title='核对', status='in_progress')
    agy_update(acc, 'tool_call_update', toolCallId='t1', status='completed', rawOutput='结果')
    agy_update(acc, 'plan', entries=[dict(content='计划', status='completed')])
    agy_update(acc, 'agent_thought_chunk', '第三步')
    assert acc.current_phase() == 'tools'
    agy_update(acc, 'tool_call_update', toolCallId='t2', status='completed', rawOutput='核对结果')
    agy_update(acc, 'agent_message_chunk', '最终答案')
    assert [item['kind'] for item in acc.trace_stream] == [
        'thinking', 'commentary', 'tool', 'thinking', 'commentary', 'tool', 'thinking']
    # 同一工具完成帧不新开工具轨迹，update_plan 也不进入轨迹。
    assert [item.get('text') for item in acc.trace_stream if item['kind'] != 'tool'] == [
        '第一步', '准备', '第二步', '检查中', '第三步']
    assert acc.trace_stream[0]['duration_ms'] in (99, 100)
    assert acc.trace_stream[3]['duration_ms'] in (99, 100)
    assert acc._archived_parts == ['准备', '检查中']
    assert acc.thinking == '第一步\n\n准备第二步\n\n检查中第三步'
    assert acc.content == '最终答案'
    assert acc.current_phase() == 'answer'


def test_compose_final_content_does_not_prepend_question_brief(clock):
    acc = StreamTurnAccumulator('agy')
    acc.content = '提问前说明。'
    acc.upsert_tool('q1', 'Tool: ask_question', status='running')
    assert acc.compose_final_content('最终结论。') == '最终结论。'
    # 旧版拼接正文头部含说明前缀时自动剥离，trace_stream 原文保持不变
    assert acc.compose_final_content('提问前说明。\n\n最终结论。') == '最终结论。'
    assert [item['text'] for item in acc.trace_stream if item.get('question_brief')] == ['提问前说明。']


def test_streaming_trace_trim_keeps_short_metrics_identity():
    trace = [dict(kind='thinking', text='思' * 1000)] * 24
    metrics = dict(trace_stream=trace)
    assert compact_streaming_stage_metrics(metrics) is metrics
    assert metrics['trace_stream'] is trace
    assert compact_streaming_stage_metrics(None) is None


def test_streaming_trace_trim_is_bounded_selective_and_immutable():
    trace = [dict(kind='thinking', text='旧' * 500, ts_ms=0)]
    trace += [dict(kind='commentary', text='短', ts_ms=1)]
    trace += [dict(kind='tool', tool_id='t', ts_ms=2)]
    trace += [dict(kind='commentary', text='中' * 400, ts_ms=3)]
    trace += [dict(kind='thinking', text='最' * 500, ts_ms=index) for index in range(4, 25)]
    metrics = dict(trace_stream=trace, thinking_ms=12)
    before = deepcopy(metrics)
    slim = compact_streaming_stage_metrics(metrics)
    assert slim is not metrics and metrics == before
    assert len(slim['trace_stream']) == 25
    assert slim['trace_stream'][0]['text'] == '旧' * 300
    assert slim['trace_stream'][0]['truncated'] is True
    assert slim['trace_stream'][1] is trace[1]
    assert slim['trace_stream'][2] is trace[2]
    assert slim['trace_stream'][3]['text'] == '中' * 300
    assert slim['trace_stream'][3]['truncated'] is True
    assert all(slim['trace_stream'][index] is trace[index] for index in range(17, 25))
    assert 'ctx_stats' not in slim


def test_streaming_trace_trim_preserves_steer_metadata():
    steer = dict(kind='steer', id='st_s1', instruction_id='s1', ts_ms=123)
    trace = [steer] + [dict(kind='thinking', text='旧' * 500, ts_ms=index) for index in range(1, 25)]
    metrics = dict(trace_stream=trace)
    slim = compact_streaming_stage_metrics(metrics)
    assert slim['trace_stream'][0] is steer
    assert slim['trace_stream'][0] == dict(kind='steer', id='st_s1', instruction_id='s1', ts_ms=123)


def test_slim_message_defers_trace_and_preserves_thinking_summary():
    metrics = dict(thinking_ms=123, thinking_headline='真实标题', thinking_segments=2,
                   commentary_count=3, trace_stream=[dict(kind='thinking', text='思' * 1000)])
    msg = dict(role='assistant', status='done', thinking='完整思考', stage_metrics=metrics)
    before = deepcopy(msg)
    slim = _slim_message(msg)
    assert msg == before
    assert slim['thinking'] == ''
    assert 'trace_stream' not in slim['stage_metrics']
    assert 'trace_skeleton' not in slim['stage_metrics']
    assert slim['stage_metrics']['thinking_ms'] == 123
    assert slim['stage_metrics']['thinking_headline'] == '真实标题'
    assert slim['stage_metrics']['thinking_segments'] == 2
    assert slim['stage_metrics']['commentary_count'] == 3
    assert slim['trace_deferred'] is True and slim['has_stage_detail'] is True


@pytest.mark.parametrize('trigger', [
    {'subagent_runs': [dict(id='run-1', status='done')]},
    {'instructions': [dict(id='i1')]},
])
def test_slim_message_keeps_text_free_trace_skeleton_for_inline_events(trigger):
    trace_stream = [
        dict(kind='thinking', id='th_1', text='大段思考', ts_ms=0, duration_ms=120, extra='丢弃'),
        dict(kind='commentary', item_id='c1', text='阶段汇报', ts_ms=120, duration_ms=None),
        dict(kind='tool', tool_id='tool-1', text='工具文本', ts_ms=200, duration_ms=30),
        dict(kind='steer', id='st_i1', instruction_id='i1', text='插话文本', ts_ms=230, duration_ms=None),
    ]
    msg = dict(role='assistant', status='done', thinking='完整思考',
               stage_metrics=dict(trace_stream=trace_stream), **trigger)
    before = deepcopy(msg)

    slim = _slim_message(msg)

    assert msg == before
    assert 'trace_stream' not in slim['stage_metrics']
    assert slim['stage_metrics']['trace_skeleton'] == [
        dict(kind='thinking', ts_ms=0, duration_ms=120),
        dict(kind='commentary', ts_ms=120),
        dict(kind='tool', ts_ms=200, duration_ms=30, tool_id='tool-1'),
        dict(kind='steer', ts_ms=230, instruction_id='i1'),
    ]
    assert all('text' not in item for item in slim['stage_metrics']['trace_skeleton'])
    assert [list(item) for item in slim['stage_metrics']['trace_skeleton']] == [
        ['kind', 'ts_ms', 'duration_ms'],
        ['kind', 'ts_ms'],
        ['kind', 'ts_ms', 'duration_ms', 'tool_id'],
        ['kind', 'ts_ms', 'instruction_id'],
    ]


@pytest.mark.parametrize('inline_fields', [
    {},
    {'subagent_runs': []},
    {'subagent_runs': [], 'instructions': []},
])
def test_slim_message_omits_trace_skeleton_without_inline_events(inline_fields):
    msg = dict(role='assistant', status='done', thinking='完整思考',
               stage_metrics=dict(trace_stream=[dict(kind='thinking', text='思考', ts_ms=0)]),
               **inline_fields)
    before = deepcopy(msg)

    slim = _slim_message(msg)

    assert msg == before
    assert 'trace_stream' not in slim['stage_metrics']
    assert 'trace_skeleton' not in slim['stage_metrics']


def test_slim_message_thinking_duration_fallback():
    metrics = dict(phases=dict(thinking=dict(duration_ms=456)), thinking_ms=None)
    slim = _slim_message(dict(role='assistant', status='done', stage_metrics=metrics))
    assert slim['stage_metrics']['thinking_ms'] == 456


@pytest.fixture
def hub(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'timeline.db')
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
        headers={'X-Real-IP': '100.64.0.0', 'X-TailAI-Admin-Node': '1'},
    ) as client:
        yield client
    db.close()


def test_thread_trace_returns_full_thinking_tools_stage_metrics_and_subagent_runs(hub, monkeypatch):
    trace = dict(
        thinking='完整思考',
        tool_events=[dict(tool_id='tool-1', status='done')],
        stage_metrics=dict(trace_stream=[dict(kind='thinking', text='思考')]),
        subagent_runs=[],
    )
    monkeypatch.setattr(HubDatabase, 'message_trace', lambda self, thread_id, message_id: trace)

    response = hub.get('/api/threads/thread-1/messages/7/trace')

    assert response.status_code == 200
    assert response.json() == dict(
        ok=True,
        thinking='完整思考',
        tool_events=[dict(tool_id='tool-1', status='done')],
        stage_metrics=dict(trace_stream=[dict(kind='thinking', text='思考')]),
    )
    assert 'subagent_runs' not in response.json()


def test_thread_trace_preserves_heavy_subagent_runs(hub, monkeypatch):
    long_task = '超长子任务' * 200
    run = dict(
        id='run-1',
        thread_id='thread-1',
        message_id=7,
        status='done',
        model='test-model',
        cost_usd=0.25,
        total_tokens=1234,
        task=long_task,
        task_preview='子代理卡片任务预览',
        stage_metrics=dict(
            api_steps=[dict(input_tokens=1000)],
            phases=dict(thinking=dict(duration_ms=100)),
            tool_calls=[dict(output='巨型工具输出')],
            steps=[dict(name='巨型步骤')],
            cost_known=True,
            cost_usd=0.25,
            total_tokens=1234,
            account_id='account-1',
            account_label='测试账户',
            replan=dict(needed=True, reason='需要重规划', internal='不应返回'),
            checkpoint=dict(stopped=True, steer_note='已暂停', internal='不应返回'),
            pricing=dict(rates=[1, 2, 3]),
            events=[dict(text='巨型事件')],
        ),
        heavy_unknown='不应返回',
    )
    trace = dict(thinking='完整思考', tool_events=[], stage_metrics={}, subagent_runs=[run])
    monkeypatch.setattr(HubDatabase, 'message_trace', lambda self, thread_id, message_id: trace)

    response = hub.get('/api/threads/thread-1/messages/7/trace')

    assert response.status_code == 200
    slim_run = response.json()['subagent_runs'][0]
    assert slim_run == _slim_subagent_run(run)
    assert slim_run['task'] == '子代理卡片任务预览'
    assert slim_run['id'] == 'run-1'
    assert slim_run['status'] == 'done'
    assert slim_run['model'] == 'test-model'
    assert slim_run['cost_usd'] == 0.25
    assert slim_run['stage_metrics']['total_tokens'] == 1234
    assert slim_run['stage_metrics'] == dict(
        cost_known=True,
        cost_usd=0.25,
        total_tokens=1234,
        account_id='account-1',
        account_label='测试账户',
        replan=dict(needed=True, reason='需要重规划'),
        checkpoint=dict(stopped=True, steer_note='已暂停'),
    )
    assert 'heavy_unknown' not in slim_run


def test_thread_trace_missing_message_returns_404(hub, monkeypatch):
    monkeypatch.setattr(HubDatabase, 'message_trace', lambda self, thread_id, message_id: None)

    response = hub.get('/api/threads/thread-1/messages/999/trace')

    assert response.status_code == 404
    assert response.json()['detail'] == '消息不存在'


@pytest.mark.parametrize('display', ['auto', 'expanded', 'compact', 'hidden'])
def test_ui_prefs_thinking_display_enum(hub, display):
    response = hub.post('/api/ui-prefs', json={'thinking_display': display})
    assert response.status_code == 200
    prefs = response.json()['ui_prefs']
    assert prefs['thinking_display'] == display
    assert prefs['hide_thinking'] is (display == 'hidden')


@pytest.mark.parametrize(('payload', 'display', 'hidden'), [
    ({'hide_thinking': True}, 'hidden', True),
    ({'hide_thinking': False}, None, False),
    ({'hide_thinking': True, 'thinking_display': 'compact'}, 'compact', False),
    ({'hide_thinking': False, 'thinking_display': 'hidden'}, 'hidden', True),
    ({'thinking_display': 'invalid'}, None, None),
])
def test_ui_prefs_legacy_hide_thinking_compatibility(hub, payload, display, hidden):
    response = hub.post('/api/ui-prefs', json=payload)
    assert response.status_code == 200
    prefs = response.json()['ui_prefs']
    assert prefs.get('thinking_display') == display
    assert prefs.get('hide_thinking') is hidden
