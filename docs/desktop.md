# Vela Desktop

Vela Desktop combines **Projects (Local + Lark)** over `vela daemon` with a multi-machine **Herdr client** for AI coding agents over `herdr-core`.

## Download and updates

Choose a `desktop-v…` release on [GitHub Releases](https://github.com/glows777/Vela/releases):

- **macOS (Apple Silicon):** download the `.dmg` bundle and follow [Personal Mac installation](upgrading.md#personal-mac-installation) before opening it. (The macOS `.tar.gz` archive is used by the in-app updater.)
- **Linux (x64):** extract the `linux-x64.tar.gz` archive and run `Vela` from the extracted directory.

Desktop releases are versioned independently of the `@glows777/vela` npm package and ship signed Ed25519 update manifests (`desktop-update.json`). Check for updates from **Vela → Check for Updates…** (macOS), **Help → Check for Updates…** (Linux), or **Settings → About**. See [Updating Desktop](upgrading.md#updating-desktop).

Released macOS and Linux bundles also include the full `vela` CLI. Open **Settings → General → Command line** to install or remove the optional `~/.local/bin/vela` launcher. See [Run the CLI from Desktop](cli.md#run-the-cli-from-desktop).

## Dual-layer architecture

Vela Desktop connects its main process directly to two independent local backends behind one Paper & Ink interface:

- **Projects (`vela daemon`):** Persistent Local Workspace projects and Lark group projects backed by `<VELA_DIR>/vela.db` (SQLite WAL) over `<VELA_DIR>/vela-ipc.sock`.
- **Herdr client (`herdr-core`):** Live local and remote SSH coding agent terminals connected over `herdr-core`'s framed OpenRPC Unix socket.

**GUI `PATH` hydration (macOS & Linux):** When Vela Desktop is launched from macOS Finder/Dock/Spotlight or a Linux desktop launcher with only bare OS system directories on `PATH` (such as `/usr/bin:/bin:/usr/sbin:/sbin`), Desktop hydrates `PATH` once before spawning `vela daemon` so shell commands (`gh`, `bun`, `git`, `rg`, `fd`, etc.) work inside daemon sessions. Hydration runs your login shell once (`$SHELL -lc`, falling back to `os.userInfo().shell`, non-interactive with `stdin`/`stderr` ignored and a 2-second timeout) and orders non-system login-shell directories, then existing standard user install directories (`~/.local/bin`, `~/.bun/bin`, `~/.npm-global/bin`, `~/.volta/bin`, `pnpm`, `/opt/homebrew/bin`, `~/.nvm`, `/usr/local/bin`), ahead of bare system directories; if the login-shell probe fails or times out, existing standard install directories are still prepended ahead of bare system directories. When launched from a terminal, CI, or test harness whose `PATH` already contains non-system directories, Desktop skips the probe and preserves the caller's `PATH` verbatim. In addition, daemon search tools (`find` / `grep`) resolve and cache `fd` / `rg` under `<VELA_DIR>/bin` (respecting `VELA_OFFLINE=1`) just like the CLI.

`herdr-core` is optional. If `herdr-core` is not installed or not running, the sidebar footer shows **Herdr offline** and Projects continue to work normally. Quitting Vela Desktop only closes its socket connection — your `herdr-core` terminals stay alive.

## Projects (Local + Lark)

Projects organize long-running work around either a local folder/repository or an enabled Lark group chat.

- **Coordinator Main Session and Threads drawer:** Each project has one Main coordinator session (its Hub) plus a Threads drawer for spawned worker threads and Lark topics. Use **New Main session…** to start a fresh Main context while keeping earlier Main conversations browsable read-only under **Previous Main conversations**.
- **Multi-engine support:** Run the built-in `vela` engine or your installed `claude-code`, `codex`, or `pi` CLI as the default engine for Main Session or Worker Threads in **Project Settings**. See [Local agents](settings.md#local-agents).
- **Managed Git worktrees and Changes diff:** Worker threads and topics in Git repositories automatically run in isolated managed worktrees. Press `⌘I` (macOS) or `Ctrl+I` (Linux) to open **Inspector → Changes** (and **Branch changes** for managed worktrees) to review diffs in place.
- **Decision and approval cards:** Tool approvals, choices, and `wait_for_input` questions render inline in the conversation and aggregate in **Home → Needs you**.
- **Message actions, Reply quote chip, branching, search, memory, and routines:** Hover or focus any message in a Local project or Thread for compact icon actions and a frosted `⋯` menu (**Copy as Markdown**, **Copy as Plain Text**, **Reply** via a dismissible quote chip above the composer, non-destructive branch **Retry**, **Edit & resend**, **Fork from here**, and **Rewind to here** with one-click Undo). Navigate conversation branches in **Inspector → Branch Tree**, search messages across engines with `⌘K` / `Ctrl+K` (backed by SQLite FTS5), inspect project/global memory and Dream consolidation, and manage scheduled routines.
- **Docker execution environments:** Bind a `vela` project or Lark group to a configured Docker environment in `config.json` to run file, search, and shell tools inside a container. See [Docker execution environment](docker.md).

## Herdr client

When `herdr-core` is running, the **Agents** section in the sidebar and the unified **Home** view turn Vela Desktop into a structured GUI client for AI coding agents across your local machine and remote SSH hosts.

### Multi-machine sidebar, triage, and workspace launcher

- **Machine → Space / Project hierarchy and sorting:** Use the flush-right sort icon button in the **Agents** section header to switch between **By space** (default: local machine first, then remote SSH machines), **By recent** (collapsible **Pinned**, **Today**, **Yesterday**, and **Earlier** groups ordered by latest activity with compact relative timestamps, plus collapsed **Terminals**), **By status** (collapsible **Needs input**, **Working**, **Unread**, and **Idle** groups, plus collapsed **Terminals**), and **By name**. Unselected sidebar agent icons render in calm monochrome and transition to full brand color when selected, while Space `>_ N` terminal chips align flush to the right rail. Background agents without an explicit `herdr.space` label are matched by `cwd` into their project space.
- **Multi-pane tabs, Space actions, and Terminals popover:** Split AI panes in the same tab nest beneath Pane 1 with a compact `[ 1 | 2 ]` tab-pane switcher in the chat topbar. Non-AI processes (dev servers, test runners) and shells stay tucked inside each workspace's inline `>_ N` **Terminals** popover. Right-click any Space row for **New agent…**, **New terminal**, **Rename space…** (via `herdr-app do space.rename`), **Mute / Unmute notifications**, **Copy folder path**, or **Close all in space…**.
- **Non-destructive `Herdr.app` sync:** Vela reads the `herdr-app` layout document read-only and syncs `herdr.seen` unread state and `herdr.pinned` pins bidirectionally. Launching a new agent uses `Herdr.app` (`tab.new` / `space.new`) when available and falls back to `herdr-core` `terminal.run`. Click **Open in Herdr ↗** in any chat topbar or context menu to jump directly to that terminal in `Herdr.app`.
- **Unified Home, New agent dialog, and finished sessions:** **Home** combines Project approvals and Herdr `blocked`/`error` prompts under **Needs you**, lists active/recent projects and agents, and lets you start a Project or Herdr session directly. The **New agent** dialog (`⌘N` / `⇧⌘N`) groups existing local and remote spaces by machine and includes a per-launch **Bypass permissions** toggle (for `claude`, `agy`, and `codex`). Opening a finished terminal via `⌘K` displays a read-only view with exit status, transcript or final screen output, **New agent here**, and **Remove** (`terminal.rm`).
- **Floating alert HUD, notifications, and muting:** When any background Herdr agent (across all five engines) or Vela Project (Local or Lark) completes a turn (`working → done/idle`), requests input (`blocked`), or hits an error, Vela presents a non-activating desktop-level **Floating card** alert HUD in the top-right corner of the active display with the triggering engine's color icon, session title, semantic status pill, a 3–4 line plain-text preview of the latest reply or approval prompt, hover-to-pause countdown bar (`8s` finished / `15s` blocked or error, stacking up to 3 cards), hover `×` dismiss, and click-to-focus session navigation. Switch between **Floating card**, **System notification**, and **Off** (plus **Mute notification sounds**) in **Settings → General**, while keeping **Notify when an agent finishes a turn**, `Herdr.app` frontmost deduplication, and per-agent / per-space mute controls synced between sidebar menus and **Settings → Herdr**. Alerts are suppressed for whichever chat or split-view project panes you are actively viewing in a focused Vela window.

### Supported engines and strict transcript binding

Vela Desktop renders structured GUI conversations for five CLI coding agents:

| Agent | Transcript source | Live streaming | Model / Effort / Mode | `/btw` Side Chat |
| --- | --- | --- | --- | --- |
| **Claude Code** (`claude`) | Session JSONL (local or remote SSH) | Observe-only PTY stream + velocity-paced 60fps reveal | Live Model, Effort, and Mode | Yes |
| **Codex** (`codex`) | Rollout JSONL (`--no-daemon` PID-to-FD binding) | Observe-only PTY stream + velocity-paced 60fps reveal | Live `Default ↔ Plan` Mode; terminal-guided Model/Effort | Yes |
| **`pi`** | Session JSONL (active `parentId` branch) | Observe-only PTY live thinking & prose + 60fps reveal | Live Model and Effort | Yes |
| **Antigravity** (`agy`) | `transcript.jsonl` + on-demand `transcript_full.jsonl` | Observe-only PTY live thinking & prose + 60fps reveal | Live Model, Effort, and Mode | Yes |
| **Vela CLI** (`vela`) | Local `vela daemon` RPC or remote `vela sessions` over `machine.exec` | Live `vela daemon` deltas (local) / throttled remote polling | Live Model and Thinking | Yes |

Binding is **strict**: Vela only binds a terminal to a transcript using explicit session labels, verified PID metadata/locks, or initial CLI session arguments — never by guessing from `cwd` and file timestamps. If an existing terminal cannot be uniquely matched, Vela stays usable in Terminal view (**Terminal first**) and offers a topbar **Bind transcript** picker. Pure shells and non-AI processes open directly in the embedded terminal without a duplicate chat composer.

### Live streaming, activity blocks, and history reading

- **Real-time streaming across all five engines:** For `claude`, `codex`, `pi`, and `agy`, a persistent observe-only PTY stream (`@xterm/headless`) surfaces live prose (and live thinking for `pi` and `agy`) ahead of disk flushes; for local `vela` CLI terminals, Vela streams token deltas directly from `vela daemon`. An incoming-velocity-tracking pacer reveals text smoothly at 60fps with unified collapsible **Thought + Commands** step blocks and instant 0ms snaps on initial load, session switches, upward scrolling, active text selection, hidden windows, and `prefers-reduced-motion`.
- **Message actions and Reply quote chip:** Hover or focus any settled message across all five Herdr engines for inline icons and a `⋯` menu (with full timestamp header, **Copy as Markdown**, **Copy as Plain Text**, **Reply** attaching a dismissible quote chip serialized as a Markdown blockquote on send, **Retry**, and **Edit & resend** with a dismissible composer banner when live and idle). **Rewind in Terminal** switches to interactive Terminal mode and invokes each engine's native rewind UI (`claude` `/rewind`, `codex` `Esc Esc`, `pi` and `vela` `/tree`), and is honestly omitted for `agy` (which has no CLI rewind command).
- **Automatic history pagination and in-chat find:** Scrolling up near the top of a structured transcript automatically loads earlier pages with single-page background prefetching and scroll-anchor stability. Press `⌘F` / `Ctrl+F` inside any Herdr GUI chat to search within the conversation.

### Composer controls, `/btw` Side Chat, and `/` commands

- **Native Model, Reasoning Effort, and Mode pickers:** Switch models, reasoning effort, and execution mode from the Herdr composer toolbar. Every change is write-gated against busy, blocked, or unsent-draft states and falls back to **Switch in Terminal** when an engine requires interactive selection.
- **`/btw` and `/side` Side Chat:** Type `/btw <question>` or `/side <question>` in any supported Herdr agent chat (`claude`, `codex`, `pi`, `agy`, or `vela`) to ask read-only side questions and multi-turn follow-ups in a collapsible card above the composer without interrupting the main session. Copy answers or insert them into the composer with **Add to message**.
- **`/ui` Intelligent UI light hint:** Type `/ui <request>` in Vela Projects or any of the five Herdr engines (`claude`, `codex`, `pi`, `agy`, `vela`) to append a compact single-turn instruction pointing to the `intelligent-ui` skill (when installed) with a self-contained inline `vela-ui` primitive/sandbox fallback contract so fresh installs work immediately without touching cached system prompts or tool schemas. Submitting bare `/ui` shows an inline usage hint without sending.
- **Context Usage Ring:** Displays live context utilization (`113k · 56%`) in the composer toolbar with accent emphasis at 80% and above.
- **Slash commands and Skills:** Type `/` for per-engine commands and discovered local Skills/prompt templates. TUI-only commands (`/login`, `/logout`, `/settings`, `/config`, `/permissions`, `/mcp`, `/doctor`, `/resume`, `/tree`) automatically switch the main stage to interactive **Terminal** mode.
- **Truth-driven `blocked` approval cards:** When an agent reports OSC 7501 `blocked`, Vela reads the current screen (`lines: 0`) and renders the prompt verbatim — with option buttons for numbered/confirmation menus, or an embedded interactive terminal fallback for complex TUI prompts.

### `[ Chat | Terminal ]` mode switch and Right Sidebar (`Artifacts`, `Files`, `Changes`, `Commits`)

- **Topbar `[ Chat | Terminal ]` mode (`⌘J` / `Ctrl+J`):** For live structured Herdr agents, switch the main stage freely between GUI **Chat** and full-stage interactive **Terminal** (`@xterm/xterm`). Terminal mode hosts a Space **Terminals** sub-tab strip (`Agent PTY | workspace shells | +`) while keeping the right sidebar open side by side. Pure shells and unbound terminals stay in Terminal mode without a duplicate chat composer.
- **Default terminal detection, appearance inheritance, and embedded terminal shortcuts:** In **Settings → General → Terminal**, choose **Default terminal app** (**Auto** detects your macOS LaunchServices / `$TERM_PROGRAM` or Linux `$TERMINAL` / `xdg-terminal-exec` default across Kaku, Ghostty, iTerm2, WezTerm, Warp, Kitty, Alacritty, and Terminal.app) and **Built-in terminal appearance** (**Match default terminal** by default, or **Match Vela theme** for a curated 16-color Paper & Ink palette). When matching your default terminal, Vela statically reads your terminal config read-only (never executing Lua or shell code) to inherit Light/Dark palettes, font family (appending `Symbols Nerd Font Mono` + Vela's monospace fallback for Starship/Powerline icons), font size, line height, cursor style/blink, bounded scrollback (`1,000–50,000`), and granular macOS Left/Right Option-as-Meta (`⌥<key>`, `⌥←`/`⌥→`/`⌥⌫` while preserving symbol composition on the non-Meta Option key). Inside the embedded terminal, `⌘K` clears screen and scrollback without triggering Vela's global Command Palette, `⌘F` (macOS) / `Ctrl+Shift+F` (Linux) opens an embedded terminal find bar (`Enter`/`Shift+Enter`, `Esc` returns focus), `⌘←`/`⌘→`/`⌘⌫` perform line navigation/kill, and `⌘+Click` (macOS) / `Ctrl+Click` (Linux) opens `http:`/`https:` links in your browser. Use **Open folder in \<Terminal\>** from Project cards/settings, Herdr topbar `⋯`, and local Herdr Space menus to launch your chosen external terminal in that folder.
- **Workspace Inspector right sidebar (Herdr + Projects):** Access **Artifacts** (shown in the Herdr topbar with live count once the session has artifacts), **Files**, **Changes** (with live dirty count), and **Commits** directly from the Herdr topbar icons (with **Open in Herdr** and **Copy terminal address** in `⋯`), or from the Projects **Inspector** (`⌘I` / `Ctrl+I`: **Overview**, **Artifacts**, **Changes**, **Commits**, **Files**, and **Branch Tree**):
  - **Artifacts:** Inspect inline HTML/SVG/JSX/TSX prototypes, Mermaid diagrams, previewable workspace deliverables, shared Open Artifacts documents, and interactive MCP Apps in one full-bleed stage (see [Artifacts and inline diagrams](#artifacts-and-inline-diagrams) below).
  - **Changes:** Review staged and unstaged local or remote Git changes, inspect line-numbered unified diffs, stage/unstage or confirm-discard individual files, and commit directly from the docked commit box (with a **Working / Branch** scope switch for Project worktrees).
  - **Commits:** Browse branch commit history, ahead/behind status, per-commit changed files and diffs, copy commit SHAs, and push unpushed commits.
  - **Files:** Browse and filter the workspace tree (local or remote over `herdr-core`) with Git dirty badges, **`[Preview | Code]`** rich previews (Markdown with live inline Mermaid diagrams, standalone `.mmd` diagrams, sandboxed HTML/SVG, raster images, and PDFs across both local and remote workspaces), syntax-highlighted source code, **View diff** jumps, and **`@ Mention`** insertion straight into the chat composer.
- **Adaptive width and sizing:** Drag the right sidebar from `280px` up to ~80% of wide viewports (double-click the divider to reset to `448px`), or click **Expand / Restore split view**. All three panels automatically switch from stacked vertical layout (`< 580px`) to side-by-side left-right split (`≥ 580px` or maximized). The left sidebar also resizes smoothly from `180px` to `420px` (default `240px`).

### Artifacts and inline diagrams

Vela Desktop renders interactive artifacts and diagrams natively across all five Herdr engines (`claude`, `codex`, `pi`, `agy`, and `vela`) and Vela Projects:

- **Inline Mermaid diagrams:** Fenced `mermaid` / `mmd` blocks render directly inside chat prose and Markdown previews with live Light/Dark Paper & Ink theming, strict SVG sanitization (`securityLevel: 'strict'`, allowlisted `href` targets, no `<script>` / `<foreignObject>` / SMIL animation tags), and hover-only **`Diagram | Code | Open`** controls.
- **Standalone Artifact cards:** Substantial inline `html`, `svg`, `jsx`, and `tsx` blocks, previewable workspace deliverables created or edited by agent tools (`.html`, `.htm`, `.svg`, `.pdf`, `.mmd`, raster images, and Antigravity `brain/<id>/*.md`), session-linked Open Artifacts documents, and MCP App tool results (`_meta.ui`) appear as compact standalone cards in the conversation with automatic cross-turn version badges (`v2`, `v3`, …).
- **Unified Artifacts stage:** Clicking any card (or **Artifacts N** in the Herdr topbar / **Inspector → Artifacts** in Projects) opens the single-header stage with an artifact title switcher popover, **`[Preview | Code]`** toggle (for source-backed artifacts), **`Comment`** element-picking mode (on HTML and live React/JSX previews, anchoring a warm-paper note that sends targeted feedback directly to the active chat or saves it to the composer draft if the session cannot send immediately), progressive-disclosure runtime error capture with **`Fix in chat`**, and a **`⋯`** overflow menu:
  - **Live offline JSX/TSX previews:** Inline `jsx` and `tsx` code blocks open directly in live offline React 19 preview inside the Artifacts stage (see [Artifacts preview runtime](#artifacts-preview-runtime) below), while source `.jsx`/`.tsx` files in **Files** continue opening in **Code** first.
  - **Shared interactive documents & MCP Apps:** Connected Open Artifacts documents embed full-bleed with synced Vela Light/Dark themes, shell comment delivery, **Open in browser**, and automatic turn-time selection context prepended to user messages; MCP App results render inside `<McpAppFrame />` with theme sync, inline non-readOnly tool confirmation banners, and `ui/message` chat delivery (hiding inapplicable Code / External network / Pop-out controls).
  - **Pop out window:** Opens HTML, JSX/TSX, SVG, image, or PDF artifacts in a hardened secondary Electron window (zero preload, navigation denied) with an owned token lifetime so it stays open when you close the side drawer or switch tabs, and auto-closes when the session closes or the app quits.
  - **External network (`Blocked` / `Allowed`):** External network requests inside HTML and JSX/TSX artifact previews are blocked by default (`connect-src 'none'`) and can be explicitly enabled per artifact from the overflow menu.
  - **Reload, Copy source, and Open in browser:** Reload re-fetches framed previews, embeds, and workspace text/Markdown/Mermaid source from disk or remote Herdr; **Open in browser** opens shared document URLs or exports an allowlisted temp preview file cleaned up on exit.
  - **Settings → Artifacts:** Inspect local shared artifact service status and synced artifact counts, start the bundled Open Artifacts runtime on demand with **Start service**, manually **Reconnect** (explicit start failures surface actionable errors, and **Start service** is hidden if no runtime is available), and optionally install, update, or remove agent integrations (**Vela** skill in `~/.vela/skills/open-artifacts`, **Claude Code**, **Codex**, **Antigravity**, and **Pi** plugins) on explicit click — nothing is ever installed automatically. HTML/JSX/embed iframes never grant `allow-downloads` (preventing drive-by downloads).

### Intelligent UI

Fenced `vela-ui` blocks render inline as calm, frameless native Vela interactive views across Vela Projects and all five Herdr engines (`claude`, `codex`, `pi`, `agy`, and `vela`) without relaxing Electron's main-window CSP:

- **Isolated sandbox & live streaming:** Each `vela-ui` block is compiled in the Electron main process (`sucrase` with streaming tag auto-closing and Last-Known-Good latching) and evaluated inside a dedicated QuickJS-NG WASM worker (`16 MiB` memory cap, `30 ms` CPU interrupt limit, zero network/DOM access, with one-time WASM JIT warmup so the first non-trivial block renders without cold-start false timeouts). Local `useState` edits (such as dragging a slider mid-stream) stay locked across streaming updates and live-preview commits with zero snap-back and smooth `0fr → 1fr` reveal (`0ms` on history, session switches, and `prefers-reduced-motion`).
- **Cross-engine `intelligent-ui` skill & `/ui` composer shortcut:** The canonical cross-engine skill (`examples/skills/intelligent-ui/SKILL.md`) documents the 19 native primitives (including the reactive `<Markdown>` prose primitive, which renders sandboxed Markdown without raw HTML, images, or non-`http(s)` links and is capped at 8 KiB per node), controlled `<Svg>` semantic color allowlist, user-gesture actions, taste rules, and verified examples with zero changes to `packages/vela`'s static system prompt or default tools. Desktop never auto-installs skills on startup; to enable automatic skill discovery across engines, copy or symlink `examples/skills/intelligent-ui/SKILL.md` into `~/.agents/skills/intelligent-ui/SKILL.md` (or `~/.vela/skills/intelligent-ui/SKILL.md`, plus engine skill directories if needed). Even without the skill installed, typing `/ui <request>` in Projects or Herdr appends a compact single-turn fallback contract strictly to the outgoing user message (and bare `/ui` shows an inline hint).
- **Direct chat actions & hover `UI | Code` toggle:** Explicit user clicks can invoke `sendToAgent(text)` (sending directly to the active Project session or live Herdr terminal) and `copyText(text)` with quiet in-place micro feedback (`Sent`, `Copied`). Hovering or focusing a block reveals a top-right **`UI | Code`** toggle that preserves sandbox state across round-trips.
- **Calm fallback & read-only isolation:** Interrupted loops or runtime errors render a jargon-free fallback card with **`View code`** and **`Fix in chat`** (omitted when sending is unavailable). Archived sessions, finished or non-GUI terminals, Lark group chat, and read-only **Artifacts** / **Files** Markdown previews gate `sendToAgent` to read-only mode. Set `VELA_INTELLIGENT_UI=off` (or `disabled` / `0`) to fall back cleanly to standard syntax-highlighted code blocks.

### Socket discovery and remote machine management

Vela Desktop discovers `herdr-core` using the standard socket order (plus `VELA_HERDR_SOCKET` for overrides or `VELA_HERDR_SOCKET=off` to disable). When launched from macOS Finder/Spotlight without explicit socket environment variables and the default socket is absent, Vela falls back once (non-blocking) to your login shell's `HC_SOCKET`, `HC_SESSION`, and `XDG_*` variables:

1. `VELA_HERDR_SOCKET` (override path, or `off` / `disabled` / `0`)
2. `HC_SOCKET`
3. `socket` in `~/.config/herdr-core/config.toml` (respecting `XDG_CONFIG_HOME`)
4. `$XDG_RUNTIME_DIR/herdr-core/<session>.sock`
5. `/run/user/<uid>/herdr-core/<session>.sock`
6. `${XDG_STATE_HOME:-~/.local/state}/herdr-core/<session>/<session>.sock`

Open **Settings → Herdr** to inspect connection status and socket path, add, rename, remove, or reconnect remote SSH / `--via` machines (with copyable `hc machine login` and Linux `loginctl enable-linger` diagnostics when needed), toggle turn-completion alerts and **Bypass permissions by default**, and manage muted agents and spaces.

### Mobile Host Bridge (`Settings › Mobile` & Headless CLI)

Pair Vela for iPhone over private Tailscale HTTPS directly inside Vela Desktop or via the standalone headless CLI — both share the same `~/.vela/mobile-bridge.json` (mode `0600`) credentials, Bearer authentication, and wire protocol:

- **Embedded inside Vela Desktop (`Settings › Mobile`):** opt-in (`mobileBridgeEnabled`, off by default so existing installs never auto-bind a port). Enabling Mobile Bridge runs the Node `http` + `ws` bridge on `127.0.0.1:4747` inside the Electron main process, sharing Desktop's live `HerdrRuntime` and Workspace Inspector (using negative client IDs to isolate mobile sessions from Electron renderer windows) while keeping `HerdrRuntime` active when Desktop windows are closed to the macOS menu bar.
- **One-click private Tailscale HTTPS & QR pairing:** click **Enable Tailscale HTTPS** in **Settings → Mobile** to run `tailscale serve --bg --https=8443 http://127.0.0.1:4747` (strictly private Tailnet-only — never public Funnel and never modifying port `443`), verify the active `https://*.ts.net:8443` URL, and render a scannable SVG QR code, copyable `vela://pair?...` URI, collapsible manual URL/token details, and two-step **Rotate token** (immediately disconnecting stale clients with close code `4001`). If another bridge process already holds `127.0.0.1:4747`, Desktop reports the conflict cleanly without crashing and recovers via **Refresh**.
- **Optional Bark & Lark push notifications:** configure Bark (`vela://terminal/<encodedAddress>` deep links) and Lark custom bot webhooks (including optional HMAC-SHA256 signing secrets stored in `~/.vela/mobile-bridge.json`, never echoed back in plaintext and preserved across unrelated edits unless explicitly cleared) with inline **Test** buttons in **Settings → Mobile** or over the `bridge` RPC scope. Alerts suppress duplicates when `Herdr.app` is frontmost or a connected client is actively focusing that terminal.
- **Intelligent UI host compilation (`scope: 'ui'`):** the Mobile Bridge exposes `ui.compile` (`{ method: 'compile', source, streaming?, includeRuntime? }`) backed by Desktop's offline streaming JSX/TS compiler with a bounded 256-entry SHA-256 LRU cache and optional canonical Hooks/VNode runtime bootstrap, allowing Vela for iPhone to render inline `vela-ui` blocks natively with Apple `JavaScriptCore` and 19 SwiftUI / Swift Charts primitives (zero `WKWebView`, zero client-side TS/JSX compiler).
- **Standalone headless CLI (optional, without Desktop open):**
  - **Start:** `bun run --cwd apps/desktop bridge [--host 127.0.0.1|tailscale] [--port 4747]` (enforces a strict bind-host allowlist of `127.0.0.1`, `localhost`, `::1`, `tailscale`, or a Tailscale `100.64.0.0/10` IPv4 address, refusing `0.0.0.0`, `::`, LAN, and public addresses, and probes `<VELA_DIR>/vela-ipc.sock` read-only with `autoStart: false`).
  - **Pair and rotate from terminal:** `bun run --cwd apps/desktop bridge:pair [--host 127.0.0.1|tailscale] [--port 4747] [--url <https://...>] [--rotate]` prints an ASCII QR code and `vela://pair?...` URI.
  - **Keep running on macOS:** `bun run --cwd apps/desktop bridge:launchd --print` prints a `LaunchAgent` plist (`si.velab.vela-bridge`); pass `--install --load` to install under `~/Library/LaunchAgents/` (or `--uninstall` to remove it).

## Artifacts preview runtime

Vela Desktop serves interactive previews inside an isolated `vela-artifact://<token>/` custom protocol sandbox (128-bit random origin per preview, offline `connect-src 'none'` by default, uniform strict CSP up to 8 MiB per asset, zero preload/`window.vela` access, and subframe navigation confined to the active preview origin):

- **Offline React / JSX / TSX runtime:** Standalone inline `jsx`/`tsx` blocks and workspace `.jsx`/`.tsx` files (local or remote over `herdr-core`) are transpiled to browser ESM in the Electron main process using `sucrase` with React 19's automatic production JSX runtime — no `unsafe-eval`, WASM, or external CDN fetches.
- **Component export convention:** Export a React component as `export default` (function, class, `React.memo`, `React.forwardRef`, `React.lazy`, or a React element), a named `App` export, or a named component export; modules that mount into `#root` directly are also supported.
- **Supported offline imports:** Bare specifiers resolve offline through the bundled import map strictly to `react`, `react/jsx-runtime`, `react/jsx-dev-runtime`, `react-dom`, `react-dom/client`, and `lucide-react` (sharing one React 19 singleton under `/_vendor/*.js`). Unbundled bare npm specifiers are not fetched over the network.
- **Workspace relative modules and errors:** Workspace `.jsx`/`.tsx` previews can import relative `.tsx`, `.jsx`, `.ts`, `.js`, `.css`, and static assets within the workspace root (enforcing symlink confinement, `.git` exclusion, and the 8 MiB asset limit). Compile errors and React render errors render an inline error card and report details to the host preview bridge.

### Shared Open Artifacts daemon bridge (bundled on demand)

Vela Desktop bundles the self-contained Apache-2.0 `@openartifactsai/cli` runtime (`Resources/open-artifacts`, `update: 'bundled'`) alongside `@openartifactsai/harness-kit`. Startup remains non-blocking (`autoStart: false` by default): if a local `open-artifacts` daemon is already running, Vela connects automatically; otherwise, clicking **Start service** in **Settings → Artifacts** starts the bundled daemon on demand (copying it cleanly into `~/.agents/open-artifacts/runtime/<version>/` so app updates never collide with a running daemon):

- **Environment isolation:** Set `VELA_OPEN_ARTIFACTS=off` (or `disabled` / `0`) to disable daemon discovery and starting completely.
- **Honest status & errors:** `Settings → Artifacts` reports whether a startable runtime is available (`canStart`), hides **Start service** when none is installed, and surfaces explicit error messages instead of silently reverting to `Not running` when starting fails.
- **Packaged Electron embedding & security:** Views open via ticketed loopback `embedUrl` (`mode: 'view'`, `remote: 'ask'`) validated against the daemon's `embedOrigins()` allowlist with fail-closed remote-origin handling, relaying theme/toolbar shell events and commands over the main-process WebSocket. Electron `will-frame-navigate` authorizes nested Open Artifacts type/frame sandbox subframes (`*.type.localhost:<daemonPort>`, `*.frame.localhost:<daemonPort>`, and live `embedOrigins()`) strictly inside connected Open Artifacts Shell frames while keeping `vela-artifact://` isolated from loopback and external origins.
- **Session discovery, wake & turn context:** Attached local Vela Project sessions (`vela:<sessionId>`, which automatically expose `OPEN_ARTIFACTS_HARNESS=vela` and `OPEN_ARTIFACTS_SESSION=vela:<sessionId>` to local shell commands) and live local Herdr terminals (`claude`, `codex`, `agy`, `pi`, and `vela`, excluding remote SSH hosts) match Open Artifacts strictly by native `(ownerHarness, session)` identity — never via ancestor-directory prefix matching — showing unowned artifacts only when the current session explicitly references them. A lazy per-engine native Session Broker (`caps.wake.resume: false`, never hijacking external standalone terminals outside Vela) delivers live **Comment → Send to agent** wakes directly to the owning terminal or Project session (with Ask-pane `comment_summon` deduplication), suppresses internal Open Artifacts sub-files (such as `project/slides/*.html`) from duplicate workspace cards, and supplies active selection context (`getContext`) at turn time without modifying Vela's system prompt or default tools.

### MCP Apps (SEP-1865) host bridge

Vela preserves validated SEP-1865 `_meta.ui` metadata on MCP tool results (`ui://` resource URI, declared CSP, visibility, and border preference) without changing model-facing text, default tools, or Prompt Cache prefixes (`visibility: ["app"]` tools stay hidden from the model):

- **Server-authoritative sandbox & CSP:** Desktop fetches `ui://` HTML resources (`text/html;profile=mcp-app` or `text/html`, capped at 4 MiB) lazily through `McpPool` (enforcing read-only project trust checks before reading `.vela/config.json`) and serves them under an isolated `vela-artifact://<token>/index.html` origin with no Vela bridge script injection. CSP origins come exclusively from authoritative MCP server metadata (`https:` non-loopback origins only by default; wildcards, insecure schemes, and `script-src` widening are rejected; `setNetwork` overrides and pop-out cloning are refused on MCP App tokens).
- **Fail-closed `AppBridge` & tool confirmation:** `<McpAppFrame />` mounts `<iframe sandbox="allow-scripts allow-same-origin allow-forms">` (no `allow-downloads`) wired to `ext-apps` `AppBridge` + `PostMessageTransport` with strict `eventSource` verification, live Light/Dark theme sync, `ui/message` chat forwarding, and `ui/open-link` URL filtering. Server `tools/call` requests from an MCP App auto-allow only tools advertising `readOnlyHint: true`, reject `visibility: ["model"]` tools, and require explicit host/user confirmation (`approved: true`) for all other tools.

## Appearance, themes, and scaling

Click the **Appearance** button beside **Settings** in the sidebar footer (or open **Settings → General → Appearance**):

- **Color mode:** System, Light, Dark, or High contrast.
- **Five Light/Dark palettes:** **Mono** (Black & white, default), **Vela** (Paper & ink), **Linen**, **Pacific**, and **Dusk**.
- **Custom OKLCH accent color:** Pick a curated swatch or custom color with automatic WCAG AA (≥ 4.5:1) contrast enforcement, synced live across the window canvas and embedded terminals.
- **Text size and zoom:** Choose **Small (12px)**, **Default (14px)**, **Large (16px)**, or **Extra large (18px)** to scale prose, thinking blocks, tool outputs, `<hc>` sub-agent cards, and embedded terminals together. Window zoom (`⌘=` / `⌘-` / `⌘0`) persists across restarts.
- **Display language (`Settings → General → Language`):** Choose **System** (default), **English**, or **简体中文**. System mode follows your OS preferred languages (Simplified Chinese tags such as `zh-CN`, `zh-SG`, and `zh-Hans*` resolve to **简体中文**; other locales fall back to **English**). Switching languages applies immediately without restarting across all Vela Desktop surfaces (native menus, tray, dialogs, notifications, navigation, chat, Herdr, inspector, artifacts, Projects, Memory, Routines, first-run setup, and all nine Settings panes) and updates `<html lang>` for CJK typography.

## Keyboard shortcuts

| Shortcut (macOS / Linux) | Scope | Action |
| --- | --- | --- |
| `⌘K` / `Ctrl+K` | Global (outside terminal) | Command palette, agent/project switcher, agent cycling (`Next`/`Previous agent`), and FTS5 message search |
| `⌘K` | Focused terminal (macOS) | Clear terminal screen and scrollback without opening the Command Palette |
| `⌘N` / `Ctrl+N` | Global | Start a new agent or item |
| `⌘F` / `Ctrl+F` | Active chat | Find within the current Project or Herdr conversation |
| `⌘F` / `Ctrl+Shift+F` | Focused terminal | Find within the embedded terminal buffer (`Enter` / `Shift+Enter`, `Esc` returns focus) |
| `⌥⌘]` / `Alt+Ctrl+]` | Global (Herdr) | Jump to the next Herdr agent needing input |
| `⌘I` / `Ctrl+I` | Projects | Toggle Inspector (**Overview**, **Artifacts**, **Changes**, **Commits**, **Files**, and **Branch Tree**) |
| `⌘J` / `Ctrl+J` | Herdr chats | Toggle main-stage **Chat ↔ Terminal** mode (with Space Terminals sub-tabs) |
| `⇧⌘M` / `Ctrl+Shift+M` | Herdr chats | Open Model picker |
| `⇧⌘T` / `Ctrl+Shift+T` | Herdr chats | Open Reasoning Effort picker |
| `⇧⌘A` / `Ctrl+Shift+A` | Herdr chats | Open Mode picker |
| `⇧Tab` | Empty Herdr composer | Cycle live execution Mode |
| `⇧⌘N` / `Ctrl+Shift+N` | Herdr chats | Open **New agent** prefilled with the active machine, space, and folder |
| `⌘=` / `⌘-` / `⌘0` · `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Global | Zoom in, zoom out, or reset zoom |

## Security and isolation

- **Projects** follow the host and Docker boundaries described in [Security](security.md) and [Docker execution environment](docker.md).
- **Herdr client** connects to your existing `herdr-core` daemon and runs with the host permissions of the local or remote user executing those coding agents. **Bypass permissions by default** is enabled in **Settings → Herdr** (with a per-launch toggle in **New agent**), passing `--dangerously-skip-permissions` to Claude Code and Antigravity (`agy`) and `--dangerously-bypass-approvals-and-sandbox` to Codex when launched from Vela — turn it off in **Settings → Herdr** if you want interactive permission prompts by default. Transcript file paths are resolved and allowlisted strictly in the Electron main process (never supplied directly by the renderer), and Vela never opens `agy`'s internal `conversations/*.db` files.
- **Artifacts sandbox & pop-out isolation:** Framed HTML, SVG, image, and PDF previews run on per-artifact cryptographic `vela-artifact://<token>/` origins (isolated from the host renderer, zero `window.vela` bridge, `allow-downloads` forbidden, external network blocked by default unless explicitly toggled on per artifact), and pop-out `BrowserWindow` instances run with `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, zero preload, denied navigations/popups, and exclusion from main-window IPC broadcasts (`filterMainWindows`).
- **Mobile Host Bridge** (embedded in Electron main or standalone CLI) exposes `/v1/health` and `/v1/ws` strictly with constant-time 256-bit Bearer authentication (`~/.vela/mobile-bridge.json`, mode `0600`), rejects wildcard, LAN, and public bind hosts, and configures Tailscale Serve exclusively on private Tailnet port `:8443` (never public Funnel, never modifying port `443`).
