"""源码级隐私回归：检测字符串拼接后可还原的 Tailscale 实例地址。"""
from __future__ import annotations

import ipaddress
import re
from pathlib import Path

from scripts import privacy_audit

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


def test_tests_directory_passes_privacy_audit():
    """测试目录本身不得携带真实凭据、私有出口、私域或生产路径。"""
    root = Path(__file__).resolve().parents[1]
    result = privacy_audit.scan_directory(root / 'tests')
    assert result['ok'] is True, result['findings']


def test_new_privacy_rules_detect_constructed_regressions(tmp_path):
    """新脱敏规则必须能检出拼接后才成立的禁用样本。"""
    samples = {
        'fixed_default_secret': 'EXIT_PROXY_' + 'SECRET = "fixed-test-value"',
        'fixed_ula_network': 'network = "fd' + '12:3456:789a::/64"',
        'private_exit_id': 'exit_id = "oracle' + '_sg"',
        'private_business_domain': 'host = "npu365' + '.com"',  # privacy-audit: ignore
        'production_absolute_path': 'path = "/data/apps/' + 'crewdeck-hub/modules/db.py"',
    }
    for rule, sample in samples.items():
        target = tmp_path / rule
        target.mkdir()
        (target / 'sample.txt').write_text(sample + '\n', encoding='utf-8')
        result = privacy_audit.scan_directory(target)
        assert result['ok'] is False, rule
        assert rule in {item['rule'] for item in result['findings']}, (rule, result)


def test_open_source_defaults_have_no_fixed_proxy_secret_or_private_exits():
    """开源默认出口保持中性，代理口令必须由环境或随机数提供。"""
    root = Path(__file__).resolve().parents[1]
    result = privacy_audit.scan_directory(root / 'modules' / 'config.py')
    assert result['ok'] is True, result['findings']
    text = (root / 'modules' / 'config.py').read_text(encoding='utf-8')
    assert 'EXIT_PROXY_SECRET = os.environ.get("HUB_EXIT_PROXY_SECRET") or secrets.token_urlsafe(32)' in text
    assert 'DEFAULT_DIRECT_EXIT_ID = "direct"' in text
    for private_id in ('oracle' + '_sg', 'vm' + 'rack' + '_us', 'ji' + 'aren' + '_us'):
        assert private_id not in text
