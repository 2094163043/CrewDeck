# -*- coding: utf-8 -*-
"""项目级合并策略路由单测：继承/探测、原子保存、删除恢复与线程详情主对话融合卡片挂载。"""
import json

import pytest
from fastapi.testclient import TestClient

from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules import workspace_merge_policy as policy_mod


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """构建使用临时数据库与临时工作区的 FastAPI 测试客户端。"""
    db = HubDatabase(tmp_path / 'workspace-merge-policy-routes.db')
    router = LocalExitProxyRouter(host='127.0.0.1', port=0)
    runner = ThreadRunManager(db, router)

    async def empty(*args, **kwargs):
        return []

    events = []
    monkeypatch.setattr(runner, 'inspect_engines_status', empty)
    monkeypatch.setattr(router, 'list_exits_with_status', empty)
    # 捕获全局广播，验证策略更新事件载荷。
    monkeypatch.setattr(runner, 'broadcast_global', lambda event: events.append(event))
    app = build_api_app(db, router, runner)
    with TestClient(app, client=('127.0.0.1', 50000),
                    headers={'X-Real-IP': '100.127.255.255'}) as client:
        # 测试环境默认要求登录：读取临时库生成的初始管理员密码完成鉴权。
        password = (tmp_path / 'initial_admin_password.txt').read_text(encoding='utf-8').strip()
        login = client.post('/api/auth/login', json={'username': 'admin', 'password': password})
        assert login.status_code == 200, login.text
        yield dict(client=client, db=db, runner=runner, app=app,
                   tmp_path=tmp_path, events=events)
    db.close()


def test_get_merge_policy_default_and_project_file_detection(hub):
    """GET 读取默认继承策略与 .crewdeck-merge.json 探测结果。"""
    client, tmp_path = hub['client'], hub['tmp_path']
    ws = tmp_path / 'ws-default'
    ws.mkdir()
    resolved_ws = str(ws.resolve())

    # 未传 workspace_dir 时仅返回项目覆盖列表。
    listing = client.get('/api/workspaces/merge-policy')
    assert listing.status_code == 200, listing.text
    body = listing.json()
    assert body['ok'] is True
    assert body['overrides'] == {}
    assert 'policy' not in body

    # 空工作区继承默认策略。
    default_resp = client.get('/api/workspaces/merge-policy',
                              params={'workspace_dir': resolved_ws})
    assert default_resp.status_code == 200, default_resp.text
    default_body = default_resp.json()
    assert default_body['ok'] is True
    assert default_body['overrides'] == {}
    default_policy = default_body['policy']
    assert default_policy['workspace_dir'] == resolved_ws
    assert default_policy['isolation_mode'] == policy_mod.DEFAULT_ISOLATION_MODE
    assert default_policy['conflict_policy'] == policy_mod.DEFAULT_CONFLICT_POLICY
    assert default_policy['isolate_main_turns'] is True
    assert default_policy['source'] == 'default'
    assert default_policy['has_project_file'] is False
    assert default_policy['has_db_override'] is False

    # 项目根目录策略文件应被探测并优先生效。
    (ws / policy_mod.PROJECT_POLICY_FILENAME).write_text(json.dumps({
        'isolation_mode': 'off',
        'conflict_policy': 'manual',
        'isolate_main_turns': False,
        'extra_skip_dirs': ['tmp', 'generated'],
        'include_dirs': ['data'],
        'extra_high_risk_patterns': ['billing/*'],
        'verify_cmds': ['pytest -q'],
    }), encoding='utf-8')
    project_resp = client.get('/api/workspaces/merge-policy',
                              params={'workspace_dir': resolved_ws})
    assert project_resp.status_code == 200, project_resp.text
    project_policy = project_resp.json()['policy']
    assert project_policy['source'] == 'project_file'
    assert project_policy['has_project_file'] is True
    assert project_policy['isolation_mode'] == 'off'
    assert project_policy['conflict_policy'] == 'manual'
    assert project_policy['isolate_main_turns'] is False
    assert project_policy['extra_skip_dirs'] == ['tmp', 'generated']
    assert project_policy['include_dirs'] == ['data']
    assert project_policy['extra_high_risk_patterns'] == ['billing/*']
    assert project_policy['verify_cmds'] == ['pytest -q']


def test_put_merge_policy_persists_override_and_validates_input(hub):
    """PUT 原子保存项目级覆盖并广播，非法参数与空路径返回 422。"""
    client, db, tmp_path, events = (
        hub['client'], hub['db'], hub['tmp_path'], hub['events'])
    ws = tmp_path / 'ws-put'
    ws.mkdir()
    resolved_ws = str(ws.resolve())

    saved = client.put('/api/workspaces/merge-policy', json={
        'workspace_dir': resolved_ws,
        'isolation_mode': 'off',
        'conflict_policy': 'manual',
        'isolate_main_turns': False,
        'extra_skip_dirs': ['tmp/', 'tmp'],
        'include_dirs': ['data'],
        'extra_high_risk_patterns': ['billing/*'],
        'verify_cmds': ['pytest -q'],
    })
    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert body['ok'] is True
    policy = body['policy']
    assert policy['workspace_dir'] == resolved_ws
    assert policy['source'] == 'db'
    assert policy['has_db_override'] is True
    assert policy['isolation_mode'] == 'off'
    assert policy['conflict_policy'] == 'manual'
    assert policy['isolate_main_turns'] is False
    assert policy['extra_skip_dirs'] == ['tmp']
    assert policy['include_dirs'] == ['data']
    assert policy['extra_high_risk_patterns'] == ['billing/*']
    assert policy['verify_cmds'] == ['pytest -q']
    assert resolved_ws in body['overrides']
    assert body['overrides'][resolved_ws]['isolation_mode'] == 'off'
    # 已通过原子设置接口落库。
    stored = db.get_setting(policy_mod.WORKSPACE_MERGE_POLICIES_KEY)
    assert isinstance(stored, dict) and resolved_ws in stored
    # 广播事件载荷包含工作区与重新计算后的生效策略。
    assert any(ev.get('type') == 'workspace_merge_policy_updated'
               and ev.get('workspace_dir') == resolved_ws
               and ev.get('policy', {}).get('isolation_mode') == 'off'
               for ev in events)

    # 空路径、缺字段、相对路径与非法策略参数均返回 422。
    invalid_payloads = [
        {'isolation_mode': 'off'},
        {'workspace_dir': '   '},
        {'workspace_dir': 'relative/ws'},
        {'workspace_dir': resolved_ws, 'isolation_mode': 'bad'},
        {'workspace_dir': resolved_ws, 'conflict_policy': 'bad'},
        {'workspace_dir': resolved_ws, 'isolate_main_turns': 'not-bool'},
        {'workspace_dir': resolved_ws, 'extra_skip_dirs': ['../escape']},
        {'workspace_dir': resolved_ws, 'extra_skip_dirs': ['/abs/path']},
        {'workspace_dir': resolved_ws, 'verify_cmds': [123]},
    ]
    for payload in invalid_payloads:
        resp = client.put('/api/workspaces/merge-policy', json=payload)
        assert resp.status_code == 422, (payload, resp.text)
    # 非法请求不得破坏已保存覆盖。
    overrides = client.get('/api/workspaces/merge-policy').json()['overrides']
    assert overrides[resolved_ws]['conflict_policy'] == 'manual'


def test_delete_merge_policy_restores_inherited_global_policy(hub):
    """DELETE 清除项目级覆盖并恢复继承全局 ui_prefs 策略。"""
    client, tmp_path, events = hub['client'], hub['tmp_path'], hub['events']
    ws = tmp_path / 'ws-delete'
    ws.mkdir()
    resolved_ws = str(ws.resolve())

    # 先设置全局 ui_prefs 偏好，作为删除覆盖后的继承来源。
    prefs = client.post('/api/ui-prefs', json={
        'subagent_isolation_mode': 'off',
        'subagent_conflict_policy': 'manual',
    })
    assert prefs.status_code == 200, prefs.text

    saved = client.put('/api/workspaces/merge-policy', json={
        'workspace_dir': resolved_ws,
        'isolation_mode': 'auto_merge',
        'conflict_policy': 'auto_compat_only',
        'verify_cmds': ['make test'],
    })
    assert saved.status_code == 200, saved.text
    assert saved.json()['policy']['source'] == 'db'

    deleted = client.delete('/api/workspaces/merge-policy',
                            params={'workspace_dir': resolved_ws})
    assert deleted.status_code == 200, deleted.text
    body = deleted.json()
    assert body['ok'] is True
    assert body['removed'] is True
    policy = body['policy']
    assert policy['source'] == 'ui_prefs'
    assert policy['has_db_override'] is False
    assert policy['isolation_mode'] == 'off'
    assert policy['conflict_policy'] == 'manual'
    assert body['overrides'] == {}
    assert any(ev.get('type') == 'workspace_merge_policy_updated'
               and ev.get('workspace_dir') == resolved_ws
               and ev.get('policy', {}).get('source') == 'ui_prefs'
               for ev in events)

    # 重复删除返回 removed=False，且空 workspace_dir 返回 422。
    again = client.delete('/api/workspaces/merge-policy',
                          params={'workspace_dir': resolved_ws})
    assert again.status_code == 200, again.text
    assert again.json()['removed'] is False
    empty = client.delete('/api/workspaces/merge-policy', params={'workspace_dir': '  '})
    assert empty.status_code == 422
    missing = client.delete('/api/workspaces/merge-policy')
    assert missing.status_code == 422


def test_thread_detail_mounts_slim_main_merge_record_without_paths(hub, monkeypatch):
    """线程详情批量挂载主对话脱敏 merge_record，且不泄露本机快照路径、无 N+1 查询。"""
    client, db = hub['client'], hub['db']
    thread = db.create_thread('主对话融合卡片')
    tid = thread['id']
    user_msg = db.add_message(tid, 'user', '请并行处理')
    assistant_msg = db.add_message(tid, 'assistant', '已完成并行融合')
    other_assistant = db.add_message(tid, 'assistant', '普通助手消息')
    assistant_id = assistant_msg['id']

    # 主对话并发融合记录（run_id 约定为 main_{thread_id}_{msg_id}）。
    db.create_subagent_merge_record(
        'm-main', f'main_{tid}_{assistant_id}', thread_id=tid,
        message_id=assistant_id, workspace_dir='/tmp/secret-main-workspace',
        isolation_mode='auto_merge', policy='auto_last_intent',
        status='clean_merged', conflict_files=['src/app.py'],
        merged_files=[{'path': 'src/app.py', 'status': 'modified'}],
        high_risk_reasons=['命中高风险文件'], verify_passed=True,
        verify_summary='验测通过',
        pre_merge_snap_dir='/tmp/secret-pre-merge-main',
        theirs_snap_dir='/tmp/secret-theirs-main',
        base_snap_dir='/tmp/secret-base-main',
    )
    # 非主对话 run_id 的记录不得挂载到主消息上。
    db.create_subagent_merge_record(
        'm-sub', 'run-subagent-1', thread_id=tid,
        workspace_dir='/tmp/secret-sub-workspace',
        status='conflict_pending',
        pre_merge_snap_dir='/tmp/secret-sub-pre',
    )

    # 统计线程合并记录批量查询次数，确认没有按消息逐条查询的 N+1。
    calls = []
    original_lister = db.list_subagent_merge_records_for_thread

    def counting_lister(thread_id, *, limit=30):
        calls.append((thread_id, limit))
        return original_lister(thread_id, limit=limit)

    monkeypatch.setattr(db, 'list_subagent_merge_records_for_thread', counting_lister)

    resp = client.get(f'/api/threads/{tid}')
    assert resp.status_code == 200, resp.text
    assert calls == [(tid, 50)]
    messages = resp.json()['messages']
    by_id = {msg['id']: msg for msg in messages}
    assert 'merge_record' not in by_id[user_msg['id']]
    assert 'merge_record' not in by_id[other_assistant['id']]
    merge = by_id[assistant_id]['merge_record']
    assert merge['id'] == 'm-main'
    assert merge['run_id'] == f'main_{tid}_{assistant_id}'
    assert merge['status'] == 'clean_merged'
    assert merge['conflict_files'] == ['src/app.py']
    assert merge['merged_files'] == [{'path': 'src/app.py', 'status': 'modified'}]
    assert merge['high_risk_reasons'] == ['命中高风险文件']
    assert merge['verify_passed'] is True
    assert merge['can_revert'] is True
    assert merge['can_switch'] is True
    # 脱敏：隐藏快照绝对路径与敏感键名均不得出现在响应中。
    for secret in ('/tmp/secret-pre-merge-main', '/tmp/secret-theirs-main',
                   '/tmp/secret-base-main', '/tmp/secret-main-workspace',
                   '/tmp/secret-sub-workspace', '/tmp/secret-sub-pre'):
        assert secret not in resp.text
    for hidden_key in ('pre_merge_snap_dir', 'theirs_snap_dir', 'base_snap_dir'):
        assert hidden_key not in resp.text

    # slim 视图同样保留主对话融合卡片数据。
    slim_resp = client.get(f'/api/threads/{tid}', params={'slim': '1'})
    assert slim_resp.status_code == 200, slim_resp.text
    slim_by_id = {msg['id']: msg for msg in slim_resp.json()['messages']}
    assert slim_by_id[assistant_id]['merge_record']['id'] == 'm-main'
    assert '/tmp/secret-pre-merge-main' not in slim_resp.text
