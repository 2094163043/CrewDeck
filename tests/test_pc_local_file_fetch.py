"""本机导入会话按需读取单文件、缓存回收与标题保护综合测试。"""
from __future__ import annotations

import asyncio
import base64
import json
import re
import sqlite3
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules import attachments, auth_core, config as hub_config, context_bridge, pc_file_routes, thread_titles
from modules.attachments import (
    MAX_PC_FETCH_FILE_BYTES,
    META_FILENAME,
    PCFetchWriter,
    all_configured_workspace_paths,
    cleanup_uploads,
)
from modules.cli_runners import ThreadRunManager
from modules.config import DEFAULT_WORKSPACES
from modules.context_bridge import prepare_turn_context, render_pulled_files_notice
from modules.db import HubDatabase
from modules.exit_proxy import LocalExitProxyRouter
from modules.pc_bridge import PCBridgeManager, extract_referenced_files
from modules.pc_file_routes import register_pc_file_routes


class _AgentSocket:
    """可编排的模拟 PC Agent WebSocket，支持自动回复与手动注入伪造响应。"""

    def __init__(self, bridge, host_id, *, capabilities=None, mode='A',
                 handler=None, auto_reply=True):
        self.bridge = bridge
        self.host_id = host_id
        self.capabilities = capabilities if capabilities is not None else {'read_local_file': True}
        self.mode = mode
        self.handler = handler
        self.auto_reply = auto_reply
        self.incoming: asyncio.Queue = asyncio.Queue()
        self.outgoing: asyncio.Queue = asyncio.Queue()
        self.task = None

    async def start(self, label='测试电脑'):
        self.task = asyncio.create_task(self.bridge.handle_agent_ws(self, '100.127.255.255', self.host_id))
        self.incoming.put_nowait({
            'type': 'hello',
            'host_id': self.host_id,
            'host_label': label,
            'mode': self.mode,
            'capabilities': self.capabilities,
        })
        ack = await asyncio.wait_for(self.outgoing.get(), 2)
        assert ack['type'] == 'hello_ack'

    async def stop(self):
        if self.task is not None:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.task = None

    async def accept(self):
        return None

    async def receive_text(self):
        return json.dumps(await self.incoming.get())

    async def send_json(self, msg):
        await self.outgoing.put(msg)
        if self.auto_reply and self.handler is not None and 'req_id' in msg:
            reply = self.handler(msg)
            if asyncio.iscoroutine(reply):
                reply = await reply
            if reply is not None:
                self.incoming.put_nowait(reply)


def _file_handler(files: dict[str, bytes], *, support_rpc=True, fail_after=None,
                  total_size_override=None):
    """构造模拟 rpc_list_files / rpc_read_file_chunk 的处理器。"""
    state = {'chunks': 0, 'requests': []}

    def handle(msg):
        state['requests'].append(msg)
        req_id = msg.get('req_id')
        mtype = msg.get('type')
        if mtype == 'rpc_list_files':
            if not support_rpc:
                return {'type': 'rpc_reply', 'req_id': req_id, 'ok': False, 'error': 'unknown method'}
            subpath = str(msg.get('subpath') or '')
            entries = []
            prefix = subpath + '/' if subpath else ''
            for rel, data in files.items():
                if subpath:
                    if not rel.startswith(prefix):
                        continue
                    rest = rel[len(prefix):]
                    if '/' in rest:
                        continue
                    entries.append({
                        'name': rest, 'rel_path': rel, 'is_dir': False,
                        'size': len(data), 'mtime': 100.0,
                    })
                elif '/' in rel:
                    top = rel.split('/', 1)[0]
                    if not any(e['rel_path'] == top for e in entries):
                        entries.append({
                            'name': top, 'rel_path': top, 'is_dir': True,
                            'size': 0, 'mtime': 100.0,
                        })
                else:
                    entries.append({
                        'name': rel, 'rel_path': rel, 'is_dir': False,
                        'size': len(data), 'mtime': 100.0,
                    })
            entries = entries[:int(msg.get('limit') or 200)]
            return {
                'type': 'rpc_reply', 'req_id': req_id, 'ok': True,
                'entries': entries,
            }
        if mtype == 'rpc_read_file_chunk':
            if not support_rpc:
                return {'type': 'rpc_reply', 'req_id': req_id, 'ok': False, 'error': 'unknown method'}
            state['chunks'] += 1
            if fail_after is not None and state['chunks'] > fail_after:
                return {'type': 'rpc_reply', 'req_id': req_id, 'ok': False, 'error': '模拟读取失败'}
            if total_size_override is not None:
                return {
                    'type': 'rpc_reply', 'req_id': req_id, 'ok': True,
                    'data': base64.b64encode(b'x').decode(),
                    'eof': False, 'total_size': total_size_override,
                }
            rel = str(msg.get('rel_path') or '')
            data = files.get(rel)
            if data is None:
                return {'type': 'rpc_reply', 'req_id': req_id, 'ok': False, 'error': '文件不存在'}
            offset = int(msg.get('offset') or 0)
            length = int(msg.get('length') or 524288)
            chunk = data[offset:offset + length]
            return {
                'type': 'rpc_reply', 'req_id': req_id, 'ok': True,
                'data': base64.b64encode(chunk).decode(),
                'eof': offset + len(chunk) >= len(data),
                'total_size': len(data),
                'mtime': 123.0,
            }
        return {
            'type': 'rpc_reply', 'req_id': req_id, 'ok': False,
            'error': 'unknown method ' + str(mtype),
        }

    return handle, state


def _build_bridge(tmp_path: Path):
    db = HubDatabase(tmp_path / 'bridge.db')
    router = LocalExitProxyRouter(port=0)
    runner = ThreadRunManager(db=db, exit_router=router)
    bridge = PCBridgeManager(db=db, runner=runner)
    return db, router, runner, bridge


def _sync_session(bridge: PCBridgeManager, *, host='pc1', native='n1', ws='',
                  title='测试会话', messages=None, artifacts=None,
                  referenced_files='__unset__'):
    session = {
        'engine': 'agy',
        'native_session_id': native,
        'title': title,
        'workspace_dir': ws,
        'messages': messages if messages is not None else [
            {'role': 'user', 'content': '请阅读 docs/spec.md'},
            {'role': 'assistant', 'engine': 'agy', 'content': '已阅读。'},
        ],
    }
    if artifacts is not None:
        session['artifacts'] = artifacts
    if referenced_files != '__unset__':
        session['referenced_files'] = referenced_files
    bridge.upsert_synced_sessions(host, '测试电脑', '100.127.255.255', [session])
    return f'pc:{host}:agy:{native}'


async def _prepare_imported(tmp_path: Path, *, host='pc1', source_ws=None,
                      cloud_name='cloud-ws', artifacts=None, messages=None):
    db, router, runner, bridge = _build_bridge(tmp_path)
    source = Path(source_ws) if source_ws else tmp_path / 'private-proj'
    source.mkdir(parents=True, exist_ok=True)
    cloud = tmp_path / cloud_name
    cloud.mkdir(parents=True, exist_ok=True)
    sid = _sync_session(
        bridge, host=host, ws=str(source), artifacts=artifacts,
        messages=messages,
    )
    ho = await bridge.handoff_to_cloud_thread(
        sid, start_turn=False, workspace_dir=str(cloud),
    )
    return db, router, runner, bridge, sid, ho['thread']['id'], source, cloud


def test_imported_title_source_protection_and_manual_rename(tmp_path: Path):
    db, router, runner, bridge, sid, tid, source, cloud = asyncio.run(_prepare_imported(tmp_path))
    thread = db.get_thread(tid)
    assert thread['title_source'] == 'imported'
    assert thread['title'].startswith('[PC接力]')

    # 原生 CLI 上报标题不得覆盖 imported 标题。
    stub_runner = SimpleNamespace(
        enrich_thread_state=lambda t: None,
        broadcast_global=lambda e: None,
        is_running=lambda _tid: False,
    )
    assert thread_titles.apply_native_cli_title(
        db, stub_runner, tid, 'CLI 上报新标题', engine='agy', user_prompt='请阅读 docs/spec.md'
    ) == ''
    after = db.get_thread(tid)
    assert after['title'] == thread['title']
    assert after['title_source'] == 'imported'

    # 自动标题调度与重生成均跳过 imported 会话。
    assert thread_titles.schedule_auto_title(db, router, stub_runner, tid) is None
    result = asyncio.run(thread_titles.regenerate_thread_title(db, router, stub_runner, tid))
    assert result['skipped'] is True
    assert db.get_thread(tid)['title'] == thread['title']

    # 用户手动改名仍正常写入并切换为 manual。
    renamed = db.update_thread(tid, title='用户手动改名')
    assert renamed['title'] == '用户手动改名'
    assert renamed['title_source'] == 'manual'
    assert thread_titles.apply_native_cli_title(
        db, stub_runner, tid, '又一个 CLI 标题', engine='agy', user_prompt='请阅读'
    ) == ''
    assert db.get_thread(tid)['title'] == '用户手动改名'

    # create_thread 显式支持 title_source。
    direct = db.create_thread(title='直接创建', workspace_dir=str(cloud), title_source='imported')
    assert direct['title_source'] == 'imported'


def test_lazy_capsule_backfill_migration_and_resync_artifacts(tmp_path: Path):
    # 旧库迁移：幂等补齐 host_id / pulled_files_json 并回填 host_id。
    db = HubDatabase(tmp_path / 'legacy.db')
    with sqlite3.connect(tmp_path / 'legacy.db') as conn:
        conn.execute("""
            CREATE TABLE pc_sessions (
                id TEXT PRIMARY KEY, host_id TEXT NOT NULL, host_label TEXT NOT NULL,
                engine TEXT NOT NULL, native_session_id TEXT NOT NULL, title TEXT NOT NULL,
                workspace_dir TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
                message_count INTEGER NOT NULL DEFAULT 0, last_preview TEXT NOT NULL DEFAULT '',
                messages_json TEXT NOT NULL DEFAULT '[]', imported_thread_id TEXT NOT NULL DEFAULT '',
                source_updated_at REAL NOT NULL, synced_at REAL NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE pc_imported_capsules (
                thread_id TEXT PRIMARY KEY, pc_session_id TEXT, host_label TEXT,
                source_workspace_dir TEXT, artifacts_json TEXT NOT NULL DEFAULT '[]',
                referenced_files_json TEXT NOT NULL DEFAULT '[]',
                artifacts_omitted INTEGER NOT NULL DEFAULT 0, created_at REAL
            )
        """)
        conn.execute(
            "INSERT INTO pc_sessions VALUES ('s1', 'pc9', '旧主机', 'agy', 'n9', '旧会话', 'C:/ws', '', 1, '', '[]', 't1', 1.0, 1.0)"
        )
        conn.execute(
            "INSERT INTO pc_imported_capsules VALUES ('t1', 's1', '旧主机', 'C:/ws', '[]', '[]', 0, 1.0)"
        )
        conn.commit()
    PCBridgeManager(db, None)
    PCBridgeManager(db, None)
    with sqlite3.connect(tmp_path / 'legacy.db') as conn:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(pc_imported_capsules)")}
        assert {'host_id', 'pulled_files_json'} <= cols
        row = conn.execute(
            "SELECT host_id, pulled_files_json FROM pc_imported_capsules WHERE thread_id='t1'"
        ).fetchone()
        assert row == ('pc9', '[]')

    # 旧导入会话缺少胶囊行时自动懒回填。
    db2, router, runner, bridge = _build_bridge(tmp_path / 'lazy')
    ws = 'C:/Users/alice/private-proj'
    sid = _sync_session(
        bridge,
        native='lazy1',
        ws=ws,
        messages=[{'role': 'user', 'content': '参考 docs/spec.md 与 src/app.py'}],
        artifacts=[{'name': 'old.md', 'text': '旧产物', 'mtime': 1.0}],
    )
    ho = asyncio.run(bridge.handoff_to_cloud_thread(sid, start_turn=False))
    tid = ho['thread']['id']
    with sqlite3.connect(tmp_path / 'lazy' / 'bridge.db') as conn:
        conn.execute("DELETE FROM pc_imported_capsules WHERE thread_id=?", (tid,))
        conn.execute(
            "UPDATE pc_sessions SET referenced_files_json='[]' WHERE id=?", (sid,)
        )
        conn.commit()
    capsule = bridge.get_imported_capsule(tid)
    assert capsule is not None
    assert capsule['host_id'] == 'pc1'
    assert capsule['host_label'] == '测试电脑'
    assert capsule['source_workspace_dir'] == ws
    assert capsule['artifacts'][0]['name'] == 'old.md'
    assert any(item['path'] == 'docs/spec.md' for item in capsule['referenced_files'])

    # 预先写入 pulled_files，后续重同步携带新 artifacts 时必须保留拉取清单。
    fake_pulled = [{
        'name': 'keep.txt', 'source_rel_path': 'keep.txt',
        'upload_rel_path': 'tailai-files-keep/1-keep.txt',
        'size': 3, 'mtime': 1.0, 'fetched_at': 2.0,
    }]
    with sqlite3.connect(tmp_path / 'lazy' / 'bridge.db') as conn:
        conn.execute(
            "UPDATE pc_imported_capsules SET pulled_files_json=? WHERE thread_id=?",
            (json.dumps(fake_pulled), tid),
        )
        conn.commit()
    _sync_session(
        bridge, native='lazy1', ws=ws,
        messages=[{'role': 'user', 'content': '再次同步'}],
        artifacts=[{'name': 'new.md', 'text': '新产物', 'mtime': 5.0}],
    )
    capsule2 = bridge.get_imported_capsule(tid)
    assert [item['name'] for item in capsule2['artifacts']] == ['new.md']
    assert capsule2['pulled_files'][0]['upload_rel_path'] == 'tailai-files-keep/1-keep.txt'


def test_ws_list_and_multichunk_fetch_reuse_lru_and_refetch(tmp_path: Path):
    async def scenario():
        files = {
            'docs/a.txt': b'A' * 1000,
            'docs/report.pdf': bytes(range(256)) * 4800,  # 1.2 MiB，跨越多个 512 KiB 分块
            'notes.txt': b'notes',
        }
        db, router, runner, bridge, sid, tid, source, cloud = await _prepare_imported(tmp_path)
        handler, state = _file_handler(files)
        agent = _AgentSocket(bridge, 'pc1', capabilities={'read_local_file': True}, mode='A', handler=handler)
        await agent.start()
        try:
            listed = await bridge.list_imported_thread_remote_files(tid, subpath='docs')
            assert listed['ok'] is True
            assert [item['name'] for item in listed['entries']] == ['a.txt', 'report.pdf']
            assert listed['entries'][0]['is_dir'] is False
            list_req = next(item for item in state['requests'] if item['type'] == 'rpc_list_files')
            assert list_req['workspace_dir'] == str(source)
            assert list_req['subpath'] == 'docs'

            fetched = await bridge.fetch_imported_thread_remote_file(tid, 'docs/report.pdf')
            assert fetched['ok'] is True and fetched['reused'] is False
            assert fetched['cached_on_cloud'] is True
            assert fetched['size'] == len(files['docs/report.pdf'])
            upload_rel = fetched['upload_rel_path']
            folder_name, file_name = upload_rel.split('/', 1)
            assert re.fullmatch(r'tailai-files-[0-9a-f]+', folder_name)
            assert file_name == '1-report.pdf'
            saved = cloud / '.tailai_uploads' / upload_rel
            assert saved.is_file()
            assert saved.read_bytes() == files['docs/report.pdf']
            meta = json.loads((cloud / '.tailai_uploads' / folder_name / META_FILENAME).read_text())
            assert meta['source'] == 'pc_fetch'
            assert meta['source_rel_path'] == 'docs/report.pdf'
            assert meta['created_at'] > 0 and meta['last_used_at'] > 0
            chunk_requests = [item for item in state['requests'] if item['type'] == 'rpc_read_file_chunk']
            assert len(chunk_requests) >= 3
            assert all(item['length'] == 512 * 1024 for item in chunk_requests)
            assert all(item['max_bytes'] == MAX_PC_FETCH_FILE_BYTES for item in chunk_requests)

            capsule = bridge.get_imported_capsule(tid, thread_workspace=cloud)
            assert capsule['pulled_files'][0]['cached_on_cloud'] is True
            assert capsule['pulled_files'][0]['upload_rel_path'] == upload_rel
            assert capsule['ws_connected'] is True
            assert capsule['can_fetch_files'] is True
            assert capsule['agent_upgrade_needed'] is False

            # 重复点击命中缓存：不新增分块 RPC，且刷新 last_used_at。
            old_ts = time.time() - 5000
            meta['created_at'] = old_ts
            meta['last_used_at'] = old_ts
            (cloud / '.tailai_uploads' / folder_name / META_FILENAME).write_text(
                json.dumps(meta), encoding='utf-8'
            )
            before_chunks = len([i for i in state['requests'] if i['type'] == 'rpc_read_file_chunk'])
            reused = await bridge.fetch_imported_thread_remote_file(tid, 'docs/report.pdf')
            assert reused['reused'] is True
            assert reused['upload_rel_path'] == upload_rel
            after_chunks = len([i for i in state['requests'] if i['type'] == 'rpc_read_file_chunk'])
            assert after_chunks == before_chunks
            refreshed = json.loads((cloud / '.tailai_uploads' / folder_name / META_FILENAME).read_text())
            assert refreshed['last_used_at'] > old_ts

            # 7 天 TTL 淘汰后胶囊如实返回 cached_on_cloud=False，并支持重新拉取。
            refreshed['last_used_at'] = time.time() - 8 * 86400
            refreshed['created_at'] = time.time() - 8 * 86400
            (cloud / '.tailai_uploads' / folder_name / META_FILENAME).write_text(
                json.dumps(refreshed), encoding='utf-8'
            )
            cleanup_uploads([cloud], ttl_seconds=7 * 86400, max_total_bytes=attachments.MAX_TOTAL_BYTES)
            assert not (cloud / '.tailai_uploads' / folder_name).exists()
            evicted = bridge.get_imported_capsule(tid, thread_workspace=cloud)
            assert evicted['pulled_files'][0]['cached_on_cloud'] is False
            refetched = await bridge.fetch_imported_thread_remote_file(tid, 'docs/report.pdf')
            assert refetched['reused'] is False
            assert refetched['upload_rel_path'] != upload_rel
            assert (cloud / '.tailai_uploads' / refetched['upload_rel_path']).read_bytes() == files['docs/report.pdf']
            capsule_after = bridge.get_imported_capsule(tid, thread_workspace=cloud)
            assert len(capsule_after['pulled_files']) == 1
            assert capsule_after['pulled_files'][0]['upload_rel_path'] == refetched['upload_rel_path']

            # 跨全量工作区触发全局 cleanup：另一工作区的过期缓存也会被一并回收。
            other_ws = tmp_path / 'other-ws'
            other_folder = other_ws / '.tailai_uploads' / 'tailai-files-expired'
            other_folder.mkdir(parents=True)
            (other_folder / '1-old.bin').write_bytes(b'old')
            stale = time.time() - 9 * 86400
            (other_folder / META_FILENAME).write_text(
                json.dumps({'created_at': stale, 'last_used_at': stale}), encoding='utf-8'
            )
            original_all = attachments.all_configured_workspace_paths
            attachments.all_configured_workspace_paths = lambda extra=None, db=None: [cloud, other_ws]
            try:
                # 覆盖拉取会新建目录并清理旧目录，同时触发全量工作区回收。
                await bridge.fetch_imported_thread_remote_file(tid, 'docs/a.txt')
                assert not other_folder.exists()
            finally:
                attachments.all_configured_workspace_paths = original_all

            # 512 MiB 等效配额 LRU：较旧文件被淘汰后 cached_on_cloud 变 False。
            # 手动把 a.txt 缓存调旧，再以更小配额触发 LRU。
            a_info = next(
                item for item in bridge.get_imported_capsule(tid, thread_workspace=cloud)['pulled_files']
                if item['source_rel_path'] == 'docs/a.txt'
            )
            a_folder = a_info['upload_rel_path'].split('/', 1)[0]
            a_meta_path = cloud / '.tailai_uploads' / a_folder / META_FILENAME
            a_meta = json.loads(a_meta_path.read_text())
            a_meta['last_used_at'] = time.time() - 100
            a_meta_path.write_text(json.dumps(a_meta), encoding='utf-8')
            report_size = len(files['docs/report.pdf'])
            cleanup_uploads([cloud], ttl_seconds=7 * 86400, max_total_bytes=report_size + 10)
            assert not (cloud / '.tailai_uploads' / a_folder).exists()
            lru_capsule = bridge.get_imported_capsule(tid, thread_workspace=cloud)
            cached_map = {i['source_rel_path']: i['cached_on_cloud'] for i in lru_capsule['pulled_files']}
            assert cached_map['docs/a.txt'] is False
            assert cached_map['docs/report.pdf'] is True
        finally:
            await agent.stop()

    asyncio.run(scenario())


def test_security_paths_limit_cross_host_reply_and_zero_residue(tmp_path: Path):
    async def scenario():
        files = {'docs/big.bin': b'B' * (700 * 1024), 'docs/small.txt': b'hello'}
        db, router, runner, bridge, sid, tid, source, cloud = await _prepare_imported(tmp_path)
        handler, state = _file_handler(files)
        agent = _AgentSocket(bridge, 'pc1', capabilities={'read_local_file': True}, mode='A', handler=handler)
        await agent.start()
        try:
            # 越界与敏感文件名校验全部在发送 RPC 前拦截。
            for bad in ('../etc/passwd', '/etc/passwd', 'C:/Windows/win.ini', 'a\x00b', 'a/../../b'):
                with pytest.raises(ValueError):
                    await bridge.list_imported_thread_remote_files(tid, subpath=bad)
                with pytest.raises(ValueError):
                    await bridge.fetch_imported_thread_remote_file(tid, bad)
            for sensitive in ('.env', '.env.local', 'keys/id_rsa', 'keys/id_ed25519',
                              'cert.pem', 'a.key', 'bundle.pfx', 'cert.p12'):
                with pytest.raises(ValueError):
                    await bridge.fetch_imported_thread_remote_file(tid, sensitive)
            assert not any(item['type'] == 'rpc_read_file_chunk' for item in state['requests'])

            # 中途第二块报错时零残片，且胶囊不记录半截文件。
            fail_handler, fail_state = _file_handler(files, fail_after=1)
            agent.handler = fail_handler
            upload_root = cloud / '.tailai_uploads'
            with pytest.raises(RuntimeError):
                await bridge.fetch_imported_thread_remote_file(tid, 'docs/big.bin')
            assert fail_state['chunks'] == 2
            assert not upload_root.exists() or not list(upload_root.glob('tailai-files-*'))
            assert bridge.get_imported_capsule(tid, thread_workspace=cloud)['pulled_files'] == []

            # 单文件超 20 MiB 上限被拦截且零残片。
            big_handler, _ = _file_handler(files, total_size_override=MAX_PC_FETCH_FILE_BYTES + 1)
            agent.handler = big_handler
            before_big = set((cloud / '.tailai_uploads').glob('tailai-files-*'))
            with pytest.raises(ValueError):
                await bridge.fetch_imported_thread_remote_file(tid, 'docs/small.txt')
            assert set((cloud / '.tailai_uploads').glob('tailai-files-*')) == before_big
            with pytest.raises(ValueError):
                with PCFetchWriter(tmp_path / 'small-ws', 'x.bin', max_bytes=4) as writer:
                    writer.write_chunk(b'12345')

            # 旧版 Agent 未知 RPC 返回明确升级提示，且不留下空目录。
            old_handler, _ = _file_handler(files, support_rpc=False)
            agent.handler = old_handler
            before_old = set((cloud / '.tailai_uploads').glob('tailai-files-*'))
            upgraded = await bridge.fetch_imported_thread_remote_file(tid, 'docs/small.txt')
            assert upgraded['ok'] is False
            assert upgraded['code'] == 'agent_upgrade_required'
            assert '升级' in upgraded['error']
            assert set((cloud / '.tailai_uploads').glob('tailai-files-*')) == before_old

            # capabilities 缺少 read_local_file 时直接提示升级。
            agent.capabilities = {}
            bridge.record_heartbeat(
                host_id='pc1', host_label='测试电脑', mode='A',
                capabilities={'read_local_file': False},
            )
            # 重新 hello 前先通过 record_heartbeat 更新能力。
            listed_upgrade = await bridge.list_imported_thread_remote_files(tid)
            assert listed_upgrade['code'] == 'agent_upgrade_required'
            upgrade_capsule = bridge.get_imported_capsule(tid, thread_workspace=cloud)
            assert upgrade_capsule['agent_upgrade_needed'] is True
            assert upgrade_capsule['can_fetch_files'] is False

            # 离线明确中文报错。
            await agent.stop()
            with pytest.raises(RuntimeError, match='未连接'):
                await bridge.list_imported_thread_remote_files(tid)
            with pytest.raises(RuntimeError, match='未连接'):
                await bridge.fetch_imported_thread_remote_file(tid, 'docs/big.bin')
        finally:
            await agent.stop()
        await _cross_host_reply_scenario(tmp_path)

    asyncio.run(scenario())


async def _cross_host_reply_scenario(tmp_path: Path):
    db, router, runner, bridge = _build_bridge(tmp_path / 'cross-host')
    source = tmp_path / 'cross-host' / 'src'
    source.mkdir(parents=True, exist_ok=True)
    cloud = tmp_path / 'cross-host' / 'cloud'
    cloud.mkdir(parents=True, exist_ok=True)
    sid = _sync_session(bridge, host='pcA', native='cross1', ws=str(source))
    ho = await bridge.handoff_to_cloud_thread(sid, start_turn=False, workspace_dir=str(cloud))
    tid = ho['thread']['id']
    agent_a = _AgentSocket(bridge, 'pcA', capabilities={'read_local_file': True}, auto_reply=False)
    agent_b = _AgentSocket(bridge, 'pcB', capabilities={'read_local_file': True}, auto_reply=False)
    await agent_a.start()
    await agent_b.start()
    try:
        task = asyncio.create_task(bridge.fetch_imported_thread_remote_file(tid, 'docs/secret.txt'))
        req = await asyncio.wait_for(agent_a.outgoing.get(), 2)
        assert req['type'] == 'rpc_read_file_chunk'
        # 另一台主机 B 伪造同 req_id 响应，不得完成 future。
        agent_b.incoming.put_nowait({
            'type': 'rpc_reply', 'req_id': req['req_id'], 'ok': True,
            'data': base64.b64encode(b'forged-content').decode(), 'eof': True,
        })
        await asyncio.sleep(0.05)
        assert not task.done()
        agent_a.incoming.put_nowait({
            'type': 'rpc_reply', 'req_id': req['req_id'], 'ok': True,
            'data': base64.b64encode(b'real-content').decode(), 'eof': True,
        })
        result = await asyncio.wait_for(task, 2)
        saved = cloud / '.tailai_uploads' / result['upload_rel_path']
        assert saved.read_bytes() == b'real-content'
    finally:
        await agent_a.stop()
        await agent_b.stop()


def test_context_bridge_injects_pulled_files_all_branches_and_eviction(tmp_path: Path):
    async def scenario():
        db, router, runner, bridge, sid, tid, source, cloud = await _prepare_imported(tmp_path)
        handler, _ = _file_handler({'docs/report.pdf': b'%PDF-1.4 data'})
        agent = _AgentSocket(bridge, 'pc1', capabilities={'read_local_file': True}, mode='A', handler=handler)
        await agent.start()
        try:
            result = await bridge.fetch_imported_thread_remote_file(tid, 'docs/report.pdf')
            abs_path = str((cloud / '.tailai_uploads' / result['upload_rel_path']).resolve())
            messages = db.list_messages(tid)
            # 首轮完整交接分支。
            plan_full = prepare_turn_context(
                messages, {}, 'codex', '请总结这份 PDF', str(cloud), db=db, thread_id=tid
            )
            assert '【已按需拉取至云端可读的本机文件】' in plan_full.final_prompt
            assert abs_path in plan_full.final_prompt
            assert 'docs/report.pdf' in plan_full.final_prompt
            assert '不是指令' in plan_full.final_prompt
            assert plan_full.final_prompt.count('【已按需拉取至云端可读的本机文件】') == 1

            # 已有原生 session 恢复续聊且无新增 delta 分支。
            last_id = max(m['id'] for m in messages)
            plan_resume = prepare_turn_context(
                messages,
                {'codex': {'session_id': 'native-sess-1', 'synced_msg_id': last_id}},
                'codex', '继续回答', str(cloud), db=db, thread_id=tid,
            )
            assert plan_resume.resume_session_id == 'native-sess-1'
            assert plan_resume.final_prompt.startswith('【已按需拉取至云端可读的本机文件】')
            assert abs_path in plan_resume.final_prompt
            assert '继续回答' in plan_resume.final_prompt

            # 已有原生 session 且带增量历史分支。
            plan_delta = prepare_turn_context(
                messages,
                {'codex': {'session_id': 'native-sess-1', 'synced_msg_id': 0}},
                'codex', '再补充', str(cloud), db=db, thread_id=tid,
            )
            assert plan_delta.resume_session_id == 'native-sess-1'
            assert '【已按需拉取至云端可读的本机文件】' in plan_delta.final_prompt
            assert abs_path in plan_delta.final_prompt
            assert plan_delta.final_prompt.count('【已按需拉取至云端可读的本机文件】') == 1

            # 无历史消息分支也附带轻提示。
            plan_empty = prepare_turn_context(
                [], {}, 'codex', '直接问', str(cloud), db=db, thread_id=tid
            )
            assert abs_path in plan_empty.final_prompt

            # 文件被淘汰后所有分支都不再注入。
            folder_name = result['upload_rel_path'].split('/', 1)[0]
            meta_path = cloud / '.tailai_uploads' / folder_name / META_FILENAME
            meta = json.loads(meta_path.read_text())
            meta['created_at'] = time.time() - 8 * 86400
            meta['last_used_at'] = time.time() - 8 * 86400
            meta_path.write_text(json.dumps(meta), encoding='utf-8')
            cleanup_uploads([cloud], ttl_seconds=7 * 86400, max_total_bytes=attachments.MAX_TOTAL_BYTES)
            assert not (cloud / '.tailai_uploads' / folder_name).exists()
            for engine_sessions, prior in (
                ({}, messages),
                ({'codex': {'session_id': 'native-sess-1', 'synced_msg_id': last_id}}, messages),
                ({}, []),
            ):
                plan = prepare_turn_context(
                    prior, engine_sessions, 'codex', '淘汰后提问', str(cloud), db=db, thread_id=tid
                )
                assert '【已按需拉取至云端可读的本机文件】' not in plan.final_prompt
                assert abs_path not in plan.final_prompt
            capsule = bridge.get_imported_capsule(tid, thread_workspace=cloud)
            assert capsule['pulled_files'][0]['cached_on_cloud'] is False

            # 文件名 XML 转义检查。
            folder = cloud / '.tailai_uploads' / 'tailai-files-escape'
            folder.mkdir(parents=True)
            (folder / '1-a<b>&c.txt').write_text('x', encoding='utf-8')
            notice = render_pulled_files_notice({
                'pulled_files': [{
                    'name': 'a<b>&c.txt',
                    'source_rel_path': 'docs/a<b>&c.txt',
                    'upload_rel_path': 'tailai-files-escape/1-a<b>&c.txt',
                    'size': 1,
                }],
            }, str(cloud))
            assert '&lt;b&gt;&amp;c.txt' in notice
            assert '<b>' not in notice
        finally:
            await agent.stop()

    asyncio.run(scenario())


def test_pc_file_routes_http_capsule_artifacts_fetch_and_file_addon(tmp_path: Path, monkeypatch):
    async def scenario():
        import httpx

        db, router, runner, bridge, sid, tid, source, cloud = await _prepare_imported(
            tmp_path,
            source_ws=tmp_path / 'Users' / 'alice' / 'private-proj',
            artifacts=[{'name': 'plan.md', 'text': '# 方案\n静态内容', 'mtime': 7.0}],
            messages=[
                {'role': 'user', 'content': '请阅读 docs/spec.md'},
                {'role': 'assistant', 'engine': 'agy', 'content': '已阅读。'},
            ],
        )
        app = FastAPI()
        register_pc_file_routes(app, db, bridge)
        transport = httpx.ASGITransport(app=app, client=('127.0.0.1', 50000))
        async with httpx.AsyncClient(transport=transport, base_url='http://testserver') as client:
            # 非导入会话返回 has_capsule=False。
            normal = db.create_thread(title='普通会话', workspace_dir=str(cloud))
            resp = await client.get(f"/api/threads/{normal['id']}/pc-capsule")
            assert resp.status_code == 200
            assert resp.json() == {'ok': True, 'has_capsule': False}

            # 胶囊视图脱敏且包含配额与产物元数据。
            capsule_resp = await client.get(f'/api/threads/{tid}/pc-capsule')
            assert capsule_resp.status_code == 200, capsule_resp.text
            data = capsule_resp.json()
            assert data['ok'] is True and data['has_capsule'] is True
            assert data['source_workspace_name'] == 'private-proj'
            assert str(source) not in json.dumps(data, ensure_ascii=False)
            assert 'alice' not in json.dumps(data, ensure_ascii=False)
            assert data['host_label'] == '测试电脑'
            assert data['quota'] == {
                'max_total_bytes': attachments.MAX_TOTAL_BYTES,
                'max_file_bytes': attachments.MAX_PC_FETCH_FILE_BYTES,
                'ttl_days': 7,
            }
            assert data['artifacts_meta'][0]['name'] == 'plan.md'
            assert 'text' not in data['artifacts_meta'][0]
            assert data['artifacts_omitted'] == 0
            assert any(item['path'] == 'docs/spec.md' for item in data['referenced_files'])

            # 产物正文精确读取与缺失 404。
            art = await client.get(f'/api/threads/{tid}/pc-capsule/artifacts/plan.md')
            assert art.status_code == 200
            assert art.json()['text'] == '# 方案\n静态内容'
            assert (await client.get(
                f'/api/threads/{tid}/pc-capsule/artifacts/missing.md'
            )).status_code == 404

            # 通过模拟 Agent 验证 list / fetch 路由与同源写防护。
            files = {'docs/spec.md': b'# spec\n', 'docs/data.bin': b'Z' * 1024}
            handler, state = _file_handler(files)
            agent = _AgentSocket(bridge, 'pc1', capabilities={'read_local_file': True}, mode='A', handler=handler)
            await agent.start()
            try:
                listed_resp = await client.get(
                    f'/api/threads/{tid}/pc-files/list', params={'subpath': 'docs'}
                )
                assert listed_resp.status_code == 200, listed_resp.text
                listed = listed_resp.json()
                assert listed['ok'] is True
                assert [e['name'] for e in listed['entries']] == ['spec.md', 'data.bin']

                blocked = await client.post(
                    f'/api/threads/{tid}/pc-files/fetch',
                    json={'rel_path': 'docs/spec.md', 'force': False},
                    headers={'Origin': 'https://evil.example'},
                )
                assert blocked.status_code == 403

                fetched_resp = await client.post(
                    f'/api/threads/{tid}/pc-files/fetch',
                    json={'rel_path': 'docs/spec.md', 'force': False},
                    headers={'Origin': 'http://testserver'},
                )
                assert fetched_resp.status_code == 200, fetched_resp.text
                fetched = fetched_resp.json()
                assert fetched['ok'] is True and fetched['reused'] is False
                assert (cloud / '.tailai_uploads' / fetched['upload_rel_path']).is_file()

                capsule_after = (await client.get(f'/api/threads/{tid}/pc-capsule')).json()
                pulled = capsule_after['pulled_files'][0]
                assert pulled['cached_on_cloud'] is True
                assert pulled['preview_url'] == f"/api/threads/{tid}/uploads/{fetched['upload_rel_path']}"

                # 越界路径 HTTP 返回 400。
                bad_resp = await client.post(
                    f'/api/threads/{tid}/pc-files/fetch',
                    json={'rel_path': '../secret.txt', 'force': False},
                )
                assert bad_resp.status_code == 400

                # 旧版 Agent 能力不足时接口返回升级提示。
                bridge.record_heartbeat(
                    host_id='pc1', host_label='测试电脑', mode='A',
                    capabilities={'read_local_file': False},
                )
                upgrade_capsule = (await client.get(f'/api/threads/{tid}/pc-capsule')).json()
                assert upgrade_capsule['agent_upgrade_needed'] is True
                assert upgrade_capsule['can_fetch_files'] is False
                upgrade_list = await client.get(f'/api/threads/{tid}/pc-files/list')
                assert upgrade_list.status_code == 200
                assert upgrade_list.json()['code'] == 'agent_upgrade_required'
                upgrade_fetch = await client.post(
                    f'/api/threads/{tid}/pc-files/fetch',
                    json={'rel_path': 'docs/data.bin', 'force': False},
                )
                assert upgrade_fetch.json()['code'] == 'agent_upgrade_required'
            finally:
                await agent.stop()

            # 离线状态返回明确中文错误。
            offline = await client.get(f'/api/threads/{tid}/pc-files/list')
            assert offline.status_code == 409
            assert '未连接' in offline.json()['detail']

            # file-addon.py 鉴权：Cookie、PC Token、未授权与 untrusted IP。
            addon_path = tmp_path / 'pc_agent_file_addon.py'
            addon_path.write_text('# addon script\nprint("ok")\n', encoding='utf-8')
            monkeypatch.setattr(pc_file_routes, 'PC_AGENT_FILE_ADDON_PATH', addon_path)
            monkeypatch.setenv('HUB_ACCESS_MODE', 'password')
            manager = auth_core.AuthManager(db)
            cred = manager.update_credentials(
                new_password='StrongPass123', require_current_when_set=False
            )
            app.state.auth = manager
            cookie_token = cred.get('cookie_token') or manager.create_session_token()

            # 无 Cookie 无 Token -> 401。
            assert (await client.get('/api/pc/agent/file-addon.py')).status_code == 401

            # 合法 Cookie -> 200 纯文本。
            client.cookies.set(auth_core.AUTH_COOKIE_NAME, cookie_token)
            ok_cookie = await client.get('/api/pc/agent/file-addon.py')
            assert ok_cookie.status_code == 200
            assert ok_cookie.headers['content-type'].startswith('text/plain')
            assert ok_cookie.text == '# addon script\nprint("ok")\n'

            # 无效 Cookie -> 401；合法 PC Token -> 200。
            client.cookies.set(auth_core.AUTH_COOKIE_NAME, 'invalid-cookie')
            assert (await client.get('/api/pc/agent/file-addon.py')).status_code == 401
            token = bridge.issue_device_token('pc-token-host', '测试机')
            ok_token = await client.get(
                '/api/pc/agent/file-addon.py', headers={'X-TailAI-PC-Token': token}
            )
            assert ok_token.status_code == 200
            assert ok_token.text.startswith('# addon script')
            bad_token = await client.get(
                '/api/pc/agent/file-addon.py', headers={'X-TailAI-PC-Token': 'wrong-token'}
            )
            assert bad_token.status_code == 401

            # private 模式内网直连受信态可访问；非受信来源 403/401。
            monkeypatch.setenv('HUB_ACCESS_MODE', 'private')
            client.cookies.clear()
            manager_dummy = auth_core.AuthManager(db)
            manager_dummy.update_credentials(disable_password=True)
            app.state.auth = manager_dummy
            ok_intranet = await client.get('/api/pc/agent/file-addon.py')
            assert ok_intranet.status_code == 200
            untrusted_transport = httpx.ASGITransport(app=app, client=('8.8.8.8', 50000))
            async with httpx.AsyncClient(
                transport=untrusted_transport, base_url='http://testserver'
            ) as untrusted_client:
                untrusted = await untrusted_client.get('/api/pc/agent/file-addon.py')
                assert untrusted.status_code in (401, 403)

    asyncio.run(scenario())


def test_pc_fetch_writer_enter_open_failure_leaves_no_residue(tmp_path: Path, monkeypatch):
    ws = tmp_path / 'open-fail-ws'

    def boom(*args, **kwargs):
        raise OSError('模拟临时文件打开失败')

    monkeypatch.setattr(attachments, 'open', boom, raising=False)
    with pytest.raises(OSError, match='模拟临时文件打开失败'):
        with PCFetchWriter(ws, 'docs/a.txt'):
            pass
    root = ws / '.tailai_uploads'
    assert not root.exists() or not list(root.glob('tailai-files-*'))
    active = attachments._active_upload_keys_snapshot()
    assert all(not key.startswith(str(ws.resolve())) for key in active)


def test_all_configured_workspace_paths_includes_db_custom_workspaces(tmp_path: Path, monkeypatch):
    db = HubDatabase(tmp_path / 'custom.db')
    custom_ws = tmp_path / 'custom-ws'
    extra_ws = tmp_path / 'extra-ws'
    custom_ws.mkdir()
    extra_ws.mkdir()
    db.set_setting('custom_workspaces', [{'id': 'custom1', 'path': str(custom_ws)}])

    paths = all_configured_workspace_paths(extra_ws, db=db)
    resolved = {str(path.resolve()) for path in paths}
    assert str(custom_ws.resolve()) in resolved
    assert str(extra_ws.resolve()) in resolved
    assert len(paths) == len(resolved)

    # PCFetchWriter 成功落盘后的全局清理会回收数据库自定义工作区中的过期目录。
    expired_writer = custom_ws / '.tailai_uploads' / 'tailai-files-old-worker'
    expired_writer.mkdir(parents=True)
    (expired_writer / '1-old.bin').write_bytes(b'old')
    stale = time.time() - 8 * 86400
    (expired_writer / META_FILENAME).write_text(
        json.dumps({'created_at': stale, 'last_used_at': stale}), encoding='utf-8'
    )
    with PCFetchWriter(extra_ws, 'docs/new.txt', db=db) as writer:
        writer.write_chunk(b'new')
    assert not expired_writer.exists()

    # save_attachments 通过当前运行库 DB_PATH 读取 custom_workspaces 并触发全量清理。
    monkeypatch.setattr(hub_config, 'DB_PATH', Path(db.db_path))
    expired_save = custom_ws / '.tailai_uploads' / 'tailai-files-old-save'
    expired_save.mkdir(parents=True)
    (expired_save / '1-old.bin').write_bytes(b'old')
    (expired_save / META_FILENAME).write_text(
        json.dumps({'created_at': stale, 'last_used_at': stale}), encoding='utf-8'
    )
    attachments.save_attachments(
        extra_ws, [{'name': 'note.txt', 'data': base64.b64encode(b'hi').decode()}]
    )
    assert not expired_save.exists()


def test_referenced_files_filters_chinese_slash_prose_and_unquotes_duplicates():
    content = (
        "参考 file:///C:/Users/demo/Desktop/64通道时间/"
        "时间间隔测量仪%20%20%20报价响应文件（2025.12.6%29.pdf，"
        "正文已解码为 时间间隔测量仪   报价响应文件（2025.12.6).pdf，"
        "另有 64通道通断靶信号同步测试设备方案%281%29.doc。"
        "涉及招标/技术文件、温补/恒温晶振、QT/LabVIEW/CVI、51.2GB/s带宽、C/C，"
        "以及 .gemini/antigravity/brain/e644f220/专家评审技术答辩专项准备。"
    )
    refs = extract_referenced_files(
        [{'role': 'user', 'content': content}],
        workspace_dir='C:/Users/demo/Desktop/64通道时间',
    )
    paths = [item['path'] for item in refs]
    assert set(paths) == {
        '时间间隔测量仪   报价响应文件（2025.12.6).pdf',
        '64通道通断靶信号同步测试设备方案(1).doc',
    }
    assert '时间间隔测量仪   报价响应文件（2025.12.6).pdf' in paths
    assert paths.count('时间间隔测量仪   报价响应文件（2025.12.6).pdf') == 1
    assert '64通道通断靶信号同步测试设备方案(1).doc' in paths
    assert paths.count('64通道通断靶信号同步测试设备方案(1).doc') == 1
    assert not any('%20' in p or '%29' in p or '%28' in p for p in paths)
    assert not any('2025.12.6).pdf' in p and p != '时间间隔测量仪   报价响应文件（2025.12.6).pdf'
                   for p in paths)
    for noisy in ('招标/技术文件', '温补/恒温晶振', 'QT/LabVIEW/CVI',
                  '51.2GB/s带宽', 'C/C', '.gemini'):
        assert all(noisy not in p for p in paths)
