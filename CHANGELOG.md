# Changelog

All notable changes to **TailAI Hub** and its bundled multi-platform desktop/mobile clients are documented here.

## v1.0.0 (2026-12-10)

- **Native multi-CLI orchestration & unified extensions hub**: Bring official coding CLIs and custom OpenAI / Anthropic providers into one workbench with unified Skill & MCP marketplaces, 8-engine symlink/config discovery and sync, plugins, and slash commands.
- **Reviewer-worker delegation & decoupled account binding**: Delegate read-only planning and scoped implementation across engines with `--allowed-paths` write locks, decoupled model/account persistence, per-thread subagent overrides, upstream fallback retries, objective acceptance checks, and inline Git diff review.
- **Interactive questions, streaming motion & live tool status**: Support interactive single/multi-select question cards, manual needs-confirmation flags, smooth streaming text reveal, and live trailing tool/elapsed status across desktop, tablet, and mobile viewports.
- **Embedded desktop backend & first-run workbench picker**: Windows, macOS, and Linux installers bundle the complete TailAI Hub engine, requiring no Python or Tailscale setup; choose a local or remote workbench on first launch and switch profiles from the tray.
- **Secure native clients & signed updates**: Six-platform clients share one connection experience and the new TailAI brand icons; the Tauri v2.13+ desktop shell uses least-privilege ACLs and signed in-app updates, while mobile clients support signed package installation and update progress.
- **Fail-Closed multi-exit routing & blue-green releases**: Route engines or threads through direct, HTTP, or SOCKS5 exits without silent fallback, and deploy always-on services with blue-green slots, active-run draining, and loopback-only controls.
- **Local usage ledger & transparent quotas**: Track tokens, cache hits, TTFT/TPS, context usage, rate-limit windows, and equivalent API costs in local SQLite without third-party telemetry.
- **IM remote control & multi-session workflows**: Pair WeChat, Feishu, or Telegram to launch, inspect, and stop long-running tasks remotely; compare up to six engines side by side and continue work across desktop, mobile, and terminal.
- **Open-source release infrastructure**: Include cross-platform source launchers, multi-architecture GitHub Actions builds, release manifests, SHA-256 checksums, and unified update metadata for self-hosted and public distributions.
