"""源码级隐私回归：检测字符串拼接后可还原的生产私网地址。"""
from __future__ import annotations

import re
from pathlib import Path

# 仅列已知生产实例；测试使用的 100.64.0.0/10 合成样例不在此清单。
FORBIDDEN_INSTANCE_IPS = tuple(
    '.'.join(map(str, parts))
    for parts in ((100, 125, 47, 79), (100, 94, 40, 71), (100, 100, 115, 23), (100, 126, 235, 45))
)
_SPLIT_IP = re.compile(
    r"(['\"])(100\.)\1\s*\+\s*(['\"])(\d+\.\d+\.\d+)\3"
)
_SCAN_DIRS = ('modules', 'static', 'tests', 'clients', 'docs')


def test_no_restorable_private_instance_ips():
    root = Path(__file__).resolve().parents[1]
    findings = []
    for dirname in _SCAN_DIRS:
        base = root / dirname
        if not base.exists():
            continue
        for path in base.rglob('*'):
            if not path.is_file() or any(part in {'.git', 'node_modules', '__pycache__'} for part in path.parts):
                continue
            try:
                text = path.read_text(encoding='utf-8')
            except (UnicodeError, OSError):
                continue
            restored = [match.group(2) + match.group(4) for match in _SPLIT_IP.finditer(text)]
            candidates = restored + re.findall(r'\b\d{1,3}(?:\.\d{1,3}){3}\b', text)
            for address in candidates:
                if address in FORBIDDEN_INSTANCE_IPS:
                    findings.append(f'{path.relative_to(root)}: {address}')
    assert not findings, '发现可还原的生产私网地址：' + '; '.join(findings)
