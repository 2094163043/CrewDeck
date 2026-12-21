"""体验升级第 2 波后端 HTTP 路由接线单测：
暂搁（snooze）/ 收件箱暂搁过滤 / git-diff 本轮变更过滤 / 子代理谱系树 /
宿主机指标 / 预览附件下载与本地文件白名单解析 / saq_* 冒泡提问应答。

全程使用 tmp_path 临时库与 TestClient，不触碰生产数据。
"""
from __future__ import annotations

import subprocess
import time
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from modules import subagent_questions
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app

# 命中内网白名单的测试请求头（与既有路由测试保持一致）
HEADERS = {'X-Real-IP': '100.127.255.255'}

HOST_METRICS_REQUIRED_KEYS = {
    'ts', 'cpu_count', 'load_1m', 'load_5m', 'load_15m', 'load_ratio',
    'mem_total_mb', 'mem_avail_mb', 'mem_used_pct',
    'disk_path', 'disk_total_gb', 'disk_free_gb', 'disk_used_pct',
    'status', 'warnings',
}


class Hub:
    """临时 hub 组合：真实 HubDatabase / ThreadRunManager / build_api_app。"""

    def __init__(self, tmp_path) -> None:
        self.ws = tmp_path / 'ws'
        self.ws.mkdir()
        self.db = HubDatabase(tmp_path / 'hub.db')
        # 注册临时工作区：git-diff 与预览路由的白名单命中 tmp_path，杜绝触碰真实目录
        self.db.set_setting('custom_workspaces',
                            [{'id': 'ws_test', 'name': '测试工作区', 'path': str(self.ws)}])
        self.router = LocalExitProxyRouter()
        self.runner = ThreadRunManager(self.db, self.router)
        self.app = build_api_app(self.db, self.router, self.runner)
        self._cm = TestClient(self.app, client=('127.0.0.1', 50000), headers=HEADERS)
        self.client = self._cm.__enter__()

    def cleanup(self) -> None:
        self._cm.__exit__(None, None, None)


@pytest.fixture
def hub(tmp_path):
    box = Hub(tmp_path)
    yield box
    box.cleanup()


def _git(ws, *args):
    subprocess.run(['git', '-c', 'user.name=测试', '-c', 'user.email=test@example.invalid',
                    '-C', str(ws), *args], capture_output=True, check=True, timeout=10)


# ============================================================================
# 一、POST /api/threads/{tid}/snooze：五种模式与广播
# ============================================================================


def test_snooze_modes_1h_indefinite_clear_custom(hub, monkeypatch):
    tid = hub.db.create_thread(workspace_dir=str(hub.ws))['id']
    updated_at = hub.db.get_thread(tid)['updated_at']
    broadcasts = []
    monkeypatch.setattr(hub.runner, 'broadcast_global', lambda event: broadcasts.append(event))

    # 1h：now + 3600，且不刷新 updated_at
    resp = hub.client.post(f'/api/threads/{tid}/snooze', json={'mode': '1h'})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert set(data.keys()) == {'ok', 'thread_id', 'snooze_until', 'is_snoozed'}
    assert data['ok'] is True and data['thread_id'] == tid and data['is_snoozed'] is True
    assert abs(data['snooze_until'] - (time.time() + 3600)) < 5
    thread = hub.db.get_thread(tid)
    assert thread['snooze_until'] == data['snooze_until'] and thread['is_snoozed'] is True
    assert thread['updated_at'] == updated_at
    # 广播 thread_state 刷新
    assert any(b.get('type') == 'thread_state' and (b.get('thread') or {}).get('id') == tid
               for b in broadcasts)

    # tomorrow：次日 UTC+8 09:00
    tz8 = timezone(timedelta(hours=8))
    before = (datetime.now(tz8) + timedelta(days=1)).replace(
        hour=9, minute=0, second=0, microsecond=0).timestamp()
    resp = hub.client.post(f'/api/threads/{tid}/snooze', json={'mode': 'tomorrow'})
    after = (datetime.now(tz8) + timedelta(days=1)).replace(
        hour=9, minute=0, second=0, microsecond=0).timestamp()
    until = resp.json()['snooze_until']
    assert min(abs(until - before), abs(until - after)) < 5

    # indefinite：-1
    resp = hub.client.post(f'/api/threads/{tid}/snooze', json={'mode': 'indefinite'})
    assert resp.json()['snooze_until'] == -1.0 and resp.json()['is_snoozed'] is True
    assert hub.db.get_thread(tid)['snooze_until'] == -1.0

    # custom：指定时间戳
    target = time.time() + 600
    resp = hub.client.post(f'/api/threads/{tid}/snooze',
                           json={'mode': 'custom', 'snooze_until': target})
    assert abs(resp.json()['snooze_until'] - target) < 0.01

    # clear：0 且不再暂搁
    resp = hub.client.post(f'/api/threads/{tid}/snooze', json={'mode': 'clear'})
    assert resp.json()['snooze_until'] == 0.0 and resp.json()['is_snoozed'] is False
    assert hub.db.get_thread(tid)['is_snoozed'] is False

    # 非法入参：未知模式 / 非法 custom / 未知会话
    assert hub.client.post(f'/api/threads/{tid}/snooze', json={'mode': 'weekly'}).status_code == 400
    assert hub.client.post(f'/api/threads/{tid}/snooze',
                           json={'mode': 'custom', 'snooze_until': 'abc'}).status_code == 400
    assert hub.client.post('/api/threads/missing-thread/snooze', json={'mode': '1h'}).status_code == 404


def test_send_message_auto_clears_snooze(hub, monkeypatch):
    """用户发新消息时自动解除原会话的暂搁态。"""
    tid = hub.db.create_thread(workspace_dir=str(hub.ws))['id']
    hub.db.set_thread_snooze(tid, time.time() + 3600)
    assert hub.db.get_thread(tid)['is_snoozed'] is True
    monkeypatch.setattr(hub.runner, '_run_turn_task', AsyncMock())
    resp = hub.client.post(f'/api/threads/{tid}/send', json={'text': '继续推进', 'engine': 'droid'})
    assert resp.status_code == 200, resp.text
    thread = hub.db.get_thread(tid)
    assert thread['snooze_until'] == 0.0 and thread['is_snoozed'] is False


# ============================================================================
# 二、GET /api/inbox：未到期暂搁线程默认不计入红点
# ============================================================================


def test_inbox_filters_snoozed_threads_and_reports_count(hub):
    active = hub.db.create_thread(workspace_dir=str(hub.ws))['id']
    snoozed = hub.db.create_thread(workspace_dir=str(hub.ws))['id']
    expired = hub.db.create_thread(workspace_dir=str(hub.ws))['id']
    for tid in (active, snoozed, expired):
        # 手动待确认让三条线程都进入收件箱聚合
        hub.db.set_manual_confirm(tid, True)
    hub.db.set_thread_snooze(snoozed, time.time() + 3600)
    hub.db.set_thread_snooze(expired, time.time() - 30)  # 已到期，不算暂搁

    data = hub.client.get('/api/inbox').json()
    ids = {item['thread_id'] for item in data['items']}
    assert ids == {active, expired}
    assert data['snoozed_count'] == 1
    assert data['counts']['all'] == 2 and data['counts']['needs_confirm'] == 2

    # include_snoozed=1：暂搁项保留展示并带标记，但红点计数仍不含暂搁
    detailed = hub.client.get('/api/inbox', params={'include_snoozed': '1'}).json()
    assert {item['thread_id'] for item in detailed['items']} == {active, snoozed, expired}
    marked = next(item for item in detailed['items'] if item['thread_id'] == snoozed)
    assert marked['snoozed'] is True and marked['snooze_until'] > time.time()
    assert detailed['counts']['all'] == 2 and detailed['snoozed_count'] == 1


# ============================================================================
# 三、GET /api/workspaces/git-diff：thread_id 过滤与 turn_files_count
# ============================================================================


def test_git_diff_turn_filter_and_badge(hub):
    ws = hub.ws
    _git(ws, 'init', '-q')
    (ws / 'tracked.txt').write_text('旧内容\n')
    _git(ws, 'add', 'tracked.txt')
    _git(ws, 'commit', '-qm', '初始提交')
    (ws / 'tracked.txt').write_text('新内容\n')
    (ws / 'untracked.txt').write_text('新增内容\n')
    tid = hub.db.create_thread(workspace_dir=str(ws))['id']
    hub.db.save_thread_turn_changed_files(tid, ['tracked.txt'])

    # 未提供 thread_id：100% 原行为，无徽标字段
    base = hub.client.get('/api/workspaces/git-diff', params={'workspace_dir': str(ws)}).json()
    assert base['is_git'] is True and base['filtered_by_turn'] is False
    assert base['turn_files_count'] == 0
    assert {row['path'] for row in base['files']} == {'tracked.txt', 'untracked.txt'}

    # 提供 thread_id：附带本轮变更文件总数（徽标），但 diff 仍为全量
    full = hub.client.get('/api/workspaces/git-diff',
                          params={'workspace_dir': str(ws), 'thread_id': tid}).json()
    assert full['turn_files_count'] == 1
    assert {row['path'] for row in full['files']} == {'tracked.txt', 'untracked.txt'}

    # only_turn=1：只保留本轮命中文件并重算汇总
    turn = hub.client.get('/api/workspaces/git-diff',
                          params={'workspace_dir': str(ws), 'thread_id': tid,
                                  'only_turn': '1'}).json()
    assert turn['filtered_by_turn'] is True and turn['turn_files_count'] == 1
    assert [row['path'] for row in turn['files']] == ['tracked.txt']
    assert turn['summary']['changed'] == 1
    assert '-旧内容' in turn['diff'] and '+新内容' in turn['diff']
    assert '新增内容' not in turn['diff']


# ============================================================================
# 四、GET /api/threads/{tid}/subagents/tree：谱系树与未决冒泡提问
# ============================================================================


def test_subagent_tree_nested_and_pending_questions(hub):
    tid = hub.db.create_thread(workspace_dir=str(hub.ws))['id']
    msg = hub.db.add_message(tid, 'assistant', '编排回合', status='done')['id']
    root = hub.db.create_subagent_run(thread_id=tid, message_id=msg, task='主实现任务',
                                      harness='workbuddy')
    time.sleep(0.002)
    child = hub.db.create_subagent_run(thread_id=tid, message_id=msg, parent_run_id=root['id'],
                                       depth=2)
    time.sleep(0.002)
    grand = hub.db.create_subagent_run(thread_id=tid, message_id=msg, parent_run_id=child['id'],
                                       depth=3, task='二级盲审')
    hub.db.update_subagent_run(root['id'], status='done')
    hub.db.update_subagent_run(grand['id'], status='done')

    question = {'id': 'env', 'header': '部署环境', 'question': '部署到哪个环境？',
                'options': ['dev', 'prod']}
    record = subagent_questions.create_subagent_question(
        tid, child['id'], [question], run_label='巡检子代理', timeout_sec=60)

    resp = hub.client.get(f'/api/threads/{tid}/subagents/tree')
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data['ok'] is True and data['thread_id'] == tid
    assert data['stats'] == {'total': 3, 'running': 1, 'done': 2, 'error': 0, 'cancelled': 0}
    # 主 → 子 → 孙 嵌套结构
    assert len(data['roots']) == 1
    root_node = data['roots'][0]
    assert root_node['id'] == root['id'] and root_node['status'] == 'done'
    assert [c['id'] for c in root_node['children']] == [child['id']]
    assert [g['id'] for g in root_node['children'][0]['children']] == [grand['id']]
    # 未决 saq_* 冒泡提问以 UI 兼容 payload 附加返回
    assert [q['id'] for q in data['pending_questions']] == [record['id']]
    payload = data['pending_questions'][0]
    assert payload['mode'] == 'live' and payload['source'] == 'subagent'
    assert payload['source_run_id'] == child['id'] and payload['source_label'] == '巡检子代理'
    assert payload['parent_thread_id'] == tid and payload['status'] == 'pending'

    # 不存在的会话 → 404
    assert hub.client.get('/api/threads/missing-thread/subagents/tree').status_code == 404
    # 收尾取消未决提问，避免残留记录
    subagent_questions.cancel_subagent_question(record['id'])


# ============================================================================
# 五、GET /api/host-metrics：字段与状态
# ============================================================================


def test_host_metrics_endpoint(hub):
    resp = hub.client.get('/api/host-metrics')
    assert resp.status_code == 200
    data = resp.json()
    assert data['ok'] is True
    metrics = data['metrics']
    assert HOST_METRICS_REQUIRED_KEYS.issubset(metrics.keys())
    assert metrics['status'] in ('ok', 'warn', 'critical')
    # force=1 跳过缓存强制采样
    forced = hub.client.get('/api/host-metrics', params={'force': '1'})
    assert forced.status_code == 200
    forced_metrics = forced.json()
    assert forced_metrics['ok'] is True
    assert HOST_METRICS_REQUIRED_KEYS.issubset(forced_metrics['metrics'].keys())
    assert forced_metrics['metrics']['ts'] >= metrics['ts']


# ============================================================================
# 六、POST /api/threads/{tid}/question-response：兼容 saq_* 冒泡提问
# ============================================================================


def test_question_response_answers_saq_bubble(hub):
    tid = hub.db.create_thread(workspace_dir=str(hub.ws))['id']
    question = {'id': 'env', 'header': '部署环境', 'question': '本次巡检结果部署到哪个环境？',
                'options': ['dev', 'prod']}
    record = subagent_questions.create_subagent_question(tid, 'run-1', [question], timeout_sec=60)

    resp = hub.client.post(f'/api/threads/{tid}/question-response',
                           json={'question_id': record['id'],
                                 'answers': {'env': {'selected': ['prod'], 'other_text': ''}},
                                 'note': '请尽快'})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data['ok'] is True and data['mode'] == 'live' and data['source'] == 'subagent'
    assert data['action'] == 'submit' and data['question_id'] == record['id']
    # 落盘记录状态流转为 answered，答案与备注完整中继给等待中的子代理
    stored = subagent_questions.get_subagent_question(record['id'])
    assert stored is not None and stored['status'] == 'answered'
    assert stored['answer_payload']['action'] == 'submit'
    assert stored['answer_payload']['answers']['env']['selected'] == ['prod']
    assert stored['answer_payload']['note'] == '请尽快'

    # 已回答的提问再答 → 409；非法动作 → 400；未知提问 → 409；非 saq 未知 id → 409
    again = hub.client.post(f'/api/threads/{tid}/question-response',
                            json={'question_id': record['id'], 'action': 'skip'})
    assert again.status_code == 409
    other = subagent_questions.create_subagent_question(tid, 'run-2', [question], timeout_sec=60)
    bad = hub.client.post(f'/api/threads/{tid}/question-response',
                          json={'question_id': other['id'], 'action': 'destroy'})
    assert bad.status_code == 400
    subagent_questions.cancel_subagent_question(other['id'])
    assert hub.client.post(f'/api/threads/{tid}/question-response',
                           json={'question_id': 'saq_missing_record'}).status_code == 409
    assert hub.client.post(f'/api/threads/{tid}/question-response',
                           json={'question_id': 'not-a-question'}).status_code == 409


# ============================================================================
# 七、GET /api/preview/raw?download=1 与 GET /api/preview/resolve
# ============================================================================


def test_preview_raw_download_headers(hub):
    ws = hub.ws
    (ws / 'docs').mkdir()
    (ws / 'docs' / 'report.md').write_text('# 正文\n')
    (ws / 'page.html').write_text('<p>hi</p>')

    # 默认 inline 行为保持不变：无附件下载头
    inline = hub.client.get('/api/preview/raw', params={'workspace': str(ws), 'path': 'docs/report.md'})
    assert inline.status_code == 200 and inline.text.startswith('# 正文')
    assert 'content-disposition' not in inline.headers

    # download=1：附加 RFC 5987 安全附件下载头
    download = hub.client.get('/api/preview/raw',
                              params={'workspace': str(ws), 'path': 'docs/report.md', 'download': '1'})
    assert download.status_code == 200
    disposition = download.headers['content-disposition']
    assert disposition.startswith('attachment; filename="report.md"')
    assert 'filename*=UTF-8' in disposition

    # HTML 下载时沙箱 CSP 与附件头并存
    html = hub.client.get('/api/preview/raw',
                          params={'workspace': str(ws), 'path': 'page.html', 'download': '1'})
    assert html.headers['content-security-policy'] == 'sandbox allow-scripts'
    assert html.headers['content-disposition'].startswith('attachment; filename="page.html"')

    # 越界路径保持拒绝
    assert hub.client.get('/api/preview/raw',
                          params={'workspace': str(ws), 'path': '../page.html'}).status_code == 400


def test_preview_resolve_whitelist_and_reject(hub, tmp_path):
    ws = hub.ws
    (ws / 'docs').mkdir()
    (ws / 'docs' / 'report.md').write_text('# 正文\n')

    # 相对路径解析
    rel = hub.client.get('/api/preview/resolve',
                         params={'workspace_dir': str(ws), 'path': 'docs/report.md'})
    assert rel.status_code == 200, rel.text
    rel_data = rel.json()
    assert rel_data['ok'] is True and rel_data['workspace_dir'] == str(ws)
    assert rel_data['rel_path'] == 'docs/report.md'
    assert rel_data['name'] == 'report.md' and rel_data['is_dir'] is False
    assert rel_data['scope'] == 'workspace' and rel_data['readonly'] is False
    assert rel_data['full_path'] == str((ws / 'docs' / 'report.md').resolve())

    # 绝对路径解析：命中白名单内的真实文件
    absolute = hub.client.get('/api/preview/resolve',
                              params={'workspace_dir': str(ws),
                                      'path': str(ws / 'docs' / 'report.md')}).json()
    assert absolute['ok'] is True and absolute['rel_path'] == 'docs/report.md'

    # 越界 / 敏感 / 缺失目标一律拒绝（400/403/404）；工作区外普通非敏感文件走全局只读。
    outside = tmp_path / 'outside.txt'
    outside.write_text('secret')
    global_read = hub.client.get('/api/preview/resolve',
                                 params={'workspace_dir': str(ws), 'path': str(outside)})
    assert global_read.status_code == 200, global_read.text
    assert global_read.json()['scope'] == 'global_readonly'
    assert global_read.json()['readonly'] is True
    assert global_read.json()['workspace_dir'] == '__global_readonly__'
    for bad, expected in (
        ('../outside.txt', 403), ('/etc/passwd', 403), ('.env', 403),
        ('docs/missing.md', 404), ('', 400),
    ):
        resp = hub.client.get('/api/preview/resolve', params={'workspace_dir': str(ws), 'path': bad})
        assert resp.status_code == expected, (bad, resp.status_code, resp.text)

    # 未登记工作区拒绝
    other = tmp_path / 'not-registered'
    other.mkdir()
    resp = hub.client.get('/api/preview/resolve', params={'workspace_dir': str(other), 'path': 'a.md'})
    assert resp.status_code in (400, 403)
