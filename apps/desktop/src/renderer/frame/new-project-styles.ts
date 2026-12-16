export const styles = {
  form: 'flex flex-col gap-[var(--vela-space-4)]',
  row: 'flex gap-[var(--vela-space-2)]',
  grow: 'flex-1 min-w-0',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-sm)]',
  envErrorRow:
    'flex items-center justify-between gap-[var(--vela-space-2)] mt-[var(--vela-space-1)]',
  actions:
    'flex justify-end gap-[var(--vela-space-2)] mt-[var(--vela-space-2)]',
} as const
