# Changelog

All notable changes to **CrewDeck** and its six native clients are documented here. Dates use UTC+8.

## [v1.4.4] - 2026-12-22

### Cross-device notifications & auto-refresh reliability

- **跨设备通知全局已读静默与同轮合并推送 (cross-device notification read silence & single-turn dedup)**: added `/api/push/should-display`, `inbox_ack` cross-device dismissal broadcasts, `device_id`/`replace_id` subscription deduplication, and 600s push deduplication; end-of-turn runner and reminder notifications merge cleanly into a single notification with aligned tokens.
- **任务卡片防秒缩、系统推送 8 秒保护期与 SW 前置复核 (popup retention, 8s OS banner grace & SW pre-check)**: automatic read sync preserves in-page task completion cards (`keepTaskPopups`), OS banners gain an 8-second display grace period (`SYSTEM_NOTIFY_BANNER_GRACE_MS=8000`), Service Worker moves stale offline push checks before `showNotification` to prevent flash-dismissal, and live question pushes record their initial watermark immediately to prevent 4-second duplicate reminders.
- **客户端与网页版本去重及空闲无损刷新 (client/web update dedup & idle lossless reload)**: semantic version comparison clears stale update banners when already on the same or newer version, and `scripts/build_app_js.mjs` embeds `data-shell-key` on `index.html` for reliable Service Worker idle reload without interrupting drafts or running turns.

### Hub self-update checks & local gateway tabs

- **Hub 服务端新版本检测与终端一键升级 (Hub update check API & CLI upgrade script)**: added `modules/hub_updates.py` (`/api/hub/updates/*`), `VERSION`, and `scripts/upgrade.sh` with `--check`, dirty-tree guardrails, pre-upgrade backups, and zero-touch preservation of `.env`, `data/`, and `home/`.
- **本机网关对接单栏页签与 Magpie 公网入口切换 (single-column gateway tabs & Magpie public URL toggle)**: refactored the local gateway bridge UI into clean Magpie / Sub2API / Generic tabs, added `magpie_public_url` and local/public `endpoint_mode` switching with one-click copy, and added `127.0.0.1:3425` to default local gateway allowlists.

### WorkBuddy ACP stability & cooldown recovery

- **WorkBuddy ACP 连接池稳定性与权限模式修复 (WorkBuddy ACP pool hygiene & permission mode)**: non-plan sessions pass `--permission-mode bypassPermissions` while keeping `plan` strictly read-only; borrowed connections returning empty turns or experiencing `steer` handoffs are discarded instead of polluting the pool.
- **WorkBuddy 0× 限免积分耗尽冷却对齐次日回血窗口 (0× free-tier cooldown aligned to UTC+8 00:15 recovery)**: credits exhaustion without an upstream reset time now cools down to `00:15 UTC+8` next day and clears automatically once refreshed credits recover above zero.

### Six clients synced to v1.4.4

- **v1.4.4 client rollout**: Windows, macOS, Linux, Android (`versionCode` 1040499), iOS (build 11), and HarmonyOS (`versionCode` 1040499) manifests, native bridges, release defaults, and docs are aligned to v1.4.4.

## [v1.4.3] - 2026-12-21

### Settings Center V2 & cross-page search

- **双栏设置中心 V2 与跨页搜索 (two-column Settings Center V2 & cross-page search)**: the settings experience is rebuilt as a two-column layout with grouped navigation, responsive panels, and a cross-page search that jumps directly to matching settings, account, channel, and workspace entries.
- **Unified panel layout and resizers**: settings sections share consistent spacing, sticky actions, and collapsible groups across desktop and narrow viewports.

### Parallel workspace isolation & merge arbitration

- **并行工作区自动隔离与三方合并 / AI 裁决 (automatic parallel workspace isolation, three-way merge & AI arbitration)**: concurrent subagent tasks that touch overlapping paths are isolated into separate sandboxes automatically, then merged back with three-way merge arbitration; conflicting edits can be resolved by an AI arbiter with an auditable decision trail and reversible merge records.
- **Workspace merge policy API & controls**: project-level merge policies (auto-merge, arbiter, manual review, and allowed paths) can be listed, saved, resolved, and deleted from the UI and API, with revert and worker-selection controls for completed merges.

### File preview & panel resizing

- **文件胶囊直达预览与新标签页预览 (direct file-capsule preview & new-tab preview)**: file capsules in messages and tool output open an inline or full preview directly, and any file can be opened in a dedicated new-tab preview with syntax highlighting, metadata, and safe path boundaries.
- **全站六区面板拖拽缩放 (resizable drag handles across six panel regions site-wide)**: panel dividers can be dragged and persisted across the six main workbench regions, including sidebar, conversation, preview, side terminal, monitor, and inspector areas.

### Compaction thresholds & usage analytics

- **多引擎自动压缩阈值 (multi-engine auto-compaction thresholds)**: each engine can configure its own context auto-compaction threshold, with per-engine defaults, live threshold markers, and consistent compaction behavior across native CLI engines and custom providers.
- **用量与配额流式刷新 / 独立积分池核算 / 四色词元拆分 (streaming usage & quota refresh, independent credit-pool accounting, four-color token breakdown)**: usage analytics and quota panels refresh incrementally over streaming updates without full reloads; WorkBuddy international and domestic credit pools are accounted independently with per-channel minimum usable credit floors; token statistics are split into four color-coded buckets (input, cache, output, and reasoning/total) across conversation, account, and billing views.
- **异常告警卡移除折叠切换按钮改显全量具体账号模型与剩余冷却明细 (alert card cleanup with full account/model cooldown details)**: anomaly alert cards remove the fold/expand toggle button and directly show the full list of affected accounts, models, and remaining cooldown timers with exact scope and expiration details.

### Six clients synced to v1.4.3

- **v1.4.3 client rollout**: Windows, macOS, Linux, Android (`versionCode` 1040399), iOS (build 10), and HarmonyOS (`versionCode` 1040399) manifests, native bridges, release defaults, and docs are aligned to v1.4.3.

## [v1.4.2] - 2026-12-21

### Full-stack performance optimizations

- **Storage and query indexes**: SQLite composite indexes accelerate message and subagent run queries, a read-only connection pool serves read paths, and subagent run blobs larger than 4 KB are transparently compressed with zlib.
- **Cross-process setting cache**: setting cache entries are invalidated by version across processes so changes propagate promptly without stale reads.
- **Streaming persistence and rendering**: streaming progress persistence is throttled, and frontend rendering optimizations reduce redundant work during live updates.

### Usage analytics & live billing accuracy

- **Failed-turn usage inclusion**: failed turns with real token or cost consumption are now included in usage analytics while zero-usage startup failures remain excluded.
- **Live streaming usage snapshots**: streaming runs persist live token and cost snapshots every second and broadcast usage updates across clients.
- **UTC+8 daily analytics**: daily and per-account usage analytics align strictly to UTC+8 calendar days with per-account matching.

### IM channels UX & adaptive typography

- **Simplified IM channel setup**: IM channel configuration no longer exposes engine jargon, and per-instance routing is collapsible while defaulting to the active web workspace settings.
- **Unified custom selects**: settings and overlays share consistent 13px custom select dropdowns.
- **Adaptive input typography**: input font sizing adapts across desktop, touch, and iOS viewports.

### Six clients synced to v1.4.2

- **v1.4.2 client rollout**: Windows, macOS, Linux, Android (`versionCode` 1040299), iOS (build 9), and HarmonyOS (`versionCode` 1040299) manifests, native bridges, release defaults, and docs are aligned to v1.4.2.

## [v1.4.1] - 2026-12-20

### Conversation-level token & cost split

- **Main / subagent token and cost split**: thread summaries and snapshot versions now carry `main_tokens`, `subagent_tokens`, `subagent_count`, `main_cost_usd`, and `subagent_cost_usd`, excluding failed subagent runs and keeping main and subagent usage clearly separated in thread lists, chat telemetry, and billing breakdowns.
- **Consistent split badges**: thread rows, streaming telemetry, combined turn totals, and the session billing sheet share one main/subagent breakdown format, while pure heartbeat updates no longer bump the sidebar list version unnecessarily.

### Mobile composer & navigation polish

- **26px mobile status strip**: the mobile composer collapses to a single-line input with a compact 26px context / quota / speed status strip, and a `+` entry opens a unified sheet for attachments, slash commands, stash, model/mode, egress, and live usage.
- **Five sub-overlays with layered back**: egress, model, context, quota, and stats sub-overlays support an explicit back button plus system back-gesture/`popstate` navigation that returns layer by layer to the composer sheet without losing state.
- **Short-viewport model sheet**: the model picker drawer now fits short mobile viewports and tablet portrait layouts, keeps locked egress state visible, and prevents misleading exit switches when a local gateway, channel default, or fixed account takes over.
- **Six clients synced to v1.4.1**: desktop, Android (`versionCode` 1040199), iOS (build 8), and HarmonyOS (`versionCode` 1040199) manifests, bridge fallbacks, connection assets, release workflow defaults, and docs are aligned to v1.4.1.

## [v1.4.0] - 2026-12-19

### Architecture convergence: single instance, dual modes

- **Local / VPS dual runtime**: one codebase adapts automatically to a local desktop (`local` mode) or an always-on cloud server (`vps` mode). A single instance listens on port `18880`, with reverse proxy or Tailscale for remote access.
- **Desktop packages start locally**: Windows `.exe`, macOS `.dmg`, and Linux `.AppImage` / `.deb` installers bundle the backend engine and start in `local` mode on double-click, while still allowing connection to a remote VPS.
- **Single-instance operations**: Docker Compose and single-instance systemd units are the documented VPS routes; upgrades restart one instance and preserve active conversations through heartbeat leases.

### Interface, themes & desktop feel

- **Three built-in visual styles**: Default, cool-geek Linear, and warm Paper, with a custom accent color and a minimal top/bottom bar.
- **Four-viewport anti-jitter experience**: desktop light/dark, iPad portrait/landscape, and mobile layouts keep controls visible and stable without overflow or clipping.
- **3-step first-run onboarding**: local desktop first launch guides users through environment checks, engine binding, and local / remote mode selection.
- **Cmd+K zero-latency command palette**: keyboard-first navigation and actions across the workbench.
- **Local preview element annotation**: annotate elements directly on local previews and attach them to the conversation.
- **LAN and Tailscale QR-code relay**: continue a session on mobile by scanning a QR code over the local network or Tailscale.

### Permissions, quota governance & reliability

- **ActionGate `managed_auto`**: Fail-Closed permission gate that automatically allows low-risk actions within the authorized scope and denies anything outside it pending explicit confirmation.
- **AGY Google Workspace Team quota parsing**: parse AGY team quota windows and surface them in quota views.
- **Dots 90% auto circuit breaker**: Dots automatically trips the breaker when quota usage reaches 90% to avoid continued consumption.
- **Daily first-use model refresh per account**: each account refreshes its available model list automatically on its first use each day.
- **Lease-safe single-instance lifecycle**: heartbeat-backed leases and graceful shutdown keep in-flight work intact; startup recovery only reaps orphaned or expired runs.

### Remote observation, terminals & media

- **VPS right-side Playwright live observer**: watch browser execution live from a right-side panel in VPS mode for remote QA.
- **Persistent multi-tab hidden side terminal**: side terminal supports multiple tabs and keeps state when hidden across session switches.
- **200 MiB video attachments**: upload and play video attachments up to 200 MiB in a single message.
- **Multi-instance IM channels**: WeChat, Feishu, and Telegram remain independently configurable, with interactive questions answerable directly in chat.
- **Six native clients**: Windows, macOS, Linux, Android, iOS, and HarmonyOS clients, plus Web/PWA, are synchronized to v1.4.0 and share the unified multi-server connection page.

## v1.3.0 (2026-12-17)

### Engine ecosystem & account control

- **Broader native engine coverage**: added Qoder discovery and WorkBuddy China / international logical engines, with site-aware account storage, login guidance, quota views, and routing.
- **Public ACP runtime**: native drivers and ACP extensions share streaming text/thinking/plan/tool/usage events, plan/auto permission policies, multi-turn resume, cancellation, and process-group cleanup.
- **Per-account concurrency balancing**: cross-process file-lock leases enforce configurable single-account concurrency, queue excess work without burning tokens, release stale slots after process exit, and respect explicit account locks and exit capacity.
- **Unified account API Key lifecycle**: supported engines use one masked status/set/clear flow; new endpoints reject the legacy clear sentinel, validate key format, and never return plaintext keys.
- **429 cooldown and recovery**: transient rate-limit and concurrency errors enter a short, visible cooldown; account selection skips cooling slots and reconciles stale state instead of retrying the same account blindly.

### Orchestration, usage & local files

- **Reviewer/worker parallelism**: 1/2/4/6/8-way parallel execution combines scoped write locks, queued waits, objective verification, same-side blind review, and step-level subagent traces.
- **On-demand single-file fetch**: the PC companion agent can read one allowed local file through chunked RPC instead of syncing an entire disk; workspace allowlists, path-escape checks, symlink/reparse-point rejection, and size limits remain enforced.
- **Lightweight SWR usage ledger**: stale-while-revalidate responses keep analytics responsive, cross-process `data_version` changes refresh `/ws/events`, and failed rounds are excluded from completed-turn totals.
- **Quota and account views**: 7/30-day trends, cache-hit rate, service/model/account rankings, cooldown state, and per-account concurrency are exposed without treating provider quota pages as replaceable by local estimates.

### IM, interaction & frontend

- **IM multi-instance channels**: WeChat, Feishu, and Telegram support multiple independently paired instances with separate routing defaults, allowlists, runtime state, and shared cross-process persistence.
- **Interactive questions in chat**: main-thread and subagent questions are rendered for IM, pushed to the originating chat, and can be answered directly so the waiting run continues.
- **Four-viewport UI polish**: desktop light/dark, iPad, and mobile layouts were checked for clipped controls, horizontal overflow, sheet truncation, and tap obstruction.
- **Streaming debounce**: batched streaming updates reduce redundant rendering while preserving tool status, subagent cards, question state, and final content.
- **Thinking-stream and tablet anti-jitter**: stable summary rows, reusable full-trace signatures, single-run auto-fold transitions, and clamped terminal scroll anchoring prevent horizontal jumps and bottom overshoot; iPad portrait/landscape telemetry and status-bar layouts stay fixed while tokens and elapsed time grow.
- **Updated v1.3.0 visuals**: the architecture diagram and seven workbench/settings/analytics/IM/mobile/client previews match the released interface and M4 brand system.

### Six native clients & desktop packages

- **v1.3.0 client rollout**: Windows, macOS, Linux, Android, iOS, and HarmonyOS client versions and release metadata were synchronized to 1.3.0.
- **Desktop engine and local-file plugin**: desktop packages embed the backend plus the PC companion/file addon; frozen sidecar checks verify the new account, ACP, local-file, and frontend modules are actually included.
- **Unified connection experience**: the shared connect page and CrewDeck-visible branding are synchronized across desktop, Android, iOS, HarmonyOS, and PWA.
- **Compatibility identifiers retained**: `dev.tailai.client`, the Tauri updater public key, `window.TailAINative`, `tailai.servers.v1`, and the `tailai-subagent` alias remain valid; `crewdeck-subagent` is the primary command.

### Deployment, reliability & privacy

- **Graceful release handoff**: during upgrades, new work goes to the active instance while existing HTTP/WebSocket conversations finish cleanly; retryable draining responses can be replayed against the active instance.
- **Lease-safe recovery**: heartbeat-backed `active_run_leases` protect active runs; startup recovery only reaps orphaned or expired work and never bulk-interrupts running or streaming sessions.
- **Cross-process state refresh**: SQLite `data_version` polling refreshes the event stream after writes from another process.
- **Loopback-only control plane**: internal runtime status and drain endpoints require direct loopback access plus `ss --cgroup` socket ownership checks and must not be exposed by Caddy or Tailscale Serve.
- **Brand and documentation dual recognition**: public documentation consistently uses CrewDeck while preserving documented TailAI compatibility identifiers and commands.
- **Privacy and release hardening**: documentation, skills, client metadata, and release assets were audited for private domains, instance addresses, production paths, credentials, and internal exit identifiers; public examples use `/opt/crewdeck` or `~/CrewDeck`.

## v1.2.1 (2026-12-13)

### Usage analytics polish

- **Per-model bill**: model and engine on two lines, compact token counts with exact values on hover, cache-hit colour dots, bold subtotals, dimmed unpriced or empty rows, a multi-model total row, and a card layout in narrow containers instead of horizontal scrolling.
- **Per-turn ledger**: the session bill's 10-column turn table is now a 7-column ledger (time, duration, and usage source sit under the model name; phase columns use the stage colours), turning into one card per turn on phones.
- **Breakdown cards**: service share rows, the Top 8 cost ranking, and exit-gateway traffic now sit in consistent cards; the gateway card hides when it has no data, and the collapsible bill header reads "展开明细 / 收起".

### Maintenance

- **Privacy regression test**: no longer lists concrete instance addresses; any restorable `100.64.0.0/10` address outside the synthetic test samples now fails the check.

## v1.2.0 (2026-12-12)

### Recommended settings & client updates

- **Polished recommended settings**: three presets, 17 configurable options, snapshot rollback, and one-click restore.
- **Stable / Beta client updates**: automatic updates with multi-line release-note dialogs, UA-CH architecture recommendations, 512 MiB streamed downloads, and signed release webhooks.

### Interaction, relay & monitoring

- **Interactive questions**: automatic progression across single-select questions, a collapsible question capsule, pending-answer state that pauses reasoning and judgement text while preserving the draft, and tap-to-open hidden reasoning.
- **Cross-session relay**: choose engine, model, reasoning effort, and account lock inside the relay dialog; concise handoff by default, completion re-checks, and lease-release fixes.
- **TriBody monitor**: the second screen is now a minimal optical star dial with steady-state anchoring, idle hiding, deep links, and strict-mode WebSocket heartbeats.
- **Full-stack reliability**: native CLI title sync, a separate system-rules channel, unified workspace authorization, database PID-reuse and WAL limits, side-by-side board content preservation, and mobile zoom recovery.

## v1.1.1 (2026-12-11)

### Monitor, relay & client refresh

- **Read-only companion monitor overhaul**: polished `/monitor` across light and dark themes with an aligned two-column layout, non-overlapping multi-upstream relay flow cards, de-collided orbit labels on mobile, and multi-account pooled quota cards. Per-account quota bars use a compact two-column layout, while the Orbit HUD summarizes the pool, hides unauthenticated services, and avoids misleading 0% rings for accounts without quota windows.
- **Sidebar active-thread highlight**: increased light/dark contrast for active conversations and fixed active-thread visibility inside collapsed folders.
- **Zero-token relay persistence & upstream re-run rollback**: preserve `waiting_relay` / `push_when_done` across WebSocket snapshots and thread-detail caches; reset stale upstream completion/failure buckets when an upstream starts a new turn; prioritize live running state over stale labels.
- **Desktop and multi-platform client refresh**: bumped all desktop installers, including the Windows x64 EXE with bundled backend sidecar, and mobile packages to **v1.1.1** with updated embedded engine and web UI.

## v1.1.0 (2026-12-11)

### Brand, clients & compatibility

- **CrewDeck brand upgrade**: the former `tail-ai-hub` project is now **CrewDeck**, a proactive multi-CLI orchestration and relay workbench. Repository and releases: `https://github.com/2094163043/CrewDeck`. The web workbench and all six native clients adopt the **M4 icon system**.
- **Six native clients + Web/PWA**: Windows, macOS, and Linux Tauri desktop apps; Android, iOS, and HarmonyOS native apps; plus installable Web/PWA. Desktop builds embed the backend engine, and mobile clients share the multi-server connect experience.
- **Unified icon and connection assets**: `clients/scripts/build_icons.py` generates the M4 vector master and platform icons; `clients/scripts/sync_connect_assets.mjs` synchronizes the shared connection UI into Android, iOS, and HarmonyOS, with a CI consistency check.
- **Hot-update compatibility retained**: existing installations keep `dev.tailai.client`, the Tauri update public key, `window.TailAINative`, and `tailai.servers.v1`. `bin/tailai-subagent` also keeps its name so existing scripts continue to work.
- **Release integrity and rollback**: tagged builds publish platform packages, signed update metadata where applicable, `releases-manifest.json`, `latest.json`, and `SHA256SUMS.txt`. Desktop and Android are required jobs; iOS and HarmonyOS remain optional. Keep the previous package and a compatible data backup for client rollback.

### Crew orchestration & advisor gate

- **Hub-Worker delegation**: native multi-engine dispatch combines read-only planning, `--allowed-paths` write locks, zero-token lock queuing, `--verify-cmd` acceptance checks, and same-side read-only blind review. Interrupted dispatch chains clean up orphaned processes, signal files, locks, queues, and snapshots.
- **Advisor gate with explicit enums**: `--advisor-gate` accepts exactly `visual_or_tone`, `major_plan_fork`, or `rework_arbitration`. Consultations are plain text only (≤ 3 KB), tool-free, and limited to 3 per rolling 5 hours. `--advisor-dry-run` preflights without consuming quota; `--advisor-override` with `--advisor-reason` records an intentional break-glass call.

### Official ACP Registry & Kimi Code CLI 2.10.0

- **Official ACP Registry 1.0.0 catalog sync**: CrewDeck bundles a slim **47-entry Apache-2.0 official snapshot** and exposes **36 deduplicated `ext:*` ACP extensions** after core-engine mapping and legacy-ID filtering. The CLI / ACP discovery sheet supports online synchronization through `POST /api/cli-discovery/sync-registry`; network or payload failures preserve the previous cache or built-in snapshot.
- **Complete universal ACP runtime**: registry metadata supplies the exact ACP arguments and safe environment defaults, while the shared stdio client handles JSON-RPC/NDJSON streaming, text/thinking/plan/tool/usage events, plan read-only and auto read-write approvals, multi-turn load/resume with new-session fallback, cancellation, and process-group cleanup. The discovery UI shows host architecture and ARM64 compatibility, provides copyable terminal commands for manual installation, and keeps rows, actions, install hints, and UTC+8 sync time uncut across desktop light/dark, iPad, and mobile viewports.
- **Kimi Code CLI 2.10.0 resident ACP adaptation**: the `kimi` driver runs `kimi acp` through a pooled adapter isolated by account, model, proxy, and CLI home. It supports the current `.kimi-code` layout with legacy `.kimi` fallback, China `kimi.com` / international `kimi.ai` OAuth with **5h/7d quota snapshots**, and native `KIMI_MODEL_*` API-key mode. Coding models expose a **256K (262,144-token) context window**; plan mode enforces native read-only behavior and rejects write/execute approvals, while auto mode permits scoped read-write work. Native slash and compaction-only requests retain a safe one-shot fallback.

### Agent OS & proactive work

- **Meta Muse Spaces**: goal-based dynamic project spaces with structured status, metrics, checklist, feed, digest, and web-watch cards. Conversations can bind to a space and receive a concise space context prefix; card fields and rendering are normalized and injection-safe.
- **Cross-session long-term memory**: explicit user preferences and established rules persist at global, workspace, or space scope. Suspected credentials are rejected on write and filtered during context injection.
- **Muse Sentinel action approvals**: sensitive email, external webhook, external IM, high-risk shell, and browser-submit actions require approval. The audit chain covers pending, approved, rejected, executed, and expired states, with masked previews for sensitive payload fields.
- **Event triggers and connectors**: Webhook, read-only incremental IMAP email, public-web watch, and relay-hook events can start or update a target conversation. Connector secrets are isolated and only masked values are returned; public-web URLs receive SSRF validation.
- **Dot / Muse proactive assistants**: resident scheduled inspections and reports wake their target conversations when due, push progress updates, and pre-compact hot context after a turn to keep long-running sessions light.

### Relay, monitoring & interaction quality

- **New `/relay` cross-session handoff**: relay setup can create a blank downstream conversation from a running upstream conversation or an empty canvas, as well as target an existing conversation. Single-upstream waits and multi-path fan-in consume no tokens while idle.
- **Safe model fallback**: new relay targets sanitize inherited model and effort settings through `resolve_safe_model_choice`; AGY placeholder or invalid cached models fall back to a valid remembered model, a known model, or the CLI default.
- **1,200-character handoff budget**: the generated handoff header is capped at 1,200 characters, with summary/file degradation for many upstreams. Handoff modes include `summary`, `diff_only`, and `minimal`; optional recommended-answer adoption prevents confirmation questions from stalling a relay.
- **`/monitor` read-only second screen**: `/monitor` and `GET /api/monitor/snapshot` provide a no-store aggregate view of active work. Monitor-originated mutating requests are rejected, making the second screen safe for observation without dispatching changes.
- **Long-task reminders**: configurable milestone pushes for tasks running 30 minutes or longer, plus per-session “notify me when done”, through supported push and IM channels.
- **Frontend micro-interactions**: pre-send Canvas image annotation, ≥ 32 KiB paste auto-fold, Prompt Stash draft parking, Git Diff multi-line annotations with all-uncommitted / this-turn filters, body file-capsule preview/edit/download/add-to-draft, multi-session snooze, and todo batch flow.
- **Mobile and iPad fixes**: responsive streaming and navigation, touch-safe sheets, stable controls without overlap, preserved drafts, Android theme persistence, and composer text of at least `16px` to prevent iOS focus zoom.
- **Live execution transparency**: streaming turns keep a trailing status line with the current tool and elapsed time; subagent questions bubble to the parent with a Hub → Sub → Grandchild lineage view.

### Quota governance & privacy

- **Honest quota boundaries**: the local ledger records tokens, cache hits, TTFT/TPS, context use, available quota windows, and equivalent cost. Quota cards and forecasts help planning; same-channel accounts use explicit selection and locks. Custom API channels support daily and total cost limits. CrewDeck does not claim quota-driven automatic dispatch or automatic account switching.
- **Privacy audit tooling**: `scripts/privacy_audit.py` scans release content for forbidden private accounts, domains, local paths, and internal IP ranges; v1.1.0 documentation and bundled skills pass with zero findings.

## v1.0.0 (2026-12-10)

- **Native multi-CLI orchestration & unified extensions hub**: official coding CLIs and custom OpenAI / Anthropic providers in one workbench, with Skill and MCP marketplaces, plugin management, and slash-command discovery.
- **Reviewer-worker delegation**: read-only planning and scoped implementation across engines with write locks, model/account preferences, per-thread overrides, objective acceptance checks, and inline Git diff review.
- **Interactive questions & streaming UI**: single/multi-select question cards, needs-confirmation markers, streaming motion, and live tool status across desktop, tablet, and mobile.
- **Embedded desktop backend**: Windows, macOS, and Linux installers bundle the engine; first launch selects a local or remote workbench.
- **Secure clients & updates**: shared connection flow, least-privilege Tauri configuration, signed desktop update metadata, and signed Android packages.
- **Fail-Closed exits & single-instance releases**: direct, HTTP, and SOCKS5 exits fail explicitly; single-instance deployments upgrade with graceful shutdown and lease recovery.
- **Local usage ledger**: tokens, cache hits, TTFT/TPS, context windows, quota snapshots, and equivalent API costs in local SQLite without third-party telemetry.
- **IM control & multi-session workflows**: pair supported IM channels to launch, inspect, and stop work; compare up to six sessions side by side.
- **Release infrastructure**: cross-platform launchers, multi-architecture GitHub Actions builds, manifests, checksums, and unified update metadata.
