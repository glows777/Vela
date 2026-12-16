export const styles = {
  page: 'flex flex-1 flex-col min-h-0 min-w-0 bg-canvas [&_h1]:m-0 [&_h1]:text-[length:var(--vela-text-lg)]',
  header:
    'flex flex-wrap items-center justify-between gap-y-2 gap-x-3 w-full max-w-[var(--vela-chat-max)] mx-auto my-0 py-3 px-6',
  heading: 'flex flex-wrap items-baseline gap-2 min-w-0',
  badge: 'text-muted text-[length:var(--vela-text-xs)]',
  dock: 'w-full max-w-[720px] mx-auto my-0 py-3 px-6',
  history:
    'min-h-0 overflow-y-auto flex-1 py-3 px-6 [&_[data-message-id][data-highlighted=true]]:outline-2 [&_[data-message-id][data-highlighted=true]]:outline-ink [&_[data-message-id][data-highlighted=true]]:-outline-offset-2 [&_[data-message-id][data-highlighted=true]]:bg-paper',
  row: 'w-full max-w-[720px] mx-auto my-0 p-[6px] rounded-[6px]',
} as const
