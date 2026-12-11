# -*- coding: utf-8 -*-
"""Agent OS 集中路由端到端测试。

基于真实临时 HubDatabase + ConnectorVault + FastAPI TestClient，覆盖五组路由
（/api/memories、/api/approvals、/api/spaces、/api/events、/api/connectors）
的正常路径与 400/401/403/404 安全边界。全程零外网请求、零真实发信。
"""
from __future__ import annotations

import hashlib
import hmac

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules.action_gate import ActionGateManager
from modules.agent_os_routes import register_agent_os_routes
from modules.connector_vault import ConnectorVault
from modules.db import HubDatabase
from modules.event_connectors import EventTriggerManager
from modules.spaces_core import SpacesManager


@pytest.fixture
def hub(tmp_path):
    """真实临时库与凭据隔离库，以及挂在同一库上的三件套管理器。"""
    db = HubDatabase(tmp_path / 'hub.db')
    vault = ConnectorVault(tmp_path / 'connector_vault.json')
    # 独立构建闸门，不给 event_mgr 传闸门：避免注册真实代发执行器（绝不真发信）。
    gate = ActionGateManager(db)
    spaces = SpacesManager(db)
    # 事件管理器：single 槽直通；注入临时 runtime_dir，绝不启动后台轮询。
    event_mgr = EventTriggerManager(db, vault, runtime_dir=tmp_path, slot='single')
    return SimpleHub(db=db, vault=vault, gate=gate, spaces=spaces, event_mgr=event_mgr)


class SimpleHub:
    """轻量容器：把测试依赖打包传递，便于夹具与用例读写。"""

    def __init__(self, **deps):
        self.__dict__.update(deps)


@pytest.fixture
def client(hub):
    """主应用：五组路由全部注册（含 event_mgr），并挂广播收集器。"""
    events: list[dict] = []
    hub.events = events
    app = FastAPI()
    register_agent_os_routes(
        app, hub.db,
        action_gate=hub.gate,
        spaces_mgr=hub.spaces,
        event_mgr=hub.event_mgr,
        vault=hub.vault,
        broadcast_fn=events.append,
    )
    with TestClient(app) as c:
        # 把广播收集器挂在 client 上，便于用例断言 WS 事件已派发。
        c._hub_events = events
        yield c


@pytest.fixture
def bare_client(hub):
    """降级应用：event_mgr 未配置，验证依赖实时轮询的路由返回 503。"""
    app = FastAPI()
    register_agent_os_routes(app, hub.db, vault=hub.vault)
    with TestClient(app) as c:
        yield c


# ---------------------------------------------------------------------------
# 组 1：记忆
# ---------------------------------------------------------------------------

def test_memory_crud_full_lifecycle(client):
    # 新建正常记忆
    res = client.post('/api/memories', json={
        'scope': 'global', 'category': 'preference',
        'title': '界面偏好', 'content': '我偏好深色主题与紧凑排版',
    })
    assert res.status_code == 200
    body = res.json()
    assert body['ok'] is True and body['item']['id']
    mid = body['item']['id']
    # 广播了 memory_update 事件
    assert any(e.get('type') == 'memory_update' for e in client._hub_events)  # type: ignore[attr-defined]

    # 列表可查到
    res = client.get('/api/memories')
    assert res.status_code == 200
    data = res.json()
    assert data['ok'] is True and len(data['items']) >= 1
    # 关键词过滤
    res = client.get('/api/memories', params={'q': '深色'})
    assert any(item['id'] == mid for item in res.json()['items'])
    res = client.get('/api/memories', params={'q': '不存在的关键词xyz'})
    assert all(item['id'] != mid for item in res.json()['items'])

    # PATCH 更新
    res = client.patch(f'/api/memories/{mid}', json={'content': '我偏好浅色主题与宽松排版'})
    assert res.status_code == 200
    assert '浅色' in res.json()['item']['content']

    # PATCH 空内容 → 400
    res = client.patch(f'/api/memories/{mid}', json={'content': '   '})
    assert res.status_code == 400

    # DELETE 成功后再次删除 → 404
    res = client.delete(f'/api/memories/{mid}')
    assert res.status_code == 200 and res.json()['deleted'] is True
    res = client.delete(f'/api/memories/{mid}')
    assert res.status_code == 404


def test_memory_rejects_sensitive_secret_and_empty(client):
    # 疑似 API Key → 400
    res = client.post('/api/memories', json={'content': '我的 key 是 sk-abcdefgh1234567890'})
    assert res.status_code == 400
    # 疑似明文密码赋值 → 400
    res = client.post('/api/memories', json={'content': 'password=super-secret-pass'})
    assert res.status_code == 400
    # 空内容 → 400
    res = client.post('/api/memories', json={'content': ''})
    assert res.status_code == 400
    # 非法分类 → 400
    res = client.post('/api/memories', json={'content': '正常内容', 'category': 'bad'})
    assert res.status_code == 400
    # PATCH 成命中敏感凭据 → 400
    created = client.post('/api/memories', json={'content': '正常记忆内容'}).json()['item']
    res = client.patch(f"/api/memories/{created['id']}", json={'content': 'token: ghp_' + 'a' * 20})
    assert res.status_code == 400
    # PATCH 不存在的记忆 → 404
    res = client.patch('/api/memories/no-such-id', json={'content': '任意内容'})
    assert res.status_code == 404


def test_memory_extract_saves_explicit_statements(client):
    text = '记住：我喜欢在早晨做深度工作\n这句话没有触发句式'
    res = client.post('/api/memories/extract', json={'text': text, 'save': False})
    assert res.status_code == 200
    data = res.json()
    assert data['ok'] is True and len(data['candidates']) == 1
    assert data['saved'] == []
    # save=True 落库
    res = client.post('/api/memories/extract', json={'text': text, 'save': True})
    data = res.json()
    assert len(data['saved']) == 1
    assert data['saved'][0]['action'] == 'created'
    # 落库后列表可查到
    res = client.get('/api/memories')
    assert any('深度工作' in item['content'] for item in res.json()['items'])


# ---------------------------------------------------------------------------
# 组 2：审批闸门
# ---------------------------------------------------------------------------

def test_approval_list_and_pending_count(client):
    res = client.get('/api/approvals')
    assert res.status_code == 200
    data = res.json()
    assert data['ok'] is True and data['items'] == [] and data['pending_count'] == 0
    res = client.get('/api/approvals/pending-count')
    assert res.status_code == 200 and res.json()['pending_count'] == 0


def test_approval_create_approve_reject_flow(client):
    # 创建两条审批单
    r1 = client.post('/api/approvals', json={
        'action_type': 'webhook_write', 'title': '外发 webhook 写入',
        'payload': {'url': 'https://example.com/hook'},
    }).json()['item']
    r2 = client.post('/api/approvals', json={
        'action_type': 'send_email', 'title': '给同事发周报',
    }).json()['item']
    assert r1['status'] == 'pending' and r1['short_code']

    # 待审批计数为 2
    assert client.get('/api/approvals/pending-count').json()['pending_count'] == 2

    # 批准第一条（无执行器 → 不执行，仅落 approved）
    res = client.post(f"/api/approvals/{r1['id']}/approve", json={'note': 'ok'})
    assert res.status_code == 200
    data = res.json()
    assert data['ok'] is True and data['already_decided'] is False
    assert data['approval']['status'] == 'approved'

    # 重复批准 → 幂等 already_decided=True
    res = client.post(f"/api/approvals/{r1['id']}/approve", json={})
    assert res.status_code == 200 and res.json()['already_decided'] is True

    # 拒绝第二条
    res = client.post(f"/api/approvals/{r2['short_code']}/reject", json={'note': '不发'})
    assert res.status_code == 200
    assert res.json()['approval']['status'] == 'rejected'

    # 列表与状态过滤
    res = client.get('/api/approvals', params={'status': 'pending'})
    assert res.json()['items'] == []
    res = client.get('/api/approvals')
    assert res.json()['pending_count'] == 0

    # 不存在的审批单 → 404（批准 / 拒绝两条路径）
    assert client.post('/api/approvals/ZZZZ99/approve', json={}).status_code == 404
    assert client.post('/api/approvals/ZZZZ99/reject', json={}).status_code == 404


def test_approval_create_requires_fields(client):
    res = client.post('/api/approvals', json={'title': '缺少动作类型'})
    assert res.status_code == 400
    res = client.post('/api/approvals', json={'action_type': 'send_email'})
    assert res.status_code == 400


# ---------------------------------------------------------------------------
# 组 3：动态空间
# ---------------------------------------------------------------------------

def test_space_create_with_auto_cards(client):
    # 目标命中监控类关键词 → 装配 web_watch 监控卡
    res = client.post('/api/spaces', json={
        'name': '发布监控', 'goal': '监控发版页面的变化',
    })
    assert res.status_code == 200
    data = res.json()
    space = data['space']
    assert len(data['cards']) == 3
    assert any(c['card_type'] == 'web_watch' for c in data['cards'])
    # auto_cards=False 只建空空间
    res = client.post('/api/spaces', json={'name': '空空间', 'auto_cards': False})
    assert res.status_code == 200 and res.json()['cards'] == []
    # 名称缺失 → 400
    assert client.post('/api/spaces', json={'name': ''}).status_code == 400


def test_space_list_meta_and_detail(client):
    client.post('/api/spaces', json={'name': '空间甲', 'auto_cards': False})
    res = client.get('/api/spaces')
    data = res.json()
    assert data['ok'] is True and len(data['items']) >= 1
    meta = data['meta']
    assert meta['icons'] and meta['colors'] and 'checklist' in meta['card_types']

    sid = data['items'][0]['id']
    res = client.get(f'/api/spaces/{sid}')
    assert res.status_code == 200
    detail = res.json()['detail']
    assert detail['space']['id'] == sid and 'cards' in detail and 'threads' in detail
    # 不存在 → 404
    assert client.get('/api/spaces/no-such-space').status_code == 404


def test_space_patch_and_delete(client):
    sid = client.post('/api/spaces', json={'name': '待改空间', 'auto_cards': False}).json()['space']['id']
    res = client.patch(f'/api/spaces/{sid}', json={'name': '改名空间', 'color_token': 'rose'})
    assert res.status_code == 200
    assert res.json()['space']['name'] == '改名空间'
    # 非法色板回退默认值
    res = client.patch(f'/api/spaces/{sid}', json={'color_token': 'not-a-color'})
    assert res.status_code == 200
    # 空名称 → 400
    assert client.patch(f'/api/spaces/{sid}', json={'name': ' '}).status_code == 400
    # 删除后重复删除 → 404
    assert client.delete(f'/api/spaces/{sid}').status_code == 200
    assert client.delete(f'/api/spaces/{sid}').status_code == 404
    assert client.patch('/api/spaces/no-such', json={'name': 'x'}).status_code == 404


def test_space_card_lifecycle_and_checklist_toggle(client):
    sid = client.post('/api/spaces', json={'name': '卡片空间', 'auto_cards': False}).json()['space']['id']

    # 新建清单卡
    res = client.post(f'/api/spaces/{sid}/cards', json={
        'title': '关键待办', 'card_type': 'checklist',
        'data': {'items': [{'id': 'a1', 'text': '写周报', 'done': False}]},
    })
    assert res.status_code == 200
    card = res.json()['card']
    assert card['data']['items'][0]['id'] == 'a1'

    # 非法卡片类型 → 400
    res = client.post(f'/api/spaces/{sid}/cards', json={
        'title': '坏卡', 'card_type': 'evil-type', 'data': {},
    })
    assert res.status_code == 400
    # 标题缺失 → 400
    assert client.post(f'/api/spaces/{sid}/cards', json={'title': '', 'card_type': 'status'}).status_code == 400

    # PATCH 卡片标题与数据
    res = client.patch(f"/api/spaces/{sid}/cards/{card['id']}", json={'title': '待办清单改'})
    assert res.status_code == 200 and res.json()['card']['title'] == '待办清单改'

    # 勾选清单项
    res = client.post(f"/api/spaces/{sid}/cards/{card['id']}/checklist-toggle",
                      json={'item_id': 'a1', 'done': True})
    assert res.status_code == 200
    assert res.json()['card']['data']['items'][0]['done'] is True
    # 不存在的清单项 → 404
    res = client.post(f"/api/spaces/{sid}/cards/{card['id']}/checklist-toggle",
                      json={'item_id': 'ghost', 'done': True})
    assert res.status_code == 404

    # 广播过 space_card_update
    assert any(e.get('type') == 'space_card_update' for e in client._hub_events)  # type: ignore[attr-defined]

    # 删除卡片；再删 → 404
    assert client.delete(f"/api/spaces/{sid}/cards/{card['id']}").status_code == 200
    assert client.delete(f"/api/spaces/{sid}/cards/{card['id']}").status_code == 404


def test_space_thread_bind_unbind(client, hub):
    sid = client.post('/api/spaces', json={'name': '绑定空间', 'auto_cards': False}).json()['space']['id']
    tid = hub.db.create_thread(title='绑定会话')['id']
    # 绑定
    res = client.post(f'/api/spaces/{sid}/threads/{tid}')
    assert res.status_code == 200 and res.json()['bound'] is True
    # 重复绑定幂等
    assert client.post(f'/api/spaces/{sid}/threads/{tid}').status_code == 200
    # 解绑
    res = client.delete(f'/api/spaces/{sid}/threads/{tid}')
    assert res.status_code == 200 and res.json()['unbound'] is True
    # 未绑定时再解绑 → 404
    assert client.delete(f'/api/spaces/{sid}/threads/{tid}').status_code == 404
    # 会话不存在 → 404
    assert client.post(f'/api/spaces/{sid}/threads/ghost-thread').status_code == 404


# ---------------------------------------------------------------------------
# 组 4：事件触发器
# ---------------------------------------------------------------------------

def test_event_trigger_crud_with_ssrf_guard(client):
    # 列表 + chromium 能力探测
    res = client.get('/api/events/triggers')
    assert res.status_code == 200
    data = res.json()
    assert isinstance(data['chromium_available'], bool) and isinstance(data['chromium_path'], str)

    # webhook 类型正常创建
    res = client.post('/api/events/triggers', json={
        'name': '回调触发器', 'trigger_type': 'webhook',
        'config': {'signature_mode': 'hmac'},
    })
    assert res.status_code == 200
    hook = res.json()['item']

    # web_watch + 公网 IP 字面量（离线安全，不触发 DNS）→ 创建成功
    res = client.post('/api/events/triggers', json={
        'name': '盯守触发器', 'trigger_type': 'web_watch',
        'config': {'url': 'https://93.184.216.34/status'},
    })
    assert res.status_code == 200
    watch = res.json()['item']

    # web_watch + 回环地址 → 400（SSRF）
    res = client.post('/api/events/triggers', json={
        'name': '坏盯守', 'trigger_type': 'web_watch',
        'config': {'url': 'http://127.0.0.1:8080/admin'},
    })
    assert res.status_code == 400
    # web_watch + 云元数据地址 → 400（SSRF）
    res = client.post('/api/events/triggers', json={
        'name': '坏盯守2', 'trigger_type': 'web_watch',
        'config': {'url': 'http://169.254.169.254/latest/meta-data'},
    })
    assert res.status_code == 400
    # 非法类型 → 400；名称缺失 → 400
    assert client.post('/api/events/triggers', json={'name': 'x', 'trigger_type': 'bad'}).status_code == 400
    assert client.post('/api/events/triggers', json={'name': '', 'trigger_type': 'webhook'}).status_code == 400

    # PATCH 改成回环 URL → 400
    res = client.patch(f"/api/events/triggers/{watch['id']}",
                       json={'config': {'url': 'http://127.0.0.1/secret'}})
    assert res.status_code == 400
    # PATCH 合法公网 URL → 200
    res = client.patch(f"/api/events/triggers/{watch['id']}",
                       json={'config': {'url': 'https://93.184.216.34/v2'}})
    assert res.status_code == 200

    # 类型白名单校验（PATCH）
    res = client.patch(f"/api/events/triggers/{hook['id']}", json={'trigger_type': 'nope'})
    assert res.status_code == 400

    # 运行记录列表
    res = client.get('/api/events/runs', params={'trigger_id': hook['id']})
    assert res.status_code == 200 and res.json()['ok'] is True

    # 删除；再删 → 404
    assert client.delete(f"/api/events/triggers/{hook['id']}").status_code == 200
    assert client.delete(f"/api/events/triggers/{hook['id']}").status_code == 404
    assert client.patch('/api/events/triggers/ghost', json={'name': 'x'}).status_code == 404


def test_event_trigger_test_route(client, hub):
    tid = client.post('/api/events/triggers', json={
        'name': '待测触发器', 'trigger_type': 'webhook',
        'config': {'signature_mode': 'hmac'},
    }).json()['item']['id']
    # dry_run 立即测试：webhook 类型走检查分支，不发任何外连
    res = client.post(f'/api/events/triggers/{tid}/test', json={'dry_run': True})
    assert res.status_code == 200
    result = res.json()['result']
    assert result['ok'] is True and result['dry_run'] is True
    assert any(c['item'] == 'trigger_type' for c in result['checks'])
    # 不存在的触发器 → 404
    assert client.post('/api/events/triggers/ghost/test', json={}).status_code == 404


def test_event_routes_503_without_event_mgr(bare_client):
    # event_mgr 未配置：实时测试与 webhook 回调均返回清晰 503
    assert bare_client.post('/api/events/triggers/whatever/test', json={}).status_code == 503
    assert bare_client.post('/api/events/webhook/whatever',
                            content=b'{}', headers={'content-type': 'application/json'}).status_code == 503
    # 数据库 CRUD 路由不受影响
    assert bare_client.get('/api/events/triggers').status_code == 200
    assert bare_client.get('/api/memories').status_code == 200


def test_event_webhook_signature_flow(client, hub):
    tid = client.post('/api/events/triggers', json={
        'name': '验签回调', 'trigger_type': 'webhook',
        'config': {'signature_mode': 'hmac'},
    }).json()['item']['id']
    secret = 'whsec-test-0123456789abcdef'
    hub.vault.set_secret(f'webhook:{tid}', {'kind': 'webhook', 'webhook_secret': secret})
    payload = '{"title": "构建完成"}'.encode('utf-8')

    # 正确 HMAC 签名 → 200
    good_sig = 'sha256=' + hmac.new(secret.encode(), payload, hashlib.sha256).hexdigest()
    res = client.post(f'/api/events/webhook/{tid}', content=payload,
                      headers={'x-hub-signature-256': good_sig,
                               'content-type': 'application/json'})
    assert res.status_code == 200
    data = res.json()
    assert data['ok'] is True and data['run']['trigger_id'] == tid

    # 错误签名 → 403
    bad_sig = 'sha256=' + hmac.new(b'wrong-key', payload, hashlib.sha256).hexdigest()
    res = client.post(f'/api/events/webhook/{tid}', content=payload,
                      headers={'x-hub-signature-256': bad_sig})
    assert res.status_code == 403
    # 缺失签名头 → 403
    res = client.post(f'/api/events/webhook/{tid}', content=payload)
    assert res.status_code == 403
    # 正确 Bearer Token → 200
    res = client.post(f'/api/events/webhook/{tid}', content=payload,
                      headers={'authorization': f'Bearer {secret}'})
    assert res.status_code == 200

    # 强制验签但凭据缺失 → 401
    tid2 = client.post('/api/events/triggers', json={
        'name': '缺凭据回调', 'trigger_type': 'webhook',
        'config': {'signature_mode': 'hmac'},
    }).json()['item']['id']
    res = client.post(f'/api/events/webhook/{tid2}', content=payload)
    assert res.status_code == 401

    # 不存在的触发器 → 404
    res = client.post('/api/events/webhook/ghost', content=payload)
    assert res.status_code == 404


# ---------------------------------------------------------------------------
# 组 5：连接器凭据与受控发信
# ---------------------------------------------------------------------------

def test_connector_secrets_never_echo_plaintext(client):
    secret_value = 'PLAINTEXT-SUPER-SECRET-9876543210'
    res = client.put('/api/connectors/secrets/smtp.main', json={
        'kind': 'smtp', 'password': secret_value,
        'host': 'smtp.example.com', 'port': 465,
        'username': 'bot@example.com', 'from_address': 'bot@example.com',
    })
    assert res.status_code == 200
    item = res.json()['item']
    assert item['key'] == 'smtp.main' and item['configured'] is True
    # 严禁明文回显
    assert secret_value not in res.text

    # 脱敏清单可见但无明文
    res = client.get('/api/connectors/secrets')
    items = res.json()['items']
    assert any(i['key'] == 'smtp.main' for i in items)
    assert secret_value not in res.text

    # 非法 key 格式 → 400
    assert client.put('/api/connectors/secrets/bad key!', json={'password': 'x'}).status_code == 400
    assert client.put('/api/connectors/secrets/' + 'a' * 65, json={'password': 'x'}).status_code == 400

    # 删除；再删 → 404
    assert client.delete('/api/connectors/secrets/smtp.main').status_code == 200
    assert client.delete('/api/connectors/secrets/smtp.main').status_code == 404


def test_send_email_request_goes_through_approval_gate(client, hub):
    # 缺必填项 → 400
    res = client.post('/api/connectors/send-email-request', json={
        'subject': 'hi', 'body': '内容', 'credential_ref': 'smtp.main',
    })
    assert res.status_code == 400
    res = client.post('/api/connectors/send-email-request', json={
        'to': 'a@example.com', 'subject': '', 'body': '内容', 'credential_ref': 'smtp.main',
    })
    assert res.status_code == 400

    # 合法请求 → 生成 send_email 审批单，绝不直发
    res = client.post('/api/connectors/send-email-request', json={
        'to': 'someone@example.com',
        'subject': '每日简报',
        'body': '这是今天的简报内容。',
        'credential_ref': 'smtp.main',
        'thread_id': 't-1', 'space_id': '',
    })
    assert res.status_code == 200
    data = res.json()
    approval = data['approval']
    assert data['ok'] is True and approval['id'] == data['item']['id']
    assert approval['action_type'] == 'send_email'
    assert approval['status'] == 'pending'
    # 审批单确实进了闸门队列
    assert client.get('/api/approvals/pending-count').json()['pending_count'] == 1

    # 凭据缺失时批准也不会真发信：无执行器注册，状态仅落 approved
    res = client.post(f"/api/approvals/{approval['id']}/approve", json={'execute': True})
    assert res.status_code == 200
    assert res.json()['approval']['status'] == 'approved'
    assert res.json()['executed'] is False


def test_register_defaults_build_missing_managers(hub):
    """未显式传管理器时工厂自动构建默认实例，核心 CRUD 路由照常可用。"""
    app = FastAPI()
    register_agent_os_routes(app, hub.db)
    with TestClient(app) as c:
        res = c.post('/api/memories', json={'content': '默认实例也能写入记忆'})
        assert res.status_code == 200
        assert c.get('/api/memories').status_code == 200
        assert c.get('/api/approvals').status_code == 200
        assert c.get('/api/spaces').status_code == 200
        # 未传 vault 时默认实例同样零明文回显
        res = c.put('/api/connectors/secrets/k1', json={'token': 'zzz-secret-value'})
        assert res.status_code == 200 and 'zzz-secret-value' not in res.text
