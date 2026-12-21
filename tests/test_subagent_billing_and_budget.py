import asyncio
import datetime as dt
import json
import os
import sys
import time
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli, custom_providers as cp
from modules import engine_accounts as ea, gateway_bridge as gb
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.subagent_harness import run_harness_subagent
from modules.telemetry_core import MODEL_PRICING_PER_1M, estimate_text_tokens, estimate_turn_cost_usd


CUSTOM = 'custom_budget_fixture'
TZ = dt.timezone(dt.timedelta(hours=8))
DATA_FIELDS = ('input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd', 'stage_metrics_json')


@pytest.fixture
def db(tmp_path):
    store = HubDatabase(tmp_path / 'isolated-hub.db')
    assert store.db_path.parent == tmp_path
    yield store
    store.close()


def setup_provider(db, provider_id, *, protocol='openai', model='gpt-6.2-sol', multiplier=1.0):
    common = dict(api_key='fixture-not-a-real-key', default_exit='oracle_sg', models=[model], default_model=model)
    if provider_id == cp.OFFICIAL_ID:
        db.set_setting(cp.OFFICIAL_SETTING, dict(common, updated_at=0))
    else:
        db.set_setting(cp.CUSTOM_PROVIDERS_KEY, [dict(common, id=provider_id, name='测试独立 API',
            base_url='https://example.test/v1', protocol=protocol, cost_multiplier=multiplier)])
    return cp.get_custom_provider(db, provider_id)


@pytest.fixture
def native_account(db, tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'ROOT', home / 'accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(cli, 'get_runner_user_env', lambda: ({'HOME': str(home), 'PATH': os.environ['PATH']}, None))

    def bind(provider_id, engine='codex'):
        return gb.bind_cli(db, dict(engine=engine, provider_id=provider_id, activate=True))

    return bind


def cn_midnight():
    return dt.datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def insert_billed_message(db, thread_id, provider_id, model, *, at, inputs=10000, cached=0, outputs=0):
    msg = db.add_message(thread_id, 'assistant', '用量夹具', engine=provider_id, model=model)
    db.update_message(msg['id'], input_tokens=inputs, cached_tokens=cached, output_tokens=outputs)
    with db._connect() as conn:
        conn.execute('UPDATE messages SET created_at=? WHERE id=?', (at, msg['id']))
    return msg


def test_legacy_unpriced_stepfun_subagent_is_repriced_on_read(db):
    model = 'tailai_gateway/step-5'
    thread_id = db.create_thread()['id']
    message_id = db.add_message(thread_id, 'assistant', '', engine='tailai_gateway', model=model)['id']
    run_id = db.create_subagent_run(thread_id=thread_id, message_id=message_id,
                                   harness='tailai_gateway', model=model)['id']
    stored_metrics = {
        'cost_known': False,
        'billing_provider_id': 'custom_step',
        'billing_model': 'step-5',
        'pricing': {'pricing_known': False, 'multiplier': 1.0},
    }
    stored = db.update_subagent_run(run_id, input_tokens=1_000_000, cached_tokens=200_000,
                                    output_tokens=100_000, cost_usd=0.0, stage_metrics=stored_metrics)
    expected_cost = 1.09
    # 更新接口的返回同样经过读取补算，原始落盘值由后续 SQL 断言验证。
    assert stored['cost_usd'] == pytest.approx(expected_cost)
    assert stored['stage_metrics']['cost_known'] is True

    # 单条详情与消息列表均应在读取时补算，且暴露同步后的阶段指标。
    for row in (db.get_subagent_run(run_id), db.list_subagent_runs_for_message(thread_id, message_id)[0]):
        assert row['cost_usd'] == pytest.approx(expected_cost)
        assert row['stage_metrics']['cost_usd'] == pytest.approx(expected_cost)
        assert row['stage_metrics']['cost_known'] is True
        assert row['stage_metrics']['pricing']['pricing_known'] is True
        assert tuple(row['stage_metrics']['pricing'][key] for key in ('in_per_1m', 'cache_per_1m', 'out_per_1m')) == pytest.approx((1.0, 0.1, 2.7))

    # 汇总与供应商消费沿用补算后的最新单价。
    analytics = db.query_usage_analytics(7)
    assert analytics['totals']['cost_usd'] == pytest.approx(expected_cost)
    assert analytics['by_model'][0]['cost_known'] is True
    assert analytics['by_model'][0]['pricing']['pricing_known'] is True
    spend = db.query_provider_spend('custom_step')
    assert spend['total_cost_usd'] == pytest.approx(expected_cost)
    assert spend['today_cost_usd'] == pytest.approx(expected_cost)

    # 动态补算只发生在读取结果中，不得改写存量数据库行。
    with db._connect() as conn:
        raw = conn.execute('SELECT cost_usd, stage_metrics_json FROM subagent_runs WHERE id=?', (run_id,)).fetchone()
    assert raw['cost_usd'] == 0.0
    assert json.loads(raw['stage_metrics_json']) == stored_metrics


def test_legacy_schema_and_plan_b_merges_all_usage(db):
    pid = cp.OFFICIAL_ID
    setup_provider(db, pid)
    thread = db.create_thread()['id']
    midnight = cn_midnight()
    yesterday, today = midnight - 1, midnight
    message = insert_billed_message(db, thread, pid, 'gpt-6.2-sol', at=today, outputs=100)
    model = 'gpt-6.2-astra'
    task, thought, answer = '阅读任务', '判断原因', '已完成检查'
    args, result = '{"path":"a"}', '返回 42'
    tools = [dict(detail=args, output=result) for _ in range(27)]
    with db._connect() as conn:
        # 隔离库里重建未含计费列的旧表，兼容不支持 DROP COLUMN 的 SQLite。
        conn.execute('DROP TABLE subagent_runs')
        conn.execute('''CREATE TABLE subagent_runs (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL DEFAULT '',
            message_id INTEGER NOT NULL DEFAULT 0,
            parent_run_id TEXT NOT NULL DEFAULT '',
            root_run_id TEXT NOT NULL DEFAULT '',
            resumed_from_run_id TEXT NOT NULL DEFAULT '',
            round_index INTEGER NOT NULL DEFAULT 1,
            max_rounds INTEGER NOT NULL DEFAULT 3,
            task_kind TEXT NOT NULL DEFAULT 'implement',
            engine_session_id TEXT NOT NULL DEFAULT '',
            allowed_paths_json TEXT NOT NULL DEFAULT '[]',
            file_changes_json TEXT NOT NULL DEFAULT '[]',
            routing_reason TEXT NOT NULL DEFAULT '',
            resume_context_json TEXT NOT NULL DEFAULT '[]',
            depth INTEGER NOT NULL DEFAULT 1,
            harness TEXT NOT NULL DEFAULT '',
            harness_name TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL DEFAULT '',
            effort TEXT NOT NULL DEFAULT '',
            permission_mode TEXT NOT NULL DEFAULT 'auto',
            exit_id TEXT NOT NULL DEFAULT '',
            workspace_dir TEXT NOT NULL DEFAULT '',
            task TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'running',
            thinking TEXT NOT NULL DEFAULT '',
            tool_events_json TEXT NOT NULL DEFAULT '[]',
            content TEXT NOT NULL DEFAULT '',
            error_text TEXT NOT NULL DEFAULT '',
            changed_files_json TEXT NOT NULL DEFAULT '[]',
            change_summary TEXT NOT NULL DEFAULT '',
            diff_excerpt TEXT NOT NULL DEFAULT '',
            duration_ms INTEGER NOT NULL DEFAULT 0,
            tool_count INTEGER NOT NULL DEFAULT 0,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            finished_at REAL NOT NULL DEFAULT 0.0
        )''')
        assert not set(DATA_FIELDS) & {c['name'] for c in conn.execute('PRAGMA table_info(subagent_runs)')}
        conn.execute('''INSERT INTO subagent_runs (id,thread_id,message_id,harness,model,task,status,
                     thinking,content,tool_events_json,tool_count,created_at,updated_at)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)''', ('old', thread, message['id'], pid, model, task, 'done',
            thought, answer, json.dumps(tools), len(tools), today, today))
    db._init_schema()
    db._init_schema()
    old = db.get_subagent_run('old')
    assert [old[name] for name in DATA_FIELDS[:-1]] == [0, 0, 0, 0, 0.0]
    assert old['stage_metrics'] == {}
    base = 3200 + estimate_text_tokens(task)
    res = len(tools) * estimate_text_tokens(result)
    cached = 24 * base + int(res * 23 * .35)
    inp = base + res + cached
    rea = estimate_text_tokens(thought)
    out = rea + estimate_text_tokens(answer) + len(tools) * estimate_text_tokens(args)
    est_cost = estimate_turn_cost_usd(pid, model, inp, cached, out)
    exact = db.create_subagent_run('exact', thread_id=thread, message_id=message['id'], harness=pid, model=model)
    rev = db.usage_revision()
    db.update_subagent_run(exact['id'], input_tokens=30000, cached_tokens=10000, output_tokens=2000,
                           reasoning_tokens=200, stage_metrics={'usage_source': 'reported'}, cost_usd=.244, status='done')
    assert db.usage_revision() != rev
    assert {row['id']: row for row in db.list_subagent_runs_for_message(thread, message['id'])}['exact']['stage_metrics'] == {'usage_source': 'reported'}
    empty = db.create_subagent_run(harness=pid, model=model, task='输入不应独立计费')
    db.update_subagent_run(empty['id'], status='error', error_text='未发出请求')
    legacy_plain = db.create_subagent_run('plain', harness=pid, model=model, task='旧任务')
    db.update_subagent_run(legacy_plain['id'], status='done', content='旧回答')
    with db._connect() as conn:
        conn.execute('UPDATE subagent_runs SET created_at=? WHERE id=?', (yesterday, 'plain'))
    plain_tokens = estimate_text_tokens('旧任务') + estimate_text_tokens('旧回答')
    stats = db.query_usage_analytics(1)
    cost = est_cost + .244 + .021
    recent_tokens = inp + out + 32000 + 10100
    assert stats['totals']['turns'] == 3 and stats['totals']['total_tokens'] == recent_tokens
    assert stats['daily'][0]['tokens'] == recent_tokens and stats['daily'][0]['cost_usd'] == pytest.approx(cost, abs=5e-6)
    assert stats['by_engine'][0]['today_tokens'] == recent_tokens
    groups = {row['model']: row for row in stats['by_model']}
    assert groups[model]['input_tokens'] == inp + 30000 and groups[model]['cached_tokens'] == cached + 10000
    assert groups[model]['reasoning_tokens'] == rea + 200 and groups['gpt-6.2-sol']['tokens'] == 10100
    assert stats['all_time_by_engine'][pid]['tokens'] == recent_tokens + plain_tokens
    window = db.query_window_usage(pid, today, time.time(), model_group='claude_gpt')
    assert (window['turns'], window['tokens']) == (3, recent_tokens)
    assert window['cost_usd'] == pytest.approx(cost, abs=5e-7)
    assert db.query_window_usage(pid, today, time.time(), strict_start=True)['turns'] == 1
    spent = cp.get_provider_budget_status(db, pid)
    assert spent['today_cost_usd'] == pytest.approx(cost)
    assert spent['total_tokens'] == recent_tokens + plain_tokens
    assert not spent['exhausted'] and spent['daily_used_pct'] is None


async def main_turn(db, path, engine, router):
    thread = db.create_thread(workspace_dir=str(path))['id']
    runner = cli.ThreadRunManager(db, router)
    await runner.start_turn(thread, '测试预算执行', engine=engine, permission_mode='plan')
    await asyncio.wait_for(runner._active_tasks[thread], timeout=8)
    return db.list_messages(thread)[-1]


@pytest.mark.parametrize('provider_id', [cp.OFFICIAL_ID, CUSTOM])
@pytest.mark.parametrize('scope', ['daily', 'total'])
def test_main_and_subagent_exhausted_before_any_upstream_request(db, tmp_path, monkeypatch, native_account, provider_id, scope):
    setup_provider(db, provider_id, multiplier=2.0)
    account = native_account(provider_id)
    limit = .02 if provider_id == cp.OFFICIAL_ID else .04
    cp.set_provider_budget(db, provider_id, **{f'{scope}_limit_usd': limit})
    insert_billed_message(db, db.create_thread()['id'], provider_id, 'gpt-6.2-sol',
                          at=cn_midnight() - (1 if scope == 'total' else 0))
    router = LocalExitProxyRouter(port=0)
    monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'}))
    upstream = AsyncMock(side_effect=AssertionError('预算耗尽不得启动原生客户端'))
    monkeypatch.setattr(cli, 'run_codex_server', upstream)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', upstream)
    main = asyncio.run(main_turn(db, tmp_path, 'codex', router))
    child = asyncio.run(run_harness_subagent(provider_id, '零请求', str(tmp_path), 'plan', db=db, exit_router=router))
    expected = '每日' if scope == 'daily' else '累计'
    assert main['status'] == 'error' and not (main['input_tokens'] or main['output_tokens'])
    assert not child['ok']
    child_row = db.get_subagent_run(child['run_id'])
    assert child_row['input_tokens'] == child_row['output_tokens'] == 0
    assert child_row['stage_metrics']['account_id'] == account
    for error in (main['error_text'], child['error']):
        assert f'已达{expected}费用限额' in error and f'已用 ${limit} / 上限 ${limit}' in error
        assert '可在用量与配额中调整限额' in error
    spent = cp.get_provider_budget_status(db, provider_id)
    assert spent['reason'] == scope and spent['exhausted'] and spent[f'{scope}_remaining_usd'] == 0
    assert (spent['today_cost_usd'] == 0) is (scope == 'total')
    upstream.assert_not_awaited()


def mock_httpx(monkeypatch, upstream):
    client = httpx.AsyncClient
    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **_: client(transport=httpx.MockTransport(upstream)))


@pytest.mark.parametrize('as_child', [False, True])
def test_official_default_model_uses_standard_rates_under_hard_limits(db, tmp_path, monkeypatch, native_account, as_child):
    model = 'gpt-4.1-mini'
    assert MODEL_PRICING_PER_1M[model] == (0.40, 0.10, 1.60)
    setup_provider(db, cp.OFFICIAL_ID, model=model)
    cp.set_provider_budget(db, cp.OFFICIAL_ID, daily_limit_usd=.02, total_limit_usd=.03)
    router = LocalExitProxyRouter(port=0)
    monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'}))
    native_account(cp.OFFICIAL_ID)
    if as_child:
        events = [
            {'type': 'thread.started', 'thread_id': 'thread-fixture'},
            {'type': 'item.completed', 'item': {'id': 'm1', 'type': 'agent_message', 'text': '正常回答'}},
            {'type': 'turn.completed', 'usage': {'input_tokens': 10000, 'cached_input_tokens': 2000, 'output_tokens': 1000}},
        ]
        spawn = asyncio.create_subprocess_exec

        async def fake(*cmd, **kwargs):
            assert '-m' in cmd and cmd[cmd.index('-m') + 1] == model
            assert gb.KEY_ENV in kwargs['env']
            script = 'import sys\nsys.stdin.read()\n' + ''.join(
                f'print({json.dumps(event, ensure_ascii=False)!r}, flush=True)\n' for event in events)
            return await spawn(sys.executable, '-c', script, **kwargs)

        monkeypatch.setattr(asyncio, 'create_subprocess_exec', fake)
        result = asyncio.run(run_harness_subagent(cp.OFFICIAL_ID, '使用默认模型', str(tmp_path), 'plan',
                                                 db=db, exit_router=router))
        assert result['ok']
        row = db.get_subagent_run(result['run_id'])
    else:
        async def run_app_server(**kwargs):
            assert kwargs['model'] == model
            assert gb.KEY_ENV in kwargs['env']
            kwargs['acc'].content = '正常回答'
            kwargs['acc'].record_api_step(input_tokens=10000, cached_tokens=2000, output_tokens=1000, exact_usage=True)
            return kwargs['acc'], 0, ''

        monkeypatch.setattr(cli, 'run_codex_server', run_app_server)
        row = asyncio.run(main_turn(db, tmp_path, 'codex', router))
    assert row['model'] == model
    assert row['status'] == 'done' and row['content'] == '正常回答'
    assert (row['input_tokens'], row['cached_tokens'], row['output_tokens']) == (10000, 2000, 1000)
    assert row['cost_usd'] == pytest.approx(.005)
    budget = cp.get_provider_budget_status(db, cp.OFFICIAL_ID)
    assert (budget['daily_limit_usd'], budget['total_limit_usd']) == (.02, .03)
    assert not budget['exhausted'] and budget['today_cost_usd'] == pytest.approx(.005)
    assert budget['total_cost_usd'] == pytest.approx(.005)


@pytest.mark.parametrize('provider_id', [cp.OFFICIAL_ID, CUSTOM])
@pytest.mark.parametrize('as_child', [False, True])
def test_tool_loop_fuses_and_keeps_partial_reported_usage(db, tmp_path, monkeypatch, provider_id, as_child):
    setup_provider(db, provider_id)
    cp.set_provider_budget(db, provider_id, daily_limit_usd=.041)
    (tmp_path / 'fixture.txt').write_text('读取标记\n', encoding='utf-8')
    requests = []

    def upstream(request):
        requests.append(json.loads(request.content))
        index = len(requests)
        assert index <= 2, '达到限额之后绝不能向上游发送下一步'
        # 第二次请求前，第一步已实报落库，熔断计算不得再把同一轮加一次。
        if index == 2:
            live = cp.get_provider_budget_status(db, provider_id)
            assert live['today_cost_usd'] == pytest.approx(.021)
            assert '读取标记' in request.content.decode()
        args = json.dumps({'path': 'fixture.txt', 'start_line': 1, 'end_line': 1})
        if provider_id == cp.OFFICIAL_ID:
            assert request.url.path == '/v1/responses'
            usage = dict(input_tokens=10000, output_tokens=100, output_tokens_details=dict(reasoning_tokens=30))
            call = dict(type='function_call', id=f'fc_{index}', call_id=f'call_{index}', name='read_file', arguments=args)
            events = [dict(type='response.output_text.delta', delta='部分进展'),
                      dict(type='response.completed', response=dict(output=[call], usage=usage))]
        else:
            assert request.url.path == '/v1/chat/completions'
            tool = dict(index=0, id=f'call_{index}', function=dict(name='read_file', arguments=args))
            events = [dict(choices=[dict(delta=dict(content='部分进展', tool_calls=[tool]))]),
                      dict(usage=dict(prompt_tokens=10000, completion_tokens=100, completion_tokens_details=dict(reasoning_tokens=30)))]
        return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                              text=''.join(f'data: {json.dumps(event)}\n\n' for event in events))

    mock_httpx(monkeypatch, upstream)
    thread_id = db.create_thread(workspace_dir=str(tmp_path))['id']
    message_id = db.add_message(thread_id, 'assistant', '', engine=provider_id, model='gpt-6.2-sol')['id']
    run_id = db.create_subagent_run(thread_id=thread_id, message_id=message_id,
                                   harness=provider_id, model='gpt-6.2-sol')['id'] if as_child else ''
    acc = cli.StreamTurnAccumulator(provider_id)

    def persist(**fields):
        if as_child:
            db.update_subagent_run(run_id, **fields)
        else:
            db.update_message(message_id, **fields)

    def progress():
        stage = acc.build_telemetry(model='gpt-6.2-sol', user_prompt='', final_prompt='', duration_ms=0)
        usage = {key: stage[key] for key in
                 ('input_tokens', 'cached_tokens', 'output_tokens', 'reasoning_tokens', 'cost_usd')}
        persist(stage_metrics=stage, **usage)

    rc, error = asyncio.run(cp.run_openai_chat_agent_turn(
        cp.get_custom_provider(db, provider_id), '', '', '读取文件', str(tmp_path), 'plan',
        None, acc, progress, lambda: False, db=db, billing_run_id=run_id,
        billing_message_id=None if as_child else message_id))
    progress()
    persist(status='error' if rc else 'done', error_text=error, content=acc.content, tool_events=acc.tool_events)
    row = db.get_subagent_run(run_id) if as_child else db.list_messages(thread_id)[-1]
    if as_child:
        (summary,) = db.list_subagent_runs_for_message(thread_id, message_id)
        assert summary['id'] == row['id'] and summary['input_tokens'] == 20000
        assert summary['stage_metrics'] == row['stage_metrics'] and summary['cost_usd'] == row['cost_usd']
    assert len(requests) == 2 and row['status'] == 'error' and '已自动停止' in row['error_text']
    assert '部分进展' in row['content'] and len(row['tool_events']) == 1
    assert (row['input_tokens'], row['output_tokens'], row['reasoning_tokens']) == (20000, 200, 60)
    assert row['stage_metrics']['usage_source'] == 'reported' and len(row['stage_metrics']['api_steps']) == 2
    assert row['cost_usd'] == pytest.approx(.042)
    # 失败轮次仍保留局部用量供排障，但渠道预算与全局统计统一排除 error/failed。
    budget = cp.get_provider_budget_status(db, provider_id)
    assert budget['today_cost_usd'] == 0
    assert budget['today_tokens'] == 0
    totals = db.query_usage_analytics(7)['totals']
    assert totals['total_tokens'] == 0 and totals['cost_usd'] == 0


@pytest.mark.parametrize('as_child', [False, True])
def test_anthropic_stream_usage_stops_real_child_process(db, tmp_path, monkeypatch, native_account, as_child):
    model = 'claude-sonnet-5-5'
    setup_provider(db, CUSTOM, protocol='anthropic', model=model)
    native_account(CUSTOM, 'claude')
    cp.set_provider_budget(db, CUSTOM, total_limit_usd=.022)
    router = LocalExitProxyRouter(port=0)
    monkeypatch.setattr(router, 'before_turn', AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'}))
    lines = [
        {'type':'stream_event', 'event':{'type':'message_start', 'message':{'id':'msg-1', 'model':model, 'usage':{'input_tokens':10000}}}},
        {'type':'stream_event', 'event':{'type':'content_block_delta', 'delta':{'type':'text_delta', 'text':'部分正文'}}},
        {'type':'stream_event', 'event':{'type':'message_delta', 'usage':{'output_tokens':100}}},
        {'type':'stream_event', 'event':{'type':'message_delta', 'usage':{'output_tokens':200}}},
    ]
    sentinel = tmp_path / 'should-not-finish'
    script = 'import time\nfrom pathlib import Path\n'
    script += ''.join(f'print({json.dumps(line, ensure_ascii=False)!r},flush=True)\n' for line in lines)
    script += f'time.sleep(4)\nPath({str(sentinel)!r}).touch()\n'
    monkeypatch.setattr(cli, 'build_cli_command', lambda *a, **k: ([sys.executable, '-c', script], None))
    if as_child:
        result = asyncio.run(run_harness_subagent(CUSTOM, '流式测试', str(tmp_path), 'plan', db=db, exit_router=router))
        row = db.get_subagent_run(result['run_id'])
    else:
        row = asyncio.run(main_turn(db, tmp_path, 'claude', router))
    assert row['status'] == 'error' and '累计费用限额' in row['error_text'] and not sentinel.exists()
    assert row['content'] == '部分正文' and (row['input_tokens'], row['output_tokens']) == (10000, 200)
    assert len(row['stage_metrics']['api_steps']) == 1 and row['cost_usd'] == pytest.approx(.022)


def test_quick_budget_endpoint_and_config_refresh(db, monkeypatch):
    for pid in (cp.OFFICIAL_ID, CUSTOM):
        setup_provider(db, pid, multiplier=1.75)
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    fetch = AsyncMock(return_value=['gpt-6.2-sol'])
    monkeypatch.setattr(cp, 'fetch_remote_models', fetch)
    monkeypatch.setattr('modules.http_routes.fetch_remote_models', fetch)
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *args, **kwargs: [])
    c = TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000))
    for pid in (cp.OFFICIAL_ID, CUSTOM):
        url = f'/api/custom-providers/{pid}/budget'
        res = c.post(url, json=dict(daily_limit_usd='2.50', total_limit_usd=80))
        assert res.status_code == 200 and 'fixture-not-a-real-key' not in res.text
        b = res.json()['budget']
        assert b['daily_limit_usd'] == 2.5 and b['total_limit_usd'] == 80 and b['daily_remaining_usd'] == 2.5
        assert c.post(url, json={'daily_limit_usd': 'NaN'}).status_code == 400
        assert c.post(url, json={'api_key': '不允许改动'}).status_code == 400
    fetch.assert_not_awaited()
    assert c.post('/api/providers/openai-official', json={}).status_code == 200
    assert cp.official_provider(db)['daily_limit_usd'] == 2.5
    res = c.post('/api/custom-providers/fetch-models', json={'provider_id': CUSTOM})
    assert res.status_code == 200
    p = cp.get_custom_provider(db, CUSTOM)
    assert (p['daily_limit_usd'], p['total_limit_usd'], p['cost_multiplier']) == (2.5, 80, 1.75)
    custom_edit = dict(id=CUSTOM, base_url=p['base_url'], models=['gpt-6.2-sol'], daily_limit_usd=None)
    assert c.post('/api/custom-providers', json=custom_edit).status_code == 200
    p = cp.get_custom_provider(db, CUSTOM)
    assert p['daily_limit_usd'] is None and p['total_limit_usd'] == 80
    for pid in (cp.OFFICIAL_ID, CUSTOM):
        res = c.post(f'/api/custom-providers/{pid}/budget', json=dict(daily_limit_usd=0, total_limit_usd=''))
        assert res.status_code == 200 and not res.json()['budget']['exhausted']
        p = cp.get_custom_provider(db, pid)
        assert p['api_key'] == 'fixture-not-a-real-key' and p['daily_limit_usd'] is p['total_limit_usd'] is None
    assert c.post('/api/custom-providers/custom_missing/budget', json={}).status_code == 404


@pytest.mark.parametrize('value', [None, '', '   ', 'now', ' NOW ', 123.5, '123.5', '2026-12-06T23:00',
                                   '2026-12-06T23:00:00+08:00', '2026-12-06 23:00', '2026-12-06T15:00:00Z'])
def test_normalize_total_limit_since_valid(value, monkeypatch):
    monkeypatch.setattr(cp.time, 'time', lambda: 1800000000.0)
    expected = 1800000000.0 if isinstance(value, str) and value.strip().lower() == 'now' else None
    if expected is None and value not in (None, '', '   '):
        expected = dt.datetime(2026, 12, 6, 15, 0, tzinfo=dt.timezone.utc).timestamp()
        if value in (123.5, '123.5'):
            expected = 123.5
    assert cp._normalize_since(value) == expected


def test_normalize_total_limit_since_without_offset_uses_utc(monkeypatch):
    monkeypatch.setenv('HUB_TIMEZONE', 'UTC')
    assert cp._normalize_since('2026-12-06T23:00') == dt.datetime(
        2026, 12, 6, 23, 0, tzinfo=dt.timezone.utc).timestamp()
    # 显式带偏移的起算时间不受应用时区影响。
    assert cp._normalize_since('2026-12-06T23:00:00+08:00') == dt.datetime(
        2026, 12, 6, 15, 0, tzinfo=dt.timezone.utc).timestamp()


@pytest.mark.parametrize('value', ['bad-date', True, False, -5, 0, '0', 'NaN', 'inf', float('nan'),
                                   float('inf'), [], {}, '2026-13-06T23:00'])
def test_normalize_total_limit_since_invalid(value):
    with pytest.raises(ValueError, match='^累计限额起算时间格式不合法$'):
        cp._normalize_since(value)


def insert_exact_spend(db, thread_id, provider_id, *, at, cost, tokens):
    # 未知费率模型沿用落库费用，便于精确验证不同起算时间的汇总边界。
    msg = insert_billed_message(db, thread_id, provider_id, 'budget-fixture-model',
                                at=at, inputs=0, outputs=tokens)
    db.update_message(msg['id'], cost_usd=cost)


@pytest.mark.parametrize('provider_id', [cp.OFFICIAL_ID, CUSTOM])
def test_total_limit_since_now_preserves_history_and_stops_on_new_spend(db, monkeypatch, provider_id):
    setup_provider(db, provider_id)
    now = 1800000000.0
    monkeypatch.setattr(cp.time, 'time', lambda: now)
    thread = db.create_thread()['id']
    insert_exact_spend(db, thread, provider_id, at=now - 3600, cost=.012, tokens=100)
    assert cp.set_provider_budget(db, provider_id, total_limit_usd=.02, total_limit_since='now')
    provider = cp.get_custom_provider(db, provider_id)
    assert provider['total_limit_since'] == now
    status = cp.get_provider_budget_status(db, provider_id)
    assert status['total_cost_usd'] == pytest.approx(.012)
    assert status['total_tokens'] == 100
    assert status['total_budget_cost_usd'] == 0 and status['total_budget_tokens'] == 0
    assert status['total_remaining_usd'] == pytest.approx(.02) and status['total_used_pct'] == 0
    assert not status['exhausted'] and cp.provider_budget_error(db, provider_id) == ''
    # 起算点到达后，当前消费才计入预算口径；历史总额始终保留。
    pending = cp.get_provider_budget_status(db, provider_id, extra_cost_usd=.02)
    assert pending['total_cost_usd'] == pytest.approx(.032)
    assert pending['total_budget_cost_usd'] == pytest.approx(.02)
    assert pending['exhausted'] and pending['reason'] == 'total' and pending['total_remaining_usd'] == 0
    insert_exact_spend(db, thread, provider_id, at=now, cost=.008, tokens=200)
    blocked = cp.get_provider_budget_status(db, provider_id)
    assert blocked['total_cost_usd'] == pytest.approx(.02)
    assert blocked['total_budget_cost_usd'] == pytest.approx(.008)
    blocked = cp.get_provider_budget_status(db, provider_id, extra_cost_usd=.012)
    assert blocked['total_budget_cost_usd'] == pytest.approx(.02) and blocked['reason'] == 'total'
    error = cp.provider_budget_error(db, provider_id, acc=type('Usage', (), {
        'detected_model': '', 'model': '', 'model_usage': {}, 'cost_usd': .012})())
    assert '累计费用限额' in error and '已用 $0.02 / 上限 $0.02' in error
    assert '自 2027-01-15 16:00 起' in error and '可在用量与配额中调整限额' in error


def test_utc_daily_usage_and_provider_spend_split(db, monkeypatch):
    monkeypatch.setenv('HUB_TIMEZONE', 'UTC')
    now = dt.datetime(2026, 1, 5, 12, 0, tzinfo=dt.timezone.utc)
    real_datetime = dt.datetime

    class FrozenDateTime(real_datetime):
        @classmethod
        def now(cls, tz=None):
            return real_datetime.fromtimestamp(now.timestamp(), tz)

    # 只冻结数据库模块看到的当前时间，避免跨时区执行时的日期漂移。
    monkeypatch.setattr('modules.db.datetime.datetime', FrozenDateTime)
    thread_id = db.create_thread()['id']
    for at, cost, tokens in [
        (dt.datetime(2026, 1, 4, 12, 0, tzinfo=dt.timezone.utc), .01, 10),
        (dt.datetime(2026, 1, 4, 23, 30, tzinfo=dt.timezone.utc), .02, 20),
        (dt.datetime(2026, 1, 5, 1, 30, tzinfo=dt.timezone.utc), .03, 30),
    ]:
        insert_exact_spend(db, thread_id, CUSTOM, at=at.timestamp(), cost=cost, tokens=tokens)

    spend = db.query_provider_spend(CUSTOM)
    assert spend['total_cost_usd'] == pytest.approx(.06)
    assert spend['today_cost_usd'] == pytest.approx(.03)
    assert spend['today_tokens'] == 30
    analytics = db.query_usage_analytics(2)
    assert analytics['totals']['today_tokens'] == 30
    daily = {row['date']: row for row in analytics['daily']}
    assert daily['01-05']['cost_usd'] == pytest.approx(.03) and daily['01-05']['turns'] == 1
    assert daily['01-04']['cost_usd'] == pytest.approx(.03) and daily['01-04']['turns'] == 2


@pytest.mark.parametrize('provider_id', [cp.OFFICIAL_ID, CUSTOM])
@pytest.mark.parametrize('since_kind', ['unix', 'iso', 'space', 'offset'])
def test_total_limit_since_counts_only_records_at_or_after_start(db, provider_id, since_kind):
    setup_provider(db, provider_id)
    start = dt.datetime(2026, 12, 6, 15, 0, tzinfo=dt.timezone.utc).timestamp()
    since = {'unix': start, 'iso': '2026-12-06T23:00', 'space': '2026-12-06 23:00',
             'offset': '2026-12-06T23:00:00+08:00'}[since_kind]
    thread = db.create_thread()['id']
    for offset, cost, tokens in [(-10, .01, 10), (0, .02, 20), (10, .03, 30)]:
        insert_exact_spend(db, thread, provider_id, at=start + offset, cost=cost, tokens=tokens)
    cp.set_provider_budget(db, provider_id, total_limit_usd=1, total_limit_since=since)
    status = cp.get_provider_budget_status(db, provider_id)
    assert status['total_limit_since'] == start
    assert status['total_cost_usd'] == pytest.approx(.06) and status['total_tokens'] == 60
    assert status['total_budget_cost_usd'] == pytest.approx(.05) and status['total_budget_tokens'] == 50
    assert status['total_remaining_usd'] == pytest.approx(.95) and status['total_used_pct'] == pytest.approx(5)
    # 直接查询同样保留历史总额，未来起算点不提前计入当前消费。
    spend = db.query_provider_spend(provider_id, total_since=start)
    assert spend['total_cost_usd'] == pytest.approx(.06) and spend['total_budget_cost_usd'] == pytest.approx(.05)
    cp.set_provider_budget(db, provider_id, total_limit_since=time.time() + 20)
    future = cp.get_provider_budget_status(db, provider_id, extra_cost_usd=.5)
    assert future['total_budget_cost_usd'] == 0 and future['total_budget_tokens'] == 0
    assert future['total_cost_usd'] == pytest.approx(.56) and future['total_remaining_usd'] == pytest.approx(1)
    assert not future['exhausted']


@pytest.mark.parametrize('provider_id', [cp.OFFICIAL_ID, CUSTOM])
def test_total_limit_amount_edits_preserve_since_and_cancellation_clears_it(db, provider_id):
    setup_provider(db, provider_id)
    start = dt.datetime(2026, 12, 6, 15, tzinfo=dt.timezone.utc).timestamp()
    cp.set_provider_budget(db, provider_id, total_limit_usd=1, total_limit_since=start)
    cp.set_provider_budget(db, provider_id, total_limit_usd=2)
    assert cp.get_custom_provider(db, provider_id)['total_limit_since'] == start
    for cancel in (None, 0, ''):
        cp.set_provider_budget(db, provider_id, total_limit_usd=1, total_limit_since=start)
        cp.set_provider_budget(db, provider_id, total_limit_usd=cancel)
        provider = cp.get_custom_provider(db, provider_id)
        assert provider['total_limit_usd'] is None and provider['total_limit_since'] is None
        status = cp.get_provider_budget_status(db, provider_id)
        assert status['total_budget_cost_usd'] == status['total_cost_usd']
        assert status['total_budget_tokens'] == status['total_tokens']
    # 旧配置中的起算时间损坏时按全部历史容错，不阻断预算查询。
    row = db.get_setting(cp.OFFICIAL_SETTING if provider_id == cp.OFFICIAL_ID else cp.CUSTOM_PROVIDERS_KEY)
    rows = [row] if provider_id == cp.OFFICIAL_ID else row
    rows[0]['total_limit_since'] = 'bad-date'
    db.set_setting(cp.OFFICIAL_SETTING if provider_id == cp.OFFICIAL_ID else cp.CUSTOM_PROVIDERS_KEY,
                   rows[0] if provider_id == cp.OFFICIAL_ID else rows)
    assert cp.get_custom_provider(db, provider_id)['total_limit_since'] is None


@pytest.mark.parametrize('provider_id', [cp.OFFICIAL_ID, CUSTOM])
@pytest.mark.parametrize('reset', [None, ''])
def test_total_limit_since_none_or_blank_restores_all_history(db, provider_id, reset):
    setup_provider(db, provider_id)
    start = dt.datetime(2026, 12, 6, 15, tzinfo=dt.timezone.utc).timestamp()
    thread = db.create_thread()['id']
    insert_exact_spend(db, thread, provider_id, at=start - 10, cost=.01, tokens=10)
    insert_exact_spend(db, thread, provider_id, at=start + 10, cost=.02, tokens=20)
    cp.set_provider_budget(db, provider_id, total_limit_usd=1, total_limit_since=start)
    assert cp.get_provider_budget_status(db, provider_id)['total_budget_cost_usd'] == pytest.approx(.02)
    cp.set_provider_budget(db, provider_id, total_limit_since=reset)
    status = cp.get_provider_budget_status(db, provider_id)
    assert cp.get_custom_provider(db, provider_id)['total_limit_since'] is None
    assert status['total_budget_cost_usd'] == pytest.approx(.03) and status['total_budget_tokens'] == 30


@pytest.mark.parametrize('value', ['bad-date', True, -5, 'NaN'])
def test_invalid_total_limit_since_rejected_by_all_provider_routes(db, monkeypatch, value):
    for pid in (cp.OFFICIAL_ID, CUSTOM):
        setup_provider(db, pid)
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *args, **kwargs: [])
    c = TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000))
    payload = dict(name='测试独立 API', base_url='https://example.test/v1', api_key='fixture-not-a-real-key',
                   models=['gpt-6.2-sol'], total_limit_usd=1, total_limit_since=value)
    for url, body in [
        ('/api/providers/openai-official', {'total_limit_usd': 1, 'total_limit_since': value}),
        ('/api/custom-providers', payload),
        (f'/api/custom-providers/{CUSTOM}/budget', {'total_limit_since': value}),
        (f'/api/custom-providers/{cp.OFFICIAL_ID}/budget', {'total_limit_since': value}),
    ]:
        res = c.post(url, json=body)
        assert res.status_code == 400 and '累计限额起算时间格式不合法' in res.text
    # 未知字段仍严格拒绝，起算时间不能绕过路由白名单。
    for url in ['/api/providers/openai-official', '/api/custom-providers', f'/api/custom-providers/{CUSTOM}/budget']:
        body = dict(payload, total_limit_since=None, unknown_field=1) if url == '/api/custom-providers' else {'unknown_field': 1}
        res = c.post(url, json=body)
        assert res.status_code == 400 and 'detail' in res.json()
    for pid in (cp.OFFICIAL_ID, CUSTOM):
        assert cp.get_custom_provider(db, pid)['total_limit_since'] is None


@pytest.mark.parametrize('provider_id', [cp.OFFICIAL_ID, CUSTOM])
def test_provider_routes_accept_and_return_total_limit_since(db, monkeypatch, provider_id):
    setup_provider(db, provider_id)
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    monkeypatch.setattr(runner, 'inspect_engines_status', AsyncMock(return_value=[]))
    fetch = AsyncMock(return_value=['gpt-6.2-sol'])
    monkeypatch.setattr(cp, 'fetch_remote_models', fetch)
    monkeypatch.setattr('modules.http_routes.fetch_remote_models', fetch)
    monkeypatch.setattr(cp.socket, 'getaddrinfo', lambda *args, **kwargs: [])
    c = TestClient(build_api_app(db, router, runner), client=('127.0.0.1', 50000))
    start = dt.datetime(2026, 12, 6, 15, tzinfo=dt.timezone.utc).timestamp()
    if provider_id == cp.OFFICIAL_ID:
        res = c.post('/api/providers/openai-official', json={'total_limit_usd': 1, 'total_limit_since': start})
    else:
        res = c.post('/api/custom-providers', json=dict(id=CUSTOM, name='测试独立 API',
            base_url='https://example.test/v1', models=['gpt-6.2-sol'], total_limit_usd=1, total_limit_since=start))
    assert res.status_code == 200
    saved = next(p for p in res.json()['custom_providers'] if p['id'] == provider_id)
    assert saved['total_limit_since'] == saved['budget']['total_limit_since'] == start
    res = c.post(f'/api/custom-providers/{provider_id}/budget', json={'total_limit_usd': 2})
    assert res.status_code == 200 and res.json()['budget']['total_limit_since'] == start
