# Vela for iPhone

<img src="Preview/Welcome.jpg" width="232" align="right" alt="Vela at sunset on a strip of paper emerging from the red 3D printer">

Vela for iPhone is a native **iOS 26.0+** Swift 6 / SwiftUI client for your Vela Host Bridge over Tailscale. It combines the 3D Metal **Paper Press** onboarding with a **Mono + Liquid Glass** workspace (`Inbox`, `Projects`, `Agents`, `Settings`, detached `Search`), native **Projects v3**, host-projected `CanonicalDisplaySegment` rendering, native `JavaScriptCore` Intelligent UI and Artifact cards (zero `WKWebView`), real 5-engine brand vector icons (`claude`, `codex`, `pi`, `agy`, `vela`), Keychain-backed QR/URL pairing, and a local SwiftPM package architecture (`Packages/VelaMobile`).

## Architecture

- **[Vela.xcodeproj](Vela.xcodeproj)**: Thin iOS 26+ app shell containing `VelaApp.swift`, `Welcome.swift`, the 3D Metal Paper Press (`Vela/Stage/*`), fonts, sounds, artwork, `Info.plist`, and Xcode unit/UI tests.
- **[Packages/VelaMobile](Packages/VelaMobile)**: Local SwiftPM package (`swift-tools-version: 6.2`, Swift 6 strict concurrency):
  - `VelaProtocol`: Dependency-free `Codable` + `Sendable` wire models, typed `*ScopeRequest` enums, and `BridgeRPCClientHost` method bindings generated from Desktop's Zod v4 host protocol contracts (`Generated/{BridgeProtocol,HerdrProtocol,ProjectsProtocol,UsageProtocol,WorkspaceProtocol}.generated.swift`) plus domain helpers (`BridgeModels`, `HerdrModels`, `HerdrSessionModels`, `HerdrRPCModels`, `HerdrSidebarTypes`, `HerdrSidebarQueries`, `HerdrArchivedChatsHelpers`, `HerdrApprovalHelpers`, `HerdrChatHelpers`, `HerdrSubagentModels`, `HerdrTurnChangesModels`, `ProjectsModels`, `ProjectsStateHelpers`, `WorkspaceInspectorModels`, `WorkspaceInspectorRPC`, `ArtifactCardModels`, `ArtifactWorkspacePathResolver`, `IntelligentUIModels`, `IntelligentUIValidation`, `SafeMarkdownGuard`, `SafeMarkdownImageSanitizer`, `StreamingRevealPacer`), binary PTY frame codec (`PTYFrameCodec`), Remote Screen wire protocol & transport (`ScreenProtocol`, `ScreenWebSocketClient`), `vela://pair` & `vela://terminal` deep-link parser (`VelaDeepLink`), WebSocket + `/v1/health` client (`BridgeClient`), `KeychainCredentialStore`, and `ProvisioningExpiryReader`.
  - `VelaUI`: Mono Light / OLED Dark theme & iOS 26 Liquid Glass helpers (`VelaMonoTheme`), 5-engine brand vector shapes (`EngineIcon`), Pack A status marks (`VelaStatusMark`), camera QR scanner (`QRScannerView`), Tailscale Bridge pairing (`PairingView`), 5-tab floating Liquid Glass root shell (`VelaRootView`, `InboxTabView`, `Projects/ProjectsTabView`, `AgentsTabView`, `SettingsTabView`, detached `Tab(role: .search)` `QuickSwitcherView`), native Projects v3 (`Projects/ProjectsSessionModel`, `Projects/ProjectsSessionModel+Messages`, `Projects/BridgeSessionModel+Projects`, `Projects/ProjectMainView`, `Projects/ProjectMessageStreamView`, `Projects/ProjectMessageRowView`, `Projects/ProjectPendingDecisionsSection`, `Projects/ProjectOverviewSheet`, `Projects/ProjectThreadDetailView`, `Projects/ProjectLibraryViews`, `Projects/ProjectRoutinesView`, `Projects/ProjectSettingsSheet`, `Projects/ProjectSettingsMemoryView`, `Projects/ProjectCreationAndAdoptSheets`, `ProjectInlineViews`), Herdr parity views (`BridgeSessionModel+HerdrParity`, `ChatStageView`, `ChatStageController`, `ChatStageController+Parity`, `ChatTranscriptMessageViews`, `VelaMarkdownView`, `ChatApprovalCardView`, `ChatModelSheetView`, `ChatSideCardView`, `ChatComposerView`, `ChatRewindSheetView`, `ChatScheduledSendView`, `ChatSubagentPillView`, `ChatTurnChangesView`, `ArchivedChatsViews`, `ArchivedChatPreviewView`, `CrossMachineSearchViews`, `ArtifactCardView`, `ArtifactDetailSheetView`, `BindTranscriptSheetView`, `NewAgentSheet`, `AgentDetailShellView`, `TerminalRowActions`, `SettingsMachineSheets`, `SettingsNotificationsView`), native `JavaScriptCore` Intelligent UI (`IntelligentUI/*`), concentric Workspace Inspector (`WorkspaceInspectorSheetView`, `WorkspaceInspectorController`, `WorkspaceDiffAndPreviewViews`), interactive native `SwiftTerm` (`1.18.0`, `.iOS`-only) terminal (`SwiftTermTerminalView`, `TerminalStageView`), and native Remote Screen Control (`RemoteScreen/*`, BSD `stasel/WebRTC` `153.0.0`, `.iOS`-only).
  - `VelaMobileTests`: Fast macOS Swift Testing suite covering wire decoding, generated RPC wrappers, Projects protocol & live state helpers, host `CanonicalDisplaySegment` parity, Artifact safety & path validation, Intelligent UI sandbox/validation/Markdown, Herdr operations parity, Remote Screen protocol & live model resilience, binary PTY framing, Desktop sidebar/grouping/sort parity, deep links, localization, provisioning profile expiry parsing, and credential storage.

<br clear="right">

## Paper Press & Tailscale Bridge Pairing

- Pull the paper up or down, swipe horizontally, or drag the silver dial. Tap the green key, dial, or **Continue** to advance; tap the paper plane to fly it around the roll.
- On the last panel, tap **Get started** to tear off the postcard and reveal **Connect to Host Bridge**.
- Pair with your host running the Vela Host Bridge over Tailscale using any of three methods:
  1. **Scan QR**: Scans the `vela://pair?...` QR code printed by `bun run --cwd apps/desktop bridge:pair`.
  2. **Paste Link**: Parses a `vela://pair?...` URI from the clipboard (or tap a `vela://pair?...` link directly in iOS).
  3. **Manual Setup**: Enter your `https://` (recommended via `tailscale serve`) or `http://` Bridge URL and 256-bit Bearer token.
- Vela verifies `GET /v1/health` with `Authorization: Bearer <token>` before storing credentials in the iOS Keychain (`kSecAttrAccessibleAfterFirstUnlock`).
- Once paired, the app transitions via the concentric Liquid Glass portal into the Mono root shell. You can replay the Paper Press intro or re-pair anytime from **Settings**.

## Projects v3 (Native iOS 26)

- **Dedicated `Projects` tab (`scope: "projects"`):** Strictly one row per Project (folder icon, name, and a single trailing indicator: vermilion numeric badge when `Waiting on you > 0`, quiet green dot when `Working > 0`, blank otherwise; sub-threads stay out of the root list), `+` **Create Project** sheet, archived toggle, and live `event: "project"` delta streaming (`project_message_appended`, `project_subscriptions_changed`, proposals, P2P approvals) backed by `ProjectsProtocol.generated.swift` and `ProjectsSessionModel`. Standalone Herdr sessions can be adopted into a Project from row context menus via **Move to Project…** (`adoptTerminal`).
- **Pure `Channel / Thread Message Log` (`[ Messages | Session ]` default `Messages`):** Both `ProjectMainView` and `ProjectThreadDetailView` default to the quiet native SwiftUI **Messages** stream (`ProjectMessageStreamView` / `ProjectMessageRowView`, zero `WKWebView`), showing only human messages and Coordinator/Thread `post_message` replies. When the host attaches `CanonicalDisplaySegment`s, both standard replies and expanded inter-agent relays render native `VelaMarkdownView`, `VelaCodeSegmentView`, `ArtifactCardView` (inline HTML/SVG/JSX/TSX/Mermaid and `open-artifacts:` cards opening `ArtifactDetailSheetView`), `ProjectInlineSegmentView` / clickable `[[thread:<id>]]` pills, and interactive `JavaScriptCore` `IntelligentUIBlockView` blocks wired to `sendMessage`, gracefully falling back to `VelaMarkdownView` + `[[thread:<id>]]` pills for older hosts, alongside quiet `Silent` badges, traversal-safe `attachedOutputs` cards (`ProjectLibraryPreviewSheet` or external links), persistent drafts across mode switches, and presence updates (`setPresenceView`) for Wake scheduling. While a Main or Thread turn is actively working with zero messages yet, the empty stream canvas stays cleanly blank while `ProjectTurnStatusBannerView` shows live progress; raw engine transcripts remain one tap away via the `[ Messages | Session ]` segmented switch.
- **Liquid Glass `Overview` sheet (`Threads` | `Library` | `Routines`):**
  - **Pending Decisions & Threads:** Collapsible **Pending Decisions** section at the top of `Threads` aggregating pending Proposals, pending P2P Approvals, and `Waiting on you` threads, followed by four collapsible status groups (**Waiting on you**, **Working**, **Ready for review**, and **Done** collapsed by default), native engine Todo `○ N/M` pills, GitHub `#N` PR badges, `+` isolated worktree thread launch, and pushed **Thread Detail** (`ProjectThreadDetailView`) featuring verbatim **Quoted from Project Chat** root banners, tappable Active PR / URL subscription badges, `Resolve`, unified `Ask` approval cards handling `409` optimistic-lock conflict refresh, `[ Messages | Session ]` switch (`Steer this thread…` and interactive Intelligent UI `onSendToAgent` steer wiring in `Session` mode, gated by connection status and non-cleaned worktrees), and on-demand Workspace Inspector / Terminal expansion.
  - **Library:** Unified real directory tree (`Artifacts/` pinned first, folders, read-only linked folders, files, `Type` filter, sort menu, new-folder and remove actions, and safe read-only `[Preview | Source]` inspection).
  - **Routines:** Cron and Webhook routines with enable toggles, schedule expressions, last run summaries, creation, and **Run now**.
- **Borderless 3-Section `Project Settings` sheet:** Strictly **General** (name, goal, engines, P2P grants, Archive, and an honest Desktop-only note for `deleteProject`), **Memory** (`instructions.md`, `Auto memory` / `Use account memory`, `MEMORY.md` & topic `.md` drill-in, and quick-add note bar), and **Repositories** (repos, `.vela/worktree-setup.sh`, auto-sleep).

## Inbox, Agents, Quick Switcher & Interactive Terminal

- **Inbox**: Surfaces **Cross-Project Approvals**, **Projects Waiting**, vermilion **Needs You** standalone approval/error cards (capped at 2 visible with an expand toggle), and **Active & Recent** agents with real 5-engine brand icons (`claude`, `codex`, `pi`, `agy`, `vela`), Pack A live status marks (`thinking`, `working`, `blocked`, `done`), relative timestamps, and a top-left `N hosts · M live` status pill.
- **Agents**: Mirrors Vela Desktop's `Machine → Space / Project` hierarchy with **By space / By recent / By status / By name** sorting, L-nested multi-pane tabs (`P1`/`P2`), collapsible `>_ N` workspace terminals (processes sorted before shells), a compact 1-row **Past & Archived** entry card (`ArchivedChatsShelfCard`, shown whenever `totalPastAndArchivedCount > 0`) opening `ArchivedChatsSheetView` (`listArchivedChats()`, native `.searchable`, engine filter chips, workspace grouping with machine subtitles, `Past` pill badges for discovered external CLI sessions, read-only transcript preview via `ArchivedChatPreviewView`, Reopen, and non-destructive `Hide` vs manual `Forget`), toolbar cross-machine transcript search (`CrossMachineSearchSheetView`), and long-press actions (Pin/Unpin, Mark Read/Unread, Rename, Interrupt, **Move to Project…**, New Agent Here, **Sleep / Wake Session**, **Archive Chat**, Kill with dependent-child warning, Remove).
- **Quick Switcher (`Search` tab)**: Detached iOS 26 `Tab(role: .search)` filtering across **Projects**, live and finished sessions, and debounced cross-machine **In Agent Chats** transcript hits (`herdr.searchTranscripts`), with context actions for **Move to Project…**, **New Agent Here**, and **Remove**.
- **New Agent Sheet**: Concentric Liquid Glass modal with 5 real engine icons + `Terminal` (`zsh`), grouped Machine/Space selector, **Bypass permissions** toggle (for `claude`, `codex`, `agy`), and optional session name & initial prompt.
- **Interactive Native Terminal (`SwiftTerm`)**:
  - Live framed `herdr.attach` (`resumed: true`, unfocused) over binary `0x01`/`0x02` PTY frames with CREDIT `ack` flow control and loud error surfacing on failed writes.
  - **Space Terminals strip**: Switch between the agent PTY and sibling workspace shells or tap `+` to spawn a new `zsh` shell in the same space.
  - **`[80c | Fit]` grid protection**: Default `80c` mode preserves the exact remote `(cols, rows)` emulator grid with smooth 2D scrolling across viewport and keyboard-height changes so mobile viewing never squishes Desktop `Herdr.app` terminals; `Fit` resizes only when explicitly toggled and focused.
  - **Mobile accessory key bar**: Single-row `Esc`, `Tab`, sticky `Ctrl`, arrow keys, `^C`, and `↵` (`Return`) alongside `[80c | Fit]`, plus immediate non-cancelled `herdr.detach` and `setActiveTerminal(nil)` cleanup when leaving or backgrounding.
- **Host-Projected Structured Chat, Intelligent UI, Safe Artifact Cards & Wave A/B/C Parity**:
  - **Host-projected `CanonicalDisplaySegment` rendering:** Assistant turns consume host-projected `CanonicalDisplaySegment` (`prose`, `code`, `mdx`, `artifact_card`, `project_inline`) directly — with zero client-side Swift MDX lexer or fence/artifact splitter — styled via `Textual` (`0.5.1-vela.2`, MIT, `.iOS`-only) with 4 `ChatTextSize` stops (`12/14/16/18pt`), math support, text selection, `SafeMarkdownGuard` protection, copyable syntax code cards, and 60fps `ByWord` smooth streaming reveal (`StreamingRevealPacer`, snapping instantly under Reduce Motion or settling).
  - **Native Intelligent UI (`JavaScriptCore`, zero `WKWebView`):** Host `scope: "ui"` (`ui.compile` supporting both full-message streaming `mdx` and legacy `fenced` modes) compiles blocks on Desktop while iOS runs them natively in Apple `JavaScriptCore` (`IntelligentUISandbox`) across 21 core SwiftUI / Swift Charts primitives and 7 controlled `<Svg>` primitives, with live preview-to-commit state handoff (`IntelligentUISandboxHandoff`) and zero `WKWebView`.
  - **Safe native Artifact cards (zero `WKWebView`):** Host-projected `artifact_card` segments render as compact Mono cards (`ArtifactCardView`) opening a read-only source inspection sheet (`ArtifactDetailSheetView` with bounded `O(1)`-stack line slicing, `[Preview | Code]` for Markdown, on-demand workspace file loading, one-tap Copy, and clear Desktop-preview notes for web/interactive artifacts; zero `WKWebView`).
  - **Wave A/B/C Herdr parity:** Consecutive assistant step merging into flat collapsible **Thought + Commands** rollups, automatic upward-scroll `loadEarlierTranscript`, **Rewind & Branch** (`ChatRewindSheetView` for `both` / `conversation` / `code` rewind previews and branching), **Scheduled Send** (`ChatScheduledSendBanner` & sheet with Edit / Send Now / Cancel), **Auto-Sleep & Wake** (`sleepTerminal` / `wakeTerminal` / `resumeTerminal` with wake-on-send), **Subagent Live Pill** (`ChatSubagentPillView` + `<hc from="...">` jump cards), settled **Turn Changes Summary** (`+N −M` `ChatTurnChangesPillView`), in-chat Find (`⋯ → Find`), and manual **Bind Transcript** picker (`Terminal first`).
  - **Truth-driven `AlignPrompt` Approval Card:** Floats above the composer when `blocked` (`lines: 0` verbatim screen, one-tap numbered/confirm buttons with `expectedForegroundPid` & `expectedTurn`, text-input mode, and `Terminal >_` escape).
  - **Floating Liquid Glass Single Composer:** Photos/Files attachment upload (`herdr.put` <= 8 MiB), Send / Stop (`interrupt`) orb, Schedule chip, `[ Model · Effort ]` + `[ Mode ]` concentric Liquid Glass sheet (write-gated with `Switch in Terminal` fallback), Context Usage Ring (vermilion >= 80%), `/` Slash Commands & Skills popover (auto-switching TUI-only commands to `[ >_ ]`), and collapsible `/btw` & `/side` side-chat cards.
- **Workspace Inspector, Remote Machines, Push Notifications & Deep Links**:
  - Tap the live `±N` orb (or `⋯ → Workspace Inspector…`) in any session to open the concentric Liquid Glass sheet (`Changes (N)` | `Commits` | `Files`) backed by `scope: "workspace"` (`target: { kind: "herdr", address }`).
  - **Changes**: Staged/unstaged lists, swipe & tap Stage/Unstage, confirmed Discard, 2D-scrolling line-numbered Unified Diff viewer (with binary & truncation notices), docked Commit bar (`Commit` / `Stage All & Commit`), and automatic `±N` dirty badge refresh.
  - **Commits**: Branch + ahead/behind header, one-tap `Push`, commit log, commit detail with one-tap `Copy SHA`, and per-file commit diffs.
  - **Files**: Instant search/filter, directory breadcrumbs with Git dirty indicators, read-only line-numbered file preview, `View Diff` jump, and **`@ Mention`** inserting `@<path> ` directly into the Chat composer.
  - **Settings & Deep Links**: Live `getBridgeInfo` diagnostics (`herdr-core` version, optional `vela daemon` status, connected client count), SSH / `--via` remote machine management (Reconnect, Add, Rename, Remove, and sanitized copyable `hc machine login` / `loginctl enable-linger` hints), optional Bark / Lark push webhooks with `Send Test`, Herdr defaults + per-agent/per-space unmute, 7-day Personal Signing expiry warning banner (`<= 24h`), and end-to-end `vela://terminal/<addr>` deep-link routing directly into `AgentDetailShellView`.
- **Native Remote Screen Control (`0 WKWebView`, BSD `stasel/WebRTC`)**:
  - Quiet native entries in `Inbox` toolbar, `Settings` Host Bridge section, and `Quick Switcher` open full-screen `ScreenLiveView` (`.fullScreenCover`) without adding a 6th tab, with one-tap minimize to a compact floating Liquid Glass Live capsule (`ScreenFloatingPiPBar`) over `VelaRootView`.
  - Connects over `/v1/screen/ws` using `Authorization: Bearer` headers (never URL query tokens), pairs hardware-decoded `AVSampleBufferDisplayLayer` (`ScreenSampleBufferVideoHost`, `WebRTC.xcframework`) with 9-byte big-endian binary JPEG fallback + `frame_ack` backpressure, playout-only `ScreenAudioOut` (`AVAudioEngine` `.playback`, never requests microphone permission), negotiated unordered `motion` DataChannel (id `100`) and ordered `input` DataChannel, Trackpad / Direct Touch dual modes, collapsible `ScreenQuickRow` (sticky `⌘`/`⌥`/`⌃`/`⇧`, `Esc`, `Tab`, `⌘C`/`⌘V`/`⌘Tab`, arrows, and CJK IME bridge), draggable `ScreenWindowOrb` & Window Picker, debounced one-tap `Fit to Phone`, Privacy Screen control, one-shot in-memory Lock/Unlock prompt, and automatic 5 fps background throttling with 30s auto-disconnect.

## Verify

### 1. SwiftPM protocol tests (fast, macOS)

```sh
cd Packages/VelaMobile && swift test
```

### 2. Full iOS Simulator test suite (Metal, brand icons, Paper Press & Pairing UI)

Run from `apps/mobile/` with Xcode 26.6+ and an available iOS 26 simulator listed by `xcrun simctl list devices available`:

```sh
xcodebuild -project Vela.xcodeproj -scheme Vela \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  -parallel-testing-enabled NO test
```

## Localization (`en` + `zh-Hans`)

Vela for iPhone ships native English (`en`) and Simplified Chinese (`zh-Hans`) localization using Apple String Catalogs (`.xcstrings`):

- `Packages/VelaMobile/Sources/VelaUI/Resources/Localizable.xcstrings`: all `VelaUI` views, alerts, accessibility labels, Intelligent UI shell errors, and plural variations, routed through `VelaL10n` (`Bundle.module`) alongside Foundation locale-aware formatters.
- `Vela/Localizable.xcstrings` and `Vela/InfoPlist.xcstrings`: Paper Press onboarding copy and camera usage permission description in the app target (`Bundle.main`).
- **Switching language**: Vela follows iOS HIG by using the system's per-app language setting rather than an in-app picker. Open **Settings → Language** inside Vela (which shows the active language autonym, `English` or `简体中文`) to jump directly to Vela's iOS Settings page (`UIApplication.openSettingsURLString`).

## Install on a physical iPhone (7-day Personal Team)

Vela supports free Apple Personal Team signing (7-day provisioning cycle). **Settings → Personal Signing** reads `embedded.mobileprovision` at launch to show the remaining countdown before expiry.

To build, re-sign, and install onto a paired iPhone in one command:

```sh
./scripts/install-device.sh
```

Pass `--team <TEAM_ID>`, `--bundle-id <BUNDLE_ID>`, `--device <UDID|NAME>`, or `--launch` as needed (run `./scripts/install-device.sh --help` for full options).

## Art and rendering

- [PressMesh.swift](Vela/Stage/PressMesh.swift) constructs the case, dial, mechanical key, cutter, folded plane, and joined paper roll. [PressPose.swift](Vela/Stage/PressPose.swift) shares camera projection between rendering and touch handling.
- [PressMotion.swift](Vela/Stage/PressMotion.swift) drives the timeline; [PressView.swift](Vela/Stage/PressView.swift) coordinates MetalKit, input, sound, and SwiftUI.
- [Press.metal](Vela/Stage/Press.metal) shades the paper roll and torn postcard over [dusk](Vela/Art/dusk.webp), [night](Vela/Art/night.webp), and [dawn](Vela/Art/dawn.webp).
- The Barlow Condensed ExtraBold wordmark is licensed under the [SIL Open Font License](Vela/Art/Barlow-LICENSE.txt). To regenerate the optional mechanical sound cues, run `python3 ArtTools/Sounds.py`.
