export const styles = {
  form: 'flex flex-col gap-[var(--vela-space-4)]',
  field: 'flex flex-1 flex-col gap-[var(--vela-space-2)] min-w-0',
  label: 'text-ink text-[length:var(--vela-text-sm)] font-semibold',
  input:
    'min-h-[var(--vela-control-md)] py-[var(--vela-space-2)] px-[var(--vela-space-3)] border border-border-strong rounded-[var(--vela-radius-md)] bg-canvas text-ink text-[length:var(--vela-text-md)] [textarea&]:resize-y',
  row: 'flex gap-[var(--vela-space-3)]',
  when: 'flex flex-col gap-[var(--vela-space-2)] m-0 p-0 border-0 [&_legend]:p-0',
  modes: 'flex gap-[var(--vela-space-1)] self-start',
  days: 'flex flex-wrap gap-[var(--vela-space-1)] m-0 p-0 border-0 [&_legend]:mb-[var(--vela-space-2)] [&_legend]:p-0',
  day: 'min-w-[44px] min-h-[var(--vela-control-md)] border border-border-strong rounded-[var(--vela-radius-md)] bg-canvas text-ink text-[length:var(--vela-text-sm)] aria-pressed:border-button aria-pressed:bg-button aria-pressed:text-on-button',
  value: 'm-0 text-ink text-[length:var(--vela-text-sm)]',
  note: 'm-0 text-muted text-[length:var(--vela-text-xs)]',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-sm)]',
  actions:
    'flex justify-end gap-[var(--vela-space-2)] mt-[var(--vela-space-2)]',
} as const
