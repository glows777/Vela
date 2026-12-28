/** Tailwind class map for `conversation.tsx`. */
export const styles = {
  conversation:
    'vela-conversation flex flex-1 flex-col gap-[26px] w-full min-h-0 overflow-y-auto [overflow-anchor:none] py-[var(--vela-space-2)] [&>article[data-role=assistant]+article[data-role=assistant]_[data-turn-header]]:hidden',
  centered: 'py-5 px-[max(24px,calc((100%-var(--vela-chat-max))/2))]',
  compact: 'py-3.5 px-4',
  wrap: 'vela-scroll-fade-top relative flex flex-1 flex-col min-h-0',
  jumpBottom:
    'absolute bottom-[var(--vela-space-3)] left-1/2 z-[5] inline-flex items-center gap-[var(--vela-space-1)] py-[var(--vela-space-1)] px-[var(--vela-space-3)] border border-paper-edge rounded-[var(--vela-radius-pill)] bg-paper/95 text-ink text-[length:var(--vela-text-xs)] shadow-paper hc:bg-paper hc:border-border-strong hc:shadow-none -translate-x-1/2',
} as const
