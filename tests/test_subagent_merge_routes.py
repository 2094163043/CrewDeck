# -*- coding: utf-8 -*-
"""并行隔离与合并记录 HTTP 接口单测：配置校验、精简脱敏、事务撤回、改选与重融合。"""
import hashlib

import pytest
from fastapi.testclient import TestClient

from modules import subagent_harness, workspace_merge
from modules.cli_runners import ThreadRunManager
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """构建使用临时数据库与临时工作区的 FastAPI 测试客户端。"""
    db = HubDatabase(tmp_path / 'subagent-merge-routes.db')
    router = LocalExitProxyRouter(host='127.0.0.1', port=0)
    runner = ThreadRunManager(db, router)

    async def empty(*args, **kwargs):
        return []

    events = []
    monkeypatch.setattr(runner, 'inspect_engines_status', empty)
    monkeypatch.setattr(router, 'list_exits_with_status', empty)
    # 捕获全局广播，验证合并状态更新事件载荷。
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


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def _prepare_merge(tmp_path, merge_id: str, *, pre_text='ours\n',
                   theirs_text='theirs\n', merged_text='merged\n'):
    """在临时工作区执行一次真实三方合并落盘，返回可直接入库的合并记录字段。"""
    workspace = tmp_path / f'ws-{merge_id}'
    workspace.mkdir(parents=True, exist_ok=True)
    target = workspace / 'a.txt'
    target.write_text(pre_text, encoding='utf-8')
    result = workspace_merge.apply_merge_atomically(
        workspace,
        merge_id,
        [{'path': 'a.txt', 'content': merged_text}],
        expected_ours_hashes={'a.txt': _sha256_text(pre_text)},
        snap_root=tmp_path / f'snaps-{merge_id}',
        theirs_files=[{'path': 'a.txt', 'content': theirs_text}],
        lock_root=tmp_path / f'locks-{merge_id}',
        run_id=f'run-{merge_id}',
        thread_id='th-merge',
    )
    assert result['ok'] is True
    return workspace, result


def test_ui_prefs_merge_config_save_and_invalid_fallback(hub):
    """ui_prefs 白名单保存并行隔离模式与冲突策略，非法值回退默认。"""
    client = hub['client']
    saved = client.post('/api/ui-prefs', json={
        'subagent_isolation_mode': 'off',
        'subagent_conflict_policy': 'manual',
    })
    assert saved.status_code == 200, saved.text
    prefs = saved.json()['ui_prefs']
    assert prefs['subagent_isolation_mode'] == 'off'
    assert prefs['subagent_conflict_policy'] == 'manual'

    fallback = client.post('/api/ui-prefs', json={
        'subagent_isolation_mode': 'invalid_mode',
        'subagent_conflict_policy': 'invalid_policy',
    })
    assert fallback.status_code == 200, fallback.text
    prefs = fallback.json()['ui_prefs']
    assert prefs['subagent_isolation_mode'] == 'auto_merge'
    assert prefs['subagent_conflict_policy'] == 'auto_last_intent'

    got = client.get('/api/ui-prefs')
    assert got.status_code == 200
    assert got.json()['ui_prefs']['subagent_isolation_mode'] == 'auto_merge'
    assert got.json()['ui_prefs']['subagent_conflict_policy'] == 'auto_last_intent'

    # bootstrap 透出默认值，便于前端在未保存偏好时对齐。
    boot = client.get('/api/bootstrap')
    assert boot.status_code == 200
    assert boot.json()['subagent_isolation_mode'] == 'auto_merge'
    assert boot.json()['subagent_conflict_policy'] == 'auto_last_intent'


def test_get_merge_record_hides_snapshot_absolute_paths(hub):
    """合并记录查询返回精简字段并隐藏本机快照绝对路径。"""
    client, db = hub['client'], hub['db']
    db.create_subagent_merge_record(
        'm-get', 'run-get', thread_id='th-get', workspace_dir='/tmp/secret-workspace',
        isolation_mode='auto_merge', policy='manual', status='conflict_pending',
        conflict_files=['a.py'], merged_files=[{'path': 'a.py', 'status': 'modified'}],
        high_risk_reasons=['命中高风险'], verify_passed=False, verify_summary='待人工',
        pre_merge_snap_dir='/tmp/secret-pre-merge-abc',
        theirs_snap_dir='/tmp/secret-theirs-def',
        base_snap_dir='/tmp/secret-base-ghi',
        error_text='',
    )
    response = client.get('/api/subagents/merges/m-get')
    assert response.status_code == 200, response.text
    body = response.json()
    merge = body['merge']
    assert merge['id'] == 'm-get'
    assert merge['status'] == 'conflict_pending'
    assert merge['conflict_files'] == ['a.py']
    assert merge['can_revert'] is False
    assert merge['can_switch'] is True
    # 快照绝对路径与敏感键名均不得出现在响应中。
    for secret in ('/tmp/secret-pre-merge-abc', '/tmp/secret-theirs-def',
                   '/tmp/secret-base-ghi', '/tmp/secret-workspace'):
        assert secret not in response.text
    for hidden_key in ('pre_merge_snap_dir', 'theirs_snap_dir', 'base_snap_dir', 'workspace_dir'):
        assert hidden_key not in response.text

    missing = client.get('/api/subagents/merges/not-exist')
    assert missing.status_code == 404


def test_revert_merge_success_and_drift_conflict(hub):
    """事务级撤回成功恢复合并前文件；文件漂移时返回 409 与冲突明细。"""
    client, db, tmp_path, events = hub['client'], hub['db'], hub['tmp_path'], hub['events']
    workspace, applied = _prepare_merge(tmp_path, 'm-revert')
    db.create_subagent_merge_record(
        'm-revert', 'run-m-revert', thread_id='th-revert',
        workspace_dir=str(workspace), isolation_mode='auto_merge',
        policy='auto_last_intent', status='clean_merged',
        conflict_files=[], merged_files=applied['merged_files'],
        pre_merge_snap_dir=applied['pre_merge_snap_dir'],
        theirs_snap_dir=applied['theirs_snap_dir'],
        base_snap_dir='',
    )
    response = client.post('/api/subagents/merges/m-revert/revert')
    assert response.status_code == 200, response.text
    body = response.json()
    assert body['ok'] is True
    assert body['merge']['status'] == 'reverted'
    assert body['merge']['reverted_at'] is not None
    assert (workspace / 'a.txt').read_text(encoding='utf-8') == 'ours\n'
    assert any(ev.get('type') == 'subagent_merge_updated' and ev.get('run_id') == 'run-m-revert'
               for ev in events)

    # 文件在合并后被外部修改，撤回必须拒绝并返回冲突文件。
    workspace2, applied2 = _prepare_merge(tmp_path, 'm-drift')
    db.create_subagent_merge_record(
        'm-drift', 'run-m-drift', thread_id='th-drift',
        workspace_dir=str(workspace2), isolation_mode='auto_merge',
        policy='auto_last_intent', status='clean_merged',
        conflict_files=[], merged_files=applied2['merged_files'],
        pre_merge_snap_dir=applied2['pre_merge_snap_dir'],
        theirs_snap_dir=applied2['theirs_snap_dir'],
        base_snap_dir='',
    )
    (workspace2 / 'a.txt').write_text('user later edit\n', encoding='utf-8')
    drift = client.post('/api/subagents/merges/m-drift/revert')
    assert drift.status_code == 409, drift.text
    detail = drift.json()['detail']
    assert 'a.txt' in detail['conflict_files']
    assert db.get_subagent_merge_record('m-drift')['status'] == 'clean_merged'


def test_switch_side_ours_theirs_and_invalid_side(hub, monkeypatch):
    """一键改选支持 ours/theirs 并更新记录；非法 side 返回 422。"""
    client, db, events = hub['client'], hub['db'], hub['events']
    calls = []

    def fake_switch(workspace_dir, record, side, *, lock_root=None):
        calls.append({'workspace_dir': workspace_dir, 'merge_id': record['id'],
                      'side': side, 'lock_root': lock_root})
        return {
            'ok': True,
            'side': side,
            'merged_files': [{'path': 'a.txt', 'status': 'restored', 'after_sha256': side}],
        }

    monkeypatch.setattr(workspace_merge, 'switch_merge_side', fake_switch)

    for merge_id, side in (('m-switch-ours', 'ours'), ('m-switch-theirs', 'theirs')):
        db.create_subagent_merge_record(
            merge_id, f'run-{merge_id}', thread_id='th-switch',
            workspace_dir=str(hub['tmp_path'] / merge_id),
            isolation_mode='auto_merge', policy='auto_last_intent',
            status='clean_merged', conflict_files=[],
            merged_files=[{'path': 'a.txt', 'status': 'modified'}],
            pre_merge_snap_dir='/tmp/pre', theirs_snap_dir='/tmp/theirs',
        )
        response = client.post(f'/api/subagents/merges/{merge_id}/switch-side',
                               json={'side': side})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body['ok'] is True
        assert body['merge']['status'] == 'switched'
        assert body['merge']['arbiter_decision'] == f'user_switch_{side}'
        assert body['merge']['merged_files'][0]['after_sha256'] == side
        saved = db.get_subagent_merge_record(merge_id)
        assert saved['status'] == 'switched'
        assert saved['arbiter_decision'] == f'user_switch_{side}'

    assert [call['side'] for call in calls] == ['ours', 'theirs']
    assert any(ev.get('type') == 'subagent_merge_updated' and
               ev.get('merge', {}).get('id') == 'm-switch-theirs' for ev in events)

    invalid = client.post('/api/subagents/merges/m-switch-ours/switch-side',
                          json={'side': 'both'})
    assert invalid.status_code == 422


def test_retry_arbiter_calls_harness_and_returns_updated_record(hub, monkeypatch):
    """补指令重融合调用 harness 延迟导入入口，广播并返回更新后的精简记录。"""
    client, db, events = hub['client'], hub['db'], hub['events']
    db.create_subagent_merge_record(
        'm-retry', 'run-m-retry', thread_id='th-retry', workspace_dir='/tmp/ws-retry',
        isolation_mode='auto_merge', policy='auto_last_intent',
        status='conflict_pending', conflict_files=['a.py'],
        merged_files=[], high_risk_reasons=[],
        pre_merge_snap_dir='/tmp/pre-secret',
        theirs_snap_dir='/tmp/theirs-secret',
    )
    called = {}

    async def fake_retry(db_arg, merge_id, instruction=''):
        called.update(db=db_arg, merge_id=merge_id, instruction=instruction)
        return db_arg.update_subagent_merge_record(
            merge_id,
            status='arbiter_merged',
            arbiter_decision='merged_both',
            arbiter_rationale='按补充指令融合双方改动',
            merged_files=[{'path': 'a.py', 'status': 'modified'}],
            verify_passed=True,
            verify_summary='通过',
        )

    monkeypatch.setattr(subagent_harness, 'retry_merge_with_arbiter', fake_retry, raising=False)
    response = client.post('/api/subagents/merges/m-retry/retry-arbiter',
                           json={'instruction': '保留双方功能'})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body['ok'] is True
    assert body['merge']['status'] == 'arbiter_merged'
    assert body['merge']['arbiter_decision'] == 'merged_both'
    assert body['merge']['merged_files'] == [{'path': 'a.py', 'status': 'modified'}]
    assert called == {'db': db, 'merge_id': 'm-retry', 'instruction': '保留双方功能'}
    assert any(ev.get('type') == 'subagent_merge_updated' and
               ev.get('merge', {}).get('id') == 'm-retry' for ev in events)
    assert '/tmp/pre-secret' not in response.text
