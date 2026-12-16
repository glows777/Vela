export const styles = {
  card: 'flex flex-col gap-[var(--vela-space-2)] w-full py-[14px] px-[16px] border-0 rounded-[14px] bg-paper text-ink shadow-[0_0_0_0.5px_var(--vela-hairline)] text-left transition-[background-color,box-shadow] duration-[120ms] ease-standard hover:bg-sidebar-hover',
  active:
    'shadow-[0_0_0_1px_var(--vela-hairline),0_0_0_3px_var(--vela-nav-selected)]',
  head: 'flex items-center gap-[10px] m-0',
  title:
    'min-w-0 overflow-hidden text-[length:var(--vela-text-md)] font-semibold text-ellipsis whitespace-nowrap',
  pill: 'flex-none inline-flex items-center h-[22px] ml-auto px-[8px] rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted text-[11px] font-semibold data-[state=running]:bg-inverse data-[state=running]:text-on-inverse data-[state=queued]:bg-inverse data-[state=queued]:text-on-inverse data-[state=done]:bg-mint data-[state=done]:text-on-mint',
  question: 'm-0 text-ink text-[length:var(--vela-text-md)] leading-[1.5]',
  foot: 'flex items-center justify-between gap-[8px] pt-[2px]',
  action:
    'inline-flex items-center gap-[5px] text-teal text-[length:var(--vela-text-xs)] font-semibold',
  time: 'text-muted font-mono text-[length:var(--vela-text-xs)]',
} as const
