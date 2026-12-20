export const styles = {
  inspector:
    'vela-inspector-panel flex-none flex flex-col min-h-0 border-l border-l-line bg-paper text-ink',
  inspectorMaximized:
    'absolute inset-0 z-[25] w-auto max-w-none border-l-0 shadow-none',
  resizer: 'vela-panel-resizer app-no-drag',
  dragging: 'vela-panel-resizer-dragging',
  head: 'flex flex-none items-center justify-between gap-[var(--vela-space-2)] h-[var(--vela-header-height)] py-0 pr-[10px] pl-[14px] app-drag data-[maximized=true]:data-[sidebar-collapsed=true]:data-[mac=true]:pl-[84px]',
  headActions: 'flex flex-none items-center gap-[2px] app-no-drag',
  tabs: 'flex-none mt-1 mx-3 mb-2 overflow-x-auto max-w-full [&_button]:flex-1 [&_button]:shrink-0 [&_button]:justify-center [&_button]:whitespace-nowrap [&_button]:px-2',
  tabContent:
    'data-[state=active]:flex data-[state=active]:flex-col data-[state=active]:flex-1 data-[state=active]:min-h-0 data-[state=active]:mt-0',
  storageError:
    'flex flex-none items-center justify-between gap-[var(--vela-space-2)] py-[6px] pr-[10px] pl-[14px] border-b border-b-line bg-paper text-accent-ink text-[length:var(--vela-text-xs)] leading-[1.4]',
  storageErrorText: 'flex-1 min-w-0',
  storageErrorDismiss:
    'grid flex-none place-items-center size-[22px] p-0 border-0 rounded-control bg-transparent text-muted cursor-default hover:bg-menu-hover hover:text-ink',
  title:
    'm-0 text-ink text-[length:var(--vela-text-sm)] font-[650] tracking-[-0.015em]',
  closeBtn:
    'grid flex-none place-items-center size-[var(--vela-control-xs)] p-0 border-0 rounded-control bg-transparent text-muted app-no-drag hover:bg-menu-hover hover:text-ink',
  scroll:
    'flex flex-1 flex-col gap-[var(--vela-space-4)] min-h-0 overflow-y-auto p-[var(--vela-space-4)]',
  section: 'flex flex-col gap-[var(--vela-space-2)]',
  secHead: 'flex items-center justify-between gap-[var(--vela-space-2)]',
  secTitle: 'text-muted text-[length:var(--vela-text-xs)] font-semibold',
  secMetric: 'text-ink font-mono text-[11.5px] font-semibold tabular-nums',
  barTrack:
    'w-full h-[6px] overflow-hidden rounded-[var(--vela-radius-pill)] bg-progress-track',
  barFill:
    'h-full rounded-[var(--vela-radius-pill)] bg-teal [transition:width_var(--vela-duration-quick)_var(--vela-ease-out)] motion-reduce:transition-none',
  card: 'overflow-hidden rounded-paper bg-paper shadow-[0_0_0_0.5px_var(--vela-hairline)]',
  kvRow:
    'vela-inspector-kv-row flex items-center justify-between gap-[var(--vela-space-3)] py-2 px-3 [&+.vela-inspector-kv-row]:border-t-[0.5px] [&+.vela-inspector-kv-row]:border-t-hairline',
  k: 'flex-none text-muted text-[length:var(--vela-text-xs)]',
  v: 'text-ink text-[length:var(--vela-text-xs)] font-medium tabular-nums text-right truncate',
  mono: 'font-mono',
  actionRow: 'flex items-center justify-between gap-[var(--vela-space-2)]',
  notice: 'text-teal text-[length:var(--vela-text-xs)] font-semibold',
  error:
    'm-0 py-2 px-[10px] border border-paper-edge rounded-control bg-accent-soft text-accent-ink text-[length:var(--vela-text-xs)]',
  actionList: 'flex flex-col items-start gap-[2px] -ml-2 [&_button]:text-teal',
} as const
