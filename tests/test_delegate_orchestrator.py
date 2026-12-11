"""「主审子做」5 项后端增强能力的专项回归测试。

覆盖执行器同源判定、初始深度推荐、结构化交接与同模型提示、连续失败与
[NEED_REPLAN] 早停、交接摘要与上下文裁剪、信号文件与线程广播，以及
运行中的检查点收口和 HTTP 收口入口。全部读写都在 tmp_path 内完成。
"""

import asyncio
import json
import os
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli, custom_providers as providers, engine_accounts as ea, gateway_bridge as gb, subagent_activity, subagent_harness as harness, usage_core
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture
def work(tmp_path):
    """每个测试独立的临时工作区，绝不触碰真实项目目录。"""
    path = tmp_path / 'workspace'
    path.mkdir()
    return path


@pytest.fixture
def db(tmp_path, monkeypatch):
    """临时数据库与隔离 HOME，并清空可能影响子代理路由的环境变量。"""
    for key in tuple(os.environ):
        if key.startswith(('TAILAI_DEFAULT_SUBAGENT', 'TAILAI_PARENT_', 'TAILAI_DELEGATE_', 'TAILAI_SUBAGENT_')):
            monkeypatch.delenv(key)
    # 信号目录默认跟随数据库隔离，显式清空运行时目录避免写到线上目录。
    monkeypatch.delenv('HUB_RUNTIME_DIR', raising=False)
    monkeypatch.setattr(harness, 'resolve_effective_exit_id', lambda *args: 'direct')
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


def make_process(lines, *, wait_code=0, keep_open=False):
    """构造子进程替身：可能保持 stdout 打开，供运行中信号测试轮询。"""
    stdout = asyncio.StreamReader()
    for line in lines:
        stdout.feed_data((line if isinstance(line, bytes) else line.encode('utf-8')) + b'\n')
    if not keep_open:
        stdout.feed_eof()
    stderr = asyncio.StreamReader()
    stderr.feed_eof()
    stdin = Mock()
    stdin.drain = AsyncMock()
    return SimpleNamespace(stdin=stdin, stdout=stdout, stderr=stderr,
                           wait=AsyncMock(return_value=wait_code), returncode=wait_code, pid=424242)


def test_same_reviewer_executor_and_initial_effort():
    same = harness.is_same_reviewer_executor
    # 同引擎、同模型、同深度视为同一执行器。
    assert same('codex', 'gpt-6.2-astra', 'high', 'codex', 'gpt-6.2-astra', 'high') is True
    # agy 模型名自带深度后缀时，剥离后再比较基模型。
    assert same('agy', 'gemini-3-pro-high', '', 'agy', 'gemini-3-pro', 'high') is True
    # 显式深度为空串与 default 等价。
    assert same('codex', 'gpt-6.2-astra', '', 'codex', 'gpt-6.2-astra', 'default') is True
    assert same('codex', 'gpt-6.2-astra', 'default', 'codex', 'gpt-6.2-astra', '') is True
    # 任一侧账号为空时不做账号差异判断。
    assert same('codex', 'gpt-6.2-astra', 'high', 'codex', 'gpt-6.2-astra', 'high',
                main_account='acc-a', sub_account='') is True
    # 不同深度、不同模型、不同引擎、两端账号明确不同均为不同执行器。
    assert same('codex', 'gpt-6.2-astra', 'high', 'codex', 'gpt-6.2-astra', 'max') is False
    assert same('codex', 'gpt-6.2-astra', 'high', 'codex', 'other-model', 'high') is False
    assert same('codex', 'gpt-6.2-astra', 'high', 'claude', 'gpt-6.2-astra', 'high') is False
    assert same('codex', 'gpt-6.2-astra', 'high', 'codex', 'gpt-6.2-astra', 'high',
                main_account='acc-a', sub_account='acc-b') is False
    # 未明确指定具体模型名（空串）时不视为同模型。
    assert same('codex', '', '', 'codex', '', '') is False

    initial = harness.recommended_initial_effort
    # 存在更高档位且允许升级时从 high 起步。
    assert initial(['low', 'high', 'max'], escalate_enabled=True) == 'high'
    assert initial(['low', 'high', 'xhigh'], escalate_enabled=True) == 'high'
    assert initial(['high', 'ultra'], escalate_enabled=True) == 'high'
    # 关闭升级、无 high 或无更高档位时不再推荐初始档位。
    assert initial(['low', 'high', 'max'], escalate_enabled=False) == ''
    assert initial(['low', 'medium'], escalate_enabled=True) == ''
    assert initial('high', escalate_enabled=True) == ''
    assert initial([], escalate_enabled=True) == ''


def test_prompt_prefix_handoff_replan_and_same_model_hint():
    prefix = cli.build_subagent_prompt_prefix(
        'delegate', 'codex', '', default_subagent_model='gpt-6.2-astra', default_subagent_effort='high',
        main_engine='codex', main_model='gpt-6.2-astra', main_effort='high')
    # 结构化交接四要素与早停回交条款必须出现在派单前缀中。
    for text in ('目标与约束', '改动步骤', '验收命令', '回交条件', '[NEED_REPLAN]', '先调整方案或裁决阻塞点'):
        assert text in prefix
    # 同模型同深度时追加轻提示。
    assert '【提示】当前主审与默认执行子代理为同模型同深度' in prefix
    # 不同模型或不同深度时不得出现同模型提示。
    for main_model, main_effort in (('other-model', 'high'), ('gpt-6.2-astra', 'max')):
        hint = cli.build_subagent_prompt_prefix(
            'delegate', 'codex', '', default_subagent_model='gpt-6.2-astra', default_subagent_effort='high',
            main_engine='codex', main_model=main_model, main_effort=main_effort)
        assert '同模型同深度' not in hint

    def failed(title, command):
        return dict(title=title, detail=command, status='error')

    # 连续 3 次同一命令失败命中，并给出中文原因。
    repeated = [failed('Shell: pytest -q tests', 'pytest -q tests') for _ in range(3)]
    reason = harness._detect_repeated_tool_failure(repeated)
    assert reason.startswith('连续 3 次同类工具失败') and 'pytest -q tests' in reason
    # 仅 2 次、中间插入成功事件或命令不同都不命中。
    assert harness._detect_repeated_tool_failure(repeated[:2]) == ''
    mixed = [failed('Shell: pytest -q tests', 'pytest -q tests'), failed('Shell: pytest -q tests', 'pytest -q tests'),
             dict(title='Shell: pytest -q tests', detail='pytest -q tests', status='done'), failed('Shell: pytest -q tests', 'pytest -q tests')]
    assert harness._detect_repeated_tool_failure(mixed) == ''
    assert harness._detect_repeated_tool_failure([failed('Shell: pytest', 'pytest a'),
                                                  failed('Shell: pytest', 'pytest b'),
                                                  failed('Shell: pytest', 'pytest b')]) == ''
    assert harness._detect_repeated_tool_failure([failed('Shell: pytest -q tests', 'pytest -q tests')]) == ''
    # 带原因与裸标记两种早停写法的提取结果。
    assert harness._extract_replan_signal('前置说明\n[NEED_REPLAN]：接口契约冲突\n补充') == '接口契约冲突'
    assert harness._extract_replan_signal('只有裸标记 [NEED_REPLAN]') == '子代理触发早停回交，待主审重规划'
    assert harness._extract_replan_signal('没有早停标记') == ''


def test_handoff_summary_and_compact_context():
    many_files = ['a.py', '', 'a.py', *[f'f{index}.py' for index in range(25)]]
    summary = harness.build_handoff_summary(
        '目' * 400, '内' * 600,
        changes=dict(changed_files=many_files, out_of_scope_files=[f'o{index}.py' for index in range(12)]),
        replan_reason='因' * 300)
    assert set(summary) == {'goal', 'changed_files', 'out_of_scope_files', 'replan_reason', 'summary'}
    # 字段长度按约定裁剪，路径去重并限制条数。
    assert len(summary['goal']) == 300 and len(summary['summary']) == 500
    assert len(summary['replan_reason']) == 240
    assert len(summary['changed_files']) == 20 and summary['changed_files'][0] == 'a.py'
    assert len(set(summary['changed_files'])) == 20
    assert len(summary['out_of_scope_files']) == 10
    empty = harness.build_handoff_summary('', '', changes=None)
    assert empty == dict(goal='', changed_files=[], out_of_scope_files=[], replan_reason='', summary='')

    context = harness._compact_context('核对接入', '已完成两步', changes=dict(changed_files=['a.py', 'b.py']),
                                       replan_reason='接口契约冲突')
    # 结构必须保持 [user, assistant]，附加信息只进 assistant 正文末尾。
    assert [row['role'] for row in context] == ['user', 'assistant']
    assert context[0]['content'] == '核对接入'
    assert '已变更文件：a.py、b.py' in context[1]['content']
    assert '早停回交原因：接口契约冲突' in context[1]['content']
    plain = harness._compact_context('任务', '结果')
    assert [row['role'] for row in plain] == ['user', 'assistant'] and plain[1]['content'] == '结果'


def test_signal_files_and_thread_steer_broadcast(db, tmp_path):
    path = harness.write_subagent_signal('sa_signal_test', 'steer_note', note='补充检查单测',
                                         thread_id='thread-signal', db=db)
    # 信号文件必须落在临时库同级的 runtime 目录内。
    assert path == harness.subagent_signal_dir(db) / 'sa_signal_test.json'
    assert path.is_file() and tmp_path in path.parents
    payload = harness.read_subagent_signal('sa_signal_test', db=db)
    assert payload['action'] == 'steer_note' and payload['note'] == '补充检查单测'
    assert payload['thread_id'] == 'thread-signal'
    harness.clear_subagent_signal('sa_signal_test', db=db)
    assert harness.read_subagent_signal('sa_signal_test', db=db) is None and not path.exists()

    # 非法 run_id 必须拒绝写入，读取与清理安静返回。
    with pytest.raises(ValueError):
        harness.write_subagent_signal('../evil', 'checkpoint_stop', db=db)
    assert harness.read_subagent_signal('../evil', db=db) is None
    harness.clear_subagent_signal('../evil', db=db)

    thread = db.create_thread()
    db.create_subagent_run('sa_broadcast_running', thread_id=thread['id'], harness='codex')
    db.create_subagent_run('sa_broadcast_done', thread_id=thread['id'], harness='codex')
    db.update_subagent_run('sa_broadcast_done', status='done')
    notified = harness.write_thread_steer_signal(thread['id'], '先跑单测再改代码', db=db)
    # 只通知 running 的子代理，已结束的忽略。
    assert notified == ['sa_broadcast_running']
    signal = harness.read_subagent_signal('sa_broadcast_running', db=db)
    assert signal['action'] == 'steer_note' and signal['note'] == '先跑单测再改代码'
    assert signal['thread_id'] == thread['id']
    assert harness.read_subagent_signal('sa_broadcast_done', db=db) is None
    assert harness.write_thread_steer_signal('', '空会话', db=db) == []


def test_run_subagent_handoff_and_self_replan(db, work, monkeypatch):
    build = Mock(wraps=harness.cli.build_cli_command)
    monkeypatch.setattr(harness.cli, 'build_cli_command', build)

    async def spawn(*cmd, cwd, **options):
        assert cwd == str(work)
        line = json.dumps(dict(type='item.completed', item=dict(
            type='agent_message', id='m1', text='已完成核验\n[NEED_REPLAN] 接口契约冲突')))
        return make_process([line])

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=spawn))
    result = asyncio.run(harness.run_harness_subagent(
        'codex', '对接搜索接口', str(work), db=db, timeout_sec=60, run_id='sa_handoff_self',
        handoff='目标：接入搜索\n约束：只读核验'))
    assert result['ok'] is True, result
    # 结构化交接计划拼在任务最前面，并附带早停回交约定。
    prompt = build.call_args.args[1]
    assert prompt.startswith('【结构化交接计划】\n目标：接入搜索\n约束：只读核验\n\n对接搜索接口')
    assert '早停回交约定' in prompt and '[NEED_REPLAN]' in prompt
    # 正文自报早停时回交主审，并给出提取后的原因。
    assert result['replan_needed'] is True and result['replan_reason'] == '接口契约冲突'
    assert '【建议主审重规划】接口契约冲突' in result['formatted_report']
    record = db.get_subagent_run(result['run_id'], include_internal=True)
    assert record['stage_metrics']['replan'] == dict(needed=True, reason='接口契约冲突', trigger='self_report')
    assert record['status'] == 'done'


def test_run_subagent_checkpoint_stop_and_repeated_failure_early_stop(db, tmp_path, monkeypatch):
    # 尽量只替换子进程边界，保留真实快照与落库逻辑。
    stopped = AsyncMock()
    monkeypatch.setattr(harness, '_stop_group', stopped)

    # a) 子代理已写入文件后收到 checkpoint_stop：温和收口并保留客观变更。
    checkpoint_work = tmp_path / 'checkpoint'
    checkpoint_work.mkdir()

    async def checkpoint_spawn(*cmd, cwd, **options):
        (checkpoint_work / 'note.txt').write_text('部分改动')
        process = make_process(['{"type":"thread.started","thread_id":"session-cp"}'], keep_open=True)
        return process

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=checkpoint_spawn))

    async def checkpoint_scenario():
        task = asyncio.create_task(harness.run_harness_subagent(
            'codex', '先写一半', str(checkpoint_work), db=db, timeout_sec=60, run_id='sa_checkpoint_stop'))
        # 等子进程启动并写入文件后再落信号，模拟用户在运行中点击收口。
        while not (checkpoint_work / 'note.txt').exists():
            await asyncio.sleep(.02)
        harness.write_subagent_signal('sa_checkpoint_stop', 'checkpoint_stop', note='先停一下', db=db)
        return await asyncio.wait_for(task, 10)

    checkpoint = asyncio.run(checkpoint_scenario())
    assert checkpoint['ok'] is True, checkpoint
    assert checkpoint['checkpoint_stopped'] is True and checkpoint['replan_needed'] is True
    assert checkpoint['replan_reason'] == '先停一下'
    assert 'note.txt' in checkpoint['changed_files'] and '【建议主审重规划】' in checkpoint['formatted_report']
    checkpoint_record = db.get_subagent_run('sa_checkpoint_stop', include_internal=True)
    assert checkpoint_record['stage_metrics']['checkpoint']['stopped'] is True
    assert checkpoint_record['stage_metrics']['replan']['trigger'] == 'checkpoint_stop'
    # 收尾必须清理信号，避免下一轮续跑误读。
    assert harness.read_subagent_signal('sa_checkpoint_stop', db=db) is None
    assert stopped.await_count >= 1

    # b) 连续 3 次同类工具失败：自动早停回交，且不被非零退出码覆盖。
    failure_work = tmp_path / 'failure'
    failure_work.mkdir()

    async def failure_spawn(*cmd, cwd, **options):
        # 三个不同工具 id 才会生成三条独立事件，避免被累加器合并。
        lines = [json.dumps(dict(type='item.completed', item=dict(
            type='command_execution', id=f'c{index}', command='pytest -q tests/test_x.py',
            aggregated_output='assert failed', exit_code=1))) for index in range(3)]
        return make_process(lines, wait_code=1, keep_open=True)

    monkeypatch.setattr(asyncio, 'create_subprocess_exec', AsyncMock(side_effect=failure_spawn))
    failed = asyncio.run(asyncio.wait_for(harness.run_harness_subagent(
        'codex', '修复测试', str(failure_work), db=db, timeout_sec=60, run_id='sa_repeated_failure'), 10))
    assert failed['ok'] is True, failed
    assert failed['replan_needed'] is True and '连续 3 次同类工具失败' in failed['replan_reason']
    failed_record = db.get_subagent_run('sa_repeated_failure', include_internal=True)
    assert failed_record['status'] == 'done'
    assert failed_record['stage_metrics']['replan']['trigger'] == 'repeated_failure'
    assert harness.read_subagent_signal('sa_repeated_failure', db=db) is None

    # c) 活动摘要优先展示中途收口与早停回交。
    assert subagent_activity.summarize_subagent_activity(
        status='done', stage_metrics=dict(checkpoint=dict(stopped=True))) == ('step', '已中途收口交主审')
    assert subagent_activity.summarize_subagent_activity(
        status='done', stage_metrics=dict(replan=dict(needed=True, reason='接口契约冲突'))) == (
            'step', '已早停回交主审：接口契约冲突')
    assert subagent_activity.summarize_subagent_activity(
        status='done', stage_metrics=dict(replan=dict(needed=True, reason=''))) == ('step', '已早停回交主审')


def test_checkpoint_stop_http_endpoint(db, work):
    router = LocalExitProxyRouter()
    app = build_api_app(db, router, cli.ThreadRunManager(db, router))
    thread = db.create_thread()
    run_id = 'sa_http_checkpoint'
    db.create_subagent_run(run_id, thread_id=thread['id'], harness='codex', workspace_dir=str(work))
    url = f'/api/subagents/runs/{run_id}/checkpoint-stop'
    with TestClient(app, client=('127.0.0.1', 3100), headers={'X-Real-IP': "100." + "125.125.108"}) as client:
        # running 状态下接受收口并落盘信号文件。
        response = client.post(url, json={'note': '先收口交主审'})
        assert response.status_code == 200
        assert response.json() == dict(ok=True, run_id=run_id, action='checkpoint_stop', note='先收口交主审')
        signal = harness.read_subagent_signal(run_id, db=db)
        assert signal['action'] == 'checkpoint_stop' and signal['note'] == '先收口交主审'
        # 非法 JSON 在查库前直接拒绝。
        bad = client.post(url, content=b'not-json', headers={'content-type': 'application/json'})
        assert bad.status_code == 400
        # 不存在的子代理返回 404。
        missing = client.post('/api/subagents/runs/sa_missing/checkpoint-stop', json={})
        assert missing.status_code == 404
        # 已结束的子代理返回 409。
        db.update_subagent_run(run_id, status='done')
        finished = client.post(url, json={'note': '再停一次'})
        assert finished.status_code == 409
