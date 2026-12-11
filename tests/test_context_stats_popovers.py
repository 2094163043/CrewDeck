import json

from modules.cli_runners import StreamTurnAccumulator
from modules.config import MODEL_CONTEXT_WINDOWS
from modules.http_routes import _slim_message
from modules.telemetry_core import resolve_model_rates


def test_agy_snapshots_and_summary():
    acc = StreamTurnAccumulator('agy')

    def emit(event, **fields):
        acc.feed_line(json.dumps({'event': event, event: fields}))

    def step(index, **usage):
        emit('step_update', step_type='agent_response', step_index=index, usage=usage)

    step(1, input_tokens=500, cache_read_tokens=100, output_tokens=10)
    step(1, output_tokens=20)
    step(2, input_tokens=3022, cache_read_tokens=7486, output_tokens=80)
    emit('result', response='收到', usage=dict(input_tokens=11008, cache_read_tokens=7586, output_tokens=100))
    metrics = acc.build_telemetry(model='gemini-4-neon-high', user_prompt='', final_prompt='',
                                  duration_ms=123, finished=True)
    assert [(item['input_tokens'], item['cached_tokens'], item['output_tokens']) for item in metrics['api_steps']] == [
        (500, 100, 20), (10508, 7486, 80)]
    assert metrics['input_tokens'] == 11008 and metrics['cached_tokens'] == 7586
    assert metrics['cache_reported'] and all(item['cache_reported'] for item in metrics['api_steps'])
    assert metrics['ttft_ms'] == metrics['first_body_ms'] >= 0
    step(3, input_tokens=120, output_tokens=50)
    assert not acc.api_steps[-1]['cache_reported'] and not acc._agy_cache_reported
    step(3, cache_read_tokens=30, total_tokens=200)
    assert acc.api_steps[-1]['input_tokens'] == 150


def test_catalog_rates_and_casefold():
    # AGY 窗口以上游 ACP usage_update 实报为准，静态表不再硬编码 512K 猜测值压过上游。
    assert not MODEL_CONTEXT_WINDOWS.get('agy')
    assert MODEL_CONTEXT_WINDOWS['codex']['gpt-6.2-astra'] == 258400
    for base in ('gemini-4-neon', 'gemini-4-hydrogen'):
        for depth in ('low', 'medium', 'high', 'xhigh'):
            assert resolve_model_rates('agy', base+'-'+depth)['matched_model'] == base
    assert resolve_model_rates('kimi', 'kimi-k3.1-pro')['pricing_known']
    assert not resolve_model_rates('agy', 'gemini-unknown-high')['pricing_known']
    acc = StreamTurnAccumulator('claude', model='Alpha')
    for names, expected in [(['Beta'], 0), (['Alpha', 'ALPHA'], 0), ([' alpha '], 50000)]:
        acc.feed_line(json.dumps({'modelUsage': {name: {'contextWindow': 50000} for name in names}}))
        assert acc.context_window == expected


def test_slim_keeps_reported_zero_and_phase_totals():
    for reported, cached in [(True, 0), (False, None)]:
        metrics = dict(cache_reported=reported, phases={name: dict(tokens=index, duration_ms=32) for index, name in
                       enumerate(('context_input', 'thinking', 'tools', 'answer'), 1)}, api_steps=[
                           dict(input_tokens=11), dict(input_tokens=22, output_tokens=4, cached_tokens=0,
                                                        cache_reported=reported), dict(input_tokens=0)])
        slim = _slim_message(dict(role='assistant', status='done', stage_metrics=metrics))['stage_metrics']
        assert slim['ctx_stats'] == [32, 3, 22, 4, cached, 1, 2, 3, 4]
        assert slim['cache_reported'] is reported and 'api_steps' not in slim
