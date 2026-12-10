# TailAI Hub Documentation & Architecture Guide

[← Back to README](../README.md) · [简体中文文档](GUIDE_zh_CN.md)

---

## Supported Native AI CLIs

TailAI Hub drives official native CLI processes installed on your machine rather than reducing them to generic chat-completion wrappers. Your existing OAuth sessions, subscription quotas, file/command toolchains, MCP servers, Skills, native plugins, and `/` slash commands continue to be managed natively by each CLI.

| Driver ID | Native CLI | Detection Check | Credential & Multi-Account Reuse |
| :--- | :--- | :--- | :--- |
| `claude` | Claude Code | `command -v claude && claude --version` | Reuses terminal login; supports native login via built-in PTY |
| `codex` | OpenAI Codex | `command -v codex && codex --version` | Reuses terminal OAuth / API key; multi-account auto-switch & manual lock |
| `agy` | Google Antigravity / Gemini | `command -v agy && agy --version` | Reuses native AGY login via built-in PTY QR/OAuth |
| `dsh` | DeepSeek Harness | `command -v dsh && dsh --version` | Reads `~/.dsh/.credentials.yaml`; configure interactively via `./bin/dsh-auth` |
| `droid` | Factory Droid | `command -v droid && droid --version` | Reuses Droid terminal login or native authorization flow |
| `pi` | Pi Coding Agent | `command -v pi && pi --version` | Reuses native Pi config, skills, and plugins |
| `kimi` | Kimi Code | `command -v kimi && kimi --version` | Reuses Kimi CLI login and subscription quota |
| `glm` | GLM Coding | `command -v glm && glm --version` | Reuses GLM Coding login and Coding Plan quota |
| `workbuddy` | WorkBuddy | `command -v workbuddy && workbuddy --version` | Multi-site accounts with expiring-credits-first priority |
| `muse` | Meta Muse | `command -v muse && muse --version` | Reuses native Muse login and settings |
| `openclaw` | OpenClaw | `command -v openclaw && openclaw --version` | Reuses native OpenClaw agent config and toolchain |
| Custom Provider | OpenAI / Responses / Anthropic API | Settings → Models & Accounts | No native CLI needed; configure Base URL, wire protocol, model, and API key |

Verify available engines from the terminal:

```bash
./bin/tailai-subagent --list
```

## Quick Start (5 Minutes)

### 1. Desktop App or Source Launch

- **Desktop installer (recommended)**: Download the Windows `.exe`, macOS `.dmg`, or Linux `.AppImage` / `.deb` package from [GitHub Releases](https://github.com/2094163043/tail-ai-hub/releases/latest). Desktop builds embed the local backend engine—on first launch, pick **Local Workbench** (no Python or Tailscale required) or connect to a remote VPS; subsequent launches reopen your chosen workbench automatically.
- **One-click source launchers**:
  - Windows: double-click `start.bat`
  - macOS: double-click `start.command`
  - Linux / WSL: run `./start.sh`
- **Manual virtual environment** (Python 3.11+):

```bash
git clone https://github.com/2094163043/tail-ai-hub.git
cd tail-ai-hub
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

Open `http://127.0.0.1:18880`.

### 2. Execution Modes & Composer Shortcuts

| Mode | Behavior | Best For |
| :--- | :--- | :--- |
| `Auto` (`读写执行`) | Main CLI directly edits files and runs commands | Clear fixes, refactoring, and automated builds |
| `Plan` (`只读规划`) | Read-only inspection and plan first; approve to execute | Reviewing scope and risks before touching files |
| `Delegate` (`主审子做`) | Main model plans & reviews read-only; delegates writes to subagents | Multi-file, cross-engine changes requiring objective diff review |

| Shortcut | Action |
| :--- | :--- |
| `/` | Live upstream slash commands & skills from the active CLI (e.g. `/compact`) |
| `@` | Search and reference workspace files |
| `@sub:codex`, `@sub:claude` | Dispatch a subagent on a specific engine in the current workspace |
| `Enter` while running | Steer / append instructions into the active turn |
| `Tab` while running | Queue the next message to fire when the current step completes |
| `Ctrl+K` / `⌘K` | Global command palette (`/split`, `/diff`, Worktree, `AGENTS.md`, Plugin Center) |

### 3. CLI Tools

#### `./bin/tailai-subagent` — Cross-Engine Delegation

```bash
./bin/tailai-subagent --list
./bin/tailai-subagent --harness codex --cwd ./repo --mode plan "Review cache concurrency risks"
./bin/tailai-subagent --harness claude --cwd ./repo --mode auto "Implement fix and unit tests" \
  --allowed-paths src/cache,tests/test_cache.py --json
./bin/tailai-subagent --inspect <run_id>
./bin/tailai-subagent --resume <run_id> --mode auto "Add missing edge-case test"
```

#### `./bin/tailai-cli-monitor` — Step-Level Telemetry

```bash
./bin/tailai-cli-monitor --list --limit 15
./bin/tailai-cli-monitor --thread <thread_id>
./bin/tailai-cli-monitor --engine codex --session <native_session_id>
./bin/tailai-cli-monitor --switch-next workbuddy
```

#### `./bin/dsh-auth` — DeepSeek CLI Credentials

```bash
./bin/dsh-auth           # Set / update / clear DEEPSEEK_API_KEY (0600 permissions)
./bin/dsh-auth --status  # Check credential status without printing plaintext key
```

#### `./scripts/bluegreen_deploy.sh` — Zero-Downtime VPS Blue-Green Draining

```bash
./scripts/bluegreen_deploy.sh --bootstrap  # First-time migration from single instance
./scripts/bluegreen_deploy.sh              # Start standby slot, switch traffic, drain old slot
./scripts/bluegreen_deploy.sh --wait       # Deploy and wait for old slot to finish draining
./scripts/bluegreen_deploy.sh --status     # Inspect active slot, draining progress, and queue
./scripts/bluegreen_deploy.sh --rollback   # Print non-destructive rollback instructions
```

## Two Deployment Modes · One Workbench

| | **Mode A: Local Desktop / Laptop** | **Mode B: 24/7 VPS / Lab Server** |
| :--- | :--- | :--- |
| **Prerequisites** | No VPS, domain, or Tailscale required | Any always-on host (1 vCPU / 2 GB RAM+) |
| **Access** | Embedded desktop app or `127.0.0.1:18880` | Tailscale passwordless private access or public password auth |
| **Upgrades** | In-app update or restart | Zero-downtime blue-green draining (`router.py` on `:18880`) |
| **Cross-Device** | Local browser / desktop app | Mobile PWA, six-platform native clients, WeChat/Feishu/Telegram IM |

### VPS Web Workbench Setup (3 Steps)

#### Step 1: Start TailAI Hub on your Linux host (`127.0.0.1:18880`)

- **Option 1 — Direct host install (best when using host-installed native CLIs like `claude`, `codex`, `agy`)**:

```bash
git clone https://github.com/2094163043/tail-ai-hub.git
cd tail-ai-hub
./start.sh
```

For production always-on hosting with zero-downtime upgrades, install the units in `deploy/systemd/` and run `./scripts/bluegreen_deploy.sh --bootstrap`.

- **Option 2 — Docker Compose (fast isolated setup for API providers or containerized workspaces)**:

```bash
git clone https://github.com/2094163043/tail-ai-hub.git
cd tail-ai-hub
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

## System Architecture

<img src="images/architecture.svg" alt="TailAI Hub three-layer architecture" width="100%" />

```text
                      ┌──────────────────────┐
 Caddy / tailscale ──▶│  router  :18880      │  Fixed entrypoint & sticky slot routing
                      └───────┬───────┬──────┘
                     blue     │       │     green
                  :18881 ─────┘       └───── :18882
                  :18891 exit proxy          :18892 exit proxy
```

## Key Views

### Light Workbench & Parallel Subagents

![Light workbench with workspace folders and parallel subagents](images/01-workbench-light.png)

### Subagent Trace Drawer & Unified Diff

![Dark mode subagent drilldown drawer and unified diff](images/02-subagent-drilldown-dark.png)

### Local Usage Ledger & Quota Analytics

![7-day usage trend, cache hit rate, and model cost breakdown](images/03-usage-analytics.png)

### Fail-Closed Multi-Exit Proxy Routing

![AI exit routing modal with proxy guard and SOCKS5 exit](images/04-settings-exits.png)

### IM Remote Control (WeChat / Feishu / Telegram)

![IM channel pairing with one-time code](images/05-im-channels.png)

### Mobile PWA & Six-Platform Unified Connect Page

<table>
  <tr>
    <td width="260" align="center" valign="top">
      <img src="images/06-mobile-pwa.png" width="240" alt="Mobile PWA streaming workbench" />
    </td>
    <td width="540" align="center" valign="top">
      <img src="images/07-client-connect.png" width="520" alt="Unified client server picker" />
    </td>
  </tr>
</table>

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HUB_HTTP_HOST` | `127.0.0.1` | Bind address (keep loopback behind reverse proxy) |
| `HUB_HTTP_PORT` | `18880` | HTTP port for single-instance or slot template |
| `HUB_APP_ROOT` | Repo root | Application & `data/` storage root |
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
2. **Loopback + cgroup control plane**: `/internal/runtime-status`, `/internal/drain`, and `/__router__/*` enforce direct loopback + `ss --cgroup` verification and `0600` control token.
3. **Fail-Closed exits**: Protected proxy failures error explicitly rather than silently falling back to direct traffic.
4. **One-time IM pairing & burn-after-reading bootstrap password**: Pairing codes expire on first use; generated initial admin passwords (`0600`) are wiped immediately after first login.
5. **Cross-slot session revocation & strict origin checks**: Shared `auth_sessions` with `auth_version` invalidates old cookies across both blue/green slots; state-changing HTTP and WebSocket requests verify exact same-origin headers.
6. **Local-only data**: Conversations, attachments, and usage ledgers remain in local SQLite (`data/`), with zero third-party analytics.

## Directory Layout

```text
tail-ai-hub/
├── start.bat / start.command / start.sh  # One-click cross-platform launchers
├── app.py / router.py                    # Backend entrypoint & blue-green sticky router
├── bin/                                  # tailai-subagent, tailai-cli-monitor, dsh-auth
├── clients/                              # Six-platform native shells & PC Bridge
├── modules/                              # Native CLI runners, locks, leases, usage, exits, IM
├── static/                               # Zero-framework frontend & PWA assets
├── scripts/                              # build_app_js.mjs & bluegreen_deploy.sh
├── deploy/systemd/                       # Router & blue/green systemd unit templates
├── tests/                                # Backend & multi-viewport UI verification suites
└── docs/                                 # Full guides, code signing policy, and images
```
