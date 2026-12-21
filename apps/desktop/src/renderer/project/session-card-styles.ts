export const styles = {
  card: 'group/card flex flex-col gap-[var(--vela-space-2)] w-full py-[14px] px-[16px] border-0 rounded-[14px] bg-paper text-ink shadow-[0_0_0_0.5px_var(--vela-hairline)] text-left transition-[background-color,box-shadow] duration-[120ms] ease-standard hover:bg-sidebar-hover',
  active:
    'bg-[color-mix(in_srgb,var(--vela-nav-selected)_24%,var(--vela-paper))] shadow-[0_0_0_1.5px_var(--vela-teal)] dark:shadow-[0_0_0_1.5px_color-mix(in_srgb,var(--vela-teal)_55%,transparent)]',
  head: 'flex items-center gap-[10px] m-0',
  title:
    'min-w-0 overflow-hidden text-[length:var(--vela-text-md)] font-semibold tracking-[-0.006em] text-ellipsis whitespace-nowrap',
  pill: "flex-none inline-flex items-center gap-[6px] h-[22px] ml-auto px-[8px] rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted text-[11px] font-semibold data-[state=waiting]:bg-accent-soft data-[state=waiting]:text-accent-ink data-[state=waiting]:dark:text-accent data-[state=waiting]:group-aria-[current=true]/card:bg-fill-quiet data-[state=waiting]:group-aria-[current=true]/card:text-ink data-[state=waiting]:group-aria-[current=true]/card:dark:text-ink data-[state=running]:bg-transparent data-[state=running]:px-0 data-[state=running]:text-muted data-[state=running]:font-medium data-[state=running]:before:content-[''] data-[state=running]:before:size-[6px] data-[state=running]:before:rounded-[var(--vela-radius-round)] data-[state=running]:before:bg-live-dot data-[state=running]:before:shadow-[0_0_0_2px_var(--vela-live-soft)] data-[state=queued]:bg-transparent data-[state=queued]:px-0 data-[state=queued]:text-muted data-[state=queued]:font-medium data-[state=queued]:before:content-[''] data-[state=queued]:before:size-[6px] data-[state=queued]:before:rounded-[var(--vela-radius-round)] data-[state=queued]:before:bg-live-dot data-[state=queued]:before:opacity-60 data-[state=done]:bg-nav-selected data-[state=done]:text-on-nav-selected dark:data-[state=done]:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]",
  question:
    'm-0 text-ink text-[length:var(--vela-text-md)] tracking-[-0.006em] leading-[1.5]',
  foot: 'flex items-center justify-between gap-[8px] pt-[2px]',
  action:
    'inline-flex items-center gap-[5px] text-teal text-[length:var(--vela-text-xs)] font-semibold',
  time: 'text-muted font-mono text-[length:var(--vela-text-xs)] tabular-nums',
} as const
