/** Tailwind class map for `thinking-block.tsx`. */
export const styles = {
  wrap: 'vela-thinking-wrap flex flex-col gap-1.5',
  header:
    'inline-flex items-center gap-1.5 self-start py-0.5 pr-1.5 pl-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted font-sans text-[length:var(--vela-text-sm)] transition-[color] duration-quick ease-vela-out hover:text-ink motion-reduce:[transition-property:opacity] motion-reduce:duration-quick',
  liveDot:
    'size-1.5 rounded-[var(--vela-radius-round)] bg-live animate-[pulse_1.6s_var(--vela-ease-out)_infinite] motion-reduce:animate-none',
  label: 'vela-thinking-label font-medium',
  chevron:
    'transition-[transform] duration-[200ms] ease-standard motion-reduce:[transition-property:opacity] motion-reduce:duration-quick',
  chevronOpen: '[transform:rotate(90deg)]',
  body: 'm-0 py-[var(--vela-space-2)] px-[var(--vela-space-3)] rounded-inner bg-group shadow-[inset_0_0_0_0.5px_var(--vela-hairline)] text-muted animate-[vela-reveal-down_180ms_var(--vela-ease-standard)] font-sans text-[length:var(--vela-text-sm)] leading-[1.5] whitespace-pre-wrap wrap-anywhere max-h-64 overflow-y-auto select-text',
} as const
