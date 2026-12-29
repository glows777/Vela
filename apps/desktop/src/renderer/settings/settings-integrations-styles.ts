export const hubStyles = {
  groupHeadMeta: 'flex items-center gap-2 min-w-0',
  groupHint: 'text-[11px] text-subtle text-right',
  legendBar:
    'flex items-center justify-between gap-3 py-[8px] px-[16px] bg-surface-subtle border-b-[0.5px] border-b-hairline text-[11px] text-subtle',
  legendCols:
    'grid grid-cols-[repeat(5,34px)] gap-[5px] mr-[34px] text-center text-[9.5px] font-semibold tracking-[-0.01em] text-subtle whitespace-nowrap [@media(width<=640px)]:hidden',
  chipStrip: 'inline-flex items-center gap-[5px] flex-none',
  chipBase:
    'vela-tactile relative inline-flex items-center justify-center w-[34px] h-[26px] p-0 rounded-[7px] border-[0.5px] cursor-default transition-[background-color,border-color,opacity,filter,transform] duration-[160ms] ease-calm focus-visible:outline-[2px] focus-visible:outline-solid focus-visible:outline-focus-ring focus-visible:outline-offset-[1px]',
  chipActive: 'bg-surface-subtle border-paper-edge hover:border-border-strong',
  chipNative: 'bg-fill-quiet border-transparent cursor-default',
  chipOff:
    'bg-transparent border-hairline opacity-[0.28] grayscale hover:opacity-[0.76] hover:grayscale-0 hover:border-border-strong',
  chipDrifted: 'bg-need-soft border border-need-ring hover:border-accent',
  chipUninstalled:
    'bg-transparent border-dashed border-hairline opacity-[0.18] grayscale cursor-not-allowed',
  nativeDot:
    'pointer-events-none absolute right-[2px] bottom-[2px] size-[4.5px] rounded-full bg-live-dot',
  driftedDot:
    'pointer-events-none absolute top-[2px] right-[2px] size-[4.5px] rounded-full bg-accent',
  disclosureRow:
    'flex items-center justify-between gap-[var(--vela-space-4)] min-h-[48px] py-[11px] px-[16px] transition-colors duration-[110ms] ease-standard hover:bg-menu-hover cursor-default',
  disclosureIconBtn:
    'vela-tactile grid size-[26px] flex-none place-items-center p-0 border-0 rounded-[6px] bg-transparent text-subtle cursor-default transition-colors duration-[110ms] ease-standard hover:bg-fill-quiet hover:text-ink',
  subRow:
    'flex items-center justify-between gap-3 py-[8px] px-[16px] border-t-[0.5px] border-t-hairline bg-surface-subtle',
  subRowStack:
    'flex flex-col gap-2 py-[9px] px-[16px] border-t-[0.5px] border-t-hairline bg-surface-subtle',
  engineRowLeft: 'flex items-center gap-[9px] min-w-0 flex-1',
  engineRowTitle: 'text-[12.5px] font-medium text-ink leading-[1.35]',
  mechGrid:
    'flex flex-col rounded-[9px] bg-paper border-[0.5px] border-hairline overflow-hidden',
  mechRow:
    'grid grid-cols-[136px_minmax(0,1fr)_auto] gap-[10px] items-center py-[8px] px-[12px] text-[11.5px] [&+&]:border-t-[0.5px] [&+&]:border-t-hairline [@media(width<=640px)]:grid-cols-[minmax(0,1fr)] [@media(width<=640px)]:gap-[4px]',
  mechEngine:
    'inline-flex items-center gap-[7px] font-semibold text-ink whitespace-nowrap',
  mechNote: 'text-[11px] text-subtle whitespace-nowrap',
  diffPre:
    'm-0 p-[10px] overflow-x-auto rounded-[var(--vela-radius-md)] border-[0.5px] border-hairline bg-canvas text-ink font-mono text-[11.5px] leading-[1.5] selectable',
  promptPre:
    'm-0 p-[10px] overflow-x-auto whitespace-pre-wrap rounded-[var(--vela-radius-md)] border-[0.5px] border-hairline bg-canvas text-ink font-mono text-[11.5px] leading-[1.55] selectable',
  toastHost:
    'fixed right-[24px] bottom-[22px] z-[95] pointer-events-none flex justify-end',
  toastPill:
    'pointer-events-auto inline-flex items-center gap-[7px] max-w-[min(460px,calc(100vw-48px))] py-[8px] px-[13px] rounded-[var(--vela-radius-pill)] bg-paper text-ink border-[0.5px] border-paper-edge shadow-popover text-[12px] font-medium',
  toastErrorPill:
    'pointer-events-auto inline-flex items-center gap-[7px] max-w-[min(460px,calc(100vw-48px))] py-[8px] px-[13px] rounded-[var(--vela-radius-pill)] bg-paper text-accent-ink border border-need-ring shadow-popover text-[12px] font-medium',
} as const
