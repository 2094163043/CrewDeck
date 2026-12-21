"""验后工作区残留检测、盲审提示词补充提醒与稀缺顾问位 CLI 薄入口的回归测试。

覆盖：洁净通过 / 残留垃圾文件检出 / 快照缺失优雅降级 / 盲审提示词断言 /
ADVISOR_RUNTIME_DEFAULTS 夹取与 SUBAGENT_RUNTIME_DEFAULTS 原 5 键零变化 /
--advisor-gate dry_run / 超 3KB 拦截 / 熔断 / override 路径。
"""
import asyncio
import contextlib
import json
import os
import sys
from contextlib import closing
from unittest.mock import AsyncMock

import pytest

from modules import engine_accounts as ea, gateway_bridge as gb, subagent_harness as harness, usage_core
from modules.db import HubDatabase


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
def cli_main(db, monkeypatch):
    """把 CLI 入口的设置库与账号继承上下文固定到测试库，隔离真实环境。"""
    @contextlib.contextmanager
    def settings_db(_):
        yield db

    monkeypatch.setattr(harness, '_settings_db', settings_db)
    monkeypatch.setattr(harness.ea, 'inherited', lambda *args, **kwargs: contextlib.nullcontext())


def _exec_res(run_id, *, ok=True, files=(), content='已完成', error='', **extra):
    return dict(ok=ok, run_id=run_id, harness='codex', effort='high', timed_out=False, step_timed_out=False,
                stalled=False, error=error, content=content, changed_files=list(files),
                change_summary='1 个文件变更' if files else '无变更', diff_excerpt='+ok' if files else '',
                effective_tool_count=2, tool_count=2, duration_ms=1000,
                formatted_report=f'报告 {run_id}', **extra)


def test_subagent_defaults_untouched_and_advisor_runtime_clamp(db):
    # 原 5 键结构零变化：仅 default_subagent_timeout 出厂默认由 900 调整为 1500。
    assert harness.SUBAGENT_RUNTIME_DEFAULTS == dict(
        subagent_step_timeout=180, default_subagent_timeout=1500,
        subagent_verify_rounds=2, delegate_review_rounds=2, delegate_direct_max_files=2)
    assert harness.ADVISOR_RUNTIME_DEFAULTS == {'advisor_gate_limit': 3, 'advisor_breaker_pct': 30}
    assert harness.ADVISOR_RUNTIME_LIMITS == {'advisor_gate_limit': (1, 10), 'advisor_breaker_pct': (5, 80)}
    assert harness.resolve_advisor_runtime(db) == harness.ADVISOR_RUNTIME_DEFAULTS
    clamp = harness.clamp_advisor_runtime_value
    assert clamp('advisor_gate_limit', 0) == 1 and clamp('advisor_gate_limit', 99) == 10
    assert clamp('advisor_breaker_pct', 1) == 5.0 and clamp('advisor_breaker_pct', 200) == 80.0
    assert clamp('advisor_breaker_pct', '40') == 40.0
    for bad in (None, '', 'abc', True, False):
        assert clamp('advisor_gate_limit', bad) == 3
        assert clamp('advisor_breaker_pct', bad) == 30.0
    # 用户设置（ui_prefs）优先于出厂默认，显式 overrides 再压过用户设置。
    db.set_setting('ui_prefs', dict(advisor_gate_limit=7, advisor_breaker_pct=60))
    resolved = harness.resolve_advisor_runtime(db)
    assert resolved['advisor_gate_limit'] == 7 and resolved['advisor_breaker_pct'] == 60.0
    assert harness.resolve_advisor_runtime(db, dict(advisor_gate_limit=1))['advisor_gate_limit'] == 1


def test_diff_verify_residue_clean_and_detects_junk_files():
    before = {'is_git': False, 'files': {'a.py': (1, 10), 'keep.log': (2, 20)}}
    after = {'is_git': False, 'files': {**before['files'], 'b.log': (3, 30), 'a.log': (4, 40),
                                        '__pycache__/c.pyc': (5, 50), '.venv/lib/x.py': (6, 60),
                                        'node_modules/y.js': (7, 70)}}
    residue = harness._diff_verify_residue(before, after)
    # 缓存/跳过目录下的新增不计入残留；结果按相对路径排序。
    assert residue == {'added': ['a.log', 'b.log'], 'clean': False, 'skipped': False}
    clean = harness._diff_verify_residue(before, dict(before))
    assert clean == {'added': [], 'clean': True, 'skipped': False}


def test_diff_verify_residue_caps_at_30_entries():
    before = {'is_git': False, 'files': {}}
    after = {'is_git': False, 'files': {f'junk_{i:02d}.tmp': (i, i) for i in range(40)}}
    residue = harness._diff_verify_residue(before, after)
    assert residue['skipped'] is False and residue['clean'] is False
    assert len(residue['added']) == 30 and residue['added'] == sorted(residue['added'])
    assert residue['added'][0] == 'junk_00.tmp'


def test_diff_verify_residue_degrades_gracefully_on_bad_snapshots():
    good = {'is_git': False, 'files': {'a.py': (1, 1)}}
    for before, after in ((None, good), (good, None), ({}, good), (good, {}),
                          ({'is_git': False}, good), (good, {'is_git': False})):
        assert harness._diff_verify_residue(before, after) == {'added': [], 'clean': True, 'skipped': True}


def test_blind_review_prompt_residue_block_and_subjective_reminder():
    base = dict(original_task='补齐校验', acceptance='全部命令通过', changed_files=['a.py'],
                change_summary='修改校验', diff_excerpt='+ok',
                verify_results=[dict(cmd='pytest -q', ok=True, rc=0, duration_ms=12)],
                executor_summary='执行子代理自述')
    prompt = harness._build_blind_review_prompt(**base,
                                                verify_residue={'added': ['build/out.log', 'tmp.bin'],
                                                                'clean': False, 'skipped': False})
    assert '【验收命令残留文件提醒】' in prompt and 'build/out.log' in prompt and 'tmp.bin' in prompt
    assert '纯主观审美体验交由人工目视确认' in prompt and '不因主观措辞反复打回空转' in prompt
    # 无残留或降级跳过时不应出现残留提醒块，但主观项分离提醒始终存在。
    for residue in ({'added': [], 'clean': True, 'skipped': False}, {'added': [], 'clean': True, 'skipped': True}, None):
        prompt = harness._build_blind_review_prompt(**base, verify_residue=residue)
        assert '【验收命令残留文件提醒】' not in prompt
        assert '【验收口径提醒】' in prompt and '纯主观审美体验交由人工目视确认' in prompt


def test_verify_round_records_residue_in_history_and_gate(db, work, monkeypatch):
    # 验收命令自身写入垃圾文件：验后残留应被检出并同步到轮次记录与 acceptance_gate。
    junk_cmd = f"{sys.executable} -c \"import pathlib; pathlib.Path('junk.tmp').write_text('x')\""
    calls = []

    async def fake_once(*args, **kwargs):
        calls.append(dict(kwargs))
        if len(calls) == 1:
            return _exec_res('sa_res_exec')
        # 第二次调用为只读盲审：提示词必须拼入残留文件提醒。
        assert kwargs['permission_mode'] == 'plan' and kwargs['read_only'] is True
        assert '【验收命令残留文件提醒】' in kwargs['task'] and 'junk.tmp' in kwargs['task']
        return _exec_res('sa_res_review', content='核验完成。\n验收结论：通过')

    monkeypatch.setattr(harness, '_run_harness_subagent_once', AsyncMock(side_effect=fake_once))
    result = asyncio.run(harness.run_harness_subagent(
        'codex', '实现功能', str(work), db=db, subagent_depth=0,
        verify_cmds=[junk_cmd], acceptance='必须通过', verify_rounds=0))
    assert result['ok'] is True and len(calls) == 2
    gate = result['acceptance_gate']
    assert gate['passed'] is True
    assert gate['verify_residue'] == {'added': ['junk.tmp'], 'clean': False, 'skipped': False}
    assert gate['history'][0]['verify_residue']['added'] == ['junk.tmp']


def test_verify_round_clean_workspace_reports_clean_not_skipped(db, work, monkeypatch):
    # 洁净场景：验收命令不产生任何新文件，残留检测应给出 skipped=False / clean=True。
    calls = []

    async def fake_once(*args, **kwargs):
        calls.append(dict(kwargs))
        if len(calls) == 1:
            return _exec_res('sa_clean_exec')
        assert '【验收命令残留文件提醒】' not in kwargs['task']
        assert '【验收口径提醒】' in kwargs['task']
        return _exec_res('sa_clean_review', content='全部满足。\n验收结论：通过')

    monkeypatch.setattr(harness, '_run_harness_subagent_once', AsyncMock(side_effect=fake_once))
    result = asyncio.run(harness.run_harness_subagent(
        'codex', '实现功能', str(work), db=db, subagent_depth=0,
        verify_cmds=[f'{sys.executable} -c "print(1)"'], acceptance='语义检查通过', verify_rounds=0))
    gate = result['acceptance_gate']
    assert result['ok'] is True and gate['passed'] is True
    assert gate['verify_residue'] == {'added': [], 'clean': True, 'skipped': False}
    assert gate['history'][0]['verify_residue']['clean'] is True


def test_advisor_cli_dry_run_prints_precheck_json_without_ledger_write(cli_main, monkeypatch, capsys):
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '--advisor-gate', 'visual_or_tone',
                                      '--advisor-dry-run', '请评审新版配色方案的可读性'])
    assert harness.main() == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload['ok'] is True and payload['code'] == 'dry_run'
    assert payload['gate'] == 'visual_or_tone' and payload['event_id'].startswith('advisor-')
    assert '【稀缺顾问位征询】' in payload['prompt'] and '请评审新版配色方案的可读性' in payload['prompt']
    assert payload['brief']['ok'] is True and payload['runtime']['advisor_gate_limit'] == 3


def test_advisor_cli_rejects_oversize_brief(cli_main, monkeypatch, capsys):
    # 超 3KB（3072 字节）简报：预检直接拦截，不触发执行器，退出码 2。
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '--advisor-gate', 'rework_arbitration', 'x' * 4000])
    assert harness.main() == 2
    payload = json.loads(capsys.readouterr().out)
    assert payload['ok'] is False and payload['code'] == 'invalid_brief'
    assert payload['brief']['bytes'] == 4000 and payload['brief']['max_bytes'] == 3072


def test_advisor_cli_breaker_then_override_path(cli_main, db, monkeypatch, capsys):
    runner_calls = []
    monkeypatch.setattr(harness, '_make_advisor_runner',
                        lambda db_, cwd: (lambda *, prompt, engine='', model='':
                                          runner_calls.append(prompt) or '顾问结论：维持现有配色'))
    # 余额 10% 低于熔断阈值 30%：未 override 时熔断拦截，退出码 2，且不触发执行器。
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '--advisor-gate', 'visual_or_tone',
                                      '--advisor-remaining-pct', '10', '配色征询'])
    assert harness.main() == 2
    payload = json.loads(capsys.readouterr().out)
    assert payload['ok'] is False and payload['code'] == 'advisor_circuit_breaker'
    assert runner_calls == []
    # override 破格放行：正式调用薄 runner 并透明记账，退出码 0。
    monkeypatch.setattr(sys, 'argv', ['tailai-subagent', '--advisor-gate', 'visual_or_tone',
                                      '--advisor-remaining-pct', '10', '--advisor-override', '配色征询'])
    assert harness.main() == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload['ok'] is True and payload['code'] == 'consulted'
    assert len(runner_calls) == 1 and '配色征询' in runner_calls[0]
    assert payload['answer'] == '顾问结论：维持现有配色'
    # 破格调用仍透明记账：账本中可见 override 标记。
    from modules import advisor_gate
    ledger = advisor_gate._load_ledger(db)
    assert len(ledger['events']) == 1 and ledger['events'][0]['override'] is True
