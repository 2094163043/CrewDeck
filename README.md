<div align="center">

<img src="static/icon-512.png" alt="CrewDeck icon" width="88">

# CrewDeck

**v1.4.3 · Dual-mode AI crew workbench for local desktop and VPS servers**

[English](README.md) · [简体中文](README_zh_CN.md)

[![Version](https://img.shields.io/badge/version-v1.4.3-6d5dfc?style=flat-square)](https://github.com/2094163043/CrewDeck/releases/tag/v1.4.3)
[![Release](https://img.shields.io/github/v/release/2094163043/CrewDeck?style=flat-square&label=release)](https://github.com/2094163043/CrewDeck/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/2094163043/CrewDeck/total?style=flat-square&logo=github)](https://github.com/2094163043/CrewDeck/releases)
[![License](https://img.shields.io/github/license/2094163043/CrewDeck?style=flat-square)](LICENSE)
[![Python](https://img.shields.io/badge/python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white)](#6-run-from-source-docker--systemd)

[Why CrewDeck](#why) · [AI setup](#ai-setup) · [Requirements](#requirements) · [Architecture & preview](#architecture) · [v1.4.0](#v140) · [Downloads](#downloads) · [Run](#run) · [Docs](#docs)

</div>

<p align="center">
  <img alt="CrewDeck v1.4.0 3D Shiba Inu showcase hero: a dual-mode AI crew workbench for local desktop and VPS servers" src="docs/images/00-hero-showcase.png" width="100%">
</p>

<a id="why"></a>

## Why CrewDeck Exists (Notes from Daily Use)

Once I found myself juggling three or four native AI coding CLIs alongside a handful of API providers every day, something started feeling backward. Different models have obvious strengths—some are great at talking through fuzzy ideas and holding architectural context, while others are fast and cheap enough to grind through code in parallel. Yet each lived in its own terminal tab with its own 5-hour windows, weekly caps, and 429 cooldowns. Instead of directing AI, I was acting as a human router—copy-pasting context across windows, watching for rate limits to switch accounts manually, and babysitting diffs one by one.

That's also why the "put five agents in a group chat and let them debate" style of multi-agent never clicked for me. In real engineering work, bot group chats mostly generate polite filler and context noise. What actually works feels much closer to running a small engineering crew—hence the name CrewDeck: keep one high-judgment model in the main thread as the **lead reviewer** where you align on intent in plain language, then let it split the plan into clean tasks and dispatch them in parallel across different CLI or API workers in the background.

Running this workflow heavily burned enough tokens to teach me a few rules that are now wired directly into the workbench:

First, **never trust a worker's self-report, and never let the same model review code it just wrote**. A model checking its own work almost always slides past the exact same blind spots—or claims "all fixed" before tests even pass. Here, worker submissions run against objective verification commands first; if a check fails, it gets bounced back inside the worker session automatically instead of flooding the main chat with broken half-measures and thousand-line logs. Only after passing automated checks and a read-only blind review does the lead inspect the actual net diff and make the final call.

Second, **keep full context at the top, lock permissions per task, and keep token spend transparent**. Parallel runs fall apart fast if workers step on each other's files, so each task is pinned to explicit allowed paths, with automatic workspace isolation and three-way merge arbitration whenever concurrent edits overlap. And rather than trapping thousands of turns inside one endless thread just to retain memory—where constant worker replies shatter prefix caches and quietly torch your quota—long-term habits and shared rules (`AGENTS.md`) live across sessions, noisy execution logs stay inside worker runs, and auto-compaction plus a local ledger track cache hit rates and account cooldowns in plain sight.

From there, making the exact same codebase run on both a local desktop and a 24/7 VPS was the natural next step: kick off a batch of tasks at your desk, close your laptop, and approve pending questions from your phone via QR relay, WeChat, Feishu, or Telegram while you're away. Open-sourcing CrewDeck is my way of sharing both the workbench and the workflow behind it—for anyone else tired of babysitting terminals.

<a id="ai-setup"></a>

## 1. For AI Agents: Help the User Download, Install & Get Started

**Copy this prompt to any AI coding assistant (Claude Code / Codex / Cursor / Antigravity / Pi, etc.):**

```text
Please help me download, install, and get started with CrewDeck v1.4.3 on this computer or cloud server.

Before starting, read docs/AGENT_START.md and docs/WORKFLOW_INTERVIEW.md in the CrewDeck repository.
Then inspect my hardware and software environment: operating system, CPU cores, available RAM,
free disk space, Python 3.11+, Git, and whether TCP port 18880 is free.
Tell me in plain language which tier fits this machine and how much CPU / RAM / disk it needs.

Next, ask how I want to use it and help me choose one of two modes:
1) Local computer (local mode): prefer downloading the Windows .exe, macOS .dmg,
   or Linux .AppImage / .deb desktop installer directly from GitHub Releases v1.4.3
   (the backend engine is bundled, so it runs on double-click); alternatively git clone
   the source and run start.bat / start.command / start.sh.
2) Cloud server (vps mode): recommend Docker Compose or single-instance systemd
   (listening on 18880), paired with an HTTPS reverse proxy or Tailscale for remote access.

Once installed, walk me through how to use it:
- Complete the 3-step first-run onboarding (or choose to connect to a remote server);
- Bind an existing CLI engine or configure a custom API provider;
- Use the reviewer/worker split for parallel dispatch in the main conversation, and
  choose the managed_auto permission mode when appropriate;
- When leaving the computer, use QR-code relay on your phone or bind an IM channel
  to continue from chat.

Explain each command before running it, and wait for my explicit confirmation before
changing configuration, exposing public access, or performing high-risk actions.
```

### Machine-readable quick summary for AI agents

```yaml
repo: https://github.com/2094163043/CrewDeck
release_latest: https://github.com/2094163043/CrewDeck/releases/latest
release_tag_v1_4_3: https://github.com/2094163043/CrewDeck/releases/tag/v1.4.3
modes:
  local:
    intent: local desktop / personal computer
    install:
      - desktop installer (Windows .exe / macOS .dmg / Linux .AppImage / .deb; backend bundled, double-click to run)
      - source launch: git clone, then start.bat / start.command / start.sh
    start_after_install: complete the 3-step onboarding on first launch; listens on 127.0.0.1:18880 by default
  vps:
    intent: 24/7 cloud server
    install:
      - docker compose up -d
      - single-instance systemd (listening on 18880)
    start_after_install: front with an HTTPS reverse proxy or Tailscale; enable password mode for public access
default_port: 18880
health_check: curl -fsS http://127.0.0.1:18880/api/health
config_files:
  - data/ (SQLite database, conversations, leases, settings, usage ledger, and attachment metadata)
  - .env / docker-compose.yml / deploy/systemd/ (depending on the deployment route)
onboarding_flow:
  - 3-step first-run onboarding, or connect to a remote server
  - bind an existing CLI engine or a custom API provider
  - parallel reviewer/worker dispatch, with managed_auto permission mode when appropriate
  - QR-code relay on mobile or bind an IM channel
security_red_lines:
  - never write API keys, passwords, or tokens into documentation, code, or public repositories
  - public access must use an HTTPS reverse proxy with HUB_ACCESS_MODE=password
  - never expose internal control endpoints to the public internet or a reverse proxy
  - do not enable multi-way parallelism, Playwright, and local title models together on small-memory machines
```

The full protocol is in [`docs/AGENT_START.md`](docs/AGENT_START.md); the built-in setup skill is [`skills/builtin/crewdeck-setup/SKILL.md`](skills/builtin/crewdeck-setup/SKILL.md).

<a id="requirements"></a>

## 2. System Requirements & Hardware Thresholds (CPU / RAM / Disk / Software)

CrewDeck itself is lightweight. The main variables are how many engines run at once, whether the Playwright live observer is enabled, and how large your repositories are. The three tiers below are practical starting points:

| Profile | CPU | RAM (memory) | Free disk | Expected workload |
| :--- | :--- | :--- | :--- | :--- |
| **Light local experience (local single-engine chat)** | 2 cores | **4 GB** (≥ 1.5 GB free) | **2 GB** (desktop installer is about 150–250 MB) | Personal computer, one native CLI or API provider, everyday single-session chat |
| **Recommended daily development (local/vps multi-engine + 2–4 parallel subagents)** | 4 cores | **8 GB** (≥ 4 GB free) | **10 GB** (including logs / cache / workspaces) | 2–4 engines or subagents in parallel, everyday multi-repository development and review |
| **Heavy concurrency / full-featured VPS (6–8 parallel runs + Playwright live observer + video attachments)** | 4–8 cores | **16 GB** | **20 GB+ SSD** | 6–8 parallel subagents, browser QA, video attachment playback, and multiple IM channels |

Software and environment prerequisites:

- **Desktop installers work out of the box.** Windows `.exe`, macOS `.dmg`, and Linux `.AppImage` / `.deb` bundle the backend engine; no Python install or manual database setup is needed.
- **Source and VPS deployments.** Require Python 3.11+ and Git; the Docker route only needs Docker and Docker Compose. Node.js 22+ is only needed to rebuild the frontend from `static/src/`.
- **Engines and browsers are installed on demand.** Native CLI engines must be installed and signed in by the user; the Playwright live observer and browser QA require Playwright Chromium.
- **No GPU and no external database are required.** CrewDeck uses local SQLite for conversations, leases, settings, attachment metadata, and the usage ledger. Disk is mainly consumed by repositories, toolchains, and attachment caches; keep backups outside the repository.
- **RAM is the main runtime cost.** Leave headroom for the Hub process, concurrent Node / CLI / MCP processes, optional Chromium, and local title models.

<a id="architecture"></a>

## 3. Architecture & v1.4.0 Interface Preview

CrewDeck v1.4.0 uses a single-instance, dual-mode architecture: the same codebase adapts automatically to a local desktop (local) or a cloud server (vps), built around a fixed HTTP entrypoint (default `18880`), a local control plane, native CLI execution, and explicit network exits.

<p align="center">
  <img alt="CrewDeck v1.4.0 single-instance dual-mode architecture: clients, control plane, native engines, and safe exits" src="docs/images/architecture.svg" width="100%">
</p>

### 3.1 New light workbench

v1.4.0 uses minimal top and bottom bars with a calmer workspace layout; the main conversation stream, parallel subagent cards, and usage status share one view.

<img alt="CrewDeck v1.4.0 light workbench with minimal top and bottom bars, workspaces, and parallel subagent cards" src="docs/images/01-workbench-light.png" width="100%">

### 3.2 Dark mode and subagent drill-down

Dark mode with the reviewer/worker split, a step-level subagent trace drawer, a unified diff view, and managed_auto permission status.

<img alt="CrewDeck v1.4.0 dark mode with subagent detail drawer, managed_auto permissions, and unified diff" src="docs/images/02-subagent-drilldown-dark.png" width="100%">

### 3.3 Usage ledger and quota dashboard

The local ledger shows 7/30-day trends, cache-hit rate, and rankings by service, model, and account, alongside AGY Google Workspace Team quota parsing and Dots quota warnings.

<img alt="CrewDeck v1.4.0 usage dashboard with trends, cache hit rate, account quotas, and Dots quota warnings" src="docs/images/03-usage-analytics.png" width="100%">

### 3.4 Settings, themes, and safe exits

The settings sidebar manages multi-engine account pools, per-account concurrency, the three built-in visual styles with custom accent color, and Fail-Closed safe exits.

<img alt="CrewDeck v1.4.0 settings sidebar with account pools, theme styles, concurrency controls, and safe exits" src="docs/images/04-settings-exits.png" width="100%">

### 3.5 IM channels

Multi-instance WeChat, Feishu, and Telegram configuration, with interactive questions delivered directly to chat.

<img alt="CrewDeck v1.4.0 IM channels with multi-instance WeChat, Feishu, and Telegram configuration" src="docs/images/05-im-channels.png" width="100%">

### 3.6 Mobile PWA and QR-code relay

Mobile conversations and composer adapted across all four viewports, installable as a PWA, with LAN and Tailscale QR-code relay.

<img alt="CrewDeck v1.4.0 mobile PWA conversation and QR-code relay" src="docs/images/06-mobile-pwa.png" width="100%">

### 3.7 Unified six-client connection page

The shared connection page used by the Windows, macOS, Linux, Android, iOS, and HarmonyOS native clients.

<img alt="CrewDeck v1.4.0 unified six-client native connection page" src="docs/images/07-client-connect.png" width="100%">

### 3.8 Local first-run onboarding and QR-code relay

The 3-step first-run onboarding for the local desktop, covering environment checks, engine binding, and local / remote mode selection.

<img alt="CrewDeck v1.4.0 local 3-step first-run onboarding and QR-code relay" src="docs/images/08-local-first-run.png" width="100%">

<a id="v140"></a>

## 4. v1.4.0 Core Capabilities & Highlights

v1.4.0 converges the runtime into **one instance with Local / VPS dual modes**, and delivers a focused round of upgrades across local desktop feel, permission gating, quota governance, and multi-device experience.

| Area | What v1.4.0 adds or improves |
| :--- | :--- |
| **Local / VPS dual runtime** | One codebase adapts to local desktop and cloud servers. Desktop installers bundle the backend and start in local mode by default, and can connect to a remote VPS at any time. |
| **Three built-in visual styles + custom accent color** | Default, cool-geek Linear, and warm Paper styles, plus a custom accent color, minimal top and bottom bars, and anti-jitter experience across four viewports. |
| **ActionGate managed_auto** | A Fail-Closed permission gate that automatically allows low-risk actions within the authorized scope and denies anything outside it pending confirmation. |
| **AGY quota parsing + Dots auto circuit breaker** | Parses AGY Google Workspace Team quotas; Dots automatically trips the breaker at 90% usage to stop further consumption. |
| **Local desktop feel** | 3-step first-run onboarding, a zero-latency Cmd+K command palette, local preview element annotation, and LAN / Tailscale QR-code relay. |
| **VPS right-side Playwright live observer** | Watch browser execution live in a right-side panel in VPS mode for remote QA. |
| **Persistent multi-tab hidden side terminal** | The side terminal supports multiple tabs and persists when hidden, so switching sessions does not lose terminal state. |
| **Daily first-use model refresh per account** | Each account refreshes its available model list automatically on its first use each day. |
| **200 MiB video attachments in a single message** | Upload and play video attachments up to 200 MiB within a single message. |

v1.4.0 also retains the v1.x foundations: multi-engine integration and the public ACP runtime, reviewer/worker parallelism, account and cost controls, multi-instance IM, six native clients, the local usage ledger, long-term memory, and the privacy audit gate.

<a id="downloads"></a>

## 5. Download Six Native Clients & Desktop Installers (.exe / .dmg / .AppImage / .deb / .apk)

<p align="center">
  <a href="https://github.com/2094163043/CrewDeck/releases/latest">
    <img alt="Get CrewDeck on GitHub" src="docs/images/get-it-on-github.svg" width="260">
  </a>
</p>

Official v1.4.0 builds are on [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest); the tagged release is [v1.4.0](https://github.com/2094163043/CrewDeck/releases/tag/v1.4.0).

| Platform | Client | Package |
| :--- | :--- | :--- |
| **Windows** | Tauri v2 desktop | `.exe` (x64) |
| **macOS** | Tauri v2 desktop | `.dmg` (arm64 / x64) |
| **Linux** | Tauri v2 desktop | `.AppImage` / `.deb` (x64 / ARM64) |
| **Android** | Native app | Signed `.apk` |
| **iOS** | Native app | `.ipa` / TestFlight when the optional build is enabled |
| **HarmonyOS** | Native ArkWeb app | `.hap` when the optional build is enabled |
| **Web / PWA** | Browser or installable web app | Self-hosted workbench |

Desktop packages embed the backend engine and start in local mode automatically on double-click, with no Python install required. First launch chooses a local workbench or a remote VPS; later launches reuse that profile. Mobile clients use the shared multi-server connection page, and PWA remains available on every platform.

Desktop and Android are required release jobs; iOS and HarmonyOS are optional. Check the assets actually attached to the release. Keep the previous installer and a compatible data backup before upgrading. Windows builds are not commercially signed and macOS builds are not notarized; see the [guide](docs/GUIDE.md#first-launch-notes) and [code signing policy](docs/code-signing-policy.md).

<a id="run"></a>

## 6. Run from Source, Docker & Single-Instance systemd

### Source quick start

Source installs require Python 3.11+ and Git; Node.js 22+ is only needed when rebuilding the frontend.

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

### Docker Compose (vps single instance)

Docker Compose is a good fit for a single instance on a cloud server, or for custom API providers and containerized workspaces:

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
docker compose up -d
```

The image does not include native CLIs, Node.js, or Chromium from the host. If you need host-installed CLIs, the Playwright observer, or browser QA, use the source or systemd route and install those dependencies explicitly.

### Single-instance systemd (always-on VPS on 18880)

For an always-on Linux host, use the single-instance units in `deploy/systemd/` and listen on `127.0.0.1:18880`:

```bash
sudo cp deploy/systemd/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now crewdeck
sudo systemctl status crewdeck
```

To upgrade, pull the new code and restart the single instance. Keep the reverse proxy pointed at `127.0.0.1:18880`, and do not proxy internal control endpoints. See the [deployment guide](docs/GUIDE.md#two-deployment-modes--one-workbench).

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

For public access, use HTTPS reverse proxying with `HUB_ACCESS_MODE=password`. Keep internal control endpoints on loopback only.

<a id="docs"></a>

## 7. Documentation, Boundaries & License

- [Full Guide](docs/GUIDE.md) · [完整使用文档](docs/GUIDE_zh_CN.md)
- [Agent Start Protocol](docs/AGENT_START.md) · [Workflow Interview](docs/WORKFLOW_INTERVIEW.md)
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)
- [Client source and build guide](clients/README.txt) · [Code Signing Policy](docs/code-signing-policy.md)

**Capability boundaries.** Native CLIs must be installed and authorized by the user. ACP extensions still require manual installation. Provider quota and billing pages remain authoritative. CrewDeck does not promise cross-channel failover or turn quota forecasts into billing guarantees. Test exit codes and same-side reviews are evidence, not proof of semantic correctness.

CrewDeck is released under the [MIT License](LICENSE). Report bugs and request features in [GitHub Issues](https://github.com/2094163043/CrewDeck/issues).
