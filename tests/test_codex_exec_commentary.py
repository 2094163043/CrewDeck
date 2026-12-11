import json

import pytest

from modules import cli_runners as cli


def feed(acc, kind, iid=None, event='completed', **fields):
    item = dict(type=kind, **fields)
    if iid is not None:
        item['id'] = iid
    return acc.feed_line(json.dumps({'type': 'item.' + event, 'item': item}, ensure_ascii=False))


def test_implicit_wait_between_agent_messages():
    acc = cli.StreamTurnAccumulator('codex')
    progress = '现在收取六个进程的最终退出码。'
    final = '第 1 轮返工完成...'
    feed(acc, 'agent_message', 'm1', text=progress)
    changed = feed(acc, 'agent_message', 'm2', text=final)
    assert {'content', 'thinking'} <= changed
    assert (acc.content, acc.thinking, acc._archived_parts) == (final, progress, [progress])


def test_explicit_commentary_does_not_start_body_clock(monkeypatch):
    now = [1.0]
    monkeypatch.setattr(cli.time, 'perf_counter', lambda: now[0])
    acc = cli.StreamTurnAccumulator('codex', turn_start=0)
    for event, text in [('started', '正在'), ('updated', '正在核对'), ('completed', '正在核对。')]:
        feed(acc, 'agent_message', 'c', event, phase='commentary', text=text)
        assert (acc.thinking, acc.content) == (text, '')
        assert acc._first_body_ms is None
    now[0] = 3.0
    feed(acc, 'agent_message', 'f', phase='final_answer', text='完成。')
    assert (acc.thinking, acc.content, acc._first_body_ms) == ('正在核对。', '完成。', 3000)


def test_late_commentary_phase_moves_existing_body():
    acc = cli.StreamTurnAccumulator('codex')
    feed(acc, 'agent_message', 'm', 'started', text='核对中')
    assert acc.content == '核对中'
    changed = feed(acc, 'agent_message', 'm', 'updated', phase='commentary')
    assert {'content', 'thinking'} <= changed
    assert (acc.thinking, acc.content) == ('核对中', '')
    feed(acc, 'agent_message', 'm', text='核对完毕')
    assert (acc.thinking, acc.content) == ('核对完毕', '')


@pytest.mark.parametrize('iid', ['m', None])
def test_body_snapshots_replace_the_same_item(iid):
    acc = cli.StreamTurnAccumulator('codex')
    for event, text in [('started', '已'), ('updated', '已完'), ('completed', '已完成')]:
        feed(acc, 'agent_message', iid, event, text=text)
        assert (acc.content, acc.thinking, acc._archived_parts) == (text, '', [])
    if iid is None:
        feed(acc, 'agent_message', text='完成')
        assert (acc.content, acc.thinking) == ('完成', '')


@pytest.mark.parametrize('tool', ['command_execution', 'wait', 'todo_list', 'collab_tool_call'])
def test_only_first_tool_event_archives_progress(tool):
    acc = cli.StreamTurnAccumulator('codex')
    feed(acc, 'agent_message', 'm1', text='准备检查')
    feed(acc, tool, 't', 'started')
    assert (acc.content, acc.thinking, acc._archived_parts) == ('', '准备检查', ['准备检查'])
    if tool == 'todo_list':
        assert acc.tool_events == []
    feed(acc, 'agent_message', 'm2', text='检查结果')
    feed(acc, tool, 't', 'updated')
    feed(acc, tool, 't')
    assert (acc.content, acc.thinking) == ('检查结果', '准备检查')


def test_interleaved_thoughts_update_in_original_order():
    acc = cli.StreamTurnAccumulator('codex')
    feed(acc, 'reasoning', 'r1', 'started', summary=[{'text': '分析'}])
    feed(acc, 'agent_message', 'm', text='即将检查')
    feed(acc, 'reasoning', 'r2', 'started', text='分析')
    feed(acc, 'todo_list', 't')
    feed(acc, 'agent_message', 'c', 'started', phase='commentary', text='分析')
    feed(acc, 'reasoning', 'r1', text='先查输入')
    feed(acc, 'reasoning', 'r2', text='再查输出')
    feed(acc, 'agent_message', 'c', phase='commentary', text='已查完')
    assert acc.thinking.split('\n\n') == ['先查输入', '即将检查', '再查输出', '已查完']
    assert acc.content == ''


def test_anonymous_progress_keeps_its_place_after_archiving():
    acc = cli.StreamTurnAccumulator('codex')
    feed(acc, 'agent_message', text='开始检查')
    feed(acc, 'reasoning', 'r', text='核对数值')
    feed(acc, 'wait', 'w')
    feed(acc, 'agent_message', text='完成')
    assert (acc.thinking, acc.content) == ('开始检查\n\n核对数值', '完成')


@pytest.mark.parametrize('kind', ['user_message', 'context_compaction', 'contextCompaction', 'compaction'])
def test_user_and_compaction_items_keep_body(kind):
    acc = cli.StreamTurnAccumulator('codex')
    feed(acc, 'agent_message', 'm', text='已有正文')
    feed(acc, kind, 'x')
    assert (acc.content, acc.thinking) == ('已有正文', '')


@pytest.mark.parametrize('use_tool', [False, True])
def test_partial_answer_survives_following_items(use_tool):
    acc = cli.StreamTurnAccumulator('codex')
    feed(acc, 'agent_message', 'p', 'started', phase='partial_answer', text='第一')
    feed(acc, 'agent_message', 'p', text='第一项结论')
    feed(acc, 'agent_message', 'm', text='准备核对第二项')
    if use_tool:
        feed(acc, 'command_execution', 't')
        assert (acc.content, acc.thinking) == ('第一项结论', '准备核对第二项')
    feed(acc, 'agent_message', 'f', phase='final_answer', text='第二项结论')
    assert (acc.content, acc.thinking) == ('第一项结论\n\n第二项结论', '准备核对第二项')


def test_public_archive_preserves_thoughts_and_archives_even_partial_answers():
    acc = cli.StreamTurnAccumulator('codex')
    feed(acc, 'reasoning', 'r', 'started', text='推理')
    feed(acc, 'agent_message', 'p', phase='partial_answer', text='阶段结论')
    acc.archive_content()
    feed(acc, 'reasoning', 'r', text='完整推理')
    assert (acc.content, acc.thinking, acc._archived_parts) == ('', '完整推理\n\n阶段结论', ['阶段结论'])
