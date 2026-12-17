#!/usr/bin/env python3
"""开源发布隐私与凭据防漏审计脚本。

扫描仓库内文本文件中的个人主目录、固定默认口令、私网/公网实例 IP、
固定 Tailscale ULA、私有出口 ID、业务私域与生产绝对路径。
兼容标识（如 TAILAI_*、X-TailAI-*、dev.tailai.client、tailai-hub-engine）
不属于隐私命中；审计脚本自身的规则字面量也不参与扫描。

支持行内 `# privacy-audit: ignore` 或 `// privacy-audit: ignore` 豁免显式样例行。
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import re
import sys
from pathlib import Path
from typing import Any

# 默认跳过的运行态、缓存、凭据与备份目录。
DEFAULT_SKIP_DIRS: frozenset[str] = frozenset({
    '.git', '__pycache__', '.venv', 'venv', 'node_modules',
    'data', 'backups', 'logs', 'runtime', 'workspaces', 'home', 'local-title',
    'dist', 'build', 'target', '.pytest_cache', '.mypy_cache', '.ruff_cache',
})

# 默认检查的文本文件后缀（空后缀用于无扩展名脚本与 .env）。
TEXT_SUFFIXES: frozenset[str] = frozenset({
    '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
    '.css', '.html', '.svg', '.md', '.txt', '.json',
    '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf',
    '.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat',
    '.rs', '.kt', '.swift', '.ets', '.gradle', '.xml', '.service', '.env', '.example', '',
})

# 允许出现在文档与示例里的占位用户名；旧品牌兼容名不属于用户名白名单。
_SAFE_USER_NAMES = (
    r'(?:<user>|user|username|yourname|your-name|your-user|runneradmin|runner|'
    r'default|public|alice|bob|example|demo|crewdeck|ubuntu|root)'
)

_INLINE_IGNORE_RE = re.compile(r'(?:#|//)\s*privacy-audit:\s*ignore\b', re.I)
_AUDIT_SCRIPT_PATH = Path(__file__).resolve()

# 所有模式均在运行时构造，避免审计脚本自身携带真实凭据或私网实例。
BUILTIN_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        'personal_macos_home',
        re.compile(rf'/Users/(?!{_SAFE_USER_NAMES}/)[A-Za-z0-9._-]+/'),
    ),
    (
        'personal_linux_home',
        re.compile(rf'/home/(?!{_SAFE_USER_NAMES}/)[A-Za-z0-9._-]+/', re.I),
    ),
    (
        'personal_windows_home',
        re.compile(
            rf'\b[A-Z]:[\\/]+Users[\\/]+(?!{_SAFE_USER_NAMES}[\\/])[^\\/\r\n"\'<>` ]+[\\/]',
            re.I,
        ),
    ),
    (
        'personal_root_home',
        re.compile(r'(?<![\w])/root/(?!\.docker\.json)'),
    ),
    (
        'hardcoded_runner_user',
        re.compile(
            r'\bgetpwnam\(\s*["\']tailai["\']|'
            r'\bDEFAULT_RUNNER_USER\s*=\s*["\']tailai["\']',
            re.I,
        ),
    ),
    (
        'github_pat',
        re.compile(r'\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b'),
    ),
    (
        'api_secret_key',
        re.compile(r'\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,})\b'),
    ),
    (
        'private_key_header',
        re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----'),
    ),
    (
        'fixed_default_secret',
        re.compile(
            r'\b[A-Z][A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN)\s*=\s*'
            r'(?:os\.environ\.get\([^)]*,\s*)?["\'][^"\']+["\']',
        ),
    ),
    (
        'known_default_password',
        re.compile(r'\btailhub\b', re.I),
    ),
    (
        'tailscale_instance_ip',
        re.compile(
            r'\b100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.'
            r'(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\b'
        ),
    ),
    (
        'fixed_ula_network',
        re.compile(r'\bfd[0-9a-f]{2}:[0-9a-f:]+/\d+\b', re.I),
    ),
    (
        'private_host_ipv4',
        re.compile(
            r'\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|'
            r'192\.168\.\d{1,3}\.\d{1,3}|'
            r'172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b(?!/\d)'
        ),
    ),
    (
        'known_public_endpoint_ip',
        re.compile(
            r'\b(?:213\.35\.112\.142|154\.51\.40\.186|38\.65\.90\.43|'
            r'154\.26\.239\.24|100\.94\.40\.71|100\.100\.115\.23|'
            r'100\.126\.235\.45|100\.125\.47\.79)\b'
        ),
    ),
    (
        'private_exit_id',
        re.compile(r'\b(?:oracle_sg|vmrack(?:_us|_l3)?|jiaren(?:_us)?|jiaguwen|home_att)\b', re.I),
    ),
    (
        'private_service_name',
        re.compile(r'\b(?:oracle-caddy|npu365-[A-Za-z0-9_-]*|schematic-review-[A-Za-z0-9_-]*)\b', re.I),
    ),
    (
        'private_business_domain',
        re.compile(r'\b(?:npu365\.com|air-outer\.com|aiii\.fun)\b', re.I),
    ),
    (
        'production_absolute_path',
        re.compile(
            r'(?:/data/apps/(?:crewdeck-hub|tail-ai-hub|npu365-panel)|'
            r'/opt/schematic-review-next)(?:/|\b)',
            re.I,
        ),
    ),
)

# 仅放行文档中的标准网段/广播写法，不放行具体实例地址。
_ALLOWED_TAILSCALE_DOC_IPS: frozenset[str] = frozenset({
    '100.64.0.0', '100.127.255.255',
})
_ALLOWED_ULA_DOC_NETWORKS: frozenset[str] = frozenset({'fd00::/8'})


def _should_skip(rel_path: Path, skip_dirs: frozenset[str], ignore_globs: tuple[str, ...]) -> bool:
    """判断相对路径是否落在跳过目录或用户自定义忽略通配符内。"""
    if any(part in skip_dirs for part in rel_path.parts):
        return True
    rel_posix = rel_path.as_posix()
    for pattern in ignore_globs:
        if fnmatch.fnmatch(rel_posix, pattern) or fnmatch.fnmatch(rel_path.name, pattern):
            return True
    return False


def scan_directory(
    root: Path,
    *,
    forbid_patterns: tuple[str, ...] | list[str] = (),
    ignore_globs: tuple[str, ...] | list[str] = (),
    skip_dirs: frozenset[str] = DEFAULT_SKIP_DIRS,
    max_file_bytes: int = 2 * 1024 * 1024,
) -> dict[str, Any]:
    """扫描指定目录下的文本文件，返回结构化审计结果。"""
    root_path = Path(root).resolve()
    rules: list[tuple[str, re.Pattern[str]]] = list(BUILTIN_RULES)
    for idx, expr in enumerate(forbid_patterns):
        text_expr = str(expr or '').strip()
        if text_expr:
            rules.append((f'custom_forbid_{idx + 1}', re.compile(text_expr)))

    globs = tuple(str(g).strip() for g in ignore_globs if str(g).strip())
    findings: list[dict[str, Any]] = []
    scanned = 0

    for path in sorted(root_path.rglob('*')):
        if not path.is_file():
            continue
        # 规则源码包含大量故意构造的禁止样本，不能把自身当泄露内容。
        if path.resolve() == _AUDIT_SCRIPT_PATH:
            continue
        rel = path.relative_to(root_path)
        if _should_skip(rel, skip_dirs, globs):
            continue
        if path.suffix.lower() not in TEXT_SUFFIXES:
            continue
        try:
            if path.stat().st_size > max_file_bytes:
                continue
            raw_text = path.read_text(encoding='utf-8')
        except (OSError, UnicodeDecodeError):
            continue

        scanned += 1
        rel_str = rel.as_posix()
        for line_no, line in enumerate(raw_text.splitlines(), start=1):
            if _INLINE_IGNORE_RE.search(line):
                continue
            for rule_name, pattern in rules:
                for match in pattern.finditer(line):
                    token = match.group(0)
                    if rule_name == 'tailscale_instance_ip' and token in _ALLOWED_TAILSCALE_DOC_IPS:
                        continue
                    if rule_name == 'fixed_ula_network' and token.lower() in _ALLOWED_ULA_DOC_NETWORKS:
                        continue
                    # 脱敏截取匹配片段，避免在日志中回显完整密钥。
                    excerpt = token if len(token) <= 14 else f'{token[:6]}…{token[-4:]}'
                    findings.append({
                        'file': rel_str,
                        'line': line_no,
                        'rule': rule_name,
                        'excerpt': excerpt,
                    })

    return {
        'root': str(root_path),
        'scanned': scanned,
        'findings': findings,
        'ok': len(findings) == 0,
    }


def main(argv: list[str] | None = None) -> int:
    """命令行入口：零命中返回 0，发现泄露返回 1。"""
    parser = argparse.ArgumentParser(
        description='CrewDeck 开源同步隐私与凭据防漏审计工具',
    )
    parser.add_argument('--root', default='.', help='待审计目录路径（默认当前目录）')
    parser.add_argument(
        '--forbid',
        action='append',
        default=[],
        help='追加自定义禁止正则（可多次传入，例如旧账号名或私有域名）',
    )
    parser.add_argument(
        '--ignore-glob',
        action='append',
        default=[],
        help='追加忽略文件通配符（可多次传入）',
    )
    parser.add_argument('--json', action='store_true', dest='as_json', help='以 JSON 格式输出结果')
    args = parser.parse_args(argv)

    result = scan_directory(
        Path(args.root),
        forbid_patterns=args.forbid,
        ignore_globs=args.ignore_glob,
    )

    if args.as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    elif result['ok']:
        print(f"PRIVACY AUDIT PASSED ({result['scanned']} files scanned, 0 findings).")
    else:
        print(f"PRIVACY AUDIT FAILED ({len(result['findings'])} finding(s) across {result['scanned']} files):")
        for item in result['findings']:
            print(f"  - {item['file']}:{item['line']} [{item['rule']}] -> {item['excerpt']}")

    return 0 if result['ok'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
