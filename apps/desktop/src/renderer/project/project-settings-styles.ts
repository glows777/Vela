export const styles = {
  overlay: 'fixed inset-0 z-50 bg-scrim',
  dialog:
    'fixed top-1/2 left-1/2 z-[51] grid grid-cols-[216px_minmax(0,1fr)] w-[min(860px,calc(100vw-32px))] h-[min(600px,calc(100dvh-48px))] overflow-hidden border-0 rounded-dialog bg-paper text-ink shadow-dialog -translate-x-1/2 -translate-y-1/2 focus:outline-none [@media(width<=720px)]:grid-cols-[minmax(0,1fr)] [@media(width<=720px)]:h-[min(680px,calc(100dvh-32px))]',
  navPane:
    'flex flex-col gap-[var(--vela-space-3)] py-[var(--vela-space-4)] px-[var(--vela-space-3)] border-r border-r-line bg-sidebar overflow-y-auto [@media(width<=720px)]:border-r-0 [@media(width<=720px)]:border-b [@media(width<=720px)]:border-b-line',
  projectIdent:
    'flex items-center gap-[8px] pt-[6px] px-[8px] pb-[10px] border-b border-b-line min-w-0',
  identIcon:
    'grid flex-none place-items-center w-[26px] h-[26px] rounded-control bg-canvas border border-paper-edge text-teal',
  identText: 'flex flex-col gap-[1px] min-w-0',
  identName:
    'overflow-hidden text-ink text-[length:var(--vela-text-sm)] font-[650] text-ellipsis whitespace-nowrap',
  identSub: 'text-muted text-[11px]',
  navList:
    'flex flex-col gap-[2px] [@media(width<=720px)]:flex-row [@media(width<=720px)]:flex-wrap',
  navPill:
    'bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  navBtn:
    'relative flex items-center gap-[9px] w-full h-[32px] px-[10px] border-0 rounded-[8px] bg-transparent text-muted text-[length:var(--vela-text-sm)] font-medium text-left transition-[background-color,color] duration-fast ease-vela-out hover:not-aria-[current=page]:bg-menu-hover hover:not-aria-[current=page]:text-ink aria-[current=page]:bg-transparent aria-[current=page]:text-on-nav-selected aria-[current=page]:font-semibold',
  mainPane: 'flex flex-col min-w-0 min-h-0 bg-paper',
  paneHeader:
    'flex flex-none items-center justify-between gap-[var(--vela-space-3)] h-[var(--vela-header-height)] pr-[var(--vela-space-4)] pl-[var(--vela-space-5)] border-b border-b-line',
  paneTitle:
    'm-0 text-ink text-[length:var(--vela-text-base)] font-bold tracking-[-0.015em] text-balance',
  paneHeaderRight: 'flex items-center gap-[var(--vela-space-2)]',
  closeBtn:
    'grid flex-none place-items-center w-[var(--vela-control-xs)] h-[var(--vela-control-xs)] p-0 border-0 rounded-control bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
  paneScroll: 'flex-1 min-h-0 overflow-y-auto p-[var(--vela-space-5)]',
  tabBody: 'flex flex-col gap-[var(--vela-space-4)]',
  groupHeadRow:
    'flex items-center justify-between gap-[var(--vela-space-2)] pt-0 px-[2px] pb-[6px] [&_.vela-ps-group-label]:p-0',
  groupLabel:
    'vela-ps-group-label m-0 pt-0 px-[2px] pb-[6px] text-muted text-[length:var(--vela-text-xs)] font-semibold',
  // Applied alongside groupLabel/card via template literals in project-settings.tsx; ! guarantees override without touching JSX lines.
  dangerLabel: 'text-accent-ink!',
  fileBadge:
    'overflow-hidden max-w-[320px] text-subtle font-mono text-[11px] text-ellipsis whitespace-nowrap',
  card: 'overflow-hidden border border-paper-edge rounded-paper bg-canvas',
  dangerCard:
    'border-[color-mix(in_srgb,var(--vela-accent)_42%,transparent)]! hc:border-accent!',
  row: 'vela-ps-row flex items-center justify-between gap-[var(--vela-space-3)] py-[11px] px-[14px] [&+.vela-ps-row]:border-t-[0.5px] [&+.vela-ps-row]:border-t-hairline',
  rowText: 'flex flex-col gap-[2px] min-w-0',
  rowTitle: 'text-ink text-[length:var(--vela-text-sm)] font-semibold',
  rowSub:
    'text-muted text-[length:var(--vela-text-xs)] leading-[1.4] wrap-anywhere',
  mono: 'font-mono',
  rowControl: 'flex items-center gap-[var(--vela-space-2)] flex-none',
  folderActions:
    'flex flex-wrap items-center justify-end gap-[var(--vela-space-2)]',
  nameInput: 'w-[210px]',
  engineSlots:
    'grid grid-cols-[repeat(2,minmax(0,1fr))] p-[12px] gap-[12px] [&>div]:grid [&>div]:content-start [&>div]:gap-[6px] [&>div]:min-w-0',
  activeBadge:
    'py-[3px] px-[9px] rounded-[var(--vela-radius-pill)] bg-nav-selected text-on-nav-selected text-[11.5px] font-semibold dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  statusBadge: 'text-teal text-[length:var(--vela-text-xs)] font-semibold',
  errorBanner:
    'm-0 py-[8px] px-[12px] border border-paper-edge rounded-control bg-accent-soft text-accent-ink text-[length:var(--vela-text-xs)]',
  usageGrid:
    'grid grid-cols-[repeat(4,minmax(0,1fr))] border border-paper-edge rounded-paper bg-canvas overflow-hidden [@media(width<=720px)]:grid-cols-[minmax(0,1fr)]',
  usageCell:
    'vela-ps-usage-cell flex flex-col gap-[3px] py-[11px] px-[14px] [&+.vela-ps-usage-cell]:border-l [&+.vela-ps-usage-cell]:border-l-rule-list [@media(width<=720px)]:[&+.vela-ps-usage-cell]:border-l-0 [@media(width<=720px)]:[&+.vela-ps-usage-cell]:border-t-[0.5px] [@media(width<=720px)]:[&+.vela-ps-usage-cell]:border-t-hairline',
  usageNum:
    'text-ink font-mono text-[length:var(--vela-text-md)] font-bold tabular-nums',
  usageLabel: 'text-muted text-[11.5px]',
  editorFlush:
    'block w-full min-h-[430px] p-[14px] border-0 bg-canvas text-ink font-mono text-[12.5px] leading-[1.55] resize-y focus:outline-none',
  cardBody: 'py-[12px] px-[14px]',
  checkGrid:
    'grid grid-cols-[repeat(2,minmax(0,1fr))] gap-[8px] [@media(width<=720px)]:grid-cols-[minmax(0,1fr)]',
  memoryGrid:
    'grid grid-cols-[240px_minmax(0,1fr)] gap-[var(--vela-space-3)] items-start [@media(width<=720px)]:grid-cols-[minmax(0,1fr)]',
  noteList: 'm-0 p-0 list-none',
  noteRowBtn:
    'flex flex-col gap-[2px] w-full py-[10px] px-[12px] border-0 bg-transparent text-ink text-left transition-[background-color] duration-fast ease-vela-out hover:bg-menu-hover aria-[current=true]:bg-surface-active',
  noteRowWrap:
    'vela-ps-note-wrap [&+.vela-ps-note-wrap]:border-t-[0.5px] [&+.vela-ps-note-wrap]:border-t-hairline',
  noteTitle:
    'overflow-hidden font-mono text-[12px] font-semibold text-ellipsis whitespace-nowrap',
  noteSub:
    'overflow-hidden text-muted text-[11.5px] text-ellipsis whitespace-nowrap',
  memEditorCard:
    'flex flex-col overflow-hidden border border-paper-edge rounded-paper bg-canvas',
  memEditorHead:
    'flex items-center justify-between gap-[var(--vela-space-2)] py-[8px] px-[12px] border-b-[0.5px] border-b-hairline',
  memMetaGrid:
    'grid grid-cols-[minmax(0,1fr)_124px] gap-[8px] py-[10px] px-[12px] border-b-[0.5px] border-b-hairline',
  memMetaFull: 'col-span-full',
  memInput:
    'w-full h-[var(--vela-control-xs)] px-[9px] border border-paper-edge rounded-control bg-paper text-ink text-[length:var(--vela-text-xs)]',
  memTextarea:
    'w-full min-h-[290px] p-[12px] border-0 bg-canvas text-ink font-sans text-[length:var(--vela-text-sm)] leading-[1.55] resize-y focus:outline-none',
  emptyCopy: 'm-0 p-[14px] text-muted text-[length:var(--vela-text-sm)]',
} as const
