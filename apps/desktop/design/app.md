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
  - Composer and Settings share one Engine and model popover with Vela, Claude Code, Codex and pi segments. Project Settings → General shows Main Session and Worker Threads side by side. Workspace Settings saves choices for new sessions in that pinned directory. An engine change on a conversation with history offers a new Thread or Session with recent transcript excerpts.
  - Bottom composer toolbar supports direct Workspace/folder selection (`Choose folder…`), Model and Thinking level switching, file/image attachments (picker, paste, drag-and-drop), and TUI-parity `/` slash command autocomplete and execution.
  - Left sidebar groups independent sessions under collapsible **Workspace** folders (with vertical tree guide lines and `Quick chats` below). Pinned Workspaces live in `desktop-preferences.json`.
  - Clicking row `+` or pressing `⌘N` creates a blank session immediately with **zero modal**, auto-naming from the first message. Clicking `SESSIONS +` opens a `520px` **Add Workspace** modal.

A blank session in a pinned Git workspace offers a 28px `⎇ Worktree` toggle. First send creates the checkout. Thread cards and the detail header show the branch, dirty state and linked PR. Resolve previews changes before releasing a clean checkout. Delete lists changed paths and local files at risk before accepting a destructive confirmation.

## 2. Layout, Unified Warm Modals & Full-Page Views

- **Flush `52px` Three-Column Titlebar**: All three columns align on a `52px` top rule (`--vela-header-height`, the macOS 26 toolbar height). On macOS (`titleBarStyle: 'hiddenInset'`), traffic lights sit centered in the header at `{ x: 20, y: 19 }` and the top bar is draggable (`-webkit-app-region: drag` with `no-drag` on interactive controls).
- **Right `Threads` Drawer**: Default `464px` on viewports `>= 1280px` and `380px` on `< 1280px` (adapting live on `resize`), draggable `340–620px` (double-click resets), toggled with `⌘I` (`200ms` slide). Shows 3 active groups (`Waiting on you -> Working -> Ready for review`) plus collapsed `▸ Resolved`, drill-in push/pop transitions, **`Resolve` / `Reopen`**, and **`Full view`**.
- **Sidebar Footer**: Compact `Lark on · N groups` status row tucked above the footer, linking directly to `Settings > Lark`, with `Settings ⌘,` pinned at the bottom.
- **Unified Warm Palette Across Modals & Surfaces**:
  - Light: `#f8f8f3` sidebar, `#fffef9` paper/modals, `#ffffff` cards/window, `#143c3e` evergreen ink, `#e26044` vermilion signal, `#c2efcf` mint highlight.
  - Dark: `#0b211f` sidebar, `#143532` paper/modals, `#0f2c2a` cards/window, `#f2eedf` warm cream ink, `#f47c5b` signal, `#c2efcf` mint.
  - Never use cold-gray system surfaces, fake traffic lights inside dialogs, gradient buttons, blurred scrims, or bottom toast banners (use in-place micro-feedback such as `✓ Saved`).
- **`Project Settings` (`860×600`, `216px` left nav)** and compact **`520px` modals** (`New Project`, `Add Workspace`, `Workspace Settings`, `New Routine`) share the `14px` warm paper surface.
- **Full-Page Views**: Global `Settings (⌘,)` stays full-page; global `Memory` uses `warm-canvas` with leading search icon and flush editor; `Home` surfaces `Recent activity` across both active Threads and standalone Workspace Sessions; `Inspector (⌘I)` renders session diagnostics and built-in `todo` progress.

## 3. Native macOS Controls, Atomic Theme & Motion (`yetone/native-feel-skill`)

- **Windowing & Lifecycle**: `show: false` until `ready-to-show` (preventing white flash), `minSize: [800, 600]`, multi-monitor safe persisted `windowBounds` (`1280×820` default), `⌘W` hides the window on macOS while keeping the resident daemon alive (`before-quit` + `ShutdownController` owns actual quit), and Dock `activate` restores/focuses the existing window.
- **Cursor & Selection Discipline**: `cursor: default` and `user-select: none` across all chrome, rows, and buttons (never `cursor: pointer`). Only inputs, textareas, code/pre blocks, and `.selectable` message content allow `user-select: text`. Disable `-webkit-touch-callout`.
- **Custom `28px` / `7px` Warm Controls**: Never use browser `<select>` or unstyled checkboxes. Use `MacPopupMenu` (`28px` / `25px` compact, `7px` radius, `ChevronsUpDown`, translucent `--vela-popover-bg` menu), `MacSegmented` (`24px` active pill in `2px`-padded track), `MacCheckboxTile` (`15×15px` `4px`-radius checkbox inside `8px`-radius warm tile), and restrained `32×18px` `Switch` (`MacSwitch`).
- **Atomic Zero-Flash Theme Switching**: Both explicit theme switches and OS `nativeTheme` updates wrap root theme changes in a two-frame `.theme-switching` class (`transition: none !important`) and sync `BrowserWindow.setBackgroundColor(...)`.
- **Restrained GPU Motion (`120–280ms`, `--vela-ease-standard` `cubic-bezier(0.32, 0.72, 0, 1)`, no overshoot)**: Modals (`190ms` scale-in / `125ms` fade-out), popovers and the `⌘K` palette (scale-fade from the top), sidebar slide on `⌘\\` (`280ms`), outline disclosure (height unfold + chevron rotation, new rows slide in), page switch (`160ms` content fade only, the sidebar stays put), a sent message and a reply that starts streaming rise in (`240ms`), `Thinking…` light sweep, tool and reasoning details reveal, send button pop, rail push/pop, status dot pulse; a history load shows nothing under `250ms`, then a small spinner. Honor `prefers-reduced-motion: reduce` and ban JS smooth-scroll polyfills.
- **Keyboard & Native Menus**: Full-keyboard `⌘K` command palette (`560px`, `↑/↓/↵`, `Esc`) and native main-process context menus (`Menu.buildFromTemplate`) rather than WebKit defaults.

## 4. Native Pass (post-`v0.10.0`): Platform Before Brand

The website's editorial type (Barlow Condensed headlines, red accent bars, wide-tracked uppercase labels, headlines ending in a period, the mincho seal) is **website-only**. Inside the app, hierarchy comes from the system font's size and weight, as in Finder, Mail, Notes, and System Settings on macOS 26. When `system.md` and this section differ, this section wins inside the app.

- **Window material**: macOS windows use `vibrancy: 'sidebar'` behind a transparent page (`:root[data-platform="mac"]`). The sidebar is a floating inset glass panel (`8px` gutter, `14px` radius, `--vela-sidebar-glass` warm tint, hairline edge); content panes paint their own opaque canvas. An explicit Light/Dark choice also drives `nativeTheme.themeSource` so the material matches. Other platforms keep a solid sidebar.
- **Type**: page titles are system `22px`/700 (`--vela-text-page-title`); section and group headings are sentence-case `13px`/600 ink (sidebar groups `11px`/600 secondary). Body text in conversations is `14px`. No display face, no uppercase tracking, no decorative bars. The VELA wordmark appears only in About, first run, and the host-error screen; the sidebar header carries the traffic lights and the collapse button, and a Vela reply is labelled once per turn with a plain "Vela".
- **Lists over cards**: related rows live in one grouped inset container (`--vela-group-bg`, `10px` radius, `0.5px` hairline, inset separators) — Home, Settings, the project start screen, code blocks. Tool calls are borderless disclosure rows. No drop-shadowed cards, no left accent stripes.
- **Controls**: push buttons are `28px`, `8px` radius, `500` weight, with no hover change and a darker face while pressed (AppKit behaviour); borderless toolbar and sidebar buttons tint on hover. Selection and hover use translucent ink (`--vela-sidebar-selected` / `--vela-sidebar-hover`), so they sit correctly on glass. Settings uses System Settings rows: label and note on the left, control on the right.
- **Chrome**: the toolbar has no bottom rule; the `⌘K` palette has no scrim; macOS keeps its native overlay scrollbars (custom scrollbar styling applies to other platforms only). A Lark group Vela cannot name shows as "Lark group" plus the last six characters of its chat ID, with the full ID in the tooltip and in Settings, never as the raw ID in navigation.
