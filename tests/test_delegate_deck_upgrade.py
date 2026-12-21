import asyncio
import json
import os
import re
import subprocess
import time
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi.testclient import TestClient

from modules import custom_providers as providers, engine_accounts as ea, gateway_bridge as gb, subagent_harness as harness, subagent_snapshot as snapshot, usage_core
from modules.cli_runners import StreamTurnAccumulator, ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture
def work(tmp_path):
    path = tmp_path / 'workspace'
    path.mkdir()
    return path


@pytest.fixture
def db(tmp_path, monkeypatch):
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_DEFAULT_SUBAGENT', 'TAILAI_PARENT_', 'TAILAI_DELEGATE_', 'TAILAI_SUBAGENT_')):
            monkeypatch.delenv(key)
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'oracle_sg')
    monkeypatch.delenv('HUB_ACCESS_MODE', raising=False)
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(ea, 'HOME_DIR', home)
    monkeypatch.setattr(ea, 'ROOT', home / '.engine-accounts')
    monkeypatch.setattr(gb, 'HOME_DIR', home)
    monkeypatch.setattr(harness, 'HOME_DIR', home)
    monkeypatch.setattr(usage_core, '_get_tailai_home', lambda: home)
    monkeypatch.setattr(harness.cli, 'get_runner_user_env', lambda: ({'HOME': str(home)}, None))
    with closing(HubDatabase(tmp_path / 'data/hub.db')) as database:
        monkeypatch.setattr(harness, 'DB_PATH', database.db_path)
        yield database


@pytest.fixture
def native(monkeypatch, work):
    # 保留真实命令构建、事件解析与快照，只替换子进程边界。
    writes = {}

    async def spawn(*cmd, cwd, **options):
        assert Path(cwd) == work
        for path, text in writes.items():
            (work / path).write_text(text)
        stdout = asyncio.StreamReader()
        stdout.feed_data(b'{"type":"thread.started","thread_id":"session-1"}\n')
        stdout.feed_eof()
        return SimpleNamespace(stdin=Mock(drain=AsyncMock()), stdout=stdout, wait=AsyncMock(return_value=0), returncode=0)

    process = AsyncMock(side_effect=spawn)
    build = Mock(wraps=harness.cli.build_cli_command)
    monkeypatch.setattr(asyncio, 'create_subprocess_exec', process)
    monkeypatch.setattr(harness.cli, 'build_cli_command', build)
    return SimpleNamespace(build=build, process=process, writes=writes)


def run(db, work, engine='', task='核验文件', **kwargs):
    # 旧用例断言子代理直接写入主工作区，需显式关闭默认的并行隔离沙箱。
    kwargs.setdefault('isolation_mode', 'off')
    return asyncio.run(harness.run_harness_subagent(engine, task, str(work), db=db, subagent_depth=0, **kwargs))


@pytest.mark.parametrize(('engine', 'top'), [('codex', 'xhigh'), ('claude', 'max'), ('glm', 'max')])
def test_native_resume_and_breaker(db, work, native, engine, top):
    if engine == 'glm':
        db.set_setting(providers.GLM_CONFIG_KEY, {'api_key': 'test'})
    options = dict(effort='medium', allowed_paths=['a.txt'])
    for index, effort in enumerate(('medium', 'high', top), 1):
        result = run(db, work, engine if index == 1 else '', **options)
        assert result['ok'], result
        assert (result['round_index'], result['effort'], result['max_rounds']) == (index, effort, 3)
        record = db.get_subagent_run(result['run_id'], include_internal=True)
        assert record['engine_session_id'] == 'session-1'
        assert (record['round_index'], record['effort'], record['allowed_paths']) == (index, effort, ['a.txt'])
        call = native.build.call_args
        assert call.args[4] == effort and 'a.txt' in call.args[1]
        assert call.kwargs.get('resume_session_id') == ('session-1' if index > 1 else None)
        options = dict(resume_run_id=result['run_id'])
    assert native.process.await_count == 3
    native.process.reset_mock()
    blocked = run(db, work, **options)
    assert blocked['ok'] is False and blocked['status'] == 'need_human'
    native.process.assert_not_called()


def test_resume_inherited_default_without_registered_accounts(db, work, native):
    assert ea.accounts(db, 'codex')['items'] == []
    assert harness.resolve_account(db, 'codex', ea.DEFAULT, allow_initial_default=True) == ea.DEFAULT
    with pytest.raises(ValueError, match='找不到指定的子代理账号'):
        harness.resolve_account(db, 'codex', ea.DEFAULT)

    initial = run(db, work, 'codex')
    assert initial['ok'], initial
    assert db.get_subagent_run(initial['run_id'])['stage_metrics']['account_id'] == ea.DEFAULT

    resumed = run(db, work, resume_run_id=initial['run_id'])
    assert resumed['ok'], resumed
    assert db.get_subagent_run(resumed['run_id'])['stage_metrics']['account_id'] == ea.DEFAULT
    assert native.build.call_args.kwargs.get('resume_session_id') == 'session-1'
    assert ea.accounts(db, 'codex')['items'] == []

    calls = native.process.await_count
    for account in (ea.DEFAULT, 'missing-account'):
        rejected = run(db, work, resume_run_id=initial['run_id'], account=account)
        assert rejected['ok'] is False and '找不到指定的子代理账号' in rejected['error']
    assert native.process.await_count == calls


def mock_http(monkeypatch, handler):
    factory = httpx.AsyncClient
    monkeypatch.setattr(providers.httpx, 'AsyncClient', lambda **kwargs: factory(transport=httpx.MockTransport(handler)))


def reply(protocol, *, text=None, tool=None, args=None, call_id='call'):
    if tool:
        fn = dict(name=tool, arguments=json.dumps(args))
        message = dict(tool_calls=[dict(id=call_id, type='function', function=fn)])
        event = dict(type='response.output_item.done', item=dict(type='function_call', call_id=call_id, **fn))
    else:
        message = dict(content=text)
        event = dict(type='response.output_text.delta', delta=text)
    if protocol == 'openai':
        return httpx.Response(200, json=dict(choices=[dict(message=message)]))
    events = [event, dict(type='response.completed', response={})]
    return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                          text=''.join('data: ' + json.dumps(item) + '\n\n' for item in events))


@pytest.mark.parametrize('protocol', ['openai', 'responses'])
def test_custom_resume_request(db, work, monkeypatch, protocol):
    history = []

    def handler(request):
        body = json.loads(request.content)
        history.append(body.get('messages', body.get('input')))
        return reply(protocol, text='首轮回复' if len(history) == 1 else '返工完成')

    mock_http(monkeypatch, handler)
    engine = providers.upsert_custom_provider(db, '测试渠道', 'https://93.184.216.34', 'test', protocol,
                                              models=['test-model'], default_model='test-model')['id']
    provider = providers.get_custom_provider(db, engine)
    context = []
    for task in ('首轮任务', '返工任务'):
        acc = harness.cli.StreamTurnAccumulator(engine)
        rc, error = asyncio.run(providers.run_openai_chat_agent_turn(
            provider, '', '', task, str(work), 'plan', None, acc, lambda: None, lambda: False,
            db=db, prior_context=context))
        assert rc == 0, error
        context.extend([dict(role='user', content=task), dict(role='assistant', content=acc.content)])
    assert len(history) == 2
    prompt = [{'type': 'input_text', 'text': '返工任务'}] if protocol == 'responses' else '返工任务'
    assert [(m['role'], m['content']) for m in history[1][-3:]] == [
        ('user', '首轮任务'), ('assistant', '首轮回复'), ('user', prompt)]


@pytest.mark.parametrize('protocol', ['openai', 'responses'])
def test_delegate_inspects_non_git_child(db, work, native, monkeypatch, protocol):
    (work / 'a.txt').write_text('before\n')
    native.writes.update({'a.txt': 'after\n', 'b.txt': 'other-file\n'})
    requests = []
    child_id = None

    def handler(request):
        nonlocal child_id
        body = json.loads(request.content)
        last = body.get('messages', body.get('input'))[-1]
        output = last.get('output', last.get('content'))
        requests.append(output)
        if len(requests) == 1:
            return reply(protocol, tool='run_subagent', args={'harness': 'codex', 'task': '修改文件'})
        if len(requests) == 2:
            child_id = re.search(r'会话：(sa_\w+)', output)[1]
            return reply(protocol, text='尝试跳过核验')
        if len(requests) == 3:
            assert '尚未调用' in output
            return reply(protocol, tool='inspect_diff', args={'run_id': child_id, 'path': 'a.txt'}, call_id='inspect')
        assert len(requests) == 4 and '-before\n+after' in output and 'other-file' not in output
        return reply(protocol, text='审查结论：通过')

    mock_http(monkeypatch, handler)
    acc = StreamTurnAccumulator('custom')
    result = asyncio.run(providers.run_openai_chat_agent_turn(
        dict(protocol=protocol, base_url='https://example.test', api_key='test'), 'test-model', '', '主审核验',
        str(work), 'delegate', None, acc, lambda: None, lambda: False, db=db, subagent_depth=0,
        subagent_isolation_mode='off'))
    assert result == (0, '') and len(requests) == 4 and acc.content == '审查结论：通过'
    # 使用真实只读入口，并让新解释器仅能定位本例的临时库。
    script = Path(__file__).resolve().parents[1] / 'bin/tailai-subagent'
    cli = subprocess.run([script, '--inspect', child_id, '--file', 'a.txt'], cwd=work,
                         env=dict(os.environ, HUB_APP_ROOT=str(db.db_path.parent.parent)),
                         capture_output=True, text=True, check=True, timeout=15)
    assert cli.stdout.strip() == requests[-1].strip()


def test_two_slot_routing(db, work, native):
    db.set_setting('ui_prefs', dict(default_subagent='codex', default_subagent_model='primary',
                                    eco_subagent='claude', eco_subagent_model='eco'))

    def check(engine, model, mode='auto', **kwargs):
        result = run(db, work, **kwargs)
        assert result['ok'], result
        assert (result['harness'], result['model'], result['permission_mode']) == (engine, model, mode)
        args = native.build.call_args.args
        assert (args[0], args[3], args[5]) == (engine, model, mode)

    # 历史库中残留的轻量槽偏好不再生效，所有任务类型都走主力子代理。
    check('codex', 'primary', task_kind='debug')
    check('codex', 'primary', task_kind='implement')
    db.set_setting('usage_snapshot_cache', dict(expires_at=time.time()+3600,
                   quotas={'codex': {'windows': [{'window': '5h', 'used_pct': 92}]}}))
    # 配额高占用（92%）不再自动跨渠道改派：implement 与 review 保留在主力 codex/primary
    check('codex', 'primary', task_kind='implement')
    # review 仍强制走 plan 只读模式
    check('codex', 'primary', 'plan', task_kind='review', permission_mode='auto')
    explicit = run(db, work, 'codex', task_kind='mechanical')
    assert explicit['ok'] and explicit['harness'] == 'codex' and db.get_subagent_run(explicit['run_id'])['task_kind'] == 'implement'
    chosen = run(db, work, model='manual', task_kind='implement')
    assert chosen['ok'] and (chosen['harness'], chosen['model']) == ('codex', 'manual')


def test_http_scoped_revert(db, work, native):
    path = work / 'a.txt'
    path.write_text('before\n')
    native.writes.update({'a.txt': 'after\n', 'b.txt': 'other-file\n'})
    result = run(db, work, 'codex')
    assert result['ok'], result
    run_id = result['run_id']
    private = db.get_subagent_run(run_id, include_internal=True)
    assert private['resume_context'] and any(item['pre_snap_file'] for item in private['file_changes'])
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, ThreadRunManager(db, router))
    url = '/api/subagents/runs/' + run_id
    lock_root = snapshot.default_storage_root('subagent_locks', db, str(work))
    with TestClient(app, client=('127.0.0.1', 3100), headers={'X-Real-IP': '100.127.255.255'}) as client:
        def detail():
            response = client.get(url)
            assert response.status_code == 200
            assert 'resume_context' not in response.text and 'pre_snap_file' not in response.text
            return {f['path']: f for f in response.json()['run']['file_changes']}

        def revert():
            return client.post(url + '/revert-file', json={'path': 'a.txt'})

        assert detail()['a.txt']['can_revert'] is True
        response = client.get(url + '/diff', params={'path': 'a.txt'})
        assert response.status_code == 200
        diff = response.json()['diff']
        assert '-before\n+after' in diff and 'other-file' not in diff
        db.update_subagent_run(run_id, status='running')
        assert revert().status_code == 409 and path.read_text() == 'after\n'
        db.update_subagent_run(run_id, status='done')
        with snapshot.acquire_workspace_write_lock(str(work), 'writer', lock_root, allowed_paths=['a.txt']):
            assert revert().status_code == 409 and path.read_text() == 'after\n'
        path.write_text('人工修改\n')
        assert revert().status_code == 409 and path.read_text() == '人工修改\n'
        path.write_text('after\n')
        with snapshot.acquire_workspace_write_lock(str(work), 'writer', lock_root, allowed_paths=['b.txt']):
            response = revert()
            assert response.status_code == 200 and response.json()['ok']
        assert path.read_text() == 'before\n' and (work / 'b.txt').read_text() == 'other-file\n'
        files = detail()
        assert files['a.txt']['reverted'] is True and files['a.txt']['can_revert'] is False
        assert files['b.txt']['can_revert'] is True
