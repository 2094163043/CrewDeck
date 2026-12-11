"""官方 ACP Registry 的离线数据快照与纯解析函数。

数据来源为官方 CDN 的 registry/v1/latest/registry.json（Apache-2.0）。
本模块只固化精简数据并提供内存解析，不联网、不安装 CLI、不写数据库。
各代理软件自身的许可证与使用条款仍以对应项目为准。
"""
from __future__ import annotations

import platform
import re
import sys
from typing import Any

ACP_REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json'
ACP_REGISTRY_SNAPSHOT_VERSION = '1.0.0'
ACP_REGISTRY_SNAPSHOT_AT = '2026-12-11 18:27:15 UTC+8'

# 官方 Registry ID 到已有深度核心引擎 ID 的映射；旧 Kimi ID 也归入同一核心引擎。
ACP_CORE_ENGINE_MAP: dict[str, str] = {
    'antigravity-acp': 'agy',
    'claude-acp': 'claude',
    'codex-acp': 'codex',
    'factory-droid': 'droid',
    'kimi': 'kimi',
    'kimi-code': 'kimi',
    'glm-acp-agent': 'glm',
    'codebuddy-code': 'workbuddy',
    'muse-code': 'muse',
    'pi-acp': 'pi',
}
ACP_SKIP_LEGACY_IDS = frozenset({'opencode-v2'})

# 与 cli_discovery.py 的外部 CLI ID 对齐，避免旧配置出现重复代理。
ACP_EXISTING_CLI_ID_MAP: dict[str, str] = {
    'qwen-code': 'qwen',
    'cursor': 'cursor-agent',
    'github-copilot-cli': 'copilot',
    'mistral-vibe': 'vibe',
    'amp-acp': 'amp',
}

_CLI_ID_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{1,31}$')
_PACKAGE_RE = re.compile(r'^(?:@[a-z0-9._-]+/)?[a-z0-9._-]+(?:@[0-9][A-Za-z0-9.+~_-]*|==[0-9][A-Za-z0-9.+~_-]*)?$')
_ENV_KEY_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')
_PLATFORM_SUFFIX_RE = re.compile(
    r'-(?:(?:darwin|macos|osx|linux|win|windows)[-_](?:aarch64|arm64|x86_64|amd64|x64)'
    r'|(?:aarch64|arm64|x86_64|amd64|x64)[-_](?:darwin|macos|linux|win|windows))'
    r'(?:-(?:baseline|gnu|musl|msvc))*$',
    re.IGNORECASE,
)

# 常见 npm 包到真实可执行文件名的映射；泛化规则只作为未知新代理的兜底。
_NPX_BINARY_MAP: dict[str, tuple[str, ...]] = {
    '@google/gemini-cli': ('gemini',),
    '@github/copilot': ('copilot',),
    '@xai-official/grok': ('grok',),
    '@qwen-code/qwen-code': ('qwen',),
    '@qoder-ai/qodercli': ('qodercli', 'qoder'),
    '@kilocode/cli': ('kilo', 'kilocode'),
    'cline': ('cline',),
    '@augmentcode/auggie': ('auggie',),
    'cursor-agent': ('cursor-agent',),
    'kiro-cli': ('kiro-cli', 'kiro'),
    'vibe-acp': ('vibe-acp', 'vibe'),
    'deepagents-acp': ('deepagents-acp', 'deepagents'),
    'dirac-cli': ('dirac-cli', 'dirac'),
    'fast-agent-acp': ('fast-agent-acp', 'fast-agent'),
    'agoragentic-mcp': ('agoragentic-mcp', 'agoragentic'),
}
_REGISTRY_BINARY_ALIASES: dict[str, tuple[str, ...]] = {
    'amp-acp': ('amp-acp', 'amp'),
    'mistral-vibe': ('vibe-acp', 'vibe'),
    'kiro': ('kiro-cli', 'kiro'),
    'gitlab-duo': ('duo',),
    'poolside': ('pool',),
}

# 2026-12-11 从官方 Registry 1.0.0 固化的 47 项精简条目。
# 仅保留解析所需元数据与分发摘要；图标、下载地址、SHA-256 等大字段均未复制。
ACP_REGISTRY_BUILTIN_AGENTS: tuple[dict[str, Any], ...] = (
    {'id': 'agoragentic-acp', 'name': 'Agoragentic', 'version': '1.3.0', 'description': 'Agent marketplace with 174+ AI capabilities. Browse, invoke, and pay for agent services settled in USDC on Base L2.', 'repository': 'https://github.com/rhein1/agoragentic-integrations', 'website': 'https://agoragentic.com', 'authors': ['ACRE / Agoragentic'], 'distribution': {'npx': {'package': 'agoragentic-mcp@1.3.0', 'args': ['--acp']}}},
    {'id': 'amp-acp', 'name': 'Amp', 'version': '0.13.0', 'description': 'ACP wrapper for Amp - the frontier coding agent', 'repository': 'https://github.com/tao12345666333/amp-acp', 'website': '', 'authors': ['tao12345666333'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './amp-acp'}, 'darwin-x86_64': {'cmd': './amp-acp'}, 'linux-aarch64': {'cmd': './amp-acp'}, 'linux-x86_64': {'cmd': './amp-acp'}, 'windows-x86_64': {'cmd': 'amp-acp.exe'}}}},
    {'id': 'antigravity-acp', 'name': 'Google Antigravity', 'version': '1.5.2', 'description': 'Google’s AI coding agent', 'repository': '', 'website': 'https://antigravity.google/docs/ide/extensions', 'authors': ['Google LLC'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './agy_acp_server.par'}, 'darwin-x86_64': {'cmd': './agy_acp_server.par'}, 'linux-x86_64': {'cmd': './agy_acp_server.par', 'args': ['--uid=']}, 'linux-aarch64': {'cmd': './agy_acp_server.par', 'args': ['--uid=']}, 'windows-x86_64': {'cmd': './agy_acp_server.exe'}, 'windows-aarch64': {'cmd': './agy_acp_server.exe'}}}},
    {'id': 'auggie', 'name': 'Auggie CLI', 'version': '0.37.0', 'description': "Augment Code's powerful software agent, backed by industry-leading context engine", 'repository': 'https://github.com/augmentcode/auggie', 'website': 'https://www.augmentcode.com/', 'authors': ['Augment Code <support@augmentcode.com>'], 'distribution': {'npx': {'package': '@augmentcode/auggie@0.37.0', 'args': ['--acp'], 'env': {'AUGMENT_DISABLE_AUTO_UPDATE': '1'}}}},
    {'id': 'autohand', 'name': 'Autohand Code', 'version': '0.9.14', 'description': 'Autohand Code CLI with native ACP support', 'repository': 'https://github.com/autohandai/code-cli', 'website': 'https://github.com/autohandai/code-cli/blob/main/docs/guides/ACP.md', 'authors': ['Autohand AI'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './autohand', 'args': ['--acp']}, 'darwin-x86_64': {'cmd': './autohand', 'args': ['--acp']}, 'linux-aarch64': {'cmd': './autohand', 'args': ['--acp']}, 'linux-x86_64': {'cmd': './autohand', 'args': ['--acp']}, 'linux-aarch64-musl': {'cmd': './autohand', 'args': ['--acp']}, 'linux-x86_64-musl': {'cmd': './autohand', 'args': ['--acp']}, 'windows-x86_64': {'cmd': './autohand.exe', 'args': ['--acp']}}}},
    {'id': 'bob', 'name': 'Bob', 'version': '2.1.0', 'description': 'IBM Bob is your AI-Powered Development Partner', 'repository': '', 'website': 'https://bob.ibm.com', 'authors': ['IBM'], 'distribution': {'npx': {'package': '@ibm/bob@2.1.0', 'args': ['acp']}}},
    {'id': 'claude-acp', 'name': 'Claude Agent', 'version': '0.117.0', 'description': "ACP wrapper for Anthropic's Claude", 'repository': 'https://github.com/agentclientprotocol/claude-agent-acp', 'website': '', 'authors': ['Anthropic', 'Zed Industries', 'JetBrains'], 'distribution': {'npx': {'package': '@agentclientprotocol/claude-agent-acp@0.117.0'}, 'binary': {'darwin-aarch64': {'cmd': './claude-agent-acp'}, 'darwin-x86_64': {'cmd': './claude-agent-acp'}, 'linux-aarch64': {'cmd': './claude-agent-acp'}, 'linux-x86_64': {'cmd': './claude-agent-acp'}, 'linux-aarch64-musl': {'cmd': './claude-agent-acp'}, 'linux-x86_64-musl': {'cmd': './claude-agent-acp'}}}},
    {'id': 'cline', 'name': 'Cline', 'version': '3.0.76', 'description': 'Autonomous coding agent CLI - capable of creating/editing files, running commands, using the browser, and more', 'repository': 'https://github.com/cline/cline', 'website': 'https://cline.bot/cli', 'authors': ['Cline Bot Inc.'], 'distribution': {'npx': {'package': 'cline@3.0.76', 'args': ['--acp']}}},
    {'id': 'codebuddy-code', 'name': 'Codebuddy Code', 'version': '2.191.0', 'description': "Tencent Cloud's official intelligent coding tool", 'repository': '', 'website': 'https://www.codebuddy.cn/cli/', 'authors': ['Tencent Cloud'], 'distribution': {'npx': {'package': '@tencent-ai/codebuddy-code@2.191.0', 'args': ['--acp']}}},
    {'id': 'codex-acp', 'name': 'Codex', 'version': '2.13.0', 'description': "ACP adapter for OpenAI's coding assistant", 'repository': 'https://github.com/agentclientprotocol/codex-acp', 'website': '', 'authors': ['OpenAI', 'JetBrains s.r.o', 'Zed Industries'], 'distribution': {'npx': {'package': '@agentclientprotocol/codex-acp@2.13.0'}}},
    {'id': 'cortex-code', 'name': 'Cortex Code', 'version': '1.0.73', 'description': "Snowflake's Cortex Code coding agent", 'repository': 'https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code', 'website': '', 'authors': ['Snowflake'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './coco-1.0.73+180523.e6179a031de9-darwin-arm64/cortex', 'args': ['acp', 'serve']}, 'darwin-x86_64': {'cmd': './coco-1.0.73+180523.e6179a031de9-darwin-amd64/cortex', 'args': ['acp', 'serve']}, 'linux-x86_64': {'cmd': './coco-1.0.73+180523.e6179a031de9-linux-amd64/cortex', 'args': ['acp', 'serve']}, 'linux-aarch64': {'cmd': './coco-1.0.73+180523.e6179a031de9-linux-arm64/cortex', 'args': ['acp', 'serve']}, 'windows-x86_64': {'cmd': './coco-1.0.73+180523.e6179a031de9-windows-amd64/cortex.exe', 'args': ['acp', 'serve']}, 'windows-aarch64': {'cmd': './coco-1.0.73+180523.e6179a031de9-windows-arm64/cortex.exe', 'args': ['acp', 'serve']}}}},
    {'id': 'corust-agent', 'name': 'Corust Agent', 'version': '0.6.0', 'description': 'Co-building with a seasoned Rust partner.', 'repository': 'https://github.com/Corust-ai/corust-agent-release', 'website': 'https://corust.ai/', 'authors': ['Corust AI <support@corust.ai>'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './corust-agent-acp'}, 'darwin-x86_64': {'cmd': './corust-agent-acp'}, 'linux-x86_64': {'cmd': './corust-agent-acp'}, 'windows-x86_64': {'cmd': './corust-agent-acp.exe'}}}},
    {'id': 'crow-cli', 'name': 'crow-cli', 'version': '0.1.52', 'description': 'Minimal ACP Native Coding Agent', 'repository': 'https://github.com/crow-cli/crow-cli', 'website': 'https://crow-ai.dev', 'authors': ['Thomas Wood'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './crow-cli', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './crow-cli', 'args': ['acp']}, 'linux-aarch64': {'cmd': './crow-cli', 'args': ['acp']}, 'linux-x86_64': {'cmd': './crow-cli', 'args': ['acp']}, 'windows-x86_64': {'cmd': './crow-cli.exe', 'args': ['acp']}}}},
    {'id': 'cursor', 'name': 'Cursor', 'version': '2026.12.10', 'description': "Cursor's coding agent", 'repository': '', 'website': 'https://cursor.com/docs/cli/acp', 'authors': ['Cursor'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './dist-package/cursor-agent', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './dist-package/cursor-agent', 'args': ['acp']}, 'linux-aarch64': {'cmd': './dist-package/cursor-agent', 'args': ['acp']}, 'linux-x86_64': {'cmd': './dist-package/cursor-agent', 'args': ['acp']}, 'windows-aarch64': {'cmd': './dist-package\\cursor-agent.cmd', 'args': ['acp']}, 'windows-x86_64': {'cmd': './dist-package\\cursor-agent.cmd', 'args': ['acp']}}}},
    {'id': 'deepagents', 'name': 'DeepAgents', 'version': '0.1.7', 'description': 'Batteries-included AI coding and general purpose agent powered by LangChain.', 'repository': 'https://github.com/langchain-ai/deepagentsjs', 'website': 'https://docs.langchain.com/oss/javascript/deepagents/overview', 'authors': ['LangChain'], 'distribution': {'npx': {'package': 'deepagents-acp@0.1.7', 'args': []}}},
    {'id': 'devin', 'name': 'Devin', 'version': '3000.17.16', 'description': 'Devin CLI coding agent by Cognition', 'repository': 'https://github.com/CognitionAI/devin-cli', 'website': 'https://docs.devin.ai/cli', 'authors': ['Cognition'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './bin/devin', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './bin/devin', 'args': ['acp']}, 'linux-aarch64': {'cmd': './bin/devin', 'args': ['acp']}, 'linux-x86_64': {'cmd': './bin/devin', 'args': ['acp']}, 'windows-aarch64': {'cmd': './bin\\devin.exe', 'args': ['acp']}, 'windows-x86_64': {'cmd': './bin\\devin.exe', 'args': ['acp']}}}},
    {'id': 'dimcode', 'name': 'DimCode', 'version': '0.5.38', 'description': 'A coding agent that puts leading models at your command.', 'repository': '', 'website': 'https://dimagent.cn/', 'authors': ['ArcShips'], 'distribution': {'npx': {'package': 'dimcode@0.5.38', 'args': ['acp']}}},
    {'id': 'dirac', 'name': 'Dirac', 'version': '0.6.6', 'description': 'Reduces API costs by more than 50%, produces better and faster work. Uses Hash anchored parallel edits, AST manipulation and a whole lot of neat optimizations. Fully Open Source.', 'repository': 'https://github.com/dirac-run/dirac', 'website': 'https://dirac.run', 'authors': ['Dirac Delta Labs'], 'distribution': {'npx': {'package': 'dirac-cli@0.6.6', 'args': ['--acp']}}},
    {'id': 'factory-droid', 'name': 'Factory Droid', 'version': '1.31.0', 'description': 'Factory Droid - AI coding agent powered by Factory AI', 'repository': '', 'website': 'https://factory.ai/product/cli', 'authors': ['Factory AI'], 'distribution': {'npx': {'package': 'droid@1.31.0', 'args': ['exec', '--output-format', 'acp-daemon'], 'env': {'DROID_DISABLE_AUTO_UPDATE': 'true', 'FACTORY_DROID_AUTO_UPDATE_ENABLED': 'false'}}}},
    {'id': 'fast-agent', 'name': 'fast-agent', 'version': '0.10.66', 'description': 'Code and build agents with comprehensive multi-provider support', 'repository': 'https://github.com/evalstate/fast-agent', 'website': 'https://fast-agent.ai', 'authors': ['enquiries@fast-agent.ai'], 'distribution': {'uvx': {'package': 'fast-agent-acp==0.10.66', 'args': ['-x'], 'env': {'FAST_AGENT_MODEL': 'codexplan'}}}},
    {'id': 'gemini', 'name': 'Gemini CLI', 'version': '0.73.0', 'description': "Google's official CLI for Gemini", 'repository': 'https://github.com/google-gemini/gemini-cli', 'website': 'https://geminicli.com', 'authors': ['Google'], 'distribution': {'npx': {'package': '@google/gemini-cli@0.73.0', 'args': ['--acp']}}},
    {'id': 'github-copilot-cli', 'name': 'GitHub Copilot', 'version': '1.0.124', 'description': "GitHub's AI pair programmer", 'repository': 'https://github.com/github/copilot-cli', 'website': 'https://github.com/features/copilot/cli/', 'authors': ['GitHub'], 'distribution': {'npx': {'package': '@github/copilot@1.0.124', 'args': ['--acp']}}},
    {'id': 'gitlab-duo', 'name': 'GitLab Duo', 'version': '10.9.0', 'description': 'Use the GitLab Duo CLI as a coding agent in your editor (experimental)', 'repository': 'https://gitlab.com/gitlab-org/editor-extensions/gitlab-lsp', 'website': 'https://docs.gitlab.com/user/gitlab_duo_cli/use/#use-the-gitlab-duo-cli-in-an-acp-client', 'authors': ['GitLab'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './duo-darwin-arm64', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './duo-darwin-x64-baseline', 'args': ['acp']}, 'linux-aarch64': {'cmd': './duo-linux-arm64', 'args': ['acp']}, 'linux-x86_64': {'cmd': './duo-linux-x64', 'args': ['acp']}, 'windows-aarch64': {'cmd': './duo-windows-arm64.exe', 'args': ['acp']}, 'windows-x86_64': {'cmd': './duo-windows-x64-baseline.exe', 'args': ['acp']}}}},
    {'id': 'glm-acp-agent', 'name': 'GLM Agent', 'version': '1.19.0', 'description': "ACP agent powered by Zhipu AI's GLM Coding Plan models (glm-5.1, glm-5-turbo, glm-4.7, glm-4.5-air). Supports streaming, tool calls, mid-session model switching, image input via Z.AI Coding Plan Vision MCP, and session load/fork/resume with on-disk persistence.", 'repository': 'https://github.com/stefandevo/glm-acp-agent', 'website': '', 'authors': ['Stefan de Vogelaere'], 'distribution': {'npx': {'package': 'glm-acp-agent@1.19.0'}}},
    {'id': 'goose', 'name': 'goose', 'version': '1.63.0', 'description': 'A local, extensible, open source AI agent that automates engineering tasks', 'repository': 'https://github.com/block/goose', 'website': 'https://block.github.io/goose/', 'authors': ['Block'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './goose', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './goose', 'args': ['acp']}, 'linux-aarch64': {'cmd': './goose', 'args': ['acp']}, 'linux-x86_64': {'cmd': './goose', 'args': ['acp']}, 'linux-aarch64-musl': {'cmd': './goose', 'args': ['acp']}, 'linux-x86_64-musl': {'cmd': './goose', 'args': ['acp']}, 'windows-x86_64': {'cmd': './goose-package\\goose.exe', 'args': ['acp']}}}},
    {'id': 'grok-build', 'name': 'Grok Build', 'version': '1.0.111', 'description': "xAI's coding agent and CLI", 'repository': '', 'website': 'https://x.ai/cli', 'authors': ['xAI'], 'distribution': {'npx': {'package': '@xai-official/grok@1.0.111', 'args': ['agent', 'stdio']}}},
    {'id': 'harn', 'name': 'Harn', 'version': '0.10.204', 'description': 'Harn runs .harn agent pipelines as a native ACP coding agent over stdio.', 'repository': 'https://github.com/burin-labs/harn', 'website': 'https://harnlang.com', 'authors': ['Burin Labs'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './harn', 'args': ['serve', 'acp']}, 'darwin-x86_64': {'cmd': './harn', 'args': ['serve', 'acp']}, 'linux-aarch64': {'cmd': './harn', 'args': ['serve', 'acp']}, 'linux-x86_64': {'cmd': './harn', 'args': ['serve', 'acp']}, 'windows-x86_64': {'cmd': 'harn.exe', 'args': ['serve', 'acp']}}}},
    {'id': 'junie', 'name': 'Junie', 'version': '4289.3.0', 'description': 'AI Coding Agent by JetBrains', 'repository': 'https://github.com/JetBrains/junie-acp-release', 'website': 'https://junie.jetbrains.com', 'authors': ['JetBrains'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './Applications/junie.app/Contents/MacOS/junie', 'args': ['--acp=true']}, 'darwin-x86_64': {'cmd': './Applications/junie.app/Contents/MacOS/junie', 'args': ['--acp=true']}, 'linux-aarch64': {'cmd': './junie-app/bin/junie', 'args': ['--acp=true']}, 'linux-x86_64': {'cmd': './junie-app/bin/junie', 'args': ['--acp=true']}, 'windows-x86_64': {'cmd': './junie/junie.exe', 'args': ['--acp=true']}, 'windows-aarch64': {'cmd': './junie/junie.exe', 'args': ['--acp=true']}}}},
    {'id': 'kilo', 'name': 'Kilo', 'version': '7.8.32', 'description': 'The open source coding agent', 'repository': 'https://github.com/Kilo-Org/kilocode', 'website': 'https://kilo.ai/', 'authors': ['Kilo Code'], 'distribution': {'npx': {'package': '@kilocode/cli@7.8.32', 'args': ['acp']}, 'binary': {'darwin-aarch64': {'cmd': './kilo', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './kilo', 'args': ['acp']}, 'linux-aarch64': {'cmd': './kilo', 'args': ['acp']}, 'linux-x86_64': {'cmd': './kilo', 'args': ['acp']}, 'linux-aarch64-musl': {'cmd': './kilo', 'args': ['acp']}, 'linux-x86_64-musl': {'cmd': './kilo', 'args': ['acp']}, 'windows-x86_64': {'cmd': './kilo.exe', 'args': ['acp']}}}},
    {'id': 'kimchi', 'name': 'Kimchi', 'version': '1.54.0', 'description': 'Coding agent powered by multi-model orchestration', 'repository': 'https://github.com/getkimchi/kimchi', 'website': 'https://kimchi.dev', 'authors': ['Kimchi'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './bin/kimchi', 'args': ['--mode', 'acp']}, 'darwin-x86_64': {'cmd': './bin/kimchi', 'args': ['--mode', 'acp']}, 'linux-aarch64': {'cmd': './bin/kimchi', 'args': ['--mode', 'acp']}, 'linux-x86_64': {'cmd': './bin/kimchi', 'args': ['--mode', 'acp']}, 'windows-x86_64': {'cmd': './bin/kimchi.exe', 'args': ['--mode', 'acp']}}}},
    {'id': 'kimi', 'name': 'Kimi CLI (Legacy)', 'version': '1.52.0', 'description': 'Archived by Moonshot AI. Use Kimi Code instead', 'repository': 'https://github.com/MoonshotAI/kimi-cli', 'website': 'https://moonshotai.github.io/kimi-cli/', 'authors': ['Moonshot AI'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './kimi', 'args': ['acp']}, 'linux-aarch64': {'cmd': './kimi', 'args': ['acp']}, 'linux-x86_64': {'cmd': './kimi', 'args': ['acp']}, 'windows-aarch64': {'cmd': './kimi.exe', 'args': ['acp']}, 'windows-x86_64': {'cmd': './kimi.exe', 'args': ['acp']}}}},
    {'id': 'kimi-code', 'name': 'Kimi Code', 'version': '2.10.0', 'description': "Moonshot AI's next-gen coding agent", 'repository': 'https://github.com/MoonshotAI/kimi-code', 'website': 'https://moonshotai.github.io/kimi-code/', 'authors': ['Moonshot AI'], 'distribution': {'npx': {'package': '@moonshot-ai/kimi-code@2.10.0', 'args': ['acp']}}},
    {'id': 'kiro', 'name': 'Kiro CLI', 'version': '3.10.2', 'description': 'The Kiro coding agent', 'repository': 'https://github.com/kirodotdev/Kiro', 'website': 'https://kiro.dev/docs/cli/acp/', 'authors': ['Amazon'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './kirocli/bin/kiro-cli', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './kirocli/bin/kiro-cli', 'args': ['acp']}, 'linux-aarch64': {'cmd': './kirocli/bin/kiro-cli', 'args': ['acp']}, 'linux-x86_64': {'cmd': './kirocli/bin/kiro-cli', 'args': ['acp']}, 'linux-aarch64-musl': {'cmd': './kirocli/bin/kiro-cli', 'args': ['acp']}, 'linux-x86_64-musl': {'cmd': './kirocli/bin/kiro-cli', 'args': ['acp']}}}},
    {'id': 'minimax-code', 'name': 'MiniMax Code', 'version': '0.8.8', 'description': 'MiniMax Code is an AI coding agent with Agent Client Protocol support.', 'repository': '', 'website': 'https://agent.minimax.io', 'authors': ['MiniMax'], 'distribution': {'npx': {'package': '@minimax-ai/code-acp@0.8.8', 'args': ['acp']}}},
    {'id': 'minion-code', 'name': 'Minion Code', 'version': '0.1.44', 'description': 'An enhanced AI code assistant built on the Minion framework with rich development tools', 'repository': 'https://github.com/femto/minion-code', 'website': '', 'authors': ['femto'], 'distribution': {'uvx': {'package': 'minion-code@0.1.44', 'args': ['acp']}}},
    {'id': 'mistral-vibe', 'name': 'Mistral Vibe', 'version': '3.2.1', 'description': "Mistral's open-source coding assistant", 'repository': 'https://github.com/mistralai/mistral-vibe', 'website': 'https://mistral.ai/products/vibe', 'authors': ['Mistral AI'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './vibe-acp'}, 'darwin-x86_64': {'cmd': './vibe-acp'}, 'linux-aarch64': {'cmd': './vibe-acp'}, 'linux-x86_64': {'cmd': './vibe-acp'}, 'windows-x86_64': {'cmd': './vibe-acp.exe'}}}},
    {'id': 'muse-code', 'name': 'Muse Code', 'version': '1.4.28', 'description': "Meta's coding agent, built for Muse Spark", 'repository': '', 'website': 'https://dev.meta.ai/docs/muse-code', 'authors': ['Meta'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './muse', 'args': ['acp'], 'env': {'MUSE_EXPERIMENTAL_ACP': 'on'}}, 'darwin-x86_64': {'cmd': './muse', 'args': ['acp'], 'env': {'MUSE_EXPERIMENTAL_ACP': 'on'}}, 'linux-aarch64': {'cmd': './muse', 'args': ['acp'], 'env': {'MUSE_EXPERIMENTAL_ACP': 'on'}}, 'linux-x86_64': {'cmd': './muse', 'args': ['acp'], 'env': {'MUSE_EXPERIMENTAL_ACP': 'on'}}, 'windows-aarch64': {'cmd': './muse.exe', 'args': ['acp'], 'env': {'MUSE_EXPERIMENTAL_ACP': 'on'}}, 'windows-x86_64': {'cmd': './muse.exe', 'args': ['acp'], 'env': {'MUSE_EXPERIMENTAL_ACP': 'on'}}}}},
    {'id': 'nova', 'name': 'Nova', 'version': '1.1.70', 'description': 'Nova by Compass AI - a fully-fledged software engineer at your command', 'repository': 'https://github.com/Compass-Agentic-Platform/nova', 'website': 'https://www.compassap.ai/portfolio/nova.html', 'authors': ['Compass AI'], 'distribution': {'npx': {'package': '@compass-ai/nova@1.1.70', 'args': ['acp']}}},
    {'id': 'opencode', 'name': 'OpenCode', 'version': '2.5.1', 'description': 'The open source coding agent', 'repository': 'https://github.com/anomalyco/opencode', 'website': 'https://opencode.ai', 'authors': ['Anomaly'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './opencode', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './opencode', 'args': ['acp']}, 'linux-aarch64': {'cmd': './opencode', 'args': ['acp']}, 'linux-x86_64': {'cmd': './opencode', 'args': ['acp']}, 'linux-aarch64-musl': {'cmd': './opencode', 'args': ['acp']}, 'linux-x86_64-musl': {'cmd': './opencode', 'args': ['acp']}, 'windows-aarch64': {'cmd': './opencode.exe', 'args': ['acp']}, 'windows-x86_64': {'cmd': './opencode.exe', 'args': ['acp']}}}},
    {'id': 'opencode-v2', 'name': 'OpenCode (legacy ID)', 'version': '2.5.1', 'description': 'Compatibility entry for existing opencode-v2 installations. Select OpenCode (opencode) for new installations.', 'repository': 'https://github.com/anomalyco/opencode', 'website': 'https://opencode.ai', 'authors': ['Anomaly'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './opencode', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './opencode', 'args': ['acp']}, 'linux-aarch64': {'cmd': './opencode', 'args': ['acp']}, 'linux-x86_64': {'cmd': './opencode', 'args': ['acp']}, 'linux-aarch64-musl': {'cmd': './opencode', 'args': ['acp']}, 'linux-x86_64-musl': {'cmd': './opencode', 'args': ['acp']}, 'windows-aarch64': {'cmd': './opencode.exe', 'args': ['acp']}, 'windows-x86_64': {'cmd': './opencode.exe', 'args': ['acp']}}}},
    {'id': 'pi-acp', 'name': 'pi ACP', 'version': '0.0.36', 'description': 'ACP adapter for pi coding agent', 'repository': 'https://github.com/svkozak/pi-acp', 'website': '', 'authors': ['Sergii Kozak <svkozak@gmail.com>'], 'distribution': {'npx': {'package': 'pi-acp@0.0.36'}}},
    {'id': 'poolside', 'name': 'Poolside', 'version': '1.0.16', 'description': "Poolside's coding agent", 'repository': 'https://github.com/poolsideai/pool', 'website': 'https://poolside.ai', 'authors': ['Poolside <feedback@poolside.ai>'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './pool-darwin-arm64', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './pool-darwin-amd64', 'args': ['acp']}, 'linux-aarch64': {'cmd': './pool-linux-arm64', 'args': ['acp']}, 'linux-x86_64': {'cmd': './pool-linux-amd64', 'args': ['acp']}, 'windows-aarch64': {'cmd': './pool-windows-arm64.exe', 'args': ['acp']}, 'windows-x86_64': {'cmd': './pool-windows-amd64.exe', 'args': ['acp']}}}},
    {'id': 'qoder', 'name': 'Qoder CLI', 'version': '1.1.110', 'description': 'AI coding assistant with agentic capabilities', 'repository': '', 'website': 'https://qoder.com', 'authors': ['Qoder AI'], 'distribution': {'npx': {'package': '@qoder-ai/qodercli@1.1.110', 'args': ['--acp']}}},
    {'id': 'qwen-code', 'name': 'Qwen Code', 'version': '0.29.9', 'description': "Alibaba's Qwen coding assistant", 'repository': 'https://github.com/QwenLM/qwen-code', 'website': 'https://qwenlm.github.io/qwen-code-docs/en/users/overview', 'authors': ['Alibaba Qwen Team'], 'distribution': {'npx': {'package': '@qwen-code/qwen-code@0.29.9', 'args': ['--acp', '--experimental-skills']}}},
    {'id': 'sigit', 'name': 'siGit Code', 'version': '1.7.11', 'description': 'Local-first coding agent. Runs entirely on your machine with optional on-device LLM inference via Onde.', 'repository': 'https://github.com/getsigit/sigit', 'website': 'https://github.com/getsigit/sigit', 'authors': ['smbCloud'], 'distribution': {'npx': {'package': '@smbcloud/sigit@1.7.11'}, 'binary': {'darwin-aarch64': {'cmd': './sigit'}, 'darwin-x86_64': {'cmd': './sigit'}, 'linux-aarch64': {'cmd': './sigit-linux-arm64'}, 'linux-x86_64': {'cmd': './sigit-linux-amd64'}, 'windows-aarch64': {'cmd': './sigit-win-arm64.exe'}, 'windows-x86_64': {'cmd': './sigit-win-amd64.exe'}}}},
    {'id': 'stakpak', 'name': 'Stakpak', 'version': '0.3.88', 'description': 'Open-source DevOps agent in Rust with enterprise-grade security', 'repository': 'https://github.com/stakpak/agent', 'website': 'https://stakpak.dev', 'authors': ['Stakpak Team <contact@stakpak.dev>'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './stakpak', 'args': ['acp']}, 'darwin-x86_64': {'cmd': './stakpak', 'args': ['acp']}, 'linux-aarch64': {'cmd': './stakpak', 'args': ['acp']}, 'linux-x86_64': {'cmd': './stakpak', 'args': ['acp']}, 'linux-aarch64-musl': {'cmd': './stakpak', 'args': ['acp']}, 'linux-x86_64-musl': {'cmd': './stakpak', 'args': ['acp']}, 'windows-x86_64': {'cmd': './stakpak.exe', 'args': ['acp']}}}},
    {'id': 'vtcode', 'name': 'VT Code', 'version': '0.96.14', 'description': 'An open-source coding agent with LLM-native code understanding and robust shell safety. Supports multiple LLM providers with automatic failover and efficient context management.', 'repository': 'https://github.com/vinhnx/VTCode', 'website': 'https://github.com/vinhnx/VTCode/blob/main/docs/guides/zed-acp.md', 'authors': ['vinhnx'], 'distribution': {'binary': {'darwin-aarch64': {'cmd': './vtcode', 'args': ['acp'], 'env': {'VT_ACP_ENABLED': '1', 'VT_ACP_ZED_ENABLED': '1'}}, 'darwin-x86_64': {'cmd': './vtcode', 'args': ['acp'], 'env': {'VT_ACP_ENABLED': '1', 'VT_ACP_ZED_ENABLED': '1'}}, 'linux-x86_64': {'cmd': './vtcode', 'args': ['acp'], 'env': {'VT_ACP_ENABLED': '1', 'VT_ACP_ZED_ENABLED': '1'}}, 'linux-x86_64-musl': {'cmd': './vtcode', 'args': ['acp'], 'env': {'VT_ACP_ENABLED': '1', 'VT_ACP_ZED_ENABLED': '1'}}, 'windows-x86_64': {'cmd': 'vtcode.exe', 'args': ['acp'], 'env': {'VT_ACP_ENABLED': '1', 'VT_ACP_ZED_ENABLED': '1'}}}}},
)


def _text(value: Any, default: str = '') -> str:
    """仅接受普通字符串，避免把字典等异构数据意外转成可执行文本。"""
    return value.strip() if isinstance(value, str) else default


def detect_host_acp_target() -> str:
    """把当前操作系统与 CPU 架构归一化为 Registry 使用的平台目标名。"""
    system = platform.system().lower() or sys.platform.lower()
    os_name = {'darwin': 'darwin', 'macos': 'darwin', 'windows': 'windows', 'win32': 'windows'}.get(system, system)
    machine = (platform.machine() or '').lower()
    arch = {
        'x86_64': 'x86_64', 'amd64': 'x86_64', 'x64': 'x86_64',
        'aarch64': 'aarch64', 'arm64': 'aarch64', 'armv8': 'aarch64',
    }.get(machine, machine or 'unknown')
    return f'{os_name}-{arch}'


def _package_name(package: str) -> str:
    """去掉 npm/uvx 包名末尾的版本号，同时保留 scoped 包的作用域。"""
    if package.startswith('@') and '@' in package[1:]:
        return package.rsplit('@', 1)[0]
    if not package.startswith('@') and '@' in package:
        return package.split('@', 1)[0]
    return package.split('==', 1)[0]


def _safe_args(value: Any) -> list[str]:
    """提取纯字符串参数；空列表与缺省都保持空列表，不擅自补 ACP 参数。"""
    if not isinstance(value, list):
        return []
    return [item for item in value if isinstance(item, str) and '\x00' not in item]


def _safe_env(value: Any) -> dict[str, str]:
    """仅保留合法键名与安全字符串值，丢弃空值、控制字符及非字符串数据。"""
    if not isinstance(value, dict):
        return {}
    result: dict[str, str] = {}
    for key, item in value.items():
        if not isinstance(key, str) or not _ENV_KEY_RE.fullmatch(key) or not isinstance(item, str):
            continue
        if len(item) > 4096 or any(ord(char) < 32 and char not in '\t\n\r' for char in item):
            continue
        if item.strip():
            result[key] = item
    return result


def _select_distribution(distribution: Any) -> tuple[str, dict[str, Any]]:
    """优先选择不依赖宿主架构的 npx/uvx，其次才使用二进制分发。"""
    if not isinstance(distribution, dict):
        return '', {}
    for kind in ('npx', 'uvx', 'binary'):
        value = distribution.get(kind)
        if isinstance(value, dict) and (kind != 'binary' or value):
            return kind, value
    return '', {}


def _binary_configs(distribution: dict[str, Any], host_target: str) -> list[dict[str, Any]]:
    """按宿主优先、其余平台兜底的稳定顺序读取二进制配置。"""
    configs = distribution.get('binary')
    if not isinstance(configs, dict):
        return []
    ordered_targets = [host_target]
    if host_target.startswith('linux-'):
        ordered_targets.append(host_target + '-musl')
    ordered_targets.extend(sorted(key for key in configs if key not in ordered_targets))
    return [configs[key] for key in ordered_targets if isinstance(configs.get(key), dict)]


def _binary_name(cmd: Any) -> str:
    """从 Windows/Unix 路径取 basename，并移除平台后缀与可执行扩展名。"""
    name = _text(cmd).replace('\\', '/').rsplit('/', 1)[-1]
    name = re.sub(r'\.(?:exe|cmd|bat)$', '', name, flags=re.IGNORECASE)
    previous = None
    while previous != name:
        previous = name
        name = _PLATFORM_SUFFIX_RE.sub('', name)
    return name


def _infer_binaries(registry_id: str, kind: str, distribution: dict[str, Any], host_target: str) -> list[str]:
    """推导真实 CLI 二进制候选名，并保持稳定去重。"""
    candidates: list[str] = []
    if kind in ('npx', 'uvx'):
        package = _text(distribution.get('package'))
        unversioned = _package_name(package)
        inferred = _NPX_BINARY_MAP.get(unversioned)
        if inferred is None:
            inferred = (unversioned.rsplit('/', 1)[-1],)
        candidates.extend(inferred)
    elif kind == 'binary':
        candidates.extend(_REGISTRY_BINARY_ALIASES.get(registry_id, ()))
        candidates.extend(filter(None, (_binary_name(cfg.get('cmd')) for cfg in _binary_configs(distribution, host_target))))
    # 只输出终端可安全使用的候选命令名。
    result: list[str] = []
    for candidate in candidates:
        if re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.+-]*', candidate) and candidate not in result:
            result.append(candidate)
    return result


def _install_hint(kind: str, distribution: dict[str, Any], homepage: str, repository: str) -> str:
    """生成仅供用户在终端手动执行的安装指引，绝不自动执行命令。"""
    if kind in ('npx', 'uvx'):
        package = _text(distribution.get('package'))
        name = _package_name(package)
        if _PACKAGE_RE.fullmatch(name):
            command = 'npm install -g' if kind == 'npx' else 'uv tool install'
            return f'请在终端手动执行：{command} {name}'
        return '请参照代理官网，在终端手动安装支持 ACP 的 CLI。'
    if repository:
        return f'请从官网 {homepage or repository} 或 GitHub/GitLab Releases（{repository}）手动下载对应平台版本并安装。'
    if homepage:
        return f'请从官网 {homepage} 手动下载对应平台版本并安装。'
    return '请参照代理官网，在终端手动下载并安装对应平台的支持 ACP 的 CLI。'


def normalize_registry_payload(payload: dict[str, Any], *, host_target: str | None = None) -> dict[str, Any]:
    """在内存中规范化官方 Registry，过滤核心引擎与重复旧 ID，返回扩展代理。

    非法顶层结构抛出 ValueError；单条坏条目跳过，不影响其余有效条目。
    本函数不读取环境变量、不访问文件或网络，也不修改传入的 payload。
    """
    if not isinstance(payload, dict) or not isinstance(payload.get('agents'), list):
        raise ValueError('Registry payload 必须是包含 agents 列表的对象')
    target = _text(host_target) or detect_host_acp_target()
    core_map: dict[str, list[str]] = {}
    entries: list[dict[str, Any]] = []
    seen_cli_ids: set[str] = set()
    for raw in payload['agents']:
        if not isinstance(raw, dict):
            continue
        registry_id = _text(raw.get('id'))
        cli_id = ACP_EXISTING_CLI_ID_MAP.get(registry_id, registry_id)
        if not _CLI_ID_RE.fullmatch(cli_id):
            continue
        core_engine_id = ACP_CORE_ENGINE_MAP.get(registry_id, '')
        skipped_legacy = registry_id in ACP_SKIP_LEGACY_IDS
        if core_engine_id:
            core_ids = core_map.setdefault(core_engine_id, [])
            if registry_id not in core_ids:
                core_ids.append(registry_id)
            continue
        if skipped_legacy or cli_id in seen_cli_ids:
            continue
        seen_cli_ids.add(cli_id)
        distribution = raw.get('distribution')
        kind, selected = _select_distribution(distribution)
        binary_configs = _binary_configs(distribution if isinstance(distribution, dict) else {}, target)
        if kind == 'binary':
            arm64_compatible = any(platform_name in selected for platform_name in ('linux-aarch64', 'linux-aarch64-musl'))
            host_compatible = target in selected or target + '-musl' in selected
            # 宿主配置优先；若宿主没有专属参数，再采用其他平台的共同声明。
            args = _safe_args(binary_configs[0].get('args')) if binary_configs else []
            env: dict[str, str] = {}
            for cfg in reversed(binary_configs):
                env.update(_safe_env(cfg.get('env')))
        else:
            arm64_compatible = kind in ('npx', 'uvx')
            host_compatible = arm64_compatible
            args = _safe_args(selected.get('args'))
            env = _safe_env(selected.get('env'))
        infer_distribution = distribution if kind == 'binary' and isinstance(distribution, dict) else selected
        name = _text(raw.get('name'), registry_id)
        authors = raw.get('authors')
        first_author = _text(authors[0]) if isinstance(authors, list) and authors else ''
        vendor = first_author.split('<', 1)[0].strip() or name
        repository = _text(raw.get('repository'))
        website = _text(raw.get('website'))
        homepage = website or repository
        entries.append({
            'cli_id': cli_id,
            'registry_id': registry_id,
            'name': name,
            'vendor': vendor,
            'version': _text(raw.get('version')),
            'description': _text(raw.get('description')),
            'homepage': homepage,
            'repository': repository,
            'core_engine_id': core_engine_id,
            'skipped_legacy': skipped_legacy,
            'distribution_kind': kind,
            'arm64_compatible': arm64_compatible,
            'host_compatible': host_compatible,
            'binaries': _infer_binaries(registry_id, kind, infer_distribution, target),
            'acp_args': args,
            'acp_env': env,
            'install_hint': _install_hint(kind, selected, homepage, repository),
        })
    return {
        'version': _text(payload.get('version')),
        'total_raw': len(payload['agents']),
        'core_map': core_map,
        'entries': entries,
    }
