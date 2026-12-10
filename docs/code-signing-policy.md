# Code Signing Policy

This policy applies to binary distributions built and published from `2094163043/tail-ai-hub`.

## Signing Status

Windows `.exe` installers and macOS `.dmg` packages are not currently signed with a commercial Authenticode certificate or Apple notarization. Official release packages rely on GitHub-hosted CI builds, `SHA256SUMS.txt` checksums, and Tauri `minisign` update signatures (plus CI-signed Android `.apk` releases) until third-party platform code signing is enabled.

## Team Roles

| Role | GitHub Account | Responsibilities |
| --- | --- | --- |
| Authors & Committers | `@2094163043` | Author source changes and maintain release workflows. |
| Reviewers | `@2094163043` | Review commits, dependency updates, and release manifests prior to tagging. |
| Approvers | `@2094163043` | Verify CI build provenance and approve release signing requests. |

All maintainers holding commit, review, or signing approval privileges enforce Multi-Factor Authentication (MFA) on GitHub and signing platforms.

## Build Provenance & Integrity

- Official releases are built exclusively on GitHub-hosted CI runners from tagged commits in the public repository.
- Release assets are accompanied by `SHA256SUMS.txt` checksums and, for desktop auto-updates, Tauri `minisign` `.sig` signatures verified before installation.
- Unsigned local developer builds are never uploaded as official release binaries.

## Privacy Policy

TailAI Hub and TailAI Client run locally on the user's machine or on a user-operated server. The software does not collect telemetry, analytics, or personal data, and does not transmit user information to external networks without the user's explicit configuration and consent (such as connecting to a user-specified AI model provider, CLI backend, or self-hosted TailAI Hub server).
