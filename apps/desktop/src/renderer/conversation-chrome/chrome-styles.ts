/**
 * Shared Tailwind class tokens for the outer conversation chrome shell,
 * banners, approval slot, live status indicator, and composer dock across
 * Herdr Chat and Projects v3 views. Uses only `--vela-*` design tokens.
 */

export const conversationChromeStyles = {
  shell: 'relative flex flex-1 min-w-0 min-h-0 bg-canvas text-ink',
  main: 'relative flex flex-1 flex-col min-w-0 min-h-0 @container',
  modeSwitch:
    '[&>label]:h-[22px] @[420px]:[&>label]:h-[24px] [&>label]:px-1.5 @[460px]:[&>label]:px-2.5 [&>label]:gap-1 @[460px]:[&>label]:gap-1.5 [&>label>span:last-child]:sr-only @[460px]:[&>label>span:last-child]:not-sr-only',
  topbarDivider: 'h-3.5 w-px flex-none bg-hairline mx-0.5',
  stageContainer: 'relative flex flex-1 flex-col min-h-0 min-w-0 isolate',
  bannerSlot:
    'flex-none w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-2',
  stageWrap: 'flex flex-1 flex-col min-h-0 min-w-0',
  stageCentered: 'overflow-y-auto py-6 pb-10',
  stageInner: 'flex flex-1 flex-col min-h-0 min-w-0',
  stageInnerCentered: 'my-auto flex-none',
  approvalSlot:
    'flex-none w-full max-h-[33vh] overflow-y-auto px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-2',
  liveRow:
    'flex flex-none items-center gap-2 w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-1.5 text-muted text-[length:var(--vela-text-xs)]',
  composerDock:
    'flex flex-none flex-col gap-1.5 w-full px-[max(24px,calc((100%-var(--vela-chat-max))/2))] pb-4 pt-1',
  composerInner: 'w-full',
  composerDockCompact:
    'flex-none px-3 pt-2 pb-3 border-t border-t-hairline bg-paper flex flex-col gap-1.5',
  composerDockWide: 'flex-none px-6 pb-4 pt-1.5 bg-canvas',
  engineBadge:
    'inline-flex items-center gap-1.5 min-w-0 max-w-[260px] px-2 h-6 text-subtle font-mono text-[11px] select-none',
  attachBtn:
    'grid place-items-center size-7 p-0 border-0 rounded-[var(--vela-radius-md)] bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
  noticeRow: 'px-2 text-accent-ink text-[length:var(--vela-text-xs)]',
} as const
