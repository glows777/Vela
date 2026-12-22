export const styles = {
  trigger:
    'grid flex-none place-items-center size-[30px] p-0 border-0 rounded-[8px] bg-transparent text-muted cursor-default transition-[background-color] duration-[120ms] ease-standard hover:bg-sidebar-hover hover:text-ink aria-expanded:bg-nav-selected aria-expanded:text-on-nav-selected aria-expanded:dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]',
  orb: 'block size-[16px] rounded-[var(--vela-radius-round)] shadow-[inset_0_0_0_1px_var(--vela-border-strong)] [background:linear-gradient(135deg,var(--vela-sidebar)_0_48%,var(--vela-button)_52%_100%)]',
  panel:
    'vela-scenic-host fixed z-[45] w-[264px] p-[13px] rounded-[15px] border-0 bg-popover text-ink shadow-popover backdrop-blur-[24px] backdrop-saturate-[1.5] origin-bottom-left outline-none',
  content: 'relative z-[1] flex flex-col gap-[11px]',
  head: 'flex items-center justify-between gap-2 text-[length:var(--vela-text-xs)] font-semibold text-ink',
  summary: 'vela-scenic-label text-[11px] font-medium text-subtle truncate',
  presetRow: 'grid grid-cols-5 gap-[4px] m-0 p-0 border-0 min-w-0',
  presetBtn:
    'group/preset flex flex-col items-center gap-[5px] py-[6px] px-[2px] border-0 rounded-[10px] bg-transparent cursor-default transition-[background-color] duration-[120ms] ease-standard hover:bg-sidebar-hover aria-pressed:bg-fill-quiet',
  swatch:
    'block size-[24px] rounded-[var(--vela-radius-round)] shadow-[inset_0_1px_1px_rgba(255,255,255,0.22),inset_0_0_0_1px_rgba(128,128,128,0.28)] transition-[transform,box-shadow] duration-[140ms] ease-vela-out group-hover/preset:scale-[1.07] group-aria-pressed/preset:shadow-[0_0_0_2px_var(--vela-paper),0_0_0_3.5px_var(--vela-ink)]',
  presetName:
    'vela-scenic-label text-[10.5px] font-medium text-muted tracking-[-0.01em] group-aria-pressed/preset:text-ink group-aria-pressed/preset:font-semibold',
  divider: 'h-px bg-hairline -my-[2px]',
  sizeHead:
    'vela-scenic-label flex items-center justify-between gap-2 text-[11px] font-medium text-muted',
  sizeBlock: 'flex flex-col gap-[6px]',
  sizeValue:
    'vela-scenic-label font-mono text-[10.5px] text-muted tabular-nums',
  languageRow: 'flex items-center justify-between gap-2 min-h-[32px]',
  languageLabel: 'text-[11.5px] font-medium text-ink',
  settingsLink:
    'flex items-center justify-between gap-2 w-full py-[3px] px-[4px] -mx-[4px] border-0 rounded-[7px] bg-transparent text-left text-[11.5px] font-medium text-ink cursor-default transition-[background-color,color] duration-[120ms] ease-standard hover:bg-sidebar-hover hover:text-ink',
  error: 'm-0 text-[11px] leading-[1.35] text-accent-ink break-words',
} as const
