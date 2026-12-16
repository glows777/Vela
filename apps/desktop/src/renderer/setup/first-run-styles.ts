export const styles = {
  page: 'grid items-start justify-items-center min-h-dvh pt-[var(--vela-space-5)] px-[var(--vela-space-6)] pb-[var(--vela-space-6)] overflow-y-auto bg-canvas text-ink',
  column: 'flex flex-col gap-[var(--vela-space-3)] w-full max-w-[460px]',
  head: 'flex flex-col gap-[var(--vela-space-2)]',
  title: 'm-0 text-ink text-[40px] font-bold tracking-[-0.01em] leading-[1.05]',
  reason:
    'm-0 text-muted text-[length:var(--vela-text-sm)] leading-[var(--vela-leading-body)]',
  files:
    'm-0 text-muted text-[length:var(--vela-text-xs)] leading-[var(--vela-leading-body)] [&_code]:text-teal [&_code]:font-mono [&_code]:text-[length:var(--vela-text-xs)]',
} as const
