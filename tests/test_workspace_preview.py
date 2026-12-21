"""workspace_preview 模块紧凑测试：全程使用 tmp_path 隔离。"""
import os
import subprocess
import time
from pathlib import Path

import pytest

from modules import workspace_preview as wp


@pytest.fixture
def ws(tmp_path):
    """注册到 allowed_workspaces 的临时工作区。"""
    root = tmp_path / 'ws'
    root.mkdir()
    allowed = [{'path': str(root)}]
    return root, allowed


def test_reject_traversal_and_denied_parts(ws):
    root, allowed = ws
    for bad in ('../a.txt', 'a/../../b', '.ssh/id_rsa', '.git/config'):
        with pytest.raises(ValueError):
            wp.resolve_preview_target(str(root), bad, allowed)
    # 工作区外系统敏感根走全局只读黑名单，按越权拒绝。
    with pytest.raises(PermissionError):
        wp.resolve_preview_target(str(root), '/etc/passwd', allowed)


def test_reject_symlink_escape(ws):
    root, allowed = ws
    outside = root.parent / 'outside.txt'
    outside.write_text('x')
    link = root / 'link.txt'
    os.symlink(outside, link)
    with pytest.raises(ValueError):
        wp.read_preview_file(str(root), 'link.txt', allowed)


@pytest.mark.parametrize('name', ['.env', 'secret.key', 'id_rsa', 'credentials.json'])
def test_reject_sensitive_files(ws, name):
    root, allowed = ws
    (root / name).write_text('x')
    with pytest.raises(ValueError):
        wp.read_preview_file(str(root), name, allowed)


def test_classify_preview_kind():
    assert wp.classify_preview_kind(Path('a.py')) == ('code', 'python')
    assert wp.classify_preview_kind(Path('a.md')) == ('markdown', 'markdown')
    assert wp.classify_preview_kind(Path('a.csv')) == ('csv', 'csv')
    assert wp.classify_preview_kind(Path('a.docx')) == ('office', 'docx')
    assert wp.classify_preview_kind(Path('a.pdf')) == ('pdf', 'pdf')
    assert wp.classify_preview_kind(Path('Dockerfile')) == ('code', 'dockerfile')
    assert wp.classify_preview_kind(Path('a.png')) == ('image', 'png')
    assert wp.classify_preview_kind(Path('a.bin')) == ('binary', '')


def test_list_workspace_tree(ws):
    root, allowed = ws
    (root / 'a.py').write_text('print(1)')
    (root / '.env').write_text('S=1')
    sub = root / 'sub'
    sub.mkdir()
    (sub / 'b.md').write_text('# hi')
    (root / 'node_modules').mkdir()
    (root / 'node_modules' / 'junk.js').write_text('x')
    tree = wp.list_workspace_tree(str(root), allowed, max_depth=3)
    names = [n['name'] for n in tree['nodes']]
    assert 'a.py' in names and 'sub' in names
    assert '.env' not in names and 'node_modules' not in names
    sub_node = next(n for n in tree['nodes'] if n['name'] == 'sub')
    assert sub_node['children'][0]['name'] == 'b.md'
    # 深度为 0 时目录 children 为 None
    shallow = wp.list_workspace_tree(str(root), allowed, max_depth=0)
    sub_shallow = next(n for n in shallow['nodes'] if n['name'] == 'sub')
    assert sub_shallow['children'] is None


def test_read_preview_text_and_csv(ws):
    root, allowed = ws
    (root / 'a.txt').write_text('hello\nworld\n')
    res = wp.read_preview_file(str(root), 'a.txt', allowed)
    assert res['content'] == 'hello\nworld\n'
    assert res['truncated'] is False and res['line_count'] == 2
    (root / 'd.csv').write_text('name,age\na,1\nb,2\n')
    csv_res = wp.read_preview_file(str(root), 'd.csv', allowed)
    assert csv_res['csv_header'] == ['name', 'age']
    assert csv_res['csv_rows'] == [['a', '1'], ['b', '2']]
    (root / 'img.png').write_bytes(b'\x89PNG')
    bin_res = wp.read_preview_file(str(root), 'img.png', allowed)
    assert bin_res['content'] is None and bin_res['kind'] == 'image'


def test_save_and_mtime_conflict(ws):
    root, allowed = ws
    f = root / 'note.md'
    f.write_text('v1')
    mtime = f.stat().st_mtime_ns
    saved = wp.save_preview_file(str(root), 'note.md', 'v2', allowed,
                                 expected_mtime_ns=mtime)
    assert f.read_text() == 'v2'
    assert saved['mtime_ns'] == f.stat().st_mtime_ns
    # 用不一致的 expected_mtime_ns 保存应抛冲突（不依赖文件系统时间粒度）
    with pytest.raises(FileExistsError):
        wp.save_preview_file(str(root), 'note.md', 'v3', allowed,
                             expected_mtime_ns=mtime - 1)
    assert f.read_text() == 'v2'
    # 非文本类型拒绝保存
    (root / 'img.png').write_bytes(b'\x89PNG')
    with pytest.raises(ValueError):
        wp.save_preview_file(str(root), 'img.png', 'x', allowed)


def test_render_office_to_pdf_cache(ws, tmp_path, monkeypatch):
    root, allowed = ws
    doc = root / 'a.docx'
    doc.write_bytes(b'fake-docx')
    cache_dir = tmp_path / 'cache'
    calls = []

    def fake_run(command, **kwargs):
        calls.append(command)
        out_dir = Path(command[command.index('--outdir') + 1])
        (out_dir / 'a.pdf').write_bytes(b'%PDF-fake')
        return subprocess.CompletedProcess(command, 0, b'', b'')

    monkeypatch.setattr(wp.subprocess, 'run', fake_run)
    monkeypatch.setattr(wp, '_find_soffice', lambda: Path('/usr/bin/soffice'))
    first = wp.render_office_to_pdf(str(root), 'a.docx', allowed, cache_dir=cache_dir)
    assert first.read_bytes() == b'%PDF-fake'
    assert len(calls) == 1
    # 第二次命中缓存，不再调用 soffice
    second = wp.render_office_to_pdf(str(root), 'a.docx', allowed, cache_dir=cache_dir)
    assert second == first and len(calls) == 1
    # 缓存清理：超过 CACHE_MAX_FILES 的旧 PDF 被删除
    monkeypatch.setattr(wp, 'CACHE_MAX_FILES', 2)
    for i in range(3):
        stale = cache_dir / f'stale{i}.pdf'
        stale.write_bytes(b'p')
        stale_time = time.time() - (10 - i)
        os.utime(stale, (stale_time, stale_time))
    wp._prune_cache(cache_dir)
    pdfs = sorted(p.name for p in cache_dir.glob('*.pdf'))
    assert len(pdfs) <= 2


def _git(cwd, *args):
    env = {'PATH': os.defpath, 'HOME': '/nonexistent', 'LC_ALL': 'C',
           'GIT_CONFIG_NOSYSTEM': '1'}
    subprocess.run(['git', '-C', str(cwd), *args], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)


def test_git_history_and_revision(ws):
    root, allowed = ws
    f = root / 'a.py'
    f.write_text('v1\n')
    _git(root, 'init', '-q')
    _git(root, 'config', 'user.email', 't@t')
    _git(root, 'config', 'user.name', 't')
    _git(root, 'add', 'a.py')
    _git(root, 'commit', '-qm', 'first')
    f.write_text('v2\n')
    _git(root, 'add', 'a.py')
    _git(root, 'commit', '-qm', 'second')
    hist = wp.list_file_git_history(str(root), 'a.py', allowed)
    assert hist['count'] == 2
    assert hist['commits'][0]['subject'] == 'second'
    rev = wp.read_file_git_revision(str(root), 'a.py', 'HEAD~1', allowed)
    assert rev['content'] == 'v1\n'
    assert rev['is_binary'] is False
    assert '+v2' in rev['diff'] and '-v1' in rev['diff']
    # 非法 rev 拒绝
    with pytest.raises(ValueError):
        wp.read_file_git_revision(str(root), 'a.py', '-rf', allowed)
    with pytest.raises(ValueError):
        wp.read_file_git_revision(str(root), 'a.py', 'HEAD;rm', allowed)


def test_get_office_tools_status(monkeypatch, tmp_path):
    monkeypatch.setattr(wp, '_TOOLS_CACHE', {'at': 0.0, 'value': None})
    monkeypatch.delenv('HUB_OFFICECLI_BIN', raising=False)
    monkeypatch.delenv('HUB_SOFFICE_BIN', raising=False)
    fake_bin = tmp_path / 'fakebin'
    fake_bin.mkdir()
    cli = fake_bin / 'officecli'
    cli.write_text('#!/bin/sh\necho "officecli 1.0"\n')
    cli.chmod(0o755)
    monkeypatch.setattr(wp, 'APP_ROOT', tmp_path)
    (tmp_path / 'bin').mkdir()
    cli_app = tmp_path / 'bin' / 'officecli'
    cli_app.write_text('#!/bin/sh\necho "officecli app 2.0"\n')
    cli_app.chmod(0o755)
    monkeypatch.setattr(wp, 'SOFFICE_PATH', fake_bin / 'soffice')
    monkeypatch.setattr(wp.shutil, 'which', lambda name: None)
    status = wp.get_office_tools_status()
    assert status['officecli']['available'] is True
    assert status['officecli']['source'] == 'app'
    assert status['officecli']['version'].startswith('officecli app')
    assert status['soffice']['available'] is False
    assert status['pdf_ready'] is False
    assert status['ok'] is True
    # 缓存路径：60 秒内重复调用返回缓存副本
    again = wp.get_office_tools_status()
    assert again == status


def test_find_soffice_env_and_libreoffice_fallback(tmp_path, monkeypatch):
    env_bin = tmp_path / 'env-soffice'
    env_bin.write_text('#!/bin/sh\necho soffice-env\n')
    env_bin.chmod(0o755)
    monkeypatch.setenv('HUB_SOFFICE_BIN', str(env_bin))
    monkeypatch.setattr(wp, 'SOFFICE_PATH', tmp_path / 'missing-soffice')
    monkeypatch.setattr(wp.shutil, 'which', lambda name: pytest.fail('环境变量命中时不应再探测 PATH'))
    assert wp._find_soffice() == env_bin

    monkeypatch.delenv('HUB_SOFFICE_BIN')
    libreoffice = tmp_path / 'libreoffice'
    monkeypatch.setattr(wp.shutil, 'which',
                        lambda name: str(libreoffice) if name == 'libreoffice' else None)
    assert wp._find_soffice() == libreoffice


def test_probe_tools_env_and_libreoffice_fallback(tmp_path, monkeypatch):
    cli = tmp_path / 'env-officecli'
    cli.write_text('#!/bin/sh\necho officecli-env\n')
    cli.chmod(0o755)
    soffice = tmp_path / 'env-soffice'
    soffice.write_text('#!/bin/sh\necho soffice-env\n')
    soffice.chmod(0o755)
    monkeypatch.setenv('HUB_OFFICECLI_BIN', str(cli))
    monkeypatch.setenv('HUB_SOFFICE_BIN', str(soffice))
    monkeypatch.setattr(wp, 'APP_ROOT', tmp_path / 'app')
    monkeypatch.setattr(wp, 'SOFFICE_PATH', tmp_path / 'missing-soffice')
    monkeypatch.setattr(wp.shutil, 'which', lambda name: pytest.fail('环境变量命中时不应再探测 PATH'))
    status = wp._probe_tools()
    assert status['officecli']['source'] == 'env' and status['officecli']['path'] == str(cli)
    assert status['soffice']['source'] == 'env' and status['soffice']['path'] == str(soffice)

    monkeypatch.delenv('HUB_OFFICECLI_BIN')
    monkeypatch.delenv('HUB_SOFFICE_BIN')
    libreoffice = tmp_path / 'libreoffice'
    monkeypatch.setattr(wp.shutil, 'which',
                        lambda name: str(libreoffice) if name == 'libreoffice' else None)
    status = wp._probe_tools()
    assert status['officecli']['available'] is False
    assert status['soffice']['available'] is True
    assert status['soffice']['source'] == 'path' and status['soffice']['path'] == str(libreoffice)
