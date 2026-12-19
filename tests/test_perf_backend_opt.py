"""TailAI 后端性能优化与可靠性回归测试。"""
from __future__ import annotations

import asyncio
import json
import os
import signal
import sqlite3
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from modules import agy_quota_probe
from modules import workbench_ops
from modules.cli_runners import ThreadRunManager, WireEvent, _tools_signature, enqueue_ws_event
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.http_routes import build_api_app
from modules.pc_bridge import PCBridgeManager


@pytest.fixture
def hub(tmp_path, monkeypatch):
    db = HubDatabase(tmp_path / 'perf-backend.db')
    router = LocalExitProxyRouter()
    runner = ThreadRunManager(db, router)
    pc = PCBridgeManager(db, runner)

    async def empty(**kwargs):
        return []

    monkeypatch.setattr(runner, 'inspect_engines_status', empty)
    monkeypatch.setattr(router, 'list_exits_with_status', empty)
    with TestClient(
        build_api_app(db, router, runner, pc_bridge=pc),
        client=('127.0.0.1', 50000),
        headers={'X-Real-IP': '100.127.255.255', 'X-TailAI-Admin-Node': '1'},
    ) as client:
        yield client, db, runner, pc
    db.close()


def _trace_sql(db: HubDatabase) -> list[str]:
    sqls: list[str] = []
    conn = db._connect()
    conn.set_trace_callback(sqls.append)
    return sqls


def test_update_message_progress_single_update_and_thread_isolation(tmp_path):
    """流式落盘仅执行 1 条 UPDATE（无 SELECT、不改 threads.updated_at），且不误伤其他会话和用量缓存。"""
    db = HubDatabase(tmp_path / 'progress.db')
    try:
        t_a = db.create_thread('线程 A')
        t_b = db.create_thread('线程 B')
        msg_a = db.add_message(t_a['id'], 'assistant', '', status='streaming')
        updated_before = db.get_thread(t_a['id'])['updated_at']

        rev_a0 = db.thread_revision(t_a['id'])
        rev_b0 = db.thread_revision(t_b['id'])
        list_rev0 = db.list_revision()
        usage_rev0 = db.usage_revision()

        sqls = _trace_sql(db)
        db.update_message_progress(
            msg_a['id'],
            thread_id=t_a['id'],
            content='第一段流式正文',
            thinking='思考中',
            tool_events=[{'id': 't1', 'title': 'Tool: bash', 'status': 'running'}],
            exit_ip='1.2.3.4',
        )
        db._connect().set_trace_callback(None)

        norm = [s.strip().upper() for s in sqls if not s.strip().upper().startswith(('BEGIN', 'COMMIT', 'SAVEPOINT', 'RELEASE'))]
        assert len(norm) == 1, f'预期仅 1 条 UPDATE，实际: {norm}'
        assert norm[0].startswith('UPDATE MESSAGES SET ')
        assert not any('SELECT ' in s for s in norm)
        assert not any('UPDATE THREADS ' in s for s in norm)

        # threads.updated_at 保持不变，且仅线程 A 版本递增
        assert db.get_thread(t_a['id'])['updated_at'] == updated_before
        assert db.thread_revision(t_a['id']) != rev_a0
        assert db.thread_revision(t_b['id']) == rev_b0
        assert db.list_revision() == list_rev0
        assert db.usage_revision() == usage_rev0

        # 外部独立连接直接写 SQLite 时，侧栏/线程版本立即失效，但无关表写入不击穿用量缓存
        ext = sqlite3.connect(str(db.db_path))
        try:
            ext.execute("UPDATE threads SET title='外部修改' WHERE id=?", (t_b['id'],))
            ext.commit()
        finally:
            ext.close()
        assert db.thread_revision(t_b['id']) != rev_b0
        assert db.list_revision() != list_rev0
        assert db.usage_revision() == usage_rev0

        # 跨进程真实计费写入必须立即改变用量版本
        ext = sqlite3.connect(str(db.db_path))
        try:
            ext.execute(
                "UPDATE messages SET status='done', input_tokens=100, output_tokens=20 WHERE id=?",
                (msg_a['id'],),
            )
            ext.commit()
        finally:
            ext.close()
        assert db.usage_revision() != usage_rev0
    finally:
        db.close()


def test_known_version_zero_scan_http_ws_and_cross_thread_isolation(hub):
    """known_version 命中时 HTTP 与 WS 均跳过 messages / messages_json 扫描，且邻线程流式刷新不致失效。"""
    client, db, _runner, pc = hub
    tid_a = db.create_thread('空闲会话 A')['id']
    tid_b = db.create_thread('流式会话 B')['id']
    db.add_message(tid_a, 'user', '问题 A')
    msg_a = db.add_message(tid_a, 'assistant', '完整回复 A', status='done')
    db.update_message(msg_a['id'], thinking='详细思考内容', tool_events=[{'title': 'shell', 'duration_ms': 12}])
    msg_b = db.add_message(tid_b, 'assistant', '', status='streaming')

    first = client.get(f'/api/threads/{tid_a}?page=1&slim=1').json()
    ver_a = first['version']
    assert ver_a and first['messages'][-1]['thinking'] == ''

    # 线程 B 高频流式落盘不应使线程 A 的 known_version 失效
    db.update_message_progress(msg_b['id'], thread_id=tid_b, content='流式输出中...')

    sqls = _trace_sql(db)
    hit_http = client.get(f'/api/threads/{tid_a}?page=1&slim=1&known_version={ver_a}').json()
    assert hit_http == {'unchanged': True, 'version': ver_a}
    with client.websocket_connect(f'/ws/threads/{tid_a}?page=1&slim=1&known_version={ver_a}') as ws:
        snap = ws.receive_json()
        assert snap == {'type': 'snapshot', 'unchanged': True, 'version': ver_a}
    db._connect().set_trace_callback(None)
    assert not any('FROM MESSAGES' in s.upper() for s in sqls), f'命中 known_version 不应扫描 messages: {sqls}'

    # PC 会话同样 0 扫描 messages_json
    pc.upsert_synced_sessions(
        'win1', 'Win1', '',
        [{'engine': 'codex', 'native_session_id': 'sess1', 'messages': [
            {'role': 'user', 'content': '你好'},
            {'role': 'assistant', 'content': '收到', 'thinking': 'PC 思考'},
        ]}],
    )
    sid = pc.list_sessions()[0]['id']
    pc_first = client.get(f'/api/pc/sessions/{sid}?page=1&slim=1').json()
    pc_ver = pc_first['version']
    assert pc_ver

    pc_sqls = _trace_sql(db)
    pc_hit = client.get(f'/api/pc/sessions/{sid}?page=1&slim=1&known_version={pc_ver}').json()
    assert pc_hit == {'unchanged': True, 'version': pc_ver}
    with client.websocket_connect(f'/ws/pc-sessions/{sid}?page=1&slim=1&known_version={pc_ver}') as ws:
        pc_snap = ws.receive_json()
        assert pc_snap == {'type': 'snapshot', 'unchanged': True, 'version': pc_ver}
    db._connect().set_trace_callback(None)
    assert not any('MESSAGES_JSON' in s.upper() for s in pc_sqls), f'命中 known_version 不应读取 messages_json: {pc_sqls}'

    # 同步更新后 PC known_version 立即失效
    pc.upsert_synced_sessions(
        'win1', 'Win1', '',
        [{'engine': 'codex', 'native_session_id': 'sess1', 'messages': [
            {'role': 'user', 'content': '你好'},
            {'role': 'assistant', 'content': '更新后的回复'},
        ]}],
    )
    pc_refreshed = client.get(f'/api/pc/sessions/{sid}?page=1&slim=1&known_version={pc_ver}').json()
    assert not pc_refreshed.get('unchanged')
    assert pc_refreshed['version'] != pc_ver
    assert pc_refreshed['messages'][-1]['content'] == '更新后的回复'


def test_slim_sql_projection_and_malformed_json_guard(hub):
    """slim=1 通过 SQL 投影裁剪历史思考与工具输出，保留计划卡片、streaming 原文，且容忍异常 JSON。"""
    client, db, _runner, _pc = hub
    tid = db.create_thread('投影测试')['id']
    done_msg = db.add_message(tid, 'assistant', '完成正文', status='done')
    plan = {'title': 'Tool: update_steps', 'detail': {'steps': [{'title': '步骤1', 'status': 'done'}]}}
    db.update_message(
        done_msg['id'],
        thinking='超长思考文本' * 50,
        tool_events=[plan, {'title': 'Tool: bash', 'duration_ms': 350, 'output': '大日志' * 200}],
    )
    bad_msg = db.add_message(tid, 'assistant', '坏 JSON 历史消息', status='done')
    with db._lock, db._connect() as conn:
        conn.execute(
            "UPDATE messages SET tool_events_json=?, stored_plans=NULL, thinking=? WHERE id=?",
            ('{not-valid-json', '', bad_msg['id']),
        )
    stream_msg = db.add_message(tid, 'assistant', '流式正文', status='streaming')
    db.update_message_progress(
        stream_msg['id'],
        thread_id=tid,
        thinking='实时思考',
        tool_events=[{'title': 'Tool: read_file', 'status': 'running'}],
    )

    detail = client.get(f'/api/threads/{tid}?page=1&slim=1').json()
    by_id = {m['id']: m for m in detail['messages']}

    # 已完成消息：保留计划卡片与统计，不传原始大思考/大工具输出
    d_done = by_id[done_msg['id']]
    assert d_done['thinking'] == ''
    assert d_done['thinking_chars'] == len('超长思考文本' * 50)
    assert d_done['tool_count'] == 1
    assert len(d_done['tool_events']) == 1 and d_done['tool_events'][0]['title'] == 'Tool: update_steps'
    assert d_done['trace_deferred'] is True

    # /trace 接口仍完整返回原始思考与全部工具
    trace = client.get(f"/api/threads/{tid}/messages/{done_msg['id']}/trace").json()
    assert trace['thinking'] == '超长思考文本' * 50
    assert len(trace['tool_events']) == 2

    # 损坏的 tool_events_json 不报错，安全降级为 0
    d_bad = by_id[bad_msg['id']]
    assert d_bad['tool_events'] == []
    assert d_bad['tool_count'] == 0
    assert d_bad['thinking_chars'] == 0

    # streaming 消息保留完整 thinking 与 tool_events
    d_stream = by_id[stream_msg['id']]
    assert d_stream['thinking'] == '实时思考'
    assert len(d_stream['tool_events']) == 1


def test_ws_wire_event_single_serialization_and_terminal_delivery(tmp_path):
    """WireEvent 预序列化一次共享给所有订阅者；满队列时淘汰旧 turn_update 并保证 turn_done/error 必达。"""
    db = HubDatabase(tmp_path / 'ws.db')
    try:
        runner = ThreadRunManager(db, LocalExitProxyRouter())
        q1 = runner.subscribe('t1')
        q2 = runner.subscribe('t1')
        runner._broadcast('t1', {'type': 'turn_update', 'content': '你好'})
        ev1 = q1.get_nowait()
        ev2 = q2.get_nowait()
        assert isinstance(ev1, WireEvent) and ev1 is ev2
        assert json.loads(ev1.text) == {'type': 'turn_update', 'content': '你好'}

        # 小容量慢消费者队列：保留关键事件，淘汰最旧 turn_update，保证 turn_done 必达
        slow_q: asyncio.Queue = asyncio.Queue(maxsize=4)
        enqueue_ws_event(slow_q, WireEvent({'type': 'turn_started', 'seq': 0}))
        enqueue_ws_event(slow_q, WireEvent({'type': 'turn_update', 'seq': 1}))
        enqueue_ws_event(slow_q, WireEvent({'type': 'turn_update', 'seq': 2}))
        enqueue_ws_event(slow_q, WireEvent({'type': 'turn_update', 'seq': 3}))
        # 队列已满，再发新的 turn_update 应挤掉 seq=1，保留 turn_started
        enqueue_ws_event(slow_q, WireEvent({'type': 'turn_update', 'seq': 4}))
        # 再发终态 turn_done 必须入队，不能被丢弃
        enqueue_ws_event(slow_q, WireEvent({'type': 'turn_done', 'seq': 5}))

        drained = []
        while not slow_q.empty():
            drained.append(slow_q.get_nowait())
        types_seqs = [(e['type'], e['seq']) for e in drained]
        assert ('turn_started', 0) in types_seqs
        assert types_seqs[-1] == ('turn_done', 5)
        assert ('turn_update', 1) not in types_seqs

        # 轻量工具签名能准确识别原地修改，无需 deepcopy
        tools = [{'id': '1', 'title': 'bash', 'status': 'running', 'detail': 'ls', 'output': ''}]
        sig1 = _tools_signature(tools)
        tools[0]['status'] = 'done'
        tools[0]['output'] = 'ok'
        sig2 = _tools_signature(tools)
        assert sig1 != sig2
    finally:
        db.close()


def test_agy_quota_probe_dedup_and_reap(tmp_path, monkeypatch):
    """同参数 AGY 配额探测并发去重；超时/取消时 _reap 能安全清理独立进程组并处理 PermissionError。"""
    calls = 0

    async def fake_probe(exit_router, home, model):
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.05)
        return {'ok': True, 'windows': [], 'credits': None, 'summary': f'call-{calls}'}

    monkeypatch.setattr(agy_quota_probe, '_probe', fake_probe)
    router = LocalExitProxyRouter()

    async def run_all():
        r1, r2, r3 = await asyncio.gather(
            agy_quota_probe.probe_agy_quota_interactive(router, tmp_path, 'gemini-2.5-pro'),
            agy_quota_probe.probe_agy_quota_interactive(router, tmp_path, 'gemini-2.5-pro'),
            agy_quota_probe.probe_agy_quota_interactive(router, tmp_path, 'gemini-2.5-pro'),
        )
        assert calls == 1
        assert r1 == r2 == r3

        # 真实子进程组超时收割验证（确保独立进程组被彻底终止且无僵尸）
        proc = await asyncio.create_subprocess_exec(
            sys.executable, '-c', 'import time; time.sleep(30)',
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            start_new_session=True,
        )
        assert proc.returncode is None
        await agy_quota_probe._reap(proc)
        assert proc.returncode is not None
        # 已退出进程重复 _reap 应立刻返回
        await agy_quota_probe._reap(proc)

        # 模拟 killpg PermissionError 降级到 proc.terminate()
        proc2 = await asyncio.create_subprocess_exec(
            sys.executable, '-c', 'import time; time.sleep(30)',
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            start_new_session=True,
        )
        orig_killpg = os.killpg
        monkeypatch.setattr(os, 'killpg', lambda pid, sig: (_ for _ in ()).throw(PermissionError('denied')))
        try:
            await agy_quota_probe._reap(proc2)
        finally:
            monkeypatch.setattr(os, 'killpg', orig_killpg)
        assert proc2.returncode is not None

    asyncio.run(run_all())


def test_threads_snapshot_cache_reuse_and_invalidation(hub, monkeypatch):
    """/api/bootstrap 后紧接 /ws/events 复用线程列表快照缓存，变更后自动失效。"""
    client, db, _runner, _pc = hub
    t1 = db.create_thread('初始对话')
    orig_list = db.list_threads
    list_calls = 0

    def counting_list(limit: int = 100):
        nonlocal list_calls
        list_calls += 1
        return orig_list(limit=limit)

    monkeypatch.setattr(db, 'list_threads', counting_list)

    boot = client.get('/api/bootstrap').json()
    assert list_calls == 1
    ver = boot['threads_version']

    with client.websocket_connect(f'/ws/events?known_version={ver}') as ws:
        snap = ws.receive_json()
        assert snap == {'type': 'events_snapshot', 'unchanged': True, 'version': ver}
    assert list_calls == 1, '复用快照缓存不应再次查询 list_threads'

    # 修改标题后缓存失效
    db.update_thread(t1['id'], title='改名后的对话')
    with client.websocket_connect(f'/ws/events?known_version={ver}') as ws:
        snap2 = ws.receive_json()
        assert not snap2.get('unchanged')
        assert snap2['version'] != ver
        assert snap2['threads'][0]['title'] == '改名后的对话'
    assert list_calls == 2


def test_pc_mode_b_coalesced_flush_and_disconnect_safety(tmp_path, monkeypatch):
    """Mode B 流式高频更新合并落盘，实时读取可见内存缓冲，完成或 WS 断连时强制落盘不丢进度。"""
    db = HubDatabase(tmp_path / 'pc-flush.db')
    runner = ThreadRunManager(db, LocalExitProxyRouter())
    pc = PCBridgeManager(db, runner)

    try:
        pc.upsert_synced_sessions(
            'pc1', 'PC-1', '',
            [{'engine': 'codex', 'native_session_id': 'n1', 'messages': [{'role': 'user', 'content': 'hi'}]}],
            mode='B', mode_b_expires_at=time.time() + 3600,
        )
        sid = pc.list_sessions()[0]['id']

        save_calls = 0
        orig_save = pc._save_session_messages

        def counting_save(session_id, msgs, ts):
            nonlocal save_calls
            save_calls += 1
            return orig_save(session_id, msgs, ts)

        monkeypatch.setattr(pc, '_save_session_messages', counting_save)

        class FakeAgentWS:
            def __init__(self, incoming):
                self._incoming = list(incoming)
                self.sent = []
                self.accepted = False

            async def accept(self):
                self.accepted = True

            async def send_json(self, data):
                self.sent.append(data)

            async def receive_text(self):
                if self._incoming:
                    item = self._incoming.pop(0)
                    if callable(item):
                        item()
                        return await self.receive_text()
                    return json.dumps(item, ensure_ascii=False)
                raise RuntimeError('disconnect')

        async def run_scenario():
            # 场景 1：12 次流式更新合并落盘 + pc_turn_done 强制落盘
            base_msgs = pc.get_session_detail(sid)['messages']
            asst = {'id': 2, 'role': 'assistant', 'engine': 'codex', 'content': '', 'thinking': '', 'tool_events': [], 'status': 'streaming'}
            base_msgs.append(asst)
            orig_save(sid, base_msgs, time.time())
            pc._active_runs[sid] = {'run_id': 'r1', 'host_id': 'pc1', 'assistant_msg_id': 2, 'started_at': time.time()}
            pc._active_buffers[sid] = {'messages': base_msgs, 'last_flush': time.monotonic(), 'dirty': False}
            q_sub = pc.subscribe_session(sid)

            live_seen = {}

            def check_mid_stream():
                # 尚未达到 0.85s 刷盘间隔，DB 不应被高频写入，但详情/分页接口可立即读到内存最新正文
                live_seen['saves_mid'] = save_calls
                live_seen['detail_content'] = pc.get_session_detail(sid)['messages'][-1]['content']
                live_seen['page_content'] = pc.session_page(sid)['messages'][-1]['content']

            frames = [{'type': 'hello', 'host_id': 'pc1', 'mode': 'B', 'mode_b_expires_at': time.time() + 3600}]
            for i in range(1, 13):
                frames.append({'type': 'pc_turn_update', 'session_id': sid, 'run_id': 'r1', 'content': f'块-{i}'})
            frames.append(check_mid_stream)
            frames.append({'type': 'pc_turn_done', 'session_id': sid, 'run_id': 'r1', 'content': '最终完整正文'})

            ws1 = FakeAgentWS(frames)
            await pc.handle_agent_ws(ws1, '100.64.0.10')  # privacy-audit: ignore

            assert live_seen['saves_mid'] == 0, '0.85s 内的 12 条流式更新应被合并，不逐帧落盘'
            assert live_seen['detail_content'] == '块-12'
            assert live_seen['page_content'] == '块-12'
            assert save_calls == 1, '仅在 pc_turn_done 时强制落盘 1 次'
            assert sid not in pc._active_buffers
            # 订阅队列收到 WireEvent 且终态 turn_done 必达
            evs = []
            while not q_sub.empty():
                evs.append(q_sub.get_nowait())
            assert isinstance(evs[-1], WireEvent) and evs[-1]['type'] == 'turn_done'
            assert pc.get_session_detail(sid)['messages'][-1]['content'] == '最终完整正文'
            assert pc.get_session_detail(sid)['messages'][-1]['status'] == 'done'

            # 场景 2：流式缓冲未落盘时 Agent WS 异常断开，必须强制将已缓冲内容落盘并标 error
            save_calls_before = save_calls
            msgs2 = pc.get_session_detail(sid)['messages']
            msgs2.append({'id': 3, 'role': 'assistant', 'engine': 'codex', 'content': '', 'thinking': '', 'tool_events': [], 'status': 'streaming'})
            orig_save(sid, msgs2, time.time())
            pc._active_runs[sid] = {'run_id': 'r2', 'host_id': 'pc1', 'assistant_msg_id': 3, 'started_at': time.time()}
            pc._active_buffers[sid] = {'messages': msgs2, 'last_flush': time.monotonic(), 'dirty': False}

            ws2 = FakeAgentWS([
                {'type': 'hello', 'host_id': 'pc1', 'mode': 'B', 'mode_b_expires_at': time.time() + 3600},
                {'type': 'pc_turn_update', 'session_id': sid, 'run_id': 'r2', 'content': '断连前最后输出'},
            ])
            await pc.handle_agent_ws(ws2, '100.64.0.10')  # privacy-audit: ignore
            assert save_calls == save_calls_before + 1
            assert sid not in pc._active_buffers
            final_msg = pc.get_session_detail(sid)['messages'][-1]
            assert final_msg['content'] == '断连前最后输出'
            assert final_msg['status'] == 'error'
            assert '断开' in final_msg['error_text']

        asyncio.run(run_scenario())
    finally:
        db.close()


def test_workspace_file_search_cache_single_flight_and_security(tmp_path, monkeypatch):
    """工作区文件索引命中 TTL 缓存、并发冷启动单飞去重，并拦截越界符号链接。"""
    ws = tmp_path / 'proj'
    (ws / 'src').mkdir(parents=True)
    (ws / 'src' / 'alpha.py').write_text('print(1)\n', encoding='utf-8')
    (ws / 'README.txt').write_text('hello\n', encoding='utf-8')
    secret_link = ws / 'leak_passwd'
    secret_link.symlink_to('/etc/passwd')

    allowed = [{'name': 'proj', 'path': str(ws)}]
    workbench_ops.clear_workspace_file_cache()

    scan_calls = 0
    scan_lock = threading.Lock()
    orig_scan = workbench_ops._scan_workspace_files_sync

    def slow_scan(path: Path):
        nonlocal scan_calls
        time.sleep(0.05)
        with scan_lock:
            scan_calls += 1
        return orig_scan(path)

    monkeypatch.setattr(workbench_ops, '_scan_workspace_files_sync', slow_scan)

    async def run_all():
        # 并发 5 个冷启动查询：单飞锁合并为 1 次实际扫描
        results = await asyncio.gather(*(
            workbench_ops.search_workspace_files(str(ws), allowed, query=q)
            for q in ('alpha', 'readme', 'src', '', 'a')
        ))
        assert scan_calls == 1
        all_paths = [item['path'] for item in results[3]]
        assert 'src/alpha.py' in all_paths
        assert 'README.txt' in all_paths
        assert 'leak_passwd' not in all_paths

        # 缓存有效期内再次查询不触发扫描
        again = await workbench_ops.search_workspace_files(str(ws), allowed, query='alpha')
        assert scan_calls == 1
        assert again[0]['path'] == 'src/alpha.py'

        # 清理缓存后新增文件可见
        (ws / 'src' / 'beta.py').write_text('print(2)\n', encoding='utf-8')
        workbench_ops.clear_workspace_file_cache(ws)
        refreshed = await workbench_ops.search_workspace_files(str(ws), allowed, query='beta')
        assert scan_calls == 2
        assert refreshed[0]['path'] == 'src/beta.py'

    try:
        asyncio.run(run_all())
    finally:
        workbench_ops.clear_workspace_file_cache()


def test_usage_analytics_cache_hit_isolation_and_invalidation(tmp_path, monkeypatch):
    """用量分析 20s 缓存命中、不受其他流式中间刷新干扰，并在终态消息写入后立即失效。"""
    db = HubDatabase(tmp_path / 'usage.db')
    try:
        tid = db.create_thread('用量会话')['id']
        msg = db.add_message(tid, 'assistant', '', engine='codex', model='gpt-5', status='streaming')

        read_calls = 0
        orig_read = db._read_usage

        def counting_read(days, rev):
            nonlocal read_calls
            read_calls += 1
            return orig_read(days, rev)

        monkeypatch.setattr(db, '_read_usage', counting_read)

        u1 = db.query_usage_analytics(7)
        u2 = db.query_usage_analytics(7)
        assert read_calls == 1 and u1 == u2

        # 中间流式进度写入不导致用量分析缓存失效
        db.update_message_progress(msg['id'], thread_id=tid, content='中间正文')
        u3 = db.query_usage_analytics(7)
        assert read_calls == 1 and u3 == u1

        # 终态写入包含 token 计费后立即失效并重新统计
        db.update_message(msg['id'], status='done', content='终态正文', input_tokens=1200, output_tokens=300, cost_usd=0.05)
        u4 = db.query_usage_analytics(7)
        assert read_calls == 2
        assert u4['totals']['total_tokens'] == 1500
        assert u4['totals']['cost_usd'] == pytest.approx(0.0045)
    finally:
        db.close()


def test_run_summary_sql_short_circuit_and_boundaries(tmp_path):
    """验证 _run_summary_sql 的 $[#-1] 提取、done 短路及空/损坏 JSON 边界均与详情一致。"""
    db = HubDatabase(tmp_path / 'run-summary-opt.db')
    try:
        tid = db.create_thread('子代理摘要优化')['id']
        mid = db.add_message(tid, 'assistant', '', status='done')['id']
        big_out = '输出' * 5000
        tools = [
            {'title': 'read_file', 'detail': {'path': 'modules/old.py'}, 'status': 'done', 'output': big_out},
            {'title': 'edit_file', 'detail': {'path': 'modules/db.py'}, 'status': 'done', 'output': big_out},
        ]

        # 1. done 且存在有效 changed_files：短路跳过大 tool_events_json 与 thinking
        r_done_files = db.create_subagent_run('sa_done_files', thread_id=tid, message_id=mid, task='修改文件')
        db.update_subagent_run(
            r_done_files['id'], status='done', thinking='长思考' * 300, content='正文结果',
            tool_events=tools, tool_count=2, changed_files=['modules/db.py'],
        )
        # 2. done 但 changed_files 仅含空串/斜杠且无 content：不得误短路，仍应提取末条工具
        r_done_blank_cf = db.create_subagent_run('sa_done_blank_cf', thread_id=tid, message_id=mid, task='空路径兜底')
        db.update_subagent_run(
            r_done_blank_cf['id'], status='done', thinking='不会使用', content='',
            tool_events=tools, tool_count=2, changed_files=['', '/'],
        )
        # 3. done 无 changed_files，靠 content 摘要
        r_done_content = db.create_subagent_run('sa_done_content', thread_id=tid, message_id=mid, task='正文摘要')
        db.update_subagent_run(
            r_done_content['id'], status='done', thinking='完成态忽略思考', content='已完成核验。后续细节',
            tool_events=[], tool_count=0, changed_files=[],
        )
        # 4. done 无 changed_files 且无 content，靠 $[#-1] 末条工具
        r_done_tool = db.create_subagent_run('sa_done_tool', thread_id=tid, message_id=mid, task='末条工具')
        db.update_subagent_run(
            r_done_tool['id'], status='done', thinking='完成态忽略思考', content='',
            tool_events=tools, tool_count=2, changed_files=[],
        )
        # 5. running 靠 thinking 标题（空 tool_events 短路）
        r_run_think = db.create_subagent_run('sa_run_think', thread_id=tid, message_id=mid, task='思考中')
        db.update_subagent_run(
            r_run_think['id'], status='running', thinking='前缀\n**定位查询瓶颈**',
            content='', tool_events=[], tool_count=0,
        )
        # 6. running 靠末条工具
        r_run_tool = db.create_subagent_run('sa_run_tool', thread_id=tid, message_id=mid, task='执行工具')
        db.update_subagent_run(
            r_run_tool['id'], status='running', thinking='思考中', content='',
            tool_events=[
                {'title': 'read_file', 'detail': {'path': 'a.py'}, 'status': 'done', 'output': 'ok'},
                {'title': 'edit_file', 'detail': {'path': 'modules/db.py'}, 'status': 'running', 'output': big_out},
            ],
            tool_count=2,
        )
        # 7. error 靠 thinking 与 error 靠末条工具
        r_err_think = db.create_subagent_run('sa_err_think', thread_id=tid, message_id=mid, task='思考报错')
        db.update_subagent_run(r_err_think['id'], status='error', thinking='出错前思考', tool_events=[], tool_count=0)
        r_err_tool = db.create_subagent_run('sa_err_tool', thread_id=tid, message_id=mid, task='工具报错')
        db.update_subagent_run(
            r_err_tool['id'], status='error', thinking='思考',
            tool_events=[{'title': 'read_file', 'detail': {'path': 'a.py'}, 'status': 'error', 'output': 'boom'}],
            tool_count=1,
        )
        # 8. 空串与损坏 tool_events_json 容错
        r_bad_json = db.create_subagent_run('sa_bad_json', thread_id=tid, message_id=mid, task='损坏工具JSON')
        r_empty_json = db.create_subagent_run('sa_empty_json', thread_id=tid, message_id=mid, task='空工具串')
        with db._lock, db._connect() as conn:
            conn.execute("UPDATE subagent_runs SET status='running', thinking='**恢复中**', tool_events_json='{bad' WHERE id=?",
                         (r_bad_json['id'],))
            conn.execute("UPDATE subagent_runs SET status='done', content='', tool_events_json='' WHERE id=?",
                         (r_empty_json['id'],))

        # 直接核验 SQL 投影层的短路返回值
        with db._lock, db._connect() as conn:
            raw_rows = {
                row['id']: dict(row)
                for row in conn.execute(db._run_summary_sql + ' WHERE r.thread_id=?', (tid,))
            }
        assert raw_rows['sa_done_files']['_act_last_tool_json'] == ''
        assert raw_rows['sa_done_files']['_act_thinking_len'] == 0
        assert raw_rows['sa_done_files']['_act_thinking_tail'] == ''
        assert raw_rows['sa_done_content']['_act_thinking_len'] == 0
        assert raw_rows['sa_done_content']['_act_thinking_tail'] == ''
        assert 'output' not in raw_rows['sa_done_blank_cf']['_act_last_tool_json']
        assert 'edit_file' in raw_rows['sa_done_blank_cf']['_act_last_tool_json']
        assert 'output' not in raw_rows['sa_done_tool']['_act_last_tool_json']
        assert 'edit_file' in raw_rows['sa_done_tool']['_act_last_tool_json']
        assert raw_rows['sa_run_think']['_act_last_tool_json'] == ''
        assert raw_rows['sa_run_think']['_act_thinking_len'] > 0
        assert raw_rows['sa_bad_json']['_act_last_tool_json'] == ''
        assert raw_rows['sa_empty_json']['_act_last_tool_json'] == ''

        # 核验对外摘要接口及详情口径 100% 一致
        runs = db.list_subagent_runs_for_message(tid, mid)
        by_id = {run['id']: run for run in runs}
        assert (by_id['sa_done_files']['activity_kind'], by_id['sa_done_files']['activity_text']) == ('done', '已变更 1 个文件：db.py')
        assert (by_id['sa_done_blank_cf']['activity_kind'], by_id['sa_done_blank_cf']['activity_text']) == ('done', '最后操作：编辑 modules/db.py')
        assert (by_id['sa_done_content']['activity_kind'], by_id['sa_done_content']['activity_text']) == ('done', '结果：已完成核验')
        assert (by_id['sa_done_tool']['activity_kind'], by_id['sa_done_tool']['activity_text']) == ('done', '最后操作：编辑 modules/db.py')
        assert (by_id['sa_run_think']['activity_kind'], by_id['sa_run_think']['activity_text']) == ('thinking', '正在思考：定位查询瓶颈')
        assert (by_id['sa_run_tool']['activity_kind'], by_id['sa_run_tool']['activity_text']) == ('tool', '正在编辑 modules/db.py')
        assert (by_id['sa_err_think']['activity_kind'], by_id['sa_err_think']['activity_text']) == ('stopped', '最后阶段：思考分析中')
        assert (by_id['sa_err_tool']['activity_kind'], by_id['sa_err_tool']['activity_text']) == ('stopped', '最后一步失败：读取 a.py')
        assert (by_id['sa_bad_json']['activity_kind'], by_id['sa_bad_json']['activity_text']) == ('thinking', '正在思考：恢复中')
        assert (by_id['sa_empty_json']['activity_kind'], by_id['sa_empty_json']['activity_text']) == ('', '')

        assert db.list_messages(tid, slim=True)[0]['subagent_runs'] == runs
        for rid in ('sa_done_files', 'sa_done_blank_cf', 'sa_done_content', 'sa_done_tool',
                    'sa_run_think', 'sa_run_tool', 'sa_err_think', 'sa_err_tool'):
            detail = db.get_subagent_run(rid)
            assert (detail['activity_kind'], detail['activity_text']) == (
                by_id[rid]['activity_kind'], by_id[rid]['activity_text'],
            )
    finally:
        db.close()


def test_slim_columns_short_circuit_and_malformed_json_boundaries(tmp_path):
    """验证 SLIM_COLUMNS 对空/[] tool_events_json 短路跳过 plan_summary，且非空与损坏 JSON 行为不变。"""
    from modules.db import SLIM_COLUMNS, plan_summary

    db = HubDatabase(tmp_path / 'slim-opt.db')
    try:
        tid = db.create_thread('精简列短路')['id']
        m_empty_arr = db.add_message(tid, 'assistant', '无工具默认', status='done')
        m_empty_str = db.add_message(tid, 'assistant', '空串工具', status='done')
        m_valid = db.add_message(tid, 'assistant', '有效工具', status='done')
        m_bad = db.add_message(tid, 'assistant', '损坏工具', status='done')
        m_obj = db.add_message(tid, 'assistant', '非数组工具', status='done')
        plan_item = {'title': 'Tool: update_steps', 'detail': {'steps': [{'title': '步骤A', 'status': 'done'}]}}
        valid_tools = json.dumps([plan_item, {'title': 'Tool: bash', 'duration_ms': 125}], ensure_ascii=False)
        with db._lock, db._connect() as conn:
            conn.execute("UPDATE messages SET tool_events_json='[]', stored_plans=NULL WHERE id=?", (m_empty_arr['id'],))
            conn.execute("UPDATE messages SET tool_events_json='', stored_plans=NULL WHERE id=?", (m_empty_str['id'],))
            conn.execute("UPDATE messages SET tool_events_json=?, stored_plans=NULL WHERE id=?", (valid_tools, m_valid['id']))
            conn.execute("UPDATE messages SET tool_events_json='{broken', stored_plans=NULL WHERE id=?", (m_bad['id'],))
            conn.execute("UPDATE messages SET tool_events_json='{\"k\":1}', stored_plans=NULL WHERE id=?", (m_obj['id'],))

            # 统计 plan_summary 回调次数，确认空串与 '[]' 已被 SQL 短路跳过
            called_raws: list[str] = []

            def spy_plan_summary(raw):
                called_raws.append(raw)
                return plan_summary(raw)

            conn.create_function('plan_summary', 1, spy_plan_summary)
            try:
                rows = {
                    row['id']: dict(row)
                    for row in conn.execute(f"SELECT {SLIM_COLUMNS} FROM messages WHERE thread_id=? ORDER BY id", (tid,))
                }
            finally:
                conn.create_function('plan_summary', 1, plan_summary)

        assert '' not in called_raws and '[]' not in called_raws
        assert len(called_raws) == 3

        for mid in (m_empty_arr['id'], m_empty_str['id'], m_bad['id'], m_obj['id']):
            assert (rows[mid]['_tools'], rows[mid]['_tool_ms'], rows[mid]['_plans']) == (0, 0, '[]')
        assert rows[m_valid['id']]['_tools'] == 2
        assert rows[m_valid['id']]['_tool_ms'] == 125
        assert json.loads(rows[m_valid['id']]['_plans']) == [plan_item]
    finally:
        db.close()
