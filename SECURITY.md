# Security Policy / 安全政策

## Supported Versions / 支持维护的版本

Only the latest release on the `main` branch receives security fixes.

仅 `main` 分支的最新正式版本提供安全更新。

## Reporting a Vulnerability / 漏洞反馈

Please **do not** open a public GitHub issue for security vulnerabilities, credential leaks, or authentication bypasses.

请勿在公开 Issue 中直接披露安全漏洞、凭据泄露或鉴权绕过问题，推荐通过以下方式私密反馈：

- Use **GitHub Private Vulnerability Reporting** ([Security Advisories](https://github.com/2094163043/tail-ai-hub/security/advisories/new)) on this repository.
- Include reproduction steps, affected version/platform, and potential impact.

We aim to acknowledge reports within 48 hours and coordinate a fix before public disclosure.

## Security & Privacy Baseline / 安全与隐私基线

- **Local-first**: All sessions, usage ledgers, and configuration stay on your own machine or self-hosted server; TailAI Hub sends zero third-party telemetry.
- **Loopback by default**: The Hub binds to `127.0.0.1:18880` by default; public deployments require `HUB_ACCESS_MODE=password` behind HTTPS (Caddy or Tailscale Serve).
- **Fail-Closed exit routing**: Protected upstream proxies fail explicitly on disconnect instead of silently falling back to direct traffic.
- **Release verification**: Check official downloads against `SHA256SUMS.txt` and review our [Code Signing Policy](docs/code-signing-policy.md).
