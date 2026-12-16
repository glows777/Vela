export const styles = {
  row: 'vela-settings-kv-row grid grid-cols-[minmax(120px,180px)_minmax(0,1fr)_auto] gap-x-[var(--vela-space-5)] gap-y-1 items-baseline py-[11px] px-[14px] [&+.vela-settings-kv-row]:border-t-[0.5px] [&+.vela-settings-kv-row]:border-t-hairline',
  label: 'text-ink text-[length:var(--vela-text-sm)]',
  value:
    'm-0 min-w-0 wrap-anywhere text-muted font-mono text-[length:var(--vela-text-xs)]',
  file: 'm-0 text-subtle text-[length:var(--vela-text-xs)] text-right whitespace-nowrap',
} as const
