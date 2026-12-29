export const styles = {
  overlay: 'fixed inset-0 z-[95] bg-transparent',
  palette:
    'fixed top-[96px] left-1/2 z-[96] w-[600px] max-w-[calc(100vw-32px)] overflow-hidden rounded-[20px] bg-popover backdrop-blur-[36px] backdrop-saturate-[1.8] text-ink shadow-dialog [translate:-50%_0] origin-[50%_0] focus:outline-none',
  srOnly: 'sr-only',
  head: 'flex items-center gap-[10px] h-[52px] px-[18px] border-b-[0.5px] border-b-hairline',
  searchIcon: 'flex-none text-subtle',
  input:
    'flex-1 min-w-0 h-[42px] p-0 border-0 bg-transparent text-ink text-[17px] tracking-[-0.015em] placeholder:text-subtle focus-visible:outline-none focus-visible:shadow-none',
  esc: 'flex-none py-[2px] px-[7px] border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted text-[11px]',
  resultsFrame: 'overflow-hidden',
  list: 'relative max-h-[320px] p-[6px] pb-[18px] overflow-y-auto [mask-image:linear-gradient(to_bottom,#000_calc(100%-18px),transparent)] hc:[mask-image:none]',
  highlight:
    'pointer-events-none absolute top-0 right-0 left-0 z-0 rounded-[var(--vela-radius-md)] bg-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  groupLabel:
    'relative z-[1] mt-2 mx-[10px] mb-[3px] text-subtle text-[11px] font-semibold',
  item: 'group/palette relative z-[1] flex items-center justify-between gap-[10px] w-full min-h-[32px] py-[5px] px-[10px] border-0 rounded-[var(--vela-radius-md)] bg-transparent text-ink text-[length:var(--vela-text-sm)] text-left cursor-default [transition:color_80ms_var(--vela-ease-standard)] hover:bg-fill-quiet',
  /* The keyboard selection takes the mint selection used across the app (painted by the gliding highlight). */
  active:
    'vela-palette-active bg-transparent hover:bg-transparent text-on-nav-selected',
  itemLeft: 'flex items-center gap-[9px] min-w-0 flex-1',
  itemBody: 'flex flex-col min-w-0 flex-1 gap-[1px]',
  itemTopRow: 'flex items-center gap-[7px] min-w-0',
  itemIcon:
    'inline-flex flex-none text-muted group-[.vela-palette-active]/palette:text-inherit group-[.vela-palette-active]/palette:opacity-85',
  itemLabel: 'flex-[0_1_auto] min-w-[min(14ch,100%)] truncate',
  itemBadge:
    'inline-flex flex-none max-w-[180px] truncate rounded-[var(--vela-radius-pill)] bg-fill-quiet px-[6px] py-px text-[11px] text-muted group-[.vela-palette-active]/palette:bg-paper/20 group-[.vela-palette-active]/palette:text-inherit',
  itemSnippet:
    'block min-w-0 truncate text-[11.5px] leading-[1.35] text-muted group-[.vela-palette-active]/palette:text-inherit group-[.vela-palette-active]/palette:opacity-90',
  itemDetail:
    'flex-[0_100_auto] min-w-0 text-subtle text-[length:var(--vela-text-xs)] truncate group-[.vela-palette-active]/palette:text-inherit group-[.vela-palette-active]/palette:opacity-85',
  itemRight: 'flex flex-none items-center gap-2',
  dot: 'size-[6px] rounded-[var(--vela-radius-round)]',
  dotWaiting: 'bg-accent',
  dotRunning: 'bg-live-dot',
  dotIdle: 'bg-line group-[.vela-palette-active]/palette:bg-transparent',
  shortcut:
    'text-subtle text-[12px] tracking-[0.04em] group-[.vela-palette-active]/palette:text-inherit group-[.vela-palette-active]/palette:opacity-85',
  itemWrap: 'group/palette-wrap relative min-w-0',
  itemHasSecondary:
    'group-hover/palette-wrap:pr-[104px] group-data-[active=true]/palette-wrap:pr-[104px]',
  secondaryBtn:
    'absolute right-[8px] top-1/2 z-[2] -translate-y-1/2 inline-flex flex-none items-center gap-1 h-[20px] px-2 border border-hairline rounded-[var(--vela-radius-pill)] bg-paper text-ink text-[11px] font-medium cursor-default opacity-0 pointer-events-none group-hover/palette-wrap:opacity-100 group-hover/palette-wrap:pointer-events-auto group-data-[active=true]/palette-wrap:opacity-100 group-data-[active=true]/palette-wrap:pointer-events-auto group-data-[active=true]/palette-wrap:border-transparent group-data-[active=true]/palette-wrap:bg-paper/20 group-data-[active=true]/palette-wrap:text-on-nav-selected hover:bg-canvas group-data-[active=true]/palette-wrap:hover:bg-paper/30 [transition:opacity_100ms_var(--vela-ease-standard),background-color_100ms_var(--vela-ease-standard)]',
  inlineBadge:
    'inline-flex items-center h-[20px] px-2 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-ink text-[11px] font-medium tabular-nums group-[.vela-palette-active]/palette:bg-paper/20 group-[.vela-palette-active]/palette:text-inherit',
  inlineSwitch:
    'relative inline-flex items-center w-[28px] h-[16px] rounded-[var(--vela-radius-pill)] bg-line transition-colors duration-micro ease-standard data-[checked=true]:bg-teal',
  inlineSwitchThumb:
    'block size-[12px] rounded-[var(--vela-radius-round)] bg-paper shadow-sm transition-transform duration-micro ease-standard translate-x-[2px] data-[checked=true]:translate-x-[14px]',
  empty:
    'm-0 py-5 px-[14px] text-muted text-[length:var(--vela-text-sm)] text-center',
  foot: 'flex items-center justify-between h-[30px] px-[14px] border-t-[0.5px] border-t-hairline bg-transparent text-subtle text-[11px] tabular-nums',
  searchScope:
    'flex items-center gap-3 py-1 px-3 text-[length:var(--vela-text-sm)]',
} as const
