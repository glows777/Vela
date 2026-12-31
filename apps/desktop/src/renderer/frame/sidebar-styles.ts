export const styles = {
  sidebar:
    'vela-sidebar relative z-[2] flex min-w-0 min-h-0 bg-canvas text-ink',
  resizer: 'vela-sidebar-resizer app-no-drag',
  resizerDragging: 'vela-sidebar-resizer-dragging',
  // Use an arbitrary box-shadow property rather than shadow-sidebar so computed boxShadow
  // matches tokens.json verbatim (including `none` in high-contrast) without TW4's empty slots.
  panel:
    'vela-sidebar-panel flex flex-1 flex-col min-w-[calc(var(--vela-sidebar-width)-var(--vela-space-2))] min-h-0 overflow-hidden border border-sidebar-edge rounded-sidebar bg-sidebar [box-shadow:var(--vela-sidebar-shadow)]',
  windowDrag:
    'flex flex-none items-center justify-end gap-1 h-[calc(var(--vela-header-height)-var(--vela-space-4)-2px)] py-0 pr-[var(--vela-space-2)] pl-[80px] app-drag',
  collapseBtn:
    'grid flex-none place-items-center w-[30px] h-[28px] p-0 border-0 rounded-[var(--vela-radius-md)] bg-transparent text-muted [transition:background-color_120ms_var(--vela-ease-standard)] app-no-drag hover:bg-sidebar-hover hover:text-ink active:bg-sidebar-selected',
  brand:
    'flex flex-none items-center gap-2 pt-[2px] px-[var(--vela-space-3)] pb-[10px] text-[21px]',
  brandFace:
    'size-[22px] rounded-[var(--vela-radius-round)] ring-1 ring-hairline dark:ring-white/15',
  controls:
    'flex flex-none items-center gap-[6px] pt-[6px] px-[var(--vela-space-2)] pb-[10px]',
  searchTrigger:
    'flex flex-1 items-center gap-[7px] min-w-0 h-[var(--vela-control-xs)] px-[10px] border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted text-[length:var(--vela-text-sm)] text-left shadow-[inset_0_0_0_0.5px_var(--vela-hairline)] cursor-default [transition:background-color_120ms_var(--vela-ease-out),color_120ms_var(--vela-ease-out),box-shadow_120ms_var(--vela-ease-out)] hover:bg-sidebar-selected hover:text-ink active:bg-sidebar-selected',
  searchLabel: 'flex-1 min-w-0 truncate',
  searchShortcut: 'flex-none text-muted text-[11.5px] tabular-nums',
  newIconBtn:
    'grid flex-none place-items-center size-[var(--vela-control-xs)] p-0 border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted shadow-[inset_0_0_0_0.5px_var(--vela-hairline)] cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard),box-shadow_120ms_var(--vela-ease-standard)] hover:bg-sidebar-selected hover:text-ink active:bg-sidebar-selected',
  inner:
    'flex flex-1 flex-col min-h-0 overflow-y-auto pt-0 px-[var(--vela-space-2)] pb-[14px] [mask-image:linear-gradient(to_bottom,#000_calc(100%-14px),transparent)] hc:[mask-image:none]',
  nav: 'flex flex-col gap-[2px]',
  projects:
    'flex flex-none flex-col gap-[2px] mt-[12px] pt-[10px] border-t border-hairline',
  sectionHead:
    'vela-sidebar-section-head relative flex items-center justify-between min-h-[24px] pr-[6px] pb-[2px] pl-[10px]',
  label:
    'm-0 text-subtle text-[10.5px] font-semibold uppercase tracking-[0.06em]',
  add: 'vela-sidebar-add grid flex-none place-items-center size-[22px] p-0 border-0 rounded-[6px] bg-transparent text-subtle cursor-default [transition:opacity_140ms_var(--vela-ease-standard),background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] hover:bg-sidebar-hover hover:text-ink active:bg-sidebar-selected',
  list: 'flex flex-col gap-[2px] m-0 p-0 list-none',
  /* Mint marks where you are. */
  navPill:
    'bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  row: 'group/nav-row relative flex items-center gap-2 w-full min-h-[30px] px-[10px] border-0 rounded-[8px] bg-transparent text-ink text-[length:var(--vela-text-sm)] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] aria-[current=page]:bg-nav-selected aria-[current=page]:text-on-nav-selected aria-[current=page]:font-semibold aria-[current=page]:dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)] [&:hover:not(:disabled):not([aria-current=page])]:bg-sidebar-hover [&:active:not(:disabled):not([aria-current=page])]:bg-sidebar-selected [&:disabled]:text-muted',
  rowPill:
    'aria-[current=page]:bg-transparent aria-[current=page]:dark:shadow-none',
  rowHint:
    'relative z-[1] flex-none text-subtle text-[11.5px] tabular-nums group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  icon: 'relative z-[1] inline-flex flex-none text-teal group-aria-[current=page]/nav-row:text-inherit',
  badge:
    'relative z-[1] inline-flex flex-none items-center justify-center min-w-[17px] h-[17px] px-[5px] rounded-[var(--vela-radius-pill)] bg-accent-ink text-on-accent text-[11px] font-semibold tabular-nums group-aria-[current=page]/nav-row:bg-on-nav-selected group-aria-[current=page]/nav-row:text-nav-selected',
  jumpBadge:
    'relative z-[1] inline-flex flex-none items-center justify-center min-w-[17px] h-[17px] px-[4px] rounded-[5px] border border-hairline bg-paper font-mono text-[10px] font-semibold leading-none tabular-nums text-muted shadow-[0_1px_1px_rgba(0,0,0,0.04)]',
  dot: 'relative z-[1] flex-none size-[7px] mx-[3px] rounded-[var(--vela-radius-round)]',
  dot_waiting: 'bg-accent group-aria-[current=page]/nav-row:bg-on-nav-selected',
  dot_running:
    'bg-live-dot animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none',
  dot_idle: 'bg-transparent',
  statusMark: 'relative z-[1] flex-none',
  statusMarkBlocked:
    'relative z-[1] flex-none group-aria-[current=page]/nav-row:text-accent-ink',
  rowLabel: 'relative z-[1] flex-auto min-w-0 truncate',
  empty: 'm-0 py-[6px] px-[10px] text-muted text-[length:var(--vela-text-xs)]',
  footer:
    'flex flex-col gap-[2px] mt-auto p-[var(--vela-space-2)] border-t border-t-sidebar-edge',
  footerBottom:
    'flex items-center gap-[4px] min-w-0 [&>button:first-child]:flex-1 [&>button:first-child]:min-w-0',
  larkRow:
    'group/lark flex items-center gap-[7px] w-full min-h-[28px] px-[10px] border-0 rounded-[8px] bg-transparent text-muted text-[length:var(--vela-text-xs)] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] hover:bg-sidebar-hover hover:text-ink data-[connected=true]:text-teal',
  connectionDot:
    'flex-none size-[6px] rounded-[var(--vela-radius-round)] bg-subtle group-data-[connected=true]/lark:bg-live-dot group-data-[connected=true]/lark:shadow-[0_0_0_2px_var(--vela-live-soft)]',
  larkText: 'text-[length:var(--vela-text-xs)] whitespace-nowrap',
  larkGroups: 'ml-auto text-subtle text-[11px] tabular-nums whitespace-nowrap',
  connectionError:
    'm-0 pt-0 px-[10px] pb-1 text-accent-ink text-[11px] truncate',
  unnamed: 'text-muted',
  workspaceList: 'flex flex-col gap-[2px]',
  workspaceGroup: 'vela-ws-group flex flex-col gap-px',
  workspaceRow:
    'vela-ws-row flex items-center gap-[2px] min-h-[30px] pr-1 pl-[2px] rounded-[8px] [transition:background-color_120ms_var(--vela-ease-standard)]',
  chevronBtn:
    'vela-ws-chevron-btn grid flex-none place-items-center w-5 h-6 p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent cursor-default',
  chevron:
    '[transition:transform_200ms_var(--vela-ease-standard)] data-[open=true]:[transform:rotate(90deg)]',
  workspaceOpen:
    'vela-ws-open flex flex-1 items-center gap-[7px] min-w-0 h-[28px] pr-1 pl-[2px] border-0 bg-transparent text-[length:var(--vela-text-sm)] font-medium text-left cursor-default',
  workspaceIcon: 'vela-ws-icon flex-none',
  workspaceCount: 'vela-ws-count flex-none text-[11px] tabular-nums',
  workspaceAdd:
    'vela-ws-add grid flex-none place-items-center size-[22px] p-0 border-0 rounded-control cursor-default [transition:opacity_140ms_var(--vela-ease-standard)]',
  treeList:
    'flex flex-col gap-px mt-px mr-0 mb-1 ml-3 py-0 pr-0 pl-2 border-l border-l-tree-guide list-none',
  treeRow:
    'vela-ws-tree-row relative flex items-center gap-[7px] w-full min-h-[28px] pr-2 pl-[10px] border-0 rounded-[8px] bg-transparent text-ink text-[length:var(--vela-text-sm)] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] [&:hover:not([aria-current=page])]:bg-sidebar-hover aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected aria-[current=page]:font-semibold data-[older]:mt-[5px]',
  srOnly:
    'absolute size-px overflow-hidden [clip-path:inset(50%)] whitespace-nowrap',
  moreBar:
    'vela-sidebar-more-bar flex items-center mt-0 mr-px mb-1 ml-5 scroll-mb-[5px]',
  all: 'vela-sidebar-more-all',
} as const
