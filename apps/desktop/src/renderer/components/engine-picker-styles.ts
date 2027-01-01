/** Shared Tailwind class maps for `engine-picker.tsx` and `thinking-picker.tsx`. */
const triggerBase =
  'inline-flex items-center gap-1.5 min-w-0 max-w-full h-[25px] px-2 border-0 rounded-[var(--vela-radius-pill)] bg-transparent text-muted text-[length:var(--vela-text-xs)] font-medium'

export const styles = {
  triggerGroup:
    'vela-engine-trigger-group inline-flex items-center min-w-0 max-w-full rounded-[var(--vela-radius-pill)] bg-transparent',
  trigger: `vela-engine-trigger ${triggerBase} [&_span]:overflow-hidden [&_span]:whitespace-nowrap [&_span]:text-ellipsis [&_svg]:flex-none hover:bg-fill-quiet hover:text-ink`,
  thinkingTrigger: `vela-thinking-trigger ${triggerBase} flex-none touch-pan-y select-none cursor-ew-resize aria-expanded:bg-nav-selected aria-expanded:text-on-nav-selected aria-expanded:dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)] hover:not-aria-expanded:bg-fill-quiet hover:not-aria-expanded:text-ink`,
  meter:
    'inline-flex items-end gap-[1.5px] h-[11px] [&_i]:w-[2px] [&_i]:rounded-[1px] [&_i]:bg-current [&_i]:origin-bottom [&_i]:transition-[opacity,transform] [&_i]:duration-[180ms] [&_i]:ease-vela-spring',
  chevron:
    'flex-none transition-transform duration-[180ms] ease-vela-spring [button[aria-expanded=true]>&]:rotate-180',
  popover: 'vela-engine-popover vela-popover',
  above: 'vela-engine-popover-above vela-popover-up',
  quick: 'vela-intrinsic-popover vela-thinking-quick',
  heading:
    'flex items-center justify-between mt-1.5 mb-[3px] px-0.5 text-[11px] font-medium tracking-[0.01em] text-subtle',
  headingCount: 'text-[10.5px] tabular-nums opacity-80',
  issues: 'vela-engine-issues min-h-0 overflow-auto',
  searchWrap:
    'flex items-center gap-1.5 h-[27px] mb-1 pr-1.5 pl-2 rounded-[8px] bg-fill-quiet text-ink shadow-[inset_0_0_0_0.5px_transparent] transition-[background-color,box-shadow] duration-[160ms] ease-standard focus-within:bg-paper focus-within:shadow-[0_0_0_1px_color-mix(in_srgb,var(--vela-teal)_62%,transparent),0_0_0_3px_color-mix(in_srgb,var(--vela-teal)_16%,transparent)]',
  searchIcon: 'flex-none text-subtle',
  searchInput:
    'vela-search-input flex-auto min-w-0 h-full p-0 border-0 bg-transparent text-inherit text-[length:var(--vela-text-xs)] focus:outline-none placeholder:text-subtle',
  searchClearSlot: 'grid flex-none place-items-center size-[18px]',
  searchClear:
    'grid place-items-center size-[18px] p-0 border-0 rounded-full bg-sidebar-selected text-muted cursor-default hover:bg-surface-active hover:text-ink',
  empty: 'py-3.5 px-2 text-center text-subtle text-[11.5px]',
  listFrame:
    'vela-engine-list-frame min-h-[28px] max-h-[124px] overflow-hidden rounded-[10px] bg-group shadow-[inset_0_0_0_0.5px_var(--vela-line)]',
  list: 'vela-engine-list relative h-full max-h-[124px] p-1 overflow-y-auto overscroll-contain',
  hoverPill:
    'pointer-events-none absolute right-1 left-1 top-0 z-0 rounded-[7px] bg-menu-hover',
  option:
    'relative z-[1] flex items-center justify-between gap-2 min-h-[27px] py-[2px] px-2 border-0 rounded-[7px] bg-transparent text-inherit text-[length:var(--vela-text-xs)] text-left w-full cursor-default transition-[background-color,color,transform] duration-[110ms] ease-vela-out active:scale-[0.99] aria-pressed:bg-nav-selected aria-pressed:text-on-nav-selected aria-pressed:font-[560] aria-pressed:dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  optionName: 'min-w-0 truncate',
  optionMeta: 'inline-flex flex-none items-center gap-1.5',
  optionProvider:
    'rounded-[4px] bg-[color-mix(in_srgb,var(--vela-ink)_4.5%,transparent)] px-[5px] py-[1px] font-mono text-[10px] text-subtle [button[aria-pressed=true]_&]:bg-[color-mix(in_srgb,var(--vela-on-nav-selected)_9%,transparent)] [button[aria-pressed=true]_&]:text-on-nav-selected [button[aria-pressed=true]_&]:opacity-75',
  optionCheck: 'grid flex-none place-items-center size-[13px]',
  footSummary:
    'min-w-0 truncate text-[11px] text-subtle [&_b]:font-medium [&_b]:text-ink',
  footActions: 'flex flex-none items-center gap-1.5',
} as const
