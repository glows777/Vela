# App

The app is where a person sees everything Vela works on: **projects** and **Quick chat**. A project is either a Lark group (tag **Lark**) or a folder on this computer (tag **Local**). Inside a project, Vela works across **sessions**; in a Lark project, the group chat is the main timeline and bigger work opens a **topic** session. Quick chat lets a person talk to Vela right away without linking a folder. The app shows every project, session, Quick chat and routine, and lets a person inspect live tool calls, reasoning and errors. It uses this system's foundations (colour, themes, type, wordmark, voice) and adds its own layout, sizes and components. It reads as the same white paper, evergreen ink and mint with one vermilion signal, but quieter than the site: a sidebar of navigation and projects, a main conversation column with a composer, and an optional right-side session list rail.

Folded in from the Vela Desktop system on 2026-11-05, and updated on 2026-12-02 to record the v0.9 S4c-1 / S5a UX model and thin daemon client architecture. Rules here win over the website's rules inside the app; the shared foundations in [`system.md`](system.md) win over both. Where a board in [`vela-app.html`](vela-app.html) predates v0.9 or shows future UI, `app.md` wins.

## Using the app components

- Every app rule in `components/bundle.css` is scoped under `.app`. Wrap an app screen or preview in `<div class="app">`. The site's rules never need the wrapper.
- App-only tokens say **App** in their usage note. A token without it is shared, and the app uses the same value as the site.
- Names that differ from the site on purpose: **StatusPill** (an app label; the site's **Pill** is a button), **StateSeal** (the app's state stamp; the site's **Seal** is decoration), type styles `app-section-title`, `app-label`, `app-code`, `app-seal`, and `bash-shadow` (the bash card; the site's `terminal-shadow` is the larger run terminal).

## Voice in the app

- **The agent speaks in the first person** and says what it will do before it does it: "I will read the retry module and its tests first." It reports results as facts: "All 14 agent tests pass and CHANGELOG.md has a new entry." (On the site Vela is spoken about; in the app it speaks.)
- **Short declaratives with a full stop** for titles: "Give Vela a task.", "Settings.". Questions only when the agent asks: "Run this command?"
- Uppercase `app-label` only for section labels and status words: `RECENT IN THIS FOLDER`, `QUEUED`, `WAITING FOR YOU`, `MEDIUM RISK`.
- **Never soften a risk.** Say exactly what a command or extension can do ("It runs with your user's permissions, outside any sandbox."). Never invent output, counts or costs: show what was recorded.
- **Names stay literal** in mono: commands, tools, paths, session ids and models (`/compact`, `read_file`, `~/code/vela`).
- **Lark, and no roles.** The chat platform is Lark. Who can reach Vela is the list of enabled chats; there are no owner or guest roles, so never show them.

## Colour in the app

- Ground is `white`; the sidebar is `sidebar`; the composer, cards and menus are `paper`. Text is `ink`, secondary text `muted`, commands and tags `teal`.
- `bubble` fills the person's messages and suggestion chips. `menu-hover` fills hovered and current rows.
- `selected` (`mint` in every theme) marks the highlighted command, palette hit, added diff lines, finished act steps and the result wedge. Text on it is `on-selected`. `diff-remove` marks removed lines.
- **Three colours, three jobs.** `accent` means *needs you*: signal marks, focus rings, the 待 seal, the edge of a session that waits for the person. `live` means *happening now*: the current act step and the running dot (`ink` in Light, `mint` in Dark). Everything else is ink and green-grey. Vermilion text uses `accent-ink`.
- **Edges.** `paper-edge` is a soft surface edge (1.3:1) and never the only edge of a control. Controls take `border-strong`, as on the site. Rows divide with `rule-list`; the header rule is `line`.
- `inverse` (with `on-inverse`, `terminal-border`, `terminal-tool`) is the bash card, a session card's step box and the channel card: dark in every theme. A raised chip on it takes `inverse-raised`, never `button-hover`, which turns light in Dark. Notes (queued, risk, lint) are `note-paper` with `note-ink`, and stay paper in Dark.
- Dialogs float over `scrim` with `dialog-shadow`.
- **Dark** follows the main README: paper and ink swap, the primary button becomes warm paper with evergreen text (hovering to `mint`), mint and vermilion keep their jobs. Surfaces climb by lightness because shadows barely show at night: `inverse`, `sidebar`, `white`, `paper`, `menu-hover`. One vermilion surface per screen.

## Type in the app

- **Text** (`sans`) for everything you read: `heading` (28px bold), `title` (20px, card and dialog questions), `body` (15/1.6, the conversation), `body-sm` (14px rows and chips), `meta` (13px), `caption` (12px key hints), `app-label` (10px caps), `button` (14px, 600).
- **Display** (`display`) only for the page title ("Give Vela a task.", 64px), the Settings title, stat figures and the wordmark.
- **Mincho** (`mincho`) only for the act glyphs and seals (`act-glyph`, `app-seal`). The font is a glyph subset.
- **Mono** for commands, output, paths, ids, models and tags: `app-code` (13/1.65), `code-sm` (12px), `tag` (11px caps, `teal`).
- Chinese and Japanese follow the main README.

## Wordmark in the app

VELA in `display` with 0.16em tracking, `teal`, over a `wordmark-offset` copy 0.04em right and down: `app-wordmark` in the sidebar, `turn-label` above each agent turn.

## Layout and shape in the app

- **Frame**: a `sidebar-width` (272px) sidebar, a `header-height` (44px) top bar over a `line` rule, the active conversation at `chat-max` (720px) with the composer docked under it, and an optional `context-width` (320px) `SessionPanel` list rail on the right. Home centres a `home-max` (760px) column. (At 980px and below, the right rail overlays the conversation edge with `dialog-shadow`.)
- **All UI, so all round.** The site keeps square corners for manga panels only; the app has none. The larger the surface, the softer the corner: `radius-sm` (6px) inline code and tags; `radius-md` (8px) controls up to 40px tall; `radius-inner` (10px) boxes inside a `radius-lg` surface; `radius-paper` (12px) cards, the bash card, notes and the primary button; `radius-lg` (16px) the approval card, session cards, the command menu and dialogs; `radius-bubble` (18px, with a `radius-sm` tail toward the speaker); `radius-xl` (20px) the composer, the search palette and the result card; `radius-pill` switches, status pills and the context meter; `radius-round` dots and the avatar. An inner box always takes a smaller radius than its container.
- **Controls**: `control-sm` 32px (header), `control-md` 36px (tools, chips, rows), `control-lg` 44px (send, New session), `control-xl` 48px (approval decisions). A primary action is never under 44px.
- **Elevation**: `paper-shadow` for the composer, cards and menus, `note-shadow` for notes, `bash-shadow` for the bash card.

## States in the app

- **Focus**: a 3px solid `accent` outline at a 4px offset on every control, as on the site.
- **Hover**: rows fill `menu-hover`; the primary button fills `button-hover`; links go `teal` to `button-hover`.
- **Running**: the composer's edge turns `border-strong`, send becomes a filled stop square, and the bash card shows `running` with elapsed time.
- **Waiting for the person**: the header shows `WAITING FOR YOU` with an `accent` dot, and the approval card is the only primary action on screen.
- **Motion** only says where something came from or that its state changed. Two speeds, `duration-quick` (.2s) for small things and `duration-base` (.3s) for surfaces; everything uses `ease-out`; nothing moves more than 24px. The playable board is "Motion" on the app canvas.
  - Session panel: in at base, slides 24px from the right and fades; out at quick; the chat column resizes at once.
  - Dialog and menu: scrim fades, dialog grows from .98 and fades, a menu drops 4px from its button, all quick; leaving is opacity only.
  - Session state and checklist step: the new icon pops in from .4 scale at base with `ease-snap` (a small overshoot), the word fades at quick; a done tick pops in teal and the next step's mark pops too, no strike-through.
  - Streaming text: no per-word animation; a 2px caret blinks at the end until the turn ends; only scroll if the reader was at the bottom.
  - Tool card: height and opacity at quick, chevron turns 90°.
  - Approval card: base with `ease-snap`, rises 8px, because it needs the person. Snap is only for state icons and this card.
  - Toast: rises 12px bottom right, base in, quick out, stays 4s (longer while hovered), never covers the composer.
  - Loops: only the running dot (1.6s pulse) and the caret.
  - Not animated: switching projects, sessions, branches or settings tabs, and hover.
  - Reduced motion: every move becomes a plain fade of .2s or less, and the dot and caret stop.

## Icons in the app

**Lucide is the one icon set for the app** (2026-11-06; swapped in 2026-11-08): every icon comes from Lucide (lucide.dev, ISC, `lucide-static` 1.70), on its own 24px grid with its default 2px stroke, round caps and joins, in `currentColor`, drawn at 16-20px (so the stroke shows at about 1.4-1.7px). Do not draw icons by hand. Names in use: plus, x, check, arrow-right, chevron-down/left/right, search, house, bookmark, clock, message-square, folder, file, file-text, panel-left, panel-right, sliders-horizontal (settings), list-checks (steps), lightbulb, reply, external-link, ellipsis, paperclip, upload, copy, pencil, trash-2, git-branch, git-pull-request, wrench, chart-line, book-open, slash, wifi, battery-full, and square (filled) for stop. Icon-only buttons always carry an `aria-label`. The site keeps its own few hand-drawn icons (see Iconography).

## Projects, sessions, and Quick chat in the app

Two words stay consistent across the app: a **project** is a folder or Lark group where Vela works, and a **session** is one conversation or topic inside it (plus **Quick chat** for projectless local conversations).

- **A project has a source tag**: `Lark` (a Lark group; its main timeline is the group chat, people included) or `Local` (a folder on this computer). The sidebar lists projects under one "Projects" label with the tag on the right; there is no separate groups list or "on this computer" list.
- **Quick chat**: pinned in the sidebar under Home. It opens a full-width `SessionView` with the `320px` `SessionPanel` rail for switching or starting quick chats without linking a folder.
- **Local projects open directly into the active session**: there is no separate local project hub chat. Opening a Local project shows the latest work session in full-width `SessionView`, with the `320px` `SessionPanel` rail on the right (grouped by `Needs you`, `Working`, `Done`) to switch sessions or start a new one (`+`). A Local project with no sessions opens on a ready card with a folder checklist (`Folder is ready on disk`, `Git repository detected`, `AGENTS.md found`) and three starter asks. Legacy pre-cutover Local hub sessions remain readable and start a new work session on send.
- **Lark projects open on the group timeline**: people's messages are left-aligned bubbles with sender name and timestamp; messages sent from the desktop app render as right-aligned bubbles captioned `Posted as bot` with timestamp; Vela's answers appear under the small `VELA` wordmark. Topics appear inline as **SessionCard**s (`StateMark`, title, status pill, waiting reason when applicable, and `Open topic` / `Answer in the topic`). Opening a topic replaces the main column with a full-width `SessionView` (with `Back to group chat` and `Open the group in Lark` — Lark has no documented topic deep link, so the app opens the group honestly), while keeping the `320px` `SessionPanel` rail on the right.
- **Live turns, thinking, tools, and errors**:
  - Streaming answers render Markdown with a blinking `2px` caret (`LiveStreamTurn`) and auto-scroll only when the reader is already at the bottom.
  - Reasoning renders as a collapsible `ThinkingBlock` (`Thinking…` with a `live` dot while active, `Thought` once complete) that preserves its open state and keyboard focus when the turn commits.
  - Completed and non-bash tools collapse into compact `ToolCard` rows (showing status mark, mono tool name, primary arg, duration, and chevron), with inline `edit` diffs highlighted in `selected` / `diff-remove`. A running `bash` call renders as an `inverse` dark terminal card with elapsed time and streaming tail output.
  - While a run is active and the composer is empty, the `44px` send button turns into a filled Stop square; typing while running steers the live task.
  - A stopped failure renders an `ErrorCard` with an `accent` border, plain-word summary, the raw provider error in an `inverse` box, and `Update the key` (for auth errors) / `Retry` actions.
- **Two entries from Home and Sidebar**: *New session* (the sidebar primary button, `⌘N` / `Ctrl+N`) goes to Home, which shows what needs you on top, recent sessions below, and a bottom-docked composer with a **project picker** (`Quick chat` and every project, defaulting to Quick chat or the most recently active project; the hint below says `Runs in ~/code/vela on this computer.` or `Vela opens a topic in <group> for it, started by you.`). *New project* (`+` beside Projects) opens a dialog for Local (folder path + optional name) or Lark (discovering a group by @mention and confirming before enabling).
- **Thin daemon client and lifecycle**: Desktop connects to the single-writer resident daemon (`connectRuntime()` / `daemon.mjs`) sharing `vela.db` and `VELA_DIR` with the CLI. Closing the window leaves the daemon running by default (`stopDaemonOnQuit: false`, configurable in **Settings › General**). The sidebar brand shows `Lark · on` or `Lark · off` (and any connection error), reflecting the shared **Settings › Lark › Enable Lark connection on this computer** switch.
- **Appearance and themes**: **Settings › General › Appearance** chooses `System`, `Light`, `Dark`, or `High contrast`, stored in `desktop-preferences.json` and mirrored to `localStorage` (`vela:theme`) so the chosen theme applies before first paint without an inline script.
- **First run**: when no model or credential is configured (or the saved model's provider is missing), the window opens on a focused `Give Vela a model.` screen reusing the shared `ModelForm` (`Verify and save`) and naming `config.json` and `auth.json`.
- **Routines** have their own sidebar page, grouped by project: what Vela should do, where it answers, who set it, when, and the next run. New routine and Edit open one dialog: the message, Once (date and time) or Repeat (days and time), and where. Times use the host's timezone. Routines run inside the daemon.
- **Settings pages** currently ship **General** (files, Appearance theme selector, and background service quit switch), **Models** (active model, thinking level, API key status, custom provider details, and `Change model` dialog), and **Lark** (connection status, shared enable toggle, App ID / App secret form, and enabled chats list with confirmation before removal). Every row names the file it reads or writes (`VELA_DIR`, `config.json`, `auth.json`, `desktop-preferences.json`).
- **Settings** sits alone at the bottom of the sidebar. There is no signed-in user row: Vela has no accounts.
- **Session state words**: visible labels are `Working` (for `running` and `queued`), `Needs you` (for `waiting`), `Done`, and `Stopped`.

## Episode devices in the app

The app keeps **StateSeal** (`待` on Home's needs-you card) and the `VELA` display wordmark with its `wordmark-offset` shadow. Other episode devices from the design boards (`ActSteps` 起承転結, `FirstRunHero` printed plate, and the mint result-card wedge) remain reserved for future onboarding and completion screens. Nothing else from the site (sound, the shot, the press animation, the finale) goes into the app.

## Planned and ahead-of-product boards

The boards in [`vela-app.html`](vela-app.html) predate the v0.9 S4c-1 cutover and include screens not yet built in the app. Keep these distinctions in mind when reviewing or planning work:

- **Project settings and management**: the multi-section `Project settings` dialog (General, Instructions, Memory, Tools, Usage, per-project model/thinking, Pause) and `All sessions` page (search, filter, fork, export HTML, archive) are not yet built; currently Local projects are removed from the active sidebar row (with confirmation), and Lark chats are removed in **Settings › Lark**.
- **Approvals, decisions, and steps**: while v0.9 core/daemon supports durable `waiting_human` tool approvals, the desktop **Approval card**, **Decision card**, **Step checklist** (`Steps · 3 of 4`), **Changes** diff review view, **Result card** with mint wedge, and in-session **Branches / Forks** (`‹ 2 / 2 ›`) are not yet built in the renderer.
- **Menu bar and notifications**: the desktop menu bar tray icon (4 states, close/quit confirmation dialogs), OS notifications, unread badge, **Lark · paused** Home banner, and **Settings › Notifications** are not yet built; lifecycle is currently controlled by `stopDaemonOnQuit` in **Settings › General** and the shared Lark toggle in **Settings › Lark**.
- **Navigation, attachments, and remaining Settings sections**: global search (`Ctrl/Cmd+K`), `/` slash command menu, image/file drag-drop attachments in the composer UI (the bridge already carries `images` on `LocalSubmit`), **Memory** page, pinned **Lark DM** sidebar row, **Toast** notifications, `FirstRunHero` plate + two-step Lark onboarding, and the remaining Settings sections (**Extensions**, **Notifications**, **MCP**, **Permissions**, **Skills**, **Data** diagnostics/log tail) are planned screens.
- **Core and platform constraints**:
  - There is no "allow for this session" on the approval card unless Vela core adds session-scoped approval.
  - Today a Lark topic has no documented deep link, so `SessionView` provides `Open the group in Lark`.
  - Archive, desktop preferences (`desktop-preferences.json`), and desktop-only display state stay outside Vela core until specified otherwise.
