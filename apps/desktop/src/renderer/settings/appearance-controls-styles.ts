export const styles = {
  stackRow:
    'vela-settings-card-row flex flex-col gap-[11px] py-[13px] px-[16px] transition-colors duration-[180ms] ease-calm [&+.vela-settings-card-row]:border-t-[0.5px] [&+.vela-settings-card-row]:border-t-hairline data-[search-hit=true]:bg-live-soft',
  presetGrid:
    'grid grid-cols-3 gap-[9px] m-0 p-0 border-0 min-w-0 [@media(width<=520px)]:grid-cols-2',
  presetCard:
    'group/card flex flex-col gap-[6px] p-[7px] border-0 rounded-[11px] bg-canvas text-left shadow-[inset_0_0_0_1px_var(--vela-hairline)] cursor-default transition-[transform,box-shadow] duration-[130ms] ease-vela-out hover:-translate-y-px hover:shadow-[inset_0_0_0_1px_var(--vela-border-strong)] aria-pressed:shadow-[inset_0_0_0_2px_var(--vela-ink)]',
  miniWindow:
    'flex gap-[4px] h-[54px] p-[4px] rounded-[7px] shadow-[inset_0_0_0_0.5px_rgba(128,128,128,0.24)]',
  miniSide: 'flex flex-col gap-[3px] w-[35%] p-[4px_3px] rounded-[5px]',
  miniPill: 'h-[5px] rounded-[3px]',
  miniMain: 'flex flex-1 flex-col justify-between p-[5px] rounded-[5px]',
  miniLines: 'flex flex-col gap-[4px]',
  miniLine: 'h-[4px] rounded-[2px] opacity-75',
  miniLineShort: 'h-[4px] w-[62%] rounded-[2px] opacity-35',
  miniFoot: 'flex items-center justify-between',
  miniSignal: 'size-[5px] rounded-[var(--vela-radius-round)] bg-accent',
  miniBtn: 'w-[13px] h-[5px] rounded-[var(--vela-radius-pill)]',
  presetTitle:
    'text-[length:var(--vela-text-xs)] font-semibold text-ink leading-[1.2]',
  presetDesc: 'text-[10.5px] text-subtle leading-[1.3]',
  swatchPreviewDot:
    'size-[14px] flex-none rounded-full shadow-[inset_0_0_0_1px_rgba(128,128,128,0.3)]',
  disclosureContent: 'flex flex-col gap-[12px]',
  customControls: 'flex items-center gap-[6px] w-[208px] flex-none',
  colorWell:
    'vela-color-well relative flex-none size-[28px] rounded-[8px] border border-border-strong overflow-hidden cursor-default has-[:focus-visible]:outline-[2.5px] has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-focus-ring has-[:focus-visible]:outline-offset-[1px] hc:has-[:focus-visible]:outline-2 hc:has-[:focus-visible]:outline-accent hc:has-[:focus-visible]:outline-offset-2',
  colorInput:
    'absolute inset-0 size-full border-0 p-0 bg-transparent cursor-default',
  hexInput:
    'flex-1 min-w-0 h-[28px] px-[8px] border-0 rounded-[8px] bg-paper text-ink font-mono text-[length:var(--vela-text-xs)] shadow-[inset_0_0_0_0.5px_var(--vela-border-strong)] outline-none placeholder:text-subtle focus-visible:shadow-[inset_0_0_0_1px_var(--vela-teal),0_0_0_3px_var(--vela-focus-ring)]',
  resetBtn:
    'flex-none h-[28px] px-[11px] border-0 rounded-[var(--vela-radius-pill)] bg-fill-quiet text-muted text-[11.5px] font-medium cursor-default transition-[background-color,color] duration-[120ms] ease-standard hover:not-disabled:bg-sidebar-selected hover:not-disabled:text-ink disabled:opacity-40',
  accentRow: 'flex flex-wrap items-center gap-[10px]',
  hueSlider: 'vela-hue-slider flex-1 min-w-[140px]',
  quickDots: 'flex items-center gap-[6px] flex-none m-0 p-0 border-0 min-w-0',
  quickDot:
    'size-[18px] p-0 border-0 rounded-[var(--vela-radius-round)] cursor-default shadow-[inset_0_0_0_1px_rgba(128,128,128,0.28)] transition-[transform,box-shadow] duration-[120ms] ease-vela-out hover:scale-[1.14] aria-pressed:shadow-[0_0_0_2px_var(--vela-paper),0_0_0_3.2px_var(--vela-ink)]',
  tintSwitchRow: 'pt-[2px] transition-opacity duration-[120ms]',
} as const
