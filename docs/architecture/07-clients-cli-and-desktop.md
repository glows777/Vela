# 07. Clients: CLI & Desktop

## 1. Problem & Design Goal

Users interact with Vela through two primary local clients — a fast terminal TUI (`vela`) and an Electron Desktop workbench (`Vela.app`) — plus headless print/JSON modes for scripting.

Both clients must remain **strictly thin**:
- They never open `vela.db` directly; every read, write, and live stream flows over the resident daemon's JSON-RPC socket (`DAEMON_PROTOCOL_VERSION = 7`).
- The CLI stays fast, `pi`-aligned, and safe against daemon restarts (preserving unsent drafts and replaying missed events via `afterSeq`).
- The Desktop app feels indistinguishable from a native macOS app (true vibrancy, system typography, zero `cursor: pointer`, keyboard-first) while unifying `Projects` (Main Session + `ThreadsDrawer` for both Local and Lark) and workspace-grouped standalone `Sessions`.

---

## 2. Design Choices & Trade-offs

| Choice | What Vela Does | Why (and What Was Rejected) |
|---|---|---|
| **NDJSON over local UNIX socket / named pipe** | `DAEMON_PROTOCOL_VERSION = 7`, `128 MiB` max frame, `256 MiB` per-client buffer cap, `{ __velaBytes: base64 }` for `Uint8Array`. | Zero HTTP/TLS/port-conflict overhead locally, OS-enforced UID socket ownership (`0700` dir + `assertSocketOwnership`), and fast bidirectional push (`event`, `delta`, `channel_event`). |
| **CLI sessions are standalone (`projectId = null`, `kind = 'chat'`)** | Running `vela` in any folder creates a workspace session without creating a `Project`; CLI flags/env pass via per-client `sessions.configure()`. | Keeps the Project sidebar clean and ensures temporary CLI env vars never overwrite `config.json` or `vela.db`. |
| **Desktop main process statically barred from `createRuntime()`** | `apps/desktop/scripts/check.ts` bans `createRuntime` in `src/main/` (except `src/main/testing/`) and forbids exposing raw `ipcRenderer`. | Guarantees Desktop and CLI always see the exact same live daemon state and keeps Renderer sandboxed (`contextIsolation: true`, `sandbox: true`, strict CSP). |
| **Native macOS materials & AppKit conventions** | `vibrancy: 'sidebar'`, `nativeTheme.themeSource` sync, `52px` flush titlebar, system font hierarchy, grouped inset lists, zero `cursor: pointer`. | Eliminates "Electron web-app feel" while preserving Vela's warm paper/evergreen/vermilion brand palette (`--vela-*` tokens). |
| **Unified `ThreadsDrawer` for both Local & Lark Projects** | Both Local and Lark projects use the same 3-column layout (Sidebar + Main Session + right `ThreadsDrawer`). | Removed legacy Lark-only `SessionPanel` duplication and gives one mental model for Coordinator + Worker Threads. |

---

## 3. Architecture & Client Mechanics

### 3.1 Daemon JSON-RPC Protocol (`DAEMON_PROTOCOL_VERSION = 7`)

Defined in `packages/vela/src/daemon/protocol.ts`, `paths.ts`, `client.ts`, and `server-handlers.ts`:
- **Handshake**: `connectRuntime()` auto-starts the daemon unless `autoStart: false`, calls `daemon.hello`, and validates exact `agentDir`, `protocolVersion`, and optional `appVersion` match.
- **Subscriptions & `afterSeq` replay**: Per-connection booleans (`subEvents`, `subDeltas`, `subChannels`) toggled via `events.subscribe` / `events.subscribeDeltas` / `channels.subscribe`. Clients catch up after reconnect via `events.list({ sessionId, afterSeq, limit })` and `events.bufferedDeltas(sessionId, afterSeq)`.
- **RPC namespaces**: `daemon.*`, `runtime.*`, `sessions.*` (including `setDriver`, `setMode`, `setModel`, `setThinkingLevel`, `configure`, `fork`, `clone`, `execBash`), `projects.*` (including `getInstructions`, `saveInstructions`, `usage`), `worktrees.*`, `drivers.{list,models}`, `environments.{list,save,delete,restart,catalog}`, `memory.*`, `channels.*`, `jobs.*`, `approvals.*`, `timers.*`, `subscriptions.*`, `bindings.*`, `settings.*`, `blobs.*`, `trust.*`, `oauthRegistrations.*`, `auth.login`.

### 3.2 CLI TUI & Headless Modes (`packages/vela/src/cli/`)

- **`pi`-aligned TUI** (`src/cli/tui/`): Built on `@earendil-works/pi-tui` (lazy-loaded, confined to `src/cli/`). Includes `VelaEditor`, `chat-log`, `keybindings` (`!` bash mode, interrupt, dequeue, clipboard image/file paste, thinking/model cycling), `turn-fold`, `tree-selector`, `model-selector`, `command-router`, `status-line`, and OSC 7501 `program-status`.
- **Standalone Workspace ownership** (`cli/runtime-client.ts`, `cli/tui/session-open.ts`): Creates sessions with `projectId: null, kind: 'chat'`, `location: { environment: 'local', cwd: canonicalLocalPath(cwd) }`, and lists `/resume` via `listSummaries({ cwd, projectId: null, excludeChannels: true })`.
- **Reconnect & draft protection** (`cli/tui-connection.ts`, `cli/tui/reconnect.ts`):
  - Connects with `autoStart: false` (`1500 ms` timeout) and backoff `[200, 400, 800, 1600, 3200] ms` (stops immediately on `version mismatch`).
  - `/reconnect` explicitly invokes `ensureDaemonRunning`. While offline, typing anything other than `/reconnect`, `/quit`, or `/exit` restores the raw text back into `editor.setText(raw)`.
  - On attach: buffers live events while paging `events.list({ sessionId, afterSeq, limit: 200 })`, reconciles unsent drafts via `recoverSubmissions(restoreDraft)` (warns to reattach images if `imageCount > 0`), and drains buffered events.
- **Keyboard question picker** (`cli/tui/question-picker.ts`): Renders `WaitForInput['options']` (`1. <label> (Recommended)` + `"Type another answer…"`). **Focus invariant**: the editor keeps focus so pre-existing drafts and number keys keep working while `↑`/`↓` navigate the picker.
- **Print & JSON modes** (`cli/print-mode.ts`, `cli/json-event.ts`): `-p` outputs only the final assistant answer to stdout; `--mode json` emits session header + one NDJSON line per `RuntimeEvent` / `StreamDeltaEvent`, redirects `console.{log,info,debug}` to stderr, auto-denies non-`wait_for_input` tool approvals, and exits `0` cleanly on `EPIPE`.

### 3.3 Electron Desktop Workbench (`apps/desktop/src/`)

- **Three-process boundary** (enforced by `apps/desktop/scripts/check.ts`):
  - `src/main/`: only process allowed to import `@glows777/vela`; connects via `connectRuntime()`. Packaged builds launch `daemon.mjs` from `app.asar.unpacked` with `ELECTRON_RUN_AS_NODE=1`.
  - `src/preload/index.ts`: exposes typed `DesktopBridge` on `window.vela` via `contextBridge` over two IPC channels (`REQUEST`, `EVENT`).
  - `src/renderer/`: React 19 UI with `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, strict CSP (`default-src 'self'`, no `unsafe-inline`/`unsafe-eval`).
- **macOS native feel & warm palette** (`src/main/window-material.ts`, `src/styles/base.css`, `design/tokens.json`, `design/app.md`):
  - macOS uses `{ vibrancy: 'sidebar', visualEffectState: 'followWindow', backgroundColor: '#00000000' }` with floating glass sidebar (`8px` gutter, `14px` radius), `titleBarStyle: 'hiddenInset'`, `52px` titlebar, traffic lights `{ x: 20, y: 19 }`, and `nativeTheme.themeSource` synced to explicit Light/Dark choices.
  - Zero-flash theme switch via two-frame `html.theme-switching` class; global `cursor: default` and `user-select: none` (text selection whitelisted only on inputs, code blocks, and `.selectable`); native overlay scrollbars on macOS; GPU motion `120–280 ms` (`cubic-bezier(0.32, 0.72, 0, 1)`).
  - Warm tokens (`--vela-*`, themes `light`, `dark`, `high-contrast`): Light (`#f8f8f3` sidebar / `#fffef9` paper / `#ffffff` white / `#143c3e` ink / `#e26044` accent / `#c2efcf` mint); Dark (`#0b211f` / `#143532` / `#0f2c2a` / `#f2eedf` / `#f47c5b` / `#c2efcf`).
- **Object model in the UI**:
  - **`PROJECTS +`**: 3-column SplitView — `232px` collapsible sidebar (`⌘\`) + center Coordinator `Main Session` + right resizable `ThreadsDrawer` (`464px` / `<1280` `380px`, range `340–620px`) grouped into `Waiting on you` → `Working` → `Ready for review` + collapsed `▸ Resolved`, with drill-in, `Resolve`/`Reopen`, and `Full view`.
  - **`SESSIONS +` / `⌘N`**: 2-column layout (on-demand `Inspector (⌘I)`), grouping standalone `projectId = null` sessions under collapsible pinned **Workspaces** (`desktop-preferences.json`) + `Quick chats`. Row `+` and `⌘N` open a blank session with zero modal.
- **EnginePicker & Worktree Controls**:
  - `EnginePicker` (`src/renderer/components/engine-picker.tsx`): shared across Composer, Workspace Settings, and Project Settings (`Main Session` + `Worker Threads` dual slots). Four segments (`vela` / `claude-code` / `codex` / `pi`), 60s `driverModels` cache, Docker guard (`"Requires a local workspace"`), and mid-conversation handoff.
  - `CheckoutBadge` & `CheckoutDialog` (`src/renderer/session/checkout-controls.tsx`): polls `previewWorktree` every `15 s` (`⎇ <branch> · Dirty · PR #N`); `CheckoutConfirmationHost` (mounted at root `app.tsx`) gates `Resolve` and `Delete` with `mergeState`, `changedPaths`, and `atRiskLocalFiles`.
- **9 Interaction Standards** (`apps/desktop/design/app.md` & `v0.10.2` polish): self-explanatory copy, progressive disclosure, spatial continuity, keyboard-first & slash commands (`/approve` never auto-approves without args; `⌘I`, `⇧⌘I`, `⌘K` without scrim, `Escape` in drawer/nested popovers), optimistic updates, `UndoBar` over heavy modals (workspace unpin, routine/memory delete) + dirty-draft guards, full edge-state polish, context-aware filtering, and in-place micro-feedback (zero bottom toast banners).

---

## 4. Key Modules & Code Entrypoints

- Daemon protocol & IPC: `packages/vela/src/daemon/protocol.ts`, `paths.ts`, `client.ts`, `server-handlers.ts`
- CLI & TUI: `packages/vela/src/cli/main.ts`, `runtime-client.ts`, `tui-connection.ts`, `print-mode.ts`, `json-event.ts`, `packages/vela/src/cli/tui/` (`reconnect.ts`, `question-picker.ts`, `session-open.ts`, `keybindings.ts`)
- Desktop main/preload/renderer: `apps/desktop/src/main/runtime-connection.ts`, `window-material.ts`, `engine-selection.ts`, `apps/desktop/src/preload/index.ts`, `apps/desktop/src/renderer/app.tsx`, `session/threads-drawer.tsx`, `session/checkout-controls.tsx`, `components/engine-picker.tsx`, `project/project-settings.tsx`, `ui/undo-bar.tsx`
- Desktop design & static checks: `apps/desktop/design/tokens.json`, `apps/desktop/design/app.md`, `apps/desktop/scripts/check.ts`, `apps/desktop/scripts/verify.ts`

---

## 5. Non-Negotiable Invariants

1. **Zero direct DB access in clients**: CLI and Desktop always communicate via `connectRuntime()`.
2. **Every CSS color/surface in Desktop uses `--vela-*` tokens and zero `cursor: pointer`**: Enforced by `apps/desktop/scripts/check.ts` and `design/tokens.json`.
3. **Electron security posture stays locked**: `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`, strict CSP, and typed `contextBridge` only.
4. **CLI reconnect never drops user drafts or duplicates replies**: Offline input returns to the editor; reconnect replays `afterSeq` before draining live events.
5. **Dual-slot `EnginePicker` never leaks incompatible models across engines** and preserves `Engine default` selection on existing sessions.
