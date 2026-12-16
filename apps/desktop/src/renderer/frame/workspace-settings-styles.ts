export const styles = {
  form: 'flex flex-col gap-[var(--vela-space-4)]',
  card: 'overflow-hidden border border-paper-edge rounded-paper bg-canvas',
  row: 'vela-ws-settings-row flex items-center justify-between gap-[var(--vela-space-3)] py-[11px] px-[14px] [&+.vela-ws-settings-row]:border-t-[0.5px] [&+.vela-ws-settings-row]:border-t-hairline',
  label:
    'text-ink text-[length:var(--vela-text-sm)] font-semibold whitespace-nowrap',
  control: 'flex-[0_1_240px] min-w-[170px]',
  staticValue: 'text-muted text-[length:var(--vela-text-sm)]',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-xs)]',
  actions:
    'flex items-center justify-between gap-[var(--vela-space-2)] flex-wrap',
  actionGroup: 'flex flex-wrap items-center gap-[var(--vela-space-2)]',
} as const
