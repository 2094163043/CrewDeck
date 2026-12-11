# Security Policy / 安全政策

## Supported Versions / 支持维护的版本

Only the latest release on the `main` branch receives security fixes.

仅 `main` 分支的最新正式版本提供安全更新。

## Reporting a Vulnerability / 漏洞反馈

Please **do not** open a public GitHub issue for security vulnerabilities, credential leaks, or authentication bypasses.

请勿在公开 Issue 中直接披露安全漏洞、凭据泄露或鉴权绕过问题，推荐通过以下方式私密反馈：

- Use **GitHub Private Vulnerability Reporting** ([Security Advisories](https://github.com/2094163043/CrewDeck/security/advisories/new)) on this repository.
- Include reproduction steps, affected version/platform, and potential impact. Redact credentials, personal domains, internal addresses, and private conversation content.

We aim to acknowledge reports within 48 hours and coordinate a fix before public disclosure.

## Security & Privacy Baseline / 安全与隐私基线

- **Local-first**: All sessions, usage ledgers, and configuration stay on your own machine or self-hosted server; CrewDeck sends zero third-party telemetry.
- **Loopback by default**: The Hub binds to `127.0.0.1:18880` by default; public deployments require `HUB_ACCESS_MODE=password` behind HTTPS (Caddy or Tailscale Serve).
- **Fail-Closed exit routing**: Protected upstream proxies fail explicitly on disconnect instead of silently falling back to direct traffic.
- **Scoped delegation**: `--allowed-paths` limits subagent writes; `--verify-cmd` supplies objective acceptance checks. Red-line actions still require explicit user approval.
- **Advisor boundary**: `--advisor-gate` is plain-text and tool-free, with a rolling consultation limit. `--advisor-override` is intentional and must carry an audited reason.
- **Agent OS guardrails**: long-term memory rejects suspected credentials; Muse Sentinel requires approval for sensitive actions; connector secrets are isolated and masked; IMAP is read-only and public-web watches validate URLs against SSRF.
- **Read-only monitoring**: `/monitor` and `GET /api/monitor/snapshot` are observation surfaces; monitor-originated mutations are rejected.
- **Compatibility is not credential exposure**: preserve `dev.tailai.client`, the Tauri update public key, `window.TailAINative`, and `tailai.servers.v1`; none is a user secret.
- **Release verification**: Check official six-platform downloads against `SHA256SUMS.txt`, review update signatures, and read our [Code Signing Policy](docs/code-signing-policy.md). iOS and HarmonyOS release jobs are optional, so verify which assets a tag actually publishes.
