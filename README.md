<div align="center">

<img src="static/icon-512.png" alt="TailAI Hub" width="88">

# TailAI Hub

A unified workbench for native AI coding CLIs — seamless across desktop, mobile, and terminal.

**English** · [简体中文](README_zh_CN.md)

[![Release](https://img.shields.io/github/v/release/2094163043/tail-ai-hub?style=flat-square&label=release)](https://github.com/2094163043/tail-ai-hub/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/2094163043/tail-ai-hub/total?style=flat-square&logo=github)](https://github.com/2094163043/tail-ai-hub/releases)
[![License](https://img.shields.io/github/license/2094163043/tail-ai-hub?style=flat-square)](LICENSE)
[![Python](https://img.shields.io/badge/python-3.11%2B-3776AB?style=flat-square&logo=python&logoColor=white)](#run-from-source)

[Download](#download) · [Features](#features) · [Changelog](CHANGELOG.md) · [Docs](docs/GUIDE.md) · [Run from source](#run-from-source)

</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/preview-dark.png">
    <img alt="TailAI Hub workbench on a MacBook and a phone" src="docs/images/preview.png" width="92%">
  </picture>
</p>

## Features

- **Native AI CLI orchestration**: Directly drives official CLIs installed on your machine (`claude`, `codex`, `agy`, `dsh`, `droid`, `pi`, `kimi`, `glm`, `workbuddy`, `muse`, `openclaw`) plus custom OpenAI / Anthropic APIs, preserving each CLI's own OAuth, quotas, toolchains, MCP, Skills, plugins, and `/` slash commands.
- **Reviewer-worker delegation & file write locks**: Split complex changes across engines with read-only planning, `--allowed-paths` file-level write locks, zero-token lock queuing, per-step tool traces, and inline Git diff annotations.
- **Standalone desktop apps & six-platform access**: Desktop installers (Windows, macOS, Linux) embed the local backend engine out of the box—no Python or Tailscale required—alongside Android APK, mobile PWA, and PC Bridge local workspace relay.
- **Local usage ledger & quota visibility**: Tracks per-turn tokens, prompt cache hit rate, TTFT/TPS, context window utilization (`44.7k / 272k`), and equivalent API cost in local SQLite with zero third-party telemetry.
- **Fail-Closed multi-exit routing**: Assign direct or custom HTTP / SOCKS5 upstream proxies per engine or thread; when a protected proxy drops, requests fail explicitly instead of silently leaking to direct traffic.
- **Remote control via IM & split-view**: Pair WeChat, Feishu, or Telegram with one-time codes to launch, inspect, or stop long-running tasks away from your desk; compare up to 6 engines side by side with `/split`.
- **Local-first or 24/7 VPS blue-green deployment**: Run on your laptop or host on a VPS with zero-downtime blue-green draining (`router.py` on `:18880`), active-run lease protection, and loopback-only control plane.
- **Open source and local-data only**, licensed under MIT.

## Download

Choose the setup that fits how you work:

| How you want to use it | Recommended path | Result |
| --- | --- | --- |
| **Desktop app on your PC** | Download `.exe` / `.dmg` / `.AppImage` below | Embedded backend included; pick local workbench or remote VPS on first launch, no Python needed. |
| **Browser web app on your PC (no `.exe`)** | Clone repo and run `start.bat` / `start.command` / `./start.sh` | Opens `http://127.0.0.1:18880`; install via Edge/Chrome as a desktop web app. |
| **24/7 web workbench across PC, iPad & phone** | Host on a Linux VPS (`./start.sh` or `docker compose up -d`) + Tailscale Serve or Caddy | Open one HTTPS URL on any device; tasks keep running when your laptop sleeps. |

Get the latest desktop and mobile builds from [GitHub Releases](https://github.com/2094163043/tail-ai-hub/releases/latest). Desktop packages bundle the backend engine: on first launch, choose **Local Workbench** (no Python or Tailscale needed) or connect to a remote VPS, and subsequent launches reopen your chosen profile directly.

| Platform | Packages | Notes |
| --- | --- | --- |
| Windows 10 and later | Installer (`.exe`, x64) | Bundles embedded backend engine and PC Bridge. |
| macOS 12 and later | DMG for Apple Silicon (`arm64`) and Intel (`x64`) | Bundles embedded backend engine; in-app updater supported. |
| Linux | `.AppImage` and `.deb` for `x64` and `ARM64` | Bundles embedded backend engine; in-app updater supported. |
| Android | Signed `.apk` | Multi-server profiles, theme sync, and background push alerts. |
| iOS & HarmonyOS | PWA (Add to Home Screen) / native shell | Full streaming workbench with mobile-safe `16px+` composer. |

<p>
  <a href="https://github.com/2094163043/tail-ai-hub/releases/latest"><img alt="Get it on GitHub" src="docs/images/get-it-on-github.svg" height="54"></a>
</p>

**First launch on Windows & macOS**

- **Windows**: Open-source `.exe` builds are not signed with a commercial certificate yet. If SmartScreen appears on first launch, click **More info → Run anyway**.
- **macOS**: Builds are not Apple-notarized. After dragging TailAI to Applications, run `xattr -dr com.apple.quarantine /Applications/TailAI.app`, or choose **Open Anyway** in System Settings → Privacy & Security.

<details>
<summary>More screenshots (Subagent diff drawer, Usage analytics, Exit routing, IM remote control)</summary>

<p align="center">
  <img src="docs/images/02-subagent-drilldown-dark.png" alt="Subagent step trace and unified diff drawer" width="48%">
  <img src="docs/images/03-usage-analytics.png" alt="Usage ledger and cache hit rate analytics" width="48%">
</p>
<p align="center">
  <img src="docs/images/04-settings-exits.png" alt="Fail-Closed multi-exit routing settings" width="48%">
  <img src="docs/images/05-im-channels.png" alt="WeChat, Feishu, and Telegram remote pairing" width="48%">
</p>

</details>

## Usage

**Cross-engine subagent harness**

```bash
./bin/tailai-subagent --list
./bin/tailai-subagent --harness codex --cwd ./repo --mode plan "Audit cache concurrency risks"
./bin/tailai-subagent --harness claude --cwd ./repo --mode auto "Implement the fix and tests" \
  --allowed-paths src/cache,tests/test_cache.py --json
./bin/tailai-subagent --inspect <run_id>
```

**Step-level session diagnostics & VPS blue-green deploy**

```bash
./bin/tailai-cli-monitor --list --limit 15
./scripts/bluegreen_deploy.sh --status
```

For the full 11 native CLIs + custom API providers setup matrix, multi-account auto-switching, system architecture, environment variables, and security design, see the [Full Documentation](docs/GUIDE.md).

## Run from source

Requires [Python](https://www.python.org/) 3.11+ (plus [Node.js](https://nodejs.org/) 22+ only when rebuilding frontend sources under `static/src/`).

```bash
git clone https://github.com/2094163043/tail-ai-hub.git
cd tail-ai-hub
```

| Platform | One-click launcher | Manual startup |
| --- | --- | --- |
| Windows | Double-click `start.bat` | `python -m venv .venv && .venv\Scripts\activate && pip install -r requirements.txt && python app.py` |
| macOS | Double-click `start.command` | `python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt && python app.py` |
| Linux / WSL | `./start.sh` | `python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt && python app.py` |

Open `http://127.0.0.1:18880` once started. If you edit `static/src/`, rebuild the static bundle with `node scripts/build_app_js.mjs`. Multi-platform desktop and mobile client sources live in [`clients/`](clients/README.txt).

**Self-host as a 24/7 web workbench (VPS / Home Server)**

1. Start TailAI Hub on your Linux host (either via `./start.sh` to access host-installed native CLIs directly, or `docker compose up -d` for containerized API / proxy usage; first-run password is written to `data/initial_admin_password.txt`).
2. Expose `127.0.0.1:18880` safely over HTTPS (pick one):
   - **Zero-domain private web URL (recommended)**: install [Tailscale](https://tailscale.com/) and run `tailscale serve --bg http://127.0.0.1:18880` for an instant private HTTPS URL across your laptop, iPad, and phone.
   - **Custom domain with password login**: set `HUB_ACCESS_MODE=password` and proxy with [`deploy/Caddyfile.example`](deploy/Caddyfile.example).
3. Open the URL in any browser (or use **Add to Home Screen** / Edge & Chrome **Install App**), or enter it in the desktop/Android client. See [Full Documentation](docs/GUIDE.md#vps-web-workbench-setup-3-steps) for details.

## Support

Giving the repository a Star is the easiest way to support the project. Report bugs or request features in [GitHub Issues](https://github.com/2094163043/tail-ai-hub/issues).

## License

TailAI Hub is released under the [MIT License](LICENSE). See also our [Code Signing Policy](docs/code-signing-policy.md).
