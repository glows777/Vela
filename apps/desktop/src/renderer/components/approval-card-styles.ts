/** Tailwind class map for `approval-card.tsx`. */
export const styles = {
  card: '[--vela-button:var(--vela-accent-ink)] [--vela-button-active:var(--vela-accent-ink)] [--vela-on-button:var(--vela-on-accent)] flex flex-none flex-col gap-[var(--vela-space-3)] py-3.5 px-4 border-[1.5px] border-accent rounded-[14px] bg-paper',
  header:
    'flex flex-wrap items-center justify-between gap-[var(--vela-space-2)]',
  eyebrow:
    'm-0 text-accent-ink text-[length:var(--vela-text-xs)] font-semibold',
  headerMeta: 'inline-flex items-center gap-[var(--vela-space-2)]',
  time: 'text-subtle text-[length:var(--vela-text-xs)] tabular-nums',
  toolChip:
    'inline-flex items-center py-0.5 px-2 border border-rule-soft rounded-[var(--vela-radius-pill)] bg-sidebar text-teal font-mono text-[length:var(--vela-text-xs)] font-semibold',
  title:
    'm-0 text-ink text-[15px] font-semibold tracking-[-0.015em] leading-[1.35] text-balance',
  reason: 'm-0 text-muted text-[length:var(--vela-text-sm)] leading-[1.5]',
  options: 'flex flex-col gap-[var(--vela-space-2)]',
  optionButton:
    'flex flex-col items-start gap-[3px] w-full py-2.5 px-3 border border-rule-soft rounded-inner bg-canvas text-ink font-sans text-start [transition:background-color_var(--vela-duration-quick)_var(--vela-ease-out),border-color_var(--vela-duration-quick)_var(--vela-ease-out),transform_90ms_var(--vela-ease-out)] hover:not-disabled:border-accent hover:not-disabled:bg-menu-hover active:not-disabled:scale-[0.99] motion-reduce:active:scale-100 disabled:opacity-60',
  optionHead: 'flex flex-wrap items-center gap-[var(--vela-space-2)]',
  optionLabel: 'text-[length:var(--vela-text-sm)] font-semibold text-ink',
  recommended:
    'py-px px-[7px] rounded-[var(--vela-radius-pill)] bg-nav-selected text-on-nav-selected text-[length:var(--vela-text-xs)] font-semibold dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  optionDesc: 'text-muted text-[length:var(--vela-text-xs)] leading-[1.45]',
  payload:
    'm-0 py-3 px-3.5 overflow-x-auto border border-terminal-border rounded-inner bg-inverse text-on-inverse shadow-bash font-mono text-[length:var(--vela-text-xs)] whitespace-pre-wrap [word-break:break-word]',
  formRow: 'flex flex-wrap items-center gap-[var(--vela-space-2)]',
  textInput:
    'flex-[1_1_200px] min-w-0 min-h-[34px] py-1.5 px-2.5 border border-rule-soft rounded-control bg-canvas text-ink font-sans text-[length:var(--vela-text-sm)] focus:outline-[1.5px] focus:outline-solid focus:outline-accent focus:-outline-offset-1',
  actions: 'flex flex-wrap items-center gap-[var(--vela-space-2)]',
  error: 'm-0 text-accent-ink text-[length:var(--vela-text-xs)]',
} as const
