export const styles = {
  trigger:
    'grid flex-none place-items-center size-[30px] p-0 border-0 rounded-[8px] bg-transparent text-muted cursor-default [transition:background-color_120ms_var(--vela-ease-standard),transform_120ms_var(--vela-ease-out)] hover:bg-sidebar-hover hover:text-ink active:scale-[0.95] aria-expanded:bg-nav-selected aria-expanded:text-on-nav-selected aria-expanded:dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  orb: 'block size-[16px] rounded-[var(--vela-radius-round)] shadow-[inset_0_0_0_1px_var(--vela-border-strong)] [background:linear-gradient(135deg,var(--vela-sidebar)_0_48%,var(--vela-button)_52%_100%)]',
  panel:
    'fixed z-[45] w-[280px] p-[13px] rounded-[15px] border-0 bg-popover text-ink shadow-popover backdrop-blur-[24px] backdrop-saturate-[1.5] flex flex-col gap-[12px] origin-bottom-left outline-none',
  head: 'flex items-center justify-between gap-2 text-[length:var(--vela-text-xs)] font-semibold text-ink',
  summary: 'text-[11px] font-medium text-subtle truncate',
  presetRow: 'grid grid-cols-5 gap-[4px] m-0 p-0 border-0 min-w-0',
  presetBtn:
    'group/preset flex flex-col items-center gap-[5px] py-[6px] px-[2px] border-0 rounded-[10px] bg-transparent cursor-default transition-[background-color] duration-[120ms] ease-standard hover:bg-sidebar-hover aria-pressed:bg-fill-quiet',
  swatch:
    'block size-[26px] rounded-[var(--vela-radius-round)] shadow-[inset_0_1px_1px_rgba(255,255,255,0.22),inset_0_0_0_1px_rgba(128,128,128,0.28)] transition-[transform,box-shadow] duration-[140ms] ease-vela-out group-hover/preset:scale-[1.07] group-aria-pressed/preset:shadow-[0_0_0_2px_var(--vela-paper),0_0_0_3.5px_var(--vela-ink)]',
  presetName:
    'text-[10.5px] font-medium text-muted tracking-[-0.01em] group-aria-pressed/preset:text-ink group-aria-pressed/preset:font-semibold',
  divider: 'h-px bg-hairline -my-[2px]',
  customBlock: 'flex flex-col gap-[8px]',
  customHead:
    'flex items-center justify-between gap-2 text-[11px] font-medium text-subtle',
  accentPicks: 'flex items-center gap-[6px] m-0 p-0 border-0 min-w-0',
  accentDot:
    'size-[18px] p-0 border-0 rounded-[var(--vela-radius-round)] cursor-default shadow-[inset_0_0_0_1px_rgba(128,128,128,0.28)] transition-[transform,box-shadow] duration-[120ms] ease-vela-out hover:scale-[1.14] aria-pressed:shadow-[0_0_0_2px_var(--vela-paper),0_0_0_3.2px_var(--vela-ink)]',
  customRow: 'flex items-center gap-[6px]',
  colorWell:
    'vela-color-well relative flex-none size-[28px] rounded-[8px] border border-border-strong overflow-hidden cursor-default has-[:focus-visible]:outline-[2.5px] has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-focus-ring has-[:focus-visible]:outline-offset-[1px] hc:has-[:focus-visible]:outline-2 hc:has-[:focus-visible]:outline-accent hc:has-[:focus-visible]:outline-offset-2',
  colorInput:
    'absolute inset-0 size-full border-0 p-0 bg-transparent cursor-default',
  hexInput:
    'flex-1 min-w-0 h-[28px] px-[8px] border-0 rounded-[8px] bg-canvas text-ink font-mono text-[length:var(--vela-text-xs)] shadow-[inset_0_0_0_0.5px_var(--vela-border-strong)] outline-none placeholder:text-subtle focus-visible:shadow-[inset_0_0_0_1px_var(--vela-teal),0_0_0_3px_var(--vela-focus-ring)]',
  resetBtn:
    'flex-none h-[28px] px-[9px] border-0 rounded-[8px] bg-fill-quiet text-muted text-[11.5px] font-medium cursor-default transition-[background-color,color] duration-[120ms] ease-standard hover:not-disabled:bg-sidebar-selected hover:not-disabled:text-ink disabled:opacity-40',
  tintRow:
    'flex items-center justify-between gap-2 text-[11.5px] text-muted transition-opacity duration-[120ms]',
  tintSwitch:
    'flex-row-reverse justify-between w-full text-[11.5px] text-muted',
  sizeBlock: 'flex flex-col gap-[7px]',
  sizeValue: 'font-mono text-[10.5px] text-subtle tabular-nums',
  error: 'm-0 text-[11px] leading-[1.35] text-accent-ink break-words',
} as const
