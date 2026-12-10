import asyncio
import json
import time
from pathlib import Path

from modules import cli_powertools as diag, compaction_reader as reader
from modules.cli_runners import StreamTurnAccumulator, _agy_base_model
from test_cli_powertools_and_live_ctx import api


MODEL = 'gemini-4-neon-xhigh'
SIZE = 1048576


def metrics(acc):
    return acc.build_telemetry(model=MODEL, user_prompt='', final_prompt='', duration_ms=1000)


def test_size_model_zero_and_native_checkpoint(tmp_path, monkeypatch):
    acc = StreamTurnAccumulator('agy', model=MODEL)
    acc.session_id = 'session-a'
    acc.begin_agy_acp(MODEL, tmp_path)
    assert acc.record_agy_context(None, SIZE)
    assert metrics(acc)['agy_context_size'] == SIZE and metrics(acc)['context_snapshot'] is None
    assert acc.record_agy_context(400, SIZE)
    observed = metrics(acc)['agy_context_updated_at']
    assert not acc.record_agy_context(False, SIZE)
    assert metrics(acc)['context_snapshot']['used'] == 400
    assert acc.record_agy_context(-1, 1000)
    assert acc.context_window == 1000 and metrics(acc)['context_snapshot'] is None
    assert metrics(acc)['agy_context_updated_at'] > observed
    assert not acc.record_agy_context(200, 0) and acc.context_window == 1000
    assert acc.record_agy_context(1100, 1000)
    assert metrics(acc)['context_snapshot']['used'] == 1100
    path = reader._transcript(tmp_path, 'agy', acc.session_id)
    path.parent.mkdir(parents=True)
    path.write_text('{}\n')
    asyncio.run(acc.refresh_agy_checkpoint(force=True))
    at = time.time() + 1
    with path.open('a') as stream:
        stream.write(json.dumps(dict(type='CHECKPOINT', status='DONE', created_at=at)) + '\n')
    observed = metrics(acc)['agy_context_updated_at']
    assert asyncio.run(acc.refresh_agy_checkpoint(force=True))
    assert metrics(acc)['context_snapshot'] is None and metrics(acc)['agy_context_updated_at'] > observed
    monkeypatch.setattr('modules.cli_runners.time.time', lambda: at + 2)
    assert acc.record_agy_context(0, 1000)
    assert not asyncio.run(acc.refresh_agy_checkpoint(force=True))
    assert metrics(acc)['context_snapshot']['used'] == 0
    assert acc.record_agy_context(100, 1000) and acc.record_agy_context(70, 1000)
    assert metrics(acc)['context_snapshot']['used'] == 70
    acc.set_agy_acp_model('other')
    assert metrics(acc)['context_snapshot'] is None and acc.context_window == 0


def test_agy_base_model_only_strips_thought_suffix():
    assert _agy_base_model(MODEL) == 'gemini-4-neon'
    assert _agy_base_model('gemini-4-neon-orchestrator-high') == 'gemini-4-neon-orchestrator-high'


def test_base_model_config_update_preserves_thought_model_context(tmp_path):
    for thought_level in ('xhigh', ''):
        acc = StreamTurnAccumulator('agy', model=MODEL)
        acc.begin_agy_acp(MODEL, tmp_path)
        assert acc.record_agy_context(184939, SIZE)
        snapshot = metrics(acc)['context_snapshot']
        updated_at = metrics(acc)['agy_context_updated_at']

        assert not acc.set_agy_acp_model('gemini-4-neon', thought_level=thought_level)
        assert acc._agy_acp_model == MODEL and acc.detected_model == MODEL
        assert acc.context_window == SIZE
        assert metrics(acc)['context_snapshot'] == snapshot
        assert metrics(acc)['agy_context_updated_at'] == updated_at

        assert acc.record_agy_context(184940, SIZE)
        assert metrics(acc)['context_snapshot']['model'] == MODEL


def test_real_model_switch_clears_thought_model_context(tmp_path):
    for model, thought_level, expected in (
        ('gemini-4-carbon', 'high', 'gemini-4-carbon-high'),
        ('other', '', 'other'),
    ):
        acc = StreamTurnAccumulator('agy', model=MODEL)
        acc.begin_agy_acp(MODEL, tmp_path)
        assert acc.record_agy_context(184939, SIZE)

        assert acc.set_agy_acp_model(model, thought_level=thought_level)
        assert acc._agy_acp_model == expected and acc.detected_model == expected
        assert acc.context_window == 0 and metrics(acc)['context_snapshot'] is None
        assert acc.record_agy_context(10, SIZE)
        assert metrics(acc)['context_snapshot']['model'] == expected


def test_explicit_thought_level_switch_keeps_context_window(tmp_path):
    acc = StreamTurnAccumulator('agy', model=MODEL)
    acc.begin_agy_acp(MODEL, tmp_path)
    assert acc.record_agy_context(184939, SIZE)

    assert acc.set_agy_acp_model('gemini-4-neon-high')
    assert acc._agy_acp_model == 'gemini-4-neon-high'
    assert acc.detected_model == 'gemini-4-neon-high'
    assert acc.context_window == SIZE and metrics(acc)['context_snapshot'] is not None


def old_turn(db, tid, offset=0, *, stream_json=False):
    mid = db.add_message(tid, 'assistant', '隔离样本', engine='agy', model=MODEL, status='done')['id']
    usage = dict(input_tokens=2_100_000, cached_tokens=1_600_000, output_tokens=220)
    step = dict(usage, exact_usage=True, cache_reported=True, duration_ms=999)
    db.update_message(mid, **usage, context_window=SIZE, duration_ms=1000,
                      stage_metrics=dict(usage, exact_usage=True, api_steps=[step]),
                      tool_events=[dict(id='agy-step-3' if stream_json else 'acp-tool', status='done')])
    if offset:
        with db._connect() as conn:
            conn.execute('update messages set created_at=created_at+? where id=?', (offset, mid))
    return mid


def test_history_full_slim_and_reconnect(api, tmp_path, monkeypatch):
    client, db, _, runner = api
    tid = db.create_thread(title='隔离回放', preferred_engine='agy', preferred_model=MODEL)['id']
    legacy = old_turn(db, tid)
    step = old_turn(db, tid, 20, stream_json=True)
    db.update_thread(tid, engine_sessions={'agy': dict(session_id='session-a', synced_msg_id=step)})
    monkeypatch.setattr(diag, 'HOME_DIR', tmp_path)
    monkeypatch.setattr(reader, 'HOME_DIR', tmp_path)
    rows = db.list_messages(tid)
    start = rows[0]['created_at']
    path = reader._transcript(tmp_path, 'agy', 'session-a')
    path.parent.mkdir(parents=True)
    path.write_text('\n'.join(json.dumps(row) for row in [
        dict(type='USER_INPUT', created_at=start),
        dict(type='PLANNER_RESPONSE', model=MODEL, created_at=start, input_tokens=200000,
             cache_read_tokens=500000, output_tokens=70),
        dict(type='PLANNER_RESPONSE', model=MODEL, created_at=start+0.8, input_tokens=300000,
             cache_read_tokens=1100000, output_tokens=150),
    ])+'\n')
    base = f'/api/threads/{tid}'
    full = client.get(base + '?peek=1').json()
    slim_url = base + '?page=1&slim=1&peek=1'
    response = client.get(slim_url)
    assert response.status_code == 200
    slim = response.json()
    for payload in (full, slim):
        first, second = payload['messages']
        assert first['id'] == legacy and second['id'] == step
        window = first['stage_metrics']['context_snapshot']
        assert window['used'] == 1400150 and window['prev_input_tokens'] == 700000
        assert first['stage_metrics']['input_tokens'] == 2100000
        assert second['stage_metrics'].get('agy_usage_scope') != 'prompt'
        assert 'context_snapshot' not in second['stage_metrics']
    known = slim['version']
    assert client.get(slim_url + '&known_version=' + known).json().get('unchanged')
    with client.websocket_connect(f'/ws/threads/{tid}?page=1&slim=1&known_version={known}') as ws:
        assert ws.receive_json()['unchanged']
    active = db.add_message(tid, 'assistant', '', engine='agy', model=MODEL, status='streaming')['id']
    live = StreamTurnAccumulator('agy', model=MODEL)
    live.session_id = 'session-a'
    live.begin_agy_acp(MODEL, tmp_path)
    live.record_agy_context(90, SIZE)
    runner.agy_live_metrics[tid] = active, metrics(live)
    http = client.get(slim_url)
    assert http.json()['messages'][-1]['stage_metrics']['context_snapshot']['used'] == 90
    first_stamp = http.json()['messages'][-1]['stage_metrics']['agy_context_updated_at']
    live.record_agy_context(0, SIZE)
    runner.agy_live_metrics[tid] = active, metrics(live)
    stamp = http.headers['X-TailAI-Live-Stamp']
    with client.websocket_connect(f'/ws/threads/{tid}?page=1&slim=1&live_stamp={stamp}') as ws:
        telem = ws.receive_json()['messages'][-1]['stage_metrics']
        assert telem['context_snapshot']['used'] == 0 and telem['agy_context_updated_at'] > first_stamp
    db.update_message(active, status='done', stage_metrics=metrics(live), context_window=SIZE)
    runner.agy_live_metrics.pop(tid)
    refreshed = client.get(slim_url).json()['messages'][-1]
    assert refreshed['stage_metrics']['context_snapshot']['used'] == 0
    assert _clear_snapshot_at_checkpoint(client, path, slim_url, refreshed['stage_metrics']['agy_context_updated_at'])


def write_agy_steps(path, rows, start):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a') as stream:
        stream.write(json.dumps(dict(type='USER_INPUT', created_at=start)) + '\n')
        for offset, raw, cached, output in rows:
            stream.write(json.dumps(dict(type='PLANNER_RESPONSE', model=MODEL, created_at=start + offset,
                                         input_tokens=raw, cache_read_tokens=cached, output_tokens=output)) + '\n')


def test_stream_native_step_enrichment_and_exact_accounting(tmp_path):
    acc = StreamTurnAccumulator('agy', model=MODEL)
    acc.session_id = 'session-a'
    acc.begin_agy_acp(MODEL, tmp_path)
    assert acc.record_agy_context(400050, SIZE)
    assert metrics(acc)['context_snapshot']['source'] == 'agy_acp'
    start = time.time() - 10
    path = reader._transcript(tmp_path, 'agy', acc.session_id)
    write_agy_steps(path, [(1, 200000, 50000, 20), (2, 300000, 100000, 50)], start)
    observed = metrics(acc)['agy_context_updated_at']
    assert asyncio.run(acc.refresh_agy_checkpoint(force=True))
    snapshot = metrics(acc)['context_snapshot']
    assert snapshot['source'] == 'agy_native_step' and snapshot['used'] == 400050
    assert snapshot['input_tokens'] == 400000 and snapshot['cached_tokens'] == 100000
    assert snapshot['output_tokens'] == 50 and snapshot['prev_input_tokens'] == 250000
    assert snapshot['cache_reported'] is True and metrics(acc)['agy_context_updated_at'] > observed
    assert not asyncio.run(acc.refresh_agy_checkpoint(force=True))
    # 对账不一致或无有效占用时不得挂接旧步骤。
    assert acc.record_agy_context(449, SIZE)
    assert metrics(acc)['context_snapshot']['source'] == 'agy_acp'
    assert not asyncio.run(acc.refresh_agy_checkpoint(force=True))
    assert acc.record_agy_context(0, SIZE)
    assert not asyncio.run(acc.refresh_agy_checkpoint(force=True))
    assert metrics(acc)['context_snapshot']['used'] == 0
    assert 'cached_tokens' not in metrics(acc)['context_snapshot']
    # 下一份相同占用的 ACP 上报可在记录阶段直接补齐。
    assert acc.record_agy_context(400050, SIZE)
    assert metrics(acc)['context_snapshot']['source'] == 'agy_native_step'


def test_history_agy_acp_snapshot_fallback_and_zero_contract(api, tmp_path, monkeypatch):
    client, db, _, _ = api
    tid = db.create_thread(preferred_engine='agy', preferred_model=MODEL)['id']
    mid = db.add_message(tid, 'assistant', '历史回填', engine='agy', model=MODEL, status='done')['id']
    start = time.time() - 20
    with db._connect() as conn:
        conn.execute('update messages set created_at=?, duration_ms=10000 where id=?', (start, mid))
    receipt = dict(input_tokens=1100000, cached_tokens=400000, output_tokens=100, cache_reported=True)
    snapshot = dict(source='agy_acp', used=700050, size=SIZE, model=MODEL, session_id='session-a',
                    observed_at=start + 5)
    metrics_value = dict(agy_usage_scope='prompt', context_snapshot=snapshot, agy_context_updated_at=start + 6,
                         agy_prompt_usage=[receipt])
    db.update_message(mid, stage_metrics=metrics_value, context_window=SIZE)
    # 原快照会话没有同步游标，遍历账号后仍需按快照会话和默认目录补查。
    db.update_thread(tid, engine_sessions={'agy:backup': dict(session_id='other-session', synced_msg_id=0)})
    monkeypatch.setattr(diag, 'HOME_DIR', tmp_path)
    monkeypatch.setattr(reader, 'HOME_DIR', tmp_path)
    path = reader._transcript(tmp_path, 'agy', 'session-a')
    write_agy_steps(path, [(1, 300000, 100000, 50), (2, 400000, 300000, 50)], start)
    window = client.get(f'/api/threads/{tid}').json()['messages'][0]['stage_metrics']['context_snapshot']
    assert window['source'] == 'agy_native_step' and window['used'] == 700050
    assert window['size'] == SIZE and window['model'] == MODEL and window['observed_at'] == start + 5
    assert window['input_tokens'] == 700000 and window['cached_tokens'] == 300000
    assert window['output_tokens'] == 50 and window['prev_input_tokens'] == 400000
    # 尾部窗口可没有 USER_INPUT 前缀，但仍应读取超长单轮的最新步骤。
    path.write_text(json.dumps(dict(type='NOISE', content='x' * (512 * 1024))) + '\n' +
                    json.dumps(dict(type='PLANNER_RESPONSE', model=MODEL, created_at=start + 10,
                                    input_tokens=100, cache_read_tokens=50, output_tokens=5)) + '\n')
    latest = reader.read_agy_latest_step('session-a', tmp_path)
    assert latest is not None and latest['used'] == 155 and latest['prev_input_tokens'] is None
    # 新一轮仅写入 USER_INPUT 时不允许回退到上一轮步骤。
    with path.open('a') as stream:
        stream.write(json.dumps(dict(type='USER_INPUT', created_at=start + 11)) + '\n')
    assert reader.read_agy_latest_step('session-a', tmp_path) is None
    # 零占用快照始终原样保留，不因历史日志存在而升级。
    zero = dict(snapshot, used=0, observed_at=start + 6)
    db.update_message(mid, stage_metrics=dict(metrics_value, context_snapshot=zero))
    window = client.get(f'/api/threads/{tid}').json()['messages'][0]['stage_metrics']['context_snapshot']
    assert window == zero


def _clear_snapshot_at_checkpoint(client, path: Path, url, at):
    with path.open('a') as stream:
        stream.write(json.dumps(dict(type='CHECKPOINT', status='DONE', created_at=at+1))+'\n')
    stage = client.get(url).json()['messages'][-1]['stage_metrics']
    return stage['context_snapshot'] is None and stage['agy_context_updated_at'] >= at+1


def test_usage_only_broadcast_and_final_storage(api, tmp_path, monkeypatch):
    from modules.context_bridge import TurnContextPlan
    from modules.turn_control import TurnControl

    _, db, _, runner = api
    tid = db.create_thread(preferred_engine='agy', preferred_model=MODEL)['id']
    mid = db.add_message(tid, 'assistant', '', engine='agy', model=MODEL, status='streaming')['id']
    queue = runner.subscribe(tid)
    runner._controls[tid] = TurnControl(mid, 'agy-acp', lambda _: None)

    async def probe(_):
        return {'ok': True, 'ip': '127.0.0.1'}

    async def execute(**kwargs):
        acc, progress = kwargs['acc'], kwargs['progress']
        acc.session_id = 'isolated-native'
        acc.begin_agy_acp(MODEL, tmp_path)
        for used in (990, 20, 0):
            assert acc.record_agy_context(used, SIZE)
            progress()
        acc._agy_usage(dict(input_tokens=3000000, output_tokens=120, cache_read_tokens=2900000), 3)
        return acc, 0, ''

    monkeypatch.setattr(runner.exit_router, 'before_turn', probe)
    monkeypatch.setattr(runner, '_execute_cli_once', execute)
    plan = TurnContextPlan(resume_session_id=None, final_prompt='隔离测试', handoff_from='', synced_msg_count=0)
    asyncio.run(runner._run_turn_task(
        thread_id=tid, assistant_msg_id=mid, user_text='隔离测试', prior_messages=[], plan=plan,
        engine='agy', model=MODEL, effort='', effective_exit='auto', permission_mode='auto',
        workspace_dir=str(tmp_path)))
    events = []
    while not queue.empty():
        event = queue.get_nowait()
        snapshot = (event.get('telemetry') or {}).get('context_snapshot')
        if snapshot:
            events.append((snapshot['used'], 'content' in event))
    assert [used for used, _ in events] == [990, 20, 0]
    assert events[-2:] == [(20, False), (0, False)]
    stored = db.list_messages(tid)[-1]['stage_metrics']
    assert stored['context_snapshot']['used'] == 0
    assert stored['input_tokens'] == 3000000 and not stored['api_steps']
