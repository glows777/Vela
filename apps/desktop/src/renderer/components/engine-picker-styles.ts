/** Shared Tailwind class maps for `engine-picker.tsx` and `thinking-picker.tsx`. */
const triggerBase =
  'inline-flex items-center gap-1.5 min-w-0 max-w-full h-[25px] px-2 border-0 rounded-[var(--vela-radius-pill)] bg-transparent text-muted text-[length:var(--vela-text-xs)] font-medium'

export const styles = {
  triggerGroup:
    'vela-engine-trigger-group inline-flex items-center min-w-0 max-w-full rounded-[var(--vela-radius-pill)] bg-transparent',
  trigger: `vela-engine-trigger ${triggerBase} [&_span]:overflow-hidden [&_span]:whitespace-nowrap [&_span]:text-ellipsis [&_svg]:flex-none hover:bg-fill-quiet hover:text-ink`,
  thinkingTrigger: `vela-thinking-trigger ${triggerBase} flex-none touch-pan-y select-none cursor-ew-resize aria-expanded:bg-nav-selected aria-expanded:text-on-nav-selected aria-expanded:dark:shadow-[inset_0_0_0_0.5px_rgba(215,246,226,0.14)] hover:not-aria-expanded:bg-fill-quiet hover:not-aria-expanded:text-ink`,
  meter:
    'inline-flex items-end gap-[1.4px] [&_i]:w-[2px] [&_i]:rounded-[1px] [&_i]:bg-current',
  popover: 'vela-engine-popover vela-popover',
  above: 'vela-engine-popover-above vela-popover-up',
  quick: 'vela-thinking-quick',
  heading: 'mt-1.5 mb-[3px] text-muted text-[length:var(--vela-text-xs)]',
  issues: 'vela-engine-issues min-h-0 overflow-auto',
  searchWrap:
    'flex items-center gap-[5px] h-[26px] mb-1 px-[7px] border-[0.5px] border-border-strong rounded-[6px] bg-canvas text-ink focus-within:shadow-[0_0_0_1px_var(--vela-teal)]',
  searchIcon: 'flex-none text-muted',
  searchInput:
    'vela-search-input flex-auto min-w-0 h-full p-0 border-0 bg-transparent text-inherit text-[length:var(--vela-text-xs)] focus:outline-none placeholder:text-subtle',
  searchClear:
    'grid flex-none place-items-center size-4 p-0 border-0 rounded-[4px] bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
  empty: 'py-2 px-[7px] text-muted text-[length:var(--vela-text-xs)]',
  list: 'vela-engine-list min-h-[28px] max-h-[124px] p-[3px] overflow-auto bg-group rounded-[8px]',
  option:
    'flex items-center justify-between gap-1.5 min-h-[28px] py-[3px] px-[7px] border-0 rounded-[7px] bg-transparent text-inherit text-[length:var(--vela-text-xs)] text-left w-full wrap-anywhere hover:not-aria-pressed:bg-menu-hover aria-pressed:bg-nav-selected aria-pressed:text-on-nav-selected aria-pressed:dark:shadow-[inset_0_0_0_0.5px_rgba(215,246,226,0.14)]',
} as const
