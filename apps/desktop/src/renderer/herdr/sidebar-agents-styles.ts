/** Tailwind class maps for `SidebarAgents`, `SidebarTerminalsPopover`, and `SidebarHerdrFooter`. */

export const agentSidebarStyles = {
  section: 'flex flex-none flex-col gap-[2px] min-w-0 mt-[14px]',
  headerActions: 'flex items-center gap-[2px] flex-none',
  sortSelect:
    'min-h-[22px] h-[22px] px-[6px] gap-[3px] rounded-control text-[11px] font-medium text-subtle hover:not-disabled:bg-sidebar-hover hover:not-disabled:text-ink',
  machineGroup: 'flex flex-col gap-[2px] min-w-0',
  machineHead:
    'relative z-[1] flex items-center gap-[6px] min-h-[22px] mt-[10px] first:mt-[2px] px-[8px] font-mono text-subtle text-[11px] font-semibold select-none',
  machineDot: 'flex-none size-[6px] rounded-[var(--vela-radius-round)]',
  machineDotOnline: 'bg-live-dot',
  machineDotWarn: 'bg-accent',
  machineDotOffline: 'bg-subtle',
  machineName: 'min-w-0 truncate',
  spaceList: 'flex flex-col min-w-0',
  spaceGroup: 'flex flex-col gap-px min-w-0 mt-[6px] first:mt-0',
  collapsible: 'grid-cols-[minmax(0,1fr)] min-w-0',
  collapsibleInner: 'min-w-0',
  spaceRow:
    'group/space relative z-[1] flex items-center gap-[2px] min-h-[30px] pr-[4px] pl-[2px] rounded-[8px] text-ink hover:bg-sidebar-hover [transition:background-color_120ms_var(--vela-ease-standard)]',
  chevronBtn:
    'grid flex-none place-items-center w-[18px] h-[24px] p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-subtle cursor-default hover:text-ink [transition:color_120ms_var(--vela-ease-standard)]',
  chevronSpacer: 'flex-none w-[18px] h-[24px]',
  chevron:
    '[transition:transform_180ms_var(--vela-ease-standard)] data-[open=true]:[transform:rotate(90deg)]',
  spaceToggle:
    'flex flex-1 items-center gap-[6px] min-w-0 h-[28px] pr-[4px] pl-[2px] border-0 bg-transparent text-ink text-[13.5px] font-semibold tracking-[-0.01em] text-left cursor-default',
  spaceIcon: 'flex-none text-muted',
  spaceName: 'flex-1 min-w-0 truncate',
  terminalsChip:
    'inline-flex flex-none items-center gap-[3px] h-[20px] px-[6px] rounded-[6px] border border-hairline bg-paper text-subtle font-mono text-[10.5px] leading-none font-medium tabular-nums cursor-default [transition:color_120ms_var(--vela-ease-standard),border-color_120ms_var(--vela-ease-standard),background-color_120ms_var(--vela-ease-standard)] hover:text-ink hover:border-teal aria-expanded:text-ink aria-expanded:border-teal data-[has-active=true]:border-transparent data-[has-active=true]:bg-nav-selected data-[has-active=true]:text-on-nav-selected data-[has-active=true]:font-semibold data-[has-active=true]:dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)] data-[has-active=true]:hover:border-teal data-[has-active=true]:aria-expanded:border-teal',
  terminalsActiveDot:
    'flex-none size-[5px] rounded-[var(--vela-radius-round)] bg-live-dot',
  spaceAdd:
    'grid flex-none place-items-center size-[20px] p-0 border-0 rounded-control bg-transparent text-subtle opacity-0 group-hover/space:opacity-100 focus-visible:opacity-100 cursor-default hover:bg-sidebar-selected hover:text-ink [transition:opacity_120ms_var(--vela-ease-standard),background-color_120ms_var(--vela-ease-standard)]',
  treeList:
    'flex flex-col gap-px min-w-0 mt-[1px] mb-[2px] ml-[11px] pl-[9px] py-0 pr-0 border-l border-l-tree-guide list-none',
  childWrap: 'min-w-0 ml-[11px] pl-[8px] border-l border-l-tree-guide',
  paneChildLast:
    "relative min-w-0 pl-[20px] before:content-[''] before:pointer-events-none before:absolute before:left-[11px] before:top-[-1px] before:w-[8px] before:h-[14px] before:border-l before:border-b before:border-tree-guide before:rounded-bl-[4px]",
  paneChildMid:
    "relative min-w-0 pl-[20px] before:content-[''] before:pointer-events-none before:absolute before:left-[11px] before:top-[-1px] before:bottom-0 before:w-px before:bg-tree-guide after:content-[''] after:pointer-events-none after:absolute after:left-[12px] after:top-[12px] after:w-[7px] after:h-px after:bg-tree-guide",
  agentRow:
    'group/nav-row relative flex items-center gap-[7px] w-full min-w-0 min-h-[27px] pr-[8px] pl-[8px] border-0 rounded-[7px] bg-transparent text-muted text-[12.5px] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected aria-[current=page]:font-medium [&:hover:not([aria-current=page])]:bg-sidebar-hover [&:hover:not([aria-current=page])]:text-ink [&:active:not([aria-current=page])]:bg-sidebar-selected',
  agentRowChild: 'pl-[8px]',
  agentRowPaneChild: 'min-h-[25px] pl-[8px] text-[12px]',
  terminalRow:
    'group/nav-row relative flex items-center gap-[6px] w-full min-w-0 min-h-[26px] pr-[8px] pl-[8px] border-0 rounded-[7px] bg-transparent text-muted text-[12px] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected aria-[current=page]:font-medium [&:hover:not([aria-current=page])]:bg-sidebar-hover [&:hover:not([aria-current=page])]:text-ink [&:active:not([aria-current=page])]:bg-sidebar-selected',
  termIcon:
    'relative z-[1] flex-none text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  agentTitle: 'relative z-[1] flex-1 min-w-0 truncate',
  pinIcon:
    'relative z-[1] flex-none text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  muteIcon:
    'relative z-[1] flex-none text-subtle opacity-75 group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  spaceMuteIcon: 'flex-none text-subtle opacity-75',
  statusGroup: 'flex flex-col gap-px min-w-0 mt-[8px] first:mt-[2px]',
  statusHead:
    'relative z-[1] flex items-center justify-between gap-[6px] min-h-[20px] px-[8px] text-[10.5px] font-semibold uppercase tracking-[0.04em] text-subtle select-none',
  statusCount: 'font-mono text-[10px] font-medium tabular-nums text-subtle',
  statusList: 'flex flex-col gap-px min-w-0 m-0 p-0 list-none',
  statusMeta:
    'relative z-[1] max-w-[74px] truncate text-[10.5px] text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  engineTag:
    'relative z-[1] flex-none font-mono text-[10.5px] text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  engineIcon: 'relative z-[1] flex-none',
  statusMark: 'relative z-[1] flex-none',
  statusMarkBlocked:
    'relative z-[1] flex-none group-aria-[current=page]/nav-row:text-accent-ink',
  bucketBtn:
    'relative z-[1] flex items-center gap-[6px] w-full min-h-[26px] mt-[8px] px-[6px] border-0 rounded-[8px] bg-transparent text-subtle text-[11.5px] font-medium text-left cursor-default hover:bg-sidebar-hover hover:text-ink [transition:background-color_120ms_var(--vela-ease-standard)]',
  bucketCount: 'ml-auto font-mono text-[10.5px] tabular-nums text-subtle',
  popoverPanel:
    'fixed z-[45] w-[252px] max-w-[calc(100dvw-24px)] max-h-[min(320px,55dvh)] flex flex-col rounded-[12px] border-0 bg-popover p-[6px] text-ink shadow-popover backdrop-blur-[28px] backdrop-saturate-[1.8] outline-none origin-top-left',
  popoverHeader:
    'flex items-center justify-between gap-2 px-[8px] pt-[3px] pb-[6px] mb-[2px] border-b border-hairline text-[11px] select-none',
  popoverSpaceName: 'min-w-0 truncate font-medium text-muted',
  popoverCount: 'flex-none text-subtle tabular-nums',
  popoverList:
    'flex flex-col gap-px min-h-0 overflow-y-auto overscroll-contain m-0 p-0 list-none [scrollbar-width:thin] [scrollbar-color:var(--vela-sidebar-selected)_transparent]',
  popoverRow:
    'group/pop-row relative flex items-center gap-[7px] w-full min-w-0 min-h-[28px] px-[8px] border-0 rounded-[7px] bg-transparent text-muted text-[12px] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] aria-[current=page]:bg-nav-selected aria-[current=page]:text-on-nav-selected aria-[current=page]:font-medium aria-[current=page]:dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)] [&:hover:not([aria-current=page])]:bg-sidebar-hover [&:hover:not([aria-current=page])]:text-ink [&:active:not([aria-current=page])]:bg-sidebar-selected',
  popoverTermIcon:
    'flex-none text-subtle group-aria-[current=page]/pop-row:text-on-nav-selected-hint',
  popoverPinIcon:
    'flex-none text-subtle group-aria-[current=page]/pop-row:text-on-nav-selected-hint',
  popoverEngineTag:
    'flex-none font-mono text-[10.5px] text-subtle group-aria-[current=page]/pop-row:text-on-nav-selected-hint',
  offlineBox:
    'flex flex-col gap-[3px] mx-[4px] my-[4px] py-[7px] px-[8px] rounded-[8px] bg-fill-quiet',
  offlineTitle:
    'm-0 text-muted text-[length:var(--vela-text-xs)] font-medium leading-[1.35]',
  offlineHint: 'm-0 text-subtle text-[11px] leading-[1.35]',
  code: 'font-mono text-[10.5px] text-ink',
  error:
    'm-0 px-[10px] py-[2px] text-accent-ink text-[11px] leading-[1.35] truncate',
} as const
