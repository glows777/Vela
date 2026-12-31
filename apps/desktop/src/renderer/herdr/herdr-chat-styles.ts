/** Tailwind class maps for `HerdrChatView` and `TerminalPane` using `--vela-*` tokens. */

export const chatStyles = {
  shell: 'relative flex flex-1 min-w-0 min-h-0 bg-canvas text-ink',
  main: 'relative flex flex-1 flex-col min-w-0 min-h-0 @container',
  topbar:
    'flex flex-none items-center justify-between gap-1.5 @[420px]:gap-3 h-[var(--vela-header-height)] px-2.5 @[420px]:px-5 app-drag data-[sidebar-collapsed=true]:data-[mac=true]:pl-[84px]',
  sidebarToggle:
    'grid flex-none place-items-center size-[28px] p-0 border-0 rounded-[8px] bg-transparent text-muted hover:bg-menu-hover hover:text-ink active:bg-sidebar-selected app-no-drag',
  topbarLeft: 'flex items-center gap-1.5 @[420px]:gap-2 min-w-0 app-no-drag',
  topbarRight:
    'flex items-center gap-0.5 @[420px]:gap-1.5 flex-none app-no-drag',
  titleGroup: 'flex flex-col min-w-0',
  titleRow: 'group/title flex items-center gap-1.5 min-w-0',
  title:
    'm-0 [min-inline-size:min(100%,4ch)] text-ink text-[15px] font-semibold tracking-[-0.015em] leading-[1.2] truncate cursor-default select-none',
  renameBtn:
    'hidden @[420px]:grid flex-none place-items-center w-0 h-[22px] overflow-hidden -ml-1.5 p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-subtle opacity-0 group-hover/title:w-[22px] group-hover/title:ml-0 group-hover/title:opacity-100 focus-visible:w-[22px] focus-visible:ml-0 focus-visible:opacity-100 hover:bg-menu-hover hover:text-ink [transition:opacity_120ms_var(--vela-ease-standard),width_140ms_var(--vela-ease-standard),margin_140ms_var(--vela-ease-standard),background-color_120ms_var(--vela-ease-standard)]',
  subtitle:
    'm-0 text-muted font-mono text-[11px] leading-[1.3] truncate max-w-[360px]',
  machinePill:
    "hidden @[380px]:inline-flex items-center gap-[5px] flex-none px-0.5 text-subtle font-mono text-[11px] font-medium leading-none select-none before:content-[''] before:size-[5px] before:rounded-[var(--vela-radius-round)] before:bg-live-dot",
  finishedBadge:
    "hidden @[380px]:inline-flex items-center gap-[5px] flex-none px-0.5 text-subtle font-mono text-[11px] font-medium leading-none select-none before:content-[''] before:size-[5px] before:rounded-[var(--vela-radius-round)] before:bg-subtle",
  bgTasksWrap: 'relative flex-none',
  bgTasksBtn:
    'inline-flex items-center gap-1 h-[24px] px-[9px] border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-ink text-[11px] font-medium shadow-[inset_0_0_0_0.5px_var(--vela-hairline)] [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] hover:bg-sidebar-hover aria-expanded:bg-nav-selected aria-expanded:text-on-nav-selected',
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
  modeSwitch:
    '[&>label]:h-[22px] @[420px]:[&>label]:h-[24px] [&>label]:px-1.5 @[460px]:[&>label]:px-2.5 [&>label]:gap-1 @[460px]:[&>label]:gap-1.5 [&>label>span:last-child]:sr-only @[460px]:[&>label>span:last-child]:not-sr-only',
  topbarDivider: 'h-3.5 w-px flex-none bg-hairline mx-0.5',
  inspectorBtn:
    'inline-flex flex-none items-center justify-center gap-1 min-w-[24px] @[420px]:min-w-[28px] h-[24px] @[420px]:h-[28px] px-1 @[420px]:px-1.5 border border-transparent rounded-[8px] bg-transparent text-muted text-[length:var(--vela-text-xs)] font-medium hover:bg-menu-hover hover:text-ink data-[active=true]:bg-nav-selected data-[active=true]:text-on-nav-selected data-[active=true]:font-semibold [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)]',
  dirtyBadge: 'font-mono text-[10.5px] font-semibold leading-none tabular-nums',
  moreWrap: 'relative flex-none',
  moreMenu:
    'absolute right-0 top-[calc(100%+6px)] z-30 min-w-[216px] max-h-[min(320px,50vh)] overflow-y-auto p-1 rounded-inner border border-paper-edge bg-paper shadow-popover',
  moreMenuItem:
    'flex w-full items-center justify-between gap-3 px-2.5 py-1.5 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-left text-[length:var(--vela-text-xs)] font-medium text-ink cursor-default hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none',
  moreMenuItemLeft: 'inline-flex items-center gap-2 min-w-0',
  moreMenuHint: 'flex-none font-mono text-[10.5px] text-subtle',
  paneSwitcher:
    'inline-flex items-center gap-[2px] flex-none m-0 min-w-0 h-[26px] p-[2px] rounded-[var(--vela-radius-md)] border border-hairline bg-fill-quiet',
  paneBtn:
    'inline-flex items-center justify-center min-w-[20px] @[420px]:min-w-[22px] h-[20px] px-1 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted font-mono text-[11px] font-medium tabular-nums leading-none cursor-default hover:text-ink hover:bg-menu-hover data-[active=true]:bg-paper data-[active=true]:text-ink data-[active=true]:font-semibold data-[active=true]:shadow-tab [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)]',
  stageContainer: 'relative flex flex-1 flex-col min-h-0 min-w-0 isolate',
  terminalStage: 'flex flex-1 flex-col min-h-0 min-w-0',
  terminalStageHidden: 'invisible pointer-events-none absolute inset-0 -z-10',
  terminalNoticeSlot:
    'flex-none px-4 py-1.5 border-b border-b-hairline bg-canvas',
  terminalStagePane: 'flex flex-1 min-h-0 p-2.5',
  bannerSlot:
    'flex-none w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-2',
  stageWrap: 'flex flex-1 flex-col min-h-0 min-w-0',
  stageCentered: 'overflow-y-auto py-6 pb-10',
  stageInner: 'flex flex-1 flex-col min-h-0 min-w-0',
  stageInnerCentered: 'my-auto flex-none',
  body: 'flex flex-1 flex-col min-h-0 min-w-0 overflow-hidden',
  loadingBody:
    'flex flex-1 items-center justify-center gap-2 px-5 text-muted text-[length:var(--vela-text-sm)]',
  tier2Body: 'flex flex-1 flex-col min-h-0 px-5 pb-3',
  approvalSlot:
    'flex-none w-full max-h-[33vh] overflow-y-auto px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-2',
  liveRow:
    'flex flex-none items-center gap-2 w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-1.5 text-muted text-[length:var(--vela-text-xs)]',
  composerDock:
    'flex flex-none flex-col gap-1.5 w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-4 pt-1',
  composerInner: 'w-full',
  engineBadge:
    'inline-flex items-center gap-1.5 min-w-0 max-w-[260px] px-2 h-6 text-subtle font-mono text-[11px] select-none',
  attachBtn:
    'grid place-items-center size-7 p-0 border-0 rounded-[var(--vela-radius-md)] bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
  noticeRow: 'px-2 text-accent-ink text-[length:var(--vela-text-xs)]',
  drawer:
    'relative flex flex-none flex-col min-h-0 border-l border-l-line bg-paper text-ink data-[dragging=true]:transition-none',
  drawerMaximized: 'absolute inset-0 z-[25] w-auto max-w-none border-l-0',
  drawerResizer: 'vela-panel-resizer app-no-drag',
  drawerDragging: 'vela-panel-resizer-dragging',
  drawerHead:
    'flex flex-none items-center justify-between gap-2 h-[var(--vela-header-height)] px-3.5 border-b border-b-hairline data-[maximized=true]:app-drag data-[maximized=true]:data-[sidebar-collapsed=true]:data-[mac=true]:pl-[84px]',
  drawerHeadLeft: 'flex min-w-0 flex-1 items-baseline gap-2',
  drawerTitle:
    'm-0 flex-none text-ink text-[length:var(--vela-text-sm)] font-semibold tracking-[-0.015em]',
  drawerMeta:
    'min-w-0 truncate font-mono text-[11px] font-normal text-subtle tabular-nums',
  drawerActions: 'flex flex-none items-center gap-1 app-no-drag',
  drawerClose:
    'grid flex-none place-items-center size-[var(--vela-control-xs)] p-0 border-0 rounded-control bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
  drawerBody: 'flex flex-1 flex-col min-h-0 overflow-hidden',
} as const

export const terminalStyles = {
  root: 'relative flex flex-1 flex-col min-h-0 min-w-0 overflow-hidden rounded-inner border border-terminal-border bg-inverse text-on-inverse',
  rootCompact: 'h-[220px] flex-none',
  statusBar:
    'flex flex-none items-center justify-between gap-2 h-7 px-2.5 border-b border-b-terminal-border bg-inverse-raised text-[11px] text-terminal-tool select-none',
  statusBarOverlay: 'absolute top-0 inset-x-0 z-10',
  statusText: 'font-mono text-[10.5px] text-terminal-tool truncate',
  reconnectBtn:
    'px-2.5 py-0.5 border border-terminal-border rounded-[var(--vela-radius-pill)] bg-transparent text-on-inverse text-[11px] font-medium hover:opacity-85',
  controlsWrap: 'absolute top-2.5 right-2.5 z-20',
  controlsPill:
    'inline-flex items-center h-[26px] px-1 gap-0.5 border border-terminal-border rounded-[var(--vela-radius-pill)] bg-inverse-raised text-terminal-tool text-[11px] font-medium leading-none shadow-bash backdrop-blur-[12px] select-none transition-opacity duration-micro ease-standard',
  controlsBtn:
    'grid flex-none place-items-center size-[20px] p-0 border-0 rounded-full bg-transparent text-inherit cursor-default transition-opacity duration-micro ease-standard hover:opacity-100 opacity-80 disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring',
  controlsSizeBtn:
    'inline-flex items-center justify-center min-w-[40px] h-[20px] px-1 border-0 rounded-[var(--vela-radius-pill)] bg-transparent font-mono text-[11px] font-medium tabular-nums leading-none whitespace-nowrap cursor-default transition-opacity duration-micro ease-standard hover:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring',
  controlsDivider: 'w-px h-3.5 mx-0.5 flex-none opacity-65',
  controlsMenuBtn:
    'relative grid flex-none place-items-center size-[20px] p-0 border-0 rounded-full bg-transparent text-inherit cursor-default transition-opacity duration-micro ease-standard hover:opacity-100 opacity-85 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring',
  controlsMenu:
    'absolute top-[calc(100%+6px)] right-0 z-20 min-w-[172px] p-[5px] rounded-[12px] border border-line bg-popover text-ink shadow-popover backdrop-blur-[24px] backdrop-saturate-[1.6] select-none',
  controlsMenuItem:
    'flex w-full items-center justify-between gap-2 min-h-[28px] px-2.5 py-1 border-0 rounded-[7px] bg-transparent text-left text-[length:var(--vela-text-sm)] font-normal text-ink whitespace-nowrap cursor-default transition-colors duration-[90ms] ease-vela-out hover:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none',
  controlsMenuItemMain: 'inline-flex items-center gap-2 min-w-0',
  controlsMenuDot: 'size-1.5 flex-none rounded-full bg-ink',
  findBar:
    'absolute top-2 right-2 z-30 flex items-center gap-1 max-w-[min(320px,calc(100%-16px))] py-1 pr-[6px] pl-[10px] border rounded-inner shadow-popover backdrop-blur-[16px]',
  findInput:
    'flex-[1_1_140px] min-w-[80px] h-6 p-0 border-0 bg-transparent font-mono text-[12px] outline-none placeholder:opacity-55',
  findCount:
    'flex-none px-1 font-mono text-[11px] tabular-nums whitespace-nowrap select-none',
  findBtn:
    'grid flex-none place-items-center size-6 p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent cursor-default [&:hover:not(:disabled)]:opacity-100 opacity-75 disabled:opacity-35',
  viewportWrap: 'relative flex-1 min-h-0 min-w-0 p-2 overflow-hidden',
  viewportWrapScrollable: 'vela-terminal-scroll overflow-auto',
  viewport: 'w-full h-full min-h-0 min-w-0',
} as const
