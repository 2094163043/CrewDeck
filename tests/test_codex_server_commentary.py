"""验证主会话逐项分流及真实 App Server 的消息阶段。"""
import asyncio
import json
import os
import shutil
from typing import NamedTuple
from unittest.mock import AsyncMock

import pytest

from modules import codex_server
from modules.cli_runners import StreamTurnAccumulator
from modules.turn_control import TurnControl


def item(event, key, kind='agentMessage', **fields):
    return 'item/' + event, {'item': dict(id=key, type=kind, **fields)}


def delta(key, text, kind='agentMessage/delta'):
    return 'item/' + kind, {'itemId': key, 'delta': text}


class Snapshot(NamedTuple):
    content: str
    thinking: str
    first_body_ms: int | None


class _ReplayConnection:
    # 真实连接默认按对象身份哈希；替身也保持同一契约，供 borrowed 计数使用。
    proc = None
    reusable = True


def run_turn(acc, progress, workspace, binary='fixture', env=None):
    return codex_server.run_codex_server(
        binary=binary, env=env or {}, preexec=None, workspace=str(workspace),
        prompt='测试消息阶段', model='gpt-5.4', effort='low', permission='plan',
        resume=None, attachments=[], control=TurnControl(1, 'app-server', lambda _: None),
        acc=acc, progress=progress, register=lambda _: None,
    )


@pytest.fixture
def replay(monkeypatch, tmp_path):
    def run(*events, prefix=''):
        acc = StreamTurnAccumulator('codex')
        acc.thinking = prefix
        states, notifications = [], []

        def frames():
            for method, fields in events:
                yield dict(method=method, params=dict(threadId='t', turnId='u', **fields))
                states.append(Snapshot(acc.content, acc.thinking, acc._first_body_ms))
            yield dict(method='turn/completed', params=dict(threadId='t', turn=dict(id='u', status='completed')))

        conn = _ReplayConnection()
        conn.aclose = AsyncMock()
        conn.read = AsyncMock(side_effect=frames())
        conn.handshake = AsyncMock(side_effect=[{'thread': {'id': 't'}}, {'turn': {'id': 'u'}}])
        monkeypatch.setattr(codex_server, '_open_fresh', AsyncMock(return_value=conn))
        _, rc, error = asyncio.run(run_turn(acc, lambda: notifications.append(len(states)), tmp_path))
        assert rc == 0, error
        return acc, states, notifications

    return run


def test_streaming_commentary_around_tool(replay):
    acc, states, notifications = replay(
        item('started', 'a', phase='commentary', text=''),
        delta('a', '先'), delta('a', '检查'),
        item('completed', 'a', phase='commentary', text='先检查'),
        item('started', 'cmd', 'commandExecution', command='pwd'),
        item('completed', 'cmd', 'commandExecution', command='pwd'),
        item('started', 'b', phase='commentary', text=''),
        delta('b', '已检查'), item('completed', 'b', phase='commentary', text='已检查'),
        item('started', 'f', phase='final_answer', text=''),
        delta('f', '结论'), item('completed', 'f', phase='final_answer', text='结论'),
    )
    assert all(s.content == '' and s.first_body_ms is None for s in states[:10])
    assert [s.thinking for s in states[:4]] == ['', '先', '先检查', '先检查']
    assert states[7].thinking == acc.thinking == '先检查\n\n已检查'
    assert states[10].first_body_ms is not None
    assert acc.content == '结论'
    assert notifications == [1, 2, 4, 5, 7, 10]


def test_phase_arriving_at_completion_moves_body(replay):
    acc, states, notifications = replay(
        item('started', 'a', text=''), delta('a', '检查中'),
        item('completed', 'a', phase='commentary', text='检查完成'),
        item('completed', 'a', phase='commentary', text='检查完成'),
    )
    assert states[1].content == '检查中'
    assert states[2].content == '' and states[2].thinking == '检查完成'
    assert acc._archived_parts == ['检查完成']
    assert notifications == [1, 2]


def test_reasoning_and_commentary_keep_original_order(replay):
    acc, states, _ = replay(
        item('started', 'r', 'reasoning', summary=[]),
        delta('r', '估算', 'reasoning/summaryTextDelta'),
        item('completed', 'a', phase='commentary', text='正在核对'),
        item('completed', 'r', 'reasoning', summary=['估算完成']),
        delta('s', '复核', 'reasoning/textDelta'),
        item('completed', 's', 'reasoning', content=['复核']),
        prefix='已有思考',
    )
    assert states[2].thinking == '已有思考\n\n估算\n\n正在核对'
    assert acc.thinking == '已有思考\n\n估算完成\n\n正在核对\n\n复核'
    assert all(not s.content and s.first_body_ms is None for s in states)


@pytest.mark.parametrize('boundary', [
    item('started', 'tool', 'commandExecution', command='pwd'),
    item('completed', 'tool', 'webSearch', query='测试'),
    ('turn/plan/updated', {'plan': []}),
])
def test_legacy_body_archived_on_tool_or_plan(replay, boundary):
    acc, states, _ = replay(
        item('completed', 'a', text='准备'), boundary,
        delta('b', '结果'), item('completed', 'b', text='结果'),
    )
    assert states[1].content == '' and states[1].thinking == '准备'
    assert acc.content == '结果' and acc._archived_parts == ['准备']


def test_existing_tool_completion_keeps_new_legacy_body(replay):
    acc, _, notifications = replay(
        item('started', 'plan', 'commandExecution'), delta('a', '保留'),
        item('completed', 'plan', 'commandExecution'), item('completed', 'plan', 'commandExecution'),
    )
    assert acc.content == '保留' and acc.thinking == ''
    assert notifications == [0, 1, 2]


def test_repeated_plan_update_archives_intervening_message(replay):
    plan = ('turn/plan/updated', {'plan': []})
    acc, _, notifications = replay(plan, delta('a', '更新计划'), plan, plan)
    assert acc.content == '' and acc.thinking == '更新计划'
    assert notifications == [0, 1, 2]


@pytest.mark.parametrize('first_phase,last_phase', [
    ('commentary', 'final_answer'), (None, None), (None, 'final_answer'),
])
def test_consecutive_messages(replay, first_phase, last_phase):
    acc, states, _ = replay(
        item('completed', 'a', phase=first_phase, text='过程'),
        item('started', 'b', phase=last_phase, text=''), delta('b', '答复'),
        item('completed', 'b', phase=last_phase, text='答复'),
    )
    assert states[1].content == '' and states[1].thinking == '过程'
    assert acc.content == '答复' and acc.thinking == '过程'


def test_legacy_archive_keeps_order_with_new_reasoning(replay):
    acc, states, _ = replay(
        delta('a', '中间回复'), delta('r', '推理', 'reasoning/summaryTextDelta'),
        delta('b', '答复'), prefix='前缀',
    )
    assert states[1].content == '中间回复'
    assert acc.content == '答复' and acc.thinking == '前缀\n\n中间回复\n\n推理'
    assert acc._archived_parts == ['中间回复']


def test_partial_answer_survives_tool_and_final(replay):
    acc, states, _ = replay(
        item('started', 'p', phase='partial_answer', text=''), delta('p', '第一段'),
        item('completed', 'p', text='第一段'),
        item('started', 'tool', 'commandExecution'), item('completed', 'tool', 'commandExecution'),
        item('completed', 'a', text='过程'),
        item('started', 'f', phase='final_answer', text=''), delta('f', '第二段'),
    )
    assert states[3].content == states[6].content == '第一段'
    assert acc.content == '第一段\n\n第二段' and acc.thinking == '过程'
    assert acc._archived_parts == ['过程']


def test_review_result_archives_legacy_body(replay):
    acc, _, _ = replay(delta('a', '审查中'), item('completed', 'r', 'exitedReviewMode', review='审查结论'))
    assert acc.content == '审查结论' and acc.thinking == '审查中'


def test_late_partial_phase_restores_original_position(replay):
    acc, states, _ = replay(
        delta('a', '第一段'), item('started', 'tool', 'commandExecution'),
        item('completed', 'b', phase='final_answer', text='第二段'),
        item('completed', 'a', phase='partial_answer', text='第一段'),
    )
    assert states[1].content == '' and states[1].thinking == '第一段'
    assert acc.content == '第一段\n\n第二段' and acc.thinking == ''
    assert acc._archived_parts == []


@pytest.mark.parametrize('kind', ['reasoning', 'commentary'])
@pytest.mark.parametrize(('full_text', 'short_text'), [
    ('已经完整展示的思考内容', '短'),
    ('abcdefghij', 'Xbcdefghi'),
    ('abcdefghij', 'Xbcdefgh'),
])
def test_short_incompatible_completion_does_not_shrink_streamed_thought(replay, kind, full_text, short_text):
    if kind == 'reasoning':
        events = [
            item('started', 'r', 'reasoning', summary=[]),
            delta('r', full_text, 'reasoning/textDelta'),
            item('completed', 'r', 'reasoning', content=[short_text]),
        ]
    else:
        events = [
            item('started', 'c', phase='commentary', text=''),
            delta('c', full_text),
            item('completed', 'c', phase='commentary', text=short_text),
        ]
    acc, states, _ = replay(*events)
    assert states[1].thinking == full_text
    assert states[2].thinking == acc.thinking == full_text
    assert acc.trace_stream[0]['text'] == full_text


def test_shorter_prefix_completion_remains_compatible(replay):
    acc, states, _ = replay(
        item('started', 'r', 'reasoning', summary=[]),
        delta('r', 'abcdefghij', 'reasoning/textDelta'),
        item('completed', 'r', 'reasoning', content=['abc']),
    )
    assert states[2].thinking == acc.thinking == 'abc'
    assert acc.trace_stream[0]['text'] == 'abc'


def test_late_phase_keeps_stable_first_ts_ms(monkeypatch):
    acc = StreamTurnAccumulator('codex')
    clock = [0.0]
    monkeypatch.setattr(acc, '_trace_elapsed_ms', lambda: int(clock[0] * 1000))
    turn = codex_server._TurnText(acc)

    clock[0] = 0.2
    turn.update('legacy', None, '准备', append=True)
    clock[0] = 0.3
    acc.upsert_tool('tool', '读取', status='running')
    clock[0] = 0.5
    turn.update('legacy', 'commentary', '准备完成')

    entry = acc.trace_stream[0]
    entry_id = entry['id']
    assert entry['item_id'] == 'legacy'
    assert entry['ts_ms'] == entry['first_ts_ms'] == 200
    assert acc.trace_stream[1]['kind'] == 'tool'

    clock[0] = 0.7
    turn.update('legacy', 'reasoning', '准备完成')
    assert acc.trace_stream[0] is entry
    assert entry['id'] == entry_id
    assert entry['kind'] == 'thinking'
    assert entry['ts_ms'] == entry['first_ts_ms'] == 200


def test_real_codex_commentary_and_final_answer(tmp_path):
    binary = shutil.which('codex')
    if not binary:
        pytest.skip('未安装 Codex')

    async def scenario():
        requests = []

        async def serve(reader, writer):
            try:
                headers = (await reader.readuntil(b'\r\n\r\n')).decode().splitlines()
                if not headers[0].startswith('POST /v1/responses '):
                    writer.write(b'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n')
                    return
                length = next(int(h.split(':', 1)[1]) for h in headers if h.lower().startswith('content-length:'))
                await reader.readexactly(length)
                requests.append(headers[0])
                writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n')

                def emit(kind, **fields):
                    writer.write(('data: ' + json.dumps(dict(type=kind, **fields)) + '\n\n').encode())

                emit('response.created', response=dict(id='resp', status='in_progress'))
                output = []
                for index, (phase, text) in enumerate([('commentary', '正在检查'), ('final_answer', '检查结果')]):
                    msg = dict(id=f'm{index}', type='message', role='assistant', phase=phase, content=[])
                    emit('response.output_item.added', output_index=index, item=msg)
                    emit('response.output_text.delta', output_index=index, content_index=0, item_id=msg['id'], delta=text)
                    msg['content'] = [dict(type='output_text', text=text)]
                    emit('response.output_item.done', output_index=index, item=msg)
                    output.append(msg)
                emit('response.completed', response=dict(id='resp', status='completed', output=output))
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        async with await asyncio.start_server(serve, '127.0.0.1', 0) as server:
            port = server.sockets[0].getsockname()[1]
            home = tmp_path / 'home'
            home.mkdir()
            (home / 'config.toml').write_text(
                'model_provider = "fixture"\n[model_providers.fixture]\nname = "Fixture"\n'
                f'base_url = "http://127.0.0.1:{port}/v1"\nwire_api = "responses"\n'
            )
            env = dict(HOME=str(home), CODEX_HOME=str(home), PATH=os.environ['PATH'], TMPDIR=str(tmp_path),
                       NO_PROXY='127.0.0.1', HTTP_PROXY='http://127.0.0.1:1', HTTPS_PROXY='http://127.0.0.1:1')
            acc = StreamTurnAccumulator('codex')
            states = []

            def progress():
                states.append(Snapshot(acc.content, acc.thinking, acc._first_body_ms))

            async with asyncio.timeout(25):
                _, rc, error = await run_turn(acc, progress, tmp_path, binary, env)
            assert rc == 0, error
            assert len(requests) == 1
            assert Snapshot('', '正在检查', None) in states
            assert acc.thinking == '正在检查' and acc.content == '检查结果'

    asyncio.run(scenario())
