/** Tailwind class maps for `SidebarAgents`, `SidebarTerminalsPopover`, and `SidebarHerdrFooter`. */

export const agentSidebarStyles = {
  section:
    'flex flex-none flex-col gap-[2px] min-w-0 mt-[12px] pt-[10px] border-t border-hairline',
  headerActions: 'flex items-center gap-[2px] flex-none',
  unreadPill:
    'inline-flex flex-none items-center gap-[3px] h-[20px] px-[6px] border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted font-mono text-[10.5px] font-medium leading-none tabular-nums cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] hover:bg-sidebar-hover hover:text-ink',
  unreadPillActive:
    'bg-nav-selected text-on-nav-selected font-semibold dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)] hover:bg-nav-selected hover:text-on-nav-selected',
  unreadEmptyBox:
    'flex items-center justify-between gap-2 px-[10px] py-[6px] text-[length:var(--vela-text-xs)] text-muted',
  unreadShowAll:
    'flex-none border-0 bg-transparent p-0 text-[length:var(--vela-text-xs)] font-medium text-teal cursor-default hover:underline',
  sortTrigger:
    'grid flex-none place-items-center size-[22px] p-0 border-0 rounded-[6px] bg-transparent text-subtle cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] hover:bg-sidebar-hover hover:text-ink active:bg-sidebar-selected aria-expanded:bg-sidebar-hover aria-expanded:text-ink',
  sortTriggerActive: 'text-ink',
  sortMenu:
    'vela-popover fixed mx-0 my-[5px] min-w-[152px] max-w-[calc(100dvw-24px)] overflow-auto rounded-[12px] border-0 bg-popover p-[5px] text-ink shadow-popover overscroll-contain backdrop-blur-[28px] backdrop-saturate-[1.8] origin-top-right [position-area:block-end_span-inline-start] [position-try-fallbacks:flip-block,flip-inline,flip-block_flip-inline] [justify-self:end] [scrollbar-width:thin] [scrollbar-color:var(--vela-sidebar-selected)_transparent]',
  sortOption:
    'relative flex min-h-[26px] w-full items-center justify-between gap-[7px] rounded-[7px] border-0 bg-transparent px-[8px] py-[3px] text-left text-[12.5px] whitespace-nowrap text-inherit cursor-default transition-[color] duration-[90ms] ease-vela-out data-[active]:text-on-nav-selected active:text-on-nav-selected',
  sortOptionLead: 'relative z-[1] flex min-w-0 flex-1 items-center gap-[7px]',
  sortOptionIcon:
    'inline-flex flex-none items-center text-subtle [[data-active]_&]:text-inherit',
  sortOptionCheck:
    'relative z-[1] inline-flex flex-none text-teal [[data-active]_&]:text-inherit',
  machineGroup: 'flex flex-col gap-[2px] min-w-0',
  machineHead:
    'relative z-[1] flex items-center gap-[6px] min-h-[22px] mt-[10px] first:mt-[2px] px-[10px] font-mono text-subtle text-[11px] font-semibold select-none',
  machineDot: 'flex-none size-[6px] rounded-[var(--vela-radius-round)]',
  machineDotOnline: 'bg-live-dot',
  machineDotWarn: 'bg-accent',
  machineDotOffline: 'bg-subtle',
  machineName: 'min-w-0 truncate',
  spaceList: 'flex flex-col min-w-0',
  spaceGroup: 'flex flex-col gap-px min-w-0 mt-[4px] first:mt-[2px]',
  collapsible: 'grid-cols-[minmax(0,1fr)] min-w-0',
  collapsibleInner: 'min-w-0',
  spaceRow:
    'group/space relative z-[1] flex items-center gap-[2px] min-h-[29px] pr-[10px] pl-[2px] rounded-[8px] text-ink hover:bg-sidebar-hover [transition:background-color_120ms_var(--vela-ease-standard)]',
  chevronBtn:
    'grid flex-none place-items-center w-[16px] h-[24px] p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-subtle cursor-default hover:text-ink [transition:color_120ms_var(--vela-ease-standard)]',
  chevronSpacer: 'flex-none w-[16px] h-[24px]',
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
    'grid flex-none place-items-center w-0 h-[20px] overflow-hidden -ml-[2px] p-0 border-0 rounded-control bg-transparent text-subtle opacity-0 group-hover/space:w-[20px] group-hover/space:ml-0 group-hover/space:opacity-100 focus-visible:w-[20px] focus-visible:ml-0 focus-visible:opacity-100 cursor-default hover:bg-sidebar-selected hover:text-ink [transition:opacity_120ms_var(--vela-ease-standard),width_140ms_var(--vela-ease-standard),margin_140ms_var(--vela-ease-standard),background-color_120ms_var(--vela-ease-standard)]',
  treeList:
    'flex flex-col gap-px min-w-0 mt-[1px] mb-[2px] ml-[10px] pl-[10px] py-0 pr-0 border-l border-l-tree-guide list-none',
  childWrap: 'min-w-0 ml-[11px] pl-[8px] border-l border-l-tree-guide',
  paneChildLast:
    "relative min-w-0 pl-[20px] before:content-[''] before:pointer-events-none before:absolute before:left-[11px] before:top-[-1px] before:w-[8px] before:h-[14px] before:border-l before:border-b before:border-tree-guide before:rounded-bl-[4px]",
  paneChildMid:
    "relative min-w-0 pl-[20px] before:content-[''] before:pointer-events-none before:absolute before:left-[11px] before:top-[-1px] before:bottom-0 before:w-px before:bg-tree-guide after:content-[''] after:pointer-events-none after:absolute after:left-[12px] after:top-[12px] after:w-[7px] after:h-px after:bg-tree-guide",
  rowItem: 'group/row relative min-w-0',
  agentRow:
    'group/nav-row relative flex items-center gap-[7px] w-full min-w-0 min-h-[27px] pr-[10px] pl-[8px] border-0 rounded-[7px] bg-transparent text-muted text-[12.5px] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected aria-[current=page]:font-medium [&:hover:not([aria-current=page])]:bg-sidebar-hover [&:hover:not([aria-current=page])]:text-ink [&:active:not([aria-current=page])]:bg-sidebar-selected',
  agentRowHasActions:
    'group-hover/row:pr-[48px] group-focus-within/row:pr-[48px]',
  agentRowChild: 'pl-[8px]',
  agentRowPaneChild: 'min-h-[25px] pl-[8px] text-[12px]',
  terminalRow:
    'group/nav-row relative flex items-center gap-[6px] w-full min-w-0 min-h-[26px] pr-[10px] pl-[8px] border-0 rounded-[7px] bg-transparent text-muted text-[12px] text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected aria-[current=page]:font-medium [&:hover:not([aria-current=page])]:bg-sidebar-hover [&:hover:not([aria-current=page])]:text-ink [&:active:not([aria-current=page])]:bg-sidebar-selected',
  termIcon:
    'relative z-[1] flex-none text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  agentTitle: 'relative z-[1] flex-1 min-w-0 truncate',
  draftIcon:
    'relative z-[1] inline-flex flex-none items-center text-teal opacity-85',
  pinIcon:
    'relative z-[1] flex-none text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  muteIcon:
    'relative z-[1] flex-none text-subtle opacity-75 group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  trailingSlot: 'relative z-[1] inline-flex flex-none items-center gap-[5px]',
  trailingHideOnHover:
    'group-hover/row:opacity-0 group-focus-within/row:opacity-0 [transition:opacity_100ms_var(--vela-ease-standard)]',
  prBadge:
    'inline-flex flex-none items-center gap-[3.5px] h-[16px] px-[5px] rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted font-mono text-[10px] font-medium leading-none tabular-nums group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  prBadgeFailing: 'bg-accent-soft text-accent-ink',
  prCiDot: 'size-[5px] flex-none rounded-[var(--vela-radius-round)]',
  prCiPassing: 'bg-live-dot',
  prCiFailing: 'bg-accent',
  prCiPending: 'bg-subtle',
  worktreeLanded:
    'inline-flex flex-none items-center h-[16px] px-[5px] rounded-[var(--vela-radius-pill)] bg-fill-quiet text-subtle text-[10px] font-medium leading-none group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  worktreeDirtyDot:
    'size-[6px] flex-none rounded-[var(--vela-radius-round)] bg-accent',
  jumpBadge:
    'relative z-[1] inline-flex flex-none items-center justify-center min-w-[17px] h-[17px] px-[4px] rounded-[5px] border border-hairline bg-paper font-mono text-[10px] font-semibold leading-none tabular-nums text-muted shadow-[0_1px_1px_rgba(0,0,0,0.04)]',
  rowHoverActions:
    'pointer-events-none absolute right-[4px] top-1/2 z-[2] flex -translate-y-1/2 items-center gap-[2px] opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 [transition:opacity_100ms_var(--vela-ease-standard)]',
  rowHoverActionBtn:
    'grid flex-none place-items-center size-[20px] p-0 border-0 rounded-[5px] bg-transparent text-subtle cursor-default [transition:background-color_100ms_var(--vela-ease-standard),color_100ms_var(--vela-ease-standard)] hover:bg-sidebar-selected hover:text-ink disabled:opacity-40',
  rowHoverActionDanger: 'hover:text-accent-ink',
  spaceMuteIcon: 'flex-none text-subtle opacity-75',
  groupSection: 'flex flex-col min-w-0 mt-[6px] first:mt-[2px]',
  statusMeta:
    'relative z-[1] max-w-[74px] truncate text-[10.5px] tabular-nums text-subtle opacity-82 group-aria-[current=page]/nav-row:text-on-nav-selected-hint group-aria-[current=page]/nav-row:opacity-100',
  engineTag:
    'relative z-[1] flex-none font-mono text-[10.5px] text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint',
  engineIcon: 'relative z-[1] flex-none',
  statusMark: 'relative z-[1] flex-none',
  statusMarkBlocked:
    'relative z-[1] flex-none group-aria-[current=page]/nav-row:text-accent-ink',
  bucketBtn:
    'relative z-[1] flex items-center gap-[6px] w-full min-h-[26px] pl-[4px] pr-[10px] border-0 rounded-[7px] bg-transparent text-muted text-[12px] font-medium text-left cursor-default hover:bg-sidebar-hover hover:text-ink [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)]',
  archivedTrigger:
    'group/nav-row relative flex items-center gap-[6px] w-full min-h-[26px] pl-[8px] pr-[10px] border-0 rounded-[7px] bg-transparent text-muted text-[12px] font-medium text-left cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected [&:hover:not([aria-current=page])]:bg-sidebar-hover [&:hover:not([aria-current=page])]:text-ink',
  bucketCount:
    'ml-auto font-mono text-[10.5px] font-medium tabular-nums text-subtle opacity-78',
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
