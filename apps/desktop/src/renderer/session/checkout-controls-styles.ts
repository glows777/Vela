const badgeBase =
  'cursor-default app-no-drag inline-flex items-center gap-1 max-w-full py-[2px] border-0 rounded-[999px] bg-fill-quiet text-muted text-[11px] tabular-nums whitespace-nowrap hover:bg-menu-hover hover:text-ink'

export const styles = {
  badge: `${badgeBase} min-w-0 px-2`,
  badgeQuiet: `${badgeBase} flex-[0_1_auto] px-[7px]`,
  badgeBranch: 'min-w-0 overflow-hidden text-ellipsis',
  badgePrimary: 'flex-none',
  badgeMeta: 'flex-none',
  badgeQuietMeta:
    'vela-checkout-quiet-meta min-w-0 overflow-hidden text-ellipsis',
  preview:
    'grid gap-2 p-3 max-h-[45vh] overflow-auto bg-group border border-line rounded-[8px] wrap-anywhere [&_p]:m-0 [&_ul]:m-0 [&_ul]:list-disc [&_ul]:ps-[18px]',
  actions: 'flex justify-end gap-2 mt-3',
  pill: 'min-h-[25px] py-0 px-[9px] whitespace-nowrap text-muted text-[length:var(--vela-text-xs)] font-medium rounded-[999px] border-0 bg-transparent [transition:background_150ms_cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none hover:bg-fill-quiet hover:text-ink aria-pressed:bg-[color-mix(in_srgb,var(--vela-teal)_14%,transparent)] aria-pressed:text-teal',
} as const
