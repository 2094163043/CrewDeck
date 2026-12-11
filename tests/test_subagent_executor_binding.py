import asyncio
import json
import os
import sys
from unittest.mock import AsyncMock

import httpx
import pytest

from modules import cli_runners as cli, custom_providers as cp, subagent_harness as harness
from modules import gateway_bridge as gb, engine_accounts as ea
from modules.config import ENGINE_SPECS
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.turn_control import channel_cli_preference

FAKE_KEY = 'fixture-not-a-real-key'
PID = 'custom_binding_fixture'
CODEX_EVENTS = [
    {'type': 'thread.started', 'thread_id': 'thread-fixture'},
    {'type': 'item.completed', 'item': {'id': 'm1', 'type': 'agent_message', 'text': '完成修改'}},
    {'type': 'turn.completed', 'usage': {'input_tokens': 10000, 'cached_input_tokens': 2000, 'output_tokens': 1000}},
]


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_DEFAULT_SUBAGENT', 'TAILAI_PARENT_', 'TAILAI_SUBAGENT_',
                           'TAILAI_THREAD_', 'TAILAI_MESSAGE_')):
            monkeypatch.delenv(key)


@pytest.fixture
def db(tmp_path):
    store = HubDatabase(tmp_path / 'isolated-hub.db')
    yield store
    store.close()


@pytest.fixture
def home(tmp_path, monkeypatch):
    path = tmp_path / 'home'
    (path / '.agents').mkdir(parents=True)
    (path / '.agents' / 'AGENTS.md').write_text('# 全局规则\n', encoding='utf-8')
    monkeypatch.setattr(harness.cli, 'get_runner_user_env',
                        lambda: ({'HOME': str(path), 'OPENAI_API_KEY': 'ambient-should-be-dropped',
                                  'PATH': os.environ['PATH']}, None))
    monkeypatch.setattr(ea, "ROOT", path / ".accounts")
    monkeypatch.setattr(harness, "HOME_DIR", path)
    monkeypatch.setattr(gb, "HOME_DIR", path)
    return path


@pytest.fixture
def router(monkeypatch):
    value = LocalExitProxyRouter(port=0)
    monkeypatch.setattr(value, 'before_turn', AsyncMock(return_value={'ok': True, 'ip': '127.0.0.1'}))
    return value


def setup_provider(db, *, models, default_model):
    db.set_setting(cp.CUSTOM_PROVIDERS_KEY, [dict(
        id=PID, name='绑定测试渠道', base_url='https://example.test/v1', api_key=FAKE_KEY,
        protocol='openai', default_exit='direct', models=list(models), default_model=default_model)])
    return PID


_REAL_SPAWN = asyncio.create_subprocess_exec


def fake_codex(monkeypatch, captured, events=None):
    async def run(*cmd, **kwargs):
        captured.append((list(cmd), kwargs['env']))
        script = 'import sys\nsys.stdin.read()\n' + ''.join(
            f'print({json.dumps(event, ensure_ascii=False)!r}, flush=True)\n' for event in (events or CODEX_EVENTS))
        return await _REAL_SPAWN(sys.executable, '-c', script, **kwargs)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', run)
    return captured


def test_channel_cli_preference():
    assert channel_cli_preference('anthropic', 'claude-sonnet') == 'claude'
    assert channel_cli_preference('openai', 'gpt-6.2-sol') == 'codex'
    assert channel_cli_preference('responses', 'deepseek-v4') == 'codex'
    assert channel_cli_preference('openai', 'vendor/gpt-5') == 'codex'
    assert channel_cli_preference('openai', 'deepseek-v4') == 'pi'
    with pytest.raises(ValueError, match='不支持的子代理协议'):
        channel_cli_preference('weird', 'gpt-6.2-sol')


def test_openai_channel_gpt_child_runs_codex_cli(db, home, router, monkeypatch, tmp_path):
    pid = setup_provider(db, models=['gpt-6.2-sol'], default_model='gpt-6.2-sol')
    upstream = AsyncMock(side_effect=AssertionError('gpt 子代理不得走进程内 HTTP 循环'))
    monkeypatch.setattr(cp, 'run_openai_chat_agent_turn', upstream)
    account = gb.bind_cli(db, dict(engine='codex', provider_id=pid))
    captured = fake_codex(monkeypatch, [])
    result = asyncio.run(harness.run_harness_subagent(pid, '检查文件', str(tmp_path), 'plan', db=db, exit_router=router))
    assert result['ok'], result['error']
    assert result['executor'] == 'codex-cli' and '完成' in result['content']
    upstream.assert_not_awaited()

    cmd, env = captured[0]
    assert cmd[0] == ENGINE_SPECS['codex']['binary'] and cmd[1] == 'exec'
    assert '-m' in cmd and cmd[cmd.index('-m') + 1] == 'gpt-6.2-sol'
    assert all(FAKE_KEY not in item for item in cmd)
    assert env[gb.KEY_ENV] == FAKE_KEY and 'OPENAI_API_KEY' not in env
    assert env['CODEX_HOME'] == str(ea.home('codex', account, home) / '.codex')

    row = db.get_subagent_run(result['run_id'])
    assert row['harness'] == 'codex' and '绑定测试渠道' in row['harness_name']
    assert row['stage_metrics']['executor'] == 'codex-cli'
    assert (row['input_tokens'], row['cached_tokens'], row['output_tokens']) == (10000, 2000, 1000)
    assert row['cost_usd'] > 0
    assert cp.get_provider_budget_status(db, pid)['today_cost_usd'] == pytest.approx(row['cost_usd'])

    captured.clear()
    resumed = asyncio.run(harness.run_harness_subagent(pid, '继续', str(tmp_path), 'plan', db=db,
                                                      exit_router=router, resume_run_id=result['run_id']))
    assert resumed['ok'], resumed['error']
    cmd, env2 = captured[0]
    assert 'resume' in cmd and 'thread-fixture' in cmd and '--skip-git-repo-check' in cmd
    assert env2['CODEX_HOME'] == str(ea.home('codex', account, home) / '.codex')


def test_resumed_codex_child_bills_only_current_turn(db, home, router, monkeypatch, tmp_path):
    """续跑时 turn.completed 给的是会话累计值，必须扣掉本轮之前的累计。"""
    pid = setup_provider(db, models=['gpt-6.2-sol'], default_model='gpt-6.2-sol')
    account = gb.bind_cli(db, dict(engine='codex', provider_id=pid))
    captured = fake_codex(monkeypatch, [])
    first = asyncio.run(harness.run_harness_subagent(pid, '检查文件', str(tmp_path), 'plan', db=db, exit_router=router))
    assert first['ok'], first['error']

    # 续跑前 rollout 只含首轮累计；本轮 stdout 报会话累计 20000/4000/2000。
    sessions = ea.home('codex', account, home) / '.codex' / 'sessions' / '2026' / '12' / '04'
    sessions.mkdir(parents=True, exist_ok=True)
    (sessions / 'rollout-2026-12-04T00-00-00-thread-fixture.jsonl').write_text(
        json.dumps({'type': 'event_msg', 'payload': {'type': 'token_count', 'info': {'total_token_usage': {
            'input_tokens': 10000, 'cached_input_tokens': 2000, 'output_tokens': 1000, 'reasoning_output_tokens': 0}}}},
            ensure_ascii=False) + '\n', encoding='utf-8')
    captured.clear()
    fake_codex(monkeypatch, captured, events=[
        {'type': 'thread.started', 'thread_id': 'thread-fixture'},
        {'type': 'item.completed', 'item': {'id': 'm1', 'type': 'agent_message', 'text': '完成修改'}},
        {'type': 'turn.completed', 'usage': {'input_tokens': 20000, 'cached_input_tokens': 4000, 'output_tokens': 2000}},
    ])
    resumed = asyncio.run(harness.run_harness_subagent(pid, '继续', str(tmp_path), 'plan', db=db,
                                                      exit_router=router, resume_run_id=first['run_id']))
    assert resumed['ok'], resumed['error']
    row = db.get_subagent_run(resumed['run_id'])
    assert (row['input_tokens'], row['cached_tokens'], row['output_tokens']) == (10000, 2000, 1000)


def test_unbound_non_gpt_channel_is_rejected(db, home, router, monkeypatch, tmp_path):
    pid = setup_provider(db, models=['deepseek-v4'], default_model='deepseek-v4')
    upstream = AsyncMock(return_value=(0, ''))
    monkeypatch.setattr(cp, 'run_openai_chat_agent_turn', upstream)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=AssertionError('不得启动子进程')))
    result = asyncio.run(harness.run_harness_subagent(pid, '检查文件', str(tmp_path), 'plan', db=db, exit_router=router))
    assert not result['ok'] and '尚未挂载' in result['error']
    upstream.assert_not_awaited()


def test_model_outside_channel_models_is_rejected(db, home, router, monkeypatch, tmp_path):
    pid = setup_provider(db, models=['gpt-6.2-sol'], default_model='gpt-6.2-sol')
    gb.bind_cli(db, dict(engine='codex', provider_id=pid))
    upstream = AsyncMock(side_effect=AssertionError('不得调用上游'))
    monkeypatch.setattr(cp, 'run_openai_chat_agent_turn', upstream)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=AssertionError('不得启动子进程')))
    result = asyncio.run(harness.run_harness_subagent(pid, '检查文件', str(tmp_path), 'plan', model='gpt-unknown',
                                                     db=db, exit_router=router))
    assert not result['ok'] and '不在此账号绑定的渠道目录' in result['error']
    upstream.assert_not_awaited()


def test_invalid_default_subagent_is_not_replaced(db, home, router, monkeypatch, tmp_path):
    db.set_setting('ui_prefs', {'default_subagent': 'custom_deleted'})
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=AssertionError('不得启动子进程')))
    result = asyncio.run(harness.run_harness_subagent('', '任务', str(tmp_path), 'plan', db=db, exit_router=router))
    assert not result['ok'] and '默认子代理「custom_deleted」无效' in result['error']
    assert harness.resolve_default_subagent(db=db) == 'codex'
    with pytest.raises(ValueError):
        harness.resolve_default_subagent(db=db, strict=True)
    prefix = cli.build_subagent_prompt_prefix('delegate', '', '测试')
    assert '--harness' not in prefix and '默认子代理无效' in prefix


def test_web_prefs_keep_deleted_channel_instead_of_codex(db, monkeypatch, tmp_path):
    """网页读写偏好都不得把失效渠道静默换成 codex，派单入口要显式报错。"""
    from fastapi.testclient import TestClient
    from modules.cli_runners import ThreadRunManager
    from modules.http_routes import build_api_app

    pid = setup_provider(db, models=['gpt-6.2-sol'], default_model='gpt-6.2-sol')
    cp.delete_custom_provider(db, pid)
    client = TestClient(build_api_app(db, router := LocalExitProxyRouter(port=0), ThreadRunManager(db, router)),
                       client=('127.0.0.1', 1234))
    headers = {'X-Real-IP': "100." + "125.125.108"}
    saved = client.post('/api/ui-prefs', headers=headers, json={'default_subagent': pid}).json()['ui_prefs']
    assert saved['default_subagent'] == pid
    assert client.get('/api/ui-prefs', headers=headers).json()['ui_prefs']['default_subagent'] == pid
    assert db.get_setting('ui_prefs')['default_subagent'] == pid
    with pytest.raises(ValueError):
        harness.resolve_default_subagent_config(db, strict=True)


def test_run_subagent_harness_enum_is_a_copy(db, home, monkeypatch, tmp_path):
    pid = setup_provider(db, models=['deepseek-v4'], default_model='deepseek-v4')
    captured = {}

    def handler(request):
        captured['tools'] = json.loads(request.content)['tools']
        return httpx.Response(200, json={'choices': [{'message': {'content': '完成'}}]})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    monkeypatch.setattr(cp.httpx, 'AsyncClient', lambda **kwargs: client)
    rc, _ = asyncio.run(cp.run_openai_chat_agent_turn(
        {'protocol': 'openai', 'base_url': 'https://example.test', 'api_key': ''}, 'deepseek-v4', '', '检查',
        str(tmp_path), 'plan', None, cli.StreamTurnAccumulator('custom'), lambda: None, lambda: False,
        db=db, default_subagent='codex'))
    assert rc == 0
    tool = next(item['function'] for item in captured['tools'] if item['function']['name'] == 'run_subagent')
    expected = sorted({name for names in harness.ALIASES.values() for name in names} | {pid})
    assert tool['parameters']['properties']['harness']['enum'] == expected
    original = next(item['function'] for item in cp.OPENAI_AGENT_TOOLS_WRITE if item['function']['name'] == 'run_subagent')
    assert 'enum' not in original['parameters']['properties']['harness']
