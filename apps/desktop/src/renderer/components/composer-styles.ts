/** Tailwind class map for `composer.tsx`. */
export const styles = {
  wrap: 'vela-composer relative flex flex-col gap-2',
  commandBanner:
    'flex items-start justify-between gap-2.5 py-[9px] px-3 border border-paper-edge rounded-[var(--vela-radius-md)] bg-paper text-ink shadow-paper data-[error=true]:border-accent data-[error=true]:text-accent-ink',
  commandBannerText:
    'flex-1 min-w-0 m-0 overflow-x-auto font-mono text-[11.5px] leading-[1.5] whitespace-pre-wrap select-text',
  commandBannerClose:
    'grid flex-none place-items-center size-[22px] p-0 border-0 rounded-[5px] bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
  composer:
    'vela-composer-anchor relative flex flex-none flex-col border-0 rounded-[18px] bg-paper shadow-[0_1px_2px_rgba(0,0,0,0.04),0_10px_28px_-14px_rgba(0,0,0,0.10),0_0_0_0.5px_var(--vela-hairline)] dark:shadow-[0_10px_30px_-12px_rgba(0,0,0,0.52),0_0_0_0.5px_var(--vela-hairline),inset_0_1px_0_rgba(255,255,255,0.045)] hc:shadow-[0_0_0_1px_var(--vela-border-strong)] transition-shadow duration-[180ms] ease-standard has-[:focus-visible]:shadow-[0_0_0_1px_var(--vela-teal),0_0_0_3.5px_color-mix(in_srgb,var(--vela-teal)_16%,transparent),0_10px_28px_-14px_rgba(0,0,0,0.12)] dark:has-[:focus-visible]:shadow-[0_0_0_1px_color-mix(in_srgb,var(--vela-teal)_55%,transparent),0_0_0_3.5px_color-mix(in_srgb,var(--vela-teal)_14%,transparent),0_10px_30px_-12px_rgba(0,0,0,0.56),inset_0_1px_0_rgba(255,255,255,0.05)] hc:has-[:focus-visible]:outline-2 hc:has-[:focus-visible]:outline-solid hc:has-[:focus-visible]:outline-accent hc:has-[:focus-visible]:outline-offset-2 hc:has-[:focus-visible]:shadow-none',
  running:
    'shadow-[0_1px_2px_rgba(0,0,0,0.04),0_8px_24px_-14px_rgba(0,0,0,0.10),0_0_0_0.5px_var(--vela-border-strong)] dark:shadow-[0_10px_28px_-12px_rgba(0,0,0,0.52),0_0_0_0.5px_var(--vela-paper-edge),inset_0_1px_0_rgba(255,255,255,0.045)]',
  dragOver:
    'shadow-[0_0_0_1.5px_var(--vela-teal),0_8px_24px_-12px_rgba(0,0,0,0.2)] dark:shadow-[0_0_0_1.5px_var(--vela-teal),0_10px_28px_-12px_rgba(0,0,0,0.52)] hc:shadow-[0_0_0_2.5px_var(--vela-accent)]',
  dropOverlay:
    'pointer-events-none absolute inset-[5px] z-[5] flex items-center justify-center gap-2 rounded-[14px] border-[1.5px] border-dashed border-teal bg-[color-mix(in_srgb,var(--vela-nav-selected)_62%,var(--vela-paper))] text-[length:var(--vela-text-xs)] font-semibold text-on-nav-selected backdrop-blur-[6px]',
  replyQuotes:
    'flex flex-col gap-1.5 mx-3 mt-2.5 max-h-[140px] overflow-y-auto',
  replyChip:
    "relative flex items-center gap-2 py-1.5 pr-1.5 pl-3.5 rounded-inner bg-surface-subtle select-none before:content-[''] before:absolute before:inset-y-1.5 before:left-1.5 before:w-[2.5px] before:rounded-full before:bg-teal",
  replyChipBody: 'flex flex-1 flex-col gap-0.5 min-w-0',
  replyChipWho: 'text-teal text-[11px] font-semibold leading-[1.3] truncate',
  replyChipText: 'text-muted text-[12px] leading-[1.35] truncate',
  replyChipClose:
    'grid flex-none place-items-center size-6 p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-subtle cursor-default transition-colors duration-micro ease-standard hover:bg-fill-quiet hover:text-ink',
  attachStrip:
    'flex flex-wrap gap-1.5 m-0 pt-2.5 px-3.5 pb-0 max-h-[140px] overflow-y-auto list-none',
  attachChip:
    'inline-flex items-center gap-[5px] max-w-[240px] h-6 pr-1.5 pl-2 border border-line rounded-[var(--vela-radius-pill)] bg-canvas text-ink text-[11.5px] data-[image]:h-[54px] data-[image]:pl-1 data-[image]:rounded-[var(--vela-radius-md)] [&>svg]:flex-none [&>svg]:text-teal',
  thumbnailButton: 'p-0 border-0 bg-transparent flex',
  thumbnail: 'flex-none size-11 rounded-[6px] object-contain bg-paper',
  attachName: 'min-w-0 overflow-hidden text-ellipsis whitespace-nowrap',
  attachSize:
    'flex-none text-subtle font-mono text-[10.5px] tabular-nums [&[role=alert]]:text-accent-ink',
  attachAnnotate:
    'grid flex-none place-items-center size-5 p-0 border-0 rounded-[var(--vela-radius-round)] bg-fill-quiet text-muted cursor-default transition-colors duration-micro ease-standard hover:bg-menu-hover hover:text-ink',
  attachRemove:
    'grid flex-none place-items-center size-4 p-0 border-0 rounded-[var(--vela-radius-round)] bg-transparent text-muted cursor-default hover:bg-menu-hover hover:text-ink',
  text: 'field-sizing-content w-full min-h-[40px] max-h-48 pt-[13px] px-4 pb-0.5 border-0 bg-transparent text-ink text-[length:var(--vela-chat-text-size)] tracking-[-0.006em] leading-[1.5] overflow-y-auto resize-none outline-none placeholder:text-subtle',
  tools: 'flex flex-wrap items-center gap-1.5 pt-1 pr-[9px] pb-[9px] pl-[9px]',
  hint: 'block min-w-0 -mt-0.5 mx-0 mb-0 px-4 overflow-hidden text-subtle text-[11px] text-center text-ellipsis whitespace-nowrap [&_code]:font-mono [&_code]:text-[11px]',
  spacer: 'flex-auto',
  actions: 'relative inline-flex flex-none items-center gap-1.5 ml-auto',
  send: 'grid flex-none place-items-center size-7 p-0 border-0 rounded-[var(--vela-radius-round)] bg-button text-on-button transition-[background-color,color] duration-fast ease-standard active:not-disabled:bg-button-active disabled:bg-sidebar-selected disabled:text-canvas',
  steer:
    'inline-flex flex-none items-center gap-1 h-7 px-2.5 border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-ink text-[11.5px] font-medium leading-none cursor-default select-none transition-[background-color,color,opacity] duration-fast ease-standard hover:not-disabled:bg-sidebar-selected active:not-disabled:bg-surface-active disabled:opacity-45',
  stopSecondary:
    'bg-fill-quiet text-ink hover:not-disabled:bg-sidebar-selected active:not-disabled:bg-surface-active',
} as const
