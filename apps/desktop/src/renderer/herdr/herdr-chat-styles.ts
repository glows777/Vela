/** Tailwind class maps for `HerdrChatView` and `TerminalPane` using `--vela-*` tokens. */

export const chatStyles = {
  shell: 'flex flex-1 min-w-0 min-h-0 bg-canvas text-ink',
  main: 'relative flex flex-1 flex-col min-w-0 min-h-0 @container',
  topbar:
    'flex flex-none items-center justify-between gap-2 @[420px]:gap-3 h-[var(--vela-header-height)] px-3 @[420px]:px-5 app-drag data-[sidebar-collapsed=true]:data-[mac=true]:pl-[84px]',
  sidebarToggle:
    'grid flex-none place-items-center size-[28px] p-0 border-0 rounded-[var(--vela-radius-pill)] bg-transparent text-muted hover:bg-fill-quiet hover:text-ink active:bg-sidebar-selected app-no-drag',
  topbarLeft: 'flex items-center gap-2 min-w-0 app-no-drag',
  topbarRight: 'flex items-center gap-1 @[420px]:gap-1.5 flex-none app-no-drag',
  titleGroup: 'flex flex-col min-w-0',
  titleRow: 'flex items-center gap-2 min-w-0',
  title:
    'm-0 text-ink text-[length:var(--vela-text-md)] font-bold tracking-[-0.015em] truncate',
  subtitle:
    'm-0 text-muted font-mono text-[11px] leading-[1.3] truncate max-w-[360px]',
  machinePill:
    'inline-flex items-center gap-1 flex-none h-[22px] px-2 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted font-mono text-[11px] font-medium',
  bgTasksWrap: 'relative flex-none',
  bgTasksBtn:
    'inline-flex items-center gap-1.5 h-[22px] px-2 border border-hairline rounded-[var(--vela-radius-pill)] bg-paper text-muted text-[11px] font-medium hover:bg-menu-hover hover:text-ink',
  bgTasksPopover:
    'absolute left-0 top-[calc(100%+6px)] z-20 w-[300px] max-h-[280px] overflow-y-auto p-2 rounded-inner border border-paper-edge bg-paper shadow-popover',
  bgTasksHeader:
    'px-2 py-1 text-[11px] font-semibold text-muted border-b border-b-hairline mb-1',
  bgTaskRow:
    'flex flex-col gap-0.5 px-2 py-1.5 rounded-[var(--vela-radius-sm)] hover:bg-menu-hover',
  bgTaskTitle:
    'flex items-center justify-between gap-2 text-xs text-ink font-medium',
  bgTaskState: 'font-mono text-[10.5px] text-muted flex-none',
  bgTaskMsg: 'text-[11px] text-muted truncate',
  toggleBtn:
    'inline-flex items-center gap-1.5 h-[28px] px-2 @[420px]:px-2.5 border border-transparent rounded-[var(--vela-radius-md)] bg-transparent text-muted text-[length:var(--vela-text-xs)] font-medium hover:bg-menu-hover hover:text-ink data-[active=true]:bg-nav-selected data-[active=true]:text-on-nav-selected',
  toggleLabel: 'sr-only @[420px]:not-sr-only',
  bannerSlot:
    'flex-none w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-2',
  body: 'flex flex-1 flex-col min-h-0 min-w-0 overflow-hidden',
  loadingBody:
    'flex flex-1 items-center justify-center gap-2 px-5 text-muted text-[length:var(--vela-text-sm)]',
  tier2Body: 'flex flex-1 flex-col min-h-0 px-5 pb-3',
  approvalSlot:
    'flex-none w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-2',
  liveRow:
    'flex flex-none items-center gap-2 w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-1.5 text-muted text-[length:var(--vela-text-xs)]',
  liveDot:
    'inline-block size-[6px] flex-none rounded-[var(--vela-radius-round)] bg-live-dot',
  composerDock:
    'flex flex-none flex-col gap-1.5 w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-4 pt-1',
  composerInner: 'w-full',
  engineBadge:
    'inline-flex items-center gap-1.5 px-2 h-6 text-subtle font-mono text-[11px] select-none',
  attachBtn:
    'grid place-items-center size-7 p-0 border-0 rounded-[var(--vela-radius-md)] bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
  pendingRow: 'flex items-center gap-1.5 px-2 text-muted text-[11px]',
  noticeRow: 'px-2 text-accent-ink text-[length:var(--vela-text-xs)]',
  drawer:
    'relative flex flex-none flex-col min-h-0 border-l border-l-line bg-paper text-ink',
  drawerResizer: 'vela-panel-resizer app-no-drag',
  drawerDragging: 'vela-panel-resizer-dragging',
  drawerHead:
    'flex flex-none items-center justify-between gap-2 h-[var(--vela-header-height)] px-3.5 border-b border-b-hairline',
  drawerTitle:
    'm-0 text-ink text-[length:var(--vela-text-sm)] font-semibold tracking-[-0.015em]',
  drawerClose:
    'grid flex-none place-items-center size-[var(--vela-control-xs)] p-0 border-0 rounded-control bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
  drawerBody: 'flex flex-1 flex-col min-h-0 overflow-hidden',
  drawerChangesBody: 'flex-1 min-h-0 overflow-y-auto p-3.5',
} as const

export const terminalStyles = {
  root: 'flex flex-1 flex-col min-h-0 min-w-0 overflow-hidden rounded-inner border border-terminal-border bg-inverse text-on-inverse',
  rootCompact: 'h-[220px] flex-none',
  toolbar:
    'flex flex-none items-center justify-between gap-2 h-8 px-2.5 border-b border-b-terminal-border bg-inverse-raised text-[11px] text-terminal-tool select-none',
  toolbarLeft: 'flex items-center gap-2 min-w-0',
  toolbarRight: 'flex items-center gap-1.5 flex-none',
  modeGroup:
    'inline-flex items-center m-0 p-0.5 rounded-[var(--vela-radius-sm)] bg-inverse border border-terminal-border',
  modeBtn:
    'px-2 py-0.5 border-0 rounded-[4px] bg-transparent text-terminal-tool text-[11px] font-medium hover:text-on-inverse data-[active=true]:bg-nav-selected data-[active=true]:text-on-nav-selected',
  statusText: 'font-mono text-[10.5px] text-terminal-tool truncate',
  reconnectBtn:
    'px-2 py-0.5 border border-terminal-border rounded-[4px] bg-transparent text-on-inverse text-[11px] font-medium hover:bg-inverse',
  viewportWrap: 'relative flex-1 min-h-0 min-w-0 p-2 overflow-hidden',
  viewport: 'w-full h-full min-h-0 min-w-0',
  observeHint:
    'pointer-events-none absolute right-3 bottom-2 px-2 py-0.5 rounded-[var(--vela-radius-pill)] bg-inverse-raised border border-terminal-border text-terminal-tool text-[10.5px] opacity-85',
} as const
