import json
import os
import unittest

# 验收进程可能继承线上 HUB_ACCESS_MODE=password；本组路由测试使用隔离临时库且不登录，
# 必须在任何 app 构造前固定为 private，避免环境变量把临时 TestClient 误判为 401。
os.environ['HUB_ACCESS_MODE'] = 'private'

import pytest

from modules.telemetry_core import build_stage_metrics


def test_reopen_legacy_database(tmp_path):
    from modules.db import HubDatabase, sqlite3
    path = tmp_path / 'legacy.db'
    tid = 'legacy'
    fields = dict(last_status='done', last_started_at=100., last_done_at=102., last_duration_ms=2000, unread_done=1)
    with sqlite3.connect(str(path)) as conn:
        conn.execute('''CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, workspace_dir TEXT,
            preferred_engine TEXT, preferred_model TEXT, preferred_effort TEXT, preferred_exit TEXT,
            permission_mode TEXT, engine_sessions_json TEXT, pinned INTEGER, created_at REAL, updated_at REAL)''')
        conn.execute('INSERT INTO threads(id,title,engine_sessions_json) VALUES(?,?,?)', (tid, '迁移前的会话', '{}'))
    db = HubDatabase(path)
    assert db.get_thread(tid)['last_status'] == 'idle'
    db.set_thread_run_state(tid, **fields)
    db = HubDatabase(path)
    row = db.get_thread(tid)
    assert row['title'] == '迁移前的会话' and all(row[key] == value for key, value in fields.items())
    assert db.mark_thread_read(tid)['unread_done'] == 0


def test_global_snapshot_and_read(tmp_path):
    from fastapi.testclient import TestClient
    from modules.cli_runners import ThreadRunManager
    from modules.db import HubDatabase
    from modules.exit_proxy import LocalExitProxyRouter
    from modules.http_routes import build_api_app
    db = HubDatabase(tmp_path / 'events.db')
    tid = db.create_thread()['id']
    db.set_thread_run_state(tid, last_status='done', unread_done=1)
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    with TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': '100.127.255.255'}) as client:
        with client.websocket_connect('/ws/events') as socket, client.websocket_connect('/ws/events') as observer:
            snapshot = socket.receive_json()
            assert snapshot['type'] == 'events_snapshot' and snapshot['threads'][0]['queued_count'] == 0
            assert observer.receive_json()['threads'][0]['unread_done'] == 1
            url = f'/api/threads/{tid}'
            assert client.get(url + '?peek=1').json()['thread']['unread_done'] == 1
            assert client.get(url).json()['thread']['unread_done'] == 0
            assert observer.receive_json() == socket.receive_json() == dict(type='thread_read', thread_id=tid)


def test_tool_round_costs():
    import pytest
    from modules.cli_runners import StreamTurnAccumulator
    acc = StreamTurnAccumulator('custom_test')
    acc.record_api_step(1000, 100, 200, 20)
    acc.record_api_step(2000, 200, 300, 30)
    metrics = acc.build_telemetry(model='gpt-6.2-astra', user_prompt='问题', final_prompt='历史和问题',
                                  duration_ms=1000, multiplier=2, finished=True)
    assert metrics['exact_usage'] and metrics['total_tokens'] == 3300
    expected = ((2500 * 8 + 500 * .4 + 300 * 40) * 2) / 1_000_000
    assert metrics['cost_usd'] == pytest.approx(expected)
    assert sum(p['cost_usd'] for p in metrics['phases'].values()) == pytest.approx(expected)


class StageMetricsTests(unittest.TestCase):
    def check_totals(self, metrics):
        phases = metrics['phases'].values()
        self.assertEqual(sum(p['tokens'] for p in phases), metrics['total_tokens'])
        self.assertAlmostEqual(sum(p['cost_usd'] for p in phases), metrics['cost_usd'])
        self.assertEqual(json.loads(json.dumps(metrics)), metrics)

    def test_large_result(self):
        metrics = build_stage_metrics('codex', 'gpt-5.4', final_prompt='问题', exact_usage=True,
            input_tokens=100, cached_tokens=80, output_tokens=10,
            tool_events=[{'detail': 'x', 'output': 'a'*3800}])
        tools = metrics['phases']['tools']
        self.assertEqual((tools['result_tokens'], tools['steps'][0]['output_tokens']), (1000, 1000))
        self.assertEqual((tools['feed_input_tokens'], tools['call_tokens']), (50, 10))
        self.assertEqual((metrics['total_tokens'], tools['tokens']), (110, 60))
        self.assertEqual(metrics['usage_source'], 'reported')
        self.assertTrue(metrics['cost_known'])
        self.check_totals(metrics)

    def test_mixed_steps_without_matching_rate(self):
        steps = [{'exact_usage': True}, {'exact_usage': False}]
        metrics = build_stage_metrics('agy', 'future-gpt-5.4', final_prompt='问题', content='回答',
            tool_events=[{'detail': '参数', 'output': 'a'*1000}, {'detail': 'x', 'output': 'b'*100}],
            input_tokens=19, output_tokens=7, reasoning_tokens=2, cost_usd=.123456, api_steps=steps)
        tools = metrics['phases']['tools']
        self.assertFalse(metrics['cost_known'])
        self.assertFalse(metrics['pricing']['pricing_known'])
        self.assertEqual((metrics['usage_source'], metrics['api_steps']), ('mixed', steps))
        self.assertEqual(metrics['cost_usd'], 0)
        self.assertAlmostEqual(sum(s['cost_usd'] for s in tools['steps']), tools['cost_usd'])
        self.check_totals(metrics)

    def test_without_usage_or_price(self):
        metrics = build_stage_metrics('codex', 'gpt-5.4-future', user_prompt='x', content='y',
            tool_events=[{'detail': 'z', 'output': 'abcd'}])
        self.assertEqual((metrics['input_tokens'], metrics['output_tokens']), (3, 2))
        self.assertEqual(metrics['usage_source'], 'estimated')
        self.assertFalse(metrics['cost_known'])
        self.assertEqual(metrics['cost_usd'], 0.)
        self.check_totals(metrics)

    def test_reported_zero_is_not_missing(self):
        metrics = build_stage_metrics('codex', 'gpt-5.4', final_prompt='问题', content='正文', exact_usage=True)
        self.assertEqual(metrics['total_tokens'], 0)
        self.assertTrue(metrics['cost_known'])
        self.check_totals(metrics)


@pytest.mark.parametrize('engine, model, expected', [
    ('stepfun', 'step-5', (1.00, 0.10, 2.70)),
    ('tailai_gateway', 'tailai_gateway/step-5', (1.00, 0.10, 2.70)),
    ('stepfun', 'step-5-preview', (1.00, 0.10, 2.70)),
    ('stepfun', 'step-3.7-flash', (0.20, 0.04, 1.15)),
    ('stepfun', 'step-3.5-flash', (0.10, 0.02, 0.30)),
])
def test_stepfun_pricing_resolution_estimation_and_stage_metrics(engine, model, expected):
    from modules.telemetry_core import estimate_turn_cost_usd, resolve_model_rates

    # 验证内置单价、provider 前缀剥离，以及缓存命中和倍率后的每百万 token 费率。
    rates = resolve_model_rates(engine, model, multiplier=2.0)
    assert rates['pricing_known'] is True and rates['source'] == 'builtin'
    assert rates['matched_model'] == model.rsplit('/', 1)[-1]
    assert tuple(rates[key] for key in ('in_per_1m', 'cache_per_1m', 'out_per_1m')) == pytest.approx(
        tuple(value * 2 for value in expected))

    # 输入量包含缓存命中量，未命中部分按输入价，命中部分按缓存价。
    expected_cost = round((800_000 * expected[0] + 200_000 * expected[1] + 100_000 * expected[2]) * 2 / 1_000_000, 6)
    assert estimate_turn_cost_usd(engine, model, 1_000_000, 200_000, 100_000, multiplier=2.0) == pytest.approx(expected_cost)
    metrics = build_stage_metrics(engine, model, input_tokens=1_000_000, cached_tokens=200_000,
                                  output_tokens=100_000, exact_usage=True, multiplier=2.0)
    assert metrics['cost_known'] is True and metrics['cost_usd'] == pytest.approx(expected_cost)
    assert metrics['pricing'] == rates
    assert (metrics['input_tokens'], metrics['cached_tokens'], metrics['output_tokens']) == (1_000_000, 200_000, 100_000)
    assert sum(phase['cost_usd'] for phase in metrics['phases'].values()) == pytest.approx(expected_cost)


def test_newly_added_model_pricing_resolution():
    """新增模型应命中内置单价表，衍生 ID 归一化与占位符未定价行为保持正确。"""
    from modules.telemetry_core import (MODEL_PRICING_PER_1M, estimate_turn_cost_usd,
                                        resolve_model_rates)

    core = {
        'gpt-6.3-astra': (8.00, 0.40, 40.00),
        'minimax-m4': (0.80, 0.05, 3.10),
        'deepseek-v4.1-flash-sg': (0.14, 0.02, 0.28),
        'gemini-3.5-flash': (1.50, 0.15, 9.00),
    }
    for model, expected in core.items():
        rates = resolve_model_rates('codex', model)
        assert rates['pricing_known'] is True and rates['source'] == 'builtin'
        assert tuple(rates[key] for key in ('in_per_1m', 'cache_per_1m', 'out_per_1m')) == pytest.approx(expected)

    # 思考档位后缀与 provider 前缀均应回落到基础模型键。
    derived = {
        'gemini-helium-xhigh': ('gemini-helium', (1.50, 0.075, 7.50)),
        'google-ai-ultra/gemini-3.5-flash-lite': ('gemini-3.5-flash-lite', (0.30, 0.03, 2.50)),
    }
    for model, (matched, expected) in derived.items():
        rates = resolve_model_rates('gemini', model)
        assert rates['pricing_known'] is True and rates['matched_model'] == matched
        assert tuple(rates[key] for key in ('in_per_1m', 'cache_per_1m', 'out_per_1m')) == pytest.approx(expected)

    new_models = {
        'gpt-5.5': (5.00, 0.50, 30.00),
        'gpt-5.5-pro': (30.00, 3.00, 180.00),
        'gpt-5.5-fast': (10.00, 1.00, 60.00),
        'gpt-6.1-sol-ultrafast': (12.00, 0.60, 60.00),
        'gpt-6-sol-fast': (4.00, 0.20, 20.00),
        'gpt-6-luna-fast': (0.20, 0.02, 1.00),
        'gpt-5.6-sol-fast': (8.00, 0.80, 40.00),
        'gpt-5.4-fast': (5.00, 0.50, 30.00),
        'gpt-5.4-mini-fast': (0.80, 0.08, 3.20),
        'gpt-5.3-codex-fast': (4.00, 0.40, 16.00),
        'claude-opus-5-5-fast': (8.00, 0.40, 40.00),
        'claude-opus-5-fast': (10.00, 1.00, 50.00),
        'claude-opus-4-8-fast': (10.00, 1.00, 50.00),
        'grok-4.7': (2.00, 0.50, 6.00),
        'grok-4.6': (2.00, 0.50, 6.00),
        'grok-4.5': (2.00, 0.30, 6.00),
        'qwen3.8-max': (2.00, 0.25, 6.00),
        'mistral-medium-3.5': (1.50, 0.15, 7.50),
        'nemotron-3-ultra': (0.30, 0.03, 1.20),
        'minimax-m3': (0.30, 0.06, 1.20),
        'minimax-m2.7': (0.30, 0.06, 1.20),
        'deepseek-v4-flash-0731': (0.14, 0.014, 0.28),
        'gemini-helium': (1.50, 0.075, 7.50),
        'gemini-3.8-flash': (0.75, 0.075, 3.75),
        'gemini-3.7-flash': (0.75, 0.075, 3.75),
        'gemini-3.6-flash': (0.75, 0.075, 3.75),
        'gemini-3.5-flash-lite': (0.30, 0.03, 2.50),
        'gemini-3-flash-preview': (0.50, 0.05, 3.00),
        'gemini-3.1-pro-preview': (1.50, 0.15, 10.00),
    }
    for model, expected in new_models.items():
        assert MODEL_PRICING_PER_1M[model] == expected
        rates = resolve_model_rates('test', model)
        assert rates['pricing_known'] is True and rates['matched_model'] == model
        expected_cost = round((800_000 * expected[0] + 200_000 * expected[1] + 100_000 * expected[2]) / 1_000_000, 6)
        assert estimate_turn_cost_usd('test', model, 1_000_000, 200_000, 100_000) == pytest.approx(expected_cost)

    for placeholder in ('default-model', 'MODEL_PLACEHOLDER_M26'):
        assert resolve_model_rates('codex', placeholder)['pricing_known'] is False


def test_body_speed_excludes_waits_and_single_snapshots(monkeypatch):
    from modules import cli_runners as cli
    clock = [100.0]
    monkeypatch.setattr(cli.time, 'perf_counter', lambda: clock[0])
    def metrics():
        return acc.build_telemetry(model='', user_prompt='', final_prompt='', duration_ms=10000)
    acc = cli.StreamTurnAccumulator('codex', turn_start=98.0)
    acc.content = '开始'
    assert metrics()['first_body_ms'] == 2000 and 'estimated_body_tps' not in metrics()
    clock[0] += 1
    acc.content += 'a'*38
    acc.archive_content()
    acc.upsert_tool('1', '读取')
    clock[0] += 6
    acc.upsert_tool('1', '', status='done')
    acc.content = '结果'
    clock[0] += 1
    acc.content += '文'*16
    clock[0] += 4
    assert metrics()['estimated_body_tps'] == 10 and metrics()['first_body_ms'] == 2000
    acc = cli.StreamTurnAccumulator('codex')
    acc.finish(0)
    assert 'first_body_ms' not in metrics() and 'estimated_body_tps' not in metrics()


def test_workbuddy_cache_included_but_claude_cache_additive():
    from modules.cli_runners import StreamTurnAccumulator
    for engine, expected in [('workbuddy', 36205), ('claude', 71533)]:
        acc = StreamTurnAccumulator(engine)
        line = json.dumps({'type': 'assistant', 'message': {'id': 'step', 'usage': {
            'input_tokens': 36205, 'cache_read_input_tokens': 35328, 'output_tokens': 568}}})
        acc.feed_line(line)
        acc.feed_line(line)
        assert (acc.input_tokens, acc.cached_tokens, acc.output_tokens) == (expected, 35328, 568)
        assert len(acc.api_steps) == 1 and acc.api_steps[0]['input_tokens'] == expected


def test_runtime_pricing_override_lookup_and_reset():
    """运行时单价覆盖应支持精确 ID、剥离前缀/日期/档位后缀，并可完整重置。"""
    from modules.telemetry_core import (estimate_turn_cost_usd, get_model_pricing_overrides,
                                        resolve_model_rates, set_model_pricing_overrides)
    try:
        table = set_model_pricing_overrides({'Custom-Rate': {'in_per_1m': 2.0, 'out_per_1m': 8.0}})
        # 模型 ID 统一小写，缺省缓存单价按 0.0 填充。
        assert table == {'custom-rate': (2.0, 0.0, 8.0)}
        exact = resolve_model_rates('custom', 'custom-rate')
        assert exact['pricing_known'] is True and exact['source'] == 'override'
        assert (exact['matched_model'], exact['cache_per_1m']) == ('custom-rate', 0.0)
        stripped = resolve_model_rates('custom', 'vendor/Custom-Rate-xhigh-20260101')
        assert (stripped['matched_model'], stripped['source']) == ('custom-rate', 'override')
        assert estimate_turn_cost_usd('custom', 'custom-rate', 1_000_000, 0, 1_000_000) == 10.0
        assert resolve_model_rates('custom', 'custom-rate', 2)['in_per_1m'] == 4.0

        # 覆盖优先于内置表。
        set_model_pricing_overrides({'gpt-5.4': (1.0, 0.5, 9.0)})
        overridden = resolve_model_rates('codex', 'gpt-5.4')
        assert (overridden['in_per_1m'], overridden['source']) == (1.0, 'override')

        # 返回副本，外部修改不污染内部表。
        snapshot = get_model_pricing_overrides()
        snapshot['gpt-5.4'] = (0.0, 0.0, 0.0)
        assert get_model_pricing_overrides()['gpt-5.4'] == (1.0, 0.5, 9.0)
    finally:
        set_model_pricing_overrides(None)

    # 重置后恢复内置行为，未知模型仍标记为未定价。
    assert get_model_pricing_overrides() == {}
    builtin = resolve_model_rates('codex', 'gpt-5.4')
    assert (builtin['in_per_1m'], builtin['source'], builtin['matched_model']) == (2.5, 'builtin', 'gpt-5.4')
    unknown = resolve_model_rates('codex', '完全未知模型')
    assert unknown['pricing_known'] is False and unknown['source'] == 'none' and unknown['matched_model'] == ''


def test_metadata_override_normalization_and_invalid_rejection():
    """标准化函数应清洗 ID 与字段，并丢弃非法单价、超限窗口等无效输入。"""
    from modules.telemetry_core import (get_model_pricing_overrides, normalize_model_metadata_overrides,
                                        set_model_pricing_overrides)
    normalized = normalize_model_metadata_overrides({
        '  Model-X  ': {'context_window': 1000, 'max_tokens': 2000, 'reasoning': True,
                        'input': ['audio', 'image', 'text'], 'in_per_1m': 1.5,
                        'thinking_level_map': {'high': ' high ', 'bogus': 'x', 'low': ''}},
        '': {'reasoning': True},
        'bad\nid': {'reasoning': True},
        'x' * 129: {'reasoning': True},
        'no-window': {'max_tokens': 4096},
        'empty-model': {'reasoning': 'yes', 'input': 'text', 'in_per_1m': True},
        'too-big': {'context_window': 2 ** 31 + 1},
    })
    entry = normalized['model-x']
    # 超限 max_tokens 被丢弃，模态与思考档位按规范顺序过滤。
    assert entry['context_window'] == 1000 and 'max_tokens' not in entry
    assert entry['input'] == ['text', 'image']
    assert entry['thinking_level_map'] == {'high': 'high'}
    assert entry['in_per_1m'] == 1.5
    assert normalized['no-window'] == {'max_tokens': 4096}
    for invalid in ('', 'bad\nid', 'x' * 129, 'empty-model', 'too-big'):
        assert invalid not in normalized

    for bad_price in (float('nan'), float('inf'), float('-inf'), -1, 100_001, True, '1.0'):
        assert normalize_model_metadata_overrides({'m': {'in_per_1m': bad_price}}) == {}
    assert normalize_model_metadata_overrides(None) == {}
    assert normalize_model_metadata_overrides(['not-a-dict']) == {}

    # set_model_pricing_overrides 兼容已标准化元数据表：任一显式单价非法则整条忽略。
    table = set_model_pricing_overrides({
        'only-reasoning': {'reasoning': True, 'context_window': 128000},
        'bad-cache': {'in_per_1m': 1.0, 'cache_per_1m': float('nan')},
        'partial': {'in_per_1m': 2, 'out_per_1m': 8},
        'triple': [1, 2, 3],
        'bad\nid': {'in_per_1m': 1},
    })
    assert table == {'partial': (2.0, 0.0, 8.0), 'triple': (1.0, 2.0, 3.0)}
    set_model_pricing_overrides(None)
    assert get_model_pricing_overrides() == {}


def test_model_capability_overrides_applied_to_pi_entry(tmp_path, monkeypatch):
    """能力覆盖应叠加在内置目录/回退规格之上，并按 full / tail / family 命中。"""
    from modules import pi_model_catalog as pmc
    monkeypatch.setattr(pmc, 'PI_AI_MODELS_DIR', tmp_path / 'missing-pi-ai')
    try:
        # 覆盖 step-5 的窗口后，已有 maxTokens 需同步裁剪到新窗口内。
        table = pmc.set_model_capability_overrides({
            'step-5': {'context_window': 1000, 'reasoning': False, 'input': ['image'],
                       'thinking_level_map': {'low': 'fast'}},
        })
        assert table['step-5']['contextWindow'] == 1000 and 'maxTokens' not in table['step-5']
        step = pmc.build_pi_model_entry('step-5', 'openai-completions')
        assert step['contextWindow'] == 1000 and step['maxTokens'] == 1000
        assert step['reasoning'] is False and step['input'] == ['image']
        assert step['thinkingLevelMap'] == {'low': 'fast'}

        # 全新模型走尾名匹配，驼峰与下划线字段均可直接配置。
        pmc.set_model_capability_overrides({
            'brand-new': {'contextWindow': 2000, 'maxTokens': 1500, 'reasoning': True,
                          'input': ['text', 'image'], 'thinkingLevelMap': {'medium': 'medium'}},
        })
        tail = pmc.build_pi_model_entry('vendor/brand-new', 'openai-completions')
        assert (tail['contextWindow'], tail['reasoning']) == (2000, True)
        assert tail['maxTokens'] == 1500 and tail['input'] == ['text', 'image']
        assert tail['thinkingLevelMap'] == {'medium': 'medium'}
        # family 匹配可命中带 -preview 后缀的模型名。
        assert pmc.build_pi_model_entry('brand-new-preview', 'openai-completions')['contextWindow'] == 2000

        # full 精确匹配优先于 tail 匹配。
        pmc.set_model_capability_overrides({
            'vendor/model-x': {'context_window': 1000},
            'model-x': {'context_window': 2000},
        })
        assert pmc.build_pi_model_entry('vendor/model-x', 'openai-completions')['contextWindow'] == 1000

        # 返回副本，外部修改不影响内部注册表。
        snapshot = pmc.get_model_capability_overrides()
        snapshot['model-x']['contextWindow'] = 1
        assert pmc.get_model_capability_overrides()['model-x']['contextWindow'] == 2000

        # 无覆盖时不引入额外键，保持原有回退行为。
    finally:
        pmc.set_model_capability_overrides(None)
    assert pmc.get_model_capability_overrides() == {}
    assert pmc.build_pi_model_entry('step-5', 'openai-completions')['contextWindow'] == 1_000_000


def test_pi_models_dir_prefers_env_override(monkeypatch):
    """PI_AI_MODELS_DIR 应优先读取 HUB_PI_MODELS_DIR，未设置时回落到 APP_ROOT。"""
    import importlib
    from pathlib import Path as PathType

    from modules import pi_model_catalog as pmc
    from modules.config import APP_ROOT

    custom = PathType('/tmp/tailai-custom-pi-models')
    try:
        monkeypatch.setenv('HUB_PI_MODELS_DIR', str(custom))
        assert importlib.reload(pmc).PI_AI_MODELS_DIR == custom
    finally:
        monkeypatch.delenv('HUB_PI_MODELS_DIR', raising=False)
        importlib.reload(pmc)

    expected = APP_ROOT / ('.node24-global/lib/node_modules/@earendil-works/pi-coding-agent/'
                           'node_modules/@earendil-works/pi-ai/dist/providers/data')
    assert pmc.PI_AI_MODELS_DIR == expected


def test_effort_suffix_stripping_and_orchestrator_pricing():
    from modules.telemetry_core import MODEL_PRICING_PER_1M, resolve_model_rates

    for suffix in ('minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'):
        rates = resolve_model_rates('agy', f'gemini-4-neon-{suffix}')
        assert rates['pricing_known'] is True and rates['matched_model'] == 'gemini-4-neon'
    expected_models = {
        'gemini-pro-orchestrator': (4.0, 0.20, 20.0),
        'gemini-pro-orchestrator-neon': (3.0, 0.15, 15.0),
        'gemini-pro-orchestrator-argon': (4.0, 0.20, 20.0),
        'deepseek-v4.1': (0.14, 0.02, 0.28),
        'deepseek-v4.1-flash': (0.14, 0.02, 0.28),
    }
    for model, expected in expected_models.items():
        assert MODEL_PRICING_PER_1M[model] == expected
        rates = resolve_model_rates('agy', model)
        assert rates['pricing_known'] is True and rates['matched_model'] == model
        assert tuple(rates[key] for key in ('in_per_1m', 'cache_per_1m', 'out_per_1m')) == pytest.approx(expected)
    assert resolve_model_rates('agy', 'gemini-pro-orchestrator-neon-high')['matched_model'] == 'gemini-pro-orchestrator-neon'


def test_partial_unknown_model_usage_never_claims_known_cost():
    from modules.telemetry_core import build_stage_metrics, estimate_model_usage_cost_usd

    model_usage = {
        'gemini-4-neon': {'inputTokens': 1_000_000, 'outputTokens': 100_000},
        'future-unknown-sku': {'inputTokens': 1_000_000, 'outputTokens': 100_000},
    }
    mu_cost, mu_known, rows = estimate_model_usage_cost_usd('agy', model_usage)
    assert mu_known is False and len(rows) == 2
    assert rows[0]['cost_known'] is True and rows[1]['cost_known'] is False
    assert mu_cost == pytest.approx(4.5)
    metrics = build_stage_metrics('agy', 'gemini-4-neon', input_tokens=2_000_000, cached_tokens=0,
                                  output_tokens=200_000, exact_usage=True, model_usage=model_usage)
    assert metrics['cost_known'] is False
    # 回退主模型费率覆盖全部 token 规模，不能只保留已知 SKU 的低估成本。
    known_only = (1_000_000 * 3 + 100_000 * 15) / 1_000_000
    assert metrics['cost_usd'] > known_only


def test_workbuddy_intl_finished_preserves_cost_usd():
    from modules.cli_runners import StreamTurnAccumulator

    acc = StreamTurnAccumulator('workbuddy_intl', model='deepseek-v4.1-flash')
    acc.record_api_step(1_000_000, 100_000, 200_000)
    live = acc.build_telemetry(model='deepseek-v4.1-flash', user_prompt='', final_prompt='',
                               duration_ms=1000, finished=False)
    done = acc.build_telemetry(model='deepseek-v4.1-flash', user_prompt='', final_prompt='',
                               duration_ms=1000, finished=True)
    assert done['cost_usd'] > 0 and done['cost_known'] is True
    assert done['cost_usd'] == pytest.approx(live['cost_usd'])
    assert done['workbuddy_site'] == 'International'


def test_main_streaming_live_usage_writes_db_and_broadcasts_without_gateway(tmp_path, monkeypatch):
    import asyncio
    import sys
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from modules import cli_runners as cli
    from modules.db import HubDatabase
    from modules.exit_proxy import LocalExitProxyRouter

    db = HubDatabase(tmp_path / 'hub.db')
    try:
        tid = db.create_thread(workspace_dir=str(tmp_path))['id']
        mid = db.add_message(tid, 'assistant', '', engine='claude', model='claude-sonnet-4-6',
                             status='streaming')['id']
        manager = cli.ThreadRunManager(db, LocalExitProxyRouter())
        home = tmp_path / 'home'
        home.mkdir()
        monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
        monkeypatch.setattr(cli, 'build_cli_command',
                            lambda *args, **kwargs: ([sys.executable, '-c', 'pass'], None))
        monkeypatch.setattr(manager.exit_router, 'build_cli_env', lambda env, *args, **kwargs: env)
        monkeypatch.setattr(cli.gb, 'provider_for_engine', lambda *args, **kwargs: None)
        monkeypatch.setattr(cli.gb, 'local_provider_for_default', lambda *args, **kwargs: None)
        monkeypatch.setattr(cli.gb, 'local_gateway', lambda *args, **kwargs: False)
        monkeypatch.setattr(cli.gb, 'configure_env', lambda db, engine, env, model: model or 'claude-sonnet-4-6')

        def fake_proc(*args, **kwargs):
            stdout = asyncio.StreamReader()
            stdout.feed_data((json.dumps({'type': 'assistant', 'message': {
                'id': 'msg-1',
                'usage': {'input_tokens': 100, 'cache_read_input_tokens': 10, 'output_tokens': 20},
            }}) + '\n').encode())
            stdout.feed_eof()
            stderr = asyncio.StreamReader()
            stderr.feed_eof()
            stdin = SimpleNamespace(write=lambda payload: None, drain=AsyncMock(),
                                    close=lambda: None, is_closing=lambda: False)
            return SimpleNamespace(stdin=stdin, stdout=stdout, stderr=stderr,
                                   wait=AsyncMock(return_value=0), returncode=0, pid=123456)

        monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=fake_proc))
        queue = manager.subscribe_global()
        acc, rc, error = asyncio.run(manager._execute_cli_once(
            thread_id=tid, assistant_msg_id=mid, engine='claude', prompt_to_send='测试流式用量',
            workspace_dir=str(tmp_path), model='claude-sonnet-4-6', effort='', permission_mode='auto',
            effective_exit='auto', resume_session_id=None, exit_ip='', progress=lambda: None))
        assert (rc, error) == (0, '')
        row = next(m for m in db.list_messages(tid) if m['id'] == mid)
        assert (row['input_tokens'], row['cached_tokens'], row['output_tokens']) == (110, 10, 20)
        assert row['cost_usd'] > 0 and row['stage_metrics']['input_tokens'] == 110
        events = []
        while not queue.empty():
            events.append(queue.get_nowait())
        assert any(event.get('type') == 'usage_updated' for event in events)
    finally:
        db.close()
