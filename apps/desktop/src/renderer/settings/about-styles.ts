export const styles = {
  colophon:
    'flex flex-col items-center gap-[5px] pt-[8px] px-0 pb-[6px] text-center',
  art: 'block w-[184px] h-[146px] mb-[4px] text-teal',
  heroTitleRow: 'flex flex-wrap items-center justify-center gap-[8px]',
  appName:
    'm-0 text-ink text-[20px] font-bold tracking-[var(--vela-tracking-heading)] text-balance',
  versionBadge:
    'inline-flex items-center py-[2px] px-[8px] rounded-[var(--vela-radius-pill)] bg-nav-selected text-on-nav-selected font-mono text-[11px] font-semibold tabular-nums dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  tagline: 'm-0 text-subtle text-[length:var(--vela-text-sm)]',
  linksRow:
    'flex flex-wrap items-center justify-center gap-[8px] mt-[3px] text-muted text-[length:var(--vela-text-xs)]',
  inlineLink:
    'inline-flex items-center gap-[3px] border-0 bg-transparent p-0 text-muted text-[length:var(--vela-text-xs)] cursor-default transition-colors duration-[110ms] ease-standard hover:text-ink',
  runtimeRows: 'm-0',
  runtimeRow:
    'vela-about-runtime-row flex items-center justify-between gap-[var(--vela-space-4)] py-[8px] px-[16px] [&+.vela-about-runtime-row]:border-t-[0.5px] [&+.vela-about-runtime-row]:border-t-hairline',
  runtimeLabel: 'text-muted text-[12.5px]',
  runtimeValue: 'm-0 text-ink font-mono text-[12px] tabular-nums wrap-anywhere',
} as const
