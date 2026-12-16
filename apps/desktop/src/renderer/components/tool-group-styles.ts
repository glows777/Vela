/** Tailwind class map for `tool-group.tsx`. */
const triggerBase =
  'inline-flex items-center gap-[7px] w-fit max-w-full min-h-[26px] py-[3px] px-2 -ms-2 border-0 rounded-[var(--vela-radius-md)] bg-transparent font-sans text-[length:var(--vela-text-sm)] text-start transition-[background-color,color] duration-micro ease-standard hover:bg-fill-quiet hover:text-ink'

export const styles = {
  groupWrap: 'flex flex-col gap-0.5',
  groupTrigger: `${triggerBase} text-muted`,
  groupIcon: 'flex-none text-subtle',
  groupSummary: 'overflow-hidden text-ellipsis whitespace-nowrap',
  groupMeta:
    'flex-none text-subtle font-mono text-[length:var(--vela-text-xs)] tabular-nums',
  errBadge:
    'flex-none py-px px-1.5 rounded-[var(--vela-radius-pill)] bg-accent-soft text-accent-ink text-[11px] font-semibold tabular-nums leading-[1.4]',
  chevron:
    'flex-none text-subtle transition-[transform] duration-fast ease-standard',
  chevronOpen: '[transform:rotate(90deg)]',
  groupList:
    'flex flex-col gap-0.5 ms-1.5 ps-3 border-s border-hairline mt-0.5 mb-1',
  rollupWrap: 'flex flex-col gap-1.5',
  rollupTrigger: `${triggerBase} text-subtle font-medium tabular-nums`,
  rollupBody:
    'flex flex-col gap-2 ms-1 py-1 pr-0 pl-3.5 border-s-[1.5px] border-hairline',
  liveRow:
    'flex items-center gap-2 min-h-[26px] py-[3px] px-0.5 text-[length:var(--vela-text-sm)] text-muted',
  livePulse:
    'flex-none size-1.5 rounded-[var(--vela-radius-round)] bg-live-dot shadow-[0_0_0_3px_var(--vela-live-soft)] animate-[vela-live-pulse_var(--vela-duration-pulse)_var(--vela-ease-in-out)_infinite] motion-reduce:animate-none',
  liveLabel: 'flex-none font-medium text-ink',
  liveArg:
    'flex-auto min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-subtle font-mono text-[length:var(--vela-text-xs)]',
} as const
