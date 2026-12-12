"""scripts/privacy_audit.py 单元测试（全部使用 tmp_path 动态合成样例）。"""
from __future__ import annotations

import ipaddress
import json
from pathlib import Path

from scripts import privacy_audit


def test_clean_directory_passes(tmp_path: Path):
    """常规文档与占位路径、Tailscale 网段说明应零命中通过。"""
    (tmp_path / 'README.md').write_text(
        '\n'.join([
            'Connect via Tailscale 100.64.0.0/10 private range.',
            'Example paths: /Users/<user>/project, /home/ubuntu/app, C:\\Users\\YourName\\work\\',
            'Boundary note: 100.127.255.255 is end of CGNAT range.',
        ]),
        encoding='utf-8',
    )
    res = privacy_audit.scan_directory(tmp_path)
    assert res['ok'] is True
    assert res['scanned'] == 1
    assert res['findings'] == []


def test_detects_personal_paths_and_secrets(tmp_path: Path):
    """应检出个人主目录路径、合成密钥、私钥头与具体 Tailscale 实例 IP。"""
    fake_pat = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2'
    fake_key = 'sk-' + 'proj-' + 'Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2'
    fake_pem = '-----BEGIN ' + 'OPENSSH ' + 'PRIVATE KEY-----'
    fake_ip = str(ipaddress.IPv4Address('100.64.0.0') + 1)
    fake_win = 'C:\\Users\\' + 'AlicePersonal' + '\\Desktop\\'

    (tmp_path / 'leak.txt').write_text(
        '\n'.join([
            'mac=/Users/' + 'john_doe/dev/',
            'linux=/home/' + 'personal_dev/repo/',
            f'win={fake_win}',
            f'pat={fake_pat}',
            f'key={fake_key}',
            fake_pem,
            f'ip={fake_ip}',
        ]),
        encoding='utf-8',
    )

    res = privacy_audit.scan_directory(tmp_path)
    assert res['ok'] is False
    rules = {item['rule'] for item in res['findings']}
    assert 'personal_macos_home' in rules
    assert 'personal_linux_home' in rules
    assert 'personal_windows_home' in rules
    assert 'github_pat' in rules
    assert 'api_secret_key' in rules
    assert 'private_key_header' in rules
    assert 'tailscale_instance_ip' in rules
    # 密钥摘要应已脱敏，不回显完整串
    for item in res['findings']:
        assert fake_pat not in item['excerpt']
        assert fake_key not in item['excerpt']


def test_inline_ignore_and_skip_dirs_and_custom_forbid(tmp_path: Path, capsys):
    """行内豁免、跳过 backups/.git、ignore-glob 与自定义 forbid 均应按预期生效。"""
    fake_ip = str(ipaddress.IPv4Address('100.64.0.0') + 1)
    (tmp_path / 'doc.md').write_text(
        f'Demo host: {fake_ip}  # privacy-audit: ignore\n'
        'Legacy handle: old_private_brand_token\n',
        encoding='utf-8',
    )
    (tmp_path / 'backups').mkdir()
    (tmp_path / 'backups' / 'old.txt').write_text(f'ip={fake_ip}\n', encoding='utf-8')
    (tmp_path / 'ignored.txt').write_text('old_private_brand_token\n', encoding='utf-8')

    # 无 custom forbid 时，行内 ignore 与 backups 均放行
    code_ok = privacy_audit.main(['--root', str(tmp_path), '--json'])
    out_ok = json.loads(capsys.readouterr().out)
    assert code_ok == 0
    assert out_ok['ok'] is True

    # 启用 --forbid 并忽略 ignored.txt 时，仅 doc.md 第 2 行命中
    code_fail = privacy_audit.main([
        '--root', str(tmp_path),
        '--forbid', 'old_private_brand_token',
        '--ignore-glob', 'ignored.txt',
        '--json',
    ])
    out_fail = json.loads(capsys.readouterr().out)
    assert code_fail == 1
    assert out_fail['ok'] is False
    assert len(out_fail['findings']) == 1
    assert out_fail['findings'][0]['file'] == 'doc.md'
    assert out_fail['findings'][0]['line'] == 2
