/** Tailwind class map for `tool-group.tsx`. */
const triggerBase =
  'inline-flex items-center gap-[7px] w-fit max-w-full min-h-[26px] py-[3px] px-2 -ms-2 border-0 rounded-[var(--vela-radius-md)] bg-transparent font-sans text-[length:var(--vela-text-sm)] text-start transition-[background-color,color] duration-micro ease-standard hover:bg-fill-quiet hover:text-ink'

export const styles = {
  stepWrap: 'flex flex-col gap-1',
  stepTrigger: `${triggerBase} text-subtle font-medium tabular-nums`,
  stepIcon: 'flex-none text-subtle',
  stepLabel: 'overflow-hidden text-ellipsis whitespace-nowrap',
  errBadge:
    'flex-none py-px px-1.5 rounded-[var(--vela-radius-pill)] bg-accent-soft text-accent-ink text-[11px] font-semibold tabular-nums leading-[1.4]',
  chevron:
    'flex-none text-subtle transition-[transform] duration-fast ease-standard',
  chevronOpen: '[transform:rotate(90deg)]',
  stepRail:
    'flex flex-col gap-1.5 ms-1.5 py-1 pr-0 pl-3 border-s-[1.5px] border-tree-guide',
  thoughtProse:
    'm-0 text-muted font-sans text-[length:calc(var(--vela-chat-text-size)-1px)] leading-[1.56] whitespace-pre-wrap wrap-anywhere select-text',
} as const
