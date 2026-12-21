"""体验升级第 1 波底座测试：threads 幂等迁移与暂搁/引擎历史/本轮变更文件、
inspect_workspace_git 的 only_files 过滤、workspace_preview 下载头与路径校验。"""
import json
import sqlite3
import subprocess
import time
from pathlib import Path

import pytest

from modules import workbench_ops as ops
from modules import workspace_preview as wp
from modules.db import HubDatabase


@pytest.fixture
def db(tmp_path):
    return HubDatabase(tmp_path / 'hub.db')


@pytest.fixture
def ws(tmp_path):
    """注册到 allowed_workspaces 的临时工作区。"""
    root = tmp_path / 'ws'
    root.mkdir()
    return root, [{'path': str(root)}]


def _thread_columns(db_path) -> dict[str, str]:
    with sqlite3.connect(str(db_path)) as conn:
        rows = conn.execute('PRAGMA table_info(threads)').fetchall()
    return {row[1]: row[4] for row in rows}


# ---------- db 幂等迁移与基础序列化 ----------

def test_threads_migration_is_idempotent(tmp_path):
    db = HubDatabase(tmp_path / 'db')
    columns = _thread_columns(db.db_path)
    assert columns['snooze_until'] == '0'
    assert columns['engine_history_json'] == "'[]'"
    assert columns['last_turn_changed_files_json'] == "'[]'"
    # 重复初始化不得报错，默认值保持稳定（蓝绿双槽同时启动的安全前提）。
    HubDatabase(db.db_path)
    HubDatabase(db.db_path)
    assert _thread_columns(db.db_path) == columns
    tid = db.create_thread()['id']
    thread = db.get_thread(tid)
    assert thread['snooze_until'] == 0.0
    assert thread['is_snoozed'] is False
    assert thread['engine_history'] == ['agy']
    assert thread['last_turn_changed_files'] == []
    # 列表接口同样携带解析后的派生字段。
    listed = db.list_threads()[0]
    assert listed['engine_history'] == ['agy'] and listed['is_snoozed'] is False


def test_set_thread_snooze_states_and_updated_at(db):
    tid = db.create_thread()['id']
    updated_at = db.get_thread(tid)['updated_at']
    # 0 = 取消暂搁
    thread = db.set_thread_snooze(tid, 0)
    assert thread['snooze_until'] == 0.0 and thread['is_snoozed'] is False
    # -1 = 无限期暂搁
    thread = db.set_thread_snooze(tid, -1)
    assert thread['snooze_until'] == -1.0 and thread['is_snoozed'] is True
    # 未来时间 = 暂搁中
    thread = db.set_thread_snooze(tid, time.time() + 3600)
    assert thread['is_snoozed'] is True
    # 已过期 = 不再暂搁
    thread = db.set_thread_snooze(tid, time.time() - 30)
    assert thread['is_snoozed'] is False
    # 暂搁是整理动作，不允许刷新 updated_at。
    assert db.get_thread(tid)['updated_at'] == updated_at
    # 未知会话返回 None，非法数值直接拒绝。
    assert db.set_thread_snooze('missing', -1) is None
    with pytest.raises(ValueError):
        db.set_thread_snooze(tid, float('nan'))


def test_record_thread_engine_dedup_truncate_and_updated_at(db):
    tid = db.create_thread(preferred_engine='agy')['id']
    updated_at = db.get_thread(tid)['updated_at']
    assert db.record_thread_engine(tid, 'codex') == ['codex']
    assert db.record_thread_engine(tid, 'agy') == ['codex', 'agy']
    # 重复记录最新引擎是幂等的：位置不变，不产生重复项。
    assert db.record_thread_engine(tid, 'agy') == ['codex', 'agy']
    assert db.record_thread_engine(tid, 'droid', max_items=2) == ['agy', 'droid']
    thread = db.get_thread(tid)
    assert thread['engine_history'] == ['agy', 'droid']
    assert thread['updated_at'] == updated_at
    # 空引擎名不写入，未知会话安全返回空列表。
    assert db.record_thread_engine(tid, '  ') == ['agy', 'droid']
    assert db.record_thread_engine('missing', 'agy') == []


def test_engine_history_fallback_keeps_legacy_tests(db):
    tid = db.create_thread(preferred_engine='codex')['id']
    # 未记录任何引擎时安全回退到 preferred_engine，不破坏旧调用方。
    assert db.get_thread(tid)['engine_history'] == ['codex']
    # 记录后回退逻辑被真实历史取代。
    db.record_thread_engine(tid, 'claude')
    assert db.get_thread(tid)['engine_history'] == ['claude']


# ---------- 本轮变更文件：保存 / 合并查询 ----------

def test_save_thread_turn_changed_files_normalizes(db):
    tid = db.create_thread()['id']
    updated_at = db.get_thread(tid)['updated_at']
    saved = db.save_thread_turn_changed_files(
        tid, ['./src/a.py', 'src/a.py', '..', '/abs/path', '', 'src/b.py', 123, 'src\\c.py'])
    assert saved == ['src/a.py', 'src/b.py', 'src/c.py']
    assert db.get_thread(tid)['last_turn_changed_files'] == ['src/a.py', 'src/b.py', 'src/c.py']
    assert db.get_thread(tid)['updated_at'] == updated_at
    # 超出 max_items 时按原始顺序截断；未知会话不写入。
    assert db.save_thread_turn_changed_files(tid, [f'f{i}.py' for i in range(9)], max_items=4) == \
        [f'f{i}.py' for i in range(4)]
    assert db.get_thread(tid)['last_turn_changed_files'] == [f'f{i}.py' for i in range(4)]
    assert db.save_thread_turn_changed_files('missing', ['x.py']) == []


def test_get_thread_turn_changed_files_merges_subagent_runs(db):
    tid = db.create_thread()['id']
    msg1 = db.add_message(tid, 'assistant', '第一轮', status='done')['id']
    run1 = db.create_subagent_run(thread_id=tid, message_id=msg1)
    db.update_subagent_run(run1['id'], changed_files=['old/one.py', 'old/two.py'], status='done')
    # 尚无持久化列表时也能从子代理记录取到本轮变更。
    assert db.get_thread_turn_changed_files(tid) == ['old/one.py', 'old/two.py']
    msg2 = db.add_message(tid, 'assistant', '第二轮', status='done')['id']
    run2 = db.create_subagent_run(thread_id=tid, message_id=msg2)
    db.update_subagent_run(run2['id'], changed_files=['new/only.py'], status='done')
    db.save_thread_turn_changed_files(tid, ['src/a.py', 'new/only.py', 'src/a.py'])
    # 持久化列表在前，最新一条有变更消息的子代理文件追加其后，整体去重保序。
    assert db.get_thread_turn_changed_files(tid) == ['src/a.py', 'new/only.py']
    # 没有任何记录的会话返回空列表；未知会话同样安全。
    tid2 = db.create_thread()['id']
    assert db.get_thread_turn_changed_files(tid2) == []
    assert db.get_thread_turn_changed_files('missing') == []


# ---------- 子代理谱系树 ----------

def test_list_thread_subagent_tree_assembles_nested_stats(db):
    tid = db.create_thread()['id']
    msg = db.add_message(tid, 'assistant', '编排回合', status='done')['id']
    root = db.create_subagent_run(thread_id=tid, message_id=msg, task='主实现任务', harness='workbuddy')
    time.sleep(0.002)
    child = db.create_subagent_run(thread_id=tid, message_id=msg, parent_run_id=root['id'], depth=2,
                                   stage_metrics={'account_id': 'acc-1', 'account_label': '一号账号',
                                                  'cost_usd': 0.0123, 'tokens': 456})
    time.sleep(0.002)
    grand = db.create_subagent_run(thread_id=tid, message_id=msg, parent_run_id=child['id'], depth=3, task='二级盲审')
    db.update_subagent_run(root['id'], status='done')
    db.update_subagent_run(grand['id'], status='done')
    tree = db.list_thread_subagent_tree(tid)
    assert tree['stats'] == {'total': 3, 'running': 1, 'done': 2, 'error': 0, 'cancelled': 0}
    assert len(tree['roots']) == 1
    assert set(tree['nodes']) == {root['id'], child['id'], grand['id']}
    root_node = tree['roots'][0]
    assert root_node['id'] == root['id'] and root_node['status'] == 'done'
    assert [c['id'] for c in root_node['children']] == [child['id']]
    child_node = root_node['children'][0]
    assert child_node['parent_run_id'] == root['id']
    assert child_node['account_id'] == 'acc-1' and child_node['account_label'] == '一号账号'
    assert child_node['cost_usd'] == pytest.approx(0.0123) and child_node['tokens'] == 456
    assert [g['id'] for g in child_node['children']] == [grand['id']]
    assert child_node['children'][0]['status'] == 'done'


def test_list_thread_subagent_tree_limit_and_empty(db):
    tid = db.create_thread()['id']
    # 无运行记录的会话返回空树与全零统计。
    empty = db.list_thread_subagent_tree(tid)
    assert empty == {'nodes': {}, 'roots': [],
                     'stats': {'total': 0, 'running': 0, 'done': 0, 'error': 0, 'cancelled': 0}}
    msg = db.add_message(tid, 'assistant', '回合', status='done')['id']
    root = db.create_subagent_run(thread_id=tid, message_id=msg, task='根')
    time.sleep(0.002)
    child = db.create_subagent_run(thread_id=tid, message_id=msg, parent_run_id=root['id'], depth=2, task='子')
    time.sleep(0.002)
    grand = db.create_subagent_run(thread_id=tid, message_id=msg, parent_run_id=child['id'], depth=3, task='孙')
    # limit 截断取最近 N 条：父节点不在窗口内时子节点升级为根，保证树结构始终自洽。
    tree = db.list_thread_subagent_tree(tid, limit=2)
    assert tree['stats']['total'] == 2
    assert set(tree['nodes']) == {child['id'], grand['id']}
    assert [node['id'] for node in tree['roots']] == [child['id']]
    assert tree['roots'][0]['children'][0]['id'] == grand['id']
    full = db.list_thread_subagent_tree(tid, limit=10)
    assert [node['id'] for node in full['roots']] == [root['id']]


# ---------- inspect_workspace_git 的 only_files 过滤 ----------

def _git(ws, *args):
    subprocess.run(['git', '-c', 'user.name=测试', '-c', 'user.email=test@example.invalid',
                    '-C', str(ws), *args], capture_output=True, check=True, timeout=10)


@pytest.fixture
def git_ws(ws):
    root, allowed = ws
    _git(root, 'init', '-q')
    (root / 'tracked').write_text('之前\n')
    _git(root, 'add', 'tracked')
    _git(root, 'commit', '-qm', '初始')
    (root / 'tracked').write_text('之后\n')
    (root / '新 文件').write_text('新增\n')
    (root / 'skip.txt').write_text('略过\n')
    return root, allowed


def test_inspect_workspace_git_backward_compatible(git_ws):
    root, allowed = git_ws
    info = ops.inspect_workspace_git(str(root), allowed)
    assert info['is_git'] is True
    assert info['summary'] == {'changed': 3, 'insertions': 3, 'deletions': 1}
    assert {row['path'] for row in info['files']} == {'tracked', '新 文件', 'skip.txt'}
    assert all(mark in info['diff'] for mark in ('-之前', '+之后', '+新增', '+略过'))
    # 未传 only_files 时保持原行为：不做本轮过滤，无新增语义键。
    assert info['filtered_by_turn'] is False and info['turn_files_count'] == 0
    single = ops.inspect_workspace_git(str(root), allowed, 'tracked')
    assert '新增' not in single['diff'] and '-之前' in single['diff']
    assert ops.inspect_workspace_git(str(root), allowed, max_diff_chars=5)['truncated']


def test_inspect_workspace_git_only_files_filter(git_ws):
    root, allowed = git_ws
    info = ops.inspect_workspace_git(str(root), allowed, only_files=['tracked'])
    assert info['filtered_by_turn'] is True and info['turn_files_count'] == 1
    assert [row['path'] for row in info['files']] == ['tracked']
    assert info['summary'] == {'changed': 1, 'insertions': 1, 'deletions': 1,
                               'files_count': 1, 'added': 1, 'removed': 1}
    assert '-之前' in info['diff'] and '+之后' in info['diff']
    assert '新增' not in info['diff'] and '略过' not in info['diff']


def test_inspect_workspace_git_only_files_edges(git_ws):
    root, allowed = git_ws
    # 空集合：命中 0 个文件，diff 为空但过滤标记仍然成立。
    empty = ops.inspect_workspace_git(str(root), allowed, only_files=[])
    assert empty['filtered_by_turn'] is True and empty['turn_files_count'] == 0
    assert empty['files'] == [] and empty['diff'] == ''
    assert empty['summary']['files_count'] == 0 and empty['summary']['added'] == 0
    # target_file 不在命中集合中：返回空 diff，但文件列表仍按本轮过滤。
    miss = ops.inspect_workspace_git(str(root), allowed, 'tracked', only_files=['新 文件'])
    assert miss['diff'] == '' and miss['turn_files_count'] == 1
    assert [row['path'] for row in miss['files']] == ['新 文件']
    # target_file 在命中集合中：只拼装该文件的 diff。
    hit = ops.inspect_workspace_git(str(root), allowed, 'tracked', only_files=['tracked', '新 文件'])
    assert '-之前' in hit['diff'] and '+之后' in hit['diff'] and '新增' not in hit['diff']
    # 路径规范化：./ 前缀与重复条目等价归一，非法路径静默丢弃。
    norm = ops.inspect_workspace_git(str(root), allowed,
                                     only_files=['./tracked', 'tracked', '/etc/passwd', '../escape', ''])
    assert [row['path'] for row in norm['files']] == ['tracked']
    # 未跟踪文件的全量过滤：命中文件逐一拼装 unified diff。
    untracked = ops.inspect_workspace_git(str(root), allowed, only_files=['新 文件', 'skip.txt'])
    assert sorted(row['path'] for row in untracked['files']) == ['skip.txt', '新 文件']
    assert '+新增' in untracked['diff'] and '+略过' in untracked['diff']


def test_inspect_workspace_git_not_a_repo(ws):
    root, allowed = ws
    info = ops.inspect_workspace_git(str(root), allowed, only_files=['a.py'])
    assert info['is_git'] is False
    assert info['filtered_by_turn'] is True and info['turn_files_count'] == 0


# ---------- workspace_preview：路径校验与下载头 ----------

def test_resolve_file_within_workspace_accepts_abs_and_rel(ws, tmp_path):
    root, allowed = ws
    docs = root / 'docs'
    docs.mkdir()
    (docs / 'a.md').write_text('# 正文')
    abs_path, rel = wp.resolve_file_within_workspace('docs/a.md', str(root), allowed)
    assert abs_path == docs / 'a.md' and rel == 'docs/a.md'
    abs_path, rel = wp.resolve_file_within_workspace(str(root / 'docs' / 'a.md'), str(root), allowed)
    assert abs_path == docs / 'a.md' and rel == 'docs/a.md'
    # 反斜杠与 ./ 前缀同样归一。
    assert wp.resolve_file_within_workspace('./docs\\a.md', str(root), allowed)[1] == 'docs/a.md'


def test_resolve_file_within_workspace_rejects_escapes(ws, tmp_path):
    root, allowed = ws
    (root / 'docs').mkdir()
    (root / 'docs' / 'a.md').write_text('x')
    outside = tmp_path / 'outside.txt'
    outside.write_text('secret')
    (root / 'link.md').symlink_to(outside)
    (root / '.env').write_text('K=1')
    for bad in ('../outside.txt', str(outside), str(root / 'link.md'), '.env',
                str(root / '.env'), 'docs/missing.md', '/etc/passwd', ''):
        with pytest.raises(ValueError):
            wp.resolve_file_within_workspace(bad, str(root), allowed)


def test_build_download_headers_rfc5987_and_injection_guard():
    headers = wp.build_download_headers(Path('周报 最终版.md'))
    disposition = headers['Content-Disposition']
    assert headers == {'Content-Disposition': disposition}
    assert disposition.startswith('attachment; ')
    # ASCII fallback 保留扩展名；UTF-8 percent-encoding 命中中文与空格转义。
    assert disposition.startswith('attachment; filename="download.md"; filename*=UTF-8\'\'')
    assert "%E5%91%A8%E6%8A%A5" in disposition and '%20' in disposition and disposition.endswith('.md')
    # 纯 ASCII 文件名原样回退，无需转义。
    ascii_headers = wp.build_download_headers(Path('report-2026.md'))
    assert ascii_headers['Content-Disposition'] == \
        'attachment; filename="report-2026.md"; filename*=UTF-8\'\'report-2026.md'
    # CRLF、引号与反斜杠注入字符全部被剔除，头值永远是单行安全文本。
    evil = wp.build_download_headers(Path('bad\r\nname"\\x.md'))
    value = evil['Content-Disposition']
    assert '\r' not in value and '\n' not in value
    assert 'filename="badnamex.md"' in value


def test_preview_kind_classification_complete():
    # 常见文本/代码/Markdown/CSV/JSON/图片分类完整，文本类均在预览白名单内。
    assert wp.classify_preview_kind(Path('a.json')) == ('code', 'json')
    assert wp.classify_preview_kind(Path('a.py')) == ('code', 'python')
    assert wp.classify_preview_kind(Path('a.txt')) == ('code', 'text')
    assert wp.classify_preview_kind(Path('a.md')) == ('markdown', 'markdown')
    assert wp.classify_preview_kind(Path('a.csv')) == ('csv', 'csv')
    assert wp.classify_preview_kind(Path('a.tsv')) == ('csv', 'tsv')
    assert wp.classify_preview_kind(Path('a.png')) == ('image', 'png')
    for kind in ('code', 'markdown', 'csv', 'html', 'diff'):
        assert kind in wp._TEXT_KINDS
