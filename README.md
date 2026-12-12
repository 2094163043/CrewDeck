<div align="center">

<img src="static/icon-512.png" alt="CrewDeck M4 icon" width="88">

# CrewDeck

**v1.2.0 · Proactive Multi-CLI Orchestration & Relay Workbench**

Drive native AI CLIs as one accountable crew: a Hub reviews, Executors build, an Advisor handles high-stakes forks, and Dot / Muse keep long-running work moving.

[English](README.md) · [简体中文](README_zh_CN.md)

[![Release](https://img.shields.io/github/v/release/2094163043/CrewDeck?style=flat-square&label=release)](https://github.com/2094163043/CrewDeck/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/2094163043/CrewDeck/total?style=flat-square&logo=github)](https://github.com/2094163043/CrewDeck/releases)
[![License](https://img.shields.io/github/license/2094163043/CrewDeck?style=flat-square)](LICENSE)
[![Python](https://img.shields.io/badge/python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white)](#run-from-source)

[Download](#download-six-native-clients--webpwa) · [v1.2.0 capabilities](#v120-capability-matrix) · [Agent setup](#agent-one-shot-setup) · [Docs](docs/GUIDE.md) · [Changelog](CHANGELOG.md)

</div>

<p align="center">
  <img alt="CrewDeck v1.2.0 architecture: six native clients, Agent OS, native CLIs, and safe exits" src="docs/images/architecture.svg" width="92%">
</p>

## Why CrewDeck

CrewDeck is not another pile of terminals, and not a lowest-common-denominator API wrapper. It launches the official CLIs already on your machine, preserving their OAuth sessions, subscription plans, toolchains, MCP servers, Skills, plugins, and slash commands. The workbench adds the coordination layer those CLIs lack: scoped parallel execution, objective verification, cross-session handoff, proactive assistance, and one consistent experience across devices.

The operating model is a **three-body crew**:

| Role | Owns | Boundary |
| :--- | :--- | :--- |
| **Hub — Chief Reviewer** | Read-only decomposition, dispatch, objective acceptance, final review | Does not implement its own plan |
| **Executor Squad** | Scoped implementation across native engines, tests, same-side blind review | Writes only inside `--allowed-paths`; never grades itself |
| **Advisor** | Three high-stakes decisions: visual tone, major plan forks, rework arbitration | Plain text ≤ 3 KB, no tools, 3 consultations per rolling 5 hours |

**Cost and account boundary.** CrewDeck records usage locally, visualizes available 5h/7d quotas, and forecasts remaining capacity. Accounts on the same channel have **explicit selection and lock boundaries**; custom API channels support **daily/total cost limits** and stop requests when a configured limit is reached. CrewDeck does **not** promise quota-driven automatic dispatch, automatic account rotation, or cross-channel failover. The provider's own quota and billing pages remain authoritative.

## v1.2.0 Capability Matrix

| Area | What you can do in v1.2.0 |
| :--- | :--- |
| **Hub-Worker delegation + native scheduling** | Delegate read-only planning and scoped writes across 11 native CLI drivers plus custom API providers; enforce file-level write locks, queue overlapping work without token burn, run `--verify-cmd`, and request same-side read-only blind review. |
| **Official ACP Registry 1.0.0 + universal ACP runtime** | Start from a built-in **47-entry Apache-2.0 official snapshot**, sync the live catalog online, and enable **36 deduplicated `ext:*` ACP extensions**; includes host/ARM64 compatibility checks, copyable manual install commands, plan/auto approvals, multi-turn resume, and a four-viewport discovery UI. |
| **Kimi Code CLI 2.10.0 resident ACP** | Drive Kimi through its native ACP adapter with a **256K context window**, `.kimi-code` / legacy `.kimi` compatibility, China/global OAuth with **5h/7d quota snapshots**, native `KIMI_MODEL_*` API-key mode, pooled connections, and plan read-only / auto read-write permissions. |
| **Advisor gate** | Call `--advisor-gate` with exactly `visual_or_tone`, `major_plan_fork`, or `rework_arbitration`; use `--advisor-dry-run` to preflight without spending a consultation, or `--advisor-override --advisor-reason "..."` for an audited break-glass call. |
| **Dot / Muse proactive assistants** | Schedule inspections and reports, receive proactive progress pushes, and keep resident work moving with scheduled turns and end-of-turn hot-cache pre-compaction. |
| **Agent OS + Meta Muse Spaces** | Turn a goal into a dynamic project space with structured status, metrics, checklist, feed, digest, and web-watch cards; bind conversations to spaces and carry concise space context into relevant turns. |
| **Long-term memory + sensitive-data guardrails** | Persist explicit user preferences and established rules across conversations at global, workspace, or space scope; suspected credentials are rejected at memory write and filtered on use. |
| **Muse Sentinel action approval** | Review sensitive actions before execution: email, external webhook writes, external IM, high-risk shell commands, and browser form submissions. Approvals support pending / approved / rejected / executed / expired states. |
| **Event connectors** | Trigger a target conversation from Webhook, read-only incremental IMAP email, public-web watch, or relay-hook events; keep connector secrets in an isolated vault with masked readback. |
| **New `/relay`** | Start from a blank new conversation or an existing target; wait on one upstream or fan in several; inherit safe model settings through `resolve_safe_model_choice`; keep the generated handoff header within **1,200 characters**. Zero-token wait state survives snapshots and detail-cache reloads, and a new upstream turn clears stale completion state. |
| **`/monitor` read-only second screen** | Open `/monitor` for a dual-theme, read-only view of running work and authenticated multi-account quota pools. Mutating requests from the monitor view are blocked; `GET /api/monitor/snapshot` returns a no-store aggregate snapshot. |
| **Fast mobile / iPad interactions** | Responsive streaming, stable bottom navigation, touch-safe sheets, non-overlapping controls, and a composer of at least `16px` to avoid iOS focus zoom. |
| **Blue-green releases** | Start the standby slot, switch the fixed router, drain active work from the old slot, and inspect status or rollback instructions with `scripts/bluegreen_deploy.sh`. |
| **Privacy audit** | Run `scripts/privacy_audit.py` as the release gate for forbidden private accounts, domains, local paths, and internal network ranges. |

### Engine ecosystem: official ACP Registry and Kimi Code

**Official ACP Registry 1.0.0 universal ACP runtime.** CrewDeck bundles a slim **47-entry Apache-2.0 official snapshot** and merges it with the existing driver catalog into **36 deduplicated `ext:*` ACP extensions**. In **Settings → Extensions & Automation → CLI / ACP Auto-discovery**, use **Sync official ACP catalog** (`POST /api/cli-discovery/sync-registry`) to refresh the live directory. A failed sync keeps the previous cache or built-in snapshot. Each row shows ACP protocol, installed/latest versions, host architecture and ARM64 compatibility; uninstalled tools provide a **copyable terminal command for manual installation**, never an automatic installer. Enable an installed extension to schedule it as `ext:<id>`, or disable it to fall back to the built-in drivers.

The universal ACP runtime streams text, thinking, plans, tool calls and usage; applies **plan** read-only and **auto** read-write permission policies; resumes multi-turn sessions with load/resume fallback; and cleans up cancelled or completed processes. Directory rows, action buttons, install hints and UTC+8 sync time remain uncut on desktop light/dark, iPad and mobile viewports.

**Kimi Code CLI 2.10.0 resident ACP adaptation.** The `kimi` driver uses `kimi acp` and a connection pool isolated by account, model, proxy and CLI home. It reads the current `.kimi-code` layout with legacy `.kimi` fallback, supports OAuth for **kimi.com (China)** and **kimi.ai (international)** with **5h/7d quota snapshots**, and accepts native `KIMI_MODEL_*` API-key configuration. Coding models use a **256K (262,144-token) context window**. Plan mode sets Kimi's native read-only mode and rejects write/execute approvals; auto mode allows scoped read-write work. Native slash commands and compaction-only requests safely fall back to the one-shot CLI path.

## Download: Six Native Clients + Web/PWA

All official builds live in [**GitHub Releases**](https://github.com/2094163043/CrewDeck/releases/latest). v1.2.0 uses the same **M4 icon system** on the web and all six native platforms.

| Platform | Native client | Release format |
| :--- | :--- | :--- |
| **Windows** | Tauri v2 desktop | `.exe` (x64), embedded backend |
| **macOS** | Tauri v2 desktop | `.dmg` (arm64 / x64), embedded backend |
| **Linux** | Tauri v2 desktop | `.AppImage` / `.deb` (x64 / ARM64), embedded backend |
| **Android** | Native app | Signed `.apk` |
| **iOS** | Native app | `.ipa` / TestFlight when the optional iOS build is enabled |
| **HarmonyOS** | Native ArkWeb app | `.hap` when the optional HarmonyOS build is enabled |
| **Web / PWA** | Browser / installable web app | Self-hosted workbench; Add to Home Screen or Install App |

Desktop packages include the local engine: choose a local workbench or a remote server on first launch, then reuse that profile. Android, iOS, and HarmonyOS connect through the shared multi-server connect page. PWA remains available on every platform.

**Artifacts and rollback**

- Desktop and Android are required release jobs; iOS and HarmonyOS are optional and may be skipped unless enabled in the workflow. Check the assets actually attached to the v1.2.0 Release rather than assuming every optional package exists.
- Manual installs use the platform package. `.sig`, `.app.tar.gz`, `latest.json`, and `releases-manifest.json` support signed in-app updates and integrity checks; `SHA256SUMS.txt` verifies downloads.
- Keep the previous installer and a backup of the application data before upgrading. To roll back a native client, install the previous platform package and restore its compatible data backup. For self-hosted blue-green deployments, use `./scripts/bluegreen_deploy.sh --status` and `--rollback`; the script prints non-destructive instructions rather than deleting data.
- Windows builds are not commercially signed and macOS builds are not notarized. See [Download notes](docs/GUIDE.md#first-launch-notes) and the [Code Signing Policy](docs/code-signing-policy.md).

**Icon sources.** `clients/scripts/build_icons.py` generates the M4 vector master and platform-specific sizes, including Windows ICO, macOS ICNS, Android, iOS, HarmonyOS, and Web/PWA assets. After editing the icon master, run `python3 clients/scripts/build_icons.py`. `clients/scripts/sync_connect_assets.mjs` keeps the shared connection UI synchronized into Android, iOS, and HarmonyOS; CI checks it with `node clients/scripts/sync_connect_assets.mjs --check`. See [`clients/README.txt`](clients/README.txt).

**Brand upgrade compatibility.** The former `tail-ai-hub` project is now **CrewDeck**. Existing clients continue to work through the compatibility identifiers `dev.tailai.client`, the Tauri update public key, `window.TailAINative`, and the `tailai.servers.v1` profile store. `bin/tailai-subagent` and `tailai.servers.v1` also keep their names; the repository and releases are now `2094163043/CrewDeck`.

## Agent One-Shot Setup

Give this instruction to your coding agent after cloning the repository:

```text
请阅读 https://github.com/2094163043/CrewDeck 的 docs/AGENT_START.md，
按 docs/WORKFLOW_INTERVIEW.md 完成一轮访谈，确认分工后执行
skills/builtin/crewdeck-setup/SKILL.md，完成 CrewDeck 安装与验活。
```

The executable protocol is **interview → confirm the crew table → install and verify**. The agent must not assume subscriptions or change configuration before confirmation.

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
./start.sh                 # Linux / WSL; Windows: start.bat, macOS: start.command
```

Then open `http://127.0.0.1:18880`. The built-in skill is at [`skills/builtin/crewdeck-setup/SKILL.md`](skills/builtin/crewdeck-setup/SKILL.md); the full protocol is at [`docs/AGENT_START.md`](docs/AGENT_START.md). Verification covers CLI discovery, write locks and tests, advisor dry-run, `/relay`, `/monitor`, Spaces, memory guardrails, action approval, event connectors, and proactive reminders.

## Recommended Settings (Optional)

**Required for first use:** choose the local workbench or a remote server, then make sure at least one CLI engine is logged in or one custom API channel is configured.

The optional setup wizard can apply these recommendations in one click, or you can choose **Skip for now** and reopen it from Settings at any time:

1. **Conversation titles:** AGY / Kimi native CLI titles sync automatically with no extra model cost. For Codex / Claude / Pi / Droid and other engines, use **Settings → Conversation Titles** with a lightweight model such as `gemini-2.5-flash`, `gpt-5.4-nano`, or a small local offline model. Avoid heavy reasoning models, which can hit the 25-second timeout. Codex also supports title write-back to keep both sides consistent.
2. **Default main model and subagent roles:** pin your preferred default engine and subagent in Settings to match your usual crew workflow.
3. **Workspace rules and completion alerts:** maintain project-specific guidance in `AGENTS.local.md` and enable desktop notifications for finished long-running tasks.
4. **Network exit:** configure a proxy only when needed; leave direct access unchanged if it already works.

### Desktop EXE First Launch & Recommended Wizard

The Windows installer uses a two-step first launch:

1. **Connection picker (required):** choose **Use Local Workbench** or **Connect to Remote VPS**.
2. **In-workbench recommended setup (optional):** after connecting, the **Recommended Setup Wizard** appears automatically. Choose **Apply Recommended Settings** to apply the suggestions, or **Skip for now** to start chatting. You can reopen the wizard from Settings later; subsequent launches reuse the selected connection profile.

## Usage

### Cross-engine subagent harness

`bin/tailai-subagent` keeps its original name for backward compatibility.

```bash
./bin/tailai-subagent --list
./bin/tailai-subagent --harness codex --cwd ./repo --mode plan "Audit cache concurrency risks"
./bin/tailai-subagent --harness claude --cwd ./repo --mode auto "Implement the fix and tests" \
  --allowed-paths src/cache,tests/test_cache.py --verify-cmd "pytest -q" --json
./bin/tailai-subagent --inspect <run_id>
```

### Advisor gate: three real enum values

`--advisor-gate` starts an independent advisor consultation instead of a normal subagent task. The brief is positional text (or stdin), not the value of `--advisor-gate`.

```bash
# Visual tone decision
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate visual_or_tone "Choose the calmer of these two dashboard tones" \
  --advisor-reason "Visual direction needs a flagship decision" --json

# Major plan fork
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "Keep two cache backends or consolidate to one?" --json

# Rework arbitration
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "Two rework rounds stalled; decide whether to keep the patch" --json

# Preflight only: no consultation quota is consumed
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate major_plan_fork "Review this fork" --advisor-dry-run --json

# Audited break-glass call
./bin/tailai-subagent --harness agy --cwd ./repo --mode plan \
  --advisor-gate rework_arbitration "Production incident needs an immediate decision" \
  --advisor-override --advisor-reason "Incident commander approved" --json
```

### `/relay`, `/monitor`, and `/remind`

```text
/relay     Configure a single-upstream or multi-upstream handoff. A blank target
           conversation can be created automatically; model inheritance is sanitized.
/monitor   Open the read-only second screen. The same view is available at /monitor.
/remind    Configure per-session reminders and "notify me when done".
```

Waiting itself does not run model turns. Relay wait state survives snapshot refreshes and detail-cache reloads, while a new upstream turn clears stale completion state. The generated relay handoff header is capped at 1,200 characters; choose `summary`, `diff_only`, or `minimal` handoff mode to control how much context is carried.

### Privacy audit and blue-green status

```bash
python scripts/privacy_audit.py --root . \
  --forbid 'YOUR_OLD_ACCOUNT' --forbid 'YOUR_PRIVATE\.DOMAIN' --forbid 'PRIVATE_IP_REGEX'
./scripts/bluegreen_deploy.sh --status
./scripts/bluegreen_deploy.sh --rollback
```

## Run from Source

Requires Python 3.11+. Node.js 22+ is needed only when rebuilding `static/src/` with `node scripts/build_app_js.mjs`.

```bash
git clone https://github.com/2094163043/CrewDeck.git
cd CrewDeck
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

| Platform | One-click launcher |
| :--- | :--- |
| Windows | Double-click `start.bat` |
| macOS | Double-click `start.command` |
| Linux / WSL | `./start.sh` |

Open `http://127.0.0.1:18880`. For a 24/7 shared workbench, run on an always-on Linux host and expose it through Tailscale Serve or an HTTPS reverse proxy with `HUB_ACCESS_MODE=password`. See [Deployment](docs/GUIDE.md#two-deployment-modes--one-workbench).

## Capability & Verification Boundary

| Capability | What is implemented | What depends on your environment |
| :--- | :--- | :--- |
| Native CLI driving | Discovers and launches CLIs on `PATH`; `--list` shows drivers | Official CLIs must be installed and logged in |
| ACP Registry & runtime | 47-entry official snapshot, online sync, 36 `ext:*` ACP extensions, permission policies, session resume, architecture checks | Extension CLIs still need manual installation and their own login; failed sync retains the last usable catalog |
| Kimi Code 2.10.0 | Resident ACP pool, 256K context, dual config directories, China/global OAuth quota snapshots, `KIMI_MODEL_*` API-key mode | Valid Kimi credentials and network access are required; provider quota pages remain authoritative |
| Quota governance | Local usage ledger, available quota cards, forecasts, explicit account selection/locks, API provider cost limits | Provider quota and billing pages are authoritative; no automatic cross-channel dispatch |
| Write locks & verification | Scoped write locking, queued waits, `--verify-cmd`, same-side blind review | Test exit codes do not prove semantic correctness |
| Advisor gate | Three enum values, ≤ 3 KB plain text, 5h / 3-call circuit breaker, dry-run and audited override | Underlying CLI and account must be available |
| `/relay` | Zero-token waiting, fan-in, blank-target creation, safe AGY model fallback, 1,200-character handoff header, snapshot/cache persistence, upstream re-run status reset | Relay state belongs to one Hub data store; it is not a distributed queue |
| `/monitor` | Read-only dual-theme monitor, authenticated multi-account pool quota summary, no-store snapshot API; monitor-originated mutations are rejected | Reachable Hub and appropriate view permissions are required |
| Agent OS | Spaces, cards, memory guardrails, approvals, event connectors, masked connector secrets | IMAP, webhooks, web watch, Chromium, and external services need their own configuration |
| Native clients | Six platform sources and CI release jobs | Optional iOS / HarmonyOS builds may be skipped; native CLIs still need a compatible host |
| Blue-green deploy | Slot switching, active-run draining, status and rollback instructions | Requires systemd; first bootstrap needs a maintenance window |

## Documentation

- [Full Guide](docs/GUIDE.md) · [完整使用文档](docs/GUIDE_zh_CN.md)
- [Agent Start Protocol](docs/AGENT_START.md) · [Workflow Interview](docs/WORKFLOW_INTERVIEW.md)
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)
- [Client source and build guide](clients/README.txt) · [Code Signing Policy](docs/code-signing-policy.md)

## Support & License

Report bugs and request features in [GitHub Issues](https://github.com/2094163043/CrewDeck/issues). CrewDeck is released under the [MIT License](LICENSE).
