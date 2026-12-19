"""浏览器预览快照存储、事件广播与 FastAPI 路由测试。"""
import base64
import json
import os
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules import workspace_preview as wp

# 1x1 透明 PNG，供缩略图与路由 Content-Type 校验使用
TINY_PNG = base64.b64decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEA'
    'aXc5WQAAAABJRU5ErkJggg=='
)


@pytest.fixture
def store(tmp_path):
    return wp.BrowserPreviewStore(root_dir=tmp_path / 'browser_preview')


def test_record_snapshot_bytes_and_viewport_normalization(store):
    meta = store.record_snapshot(
        'thread-abc_01',
        url='https://example.com/home',
        title='首页',
        viewport={'width': 390, 'height': 844},
        image_bytes=TINY_PNG,
        image_ext='png',
        console_errors=[{'level': 'error', 'message': 'boom', 'source': 'app.js', 'ts': 1}],
        network_failures=[{'url': 'https://api.example.com/x', 'method': 'get',
                           'status': 500, 'error': 'Internal', 'ts': 2}],
        ts=1700000000,
    )
    assert meta['thread_id'] == 'thread-abc_01'
    assert meta['url'] == 'https://example.com/home'
    assert meta['title'] == '首页'
    assert meta['viewport'] == {'width': 390, 'height': 844, 'label': 'mobile'}
    assert meta['created_at'] == 1700000000
    assert meta['history_count'] == 1
    assert meta['image_url'].startswith('/api/browser-preview/thread-abc_01/image/')
    assert meta['image_url'].endswith('.png')
    assert meta['console_errors'][0]['level'] == 'error'
    assert meta['network_failures'][0]['method'] == 'GET'
    assert 'image_base64' not in meta and 'image_bytes' not in meta

    disk_file = store.root_dir / 'thread-abc_01' / meta['image_filename']
    assert disk_file.is_file() and disk_file.read_bytes() == TINY_PNG
    assert store.get_latest_snapshot('thread-abc_01')['snapshot_id'] == meta['snapshot_id']
    assert len(store.list_snapshots('thread-abc_01')) == 1
    assert store.get_latest_snapshot('thread-empty') is None
    assert store.list_snapshots('thread-empty') == []


def test_record_snapshot_from_image_path_and_label_normalization(store, tmp_path):
    source = tmp_path / 'capture.jpg'
    source.write_bytes(b'\xff\xd8\xff\xe0fake-jpeg')
    meta = store.record_snapshot(
        'thread-path',
        url='http://localhost:3000',
        title='Dashboard',
        viewport={'width': 1280, 'height': 800, 'label': 'tablet'},
        image_path=source,
        ts=100,
    )
    # source 后缀优先，label 别名 tablet 归一化为 ipad
    assert meta['image_filename'].endswith('.jpg')
    assert meta['viewport']['label'] == 'ipad'
    copied = store.root_dir / 'thread-path' / meta['image_filename']
    assert copied.read_bytes() == source.read_bytes()

    meta2 = store.record_snapshot(
        'thread-path', viewport={'width': 1440, 'height': 900, 'label': 'invalid'}, ts=101)
    assert meta2['viewport'] == {'width': 1440, 'height': 900, 'label': 'desktop'}
    assert meta2['image_url'] == ''


def test_console_and_network_truncation_keep_latest_20(store):
    console = []
    for i in range(30):
        console.append({
            'level': 'warn' if i % 2 else 'error',
            'message': f'msg-{i}',
            'source': 'main.js',
            'ts': i,
        })
    console.append({'level': 'info', 'message': 'ignored'})
    console[0]['message'] = 'x' * 3000
    network = [{'url': f'https://e.example/{i}', 'method': 'post',
                'status': str(404 if i % 2 else 500), 'error': 'e' * 3000, 'ts': i}
               for i in range(25)]
    meta = store.record_snapshot(
        'thread-logs', image_bytes=TINY_PNG,
        console_errors=console, network_failures=network, ts=10)
    errors = meta['console_errors']
    assert len(errors) == wp.BROWSER_PREVIEW_MAX_CONSOLE_ITEMS == 20
    assert errors[0]['message'] == 'msg-10'
    assert errors[-1]['message'] == 'msg-29'
    assert errors[-1]['level'] == 'warning'
    assert all(item['level'] in ('error', 'warning') for item in errors)
    failures = meta['network_failures']
    assert len(failures) == wp.BROWSER_PREVIEW_MAX_NETWORK_ITEMS == 20
    assert failures[0]['url'] == 'https://e.example/5'
    assert failures[-1]['url'] == 'https://e.example/24'
    assert failures[0]['status'] == 404
    assert len(failures[-1]['error']) <= 1000

    long_console = [{'level': 'error', 'message': 'y' * 3000, 'source': 's' * 1000}]
    long_meta = store.record_snapshot(
        'thread-long', image_bytes=TINY_PNG, console_errors=long_console, ts=11)
    assert len(long_meta['console_errors'][0]['message']) <= 1000
    assert len(long_meta['console_errors'][0]['source']) <= 500


def test_rotation_keeps_10_snapshots_and_deletes_old_files(store):
    metas = []
    for i in range(1, 16):
        metas.append(store.record_snapshot(
            'thread-rotate', url=f'https://e/{i}', title=f'page-{i}',
            image_bytes=TINY_PNG + bytes([i]), ts=i))
    history = store.list_snapshots('thread-rotate')
    assert len(history) == wp.BROWSER_PREVIEW_MAX_SNAPSHOTS == 10
    assert history[0]['snapshot_id'] == metas[-1]['snapshot_id']
    assert history[-1]['snapshot_id'] == metas[5]['snapshot_id']
    assert all(item['history_count'] == 10 for item in history)
    latest = store.get_latest_snapshot('thread-rotate')
    assert latest['snapshot_id'] == metas[-1]['snapshot_id']
    assert latest['history_count'] == 10

    thread_dir = store.root_dir / 'thread-rotate'
    manifest = json.loads((thread_dir / 'manifest.json').read_text(encoding='utf-8'))
    assert len(manifest['snapshots']) == 10
    # 最旧 5 张磁盘原图与缩略图应已被真实删除
    for meta in metas[:5]:
        assert not (thread_dir / meta['image_filename']).exists()
        if meta.get('thumb_filename'):
            assert not (thread_dir / meta['thumb_filename']).exists()
    # 保留的最近 10 张原图仍在磁盘
    for meta in metas[5:]:
        assert (thread_dir / meta['image_filename']).is_file()

    # 目录内孤立旧图会在下一次记录时自动清理
    orphan = thread_dir / 'orphan-old.png'
    orphan.write_bytes(b'old')
    store.record_snapshot('thread-rotate', image_bytes=TINY_PNG, ts=16)
    assert not orphan.exists()
    assert len(store.list_snapshots('thread-rotate')) == 10
    assert not (thread_dir / metas[5]['image_filename']).exists()


def test_broadcast_event_is_lightweight_without_base64(store):
    calls = []

    def capture(thread_id, event):
        calls.append((thread_id, event))

    raw = b'\x89PNG\r\n\x1a\nSECRET_IMAGE_PAYLOAD'
    b64 = base64.b64encode(raw).decode('ascii')
    meta = store.record_snapshot(
        'thread-ws', url='https://e', title='t', image_bytes=raw, ts=5,
        broadcast_fn=capture,
        console_errors=[{'level': 'error', 'message': 'oops', 'source': 'a.js', 'ts': 1}],
    )
    assert len(calls) == 1
    thread_id, event = calls[0]
    assert thread_id == 'thread-ws'
    assert set(event.keys()) == {'type', 'thread_id', 'snapshot'}
    assert event['type'] == 'browser_preview_update'
    assert event['thread_id'] == 'thread-ws'
    snap = event['snapshot']
    assert snap['snapshot_id'] == meta['snapshot_id']
    assert snap['image_url'] == meta['image_url']
    assert snap['image_url'].startswith('/api/browser-preview/thread-ws/image/')
    for forbidden in ('image_base64', 'image_bytes', 'image_path', 'data_url'):
        assert forbidden not in snap
    serialized = json.dumps(event, ensure_ascii=False)
    assert 'base64' not in serialized.lower()
    assert b64 not in serialized
    assert 'SECRET_IMAGE_PAYLOAD' not in serialized


def test_routes_query_snapshot_image_and_delete(store):
    app = FastAPI()
    events = []
    wp.register_browser_preview_routes(
        app, store, broadcast_fn=lambda tid, ev: events.append((tid, ev)))
    client = TestClient(app)

    res = client.get('/api/browser-preview/thread-ui')
    assert res.status_code == 200
    assert res.json() == {'latest': None, 'history': []}

    payload = {
        'url': 'https://demo.local',
        'title': 'Demo',
        'viewport': {'width': 820, 'height': 1180},
        'image_base64': 'data:image/png;base64,' + base64.b64encode(TINY_PNG).decode('ascii'),
        'console_errors': [{'level': 'error', 'message': 'x', 'source': 'a.js', 'ts': 1}],
        'network_failures': [{'url': 'https://demo.local/api', 'method': 'get',
                              'status': 0, 'error': 'Failed to fetch', 'ts': 2}],
        'ts': 1700000001,
    }
    res = client.post('/api/browser-preview/thread-ui/snapshot', json=payload)
    assert res.status_code == 200
    meta = res.json()
    assert meta['thread_id'] == 'thread-ui'
    assert meta['viewport'] == {'width': 820, 'height': 1180, 'label': 'ipad'}
    assert meta['image_url'].startswith('/api/browser-preview/thread-ui/image/')
    assert 'image_base64' not in res.text
    assert base64.b64encode(TINY_PNG).decode('ascii') not in res.text
    assert len(events) == 1
    assert events[0][1]['type'] == 'browser_preview_update'
    assert events[0][1]['snapshot']['image_url'] == meta['image_url']

    res = client.get('/api/browser-preview/thread-ui')
    assert res.status_code == 200
    data = res.json()
    assert data['latest']['snapshot_id'] == meta['snapshot_id']
    assert len(data['history']) == 1

    img_url = meta['image_url'].replace('/api/browser-preview/thread-ui/image/',
                                        '/api/browser-preview/thread-ui/image/')
    res = client.get(img_url)
    assert res.status_code == 200
    assert res.headers['content-type'].startswith('image/png')
    assert res.headers['x-content-type-options'] == 'nosniff'
    assert 'cache-control' in {k.lower() for k in res.headers.keys()}
    assert res.content == TINY_PNG

    res = client.get('/api/browser-preview/thread-ui/image/missing.png')
    assert res.status_code == 404
    res = client.post('/api/browser-preview/thread-ui/snapshot',
                      json={'image_path': '/tmp/not-exist-xyz.png'})
    assert res.status_code == 400

    res = client.delete('/api/browser-preview/thread-ui')
    assert res.status_code == 200
    assert res.json()['deleted'] == 1
    res = client.get('/api/browser-preview/thread-ui')
    assert res.json() == {'latest': None, 'history': []}


def test_reject_invalid_thread_and_path_traversal(store, tmp_path):
    for bad in ('../evil', 'a/b', 'bad.id', '', 'x' * 65, 'a b'):
        with pytest.raises(ValueError):
            store.record_snapshot(bad, image_bytes=b'x')
    # 合法记录后验证文件名与软链穿越拦截
    meta = store.record_snapshot('thread-safe', image_bytes=TINY_PNG)
    for bad_name in ('../manifest.json', '..', 'a.png', 'x.svg', '/etc/passwd',
                     'manifest.json'):
        with pytest.raises((ValueError, FileNotFoundError)):
            store.resolve_image_file('thread-safe', bad_name)
    assert store.resolve_image_file('thread-safe', meta['image_filename']).is_file()

    outside = tmp_path / 'outside.png'
    outside.write_bytes(b'secret')
    link = store.root_dir / 'thread-safe' / 'evil.png'
    os.symlink(outside, link)
    with pytest.raises(ValueError):
        store.resolve_image_file('thread-safe', 'evil.png')

    app = FastAPI()
    wp.register_browser_preview_routes(app, store)
    client = TestClient(app)
    assert client.get('/api/browser-preview/bad.id').status_code == 400
    assert client.post('/api/browser-preview/bad.id/snapshot', json={}).status_code == 400
    assert client.delete('/api/browser-preview/bad.id').status_code == 400
    assert client.get('/api/browser-preview/thread-safe/image/..%2Fmanifest.json').status_code in (400, 404)
    assert client.get('/api/browser-preview/thread-safe/image/%2e%2e.png').status_code in (400, 404)
    assert client.get('/api/browser-preview/..%2Fetc/image/x.png').status_code in (400, 404)
