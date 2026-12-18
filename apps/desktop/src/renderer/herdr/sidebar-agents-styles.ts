/** Tailwind class maps for `SidebarAgents` and `SidebarHerdrFooter`, aligned with `sidebar-styles.ts`. */

export const agentSidebarStyles = {
  section: 'flex flex-none flex-col gap-[2px] min-w-0 mt-[14px]',
  machineGroup: 'flex flex-col gap-[2px] min-w-0',
  machineHead:
    'flex items-center gap-[6px] min-h-[22px] mt-[6px] px-[10px] text-subtle text-[11px] font-medium select-none',
  machineDot: 'flex-none size-[6px] rounded-[var(--vela-radius-round)]',
  machineDotOnline: 'bg-live-dot',
  machineDotWarn: 'bg-accent',
  machineDotOffline: 'bg-subtle',
  machineName: 'min-w-0 truncate',
  spaceGroup: 'flex flex-col gap-px min-w-0',
  collapsible: 'grid-cols-[minmax(0,1fr)] min-w-0',
  collapsibleInner: 'min-w-0',
  spaceRow:
    'group/space flex items-center gap-[2px] min-h-[28px] pr-1 pl-[2px] rounded-[8px] text-muted hover:bg-sidebar-hover hover:text-ink [transition:background-color_120ms_var(--vela-ease-standard)]',
  chevronBtn:
    'grid flex-none place-items-center w-5 h-6 p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-subtle cursor-default',
  chevron:
    '[transition:transform_180ms_var(--vela-ease-standard)] data-[open=true]:[transform:rotate(90deg)]',
  spaceToggle:
    'flex flex-1 items-center gap-[6px] min-w-0 h-[26px] pr-1 pl-[2px] border-0 bg-transparent text-inherit text-[length:var(--vela-text-xs)] font-medium text-left cursor-default',
  spaceIcon: 'flex-none text-subtle',
  spaceName: 'flex-1 min-w-0 truncate',
  spaceAdd:
    'grid flex-none place-items-center size-[20px] p-0 border-0 rounded-control bg-transparent text-subtle opacity-0 group-hover/space:opacity-100 focus-visible:opacity-100 cursor-default hover:bg-sidebar-selected hover:text-ink [transition:opacity_120ms_var(--vela-ease-standard),background-color_120ms_var(--vela-ease-standard)]',
  agentList: 'flex flex-col gap-px w-full min-w-0 m-0 p-0 list-none',
  childWrap: 'min-w-0 ml-[15px] pl-[7px] border-l border-l-tree-guide',
  paneChildLast:
    "relative min-w-0 pl-[22px] before:content-[''] before:pointer-events-none before:absolute before:left-[13px] before:top-0 before:w-[8px] before:h-[14px] before:border-l before:border-b before:border-tree-guide before:rounded-bl-[4px]",
  paneChildMid:
    "relative min-w-0 pl-[22px] before:content-[''] before:pointer-events-none before:absolute before:left-[13px] before:top-0 before:bottom-0 before:w-px before:bg-tree-guide after:content-[''] after:pointer-events-none after:absolute after:left-[13px] after:top-[14px] after:w-[8px] after:h-px after:bg-tree-guide",
  agentRow:
    'group/nav-row relative flex items-center gap-[7px] w-full min-w-0 min-h-[28px] pr-[8px] pl-[10px] border-0 rounded-[8px] bg-transparent text-ink text-[length:var(--vela-text-sm)] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected aria-[current=page]:font-semibold [&:hover:not([aria-current=page])]:bg-sidebar-hover [&:active:not([aria-current=page])]:bg-sidebar-selected',
  agentRowChild: 'pl-[8px]',
  terminalRow:
    'group/nav-row relative flex items-center gap-[6px] w-full min-w-0 min-h-[26px] pr-[8px] pl-[18px] border-0 rounded-[8px] bg-transparent text-muted text-[length:var(--vela-text-xs)] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected aria-[current=page]:font-semibold [&:hover:not([aria-current=page])]:bg-sidebar-hover [&:hover:not([aria-current=page])]:text-ink [&:active:not([aria-current=page])]:bg-sidebar-selected',
  termIcon:
    'relative z-[1] flex-none text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  dot: 'relative z-[1] flex-none size-[7px] rounded-[var(--vela-radius-round)]',
  dot_waiting: 'bg-accent',
  dot_running:
    'bg-live-dot animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none',
  dot_unread: 'bg-teal',
  dot_idle: 'bg-line group-aria-[current=page]/nav-row:bg-on-nav-selected-hint',
  agentTitle: 'relative z-[1] flex-1 min-w-0 truncate',
  pinIcon:
    'relative z-[1] flex-none text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  engineTag:
    'relative z-[1] flex-none font-mono text-[10.5px] text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  engineIcon: 'relative z-[1] flex-none',
  terminalsGroup: 'flex flex-col gap-px min-w-0 mt-[2px]',
  terminalsBtn:
    'flex items-center gap-[5px] w-full min-h-[24px] pr-[8px] pl-[10px] border-0 rounded-[8px] bg-transparent text-subtle text-[11px] font-medium text-left cursor-default hover:bg-sidebar-hover hover:text-ink [transition:background-color_120ms_var(--vela-ease-standard)]',
  bucketBtn:
    'flex items-center gap-[6px] w-full min-h-[26px] mt-[6px] px-[6px] border-0 rounded-[8px] bg-transparent text-subtle text-[11px] font-medium text-left cursor-default hover:bg-sidebar-hover hover:text-ink [transition:background-color_120ms_var(--vela-ease-standard)]',
  bucketCount: 'ml-auto font-mono text-[10.5px] tabular-nums text-subtle',
  offlineBox:
    'flex flex-col gap-[3px] mx-[4px] my-[4px] py-[7px] px-[8px] rounded-[8px] bg-fill-quiet',
  offlineTitle:
    'm-0 text-muted text-[length:var(--vela-text-xs)] font-medium leading-[1.35]',
  offlineHint: 'm-0 text-subtle text-[11px] leading-[1.35]',
  code: 'font-mono text-[10.5px] text-ink',
  error:
    'm-0 px-[10px] py-[2px] text-accent-ink text-[11px] leading-[1.35] truncate',
} as const
