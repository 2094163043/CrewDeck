import json
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from modules import compaction_reader as reader, engine_accounts as ea
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


DATE = '2026-12-03T18:43:55Z'
STAMP = datetime(2026, 12, 3, 18, 43, 55, tzinfo=timezone.utc).timestamp()


def log(path, *rows, append=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a' if append else 'w') as stream:
        for row in rows:
            stream.write((json.dumps(row) if isinstance(row, dict) else row) + '\n')


def thread(engine, sid='sid-123'):
    return {'preferred_engine': engine.split(':')[0], 'engine_sessions': {engine: {'session_id': sid}}}


def agy_log(home, sid='sid-123'):
    return home / '.gemini/antigravity-cli/brain' / sid / '.system_generated/logs/transcript.jsonl'


def agy_boundary(index, **fields):
    return dict(type='CHECKPOINT', status='DONE', step_index=index, created_at=DATE,
                input_tokens=18000, cache_read_tokens=360791, output_tokens=5283) | fields


def test_agy_reads_account_checkpoint_and_refreshes_only_when_signature_changes(tmp_path, monkeypatch):
    monkeypatch.setattr(ea, 'ROOT', tmp_path / 'accounts')
    account = 'a' * 32
    key = 'agy:' + account
    path = agy_log(ea.home('agy', account, tmp_path))
    log(path, *[dict(type='USER_INPUT', content='普通问题') for _ in range(8)],
        dict(type='USER_INPUT', content='元数据\n<USER_REQUEST>\n/compact\n</USER_REQUEST>\n<ADDITIONAL_METADATA>其他</ADDITIONAL_METADATA>'),
        dict(type='USER_INPUT', content='<USER_REQUEST>\n/compact'), dict(type='PLANNER_RESPONSE'),
        agy_boundary(252, status='RUNNING'), agy_boundary(253), '{未完成')
    open_log = reader._open_log
    calls = []

    def track(filename):
        calls.append(filename)
        return open_log(filename)

    monkeypatch.setattr(reader, '_open_log', track)
    info = reader.read_native(thread(key), home=tmp_path)
    assert info == dict(source='native_transcript', mode='native', engine='agy', session_id='sid-123', compact_count=1,
                        total_turns=8, compacted_turns=8, turns_after=0, last_compacted_at=STAMP,
                        created_at=STAMP, step_index=253, pre_tokens=378791, post_tokens=5283,
                        refreshed_after_compact=False, checkpoints=[dict(compacted_turns=8, created_at=STAMP,
                                                                       step_index=253, pre_tokens=378791, post_tokens=5283)])
    assert reader.read_native(thread(key), home=tmp_path) == info
    assert calls == [path]
    log(path, dict(type='USER_INPUT', content='提到了 /compact 的问题'), dict(type='PLANNER_RESPONSE'), append=True)
    refreshed = reader.read_native(thread(key), home=tmp_path)
    assert refreshed['turns_after'] == 1 and refreshed['refreshed_after_compact'] is True
    log(path, agy_boundary(265, created_at='2026-12-04T02:45:00+08:00'), append=True)
    info = reader.read_native(thread(key), home=tmp_path)
    assert info['compact_count'] == 2 and info['compacted_turns'] == 9 and info['turns_after'] == 0
    assert [item['step_index'] for item in info['checkpoints']] == [253, 265]
    assert info['last_compacted_at'] == STAMP + 65 and not info['refreshed_after_compact']
    assert calls == [path, path, path]


@pytest.mark.parametrize('sid', ('../other', '/tmp/session', 'sid/../other', 'sid\\other', '..', 'abc.jsonl', 'a%2fb'))
def test_unsafe_session_id_is_never_resolved(tmp_path, monkeypatch, sid):
    def forbidden(*args):
        pytest.fail('无效会话编号不得进入路径定位')

    monkeypatch.setattr(reader, '_transcript', forbidden)
    assert reader.read_native(thread('agy', sid), home=tmp_path) is None


def test_transcript_cannot_follow_symlink(tmp_path):
    target = tmp_path / 'outside.jsonl'
    log(target, agy_boundary(1))
    path = agy_log(tmp_path)
    path.parent.mkdir(parents=True)
    path.symlink_to(target)
    assert reader.read_native(thread('agy'), home=tmp_path) is None
    elsewhere = tmp_path / 'outside'
    log(elsewhere / path.name, agy_boundary(1))
    path.unlink()
    path.parent.rmdir()
    path.parent.symlink_to(elsewhere, target_is_directory=True)
    assert reader.read_native(thread('agy'), home=tmp_path) is None


def test_codex_uses_real_rollout_events_not_duplicate_user_message_items(tmp_path):
    path = tmp_path / '.codex/sessions/2026/12/03/rollout-2026-12-03T00-00-00-sid-123.jsonl'
    user = dict(type='event_msg', payload={'type': 'user_message'})
    dupe = dict(type='response_item', payload={'type': 'message', 'role': 'user'})
    reply = dict(type='event_msg', payload={'type': 'agent_message'})
    log(path, dupe, user, reply, dupe, user, dict(type='compacted', timestamp=DATE),
        dict(type='event_msg', timestamp=DATE, payload={'type': 'context_compacted'}),
        dupe, user, reply, dict(type='thread.compacted', timestamp='2026-12-03T18:44:55Z'), dupe, user)
    info = reader.read_native(thread('codex'), home=tmp_path)
    assert (info['compact_count'], info['total_turns'], info['compacted_turns'], info['turns_after']) == (2, 4, 3, 1)
    assert info['last_compacted_at'] == STAMP + 60
    assert info['refreshed_after_compact'] is False
    log(path, reply, append=True)
    assert reader.read_native(thread('codex'), home=tmp_path)['refreshed_after_compact'] is True
    log(path, dupe, dict(type='compacted', timestamp=DATE), dupe)
    assert reader.read_native(thread('codex'), home=tmp_path)['compacted_turns'] == 1


def test_claude_excludes_tool_results_and_compaction_summary(tmp_path):
    path = tmp_path / '.claude/projects/-work/sid-123.jsonl'
    user = dict(type='user', message={'content': [{'type': 'text', 'text': '真人输入'}]})
    tool = dict(type='user', message={'content': [{'type': 'tool_result'}]})
    log(path, user, tool, user, dict(type='system', subtype='compact_boundary', timestamp=DATE,
                                   compactMetadata={'preTokens': 96000, 'trigger': 'auto'}),
        dict(user, isCompactSummary=True), user, dict(type='assistant', message={'model': '<synthetic>'}))
    info = reader.read_native(thread('claude'), home=tmp_path)
    assert (info['compact_count'], info['compacted_turns'], info['turns_after'], info['pre_tokens']) == (1, 2, 1, 96000)
    assert info['last_compacted_at'] == STAMP and info['trigger'] == 'auto' and not info['refreshed_after_compact']
    log(path, dict(type='assistant', message={'model': 'claude'}), append=True)
    assert reader.read_native(thread('claude'), home=tmp_path)['refreshed_after_compact'] is True
    log(path, dict(type='system', subtype='compaction', compact_metadata={'pre_tokens': 111, 'trigger': 'manual'}), append=True)
    info = reader.read_native(thread('claude'), home=tmp_path)
    assert (info['compact_count'], info['compacted_turns'], info['pre_tokens'], info['trigger']) == (2, 3, 111, 'manual')


def test_db_fallback_uses_actual_assistant_cutoff(tmp_path):
    with_db = HubDatabase(tmp_path / 'history.db')
    try:
        row = with_db.create_thread('压缩')
        tid = row['id']
        with_db.add_message(tid, 'user', '问题一')
        first = with_db.add_message(tid, 'assistant', '第一轮回复')['id']
        with_db.add_message(tid, 'user', '问题二')
        second = with_db.add_message(tid, 'assistant', '第二轮回复')['id']
        with_db.add_message(tid, 'assistant', '', status='streaming')
        with_db.add_compact_event(tid, after_msg_id=first, mode='native', engine='agy')
        with_db.add_compact_event(tid, after_msg_id=second, mode='native', engine='agy', status='error')
        info = reader.read_status(with_db, row)
        assert (info['source'], info['compacted_turns'], info['turns_after'], info['refreshed_after_compact']) == ('compact_events', 1, 1, True)
        with_db.save_compact_checkpoint(tid, second, '摘录内容')
        web = reader.read_status(with_db, row)
        assert (web['source'], web['mode'], web['after_msg_id'], web['compact_count']) == ('web_checkpoint', 'web_fallback', second, 2)
        assert (web['compacted_turns'], web['turns_after'], web['refreshed_after_compact']) == (2, 0, False)
    finally:
        with_db.close()


def test_native_auto_compaction_invalidates_http_and_websocket_versions(tmp_path, monkeypatch):
    monkeypatch.setattr(reader, 'HOME_DIR', tmp_path)
    db = HubDatabase(tmp_path / 'history.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    tid = db.create_thread('压缩游标')['id']
    db.update_thread(tid, engine_sessions=thread('agy')['engine_sessions'])
    path = agy_log(tmp_path)
    log(path, dict(type='USER_INPUT', content='第一轮'))
    try:
        with TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000)) as client:
            url = f'/api/threads/{tid}?page=1&slim=1&peek=1'
            first = client.get(url).json()
            assert first['compaction_status'] is None
            assert client.get(url + '&known_version=' + first['version']).json()['unchanged']
            rev = db.thread_revision(tid)
            log(path, agy_boundary(253), append=True)
            second = client.get(url + '&known_version=' + first['version']).json()
            assert second['version'] != first['version'] and db.thread_revision(tid) == rev
            assert second['compaction_status']['compacted_turns'] == 1
            log(path, dict(type='PLANNER_RESPONSE'), append=True)
            with client.websocket_connect(f'/ws/threads/{tid}?page=1&slim=1&known_version={second["version"]}') as socket:
                snap = socket.receive_json()
                assert snap['type'] == 'snapshot' and snap['version'] != second['version']
                assert snap['compaction_status']['refreshed_after_compact'] is True
            async def compact(*args):
                log(path, agy_boundary(254), append=True)
                return 'sid-123', '原生压缩成功'
            monkeypatch.setattr(runner, 'native_compact', compact)
            with client.websocket_connect(f'/ws/threads/{tid}') as socket:
                socket.receive_json()
                result = client.post(f'/api/threads/{tid}/compact', json={'engine': 'agy'}).json()
                assert result['compaction_status']['compact_count'] == 2
                assert not result['compaction_status']['refreshed_after_compact']
                assert socket.receive_json()['type'] == 'compact_started'
                finished = socket.receive_json()
                assert finished['type'] == 'compact_done'
                assert finished['compaction_status'] == result['compaction_status']
    finally:
        db.close()


@pytest.mark.parametrize('resumed,with_step', [(True, False), (True, True), (False, True)])
def test_agy_resumed_summary_never_poisons_turn(resumed, with_step):
    acc = StreamTurnAccumulator('agy', resumed=resumed)
    if with_step:
        acc._agy_usage(dict(input_tokens=12, output_tokens=4, cache_read_tokens=8, thinking_tokens=2), 1)
    acc._agy_usage(dict(input_tokens=200000, output_tokens=20000, cache_read_tokens=95000, thinking_tokens=12000), None, summary=True)
    assert (acc.input_tokens, acc.output_tokens, acc.cached_tokens, acc.reasoning_tokens) == ((12, 4, 8, 2) if with_step else (0, 0, 0, 0))
    assert len(acc.api_steps) == int(with_step) and acc._agy_cache_reported is with_step
    if with_step and resumed:
        acc._agy_usage(dict(input_tokens=900, output_tokens=4, cache_read_tokens=850, thinking_tokens=2), None, summary=True)
        assert acc.input_tokens == 12 and acc.cached_tokens == 8


def test_byte_prefilter_consistency_under_heavy_tool_noise(tmp_path, monkeypatch):
    """大量工具噪声行、空白前缀、损坏 JSON 与非 UTF-8 字节存在时，预筛结果与全量解析一致且大幅减少 json.loads。"""
    reader._read_log.cache_clear()
    reader._read_agy_usage.cache_clear()
    noise_blob = 'X' * 2048

    # 1. AGY 日志：覆盖 _read_log 与 _read_agy_usage（含 200 条工具大行 + 损坏行 + 非 UTF-8 行）
    agy_path = agy_log(tmp_path, 'sid-noise')
    agy_lines = [
        json.dumps(dict(type='TOOL_CALL', name='read_file', output=noise_blob)).encode() + b'\n'
        for _ in range(100)
    ] + [
        b'  ' + json.dumps(dict(type='USER_INPUT', created_at=DATE, content='首轮问题')).encode() + b'\n',
        json.dumps(dict(type='PLANNER_RESPONSE', created_at=DATE, model='gemini-pro',
                        input_tokens=100, cache_read_tokens=50, output_tokens=20)).encode() + b'\n',
        b'\xff\xfe invalid utf8 noise\n',
        b'\xff\xfe USER_INPUT invalid utf8 with keyword\n',
        b'{broken json without keyword\n',
        b'{broken CHECKPOINT json\n',
        json.dumps(agy_boundary(10)).encode() + b'\n',
    ] + [
        json.dumps(dict(type='TOOL_OUTPUT', payload=noise_blob)).encode() + b'\n'
        for _ in range(100)
    ] + [
        json.dumps(dict(type='USER_INPUT', created_at='2026-12-03T18:45:00Z', content='第二轮')).encode() + b'\n',
        json.dumps(dict(type='PLANNER_RESPONSE', created_at='2026-12-03T18:45:05Z', model='gemini-pro',
                        input_tokens=200, cache_read_tokens=80, output_tokens=40)).encode() + b'\n',
        b'{"type": "PLANNER_RESPONSE", "truncated": ',
    ]
    agy_path.parent.mkdir(parents=True, exist_ok=True)
    agy_path.write_bytes(b''.join(agy_lines))

    # 2. Claude 日志：大量 progress/file-history-snapshot 等噪声行
    claude_path = tmp_path / '.claude/projects/-noise/sid-noise.jsonl'
    claude_lines = [
        json.dumps(dict(type='progress', data={'blob': noise_blob})).encode() + b'\n'
        for _ in range(150)
    ] + [
        b'   ' + json.dumps(dict(type='user', message={'content': '第一问'})).encode() + b'\n',
        b'\xff\xfe bad bytes\n',
        json.dumps(dict(type='system', subtype='compact_boundary', timestamp=DATE,
                        compactMetadata={'preTokens': 50000, 'trigger': 'auto'})).encode() + b'\n',
        json.dumps(dict(type='assistant', message={'model': 'claude-opus'})).encode() + b'\n',
        json.dumps(dict(type='file-history-snapshot', payload=noise_blob)).encode() + b'\n',
    ]
    claude_path.parent.mkdir(parents=True, exist_ok=True)
    claude_path.write_bytes(b''.join(claude_lines))

    # 3. Codex 日志：大量 function_call_output / reasoning 噪声行 + 压缩去重与回复
    codex_path = tmp_path / '.codex/sessions/2026/12/03/rollout-2026-12-03T00-00-00-sid-noise.jsonl'
    codex_lines = [
        json.dumps(dict(type='response_item', payload={'type': 'function_call_output', 'output': noise_blob})).encode() + b'\n'
        for _ in range(150)
    ] + [
        json.dumps(dict(type='event_msg', payload={'type': 'user_message'})).encode() + b'\n',
        b'\xff\xfe bad codex bytes\n',
        json.dumps(dict(type='compacted', timestamp=DATE)).encode() + b'\n',
        json.dumps(dict(type='event_msg', timestamp=DATE, payload={'type': 'context_compacted'})).encode() + b'\n',
        json.dumps(dict(type='item.completed', item={'type': 'agent_message'})).encode() + b'\n',
    ]
    codex_path.parent.mkdir(parents=True, exist_ok=True)
    codex_path.write_bytes(b''.join(codex_lines))

    # 先按无预筛基线计算参考结果
    expected = {}
    for engine, path in (('agy', agy_path), ('claude', claude_path), ('codex', codex_path)):
        with reader._open_log(path) as stream:
            expected[engine] = reader._native_status(engine, reader._rows(stream, path.stat().st_size, None))

    # 统计预筛后的 json.loads 调用次数并对比结果
    orig_loads = reader.json.loads
    load_counts = {'agy': 0, 'agy_usage': 0, 'claude': 0, 'codex': 0}
    current = ['']

    def counting_loads(raw, *args, **kwargs):
        load_counts[current[0]] += 1
        return orig_loads(raw, *args, **kwargs)

    monkeypatch.setattr(reader.json, 'loads', counting_loads)
    for engine in ('agy', 'claude', 'codex'):
        current[0] = engine
        got = reader.read_native(thread(engine, 'sid-noise'), home=tmp_path)
        ref = dict(expected[engine], session_id='sid-noise') if engine == 'agy' else expected[engine]
        assert got == ref

    current[0] = 'agy_usage'
    checkpoint, turns = reader.read_agy_usage('sid-noise', tmp_path)
    assert checkpoint == STAMP
    assert len(turns) == 2
    assert turns[0][1] == [(STAMP, 'gemini-pro', (150, 50, 20)), (STAMP, None, None)]
    assert turns[1][1] == [(STAMP + 70, 'gemini-pro', (280, 80, 40))]

    # 200/150 条工具噪声行必须被字节预筛跳过，json.loads 调用次数仅对应命中关键字的行
    assert load_counts['agy'] <= 10
    assert load_counts['agy_usage'] <= 10
    assert load_counts['claude'] <= 5
    assert load_counts['codex'] <= 5
