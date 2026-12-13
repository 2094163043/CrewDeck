"""源码级隐私回归：检测字符串拼接后可还原的 Tailscale 实例地址。"""
from __future__ import annotations

import ipaddress
import re
from pathlib import Path

_TAILSCALE_NET = ipaddress.ip_network('100.64.0.0/10')
# 测试与文档只允许使用这些合成样例；其余 100.64.0.0/10 地址都视为真实实例，源码不登记任何真实地址。
_SYNTHETIC_NET = ipaddress.ip_network('100.64.0.0/24')
_SYNTHETIC_IPS = frozenset({'100.66.77.88', '100.127.255.255'})  # privacy-audit: ignore
_SPLIT_IP = re.compile(
    r"(['\"])(100\.)\1\s*\+\s*(['\"])(\d+\.\d+\.\d+)\3"
)
_SCAN_DIRS = ('modules', 'static', 'tests', 'clients', 'docs')


def _is_real_instance(address: str) -> bool:
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return False
    return ip in _TAILSCALE_NET and ip not in _SYNTHETIC_NET and address not in _SYNTHETIC_IPS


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
                if _is_real_instance(address):
                    findings.append(f'{path.relative_to(root)}: {address}')
    assert not findings, '发现可还原的 Tailscale 实例地址：' + '; '.join(findings)
