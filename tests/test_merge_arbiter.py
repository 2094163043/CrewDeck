"""独立 AI 冲突裁决模块的单元测试。"""
from __future__ import annotations

import asyncio
import importlib.util
import json

from modules.merge_arbiter import (
    CONFLICT_POLICIES,
    DEFAULT_CONFLICT_POLICY,
    DEFAULT_ISOLATION_MODE,
    ISOLATION_MODES,
    build_arbiter_prompt,
    check_conflict_markers_remaining,
    check_merged_syntax,
    check_python_syntax,
    default_detect_high_risk_conflicts,
    normalize_conflict_policy,
    normalize_isolation_mode,
    parse_arbiter_verdict,
    run_merge_arbiter,
)


def _verdict_text(decision: str = 'merged_both', rationale: str = '双方改动可以兼容保留。',
                  confidence: str = 'high') -> str:
    """生成带 json 代码块的裁决回复。"""
    payload = json.dumps(
        {'decision': decision, 'rationale': rationale, 'confidence': confidence},
        ensure_ascii=False,
    )
    return f'已完成冲突融合。\n```json\n{payload}\n```'


def test_normalize_modes_and_policies():
    """隔离模式与裁决策略的归一化应符合预期。"""
    assert ISOLATION_MODES == ('off', 'auto_merge')
    assert DEFAULT_ISOLATION_MODE == 'auto_merge'
    assert CONFLICT_POLICIES == ('auto_last_intent', 'auto_compat_only', 'manual')
    assert DEFAULT_CONFLICT_POLICY == 'auto_last_intent'

    assert normalize_isolation_mode(' OFF ') == 'off'
    assert normalize_isolation_mode('Auto_Merge') == 'auto_merge'
    assert normalize_isolation_mode('unknown') == DEFAULT_ISOLATION_MODE
    assert normalize_isolation_mode(None) == DEFAULT_ISOLATION_MODE
    assert normalize_isolation_mode('', default='off') == 'off'
    assert normalize_isolation_mode('bad', default='bad') == DEFAULT_ISOLATION_MODE

    assert normalize_conflict_policy(' AUTO_COMPAT_ONLY ') == 'auto_compat_only'
    assert normalize_conflict_policy('manual') == 'manual'
    assert normalize_conflict_policy('bad') == DEFAULT_CONFLICT_POLICY
    assert normalize_conflict_policy(None, default='manual') == 'manual'
    assert normalize_conflict_policy('bad', default='bad') == DEFAULT_CONFLICT_POLICY


def test_default_high_risk_detection_categories():
    """内置高风险规则应识别迁移、鉴权、基础设施、凭据与批量删除。"""
    cases = [
        (['db/migrations/20261220_add_users.sql'], '数据库迁移'),
        (['alembic/versions/abc_add_column.py'], '数据库迁移'),
        (['prisma/schema.prisma'], '数据库迁移'),
        (['modules/auth_core.py'], '鉴权'),
        (['modules/security_policy.py'], '鉴权'),
        (['deploy/Caddyfile'], 'Caddy'),
        (['deploy/crewdeck.service'], 'systemd'),
        (['deploy/firewall.rules'], '防火墙'),
        (['.env.example'], '.env'),
        (['config/credentials.example.yaml'], '凭据'),
        (['config/secrets.template.json'], '凭据'),
    ]
    for paths, keyword in cases:
        hit, reasons = default_detect_high_risk_conflicts(paths)
        assert hit is True, paths
        assert reasons and any(keyword in reason for reason in reasons), (paths, reasons)

    hit, reasons = default_detect_high_risk_conflicts(
        ['modules/merge_arbiter.py', 'static/app.js', 'tests/test_x.py', 'README.md']
    )
    assert hit is False
    assert reasons == []


def test_default_high_risk_batch_deletion_threshold():
    """批量删除必须严格超过 3 个核心文件才命中红线。"""
    three = ['modules/a.py', 'modules/b.py', 'modules/c.py']
    hit, reasons = default_detect_high_risk_conflicts(['modules/a.py'], deleted_paths=three)
    assert hit is False
    assert reasons == []

    four = ['modules/a.py', 'modules/b.py', 'modules/c.py', 'modules/d.py']
    hit, reasons = default_detect_high_risk_conflicts(['modules/a.py'], deleted_paths=four)
    assert hit is True
    assert any('批量删除' in reason and '4' in reason for reason in reasons)

    # 测试、文档等非核心文件不计入批量删除阈值。
    non_core = ['tests/a.py', 'docs/b.md', 'README.md', 'tests/c.py']
    hit, _ = default_detect_high_risk_conflicts(['modules/a.py'], deleted_paths=non_core)
    assert hit is False


def test_build_arbiter_prompt_contains_context_and_instruction():
    """提示词应包含双边上下文、UTC+8 时间、冲突清单与最高优先级指令。"""
    prompt = build_arbiter_prompt(
        conflict_entries=[{'path': 'modules/demo.py', 'reason': 'both_modified'}],
        ours_context={
            'task': '实现先发功能',
            'started_at': '2026-12-20T02:00:00Z',
            'change_summary': '修改 modules/demo.py 的甲逻辑',
        },
        theirs_context={
            'description': '实现后发功能',
            'created_at': '2026-12-20T03:30:00+00:00',
            'changes': ['modules/demo.py：新增乙逻辑'],
        },
        policy='auto_last_intent',
        user_instruction='两边合理逻辑都要保留，禁止简单覆盖',
        verify_failure_log='pytest 失败：AssertionError: demo',
    )

    assert '独立合并裁判' in prompt
    assert '临时合并沙箱' in prompt
    assert 'modules/demo.py' in prompt
    assert '实现先发功能' in prompt
    assert '实现后发功能' in prompt
    assert '2026-12-20 10:00:00 UTC+8' in prompt
    assert '2026-12-20 11:30:00 UTC+8' in prompt
    assert '修改 modules/demo.py 的甲逻辑' in prompt
    assert 'modules/demo.py：新增乙逻辑' in prompt
    assert 'auto_last_intent' in prompt
    assert '能共存则全部兼容保留' in prompt
    assert '后发指令优先' in prompt
    assert '用户补充融合指令（最高优先级）' in prompt
    assert '两边合理逻辑都要保留，禁止简单覆盖' in prompt
    assert 'pytest 失败：AssertionError: demo' in prompt
    assert '<<<<<<<' in prompt and '=======' in prompt and '>>>>>>>' in prompt
    for token in ('merged_both', 'prefer_theirs', 'prefer_ours', 'escalate_user', 'confidence'):
        assert token in prompt


def test_build_arbiter_prompt_policy_variants():
    """auto_compat_only 与 manual 策略应写入明确升级人工准则。"""
    compat_prompt = build_arbiter_prompt(
        conflict_entries=['modules/a.py'],
        ours_context={'task': '甲', 'created_at': '2026-12-20 00:00:00'},
        theirs_context={'task': '乙', 'created_at': '2026-12-20 01:00:00'},
        policy='auto_compat_only',
    )
    assert '仅合并可共存结构冲突' in compat_prompt
    assert '必须输出 escalate_user' in compat_prompt
    assert '2026-12-20 08:00:00 UTC+8' in compat_prompt
    assert '2026-12-20 09:00:00 UTC+8' in compat_prompt

    manual_prompt = build_arbiter_prompt(
        conflict_entries=['modules/a.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        policy='manual',
    )
    assert 'manual' in manual_prompt
    assert '不得自动决定需求取舍' in manual_prompt
    assert 'escalate_user' in manual_prompt


def test_parse_arbiter_verdict_accepts_fenced_and_trailing_json():
    """应支持 fenced JSON 代码块与末尾独立 JSON 对象。"""
    fenced = _verdict_text('prefer_theirs', '后发需求优先。', 'medium')
    parsed = parse_arbiter_verdict(fenced)
    assert parsed == {
        'decision': 'prefer_theirs',
        'rationale': '后发需求优先。',
        'confidence': 'medium',
    }

    trailing = (
        '裁决说明：双方存在兼容方案。\n'
        '{"decision":"merged_both","rationale":"保留双方并处理嵌套 {brace} 文本。","confidence":"high"}'
    )
    parsed = parse_arbiter_verdict(trailing)
    assert parsed['decision'] == 'merged_both'
    assert parsed['confidence'] == 'high'
    assert '嵌套 {brace}' in parsed['rationale']

    # 多个 JSON 块时以最后一个完整对象为准。
    multi = (
        '```json\n{"decision":"prefer_ours","rationale":"旧结论","confidence":"low"}\n```\n'
        '最终结论：\n'
        '```json\n{"decision":"escalate_user","rationale":"需要人工确认。","confidence":"high"}\n```'
    )
    parsed = parse_arbiter_verdict(multi)
    assert parsed['decision'] == 'escalate_user'
    assert parsed['rationale'] == '需要人工确认。'


def test_parse_arbiter_verdict_fallbacks_on_invalid_payloads():
    """缺失或非法字段必须保守返回 escalate_user 并给出解析说明。"""
    bad_inputs = [
        '',
        '没有 JSON 内容',
        '```json\n{"decision": "merged_both"\n```',
        '{"decision":"bogus","rationale":"理由","confidence":"high"}',
        '{"decision":"merged_both","confidence":"high"}',
        '{"decision":"merged_both","rationale":"","confidence":"high"}',
        '{"decision":"merged_both","rationale":"理由","confidence":"extreme"}',
        '[]',
    ]
    for text in bad_inputs:
        parsed = parse_arbiter_verdict(text)
        assert parsed['decision'] == 'escalate_user', text
        assert parsed['confidence'] == 'low', text
        assert '解析失败' in parsed['rationale'], text
        assert '保守升级人工处理' in parsed['rationale'], text


def test_check_conflict_markers_remaining(tmp_path):
    """应准确拦截残留冲突标记文件并忽略干净文件。"""
    (tmp_path / 'conflict.py').write_text(
        '<<<<<<< HEAD\nx = 1\n=======\nx = 2\n>>>>>>> feature\n',
        encoding='utf-8',
    )
    (tmp_path / 'clean.py').write_text('x = 1\n', encoding='utf-8')
    nested = tmp_path / 'nested'
    nested.mkdir()
    (nested / 'also.md').write_text('<<<<<<< ours\n=======\n>>>>>>> theirs\n', encoding='utf-8')

    remaining = check_conflict_markers_remaining(
        tmp_path, ['clean.py', 'conflict.py', 'nested/also.md', 'missing.py']
    )
    assert remaining == ['conflict.py', 'nested/also.md']


def test_check_python_syntax(tmp_path):
    """Python 语法检查应通过合法文件并拦截语法错误文件。"""
    (tmp_path / 'good.py').write_text('def add(a, b):\n    return a + b\n', encoding='utf-8')
    (tmp_path / 'bad.py').write_text('def broken(:\n    pass\n', encoding='utf-8')
    (tmp_path / 'note.txt').write_text('这不是 Python 文件 (((', encoding='utf-8')

    ok, message = check_python_syntax(tmp_path, ['good.py', 'note.txt'])
    assert ok is True
    assert message == ''

    ok, message = check_python_syntax(tmp_path, ['good.py', 'bad.py', 'note.txt'])
    assert ok is False
    assert 'bad.py' in message
    assert '语法' in message


def test_check_merged_syntax_multilanguage(tmp_path):
    """多语言语法硬检应拦截错误文件并在修复后通过。"""
    cases = [
        ('bad.json', '{bad json', 'good.json', '{"a": 1}\n'),
        ('bad.toml', 'key = \n', 'good.toml', 'key = "value"\n'),
        ('bad.xml', '<root><a></root>', 'good.xml', '<root><a/></root>\n'),
        ('bad.svg', '<svg><g></svg>', 'good.svg', '<svg><g/></svg>\n'),
        ('bad.sh', 'if then\n', 'good.sh', 'echo ok\n'),
        ('bad.bash', 'for x in\n', 'good.bash', 'echo ok\n'),
        ('bad.js', 'const a = ;\n', 'good.js', 'const a = 1;\n'),
        ('bad.mjs', 'export const a = ;\n', 'good.mjs', 'export const a = 1;\n'),
        ('bad.cjs', 'const a = ;\n', 'good.cjs', 'module.exports = 1;\n'),
    ]
    for bad_name, bad_text, good_name, good_text in cases:
        (tmp_path / bad_name).write_text(bad_text, encoding='utf-8')
        (tmp_path / good_name).write_text(good_text, encoding='utf-8')

        ok, message = check_merged_syntax(tmp_path, [bad_name])
        assert ok is False, bad_name
        assert bad_name in message, message
        assert '语法' in message, message

        ok, message = check_merged_syntax(tmp_path, [good_name])
        assert ok is True, (good_name, message)
        assert message == ''

    # YAML 仅在环境安装 PyYAML 时参与校验。
    if importlib.util.find_spec('yaml') is not None:
        (tmp_path / 'bad.yaml').write_text('a: [1, 2\n', encoding='utf-8')
        (tmp_path / 'good.yml').write_text('a: [1, 2]\n', encoding='utf-8')
        ok, message = check_merged_syntax(tmp_path, ['bad.yaml'])
        assert ok is False
        assert 'bad.yaml' in message
        ok, message = check_merged_syntax(tmp_path, ['good.yml'])
        assert ok is True
        assert message == ''

    # 已删除文件与未知后缀应安全跳过。
    (tmp_path / 'note.unknown').write_text('任意内容 (((\n', encoding='utf-8')
    ok, message = check_merged_syntax(
        tmp_path, ['missing.json', 'missing.py', 'note.unknown']
    )
    assert ok is True
    assert message == ''


def test_default_high_risk_extra_patterns():
    """项目自定义高风险模式应支持通配符与路径关键词。"""
    hit, reasons = default_detect_high_risk_conflicts(
        ['modules/normal.py'], extra_patterns=['payments/*', 'billing']
    )
    assert hit is False
    assert reasons == []

    hit, reasons = default_detect_high_risk_conflicts(
        ['modules/payments/refund.py'], extra_patterns=['payments/*']
    )
    assert hit is True
    assert any('payments/*' in reason for reason in reasons)

    hit, reasons = default_detect_high_risk_conflicts(
        ['config/billing_rules.yaml'], extra_patterns=['billing']
    )
    assert hit is True
    assert any('billing' in reason for reason in reasons)

    # 删除路径命中自定义模式同样视为高风险。
    hit, reasons = default_detect_high_risk_conflicts(
        ['modules/normal.py'],
        deleted_paths=['modules/payments/old.py'],
        extra_patterns=['payments/*'],
    )
    assert hit is True
    assert any('payments/*' in reason for reason in reasons)


def test_build_arbiter_prompt_ecosystems_tags():
    """项目技术栈标签应透出并提示遵循对应语言语法规范。"""
    prompt = build_arbiter_prompt(
        conflict_entries=['src/app.js'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        policy='auto_last_intent',
        ecosystems=['Python', 'Node.js'],
    )
    assert '项目技术栈' in prompt
    assert 'Python' in prompt and 'Node.js' in prompt
    assert '语法规范' in prompt

    plain = build_arbiter_prompt(
        conflict_entries=['src/app.js'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        policy='auto_last_intent',
    )
    assert '项目技术栈' not in plain


def test_run_merge_arbiter_blocks_json_syntax_error(tmp_path):
    """非 Python 文件（JSON）语法错误也应被硬性拦截。"""
    (tmp_path / 'config.json').write_text('{"a": }\n', encoding='utf-8')

    async def fake_invoke(prompt, cwd=None):
        return _verdict_text('merged_both', '已合并。', 'high')

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['config.json'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        invoke_ai_fn=fake_invoke,
        max_repair_rounds=0,
    ))
    assert result['status'] == 'conflict_pending'
    assert result['decision'] == 'escalate_user'
    assert result['syntax_ok'] is False
    assert 'config.json' in result['syntax_error']
    assert '语法' in result['verify_failure_log']


def test_run_merge_arbiter_extra_high_risk_patterns_stop(tmp_path):
    """项目自定义高风险模式命中时应直接止损且不调用 AI。"""
    called = []

    async def fake_invoke(prompt, cwd=None):
        called.append(prompt)
        raise AssertionError('命中项目自定义高风险模式不应调用 AI')

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['modules/payments/refund.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        extra_high_risk_patterns=['payments/*'],
        invoke_ai_fn=fake_invoke,
    ))
    assert result['status'] == 'conflict_pending'
    assert result['decision'] == 'escalate_user'
    assert result['rounds'] == 0
    assert any('payments/*' in reason for reason in result['high_risk_reasons'])
    assert called == []


def test_run_merge_arbiter_default_verify_cmds(tmp_path):
    """未显式传入 verify_cmds 时应使用项目默认验测命令。"""
    (tmp_path / 'a.py').write_text('x = 1\n', encoding='utf-8')
    verify_calls = []

    async def fake_invoke(prompt, cwd=None):
        return _verdict_text('merged_both', '双方改动兼容保留。', 'high')

    async def fake_verify(staged_dir, cmds):
        verify_calls.append((staged_dir, list(cmds)))
        return True, '全部通过'

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['a.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        invoke_ai_fn=fake_invoke,
        run_verify_fn=fake_verify,
        default_verify_cmds=['npm test', 'pytest -q'],
    ))
    assert result['status'] == 'arbiter_merged'
    assert result['verify_passed'] is True
    assert verify_calls == [(str(tmp_path), ['npm test', 'pytest -q'])]


def test_run_merge_arbiter_explicit_verify_cmds_precedence(tmp_path):
    """显式传入 verify_cmds 时不应被项目默认验测命令覆盖。"""
    (tmp_path / 'a.py').write_text('x = 1\n', encoding='utf-8')
    verify_calls = []

    async def fake_invoke(prompt, cwd=None):
        return _verdict_text('merged_both', '双方改动兼容保留。', 'high')

    async def fake_verify(staged_dir, cmds):
        verify_calls.append((staged_dir, list(cmds)))
        return True, '全部通过'

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['a.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        verify_cmds=['pytest -q'],
        default_verify_cmds=['npm test'],
        invoke_ai_fn=fake_invoke,
        run_verify_fn=fake_verify,
    ))
    assert result['status'] == 'arbiter_merged'
    assert verify_calls == [(str(tmp_path), ['pytest -q'])]


def test_run_merge_arbiter_high_risk_redline(tmp_path):
    """高风险冲突应在无用户补充指令时直接止损，不调用 AI。"""
    (tmp_path / 'migration.sql').write_text('ALTER TABLE users ADD COLUMN x INT;\n', encoding='utf-8')
    called = []

    async def fake_invoke(prompt, cwd=None):
        called.append((prompt, cwd))
        raise AssertionError('高风险冲突不应调用 AI')

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=[{'path': 'db/migrations/001_add_users.sql'}],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        invoke_ai_fn=fake_invoke,
    ))
    assert result['status'] == 'conflict_pending'
    assert result['decision'] == 'escalate_user'
    assert result['high_risk_reasons']
    assert any('数据库迁移' in reason for reason in result['high_risk_reasons'])
    assert result['rounds'] == 0
    assert called == []


def test_run_merge_arbiter_custom_high_risk_checker(tmp_path):
    """外部高风险回调应覆盖内置规则并收到冲突与删除路径。"""
    seen = []

    def checker(conflict_paths, deleted_paths):
        seen.append((list(conflict_paths), list(deleted_paths)))
        return True, ['自定义红线命中']

    async def fake_invoke(prompt, cwd=None):
        raise AssertionError('命中自定义红线后不应调用 AI')

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=[{'path': 'modules/normal.py'}],
        deleted_paths=['modules/a.py', 'modules/b.py', 'modules/c.py', 'modules/d.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        invoke_ai_fn=fake_invoke,
        high_risk_checker=checker,
    ))
    assert result['status'] == 'conflict_pending'
    assert result['decision'] == 'escalate_user'
    assert result['high_risk_reasons'] == ['自定义红线命中']
    assert seen == [(['modules/normal.py'], ['modules/a.py', 'modules/b.py', 'modules/c.py', 'modules/d.py'])]


def test_run_merge_arbiter_manual_policy_blocks_auto_merge(tmp_path):
    """manual 策略且无用户补充指令时应直接升级人工。"""
    called = []

    async def fake_invoke(prompt, cwd=None):
        called.append(prompt)
        return _verdict_text()

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['modules/a.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        policy='manual',
        invoke_ai_fn=fake_invoke,
    ))
    assert result['status'] == 'conflict_pending'
    assert result['decision'] == 'escalate_user'
    assert result['rounds'] == 0
    assert called == []


def test_run_merge_arbiter_missing_invoker(tmp_path):
    """未配置 invoke_ai_fn 时应返回待处理并给出明确提示。"""
    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['modules/a.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        invoke_ai_fn=None,
    ))
    assert result['status'] == 'conflict_pending'
    assert result['decision'] == 'escalate_user'
    assert '未配置' in result['rationale']
    assert 'invoke_ai_fn' in result['message']


def test_run_merge_arbiter_ai_escalate_stops_immediately(tmp_path):
    """AI 返回 escalate_user 时应立即止损且不执行验测。"""
    (tmp_path / 'a.py').write_text('x = 1\n', encoding='utf-8')
    verify_calls = []

    async def fake_invoke(prompt, cwd=None):
        return _verdict_text('escalate_user', '双方需求直接矛盾，需要用户选择。', 'high')

    async def fake_verify(staged_dir, cmds):
        verify_calls.append((staged_dir, cmds))
        return True, 'ok'

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['a.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        invoke_ai_fn=fake_invoke,
        run_verify_fn=fake_verify,
        verify_cmds=['pytest -q'],
    ))
    assert result['status'] == 'conflict_pending'
    assert result['decision'] == 'escalate_user'
    assert result['rationale'] == '双方需求直接矛盾，需要用户选择。'
    assert result['verify_passed'] is False
    assert result['rounds'] == 1
    assert verify_calls == []


def test_run_merge_arbiter_success_and_user_instruction_overrides_high_risk(tmp_path):
    """用户补充指令可越过高风险拦截，成功合并时返回完整结果。"""
    (tmp_path / 'a.py').write_text('x = 1\n', encoding='utf-8')
    seen_calls = []
    verify_calls = []

    async def fake_invoke(prompt, cwd=None):
        seen_calls.append((prompt, cwd))
        return {
            'text': _verdict_text('merged_both', '双方改动兼容保留。', 'high'),
            'model': 'arbiter-model-x',
        }

    async def fake_verify(staged_dir, cmds):
        verify_calls.append((staged_dir, cmds))
        return True, '全部通过'

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=[{'path': 'db/migrations/001.sql'}],
        ours_context={'task': '甲任务', 'started_at': '2026-12-20T02:00:00Z'},
        theirs_context={'task': '乙任务', 'started_at': '2026-12-20T03:00:00Z'},
        verify_cmds=['pytest -q'],
        user_instruction='这是用户明确要求的融合方案',
        invoke_ai_fn=fake_invoke,
        run_verify_fn=fake_verify,
    ))
    assert result['status'] == 'arbiter_merged'
    assert result['verify_passed'] is True
    assert result['decision'] == 'merged_both'
    assert result['rationale'] == '双方改动兼容保留。'
    assert result['confidence'] == 'high'
    assert result['model'] == 'arbiter-model-x'
    assert result['rounds'] == 1
    assert len(seen_calls) == 1
    prompt, cwd = seen_calls[0]
    assert cwd == str(tmp_path)
    assert '这是用户明确要求的融合方案' in prompt
    assert '2026-12-20 10:00:00 UTC+8' in prompt
    assert '2026-12-20 11:00:00 UTC+8' in prompt
    assert verify_calls == [(str(tmp_path), ['pytest -q'])]


def test_run_merge_arbiter_blocks_residual_conflict_markers(tmp_path):
    """残留冲突标记必须被硬性拦截，即使 AI 声称已合并。"""
    (tmp_path / 'a.py').write_text(
        '<<<<<<< HEAD\nx = 1\n=======\nx = 2\n>>>>>>> theirs\n',
        encoding='utf-8',
    )

    async def fake_invoke(prompt, cwd=None):
        return _verdict_text('merged_both', '已合并。', 'high')

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['a.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        invoke_ai_fn=fake_invoke,
        max_repair_rounds=0,
    ))
    assert result['status'] == 'conflict_pending'
    assert result['decision'] == 'escalate_user'
    assert result['verify_passed'] is False
    assert result['remaining_conflict_paths'] == ['a.py']
    assert '残留合并冲突标记' in result['verify_failure_log']
    assert result['rounds'] == 1


def test_run_merge_arbiter_blocks_python_syntax_error(tmp_path):
    """Python 语法错误必须被硬性拦截。"""
    (tmp_path / 'bad.py').write_text('def broken(:\n    pass\n', encoding='utf-8')

    async def fake_invoke(prompt, cwd=None):
        return _verdict_text('prefer_theirs', '采用后发版本。', 'medium')

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['bad.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        invoke_ai_fn=fake_invoke,
        max_repair_rounds=0,
    ))
    assert result['status'] == 'conflict_pending'
    assert result['decision'] == 'escalate_user'
    assert result['verify_passed'] is False
    assert result['syntax_ok'] is False
    assert 'bad.py' in result['syntax_error']
    assert '语法' in result['verify_failure_log']


def test_run_merge_arbiter_repair_round_succeeds(tmp_path):
    """验测首轮失败后，应携带失败日志再调一轮 AI 并在复验通过后成功返回。"""
    (tmp_path / 'a.py').write_text('x = 1\n', encoding='utf-8')
    prompts = []
    verify_count = 0

    async def fake_invoke(prompt, cwd=None):
        prompts.append(prompt)
        return _verdict_text('merged_both', '完成兼容融合。', 'high')

    async def fake_verify(staged_dir, cmds):
        nonlocal verify_count
        verify_count += 1
        if verify_count == 1:
            return False, 'AssertionError: 语义冲突导致测试失败'
        return True, '复验通过'

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['a.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        verify_cmds=['pytest -q'],
        invoke_ai_fn=fake_invoke,
        run_verify_fn=fake_verify,
    ))
    assert result['status'] == 'arbiter_merged'
    assert result['verify_passed'] is True
    assert result['decision'] == 'merged_both'
    assert result['rounds'] == 2
    assert len(prompts) == 2
    assert 'AssertionError: 语义冲突导致测试失败' not in prompts[0]
    assert 'AssertionError: 语义冲突导致测试失败' in prompts[1]
    assert '上一轮校验或验测失败日志' in prompts[1]
    assert verify_count == 2


def test_run_merge_arbiter_repair_round_still_fails(tmp_path):
    """修复轮后验测仍失败时，应止损返回 conflict_pending 与 verify_passed=False。"""
    (tmp_path / 'a.py').write_text('x = 1\n', encoding='utf-8')
    prompts = []
    verify_count = 0

    async def fake_invoke(prompt, cwd=None):
        prompts.append(prompt)
        return _verdict_text('prefer_theirs', '采用后发版本。', 'medium')

    async def fake_verify(staged_dir, cmds):
        nonlocal verify_count
        verify_count += 1
        return False, f'第 {verify_count} 次验测失败'

    result = asyncio.run(run_merge_arbiter(
        staged_dir=tmp_path,
        workspace_dir=tmp_path,
        conflict_entries=['a.py'],
        ours_context={'task': '甲'},
        theirs_context={'task': '乙'},
        verify_cmds=['pytest -q'],
        invoke_ai_fn=fake_invoke,
        run_verify_fn=fake_verify,
    ))
    assert result['status'] == 'conflict_pending'
    assert result['decision'] == 'escalate_user'
    assert result['verify_passed'] is False
    assert result['rounds'] == 2
    assert len(prompts) == 2
    assert '第 1 次验测失败' in prompts[1]
    assert '第 2 次验测失败' in result['verify_failure_log']
    assert verify_count == 2
