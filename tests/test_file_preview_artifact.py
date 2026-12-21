"""文件预览升级测试：行号解析、只读产物白名单、跨工作区兜底与路由契约。"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

from modules import workspace_preview as wp
from modules.db import HubDatabase
from modules.hub_extensions_routes import register_hub_extension_routes

PNG_BYTES = b'\x89PNG\r\n\x1a\n' + b'\x00' * 16


def _write(path: Path, text: str = 'x') -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')
    return path


@pytest.mark.parametrize(
    ('raw', 'expected'),
    [
        ('a.py:12', ('a.py', 12, 12)),
        ('dir/a.py:12-34', ('dir/a.py', 12, 34)),
        ('a.py:12:5', ('a.py', 12, 12)),
        ('a.py#L12', ('a.py', 12, 12)),
        ('a.py#L12-L34', ('a.py', 12, 34)),
        ('a.py#L12-34', ('a.py', 12, 34)),
        (r'C:\work\a.py:12', (r'C:\work\a.py', 12, 12)),
        (r'C:\work\a.py', (r'C:\work\a.py', None, None)),
        ('C:/work/a.py:12-14', ('C:/work/a.py', 12, 14)),
        ('plain.py', ('plain.py', None, None)),
        ('a.py#L9-L3', ('a.py', 3, 9)),
    ],
)
def test_split_path_line_anchor(raw, expected):
    assert wp.split_path_line_anchor(raw) == expected


def test_resolve_artifact_file_whitelist_and_readonly(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(wp, 'HOME_DIR', home)

    agy = _write(
        home / '.engine-accounts' / 'agy' / 'acct1' / '.gemini' / 'antigravity-cli'
        / 'brain' / 'sess1' / 'result.md',
        '# 标题\n正文\n',
    )
    brain = _write(
        home / '.gemini' / 'antigravity-cli' / 'brain' / 'sess2' / 'report.py',
        'a = 1\nb = 2\nc = 3\n',
    )
    engine_art = _write(
        home / '.engine-accounts' / 'codex' / 'acct2' / 'artifacts' / 'data.txt',
        'artifact-data\n',
    )
    engine_shot = home / '.engine-accounts' / 'claude' / 'acct3' / 'screenshots' / 'shot.png'
    engine_shot.parent.mkdir(parents=True)
    engine_shot.write_bytes(b'\x89PNG\r\n\x1a\n')

    for target in (agy, brain, engine_art, engine_shot):
        rel = target.relative_to(home).as_posix()
        resolved, rel_out = wp.resolve_artifact_file(rel)
        assert resolved == target.resolve()
        assert rel_out == rel
        resolved_abs, rel_abs = wp.resolve_artifact_file(str(target))
        assert resolved_abs == target.resolve() and rel_abs == rel

    rel_agy = agy.relative_to(home).as_posix()
    read = wp.read_preview_file(wp.ARTIFACT_WORKSPACE_TOKEN, rel_agy, [])
    assert read['content'] == '# 标题\n正文\n'
    assert read['readonly'] is True
    assert read['scope'] == 'artifact'
    assert read['editable'] is False
    assert read['full_path'] == str(agy.resolve())

    stat = wp.stat_preview_file(wp.ARTIFACT_WORKSPACE_TOKEN, rel_agy, [])
    assert stat['readonly'] is True and stat['scope'] == 'artifact'
    assert stat['editable'] is False and stat['full_path'] == str(agy.resolve())

    rel_brain = brain.relative_to(home).as_posix()
    located = wp.resolve_preview_location(
        wp.ARTIFACT_WORKSPACE_TOKEN, rel_brain + ':2-3', [],
    )
    assert located['scope'] == 'artifact' and located['readonly'] is True
    assert located['workspace_dir'] == wp.ARTIFACT_WORKSPACE_TOKEN
    assert located['rel_path'] == rel_brain
    assert located['line_start'] == 2 and located['line_end'] == 3
    assert located['full_path'] == str(brain.resolve())
    assert located['is_dir'] is False
    read_anchor = wp.read_preview_file(wp.ARTIFACT_WORKSPACE_TOKEN, rel_brain + '#L3', [])
    assert read_anchor['line_start'] == 3 and read_anchor['line_end'] == 3
    assert read_anchor['rel_path'] == rel_brain

    # 通过普通工作区传绝对路径时，第三层兜底命中只读产物白名单。
    ws = tmp_path / 'ws'
    ws.mkdir()
    allowed = [{'path': str(ws)}]
    via_abs = wp.resolve_preview_location(str(ws), str(agy) + ':2', allowed)
    assert via_abs['scope'] == 'artifact' and via_abs['readonly'] is True
    assert via_abs['rel_path'] == rel_agy and via_abs['line_start'] == 2


def test_artifact_rejections_hidden_sensitive_symlink_and_errors(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(wp, 'HOME_DIR', home)

    base = home / '.engine-accounts' / 'codex' / 'acct2' / 'artifacts'
    base.mkdir(parents=True)
    _write(base / 'ok.txt', 'ok')
    _write(base / '.env', 'SECRET=1')
    _write(base / '.git' / 'config', 'x')
    _write(base / 'secret.txt', 's')
    _write(base / 'credentials.json', '{}')
    _write(base / 'id_rsa', 'k')
    _write(base / 'token.key', 'k')
    _write(base / 'oauth-token.json', '{}')
    _write(base / 'subdir' / 'inner.txt', 'i')
    _write(home / '.engine-accounts' / 'codex' / 'acct2' / 'other' / 'x.txt', 'x')
    _write(home / '.ssh' / 'id_rsa', 'k')
    _write(home / '.codex' / 'config.toml', 'x')
    _write(home / 'notes.txt', 'x')
    outside = _write(tmp_path / 'outside.txt', 'secret')
    os.symlink(outside, base / 'escape.txt')
    os.symlink(home / 'notes.txt', base / 'leak.txt')
    _write(
        home / '.gemini' / 'antigravity-cli' / 'brain' / 'sess'
        / '.system_generated' / 'logs' / 'x.jsonl',
        '{}',
    )
    _write(
        home / '.engine-accounts' / 'agy' / 'acct' / '.gemini' / 'antigravity-cli'
        / 'brain' / '.system_generated' / 'x.txt',
        'x',
    )

    hidden_paths = [
        '.engine-accounts/codex/acct2/artifacts/.env',
        '.engine-accounts/codex/acct2/artifacts/.git/config',
        '.gemini/antigravity-cli/brain/sess/.system_generated/logs/x.jsonl',
        '.engine-accounts/agy/acct/.gemini/antigravity-cli/brain/.system_generated/x.txt',
    ]
    sensitive_paths = [
        '.engine-accounts/codex/acct2/artifacts/secret.txt',
        '.engine-accounts/codex/acct2/artifacts/credentials.json',
        '.engine-accounts/codex/acct2/artifacts/id_rsa',
        '.engine-accounts/codex/acct2/artifacts/token.key',
        '.engine-accounts/codex/acct2/artifacts/oauth-token.json',
    ]
    out_of_whitelist = [
        '.ssh/id_rsa',
        '.codex/config.toml',
        'notes.txt',
        '.engine-accounts/codex/acct2/other/x.txt',
        '.engine-accounts/codex/acct2/artifacts/../other/x.txt',
        '../outside.txt',
    ]
    for rel in hidden_paths + sensitive_paths + out_of_whitelist:
        with pytest.raises(PermissionError):
            wp.resolve_artifact_file(rel)
        with pytest.raises(PermissionError):
            wp.read_preview_file(wp.ARTIFACT_WORKSPACE_TOKEN, rel, [])

    for rel in ('.engine-accounts/codex/acct2/artifacts/escape.txt',
                '.engine-accounts/codex/acct2/artifacts/leak.txt'):
        with pytest.raises(PermissionError):
            wp.resolve_artifact_file(rel)

    with pytest.raises(PermissionError):
        wp.resolve_artifact_file(str(outside))
    with pytest.raises(PermissionError):
        wp.resolve_artifact_file('.engine-accounts/codex/acct2/artifacts/escape.txt')

    with pytest.raises(ValueError, match='目标路径是目录，无法在线预览'):
        wp.resolve_artifact_file('.engine-accounts/codex/acct2/artifacts/subdir')
    with pytest.raises(FileNotFoundError, match='文件不存在'):
        wp.resolve_artifact_file('.engine-accounts/codex/acct2/artifacts/missing.txt')
    with pytest.raises(PermissionError):
        wp.save_preview_file(
            wp.ARTIFACT_WORKSPACE_TOKEN,
            '.engine-accounts/codex/acct2/artifacts/ok.txt',
            'hacked', [],
        )
    assert (base / 'ok.txt').read_text(encoding='utf-8') == 'ok'
    assert wp.list_file_git_history(
        wp.ARTIFACT_WORKSPACE_TOKEN,
        '.engine-accounts/codex/acct2/artifacts/ok.txt', [],
    ) == {'commits': [], 'readonly': True}


def test_cross_workspace_fallback_prefers_deepest_workspace(tmp_path):
    ws1 = tmp_path / 'ws1'
    ws2 = tmp_path / 'ws2'
    inner = ws2 / 'inner'
    ws1.mkdir()
    inner.mkdir(parents=True)
    file2 = _write(ws2 / 'b.py', 'b = 1\n')
    file_inner = _write(inner / 'deep.py', 'deep = 2\n')
    allowed = [
        {'path': str(ws1)},
        {'path': str(ws2)},
        {'path': str(inner)},
    ]

    located = wp.resolve_preview_location(str(ws1), str(file2), allowed)
    assert located['scope'] == 'workspace' and located['readonly'] is False
    assert located['workspace_dir'] == str(ws2)
    assert located['rel_path'] == 'b.py'
    assert located['full_path'] == str(file2.resolve())

    deeper = wp.resolve_preview_location(str(ws1), str(file_inner), allowed)
    assert deeper['workspace_dir'] == str(inner)
    assert deeper['rel_path'] == 'deep.py'

    current = wp.resolve_preview_location(str(inner), str(file_inner), allowed)
    assert current['workspace_dir'] == str(inner)
    assert current['rel_path'] == 'deep.py'

    read = wp.read_preview_file(str(ws1), str(file2) + ':1', allowed)
    assert read['content'] == 'b = 1\n'
    assert read['line_start'] == 1 and read['line_end'] == 1
    assert read['scope'] == 'workspace' and read['readonly'] is False

    # 工作区外非敏感普通文件按新契约进入全局只读预览，不再抛越界拒绝。
    outside = _write(tmp_path / 'outside.txt', 'outside\n')
    global_located = wp.resolve_preview_location(str(ws1), str(outside), allowed)
    assert global_located['scope'] == 'global_readonly'
    assert global_located['readonly'] is True
    assert global_located['workspace_dir'] == wp.GLOBAL_READONLY_WORKSPACE_TOKEN
    assert global_located['rel_path'] == str(outside.resolve())
    assert global_located['full_path'] == str(outside.resolve())


def test_workspace_line_anchor_resolution(tmp_path):
    ws = tmp_path / 'ws'
    ws.mkdir()
    target = _write(ws / 'a.py', 'l1\nl2\nl3\nl4\n')
    allowed = [{'path': str(ws)}]
    cases = [
        ('a.py:2', 2, 2),
        ('a.py:2-3', 2, 3),
        ('a.py:2:1', 2, 2),
        ('a.py#L4', 4, 4),
        ('a.py#L1-L2', 1, 2),
        ('a.py#L3-4', 3, 4),
        (str(target) + ':2-4', 2, 4),
    ]
    for raw, start, end in cases:
        info = wp.resolve_preview_location(str(ws), raw, allowed)
        assert info['target'] == target.resolve()
        assert info['rel_path'] == 'a.py'
        assert info['line_start'] == start and info['line_end'] == end
    read = wp.read_preview_file(str(ws), 'a.py:2-3', allowed)
    assert read['line_start'] == 2 and read['line_end'] == 3
    assert read['rel_path'] == 'a.py'


@pytest.fixture()
def preview_hub(tmp_path, monkeypatch):
    home = tmp_path / 'home'
    home.mkdir()
    ws = tmp_path / 'ws'
    ws.mkdir()
    ws2 = tmp_path / 'ws2'
    ws2.mkdir()
    (ws / 'note.py').write_text('l1\nl2\nl3\n', encoding='utf-8')
    (ws2 / 'other.md').write_text('# other\n', encoding='utf-8')

    artifact = _write(
        home / '.engine-accounts' / 'codex' / 'acct' / 'artifacts' / 'out.md',
        '# artifact\nbody\n',
    )
    artifact_py = _write(
        home / '.gemini' / 'antigravity-cli' / 'brain' / 'sess' / 'code.py',
        'a = 1\nb = 2\n',
    )
    hidden = _write(
        artifact_py.parent / '.system_generated' / 'log.txt', 'hidden',
    )
    outside = _write(tmp_path / 'outside.txt', 'secret')
    escape = artifact_py.parent / 'escape.txt'
    os.symlink(outside, escape)
    subdir = artifact_py.parent / 'subdir'
    subdir.mkdir()
    docx = artifact.parent / 'report.docx'
    docx.write_bytes(b'fake-docx')

    # 全局只读预览夹具：工作区外普通文件、HOME 非产物文件、DATA_DIR 文件与目录目标。
    data = tmp_path / 'data'
    data.mkdir()
    outside_dir = tmp_path / 'outside'
    outside_dir.mkdir()
    global_code = _write(outside_dir / 'sample.py', 'l1\nl2\nl3\nl4\nl5\n')
    global_text = _write(outside_dir / 'readme.txt', '全局只读文本\n第二行\n')
    global_image = outside_dir / 'pic.png'
    global_image.write_bytes(PNG_BYTES)
    global_subdir = outside_dir / 'folder'
    global_subdir.mkdir()
    home_codex = _write(home / '.codex' / 'config.toml', 'model = "x"\n')
    home_plain = _write(home / 'plain.txt', 'plain\n')
    data_db = _write(data / 'hub.db', 'fake-db')
    data_plain = _write(data / 'plain.txt', 'data\n')

    monkeypatch.setattr(wp, 'HOME_DIR', home)
    monkeypatch.setattr(wp, 'DATA_DIR', data)
    app = FastAPI()
    register_hub_extension_routes(
        app,
        db=HubDatabase(tmp_path / 'hub.db'),
        get_allowed_workspaces=lambda: [
            {'id': 'w', 'path': str(ws)},
            {'id': 'w2', 'path': str(ws2)},
        ],
        home_dir=home,
        app_root=tmp_path / 'root',
        preview_cache_dir=tmp_path / 'cache',
    )
    with TestClient(app, raise_server_exceptions=False) as client:
        yield SimpleNamespace(
            client=client, home=home, ws=ws, ws2=ws2,
            artifact=artifact, artifact_py=artifact_py, hidden=hidden,
            escape=escape, subdir=subdir, docx=docx,
            artifact_rel=artifact.relative_to(home).as_posix(),
            artifact_py_rel=artifact_py.relative_to(home).as_posix(),
            hidden_rel=hidden.relative_to(home).as_posix(),
            escape_rel=escape.relative_to(home).as_posix(),
            subdir_rel=subdir.relative_to(home).as_posix(),
            docx_rel=docx.relative_to(home).as_posix(),
            tmp_path=tmp_path, data=data, outside_dir=outside_dir,
            global_code=global_code, global_text=global_text,
            global_image=global_image, global_subdir=global_subdir,
            home_codex=home_codex, home_plain=home_plain,
            data_db=data_db, data_plain=data_plain,
        )


def test_preview_routes_resolve_artifact_and_workspace(preview_hub):
    hub = preview_hub
    client = hub.client

    resp = client.get('/api/preview/resolve', params={
        'workspace_dir': wp.ARTIFACT_WORKSPACE_TOKEN,
        'path': hub.artifact_rel + ':2',
    })
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data == {
        'ok': True, 'scope': 'artifact', 'readonly': True,
        'workspace_dir': wp.ARTIFACT_WORKSPACE_TOKEN,
        'rel_path': hub.artifact_rel, 'full_path': str(hub.artifact.resolve()),
        'name': 'out.md', 'is_dir': False, 'line_start': 2, 'line_end': 2,
    }

    rel = client.get('/api/preview/resolve', params={
        'workspace_dir': str(hub.ws), 'path': 'note.py:2-3',
    })
    assert rel.status_code == 200, rel.text
    rel_data = rel.json()
    assert rel_data['scope'] == 'workspace' and rel_data['readonly'] is False
    assert rel_data['workspace_dir'] == str(hub.ws)
    assert rel_data['rel_path'] == 'note.py'
    assert rel_data['line_start'] == 2 and rel_data['line_end'] == 3
    assert rel_data['full_path'] == str((hub.ws / 'note.py').resolve())

    cross = client.get('/api/preview/resolve', params={
        'workspace_dir': str(hub.ws), 'path': str(hub.ws2 / 'other.md'),
    })
    assert cross.status_code == 200, cross.text
    cross_data = cross.json()
    assert cross_data['workspace_dir'] == str(hub.ws2)
    assert cross_data['rel_path'] == 'other.md'
    assert cross_data['scope'] == 'workspace' and cross_data['readonly'] is False

    via_abs = client.get('/api/preview/resolve', params={
        'workspace_dir': str(hub.ws), 'path': str(hub.artifact),
    })
    assert via_abs.status_code == 200, via_abs.text
    assert via_abs.json()['scope'] == 'artifact'
    assert via_abs.json()['readonly'] is True

    hidden = client.get('/api/preview/resolve', params={
        'workspace_dir': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.hidden_rel,
    })
    assert hidden.status_code == 403
    escape = client.get('/api/preview/resolve', params={
        'workspace_dir': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.escape_rel,
    })
    assert escape.status_code == 403
    missing = client.get('/api/preview/resolve', params={
        'workspace_dir': wp.ARTIFACT_WORKSPACE_TOKEN,
        'path': '.engine-accounts/codex/acct/artifacts/missing.md',
    })
    assert missing.status_code == 404
    directory = client.get('/api/preview/resolve', params={
        'workspace_dir': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.subdir_rel,
    })
    assert directory.status_code == 400
    assert '目录' in directory.json()['detail']


def test_preview_routes_artifact_readonly_endpoints(preview_hub):
    hub = preview_hub
    client = hub.client

    read = client.get('/api/preview/file', params={
        'workspace': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.artifact_rel + ':1',
    })
    assert read.status_code == 200, read.text
    payload = read.json()
    assert payload['content'] == '# artifact\nbody\n'
    assert payload['readonly'] is True and payload['editable'] is False
    assert payload['scope'] == 'artifact'
    assert payload['full_path'] == str(hub.artifact.resolve())
    assert payload['line_start'] == 1 and payload['line_end'] == 1

    raw = client.get('/api/preview/raw', params={
        'workspace': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.artifact_rel,
    })
    assert raw.status_code == 200 and raw.text == '# artifact\nbody\n'

    stat = client.get('/api/preview/stat', params={
        'workspace': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.artifact_rel,
    })
    assert stat.status_code == 200, stat.text
    stat_data = stat.json()
    assert stat_data['readonly'] is True and stat_data['editable'] is False
    assert stat_data['scope'] == 'artifact'
    assert stat_data['full_path'] == str(hub.artifact.resolve())

    history = client.get('/api/preview/git-history', params={
        'workspace': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.artifact_rel,
    })
    assert history.status_code == 200
    assert history.json() == {'commits': [], 'readonly': True}

    for endpoint in ('/api/preview/file', '/api/preview/raw', '/api/preview/stat'):
        denied = client.get(endpoint, params={
            'workspace': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.hidden_rel,
        })
        assert denied.status_code == 403, (endpoint, denied.status_code, denied.text)
        escaped = client.get(endpoint, params={
            'workspace': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.escape_rel,
        })
        assert escaped.status_code == 403, (endpoint, escaped.status_code, escaped.text)
        missing = client.get(endpoint, params={
            'workspace': wp.ARTIFACT_WORKSPACE_TOKEN,
            'path': '.engine-accounts/codex/acct/artifacts/missing.md',
        })
        assert missing.status_code == 404, (endpoint, missing.status_code, missing.text)

    before = hub.artifact.read_text(encoding='utf-8')
    denied_put = client.put('/api/preview/file', json={
        'workspace': wp.ARTIFACT_WORKSPACE_TOKEN,
        'path': hub.artifact_rel,
        'content': 'hacked',
    })
    assert denied_put.status_code == 403
    denied_abs = client.put('/api/preview/file', json={
        'workspace': str(hub.ws),
        'path': str(hub.artifact),
        'content': 'hacked',
    })
    assert denied_abs.status_code == 403
    assert hub.artifact.read_text(encoding='utf-8') == before


def test_preview_routes_artifact_office_pdf(preview_hub, monkeypatch):
    hub = preview_hub

    def fake_run(command, **kwargs):
        out_dir = Path(command[command.index('--outdir') + 1])
        (out_dir / 'report.pdf').write_bytes(b'%PDF-artifact')
        return subprocess.CompletedProcess(command, 0, b'', b'')

    monkeypatch.setattr(wp.subprocess, 'run', fake_run)
    monkeypatch.setattr(wp, '_find_soffice', lambda: Path('/usr/bin/soffice'))
    resp = hub.client.get('/api/preview/office-pdf', params={
        'workspace': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.docx_rel,
    })
    assert resp.status_code == 200, resp.text
    assert resp.headers['content-type'].startswith('application/pdf')
    assert resp.content == b'%PDF-artifact'


def test_file_preview_route_and_page_contract(preview_hub):
    resp = preview_hub.client.get('/file-preview')
    assert resp.status_code == 200
    assert resp.headers['cache-control'] == 'no-cache'
    assert resp.headers['content-type'].startswith('text/html')
    html = resp.text
    for marker in (
        '/static/vendor/markdown-it.min.js', '/static/vendor/purify.min.js',
        '/api/preview/resolve', '/api/preview/file', '/api/preview/raw',
        '/api/preview/office-pdf', '复制路径', '下载', '刷新', '阅读', '源码',
        '只读产物', 'prefers-color-scheme', 'tailai_theme', 'sandbox',
        'min-width: 0', 'line_start', 'line_end', 'full_path', 'raw',
    ):
        assert marker in html, marker
    assert 'backdrop-filter' not in html
    assert 'background-clip: text' not in html
    assert 'linear-gradient' not in html

def test_local_image_route_reuses_unified_artifact_and_cross_workspace(preview_hub):
    hub = preview_hub
    client = hub.client

    # 1) 产物目录内的 PNG 可直接通过 /api/local-image 只读展示
    artifact_png = hub.home / '.engine-accounts' / 'codex' / 'acct' / 'artifacts' / 'shot.png'
    artifact_png.parent.mkdir(parents=True, exist_ok=True)
    artifact_png.write_bytes(PNG_BYTES)
    resp = client.get('/api/local-image', params={'path': str(artifact_png)})
    assert resp.status_code == 200, resp.text
    assert resp.headers['content-type'].startswith('image/png')
    assert resp.headers['Content-Security-Policy'] == "sandbox; default-src 'none'"
    assert resp.headers['X-Content-Type-Options'] == 'nosniff'
    assert resp.content == PNG_BYTES

    # 以 __artifact__ 哨兵 + HOME 相对路径访问同样命中只读产物白名单
    artifact_rel = artifact_png.relative_to(hub.home).as_posix()
    resp_rel = client.get('/api/local-image', params={
        'workspace': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': artifact_rel,
    })
    assert resp_rel.status_code == 200, resp_rel.text
    assert resp_rel.content == PNG_BYTES

    # 2) 跨已授权工作区的本地图片同样放行（当前工作区传 ws，图片位于 ws2）
    cross_png = hub.ws2 / 'cross.png'
    cross_png.write_bytes(PNG_BYTES)
    resp_cross = client.get('/api/local-image', params={
        'workspace': str(hub.ws), 'path': str(cross_png),
    })
    assert resp_cross.status_code == 200, resp_cross.text
    assert resp_cross.headers['content-type'].startswith('image/png')
    assert resp_cross.content == PNG_BYTES

    # 3) 越权路径、敏感目录与软链逃逸一律拒绝
    ssh_png = hub.home / '.ssh' / 'leak.png'
    ssh_png.parent.mkdir(parents=True, exist_ok=True)
    ssh_png.write_bytes(PNG_BYTES)
    outside_png = hub.home.parent / 'outside.png'
    outside_png.write_bytes(PNG_BYTES)
    escape_link = hub.ws / 'escape.png'
    os.symlink(outside_png, escape_link)

    for bad_path in (
        '/etc/passwd',
        str(ssh_png),
        str(escape_link),
        str(hub.home / 'notes.png'),
    ):
        denied = client.get('/api/local-image', params={'path': bad_path})
        assert denied.status_code in (403, 404), (bad_path, denied.status_code, denied.text)

    missing = client.get('/api/local-image', params={
        'workspace': wp.ARTIFACT_WORKSPACE_TOKEN,
        'path': '.engine-accounts/codex/acct/artifacts/missing.png',
    })
    assert missing.status_code == 404, missing.text


def test_preview_routes_global_readonly_forward_chain(preview_hub):
    """全局只读正向链路：工作区外代码/文本/图片经 resolve 后 stat/file/raw 均可只读访问。"""
    hub = preview_hub
    client = hub.client
    allowed = [{'path': str(hub.ws)}, {'path': str(hub.ws2)}]

    # 代码文件：同时覆盖 :start-end 与 #Lstart-Lend 两种行号锚点解析。
    for raw, line_start, line_end in (
        (str(hub.global_code) + ':2-4', 2, 4),
        (str(hub.global_code) + '#L3-L5', 3, 5),
    ):
        resp = client.get('/api/preview/resolve', params={
            'workspace_dir': str(hub.ws), 'path': raw,
        })
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert data['ok'] is True
        assert data['scope'] == 'global_readonly'
        assert data['readonly'] is True
        assert data['workspace_dir'] == wp.GLOBAL_READONLY_WORKSPACE_TOKEN
        assert data['rel_path'] == str(hub.global_code.resolve())
        assert data['full_path'] == str(hub.global_code.resolve())
        assert data['name'] == 'sample.py' and data['is_dir'] is False
        assert data['line_start'] == line_start and data['line_end'] == line_end

    # 代码 / 文本 / 图片三类普通文件：resolve 返回哨兵工作区与绝对 rel_path，
    # 再按该 workspace_dir 与 rel_path 请求 stat / file / raw 全部 200 且只读。
    for target, expected_kind, expected_content in (
        (hub.global_code, 'code', 'l1\nl2\nl3\nl4\nl5\n'),
        (hub.global_text, 'code', '全局只读文本\n第二行\n'),
        (hub.global_image, 'image', None),
    ):
        resolved = client.get('/api/preview/resolve', params={
            'workspace_dir': str(hub.ws), 'path': str(target),
        })
        assert resolved.status_code == 200, resolved.text
        info = resolved.json()
        assert info['scope'] == 'global_readonly' and info['readonly'] is True
        assert info['workspace_dir'] == wp.GLOBAL_READONLY_WORKSPACE_TOKEN
        assert info['rel_path'] == str(target.resolve())
        assert info['full_path'] == str(target.resolve())
        assert info['is_dir'] is False

        params = {'workspace': info['workspace_dir'], 'path': info['rel_path']}
        stat = client.get('/api/preview/stat', params=params)
        assert stat.status_code == 200, stat.text
        stat_data = stat.json()
        assert stat_data['scope'] == 'global_readonly'
        assert stat_data['readonly'] is True and stat_data['editable'] is False
        assert stat_data['full_path'] == str(target.resolve())

        file_resp = client.get('/api/preview/file', params=params)
        assert file_resp.status_code == 200, file_resp.text
        file_data = file_resp.json()
        assert file_data['scope'] == 'global_readonly'
        assert file_data['readonly'] is True and file_data['editable'] is False
        assert file_data['kind'] == expected_kind
        assert file_data['content'] == expected_content
        assert file_data['full_path'] == str(target.resolve())

        raw = client.get('/api/preview/raw', params=params)
        assert raw.status_code == 200, raw.text
        assert raw.content == target.read_bytes()

    # 行号锚点通过 /api/preview/file 读取时同样生效且保持只读。
    anchor_read = client.get('/api/preview/file', params={
        'workspace': wp.GLOBAL_READONLY_WORKSPACE_TOKEN,
        'path': str(hub.global_code) + '#L2-L4',
    })
    assert anchor_read.status_code == 200, anchor_read.text
    anchor_data = anchor_read.json()
    assert anchor_data['line_start'] == 2 and anchor_data['line_end'] == 4
    assert anchor_data['readonly'] is True and anchor_data['editable'] is False
    assert anchor_data['scope'] == 'global_readonly'

    # 直接调用底层解析函数亦返回相同的全局只读定位信息。
    located = wp.resolve_preview_location(
        str(hub.ws), str(hub.global_code) + ':2-4', allowed,
    )
    assert located['scope'] == 'global_readonly' and located['readonly'] is True
    assert located['workspace_dir'] == wp.GLOBAL_READONLY_WORKSPACE_TOKEN
    assert located['rel_path'] == str(hub.global_code.resolve())
    assert located['line_start'] == 2 and located['line_end'] == 4


def test_preview_routes_global_readonly_write_and_tree_isolation(preview_hub):
    """全局只读作用域禁止保存、禁止目录树浏览，git 历史为空且拒绝查看历史版本。"""
    hub = preview_hub
    client = hub.client
    allowed = [{'path': str(hub.ws)}]

    resolved = client.get('/api/preview/resolve', params={
        'workspace_dir': str(hub.ws), 'path': str(hub.global_code),
    })
    assert resolved.status_code == 200, resolved.text
    info = resolved.json()
    token = info['workspace_dir']
    rel_path = info['rel_path']
    assert token == wp.GLOBAL_READONLY_WORKSPACE_TOKEN

    # PUT 保存：哨兵工作区与普通工作区传绝对路径两种写法都返回 403，文件内容不变。
    before = hub.global_code.read_text(encoding='utf-8')
    for workspace in (token, str(hub.ws)):
        denied_put = client.put('/api/preview/file', json={
            'workspace': workspace, 'path': rel_path, 'content': 'hacked',
        })
        assert denied_put.status_code == 403, (workspace, denied_put.text)
    assert hub.global_code.read_text(encoding='utf-8') == before
    with pytest.raises(PermissionError):
        wp.save_preview_file(token, rel_path, 'hacked', allowed)
    with pytest.raises(PermissionError):
        wp.save_preview_file(str(hub.ws), rel_path, 'hacked', allowed)

    # 目录树隔离：全局只读作用域不允许枚举目录树。
    tree = client.get('/api/preview/tree', params={'workspace': token})
    assert tree.status_code == 403, tree.text
    tree_rel = client.get('/api/preview/tree', params={
        'workspace': token, 'rel_dir': str(hub.outside_dir),
    })
    assert tree_rel.status_code == 403, tree_rel.text
    with pytest.raises(PermissionError):
        wp.list_workspace_tree(token, allowed)

    # git 历史：返回空提交列表并标记只读；历史版本查看直接拒绝。
    history = client.get('/api/preview/git-history', params={
        'workspace': token, 'path': rel_path,
    })
    assert history.status_code == 200, history.text
    assert history.json() == {'commits': [], 'readonly': True}
    assert wp.list_file_git_history(token, rel_path, allowed) == {
        'commits': [], 'readonly': True,
    }

    revision = client.get('/api/preview/git-revision', params={
        'workspace': token, 'path': rel_path, 'rev': 'HEAD',
    })
    assert revision.status_code == 403, revision.text
    with pytest.raises(PermissionError):
        wp.read_file_git_revision(token, rel_path, 'HEAD', allowed)


def test_preview_routes_global_readonly_blacklist_home_data_system(preview_hub):
    """HOME_DIR 非产物、DATA_DIR 与系统敏感根一律强拦截 403，产物白名单保持可用。"""
    hub = preview_hub
    client = hub.client
    allowed = [{'path': str(hub.ws)}]

    # HOME_DIR 下非产物白名单文件只走产物校验并返回 403，绝不跌落全局只读通道。
    for target in (hub.home_codex, hub.home_plain):
        for workspace in (str(hub.ws), wp.GLOBAL_READONLY_WORKSPACE_TOKEN):
            resp = client.get('/api/preview/resolve', params={
                'workspace_dir': workspace, 'path': str(target),
            })
            assert resp.status_code == 403, (target, workspace, resp.text)
            for endpoint in ('/api/preview/file', '/api/preview/stat', '/api/preview/raw'):
                denied = client.get(endpoint, params={
                    'workspace': workspace, 'path': str(target),
                })
                assert denied.status_code == 403, (endpoint, target, workspace, denied.text)
        with pytest.raises(PermissionError):
            wp.resolve_global_readonly_file(str(target))
        with pytest.raises(PermissionError):
            wp.resolve_preview_location(str(hub.ws), str(target), allowed)

    # HOME_DIR 产物目录内的合法文件仍按 artifact 作用域只读放行。
    artifact_via_ws = client.get('/api/preview/resolve', params={
        'workspace_dir': str(hub.ws), 'path': str(hub.artifact),
    })
    assert artifact_via_ws.status_code == 200, artifact_via_ws.text
    artifact_info = artifact_via_ws.json()
    assert artifact_info['scope'] == 'artifact' and artifact_info['readonly'] is True
    assert artifact_info['workspace_dir'] == wp.ARTIFACT_WORKSPACE_TOKEN
    artifact_via_token = client.get('/api/preview/resolve', params={
        'workspace_dir': wp.ARTIFACT_WORKSPACE_TOKEN, 'path': hub.artifact_rel,
    })
    assert artifact_via_token.status_code == 200, artifact_via_token.text
    assert artifact_via_token.json()['scope'] == 'artifact'
    assert artifact_via_token.json()['readonly'] is True

    # DATA_DIR 下任意文件（数据库或普通名）均返回 403。
    for target in (hub.data_db, hub.data_plain):
        for workspace in (str(hub.ws), wp.GLOBAL_READONLY_WORKSPACE_TOKEN):
            resp = client.get('/api/preview/resolve', params={
                'workspace_dir': workspace, 'path': str(target),
            })
            assert resp.status_code == 403, (target, workspace, resp.text)
            for endpoint in ('/api/preview/file', '/api/preview/stat', '/api/preview/raw'):
                denied = client.get(endpoint, params={
                    'workspace': workspace, 'path': str(target),
                })
                assert denied.status_code == 403, (endpoint, target, workspace, denied.text)
        with pytest.raises(PermissionError):
            wp.resolve_global_readonly_file(str(target))

    # 系统敏感根（/etc、/proc、/root）即使目标不存在也直接 403。
    for raw in ('/etc/passwd', '/proc/self/environ', '/root/test.txt'):
        for workspace in (str(hub.ws), wp.GLOBAL_READONLY_WORKSPACE_TOKEN):
            resp = client.get('/api/preview/resolve', params={
                'workspace_dir': workspace, 'path': raw,
            })
            assert resp.status_code == 403, (raw, workspace, resp.text)
        denied_file = client.get('/api/preview/file', params={
            'workspace': wp.GLOBAL_READONLY_WORKSPACE_TOKEN, 'path': raw,
        })
        assert denied_file.status_code == 403, (raw, denied_file.text)
        with pytest.raises(PermissionError):
            wp.resolve_global_readonly_file(raw)


def test_preview_routes_global_readonly_blacklist_sensitive_parts_and_names(preview_hub):
    """任意层级敏感目录段与敏感文件名/前缀/后缀/关键词一律 403 / PermissionError。"""
    hub = preview_hub
    client = hub.client
    base = hub.outside_dir

    # 任意层级敏感目录段：存在与不存在的目标都按路径段直接拒绝。
    for part in ('.ssh', '.git', '.codex', '.gemini', '.claude', '.aws', '.engine-accounts'):
        target = _write(base / part / 'notes.txt', 'x')
        resp = client.get('/api/preview/resolve', params={
            'workspace_dir': str(hub.ws), 'path': str(target),
        })
        assert resp.status_code == 403, (part, resp.text)
        missing = base / part / 'missing.txt'
        resp_missing = client.get('/api/preview/resolve', params={
            'workspace_dir': str(hub.ws), 'path': str(missing),
        })
        assert resp_missing.status_code == 403, (part, resp_missing.text)
        with pytest.raises(PermissionError):
            wp.resolve_global_readonly_file(str(target))
        with pytest.raises(PermissionError):
            wp.resolve_preview_location(str(hub.ws), str(target), [{'path': str(hub.ws)}])

    # 敏感文件名 / 前缀 / 后缀 / 关键词矩阵。
    sensitive_names = (
        '.env', '.env.production', 'id_rsa', 'tls.key', 'cert.pem',
        'panel.db', 'cache.sqlite3', 'data.db-wal', 'my_secret_note.md',
        'api_key.json', 'credentials.json',
    )
    for name in sensitive_names:
        target = _write(base / name, 'sensitive')
        resp = client.get('/api/preview/resolve', params={
            'workspace_dir': str(hub.ws), 'path': str(target),
        })
        assert resp.status_code == 403, (name, resp.text)
        denied_file = client.get('/api/preview/file', params={
            'workspace': wp.GLOBAL_READONLY_WORKSPACE_TOKEN, 'path': str(target),
        })
        assert denied_file.status_code == 403, (name, denied_file.text)
        with pytest.raises(PermissionError):
            wp.resolve_global_readonly_file(str(target))
        with pytest.raises(PermissionError):
            wp.resolve_preview_location(
                wp.GLOBAL_READONLY_WORKSPACE_TOKEN, str(target), [],
            )


def test_preview_routes_global_readonly_symlink_escape_and_errors(preview_hub):
    """软链逃逸到敏感文件/数据目录/工作区外一律 403；目录 400、缺失 404。"""
    hub = preview_hub
    client = hub.client
    allowed = [{'path': str(hub.ws)}]

    # 工作区外普通名字软链指向 .env 或 DATA_DIR 文件：按真实目标拒绝。
    env_target = _write(hub.outside_dir / '.env', 'SECRET=1')
    env_alias = hub.outside_dir / 'alias.txt'
    os.symlink(env_target, env_alias)
    data_alias = hub.outside_dir / 'dbalias.txt'
    os.symlink(hub.data_plain, data_alias)
    for link in (env_alias, data_alias):
        resp = client.get('/api/preview/resolve', params={
            'workspace_dir': str(hub.ws), 'path': str(link),
        })
        assert resp.status_code == 403, (link, resp.text)
        for endpoint in ('/api/preview/file', '/api/preview/stat', '/api/preview/raw'):
            denied = client.get(endpoint, params={
                'workspace': wp.GLOBAL_READONLY_WORKSPACE_TOKEN, 'path': str(link),
            })
            assert denied.status_code == 403, (endpoint, link, denied.text)
        with pytest.raises(PermissionError):
            wp.resolve_global_readonly_file(str(link))

    # 已授权工作区内软链指向工作区外文件：相对路径与绝对路径均 403。
    ws_escape = hub.ws / 'escape_outside.py'
    os.symlink(hub.global_code, ws_escape)
    for raw in ('escape_outside.py', str(ws_escape)):
        resp = client.get('/api/preview/resolve', params={
            'workspace_dir': str(hub.ws), 'path': raw,
        })
        assert resp.status_code == 403, (raw, resp.text)
        with pytest.raises(PermissionError):
            wp.resolve_preview_location(str(hub.ws), raw, allowed)
    # 绝对路径进入 /api/preview/file 时同样按软链逃逸直接 403。
    denied_abs_file = client.get('/api/preview/file', params={
        'workspace': str(hub.ws), 'path': str(ws_escape),
    })
    assert denied_abs_file.status_code == 403, denied_abs_file.text

    # 目录目标返回 400（含明确中文提示），文件读取接口同样 400。
    for workspace, path in (
        (str(hub.ws), str(hub.outside_dir)),
        (wp.GLOBAL_READONLY_WORKSPACE_TOKEN, str(hub.global_subdir)),
    ):
        directory = client.get('/api/preview/resolve', params={
            'workspace_dir': workspace, 'path': path,
        })
        assert directory.status_code == 400, (workspace, path, directory.text)
        assert '目录' in directory.json()['detail']
        directory_file = client.get('/api/preview/file', params={
            'workspace': workspace, 'path': path,
        })
        assert directory_file.status_code == 400, (workspace, path, directory_file.text)

    # 不存在的非敏感路径返回 404。
    missing = hub.outside_dir / 'missing.txt'
    for workspace in (str(hub.ws), wp.GLOBAL_READONLY_WORKSPACE_TOKEN):
        resp = client.get('/api/preview/resolve', params={
            'workspace_dir': workspace, 'path': str(missing),
        })
        assert resp.status_code == 404, (workspace, resp.text)
        for endpoint in ('/api/preview/file', '/api/preview/stat', '/api/preview/raw'):
            denied = client.get(endpoint, params={
                'workspace': workspace, 'path': str(missing),
            })
            assert denied.status_code == 404, (endpoint, workspace, denied.text)
    with pytest.raises(FileNotFoundError):
        wp.resolve_global_readonly_file(str(missing))
