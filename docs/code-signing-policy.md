# Code Signing Policy (v1.4.0)

This policy applies to binary distributions of CrewDeck v1.4.0 and its six native clients built and published from [`2094163043/CrewDeck`](https://github.com/2094163043/CrewDeck).

## Signing Status

Windows `.exe` installers and macOS `.dmg` packages are not currently signed with a commercial Authenticode certificate or Apple notarization. Android APKs are signed and verified in CI; iOS and HarmonyOS builds are optional and require their platform credentials when enabled. Official release packages rely on GitHub-hosted CI builds, `SHA256SUMS.txt` checksums, and Tauri `minisign` update signatures (plus CI-signed Android `.apk` releases) until third-party platform code signing is enabled.

## Team Roles

| Role | GitHub Account | Responsibilities |
| --- | --- | --- |
| Authors & Committers | `@2094163043` | Author source changes and maintain release workflows. |
| Reviewers | `@2094163043` | Review commits, dependency updates, and release manifests prior to tagging. |
| Approvers | `@2094163043` | Verify CI build provenance and approve release signing requests. |

All maintainers holding commit, review, or signing approval privileges enforce Multi-Factor Authentication (MFA) on GitHub and signing platforms.

## Build Provenance & Integrity

- Official releases are built exclusively on GitHub-hosted CI runners from tagged commits in the public repository.
- Release assets cover Windows, macOS, Linux, and Android by default; iOS (`.ipa`) and HarmonyOS (`.hap`) are optional and may be skipped. Always inspect the assets attached to the tag.
- Release assets are accompanied by `SHA256SUMS.txt` checksums and, for desktop auto-updates, Tauri `minisign` `.sig` signatures verified before installation.
- Keep the previous platform installer and a compatible data backup before upgrading. Native-client rollback means reinstalling the previous package and restoring its compatible data; self-hosted single-instance rollback means restoring the previous source release and the backed-up `data/` directory, then restarting the service.
- Unsigned local developer builds are never uploaded as official release binaries.

## Privacy Policy

CrewDeck and its bundled clients run locally on the user's machine or on a user-operated server. The software does not collect telemetry, analytics, or personal data, and does not transmit user information to external networks without the user's explicit configuration and consent (such as connecting to a user-specified AI model provider, CLI backend, or self-hosted CrewDeck server).
