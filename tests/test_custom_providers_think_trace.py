"""验证自定义引擎 inline 思考实时进入轨迹且与显式推理混合不丢失。"""
import asyncio
import json

import httpx
import pytest

from modules import custom_providers as cp
from modules.cli_runners import StreamTurnAccumulator


def _content(text):
    return {'choices': [{'delta': {'content': text}}]}


def _reasoning(text):
    return {'choices': [{'delta': {'reasoning_content': text}}]}


def _run_stream(monkeypatch, tmp_path, events):
    payload = ''.join('data: ' + json.dumps(event, ensure_ascii=False) + '\n\n' for event in events)
    payload += 'data: [DONE]\n\n'
    client = httpx.AsyncClient(transport=httpx.MockTransport(
        lambda _: httpx.Response(200, headers={'content-type': 'text/event-stream'}, text=payload)))
    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **_: client)
    acc = StreamTurnAccumulator('custom_test')
    snapshots = []

    def progress():
        snapshots.append((acc.thinking, acc.content, [dict(entry) for entry in acc.trace_stream]))

    result = asyncio.run(cp.run_openai_chat_agent_turn(
        dict(protocol='openai', base_url='https://example.test/v1', api_key=''),
        'model', '', '测试', str(tmp_path), 'plan', None, acc, progress, lambda: False,
        default_subagent='claude',
    ))
    assert result == (0, '')
    return acc, snapshots


def test_inline_think_updates_one_stable_trace_entry(monkeypatch, tmp_path):
    acc, snapshots = _run_stream(monkeypatch, tmp_path, [
        _content('<thi'), _content('nk>先分析'), _content('中</thi'), _content('nk>答案'),
    ])

    trace_states = [snapshot for snapshot in snapshots if snapshot[2]]
    assert trace_states[0][0] == trace_states[0][2][0]['text'] == '先分析'
    assert trace_states[1][0] == trace_states[1][2][0]['text'] == '先分析中'
    assert len(acc.trace_stream) == 1
    assert acc.trace_stream[0]['kind'] == 'thinking'
    assert acc.trace_stream[0]['text'] == '先分析中'
    assert {snapshot[2][0]['id'] for snapshot in trace_states} == {acc.trace_stream[0]['id']}
    assert acc.thinking == '先分析中' and acc.content == '答案'


@pytest.mark.parametrize('reasoning_first', [False, True])
def test_inline_and_explicit_reasoning_keep_both_thoughts(monkeypatch, tmp_path, reasoning_first):
    inline_events = [_content('<think>再分析'), _content('中。</think>答案')]
    explicit_events = [_reasoning('再核对')]
    events = [*explicit_events, *inline_events] if reasoning_first else [*inline_events, *explicit_events]
    acc, snapshots = _run_stream(monkeypatch, tmp_path, events)

    thinking_entries = [entry for entry in acc.trace_stream if entry.get('kind') == 'thinking']
    assert [entry['text'] for entry in thinking_entries] == (
        ['再核对', '再分析中。'] if reasoning_first else ['再分析中。', '再核对'])
    assert len({entry['id'] for entry in thinking_entries}) == 2
    assert acc.content == '答案'
    inline_snapshot = next(snapshot for snapshot in snapshots
                           if any(entry['text'] == '再分析' for entry in snapshot[2]))
    if reasoning_first:
        assert acc.thinking == '再核对\n再分析中。'
    else:
        assert acc.thinking == '再分析中。\n\n再核对'
    inline_entry = next(entry for entry in thinking_entries if entry['text'] == '再分析中。')
    assert inline_snapshot[2][-1]['id'] == inline_entry['id']
    assert inline_entry['text'] in acc.thinking
