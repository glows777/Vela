export const styles = {
  overlay: 'fixed inset-0 z-[95] bg-transparent',
  palette:
    'fixed top-[96px] left-1/2 z-[96] w-[600px] max-w-[calc(100vw-32px)] overflow-hidden rounded-[20px] bg-popover backdrop-blur-[36px] backdrop-saturate-[1.8] text-ink shadow-dialog [translate:-50%_0] origin-[50%_0] animate-[vela-palette-in_180ms_var(--vela-ease-standard)] focus:outline-none',
  srOnly: 'sr-only',
  head: 'flex items-center gap-[10px] h-[52px] px-[18px] border-b-[0.5px] border-b-hairline',
  searchIcon: 'flex-none text-subtle',
  input:
    'flex-1 min-w-0 h-[42px] p-0 border-0 bg-transparent text-ink text-[17px] tracking-[-0.01em] placeholder:text-subtle focus-visible:outline-none focus-visible:shadow-none',
  esc: 'flex-none py-[2px] px-[7px] border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted text-[11px]',
  list: 'max-h-[320px] p-[6px] overflow-y-auto',
  groupLabel: 'mt-2 mx-[10px] mb-[3px] text-subtle text-[11px] font-semibold',
  item: 'group/palette flex items-center justify-between gap-[10px] w-full min-h-[32px] py-[5px] px-[10px] border-0 rounded-[var(--vela-radius-md)] bg-transparent text-ink text-[length:var(--vela-text-sm)] text-left cursor-default [transition:background-color_80ms_var(--vela-ease-standard)] hover:bg-fill-quiet',
  /* The keyboard selection takes the mint selection used across the app. */
  active:
    'vela-palette-active bg-nav-selected hover:bg-nav-selected text-on-nav-selected',
  itemLeft: 'flex items-center gap-[9px] min-w-0 flex-1',
  itemIcon:
    'inline-flex flex-none text-muted group-[.vela-palette-active]/palette:text-inherit group-[.vela-palette-active]/palette:opacity-85',
  itemLabel: 'flex-[0_1_auto] min-w-[min(14ch,100%)] truncate',
  itemDetail:
    'flex-[0_100_auto] min-w-0 text-subtle text-[length:var(--vela-text-xs)] truncate group-[.vela-palette-active]/palette:text-inherit group-[.vela-palette-active]/palette:opacity-85',
  itemRight: 'flex flex-none items-center gap-2',
  dot: 'size-[6px] rounded-[var(--vela-radius-round)]',
  dotWaiting: 'bg-accent',
  dotRunning: 'bg-live-dot',
  dotIdle: 'bg-line group-[.vela-palette-active]/palette:bg-transparent',
  shortcut:
    'text-subtle text-[12px] tracking-[0.04em] group-[.vela-palette-active]/palette:text-inherit group-[.vela-palette-active]/palette:opacity-85',
  empty:
    'm-0 py-5 px-[14px] text-muted text-[length:var(--vela-text-sm)] text-center',
  foot: 'flex items-center justify-between h-[30px] px-[14px] border-t-[0.5px] border-t-hairline bg-transparent text-subtle text-[11px]',
  searchScope:
    'flex items-center gap-3 py-1 px-3 text-[length:var(--vela-text-sm)]',
} as const
