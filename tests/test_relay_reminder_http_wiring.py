"""接力与提醒的 HTTP 接线回归测试。

覆盖四条链路（不导入 app.py，全部数据落在 tmp_path，不触碰生产数据）：
1. /api/threads/{tid}/reminder 与 /api/reminders/settings 路由挂载与默认阈值（30 分钟）；
2. /api/threads/{tid}/relays 创建（含 create_target=true）、trigger-now 与取消挂载；
3. /api/ui-prefs 四个新偏好键（advisor_enabled / advisor_harness /
   advisor_gate_limit / advisor_breaker_pct）的持久化、越界夹紧与默认值回落；
4. /api/threads 侧栏快照透出 waiting_relay（含中文上游标题）与 push_when_done，
   取消接力后快照版本号变化且 waiting_relay 归零。

说明：W-Wire-1（runner 侧消费 advisor 选项）尚未合入，本测试对 runner.enqueue_turn
与 runner.start_turn 做参数兼容打桩，保证本文件可单独运行。
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from modules import cli_runners as cli
from modules import engine_accounts as ea
from modules import gateway_bridge as gb
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.push_hub import PushHubManager
from modules.relay_engine import ThreadRelayService
from modules.reminder_engine import LongTaskReminderService

# 与生产一致的回环地址与管理员节点头：绕过鉴权，专注验证业务接线。
HEADERS = {'X-Real-IP': "100." + "64.0.9", 'X-TailAI-Admin-Node': '1'}


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """装配真实 db/runner/push_hub 与显式注入的提醒、接力服务。"""
    db = HubDatabase(tmp_path / 'hub.db')
    router = LocalExitProxyRouter(port=0)
    runner = cli.ThreadRunManager(db, router)
    push_hub = PushHubManager(db)
    reminder_service = LongTaskReminderService(db, runner, push_hub)
    relay_service = ThreadRelayService(db, runner, push_hub=push_hub,
                                       reminder_service=reminder_service)
    # 与 app.py 装配保持一致：runner 持有两个服务的引用（W-Wire-1 契约）。
    runner.reminder_service = reminder_service
    runner.relay_service = relay_service
    enqueue_calls: list[dict] = []

    async def fake_enqueue_turn(thread_id, text, **kwargs):
        """接力触发的下游唤醒打桩：记录交接文本与参数，不启动真实 CLI。"""
        enqueue_calls.append({'thread_id': thread_id, 'text': text, **kwargs})
        return {'ok': True, 'queued': True}

    monkeypatch.setattr(runner, 'enqueue_turn', fake_enqueue_turn)
    app = build_api_app(db, router, runner, push_hub=push_hub,
                        reminder_service=reminder_service, relay_service=relay_service)
    with TestClient(app, client=('127.0.0.1', 50000), headers=HEADERS) as client:
        yield SimpleNamespace(db=db, runner=runner, app=app, client=client,
                              push_hub=push_hub, relay=relay_service,
                              enqueue_calls=enqueue_calls)
    db.close()


# ===================== 提醒路由 =====================

def test_reminder_routes_mounted_with_default_threshold(hub):
    """提醒路由挂载可用：全局默认 30 分钟，单会话开关可持久化，越界值夹紧。"""
    client, db = hub.client, hub.db
    tid = db.create_thread(title='长任务会话')['id']
    # 全局阈值默认 30/10 分钟（PushHubManager 出厂配置）。
    response = client.get('/api/reminders/settings')
    assert response.status_code == 200, response.text
    assert response.json()['long_task_threshold_min'] == 30
    assert response.json()['question_timeout_min'] == 10
    # 单会话提醒默认关闭，global 返回默认阈值。
    response = client.get(f'/api/threads/{tid}/reminder')
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload['reminder']['push_when_done'] is False
    assert payload['global']['long_task_threshold_min'] == 30
    # 开启“跑完推我”并确认落库。
    response = client.post(f'/api/threads/{tid}/reminder', json={'push_when_done': True})
    assert response.status_code == 200, response.text
    assert response.json()['reminder']['push_when_done'] is True
    assert db.get_thread_reminder(tid)['push_when_done'] is True
    # 越界阈值夹紧到 0..240 / 0..120。
    response = client.post(f'/api/threads/{tid}/reminder',
                           json={'long_task_threshold_min': 999, 'question_timeout_min': -5})
    assert response.status_code == 200, response.text
    reminder = response.json()['reminder']
    assert reminder['long_task_threshold_min'] == 240
    assert reminder['question_timeout_min'] == 0


# ===================== 接力路由 =====================

def test_relay_routes_create_trigger_and_cancel(hub):
    """接力路由挂载可用：create_target=true 快捷创建、trigger-now 唤醒下游、取消生效。"""
    client, db, calls = hub.client, hub.db, hub.enqueue_calls
    upstream = db.create_thread(title='上游构建任务')['id']
    # 快捷模式默认仅发指令；显式 links 验证上游标题作为用户任务上下文送达。
    response = client.post(f'/api/threads/{upstream}/relays',
                           json={'prompt': '上游完成后继续部署', 'create_target': True, 'handoff_mode': 'links'})
    assert response.status_code == 200, response.text
    payload = response.json()
    relay, target = payload['relay'], payload['target_thread']
    assert relay['status'] == 'waiting'
    assert relay['target_thread_id'] == target['id']
    assert upstream in relay['watch_thread_ids']
    assert target['title'].startswith('接力 · 上游构建任务')
    # 立即触发：不等上游结束，交接包含中文上游标题并唤醒下游会话。
    response = client.post(f'/api/threads/{target["id"]}/relays/{relay["id"]}/trigger-now')
    assert response.status_code == 200, response.text
    assert response.json()['triggered'] is True
    assert response.json()['relay']['status'] == 'triggered'
    assert calls and calls[0]['thread_id'] == target['id']
    assert '上游构建任务' in calls[0]['text']
    assert '上游完成后继续部署' in calls[0]['text']
    # 第二条规则走取消链路。
    response = client.post(f'/api/threads/{upstream}/relays',
                           json={'prompt': '第二条接力', 'create_target': True})
    assert response.status_code == 200, response.text
    relay2, target2 = response.json()['relay'], response.json()['target_thread']['id']
    response = client.delete(f'/api/threads/{target2}/relays/{relay2["id"]}')
    assert response.status_code == 200, response.text
    assert response.json()['relay']['status'] == 'cancelled'
    # 取消后的规则不允许再次立即触发（400 中文报错）。
    response = client.post(f'/api/threads/{target2}/relays/{relay2["id"]}/trigger-now')
    assert response.status_code == 400


# ===================== ui-prefs 新偏好键 =====================

def test_ui_prefs_advisor_keys_persist_and_clamp(hub):
    """四个新偏好键：持久化生效、越界夹紧与非法值回落出厂默认。"""
    client = hub.client
    # 越界与超长输入：夹紧到 1..10 / 5..80，harness 白名单清理截断 40。
    response = client.post('/api/ui-prefs', json={
        'advisor_enabled': True,
        'advisor_harness': 'glm' * 40,
        'advisor_gate_limit': 99,
        'advisor_breaker_pct': 1,
    })
    assert response.status_code == 200, response.text
    prefs = response.json()['ui_prefs']
    assert prefs['advisor_enabled'] is True
    assert prefs['advisor_harness'] == ('glm' * 40)[:40]
    assert prefs['advisor_gate_limit'] == 10
    assert prefs['advisor_breaker_pct'] == 5
    # 非法值回落默认：bool 键回 False，harness 回空串，数值回 3 / 30。
    response = client.post('/api/ui-prefs', json={
        'advisor_enabled': 1,
        'advisor_harness': 123,
        'advisor_gate_limit': 'abc',
        'advisor_breaker_pct': None,
    })
    assert response.status_code == 200, response.text
    prefs = response.json()['ui_prefs']
    assert prefs['advisor_enabled'] is False
    assert prefs['advisor_harness'] == ''
    assert prefs['advisor_gate_limit'] == 3
    assert prefs['advisor_breaker_pct'] == 30
    # 持久化：再次 GET 仍读到上次保存的默认值。
    response = client.get('/api/ui-prefs')
    assert response.status_code == 200, response.text
    prefs = response.json()['ui_prefs']
    assert prefs['advisor_gate_limit'] == 3
    assert prefs['advisor_breaker_pct'] == 30


# ===================== 侧栏快照透出 =====================

def test_sidebar_snapshot_waiting_relay_and_push_when_done(hub):
    """侧栏列表透出 waiting_relay（含中文上游标题）与 push_when_done；取消后版本变化并归零。"""
    client, db, app = hub.client, hub.db, hub.app
    upstream = db.create_thread(title='上游回归任务')['id']
    created = client.post(f'/api/threads/{upstream}/relays',
                          json={'prompt': '回归完成后发版', 'create_target': True}).json()
    target_id = created['target_thread']['id']
    relay_id = created['relay']['id']
    # 目标会话开启“跑完推我”。
    assert client.post(f'/api/threads/{target_id}/reminder',
                       json={'push_when_done': True}).status_code == 200

    threads, _, version = app.state.threads_snapshot()
    by_id = {t['id']: t for t in threads}
    waiting = by_id[target_id]['waiting_relay']
    assert waiting is not None
    assert waiting['relay_id'] == relay_id
    assert waiting['status'] == 'waiting'
    assert waiting['watch_thread_ids'] == [upstream]
    assert waiting['watch_titles'] == ['上游回归任务']
    assert waiting['trigger_on'] == 'done'
    assert waiting['auto_accept_recommended'] is False
    assert waiting['prompt_preview'] == '回归完成后发版'
    assert waiting['completed_ids'] == [] and waiting['failed_ids'] == []
    assert by_id[target_id]['push_when_done'] is True
    assert by_id[upstream]['waiting_relay'] is None
    assert by_id[upstream]['push_when_done'] is False

    # /api/threads 路由同样透出（侧栏开屏口径）。
    listed = {t['id']: t for t in client.get('/api/threads').json()['threads']}
    assert listed[target_id]['waiting_relay']['watch_titles'] == ['上游回归任务']
    assert listed[target_id]['push_when_done'] is True

    # 取消接力：快照版本号变化，waiting_relay 归零，提醒开关不受影响。
    assert client.delete(f'/api/threads/{target_id}/relays/{relay_id}').status_code == 200
    threads2, _, version2 = app.state.threads_snapshot()
    assert version2 != version
    by_id2 = {t['id']: t for t in threads2}
    assert by_id2[target_id]['waiting_relay'] is None
    assert by_id2[target_id]['push_when_done'] is True


# ===================== 详情接口透出 waiting_relay / push_when_done =====================

def test_get_thread_detail_waiting_relay_and_push_when_done(hub):
    """GET /api/threads/{tid} 非 unchanged 出口与列表口径一致，且绝不污染详情缓存。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='详情上游任务')['id']
    created = client.post(f'/api/threads/{upstream}/relays',
                          json={'prompt': '上游完成后继续回归', 'create_target': True}).json()
    target_id = created['target_thread']['id']
    relay_id = created['relay']['id']
    assert client.post(f'/api/threads/{target_id}/reminder',
                       json={'push_when_done': True}).status_code == 200

    first = client.get(f'/api/threads/{target_id}').json()
    thread = first['thread']
    waiting = thread['waiting_relay']
    assert waiting is not None
    assert waiting['relay_id'] == relay_id
    assert waiting['status'] == 'waiting'
    assert waiting['watch_thread_ids'] == [upstream]
    assert waiting['watch_titles'] == ['详情上游任务']
    assert waiting['completed_ids'] == [] and waiting['failed_ids'] == []
    assert waiting['trigger_on'] == 'done'
    assert waiting['auto_accept_recommended'] is False
    assert waiting['prompt_preview'] == '上游完成后继续回归'
    assert thread['push_when_done'] is True
    # 上游会话详情：无等待接力、未开启跑完推送。
    upstream_thread = client.get(f'/api/threads/{upstream}').json()['thread']
    assert upstream_thread['waiting_relay'] is None
    assert upstream_thread['push_when_done'] is False

    # 再次拉取命中详情缓存复用路径：摘要照常正确。
    second = client.get(f'/api/threads/{target_id}').json()
    assert second['thread']['waiting_relay']['relay_id'] == relay_id

    # 取消接力后旧 known_version 必须失效，waiting_relay 归 None；
    # 装饰逻辑若就地修改缓存 dict，这里也会残留旧摘要被捕获。
    assert client.delete(f'/api/threads/{target_id}/relays/{relay_id}').status_code == 200
    third = client.get(f'/api/threads/{target_id}').json()
    assert third['thread']['waiting_relay'] is None
    assert third['thread']['push_when_done'] is True


def _ws_thread_snapshot(client, thread_id, **params):
    """读取线程 WS 的首帧，并在断言失败时仍确保连接正常关闭。"""
    query = '&'.join(f'{key}={value}' for key, value in params.items())
    with client.websocket_connect(f'/ws/threads/{thread_id}?{query}') as ws:
        return ws.receive_json()


def test_ws_thread_snapshot_has_latest_relay_and_push_fields(hub):
    """WS 首帧与无 known_version 重连都携带完整接力摘要和提醒开关。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='WS 上游任务')['id']
    created = client.post(f'/api/threads/{upstream}/relays', json={
        'prompt': 'WS 完成后继续回归', 'create_target': True}).json()
    target_id, relay_id = created['target_thread']['id'], created['relay']['id']
    assert client.post(f'/api/threads/{target_id}/reminder',
                       json={'push_when_done': True}).status_code == 200

    for params in ({'page': 1}, {'page': 1}):
        snapshot = _ws_thread_snapshot(client, target_id, **params)
        assert snapshot['type'] == 'snapshot' and not snapshot.get('unchanged')
        thread = snapshot['thread']
        assert thread['id'] == target_id
        assert thread['waiting_relay']['relay_id'] == relay_id
        assert thread['waiting_relay']['watch_thread_ids'] == [upstream]
        assert thread['waiting_relay']['watch_titles'] == ['WS 上游任务']
        assert thread['waiting_relay']['completed_ids'] == []
        assert thread['push_when_done'] is True

    # 进度变化后无 known_version 重连也必须看到最新 completed_ids。
    db.record_relay_upstream_outcome(upstream, 'done')
    snapshot = _ws_thread_snapshot(client, target_id, page=1)
    assert snapshot['thread']['waiting_relay']['completed_ids'] == [upstream]
    assert snapshot['thread']['waiting_relay']['watch_titles'] == ['WS 上游任务']
    assert snapshot['thread']['push_when_done'] is True


def test_detail_known_version_invalidated_by_relay_and_reminder_changes(hub):
    """接力创建、编辑、进度、回退、取消及提醒变化均使 HTTP/WS 旧版本失效。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='失效上游任务')['id']
    target_id = db.create_thread(title='失效目标任务')['id']
    db.add_message(target_id, 'assistant', '目标会话已有回复', status='done')
    url = f'/api/threads/{target_id}?page=1'

    first = client.get(url).json()
    version = first['version']
    assert first['thread']['waiting_relay'] is None
    assert first['thread']['push_when_done'] is False
    assert client.get(f'{url}&known_version={version}').json() == {
        'unchanged': True, 'version': version}
    assert _ws_thread_snapshot(client, target_id, page=1, known_version=version) == {
        'type': 'snapshot', 'unchanged': True, 'version': version}

    response = client.post(f'/api/threads/{target_id}/relays', json={
        'watch_thread_ids': [upstream], 'prompt': '旧版接力提示'})
    assert response.status_code == 200, response.text
    relay_id = response.json()['relay']['id']
    current = client.get(f'{url}&known_version={version}').json()
    assert not current.get('unchanged') and current['version'] != version
    assert current['thread']['waiting_relay']['prompt_preview'] == '旧版接力提示'
    version = current['version']

    assert client.patch(f'/api/threads/{target_id}/relays/{relay_id}', json={
        'prompt': '编辑后的接力提示', 'trigger_on': 'any_end'}).status_code == 200
    current = client.get(f'{url}&known_version={version}').json()
    assert not current.get('unchanged') and current['version'] != version
    assert current['thread']['waiting_relay']['prompt_preview'] == '编辑后的接力提示'
    assert current['thread']['waiting_relay']['trigger_on'] == 'any_end'
    version = current['version']

    db.record_relay_upstream_outcome(upstream, 'done')
    current = _ws_thread_snapshot(client, target_id, page=1, known_version=version)
    assert not current.get('unchanged') and current['version'] != version
    assert current['thread']['waiting_relay']['completed_ids'] == [upstream]
    assert current['thread']['waiting_relay']['watch_titles'] == ['失效上游任务']
    version = current['version']

    # 上游重跑回退结束标记，旧 known_version 同样不能命中。
    db.reset_relay_upstream_progress(upstream)
    current = client.get(f'{url}&known_version={version}').json()
    assert not current.get('unchanged') and current['version'] != version
    assert current['thread']['waiting_relay']['completed_ids'] == []
    version = current['version']

    assert client.post(f'/api/threads/{target_id}/reminder',
                       json={'push_when_done': True}).status_code == 200
    current = _ws_thread_snapshot(client, target_id, page=1, known_version=version)
    assert not current.get('unchanged') and current['version'] != version
    assert current['thread']['push_when_done'] is True
    version = current['version']

    assert client.delete(f'/api/threads/{target_id}/relays/{relay_id}').status_code == 200
    current = client.get(f'{url}&known_version={version}').json()
    assert not current.get('unchanged') and current['version'] != version
    assert current['thread']['waiting_relay'] is None
    assert current['thread']['push_when_done'] is True
    version = current['version']

    assert client.post(f'/api/threads/{target_id}/reminder',
                       json={'push_when_done': False}).status_code == 200
    current = _ws_thread_snapshot(client, target_id, page=1, known_version=version)
    assert not current.get('unchanged') and current['version'] != version
    assert current['thread']['waiting_relay'] is None
    assert current['thread']['push_when_done'] is False

    # 最终状态无变化时，HTTP 与 WS 都正常命中 unchanged 快速路径。
    assert client.get(f'{url}&known_version={current["version"]}').json() == {
        'unchanged': True, 'version': current['version']}
    assert _ws_thread_snapshot(client, target_id, page=1,
                               known_version=current['version']) == {
        'type': 'snapshot', 'unchanged': True, 'version': current['version']}


def test_running_detail_live_stamp_invalidated_by_relay_change(hub, monkeypatch):
    """运行中没有 version 时，接力变化同样使 live_stamp 失效而非误返 unchanged。"""
    client, db, runner = hub.client, hub.db, hub.runner
    upstream = db.create_thread(title='运行中上游')['id']
    target_id = db.create_thread(title='运行中目标')['id']
    db.add_message(target_id, 'assistant', '正在执行', status='streaming')
    monkeypatch.setattr(runner, 'is_running', lambda thread_id: thread_id == target_id)
    url = f'/api/threads/{target_id}?page=1'
    first = client.get(url)
    stamp = first.headers['X-TailAI-Live-Stamp']
    assert 'version' not in first.json()
    assert _ws_thread_snapshot(client, target_id, page=1, live_stamp=stamp) == {
        'type': 'snapshot', 'unchanged': True, 'live_stamp': stamp}

    response = client.post(f'/api/threads/{target_id}/relays', json={
        'watch_thread_ids': [upstream], 'prompt': '运行中接力'})
    assert response.status_code == 200, response.text
    relay_id = response.json()['relay']['id']
    snapshot = _ws_thread_snapshot(client, target_id, page=1, live_stamp=stamp)
    assert not snapshot.get('unchanged')
    assert snapshot['thread']['waiting_relay']['relay_id'] == relay_id
    assert snapshot['thread']['waiting_relay']['watch_titles'] == ['运行中上游']


def test_sidebar_list_first_user_head_preserved(hub):
    """GET /api/threads 侧栏瘦身不丢弃 first_user_head 工作摘要字段。"""
    client, db = hub.client, hub.db
    tid = db.create_thread(title='摘要会话')['id']
    db.add_message(tid, 'user', '- 排查定时任务漂移\n\n然后修复告警静默')
    listed = {t['id']: t for t in client.get('/api/threads').json()['threads']}
    assert listed[tid]['first_user_head'] == '排查定时任务漂移 然后修复告警静默'
    # 状态与耗时字段照常保留。
    assert 'last_status' in listed[tid] and 'last_duration_ms' in listed[tid]


# ===================== POST /api/relays：空白新对话快捷创建 =====================

def test_post_relays_blank_target_inherits_upstream(hub):
    """空白新对话 create_target=true：新建目标会话并默认继承首个上游配置。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='继承上游任务', workspace_dir='/tmp/ws-inherit',
                                preferred_engine='codex',
                                preferred_model='MODEL_PLACEHOLDER_M26',
                                preferred_effort='xhigh',
                                preferred_exit='auto', permission_mode='auto')['id']
    response = client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [upstream],
        'prompt': '上游结束后接着收尾'})
    assert response.status_code == 200, response.text
    payload = response.json()
    relay, target = payload['relay'], payload['target_thread']
    assert relay['status'] == 'waiting'
    assert relay['target_thread_id'] == target['id']
    assert relay['watch_thread_ids'] == [upstream]
    assert relay['watch_titles'] == ['继承上游任务']
    assert target['title'].startswith('接力 · 继承上游任务')
    # 默认继承首个上游的引擎/模型/目录等配置（非 agy 引擎模型原样放行）。
    assert target['preferred_engine'] == 'codex'
    assert target['preferred_model'] == 'MODEL_PLACEHOLDER_M26'
    assert target['preferred_effort'] == 'xhigh'
    assert target['workspace_dir'] == '/tmp/ws-inherit'
    # target_thread 内嵌与列表口径一致的 waiting_relay 与 push_when_done。
    assert target['waiting_relay']['relay_id'] == relay['id']
    assert target['waiting_relay']['watch_titles'] == ['继承上游任务']
    assert target['push_when_done'] is False
    # agy 占位模型走继承路径时被共享清洗阻断，不扩散到新建下游会话。
    dirty = db.create_thread(title='脏模型上游', preferred_engine='agy',
                             preferred_model='MODEL_PLACEHOLDER_M26',
                             preferred_effort='xhigh')['id']
    created = client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [dirty], 'prompt': '清洗校验'}).json()
    clean_target = db.get_thread(created['target_thread']['id'])
    assert clean_target['preferred_engine'] == 'agy'
    # 占位模型不扩散：按共享清洗回退（已知列表首项或空串），冗余 effort 同步清空。
    assert clean_target['preferred_model'] != 'MODEL_PLACEHOLDER_M26'
    assert clean_target['preferred_effort'] == ''


def test_post_relays_explicit_overrides_validation_and_rollback(hub, monkeypatch):
    """显式引擎/模型/目录等覆盖优先于继承；非法请求被拒；建规则失败回滚新会话。"""
    client, db = hub.client, hub.db
    up1 = db.create_thread(title='上游甲')['id']
    up2 = db.create_thread(title='上游乙', preferred_engine='agy',
                           preferred_model='MODEL_PLACEHOLDER_M26')['id']
    response = client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [up1, up2],
        'prompt': '全部结束后汇总',
        'title': '自定义标题', 'workspace_dir': '/tmp/ws-explicit',
        'engine': 'codex', 'model': 'gpt-next', 'reasoning_effort': 'high',
        'permission_mode': 'suggest', 'exit_mode': 'auto',
        'trigger_on': 'any_end', 'auto_accept_recommended': True})
    assert response.status_code == 200, response.text
    payload = response.json()
    target = db.get_thread(payload['target_thread']['id'])
    assert target['title'] == '自定义标题'
    assert target['workspace_dir'] == '/tmp/ws-explicit'
    assert target['preferred_engine'] == 'codex'
    assert target['preferred_model'] == 'gpt-next'
    assert target['preferred_effort'] == 'high'
    assert target['permission_mode'] == 'suggest'
    relay = payload['relay']
    assert relay['trigger_on'] == 'any_end'
    assert relay['auto_accept_recommended'] is True
    assert relay['watch_titles'] == ['上游甲', '上游乙']

    # 校验：create_target 缺失 / prompt 为空 / watch 为空分别返回 400，未知上游 404。
    assert client.post('/api/relays', json={'watch_thread_ids': [up1], 'prompt': 'x'}).status_code == 400
    assert client.post('/api/relays', json={'create_target': True, 'watch_thread_ids': [up1], 'prompt': ''}).status_code == 400
    assert client.post('/api/relays', json={'create_target': True, 'watch_thread_ids': [], 'prompt': 'x'}).status_code == 400
    assert client.post('/api/relays', json={'create_target': True, 'watch_thread_ids': ['ghost'], 'prompt': 'x'}).status_code == 404

    # 回滚：建规则失败时新建的下游会话一并删除，不留孤儿会话。
    before = {t['id'] for t in db.list_threads(limit=500)}

    def boom(*args, **kwargs):
        raise ValueError('环校验失败')

    monkeypatch.setattr(db, 'create_thread_relay', boom)
    failed = client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [up1], 'prompt': '回滚校验'})
    monkeypatch.undo()
    assert failed.status_code == 400
    assert '环校验失败' in failed.json()['detail']
    after = {t['id'] for t in db.list_threads(limit=500)}
    assert after == before


def test_post_relays_explicit_model_depth_and_fixed_account(hub):
    """空白接力显式模型/深度/fixed 账号全部透传；切引擎不继承旧模型、深度和账号。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(
        title='旧引擎上游', preferred_engine='agy',
        preferred_model='MODEL_PLACEHOLDER_M26', preferred_effort='xhigh',
        preferred_account_mode='fixed', preferred_account='old-account')['id']
    created = client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [upstream], 'prompt': '显式配置接力',
        'engine': 'codex', 'model': 'gpt-5.4', 'reasoning_effort': 'high',
        'preferred_account_mode': 'fixed', 'preferred_account': 'default'})
    assert created.status_code == 200, created.text
    target = created.json()['target_thread']
    assert target['preferred_engine'] == 'codex'
    assert target['preferred_model'] == 'gpt-5.4'
    assert target['preferred_effort'] == 'high'
    assert target['preferred_account_mode'] == 'fixed'
    assert target['preferred_account'] == 'default'
    assert db.get_thread(target['id'])['preferred_account'] == 'default'

    # 仅切引擎、不传模型/账号：旧引擎模型、深度、固定账号一律清空。
    switched = client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [upstream], 'prompt': '仅切引擎',
        'engine': 'claude'})
    assert switched.status_code == 200, switched.text
    clean = switched.json()['target_thread']
    assert clean['preferred_engine'] == 'claude'
    assert clean['preferred_model'] == clean['preferred_effort'] == ''
    assert clean['preferred_account_mode'] == clean['preferred_account'] == ''


def test_post_relays_same_engine_inherits_model_and_account(hub):
    """同引擎空白接力继承首个上游的模型/深度/fixed 账号；auto 策略清空残留账号。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(
        title='同引擎上游', preferred_engine='codex', preferred_model='gpt-5.4',
        preferred_effort='xhigh', preferred_account_mode='fixed',
        preferred_account='default')['id']
    inherited = client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [upstream], 'prompt': '继承配置'})
    assert inherited.status_code == 200, inherited.text
    target = inherited.json()['target_thread']
    assert (target['preferred_engine'], target['preferred_model'], target['preferred_effort']) == (
        'codex', 'gpt-5.4', 'xhigh')
    assert target['preferred_account_mode'] == 'fixed'
    assert target['preferred_account'] == 'default'

    db.update_thread(upstream, preferred_account_mode='auto', preferred_account='stale')
    automatic = client.post('/api/relays', json={
        'create_target': True, 'watch_thread_ids': [upstream], 'prompt': '自动账号'})
    assert automatic.status_code == 200, automatic.text
    target = automatic.json()['target_thread']
    assert target['preferred_account_mode'] == 'auto'
    assert target['preferred_account'] == ''


@pytest.mark.parametrize('route_kind', ['new', 'shortcut'])
@pytest.mark.parametrize('cleared_field,inherited_field', [
    ('model', 'preferred_effort'),
    ('reasoning_effort', 'preferred_model'),
])
def test_new_target_routes_explicit_empty_clears_inherited_config(
        hub, route_kind, cleared_field, inherited_field):
    """两条新建路由显式空模型/空深度只清空对应字段，另一缺省字段仍按同引擎规则继承。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(
        title='显式空值上游', preferred_engine='codex', preferred_model='gpt-5.4',
        preferred_effort='xhigh')['id']
    body = {'create_target': True, 'prompt': '显式清空配置', cleared_field: ''}
    if route_kind == 'new':
        body['watch_thread_ids'] = [upstream]
        response = client.post('/api/relays', json=body)
    else:
        response = client.post(f'/api/threads/{upstream}/relays', json=body)
    assert response.status_code == 200, response.text
    target = response.json()['target_thread']
    expected_model = '' if cleared_field == 'model' else 'gpt-5.4'
    expected_effort = '' if cleared_field == 'reasoning_effort' else 'xhigh'
    assert target['preferred_engine'] == 'codex'
    assert target['preferred_model'] == expected_model
    assert target['preferred_effort'] == expected_effort
    assert target[inherited_field] == {'preferred_model': 'gpt-5.4', 'preferred_effort': 'xhigh'}[
        inherited_field]
    stored = db.get_thread(target['id'])
    assert stored['preferred_model'] == expected_model
    assert stored['preferred_effort'] == expected_effort


def test_thread_relay_create_target_forwards_all_overrides(hub):
    """快捷分支与 POST /api/relays 对齐，显式覆盖引擎/模型/深度/账号及附属字段。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='快捷上游', preferred_engine='agy',
                                preferred_model='old-model', preferred_effort='low')['id']
    response = client.post(f'/api/threads/{upstream}/relays', json={
        'create_target': True, 'prompt': '快捷覆盖', 'engine': 'codex',
        'model': 'gpt-5.4', 'reasoning_effort': 'high',
        'preferred_account_mode': 'fixed', 'preferred_account': 'default',
        'permission_mode': 'suggest', 'exit_mode': 'auto',
        'title': '快捷自定义标题', 'workspace_dir': '/tmp/ws-relay-override'})
    assert response.status_code == 200, response.text
    payload = response.json()
    target = payload['target_thread']
    assert payload['relay']['watch_thread_ids'] == [upstream]
    assert target['title'] == '快捷自定义标题'
    assert target['workspace_dir'] == '/tmp/ws-relay-override'
    assert target['permission_mode'] == 'suggest'
    assert target['preferred_engine'] == 'codex'
    assert target['preferred_model'] == 'gpt-5.4'
    assert target['preferred_effort'] == 'high'
    assert target['preferred_account_mode'] == 'fixed'
    assert target['preferred_account'] == 'default'


def test_thread_relay_create_existing_updates_target_and_rolls_back_on_failure(hub, monkeypatch):
    """既有目标会话可覆盖模型并返回 target_thread；环校验失败时偏好完整回滚。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='既有目标上游')['id']
    target_id = db.create_thread(
        title='既有目标', preferred_engine='agy', preferred_model='gemini-2.5-pro',
        preferred_effort='high', preferred_account_mode='fixed',
        preferred_account='default')['id']
    body = {'watch_thread_ids': [upstream], 'prompt': '覆盖目标模型',
            'engine': 'codex', 'model': 'gpt-5.4', 'reasoning_effort': 'xhigh',
            'preferred_account_mode': 'fixed', 'preferred_account': 'default'}
    response = client.post(f'/api/threads/{target_id}/relays', json=body)
    assert response.status_code == 200, response.text
    payload = response.json()
    assert {'relay', 'target_thread'} <= payload.keys()
    target = payload['target_thread']
    assert target['id'] == target_id
    assert target['preferred_engine'] == 'codex'
    assert target['preferred_model'] == 'gpt-5.4'
    assert target['preferred_effort'] == 'xhigh'
    assert target['preferred_account_mode'] == 'fixed'
    assert target['preferred_account'] == 'default'
    before = db.get_thread(target_id)

    def fail_rule(*args, **kwargs):
        raise ValueError('环校验失败')

    monkeypatch.setattr(db, 'create_thread_relay', fail_rule)
    failed = client.post(f'/api/threads/{target_id}/relays', json={
        **body, 'model': 'gpt-5.3-codex', 'reasoning_effort': 'low'})
    monkeypatch.undo()
    assert failed.status_code == 400, failed.text
    assert '环校验失败' in failed.json()['detail']
    restored = db.get_thread(target_id)
    for key in ('preferred_engine', 'preferred_model', 'preferred_effort',
                'preferred_account_mode', 'preferred_account'):
        assert restored[key] == before[key]


def test_thread_relay_create_existing_engine_switch_clears_old_config(hub):
    """既有目标会话切引擎但未传模型/账号时，不把旧引擎配置继续写在目标会话上。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='切换上游')['id']
    target_id = db.create_thread(
        title='切换目标', preferred_engine='agy', preferred_model='gemini-2.5-pro',
        preferred_effort='high', preferred_account_mode='fixed',
        preferred_account='default')['id']
    response = client.post(f'/api/threads/{target_id}/relays', json={
        'watch_thread_ids': [upstream], 'prompt': '切换引擎', 'engine': 'codex'})
    assert response.status_code == 200, response.text
    target = response.json()['target_thread']
    assert target['preferred_engine'] == 'codex'
    assert target['preferred_model'] == target['preferred_effort'] == ''
    assert target['preferred_account_mode'] == target['preferred_account'] == ''


def test_patch_relay_updates_rules_and_model_then_model_only(hub):
    """PATCH 可同时更新规则与模型，也可仅更新模型；响应保留 relay 并附最新 target_thread。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='编辑上游')['id']
    target_id = db.create_thread(title='编辑目标', preferred_engine='agy',
                                 preferred_model='gemini-2.5-pro')['id']
    relay_id = db.create_thread_relay(target_id, [upstream], '原指令')['id']
    url = f'/api/threads/{target_id}/relays/{relay_id}'
    response = client.patch(url, json={
        'prompt': '新指令', 'trigger_on': 'any_end', 'engine': 'codex',
        'model': 'gpt-5.4', 'reasoning_effort': 'high',
        'preferred_account_mode': 'fixed', 'preferred_account': 'default'})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert {'relay', 'target_thread'} <= payload.keys()
    assert payload['relay']['prompt'] == '新指令'
    assert payload['relay']['trigger_on'] == 'any_end'
    target = payload['target_thread']
    assert target['preferred_engine'] == 'codex'
    assert target['preferred_model'] == 'gpt-5.4'
    assert target['preferred_effort'] == 'high'
    assert target['preferred_account_mode'] == 'fixed'
    assert target['preferred_account'] == 'default'

    model_only = client.patch(url, json={'model': 'gpt-5.3-codex'})
    assert model_only.status_code == 200, model_only.text
    assert model_only.json()['target_thread']['preferred_model'] == 'gpt-5.3-codex'
    assert db.get_thread(target_id)['preferred_model'] == 'gpt-5.3-codex'
    # 仅模型字段也必须刷新接力广播。
    assert db.list_waiting_relay_summary_map()[target_id]['prompt_preview'] == '新指令'


def test_patch_relay_rule_failure_rolls_back_target(hub, monkeypatch):
    """PATCH 规则校验失败时已写入的目标模型偏好恢复原快照。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='回滚上游')['id']
    target_id = db.create_thread(title='回滚目标', preferred_engine='codex',
                                 preferred_model='gpt-5.4', preferred_effort='high')['id']
    relay_id = db.create_thread_relay(target_id, [upstream], '原指令')['id']
    before = db.get_thread(target_id)
    response = client.patch(f'/api/threads/{target_id}/relays/{relay_id}', json={
        'model': 'gpt-5.3-codex', 'trigger_on': 'not-a-trigger'})
    assert response.status_code == 400, response.text
    after = db.get_thread(target_id)
    assert after['preferred_model'] == before['preferred_model']
    assert after['preferred_effort'] == before['preferred_effort']


@pytest.mark.parametrize('model_fields', [
    {'preferred_account_mode': 'unknown'},
    {'preferred_account_mode': 'fixed', 'preferred_account': '   '},
    {'preferred_account_mode': 'fixed', 'preferred_account': 'x' * 65},
])
def test_relay_model_routes_reject_bad_account_without_dirty_write(hub, model_fields):
    """四条模型写入口统一拒绝非法账号模式/空 fixed/超长账号，且不产生任何脏写。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='非法账号上游')['id']
    target_id = db.create_thread(title='非法账号目标', preferred_engine='codex',
                                 preferred_model='gpt-5.4')['id']
    relay_id = db.create_thread_relay(target_id, [upstream], '原指令')['id']
    before = db.get_thread(target_id)
    thread_count = len(db.list_threads(limit=500))
    rule_count = len(db.list_thread_relays())
    responses = [
        client.post('/api/relays', json={'create_target': True, 'watch_thread_ids': [upstream],
                                        'prompt': '非法账号新建', 'engine': 'codex', **model_fields}),
        client.post(f'/api/threads/{upstream}/relays', json={
            'create_target': True, 'prompt': '非法账号快捷', 'engine': 'codex', **model_fields}),
        client.post(f'/api/threads/{target_id}/relays', json={
            'watch_thread_ids': [upstream], 'prompt': '非法账号既有', 'engine': 'codex', **model_fields}),
        client.patch(f'/api/threads/{target_id}/relays/{relay_id}', json=model_fields),
    ]
    for response in responses:
        assert response.status_code == 400, response.text
        assert response.json()['detail'] in ('账号选择无效', '请为固定模式选择账号')
    assert db.get_thread(target_id) == before
    assert len(db.list_threads(limit=500)) == thread_count
    assert len(db.list_thread_relays()) == rule_count


@pytest.mark.parametrize('account_len,expected_status', [(62, 200), (63, 400), (64, 400), (65, 400)])
def test_relay_account_length_checks_raw_value_before_trim(hub, account_len, expected_status):
    """账号按主会话口径先校验原始长度：原始总长 64 可存，65/66/67 均拒绝。"""
    client, db = hub.client, hub.db
    account = 'a' * account_len
    raw_account = f' {account} '
    assert len(raw_account) == account_len + 2
    # 注册真实固定账号，避免把边界长度校验与账号存在性校验混在一起。
    db.set_setting(ea.INDEX, {'codex': {
        'active': account, 'items': [{'id': account, 'name': '边界账号'}]}})
    upstream = db.create_thread(title='账号长度上游', preferred_engine='codex')['id']
    target_id = db.create_thread(title='账号长度目标', preferred_engine='codex')['id']
    relay_id = db.create_thread_relay(target_id, [upstream], '原指令')['id']
    before = db.get_thread(target_id)
    thread_count = len(db.list_threads(limit=500))
    rule_count = len(db.list_thread_relays())
    model_fields = {'preferred_account_mode': 'fixed', 'preferred_account': raw_account}
    responses = [
        client.post('/api/relays', json={'create_target': True, 'watch_thread_ids': [upstream],
                                        'prompt': '长度边界新建', 'engine': 'codex', **model_fields}),
        client.post(f'/api/threads/{upstream}/relays', json={
            'create_target': True, 'prompt': '长度边界快捷', 'engine': 'codex', **model_fields}),
        client.post(f'/api/threads/{target_id}/relays', json={
            'watch_thread_ids': [upstream], 'prompt': '长度边界既有', 'engine': 'codex', **model_fields}),
        client.patch(f'/api/threads/{target_id}/relays/{relay_id}', json=model_fields),
    ]
    for index, response in enumerate(responses):
        assert response.status_code == expected_status, (index, response.text)
        if expected_status == 200:
            target = response.json()['target_thread']
            assert target['preferred_account'] == account
            assert db.get_thread(target['id'])['preferred_account'] == account
    if expected_status == 400:
        for response in responses:
            assert response.json()['detail'] == '账号选择无效'
        assert db.get_thread(target_id) == before
        assert len(db.list_threads(limit=500)) == thread_count
        assert len(db.list_thread_relays()) == rule_count


def test_relay_account_and_effort_compatibility_errors_return_400(hub, monkeypatch):
    """账号不存在或深度不兼容时返回 400，目标偏好与接力规则均不半更新。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='兼容性上游')['id']
    target_id = db.create_thread(title='兼容性目标', preferred_engine='codex',
                                 preferred_model='gpt-5.4')['id']
    relay_id = db.create_thread_relay(target_id, [upstream], '原指令')['id']
    before = db.get_thread(target_id)
    response = client.patch(f'/api/threads/{target_id}/relays/{relay_id}', json={
        'model': 'gpt-5.3-codex', 'preferred_account_mode': 'fixed',
        'preferred_account': 'missing-account'})
    assert response.status_code == 400, response.text
    assert '没有这个账号' in response.json()['detail']
    assert db.get_thread(target_id) == before

    def reject_effort(*args, **kwargs):
        raise ValueError('所选模型不支持此思考深度，请重新选择')

    monkeypatch.setattr(gb, 'validate_main_effort', reject_effort)
    response = client.patch(f'/api/threads/{target_id}/relays/{relay_id}', json={
        'reasoning_effort': 'high', 'preferred_account_mode': 'auto'})
    monkeypatch.undo()
    assert response.status_code == 400, response.text
    assert '不支持此思考深度' in response.json()['detail']
    assert db.get_thread(target_id) == before


def test_patch_relay_agy_suffix_clears_redundant_effort(hub):
    """PATCH 仅模型/深度也复用 AGY 后缀清洗，冗余 effort 不落库。"""
    client, db = hub.client, hub.db
    upstream = db.create_thread(title='后缀上游')['id']
    target_id = db.create_thread(title='后缀目标', preferred_engine='agy')['id']
    relay_id = db.create_thread_relay(target_id, [upstream], '原指令')['id']
    response = client.patch(f'/api/threads/{target_id}/relays/{relay_id}', json={
        'model': 'gemini-4-neon-xhigh', 'reasoning_effort': 'xhigh'})
    assert response.status_code == 200, response.text
    target = response.json()['target_thread']
    assert target['preferred_model'] == 'gemini-4-neon-xhigh'
    assert target['preferred_effort'] == ''
    assert db.get_thread(target_id)['preferred_effort'] == ''


# ===================== send 路由透传 =====================

def test_send_route_forwards_advisor_keys(hub, monkeypatch):
    """/api/threads/new/send 显式携带顾问位键时透传给 runner（W-Wire-1 键名对齐）。"""
    calls: list[dict] = []

    async def fake_start_turn(**options):
        calls.append(options)
        thread = options.get('preloaded_thread') or hub.db.get_thread(options['thread_id'])
        return {'thread': thread, 'user_message': {'id': 1}, 'assistant_message': {'id': 2},
                'effective_exit': 'auto', 'handoff_from': ''}

    monkeypatch.setattr(hub.runner, 'start_turn', fake_start_turn)
    response = hub.client.post('/api/threads/new/send', json={
        'text': '带顾问位的发送', 'engine': 'agy',
        'advisor_enabled': True,
        'advisor_harness': 'codex',
        'advisor_gate_limit': 99,
        'advisor_breaker_pct': 200,
    })
    assert response.status_code == 200, response.text
    options = calls[-1]
    assert options['advisor_enabled'] is True
    assert options['advisor_harness'] == 'codex'
    assert options['advisor_gate_limit'] == 10
    assert options['advisor_breaker_pct'] == 80
    # 旧调用方（请求体不携带新键）不透传，保持与未合入 W-Wire-1 的 runner 兼容。
    response = hub.client.post('/api/threads/new/send', json={'text': '普通发送', 'engine': 'agy'})
    assert response.status_code == 200, response.text
    assert 'advisor_enabled' not in calls[-1]
    assert 'advisor_breaker_pct' not in calls[-1]


# ===================== AGY 会话写入口模型校验 =====================

def test_create_thread_rejects_placeholder_agy_model(hub):
    """POST /api/threads：agy 引擎携带 MODEL_PLACEHOLDER_* 占位模型返回 400 中文报错。"""
    response = hub.client.post('/api/threads', json={
        'preferred_engine': 'agy', 'preferred_model': 'MODEL_PLACEHOLDER_M26'})
    assert response.status_code == 400, response.text
    detail = response.json()['detail']
    assert '无效的 AGY 模型 ID' in detail
    assert 'MODEL_PLACEHOLDER_M26' in detail


def test_patch_thread_rejects_placeholder_agy_model(hub):
    """PATCH：显式携带 engine 或仅传 model（沿用原线程 agy 引擎）都拦截占位模型。"""
    client, db = hub.client, hub.db
    tid = db.create_thread(title='接力会话', preferred_engine='agy')['id']
    # 显式携带 preferred_engine 的场景。
    response = client.patch(f'/api/threads/{tid}', json={
        'preferred_engine': 'agy', 'preferred_model': 'MODEL_PLACEHOLDER_M26'})
    assert response.status_code == 400, response.text
    assert '无效的 AGY 模型 ID' in response.json()['detail']
    # 仅传 preferred_model 不传 preferred_engine：沿用原线程的 agy 引擎判定。
    response = client.patch(f'/api/threads/{tid}', json={'preferred_model': 'MODEL_PLACEHOLDER_M26'})
    assert response.status_code == 400, response.text
    assert '无效的 AGY 模型 ID' in response.json()['detail']
    # 落库未被污染。
    assert db.get_thread(tid)['preferred_model'] == ''


def test_agy_thought_suffix_model_clears_redundant_effort(hub):
    """POST/PATCH：模型自带思考档位（后缀）时冗余 preferred_effort 自动清空并持久化。"""
    client, db = hub.client, hub.db
    # POST：gemini-4-neon-xhigh + xhigh → 创建后 effort 归空。
    response = client.post('/api/threads', json={
        'preferred_engine': 'agy', 'preferred_model': 'gemini-4-neon-xhigh',
        'preferred_effort': 'xhigh'})
    assert response.status_code == 200, response.text
    tid = response.json()['thread']['id']
    thread = db.get_thread(tid)
    assert thread['preferred_model'] == 'gemini-4-neon-xhigh'
    assert thread['preferred_effort'] == ''
    # PATCH：显式改模型为带后缀型号时 effort 同步清空。
    response = client.patch(f'/api/threads/{tid}', json={
        'preferred_model': 'gemini-4-neon-xhigh', 'preferred_effort': 'high'})
    assert response.status_code == 200, response.text
    assert db.get_thread(tid)['preferred_effort'] == ''
    # PATCH：仅改 effort（模型带后缀、原 effort 非空）→ 写入值同样归空。
    db.update_thread(tid, preferred_effort='high')
    response = client.patch(f'/api/threads/{tid}', json={'preferred_effort': 'xhigh'})
    assert response.status_code == 200, response.text
    assert db.get_thread(tid)['preferred_effort'] == ''


def test_non_agy_engine_model_choice_unaffected(hub):
    """非 agy 引擎：占位模型不拦截、带后缀模型的 effort 原样保留。"""
    client, db = hub.client, hub.db
    # POST：codex 引擎携带占位模型照常创建。
    response = client.post('/api/threads', json={
        'preferred_engine': 'codex', 'preferred_model': 'MODEL_PLACEHOLDER_M26',
        'preferred_effort': 'xhigh'})
    assert response.status_code == 200, response.text
    tid = response.json()['thread']['id']
    thread = db.get_thread(tid)
    assert thread['preferred_model'] == 'MODEL_PLACEHOLDER_M26'
    assert thread['preferred_effort'] == 'xhigh'
    # PATCH：codex 引擎改带后缀模型与 effort，全部原样落库。
    response = client.patch(f'/api/threads/{tid}', json={
        'preferred_model': 'gemini-4-neon-xhigh', 'preferred_effort': 'xhigh'})
    assert response.status_code == 200, response.text
    thread = db.get_thread(tid)
    assert thread['preferred_model'] == 'gemini-4-neon-xhigh'
    assert thread['preferred_effort'] == 'xhigh'
