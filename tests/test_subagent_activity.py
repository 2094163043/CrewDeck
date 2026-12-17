"""子代理实时进展摘要的状态、引擎格式与安全边界测试。"""

import json
from contextlib import closing

import pytest

from modules.cli_runners import StreamTurnAccumulator
from modules.db import HubDatabase
from modules.embedded_engines import event
from modules.subagent_activity import summarize_subagent_activity, summarize_tool_action


def check_summary(result):
    kind, text = result
    assert isinstance(kind, str) and isinstance(text, str)
    assert len(text) <= 92
    assert text == ' '.join(text.split())
    assert not any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in text)
    assert result == ('queued', '') or bool(kind) == bool(text)
    return kind, text


@pytest.mark.parametrize(('kwargs', 'expected'), [
    (dict(status='queued'), ('queued', '')),
    (dict(status='running', routing_reason='排队等锁：另一个写任务', last_tool={'title': 'read', 'status': 'running'}),
     ('queued', '')),
    (dict(status='running', last_tool={'title': 'Tool: Read', 'detail': {'file_path': '/tmp/modules/db.py'}, 'status': 'running'}),
     ('tool', '正在读取 modules/db.py')),
    (dict(status='running', last_tool={'title': 'update_steps', 'detail': {'steps': [
        {'status': 'completed', 'title': '旧步骤'},
        {'status': 'in_progress', 'activeForm': '核对数据库摘要'}]}, 'status': 'done'}),
     ('step', '当前步骤：核对数据库摘要')),
    (dict(status='running', last_tool={'title': 'read_file', 'detail': {'path': 'a.py'}, 'status': 'done'}),
     ('thinking', '正在分析下一步 · 刚完成：读取 a.py')),
    (dict(status='running', last_tool={'title': 'edit_file', 'detail': {'file_path': 'a.py'}, 'status': 'error'}),
     ('thinking', '正在处理异常 · 上一步失败：编辑 a.py')),
    (dict(status='running', tool_count=1, content_len=20, content_head='开头', content_tail='**已完成**。\n正在整理 最终结果！后文'),
     ('writing', '正在输出：后文')),
    (dict(status='running', content_len=10, content_head='```python\nprint(1)\n```'),
     ('writing', '正在整理输出…')),
    (dict(status='running', thinking_len=10, thinking_tail='推理过程\n**定位摘要查询逻辑**'),
     ('thinking', '正在思考：定位摘要查询逻辑')),
    (dict(status='running', thinking_len=10, thinking_tail='**{"bad": "json"}**'),
     ('thinking', '正在思考方案…')),
    (dict(status='running'), ('starting', '正在启动并读取任务…')),
    (dict(status='running', tool_count=2), ('', '')),
    (dict(status='done', changed_files=['/x/a.py', '/y/a.py', 'b.js', '/tmp/c.css']),
     ('done', '已变更 3 个文件：a.py、b.js 等')),
    (dict(status='done', changed_files='["/x/a.py", "b.js"]'),
     ('done', '已变更 2 个文件：a.py、b.js')),
    (dict(status='done', changed_files=['a.py']), ('done', '已变更 1 个文件：a.py')),
    (dict(status='done', content_head='# 结果\n**已完成** [摘要](https://example.test)。后续', content_tail='尾部'),
     ('done', '结果：已完成 摘要')),
    (dict(status='done', last_tool={'title': 'read_file', 'detail': {'path': '/x/a.py'}}),
     ('done', '最后操作：读取 x/a.py')),
    (dict(status='done', change_summary='修改了  两个模块'), ('done', '修改了 两个模块')),
    (dict(status='done', change_summary='快照不完整'), ('', '')),
    (dict(status='done', change_summary='未记录'), ('', '')),
    (dict(status='done'), ('', '')),
    (dict(status='error', last_tool={'title': 'read_file', 'detail': {'path': 'a.py'}, 'status': 'running'}),
     ('stopped', '中断前正在读取 a.py')),
    (dict(status='error', last_tool={'title': 'read_file', 'detail': {'path': 'a.py'}, 'status': 'error'}),
     ('stopped', '最后一步失败：读取 a.py')),
    (dict(status='error', last_tool={'title': 'read_file', 'detail': {'path': 'a.py'}, 'status': 'done'}),
     ('stopped', '最后一步：读取 a.py')),
    (dict(status='error'), ('', '')),
    (dict(status='cancelled', content_len=3), ('stopped', '最后阶段：整理输出中')),
    (dict(status='interrupted', thinking_len=3), ('stopped', '最后阶段：思考分析中')),
    (dict(status='cancelled'), ('', '')),
    (dict(status='interrupted'), ('', '')),
    (dict(status=''), ('', '')),
])
def test_status_summary(kwargs, expected):
    assert check_summary(summarize_subagent_activity(**kwargs)) == expected


@pytest.mark.parametrize(('title', 'detail', 'running', 'expected'), [
    ('update_steps', {'steps': [{'status': 'running', 'content': '实现摘要'}]}, True, ('step', '当前步骤：实现摘要')),
    ('taskCreate', {'todos': [{'status': 'in_progress', 'title': '执行测试'}]}, True, ('step', '当前步骤：执行测试')),
    ('todo_write', {'subject': '补充测试'}, False, ('step', '当前步骤：补充测试')),
    ('run_subagent', {'task': '检查数据库并修复问题'}, True, ('tool', '正在委派下属子代理：检查数据库并修复问题')),
    ('invoke_subagent', {}, False, ('tool', '委派下属子代理')),
    ('view_file_outline', {'Path': '/work/pkg/module.py'}, True, ('tool', '正在读取 pkg/module.py')),
    ('view_code_item', {'TargetFile': 'module.py'}, False, ('tool', '读取 module.py')),
    ('read_file', '/work/pkg/module.py', True, ('tool', '正在读取 pkg/module.py')),
    ('read', {'directory_path': '/work/pkg'}, False, ('tool', '读取 work/pkg')),
    ('write_to_file', {'FilePath': 'a.txt'}, True, ('tool', '正在写入 a.txt')),
    ('create', {}, False, ('tool', '写入文件')),
    ('multi_replace_file_content', {'AbsolutePath': '/work/modules/db.py'}, True, ('tool', '正在编辑 modules/db.py')),
    ('apply_patch', '*** Begin Patch\n*** Update File: src/old.py\n*** End Patch', True,
     ('tool', '正在编辑 src/old.py')),
    ('edit_file', '--- a/a.py\n+++ b/pkg/a.py\n@@ -1 +1 @@', False, ('tool', '编辑 pkg/a.py')),
    ('edit_file', '--- a/a.py\n+++ pkg/a.py\n@@ -1 +1 @@', False, ('tool', '编辑 pkg/a.py')),
    ('修改文件: /work/pkg/a.py', '', True, ('tool', '正在编辑 pkg/a.py')),
    ('grep_search', {'pattern': 'subagent_activity'}, True, ('tool', '正在搜索 subagent_activity')),
    ('find_by_name', {'Query': '*.js'}, False, ('tool', '搜索 *.js')),
    ('list_dir', {'DirectoryPath': '/work/src'}, True, ('tool', '正在查看目录 work/src')),
    ('ls', {}, False, ('tool', '检索文件')),
    ('search_web', {'query': '新闻'}, True, ('tool', '正在检索网页：新闻')),
    ('web_search', {}, False, ('tool', '检索网页')),
    ('skill', {'skill': 'code-review'}, True, ('tool', '正在读取技能：code-review')),
    ('unknown_tool', {}, True, ('tool', '正在调用 unknown_tool')),
    ('Tool: mystery', {}, False, ('tool', '调用 mystery')),
])
def test_tool_types(title, detail, running, expected):
    assert check_summary(summarize_tool_action(title, detail, running=running)) == expected


def test_pi_truncated_json_detail():
    # 模拟 Pi 在 800 字处直接截断，未闭合的字符串也要安全提取。
    detail = json.dumps({'file_path': '/work/modules/db.py', 'old_string': 'x' * 900}, ensure_ascii=False)[:800]
    assert not detail.endswith('}')
    assert summarize_tool_action('Tool: Edit', detail) == ('tool', '正在编辑 modules/db.py')
    assert summarize_tool_action('edit', '{bad json') == ('tool', '正在编辑文件')


def test_droid_single_quoted_detail():
    detail = "{'file_path': '/work/pkg/a.py', 'command': 'pytest -q'}"
    assert summarize_tool_action('read_file', detail) == ('tool', '正在读取 pkg/a.py')
    assert summarize_tool_action('Bash', detail) == ('tool', '正在运行测试：pytest -q')
    # 非法字符串不会触发任何形式的动态求值。
    assert summarize_tool_action('read_file', "{'file_path': __import__('os').system('false')}") == (
        'tool', '正在读取文件')


def test_quoted_parentheses_in_extracted_command():
    expected = ('tool', '正在执行命令：python3 -c "print(1)"')
    assert summarize_tool_action('bash', "{'command': 'python3 -c \"print(1)\"'}") == expected
    # 未闭合的 Pi JSON 也按同一规则提取，裸表达式则继续拒绝。
    assert summarize_tool_action('bash', '{"command": "python3 -c \\\"print(1)\\\"", "text": "截断') == expected


def test_codex_shell_and_agy_direct_command():
    assert summarize_tool_action('Shell: git status --short', '') == ('tool', '正在核对工作区变更')
    assert summarize_tool_action('bash', '/usr/bin/git diff --stat') == ('tool', '正在核对工作区变更')
    assert summarize_tool_action('execute', 'rg modules') == ('tool', '正在执行命令：rg modules')
    assert summarize_tool_action('exec_command', {'CommandLine': 'python3 -m py_compile modules/db.py'}) == (
        'tool', '正在执行编译检查')
    # JSON 字符串形式的 last_tool 同样可用。
    assert summarize_subagent_activity(status='running', last_tool=json.dumps(
        {'title': 'Shell: git diff', 'status': 'running'})) == ('tool', '正在核对工作区变更')
    assert summarize_subagent_activity(status='running', last_tool='{非法') == ('starting', '正在启动并读取任务…')


@pytest.mark.parametrize('engine', ['Claude', 'WorkBuddy'])
def test_natural_language_command_description(engine):
    tool = {'title': 'Bash', 'detail': {'command': 'pytest -q', 'description': f'{engine}：运行模块测试'},
            'status': 'running'}
    assert summarize_subagent_activity(status='running', last_tool=tool) == (
        'tool', f'正在执行：{engine}：运行模块测试')
    tool['status'] = 'done'
    assert summarize_subagent_activity(status='done', last_tool=tool) == (
        'done', f'最后操作：{engine}：运行模块测试')


@pytest.mark.parametrize(('command', 'expected'), [
    ('/bin/bash -lc "cd /tmp && pytest -q tests/test_a.py"', '运行测试：pytest -q tests/test_a.py'),
    ("bash -lc 'cd /tmp; npm test'", '运行测试：npm test'),
    ("sh -c 'node --test tests/a.test.js'", '运行测试：node --test tests/a.test.js'),
    ('python3 -m unittest tests.test_a', '运行测试：python3 -m unittest tests.test_a'),
    ('python3 -m compileall -q modules', '执行编译检查'),
    ('python3 -c "import py_compile"', '执行编译检查'),
    ('node scripts/build_app_js.mjs', '构建前端产物'),
    ('node tools/build_js_bundle.mjs', '构建前端产物'),
    ('python3 scripts/compress_static_assets.py', '构建前端产物'),
    ('npm run build', '构建前端产物'),
    ('bash scripts/bluegreen_deploy.sh --check', '执行蓝绿发布或巡检'),
    ('sha256sum static/app.js', '校验文件一致性'),
    ('cmp a.txt b.txt', '校验文件一致性'),
    ('podman exec app pytest -q', '容器内验证：podman exec app pytest -q'),
    ('docker compose ps', '容器内验证：docker compose ps'),
    ('tailai-subagent 检查接口', '委派下属子代理'),
])
def test_shell_command_classification(command, expected):
    assert summarize_tool_action('shell', command, running=False) == ('tool', expected)


def test_shell_prefix_cleanup_and_fallbacks():
    command = """# 无关注释
set -euo pipefail
cd /work
unset PYTHONPATH && sudo -n timeout 30 PYTHONDONTWRITEBYTECODE=1 PYTEST_ADDOPTS='-x' pytest -q
"""
    assert summarize_tool_action('bash', command) == ('tool', '正在运行测试：pytest -q')
    assert summarize_tool_action('bash', "set -e\ncd /tmp;\n# 空命令") == ('tool', '正在执行命令')
    assert summarize_tool_action('bash', 'echo ok') == ('tool', '正在执行命令：echo ok')
    assert summarize_tool_action('bash', {'summary': '   '}) == ('tool', '正在执行命令')


def test_inline_python_heredoc():
    command = """python3 - <<'PY'
from pathlib import Path
Path('static/app.js').write_text('x')
Path('static/app.css').write_text('y')
PY"""
    assert summarize_tool_action('bash', command) == ('tool', '正在运行脚本（处理 app.js、app.css）')
    assert summarize_tool_action('bash', "python3 - <<'PY'\nprint('ok')\nPY", running=False) == (
        'tool', '运行 Python 脚本')
    assert summarize_tool_action('bash', "python3 - <<'PY'\nprint('ok')\nPY") == (
        'tool', '正在运行 Python 脚本')


@pytest.mark.parametrize('secret', [
    'Bearer abcdef123456',
    'sk-abcdefghijklmnop',
    'API_KEY=abcdef',
    'MY_TOKEN="abcdef"',  # privacy-audit: ignore
    "PASSWORD='abcdef'",
    'GITHUB_SECRET=abcdef',
])
def test_command_credentials_never_leak(secret):
    command = f'curl -H "Authorization: {secret}" https://example.test'
    result = check_summary(summarize_tool_action('bash', command))
    assert '***' in result[1]
    assert 'abcdef' not in result[1]
    # 摘要描述和最终文本出口也使用同一套脱敏。
    result = check_summary(summarize_tool_action('shell', {'command': 'true', 'description': secret}))
    assert 'abcdef' not in result[1]
    result = check_summary(summarize_subagent_activity(status='done', change_summary=secret))
    assert 'abcdef' not in result[1]


def test_single_line_length_and_empty_inputs():
    long_text = '  第一行\n第二行\t' + '长' * 200
    cases = [
        summarize_subagent_activity(status='running', content_len=1, content_tail=long_text),
        summarize_subagent_activity(status='done', content_head=long_text),
        summarize_subagent_activity(status='running', thinking_len=1, thinking_tail='**' + '长' * 100 + '**'),
        summarize_tool_action('read_file', {'path': '/a/' + '长' * 200}),
        summarize_tool_action('grep', {'pattern': long_text}),
        summarize_tool_action('unknown_' + '长' * 200, {}),
    ]
    for result in cases:
        kind, text = check_summary(result)
        assert text.endswith('…')
        assert kind
    assert summarize_tool_action('read_file', {'path': '/a/' + 'b' * 100})[1].endswith('…')
    assert len(summarize_tool_action('read_file', {'path': '/a/' + 'b' * 100})[1]) <= 92
    assert summarize_tool_action('read_file', {'path': 'src/old.py'}) == ('tool', '正在读取 src/old.py')
    assert summarize_tool_action('', '') == ('tool', '正在调用 未知工具')
    assert summarize_subagent_activity(status='done', changed_files='损坏', change_summary='') == ('', '')


@pytest.mark.parametrize('status', ['running', 'error'])
@pytest.mark.parametrize(('first_line', 'summary'), [
    ("bash -c 'cat > modules/db.py' <<'JS'", 'cat > modules/db.py'),
    ("node <<'JS'", "node <<'JS'"),
])
def test_long_tool_event_keeps_running_status_and_heredoc_head(status, first_line, summary):
    command = first_line + '\n' + ('const value = "' + 'x' * 120 + '";\n') * 8 + 'JS'
    if first_line.startswith('bash'):
        command += "'"
    detail = json.dumps({'command': command}, ensure_ascii=False)[:800]
    last_tool = json.dumps({'title': 'bash', 'detail': detail,
                            'output': 'x' * 300, 'status': 'running'}, ensure_ascii=False, separators=(',', ':'))
    assert len(last_tool) > 900
    assert '"status":"running"' in last_tool[-80:]
    result = check_summary(summarize_subagent_activity(status=status, last_tool=last_tool))
    assert result[0] in ('stopped', 'tool')
    assert result[1].endswith('执行命令：' + summary)
    assert 'const value' not in result[1] and 'console.log' not in result[1]


@pytest.mark.parametrize('kind', ['tool_execution_start', 'tool_execution_update', 'tool_execution_end'])
def test_pi_edit_args_put_path_before_long_edits(kind):
    acc = StreamTurnAccumulator('pi')
    args = {'edits': [{'oldText': 'x' * 2000, 'newText': 'y' * 2000}], 'path': 'modules/db.py'}
    event(acc, dict(type=kind, toolCallId='edit-1', toolName='edit', args=args))
    detail = acc.tool_events[-1]['detail']
    assert len(args['edits'][0]['oldText']) == 2000
    assert detail.startswith('{"path": "modules/db.py"')
    assert 'modules/db.py' in detail[:800]
    last_tool = json.dumps(acc.tool_events[-1], ensure_ascii=False)
    expected = ('thinking', '正在分析下一步 · 刚完成：编辑 modules/db.py') if kind.endswith('_end') else (
        'tool', '正在编辑 modules/db.py')
    assert summarize_subagent_activity(status='running', last_tool=last_tool) == expected


def test_database_activity_is_consistent_and_summary_stays_light(tmp_path):
    with closing(HubDatabase(tmp_path / 'activity.db')) as db:
        tid = db.create_thread()['id']
        mid = db.add_message(tid, 'assistant')['id']
        root = db.create_subagent_run('sa_activity_root', thread_id=tid, message_id=mid, task='集成核验')
        child = db.create_subagent_run('sa_activity_child', thread_id=tid, message_id=mid,
                                       parent_run_id=root['id'], depth=2, task='编辑数据库')
        command = "node <<'JS'\n" + 'console.log("body");\n' * 30 + 'JS'
        tool = dict(title='bash', status='running',
                    detail=json.dumps({'command': command}, ensure_ascii=False)[:800], output='x' * 1200)
        db.update_subagent_run(root['id'], thinking='根任务思考', content='根任务结果',
                               tool_events=[dict(title='read', detail={'path': 'a.py'}, status='done')],
                               tool_count=1, status='done', changed_files=['modules/db.py'], stage_metrics={})
        db.update_subagent_run(child['id'], thinking='子任务思考', content='', tool_events=[tool],
                               tool_count=1, status='running', stage_metrics={'usage_source': 'reported'})

        runs = db.list_subagent_runs_for_message(tid, mid)
        expected = {run['id']: (run['activity_kind'], run['activity_text']) for run in runs}
        assert expected[root['id']] == ('done', '已变更 1 个文件：db.py')
        assert expected[child['id']] == ('tool', "正在执行命令：node <<'JS'")

        def check_summary(run):
            assert (run['activity_kind'], run['activity_text']) == expected[run['id']]
            assert not any(key.startswith('_act_') for key in run)
            assert 'thinking' not in run and 'content' not in run and 'tool_events_json' not in run

        for run in runs:
            check_summary(run)
        assert runs[0]['stage_metrics'] == {}
        assert runs[1]['stage_metrics'] == {'usage_source': 'reported'}
        for slim in (True, False):
            messages = db.list_messages(tid, slim=slim)
            assert messages[0]['subagent_runs'] == runs
            page = db.message_page(tid, slim=slim)['messages']
            assert page[0]['subagent_runs'] == runs
        assert db.message_trace(tid, mid)['subagent_runs'] == runs

        root_detail = db.get_subagent_run(root['id'])
        assert (root_detail['activity_kind'], root_detail['activity_text']) == expected[root['id']]
        assert root_detail['thinking'] == '根任务思考' and root_detail['content'] == '根任务结果'
        assert root_detail['tool_events'] and root_detail['stage_metrics'] == {}
        assert root_detail['children'] == [runs[1]]
        check_summary(root_detail['children'][0])
        child_detail = db.get_subagent_run(child['id'])
        assert (child_detail['activity_kind'], child_detail['activity_text']) == expected[child['id']]
        assert child_detail['stage_metrics'] == {'usage_source': 'reported'}
        assert child_detail['children'] == []
