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
    'min-w-0 flex flex-col gap-2 hover:[&_.vela-action-row]:opacity-100 focus-within:[&_.vela-action-row]:opacity-100 [&>.vela-action-row]:[margin-block:-2px_0]',
  footerWithPersistent:
    'flex flex-wrap items-center gap-1.5 min-h-[24px] [margin-block:-2px_0] [&>.vela-action-row]:[margin-block:0]',
  liveTag:
    'inline-flex items-center gap-1.5 text-muted text-[length:var(--vela-text-xs)]',
  turnHeader: 'flex items-baseline gap-2',
  text: 'vela-prose [&>*:last-child]:[margin-block-end:0]',
  table: 'vela-table',
  system:
    'm-0 text-muted text-[length:var(--vela-text-sm)] whitespace-pre-wrap break-words select-text',
  sender: 'text-teal text-[length:var(--vela-text-xs)] font-bold',
  actionRow:
    'vela-action-row flex flex-wrap items-center gap-0.5 min-h-[24px] [margin-block:4px_0] text-subtle text-[length:var(--vela-text-xs)] opacity-0 transition-opacity duration-[140ms] ease-standard data-[copied=true]:opacity-100 data-[menu-open=true]:opacity-100 has-[[data-branches=true]]:opacity-100 select-none',
  actionTime: 'mr-1 text-subtle text-[11px] tabular-nums select-none',
  branchGroup:
    'inline-flex items-center gap-0.5 mr-1 text-muted text-[11.5px] tabular-nums',
  branchBtn:
    'inline-grid place-items-center size-5 p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted cursor-default transition-[background-color,color] duration-micro ease-standard hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink disabled:opacity-45',
  branchCount: 'px-0.5 tabular-nums',
  iconBtn:
    'inline-grid place-items-center size-6 p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-subtle cursor-default transition-[background-color,color] duration-micro ease-standard hover:not-disabled:bg-fill-quiet hover:not-disabled:text-ink focus-visible:outline-2 focus-visible:outline-focus-ring focus-visible:outline-offset-1 data-[active=true]:bg-fill-quiet data-[active=true]:text-ink data-[copied=true]:text-done disabled:opacity-45',
  menu: 'fixed z-40 flex flex-col gap-0.5 min-w-[224px] max-w-[calc(100vw-24px)] p-[5px] rounded-paper bg-popover backdrop-blur-[18px] backdrop-saturate-[1.3] hc:backdrop-blur-none shadow-popover text-ink select-none focus:outline-none',
  menuHead:
    'px-2.5 pt-1 pb-1.5 mb-0.5 border-b border-b-hairline text-subtle text-[11px] leading-[1.35] tabular-nums whitespace-nowrap',
  menuSep: 'h-px my-1 mx-1.5 border-0 bg-hairline',
  menuItem:
    'flex w-full items-center gap-2.5 px-2.5 py-1.5 border-0 rounded-control bg-transparent text-left text-ink text-[12.5px] leading-[1.35] cursor-default transition-colors duration-micro ease-standard hover:not-disabled:bg-menu-hover focus-visible:bg-menu-hover focus-visible:outline-none disabled:opacity-45',
  menuItemIcon: 'flex-none text-muted',
  menuItemHint:
    'ml-auto pl-2 flex-none text-subtle text-[10.5px] font-mono tabular-nums',
} as const
