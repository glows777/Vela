/** Shared Tailwind class maps for `message.tsx`, `live-turn.tsx`, and `user-images.tsx`. */
export const styles = {
  user: 'flex justify-end data-[actions]:flex-col data-[actions]:items-end hover:[&>.vela-action-row]:opacity-100 focus-within:[&>.vela-action-row]:opacity-100',
  appPost:
    'flex flex-col items-end gap-1 max-w-[78%] [&_.vela-bubble]:max-w-full',
  appCaption: 'm-0 text-muted text-[length:var(--vela-text-xs)]',
  bubble:
    'vela-bubble max-w-[78%] m-0 py-2 px-3.5 rounded-bubble bg-bubble text-ink text-[length:var(--vela-chat-text-size)] tracking-[-0.006em] leading-[var(--vela-leading-body)] dark:shadow-[inset_0_0_0_0.5px_var(--vela-hairline)] wrap-anywhere whitespace-pre-wrap select-text',
  previews:
    'flex flex-wrap gap-[var(--vela-space-2)] max-w-full data-[caption]:mb-[var(--vela-space-2)]',
  person: 'flex flex-col items-start gap-[var(--vela-space-1)] max-w-[78%]',
  metaLine: 'flex items-baseline gap-2',
  name: 'm-0 text-ink text-[length:var(--vela-text-xs)] font-semibold',
  time: 'text-subtle text-[11px] tabular-nums',
  personBubble:
    'm-0 py-2.5 px-[15px] border border-paper-edge [border-radius:var(--vela-radius-bubble)_var(--vela-radius-bubble)_var(--vela-radius-bubble)_var(--vela-radius-sm)] bg-paper text-ink text-[length:var(--vela-chat-text-size)] tracking-[-0.006em] leading-[var(--vela-leading-body)] wrap-anywhere whitespace-pre-wrap select-text',
  assistant:
    'min-w-0 flex flex-col gap-2 hover:[&>.vela-action-row]:opacity-100 focus-within:[&>.vela-action-row]:opacity-100 [&>.vela-action-row]:[margin-block:-2px_0]',
  liveTag:
    'inline-flex items-center gap-1.5 text-muted text-[length:var(--vela-text-xs)]',
  turnHeader: 'flex items-baseline gap-2',
  text: 'vela-prose [&>*:last-child]:[margin-block-end:0]',
  table: 'vela-table',
  system:
    'm-0 text-muted text-[length:var(--vela-text-sm)] whitespace-pre-wrap break-words select-text',
  sender: 'text-teal text-[length:var(--vela-text-xs)] font-bold',
  actionRow:
    'vela-action-row flex flex-wrap items-center gap-1 min-h-[24px] [margin-block:4px_12px] text-subtle text-[length:var(--vela-text-xs)] opacity-0 transition-opacity duration-[140ms] ease-standard data-[copied=true]:opacity-100 has-[[data-branches=true]]:opacity-100 [&>div]:my-0 [&>div]:opacity-100',
  actionBtn:
    'inline-flex items-center gap-1 h-[22px] px-[7px] border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-subtle text-[11.5px] leading-none cursor-default transition-[background-color,color] duration-micro ease-standard hover:bg-fill-quiet hover:text-ink',
} as const
