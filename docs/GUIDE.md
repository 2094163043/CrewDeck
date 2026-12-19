# CrewDeck Documentation & Architecture Guide

[← Back to README](../README.md) · [简体中文文档](GUIDE_zh_CN.md)

---

## Supported Native AI CLIs

CrewDeck drives official native CLI processes installed on your machine rather than reducing them to generic chat-completion wrappers. Your existing OAuth sessions, subscription quotas, file/command toolchains, MCP servers, Skills, native plugins, and `/` slash commands continue to be managed natively by each CLI. For AI-agent-driven setup, see the [Agent Start Protocol](AGENT_START.md). CrewDeck v1.4.0 adds dual `local` / `vps` runtime profiles (`HUB_RUNTIME_PROFILE`), Default / Linear / Paper visual themes with accent color, the `managed_auto` permission gate, AGY Google Workspace Team quota and Dots 90% quota circuit breaker, local first-run onboarding / Cmd+K / preview annotations / LAN QR handoff, the VPS Playwright live observation window, multi-tab side-hidden terminals, 200 MiB video attachments, and daily automatic model refresh per account; it retains Qoder, WorkBuddy China/international sites, per-account concurrency balancing, unified account API Key lifecycle, 429 cooldowns, on-demand local file fetch, IM multi-instance routing, and Agent OS capabilities.

## System Requirements

| Profile | CPU | RAM | Disk | Swap | Suggested use |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Light single user / minimum viable | 1–2 cores | 2 GB minimum; 3–4 GB recommended | 30 GB SSD | 2 GB | One CLI or API provider; no local title model or Playwright |
| Recommended daily multi-engine | 4 cores | 8 GB | 60–80 GB SSD | 4–8 GB | 2–4 parallel engines/subagents; optional lightweight local title model |
| High concurrency / browser QA + local models | 8–16 cores | 16–32 GB | 150–250 GB NVMe/SSD | 8–16 GB | 4–8 subagents, Chromium / Playwright, dual local title models |

No GPU or external database is required; CrewDeck uses SQLite. RAM is mainly the Hub plus concurrent Node/CLI/MCP processes, optional Chromium/local title models, and the VPS Playwright observation window. Disk is mainly repositories, `node_modules`, CLIs, model weights, SQLite/WAL, and the bounded attachment cache. Source installs require Python 3.11+; Git is strongly recommended; Node.js 22+ is only needed to rebuild the frontend. Desktop installers embed the backend engine and do not require Python.

## Cost, Quota & Account Boundaries

The local usage ledger records tokens, cache hits, TTFT/TPS, context use, available quota windows, and equivalent cost. Quota cards and forecasts help you plan; they do **not** dispatch work automatically. Within a channel, explicit account locks remain authoritative while concurrency slots balance eligible work and 429 cooldowns temporarily skip rate-limited accounts. Custom API channels can enforce daily and total cost limits, blocking requests at the configured limit (and blocking requests that cannot be safely metered when a limit is configured). Provider quota and billing pages remain authoritative. CrewDeck does not promise cross-channel failover or turn forecasts into billing guarantees.

| Driver ID | Native CLI | Detection Check | Credential & Multi-Account Reuse |
| :--- | :--- | :--- | :--- |
| `claude` | Claude Code | `command -v claude && claude --version` | Reuses terminal login; supports native login via built-in PTY |
| `codex` | OpenAI Codex | `command -v codex && codex --version` | Reuses terminal OAuth / API key; same-channel accounts have explicit selection and lock boundaries |
| `agy` | Google Antigravity / Gemini | `command -v agy && agy --version` | Reuses native AGY login via built-in PTY QR/OAuth |
| `dsh` | DeepSeek Harness | `command -v dsh && dsh --version` | Reads `~/.dsh/.credentials.yaml`; configure interactively via `./bin/dsh-auth` |
| `droid` | Factory Droid | `command -v droid && droid --version` | Reuses Droid terminal login or native authorization flow |
| `pi` | Pi Coding Agent | `command -v pi && pi --version` | Reuses native Pi config, skills, and plugins |
| `kimi` | Kimi Code | `command -v kimi && kimi --version` | Reuses Kimi CLI login and subscription quota |
| `glm` | GLM Coding | `command -v glm && glm --version` | Reuses GLM Coding login and Coding Plan quota |
| `workbuddy` | WorkBuddy China | `command -v workbuddy && workbuddy --version` | Reuses native China-site accounts; account selection, locks, and concurrency are explicit |
| `workbuddy_intl` | WorkBuddy International | `command -v workbuddy && workbuddy --version` | Shares native account storage with site-aware routing for international accounts |
| `qoder` | Qoder | `command -v qoder && qoder --version` | Reuses the native Qoder CLI login and toolchain |
| `muse` | Meta Muse | `command -v muse && muse --version` | Reuses native Muse login and settings |
| `openclaw` | OpenClaw | `command -v openclaw && openclaw --version` | Reuses native OpenClaw agent config and toolchain |
| Custom Provider | OpenAI / Responses / Anthropic API | Settings → Models & Accounts | No native CLI needed; configure Base URL, wire protocol, model, and API key |

Verify available engines from the terminal:

```bash
./bin/crewdeck-subagent --list
# Compatibility alias: ./bin/tailai-subagent --list
```

### Official ACP Registry 1.0.0 & Universal ACP Runtime

CrewDeck ships a slim **47-entry Apache-2.0 official snapshot** of the ACP Registry. Core engines are mapped to their existing drivers, legacy duplicate IDs are filtered, and the remaining **36 deduplicated ACP extensions** are exposed as `ext:<id>` engines. The bundled snapshot keeps discovery available offline; an online refresh can bring in newer registry metadata without replacing the native core drivers.

| View field | Meaning |
| :--- | :--- |
| Official ACP | Entry comes from the official registry and uses ACP rather than a generic headless wrapper |
| Latest / local version | Registry version beside the version detected on this machine |
| Host architecture / ARM64 | Normalized target such as `linux-aarch64`, plus an explicit compatibility warning when no matching binary exists |
| Terminal manual install | Copyable npm/uvx command or official download guidance; CrewDeck never runs the installer for you |
| Snapshot / sync time | Whether the catalog is using the built-in snapshot or the last successful online cache; sync time is shown in UTC+8 |

**Enable an extension or roll back:**

1. Open **Settings → Extensions & Automation → CLI / ACP Auto-discovery**.
2. Select **Sync official ACP catalog**. The workbench calls `POST /api/cli-discovery/sync-registry`; a failed request keeps the previous cache or built-in snapshot.
3. Search or filter by **Official ACP**, check the host architecture and ARM64 badge, then copy the manual install command into your own terminal.
4. After installation and the CLI's own login/authorization, select **Rescan** and enable the row. It appears in the model picker and scheduling list as `ext:<id>`.
5. Run a small **Plan** task first, then an **Auto** task inside a disposable workspace. Send a follow-up to verify multi-turn context, and inspect the tool timeline for permission decisions.
6. To fall back, disable the extension and select the built-in driver again. Disabling does not uninstall the CLI or delete its credentials.

The shared ACP client covers streaming text, thinking, plans, tool calls and usage; **Plan** allows only explicitly read-only tools and rejects unknown or write/execute requests, while **Auto** approves scoped read-write operations. Session load/resume is attempted before a safe new-session fallback, and completed or cancelled turns clean up their processes. The directory layout is verified on desktop light/dark, iPad and mobile viewports so rows, buttons, install hints and sync time are not clipped.

### Kimi Code CLI 2.10.0 Resident ACP

Kimi Code CLI **2.10.0** is driven through `kimi acp` by default. The resident adapter pools connections while isolating them by account, model, proxy and CLI home; coding models use a **256K (262,144-token) context window**. CrewDeck reads the current `.kimi-code` directory first and falls back to the legacy `.kimi` layout.

**Install and verify the CLI:**

```bash
npm install -g @moonshot-ai/kimi-code@2.10.0
kimi --version                    # Expected: 2.10.0
```

**Choose one authorization mode:**

- **OAuth (recommended for subscription quotas):** run `kimi login`, then follow the terminal prompts for **kimi.com (China)** or **kimi.ai (international)**. CrewDeck reuses the resulting native credentials and can display **5h / 7d quota snapshots**; provider pages remain authoritative.
- **Native API Key:** use **Configure Kimi authorization** in the workbench, or inject the following variables through a secure process environment. Replace the placeholders locally and never commit or paste real keys into documentation or logs.

```bash
export KIMI_MODEL_API_KEY='YOUR_KIMI_CODING_KEY'
export KIMI_MODEL_BASE_URL='https://api.kimi.com/coding/v1'      # China
export KIMI_MODEL_NAME='kimi-for-coding'
# International site: https://api.kimi.ai/coding/v1
```

**Verify the resident ACP path:**

1. Confirm `kimi` is installed and authorized in CLI discovery or **Settings → Models & Accounts**.
2. In a disposable workspace, run a **Plan** request that asks Kimi to inspect files only. It must not edit files or execute write commands; write/execute permission requests are rejected.
3. Run an **Auto** request with a small, explicitly allowed change. Tool calls should appear in the timeline and the change should stay inside the requested workspace.
4. Send a follow-up referring to the previous answer to verify session continuity. If resume/load is unavailable or stale, the adapter safely creates a new session.
5. Refresh the quota view and check the available **5h / 7d** windows. Quota display is informational and does not dispatch or rotate accounts automatically.

Native slash commands and compaction-only requests intentionally use the one-shot Kimi CLI path because those flows are not handled by the resident ACP adapter; ordinary conversation, plan/auto permissions, thinking, usage and multi-turn continuation stay on ACP.

## v1.4.0 Runtime Profile, Account, File & IM Controls

### Local vs VPS Runtime Profiles (`HUB_RUNTIME_PROFILE`)

CrewDeck v1.4.0 distinguishes `local` and `vps` profiles through the `HUB_RUNTIME_PROFILE` environment variable. Desktop installers (Windows / macOS / Linux) and the desktop shell default to `local`, exposing local file picking and preview annotations while hiding server-only options; cloud servers and containers default to `vps`, keeping exit nodes, PC Bridge, and the admin panel. An explicit `local` or `vps` value takes precedence; unknown values fall back conservatively to `vps`.

### Three Visual Themes and Accent Color

Settings → Appearance offers three visual presets: Default, Linear (calm technical), and Paper (warm paper), plus a custom accent color. Presets change visual hierarchy, surface tone, and atmosphere without altering layout, and the choice is persisted and synced to signed-in clients.

### Managed Auto (`managed_auto`) Permission Gate

The composer permission selector adds **Managed Auto (`managed_auto`)**: routine read/write actions proceed automatically, while out-of-bounds deletes/edits, high-risk commands, and sensitive actions raise an approval card for confirmation or rejection. If evaluation is unavailable or errors, the gate fails closed and waits for approval. Strict read-only red-line work still uses Plan or manual approval.

### AGY Google Workspace Team Quota & Dots 90% Quota Circuit Breaker

AGY quota probing recognizes Google Workspace Team Standard / Team Premium, Gemini for Business, and similar enterprise plans, displaying Teams Quota / Workspace AI Credits windows (subject to the account's actual plan). Dots proactive tasks enable a default 90% quota guard: when account quota usage reaches the threshold, that dispatch is skipped with a recorded reason; the threshold is configurable per task (1–100, blank or 0 disables) without disturbing the normal schedule.

### First-Run Onboarding, Command Palette, Preview Annotations & LAN QR Handoff

Local `local` mode shows a 3-step first-run guide: choose a workspace, scan local CLIs, and set the default permission mode (recommended: `managed_auto`); it can be skipped and reopened later. The `Cmd/Ctrl+K` command palette aggregates `/split`, `/diff`, Worktree, `AGENTS.md`, Plugin Center, and live file preview; Git Diff and subagent details support inline annotations that can be added to references or sent back for immediate rework. Settings adds **Phone QR Handoff (LAN / Tailscale)**: generate a one-time high-entropy pairing QR code so a phone on the same LAN or Tailnet can scan to reuse the existing PWA and auth cookie; tokens store only a SHA-256 hash, expire after 5 minutes by default, and are single-use.

### VPS Playwright Live Observation Window & Multi-Tab Side-Hidden Terminal

The VPS workbench right dock provides an **Observation Window** tab showing Playwright-driven live browser snapshots; snapshots are stored per conversation and pushed as lightweight WebSocket updates. It is a read-only second screen with no write controls and is disabled by default on small-memory machines. The terminal panel supports multiple tabs and can be hidden to the right side while processes keep running in the background, then restored without interruption.

### 200 MiB Video Attachments & Daily Automatic Model Refresh

Message attachments support video with a combined limit of **200 MiB** per message (requests above the limit return 413); attachment cache and cleanup follow quota rules. On each account's first use of the day, CrewDeck automatically refreshes that account's available model list (enabled by default, can be turned off in Settings), storing per-account sync records to avoid repeated probing.

### Per-account concurrency and 429 cooldown

Each account has a configurable concurrency limit. Cross-process file-lock leases count active work, queue excess requests without running model turns, and disappear automatically when the owning process exits. Explicit account locks and exit capacity still take precedence. A transient 429/rate-limit response puts the account into a short visible cooldown; selection skips it until the cooldown expires instead of retrying the same account blindly. This is same-channel scheduling, not a promise of cross-channel failover.

### Unified account API Key lifecycle

Supported engines expose one account-level flow to set, inspect, mask, and clear API Keys. Responses contain only masked key state. New endpoints reject the legacy clear sentinel and require an explicit clear operation; empty or malformed input is not silently treated as a valid key. Keep real keys in the CLI's credential store or a secure process environment, never in documentation or logs.

### On-demand local file fetch

Desktop packages include the PC companion agent and local-file addon. When a remote workbench needs a file from a synced workspace, the agent can fetch that single allowed file in chunks instead of synchronizing the whole disk. Workspace allowlists, path-escape checks, symlink/reparse-point rejection, sensitive-file denial, and size limits remain enforced. The feature does not provide arbitrary shell execution or whole-disk traversal.

### IM multi-instance and direct questions

WeChat, Feishu, and Telegram support multiple instances. Each instance has its own pairing, routing defaults, allowlist, and runtime state while sharing persistence. Main-thread and subagent questions can be rendered and answered directly in the originating chat; answering resumes the waiting run.

### Lightweight SWR usage ledger

Usage reads use stale-while-revalidate responses to keep the page responsive. Failed rounds are excluded from completed-turn totals. SQLite `data_version` changes refresh `/ws/events`, so analytics and live state do not depend on a full page reload.

## Quick Start (5 Minutes)

### 1. Desktop App or Source Launch

- **Desktop installer (recommended)**: Download the Windows `.exe`, macOS `.dmg`, or Linux `.AppImage` / `.deb` package from [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest); Android `.apk` is available for phone handoff. Desktop builds embed the local backend engine and automatically enable `HUB_RUNTIME_PROFILE=local`—on first launch, pick **Local Workbench** (no Python or Tailscale required) or connect to a remote VPS; subsequent launches reopen your chosen workbench automatically.
- **One-click source launchers**:
  - Windows: double-click `start.bat`
  - macOS: double-click `start.command`
  - Linux / WSL: run `./start.sh`
- **Manual virtual environment** (Python 3.11+):

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

Open `http://127.0.0.1:18880`.

### 2. Recommended Settings (Optional)

**Required:** on first use, select the local workbench or a remote server and ensure at least one CLI engine is logged in or one custom API channel is configured. The remaining recommendations are optional: apply them together from the setup wizard or skip it and reopen it later in Settings.

| Recommendation | Practical setup |
| :--- | :--- |
| **Conversation titles** | AGY / Kimi native CLI titles are preferred and sync automatically with no extra model cost. For Codex / Claude / Pi / Droid and other engines, open **Settings → Conversation Titles** and choose a lightweight model such as `gemini-2.5-flash`, `gpt-5.4-nano`, or a small local offline model. Avoid heavy reasoning models that can hit the **25-second timeout**. Codex supports title write-back to keep native and workbench titles consistent. |
| **Default main model & subagent roles** | Pin your usual default engine and preferred subagent in Settings instead of choosing them for every task. |
| **Workspace rules & completion alerts** | Keep project-specific rules in `AGENTS.local.md`; enable **Settings → Notifications → System desktop notifications** for finished long-running tasks. |
| **Network exit** | Configure a proxy only when your network needs it. If direct access works, leave the exit unchanged. |

### 3. Desktop EXE First Launch & Local Onboarding

The Windows desktop installer has a two-step first launch:

1. **Connection picker — required.** Choose **Use Local Workbench** or **Connect to Remote VPS**.
2. **Recommended Setup Wizard — optional.** After entering the workbench, the wizard appears automatically. Select **Apply Recommended Settings** for a one-click setup, or **Skip for now** to start chatting. Reopen it from Settings whenever you are ready; later launches reuse the selected connection profile.

Local `local` mode also shows a 3-step first-run guide: choose a workspace directory → scan and confirm local CLI status → set the default permission mode (recommended: Managed Auto / `managed_auto`). It can be skipped and reopened later.

### 4. Execution Modes & Composer Shortcuts

| Mode | Behavior | Best For |
| :--- | :--- | :--- |
| `Auto` (`读写执行`) | Main CLI directly edits files and runs commands | Clear fixes, refactoring, and automated builds |
| `Plan` (`只读规划`) | Read-only inspection and plan first; approve to execute | Reviewing scope and risks before touching files |
| `Delegate` (`主审子做`) | Main model plans & reviews read-only; delegates writes to subagents | Multi-file, cross-engine changes requiring objective diff review |
| `Managed Auto` (`托管自动` / `managed_auto`) | Routine reads/writes proceed; out-of-bounds edits and high-risk commands raise an approval card | Everyday work that needs fewer interruptions while keeping high-risk approval |

| Shortcut | Action |
| :--- | :--- |
| `/` | Live upstream slash commands & skills from the active CLI (e.g. `/compact`) |
| `@` | Search and reference workspace files |
| `@sub:codex`, `@sub:claude` | Dispatch a subagent on a specific engine in the current workspace |
| `Enter` while running | Steer / append instructions into the active turn |
| `Tab` while running | Queue the next message to fire when the current step completes |
| `Ctrl+K` / `⌘K` | Global command palette (`/split`, `/diff`, Worktree, `AGENTS.md`, Plugin Center) |

### 5. CLI Tools

#### `./bin/crewdeck-subagent` — Cross-Engine Delegation

`tailai-subagent` remains available as a compatibility alias.

```bash
./bin/crewdeck-subagent --list
./bin/crewdeck-subagent --harness codex --cwd ./repo --mode plan "Review cache concurrency risks"
./bin/crewdeck-subagent --harness claude --cwd ./repo --mode auto "Implement fix and unit tests" \
  --allowed-paths src/cache,tests/test_cache.py --verify-cmd "pytest -q" --json
./bin/crewdeck-subagent --inspect <run_id>
./bin/crewdeck-subagent --resume <run_id> --mode auto "Add missing edge-case test"

# Advisor gate: exactly three enum values; plain text ≤ 3 KB, no tools, 3 calls per rolling 5h
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "Keep two cache backends or consolidate to one?" --json
# Other values: visual_or_tone / rework_arbitration
# Preflight without consuming a consultation
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate visual_or_tone "Choose a calmer visual direction" --advisor-dry-run --json
# Audited break-glass call (the actual override flag is --advisor-override)
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "Two rework rounds stalled; decide the next step" \
  --advisor-override --advisor-reason "Incident commander approved" --json
```

#### `./bin/crewdeck-cli-monitor` — Step-Level Telemetry

`tailai-cli-monitor` remains available as a compatibility alias.

```bash
./bin/crewdeck-cli-monitor --list --limit 15
./bin/crewdeck-cli-monitor --thread <thread_id>
./bin/crewdeck-cli-monitor --engine codex --session <native_session_id>
./bin/crewdeck-cli-monitor --switch-next workbuddy
```

#### `./bin/dsh-auth` — DeepSeek CLI Credentials

```bash
./bin/dsh-auth           # Set / update / clear DEEPSEEK_API_KEY (0600 permissions)
./bin/dsh-auth --status  # Check credential status without printing plaintext key
```

#### Single-Instance systemd & Docker Deployment (VPS)

```bash
# First-time virtual environment and dependency setup
./start.sh

# Single-instance systemd: use the deploy/systemd/ template and set explicitly
# HUB_RUNTIME_PROFILE=vps
# HUB_HTTP_HOST=127.0.0.1
# HUB_HTTP_PORT=18880
sudo systemctl enable --now crewdeck-hub
sudo systemctl status crewdeck-hub

# Docker Compose (isolated environment or API-only providers)
docker compose up -d
docker compose logs -f crewdeck-hub

# Upgrade: back up data/ and source, replace the release, restart the single instance
sudo systemctl restart crewdeck-hub
curl -fsS http://127.0.0.1:18880/api/health
```

The single-instance service listens only on loopback `127.0.0.1:18880`; Caddy or Tailscale Serve provides the HTTPS entrypoint. Back up `data/` and source before upgrading, and confirm the new release passes syntax checks and health checks.

## Two Deployment Modes · One Workbench

| | **Mode A: Local Desktop / Laptop** | **Mode B: 24/7 VPS / Lab Server** |
| :--- | :--- | :--- |
| **Prerequisites** | No VPS, domain, or Tailscale required; 2 GB RAM minimum, 3–4 GB recommended | Any always-on host; 4 cores / 8 GB recommended for daily multi-engine use |
| **Access** | Embedded desktop app (`HUB_RUNTIME_PROFILE=local`) or `127.0.0.1:18880` | Single-instance systemd or Docker (`HUB_RUNTIME_PROFILE=vps`), Tailscale private access or public password auth |
| **Upgrades** | In-app update or restart | Back up `data/` and source, replace the release, restart the single-instance service |
| **Cross-Device** | Local browser / desktop app | Mobile PWA, six-platform native clients, WeChat/Feishu/Telegram IM |

### VPS Web Workbench Setup (3 Steps)

#### Step 1: Start CrewDeck on your Linux host (`127.0.0.1:18880`)

- **Option 1 — Direct host install (best when using host-installed native CLIs like `claude`, `codex`, `agy`)**:

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
./start.sh
```

For production always-on hosting, install the single-instance unit from `deploy/systemd/` and set `HUB_RUNTIME_PROFILE=vps`, `HUB_HTTP_HOST=127.0.0.1`, and `HUB_HTTP_PORT=18880`. To upgrade, back up `data/` and source, replace the release, then run `sudo systemctl restart crewdeck-hub` and recheck `/api/health`.

- **Option 2 — Docker Compose (fast isolated setup for API providers or containerized workspaces)**:

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
docker compose up -d
cat data/initial_admin_password.txt   # One-time initial password (deleted after first login)
```

#### Step 2: Expose over HTTPS (pick one)

- **Zero-domain private HTTPS via Tailscale Serve (easiest)**:

```bash
tailscale serve --bg http://127.0.0.1:18880
```

Tailscale prints your private `https://<machine>.<tailnet>.ts.net` URL—open it on any laptop, iPad, or phone logged into your Tailnet without buying a domain.

- **Public custom domain via Caddy + password auth**:

Set `HUB_ACCESS_MODE=password` and copy `deploy/Caddyfile.example` to your Caddy config (replacing `hub.example.com` with your domain). Caddy provisions HTTPS automatically and streams SSE/WebSocket responses with `flush_interval -1`.

#### Step 3: Open on Desktop, iPad, and Phone

- **Desktop browser**: Open your URL in Edge or Chrome and click **Install App** in the address bar for a standalone desktop window.
- **iPhone / iPad**: Open in Safari → **Share → Add to Home Screen** for a full-screen PWA.
- **Native clients**: Download the desktop or Android app from GitHub Releases and enter your server URL in the unified connect page.

## Six Native Clients, M4 Icons & Release Rollback

CrewDeck v1.4.0 ships six native clients plus Web/PWA: Windows, macOS, Linux, Android, iOS, and HarmonyOS. Desktop apps embed the backend (automatically `HUB_RUNTIME_PROFILE=local`) and PC local-file plugin; mobile apps use the shared connect page. Official assets are on [GitHub Releases](https://github.com/2094163043/CrewDeck/releases/latest).

- **M4 icons**: `clients/scripts/build_icons.py` renders the shared vector master and platform sizes. Regenerate with `python3 clients/scripts/build_icons.py`.
- **Shared connect UI**: `clients/scripts/sync_connect_assets.mjs` synchronizes Android, iOS, and HarmonyOS assets; check with `node clients/scripts/sync_connect_assets.mjs --check`.
- **Release contents**: desktop and Android are required jobs. iOS (`.ipa` / TestFlight) and HarmonyOS (`.hap`) are optional and may be skipped. Verify the assets actually attached to the release. `SHA256SUMS.txt` verifies packages; update signatures and `releases-manifest.json` support in-app updates.
- **Rollback**: keep the previous installer and a compatible data backup before upgrading. Reinstall the previous package to roll back a native client. For self-hosted deployments, restore the previous source release and the backed-up `data/` directory, then restart the single-instance service.
- **Compatibility**: the upgrade from `tail-ai-hub` preserves `dev.tailai.client`, the Tauri update public key, `window.TailAINative`, and `tailai.servers.v1`. `crewdeck-subagent` is the primary command; keep `bin/tailai-subagent` as its compatibility alias.

### First-launch notes

Windows open-source builds are not commercially signed: choose **More info → Run anyway** if SmartScreen appears. macOS builds are not notarized: run `xattr -dr com.apple.quarantine /Applications/CrewDeck.app` or allow the app in System Settings → Privacy & Security. See the [Code Signing Policy](code-signing-policy.md).

## System Architecture

<img src="images/architecture.svg" alt="CrewDeck v1.4.0 architecture with clients, control plane, native engines, and safe exits" width="100%" />

```text
                      ┌──────────────────────────────┐
 Caddy / tailscale ──▶│  CrewDeck Hub  :18880        │  Single instance on loopback
                      └──────────────┬───────────────┘
                                     │
                           Native CLI / API provider
                                     │
                           Upstream exit (optional proxy)
```

The single-instance Hub listens only on loopback; Caddy and `tailscale serve` always point to `18880`. Startup recovery reaps only orphaned or expired leases and never bulk-interrupts all `running` or `streaming` sessions; SQLite `data_version` changes refresh `/ws/events`.

## Key Views

CrewDeck v1.4.0 uses one workbench across desktop, tablet, and mobile. The seven current previews are embedded in the [README](../README.md#architecture); use the running application to inspect live state.

| View | What it shows |
| :--- | :--- |
| Light / dark workbench | Workspace groups, streaming messages, tool status, model controls, and responsive navigation |
| Subagent trace drawer | Hub → Sub → Grandchild lineage, live states, write-lock waits, tool steps, and unified diffs |
| Usage & quotas | Local token/cache ledger, 7/30-day trends, cache-hit rate, service/model/account rankings, cooldowns, and API cost limits |
| Exit routing | Per-engine or per-session direct / HTTP / SOCKS5 exits with Fail-Closed behavior |
| CLI / ACP discovery | Official registry sync, `ext:*` enable/disable, host/ARM64 badges, copyable manual install hints, and built-in fallback |
| IM channels | Multi-instance pairing, independent routing defaults, and direct main/subagent question answers |
| Mobile / iPad | Touch-safe streaming, stable bottom navigation, sheets, and a composer of at least `16px` |
| Native connect page | Multi-server profiles for Windows, macOS, Linux, Android, iOS, and HarmonyOS |
| `/monitor` | Read-only second-screen snapshot without mutation controls |

## High-Frequency Workbench Interactions (v1.4.0)

All features below work directly inside the workbench UI; CLI-only items are marked.

### Git Diff Multi-Line Range Annotations & This-Turn Filter

1. Open the Git change review via the command palette or `/diff`.
2. Click a line number to annotate a single line; `Shift+click` or drag across lines to annotate a `file:Lstart-Lend` range — code excerpts attach automatically.
3. The Diff panel header offers an "All uncommitted / This turn only" segmented filter: after a subagent run finishes, switch to "This turn only" to review just the files it touched.
4. The summary panel lists all comments: "add to references" for the next turn, or "rework now" to send straight back to the subagent.
5. Annotations are stored per workspace directory or per run, so threads never cross-contaminate.

### Canvas Annotation Before Sending Images

1. After pasting or dropping an image into the composer, click the pending image thumbnail to open the annotator.
2. Four tools are available — rectangle / arrow / freehand pen / numbered badge — with four-color switching and `Undo / Ctrl+Z` to step back.
3. Click "Save" and the annotated copy ships with the message; the original image stays untouched.

### Large-Paste Auto-Fold to Attachments

- Plain-text pastes above 32 KiB fold into an attachment card automatically, keeping the context and the composer clean.
- Hold `Shift+paste` to force inline insertion; attachment cards expand back to the cursor with one click.

### Prompt Stash Draft Parking

- The stash icon at the composer's top-right shows and hides itself based on content: click it to park the current draft (attachments included) on a stack of up to 20.
- Reopen the popover to swap and restore any draft losslessly, delete single entries, or clear the stack.
- "Add to draft" in the right-hand preview drawer feeds file contents into the same stash for reuse across sessions.

### Workspace File Live Preview & In-Place Editing

Open any file from the workspace entry or the `Cmd/Ctrl+K` command palette to enter the live preview drawer: view the latest content, edit in place, and save — changes take effect immediately, no terminal switch needed. File capsules quoted in a message body jump straight to the same drawer for live preview, in-place editing, download to local, or "add to draft"; directory capsules and `Shift/Alt+click` still copy the path.

### Session Snooze & Todo Batch Flow

- Right-click a session you can't handle now and snooze it: get reminded in 1 hour or tomorrow at 09:00; snoozed sessions fold away and the snooze can be cancelled anytime.
- Todo batch flow: work through todo sessions one by one — after sending the current reply with `Cmd/Ctrl+Enter`, the next pending session opens automatically so you clear the whole backlog in one pass.
- When a session has switched across multiple engines, its sidebar entry renders an overlapping engine icon stack so the most recent engines are visible at a glance.
- Workspace project groups collapse, but the currently open session stays visible.
- Interrupted sessions resume from their checkpoint with context and run history intact.

### Subagent Question Bubbling & Lineage Tree

- When a subagent stalls on an interactive question (single / multi-select), it bubbles up to the parent thread with an attention marker; click the notification to jump to the question card, answer, and the run continues.
- The right-side overview drawer shows the full hub → sub → grandchild lineage with live status: who is running, who is waiting on a lock, who is waiting for you.
- If a dispatch chain is interrupted, the five-layer orphan-subagent defense reaps leftover processes, signal files, write locks, queues, and snapshots automatically.

### Agent OS: Meta Muse Spaces, Memory, Approvals & Connectors

Agent OS turns a project goal into a persistent workspace rather than a single chat:

- **Meta Muse Spaces**: create a space from a goal and organize status, metrics, checklist, feed, digest, and web-watch cards. Bind conversations to the space so relevant turns receive a concise context prefix.
- **Long-term memory**: store explicit preferences and established rules at global, workspace, or space scope. Suspected credentials are rejected on write and filtered during use. Memory is not a place for secrets.
- **Muse Sentinel**: sensitive actions such as email, external webhook writes, external IM, high-risk shell commands, and browser form submission require approval. Review the masked preview and approve or reject before execution.
- **Event connectors**: Webhook, read-only incremental IMAP email, public-web watch, and relay-hook triggers can wake a target conversation. Connector secrets stay in an isolated vault with masked readback; IMAP is read-only and public-web URLs are checked against SSRF.

Use harmless test data during setup. Do not send real email or invoke external write endpoints merely to verify an approval.

### Cross-Session Relay: `/relay` and `/remind`

```text
/relay          Open the relay panel: choose an existing target or create a blank
                downstream conversation. Wait on one upstream or fan in several;
                inherited models are sanitized by resolve_safe_model_choice.
/remind         Set per-session reminders: long tasks push milestones beyond 30
                minutes by default, or use "notify me when done"
```

Waiting consumes no model tokens. The generated handoff header is capped at **1,200 characters** and degrades from summary + files to status-only when necessary. Choose `summary`, `diff_only`, or `minimal` to control the payload. Optional recommended-answer adoption prevents confirmation questions upstream from stalling the relay. Relay state belongs to the Hub's own data store; it is not a distributed queue.

### `/monitor`: Read-Only Second Screen

Open `/monitor` on a tablet or phone to observe active work without controlling it. `GET /api/monitor/snapshot` returns a no-store aggregate snapshot. Requests identified as coming from the monitor view are blocked if they attempt mutations, so the second screen cannot accidentally dispatch a change.

### Dot / Muse Proactive Assistants

- **Scheduled inspections and reports**: resident Dots wake a target conversation when due and can proactively report or push progress.
- **End-of-turn hot-cache pre-compaction**: background compaction keeps long threads light between turns.
- **Host monitor bar**: CPU / memory / disk headroom stays visible; only genuinely tight resources inject a single-line hint to the Agent.

### CLI: Advisor Gate & Privacy Audit

```bash
# Advisor gate: exactly visual_or_tone / major_plan_fork / rework_arbitration
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "Keep two cache backends or consolidate to one?" --json
# Dry-run preflight (no consultation consumed)
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate visual_or_tone "Choose a calmer visual direction" --advisor-dry-run --json
# Audited break-glass call
./bin/crewdeck-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "Two rework rounds stalled; decide the next step" \
  --advisor-override --advisor-reason "Incident commander approved" --json
```

Before publishing or open-sourcing, run the privacy audit to confirm the repo carries no private accounts, domains, or internal IPs (exit code 0 means pass):

```bash
python scripts/privacy_audit.py --root . \
  --forbid 'YOUR_OLD_ACCOUNT' --forbid 'YOUR_PRIVATE\.DOMAIN' --forbid 'PRIVATE_IP_REGEX'
```

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HUB_HTTP_HOST` | `127.0.0.1` | Bind address (keep loopback behind reverse proxy) |
| `HUB_HTTP_PORT` | `18880` | HTTP port (default 18880) |
| `HUB_RUNTIME_PROFILE` | `local` on desktop, otherwise `vps` | Runtime profile: `local` for a personal desktop/laptop, `vps` for a cloud/always-on host; explicit values take precedence |
| `HUB_APP_ROOT` | Repo root | Application & `data/` storage root |
| `HUB_RUN_AS_USER` | `tailai` | System user that runs engine CLIs and the web terminal in server mode. A root-started Hub drops to this user; if the user does not exist, CLIs run as the current user. Set to an empty string to disable switching |
| `TAILAI_LOCAL_MEDIA_EXTRA_ROOTS` | Empty | Additional allowed local roots for image preview |
| `HUB_ACCESS_MODE` | `private` | `private` (loopback / Tailnet / allowlist) or `password` (public login) |
| `HUB_ALLOWED_CIDRS` | Empty | Extra allowed LAN CIDRs in `private` mode |
| `HUB_AUTH_PASSWORD` | Empty | Initial password when bootstrapping `password` mode |
| `HUB_AUTH_PASSWORD_HASH` | Empty | Pre-hashed password (takes precedence over plaintext) |
| `HUB_TIMEZONE` | `Asia/Shanghai` | IANA timezone for usage aggregation & schedules |
| `HUB_UPSTREAM_PROXY` | Empty | Quick single upstream proxy (`http://` or `socks5://`) |
| `HUB_EXITS_JSON` | Empty | Custom multi-exit JSON map keyed by exit ID |
| `HUB_WORKSPACES_JSON` | Empty | Custom workspace array JSON |

## Security & Privacy Design

1. **Loopback by default**: Binds only to `127.0.0.1` unless placed behind your reverse proxy or Tailnet.
2. **Loopback + cgroup control plane**: `/internal/runtime-status`, `/internal/drain`, and other internal control endpoints enforce direct loopback + `ss --cgroup` verification and `0600` control token.
3. **Fail-Closed exits**: Protected proxy failures error explicitly rather than silently falling back to direct traffic.
4. **One-time IM pairing & burn-after-reading bootstrap password**: Pairing codes expire on first use; generated initial admin passwords (`0600`) are wiped immediately after first login.
5. **Immediate session revocation & strict origin checks**: Shared `auth_sessions` with `auth_version` invalidates old cookies immediately when the password changes, the user logs out, or sessions are revoked; state-changing HTTP and WebSocket requests verify exact same-origin headers.
6. **Local-only data**: Conversations, attachments, and usage ledgers remain in local SQLite (`data/`), with zero third-party analytics.

## Directory Layout

```text
CrewDeck/
├── start.bat / start.command / start.sh  # One-click cross-platform launchers
├── app.py                                # Backend entrypoint and lifecycle
├── bin/                                  # crewdeck-subagent, tailai-subagent alias, crewdeck-cli-monitor, dsh-auth
├── clients/                              # Six native clients, shared connect UI, icon tools, PC Bridge
├── modules/                              # CLI runners, locks, relay, monitor, Agent OS, quotas, exits, IM
├── static/                               # Zero-framework frontend, monitor view & PWA assets
├── scripts/                              # Frontend build, icon/connect sync, privacy audit
├── deploy/systemd/                       # Single-instance systemd unit template
├── tests/                                # Backend & multi-viewport UI verification suites
└── docs/                                 # Full guides, code signing policy, and images
```
