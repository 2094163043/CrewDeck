"""官方 ACP Registry 离线快照与纯解析函数的契约测试。"""
from __future__ import annotations

from copy import deepcopy

import pytest

from modules import acp_registry_snapshot as snapshot


def _payload(*agents: dict) -> dict:
    """构造最小合法 Registry 载荷。"""
    return {'version': '1.0.0', 'agents': list(agents)}


@pytest.fixture
def normalized() -> dict:
    """全量解析内置快照，固定使用 Linux ARM64 宿主目标。"""
    return snapshot.normalize_registry_payload(
        _payload(*deepcopy(snapshot.ACP_REGISTRY_BUILTIN_AGENTS)),
        host_target='linux-aarch64',
    )


def test_builtin_snapshot_is_complete_and_slim():
    """内置 47 项官方数据保留必要摘要，不含图标、下载归档与哈希。"""
    assert snapshot.ACP_REGISTRY_URL == 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'
    assert snapshot.ACP_REGISTRY_SNAPSHOT_VERSION == '1.0.0'
    assert snapshot.ACP_REGISTRY_SNAPSHOT_AT.endswith('UTC+8')
    assert isinstance(snapshot.ACP_REGISTRY_BUILTIN_AGENTS, tuple)
    assert len(snapshot.ACP_REGISTRY_BUILTIN_AGENTS) == 47
    ids = [item['id'] for item in snapshot.ACP_REGISTRY_BUILTIN_AGENTS]
    assert len(ids) == len(set(ids))
    required = {'id', 'name', 'version', 'description', 'repository', 'website', 'authors', 'distribution'}
    for item in snapshot.ACP_REGISTRY_BUILTIN_AGENTS:
        assert required <= item.keys()
        assert set(item['distribution']) <= {'npx', 'uvx', 'binary'}
        for kind, config in item['distribution'].items():
            if kind == 'binary':
                for platform_config in config.values():
                    assert set(platform_config) <= {'cmd', 'args', 'env'}
            else:
                assert set(config) <= {'package', 'args', 'env'}


def test_full_snapshot_counts_and_unique_extensions(normalized):
    """核心去重及旧 ID 过滤后恰好得到 36 个扩展 ACP 代理。"""
    assert normalized['version'] == '1.0.0'
    assert normalized['total_raw'] == 47
    assert len(normalized['entries']) == 36
    assert sum(item['arm64_compatible'] for item in normalized['entries']) == 34
    ids = [item['cli_id'] for item in normalized['entries']]
    assert len(ids) == len(set(ids))
    assert 'opencode' in ids
    assert 'opencode-v2' not in ids


def test_core_engine_map_is_exact_and_not_duplicated(normalized):
    """九个核心引擎映射完整，Kimi 两个官方 ID 合并且不进入扩展列表。"""
    assert normalized['core_map'] == {
        'agy': ['antigravity-acp'],
        'claude': ['claude-acp'],
        'codex': ['codex-acp'],
        'droid': ['factory-droid'],
        'kimi': ['kimi', 'kimi-code'],
        'glm': ['glm-acp-agent'],
        'workbuddy': ['codebuddy-code'],
        'muse': ['muse-code'],
        'pi': ['pi-acp'],
    }
    extension_ids = {item['cli_id'] for item in normalized['entries']}
    assert not extension_ids & set(normalized['core_map'])
    for item in normalized['entries']:
        assert item['core_engine_id'] == ''
        assert item['skipped_legacy'] is False


def test_existing_cli_aliases_are_preserved(normalized):
    """外部 CLI ID 与既有配置对齐，不产生重复代理。"""
    entries = {item['registry_id']: item for item in normalized['entries']}
    expected = {
        'qwen-code': 'qwen',
        'cursor': 'cursor-agent',
        'github-copilot-cli': 'copilot',
        'mistral-vibe': 'vibe',
        'amp-acp': 'amp',
    }
    assert snapshot.ACP_EXISTING_CLI_ID_MAP == expected
    for registry_id, cli_id in expected.items():
        assert entries[registry_id]['cli_id'] == cli_id


@pytest.mark.parametrize(
    ('registry_id', 'cli_id', 'binaries', 'acp_args', 'distribution_kind', 'hint_fragment'),
    [
        ('gemini', 'gemini', ['gemini'], ['--acp'], 'npx', 'npm install -g @google/gemini-cli'),
        ('cursor', 'cursor-agent', ['cursor-agent'], ['acp'], 'binary', '手动下载'),
        ('github-copilot-cli', 'copilot', ['copilot'], ['--acp'], 'npx', 'npm install -g @github/copilot'),
        ('opencode', 'opencode', ['opencode'], ['acp'], 'binary', 'Releases'),
        ('qwen-code', 'qwen', ['qwen'], ['--acp', '--experimental-skills'], 'npx', 'npm install -g @qwen-code/qwen-code'),
        ('grok-build', 'grok-build', ['grok'], ['agent', 'stdio'], 'npx', 'npm install -g @xai-official/grok'),
        ('cline', 'cline', ['cline'], ['--acp'], 'npx', 'npm install -g cline'),
        ('goose', 'goose', ['goose'], ['acp'], 'binary', 'Releases'),
        ('auggie', 'auggie', ['auggie'], ['--acp'], 'npx', 'npm install -g @augmentcode/auggie'),
        ('qoder', 'qoder', ['qodercli', 'qoder'], ['--acp'], 'npx', 'npm install -g @qoder-ai/qodercli'),
        ('mistral-vibe', 'vibe', ['vibe-acp', 'vibe'], [], 'binary', 'Releases'),
        ('amp-acp', 'amp', ['amp-acp', 'amp'], [], 'binary', 'Releases'),
        ('devin', 'devin', ['devin'], ['acp'], 'binary', 'Releases'),
        ('kiro', 'kiro', ['kiro-cli', 'kiro'], ['acp'], 'binary', 'Releases'),
    ],
)
def test_mainstream_extensions_contract(
    normalized, registry_id, cli_id, binaries, acp_args, distribution_kind, hint_fragment,
):
    """主流扩展代理的 ID、命令候选、ACP 参数、安装提示和 ARM64 支持均准确。"""
    item = next(entry for entry in normalized['entries'] if entry['registry_id'] == registry_id)
    assert item['cli_id'] == cli_id
    assert item['binaries'] == binaries
    assert item['acp_args'] == acp_args
    assert item['distribution_kind'] == distribution_kind
    assert hint_fragment in item['install_hint']
    assert item['arm64_compatible'] is True
    assert item['host_compatible'] is True


@pytest.mark.parametrize(
    ('registry_id', 'expected_args', 'expected_env'),
    [
        ('harn', ['serve', 'acp'], {}),
        ('junie', ['--acp=true'], {}),
        ('kimchi', ['--mode', 'acp'], {}),
        ('cortex-code', ['acp', 'serve'], {}),
        ('auggie', ['--acp'], {'AUGMENT_DISABLE_AUTO_UPDATE': '1'}),
        ('vtcode', ['acp'], {'VT_ACP_ENABLED': '1', 'VT_ACP_ZED_ENABLED': '1'}),
    ],
)
def test_exact_args_and_safe_env(normalized, registry_id, expected_args, expected_env):
    """保留官方精确参数与安全字符串环境变量。"""
    item = next(entry for entry in normalized['entries'] if entry['registry_id'] == registry_id)
    assert item['acp_args'] == expected_args
    assert item['acp_env'] == expected_env


@pytest.mark.parametrize('registry_id', ['corust-agent', 'vtcode'])
def test_binary_without_linux_arm64_is_incompatible(normalized, registry_id):
    """Corust 与 VT Code 缺少 Linux ARM64 产物，兼容标记必须为假。"""
    item = next(entry for entry in normalized['entries'] if entry['registry_id'] == registry_id)
    assert item['distribution_kind'] == 'binary'
    assert item['arm64_compatible'] is False
    assert item['host_compatible'] is False
    x86 = snapshot.normalize_registry_payload(
        _payload(*snapshot.ACP_REGISTRY_BUILTIN_AGENTS), host_target='linux-x86_64',
    )
    x86_item = next(entry for entry in x86['entries'] if entry['registry_id'] == registry_id)
    assert x86_item['host_compatible'] is True
    assert x86_item['arm64_compatible'] is False


def test_uvx_and_explicit_empty_args_contract(normalized):
    """uvx 安装提示正确，显式空参数保持空列表而不擅自补 --acp。"""
    fast_agent = next(item for item in normalized['entries'] if item['registry_id'] == 'fast-agent')
    assert fast_agent['distribution_kind'] == 'uvx'
    assert fast_agent['acp_args'] == ['-x']
    assert fast_agent['acp_env'] == {'FAST_AGENT_MODEL': 'codexplan'}
    assert fast_agent['install_hint'] == '请在终端手动执行：uv tool install fast-agent-acp'
    deepagents = next(item for item in normalized['entries'] if item['registry_id'] == 'deepagents')
    assert deepagents['acp_args'] == []
    amp = next(item for item in normalized['entries'] if item['registry_id'] == 'amp-acp')
    assert amp['acp_args'] == []


@pytest.mark.parametrize(
    ('system', 'machine', 'expected'),
    [
        ('Linux', 'aarch64', 'linux-aarch64'),
        ('Linux', 'x86_64', 'linux-x86_64'),
        ('Darwin', 'arm64', 'darwin-aarch64'),
        ('Darwin', 'x86_64', 'darwin-x86_64'),
        ('Windows', 'AMD64', 'windows-x86_64'),
        ('Windows', 'ARM64', 'windows-aarch64'),
    ],
)
def test_detect_host_acp_target(monkeypatch, system, machine, expected):
    """操作系统与常见 CPU 别名归一化为官方平台目标名。"""
    monkeypatch.setattr(snapshot.platform, 'system', lambda: system)
    monkeypatch.setattr(snapshot.platform, 'machine', lambda: machine)
    assert snapshot.detect_host_acp_target() == expected


def test_musl_variant_and_host_specific_args_env():
    """musl 变体可匹配宿主目标，宿主专属参数与环境变量优先。"""
    payload = _payload({
        'id': 'test-acp',
        'name': '测试代理',
        'distribution': {'binary': {
            'linux-x86_64-musl': {
                'cmd': './dist\\test-linux-amd64.exe',
                'args': ['--mode', 'acp'],
                'env': {'HOST_TARGET': 'musl', 'SAFE_VALUE': 'yes'},
            },
            'linux-aarch64': {
                'cmd': './test',
                'args': ['acp'],
                'env': {'HOST_TARGET': 'arm64', 'UNSAFE_VALUE': 1, 'BAD-KEY': 'x'},
            },
        }},
    })
    result = snapshot.normalize_registry_payload(payload, host_target='linux-x86_64')
    item = result['entries'][0]
    assert item['host_compatible'] is True
    assert item['binaries'] == ['test']
    assert item['acp_args'] == ['--mode', 'acp']
    assert item['acp_env'] == {'HOST_TARGET': 'musl', 'SAFE_VALUE': 'yes'}
    assert item['arm64_compatible'] is True


@pytest.mark.parametrize(
    'payload',
    [None, [], 'invalid', {}, {'version': '1.0.0'}, {'agents': None}, {'agents': {}}, {'agents': ()}],
)
def test_invalid_payload_raises_value_error(payload):
    """非法或空顶层结构统一抛出 ValueError。"""
    with pytest.raises(ValueError):
        snapshot.normalize_registry_payload(payload)


def test_bad_entries_are_skipped_and_duplicates_are_removed():
    """单条坏数据被跳过，核心重复项与 opencode-v2 不影响有效代理。"""
    valid = {'id': 'good-acp', 'name': 'Good', 'distribution': {'npx': {'package': 'good@1.0.0'}}}
    payload = _payload(
        None,
        'bad',
        {},
        {'id': '../bad'},
        {'id': 'UPPER'},
        {'id': 'claude-acp', 'distribution': {'npx': {'package': 'claude@1'}}},
        {'id': 'claude-acp', 'distribution': {'npx': {'package': 'claude@1'}}},
        {'id': 'opencode-v2'},
        {'id': 'opencode'},
        {'id': 'qwen-code'},
        {'id': 'qwen'},
        valid,
        deepcopy(valid),
    )
    result = snapshot.normalize_registry_payload(payload, host_target='linux-aarch64')
    assert result['total_raw'] == 13
    assert result['core_map'] == {'claude': ['claude-acp']}
    assert [item['registry_id'] for item in result['entries']] == ['opencode', 'qwen-code', 'good-acp']


def test_empty_agents_is_valid_and_parser_does_not_mutate_input(normalized):
    """空 agents 返回空结果，解析过程不修改调用方数据。"""
    empty = snapshot.normalize_registry_payload({'version': '1.0.0', 'agents': []})
    assert empty == {'version': '1.0.0', 'total_raw': 0, 'core_map': {}, 'entries': []}
    payload = _payload(*deepcopy(snapshot.ACP_REGISTRY_BUILTIN_AGENTS))
    before = deepcopy(payload)
    result = snapshot.normalize_registry_payload(payload, host_target='linux-aarch64')
    assert payload == before
    assert result == normalized


def test_all_extension_fields_are_well_formed(normalized):
    """所有扩展条目字段完整、ID 合法且安装提示不夹带自动执行代码。"""
    for item in normalized['entries']:
        assert set(item) == {
            'cli_id', 'registry_id', 'name', 'vendor', 'version', 'description',
            'homepage', 'repository', 'core_engine_id', 'skipped_legacy',
            'distribution_kind', 'arm64_compatible', 'host_compatible',
            'binaries', 'acp_args', 'acp_env', 'install_hint',
        }
        assert item['cli_id']
        assert item['name'] and item['vendor'] and item['version']
        assert item['homepage'].startswith('https://')
        assert item['distribution_kind'] in {'npx', 'uvx', 'binary'}
        assert isinstance(item['binaries'], list) and item['binaries']
        assert isinstance(item['acp_args'], list)
        assert isinstance(item['acp_env'], dict)
        assert item['install_hint']
        assert 'subprocess' not in item['install_hint']
        assert 'eval(' not in item['install_hint']
