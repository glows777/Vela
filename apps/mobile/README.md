# Vela for iPhone

<img src="Preview/Welcome.jpg" width="232" align="right" alt="Vela at sunset on a strip of paper emerging from the red 3D printer">

Vela for iPhone is a native **iOS 26.0+** Swift 6 / SwiftUI client for your Vela Host Bridge over Tailscale. It combines the 3D Metal **Paper Press** onboarding with a **Mono + Liquid Glass** workspace, real 5-engine brand vector icons (`claude`, `codex`, `pi`, `agy`, `vela`), Keychain-backed QR/URL pairing, and a local SwiftPM package architecture (`Packages/VelaMobile`).

## Architecture

- **[Vela.xcodeproj](Vela.xcodeproj)**: Thin iOS 26+ app shell containing `VelaApp.swift`, `Welcome.swift`, the 3D Metal Paper Press (`Vela/Stage/*`), fonts, sounds, artwork, `Info.plist`, and Xcode unit/UI tests.
- **[Packages/VelaMobile](Packages/VelaMobile)**: Local SwiftPM package (`swift-tools-version: 6.2`, Swift 6 strict concurrency):
  - `VelaProtocol`: Dependency-free `Codable` + `Sendable` wire models aligned with `apps/desktop/src/shared/{herdr,herdr-machines,herdr-model,workspace-inspector,bridge}.ts`, Desktop sidebar/grouping/multi-pane/sort/RPC parity (`HerdrSidebarTypes`, `HerdrTerminalClassifier`, `HerdrSidebarQueries`, `HerdrSidebarModel`, `HerdrSidebarSortAndSpaces`, `HerdrRPCModels`, `HerdrMachineSettingsModels`, `HerdrTurnMerger`, `HerdrChatTransforms`, `WorkspaceInspectorModels`, `WorkspaceInspectorRPC`), binary PTY frame codec (`PTYFrameCodec`), `vela://pair` & `vela://terminal` deep-link parser (`VelaDeepLink`), WebSocket + `/v1/health` client (`BridgeClient`), `KeychainCredentialStore`, and `ProvisioningExpiryReader`.
  - `VelaUI`: Mono Light / OLED Dark theme & iOS 26 Liquid Glass helpers, 5-engine brand vector shapes (`EngineIcon`), Pack A status marks (`VelaStatusMark`), camera QR scanner (`QRScannerView`), Tailscale Bridge pairing (`PairingView`), floating Liquid Glass root shell (`VelaRootView`, `InboxTabView`, `AgentsTabView`, `QuickSwitcherView`, `SettingsTabView`, `SettingsMachineSheets`, `SettingsNotificationsView`, `NewAgentSheet`, `AgentDetailShellView`), structured Chat (`ChatStageView`, `ChatStageController`, `VelaMarkdownView`, `ChatApprovalCardView`, `ChatModelSheetView`, `ChatSideCardView`, `ChatComposerView`), concentric Workspace Inspector (`WorkspaceInspectorSheetView`, `WorkspaceInspectorController`, `WorkspaceDiffAndPreviewViews`), and interactive native `SwiftTerm` (`1.18.0`, `.iOS`-only) terminal (`SwiftTermTerminalView`, `TerminalStageView`).
  - `VelaMobileTests`: Fast macOS Swift Testing suite covering wire decoding, binary PTY framing, Desktop sidebar/grouping/sort parity, deep links, provisioning profile expiry parsing, and credential storage.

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

## Inbox, Agents, Quick Switcher & Interactive Terminal

- **Inbox**: Shows vermilion **Needs You** approval/error cards (capped at 2 visible with an expand toggle) above **Active & Recent** agents with real 5-engine brand icons (`claude`, `codex`, `pi`, `agy`, `vela`), Pack A live status marks (`thinking`, `working`, `blocked`, `done`), relative timestamps, and a top-left `N hosts · M live` status pill.
- **Agents**: Mirrors Vela Desktop's `Machine → Space / Project` hierarchy with **By space / By recent / By status / By name** sorting, L-nested multi-pane tabs (`P1`/`P2`), collapsible `>_ N` workspace terminals (processes sorted before shells), and long-press actions (Rename, Pin/Unpin, Mark Unread, Interrupt, New Agent Here, Kill with dependent-child warning, Remove).
- **Quick Switcher**: Detached iOS 26 `Search` tab filtering across live and finished sessions with swipe/context **New Agent Here** and **Remove** actions.
- **New Agent Sheet**: Concentric Liquid Glass modal with 5 real engine icons + `Terminal` (`zsh`), grouped Machine/Space selector, **Bypass permissions** toggle (default ON for `claude`, `codex`, `agy`), and optional session name & initial prompt.
- **Interactive Native Terminal (`SwiftTerm`)**:
  - Live framed `herdr.attach` (`resumed: true`, unfocused) over binary `0x01`/`0x02` PTY frames with CREDIT `ack` flow control and loud error surfacing on failed writes.
  - **Space Terminals strip**: Switch between the agent PTY and sibling workspace shells or tap `+` to spawn a new `zsh` shell in the same space.
  - **`[80c | Fit]` grid protection**: Default `80c` mode preserves the exact remote `(cols, rows)` emulator grid with smooth 2D scrolling across viewport and keyboard-height changes so mobile viewing never squishes Desktop `Herdr.app` terminals; `Fit` resizes only when explicitly toggled and focused.
  - **Mobile accessory key bar**: Single-row `Esc`, `Tab`, sticky `Ctrl`, arrow keys, `^C`, and `↵` (`Return`) alongside `[80c | Fit]`, plus immediate non-cancelled `herdr.detach` and `setActiveTerminal(nil)` cleanup when leaving or backgrounding.
- **Structured Chat, Approvals, Model Control & `/btw` Side Chat**:
  - Full-bleed native Markdown powered by `Textual` (`0.5.0`, MIT, `.iOS`-only) with 4 `ChatTextSize` stops (`12/14/16/18pt`), math support, text selection, and copyable syntax code cards.
  - Consecutive assistant step merging into flat collapsible **Thought + Commands** rollups, live `HerdrLivePreview` streaming surface, automatic upward-scroll `loadEarlierTranscript`, `<hc from="...">` sub-agent jump cards, in-chat Find (`⋯ → Find`), and manual **Bind Transcript** picker (`Terminal first`).
  - Truth-driven `blocked` **Approval Card** above the composer (`lines: 0` verbatim screen, one-tap numbered/confirm buttons with `expectedForegroundPid` & `expectedTurn`, text-input mode, and `Terminal >_` escape).
  - Floating Liquid Glass **Single Composer** with Photos/Files attachment upload (`herdr.put` <= 8 MiB), Send / Stop (`interrupt`) orb, `[ Model · Effort ]` + `[ Mode ]` concentric Liquid Glass sheet (write-gated with `Switch in Terminal` fallback), Context Usage Ring (vermilion >= 80%), `/` Slash Commands & Skills popover (auto-switching TUI-only commands to `[ >_ ]`), and collapsible `/btw` & `/side` side-chat cards.
- **Workspace Inspector, Remote Machines, Push Notifications & Deep Links**:
  - Tap the live `±N` orb (or `⋯ → Workspace Inspector…`) in any session to open the concentric Liquid Glass sheet (`Changes (N)` | `Commits` | `Files`) backed by `scope: "workspace"` (`target: { kind: "herdr", address }`).
  - **Changes**: Staged/unstaged lists, swipe & tap Stage/Unstage, confirmed Discard, 2D-scrolling line-numbered Unified Diff viewer (with binary & truncation notices), docked Commit bar (`Commit` / `Stage All & Commit`), and automatic `±N` dirty badge refresh.
  - **Commits**: Branch + ahead/behind header, one-tap `Push`, commit log, commit detail with one-tap `Copy SHA`, and per-file commit diffs.
  - **Files**: Instant search/filter, directory breadcrumbs with Git dirty indicators, read-only line-numbered file preview, `View Diff` jump, and **`@ Mention`** inserting `@<path> ` directly into the Chat composer.
  - **Settings & Deep Links**: Live `getBridgeInfo` diagnostics (`herdr-core` version, Vela Daemon status, connected client count), SSH / `--via` remote machine management (Reconnect, Add, Rename, Remove, and sanitized copyable `hc machine login` / `loginctl enable-linger` hints), optional Bark / Lark push webhooks with `Send Test`, Herdr defaults + per-agent/per-space unmute, 7-day Personal Signing expiry warning banner (`<= 24h`), and end-to-end `vela://terminal/<addr>` deep-link routing directly into `AgentDetailShellView`.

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
