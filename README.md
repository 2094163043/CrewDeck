<div align="center">

<img src="static/icon-512.png" alt="CrewDeck icon" width="88">

# CrewDeck

**v1.3.0 · A local-first AI crew workbench for native coding CLIs, parallel subagents, and cross-device control**

[English](README.md) · [简体中文](README_zh_CN.md)

[![Version](https://img.shields.io/badge/version-v1.3.0-6d5dfc?style=flat-square)](https://github.com/2094163043/CrewDeck/releases/tag/v1.3.0)
[![Release](https://img.shields.io/github/v/release/2094163043/CrewDeck?style=flat-square&label=release)](https://github.com/2094163043/CrewDeck/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/2094163043/CrewDeck/total?style=flat-square&logo=github)](https://github.com/2094163043/CrewDeck/releases)
[![License](https://img.shields.io/github/license/2094163043/CrewDeck?style=flat-square)](LICENSE)
[![Python](https://img.shields.io/badge/python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white)](#6-run-from-source-docker--systemd)

[AI setup](#ai-setup) · [Requirements](#requirements) · [Architecture & preview](#architecture) · [v1.3.0](#v130) · [Downloads](#downloads) · [Run](#run) · [Docs](#docs)

</div>

<a id="ai-setup"></a>

## 1. For AI Agents: Install & Configure CrewDeck for the User

**Copy this prompt to your AI assistant (Claude Code / Codex / Cursor / Antigravity / Pi, etc.):**

```text
Please help me install and configure CrewDeck v1.3.0 on this computer.

First read docs/AGENT_START.md and docs/WORKFLOW_INTERVIEW.md in the CrewDeck repository.
Before installing anything, inspect my operating system, CPU architecture, CPU cores,
available RAM, free disk space, Python 3.11+, Git, and whether TCP port 18880 is free.
Tell me which installation profile fits this machine and how much memory and disk it needs.

Ask me whether I want a local personal workstation or an always-on Linux server.
Then recommend one route: a desktop installer, the source one-click launcher,
Docker Compose for API providers only, or systemd blue-green deployment for 24/7 use.
Wait for my confirmation before changing configuration or performing high-risk actions.

Install the chosen route, start CrewDeck, and verify:
  curl -fsS http://127.0.0.1:18880/api/health
  ./bin/crewdeck-subagent --list
Then guide me through logging in to at least one native CLI or configuring one custom
API provider. Help me set a daily or total cost limit for API providers, and explain
any remaining manual login, HTTPS, or server steps.
```

### Machine-readable execution summary for agents

1. **Preflight environment and hardware.** Check OS, architecture, CPU cores, RAM, free disk, Python 3.11+, Git, and port `18880`. Use the sizing table in [Section 2](#requirements); do not assume that a 2 GB machine can run local title models and Playwright.
2. **Choose the installation path.** Personal desktop: `.exe` / `.dmg` / `.AppImage`. Source with host CLIs: `start.sh` / `start.bat` / `start.command`. API-only or containerized workspaces: Docker Compose. Always-on Linux with zero-downtime releases: systemd blue-green slots. Ask the user before choosing for them.
3. **Start and verify.** Run the selected installer or launcher, then require a healthy response from `curl -fsS http://127.0.0.1:18880/api/health` and a successful `./bin/crewdeck-subagent --list`. Report PASS/FAIL with the actual evidence.
4. **Configure at least one engine and a cost boundary.** Guide the user through native CLI login, or add a custom OpenAI / Responses / Anthropic API provider. Set a daily or total API cost limit. Do not invent subscriptions, copy secrets into documentation, or treat quota forecasts as billing truth.
5. **Avoid common pitfalls.** Docker images do not include host-installed CLIs, Node.js, or Chromium. On small-memory machines, leave dual local title models and Playwright disabled. For public deployment, use HTTPS reverse proxying plus password mode, and never expose `/internal/*` or `/__router__/*` through Tailscale Serve, Caddy, or another proxy.

The full protocol is in [`docs/AGENT_START.md`](docs/AGENT_START.md); the built-in setup skill is [`skills/builtin/crewdeck-setup/SKILL.md`](skills/builtin/crewdeck-setup/SKILL.md).

<a id="requirements"></a>

## 2. System Requirements (CPU / RAM / Disk / Software)

CrewDeck itself is lightweight. The main variables are how many engines run at once, whether you enable Chromium or local title models, and how large your repositories are. The tiers below are practical starting points, not artificial minimums.

| Profile | CPU | RAM (memory / 运存) | Disk | Swap | Expected workload |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Light single user / minimum viable** | 1–2 cores | **2 GB minimum; 3–4 GB recommended** | **30 GB SSD** | 2 GB | One custom API provider or one native CLI; small-to-medium repositories; no local title model or Playwright |
| **Recommended daily multi-engine** | **4 cores** | **8 GB** | **60–80 GB SSD** | 4–8 GB | 2–4 engines or subagents in parallel; optional lightweight local title model; everyday multi-repository work |
| **High concurrency / browser QA + local models** | **8–16 cores** | **16–32 GB** | **150–250 GB NVMe/SSD** | 8–16 GB | 4–8 parallel subagents; multiple Node/MCP tools; Playwright/Chromium; dual local title models; blue-green releases; large repositories |

Four practical notes:

- **No GPU and no external database are required.** CrewDeck uses local SQLite for conversations, leases, settings, attachments metadata, and the usage ledger.
- **RAM is the main runtime cost.** Budget for the Hub process, concurrent Node/CLI/MCP processes, optional Chromium, optional local title models, and the short overlap between blue and green slots during a release.
- **Disk is mainly repositories and toolchains.** Workspaces and `node_modules`, installed CLIs, Chromium, local model weights, SQLite/WAL files, and the bounded attachment cache are the large consumers. Keep backups outside the repository.
- **Software and network.** Python 3.11+ is required for source installs. Git is strongly recommended. Node.js 22+ is needed only to rebuild the frontend from `static/src/`. Native engines need outbound HTTPS access or a working proxy; browser QA additionally needs a compatible Chromium installation.

<a id="architecture"></a>

## 3. Architecture & Interface Preview

CrewDeck keeps a fixed HTTP entrypoint, a local control plane, native CLI execution, and explicit network exits. In blue-green mode the router owns `127.0.0.1:18880`, switches new work to the active slot, and keeps existing conversations attached to the draining slot until they finish.

<img alt="CrewDeck v1.3.0 architecture: clients, control plane, native engines, safe exits, and blue-green routing" src="docs/images/architecture.svg" width="100%">

### 3.1 Light workbench

Workspace groups, the main conversation stream, parallel subagent cards, and the context/exit status bar in one view.

<img alt="CrewDeck light workbench with workspace groups, main conversation, and parallel subagent cards" src="docs/images/01-workbench-light.png" width="100%">

### 3.2 Dark subagent drill-down

Dark mode with the main reviewer/executor split, a step-level subagent trace drawer, and a unified diff view.

<img alt="CrewDeck dark mode with subagent detail drawer and unified diff" src="docs/images/02-subagent-drilldown-dark.png" width="100%">

### 3.3 Usage analytics

A lightweight local usage ledger with 7/30-day trends, cache-hit rate, and rankings by service, model, and account.

<img alt="CrewDeck usage analytics with trends, cache hit rate, and service model account rankings" src="docs/images/03-usage-analytics.png" width="100%">

### 3.4 Settings and exits

The settings sidebar for multi-engine account pools, per-account concurrency, and Fail-Closed exit routing.

<img alt="CrewDeck settings sidebar with account pools, concurrency controls, and safe exits" src="docs/images/04-settings-exits.png" width="100%">

### 3.5 IM channels

Multi-instance WeChat, Feishu, and Telegram configuration, with interactive questions delivered directly to chat.

<img alt="CrewDeck IM channel settings for WeChat Feishu and Telegram" src="docs/images/05-im-channels.png" width="100%">

### 3.6 Mobile PWA

Mobile conversations and composer adaptation for the installable PWA.

<img alt="CrewDeck mobile PWA conversation and composer" src="docs/images/06-mobile-pwa.png" width="100%">

### 3.7 Native client connection

The shared connection page used by the six native clients.

<img alt="CrewDeck six-client native connection page" src="docs/images/07-client-connect.png" width="100%">

<a id="v130"></a>

## 4. v1.3.0 Core Capabilities & Recent Highlights

v1.3.0 focuses on more reliable parallel work, clearer account and cost control, better remote interaction, and releases that do not interrupt active conversations.

| Area | What v1.3.0 adds or improves |
| :--- | :--- |
| **Multi-engine integration + public ACP runtime** | Native CLI drivers and the universal ACP runtime share streaming, permissions, resume, cancellation, and process cleanup. The official ACP catalog remains discoverable offline and can be refreshed online. |
| **Qoder + WorkBuddy dual-site** | Qoder joins the discoverable engine set. WorkBuddy exposes China and international sites as logical engines while sharing native account storage and site-aware routing. |
| **Reviewer/worker parallelism + account concurrency** | Run 1/2/4/6/8 parallel workers with scoped write locks and objective verification. Per-account concurrency slots balance eligible work while respecting explicit account locks and exit capacity. |
| **Account API Key lifecycle + 429 cooldown** | Supported engines use one account-level flow to set, inspect, mask, and clear API Keys. Rate-limit errors enter a visible cooldown instead of repeatedly hammering the same account. |
| **On-demand local file fetch** | The PC companion agent can fetch one allowed file when needed rather than synchronizing an entire disk. Transfers are chunked and constrained by workspace and path rules. |
| **Lightweight SWR usage ledger** | Stale-while-revalidate reads keep the usage view responsive. Failed rounds are excluded from completed-turn totals, and cross-slot writes refresh the event stream. |
| **IM multi-instance + direct questions** | Multiple WeChat, Feishu, and Telegram instances have independent pairing, routing, and runtime state. Main-thread and subagent questions can be answered directly in chat. |
| **Four-viewport UI + streaming debounce** | Desktop light/dark, iPad, and mobile layouts keep controls visible; streaming updates are batched to reduce redundant rendering without losing tool or question state. |
| **Blue-green draining + lease recovery** | The router switches slots without moving active conversations. Heartbeat leases protect running work, and startup recovery reaps only orphaned or expired runs. |

The release also retains the v1.x foundations: Hub/Executor/Advisor delegation, `/relay`, `/monitor`, Meta Muse Spaces, long-term memory, action approvals, event connectors, Dot / Muse proactive assistants, six native clients, local usage accounting, and the privacy audit gate.

<a id="downloads"></a>

## 5. Download Six Native Clients & Desktop Installers

<p align="center">
  <a href="https://github.com/2094163043/CrewDeck/releases/latest">
    <img alt="Get CrewDeck on GitHub" src="docs/images/get-it-on-github.svg" width="260">
  </a>
</p>

Official v1.3.0 builds are on [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest); the tagged release is [v1.3.0](https://github.com/2094163043/CrewDeck/releases/tag/v1.3.0).

| Platform | Client | Package |
| :--- | :--- | :--- |
| **Windows** | Tauri v2 desktop | `.exe` (x64) |
| **macOS** | Tauri v2 desktop | `.dmg` (arm64 / x64) |
| **Linux** | Tauri v2 desktop | `.AppImage` / `.deb` (x64 / ARM64) |
| **Android** | Native app | Signed `.apk` |
| **iOS** | Native app | `.ipa` / TestFlight when the optional build is enabled |
| **HarmonyOS** | Native ArkWeb app | `.hap` when the optional build is enabled |
| **Web / PWA** | Browser or installable web app | Self-hosted workbench |

Desktop packages embed the backend engine and the PC local-file companion plugin. First launch chooses a local workbench or a remote server; later launches reuse that profile. Mobile clients use the shared multi-server connection page, and PWA remains available on every platform.

Desktop and Android are required release jobs; iOS and HarmonyOS are optional. Check the assets actually attached to the release. Keep the previous installer and a compatible data backup before upgrading. Windows builds are not commercially signed and macOS builds are not notarized; see the [guide](docs/GUIDE.md#first-launch-notes) and [code signing policy](docs/code-signing-policy.md).

<a id="run"></a>

## 6. Run from Source, Docker & systemd

### Source quick start

Python 3.11+ is required. Node.js 22+ is only needed when rebuilding the frontend.

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
./start.sh                 # Linux / WSL
# Windows: start.bat
# macOS: ./start.command
```

Or create the virtual environment manually:

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

Open `http://127.0.0.1:18880` and verify:

```bash
curl -fsS http://127.0.0.1:18880/api/health
./bin/crewdeck-subagent --list
```

### Docker Compose

Docker Compose is a good fit for custom API providers or containerized workspaces:

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
docker compose up -d
```

The image does not include native CLIs, Node.js, or Chromium from the host. If you need host-installed CLIs or browser QA, use the source or systemd route and install those dependencies explicitly.

### systemd blue-green deployment

For an always-on Linux host, install the units in `deploy/systemd/` and use the deployment script instead of restarting the service directly:

```bash
cd /opt/crewdeck
./scripts/bluegreen_deploy.sh --bootstrap  # first migration, maintenance window only
./scripts/bluegreen_deploy.sh              # normal release
./scripts/bluegreen_deploy.sh --wait       # release and wait for the old slot to drain
./scripts/bluegreen_deploy.sh --status     # active slot, drain progress, and queue
./scripts/bluegreen_deploy.sh --rollback   # print non-destructive rollback guidance
```

Keep the reverse proxy pointed at the fixed router on `127.0.0.1:18880`. Do not proxy the internal control endpoints. See the [deployment guide](docs/GUIDE.md#two-deployment-modes--one-workbench).

### Common CLI commands

`crewdeck-subagent` is the current command; `tailai-subagent` remains a compatibility alias.

```bash
./bin/crewdeck-subagent --list
./bin/crewdeck-subagent --harness codex --cwd ./repo --mode plan "Review cache concurrency risks"
./bin/crewdeck-subagent --harness claude --cwd ./repo --mode auto "Implement the fix and tests" \
  --allowed-paths src/cache,tests/test_cache.py --verify-cmd "pytest -q" --json
./bin/crewdeck-subagent --inspect <run_id>
./bin/crewdeck-subagent --resume <run_id> --mode auto "Add the missing edge-case test"

# Compatibility alias
./bin/tailai-subagent --list

# Step-level telemetry
./bin/crewdeck-cli-monitor --list --limit 15
./bin/crewdeck-cli-monitor --thread <thread_id>

# Privacy gate
python scripts/privacy_audit.py --root .
```

For public access, use HTTPS reverse proxying with `HUB_ACCESS_MODE=password`. Keep `/internal/*` and `/__router__/*` on loopback only.

<a id="docs"></a>

## 7. Documentation, Boundaries & License

- [Full Guide](docs/GUIDE.md) · [完整使用文档](docs/GUIDE_zh_CN.md)
- [Agent Start Protocol](docs/AGENT_START.md) · [Workflow Interview](docs/WORKFLOW_INTERVIEW.md)
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)
- [Client source and build guide](clients/README.txt) · [Code Signing Policy](docs/code-signing-policy.md)

**Capability boundaries.** Native CLIs must be installed and authorized by the user. ACP extensions still require manual installation. Provider quota and billing pages remain authoritative. CrewDeck does not promise cross-channel failover or turn quota forecasts into billing guarantees. Test exit codes and same-side reviews are evidence, not proof of semantic correctness. Blue-green deployment requires systemd, and the first bootstrap requires an empty maintenance window.

CrewDeck is released under the [MIT License](LICENSE). Report bugs and request features in [GitHub Issues](https://github.com/2094163043/CrewDeck/issues).
