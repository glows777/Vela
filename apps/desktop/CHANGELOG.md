# Vela Desktop changelog

## [Unreleased]

### Added

- **Unified local & remote Herdr Git worktree backend (`GitWorktreeService`, Slice B1)**: added stateless Electron-free local (`execFile`) and remote SSH (`herdr-core` `machine.exec` / `hc exec --on`) Git worktree listing, branch discovery (`origin/HEAD` default-branch detection), creation with explicit `worktreeBaseRef`, optional regular-file `.vela/worktree-setup.sh` execution (with symlink guards, timeout, and automatic worktree/branch rollback on failure), dirty/unpushed/landed inspection backed by a persistent `0600` `(headSha, baseSha)` JSON cache (`git merge-tree --write-tree` squash-merge detection with `git cherry` fallback), safe removal guards, throttled `gh pr` status & CI rollup queries with backoff, headless `vela.project` / `background` `Herdr.app` bypass, and typed Herdr worktree IPC (`listWorktreeBranches`, `inspectWorktree`, `removeWorktree`, `getWorktreePrStatus`). [#1239](https://github.com/glows777/Vela/issues/1239)

## [0.14.29] - 2026-12-26

### Fixed

- Supersedes the unpublished `desktop-v0.14.27` and `desktop-v0.14.28` tags (carrying Waves A–C Herdr experience parity `#1214`, `#1213`, `#1212`, the unified `Settings › Integrations` hub `#1229`, `#939`, and `#1208`): reduced unsharded 3-vCPU macOS release CI `desktop:check` concurrency from `--parallel=3` to `--parallel=2` to leave vCPU headroom for Chromium/WindowServer, waited for the async Integrations panel load after switching to `zh-Hans` in `integrations-e2e.test.ts`, and raised the live `sysctl` test timeout in `herdr-pty-retry-grace.test.ts`.

## [0.14.28] - 2026-12-25

### Added

- **Unified Local Integrations hub (`Settings › Integrations`)**: consolidated local skill, hook, shared artifact plugin, and CLI launcher management into a dedicated Electron-main-frame-only **Settings → Integrations** pane (also accessible via `⌘K` → **Settings: Integrations**), with full English (`en`) and Simplified Chinese (`zh-Hans`) localization:
  - One-click non-destructive `intelligent-ui` skill manager storing the bundled skill canonically in `~/.agents/skills/intelligent-ui` (native for Vela and Codex) and symlinking Claude Code, Antigravity, and Pi per selection (managed copy fallback on Windows), with explicit `ConfirmDialog` confirmation before replacing external skills.
  - Host context & engine hooks section covering zero-disk Desktop launch flags, Antigravity (`agy`) `vela-desktop-host v1.2.0` (`SessionStart` + gated `PreInvocation` `hc label` binding), and external terminal Claude Code / Codex CLI Herdr telemetry hooks with expandable unified diff preview and `vela setup hooks --remove`.
  - Pure-filesystem read-only startup/focus badge check (`< 10 ms`, zero writes, zero subprocesses) driving a quiet accent dot on Sidebar **Settings**, a compact count pill on **Settings → Integrations**, and a managed-only **Update all (N)** action.
  - Collapsed-by-default read-only inventory of Vela-managed internal runtime helpers (`vela-pi-telemetry.mjs` and `vela-rest.sh`) with **Reveal** actions. [#1229](https://github.com/glows777/Vela/issues/1229)

### Changed

- Streamlined **Settings → Herdr**, **Settings → Artifacts**, and **Settings → General → Command line** by removing duplicated inline hook/plugin/launcher managers and obsolete manual `hooks.json` / Codex snippets in favor of clean **Manage in Integrations** links while keeping runtime service and host-context toggles in place. [#1229](https://github.com/glows777/Vela/issues/1229)

### Fixed

- Supersedes the unpublished `desktop-v0.14.27` tag (which carries Waves A–C Herdr experience parity `#1214`, `#1213`, `#1212`, plus `#939`, `#1208`, and `#1229` backend Slices 1–2): stabilized release CI test timing margins in `herdr-store-selector.test.ts`, `message-actions.test.tsx`, `intelligent-ui-mdx.test.ts`, `intelligent-ui-markdown.test.ts`, and `notification-hud-model.test.ts`, and aligned `docs/desktop.md` security notes with default `Ask` permissions.

## [0.14.27] - 2026-12-25

### Added

- **Herdr reading, Markdown, diff, math & offline Office/ZIP polish (Wave A)**: added Thinking Markdown rendering, line-level LCS `EditDiffView` with line numbers, two-column generic/MCP tool rows, turn `+N −M` file change footers, `mtimeMs + size` local image cache-busting, and hover `Annotate` canvas editing straight into the Composer; bundled offline MIT KaTeX math (`remark-math` + `rehype-katex`, zero CDN requests, currency-safe `$5` / `$50%$` guards), settled chat Shiki lazy syntax highlighting with sticky Copy and overflow Wrap cues, GFM table Copy/CSV export, GitHub Alerts, clickable inline-code URL links, and sanitized `<details>` disclosures; added `2.5s` screen-echo fallback for non-JSONL slash commands (`/cost`, `/status`, `/help`, `/usage`, `/context`), real single-tool names in step summaries, live-tail subagent pills, auto-detected deliverable file cards, `Worked for` turn dividers, subtle code/table copy sweep feedback, and zero-dependency `node:zlib` offline previews for `.zip`, `.xlsx`, `.docx`, and `.pptx` artifacts with zip-bomb limits. [#1214](https://github.com/glows777/Vela/issues/1214)
- **Herdr approvals, keyboard ergonomics, Composer power tools & Soft Dark (Wave B)**: added empty-box `1–9`/`↑↓↵` approval shortcuts with `1500ms` typing guard, pending transcript tool-call prompt alignment (`alignApprovalPrompt`), multi-select checkboxes, inline `"Type something"` rows, scrollable `… +N more` menus, toggle rows, `1500ms` unreported-dialog polling (including unanswered Claude `AskUserQuestion` false-`done` recovery), Claude limit-menu dismissal (`closeClaudeLimitMenu`), and Stop→Send coyote-time click guards; added Composer inline `@` file and `$` Codex skill completions, type-to-focus redirect, `↑`/`↓` input history, `⌘L`, `⌘S` 20-item Prompt Stash, Markdown list continuation, clickable `HerdrContextRing` `/compact`, and `Switch model & Continue`; added anti-jump pinned `Working` sidebar, unread/draft indicators, hover archive/close and read-only `Archived chats` preview, hold-`⌘` `1–9` jump badges, `F6` landmark cycling, per-chat scheduled send, `Soft Dark` preset + `⌘⌥A` frameless live theme preview, Codex light-mode dark-panel rescue, and terminal `original`-mode `1500ms` post-input cursor following; added Composer pending-image `Annotate`, Finder non-image file paste, layered `⌘W` dismissal, route-aware Notification HUD auto-dismiss, bottom-up `⌘F` starting at the latest match with streaming highlight preservation, queue hotkeys (`⌥↑` pop last, `⌘⇧↩` steer first), `⌘Z` attachment undo, stacked multi-quote Composer pills (`ComposerReplyQuotes`), fast keyboard `⌘N` launcher (`1–9`, `←`/`→`, `Tab` Git worktree, configurable default engine), Claude Code dynamic follow-up suggestion chips, `⌘K` inline settings toggles, and `⌘⇧S` mark-done & jump-next. [#1213](https://github.com/glows777/Vela/issues/1213)
- **Herdr GUI Rewind/Branch, 1-RTT remote discovery, `pi` approval hook, multi-tab ops & cross-host search (Wave C)**: added native GUI `HerdrRewindDialog` with live LCS code diff preview, shadow-git/Claude/Codex/`pi` checkpoint restore with path/symlink containment guards, destructive Rewind-and-Resend for `Retry` / `Edit & resend`, and live Herdr Session Branching; added 1-RTT `5s`-TTL remote SSH batch discovery and bundled `pi` `tool_call` interactive `ask`-mode approval hook; added idle Auto-Sleep (allowlisted CLI flag preservation + seamless wake-on-send), keyed SHA-256 signed `OSC 7577` `/bin/sh` resting shell with static/child/prompt preconditions, macOS `kern.tty.ptmx_max` PTY headroom monitoring & `ENXIO` protected reclamation, controlled exponential-backoff transport auto-retry (excluding rate-limit/auth/4xx/credits/context-length), `10s` `chatMissGrace` disconnect anti-blanking, and `HerdrClient` topology delta/coalescing (reducing Mobile Bridge WebSocket payload traffic); added `⌘K` cross-host `In Agent Chats` full-text transcript search jumping directly into pre-filled `⌘F`, unified adaptive byte-window tailing from byte 0 with a 4-slot concurrent background `LineScanner`, and live/pre-first-message Composer `Ask` ↔ `Bypass` permission tier chips (defaulting strictly to `Ask`). [#1212](https://github.com/glows777/Vela/issues/1212)
- Added non-destructive `intelligent-ui` skill manager, Antigravity `vela-desktop-host v1.2.0` host plugin, and external hook install/remove backend support. [#1229](https://github.com/glows777/Vela/issues/1229)

### Changed

- Retired Tier 2 PTY prose/thinking scraping with zero config flags: removed `@xterm/headless` and the six dead screen-scraping/masking modules (`live-preview-screen.ts`, `live-preview-pi.ts`, `live-preview-pi-reader.ts`, `adapters/agy/fallback-preview.ts`, `screen-stitch.ts`, `herdr-live-iui-mask.ts`), slimmed `HerdrLivePreviewStream` into a zero-emulation `observe: true` `OSC 7599` byte-stream tap (remote `vela` and local/remote `pi`, immediate `CREDIT` ack) while preserving local `vela daemon` RPC streaming untouched, tightened remote working JSONL polling from `1200ms` to `800ms` so `claude`, `codex`, and `agy` deliver clean Markdown and Intelligent UI MDX directly on commit with zero PTY rewrite flashes or leaked JS, and added `16ms` per-terminal IPC coalescing in `HerdrLiveStreamHub` (0ms on first chunk after a quiet gap, synchronous flush on phase transitions/settling/clear/dispose) to eliminate O(N²) `HERDR_LIVE_PREVIEW` structured-clone IPC churn. [#1214](https://github.com/glows777/Vela/issues/1214)

### Improved

- Upgraded streaming reveal to `ByWord` locked-rate pacing (`700ms` Herdr commit reveal with overdraft carry deduction and all 4 safety guardrails preserved), `300ms` `0→1` ink fade, streaming height floor, `240ms` disclosure cursor lock across `200ms` collapse/expand transitions, `JumpToBottom` unseen badge, plain Markdown streaming healing with `singleTilde: false` and `O(delta)` prefix splitting, per-line incremental lexer end-states, unfocused-window CSS animation pausing, `StatusShimmer` numeric countdown filtering, 4-cycle `blocked` ring cap, and Notification HUD `prefers-reduced-motion` + `160ms` exit transitions. [#1214](https://github.com/glows777/Vela/issues/1214)
- Hardened Herdr CLI delivery with `EnsureSubmitted` lost-Enter retry, `ClearDraftBytes` stale draft cleanup, Claude-raw vs `pi`-pasted slash command routing, stale shell-status clearing (`dropLeftStatus` for `herdr-core #57`), and Antigravity `┃` subagent approval bar handling. [#1213](https://github.com/glows777/Vela/issues/1213)

### Fixed

- Added a dismissible bilingual notice in the Composer when draft attachments from a normal restart could not be automatically restored, persisting only bounded sanitized filenames (`<= 20` names) without raw bytes or paths. [#939](https://github.com/glows777/Vela/issues/939)
- Extended live streaming fence-tail holdback to fenced blocks inside blockquotes (`> ` / `> > `) and nested list items (list content indentation, including ordered and nested lists) while keeping top-level 4+ space indented code blocks untouched, and applied the same tail holdback to streaming full-message MDX prose (`extractMdxFallbackMarkdown` and compiled `Markdown` nodes) so trailing fenced blocks in MDX replies never flash raw delimiter prefixes. [#1208](https://github.com/glows777/Vela/issues/1208)

## [0.14.26] - 2026-12-24

### Added

- Wired full-message streaming Intelligent UI MDX into Vela Desktop (`ReplyText` / `MessageView` / `LiveStreamTurn` / `HerdrLivePreviewTurn`) behind a 0ms `hasVelaMdxSignal` fast gate (leaving plain Markdown and historical ```` ```vela-ui ```` fenced blocks 100% unchanged), with `mode`/`ptySoftWrap` plumbing through `IntelligentUiPool`, stable `instanceId` handoff across `HerdrLivePreviewTurn -> MessageView` and `LiveStreamTurn -> MessageView` (preserving mid-stream slider/input state on commit even across PTY Markdown formatting differences), Style A frameless prose flow with hover `UI | Code` MDX source inspection, nested streaming reveal animations (`opacity: 0 → 1`, `translateY(4px → 0)`, `200ms --vela-ease-out`, strictly gated by `LiveMotionContext` and `prefers-reduced-motion`), `Choice`/`Tabs` string-array shorthand polish, standard syntax-highlighted code blocks and read-only `<MermaidFigure>` inside MDX `Markdown` nodes (blocking recursive `vela-ui` and raw HTML), lifted whole-block masking for structured streams and `claude`/`codex` MDX previews, and a verified `agy` PTY safeguard masking stripped-MDX naked JS lines until `transcript.jsonl` commits. [#1192](https://github.com/glows777/Vela/issues/1192)

### Improved

- Rewrote the canonical cross-engine `intelligent-ui` skill (`examples/skills/intelligent-ui/SKILL.md`, `<= 130` lines), `VELA_DESKTOP_HOST_CONTEXT` (bumping `AGY_HOST_CONTEXT_PLUGIN_VERSION` to `1.1.0` so installed Antigravity hooks prompt to update), the Desktop Composer `/ui` single-turn fallback contract and en/zh-Hans descriptions, and `docs/desktop.md` + `examples/README.md` for full-message streaming Intelligent UI MDX (no outer fence, line-1 Markdown prose, just-in-time `<vela-js>` blocks, live `{expr}`, PTY-safe no-backticks-in-JSX-props and `<= 75`-column rules, full native primitive reference, and zero changes to `packages/vela`'s cached system prompt or default tools). [#1192](https://github.com/glows777/Vela/issues/1192)
- Embedded Herdr terminals now provide a compact top-right floating control pill (`− <size> px +`, click size to reset to Auto) and a 3-mode width policy (**Shrink to fit** default / **Original width** / **Wrap to window**), synced with `Settings → General → Terminal` (`Terminal font size` and `Terminal width`). **Shrink to fit** preserves remote PTY dimensions (`0` `SIGWINCH`) while dynamically adjusting rendered xterm `fontSize` (down to an `8 px` floor, never zooming above the configured size) so wide PTYs shared from Herdr.app fit without horizontal clipping; **Wrap to window** emits a single `RESIZE` and yields cleanly (`RESIZE(0, 0)`) on external takeover. [#1194](https://github.com/glows777/Vela/issues/1194)
- Upgraded `pi` Herdr live streaming (local and remote SSH) to lossless in-band `OSC 7599` structured deltas (`source: 'structured'`) via the auto-materialized `vela-pi-telemetry.mjs` extension (covering `message_start`, `thinking_delta`/`text_delta`, `tool_execution_start`/`tool_execution_end` anti-spoofing gates, `message_end`, and `turn_end` before `vela.phase=done`/`idle` label updates, with atomic fail-open remote `-e` materialization over `machine.exec`), and stripped Codex's right-aligned `⚠ weekly limit:` banner row from Tier 2 live PTY previews. [#1190](https://github.com/glows777/Vela/issues/1190)
- Unified Herdr main-process live streaming across all five engines into `HerdrLiveStreamHub` with explicit `HerdrLivePreview.source` (`structured` / `pty`, synced to `VelaProtocol` Swift) and in-band `OSC 7599` structured streaming over `herdr-core` observe attachments, bringing lossless real-time streaming to remote `vela` CLI sessions alongside local `vela daemon` streaming while bypassing heuristic PTY masking on structured previews. [#1190](https://github.com/glows777/Vela/issues/1190)
- Clicking a finished Herdr agent in `⌘K` Command Palette now directly resumes its underlying CLI session (`codex`, `claude`, `agy`, `pi`, or `vela`) into a live tab using existing permission/telemetry/space launch settings (reusing an already-live tab bound to the same `(machine, engine, sessionId)` and falling back silently to the read-only finished view when no session ID is resolvable), and `HerdrFinishedBar` now exposes a **Resume session** button for resumable finished sessions. [#1180](https://github.com/glows777/Vela/issues/1180)
- `Bind transcript` now resolves real session titles via `extractSessionTitleForBinding` (including Codex `session_index.jsonl`, Antigravity `.pbtxt`, Claude tail `customTitle`, and Pi tail `session_info.name`) and shows compact `shortId · folder` metadata with the full session ID and path in the tooltip instead of bare 36-character UUID rows. [#1180](https://github.com/glows777/Vela/issues/1180)

### Fixed

- Fixed Desktop completion notification previews (`formatNotificationPreview` / `formatEvaluatedNotificationPreview`) leaking `<vela-js>` hook source, JSX tags/handlers, and raw `{expr}` template expressions on full-message Intelligent UI MDX replies — evaluating initial MDX state in an ephemeral QuickJS sandbox instance (`leaks=0`) so forward-referenced `{expr}` figures and pure-JSX `<Card>`/`<Metric>` replies render real computed values in Projects and Herdr Alert HUDs (with clean synchronous `…` fallback on timeout/error while keeping `Array<T>`, `GET /users/{id}`, and fenced ```` ```vela-ui ```` previews intact); added a pre-signal streaming MDX mask in `ReplyText` (`maskStreamingPreMdxText`) that holds back incomplete `<vela-js` / `<Stack` opening tag prefixes and unclosed `{...` tails and renders pre-`<vela-js>` `{expr}` forward references as `…` before `hasVelaMdxSignal` activates; and updated `examples/skills/intelligent-ui/SKILL.md`, `VELA_DESKTOP_HOST_CONTEXT`, and the `/ui` per-turn contract to emit the initial `<vela-js>` block before `{expr}` prose. [#1202](https://github.com/glows777/Vela/issues/1202)
- Fixed live streaming Markdown replies (`ReplyText`) flashing raw backticks, tildes, and partial fence headers (` ```vela-ui `, ` ```html `, ` ```jsx `, ` ```ts `) before code, Artifact, and Intelligent UI blocks mount by holding back incomplete opening and closing fence delimiter tails while `live === true`, and clamping `paintedLen` across 1–3 space indented fence and pre-MDX holdback contractions so settled prose ink slices never replay. [#1188](https://github.com/glows777/Vela/issues/1188)
- Fixed `/ui <request>` leaking its hidden per-turn Intelligent UI contract (`[For this turn only: ...]`) into Desktop user message bubbles, project/standalone/Herdr session titles, optimistic sends, and search previews while still sending the full per-turn contract to the model and keeping bare `/ui` inline hints unchanged. [#1206](https://github.com/glows777/Vela/issues/1206)
- Fixed `Ctrl+K` (`⌘K`) Command Palette and `HerdrFinishedBar` failing to resume or show **Resume session** for a normally exited `codex` terminal without a `vela.session` label: `codexAdapter.resolveBinding` now reads the finished terminal's visible screen via `TranscriptIO.readScreen` (`terminal.read` `lines: 0`), extracts the final `To continue this session, run:` / `To reconnect, run:` `codex resume <uuid>` exit banner (including narrow-pane wrapped UUIDs while ignoring `--all`, inline prose, and nonexistent rollouts), and verifies the rollout under `$HOME/.codex/sessions/`, while `resolveBindingForLoad` and `resolveActiveTerminalBinding` retain a previously bound live transcript across `live → finished` transitions when exit left no new runtime proof. [#1186](https://github.com/glows777/Vela/issues/1186)
- Fixed Linux and multi-terminal Codex Herdr transcript binding when running `codex` with its shared `app-server --managed-daemon` (including across `/new` and `/resume`): scans direct child PIDs across all `/proc/<pid>/task/*/children` threads (up to `256` tasks) locally and remotely, discovers the shared daemon via canonical `$HOME/.codex/app-server-daemon/{app-server.pid,daemon.pid}` when a second terminal holds no private locks or children (skipping shared-daemon fallback for explicit `--no-daemon` launches), separates private wrapper children from the shared daemon PID, and disambiguates active writer locks per terminal by thread title (supporting `codex` 48-grapheme `...` truncated window titles, `[ ! ] Action Required |` approval prefixes, and user-authored leading bullet characters, parsing typed `codex:id:<uuid>` `vela.session` labels for `cwd`/session tie-breaks, and failing closed for untitled git-subdirectory terminals, unreadable/recycled PIDs, or incomplete/busy SQLite lock-only siblings). [#1178](https://github.com/glows777/Vela/issues/1178)
- Fixed opening Herdr transcripts larger than `herdr-core`'s 64 MiB whole-file `file.read` limit failing with `is over 64 MB`: local files over 64 MiB now bypass `file.read` via bounded `O_NOFOLLOW` (`nlink === 1`) backward/forward byte-window paging (2 MiB soft budget, guaranteed >= 1 line per step, monotonic byte-offset keys, EOF fingerprint truncation detection, and 1-page prefetch), remote files hitting `is over 64 MB` transparently fall back to argv-only bounded `io.exec` byte-window reads (`python3` with POSIX `sh` + `base64` fallback), oversized single lines (2–8 MiB compacted, > 8 MiB head/tail salvaged) preserve role/branch links/tool call pairing with `[Large tool output omitted — view full output in Terminal]` instead of dropping turns or stalling, and raw `is over 64 MB` / reader errors are masked behind a concise user-facing fallback. [#1179](https://github.com/glows777/Vela/issues/1179)
- Fixed Desktop Artifacts **Tablet (`768 px`)** and **Mobile (`390 px`)** viewport presets shrinking below `768 px` / `Fill` in the default unexpanded drawer: framed HTML and JSX/TSX previews now lay out at exact `768 px` and `390 px` CSS widths and proportionally fit-scale to narrow panels via `ResizeObserver` without reloading the iframe, while open **Comment** notes refresh picked element bounds across iframe height/scale changes and preserve typed drafts across drawer resize and **Expand drawer**. [#1171](https://github.com/glows777/Vela/issues/1171)

## [0.14.25] - 2026-12-24

### Fixed

- Fixed Codex and Antigravity (`agy`) in-TUI `/resume` binding failures verified against live `codex-cli 0.180.0` and `agy 1.6.1` binaries: `selectUniqueCodexSession` now handles multiple open `thread-writer-locks/*.lock` FDs retained by Codex across `/resume` switches (picking the strictly most recently touched writer lock or unique rollout-backed lock, and failing closed on partial mtime data) and matches forked rollout filenames (`rollout-...-<threadId>_<forkId>.jsonl`); `findAgyPresenceLock` now falls back to a single unique open `conversations/<uuid>.db` (`.db-wal`/`.db-shm`) strictly under the allowed Antigravity data directory when a live `agy` process holds zero exclusive `presence/<uuid>.lock` files (such as resuming a conversation already open in another CLI instance) and fails closed if multiple conversation DBs remain open; and `agy` now exposes `/resume` (`opensTerminal: true`) in built-in slash commands. [#1176](https://github.com/glows777/Vela/issues/1176)

## [0.14.24] - 2026-12-23

### Fixed

- Fixed Herdr GUI showing an empty or stale transcript after running `/resume` inside a live agent TUI (`codex`, `agy`, `claude`, `pi`, and `vela`): live `codex` and `agy` sessions now prioritize authoritative runtime proofs (OSC 7577 / FD + lock / presence lock) ahead of previously persisted `vela.session` labels and keep `vela.session` synced when the active session changes; `terminalBindingSignature` tracks spinner-normalized terminal and status titles while returning from `Terminal` to `Chat` re-verifies the live binding in the background without flicker; `isStaleUncorroboratedCodexLaunch` allows in-TUI `/resume` historical rollouts corroborated by a thread-specific terminal title while still rejecting cold-launch background scans; and Claude `resolveById` verifies file existence with cross-project lookup and live PID fallback when resuming across directories. [#1174](https://github.com/glows777/Vela/issues/1174)

## [0.14.23] - 2026-12-23

### Added

- Added a shared interactive **`<PanZoomCanvas />`** (25%–800% trackpad pinch and `⌘`/`Ctrl`+wheel cursor-anchored zoom, drag-to-pan, double-click `Fit ↔ 100%`, keyboard `+`/`-`/`0`/`1`, theme-aware checkerboard toggle, and translucent bottom-right HUD pill) with **Copy PNG / Copy image** and native **Save SVG / Save PNG / Save as…** across Mermaid diagrams, SVG and Image artifacts in `ArtifactsPanel` and `FilesPanel`, and the chat Image Lightbox, plus an inline Mermaid toolbar (`Diagram | Code | Copy | Expand | Open`) with Shiki Mermaid highlighting, full-viewport pan-zoom lightbox, and isolated Mermaid pop-out windows. [#1165](https://github.com/glows777/Vela/issues/1165)
- Enhanced Desktop **Artifacts** across `ArtifactsPanel` and `FilesPanel`: added universal **`Save as…`** in the `⋯` overflow menu for HTML, JSX/TSX, Markdown, Mermaid, SVG, Image, and PDF artifacts (with in-place `✓ Saved` micro-feedback); introduced a shared **`MarkdownArtifactStage`** with a collapsible Paper & Ink **`Outline`** table of contents (`h1`–`h4` with active scroll tracking and smooth jump when `>= 2` headings exist), text-selection floating **`Comment`** pills into anchored warm-paper notes with heading context, and zero-script sanitized Markdown pop-out windows preserving inline Mermaid SVGs; added an HTML/JSX responsive viewport switcher (**Fill 100%** / **Tablet 768px** / **Mobile 390px**) that preserves live iframe state and adjusts anchored comment offsets; and enabled hardened zero-preload pop-out windows for loopback Open Artifacts embeds and read-only SEP-1865 MCP App snapshots. [#1166](https://github.com/glows777/Vela/issues/1166)

### Changed

- Polished the Vela Desktop language menu, motion pacing (`0.7×`), Paper-Cut scenic backdrop, and sidebar footer `Appearance` popover: switched `LanguageReel` to an absolute fixed-width curtain-reveal layout (`540ms` `cubic-bezier(0.32, 0.72, 0, 1)` morph, `310ms` sliding highlight, fixed anchor slot, static crisp option labels with zero squishing or ellipsis jumping), delayed the 3D `LanguageGlobe` meridian spin by `220ms` (`2070ms` rotation) so the globe fades into view before spinning, slowed `<TurningText>` to graceful `0.7×` pacing (`655ms` in / `340ms` out, `24ms` / `17ms` stagger, `560ms` width morph) while scoping it strictly to short 1–3 word labels (removing it from long Settings descriptions and right-aligned composite popover summaries), upgraded `<ScenicBackdrop>` to commit-only 6-layer **Art Style A · Paper-Cut Woodblock** artwork (`zh-Hans` Jiangnan water town and `en` Manhattan golden dusk, lower `74%` breathing band, `885ms` layer rise, `3.7–4.0s` sampan/cab cross, `2400ms` hold, `480ms` soft fade-out) behind a light calibrated WCAG AA scrim (suppressed in High Contrast mode), streamlined `ThemePopover` by removing the 5 theme preset swatches (presets stay in **Settings → General → Appearance**) in favor of a clean airy scenic stage, and cleaned up **Settings → General → Language** (`expandDirection="up"`, no form-row backdrop). [#1167](https://github.com/glows777/Vela/issues/1167)

## [0.14.22] - 2026-12-22

### Added

- Completed full **English (`en`)** and **Simplified Chinese (`zh-Hans`)** localization across Vela Desktop (`System` / `English` / `简体中文`): localized all Electron main-process native surfaces (application menu, tray menu, context menus, dialogs, HUD, and OS notifications) and every renderer domain (common chrome, navigation, Chat, Herdr, Inspector, Artifacts, Intelligent UI, Projects, Memory, Routines, first-run Setup, and all nine Settings panes), with zero-restart live hot-switching, native `Intl.*` formatting, and bilingual `⌘K` command-palette search. [#1146](https://github.com/glows777/Vela/issues/1146)
- Upgraded Vela Desktop language switching with a dual-entry morphing **`LanguageReel`** picker (in both the sidebar footer `Appearance` popover and **Settings → General → Language**), a mathematical 3D-projected meridian SVG **`LanguageGlobe`**, staggered per-character **`<TurningText>`** locale transitions across `LanguageReel`, `ThemePopover`, Sidebar navigation, `HeaderBar`, `Settings` tabs, and `Settings → General` headings, and a 2-second multi-layer colorful animated **`<ScenicBackdrop>`** (`zh-Hans` Jiangnan water town and `en` Manhattan golden dusk) behind a WCAG-legible theme scrim with full keyboard navigation, `useOverlayLayer` Escape stacking, and `prefers-reduced-motion` support. [#1162](https://github.com/glows777/Vela/issues/1162)

### Fixed

- Fixed bare `:lang(zh)` and `:lang(ja)` CSS rules in `base.css` breaking `font-family` inheritance on all descendants whenever Desktop i18n sets `<html lang="zh-Hans">` (or `lang="ja"`), which had forced `@xterm/xterm` terminal rows/spans and syntax-highlighted `font-mono` code token `<span>`s into proportional sans-serif with uneven character spacing: scoped both selectors strictly to `:root:lang(zh), [lang|="zh" i]` and `:root:lang(ja), [lang|="ja" i]`. [#1159](https://github.com/glows777/Vela/issues/1159)
- Fixed Desktop Terminal mode still triggering `SIGWINCH` full-transcript scroll bursts on main-screen TUIs (`agy`) when entering via `⌘J`, terminal sub-tabs, or clicking/typing inside a differently sized PTY (e.g. `188×51` from `Herdr.app` or `120×40`): `TerminalPane` now decouples keyboard focus from explicit pane-size ownership, attaching interactively with `cols: 0, rows: 0, resumed: true` so focusing and typing emit `0` `RESIZE` while keeping remote grids scrollable with cursor/active-content scroll tracking (keeping Row 1 visible on fresh/cleared shells and top-cursor TUIs while bottom-pinning full-height TUIs), keeping the top-right `Fit width` pill available while focused whenever the remote grid overflows horizontally or vertically, emitting `RESIZE` only when clicking `Fit width`, and cleanly yielding back with `RESIZE(0, 0)` whenever another viewer changes PTY size (including via flush-ordered `events.subscribe` `size` updates on interactive streams where `herdr-core` reports `resize_notifications: false`). [#1152](https://github.com/glows777/Vela/issues/1152)

## [0.14.21] - 2026-12-22

### Fixed
- Polished **Vela Intelligent UI** live streaming across native Vela sessions and external CLI Herdr panes: rewrote the `intelligent-ui` skill Rule 5 and Capacity Estimator example to use compact streaming-first top-down derived state (eliminating forward-reference `ReferenceError` freezes on bottom-hoisted helpers until EOF), upgraded `autoCloseStreamingJsx` to synthetically close direct template/string literals inside JSX expressions (and cleanly truncate unclosed `${...}` interpolations, dangling backslashes, and incomplete escapes) so `<Markdown>` prose streams incrementally instead of staying blank until `}` arrives, and added a fail-closed Layer 1 PTY preview mask (`maskScrapedIntelligentUiPreview` applied pre-pacer in `HerdrStreamingRevealState` and rendered via `HerdrLivePreviewTurn`) that keeps leading prose visible and shows the calm `Composing interactive view…` placeholder when `agy`/`claude`/`codex`/`pi` TUIs strip ```` ```vela-ui ```` fences before `transcript.jsonl` commits. [#1109](https://github.com/glows777/Vela/issues/1109)
- Fixed classic 15px opaque boxed Chromium scrollbars appearing on macOS when an external mouse or `Show scroll bars: Always` is active: applied standard `scrollbar-width: thin` with transparent tracks and hover/active-reveal translucent thumbs under `:root[data-platform="mac"]` (keeping native `0px` overlay scrollbars intact on trackpads, preserving always-visible thumbs in High Contrast mode, and leaving `.vela-terminal-scroll` and `[scrollbar-width:none]` overrides untouched). [#1141](https://github.com/glows777/Vela/issues/1141)

## [0.14.20] - 2026-12-22

### Added

- Added an opt-in **Host context (optional)** section in **Settings → Herdr** (default off) across all five Herdr engines: toggling **Inject Vela Desktop host context** passes a compact, prompt-cache-stable startup note to newly launched Claude Code (`--append-system-prompt`), `pi` (`--append-system-prompt`), Vela CLI (`--append-system-prompt`), and Codex (`-c developer_instructions="..."`) sessions without modifying global agent config files; and an explicit one-click **Antigravity (`agy`) SessionStart hook** installer manages `~/.gemini/config/plugins/vela-desktop-host` (`Install` / `Update` / `Remove`, protecting unmanaged directories and symlinks) to inject the same context once at `SessionStart` strictly inside Vela/Herdr sessions while remaining a no-op (`{}`) in standalone terminals. [#1135](https://github.com/glows777/Vela/issues/1135)
- Added the `<Markdown>` reactive prose primitive to Vela Intelligent UI (19th native primitive): `vela-ui` views can now interleave live Markdown paragraphs (bold, italic, inline code, lists, quotes, tables, safe `http(s)` links) driven by the same `useState` as their controls, rendered with chat `.vela-prose` typography, semantic `tone`, and `size="sm|md"` under a strict read-only sandbox (no raw HTML, alt text instead of images, nested `vela-ui`/Mermaid fences shown as inert code, non-`http(s)` links rendered as plain text) and an 8 KiB UTF-8 per-node budget enforced by the host validator. The `intelligent-ui` skill and `/ui` fallback contract now document `<Markdown>`, hoisting helpers below `return (...)` for a faster first streaming frame, and compact micro-interactions. [#1109](https://github.com/glows777/Vela/issues/1109)

### Fixed

- Fixed mid-sentence local/file assistant Markdown image links and embedded images tearing paragraph prose lines (`inline-flex`/`inline-grid align-top` pinning text to the top edges of tall thumbnails): mixed-prose image links inside paragraphs, tight list items, headings, and table cells now remain unbroken inline lightbox triggers styled like prose links with a deduplicated horizontal thumbnail strip directly below the block (before nested sub-lists, collapsing cleanly to plain text with zero phantom strips when unavailable), while standalone image links stay direct thumbnail cards and mid-sentence `![alt]` images break onto their own block row. [#1136](https://github.com/glows777/Vela/issues/1136)

## [0.14.19] - 2026-12-21

### Added

- Added Desktop-managed per-terminal follow-up **Queue Dock** and native mid-turn **Steer** across all five Herdr engines (`agy`, `claude`, `codex`, `pi`, and `vela`): pressing `Enter` while an agent is working queues follow-up messages (text + validated attachments up to 8 MiB, keeping Open Artifacts context separate from clean display/edit text) in Electron main (`HerdrQueueService`) without writing to the PTY or adding phantom chat bubbles, auto-draining safely when the turn finishes; clicking **Stop** (`interrupt`) or hitting `blocked`/`error` pauses queued items (`Paused after stop`) instead of stranding TUI drafts, with per-item **Steer** / **Send now**, **Edit** (restoring text and attachments to the Composer draft), **Remove**, and **Clear**; and `⌘↩` / `⌥↩` (`Ctrl+Enter` / `Alt+Enter`) or the compact **Steer** button dispatches immediately via each engine's native mid-turn steer (`agy`: `alt+m`, `claude`: Kitty `ctrl+enter` CSI over a brief resumed attach (`observe: false, resumed: true`), `codex`/`pi`/`vela`: direct `send`) with live working-state guards, while `/btw`, `/side`, and TUI slash commands continue bypassing the queue. [#1127](https://github.com/glows777/Vela/issues/1127)
- Rendered local and remote assistant Markdown images and raster image file links (`file://`, `/abs`, and `~/...` targets) inline as bounded 480px thumbnails with click-to-lightbox across Herdr (local and remote SSH hosts, including workspace `cwd`, active Antigravity `brain/<sessionId>` / session artifact roots, `herdr-core` upload files, and temp directories) and local Vela Projects sessions via hardened non-symlink main-process containment readers (`readAssistantImage` / `readWorkspaceImage`) with magic-byte raster validation and graceful plain-text fallback. [#1128](https://github.com/glows777/Vela/issues/1128)

## [0.14.18] - 2026-12-21

### Added

- Added **Vela Intelligent UI** inline interactive `vela-ui` JSX views across Vela Projects, all five Herdr engines (`claude`, `codex`, `pi`, `agy`, and `vela`), and Vela for iPhone (Mobile Bridge `ui.compile` with 256-entry SHA-256 LRU cache + iOS 26 native `JavaScriptCore` / SwiftUI rendering): compiles streaming JSX/TS offline in the host process (`sucrase` with auto-closing tags and Last-Known-Good latching), evaluates in a dedicated Desktop `QuickJS-NG` WASM worker (`16 MiB` memory / `30 ms` CPU caps, zero `index.html` CSP changes, preserving dirty `useState` edits across streaming updates), and renders 18 native Vela primitives plus controlled `<Svg>` conceptual diagrams in a frameless Style A inline slot with `0fr → 1fr` streaming reveal (`0ms` on history/switch/reduced-motion), `UI | Code` switcher, and user-gesture-gated `sendToAgent` follow-up actions. [#1109](https://github.com/glows777/Vela/issues/1109)
- Added the canonical cross-engine `intelligent-ui` skill (`examples/skills/intelligent-ui/SKILL.md`, <= 150 lines) and the Desktop Composer `/ui` slash command across Vela Projects, Home, and all five Herdr engines (`claude`, `codex`, `pi`, `agy`, and `vela`), expanding `/ui <request>` strictly on the outgoing user turn (zero Prompt Cache impact, inline hint on bare `/ui`, original `/ui` draft restored on failed send); also added one-time QuickJS-NG WASM worker warmup (`warmQuickJsModule`) eliminating cold-start false 30 ms timeouts on first render while preserving loop interrupts, and preserved line breaks (`whitespace-pre-wrap`) in multi-line word-granularity `Diff` views. [#1109](https://github.com/glows777/Vela/issues/1109)
- Loaded app-bundled terminal fonts (such as `Kaku.app`'s bundled `JetBrains Mono` Regular/Medium/SemiBold and `Symbols Nerd Font Mono`) into the embedded `@xterm/xterm` renderer via a `realpath`-confined main-process IPC (`getTerminalBundledFonts`) and in-memory `FontFace` registration (keeping `font-src 'self'` CSP intact with zero violations), wired adaptive Light (`500`/`600`) and Dark (`400`/`500`) font weights plus `harfbuzz_features` ligature parity live across theme switches without dropping PTY streams, and invalidated xterm `CharSizeService` measurements after async font loads while preserving cold-mount `resizeCount <= 1`. [#1122](https://github.com/glows777/Vela/issues/1122)
- Added an optional **Agent integrations (optional)** panel in **Settings → Artifacts** allowing users to explicitly inspect, **Install**, **Update** / **Repair**, or **Remove** shared artifact integrations for **Vela** (managed skill scoped strictly to `~/.vela/skills/open-artifacts`, preserving manual installs), **Claude Code**, **Codex**, **Antigravity**, and **Pi** using Vela Desktop's bundled runtime — with zero automatic installation on startup or service start. [#1112](https://github.com/glows777/Vela/issues/1112)

### Changed

- Polished Vela Desktop across all five Apple HIG visual and interaction craft principles: restored the three-step **Mono Light** surface ladder (`#f7f7f8` canvas, `#ffffff` elevated paper, `#f0f0f2` sidebar, `#e5e5ea` nav selection, `#f1f1f4` grouped/subtle wells, `#ededf0` bubbles) while preserving WCAG AA contrast and dark/high-contrast modes; separated clickable controls from static metadata across `SessionCard` (calm live dot instead of solid inverse pill), `HerdrTopbar` / `HeaderBar` (harmonized `15px` semibold titles, `8px` active `nav-selected` toggles, quiet inline machine/finished metadata, and subtle-fill `bg tasks` popover trigger with chevron), `HerdrApprovalCard` (`1.5px` full accent border without left stripe, plain inline engine label, secondary capsule `Refresh`), `HerdrContextRing` (no hover highlight), `HerdrEmptyStageHero` (quiet mono context line without pill chrome or redundant Enter hint), `TodoCard` (live-green active indicator and vertical step connector rail), and unified capsule/circle action buttons (`HerdrSideChat` circular follow-up submit, `HerdrBindBanner`, `CommitPanel` `Copy SHA`, `NewProjectDialog` `Cancel`, appearance `Reset`, and terminal `Reconnect`); aligned all **Settings → General** right-hand selectors to `204px` and tightened Q→A (`10px`) vs turn-to-turn (`26px`) transcript proximity; added vertical Git timeline rails with local vs synced nodes in `CommitPanel`, L/T tree connector guides in `BranchTree`, and a unified 3-step connected vertical stepper with theme-neutral `#141416` QR code in **Settings → Mobile**; and simplified the footer `Appearance` popover (Mode, 5 Presets, Text size, and `Custom color in Settings →`), silenced healthy `Connected` badges in terminal tabs, trimmed redundant finished-bar copy, and folded static **Settings → Artifacts** preview info into header copy. [#1106](https://github.com/glows777/Vela/issues/1106)

### Fixed

- Fixed Desktop Terminal mode switching, cold-mount resizing, and unfocused viewport clipping: kept the active `HerdrTerminalStage` / `TerminalPane` mounted (hidden and `inert`, without `display: none`) across `Chat ↔ Terminal` toggles within the same live session so switching back preserves the PTY attach stream and scrollback position without leaking Chat keystrokes or hogging size leadership (and detaches immediately on agent switch or exit); pre-warmed `ensureTerminalProfile()` on startup, bounded-waited for terminal profile + `document.fonts.ready` before initial fit/attach, and floated the `Connecting…` status bar so cold mounts emit at most one `RESIZE` with zero `13px → 16px` churn; and switched unfocused `TerminalPane` scroll containers to `overflow-auto` with bottom-pinned auto-scroll and vertical/horizontal scrollbar click guards so tall remote terminals (e.g. `188×51`) immediately show their bottom prompt with zero `RESIZE`. [#1116](https://github.com/glows777/Vela/issues/1116)
- Fixed packaged `vela daemon` (`apps/desktop/src/main/daemon.ts`) retaining a bare macOS/Linux GUI `PATH` when launched by an older updater process or LaunchAgent: `daemon.ts` now calls `await hydrateDesktopProcessPath()` before snapshotting `hostEnv` for `startDaemonServer()`, while preserving the `0ms` no-op fast path for already-hydrated terminal/test `PATH`s. [#1090](https://github.com/glows777/Vela/issues/1090)
- Fixed missing context usage ring (`HerdrContextRing`) on real Antigravity CLI (`agy`) sessions by reading top-level `input_tokens`, `cache_read_tokens`, and `cache_creation_tokens` on `PLANNER_RESPONSE` rows when nested `usage` objects are absent, ignored trailing `<synthetic>` assistant rows in Claude transcripts so real model badges and `1M` inference are preserved, and switched Codex's missing-window fallback from hardcoded `200_000` to `inferKnownContextWindow(model)`. [#1070](https://github.com/glows777/Vela/issues/1070)
- Fixed Open Artifacts cross-session card leakage and live **Comment → Send to agent** wake delivery across all five local Herdr engines (`claude`, `codex`, `agy`, `pi`, `vela`) and Vela Projects: replaced ancestor-directory workspace matching with strict native `(ownerHarness, session)` isolation (showing unowned artifacts only when the session's own messages or tool calls reference them), added a lazy per-engine native Session Broker (`caps.wake.resume: false`, omitting `hello.profile` so standalone external agent profiles on disk are never overwritten and standalone terminals outside Vela are never hijacked) with Ask-pane `comment_summon` deduplication, and injected `OPEN_ARTIFACTS_HARNESS=vela` / `OPEN_ARTIFACTS_SESSION=vela:<sessionId>` into local Vela Project shell execution without modifying public APIs or Prompt Cache prefixes. [#1112](https://github.com/glows777/Vela/issues/1112)

## [0.14.17] - 2026-12-21

### Added

- Added system default terminal detection, read-only configuration inheritance, and native terminal UX in Vela Desktop: **Settings → General → Terminal** detects installed terminals (Kaku, Ghostty, iTerm2, WezTerm, Warp, Kitty, Alacritty, Terminal.app, and Linux allowlisted terminals), launches your chosen terminal for **Open folder in \<Terminal\>** in Project cards/settings, Herdr topbar `⋯`, and local Space menus, and lets the embedded `@xterm/xterm` surface inherit Light/Dark palettes, font stack (with `Symbols Nerd Font Mono` fallback), font size, line height, cursor style/blink, bounded scrollback (`1,000–50,000`), and granular macOS Left/Right Option-as-Meta (or switch live to curated 16-color Vela Paper & Ink palettes without dropping active PTY streams). Also added focused macOS terminal shortcuts (`⌘K` screen/scrollback clear without stealing global Command Palette outside the terminal, `⌘←`/`⌘→`/`⌘⌫`, `⌥←`/`⌥→`/`⌥⌫`), an embedded `⌘F` / `Ctrl+Shift+F` terminal find bar (`@xterm/addon-search`), strict `⌘+Click` / `Ctrl+Click` `http:`/`https:` WebLinks (`@xterm/addon-web-links`), and default login-shell fallback for bare shell launches in `herdr-core`. [#1099](https://github.com/glows777/Vela/issues/1099)

### Changed

- Made **Mono** (Black & white) the default out-of-the-box Desktop theme preset (ordered first ahead of **Vela**, **Linen**, **Pacific**, and **Dusk**), applying `mono` tokens synchronously before first paint and across OS light/dark/high-contrast changes while preserving explicit **Vela** (native zero-override Paper & ink), custom OKLCH accents, and **High contrast** (`>= 7:1`). [#1098](https://github.com/glows777/Vela/issues/1098)

### Fixed

- Fixed Open Artifacts end-to-end embedding and live session discovery in Desktop: allowed nested Open Artifacts type/frame sandbox iframes (`*.type.localhost:<daemonPort>`, `*.frame.localhost:<daemonPort>`, and live `embedOrigins()`) inside authorized Open Artifacts Shell frames while keeping `vela-artifact://` strictly confined; enriched live `artifacts/changed` reports with daemon `workspace` and `root` so external CLI engines (`claude`, `codex`, `agy`, `cli`) appear live in matching local sessions and route workspace-fallback wakes cleanly (while keeping remote Herdr sessions isolated from the local daemon); and suppressed Open Artifacts internal sub-files (such as `project/slides/*.html` fragments) from being duplicated as raw workspace HTML cards. [#1103](https://github.com/glows777/Vela/issues/1103)

## [0.14.16] - 2026-12-21

### Added

- Bundled the self-contained Apache-2.0 `@openartifactsai/cli` (`0.32.1`) Open Artifacts runtime into Vela Desktop (`Resources/open-artifacts` in packaged macOS/Linux builds, `update: 'bundled'`, zero manual installation required) so clicking **Start service** in **Settings → Artifacts** starts and connects to the shared local daemon on demand without blocking cold startup (`autoStart: false`). [#1094](https://github.com/glows777/Vela/issues/1094)

### Fixed

- Fixed Herdr transcript parsers retaining abandoned turns after TUI rewind: `agy` now truncates all retained steps at or after a reused `step_index` (including cross-page rewinds past `firstLine`, eliminating stale assistant steps and orphaned `Tool output` cards), `codex` handles `event_msg: thread_rolled_back` (`num_turns`) with accurate per-turn `contextUsage` restoration and paired image-only turn boundaries, and `claude` drops abandoned Turn-1 prompts when rewinding before the first assistant reply. [#1096](https://github.com/glows777/Vela/issues/1096)
- Fixed **Settings → Artifacts** **Start service** silently reverting to `Not running` when daemon startup failed (`no_daemon` / start errors): explicit `reconnect({ start: true })` failures now transition status to `error` with an actionable message, and `OpenArtifactsStatus.canStart` hides **Start service** and shows `Not installed` whenever no runnable runtime is present. [#1094](https://github.com/glows777/Vela/issues/1094)

## [0.14.15] - 2026-12-21

### Added

- Embedded the Mobile Host Bridge directly into the Electron main process (ported from `Bun.serve` to shared Node `node:http` + `ws` while preserving 100% of the standalone `bridge` / `bridge:pair` / `bridge:launchd` CLI and wire protocol) with a new **Settings › Mobile** screen: opt-in bridge toggle (`mobileBridgeEnabled`, off by default) sharing Desktop's live `HerdrRuntime` (isolated negative mobile client IDs and menu-bar pause guard) and Workspace Inspector, clean `EADDRINUSE` conflict reporting & refresh recovery, one-click private Tailscale Serve HTTPS (`:8443`, never Funnel, never touching `:443`) with truth verification, native SVG QR pairing + manual URL/token disclosure + two-step token rotation (`4001` disconnect), and optional Bark / Lark push webhooks with HMAC-SHA256 secret signing (`hasSecret` / explicit clear). [#1087](https://github.com/glows777/Vela/issues/1087)
- Completed end-to-end Desktop Artifacts integration across all five slices: routed inline `jsx` / `tsx` artifacts directly into live offline React 19 preview inside `<ArtifactsPanel />` (with live theme sync, element-picking comments, and runtime/compile error **Fix in chat**), wired `window.vela.openArtifacts` session attach/detach, full-bleed ticketed embeds, shell theme/comment/open sync, turn-time user-message selection context injection, and a calm **Settings → Artifacts** section, propagated validated SEP-1865 `_meta.ui` MCP App tool results from Vela Core into standalone chat cards and full-bleed `<McpAppFrame />` stages (with fail-closed approval prompts and minimal overflow controls), and extended pop-out window IPC rejection to `open-artifacts` and `mcp-apps` handlers. [#1075](https://github.com/glows777/Vela/issues/1075)

## [0.14.14] - 2026-12-20

### Added

- Added SEP-1865 MCP Apps support across Vela Core (`packages/vela/src/mcp/`) and Desktop (`window.vela.mcpApps`, `<McpAppFrame />`): preserves validated `_meta.ui` metadata on native MCP results without altering model-facing text or Prompt Cache prefixes (hiding `visibility: ["app"]` tools from the model), reads `ui://` HTML resources (`<= 4 MiB`, strict HTML/MCP-App MIME allowlist) via lazy trust-checked `McpPool` connections, serves them in isolated `vela-artifact://<token>/index.html` origins with server-authoritative `https:`-only per-token CSP (`script-src` never weakened, `setNetwork` and pop-out cloning refused), and bridges `ext-apps` `AppBridge` + `PostMessageTransport` (strict `eventSource`, live theme sync, `ui/message` forwarding, and fail-closed `tools/call` gating that auto-allows only `readOnlyHint: true` and requires explicit user confirmation otherwise). [#1075](https://github.com/glows777/Vela/issues/1075)
- Added the unified Paper & Ink Message Action Bar, frosted viewport-clamped `⋯` overflow menu (with full timestamp header, **Copy as Markdown**, **Copy as Plain Text**, **Reply**, **Retry**, **Edit & resend**, **Fork from here**, and **Rewind**), and dismissible Composer Reply Quote Chip (serializing to a bounded Markdown blockquote prefix on send and restoring cleanly on failure) across both Vela Projects (non-destructive native branch Retry preserving original images, Rewind to here with inline composer-dock Undo strip, branch Edit, and Fork) and Herdr Chat across all five engines (`claude` `/rewind`, `codex` `Esc Esc`, `pi` & `vela` `/tree`, and honest omission on `agy`). [#1080](https://github.com/glows777/Vela/issues/1080)
- Added the optional local `open-artifacts` shared daemon bridge (`@openartifactsai/harness-kit`) in Desktop main/preload/shared (`window.vela.openArtifacts`) with non-blocking `autoStart: false` detection, `VELA_OPEN_ARTIFACTS=off` isolation, `file://`-compatible ticketed `embedUrl` views validated against `embedOrigins()` with fail-closed `allowRemote`, WebSocket `shell.event`/`shell.command` relay, turn-time `getContext` retrieval, and bidirectional `wake` routing to Vela Project sessions and live Herdr terminals. [#1075](https://github.com/glows777/Vela/issues/1075)
- Added native Desktop Artifacts rendering across all five Herdr engines (`claude`, `codex`, `pi`, `agy`, `vela`) and Vela Projects: lazy-loaded `mermaid` 13.0.0 inline diagrams with live Light/Dark Paper & Ink theming and strict SVG URI/SMIL sanitization, standalone in-chat Artifact cards with automatic cross-turn versioning, a unified single-header **Artifacts** stage (`HerdrTopbar` **Artifacts N** when non-empty + Projects **Inspector → Artifacts**) with artifact switcher, `[Preview | Code]`, live iframe theme sync, anchored warm-paper **Comment** feedback notes, runtime error **Fix in chat**, per-artifact **External network** toggle, hardened secondary **Pop-out** `BrowserWindow` instances (cloned owned tokens, zero preload, excluded from `filterMainWindows`), and **`[Preview | Code]`** rich file previews in **Files** for Markdown (with inline Mermaid), `.mmd`, HTML, SVG, raster images, and PDFs across local and remote workspaces. [#1075](https://github.com/glows777/Vela/issues/1075)
- Added an offline React 19 / JSX / TSX artifact runtime powered by main-process `sucrase` transpilation (zero `unsafe-eval`, WASM, or external CDN) and a fixed pre-bundled browser ESM vendor runtime (`react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`, `lucide-react` served under `vela-artifact://<token>/_vendor/*.js`), supporting default, named, `React.memo`, `React.forwardRef`, and `React.lazy` component exports, workspace-confined `.tsx`/`.jsx`/`.ts` relative imports, and compile/render error bridge reporting. [#1075](https://github.com/glows777/Vela/issues/1075)

### Fixed

- Preserved previously loaded earlier pages across live `vela-rpc` transcript refreshes (merging fresh tails onto the cached prefix unless history resets or diverges, reconciling concurrent in-flight `loadEarlier` fetches against the latest same-binding cache entry, and disabling redundant 1.2s working polls on push-driven local `vela-rpc` sessions). [#1079](https://github.com/glows777/Vela/issues/1079)
- Prevented completed Herdr assistant replies from being swallowed into collapsed `<ActivityStepBlock>` rollups when a subsequent assistant wakeup turn starts without an intervening `user` or `system` message across Antigravity (`agy`), Claude Code, Codex, `pi`, and Vela chats by sealing `mergeHerdrAssistantTurns` after non-commentary final answers (while preserving trailing image and duplicate-tool receipts) and resetting `currentAssistant` on Codex `task_complete` / `task_started` events. [#1073](https://github.com/glows777/Vela/issues/1073)
- Hydrated `PATH` on macOS and Linux GUI launches (when Desktop inherits only bare OS system directories such as `/usr/bin:/bin:/usr/sbin:/sbin`) via a bounded, cached non-interactive login-shell probe (`$SHELL -lc`, `stdin`/`stderr` ignored, 2s timeout) and existing standard user install directories (`~/.local/bin`, `~/.bun/bin`, Homebrew, `~/.nvm`, etc.) ahead of bare system directories before spawning `vela daemon` and local Herdr side-chat processes, while leaving terminal/custom caller `PATH` untouched. [#1069](https://github.com/glows777/Vela/issues/1069)

## [0.14.13] - 2026-12-20

### Added

- Added the standalone headless Tailscale Host Bridge (`bun run --cwd apps/desktop bridge`, `bridge:pair`, and `bridge:launchd`) exposing the Electron-free Herdr runtime and Workspace Inspector over `/v1/health` and `/v1/ws` with 256-bit Bearer authentication (`~/.vela/mobile-bridge.json`, mode `0600`, live `--rotate` reload), strict loopback/Tailscale bind-host allowlisting, zero-Base64 binary PTY streaming with `CREDIT` flow control, QR pairing with Tailscale Serve detection, optional read-only `vela daemon` attachment, and optional Bark/Lark webhook notifications with `vela://terminal/<address>` deep links and active-client / `Herdr.app` deduplication. [#1051](https://github.com/glows777/Vela/issues/1051)
- Added a single pooled, non-activating Desktop **Floating card** alert HUD (`focusable: false`, `showInactive()`, always-on-top across workspaces and fullscreen, cursor-display top-right anchoring, theme-synced across all five presets and Light/Dark/High-Contrast) covering all five Herdr engines and Vela Projects (Local + Lark): extracts bounded real latest assistant reply / approval prompt previews (`500ms` timeout with clean fallbacks), renders full-color engine icons with semantic status pills, stacks up to 3 cards with hover-pausing countdown bars (`8s` finished / `15s` blocked or error) and click-to-raise session navigation, suppresses only actively viewed chats (including split-view Project + ThreadsDrawer panes), and adds a **Notification style** selector (**Floating card** / **System notification** / **Off**) in **Settings → General**. [#1039](https://github.com/glows777/Vela/issues/1039)

## [0.14.12] - 2026-12-20

### Added

- Polished the Desktop left sidebar hierarchy, alignment, icon calmness, and sorting: added tracked uppercase L1 dividers for **Projects** and **Agents**, unified collapsible tree groups across **By recent** (**Pinned**, **Today**, **Yesterday**, **Earlier** with compact relative timestamps and mode-isolated **Terminals**) and **By status**, replaced the floating sort text select with a flush-right icon popover trigger (`ArrowUpDown`) with short-label typeahead, muted unselected sidebar agent icons to crisp monochrome until selected across all five engines, and aligned Space `>_ N` terminal chips flush to the right rail with zero hover shift. [#1039](https://github.com/glows777/Vela/issues/1039)

### Fixed

- Rendered uploaded Herdr image attachments as inline thumbnails with click-to-lightbox preview across local and remote hosts (with allowlisted `herdr-core/.../files/` path checks, magic-byte raster validation, 480px LRU thumbnail caching, Frame-0 optimistic-to-committed warm handoff, and automatic copy-path pill fallback when files expire or are unavailable), and stripped raw `herdr-core/.../files/<tid>/<name>` attachment paths from extracted Herdr session titles across all five engines.
- Fixed Antigravity CLI (`agy`) multi-line and soft-wrapped user prompts (including 2-space-indented continuation lines, numbered lists, attachment paths, and trailing symbol lines) leaking as live streaming assistant prose in Herdr Layer 1 PTY preview by consuming full verified prompts fail-closed across direct-prompt and `Thought`/`Tool` anchors.
- Polished Herdr Vela CLI chat and terminal parity: aligned Vela `/` slash commands with real CLI/runtime commands (treating bare `/model` and `/thinking` as TUI pickers and skipping stuck optimistic user bubbles for inline non-prompt Vela commands), surfaced local and remote durable Vela `notify` events cleanly in Chat with multiline formatting, wired local and remote Vela context usage into `HerdrContextRing`, and added an unobtrusive `Fit width` pill on horizontally overflowing unfocused `TerminalPane` views. [#1038](https://github.com/glows777/Vela/issues/1038)

## [0.14.11] - 2026-12-19

### Added

- Redesigned the Desktop right sidebar across both Herdr agents (local and remote via `herdr-core`) and Vela Projects (`SessionInspector`, `⌘I`) with shared **Changes** (staged/unstaged diffs, per-file/bulk stage, unstage, confirm-discard, inline commit, and worktree Working/Branch scope), **Commits** (branch history, ahead/behind status, per-commit file diffs, copy SHA, and push), and **Files** (lazy tree, debounced search, `Dirty` filter, syntax-highlighted preview, `View diff` jump, and `@ Mention` composer insertion) panels that adapt automatically between stacked (`< 580px`) and left-right split (`≥ 580px` / maximized) layouts. [#1031](https://github.com/glows777/Vela/issues/1031)
- Promoted Herdr **Terminal** to a top-right `[ Chat | Terminal ]` segmented mode switch (`⌘J` / `Ctrl+J`) with Space Terminals sub-tabs (`Agent PTY | workspace shells | +`) on the main stage so the right sidebar stays open side by side in both modes, paired with direct topbar **Files**, **Changes** (with live dirty count), **Commits**, and `⋯` overflow controls. [#1031](https://github.com/glows777/Vela/issues/1031)

## [0.14.10] - 2026-12-19

### Fixed

- Fixed freshly launched Codex Herdr sessions (`New agent`) misbinding to historical rollout transcripts transiently opened read-only by Codex background scans (`memory_stage1`) by filtering open file descriptors to writable access modes across macOS `lsof -Ffan`, local Linux `/proc/<pid>/fdinfo`, and remote POSIX `sh` probes, giving `thread-writer-locks/<uuid>.lock` authoritative precedence over rollout descriptors, and guarding uncorroborated GUI launches against pre-launch rollout timestamps while preserving explicit resume and in-terminal `/resume`.

## [0.14.9] - 2026-12-19

### Added

- Closed six Herdr client capability gaps across remote host management, notifications, sidebar triage, search, navigation, and finished-session lifecycle:
  - Added full remote machine management in **Settings › Herdr** (`machine.add` via SSH target or `--via` command, `machine.rename`, `machine.rm`, live connection states, and shell-safe copyable `hc machine login` / `loginctl enable-linger` diagnostics) plus interactive login-shell `HERDR_SOCKET` discovery fallback.
  - Added turn-completion desktop notifications (`working → done/idle`, enabled by default and toggleable in **Settings › Herdr**) alongside per-agent and per-space notification mutes synced between the **Agents** sidebar menus and **Settings › Herdr**.
  - Added **Agents** sidebar sorting (`By space` / `By status` / `A–Z`), space context menus (**New agent here**, **Rename space**, **Mute space notifications**, **Stop all agents in space**), and clickable **Finished** terminal lifecycle inspection (read-only transcript/final output via `terminal.read`, **New agent here** space-preserving relaunch, and `terminal.rm` cleanup).
  - Enabled in-session find (`⌘F` / `Ctrl+F`) inside Herdr structured chats and added global Herdr navigation shortcuts (`⌥⌘]` Jump to next agent needing attention, `⌥⌘↑` / `⌥⌘↓` previous/next live agent) in both shortcuts and the `⌘K` command palette.
- Added a **Bypass permissions by default** setting (enabled by default) in **Settings › Herdr** with a per-launch **Bypass permissions** override in **New agent**, injecting `--dangerously-skip-permissions` for Claude Code and Antigravity (`agy`) and `--dangerously-bypass-approvals-and-sandbox` for Codex without duplicating existing permission flags or affecting `pi`, Vela CLI, shells, or templates.
- Upgraded Desktop streaming smoothness across Herdr and Native Vela (Direction 1B):
  - Replaced the fixed `160 cps` reveal floor with an EMA incoming-velocity tracking pacer (`~22 cps` soft floor, `~170ms` elastic streaming cushion, bounded `<= 0.85s` drain on finish/settling), added a second paced channel for live `thinking` previews (`pi` / `agy`), moved reveal ticks onto native `requestAnimationFrame` via a leaf-level external store (re-rendering only the active streaming leaf), and added a lightweight `~75ms` micro-pacer to Native Vela `LiveStreamTurn` prose and thinking.
  - Replaced 3-layer nested turn rollups (`TurnRollup -> Thought -> ToolGroupRow`) with a single flat collapsible `Thought + Commands` step block (`ActivityStepBlock`) featuring a concise unified summary header, a `~3.5`-row top-soft-masked rising live viewport, GPU-composited `0fr -> 1fr` bottom-up row rise (`--vela-ease-spring`), in-place `Running -> Done` status morphing, a smooth collapsible dark Bash output drawer on the same mounted row, smooth `1fr -> 0fr` settlement when the final answer begins, and strict 0ms guardrails on history, session switch, pagination, `!following`, and `prefers-reduced-motion`.
  - Added line-level incremental syntax highlighting cache for streaming code blocks, structural sharing for unchanged historical messages across `TranscriptTailReader.tail()` and `mergeHerdrAssistantTurns()`, smooth `0fr <-> 1fr` disclosure for `HerdrLiveStatusRow`, smooth rAF damped bottom-follow in `Conversation` with 0ms upward-scroll release, and fixed Herdr nested `[data-streaming]` observation and CSS child selectors.
- Upgraded Herdr Layer 1 live streaming backend across all five engines (Wave 2):
  - Replaced `220ms` `readScreen` polling and `pi`'s `320ms` repeated open/close `attach` churn with a persistent observe-only PTY stream (`terminal.attach({ observe: true, history: 0, resizeNotifications: true })`) backed by an in-memory `@xterm/headless` screen buffer (`~50ms` dirty-only extraction, zero RPC round-trips per frame, async write-completion `ack` flow control, DEC 2026 sync hold, bounded empty-close backoff + automatic `readScreen` fallback, and a `900ms` null-frame grace hold preventing transient redraw blank flashes).
  - Added fail-closed live PTY prose and expanded thinking streaming for Antigravity (`agy`), removed Codex's global `│` kill switch so Markdown tables and directory trees stream cleanly alongside scrolled-past-prompt continuation, and lifted Claude's preview ceiling from `16 KiB` to `64 KiB` UTF-8 while tolerating trailing `(ctrl+o to expand)` hints.
  - Wired local Herdr `vela-rpc` terminals directly to `vela daemon` live stream deltas (`thinking_delta`, `text_delta`, `commentary_delta`, `toolcall_end`) for token-by-token streaming with zero polling or PTY scraping, and tightened local `fs.watch` debounce from `150ms` to `50ms`.

### Changed

- Eliminated hot-path performance bottlenecks across Herdr transcripts, Desktop runtime listing, and embedded Vela core queries: memoized parsed JSONL records and snapshots in `TranscriptTailReader` (`O(1)` no-op tails, 1-RPC `<= 100`-line remote opens), deduplicated cold remote switches and reused healthy `file`/`vela-rpc` bindings during working polls, raised the main-process transcript LRU to 32 entries with 5-minute remote `HOME`/`uname` probe caching and 40ms title-broadcast coalescing, replaced `pi` styled-attach buffer concatenation with an `O(N)` incremental scanner, batched Desktop project/session/tray listing RPCs, and eliminated SQLite N+1 queries and unnecessary NDJSON deep cloning in the embedded daemon.

### Fixed

- Eliminated local ↔ remote, Herdr ↔ Herdr, multi-pane, and Project chat switching flashes by keeping `HerdrChatView` mounted across agent switches, adding a 32-entry renderer LRU transcript and model-control cache with Frame-0 warm hydration, guarding `syntheticPendingState` and `isGuiChat` during cold fetches, delaying cold `Loading transcript...` indicators by `140ms`, and removing full-pane fade and header-title blanking transitions.
- Fixed Radix Dialog portal and slash-menu exit stalls on rapid close/Escape by replacing Framer Motion `AnimatePresence` portal wrappers with compositor-only CSS transitions and hard deadline unmounting (`useDialogPresence`). [#983](https://github.com/glows777/Vela/issues/983)
- Fixed the 1-frame incoming user message opacity flash (`animation-fill-mode: both`), z-index layering of the sliding sidebar active pill behind space labels, narrow-pane `HerdrTopbar` toggle label collapse (`@[680px]`), and `/btw` Side Chat font scaling and height clamping.

## [0.14.8] - 2026-12-18

### Added

- Added native Herdr GUI live **Model** and **Thinking** switching (`/model` and `/thinking`, reusing `vela --list-models` + local daemon RPC, `$HOME`-safe footer anchoring, `SearchSelect` modal detection + `Esc` bailout, and `state=done` slash-command support) and `/btw` / `/side` read-only Side Chat for Vela terminals (idle `vela --fork` with strict `--parent` ownership cleanup + crash-recovery ledger, and automatic stateless `vela --no-session` summary fallback while the main turn is busy).
- Extended Herdr Layer 1 live streaming to `pi` via bounded observe-only styled PTY snapshots (`terminal.attach({ observe: true, history: 0 })`), streaming live thinking into `<ThinkingBlock>` and live prose into `<ReplyText live>` before `pi` writes `.jsonl` at `message_end`, with seamless commit handoff preserving expanded thinking state and zero blank flashes.
- Added full local and remote Vela CLI session support in the Herdr client GUI: `Home` **Vela · Herdr** launcher, local daemon RPC (`vela-rpc`) with event-driven instant transcript refresh, remote session listing/tail reading/cross-page tool-call folding/title resolution over `herdr-core` `machine.exec` (`vela sessions`), and manual **Bind transcript** support for `vela` terminals.

### Changed

- Swapped Herdr **Agents** sidebar row icons to match **Projects** (brand `<AgentIcon>` on the left, title in the middle, and Pack A `<StatusMark>` on the right only for active `thinking`, `working`, `blocked`, and unread `done` sessions), using semantic `--vela-live-dot` / `--vela-accent` tones across all themes including **Mono Dark** / **Mono Light** and omitting idle/seen dots even on selected rows.

### Fixed

- Normalized unqualified remote `herdr-core` event terminal addresses and `created` / `restarted` / `labels` records using `event.machine` in `applyTerminalEvent` so remote agent status updates propagate live to the sidebar and chat views.
- Kept remote and non-`fs.watch` `working` Herdr transcripts continuously polling at a throttled post-completion cadence (`1.2s`, single-flight deduplicated and gated strictly to bound `file` / `vela-rpc` sessions) so quiet remote agents such as `pi` surface intermediate tool steps live instead of waiting for `done`.

## [0.14.7] - 2026-12-18

### Fixed

- Fixed macOS `⌘=` (Zoom In) doing nothing in Electron by binding `View › Zoom In` to `CommandOrControl+=` alongside `before-input-event` support for `⌘⇧=` / Numpad `+`/`-`/`0`, and persisted the window zoom level across reloads and restarts in `desktop-preferences.json`.
- Widened `Chat text size` tiers to distinct 2px steps (`12px` / `14px` / `16px` / `18px`), scaled embedded `TerminalPane` instances (reacting live to `data-chat-size` changes), `<hc>` sub-agent report cards, thinking blocks, and tool outputs alongside chat prose, and added a quick `Text size` segmented control to the bottom-left Appearance popover.
- Hardened Herdr live model, effort, and mode switching across Claude Code and Antigravity (`agy`): omit `herdr-core`'s `{ if: 'idle' }` send guard after fresh idle-gate re-verification when an agent reports OSC 7501 `state=done` after a finished turn, recognize `agy` 1.6.0 colon mode placeholders (`Auto mode:`, `Plan mode:`, `Accept-edits mode:`, `Best-of-N mode:`) and `best-of-n` mode cycling, accept custom Claude `statusLine` footers on boxed prompts (while still failing closed on modals, approvals, and `Ctrl+R` overlays), verify ANSI dim ghost prompt suggestions via bounded observe-only attach with post-probe re-verification, parse non-Claude dual-gateway banners and `with <effort> effort` / `● <effort> · /effort` hints accurately, and render closed-popover model errors in a full-width banner above the Composer without truncating text or wrapping the Send button.

## [0.14.6] - 2026-12-18

### Added

- Added two-layer live streaming text in Herdr structured transcripts (`HerdrLivePreviewPoller` + `useHerdrStreamingReveal`): Layer 1 pulls fail-closed live PTY screen reply previews (`claude` and `codex`, bounded at `16 KiB` UTF-8 with single-flight remote SSH dedup, scrolled-off prefix anchor stitching, and a dedicated `HERDR_LIVE_PREVIEW` IPC channel with settling hold across `working → idle` JSONL flushes), and Layer 2 paces both live preview chunks and sudden single-chunk JSONL replies (`agy`, `pi`, and fast bursts) at 60fps with seamless Markdown-aware Layer 1 → Layer 2 prefix handoff (zero duplicate text, reset, or blank flash) and instant 0ms snaps on initial load, session switch, upward-scroll history loading, scroll-up (`!follow`), active text selection, hidden windows, and `prefers-reduced-motion`.

## [0.14.5] - 2026-12-18

### Added

- Added a compact circular context usage ring (`113k · 56%`) in the Herdr Composer toolbar extracted from Claude, Codex, pi, and Antigravity transcripts (with responsive `800×600` layout and `--vela-accent` emphasis at ≥ 80%), per-engine `/` slash command & local Skills/prompt-template discovery with automatic interactive `Terminal` drawer opening for TUI-only commands (`/login`, `/logout`, `/settings`, `/config`, `/permissions`, `/mcp`, `/doctor`, `/resume`, `/tree`), trailing `@file` mention closing on Claude and Codex prompts, and global Herdr GUI chat shortcuts (`⇧⌘M`, `⇧⌘T`, `⇧⌘A`, `⇧Tab`, and `⇧⌘N`).
- Added the **Pack A (Print & Signal)** 6-state semantic `<StatusMark>` taxonomy cleanly separating live AI `thinking` (3×3 halftone ink-matrix diagonal wave), active tool/command `working` (rotating `--vela-teal` hairline arc), `blocked` (`--vela-accent` double-ring pulsing dot), collapsed `thought` (static 4-point hairline spark with zero animation), static `done` checkmark, and neutral `loading` spinner for UI transcript fetches.
- Added unrestricted right-drawer resizing (from `280px` up to ~80% of wide viewports while keeping `>= 300px` for the chat topbar) with `localStorage` persistence, double-click reset to `448px`, one-click **Expand drawer / Restore split view** (`Maximize2` / `Minimize2`) preserving main chat state, unfocused horizontal scrolling in `TerminalPane` for wider `Herdr.app` PTYs, and a `⌘J` / `Ctrl+J` Space **Terminals** drawer with a multi-terminal sub-tab strip, `+` new workspace login shell button, and safe confirmation close.
- Added smooth 60fps drag-to-resize (`180px`–`420px`) on the left `Sidebar` with `localStorage` persistence, keyboard arrow/`Home` and double-click reset to the exact `240px` default, and narrow-viewport clamping.

### Changed

- Added a machine-grouped **Space** selector to the **New agent** dialog so local and remote Herdr spaces (including idle `Herdr.app` spaces and folder-grouped remote spaces) can be picked in one click across hosts, defaulting to the active agent's space and revealing **Machine** and **Folder** only when starting a new space with a custom folder.
- Refined the Herdr **Agents** sidebar tree hierarchy (`1A`): parent workspaces now use `13.5px` semibold ink typography with clear group spacing above indented left-guided `12.5px` AI sessions and `12px` split-pane children (`Workspace > Session > Pane`), and replaced the inline per-project **Terminals** sub-section with an inline `>_ N` chip that opens a viewport-clamped frosted **Terminals** popover (`SidebarTerminalsPopover`) with active workspace highlighting, terminal-only workspace direct open, keyboard navigation, and full context menu actions.
- Replaced the manual **Load earlier** button in Herdr structured transcripts with automatic upward-scroll loading (within 600px of the top, guarded against initial bottom-anchored mounts), bounded 1-page silent background prefetching in `TranscriptTailReader` / `HerdrTranscriptService` (single-flight deduplicated and invalidated on unwatch, pause, reset, or dispose), cross-page merged-turn reading anchor stability (`data-reading-ids`), a delayed hairline **Loading earlier…** indicator for uncached fetches, and an inline **Retry loading earlier** fallback on failure.
- Cleaned up Herdr send feedback by removing the colliding **Sending…** badge and **Waiting for idle…** dock row so optimistic user bubbles render silently on Frame 0 (surfacing inline alerts and rollback only on real upload/send failures), and rendering uploaded `herdr-core` attachment paths and optimistic file previews as compact Paper & Ink attachment pills with click-to-copy full paths.

## [0.14.4] - 2026-12-18

### Added

- Added native GUI **Model**, **Reasoning Effort**, and **Mode** switching in the Herdr Composer toolbar for live agents (`claude`, `agy`, and `pi` live model/effort/mode switching; `codex` `terminal_only` Model/Effort guidance with live `Default ↔ Plan` mode switching), reusing Vela's searchable model popover, `<ThinkingSlider>`, `<MacSegmented>`, and drop-up mode picker with `Persists as default` transparency, `Switch in Terminal` fallback, write-gated backend execution, and transcript `effort` / `permissionMode` sync.

## [0.14.3] - 2026-12-18

### Added

- Added a one-click **Appearance** popover beside **Settings** in the sidebar footer, five hand-tuned Light/Dark theme palettes (**Vela**, **Mono**, **Linen**, **Pacific**, **Dusk**), OKLCH custom theme color derivation with automatic WCAG AA (≥ 4.5:1) contrast enforcement and optional surface tinting, matching **Settings › General › Appearance** controls, **⌘K** palette commands, Electron solid window canvas synchronization, and live embedded `@xterm/xterm` theme sync.
- Added same-tab multi-pane hierarchy in the Herdr **Agents** sidebar (nesting sibling AI panes `2..N` beneath Pane 1 with a subtle L-shaped hairline connector while keeping processes and shells inside each project's **Terminals** bucket) and a compact segmented `[ 1 | 2 ]` **Tab panes** switcher in `HerdrTopbar` for switching across all live panes in the active tab, including mixed AI and shell splits.
- Added non-blocking agent launch with immediate Frame-0 `New agent` modal close and a staged Paper & Ink `<HerdrStartupCard />` showing real lifecycle transitions (`Opening the tab` → `Starting <Engine>` → `Sending message`), a live elapsed timer, inline failure `Retry` / `Dismiss` controls, a quiet `Open Terminal` escape hatch after 8s stalls, and safe mid-launch navigation cleanup.
- Auto-resolved real session titles across `agy` (`.pbtxt` with UTF-8 octal unescaping and transcript fallback), `claude` (`custom-title` → `summary` → first user), `pi` (`session_info.name` → first user), `codex` (`session_index.jsonl` `thread_name` → rollout prompt), and local `vela` CLI sessions, alongside `Herdr.app` pane/tab title parsing and live rename (`vela.title` + best-effort `herdr-app do pane.rename`) from both the sidebar context menu and chat topbar.

### Changed

- Routed new Herdr agent launches through `Herdr.app` (`herdr-app do tab.new` for matched local or `<machine>/<spaceId>` remote spaces and `space.new` for new folders, with `focus: false`) before applying Vela session/GUI labels, transparently falling back to `herdr-core` `terminal.run` tagged with unqualified `herdr.space` when `Herdr.app` is absent or closed.
- Unified the Herdr **Agents** sidebar under **Machine → Space / Project**, matching spaceless background agents (`hc run --bg`) by parent/deepest `cwd` into their project space, classifying non-AI foreground processes (`nr`, `python -m …`, `vite`, `cargo`) separately from AI agents with crisp command labels, and nesting per-project processes and shells inside a collapsible **Terminals** sub-group instead of detached global **Background** and **Shells** buckets.
- Centered empty Herdr conversations (`1A`) around a calm launch hero (brand icon, greeting/starting indicator, folder/branch/machine context pill, centered composer, and starter prompt pills) that docks cleanly once the first message is sent, and vertically centered empty Project threads.
- Added a unified 3×3 halftone ink-matrix `<ThinkingMark>` (`2A`) across Herdr live status rows (replacing the static dot and adding `StatusShimmer` + `Thinking ·` status verb), Project `LiveStreamTurn`, shared `ThinkingBlock`, composer-top Project thinking gaps, `StateMark` (`running`), and `/btw` Side Chat cards.
- Bundled offline MIT brand-color SVG agent icons (`4A`: Antigravity, Claude Code, Codex, pi, and Vela) and stripped redundant CLI prefixes (`Antigravity CLI ·`, `Claude Code ·`, `✳ `, etc.) from agent OSC terminal titles: compact surfaces (sidebar rows, topbar, composer chip) show icon-only marks (with model when known) while Home, empty-stage hero, New Agent dialog, approval cards, and `⌘K` show icon + full name.

### Fixed

- Delivered instant optimistic send feedback in Herdr chats by snapping scrolled-up transcripts to the bottom on submit, showing the optimistic user bubble with a subtle **Sending…** state before attachment uploads complete (with clean rollback on upload/send failure), delaying the **Waiting for idle…** hint by 1.5s to prevent layout jump on fast sends, and nudging watched transcripts right after `terminal.send`.
- Merged consecutive multi-step assistant turns in Herdr structured transcripts (`agy`, `pi`, `claude`, `codex`) under a single speaker header with automatic `TurnRollup` folding, and normalized Antigravity (`agy`) PascalCase tool arguments and tool names so tool rows show their target paths, commands, and categories.

## [0.14.2] - 2026-12-17

### Added

- Added unified GUI `/btw` and `/side` Side Chat for Herdr agent chats (`claude`, `codex`, `pi`, and `agy`), letting users ask read-only side questions and multi-turn follow-ups in collapsible Paper & Ink cards above the Composer without interrupting the main conversation, with main-process-only session resolution, parallel `agy` summary fallback, crash-recovery cleanup, Copy, and `Add to message`.

## [0.14.1] - 2026-12-17

### Changed

- New Herdr AI agents (`claude`, `agy`, `codex`, `pi`, and local `vela`) now open directly into pure GUI chat on Frame 0 with launch-time session pre-binding, strict Codex `--no-daemon` PID-to-FD auto-binding, optimistic launch/sent user messages, calm empty states with auto-focused composer on blank chats, and `pi · Herdr` in the Home launcher.
- Removed the `Observe / Interactive` toggle, `Click to interact` pill, and persistent toolbar from `TerminalPane` in favor of a single always-interactive `terminal.attach` stream that respects `herdr-core` size leadership while unfocused and engages immediately on click, focus, or keystroke.
- Enforced strict single-input UX in `HerdrChatView`: unbound Tier 2 terminals and shells use `TerminalPane` as their sole input with no duplicate bottom `Composer`, while bound and pending GUI chats keep `Composer` in the main view and open the right `Terminal` drawer when a startup/trust prompt blocks first-message delivery.

### Fixed

- Eliminated spurious red `ENOENT` / `not found` alerts when opening newly launched Claude, Antigravity, pi, Codex, or Vela Herdr sessions before their transcript files or session rows materialize on disk.

## [0.14.0] - 2026-12-17

### Added

- Wired the live Herdr **Agents** sidebar (Machine → Space grouping with hover `+`, pinned sorting, child tree indentation, `herdr.seen` unread dots, default-collapsed **Background** and **Shells** buckets, native right-click context menu, and footer status row), the warm **New agent** launch modal, unified **Home** Needs you + Active & recent + launcher integration, **⌘K** `Agents` group and commands, `HerdrChatView` routing, and desktop notification click navigation. [#989](https://github.com/glows777/Vela/issues/989)

### Changed

- Removed standalone **Quick chat** and **Sessions / Workspace** sidebar entry points, dialogs, and Home/palette targets while leaving an empty `Agents` mount slot between **Projects** and the sidebar footer; persisted `quick` last-views now fall back to **Home**, and standalone waiting sessions are excluded from **Needs you** and menu-bar tray counts. [#989](https://github.com/glows777/Vela/issues/989)

### Fixed

- Fixed Herdr live-dogfooding defects across transcript tailing (avoiding `file.read` out-of-range EOF errors and returning cached transcripts immediately while tailing in the background), crisp `TerminalPane` font/Retina rendering and live theme sync, `800×600` drawer/topbar layout, non-Vela assistant sender labels, `<main>` landmark, loading state without Tier 2 xterm flash, active sidebar status dot contrast, Home agent deduplication/summary/placeholder polish, reading-spine alignment, and fast remote `pi` directory listing. [#992](https://github.com/glows777/Vela/issues/992)

## [0.13.5] - 2026-12-17

### Changed

- Refined the Desktop `EnginePicker` (full-width engine switcher, recessed search with animated clear button, auto-height list with overlay scrollbar and edge fades, model/provider columns, sliding hover/keyboard highlight, and footer summary), replaced `ThinkingSlider` with a spring-driven elastic slider, polished `Composer` and `Select` transitions, and extended restrained motion coverage across `HeaderBar`, `ChangesView`, `Calendar`, `WorkspaceHistory`, banners, and dialog alerts.

### Fixed

- Redact entire quoted multi-word credential values after `:` or `=` in external driver errors (including `x-api-key` headers) while preserving unquoted allowlisted status words such as `token: expired`. [#974](https://github.com/glows777/Vela/issues/974)
- Load message previews for the idle **Quick chats → View all** list through the same quick-scoped activity lookup used by workspace history instead of showing **No messages on the current branch** on chats that have messages. [#975](https://github.com/glows777/Vela/issues/975)
- Match uppercase non-ASCII queries case-insensitively in workspace **View all** history search, aligning with **Cmd+K** and **Quick chats → View all**. [#976](https://github.com/glows777/Vela/issues/976)
- Keep the currently open Quick chat visible while its archive request from the sidebar or **Cmd+K** is pending instead of flashing the empty Quick chat draft before confirmation. [#981](https://github.com/glows777/Vela/issues/981)
- Prevent the `EnginePicker` popover from overlapping the Home composer textarea at `800×600` when the Home scroll view is scrolled down.

## [0.13.4] - 2026-12-16

### Added

- Added standalone session archiving and bulk archive/delete cleanup flows with safety guards. [#945](https://github.com/glows777/Vela/issues/945)
- Added a **New Main session** modal, status bar, and read-only previous Main history view so projects can start a fresh Main conversation while keeping earlier history browsable. [#906](https://github.com/glows777/Vela/issues/906)
- Refined the Paper & Ink Desktop design system across Light, Dark, and High-Contrast themes with incremental streaming Markdown (preserving code-block `Wrap` and horizontal scroll across commit), calm `motion/react` transitions for dialogs, drawers, collapsibles, nav pills, and copy/status affordances, and full `prefers-reduced-motion` support. [#932](https://github.com/glows777/Vela/issues/932), [#952](https://github.com/glows777/Vela/issues/952), [#953](https://github.com/glows777/Vela/issues/953), [#972](https://github.com/glows777/Vela/issues/972)

### Changed

- Migrated the Desktop renderer styling from CSS Modules to Tailwind CSS v4 while preserving the generated Paper & Ink design token contract.

### Fixed

- Switching models in an existing Codex session keeps a compatible thinking level or selects one the new model supports. [#936](https://github.com/glows777/Vela/issues/936)
- Reopening a project from the sidebar (or returning from Settings) keeps each project's Threads drawer open/closed choice instead of resetting it to the thread-count default; a 0-thread project still starts collapsed without affecting other projects. [#934](https://github.com/glows777/Vela/issues/934)
- Pressing `Escape` while renaming a Thread inline in the expanded sheet now cancels only the rename and keeps the sheet open; `Escape` during IME composition in that input also leaves the sheet open, while `Escape` outside rename still closes the sheet and the standalone Rename session dialog still closes on `Escape`. [#926](https://github.com/glows777/Vela/issues/926)
- Desktop motion now plays as designed: animations resolve cleanly against defined `@keyframes` and `motion/react` presets, status pulses animate only `transform`/`opacity`, and a build-output regression test ensures every `animation` / `animation-name` in the built renderer CSS resolves to a defined `@keyframes`. [#930](https://github.com/glows777/Vela/issues/930)
- The latest task list card in a running conversation now keeps its in-progress item pulsing across committed messages, local sessions, and Lark group timelines, while earlier cards, waiting sessions, and historical turns stay static. [#927](https://github.com/glows777/Vela/issues/927)
- Scoped **Quick chats → View all** message search to non-archived Quick chats in the main process before any result cap by extending `workspaceActivity` with a `quick` scope mirrored from the sidebar's Quick chats group and routing Quick chat queries through it instead of unscoped `searchMessages`, so newer workspace or project hits no longer hide Quick chat matches behind the 30-hit limit while preserving the existing full-text case-folding semantics for non-ASCII text. [#938](https://github.com/glows777/Vela/issues/938)
- Fixed external tool duration recording on mid-turn reattach, approval/streaming handoff edge cases, session state sync, and narrow-width/find-bar `Escape` polish. [#913](https://github.com/glows777/Vela/issues/913), [#931](https://github.com/glows777/Vela/issues/931), [#954](https://github.com/glows777/Vela/issues/954), [#961](https://github.com/glows777/Vela/issues/961), [#962](https://github.com/glows777/Vela/issues/962), [#965](https://github.com/glows777/Vela/issues/965)

## [0.13.3] - 2026-12-16

### Changed

- Switched the Desktop sidebar from the flush recessed pane back to a solid floating rounded paper card (`240px` track with `8px` top/bottom/left canvas gutter, `232px` card, `13px` radius, four-sided `1px` `--vela-sidebar-edge` border, `--vela-sidebar-shadow` in Light/Dark, `#ebf3ee` / `#091e1d` / `#ffffff` fills, and `DEFAULT_SIDEBAR_WIDTH` synced to `240`), while keeping the solid `canvas[theme]` `BrowserWindow` background without macOS `vibrancy: 'sidebar'` and keeping `nativeTheme.themeSource` and `setBackgroundColor` synchronized on theme changes.
- Scaled the Desktop renderer for multi-thousand-message local sessions with tail-first local history paging (60 visible messages per page, `Show earlier messages` with scroll-anchor preservation, cross-page tool-result folding, a `Loaded only · ⌘K for all` hint in `SessionFindBar`, and single-RPC `aroundMessageId` metadata lookup), a 12-session LRU cache for inactive `snapshot.messages` (protecting visible, streaming, `pending:*`, and in-flight sessions), structural `tool.input` truncation (`12,000` chars/leaf, `24,000` chars serialized) across all 5 IPC projection paths while leaving SQLite and `approval.input` intact, an authorization-checked byte-bounded thumbnail LRU cache (`32` entries / `16 MiB` per runtime), and narrowed `useStoreSelector` subscriptions with `paletteOpen`-gated command palette items. [#944](https://github.com/glows777/Vela/issues/944)

### Fixed

- Isolated poison-pill runtime events during catch-up with capped exponential backoff (`150 ms`–`5 s`) and a single dropped-event notice after repeated non-disconnect failures, while keeping transport disconnect errors retried without skipping and suppressing OS notifications for replayed sync events. [#941](https://github.com/glows777/Vela/issues/941)
- Guarded daemon disconnect callbacks against stale replaced runtime instances, added persistent capped background reconnect retries (`3 s`–`30 s`) coordinated with manual restart/quit and `powerMonitor` resume, and allowed purely local actions (copy, external link, file/folder picker, database size, data-folder reveal, pinned/cached project folder open, and local-only preference saves) while disconnected. [#941](https://github.com/glows777/Vela/issues/941)
- Backed up corrupt `desktop-preferences.json` files to collision-safe `.corrupt.<timestamp>` copies instead of overwriting them (failing `savePreferences` loudly if backup/read fails), tightened `revealPath` and `openFolderInApp` to exclude Quick-chat home/root defaults and reject `/` unconditionally, hardened attachments with async I/O, per-message count/size limits, pre-decode base64 bounds, native-picker path origin checks, inline `FileReader` reading for dropped non-image files, and orphan-session cleanup on failed submission. [#941](https://github.com/glows777/Vela/issues/941)
- Exited macOS native fullscreen before hiding on `Cmd+W` (cancelling the pending hide when reopened mid-transition), and routed Desktop update feed checks and archive downloads through Electron `net.fetch` so system-configured proxies work while keeping Ed25519 and SHA-256 verification inside the detached updater worker. [#941](https://github.com/glows777/Vela/issues/941)
- Eliminated the main-process startup stall and N+1 daemon RPC storm by initializing the menu-bar tray asynchronously with debounced single-flight refreshes (`250 ms`), fixing the live `throughSeq` fast path with `eventCatchUp.liveSeq()` so idle and blank sessions skip `events.list` RPCs, querying filtered/descending `events.list` slices in `fetchLastRunSummary`, `listAllSessionFailureMessages`, `probeTailSeq`, and `runDesktopSessionCommand`, adding a bounded event-invalidated stream-ownership cache (`750 ms` TTL), and caching existing-directory `normalizeWorkspacePathKey` resolutions (`5 s` TTL). [#943](https://github.com/glows777/Vela/issues/943)

## [0.13.2] - 2026-12-16

### Added

- Added pagination (`Show more` from 5 to 20 and `View all`), a `+` quick-create button, subtle vertical tree guide lines (`--vela-tree-guide`), and persisted per-group collapse state for sidebar `Quick chats` and workspace groups. [#921](https://github.com/glows777/Vela/issues/921)
- Added quiet hover/focus-visible `Copy` and `Retry` message actions (hiding `Retry` when no retryable user prompt exists) plus accessible timestamps on Local messages with zero layout shift, an `Open full session` action in message-search previews, `⌘F` / `Ctrl+F` in-session find (CSS Custom Highlight API, `Enter`/`Shift+Enter`, `Esc`, match counter), `⌘[` / `⌘]` (`Ctrl+[` / `Ctrl+]` and `Alt+Left` / `Alt+Right` on non-Mac) back/forward view history, and `localStorage` persistence for unsent text drafts and the last active view with deleted-session fallback. [#921](https://github.com/glows777/Vela/issues/921)

- Open images from drafts, replies, and tool results in the same viewer. An image opened during a reply stays open when the reply finishes. Desktop loads external images only after you choose to load them from the displayed host. [#896](https://github.com/glows777/Vela/issues/896)

- See images in sent messages and when you reopen a conversation. Older messages label retained copies. If an original is unavailable, you can retry loading it. [#896](https://github.com/glows777/Vela/issues/896)

- Choose Small, Default, Large or XL in **Settings → General → Appearance → Chat text size**. Messages and the composer use your saved size, with code blocks one pixel smaller. [#897](https://github.com/glows777/Vela/issues/897)
- Fenced code blocks now display a header bar with the language tag, a `Wrap` toggle, an opaque `Copy` button above the code, and offline Paper & Ink syntax highlighting across Light, Dark, and High-Contrast themes. [#922](https://github.com/glows777/Vela/issues/922)
- Added quick model/engine filtering and single-click model selection (preserving compatible thinking levels) to the Composer `EnginePicker`, external engine status and global default selection in **Settings → Models**, a persisted **Mute notification sounds** toggle in **Settings → General**, `vela.db` storage size and **Restart daemon** in **Settings → Logs & Data**, and allowlisted **Open in Editor** / **Open in Terminal** actions on local project and workspace panels. [#923](https://github.com/glows777/Vela/issues/923)

### Changed

- Capped Home **Recent sessions** initially at 8 items with a `Show more` / `Show less` toggle, aligned Home's Composer control order with Session views (target selector before model and thinking pickers), added a chevron and muted level indicator on the default `Thinking` trigger, made empty-state sidebar section `+` buttons visibly discoverable without hovering, made `⌘N` / `Ctrl+N` create a new chat or thread in the active workspace, Quick chat, or Local project, and synced `DEFAULT_SIDEBAR_WIDTH` in `panel-width.ts` from `232` to `236`. [#921](https://github.com/glows777/Vela/issues/921)
- Replaced the translucent macOS floating sidebar with a full-height recessed sidebar pane on a solid theme canvas across Light, Dark, and High-Contrast themes (keeping `nativeTheme.themeSource` and `setBackgroundColor` synchronized on theme changes), removing dark-mode charcoal-black vibrancy mismatch. [#920](https://github.com/glows777/Vela/issues/920)
- Widened the chat/composer column to fluid `clamp(680px, 68%, 920px)` and Home to `clamp(560px, 48%, 680px)`, defaulted the `Threads` drawer to collapsed on `0`-thread projects with a count badge on the collapsed toggle when threads exist, and sized the drawer to `416px` (`456px` on `>= 1680px` viewports). [#920](https://github.com/glows777/Vela/issues/920)
- Consolidated redundant same-screen waiting alerts down to the sidebar indicator and approval card with consistent `Needs you` copy, unified the borderless `52px` header baseline across the main bar and `Threads` drawer, applied mint selection highlights in Project Settings, and moved **Remove project** into a dedicated **Danger zone** section. [#920](https://github.com/glows777/Vela/issues/920)
- Main Chat now groups consecutive completed tool calls into one semantic summary row while running, normalizes external tool labels, drops the redundant top `Working / Stop` bar on Project Main Sessions, restores Codex intermediate commentary, and automatically rolls up completed turns into a single `Worked for Xs` disclosure above the final answer. [#894](https://github.com/glows777/Vela/issues/894)
- Desktop now uses bundled Geist and Geist Mono for Latin text, system font smoothing and more space between lines in conversations. [#897](https://github.com/glows777/Vela/issues/897)
- Claude Code and Codex sessions without a saved mode now request full host access, including when reopened. They can run commands and edit files outside the workspace without prompting. Explicit SDK choices still apply. [#895](https://github.com/glows777/Vela/issues/895)
- Session error notices now use a compact D1 left-accent strip with `Copy`, `Dismiss`, and `Retry` pills; the Inspector defaults to a borderless-header `480px` panel with drag-to-resize and viewport clamping; and the Branch Tree collapses inline bookmark inputs behind a per-node button. [#922](https://github.com/glows777/Vela/issues/922)
- Running Codex `commandExecution` tool calls now render in the live `RunningBashCard` with an elapsed timer and streaming output tail (settling cleanly when the tool or run finishes), matching built-in `bash` calls. [#923](https://github.com/glows777/Vela/issues/923)

### Fixed

- Fixed horizontal misalignment between workspace and `Quick chats` session counts in the sidebar, removed the duplicate mint highlight when a Quick chat is selected, displayed the active Quick chat title (`session.task`) in the header bar, and preserved typed drafts and unsent attachments when switching Home's target project or workspace. [#921](https://github.com/glows777/Vela/issues/921)
- Fixed sidebar right-edge clipping and multi-line `Settings` tab wrapping at `800×600`, improved selected sidebar shortcut hint contrast (`--vela-on-nav-selected-hint`, `>= 4.5:1` across all themes), aligned full-width inline thread cards below active error cards, and removed repeated workspace paths on empty local project pages. [#920](https://github.com/glows777/Vela/issues/920)
- Idle conversations no longer keep pulsing the connected Lark dot, historical task cards, or stale running bash timers after a run finishes. [#910](https://github.com/glows777/Vela/issues/910)
- Long conversations scroll and anchor faster, stay pinned to the bottom across subpixel rounding, and look up message branches in constant time. [#910](https://github.com/glows777/Vela/issues/910)
- Completed-turn rollups no longer drop tool calls from text-before-tool steps, collapse active tools, or distort multi-part durations; searching merged steps finds earlier messages and streaming updates keep Markdown tables mounted. [#910](https://github.com/glows777/Vela/issues/910)
- Reopening an active Codex conversation preserves earlier replies and commands when you send a follow-up. Open a running Shell row to see its latest output. [#896](https://github.com/glows777/Vela/issues/896)
- Preview images in the order you paste, drop or choose them. Press Enter right away, even with just a screenshot. Desktop waits for every attachment and keeps your draft if a read fails. [#896](https://github.com/glows777/Vela/issues/896)
- Streaming replies keep their place among tool calls. Scroll up to read without snapping back, then jump to the bottom or send a message to follow again. [#896](https://github.com/glows777/Vela/issues/896)
- Streaming replies appear at full opacity as soon as they enter the conversation. [#896](https://github.com/glows777/Vela/issues/896)

- Selected local projects now keep the full sidebar highlight and aligned status dots. Use the context menu or Project Settings to remove a project. [#890](https://github.com/glows777/Vela/issues/890)
- Desktop builds now unpack the bundled CLI and its companion files even when the temporary build path contains a hidden directory. [#884](https://github.com/glows777/Vela/issues/884)
- Keep the Stop button beside Send while typing a draft or attaching files, allow stopping queued runs, and add `⌘.` (macOS) / `Ctrl+.` to stop the active running or queued session. [#912](https://github.com/glows777/Vela/issues/912)
- Pressing `Escape` while filtering `/` slash commands (such as `/mod`) now closes the menu without wiping the text so `Enter` sends normally; IME composition is ignored on composer, inline thread rename, and project rename keys, and `Escape` inside a Threads drawer input no longer leaves the thread. [#912](https://github.com/glows777/Vela/issues/912)
- Session error cards now display the concise error directly (replacing the misleading "check the error above" hint and collapsing only long or multi-line details) with `Copy` and per-run `Dismiss` actions. [#912](https://github.com/glows777/Vela/issues/912)
- Approval cards and Home `Needs you` items now show request timestamps and relative ages, expose a quiet `Cancel` action, require `⌘Enter` / `Ctrl+Enter` to approve from the optional tool note field, and refresh automatically when an approval is already resolved. [#912](https://github.com/glows777/Vela/issues/912)
- Wire the `Open the group in Lark` thread menu action, scope the `Waiting for you` header badge to the active Quick chat or workspace session, and surface sidebar unpin/delete errors on the active Home or Project view. [#912](https://github.com/glows777/Vela/issues/912)
- Wide Markdown tables now scroll horizontally instead of breaking words character-by-character, GFM task lists render without duplicate bullets, dark-mode running bash dots use high-contrast mint, the composer `EnginePicker` opens clear of the text input, Inspector `Changes` fills the remaining panel height without flashing `Loading changes…` on updates, and Branch Tree labels strip raw Markdown table pipes. [#922](https://github.com/glows777/Vela/issues/922)
- Undoing a deleted routine in **Routines** or **Project Settings → Routines** now preserves and restores its original `rootId` target instead of dropping it. [#923](https://github.com/glows777/Vela/issues/923)

## [0.13.1] - 2026-12-15

### Changed

- Quick Chat and standalone workspace chats start with four core tools plus enabled extensions and MCP tools. Project threads retain their collaboration, memory and automation tools. Chats offer `tool_search` once a deferred tool is available. [#880](https://github.com/glows777/Vela/issues/880)

### Fixed

- You can start or reopen a Codex chat with the same thinking level as the Codex CLI without getting a settings error. [#886](https://github.com/glows777/Vela/issues/886)

## [0.13.0] - 2026-12-15

### Added

- Personal Apple Silicon installations can update after one trusted manual install without an Apple Developer membership. Vela verifies the signed release, the app seal and the pinned update key before replacing the app. [#847](https://github.com/glows777/Vela/issues/847)

- Desktop distinguishes waiting from reported reasoning in Codex and Claude Code sessions. Follow-ups accepted during a run appear in one reply, with each answer and its fork point preserved. [#840](https://github.com/glows777/Vela/issues/840)

- Run the full CLI from Vela Desktop on macOS and Linux. Install an optional launcher in Settings → General → Command line without changing shell profiles or replacing another `vela`. [#824](https://github.com/glows777/Vela/issues/824)
- Desktop releases include a signed update manifest and verified macOS and Linux archives. First installation still uses the macOS DMG or the Linux archive. [#826](https://github.com/glows777/Vela/issues/826)
- Check Desktop releases from the app menu, About or the bundled CLI. Confirm once to install a verified build when managed services are idle and restore drafts after restart. [#825](https://github.com/glows777/Vela/issues/825)

- Browse shared workspace conversations by date, search title or message text and filter by CLI or Desktop. Show up to 20 recent sessions inline and open the full history from the workspace count. [#818](https://github.com/glows777/Vela/issues/818)

### Fixed

- Start a standalone chat with an installed agent from the setup screen and reopen it without configuring a Vela model or API key. [#840](https://github.com/glows777/Vela/issues/840)

- Desktop updates recheck unsaved edits before stopping services and encrypt draft contents for restart. Saved settings no longer block updates. [#825](https://github.com/glows777/Vela/issues/825)
- Reuse the running service on startup and reconnect when the protocol matches across app versions. Report connection failures without restarting the service. [#820](https://github.com/glows777/Vela/issues/820)

- Choose installed local agents alongside Vela in the composer, Workspace Settings and Project Settings. The picker explains unavailable selections and lets you retry failed model discovery. Packaged pi sessions can load Project controls. [#816](https://github.com/glows777/Vela/issues/816)

- Keep existing conversations accessible when editing the first message, preserve unnamed session titles across thinking level changes and confirm deletion of unsent drafts. [#827](https://github.com/glows777/Vela/pull/827)

- Distinguish unnamed conversations by their first message and hide unused empty rows without deleting history. [#815](https://github.com/glows777/Vela/issues/815)

- Long workspace session lists now scroll without covering project rows in the sidebar. [#814](https://github.com/glows777/Vela/issues/814)

## [0.12.3] - 2026-12-12

### Changed

- Publishes the 0.12.2 Desktop release (paper-and-ink redesign, stepped thinking slider, one-row thread header and expanded sheet, paper-styled Routines/Memory/About/Settings, and fixes from #794, #797, #804, #809, #811) after fixing the Linux release check.

## [0.12.2] - 2026-12-12

### Changed

- Adjust thinking effort by dragging the level beside the model in the composer. Click it or use `/thinking` to open a stepped slider. The full model picker stages the level until you apply the change. [#811](https://github.com/glows777/Vela/issues/811)
- Desktop takes on Vela's paper-and-ink look: mint marks where you are, vermilion only what needs you, evergreen text and primary actions, teal for Vela's voice. Home is one centred column under a halftone print of Vela, with a headline that counts what needs you and one card per question or approval (`Answer` / `Review`). The sidebar carries Vela's face and wordmark; message actions become hover icon buttons; buttons, selects, dialogs, the `⌘K` palette, the composer and Settings share rounder, quieter controls. The design rules are in `apps/desktop/design/app.md` §4.
- A Thread's header is one row: title and a quiet state, at most one action (`Stop` or `Resolve`), expand, a `⋯` menu (rename, resolve, show changes, delete) and close. Expanding a Thread opens it in a centred sheet over the project instead of replacing the page; closing the sheet returns it to the drawer.
- Routines, Memory and About open like Home, with a halftone print of Vela in a different expression, a plain-spoken headline and the page's one action. Settings, Routines, Memory and the Inspector use the same paper lists and muted section labels, and Lark settings keep every control inside a card.

### Fixed

- Expand a Thread without accidentally stopping the task with Space or Enter. Pending replies survive view changes, and Memory asks before discarding unsaved edits. [#809](https://github.com/glows777/Vela/issues/809)
- New workspace sessions focus the composer. Empty Threads show **Not started**. The first message names an unnamed local session or Thread. Narrow windows keep the main composer accessible, and selected sidebar rows stay legible on hover.
- One-off routines start with a future time in the project's time zone. The form flags past times before submission.
- Reopening the engine picker immediately shows model changes saved in Settings. Resolving or deleting a session clears its Edit & resend draft, and the Branch Tree shares the conversation’s branch updates. ([#794](https://github.com/glows777/Vela/issues/794))
- Start worktree conversations in local Git repositories that use a branch such as `master` and have no `main`. An empty repository shows how to create a usable base. [#797](https://github.com/glows777/Vela/issues/797)
- Conversation updates and streamed replies keep your reading position after you scroll up. Views near the bottom continue following new output. ([#804](https://github.com/glows777/Vela/issues/804))

## [0.12.1] - 2026-12-11

### Fixed

- Preserve unsaved Memory note edits across search/category filter changes and when jumping from Project Settings to the Memory page; keep explicit `Engine default` overrides when creating sessions; preserve pinned `workspaceCwd` when reopening archived standalone worktree sessions from `⌘K`. ([#786](https://github.com/glows777/Vela/issues/786))
- Keep Local Project Main sessions out of full-view thread mode on `/tree`, close the Inspector when opening a newly forked or handed-off thread from Main session, auto-refresh Inspector `Changes` on turn completion with a segmented scope switch and styled diff lines, and prevent blank `Branch Tree` tabs on Lark/Resolved sessions. ([#786](https://github.com/glows777/Vela/issues/786))
- Allow discarding `Edit & resend` drafts while a session is busy, keep `⌘K` arrow/Enter keyboard navigation working after toggling search scope, pre-select `Current tip` in the Fork dialog, prevent `Escape` in `EnginePicker` from closing Project Settings, and make `BranchTree` bookmark edits controlled and serialized. ([#786](https://github.com/glows777/Vela/issues/786))

## [0.12.0] - 2026-12-11

### Added

- Local conversations support inline sibling switching, Edit & resend, and the Branch Tree inspector. The fork dialog shows the checkout commit and local changes before creating a managed child. [#775](https://github.com/glows777/Vela/issues/775)

- Inspector shows Git changes, line counts and selectable unified diffs. Clicking a checkout badge in a project thread opens its conversation and changes side by side. [#773](https://github.com/glows777/Vela/issues/773)

## [0.11.1] - 2026-12-10

### Fixed

- The Memory editor in Project Settings clears its Saved confirmation after a moment. Opening a local project’s Main Session preserves its configured model and thinking level. [#730](https://github.com/glows777/Vela/issues/730)
- Desktop asks for confirmation before the command palette deletes a named standalone session or one with messages, matching the sidebar. [#746](https://github.com/glows777/Vela/issues/746)
- macOS packages now seal Vela.app with an ad-hoc signature and verify the bundle before release. [#762](https://github.com/glows777/Vela/issues/762)

## [0.11.0] - 2026-12-10

- Git workspace sessions can opt into a worktree on first send. Thread rows and headers show the branch, pending changes and linked PR. Resolve and Delete show checkout risks, including modified private files. [#727](https://github.com/glows777/Vela/issues/727)

- Composer and Settings share an engine and model picker for Vela, Claude Code, Codex and pi. Projects can set separate Main Session and Worker Thread defaults. Pinned workspaces apply their saved choices to new sessions. Switching engines after a conversation starts opens a new Thread or Session with a bounded excerpt from the source transcript. [#727](https://github.com/glows777/Vela/issues/727)

## [0.10.2] - 2026-12-09

- **Keyboard, slash commands, and context awareness**: `/approve` without arguments no longer auto-approves; selecting argument-taking slash commands inserts `/cmd ` for argument entry; slash menu resets highlight on filter change and filters commands by session/Lark context; unified `⌘I` (Inspector) and `⇧⌘I` (Threads drawer) with `Escape` support in ThreadsDrawer; `⌘N` creates contextually in the active workspace or project; `⌘K` prioritizes current-context actions and adds direct `Settings: Models`, `Settings: Lark`, and session rename/delete entries; `ApprovalCard` supports `Enter` to approve with live pending labels.
- **Optimistic updates, Undo bar, and draft protection**: Added floating `UndoBar` for workspace unpinning, routine deletion, and memory note deletion; optimistic UI for preferences, theme, session rename/archive/delete, model/thinking switches, Lark messages, and instant navigation when starting new sessions from Home; added unsaved-changes confirmation when leaving dirty Instructions or Memory edits and fixed cross-scope Memory saves.
- **Self-explanatory UI, progressive disclosure, and edge states**: Replaced internal config/POSIX/Docker jargon with plain labels; collapsed raw error details inside `ErrorCard` and hid Docker-only cards on Local projects; added `Jump to bottom` in scrolled conversations, `Retry` actions on Boot/Usage/Environment errors, `Open Lark Settings` on offline Lark screens, clickable/expandable Memory lint issues, `Every day` / `Weekdays` routine presets with today's default date, and auto-resetting `Copied` feedback.

## [0.10.1] - 2026-12-09

- Download Vela Desktop for macOS on Apple Silicon or Linux on x64 from the Desktop release on GitHub.
- Vela Desktop looks and moves like a Mac app. On macOS the window uses the system sidebar material with a floating glass sidebar, and the app drops the website's display type, accent bars and uppercase labels for system-font hierarchy, grouped inset lists (Home, Settings, the project start screen) and AppKit-style push buttons. Native overlay scrollbars return, a Vela reply is labelled once per turn, and tool calls are quiet rows. New motion: sidebar slide, outline disclosure, page fade, message arrival, a `Thinking…` light sweep, and a delayed spinner for slow history loads, all off under Reduce Motion. A Lark group Vela cannot name shows as `Lark group` plus the end of its chat ID instead of the raw ID.
