export const styles = {
  panel:
    'vela-threads-panel [--vela-fade-bg:var(--vela-paper)] flex-none flex flex-col m-0 border-0 border-l border-l-line rounded-none bg-paper',
  resizer: 'vela-panel-resizer',
  dragging: 'vela-panel-resizer-dragging',
  head: 'flex flex-none items-center justify-between gap-[var(--vela-space-2)] h-[var(--vela-header-height)] py-0 pr-[10px] pl-3 app-drag',
  headLeft: 'flex items-center gap-2 min-w-0 flex-1',
  title:
    'm-0 text-ink text-[length:var(--vela-text-sm)] font-[650] tracking-[-0.015em]',
  count: 'text-subtle text-[11.5px] tabular-nums',
  actions: 'flex flex-none items-center gap-[2px] app-no-drag',
  storageError:
    'flex items-center justify-between gap-[var(--vela-space-2)] py-[6px] pr-[10px] pl-[14px] border-b border-b-line bg-paper text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.4]',
  storageErrorText: 'flex-1 min-w-0',
  storageErrorDismiss:
    'grid flex-none place-items-center size-[22px] p-0 border-0 rounded-control bg-transparent text-muted cursor-default hover:bg-menu-hover hover:text-ink',
  stage: 'relative flex flex-1 flex-col min-h-0 overflow-hidden',
  body: 'flex flex-1 flex-col gap-[var(--vela-space-3)] min-h-0 py-3 px-[10px] overflow-y-auto',
  detailBody:
    '[--vela-fade-bg:var(--vela-white)] flex flex-1 flex-col min-h-0 bg-canvas',
  group: 'flex flex-col gap-1',
  label:
    'mt-[2px] mr-0 mb-1 ml-2 text-[length:var(--vela-text-xs)] font-semibold',
  labelWaiting: 'text-accent-ink',
  labelWorking: 'text-ink',
  labelDone: 'text-muted',
  resolvedToggle:
    'flex items-center gap-[6px] w-full py-1 px-2 border-0 rounded-control bg-transparent text-muted text-[length:var(--vela-text-xs)] font-semibold text-left cursor-default hover:bg-menu-hover hover:text-ink',
  resolvedChevron:
    'flex-none transition-[transform] duration-[200ms] ease-standard motion-reduce:transition-none',
  resolvedChevronOpen: '[transform:rotate(90deg)]',
  resolvedCount: 'ml-auto tabular-nums',
  list: 'flex flex-col gap-[2px] m-0 p-0 list-none',
  row: 'relative flex flex-col gap-[3px] w-full py-2 px-[10px] border-0 rounded-control bg-transparent text-ink text-left cursor-default [transition:background-color_90ms_var(--vela-ease-out)] hover:bg-menu-hover has-[.vela-thread-row-open[aria-current=true]]:bg-surface-active',
  rowOpen:
    "vela-thread-row-open w-full p-0 border-0 bg-transparent text-inherit cursor-default [text-align:inherit] after:content-[''] after:absolute after:inset-0",
  rowResolved: 'opacity-[0.72]',
  rowTop: 'flex items-center gap-[var(--vela-space-2)] w-full min-w-0',
  rowTitle:
    'flex-1 min-w-0 text-[length:var(--vela-text-sm)] font-semibold truncate',
  chevron: 'flex-none text-muted',
  rowMeta:
    'flex items-center gap-[6px] pl-6 text-muted text-[length:var(--vela-text-xs)] tabular-nums [&_button]:relative',
  emptyState:
    'flex flex-1 flex-col items-center justify-center gap-2 py-7 px-[18px] text-center',
  emptyIcon:
    'grid place-items-center size-[44px] border-[1.5px] border-dashed border-line rounded-[var(--vela-radius-round)] text-muted',
  emptyHeading:
    'mt-1 mx-0 mb-0 text-ink text-[length:var(--vela-text-md)] font-semibold text-balance',
  emptySubtle:
    'm-0 text-muted text-[length:var(--vela-text-xs)] leading-[1.5] max-w-[24ch]',
} as const
