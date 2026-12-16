# App (`v0.10.0` Desktop Specification)

This specification defines the `v0.10.0` Desktop workbench in `apps/desktop`, paired with the canonical interactive prototype in [`vela-app.html`](vela-app.html) and design tokens in [`tokens.json`](tokens.json). Shared brand foundations in [`system.md`](system.md) govern palette lineage, typography, and voice; for `v0.10.0` layout, modals, controls, and macOS native behavior, this document and `vela-app.html` are authoritative.

## 1. Core Object Model: `Projects` vs Workspace-Grouped `Sessions`

The interface cleanly separates two first-class work units backed by Vela's runtime model:

- **`Projects` (`PROJECTS +`)**: Claude-Project-style workspaces (Local folders or Lark groups) sharing `AGENTS.md`, Project Memory, execution environment boundary policy, and Routines.
  - Opens in a **3-column full-height SplitView**: sidebar (`232px`) + center Coordinator **`Main Session`** (`Project · Main session` breadcrumb, inline Thread cards with `3px` active indicator synced to the drawer, composer with top scroll fade) + right **pure `Threads` drawer**.
  - Clicking `PROJECTS +` opens a centered `520px` **New Project** modal (`Local folder` + execution environment or `Lark group`).
- **`Sessions` (`SESSIONS +` / row `+` / `⌘N`)**: Independent direct sessions without a Coordinator or Threads drawer (covering folder-scoped Workspaces and ungrouped `Quick chats`).
  - Opens in a **2-column** layout (full-width conversation + on-demand `Inspector (⌘I)`), with no right `Sessions` drawer and no inline session rename/delete topbar inside the chat canvas (rename via Sidebar right-click `Rename…` warm modal and delete via Sidebar right-click `Delete session` or the command palette’s `Delete current session`). Both ask for confirmation before deleting a named session or its messages. An empty unnamed session can be deleted directly.
  - Left sidebar is collapsible (`⌘\` / topbar toggle); when expanded, the center titlebar renders plain Workspace text, and when collapsed, the titlebar preserves macOS traffic-light clearance and turns the Workspace heading into a single clickable directory switcher.
  - Composer and Settings share an Engine and model popover with Vela, Claude Code, Codex and pi segments. Project Settings → General shows Main Session and Worker Threads side by side. Workspace Settings saves choices for new sessions in that pinned directory. An engine change on a conversation with history offers a new Thread or Session with recent transcript excerpts.
  - **Thinking level** uses a stepped halftone rail. Align the rail, its end handles and the outer mint highlights with the model list. In the composer, click the level to open just the rail, or drag the level horizontally. Clicking a name or releasing a drag sets one supported value. Arrow keys preview, Enter confirms and Escape dismisses. In the full picker, changes stay local until Apply or the handoff action. Fixed levels are read-only.
  - Bottom composer toolbar supports direct Workspace/folder selection (`Choose folder…`), Model and Thinking level switching, file/image attachments (picker, paste, drag-and-drop), and TUI-parity `/` slash command autocomplete and execution.
  - Attachments appear in selection order. Paste, drop and the native picker show image thumbnails. Enter or Send captures the current text and files, including an image alone. While reads finish, new input stays separate. Choosing a changed image again adds a new preview and keeps the original. Removing a waiting file cancels that send. Rejected sends return in confirmation order above newer input. After Edit & resend succeeds, the regular composer keeps its prior draft followed by anything typed during the resend. A new Quick chat takes its next draft with it, including unfinished reads. If a read fails, the draft returns above newer input. Retry or remove the failed file, then send again. Switching sessions preserves the destination. Restart waits for pending sends and requires unresolved files to be retried or removed.
  - Left sidebar groups independent sessions under collapsible **Workspace** folders (with vertical tree guide lines and `Quick chats` below). Pinned Workspaces live in `desktop-preferences.json`.
  - Clicking row `+` or pressing `⌘N` opens a blank session with the composer focused. Desktop uses the first message as the title unless the user has already named the session. Clicking `SESSIONS +` opens a `520px` **Add Workspace** modal.

A blank session in a pinned Git workspace offers a 28px `⎇ Worktree` toggle. First send creates the checkout. Thread cards show the branch, dirty state and linked PR; the Thread header shows a quiet `PR #N` / `Changes` badge only when there is something to look at (§4 Threads). Resolve previews changes before releasing a clean checkout. Delete lists changed paths and local files at risk before accepting a destructive confirmation.

## 2. Layout, Unified Warm Modals & Full-Page Views

- **Flush `52px` Three-Column Titlebar**: All three columns align on a `52px` top rule (`--vela-header-height`, the macOS 26 toolbar height). On macOS (`titleBarStyle: 'hiddenInset'`), traffic lights sit centered in the header at `{ x: 20, y: 19 }` and the top bar is draggable (`-webkit-app-region: drag` with `no-drag` on interactive controls).
- **Threads drawer**. The drawer defaults to 464px at window widths of 1280px and above, or 380px on smaller windows. Drag to resize it within 340–620px and double-click to reset. At 980px or less, the list starts closed. Open it with the toolbar or `⇧⌘I`. Focusing the main composer dismisses the overlay. Opening a specific Thread still takes you straight to it.
- The drawer groups active Threads under **Waiting on you**, **Working**, **Ready for review** and **Not started**. **Resolved** stays collapsed by default. Empty local Threads have no Resolve action. Their first message supplies the title unless the user named them.
- **Sidebar Footer**: Compact `Lark on · N groups` status row tucked above the footer, linking directly to `Settings > Lark`, with `Settings ⌘,` pinned at the bottom.
- **One Palette Across Modals & Surfaces** (values in [`tokens.json`](tokens.json); colour roles in §4):
  - Light: `#eef4f0` sidebar (glass `rgba(236,244,239,0.78)` on macOS), `#ffffff` paper, modals and cards, `#f4f8f6` grouped wells, `#143c3e` evergreen ink, `#e26044` vermilion signal, `#c2efcf` mint selection.
  - Dark: `#0b2120` sidebar (glass `rgba(9,30,29,0.66)`), `#143532` paper and cards, `#0f2c2a` window, `#f2eedf` warm cream ink, `#f47c5b` signal, `#c2efcf` mint selection.
  - Never use cold-gray system surfaces, fake traffic lights inside dialogs, gradient buttons, blurred scrims (the one exception is the expanded Thread sheet, §4 Threads), or bottom toast banners (use in-place micro-feedback such as `✓ Saved`).
- **`Project Settings` (`860×600`, `216px` left nav)** and compact **`520px` modals** (`New Project`, `Add Workspace`, `Workspace Settings`, `New Routine`) share the `18px` (`--vela-radius-dialog`) paper surface.
- **Full-Page Views**: Global `Settings (⌘,)` stays full-page; global `Routines` and `Memory` open with the same print and headline as `Home` (§4 Other pages); `Home` is the centred start page described in §4; `Inspector (⌘I)` renders session diagnostics and built-in `todo` progress.

## 3. Native macOS Controls, Atomic Theme & Motion (`yetone/native-feel-skill`)

- **Windowing & Lifecycle**: `show: false` until `ready-to-show` (preventing white flash), `minSize: [800, 600]`, multi-monitor safe persisted `windowBounds` (`1280×820` default), `⌘W` hides the window on macOS while keeping the resident daemon alive (`before-quit` + `ShutdownController` owns actual quit), and Dock `activate` restores/focuses the existing window.
- **Cursor & Selection Discipline**: `cursor: default` and `user-select: none` across all chrome, rows, and buttons (never `cursor: pointer`). Only inputs, textareas, code/pre blocks, and `.selectable` message content allow `user-select: text`. Disable `-webkit-touch-callout`.
- **Custom `28px` / `7px` Warm Controls**: Never use browser `<select>` or unstyled checkboxes. Use `MacPopupMenu` (`28px` / `25px` compact, `7px` radius, `ChevronsUpDown`, translucent `--vela-popover-bg` menu), `MacSegmented` (`24px` active pill in `2px`-padded track), `MacCheckboxTile` (`15×15px` `4px`-radius checkbox inside `8px`-radius warm tile), and restrained `32×18px` `Switch` (`MacSwitch`).
- **Atomic Zero-Flash Theme Switching**: Both explicit theme switches and OS `nativeTheme` updates wrap root theme changes in a two-frame `.theme-switching` class (`transition: none !important`) and sync `BrowserWindow.setBackgroundColor(...)`.
- **Restrained GPU Motion (`120–280ms`, `--vela-ease-standard` `cubic-bezier(0.32, 0.72, 0, 1)`, no overshoot)**: Modals (`190ms` scale-in / `125ms` fade-out), popovers and the `⌘K` palette (scale-fade from the top), sidebar slide on `⌘\\` (`280ms`), outline disclosure (height unfold + chevron rotation, new rows slide in), page switch (`160ms` content fade only, the sidebar stays put), a sent message rises and fades in (`240ms`), a streaming reply rises at full opacity (`240ms`), `Thinking…` light sweep, tool and reasoning details reveal, send button pop, rail push/pop, status dot pulse; a history load shows nothing under `250ms`, then a small spinner. Honor `prefers-reduced-motion: reduce` and ban JS smooth-scroll polyfills.
- **Keyboard & Native Menus**: Full-keyboard `⌘K` command palette (`600px`, `20px` radius, `↑/↓/↵`, `Esc`) and native main-process context menus (`Menu.buildFromTemplate`) rather than WebKit defaults.

## 4. Paper and Ink (2026-12-11): Vela on macOS

The app reads as Vela first and as a Mac app second: the website's paper, evergreen ink, mint and vermilion, set with Geist, native CJK fallback, native window material and native control sizes. This replaces the neutral "platform before brand" pass (PR #723), which lost the brand. The website's editorial type (Barlow Condensed headlines, red accent bars, wide-tracked uppercase labels, headlines ending in a period, the mincho seal) still stays on the website, with one exception: the sidebar wordmark. When `system.md` and this section differ, this section wins inside the app.

### Colour roles

Each colour has one job, so a glance tells you what a thing is:

| Colour | Token | Job |
|---|---|---|
| Mint | `--vela-nav-selected` / `--vela-on-nav-selected` | Where you are: the selected sidebar row, the active `⌘K` row, the chosen menu option, the open Settings section. Solid mint in both themes, with `600` evergreen text. |
| Vermilion | `--vela-accent`, `--vela-accent-ink`, `--vela-need-soft` | Only what needs you: unread counts, the Needs you count, a waiting Thread card (`need-soft` fill + vermilion ring), the approval card, `Waiting for you` chips. Never for selection or decoration. |
| Evergreen | `--vela-ink`, `--vela-button` | Text and primary actions: body copy, the send button, `Review` / `Answer`. |
| Teal | `--vela-teal` | Vela's voice: the `Vela` label above a reply, links, Settings nav icons, the ink of every page print. |
| Green | `--vela-done` | A finished step (tool `✓`). |

### Marks

- **Sidebar**: a brand row under the traffic lights: Vela's face (`22px`, round, mint ring) and the `VELA` wordmark at `21px`.
- **Home portrait**: Vela's head from `vela-rest.webp`, cropped from the hair to the nose and printed as single-ink halftone (`HalftonePortrait`, `2.8px` dot pitch, dot size from ink, fading out over the bottom quarter). The ink is `--vela-teal`; on a dark page the dots size to light instead of ink so the print stays a positive.
- **Page prints**: Routines, Memory and About carry the same single-ink print of Vela, each with its own expression cut from the website's expression sheet (`vela-atlas-1.webp`): `vela-yawn.webp` (Routines, nothing on the clock), `vela-recall.webp` (Memory, eyes closed, holding on to something), `vela-hello.webp` (About, facing the reader). Crops run from the hair to the chin so the eyes and mouth survive the dot screen at `176×140`. Settings sections other than About, dialogs and the conversation carry no print.
- **Replies carry no avatar.** A Vela reply is labelled once per turn with the word `Vela` in teal (`12px`/700). The face appears only where Vela asks for you: the Needs you cards on Home (`26px`).

### Home

One centred column (`540px`), top to bottom: the halftone portrait (`196×156`), a headline that counts what needs you (`Give Vela a task` / `All clear` / `One thing needs you` / `Two things need you`, `24px`/700, no full stop), a status line (`1 session running · 3 projects · Lark on`), the composer, then **Needs you** and **Recent sessions**. The composer is the one raised surface on the page (hairline plus a soft evergreen shadow) and its project picker opens downward. Needs you is one card per item: Vela's face, the question or approval as the title, `session · project · tag · kind` underneath, and one evergreen pill on the right (`Answer` for a question, `Review` for an approval). Recent sessions are one paper list with a hairline edge and inset separators. A Lark project keeps its one-line start hint under the composer, because sending opens a topic in the group; other projects show none.

### Other pages

Routines and Memory open the way Home does (`PageHero`): the print, a plain-spoken headline (`Nothing scheduled` / `Two routines`; `Nothing remembered yet` / `What Vela remembers`), one muted line (the next routine, or the note count), and the page's one action as an evergreen capsule. Below it, everything is a label in `muted` `12px`/600 over a paper list with a hairline edge, as Recent sessions is. An empty Memory shows only the hero; search, type tabs and scope appear once there is something to search. Routine rows lead with a mint clock disc; edit and delete are icon buttons that brighten on hover.

Settings keeps its section list (mint for the open section) and uses the same paper lists and muted labels; every control sits inside a list row or a card, never loose on the page. About is a colophon rather than a card: the print, `Vela` with its version, the tagline and the licence, centred, then Links and Runtime. The Inspector uses the same paper list for its key–value rows and plain teal text buttons for its actions.

### Threads

- A Thread wears **one header row**, in the drawer and expanded alike: back chevron (drawer only), the title, and a quiet state (icon + state word + current step, vermilion when it needs you; no pill). On the right: at most one contextual action (`Stop` while it runs or waits, `Resolve` when it is done), expand (drawer only), a `⋯` native menu (Rename, Resolve/Reopen, Show changes for a worktree, Delete), and close. The branch name moves to a tooltip: a worktree Thread shows a small badge only when there is something to look at (`PR #27`, or `Changes` for uncommitted work), and the badge opens the Inspector's Changes.
- **Expand** lifts the same conversation into a centred sheet over the project (`880px` wide, equal margins, `18px` radius, dialog shadow) while the page behind is dimmed and blurred. Escape or close puts it back in the drawer, still selected. The page-level full view remains only for the Inspector's Changes and Branch Tree, which need the right column.

Expanding a Thread focuses the pending question or the message composer. A draft answer follows its question between Home, the drawer and the expanded sheet until the request ends. Closing the app clears unsent answers.

Memory asks before discarding an unsaved note when you leave the page. The editor shows save status separately from the note's scope.

A new one-off routine starts about an hour ahead in the target project's time zone. The form flags past times before submission. A new repeating routine defaults to 09:00.

### Type and shape

- Geist (400–700) leads the default, Chinese and Japanese sans stacks. Geist Mono (400–600) leads the monospace stack. Both are local Latin variable fonts from Fontsource 5.3.1 under SIL OFL 1.1. The system supplies Chinese and Japanese glyphs. Keep the Barlow Condensed wordmark and Shippori B1 seal. Use `auto` for both font smoothing properties.
- Page and header titles `15–20px`/600 (`--vela-text-page-title` `20px`), dialog titles `15px`/600, section labels `12–13px`/600 in `muted`. No uppercase tracking, no decorative bars.
- **Settings → General → Appearance → Chat text size** sets messages, table cells and composer text to Small `13px`, Default `14px`, Large `15px` or XL `16px`. Prose uses `1.6` line height. Fenced code runs `1px` smaller. Apply the saved size before the conversation first paints. Keep navigation, settings, dialogs and message controls at their own sizes.
- Things you press are round: push buttons and secondary buttons are capsules (secondary on `--vela-fill-quiet`), select triggers and engine pickers are pills, the composer is `18px`, dialogs `18px`, the `⌘K` palette `20px`, menus `12px`, cards `14px`.
- Text fields are `30px`, `--vela-radius-md`, an inset hairline and a teal focus ring.
- **Lists over boxes** where rows are alike (Recent sessions, Settings rows, tables, code blocks); **cards** only where each item asks for its own decision (Needs you, Thread cards, approval cards). No left accent stripes, no screentone shadows in the app.

### Toolbar and conversation

- Show sent images in order above the caption, including messages with no text. Reuse the preview while sending. Load saved images as they come into view, with space reserved during loading. Label older normalized copies **Retained version**. If an original is missing or unreadable, show **Original image unavailable** and **Retry**.
- Open retained images from the draft, a reply, or a tool result in one viewer. Saved images load previews as they come into view. The viewer remains open when a live reply commits and closes when you switch conversations. Escape or Close returns focus to the preview if it is still visible, or to the conversation after the live card is replaced. External Markdown images show the host and load only after you choose **Load image**.
- Show the first available reply text immediately and publish subsequent updates per frame. Keep reasoning, tool calls and text in source order. Live and committed replies share the same Markdown layout. Reopening an active Codex session restores the reply and command state, including after an accepted follow-up. Open a running Codex Shell row to see its latest output.
- Follow the newest content until the reader scrolls up. Keep the visible Markdown block at its offset through earlier text updates, tool collapse, image sizing, history loads and completion. Returning to the bottom or confirming a send resumes following. Scrolling up after confirmation keeps the reader in place even when attachments finish later.

- The header shows the title (`15px`/600) over one quiet subtitle row (`Main session · Local · path`, separated by `·`); the panel toggles sit together in one capsule. Project Main Sessions hide the redundant inner `Working / Stop` topbar because the composer owns `Stop` and the sidebar dot carries live state.
- **Two-phase process rollup**: While a turn is running, interleaved commentary prose stays visible in chronological order, consecutive completed tool calls collapse into one quiet semantic summary line (`Ran 4 commands, 6 scripts, 3 web searches · 13 steps >`) with a vermilion `N failed` badge whenever any step fails, and the active non-bash tool renders as a single live line (live `bash` keeps its streaming terminal card). External tool names normalize cleanly (`commandExecution` → `Shell` with `/bin/zsh -lc` stripped in summaries; durations right-aligned). Once a turn completes with a final answer, all intermediate thinking, commentary, and tool waves auto-collapse into one quiet disclosure line (`Worked for Xs >`) above the final answer; interrupted or error-only turns without a final answer stay inspectable.
- Message actions (`Edit & resend`, `Fork`, branch arrows) are Lucide icon buttons that appear on hover or keyboard focus; the branch switcher stays visible while a message has branches. Keep their row height and margins (`4px 12px`): changing them moves the transcript when a shorter branch is shown, which `verify-branch-scroll.ts` checks.
- Tables are rounded containers with hairline rows. Muted headers sit `2px` below the chat size (`11 / 12 / 13 / 14px`, default `12px`). Inline code sits on `--vela-fill-quiet`. Links are teal without underline.

### Material and chrome (unchanged from the native pass)

- macOS windows use `vibrancy: 'sidebar'` behind a transparent page (`:root[data-platform="mac"]`). The sidebar is a floating inset glass panel (`8px` gutter, `14px` radius, `--vela-sidebar-glass`, hairline edge); content panes paint their own opaque canvas. An explicit Light/Dark choice also drives `nativeTheme.themeSource`. Other platforms keep a solid sidebar.
- The toolbar has no bottom rule; the `⌘K` palette has no scrim; macOS keeps its native overlay scrollbars. Tool calls are borderless disclosure rows. A Lark group Vela cannot name shows as "Lark group" plus the last six characters of its chat ID, with the full ID in the tooltip and in Settings.
