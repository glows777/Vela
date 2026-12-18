export const styles = {
  colophon:
    'flex flex-col items-center gap-[6px] pt-[12px] px-0 pb-[8px] text-center',
  art: 'block w-[200px] h-[160px] mb-[4px] text-teal',
  heroTitleRow: 'flex flex-wrap items-center justify-center gap-[8px]',
  appName:
    'm-0 text-ink text-[length:var(--vela-text-lg)] font-bold tracking-[var(--vela-tracking-heading)] text-balance',
  versionBadge:
    'inline-flex items-center py-[2px] px-[8px] rounded-[var(--vela-radius-pill)] bg-nav-selected text-on-nav-selected font-mono text-[11px] font-semibold tabular-nums dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  tagline: 'm-0 text-muted text-[length:var(--vela-text-sm)]',
  legal: 'm-0 text-muted text-[length:var(--vela-text-xs)]',
  sectionBar:
    'flex items-center justify-between gap-[var(--vela-space-3)] mt-[12px] mx-0 mb-[-2px]',
  groupLabelClean:
    'm-0 p-0 border-0 text-muted text-[length:var(--vela-text-xs)] font-semibold',
  runtimeRows: 'm-0',
  runtimeRow:
    'vela-about-runtime-row grid grid-cols-[minmax(120px,160px)_minmax(0,1fr)] gap-[var(--vela-space-4)] items-baseline py-[10px] px-[16px] [&+.vela-about-runtime-row]:border-t-[0.5px] [&+.vela-about-runtime-row]:border-t-hairline',
  runtimeLabel: 'text-muted text-[length:var(--vela-text-sm)]',
  runtimeValue: 'm-0 text-ink font-mono text-[12px] tabular-nums wrap-anywhere',
} as const
