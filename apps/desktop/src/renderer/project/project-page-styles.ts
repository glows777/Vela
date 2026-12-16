export const styles = {
  page: 'relative flex flex-1 h-full min-h-0 min-w-0',
  center: 'flex flex-1 flex-col min-w-0 min-h-0 bg-canvas',
  centerBody:
    "flex flex-1 min-w-0 min-h-0 aria-busy:items-center aria-busy:justify-center aria-busy:after:content-[''] aria-busy:after:w-[18px] aria-busy:after:h-[18px] aria-busy:after:border-2 aria-busy:after:border-line aria-busy:after:border-t-muted aria-busy:after:rounded-[var(--vela-radius-round)] aria-busy:after:opacity-0 aria-busy:after:animate-[vela-busy-appear_1ms_linear_250ms_forwards,vela-busy-spin_0.8s_linear_infinite]",
  threadCards: 'flex flex-col gap-[8px]',
  chat: 'flex flex-1 flex-col min-w-0 min-h-0',
  composerDock:
    "relative flex flex-none flex-col gap-[6px] w-full pt-[10px] px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-[18px] before:content-[''] before:absolute before:top-[-24px] before:right-0 before:left-0 before:h-[24px] before:bg-[linear-gradient(to_bottom,transparent,var(--vela-white))] before:pointer-events-none",
  readyCard: 'flex flex-col gap-[12px] my-auto py-[12px] px-0',
  readyTitle:
    'm-0 text-ink text-[length:var(--vela-text-page-title)] font-bold tracking-[-0.025em] leading-[1.2] text-balance',
  empty:
    'm-0 text-muted text-[length:var(--vela-text-sm)] leading-[1.5] [&_code]:text-teal [&_code]:font-mono [&_code]:text-[length:var(--vela-text-xs)]',
  trySection: 'flex flex-col gap-[8px] mt-[8px]',
  tryLabel:
    'm-0 pl-[2px] text-ink text-[length:var(--vela-text-sm)] font-semibold',
  chips:
    'flex flex-col overflow-hidden rounded-inner bg-group shadow-[inset_0_0_0_0.5px_var(--vela-hairline)]',
  chip: 'vela-proj-chip flex items-center justify-between gap-[12px] w-full min-h-[40px] py-[8px] px-[14px] border-0 bg-transparent text-ink text-[length:var(--vela-text-sm)] text-left transition-[background-color] duration-[120ms] ease-standard [&+.vela-proj-chip]:shadow-[inset_0_0.5px_0_var(--vela-hairline)] hover:bg-sidebar-hover active:bg-sidebar-selected',
  chipText: 'min-w-0 font-normal',
  chipKind:
    'inline-flex flex-none items-center gap-[5px] text-subtle text-[length:var(--vela-text-xs)]',
  emptyCard: 'max-w-[520px] m-auto p-[24px]',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-sm)]',
  offTitle:
    'm-0 mb-[var(--vela-space-2)] text-ink text-[length:var(--vela-text-lg)] font-semibold tracking-[-0.025em] text-balance',
  checks:
    'flex flex-col gap-[6px] m-0 py-[10px] px-[14px] rounded-inner bg-group shadow-[inset_0_0_0_0.5px_var(--vela-hairline)] list-none',
  readyActions: 'flex flex-wrap items-center gap-[var(--vela-space-2)]',
  checkRow:
    'flex items-center gap-[8px] text-ink text-[length:var(--vela-text-sm)] leading-[1.4]',
  checkOk: 'inline-flex flex-none text-teal',
  checkWarn: 'inline-flex flex-none text-accent-ink',
} as const
